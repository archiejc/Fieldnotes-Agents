import { resolveExcerptCitations } from '../../src/domain/reportHelpers';

export const MAX_STAGE_ATTEMPTS = 2;
export const MAX_CANDIDATES_K = 2;

export type SafetyVerdict = 'SAFE' | 'UNSAFE';
export type UnsafeReasonCode = 'EMPTY_DELIVERABLE' | 'EMPTY_SECTION' | 'PLACEHOLDER_CONTENT' | 'DANGLING_EXCERPT_REF' | 'DANGLING_ENDPOINT_REF' | 'EMPTY_EXTRACTION';

export interface CandidateInspectionResult {
  verdict: SafetyVerdict; reasons: UnsafeReasonCode[]; details: string[];
  danglingSliceIds: string[]; emptySectionIndices: number[]; placeholderHits: string[];
}

export interface SynthesisCandidateInput {
  id?: string; title: string; subtitle?: string | null; summary?: string | null; replyText?: string | null;
  sections: ReadonlyArray<{ heading: string; takeaway?: string | null; body: string; citedNodeIds?: ReadonlyArray<string>; citedEdgeIds?: ReadonlyArray<string>; }>;
  evidenceGaps?: ReadonlyArray<unknown> | null; tensions?: ReadonlyArray<unknown> | null; claims?: ReadonlyArray<unknown> | null;
  markdownContent?: string | null; toolCallCount?: number; latencyMs?: number; tokenUsage?: number;
  executionSteps?: ReadonlyArray<string>; attemptNo?: number; rawLogs?: ReadonlyArray<string>;
}

export interface ProjectedSynthesisCandidate {
  id: string; title: string; sectionCount: number; distinctGroundedNodes: number; distinctGroundedEdges: number;
  citedSliceRefCount: number; groundedSliceIds: string[]; uniqueEvidenceCount: number; totalProseChars: number;
  inspection: CandidateInspectionResult;
}

export interface Stage03GraphCandidateInput {
  mode: 'full' | 'incremental'; focusedSliceCount: number;
  mentions: ReadonlyArray<{
    sliceId?: string | null; surfaceName?: string | null; canonicalName?: string | null; aliases?: ReadonlyArray<string> | null;
    description?: string | null; excerpt?: string | null; rationale?: string | null; label?: string | null; evidence?: string | null;
    quote?: string | null; note?: string | null; mentionTempId?: string | null; matchedExistingNodeId?: string | null; [key: string]: unknown;
  }>;
  observedTriples: ReadonlyArray<{
    sliceIds?: ReadonlyArray<string> | null; evidenceNote?: string | null; description?: string | null; label?: string | null;
    evidence?: string | null; quote?: string | null; note?: string | null; fromRef?: string | null; toRef?: string | null;
    fromNodeId?: string | null; toNodeId?: string | null; fromSurface?: string | null; toSurface?: string | null;
    from?: string | null; to?: string | null; [key: string]: unknown;
  }>;
}

const EXACT_STUB_RE =
  /^(?:todo|tbd|fixme|n\/a|na|none|null|placeholder|lorem\s+ipsum|pending|待补充|待填写|占位符|待完善|此处略|\.{3,}|…)$/i;
const INLINE_PLACEHOLDER_RE =
  /\b(?:TODO|TBD|FIXME|Lorem\s+ipsum)\b|\[(?:placeholder|insert\s+[^\]]{1,40}|todo|tbd|待补充|待填写|占位符)\]|\{\{(?:placeholder|todo|tbd)[^}]*\}\}|(?:占位符|此处待补充|内容待补充|待填写)/i;

const SKIPPED_PROSE_KEYS = new Set([
  'id', 'parentArtifactId', 'citedNodeIds', 'citedEdgeIds', 'actionType', 'payload',
  'toolCallCount', 'latencyMs', 'tokenUsage', 'executionSteps', 'attemptNo', 'rawLogs',
  'sliceId', 'sliceIds', 'sourceId', 'anchorId', 'segmentId', 'regionId',
  'entityTypeId', 'relationTypeId', 'mentionTempId', 'matchedExistingNodeId',
  'fromRef', 'toRef', 'fromNodeId', 'toNodeId',
]);

