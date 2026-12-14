import { resolveExcerptCitations } from '../../src/domain/reportHelpers';

export const MAX_STAGE_ATTEMPTS = 2;
export const MAX_CANDIDATES_K = 2;

export type SafetyVerdict = 'SAFE' | 'UNSAFE';

export type UnsafeReasonCode =
  | 'EMPTY_DELIVERABLE'
  | 'EMPTY_SECTION'
  | 'PLACEHOLDER_CONTENT'
  | 'DANGLING_EXCERPT_REF'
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
  sections: ReadonlyArray<{
    heading: string;
    takeaway?: string | null;
    body: string;
    citedNodeIds?: ReadonlyArray<string>;
    citedEdgeIds?: ReadonlyArray<string>;
  }>;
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
  totalProseChars: number;
  inspection: CandidateInspectionResult;
}

export interface Stage03GraphCandidateInput {
  mode: 'full' | 'incremental';
  focusedSliceCount: number;
  mentions: ReadonlyArray<{
    sliceId: string;
    surfaceName: string;
    canonicalName: string;
    excerpt?: string;
  }>;
  observedTriples: ReadonlyArray<{
    sliceIds: ReadonlyArray<string>;
    evidenceNote?: string;
  }>;
}

const EXACT_STUB_RE =
  /^(?:todo|tbd|fixme|n\/a|na|none|null|placeholder|lorem\s+ipsum|pending|待补充|待填写|占位符|待完善|此处略|\.{3,}|…)$/i;

const INLINE_PLACEHOLDER_RE =
  /\b(?:TODO|TBD|FIXME|Lorem\s+ipsum)\b|\[(?:placeholder|insert\s+[^\]]{1,40}|todo|tbd|待补充|待填写|占位符)\]|\{\{(?:placeholder|todo|tbd)[^}]*\}\}|(?:占位符|此处待补充|内容待补充|待填写)/i;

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

  if (context.validSliceIds) {
    const combinedText = [
      title,
      candidate.subtitle ?? '',
      ...sections.flatMap((s) => [s.heading, s.takeaway ?? '', s.body]),
      candidate.markdownContent ?? '',
    ].join('\n');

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
  },
): CandidateInspectionResult {
  const reasons = new Set<UnsafeReasonCode>();
  const details: string[] = [];
  const danglingSliceIds: string[] = [];
  const placeholderHits: string[] = [];

  if (
    candidate.mode === 'full' &&
    candidate.focusedSliceCount > 0 &&
    candidate.mentions.length === 0 &&
    candidate.observedTriples.length === 0
  ) {
    reasons.add('EMPTY_EXTRACTION');
    details.push('Full KG extraction returned zero mentions and zero triples over focused slices.');
  }

  for (const m of candidate.mentions) {
    const sid = (m.sliceId ?? '').trim();
    if (!sid || !context.validSliceIds.has(sid)) {
      danglingSliceIds.push(sid || '(missing-sliceId)');
      reasons.add('DANGLING_EXCERPT_REF');
    }
    const name = (m.canonicalName || m.surfaceName || '').trim();
    if (!name || EXACT_STUB_RE.test(name) || INLINE_PLACEHOLDER_RE.test(name)) {
      reasons.add('PLACEHOLDER_CONTENT');
      placeholderHits.push(name || '(empty-entity)');
    }
    if (m.excerpt) {
      const resolvedExcerpt = resolveExcerptCitations(m.excerpt, {
        validSliceIds: context.validSliceIds,
        orderedSlices: context.orderedSlices,
      });
      for (const bad of resolvedExcerpt.danglingRefs) {
        danglingSliceIds.push(bad);
        reasons.add('DANGLING_EXCERPT_REF');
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
    const note = (t.evidenceNote ?? '').trim();
    if (note && (EXACT_STUB_RE.test(note) || INLINE_PLACEHOLDER_RE.test(note))) {
      reasons.add('PLACEHOLDER_CONTENT');
      placeholderHits.push(`triple:${note}`);
    }
    if (note) {
      const resolvedNote = resolveExcerptCitations(note, {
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

  const combinedText = [
    candidate.title ?? '',
    ...(candidate.sections ?? []).map((s) => `${s.heading}\n${s.takeaway ?? ''}\n${s.body}`),
  ].join('\n');

  const citedCount = context.validSliceIds
    ? resolveExcerptCitations(combinedText, {
        validSliceIds: context.validSliceIds,
        orderedSlices: context.orderedSlices,
      }).validSliceIds.length
    : extractCitedSliceRefs(combinedText).length;

  return {
    id: candidate.id ?? 'candidate',
    title: (candidate.title ?? '').trim(),
    sectionCount: candidate.sections?.length ?? 0,
    distinctGroundedNodes: nodeSet.size,
    distinctGroundedEdges: edgeSet.size,
    citedSliceRefCount: citedCount,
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
