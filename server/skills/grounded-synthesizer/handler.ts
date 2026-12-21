import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import type { AgentActionChip, ArtifactKind as LegacyUiArtifactKind, ArtifactSection, DataSlice, DeliverableKind, EvidenceGapAction, GeneratedArtifact } from '../../../src/domain/data';
import { deriveKnowledgeGraph, type DerivedKnowledgeGraph, type StudioState } from '../../../src/domain/workspace';
import * as schema from '../../db/schema';
import { hydrateWorkspaceState, ProjectNotFoundError } from '../../db/workspaceHydrator';
import { buildDomainProtocolPrompt, buildInvariantContractPrompt } from '../../harness/invDomContracts';
import { retrieveDomainExperiencesForTurn } from '../../harness/experienceStore';
import { inspectSynthesisCandidate, MAX_STAGE_ATTEMPTS, selectBestSafeCandidate, type SynthesisCandidateInput } from '../../harness/referenceFreeGuard';
import { sanitizeArtifactSurface, sanitizeResearcherSurfaceText, sanitizeWorkspaceSurface } from '../../harness/surfaceSanitizer';
import { hasNegatedDirective, isReportExplanationOrReadOnlyInquiry } from '../../orchestrator/stageIntentDetectors';
import { resolveSkillMarkdownPath } from '../../runtimePaths';
import { buildSourceCoverageManifest, orderGraphItemsBalancedAcrossSources, sampleSlicesBalancedAcrossSources } from '../balancedSampler';
import { bumpProjectUiState, capPromptText, normalizeTextKey, recordSkillRun, shortHash } from '../shared';
import { loadSkillMarkdown, ModelNotConfiguredError, type SkillExecutionContext, type SkillModule } from '../types';
import { renderArtifactMarkdown, validateAndStripCitations } from './citationValidator';
import {
  DeliverableSynthesisLlmSchema, GroundedSynthesizerInputSchema, GroundedSynthesizerOutputSchema, SectionRewriteLlmSchema,
  type GroundedSynthesizerInput, type GroundedSynthesizerOutput, type LlmEvidenceGap,
} from './schema';

export { renderArtifactMarkdown, validateAndStripCitations };
export const SKILL_MD_PATH = resolveSkillMarkdownPath('grounded-synthesizer', import.meta.url);

const MAX_SYNTH_NODES = 60;
const MAX_SYNTH_OBSERVED_EDGES = 60;
const MAX_SYNTH_TENSION_EDGES = 24;
const MAX_SYNTH_HYPOTHESIS_EDGES = 24;
const MAX_SYNTH_SLICES = 24;
const MAX_SYNTH_CONTEXT_CHARS = 33_500;

let skillRunSeq = 0;
let lastArtifactEpochMs = 0;
const projectSynthesisLocks = new Map<string, Promise<unknown>>();

const CJK_ORDINALS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const ENG_ORDINALS: Record<string, number> = { first: 0, second: 1, third: 2, fourth: 3, fifth: 4 };
const KIND_KEYWORDS: ReadonlyArray<readonly [Exclude<DeliverableKind, 'custom'>, RegExp]> = [
  ['contradictions', /(contradict|tension|conflict|discrepanc|矛盾|冲突|张力)/],
  ['timeline', /(timeline|chronolog|sequence|temporal|时间线|时序|演进)/],
  ['design', /(design|brief|intervention|action plan|proposal|方案|干预|设计简报)/],
  ['framework', /(framework|synthesis|overview|analytical|框架|综述|分析模型)/],
];

type SourceRow = typeof schema.sources.$inferSelect;
type ArtifactRow = typeof schema.artifacts.$inferSelect;
interface SynthRenderTier {
  maxSliceIds: number; maxNodeSources: number; nodeNameChars: number; evidenceNoteChars: number;
  auditReasonChars: number; sliceHeadlineChars: number; sliceSummaryChars: number; srcTitleChars: number;
  locatorChars: number; clusterItems: number; nodeCount: number; obsCount: number; tenCount: number; hypCount: number; sliceCount: number;
}
const SYNTH_TIER_PRESETS: ReadonlyArray<Omit<SynthRenderTier, 'nodeCount' | 'obsCount' | 'tenCount' | 'hypCount' | 'sliceCount'>> = [
  {
    maxSliceIds: 3, maxNodeSources: 3, nodeNameChars: 64, evidenceNoteChars: 110, auditReasonChars: 70,
    sliceHeadlineChars: 100, sliceSummaryChars: 140, srcTitleChars: 48, locatorChars: 32, clusterItems: 6,
  },
  {
    maxSliceIds: 1, maxNodeSources: 1, nodeNameChars: 48, evidenceNoteChars: 85, auditReasonChars: 50,
    sliceHeadlineChars: 85, sliceSummaryChars: 110, srcTitleChars: 36, locatorChars: 24, clusterItems: 4,
  },
  {
    maxSliceIds: 0, maxNodeSources: 1, nodeNameChars: 36, evidenceNoteChars: 48, auditReasonChars: 28,
    sliceHeadlineChars: 60, sliceSummaryChars: 76, srcTitleChars: 28, locatorChars: 18, clusterItems: 3,
  },
];

async function withProjectSynthesisLock<T>(projectId: string, task: () => Promise<T>): Promise<T> {
  const prev = projectSynthesisLocks.get(projectId) ?? Promise.resolve();
  let release!: () => void;
  const chained = prev.catch(() => undefined).then(() => new Promise<void>((r) => { release = r; }));
  projectSynthesisLocks.set(projectId, chained);
  await prev.catch(() => undefined);
  try { return await task(); } finally {
    release();
    if (projectSynthesisLocks.get(projectId) === chained) projectSynthesisLocks.delete(projectId);
  }
}

const normalizeHeadingKey = (raw: string) => normalizeTextKey(raw.toLowerCase().replace(/^\d+\s*[·.)\-:]\s*/, ''));
const sanitizeSection = (sec: ArtifactSection): ArtifactSection => ({
  ...sec, heading: sanitizeResearcherSurfaceText(sec.heading), takeaway: sanitizeResearcherSurfaceText(sec.takeaway), body: sanitizeResearcherSurfaceText(sec.body),
});
const sameStringList = (a: ReadonlyArray<string> = [], b: ReadonlyArray<string> = []) => a.length === b.length && a.every((v, i) => v === b[i]);

function parseCjkNumber(token: string): number | null {
  const t = token.trim();
  if (/^\d+$/.test(t)) return Number.parseInt(t, 10);
  if (CJK_ORDINALS[t] !== undefined) return CJK_ORDINALS[t]!;
  return t.length === 2 && t.startsWith('十') && CJK_ORDINALS[t[1]!] !== undefined ? 10 + CJK_ORDINALS[t[1]!]! : null;
}

