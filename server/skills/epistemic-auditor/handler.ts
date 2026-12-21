import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';
import type { AgentActionChip, EvidenceGapAction } from '../../../src/domain/data';
import * as schema from '../../db/schema';
import { applyUserGraphOverrides, hydrateWorkspaceState, ProjectNotFoundError } from '../../db/workspaceHydrator';
import { resolveSkillMarkdownPath } from '../../runtimePaths';
import { orderGraphItemsBalancedAcrossSources, sampleSlicesBalancedAcrossSources } from '../balancedSampler';
import { buildBaseOverrideLocks, capPromptText, clamp, mapActiveOverrideRules, normalizeTextKey, recordSkillRun, shortHash, type DbOrTx, type RawOverrideRow } from '../shared';
import { loadSkillMarkdown, ModelNotConfiguredError, type SkillExecutionContext, type SkillModule } from '../types';
import { EpistemicAuditLlmSchema, EpistemicAuditorInputSchema, EpistemicAuditorOutputSchema, type EpistemicAuditorInput, type EpistemicAuditorOutput } from './schema';

export const SKILL_MD_PATH = resolveSkillMarkdownPath('epistemic-auditor', import.meta.url);
const MAX_AUDIT_NODES = 60;
const MAX_AUDIT_EDGES = 60;
const MAX_AUDIT_ISOLATED_NODE_IDS = 30;
const MAX_AUDIT_SLICES = 24;
const MAX_AUDIT_PROMPT_CHARS = 34_000;
let skillRunSeq = 0;

interface AuditRenderTier {
  maxSliceIds: number; maxNodeSources: number; nodeNameChars: number; evidenceNoteChars: number;
  sliceHeadlineChars: number; sliceSummaryChars: number; boundaryChars: number; locatorChars: number;
  nodeCount: number; edgeCount: number; sliceCount: number;
}

function buildAuditLockSets(params: {
  rawNodes: ReadonlyArray<typeof schema.canonicalNodes.$inferSelect>;
  rawTriples: ReadonlyArray<typeof schema.relationTriples.$inferSelect>;
  rawOverrides: ReadonlyArray<RawOverrideRow>;
}) {
  const base = buildBaseOverrideLocks(params);
  const tripleById = new Map(params.rawTriples.map((t) => [t.id, t]));
  const lockedObservedEdges = new Set<string>();
  for (const t of params.rawTriples) {
    if (t.active && !t.isStagedPreset && t.edgeNature === 'observed' && t.status === 'verified') {
      lockedObservedEdges.add(`${base.resolveNodeId(t.fromNodeId)}|${t.relationTypeId}|${base.resolveNodeId(t.toNodeId)}`);
    }
  }
  // Ensure delete_edge also suppresses targetEdgeId's triple key when explicit fields differ
  for (const ov of base.overrideRules) {
    const matched = ov.overrideKind === 'delete_edge' && ov.targetEdgeId ? tripleById.get(ov.targetEdgeId) : null;
    if (matched) base.suppressedSemanticEdges.add(`${base.resolveNodeId(matched.fromNodeId)}|${matched.relationTypeId}|${base.resolveNodeId(matched.toNodeId)}`);
  }
  for (const [semKey, lock] of base.lockedEdgeNatures.entries()) if (lock.edgeNature === 'observed') lockedObservedEdges.add(semKey);
  return { ...base, lockedObservedEdges };
}

async function insertTripleSlices(
  tx: DbOrTx, projectId: string, tripleId: string,
  sliceIds: ReadonlyArray<string>, focusedSliceMap: ReadonlyMap<string, { sourceId: string }>,
): Promise<void> {
  for (let i = 0; i < sliceIds.length; i++) {
    const sid = sliceIds[i]!;
    await tx.insert(schema.tripleSlices)
      .values({ id: `ts-${tripleId}-${sid}`, projectId, tripleId, sliceId: sid, sourceId: focusedSliceMap.get(sid)!.sourceId, sortOrder: i })
      .onConflictDoNothing();
  }
}

const getNatureRegex = (nature: 'tension' | 'hypothesis'): RegExp =>
  nature === 'tension'
    ? /(CONTRADICT|CONFLICT|INVALIDAT|DISPUT|MISMATCH|TENSION|INCONSIST|矛盾|冲突|张力)/i
    : /(CAUS|TRIGGER|LEAD|PRODUC|DRIV|INDUC|HYPOTH|导致|引发|诱发|机制|假设)/i;

