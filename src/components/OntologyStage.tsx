import { useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  EyeOff,
  Loader2,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import {
  ENTITY_COLOR_STYLES,
  ONTOLOGY_LENSES,
  SLICE_FOCUS_THEMES,
  type CanonicalNodeMeta,
  type DataSlice,
  type EntityMention,
  type OntologyEntityType,
  type OntologyLensConfig,
  type OntologyLensId,
  type OntologyRelationType,
  type ProjectSource,
  type ProjectThemeItem,
  type RelationTriple,
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
import {
  computeCrossSourceRankedEntities,
  filterGovernanceEntities,
  getTriplesForRelationType,
} from '../domain/ontologyHelpers';
import { CASE_04_EN_LENSES, CASE_04_EN_THEMES } from '../domain/case04En';
import {
  formatShortSourceNameForLocale,
  getModalityLabel,
  getPresetLensShortLabel,
  useLocale,
} from '../domain/i18n';
import type {
  CanonicalGraphNode,
  DerivedGraphEdge,
  DerivedKnowledgeGraph,
} from '../domain/workspace';
import { MODALITY_SEMANTIC_COLORS } from '../lib/designTokens';

export interface OntologyStageProps {
  coldStart: boolean;
  activeLens: OntologyLensId | 'custom' | string;
  activeLensId?: string | null;
  lenses?: OntologyLensConfig[];
  isCase04Seed?: boolean;
  activeSliceTheme: SliceFocusThemeId;
  activeThemeSlug?: string;
  projectThemes?: ReadonlyArray<ProjectThemeItem>;
  focusedSliceCount: number;
  totalSliceCount: number;
  sources: ProjectSource[];
  slices: DataSlice[];
  entityTypes: OntologyEntityType[];
  relationTypes: OntologyRelationType[];
  previewGraph: DerivedKnowledgeGraph;
  mentions?: EntityMention[];
  relations?: RelationTriple[];
  canonicalNodes?: CanonicalNodeMeta[];
  onInspectSlice?: (sliceId: string) => void;
  onApplyLens: (lensId: OntologyLensId | string) => void;
  onInduceLenses?: () => void;
  onGotoCurate?: () => void;
  isInducing?: boolean;
}

const SHORT_LENS_LABEL: Record<string, string> = {
  balanced: '社会技术视角',
  safety: '安全与感知',
  audit: '运维故障链',
};

function getPresetShortLabel(id: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(SHORT_LENS_LABEL, id)
    ? SHORT_LENS_LABEL[id]
    : undefined;
}

const MODALITY_DOT_COLOR: Record<SourceModality, string> = {
  document: MODALITY_SEMANTIC_COLORS.document.hex,
  audio: MODALITY_SEMANTIC_COLORS.audio.hex,
  image: MODALITY_SEMANTIC_COLORS.image.hex,
  video: MODALITY_SEMANTIC_COLORS.video.hex,
};

function SourceProvenanceInline({
  sliceIds,
  sourceIds,
  evidenceNote,
  sliceMap,
  sourceMap,
}: {
  sliceIds: ReadonlyArray<string>;
  sourceIds: ReadonlyArray<string>;
  evidenceNote?: string;
  sliceMap: Map<string, DataSlice>;
  sourceMap: Map<string, ProjectSource>;
}) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const supportingSlices = sliceIds
    .map((id) => sliceMap.get(id))
    .filter((sl): sl is DataSlice => Boolean(sl));

  const fallbackSources =
    supportingSlices.length === 0
      ? sourceIds
          .map((id) => sourceMap.get(id))
          .filter((src): src is ProjectSource => Boolean(src))
      : [];

  return (
    <div className="mt-2.5 pt-2.5 border-t border-[var(--border)] space-y-2">
      {evidenceNote && (
        <p className="text-[12.5px] leading-relaxed text-[var(--ink-secondary)]">
          {evidenceNote}
        </p>
      )}

      {supportingSlices.length > 0 ? (
        <div className="space-y-1.5">
          {supportingSlices.map((sl) => {
            const src = sourceMap.get(sl.sourceId);
            const modality: SourceModality = src?.modality ?? 'document';
            const sourceName = src
              ? formatShortSourceNameForLocale(src.id, locale, src.title)
              : sl.sourceId;
            return (
              <div
                key={sl.id}
                className="rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-3 py-2 space-y-1"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink-muted)]">
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{ backgroundColor: MODALITY_DOT_COLOR[modality] }}
                      aria-hidden="true"
                    />
                    <span>{sourceName}</span>
                  </span>
                  <span className="font-mono text-[11px] text-[var(--ink-muted)] tabular-nums">
                    {sl.locator}
                  </span>
                </div>
                <p className="text-[12.5px] font-medium text-[var(--ink)] leading-snug">
                  {sl.headline}
                </p>
                {sl.rawQuote && (
                  <p className="text-[12px] text-[var(--ink-muted)] leading-relaxed">
                    “{sl.rawQuote}”
                  </p>
                )}
              </div>
            );
          })}
        </div>
      ) : fallbackSources.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {fallbackSources.map((src) => (
            <span
              key={src.id}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-[var(--border)] bg-[var(--surface-solid)] text-[12px] text-[var(--ink)]"
            >
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ backgroundColor: MODALITY_DOT_COLOR[src.modality] }}
                aria-hidden="true"
              />
              <span>{formatShortSourceNameForLocale(src.id, locale, src.title)}</span>
              <span className="text-[11px] text-[var(--ink-muted)]">
                · {getModalityLabel(src.modality, locale)}
              </span>
            </span>
          ))}
        </div>
      ) : (
        <p className="text-[12px] text-[var(--ink-muted)]">
          {isEn
            ? 'No linked sources within the active slice scope.'
            : '当前切片筛选范围内暂无关联素材。'}
        </p>
      )}
    </div>
  );
}