export function inferDeliverableKindFromPrompt(prompt: string | null | undefined): DeliverableKind {
  const text = (prompt || '').toLowerCase();
  return !text ? 'framework' : KIND_KEYWORDS.find(([, re]) => re.test(text))?.[0] ?? 'custom';
}

function detectExplicitDeliverableKindInPrompt(prompt: string | null | undefined): Exclude<DeliverableKind, 'custom'> | null {
  const text = (prompt || '').trim().toLowerCase();
  if (!text) return null;
  const hasDraft = /\b(draft|generate|create|synthesize|produce|build)\b|(起草|生成|撰写|产出|新建)/.test(text);
  if (/(?:\b(?:contradictions?\s+(?:report|brief|matrix|audit|deliverable|memo)|tensions?\s+(?:report|brief|matrix))\b|矛盾报告|冲突报告|张力报告|矛盾简报)/.test(text) || (hasDraft && /(?:\b(?:contradictions?|discrepancies)\b|矛盾|冲突)/.test(text))) return 'contradictions';
  if (/(?:\b(?:timeline|chronolog(?:y|ical))\b|时间线|时序简报|时序报告)/.test(text)) return 'timeline';
  if (/(?:\b(?:design\s+brief|design\s+deliverable|design\s+proposal|intervention\s+(?:brief|plan)|action\s+plan)\b|设计简报|干预方案|干预简报|行动方案)/.test(text) || (hasDraft && /(?:\b(?:design|brief|intervention|proposal)\b|方案|简报)/.test(text))) return 'design';
  if (/(?:\b(?:analytical\s+framework|research\s+framework|framework)\b|分析框架|研究框架|理论框架)/.test(text)) return 'framework';
  return null;
}

