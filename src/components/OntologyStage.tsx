import { useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Loader2,
  Sparkles,
  X,
} from 'lucide-react';
import {
  ENTITY_COLOR_STYLES,
  ONTOLOGY_LENSES,
  SLICE_FOCUS_THEMES,
  type DataSlice,
  type OntologyEntityType,
  type OntologyLensConfig,
  type OntologyLensId,
  type OntologyRelationType,
  type ProjectSource,
  type ProjectThemeItem,
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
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
  document: '#007AFF',
  audio: '#FF9500',
  image: '#34C759',
  video: '#30B0C7',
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

  const nodesByType = useMemo(() => {
    const map = new Map<string, CanonicalGraphNode[]>();
    for (const node of previewGraph.nodes) {
      const list = map.get(node.entityTypeId) ?? [];
      list.push(node);
      map.set(node.entityTypeId, list);
    }
    return map;
  }, [previewGraph.nodes]);

  const edgesByType = useMemo(() => {
    const map = new Map<string, DerivedGraphEdge[]>();
    for (const edge of previewGraph.edges) {
      const list = map.get(edge.relationTypeId) ?? [];
      list.push(edge);
      map.set(edge.relationTypeId, list);
    }
    return map;
  }, [previewGraph.edges]);

  const selectedEntityNodes = selectedEntity
    ? (nodesByType.get(selectedEntity.id) ?? [])
    : [];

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

  const displayedEntities = selectedEntity
    ? selectedEntityNodes
    : previewGraph.nodes;

  return (
    <div className="space-y-4 pb-28 md:pb-24">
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

      {/* 2. Equal-Height Liquid Glass Explorer: Entities (Left) + Relations (Right) */}
      {!coldStart && entityTypes.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 lg:items-stretch lg:h-[clamp(490px,calc(100dvh-245px),680px)]">
          {/* Left: Entities */}
          <section className="lg:col-span-5 lg-card rounded-[24px] overflow-hidden flex flex-col lg:h-full">
            <div className="px-5 pt-4 pb-3 space-y-3 shrink-0">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="lg-eyebrow">{isEn ? 'Entities' : '实体'}</h2>
                  <span className="font-mono text-[11.5px] text-[var(--ink-muted)] tabular-nums">
                    {displayedEntities.length}
                  </span>
                </div>
                {selectedEntity && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedEntityId(null);
                      setExpandedNodeId(null);
                    }}
                    className="text-[12px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
                  >
                    {isEn ? 'All' : '全部'}
                  </button>
                )}
              </div>

              {/* Clean Glass Entity-Type Pills (zero loud colored borders) */}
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
                      className={`min-h-[28px] px-2.5 rounded-full inline-flex items-center gap-1.5 text-[12px] transition-all cursor-pointer ${
                        active
                          ? 'lg-pill-active font-semibold ring-1 ring-[var(--accent)]/35'
                          : usedByExpandedRel
                            ? 'lg-pill-active font-semibold'
                            : empty
                              ? 'bg-[var(--subtle)]/50 text-[var(--ink-muted)] opacity-45 hover:opacity-85 font-medium'
                              : 'bg-[var(--subtle)]/75 hover:bg-[var(--subtle)] text-[var(--ink)] font-medium'
                      }`}
                    >
                      <span
                        className={`w-2 h-2 rounded-full ${style.dot}`}
                        aria-hidden="true"
                      />
                      <span>{et.name}</span>
                      <span className="font-mono text-[11px] text-[var(--ink-muted)] tabular-nums">
                        {matched.length}
                      </span>
                    </button>
                  );
                })}
              </div>

              {selectedEntity && (
                <p className="text-[12px] text-[var(--ink-muted)] leading-snug fn-reveal">
                  {selectedEntity.description}
                </p>
              )}
            </div>

            {/* Scrollable Discovered Entities */}
            <div className="border-t border-[var(--border)] lg:flex-1 lg:min-h-0 lg:overflow-y-auto">
              {displayedEntities.length === 0 ? (
                <div className="p-6 text-center text-[12.5px] text-[var(--ink-muted)]">
                  {isEn
                    ? 'No entities of this type found in the active slice scope.'
                    : '当前切片筛选范围内未发现该类型的实体。'}
                </div>
              ) : (
                <div className="divide-y divide-[var(--border)]">
                  {displayedEntities.map((node) => {
                    const isNodeOpen = expandedNodeId === node.id;
                    const nodeType = entityMap.get(node.entityTypeId);
                    const dotClass = nodeType
                      ? (ENTITY_COLOR_STYLES[nodeType.color] ??
                          ENTITY_COLOR_STYLES.teal).dot
                      : ENTITY_COLOR_STYLES.teal.dot;

                    return (
                      <div
                        key={node.id}
                        className={`px-5 py-3 transition-colors ${
                          isNodeOpen ? 'bg-[var(--subtle)]/40' : 'hover:bg-[var(--subtle)]/45'
                        }`}
                      >
                        <button
                          type="button"
                          aria-expanded={isNodeOpen}
                          onClick={() =>
                            setExpandedNodeId(isNodeOpen ? null : node.id)
                          }
                          className="w-full flex items-center justify-between gap-3 text-left cursor-pointer group"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <span
                              className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`}
                              aria-hidden="true"
                            />
                            <span className="text-[13.5px] font-medium text-[var(--ink)] group-hover:text-[var(--accent)] transition-colors truncate">
                              {node.name}
                            </span>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <span className="text-[11.5px] text-[var(--ink-muted)] tabular-nums">
                              {isEn
                                ? `${node.sourceIds.length} source${node.sourceIds.length === 1 ? '' : 's'}`
                                : `${node.sourceIds.length} 份素材`}
                            </span>
                            <span className="text-[var(--ink-muted)] opacity-55 group-hover:opacity-100 transition-opacity">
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
                            <SourceProvenanceInline
                              sliceIds={node.sliceIds}
                              sourceIds={node.sourceIds}
                              sliceMap={sliceMap}
                              sourceMap={sourceMap}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          {/* Right: Relations */}
          <section className="lg:col-span-7 lg-card rounded-[24px] overflow-hidden flex flex-col lg:h-full">
            <div className="px-5 pt-4 pb-3 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2">
                <h2 className="lg-eyebrow">{isEn ? 'Relations' : '关系'}</h2>
                <span className="font-mono text-[11.5px] text-[var(--ink-muted)] tabular-nums">
                  {relationTypes.length}
                </span>
              </div>

              {selectedEntity && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedEntityId(null);
                    setExpandedNodeId(null);
                  }}
                  className="lg-btn inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[var(--accent)] text-[11.5px] font-medium cursor-pointer"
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

            <div className="border-t border-[var(--border)] lg:flex-1 lg:min-h-0 lg:overflow-y-auto">
              <div className="divide-y divide-[var(--border)]">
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
                      className={`px-5 py-3.5 transition-all ${
                        linkedToSelectedEntity
                          ? 'bg-[var(--accent)]/5'
                          : isExp
                            ? 'bg-[var(--subtle)]/35'
                            : dimmedByEntity
                              ? 'opacity-35 hover:opacity-95'
                              : empty
                                ? 'opacity-50 hover:opacity-85'
                                : 'hover:bg-[var(--subtle)]/45'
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
                                ? 'font-semibold text-[var(--accent)]'
                                : 'font-medium text-[var(--ink)]'
                            }`}
                          >
                            <span
                              className={`w-2 h-2 rounded-full ${fromColor.dot}`}
                              aria-hidden="true"
                            />
                            <span>{fromEt?.name ?? (isEn ? 'Entity' : '实体')}</span>
                          </span>

                          <span className="text-[12px] font-medium px-2.5 py-0.5 rounded-full bg-[var(--subtle)] text-[var(--accent)]">
                            {rt.label}
                          </span>

                          <ArrowRight
                            className="w-3.5 h-3.5 text-[var(--ink-muted)] opacity-60 shrink-0"
                            aria-hidden="true"
                          />

                          <span
                            className={`inline-flex items-center gap-1.5 ${
                              selectedEntityId === rt.toTypeId
                                ? 'font-semibold text-[var(--accent)]'
                                : 'font-medium text-[var(--ink)]'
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
                          <span className="font-mono text-[11.5px] text-[var(--ink-muted)] tabular-nums">
                            {matchedEdges.length}
                          </span>
                          <span className="text-[var(--ink-muted)] opacity-55 group-hover:opacity-100 transition-opacity">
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
                          <div className="mt-3 pt-2.5 border-t border-[var(--border)] space-y-2.5">
                            <p className="text-[12.5px] text-[var(--ink-muted)] leading-snug">
                              {rt.description}
                            </p>

                            {matchedEdges.length === 0 ? (
                              <p className="text-[12px] text-[var(--ink-muted)]">
                                {isEn
                                  ? 'No relations of this type found in the active slice scope.'
                                  : '当前切片筛选范围内未发现此类关联。'}
                              </p>
                            ) : (
                              <div className="space-y-1.5">
                                {matchedEdges.map((edge) => {
                                  const isEdgeOpen = expandedEdgeId === edge.id;
                                  return (
                                    <div
                                      key={edge.id}
                                      className="rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-3.5 py-2.5"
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
                                          <span className="font-medium text-[var(--ink)]">
                                            {edge.fromName}
                                          </span>
                                          <span className="text-[12px] text-[var(--accent)] font-medium">
                                            {edge.relationLabel}
                                          </span>
                                          <span className="font-medium text-[var(--ink)]">
                                            {edge.toName}
                                          </span>
                                        </div>

                                        <div className="flex items-center gap-2 shrink-0">
                                          <span className="text-[11.5px] text-[var(--ink-muted)] tabular-nums">
                                            {isEn
                                              ? `${edge.sourceIds.length} source${edge.sourceIds.length === 1 ? '' : 's'}`
                                              : `${edge.sourceIds.length} 份素材`}
                                          </span>
                                          <span className="text-[var(--ink-muted)] opacity-60 group-hover:opacity-100">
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