const isPlaceholderText = (text: string) => EXACT_STUB_RE.test(text) || INLINE_PLACEHOLDER_RE.test(text);

function collectObjectStrings(value: unknown, out: string[], seen = new Set<unknown>()): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectObjectStrings(item, out, seen);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!SKIPPED_PROSE_KEYS.has(k)) collectObjectStrings(v, out, seen);
  }
}

export function extractCitedSliceRefs(text: string): string[] {
  return resolveExcerptCitations(text).mentions.map((m) => m.raw);
}

export function inspectSynthesisCandidate(
  candidate: SynthesisCandidateInput,
  context: { validSliceIds?: ReadonlySet<string>; orderedSlices?: ReadonlyArray<{ id: string }> } = {},
): CandidateInspectionResult {
  const reasons = new Set<UnsafeReasonCode>();
  const details: string[] = [];
  const danglingSliceIds: string[] = [];
  const emptySectionIndices: number[] = [];
  const placeholderHits: string[] = [];

  const title = (candidate.title ?? '').trim();
  const sections = candidate.sections ?? [];
  if (!title || sections.length === 0) {
    reasons.add('EMPTY_DELIVERABLE');
    details.push(!title ? 'Deliverable title is empty.' : 'Deliverable contains zero sections.');
  }
  if (title && isPlaceholderText(title)) {
    reasons.add('PLACEHOLDER_CONTENT');
    placeholderHits.push(`title:${title}`);
    details.push(`Deliverable title contains placeholder text ("${title}").`);
  }

  sections.forEach((sec, idx) => {
    const heading = (sec.heading ?? '').trim();
    const takeaway = (sec.takeaway ?? '').trim();
    const body = (sec.body ?? '').trim();
    if (!heading || !body) {
      reasons.add('EMPTY_SECTION');
      emptySectionIndices.push(idx);
      details.push(`Section ${idx + 1} has an empty heading or body.`);
    }
    for (const [label, val] of [['heading', heading], ['takeaway', takeaway], ['body', body]] as const) {
      if (val && isPlaceholderText(val)) {
        reasons.add('PLACEHOLDER_CONTENT');
        placeholderHits.push(`section[${idx}].${label}`);
        details.push(`Section ${idx + 1} ${label} contains placeholder content.`);
      }
    }
  });

  if (context.validSliceIds || context.orderedSlices) {
    const allStrings: string[] = [];
    collectObjectStrings(candidate, allStrings);
    const resolved = resolveExcerptCitations(allStrings.join('\n'), context);
    danglingSliceIds.push(...resolved.danglingRefs);
    if (danglingSliceIds.length > 0) {
      reasons.add('DANGLING_EXCERPT_REF');
      details.push(`Dangling or unverified excerpt citation(s): ${danglingSliceIds.join(', ')}.`);
    }
  }

  const reasonList = Array.from(reasons);
  return { verdict: reasonList.length === 0 ? 'SAFE' : 'UNSAFE', reasons: reasonList, details, danglingSliceIds, emptySectionIndices, placeholderHits };
}

const normalizeSurfaceKey = (raw: string) =>
  raw.normalize('NFKC').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').replace(/\s+/g, ' ').trim();
