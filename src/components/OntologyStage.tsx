import { useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, ChevronLeft, ChevronRight, EyeOff, Loader2, Sparkles } from 'lucide-react';
import {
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
import { computeCrossSourceRankedEntities, filterGovernanceEntities, getTriplesForRelationType } from '../domain/ontologyHelpers';
import { CASE_04_EN_LENSES, CASE_04_EN_THEMES } from '../domain/case04En';
import { formatShortSourceNameForLocale, formatSourceSpanCount, getModalityLabel, getPresetLensShortLabel, useLocale } from '../domain/i18n';
import type { CanonicalGraphNode, DerivedGraphEdge, DerivedKnowledgeGraph } from '../domain/workspace';
import { useTheme } from '../domain/theme';
import { BreadcrumbDrillBar, type BreadcrumbNode } from './BreadcrumbDrillBar';
import { BTN_ACCENT_CHIP, BTN_SUBTLE_CHIP, RailSearchInput, SliceJumpChip, StageFooterBar, formatSlicePageLabel, resolveEntityPalette, resolveModalityHex } from './stageSharedUi';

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
const getPresetShortLabel = (id: string) => Object.prototype.hasOwnProperty.call(SHORT_LENS_LABEL, id) ? SHORT_LENS_LABEL[id] : undefined;

const DRILL_ROW_BASE_CLS = 'w-full min-h-[48px] px-4 py-2.5 border-b border-[var(--border-subtle)] rounded-none flex items-center justify-between gap-3.5 text-left group';
const SECTION_HDR_CLS = 'px-4 pb-1.5 flex items-center justify-between text-[12px] font-semibold tracking-[0.02em] text-[var(--ink-secondary)] border-b border-[var(--border-subtle)]';
const TOOLBAR_BTN_CLS = 'h-[34px] px-3 rounded-[6px] border text-[12.5px] inline-flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap shrink-0';
const LENS_PILL_CLS =
  'h-[28px] px-2.5 rounded-[6px] border text-[12px] inline-flex items-center';
const DETAIL_WRAP_CLS = 'max-w-[780px] mx-auto px-2 md:px-4 py-2';
const SEC_META_CLS = 'text-[12px] font-semibold tracking-[0.02em] text-[var(--ink-secondary)]';
const TENSION_BADGE_CLS = 'px-2 py-0.5 rounded-[4px] border border-[var(--border)] border-l-2 border-l-[var(--tension)] bg-transparent text-[var(--tension-text)] text-[11.5px] font-semibold';
const CURATE_NOTE_CLS = 'rounded-[6px] border border-[var(--border)] border-l-2 border-l-[var(--tension)] bg-[var(--rail-bg)] px-4 py-2.5 text-[12.5px] text-[var(--ink)] leading-relaxed text-left';
const SINGLE_TOGGLE_BASE = 'h-[32px] px-2.5 rounded-[6px] border text-[11.5px] inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors';
const RAIL_SHELL_CLS =
  'w-full lg:w-[244px] xl:w-[264px] lg:h-full lg:min-h-0 rounded-none bg-[var(--rail-bg)]'
  + ' border-b lg:border-b-0 lg:border-r border-[var(--border)] shadow-none flex flex-col overflow-hidden shrink-0';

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
  | { kind: 'entity_instance'; entityTypeId: string; nodeId: string };

const matchesLens = (l: NormalizedLensOption, c: string | null | undefined) => Boolean(c && (l.key === c || l.id === c || (l.slug !== undefined && l.slug === c)));

export function OntologyStage({
  coldStart, activeLens, activeLensId, lenses, isCase04Seed,
  activeSliceTheme, activeThemeSlug, projectThemes,
  focusedSliceCount, totalSliceCount, sources, slices,
  entityTypes, relationTypes, previewGraph,
  mentions = [], relations = [], canonicalNodes = [],
  onInspectSlice, onApplyLens, onInduceLenses, onGotoCurate, onGotoGraph, isInducing = false,
}: OntologyStageProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const isDark = useTheme().resolvedTheme === 'dark';
  const entityPalette = resolveEntityPalette(isDark);
  const modalityDotColor = resolveModalityHex(isDark);

  const [drillView, setDrillView] = useState<OntologyDrillView>({ kind: 'root' });
  const [entitySearch, setEntitySearch] = useState('');
  const [hideSingleSourceEdge, setHideSingleSourceEdge] = useState(false);

  const entityMap = useMemo(() => new Map(entityTypes.map((e) => [e.id, e])), [entityTypes]);
  const relationMap = useMemo(() => new Map(relationTypes.map((r) => [r.id, r])), [relationTypes]);
  const sourceMap = useMemo(() => new Map(sources.map((s) => [s.id, s])), [sources]);
  const sliceMap = useMemo(() => new Map(slices.map((sl) => [sl.id, sl])), [slices]);

  const resolvedLenses = useMemo<NormalizedLensOption[]>(() => {
    if (lenses && lenses.length > 0) {
      return lenses.map((l) => {
        const key = l.slug || l.id;
        const shortLabel = l.shortLabel
          || getPresetLensShortLabel(key, locale)
          || getPresetLensShortLabel(l.id, locale)
          || getPresetShortLabel(key)
          || getPresetShortLabel(l.id)
          || l.name;
        return { key, id: l.id, slug: l.slug, name: l.name, shortLabel, tagline: l.tagline || l.description };
      });
    }
    if (isCase04Seed === false && Array.isArray(lenses) && lenses.length === 0) return [];
    return (Object.keys(ONTOLOGY_LENSES) as Array<keyof typeof ONTOLOGY_LENSES>).map((k) => {
      if (isEn) return { key: k, id: k, slug: k, ...CASE_04_EN_LENSES[k] };
      const base = ONTOLOGY_LENSES[k];
      return { key: k, id: k, slug: k, name: base.name, shortLabel: SHORT_LENS_LABEL[k] ?? base.shortLabel, tagline: base.tagline };
    });
  }, [lenses, isCase04Seed, isEn, locale]);

  const effectiveLensKey = typeof activeLensId === 'string' && activeLensId.length > 0 ? activeLensId : activeLens;
  const matchedDynamicLens = !coldStart
    ? (resolvedLenses.find((l) => matchesLens(l, effectiveLensKey) || (activeLens !== 'custom' && matchesLens(l, activeLens))) ?? null)
    : null;
  const activeLensMeta = matchedDynamicLens ?? (
    !coldStart && effectiveLensKey !== 'custom' && Object.prototype.hasOwnProperty.call(ONTOLOGY_LENSES, effectiveLensKey)
      ? (isEn ? CASE_04_EN_LENSES : ONTOLOGY_LENSES)[effectiveLensKey as Exclude<OntologyLensId, 'custom'>]
      : null
  );
  const showCustomBadge = !coldStart && activeLens === 'custom' && matchedDynamicLens === null;

  const effectiveThemeSlug = activeThemeSlug !== undefined
    ? (activeThemeSlug === 'all' && activeSliceTheme !== 'all' ? activeSliceTheme : activeThemeSlug)
    : activeSliceTheme;
  const activeThemeLabel = useMemo(() => {
    if (!effectiveThemeSlug || effectiveThemeSlug === 'all') return null;
    const match = (t: { slug?: string; id: string }) => t.slug === effectiveThemeSlug || t.id === effectiveThemeSlug;
    return projectThemes?.find(match)?.label
      ?? (isEn ? CASE_04_EN_THEMES.find(match)?.label : undefined)
      ?? SLICE_FOCUS_THEMES.find((t) => t.id === effectiveThemeSlug)?.label
      ?? null;
  }, [effectiveThemeSlug, projectThemes, isEn]);

  const rankedEntities = useMemo(() => computeCrossSourceRankedEntities( previewGraph.nodes, mentions, relations.length > 0 ? relations : previewGraph.edges, canonicalNodes),
    [previewGraph.nodes, previewGraph.edges, mentions, relations, canonicalNodes],
  );
  const rankedById = useMemo(() => new Map(rankedEntities.map((r) => [r.node.id, r])), [rankedEntities]);
  const nodesByType = useMemo(() => {
    const map = new Map<string, CanonicalGraphNode[]>();
    for (const r of rankedEntities) {
      const list = map.get(r.node.entityTypeId) ?? [];
      list.push(r.node);
      map.set(r.node.entityTypeId, list);
    }
    return map;
  }, [rankedEntities]);
  const edgesByType = useMemo(() => {
    const map = new Map<string, DerivedGraphEdge[]>();
    for (const e of previewGraph.edges) {
      const list = map.get(e.relationTypeId) ?? [];
      list.push(e);
      map.set(e.relationTypeId, list);
    }
    return map;
  }, [previewGraph.edges]);

  const allCrossSource = useMemo(() => rankedEntities.length > 0 && rankedEntities.every((r) => r.crossSourceCount >= 2), [rankedEntities]);
  const effectiveHideSingle = allCrossSource ? false : hideSingleSourceEdge;
  const { visible: displayedEntityRows, hiddenSingleSourceCount } = useMemo(
    () => filterGovernanceEntities(rankedEntities, {
      entityTypeId: drillView.kind === 'entity_type' ? drillView.entityTypeId : null, searchQuery: entitySearch, hideSingleSourceEdge: effectiveHideSingle,
    }),
    [rankedEntities, drillView, entitySearch, effectiveHideSingle],
  );
  const hubConceptCount = useMemo(() => rankedEntities.filter((r) => r.crossSourceCount >= 2).length, [rankedEntities]);

  const scopeBadgeText = isEn
    ? focusedSliceCount === totalSliceCount
      ? `${totalSliceCount} excerpt${totalSliceCount === 1 ? '' : 's'}`
      : `${focusedSliceCount} / ${totalSliceCount} excerpts${activeThemeLabel ? ` · ${activeThemeLabel}` : ''}`
    : focusedSliceCount === totalSliceCount
      ? `共 ${totalSliceCount} 条摘录`
      : `已选 ${focusedSliceCount} / ${totalSliceCount} 条${activeThemeLabel ? ` · ${activeThemeLabel}` : ''}`;

  const activeLensShortTitle = matchedDynamicLens?.shortLabel ?? activeLensMeta?.shortLabel ?? (isEn ? 'Ontology Lens' : '研究透镜');
  const activeDrillEntityType = drillView.kind === 'entity_type' || drillView.kind === 'entity_instance'
    ? (entityMap.get(drillView.entityTypeId) ?? null)
    : null;
  const activeDrillRelationType = drillView.kind === 'relation_type' ? (relationMap.get(drillView.relationTypeId) ?? null) : null;
  const activeDrillNode = drillView.kind === 'entity_instance' ? (rankedById.get(drillView.nodeId) ?? null) : null;
  const activeRelTriples = useMemo(
    () => activeDrillRelationType ? getTriplesForRelationType(activeDrillRelationType.id, previewGraph.edges, slices, sources) : [],
    [activeDrillRelationType, previewGraph.edges, slices, sources],
  );
  const activeNodeTriples = useMemo(() => {
    if (!activeDrillNode) return [];
    return previewGraph.edges
      .filter((e) => e.fromNodeId === activeDrillNode.node.id || e.toNodeId === activeDrillNode.node.id)
      .map((edge) => ({
        edge,
        supportingSlices: edge.sliceIds.map((sid) => sliceMap.get(sid)).filter((sl): sl is DataSlice => Boolean(sl)),
      }));
  }, [activeDrillNode, previewGraph.edges, sliceMap]);

  const breadcrumbItems = useMemo<BreadcrumbNode[]>(() => {
    if (drillView.kind === 'root') {
      return [
        { id: 'ontology-root', label: isEn ? 'Ontology' : '本体框架' },
        { id: 'lens-active', label: activeLensShortTitle },
      ];
    }
    const leafLabel = drillView.kind === 'entity_type' && activeDrillEntityType ? activeDrillEntityType.name
      : drillView.kind === 'relation_type' && activeDrillRelationType ? activeDrillRelationType.label
      : drillView.kind === 'entity_instance' && activeDrillNode ? activeDrillNode.node.name : activeLensShortTitle;
    const leafId = drillView.kind === 'entity_type'
      ? `et-${drillView.entityTypeId}`
      : drillView.kind === 'relation_type' ? `rt-${drillView.relationTypeId}` : `node-${drillView.nodeId}`;
    return [
      { id: 'lens-root', label: activeLensShortTitle, onSelect: () => setDrillView({ kind: 'root' }) },
      { id: leafId, label: leafLabel },
    ];
  }, [isEn, activeLensShortTitle, drillView, activeDrillEntityType, activeDrillRelationType, activeDrillNode]);

  const drillViewKey = drillView.kind === 'root'
    ? `root-${effectiveLensKey}`
    : drillView.kind === 'entity_type'
      ? `et-${drillView.entityTypeId}`
      : drillView.kind === 'relation_type' ? `rt-${drillView.relationTypeId}` : `ni-${drillView.nodeId}`;

  const renderJump = (sliceId: string) => (
    <SliceJumpChip key={`jump-${sliceId}`} sliceId={sliceId} isEn={isEn} onInspect={onInspectSlice} testId={`ontology-slice-jump-${sliceId}`} />
  );

  const renderSliceLines = (ownerKey: string, list: DataSlice[]) => (
    <div className="space-y-1.5 pt-1">{list.map((sl) => {
        const src = sourceMap.get(sl.sourceId);
        return (
          <div key={`${ownerKey}-${sl.id}`} className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
            <div className="flex items-center gap-2 min-w-0 flex-1">{renderJump(sl.id)}
              <span className="text-[var(--ink)] font-normal truncate">{sl.headline}</span>
            </div>
            <span className="text-[11.5px] text-[var(--ink-faint)] tabular-nums shrink-0">{src ? formatShortSourceNameForLocale(src, locale) : sl.sourceId} · {formatSlicePageLabel(sl, isEn)}
            </span>
          </div>
        );
      })}
    </div>
  );

  const coldPillCls =
    'min-h-[28px] px-3 rounded-[4px] text-[12.5px] inline-flex items-center transition-colors'
    + ' cursor-pointer bg-transparent text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle-hover)] font-medium';
  const induceBtnCls = focusedSliceCount === 0 || isInducing
    ? 'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-faint)] cursor-not-allowed'
    : `${BTN_ACCENT_CHIP} hover:bg-[var(--accent-border)]/70 cursor-pointer`;

  if (coldStart || entityTypes.length === 0) {
    return (
      <div className="flex-1 lg:h-full min-h-0 flex flex-col gap-4 pb-4 bg-[var(--bg)]">
        <div className="flex flex-wrap items-center justify-between gap-3 shrink-0 pt-1">
          <div className="flex flex-wrap items-baseline gap-3">
            <h1 className="text-[24px] md:text-[26px] font-semibold tracking-[-0.025em] leading-none text-[var(--ink)]">{isEn ? 'Ontology' : '本体框架'}</h1>
            <span className="text-[12.5px] text-[var(--ink-secondary)] tabular-nums">{scopeBadgeText}</span>
          </div>
          <div className="inline-flex flex-wrap items-center gap-1 p-1 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)]" role="group"
            aria-label={isEn ? 'Ontology analytical lenses' : '研究本体透镜'}>
            {resolvedLenses.length === 0 ? (
              <span className="min-h-[28px] px-3 rounded-[4px] text-[12px] font-medium inline-flex items-center text-[var(--ink-secondary)]">{isEn ? 'Pending induction' : '待归纳透镜'}</span>
            ) : resolvedLenses.map((l) => (
              <button key={l.id || l.key} type="button" aria-pressed={false} title={l.tagline} onClick={() => onApplyLens(l.key)} className={coldPillCls}>{l.shortLabel}</button>
            ))}
          </div>
        </div>

        <div className="flex-1 min-h-0 flex items-center justify-center">
          <div data-testid="ontology-cold-start-card" className="rounded-[8px] bg-[var(--surface)] border border-[var(--border)] shadow-none p-8 max-w-lg w-full text-center space-y-4">
            <div className="flex justify-center">
              <span data-testid="cold-start-slice-count"
                className="inline-flex items-center gap-2 px-3 py-1 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)] text-[12px] font-medium text-[var(--ink)] tabular-nums">
                <span aria-hidden="true" className={`w-2 h-2 rounded-full shrink-0 ${focusedSliceCount > 0 ? 'bg-[var(--success)]' : 'bg-[var(--tension)]'}`} />
                <span>{isEn
                    ? focusedSliceCount > 0 ? `${focusedSliceCount} / ${totalSliceCount} focused excerpts ready` : '0 focused excerpts'
                    : focusedSliceCount > 0 ? `已就绪 ${focusedSliceCount} / ${totalSliceCount} 条聚焦摘录` : '当前 0 条聚焦摘录'}</span></span>
            </div>
            <div className="space-y-1.5">
              <h2 className="text-[17px] font-semibold text-[var(--ink)]">{isEn ? 'Stage 02 · Cold-Start Lens Induction' : '阶段 02 · 研究透镜冷启动归纳'}</h2>
              <p className="text-[13.5px] text-[var(--ink-secondary)] leading-relaxed">{isEn
                  ? 'Sidekick induces 3 complementary analytical lenses and a shared entity-relation pool from the excerpts focused in 01 Data Curation.'
                  : 'Sidekick 将基于你在 01 线索整理中聚焦的研究摘录，自动归纳 3 套互补的候选研究透镜与共享实体关系池。'}</p>
            </div>
            <div className="pt-1 flex flex-col items-center gap-3">
              <button type="button" data-testid="induce-lenses-btn" disabled={focusedSliceCount === 0 || isInducing} onClick={() => onInduceLenses?.()}
                className={`min-h-[38px] px-5 rounded-[6px] text-[13px] font-semibold inline-flex items-center justify-center gap-2 transition-colors border ${induceBtnCls}`}>
                {isInducing ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                    <span>{isEn ? 'Inducing candidate lenses…' : '正在归纳候选研究透镜…'}</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{isEn ? 'Induce Lenses from Focused Excerpts' : '从聚焦摘录归纳研究透镜'}</span>
                  </>
                )}</button>
              {focusedSliceCount === 0 && (
                <div className="space-y-2.5 w-full">
                  <div role="note" data-testid="curate-first-hint" className={CURATE_NOTE_CLS}>{isEn
                      ? 'Curate first, structure second: head to 01 Data Curation to add sources or focus at least 1 excerpt before inducing lenses.'
                      : '先整理后建构：请先前往 01 线索整理添加研究资料或勾选至少 1 条聚焦摘录，随后即可一键归纳研究透镜。'}
                  </div>
                  <button type="button" data-testid="goto-curate-btn" onClick={() => onGotoCurate?.()}
                    className="lg-btn min-h-[34px] px-4 rounded-[6px] text-[12.5px] font-semibold text-[var(--accent-text)] inline-flex items-center gap-1.5 cursor-pointer">
                    <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{isEn ? 'Go to 01 Data Curation' : '前往 01 线索整理筛选摘录'}</span></button>
                </div>
              )}
              {resolvedLenses.length > 0 && (
                <div className="pt-2 border-t border-[var(--border-subtle)] w-full flex flex-wrap items-center justify-center gap-2">
                  <span className="text-[12px] text-[var(--ink-secondary)]">{isEn ? 'Or apply an existing lens:' : '或直接应用已有透镜：'}</span>
                  {resolvedLenses.map((l) => (
                    <button key={l.key} type="button" onClick={() => onApplyLens(l.key)}
                      className="lg-btn min-h-[30px] px-3 rounded-[6px] text-[var(--accent-text)] text-[12px] font-semibold cursor-pointer">
                      {isEn ? `Load ${l.shortLabel}` : `加载${l.shortLabel}`}</button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const singleToggleCls = allCrossSource
    ? 'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-faint)] cursor-not-allowed'
    : effectiveHideSingle ? `${BTN_ACCENT_CHIP} cursor-pointer` : `${BTN_SUBTLE_CHIP} cursor-pointer`;

  return (
    <div data-testid="ontology-stage-shell"
      className="flex-1 lg:h-full min-h-0 flex flex-col lg:grid lg:grid-cols-[244px_minmax(0,1fr)] xl:grid-cols-[264px_minmax(0,1fr)] lg:items-stretch gap-0">
      <aside aria-label={isEn ? 'Ontology lenses and entities' : '本体透镜与跨篇实体导航'} data-testid="ontology-left-rail" className={RAIL_SHELL_CLS}>
        <div data-testid="ontology-left-rail-header" className="px-4 py-3.5 border-b border-[var(--border)] space-y-2.5 shrink-0 bg-[var(--rail-bg)]">
          <div className="flex items-baseline justify-between gap-2">
            <h1 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--ink)]">{isEn ? 'Ontology' : '本体框架'}</h1>
            <span className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums">{scopeBadgeText}</span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={isEn ? 'Ontology analytical lenses' : '研究本体透镜'}>{resolvedLenses.map((l) => {
              const selected = !coldStart && matchedDynamicLens !== null && matchedDynamicLens.id === l.id && matchedDynamicLens.key === l.key;
              return (
                <button key={l.id || l.key} type="button" aria-pressed={selected} title={l.tagline} onClick={() => {
                    setDrillView({ kind: 'root' });
                    onApplyLens(l.key);
                  }}
                  className={`${LENS_PILL_CLS} transition-colors cursor-pointer ${selected ? BTN_ACCENT_CHIP : BTN_SUBTLE_CHIP}`}>
                  {l.shortLabel}</button>
              );
            })}
            {showCustomBadge && (
              <span className={`${LENS_PILL_CLS} ${BTN_ACCENT_CHIP}`}>{isEn ? 'Custom' : '自定义'}</span>
            )}
          </div>
          <p className="text-[12px] text-[var(--ink-secondary)] leading-snug line-clamp-2">
            {activeLensMeta ? activeLensMeta.tagline : (isEn ? 'Custom ontology lens co-evolved with Sidekick.' : '由 Sidekick 实时协助演化的自定义本体透镜。')}</p>
          <div className="space-y-1">
            <div className={isEn ? 'flex flex-col items-stretch gap-1.5' : 'flex items-center gap-1.5'}>
              <RailSearchInput value={entitySearch} onChange={setEntitySearch} onClear={() => setEntitySearch('')} placeholder={isEn ? 'Filter entities…' : '检索实体或别名…'}
                ariaLabel={isEn ? 'Search entities' : '搜索实体'} clearLabel={isEn ? 'Clear entity search' : '清空实体搜索'} testId="ontology-entity-search" className="flex-1 min-w-0" />
              <button type="button" role="switch" disabled={allCrossSource} aria-disabled={allCrossSource ? 'true' : undefined}
                aria-checked={allCrossSource ? false : effectiveHideSingle} data-testid="ontology-hide-single-source-toggle"
                onClick={() => !allCrossSource && setHideSingleSourceEdge((v) => !v)} title={allCrossSource ? (isEn ? 'All entities already span multiple sources' : '全部实体均已跨篇覆盖')
                : (isEn ? 'Hide single-source peripheral entities' : '仅显示出现在两份及以上资料中的跨篇实体')} className={`${SINGLE_TOGGLE_BASE} ${isEn ? 'self-start ' : ''}${singleToggleCls}`}>
                <EyeOff className="w-3 h-3" aria-hidden="true" />
                <span>{isEn ? 'Cross-source only' : '仅跨篇'}</span></button>
            </div>
            {allCrossSource && (
              <p data-testid="ontology-all-cross-source-hint" className="text-[11px] text-[var(--ink-faint)] leading-snug">{isEn ? 'All entities already span multiple sources' : '全部实体均已跨篇覆盖'}
              </p>
            )}
          </div>
        </div>

        <div data-testid="ontology-left-rail-list" className="flex-1 min-h-0 overflow-y-auto fn-scroll p-2 space-y-0.5">{displayedEntityRows.length === 0 ? (
            <div className="p-5 text-center space-y-2 text-[12.5px] text-[var(--ink-secondary)]">
              <p>{isEn ? 'No entities match the current filter.' : '当前筛选条件下未找到匹配实体。'}</p>
              {effectiveHideSingle && hiddenSingleSourceCount > 0 && (
                <button type="button" onClick={() => setHideSingleSourceEdge(false)} className="text-[12px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer">
                  {isEn ? `Show ${hiddenSingleSourceCount} single-source entities` : `显示 ${hiddenSingleSourceCount} 个单篇边缘实体`}</button>
              )}
            </div>
          ) : displayedEntityRows.map(({ node, crossSourceCount }) => {
            const selected = drillView.kind === 'entity_instance' && drillView.nodeId === node.id;
            const nodeType = entityMap.get(node.entityTypeId);
            const dot = (nodeType ? (entityPalette[nodeType.color] ?? entityPalette.teal) : entityPalette.teal).dot;
            const rowCls = selected
              ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)]'
              : 'bg-transparent border-transparent hover:bg-[var(--subtle)] text-[var(--ink-body)]';
            const badgeCls = crossSourceCount >= 2 ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold' : 'text-[var(--ink-faint)]';
            return (
              <button key={node.id} type="button" data-testid={`ontology-entity-row-${node.id}`} data-cross-source-count={crossSourceCount} aria-pressed={selected}
                onClick={() => setDrillView(selected ? { kind: 'root' } : { kind: 'entity_instance', entityTypeId: node.entityTypeId, nodeId: node.id })}
                className={`w-full px-2.5 py-2 rounded-[6px] border flex items-center justify-between gap-2 text-left transition-colors cursor-pointer group ${rowCls}`}>
                <div className="min-w-0 flex items-center gap-2 flex-1">
                  <span className={`w-2 h-2 rounded-full shrink-0 ${dot}`} aria-hidden="true" />
                  <span className={`text-[13px] truncate ${selected ? 'font-semibold text-[var(--accent-text)]' : 'font-normal text-[var(--ink)]'}`}>{node.name}</span>
                </div>
                <span data-testid={`entity-coverage-badge-${node.id}`} className={`text-[11px] tabular-nums shrink-0 px-1.5 py-0.5 rounded-[4px] ${badgeCls}`}>
                  {formatSourceSpanCount(crossSourceCount, isEn)}</span></button>
            );
          })}
        </div>

        <StageFooterBar testId="ontology-left-rail-footer" className="px-4 py-3 bg-[var(--rail-bg)]"
          left={isEn ? `${displayedEntityRows.length} ${displayedEntityRows.length === 1 ? 'entity' : 'entities'}` : `${displayedEntityRows.length} 个实体`}
          right={isEn ? `${hubConceptCount} cross-source` : `${hubConceptCount} 个跨篇枢纽`} />
      </aside>

      <section aria-label={isEn ? 'Ontology drill-down explorer' : '本体框架下钻探索卡片'} data-testid="ontology-drill-card"
        className="flex-1 lg:h-full lg:min-h-0 fn-paper-card rounded-none bg-[var(--bg)] border-0 shadow-none flex flex-col overflow-hidden">
        <BreadcrumbDrillBar
          stageStep="02"
          testId="ontology-breadcrumb-bar"
          items={breadcrumbItems}
          rightSlot={
            <div className="flex items-center gap-1.5 shrink-0">{drillView.kind !== 'root' && (
                <button type="button" data-testid="ontology-back-btn" onClick={() => setDrillView({ kind: 'root' })}
                  className={`${TOOLBAR_BTN_CLS} bg-[var(--subtle)] hover:bg-[var(--subtle-hover)] border-[var(--border)] font-medium text-[var(--ink)]`}>
                  <ChevronLeft className="w-3.5 h-3.5 text-[var(--ink-secondary)]" aria-hidden="true" />
                  <span>{isEn ? 'Overview' : '返回总览'}</span></button>
              )}
              <button type="button" data-testid="ontology-goto-graph-btn" onClick={() => onGotoGraph?.(activeDrillNode?.node.id)}
                className={`${TOOLBAR_BTN_CLS} ${BTN_ACCENT_CHIP} hover:bg-[var(--accent-border)]/70`}>
                <span>{isEn ? 'View in knowledge graph →' : '在知识图谱中查看 →'}</span></button>
            </div>
          } />

        <div className="flex-1 min-h-0 overflow-y-auto fn-scroll px-5 py-5">
          <div key={drillViewKey} className="fn-drill-stage space-y-8">{drillView.kind === 'root' && (
              <>
                <div className="space-y-2">
                  <div className={SECTION_HDR_CLS}>
                    <span>{isEn ? 'Entities' : '实体类型'}</span>
                    <span className="text-[var(--ink-faint)] tabular-nums">{entityTypes.length}</span>
                  </div>
                  <div>{entityTypes.map((et) => {
                      const style = entityPalette[et.color] ?? entityPalette.teal;
                      return (
                        <button key={et.id} type="button" data-testid={`ontology-entity-type-row-${et.id}`}
                          onClick={() => setDrillView({ kind: 'entity_type', entityTypeId: et.id })} className={`${DRILL_ROW_BASE_CLS} fn-drill-row cursor-pointer`}>
                          <div className="min-w-0 flex items-center gap-3 flex-1">
                            <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${style.dot}`} aria-hidden="true" />
                            <span className="text-[14px] font-normal text-[var(--ink)] leading-[1.45] truncate">{et.name}</span>
                          </div>
                          <div className="flex items-center gap-2.5 shrink-0">
                            <span className="text-[12px] text-[var(--ink-faint)] tabular-nums">{(nodesByType.get(et.id) ?? []).length}</span>
                            <ChevronRight className="w-4 h-4 text-[var(--ink-faint)] shrink-0" aria-hidden="true" />
                          </div></button>
                      );
                    })}
                  </div>
                </div>

                <div className="space-y-2">
                  <div className={SECTION_HDR_CLS}>
                    <span>{isEn ? 'Relations' : '关系类型'}</span>
                    <span className="text-[var(--ink-faint)] tabular-nums">{relationTypes.length}</span>
                  </div>
                  <div>{relationTypes.map((rt) => {
                      const matched = edgesByType.get(rt.id) ?? [];
                      const empty = matched.length === 0;
                      const stateCls = empty ? 'bg-[var(--disabled-bg)] text-[var(--disabled-ink)] cursor-not-allowed' : 'fn-drill-row cursor-pointer';
                      return (
                        <button key={rt.id} type="button" disabled={empty} aria-disabled={empty ? 'true' : undefined} data-empty-relation={empty ? 'true' : undefined}
                          data-testid={`ontology-relation-type-${rt.id}`} onClick={() => !empty && setDrillView({ kind: 'relation_type', relationTypeId: rt.id })}
                          className={`${DRILL_ROW_BASE_CLS} ${stateCls}`}>
                          <div className="min-w-0 flex items-center gap-3 flex-1">
                            <ArrowRight className={`w-3.5 h-3.5 shrink-0 ${empty ? 'text-[var(--disabled-ink)]' : 'text-[var(--accent-text)]'}`} aria-hidden="true" />
                            <span className={`text-[14px] font-normal leading-[1.45] truncate ${empty ? 'text-[var(--disabled-ink)]' : 'text-[var(--ink)]'}`}>
                              {entityMap.get(rt.fromTypeId)?.name ?? (isEn ? 'Entity' : '实体')} →{' '}
                              <span className={`font-medium ${empty ? 'text-[var(--disabled-ink)]' : 'text-[var(--accent-text)]'}`}>{rt.label}</span>{' '}
                              → {entityMap.get(rt.toTypeId)?.name ?? (isEn ? 'Entity' : '实体')}</span>
                          </div>
                          <div className="flex items-center gap-2.5 shrink-0">
                            <span className="text-[12px] text-[var(--ink-faint)] tabular-nums">{matched.length}</span>
                            {!empty && <ChevronRight className="w-4 h-4 text-[var(--ink-faint)] shrink-0" aria-hidden="true" />}
                          </div></button>
                      );
                    })}
                  </div>
                </div>
              </>
            )}

            {drillView.kind === 'entity_type' && activeDrillEntityType && (() => {
              const typedNodes = nodesByType.get(activeDrillEntityType.id) ?? [];
              const dot = (entityPalette[activeDrillEntityType.color] ?? entityPalette.teal).dot;
              return (
                <div className={`${DETAIL_WRAP_CLS} space-y-5`}>
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${dot}`} aria-hidden="true" />
                      <span className="font-medium">{isEn ? 'Entity Type' : '实体类型'}</span>
                      <span aria-hidden="true">·</span>
                      <span className="tabular-nums">{isEn ? `${typedNodes.length} instances` : `${typedNodes.length} 个实体`}</span>
                    </div>
                    <h2 className="text-[21px] font-semibold tracking-[-0.02em] text-[var(--ink)] leading-[1.35]">{activeDrillEntityType.name}</h2>
                    <p className="text-[14.5px] text-[var(--ink-secondary)] leading-[1.68]">{activeDrillEntityType.description}</p>
                  </div>
                  <div className="border-t border-[var(--border-subtle)]">{typedNodes.length === 0 ? (
                      <p className="py-6 text-[14px] text-[var(--ink-secondary)]">{isEn ? 'No entities of this type found in the active excerpt scope.' : '当前摘录筛选范围内未发现此实体类型的实例。'}</p>
                    ) : typedNodes.map((node) => {
                      const meta = rankedById.get(node.id);
                      const supporting = node.sliceIds.map((sid) => sliceMap.get(sid)).filter((sl): sl is DataSlice => Boolean(sl));
                      return (
                        <div key={node.id} className="py-4 border-b border-[var(--border-subtle)] space-y-2.5">
                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <button type="button" onClick={() => setDrillView({ kind: 'entity_instance', entityTypeId: node.entityTypeId, nodeId: node.id })}
                              className="text-[15.5px] font-semibold text-[var(--ink)] hover:text-[var(--accent-text)] text-left cursor-pointer transition-colors">
                              {node.name}</button>
                            <span className="text-[12px] text-[var(--ink-secondary)] tabular-nums shrink-0">{formatSourceSpanCount(meta?.crossSourceCount ?? node.sourceIds.length, isEn)}</span>
                          </div>
                          {meta && meta.aliases.length > 0 && (
                            <p className="text-[13px] text-[var(--ink-secondary)]">{isEn ? `Aliases: ${meta.aliases.join(', ')}` : `别名：${meta.aliases.join('、')}`}</p>
                          )}
                          {meta?.description && <p className="text-[14px] text-[var(--ink-body)] leading-[1.68]">{meta.description}</p>}
                          {supporting.length > 0 && renderSliceLines(node.id, supporting)}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {drillView.kind === 'relation_type' && activeDrillRelationType && (
              <div className={`${DETAIL_WRAP_CLS} space-y-5`}>
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                    <span className="font-medium">{isEn ? 'Relation Type' : '关系类型'}</span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{isEn ? `${activeRelTriples.length} ${activeRelTriples.length === 1 ? 'relation' : 'relations'}` : `${activeRelTriples.length} 条关系`}</span>
                  </div>
                  <h2 className="text-[21px] font-semibold tracking-[-0.02em] text-[var(--ink)] leading-[1.35]">{activeDrillRelationType.label}</h2>
                  <p className="text-[14.5px] text-[var(--ink-secondary)] leading-[1.68]">{activeDrillRelationType.description}</p>
                </div>
                {activeRelTriples.length === 0 ? (
                  <p className="py-6 border-t border-[var(--border-subtle)] text-[14px] text-[var(--ink-secondary)]">
                    {isEn ? 'No instances of this relation type found in the active excerpt scope.' : '当前摘录筛选范围内未发现此关系类型的实例。'}</p>
                ) : (
                  <div data-testid={`relation-triples-list-${activeDrillRelationType.id}`} className="border-t border-[var(--border-subtle)]">
                    {activeRelTriples.map(({ edge, supportingSlices }) => (
                      <div key={edge.id} data-testid={`ontology-triple-row-${edge.id}`} className="py-4 border-b border-[var(--border-subtle)] space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-[15.5px] font-normal text-[var(--ink)] leading-[1.4]">
                            {edge.fromName} → <span className="font-semibold text-[var(--accent-text)]">{edge.relationLabel}</span> → {edge.toName}</p>
                          <div className="flex items-center gap-2 shrink-0">{edge.edgeNature === 'tension' && (
                              <span className={TENSION_BADGE_CLS}>{isEn ? 'Tension' : '张力冲突'}</span>
                            )}
                            <span className="text-[12px] text-[var(--ink-secondary)] tabular-nums">{isEn
                                ? `${formatSourceSpanCount(edge.sourceIds.length, true)} · ${edge.sliceIds.length} ${edge.sliceIds.length === 1 ? 'excerpt' : 'excerpts'}`
                                : `${edge.sourceIds.length} 篇 · ${edge.sliceIds.length} 条摘录`}</span>
                          </div>
                        </div>
                        {edge.evidenceNote && <p className="text-[14.5px] text-[var(--ink-body)] leading-[1.68]">{edge.evidenceNote}</p>}
                        {supportingSlices.length > 0 ? renderSliceLines(edge.id, supportingSlices) : edge.sliceIds.length > 0 ? (
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">{edge.sliceIds.map(renderJump)}</div>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {drillView.kind === 'entity_instance' && activeDrillNode && (
              <div className={`${DETAIL_WRAP_CLS} space-y-6`}>
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">{activeDrillEntityType && (
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${(entityPalette[activeDrillEntityType.color] ?? entityPalette.teal).dot}`} aria-hidden="true" />
                        {activeDrillEntityType.name}</span>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{formatSourceSpanCount(activeDrillNode.crossSourceCount, isEn)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="tabular-nums">{isEn ? `${activeDrillNode.mentionCount} mentions` : `${activeDrillNode.mentionCount} 处提及`}</span>
                  </div>
                  <h2 className="text-[21px] font-semibold tracking-[-0.02em] text-[var(--ink)] leading-[1.35]">{activeDrillNode.node.name}</h2>
                  {activeDrillNode.aliases.length > 0 && (
                    <p className="text-[13.5px] text-[var(--ink-secondary)]">{isEn ? `Aliases: ${activeDrillNode.aliases.join(', ')}` : `别名：${activeDrillNode.aliases.join('、')}`}</p>
                  )}
                  {activeDrillNode.description && <p className="text-[15px] text-[var(--ink-body)] leading-[1.7]">{activeDrillNode.description}</p>}
                </div>

                {activeNodeTriples.length > 0 && (
                  <div className="space-y-2">
                    <h3 className={SEC_META_CLS}>{isEn ? 'Connected Relations' : '关联关系'}</h3>
                    <div className="border-t border-[var(--border-subtle)]">{activeNodeTriples.map(({ edge, supportingSlices }) => (
                        <div key={`node-rel-${edge.id}`} data-testid={`ontology-triple-row-${edge.id}`} className="py-3.5 border-b border-[var(--border-subtle)] space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="text-[15px] font-normal text-[var(--ink)]">
                              {edge.fromName} → <span className="font-semibold text-[var(--accent-text)]">{edge.relationLabel}</span> → {edge.toName}</p>
                            <div className="flex flex-wrap items-center gap-1.5">{(supportingSlices.length > 0 ? supportingSlices.map((s) => s.id) : edge.sliceIds).map(renderJump)}</div>
                          </div>
                          {edge.evidenceNote && <p className="text-[13.5px] text-[var(--ink-secondary)] leading-[1.6]">{edge.evidenceNote}</p>}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <h3 className={SEC_META_CLS}>{isEn ? 'Supporting Research Excerpts' : '支撑原始研究摘录'}</h3>
                  <div className="border-t border-[var(--border-subtle)]">
                    {activeDrillNode.node.sliceIds.map((sid) => sliceMap.get(sid)).filter((sl): sl is DataSlice => Boolean(sl)).map((sl) => {
                      const src = sourceMap.get(sl.sourceId);
                      const mod: SourceModality = src?.modality ?? 'document';
                      return (
                        <div key={sl.id} className="py-4 border-b border-[var(--border-subtle)] space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                              <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: modalityDotColor[mod] }} aria-hidden="true" />
                              <span className="font-medium text-[var(--ink)]">{src ? formatShortSourceNameForLocale(src, locale) : sl.sourceId}</span>
                              <span aria-hidden="true">·</span>
                              <span>{getModalityLabel(mod, locale)}</span>
                              <span aria-hidden="true">·</span>
                              <span className="text-[var(--ink-faint)] tabular-nums">{formatSlicePageLabel(sl, isEn)}</span>
                            </div>
                            {renderJump(sl.id)}
                          </div>
                          <h4 className="text-[15.5px] font-semibold text-[var(--ink)] leading-[1.4]">{sl.headline}</h4>
                          {sl.rawQuote && <p className="text-[14.5px] text-[var(--ink-body)] leading-[1.7]">“{sl.rawQuote}”</p>}
                          {sl.boundary && <p className="text-[13.5px] text-[var(--ink-secondary)] leading-[1.65]">{sl.boundary}</p>}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        <StageFooterBar
          testId="ontology-card-footer"
          left={drillView.kind === 'root'
            ? (isEn ? `${entityTypes.length} entity types · ${relationTypes.length} relation types` : `${entityTypes.length} 类实体 · ${relationTypes.length} 类关系`)
            : drillView.kind === 'entity_type' && activeDrillEntityType
              ? (isEn
                ? `${(nodesByType.get(activeDrillEntityType.id) ?? []).length} instances in ${activeDrillEntityType.name}`
                : `${activeDrillEntityType.name} 含 ${(nodesByType.get(activeDrillEntityType.id) ?? []).length} 个实体实例`)
              : drillView.kind === 'relation_type' && activeDrillRelationType
                ? (isEn
                  ? `${activeRelTriples.length} relations in ${activeDrillRelationType.label}`
                  : `${activeDrillRelationType.label} 含 ${activeRelTriples.length} 条关系`)
                : (isEn ? `Active lens: ${activeLensShortTitle}` : `当前透镜：${activeLensShortTitle}`)}
          right={isEn
            ? `${previewGraph.nodes.length} ${previewGraph.nodes.length === 1 ? 'entity' : 'entities'} · ${previewGraph.edges.length} ${previewGraph.edges.length === 1 ? 'relation' : 'relations'}`
            : `${previewGraph.nodes.length} 个实体 · ${previewGraph.edges.length} 条关系`} />
      </section>
    </div>
  );
}
