import type { SourceAnchorKind, SourceModality } from '../../src/domain/data';

export type SampleModalityBucket = 'text' | 'table' | 'formula' | 'figure' | 'audio' | 'video';

export const MODALITY_ROTATION_ORDER: ReadonlyArray<SampleModalityBucket> = [
  'text', 'table', 'formula', 'figure', 'audio', 'video',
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

export interface PartitionKgBatchesOptions<TSource extends SamplableSource = SamplableSource> {
  sources?: ReadonlyArray<TSource>;
  anchorsById?: ReadonlyMap<string, SamplableAnchor>;
  targetBatchSize?: number;
  maxBatchSize?: number;
  maxBatches?: number;
}

const hasTextField = (obj: Record<string, unknown> | null | undefined, key: string): boolean =>
  Boolean(obj && typeof obj[key] === 'string' && (obj[key] as string).trim().length > 0);

function groupByKey<T>(items: ReadonlyArray<T>, getKey: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const k = getKey(item);
    let arr = map.get(k);
    if (!arr) {
      arr = [];
      map.set(k, arr);
    }
    arr.push(item);
  }
  return map;
}

function drainQueuesRoundRobin<T>(
  queues: ReadonlyArray<ReadonlyArray<T>>,
  limit: number,
  maxRounds = Number.POSITIVE_INFINITY,
): T[] {
  const out: T[] = [];
  for (let round = 0; out.length < limit && round < maxRounds; round++) {
    let added = false;
    for (const q of queues) {
      if (round < q.length) {
        out.push(q[round]!);
        added = true;
        if (out.length >= limit) break;
      }
    }
    if (!added) break;
  }
  return out;
}

/** Classifies a slice into one of the 6 canonical content/modality buckets. */
export function classifySliceModalityBucket(
  slice: SamplableSlice,
  source?: SamplableSource | null,
  anchor?: SamplableAnchor | null,
): SampleModalityBucket {
  const anchorKind = (slice.anchorKind ?? anchor?.anchorKind ?? '').toString().toLowerCase();
  const payload =
    slice.structuredPayload ?? slice.structuredPayloadJson ??
    anchor?.structuredPayload ?? anchor?.structuredPayloadJson ?? null;
  const effModality = (source?.modality ?? slice.modality ?? '').toString().toLowerCase();
  const method = (slice.method ?? '').toString().toLowerCase();
  const locator = (slice.locator ?? '').toString();

  if (
    anchorKind === 'table' ||
    hasTextField(payload, 'markdownTable') ||
    (/\btable\b|表格/i.test(locator) && /\|.+\|/.test(slice.rawQuote ?? slice.summary ?? ''))
  ) return 'table';
  if (anchorKind === 'formula' || hasTextField(payload, 'latex')) return 'formula';
  if (
    anchorKind === 'figure' || anchorKind === 'image_region' || Boolean(slice.regionId) ||
    method === 'image_region' || hasTextField(payload, 'figureCaption') || effModality === 'image'
  ) return 'figure';
  if (
    anchorKind === 'audio_segment' || anchorKind === 'audio_event' ||
    Boolean(slice.audioRangeSec || slice.audioRangeJson) ||
    method === 'audio_window' || effModality === 'audio'
  ) return 'audio';
  if (
    anchorKind === 'video_keyframe' || Boolean(slice.keyframeId) ||
    Boolean(slice.videoRangeSec || slice.videoRangeJson) ||
    method === 'video_clip' || effModality === 'video'
  ) return 'video';
  return 'text';
}

function resolveSourcesList<TSource extends SamplableSource>(
  sources: ReadonlyArray<TSource> | undefined,
  slices: ReadonlyArray<SamplableSlice>,
  includeExcluded = false,
): SamplableSource[] {
  const active: SamplableSource[] = [];
  const seen = new Set<string>();
  const excluded = new Set<string>();

  for (const src of sources ?? []) {
    if (!includeExcluded && (src.isStagedPreset || src.included === false)) {
      excluded.add(src.id);
      continue;
    }
    if (!seen.has(src.id)) {
      seen.add(src.id);
      active.push(includeExcluded
        ? { id: src.id, title: src.title, modality: src.modality, included: true, isStagedPreset: false }
        : src);
    }
  }
  for (const sl of slices) {
    if (!sl.sourceId || seen.has(sl.sourceId) || excluded.has(sl.sourceId)) continue;
    seen.add(sl.sourceId);
    active.push({ id: sl.sourceId, title: sl.sourceId, modality: sl.modality ?? 'document', included: true, isStagedPreset: false });
  }
  return active;
}

