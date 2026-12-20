import {
  CASE_04_THEMES,
  SLICE_FOCUS_THEMES,
  type DataSlice,
  type ProjectSource,
  type ProjectThemeItem,
  type SliceFocusThemeId,
  type SourceModality,
} from './data';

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
  shareOfPool: number;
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
const PRESET_THEME_SLUGS = new Set<string>(['contradiction', 'mobility', 'hardware']);

const isPresetThemeSlug = (slug: string): slug is Exclude<SliceFocusThemeId, 'all'> =>
  PRESET_THEME_SLUGS.has(slug);

const slugifySignal = (label: string): string =>
  `sig-${label.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-|-$/g, '')}`;

function buildClusterItem(
  base: Pick<DistributionClusterItem, 'id' | 'label' | 'kind' | 'themeId' | 'themeSlug' | 'takeaway' | 'description'>,
  matchedSlices: DataSlice[],
  poolSize: number,
  sourceModalityMap: Map<string, SourceModality>,
): DistributionClusterItem {
  const byModality: ModalityBreakdown[] = [];
  for (const modality of MODALITY_ORDER) {
    const inModality = matchedSlices.filter((sl) => sourceModalityMap.get(sl.sourceId) === modality);
    if (inModality.length > 0) {
      byModality.push({
        modality,
        count: inModality.length,
        focusedCount: inModality.filter((sl) => sl.focused).length,
      });
    }
  }
  const totalCount = matchedSlices.length;
  return {
    id: base.id,
    label: base.label,
    kind: base.kind,
    themeId: base.themeId,
    ...(base.themeSlug !== undefined ? { themeSlug: base.themeSlug } : {}),
    ...(base.takeaway !== undefined ? { takeaway: base.takeaway } : {}),
    ...(base.description !== undefined ? { description: base.description } : {}),
    totalCount,
    focusedCount: matchedSlices.filter((sl) => sl.focused).length,
    shareOfPool: poolSize > 0 ? totalCount / poolSize : 0,
    modalityCount: byModality.length,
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
    Pick<ProjectThemeItem, 'slug' | 'label'> & { id?: string; takeaway?: string; description?: string }
  >;
}): SliceDistributionResult {
  const { sources, slices, sourceFilterId, modalityFilter = null, mode, projectThemes } = params;
  const sourceModalityMap = new Map(sources.map((s) => [s.id, s.modality]));
  const poolSlices = slices.filter(
    (sl) =>
      (!modalityFilter || sourceModalityMap.get(sl.sourceId) === modalityFilter) &&
      (!sourceFilterId || sl.sourceId === sourceFilterId),
  );
  const poolSize = poolSlices.length;
  let items: DistributionClusterItem[];

  if (mode === 'themes') {
    if (projectThemes && projectThemes.length > 0) {
      items = projectThemes.map((theme) =>
        buildClusterItem(
          {
            id: theme.slug,
            label: theme.label,
            kind: 'themes',
            themeId: isPresetThemeSlug(theme.slug) ? theme.slug : undefined,
            themeSlug: theme.slug,
            takeaway: theme.takeaway,
            description: theme.description,
          },
          poolSlices.filter((sl) => sl.themes.includes(theme.slug) || (theme.id ? sl.themes.includes(theme.id) : false)),
          poolSize,
          sourceModalityMap,
        ),
      );
    } else {
      const takeawayMap = new Map(CASE_04_THEMES.map((t) => [t.slug, t.takeaway]));
      const presetDefs = SLICE_FOCUS_THEMES.filter(
        (t): t is { id: Exclude<SliceFocusThemeId, 'all'>; label: string; description: string } => t.id !== 'all',
      );
      const knownSlugs = new Set<string>(presetDefs.map((t) => t.id));
      const extraSlugs = new Set<string>();
      for (const sl of poolSlices) {
        for (const t of sl.themes) {
          if (t && t !== 'all' && !knownSlugs.has(t)) extraSlugs.add(t);
        }
      }
      items = [
        ...presetDefs.map((theme) =>
          buildClusterItem(
            {
              id: theme.id,
              label: theme.label,
              kind: 'themes',
              themeId: theme.id,
              themeSlug: theme.id,
              takeaway: takeawayMap.get(theme.id),
              description: theme.description,
            },
            poolSlices.filter((sl) => sl.themes.includes(theme.id)),
            poolSize,
            sourceModalityMap,
          ),
        ),
        ...Array.from(extraSlugs).map((slug) =>
          buildClusterItem(
            { id: slug, label: slug, kind: 'themes', themeSlug: slug },
            poolSlices.filter((sl) => sl.themes.includes(slug)),
            poolSize,
            sourceModalityMap,
          ),
        ),
      ];
    }
  } else {
    const groups = new Map<string, { label: string; slices: DataSlice[] }>();
    for (const sl of poolSlices) {
      for (const raw of sl.signals) {
        const label = raw.trim();
        if (!label) continue;
        const key = slugifySignal(label);
        const existing = groups.get(key);
        if (existing) {
          if (!existing.slices.some((s) => s.id === sl.id)) existing.slices.push(sl);
        } else {
          groups.set(key, { label, slices: [sl] });
        }
      }
    }
    items = Array.from(groups.entries()).map(([id, entry]) =>
      buildClusterItem({ id, label: entry.label, kind: 'signals' }, entry.slices, poolSize, sourceModalityMap),
    );
  }

  items = items
    .filter((item) => item.totalCount > 0)
    .sort((a, b) => b.totalCount - a.totalCount || b.modalityCount - a.modalityCount || a.label.localeCompare(b.label));

  const minCount = items.at(-1)?.totalCount ?? 0;
  const maxCount = items[0]?.totalCount ?? 0;
  const hasSpread = maxCount > minCount;
  const topCutoff = Math.max(1, Math.floor(items.length / 2));

  items = items.map((item, idx) => ({
    ...item,
    isHighDensity: modalityFilter
      ? item.totalCount >= 2 && (hasSpread ? item.totalCount === maxCount : idx === 0)
      : item.shareOfPool >= 0.4 && item.modalityCount >= 3 && idx < topCutoff,
  }));

  return { mode, poolSize, items, peakCluster: items[0] ?? null };
}
