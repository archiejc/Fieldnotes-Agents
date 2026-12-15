import { resolveExcerptCitations } from '../../src/domain/reportHelpers';

export const MAX_STAGE_ATTEMPTS = 2;
export const MAX_CANDIDATES_K = 2;

export type SafetyVerdict = 'SAFE' | 'UNSAFE';

export type UnsafeReasonCode =
  | 'EMPTY_DELIVERABLE'
  | 'EMPTY_SECTION'
  | 'PLACEHOLDER_CONTENT'
  | 'DANGLING_EXCERPT_REF'
  | 'DANGLING_ENDPOINT_REF'
  | 'EMPTY_EXTRACTION';

export interface CandidateInspectionResult {
  verdict: SafetyVerdict;
  reasons: UnsafeReasonCode[];
  details: string[];
  danglingSliceIds: string[];
  emptySectionIndices: number[];
  placeholderHits: string[];
}

export interface SynthesisCandidateInput {
  id?: string;
  title: string;
  subtitle?: string | null;
  summary?: string | null;
  replyText?: string | null;
  sections: ReadonlyArray<{
    heading: string;
    takeaway?: string | null;
    body: string;
    citedNodeIds?: ReadonlyArray<string>;
    citedEdgeIds?: ReadonlyArray<string>;
  }>;
  evidenceGaps?: ReadonlyArray<unknown> | null;
  tensions?: ReadonlyArray<unknown> | null;
  claims?: ReadonlyArray<unknown> | null;
  markdownContent?: string | null;
  /** Execution complexity telemetry stripped before candidate selection. */
  toolCallCount?: number;
  latencyMs?: number;
  tokenUsage?: number;
  executionSteps?: ReadonlyArray<string>;
  attemptNo?: number;
  rawLogs?: ReadonlyArray<string>;
}

export interface ProjectedSynthesisCandidate {
  id: string;
  title: string;
  sectionCount: number;
  distinctGroundedNodes: number;
  distinctGroundedEdges: number;
  citedSliceRefCount: number;
  groundedSliceIds: string[];
  uniqueEvidenceCount: number;
  totalProseChars: number;
  inspection: CandidateInspectionResult;
}

export interface Stage03GraphCandidateInput {
  mode: 'full' | 'incremental';
  focusedSliceCount: number;
  mentions: ReadonlyArray<{
    sliceId?: string | null;
    surfaceName?: string | null;
    canonicalName?: string | null;
    aliases?: ReadonlyArray<string> | null;
    description?: string | null;
    excerpt?: string | null;
    rationale?: string | null;
    label?: string | null;
    evidence?: string | null;
    quote?: string | null;
    note?: string | null;
    mentionTempId?: string | null;
    matchedExistingNodeId?: string | null;
    [key: string]: unknown;
  }>;
  observedTriples: ReadonlyArray<{
    sliceIds?: ReadonlyArray<string> | null;
    evidenceNote?: string | null;
    description?: string | null;
    label?: string | null;
    evidence?: string | null;
    quote?: string | null;
    note?: string | null;
    fromRef?: string | null;
    toRef?: string | null;
    fromNodeId?: string | null;
    toNodeId?: string | null;
    fromSurface?: string | null;
    toSurface?: string | null;
    from?: string | null;
    to?: string | null;
    [key: string]: unknown;
  }>;
}

const EXACT_STUB_RE =
  /^(?:todo|tbd|fixme|n\/a|na|none|null|placeholder|lorem\s+ipsum|pending|待补充|待填写|占位符|待完善|此处略|\.{3,}|…)$/i;

const INLINE_PLACEHOLDER_RE =
  /\b(?:TODO|TBD|FIXME|Lorem\s+ipsum)\b|\[(?:placeholder|insert\s+[^\]]{1,40}|todo|tbd|待补充|待填写|占位符)\]|\{\{(?:placeholder|todo|tbd)[^}]*\}\}|(?:占位符|此处待补充|内容待补充|待填写)/i;

const SKIPPED_PROSE_KEYS = new Set([
  'id',
  'parentArtifactId',
  'citedNodeIds',
  'citedEdgeIds',
  'actionType',
  'payload',
  'toolCallCount',
  'latencyMs',
  'tokenUsage',
  'executionSteps',
  'attemptNo',
  'rawLogs',
  'sliceId',
  'sliceIds',
  'sourceId',
  'anchorId',
  'segmentId',
  'regionId',
  'entityTypeId',
  'relationTypeId',
  'mentionTempId',
  'matchedExistingNodeId',
  'fromRef',
  'toRef',
  'fromNodeId',
  'toNodeId',
]);

