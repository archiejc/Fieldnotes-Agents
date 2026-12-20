import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale } from '../domain/i18n';
import { useTheme } from '../domain/theme';
import {
  buildReliefWordGrid,
  clamp,
  computeEnterKeycapScreenBounds,
  createInitialPointerProbe,
  createReliefCamera,
  detectPrefersReducedMotion,
  getKineticCoverCopy,
  screenToGroundWorld,
  shouldYieldPointerToMonument,
  stepPointerProbe,
  type EnterKeycapScreenBounds,
  type PointerProbeState,
  type ReliefCamera,
  type ReliefGridBlock,
} from '../domain/kineticReliefState';
import { KINETIC_RELIEF_TOKENS, KINETIC_RELIEF_TOKENS_DARK } from '../lib/designTokens';
import { createTokenWidthMeasurer, renderKineticReliefFrame, waitForReliefFontsReady } from './kineticReliefRenderer';

export interface KineticReliefCoverProps {
  onEnterWorkbench: () => void;
  initialReducedMotion?: boolean;
}

const readViewportSize = () =>
  typeof window === 'undefined'
    ? { width: 1440, height: 900, dpr: 1 }
    : { width: window.innerWidth || 1440, height: window.innerHeight || 900, dpr: Math.min(window.devicePixelRatio || 1, 2) };

const useLatestRef = <T,>(value: T) => {
  const ref = useRef(value);
  ref.current = value;
  return ref;
};

