import type { SourceAnchorKind, SourceModality } from '../../src/domain/data';

export type SampleModalityBucket =
  | 'text'
  | 'table'
  | 'formula'
  | 'figure'
  | 'audio'
  | 'video';

export const MODALITY_ROTATION_ORDER: ReadonlyArray<SampleModalityBucket> = [
  'text',
  'table',
  'formula',
  'figure',
  'audio',
  'video',
];

export interface SamplableAnchor {
  id?: string;
  anchorKind?: SourceAnchorKind | string | null;
  structuredPayload?: Record<string, unknown> | null;
  structuredPayloadJson?: Record<string, unknown> | null;
}

export interface SamplableSource {
  id: string;
  title?: string | null;
  modality?: SourceModality | string | null;
  included?: boolean | null;
  isStagedPreset?: boolean | null;
  sortOrder?: number | null;
}

export interface SamplableSlice {
  id: string;
  sourceId: string;
  anchorId?: string | null;
  anchorKind?: SourceAnchorKind | string | null;
  method?: string | null;
  locator?: string | null;
  headline?: string | null;
  summary?: string | null;
  rawQuote?: string | null;
  regionId?: string | null;
  keyframeId?: string | null;
  audioRangeSec?: [number, number] | null;
  videoRangeSec?: [number, number] | null;
  audioRangeJson?: [number, number] | null;
  videoRangeJson?: [number, number] | null;
  structuredPayload?: Record<string, unknown> | null;
  structuredPayloadJson?: Record<string, unknown> | null;
  modality?: SourceModality | string | null;
  focused?: boolean | null;
  isStagedPreset?: boolean | null;
}

export interface BalancedSampleInput<
  TSlice extends SamplableSlice,
  TSource extends SamplableSource = SamplableSource,
> {
  slices: ReadonlyArray<TSlice>;
  sources?: ReadonlyArray<TSource>;
  maxSlices: number;
  maxPerSource?: number;
  anchorsById?: ReadonlyMap<string, SamplableAnchor>;
}

export interface CoverageManifestOptions {
  anchorsById?: ReadonlyMap<string, SamplableAnchor>;
}

export interface PartitionKgBatchesOptions<
  TSource extends SamplableSource = SamplableSource,
> {
  sources?: ReadonlyArray<TSource>;
  anchorsById?: ReadonlyMap<string, SamplableAnchor>;
  /** Target slices per batch for local CLI stability (default 8). */
  targetBatchSize?: number;
  /** Upper cap per batch unless maxBatches forces slightly higher; default 8 (or targetBatchSize when provided). */
  maxBatchSize?: number;
  /** Optional explicit cap on batch count when paired with a sufficient maxBatchSize. */
  maxBatches?: number;
}

function hasNonEmptyStringField(
  obj: Record<string, unknown> | null | undefined,
  key: string,
): boolean {
  if (!obj) return false;
  const val = obj[key];
  return typeof val === 'string' && val.trim().length > 0;
}

/**
 * Deterministically classifies a slice (hydrated domain `DataSlice` or DB `data_slices` row)
 * into one of the 6 canonical content/modality buckets:
 * `'text' | 'table' | 'formula' | 'figure' | 'audio' | 'video'`.
 */
