import {
  CASE_04_THEMES,
  SLICE_FOCUS_THEMES,
  type DataSlice,
  type ProjectSource,
  type ProjectThemeItem,
  type SliceFocusThemeId,
  type SourceModality,
} from './data';

/**
 * Schema-free Stage 01 clustering dimensions:
 * - 'signals': recurring phrases / anchors spotted across raw slices BEFORE any ontology is defined
 * - 'themes': emergent cross-source themes discovered during ingestion
 */
export type DistributionMode = 'signals' | 'themes';

export interface ModalityBreakdown {
  modality: SourceModality;
  count: number;
  focusedCount: number;
}

export interface DistributionClusterItem {
  id: string;
  label: string;
  kind: DistributionMode;
  themeId?: Exclude<SliceFocusThemeId, 'all'>;
  themeSlug?: string;
  takeaway?: string;
  description?: string;
  totalCount: number;
  focusedCount: number;
  shareOfPool: number; // 0..1 ratio against active slice pool
  modalityCount: number;
  isHighDensity: boolean;
  sliceIds: string[];
  byModality: ModalityBreakdown[];
}

export interface SliceDistributionResult {
  mode: DistributionMode;
  poolSize: number;
  items: DistributionClusterItem[];
  peakCluster: DistributionClusterItem | null;
}

const MODALITY_ORDER: ReadonlyArray<SourceModality> = ['document', 'audio', 'image', 'video'];

function isPresetThemeSlug(slug: string): slug is Exclude<SliceFocusThemeId, 'all'> {
  return slug === 'contradiction' || slug === 'mobility' || slug === 'hardware';
}

function slugifySignal(label: string): string {
  return `sig-${label
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-|-$/g, '')}`;
}

function buildClusterItem(params: {
  id: string;
  label: string;
  kind: DistributionMode;
  themeId?: Exclude<SliceFocusThemeId, 'all'>;
  themeSlug?: string;
  takeaway?: string;
  description?: string;
  matchedSlices: DataSlice[];
  poolSize: number;
  sourceModalityMap: Map<string, SourceModality>;
}): DistributionClusterItem {
  const {
    id,
    label,
    kind,
    themeId,
    themeSlug,
    takeaway,
    description,
    matchedSlices,
    poolSize,
    sourceModalityMap,
  } = params;

  const byModality: ModalityBreakdown[] = MODALITY_ORDER.map((modality) => {
    const inModality = matchedSlices.filter(
      (sl) => sourceModalityMap.get(sl.sourceId) === modality,
    );
    return {
      modality,
      count: inModality.length,
      focusedCount: inModality.filter((sl) => sl.focused).length,
    };
  }).filter((entry) => entry.count > 0);

  const totalCount = matchedSlices.length;
  const focusedCount = matchedSlices.filter((sl) => sl.focused).length;
  const shareOfPool = poolSize > 0 ? totalCount / poolSize : 0;
  const modalityCount = byModality.length;

  return {
    id,
    label,
    kind,
    themeId,
    ...(themeSlug !== undefined ? { themeSlug } : {}),
    ...(takeaway !== undefined ? { takeaway } : {}),
    ...(description !== undefined ? { description } : {}),
    totalCount,
    focusedCount,
    shareOfPool,
    modalityCount,
    isHighDensity: false,
    sliceIds: matchedSlices.map((sl) => sl.id),
    byModality,
  };
}

