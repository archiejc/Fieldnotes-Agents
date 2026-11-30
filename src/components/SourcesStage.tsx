import { useEffect, useMemo, useRef, useState } from 'react';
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
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
import { computeSliceDistribution } from '../domain/distribution';
import type { CurateFilterPatch } from '../domain/workspace';
import { MODALITY_BAR_STYLE, SliceDistributionChart } from './SliceDistributionChart';

interface SourcesStageProps {
  sources: ProjectSource[];
  slices: DataSlice[];
  highlightedSliceId: string | null;
  sourceFilterId: string | null;
  modalityFilter: SourceModality | null;
  signalFilterId: string | null;
  activeSliceTheme: SliceFocusThemeId;
  onUpdateFilters: (patch: CurateFilterPatch) => void;
  onResetFilters: () => void;
}

const MODALITY_FILTER_ORDER: ReadonlyArray<SourceModality> = [
  'document',
  'audio',
  'image',
  'video',
];

export function SourcesStage({
  sources,
  slices,
  highlightedSliceId,
  sourceFilterId,
  modalityFilter,
  signalFilterId,
  activeSliceTheme,
  onUpdateFilters,
  onResetFilters,
}: SourcesStageProps) {
  const [expandedSliceId, setExpandedSliceId] = useState<string | null>(highlightedSliceId);
  const [playingSliceId, setPlayingSliceId] = useState<string | null>(null);
  const [playheadSec, setPlayheadSec] = useState<number>(0);
  const [failedImageIds, setFailedImageIds] = useState<Record<string, boolean>>({});
  const audioCtxRef = useRef<AudioContext | null>(null);

  const sourceMap = useMemo(() => new Map(sources.map((s) => [s.id, s])), [sources]);

  useEffect(() => {
    if (!highlightedSliceId) return;
    setExpandedSliceId(highlightedSliceId);
    const el = document.getElementById(`curated-slice-${highlightedSliceId}`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [highlightedSliceId]);

  useEffect(() => {
    if (!playingSliceId) return;
    const activeSlice = slices.find((sl) => sl.id === playingSliceId);
    if (!activeSlice) {
      setPlayingSliceId(null);
      return;
    }
    const activeMod = sourceMap.get(activeSlice.sourceId)?.modality;
    const [startSec, endSec] = activeSlice.audioRangeSec ?? activeSlice.videoRangeSec ?? [0, 14];

    const triggerSoftClick = () => {
      if (activeMod === 'video') return;
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;
        if (!audioCtxRef.current) {
          audioCtxRef.current = new AudioCtx();
        }
        const ctx = audioCtxRef.current;
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(320, ctx.currentTime);
        gain.gain.setValueAtTime(0.015, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.06);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.065);
      } catch {
        // Ignore headless audio restrictions
      }
    };

    triggerSoftClick();
    const interval = window.setInterval(() => {
      setPlayheadSec((prev) => {
        if (prev + 1 > endSec) {
          setPlayingSliceId(null);
          return startSec;
        }
        if ((prev + 1 - startSec) % 5 === 0) triggerSoftClick();
        return prev + 1;
      });
    }, 1000);

    return () => window.clearInterval(interval);
  }, [playingSliceId, slices, sourceMap]);

  useEffect(() => {
    return () => {
      audioCtxRef.current?.close().catch(() => {});
    };
  }, []);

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
      }),
    [sources, slices],
  );

  const selectedSource = sourceFilterId ? sourceMap.get(sourceFilterId) ?? null : null;
  const selectedSignalCluster = signalFilterId
    ? signalDistribution.items.find((item) => item.id === signalFilterId) ?? null
    : null;
  const selectedThemeMeta =
    activeSliceTheme !== 'all'
      ? SLICE_FOCUS_THEMES.find((t) => t.id === activeSliceTheme) ?? null
      : null;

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

  const togglePlaySlice = (sl: DataSlice) => {
    const clipRange = sl.audioRangeSec ?? sl.videoRangeSec;
    if (!clipRange) return;
    if (playingSliceId === sl.id) {
      setPlayingSliceId(null);
    } else {
      setPlayheadSec(clipRange[0]);
      setPlayingSliceId(sl.id);
    }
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
            {activeFilterCount > 0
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
        activeViewTheme={activeSliceTheme}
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
        {/* Active Filter Strip ONLY appears when filtered (zero clutter in resting state) */}
        {activeFilterCount > 0 && (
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
                  <X className="w-3 h-3 text-[var(--ink-muted)]" aria-hidden="true" />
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
                  <X className="w-3 h-3 text-[var(--ink-muted)]" aria-hidden="true" />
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
            </div>

            <button
              type="button"
              onClick={() => {
                setPlayingSliceId(null);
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
                setPlayingSliceId(null);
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
              const isPlaying = playingSliceId === sl.id;
              const spotLabel = formatSliceSpot(sl, src);
              const clipRange = sl.audioRangeSec ?? sl.videoRangeSec;
              const progressPct =
                clipRange && isPlaying && clipRange[1] > clipRange[0]
                  ? Math.min(
                      100,
                      Math.max(
                        0,
                        ((playheadSec - clipRange[0]) / (clipRange[1] - clipRange[0])) * 100,
                      ),
                    )
                  : 0;
              const activeRegion =
                mod === 'image' && src && sl.regionId
                  ? src.regions?.find((r) => r.id === sl.regionId) ?? null
                  : null;
              const activeKeyframe =
                mod === 'video' && src && sl.keyframeId
                  ? src.keyframes?.find((k) => k.id === sl.keyframeId) ?? null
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
                          {formatTime(playheadSec)}/{formatTime(clipRange[1])}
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
                  <div className="fn-accordion" data-open={isExp ? 'true' : 'false'}>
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
                              {!failedImageIds[src.id] && src.imageUrl ? (
                                <img
                                  src={src.imageUrl}
                                  alt={src.title}
                                  referrerPolicy="no-referrer"
                                  onError={() =>
                                    setFailedImageIds((prev) => ({ ...prev, [src.id]: true }))
                                  }
                                  className="w-full max-h-[228px] object-cover block"
                                />
                              ) : (
                                <div className="aspect-video flex items-center justify-center gap-2 text-white/80 bg-[#1D1D1F] p-6">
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

                        {/* Video Inline Keyframe + Scrubber Preview */}
                        {mod === 'video' && src && (
                          <div className="rounded-2xl bg-[var(--surface-solid)] border border-[var(--border)] p-3 space-y-2.5 max-w-[540px]">
                            <div className="relative aspect-[16/8] rounded-xl bg-[#141923] overflow-hidden">
                              {src.imageUrl && !failedImageIds[src.id] ? (
                                <img
                                  src={src.imageUrl}
                                  alt={activeKeyframe?.caption ?? sl.headline}
                                  referrerPolicy="no-referrer"
                                  onError={() =>
                                    setFailedImageIds((prev) => ({ ...prev, [src.id]: true }))
                                  }
                                  className={`w-full h-full object-cover ${
                                    activeKeyframe?.scene === 'pedestrian-detour'
                                      ? 'scale-110 object-right'
                                      : 'object-left'
                                  }`}
                                />
                              ) : null}
                              <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/15 to-transparent" />
                              <span className="absolute top-2.5 left-2.5 font-mono text-[11px] font-medium px-2 py-0.5 rounded-full bg-black/65 backdrop-blur-xs text-white tabular-nums">
                                {isPlaying && clipRange
                                  ? `${formatTime(playheadSec)} / ${formatTime(clipRange[1])}`
                                  : activeKeyframe?.locator ?? sl.locator}
                              </span>
                              <span className="absolute bottom-2.5 inset-x-3 text-[12px] font-medium text-white truncate">
                                {activeKeyframe?.caption ?? sl.headline}
                              </span>
                            </div>

                            {clipRange && (
                              <div className="flex items-center gap-3">
                                <button
                                  type="button"
                                  onClick={() => togglePlaySlice(sl)}
                                  aria-label={`${isPlaying ? 'Pause' : 'Play'} video clip`}
                                  className="h-7 w-7 rounded-full bg-[var(--accent)] text-white inline-flex items-center justify-center shrink-0 cursor-pointer"
                                >
                                  {isPlaying ? (
                                    <Pause className="w-3 h-3" aria-hidden="true" />
                                  ) : (
                                    <Play className="w-3 h-3 ml-0.5" aria-hidden="true" />
                                  )}
                                </button>
                                <div className="flex-1 h-1.5 rounded-full bg-[var(--subtle)] overflow-hidden">
                                  <div
                                    style={{ width: `${isPlaying ? progressPct : 0}%` }}
                                    className="h-full rounded-full bg-[var(--accent)] transition-all duration-300"
                                  />
                                </div>
                                <span className="font-mono text-[11px] text-[var(--ink-muted)] tabular-nums shrink-0">
                                  {formatTime(isPlaying ? playheadSec : clipRange[0])} /{' '}
                                  {formatTime(clipRange[1])}
                                </span>
                              </div>
                            )}
                          </div>
                        )}

                        {/* Audio Inline Waveform Player */}
                        {mod === 'audio' && clipRange && (
                          <div className="rounded-2xl bg-[var(--surface-solid)] border border-[var(--border)] px-3.5 py-2.5 flex items-center gap-3 max-w-[540px]">
                            <button
                              type="button"
                              onClick={() => togglePlaySlice(sl)}
                              aria-label={`${isPlaying ? 'Pause' : 'Play'} audio clip`}
                              className="h-8 w-8 rounded-full bg-[var(--accent)] text-white inline-flex items-center justify-center shrink-0 cursor-pointer"
                            >
                              {isPlaying ? (
                                <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                              ) : (
                                <Play className="w-3.5 h-3.5 ml-0.5" aria-hidden="true" />
                              )}
                            </button>

                            <div className="flex-1 flex items-center gap-1 h-6" aria-hidden="true">
                              {(src?.waveform ?? [35, 60, 45, 78, 52, 68, 84, 42, 62, 74, 48, 58, 70, 40, 56, 46]).map(
                                (amp, idx, arr) => {
                                  const barPct = ((idx + 1) / arr.length) * 100;
                                  const lit = isPlaying && barPct <= progressPct;
                                  return (
                                    <span
                                      key={idx}
                                      style={{ height: `${Math.max(20, amp)}%` }}
                                      className={`flex-1 rounded-full transition-colors ${
                                        lit ? 'bg-[var(--accent)]' : 'bg-[var(--ink-muted)]/30'
                                      }`}
                                    />
                                  );
                                },
                              )}
                            </div>

                            <span className="font-mono text-[11.5px] text-[var(--ink-muted)] tabular-nums shrink-0">
                              {formatTime(isPlaying ? playheadSec : clipRange[0])} /{' '}
                              {formatTime(clipRange[1])}
                            </span>
                          </div>
                        )}

                        {sl.rawQuote && (
                          <p className="text-[13.5px] text-[var(--ink)] leading-relaxed max-w-[68ch]">
                            {renderHighlightedQuote(sl.rawQuote, sl.highlightSpan)}
                          </p>
                        )}

                        <p className="text-[12px] text-[var(--ink-muted)] leading-relaxed max-w-[68ch]">
                          {sl.boundary}
                        </p>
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
