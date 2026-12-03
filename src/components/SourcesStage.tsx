import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Pause,
  Play,
  Volume2,
  X,
} from 'lucide-react';
import {
  formatShortSourceName,
  formatSliceSpot,
  SLICE_FOCUS_THEMES,
  type DataSlice,
  type ProjectSource,
  type ProjectThemeItem,
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
import { computeSliceDistribution } from '../domain/distribution';
import type { CurateFilterPatch } from '../domain/workspace';
import { useMediaSegmentPlayer } from '../hooks/useMediaSegmentPlayer';
import { MODALITY_BAR_STYLE, SliceDistributionChart } from './SliceDistributionChart';

export interface SourcesStageProps {
  projectId?: string;
  sources: ProjectSource[];
  slices: DataSlice[];
  highlightedSliceId: string | null;
  sourceFilterId: string | null;
  modalityFilter: SourceModality | null;
  signalFilterId: string | null;
  activeSliceTheme: SliceFocusThemeId;
  activeThemeSlug?: string;
  projectThemes?: ReadonlyArray<ProjectThemeItem>;
  onUpdateFilters: (patch: CurateFilterPatch) => void;
  onResetFilters: () => void;
  onToggleSliceFocus?: (sliceId: string) => void;
  onToggleSourceInclusion?: (sourceId: string) => void;
}

const MODALITY_FILTER_ORDER: ReadonlyArray<SourceModality> = [
  'document',
  'audio',
  'image',
  'video',
];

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
  signalFilterId,
  activeSliceTheme,
  activeThemeSlug,
  projectThemes,
  onUpdateFilters,
  onResetFilters,
  onToggleSliceFocus,
}: SourcesStageProps) {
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
    if (!projectThemes || projectThemes.length === 0) return undefined;
    const known = new Set<string>();
    for (const t of projectThemes) {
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
    return extras.length > 0 ? [...projectThemes, ...extras] : projectThemes;
  }, [projectThemes, slices]);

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
    const fromPreset = SLICE_FOCUS_THEMES.find(
      (t) => t.id === effectiveThemeSlug,
    );
    if (fromPreset) {
      return { id: fromPreset.id, label: fromPreset.label };
    }
    return { id: effectiveThemeSlug, label: effectiveThemeSlug };
  }, [effectiveThemeSlug, effectiveProjectThemes, projectThemes]);

  const activeFilterCount =
    (selectedSource ? 1 : 0) +
    (modalityFilter ? 1 : 0) +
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
            Curate
          </h1>
          <span className="text-[13px] text-[var(--ink-muted)] tabular-nums">
            {isScopedSubset
              ? `${inScopeCount} of ${slices.length} slices`
              : `${slices.length} slices`}
          </span>
        </div>

        {/* Modality Segmented Track (doubles as subtle color key) */}
        <div
          role="group"
          aria-label="Filter by Modality"
          className="inline-flex flex-wrap items-center gap-0.5 p-1 rounded-full lg-track"
        >
          <button
            type="button"
            aria-pressed={modalityFilter === null}
            onClick={() => {
              setExpandedSliceId(null);
              onUpdateFilters({ modalityFilter: null });
            }}
            className={`min-h-[28px] px-3 rounded-full text-[12px] transition-all cursor-pointer ${
              modalityFilter === null
                ? 'lg-pill-active font-semibold'
                : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
            }`}
          >
            All
          </button>

          {MODALITY_FILTER_ORDER.map((mod) => {
            const active = modalityFilter === mod;
            return (
              <button
                key={mod}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setExpandedSliceId(null);
                  onUpdateFilters({ modalityFilter: active ? null : mod });
                }}
                className={`min-h-[28px] px-2.5 rounded-full inline-flex items-center gap-1.5 text-[12px] whitespace-nowrap transition-all cursor-pointer ${
                  active
                    ? 'lg-pill-active font-semibold'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${MODALITY_BAR_STYLE[mod].fillClass}`}
                />
                <span>{MODALITY_BAR_STYLE[mod].label}</span>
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
        aria-label="Curated Slices"
        className="lg-card rounded-[24px] overflow-hidden"
      >
        {/* Active Filter Strip ONLY appears when filtered or custom-scoped (zero clutter in resting state) */}
        {isScopedSubset && (
          <div className="px-5 py-2.5 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="lg-eyebrow mr-1">Filtered</span>

              {selectedSource && (
                <button
                  type="button"
                  onClick={() => onUpdateFilters({ sourceFilterId: null })}
                  aria-label={`Remove file filter ${selectedSource.title}`}
                  className="lg-btn inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[var(--ink)] text-[11.5px] font-medium cursor-pointer"
                >
                  <span>{formatShortSourceName(selectedSource.title)}</span>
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
                  aria-label={`Remove modality filter ${MODALITY_BAR_STYLE[modalityFilter].label}`}
                  className="lg-btn inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[var(--ink)] text-[11.5px] font-medium cursor-pointer"
                >
                  <span
                    aria-hidden="true"
                    className={`w-1.5 h-1.5 rounded-full ${MODALITY_BAR_STYLE[modalityFilter].fillClass}`}
                  />
                  <span>{MODALITY_BAR_STYLE[modalityFilter].label}</span>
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
                  aria-label={`Remove cue filter ${selectedSignalCluster.label}`}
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
                  aria-label={`Remove theme filter ${selectedThemeMeta.label}`}
                  className="lg-btn inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[var(--accent)] text-[11.5px] font-medium cursor-pointer"
                >
                  <span>{selectedThemeMeta.label}</span>
                  <X className="w-3 h-3" aria-hidden="true" />
                </button>
              )}

              {activeFilterCount === 0 && inScopeCount < slices.length && (
                <span className="lg-btn inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[var(--accent)] text-[11.5px] font-medium">
                  Semantic / Custom Scope ({inScopeCount}/{slices.length})
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                player.stop();
                onResetFilters();
              }}
              className="text-[12px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
            >
              Reset
            </button>
          </div>
        )}

        {visibleSlices.length === 0 ? (
          <div className="px-5 py-10 text-center space-y-3">
            <p className="text-[13.5px] text-[var(--ink-muted)]">
              No slices match this filter combination.
            </p>
            <button
              type="button"
              onClick={() => {
                player.stop();
                onResetFilters();
              }}
              className="lg-btn px-4 py-1.5 rounded-full text-[12.5px] font-medium text-[var(--accent)] cursor-pointer"
            >
              Reset filters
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
              const spotLabel = formatSliceSpot(sl, src);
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

              return (
                <article
                  key={sl.id}
                  id={`curated-slice-${sl.id}`}
                  className={`px-5 py-3.5 transition-colors ${
                    isHighlighted
                      ? 'bg-[var(--accent)]/6'
                      : 'hover:bg-[var(--subtle)]/55'
                  }`}
                >
                  {/* Clean Vertical Reading Axis: Insight Headline FIRST on left, Source Spot muted on right */}
                  <button
                    type="button"
                    onClick={() => setExpandedSliceId(isExp ? null : sl.id)}
                    aria-expanded={isExp}
                    className="w-full flex items-center justify-between gap-4 text-left cursor-pointer group"
                  >
                    <div className="min-w-0 flex items-center gap-3">
                      <span
                        aria-hidden="true"
                        title={MODALITY_BAR_STYLE[mod].label}
                        className={`w-2 h-2 rounded-full shrink-0 ${MODALITY_BAR_STYLE[mod].fillClass}`}
                      />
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
                      <span className="hidden sm:inline text-[12px] text-[var(--ink-muted)] tabular-nums">
                        {spotLabel}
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
                    className="fn-accordion"
                    data-open={isExp ? 'true' : 'false'}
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
                                  aria-label={`${isPlaying ? 'Pause' : 'Play'} video clip`}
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
                                  aria-label="Seek video segment"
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
                              aria-label={`${isPlaying ? 'Pause' : 'Play'} audio clip`}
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
                              aria-label="Seek audio segment"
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

                        {markdownTable &&
                          renderMarkdownTablePayload(markdownTable, sl.id)}

                        {latexFormula && (
                          <div
                            data-testid={`slice-formula-${sl.id}`}
                            className="rounded-xl border border-[var(--border)] bg-[var(--surface-solid)] px-3.5 py-2 max-w-[68ch] font-mono text-[12.5px] text-[var(--ink)]"
                          >
                            {latexFormula}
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
                                ? 'Exclude slice from scope'
                                : 'Include slice in scope'}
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