export function classifySliceModalityBucket(
  slice: SamplableSlice,
  source?: SamplableSource | null,
  anchor?: SamplableAnchor | null,
): SampleModalityBucket {
  const anchorKind = (slice.anchorKind ?? anchor?.anchorKind ?? '').toString().toLowerCase();
  const payload =
    slice.structuredPayload ??
    slice.structuredPayloadJson ??
    anchor?.structuredPayload ??
    anchor?.structuredPayloadJson ??
    null;
  const effModality = (source?.modality ?? slice.modality ?? '').toString().toLowerCase();
  const method = (slice.method ?? '').toString().toLowerCase();
  const locator = (slice.locator ?? '').toString();

  if (
    anchorKind === 'table' ||
    hasNonEmptyStringField(payload, 'markdownTable') ||
    (/\btable\b|表格/i.test(locator) && /\|.+\|/.test(slice.rawQuote ?? slice.summary ?? ''))
  ) {
    return 'table';
  }

  if (anchorKind === 'formula' || hasNonEmptyStringField(payload, 'latex')) {
    return 'formula';
  }

  if (
    anchorKind === 'figure' ||
    anchorKind === 'image_region' ||
    Boolean(slice.regionId) ||
    method === 'image_region' ||
    hasNonEmptyStringField(payload, 'figureCaption') ||
    effModality === 'image'
  ) {
    return 'figure';
  }

  if (
    anchorKind === 'audio_segment' ||
    anchorKind === 'audio_event' ||
    Boolean(slice.audioRangeSec) ||
    Boolean(slice.audioRangeJson) ||
    method === 'audio_window' ||
    effModality === 'audio'
  ) {
    return 'audio';
  }

  if (
    anchorKind === 'video_keyframe' ||
    Boolean(slice.keyframeId) ||
    Boolean(slice.videoRangeSec) ||
    Boolean(slice.videoRangeJson) ||
    method === 'video_clip' ||
    effModality === 'video'
  ) {
    return 'video';
  }

  return 'text';
}

function resolveActiveSourcesList<TSource extends SamplableSource>(
  sources: ReadonlyArray<TSource> | undefined,
  slices: ReadonlyArray<SamplableSlice>,
): Array<SamplableSource> {
  const explicitActive: SamplableSource[] = [];
  const seenIds = new Set<string>();
  const excludedIds = new Set<string>();

  if (sources && sources.length > 0) {
    for (const src of sources) {
      if (src.isStagedPreset || src.included === false) {
        excludedIds.add(src.id);
        continue;
      }
      if (!seenIds.has(src.id)) {
        seenIds.add(src.id);
        explicitActive.push(src);
      }
    }
  }

  for (const sl of slices) {
    if (!sl.sourceId || seenIds.has(sl.sourceId) || excludedIds.has(sl.sourceId)) {
      continue;
    }
    seenIds.add(sl.sourceId);
    explicitActive.push({
      id: sl.sourceId,
      title: sl.sourceId,
      modality: sl.modality ?? 'document',
      included: true,
      isStagedPreset: false,
    });
  }

  return explicitActive;
}

/**
 * Interleaves a single source's slices by rotating deterministically across
 * `MODALITY_ROTATION_ORDER` (`text -> table -> formula -> figure -> audio -> video`).
 */
function interleaveSourceSlicesByModality<TSlice extends SamplableSlice>(
  sourceSlices: ReadonlyArray<TSlice>,
  source: SamplableSource | undefined,
  anchorsById: ReadonlyMap<string, SamplableAnchor> | undefined,
): TSlice[] {
  if (sourceSlices.length <= 1) {
    return [...sourceSlices];
  }

  const modalityBuckets = new Map<SampleModalityBucket, TSlice[]>();
  for (const bucket of MODALITY_ROTATION_ORDER) {
    modalityBuckets.set(bucket, []);
  }

  for (const sl of sourceSlices) {
    const anchor = sl.anchorId ? anchorsById?.get(sl.anchorId) : undefined;
    const bucket = classifySliceModalityBucket(sl, source, anchor);
    modalityBuckets.get(bucket)!.push(sl);
  }

  const activeQueues = MODALITY_ROTATION_ORDER.map((b) => modalityBuckets.get(b)!).filter(
    (q) => q.length > 0,
  );
  if (activeQueues.length <= 1) {
    return [...sourceSlices];
  }

  const interleaved: TSlice[] = [];
  const cursors = new Array<number>(activeQueues.length).fill(0);
  let remaining = sourceSlices.length;

  while (remaining > 0) {
    for (let qIdx = 0; qIdx < activeQueues.length; qIdx++) {
      const queue = activeQueues[qIdx]!;
      const cursor = cursors[qIdx]!;
      if (cursor < queue.length) {
        interleaved.push(queue[cursor]!);
        cursors[qIdx] = cursor + 1;
        remaining--;
      }
    }
  }

  return interleaved;
}