export async function runEpistemicAuditor(
  rawInput: EpistemicAuditorInput, ctx: SkillExecutionContext,
): Promise<EpistemicAuditorOutput> {
  const startedAt = new Date();
  const projHash = shortHash(ctx.projectId, 6);
  const skillRunId = `sr-aud-${projHash}-${Date.now()}-${++skillRunSeq}`;
  const input = EpistemicAuditorInputSchema.parse(rawInput);
  const rawMessageId = input.messageId ?? null;
  const pid = ctx.projectId;
  let projectExists = false;
  let rawProviderId: string | null = null;
  let usedModelId: string | null = null;
  const logRun = (status: 'succeeded' | 'failed', inputSummary: Record<string, unknown>, outputSummary: Record<string, unknown>, errorMessage?: string) =>
    recordSkillRun(ctx.db, {
      id: skillRunId, projectExists, projectId: pid, skillName: 'epistemic-auditor', slot: 'deep_reasoning', stage: 'studio',
      rawMessageId, rawProviderId, modelId: usedModelId, status, inputSummary, outputSummary, errorMessage, startedAt,
    });

  try {
    ctx.emitStep?.('Loading governed base graph, slices & staged field presets…');
    const [project] = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, pid)).limit(1);
    if (!project) throw new ProjectNotFoundError(pid);
    projectExists = true;
    if (!(await ctx.modelRouter.isSlotConfigured('deep_reasoning'))) throw new ModelNotConfiguredError('deep_reasoning');

    const [
      allSources, allAnchors, allSlices, poolEntityTypes, poolRelationTypes,
      lenses, memberships, rawNodes, rawMentions, deletedMentionNodeRows, rawTriples, rawTripleSlices, deletedTsRows, rawOverrides,
    ] = await Promise.all([
      ctx.db.select().from(schema.sources)
        .where(and(eq(schema.sources.projectId, pid), isNull(schema.sources.deletedAt)))
        .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
      ctx.db.select({ id: schema.sourceAnchors.id, anchorKind: schema.sourceAnchors.anchorKind, structuredPayloadJson: schema.sourceAnchors.structuredPayloadJson })
        .from(schema.sourceAnchors)
        .innerJoin(schema.sources, eq(schema.sourceAnchors.sourceId, schema.sources.id))
        .where(and(eq(schema.sourceAnchors.projectId, pid), isNull(schema.sources.deletedAt))),
      ctx.db.select({
        id: schema.dataSlices.id, projectId: schema.dataSlices.projectId, sourceId: schema.dataSlices.sourceId,
        anchorId: schema.dataSlices.anchorId, method: schema.dataSlices.method, locator: schema.dataSlices.locator,
        headline: schema.dataSlices.headline, summary: schema.dataSlices.summary, fieldsJson: schema.dataSlices.fieldsJson,
        signals: schema.dataSlices.signals, themeIds: schema.dataSlices.themeIds, epistemicBoundary: schema.dataSlices.epistemicBoundary,
        rawQuote: schema.dataSlices.rawQuote, highlightSpan: schema.dataSlices.highlightSpan,
        audioRangeJson: schema.dataSlices.audioRangeJson, videoRangeJson: schema.dataSlices.videoRangeJson,
        regionId: schema.dataSlices.regionId, keyframeId: schema.dataSlices.keyframeId,
        focused: schema.dataSlices.focused, isStagedPreset: schema.dataSlices.isStagedPreset, presetId: schema.dataSlices.presetId,
        embedding: schema.dataSlices.embedding, embeddingSpaceId: schema.dataSlices.embeddingSpaceId,
        sortOrder: schema.dataSlices.sortOrder, createdAt: schema.dataSlices.createdAt, updatedAt: schema.dataSlices.updatedAt,
      }).from(schema.dataSlices)
        .innerJoin(schema.sources, eq(schema.dataSlices.sourceId, schema.sources.id))
        .where(and(eq(schema.dataSlices.projectId, pid), isNull(schema.sources.deletedAt)))
        .orderBy(asc(schema.dataSlices.sortOrder), asc(schema.dataSlices.id)),
      ctx.db.select().from(schema.ontologyEntityTypes).where(eq(schema.ontologyEntityTypes.projectId, pid)).orderBy(asc(schema.ontologyEntityTypes.sortOrder), asc(schema.ontologyEntityTypes.id)),
      ctx.db.select().from(schema.ontologyRelationTypes).where(eq(schema.ontologyRelationTypes.projectId, pid))
        .orderBy(asc(schema.ontologyRelationTypes.sortOrder), asc(schema.ontologyRelationTypes.id)),
      ctx.db.select().from(schema.ontologyLenses).where(eq(schema.ontologyLenses.projectId, pid)).orderBy(asc(schema.ontologyLenses.sortOrder), asc(schema.ontologyLenses.id)),
      ctx.db.select().from(schema.lensTypeMemberships).where(eq(schema.lensTypeMemberships.projectId, pid)).orderBy(asc(schema.lensTypeMemberships.sortOrder), asc(schema.lensTypeMemberships.id)),
      ctx.db.select().from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, pid)).orderBy(asc(schema.canonicalNodes.createdAt), asc(schema.canonicalNodes.id)),
      ctx.db.select({
        id: schema.entityMentions.id, projectId: schema.entityMentions.projectId, canonicalNodeId: schema.entityMentions.canonicalNodeId,
        canonicalName: schema.entityMentions.canonicalName, entityTypeId: schema.entityMentions.entityTypeId,
        sourceId: schema.entityMentions.sourceId, sliceId: schema.entityMentions.sliceId, anchorId: schema.entityMentions.anchorId,
        segmentId: schema.entityMentions.segmentId, regionId: schema.entityMentions.regionId, locator: schema.entityMentions.locator,
        excerpt: schema.entityMentions.excerpt, confidence: schema.entityMentions.confidence, rationale: schema.entityMentions.rationale,
        status: schema.entityMentions.status, isStagedPreset: schema.entityMentions.isStagedPreset, presetId: schema.entityMentions.presetId,
        createdAt: schema.entityMentions.createdAt, updatedAt: schema.entityMentions.updatedAt,
      }).from(schema.entityMentions)
        .innerJoin(schema.sources, eq(schema.entityMentions.sourceId, schema.sources.id))
        .where(and(eq(schema.entityMentions.projectId, pid), isNull(schema.sources.deletedAt)))
        .orderBy(asc(schema.entityMentions.createdAt), asc(schema.entityMentions.id)),
      ctx.db.selectDistinct({ canonicalNodeId: schema.entityMentions.canonicalNodeId })
        .from(schema.entityMentions)
        .innerJoin(schema.sources, eq(schema.entityMentions.sourceId, schema.sources.id))
        .where(and(eq(schema.entityMentions.projectId, pid), eq(schema.entityMentions.isStagedPreset, false), isNotNull(schema.sources.deletedAt))),
      ctx.db.select().from(schema.relationTriples).where(eq(schema.relationTriples.projectId, pid)).orderBy(asc(schema.relationTriples.createdAt), asc(schema.relationTriples.id)),
      ctx.db.select({
        id: schema.tripleSlices.id, projectId: schema.tripleSlices.projectId, tripleId: schema.tripleSlices.tripleId,
        sliceId: schema.tripleSlices.sliceId, sourceId: schema.tripleSlices.sourceId, sortOrder: schema.tripleSlices.sortOrder,
      }).from(schema.tripleSlices)
        .innerJoin(schema.sources, eq(schema.tripleSlices.sourceId, schema.sources.id))
        .where(and(eq(schema.tripleSlices.projectId, pid), isNull(schema.sources.deletedAt)))
        .orderBy(asc(schema.tripleSlices.sortOrder), asc(schema.tripleSlices.id)),
      ctx.db.selectDistinct({ tripleId: schema.tripleSlices.tripleId })
        .from(schema.tripleSlices)
        .innerJoin(schema.sources, eq(schema.tripleSlices.sourceId, schema.sources.id))
        .where(and(eq(schema.tripleSlices.projectId, pid), isNotNull(schema.sources.deletedAt))),
      ctx.db.select().from(schema.userGraphOverrides).where(eq(schema.userGraphOverrides.projectId, pid)).orderBy(asc(schema.userGraphOverrides.createdAt), asc(schema.userGraphOverrides.id)),
    ]);

    const activeSourceIds = new Set(allSources.filter((s) => !s.isStagedPreset).map((s) => s.id));
    const includedSources = allSources.filter((s) => !s.isStagedPreset && s.included);
    const includedSourceMap = new Map(includedSources.map((s) => [s.id, s]));
    const anchorsById = new Map(allAnchors.map((a) => [a.id, a]));
    const stagedPresetSources = allSources.filter((s) => s.isStagedPreset && Boolean(s.presetId || s.id));
    const availableStagedPresetIds = new Set(stagedPresetSources.map((s) => (s.presetId || s.id).trim()).filter(Boolean));
    const focusedSlices = allSlices.filter((sl) => !sl.isStagedPreset && sl.focused && includedSourceMap.has(sl.sourceId));
    const focusedSliceMap = new Map(focusedSlices.map((sl) => [sl.id, sl]));
    const activeSliceIds = new Set(allSlices.filter((sl) => !sl.isStagedPreset).map((sl) => sl.id));

    const sliceIdsByTriple = new Map<string, string[]>();
    for (const ts of rawTripleSlices) {
      if (!activeSourceIds.has(ts.sourceId) || !activeSliceIds.has(ts.sliceId)) continue;
      const list = sliceIdsByTriple.get(ts.tripleId) ?? [];
      list.push(ts.sliceId);
      sliceIdsByTriple.set(ts.tripleId, list);
    }

    const deletedMentionNodeIds = new Set(deletedMentionNodeRows.map((r) => r.canonicalNodeId));
    const tripleHadSupportIds = new Set(deletedTsRows.map((r) => r.tripleId));
    const rawGoverned = applyUserGraphOverrides({
      canonicalNodes: rawNodes.map((n) => ({
        id: n.id, canonicalName: n.canonicalName, primaryTypeId: n.primaryTypeId, aliases: [...(n.aliases ?? [])], layoutX: n.layoutX, layoutY: n.layoutY,
      })),
      mentions: rawMentions.filter((m) => !m.isStagedPreset && activeSourceIds.has(m.sourceId)).map((m) => ({
        id: m.id, canonicalNodeId: m.canonicalNodeId, canonicalName: m.canonicalName, entityTypeId: m.entityTypeId,
        sourceId: m.sourceId, sliceId: m.sliceId ?? undefined, anchorId: m.anchorId ?? undefined, segmentId: m.segmentId ?? undefined, regionId: m.regionId ?? undefined,
        locator: m.locator, excerpt: m.excerpt, confidence: m.confidence, rationale: m.rationale, status: m.status,
      })),
      relations: rawTriples.filter((t) => !t.isStagedPreset && t.active).map((t) => {
        const tsSliceIds = sliceIdsByTriple.get(t.id) ?? [];
        if ((t.sourceIds?.length ?? 0) > 0 || tsSliceIds.length > 0) tripleHadSupportIds.add(t.id);
        return {
          id: t.id, relationTypeId: t.relationTypeId, fromNodeId: t.fromNodeId, toNodeId: t.toNodeId,
          sourceIds: (t.sourceIds ?? []).filter((sid) => activeSourceIds.has(sid)),
          sliceIds: tsSliceIds,
          evidenceNote: t.evidenceNote, confidence: t.confidence, status: t.status, trustTier: t.trustTier, edgeNature: t.edgeNature, judgmentReason: t.judgmentReason ?? undefined,
        };
      }),
      overrides: mapActiveOverrideRules(rawOverrides),
      nodeMergedIntoMap: new Map(rawNodes.map((n) => [n.id, n.mergedIntoId])),
    });
    const activeMentionNodeIds = new Set(rawGoverned.mentions.map((m) => m.canonicalNodeId));
    const resolvedDeletedNodeIds = new Set<string>();
    for (const nid of deletedMentionNodeIds) {
      resolvedDeletedNodeIds.add(nid);
      resolvedDeletedNodeIds.add(rawGoverned.resolveNodeId(nid));
    }
    const trashedOnlyNodeIds = new Set<string>();
    const keptCanonicalNodes = rawGoverned.canonicalNodes.filter((n) => {
      if (!activeMentionNodeIds.has(n.id) && resolvedDeletedNodeIds.has(n.id)) {
        trashedOnlyNodeIds.add(n.id);
        return false;
      }
      return true;
    });
    const keptNodeIds = new Set(keptCanonicalNodes.map((n) => n.id));
    const droppedTripleIds = new Set<string>();
    const keptRelations = rawGoverned.relations
      .map((r) => ({ ...r, sourceIds: r.sourceIds.filter((sid) => activeSourceIds.has(sid)), sliceIds: r.sliceIds.filter((sid) => activeSliceIds.has(sid)) }))
      .filter((r) => {
        const keep = keptNodeIds.has(r.fromNodeId) && keptNodeIds.has(r.toNodeId) && (!(tripleHadSupportIds.has(r.id) || r.sourceIds.length > 0 || r.sliceIds.length > 0) || r.sourceIds.length > 0 || r.sliceIds.length > 0);
        if (!keep) droppedTripleIds.add(r.id);
        return keep;
      });
    const governed = { ...rawGoverned, canonicalNodes: keptCanonicalNodes, relations: keptRelations };

    if (focusedSlices.length === 0 || governed.canonicalNodes.length === 0) {
      await logRun('succeeded', { focusedSliceCount: focusedSlices.length, nodeCount: governed.canonicalNodes.length }, { skipped: true });
      return {
        tensionsInferred: 0, tensionCount: 0, hypothesesInferred: 0, hypothesisCount: 0, inferredTripleIds: [], isolatedClaimNodeIds: [], brokenChainNotes: [],
        evidenceGaps: [{
          id: 'gap-curate-first', label: 'Add & Focus Field Evidence', detail: 'Curate focused Stage 01 slices and extract base entities before running cross-source epistemic audit.',
          actionType: 'open_add_source', payload: 'modal',
        }],
        replyText: 'Base knowledge graph has no focused entities yet; add or focus Stage 01 slices first.',
        pageUpdate: { stage: 'studio', summary: 'Awaiting base graph entities before epistemic audit.' },
        actions: [{ id: 'act-add-source', label: 'Add Field Source', actionType: 'open_add_source', payload: 'modal' }],
        skillRunId, workspace: await hydrateWorkspaceState(ctx.db, pid),
      };
    }

    const preLocks = buildAuditLockSets({ rawNodes, rawTriples, rawOverrides });
    const entityTypeById = new Map(poolEntityTypes.map((et) => [et.id, et]));
    const relationTypeById = new Map(poolRelationTypes.map((rt) => [rt.id, rt]));

    const activeLensRow = lenses.find((l) => l.slug === project.activeLensId || l.id === project.activeLensId) ?? lenses[0] ?? null;
    const activeLensRelIds = new Set<string>(
      activeLensRow
        ? memberships.filter((m) => m.lensId === activeLensRow.id && m.memberKind === 'relation' && m.relationTypeId).map((m) => m.relationTypeId!)
        : poolRelationTypes.map((rt) => rt.id),
    );

    // Build relation alias map & search corpus with active-lens override priority (F14)
    const relationAliasMap = new Map<string, typeof poolRelationTypes[number]>();
    const relationSearchCorpusById = new Map<string, string>();
    const registerAlias = (raw: string | null | undefined, rt: typeof poolRelationTypes[number]) => {
      if (!raw) return;
      const lower = raw.trim().toLowerCase();
      if (lower && !relationAliasMap.has(lower)) relationAliasMap.set(lower, rt);
      const norm = normalizeTextKey(raw);
      if (norm && !relationAliasMap.has(norm)) relationAliasMap.set(norm, rt);
    };
    for (const rt of poolRelationTypes) {
      for (const k of [rt.id, rt.name, rt.label]) registerAlias(k, rt);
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
      relationSearchCorpusById.set(rt.id, `${relationSearchCorpusById.get(rt.id) ?? ''} ${m.overrideName ?? ''} ${m.overrideLabel ?? ''}`.trim());
      registerAlias(m.overrideName, rt);
      registerAlias(m.overrideLabel, rt);
    }

    // Deterministic structural diagnostics: isolated claims (孤证) & broken causal chains (断链)
    const sourcesPerNode = new Map<string, Set<string>>();
    for (const m of governed.mentions) {
      if (m.status === 'rejected' || !includedSourceMap.has(m.sourceId)) continue;
      if (m.sliceId && !focusedSliceMap.has(m.sliceId)) continue;
      const set = sourcesPerNode.get(m.canonicalNodeId) ?? new Set<string>();
      set.add(m.sourceId);
      sourcesPerNode.set(m.canonicalNodeId, set);
    }
    const structuralIsolatedNodeIds = governed.canonicalNodes.filter((n) => (sourcesPerNode.get(n.id)?.size ?? 0) === 1).map((n) => n.id);

    const structuralBrokenChains: string[] = [];
    for (const node of governed.canonicalNodes) {
      const etName = `${node.primaryTypeId} ${entityTypeById.get(node.primaryTypeId)?.name ?? ''}`.toLowerCase();
      if (!/(incident|condition|fault|hazard|blackout|故障|事件|异常)/.test(etName)) continue;
      const hasVerifiedCause = governed.relations.some(
        (r) =>
          r.toNodeId === node.id &&
          r.edgeNature === 'observed' &&
          r.status === 'verified' &&
          /(CAUS|TRIGGER|LEAD|PRODUC|DRIV)/i.test(relationSearchCorpusById.get(r.relationTypeId) ?? ''),
      );
      if (!hasVerifiedCause) {
        structuralBrokenChains.push(`Outcome/incident "${node.canonicalName}" [${node.id}] lacks a verified observed physical/causal link.`);
      }
    }
    for (const sl of focusedSlices) {
      if (
        sl.epistemicBoundary &&
        /(cannot alone prove|untested|interior|not inspected|no sensor|未拆检|不能单独证明|缺乏)/.test(sl.epistemicBoundary.toLowerCase())
      ) {
        structuralBrokenChains.push(`Slice [${sl.id}] epistemic boundary: ${sl.epistemicBoundary}`);
      }
    }

    ctx.emitStep?.('Auditing cross-source contradictions, causal hypotheses & field blind spots…');
    const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);
    const promptNodes = orderGraphItemsBalancedAcrossSources(
      governed.canonicalNodes.map((n) => ({ ...n, sourceIds: Array.from(sourcesPerNode.get(n.id) ?? []) })),
      includedSources,
      MAX_AUDIT_NODES,
    );
    const promptEdges = orderGraphItemsBalancedAcrossSources(
      governed.relations.map((r) => ({
        ...r,
        sourceIds:
          r.sourceIds.length > 0
            ? r.sourceIds
            : Array.from(new Set(r.sliceIds.map((sid) => focusedSliceMap.get(sid)?.sourceId).filter((sid): sid is string => Boolean(sid)))),
      })),
      includedSources,
      MAX_AUDIT_EDGES,
    );
    const isolatedSet = new Set(structuralIsolatedNodeIds);
    const promptIsolatedNodeIds = Array.from(
      new Set([...promptNodes.filter((n) => isolatedSet.has(n.id)).map((n) => n.id), ...structuralIsolatedNodeIds]),
    ).slice(0, MAX_AUDIT_ISOLATED_NODE_IDS);
    const promptSlices = sampleSlicesBalancedAcrossSources({ slices: focusedSlices, sources: includedSources, maxSlices: MAX_AUDIT_SLICES, anchorsById });

    const renderAuditPrompt = (tier: AuditRenderTier): string => {
      const nodesForTier = promptNodes.slice(0, tier.nodeCount);
      const edgesForTier = promptEdges.slice(0, tier.edgeCount);
      const slicesForTier = promptSlices.slice(0, tier.sliceCount);
      const ofSuffix = (shown: number, total: number) => (shown < total ? ` of ${total}` : '');

      return [
        `Project: ${project.title} (${project.caseDossierTitle})`,
        input.prompt ? `Researcher Audit Focus: ${capPromptText(input.prompt, 240)}` : null,
        input.focusItemId ? `Focused Graph Item ID: ${input.focusItemId}` : null,
        input.readOnly ? 'Answer the researcher using the available evidence. Treat proposed inferences as unverified and do not claim any change to the graph.' : null,
        '',
        `Governed Canonical Nodes (${nodesForTier.length}${ofSuffix(nodesForTier.length, governed.canonicalNodes.length)}):`,
        ...nodesForTier.map((n) => `- [${n.id}] "${capPromptText(n.canonicalName, tier.nodeNameChars)}" (type=${n.primaryTypeId}, sources=[${n.sourceIds.slice(0, tier.maxNodeSources).join(', ')}])`),
        '',
        `Available Directed Relation Types (${poolRelationTypes.length}):`,
        ...poolRelationTypes.map((rt) => `- [${rt.id}] ${rt.name} ("${rt.label}"): ${rt.fromTypeId} -> ${rt.toTypeId}${activeLensRelIds.has(rt.id) ? ' [active-lens]' : ''}`),
        '',
        `Existing Governed Edges (${edgesForTier.length}${ofSuffix(edgesForTier.length, governed.relations.length)}):`,
        ...(edgesForTier.length > 0
          ? edgesForTier.map((r) => {
            const sIds = tier.maxSliceIds > 0 ? ` | slices=[${r.sliceIds.slice(0, tier.maxSliceIds).join(', ')}]` : '';
            return `- [${r.id}] (${r.edgeNature ?? 'observed'}, ${r.status}): ${r.fromNodeId} -[${r.relationTypeId}]-> ${r.toNodeId}${sIds} | ${capPromptText(r.evidenceNote, tier.evidenceNoteChars)}`;
          })
          : ['- (none)']),
        '',
        `DISMISSED LEADS — FORBIDDEN TO RE-INFER (${preLocks.suppressedSemanticEdges.size}):`,
        ...(preLocks.suppressedSemanticEdges.size > 0 ? Array.from(preLocks.suppressedSemanticEdges).map((k) => `- ${k}`) : ['- (none)']),
        '',
        `Structural Single-Source Nodes (孤证${promptIsolatedNodeIds.length < structuralIsolatedNodeIds.length ? `, ${promptIsolatedNodeIds.length}${ofSuffix(promptIsolatedNodeIds.length, structuralIsolatedNodeIds.length)}` : ''}): ${promptIsolatedNodeIds.join(', ') || '(none)'}`,
        'Structural Broken-Chain Cues (断链):',
        ...(structuralBrokenChains.length > 0 ? structuralBrokenChains.slice(0, 8).map((c) => `- ${capPromptText(c, 140)}`) : ['- (none)']),
        '',
        `Available Staged Field Presets (${stagedPresetSources.length}):`,
        ...(stagedPresetSources.length > 0
          ? stagedPresetSources.map((s) => `- presetId="${s.presetId ?? s.id}": ${s.title} — ${s.summary}`)
          : ['- (NONE — do NOT emit ingest_preset; use open_add_source or review_lead)']),
        '',
        `Focused Empirical Slices (stratified sample ${slicesForTier.length} of ${focusedSlices.length}):`,
        ...slicesForTier.map((sl) => {
          const src = includedSourceMap.get(sl.sourceId);
          const boundary = tier.boundaryChars > 0 && sl.epistemicBoundary ? ` | Boundary: ${capPromptText(sl.epistemicBoundary, tier.boundaryChars)}` : '';
          return `- [${sl.id}] (source=${sl.sourceId} · ${src?.modality ?? 'document'} · ${capPromptText(sl.locator, tier.locatorChars)}): ${capPromptText(sl.headline, tier.sliceHeadlineChars)} | ${capPromptText(sl.summary, tier.sliceSummaryChars)}${boundary}`;
        }),
      ].filter((line): line is string => line !== null).join('\n');
    };

    const fullCounts = { nodeCount: promptNodes.length, edgeCount: promptEdges.length, sliceCount: promptSlices.length };
    const auditTiers: AuditRenderTier[] = [
      { maxSliceIds: 3, maxNodeSources: 3, nodeNameChars: 64, evidenceNoteChars: 110, sliceHeadlineChars: 100, sliceSummaryChars: 140, boundaryChars: 80, locatorChars: 36, ...fullCounts },
      { maxSliceIds: 1, maxNodeSources: 1, nodeNameChars: 48, evidenceNoteChars: 85, sliceHeadlineChars: 85, sliceSummaryChars: 110, boundaryChars: 50, locatorChars: 24, ...fullCounts },
      { maxSliceIds: 0, maxNodeSources: 1, nodeNameChars: 40, evidenceNoteChars: 65, sliceHeadlineChars: 72, sliceSummaryChars: 96, boundaryChars: 0, locatorChars: 18, ...fullCounts },
    ];

    let auditPrompt = renderAuditPrompt(auditTiers[0]!);
    for (let tIdx = 1; tIdx < auditTiers.length && auditPrompt.length > MAX_AUDIT_PROMPT_CHARS; tIdx++) {
      auditPrompt = renderAuditPrompt(auditTiers[tIdx]!);
    }
    if (auditPrompt.length > MAX_AUDIT_PROMPT_CHARS) {
      const minFloor = (len: number) => (len === 0 ? 0 : Math.min(len, Math.max(1, includedSources.length)));
      let safetyTier: AuditRenderTier = { ...auditTiers[auditTiers.length - 1]! };
      for (let pass = 0; pass < 4 && auditPrompt.length > MAX_AUDIT_PROMPT_CHARS; pass++) {
        safetyTier = {
          ...safetyTier,
          nodeCount: Math.max(minFloor(promptNodes.length), Math.floor(safetyTier.nodeCount * 0.8)),
          edgeCount: Math.max(minFloor(promptEdges.length), Math.floor(safetyTier.edgeCount * 0.8)),
          sliceCount: Math.max(minFloor(promptSlices.length), Math.floor(safetyTier.sliceCount * 0.8)),
        };
        auditPrompt = renderAuditPrompt(safetyTier);
      }
    }

    const llmRes = await ctx.modelRouter.generateStructured({
      slot: 'deep_reasoning', schemaName: 'epistemic_audit', outputSchema: EpistemicAuditLlmSchema, systemInstruction: skillDoc.body, userPrompt: auditPrompt,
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
        tx.select().from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, pid)),
        tx.select().from(schema.relationTriples).where(eq(schema.relationTriples.projectId, pid)),
        tx.select().from(schema.userGraphOverrides).where(eq(schema.userGraphOverrides.projectId, pid)).orderBy(asc(schema.userGraphOverrides.createdAt), asc(schema.userGraphOverrides.id)),
      ]);

      const txLocks = buildAuditLockSets({ rawNodes: freshNodes, rawTriples: freshTriples, rawOverrides: freshOverrides });
      const rawOriginalTypeById = new Map(freshNodes.map((n) => [n.id, n.primaryTypeId]));
      const survivingNodeById = new Map<string, { id: string; canonicalName: string; primaryTypeId: string; aliases: string[] }>();
      const retypedNodeIds = new Set<string>();
      const nodeIdByNormName = new Map<string, string>();

      for (const n of freshNodes) {
        if (txLocks.resolveNodeId(n.id) !== n.id || txLocks.deletedNodeIds.has(n.id) || trashedOnlyNodeIds.has(n.id)) continue;
        const lockedName = txLocks.lockedNodeNames.get(n.id);
        const lockedType = txLocks.lockedNodeTypes.get(n.id);
        if (lockedType) retypedNodeIds.add(n.id);
        const node = { id: n.id, canonicalName: lockedName ?? n.canonicalName, primaryTypeId: lockedType ?? n.primaryTypeId, aliases: n.aliases ?? [] };
        survivingNodeById.set(n.id, node);
        nodeIdByNormName.set(normalizeTextKey(node.canonicalName), node.id);
        for (const a of node.aliases) nodeIdByNormName.set(normalizeTextKey(a), node.id);
      }

      const resolveAuditNode = (rawRef: string): string | null => {
        const trimmed = (rawRef || '').trim();
        if (!trimmed) return null;
        const redirected = txLocks.resolveNodeId(trimmed);
        if (survivingNodeById.has(redirected) && !txLocks.deletedNodeIds.has(redirected)) return redirected;
        const byName = nodeIdByNormName.get(normalizeTextKey(trimmed));
        return byName && survivingNodeById.has(byName) && !txLocks.deletedNodeIds.has(byName) ? byName : null;
      };

      const matchesNatureRegex = (rt: typeof poolRelationTypes[number], nature: 'tension' | 'hypothesis') =>
        getNatureRegex(nature).test(relationSearchCorpusById.get(rt.id) ?? `${rt.id} ${rt.name} ${rt.label}`);

      const isLocked = (key: string) => txLocks.suppressedSemanticEdges.has(key) || txLocks.lockedObservedEdges.has(key) || txLocks.lockedEdgeNatures.has(key);

      const resolveDirectPoolRelation = (preferredId: string) => {
        const trimmed = (preferredId || '').trim();
        if (!trimmed) return null;
        const norm = normalizeTextKey(trimmed);
        const directHit = relationTypeById.get(trimmed) ?? relationAliasMap.get(trimmed.toLowerCase()) ?? (norm ? relationAliasMap.get(norm) : undefined);
        if (directHit) return directHit;

        const pickByNature = (nature: 'tension' | 'hypothesis') =>
          poolRelationTypes
            .filter((rt) => matchesNatureRegex(rt, nature))
            .sort((a, b) => Number(activeLensRelIds.has(b.id)) - Number(activeLensRelIds.has(a.id)))[0] ?? null;

        if (/^(?:causes?|caused by|causes fault|triggers?|triggered by|leads? to|induces?)$/.test(norm)) return pickByNature('hypothesis');
        if (/^(?:contradicts?|conflicts?|conflicts? with|invalidates?|disputes?|mismatches?)$/.test(norm)) return pickByNature('tension');
        return null;
      };

      const findFallbackRelation = (fromId: string, toId: string, fromTypeId: string, toTypeId: string, nature: 'tension' | 'hypothesis') => {
        // Mandatory filter: ONLY consider pool relations matching natureRegex
        const candidates = poolRelationTypes.filter((rt) => matchesNatureRegex(rt, nature));
        if (candidates.length === 0) return null;
        if (candidates.some((rt) => isLocked(`${fromId}|${rt.id}|${toId}`) || isLocked(`${toId}|${rt.id}|${fromId}`))) return null;
        const ordered = [...candidates].sort((a, b) => Number(activeLensRelIds.has(b.id)) - Number(activeLensRelIds.has(a.id)));
        const fwd = ordered.find((c) => c.fromTypeId === fromTypeId && c.toTypeId === toTypeId);
        if (fwd) return { rtId: fwd.id, swapped: false };
        const rev = ordered.find((c) => c.fromTypeId === toTypeId && c.toTypeId === fromTypeId);
        return rev ? { rtId: rev.id, swapped: true } : null;
      };

      const activeTripleBySemKey = new Map<string, typeof freshTriples[number]>();
      for (const t of freshTriples) {
        if (!t.active || t.isStagedPreset) continue;
        const rf = txLocks.resolveNodeId(t.fromNodeId);
        const rt = txLocks.resolveNodeId(t.toNodeId);
        if (trashedOnlyNodeIds.has(rf) || trashedOnlyNodeIds.has(rt) || droppedTripleIds.has(t.id)) continue;
        const key = `${rf}|${t.relationTypeId}|${rt}`;
        activeTripleBySemKey.set(key, t);
        if (!txLocks.suppressedSemanticEdges.has(key) && (t.edgeNature === 'tension' || t.edgeNature === 'hypothesis')) {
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

        const validSliceIds = Array.from(new Set(cand.sliceIds.map((s) => s.trim()).filter((s) => focusedSliceMap.has(s))));
        if (validSliceIds.length === 0) continue;
        const sourceIds = Array.from(new Set(validSliceIds.map((sid) => focusedSliceMap.get(sid)!.sourceId)));
        if (cand.edgeNature === 'tension' && sourceIds.length < 2) continue;

        const fromNode = survivingNodeById.get(fromId)!;
        const toNode = survivingNodeById.get(toId)!;
        const direct = resolveDirectPoolRelation(cand.relationTypeId);
        let aligned: { rtId: string; swapped: boolean } | null = null;

        if (direct) {
          if (isLocked(`${fromId}|${direct.id}|${toId}`) || isLocked(`${toId}|${direct.id}|${fromId}`)) continue;
          const origFrom = rawOriginalTypeById.get(fromId) ?? fromNode.primaryTypeId;
          const origTo = rawOriginalTypeById.get(toId) ?? toNode.primaryTypeId;
          const matchEp = (exp: string, nid: string, cur: string, orig: string) => exp === cur || (retypedNodeIds.has(nid) && exp === orig);
          const checkDir = (fNode: typeof fromNode, tNode: typeof toNode, fOrig: string, tOrig: string) =>
            (direct.fromTypeId === fNode.primaryTypeId && direct.toTypeId === tNode.primaryTypeId) ||
            ((direct.fromTypeId === fNode.primaryTypeId || direct.fromTypeId === fOrig || direct.toTypeId === tNode.primaryTypeId || direct.toTypeId === tOrig) &&
              matchEp(direct.fromTypeId, fNode.id, fNode.primaryTypeId, fOrig) && matchEp(direct.toTypeId, tNode.id, tNode.primaryTypeId, tOrig));

          if (checkDir(fromNode, toNode, origFrom, origTo)) aligned = { rtId: direct.id, swapped: false };
          else if (checkDir(toNode, fromNode, origTo, origFrom)) aligned = { rtId: direct.id, swapped: true };
          else continue;
        } else {
          aligned = findFallbackRelation(fromId, toId, fromNode.primaryTypeId, toNode.primaryTypeId, cand.edgeNature);
        }

        if (!aligned) continue;
        if (aligned.swapped) [fromId, toId] = [toId, fromId];

        const relTypeId = aligned.rtId;
        const semKey = `${fromId}|${relTypeId}|${toId}`;
        if (isLocked(semKey) || isLocked(`${toId}|${relTypeId}|${fromId}`)) continue;

        const cleanEvidenceNote = cand.evidenceNote.trim() || `${cand.edgeNature === 'tension' ? 'Cross-source tension' : 'Causal hypothesis'} grounded in ${validSliceIds.join(', ')}.`;
        const cleanJudgmentReason =
          cand.judgmentReason.trim() ||
          (cand.edgeNature === 'tension'
            ? 'Cross-source empirical discrepancy requiring field verification.'
            : 'Plausible causal mechanism inferred across slices; intermediate physical link pending confirmation.');
        const cleanConfidence = clamp(Number.isFinite(cand.confidence) ? cand.confidence : 0.76, 0.1, 0.99);

        const existing = activeTripleBySemKey.get(semKey);
        if (existing) {
          if (existing.edgeNature === 'observed' && existing.status === 'verified') continue;
          await tx
            .update(schema.relationTriples)
            .set({
              edgeNature: cand.edgeNature, status: 'suggested', trustTier: 'high_stakes', evidenceNote: cleanEvidenceNote, judgmentReason: cleanJudgmentReason, confidence: cleanConfidence,
              sourceIds: Array.from(new Set([...(existing.sourceIds ?? []), ...sourceIds])), updatedAt: now,
            })
            .where(eq(schema.relationTriples.id, existing.id));
          await insertTripleSlices(tx, pid, existing.id, validSliceIds, focusedSliceMap);
          inferredTripleIds.push(existing.id);
          if (!activeDashedLeadIds.includes(existing.id)) activeDashedLeadIds.push(existing.id);
        } else {
          const tripleId = `rel-aud-${projHash}-${shortHash(`${semKey}-${++leadSeq}`, 8)}`;
          const ts = new Date(now.getTime() + leadSeq);
          const row: typeof freshTriples[number] = {
            id: tripleId, projectId: pid, relationTypeId: relTypeId, fromNodeId: fromId, toNodeId: toId, edgeNature: cand.edgeNature, status: 'suggested', trustTier: 'high_stakes',
            evidenceNote: cleanEvidenceNote, judgmentReason: cleanJudgmentReason, confidence: cleanConfidence,
            sourceIds, active: true, origin: 'agent', isStagedPreset: false, presetId: null, createdAt: ts, updatedAt: ts,
          };
          await tx.insert(schema.relationTriples).values(row);
          await insertTripleSlices(tx, pid, tripleId, validSliceIds, focusedSliceMap);
          activeTripleBySemKey.set(semKey, row);
          inferredTripleIds.push(tripleId);
          activeDashedLeadIds.push(tripleId);
        }

        if (cand.edgeNature === 'tension') tensionsInferred++;
        else hypothesesInferred++;
      }
    });

    const survivingGovIds = new Set(governed.canonicalNodes.map((n) => n.id));
    const finalIsolatedIds = Array.from(
      new Set([
        ...structuralIsolatedNodeIds,
        ...auditData.isolatedClaimNodeIds.map((id) => preLocks.resolveNodeId(id.trim())).filter((id) => survivingGovIds.has(id)),
      ]),
    );
    const finalBrokenChains = Array.from(new Set([...auditData.brokenChainNotes.map((s) => s.trim()).filter(Boolean), ...structuralBrokenChains])).slice(0, 8);

    const validatedGaps: EvidenceGapAction[] = [];
    const seenGapKeys = new Set<string>();
    for (let i = 0; i < auditData.evidenceGaps.length; i++) {
      const rawGap = auditData.evidenceGaps[i]!;
      const label = rawGap.label.trim() || `Field Evidence Gap ${i + 1}`;
      const detail = rawGap.detail.trim() || 'Additional corroborating field evidence is recommended to close this epistemic gap.';
      let actionType: EvidenceGapAction['actionType'] = 'open_add_source';
      let payload = 'modal';

      if (rawGap.actionType === 'ingest_preset') {
        const candPreset = rawGap.suggestedPresetId?.trim() || '';
        if (candPreset && availableStagedPresetIds.has(candPreset)) {
          actionType = 'ingest_preset';
          payload = candPreset;
        }
      } else if (rawGap.actionType === 'review_lead') {
        const candLead = rawGap.relatedNodeOrEdgeId?.trim() || '';
        if (candLead && activeDashedLeadIds.includes(candLead)) {
          actionType = 'review_lead';
          payload = candLead;
        } else if (activeDashedLeadIds.length > 0) {
          actionType = 'review_lead';
          payload = activeDashedLeadIds[0]!;
        }
      }

      const dedupKey = `${actionType}|${payload}|${normalizeTextKey(label)}`;
      if (seenGapKeys.has(dedupKey)) continue;
      seenGapKeys.add(dedupKey);
      validatedGaps.push({ id: `gap-${projHash}-${i + 1}-${shortHash(dedupKey, 5)}`, label, detail, actionType, payload });
    }

    if (validatedGaps.length === 0) {
      if (stagedPresetSources.length > 0) {
        const p = stagedPresetSources[0]!;
        const presetId = (p.presetId || p.id).trim();
        validatedGaps.push({
          id: `gap-${projHash}-preset-${shortHash(presetId, 5)}`,
          label: `Ingest Staged Field Evidence (${p.title})`,
          detail: p.summary || 'Corroborate isolated claims and broken causal links.', actionType: 'ingest_preset', payload: presetId,
        });
      } else if (finalIsolatedIds.length > 0 || finalBrokenChains.length > 0) {
        const isolatedNames = finalIsolatedIds.slice(0, 2).map((nid) => governed.canonicalNodes.find((n) => n.id === nid)?.canonicalName ?? nid).join(', ');
        validatedGaps.push({
          id: `gap-${projHash}-corroborate`, label: 'Collect Corroborating Field Source',
          detail: isolatedNames ? `Single-source entities (${isolatedNames}) lack independent cross-modal corroboration.` : finalBrokenChains[0]!,
          actionType: 'open_add_source', payload: 'modal',
        });
      } else if (activeDashedLeadIds.length > 0) {
        validatedGaps.push({
          id: `gap-${projHash}-review-lead`, label: 'Inspect Inferred Epistemic Lead',
          detail: 'Review cross-source tension/hypothesis lead in Graph Studio.', actionType: 'review_lead', payload: activeDashedLeadIds[0]!,
        });
      }
    }

    await logRun(
      'succeeded',
      { prompt: input.prompt ?? null, focusItemId: input.focusItemId ?? null, focusedSliceCount: focusedSlices.length },
      { tensionsInferred, hypothesesInferred, isolatedCount: finalIsolatedIds.length, gapCount: validatedGaps.length },
    );

    const pageSummary = input.readOnly
      ? `Reviewed the available evidence and identified ${validatedGaps.length} field evidence gap(s).`
      : `Epistemic audit surfaced ${tensionsInferred} tension(s), ${hypothesesInferred} hypothesis lead(s), and ${validatedGaps.length} field evidence gap(s).`;
    const actions: AgentActionChip[] = [
      { id: 'act-aud-studio', label: 'Inspect Tensions & Hypotheses', actionType: 'goto_stage', payload: 'studio' },
      { id: 'act-aud-contradictions', label: 'Draft Contradictions Brief', actionType: 'generate_artifact', payload: 'contradictions' },
    ];
    return {
      tensionsInferred, tensionCount: tensionsInferred, hypothesesInferred, hypothesisCount: hypothesesInferred,
      inferredTripleIds: Array.from(new Set(inferredTripleIds)), isolatedClaimNodeIds: finalIsolatedIds, brokenChainNotes: finalBrokenChains,
      evidenceGaps: validatedGaps.slice(0, 4), replyText: auditData.replyText.trim() || pageSummary,
      pageUpdate: { stage: 'studio', summary: pageSummary }, actions, skillRunId, workspace: await hydrateWorkspaceState(ctx.db, pid),
    };
  } catch (err) {
    await logRun('failed', { prompt: rawInput?.prompt ?? null, focusItemId: rawInput?.focusItemId ?? null }, {}, err instanceof Error ? err.message : String(err)).catch(() => undefined);
    throw err;
  }
}

export const epistemicAuditorSkill: SkillModule<EpistemicAuditorInput, EpistemicAuditorOutput> = {
  name: 'epistemic-auditor', slot: 'deep_reasoning', skillMdPath: SKILL_MD_PATH,
  inputSchema: EpistemicAuditorInputSchema, outputSchema: EpistemicAuditorOutputSchema, run: runEpistemicAuditor,
};
export const skill = epistemicAuditorSkill;
export default epistemicAuditorSkill;