const collapseEndpointSurface = (raw: string) =>
  raw.normalize('NFKC').trim().toLowerCase().replace(/[\s_#.,·:;-]+/g, '');

export function inspectStage03GraphCandidate(
  candidate: Stage03GraphCandidateInput,
  context: {
    validSliceIds: ReadonlySet<string>;
    orderedSlices?: ReadonlyArray<{ id: string }>;
    existingNodeIds?: ReadonlySet<string>;
    existingNodeSurfaces?: ReadonlySet<string>;
    validEntityTypeKeys?: ReadonlySet<string>;
  },
): CandidateInspectionResult {
  const reasons = new Set<UnsafeReasonCode>();
  const details: string[] = [];
  const danglingSliceIds: string[] = [];
  const placeholderHits: string[] = [];
  const danglingEndpoints: string[] = [];

  if (candidate.mode === 'full' && candidate.focusedSliceCount > 0 && !candidate.mentions.length && !candidate.observedTriples.length) {
    reasons.add('EMPTY_EXTRACTION');
    details.push('Full KG extraction returned zero mentions and zero triples over focused slices.');
  }

  const validEndpointKeys = new Set<string>();
  const addKey = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const t = raw.trim();
    if (!t) return;
    validEndpointKeys.add(t.toLowerCase());
    const c = collapseEndpointSurface(t);
    const n = normalizeSurfaceKey(t);
    if (c) validEndpointKeys.add(c);
    if (n) validEndpointKeys.add(n);
  };
  const hasKey = (raw: string) => {
    const t = raw.trim();
    return Boolean(t && (validEndpointKeys.has(t.toLowerCase()) || validEndpointKeys.has(collapseEndpointSurface(t)) || validEndpointKeys.has(normalizeSurfaceKey(t))));
  };

  for (const nid of context.existingNodeIds ?? []) addKey(nid);
  for (const surf of context.existingNodeSurfaces ?? []) addKey(surf);

  const scanItemStrings = (item: unknown, prefix: string) => {
    const strings: string[] = [];
    collectObjectStrings(item, strings);
    for (const s of strings) {
      if (isPlaceholderText(s)) {
        reasons.add('PLACEHOLDER_CONTENT');
        placeholderHits.push(`${prefix}:${s}`);
      }
      for (const bad of resolveExcerptCitations(s, context).danglingRefs) {
        danglingSliceIds.push(bad);
        reasons.add('DANGLING_EXCERPT_REF');
      }
    }
  };

  for (const m of candidate.mentions) {
    const sid = (m.sliceId ?? '').trim();
    const sliceValid = Boolean(sid && context.validSliceIds.has(sid));
    if (!sliceValid) {
      danglingSliceIds.push(sid || '(missing-sliceId)');
      reasons.add('DANGLING_EXCERPT_REF');
    }
    const name = (m.canonicalName || m.surfaceName || '').trim();
    if (!name || isPlaceholderText(name)) {
      reasons.add('PLACEHOLDER_CONTENT');
      placeholderHits.push(name || '(empty-entity)');
    }
    scanItemStrings(m, 'mention');
    const rawType = typeof m.entityTypeId === 'string' ? m.entityTypeId.trim() : '';
    const typeValid =
      !context.validEntityTypeKeys ||
      (rawType.length > 0 &&
        (context.validEntityTypeKeys.has(rawType.toLowerCase()) ||
          context.validEntityTypeKeys.has(normalizeSurfaceKey(rawType)) ||
          context.validEntityTypeKeys.has(collapseEndpointSurface(rawType))));
    if (sliceValid && name && typeValid) {
      addKey(m.mentionTempId);
      addKey(m.matchedExistingNodeId);
      addKey(m.surfaceName);
      addKey(m.canonicalName);
      if (Array.isArray(m.aliases)) for (const a of m.aliases) addKey(a);
    }
  }

  for (const t of candidate.observedTriples) {
    const sids = (t.sliceIds ?? []).map((s) => s.trim()).filter(Boolean);
    if (sids.length === 0) {
      danglingSliceIds.push('(empty-triple-sliceIds)');
      reasons.add('DANGLING_EXCERPT_REF');
    }
    for (const sid of sids) {
      if (!context.validSliceIds.has(sid)) {
        danglingSliceIds.push(sid);
        reasons.add('DANGLING_EXCERPT_REF');
      }
    }
    const hasEndpointField = [t.fromRef, t.toRef, t.fromNodeId, t.toNodeId, t.fromSurface, t.toSurface, t.from, t.to].some((v) => v !== undefined);
    if (hasEndpointField) {
      const fromKey = [t.fromRef, t.fromNodeId, t.fromSurface, t.from].find((v) => typeof v === 'string' && v.trim())?.trim();
      const toKey = [t.toRef, t.toNodeId, t.toSurface, t.to].find((v) => typeof v === 'string' && v.trim())?.trim();
      if (!fromKey || !hasKey(fromKey)) {
        danglingEndpoints.push(fromKey || '(missing-from-endpoint)');
        reasons.add('DANGLING_ENDPOINT_REF');
      }
      if (!toKey || !hasKey(toKey)) {
        danglingEndpoints.push(toKey || '(missing-to-endpoint)');
        reasons.add('DANGLING_ENDPOINT_REF');
      }
    }
    scanItemStrings(t, 'triple');
  }

  const uniqSlices = Array.from(new Set(danglingSliceIds));
  if (uniqSlices.length) details.push(`Stage 03 extraction referenced out-of-bounds slice(s): ${uniqSlices.join(', ')}.`);
  if (danglingEndpoints.length) details.push(`Stage 03 triple referenced unresolved endpoint(s): ${Array.from(new Set(danglingEndpoints)).join(', ')}.`);
  if (placeholderHits.length) details.push(`Stage 03 extraction emitted placeholder label(s): ${placeholderHits.join(', ')}.`);

  const reasonList = Array.from(reasons);
  return { verdict: reasonList.length === 0 ? 'SAFE' : 'UNSAFE', reasons: reasonList, details, danglingSliceIds: uniqSlices, emptySectionIndices: [], placeholderHits };
}

/** Projects a candidate deliverable for selection by stripping runtime complexity fields. */
export function projectCandidateForSelection(
  candidate: SynthesisCandidateInput,
  context: { validSliceIds?: ReadonlySet<string>; orderedSlices?: ReadonlyArray<{ id: string }> } = {},
): ProjectedSynthesisCandidate {
  const inspection = inspectSynthesisCandidate(candidate, context);
  const nodeSet = new Set<string>();
  const edgeSet = new Set<string>();
  let totalProseChars = 0;

  for (const sec of candidate.sections ?? []) {
    totalProseChars += (sec.heading ?? '').trim().length + (sec.body ?? '').trim().length;
    for (const nid of sec.citedNodeIds ?? []) if (nid.trim()) nodeSet.add(nid.trim());
    for (const eid of sec.citedEdgeIds ?? []) if (eid.trim()) edgeSet.add(eid.trim());
  }

  const allStrings: string[] = [];
  collectObjectStrings(candidate, allStrings);
  const combined = allStrings.join('\n');
  const groundedSliceIds = Array.from(
    new Set(
      context.validSliceIds || context.orderedSlices
        ? resolveExcerptCitations(combined, context).validSliceIds
        : extractCitedSliceRefs(combined).map((s) => s.trim().toUpperCase()),
    ),
  ).sort();
  const uniqueEvidenceCount = new Set([
    ...Array.from(nodeSet, (id) => `n:${id}`),
    ...Array.from(edgeSet, (id) => `e:${id}`),
    ...groundedSliceIds.map((id) => `s:${id}`),
  ]).size;

  return {
    id: candidate.id ?? 'candidate', title: (candidate.title ?? '').trim(), sectionCount: candidate.sections?.length ?? 0,
    distinctGroundedNodes: nodeSet.size, distinctGroundedEdges: edgeSet.size, citedSliceRefCount: groundedSliceIds.length,
    groundedSliceIds, uniqueEvidenceCount, totalProseChars, inspection,
  };
}

/** Quorum threshold bounded strictly within `[1, max(1, totalK)]`. */
export function computeRequiredSafeCount(totalK: number): number {
  return Math.max(1, Math.min(MAX_CANDIDATES_K, Math.floor(totalK || 1)));
}

export function formatCandidateQuorumLabel(safeCount: number, totalK: number): string {
  const clampedTotal = computeRequiredSafeCount(totalK);
  const clampedSafe = Math.max(0, Math.min(clampedTotal, Math.floor(safeCount || 0)));
  return `${clampedSafe}/${clampedTotal}`;
}

export type CandidateSelectionDecision = 'ACCEPT_CANDIDATE' | 'KEEP_BASE';

export interface CandidateSelectionResult<T extends SynthesisCandidateInput> {
  decision: CandidateSelectionDecision;
  winnerId: string;
  winner: T | null;
  quorumLabel: string;
  candidateInspections: Array<{ id: string; projected: ProjectedSynthesisCandidate }>;
  baseInspection: ProjectedSynthesisCandidate | null;
}

function compareProjectedQuality(a: ProjectedSynthesisCandidate, b: ProjectedSynthesisCandidate): number {
  const ka = [a.distinctGroundedNodes + a.distinctGroundedEdges, a.sectionCount, a.citedSliceRefCount, a.totalProseChars];
  const kb = [b.distinctGroundedNodes + b.distinctGroundedEdges, b.sectionCount, b.citedSliceRefCount, b.totalProseChars];
  for (let i = 0; i < ka.length; i += 1) {
    if (ka[i]! !== kb[i]!) return ka[i]! - kb[i]!;
  }
  return 0;
}

const normText = (text: string | null | undefined) => (text ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const idSig = (ids: ReadonlyArray<string> | undefined) =>
  Array.from(new Set((ids ?? []).map((s) => s.trim()).filter(Boolean))).sort().join('|');

function isNormalizedEquivalentToBaseline(cand: SynthesisCandidateInput, base: SynthesisCandidateInput): boolean {
  if (normText(cand.title) !== normText(base.title)) return false;
  const cSecs = cand.sections ?? [];
  const bSecs = base.sections ?? [];
  if (cSecs.length !== bSecs.length) return false;
  return cSecs.every((cs, i) => {
    const bs = bSecs[i]!;
    return (
      normText(cs.heading) === normText(bs.heading) &&
      normText(cs.takeaway) === normText(bs.takeaway) &&
      normText(cs.body) === normText(bs.body) &&
      idSig(cs.citedNodeIds) === idSig(bs.citedNodeIds) &&
      idSig(cs.citedEdgeIds) === idSig(bs.citedEdgeIds)
    );
  });
}

function isDegradedAgainstBaseline(
  cand: ProjectedSynthesisCandidate,
  candRaw: SynthesisCandidateInput,
  base: ProjectedSynthesisCandidate,
): boolean {
  if (base.sectionCount === 0) return false;
  const baseGraph = base.distinctGroundedNodes + base.distinctGroundedEdges;
  const candGraph = cand.distinctGroundedNodes + cand.distinctGroundedEdges;
  const baseEv = baseGraph + base.citedSliceRefCount;
  const candEv = candGraph + cand.citedSliceRefCount;
  if ((baseEv > 0 && candEv === 0) || (baseGraph > 0 && candGraph === 0)) return true;
  if ((baseEv >= 2 && candEv < Math.min(3, Math.ceil(baseEv * 0.5))) || (baseGraph >= 2 && candGraph < Math.min(2, baseGraph))) return true;
  if (cand.sectionCount < base.sectionCount && cand.uniqueEvidenceCount <= base.uniqueEvidenceCount) return true;
  if (base.sectionCount >= 2 && cand.sectionCount < Math.max(2, Math.ceil(base.sectionCount * 0.66))) return true;
  if (base.totalProseChars >= 40 && candRaw.sections.some((sec) => (sec.body ?? '').trim().length < 15)) return true;
  return base.totalProseChars >= 100 && cand.totalProseChars < Math.floor(base.totalProseChars * 0.35);
}

/** Selects the strongest `SAFE` candidate while keeping `base` (`KEEP_BASE`) as fallback for `k = 1..2`. */
export function selectBestSafeCandidate<T extends SynthesisCandidateInput>(params: {
  base: T | null;
  candidates: ReadonlyArray<T>;
  validSliceIds?: ReadonlySet<string>;
  baseValidSliceIds?: ReadonlySet<string>;
  orderedSlices?: ReadonlyArray<{ id: string }>;
  allowFocusedRedraft?: boolean;
}): CandidateSelectionResult<T> {
  const bounded = params.candidates.slice(0, MAX_CANDIDATES_K);
  const baseInspection = params.base
    ? projectCandidateForSelection(params.base, {
        validSliceIds: params.baseValidSliceIds ?? params.validSliceIds,
        orderedSlices: params.orderedSlices,
      })
    : null;
  const inspected = bounded.map((raw, idx) => ({
    raw,
    id: raw.id ?? `candidate-${idx + 1}`,
    projected: projectCandidateForSelection(raw, params),
  }));
  const safe = inspected.filter((item) => item.projected.inspection.verdict === 'SAFE');
  const quorumLabel = formatCandidateQuorumLabel(safe.length, Math.max(1, bounded.length));
  const candidateInspections = inspected.map(({ id, projected }) => ({ id, projected }));
  const keepBase = (): CandidateSelectionResult<T> => ({
    decision: 'KEEP_BASE',
    winnerId: params.base?.id ?? 'KEEP_BASE',
    winner: params.base ?? null,
    quorumLabel,
    candidateInspections,
    baseInspection,
  });

  if (safe.length === 0) return keepBase();
  const best = [...safe].sort((a, b) => compareProjectedQuality(b.projected, a.projected))[0]!;
  if (params.base && isNormalizedEquivalentToBaseline(best.raw, params.base)) return keepBase();
  if (
    !params.allowFocusedRedraft &&
    baseInspection &&
    baseInspection.sectionCount > 0 &&
    baseInspection.inspection.emptySectionIndices.length === 0 &&
    isDegradedAgainstBaseline(best.projected, best.raw, baseInspection)
  ) {
    return keepBase();
  }
  return { decision: 'ACCEPT_CANDIDATE', winnerId: best.id, winner: best.raw, quorumLabel, candidateInspections, baseInspection };
}

export interface ExecutionContrastTrace {
  factors: Record<string, string | boolean | number>;
}

export interface ExecutionAttributionOutcome {
  kind: 'clean_win' | 'confounded' | 'NO_ENTRY';
  shouldPersist: boolean;
  changedFactors: string[];
  summary: string;
}

/** Post-hoc execution attribution decoupled from candidate selection. */
export function attributeExecutionContrast(params: {
  decision: CandidateSelectionDecision;
  baseTrace?: ExecutionContrastTrace | null;
  winningTrace?: ExecutionContrastTrace | null;
}): ExecutionAttributionOutcome {
  if (params.decision === 'KEEP_BASE' || !params.baseTrace || !params.winningTrace) {
    return {
      kind: 'NO_ENTRY',
      shouldPersist: false,
      changedFactors: [],
      summary: 'No clean contrast entry recorded because KEEP_BASE remained active or baseline trace was absent.',
    };
  }
  const keys = Array.from(new Set([...Object.keys(params.baseTrace.factors), ...Object.keys(params.winningTrace.factors)])).sort();
  const changedFactors = keys.filter((k) => params.baseTrace!.factors[k] !== params.winningTrace!.factors[k]);
  if (changedFactors.length === 0) {
    return { kind: 'NO_ENTRY', shouldPersist: false, changedFactors: [], summary: 'No execution factor differed from baseline; skipped experience entry.' };
  }
  if (changedFactors.length > 1) {
    return {
      kind: 'confounded',
      shouldPersist: false,
      changedFactors,
      summary: `Multiple factors changed simultaneously (${changedFactors.join(', ')}); attribution is confounded and blocked from persistence.`,
    };
  }
  return {
    kind: 'clean_win',
    shouldPersist: true,
    changedFactors,
    summary: `Single isolated factor "${changedFactors[0]}" improved candidate quality safely.`,
  };
}