/**
 * Deterministic round-robin stratified sampler across ALL active sources.
 * Inside each source, slices rotate across modalities (`text`, `table`, `formula`, `figure`, `audio`, `video`)
 * so EVERY active source with slices receives guaranteed coverage (`effectiveLimit = Math.max(maxSlices, activeSourceCount)`).
 */
export function sampleSlicesBalancedAcrossSources<
  TSlice extends SamplableSlice,
  TSource extends SamplableSource = SamplableSource,
>(input: BalancedSampleInput<TSlice, TSource>): TSlice[] {
  const { slices, sources, maxSlices, maxPerSource, anchorsById } = input;
  if (slices.length === 0 || maxSlices <= 0) {
    return [];
  }

  const activeSources = resolveActiveSourcesList(sources, slices);
  const activeSourceMap = new Map(activeSources.map((s) => [s.id, s]));

  const rawBySource = new Map<string, TSlice[]>();
  for (const sl of slices) {
    if (!activeSourceMap.has(sl.sourceId)) continue;
    let bucket = rawBySource.get(sl.sourceId);
    if (!bucket) {
      bucket = [];
      rawBySource.set(sl.sourceId, bucket);
    }
    bucket.push(sl);
  }

  const orderedSourceQueues: TSlice[][] = [];
  for (const src of activeSources) {
    const srcSlices = rawBySource.get(src.id);
    if (!srcSlices || srcSlices.length === 0) continue;
    orderedSourceQueues.push(interleaveSourceSlicesByModality(srcSlices, src, anchorsById));
  }

  if (orderedSourceQueues.length === 0) {
    return [];
  }

  const activeSourceCount = orderedSourceQueues.length;
  const effectiveLimit = Math.max(maxSlices, activeSourceCount);
  const perSourceCap =
    typeof maxPerSource === 'number' && Number.isFinite(maxPerSource) && maxPerSource > 0
      ? Math.floor(maxPerSource)
      : Number.POSITIVE_INFINITY;

  const sampled: TSlice[] = [];
  let round = 0;

  while (sampled.length < effectiveLimit && round < perSourceCap) {
    let addedInRound = false;
    for (let sIdx = 0; sIdx < orderedSourceQueues.length; sIdx++) {
      const queue = orderedSourceQueues[sIdx]!;
      if (round < queue.length) {
        sampled.push(queue[round]!);
        addedInRound = true;
        if (sampled.length >= effectiveLimit) {
          break;
        }
      }
    }
    if (!addedInRound) {
      break;
    }
    round++;
  }

  return sampled;
}

/**
 * Builds a compact 1-line-per-source coverage inventory listing source ID, title, modality,
 * total slice count, and content-kind breakdown across 100% of active sources.
 */
export function buildSourceCoverageManifest(
  sources: ReadonlyArray<SamplableSource>,
  slices: ReadonlyArray<SamplableSlice>,
  opts?: CoverageManifestOptions,
): string {
  const activeSources = resolveActiveSourcesList(sources, slices);
  if (activeSources.length === 0) {
    return '';
  }

  const slicesBySource = new Map<string, SamplableSlice[]>();
  for (const sl of slices) {
    let arr = slicesBySource.get(sl.sourceId);
    if (!arr) {
      arr = [];
      slicesBySource.set(sl.sourceId, arr);
    }
    arr.push(sl);
  }

  const lines: string[] = [];
  for (const src of activeSources) {
    const srcSlices = slicesBySource.get(src.id) ?? [];
    const counts: Record<SampleModalityBucket, number> = {
      text: 0,
      table: 0,
      formula: 0,
      figure: 0,
      audio: 0,
      video: 0,
    };
    for (const sl of srcSlices) {
      const anchor = sl.anchorId ? opts?.anchorsById?.get(sl.anchorId) : undefined;
      const bucket = classifySliceModalityBucket(sl, src, anchor);
      counts[bucket] += 1;
    }

    const breakdownParts = MODALITY_ROTATION_ORDER.filter((b) => counts[b] > 0).map(
      (b) => `${b}=${counts[b]}`,
    );
    const breakdownText = breakdownParts.length > 0 ? breakdownParts.join(', ') : 'none';
    const cleanTitle = (src.title ?? src.id).trim() || src.id;
    const modality = (src.modality ?? 'document').toString();

    lines.push(
      `- Source [${src.id}] | "${cleanTitle}" | modality=${modality} | slices=${srcSlices.length} (${breakdownText})`,
    );
  }

  return lines.join('\n');
}

