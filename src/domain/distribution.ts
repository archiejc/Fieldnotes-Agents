import {
  SLICE_FOCUS_THEMES,
  type DataSlice,
  type EntityMention,
  type ProjectSource,
  type SliceFocusThemeId,
  type SourceModality,
} from './data';

export type DistributionMode = 'entities' | 'themes';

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

const MODALITY_ORDER: ReadonlyArray<SourceModality> = ['pdf', 'transcript', 'audio', 'image'];

/**
 * Known domain aliases so canonical entities discovered across multimodal transcripts,
 * PDF footnotes, audio memos, and vision crops match normalized slices accurately.
 */
const CANONICAL_ENTITY_PATTERNS: Record<string, ReadonlyArray<RegExp>> = {
  'node-lamp-07': [/\blamp\s*#?07\b/i, /\bstenciled\s*#07\b/i, /\bpole\s*#07\b/i],
  'node-east-alley': [/\beast\s+alley\b/i],
  'node-relay-r04': [/\br-04\b/i, /\brelay\s+cabinet\s+r-04\b/i],
  'node-south-street': [/\bsouth\s+street\b/i],
  'node-wo-612': [/#?wo-612\b/i],
  'node-blackout': [/\bpitch\s+black\b/i, /\bunlit\s+luminaire\b/i, /\bcompletely\s+unlit\b/i],
  'node-lin': [/\bresident\s+lin\b/i],
};

function buildSliceSearchText(slice: DataSlice): string {
  const fieldValues = slice.fields.map((f) => `${f.label} ${f.value}`).join(' ');
  return `${slice.headline} ${slice.summary} ${slice.rawQuote ?? ''} ${fieldValues}`;
}

export function doesSliceMatchEntity(
  slice: DataSlice,
  canonicalNodeId: string,
  canonicalName: string,
  mentions: ReadonlyArray<EntityMention>,
): boolean {
  // 1. Direct non-rejected mention anchored to this slice's segment or region
  const hasDirectAnchor = mentions.some(
    (m) =>
      m.status !== 'rejected' &&
      m.canonicalNodeId === canonicalNodeId &&
      m.sourceId === slice.sourceId &&
      (m.segmentId === slice.anchorId || m.regionId === slice.anchorId),
  );
  if (hasDirectAnchor) return true;

  // 2. Canonical alias or exact phrase match in normalized slice text
  const haystack = buildSliceSearchText(slice);
  const patterns = CANONICAL_ENTITY_PATTERNS[canonicalNodeId];
  if (patterns && patterns.some((re) => re.test(haystack))) {
    return true;
  }

  const trimmed = canonicalName.trim();
  if (!trimmed) return false;
  return haystack.toLowerCase().includes(trimmed.toLowerCase());
}

function buildClusterItem(params: {
  id: string;
  label: string;
  kind: DistributionMode;
  themeId?: Exclude<SliceFocusThemeId, 'all'>;
  matchedSlices: DataSlice[];
  poolSize: number;
  sourceModalityMap: Map<string, SourceModality>;
}): DistributionClusterItem {
  const { id, label, kind, themeId, matchedSlices, poolSize, sourceModalityMap } = params;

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
  mentions: ReadonlyArray<EntityMention>;
  sourceFilterId: string | null;
  modalityFilter?: SourceModality | null;
  mode: DistributionMode;
}): SliceDistributionResult {
  const {
    sources,
    slices,
    mentions,
    sourceFilterId,
    modalityFilter = null,
    mode,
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
    const themes = SLICE_FOCUS_THEMES.filter(
      (t): t is { id: Exclude<SliceFocusThemeId, 'all'>; label: string; description: string } =>
        t.id !== 'all',
    );

    items = themes
      .map((theme) => {
        const matchedSlices = poolSlices.filter((sl) => sl.themes.includes(theme.id));
        return buildClusterItem({
          id: theme.id,
          label: theme.label,
          kind: 'themes',
          themeId: theme.id,
          matchedSlices,
          poolSize,
          sourceModalityMap,
        });
      })
      .filter((item) => item.totalCount > 0);
  } else {
    // Collect distinct canonical entities from non-rejected mentions
    const canonicalEntities = new Map<string, string>();
    for (const m of mentions) {
      if (m.status === 'rejected') continue;
      if (!canonicalEntities.has(m.canonicalNodeId)) {
        canonicalEntities.set(m.canonicalNodeId, m.canonicalName);
      }
    }

    items = Array.from(canonicalEntities.entries())
      .map(([nodeId, canonicalName]) => {
        const matchedSlices = poolSlices.filter((sl) =>
          doesSliceMatchEntity(sl, nodeId, canonicalName, mentions),
        );
        return buildClusterItem({
          id: nodeId,
          label: canonicalName,
          kind: 'entities',
          matchedSlices,
          poolSize,
          sourceModalityMap,
        });
      })
      .filter((item) => item.totalCount > 0);
  }

  // Sort descending by total slice density, then by cross-modal breadth, then alphabetically
  items.sort((a, b) => {
    if (b.totalCount !== a.totalCount) return b.totalCount - a.totalCount;
    if (b.modalityCount !== a.modalityCount) return b.modalityCount - a.modalityCount;
    return a.label.localeCompare(b.label);
  });

  // Mark standout high-density clusters (must exceed minimum count and sit in top density tier)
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
