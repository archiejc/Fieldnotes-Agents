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
import {
  KINETIC_RELIEF_TOKENS,
  KINETIC_RELIEF_TOKENS_DARK,
} from '../lib/designTokens';
import {
  createTokenWidthMeasurer,
  renderKineticReliefFrame,
  waitForReliefFontsReady,
} from './kineticReliefRenderer';

export interface KineticReliefCoverProps {
  onEnterWorkbench: () => void;
  initialReducedMotion?: boolean;
}

function readViewportSize(): { width: number; height: number; dpr: number } {
  if (typeof window === 'undefined') {
    return { width: 1440, height: 900, dpr: 1 };
  }
  return {
    width: window.innerWidth || 1440,
    height: window.innerHeight || 900,
    dpr: Math.min(window.devicePixelRatio || 1, 2),
  };
}

export function KineticReliefCover({
  onEnterWorkbench,
  initialReducedMotion,
}: KineticReliefCoverProps) {
  const { locale } = useLocale();
  const { resolvedTheme } = useTheme();
  const copy = useMemo(() => getKineticCoverCopy(locale), [locale]);

  const [reducedMotion, setReducedMotion] = useState<boolean>(
    () => initialReducedMotion ?? detectPrefersReducedMotion(),
  );
  const [pointerActive, setPointerActive] = useState<boolean>(false);
  const [keycapHovered, setKeycapHovered] = useState<boolean>(false);
  const [keycapPressed, setKeycapPressed] = useState<boolean>(false);
  const [keycapBounds, setKeycapBounds] = useState<EnterKeycapScreenBounds>(() =>
    computeEnterKeycapScreenBounds(createReliefCamera(1440, 900)),
  );

  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const enterBtnRef = useRef<HTMLButtonElement | null>(null);

  const cameraRef = useRef<ReliefCamera>(createReliefCamera(1440, 900));
  const gridRef = useRef<ReliefGridBlock[]>([]);
  const dprRef = useRef<number>(1);
  const fontsReadyRef = useRef<boolean>(false);
  const elapsedSecRef = useRef<number>(0);
  const probeRef = useRef<PointerProbeState>(createInitialPointerProbe());
  const keycapMixRef = useRef<{ hoverMix: number; pressMix: number }>({
    hoverMix: 0,
    pressMix: 0,
  });

  const themeRef = useRef(resolvedTheme);
  themeRef.current = resolvedTheme;
  const reducedMotionRef = useRef<boolean>(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  const pointerActiveRef = useRef<boolean>(pointerActive);
  pointerActiveRef.current = pointerActive;
  const keycapHoveredRef = useRef<boolean>(keycapHovered);
  keycapHoveredRef.current = keycapHovered;
  const keycapPressedRef = useRef<boolean>(keycapPressed);
  keycapPressedRef.current = keycapPressed;

  const enteringRef = useRef<boolean>(false);
  const enterElapsedSecRef = useRef<number>(0);
  const enteredDispatchedRef = useRef<boolean>(false);
  const enterFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  const onEnterRef = useRef(onEnterWorkbench);
  onEnterRef.current = onEnterWorkbench;

  const paintBlankPaper = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const safeDpr = dprRef.current > 0 ? dprRef.current : 1;
    const cam = cameraRef.current;
    ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.fillStyle =
      themeRef.current === 'dark'
        ? KINETIC_RELIEF_TOKENS_DARK.paperBg
        : KINETIC_RELIEF_TOKENS.paperBg;
    ctx.fillRect(0, 0, cam.vw, cam.vh);
  }, []);

  const drawCurrentFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!fontsReadyRef.current) {
      paintBlankPaper();
      return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    renderKineticReliefFrame(ctx, {
      camera: cameraRef.current,
      dpr: dprRef.current,
      grid: gridRef.current,
      timeSec: elapsedSecRef.current,
      probe: probeRef.current,
      keycap: keycapMixRef.current,
      theme: themeRef.current,
    });
  }, [paintBlankPaper]);

  const syncViewportAndGrid = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const { width, height, dpr } = readViewportSize();

    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;

    dprRef.current = dpr;
    const camera = createReliefCamera(width, height);
    cameraRef.current = camera;
    setKeycapBounds(computeEnterKeycapScreenBounds(camera));

    if (!fontsReadyRef.current) {
      paintBlankPaper();
      return;
    }

    const ctx = canvas.getContext('2d');
    const measureTokenWidth = createTokenWidthMeasurer(ctx);
    gridRef.current = buildReliefWordGrid(camera, measureTokenWidth);
    drawCurrentFrame();
  }, [drawCurrentFrame, paintBlankPaper]);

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

    if (
      reducedMotionRef.current ||
      typeof window === 'undefined' ||
      typeof window.requestAnimationFrame !== 'function'
    ) {
      dispatchEnterOnce();
      return;
    }

    if (enteringRef.current) return;
    enteringRef.current = true;
    enterElapsedSecRef.current = 0;
    keycapPressedRef.current = true;
    setKeycapPressed(true);

    enterFallbackTimerRef.current = setTimeout(() => {
      dispatchEnterOnce();
    }, 160);
  }, [dispatchEnterOnce]);

  useEffect(() => {
    return () => {
      if (enterFallbackTimerRef.current !== null) {
        clearTimeout(enterFallbackTimerRef.current);
        enterFallbackTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      initialReducedMotion !== undefined ||
      typeof window.matchMedia !== 'function'
    ) {
      return;
    }

    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    const syncReduced = (matches: boolean) => {
      setReducedMotion(matches);
      if (matches) {
        probeRef.current = createInitialPointerProbe();
        if (pointerActiveRef.current) {
          pointerActiveRef.current = false;
          setPointerActive(false);
        }
      }
    };
    syncReduced(mql.matches);

    const onChange = (e: MediaQueryListEvent) => syncReduced(e.matches);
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
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d') ?? null;
      const measureTokenWidth = createTokenWidthMeasurer(ctx);
      gridRef.current = buildReliefWordGrid(
        cameraRef.current,
        measureTokenWidth,
      );
      drawCurrentFrame();
    });

    const onResize = () => {
      syncViewportAndGrid();
    };
    window.addEventListener('resize', onResize, { passive: true });
    return () => {
      cancelled = true;
      window.removeEventListener('resize', onResize);
    };
  }, [syncViewportAndGrid, drawCurrentFrame]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    drawCurrentFrame();
  }, [resolvedTheme, drawCurrentFrame]);

  useEffect(() => {
    if (typeof window === 'undefined' || reducedMotion) {
      return;
    }

    let rafId: number | null = null;
    let prevMs: number | null = null;

    const tick = (nowMs: number) => {
      const dtSec =
        prevMs === null
          ? 1 / 60
          : Math.max(0.001, Math.min(0.05, (nowMs - prevMs) / 1000));
      prevMs = nowMs;

      elapsedSecRef.current += dtSec;
      probeRef.current = stepPointerProbe(probeRef.current, dtSec);

      const mixAlpha = 1 - Math.exp(-dtSec * 18);
      const targetHover =
        keycapHoveredRef.current || enteringRef.current ? 1 : 0;
      keycapMixRef.current.hoverMix +=
        (targetHover - keycapMixRef.current.hoverMix) * mixAlpha;

      if (enteringRef.current) {
        enterElapsedSecRef.current += dtSec;
        const u = clamp(enterElapsedSecRef.current / 0.12, 0, 1);
        const monotonicEaseOut = 1 - (1 - u) * (1 - u);
        keycapMixRef.current.pressMix = Math.max(
          keycapMixRef.current.pressMix,
          monotonicEaseOut,
        );
        if (fontsReadyRef.current) {
          drawCurrentFrame();
        }
        if (u >= 1) {
          dispatchEnterOnce();
          return;
        }
      } else {
        const targetPress = keycapPressedRef.current ? 1 : 0;
        keycapMixRef.current.pressMix +=
          (targetPress - keycapMixRef.current.pressMix) * mixAlpha;
        if (fontsReadyRef.current) {
          drawCurrentFrame();
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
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
    probeRef.current = {
      ...probeRef.current,
      active: false,
    };
    if (pointerActiveRef.current) {
      pointerActiveRef.current = false;
      setPointerActive(false);
    }
  }, []);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (reducedMotionRef.current) {
      return;
    }
    const targetEl = e.target as Element | null;
    if (targetEl?.closest('[data-testid="kinetic-cover-enter-btn"]')) {
      clearPointerProbe();
      return;
    }

    const rect = rootRef.current?.getBoundingClientRect();
    const sx = rect ? e.clientX - rect.left : e.clientX;
    const sy = rect ? e.clientY - rect.top : e.clientY;
    const { wx, wz } = screenToGroundWorld(sx, sy, cameraRef.current);

    if (shouldYieldPointerToMonument(wx, wz)) {
      clearPointerProbe();
      return;
    }

    const prev = probeRef.current;
    const snapPos = !prev.active && prev.strength <= 0.005;
    probeRef.current = {
      active: true,
      wx: snapPos ? wx : prev.wx,
      wz: snapPos ? wz : prev.wz,
      targetWx: wx,
      targetWz: wz,
      strength: prev.strength,
    };

    if (!pointerActiveRef.current) {
      pointerActiveRef.current = true;
      setPointerActive(true);
    }
  };

  const handleKeycapPointerEnter = () => {
    clearPointerProbe();
    keycapHoveredRef.current = true;
    setKeycapHovered(true);
  };

  const handleKeycapPointerLeave = () => {
    keycapHoveredRef.current = false;
    setKeycapHovered(false);
    if (!enteringRef.current) {
      keycapPressedRef.current = false;
      setKeycapPressed(false);
    }
  };

  const handleKeycapPointerDown = () => {
    clearPointerProbe();
    keycapPressedRef.current = true;
    setKeycapPressed(true);
  };

  const handleKeycapPointerUp = () => {
    if (!enteringRef.current) {
      keycapPressedRef.current = false;
      setKeycapPressed(false);
    }
  };

  const keycapState = keycapPressed
    ? 'pressed'
    : keycapHovered
      ? 'hovered'
      : 'rest';

  return (
    <div
      ref={rootRef}
      data-testid="kinetic-cover-root"
      data-theme={resolvedTheme}
      data-motion-state={reducedMotion ? 'paused' : 'running'}
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
      data-pointer-active={pointerActive ? 'true' : 'false'}
      onPointerMove={handlePointerMove}
      onPointerLeave={clearPointerProbe}
      className="fixed inset-0 z-[60] w-screen h-dvh overflow-hidden select-none bg-[var(--cover-bg)]"
    >
      <canvas
        ref={canvasRef}
        data-testid="kinetic-relief-canvas"
        aria-hidden="true"
        className="block w-full h-full pointer-events-none"
      />

      <button
        ref={enterBtnRef}
        type="button"
        data-testid="kinetic-cover-enter-btn"
        data-keycap-state={keycapState}
        aria-label={copy.enterCta}
        title={copy.enterCta}
        onPointerEnter={handleKeycapPointerEnter}
        onPointerLeave={handleKeycapPointerLeave}
        onPointerDown={handleKeycapPointerDown}
        onPointerUp={handleKeycapPointerUp}
        onPointerCancel={handleKeycapPointerUp}
        onFocus={() => {
          keycapHoveredRef.current = true;
          setKeycapHovered(true);
        }}
        onBlur={() => {
          keycapHoveredRef.current = false;
          setKeycapHovered(false);
          if (!enteringRef.current) {
            keycapPressedRef.current = false;
            setKeycapPressed(false);
          }
        }}
        onClick={triggerEnterWorkbench}
        style={{
          left: `${keycapBounds.left}px`,
          top: `${keycapBounds.top}px`,
          width: `${keycapBounds.width}px`,
          height: `${keycapBounds.height}px`,
        }}
        className="absolute z-20 bg-transparent border-0 p-0 rounded-[16px] cursor-pointer focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-4"
      />
    </div>
  );
}
