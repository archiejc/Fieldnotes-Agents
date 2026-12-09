import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Pause,
  Play,
  RefreshCw,
  Search,
  Volume2,
  X,
} from 'lucide-react';
import {
  SLICE_FOCUS_THEMES,
  type DataSlice,
  type ProjectSource,
  type ProjectThemeItem,
  type SliceContentCategory,
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
import {
  classifySliceForStage01,
  computeStage01CategoryCounts,
  filterStage01Slices,
} from '../domain/curationHelpers';
import { computeSliceDistribution } from '../domain/distribution';
import type { CurateFilterPatch } from '../domain/workspace';
import { CASE_04_EN_THEMES } from '../domain/case04En';
import {
  formatShortSourceNameForLocale,
  formatSliceSpotForLocale,
  getModalityLabel,
  getSliceContentCategoryLabel,
  useLocale,
} from '../domain/i18n';
import { useMediaSegmentPlayer } from '../hooks/useMediaSegmentPlayer';
import {
  AcademicMarkdownTable,
  FormulaBlock,
  InlineAcademicText,
} from './AcademicContent';
import { PdfAnchorPreview } from './PdfAnchorPreview';
import { MODALITY_BAR_STYLE, SliceDistributionChart } from './SliceDistributionChart';

export interface SourcesStageProps {
  projectId?: string;
  sources: ProjectSource[];
  slices: DataSlice[];
  highlightedSliceId: string | null;
  sourceFilterId: string | null;
  modalityFilter: SourceModality | null;
  contentCategoryFilter?: SliceContentCategory | null;
  signalFilterId: string | null;
  activeSliceTheme: SliceFocusThemeId;
  activeThemeSlug?: string;
  projectThemes?: ReadonlyArray<ProjectThemeItem>;
  reslicingSourceId?: string | null;
  onResliceSource?: (sourceId: string) => void;
  onUpdateFilters: (patch: CurateFilterPatch) => void;
  onResetFilters: () => void;
  onToggleSliceFocus?: (sliceId: string) => void;
  onToggleSourceInclusion?: (sourceId: string) => void;
}

const CORE_ACADEMIC_CATEGORIES: ReadonlyArray<SliceContentCategory> = [
  'text',
  'table',
  'formula',
  'image',
];

export function SourcesStage({
  projectId,
  sources,
  slices,
  highlightedSliceId,
  sourceFilterId,
  modalityFilter,
  contentCategoryFilter = null,
  signalFilterId,
  activeSliceTheme,
  activeThemeSlug,
  projectThemes,
  reslicingSourceId = null,
  onResliceSource,
  onUpdateFilters,
  onResetFilters,
  onToggleSliceFocus,
  onToggleSourceInclusion: _onToggleSourceInclusion,
}: SourcesStageProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const [expandedSliceId, setExpandedSliceId] = useState<string | null>(
    highlightedSliceId,
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [failedImageIds, setFailedImageIds] = useState<Record<string, boolean>>(
    () => Object.create(null) as Record<string, boolean>,
  );
  const hasFailedImage = (sourceId: string) =>
    Object.prototype.hasOwnProperty.call(failedImageIds, sourceId) &&
    Boolean(failedImageIds[sourceId]);
  const markFailedImage = (sourceId: string) => {
    setFailedImageIds((prev) => {
      const next: Record<string, boolean> = Object.assign(
        Object.create(null) as Record<string, boolean>,
        prev,
      );
      next[sourceId] = true;
      return next;
    });
  };

  const player = useMediaSegmentPlayer({ projectId });

  const sourceMap = useMemo(
    () => new Map(sources.map((s) => [s.id, s])),
    [sources],
  );

  useEffect(() => {
    if (!highlightedSliceId) return;
    setExpandedSliceId(highlightedSliceId);
    if (typeof document !== 'undefined') {
      const el = document.getElementById(`curated-slice-${highlightedSliceId}`);
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }
  }, [highlightedSliceId]);

  const effectiveProjectThemes = useMemo(() => {
    const baseThemes =
      projectThemes && projectThemes.length > 0
        ? projectThemes
        : isEn && slices.some((sl) => sl.id.startsWith('SLC-'))
          ? CASE_04_EN_THEMES
          : undefined;
    if (!baseThemes || baseThemes.length === 0) return undefined;
    const known = new Set<string>();
    for (const t of baseThemes) {
      known.add(t.slug);
      known.add(t.id);
    }
    const extras: ProjectThemeItem[] = [];
    for (const sl of slices) {
      for (const slug of sl.themes) {
        if (slug && slug !== 'all' && !known.has(slug)) {
          known.add(slug);
          extras.push({
            id: slug,
            slug,
            label: slug,
            takeaway: '',
            description: '',
            origin: 'agent',
          });
        }
      }
    }
    return extras.length > 0 ? [...baseThemes, ...extras] : baseThemes;
  }, [projectThemes, slices, isEn]);

  const signalDistribution = useMemo(
    () =>
      computeSliceDistribution({
        sources,
        slices,
        sourceFilterId: null,
        modalityFilter: null,
        mode: 'signals',
      }),
    [sources, slices],
  );

  const themeDistribution = useMemo(
    () =>
      computeSliceDistribution({
        sources,
        slices,
        sourceFilterId: null,
        modalityFilter: null,
        mode: 'themes',
        projectThemes: effectiveProjectThemes,
      }),
    [sources, slices, effectiveProjectThemes],
  );

  const effectiveThemeSlug =
    activeThemeSlug !== undefined
      ? activeThemeSlug === 'all' && activeSliceTheme !== 'all'
        ? activeSliceTheme
        : activeThemeSlug
      : activeSliceTheme;

  const selectedSource = sourceFilterId
    ? (sourceMap.get(sourceFilterId) ?? null)
    : null;
  const selectedSignalCluster = signalFilterId
    ? (signalDistribution.items.find((item) => item.id === signalFilterId) ??
      null)
    : null;

  const selectedThemeMeta = useMemo(() => {
    if (!effectiveThemeSlug || effectiveThemeSlug === 'all') return null;
    const fromProject = (effectiveProjectThemes ?? projectThemes)?.find(
      (t) => t.slug === effectiveThemeSlug || t.id === effectiveThemeSlug,
    );
    if (fromProject) {
      return { id: fromProject.slug, label: fromProject.label };
    }
    if (isEn) {
      const fromEn = CASE_04_EN_THEMES.find(
        (t) => t.slug === effectiveThemeSlug || t.id === effectiveThemeSlug,
      );
      if (fromEn) {
        return { id: fromEn.slug, label: fromEn.label };
      }
    }
    const fromPreset = SLICE_FOCUS_THEMES.find(
      (t) => t.id === effectiveThemeSlug,
    );
    if (fromPreset) {
      return { id: fromPreset.id, label: fromPreset.label };
    }
    return { id: effectiveThemeSlug, label: effectiveThemeSlug };
  }, [effectiveThemeSlug, effectiveProjectThemes, projectThemes, isEn]);

  // Live 5-category counts (immediately synced on upload or SSE hydration — P2-3)
  const categoryCounts = useMemo(
    () => computeStage01CategoryCounts(slices, sources, sourceFilterId),
    [slices, sources, sourceFilterId],
  );

  // Always show explicit 全部 / 文字 / 表格 / 公式 / 图片 plus audio/video when present
  const visibleCategoryTabs = useMemo(() => {
    const tabs: SliceContentCategory[] = [...CORE_ACADEMIC_CATEGORIES];
    if (categoryCounts.audio > 0 || contentCategoryFilter === 'audio') {
      tabs.push('audio');
    }
    if (categoryCounts.video > 0 || contentCategoryFilter === 'video') {
      tabs.push('video');
    }
    return tabs;
  }, [categoryCounts.audio, categoryCounts.video, contentCategoryFilter]);

  const activeFilterCount =
    (selectedSource ? 1 : 0) +
    (modalityFilter ? 1 : 0) +
    (contentCategoryFilter ? 1 : 0) +
    (selectedSignalCluster ? 1 : 0) +
    (selectedThemeMeta ? 1 : 0) +
    (searchQuery.trim().length > 0 ? 1 : 0);

  // Live P2-3 safe filtering: computes directly against live slice attributes + search query
  const visibleSlices = useMemo(
    () =>
      filterStage01Slices(slices, sources, {
        sourceFilterId,
        modalityFilter,
        contentCategoryFilter,
        signalFilterId,
        activeThemeSlug: selectedThemeMeta?.id ?? effectiveThemeSlug,
        searchQuery,
      }),
    [
      slices,
      sources,
      sourceFilterId,
      modalityFilter,
      contentCategoryFilter,
      signalFilterId,
      selectedThemeMeta?.id,
      effectiveThemeSlug,
      searchQuery,
    ],
  );

  const inScopeCount = visibleSlices.length;
  const isScopedSubset = activeFilterCount > 0 || inScopeCount < slices.length;

  const formatTime = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const renderHighlightedQuote = (quote: string, span?: string) => {
    if (!span) {
      return (
        <>
          “<InlineAcademicText text={quote} />”
        </>
      );
    }
    const idx = quote.indexOf(span);
    if (idx < 0) {
      return (
        <>
          “<InlineAcademicText text={quote} />”
        </>
      );
    }
    return (
      <>
        “<InlineAcademicText text={quote.slice(0, idx)} />
        <mark className="bg-[#EBF1F5] text-[#1D2530] border-b border-[#2C5877] px-1 rounded-[2px]">
          <InlineAcademicText text={span} />
        </mark>
        <InlineAcademicText text={quote.slice(idx + span.length)} />”
      </>
    );
  };

  const handleTrackClickSeek = (
    e: React.MouseEvent<HTMLElement>,
    sl: DataSlice,
    src: ProjectSource | undefined,
    range: [number, number],
  ) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!(rect.width > 0)) return;
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const targetSec = range[0] + ratio * (range[1] - range[0]);
    player.seekSlice(sl, src, targetSec);
  };

  return (
    <div className="space-y-4 pb-8" data-testid="data-curation-tab">
      {/* 1. Header + Explicit 5-Category Count Strip + Keyword Search */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div className="flex items-baseline gap-3">
            <h1 className="text-[24px] md:text-[28px] font-semibold tracking-[-0.03em] leading-none text-[#1D2530]">
              {isEn ? 'Data Curation' : '线索整理'}
            </h1>
            <span className="text-[13px] text-[#525A66] tabular-nums">
              {isScopedSubset
                ? isEn
                  ? `${sources.length} ${sources.length === 1 ? 'source' : 'sources'} · ${inScopeCount} / ${slices.length} slices`
                  : `${sources.length} 份文献 · 显示 ${inScopeCount} / ${slices.length} 条切片`
                : isEn
                  ? `${sources.length} ${sources.length === 1 ? 'source' : 'sources'} · ${slices.length} slices`
                  : `${sources.length} 份文献 · 共 ${slices.length} 条切片`}
            </span>
          </div>
        </div>

        {/* Explicit 5-Category Count Tabs (全部 / 文字 / 表格 / 公式 / 图片) + Keyword Search */}
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div
            role="group"
            data-testid="slice-content-category-track"
            aria-label={isEn ? 'Filter by data type' : '按数据类型筛选'}
            className="inline-flex flex-wrap items-center gap-1 p-1 rounded-[6px] lg-track"
          >
            <button
              type="button"
              data-testid="slice-category-tab-all"
              aria-pressed={contentCategoryFilter === null && modalityFilter === null}
              onClick={() => {
                setExpandedSliceId(null);
                onUpdateFilters({
                  contentCategoryFilter: null,
                  modalityFilter: null,
                });
              }}
              className={`h-[30px] px-2.5 rounded-[4px] inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                contentCategoryFilter === null && modalityFilter === null
                  ? 'lg-pill-active font-semibold'
                  : 'text-[#525A66] hover:text-[#1D2530] font-medium'
              }`}
            >
              <span>{isEn ? 'All' : '全部'}</span>
              <span className="font-mono text-[11px] tabular-nums opacity-75">
                {categoryCounts.all}
              </span>
            </button>

            {visibleCategoryTabs.map((cat) => {
              const active = contentCategoryFilter === cat;
              const catLabel = getSliceContentCategoryLabel(cat, locale);
              const count = categoryCounts[cat];
              return (
                <button
                  key={cat}
                  type="button"
                  data-testid={`slice-category-tab-${cat}`}
                  aria-pressed={active}
                  onClick={() => {
                    setExpandedSliceId(null);
                    onUpdateFilters({
                      contentCategoryFilter: active ? null : cat,
                    });
                  }}
                  className={`h-[30px] px-2.5 rounded-[4px] inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    active
                      ? 'lg-pill-active font-semibold'
                      : 'text-[#525A66] hover:text-[#1D2530] font-medium'
                  }`}
                >
                  <span>{catLabel}</span>
                  <span className="font-mono text-[11px] tabular-nums opacity-75">
                    {count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="relative flex-1 min-w-[200px] max-w-[300px]">
            <Search
              className="w-3.5 h-3.5 text-[#525A66] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              data-testid="slice-keyword-search"
              placeholder={
                isEn ? 'Search slices, formulas, tables…' : '搜索切片标题、正文、公式、表格…'
              }
              aria-label={isEn ? 'Search slices' : '关键词搜索切片'}
              className="w-full h-[34px] pl-8 pr-7 rounded-[6px] border border-[#D5CFC3] bg-[#FBFAF7] text-[13px] text-[#1D2530] placeholder:text-[#525A66] focus:border-[#2C5877] focus:outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label={isEn ? 'Clear search' : '清空搜索'}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[#525A66] hover:text-[#1D2530] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* 2. Themes + Cues Filter Deck */}
      <SliceDistributionChart
        signalDistribution={signalDistribution}
        themeDistribution={themeDistribution}
        selectedSignalId={signalFilterId}
        activeViewTheme={selectedThemeMeta?.id ?? effectiveThemeSlug}
        projectThemes={effectiveProjectThemes ?? projectThemes}
        onSelectSignalCluster={(sigId) => {
          setExpandedSliceId(null);
          onUpdateFilters({ signalFilterId: sigId });
        }}
        onSelectThemeCluster={(themeId) => {
          setExpandedSliceId(null);
          onUpdateFilters({ themeFilter: themeId });
        }}
      />

      {/* 3. Core Attention Zone: Evidence Slices Sheet */}
      <section
        aria-label={isEn ? 'Curated Slices' : '已整理切片'}
        className="lg-card rounded-[8px] overflow-hidden"
      >
        {/* Active Filter Strip ONLY appears when filtered or custom-scoped */}
        {isScopedSubset && (
          <div className="px-4 py-2.5 border-b border-[#D5CFC3] bg-[#F3F1EC] flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="lg-eyebrow mr-1">
                {isEn ? 'Filtered' : '已筛选'}
              </span>

              {selectedSource && (
                <button
                  type="button"
                  onClick={() => onUpdateFilters({ sourceFilterId: null })}
                  aria-label={
                    isEn
                      ? `Remove source filter ${selectedSource.title}`
                      : `移除素材筛选 ${selectedSource.title}`
                  }
                  className="lg-btn inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[var(--ink)] text-[11.5px] font-medium cursor-pointer"
                >
                  <span>
                    {formatShortSourceNameForLocale(
                      selectedSource.id,
                      locale,
                      selectedSource.title,
                    )}
                  </span>
                  <X
                    className="w-3 h-3 text-[var(--ink-muted)]"
                    aria-hidden="true"
                  />
                </button>
              )}

              {contentCategoryFilter && (
                <button
                  type="button"
                  onClick={() =>
                    onUpdateFilters({ contentCategoryFilter: null })
                  }
                  aria-label={
                    isEn
                      ? `Remove data type filter ${getSliceContentCategoryLabel(contentCategoryFilter, locale)}`
                      : `移除数据类型筛选 ${getSliceContentCategoryLabel(contentCategoryFilter, locale)}`
                  }
                  className="lg-btn inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[var(--ink)] text-[11.5px] font-medium whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <span>
                    {getSliceContentCategoryLabel(
                      contentCategoryFilter,
                      locale,
                    )}
                  </span>
                  <X
                    className="w-3 h-3 text-[var(--ink-muted)]"
                    aria-hidden="true"
                  />
                </button>
              )}

              {modalityFilter && (
                <button
                  type="button"
                  onClick={() => onUpdateFilters({ modalityFilter: null })}
                  aria-label={
                    isEn
                      ? `Remove modality filter ${getModalityLabel(modalityFilter, locale)}`
                      : `移除模态筛选 ${MODALITY_BAR_STYLE[modalityFilter].label}`
                  }
                  className="lg-btn inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[var(--ink)] text-[11.5px] font-medium cursor-pointer"
                >
                  <span>{getModalityLabel(modalityFilter, locale)}</span>
                  <X
                    className="w-3 h-3 text-[var(--ink-muted)]"
                    aria-hidden="true"
                  />
                </button>
              )}

              {selectedSignalCluster && (
                <button
                  type="button"
                  onClick={() => onUpdateFilters({ signalFilterId: null })}
                  aria-label={
                    isEn
                      ? `Remove cue filter ${selectedSignalCluster.label}`
                      : `移除线索筛选 ${selectedSignalCluster.label}`
                  }
                  className="lg-btn inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[var(--accent)] text-[11.5px] font-medium cursor-pointer"
                >
                  <span>{selectedSignalCluster.label}</span>
                  <X className="w-3 h-3" aria-hidden="true" />
                </button>
              )}

              {selectedThemeMeta && (
                <button
                  type="button"
                  onClick={() => onUpdateFilters({ themeFilter: 'all' })}
                  aria-label={
                    isEn
                      ? `Remove theme filter ${selectedThemeMeta.label}`
                      : `移除主题筛选 ${selectedThemeMeta.label}`
                  }
                  className="lg-btn inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[var(--accent)] text-[11.5px] font-medium cursor-pointer"
                >
                  <span>{selectedThemeMeta.label}</span>
                  <X className="w-3 h-3" aria-hidden="true" />
                </button>
              )}

              {activeFilterCount === 0 && inScopeCount < slices.length && (
                <span className="lg-btn inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[var(--accent)] text-[11.5px] font-medium">
                  {isEn
                    ? `Custom scope (${inScopeCount}/${slices.length})`
                    : `语义 / 自定义范围（${inScopeCount}/${slices.length}）`}
                </span>
              )}
            </div>

            <div className="flex items-center gap-3 shrink-0">
              {selectedSource?.hasBlob && onResliceSource && (
                <button
                  type="button"
                  data-testid="reslice-selected-source-btn"
                  disabled={Boolean(reslicingSourceId)}
                  onClick={() => onResliceSource(selectedSource.id)}
                  className="lg-btn min-h-[26px] px-2.5 rounded-full text-[11.5px] font-medium text-[var(--accent)] disabled:opacity-45 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RefreshCw
                    className={`w-3 h-3 shrink-0 ${
                      reslicingSourceId === selectedSource.id
                        ? 'animate-spin'
                        : ''
                    }`}
                    aria-hidden="true"
                  />
                  <span>
                    {reslicingSourceId === selectedSource.id
                      ? isEn
                        ? 'Re-slicing…'
                        : '正在重新切片…'
                      : isEn
                        ? 'Re-slice'
                        : '重新切片'}
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  player.stop();
                  setSearchQuery('');
                  onResetFilters();
                }}
                className="text-[12px] font-medium text-[#2C5877] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
              >
                {isEn ? 'Reset' : '重置'}
              </button>
            </div>
          </div>
        )}

        {visibleSlices.length === 0 ? (
          <div
            data-testid="slices-empty-filter-state"
            className="px-5 py-10 text-center space-y-3"
          >
            <p className="text-[14px] text-[#3D4654]">
              {slices.length > 0
                ? isEn
                  ? `No slices match the current filter combination (${slices.length} total slices in project).`
                  : `当前筛选组合下暂无匹配切片（项目内共有 ${slices.length} 条可用切片）。`
                : isEn
                  ? 'No evidence slices yet. Import a paper or source material to begin.'
                  : '当前项目暂无切片，请先导入文献或研究素材。'}
            </p>
            {slices.length > 0 && (
              <button
                type="button"
                data-testid="reset-empty-filter-btn"
                onClick={() => {
                  player.stop();
                  setSearchQuery('');
                  onResetFilters();
                }}
                className="lg-btn-primary h-[34px] px-4 rounded-[6px] text-[13px] font-medium cursor-pointer"
              >
                {isEn
                  ? `Reset Filters & View All (${slices.length})`
                  : `一键重置筛选并查看全部（${slices.length} 条）`}
              </button>
            )}
          </div>
        ) : (
          <div className="divide-y divide-[#E3DED4]">
            {visibleSlices.map((sl) => {
              const src = sourceMap.get(sl.sourceId);
              const mod: SourceModality = src?.modality ?? 'document';
              const isExp = expandedSliceId === sl.id;
              const isHighlighted = highlightedSliceId === sl.id;
              const sliceMediaUrl = player.getSliceMediaUrl(src);
              const isPlaying = player.isSlicePlaying(sl.id);
              const isActiveSlice = player.activeSliceId === sl.id;
              const spotLabel = formatSliceSpotForLocale(sl, src, locale);
              const clipRange = sl.audioRangeSec ?? sl.videoRangeSec;
              const displaySec = isActiveSlice
                ? player.currentTime
                : (clipRange?.[0] ?? 0);
              const progressPct = isActiveSlice ? player.progressPct : 0;

              const activeRegion =
                mod === 'image' && src && sl.regionId
                  ? (src.regions?.find((r) => r.id === sl.regionId) ?? null)
                  : null;
              const activeKeyframe =
                mod === 'video' && src && sl.keyframeId
                  ? (src.keyframes?.find((k) => k.id === sl.keyframeId) ?? null)
                  : null;
              const resolvedImgUrl = src
                ? src.imageUrl ||
                  sliceMediaUrl ||
                  (typeof sl.structuredPayload?.cropUri === 'string'
                    ? sl.structuredPayload.cropUri
                    : null)
                : null;
              const markdownTable =
                typeof sl.structuredPayload?.markdownTable === 'string'
                  ? sl.structuredPayload.markdownTable
                  : null;
              const latexFormula =
                typeof sl.structuredPayload?.latex === 'string'
                  ? sl.structuredPayload.latex
                  : null;
              const figureCaption =
                typeof sl.structuredPayload?.figureCaption === 'string'
                  ? sl.structuredPayload.figureCaption
                  : null;
              const rawParserProvenance =
                typeof sl.structuredPayload?.parserMode === 'string' &&
                sl.structuredPayload.parserMode.trim().length > 0
                  ? sl.structuredPayload.parserMode.trim()
                  : typeof sl.structuredPayload?.parserProvenance === 'string'
                    ? sl.structuredPayload.parserProvenance.trim()
                    : '';
              const parserProvenanceLabel =
                rawParserProvenance === 'pp_structure_v3_docker'
                  ? 'PP-StructureV3 Docker'
                  : rawParserProvenance === 'pp_structure_v3_gpu'
                    ? isEn
                      ? 'PP-StructureV3 GPU'
                      : 'PP-StructureV3 GPU 加速'
                    : rawParserProvenance === 'pp_structure_v3_remote'
                      ? isEn
                        ? 'PP-StructureV3 Remote'
                        : 'PP-StructureV3 远程 GPU'
                      : rawParserProvenance === 'local_vlm_openai'
                        ? isEn
                          ? 'Local VLM'
                          : '本机视觉模型'
                        : rawParserProvenance === 'host_cli_vision'
                          ? isEn
                            ? 'Host CLI Vision'
                            : '宿主机 CLI 视觉'
                          : rawParserProvenance === 'builtin_local'
                            ? isEn
                              ? 'Local Parser'
                              : '本地解析器'
                            : rawParserProvenance === 'hybrid_vlm'
                              ? isEn
                                ? 'Hybrid VLM'
                                : '混合视觉解析'
                              : rawParserProvenance.length > 0
                                ? rawParserProvenance
                                : null;
              const isPdfBlobBacked = Boolean(
                mod === 'document' &&
                  src &&
                  projectId &&
                  (src.hasBlob ||
                    src.blobKey ||
                    (src.mimeType ?? '').toLowerCase().includes('pdf') ||
                    (src.filename ?? '').toLowerCase().endsWith('.pdf')) &&
                  sl.pageNo &&
                  sl.pageNo >= 1,
              );
              const sliceCategory = classifySliceForStage01(sl, src);
              const sliceCategoryMetaLabel =
                sl.anchorKind === 'footnote'
                  ? isEn
                    ? 'Footnote'
                    : '脚注'
                  : sliceCategory === 'image'
                    ? isEn
                      ? 'Image'
                      : '图片'
                    : sliceCategory === 'table'
                      ? isEn
                        ? 'Table'
                        : '表格'
                      : sliceCategory === 'formula'
                        ? isEn
                          ? 'Formula'
                          : '公式'
                        : sliceCategory === 'audio'
                          ? isEn
                            ? 'Audio'
                            : '音频'
                          : sliceCategory === 'video'
                            ? isEn
                              ? 'Video'
                              : '视频'
                            : isEn
                              ? 'Text'
                              : '文字';

              return (
                <article
                  key={sl.id}
                  id={`curated-slice-${sl.id}`}
                  data-slice-category={sliceCategory}
                  className={`px-4 py-3 transition-colors ${
                    isHighlighted
                      ? 'bg-[#EBF1F5]/75'
                      : 'hover:bg-[#F3F1EC]/75'
                  }`}
                >
                  {/* Clean De-noised Slice Row: Headline on left, quiet category + locator on right (ZERO repeated green parser pills) */}
                  <button
                    type="button"
                    onClick={() => setExpandedSliceId(isExp ? null : sl.id)}
                    aria-expanded={isExp}
                    className="w-full flex items-center justify-between gap-4 text-left cursor-pointer group"
                  >
                    <div className="min-w-0 flex items-center gap-2.5">
                      <span className="text-[14.5px] font-medium text-[#1D2530] group-hover:text-[#2C5877] transition-colors truncate">
                        {sl.headline}
                      </span>
                      {clipRange && isPlaying && (
                        <span className="font-mono text-[11px] text-[#2C5877] inline-flex items-center gap-1 shrink-0 tabular-nums">
                          <Volume2 className="w-3 h-3" aria-hidden="true" />
                          {formatTime(displaySec)}/{formatTime(clipRange[1])}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2.5 shrink-0">
                      <span className="hidden sm:inline text-[12px] text-[#525A66] tabular-nums">
                        {`${sliceCategoryMetaLabel} · ${spotLabel}`}
                      </span>
                      <span className="text-[#525A66] opacity-70 group-hover:opacity-100 transition-opacity">
                        {isExp ? (
                          <ChevronUp className="w-4 h-4" aria-hidden="true" />
                        ) : (
                          <ChevronDown className="w-4 h-4" aria-hidden="true" />
                        )}
                      </span>
                    </div>
                  </button>

                  {/* Smooth Accordion Native Multimodal + Academic Preview */}
                  <div
                    className={`fn-accordion ${isExp ? '' : 'invisible pointer-events-none'}`}
                    data-open={isExp ? 'true' : 'false'}
                    aria-hidden={!isExp}
                  >
                    <div className="fn-accordion-inner">
                      <div className="mt-3 pt-3 pl-3 border-t border-[#E3DED4] space-y-3 text-[13.5px]">
                        <p className="sm:hidden text-[12px] text-[#525A66]">
                          {spotLabel}
                        </p>

                        {/* Photo Inline Bounding Box Preview */}
                        {mod === 'image' && src && (
                          <div className="rounded-[6px] bg-[#FBFAF7] border border-[#D5CFC3] p-3 space-y-2 max-w-[560px]">
                            <div className="flex items-center justify-between gap-2 text-[12.5px]">
                              <span className="font-medium text-[#1D2530] truncate">
                                {src.title}
                              </span>
                              <span className="font-mono text-[11.5px] text-[#525A66] shrink-0">
                                {src.dateRecorded}
                              </span>
                            </div>
                            <div className="relative w-full max-h-[240px] rounded-[6px] overflow-hidden bg-[#1D2530]">
                              {!hasFailedImage(src.id) && resolvedImgUrl ? (
                                <img
                                  src={resolvedImgUrl}
                                  alt={src.title}
                                  referrerPolicy="no-referrer"
                                  onError={() => markFailedImage(src.id)}
                                  className="w-full max-h-[240px] object-cover block"
                                />
                              ) : (
                                <div className="aspect-video flex items-center justify-center gap-2 text-white/80 bg-[#1D2530] p-6">
                                  <ImageIcon
                                    className="w-5 h-5"
                                    aria-hidden="true"
                                  />
                                  <span className="text-xs">{src.title}</span>
                                </div>
                              )}

                              {(src.regions ?? []).map((reg, idx) => {
                                const isThisRegion = reg.id === sl.regionId;
                                return (
                                  <div
                                    key={reg.id}
                                    style={{
                                      left: `${reg.x}%`,
                                      top: `${reg.y}%`,
                                      width: `${reg.w}%`,
                                      height: `${reg.h}%`,
                                    }}
                                    className={`absolute rounded-[4px] border-2 flex items-start justify-start p-1 ${
                                      isThisRegion
                                        ? 'border-[#2C5877] bg-[#2C5877]/20'
                                        : 'border-white/60 bg-black/15'
                                    }`}
                                  >
                                    <span className="font-mono text-[10px] font-semibold leading-none px-1.5 py-0.5 rounded-[4px] bg-[#1D2530]/90 text-white">
                                      #{idx + 1}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                            {activeRegion && (
                              <p className="text-[13px] text-[#3D4654]">
                                <span className="font-medium text-[#1D2530]">
                                  {activeRegion.label}:
                                </span>{' '}
                                {activeRegion.caption}
                              </p>
                            )}
                          </div>
                        )}

                        {/* Video Inline Keyframe + HTTP 206 Range Scrubber Preview */}
                        {mod === 'video' && src && (
                          <div className="rounded-[6px] bg-[#FBFAF7] border border-[#D5CFC3] p-3 space-y-2.5 max-w-[560px]">
                            <div className="relative aspect-[16/8] rounded-[6px] bg-[#1D2530] overflow-hidden">
                              {sliceMediaUrl ? (
                                <video
                                  ref={player.getMediaRefCallback(sl.id)}
                                  src={sliceMediaUrl}
                                  poster={src.imageUrl ?? undefined}
                                  playsInline
                                  preload={
                                    isExp || isActiveSlice ? 'metadata' : 'none'
                                  }
                                  onError={() =>
                                    player.markMediaElementError(src.id, sl, src)
                                  }
                                  className="w-full h-full object-cover block"
                                  data-testid={`slice-video-${sl.id}`}
                                />
                              ) : src.imageUrl && !hasFailedImage(src.id) ? (
                                <img
                                  src={src.imageUrl}
                                  alt={activeKeyframe?.caption ?? sl.headline}
                                  referrerPolicy="no-referrer"
                                  onError={() => markFailedImage(src.id)}
                                  className={`w-full h-full object-cover ${
                                    activeKeyframe?.scene === 'pedestrian-detour'
                                      ? 'scale-110 object-right'
                                      : 'object-left'
                                  }`}
                                />
                              ) : null}
                              <span className="absolute top-2.5 left-2.5 font-mono text-[11px] font-medium px-2 py-0.5 rounded-[4px] bg-[#1D2530]/85 text-white tabular-nums pointer-events-none">
                                {isPlaying && clipRange
                                  ? `${formatTime(displaySec)} / ${formatTime(clipRange[1])}`
                                  : (activeKeyframe?.locator ?? sl.locator)}
                              </span>
                              <span className="absolute bottom-2 inset-x-2.5 px-2 py-1 rounded-[4px] bg-[#1D2530]/80 text-[12px] font-medium text-white truncate pointer-events-none">
                                {activeKeyframe?.caption ?? sl.headline}
                              </span>
                            </div>

                            {clipRange && (
                              <div className="flex items-center gap-3">
                                <button
                                  type="button"
                                  onClick={() => player.toggleSlice(sl, src)}
                                  aria-label={
                                    isEn
                                      ? `${isPlaying ? 'Pause' : 'Play'} video clip`
                                      : `${isPlaying ? '暂停' : '播放'}视频片段`
                                  }
                                  className="lg-btn-primary h-7 w-7 rounded-[6px] inline-flex items-center justify-center shrink-0 cursor-pointer"
                                >
                                  {isPlaying ? (
                                    <Pause
                                      className="w-3 h-3"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <Play
                                      className="w-3 h-3 ml-0.5"
                                      aria-hidden="true"
                                    />
                                  )}
                                </button>
                                <div
                                  role="slider"
                                  aria-label={
                                    isEn
                                      ? 'Scrub video clip progress'
                                      : '拖动视频片段进度'
                                  }
                                  aria-valuemin={clipRange[0]}
                                  aria-valuemax={clipRange[1]}
                                  aria-valuenow={Math.round(displaySec)}
                                  tabIndex={0}
                                  onClick={(e) =>
                                    handleTrackClickSeek(e, sl, src, clipRange)
                                  }
                                  onKeyDown={(e) => {
                                    if (e.key === 'ArrowRight') {
                                      player.seekSlice(sl, src, displaySec + 1);
                                    } else if (e.key === 'ArrowLeft') {
                                      player.seekSlice(sl, src, displaySec - 1);
                                    }
                                  }}
                                  className="flex-1 h-1.5 rounded-[4px] bg-[#E6E2D9] overflow-hidden cursor-pointer"
                                >
                                  <div
                                    style={{ width: `${progressPct}%` }}
                                    className="h-full bg-[#2C5877] transition-all duration-150"
                                  />
                                </div>
                                <span className="font-mono text-[11px] text-[#525A66] tabular-nums shrink-0">
                                  {formatTime(displaySec)} /{' '}
                                  {formatTime(clipRange[1])}
                                </span>
                              </div>
                            )}
                          </div>
                        )}

                        {/* Audio Inline Waveform + HTTP 206 Range Player */}
                        {mod === 'audio' && clipRange && (
                          <div className="rounded-[6px] bg-[#FBFAF7] border border-[#D5CFC3] px-3.5 py-2.5 flex items-center gap-3 max-w-[560px]">
                            {sliceMediaUrl && (
                              <audio
                                ref={player.getMediaRefCallback(sl.id)}
                                src={sliceMediaUrl}
                                preload={
                                  isExp || isActiveSlice ? 'metadata' : 'none'
                                }
                                onError={() =>
                                  src &&
                                  player.markMediaElementError(src.id, sl, src)
                                }
                                className="sr-only"
                                data-testid={`slice-audio-${sl.id}`}
                              />
                            )}

                            <button
                              type="button"
                              onClick={() => player.toggleSlice(sl, src)}
                              aria-label={
                                isEn
                                  ? `${isPlaying ? 'Pause' : 'Play'} audio clip`
                                  : `${isPlaying ? '暂停' : '播放'}音频片段`
                              }
                              className="lg-btn-primary h-8 w-8 rounded-[6px] inline-flex items-center justify-center shrink-0 cursor-pointer"
                            >
                              {isPlaying ? (
                                <Pause
                                  className="w-3.5 h-3.5"
                                  aria-hidden="true"
                                />
                              ) : (
                                <Play
                                  className="w-3.5 h-3.5 ml-0.5"
                                  aria-hidden="true"
                                />
                              )}
                            </button>

                            <div
                              role="slider"
                              aria-label={
                                isEn
                                  ? 'Scrub audio clip progress'
                                  : '拖动音频片段进度'
                              }
                              aria-valuemin={clipRange[0]}
                              aria-valuemax={clipRange[1]}
                              aria-valuenow={Math.round(displaySec)}
                              tabIndex={0}
                              onClick={(e) =>
                                handleTrackClickSeek(e, sl, src, clipRange)
                              }
                              onKeyDown={(e) => {
                                if (e.key === 'ArrowRight') {
                                  player.seekSlice(sl, src, displaySec + 1);
                                } else if (e.key === 'ArrowLeft') {
                                  player.seekSlice(sl, src, displaySec - 1);
                                }
                              }}
                              className="flex-1 flex items-center gap-1 h-6 cursor-pointer"
                            >
                              {(
                                src?.waveform ?? [
                                  35, 60, 45, 78, 52, 68, 84, 42, 62, 74, 48,
                                  58, 70, 40, 56, 46,
                                ]
                              ).map((amp, idx, arr) => {
                                const barPct = ((idx + 1) / arr.length) * 100;
                                const lit =
                                  isActiveSlice && barPct <= progressPct;
                                return (
                                  <span
                                    key={idx}
                                    style={{ height: `${Math.max(20, amp)}%` }}
                                    className={`flex-1 rounded-[2px] transition-colors ${
                                      lit ? 'bg-[#2C5877]' : 'bg-[#D5CFC3]'
                                    }`}
                                  />
                                );
                              })}
                            </div>

                            <span className="font-mono text-[11.5px] text-[#525A66] tabular-nums shrink-0">
                              {formatTime(displaySec)} /{' '}
                              {formatTime(clipRange[1])}
                            </span>
                          </div>
                        )}

                        {/* PDF Figure / Formula / Page Region Blue-Box Anchor Preview */}
                        {isExp && isPdfBlobBacked && src && projectId && sl.pageNo && (
                          <PdfAnchorPreview
                            projectId={projectId}
                            sourceId={src.id}
                            sliceId={sl.id}
                            sourceTitle={src.title}
                            pageNo={sl.pageNo}
                            locator={sl.locator}
                            anchorKind={sl.anchorKind}
                            bbox={sl.bbox}
                            figureCaption={
                              sl.anchorKind === 'figure' ? figureCaption : null
                            }
                            defaultCollapsed={
                              sl.anchorKind !== 'figure' &&
                              !(sl.anchorKind === 'formula' && sl.bbox)
                            }
                            isEn={isEn}
                          />
                        )}

                        {!isPdfBlobBacked && figureCaption && (
                          <div
                            data-testid={`slice-figure-caption-${sl.id}`}
                            className="rounded-[6px] border border-[#D5CFC3] bg-[#F3F1EC] px-3.5 py-2.5 max-w-[68ch] text-[13px] text-[#3D4654]"
                          >
                            <InlineAcademicText text={figureCaption} />
                          </div>
                        )}

                        {/* Academic Three-Line Markdown Table */}
                        {markdownTable && (
                          <div className="max-w-full">
                            <AcademicMarkdownTable
                              markdown={markdownTable}
                              testId={`slice-table-${sl.id}`}
                            />
                          </div>
                        )}

                        {/* KaTeX Rendered Formula with 1-click Raw LaTeX Source Toggle */}
                        {latexFormula && (
                          <div className="max-w-[68ch]">
                            <FormulaBlock
                              id={sl.id}
                              latex={latexFormula}
                              displayMode={sl.structuredPayload?.displayMode !== false}
                              testId={`slice-formula-${sl.id}`}
                            />
                          </div>
                        )}

                        {sl.rawQuote && (
                          <p className="text-[14.5px] text-[#1D2530] leading-[1.68] max-w-[68ch]">
                            {renderHighlightedQuote(
                              sl.rawQuote,
                              sl.highlightSpan,
                            )}
                          </p>
                        )}

                        <p className="text-[13px] text-[#525A66] leading-[1.6] max-w-[68ch]">
                          <InlineAcademicText text={sl.boundary} />
                        </p>

                        {/* Expanded Slice Metadata Footer (parser provenance moved cleanly here instead of spamming collapsed rows) */}
                        <div className="pt-2 border-t border-[#E3DED4] flex flex-wrap items-center justify-between gap-2 text-[12px] text-[#525A66]">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-[11.5px] text-[#525A66]">
                              {sl.id}
                            </span>
                            {parserProvenanceLabel && (
                              <span
                                data-testid={`slice-parser-provenance-${sl.id}`}
                                className="inline-flex items-center px-2 py-0.5 rounded-[4px] border border-[#D5CFC3] bg-[#F3F1EC] text-[11px] font-mono text-[#3D4654]"
                              >
                                {parserProvenanceLabel}
                              </span>
                            )}
                          </div>

                          {onToggleSliceFocus && (
                            <button
                              type="button"
                              onClick={() => onToggleSliceFocus(sl.id)}
                              className="text-[12px] font-medium text-[#525A66] hover:text-[#2C5877] cursor-pointer"
                            >
                              {sl.focused
                                ? isEn
                                  ? 'Exclude slice from current scope'
                                  : '从当前范围中排除此切片'
                                : isEn
                                  ? 'Include slice in current scope'
                                  : '将此切片纳入当前范围'}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
