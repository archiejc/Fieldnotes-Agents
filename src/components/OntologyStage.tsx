import { useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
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

type OntologyDrillView =
  | { kind: 'root' }
  | { kind: 'entity_type'; entityTypeId: string }
  | { kind: 'relation_type'; relationTypeId: string }
  | { kind: 'entity_instance'; entityTypeId: string; nodeId: string; sliceId?: string }
  | { kind: 'triple_detail'; relationTypeId: string; edgeId: string; sliceId?: string };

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
    drillView.kind === 'entity_type' || drillView.kind === 'entity_instance'
      ? drillView.entityTypeId
      : null;

  const { visible: displayedEntityRows, hiddenSingleSourceCount } = useMemo(
    () =>
      filterGovernanceEntities(rankedEntities, {
        entityTypeId: activeFilterTypeId,
        searchQuery: entitySearch,
        hideSingleSourceEdge,
      }),
    [rankedEntities, activeFilterTypeId, entitySearch, hideSingleSourceEdge],
  );

  const hubConceptCount = useMemo(
    () => rankedEntities.filter((r) => r.crossSourceCount >= 2).length,
    [rankedEntities],
  );

  const scopeBadgeText = isEn
    ? focusedSliceCount === totalSliceCount
      ? `${totalSliceCount} slice${totalSliceCount === 1 ? '' : 's'}`
      : `${focusedSliceCount} / ${totalSliceCount} slices${activeThemeLabel ? ` · ${activeThemeLabel}` : ''}`
    : focusedSliceCount === totalSliceCount
      ? `共 ${totalSliceCount} 条切片`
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
    drillView.kind === 'relation_type' || drillView.kind === 'triple_detail'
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

  const activeDrillTriple = useMemo(
    () =>
      drillView.kind === 'triple_detail'
        ? (activeRelTriples.find((t) => t.edge.id === drillView.edgeId) ?? null)
        : null,
    [drillView, activeRelTriples],
  );

  const activeDrillSlice = useMemo(() => {
    if (
      (drillView.kind === 'entity_instance' ||
        drillView.kind === 'triple_detail') &&
      drillView.sliceId
    ) {
      return sliceMap.get(drillView.sliceId) ?? null;
    }
    return null;
  }, [drillView, sliceMap]);

  const breadcrumbItems = useMemo<BreadcrumbNode[]>(() => {
    const items: BreadcrumbNode[] = [
      {
        id: 'lens-root',
        label: activeLensShortTitle,
        onSelect: () => setDrillView({ kind: 'root' }),
      },
    ];

    if (drillView.kind === 'entity_type' && activeDrillEntityType) {
      items.push({
        id: `et-${activeDrillEntityType.id}`,
        label: activeDrillEntityType.name,
      });
    } else if (drillView.kind === 'entity_instance' && activeDrillNode) {
      if (activeDrillEntityType) {
        items.push({
          id: `et-${activeDrillEntityType.id}`,
          label: activeDrillEntityType.name,
          onSelect: () =>
            setDrillView({
              kind: 'entity_type',
              entityTypeId: activeDrillEntityType.id,
            }),
        });
      }
      items.push({
        id: `node-${activeDrillNode.node.id}`,
        label: activeDrillNode.node.name,
        onSelect: drillView.sliceId
          ? () =>
              setDrillView({
                kind: 'entity_instance',
                entityTypeId: drillView.entityTypeId,
                nodeId: drillView.nodeId,
              })
          : undefined,
      });
      if (activeDrillSlice) {
        items.push({
          id: `sl-${activeDrillSlice.id}`,
          label: activeDrillSlice.headline,
        });
      }
    } else if (drillView.kind === 'relation_type' && activeDrillRelationType) {
      items.push({
        id: `rt-${activeDrillRelationType.id}`,
        label: activeDrillRelationType.label,
      });
    } else if (drillView.kind === 'triple_detail' && activeDrillTriple) {
      if (activeDrillRelationType) {
        items.push({
          id: `rt-${activeDrillRelationType.id}`,
          label: activeDrillRelationType.label,
          onSelect: () =>
            setDrillView({
              kind: 'relation_type',
              relationTypeId: activeDrillRelationType.id,
            }),
        });
      }
      const { edge } = activeDrillTriple;
      items.push({
        id: `edge-${edge.id}`,
        label: `${edge.fromName} → ${edge.relationLabel} → ${edge.toName}`,
        onSelect: drillView.sliceId
          ? () =>
              setDrillView({
                kind: 'triple_detail',
                relationTypeId: drillView.relationTypeId,
                edgeId: drillView.edgeId,
              })
          : undefined,
      });
      if (activeDrillSlice) {
        items.push({
          id: `sl-${activeDrillSlice.id}`,
          label: activeDrillSlice.headline,
        });
      }
    }

    return items;
  }, [
    activeLensShortTitle,
    drillView,
    activeDrillEntityType,
    activeDrillNode,
    activeDrillRelationType,
    activeDrillTriple,
    activeDrillSlice,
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
        return `ni-${drillView.nodeId}-${drillView.sliceId ?? 'main'}`;
      case 'triple_detail':
        return `td-${drillView.edgeId}-${drillView.sliceId ?? 'main'}`;
    }
  }, [drillView, effectiveLensKey]);

  // Cold-Start Induction State
  if (coldStart || entityTypes.length === 0) {
    return (
      <div className="flex-1 lg:h-full min-h-0 flex flex-col gap-4 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex flex-wrap items-baseline gap-3">
            <h1 className="text-[24px] md:text-[28px] font-semibold tracking-[-0.03em] leading-none text-[#1C1B18]">
              {isEn ? 'Ontology' : '本体框架'}
            </h1>
            <span className="text-[13px] text-[#6B665E] tabular-nums">
              {scopeBadgeText}
            </span>
          </div>

          <div
            className="inline-flex flex-wrap items-center gap-0.5 p-1 rounded-full lg-track"
            role="group"
            aria-label={isEn ? 'Ontology analytical lenses' : '研究本体透镜'}
          >
            {resolvedLenses.length === 0 ? (
              <span className="min-h-[30px] px-3.5 rounded-full text-[12px] font-medium inline-flex items-center text-[#6B665E]">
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
                  className="min-h-[30px] px-3.5 rounded-full text-[12.5px] inline-flex items-center transition-all cursor-pointer text-[#6B665E] hover:text-[#1C1B18] font-medium"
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
            className="fn-paper-card rounded-[16px] p-8 max-w-lg w-full text-center space-y-4"
          >
            <div className="flex justify-center">
              <span
                data-testid="cold-start-slice-count"
                className="inline-flex items-center gap-2 px-3 py-1 rounded-full lg-track text-[12px] font-medium text-[#1C1B18] tabular-nums"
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
              <h2 className="text-[16.5px] font-semibold text-[#1C1B18]">
                {isEn
                  ? 'Stage 02 · Cold-Start Lens Induction'
                  : '阶段 02 · 研究透镜冷启动归纳'}
              </h2>
              <p className="text-[12.5px] text-[#6B665E] leading-relaxed">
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
                    className="rounded-2xl border border-[#F59E0B]/35 bg-[#F59E0B]/8 px-4 py-2.5 text-[12px] text-[#3D4654] leading-relaxed"
                  >
                    {isEn
                      ? 'Curate first, structure second: head to 01 Data Curation to add sources or focus at least 1 slice before inducing lenses.'
                      : '先整理后建构：请先前往 01 线索整理导入素材或勾选至少 1 条聚焦切片，随后即可一键归纳研究透镜。'}
                  </div>

                  <button
                    type="button"
                    data-testid="goto-curate-btn"
                    onClick={() => onGotoCurate?.()}
                    className="lg-btn min-h-[34px] px-4 rounded-full text-[12.5px] font-semibold text-[#2C5877] inline-flex items-center gap-1.5 cursor-pointer"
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
                <div className="pt-2 border-t border-[#ECE7DC] w-full flex flex-wrap items-center justify-center gap-2">
                  <span className="text-[11.5px] text-[#6B665E]">
                    {isEn ? 'Or apply an existing lens:' : '或直接应用已有透镜：'}
                  </span>
                  {resolvedLenses.map((lens) => (
                    <button
                      key={lens.key}
                      type="button"
                      onClick={() => onApplyLens(lens.key)}
                      className="lg-btn min-h-[30px] px-3 rounded-full text-[#2C5877] text-[12px] font-semibold cursor-pointer"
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

  const renderSliceDetailCard = (sl: DataSlice, onBack: () => void) => {
    const src = sourceMap.get(sl.sourceId);
    const modality: SourceModality = src?.modality ?? 'document';
    const sourceName = src
      ? formatShortSourceNameForLocale(src.id, locale, src.title)
      : sl.sourceId;

    return (
      <div className="px-2 py-2 space-y-4">
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-[#ECE7DC]">
          <button
            type="button"
            onClick={onBack}
            className="h-[28px] px-2.5 rounded-[8px] bg-[#F3F1EC] hover:bg-[#E6E2D9] text-[12px] font-medium text-[#1C1B18] inline-flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <ArrowLeft className="w-3.5 h-3.5 text-[#6B665E]" aria-hidden="true" />
            <span>{isEn ? 'Back' : '返回上一级'}</span>
          </button>
          {onInspectSlice && (
            <button
              type="button"
              onClick={() => onInspectSlice(sl.id)}
              className="h-[28px] px-2.5 rounded-[8px] bg-[#EBF1F5] hover:bg-[#DCE7EF] text-[#2C5877] font-mono text-[11.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <span>{isEn ? `Open ${sl.id} in 01` : `查看原文 ${sl.id}`}</span>
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-[12px] text-[#6B665E]">
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: MODALITY_DOT_COLOR[modality] }}
              aria-hidden="true"
            />
            <span className="font-medium text-[#1C1B18]">{sourceName}</span>
            <span aria-hidden="true">·</span>
            <span>{getModalityLabel(modality, locale)}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono">{sl.locator}</span>
          </div>
          <h3 className="text-[17px] font-semibold text-[#1C1B18] leading-snug">
            {sl.headline}
          </h3>
        </div>

        {sl.rawQuote && (
          <p className="text-[15px] text-[#1C1B18] leading-[1.68] max-w-[66ch]">
            “{sl.rawQuote}”
          </p>
        )}

        {sl.boundary && (
          <p className="text-[13px] text-[#6B665E] leading-relaxed max-w-[66ch]">
            {sl.boundary}
          </p>
        )}
      </div>
    );
  };

  return (
    <div
      data-testid="ontology-stage-shell"
      className="flex-1 lg:h-full min-h-0 flex flex-col lg:grid lg:grid-cols-[296px_minmax(0,1fr)] lg:items-stretch gap-4 lg:gap-5"
    >
      {/* Left Full-Height Sidebar: Lenses + Fixed Header + Cross-Literature Entity Index */}
      <aside
        aria-label={isEn ? 'Ontology lenses and entities' : '本体透镜与跨篇实体导航'}
        data-testid="ontology-left-rail"
        className="lg:h-full min-h-0 fn-paper-card rounded-[16px] bg-[#FBFAF7] border border-[#E5DFD3] flex flex-col overflow-hidden shrink-0"
      >
        <div
          data-testid="ontology-left-rail-header"
          className="px-3.5 py-3 border-b border-[#ECE7DC] space-y-2.5 shrink-0 bg-[#FBFAF7]"
        >
          <div className="flex items-baseline justify-between gap-2">
            <h1 className="text-[16px] font-semibold tracking-[-0.02em] text-[#1C1B18]">
              {isEn ? 'Ontology' : '本体框架'}
            </h1>
            <span className="font-mono text-[11.5px] text-[#6B665E] tabular-nums">
              {scopeBadgeText}
            </span>
          </div>

          <div
            className="flex flex-wrap items-center gap-1"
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
                  className={`h-[27px] px-2.5 rounded-[7px] text-[12px] inline-flex items-center transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-[#2C5877] text-white font-semibold'
                      : 'bg-[#F3F1EC] text-[#6B665E] hover:text-[#1C1B18] font-medium'
                  }`}
                >
                  {lens.shortLabel}
                </button>
              );
            })}

            {showCustomBadge && (
              <span className="h-[27px] px-2.5 rounded-[7px] bg-[#EBF1F5] text-[12px] font-semibold inline-flex items-center text-[#2C5877]">
                {isEn ? 'Custom' : '自定义'}
              </span>
            )}
          </div>

          <p className="text-[12px] text-[#6B665E] leading-snug line-clamp-2">
            {activeLensMeta
              ? activeLensMeta.tagline
              : isEn
                ? 'Custom ontology lens co-evolved with Sidekick.'
                : '由 Sidekick 实时协助演化的自定义本体透镜。'}
          </p>

          {/* Search + Collapse Single-Source Peripheral Entities Toggle */}
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1 min-w-0">
              <Search
                className="w-3.5 h-3.5 text-[#6B665E] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="search"
                value={entitySearch}
                onChange={(e) => setEntitySearch(e.target.value)}
                data-testid="ontology-entity-search"
                placeholder={isEn ? 'Filter entities…' : '检索实体或别名…'}
                aria-label={isEn ? 'Search entities' : '搜索实体'}
                className="w-full h-[29px] pl-8 pr-6 rounded-[8px] border border-transparent bg-[#F3F1EC] text-[12px] text-[#1C1B18] placeholder:text-[#6B665E] focus:border-[#2C5877] focus:bg-[#FBFAF7] focus:outline-none transition-colors"
              />
              {entitySearch && (
                <button
                  type="button"
                  onClick={() => setEntitySearch('')}
                  aria-label={isEn ? 'Clear entity search' : '清空实体搜索'}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[#6B665E] hover:text-[#1C1B18] cursor-pointer"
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
              className={`h-[29px] px-2 rounded-[8px] text-[11.5px] font-medium inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                hideSingleSourceEdge
                  ? 'bg-[#2C5877] text-white'
                  : 'bg-[#F3F1EC] text-[#6B665E] hover:text-[#1C1B18]'
              }`}
            >
              <EyeOff className="w-3 h-3" aria-hidden="true" />
              <span>{isEn ? 'Hubs ≥2' : '仅跨篇'}</span>
            </button>
          </div>
        </div>

        {/* Independently Scrollable Entity Selector List */}
        <div className="flex-1 min-h-0 overflow-y-auto fn-scroll p-2 space-y-0.5">
          {displayedEntityRows.length === 0 ? (
            <div className="p-5 text-center space-y-2 text-[12.5px] text-[#6B665E]">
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
                ? (ENTITY_COLOR_STYLES[nodeType.color] ??
                    ENTITY_COLOR_STYLES.teal).dot
                : ENTITY_COLOR_STYLES.teal.dot;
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
                  className={`w-full px-2.5 py-2 rounded-[10px] flex items-center justify-between gap-2 text-left transition-colors cursor-pointer group ${
                    isSelected
                      ? 'bg-[#EBF1F5] text-[#1C1B18]'
                      : 'bg-transparent hover:bg-[#F3F1EC] text-[#1C1B18]'
                  }`}
                >
                  <div className="min-w-0 flex items-center gap-2 flex-1">
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`}
                      aria-hidden="true"
                    />
                    <span className="text-[13px] font-medium truncate group-hover:text-[#2C5877] transition-colors">
                      {node.name}
                    </span>
                  </div>

                  <span
                    data-testid={`entity-coverage-badge-${node.id}`}
                    className={`font-mono text-[11px] tabular-nums shrink-0 px-1.5 py-0.5 rounded-[5px] ${
                      isHub
                        ? 'bg-[#EBF1F5] text-[#2C5877] font-semibold'
                        : 'text-[#6B665E]'
                    }`}
                  >
                    {isEn
                      ? `${crossSourceCount}p`
                      : `${crossSourceCount} 篇`}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {/* Fixed Footer */}
        <div
          data-testid="ontology-left-rail-footer"
          className="px-3.5 py-2.5 border-t border-[#ECE7DC] text-[11.5px] font-mono text-[#6B665E] flex items-center justify-between shrink-0 bg-[#FBFAF7]"
        >
          <span className="tabular-nums">
            {isEn
              ? `${displayedEntityRows.length} entities`
              : `${displayedEntityRows.length} 个实体`}
          </span>
          <span className="tabular-nums">
            {isEn ? `${hubConceptCount} hubs` : `${hubConceptCount} 跨篇枢纽`}
          </span>
        </div>
      </aside>

      {/* Right Main Panel: Video 1 Breadcrumb Drill-Down Card (Lens > Type > Triple/Entity > Evidence Slice) */}
      <section
        aria-label={
          isEn ? 'Ontology drill-down explorer' : '本体框架下钻探索卡片'
        }
        data-testid="ontology-drill-card"
        className="flex-1 lg:h-full min-h-0 fn-paper-card rounded-[16px] bg-[#FBFAF7] border border-[#E5DFD3] flex flex-col overflow-hidden"
      >
        {/* Fixed Top Bar */}
        <BreadcrumbDrillBar
          stageStep="02"
          testId="ontology-breadcrumb-bar"
          items={breadcrumbItems}
          rightSlot={
            drillView.kind !== 'root' ? (
              <button
                type="button"
                onClick={() => setDrillView({ kind: 'root' })}
                className="text-[12px] font-medium text-[#2C5877] hover:underline cursor-pointer"
              >
                {isEn ? 'All types' : '返回总览'}
              </button>
            ) : null
          }
        />

        {/* Scrollable Flat Drill-Down Body */}
        <div className="flex-1 min-h-0 overflow-y-auto fn-scroll px-3.5 py-3">
          <div key={drillViewKey} className="fn-drill-stage space-y-5">
            {drillView.kind === 'root' && (
              <>
                {/* Group 1: Entities */}
                <div className="space-y-1">
                  <div className="px-3 pb-1 flex items-center justify-between text-[12px] font-semibold text-[#6B665E]">
                    <span>{isEn ? 'Entities' : '实体类型'}</span>
                    <span className="font-mono tabular-nums">
                      {entityTypes.length}
                    </span>
                  </div>
                  <div className="space-y-0.5">
                    {entityTypes.map((et) => {
                      const style =
                        ENTITY_COLOR_STYLES[et.color] ??
                        ENTITY_COLOR_STYLES.teal;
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
                          className="w-full min-h-[48px] px-3 py-2 rounded-[11px] bg-transparent hover:bg-[#F3F1EC] flex items-center justify-between gap-3 text-left transition-colors cursor-pointer group"
                        >
                          <div className="min-w-0 flex items-center gap-3 flex-1">
                            <span className="w-7 h-7 rounded-[8px] bg-[#F3F1EC] border border-[#E5DFD3] flex items-center justify-center shrink-0">
                              <span
                                className={`w-2.5 h-2.5 rounded-full ${style.dot}`}
                                aria-hidden="true"
                              />
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className="text-[14px] font-medium text-[#1C1B18] group-hover:text-[#2C5877] transition-colors truncate">
                                {et.name}
                              </p>
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="font-mono text-[12px] text-[#6B665E] tabular-nums">
                              {matched.length}
                            </span>
                            <ChevronRight
                              className="w-4 h-4 text-[#6B665E]/55 group-hover:text-[#1C1B18] transition-colors"
                              aria-hidden="true"
                            />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Group 2: Relations */}
                <div className="space-y-1">
                  <div className="px-3 pb-1 flex items-center justify-between text-[12px] font-semibold text-[#6B665E]">
                    <span>{isEn ? 'Relations' : '关系类型'}</span>
                    <span className="font-mono tabular-nums">
                      {relationTypes.length}
                    </span>
                  </div>
                  <div className="space-y-0.5">
                    {relationTypes.map((rt) => {
                      const fromEt = entityMap.get(rt.fromTypeId);
                      const toEt = entityMap.get(rt.toTypeId);
                      const matchedEdges = edgesByType.get(rt.id) ?? [];
                      return (
                        <button
                          key={rt.id}
                          type="button"
                          data-testid={`ontology-relation-type-${rt.id}`}
                          onClick={() =>
                            setDrillView({
                              kind: 'relation_type',
                              relationTypeId: rt.id,
                            })
                          }
                          className="w-full min-h-[48px] px-3 py-2 rounded-[11px] bg-transparent hover:bg-[#F3F1EC] flex items-center justify-between gap-3 text-left transition-colors cursor-pointer group"
                        >
                          <div className="min-w-0 flex items-center gap-3 flex-1">
                            <span className="w-7 h-7 rounded-[8px] bg-[#EBF1F5] border border-[#C5D5E0] flex items-center justify-center text-[#2C5877] shrink-0">
                              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                            </span>
                            <span className="text-[14px] font-medium text-[#1C1B18] group-hover:text-[#2C5877] transition-colors truncate">
                              {fromEt?.name ?? (isEn ? 'Entity' : '实体')} →{' '}
                              <span className="font-semibold text-[#2C5877]">
                                {rt.label}
                              </span>{' '}
                              → {toEt?.name ?? (isEn ? 'Entity' : '实体')}
                            </span>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="font-mono text-[12px] text-[#6B665E] tabular-nums">
                              {matchedEdges.length}
                            </span>
                            <ChevronRight
                              className="w-4 h-4 text-[#6B665E]/55 group-hover:text-[#1C1B18] transition-colors"
                              aria-hidden="true"
                            />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            {/* Level 1a: Entities inside a selected Entity Type */}
            {drillView.kind === 'entity_type' && activeDrillEntityType && (
              <div className="space-y-3">
                <p className="px-3 text-[13px] text-[#6B665E] leading-relaxed">
                  {activeDrillEntityType.description}
                </p>
                <div className="space-y-0.5">
                  {(nodesByType.get(activeDrillEntityType.id) ?? []).map((node) => {
                    const rowMeta = rankedEntityByNodeId.get(node.id);
                    const count = rowMeta?.crossSourceCount ?? node.sourceIds.length;
                    return (
                      <button
                        key={node.id}
                        type="button"
                        onClick={() =>
                          setDrillView({
                            kind: 'entity_instance',
                            entityTypeId: node.entityTypeId,
                            nodeId: node.id,
                          })
                        }
                        className="w-full min-h-[48px] px-3 py-2 rounded-[11px] bg-transparent hover:bg-[#F3F1EC] flex items-center justify-between gap-3 text-left transition-colors cursor-pointer group"
                      >
                        <div className="min-w-0 flex items-center gap-3 flex-1">
                          <span className="w-7 h-7 rounded-[8px] bg-[#F3F1EC] border border-[#E5DFD3] flex items-center justify-center shrink-0">
                            <span
                              className={`w-2.5 h-2.5 rounded-full ${
                                (
                                  ENTITY_COLOR_STYLES[activeDrillEntityType.color] ??
                                  ENTITY_COLOR_STYLES.teal
                                ).dot
                              }`}
                              aria-hidden="true"
                            />
                          </span>
                          <span className="text-[14px] font-medium text-[#1C1B18] group-hover:text-[#2C5877] truncate">
                            {node.name}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="font-mono text-[12px] text-[#6B665E] tabular-nums">
                            {isEn ? `${count} papers` : `${count} 篇文献`}
                          </span>
                          <ChevronRight
                            className="w-4 h-4 text-[#6B665E]/55 group-hover:text-[#1C1B18]"
                            aria-hidden="true"
                          />
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Level 1b: Cross-Literature Triples inside a selected Relation Type */}
            {drillView.kind === 'relation_type' && activeDrillRelationType && (
              <div className="space-y-3">
                <p className="px-3 text-[13px] text-[#6B665E] leading-relaxed">
                  {activeDrillRelationType.description}
                </p>
                {activeRelTriples.length === 0 ? (
                  <p className="px-3 py-6 text-[13px] text-[#6B665E]">
                    {isEn
                      ? 'No triples of this relation type found in the active slice scope.'
                      : '当前切片筛选范围内未发现此关系类型的三元组实例。'}
                  </p>
                ) : (
                  <div
                    data-testid={`relation-triples-list-${activeDrillRelationType.id}`}
                    className="space-y-0.5"
                  >
                    {activeRelTriples.map(({ edge }) => (
                      <button
                        key={edge.id}
                        type="button"
                        data-testid={`ontology-triple-row-${edge.id}`}
                        onClick={() =>
                          setDrillView({
                            kind: 'triple_detail',
                            relationTypeId: activeDrillRelationType.id,
                            edgeId: edge.id,
                          })
                        }
                        className="w-full min-h-[48px] px-3 py-2 rounded-[11px] bg-transparent hover:bg-[#F3F1EC] flex items-center justify-between gap-3 text-left transition-colors cursor-pointer group"
                      >
                        <div className="min-w-0 flex items-center gap-2.5 flex-1 text-[14px]">
                          <span className="font-medium text-[#1C1B18] group-hover:text-[#2C5877] truncate">
                            {edge.fromName} →{' '}
                            <span className="text-[#2C5877] font-semibold">
                              {edge.relationLabel}
                            </span>{' '}
                            → {edge.toName}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className="font-mono text-[12px] text-[#6B665E] tabular-nums">
                            {isEn
                              ? `${edge.sourceIds.length}p · ${edge.sliceIds.length}s`
                              : `${edge.sourceIds.length} 篇 · ${edge.sliceIds.length} 切片`}
                          </span>
                          <ChevronRight
                            className="w-4 h-4 text-[#6B665E]/55 group-hover:text-[#1C1B18]"
                            aria-hidden="true"
                          />
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Level 2a / Level 3: Entity Instance & Supporting Evidence Slices */}
            {drillView.kind === 'entity_instance' &&
              activeDrillNode &&
              (activeDrillSlice ? (
                renderSliceDetailCard(activeDrillSlice, () =>
                  setDrillView({
                    kind: 'entity_instance',
                    entityTypeId: drillView.entityTypeId,
                    nodeId: drillView.nodeId,
                  }),
                )
              ) : (
                <div className="space-y-4 px-2">
                  <div className="space-y-1.5">
                    <h2 className="text-[18px] font-semibold text-[#1C1B18]">
                      {activeDrillNode.node.name}
                    </h2>
                    {activeDrillNode.aliases.length > 0 && (
                      <p className="text-[12.5px] text-[#6B665E]">
                        {isEn
                          ? `Aliases: ${activeDrillNode.aliases.join(', ')}`
                          : `别名：${activeDrillNode.aliases.join('、')}`}
                      </p>
                    )}
                    {activeDrillNode.description && (
                      <p className="text-[13.5px] text-[#3D4654] leading-relaxed max-w-[66ch]">
                        {activeDrillNode.description}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1 pt-2 border-t border-[#ECE7DC]">
                    <p className="px-2 text-[12px] font-semibold text-[#6B665E]">
                      {isEn ? 'Supporting Evidence Slices' : '支撑原始证据切片'}
                    </p>
                    <div className="space-y-0.5">
                      {activeDrillNode.node.sliceIds
                        .map((sid) => sliceMap.get(sid))
                        .filter((sl): sl is DataSlice => Boolean(sl))
                        .map((sl) => {
                          const src = sourceMap.get(sl.sourceId);
                          const mod: SourceModality = src?.modality ?? 'document';
                          return (
                            <button
                              key={sl.id}
                              type="button"
                              onClick={() =>
                                setDrillView({
                                  kind: 'entity_instance',
                                  entityTypeId: drillView.entityTypeId,
                                  nodeId: drillView.nodeId,
                                  sliceId: sl.id,
                                })
                              }
                              className="w-full min-h-[46px] px-2.5 py-2 rounded-[10px] bg-transparent hover:bg-[#F3F1EC] flex items-center justify-between gap-3 text-left transition-colors cursor-pointer group"
                            >
                              <div className="min-w-0 flex items-center gap-2.5 flex-1">
                                <span
                                  className="w-2 h-2 rounded-full shrink-0"
                                  style={{ backgroundColor: MODALITY_DOT_COLOR[mod] }}
                                  aria-hidden="true"
                                />
                                <span className="text-[13.5px] font-medium text-[#1C1B18] group-hover:text-[#2C5877] truncate">
                                  {sl.headline}
                                </span>
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                <span className="font-mono text-[11.5px] text-[#6B665E] tabular-nums">
                                  {sl.pageNo ? `p.${sl.pageNo}` : sl.locator}
                                </span>
                                <ChevronRight
                                  className="w-4 h-4 text-[#6B665E]/55 group-hover:text-[#1C1B18]"
                                  aria-hidden="true"
                                />
                              </div>
                            </button>
                          );
                        })}
                    </div>
                  </div>
                </div>
              ))}

            {/* Level 2b / Level 3: Triple Detail & Supporting Evidence Slices */}
            {drillView.kind === 'triple_detail' &&
              activeDrillTriple &&
              (activeDrillSlice ? (
                renderSliceDetailCard(activeDrillSlice, () =>
                  setDrillView({
                    kind: 'triple_detail',
                    relationTypeId: drillView.relationTypeId,
                    edgeId: drillView.edgeId,
                  }),
                )
              ) : (
                <div className="space-y-4 px-2">
                  <div className="space-y-1.5">
                    <h2 className="text-[18px] font-semibold text-[#1C1B18]">
                      {activeDrillTriple.edge.fromName} →{' '}
                      <span className="text-[#2C5877]">
                        {activeDrillTriple.edge.relationLabel}
                      </span>{' '}
                      → {activeDrillTriple.edge.toName}
                    </h2>
                    {activeDrillTriple.edge.evidenceNote && (
                      <p className="text-[13.5px] text-[#3D4654] leading-relaxed max-w-[66ch]">
                        {activeDrillTriple.edge.evidenceNote}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1 pt-2 border-t border-[#ECE7DC]">
                    <p className="px-2 text-[12px] font-semibold text-[#6B665E]">
                      {isEn ? 'Supporting Evidence Slices' : '支撑原始证据切片'}
                    </p>
                    <div className="space-y-0.5">
                      {activeDrillTriple.supportingSlices.map((sl) => {
                        const src = sourceMap.get(sl.sourceId);
                        const mod: SourceModality = src?.modality ?? 'document';
                        return (
                          <button
                            key={sl.id}
                            type="button"
                            onClick={() =>
                              setDrillView({
                                kind: 'triple_detail',
                                relationTypeId: drillView.relationTypeId,
                                edgeId: drillView.edgeId,
                                sliceId: sl.id,
                              })
                            }
                            className="w-full min-h-[46px] px-2.5 py-2 rounded-[10px] bg-transparent hover:bg-[#F3F1EC] flex items-center justify-between gap-3 text-left transition-colors cursor-pointer group"
                          >
                            <div className="min-w-0 flex items-center gap-2.5 flex-1">
                              <span
                                className="w-2 h-2 rounded-full shrink-0"
                                style={{ backgroundColor: MODALITY_DOT_COLOR[mod] }}
                                aria-hidden="true"
                              />
                              <span className="text-[13.5px] font-medium text-[#1C1B18] group-hover:text-[#2C5877] truncate">
                                {sl.headline}
                              </span>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <span className="font-mono text-[11.5px] text-[#6B665E] tabular-nums">
                                {sl.pageNo ? `p.${sl.pageNo}` : sl.locator}
                              </span>
                              <ChevronRight
                                className="w-4 h-4 text-[#6B665E]/55 group-hover:text-[#1C1B18]"
                                aria-hidden="true"
                              />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              ))}
          </div>
        </div>

        {/* Fixed Bottom Footnote Bar */}
        <div
          data-testid="ontology-card-footer"
          className="px-4 py-2.5 border-t border-[#ECE7DC] bg-[#FBFAF7] flex flex-wrap items-center justify-between gap-2 text-[12px] text-[#6B665E] shrink-0"
        >
          <span className="font-mono tabular-nums">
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
                    ? `${activeRelTriples.length} triples in ${activeDrillRelationType.label}`
                    : `${activeDrillRelationType.label} 含 ${activeRelTriples.length} 条三元组`
                  : isEn
                    ? `Active lens: ${activeLensShortTitle}`
                    : `当前透镜：${activeLensShortTitle}`}
          </span>
          <span className="font-mono tabular-nums">
            {isEn
              ? `${previewGraph.nodes.length} nodes · ${previewGraph.edges.length} triples`
              : `${previewGraph.nodes.length} 实体 · ${previewGraph.edges.length} 条三元组`}
          </span>
        </div>
      </section>
    </div>
  );
}
