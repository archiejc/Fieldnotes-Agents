import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale } from '../domain/i18n';
import {
  buildReliefWordGrid,
  createInitialPointerProbe,
  createReliefCamera,
  detectPrefersReducedMotion,
  getKineticCoverCopy,
  screenToGroundWorld,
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
  initialPaused?: boolean;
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
  initialPaused,
}: KineticReliefCoverProps) {
  const { locale } = useLocale();
  const copy = useMemo(() => getKineticCoverCopy(locale), [locale]);

  const [reducedMotion] = useState<boolean>(
    () => initialReducedMotion ?? detectPrefersReducedMotion(),
  );
  const [paused, setPaused] = useState<boolean>(
    () => initialPaused ?? (initialReducedMotion ?? detectPrefersReducedMotion()),
  );
  const [pointerActive, setPointerActive] = useState<boolean>(false);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const enterBtnRef = useRef<HTMLButtonElement | null>(null);
  const pauseBtnRef = useRef<HTMLButtonElement | null>(null);

  const cameraRef = useRef<ReliefCamera>(createReliefCamera(1440, 900));
  const gridRef = useRef<ReliefGridBlock[]>([]);
  const dprRef = useRef<number>(1);
  const elapsedSecRef = useRef<number>(0);
  const probeRef = useRef<PointerProbeState>(createInitialPointerProbe());
  const pausedRef = useRef<boolean>(paused);
  pausedRef.current = paused;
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
    if (typeof window === 'undefined' || paused) {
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
  }, [paused, drawCurrentFrame]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (
        typeof document !== 'undefined' &&
        pauseBtnRef.current &&
        document.activeElement === pauseBtnRef.current
      ) {
        return;
      }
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
    if (pausedRef.current) {
      return;
    }
    const targetEl = e.target as Element | null;
    if (
      targetEl?.closest(
        '[data-testid="kinetic-cover-card"], [data-testid="kinetic-cover-pause-btn"]',
      )
    ) {
      clearPointerProbe();
      return;
    }

    const rect = rootRef.current?.getBoundingClientRect();
    const sx = rect ? e.clientX - rect.left : e.clientX;
    const sy = rect ? e.clientY - rect.top : e.clientY;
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

  const handleTogglePaused = () => {
    setPaused((prev) => {
      const next = !prev;
      if (next) {
        clearPointerProbe();
      }
      return next;
    });
  };

  return (
    <div
      ref={rootRef}
      data-testid="kinetic-cover-root"
      data-motion-state={paused ? 'paused' : 'running'}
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

      <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none px-4">
        <div
          data-testid="kinetic-cover-card"
          style={{
            boxShadow:
              '0 2px 6px rgba(15, 23, 42, 0.04), 0 14px 34px rgba(15, 23, 42, 0.08), 0 32px 64px rgba(15, 23, 42, 0.06)',
          }}
          className="pointer-events-auto bg-[#FFFFFF] rounded-[18px] border border-[rgba(15,23,42,0.10)] px-10 py-8 sm:px-12 sm:py-9 flex flex-col items-center justify-center gap-6"
        >
          <h1 className="m-0 font-sans text-[48px] sm:text-[60px] font-bold tracking-[-0.04em] leading-none text-[#111827] select-none">
            FieldNotes<span className="text-[#1A4BE0]">.</span>
          </h1>

          <button
            ref={enterBtnRef}
            type="button"
            data-testid="kinetic-cover-enter-btn"
            onClick={() => onEnterRef.current()}
            className="group inline-flex items-center justify-center gap-2.5 h-[44px] px-6 rounded-full bg-[#111827] hover:bg-[#1E293B] text-[#FFFFFF] text-[14px] font-medium tracking-[-0.01em] cursor-pointer transition-colors"
          >
            <span>{copy.enterCta}</span>
            <span
              aria-hidden="true"
              className="inline-block transition-transform duration-150 group-hover:translate-x-0.5"
            >
              →
            </span>
          </button>
        </div>
      </div>

      <button
        ref={pauseBtnRef}
        type="button"
        data-testid="kinetic-cover-pause-btn"
        aria-pressed={paused}
        aria-label={paused ? copy.resumeMotion : copy.pauseMotion}
        onClick={handleTogglePaused}
        className="absolute right-[24px] bottom-[22px] z-20 inline-flex items-center gap-1.5 h-[30px] px-3 rounded-full bg-[#FFFFFF] hover:bg-[#F8F9FB] border border-[rgba(15,23,42,0.12)] text-[#475569] text-[11px] font-medium cursor-pointer transition-colors shadow-xs"
      >
        {paused ? (
          <svg
            aria-hidden="true"
            viewBox="0 0 12 12"
            className="w-3 h-3 fill-current shrink-0"
          >
            <path d="M3.2 2.2a.4.4 0 0 1 .61-.34l6.2 3.8a.4.4 0 0 1 0 .68l-6.2 3.8a.4.4 0 0 1-.61-.34V2.2Z" />
          </svg>
        ) : (
          <svg
            aria-hidden="true"
            viewBox="0 0 12 12"
            className="w-3 h-3 fill-current shrink-0"
          >
            <rect x="2.5" y="2.2" width="2.2" height="7.6" rx="0.6" />
            <rect x="7.3" y="2.2" width="2.2" height="7.6" rx="0.6" />
          </svg>
        )}
        <span>{paused ? copy.resumeMotion : copy.pauseMotion}</span>
      </button>
    </div>
  );
}
