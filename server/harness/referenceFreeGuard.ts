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

const EXCERPT_SLICE_REF_RE =
  /(?:^|[\s(\["'`,;:])((?:[A-Za-z0-9]{1,16}-)?SLC-(?:\d+|DOES-NOT-EXIST|UNKNOWN(?:-\d+)?|[A-Z0-9]{2,}-\d+))(?=$|[\s)\]"'`,;:.!?])/gi;

export function extractCitedSliceRefs(text: string): string[] {
  if (!text) return [];
  const refs = new Set<string>();
  EXCERPT_SLICE_REF_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EXCERPT_SLICE_REF_RE.exec(text)) !== null) {
    const token = (match[1] ?? '').trim();
    if (token) refs.add(token);
  }
  return Array.from(refs);
}

export function inspectSynthesisCandidate(
  candidate: SynthesisCandidateInput,
  context: { validSliceIds?: ReadonlySet<string> } = {},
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

    const citedRefs = extractCitedSliceRefs(combinedText);
    for (const ref of citedRefs) {
      if (!context.validSliceIds.has(ref)) {
        danglingSliceIds.push(ref);
      }
    }

    if (danglingSliceIds.length > 0) {
      reasons.add('DANGLING_EXCERPT_REF');
      details.push(
        `Dangling excerpt citation(s) outside active workspace slices: ${danglingSliceIds.join(', ')}.`,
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
  context: { validSliceIds: ReadonlySet<string> },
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
      if (sid) danglingSliceIds.push(sid);
      reasons.add('DANGLING_EXCERPT_REF');
    }
    const name = (m.canonicalName || m.surfaceName || '').trim();
    if (!name || EXACT_STUB_RE.test(name) || INLINE_PLACEHOLDER_RE.test(name)) {
      reasons.add('PLACEHOLDER_CONTENT');
      placeholderHits.push(name || '(empty-entity)');
    }
  }

  for (const t of candidate.observedTriples) {
    for (const rawSid of t.sliceIds ?? []) {
      const sid = rawSid.trim();
      if (sid && !context.validSliceIds.has(sid)) {
        danglingSliceIds.push(sid);
        reasons.add('DANGLING_EXCERPT_REF');
      }
    }
    const note = (t.evidenceNote ?? '').trim();
    if (note && (EXACT_STUB_RE.test(note) || INLINE_PLACEHOLDER_RE.test(note))) {
      reasons.add('PLACEHOLDER_CONTENT');
      placeholderHits.push(`triple:${note}`);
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
  context: { validSliceIds?: ReadonlySet<string> } = {},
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
    ...(candidate.sections ?? []).map((s) => `${s.heading}\n${s.body}`),
  ].join('\n');

  return {
    id: candidate.id ?? 'candidate',
    title: (candidate.title ?? '').trim(),
    sectionCount: candidate.sections?.length ?? 0,
    distinctGroundedNodes: nodeSet.size,
    distinctGroundedEdges: edgeSet.size,
    citedSliceRefCount: extractCitedSliceRefs(combinedText).length,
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

/**
 * Selects the strongest `SAFE` candidate while strictly preserving `base` (`KEEP_BASE`)
 * as a first-class fallback in the pool for any `k = 1..2`.
 */
export function selectBestSafeCandidate<T extends SynthesisCandidateInput>(params: {
  base: T | null;
  candidates: ReadonlyArray<T>;
  validSliceIds?: ReadonlySet<string>;
  allowFocusedRedraft?: boolean;
}): CandidateSelectionResult<T> {
  const boundedCandidates = params.candidates.slice(0, MAX_CANDIDATES_K);
  const baseProjected = params.base
    ? projectCandidateForSelection(params.base, { validSliceIds: params.validSliceIds })
    : null;

  const inspectedCandidates = boundedCandidates.map((cand, idx) => ({
    raw: cand,
    id: cand.id ?? `candidate-${idx + 1}`,
    projected: projectCandidateForSelection(cand, { validSliceIds: params.validSliceIds }),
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
    baseProjected.inspection.verdict === 'SAFE' &&
    compareProjectedQuality(bestSafe.projected, baseProjected) < 0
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
