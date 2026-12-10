import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import App from '../../App';
import { LocaleProvider } from '../../domain/i18n';
import {
  PEEL_COMMIT_THRESHOLD,
  PEEL_HOVER_PROGRESS,
  PEEL_SESSION_STORAGE_KEY,
  STICKER_BASE_HEIGHT,
  STICKER_BASE_WIDTH,
  applyPointerHover,
  applyPointerLeave,
  beginPeelDrag,
  computeFallbackPeelCssGeometry,
  computeResponsiveStickerLayout,
  createInitialPeelState,
  detectCornerHotspot,
  detectPrefersReducedMotion,
  endPeelDrag,
  getCornerInwardNormal,
  getPeelCoverCopy,
  hasEnteredWorkbenchInSession,
  markWorkbenchEnteredInSession,
  resetCoverInSession,
  resolveInitialCoverVisibility,
  stepPeelPhysics,
  triggerDirectPeelEntry,
  updatePeelDrag,
  type StickerCornerId,
} from '../../domain/peelStickerState';
import {
  PEEL_COVER_TOKENS,
  getAllDesignSystemHexTokens,
  isForbiddenPurpleOklch,
} from '../../lib/designTokens';
import { PeelStickerCover } from '../PeelStickerCover';
import {
  FRAGMENT_SHADER_SOURCE,
  VERTEX_SHADER_SOURCE,
  createPeelWebgl2Renderer,
} from '../peelStickerWebgl';
import { TopNav } from '../TopNav';

const noop = () => {};

function renderZh(el: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(LocaleProvider, { locale: 'zh', setLocale: noop }, el),
  );
}

function renderEn(el: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(LocaleProvider, { locale: 'en', setLocale: noop }, el),
  );
}

