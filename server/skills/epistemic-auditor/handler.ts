import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asc, eq } from 'drizzle-orm';
import type {
  UserGraphOverrideKind,
  UserGraphOverridePayloadJson,
} from '../../../src/domain/apiTypes';
import type {
  AgentActionChip,
  EdgeNature,
  EvidenceGapAction,
  VerificationStatus,
} from '../../../src/domain/data';
import type { AppDatabase } from '../../db/client';
import * as schema from '../../db/schema';
import {
  applyUserGraphOverrides,
  hydrateWorkspaceState,
  ProjectNotFoundError,
  type OverrideRuleInput,
} from '../../db/workspaceHydrator';
import {
  loadSkillMarkdown,
  ModelNotConfiguredError,
  type SkillExecutionContext,
  type SkillModule,
} from '../types';
import {
  orderGraphItemsBalancedAcrossSources,
  sampleSlicesBalancedAcrossSources,
} from '../balancedSampler';
import {
  EpistemicAuditLlmSchema,
  EpistemicAuditorInputSchema,
  EpistemicAuditorOutputSchema,
  type EpistemicAuditorInput,
  type EpistemicAuditorOutput,
} from './schema';

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SKILL_MD_PATH = path.join(SKILL_DIR, 'SKILL.md');

const MAX_AUDIT_NODES = 60;
const MAX_AUDIT_EDGES = 60;
const MAX_AUDIT_ISOLATED_NODE_IDS = 30;
const MAX_AUDIT_SLICES = 24;
const MAX_AUDIT_PROMPT_CHARS = 34_000;

let skillRunSeq = 0;

function shortHash(value: string, len = 6): string {
  return crypto.createHash('sha1').update(value).digest('hex').slice(0, len);
}