export function computeSliceDistribution(params: {
  sources: ReadonlyArray<ProjectSource>;
  slices: ReadonlyArray<DataSlice>;
  sourceFilterId: string | null;
  modalityFilter?: SourceModality | null;
  mode: DistributionMode;
  projectThemes?: ReadonlyArray<
    Pick<ProjectThemeItem, 'slug' | 'label'> & {
      id?: string;
      takeaway?: string;
      description?: string;
    }
  >;
}): SliceDistributionResult {
  const {
    sources,
    slices,
    sourceFilterId,
    modalityFilter = null,
    mode,
    projectThemes,
  } = params;

  const sourceModalityMap = new Map<string, SourceModality>(
    sources.map((s) => [s.id, s.modality]),
  );

  const poolSlices = slices.filter((sl) => {
    if (modalityFilter && sourceModalityMap.get(sl.sourceId) !== modalityFilter) {
      return false;
    }
    if (sourceFilterId && sl.sourceId !== sourceFilterId) {
      return false;
    }
    return true;
  });

  const poolSize = poolSlices.length;

  let items: DistributionClusterItem[] = [];

  if (mode === 'themes') {
    if (projectThemes && projectThemes.length > 0) {
      items = projectThemes
        .map((theme) => {
          const matchedSlices = poolSlices.filter(
            (sl) =>
              sl.themes.includes(theme.slug) ||
              (theme.id ? sl.themes.includes(theme.id) : false),
          );
          return buildClusterItem({
            id: theme.slug,
            label: theme.label,
            kind: 'themes',
            themeId: isPresetThemeSlug(theme.slug) ? theme.slug : undefined,
            themeSlug: theme.slug,
            takeaway: theme.takeaway,
            description: theme.description,
            matchedSlices,
            poolSize,
            sourceModalityMap,
          });
        })
        .filter((item) => item.totalCount > 0);
    } else {
      const case04TakeawayMap = new Map(CASE_04_THEMES.map((t) => [t.slug, t.takeaway]));
      const themes = SLICE_FOCUS_THEMES.filter(
        (t): t is { id: Exclude<SliceFocusThemeId, 'all'>; label: string; description: string } =>
          t.id !== 'all',
      );
      const knownSlugs = new Set<string>(themes.map((t) => t.id));

      const presetItems = themes.map((theme) => {
        const matchedSlices = poolSlices.filter((sl) => sl.themes.includes(theme.id));
        return buildClusterItem({
          id: theme.id,
          label: theme.label,
          kind: 'themes',
          themeId: theme.id,
          themeSlug: theme.id,
          takeaway: case04TakeawayMap.get(theme.id),
          description: theme.description,
          matchedSlices,
          poolSize,
          sourceModalityMap,
        });
      });

      const extraSlugs = new Set<string>();
      for (const sl of poolSlices) {
        for (const t of sl.themes) {
          if (t && t !== 'all' && !knownSlugs.has(t)) {
            extraSlugs.add(t);
          }
        }
      }
      const dynamicItems = Array.from(extraSlugs).map((slug) => {
        const matchedSlices = poolSlices.filter((sl) => sl.themes.includes(slug));
        return buildClusterItem({
          id: slug,
          label: slug,
          kind: 'themes',
          themeSlug: slug,
          matchedSlices,
          poolSize,
          sourceModalityMap,
        });
      });

      items = [...presetItems, ...dynamicItems].filter((item) => item.totalCount > 0);
    }
  } else {
    // Schema-free signal aggregation purely from ingestion-extracted slice.signals
    const signalGroups = new Map<string, { label: string; slices: DataSlice[] }>();
    for (const sl of poolSlices) {
      for (const rawSignal of sl.signals) {
        const label = rawSignal.trim();
        if (!label) continue;
        const key = slugifySignal(label);
        const existing = signalGroups.get(key);
        if (existing) {
          if (!existing.slices.some((s) => s.id === sl.id)) {
            existing.slices.push(sl);
          }
        } else {
          signalGroups.set(key, { label, slices: [sl] });
        }
      }
    }

    items = Array.from(signalGroups.entries())
      .map(([id, entry]) =>
        buildClusterItem({
          id,
          label: entry.label,
          kind: 'signals',
          matchedSlices: entry.slices,
          poolSize,
          sourceModalityMap,
        }),
      )
      .filter((item) => item.totalCount > 0);
  }

  // Sort descending by total slice density, then by cross-modal breadth, then alphabetically
  items.sort((a, b) => {
    if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
    if (b.modalityCount !== a.modalityCount) return b.modalityCount - a.modalityCount;
    return a.label.localeCompare(b.label);
  });

  // Mark standout high-density clusters (cross-modal breadth in overview; peak count in modality drill-down)
  const minCount = items.at(-1)?.totalCount ?? 0;
  const maxCount = items[0]?.totalCount ?? 0;
  items = items.map((item, idx) => {
    const hasSpread = maxCount > minCount;
    const isTopTier = idx < Math.max(1, Math.floor(items.length / 2));
    const qualifies = modalityFilter
      ? item.totalCount >= 2 && (hasSpread ? item.totalCount === maxCount : idx === 0)
      : item.shareOfPool >= 0.4 && item.modalityCount >= 3 && isTopTier;
    return {
      ...item,
      isHighDensity: qualifies,
    };
  });

  return {
    mode,
    poolSize,
    items,
    peakCluster: items[0] ?? null,
  };
}