function interleaveByModality<TSlice extends SamplableSlice>(
  sourceSlices: ReadonlyArray<TSlice>,
  source: SamplableSource | undefined,
  anchorsById: ReadonlyMap<string, SamplableAnchor> | undefined,
): TSlice[] {
  if (sourceSlices.length <= 1) return [...sourceSlices];
  const buckets = groupByKey(sourceSlices, (sl) =>
    classifySliceModalityBucket(sl, source, sl.anchorId ? anchorsById?.get(sl.anchorId) : undefined),
  );
  const queues = MODALITY_ROTATION_ORDER.map((b) => buckets.get(b)).filter((q): q is TSlice[] => Boolean(q?.length));
  return queues.length <= 1 ? [...sourceSlices] : drainQueuesRoundRobin(queues, sourceSlices.length);
}

/** Deterministic round-robin stratified sampler across active sources and modalities. */
export function sampleSlicesBalancedAcrossSources<
  TSlice extends SamplableSlice,
  TSource extends SamplableSource = SamplableSource,
>(input: BalancedSampleInput<TSlice, TSource>): TSlice[] {
  const { slices, sources, maxSlices, maxPerSource, anchorsById } = input;
  if (slices.length === 0 || maxSlices <= 0) return [];

  const activeSources = resolveSourcesList(sources, slices);
  const rawBySource = groupByKey(slices, (sl) => sl.sourceId);
  const queues = activeSources
    .map((src) => {
      const list = rawBySource.get(src.id);
      return list?.length ? interleaveByModality(list, src, anchorsById) : null;
    })
    .filter((q): q is TSlice[] => q !== null);
  if (queues.length === 0) return [];

  const effectiveLimit = Math.max(maxSlices, queues.length);
  const perSourceCap =
    typeof maxPerSource === 'number' && Number.isFinite(maxPerSource) && maxPerSource > 0
      ? Math.floor(maxPerSource)
      : Number.POSITIVE_INFINITY;
  return drainQueuesRoundRobin(queues, effectiveLimit, perSourceCap);
}

/** Builds a compact 1-line-per-source coverage inventory across active sources. */
export function buildSourceCoverageManifest(
  sources: ReadonlyArray<SamplableSource>,
  slices: ReadonlyArray<SamplableSlice>,
  opts?: CoverageManifestOptions,
): string {
  const activeSources = resolveSourcesList(sources, slices);
  if (activeSources.length === 0) return '';
  const bySource = groupByKey(slices, (sl) => sl.sourceId);

  return activeSources
    .map((src) => {
      const srcSlices = bySource.get(src.id) ?? [];
      const counts: Record<SampleModalityBucket, number> = { text: 0, table: 0, formula: 0, figure: 0, audio: 0, video: 0 };
      for (const sl of srcSlices) {
        const anchor = sl.anchorId ? opts?.anchorsById?.get(sl.anchorId) : undefined;
        counts[classifySliceModalityBucket(sl, src, anchor)] += 1;
      }
      const breakdown = MODALITY_ROTATION_ORDER.filter((b) => counts[b] > 0).map((b) => `${b}=${counts[b]}`).join(', ') || 'none';
      return `- Source [${src.id}] | "${(src.title ?? src.id).trim() || src.id}" | modality=${(src.modality ?? 'document').toString()} | slices=${srcSlices.length} (${breakdown})`;
    })
    .join('\n');
}

/** Source-interleaved adaptive batching for `kg-extractor-resolver` (default 8 slices/batch). */
export function partitionBalancedKgBatches<
  TSlice extends SamplableSlice,
  TSource extends SamplableSource = SamplableSource,