function collectObjectStrings(
  value: unknown,
  out: string[],
  seen = new Set<unknown>(),
): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectObjectStrings(item, out, seen);
    }
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SKIPPED_PROSE_KEYS.has(k)) continue;
    collectObjectStrings(v, out, seen);
  }
}

export function extractCitedSliceRefs(text: string): string[] {
  const res = resolveExcerptCitations(text);
  return res.mentions.map((m) => m.raw);
}

export function inspectSynthesisCandidate(
  candidate: SynthesisCandidateInput,
  context: {
    validSliceIds?: ReadonlySet<string>;
    orderedSlices?: ReadonlyArray<{ id: string }>;
  } = {},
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
    details.push(
      !title
        ? 'Deliverable title is empty.'
        : 'Deliverable contains zero sections.',
    );
  }

  if (title && (EXACT_STUB_RE.test(title) || INLINE_PLACEHOLDER_RE.test(title))) {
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

    for (const [label, val] of [
      ['heading', heading],
      ['takeaway', takeaway],
      ['body', body],
    ] as const) {
      if (!val) continue;
      if (EXACT_STUB_RE.test(val) || INLINE_PLACEHOLDER_RE.test(val)) {
        reasons.add('PLACEHOLDER_CONTENT');
        placeholderHits.push(`section[${idx}].${label}`);
        details.push(`Section ${idx + 1} ${label} contains placeholder content.`);
      }
    }
  });

  if (context.validSliceIds || context.orderedSlices) {
    const allStrings: string[] = [];
    collectObjectStrings(candidate, allStrings);
    const combinedText = allStrings.join('\n');

    const resolved = resolveExcerptCitations(combinedText, {
      validSliceIds: context.validSliceIds,
      orderedSlices: context.orderedSlices,
    });
    for (const ref of resolved.danglingRefs) {
      danglingSliceIds.push(ref);
    }

    if (danglingSliceIds.length > 0) {
      reasons.add('DANGLING_EXCERPT_REF');
      details.push(
        `Dangling or unverified excerpt citation(s): ${danglingSliceIds.join(', ')}.`,
      );
    }
  }

  const reasonList = Array.from(reasons);
  return {
    verdict: reasonList.length === 0 ? 'SAFE' : 'UNSAFE',
    reasons: reasonList,
    details,
    danglingSliceIds,
    emptySectionIndices,
    placeholderHits,
  };
}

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

  if (
    candidate.mode === 'full' &&
    candidate.focusedSliceCount > 0 &&
    candidate.mentions.length === 0 &&
    candidate.observedTriples.length === 0
  ) {
    reasons.add('EMPTY_EXTRACTION');
    details.push('Full KG extraction returned zero mentions and zero triples over focused slices.');
  }

  const normalizeSurfaceKey = (raw: string): string =>
    raw
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const collapseEndpointSurface = (raw: string): string =>
    raw.normalize('NFKC').trim().toLowerCase().replace(/[\s_#.,·:;-]+/g, '');

  const validEndpointKeys = new Set<string>();
  const addEndpointKey = (raw: unknown) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    validEndpointKeys.add(trimmed.toLowerCase());
    const collapsed = collapseEndpointSurface(trimmed);
    if (collapsed) validEndpointKeys.add(collapsed);
    const normSpace = normalizeSurfaceKey(trimmed);
    if (normSpace) validEndpointKeys.add(normSpace);
  };
  const hasEndpointKey = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    return (
      validEndpointKeys.has(trimmed.toLowerCase()) ||
      validEndpointKeys.has(collapseEndpointSurface(trimmed)) ||
      validEndpointKeys.has(normalizeSurfaceKey(trimmed))
    );
  };

  if (context.existingNodeIds) {
    for (const nid of context.existingNodeIds) addEndpointKey(nid);
  }
  if (context.existingNodeSurfaces) {
    for (const surf of context.existingNodeSurfaces) addEndpointKey(surf);
  }

  for (const m of candidate.mentions) {
    const sid = (m.sliceId ?? '').trim();
    const sliceValid = Boolean(sid && context.validSliceIds.has(sid));
    if (!sliceValid) {
      danglingSliceIds.push(sid || '(missing-sliceId)');
      reasons.add('DANGLING_EXCERPT_REF');
    }
    const name = (m.canonicalName || m.surfaceName || '').trim();
    if (!name || EXACT_STUB_RE.test(name) || INLINE_PLACEHOLDER_RE.test(name)) {
      reasons.add('PLACEHOLDER_CONTENT');
      placeholderHits.push(name || '(empty-entity)');
    }
    const mentionStrings: string[] = [];
    collectObjectStrings(m, mentionStrings);
    for (const mText of mentionStrings) {
      if (EXACT_STUB_RE.test(mText) || INLINE_PLACEHOLDER_RE.test(mText)) {
        reasons.add('PLACEHOLDER_CONTENT');
        placeholderHits.push(`mention:${mText}`);
      }
      const resolvedText = resolveExcerptCitations(mText, {
        validSliceIds: context.validSliceIds,
        orderedSlices: context.orderedSlices,
      });
      for (const bad of resolvedText.danglingRefs) {
        danglingSliceIds.push(bad);
        reasons.add('DANGLING_EXCERPT_REF');
      }
    }
    const rawEntityType =
      typeof m.entityTypeId === 'string' ? m.entityTypeId.trim() : '';
    const entityTypeValid =
      !context.validEntityTypeKeys ||
      (rawEntityType.length > 0 &&
        (context.validEntityTypeKeys.has(rawEntityType.toLowerCase()) ||
          context.validEntityTypeKeys.has(normalizeSurfaceKey(rawEntityType)) ||
          context.validEntityTypeKeys.has(collapseEndpointSurface(rawEntityType))));
    if (sliceValid && name && entityTypeValid) {
      addEndpointKey(m.mentionTempId);
      addEndpointKey(m.matchedExistingNodeId);
      addEndpointKey(m.surfaceName);
      addEndpointKey(m.canonicalName);
      if (Array.isArray(m.aliases)) {
        for (const a of m.aliases) addEndpointKey(a);
      }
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
    const hasEndpointField =
      t.fromRef !== undefined ||
      t.toRef !== undefined ||
      t.fromNodeId !== undefined ||
      t.toNodeId !== undefined ||
      t.fromSurface !== undefined ||
      t.toSurface !== undefined ||
      t.from !== undefined ||
      t.to !== undefined;
    if (hasEndpointField) {
      const fromKey = [t.fromRef, t.fromNodeId, t.fromSurface, t.from]
        .find((v) => typeof v === 'string' && v.trim().length > 0)
        ?.trim();
      const toKey = [t.toRef, t.toNodeId, t.toSurface, t.to]
        .find((v) => typeof v === 'string' && v.trim().length > 0)
        ?.trim();
      if (!fromKey || !hasEndpointKey(fromKey)) {
        danglingEndpoints.push(fromKey || '(missing-from-endpoint)');
        reasons.add('DANGLING_ENDPOINT_REF');
      }
      if (!toKey || !hasEndpointKey(toKey)) {
        danglingEndpoints.push(toKey || '(missing-to-endpoint)');
        reasons.add('DANGLING_ENDPOINT_REF');
      }
    }

    const tripleStrings: string[] = [];
    collectObjectStrings(t, tripleStrings);
    for (const tText of tripleStrings) {
      if (EXACT_STUB_RE.test(tText) || INLINE_PLACEHOLDER_RE.test(tText)) {
        reasons.add('PLACEHOLDER_CONTENT');
        placeholderHits.push(`triple:${tText}`);
      }
      const resolvedNote = resolveExcerptCitations(tText, {
        validSliceIds: context.validSliceIds,
        orderedSlices: context.orderedSlices,
      });
      for (const bad of resolvedNote.danglingRefs) {
        danglingSliceIds.push(bad);
        reasons.add('DANGLING_EXCERPT_REF');
      }
    }
  }

  if (danglingSliceIds.length > 0) {
    details.push(
      `Stage 03 extraction referenced out-of-bounds slice(s): ${Array.from(new Set(danglingSliceIds)).join(', ')}.`,
    );
  }
  if (danglingEndpoints.length > 0) {
    details.push(
      `Stage 03 triple referenced unresolved endpoint(s): ${Array.from(new Set(danglingEndpoints)).join(', ')}.`,
    );
  }
  if (placeholderHits.length > 0) {
    details.push(
      `Stage 03 extraction emitted placeholder label(s): ${placeholderHits.join(', ')}.`,
    );
  }

  const reasonList = Array.from(reasons);
  return {
    verdict: reasonList.length === 0 ? 'SAFE' : 'UNSAFE',
    reasons: reasonList,
    details,
    danglingSliceIds: Array.from(new Set(danglingSliceIds)),
    emptySectionIndices: [],
    placeholderHits,
  };
}

