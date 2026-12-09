import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Image as ImageIcon,
  Pause,
  Play,
  RefreshCw,
  Search,
  SlidersHorizontal,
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
import { BreadcrumbDrillBar, type BreadcrumbNode } from './BreadcrumbDrillBar';
import { ModalityVisualIcon } from './ModalityVisualIcon';
import { PdfAnchorPreview } from './PdfAnchorPreview';
import { MODALITY_BAR_STYLE, getThemeAccentDotClass } from './SliceDistributionChart';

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

const CASE04_THEME_TAKEAWAY_ZH: Record<Exclude<SliceFocusThemeId, 'all'>, string> = {
  contradiction: '6 月 12 日维修结单声明 vs. 6 月 16–18 日夜间持续熄灯',
  mobility: '行人夜间避开东巷并绕行至南街商业路段',
  hardware: '#07 号路灯与 R-04 壁挂继电箱物理运行状态',
};

const CASE04_THEME_TAKEAWAY_EN: Record<Exclude<SliceFocusThemeId, 'all'>, string> = {
  contradiction: 'Jun 12 repair closure claim vs. Jun 16–18 persistent nighttime blackout',
  mobility: 'Pedestrians avoid East Alley after 21:00 and detour via South Street',
  hardware: 'Physical diagnostics across Streetlamp #07 and R-04 Relay Cabinet',
};