>(slices: ReadonlyArray<TSlice>, opts?: PartitionKgBatchesOptions<TSource>): TSlice[][] {
  if (slices.length === 0) return [];

  const allSources = resolveSourcesList(opts?.sources, slices, true);
  const DEFAULT_SIZE = 8;
  const total = slices.length;
  const reqTarget = opts?.targetBatchSize && opts.targetBatchSize > 0 ? Math.floor(opts.targetBatchSize) : null;
  const hasMax = typeof opts?.maxBatchSize === 'number' && opts.maxBatchSize > 0;
  const maxBatchSize = hasMax ? Math.floor(opts!.maxBatchSize!) : (reqTarget ?? DEFAULT_SIZE);
  const targetSize = reqTarget !== null
    ? (hasMax ? Math.min(reqTarget, maxBatchSize) : reqTarget)
    : total <= DEFAULT_SIZE ? total : Math.min(DEFAULT_SIZE, maxBatchSize);

  let numBatches = Math.max(1, Math.ceil(total / Math.max(1, targetSize)));
  if (opts?.maxBatches && opts.maxBatches > 0 && numBatches > opts.maxBatches) {
    const capped = Math.floor(opts.maxBatches);
    if (!hasMax || Math.ceil(total / capped) <= maxBatchSize) numBatches = capped;
  }

  const bySource = groupByKey(slices, (sl) => sl.sourceId);
  const rawBuckets: TSlice[][] = Array.from({ length: numBatches }, () => []);
  let cursor = 0;
  for (const src of allSources) {
    const list = bySource.get(src.id);
    if (!list?.length) continue;
    for (const sl of interleaveByModality(list, src, opts?.anchorsById)) {
      rawBuckets[cursor % numBatches]!.push(sl);
      cursor += 1;
    }
  }

  return rawBuckets
    .filter((b) => b.length > 0)
    .map((bucket) =>
      sampleSlicesBalancedAcrossSources({
        slices: bucket,
        sources: allSources,
        maxSlices: bucket.length,
        anchorsById: opts?.anchorsById,
      }),
    );
}

/** Balances KG nodes or edges round-robin across active sources (cross-source bridges first). */
export function orderGraphItemsBalancedAcrossSources<
  TItem extends { id: string; sourceIds: ReadonlyArray<string> },
>(items: ReadonlyArray<TItem>, sources: ReadonlyArray<SamplableSource>, maxItems?: number): TItem[] {
  if (items.length === 0) return [];

  const activeOrder: string[] = [];
  const seen = new Set<string>();
  const addSid = (sid: string) => {
    if (sid && !seen.has(sid)) {
      seen.add(sid);
      activeOrder.push(sid);
    }
  };
  for (const s of sources) if (!s.isStagedPreset && s.included !== false) addSid(s.id);
  for (const item of items) for (const sid of item.sourceIds) addSid(sid);

  const crossQueues = new Map<string, TItem[]>(activeOrder.map((sid) => [sid, []]));
  const singleQueues = new Map<string, TItem[]>(activeOrder.map((sid) => [sid, []]));
  const unanchored: TItem[] = [];

  for (const item of items) {
    const validSids = item.sourceIds.filter((sid) => seen.has(sid));
    if (validSids.length === 0) {
      unanchored.push(item);
      continue;
    }
    const target = validSids.length >= 2 ? crossQueues : singleQueues;
    let chosen = validSids[0]!;
    let minLen = target.get(chosen)?.length ?? 0;
    for (let i = 1; i < validSids.length; i++) {
      const len = target.get(validSids[i]!)?.length ?? 0;
      if (len < minLen) {
        chosen = validSids[i]!;
        minLen = len;
      }
    }
    target.get(chosen)!.push(item);
  }

  const limit =
    typeof maxItems === 'number' && Number.isFinite(maxItems) && maxItems > 0
      ? Math.max(Math.floor(maxItems), activeOrder.length)
      : items.length;
  const merged = activeOrder.map((sid) => [...crossQueues.get(sid)!, ...singleQueues.get(sid)!]);
  const result = drainQueuesRoundRobin(merged, limit);
  for (const item of unanchored) {
    if (result.length >= limit) break;
    result.push(item);
  }
  return result;
}