export function KineticReliefCover({ onEnterWorkbench, initialReducedMotion }: KineticReliefCoverProps) {
  const { locale } = useLocale();
  const { resolvedTheme } = useTheme();
  const copy = useMemo(() => getKineticCoverCopy(locale), [locale]);

  const [reducedMotion, setReducedMotion] = useState<boolean>(() => initialReducedMotion ?? detectPrefersReducedMotion());
  const [pointerActive, setPointerActive] = useState(false);
  const [keycapHovered, setKeycapHovered] = useState(false);
  const [keycapPressed, setKeycapPressed] = useState(false);
  const [keycapBounds, setKeycapBounds] = useState<EnterKeycapScreenBounds>(() =>
    computeEnterKeycapScreenBounds(createReliefCamera(1440, 900)),);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const cameraRef = useRef<ReliefCamera>(createReliefCamera(1440, 900));
  const gridRef = useRef<ReliefGridBlock[]>([]);
  const dprRef = useRef(1);
  const fontsReadyRef = useRef(false);
  const elapsedSecRef = useRef(0);
  const probeRef = useRef<PointerProbeState>(createInitialPointerProbe());
  const keycapMixRef = useRef({ hoverMix: 0, pressMix: 0 });
  const themeRef = useLatestRef(resolvedTheme);
  const reducedMotionRef = useLatestRef(reducedMotion);
  const pointerActiveRef = useLatestRef(pointerActive);
  const keycapHoveredRef = useLatestRef(keycapHovered);
  const keycapPressedRef = useLatestRef(keycapPressed);
  const enteringRef = useRef(false);
  const enterElapsedSecRef = useRef(0);
  const enteredDispatchedRef = useRef(false);
  const enterFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onEnterRef = useLatestRef(onEnterWorkbench);

  const paintBlankPaper = useCallback(() => {
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    const safeDpr = dprRef.current > 0 ? dprRef.current : 1;
    ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle = (themeRef.current === 'dark' ? KINETIC_RELIEF_TOKENS_DARK : KINETIC_RELIEF_TOKENS).paperBg;
    ctx.fillRect(0, 0, cameraRef.current.vw, cameraRef.current.vh);
  }, []);

  const drawCurrentFrame = useCallback(() => {
    const ctx = canvasRef.current?.getContext('2d');
    if (!ctx) return;
    if (!fontsReadyRef.current) {
      paintBlankPaper();
      return;
    }
    renderKineticReliefFrame(ctx, {
      camera: cameraRef.current, dpr: dprRef.current, grid: gridRef.current,
      timeSec: elapsedSecRef.current, probe: probeRef.current, keycap: keycapMixRef.current, theme: themeRef.current,});
  }, [paintBlankPaper]);

  const rebuildGridAndDraw = useCallback(() => {
    const ctx = canvasRef.current?.getContext('2d') ?? null;
    gridRef.current = buildReliefWordGrid(cameraRef.current, createTokenWidthMeasurer(ctx));
    drawCurrentFrame();
  }, [drawCurrentFrame]);

  const syncViewportAndGrid = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { width, height, dpr } = readViewportSize();
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    dprRef.current = dpr;
    cameraRef.current = createReliefCamera(width, height);
    setKeycapBounds(computeEnterKeycapScreenBounds(cameraRef.current));
    if (fontsReadyRef.current) rebuildGridAndDraw();
    else paintBlankPaper();
  }, [paintBlankPaper, rebuildGridAndDraw]);

  const dispatchEnterOnce = useCallback(() => {
    if (enteredDispatchedRef.current) return;
    enteredDispatchedRef.current = true;
    if (enterFallbackTimerRef.current !== null) {
      clearTimeout(enterFallbackTimerRef.current);
      enterFallbackTimerRef.current = null;
    }
    onEnterRef.current();
  }, []);

  const triggerEnterWorkbench = useCallback(() => {
    if (enteredDispatchedRef.current) return;
    if (reducedMotionRef.current || typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') {
      dispatchEnterOnce();
      return;
    }
    if (enteringRef.current) return;
    enteringRef.current = true;
    enterElapsedSecRef.current = 0;
    keycapPressedRef.current = true;
    setKeycapPressed(true);
    enterFallbackTimerRef.current = setTimeout(dispatchEnterOnce, 160);
  }, [dispatchEnterOnce]);

  useEffect(() => () => {
    if (enterFallbackTimerRef.current !== null) clearTimeout(enterFallbackTimerRef.current);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || initialReducedMotion !== undefined || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = (matches: boolean) => {
      setReducedMotion(matches);
      if (matches) {
        probeRef.current = createInitialPointerProbe();
        if (pointerActiveRef.current) {
          pointerActiveRef.current = false;
          setPointerActive(false);
        }
      }
    };
    sync(mql.matches);
    const onChange = (e: MediaQueryListEvent) => sync(e.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    return undefined;
  }, [initialReducedMotion]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    let cancelled = false;
    syncViewportAndGrid();
    void waitForReliefFontsReady().then(() => {
      if (cancelled) return;
      fontsReadyRef.current = true;
      rebuildGridAndDraw();
    });
    window.addEventListener('resize', syncViewportAndGrid, { passive: true });
    return () => {
      cancelled = true;
      window.removeEventListener('resize', syncViewportAndGrid);
    };
  }, [syncViewportAndGrid, rebuildGridAndDraw]);

  useEffect(() => {
    if (typeof window !== 'undefined') drawCurrentFrame();
  }, [resolvedTheme, drawCurrentFrame]);

  useEffect(() => {
    if (typeof window === 'undefined' || reducedMotion) {
      return;
    }
    let rafId: number | null = null;
    let prevMs: number | null = null;
    const tick = (nowMs: number) => {
      const dt = prevMs === null ? 1 / 60 : Math.max(0.001, Math.min(0.05, (nowMs - prevMs) / 1000));
      prevMs = nowMs;
      elapsedSecRef.current += dt;
      probeRef.current = stepPointerProbe(probeRef.current, dt);
      const alpha = 1 - Math.exp(-dt * 18);
      keycapMixRef.current.hoverMix += ((keycapHoveredRef.current || enteringRef.current ? 1 : 0) - keycapMixRef.current.hoverMix) * alpha;
      if (enteringRef.current) {
        enterElapsedSecRef.current += dt;
        const u = clamp(enterElapsedSecRef.current / 0.12, 0, 1);
        keycapMixRef.current.pressMix = Math.max(keycapMixRef.current.pressMix, 1 - (1 - u) * (1 - u));
        if (fontsReadyRef.current) drawCurrentFrame();
        if (u >= 1) {
          dispatchEnterOnce();
          return;
        }
      } else {
        keycapMixRef.current.pressMix += ((keycapPressedRef.current ? 1 : 0) - keycapMixRef.current.pressMix) * alpha;
        if (fontsReadyRef.current) drawCurrentFrame();
      }
      rafId = window.requestAnimationFrame(tick);
    };
    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
    };
  }, [reducedMotion, drawCurrentFrame, dispatchEnterOnce]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      triggerEnterWorkbench();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [triggerEnterWorkbench]);

  const clearPointerProbe = useCallback(() => {
    probeRef.current = { ...probeRef.current, active: false };
    if (pointerActiveRef.current) {
      pointerActiveRef.current = false;
      setPointerActive(false);
    }
  }, []);

  const setHovered = (v: boolean) => {
    keycapHoveredRef.current = v;
    setKeycapHovered(v);
  };
  const setPressed = (v: boolean) => {
    keycapPressedRef.current = v;
    setKeycapPressed(v);
  };
  const releaseKeycap = (blur: boolean) => {
    if (blur) setHovered(false);
    if (!enteringRef.current) setPressed(false);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (reducedMotionRef.current) {
      return;
    }
    if ((e.target as Element | null)?.closest('[data-testid="kinetic-cover-enter-btn"]')) {
      clearPointerProbe();
      return;
    }
    const rect = rootRef.current?.getBoundingClientRect();
    const { wx, wz } = screenToGroundWorld(rect ? e.clientX - rect.left : e.clientX, rect ? e.clientY - rect.top : e.clientY, cameraRef.current);
    if (shouldYieldPointerToMonument(wx, wz)) {
      clearPointerProbe();
      return;
    }
    const prev = probeRef.current;
    const snap = !prev.active && prev.strength <= 0.005;
    probeRef.current = { active: true, wx: snap ? wx : prev.wx, wz: snap ? wz : prev.wz, targetWx: wx, targetWz: wz, strength: prev.strength };
    if (!pointerActiveRef.current) {
      pointerActiveRef.current = true;
      setPointerActive(true);
    }
  };

  return (
    <div ref={rootRef} data-testid="kinetic-cover-root" data-theme={resolvedTheme} data-motion-state={reducedMotion ? 'paused' : 'running'}
      data-reduced-motion={reducedMotion ? 'true' : 'false'} data-pointer-active={pointerActive ? 'true' : 'false'} onPointerMove={handlePointerMove} onPointerLeave={clearPointerProbe}
      className="fixed inset-0 z-[60] w-screen h-dvh overflow-hidden select-none bg-[var(--cover-bg)]">
      <canvas ref={canvasRef} data-testid="kinetic-relief-canvas" aria-hidden="true" className="block w-full h-full pointer-events-none" />
      <button type="button" data-testid="kinetic-cover-enter-btn" data-keycap-state={keycapPressed ? 'pressed' : keycapHovered ? 'hovered' : 'rest'} aria-label={copy.enterCta}
        title={copy.enterCta} onPointerEnter={() => {
          clearPointerProbe();
          setHovered(true);
        }}
        onPointerLeave={() => releaseKeycap(true)} onPointerDown={() => {
          clearPointerProbe();
          setPressed(true);
        }}
        onPointerUp={() => releaseKeycap(false)} onPointerCancel={() => releaseKeycap(false)} onFocus={() => setHovered(true)} onBlur={() => releaseKeycap(true)}
        onClick={triggerEnterWorkbench} style={{ left: `${keycapBounds.left}px`, top: `${keycapBounds.top}px`, width: `${keycapBounds.width}px`, height: `${keycapBounds.height}px` }}
        className="absolute z-20 bg-transparent border-0 p-0 rounded-[16px] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-4" />
    </div>);
}
