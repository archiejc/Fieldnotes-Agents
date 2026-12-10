import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocale } from '../domain/i18n';
import {
  CLICK_DRAG_SLOP_PX,
  STICKER_BASE_HEIGHT,
  STICKER_BASE_WIDTH,
  STICKER_OUTER_RADIUS,
  applyPointerHover,
  applyPointerLeave,
  beginPeelDrag,
  computeCurlRadius,
  computeFallbackPeelCssGeometry,
  computeResponsiveStickerLayout,
  createInitialPeelState,
  detectPrefersReducedMotion,
  endPeelDrag,
  getPeelCoverCopy,
  stepPeelPhysics,
  triggerDirectPeelEntry,
  updatePeelDrag,
  type PeelDragContext,
  type PeelMachineState,
  type PeelRenderMode,
  type Vec2,
} from '../domain/peelStickerState';
import {
  drawStickerBackCanvas,
  drawStickerFrontCanvas,
  waitForStickerFontsReady,
} from './peelStickerTextures';
import {
  createPeelWebgl2Renderer,
  type PeelWebgl2Renderer,
} from './peelStickerWebgl';

export interface PeelStickerCoverProps {
  onEnterWorkbench: () => void;
  forceRenderMode?: PeelRenderMode;
  initialMachineState?: Partial<PeelMachineState>;
}

const FALLBACK_WATERMARK_CELLS = Array.from({ length: 24 }, (_, idx) => idx);

function readViewportSize(): { width: number; height: number; dpr: number } {
  if (typeof window === 'undefined') {
    return { width: 1280, height: 800, dpr: 1 };
  }
  return {
    width: window.innerWidth || 1280,
    height: window.innerHeight || 800,
    dpr: Math.min(window.devicePixelRatio || 1, 2.5),
  };
}

