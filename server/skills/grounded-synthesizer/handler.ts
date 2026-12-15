import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asc, desc, eq } from 'drizzle-orm';
import type {
  AgentActionChip,
  ArtifactKind as LegacyUiArtifactKind,
  ArtifactSection,
  DeliverableKind,
  EvidenceGapAction,
  GeneratedArtifact,
} from '../../../src/domain/data';
import { deriveKnowledgeGraph } from '../../../src/domain/workspace';
import type { AppDatabase } from '../../db/client';
import * as schema from '../../db/schema';
import { hydrateWorkspaceState, ProjectNotFoundError } from '../../db/workspaceHydrator';
import {
  loadSkillMarkdown,
  ModelNotConfiguredError,
  type SkillExecutionContext,
  type SkillModule,
} from '../types';
import {
  buildDomainProtocolPrompt,
  buildInvariantContractPrompt,
} from '../../harness/invDomContracts';
import { retrieveDomainExperiencesForTurn } from '../../harness/experienceStore';
import {
  inspectSynthesisCandidate,
  MAX_STAGE_ATTEMPTS,
  selectBestSafeCandidate,
  type SynthesisCandidateInput,
} from '../../harness/referenceFreeGuard';
import {
  sanitizeArtifactSurface,
  sanitizeResearcherSurfaceText,
  sanitizeWorkspaceSurface,
} from '../../harness/surfaceSanitizer';
import {
  hasNegatedDirective,
  isReportExplanationOrReadOnlyInquiry,
} from '../../orchestrator/stageIntentDetectors';
import {
  buildSourceCoverageManifest,
  orderGraphItemsBalancedAcrossSources,
  sampleSlicesBalancedAcrossSources,
} from '../balancedSampler';
import { renderArtifactMarkdown, validateAndStripCitations } from './citationValidator';
import {
  DeliverableSynthesisLlmSchema,
  GroundedSynthesizerInputSchema,
  GroundedSynthesizerOutputSchema,
  SectionRewriteLlmSchema,
  type GroundedSynthesizerInput,
  type GroundedSynthesizerOutput,
  type LlmEvidenceGap,
} from './schema';

export { renderArtifactMarkdown, validateAndStripCitations };

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SKILL_MD_PATH = path.join(SKILL_DIR, 'SKILL.md');

const MAX_SYNTH_NODES = 60;
const MAX_SYNTH_OBSERVED_EDGES = 60;
const MAX_SYNTH_TENSION_EDGES = 24;
const MAX_SYNTH_HYPOTHESIS_EDGES = 24;
const MAX_SYNTH_SLICES = 24;
const MAX_SYNTH_CONTEXT_CHARS = 33_500;

let skillRunSeq = 0;
let lastArtifactEpochMs = 0;
const projectSynthesisLocks = new Map<string, Promise<unknown>>();

async function withProjectSynthesisLock<T>(
  projectId: string,
  task: () => Promise<T>,
): Promise<T> {
  const prev = projectSynthesisLocks.get(projectId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.catch(() => undefined).then(() => current);
  projectSynthesisLocks.set(projectId, chained);
  await prev.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
    if (projectSynthesisLocks.get(projectId) === chained) {
      projectSynthesisLocks.delete(projectId);
    }
  }
}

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

const CJK_ORDINALS: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseCjkNumber(token: string): number | null {
  const trimmed = token.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10);
  }
  if (CJK_ORDINALS[trimmed] !== undefined) {
    return CJK_ORDINALS[trimmed]!;
  }
  if (trimmed.length === 2 && trimmed.startsWith('十') && CJK_ORDINALS[trimmed[1]!] !== undefined) {
    return 10 + CJK_ORDINALS[trimmed[1]!]!;
  }
  return null;
}

export function inferDeliverableKindFromPrompt(prompt: string | null | undefined): DeliverableKind {
  const text = (prompt || '').toLowerCase();
  if (!text) return 'framework';
  if (/(contradict|tension|conflict|discrepanc|矛盾|冲突|张力)/.test(text)) {
    return 'contradictions';
  }
  if (/(timeline|chronolog|sequence|temporal|时间线|时序|演进)/.test(text)) {
    return 'timeline';
  }
  if (/(design|brief|intervention|action plan|proposal|方案|干预|设计简报)/.test(text)) {
    return 'design';
  }
  if (/(framework|synthesis|overview|analytical|框架|综述|分析模型)/.test(text)) {
    return 'framework';
  }
  return 'custom';
}

function detectExplicitDeliverableKindInPrompt(
  prompt: string | null | undefined,
): Exclude<DeliverableKind, 'custom'> | null {
  const text = (prompt || '').trim().toLowerCase();
  if (!text) return null;
  const hasDraftVerb =
    /\b(draft|generate|create|synthesize|produce|build)\b|(起草|生成|撰写|产出|新建)/.test(text);

  if (
    /(?:\b(?:contradictions?\s+(?:report|brief|matrix|audit|deliverable|memo)|tensions?\s+(?:report|brief|matrix))\b|矛盾报告|冲突报告|张力报告|矛盾简报)/.test(
      text,
    ) ||
    (hasDraftVerb && /(?:\b(?:contradictions?|discrepancies)\b|矛盾|冲突)/.test(text))
  ) {
    return 'contradictions';
  }
  if (/(?:\b(?:timeline|chronolog(?:y|ical))\b|时间线|时序简报|时序报告)/.test(text)) {
    return 'timeline';
  }
  if (
    /(?:\b(?:design\s+brief|design\s+deliverable|design\s+proposal|intervention\s+(?:brief|plan)|action\s+plan)\b|设计简报|干预方案|干预简报|行动方案)/.test(
      text,
    ) ||
    (hasDraftVerb && /(?:\b(?:design|brief|intervention|proposal)\b|方案|简报)/.test(text))
  ) {
    return 'design';
  }
  if (
    /(?:\b(?:analytical\s+framework|research\s+framework|framework)\b|分析框架|研究框架|理论框架)/.test(
      text,
    )
  ) {
    return 'framework';
  }
  return null;
}

/**
 * Parses explicit or natural-language section rewrite targets (0-based indices)
 * against `parentSections`.
 */