describe('hq#7 — Peel Sticker Landing Page (WebGL 2 Curl, Fallback, Session & Design Redlines)', () => {
  describe('Suite 1 — Peel State Machine, 4-Corner Hover & 55% Threshold', () => {
    it('detects all 4 corner hotspots, curls gently on hover, and rebounds cleanly on pointer leave', () => {
      const corners: Array<{ corner: StickerCornerId; x: number; y: number }> = [
        { corner: 'top-left', x: -300, y: -115 },
        { corner: 'top-right', x: 300, y: -115 },
        { corner: 'bottom-right', x: 300, y: 115 },
        { corner: 'bottom-left', x: -300, y: 115 },
      ];

      for (const item of corners) {
        const hotspot = detectCornerHotspot({ x: item.x, y: item.y });
        assert.ok(hotspot, `Expected hotspot for ${item.corner}`);
        assert.equal(hotspot.corner, item.corner);
        const expectedNorm = getCornerInwardNormal(item.corner);
        assert.ok(
          Math.hypot(
            hotspot.normal.x - expectedNorm.x,
            hotspot.normal.y - expectedNorm.y,
          ) < 1e-4,
        );

        let st = createInitialPeelState();
        st = applyPointerHover(st, { x: item.x, y: item.y }, true);
        assert.equal(st.phase, 'hover');
        assert.equal(st.activeCorner, item.corner);
        assert.equal(st.targetProgress, PEEL_HOVER_PROGRESS);

        for (let i = 0; i < 40; i += 1) {
          st = stepPeelPhysics(st, 1 / 60);
        }
        assert.ok(
          Math.abs(st.progress - PEEL_HOVER_PROGRESS) < 0.02,
          `Corner ${item.corner} should settle near hover progress`,
        );

        st = applyPointerLeave(st);
        assert.equal(st.targetProgress, 0);
        for (let i = 0; i < 80; i += 1) {
          st = stepPeelPhysics(st, 1 / 60);
        }
        assert.equal(st.phase, 'idle');
        assert.equal(st.progress, 0);
      }

      // Interior center hover stays flat while enabling halftone/sheen tracking
      const centerHotspot = detectCornerHotspot({ x: 0, y: 0 });
      assert.equal(centerHotspot, null);
      const interior = applyPointerHover(
        createInitialPeelState(),
        { x: 0, y: 0 },
        true,
      );
      assert.equal(interior.hoverAmount, 1);
      assert.equal(interior.targetProgress, 0);
      assert.equal(interior.activeCorner, null);
    });

    it('rebounds smoothly below 55% threshold and commits fly-off entry at >= 55%', () => {
      assert.equal(PEEL_COMMIT_THRESHOLD, 0.55);

      // Case A: drag to ~35% (< 55%) and release -> spring rebound to idle
      const startPt = { x: 300, y: 115 };
      const begunLow = beginPeelDrag(createInitialPeelState(), startPt);
      let lowState = begunLow.state;
      lowState = updatePeelDrag(lowState, begunLow.dragCtx, { x: 140, y: -10 });
      assert.equal(lowState.phase, 'peeling');
      assert.ok(
        lowState.progress > 0.2 && lowState.progress < PEEL_COMMIT_THRESHOLD,
        `Expected sub-threshold progress, got ${lowState.progress}`,
      );

      lowState = endPeelDrag(lowState, begunLow.dragCtx);
      assert.equal(lowState.phase, 'idle');
      assert.equal(lowState.targetProgress, 0);
      for (let i = 0; i < 120; i += 1) {
        lowState = stepPeelPhysics(lowState, 1 / 60);
      }
      assert.equal(lowState.progress, 0);
      assert.equal(lowState.completed, false);

      // Case B: drag past 55% -> auto-detaches into entering fly-off and completes
      const begunHigh = beginPeelDrag(createInitialPeelState(), startPt);
      let highState = begunHigh.state;
      highState = updatePeelDrag(highState, begunHigh.dragCtx, {
        x: -140,
        y: -220,
      });
      assert.equal(highState.phase, 'entering');
      assert.ok(highState.progress >= PEEL_COMMIT_THRESHOLD);

      for (let i = 0; i < 120; i += 1) {
        highState = stepPeelPhysics(highState, 1 / 60);
      }
      assert.equal(highState.completed, true);
      assert.equal(highState.coverOpacity, 0);
      assert.ok(highState.progress >= 0.98);
      assert.ok(Math.hypot(highState.flyOffset.x, highState.flyOffset.y) > 40);
    });

    it('scales proportionally on 1440x900, 1024x768, 768x1024, and 375x667 viewports without clipping', () => {
      const viewports = [
        [1440, 900],
        [1024, 768],
        [768, 1024],
        [375, 667],
      ] as const;
      for (const [vw, vh] of viewports) {
        const layout = computeResponsiveStickerLayout(vw, vh);
        assert.ok(layout.width <= vw - 24, `Sticker width ${layout.width} exceeds vw=${vw}`);
        assert.ok(layout.height <= vh - 120, `Sticker height ${layout.height} exceeds vh=${vh}`);
        assert.equal(layout.centerX, vw * 0.5);
        assert.ok(layout.centerY - layout.height * 0.5 > 20);
        assert.ok(layout.centerY + layout.height * 0.5 < vh - 40);
      }
      const desktop = computeResponsiveStickerLayout(1024, 768);
      assert.equal(desktop.width, STICKER_BASE_WIDTH);
      assert.equal(desktop.height, STICKER_BASE_HEIGHT);
      assert.equal(desktop.scale, 1);
    });
  });

  describe('Suite 2 — sessionStorage Anti-Reintercept & TopNav Logo Return Lifecycle', () => {
    it('persists workbench entry per browser session and resets cleanly when returning via TopNav Logo', () => {
      const store = new Map<string, string>();
      const memoryStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
        getItem: (k) => store.get(k) ?? null,
        setItem: (k, v) => {
          store.set(k, v);
        },
        removeItem: (k) => {
          store.delete(k);
        },
      };

      // Initial fresh session shows peel sticker cover
      assert.equal(hasEnteredWorkbenchInSession(memoryStorage), false);
      assert.equal(resolveInitialCoverVisibility({ storage: memoryStorage }), true);

      // Entering workbench sets sessionStorage flag -> reload stays in workbench
      markWorkbenchEnteredInSession(memoryStorage);
      assert.equal(store.get(PEEL_SESSION_STORAGE_KEY), '1');
      assert.equal(hasEnteredWorkbenchInSession(memoryStorage), true);
      assert.equal(resolveInitialCoverVisibility({ storage: memoryStorage }), false);

      // Clicking TopNav FieldNotes logo resets session gate -> allows re-experiencing peel cover
      resetCoverInSession(memoryStorage);
      assert.equal(hasEnteredWorkbenchInSession(memoryStorage), false);
      assert.equal(resolveInitialCoverVisibility({ storage: memoryStorage }), true);

      // Query overrides (?cover=1 / ?cover=0) work deterministically
      markWorkbenchEnteredInSession(memoryStorage);
      assert.equal(
        resolveInitialCoverVisibility({ storage: memoryStorage, search: '?cover=1' }),
        true,
      );
      resetCoverInSession(memoryStorage);
      assert.equal(
        resolveInitialCoverVisibility({ storage: memoryStorage, search: '?cover=0' }),
        false,
      );

      // Restricted/throwing storage degrades gracefully without throwing
      const brokenStorage = {
        getItem: () => {
          throw new Error('SecurityError');
        },
        setItem: () => {
          throw new Error('QuotaExceededError');
        },
        removeItem: () => {
          throw new Error('SecurityError');
        },
      };
      assert.equal(hasEnteredWorkbenchInSession(brokenStorage), false);
      assert.doesNotThrow(() => markWorkbenchEnteredInSession(brokenStorage));
      assert.doesNotThrow(() => resetCoverInSession(brokenStorage));
      assert.equal(resolveInitialCoverVisibility({ storage: brokenStorage }), true);
    });
  });

  describe('Suite 3 — WebGL 2 Shader Contract, preserveDrawingBuffer & Smooth Fallback', () => {
    it('defines native WebGL 2 cylindrical peel shaders and requests preserveDrawingBuffer: true', () => {
      assert.match(VERTEX_SHADER_SOURCE, /^#version 300 es/);
      assert.match(FRAGMENT_SHADER_SOURCE, /^#version 300 es/);
      assert.match(FRAGMENT_SHADER_SOURCE, /sdRoundedBox/);
      assert.match(FRAGMENT_SHADER_SOURCE, /asin\(/);
      assert.match(FRAGMENT_SHADER_SOURCE, /u_frontTex/);
      assert.match(FRAGMENT_SHADER_SOURCE, /u_backTex/);
      assert.match(FRAGMENT_SHADER_SOURCE, /spineSpec/);
      assert.match(FRAGMENT_SHADER_SOURCE, /applyHalftoneAndSheen/);

      let capturedCtxOptions: Record<string, unknown> | undefined;
      const mockCanvasNull = {
        getContext: (_type: string, opts?: Record<string, unknown>) => {
          capturedCtxOptions = opts;
          return null;
        },
      } as unknown as HTMLCanvasElement;

      const resNull = createPeelWebgl2Renderer(mockCanvasNull);
      assert.equal(resNull, null);
      assert.equal(capturedCtxOptions?.preserveDrawingBuffer, true);
      assert.equal(capturedCtxOptions?.premultipliedAlpha, true);
      assert.equal(capturedCtxOptions?.alpha, true);

      // Shader compile failure falls back cleanly with zero thrown errors
      let deletedShaders = 0;
      const mockCanvasBadShader = {
        getContext: () => ({
          VERTEX_SHADER: 1,
          FRAGMENT_SHADER: 2,
          COMPILE_STATUS: 3,
          createShader: () => ({}),
          shaderSource: noop,
          compileShader: noop,
          getShaderParameter: () => false,
          deleteShader: () => {
            deletedShaders += 1;
          },
        }),
      } as unknown as HTMLCanvasElement;
      assert.equal(createPeelWebgl2Renderer(mockCanvasBadShader), null);
      assert.equal(deletedShaders, 2);
    });

    it('renders smooth CSS/DOM fallback sticker & diagonal watermark flap and WebGL2 root state attributes', () => {
      const webglHtml = renderZh(
        React.createElement(PeelStickerCover, {
          onEnterWorkbench: noop,
          forceRenderMode: 'webgl2',
        }),
      );
      assert.match(webglHtml, /data-testid="peel-cover-root"/);
      assert.match(webglHtml, /data-render-mode="webgl2"/);
      assert.match(webglHtml, /data-peel-phase="idle"/);
      assert.match(webglHtml, /data-peel-progress="0\.000"/);
      assert.match(webglHtml, /data-testid="peel-webgl-canvas"/);
      assert.match(webglHtml, /Sheet &amp; Biro · WebGL 2 Peel/);

      // Top-left 6px cobalt dot & flex layout without duplicate bullet glyph
      assert.match(
        webglHtml,
        /data-testid="peel-cover-topleft-meta"[^>]*class="[^"]*z-0[^"]*flex items-center gap-2[^"]*"/,
      );
      assert.match(
        webglHtml,
        /data-testid="peel-cover-topleft-dot"[^>]*class="[^"]*w-\[6px\] h-\[6px\] rounded-full bg-\[#1A4BE0\][^"]*"/,
      );
      assert.match(webglHtml, /FIELDNOTES · RESEARCH WORKBENCH/);
      assert.equal(webglHtml.includes('• FIELDNOTES'), false);

      // Strict stacking & DOM order: background hint/meta (z-0) < WebGL2 canvas (z-10) < trigger (z-20)
      assert.match(
        webglHtml,
        /data-testid="peel-cover-topright-meta"[^>]*class="[^"]*z-0[^"]*"/,
      );
      assert.match(
        webglHtml,
        /data-testid="peel-cover-hint"[^>]*class="[^"]*z-0[^"]*"/,
      );
      assert.match(
        webglHtml,
        /data-testid="peel-webgl-canvas"[^>]*class="[^"]*z-10[^"]*"/,
      );
      assert.match(
        webglHtml,
        /data-testid="peel-sticker-trigger"[^>]*class="[^"]*z-20[^"]*"/,
      );
      const hintIdxWebgl = webglHtml.indexOf('data-testid="peel-cover-hint"');
      const canvasIdxWebgl = webglHtml.indexOf('data-testid="peel-webgl-canvas"');
      const triggerIdxWebgl = webglHtml.indexOf('data-testid="peel-sticker-trigger"');
      assert.ok(hintIdxWebgl > 0 && canvasIdxWebgl > hintIdxWebgl);
      assert.ok(triggerIdxWebgl > canvasIdxWebgl);

      const fallbackGeom = computeFallbackPeelCssGeometry({
        progress: 0.34,
        normal: getCornerInwardNormal('bottom-right'),
      });
      assert.equal(fallbackGeom.showFlap, true);
      assert.match(fallbackGeom.frontClipPath, /^polygon\(/);
      assert.match(fallbackGeom.flapClipPath, /^polygon\(/);
      assert.match(fallbackGeom.flapMatrixCss, /^matrix\(/);

      const fallbackPeelingHtml = renderZh(
        React.createElement(PeelStickerCover, {
          onEnterWorkbench: noop,
          forceRenderMode: 'fallback',
          initialMachineState: {
            phase: 'peeling',
            progress: 0.34,
            normal: getCornerInwardNormal('bottom-right'),
          },
        }),
      );
      assert.match(fallbackPeelingHtml, /data-render-mode="fallback"/);
      assert.match(fallbackPeelingHtml, /data-peel-phase="peeling"/);
      assert.match(fallbackPeelingHtml, /data-peel-progress="0\.340"/);
      assert.match(fallbackPeelingHtml, /data-testid="peel-fallback-sticker"/);
      assert.match(fallbackPeelingHtml, /data-testid="peel-fallback-front"/);
      assert.match(fallbackPeelingHtml, /data-testid="peel-fallback-flap"/);
      assert.match(fallbackPeelingHtml, /Field[\s\S]*Notes/);

      // Fallback stacking & DOM order: hint (z-0) < fallback sticker (z-10) < trigger (z-20)
      assert.match(
        fallbackPeelingHtml,
        /data-testid="peel-fallback-sticker"[^>]*class="[^"]*z-10[^"]*"/,
      );
      const hintIdxFb = fallbackPeelingHtml.indexOf('data-testid="peel-cover-hint"');
      const stickerIdxFb = fallbackPeelingHtml.indexOf(
        'data-testid="peel-fallback-sticker"',
      );
      const triggerIdxFb = fallbackPeelingHtml.indexOf(
        'data-testid="peel-sticker-trigger"',
      );
      assert.ok(hintIdxFb > 0 && stickerIdxFb > hintIdxFb);
      assert.ok(triggerIdxFb > stickerIdxFb);
    });
  });

  describe('Suite 4 — prefers-reduced-motion Support', () => {
    it('skips curl lift and gently fades out straight into the workbench when reduced motion is enabled', () => {
      assert.equal(
        detectPrefersReducedMotion({
          matchMedia: (q) => ({ matches: q.includes('prefers-reduced-motion') }),
        }),
        true,
      );
      assert.equal(detectPrefersReducedMotion(null), false);

      let st = createInitialPeelState({ reducedMotion: true });
      st = applyPointerHover(st, { x: 300, y: 115 }, true);
      assert.equal(st.targetProgress, 0);
      assert.equal(st.progress, 0);

      st = triggerDirectPeelEntry(st, 'bottom-right');
      assert.equal(st.phase, 'entering');
      assert.equal(st.progress, 0);
      assert.equal(st.targetProgress, 0);

      st = stepPeelPhysics(st, 0.04);
      assert.ok(st.coverOpacity < 1 && st.coverOpacity > 0);
      assert.equal(st.progress, 0);

      for (let i = 0; i < 20; i += 1) {
        st = stepPeelPhysics(st, 0.04);
      }
      assert.equal(st.completed, true);
      assert.equal(st.coverOpacity, 0);
      assert.equal(st.progress, 0);
    });
  });

  describe('Suite 5 — Short Click, Enter/Space Direct Entry & Accessibility', () => {
    it('treats short pointer tap (< 8px) as direct peel entry and exposes accessible keyboard button semantics', () => {
      const begun = beginPeelDrag(createInitialPeelState(), { x: 20, y: 10 });
      const afterTinyJitter = updatePeelDrag(begun.state, begun.dragCtx, {
        x: 24,
        y: 12,
      });
      const released = endPeelDrag(afterTinyJitter, begun.dragCtx);
      assert.equal(released.phase, 'entering');
      assert.ok(released.targetProgress > 1);

      const zhHtml = renderZh(
        React.createElement(PeelStickerCover, {
          onEnterWorkbench: noop,
          forceRenderMode: 'fallback',
        }),
      );
      assert.match(
        zhHtml,
        /data-testid="peel-sticker-trigger"[^>]*role="button"[^>]*tabindex="0"/,
      );
      assert.match(zhHtml, /按回车与空格键进入工作台/);

      const coverSource = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/PeelStickerCover.tsx'),
        'utf8',
      );
      assert.match(coverSource, /e\.key === 'Enter' \|\| e\.key === ' '/);
      assert.match(coverSource, /triggerDirectPeelEntry/);
    });
  });

  describe('Suite 6 — ZH / EN Bilingual Switching', () => {
    it('renders localized sticker subtitles and bottom hints in both ZH and EN', () => {
      const zhCopy = getPeelCoverCopy('zh');
      const enCopy = getPeelCoverCopy('en');
      assert.equal(zhCopy.bottomHint, '拖拽边角撕开，或点击进入 FieldNotes');
      assert.equal(enCopy.bottomHint, 'Drag a corner to peel, or click to enter FieldNotes');

      const zhHtml = renderZh(
        React.createElement(PeelStickerCover, {
          onEnterWorkbench: noop,
          forceRenderMode: 'fallback',
        }),
      );
      assert.match(zhHtml, /跨文献实证线索 · 本体框架 · 知识图谱 · 综合成果/);
      assert.match(zhHtml, /拖拽边角撕开，或点击进入 FieldNotes/);

      const enHtml = renderEn(
        React.createElement(PeelStickerCover, {
          onEnterWorkbench: noop,
          forceRenderMode: 'fallback',
        }),
      );
      assert.match(
        enHtml,
        /Cross-Source Evidence · Ontology · Knowledge Graph · Deliverables/,
      );
      assert.match(enHtml, /Drag a corner to peel, or click to enter FieldNotes/);
    });
  });

  describe('Suite 7 — TopNav Return Logo & #5/#6 Zero-Regression', () => {
    it('renders clickable TopNav FieldNotes return button with tooltip and preserves App SSR + #5/#6 invariants', () => {
      const zhNav = renderZh(
        React.createElement(TopNav, {
          stage: 'sources',
          onSelectStage: noop,
          onOpenAddSource: noop,
          onReturnToCover: noop,
        }),
      );
      assert.match(zhNav, /<button[^>]*data-testid="topnav-brand-cover-btn"/);
      assert.match(zhNav, /title="返回 FieldNotes 贴纸封面"/);
      assert.match(zhNav, /aria-label="返回 FieldNotes 贴纸封面"/);
      assert.match(zhNav, /data-testid="topnav-settings-btn"/);

      const enNav = renderEn(
        React.createElement(TopNav, {
          stage: 'sources',
          onSelectStage: noop,
          onOpenAddSource: noop,
          onReturnToCover: noop,
        }),
      );
      assert.match(enNav, /<button[^>]*data-testid="topnav-brand-cover-btn"/);
      assert.match(enNav, /title="Return to FieldNotes sticker cover"/);
      assert.match(enNav, /aria-label="Return to FieldNotes sticker cover"/);

      const appHtml = renderToStaticMarkup(React.createElement(App));
      assert.match(appHtml, /data-testid="peel-cover-root"/);
      assert.match(appHtml, /data-testid="topnav-brand-cover-btn"/);
      assert.match(appHtml, /data-testid="topnav-settings-btn"/);
      assert.match(appHtml, /线索整理/);

      const appSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/App.tsx'),
        'utf8',
      );
      assert.match(appSrc, /if\s*\(showPeelCover\)\s*return;/);
      assert.match(appSrc, /onReturnToCover=\{handleReturnToCover\}/);
      assert.match(appSrc, /inert=\{backendConnected === null \|\| showPeelCover\}/);
    });
  });

  describe('Suite 8 — Design Redlines (Zero Purple, Zero Blur, Zero External Fonts, Zero Material Capsules)', () => {
    it('enforces zero OKLCH purple, zero backdrop-filter, zero Google Fonts, and pure minimal cover without material pills', () => {
      // 1. All PEEL_COVER_TOKENS & registered tokens pass zero-purple check
      for (const [key, hex] of Object.entries(PEEL_COVER_TOKENS)) {
        assert.equal(
          isForbiddenPurpleOklch(hex),
          false,
          `PEEL_COVER_TOKENS.${key} (${hex}) must not be purple`,
        );
      }
      const allTokens = getAllDesignSystemHexTokens();
      assert.ok(allTokens.some((t) => t.name.startsWith('PEEL_COVER_TOKENS.')));

      const coverFiles = [
        'src/domain/peelStickerState.ts',
        'src/components/peelStickerTextures.ts',
        'src/components/peelStickerWebgl.ts',
        'src/components/PeelStickerCover.tsx',
        'src/index.css',
      ];
      for (const rel of coverFiles) {
        const content = fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');
        const hexMatches = content.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
        for (const hex of hexMatches) {
          assert.equal(
            isForbiddenPurpleOklch(hex),
            false,
            `Forbidden purple hex ${hex} found in ${rel}`,
          );
        }
        assert.equal(
          /backdrop-filter|backdrop-blur/i.test(content),
          false,
          `Forbidden backdrop-filter/blur found in ${rel}`,
        );
        assert.equal(
          /fonts\.googleapis\.com|fonts\.gstatic\.com|https?:\/\/cdn/i.test(content),
          false,
          `External font/CDN reference found in ${rel}`,
        );
      }

      // 2. Pure cover: zero multi-material switcher capsules
      const coverHtml = renderZh(
        React.createElement(PeelStickerCover, {
          onEnterWorkbench: noop,
          forceRenderMode: 'fallback',
        }),
      );
      for (const forbiddenCapsule of ['Sparkle', 'Prism', 'Ripple', 'Halftone', '1 White']) {
        assert.equal(
          coverHtml.includes(forbiddenCapsule),
          false,
          `Cover must not render material switcher pill "${forbiddenCapsule}"`,
        );
      }
    });
  });
});