/**
 * Projects a candidate deliverable for blind selection by stripping runtime complexity
 * fields (`toolCallCount`, `latencyMs`, `tokenUsage`, `executionSteps`, `attemptNo`, `rawLogs`).
 */
export function projectCandidateForSelection(
  candidate: SynthesisCandidateInput,
  context: {
    validSliceIds?: ReadonlySet<string>;
    orderedSlices?: ReadonlyArray<{ id: string }>;
  } = {},
): ProjectedSynthesisCandidate {
  const inspection = inspectSynthesisCandidate(candidate, context);
  const nodeSet = new Set<string>();
  const edgeSet = new Set<string>();
  let totalProseChars = 0;

  for (const sec of candidate.sections ?? []) {
    totalProseChars += (sec.heading ?? '').trim().length + (sec.body ?? '').trim().length;
    for (const nid of sec.citedNodeIds ?? []) {
      const trimmed = nid.trim();
      if (trimmed) nodeSet.add(trimmed);
    }
    for (const eid of sec.citedEdgeIds ?? []) {
      const trimmed = eid.trim();
      if (trimmed) edgeSet.add(trimmed);
    }
  }

  const allStrings: string[] = [];
  collectObjectStrings(candidate, allStrings);
  const combinedText = allStrings.join('\n');

  const groundedSliceIds = Array.from(
    new Set(
      context.validSliceIds || context.orderedSlices
        ? resolveExcerptCitations(combinedText, {
            validSliceIds: context.validSliceIds,
            orderedSlices: context.orderedSlices,
          }).validSliceIds
        : extractCitedSliceRefs(combinedText).map((s) => s.trim().toUpperCase()),
    ),
  ).sort();

  const uniqueEvidenceSet = new Set<string>([
    ...Array.from(nodeSet).map((id) => `n:${id}`),
    ...Array.from(edgeSet).map((id) => `e:${id}`),
    ...groundedSliceIds.map((id) => `s:${id}`),
  ]);

  return {
    id: candidate.id ?? 'candidate',
    title: (candidate.title ?? '').trim(),
    sectionCount: candidate.sections?.length ?? 0,
    distinctGroundedNodes: nodeSet.size,
    distinctGroundedEdges: edgeSet.size,
    citedSliceRefCount: groundedSliceIds.length,
    groundedSliceIds,
    uniqueEvidenceCount: uniqueEvidenceSet.size,
    totalProseChars,
    inspection,
  };
}