interface NormalizedLensOption {
  key: string;
  id: string;
  slug?: string;
  name: string;
  shortLabel: string;
  tagline: string;
}

export function OntologyStage({
  coldStart,
  activeLens,
  activeLensId,
  lenses,
  isCase04Seed,
  activeSliceTheme,
  activeThemeSlug,
  projectThemes,
  focusedSliceCount,
  totalSliceCount,
  sources,
  slices,
  entityTypes,
  relationTypes,
  previewGraph,
  mentions = [],
  relations = [],
  canonicalNodes = [],
  onInspectSlice,
  onApplyLens,
  onInduceLenses,
  onGotoCurate,
  isInducing = false,
}: OntologyStageProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [expandedRelId, setExpandedRelId] = useState<string | null>(null);
  const [expandedNodeId, setExpandedNodeId] = useState<string | null>(null);
  const [expandedEdgeId, setExpandedEdgeId] = useState<string | null>(null);
  const [entitySearch, setEntitySearch] = useState('');
  const [hideSingleSourceEdge, setHideSingleSourceEdge] = useState(false);

  const entityMap = useMemo(
    () => new Map(entityTypes.map((e) => [e.id, e])),
    [entityTypes],
  );
  const sourceMap = useMemo(
    () => new Map(sources.map((s) => [s.id, s])),
    [sources],
  );
  const sliceMap = useMemo(
    () => new Map(slices.map((sl) => [sl.id, sl])),
    [slices],
  );

  const selectedEntity = selectedEntityId
    ? (entityMap.get(selectedEntityId) ?? null)
    : null;
  const expandedRel = expandedRelId
    ? (relationTypes.find((rt) => rt.id === expandedRelId) ?? null)
    : null;

  const resolvedLenses = useMemo<NormalizedLensOption[]>(() => {
    if (lenses && lenses.length > 0) {
      return lenses.map((l) => {
        const key = l.slug || l.id;
        return {
          key,
          id: l.id,
          slug: l.slug,
          name: l.name,
          shortLabel:
            l.shortLabel ||
            getPresetLensShortLabel(key, locale) ||
            getPresetLensShortLabel(l.id, locale) ||
            getPresetShortLabel(key) ||
            getPresetShortLabel(l.id) ||
            l.name,
          tagline: l.tagline || l.description,
        };
      });
    }
    if (isCase04Seed === false && Array.isArray(lenses) && lenses.length === 0) {
      return [];
    }
    return (Object.keys(ONTOLOGY_LENSES) as Array<keyof typeof ONTOLOGY_LENSES>).map((lensKey) => {
      if (isEn) {
        const enLens = CASE_04_EN_LENSES[lensKey];
        return {
          key: lensKey,
          id: lensKey,
          slug: lensKey,
          name: enLens.name,
          shortLabel: enLens.shortLabel,
          tagline: enLens.tagline,
        };
      }
      return {
        key: lensKey,
        id: lensKey,
        slug: lensKey,
        name: ONTOLOGY_LENSES[lensKey].name,
        shortLabel: SHORT_LENS_LABEL[lensKey] ?? ONTOLOGY_LENSES[lensKey].shortLabel,
        tagline: ONTOLOGY_LENSES[lensKey].tagline,
      };
    });
  }, [lenses, isCase04Seed, isEn, locale]);

  const effectiveLensKey =
    typeof activeLensId === 'string' && activeLensId.length > 0
      ? activeLensId
      : activeLens;

  const matchesLensOption = (
    l: NormalizedLensOption,
    candidate: string | null | undefined,
  ): boolean =>
    Boolean(candidate) &&
    (l.key === candidate ||
      l.id === candidate ||
      (l.slug !== undefined && l.slug === candidate));

  const matchedDynamicLens = !coldStart
    ? (resolvedLenses.find(
        (l) =>
          matchesLensOption(l, effectiveLensKey) ||
          (activeLens !== 'custom' && matchesLensOption(l, activeLens)),
      ) ?? null)
    : null;

  const activeLensMeta =
    matchedDynamicLens ??
    (!coldStart &&
    effectiveLensKey !== 'custom' &&
    Object.prototype.hasOwnProperty.call(ONTOLOGY_LENSES, effectiveLensKey)
      ? isEn
        ? CASE_04_EN_LENSES[effectiveLensKey as Exclude<OntologyLensId, 'custom'>]
        : ONTOLOGY_LENSES[effectiveLensKey as Exclude<OntologyLensId, 'custom'>]
      : null);

  const showCustomBadge =
    !coldStart && activeLens === 'custom' && matchedDynamicLens === null;

  const effectiveThemeSlug =
    activeThemeSlug !== undefined
      ? activeThemeSlug === 'all' && activeSliceTheme !== 'all'
        ? activeSliceTheme
        : activeThemeSlug
      : activeSliceTheme;

  const activeThemeLabel = useMemo(() => {
    if (!effectiveThemeSlug || effectiveThemeSlug === 'all') return null;
    const fromProject = projectThemes?.find(
      (t) => t.slug === effectiveThemeSlug || t.id === effectiveThemeSlug,
    );
    if (fromProject) return fromProject.label;
    if (isEn) {
      const fromEn = CASE_04_EN_THEMES.find(
        (t) => t.slug === effectiveThemeSlug || t.id === effectiveThemeSlug,
      );
      if (fromEn) return fromEn.label;
    }
    return (
      SLICE_FOCUS_THEMES.find((t) => t.id === effectiveThemeSlug)?.label ?? null
    );
  }, [effectiveThemeSlug, projectThemes, isEn]);

  const rankedEntities = useMemo(
    () =>
      computeCrossSourceRankedEntities(
        previewGraph.nodes,
        mentions,
        relations.length > 0 ? relations : previewGraph.edges,
        canonicalNodes,
      ),
    [previewGraph.nodes, previewGraph.edges, mentions, relations, canonicalNodes],
  );

  const nodesByType = useMemo(() => {
    const map = new Map<string, CanonicalGraphNode[]>();
    for (const row of rankedEntities) {
      const list = map.get(row.node.entityTypeId) ?? [];
      list.push(row.node);
      map.set(row.node.entityTypeId, list);
    }
    return map;
  }, [rankedEntities]);

  const edgesByType = useMemo(() => {
    const map = new Map<string, DerivedGraphEdge[]>();
    for (const edge of previewGraph.edges) {
      const list = map.get(edge.relationTypeId) ?? [];
      list.push(edge);
      map.set(edge.relationTypeId, list);
    }
    return map;
  }, [previewGraph.edges]);

  const { visible: displayedEntityRows, hiddenSingleSourceCount } = useMemo(
    () =>
      filterGovernanceEntities(rankedEntities, {
        entityTypeId: selectedEntityId,
        searchQuery: entitySearch,
        hideSingleSourceEdge,
      }),
    [rankedEntities, selectedEntityId, entitySearch, hideSingleSourceEdge],
  );

  const hubConceptCount = useMemo(
    () => rankedEntities.filter((r) => r.crossSourceCount >= 2).length,
    [rankedEntities],
  );

  const selectedRelTriples = useMemo(
    () =>
      getTriplesForRelationType(
        expandedRelId,
        previewGraph.edges,
        slices,
        sources,
      ),
    [expandedRelId, previewGraph.edges, slices, sources],
  );

  const linkedRelationsCount = selectedEntity
    ? relationTypes.filter(
        (rt) =>
          rt.fromTypeId === selectedEntity.id ||
          rt.toTypeId === selectedEntity.id,
      ).length
    : 0;

  const scopeBadgeText = isEn
    ? focusedSliceCount === totalSliceCount
      ? `${totalSliceCount} slice${totalSliceCount === 1 ? '' : 's'}`
      : `${focusedSliceCount} / ${totalSliceCount} slices in scope${activeThemeLabel ? ` · ${activeThemeLabel}` : ''}`
    : focusedSliceCount === totalSliceCount
      ? `共 ${totalSliceCount} 条切片`
      : `已选 ${focusedSliceCount} / ${totalSliceCount} 条切片${activeThemeLabel ? ` · ${activeThemeLabel}` : ''}`;

  return (
    <div className="space-y-4 pb-8">
      {/* 1. Calm Header + Recessed Liquid Glass Lenses Capsule */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-baseline gap-3">
            <h1 className="text-[28px] md:text-[32px] font-semibold tracking-[-0.035em] leading-none text-[var(--ink)]">
              {isEn ? 'Ontology' : '本体框架'}
            </h1>
            <span className="text-[13px] text-[var(--ink-muted)] tabular-nums">
              {scopeBadgeText}
            </span>
          </div>

          <div
            className="inline-flex flex-wrap items-center gap-0.5 p-1 rounded-full lg-track"
            role="group"
            aria-label={isEn ? 'Ontology analytical lenses' : '研究本体透镜'}
          >
            {resolvedLenses.length === 0 ? (
              <span className="min-h-[30px] px-3.5 rounded-full text-[12px] font-medium inline-flex items-center text-[var(--ink-muted)]">
                {isEn ? 'Pending induction' : '待归纳透镜'}
              </span>
            ) : (
              resolvedLenses.map((lens) => {
                const isSelected =
                  !coldStart &&
                  matchedDynamicLens !== null &&
                  matchedDynamicLens.id === lens.id &&
                  matchedDynamicLens.key === lens.key;
                return (
                  <button
                    key={lens.id || lens.key}
                    type="button"
                    aria-pressed={isSelected}
                    title={lens.tagline}
                    onClick={() => {
                      setSelectedEntityId(null);
                      setExpandedRelId(null);
                      setExpandedNodeId(null);
                      setExpandedEdgeId(null);
                      onApplyLens(lens.key);
                    }}
                    className={`min-h-[30px] px-3.5 rounded-full text-[12.5px] inline-flex items-center transition-all cursor-pointer ${
                      isSelected
                        ? 'lg-pill-active font-semibold'
                        : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                    }`}
                  >
                    {lens.shortLabel}
                  </button>
                );
              })
            )}

            {showCustomBadge && (
              <span className="min-h-[30px] px-3.5 rounded-full lg-pill-active text-[12.5px] font-semibold inline-flex items-center text-[var(--accent)]">
                {isEn ? 'Custom' : '自定义'}
              </span>
            )}
          </div>
        </div>

        <p className="text-[13px] text-[var(--ink-muted)] leading-snug">
          {coldStart
            ? isEn
              ? 'Curate first, structure second: induce 3 candidate lenses from focused slices in 01 Data Curation.'
              : '先整理后建构：请从 01 线索整理聚焦的切片中归纳 3 套候选研究透镜。'
            : activeLensMeta
              ? activeLensMeta.tagline
              : isEn
                ? 'Custom ontology lens co-evolved with Sidekick.'
                : '由 Sidekick 实时协助演化的自定义本体透镜。'}
        </p>
      </div>

      {/* Cold-Start Induction Card (F19) */}
      {(coldStart || entityTypes.length === 0) && (
        <div
          data-testid="ontology-cold-start-card"
          className="lg-card rounded-[24px] p-8 max-w-lg mx-auto text-center space-y-4"
        >
          <div className="flex justify-center">
            <span
              data-testid="cold-start-slice-count"
              className="inline-flex items-center gap-2 px-3 py-1 rounded-full lg-track text-[12px] font-medium text-[var(--ink)] tabular-nums"
            >
              <span
                aria-hidden="true"
                className={`w-2 h-2 rounded-full shrink-0 ${
                  focusedSliceCount > 0 ? 'bg-[#34C759]' : 'bg-[#FF9500]'
                }`}
              />
              <span>
                {isEn
                  ? focusedSliceCount > 0
                    ? `${focusedSliceCount} / ${totalSliceCount} focused slices ready`
                    : '0 focused slices'
                  : focusedSliceCount > 0
                    ? `已就绪 ${focusedSliceCount} / ${totalSliceCount} 条聚焦切片`
                    : '当前 0 条聚焦切片'}
              </span>
            </span>
          </div>

          <div className="space-y-1.5">
            <h2 className="text-[16.5px] font-semibold text-[var(--ink)]">
              {isEn
                ? 'Stage 02 · Cold-Start Lens Induction'
                : '阶段 02 · 研究透镜冷启动归纳'}
            </h2>
            <p className="text-[12.5px] text-[var(--ink-muted)] leading-relaxed">
              {isEn
                ? 'Sidekick induces 3 complementary analytical lenses and a shared entity-relation pool from the slices focused in 01 Data Curation.'
                : 'Sidekick 将基于你在 01 线索整理中聚焦的证据切片，自动归纳 3 套互补的候选研究透镜与共享实体关系池。'}
            </p>
          </div>

          <div className="pt-1 flex flex-col items-center gap-3">
            <button
              type="button"
              data-testid="induce-lenses-btn"
              disabled={focusedSliceCount === 0 || isInducing}
              onClick={() => onInduceLenses?.()}
              className={`min-h-[40px] px-5 rounded-full bg-[var(--accent)] text-white text-[13px] font-semibold inline-flex items-center justify-center gap-2 transition-opacity shadow-xs ${
                focusedSliceCount === 0 || isInducing
                  ? 'opacity-40 cursor-not-allowed'
                  : 'hover:opacity-92 cursor-pointer'
              }`}
            >
              {isInducing ? (
                <>
                  <Loader2
                    className="w-4 h-4 animate-spin shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {isEn
                      ? 'Inducing candidate lenses…'
                      : '正在归纳候选研究透镜…'}
                  </span>
                </>
              ) : (
                <>
                  <Sparkles className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>
                    {isEn
                      ? 'Induce Lenses from Focused Slices'
                      : '从聚焦切片归纳研究透镜'}
                  </span>
                </>
              )}
            </button>

            {focusedSliceCount === 0 && (
              <div className="space-y-2.5 w-full">
                <div
                  role="note"
                  data-testid="curate-first-hint"
                  className="rounded-2xl border border-[#F59E0B]/35 bg-[#F59E0B]/8 px-4 py-2.5 text-[12px] text-[var(--ink-secondary)] leading-relaxed"
                >
                  {isEn
                    ? 'Curate first, structure second: head to 01 Data Curation to add sources or focus at least 1 slice before inducing lenses.'
                    : '先整理后建构：请先前往 01 线索整理导入素材或勾选至少 1 条聚焦切片，随后即可一键归纳研究透镜。'}
                </div>

                <button
                  type="button"
                  data-testid="goto-curate-btn"
                  onClick={() => onGotoCurate?.()}
                  className="lg-btn min-h-[34px] px-4 rounded-full text-[12.5px] font-semibold text-[var(--accent)] inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>
                    {isEn
                      ? 'Go to 01 Data Curation'
                      : '前往 01 线索整理筛选切片'}
                  </span>
                </button>
              </div>
            )}

            {resolvedLenses.length > 0 && (
              <div className="pt-2 border-t border-[var(--border)] w-full flex flex-wrap items-center justify-center gap-2">
                <span className="text-[11.5px] text-[var(--ink-muted)]">
                  {isEn ? 'Or apply an existing lens:' : '或直接应用已有透镜：'}
                </span>
                {resolvedLenses.map((lens) => (
                  <button
                    key={lens.key}
                    type="button"
                    onClick={() => onApplyLens(lens.key)}
                    className="lg-btn min-h-[30px] px-3 rounded-full text-[var(--accent)] text-[12px] font-semibold cursor-pointer"
                  >
                    {isEn ? `Load ${lens.shortLabel}` : `加载${lens.shortLabel}`}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 2. Equal-Height Cross-Literature Governance Explorer: Entities (Left) + Relations & Triples (Right) */}
      {!coldStart && entityTypes.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 lg:items-stretch lg:h-[clamp(500px,calc(100dvh-230px),720px)]">
          {/* Left: Cross-Literature Ranked Entities */}
          <section
            aria-label={isEn ? 'Cross-literature entities' : '跨文献实体治理列表'}
            className="lg:col-span-5 lg-card rounded-[8px] overflow-hidden flex flex-col lg:h-full bg-[#FBFAF7] border border-[#D5CFC3]"
          >
            <div className="px-4 pt-3.5 pb-3 space-y-2.5 shrink-0 bg-[#F3F1EC] border-b border-[#D5CFC3]">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <h2 className="lg-eyebrow">{isEn ? 'Entities' : '实体列表'}</h2>
                  <span className="font-mono text-[11.5px] text-[#525A66] tabular-nums">
                    {displayedEntityRows.length}
                  </span>
                  {hubConceptCount > 0 && (
                    <span className="px-1.5 py-0.5 rounded-[4px] bg-[#EBF1F5] border border-[#C5D5E0] text-[#2C5877] text-[11px] font-medium whitespace-nowrap">
                      {isEn
                        ? `${hubConceptCount} cross-paper hubs`
                        : `${hubConceptCount} 跨文献枢纽`}
                    </span>
                  )}
                </div>
                {selectedEntity && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedEntityId(null);
                      setExpandedNodeId(null);
                    }}
                    className="text-[12px] font-medium text-[#2C5877] hover:underline cursor-pointer shrink-0"
                  >
                    {isEn ? 'All' : '全部'}
                  </button>
                )}
              </div>

              {/* Search + Collapse Single-Source Peripheral Entities Toggle */}
              <div className="flex items-center gap-2">
                <div className="relative flex-1 min-w-0">
                  <Search
                    className="w-3.5 h-3.5 text-[#525A66] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                    aria-hidden="true"
                  />
                  <input
                    type="search"
                    value={entitySearch}
                    onChange={(e) => setEntitySearch(e.target.value)}
                    data-testid="ontology-entity-search"
                    placeholder={
                      isEn
                        ? 'Search name, alias, description…'
                        : '搜索规范名、别名或描述…'
                    }
                    aria-label={isEn ? 'Search entities' : '搜索实体'}
                    className="w-full h-[30px] pl-8 pr-6 rounded-[6px] border border-[#D5CFC3] bg-[#FBFAF7] text-[12.5px] text-[#1D2530] placeholder:text-[#525A66] focus:border-[#2C5877] focus:outline-none"
                  />
                  {entitySearch && (
                    <button
                      type="button"
                      onClick={() => setEntitySearch('')}
                      aria-label={isEn ? 'Clear entity search' : '清空实体搜索'}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-[#525A66] hover:text-[#1D2530] cursor-pointer"
                    >
                      <X className="w-3 h-3" aria-hidden="true" />
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  role="switch"
                  aria-checked={hideSingleSourceEdge}
                  data-testid="ontology-hide-single-source-toggle"
                  onClick={() => setHideSingleSourceEdge((v) => !v)}
                  title={
                    isEn
                      ? 'Hide single-paper peripheral entities'
                      : '折叠/隐藏仅出现于单篇文献的边缘实体'
                  }
                  className={`h-[30px] px-2.5 rounded-[6px] border text-[11.5px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    hideSingleSourceEdge
                      ? 'bg-[#2C5877] border-[#2C5877] text-white'
                      : 'bg-[#FBFAF7] border-[#D5CFC3] text-[#3D4654] hover:bg-[#E6E2D9]'
                  }`}
                >
                  <EyeOff className="w-3 h-3" aria-hidden="true" />
                  <span>
                    {isEn ? 'Hubs ≥2' : '仅看跨篇'}
                  </span>
                </button>
              </div>

              {/* Entity-Type Filter Pills */}
              <div className="flex flex-wrap items-center gap-1.5">
                {entityTypes.map((et) => {
                  const style =
                    ENTITY_COLOR_STYLES[et.color] ?? ENTITY_COLOR_STYLES.teal;
                  const active = selectedEntityId === et.id;
                  const usedByExpandedRel =
                    expandedRel !== null &&
                    (expandedRel.fromTypeId === et.id ||
                      expandedRel.toTypeId === et.id);
                  const matched = nodesByType.get(et.id) ?? [];
                  const empty = matched.length === 0;

                  return (
                    <button
                      key={et.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => {
                        setSelectedEntityId(active ? null : et.id);
                        setExpandedNodeId(null);
                      }}
                      className={`h-[26px] px-2 rounded-[4px] border inline-flex items-center gap-1.5 text-[12px] transition-colors cursor-pointer ${
                        active
                          ? 'bg-[#EBF1F5] border-[#2C5877] text-[#1D2530] font-semibold'
                          : usedByExpandedRel
                            ? 'bg-[#FBFAF7] border-[#2C5877]/50 text-[#1D2530] font-semibold'
                            : empty
                              ? 'bg-[#FBFAF7]/60 border-[#E3DED4] text-[#525A66] opacity-55 hover:opacity-90 font-medium'
                              : 'bg-[#FBFAF7] border-[#D5CFC3] hover:bg-[#E6E2D9] text-[#1D2530] font-medium'
                      }`}
                    >
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${style.dot}`}
                        aria-hidden="true"
                      />
                      <span>{et.name}</span>
                      <span className="font-mono text-[11px] text-[#525A66] tabular-nums">
                        {matched.length}
                      </span>
                    </button>
                  );
                })}
              </div>

              {selectedEntity && (
                <p className="text-[12px] text-[#525A66] leading-snug fn-reveal">
                  {selectedEntity.description}
                </p>
              )}
            </div>

            {/* Scrollable Cross-Literature Ranked Entities */}
            <div className="lg:flex-1 lg:min-h-0 lg:overflow-y-auto">
              {displayedEntityRows.length === 0 ? (
                <div className="p-6 text-center space-y-2 text-[13px] text-[#525A66]">
                  <p>
                    {isEn
                      ? 'No entities match the current filter.'
                      : '当前筛选条件下未找到匹配实体。'}
                  </p>
                  {hideSingleSourceEdge && hiddenSingleSourceCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setHideSingleSourceEdge(false)}
                      className="text-[12px] font-medium text-[#2C5877] hover:underline cursor-pointer"
                    >
                      {isEn
                        ? `Show ${hiddenSingleSourceCount} single-paper entities`
                        : `展开已隐藏的 ${hiddenSingleSourceCount} 个单篇边缘实体`}
                    </button>
                  )}
                </div>
              ) : (
                <div className="divide-y divide-[#E3DED4]">
                  {displayedEntityRows.map((row) => {
                    const { node, crossSourceCount, aliases, description } = row;
                    const isNodeOpen = expandedNodeId === node.id;
                    const nodeType = entityMap.get(node.entityTypeId);
                    const dotClass = nodeType
                      ? (ENTITY_COLOR_STYLES[nodeType.color] ??
                          ENTITY_COLOR_STYLES.teal).dot
                      : ENTITY_COLOR_STYLES.teal.dot;
                    const isHub = crossSourceCount >= 2;

                    return (
                      <div
                        key={node.id}
                        data-testid={`ontology-entity-row-${node.id}`}
                        data-cross-source-count={crossSourceCount}
                        className={`px-4 py-2.5 transition-colors ${
                          isNodeOpen ? 'bg-[#F3F1EC]' : 'hover:bg-[#F3F1EC]/65'
                        }`}
                      >
                        <button
                          type="button"
                          aria-expanded={isNodeOpen}
                          onClick={() =>
                            setExpandedNodeId(isNodeOpen ? null : node.id)
                          }
                          className="w-full flex items-center justify-between gap-2.5 text-left cursor-pointer group"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`}
                                aria-hidden="true"
                              />
                              <span className="text-[13.5px] font-medium text-[#1D2530] group-hover:text-[#2C5877] transition-colors truncate">
                                {node.name}
                              </span>
                            </div>
                            {aliases.length > 0 && (
                              <p className="pl-4 text-[11.5px] text-[#525A66] truncate mt-0.5">
                                {aliases.join(' · ')}
                              </p>
                            )}
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <span
                              data-testid={`entity-coverage-badge-${node.id}`}
                              className={`px-1.5 py-0.5 rounded-[4px] font-mono text-[11px] tabular-nums border ${
                                isHub
                                  ? 'bg-[#EBF1F5] border-[#C5D5E0] text-[#2C5877] font-semibold'
                                  : 'bg-[#F3F1EC] border-[#E3DED4] text-[#525A66]'
                              }`}
                            >
                              {isEn
                                ? `${crossSourceCount} ${crossSourceCount === 1 ? 'paper' : 'papers'}`
                                : `${crossSourceCount} 篇`}
                            </span>
                            <span className="text-[#525A66] opacity-70 group-hover:opacity-100">
                              {isNodeOpen ? (
                                <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                              ) : (
                                <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                              )}
                            </span>
                          </div>
                        </button>

                        <div className="fn-accordion" data-open={isNodeOpen ? 'true' : 'false'}>
                          <div className="fn-accordion-inner">
                            {description && (
                              <p className="mt-2 text-[12.5px] text-[#3D4654] leading-relaxed">
                                {description}
                              </p>
                            )}
                            <SourceProvenanceInline
                              sliceIds={node.sliceIds}
                              sourceIds={row.sourceIds}
                              sliceMap={sliceMap}
                              sourceMap={sourceMap}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })}

                  {hideSingleSourceEdge && hiddenSingleSourceCount > 0 && (
                    <div className="px-4 py-2.5 bg-[#F3F1EC]/75 flex items-center justify-between gap-2 text-[12px] text-[#525A66]">
                      <span>
                        {isEn
                          ? `${hiddenSingleSourceCount} single-paper peripheral entities hidden`
                          : `已折叠 ${hiddenSingleSourceCount} 个单篇边缘实体`}
                      </span>
                      <button
                        type="button"
                        onClick={() => setHideSingleSourceEdge(false)}
                        className="font-medium text-[#2C5877] hover:underline cursor-pointer"
                      >
                        {isEn ? 'Show all' : '全部展开'}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* Right: Relation Types + Live Linked Triples & Supporting Slices */}
          <section
            aria-label={isEn ? 'Relation types and triple instances' : '关系类型与三元组实例'}
            className="lg:col-span-7 lg-card rounded-[8px] overflow-hidden flex flex-col lg:h-full bg-[#FBFAF7] border border-[#D5CFC3]"
          >
            <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 shrink-0 bg-[#F3F1EC] border-b border-[#D5CFC3]">
              <div className="flex items-center gap-2">
                <h2 className="lg-eyebrow">
                  {isEn ? 'Relations & Triples' : '关系类型与三元组联动'}
                </h2>
                <span className="font-mono text-[11.5px] text-[#525A66] tabular-nums">
                  {relationTypes.length}
                </span>
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                {expandedRel && (
                  <button
                    type="button"
                    onClick={() => {
                      setExpandedRelId(null);
                      setExpandedEdgeId(null);
                    }}
                    className="lg-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-[4px] text-[#2C5877] text-[11.5px] font-medium cursor-pointer"
                  >
                    <span>
                      {isEn
                        ? `${expandedRel.label} (${selectedRelTriples.length} triples)`
                        : `${expandedRel.label}（${selectedRelTriples.length} 条三元组）`}
                    </span>
                    <X className="w-3 h-3" aria-hidden="true" />
                  </button>
                )}

                {selectedEntity && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedEntityId(null);
                      setExpandedNodeId(null);
                    }}
                    className="lg-btn inline-flex items-center gap-1 px-2 py-0.5 rounded-[4px] text-[#2C5877] text-[11.5px] font-medium cursor-pointer"
                  >
                    <span>
                      {isEn
                        ? `Linked to ${selectedEntity.name} (${linkedRelationsCount})`
                        : `关联 ${selectedEntity.name}（${linkedRelationsCount}）`}
                    </span>
                    <X className="w-3 h-3" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>

            <div className="lg:flex-1 lg:min-h-0 lg:overflow-y-auto">
              <div className="divide-y divide-[#E3DED4]">
                {relationTypes.map((rt) => {
                  const fromEt = entityMap.get(rt.fromTypeId);
                  const toEt = entityMap.get(rt.toTypeId);
                  const fromColor = fromEt
                    ? (ENTITY_COLOR_STYLES[fromEt.color] ??
                      ENTITY_COLOR_STYLES.teal)
                    : ENTITY_COLOR_STYLES.teal;
                  const toColor = toEt
                    ? (ENTITY_COLOR_STYLES[toEt.color] ??
                      ENTITY_COLOR_STYLES.lapis)
                    : ENTITY_COLOR_STYLES.lapis;
                  const isExp = expandedRelId === rt.id;
                  const matchedEdges = edgesByType.get(rt.id) ?? [];
                  const empty = matchedEdges.length === 0;

                  const linkedToSelectedEntity =
                    selectedEntityId !== null &&
                    (rt.fromTypeId === selectedEntityId || rt.toTypeId === selectedEntityId);
                  const dimmedByEntity =
                    selectedEntityId !== null && !linkedToSelectedEntity && !isExp;

                  return (
                    <div
                      key={rt.id}
                      data-testid={`ontology-relation-type-${rt.id}`}
                      className={`px-4 py-3 transition-colors ${
                        isExp
                          ? 'bg-[#EBF1F5]/55'
                          : linkedToSelectedEntity
                            ? 'bg-[#EBF1F5]/35'
                            : dimmedByEntity
                              ? 'opacity-40 hover:opacity-95'
                              : empty
                                ? 'opacity-55 hover:opacity-85'
                                : 'hover:bg-[#F3F1EC]/70'
                      }`}
                    >
                      <button
                        type="button"
                        aria-expanded={isExp}
                        onClick={() => {
                          setExpandedRelId(isExp ? null : rt.id);
                          setExpandedEdgeId(null);
                        }}
                        className="w-full flex items-center justify-between gap-3 text-left cursor-pointer group"
                      >
                        <div className="flex flex-wrap items-center gap-2 text-[13.5px] min-w-0">
                          <span
                            className={`inline-flex items-center gap-1.5 ${
                              selectedEntityId === rt.fromTypeId
                                ? 'font-semibold text-[#2C5877]'
                                : 'font-medium text-[#1D2530]'
                            }`}
                          >
                            <span
                              className={`w-2 h-2 rounded-full ${fromColor.dot}`}
                              aria-hidden="true"
                            />
                            <span>{fromEt?.name ?? (isEn ? 'Entity' : '实体')}</span>
                          </span>

                          <span className="text-[12px] font-medium px-2 py-0.5 rounded-[4px] bg-[#E6E2D9] text-[#2C5877]">
                            {rt.label}
                          </span>

                          <ArrowRight
                            className="w-3.5 h-3.5 text-[#525A66] shrink-0"
                            aria-hidden="true"
                          />

                          <span
                            className={`inline-flex items-center gap-1.5 ${
                              selectedEntityId === rt.toTypeId
                                ? 'font-semibold text-[#2C5877]'
                                : 'font-medium text-[#1D2530]'
                            }`}
                          >
                            <span
                              className={`w-2 h-2 rounded-full ${toColor.dot}`}
                              aria-hidden="true"
                            />
                            <span>{toEt?.name ?? (isEn ? 'Entity' : '实体')}</span>
                          </span>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <span className="font-mono text-[11.5px] text-[#525A66] tabular-nums">
                            {matchedEdges.length}
                          </span>
                          <span className="text-[#525A66] opacity-70 group-hover:opacity-100">
                            {isExp ? (
                              <ChevronUp className="w-4 h-4 shrink-0" aria-hidden="true" />
                            ) : (
                              <ChevronDown className="w-4 h-4 shrink-0" aria-hidden="true" />
                            )}
                          </span>
                        </div>
                      </button>

                      <div className="fn-accordion" data-open={isExp ? 'true' : 'false'}>
                        <div className="fn-accordion-inner">
                          <div className="mt-3 pt-2.5 border-t border-[#D5CFC3] space-y-2.5">
                            <p className="text-[12.5px] text-[#525A66] leading-snug">
                              {rt.description}
                            </p>

                            {matchedEdges.length === 0 ? (
                              <p className="text-[12.5px] text-[#525A66]">
                                {isEn
                                  ? 'No triples of this relation type found in the active slice scope.'
                                  : '当前切片筛选范围内未发现此关系类型的三元组实例。'}
                              </p>
                            ) : (
                              <div
                                data-testid={`relation-triples-list-${rt.id}`}
                                className="space-y-1.5"
                              >
                                {(isExp ? selectedRelTriples : matchedEdges.map((edge) => ({ edge, supportingSlices: [], supportingSources: [] }))).map(({ edge, supportingSlices }) => {
                                  const isEdgeOpen = expandedEdgeId === edge.id;
                                  return (
                                    <div
                                      key={edge.id}
                                      className="rounded-[6px] border border-[#D5CFC3] bg-[#FBFAF7] px-3 py-2"
                                    >
                                      <button
                                        type="button"
                                        aria-expanded={isEdgeOpen}
                                        onClick={() =>
                                          setExpandedEdgeId(isEdgeOpen ? null : edge.id)
                                        }
                                        className="w-full flex flex-wrap items-center justify-between gap-2 text-left cursor-pointer group"
                                      >
                                        <div className="flex flex-wrap items-center gap-1.5 min-w-0 text-[13px]">
                                          <span className="font-semibold text-[#1D2530]">
                                            {edge.fromName}
                                          </span>
                                          <ArrowRight
                                            className="w-3 h-3 text-[#525A66] shrink-0"
                                            aria-hidden="true"
                                          />
                                          <span className="px-1.5 py-0.25 rounded-[4px] bg-[#EBF1F5] text-[11.5px] text-[#2C5877] font-medium">
                                            {edge.relationLabel}
                                          </span>
                                          <ArrowRight
                                            className="w-3 h-3 text-[#525A66] shrink-0"
                                            aria-hidden="true"
                                          />
                                          <span className="font-semibold text-[#1D2530]">
                                            {edge.toName}
                                          </span>
                                        </div>

                                        <div className="flex items-center gap-2 shrink-0">
                                          <span className="font-mono text-[11px] text-[#525A66] tabular-nums">
                                            {isEn
                                              ? `${edge.sourceIds.length} ${edge.sourceIds.length === 1 ? 'paper' : 'papers'} · ${edge.sliceIds.length} slices`
                                              : `${edge.sourceIds.length} 篇 · ${edge.sliceIds.length} 切片`}
                                          </span>
                                          <span className="text-[#525A66] opacity-70 group-hover:opacity-100">
                                            {isEdgeOpen ? (
                                              <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
                                            ) : (
                                              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                                            )}
                                          </span>
                                        </div>
                                      </button>

                                      <div
                                        className="fn-accordion"
                                        data-open={isEdgeOpen ? 'true' : 'false'}
                                      >
                                        <div className="fn-accordion-inner">
                                          <SourceProvenanceInline
                                            sliceIds={edge.sliceIds}
                                            sourceIds={edge.sourceIds}
                                            evidenceNote={edge.evidenceNote}
                                            sliceMap={sliceMap}
                                            sourceMap={sourceMap}
                                          />
                                          {onInspectSlice && supportingSlices.length > 0 && (
                                            <div className="mt-2 flex flex-wrap gap-1.5">
                                              {supportingSlices.slice(0, 4).map((sl) => (
                                                <button
                                                  key={sl.id}
                                                  type="button"
                                                  onClick={() => onInspectSlice(sl.id)}
                                                  className="px-2 py-0.5 rounded-[4px] border border-[#C5D5E0] bg-[#EBF1F5] text-[#2C5877] font-mono text-[11px] hover:bg-[#DCE7EF] cursor-pointer"
                                                >
                                                  {isEn ? `Open ${sl.id}` : `查看原文 ${sl.id}`}
                                                </button>
                                              ))}
                                            </div>
                                          )}
                                        </div>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