export function PeelStickerCover({
  onEnterWorkbench,
  forceRenderMode,
  initialMachineState,
}: PeelStickerCoverProps) {
  const { locale } = useLocale();
  const copy = useMemo(() => getPeelCoverCopy(locale), [locale]);

  const [renderMode, setRenderMode] = useState<PeelRenderMode>(
    () => forceRenderMode ?? 'webgl2',
  );
  const [viewport, setViewport] = useState<{
    width: number;
    height: number;
    dpr: number;
  }>(() => readViewportSize());

  const [machine, setMachine] = useState<PeelMachineState>(() => ({
    ...createInitialPeelState({
      reducedMotion: detectPrefersReducedMotion(),
    }),
    ...initialMachineState,
  }));

  const machineRef = useRef<PeelMachineState>(machine);
  const dragCtxRef = useRef<PeelDragContext | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<PeelWebgl2Renderer | null>(null);
  const frontTexCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const backTexCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number | null>(null);
  const enteredCalledRef = useRef<boolean>(false);
  const suppressNextClickRef = useRef<boolean>(false);
  const onEnterRef = useRef(onEnterWorkbench);
  onEnterRef.current = onEnterWorkbench;

  const layout = useMemo(
    () => computeResponsiveStickerLayout(viewport.width, viewport.height),
    [viewport.width, viewport.height],
  );
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const renderWebglFrame = useCallback((state: PeelMachineState) => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    const currentLayout = layoutRef.current;
    const currentViewport = viewportRef.current;
    renderer.render({
      viewportWidthCss: currentViewport.width,
      viewportHeightCss: currentViewport.height,
      dpr: currentViewport.dpr,
      stickerCenterCss: {
        x: currentLayout.centerX,
        y: currentLayout.centerY,
      },
      stickerScale: currentLayout.scale,
      flyOffsetCss: state.flyOffset,
      peelNormal: state.normal,
      peelProgress: state.progress,
      curlRadiusCss: computeCurlRadius(state.progress, currentLayout.scale),
      pointerLocal: state.pointerLocal,
      hoverAmount: state.hoverAmount,
      stickerOpacity: state.stickerOpacity,
    });
  }, []);

  const ensureAnimationLoop = useCallback(() => {
    if (typeof window === 'undefined' || rafIdRef.current !== null) return;

    const tick = (now: number) => {
      const prevTime = lastFrameTimeRef.current ?? now;
      lastFrameTimeRef.current = now;
      const dtSec = Math.max(0.001, Math.min(0.05, (now - prevTime) / 1000));

      const prevState = machineRef.current;
      const nextState = stepPeelPhysics(prevState, dtSec);
      machineRef.current = nextState;

      renderWebglFrame(nextState);

      const stateChanged =
        nextState.phase !== prevState.phase ||
        nextState.activeCorner !== prevState.activeCorner ||
        nextState.completed !== prevState.completed ||
        Math.abs(nextState.progress - prevState.progress) > 0.0005 ||
        Math.abs(nextState.coverOpacity - prevState.coverOpacity) > 0.002 ||
        Math.abs(nextState.stickerOpacity - prevState.stickerOpacity) > 0.002 ||
        Math.abs(nextState.flyOffset.x - prevState.flyOffset.x) > 0.1 ||
        Math.abs(nextState.flyOffset.y - prevState.flyOffset.y) > 0.1;

      if (stateChanged) {
        setMachine(nextState);
      }

      if (nextState.completed && !enteredCalledRef.current) {
        enteredCalledRef.current = true;
        rafIdRef.current = null;
        lastFrameTimeRef.current = null;
        onEnterRef.current();
        return;
      }

      const needsMoreFrames =
        nextState.phase === 'entering' ||
        nextState.phase === 'peeling' ||
        Math.abs(nextState.targetProgress - nextState.progress) > 0.001 ||
        Math.abs(nextState.velocity) > 0.005 ||
        Math.hypot(
          nextState.targetNormal.x - nextState.normal.x,
          nextState.targetNormal.y - nextState.normal.y,
        ) > 0.005;

      if (needsMoreFrames) {
        rafIdRef.current = window.requestAnimationFrame(tick);
      } else {
        rafIdRef.current = null;
        lastFrameTimeRef.current = null;
      }
    };

    rafIdRef.current = window.requestAnimationFrame(tick);
  }, [renderWebglFrame]);

  const commitState = useCallback(
    (updater: (prev: PeelMachineState) => PeelMachineState) => {
      const prev = machineRef.current;
      const next = updater(prev);
      if (next === prev) return;
      machineRef.current = next;
      setMachine(next);
      renderWebglFrame(next);
      ensureAnimationLoop();
    },
    [ensureAnimationLoop, renderWebglFrame],
  );

  // Sync reduced motion & viewport resize
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onResize = () => {
      const nextVp = readViewportSize();
      viewportRef.current = nextVp;
      layoutRef.current = computeResponsiveStickerLayout(
        nextVp.width,
        nextVp.height,
      );
      setViewport(nextVp);
      renderWebglFrame(machineRef.current);
    };

    const mql = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const onReducedMotionChange = () => {
      const reduced = Boolean(mql?.matches);
      commitState((prev) => ({ ...prev, reducedMotion: reduced }));
    };

    window.addEventListener('resize', onResize);
    mql?.addEventListener?.('change', onReducedMotionChange);
    return () => {
      window.removeEventListener('resize', onResize);
      mql?.removeEventListener?.('change', onReducedMotionChange);
    };
  }, [commitState, renderWebglFrame]);

  // Initialize WebGL 2 context & HiDPI offscreen Canvas textures (or smooth fallback)
  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (forceRenderMode === 'fallback') {
      setRenderMode('fallback');
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) {
      setRenderMode('fallback');
      return;
    }

    const renderer = createPeelWebgl2Renderer(canvas);
    if (!renderer) {
      setRenderMode('fallback');
      return;
    }

    rendererRef.current = renderer;
    setRenderMode('webgl2');

    const frontCanvas =
      frontTexCanvasRef.current ?? document.createElement('canvas');
    const backCanvas =
      backTexCanvasRef.current ?? document.createElement('canvas');
    frontTexCanvasRef.current = frontCanvas;
    backTexCanvasRef.current = backCanvas;

    const texScale = Math.max(2, Math.min(3, viewportRef.current.dpr * 1.5));
    drawStickerFrontCanvas(frontCanvas, locale, texScale);
    drawStickerBackCanvas(backCanvas, texScale);
    renderer.uploadTextures(frontCanvas, backCanvas);
    renderWebglFrame(machineRef.current);

    let cancelled = false;
    void waitForStickerFontsReady().then(() => {
      if (cancelled || !rendererRef.current) return;
      drawStickerFrontCanvas(frontCanvas, locale, texScale);
      drawStickerBackCanvas(backCanvas, texScale);
      rendererRef.current.uploadTextures(frontCanvas, backCanvas);
      renderWebglFrame(machineRef.current);
    });

    return () => {
      cancelled = true;
      renderer.dispose();
      rendererRef.current = null;
    };
  }, [forceRenderMode]);

  // Re-rasterize front texture cleanly when language switches between ZH and EN
  useEffect(() => {
    const renderer = rendererRef.current;
    const frontCanvas = frontTexCanvasRef.current;
    const backCanvas = backTexCanvasRef.current;
    if (!renderer || !frontCanvas || !backCanvas) return;

    let cancelled = false;
    const texScale = Math.max(2, Math.min(3, viewportRef.current.dpr * 1.5));
    drawStickerFrontCanvas(frontCanvas, locale, texScale);
    renderer.uploadTextures(frontCanvas, backCanvas);
    renderWebglFrame(machineRef.current);

    void waitForStickerFontsReady().then(() => {
      if (cancelled || !rendererRef.current) return;
      drawStickerFrontCanvas(frontCanvas, locale, texScale);
      rendererRef.current.uploadTextures(frontCanvas, backCanvas);
      renderWebglFrame(machineRef.current);
    });

    return () => {
      cancelled = true;
    };
  }, [locale, renderWebglFrame]);

  // Clean up animation frame on unmount
  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null && typeof window !== 'undefined') {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, []);

  const toStickerLocal = useCallback((clientX: number, clientY: number): Vec2 => {
    const cur = layoutRef.current;
    return {
      x: (clientX - cur.centerX) / (cur.scale || 1),
      y: (clientY - cur.centerY) / (cur.scale || 1),
    };
  }, []);

  const handleRootPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragCtxRef.current || machineRef.current.phase === 'entering') return;
    const local = toStickerLocal(e.clientX, e.clientY);
    const inside =
      Math.abs(local.x) <= STICKER_BASE_WIDTH * 0.5 &&
      Math.abs(local.y) <= STICKER_BASE_HEIGHT * 0.5;
    commitState((prev) => applyPointerHover(prev, local, inside));
  };

  const handleRootPointerLeave = () => {
    if (dragCtxRef.current || machineRef.current.phase === 'entering') return;
    commitState((prev) => applyPointerLeave(prev));
  };

  const handleStickerPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (machineRef.current.phase === 'entering') return;

    suppressNextClickRef.current = false;
    const localStart = toStickerLocal(e.clientX, e.clientY);
    const begun = beginPeelDrag(machineRef.current, localStart);
    dragCtxRef.current = begun.dragCtx;
    machineRef.current = begun.state;
    setMachine(begun.state);
    renderWebglFrame(begun.state);

    if (typeof window === 'undefined') return;

    const onWindowPointerMove = (moveEv: PointerEvent) => {
      const ctx = dragCtxRef.current;
      if (!ctx) return;
      const curLocal = toStickerLocal(moveEv.clientX, moveEv.clientY);
      commitState((prev) => updatePeelDrag(prev, ctx, curLocal));
    };

    const finishDrag = () => {
      window.removeEventListener('pointermove', onWindowPointerMove);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);
      const ctx = dragCtxRef.current;
      dragCtxRef.current = null;
      if (!ctx) return;
      if (ctx.maxDistance >= CLICK_DRAG_SLOP_PX) {
        suppressNextClickRef.current = true;
      }
      commitState((prev) => endPeelDrag(prev, ctx));
    };

    window.addEventListener('pointermove', onWindowPointerMove);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
  };

  const handleStickerClick = () => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (dragCtxRef.current || machineRef.current.phase === 'entering') return;
    commitState((prev) =>
      triggerDirectPeelEntry(prev, prev.activeCorner ?? 'bottom-right'),
    );
  };

  const handleStickerKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      commitState((prev) => triggerDirectPeelEntry(prev, 'bottom-right'));
    }
  };

  const fallbackGeom = useMemo(
    () => computeFallbackPeelCssGeometry(machine),
    [machine.progress, machine.normal.x, machine.normal.y],
  );

  const hintTopPx =
    layout.centerY + layout.height * 0.5 + Math.max(22, 28 * layout.scale);

  return (
    <div
      data-testid="peel-cover-root"
      data-render-mode={renderMode}
      data-peel-phase={machine.phase}
      data-peel-progress={machine.progress.toFixed(3)}
      data-reduced-motion={machine.reducedMotion ? 'true' : 'false'}
      onPointerMove={handleRootPointerMove}
      onPointerLeave={handleRootPointerLeave}
      style={{ opacity: machine.coverOpacity }}
      className="fixed inset-0 z-[60] w-screen h-dvh overflow-hidden select-none fn-peel-cover-grid"
    >
      {/* Background layer (z-0): subtle architectural markers & bottom hint stay beneath folded sticker */}
      <div
        data-testid="peel-cover-topleft-meta"
        className="absolute top-5 left-6 z-0 flex items-center gap-2 font-mono text-[11px] tracking-[0.06em] text-[#8A919E] pointer-events-none"
      >
        <span
          data-testid="peel-cover-topleft-dot"
          aria-hidden="true"
          className="w-[6px] h-[6px] rounded-full bg-[#1A4BE0] shrink-0"
        />
        <span>{copy.topLeftMeta}</span>
      </div>

      <div
        data-testid="peel-cover-topright-meta"
        className="absolute top-5 right-6 z-0 font-mono text-[11px] tracking-[0.04em] text-[#9AA1AE] pointer-events-none"
      >
        {renderMode === 'webgl2'
          ? copy.topRightMetaWebgl2
          : copy.topRightMetaFallback}
      </div>

      <p
        data-testid="peel-cover-hint"
        style={{ top: hintTopPx }}
        className="absolute z-0 left-1/2 -translate-x-1/2 text-[12.5px] text-[#8A919E] tracking-[0.01em] whitespace-nowrap pointer-events-none"
      >
        {copy.bottomHint}
      </p>

      {/* Sticker rendering layer (z-10): folded flap naturally occludes z-0 background hint */}
      {renderMode === 'webgl2' ? (
        <canvas
          ref={canvasRef}
          data-testid="peel-webgl-canvas"
          aria-hidden="true"
          className="absolute inset-0 z-10 w-full h-full pointer-events-none"
        />
      ) : (
        <div
          data-testid="peel-fallback-sticker"
          aria-hidden="true"
          style={{
            left: layout.centerX - STICKER_BASE_WIDTH * 0.5 + machine.flyOffset.x,
            top: layout.centerY - STICKER_BASE_HEIGHT * 0.5 + machine.flyOffset.y,
            width: STICKER_BASE_WIDTH,
            height: STICKER_BASE_HEIGHT,
            transform: `scale(${layout.scale})`,
            transformOrigin: 'center center',
            opacity: machine.stickerOpacity,
          }}
          className="absolute z-10 pointer-events-none"
        >
          {/* Dual-layer ground shadow clipped to unpeeled domain */}
          <div
            style={{
              clipPath: fallbackGeom.frontClipPath,
              boxShadow:
                '0 3px 10px rgba(17, 19, 24, 0.06), 0 14px 30px rgba(17, 19, 24, 0.08)',
            }}
            className="absolute inset-0 rounded-[42px]"
          />

          {/* Adhered Die-Cut Front */}
          <div
            data-testid="peel-fallback-front"
            style={{ clipPath: fallbackGeom.frontClipPath }}
            className="absolute inset-0 rounded-[42px] bg-[#FFFFFF] border border-[#ECEEF2] p-[19px] overflow-hidden"
          >
            <div className="relative w-full h-full rounded-[26px] bg-[#111318] border border-white/10 px-[28px] py-[22px] flex flex-col justify-between overflow-hidden">
              <div className="flex items-center justify-between font-mono text-[11px] leading-none">
                <span className="inline-flex items-center gap-[7px] text-white/70">
                  <span className="w-[7px] h-[7px] rounded-full bg-[#1A4BE0]" />
                  <span>{copy.badgeTopLeft}</span>
                </span>
                <span className="text-white/55">{copy.badgeTopRight}</span>
              </div>

              <div className="flex items-baseline justify-center tracking-[-0.03em] leading-none">
                <span className="font-semibold text-[76px] text-[#FFFFFF]">
                  Field
                </span>
                <span className="font-serif font-medium text-[80px] text-[#FFFFFF]">
                  Notes
                </span>
                <span className="inline-block w-[13px] h-[13px] rounded-full bg-[#1A4BE0] ml-[7px]" />
              </div>

              <div className="pt-[11px] border-t border-white/10 text-center text-[12.5px] text-white/72 leading-tight">
                {copy.badgeSubtitle}
              </div>

              {machine.hoverAmount > 0.01 && (
                <div
                  style={{
                    backgroundImage: `radial-gradient(circle 165px at ${
                      machine.pointerLocal.x + STICKER_BASE_WIDTH * 0.5
                    }px ${
                      machine.pointerLocal.y + STICKER_BASE_HEIGHT * 0.5
                    }px, rgba(238, 243, 254, 0.18), rgba(26, 75, 224, 0.06) 45%, transparent 72%)`,
                  }}
                  className="absolute inset-0 pointer-events-none"
                />
              )}
            </div>
          </div>

          {/* Folded-Over Matte Backing Liner Flap */}
          {fallbackGeom.showFlap && (
            <div
              data-testid="peel-fallback-flap"
              style={{
                clipPath: fallbackGeom.flapClipPath,
                transform: fallbackGeom.flapMatrixCss,
                transformOrigin: '0 0',
                boxShadow: '0 8px 22px rgba(17, 19, 24, 0.14)',
              }}
              className="absolute inset-0 rounded-[42px] bg-[#F3F5F8] border border-[#DCE0E7] overflow-hidden"
            >
              <div
                style={{ transform: 'scaleX(-1)' }}
                className="w-full h-full flex flex-wrap items-center justify-center gap-x-8 gap-y-4 -rotate-[24deg] scale-125 opacity-60 text-[#C8CFDB] pointer-events-none"
              >
                {FALLBACK_WATERMARK_CELLS.map((cell) => (
                  <span
                    key={cell}
                    className="inline-flex items-baseline text-[13px] whitespace-nowrap"
                  >
                    <span className="font-semibold">Field</span>
                    <span className="font-serif font-medium">Notes</span>
                    <span className="ml-0.5">.</span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Interactive hit region (z-20): always sits above visual sticker layer */}
      <div
        data-testid="peel-sticker-trigger"
        role="button"
        tabIndex={0}
        aria-label={copy.stickerAriaLabel}
        onPointerDown={handleStickerPointerDown}
        onClick={handleStickerClick}
        onKeyDown={handleStickerKeyDown}
        style={{
          left: layout.centerX - layout.width * 0.5,
          top: layout.centerY - layout.height * 0.5,
          width: layout.width,
          height: layout.height,
          borderRadius: `${STICKER_OUTER_RADIUS * layout.scale}px`,
        }}
        className={`absolute z-20 focus-visible:outline-2 focus-visible:outline-[#1A4BE0] focus-visible:outline-offset-4 ${
          machine.phase === 'peeling'
            ? 'cursor-grabbing'
            : machine.activeCorner
              ? 'cursor-grab'
              : 'cursor-pointer'
        }`}
      />
    </div>
  );
}
