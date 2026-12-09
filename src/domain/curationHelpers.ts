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

/**
 * Classifies a DataSlice into the Stage 01 explicit content categories:
 * - `paragraph` / `footnote` / `heading` / `raw_text` -> `'text'`
 * - `table` (or `structuredPayload.markdownTable`) -> `'table'`
 * - `formula` (or `structuredPayload.latex`) -> `'formula'`
 * - `figure` / `image_region` (or `structuredPayload.figureCaption`/`cropUri` or image modality) -> `'image'`
 * - `audio_segment` / `speaker_turn` / `audio_event` (or audio modality) -> `'audio'`
 * - `video_keyframe` (or video modality) -> `'video'`
 */
export function classifySliceForStage01(
  slice: DataSlice,
  source?: ProjectSource | null,
): SliceContentCategory {
  const payload = slice.structuredPayload as Record<string, unknown> | null | undefined;
  const kind = slice.anchorKind;

  if (kind === 'formula') return 'formula';
  if (kind === 'table') return 'table';
  if (kind === 'figure' || kind === 'image_region') return 'image';
  if (kind === 'audio_segment' || kind === 'speaker_turn' || kind === 'audio_event') {
    return 'audio';
  }
  if (kind === 'video_keyframe') return 'video';
  if (kind === 'paragraph' || kind === 'footnote' || kind === 'heading' || kind === 'raw_text') {
    // Allow explicit structured payload fallback if a formula/table was stored under paragraph/raw_text
    if (typeof payload?.latex === 'string' && payload.latex.trim().length > 0) return 'formula';
    if (typeof payload?.markdownTable === 'string' && payload.markdownTable.trim().length > 0) {
      return 'table';
    }
    return 'text';
  }

  // Fallback when anchorKind is absent (legacy or synthetic slices)
  if (typeof payload?.latex === 'string' && payload.latex.trim().length > 0) return 'formula';
  if (typeof payload?.markdownTable === 'string' && payload.markdownTable.trim().length > 0) {
    return 'table';
  }
  if (
    (typeof payload?.figureCaption === 'string' && payload.figureCaption.trim().length > 0) ||
    (typeof payload?.cropUri === 'string' && payload.cropUri.trim().length > 0) ||
    Boolean(slice.regionId)
  ) {
    return 'image';
  }
  if (slice.keyframeId || slice.videoRangeSec) return 'video';
  if (slice.audioRangeSec) return 'audio';

  if (source?.modality === 'image') return 'image';
  if (source?.modality === 'audio') return 'audio';
  if (source?.modality === 'video') return 'video';

  return 'text';
}

/**
 * Computes live counts across all Stage 01 categories (`all`, `text`, `table`, `formula`, `image`, `audio`, `video`).
 */
export function computeStage01CategoryCounts(
  slices: ReadonlyArray<DataSlice>,
  sources: ReadonlyArray<ProjectSource>,
  sourceFilterId?: string | null,
): Stage01CategoryCounts {
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const counts: Stage01CategoryCounts = {
    all: 0,
    text: 0,
    table: 0,
    formula: 0,
    image: 0,
    audio: 0,
    video: 0,
  };

  for (const slice of slices) {
    if (sourceFilterId && slice.sourceId !== sourceFilterId) continue;
    counts.all += 1;
    const cat = classifySliceForStage01(slice, sourceById.get(slice.sourceId));
    counts[cat] += 1;
  }

  return counts;
}

export interface Stage01FilterCriteria {
  sourceFilterId: string | null;
  modalityFilter: SourceModality | null;
  contentCategoryFilter: SliceContentCategory | null;
  signalFilterId: string | null;
  activeThemeSlug: string;
  searchQuery?: string;
}

/**
 * Filters Stage 01 slices deterministically against active filter state + keyword search.
 * Solves P2-3: never relies solely on stale `focused` flags when live SSE/upload updates arrive,
 * while still honoring explicit user slice exclusion (`focused === false`) when no filter conflict exists.
 */
