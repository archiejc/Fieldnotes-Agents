import type {
  DataSlice,
  ProjectSource,
  SliceContentCategory,
  SourceModality,
} from './data';

export type Stage01CategoryCounts = {
  all: number;
  text: number;
  table: number;
  formula: number;
  image: number;
  audio: number;
  video: number;
};

export interface Stage01FilterCriteria {
  sourceFilterId: string | null;
  modalityFilter: SourceModality | null;
  contentCategoryFilter: SliceContentCategory | null;
  signalFilterId: string | null;
  activeThemeSlug: string;
  searchQuery?: string;
}

const ANCHOR_CATEGORY_MAP: Record<string, SliceContentCategory> = {
  formula: 'formula',
  table: 'table',
  figure: 'image',
  image_region: 'image',
  audio_segment: 'audio',
  speaker_turn: 'audio',
  audio_event: 'audio',
  video_keyframe: 'video',
};

const TEXT_ANCHOR_KINDS = new Set(['paragraph', 'footnote', 'heading', 'raw_text']);

const nonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function hasExplicitCriteria(c: Stage01FilterCriteria): boolean {
  return Boolean(
    c.sourceFilterId ||
      c.modalityFilter ||
      c.contentCategoryFilter ||
      c.signalFilterId ||
      (c.activeThemeSlug && c.activeThemeSlug !== 'all') ||
      (c.searchQuery ?? '').trim().length > 0,
  );
}

export function classifySliceForStage01(
  slice: DataSlice,
  source?: ProjectSource | null,
): SliceContentCategory {
  const payload = slice.structuredPayload as Record<string, unknown> | null | undefined;
  const kind = slice.anchorKind;
  if (kind && ANCHOR_CATEGORY_MAP[kind]) return ANCHOR_CATEGORY_MAP[kind]!;

  if (nonEmptyStr(payload?.latex)) return 'formula';
  if (nonEmptyStr(payload?.markdownTable)) return 'table';
  if (kind && TEXT_ANCHOR_KINDS.has(kind)) return 'text';

  if (nonEmptyStr(payload?.figureCaption) || nonEmptyStr(payload?.cropUri) || Boolean(slice.regionId)) {
    return 'image';
  }
  if (slice.keyframeId || slice.videoRangeSec) return 'video';
  if (slice.audioRangeSec) return 'audio';
  if (source?.modality === 'image' || source?.modality === 'audio' || source?.modality === 'video') {
    return source.modality;
  }
  return 'text';
}

export function computeStage01CategoryCounts(
  slices: ReadonlyArray<DataSlice>,
  sources: ReadonlyArray<ProjectSource>,
  sourceFilterId?: string | null,
): Stage01CategoryCounts {
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const counts: Stage01CategoryCounts = {
    all: 0, text: 0, table: 0, formula: 0, image: 0, audio: 0, video: 0,
  };
  for (const slice of slices) {
    if (sourceFilterId && slice.sourceId !== sourceFilterId) continue;
    counts.all += 1;
    counts[classifySliceForStage01(slice, sourceById.get(slice.sourceId))] += 1;
  }
  return counts;
}

export function filterStage01Slices(
  slices: ReadonlyArray<DataSlice>,
  sources: ReadonlyArray<ProjectSource>,
  criteria: Stage01FilterCriteria,
): DataSlice[] {
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const query = (criteria.searchQuery ?? '').trim().toLowerCase();
  const signalTarget = criteria.signalFilterId?.trim().toLowerCase() ?? '';
  const hasFilter = hasExplicitCriteria(criteria);

  return slices.filter((slice) => {
    const src = sourceById.get(slice.sourceId);
    if (!hasFilter && !slice.focused) return false;
    if (criteria.sourceFilterId && slice.sourceId !== criteria.sourceFilterId) return false;
    if (criteria.modalityFilter && src?.modality !== criteria.modalityFilter) return false;
    if (criteria.contentCategoryFilter && classifySliceForStage01(slice, src) !== criteria.contentCategoryFilter) {
      return false;
    }
    if (signalTarget && !slice.signals.some((s) => s.trim().toLowerCase() === signalTarget)) {
      return false;
    }
    if (criteria.activeThemeSlug && criteria.activeThemeSlug !== 'all' && !slice.themes.includes(criteria.activeThemeSlug)) {
      return false;
    }
    if (query) {
      const payload = slice.structuredPayload as Record<string, unknown> | null | undefined;
      const haystack = [
        slice.id, slice.headline, slice.summary, slice.rawQuote ?? '',
        slice.locator, slice.boundary, src?.title ?? '', ...slice.signals,
        typeof payload?.latex === 'string' ? payload.latex : '',
        typeof payload?.markdownTable === 'string' ? payload.markdownTable : '',
        typeof payload?.figureCaption === 'string' ? payload.figureCaption : '',
      ].join(' ').toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

export function reconcileSlicesAfterLiveUpdate(
  slices: ReadonlyArray<DataSlice>,
  sources: ReadonlyArray<ProjectSource>,
  criteria: Stage01FilterCriteria,
): {
  reconciledSlices: DataSlice[];
  visibleSlices: DataSlice[];
  counts: Stage01CategoryCounts;
  filteredEmptyWithData: boolean;
} {
  const hasFilter = hasExplicitCriteria(criteria);
  const visibleSlices = filterStage01Slices(slices, sources, criteria);
  const visibleSet = new Set(visibleSlices.map((s) => s.id));
  const reconciledSlices = slices.map((s) => ({
    ...s,
    focused: hasFilter ? visibleSet.has(s.id) : true,
  }));
  const counts = computeStage01CategoryCounts(reconciledSlices, sources, criteria.sourceFilterId);
  return {
    reconciledSlices,
    visibleSlices,
    counts,
    filteredEmptyWithData: reconciledSlices.length > 0 && visibleSlices.length === 0,
  };
}

export function resolveSourceParserProvenance(
  sourceId: string,
  slices: ReadonlyArray<DataSlice>,
): string | null {
  for (const sl of slices) {
    if (sl.sourceId !== sourceId) continue;
    const payload = sl.structuredPayload as Record<string, unknown> | null | undefined;
    const raw =
      (nonEmptyStr(payload?.parserMode) && payload.parserMode.trim()) ||
      (nonEmptyStr(payload?.parserProvenance) && payload.parserProvenance.trim()) ||
      '';
    if (raw) return raw;
  }
  return null;
}