/**
 * Source-interleaved adaptive batching for `kg-extractor-resolver`:
 * - Interleaves 100% of target slices round-robin across sources (with modality rotation inside each source)
 *   so every small batch spans active sources for immediate cross-source entity co-reference and relation extraction.
 * - Defaults to 8 slices per batch (6-8 slices/batch on multi-paper corpora) to stay well under local CLI timeouts.
 */
export function partitionBalancedKgBatches<
  TSlice extends SamplableSlice,
  TSource extends SamplableSource = SamplableSource,
>(
  slices: ReadonlyArray<TSlice>,
  opts?: PartitionKgBatchesOptions<TSource>,
): TSlice[][] {
  if (slices.length === 0) {
    return [];
  }

  // Interleave 100% of input slices across all sources represented in `slices` (never dropping any slice)
  const allRepresentedSources: SamplableSource[] = [];
  const seenSourceIds = new Set<string>();
  if (opts?.sources) {
    for (const src of opts.sources) {
      if (!seenSourceIds.has(src.id)) {
        seenSourceIds.add(src.id);
        allRepresentedSources.push({
          id: src.id,
          title: src.title,
          modality: src.modality,
          included: true,
          isStagedPreset: false,
        });
      }
    }
  }
  for (const sl of slices) {
    if (!seenSourceIds.has(sl.sourceId)) {
      seenSourceIds.add(sl.sourceId);
      allRepresentedSources.push({
        id: sl.sourceId,
        title: sl.sourceId,
        modality: sl.modality ?? 'document',
        included: true,
        isStagedPreset: false,
      });
    }
  }

  // Group slices by source (modality-interleaved within each source) and deal across `numBatches`
  // via a continuous cursor so `gcd(numSources, numBatches) > 1` NEVER collapses source diversity
  // AND every batch receives equal total size (~7-8 by default) plus uniform representation of ALL sources!
  const DEFAULT_KG_TARGET_BATCH_SIZE = 8;
  const total = slices.length;
  const requestedTarget =
    opts?.targetBatchSize && opts.targetBatchSize > 0
      ? Math.floor(opts.targetBatchSize)
      : null;
  const hasExplicitMaxBatchSize =
    typeof opts?.maxBatchSize === 'number' && opts.maxBatchSize > 0;
  const maxBatchSize = hasExplicitMaxBatchSize
    ? Math.floor(opts!.maxBatchSize!)
    : requestedTarget !== null
      ? requestedTarget
      : DEFAULT_KG_TARGET_BATCH_SIZE;

  let targetSize: number;
  if (requestedTarget !== null) {
    targetSize = hasExplicitMaxBatchSize
      ? Math.min(requestedTarget, maxBatchSize)
      : requestedTarget;
  } else if (total <= DEFAULT_KG_TARGET_BATCH_SIZE) {
    targetSize = total;
  } else {
    targetSize = Math.min(DEFAULT_KG_TARGET_BATCH_SIZE, maxBatchSize);
  }

  let numBatches = Math.max(1, Math.ceil(total / Math.max(1, targetSize)));
  if (opts?.maxBatches && opts.maxBatches > 0 && numBatches > opts.maxBatches) {
    const cappedCount = Math.floor(opts.maxBatches);
    if (!hasExplicitMaxBatchSize || Math.ceil(total / cappedCount) <= maxBatchSize) {
      numBatches = cappedCount;
    }
  }

  const rawBySource = new Map<string, TSlice[]>();
  for (const sl of slices) {
    let arr = rawBySource.get(sl.sourceId);
    if (!arr) {
      arr = [];
      rawBySource.set(sl.sourceId, arr);
    }
    arr.push(sl);
  }

  const rawBuckets: TSlice[][] = Array.from({ length: numBatches }, () => []);
  let batchCursor = 0;

  for (const src of allRepresentedSources) {
    const srcSlices = rawBySource.get(src.id);
    if (!srcSlices || srcSlices.length === 0) continue;
    const modalityInterleaved = interleaveSourceSlicesByModality(
      srcSlices,
      src,
      opts?.anchorsById,
    );
    for (const sl of modalityInterleaved) {
      rawBuckets[batchCursor % numBatches]!.push(sl);
      batchCursor += 1;
    }
  }

  return rawBuckets
    .filter((b) => b.length > 0)
    .map((bucket) =>
      sampleSlicesBalancedAcrossSources({
        slices: bucket,
        sources: allRepresentedSources,
        maxSlices: bucket.length,
        anchorsById: opts?.anchorsById,
      }),
    );
}