export function filterStage01Slices(
  slices: ReadonlyArray<DataSlice>,
  sources: ReadonlyArray<ProjectSource>,
  criteria: Stage01FilterCriteria,
): DataSlice[] {
  const sourceById = new Map(sources.map((s) => [s.id, s]));
  const query = (criteria.searchQuery ?? '').trim().toLowerCase();
  const hasExplicitFilter = Boolean(
    criteria.sourceFilterId ||
      criteria.modalityFilter ||
      criteria.contentCategoryFilter ||
      criteria.signalFilterId ||
      (criteria.activeThemeSlug && criteria.activeThemeSlug !== 'all') ||
      query.length > 0,
  );

  return slices.filter((slice) => {
    const src = sourceById.get(slice.sourceId);

    // When explicit filters are active, evaluate directly against live slice attributes
    // so newly uploaded or SSE-hydrated slices match immediately (P2-3 fix).
    if (!hasExplicitFilter && !slice.focused) {
      return false;
    }

    if (criteria.sourceFilterId && slice.sourceId !== criteria.sourceFilterId) {
      return false;
    }

    if (criteria.modalityFilter && src?.modality !== criteria.modalityFilter) {
      return false;
    }

    if (criteria.contentCategoryFilter) {
      const cat = classifySliceForStage01(slice, src);
      if (cat !== criteria.contentCategoryFilter) return false;
    }

    if (criteria.signalFilterId) {
      const target = criteria.signalFilterId.trim().toLowerCase();
      const matchedSignal = slice.signals.some((s) => s.trim().toLowerCase() === target);
      if (!matchedSignal) return false;
    }

    if (criteria.activeThemeSlug && criteria.activeThemeSlug !== 'all') {
      const matchedTheme = slice.themes.includes(criteria.activeThemeSlug);
      if (!matchedTheme) return false;
    }

    if (query.length > 0) {
      const payload = slice.structuredPayload as Record<string, unknown> | null | undefined;
      const haystack = [
        slice.id,
        slice.headline,
        slice.summary,
        slice.rawQuote ?? '',
        slice.locator,
        slice.boundary,
        src?.title ?? '',
        ...slice.signals,
        typeof payload?.latex === 'string' ? payload.latex : '',
        typeof payload?.markdownTable === 'string' ? payload.markdownTable : '',
        typeof payload?.figureCaption === 'string' ? payload.figureCaption : '',
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }

    return true;
  });
}

/**
 * Reconciles incoming slices after an upload or SSE hydration update while a filter may be active (P2-3).
 * Ensures all newly added slices have `focused` synchronized with the active filter predicate,
 * and reports whether the current filter combination now yields 0 results despite non-empty slices.
 */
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
  const hasExplicitFilter = Boolean(
    criteria.sourceFilterId ||
      criteria.modalityFilter ||
      criteria.contentCategoryFilter ||
      criteria.signalFilterId ||
      (criteria.activeThemeSlug && criteria.activeThemeSlug !== 'all') ||
      (criteria.searchQuery ?? '').trim().length > 0,
  );

  const visibleSlices = filterStage01Slices(slices, sources, criteria);
  const visibleSet = new Set(visibleSlices.map((s) => s.id));
  const reconciledSlices = hasExplicitFilter
    ? slices.map((s) => ({ ...s, focused: visibleSet.has(s.id) }))
    : slices.map((s) => ({ ...s, focused: true }));

  const counts = computeStage01CategoryCounts(
    reconciledSlices,
    sources,
    criteria.sourceFilterId,
  );

  return {
    reconciledSlices,
    visibleSlices,
    counts,
    filteredEmptyWithData: reconciledSlices.length > 0 && visibleSlices.length === 0,
  };
}

/**
 * Resolves the dominant parser provenance badge for a source document (shown once per paper on the left rail).
 */
export function resolveSourceParserProvenance(
  sourceId: string,
  slices: ReadonlyArray<DataSlice>,
): string | null {
  const sourceSlices = slices.filter((sl) => sl.sourceId === sourceId);
  for (const sl of sourceSlices) {
    const payload = sl.structuredPayload as Record<string, unknown> | null | undefined;
    const raw =
      (typeof payload?.parserMode === 'string' && payload.parserMode.trim()) ||
      (typeof payload?.parserProvenance === 'string' && payload.parserProvenance.trim()) ||
      '';
    if (raw) return raw;
  }
  return null;
}
