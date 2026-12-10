import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale } from '../domain/i18n';
import {
  buildReliefWordGrid,
  createInitialPointerProbe,
  createReliefCamera,
  detectPrefersReducedMotion,
  getKineticCoverCopy,
  screenToGroundWorld,
  shouldYieldPointerToDock,
  stepPointerProbe,
  type PointerProbeState,
  type ReliefCamera,
  type ReliefGridBlock,
} from '../domain/kineticReliefState';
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
  const copy = useMemo(() => getKineticCoverCopy(locale), [locale]);

  const [reducedMotion, setReducedMotion] = useState<boolean>(
    () => initialReducedMotion ?? detectPrefersReducedMotion(),
  );
  const [pointerActive, setPointerActive] = useState<boolean>(false);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const enterBtnRef = useRef<HTMLButtonElement | null>(null);

  const cameraRef = useRef<ReliefCamera>(createReliefCamera(1440, 900));
  const gridRef = useRef<ReliefGridBlock[]>([]);
  const dprRef = useRef<number>(1);
  const elapsedSecRef = useRef<number>(0);
  const probeRef = useRef<PointerProbeState>(createInitialPointerProbe());
  const reducedMotionRef = useRef<boolean>(reducedMotion);
  reducedMotionRef.current = reducedMotion;
  const pointerActiveRef = useRef<boolean>(pointerActive);
  pointerActiveRef.current = pointerActive;

  const onEnterRef = useRef(onEnterWorkbench);
  onEnterRef.current = onEnterWorkbench;

  const drawCurrentFrame = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    renderKineticReliefFrame(ctx, {
      camera: cameraRef.current,
      dpr: dprRef.current,
      grid: gridRef.current,
      timeSec: elapsedSecRef.current,
      probe: probeRef.current,
    });
  }, []);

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

    const ctx = canvas.getContext('2d');
    const measureTokenWidth = createTokenWidthMeasurer(ctx);
    gridRef.current = buildReliefWordGrid(camera, measureTokenWidth);
    drawCurrentFrame();
  }, [drawCurrentFrame]);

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
      drawCurrentFrame();
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [reducedMotion, drawCurrentFrame]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      onEnterRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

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
    const rect = rootRef.current?.getBoundingClientRect();
    const sx = rect ? e.clientX - rect.left : e.clientX;
    const sy = rect ? e.clientY - rect.top : e.clientY;
    const viewH = rect?.height ?? cameraRef.current.vh;

    if (
      targetEl?.closest('[data-testid="kinetic-cover-dock"]') ||
      shouldYieldPointerToDock(sy, viewH)
    ) {
      clearPointerProbe();
      return;
    }

    const { wx, wz } = screenToGroundWorld(sx, sy, cameraRef.current);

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

  return (
    <div
      ref={rootRef}
      data-testid="kinetic-cover-root"
      data-motion-state={reducedMotion ? 'paused' : 'running'}
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
      data-pointer-active={pointerActive ? 'true' : 'false'}
      onPointerMove={handlePointerMove}
      onPointerLeave={clearPointerProbe}
      className="fixed inset-0 z-[60] w-screen h-dvh overflow-hidden select-none bg-[#F8F9FB]"
    >
      <canvas
        ref={canvasRef}
        data-testid="kinetic-relief-canvas"
        aria-hidden="true"
        className="block w-full h-full pointer-events-none"
      />

      <footer
        data-testid="kinetic-cover-dock"
        className="absolute inset-x-0 bottom-0 z-20 h-[80px] px-6 sm:px-14 bg-[#EEF1F6] border-t border-[rgba(15,23,42,0.12)] rounded-none shadow-none flex items-center justify-between"
      >
        <h1 className="m-0 font-sans text-[28px] sm:text-[32px] font-bold tracking-[-0.04em] leading-none text-[#111827] select-none">
          FieldNotes<span className="text-[#1A4BE0]">.</span>
        </h1>

        <button
          ref={enterBtnRef}
          type="button"
          data-testid="kinetic-cover-enter-btn"
          onClick={() => onEnterRef.current()}
          className="group inline-flex items-center justify-center gap-2 h-[42px] px-[22px] rounded-[6px] bg-[#111827] hover:bg-[#1E293B] text-[#FFFFFF] text-[14px] font-medium cursor-pointer transition-colors"
        >
          <span>{copy.enterCta}</span>
          <span
            aria-hidden="true"
            className="inline-block transition-transform duration-150 group-hover:translate-x-0.5"
          >
            →
          </span>
        </button>
      </footer>
    </div>
  );
}