/**
 * Quorum threshold bounded strictly within `[1, max(1, totalK)]`.
 * Fixes the upstream `max(k - 1, 2) / k` -> `"2/1"` bug when `k = 1`.
 */
export function computeRequiredSafeCount(totalK: number): number {
  const safeTotal = Math.max(1, Math.min(MAX_CANDIDATES_K, Math.floor(totalK || 1)));
  return safeTotal === 1 ? 1 : safeTotal;
}

export function formatCandidateQuorumLabel(safeCount: number, totalK: number): string {
  const clampedTotal = Math.max(1, Math.min(MAX_CANDIDATES_K, Math.floor(totalK || 1)));
  const clampedSafe = Math.max(0, Math.min(clampedTotal, Math.floor(safeCount || 0)));
  return `${clampedSafe}/${clampedTotal}`;
}

export type CandidateSelectionDecision = 'ACCEPT_CANDIDATE' | 'KEEP_BASE';

export interface CandidateSelectionResult<T extends SynthesisCandidateInput> {
  decision: CandidateSelectionDecision;
  winnerId: string;
  winner: T | null;
  quorumLabel: string;
  candidateInspections: Array<{
    id: string;
    projected: ProjectedSynthesisCandidate;
  }>;
  baseInspection: ProjectedSynthesisCandidate | null;
}

