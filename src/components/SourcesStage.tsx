import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Pause,
  Play,
  RefreshCw,
  Volume2,
  X,
} from 'lucide-react';
import {
  SLICE_CONTENT_CATEGORY_ORDER,
  SLICE_FOCUS_THEMES,
  getSliceContentCategory,
  type DataSlice,
  type ProjectSource,
  type ProjectThemeItem,
  type SliceContentCategory,
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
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

function renderMarkdownTablePayload(
  markdownTable: string,
  sliceId: string,
): React.ReactNode {
  const lines = markdownTable
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const hasUnescapedPipe = (line: string) => /(?<!\\)\|/.test(line);
  const pipeRows = lines.filter(hasUnescapedPipe);
  if (pipeRows.length < 2) {
    return (
      <pre
        data-testid={`slice-table-${sliceId}`}
        className="rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] p-3 overflow-x-auto max-w-[68ch] font-mono text-[11.5px] text-[var(--ink)]"
      >
        {markdownTable}
      </pre>
    );
  }

  const parseCells = (row: string) =>
    row
      .replace(/^\|/, '')
      .replace(/(?<!\\)\|$/, '')
      .split(/(?<!\\)\|/)
      .map((c) => c.replace(/\\\|/g, '|').trim());

  const headerCells = parseCells(pipeRows[0]!);
  const isSeparator = (row: string) =>
    parseCells(row).every((cell) => /^:?-{2,}:?$/.test(cell));
  const bodyRows = pipeRows
    .slice(1)
    .filter((row) => !isSeparator(row))
    .map(parseCells);

  return (
    <div
      data-testid={`slice-table-${sliceId}`}
      className="rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] overflow-x-auto max-w-[68ch]"
    >
      <table className="w-full text-left text-[12px] border-collapse">
        <thead>
          <tr className="border-b border-[var(--border)] bg-[var(--subtle)]/55">
            {headerCells.map((cell, idx) => (
              <th
                key={idx}
                className="px-3 py-1.5 font-semibold text-[var(--ink)] whitespace-nowrap"
              >
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border)]">
          {bodyRows.map((row, rIdx) => (
            <tr key={rIdx}>
              {row.map((cell, cIdx) => (
                <td
                  key={cIdx}
                  className="px-3 py-1.5 text-[var(--ink-secondary)] tabular-nums"
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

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

  const categoryCounts = useMemo(() => {
    const counts: Record<SliceContentCategory, number> = {
      text: 0,
      image: 0,
      table: 0,
      formula: 0,
      audio: 0,
      video: 0,
    };
    for (const sl of slices) {
      const src = sourceMap.get(sl.sourceId);
      const cat = getSliceContentCategory(sl, src);
      counts[cat] += 1;
    }
    return counts;
  }, [slices, sourceMap]);

  const availableCategories = useMemo(() => {
    const present = SLICE_CONTENT_CATEGORY_ORDER.filter(
      (cat) => categoryCounts[cat] > 0 || contentCategoryFilter === cat,
    );
    return present.length > 0
      ? present
      : (['text', 'image'] as ReadonlyArray<SliceContentCategory>);
  }, [categoryCounts, contentCategoryFilter]);

  const activeFilterCount =
    (selectedSource ? 1 : 0) +
    (modalityFilter ? 1 : 0) +
    (contentCategoryFilter ? 1 : 0) +
    (selectedSignalCluster ? 1 : 0) +
    (selectedThemeMeta ? 1 : 0);

  const visibleSlices = useMemo(
    () => slices.filter((sl) => sl.focused),
    [slices],
  );

  const inScopeCount = visibleSlices.length;
  const isScopedSubset = activeFilterCount > 0 || inScopeCount < slices.length;

  const formatTime = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const renderHighlightedQuote = (quote: string, span?: string) => {
    if (!span) return <>“{quote}”</>;
    const idx = quote.indexOf(span);
    if (idx < 0) return <>“{quote}”</>;
    return (
      <>
        “{quote.slice(0, idx)}
        <mark className="bg-[var(--accent)]/15 text-[var(--ink)] px-1 rounded-xs">
          {span}
        </mark>
        {quote.slice(idx + span.length)}”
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
    <div className="space-y-5 pb-28 md:pb-24" data-testid="data-curation-tab">
      {/* 1. Calm Header + Recessed Modality Capsule */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-[28px] md:text-[32px] font-semibold tracking-[-0.035em] leading-none text-[var(--ink)]">
            {isEn ? 'Data Curation' : '线索整理'}
          </h1>
          <span className="text-[13px] text-[var(--ink-muted)] tabular-nums">
            {isScopedSubset
              ? isEn
                ? `${sources.length} ${sources.length === 1 ? 'source' : 'sources'} · ${inScopeCount} / ${slices.length} slices in scope`
                : `${sources.length} 份素材 · 已选 ${inScopeCount} / ${slices.length} 条切片`
              : isEn
                ? `${sources.length} ${sources.length === 1 ? 'source' : 'sources'} · ${slices.length} slices`
                : `${sources.length} 份素材 · 共 ${slices.length} 条切片`}
          </span>
        </div>

        {/* Extracted Data Type Segmented Track (classifies by sliced content type: 文字 / 图片 / 表格 / 公式 / 音频 / 视频) */}
        <div
          role="group"
          data-testid="slice-content-category-track"
          aria-label={isEn ? 'Filter by data type' : '按数据类型筛选'}
          className="inline-flex flex-wrap items-center gap-0.5 p-1 rounded-full lg-track"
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
            className={`min-h-[28px] px-3 rounded-full text-[12px] whitespace-nowrap shrink-0 transition-all cursor-pointer ${
              contentCategoryFilter === null && modalityFilter === null
                ? 'lg-pill-active font-semibold'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
            }`}
          >
            {isEn ? 'All' : '全部'}
          </button>

          {availableCategories.map((cat) => {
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
                className={`min-h-[28px] px-2.5 rounded-full inline-flex items-center gap-1.5 text-[12px] whitespace-nowrap shrink-0 transition-all cursor-pointer ${
                  active
                    ? 'lg-pill-active font-semibold'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                }`}
              >
                <span>{catLabel}</span>
                {count > 0 && (
                  <span className="tabular-nums opacity-65 text-[11px]">
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* 2. Themes + Cues Liquid Glass Filter Deck */}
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
        aria-label={isEn ? 'Curated slices' : '已整理切片'}
        className="lg-card rounded-[24px] overflow-hidden"
      >
        {/* Active Filter Strip ONLY appears when filtered or custom-scoped (zero clutter in resting state) */}
        {isScopedSubset && (
          <div className="px-5 py-2.5 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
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
                  onResetFilters();
                }}
                className="text-[12px] font-medium text-[var(--accent)] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
              >
                {isEn ? 'Reset' : '重置'}
              </button>
            </div>
          </div>
        )}

        {visibleSlices.length === 0 ? (
          <div className="px-5 py-10 text-center space-y-3">
            <p className="text-[13.5px] text-[var(--ink-muted)]">
              {isEn
                ? 'No evidence slices match the active filters.'
                : '没有符合当前筛选条件的切片。'}
            </p>
            <button
              type="button"
              onClick={() => {
                player.stop();
                onResetFilters();
              }}
              className="lg-btn px-4 py-1.5 rounded-full text-[12.5px] font-medium text-[var(--accent)] cursor-pointer"
            >
              {isEn ? 'Reset Filters' : '重置筛选'}
            </button>
          </div>
        ) : (
          <div className="divide-y divide-[var(--border)]">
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
              const isAcceleratedProvenance =
                rawParserProvenance === 'pp_structure_v3_docker' ||
                rawParserProvenance === 'pp_structure_v3_gpu' ||
                rawParserProvenance === 'pp_structure_v3_remote' ||
                rawParserProvenance === 'local_vlm_openai' ||
                rawParserProvenance === 'host_cli_vision';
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
              const sliceCategory = getSliceContentCategory(sl, src);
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
                  className={`px-5 py-3.5 transition-colors ${
                    isHighlighted
                      ? 'bg-[var(--accent)]/6'
                      : 'hover:bg-[var(--subtle)]/55'
                  }`}
                >
                  {/* Clean Vertical Reading Axis: Insight Headline FIRST on left, Data Type + Source Spot muted on right */}
                  <button
                    type="button"
                    onClick={() => setExpandedSliceId(isExp ? null : sl.id)}
                    aria-expanded={isExp}
                    className="w-full flex items-center justify-between gap-4 text-left cursor-pointer group"
                  >
                    <div className="min-w-0 flex items-center gap-3">
                      <span className="text-[14px] font-medium text-[var(--ink)] group-hover:text-[var(--accent)] transition-colors truncate">
                        {sl.headline}
                      </span>
                      {clipRange && isPlaying && (
                        <span className="font-mono text-[11px] text-[var(--accent)] inline-flex items-center gap-1 shrink-0 tabular-nums">
                          <Volume2 className="w-3 h-3" aria-hidden="true" />
                          {formatTime(displaySec)}/{formatTime(clipRange[1])}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2.5 shrink-0">
                      {parserProvenanceLabel && (
                        <span
                          data-testid={`slice-parser-provenance-${sl.id}`}
                          className={`hidden md:inline-flex items-center px-2 py-0.5 rounded-full text-[10.5px] font-medium border ${
                            isAcceleratedProvenance
                              ? 'border-[#34C759]/30 bg-[#34C759]/10 text-[#15803D] dark:text-[#30D158]'
                              : 'border-[var(--border)] bg-[var(--subtle)]/75 text-[var(--ink-muted)]'
                          }`}
                        >
                          {parserProvenanceLabel}
                        </span>
                      )}
                      <span className="hidden sm:inline text-[12px] text-[var(--ink-muted)] tabular-nums">
                        {`${sliceCategoryMetaLabel} · ${spotLabel}`}
                      </span>
                      <span className="text-[var(--ink-muted)] opacity-55 group-hover:opacity-100 transition-opacity">
                        {isExp ? (
                          <ChevronUp className="w-4 h-4" aria-hidden="true" />
                        ) : (
                          <ChevronDown className="w-4 h-4" aria-hidden="true" />
                        )}
                      </span>
                    </div>
                  </button>

                  {/* Smooth Accordion Native Multimodal Preview */}
                  <div
                    className={`fn-accordion ${isExp ? '' : 'invisible pointer-events-none'}`}
                    data-open={isExp ? 'true' : 'false'}
                    aria-hidden={!isExp}
                  >
                    <div className="fn-accordion-inner">
                      <div className="mt-3 pt-3 pl-5 border-t border-[var(--border)] space-y-3 text-[13px]">
                        <p className="sm:hidden text-[11.5px] text-[var(--ink-muted)]">
                          {spotLabel}
                        </p>

                        {/* Photo Inline Bounding Box Preview */}
                        {mod === 'image' && src && (
                          <div className="rounded-2xl bg-[var(--surface-solid)] border border-[var(--border)] p-3 space-y-2 max-w-[540px]">
                            <div className="flex items-center justify-between gap-2 text-[12px]">
                              <span className="font-medium text-[var(--ink)] truncate">
                                {src.title}
                              </span>
                              <span className="font-mono text-[11px] text-[var(--ink-muted)] shrink-0">
                                {src.dateRecorded}
                              </span>
                            </div>
                            <div className="relative w-full max-h-[228px] rounded-xl overflow-hidden bg-[#1D1D1F]">
                              {!hasFailedImage(src.id) && resolvedImgUrl ? (
                                <img
                                  src={resolvedImgUrl}
                                  alt={src.title}
                                  referrerPolicy="no-referrer"
                                  onError={() => markFailedImage(src.id)}
                                  className="w-full max-h-[228px] object-cover block"
                                />
                              ) : (
                                <div className="aspect-video flex items-center justify-center gap-2 text-white/80 bg-[#1D1D1F] p-6">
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
                                    className={`absolute rounded-lg border-2 flex items-start justify-start p-1 ${
                                      isThisRegion
                                        ? 'border-[#0A84FF] bg-[#0A84FF]/20'
                                        : 'border-white/55 bg-black/15'
                                    }`}
                                  >
                                    <span className="font-mono text-[10px] font-semibold leading-none px-1.5 py-0.5 rounded-md bg-black/75 backdrop-blur-xs text-white">
                                      #{idx + 1}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                            {activeRegion && (
                              <p className="text-[12.5px] text-[var(--ink-secondary)]">
                                <span className="font-medium text-[var(--ink)]">
                                  {activeRegion.label}:
                                </span>{' '}
                                {activeRegion.caption}
                              </p>
                            )}
                          </div>
                        )}

                        {/* Video Inline Keyframe + HTTP 206 Range Scrubber Preview */}
                        {mod === 'video' && src && (
                          <div className="rounded-2xl bg-[var(--surface-solid)] border border-[var(--border)] p-3 space-y-2.5 max-w-[540px]">
                            <div className="relative aspect-[16/8] rounded-xl bg-[#141923] overflow-hidden">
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
                              <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/15 to-transparent pointer-events-none" />
                              <span className="absolute top-2.5 left-2.5 font-mono text-[11px] font-medium px-2 py-0.5 rounded-full bg-black/65 backdrop-blur-xs text-white tabular-nums pointer-events-none">
                                {isPlaying && clipRange
                                  ? `${formatTime(displaySec)} / ${formatTime(clipRange[1])}`
                                  : (activeKeyframe?.locator ?? sl.locator)}
                              </span>
                              <span className="absolute bottom-2.5 inset-x-3 text-[12px] font-medium text-white truncate pointer-events-none">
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
                                  className="h-7 w-7 rounded-full bg-[var(--accent)] text-white inline-flex items-center justify-center shrink-0 cursor-pointer"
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
                                  className="flex-1 h-1.5 rounded-full bg-[var(--subtle)] overflow-hidden cursor-pointer"
                                >
                                  <div
                                    style={{ width: `${progressPct}%` }}
                                    className="h-full rounded-full bg-[var(--accent)] transition-all duration-150"
                                  />
                                </div>
                                <span className="font-mono text-[11px] text-[var(--ink-muted)] tabular-nums shrink-0">
                                  {formatTime(displaySec)} /{' '}
                                  {formatTime(clipRange[1])}
                                </span>
                              </div>
                            )}
                          </div>
                        )}

                        {/* Audio Inline Waveform + HTTP 206 Range Player */}
                        {mod === 'audio' && clipRange && (
                          <div className="rounded-2xl bg-[var(--surface-solid)] border border-[var(--border)] px-3.5 py-2.5 flex items-center gap-3 max-w-[540px]">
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
                              className="h-8 w-8 rounded-full bg-[var(--accent)] text-white inline-flex items-center justify-center shrink-0 cursor-pointer"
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
                                    className={`flex-1 rounded-full transition-colors ${
                                      lit
                                        ? 'bg-[var(--accent)]'
                                        : 'bg-[var(--ink-muted)]/30'
                                    }`}
                                  />
                                );
                              })}
                            </div>

                            <span className="font-mono text-[11.5px] text-[var(--ink-muted)] tabular-nums shrink-0">
                              {formatTime(displaySec)} /{' '}
                              {formatTime(clipRange[1])}
                            </span>
                          </div>
                        )}

                        {/* PDF Figure / Formula / Page Region Preview */}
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
                            className="rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-3.5 py-2.5 max-w-[68ch] text-[12.5px] text-[var(--ink-secondary)]"
                          >
                            {figureCaption}
                          </div>
                        )}

                        {markdownTable &&
                          renderMarkdownTablePayload(markdownTable, sl.id)}

                        {latexFormula && (
                          <div
                            data-testid={`slice-formula-${sl.id}`}
                            className="rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-3.5 py-2.5 max-w-[68ch] space-y-1"
                          >
                            <span className="block text-[11px] font-medium text-[var(--ink-muted)]">
                              {isEn ? 'LaTeX Formula' : 'LaTeX 公式'}
                            </span>
                            <code className="block font-mono text-[13px] text-[var(--ink)] whitespace-pre-wrap break-words">
                              {latexFormula}
                            </code>
                          </div>
                        )}

                        {sl.rawQuote && (
                          <p className="text-[13.5px] text-[var(--ink)] leading-relaxed max-w-[68ch]">
                            {renderHighlightedQuote(
                              sl.rawQuote,
                              sl.highlightSpan,
                            )}
                          </p>
                        )}

                        <p className="text-[12px] text-[var(--ink-muted)] leading-relaxed max-w-[68ch]">
                          {sl.boundary}
                        </p>

                        {onToggleSliceFocus && (
                          <div>
                            <button
                              type="button"
                              onClick={() => onToggleSliceFocus(sl.id)}
                              className="text-[11.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--accent)] cursor-pointer"
                            >
                              {sl.focused
                                ? isEn
                                  ? 'Exclude slice from current scope'
                                  : '从当前范围中排除此切片'
                                : isEn
                                  ? 'Include slice in current scope'
                                  : '将此切片纳入当前范围'}
                            </button>
                          </div>
                        )}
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
