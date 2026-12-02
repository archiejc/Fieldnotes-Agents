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
  setIntervalFn?: (
    cb: () => void,
    ms: number,
  ) => ReturnType<typeof globalThis.setInterval>;
  clearIntervalFn?: (
    handle: ReturnType<typeof globalThis.setInterval>,
  ) => void;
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
  seekSlice(
    slice: DataSlice,
    source: ProjectSource | null | undefined,
    timeSec: number,
  ): void;
  markSourceError(
    sourceId: string,
    fallbackSlice?: DataSlice,
    fallbackSource?: ProjectSource | null,
  ): void;
  tickFallback(deltaSec?: number): void;
  dispose(): void;
  destroy(): void;
}

/**
 * Resolves the real HTTP 206 Range media endpoint URL for a source:
 * - Uses `source.mediaUrl` when non-empty (local `/api/.../media` or S3 presigned URL).
 * - Constructs `/api/projects/:projectId/sources/:sourceId/media` when `source.hasBlob` is true.
 * - Returns `null` when `!source.hasBlob && !source.mediaUrl` (e.g. Case #04 blobless seed sources SRC-03 & SRC-05).
 */
export function resolveSourceMediaUrl(
  source: Pick<ProjectSource, 'id' | 'mediaUrl' | 'hasBlob'> | null | undefined,
  projectId?: string | null,
): string | null {
  if (!source) return null;
  const explicit =
    typeof source.mediaUrl === 'string' ? source.mediaUrl.trim() : '';
  if (explicit.length > 0) return explicit;
  if (source.hasBlob && projectId && projectId.trim().length > 0) {
    return `/api/projects/${encodeURIComponent(projectId.trim())}/sources/${encodeURIComponent(source.id)}/media`;
  }
  return null;
}

export function resolveSliceSegmentRange(
  slice: Pick<DataSlice, 'audioRangeSec' | 'videoRangeSec'> | null | undefined,
): [number, number] | null {
  if (!slice) return null;
  const raw = slice.audioRangeSec ?? slice.videoRangeSec;
  if (!raw) return null;
  const startSec = Number.isFinite(raw[0]) ? Math.max(0, raw[0]) : 0;
  const endSec = Number.isFinite(raw[1])
    ? Math.max(startSec, raw[1])
    : startSec;
  return [startSec, endSec];
}

export function clampSegmentTime(
  timeSec: number,
  startSec: number,
  endSec: number,
): number {
  const safeStart = Number.isFinite(startSec) ? Math.max(0, startSec) : 0;
  const safeEnd = Number.isFinite(endSec)
    ? Math.max(safeStart, endSec)
    : safeStart;
  if (!Number.isFinite(timeSec)) return safeStart;
  return Math.min(safeEnd, Math.max(safeStart, timeSec));
}

export function clampToSegmentRange(
  sec: number,
  range: [number, number],
): number {
  return clampSegmentTime(sec, range[0], range[1]);
}

export function computeSegmentProgressPct(
  currentTime: number,
  startSec: number,
  endSec: number,
): number {
  if (
    !Number.isFinite(currentTime) ||
    !Number.isFinite(startSec) ||
    !Number.isFinite(endSec) ||
    !(endSec > startSec)
  ) {
    return 0;
  }
  const span = endSec - startSec;
  if (!Number.isFinite(span) || span <= 0) {
    return 0;
  }
  const rawPct = ((currentTime - startSec) / span) * 100;
  if (!Number.isFinite(rawPct)) {
    return currentTime >= endSec ? 100 : 0;
  }
  return Math.min(100, Math.max(0, rawPct));
}

const INITIAL_STATE: MediaSegmentPlayerState = {
  activeSliceId: null,
  activeSourceId: null,
  isPlaying: false,
  mode: 'idle',
  mediaUrl: null,
  startSec: 0,
  endSec: 0,
  currentTime: 0,
  progressPct: 0,
  failedSourceIds: [],
};