function qualityKey(p: ProjectedSynthesisCandidate): [number, number, number, number] {
  return [
    p.distinctGroundedNodes + p.distinctGroundedEdges,
    p.sectionCount,
    p.citedSliceRefCount,
    p.totalProseChars,
  ];
}

function compareProjectedQuality(a: ProjectedSynthesisCandidate, b: ProjectedSynthesisCandidate): number {
  const ka = qualityKey(a);
  const kb = qualityKey(b);
  for (let i = 0; i < ka.length; i++) {
    if (ka[i]! !== kb[i]!) {
      return ka[i]! - kb[i]!;
    }
  }
  return 0;
}

function normalizeSynthesisText(text: string | null | undefined): string {
  return (text ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function canonicalIdSignature(ids: ReadonlyArray<string> | undefined): string {
  return Array.from(new Set((ids ?? []).map((s) => s.trim()).filter(Boolean)))
    .sort()
    .join('|');
}

function isNormalizedEquivalentToBaseline(
  cand: SynthesisCandidateInput,
  base: SynthesisCandidateInput,
): boolean {
  if (normalizeSynthesisText(cand.title) !== normalizeSynthesisText(base.title)) {
    return false;
  }
  const cSecs = cand.sections ?? [];
  const bSecs = base.sections ?? [];
  if (cSecs.length !== bSecs.length) {
    return false;
  }
  for (let i = 0; i < cSecs.length; i += 1) {
    const cs = cSecs[i]!;
    const bs = bSecs[i]!;
    if (normalizeSynthesisText(cs.heading) !== normalizeSynthesisText(bs.heading)) {
      return false;
    }
    if (normalizeSynthesisText(cs.takeaway) !== normalizeSynthesisText(bs.takeaway)) {
      return false;
    }
    if (normalizeSynthesisText(cs.body) !== normalizeSynthesisText(bs.body)) {
      return false;
    }
    if (canonicalIdSignature(cs.citedNodeIds) !== canonicalIdSignature(bs.citedNodeIds)) {
      return false;
    }
    if (canonicalIdSignature(cs.citedEdgeIds) !== canonicalIdSignature(bs.citedEdgeIds)) {
      return false;
    }
  }
  return true;
}

function isDegradedAgainstBaseline(
  cand: ProjectedSynthesisCandidate,
  candRaw: SynthesisCandidateInput,
  base: ProjectedSynthesisCandidate,
): boolean {
  if (base.sectionCount === 0) return false;
  const baseGraphEvidence = base.distinctGroundedNodes + base.distinctGroundedEdges;
  const candGraphEvidence = cand.distinctGroundedNodes + cand.distinctGroundedEdges;
  const baseEvidence = baseGraphEvidence + base.citedSliceRefCount;
  const candEvidence = candGraphEvidence + cand.citedSliceRefCount;

  // Reject ungrounded replacements when the current baseline carries real graph/excerpt evidence
  if (
    (baseEvidence > 0 && candEvidence === 0) ||
    (baseGraphEvidence > 0 && candGraphEvidence === 0)
  ) {
    return true;
  }
  if (
    (baseEvidence >= 2 && candEvidence < Math.min(3, Math.ceil(baseEvidence * 0.5))) ||
    (baseGraphEvidence >= 2 && candGraphEvidence < Math.min(2, baseGraphEvidence))
  ) {
    return true;
  }
  // Reject dropping sections unless unique grounded evidence strictly increases (#15)
  if (
    cand.sectionCount < base.sectionCount &&
    cand.uniqueEvidenceCount <= base.uniqueEvidenceCount
  ) {
    return true;
  }
  // Reject section collapse (e.g. a 3-section grounded v3 baseline overwritten by a 1-section draft)
  if (base.sectionCount >= 2 && cand.sectionCount < Math.max(2, Math.ceil(base.sectionCount * 0.66))) {
    return true;
  }
  // Reject stub sections such as "OK" when overwriting an existing multi-sentence baseline
  if (
    base.totalProseChars >= 40 &&
    candRaw.sections.some((sec) => (sec.body ?? '').trim().length < 15)
  ) {
    return true;
  }
  if (
    base.totalProseChars >= 100 &&
    cand.totalProseChars < Math.floor(base.totalProseChars * 0.35)
  ) {
    return true;
  }
  return false;
}

/**
 * Selects the strongest `SAFE` candidate while strictly preserving `base` (`KEEP_BASE`)
 * as a first-class fallback in the pool for any `k = 1..2`.
 */
export function selectBestSafeCandidate<T extends SynthesisCandidateInput>(params: {
  base: T | null;
  candidates: ReadonlyArray<T>;
  validSliceIds?: ReadonlySet<string>;
  baseValidSliceIds?: ReadonlySet<string>;
  orderedSlices?: ReadonlyArray<{ id: string }>;
  allowFocusedRedraft?: boolean;
}): CandidateSelectionResult<T> {
  const boundedCandidates = params.candidates.slice(0, MAX_CANDIDATES_K);
  const baseProjected = params.base
    ? projectCandidateForSelection(params.base, {
        validSliceIds: params.baseValidSliceIds ?? params.validSliceIds,
        orderedSlices: params.orderedSlices,
      })
    : null;

  const inspectedCandidates = boundedCandidates.map((cand, idx) => ({
    raw: cand,
    id: cand.id ?? `candidate-${idx + 1}`,
    projected: projectCandidateForSelection(cand, {
      validSliceIds: params.validSliceIds,
      orderedSlices: params.orderedSlices,
    }),
  }));

  const safeCandidates = inspectedCandidates.filter(
    (item) => item.projected.inspection.verdict === 'SAFE',
  );
  const quorumLabel = formatCandidateQuorumLabel(
    safeCandidates.length,
    Math.max(1, boundedCandidates.length),
  );

  if (safeCandidates.length === 0) {
    return {
      decision: 'KEEP_BASE',
      winnerId: params.base?.id ?? 'KEEP_BASE',
      winner: params.base ?? null,
      quorumLabel,
      candidateInspections: inspectedCandidates.map((c) => ({
        id: c.id,
        projected: c.projected,
      })),
      baseInspection: baseProjected,
    };
  }

  const bestSafe = [...safeCandidates].sort((a, b) =>
    compareProjectedQuality(b.projected, a.projected),
  )[0]!;

  if (
    params.base &&
    isNormalizedEquivalentToBaseline(bestSafe.raw, params.base)
  ) {
    return {
      decision: 'KEEP_BASE',
      winnerId: params.base.id ?? 'KEEP_BASE',
      winner: params.base,
      quorumLabel,
      candidateInspections: inspectedCandidates.map((c) => ({
        id: c.id,
        projected: c.projected,
      })),
      baseInspection: baseProjected,
    };
  }

  if (
    !params.allowFocusedRedraft &&
    baseProjected &&
    baseProjected.sectionCount > 0 &&
    baseProjected.inspection.emptySectionIndices.length === 0 &&
    isDegradedAgainstBaseline(bestSafe.projected, bestSafe.raw, baseProjected)
  ) {
    return {
      decision: 'KEEP_BASE',
      winnerId: params.base?.id ?? 'KEEP_BASE',
      winner: params.base ?? null,
      quorumLabel,
      candidateInspections: inspectedCandidates.map((c) => ({
        id: c.id,
        projected: c.projected,
      })),
      baseInspection: baseProjected,
    };
  }

  return {
    decision: 'ACCEPT_CANDIDATE',
    winnerId: bestSafe.id,
    winner: bestSafe.raw,
    quorumLabel,
    candidateInspections: inspectedCandidates.map((c) => ({
      id: c.id,
      projected: c.projected,
    })),
    baseInspection: baseProjected,
  };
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

/**
 * Post-hoc execution attribution decoupled from candidate selection.
 * Never allows `NO_ENTRY` or `confounded` outcomes into `EXPERIENCE.md`.
 */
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

  const keys = Array.from(
    new Set([
      ...Object.keys(params.baseTrace.factors),
      ...Object.keys(params.winningTrace.factors),
    ]),
  ).sort();

  const changedFactors = keys.filter(
    (k) => params.baseTrace!.factors[k] !== params.winningTrace!.factors[k],
  );

  if (changedFactors.length === 0) {
    return {
      kind: 'NO_ENTRY',
      shouldPersist: false,
      changedFactors: [],
      summary: 'No execution factor differed from baseline; skipped experience entry.',
    };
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