function capPromptText(raw: string | null | undefined, maxLen: number): string {
  const normalized = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function normalizeTextKey(raw: string): string {
  return (raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface AuditLockSets {
  resolveNodeId: (nodeId: string) => string;
  deletedNodeIds: Set<string>;
  suppressedSemanticEdges: Set<string>;
  lockedObservedEdges: Set<string>;
  lockedEdgeNatureMap: Map<string, { edgeNature: EdgeNature; status: VerificationStatus }>;
}

function buildAuditLockSets(params: {
  rawNodes: ReadonlyArray<{
    id: string;
    canonicalName: string;
    aliases: string[];
    primaryTypeId: string;
    layoutX: number;
    layoutY: number;
    mergedIntoId: string | null;
  }>;
  rawTriples: ReadonlyArray<{
    id: string;
    fromNodeId: string;
    relationTypeId: string;
    toNodeId: string;
    edgeNature: EdgeNature;
    status: VerificationStatus;
    active: boolean;
    isStagedPreset: boolean;
  }>;
  rawOverrides: ReadonlyArray<{
    id: string;
    overrideKind: UserGraphOverrideKind;
    targetNodeId: string | null;
    mergedIntoNodeId: string | null;
    targetEdgeId: string | null;
    fromNodeId: string | null;
    relationTypeId: string | null;
    toNodeId: string | null;
    payloadJson: UserGraphOverridePayloadJson;
    reason: string;
    active: boolean;
  }>;
}): AuditLockSets {
  const nodeMergedIntoMap = new Map<string, string | null>(
    params.rawNodes.map((n) => [n.id, n.mergedIntoId]),
  );

  const overrideRules: OverrideRuleInput[] = params.rawOverrides
    .filter((ov) => ov.active)
    .map((ov) => ({
      id: ov.id,
      overrideKind: ov.overrideKind,
      targetNodeId: ov.targetNodeId,
      mergedIntoNodeId: ov.mergedIntoNodeId,
      targetEdgeId: ov.targetEdgeId,
      fromNodeId: ov.fromNodeId,
      relationTypeId: ov.relationTypeId,
      toNodeId: ov.toNodeId,
      payload: ov.payloadJson,
      reason: ov.reason,
      active: ov.active,
    }));

  const governed = applyUserGraphOverrides({
    canonicalNodes: params.rawNodes.map((n) => ({
      id: n.id,
      canonicalName: n.canonicalName,
      primaryTypeId: n.primaryTypeId,
      aliases: [...(n.aliases ?? [])],
      layoutX: n.layoutX,
      layoutY: n.layoutY,
    })),
    mentions: [],
    relations: [],
    overrides: overrideRules,
    nodeMergedIntoMap,
  });

  const { resolveNodeId, deletedNodeIds } = governed;
  const suppressedSemanticEdges = new Set<string>();
  const lockedObservedEdges = new Set<string>();
  const lockedEdgeNatureMap = new Map<
    string,
    { edgeNature: EdgeNature; status: VerificationStatus }
  >();

  const tripleById = new Map(params.rawTriples.map((t) => [t.id, t]));

  for (const t of params.rawTriples) {
    if (t.active && !t.isStagedPreset && t.edgeNature === 'observed' && t.status === 'verified') {
      lockedObservedEdges.add(
        `${resolveNodeId(t.fromNodeId)}|${t.relationTypeId}|${resolveNodeId(t.toNodeId)}`,
      );
    }
  }

  for (const ov of overrideRules) {
    if (ov.overrideKind === 'delete_edge') {
      if (ov.fromNodeId && ov.relationTypeId && ov.toNodeId) {
        suppressedSemanticEdges.add(
          `${resolveNodeId(ov.fromNodeId)}|${ov.relationTypeId}|${resolveNodeId(ov.toNodeId)}`,
        );
      }
      if (ov.targetEdgeId) {
        const matched = tripleById.get(ov.targetEdgeId);
        if (matched) {
          suppressedSemanticEdges.add(
            `${resolveNodeId(matched.fromNodeId)}|${matched.relationTypeId}|${resolveNodeId(matched.toNodeId)}`,
          );
        }
      }
    } else if (ov.overrideKind === 'set_edge_nature' || ov.overrideKind === 'add_edge') {
      const nextNature: EdgeNature = ov.payload?.edgeNature ?? 'observed';
      const nextStatus: VerificationStatus =
        ov.payload?.status ?? (nextNature === 'observed' ? 'verified' : 'suggested');
      let fromId = ov.fromNodeId;
      let relTypeId = ov.relationTypeId;
      let toId = ov.toNodeId;
      if ((!fromId || !relTypeId || !toId) && ov.targetEdgeId) {
        const matched = tripleById.get(ov.targetEdgeId);
        if (matched) {
          fromId = fromId ?? matched.fromNodeId;
          relTypeId = relTypeId ?? matched.relationTypeId;
          toId = toId ?? matched.toNodeId;
        }
      }
      if (fromId && relTypeId && toId) {
        const semKey = `${resolveNodeId(fromId)}|${relTypeId}|${resolveNodeId(toId)}`;
        lockedEdgeNatureMap.set(semKey, { edgeNature: nextNature, status: nextStatus });
        if (nextNature === 'observed') {
          lockedObservedEdges.add(semKey);
        }
      }
    }
  }

  return {
    resolveNodeId,
    deletedNodeIds,
    suppressedSemanticEdges,
    lockedObservedEdges,
    lockedEdgeNatureMap,
  };
}

async function recordSkillRun(
  db: AppDatabase,
  params: {
    skillRunId: string;
    projectExists: boolean;
    projectId: string;
    rawMessageId: string | null;
    rawProviderId: string | null;
    modelId: string | null;
    status: 'succeeded' | 'failed';
    inputSummary: Record<string, unknown>;
    outputSummary: Record<string, unknown>;
    errorMessage?: string | null;
    startedAt: Date;
  },
): Promise<void> {
  const completedAt = new Date();
  const latencyMs = Math.max(0, completedAt.getTime() - params.startedAt.getTime());

  let safeProviderId: string | null = null;
  if (params.rawProviderId) {
    const pRows = await db
      .select({ id: schema.providerProfiles.id })
      .from(schema.providerProfiles)
      .where(eq(schema.providerProfiles.id, params.rawProviderId))
      .limit(1);
    if (pRows.length > 0) safeProviderId = pRows[0]!.id;
  }

  let safeMessageId: string | null = null;
  if (params.rawMessageId) {
    const mRows = await db
      .select({ id: schema.agentMessages.id })
      .from(schema.agentMessages)
      .where(eq(schema.agentMessages.id, params.rawMessageId))
      .limit(1);
    if (mRows.length > 0) safeMessageId = mRows[0]!.id;
  }

  await db.insert(schema.agentSkillRuns).values({
    id: params.skillRunId,
    projectId: params.projectExists ? params.projectId : null,
    messageId: safeMessageId,
    skillName: 'epistemic-auditor',
    slot: 'deep_reasoning',
    providerId: safeProviderId,
    modelId: params.modelId,
    stage: 'studio',
    status: params.status,
    inputSummaryJson: {
      ...params.inputSummary,
      ...(params.rawMessageId ? { rawMessageId: params.rawMessageId } : {}),
    },
    outputSummaryJson: {
      ...params.outputSummary,
      ...(params.rawProviderId ? { rawProviderId: params.rawProviderId } : {}),
    },
    errorMessage: params.errorMessage ?? null,
    latencyMs,
    startedAt: params.startedAt,
    completedAt,
  });
}

export async function runEpistemicAuditor(
  rawInput: EpistemicAuditorInput,
  ctx: SkillExecutionContext,
): Promise<EpistemicAuditorOutput> {
  const startedAt = new Date();
  const projHash = shortHash(ctx.projectId, 6);
  const skillRunId = `sr-aud-${projHash}-${Date.now()}-${++skillRunSeq}`;
  const input = EpistemicAuditorInputSchema.parse(rawInput);
  const rawMessageId = input.messageId ?? null;
  let projectExists = false;
  let rawProviderId: string | null = null;
  let usedModelId: string | null = null;

  try {
    ctx.emitStep?.('Loading governed base graph, slices & staged field presets…');

    const projectRows = await ctx.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, ctx.projectId))
      .limit(1);
    const project = projectRows[0];
    if (!project) {
      throw new ProjectNotFoundError(ctx.projectId);
    }
    projectExists = true;

    if (!(await ctx.modelRouter.isSlotConfigured('deep_reasoning'))) {
      throw new ModelNotConfiguredError('deep_reasoning');
    }

    const [
      allSources,
      allAnchors,
      allSlices,
      poolEntityTypes,
      poolRelationTypes,
      lenses,
      memberships,
      rawNodes,
      rawMentions,
      rawTriples,
      rawTripleSlices,
      rawOverrides,
    ] = await Promise.all([
      ctx.db
        .select()
        .from(schema.sources)
        .where(eq(schema.sources.projectId, ctx.projectId))
        .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
      ctx.db
        .select({
          id: schema.sourceAnchors.id,
          anchorKind: schema.sourceAnchors.anchorKind,
          structuredPayloadJson: schema.sourceAnchors.structuredPayloadJson,
        })
        .from(schema.sourceAnchors)
        .where(eq(schema.sourceAnchors.projectId, ctx.projectId)),
      ctx.db
        .select()
        .from(schema.dataSlices)
        .where(eq(schema.dataSlices.projectId, ctx.projectId))
        .orderBy(asc(schema.dataSlices.sortOrder), asc(schema.dataSlices.id)),
      ctx.db
        .select()
        .from(schema.ontologyEntityTypes)
        .where(eq(schema.ontologyEntityTypes.projectId, ctx.projectId))
        .orderBy(asc(schema.ontologyEntityTypes.sortOrder), asc(schema.ontologyEntityTypes.id)),
      ctx.db
        .select()
        .from(schema.ontologyRelationTypes)
        .where(eq(schema.ontologyRelationTypes.projectId, ctx.projectId))
        .orderBy(asc(schema.ontologyRelationTypes.sortOrder), asc(schema.ontologyRelationTypes.id)),
      ctx.db
        .select()
        .from(schema.ontologyLenses)
        .where(eq(schema.ontologyLenses.projectId, ctx.projectId))
        .orderBy(asc(schema.ontologyLenses.sortOrder), asc(schema.ontologyLenses.id)),
      ctx.db
        .select()
        .from(schema.lensTypeMemberships)
        .where(eq(schema.lensTypeMemberships.projectId, ctx.projectId))
        .orderBy(asc(schema.lensTypeMemberships.sortOrder), asc(schema.lensTypeMemberships.id)),
      ctx.db
        .select()
        .from(schema.canonicalNodes)
        .where(eq(schema.canonicalNodes.projectId, ctx.projectId))
        .orderBy(asc(schema.canonicalNodes.createdAt), asc(schema.canonicalNodes.id)),
      ctx.db
        .select()
        .from(schema.entityMentions)
        .where(eq(schema.entityMentions.projectId, ctx.projectId))
        .orderBy(asc(schema.entityMentions.createdAt), asc(schema.entityMentions.id)),
      ctx.db
        .select()
        .from(schema.relationTriples)
        .where(eq(schema.relationTriples.projectId, ctx.projectId))
        .orderBy(asc(schema.relationTriples.createdAt), asc(schema.relationTriples.id)),
      ctx.db
        .select()
        .from(schema.tripleSlices)
        .where(eq(schema.tripleSlices.projectId, ctx.projectId))
        .orderBy(asc(schema.tripleSlices.sortOrder), asc(schema.tripleSlices.id)),
      ctx.db
        .select()
        .from(schema.userGraphOverrides)
        .where(eq(schema.userGraphOverrides.projectId, ctx.projectId))
        .orderBy(asc(schema.userGraphOverrides.createdAt), asc(schema.userGraphOverrides.id)),
    ]);

    const includedSources = allSources.filter((s) => !s.isStagedPreset && s.included);
    const includedSourceMap = new Map(includedSources.map((s) => [s.id, s]));
    const anchorsById = new Map(allAnchors.map((a) => [a.id, a]));
    const stagedPresetSources = allSources.filter(
      (s) => s.isStagedPreset && Boolean(s.presetId || s.id),
    );
    const availableStagedPresetIds = new Set<string>(
      stagedPresetSources.map((s) => (s.presetId || s.id).trim()).filter(Boolean),
    );

    const focusedSlices = allSlices.filter(
      (sl) => !sl.isStagedPreset && sl.focused && includedSourceMap.has(sl.sourceId),
    );
    const focusedSliceMap = new Map(focusedSlices.map((sl) => [sl.id, sl]));

    const sliceIdsByTriple = new Map<string, string[]>();
    for (const ts of rawTripleSlices) {
      const list = sliceIdsByTriple.get(ts.tripleId) ?? [];
      list.push(ts.sliceId);
      sliceIdsByTriple.set(ts.tripleId, list);
    }

    const overrideRules: OverrideRuleInput[] = rawOverrides
      .filter((ov) => ov.active)
      .map((ov) => ({
        id: ov.id,
        overrideKind: ov.overrideKind as OverrideRuleInput['overrideKind'],
        targetNodeId: ov.targetNodeId,
        mergedIntoNodeId: ov.mergedIntoNodeId,
        targetEdgeId: ov.targetEdgeId,
        fromNodeId: ov.fromNodeId,
        relationTypeId: ov.relationTypeId,
        toNodeId: ov.toNodeId,
        payload: ov.payloadJson as OverrideRuleInput['payload'],
        reason: ov.reason,
        active: ov.active,
      }));

    const governed = applyUserGraphOverrides({
      canonicalNodes: rawNodes.map((n) => ({
        id: n.id,
        canonicalName: n.canonicalName,
        primaryTypeId: n.primaryTypeId,
        aliases: [...(n.aliases ?? [])],
        layoutX: n.layoutX,
        layoutY: n.layoutY,
      })),
      mentions: rawMentions
        .filter((m) => !m.isStagedPreset)
        .map((m) => ({
          id: m.id,
          canonicalNodeId: m.canonicalNodeId,
          canonicalName: m.canonicalName,
          entityTypeId: m.entityTypeId,
          sourceId: m.sourceId,
          sliceId: m.sliceId ?? undefined,
          anchorId: m.anchorId ?? undefined,
          segmentId: m.segmentId ?? undefined,
          regionId: m.regionId ?? undefined,
          locator: m.locator,
          excerpt: m.excerpt,
          confidence: m.confidence,
          rationale: m.rationale,
          status: m.status,
        })),
      relations: rawTriples
        .filter((t) => !t.isStagedPreset && t.active)
        .map((t) => ({
          id: t.id,
          relationTypeId: t.relationTypeId,
          fromNodeId: t.fromNodeId,
          toNodeId: t.toNodeId,
          sourceIds: [...(t.sourceIds ?? [])],
          sliceIds: sliceIdsByTriple.get(t.id) ?? [],
          evidenceNote: t.evidenceNote,
          confidence: t.confidence,
          status: t.status,
          trustTier: t.trustTier,
          edgeNature: t.edgeNature,
          judgmentReason: t.judgmentReason ?? undefined,
        })),
      overrides: overrideRules,
      nodeMergedIntoMap: new Map(rawNodes.map((n) => [n.id, n.mergedIntoId])),
    });

    if (focusedSlices.length === 0 || governed.canonicalNodes.length === 0) {
      const fallbackGap: EvidenceGapAction = {
        id: 'gap-curate-first',
        label: 'Add & Focus Field Evidence',
        detail:
          'Curate focused Stage 01 slices and extract base entities before running cross-source epistemic audit.',
        actionType: 'open_add_source',
        payload: 'modal',
      };
      await recordSkillRun(ctx.db, {
        skillRunId,
        projectExists,
        projectId: ctx.projectId,
        rawMessageId,
        rawProviderId: null,
        modelId: null,
        status: 'succeeded',
        inputSummary: {
          focusedSliceCount: focusedSlices.length,
          nodeCount: governed.canonicalNodes.length,
        },
        outputSummary: { skipped: true },
        startedAt,
      });
      const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
      return {
        tensionsInferred: 0,
        tensionCount: 0,
        hypothesesInferred: 0,
        hypothesisCount: 0,
        inferredTripleIds: [],
        isolatedClaimNodeIds: [],
        brokenChainNotes: [],
        evidenceGaps: [fallbackGap],
        replyText:
          'Base knowledge graph has no focused entities yet; add or focus Stage 01 slices first.',
        pageUpdate: {
          stage: 'studio',
          summary: 'Awaiting base graph entities before epistemic audit.',
        },
        actions: [
          {
            id: 'act-add-source',
            label: 'Add Field Source',
            actionType: 'open_add_source',
            payload: 'modal',
          },
        ],
        skillRunId,
        workspace,
      };
    }

    const preLocks = buildAuditLockSets({
      rawNodes,
      rawTriples,
      rawOverrides,
    });

    // Deterministic structural diagnostics: isolated claims (孤证) & broken causal chains (断链)
    const entityTypeById = new Map(poolEntityTypes.map((et) => [et.id, et]));
    const relationTypeById = new Map(poolRelationTypes.map((rt) => [rt.id, rt]));

    const activeLensRow =
      lenses.find((l) => l.slug === project.activeLensId || l.id === project.activeLensId) ??
      lenses[0] ??
      null;
    const activeLensRelIds = new Set<string>(
      activeLensRow
        ? memberships
            .filter((m) => m.lensId === activeLensRow.id && m.memberKind === 'relation' && m.relationTypeId)
            .map((m) => m.relationTypeId!)
        : poolRelationTypes.map((rt) => rt.id),
    );

    const relationAliasMap = new Map<string, typeof poolRelationTypes[number]>();
    const relationSearchCorpusById = new Map<string, string>();
    for (const rt of poolRelationTypes) {
      relationAliasMap.set(rt.id.toLowerCase(), rt);
      relationAliasMap.set(normalizeTextKey(rt.id), rt);
      relationAliasMap.set(normalizeTextKey(rt.name), rt);
      relationAliasMap.set(normalizeTextKey(rt.label), rt);
      relationSearchCorpusById.set(rt.id, `${rt.id} ${rt.name} ${rt.label}`);
    }
    const orderedRelMemberships = [
      ...memberships.filter((m) => activeLensRow && m.lensId === activeLensRow.id),
      ...memberships.filter((m) => !activeLensRow || m.lensId !== activeLensRow.id),
    ];
    for (const m of orderedRelMemberships) {
      if (m.memberKind !== 'relation' || !m.relationTypeId) continue;
      const rt = relationTypeById.get(m.relationTypeId);
      if (!rt) continue;
      const prevCorpus = relationSearchCorpusById.get(rt.id) ?? '';
      relationSearchCorpusById.set(
        rt.id,
        `${prevCorpus} ${m.overrideName ?? ''} ${m.overrideLabel ?? ''}`.trim(),
      );
      if (m.overrideName) {
        const normOvName = normalizeTextKey(m.overrideName);
        if (normOvName && !relationAliasMap.has(normOvName)) {
          relationAliasMap.set(normOvName, rt);
        }
        if (!relationAliasMap.has(m.overrideName.trim().toLowerCase())) {
          relationAliasMap.set(m.overrideName.trim().toLowerCase(), rt);
        }
      }
      if (m.overrideLabel) {
        const normOvLabel = normalizeTextKey(m.overrideLabel);
        if (normOvLabel && !relationAliasMap.has(normOvLabel)) {
          relationAliasMap.set(normOvLabel, rt);
        }
      }
    }

    const sourcesPerNode = new Map<string, Set<string>>();
    for (const m of governed.mentions) {
      if (m.status === 'rejected') continue;
      if (!includedSourceMap.has(m.sourceId)) continue;
      if (m.sliceId && !focusedSliceMap.has(m.sliceId)) continue;
      const set = sourcesPerNode.get(m.canonicalNodeId) ?? new Set<string>();
      set.add(m.sourceId);
      sourcesPerNode.set(m.canonicalNodeId, set);
    }

    const structuralIsolatedNodeIds = governed.canonicalNodes
      .filter((n) => (sourcesPerNode.get(n.id)?.size ?? 0) === 1)
      .map((n) => n.id);

    const structuralBrokenChains: string[] = [];
    for (const node of governed.canonicalNodes) {
      const etName = `${node.primaryTypeId} ${entityTypeById.get(node.primaryTypeId)?.name ?? ''}`.toLowerCase();
      if (/(incident|condition|fault|hazard|blackout|故障|事件|异常)/.test(etName)) {
        const hasVerifiedIncomingCause = governed.relations.some((r) => {
          if (r.toNodeId !== node.id || r.edgeNature !== 'observed' || r.status !== 'verified') {
            return false;
          }
          const corpus = relationSearchCorpusById.get(r.relationTypeId) ?? '';
          return /(CAUS|TRIGGER|LEAD|PRODUC|DRIV)/i.test(corpus);
        });
        if (!hasVerifiedIncomingCause) {
          structuralBrokenChains.push(
            `Outcome/incident "${node.canonicalName}" [${node.id}] lacks a verified observed physical/causal link.`,
          );
        }
      }
    }

    for (const sl of focusedSlices) {
      if (
        sl.epistemicBoundary &&
        /(cannot alone prove|untested|interior|not inspected|no sensor|未拆检|不能单独证明|缺乏)/.test(
          sl.epistemicBoundary.toLowerCase(),
        )
      ) {
        structuralBrokenChains.push(
          `Slice [${sl.id}] epistemic boundary: ${sl.epistemicBoundary}`,
        );
      }
    }

    ctx.emitStep?.('Auditing cross-source contradictions, causal hypotheses & field blind spots…');

    const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);
    const promptNodes = orderGraphItemsBalancedAcrossSources(
      governed.canonicalNodes.map((n) => ({
        ...n,
        sourceIds: Array.from(sourcesPerNode.get(n.id) ?? []),
      })),
      includedSources,
      MAX_AUDIT_NODES,
    );
    const promptEdges = orderGraphItemsBalancedAcrossSources(
      governed.relations.map((r) => ({
        ...r,
        sourceIds:
          r.sourceIds.length > 0
            ? r.sourceIds
            : Array.from(
                new Set(
                  r.sliceIds
                    .map((sid) => focusedSliceMap.get(sid)?.sourceId)
                    .filter((sid): sid is string => Boolean(sid)),
                ),
              ),
      })),
      includedSources,
      MAX_AUDIT_EDGES,
    );
    const structuralIsolatedSet = new Set(structuralIsolatedNodeIds);
    const promptIsolatedSeen = new Set<string>();
    const promptIsolatedNodeIds: string[] = [];
    for (const pn of promptNodes) {
      if (structuralIsolatedSet.has(pn.id) && !promptIsolatedSeen.has(pn.id)) {
        promptIsolatedSeen.add(pn.id);
        promptIsolatedNodeIds.push(pn.id);
        if (promptIsolatedNodeIds.length >= MAX_AUDIT_ISOLATED_NODE_IDS) break;
      }
    }
    if (promptIsolatedNodeIds.length < MAX_AUDIT_ISOLATED_NODE_IDS) {
      for (const id of structuralIsolatedNodeIds) {
        if (!promptIsolatedSeen.has(id)) {
          promptIsolatedSeen.add(id);
          promptIsolatedNodeIds.push(id);
          if (promptIsolatedNodeIds.length >= MAX_AUDIT_ISOLATED_NODE_IDS) break;
        }
      }
    }
    const promptSlices = sampleSlicesBalancedAcrossSources({
      slices: focusedSlices,
      sources: includedSources,
      maxSlices: MAX_AUDIT_SLICES,
      anchorsById,
    });
    interface AuditRenderTier {
      maxSliceIds: number;
      maxNodeSources: number;
      nodeNameChars: number;
      evidenceNoteChars: number;
      sliceHeadlineChars: number;
      sliceSummaryChars: number;
      boundaryChars: number;
      locatorChars: number;
      nodeCount: number;
      edgeCount: number;
      sliceCount: number;
    }

    const renderAuditPrompt = (tier: AuditRenderTier): string => {
      const nodesForTier = promptNodes.slice(0, tier.nodeCount);
      const edgesForTier = promptEdges.slice(0, tier.edgeCount);
      const slicesForTier = promptSlices.slice(0, tier.sliceCount);

      return [
        `Project: ${project.title} (${project.caseDossierTitle})`,
        input.prompt ? `Researcher Audit Focus: ${capPromptText(input.prompt, 240)}` : null,
        input.focusItemId ? `Focused Graph Item ID: ${input.focusItemId}` : null,
        input.readOnly
          ? 'Answer the researcher using the available evidence. Treat proposed inferences as unverified and do not claim any change to the graph.'
          : null,
        '',
        `Governed Canonical Nodes (${nodesForTier.length}${
          nodesForTier.length < governed.canonicalNodes.length
            ? ` of ${governed.canonicalNodes.length}`
            : ''
        }):`,
        ...nodesForTier.map(
          (n) =>
            `- [${n.id}] "${capPromptText(n.canonicalName, tier.nodeNameChars)}" (type=${n.primaryTypeId}, sources=[${n.sourceIds.slice(0, tier.maxNodeSources).join(', ')}])`,
        ),
        '',
        `Available Directed Relation Types (${poolRelationTypes.length}):`,
        ...poolRelationTypes.map(
          (rt) =>
            `- [${rt.id}] ${rt.name} ("${rt.label}"): ${rt.fromTypeId} -> ${rt.toTypeId}${
              activeLensRelIds.has(rt.id) ? ' [active-lens]' : ''
            }`,
        ),
        '',
        `Existing Governed Edges (${edgesForTier.length}${
          edgesForTier.length < governed.relations.length
            ? ` of ${governed.relations.length}`
            : ''
        }):`,
        ...(edgesForTier.length > 0
          ? edgesForTier.map(
              (r) =>
                `- [${r.id}] (${r.edgeNature ?? 'observed'}, ${r.status}): ${r.fromNodeId} -[${r.relationTypeId}]-> ${r.toNodeId}${
                  tier.maxSliceIds > 0
                    ? ` | slices=[${r.sliceIds.slice(0, tier.maxSliceIds).join(', ')}]`
                    : ''
                } | ${capPromptText(r.evidenceNote, tier.evidenceNoteChars)}`,
            )
          : ['- (none)']),
        '',
        `DISMISSED LEADS — FORBIDDEN TO RE-INFER (${preLocks.suppressedSemanticEdges.size}):`,
        ...(preLocks.suppressedSemanticEdges.size > 0
          ? Array.from(preLocks.suppressedSemanticEdges).map((k) => `- ${k}`)
          : ['- (none)']),
        '',
        `Structural Single-Source Nodes (孤证${
          promptIsolatedNodeIds.length < structuralIsolatedNodeIds.length
            ? `, ${promptIsolatedNodeIds.length} of ${structuralIsolatedNodeIds.length}`
            : ''
        }): ${promptIsolatedNodeIds.join(', ') || '(none)'}`,
        `Structural Broken-Chain Cues (断链):`,
        ...(structuralBrokenChains.length > 0
          ? structuralBrokenChains.slice(0, 8).map((c) => `- ${capPromptText(c, 140)}`)
          : ['- (none)']),
        '',
        `Available Staged Field Presets (${stagedPresetSources.length}):`,
        ...(stagedPresetSources.length > 0
          ? stagedPresetSources.map(
              (s) => `- presetId="${s.presetId ?? s.id}": ${s.title} — ${s.summary}`,
            )
          : ['- (NONE — do NOT emit ingest_preset; use open_add_source or review_lead)']),
        '',
        `Focused Empirical Slices (stratified sample ${slicesForTier.length} of ${focusedSlices.length}):`,
        ...slicesForTier.map((sl) => {
          const src = includedSourceMap.get(sl.sourceId);
          return `- [${sl.id}] (source=${sl.sourceId} · ${src?.modality ?? 'document'} · ${capPromptText(sl.locator, tier.locatorChars)}): ${capPromptText(sl.headline, tier.sliceHeadlineChars)} | ${capPromptText(sl.summary, tier.sliceSummaryChars)}${
            tier.boundaryChars > 0 && sl.epistemicBoundary
              ? ` | Boundary: ${capPromptText(sl.epistemicBoundary, tier.boundaryChars)}`
              : ''
          }`;
        }),
      ]
        .filter((line): line is string => line !== null)
        .join('\n');
    };

    const fullAuditCounts = {
      nodeCount: promptNodes.length,
      edgeCount: promptEdges.length,
      sliceCount: promptSlices.length,
    };
    const auditTiers: AuditRenderTier[] = [
      {
        maxSliceIds: 3,
        maxNodeSources: 3,
        nodeNameChars: 64,
        evidenceNoteChars: 110,
        sliceHeadlineChars: 100,
        sliceSummaryChars: 140,
        boundaryChars: 80,
        locatorChars: 36,
        ...fullAuditCounts,
      },
      {
        maxSliceIds: 1,
        maxNodeSources: 1,
        nodeNameChars: 48,
        evidenceNoteChars: 85,
        sliceHeadlineChars: 85,
        sliceSummaryChars: 110,
        boundaryChars: 50,
        locatorChars: 24,
        ...fullAuditCounts,
      },
      {
        maxSliceIds: 0,
        maxNodeSources: 1,
        nodeNameChars: 40,
        evidenceNoteChars: 65,
        sliceHeadlineChars: 72,
        sliceSummaryChars: 96,
        boundaryChars: 0,
        locatorChars: 18,
        ...fullAuditCounts,
      },
    ];

    let auditPrompt = renderAuditPrompt(auditTiers[0]!);
    for (let tIdx = 1; tIdx < auditTiers.length && auditPrompt.length > MAX_AUDIT_PROMPT_CHARS; tIdx++) {
      auditPrompt = renderAuditPrompt(auditTiers[tIdx]!);
    }

    if (auditPrompt.length > MAX_AUDIT_PROMPT_CHARS) {
      const minFloor = (len: number) =>
        len === 0 ? 0 : Math.min(len, Math.max(1, includedSources.length));
      let safetyTier: AuditRenderTier = { ...auditTiers[auditTiers.length - 1]! };
      for (let pass = 0; pass < 4 && auditPrompt.length > MAX_AUDIT_PROMPT_CHARS; pass++) {
        safetyTier = {
          ...safetyTier,
          nodeCount: Math.max(minFloor(promptNodes.length), Math.floor(safetyTier.nodeCount * 0.8)),
          edgeCount: Math.max(minFloor(promptEdges.length), Math.floor(safetyTier.edgeCount * 0.8)),
          sliceCount: Math.max(
            minFloor(promptSlices.length),
            Math.floor(safetyTier.sliceCount * 0.8),
          ),
        };
        auditPrompt = renderAuditPrompt(safetyTier);
      }
    }

    const llmRes = await ctx.modelRouter.generateStructured({
      slot: 'deep_reasoning',
      schemaName: 'epistemic_audit',
      outputSchema: EpistemicAuditLlmSchema,
      systemInstruction: skillDoc.body,
      userPrompt: auditPrompt,
    });

    rawProviderId = llmRes.providerId;
    usedModelId = llmRes.modelId;
    const auditData = llmRes.data;

    ctx.emitStep?.('Validating inferred leads against Domain -> Range & user_graph_overrides…');

    let tensionsInferred = 0;
    let hypothesesInferred = 0;
    const inferredTripleIds: string[] = [];
    const activeDashedLeadIds: string[] = [];

    await ctx.db.transaction(async (tx) => {
      const [freshNodes, freshTriples, freshOverrides] = await Promise.all([
        tx
          .select()
          .from(schema.canonicalNodes)
          .where(eq(schema.canonicalNodes.projectId, ctx.projectId)),
        tx
          .select()
          .from(schema.relationTriples)
          .where(eq(schema.relationTriples.projectId, ctx.projectId)),
        tx
          .select()
          .from(schema.userGraphOverrides)
          .where(eq(schema.userGraphOverrides.projectId, ctx.projectId))
          .orderBy(asc(schema.userGraphOverrides.createdAt), asc(schema.userGraphOverrides.id)),
      ]);

      const txLocks = buildAuditLockSets({
        rawNodes: freshNodes,
        rawTriples: freshTriples,
        rawOverrides: freshOverrides,
      });

      // Build node lookup with fresh overrides applied
      const survivingNodeById = new Map<
        string,
        { id: string; canonicalName: string; primaryTypeId: string; aliases: string[] }
      >();
      const nodeIdByNormName = new Map<string, string>();

      for (const n of freshNodes) {
        const rId = txLocks.resolveNodeId(n.id);
        if (rId !== n.id || txLocks.deletedNodeIds.has(n.id)) continue;
        survivingNodeById.set(n.id, {
          id: n.id,
          canonicalName: n.canonicalName,
          primaryTypeId: n.primaryTypeId,
          aliases: n.aliases ?? [],
        });
      }

      const rawOriginalTypeById = new Map<string, string>(
        freshNodes.map((n) => [n.id, n.primaryTypeId]),
      );
      const retypedNodeIds = new Set<string>();

      // Apply retype_node & rename_node overrides to survivingNodeById
      for (const ov of freshOverrides) {
        if (!ov.active || !ov.targetNodeId) continue;
        const rId = txLocks.resolveNodeId(ov.targetNodeId);
        const node = survivingNodeById.get(rId);
        if (!node) continue;
        const payload = ov.payloadJson as Record<string, unknown>;
        if (ov.overrideKind === 'rename_node' && typeof payload.newName === 'string' && payload.newName.trim()) {
          node.canonicalName = payload.newName.trim();
        }
        if (
          ov.overrideKind === 'retype_node' &&
          typeof payload.newEntityTypeId === 'string' &&
          payload.newEntityTypeId.trim()
        ) {
          node.primaryTypeId = payload.newEntityTypeId.trim();
          retypedNodeIds.add(rId);
        }
      }

      for (const node of survivingNodeById.values()) {
        nodeIdByNormName.set(normalizeTextKey(node.canonicalName), node.id);
        for (const a of node.aliases) {
          nodeIdByNormName.set(normalizeTextKey(a), node.id);
        }
      }

      const resolveAuditNode = (rawRef: string): string | null => {
        const trimmed = (rawRef || '').trim();
        if (!trimmed) return null;
        const redirected = txLocks.resolveNodeId(trimmed);
        if (survivingNodeById.has(redirected) && !txLocks.deletedNodeIds.has(redirected)) {
          return redirected;
        }
        const byName = nodeIdByNormName.get(normalizeTextKey(trimmed));
        if (byName && survivingNodeById.has(byName) && !txLocks.deletedNodeIds.has(byName)) {
          return byName;
        }
        return null;
      };

      const getNatureRegex = (nature: 'tension' | 'hypothesis'): RegExp =>
        nature === 'tension'
          ? /(CONTRADICT|CONFLICT|INVALIDAT|DISPUT|MISMATCH|TENSION|INCONSIST|矛盾|冲突|张力)/i
          : /(CAUS|TRIGGER|LEAD|PRODUC|DRIV|INDUC|HYPOTH|导致|引发|诱发|机制|假设)/i;

      const matchesNatureRegex = (
        rt: typeof poolRelationTypes[number],
        nature: 'tension' | 'hypothesis',
      ): boolean => {
        const corpus = relationSearchCorpusById.get(rt.id) ?? `${rt.id} ${rt.name} ${rt.label}`;
        return getNatureRegex(nature).test(corpus);
      };

      const resolveDirectPoolRelation = (preferredId: string) => {
        const trimmed = (preferredId || '').trim();
        if (!trimmed) return null;
        const norm = normalizeTextKey(trimmed);
        const directHit =
          relationTypeById.get(trimmed) ??
          relationAliasMap.get(trimmed.toLowerCase()) ??
          (norm ? relationAliasMap.get(norm) : undefined) ??
          null;
        if (directHit) return directHit;

        // Recognize canonical natural-language causal / conflict stems against pool + per-lens relation corpus
        if (/^(?:causes?|caused by|causes fault|triggers?|triggered by|leads? to|induces?)$/.test(norm)) {
          const causalMatches = poolRelationTypes
            .filter((rt) => matchesNatureRegex(rt, 'hypothesis'))
            .sort((a, b) => (activeLensRelIds.has(b.id) ? 1 : 0) - (activeLensRelIds.has(a.id) ? 1 : 0));
          if (causalMatches.length > 0) return causalMatches[0]!;
        }
        if (/^(?:contradicts?|conflicts?|conflicts? with|invalidates?|disputes?|mismatches?)$/.test(norm)) {
          const conflictMatches = poolRelationTypes
            .filter((rt) => matchesNatureRegex(rt, 'tension'))
            .sort((a, b) => (activeLensRelIds.has(b.id) ? 1 : 0) - (activeLensRelIds.has(a.id) ? 1 : 0));
          if (conflictMatches.length > 0) return conflictMatches[0]!;
        }
        return null;
      };

      const isSemKeyLockedOrSuppressed = (key: string): boolean =>
        txLocks.suppressedSemanticEdges.has(key) ||
        txLocks.lockedObservedEdges.has(key) ||
        txLocks.lockedEdgeNatureMap.has(key);

      const findFallbackRelationTypeForUnknownRef = (
        fromId: string,
        toId: string,
        fromTypeId: string,
        toTypeId: string,
        nature: 'tension' | 'hypothesis',
      ): { rtId: string; swapped: boolean } | null => {
        // Mandatory filter: ONLY consider pool relations matching natureRegex (never CLAIMS_REPAIR_OF / LOCATED_AT)
        const natureCandidates = poolRelationTypes.filter((rt) => matchesNatureRegex(rt, nature));
        if (natureCandidates.length === 0) return null;

        // If ANY nature-matching pool relation between (fromId, toId) is already locked or suppressed in either direction, block immediately!
        for (const rt of natureCandidates) {
          const fwdKey = `${fromId}|${rt.id}|${toId}`;
          const revKey = `${toId}|${rt.id}|${fromId}`;
          if (isSemKeyLockedOrSuppressed(fwdKey) || isSemKeyLockedOrSuppressed(revKey)) {
            return null;
          }
        }

        const orderedCandidates = [...natureCandidates].sort((a, b) => {
          const score = (rt: typeof poolRelationTypes[number]) =>
            activeLensRelIds.has(rt.id) ? 4 : 0;
          return score(b) - score(a);
        });

        for (const cand of orderedCandidates) {
          const fwdKey = `${fromId}|${cand.id}|${toId}`;
          const revKey = `${toId}|${cand.id}|${fromId}`;
          if (
            cand.fromTypeId === fromTypeId &&
            cand.toTypeId === toTypeId &&
            !isSemKeyLockedOrSuppressed(fwdKey) &&
            !isSemKeyLockedOrSuppressed(revKey)
          ) {
            return { rtId: cand.id, swapped: false };
          }
        }
        for (const cand of orderedCandidates) {
          const fwdKey = `${fromId}|${cand.id}|${toId}`;
          const revKey = `${toId}|${cand.id}|${fromId}`;
          if (
            cand.fromTypeId === toTypeId &&
            cand.toTypeId === fromTypeId &&
            !isSemKeyLockedOrSuppressed(fwdKey) &&
            !isSemKeyLockedOrSuppressed(revKey)
          ) {
            return { rtId: cand.id, swapped: true };
          }
        }

        return null;
      };

      const activeTripleBySemKey = new Map<string, typeof freshTriples[number]>();
      for (const t of freshTriples) {
        if (!t.active || t.isStagedPreset) continue;
        const rFrom = txLocks.resolveNodeId(t.fromNodeId);
        const rTo = txLocks.resolveNodeId(t.toNodeId);
        const key = `${rFrom}|${t.relationTypeId}|${rTo}`;
        activeTripleBySemKey.set(key, t);
        if (
          !txLocks.suppressedSemanticEdges.has(key) &&
          (t.edgeNature === 'tension' || t.edgeNature === 'hypothesis')
        ) {
          activeDashedLeadIds.push(t.id);
        }
      }

      if (input.readOnly) return;

      const now = new Date();
      let leadSeq = 0;

      for (const cand of auditData.inferredTriples) {
        let fromId = resolveAuditNode(cand.fromNodeId);
        let toId = resolveAuditNode(cand.toNodeId);
        if (!fromId || !toId || fromId === toId) continue;

        const validSliceIds = Array.from(
          new Set(cand.sliceIds.map((s) => s.trim()).filter((s) => focusedSliceMap.has(s))),
        );
        if (validSliceIds.length === 0) continue;
        const sourceIds = Array.from(
          new Set(validSliceIds.map((sid) => focusedSliceMap.get(sid)!.sourceId)),
        );
        if (cand.edgeNature === 'tension' && sourceIds.length < 2) continue;

        const fromNode = survivingNodeById.get(fromId)!;
        const toNode = survivingNodeById.get(toId)!;

        // 1. Resolve explicit pool / per-lens relation type FIRST and check override locks on BOTH directions immediately!
        const direct = resolveDirectPoolRelation(cand.relationTypeId);
        let aligned: { rtId: string; swapped: boolean } | null = null;

        if (direct) {
          const directFwdKey = `${fromId}|${direct.id}|${toId}`;
          const directRevKey = `${toId}|${direct.id}|${fromId}`;
          if (
            isSemKeyLockedOrSuppressed(directFwdKey) ||
            isSemKeyLockedOrSuppressed(directRevKey)
          ) {
            continue;
          }

          // Only allow `direct` itself (forward or swapped) — NEVER rewrite a known pool relation into an unrelated relation!
          const origFromType = rawOriginalTypeById.get(fromId) ?? fromNode.primaryTypeId;
          const origToType = rawOriginalTypeById.get(toId) ?? toNode.primaryTypeId;

          const exactFwd =
            direct.fromTypeId === fromNode.primaryTypeId &&
            direct.toTypeId === toNode.primaryTypeId;
          const exactSwap =
            direct.fromTypeId === toNode.primaryTypeId &&
            direct.toTypeId === fromNode.primaryTypeId;

          const matchesEndpoint = (expectedType: string, nodeId: string, curType: string, origType: string) =>
            expectedType === curType || (retypedNodeIds.has(nodeId) && expectedType === origType);

          const anchoredFwd =
            direct.fromTypeId === fromNode.primaryTypeId ||
            direct.fromTypeId === origFromType ||
            direct.toTypeId === toNode.primaryTypeId ||
            direct.toTypeId === origToType;
          const anchoredSwap =
            direct.fromTypeId === toNode.primaryTypeId ||
            direct.fromTypeId === origToType ||
            direct.toTypeId === fromNode.primaryTypeId ||
            direct.toTypeId === origFromType;

          if (exactFwd) {
            aligned = { rtId: direct.id, swapped: false };
          } else if (exactSwap) {
            aligned = { rtId: direct.id, swapped: true };
          } else if (
            anchoredFwd &&
            matchesEndpoint(direct.fromTypeId, fromId, fromNode.primaryTypeId, origFromType) &&
            matchesEndpoint(direct.toTypeId, toId, toNode.primaryTypeId, origToType)
          ) {
            aligned = { rtId: direct.id, swapped: false };
          } else if (
            anchoredSwap &&
            matchesEndpoint(direct.fromTypeId, toId, toNode.primaryTypeId, origToType) &&
            matchesEndpoint(direct.toTypeId, fromId, fromNode.primaryTypeId, origFromType)
          ) {
            aligned = { rtId: direct.id, swapped: true };
          } else {
            continue;
          }
        } else {
          aligned = findFallbackRelationTypeForUnknownRef(
            fromId,
            toId,
            fromNode.primaryTypeId,
            toNode.primaryTypeId,
            cand.edgeNature,
          );
        }

        if (!aligned) continue;

        if (aligned.swapped) {
          const tmp = fromId;
          fromId = toId;
          toId = tmp;
        }
        const relTypeId = aligned.rtId;
        const semKey = `${fromId}|${relTypeId}|${toId}`;
        const revSemKey = `${toId}|${relTypeId}|${fromId}`;

        // Strict user_graph_overrides compliance: NEVER resurrect dismissed leads or demote observed facts!
        if (isSemKeyLockedOrSuppressed(semKey) || isSemKeyLockedOrSuppressed(revSemKey)) continue;

        const cleanEvidenceNote =
          cand.evidenceNote.trim() ||
          `${cand.edgeNature === 'tension' ? 'Cross-source tension' : 'Causal hypothesis'} grounded in ${validSliceIds.join(', ')}.`;
        const cleanJudgmentReason =
          cand.judgmentReason.trim() ||
          (cand.edgeNature === 'tension'
            ? 'Cross-source empirical discrepancy requiring field verification.'
            : 'Plausible causal mechanism inferred across slices; intermediate physical link pending confirmation.');
        const cleanConfidence = Math.max(
          0.1,
          Math.min(0.99, Number.isFinite(cand.confidence) ? cand.confidence : 0.76),
        );

        const existing = activeTripleBySemKey.get(semKey);
        if (existing) {
          if (existing.edgeNature === 'observed' && existing.status === 'verified') {
            continue;
          }
          const mergedSourceIds = Array.from(
            new Set([...(existing.sourceIds ?? []), ...sourceIds]),
          );
          await tx
            .update(schema.relationTriples)
            .set({
              edgeNature: cand.edgeNature,
              status: 'suggested',
              trustTier: 'high_stakes',
              evidenceNote: cleanEvidenceNote,
              judgmentReason: cleanJudgmentReason,
              confidence: cleanConfidence,
              sourceIds: mergedSourceIds,
              updatedAt: now,
            })
            .where(eq(schema.relationTriples.id, existing.id));

          for (let sIdx = 0; sIdx < validSliceIds.length; sIdx++) {
            const sid = validSliceIds[sIdx]!;
            const sl = focusedSliceMap.get(sid)!;
            await tx
              .insert(schema.tripleSlices)
              .values({
                id: `ts-${existing.id}-${sid}`,
                projectId: ctx.projectId,
                tripleId: existing.id,
                sliceId: sid,
                sourceId: sl.sourceId,
                sortOrder: sIdx,
              })
              .onConflictDoNothing();
          }

          inferredTripleIds.push(existing.id);
          if (!activeDashedLeadIds.includes(existing.id)) {
            activeDashedLeadIds.push(existing.id);
          }
          if (cand.edgeNature === 'tension') tensionsInferred++;
          else hypothesesInferred++;
          continue;
        }

        const tripleId = `rel-aud-${projHash}-${shortHash(`${semKey}-${++leadSeq}`, 8)}`;
        await tx.insert(schema.relationTriples).values({
          id: tripleId,
          projectId: ctx.projectId,
          relationTypeId: relTypeId,
          fromNodeId: fromId,
          toNodeId: toId,
          edgeNature: cand.edgeNature,
          status: 'suggested',
          trustTier: 'high_stakes',
          evidenceNote: cleanEvidenceNote,
          judgmentReason: cleanJudgmentReason,
          confidence: cleanConfidence,
          sourceIds,
          active: true,
          origin: 'agent',
          isStagedPreset: false,
          presetId: null,
          createdAt: new Date(now.getTime() + leadSeq),
          updatedAt: new Date(now.getTime() + leadSeq),
        });

        for (let sIdx = 0; sIdx < validSliceIds.length; sIdx++) {
          const sid = validSliceIds[sIdx]!;
          const sl = focusedSliceMap.get(sid)!;
          await tx
            .insert(schema.tripleSlices)
            .values({
              id: `ts-${tripleId}-${sid}`,
              projectId: ctx.projectId,
              tripleId,
              sliceId: sid,
              sourceId: sl.sourceId,
              sortOrder: sIdx,
            })
            .onConflictDoNothing();
        }

        activeTripleBySemKey.set(semKey, {
          id: tripleId,
          projectId: ctx.projectId,
          relationTypeId: relTypeId,
          fromNodeId: fromId,
          toNodeId: toId,
          edgeNature: cand.edgeNature,
          status: 'suggested',
          trustTier: 'high_stakes',
          evidenceNote: cleanEvidenceNote,
          judgmentReason: cleanJudgmentReason,
          confidence: cleanConfidence,
          sourceIds,
          active: true,
          origin: 'agent',
          isStagedPreset: false,
          presetId: null,
          createdAt: now,
          updatedAt: now,
        });

        inferredTripleIds.push(tripleId);
        activeDashedLeadIds.push(tripleId);
        if (cand.edgeNature === 'tension') tensionsInferred++;
        else hypothesesInferred++;
      }
    });

    // Combine & validate isolatedClaimNodeIds, brokenChainNotes, and EvidenceGapAction[]
    const survivingGovIds = new Set(governed.canonicalNodes.map((n) => n.id));
    const finalIsolatedIds = Array.from(
      new Set([
        ...structuralIsolatedNodeIds,
        ...auditData.isolatedClaimNodeIds
          .map((id) => preLocks.resolveNodeId(id.trim()))
          .filter((id) => survivingGovIds.has(id)),
      ]),
    );

    const finalBrokenChains = Array.from(
      new Set([
        ...auditData.brokenChainNotes.map((s) => s.trim()).filter(Boolean),
        ...structuralBrokenChains,
      ]),
    ).slice(0, 8);

    const validatedGaps: EvidenceGapAction[] = [];
    const seenGapKeys = new Set<string>();

    for (let i = 0; i < auditData.evidenceGaps.length; i++) {
      const rawGap = auditData.evidenceGaps[i]!;
      const label = rawGap.label.trim() || `Field Evidence Gap ${i + 1}`;
      const detail =
        rawGap.detail.trim() ||
        'Additional corroborating field evidence is recommended to close this epistemic gap.';

      let actionType: EvidenceGapAction['actionType'] = rawGap.actionType;
      let payload = 'modal';

      if (actionType === 'ingest_preset') {
        const candPreset = rawGap.suggestedPresetId?.trim() || '';
        if (candPreset && availableStagedPresetIds.has(candPreset)) {
          payload = candPreset;
        } else {
          actionType = 'open_add_source';
          payload = 'modal';
        }
      } else if (actionType === 'review_lead') {
        const candLead = rawGap.relatedNodeOrEdgeId?.trim() || '';
        if (candLead && activeDashedLeadIds.includes(candLead)) {
          payload = candLead;
        } else if (activeDashedLeadIds.length > 0) {
          payload = activeDashedLeadIds[0]!;
        } else {
          actionType = 'open_add_source';
          payload = 'modal';
        }
      } else {
        actionType = 'open_add_source';
        payload = 'modal';
      }

      const dedupKey = `${actionType}|${payload}|${normalizeTextKey(label)}`;
      if (seenGapKeys.has(dedupKey)) continue;
      seenGapKeys.add(dedupKey);

      validatedGaps.push({
        id: `gap-${projHash}-${i + 1}-${shortHash(dedupKey, 5)}`,
        label,
        detail,
        actionType,
        payload,
      });
    }

    // Ensure at least one grounded EvidenceGapAction when structural gaps or leads exist
    if (validatedGaps.length === 0) {
      if (stagedPresetSources.length > 0) {
        const firstPreset = stagedPresetSources[0]!;
        const presetId = (firstPreset.presetId || firstPreset.id).trim();
        validatedGaps.push({
          id: `gap-${projHash}-preset-${shortHash(presetId, 5)}`,
          label: `Ingest Staged Field Evidence (${firstPreset.title})`,
          detail: firstPreset.summary || 'Corroborate isolated claims and broken causal links.',
          actionType: 'ingest_preset',
          payload: presetId,
        });
      } else if (finalIsolatedIds.length > 0 || finalBrokenChains.length > 0) {
        const isolatedNames = finalIsolatedIds
          .slice(0, 2)
          .map((nid) => governed.canonicalNodes.find((n) => n.id === nid)?.canonicalName ?? nid)
          .join(', ');
        validatedGaps.push({
          id: `gap-${projHash}-corroborate`,
          label: 'Collect Corroborating Field Source',
          detail: isolatedNames
            ? `Single-source entities (${isolatedNames}) lack independent cross-modal corroboration.`
            : finalBrokenChains[0]!,
          actionType: 'open_add_source',
          payload: 'modal',
        });
      } else if (activeDashedLeadIds.length > 0) {
        validatedGaps.push({
          id: `gap-${projHash}-review-lead`,
          label: 'Inspect Inferred Epistemic Lead',
          detail: 'Review cross-source tension/hypothesis lead in Graph Studio.',
          actionType: 'review_lead',
          payload: activeDashedLeadIds[0]!,
        });
      }
    }

    const dedupedTripleIds = Array.from(new Set(inferredTripleIds));

    await recordSkillRun(ctx.db, {
      skillRunId,
      projectExists,
      projectId: ctx.projectId,
      rawMessageId,
      rawProviderId,
      modelId: usedModelId,
      status: 'succeeded',
      inputSummary: {
        prompt: input.prompt ?? null,
        focusItemId: input.focusItemId ?? null,
        focusedSliceCount: focusedSlices.length,
      },
      outputSummary: {
        tensionsInferred,
        hypothesesInferred,
        isolatedCount: finalIsolatedIds.length,
        gapCount: validatedGaps.length,
      },
      startedAt,
    });

    const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
    const pageSummary = input.readOnly
      ? `Reviewed the available evidence and identified ${validatedGaps.length} field evidence gap(s).`
      : `Epistemic audit surfaced ${tensionsInferred} tension(s), ${hypothesesInferred} hypothesis lead(s), and ${validatedGaps.length} field evidence gap(s).`;

    const actions: AgentActionChip[] = [
      {
        id: 'act-aud-studio',
        label: 'Inspect Tensions & Hypotheses',
        actionType: 'goto_stage',
        payload: 'studio',
      },
      {
        id: 'act-aud-contradictions',
        label: 'Draft Contradictions Brief',
        actionType: 'generate_artifact',
        payload: 'contradictions',
      },
    ];

    return {
      tensionsInferred,
      tensionCount: tensionsInferred,
      hypothesesInferred,
      hypothesisCount: hypothesesInferred,
      inferredTripleIds: dedupedTripleIds,
      isolatedClaimNodeIds: finalIsolatedIds,
      brokenChainNotes: finalBrokenChains,
      evidenceGaps: validatedGaps.slice(0, 4),
      replyText: auditData.replyText.trim() || pageSummary,
      pageUpdate: {
        stage: 'studio',
        summary: pageSummary,
      },
      actions,
      skillRunId,
      workspace,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await recordSkillRun(ctx.db, {
      skillRunId,
      projectExists,
      projectId: ctx.projectId,
      rawMessageId,
      rawProviderId,
      modelId: usedModelId,
      status: 'failed',
      inputSummary: {
        prompt: rawInput?.prompt ?? null,
        focusItemId: rawInput?.focusItemId ?? null,
      },
      outputSummary: {},
      errorMessage: errMsg,
      startedAt,
    }).catch(() => undefined);
    throw err;
  }
}

export const epistemicAuditorSkill: SkillModule<EpistemicAuditorInput, EpistemicAuditorOutput> = {
  name: 'epistemic-auditor',
  slot: 'deep_reasoning',
  skillMdPath: SKILL_MD_PATH,
  inputSchema: EpistemicAuditorInputSchema,
  outputSchema: EpistemicAuditorOutputSchema,
  run: runEpistemicAuditor,
};

export const skill = epistemicAuditorSkill;
export default epistemicAuditorSkill;