export function createMediaSegmentController(
  options?: MediaSegmentControllerOptions,
): MediaSegmentController {
  let currentProjectId = options?.projectId ?? null;
  const setIntervalImpl =
    options?.setIntervalFn ??
    ((cb: () => void, ms: number) => globalThis.setInterval(cb, ms));
  const clearIntervalImpl =
    options?.clearIntervalFn ??
    ((handle: ReturnType<typeof globalThis.setInterval>) =>
      globalThis.clearInterval(handle));

  let state: MediaSegmentPlayerState = { ...INITIAL_STATE };
  const listeners = new Set<(next: MediaSegmentPlayerState) => void>();
  const elementsBySliceId = new Map<string, MediaElementLike>();
  const failedSources = new Set<string>();

  let activeNativeElement: MediaElementLike | null = null;
  let detachNativeListeners: (() => void) | null = null;
  let fallbackInterval: ReturnType<typeof globalThis.setInterval> | null = null;
  let fallbackMediaKind: 'audio' | 'video' = 'audio';
  let activeSliceRef: DataSlice | null = null;
  let activeSourceRef: ProjectSource | null = null;
  let audioCtx: AudioContext | null = null;
  let isDisposed = false;
  let playbackGeneration = 0;

  const emit = (patch: Partial<MediaSegmentPlayerState>) => {
    if (isDisposed) return;
    state = {
      ...state,
      ...patch,
      failedSourceIds: Array.from(failedSources),
    };
    options?.onStateChange?.(state);
    for (const listener of listeners) {
      listener(state);
    }
  };

  const playDefaultPulse = (kind: 'audio' | 'video') => {
    if (options?.triggerFallbackPulse) {
      options.triggerFallbackPulse(kind);
      return;
    }
    if (kind === 'video') return;
    if (typeof window === 'undefined') return;
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!AudioCtx) return;
      if (!audioCtx) {
        audioCtx = new AudioCtx();
      }
      if (audioCtx.state === 'suspended') {
        void audioCtx.resume().catch(() => {});
      }
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(320, audioCtx.currentTime);
      gain.gain.setValueAtTime(0.014, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(
        0.0001,
        audioCtx.currentTime + 0.06,
      );
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.065);
    } catch {
      // Ignore headless / sandboxed audio restrictions
    }
  };

  const clearFallbackTimer = () => {
    if (fallbackInterval !== null) {
      clearIntervalImpl(fallbackInterval);
      fallbackInterval = null;
    }
  };

  const cleanupNativeElement = (pauseElement: boolean) => {
    if (detachNativeListeners) {
      detachNativeListeners();
      detachNativeListeners = null;
    }
    if (activeNativeElement && pauseElement) {
      try {
        activeNativeElement.pause();
      } catch {
        // Ignore pause errors on detached elements
      }
    }
    activeNativeElement = null;
  };

  const startFallbackTimer = (kind: 'audio' | 'video') => {
    clearFallbackTimer();
    fallbackMediaKind = kind;
    playDefaultPulse(kind);
    fallbackInterval = setIntervalImpl(() => {
      tickFallback(1);
    }, 1000);
  };

  const attachAndStartNative = (
    el: MediaElementLike,
    url: string,
    targetTime: number,
    startSec: number,
    endSec: number,
    slice: DataSlice,
    source: ProjectSource | null | undefined,
    gen: number,
  ) => {
    cleanupNativeElement(activeNativeElement !== el);
    activeNativeElement = el;

    if (el.src !== undefined && (!el.src || !el.src.endsWith(url))) {
      try {
        el.src = url;
      } catch {
        // Ignore read-only src on custom stubs
      }
    }

    let desiredSeek = clampSegmentTime(targetTime, startSec, endSec);

    const onLoadedMetadata = () => {
      if (isDisposed || gen !== playbackGeneration) return;
      const latestDesired =
        state.activeSliceId === slice.id
          ? clampSegmentTime(state.currentTime, startSec, endSec)
          : desiredSeek;
      desiredSeek = latestDesired;
      if (
        !Number.isFinite(el.currentTime) ||
        Math.abs(el.currentTime - latestDesired) > 0.05 ||
        el.currentTime < startSec - 0.05 ||
        el.currentTime > endSec
      ) {
        try {
          el.currentTime = latestDesired;
        } catch {
          // Ignore seek errors prior to stream readiness
        }
      }
    };

    const onTimeUpdate = () => {
      if (isDisposed || gen !== playbackGeneration) return;
      const rawTime = el.currentTime;
      if (rawTime >= endSec - 0.02) {
        playbackGeneration += 1;
        try {
          el.pause();
        } catch {}
        try {
          el.currentTime = endSec;
        } catch {}
        cleanupNativeElement(false);
        emit({
          isPlaying: false,
          currentTime: endSec,
          progressPct: 100,
        });
        return;
      }
      const clamped = clampSegmentTime(rawTime, startSec, endSec);
      desiredSeek = clamped;
      emit({
        currentTime: clamped,
        progressPct: computeSegmentProgressPct(clamped, startSec, endSec),
      });
    };

    const onEnded = () => {
      if (isDisposed || gen !== playbackGeneration) return;
      playbackGeneration += 1;
      try {
        el.pause();
      } catch {}
      try {
        el.currentTime = endSec;
      } catch {}
      cleanupNativeElement(false);
      emit({
        isPlaying: false,
        currentTime: endSec,
        progressPct: 100,
      });
    };

    const onError = () => {
      if (isDisposed) return;
      const sid = source?.id ?? slice.sourceId;
      markSourceError(sid, slice, source ?? null);
    };

    el.addEventListener('loadedmetadata', onLoadedMetadata);
    el.addEventListener('timeupdate', onTimeUpdate);
    el.addEventListener('ended', onEnded);
    el.addEventListener('error', onError);

    detachNativeListeners = () => {
      el.removeEventListener('loadedmetadata', onLoadedMetadata);
      el.removeEventListener('timeupdate', onTimeUpdate);
      el.removeEventListener('ended', onEnded);
      el.removeEventListener('error', onError);
    };

    try {
      el.currentTime = desiredSeek;
    } catch {
      // If metadata isn't loaded yet, onLoadedMetadata performs cold seek
    }

    try {
      const playResult = el.play();
      if (playResult && typeof (playResult as Promise<void>).catch === 'function') {
        (playResult as Promise<void>).catch((err: unknown) => {
          if (isDisposed) return;
          const errName = (err as { name?: string } | null)?.name;
          if (errName === 'AbortError') return;
          const sid = source?.id ?? slice.sourceId;
          markSourceError(sid, slice, source ?? null);
        });
      }
    } catch (err: unknown) {
      if (isDisposed) return;
      const errName = (err as { name?: string } | null)?.name;
      if (errName === 'AbortError') return;
      const sid = source?.id ?? slice.sourceId;
      markSourceError(sid, slice, source ?? null);
    }
  };

  const playSlice = (slice: DataSlice, source?: ProjectSource | null) => {
    if (isDisposed) return;
    const range = resolveSliceSegmentRange(slice);
    if (!range) return;
    const [startSec, endSec] = range;

    playbackGeneration += 1;
    const gen = playbackGeneration;

    const sourceId = source?.id ?? slice.sourceId;
    const url = failedSources.has(sourceId)
      ? null
      : resolveSourceMediaUrl(source, currentProjectId);
    const nextEl =
      url !== null ? (elementsBySliceId.get(slice.id) ?? null) : null;

    const isSameSlice = state.activeSliceId === slice.id;
    let targetTime = startSec;
    if (
      isSameSlice &&
      !state.isPlaying &&
      state.currentTime > startSec &&
      state.currentTime < endSec - 0.02
    ) {
      targetTime = clampSegmentTime(state.currentTime, startSec, endSec);
      cleanupNativeElement(activeNativeElement !== nextEl);
      clearFallbackTimer();
    } else if (!isSameSlice) {
      cleanupNativeElement(true);
      clearFallbackTimer();
    } else {
      cleanupNativeElement(activeNativeElement !== nextEl);
      clearFallbackTimer();
    }

    activeSliceRef = slice;
    activeSourceRef = source ?? null;

    const mediaKind: 'audio' | 'video' =
      source?.modality === 'video' || Boolean(slice.videoRangeSec)
        ? 'video'
        : 'audio';

    // Fallback activates ONLY when `!source.hasBlob && !source.mediaUrl` (or after runtime media error)
    if (url !== null) {
      emit({
        activeSliceId: slice.id,
        activeSourceId: sourceId,
        isPlaying: true,
        mode: 'native',
        mediaUrl: url,
        startSec,
        endSec,
        currentTime: targetTime,
        progressPct: computeSegmentProgressPct(targetTime, startSec, endSec),
      });

      if (nextEl) {
        attachAndStartNative(
          nextEl,
          url,
          targetTime,
          startSec,
          endSec,
          slice,
          source,
          gen,
        );
      }
    } else {
      emit({
        activeSliceId: slice.id,
        activeSourceId: sourceId,
        isPlaying: true,
        mode: 'fallback',
        mediaUrl: null,
        startSec,
        endSec,
        currentTime: targetTime,
        progressPct: computeSegmentProgressPct(targetTime, startSec, endSec),
      });
      startFallbackTimer(mediaKind);
    }
  };

  const pause = () => {
    if (isDisposed || !state.isPlaying) return;
    playbackGeneration += 1;
    clearFallbackTimer();
    cleanupNativeElement(true);
    emit({
      isPlaying: false,
      currentTime: clampSegmentTime(
        state.currentTime,
        state.startSec,
        state.endSec,
      ),
    });
  };

  const stop = () => {
    if (isDisposed) return;
    playbackGeneration += 1;
    clearFallbackTimer();
    cleanupNativeElement(true);
    activeSliceRef = null;
    activeSourceRef = null;
    emit({
      activeSliceId: null,
      activeSourceId: null,
      isPlaying: false,
      mode: 'idle',
      mediaUrl: null,
      startSec: 0,
      endSec: 0,
      currentTime: 0,
      progressPct: 0,
    });
  };

  const toggleSlice = (slice: DataSlice, source?: ProjectSource | null) => {
    if (isDisposed) return;
    if (state.activeSliceId === slice.id && state.isPlaying) {
      pause();
      return;
    }
    playSlice(slice, source);
  };

  const seek = (timeSec: number) => {
    if (isDisposed || !state.activeSliceId) return;
    const clamped = clampSegmentTime(timeSec, state.startSec, state.endSec);
    if (state.mode === 'native') {
      const el =
        activeNativeElement ?? elementsBySliceId.get(state.activeSliceId) ?? null;
      if (el) {
        try {
          el.currentTime = clamped;
        } catch {}
      }
    }
    emit({
      currentTime: clamped,
      progressPct: computeSegmentProgressPct(
        clamped,
        state.startSec,
        state.endSec,
      ),
    });
  };

  const seekSlice = (
    slice: DataSlice,
    source: ProjectSource | null | undefined,
    timeSec: number,
  ) => {
    if (isDisposed) return;
    const range = resolveSliceSegmentRange(slice);
    if (!range) return;
    const [startSec, endSec] = range;
    const clamped = clampSegmentTime(timeSec, startSec, endSec);

    if (state.activeSliceId === slice.id) {
      seek(clamped);
      return;
    }

    playbackGeneration += 1;
    cleanupNativeElement(true);
    clearFallbackTimer();
    activeSliceRef = slice;
    activeSourceRef = source ?? null;
    const sourceId = source?.id ?? slice.sourceId;
    const url = failedSources.has(sourceId)
      ? null
      : resolveSourceMediaUrl(source, currentProjectId);

    if (url !== null) {
      const el = elementsBySliceId.get(slice.id);
      if (el) {
        try {
          el.currentTime = clamped;
        } catch {}
      }
    }

    emit({
      activeSliceId: slice.id,
      activeSourceId: sourceId,
      isPlaying: false,
      mode: url !== null ? 'native' : 'fallback',
      mediaUrl: url,
      startSec,
      endSec,
      currentTime: clamped,
      progressPct: computeSegmentProgressPct(clamped, startSec, endSec),
    });
  };

  const markSourceError = (
    sourceId: string,
    fallbackSlice?: DataSlice,
    fallbackSource?: ProjectSource | null,
  ) => {
    if (isDisposed) return;
    const hadFailure = sourceId ? failedSources.has(sourceId) : true;
    if (sourceId) {
      failedSources.add(sourceId);
    }

    const matchesActiveSource =
      Boolean(sourceId) && state.activeSourceId === sourceId;
    const matchesActiveSliceWithoutSource =
      !sourceId &&
      fallbackSlice !== undefined &&
      state.activeSliceId === fallbackSlice.id;
    const matchesActive =
      matchesActiveSource || matchesActiveSliceWithoutSource;
    const wasPlayingThis = state.isPlaying && matchesActive;

    if (wasPlayingThis) {
      const preferActiveSlice =
        state.activeSliceId !== null &&
        activeSliceRef !== null &&
        activeSliceRef.id === state.activeSliceId;
      const targetSlice = preferActiveSlice
        ? activeSliceRef
        : (fallbackSlice ?? activeSliceRef);
      const targetSource = preferActiveSlice
        ? (activeSourceRef ?? fallbackSource ?? null)
        : (fallbackSource ?? activeSourceRef ?? null);

      if (
        targetSlice &&
        state.mode === 'fallback' &&
        fallbackInterval !== null &&
        state.activeSliceId === targetSlice.id
      ) {
        if (!hadFailure) {
          emit({});
        }
        return;
      }

      playbackGeneration += 1;
      cleanupNativeElement(true);
      clearFallbackTimer();
      if (targetSlice) {
        activeSliceRef = targetSlice;
      }
      activeSourceRef = targetSource;

      const range = targetSlice
        ? (resolveSliceSegmentRange(targetSlice) ?? [
            state.startSec,
            state.endSec,
          ])
        : [state.startSec, state.endSec];
      const [startSec, endSec] = range;
      const resumeAt = clampSegmentTime(state.currentTime, startSec, endSec);
      const kind: 'audio' | 'video' =
        targetSource?.modality === 'video' ||
        Boolean(targetSlice?.videoRangeSec)
          ? 'video'
          : fallbackMediaKind;
      emit({
        activeSliceId: targetSlice?.id ?? state.activeSliceId,
        activeSourceId: sourceId || state.activeSourceId,
        isPlaying: true,
        mode: 'fallback',
        mediaUrl: null,
        startSec,
        endSec,
        currentTime: resumeAt,
        progressPct: computeSegmentProgressPct(resumeAt, startSec, endSec),
      });
      startFallbackTimer(kind);
      return;
    }

    // Paused on the broken source/slice: ensure mode='fallback' and mediaUrl=null
    // so activeSourceId in failedSourceIds NEVER coexists with mode='native' or non-null mediaUrl.
    if (!state.isPlaying && state.activeSliceId !== null && matchesActive) {
      playbackGeneration += 1;
      cleanupNativeElement(true);
      clearFallbackTimer();
      if (state.mode !== 'fallback' || state.mediaUrl !== null || !hadFailure) {
        emit({
          mode: 'fallback',
          mediaUrl: null,
        });
      }
      return;
    }

    // Unrelated source error while another source is playing (or idle): leave active playback untouched
    if (!hadFailure) {
      emit({});
    }
  };

  const tickFallback = (deltaSec = 1) => {
    if (isDisposed || state.mode !== 'fallback' || !state.isPlaying) return;
    const step = Number.isFinite(deltaSec) ? Math.max(0, deltaSec) : 1;
    const nextTime = state.currentTime + step;
    if (nextTime >= state.endSec) {
      playbackGeneration += 1;
      clearFallbackTimer();
      emit({
        isPlaying: false,
        currentTime: state.endSec,
        progressPct: 100,
      });
      return;
    }
    if (
      Math.floor(nextTime - state.startSec) > 0 &&
      Math.floor(nextTime - state.startSec) % 5 === 0
    ) {
      playDefaultPulse(fallbackMediaKind);
    }
    emit({
      currentTime: nextTime,
      progressPct: computeSegmentProgressPct(
        nextTime,
        state.startSec,
        state.endSec,
      ),
    });
  };

  const registerMediaElement = (
    sliceId: string,
    element: MediaElementLike | null,
  ) => {
    if (isDisposed) return;
    if (!element) {
      const prev = elementsBySliceId.get(sliceId);
      elementsBySliceId.delete(sliceId);
      if (prev && prev === activeNativeElement) {
        if (
          state.isPlaying &&
          state.mode === 'native' &&
          state.activeSliceId === sliceId
        ) {
          pause();
        } else {
          cleanupNativeElement(true);
        }
      }
      return;
    }
    const prev = elementsBySliceId.get(sliceId);
    elementsBySliceId.set(sliceId, element);
    if (
      state.activeSliceId === sliceId &&
      state.mode === 'native' &&
      state.isPlaying &&
      state.mediaUrl &&
      activeNativeElement !== element &&
      activeSliceRef
    ) {
      attachAndStartNative(
        element,
        state.mediaUrl,
        state.currentTime,
        state.startSec,
        state.endSec,
        activeSliceRef,
        activeSourceRef,
        playbackGeneration,
      );
    } else if (prev && prev !== element && prev === activeNativeElement) {
      cleanupNativeElement(true);
    }
  };

  const setProjectId = (nextProjectId?: string | null) => {
    if (isDisposed) return;
    const normalized = nextProjectId ?? null;
    if (normalized === currentProjectId) return;
    currentProjectId = normalized;
    if (state.activeSliceId !== null) {
      stop();
    }
  };

  const subscribe = (listener: (next: MediaSegmentPlayerState) => void) => {
    if (isDisposed) {
      return () => {};
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const dispose = () => {
    if (isDisposed) return;
    isDisposed = true;
    playbackGeneration += 1;
    clearFallbackTimer();
    cleanupNativeElement(true);
    elementsBySliceId.clear();
    listeners.clear();
    activeSliceRef = null;
    activeSourceRef = null;
    if (audioCtx) {
      void audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    state = { ...INITIAL_STATE };
  };

  return {
    getState: () => state,
    setProjectId,
    subscribe,
    registerMediaElement,
    playSlice,
    pause,
    stop,
    toggleSlice,
    seek,
    seekSlice,
    markSourceError,
    tickFallback,
    dispose,
    destroy: dispose,
  };
}

export interface UseMediaSegmentPlayerOptions {
  projectId?: string | null;
}

export interface UseMediaSegmentPlayerResult extends MediaSegmentPlayerState {
  getMediaRefCallback: (
    sliceId: string,
  ) => (el: HTMLMediaElement | null) => void;
  isSlicePlaying: (sliceId: string) => boolean;
  getSliceMediaUrl: (source: ProjectSource | null | undefined) => string | null;
  hasMediaError: (sourceId: string | null | undefined) => boolean;
  toggleSlice: (slice: DataSlice, source?: ProjectSource | null) => void;
  playSlice: (slice: DataSlice, source?: ProjectSource | null) => void;
  pause: () => void;
  stop: () => void;
  seek: (timeSec: number) => void;
  seekSlice: (
    slice: DataSlice,
    source: ProjectSource | null | undefined,
    timeSec: number,
  ) => void;
  markMediaElementError: (
    sourceId: string,
    slice?: DataSlice,
    source?: ProjectSource | null,
  ) => void;
}

export function useMediaSegmentPlayer(
  options?: UseMediaSegmentPlayerOptions,
): UseMediaSegmentPlayerResult {
  const projectId = options?.projectId ?? null;
  const controllerRef = useRef<MediaSegmentController | null>(null);
  if (controllerRef.current === null) {
    controllerRef.current = createMediaSegmentController({ projectId });
  }
  const refCallbacksRef = useRef<
    Map<string, (el: HTMLMediaElement | null) => void>
  >(new Map());

  const [playerState, setPlayerState] = useState<MediaSegmentPlayerState>(() =>
    controllerRef.current!.getState(),
  );

  useEffect(() => {
    const ctrl = controllerRef.current!;
    const unsubscribe = ctrl.subscribe((next) => {
      setPlayerState(next);
    });
    return () => {
      unsubscribe();
      ctrl.dispose();
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.setProjectId(projectId);
  }, [projectId]);

  const getMediaRefCallback = useCallback((sliceId: string) => {
    let cb = refCallbacksRef.current.get(sliceId);
    if (!cb) {
      cb = (el: HTMLMediaElement | null) => {
        controllerRef.current?.registerMediaElement(sliceId, el);
      };
      refCallbacksRef.current.set(sliceId, cb);
    }
    return cb;
  }, []);

  const isSlicePlaying = useCallback(
    (sliceId: string) =>
      playerState.activeSliceId === sliceId && playerState.isPlaying,
    [playerState.activeSliceId, playerState.isPlaying],
  );

  const getSliceMediaUrl = useCallback(
    (source: ProjectSource | null | undefined) => {
      if (!source) return null;
      if (playerState.failedSourceIds.includes(source.id)) return null;
      return resolveSourceMediaUrl(source, projectId);
    },
    [playerState.failedSourceIds, projectId],
  );

  const hasMediaError = useCallback(
    (sourceId: string | null | undefined) =>
      Boolean(sourceId && playerState.failedSourceIds.includes(sourceId)),
    [playerState.failedSourceIds],
  );

  const toggleSlice = useCallback(
    (slice: DataSlice, source?: ProjectSource | null) => {
      controllerRef.current?.toggleSlice(slice, source);
    },
    [],
  );

  const playSlice = useCallback(
    (slice: DataSlice, source?: ProjectSource | null) => {
      controllerRef.current?.playSlice(slice, source);
    },
    [],
  );

  const pause = useCallback(() => {
    controllerRef.current?.pause();
  }, []);

  const stop = useCallback(() => {
    controllerRef.current?.stop();
  }, []);

  const seek = useCallback((timeSec: number) => {
    controllerRef.current?.seek(timeSec);
  }, []);

  const seekSlice = useCallback(
    (
      slice: DataSlice,
      source: ProjectSource | null | undefined,
      timeSec: number,
    ) => {
      controllerRef.current?.seekSlice(slice, source, timeSec);
    },
    [],
  );

  const markMediaElementError = useCallback(
    (sourceId: string, slice?: DataSlice, source?: ProjectSource | null) => {
      controllerRef.current?.markSourceError(sourceId, slice, source);
    },
    [],
  );

  return {
    ...playerState,
    getMediaRefCallback,
    isSlicePlaying,
    getSliceMediaUrl,
    hasMediaError,
    toggleSlice,
    playSlice,
    pause,
    stop,
    seek,
    seekSlice,
    markMediaElementError,
  };
}