export function resolveTargetSectionIndices(params: {
  targetSectionIndex?: number | null;
  sectionId?: string | null;
  targetSectionHeading?: string | null;
  prompt?: string | null;
  parentSections: ReadonlyArray<ArtifactSection>;
}): number[] {
  const count = params.parentSections.length;
  if (count === 0) return [];

  if (
    typeof params.targetSectionIndex === 'number' &&
    Number.isInteger(params.targetSectionIndex) &&
    params.targetSectionIndex >= 0 &&
    params.targetSectionIndex < count
  ) {
    return [params.targetSectionIndex];
  }

  if (params.sectionId && params.sectionId.trim()) {
    const rawSecId = params.sectionId.trim();
    if (/^\d+$/.test(rawSecId)) {
      const idx = Number.parseInt(rawSecId, 10);
      if (idx >= 0 && idx < count) return [idx];
    }
    const secOneBased = rawSecId.match(/^(?:section|sec|part)[-_]?(\d+)$/i);
    if (secOneBased) {
      const idx = Number.parseInt(secOneBased[1]!, 10) - 1;
      if (idx >= 0 && idx < count) return [idx];
    }
    const byExactHeading = params.parentSections.findIndex(
      (s) => s.heading.trim().toLowerCase() === rawSecId.toLowerCase(),
    );
    if (byExactHeading >= 0) return [byExactHeading];
  }

  if (params.targetSectionHeading && params.targetSectionHeading.trim()) {
    const needle = params.targetSectionHeading.trim().toLowerCase();
    const byHeading = params.parentSections.findIndex((s) =>
      s.heading.toLowerCase().includes(needle),
    );
    if (byHeading >= 0) return [byHeading];
  }

  const prompt = (params.prompt ?? '').trim();
  if (!prompt || hasNegatedDirective(prompt) || isReportExplanationOrReadOnlyInquiry(prompt)) {
    return [];
  }

  // Chinese ordinal pattern e.g. "把第 2 节改得更聚焦硬件根因", "重写第一部分"
  const cjkMatch = prompt.match(/第\s*([1-9]\d*|[一二两三四五六七八九十]+)\s*(?:节|部分|章|段|条)/);
  if (cjkMatch) {
    const ord = parseCjkNumber(cjkMatch[1]!);
    if (ord !== null && ord >= 1 && ord <= count) {
      return [ord - 1];
    }
  }

  // English ordinal/letter pattern when paired with rewrite/refine intent
  const hasRewriteVerb =
    /\b(rewrite|revise|refine|update|edit|expand|tighten|reframe|focus|change|make)\b|(改|重写|修改|调整|扩写|聚焦|优化)/i.test(
      prompt,
    );
  if (hasRewriteVerb) {
    const engSecMatch = prompt.match(/\b(?:section|part)\s*(?:#?\s*([1-9]\d*)|([a-zA-Z])\b)/i);
    if (engSecMatch) {
      if (engSecMatch[1]) {
        const idx = Number.parseInt(engSecMatch[1], 10) - 1;
        if (idx >= 0 && idx < count) return [idx];
      } else if (engSecMatch[2]) {
        const letterIdx = engSecMatch[2].toUpperCase().charCodeAt(0) - 65;
        if (letterIdx >= 0 && letterIdx < count) return [letterIdx];
      }
    }

    const englishWords: Record<string, number> = {
      first: 0,
      second: 1,
      third: 2,
      fourth: 3,
      fifth: 4,
    };
    const wordMatch = prompt.match(/\b(first|second|third|fourth|fifth)\s+(?:section|part)\b/i);
    if (wordMatch) {
      const idx = englishWords[wordMatch[1]!.toLowerCase()];
      if (idx !== undefined && idx < count) return [idx];
    }

    // Heading substring match against parentSections
    const lowerPrompt = prompt.toLowerCase();
    for (let i = 0; i < count; i++) {
      const cleanHeading = params.parentSections[i]!.heading
        .replace(/^[A-Z0-9]+\s*[·.:-]\s*/i, '')
        .trim()
        .toLowerCase();
      if (cleanHeading.length >= 4 && lowerPrompt.includes(cleanHeading)) {
        return [i];
      }
    }
  }

  return [];
}

function ensureEpistemicProseFraming(
  section: ArtifactSection,
  edgeNatureById: ReadonlyMap<string, 'observed' | 'tension' | 'hypothesis'>,
): ArtifactSection {
  let citesTension = false;
  let citesHypothesis = false;
  for (const eid of section.citedEdgeIds) {
    const nat = edgeNatureById.get(eid);
    if (nat === 'tension') citesTension = true;
    if (nat === 'hypothesis') citesHypothesis = true;
  }

  if (!citesTension && !citesHypothesis) {
    return section;
  }

  const lower = section.body.toLowerCase();
  let nextBody = section.body.trim();

  if (
    citesTension &&
    !/(tension|contradict|discrepanc|conflict|mismatch|contested|冲突|矛盾|张力|不一致)/.test(lower)
  ) {
    nextBody +=
      ' Note: Cross-source discrepancy links cited here represent contested empirical tensions requiring reconciliation.';
  }

  if (
    citesHypothesis &&
    !/(hypothes|provisional|unconfirmed|inferred|plausible|lead|pending|假设|推论|待验证|机制猜想)/.test(
      lower,
    )
  ) {
    nextBody +=
      ' Note: Causal mechanism links cited here remain provisional working hypotheses pending direct field verification.';
  }

  return {
    ...section,
    body: nextBody,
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
    skillName: 'grounded-synthesizer',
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

export async function runGroundedSynthesizer(
  rawInput: GroundedSynthesizerInput,
  ctx: SkillExecutionContext,
): Promise<GroundedSynthesizerOutput> {
  return withProjectSynthesisLock(ctx.projectId, async () => {
    const startedAt = new Date();
    const projHash = shortHash(ctx.projectId, 6);
    const skillRunId = `sr-syn-${projHash}-${Date.now()}-${++skillRunSeq}`;
    const input = GroundedSynthesizerInputSchema.parse(rawInput);
    const rawMessageId = input.messageId ?? null;
    let projectExists = false;
    let rawProviderId: string | null = null;
    let usedModelId: string | null = null;

    try {
    ctx.emitStep?.('Projecting active Knowledge Graph & checking artifact lineage…');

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

    const hydrated = await hydrateWorkspaceState(ctx.db, ctx.projectId);
    const activeGraph = deriveKnowledgeGraph(
      hydrated,
      hydrated.includeSuggestedInGraph ?? true,
    );

    const [
      allSources,
      projectAnchors,
      rawNodes,
      rawTriples,
      existingArtifactRows,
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
        .select({
          id: schema.canonicalNodes.id,
          mergedIntoId: schema.canonicalNodes.mergedIntoId,
        })
        .from(schema.canonicalNodes)
        .where(eq(schema.canonicalNodes.projectId, ctx.projectId)),
      ctx.db
        .select({
          id: schema.relationTriples.id,
          active: schema.relationTriples.active,
        })
        .from(schema.relationTriples)
        .where(eq(schema.relationTriples.projectId, ctx.projectId)),
      ctx.db
        .select()
        .from(schema.artifacts)
        .where(eq(schema.artifacts.projectId, ctx.projectId))
        .orderBy(desc(schema.artifacts.createdAt), desc(schema.artifacts.versionNo)),
    ]);

    const extraExcludedNodeIds = new Set(
      rawNodes.filter((n) => n.mergedIntoId !== null).map((n) => n.id),
    );
    const extraExcludedEdgeIds = new Set(
      rawTriples.filter((t) => !t.active).map((t) => t.id),
    );

    const activeSources = allSources.filter((s) => !s.isStagedPreset && s.included);
    const activeSourceMap = new Map(activeSources.map((s) => [s.id, s]));
    const anchorsById = new Map(projectAnchors.map((a) => [a.id, a]));
    const stagedPresetSources = allSources.filter((s) => s.isStagedPreset);
    const availablePresetIds = new Set(
      stagedPresetSources.map((s) => (s.presetId || s.id).trim()).filter(Boolean),
    );

    // Resolve parent artifact & section-level inline rewrite target if applicable
    const requestedParentId =
      input.targetArtifactId?.trim() || input.parentArtifactId?.trim() || null;

    let parentRow: typeof existingArtifactRows[number] | null = null;
    if (requestedParentId) {
      parentRow = existingArtifactRows.find((a) => a.id === requestedParentId) ?? null;
    } else if (existingArtifactRows.length > 0) {
      // Candidate parent for natural-language / sectionId inline rewrites:
      // NEVER fall back across different ArtifactKinds when input.artifactKind or prompt explicitly names a kind!
      let candidateLatest: typeof existingArtifactRows[number] | null = null;
      if (input.artifactKind) {
        candidateLatest =
          existingArtifactRows.find((a) => a.kind === input.artifactKind) ?? null;
      } else {
        const explicitPromptKind = detectExplicitDeliverableKindInPrompt(input.prompt);
        if (explicitPromptKind) {
          candidateLatest =
            existingArtifactRows.find((a) => a.kind === explicitPromptKind) ?? null;
        } else {
          candidateLatest = existingArtifactRows[0] ?? null;
        }
      }

      if (candidateLatest) {
        const probeIndices = resolveTargetSectionIndices({
          targetSectionIndex: input.targetSectionIndex,
          sectionId: input.sectionId,
          targetSectionHeading: input.targetSectionHeading,
          prompt: input.prompt,
          parentSections: candidateLatest.sectionsJson ?? [],
        });
        if (probeIndices.length > 0) {
          parentRow = candidateLatest;
        }
      }
    }

    const targetSectionIndices = parentRow
      ? resolveTargetSectionIndices({
          targetSectionIndex: input.targetSectionIndex,
          sectionId: input.sectionId,
          targetSectionHeading: input.targetSectionHeading,
          prompt: input.prompt,
          parentSections: parentRow.sectionsJson ?? [],
        })
      : [];

    const isInlineSectionRewrite = Boolean(parentRow && targetSectionIndices.length > 0);
    const resolvedKind: DeliverableKind = isInlineSectionRewrite
      ? input.artifactKind ?? parentRow!.kind
      : input.artifactKind ?? inferDeliverableKindFromPrompt(input.prompt);

    const observedEdges = activeGraph.edges.filter(
      (e) => (e.edgeNature ?? 'observed') === 'observed',
    );
    const tensionEdges = activeGraph.edges.filter((e) => e.edgeNature === 'tension');
    const hypothesisEdges = activeGraph.edges.filter((e) => e.edgeNature === 'hypothesis');
    const edgeNatureById = new Map(
      activeGraph.edges.map((e) => [e.id, e.edgeNature ?? 'observed']),
    );

    const balancedNodes = orderGraphItemsBalancedAcrossSources(
      activeGraph.nodes,
      activeSources,
      MAX_SYNTH_NODES,
    );
    const balancedObservedEdges = orderGraphItemsBalancedAcrossSources(
      observedEdges,
      activeSources,
      MAX_SYNTH_OBSERVED_EDGES,
    );
    const balancedTensionEdges = orderGraphItemsBalancedAcrossSources(
      tensionEdges,
      activeSources,
      MAX_SYNTH_TENSION_EDGES,
    );
    const balancedHypothesisEdges = orderGraphItemsBalancedAcrossSources(
      hypothesisEdges,
      activeSources,
      MAX_SYNTH_HYPOTHESIS_EDGES,
    );

    const focusedSlices = hydrated.slices.filter(
      (sl) => sl.focused && (activeSourceMap.size === 0 || activeSourceMap.has(sl.sourceId)),
    );
    const sampledFocusedSlices = sampleSlicesBalancedAcrossSources({
      slices: focusedSlices,
      sources: activeSources,
      maxSlices: MAX_SYNTH_SLICES,
      anchorsById,
    });
    const sourceCoverageManifest = buildSourceCoverageManifest(
      activeSources,
      focusedSlices,
      { anchorsById },
    );

    interface SynthRenderTier {
      maxSliceIds: number;
      maxNodeSources: number;
      nodeNameChars: number;
      evidenceNoteChars: number;
      auditReasonChars: number;
      sliceHeadlineChars: number;
      sliceSummaryChars: number;
      srcTitleChars: number;
      locatorChars: number;
      clusterItems: number;
      nodeCount: number;
      obsCount: number;
      tenCount: number;
      hypCount: number;
      sliceCount: number;
    }

    const renderSubgraphContext = (tier: SynthRenderTier): string => {
      const nodesForTier = balancedNodes.slice(0, tier.nodeCount);
      const obsForTier = balancedObservedEdges.slice(0, tier.obsCount);
      const tenForTier = balancedTensionEdges.slice(0, tier.tenCount);
      const hypForTier = balancedHypothesisEdges.slice(0, tier.hypCount);
      const slicesForTier = sampledFocusedSlices.slice(0, tier.sliceCount);

      const balancedEdgePool = [...obsForTier, ...tenForTier, ...hypForTier];
      const sourceClusterSummaryLines = activeSources.map((src) => {
        const nodeClusterIds = nodesForTier
          .filter((n) => n.sourceIds.includes(src.id))
          .slice(0, tier.clusterItems)
          .map((n) => n.id);
        const boundedEdgeIds = balancedEdgePool
          .filter((e) => e.sourceIds.includes(src.id))
          .slice(0, tier.clusterItems)
          .map((e) => e.id);
        const edgeClusterIds =
          boundedEdgeIds.length > 0
            ? boundedEdgeIds
            : activeGraph.edges
                .filter((e) => e.sourceIds.includes(src.id))
                .slice(0, tier.clusterItems)
                .map((e) => e.id);
        return `- Cluster [${src.id}] "${src.title}": nodes=[${nodeClusterIds.join(', ')}] · edges=[${edgeClusterIds.join(', ')}]`;
      });

      return [
        `Project: ${hydrated.projectTitle ?? hydrated.caseDossierTitle} (Schema v${hydrated.schemaVersion}, Lens=${hydrated.activeLensId ?? hydrated.activeLens})`,
        '',
        `ACTIVE SUBGRAPH ENTITIES (ONLY cite IDs from this list; source-interleaved across ${activeSources.length} source(s); count=${nodesForTier.length}${
          nodesForTier.length < activeGraph.nodes.length ? ` of ${activeGraph.nodes.length}` : ''
        }):`,
        ...(nodesForTier.length > 0
          ? nodesForTier.map(
              (n) =>
                `- [${n.id}] "${capPromptText(n.name, tier.nodeNameChars)}" (${n.entityTypeName}) · src=[${n.sourceIds.slice(0, tier.maxNodeSources).join(',')}]${
                  tier.maxSliceIds > 0
                    ? ` · slices=[${n.sliceIds.slice(0, tier.maxSliceIds).join(', ')}]`
                    : ''
                }`,
            )
          : ['- (none)']),
        '',
        `[SOLID OBSERVED FACTS] (edgeNature="observed"; source-interleaved; count=${obsForTier.length}${
          obsForTier.length < observedEdges.length ? ` of ${observedEdges.length}` : ''
        }):`,
        ...(obsForTier.length > 0
          ? obsForTier.map(
              (e) =>
                `- [${e.id}] ${e.fromNodeId} -[${e.relationName}]-> ${e.toNodeId}${
                  tier.maxSliceIds > 0
                    ? ` · slices=[${e.sliceIds.slice(0, tier.maxSliceIds).join(', ')}]`
                    : ''
                } · ${capPromptText(e.evidenceNote, tier.evidenceNoteChars)}`,
            )
          : ['- (none)']),
        '',
        `[DASHED TENSIONS — MUST frame as cross-source discrepancies/contradictions] (edgeNature="tension"; source-interleaved; count=${tenForTier.length}${
          tenForTier.length < tensionEdges.length ? ` of ${tensionEdges.length}` : ''
        }):`,
        ...(tenForTier.length > 0
          ? tenForTier.map(
              (e) =>
                `- [${e.id}] ${e.fromNodeId} -[${e.relationName}]-> ${e.toNodeId}${
                  tier.maxSliceIds > 0
                    ? ` · slices=[${e.sliceIds.slice(0, tier.maxSliceIds).join(', ')}]`
                    : ''
                } · ${capPromptText(e.evidenceNote, tier.evidenceNoteChars)}${
                  e.judgmentReason
                    ? ` | Audit: ${capPromptText(e.judgmentReason, tier.auditReasonChars)}`
                    : ''
                }`,
            )
          : ['- (none)']),
        '',
        `[DASHED HYPOTHESES — MUST frame as provisional causal hypotheses/unconfirmed leads] (edgeNature="hypothesis"; source-interleaved; count=${hypForTier.length}${
          hypForTier.length < hypothesisEdges.length ? ` of ${hypothesisEdges.length}` : ''
        }):`,
        ...(hypForTier.length > 0
          ? hypForTier.map(
              (e) =>
                `- [${e.id}] ${e.fromNodeId} -[${e.relationName}]-> ${e.toNodeId}${
                  tier.maxSliceIds > 0
                    ? ` · slices=[${e.sliceIds.slice(0, tier.maxSliceIds).join(', ')}]`
                    : ''
                } · ${capPromptText(e.evidenceNote, tier.evidenceNoteChars)}${
                  e.judgmentReason
                    ? ` | Audit: ${capPromptText(e.judgmentReason, tier.auditReasonChars)}`
                    : ''
                }`,
            )
          : ['- (none)']),
        '',
        `Active Sources Coverage Manifest (${activeSources.length} active source(s), ${focusedSlices.length} total focused slice(s)):`,
        ...(sourceCoverageManifest ? [sourceCoverageManifest] : ['- (none)']),
        '',
        `KG Coverage by Source Cluster (ensure cross-source synthesis cites across all active sources):`,
        ...(sourceClusterSummaryLines.length > 0 ? sourceClusterSummaryLines : ['- (none)']),
        '',
        `Focused Empirical Slices (stratified sample ${slicesForTier.length} of ${focusedSlices.length} across all active sources):`,
        ...slicesForTier.map((sl) => {
          const srcTitle = activeSourceMap.get(sl.sourceId)?.title ?? sl.sourceId;
          return `- [${sl.id}] (${capPromptText(srcTitle, tier.srcTitleChars)} · ${capPromptText(sl.locator, tier.locatorChars)}): ${capPromptText(sl.headline, tier.sliceHeadlineChars)} — ${capPromptText(sl.summary, tier.sliceSummaryChars)}`;
        }),
        '',
        `Available Staged Presets (${stagedPresetSources.length}):`,
        ...(stagedPresetSources.length > 0
          ? stagedPresetSources.map((s) => `- "${s.presetId ?? s.id}": ${s.title}`)
          : ['- (NONE — do not use ingest_preset; use open_add_source or review_lead)']),
      ].join('\n');
    };

    const fullCounts = {
      nodeCount: balancedNodes.length,
      obsCount: balancedObservedEdges.length,
      tenCount: balancedTensionEdges.length,
      hypCount: balancedHypothesisEdges.length,
      sliceCount: sampledFocusedSlices.length,
    };
    const synthTiers: SynthRenderTier[] = [
      {
        maxSliceIds: 3,
        maxNodeSources: 3,
        nodeNameChars: 64,
        evidenceNoteChars: 110,
        auditReasonChars: 70,
        sliceHeadlineChars: 100,
        sliceSummaryChars: 140,
        srcTitleChars: 48,
        locatorChars: 32,
        clusterItems: 6,
        ...fullCounts,
      },
      {
        maxSliceIds: 1,
        maxNodeSources: 1,
        nodeNameChars: 48,
        evidenceNoteChars: 85,
        auditReasonChars: 50,
        sliceHeadlineChars: 85,
        sliceSummaryChars: 110,
        srcTitleChars: 36,
        locatorChars: 24,
        clusterItems: 4,
        ...fullCounts,
      },
      {
        maxSliceIds: 0,
        maxNodeSources: 1,
        nodeNameChars: 36,
        evidenceNoteChars: 48,
        auditReasonChars: 28,
        sliceHeadlineChars: 60,
        sliceSummaryChars: 76,
        srcTitleChars: 28,
        locatorChars: 18,
        clusterItems: 3,
        ...fullCounts,
      },
    ];

    let subgraphContextBlock = renderSubgraphContext(synthTiers[0]!);
    for (let tIdx = 1; tIdx < synthTiers.length && subgraphContextBlock.length > MAX_SYNTH_CONTEXT_CHARS; tIdx++) {
      subgraphContextBlock = renderSubgraphContext(synthTiers[tIdx]!);
    }

    if (subgraphContextBlock.length > MAX_SYNTH_CONTEXT_CHARS) {
      const minFloor = (len: number) =>
        len === 0 ? 0 : Math.min(len, Math.max(1, activeSources.length));
      let safetyTier: SynthRenderTier = { ...synthTiers[synthTiers.length - 1]! };
      for (let pass = 0; pass < 4 && subgraphContextBlock.length > MAX_SYNTH_CONTEXT_CHARS; pass++) {
        safetyTier = {
          ...safetyTier,
          nodeCount: Math.max(minFloor(balancedNodes.length), Math.floor(safetyTier.nodeCount * 0.8)),
          obsCount: Math.max(
            minFloor(balancedObservedEdges.length),
            Math.floor(safetyTier.obsCount * 0.8),
          ),
          tenCount: Math.max(
            minFloor(balancedTensionEdges.length),
            Math.floor(safetyTier.tenCount * 0.8),
          ),
          hypCount: Math.max(
            minFloor(balancedHypothesisEdges.length),
            Math.floor(safetyTier.hypCount * 0.8),
          ),
          sliceCount: Math.max(
            minFloor(sampledFocusedSlices.length),
            Math.floor(safetyTier.sliceCount * 0.8),
          ),
        };
        subgraphContextBlock = renderSubgraphContext(safetyTier);
      }
    }

    const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);
    const experienceCtx = retrieveDomainExperiencesForTurn({
      prompt: input.prompt ?? '',
      stage: ctx.stage ?? 'synthesis',
      skillName: 'grounded-synthesizer',
      workspace: hydrated,
    });
    const invContractBlock = buildInvariantContractPrompt({
      stage: ctx.stage ?? 'synthesis',
      maxStageAttempts: MAX_STAGE_ATTEMPTS,
    });
    const domProtocolBlock = buildDomainProtocolPrompt({
      stage: ctx.stage ?? 'synthesis',
      taskKind: 'synthesis',
      hypothesisPriorsBlock: experienceCtx.injectedPromptBlock || null,
    });
    const focusedSliceIds = new Set(
      focusedSlices.map((sl) => sl.id.trim()).filter(Boolean),
    );
    const allWorkspaceSliceIds = new Set(
      hydrated.slices.map((sl) => sl.id.trim()).filter(Boolean),
    );

    const baselineArtifactRow =
      parentRow ??
      existingArtifactRows.find((a) => a.kind === resolvedKind) ??
      null;
    const baseCandidate: SynthesisCandidateInput | null = baselineArtifactRow
      ? {
          id: baselineArtifactRow.id,
          title: baselineArtifactRow.title,
          subtitle: baselineArtifactRow.subtitle,
          sections: (baselineArtifactRow.sectionsJson ?? []).map((sec) => ({
            heading: sec.heading,
            takeaway: sec.takeaway,
            body: sec.body,
            citedNodeIds: sec.citedNodeIds,
            citedEdgeIds: sec.citedEdgeIds,
          })),
        }
      : null;

    interface GeneratedSynthAttempt {
      candidate: SynthesisCandidateInput;
      draftTitle: string;
      sections: ArtifactSection[];
      validation: ReturnType<typeof validateAndStripCitations>;
      evidenceGaps: LlmEvidenceGap[] | null;
      replyText: string;
      providerId: string | null;
      modelId: string | null;
      rawSafe: boolean;
    }

    const sameStringList = (a: ReadonlyArray<string> = [], b: ReadonlyArray<string> = []) =>
      a.length === b.length && a.every((v, idx) => v === b[idx]);

    const attempts: GeneratedSynthAttempt[] = [];
    let repairDirective = '';

    for (let attemptNo = 1; attemptNo <= MAX_STAGE_ATTEMPTS; attemptNo += 1) {
      let attemptTitle = '';
      let attemptSections: ArtifactSection[] = [];
      let attemptGaps: LlmEvidenceGap[] | null = null;
      let attemptReply = '';
      let attemptProviderId: string | null = rawProviderId;
      let attemptModelId: string | null = usedModelId;
      let rawSafe = true;
      const rawFailureDetails: string[] = [];

      if (isInlineSectionRewrite && parentRow) {
        ctx.emitStep?.(
          attemptNo === 1
            ? `Rewriting section ${targetSectionIndices.map((i) => i + 1).join(', ')} of "${parentRow.title}"…`
            : `Retrying section rewrite (${attemptNo}/${MAX_STAGE_ATTEMPTS}) to satisfy grounding checks…`,
        );

        const parentSections = parentRow.sectionsJson ?? [];
        const rewritePrompt = [
          subgraphContextBlock,
          '',
          invContractBlock,
          '',
          domProtocolBlock,
          '',
          `PARENT DELIVERABLE [${parentRow.id}] (kind=${parentRow.kind}, v${parentRow.versionNo}): "${parentRow.title}"`,
          `Existing Sections (${parentSections.length}):`,
          ...parentSections.map(
            (sec, idx) =>
              `[Section index=${idx}] Heading: "${sec.heading}"\n  Takeaway: ${sec.takeaway}\n  Body: ${sec.body}\n  citedNodeIds=${JSON.stringify(sec.citedNodeIds)}, citedEdgeIds=${JSON.stringify(sec.citedEdgeIds)}`,
          ),
          '',
          `TARGET SECTION INDEX(ES) TO REWRITE (0-based): [${targetSectionIndices.join(', ')}]`,
          `Researcher Refinement Request: ${input.prompt ?? 'Refine the targeted section with deeper grounding.'}`,
          repairDirective ? `\nIntegrity Repair Note: ${repairDirective}` : null,
          '',
          'Rewrite ONLY the targeted section index(es). Untouched sections will be preserved verbatim.',
        ]
          .filter((line): line is string => line !== null)
          .join('\n');

        const llmRewrite = await ctx.modelRouter.generateStructured({
          slot: 'deep_reasoning',
          schemaName: 'artifact_section_rewrite',
          outputSchema: SectionRewriteLlmSchema,
          systemInstruction: skillDoc.body,
          userPrompt: rewritePrompt,
        });

        attemptProviderId = llmRewrite.providerId;
        attemptModelId = llmRewrite.modelId;
        const resolvedTitle = llmRewrite.data.updatedTitle?.trim() || parentRow.title;
        attemptTitle = resolvedTitle;
        attemptGaps = llmRewrite.data.evidenceGaps;
        attemptReply = llmRewrite.data.replyText;

        const normalizeHeadingKey = (raw: string): string =>
          raw
            .toLowerCase()
            .replace(/^\d+\s*[·.)\-:]\s*/, '')
            .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
            .trim();

        const rawRewriteMap = new Map<number, ArtifactSection>();
        for (const item of llmRewrite.data.rewrittenSections) {
          if (!targetSectionIndices.includes(item.sectionIndex)) {
            rawSafe = false;
            rawFailureDetails.push(
              `Section rewrite targeted wrong sectionIndex=${item.sectionIndex} (expected ${targetSectionIndices.join(',')}).`,
            );
            continue;
          }
          const targetBase = parentSections[item.sectionIndex];
          const itemHeadingNorm = normalizeHeadingKey(item.heading);
          if (itemHeadingNorm && targetBase) {
            const targetHeadingNorm = normalizeHeadingKey(targetBase.heading);
            if (itemHeadingNorm !== targetHeadingNorm) {
              const matchedOtherIdx = parentSections.findIndex(
                (sec, idx) =>
                  idx !== item.sectionIndex &&
                  normalizeHeadingKey(sec.heading) === itemHeadingNorm,
              );
              if (matchedOtherIdx >= 0) {
                rawSafe = false;
                rawFailureDetails.push(
                  `Section rewrite returned heading matching non-target sectionIndex=${matchedOtherIdx} while targeting sectionIndex=${item.sectionIndex}.`,
                );
                continue;
              }
            }
          }
          rawRewriteMap.set(item.sectionIndex, {
            heading: item.heading.trim() || parentSections[item.sectionIndex]!.heading,
            takeaway: item.takeaway.trim(),
            body: item.body.trim(),
            citedNodeIds: item.citedNodeIds,
            citedEdgeIds: item.citedEdgeIds,
          });
        }

        // Validate raw LLM output BEFORE framing and BEFORE inheriting parentSections
        if (
          rawRewriteMap.size === 0 ||
          targetSectionIndices.some((idx) => !rawRewriteMap.has(idx))
        ) {
          rawSafe = false;
          rawFailureDetails.push(
            'Section rewrite returned empty or omitted the requested target section.',
          );
        }

        const rawTargetSections = targetSectionIndices
          .map((idx) => rawRewriteMap.get(idx))
          .filter((s): s is ArtifactSection => Boolean(s));

        if (rawTargetSections.length > 0) {
          const rawCheck = inspectSynthesisCandidate(
            {
              id: `raw-rewrite-${attemptNo}`,
              title: resolvedTitle,
              sections: rawTargetSections,
              evidenceGaps: llmRewrite.data.evidenceGaps,
              replyText: llmRewrite.data.replyText,
            },
            {
              validSliceIds: allWorkspaceSliceIds,
              orderedSlices: hydrated.slices,
            },
          );
          if (rawCheck.verdict !== 'SAFE') {
            rawSafe = false;
            rawFailureDetails.push(...rawCheck.details);
          }
        }

        if (rawSafe) {
          const titleChanged = resolvedTitle !== parentRow.title;
          const anySubstantiveChange =
            titleChanged ||
            targetSectionIndices.some((idx) => {
              const prev = parentSections[idx];
              const next = rawRewriteMap.get(idx);
              if (!next || next.body.trim().length === 0) return false;
              if (!prev) return true;
              return (
                prev.heading.trim() !== next.heading.trim() ||
                prev.takeaway.trim() !== next.takeaway.trim() ||
                prev.body.trim() !== next.body.trim() ||
                !sameStringList(prev.citedNodeIds, next.citedNodeIds) ||
                !sameStringList(prev.citedEdgeIds, next.citedEdgeIds)
              );
            });
          if (!anySubstantiveChange) {
            rawSafe = false;
            rawFailureDetails.push(
              'Section rewrite produced no substantive changes compared to the existing section.',
            );
          }
        }

        if (rawSafe) {
          const framedRewriteMap = new Map<number, ArtifactSection>();
          for (const [idx, rawSec] of rawRewriteMap.entries()) {
            framedRewriteMap.set(idx, ensureEpistemicProseFraming(rawSec, edgeNatureById));
          }
          attemptSections = parentSections.map((origSec, idx) => {
            const updated = framedRewriteMap.get(idx);
            if (updated) {
              return updated;
            }
            return {
              heading: origSec.heading,
              takeaway: origSec.takeaway,
              body: origSec.body,
              citedEdgeIds: [...origSec.citedEdgeIds],
              citedNodeIds: [...origSec.citedNodeIds],
            };
          });
        }
      } else {
        ctx.emitStep?.(
          attemptNo === 1
            ? `Synthesizing grounded "${resolvedKind}" deliverable…`
            : `Retrying grounded "${resolvedKind}" draft (${attemptNo}/${MAX_STAGE_ATTEMPTS}) after integrity checks…`,
        );

        const fullPrompt = [
          subgraphContextBlock,
          '',
          invContractBlock,
          '',
          domProtocolBlock,
          '',
          `Requested Deliverable Kind: "${resolvedKind}"`,
          input.prompt ? `Researcher Prompt / Custom Focus: ${input.prompt}` : null,
          parentRow
            ? `Prior Deliverable Version [${parentRow.id}] (v${parentRow.versionNo}): "${parentRow.title}"`
            : null,
          repairDirective ? `Integrity Repair Note: ${repairDirective}` : null,
          '',
          'Draft 3 to 4 structured sections strictly grounded in the active subgraph IDs, citing entities and edges balanced across ALL active source clusters in the manifest (never anchoring solely on the earliest source), and explicitly distinguishing solid observed facts from dashed tension contradictions and dashed causal hypotheses.',
        ]
          .filter((line): line is string => line !== null)
          .join('\n');

        const llmSynth = await ctx.modelRouter.generateStructured({
          slot: 'deep_reasoning',
          schemaName: 'deliverable_synthesis',
          outputSchema: DeliverableSynthesisLlmSchema,
          systemInstruction: skillDoc.body,
          userPrompt: fullPrompt,
        });

        attemptProviderId = llmSynth.providerId;
        attemptModelId = llmSynth.modelId;
        attemptTitle =
          llmSynth.data.title.trim() ||
          `${hydrated.caseDossierTitle} · ${resolvedKind[0]!.toUpperCase()}${resolvedKind.slice(1)} Synthesis`;
        attemptGaps = llmSynth.data.evidenceGaps;
        attemptReply = llmSynth.data.replyText;

        const rawSynthSections: ArtifactSection[] = llmSynth.data.sections.map((sec) => ({
          heading: sec.heading.trim(),
          takeaway: sec.takeaway.trim(),
          body: sec.body.trim(),
          citedNodeIds: sec.citedNodeIds,
          citedEdgeIds: sec.citedEdgeIds,
        }));

        // Inspect RAW sections BEFORE framing adds explanatory caveats
        const rawFullCheck = inspectSynthesisCandidate(
          {
            id: `raw-full-${attemptNo}`,
            title: attemptTitle,
            sections: rawSynthSections,
            evidenceGaps: llmSynth.data.evidenceGaps,
            replyText: llmSynth.data.replyText,
          },
          {
            validSliceIds: focusedSliceIds,
            orderedSlices: hydrated.slices,
          },
        );
        if (rawFullCheck.verdict !== 'SAFE') {
          rawSafe = false;
          rawFailureDetails.push(...rawFullCheck.details);
        } else {
          attemptSections = rawSynthSections.map((sec) =>
            ensureEpistemicProseFraming(sec, edgeNatureById),
          );
        }
      }

      // Deterministic citation validation BEFORE candidate comparison so unverified IDs never inflate evidence counts
      const attemptValidation = validateAndStripCitations(attemptSections, activeGraph, {
        extraExcludedNodeIds,
        extraExcludedEdgeIds,
      });

      const candidateObj: SynthesisCandidateInput = rawSafe
        ? {
            id: `attempt-${attemptNo}`,
            title: attemptTitle,
            sections: attemptValidation.sections.map((sec) => ({
              heading: sec.heading,
              takeaway: sec.takeaway,
              body: sec.body,
              citedNodeIds: sec.citedNodeIds,
              citedEdgeIds: sec.citedEdgeIds,
            })),
            ...(attemptGaps ? { evidenceGaps: attemptGaps } : {}),
            ...(attemptReply ? { replyText: attemptReply } : {}),
            attemptNo,
          }
        : {
            id: `attempt-${attemptNo}`,
            title: '',
            sections: [],
            attemptNo,
          };

      attempts.push({
        candidate: candidateObj,
        draftTitle: attemptTitle,
        sections: attemptSections,
        validation: attemptValidation,
        evidenceGaps: attemptGaps,
        replyText: attemptReply,
        providerId: attemptProviderId,
        modelId: attemptModelId,
        rawSafe,
      });

      const effectiveValidSlices = isInlineSectionRewrite ? allWorkspaceSliceIds : focusedSliceIds;
      const quickCheck = rawSafe
        ? inspectSynthesisCandidate(candidateObj, {
            validSliceIds: effectiveValidSlices,
            orderedSlices: hydrated.slices,
          })
        : null;

      if (rawSafe && quickCheck && quickCheck.verdict === 'SAFE') {
        const previewSelection = selectBestSafeCandidate({
          base: baseCandidate,
          candidates: [candidateObj],
          validSliceIds: effectiveValidSlices,
          baseValidSliceIds: allWorkspaceSliceIds,
          orderedSlices: hydrated.slices,
          allowFocusedRedraft: isInlineSectionRewrite,
        });
        if (previewSelection.decision === 'ACCEPT_CANDIDATE') {
          break;
        }
        repairDirective =
          'Preserve multi-section structural completeness and grounded node, edge, and excerpt coverage relative to the existing report version.';
      } else {
        repairDirective =
          rawFailureDetails.join('; ') || quickCheck?.details.join('; ') || 'Fix empty or ungrounded sections.';
      }
    }

    const selectionValidSlices = isInlineSectionRewrite ? allWorkspaceSliceIds : focusedSliceIds;
    const selection = selectBestSafeCandidate({
      base: baseCandidate,
      candidates: attempts.map((a) => a.candidate),
      validSliceIds: selectionValidSlices,
      baseValidSliceIds: allWorkspaceSliceIds,
      orderedSlices: hydrated.slices,
      allowFocusedRedraft: isInlineSectionRewrite,
    });

    if (selection.decision === 'KEEP_BASE') {
      const lastAttempt = attempts[attempts.length - 1];
      rawProviderId = lastAttempt?.providerId ?? rawProviderId;
      usedModelId = lastAttempt?.modelId ?? usedModelId;
      const synthesisOutcome = baselineArtifactRow ? ('retained_base' as const) : ('no_output' as const);

      await recordSkillRun(ctx.db, {
        skillRunId,
        projectExists,
        projectId: ctx.projectId,
        rawMessageId,
        rawProviderId,
        modelId: usedModelId,
        status: 'succeeded',
        inputSummary: {
          artifactKind: resolvedKind,
          isInlineSectionRewrite,
          parentArtifactId: parentRow?.id ?? baselineArtifactRow?.parentArtifactId ?? null,
          targetSectionIndices,
        },
        outputSummary: {
          preservedBaseline: true,
          mutated: false,
          synthesisOutcome,
          artifactId: baselineArtifactRow?.id ?? '',
          versionNo: baselineArtifactRow?.versionNo ?? 0,
        },
        startedAt,
      });

      const workspace = sanitizeWorkspaceSurface(
        await hydrateWorkspaceState(ctx.db, ctx.projectId),
      );
      const isZhPrompt = /[\u4e00-\u9fff]/.test(input.prompt ?? '');
      const baselineTitle =
        baselineArtifactRow?.title ??
        hydrated.caseDossierTitle ??
        hydrated.projectTitle ??
        'FieldNotes Deliverable';
      const safeFallbackReply = sanitizeResearcherSurfaceText(
        baselineArtifactRow
          ? isZhPrompt
            ? `本次合成草稿未能通过完整性和依据核验，已保留原有版本「${baselineTitle}」（v${baselineArtifactRow.versionNo}）未作覆盖。`
            : `The generated draft did not pass completeness or grounding verification, so the existing deliverable "${baselineTitle}" (v${baselineArtifactRow.versionNo}) was preserved unchanged.`
          : isZhPrompt
            ? `本次合成草稿存在空章节、占位文字或未核实的摘录编号，未写入交付物。请核对资料摘录后重试。`
            : `The generated draft contained incomplete sections, placeholder text, or unverified excerpt references, so no incomplete deliverable was saved. Please verify your source excerpts and retry.`,
      );
      const safePageSummary = sanitizeResearcherSurfaceText(
        baselineArtifactRow
          ? `Retained existing deliverable "${baselineTitle}" (v${baselineArtifactRow.versionNo}).`
          : 'No incomplete deliverable was saved after verification.',
      );

      const retainedArtifact: GeneratedArtifact = sanitizeArtifactSurface(
        baselineArtifactRow
          ? (workspace.artifactHistory?.find((a) => a.id === baselineArtifactRow.id) ??
              workspace.generatedArtifact ?? {
                id: baselineArtifactRow.id,
                kind: baselineArtifactRow.kind as DeliverableKind,
                versionNo: baselineArtifactRow.versionNo,
                parentArtifactId: baselineArtifactRow.parentArtifactId,
                title: baselineArtifactRow.title,
                subtitle: baselineArtifactRow.subtitle,
                generatedAtVersion: baselineArtifactRow.generatedAtVersion,
                groundedNodeCount: baselineArtifactRow.groundedNodeCount,
                groundedEdgeCount: baselineArtifactRow.groundedEdgeCount,
                sections: baselineArtifactRow.sectionsJson ?? [],
                evidenceGaps: baselineArtifactRow.evidenceGapsJson ?? [],
                markdownContent: baselineArtifactRow.markdownContent,
                createdAt:
                  baselineArtifactRow.createdAt instanceof Date
                    ? baselineArtifactRow.createdAt.toISOString()
                    : new Date().toISOString(),
              })
          : {
              id: '',
              kind: resolvedKind,
              versionNo: 0,
              parentArtifactId: null,
              title: baselineTitle,
              subtitle: 'No grounded deliverable saved yet',
              generatedAtVersion: hydrated.schemaVersion,
              groundedNodeCount: 0,
              groundedEdgeCount: 0,
              sections: [],
              evidenceGaps: [],
              markdownContent: '',
              createdAt: new Date().toISOString(),
            },
      );

      return {
        artifact: retainedArtifact,
        artifactId: baselineArtifactRow?.id ?? '',
        artifactMarkdown: sanitizeResearcherSurfaceText(
          retainedArtifact.markdownContent ?? '',
        ),
        versionNo: baselineArtifactRow?.versionNo ?? 0,
        parentArtifactId: baselineArtifactRow?.parentArtifactId ?? null,
        rewrittenSectionIndices: [],
        strippedNodeIds: [],
        strippedEdgeIds: [],
        strippedCitationCount: 0,
        mutated: false,
        synthesisOutcome,
        replyText: safeFallbackReply,
        pageUpdate: {
          stage: ctx.stage === 'synthesis' ? 'synthesis' : 'studio',
          summary: safePageSummary,
        },
        actions: [],
        skillRunId,
        workspace,
      };
    }

    const chosenAttempt =
      attempts.find((a) => a.candidate.id === selection.winnerId) ??
      attempts[attempts.length - 1]!;
    rawProviderId = chosenAttempt.providerId;
    usedModelId = chosenAttempt.modelId;
    const draftTitle = sanitizeResearcherSurfaceText(chosenAttempt.draftTitle);
    chosenAttempt.draftTitle = draftTitle;
    chosenAttempt.candidate = sanitizeArtifactSurface(chosenAttempt.candidate);
    chosenAttempt.sections = chosenAttempt.sections.map((sec) => ({
      ...sec,
      heading: sanitizeResearcherSurfaceText(sec.heading),
      takeaway: sanitizeResearcherSurfaceText(sec.takeaway),
      body: sanitizeResearcherSurfaceText(sec.body),
    }));
    const rawCandidateGaps = chosenAttempt.evidenceGaps
      ? chosenAttempt.evidenceGaps.map((g) => ({
          ...g,
          label: sanitizeResearcherSurfaceText(g.label),
          detail: sanitizeResearcherSurfaceText(g.detail),
        }))
      : null;
    const replyText = sanitizeResearcherSurfaceText(chosenAttempt.replyText);

    ctx.emitStep?.('Running deterministic citation validator & persisting new artifact version…');

    const sanitizedValidationSections = chosenAttempt.validation.sections.map((sec) => ({
      ...sec,
      heading: sanitizeResearcherSurfaceText(sec.heading),
      takeaway: sanitizeResearcherSurfaceText(sec.takeaway),
      body: sanitizeResearcherSurfaceText(sec.body),
    }));
    const validation = {
      ...chosenAttempt.validation,
      sections: sanitizedValidationSections,
    };

    // Sanitize EvidenceGapAction[]
    const validLeadIds = new Set(
      activeGraph.edges
        .filter((e) => e.edgeNature === 'tension' || e.edgeNature === 'hypothesis')
        .map((e) => e.id),
    );
    const validGraphItemIds = new Set([
      ...activeGraph.edges.map((e) => e.id),
      ...activeGraph.nodes.map((n) => n.id),
    ]);

    let finalEvidenceGaps: EvidenceGapAction[] = [];
    if (rawCandidateGaps === null && parentRow?.evidenceGapsJson) {
      finalEvidenceGaps = parentRow.evidenceGapsJson.map((gap) => ({
        ...gap,
        label: sanitizeResearcherSurfaceText(gap.label),
        detail: sanitizeResearcherSurfaceText(gap.detail),
      }));
    } else {
      const gapList = rawCandidateGaps ?? [];
      for (let i = 0; i < gapList.length; i++) {
        const g = gapList[i]!;
        let actionType = g.actionType;
        let payload = (g.payload ?? '').trim();

        if (actionType === 'ingest_preset') {
          if (!payload || !availablePresetIds.has(payload)) {
            actionType = 'open_add_source';
            payload = 'modal';
          }
        } else if (actionType === 'review_lead') {
          if (!payload || !validGraphItemIds.has(payload)) {
            const firstLead = Array.from(validLeadIds)[0];
            if (firstLead) {
              payload = firstLead;
            } else {
              actionType = 'open_add_source';
              payload = 'modal';
            }
          }
        } else {
          actionType = 'open_add_source';
          payload = 'modal';
        }

        finalEvidenceGaps.push({
          id: `art-gap-${projHash}-${i + 1}-${shortHash(`${actionType}:${payload}:${g.label}`, 5)}`,
          label: g.label.trim() || `Evidence Gap ${i + 1}`,
          detail: g.detail.trim() || 'Additional field verification needed.',
          actionType,
          payload,
        });
      }
    }

    // Compute strictly monotonic version_no, parent_artifact_id lineage & createdAt
    const sameKindRows = existingArtifactRows.filter((a) => a.kind === resolvedKind);
    const latestSameKind = sameKindRows[0] ?? null;
    const maxKindVersion = sameKindRows.reduce((acc, a) => Math.max(acc, a.versionNo), 0);
    const resolvedParentId = parentRow?.id ?? latestSameKind?.id ?? null;
    const nextVersionNo = Math.max(maxKindVersion, parentRow?.versionNo ?? 0) + 1;

    const maxExistingEpochMs = existingArtifactRows.reduce(
      (acc, a) => Math.max(acc, a.createdAt instanceof Date ? a.createdAt.getTime() : 0),
      0,
    );
    const monotonicMs = Math.max(
      Date.now(),
      maxExistingEpochMs + 1,
      lastArtifactEpochMs + 1,
    );
    lastArtifactEpochMs = monotonicMs;
    const createdAtDate = new Date(monotonicMs);

    const artifactId = `ART-${projHash.toUpperCase()}-${resolvedKind.toUpperCase()}-V${nextVersionNo}-${shortHash(
      String(monotonicMs),
      4,
    ).toUpperCase()}`;

    const subtitle = `${validation.groundedNodeCount} grounded entities · ${validation.groundedEdgeCount} grounded links · Schema v${hydrated.schemaVersion} · v${nextVersionNo}`;

    const assembledArtifact: GeneratedArtifact = {
      id: artifactId,
      kind: resolvedKind,
      versionNo: nextVersionNo,
      parentArtifactId: resolvedParentId,
      ...(input.prompt ? { customPrompt: input.prompt } : {}),
      title: draftTitle,
      subtitle,
      generatedAtVersion: hydrated.schemaVersion,
      groundedNodeCount: validation.groundedNodeCount,
      groundedEdgeCount: validation.groundedEdgeCount,
      sections: validation.sections,
      evidenceGaps: finalEvidenceGaps,
      createdAt: createdAtDate.toISOString(),
    };

    const markdownContent = sanitizeResearcherSurfaceText(
      renderArtifactMarkdown(assembledArtifact, {
        graph: activeGraph,
        slices: hydrated.slices,
        sources: hydrated.sources,
      }),
    );
    assembledArtifact.markdownContent = markdownContent;

    const legacyUiKind: LegacyUiArtifactKind =
      resolvedKind === 'timeline' ? 'custom' : resolvedKind;

    await ctx.db.transaction(async (tx) => {
      await tx.insert(schema.artifacts).values({
        id: artifactId,
        projectId: ctx.projectId,
        kind: resolvedKind,
        versionNo: nextVersionNo,
        parentArtifactId: resolvedParentId,
        customPrompt: input.prompt ?? null,
        title: draftTitle,
        subtitle,
        generatedAtVersion: hydrated.schemaVersion,
        groundedNodeCount: validation.groundedNodeCount,
        groundedEdgeCount: validation.groundedEdgeCount,
        sectionsJson: validation.sections,
        evidenceGapsJson: finalEvidenceGaps,
        markdownContent,
        createdAt: createdAtDate,
      });

      const prevUi = project.uiStateJson ?? {};
      const noticeSummary = sanitizeResearcherSurfaceText(
        isInlineSectionRewrite
          ? `Updated section ${targetSectionIndices.map((i) => i + 1).join(', ')} -> "${draftTitle}" (v${nextVersionNo}).`
          : `Synthesized "${draftTitle}" (v${nextVersionNo}, ${validation.groundedNodeCount} entities, ${validation.groundedEdgeCount} links).`,
      );

      await tx
        .update(schema.projects)
        .set({
          uiStateJson: {
            ...prevUi,
            activeArtifactKind: legacyUiKind,
            ...(resolvedKind === 'custom' && input.prompt
              ? { customSynthesisPrompt: input.prompt }
              : {}),
            notice: noticeSummary,
            seq: (prevUi.seq ?? 1) + 1,
          },
          updatedAt: createdAtDate,
        })
        .where(eq(schema.projects.id, ctx.projectId));
    });

    const strippedCitationCount =
      validation.strippedNodeIds.length + validation.strippedEdgeIds.length;

    await recordSkillRun(ctx.db, {
      skillRunId,
      projectExists,
      projectId: ctx.projectId,
      rawMessageId,
      rawProviderId,
      modelId: usedModelId,
      status: 'succeeded',
      inputSummary: {
        artifactKind: resolvedKind,
        isInlineSectionRewrite,
        parentArtifactId: resolvedParentId,
        targetSectionIndices,
      },
      outputSummary: {
        artifactId,
        versionNo: nextVersionNo,
        mutated: true,
        synthesisOutcome: 'created_or_updated',
        groundedNodeCount: validation.groundedNodeCount,
        groundedEdgeCount: validation.groundedEdgeCount,
        strippedNodeIds: validation.strippedNodeIds,
        strippedEdgeIds: validation.strippedEdgeIds,
      },
      startedAt,
    });

    const workspace = sanitizeWorkspaceSurface(
      await hydrateWorkspaceState(ctx.db, ctx.projectId),
    );
    const hydratedArtifact = sanitizeArtifactSurface(
      workspace.artifactHistory?.find((a) => a.id === artifactId) ??
        workspace.generatedArtifact ??
        assembledArtifact,
    );
    const sanitizedMarkdownContent = sanitizeResearcherSurfaceText(markdownContent);

    const pageSummary = sanitizeResearcherSurfaceText(
      isInlineSectionRewrite
        ? `Rewrote section ${targetSectionIndices.map((i) => i + 1).join(', ')} of "${draftTitle}" (v${nextVersionNo}).`
        : `Generated "${draftTitle}" (v${nextVersionNo}) grounded in ${validation.groundedNodeCount} entities & ${validation.groundedEdgeCount} links.`,
    );

    const actions: AgentActionChip[] = [
      {
        id: `act-syn-contradictions-${nextVersionNo}`,
        label: 'Draft Contradictions Memo',
        actionType: 'generate_artifact',
        payload: 'contradictions',
      },
      {
        id: `act-syn-design-${nextVersionNo}`,
        label: 'Draft Design Brief',
        actionType: 'generate_artifact',
        payload: 'design',
      },
    ];

    return {
      artifact: hydratedArtifact,
      artifactId,
      artifactMarkdown: sanitizedMarkdownContent,
      versionNo: nextVersionNo,
      parentArtifactId: resolvedParentId,
      rewrittenSectionIndices: targetSectionIndices,
      strippedNodeIds: validation.strippedNodeIds,
      strippedEdgeIds: validation.strippedEdgeIds,
      strippedCitationCount,
      mutated: true,
      synthesisOutcome: 'created_or_updated',
      replyText: sanitizeResearcherSurfaceText(replyText.trim()) || pageSummary,
      pageUpdate: {
        stage: ctx.stage === 'synthesis' ? 'synthesis' : 'studio',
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
        artifactKind: rawInput?.artifactKind ?? null,
        prompt: rawInput?.prompt ?? null,
        parentArtifactId: rawInput?.parentArtifactId ?? rawInput?.targetArtifactId ?? null,
      },
      outputSummary: {},
      errorMessage: errMsg,
      startedAt,
      }).catch(() => undefined);
      throw err;
    }
  });
}

export const groundedSynthesizerSkill: SkillModule<
  GroundedSynthesizerInput,
  GroundedSynthesizerOutput
> = {
  name: 'grounded-synthesizer',
  slot: 'deep_reasoning',
  skillMdPath: SKILL_MD_PATH,
  inputSchema: GroundedSynthesizerInputSchema,
  outputSchema: GroundedSynthesizerOutputSchema,
  run: runGroundedSynthesizer,
};

export const skill = groundedSynthesizerSkill;
export default groundedSynthesizerSkill;