/**
 * Balances KG nodes or edges round-robin across active source clusters (placing cross-source
 * bridge items first, then interleaving across every active source) so Stage 03 synthesis prompts
 * give uniform prominence to all sources instead of anchoring on the earliest ingested source.
 */
export function orderGraphItemsBalancedAcrossSources<
  TItem extends { id: string; sourceIds: ReadonlyArray<string> },
>(
  items: ReadonlyArray<TItem>,
  sources: ReadonlyArray<SamplableSource>,
  maxItems?: number,
): TItem[] {
  if (items.length === 0) {
    return [];
  }

  const activeSourceOrder: string[] = [];
  const seenSrc = new Set<string>();
  for (const s of sources) {
    if (s.isStagedPreset || s.included === false) continue;
    if (!seenSrc.has(s.id)) {
      seenSrc.add(s.id);
      activeSourceOrder.push(s.id);
    }
  }
  for (const item of items) {
    for (const sid of item.sourceIds) {
      if (sid && !seenSrc.has(sid)) {
        seenSrc.add(sid);
        activeSourceOrder.push(sid);
      }
    }
  }

  const crossSourceQueues = new Map<string, TItem[]>();
  const singleSourceQueues = new Map<string, TItem[]>();
  const unanchored: TItem[] = [];

  for (const sid of activeSourceOrder) {
    crossSourceQueues.set(sid, []);
    singleSourceQueues.set(sid, []);
  }

  // Assign each item to a primary source bucket (picking the least-loaded bucket among its sourceIds for cross-source balance)
  for (const item of items) {
    const validSids = item.sourceIds.filter((sid) => seenSrc.has(sid));
    if (validSids.length === 0) {
      unanchored.push(item);
      continue;
    }
    const targetMap = validSids.length >= 2 ? crossSourceQueues : singleSourceQueues;
    let chosenSid = validSids[0]!;
    let minLen = targetMap.get(chosenSid)?.length ?? 0;
    for (let i = 1; i < validSids.length; i++) {
      const candidate = validSids[i]!;
      const len = targetMap.get(candidate)?.length ?? 0;
      if (len < minLen) {
        chosenSid = candidate;
        minLen = len;
      }
    }
    targetMap.get(chosenSid)!.push(item);
  }

  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.max(Math.floor(maxItems), activeSourceOrder.length)
      : items.length;

  const result: TItem[] = [];
  const drainRoundRobin = (queueMap: Map<string, TItem[]>) => {
    let round = 0;
    while (result.length < limit) {
      let added = false;
      for (const sid of activeSourceOrder) {
        const q = queueMap.get(sid);
        if (q && round < q.length) {
          result.push(q[round]!);
          added = true;
          if (result.length >= limit) break;
        }
      }
      if (!added) break;
      round++;
    }
  };

  // Interleave single-source and cross-source items per source so every source gets immediate representation
  const mergedQueues = new Map<string, TItem[]>();
  for (const sid of activeSourceOrder) {
    mergedQueues.set(sid, [
      ...(crossSourceQueues.get(sid) ?? []),
      ...(singleSourceQueues.get(sid) ?? []),
    ]);
  }
  drainRoundRobin(mergedQueues);

  for (const item of unanchored) {
    if (result.length >= limit) break;
    result.push(item);
  }

  return result;
}
