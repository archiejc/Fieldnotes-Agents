import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  Image as ImageIcon,
  Pause,
  Play,
  Square,
  Volume2,
} from 'lucide-react';
import {
  MODALITY_CURATION_META,
  type DataSlice,
  type EntityMention,
  type ProjectSource,
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
import {
  computeSliceDistribution,
  type DistributionMode,
} from '../domain/distribution';
import { MODALITY_SHORT } from './EvidenceLocker';
import { ModalityVisualIcon } from './ModalityVisualIcon';
import { SliceDistributionChart } from './SliceDistributionChart';

interface ModalityCurationSubPageProps {
  modality: SourceModality;
  sources: ProjectSource[];
  slices: DataSlice[];
  mentions: EntityMention[];
  sourceFilterId: string | null;
  highlightedSliceId: string | null;
  onBackToCuration: () => void;
  onSelectSourceFilter: (sourceId: string | null) => void;
  onToggleSliceFocus: (sliceId: string) => void;
  onApplySliceIdsFocus: (sliceIds: ReadonlyArray<string>, label: string) => void;
  onSelectAllInModality: (sliceIds: ReadonlyArray<string>) => void;
}

export function ModalityCurationSubPage({
  modality,
  sources,
  slices,
  mentions,
  sourceFilterId,
  highlightedSliceId,
  onBackToCuration,
  onSelectSourceFilter,
  onToggleSliceFocus,
  onApplySliceIdsFocus,
  onSelectAllInModality,
}: ModalityCurationSubPageProps) {
  const meta = MODALITY_CURATION_META[modality];
  const [distributionMode, setDistributionMode] = useState<DistributionMode>('entities');
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [viewTheme, setViewTheme] = useState<SliceFocusThemeId>('all');
  const [expandedSliceId, setExpandedSliceId] = useState<string | null>(highlightedSliceId);
  const [playingSliceId, setPlayingSliceId] = useState<string | null>(null);
  const [playheadSec, setPlayheadSec] = useState<number>(0);
  const [failedImageIds, setFailedImageIds] = useState<Record<string, boolean>>({});
  const audioCtxRef = useRef<AudioContext | null>(null);

  const modalitySources = useMemo(
    () => sources.filter((s) => s.modality === modality),
    [sources, modality],
  );
  const sourceMap = useMemo(
    () => new Map(modalitySources.map((s) => [s.id, s])),
    [modalitySources],
  );

  // Only apply sourceFilterId if it belongs to this modality
  const effectiveSourceFilterId =
    sourceFilterId && sourceMap.has(sourceFilterId) ? sourceFilterId : null;

  const modalitySlices = useMemo(
    () => slices.filter((sl) => sourceMap.has(sl.sourceId)),
    [slices, sourceMap],
  );

  // Sync expanded slice & reset sub-page local filters when modality or highlightedSliceId changes
  useEffect(() => {
    setSelectedEntityId(null);
    setViewTheme('all');
    setPlayingSliceId(null);
    setExpandedSliceId(highlightedSliceId);
  }, [modality, highlightedSliceId]);

  useEffect(() => {
    if (!highlightedSliceId) return;
    const el = document.getElementById(`curated-slice-${highlightedSliceId}`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [highlightedSliceId, modality]);

  // Scoped distribution for this modality sub-page
  const distribution = useMemo(
    () =>
      computeSliceDistribution({
        sources,
        slices,
        mentions,
        sourceFilterId: effectiveSourceFilterId,
        modalityFilter: modality,
        mode: distributionMode,
      }),
    [sources, slices, mentions, effectiveSourceFilterId, modality, distributionMode],
  );

  const entityDistribution = useMemo(
    () =>
      computeSliceDistribution({
        sources,
        slices,
        mentions,
        sourceFilterId: effectiveSourceFilterId,
        modalityFilter: modality,
        mode: 'entities',
      }),
    [sources, slices, mentions, effectiveSourceFilterId, modality],
  );

  const selectedEntityCluster = selectedEntityId
    ? entityDistribution.items.find((item) => item.id === selectedEntityId) ?? null
    : null;

  const selectedEntitySliceIds = useMemo(
    () => new Set(selectedEntityCluster?.sliceIds ?? []),
    [selectedEntityCluster],
  );

  const visibleSlices = useMemo(
    () =>
      modalitySlices.filter((sl) => {
        if (effectiveSourceFilterId && sl.sourceId !== effectiveSourceFilterId) return false;
        if (viewTheme !== 'all' && !sl.themes.includes(viewTheme)) return false;
        if (selectedEntityCluster && !selectedEntitySliceIds.has(sl.id)) return false;
        return true;
      }),
    [
      modalitySlices,
      effectiveSourceFilterId,
      viewTheme,
      selectedEntityCluster,
      selectedEntitySliceIds,
    ],
  );

  const focusedInModalityCount = modalitySlices.filter((sl) => sl.focused).length;
  const visibleSliceIdList = visibleSlices.map((sl) => sl.id);
  const isExactVisibleFocused =
    visibleSlices.length > 0 &&
    slices.every((sl) => sl.focused === visibleSliceIdList.includes(sl.id));

  // Audio playback loop for MP3 curation sub-page
  useEffect(() => {
    if (!playingSliceId) return;
    const activeSlice = modalitySlices.find((sl) => sl.id === playingSliceId);
    if (!activeSlice) {
      setPlayingSliceId(null);
      return;
    }
    const [startSec, endSec] = activeSlice.audioRangeSec ?? [0, 14];

    const triggerSoftClick = () => {
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;
        if (!audioCtxRef.current) {
          audioCtxRef.current = new AudioCtx();
        }
        const ctx = audioCtxRef.current;
        if (ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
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
        // Ignore headless audio restrictions silently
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
  }, [playingSliceId, modalitySlices]);

  useEffect(() => {
    return () => {
      audioCtxRef.current?.close().catch(() => {});
    };
  }, []);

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

  const activeFilterLabel = selectedEntityCluster
    ? selectedEntityCluster.label
    : viewTheme !== 'all'
    ? distribution.items.find((i) => i.themeId === viewTheme)?.label ?? viewTheme
    : null;

  const visibleImageSources = effectiveSourceFilterId
    ? modalitySources.filter((s) => s.id === effectiveSourceFilterId)
    : modalitySources;

  return (
    <div className="space-y-6" data-testid={`subpage-${modality}`}>
      {/* 1. Breadcrumb & Sub-Page Modality Header */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-[var(--ink-muted)]">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onBackToCuration}
              className="inline-flex items-center gap-1.5 font-medium text-[var(--accent)] hover:underline whitespace-nowrap cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Back to Data Curation</span>
            </button>
            <span aria-hidden="true">/</span>
            <span className="text-[var(--ink)] font-medium">
              {meta.pageTitle}
            </span>
          </div>

          {focusedInModalityCount < modalitySlices.length && modalitySlices.length > 0 && (
            <button
              type="button"
              onClick={() => onSelectAllInModality(modalitySlices.map((sl) => sl.id))}
              className="font-medium text-[var(--ink)] hover:underline whitespace-nowrap cursor-pointer"
            >
              Include all {modalitySlices.length} {meta.tabLabel} slices
            </button>
          )}
        </div>

        <div className="flex items-start sm:items-center gap-3.5">
          <ModalityVisualIcon
            kind={modality}
            size="lg"
            decorative={false}
            label={`${meta.pageTitle} visual emblem`}
          />
          <div className="min-w-0 space-y-0.5">
            <h2 className="text-[22px] md:text-[26px] font-semibold tracking-[-0.03em] text-[var(--ink)]">
              {meta.pageTitle}
            </h2>
            <p className="text-[13px] text-[var(--ink-muted)] tabular-nums">
              {meta.pipelineLabel} · {modalitySources.length}{' '}
              {modalitySources.length === 1 ? 'source file' : 'source files'} ·{' '}
              <strong className="font-medium text-[var(--ink)]">
                {focusedInModalityCount} of {modalitySlices.length} slices in focus
              </strong>
            </p>
          </div>
        </div>

        {/* File switcher when multiple files exist in this modality or a file filter is active */}
        {(modalitySources.length > 1 || effectiveSourceFilterId !== null) && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <button
              type="button"
              onClick={() => onSelectSourceFilter(null)}
              className={`min-h-[32px] px-3 rounded-full text-[12px] whitespace-nowrap cursor-pointer transition-colors ${
                effectiveSourceFilterId === null
                  ? 'bg-[var(--ink)] text-[var(--bg)] font-semibold'
                  : 'bg-[var(--subtle)] text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
              }`}
            >
              All {meta.tabLabel} ({modalitySources.length})
            </button>
            {modalitySources.map((src) => {
              const active = effectiveSourceFilterId === src.id;
              return (
                <button
                  key={src.id}
                  type="button"
                  onClick={() => onSelectSourceFilter(active ? null : src.id)}
                  className={`min-h-[32px] px-3 rounded-full text-[12px] max-w-[240px] truncate cursor-pointer transition-colors ${
                    active
                      ? 'bg-[var(--ink)] text-[var(--bg)] font-semibold'
                      : 'bg-[var(--subtle)] text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                  }`}
                >
                  {src.title}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* 2. Sub-Page Scoped Information Cluster Distribution */}
      <SliceDistributionChart
        distribution={distribution}
        mode={distributionMode}
        modalityScope={modality}
        selectedEntityId={selectedEntityId}
        activeViewTheme={viewTheme}
        onChangeMode={(nextMode) => setDistributionMode(nextMode)}
        onSelectEntityCluster={(entityId) => {
          setSelectedEntityId(entityId);
          if (entityId !== null) setViewTheme('all');
        }}
        onSelectThemeCluster={(themeId) => {
          setViewTheme(themeId);
          setSelectedEntityId(null);
        }}
      />

      {/* Active Cluster Filter Bar inside Sub-Page */}
      {activeFilterLabel && (
        <div className="flex flex-wrap items-center justify-between gap-3 text-[12.5px] text-[var(--ink-muted)]">
          <div className="flex flex-wrap items-center gap-2">
            <span>
              Filtered to{' '}
              <strong className="font-semibold text-[var(--ink)]">
                {visibleSlices.length} {meta.tabLabel} slices
              </strong>{' '}
              in cluster{' '}
              <strong className="font-semibold text-[var(--ink)]">
                {activeFilterLabel}
              </strong>
            </span>
            <button
              type="button"
              onClick={() => {
                setSelectedEntityId(null);
                setViewTheme('all');
              }}
              className="font-medium text-[var(--accent)] hover:underline whitespace-nowrap cursor-pointer"
            >
              Show all {modalitySlices.length} {meta.tabLabel} slices
            </button>
          </div>

          {!isExactVisibleFocused && visibleSlices.length > 0 && (
            <button
              type="button"
              onClick={() => onApplySliceIdsFocus(visibleSliceIdList, activeFilterLabel)}
              className="font-medium text-[var(--accent)] hover:underline whitespace-nowrap cursor-pointer"
            >
              Focus only these {visibleSlices.length} slices
            </button>
          )}
        </div>
      )}

      {/* 3. Modality-Specific Interactive Vision Canvas for Site Photos */}
      {modality === 'image' && visibleImageSources.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {visibleImageSources.map((imgSrc) => (
            <div
              key={imgSrc.id}
              className={`rounded-2xl bg-[var(--surface)] border border-[var(--border)] p-4 space-y-2.5 ${
                visibleImageSources.length === 1 ? 'md:col-span-2' : ''
              }`}
            >
              <div className="flex items-center justify-between gap-2 text-[12px] text-[var(--ink-muted)]">
                <span className="font-medium text-[var(--ink)] truncate">
                  {imgSrc.title}
                </span>
                <span className="font-mono text-[11px] tabular-nums shrink-0">
                  {imgSrc.dateRecorded}
                </span>
              </div>

              <div className="relative w-full max-h-[300px] rounded-xl overflow-hidden bg-[#1D1D1F]">
                {!failedImageIds[imgSrc.id] && imgSrc.imageUrl ? (
                  <img
                    src={imgSrc.imageUrl}
                    alt={imgSrc.title}
                    referrerPolicy="no-referrer"
                    onError={() =>
                      setFailedImageIds((prev) => ({ ...prev, [imgSrc.id]: true }))
                    }
                    className="w-full max-h-[300px] object-cover block"
                  />
                ) : (
                  <div className="aspect-video flex items-center justify-center gap-2 text-white/80 bg-[#1D1D1F] p-6">
                    <ImageIcon className="w-5 h-5" aria-hidden="true" />
                    <span className="text-xs">{imgSrc.title}</span>
                  </div>
                )}

                {(imgSrc.regions ?? []).map((reg, idx) => {
                  const matchingSlice = modalitySlices.find(
                    (sl) => sl.sourceId === imgSrc.id && sl.regionId === reg.id,
                  );
                  const isActiveBox =
                    matchingSlice !== undefined && expandedSliceId === matchingSlice.id;
                  const isVisibleInFilter =
                    !matchingSlice || visibleSlices.some((v) => v.id === matchingSlice.id);

                  return (
                    <button
                      key={reg.id}
                      type="button"
                      aria-label={`Select vision crop ${reg.label}`}
                      onClick={() => {
                        if (matchingSlice) {
                          setExpandedSliceId(
                            expandedSliceId === matchingSlice.id ? null : matchingSlice.id,
                          );
                        }
                      }}
                      style={{
                        left: `${reg.x}%`,
                        top: `${reg.y}%`,
                        width: `${reg.w}%`,
                        height: `${reg.h}%`,
                      }}
                      className={`absolute rounded-md border-2 transition-colors cursor-pointer flex items-start justify-start p-1 ${
                        isActiveBox
                          ? 'border-[#0A84FF] bg-[#0A84FF]/25'
                          : 'border-[#FF9F0A] bg-[#FF9F0A]/12 hover:border-[#0A84FF]'
                      } ${!isVisibleInFilter ? 'opacity-30' : ''}`}
                    >
                      <span className="font-mono text-[10px] font-semibold leading-none px-1 py-0.5 rounded bg-black/80 text-white">
                        #{idx + 1}
                      </span>
                    </button>
                  );
                })}
              </div>

              <p className="text-[12px] text-[var(--ink-muted)]">
                Click any numbered bounding region on the photograph to inspect its curated vision crop below.
              </p>
            </div>
          ))}
        </div>
      )}

      {/* 4. Curated Modality Result Slices (.slice-grid hairline architecture) */}
      <section
        aria-label={`${meta.pageTitle} Results`}
        className="grid grid-cols-1 gap-px bg-[var(--border)] border border-[var(--border)] rounded-2xl overflow-hidden"
      >
        {visibleSlices.length === 0 ? (
          <div className="bg-[var(--bg)] p-8 text-center space-y-2">
            <p className="text-[13.5px] text-[var(--ink-muted)]">
              No curated {meta.tabLabel} slices match the active cluster filter.
            </p>
            <button
              type="button"
              onClick={() => {
                setSelectedEntityId(null);
                setViewTheme('all');
              }}
              className="text-[13px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
            >
              Reset cluster filter
            </button>
          </div>
        ) : (
          visibleSlices.map((sl) => {
            const src = sourceMap.get(sl.sourceId);
            const isExpanded = expandedSliceId === sl.id;
            const isHighlightedJump = highlightedSliceId === sl.id;
            const isPlayingThis = playingSliceId === sl.id;
            const region =
              modality === 'image' && src && sl.regionId
                ? src.regions?.find((r) => r.id === sl.regionId) ?? null
                : null;

            return (
              <article
                key={sl.id}
                id={`curated-slice-${sl.id}`}
                className={`px-4 sm:px-6 py-5 transition-colors ${
                  isHighlightedJump
                    ? 'bg-[var(--surface-solid)]'
                    : 'bg-[var(--bg)] hover:bg-[var(--surface)]'
                } ${!sl.focused ? 'opacity-45' : ''}`}
              >
                <div className="flex items-start gap-3.5">
                  {/* Focus Toggle Checkbox */}
                  <button
                    type="button"
                    onClick={() => onToggleSliceFocus(sl.id)}
                    aria-label={`${sl.focused ? 'Remove from focus:' : 'Add to focus:'} ${sl.headline}`}
                    className="mt-0.5 p-0.5 text-[var(--ink-muted)] hover:text-[var(--accent)] shrink-0 cursor-pointer"
                  >
                    {sl.focused ? (
                      <CheckSquare
                        className="w-[18px] h-[18px] text-[var(--accent)]"
                        aria-hidden="true"
                      />
                    ) : (
                      <Square className="w-[18px] h-[18px]" aria-hidden="true" />
                    )}
                  </button>

                  {/* Curated Slice Content */}
                  <div className="flex-1 min-w-0 space-y-2">
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      onClick={() => {
                        const next = isExpanded ? null : sl.id;
                        setExpandedSliceId(next);
                        setPlayingSliceId(null);
                        if (next && sl.audioRangeSec) {
                          setPlayheadSec(sl.audioRangeSec[0]);
                        }
                      }}
                      className="w-full text-left space-y-1.5 cursor-pointer group"
                    >
                      <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] font-mono text-[var(--ink-muted)] tabular-nums">
                        <span className="text-[var(--ink)] font-medium">
                          {sl.id}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{src ? MODALITY_SHORT[src.modality] : modality.toUpperCase()}</span>
                        <span aria-hidden="true">·</span>
                        <span>{sl.locator}</span>
                        <span aria-hidden="true">·</span>
                        <span>{sl.method}</span>
                        {src && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="truncate max-w-[200px]">{src.filename}</span>
                          </>
                        )}
                      </div>

                      <h3 className="text-[15px] font-semibold text-[var(--ink)] group-hover:text-[var(--accent)] transition-colors">
                        {sl.headline}
                      </h3>

                      <p className="text-[14px] leading-relaxed text-[var(--ink-muted)] max-w-2xl">
                        {sl.summary}
                      </p>

                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 text-[12px] text-[var(--ink-muted)] tabular-nums">
                        {sl.fields.map((f, idx) => (
                          <span key={f.label} className="inline-flex items-center gap-1.5">
                            {idx > 0 && (
                              <span aria-hidden="true" className="mr-0.5 opacity-60">
                                ·
                              </span>
                            )}
                            <span>{f.label}:</span>
                            <span className="text-[var(--ink)] font-medium">
                              {f.value}
                            </span>
                          </span>
                        ))}
                      </div>
                    </button>

                    {/* Always-Ready Inline Audio Scrubber on the MP3 Curation Sub-Page */}
                    {modality === 'audio' && src && sl.audioRangeSec && (
                      <div className="flex items-center gap-3 max-w-xl pt-1">
                        <button
                          type="button"
                          onClick={() => {
                            if (isPlayingThis) {
                              setPlayingSliceId(null);
                            } else {
                              setPlayheadSec(sl.audioRangeSec![0]);
                              setPlayingSliceId(sl.id);
                            }
                          }}
                          aria-label={`${isPlayingThis ? 'Pause' : 'Play'} curated clip ${sl.id}`}
                          className="h-8 w-8 rounded-full bg-[var(--ink)] text-[var(--bg)] inline-flex items-center justify-center shrink-0 cursor-pointer"
                        >
                          {isPlayingThis ? (
                            <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                          ) : (
                            <Play className="w-3.5 h-3.5 ml-0.5" aria-hidden="true" />
                          )}
                        </button>

                        <div className="flex-1 min-w-0 space-y-1">
                          <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-[var(--ink-muted)]">
                            <span className="inline-flex items-center gap-1">
                              <Volume2 className="w-3 h-3" aria-hidden="true" />
                              <span>Segment {sl.locator}</span>
                            </span>
                            <span>
                              {formatTime(isPlayingThis ? playheadSec : sl.audioRangeSec[0])} /{' '}
                              {formatTime(sl.audioRangeSec[1])}
                            </span>
                          </div>
                          <div className="h-5 flex items-end gap-[3px]">
                            {(src.waveform ?? []).slice(0, 24).map((amp, i, arr) => {
                              const [s0, s1] = sl.audioRangeSec!;
                              const barSec = Math.round(
                                s0 + ((i + 0.5) / arr.length) * (s1 - s0),
                              );
                              const currentSec = isPlayingThis ? playheadSec : s0;
                              const activeBar = barSec <= currentSec;
                              return (
                                <button
                                  key={i}
                                  type="button"
                                  aria-label={`Seek ${sl.id} to ${formatTime(barSec)}`}
                                  onClick={() => {
                                    setPlayheadSec(barSec);
                                    setPlayingSliceId(sl.id);
                                  }}
                                  style={{ height: `${Math.max(24, amp)}%` }}
                                  className={`flex-1 rounded-full cursor-pointer ${
                                    activeBar
                                      ? 'bg-[var(--accent)]'
                                      : 'bg-[var(--border)]'
                                  }`}
                                />
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Expand Raw Evidence Toggle */}
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    aria-label={`${isExpanded ? 'Hide' : 'Inspect'} raw evidence for ${sl.id}`}
                    onClick={() => {
                      const next = isExpanded ? null : sl.id;
                      setExpandedSliceId(next);
                    }}
                    className="min-h-[32px] px-2 rounded-lg text-[11.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-1 shrink-0 whitespace-nowrap cursor-pointer"
                  >
                    <span className="hidden sm:inline">
                      {isExpanded ? 'Hide detail' : 'Detail'}
                    </span>
                    {isExpanded ? (
                      <ChevronUp className="w-4 h-4" aria-hidden="true" />
                    ) : (
                      <ChevronDown className="w-4 h-4" aria-hidden="true" />
                    )}
                  </button>
                </div>

                {/* Expanded Verbatim Quote / Region Caption & Slice Boundary */}
                {isExpanded && (
                  <div className="mt-3.5 pt-3.5 pl-7 border-t border-[var(--border)] space-y-2.5">
                    {region && (
                      <p className="text-[13px] text-[var(--ink)]">
                        <span className="font-mono text-[11.5px] font-medium">
                          {region.label}:
                        </span>{' '}
                        {region.caption}
                      </p>
                    )}

                    {sl.rawQuote && (
                      <blockquote className="text-[14px] leading-relaxed text-[var(--ink)] max-w-2xl">
                        {renderHighlightedQuote(sl.rawQuote, sl.highlightSpan)}
                      </blockquote>
                    )}

                    <p className="text-[12.5px] leading-relaxed text-[var(--ink-muted)] max-w-2xl">
                      <span className="font-medium text-[var(--ink)]">
                        Curation boundary:
                      </span>{' '}
                      {sl.boundary}
                    </p>
                  </div>
                )}
              </article>
            );
          })
        )}
      </section>
    </div>
  );
}