/** Resolves explicit or natural-language section rewrite targets (0-based indices). */
export function resolveTargetSectionIndices(params: {
  targetSectionIndex?: number | null; sectionId?: string | null; targetSectionHeading?: string | null;
  prompt?: string | null; parentSections: ReadonlyArray<ArtifactSection>;
}): number[] {
  const count = params.parentSections.length;
  if (!count) return [];
  const inRange = (idx: number) => Number.isInteger(idx) && idx >= 0 && idx < count;
  if (typeof params.targetSectionIndex === 'number' && inRange(params.targetSectionIndex)) return [params.targetSectionIndex];
  if (params.sectionId?.trim()) {
    const raw = params.sectionId.trim();
    if (/^\d+$/.test(raw) && inRange(Number.parseInt(raw, 10))) return [Number.parseInt(raw, 10)];
    const secOne = raw.match(/^(?:section|sec|part)[-_]?(\d+)$/i);
    if (secOne && inRange(Number.parseInt(secOne[1]!, 10) - 1)) return [Number.parseInt(secOne[1]!, 10) - 1];
    const byExact = params.parentSections.findIndex((s) => s.heading.trim().toLowerCase() === raw.toLowerCase());
    if (byExact >= 0) return [byExact];
  }
  if (params.targetSectionHeading?.trim()) {
    const needle = params.targetSectionHeading.trim().toLowerCase();
    const byHeading = params.parentSections.findIndex((s) => s.heading.toLowerCase().includes(needle));
    if (byHeading >= 0) return [byHeading];
  }
  const prompt = (params.prompt ?? '').trim();
  if (!prompt || hasNegatedDirective(prompt) || isReportExplanationOrReadOnlyInquiry(prompt)) return [];
  const cjk = prompt.match(/第\s*([1-9]\d*|[一二两三四五六七八九十]+)\s*(?:节|部分|章|段|条)/);
  if (cjk) {
    const ord = parseCjkNumber(cjk[1]!);
    if (ord !== null && inRange(ord - 1)) return [ord - 1];
  }
  if (/\b(rewrite|revise|refine|update|edit|expand|tighten|reframe|focus|change|make)\b|(改|重写|修改|调整|扩写|聚焦|优化)/i.test(prompt)) {
    const eng = prompt.match(/\b(?:section|part)\s*(?:#?\s*([1-9]\d*)|([a-zA-Z])\b)/i);
    if (eng) {
      const idx = eng[1] ? Number.parseInt(eng[1], 10) - 1 : eng[2]!.toUpperCase().charCodeAt(0) - 65;
      if (inRange(idx)) return [idx];
    }
    const word = prompt.match(/\b(first|second|third|fourth|fifth)\s+(?:section|part)\b/i);
    if (word) {
      const idx = ENG_ORDINALS[word[1]!.toLowerCase()];
      if (idx !== undefined && inRange(idx)) return [idx];
    }
    const lp = prompt.toLowerCase();
    const bySub = params.parentSections.findIndex((s) => {
      const clean = s.heading.replace(/^[A-Z0-9]+\s*[·.:-]\s*/i, '').trim().toLowerCase();
      return clean.length >= 4 && lp.includes(clean);
    });
    if (bySub >= 0) return [bySub];
  }
  return [];
}

function ensureEpistemicProseFraming(section: ArtifactSection, edgeNatureById: ReadonlyMap<string, 'observed' | 'tension' | 'hypothesis'>): ArtifactSection {
  const citesTension = section.citedEdgeIds.some((id) => edgeNatureById.get(id) === 'tension');
  const citesHyp = section.citedEdgeIds.some((id) => edgeNatureById.get(id) === 'hypothesis');
  if (!citesTension && !citesHyp) return section;
  const lower = section.body.toLowerCase();
  let body = section.body.trim();
  if (citesTension && !/(tension|contradict|discrepanc|conflict|mismatch|contested|冲突|矛盾|张力|不一致)/.test(lower)) {
    body += ' Note: Cross-source discrepancy links cited here represent contested empirical tensions requiring reconciliation.';
  }
  if (citesHyp && !/(hypothes|provisional|unconfirmed|inferred|plausible|lead|pending|假设|推论|待验证|机制猜想)/.test(lower)) {
    body += ' Note: Causal mechanism links cited here remain provisional working hypotheses pending direct field verification.';
  }
  return { ...section, body };
}

function buildBoundedSubgraphContext(p: {
  projectTitle: string | undefined; schemaVersion: number; activeLens: string; activeGraph: DerivedKnowledgeGraph;
  activeSources: SourceRow[]; stagedPresetSources: SourceRow[]; focusedSlices: DataSlice[];
  sampledFocusedSlices: DataSlice[]; sourceCoverageManifest: string;
}): string {
  const { activeGraph, activeSources, focusedSlices, sampledFocusedSlices, stagedPresetSources } = p;
  const srcMap = new Map(activeSources.map((s) => [s.id, s]));
  const obsAll = activeGraph.edges.filter((e) => (e.edgeNature ?? 'observed') === 'observed');
  const tenAll = activeGraph.edges.filter((e) => e.edgeNature === 'tension');
  const hypAll = activeGraph.edges.filter((e) => e.edgeNature === 'hypothesis');
  const bNodes = orderGraphItemsBalancedAcrossSources(activeGraph.nodes, activeSources, MAX_SYNTH_NODES);
  const bObs = orderGraphItemsBalancedAcrossSources(obsAll, activeSources, MAX_SYNTH_OBSERVED_EDGES);
  const bTen = orderGraphItemsBalancedAcrossSources(tenAll, activeSources, MAX_SYNTH_TENSION_EDGES);
  const bHyp = orderGraphItemsBalancedAcrossSources(hypAll, activeSources, MAX_SYNTH_HYPOTHESIS_EDGES);

  const edgeBlock = (label: string, subset: typeof obsAll, total: number, tier: SynthRenderTier, audit: boolean) => [
    `${label} (source-interleaved; count=${subset.length}${subset.length < total ? ` of ${total}` : ''}):`,
    ...(subset.length
      ? subset.map((e) => {
        const sIds = tier.maxSliceIds > 0 ? ` · slices=[${e.sliceIds.slice(0, tier.maxSliceIds).join(', ')}]` : '';
        const auditTxt = audit && e.judgmentReason ? ` | Audit: ${capPromptText(e.judgmentReason, tier.auditReasonChars)}` : '';
        return `- [${e.id}] ${e.fromNodeId} -[${e.relationName}]-> ${e.toNodeId}${sIds} · ${capPromptText(e.evidenceNote, tier.evidenceNoteChars)}${auditTxt}`;
      })
      : ['- (none)']),
    '',
  ];
  const render = (tier: SynthRenderTier): string => {
    const nodes = bNodes.slice(0, tier.nodeCount), obs = bObs.slice(0, tier.obsCount), ten = bTen.slice(0, tier.tenCount), hyp = bHyp.slice(0, tier.hypCount);
    const slices = sampledFocusedSlices.slice(0, tier.sliceCount);
    const pool = [...obs, ...ten, ...hyp];
    const clusters = activeSources.map((src) => {
      const nIds = nodes.filter((n) => n.sourceIds.includes(src.id)).slice(0, tier.clusterItems).map((n) => n.id);
      const bounded = pool.filter((e) => e.sourceIds.includes(src.id)).slice(0, tier.clusterItems).map((e) => e.id);
      const eIds = bounded.length ? bounded : activeGraph.edges.filter((e) => e.sourceIds.includes(src.id)).slice(0, tier.clusterItems).map((e) => e.id);
      return `- Cluster [${src.id}] "${src.title}": nodes=[${nIds.join(', ')}] · edges=[${eIds.join(', ')}]`;
    });
    return [
      `Project: ${p.projectTitle} (Schema v${p.schemaVersion}, Lens=${p.activeLens})`, '',
      `ACTIVE SUBGRAPH ENTITIES (ONLY cite IDs from this list; source-interleaved across ${activeSources.length} source(s); count=${nodes.length}${nodes.length < activeGraph.nodes.length ? ` of ${activeGraph.nodes.length}` : ''}):`,
      ...(nodes.length
        ? nodes.map((n) => {
          const sIds = tier.maxSliceIds > 0 ? ` · slices=[${n.sliceIds.slice(0, tier.maxSliceIds).join(', ')}]` : '';
          return `- [${n.id}] "${capPromptText(n.name, tier.nodeNameChars)}" (${n.entityTypeName}) · src=[${n.sourceIds.slice(0, tier.maxNodeSources).join(',')}]${sIds}`;
        })
        : ['- (none)']), '',
      ...edgeBlock('[SOLID OBSERVED FACTS] (edgeNature="observed"', obs, obsAll.length, tier, false),
      ...edgeBlock('[DASHED TENSIONS — MUST frame as cross-source discrepancies/contradictions] (edgeNature="tension"', ten, tenAll.length, tier, true),
      ...edgeBlock('[DASHED HYPOTHESES — MUST frame as provisional causal hypotheses/unconfirmed leads] (edgeNature="hypothesis"', hyp, hypAll.length, tier, true),
      `Active Sources Coverage Manifest (${activeSources.length} active source(s), ${focusedSlices.length} total focused slice(s)):`,
      p.sourceCoverageManifest || '- (none)', '',
      'KG Coverage by Source Cluster (ensure cross-source synthesis cites across all active sources):',
      ...(clusters.length ? clusters : ['- (none)']), '',
      `Focused Empirical Slices (stratified sample ${slices.length} of ${focusedSlices.length} across all active sources):`,
      ...slices.map((sl) => {
        const srcLbl = capPromptText(srcMap.get(sl.sourceId)?.title ?? sl.sourceId, tier.srcTitleChars);
        return `- [${sl.id}] (${srcLbl} · ${capPromptText(sl.locator, tier.locatorChars)}): ${capPromptText(sl.headline, tier.sliceHeadlineChars)} — ${capPromptText(sl.summary, tier.sliceSummaryChars)}`;
      }), '',
      `Available Staged Presets (${stagedPresetSources.length}):`,
      ...(stagedPresetSources.length ? stagedPresetSources.map((s) => `- "${s.presetId ?? s.id}": ${s.title}`) : ['- (NONE — do not use ingest_preset; use open_add_source or review_lead)']),
    ].join('\n');
  };

  const full = { nodeCount: bNodes.length, obsCount: bObs.length, tenCount: bTen.length, hypCount: bHyp.length, sliceCount: sampledFocusedSlices.length };
  let block = render({ ...SYNTH_TIER_PRESETS[0]!, ...full });
  for (let i = 1; i < SYNTH_TIER_PRESETS.length && block.length > MAX_SYNTH_CONTEXT_CHARS; i++) block = render({ ...SYNTH_TIER_PRESETS[i]!, ...full });
  if (block.length > MAX_SYNTH_CONTEXT_CHARS) {
    const floor = (len: number) => (len === 0 ? 0 : Math.min(len, Math.max(1, activeSources.length)));
    let tier: SynthRenderTier = { ...SYNTH_TIER_PRESETS[SYNTH_TIER_PRESETS.length - 1]!, ...full };
    for (let pass = 0; pass < 4 && block.length > MAX_SYNTH_CONTEXT_CHARS; pass++) {
      tier = {
        ...tier,
        nodeCount: Math.max(floor(bNodes.length), Math.floor(tier.nodeCount * 0.8)), obsCount: Math.max(floor(bObs.length), Math.floor(tier.obsCount * 0.8)),
        tenCount: Math.max(floor(bTen.length), Math.floor(tier.tenCount * 0.8)), hypCount: Math.max(floor(bHyp.length), Math.floor(tier.hypCount * 0.8)),
        sliceCount: Math.max(floor(sampledFocusedSlices.length), Math.floor(tier.sliceCount * 0.8)),
      };
      block = render(tier);
    }
  }
  return block;
}

function sanitizeEvidenceGaps(p: {
  rawCandidateGaps: LlmEvidenceGap[] | null; parentGaps: EvidenceGapAction[] | null | undefined;
  activeGraph: DerivedKnowledgeGraph; availablePresetIds: ReadonlySet<string>; projHash: string;
}): EvidenceGapAction[] {
  if (p.rawCandidateGaps === null && p.parentGaps) {
    return p.parentGaps.map((g) => ({ ...g, label: sanitizeResearcherSurfaceText(g.label), detail: sanitizeResearcherSurfaceText(g.detail) }));
  }
  const firstLead = p.activeGraph.edges.find((e) => e.edgeNature === 'tension' || e.edgeNature === 'hypothesis')?.id;
  const validItemIds = new Set([...p.activeGraph.edges.map((e) => e.id), ...p.activeGraph.nodes.map((n) => n.id)]);
  return (p.rawCandidateGaps ?? []).map((g, i) => {
    let actionType = g.actionType;
    let payload = (g.payload ?? '').trim();
    if (actionType === 'ingest_preset' && (!payload || !p.availablePresetIds.has(payload))) {
      actionType = 'open_add_source';
      payload = 'modal';
    } else if (actionType === 'review_lead' && (!payload || !validItemIds.has(payload))) {
      if (firstLead) payload = firstLead;
      else {
        actionType = 'open_add_source';
        payload = 'modal';
      }
    } else if (actionType !== 'ingest_preset' && actionType !== 'review_lead') {
      actionType = 'open_add_source';
      payload = 'modal';
    }
    return {
      id: `art-gap-${p.projHash}-${i + 1}-${shortHash(`${actionType}:${payload}:${g.label}`, 5)}`,
      label: g.label.trim() || `Evidence Gap ${i + 1}`,
      detail: g.detail.trim() || 'Additional field verification needed.',
      actionType, payload,
    };
  });
}

function buildRetainedBaseArtifact(baseline: ArtifactRow | null, workspace: StudioState, kind: DeliverableKind, fallbackTitle: string, schemaVersion: number): GeneratedArtifact {
  if (!baseline) {
    return sanitizeArtifactSurface({
      id: '', kind, versionNo: 0, parentArtifactId: null, title: fallbackTitle, subtitle: 'No grounded deliverable saved yet',
      generatedAtVersion: schemaVersion, groundedNodeCount: 0, groundedEdgeCount: 0, sections: [], evidenceGaps: [], markdownContent: '', createdAt: new Date().toISOString(),
    });
  }
  return sanitizeArtifactSurface(
    workspace.artifactHistory?.find((a) => a.id === baseline.id) ?? workspace.generatedArtifact ?? {
      id: baseline.id, kind: baseline.kind as DeliverableKind, versionNo: baseline.versionNo, parentArtifactId: baseline.parentArtifactId,
      title: baseline.title, subtitle: baseline.subtitle, generatedAtVersion: baseline.generatedAtVersion,
      groundedNodeCount: baseline.groundedNodeCount, groundedEdgeCount: baseline.groundedEdgeCount,
      sections: baseline.sectionsJson ?? [], evidenceGaps: baseline.evidenceGapsJson ?? [], markdownContent: baseline.markdownContent,
      createdAt: baseline.createdAt instanceof Date ? baseline.createdAt.toISOString() : new Date().toISOString(),
    },
  );
}

function resolveParentArtifact(input: GroundedSynthesizerInput, rows: ArtifactRow[]): ArtifactRow | null {
  const requestedId = input.targetArtifactId?.trim() || input.parentArtifactId?.trim() || null;
  if (requestedId) return rows.find((a) => a.id === requestedId) ?? null;
  if (!rows.length) return null;
  // Never fall back across different ArtifactKinds when artifactKind or prompt explicitly names a kind
  const explicitKind = input.artifactKind ?? detectExplicitDeliverableKindInPrompt(input.prompt);
  const candidate = explicitKind ? rows.find((a) => a.kind === explicitKind) ?? null : rows[0] ?? null;
  if (!candidate) return null;
  return resolveTargetSectionIndices({
    targetSectionIndex: input.targetSectionIndex, sectionId: input.sectionId, targetSectionHeading: input.targetSectionHeading, prompt: input.prompt,
    parentSections: candidate.sectionsJson ?? [],
  }).length ? candidate : null;
}

export async function runGroundedSynthesizer(rawInput: GroundedSynthesizerInput, ctx: SkillExecutionContext): Promise<GroundedSynthesizerOutput> {
  return withProjectSynthesisLock(ctx.projectId, async () => {
    const startedAt = new Date();
    const projHash = shortHash(ctx.projectId, 6);
    const skillRunId = `sr-syn-${projHash}-${Date.now()}-${++skillRunSeq}`;
    const input = GroundedSynthesizerInputSchema.parse(rawInput);
    const rawMessageId = input.messageId ?? null;
    const outputStage = ctx.stage === 'synthesis' ? 'synthesis' : 'studio';
    let projectExists = false;
    let rawProviderId: string | null = null;
    let usedModelId: string | null = null;

    const recordRun = (params: { status: 'succeeded' | 'failed'; inputSummary: Record<string, unknown>; outputSummary: Record<string, unknown>; errorMessage?: string | null }) =>
      recordSkillRun(ctx.db, {
        id: skillRunId, projectExists, projectId: ctx.projectId, skillName: 'grounded-synthesizer',
        slot: 'deep_reasoning', stage: 'studio', rawMessageId, rawProviderId, modelId: usedModelId,
        startedAt, ...params,
      });

    try {
      ctx.emitStep?.('Projecting active Knowledge Graph & checking artifact lineage…');
      const project = (await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, ctx.projectId)).limit(1))[0];
      if (!project) throw new ProjectNotFoundError(ctx.projectId);
      projectExists = true;
      if (!(await ctx.modelRouter.isSlotConfigured('deep_reasoning'))) throw new ModelNotConfiguredError('deep_reasoning');

      const hydrated = await hydrateWorkspaceState(ctx.db, ctx.projectId);
      const activeGraph = deriveKnowledgeGraph(hydrated, hydrated.includeSuggestedInGraph ?? true);
      const [allSources, projectAnchors, rawNodes, rawTriples, existingArtifactRows] = await Promise.all([
        ctx.db.select().from(schema.sources)
          .where(and(eq(schema.sources.projectId, ctx.projectId), isNull(schema.sources.deletedAt)))
          .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
        ctx.db.select({ id: schema.sourceAnchors.id, anchorKind: schema.sourceAnchors.anchorKind, structuredPayloadJson: schema.sourceAnchors.structuredPayloadJson })
          .from(schema.sourceAnchors)
          .innerJoin(schema.sources, eq(schema.sourceAnchors.sourceId, schema.sources.id))
          .where(and(eq(schema.sourceAnchors.projectId, ctx.projectId), isNull(schema.sources.deletedAt))),
        ctx.db.select({ id: schema.canonicalNodes.id, mergedIntoId: schema.canonicalNodes.mergedIntoId }).from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, ctx.projectId)),
        ctx.db.select({ id: schema.relationTriples.id, active: schema.relationTriples.active }).from(schema.relationTriples).where(eq(schema.relationTriples.projectId, ctx.projectId)),
        ctx.db.select().from(schema.artifacts).where(eq(schema.artifacts.projectId, ctx.projectId)).orderBy(desc(schema.artifacts.createdAt), desc(schema.artifacts.versionNo)),
      ]);

      const extraExcludedNodeIds = new Set(rawNodes.filter((n) => n.mergedIntoId !== null).map((n) => n.id));
      const extraExcludedEdgeIds = new Set(rawTriples.filter((t) => !t.active).map((t) => t.id));
      const activeSources = allSources.filter((s) => !s.isStagedPreset && s.included);
      const activeSourceMap = new Map(activeSources.map((s) => [s.id, s]));
      const anchorsById = new Map(projectAnchors.map((a) => [a.id, a]));
      const stagedPresetSources = allSources.filter((s) => s.isStagedPreset);
      const availablePresetIds = new Set(stagedPresetSources.map((s) => (s.presetId || s.id).trim()).filter(Boolean));

      const parentRow = resolveParentArtifact(input, existingArtifactRows);
      const targetSectionIndices = parentRow
        ? resolveTargetSectionIndices({ targetSectionIndex: input.targetSectionIndex, sectionId: input.sectionId, targetSectionHeading: input.targetSectionHeading, prompt: input.prompt, parentSections: parentRow.sectionsJson ?? [] })
        : [];
      const isInlineSectionRewrite = Boolean(parentRow && targetSectionIndices.length > 0);
      const resolvedKind: DeliverableKind = isInlineSectionRewrite ? input.artifactKind ?? parentRow!.kind : input.artifactKind ?? inferDeliverableKindFromPrompt(input.prompt);

      const edgeNatureById = new Map(activeGraph.edges.map((e) => [e.id, e.edgeNature ?? 'observed']));
      const focusedSlices = hydrated.slices.filter((sl) => sl.focused && (!activeSourceMap.size || activeSourceMap.has(sl.sourceId)));
      const sampledFocusedSlices = sampleSlicesBalancedAcrossSources({ slices: focusedSlices, sources: activeSources, maxSlices: MAX_SYNTH_SLICES, anchorsById });
      const sourceCoverageManifest = buildSourceCoverageManifest(activeSources, focusedSlices, { anchorsById });
      const subgraphContextBlock = buildBoundedSubgraphContext({
        projectTitle: hydrated.projectTitle ?? hydrated.caseDossierTitle, schemaVersion: hydrated.schemaVersion,
        activeLens: hydrated.activeLensId ?? hydrated.activeLens, activeGraph, activeSources, stagedPresetSources,
        focusedSlices, sampledFocusedSlices, sourceCoverageManifest,
      });

      const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);
      const experienceCtx = retrieveDomainExperiencesForTurn({ prompt: input.prompt ?? '', stage: ctx.stage ?? 'synthesis', skillName: 'grounded-synthesizer', workspace: hydrated });
      const invContractBlock = buildInvariantContractPrompt({ stage: ctx.stage ?? 'synthesis', maxStageAttempts: MAX_STAGE_ATTEMPTS });
      const domProtocolBlock = buildDomainProtocolPrompt({ stage: ctx.stage ?? 'synthesis', taskKind: 'synthesis', hypothesisPriorsBlock: experienceCtx.injectedPromptBlock || null });
      const focusedSliceIds = new Set(focusedSlices.map((sl) => sl.id.trim()).filter(Boolean));
      const allWorkspaceSliceIds = new Set(hydrated.slices.map((sl) => sl.id.trim()).filter(Boolean));
      const effectiveValidSlices = isInlineSectionRewrite ? allWorkspaceSliceIds : focusedSliceIds;

      const baselineArtifactRow = parentRow ?? existingArtifactRows.find((a) => a.kind === resolvedKind) ?? null;
      const baseCandidate: SynthesisCandidateInput | null = baselineArtifactRow
        ? {
          id: baselineArtifactRow.id, title: baselineArtifactRow.title, subtitle: baselineArtifactRow.subtitle,
          sections: (baselineArtifactRow.sectionsJson ?? []).map(({ heading, takeaway, body, citedNodeIds, citedEdgeIds }) => (
            { heading, takeaway, body, citedNodeIds, citedEdgeIds }
          )),
        }
        : null;

      interface AttemptRecord {
        candidate: SynthesisCandidateInput; draftTitle: string; validation: ReturnType<typeof validateAndStripCitations>;
        evidenceGaps: LlmEvidenceGap[] | null; replyText: string; providerId: string | null; modelId: string | null;
      }
      const attempts: AttemptRecord[] = [];
      let repairDirective = '';

      for (let attemptNo = 1; attemptNo <= MAX_STAGE_ATTEMPTS; attemptNo += 1) {
        let attemptTitle = '', attemptReply = '', attemptSections: ArtifactSection[] = [];
        let attemptGaps: LlmEvidenceGap[] | null = null;
        let attemptProviderId: string | null = rawProviderId;
        let attemptModelId: string | null = usedModelId;
        let rawSafe = true;
        const failures: string[] = [];

        if (isInlineSectionRewrite && parentRow) {
          ctx.emitStep?.(attemptNo === 1 ? `Rewriting section ${targetSectionIndices.map((i) => i + 1).join(', ')} of "${parentRow.title}"…` : `Retrying section rewrite (${attemptNo}/${MAX_STAGE_ATTEMPTS}) to satisfy grounding checks…`);
          const parentSections = parentRow.sectionsJson ?? [];
          const rewritePrompt = [
            subgraphContextBlock, '', invContractBlock, '', domProtocolBlock, '',
            `PARENT DELIVERABLE [${parentRow.id}] (kind=${parentRow.kind}, v${parentRow.versionNo}): "${parentRow.title}"`,
            `Existing Sections (${parentSections.length}):`,
            ...parentSections.map((sec, idx) => `[Section index=${idx}] Heading: "${sec.heading}"\n  Takeaway: ${sec.takeaway}\n  Body: ${sec.body}\n  citedNodeIds=${JSON.stringify(sec.citedNodeIds)}, citedEdgeIds=${JSON.stringify(sec.citedEdgeIds)}`), '',
            `TARGET SECTION INDEX(ES) TO REWRITE (0-based): [${targetSectionIndices.join(', ')}]`,
            `Researcher Refinement Request: ${input.prompt ?? 'Refine the targeted section with deeper grounding.'}`,
            repairDirective ? `\nIntegrity Repair Note: ${repairDirective}` : null, '',
            'Rewrite ONLY the targeted section index(es). Untouched sections will be preserved verbatim.',
          ].filter((l): l is string => l !== null).join('\n');

          const llm = await ctx.modelRouter.generateStructured({
            slot: 'deep_reasoning', schemaName: 'artifact_section_rewrite', outputSchema: SectionRewriteLlmSchema, systemInstruction: skillDoc.body, userPrompt: rewritePrompt,
          });
          attemptProviderId = llm.providerId;
          attemptModelId = llm.modelId;
          attemptTitle = llm.data.updatedTitle?.trim() || parentRow.title;
          attemptGaps = llm.data.evidenceGaps;
          attemptReply = llm.data.replyText;

          const rawMap = new Map<number, ArtifactSection>();
          for (const item of llm.data.rewrittenSections) {
            if (!targetSectionIndices.includes(item.sectionIndex)) {
              rawSafe = false;
              failures.push(`Section rewrite targeted wrong sectionIndex=${item.sectionIndex} (expected ${targetSectionIndices.join(',')}).`);
              continue;
            }
            const base = parentSections[item.sectionIndex];
            const itemNorm = normalizeHeadingKey(item.heading);
            if (itemNorm && base && itemNorm !== normalizeHeadingKey(base.heading)) {
              const other = parentSections.findIndex((s, i) => i !== item.sectionIndex && normalizeHeadingKey(s.heading) === itemNorm);
              if (other >= 0) {
                rawSafe = false;
                failures.push(`Section rewrite returned heading matching non-target sectionIndex=${other} while targeting sectionIndex=${item.sectionIndex}.`);
                continue;
              }
            }
            rawMap.set(item.sectionIndex, { heading: item.heading.trim() || base!.heading, takeaway: item.takeaway.trim(), body: item.body.trim(), citedNodeIds: item.citedNodeIds, citedEdgeIds: item.citedEdgeIds });
          }
          if (!rawMap.size || targetSectionIndices.some((i) => !rawMap.has(i))) {
            rawSafe = false;
            failures.push('Section rewrite returned empty or omitted the requested target section.');
          }
          const rawTargets = targetSectionIndices.map((i) => rawMap.get(i)).filter((s): s is ArtifactSection => Boolean(s));
          if (rawTargets.length) {
            const chk = inspectSynthesisCandidate(
              { id: `raw-rewrite-${attemptNo}`, title: attemptTitle, sections: rawTargets, evidenceGaps: attemptGaps, replyText: attemptReply },
              { validSliceIds: allWorkspaceSliceIds, orderedSlices: hydrated.slices },
            );
            if (chk.verdict !== 'SAFE') {
              rawSafe = false;
              failures.push(...chk.details);
            }
          }
          if (rawSafe) {
            const changed = attemptTitle !== parentRow.title || targetSectionIndices.some((i) => {
              const prev = parentSections[i];
              const next = rawMap.get(i);
              return next && next.body.trim() && (
                !prev || prev.heading.trim() !== next.heading.trim()
                || prev.takeaway.trim() !== next.takeaway.trim()
                || prev.body.trim() !== next.body.trim()
                || !sameStringList(prev.citedNodeIds, next.citedNodeIds)
                || !sameStringList(prev.citedEdgeIds, next.citedEdgeIds)
              );
            });
            if (!changed) {
              rawSafe = false;
              failures.push('Section rewrite produced no substantive changes compared to the existing section.');
            } else {
              attemptSections = parentSections.map((orig, i) => (
                rawMap.get(i)
                  ? ensureEpistemicProseFraming(rawMap.get(i)!, edgeNatureById)
                  : { heading: orig.heading, takeaway: orig.takeaway, body: orig.body, citedEdgeIds: [...orig.citedEdgeIds], citedNodeIds: [...orig.citedNodeIds] }
              ));
            }
          }
        } else {
          ctx.emitStep?.(
            attemptNo === 1
              ? `Synthesizing grounded "${resolvedKind}" deliverable…`
              : `Retrying grounded "${resolvedKind}" draft (${attemptNo}/${MAX_STAGE_ATTEMPTS}) after integrity checks…`,
          );
          const fullPrompt = [
            subgraphContextBlock, '', invContractBlock, '', domProtocolBlock, '',
            `Requested Deliverable Kind: "${resolvedKind}"`,
            input.prompt ? `Researcher Prompt / Custom Focus: ${input.prompt}` : null,
            parentRow ? `Prior Deliverable Version [${parentRow.id}] (v${parentRow.versionNo}): "${parentRow.title}"` : null,
            repairDirective ? `Integrity Repair Note: ${repairDirective}` : null, '',
            'Draft 3 to 4 structured sections strictly grounded in the active subgraph IDs, citing entities and edges balanced across ALL active source clusters in the manifest '
              + '(never anchoring solely on the earliest source), and explicitly distinguishing solid observed facts from dashed tension contradictions and dashed causal hypotheses.',
          ].filter((l): l is string => l !== null).join('\n');

          const llm = await ctx.modelRouter.generateStructured({
            slot: 'deep_reasoning', schemaName: 'deliverable_synthesis', outputSchema: DeliverableSynthesisLlmSchema, systemInstruction: skillDoc.body, userPrompt: fullPrompt,
          });
          attemptProviderId = llm.providerId;
          attemptModelId = llm.modelId;
          attemptTitle = llm.data.title.trim() || `${hydrated.caseDossierTitle} · ${resolvedKind[0]!.toUpperCase()}${resolvedKind.slice(1)} Synthesis`;
          attemptGaps = llm.data.evidenceGaps;
          attemptReply = llm.data.replyText;
          const rawSections = llm.data.sections.map((s): ArtifactSection => ({ heading: s.heading.trim(), takeaway: s.takeaway.trim(), body: s.body.trim(), citedNodeIds: s.citedNodeIds, citedEdgeIds: s.citedEdgeIds }));
          const chk = inspectSynthesisCandidate(
            { id: `raw-full-${attemptNo}`, title: attemptTitle, sections: rawSections, evidenceGaps: attemptGaps, replyText: attemptReply },
            { validSliceIds: focusedSliceIds, orderedSlices: hydrated.slices },
          );
          if (chk.verdict !== 'SAFE') {
            rawSafe = false;
            failures.push(...chk.details);
          } else {
            attemptSections = rawSections.map((s) => ensureEpistemicProseFraming(s, edgeNatureById));
          }
        }

        const validation = validateAndStripCitations(attemptSections, activeGraph, { extraExcludedNodeIds, extraExcludedEdgeIds });
        const candidate: SynthesisCandidateInput = rawSafe
          ? {
            id: `attempt-${attemptNo}`, title: attemptTitle, attemptNo,
            sections: validation.sections.map(({ heading, takeaway, body, citedNodeIds, citedEdgeIds }) => ({ heading, takeaway, body, citedNodeIds, citedEdgeIds })),
            ...(attemptGaps ? { evidenceGaps: attemptGaps } : {}),
            ...(attemptReply ? { replyText: attemptReply } : {}),
          }
          : { id: `attempt-${attemptNo}`, title: '', sections: [], attemptNo };
        attempts.push({ candidate, draftTitle: attemptTitle, validation, evidenceGaps: attemptGaps, replyText: attemptReply, providerId: attemptProviderId, modelId: attemptModelId });

        const quickCheck = rawSafe ? inspectSynthesisCandidate(candidate, { validSliceIds: effectiveValidSlices, orderedSlices: hydrated.slices }) : null;
        if (rawSafe && quickCheck?.verdict === 'SAFE') {
          const preview = selectBestSafeCandidate({ base: baseCandidate, candidates: [candidate], validSliceIds: effectiveValidSlices, baseValidSliceIds: allWorkspaceSliceIds, orderedSlices: hydrated.slices, allowFocusedRedraft: isInlineSectionRewrite });
          if (preview.decision === 'ACCEPT_CANDIDATE') break;
          repairDirective = 'Preserve multi-section structural completeness and grounded node, edge, and excerpt coverage relative to the existing report version.';
        } else {
          repairDirective = failures.join('; ') || quickCheck?.details.join('; ') || 'Fix empty or ungrounded sections.';
        }
      }

      const selection = selectBestSafeCandidate({
        base: baseCandidate, candidates: attempts.map((a) => a.candidate), validSliceIds: effectiveValidSlices, baseValidSliceIds: allWorkspaceSliceIds,
        orderedSlices: hydrated.slices, allowFocusedRedraft: isInlineSectionRewrite,
      });
      if (selection.decision === 'KEEP_BASE') {
        const last = attempts[attempts.length - 1];
        rawProviderId = last?.providerId ?? rawProviderId;
        usedModelId = last?.modelId ?? usedModelId;
        const synthesisOutcome = baselineArtifactRow ? ('retained_base' as const) : ('no_output' as const);
        await recordRun({
          status: 'succeeded',
          inputSummary: { artifactKind: resolvedKind, isInlineSectionRewrite, parentArtifactId: parentRow?.id ?? baselineArtifactRow?.parentArtifactId ?? null, targetSectionIndices },
          outputSummary: { preservedBaseline: true, mutated: false, synthesisOutcome, artifactId: baselineArtifactRow?.id ?? '', versionNo: baselineArtifactRow?.versionNo ?? 0 },
        });
        const workspace = sanitizeWorkspaceSurface(await hydrateWorkspaceState(ctx.db, ctx.projectId));
        const isZh = /[\u4e00-\u9fff]/.test(input.prompt ?? '');
        const baselineTitle = baselineArtifactRow?.title ?? hydrated.caseDossierTitle ?? hydrated.projectTitle ?? 'FieldNotes Deliverable';
        const retainedArtifact = buildRetainedBaseArtifact(baselineArtifactRow, workspace, resolvedKind, baselineTitle, hydrated.schemaVersion);
        const replyText = sanitizeResearcherSurfaceText(
          baselineArtifactRow
            ? (isZh ? `本次合成草稿未能通过完整性和依据核验，已保留原有版本「${baselineTitle}」（v${baselineArtifactRow.versionNo}）未作覆盖。` : `The generated draft did not pass completeness or grounding verification, so the existing deliverable "${baselineTitle}" (v${baselineArtifactRow.versionNo}) was preserved unchanged.`)
            : (isZh ? '本次合成草稿存在空章节、占位文字或未核实的摘录编号，未写入交付物。请核对资料摘录后重试。' : 'The generated draft contained incomplete sections, placeholder text, or unverified excerpt references, so no incomplete deliverable was saved. Please verify your source excerpts and retry.'),
        );
        const summary = sanitizeResearcherSurfaceText(baselineArtifactRow ? `Retained existing deliverable "${baselineTitle}" (v${baselineArtifactRow.versionNo}).` : 'No incomplete deliverable was saved after verification.');
        return {
          artifact: retainedArtifact, artifactId: baselineArtifactRow?.id ?? '', artifactMarkdown: sanitizeResearcherSurfaceText(retainedArtifact.markdownContent ?? ''),
          versionNo: baselineArtifactRow?.versionNo ?? 0, parentArtifactId: baselineArtifactRow?.parentArtifactId ?? null,
          rewrittenSectionIndices: [], strippedNodeIds: [], strippedEdgeIds: [], strippedCitationCount: 0,
          mutated: false, synthesisOutcome, replyText, pageUpdate: { stage: outputStage, summary }, actions: [], skillRunId, workspace,
        };
      }

      const chosen = attempts.find((a) => a.candidate.id === selection.winnerId) ?? attempts[attempts.length - 1]!;
      rawProviderId = chosen.providerId;
      usedModelId = chosen.modelId;
      const draftTitle = sanitizeResearcherSurfaceText(chosen.draftTitle);
      const replyText = sanitizeResearcherSurfaceText(chosen.replyText);
      const rawCandidateGaps = chosen.evidenceGaps?.map((g) => ({ ...g, label: sanitizeResearcherSurfaceText(g.label), detail: sanitizeResearcherSurfaceText(g.detail) })) ?? null;

      ctx.emitStep?.('Running deterministic citation validator & persisting new artifact version…');
      const validation = { ...chosen.validation, sections: chosen.validation.sections.map(sanitizeSection) };
      const finalEvidenceGaps = sanitizeEvidenceGaps({ rawCandidateGaps, parentGaps: parentRow?.evidenceGapsJson, activeGraph, availablePresetIds, projHash });
      const sameKindRows = existingArtifactRows.filter((a) => a.kind === resolvedKind);
      const resolvedParentId = parentRow?.id ?? sameKindRows[0]?.id ?? null;
      const nextVersionNo = Math.max(sameKindRows.reduce((m, a) => Math.max(m, a.versionNo), 0), parentRow?.versionNo ?? 0) + 1;
      const monotonicMs = Math.max(Date.now(), existingArtifactRows.reduce((m, a) => Math.max(m, a.createdAt instanceof Date ? a.createdAt.getTime() : 0), 0) + 1, lastArtifactEpochMs + 1);
      lastArtifactEpochMs = monotonicMs;
      const createdAtDate = new Date(monotonicMs);
      const artifactId = `ART-${projHash.toUpperCase()}-${resolvedKind.toUpperCase()}-V${nextVersionNo}-${shortHash(String(monotonicMs), 4).toUpperCase()}`;
      const subtitle = `${validation.groundedNodeCount} grounded entities · ${validation.groundedEdgeCount} grounded links · Schema v${hydrated.schemaVersion} · v${nextVersionNo}`;
      const assembled: GeneratedArtifact = {
        id: artifactId, kind: resolvedKind, versionNo: nextVersionNo, parentArtifactId: resolvedParentId,
        ...(input.prompt ? { customPrompt: input.prompt } : {}), title: draftTitle, subtitle,
        generatedAtVersion: hydrated.schemaVersion, groundedNodeCount: validation.groundedNodeCount, groundedEdgeCount: validation.groundedEdgeCount, sections: validation.sections,
        evidenceGaps: finalEvidenceGaps, createdAt: createdAtDate.toISOString(),
      };
      const markdownContent = sanitizeResearcherSurfaceText(renderArtifactMarkdown(assembled, { graph: activeGraph, slices: hydrated.slices, sources: hydrated.sources }));
      assembled.markdownContent = markdownContent;

      const legacyUiKind: LegacyUiArtifactKind = resolvedKind === 'timeline' ? 'custom' : resolvedKind;
      const noticeSummary = sanitizeResearcherSurfaceText(
        isInlineSectionRewrite
          ? `Updated section ${targetSectionIndices.map((i) => i + 1).join(', ')} -> "${draftTitle}" (v${nextVersionNo}).`
          : `Synthesized "${draftTitle}" (v${nextVersionNo}, ${validation.groundedNodeCount} entities, ${validation.groundedEdgeCount} links).`,
      );
      await ctx.db.transaction(async (tx) => {
        await tx.insert(schema.artifacts).values({
          id: artifactId, projectId: ctx.projectId, kind: resolvedKind, versionNo: nextVersionNo, parentArtifactId: resolvedParentId,
          customPrompt: input.prompt ?? null, title: draftTitle, subtitle, generatedAtVersion: hydrated.schemaVersion,
          groundedNodeCount: validation.groundedNodeCount, groundedEdgeCount: validation.groundedEdgeCount,
          sectionsJson: validation.sections, evidenceGapsJson: finalEvidenceGaps, markdownContent, createdAt: createdAtDate,
        });
        await bumpProjectUiState(tx, ctx.projectId, project.uiStateJson, {
          activeArtifactKind: legacyUiKind,
          ...(resolvedKind === 'custom' && input.prompt ? { customSynthesisPrompt: input.prompt } : {}),
          notice: noticeSummary,
        }, createdAtDate);
      });

      await recordRun({
        status: 'succeeded',
        inputSummary: { artifactKind: resolvedKind, isInlineSectionRewrite, parentArtifactId: resolvedParentId, targetSectionIndices },
        outputSummary: {
          artifactId, versionNo: nextVersionNo, mutated: true, synthesisOutcome: 'created_or_updated',
          groundedNodeCount: validation.groundedNodeCount, groundedEdgeCount: validation.groundedEdgeCount,
          strippedNodeIds: validation.strippedNodeIds, strippedEdgeIds: validation.strippedEdgeIds,
        },
      });
      await ctx.projectMirror?.syncArtifactBestEffort(ctx.projectId, artifactId);
      const workspace = sanitizeWorkspaceSurface(await hydrateWorkspaceState(ctx.db, ctx.projectId));
      const hydratedArtifact = sanitizeArtifactSurface(workspace.artifactHistory?.find((a) => a.id === artifactId) ?? workspace.generatedArtifact ?? assembled);
      const pageSummary = sanitizeResearcherSurfaceText(
        isInlineSectionRewrite
          ? `Rewrote section ${targetSectionIndices.map((i) => i + 1).join(', ')} of "${draftTitle}" (v${nextVersionNo}).`
          : `Generated "${draftTitle}" (v${nextVersionNo}) grounded in ${validation.groundedNodeCount} entities & ${validation.groundedEdgeCount} links.`,
      );
      const actions: AgentActionChip[] = [
        { id: `act-syn-contradictions-${nextVersionNo}`, label: 'Draft Contradictions Memo', actionType: 'generate_artifact', payload: 'contradictions' },
        { id: `act-syn-design-${nextVersionNo}`, label: 'Draft Design Brief', actionType: 'generate_artifact', payload: 'design' },
      ];
      return {
        artifact: hydratedArtifact, artifactId, artifactMarkdown: markdownContent, versionNo: nextVersionNo,
        parentArtifactId: resolvedParentId, rewrittenSectionIndices: targetSectionIndices, strippedNodeIds: validation.strippedNodeIds, strippedEdgeIds: validation.strippedEdgeIds,
        strippedCitationCount: validation.strippedNodeIds.length + validation.strippedEdgeIds.length,
        mutated: true, synthesisOutcome: 'created_or_updated', replyText: replyText.trim() || pageSummary,
        pageUpdate: { stage: outputStage, summary: pageSummary }, actions, skillRunId, workspace,
      };
    } catch (err) {
      await recordRun({
        status: 'failed', outputSummary: {}, errorMessage: err instanceof Error ? err.message : String(err),
        inputSummary: { artifactKind: rawInput?.artifactKind ?? null, prompt: rawInput?.prompt ?? null, parentArtifactId: rawInput?.parentArtifactId ?? rawInput?.targetArtifactId ?? null },
      }).catch(() => undefined);
      throw err;
    }
  });
}

export const groundedSynthesizerSkill: SkillModule<GroundedSynthesizerInput, GroundedSynthesizerOutput> = {
  name: 'grounded-synthesizer', slot: 'deep_reasoning', skillMdPath: SKILL_MD_PATH, inputSchema: GroundedSynthesizerInputSchema, outputSchema: GroundedSynthesizerOutputSchema,
  run: runGroundedSynthesizer,
};
export const skill = groundedSynthesizerSkill;
export default groundedSynthesizerSkill;
