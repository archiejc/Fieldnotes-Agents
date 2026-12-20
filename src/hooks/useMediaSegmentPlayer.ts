import { useCallback, useEffect, useRef, useState } from 'react';
import type { DataSlice, ProjectSource } from '../domain/data';

export interface MediaElementLike {
  src?: string;
  currentTime: number;
  paused?: boolean;
  readyState?: number;
  play(): Promise<void> | void;
  pause(): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export type PlaybackMode = 'idle' | 'native' | 'fallback';

export interface MediaSegmentPlayerState {
  activeSliceId: string | null;
  activeSourceId: string | null;
  isPlaying: boolean;
  mode: PlaybackMode;
  mediaUrl: string | null;
  startSec: number;
  endSec: number;
  currentTime: number;
  progressPct: number;
  failedSourceIds: ReadonlyArray<string>;
}

export interface MediaSegmentControllerOptions {
  projectId?: string | null;
  setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof globalThis.setInterval>;
  clearIntervalFn?: (handle: ReturnType<typeof globalThis.setInterval>) => void;
  triggerFallbackPulse?: (kind: 'audio' | 'video') => void;
  onStateChange?: (state: MediaSegmentPlayerState) => void;
}

export interface MediaSegmentController {
  getState(): MediaSegmentPlayerState;
  setProjectId(projectId?: string | null): void;
  subscribe(listener: (state: MediaSegmentPlayerState) => void): () => void;
  registerMediaElement(sliceId: string, element: MediaElementLike | null): void;
  playSlice(slice: DataSlice, source?: ProjectSource | null): void;
  pause(): void;
  stop(): void;
  toggleSlice(slice: DataSlice, source?: ProjectSource | null): void;
  seek(timeSec: number): void;
  seekSlice(slice: DataSlice, source: ProjectSource | null | undefined, timeSec: number): void;
  markSourceError(sourceId: string, fallbackSlice?: DataSlice, fallbackSource?: ProjectSource | null): void;
  tickFallback(deltaSec?: number): void;
  dispose(): void;
  destroy(): void;
}

export function resolveSourceMediaUrl(
  source: Pick<ProjectSource, 'id' | 'mediaUrl' | 'hasBlob'> | null | undefined,
  projectId?: string | null,
): string | null {
  if (!source) return null;
  const explicit = typeof source.mediaUrl === 'string' ? source.mediaUrl.trim() : '';
  if (explicit) return explicit;
  return source.hasBlob && projectId?.trim()
    ? `/api/projects/${encodeURIComponent(projectId.trim())}/sources/${encodeURIComponent(source.id)}/media`
    : null;
}

export function resolveSliceSegmentRange(
  slice: Pick<DataSlice, 'audioRangeSec' | 'videoRangeSec'> | null | undefined,
): [number, number] | null {
  const raw = slice?.audioRangeSec ?? slice?.videoRangeSec;
  if (!raw) return null;
  const start = Number.isFinite(raw[0]) ? Math.max(0, raw[0]) : 0;
  return [start, Number.isFinite(raw[1]) ? Math.max(start, raw[1]) : start];
}

export function clampSegmentTime(timeSec: number, startSec: number, endSec: number): number {
  const safeStart = Number.isFinite(startSec) ? Math.max(0, startSec) : 0;
  const safeEnd = Number.isFinite(endSec) ? Math.max(safeStart, endSec) : safeStart;
  return Number.isFinite(timeSec) ? Math.min(safeEnd, Math.max(safeStart, timeSec)) : safeStart;
}

export const clampToSegmentRange = (sec: number, range: [number, number]) => clampSegmentTime(sec, range[0], range[1]);

export function computeSegmentProgressPct(currentTime: number, startSec: number, endSec: number): number {
  if (!Number.isFinite(currentTime) || !Number.isFinite(startSec) || !Number.isFinite(endSec) || !(endSec > startSec)) return 0;
  const span = endSec - startSec;
  if (!Number.isFinite(span) || span <= 0) return 0;
  const pct = ((currentTime - startSec) / span) * 100;
  return Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : currentTime >= endSec ? 100 : 0;
}

const INITIAL_STATE: MediaSegmentPlayerState = {
  activeSliceId: null, activeSourceId: null, isPlaying: false, mode: 'idle',
  mediaUrl: null, startSec: 0, endSec: 0, currentTime: 0, progressPct: 0, failedSourceIds: [],
};

const safeSetTime = (el: MediaElementLike, t: number) => {
  try {
    el.currentTime = t;
  } catch { /* noop */ }
};
const safePause = (el: MediaElementLike) => {
  try {
    el.pause();
  } catch { /* noop */ }
};
const isVideoSlice = (slice: DataSlice | null | undefined, source?: ProjectSource | null) =>
  source?.modality === 'video' || Boolean(slice?.videoRangeSec);

export function createMediaSegmentController(options?: MediaSegmentControllerOptions): MediaSegmentController {
  let currentProjectId = options?.projectId ?? null;
  const setIntervalImpl = options?.setIntervalFn ?? ((cb: () => void, ms: number) => globalThis.setInterval(cb, ms));
  const clearIntervalImpl = options?.clearIntervalFn ?? ((h: ReturnType<typeof globalThis.setInterval>) => globalThis.clearInterval(h));

  let state: MediaSegmentPlayerState = { ...INITIAL_STATE };
  const listeners = new Set<(next: MediaSegmentPlayerState) => void>();
  const elements = new Map<string, MediaElementLike>();
  const failedSources = new Set<string>();
  let activeEl: MediaElementLike | null = null;
  let detach: (() => void) | null = null;
  let fallbackTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  let fallbackKind: 'audio' | 'video' = 'audio';
  let activeSliceRef: DataSlice | null = null;
  let activeSourceRef: ProjectSource | null = null;
  let audioCtx: AudioContext | null = null;
  let disposed = false;
  let gen = 0;

  const emit = (patch: Partial<MediaSegmentPlayerState>) => {
    if (disposed) return;
    state = { ...state, ...patch, failedSourceIds: Array.from(failedSources) };
    options?.onStateChange?.(state);
    for (const fn of listeners) fn(state);
  };

  const pulse = (kind: 'audio' | 'video') => {
    if (options?.triggerFallbackPulse) {
      options.triggerFallbackPulse(kind);
      return;
    }
    if (kind === 'video' || typeof window === 'undefined') return;
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctx) return;
      audioCtx ??= new Ctx();
      if (audioCtx.state === 'suspended') void audioCtx.resume().catch(() => {});
      const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(320, audioCtx.currentTime);
      gain.gain.setValueAtTime(0.014, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.06);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.065);
    } catch { /* headless restriction */ }
  };

  const clearTimer = () => {
    if (fallbackTimer !== null) {
      clearIntervalImpl(fallbackTimer);
      fallbackTimer = null;
    }
  };
  const cleanupEl = (shouldPause: boolean) => {
    detach?.();
    detach = null;
    if (activeEl && shouldPause) safePause(activeEl);
    activeEl = null;
  };
  const resetRun = (clearRefs = false, pauseEl = true) => {
    gen += 1;
    clearTimer();
    if (pauseEl) cleanupEl(true);
    if (clearRefs) {
      activeSliceRef = null;
      activeSourceRef = null;
    }
  };
  const pct = (t: number, s: number, e: number) => computeSegmentProgressPct(t, s, e);
  const clampT = clampSegmentTime;
  const startTimer = (kind: 'audio' | 'video') => {
    clearTimer();
    fallbackKind = kind;
    pulse(kind);
    fallbackTimer = setIntervalImpl(() => tickFallback(1), 1000);
  };
  const urlFor = (sourceId: string, source?: ProjectSource | null) =>
    failedSources.has(sourceId) ? null : resolveSourceMediaUrl(source, currentProjectId);

  const attachNative = (
    el: MediaElementLike,
    url: string,
    targetTime: number,
    startSec: number,
    endSec: number,
    slice: DataSlice,
    source: ProjectSource | null | undefined,
    myGen: number,
  ) => {
    cleanupEl(activeEl !== el);
    activeEl = el;
    if (el.src !== undefined && (!el.src || !el.src.endsWith(url))) {
      try {
        el.src = url;
      } catch { /* read-only src stub */ }
    }
    let desired = clampT(targetTime, startSec, endSec);
    const finishEnd = () => {
      gen += 1;
      safePause(el);
      safeSetTime(el, endSec);
      cleanupEl(false);
      emit({ isPlaying: false, currentTime: endSec, progressPct: 100 });
    };
    const handleErr = (err?: unknown) => {
      if (disposed || (err as { name?: string } | null)?.name === 'AbortError') return;
      markSourceError(source?.id ?? slice.sourceId, slice, source ?? null);
    };
    const handlers: ReadonlyArray<[string, () => void]> = [
      ['loadedmetadata', () => {
        if (disposed || myGen !== gen) return;
        desired = state.activeSliceId === slice.id ? clampT(state.currentTime, startSec, endSec) : desired;
        if (!Number.isFinite(el.currentTime) || Math.abs(el.currentTime - desired) > 0.05 || el.currentTime < startSec - 0.05 || el.currentTime > endSec) {
          safeSetTime(el, desired);
        }
      }],
      ['timeupdate', () => {
        if (disposed || myGen !== gen) return;
        if (el.currentTime >= endSec - 0.02) {
          finishEnd();
          return;
        }
        desired = clampT(el.currentTime, startSec, endSec);
        emit({ currentTime: desired, progressPct: pct(desired, startSec, endSec) });
      }],
      ['ended', () => {
        if (!disposed && myGen === gen) finishEnd();
      }],
      ['error', () => handleErr()],];
    for (const [ev, fn] of handlers) el.addEventListener(ev, fn);
    detach = () => {
      for (const [ev, fn] of handlers) el.removeEventListener(ev, fn);
    };
    safeSetTime(el, desired);
    try {
      const res = el.play();
      if (res && typeof (res as Promise<void>).catch === 'function') (res as Promise<void>).catch(handleErr);
    } catch (err) {
      handleErr(err);
    }
  };

  const playSlice = (slice: DataSlice, source?: ProjectSource | null) => {
    if (disposed) return;
    const range = resolveSliceSegmentRange(slice);
    if (!range) return;
    const [startSec, endSec] = range;
    const myGen = ++gen;
    const sourceId = source?.id ?? slice.sourceId;
    const url = urlFor(sourceId, source);
    const nextEl = url !== null ? (elements.get(slice.id) ?? null) : null;
    const same = state.activeSliceId === slice.id;
    const target = same && !state.isPlaying && state.currentTime > startSec && state.currentTime < endSec - 0.02
      ? clampT(state.currentTime, startSec, endSec) : startSec;

    cleanupEl(same ? activeEl !== nextEl : true);
    clearTimer();
    activeSliceRef = slice;
    activeSourceRef = source ?? null;
    emit({
      activeSliceId: slice.id, activeSourceId: sourceId, isPlaying: true,
      mode: url !== null ? 'native' : 'fallback', mediaUrl: url,
      startSec, endSec, currentTime: target, progressPct: pct(target, startSec, endSec),});
    if (url !== null) {
      if (nextEl) attachNative(nextEl, url, target, startSec, endSec, slice, source, myGen);
    } else {
      startTimer(isVideoSlice(slice, source) ? 'video' : 'audio');
    }
  };

  const pause = () => {
    if (disposed || !state.isPlaying) return;
    resetRun();
    emit({ isPlaying: false, currentTime: clampT(state.currentTime, state.startSec, state.endSec) });
  };

  const stop = () => {
    if (disposed) return;
    resetRun(true);
    emit({ ...INITIAL_STATE });
  };

  const toggleSlice = (slice: DataSlice, source?: ProjectSource | null) => {
    if (disposed) return;
    if (state.activeSliceId === slice.id && state.isPlaying) pause();
    else playSlice(slice, source);
  };

  const seek = (timeSec: number) => {
    if (disposed || !state.activeSliceId) return;
    const clamped = clampT(timeSec, state.startSec, state.endSec);
    if (state.mode === 'native') {
      const el = activeEl ?? elements.get(state.activeSliceId);
      if (el) safeSetTime(el, clamped);
    }
    emit({ currentTime: clamped, progressPct: pct(clamped, state.startSec, state.endSec) });
  };

  const seekSlice = (slice: DataSlice, source: ProjectSource | null | undefined, timeSec: number) => {
    if (disposed) return;
    const range = resolveSliceSegmentRange(slice);
    if (!range) return;
    const [startSec, endSec] = range;
    const clamped = clampT(timeSec, startSec, endSec);
    if (state.activeSliceId === slice.id) {
      seek(clamped);
      return;
    }
    resetRun();
    activeSliceRef = slice;
    activeSourceRef = source ?? null;
    const sourceId = source?.id ?? slice.sourceId;
    const url = urlFor(sourceId, source);
    if (url !== null) {
      const el = elements.get(slice.id);
      if (el) safeSetTime(el, clamped);
    }
    emit({
      activeSliceId: slice.id, activeSourceId: sourceId, isPlaying: false,
      mode: url !== null ? 'native' : 'fallback', mediaUrl: url,
      startSec, endSec, currentTime: clamped, progressPct: pct(clamped, startSec, endSec),});
  };

  const markSourceError = (sourceId: string, fallbackSlice?: DataSlice, fallbackSource?: ProjectSource | null) => {
    if (disposed) return;
    const had = sourceId ? failedSources.has(sourceId) : true;
    if (sourceId) failedSources.add(sourceId);
    const matches = (Boolean(sourceId) && state.activeSourceId === sourceId) || (!sourceId && fallbackSlice !== undefined && state.activeSliceId === fallbackSlice.id);
    if (state.isPlaying && matches) {
      const preferActive = state.activeSliceId !== null && activeSliceRef?.id === state.activeSliceId;
      const targetSlice = preferActive ? activeSliceRef : (fallbackSlice ?? activeSliceRef);
      const targetSource = preferActive ? (activeSourceRef ?? fallbackSource ?? null) : (fallbackSource ?? activeSourceRef ?? null);
      if (targetSlice && state.mode === 'fallback' && fallbackTimer !== null && state.activeSliceId === targetSlice.id) {
        if (!had) emit({});
        return;
      }
      resetRun();
      if (targetSlice) activeSliceRef = targetSlice;
      activeSourceRef = targetSource;
      const [startSec, endSec] = targetSlice ? (resolveSliceSegmentRange(targetSlice) ?? [state.startSec, state.endSec]) : [state.startSec, state.endSec];
      const resumeAt = clampT(state.currentTime, startSec, endSec);
      emit({
        activeSliceId: targetSlice?.id ?? state.activeSliceId, activeSourceId: sourceId || state.activeSourceId,
        isPlaying: true, mode: 'fallback', mediaUrl: null, startSec, endSec,
        currentTime: resumeAt, progressPct: pct(resumeAt, startSec, endSec),});
      startTimer(isVideoSlice(targetSlice, targetSource) ? 'video' : fallbackKind);
      return;
    }
    if (!state.isPlaying && state.activeSliceId !== null && matches) {
      resetRun();
      if (state.mode !== 'fallback' || state.mediaUrl !== null || !had) emit({ mode: 'fallback', mediaUrl: null });
      return;
    }
    if (!had) emit({});
  };

  const tickFallback = (deltaSec = 1) => {
    if (disposed || state.mode !== 'fallback' || !state.isPlaying) return;
    const next = state.currentTime + (Number.isFinite(deltaSec) ? Math.max(0, deltaSec) : 1);
    if (next >= state.endSec) {
      resetRun(false, false);
      emit({ isPlaying: false, currentTime: state.endSec, progressPct: 100 });
      return;
    }
    const elapsed = Math.floor(next - state.startSec);
    if (elapsed > 0 && elapsed % 5 === 0) pulse(fallbackKind);
    emit({ currentTime: next, progressPct: pct(next, state.startSec, state.endSec) });
  };

  const registerMediaElement = (sliceId: string, element: MediaElementLike | null) => {
    if (disposed) return;
    const prev = elements.get(sliceId);
    if (!element) {
      elements.delete(sliceId);
      if (prev && prev === activeEl) {
        if (state.isPlaying && state.mode === 'native' && state.activeSliceId === sliceId) pause();
        else cleanupEl(true);
      }
      return;
    }
    elements.set(sliceId, element);
    if (state.activeSliceId === sliceId && state.mode === 'native' && state.isPlaying && state.mediaUrl && activeEl !== element && activeSliceRef) {
      attachNative(element, state.mediaUrl, state.currentTime, state.startSec, state.endSec, activeSliceRef, activeSourceRef, gen);
    } else if (prev && prev !== element && prev === activeEl) {
      cleanupEl(true);
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    resetRun(true);
    elements.clear();
    listeners.clear();
    if (audioCtx) {
      void audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    state = { ...INITIAL_STATE };
  };

  return {
    getState: () => state,
    setProjectId: (next?: string | null) => {
      if (disposed || (next ?? null) === currentProjectId) return;
      currentProjectId = next ?? null;
      if (state.activeSliceId !== null) stop();
    },
    subscribe: (listener) => {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    registerMediaElement, playSlice, pause, stop, toggleSlice, seek, seekSlice, markSourceError, tickFallback, dispose, destroy: dispose,
  };
}

export interface UseMediaSegmentPlayerOptions {
  projectId?: string | null;
}

export interface UseMediaSegmentPlayerResult extends MediaSegmentPlayerState {
  getMediaRefCallback: (sliceId: string) => (el: HTMLMediaElement | null) => void;
  isSlicePlaying: (sliceId: string) => boolean;
  getSliceMediaUrl: (source: ProjectSource | null | undefined) => string | null;
  hasMediaError: (sourceId: string | null | undefined) => boolean;
  toggleSlice: (slice: DataSlice, source?: ProjectSource | null) => void;
  playSlice: (slice: DataSlice, source?: ProjectSource | null) => void;
  pause: () => void;
  stop: () => void;
  seek: (timeSec: number) => void;
  seekSlice: (slice: DataSlice, source: ProjectSource | null | undefined, timeSec: number) => void;
  markMediaElementError: (sourceId: string, slice?: DataSlice, source?: ProjectSource | null) => void;
}

export function useMediaSegmentPlayer(options?: UseMediaSegmentPlayerOptions): UseMediaSegmentPlayerResult {
  const projectId = options?.projectId ?? null;
  const ctrlRef = useRef<MediaSegmentController | null>(null);
  ctrlRef.current ??= createMediaSegmentController({ projectId });
  const refCbs = useRef(new Map<string, (el: HTMLMediaElement | null) => void>());
  const [playerState, setPlayerState] = useState<MediaSegmentPlayerState>(() => ctrlRef.current!.getState());

  useEffect(() => {
    const ctrl = ctrlRef.current!;
    const unsub = ctrl.subscribe(setPlayerState);
    return () => {
      unsub();
      ctrl.dispose();
    };
  }, []);
  useEffect(() => {
    ctrlRef.current?.setProjectId(projectId);
  }, [projectId]);

  const getMediaRefCallback = useCallback((sliceId: string) => {
    let cb = refCbs.current.get(sliceId);
    if (!cb) {
      cb = (el: HTMLMediaElement | null) => ctrlRef.current?.registerMediaElement(sliceId, el);
      refCbs.current.set(sliceId, cb);
    }
    return cb;
  }, []);

  const isSlicePlaying = useCallback((sliceId: string) => playerState.activeSliceId === sliceId && playerState.isPlaying, [playerState.activeSliceId, playerState.isPlaying]);
  const getSliceMediaUrl = useCallback(
    (src: ProjectSource | null | undefined) => (!src || playerState.failedSourceIds.includes(src.id) ? null : resolveSourceMediaUrl(src, projectId)),
    [playerState.failedSourceIds, projectId],);
  const hasMediaError = useCallback((sid: string | null | undefined) => Boolean(sid && playerState.failedSourceIds.includes(sid)), [playerState.failedSourceIds]);
  const toggleSlice = useCallback((sl: DataSlice, src?: ProjectSource | null) => ctrlRef.current?.toggleSlice(sl, src), []);
  const playSlice = useCallback((sl: DataSlice, src?: ProjectSource | null) => ctrlRef.current?.playSlice(sl, src), []);
  const pause = useCallback(() => ctrlRef.current?.pause(), []);
  const stop = useCallback(() => ctrlRef.current?.stop(), []);
  const seek = useCallback((t: number) => ctrlRef.current?.seek(t), []);
  const seekSlice = useCallback((sl: DataSlice, src: ProjectSource | null | undefined, t: number) => ctrlRef.current?.seekSlice(sl, src, t), []);
  const markMediaElementError = useCallback((sid: string, sl?: DataSlice, src?: ProjectSource | null) => ctrlRef.current?.markSourceError(sid, sl, src), []);

  return {
    ...playerState, getMediaRefCallback, isSlicePlaying, getSliceMediaUrl, hasMediaError,
    toggleSlice, playSlice, pause, stop, seek, seekSlice, markMediaElementError,
  };
}