function getParserProvenanceLabel(sl: DataSlice, isEn: boolean): string | null {
  const raw =
    typeof sl.structuredPayload?.parserMode === 'string' &&
    sl.structuredPayload.parserMode.trim().length > 0
      ? sl.structuredPayload.parserMode.trim()
      : typeof sl.structuredPayload?.parserProvenance === 'string'
        ? sl.structuredPayload.parserProvenance.trim()
        : '';
  if (!raw) return null;
  if (raw === 'pp_structure_v3_docker') return 'PP-StructureV3 Docker';
  if (raw === 'pp_structure_v3_gpu') {
    return isEn ? 'PP-StructureV3 GPU' : 'PP-StructureV3 GPU 加速';
  }
  if (raw === 'pp_structure_v3_remote') {
    return isEn ? 'PP-StructureV3 Remote' : 'PP-StructureV3 远程 GPU';
  }
  if (raw === 'local_vlm_openai') {
    return isEn ? 'Local VLM' : '本机视觉模型';
  }
  if (raw === 'host_cli_vision') {
    return isEn ? 'Host CLI Vision' : '宿主机 CLI 视觉';
  }
  if (raw === 'builtin_local') {
    return isEn ? 'Local Parser' : '本地解析器';
  }
  if (raw === 'hybrid_vlm') {
    return isEn ? 'Hybrid VLM' : '混合视觉解析';
  }
  return raw;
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
  const [drilledSliceId, setDrilledSliceId] = useState<string | null>(
    highlightedSliceId,
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [themesDrawerOpen, setThemesDrawerOpen] = useState(false);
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
    setDrilledSliceId(highlightedSliceId);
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

  const themeLookup = useMemo(() => {
    const map = new Map<string, ProjectThemeItem>();
    for (const t of effectiveProjectThemes ?? projectThemes ?? []) {
      if (t.slug) map.set(t.slug, t);
      if (t.id) map.set(t.id, t);
    }
    return map;
  }, [effectiveProjectThemes, projectThemes]);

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

  const categoryCounts = useMemo(
    () => computeStage01CategoryCounts(slices, sources, sourceFilterId),
    [slices, sources, sourceFilterId],
  );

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

  const drilledSlice = useMemo(
    () =>
      drilledSliceId
        ? (slices.find((s) => s.id === drilledSliceId) ?? null)
        : null,
    [drilledSliceId, slices],
  );

  const drilledSliceIdx = useMemo(
    () =>
      drilledSlice
        ? visibleSlices.findIndex((s) => s.id === drilledSlice.id)
        : -1,
    [drilledSlice, visibleSlices],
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
        <mark className="bg-[#EBF1F5] text-[#1C1B18] border-b border-[#2C5877] px-1 rounded-[2px]">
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

  const getSliceCategoryMetaLabel = (
    sl: DataSlice,
    sliceCategory: SliceContentCategory,
  ) =>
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

  // Breadcrumb path: 线索整理 > [全部文献 / 当前文献] > [模态筛选] > [主题筛选] > [单条切片详情]
  const breadcrumbItems = useMemo<BreadcrumbNode[]>(() => {
    const nodes: BreadcrumbNode[] = [
      {
        id: 'root',
        label: isEn ? 'Data Curation' : '线索整理',
        onSelect: () => {
          player.stop();
          setDrilledSliceId(null);
          setSearchQuery('');
          onResetFilters();
        },
      },
    ];

    if (selectedSource) {
      nodes.push({
        id: `src-${selectedSource.id}`,
        label: formatShortSourceNameForLocale(
          selectedSource.id,
          locale,
          selectedSource.title,
        ),
        onSelect: () => {
          setDrilledSliceId(null);
          onUpdateFilters({
            contentCategoryFilter: null,
            modalityFilter: null,
            signalFilterId: null,
            themeFilter: 'all',
          });
        },
      });
    } else if (
      contentCategoryFilter ||
      modalityFilter ||
      selectedThemeMeta ||
      selectedSignalCluster ||
      drilledSlice
    ) {
      nodes.push({
        id: 'all-sources',
        label: isEn ? 'All Sources' : '全部文献',
        onSelect: () => {
          setDrilledSliceId(null);
          onUpdateFilters({
            contentCategoryFilter: null,
            modalityFilter: null,
            signalFilterId: null,
            themeFilter: 'all',
          });
        },
      });
    }

    if (contentCategoryFilter) {
      nodes.push({
        id: `cat-${contentCategoryFilter}`,
        label: getSliceContentCategoryLabel(contentCategoryFilter, locale),
        onSelect: () => setDrilledSliceId(null),
      });
    } else if (modalityFilter) {
      nodes.push({
        id: `mod-${modalityFilter}`,
        label: getModalityLabel(modalityFilter, locale),
        onSelect: () => setDrilledSliceId(null),
      });
    }

    if (selectedThemeMeta) {
      nodes.push({
        id: `theme-${selectedThemeMeta.id}`,
        label: selectedThemeMeta.label,
        onSelect: () => setDrilledSliceId(null),
      });
    } else if (selectedSignalCluster) {
      nodes.push({
        id: `cue-${selectedSignalCluster.id}`,
        label: selectedSignalCluster.label,
        onSelect: () => setDrilledSliceId(null),
      });
    }

    if (drilledSlice) {
      nodes.push({
        id: `slice-${drilledSlice.id}`,
        label: drilledSlice.headline,
      });
    }

    return nodes;
  }, [
    isEn,
    locale,
    selectedSource,
    contentCategoryFilter,
    modalityFilter,
    selectedThemeMeta,
    selectedSignalCluster,
    drilledSlice,
    onResetFilters,
    onUpdateFilters,
    player,
  ]);

  const drillViewKey = drilledSlice
    ? `detail-${drilledSlice.id}`
    : `list-${sourceFilterId ?? 'all'}-${contentCategoryFilter ?? modalityFilter ?? 'all'}-${selectedThemeMeta?.id ?? 'all'}`;

  const renderDrilledSliceDetail = (sl: DataSlice) => {
    const src = sourceMap.get(sl.sourceId);
    const mod: SourceModality = src?.modality ?? 'document';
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
    const parserProvenanceLabel = getParserProvenanceLabel(sl, isEn);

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
    const sliceCategoryMetaLabel = getSliceCategoryMetaLabel(sl, sliceCategory);
    const prevSlice =
      drilledSliceIdx > 0 ? visibleSlices[drilledSliceIdx - 1]! : null;
    const nextSlice =
      drilledSliceIdx >= 0 && drilledSliceIdx + 1 < visibleSlices.length
        ? visibleSlices[drilledSliceIdx + 1]!
        : null;

    return (
      <article
        id={`curated-slice-${sl.id}`}
        data-testid={`slice-detail-view-${sl.id}`}
        data-slice-category={sliceCategory}
        className="px-2 md:px-4 py-2 space-y-4"
      >
        {/* In-Card Drill Detail Header Toolbar (Back / Prev / Next) */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#ECE7DC]">
          <button
            type="button"
            data-testid="slice-detail-back-btn"
            onClick={() => setDrilledSliceId(null)}
            className="h-[30px] px-2.5 rounded-[8px] bg-[#F3F1EC] hover:bg-[#E6E2D9] text-[12.5px] font-medium text-[#1C1B18] inline-flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5 text-[#6B665E]" aria-hidden="true" />
            <span>{isEn ? 'Back to slices' : '返回切片列表'}</span>
          </button>

          <div className="flex items-center gap-1.5 shrink-0">
            {drilledSliceIdx >= 0 && (
              <span className="font-mono text-[11.5px] text-[#6B665E] tabular-nums mr-1">
                {drilledSliceIdx + 1} / {visibleSlices.length}
              </span>
            )}
            <button
              type="button"
              data-testid="slice-detail-prev-btn"
              disabled={!prevSlice}
              onClick={() => prevSlice && setDrilledSliceId(prevSlice.id)}
              aria-label={isEn ? 'Previous slice' : '上一条切片'}
              className="h-[28px] px-2 rounded-[7px] border border-[#E5DFD3] bg-[#FBFAF7] hover:bg-[#F3F1EC] disabled:opacity-40 text-[12px] font-medium text-[#1C1B18] inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{isEn ? 'Prev' : '上一条'}</span>
            </button>
            <button
              type="button"
              data-testid="slice-detail-next-btn"
              disabled={!nextSlice}
              onClick={() => nextSlice && setDrilledSliceId(nextSlice.id)}
              aria-label={isEn ? 'Next slice' : '下一条切片'}
              className="h-[28px] px-2 rounded-[7px] border border-[#E5DFD3] bg-[#FBFAF7] hover:bg-[#F3F1EC] disabled:opacity-40 text-[12px] font-medium text-[#1C1B18] inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <span>{isEn ? 'Next' : '下一条'}</span>
              <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Slice Detail Title & Location Metadata */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2 text-[12px] text-[#6B665E]">
            <span className="px-2 py-0.5 rounded-[6px] bg-[#F3F1EC] font-medium text-[#1C1B18]">
              {sliceCategoryMetaLabel}
            </span>
            <span className="font-mono">{sl.id}</span>
            <span aria-hidden="true">·</span>
            <span>{spotLabel}</span>
          </div>
          <h2 className="text-[18px] md:text-[20px] font-semibold tracking-[-0.02em] text-[#1C1B18] leading-snug">
            {sl.headline}
          </h2>
        </div>

        {/* Photo Inline Bounding Box Preview */}
        {mod === 'image' && src && (
          <div className="rounded-[12px] bg-[#F3F1EC]/55 border border-[#E5DFD3] p-3 space-y-2 max-w-[580px]">
            <div className="flex items-center justify-between gap-2 text-[12.5px]">
              <span className="font-medium text-[#1C1B18] truncate">
                {src.title}
              </span>
              <span className="font-mono text-[11.5px] text-[#6B665E] shrink-0">
                {src.dateRecorded}
              </span>
            </div>
            <div className="relative w-full max-h-[260px] rounded-[8px] overflow-hidden bg-[#1D2530]">
              {!hasFailedImage(src.id) && resolvedImgUrl ? (
                <img
                  src={resolvedImgUrl}
                  alt={src.title}
                  referrerPolicy="no-referrer"
                  onError={() => markFailedImage(src.id)}
                  className="w-full max-h-[260px] object-cover block"
                />
              ) : (
                <div className="aspect-video flex items-center justify-center gap-2 text-white/80 bg-[#1D2530] p-6">
                  <ImageIcon className="w-5 h-5" aria-hidden="true" />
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
                <span className="font-medium text-[#1C1B18]">
                  {activeRegion.label}:
                </span>{' '}
                {activeRegion.caption}
              </p>
            )}
          </div>
        )}

        {/* Video Inline Keyframe + HTTP 206 Range Scrubber Preview */}
        {mod === 'video' && src && (
          <div className="rounded-[12px] bg-[#F3F1EC]/55 border border-[#E5DFD3] p-3 space-y-2.5 max-w-[580px]">
            <div className="relative aspect-[16/8] rounded-[8px] bg-[#1D2530] overflow-hidden">
              {sliceMediaUrl ? (
                <video
                  ref={player.getMediaRefCallback(sl.id)}
                  src={sliceMediaUrl}
                  poster={src.imageUrl ?? undefined}
                  playsInline
                  preload="metadata"
                  onError={() => player.markMediaElementError(src.id, sl, src)}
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
                    <Pause className="w-3 h-3" aria-hidden="true" />
                  ) : (
                    <Play className="w-3 h-3 ml-0.5" aria-hidden="true" />
                  )}
                </button>
                <div
                  role="slider"
                  aria-label={
                    isEn ? 'Scrub video clip progress' : '拖动视频片段进度'
                  }
                  aria-valuemin={clipRange[0]}
                  aria-valuemax={clipRange[1]}
                  aria-valuenow={Math.round(displaySec)}
                  tabIndex={0}
                  onClick={(e) => handleTrackClickSeek(e, sl, src, clipRange)}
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
                <span className="font-mono text-[11px] text-[#6B665E] tabular-nums shrink-0">
                  {formatTime(displaySec)} / {formatTime(clipRange[1])}
                </span>
              </div>
            )}
          </div>
        )}

        {/* Audio Inline Waveform + HTTP 206 Range Player */}
        {mod === 'audio' && clipRange && (
          <div className="rounded-[12px] bg-[#F3F1EC]/55 border border-[#E5DFD3] px-3.5 py-2.5 flex items-center gap-3 max-w-[580px]">
            {sliceMediaUrl && (
              <audio
                ref={player.getMediaRefCallback(sl.id)}
                src={sliceMediaUrl}
                preload="metadata"
                onError={() => src && player.markMediaElementError(src.id, sl, src)}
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
                <Pause className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <Play className="w-3.5 h-3.5 ml-0.5" aria-hidden="true" />
              )}
            </button>

            <div
              role="slider"
              aria-label={isEn ? 'Scrub audio clip progress' : '拖动音频片段进度'}
              aria-valuemin={clipRange[0]}
              aria-valuemax={clipRange[1]}
              aria-valuenow={Math.round(displaySec)}
              tabIndex={0}
              onClick={(e) => handleTrackClickSeek(e, sl, src, clipRange)}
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
                  35, 60, 45, 78, 52, 68, 84, 42, 62, 74, 48, 58, 70, 40, 56, 46,
                ]
              ).map((amp, idx, arr) => {
                const barPct = ((idx + 1) / arr.length) * 100;
                const lit = isActiveSlice && barPct <= progressPct;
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

            <span className="font-mono text-[11.5px] text-[#6B665E] tabular-nums shrink-0">
              {formatTime(displaySec)} / {formatTime(clipRange[1])}
            </span>
          </div>
        )}

        {/* PDF Figure / Formula / Page Region Blue-Box Anchor Preview */}
        {isPdfBlobBacked && src && projectId && sl.pageNo && (
          <PdfAnchorPreview
            projectId={projectId}
            sourceId={src.id}
            sliceId={sl.id}
            sourceTitle={src.title}
            pageNo={sl.pageNo}
            locator={sl.locator}
            anchorKind={sl.anchorKind}
            bbox={sl.bbox}
            figureCaption={sl.anchorKind === 'figure' ? figureCaption : null}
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
            className="rounded-[10px] border border-[#E5DFD3] bg-[#F3F1EC] px-3.5 py-2.5 max-w-[68ch] text-[13px] text-[#3D4654]"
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
          <p className="text-[15.5px] text-[#1C1B18] leading-[1.7] max-w-[68ch]">
            {renderHighlightedQuote(sl.rawQuote, sl.highlightSpan)}
          </p>
        )}

        <p className="text-[13.5px] text-[#6B665E] leading-[1.6] max-w-[68ch]">
          <InlineAcademicText text={sl.boundary} />
        </p>

        {/* Slice Detail Metadata & Scope Action */}
        <div className="pt-3 border-t border-[#ECE7DC] flex flex-wrap items-center justify-between gap-2 text-[12px] text-[#6B665E]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[11.5px]">{sl.id}</span>
            {parserProvenanceLabel && (
              <span
                data-testid={`slice-parser-provenance-${sl.id}`}
                className="inline-flex items-center px-2 py-0.5 rounded-[5px] border border-[#E5DFD3] bg-[#F3F1EC] text-[11px] font-mono text-[#3D4654]"
              >
                {parserProvenanceLabel}
              </span>
            )}
          </div>

          {onToggleSliceFocus && (
            <button
              type="button"
              onClick={() => onToggleSliceFocus(sl.id)}
              className="text-[12px] font-medium text-[#6B665E] hover:text-[#2C5877] cursor-pointer"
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
      </article>
    );
  };

  return (
    <div
      data-testid="data-curation-tab"
      className="flex-1 lg:h-full min-h-0 fn-paper-card rounded-[16px] bg-[#FBFAF7] border border-[#E5DFD3] flex flex-col overflow-hidden"
    >
      {/* Card Top Bar (shrink-0): Breadcrumb Path + Search / Actions */}
      <BreadcrumbDrillBar
        stageStep="01"
        testId="sources-breadcrumb-bar"
        items={breadcrumbItems}
        rightSlot={
          <>
            {selectedSource?.hasBlob && onResliceSource && (
              <button
                type="button"
                data-testid="reslice-selected-source-btn"
                disabled={Boolean(reslicingSourceId)}
                onClick={() => onResliceSource(selectedSource.id)}
                className="h-[30px] px-2.5 rounded-[8px] border border-[#E5DFD3] bg-[#FBFAF7] hover:bg-[#F3F1EC] text-[12px] font-medium text-[#2C5877] disabled:opacity-45 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
              >
                <RefreshCw
                  className={`w-3 h-3 shrink-0 ${
                    reslicingSourceId === selectedSource.id ? 'animate-spin' : ''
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

            <div className="relative w-[190px] sm:w-[230px]">
              <Search
                className="w-3.5 h-3.5 text-[#6B665E] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                aria-hidden="true"
              />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => {
                  setDrilledSliceId(null);
                  setSearchQuery(e.target.value);
                }}
                data-testid="slice-keyword-search"
                placeholder={
                  isEn ? 'Search slices, formulas…' : '搜索切片标题、正文、公式…'
                }
                aria-label={isEn ? 'Search slices' : '关键词搜索切片'}
                className="w-full h-[30px] pl-8 pr-7 rounded-[8px] border border-transparent bg-[#F3F1EC] text-[12.5px] text-[#1C1B18] placeholder:text-[#6B665E] focus:border-[#2C5877] focus:bg-[#FBFAF7] focus:outline-none transition-colors"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label={isEn ? 'Clear search' : '清空搜索'}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[#6B665E] hover:text-[#1C1B18] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </div>

            {isScopedSubset && (
              <button
                type="button"
                onClick={() => {
                  player.stop();
                  setDrilledSliceId(null);
                  setSearchQuery('');
                  onResetFilters();
                }}
                className="text-[12px] font-medium text-[#2C5877] hover:underline whitespace-nowrap shrink-0 cursor-pointer px-1"
              >
                {isEn ? 'Reset' : '重置'}
              </button>
            )}
          </>
        }
      />

      {/* Flat Modality / Data-Type Filter Strip + Borderless Inline Theme/Cue Filter Drawer (shrink-0) */}
      <div className="px-4 py-2 border-b border-[#ECE7DC] shrink-0 bg-[#FBFAF7] space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="group"
            data-testid="slice-content-category-track"
            aria-label={isEn ? 'Filter by data type' : '按数据类型筛选'}
            className="inline-flex flex-wrap items-center gap-1"
          >
            <button
              type="button"
              data-testid="slice-category-tab-all"
              aria-pressed={contentCategoryFilter === null && modalityFilter === null}
              onClick={() => {
                setDrilledSliceId(null);
                onUpdateFilters({
                  contentCategoryFilter: null,
                  modalityFilter: null,
                });
              }}
              className={`h-[28px] px-2.5 rounded-[8px] inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                contentCategoryFilter === null && modalityFilter === null
                  ? 'bg-[#F3F1EC] text-[#1C1B18] font-semibold'
                  : 'text-[#6B665E] hover:text-[#1C1B18] hover:bg-[#F3F1EC]/60 font-medium'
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
                    setDrilledSliceId(null);
                    onUpdateFilters({
                      contentCategoryFilter: active ? null : cat,
                    });
                  }}
                  className={`h-[28px] px-2.5 rounded-[8px] inline-flex items-center gap-1.5 text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    active
                      ? 'bg-[#F3F1EC] text-[#1C1B18] font-semibold'
                      : 'text-[#6B665E] hover:text-[#1C1B18] hover:bg-[#F3F1EC]/60 font-medium'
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

          <button
            type="button"
            data-testid="toggle-themes-cues-drawer"
            aria-expanded={themesDrawerOpen}
            onClick={() => setThemesDrawerOpen((prev) => !prev)}
            className={`h-[28px] px-2.5 rounded-[8px] text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 ${
              themesDrawerOpen || selectedThemeMeta || selectedSignalCluster
                ? 'bg-[#EBF1F5] text-[#2C5877]'
                : 'text-[#6B665E] hover:text-[#1C1B18] hover:bg-[#F3F1EC]'
            }`}
          >
            <SlidersHorizontal className="w-3 h-3" aria-hidden="true" />
            <span>
              {selectedThemeMeta
                ? selectedThemeMeta.label
                : selectedSignalCluster
                  ? selectedSignalCluster.label
                  : isEn
                    ? 'Themes & Cues'
                    : '主题与线索'}
            </span>
          </button>
        </div>

        {/* Clean Borderless Inline Accordion for Themes & High-Frequency Cues (Zero Bento Card Stacking) */}
        <div
          className="fn-accordion"
          data-open={themesDrawerOpen ? 'true' : 'false'}
          aria-hidden={!themesDrawerOpen}
        >
          <div className="fn-accordion-inner">
            <div className="pt-2 border-t border-[#ECE7DC] space-y-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11.5px] font-medium text-[#6B665E] mr-1">
                  {isEn ? 'Themes' : '主题'}:
                </span>
                {themeDistribution.items.map((item) => {
                  const resolvedSlug = item.themeSlug ?? item.themeId ?? item.id;
                  const themeMeta =
                    (resolvedSlug ? themeLookup.get(resolvedSlug) : undefined) ??
                    (item.themeId ? themeLookup.get(item.themeId) : undefined) ??
                    themeLookup.get(item.id);
                  const displayLabel = themeMeta?.label || item.label;
                  const selected =
                    effectiveThemeSlug !== 'all' &&
                    ((Boolean(resolvedSlug) && effectiveThemeSlug === resolvedSlug) ||
                      (Boolean(item.themeId) && effectiveThemeSlug === item.themeId) ||
                      effectiveThemeSlug === item.id ||
                      (themeMeta !== undefined &&
                        (effectiveThemeSlug === themeMeta.id ||
                          effectiveThemeSlug === themeMeta.slug)));
                  const fallbackTakeaway =
                    resolvedSlug === 'contradiction' ||
                    resolvedSlug === 'mobility' ||
                    resolvedSlug === 'hardware'
                      ? isEn
                        ? CASE04_THEME_TAKEAWAY_EN[resolvedSlug]
                        : CASE04_THEME_TAKEAWAY_ZH[resolvedSlug]
                      : '';
                  const takeaway =
                    themeMeta?.takeaway ||
                    item.takeaway ||
                    fallbackTakeaway ||
                    themeMeta?.description ||
                    item.description ||
                    '';
                  const dotClass = getThemeAccentDotClass(resolvedSlug || item.id);

                  return (
                    <button
                      key={`theme-filter-${item.id}`}
                      type="button"
                      aria-pressed={selected}
                      aria-label={
                        isEn
                          ? `Filter by theme "${displayLabel}": ${item.totalCount} of ${themeDistribution.poolSize} slices`
                          : `按主题“${displayLabel}”筛选：${item.totalCount} / ${themeDistribution.poolSize} 条切片`
                      }
                      title={takeaway || displayLabel}
                      onClick={() => {
                        if (!resolvedSlug) return;
                        setDrilledSliceId(null);
                        onUpdateFilters({
                          themeFilter: selected ? 'all' : resolvedSlug,
                        });
                      }}
                      className={`h-[26px] px-2.5 rounded-[7px] inline-flex items-center gap-1.5 text-[12px] transition-colors cursor-pointer ${
                        selected
                          ? 'bg-[#EBF1F5] text-[#2C5877] font-semibold'
                          : 'bg-[#F3F1EC] text-[#6B665E] hover:text-[#1C1B18]'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${dotClass}`}
                      />
                      <span>{displayLabel}</span>
                      <span className="font-mono text-[10.5px] opacity-75 tabular-nums">
                        {item.focusedCount}/{item.totalCount}
                      </span>
                    </button>
                  );
                })}
              </div>

              {signalDistribution.items.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11.5px] font-medium text-[#6B665E] mr-1">
                    {isEn ? 'High-Frequency Cues' : '高频线索'}:
                  </span>
                  {signalDistribution.items.map((item) => {
                    const selected = signalFilterId === item.id;
                    return (
                      <button
                        key={`cue-filter-${item.id}`}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => {
                          setDrilledSliceId(null);
                          onUpdateFilters({
                            signalFilterId: selected ? null : item.id,
                          });
                        }}
                        className={`h-[25px] px-2 rounded-[7px] inline-flex items-center gap-1.5 text-[11.5px] transition-colors cursor-pointer ${
                          selected
                            ? 'bg-[#EBF1F5] text-[#2C5877] font-semibold'
                            : 'bg-[#F3F1EC]/80 text-[#6B665E] hover:text-[#1C1B18]'
                        }`}
                      >
                        <span>{item.label}</span>
                        <span className="font-mono text-[10.5px] opacity-75 tabular-nums">
                          {item.totalCount}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Silent pool of <audio> elements for blob-backed audio sources when viewing list or another slice */}
      {visibleSlices.map((sl) => {
        if (drilledSlice?.id === sl.id) return null;
        const src = sourceMap.get(sl.sourceId);
        if (!src || src.modality !== 'audio') return null;
        const sliceMediaUrl = player.getSliceMediaUrl(src);
        if (!sliceMediaUrl) return null;
        return (
          <audio
            key={`audio-pool-${sl.id}`}
            ref={player.getMediaRefCallback(sl.id)}
            src={sliceMediaUrl}
            preload="none"
            className="sr-only"
            data-testid={`slice-audio-${sl.id}`}
          />
        );
      })}

      {/* Silent sr-only provenance pool for non-drilled slices so SSR/accessibility queries inspect parser provenance without cluttering Video 1 single-line rows */}
      {visibleSlices.map((sl) => {
        if (drilledSlice?.id === sl.id) return null;
        const provenanceLabel = getParserProvenanceLabel(sl, isEn);
        if (!provenanceLabel) return null;
        return (
          <span
            key={`provenance-pool-${sl.id}`}
            data-testid={`slice-parser-provenance-${sl.id}`}
            aria-hidden="true"
            className="sr-only"
          >
            {provenanceLabel}
          </span>
        );
      })}

      {/* Scrollable Inner Area (flex-1 min-h-0 overflow-y-auto fn-scroll) */}
      <div className="flex-1 min-h-0 overflow-y-auto fn-scroll px-3 py-2.5">
        <div key={drillViewKey} className="fn-drill-stage">
          {drilledSlice ? (
            renderDrilledSliceDetail(drilledSlice)
          ) : visibleSlices.length === 0 ? (
            <div
              data-testid="slices-empty-filter-state"
              className="px-5 py-12 text-center space-y-3"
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
                  className="lg-btn-primary h-[34px] px-4 rounded-[8px] text-[13px] font-medium cursor-pointer"
                >
                  {isEn
                    ? `Reset Filters & View All (${slices.length})`
                    : `一键重置筛选并查看全部（${slices.length} 条）`}
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-0.5" role="list" aria-label={isEn ? 'Curated Slices' : '已整理切片'}>
              {visibleSlices.map((sl) => {
                const src = sourceMap.get(sl.sourceId);
                const mod: SourceModality = src?.modality ?? 'document';
                const isHighlighted = highlightedSliceId === sl.id;
                const spotLabel = formatSliceSpotForLocale(sl, src, locale);
                const sliceCategory = classifySliceForStage01(sl, src);
                const clipRange = sl.audioRangeSec ?? sl.videoRangeSec;
                const isPlaying = player.isSlicePlaying(sl.id);
                const rowImgThumb =
                  (mod === 'image' || mod === 'video') && src?.imageUrl
                    ? src.imageUrl
                    : null;
                const compactLocator = sl.pageNo
                  ? `p.${sl.pageNo}`
                  : sl.locator || spotLabel;

                return (
                  <div
                    key={sl.id}
                    id={`curated-slice-${sl.id}`}
                    role="listitem"
                    data-slice-category={sliceCategory}
                  >
                    <button
                      type="button"
                      data-testid={`slice-drill-row-${sl.id}`}
                      onClick={() => setDrilledSliceId(sl.id)}
                      className={`w-full min-h-[48px] px-3 py-2 rounded-[11px] flex items-center justify-between gap-3 text-left transition-colors cursor-pointer group ${
                        isHighlighted
                          ? 'bg-[#EBF1F5]/75'
                          : 'bg-transparent hover:bg-[#F3F1EC]'
                      }`}
                    >
                      <div className="min-w-0 flex items-center gap-3 flex-1">
                        <span className="w-7 h-7 rounded-[8px] bg-[#F3F1EC] border border-[#E5DFD3] flex items-center justify-center shrink-0 overflow-hidden">
                          {rowImgThumb && !hasFailedImage(src!.id) ? (
                            <img
                              src={rowImgThumb}
                              alt=""
                              className="w-full h-full object-cover"
                              onError={() => markFailedImage(src!.id)}
                            />
                          ) : (
                            <ModalityVisualIcon kind={mod} size="xs" decorative />
                          )}
                        </span>
                        <span className="text-[14px] font-medium text-[#1C1B18] group-hover:text-[#2C5877] transition-colors truncate">
                          {sl.headline}
                        </span>
                        {clipRange && isPlaying && (
                          <span className="font-mono text-[11px] text-[#2C5877] inline-flex items-center gap-1 shrink-0 tabular-nums">
                            <Volume2 className="w-3 h-3" aria-hidden="true" />
                            <span>{MODALITY_BAR_STYLE[mod].shortLabel}</span>
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <span className="font-mono text-[12px] text-[#6B665E] tabular-nums">
                          {compactLocator}
                        </span>
                        <ChevronRight
                          className="w-4 h-4 text-[#6B665E]/55 group-hover:text-[#1C1B18] transition-colors shrink-0"
                          aria-hidden="true"
                        />
                      </div>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Quiet Statistical Footnote Bar (shrink-0) */}
      <div
        data-testid="sources-card-footer"
        className="px-4 py-2.5 border-t border-[#ECE7DC] bg-[#FBFAF7] flex flex-wrap items-center justify-between gap-2 text-[12px] text-[#6B665E] shrink-0"
      >
        <span className="tabular-nums font-mono">
          {drilledSlice
            ? isEn
              ? `Inspecting slice ${drilledSlice.id} (${Math.max(1, drilledSliceIdx + 1)} / ${visibleSlices.length})`
              : `正在查看切片 ${drilledSlice.id}（第 ${Math.max(1, drilledSliceIdx + 1)} / ${visibleSlices.length} 条）`
            : isScopedSubset
              ? isEn
                ? `${inScopeCount} / ${slices.length} slices in view`
                : `当前视图 ${inScopeCount} / ${slices.length} 条切片`
              : isEn
                ? `${slices.length} evidence slices`
                : `共 ${slices.length} 条证据切片`}
        </span>
        <span className="font-mono tabular-nums">
          {isEn
            ? `${sources.length} sources · Formula ${categoryCounts.formula} · Table ${categoryCounts.table} · Image ${categoryCounts.image}`
            : `${sources.length} 份文献 · 公式 ${categoryCounts.formula} · 表格 ${categoryCounts.table} · 图片 ${categoryCounts.image}`}
        </span>
      </div>
    </div>
  );
}
