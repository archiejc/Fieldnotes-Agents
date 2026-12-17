import { useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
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
  formatExcerptChipLabel,
  formatShortSourceNameForLocale,
  formatSourceSpanCount,
  getModalityLabel,
  getPresetLensShortLabel,
  useLocale,
} from '../domain/i18n';
import type {
  CanonicalGraphNode,
  DerivedGraphEdge,
  DerivedKnowledgeGraph,
} from '../domain/workspace';
import { useTheme } from '../domain/theme';
import {
  ENTITY_SEMANTIC_COLORS_DARK,
  MODALITY_SEMANTIC_COLORS,
  MODALITY_SEMANTIC_COLORS_DARK,
} from '../lib/designTokens';
import { BreadcrumbDrillBar, type BreadcrumbNode } from './BreadcrumbDrillBar';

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
  onGotoGraph?: (focusNodeId?: string) => void;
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

interface NormalizedLensOption {
  key: string;
  id: string;
  slug?: string;
  name: string;
  shortLabel: string;
  tagline: string;
}

// Strictly 2 layers: root <-> entity_type | relation_type | entity_instance
type OntologyDrillView =
  | { kind: 'root' }
  | { kind: 'entity_type'; entityTypeId: string }
  | { kind: 'relation_type'; relationTypeId: string }
  | { kind: 'entity_instance'; entityTypeId: string; nodeId: string };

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
  onGotoGraph,
  isInducing = false,
}: OntologyStageProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  const entityPalette = isDark ? ENTITY_SEMANTIC_COLORS_DARK : ENTITY_COLOR_STYLES;
  const modalityDotColor: Record<SourceModality, string> = isDark
    ? {
        document: MODALITY_SEMANTIC_COLORS_DARK.document.hex,
        audio: MODALITY_SEMANTIC_COLORS_DARK.audio.hex,
        image: MODALITY_SEMANTIC_COLORS_DARK.image.hex,
        video: MODALITY_SEMANTIC_COLORS_DARK.video.hex,
      }
    : MODALITY_DOT_COLOR;
  const [drillView, setDrillView] = useState<OntologyDrillView>({ kind: 'root' });
  const [entitySearch, setEntitySearch] = useState('');
  const [hideSingleSourceEdge, setHideSingleSourceEdge] = useState(false);

  const entityMap = useMemo(
    () => new Map(entityTypes.map((e) => [e.id, e])),
    [entityTypes],
  );
  const relationMap = useMemo(
    () => new Map(relationTypes.map((r) => [r.id, r])),
    [relationTypes],
  );
  const sourceMap = useMemo(
    () => new Map(sources.map((s) => [s.id, s])),
    [sources],
  );
  const sliceMap = useMemo(
    () => new Map(slices.map((sl) => [sl.id, sl])),
    [slices],
  );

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
    return (Object.keys(ONTOLOGY_LENSES) as Array<keyof typeof ONTOLOGY_LENSES>).map(
      (lensKey) => {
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
          shortLabel:
            SHORT_LENS_LABEL[lensKey] ?? ONTOLOGY_LENSES[lensKey].shortLabel,
          tagline: ONTOLOGY_LENSES[lensKey].tagline,
        };
      },
    );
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

  const rankedEntityByNodeId = useMemo(
    () => new Map(rankedEntities.map((r) => [r.node.id, r])),
    [rankedEntities],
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

  const activeFilterTypeId =
    drillView.kind === 'entity_type' ? drillView.entityTypeId : null;

  const allEntitiesCrossSource = useMemo(
    () =>
      rankedEntities.length > 0 &&
      rankedEntities.every((r) => r.crossSourceCount >= 2),
    [rankedEntities],
  );

  const effectiveHideSingleSourceEdge = allEntitiesCrossSource
    ? false
    : hideSingleSourceEdge;

  const { visible: displayedEntityRows, hiddenSingleSourceCount } = useMemo(
    () =>
      filterGovernanceEntities(rankedEntities, {
        entityTypeId: activeFilterTypeId,
        searchQuery: entitySearch,
        hideSingleSourceEdge: effectiveHideSingleSourceEdge,
      }),
    [
      rankedEntities,
      activeFilterTypeId,
      entitySearch,
      effectiveHideSingleSourceEdge,
    ],
  );

  const hubConceptCount = useMemo(
    () => rankedEntities.filter((r) => r.crossSourceCount >= 2).length,
    [rankedEntities],
  );

  const scopeBadgeText = isEn
    ? focusedSliceCount === totalSliceCount
      ? `${totalSliceCount} excerpt${totalSliceCount === 1 ? '' : 's'}`
      : `${focusedSliceCount} / ${totalSliceCount} excerpts${activeThemeLabel ? ` · ${activeThemeLabel}` : ''}`
    : focusedSliceCount === totalSliceCount
      ? `共 ${totalSliceCount} 条摘录`
      : `已选 ${focusedSliceCount} / ${totalSliceCount} 条${activeThemeLabel ? ` · ${activeThemeLabel}` : ''}`;

  const activeLensShortTitle =
    matchedDynamicLens?.shortLabel ??
    activeLensMeta?.shortLabel ??
    (isEn ? 'Ontology Lens' : '研究透镜');

  const activeDrillEntityType =
    drillView.kind === 'entity_type' || drillView.kind === 'entity_instance'
      ? (entityMap.get(drillView.entityTypeId) ?? null)
      : null;

  const activeDrillRelationType =
    drillView.kind === 'relation_type'
      ? (relationMap.get(drillView.relationTypeId) ?? null)
      : null;

  const activeDrillNode =
    drillView.kind === 'entity_instance'
      ? (rankedEntityByNodeId.get(drillView.nodeId) ?? null)
      : null;

  const activeRelTriples = useMemo(
    () =>
      activeDrillRelationType
        ? getTriplesForRelationType(
            activeDrillRelationType.id,
            previewGraph.edges,
            slices,
            sources,
          )
        : [],
    [activeDrillRelationType, previewGraph.edges, slices, sources],
  );

  const activeNodeTriples = useMemo(() => {
    if (!activeDrillNode) return [];
    return previewGraph.edges
      .filter(
        (e) =>
          e.fromNodeId === activeDrillNode.node.id ||
          e.toNodeId === activeDrillNode.node.id,
      )
      .map((edge) => ({
        edge,
        supportingSlices: edge.sliceIds
          .map((sid) => sliceMap.get(sid))
          .filter((sl): sl is DataSlice => Boolean(sl)),
      }));
  }, [activeDrillNode, previewGraph.edges, sliceMap]);

  // Strictly 2-level breadcrumb path
  const breadcrumbItems = useMemo<BreadcrumbNode[]>(() => {
    if (drillView.kind === 'root') {
      return [
        {
          id: 'ontology-root',
          label: isEn ? 'Ontology' : '本体框架',
        },
        {
          id: 'lens-active',
          label: activeLensShortTitle,
        },
      ];
    }

    const leafLabel =
      drillView.kind === 'entity_type' && activeDrillEntityType
        ? activeDrillEntityType.name
        : drillView.kind === 'relation_type' && activeDrillRelationType
          ? activeDrillRelationType.label
          : drillView.kind === 'entity_instance' && activeDrillNode
            ? activeDrillNode.node.name
            : activeLensShortTitle;

    return [
      {
        id: 'lens-root',
        label: activeLensShortTitle,
        onSelect: () => setDrillView({ kind: 'root' }),
      },
      {
        id:
          drillView.kind === 'entity_type'
            ? `et-${drillView.entityTypeId}`
            : drillView.kind === 'relation_type'
              ? `rt-${drillView.relationTypeId}`
              : `node-${drillView.nodeId}`,
        label: leafLabel,
      },
    ];
  }, [
    isEn,
    activeLensShortTitle,
    drillView,
    activeDrillEntityType,
    activeDrillRelationType,
    activeDrillNode,
  ]);

  const drillViewKey = useMemo(() => {
    switch (drillView.kind) {
      case 'root':
        return `root-${effectiveLensKey}`;
      case 'entity_type':
        return `et-${drillView.entityTypeId}`;
      case 'relation_type':
        return `rt-${drillView.relationTypeId}`;
      case 'entity_instance':
        return `ni-${drillView.nodeId}`;
    }
  }, [drillView, effectiveLensKey]);

  const renderSliceJumpButton = (sliceId: string) => {
    const label = formatExcerptChipLabel(sliceId, isEn);
    return (
      <button
        key={`jump-${sliceId}`}
        type="button"
        data-testid={`ontology-slice-jump-${sliceId}`}
        onClick={() => onInspectSlice?.(sliceId)}
        disabled={!onInspectSlice}
        className="h-[24px] px-2 rounded-[6px] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)]/70 border border-[var(--accent-border)] text-[11.5px] font-medium text-[var(--accent-text)] tabular-nums inline-flex items-center gap-1 shrink-0 cursor-pointer disabled:cursor-default transition-colors"
        title={
          isEn
            ? `Jump to ${label} in 01 Data Curation`
            : `跳转到 01 线索整理查看${label}`
        }
      >
        <span>{label}</span>
        {onInspectSlice && <ExternalLink className="w-3 h-3" aria-hidden="true" />}
      </button>
    );
  };

  // Cold-Start Induction State
  if (coldStart || entityTypes.length === 0) {
    return (
      <div className="flex-1 lg:h-full min-h-0 flex flex-col gap-4 pb-4 bg-[var(--bg)]">
        <div className="flex flex-wrap items-center justify-between gap-3 shrink-0 pt-1">
          <div className="flex flex-wrap items-baseline gap-3">
            <h1 className="text-[24px] md:text-[26px] font-semibold tracking-[-0.025em] leading-none text-[var(--ink)]">
              {isEn ? 'Ontology' : '本体框架'}
            </h1>
            <span className="text-[12.5px] text-[var(--ink-secondary)] tabular-nums">
              {scopeBadgeText}
            </span>
          </div>

          <div
            className="inline-flex flex-wrap items-center gap-1 p-1 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)]"
            role="group"
            aria-label={isEn ? 'Ontology analytical lenses' : '研究本体透镜'}
          >
            {resolvedLenses.length === 0 ? (
              <span className="min-h-[28px] px-3 rounded-[4px] text-[12px] font-medium inline-flex items-center text-[var(--ink-secondary)]">
                {isEn ? 'Pending induction' : '待归纳透镜'}
              </span>
            ) : (
              resolvedLenses.map((lens) => (
                <button
                  key={lens.id || lens.key}
                  type="button"
                  aria-pressed={false}
                  title={lens.tagline}
                  onClick={() => onApplyLens(lens.key)}
                  className="min-h-[28px] px-3 rounded-[4px] text-[12.5px] inline-flex items-center transition-colors cursor-pointer bg-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)] font-medium"
                >
                  {lens.shortLabel}
                </button>
              ))
            )}
          </div>
        </div>

        <div className="flex-1 min-h-0 flex items-center justify-center">
          <div
            data-testid="ontology-cold-start-card"
            className="rounded-[8px] bg-[var(--surface)] border border-[var(--border)] shadow-none p-8 max-w-lg w-full text-center space-y-4"
          >
            <div className="flex justify-center">
              <span
                data-testid="cold-start-slice-count"
                className="inline-flex items-center gap-2 px-3 py-1 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)] text-[12px] font-medium text-[var(--ink)] tabular-nums"
              >
                <span
                  aria-hidden="true"
                  className={`w-2 h-2 rounded-full shrink-0 ${
                    focusedSliceCount > 0 ? 'bg-[var(--success)]' : 'bg-[var(--tension)]'
                  }`}
                />
                <span>
                  {isEn
                    ? focusedSliceCount > 0
                      ? `${focusedSliceCount} / ${totalSliceCount} focused excerpts ready`
                      : '0 focused excerpts'
                    : focusedSliceCount > 0
                      ? `已就绪 ${focusedSliceCount} / ${totalSliceCount} 条聚焦摘录`
                      : '当前 0 条聚焦摘录'}
                </span>
              </span>
            </div>

            <div className="space-y-1.5">
              <h2 className="text-[17px] font-semibold text-[var(--ink)]">
                {isEn
                  ? 'Stage 02 · Cold-Start Lens Induction'
                  : '阶段 02 · 研究透镜冷启动归纳'}
              </h2>
              <p className="text-[13.5px] text-[var(--ink-secondary)] leading-relaxed">
                {isEn
                  ? 'Sidekick induces 3 complementary analytical lenses and a shared entity-relation pool from the excerpts focused in 01 Data Curation.'
                  : 'Sidekick 将基于你在 01 线索整理中聚焦的研究摘录，自动归纳 3 套互补的候选研究透镜与共享实体关系池。'}
              </p>
            </div>

            <div className="pt-1 flex flex-col items-center gap-3">
              <button
                type="button"
                data-testid="induce-lenses-btn"
                disabled={focusedSliceCount === 0 || isInducing}
                onClick={() => onInduceLenses?.()}
                className={`min-h-[38px] px-5 rounded-[6px] text-[13px] font-semibold inline-flex items-center justify-center gap-2 transition-colors border ${
                  focusedSliceCount === 0 || isInducing
                    ? 'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-faint)] cursor-not-allowed'
                    : 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] hover:bg-[var(--accent-border)]/70 cursor-pointer'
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
                        ? 'Induce Lenses from Focused Excerpts'
                        : '从聚焦摘录归纳研究透镜'}
                    </span>
                  </>
                )}
              </button>

              {focusedSliceCount === 0 && (
                <div className="space-y-2.5 w-full">
                  <div
                    role="note"
                    data-testid="curate-first-hint"
                    className="rounded-[6px] border border-[var(--border)] border-l-2 border-l-[var(--tension)] bg-[var(--rail-bg)] px-4 py-2.5 text-[12.5px] text-[var(--ink)] leading-relaxed text-left"
                  >
                    {isEn
                      ? 'Curate first, structure second: head to 01 Data Curation to add sources or focus at least 1 excerpt before inducing lenses.'
                      : '先整理后建构：请先前往 01 线索整理添加研究资料或勾选至少 1 条聚焦摘录，随后即可一键归纳研究透镜。'}
                  </div>

                  <button
                    type="button"
                    data-testid="goto-curate-btn"
                    onClick={() => onGotoCurate?.()}
                    className="lg-btn min-h-[34px] px-4 rounded-[6px] text-[12.5px] font-semibold text-[var(--accent-text)] inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>
                      {isEn
                        ? 'Go to 01 Data Curation'
                        : '前往 01 线索整理筛选摘录'}
                    </span>
                  </button>
                </div>
              )}

              {resolvedLenses.length > 0 && (
                <div className="pt-2 border-t border-[var(--border-subtle)] w-full flex flex-wrap items-center justify-center gap-2">
                  <span className="text-[12px] text-[var(--ink-secondary)]">
                    {isEn ? 'Or apply an existing lens:' : '或直接应用已有透镜：'}
                  </span>
                  {resolvedLenses.map((lens) => (
                    <button
                      key={lens.key}
                      type="button"
                      onClick={() => onApplyLens(lens.key)}
                      className="lg-btn min-h-[30px] px-3 rounded-[6px] text-[var(--accent-text)] text-[12px] font-semibold cursor-pointer"
                    >
                      {isEn ? `Load ${lens.shortLabel}` : `加载${lens.shortLabel}`}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="ontology-stage-shell"
      className="flex-1 lg:h-full min-h-0 flex flex-col lg:grid lg:grid-cols-[244px_minmax(0,1fr)] xl:grid-cols-[264px_minmax(0,1fr)] lg:items-stretch gap-0"
    >
      {/* Left Full-Height Sidebar: Lenses + Scroll-Pinned Header + Cross-Literature Entity Index */}
      <aside
        aria-label={isEn ? 'Ontology lenses and entities' : '本体透镜与跨篇实体导航'}
        data-testid="ontology-left-rail"
        className="w-full lg:w-[244px] xl:w-[264px] lg:h-full lg:min-h-0 rounded-none bg-[var(--rail-bg)] border-b lg:border-b-0 lg:border-r border-[var(--border)] shadow-none flex flex-col overflow-hidden shrink-0"
      >
        <div
          data-testid="ontology-left-rail-header"
          className="px-4 py-3.5 border-b border-[var(--border)] space-y-2.5 shrink-0 bg-[var(--rail-bg)]"
        >
          <div className="flex items-baseline justify-between gap-2">
            <h1 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--ink)]">
              {isEn ? 'Ontology' : '本体框架'}
            </h1>
            <span className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums">
              {scopeBadgeText}
            </span>
          </div>

          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label={isEn ? 'Ontology analytical lenses' : '研究本体透镜'}
          >
            {resolvedLenses.map((lens) => {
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
                    setDrillView({ kind: 'root' });
                    onApplyLens(lens.key);
                  }}
                  className={`h-[28px] px-2.5 rounded-[6px] border text-[12px] inline-flex items-center transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                      : 'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)] font-medium'
                  }`}
                >
                  {lens.shortLabel}
                </button>
              );
            })}

            {showCustomBadge && (
              <span className="h-[28px] px-2.5 rounded-[6px] bg-[var(--accent-tint)] border border-[var(--accent-border)] text-[var(--accent-text)] text-[12px] font-semibold inline-flex items-center">
                {isEn ? 'Custom' : '自定义'}
              </span>
            )}
          </div>

          <p className="text-[12px] text-[var(--ink-secondary)] leading-snug line-clamp-2">
            {activeLensMeta
              ? activeLensMeta.tagline
              : isEn
                ? 'Custom ontology lens co-evolved with Sidekick.'
                : '由 Sidekick 实时协助演化的自定义本体透镜。'}
          </p>

          {/* Search + Cross-source only Toggle */}
          <div className="space-y-1">
            <div
              className={
                isEn
                  ? 'flex flex-col items-stretch gap-1.5'
                  : 'flex items-center gap-1.5'
              }
            >
              <div className="relative flex-1 min-w-0">
                <Search
                  className="w-3.5 h-3.5 text-[var(--ink-faint)] absolute left-2 xl:left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={entitySearch}
                  onChange={(e) => setEntitySearch(e.target.value)}
                  data-testid="ontology-entity-search"
                  placeholder={isEn ? 'Filter entities…' : '检索实体或别名…'}
                  aria-label={isEn ? 'Search entities' : '搜索实体'}
                  className={`w-full h-[32px] pl-7 xl:pl-8 ${
                    entitySearch ? 'pr-6' : 'pr-1.5 xl:pr-2.5'
                  } [&::-webkit-search-cancel-button]:hidden rounded-[6px] bg-[var(--subtle)] border border-[var(--border)] text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:border-[var(--accent)] focus:bg-[var(--surface)] focus:outline-none transition-colors`}
                />
                {entitySearch && (
                  <button
                    type="button"
                    onClick={() => setEntitySearch('')}
                    aria-label={isEn ? 'Clear entity search' : '清空实体搜索'}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer"
                  >
                    <X className="w-3 h-3" aria-hidden="true" />
                  </button>
                )}
              </div>

              <button
                type="button"
                role="switch"
                disabled={allEntitiesCrossSource}
                aria-disabled={allEntitiesCrossSource ? 'true' : undefined}
                aria-checked={
                  allEntitiesCrossSource ? false : effectiveHideSingleSourceEdge
                }
                data-testid="ontology-hide-single-source-toggle"
                onClick={() => {
                  if (allEntitiesCrossSource) return;
                  setHideSingleSourceEdge((v) => !v);
                }}
                title={
                  allEntitiesCrossSource
                    ? isEn
                      ? 'All entities already span multiple sources'
                      : '全部实体均已跨篇覆盖'
                    : isEn
                      ? 'Hide single-source peripheral entities'
                      : '仅显示出现在两份及以上资料中的跨篇实体'
                }
                className={`h-[32px] px-2.5 rounded-[6px] border text-[11.5px] inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors ${
                  isEn ? 'self-start ' : ''
                }${
                  allEntitiesCrossSource
                    ? 'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-faint)] cursor-not-allowed'
                    : effectiveHideSingleSourceEdge
                      ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold cursor-pointer'
                      : 'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)] font-medium cursor-pointer'
                }`}
              >
                <EyeOff className="w-3 h-3" aria-hidden="true" />
                <span>{isEn ? 'Cross-source only' : '仅跨篇'}</span>
              </button>
            </div>

            {allEntitiesCrossSource && (
              <p
                data-testid="ontology-all-cross-source-hint"
                className="text-[11px] text-[var(--ink-faint)] leading-snug"
              >
                {isEn
                  ? 'All entities already span multiple sources'
                  : '全部实体均已跨篇覆盖'}
              </p>
            )}
          </div>
        </div>

        {/* Independently Scrollable Entity Selector List */}
        <div
          data-testid="ontology-left-rail-list"
          className="flex-1 min-h-0 overflow-y-auto fn-scroll p-2 space-y-0.5"
        >
          {displayedEntityRows.length === 0 ? (
            <div className="p-5 text-center space-y-2 text-[12.5px] text-[var(--ink-secondary)]">
              <p>
                {isEn
                  ? 'No entities match the current filter.'
                  : '当前筛选条件下未找到匹配实体。'}
              </p>
              {effectiveHideSingleSourceEdge && hiddenSingleSourceCount > 0 && (
                <button
                  type="button"
                  onClick={() => setHideSingleSourceEdge(false)}
                  className="text-[12px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
                >
                  {isEn
                    ? `Show ${hiddenSingleSourceCount} single-source entities`
                    : `显示 ${hiddenSingleSourceCount} 个单篇边缘实体`}
                </button>
              )}
            </div>
          ) : (
            displayedEntityRows.map((row) => {
              const { node, crossSourceCount } = row;
              const isSelected =
                drillView.kind === 'entity_instance' &&
                drillView.nodeId === node.id;
              const nodeType = entityMap.get(node.entityTypeId);
              const dotClass = nodeType
                ? (entityPalette[nodeType.color] ??
                    entityPalette.teal).dot
                : entityPalette.teal.dot;
              const isHub = crossSourceCount >= 2;

              return (
                <button
                  key={node.id}
                  type="button"
                  data-testid={`ontology-entity-row-${node.id}`}
                  data-cross-source-count={crossSourceCount}
                  aria-pressed={isSelected}
                  onClick={() =>
                    setDrillView(
                      isSelected
                        ? { kind: 'root' }
                        : {
                            kind: 'entity_instance',
                            entityTypeId: node.entityTypeId,
                            nodeId: node.id,
                          },
                    )
                  }
                  className={`w-full px-2.5 py-2 rounded-[6px] border flex items-center justify-between gap-2 text-left transition-colors cursor-pointer group ${
                    isSelected
                      ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)]'
                      : 'bg-transparent border-transparent hover:bg-[var(--subtle)] text-[var(--ink-body)]'
                  }`}
                >
                  <div className="min-w-0 flex items-center gap-2 flex-1">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`}
                      aria-hidden="true"
                    />
                    <span
                      className={`text-[13px] truncate ${
                        isSelected ? 'font-semibold text-[var(--accent-text)]' : 'font-normal text-[var(--ink)]'
                      }`}
                    >
                      {node.name}
                    </span>
                  </div>

                  <span
                    data-testid={`entity-coverage-badge-${node.id}`}
                    className={`text-[11px] tabular-nums shrink-0 px-1.5 py-0.5 rounded-[4px] ${
                      isHub
                        ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                        : 'text-[var(--ink-faint)]'
                    }`}
                  >
                    {formatSourceSpanCount(crossSourceCount, isEn)}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {/* Fixed Footer */}
        <div
          data-testid="ontology-left-rail-footer"
          className="px-4 py-3 border-t border-[var(--border)] text-[12px] text-[var(--ink-secondary)] flex items-center justify-between shrink-0 bg-[var(--rail-bg)]"
        >
          <span className="tabular-nums">
            {isEn
              ? `${displayedEntityRows.length} ${displayedEntityRows.length === 1 ? 'entity' : 'entities'}`
              : `${displayedEntityRows.length} 个实体`}
          </span>
          <span className="tabular-nums">
            {isEn ? `${hubConceptCount} cross-source` : `${hubConceptCount} 个跨篇枢纽`}
          </span>
        </div>
      </aside>

      {/* Right Main Panel: Strictly 2-Layer Direct Drill Card (root <-> entity_type / relation_type / entity_instance) */}
      <section
        aria-label={
          isEn ? 'Ontology drill-down explorer' : '本体框架下钻探索卡片'
        }
        data-testid="ontology-drill-card"
        className="flex-1 lg:h-full lg:min-h-0 fn-paper-card rounded-none bg-[var(--bg)] border-0 shadow-none flex flex-col overflow-hidden"
      >
        {/* Fixed Top Bar */}
        <BreadcrumbDrillBar
          stageStep="02"
          testId="ontology-breadcrumb-bar"
          items={breadcrumbItems}
          rightSlot={
            <div className="flex items-center gap-1.5 shrink-0">
              {drillView.kind !== 'root' && (
                <button
                  type="button"
                  data-testid="ontology-back-btn"
                  onClick={() => setDrillView({ kind: 'root' })}
                  className="h-[34px] px-3 rounded-[6px] bg-[var(--subtle)] hover:bg-[var(--subtle-hover)] border border-[var(--border)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap shrink-0"
                >
                  <ChevronLeft className="w-3.5 h-3.5 text-[var(--ink-secondary)]" aria-hidden="true" />
                  <span>{isEn ? 'Overview' : '返回总览'}</span>
                </button>
              )}
              <button
                type="button"
                data-testid="ontology-goto-graph-btn"
                onClick={() => onGotoGraph?.(activeDrillNode?.node.id)}
                className="h-[34px] px-3 rounded-[6px] bg-[var(--accent-tint)] hover:bg-[var(--accent-border)]/70 border border-[var(--accent-border)] text-[12.5px] font-semibold text-[var(--accent-text)] inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap shrink-0"
              >
                <span>
                  {isEn
                    ? 'View in knowledge graph →'
                    : '在知识图谱中查看 →'}
                </span>
              </button>
            </div>
          }
        />

        {/* Scrollable 2-Layer Body */}
        <div className="flex-1 min-h-0 overflow-y-auto fn-scroll px-5 py-5">
          <div key={drillViewKey} className="fn-drill-stage space-y-8">
            {/* Layer 1: Root Overview (Entity Types + Relation Types) */}
            {drillView.kind === 'root' && (
              <>
                {/* Group 1: Entities */}
                <div className="space-y-2">
                  <div className="px-4 pb-1.5 flex items-center justify-between text-[12px] font-semibold tracking-[0.02em] text-[var(--ink-secondary)] border-b border-[var(--border-subtle)]">
                    <span>{isEn ? 'Entities' : '实体类型'}</span>
                    <span className="text-[var(--ink-faint)] tabular-nums">
                      {entityTypes.length}
                    </span>
                  </div>
                  <div>
                    {entityTypes.map((et) => {
                      const style =
                        entityPalette[et.color] ??
                        entityPalette.teal;
                      const matched = nodesByType.get(et.id) ?? [];
                      return (
                        <button
                          key={et.id}
                          type="button"
                          data-testid={`ontology-entity-type-row-${et.id}`}
                          onClick={() =>
                            setDrillView({
                              kind: 'entity_type',
                              entityTypeId: et.id,
                            })
                          }
                          className="w-full min-h-[48px] px-4 py-2.5 fn-drill-row border-b border-[var(--border-subtle)] rounded-none flex items-center justify-between gap-3.5 text-left cursor-pointer group"
                        >
                          <div className="min-w-0 flex items-center gap-3 flex-1">
                            <span
                              className={`w-2.5 h-2.5 rounded-full shrink-0 ${style.dot}`}
                              aria-hidden="true"
                            />
                            <span className="text-[14px] font-normal text-[var(--ink)] leading-[1.45] truncate">
                              {et.name}
                            </span>
                          </div>
                          <div className="flex items-center gap-2.5 shrink-0">
                            <span className="text-[12px] text-[var(--ink-faint)] tabular-nums">
                              {matched.length}
                            </span>
                            <ChevronRight
                              className="w-4 h-4 text-[var(--ink-faint)] shrink-0"
                              aria-hidden="true"
                            />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Group 2: Relations */}
                <div className="space-y-2">
                  <div className="px-4 pb-1.5 flex items-center justify-between text-[12px] font-semibold tracking-[0.02em] text-[var(--ink-secondary)] border-b border-[var(--border-subtle)]">
                    <span>{isEn ? 'Relations' : '关系类型'}</span>
                    <span className="text-[var(--ink-faint)] tabular-nums">
                      {relationTypes.length}
                    </span>
                  </div>
                  <div>
                    {relationTypes.map((rt) => {
                      const fromEt = entityMap.get(rt.fromTypeId);
                      const toEt = entityMap.get(rt.toTypeId);
                      const matchedEdges = edgesByType.get(rt.id) ?? [];
                      const isEmptyRelation = matchedEdges.length === 0;
                      return (
                        <button
                          key={rt.id}
                          type="button"
                          disabled={isEmptyRelation}
                          aria-disabled={isEmptyRelation ? 'true' : undefined}
                          data-empty-relation={isEmptyRelation ? 'true' : undefined}
                          data-testid={`ontology-relation-type-${rt.id}`}
                          onClick={() => {
                            if (isEmptyRelation) return;
                            setDrillView({
                              kind: 'relation_type',
                              relationTypeId: rt.id,
                            });
                          }}
                          className={`w-full min-h-[48px] px-4 py-2.5 border-b border-[var(--border-subtle)] rounded-none flex items-center justify-between gap-3.5 text-left group ${
                            isEmptyRelation
                              ? 'bg-[var(--disabled-bg)] text-[var(--disabled-ink)] cursor-not-allowed'
                              : 'fn-drill-row cursor-pointer'
                          }`}
                        >
                          <div className="min-w-0 flex items-center gap-3 flex-1">
                            <ArrowRight
                              className={`w-3.5 h-3.5 shrink-0 ${
                                isEmptyRelation ? 'text-[var(--disabled-ink)]' : 'text-[var(--accent-text)]'
                              }`}
                              aria-hidden="true"
                            />
                            <span
                              className={`text-[14px] font-normal leading-[1.45] truncate ${
                                isEmptyRelation ? 'text-[var(--disabled-ink)]' : 'text-[var(--ink)]'
                              }`}
                            >
                              {fromEt?.name ?? (isEn ? 'Entity' : '实体')} →{' '}
                              <span
                                className={`font-medium ${
                                  isEmptyRelation ? 'text-[var(--disabled-ink)]' : 'text-[var(--accent-text)]'
                                }`}
                              >
                                {rt.label}
                              </span>{' '}
                              → {toEt?.name ?? (isEn ? 'Entity' : '实体')}
                            </span>
                          </div>
                          <div className="flex items-center gap-2.5 shrink-0">
                            <span className="text-[12px] text-[var(--ink-faint)] tabular-nums">
                              {matchedEdges.length}
                            </span>
                            {!isEmptyRelation && (
                              <ChevronRight
                                className="w-4 h-4 text-[var(--ink-faint)] shrink-0"
                                aria-hidden="true"
                              />
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            {/* Layer 2a: Entity Type -> Cross-Paper Entities + Direct 1-Click Excerpt Jump Buttons */}
            {drillView.kind === 'entity_type' && activeDrillEntityType && (
              <div className="max-w-[780px] mx-auto px-2 md:px-4 py-2 space-y-5">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        (
                          entityPalette[activeDrillEntityType.color] ??
                          entityPalette.teal
                        ).dot
                      }`}
                      aria-hidden="true"
                    />
                    <span className="font-medium text-[var(--ink-secondary)]">
                      {isEn ? 'Entity Type' : '实体类型'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">
                      {isEn
                        ? `${(nodesByType.get(activeDrillEntityType.id) ?? []).length} instances`
                        : `${(nodesByType.get(activeDrillEntityType.id) ?? []).length} 个实体`}
                    </span>
                  </div>
                  <h2 className="text-[21px] font-semibold tracking-[-0.02em] text-[var(--ink)] leading-[1.35]">
                    {activeDrillEntityType.name}
                  </h2>
                  <p className="text-[14.5px] text-[var(--ink-secondary)] leading-[1.68]">
                    {activeDrillEntityType.description}
                  </p>
                </div>

                <div className="border-t border-[var(--border-subtle)]">
                  {(nodesByType.get(activeDrillEntityType.id) ?? []).length === 0 ? (
                    <p className="py-6 text-[14px] text-[var(--ink-secondary)]">
                      {isEn
                        ? 'No entities of this type found in the active excerpt scope.'
                        : '当前摘录筛选范围内未发现此实体类型的实例。'}
                    </p>
                  ) : (
                    (nodesByType.get(activeDrillEntityType.id) ?? []).map((node) => {
                      const rowMeta = rankedEntityByNodeId.get(node.id);
                      const count = rowMeta?.crossSourceCount ?? node.sourceIds.length;
                      const supportingSlices = node.sliceIds
                        .map((sid) => sliceMap.get(sid))
                        .filter((sl): sl is DataSlice => Boolean(sl));

                      return (
                        <div
                          key={node.id}
                          className="py-4 border-b border-[var(--border-subtle)] space-y-2.5"
                        >
                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                setDrillView({
                                  kind: 'entity_instance',
                                  entityTypeId: node.entityTypeId,
                                  nodeId: node.id,
                                })
                              }
                              className="text-[15.5px] font-semibold text-[var(--ink)] hover:text-[var(--accent-text)] text-left cursor-pointer transition-colors"
                            >
                              {node.name}
                            </button>
                            <span className="text-[12px] text-[var(--ink-secondary)] tabular-nums shrink-0">
                              {formatSourceSpanCount(count, isEn)}
                            </span>
                          </div>

                          {rowMeta && rowMeta.aliases.length > 0 && (
                            <p className="text-[13px] text-[var(--ink-secondary)]">
                              {isEn
                                ? `Aliases: ${rowMeta.aliases.join(', ')}`
                                : `别名：${rowMeta.aliases.join('、')}`}
                            </p>
                          )}

                          {rowMeta?.description && (
                            <p className="text-[14px] text-[var(--ink-body)] leading-[1.68]">
                              {rowMeta.description}
                            </p>
                          )}

                          {supportingSlices.length > 0 && (
                            <div className="space-y-1.5 pt-1">
                              {supportingSlices.map((sl) => {
                                const src = sourceMap.get(sl.sourceId);
                                const srcLabel = src
                                  ? formatShortSourceNameForLocale(src, locale)
                                  : sl.sourceId;
                                const pageLabel = sl.pageNo
                                  ? isEn
                                    ? `p. ${sl.pageNo}`
                                    : `第 ${sl.pageNo} 页`
                                  : sl.locator;
                                return (
                                  <div
                                    key={`${node.id}-${sl.id}`}
                                    className="flex flex-wrap items-center justify-between gap-2 text-[13px]"
                                  >
                                    <div className="flex items-center gap-2 min-w-0 flex-1">
                                      {renderSliceJumpButton(sl.id)}
                                      <span className="text-[var(--ink)] font-normal truncate">
                                        {sl.headline}
                                      </span>
                                    </div>
                                    <span className="text-[11.5px] text-[var(--ink-faint)] tabular-nums shrink-0">
                                      {srcLabel} · {pageLabel}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {/* Layer 2b: Relation Type -> Cross-Source Triples + Direct 1-Click Excerpt Jump Buttons */}
            {drillView.kind === 'relation_type' && activeDrillRelationType && (
              <div className="max-w-[780px] mx-auto px-2 md:px-4 py-2 space-y-5">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                    <span className="font-medium text-[var(--ink-secondary)]">
                      {isEn ? 'Relation Type' : '关系类型'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">
                      {isEn
                        ? `${activeRelTriples.length} ${activeRelTriples.length === 1 ? 'relation' : 'relations'}`
                        : `${activeRelTriples.length} 条关系`}
                    </span>
                  </div>
                  <h2 className="text-[21px] font-semibold tracking-[-0.02em] text-[var(--ink)] leading-[1.35]">
                    {activeDrillRelationType.label}
                  </h2>
                  <p className="text-[14.5px] text-[var(--ink-secondary)] leading-[1.68]">
                    {activeDrillRelationType.description}
                  </p>
                </div>

                {activeRelTriples.length === 0 ? (
                  <p className="py-6 border-t border-[var(--border-subtle)] text-[14px] text-[var(--ink-secondary)]">
                    {isEn
                      ? 'No instances of this relation type found in the active excerpt scope.'
                      : '当前摘录筛选范围内未发现此关系类型的实例。'}
                  </p>
                ) : (
                  <div
                    data-testid={`relation-triples-list-${activeDrillRelationType.id}`}
                    className="border-t border-[var(--border-subtle)]"
                  >
                    {activeRelTriples.map(({ edge, supportingSlices }) => (
                      <div
                        key={edge.id}
                        data-testid={`ontology-triple-row-${edge.id}`}
                        className="py-4 border-b border-[var(--border-subtle)] space-y-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-[15.5px] font-normal text-[var(--ink)] leading-[1.4]">
                            {edge.fromName} →{' '}
                            <span className="font-semibold text-[var(--accent-text)]">
                              {edge.relationLabel}
                            </span>{' '}
                            → {edge.toName}
                          </p>
                          <div className="flex items-center gap-2 shrink-0">
                            {edge.edgeNature === 'tension' && (
                              <span className="px-2 py-0.5 rounded-[4px] border border-[var(--border)] border-l-2 border-l-[var(--tension)] bg-transparent text-[var(--tension-text)] text-[11.5px] font-semibold">
                                {isEn ? 'Tension' : '张力冲突'}
                              </span>
                            )}
                            <span className="text-[12px] text-[var(--ink-secondary)] tabular-nums">
                              {isEn
                                ? `${formatSourceSpanCount(edge.sourceIds.length, true)} · ${edge.sliceIds.length} ${edge.sliceIds.length === 1 ? 'excerpt' : 'excerpts'}`
                                : `${edge.sourceIds.length} 篇 · ${edge.sliceIds.length} 条摘录`}
                            </span>
                          </div>
                        </div>

                        {edge.evidenceNote && (
                          <p className="text-[14.5px] text-[var(--ink-body)] leading-[1.68]">
                            {edge.evidenceNote}
                          </p>
                        )}

                        {supportingSlices.length > 0 ? (
                          <div className="space-y-1.5 pt-1">
                            {supportingSlices.map((sl) => {
                              const src = sourceMap.get(sl.sourceId);
                              const srcLabel = src
                                ? formatShortSourceNameForLocale(src, locale)
                                : sl.sourceId;
                              const pageLabel = sl.pageNo
                                ? isEn
                                  ? `p. ${sl.pageNo}`
                                  : `第 ${sl.pageNo} 页`
                                : sl.locator;
                              return (
                                <div
                                  key={`${edge.id}-${sl.id}`}
                                  className="flex flex-wrap items-center justify-between gap-2 text-[13px]"
                                >
                                  <div className="flex items-center gap-2 min-w-0 flex-1">
                                    {renderSliceJumpButton(sl.id)}
                                    <span className="text-[var(--ink)] font-normal truncate">
                                      {sl.headline}
                                    </span>
                                  </div>
                                  <span className="text-[11.5px] text-[var(--ink-faint)] tabular-nums shrink-0">
                                    {srcLabel} · {pageLabel}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        ) : edge.sliceIds.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            {edge.sliceIds.map((sid) => renderSliceJumpButton(sid))}
                          </div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Layer 2c: Entity Instance -> Aliases, Relations, and Direct Supporting Excerpts */}
            {drillView.kind === 'entity_instance' && activeDrillNode && (
              <div className="max-w-[780px] mx-auto px-2 md:px-4 py-2 space-y-6">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                    {activeDrillEntityType && (
                      <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink-secondary)]">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${
                            (
                              entityPalette[activeDrillEntityType.color] ??
                              entityPalette.teal
                            ).dot
                          }`}
                          aria-hidden="true"
                        />
                        {activeDrillEntityType.name}
                      </span>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">
                      {formatSourceSpanCount(activeDrillNode.crossSourceCount, isEn)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">
                      {isEn
                        ? `${activeDrillNode.mentionCount} mentions`
                        : `${activeDrillNode.mentionCount} 处提及`}
                    </span>
                  </div>

                  <h2 className="text-[21px] font-semibold tracking-[-0.02em] text-[var(--ink)] leading-[1.35]">
                    {activeDrillNode.node.name}
                  </h2>

                  {activeDrillNode.aliases.length > 0 && (
                    <p className="text-[13.5px] text-[var(--ink-secondary)]">
                      {isEn
                        ? `Aliases: ${activeDrillNode.aliases.join(', ')}`
                        : `别名：${activeDrillNode.aliases.join('、')}`}
                    </p>
                  )}

                  {activeDrillNode.description && (
                    <p className="text-[15px] text-[var(--ink-body)] leading-[1.7]">
                      {activeDrillNode.description}
                    </p>
                  )}
                </div>

                {activeNodeTriples.length > 0 && (
                  <div className="space-y-2">
                    <h3 className="text-[12px] font-semibold tracking-[0.02em] text-[var(--ink-secondary)]">
                      {isEn ? 'Connected Relations' : '关联关系'}
                    </h3>
                    <div className="border-t border-[var(--border-subtle)]">
                      {activeNodeTriples.map(({ edge, supportingSlices }) => (
                        <div
                          key={`node-rel-${edge.id}`}
                          data-testid={`ontology-triple-row-${edge.id}`}
                          className="py-3.5 border-b border-[var(--border-subtle)] space-y-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="text-[15px] font-normal text-[var(--ink)]">
                              {edge.fromName} →{' '}
                              <span className="font-semibold text-[var(--accent-text)]">
                                {edge.relationLabel}
                              </span>{' '}
                              → {edge.toName}
                            </p>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {(supportingSlices.length > 0
                                ? supportingSlices.map((s) => s.id)
                                : edge.sliceIds
                              ).map((sid) => renderSliceJumpButton(sid))}
                            </div>
                          </div>
                          {edge.evidenceNote && (
                            <p className="text-[13.5px] text-[var(--ink-secondary)] leading-[1.6]">
                              {edge.evidenceNote}
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <h3 className="text-[12px] font-semibold tracking-[0.02em] text-[var(--ink-secondary)]">
                    {isEn ? 'Supporting Research Excerpts' : '支撑原始研究摘录'}
                  </h3>
                  <div className="border-t border-[var(--border-subtle)]">
                    {activeDrillNode.node.sliceIds
                      .map((sid) => sliceMap.get(sid))
                      .filter((sl): sl is DataSlice => Boolean(sl))
                      .map((sl) => {
                        const src = sourceMap.get(sl.sourceId);
                        const mod: SourceModality = src?.modality ?? 'document';
                        const sourceName = src
                          ? formatShortSourceNameForLocale(src, locale)
                          : sl.sourceId;
                        const pageLabel = sl.pageNo
                          ? isEn
                            ? `p. ${sl.pageNo}`
                            : `第 ${sl.pageNo} 页`
                          : sl.locator;

                        return (
                          <div
                            key={sl.id}
                            className="py-4 border-b border-[var(--border-subtle)] space-y-2"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                                <span
                                  className="w-2 h-2 rounded-full shrink-0"
                                  style={{
                                    backgroundColor: modalityDotColor[mod],
                                  }}
                                  aria-hidden="true"
                                />
                                <span className="font-medium text-[var(--ink)]">
                                  {sourceName}
                                </span>
                                <span aria-hidden="true">·</span>
                                <span>{getModalityLabel(mod, locale)}</span>
                                <span aria-hidden="true">·</span>
                                <span className="text-[var(--ink-faint)] tabular-nums">
                                  {pageLabel}
                                </span>
                              </div>
                              {renderSliceJumpButton(sl.id)}
                            </div>

                            <h4 className="text-[15.5px] font-semibold text-[var(--ink)] leading-[1.4]">
                              {sl.headline}
                            </h4>

                            {sl.rawQuote && (
                              <p className="text-[14.5px] text-[var(--ink-body)] leading-[1.7]">
                                “{sl.rawQuote}”
                              </p>
                            )}

                            {sl.boundary && (
                              <p className="text-[13.5px] text-[var(--ink-secondary)] leading-[1.65]">
                                {sl.boundary}
                              </p>
                            )}
                          </div>
                        );
                      })}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Fixed Bottom Footnote Bar */}
        <div
          data-testid="ontology-card-footer"
          className="px-5 py-3 border-t border-[var(--border-subtle)] bg-[var(--bg)] flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--ink-secondary)] shrink-0"
        >
          <span className="tabular-nums">
            {drillView.kind === 'root'
              ? isEn
                ? `${entityTypes.length} entity types · ${relationTypes.length} relation types`
                : `${entityTypes.length} 类实体 · ${relationTypes.length} 类关系`
              : drillView.kind === 'entity_type' && activeDrillEntityType
                ? isEn
                  ? `${(nodesByType.get(activeDrillEntityType.id) ?? []).length} instances in ${activeDrillEntityType.name}`
                  : `${activeDrillEntityType.name} 含 ${(nodesByType.get(activeDrillEntityType.id) ?? []).length} 个实体实例`
                : drillView.kind === 'relation_type' && activeDrillRelationType
                  ? isEn
                    ? `${activeRelTriples.length} relations in ${activeDrillRelationType.label}`
                    : `${activeDrillRelationType.label} 含 ${activeRelTriples.length} 条关系`
                  : isEn
                    ? `Active lens: ${activeLensShortTitle}`
                    : `当前透镜：${activeLensShortTitle}`}
          </span>
          <span className="tabular-nums">
            {isEn
              ? `${previewGraph.nodes.length} ${previewGraph.nodes.length === 1 ? 'entity' : 'entities'} · ${previewGraph.edges.length} ${previewGraph.edges.length === 1 ? 'relation' : 'relations'}`
              : `${previewGraph.nodes.length} 个实体 · ${previewGraph.edges.length} 条关系`}
          </span>
        </div>
      </section>
    </div>
  );
}

