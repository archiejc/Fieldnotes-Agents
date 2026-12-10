import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import App from '../../App';
import { LocaleProvider } from '../../domain/i18n';
import * as kineticReliefState from '../../domain/kineticReliefState';
import {
  FIELDNOTES_RELIEF_CORPUS,
  KINETIC_COVER_SESSION_KEY,
  RELIEF_BASE_FOCAL,
  RELIEF_CAM_DIST,
  RELIEF_DOCK_HEIGHT_PX,
  RELIEF_PITCH_DEG,
  RELIEF_ROLL_DEG,
  RELIEF_WAVE_TIME_SCALE,
  buildReliefWordGrid,
  createInitialPointerProbe,
  createReliefCamera,
  detectPrefersReducedMotion,
  evaluateBaseTerrainField,
  evaluateBlockElevation,
  getKineticCoverCopy,
  hasEnteredWorkbenchInSession,
  markWorkbenchEnteredInSession,
  projectReliefPoint,
  resetCoverInSession,
  resolveInitialCoverVisibility,
  resolveVisibleSideFace,
  screenToGroundWorld,
  shouldYieldPointerToDock,
  sortElevatedBlocksForPainter,
  stepPointerProbe,
  tokenizeReliefCorpus,
} from '../../domain/kineticReliefState';
import {
  KINETIC_RELIEF_TOKENS,
  SIX_INK_CONTOUR_LAYERS,
  getAllDesignSystemHexTokens,
  isForbiddenPurpleOklch,
} from '../../lib/designTokens';
import { KineticReliefCover } from '../KineticReliefCover';
import {
  RELIEF_FONT_SPEC,
  createTokenWidthMeasurer,
  renderKineticReliefFrame,
  type ReliefCanvas2DLike,
} from '../kineticReliefRenderer';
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

interface RecordedDrawOp {
  op: 'fillRect' | 'fill' | 'stroke' | 'fillText';
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  globalAlpha: number;
  font: string;
  text?: string;
  pts: Array<{ x: number; y: number }>;
  transform: [number, number, number, number, number, number];
}

function createRecordingCanvasContext(): {
  ctx: ReliefCanvas2DLike;
  ops: RecordedDrawOp[];
} {
  const ops: RecordedDrawOp[] = [];
  let currentPath: Array<{ x: number; y: number }> = [];
  let currentTransform: [number, number, number, number, number, number] = [
    1, 0, 0, 1, 0, 0,
  ];

  const ctx: ReliefCanvas2DLike = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineJoin: 'miter',
    font: '10px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    setTransform(a: number, b: number, c: number, d: number, e: number, f: number) {
      currentTransform = [a, b, c, d, e, f];
    },
    fillRect(x: number, y: number, w: number, h: number) {
      ops.push({
        op: 'fillRect',
        fillStyle: String(this.fillStyle),
        strokeStyle: String(this.strokeStyle),
        lineWidth: this.lineWidth,
        globalAlpha: this.globalAlpha,
        font: this.font,
        pts: [
          { x, y },
          { x: x + w, y: y + h },
        ],
        transform: [...currentTransform],
      });
    },
    beginPath() {
      currentPath = [];
    },
    moveTo(x: number, y: number) {
      currentPath.push({ x, y });
    },
    lineTo(x: number, y: number) {
      currentPath.push({ x, y });
    },
    closePath() {},
    fill() {
      ops.push({
        op: 'fill',
        fillStyle: String(this.fillStyle),
        strokeStyle: String(this.strokeStyle),
        lineWidth: this.lineWidth,
        globalAlpha: this.globalAlpha,
        font: this.font,
        pts: currentPath.map((p) => ({ ...p })),
        transform: [...currentTransform],
      });
    },
    stroke() {
      ops.push({
        op: 'stroke',
        fillStyle: String(this.fillStyle),
        strokeStyle: String(this.strokeStyle),
        lineWidth: this.lineWidth,
        globalAlpha: this.globalAlpha,
        font: this.font,
        pts: currentPath.map((p) => ({ ...p })),
        transform: [...currentTransform],
      });
    },
    fillText(text: string) {
      ops.push({
        op: 'fillText',
        fillStyle: String(this.fillStyle),
        strokeStyle: String(this.strokeStyle),
        lineWidth: this.lineWidth,
        globalAlpha: this.globalAlpha,
        font: this.font,
        text,
        pts: [],
        transform: [...currentTransform],
      });
    },
    measureText(text: string) {
      return { width: text === '*' ? 13 : text.length * 15 } as TextMetrics;
    },
  };

  return { ctx, ops };
}

describe('hq#7 R3 — 3A-3 Bottom Drafting Dock & Full-Canvas 6-Ink Slow Contour Relief', () => {
  describe('Suite 1 — Full-Canvas Terrain (No Central Hole), (H-80)*0.51 Camera & 0.6x Wave Pace', () => {
    it('aligns camera cy to (height-80)*0.51, removes central cutout, slows waves by 40%, and spans 5 canvas zones', () => {
      assert.equal(RELIEF_ROLL_DEG, -5.4);
      assert.equal(RELIEF_PITCH_DEG, 34);
      assert.equal(RELIEF_DOCK_HEIGHT_PX, 80);
      assert.equal(RELIEF_WAVE_TIME_SCALE, 0.6);

      const cam1440 = createReliefCamera(1440, 900);
      assert.equal(cam1440.camDist, RELIEF_CAM_DIST);
      assert.equal(cam1440.focal, RELIEF_BASE_FOCAL);
      assert.ok(Math.abs(cam1440.cy - (900 - 80) * 0.51) < 1e-9);

      const cam1024 = createReliefCamera(1024, 768);
      assert.ok(Math.abs(cam1024.cy - (768 - 80) * 0.51) < 1e-9);

      // No central white bowl cutout helper remains
      assert.equal('computeCentralBowlAttenuation' in kineticReliefState, false);
      const stateSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/domain/kineticReliefState.ts'),
        'utf8',
      );
      assert.equal(stateSrc.includes('computeCentralBowlAttenuation'), false);

      // Upper 91% canvas (0..vh-80) contains all 7 levels (0..6) and >=5 peaks across TL/TR/BL/BR/CENTER at t=0
      const upperH = 900 - RELIEF_DOCK_HEIGHT_PX;
      const zones = { TL: 0, TR: 0, BL: 0, BR: 0, CENTER: 0 };
      const presentLevels = new Set<number>();
      for (let sy = 30; sy < upperH - 20; sy += 28) {
        for (let sx = 30; sx < 1440 - 20; sx += 28) {
          const { wx, wz } = screenToGroundWorld(sx, sy, cam1440);
          const elev = evaluateBlockElevation(wx, wz, 0);
          presentLevels.add(elev.levelCount);
          if (
            Math.abs(sx - cam1440.cx) < 1440 * 0.14 &&
            Math.abs(sy - cam1440.cy) < upperH * 0.18
          ) {
            zones.CENTER = Math.max(zones.CENTER, elev.levelCount);
          } else {
            const q = `${sy < cam1440.cy ? 'T' : 'B'}${sx < cam1440.cx ? 'L' : 'R'}` as keyof typeof zones;
            zones[q] = Math.max(zones[q], elev.levelCount);
          }
        }
      }
      for (const lvl of [0, 1, 2, 3, 4, 5, 6]) {
        assert.ok(presentLevels.has(lvl), `Expected level ${lvl} present at t=0`);
      }
      assert.ok(
        zones.TL >= 5 &&
          zones.TR >= 5 &&
          zones.BL >= 5 &&
          zones.BR >= 5 &&
          zones.CENTER >= 5,
        `Expected full-canvas 6-ink ridges across all 5 zones without central cutout, got ${JSON.stringify(zones)}`,
      );

      // 40% wave slowdown: delta over 0.5s is strictly slower than unscaled 1.0x time step (0.5 / 0.6)
      const pt = { wx: -620, wz: -580 };
      const deltaSlow = Math.abs(
        evaluateBaseTerrainField(pt.wx, pt.wz, 0.5) -
          evaluateBaseTerrainField(pt.wx, pt.wz, 0),
      );
      const deltaUnscaled = Math.abs(
        evaluateBaseTerrainField(pt.wx, pt.wz, 0.5 / RELIEF_WAVE_TIME_SCALE) -
          evaluateBaseTerrainField(pt.wx, pt.wz, 0),
      );
      assert.ok(deltaSlow > 0.005 && deltaSlow < deltaUnscaled);

      // Continuous multi-modal evolution across t=0, 4, 8
      const samplePts = [
        { wx: -620, wz: -580 },
        { wx: 640, wz: -540 },
        { wx: -20, wz: -30 },
        { wx: 440, wz: 330 },
      ];
      const deltaSum = samplePts.reduce((acc, p) => {
        const h0 = evaluateBlockElevation(p.wx, p.wz, 0).hNorm;
        const h4 = evaluateBlockElevation(p.wx, p.wz, 4.0).hNorm;
        const h8 = evaluateBlockElevation(p.wx, p.wz, 8.0).hNorm;
        return acc + Math.abs(h4 - h0) + Math.abs(h8 - h4);
      }, 0);
      assert.ok(deltaSum > 0.25, `Terrain must evolve continuously (deltaSum=${deltaSum})`);
    });

    it('covers all 4 screen corners with staggered full-bleed word blocks on desktop and mobile viewports', () => {
      const measure = createTokenWidthMeasurer(null);
      for (const [vw, vh] of [
        [1440, 900],
        [1024, 768],
        [1920, 1080],
        [375, 667],
      ] as const) {
        const cam = createReliefCamera(vw, vh);
        const grid = buildReliefWordGrid(cam, measure);
        assert.ok(grid.length > 250, `Expected dense grid for ${vw}x${vh}`);

        const corners = [
          { name: 'TL', sx: 8, sy: 8 },
          { name: 'TR', sx: vw - 8, sy: 8 },
          { name: 'BL', sx: 8, sy: vh - 8 },
          { name: 'BR', sx: vw - 8, sy: vh - 8 },
        ];
        for (const corner of corners) {
          const hit = grid.some((b) => {
            const p0 = projectReliefPoint(b.wx0, 0, b.wz0, cam);
            const p1 = projectReliefPoint(b.wx1, 0, b.wz1, cam);
            const minX = Math.min(p0.x, p1.x) - 45;
            const maxX = Math.max(p0.x, p1.x) + 45;
            const minY = Math.min(p0.y, p1.y) - 35;
            const maxY = Math.max(p0.y, p1.y) + 35;
            return (
              corner.sx >= minX &&
              corner.sx <= maxX &&
              corner.sy >= minY &&
              corner.sy <= maxY
            );
          });
          assert.equal(hit, true, `Corner ${corner.name} must be filled at ${vw}x${vh}`);
        }
      }
    });
  });

  describe('Suite 2 — Analytic Ground Inverse Projection, Pointer Probe Lift & Bottom Dock Yield', () => {
    it('inverts ground points within 1e-6, raises flat valleys under probe, and yields when entering bottom 80px dock', () => {
      const cam = createReliefCamera(1440, 900);
      for (const [wx, wz] of [
        [-720, -640],
        [0, 0],
        [520, 290],
        [-310, 410],
        [680, -490],
      ] as const) {
        const proj = projectReliefPoint(wx, 0, wz, cam);
        const back = screenToGroundWorld(proj.x, proj.y, cam);
        assert.ok(Math.abs(back.wx - wx) < 1e-6, `wx mismatch: ${back.wx} vs ${wx}`);
        assert.ok(Math.abs(back.wz - wz) < 1e-6, `wz mismatch: ${back.wz} vs ${wz}`);
      }

      // Natural valley at t=0 lifts into multi-layer contour column when pointer probe settles, then decays cleanly
      const flatPt = { wx: 538, wz: -65 };
      assert.equal(evaluateBlockElevation(flatPt.wx, flatPt.wz, 0).levelCount, 0);

      let probe = {
        ...createInitialPointerProbe(),
        active: true,
        wx: flatPt.wx,
        wz: flatPt.wz,
        targetWx: flatPt.wx,
        targetWz: flatPt.wz,
      };
      for (let i = 0; i < 40; i += 1) {
        probe = stepPointerProbe(probe, 1 / 60);
      }
      assert.ok(probe.strength > 0.95);
      const lifted = evaluateBlockElevation(flatPt.wx, flatPt.wz, 0, probe);
      assert.ok(lifted.levelCount >= 4, `Expected probe lift >=4, got ${lifted.levelCount}`);

      probe = { ...probe, active: false };
      for (let i = 0; i < 90; i += 1) {
        probe = stepPointerProbe(probe, 1 / 60);
      }
      assert.ok(probe.strength < 0.01);
      assert.equal(evaluateBlockElevation(flatPt.wx, flatPt.wz, 0, probe).levelCount, 0);

      // Entering bottom 80px dock yields pointer probe automatically
      assert.equal(shouldYieldPointerToDock(400, 900), false);
      assert.equal(shouldYieldPointerToDock(819, 900), false);
      assert.equal(shouldYieldPointerToDock(820, 900), true);
      assert.equal(shouldYieldPointerToDock(899, 900), true);

      const coverSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/KineticReliefCover.tsx'),
        'utf8',
      );
      assert.match(coverSrc, /closest\('\[data-testid="kinetic-cover-dock"\]'\)/);
      assert.match(coverSrc, /shouldYieldPointerToDock\(sy,\s*viewH\)/);
    });
  });

  describe('Suite 3 — 3-Pass Painter Rendering, Directional Shadows & Zero Occlusion Inversions', () => {
    it('executes Pass 1 flat -> Pass 2 shadows -> Pass 3 sorted prisms with affine top typography', () => {
      const cam = createReliefCamera(1440, 900);
      const measure = createTokenWidthMeasurer(null);
      const grid = buildReliefWordGrid(cam, measure);
      const { ctx, ops } = createRecordingCanvasContext();

      const stats = renderKineticReliefFrame(ctx, {
        camera: cam,
        dpr: 2,
        grid,
        timeSec: 0,
        probe: createInitialPointerProbe(),
      });

      assert.deepEqual(stats.passOrder, ['pass1:flat', 'pass2:shadows', 'pass3:columns']);
      assert.ok(stats.flatCount > 0 && stats.elevatedCount > 0);

      // Base background fillRect uses #F8F9FB
      assert.equal(ops[0]?.op, 'fillRect');
      assert.equal(ops[0]?.fillStyle, KINETIC_RELIEF_TOKENS.paperBg);

      // Strict pass ordering: flat fillText (0.92 alpha) < shadow fill (rgba 15,23,42) < column fillText
      const firstFlatTextIdx = ops.findIndex(
        (o) =>
          o.op === 'fillText' &&
          (o.fillStyle === KINETIC_RELIEF_TOKENS.flatWordInk ||
            o.fillStyle === KINETIC_RELIEF_TOKENS.flatSeparatorInk),
      );
      const firstShadowIdx = ops.findIndex(
        (o) => o.op === 'fill' && o.fillStyle.startsWith('rgba(15, 23, 42,'),
      );
      const lastShadowIdx = ops.reduce(
        (acc, o, i) =>
          o.op === 'fill' && o.fillStyle.startsWith('rgba(15, 23, 42,') ? i : acc,
        -1,
      );
      const firstColumnFillIdx = ops.findIndex(
        (o) =>
          o.op === 'fill' &&
          SIX_INK_CONTOUR_LAYERS.some((l) => l.top === o.fillStyle || l.front === o.fillStyle),
      );
      assert.ok(firstFlatTextIdx > 0);
      assert.ok(firstShadowIdx > firstFlatTextIdx);
      assert.ok(firstColumnFillIdx > lastShadowIdx);

      // Verify directional shadow formula & Painter's sort order (row asc, |sc.x - cx| desc)
      const sampleElev = evaluateBlockElevation(-20, -30, 0);
      assert.ok(sampleElev.levelCount >= 4);
      assert.ok(Math.abs(sampleElev.shadowDx - sampleElev.worldH * 0.22) < 1e-6);
      assert.ok(Math.abs(sampleElev.shadowDz - sampleElev.worldH * 0.28) < 1e-6);
      assert.ok(
        Math.abs(
          sampleElev.shadowAlpha - Math.min(0.13, 0.035 + sampleElev.hNorm * 0.095),
        ) < 1e-6,
      );

      for (let i = 1; i < stats.sortedColumns.length; i += 1) {
        const prev = stats.sortedColumns[i - 1]!;
        const curr = stats.sortedColumns[i]!;
        assert.ok(prev.row <= curr.row, 'Columns must be sorted by row ascending');
        if (prev.row === curr.row) {
          assert.ok(
            Math.abs(prev.screenCenterX - cam.cx) >=
              Math.abs(curr.screenCenterX - cam.cx) - 1e-6,
            'Same-row columns must sort outer-to-center',
          );
        }
      }

      // Side-face inward visibility invariant
      assert.equal(resolveVisibleSideFace(20, 110), 'left');
      assert.equal(resolveVisibleSideFace(-110, -20), 'right');
      assert.equal(resolveVisibleSideFace(-30, 30), 'none');

      // Zero same-row lateral occlusion inversions across all elevated prisms
      const byId = new Map(grid.map((b) => [b.id, b]));
      let inversions = 0;
      for (let i = 0; i < stats.sortedColumns.length; i += 1) {
        const aCol = stats.sortedColumns[i]!;
        const a = byId.get(aCol.id)!;
        const aElev = evaluateBlockElevation(a.wxCenter, a.wzCenter, 0);
        const s0 = cam.focal / (cam.camDist - a.wz1 * cam.cosPitch);
        const s1 =
          cam.focal / (cam.camDist - a.wz1 * cam.cosPitch - aElev.worldH * cam.sinPitch);
        const aMin = Math.min(a.wx0 * s0, a.wx0 * s1);
        const aMax = Math.max(a.wx1 * s0, a.wx1 * s1);

        for (let j = i + 1; j < stats.sortedColumns.length; j += 1) {
          const bCol = stats.sortedColumns[j]!;
          if (bCol.row !== aCol.row) break;
          const b = byId.get(bCol.id)!;
          const bElev = evaluateBlockElevation(b.wxCenter, b.wzCenter, 0);
          const bs0 = cam.focal / (cam.camDist - b.wz1 * cam.cosPitch);
          const bs1 =
            cam.focal / (cam.camDist - b.wz1 * cam.cosPitch - bElev.worldH * cam.sinPitch);
          const bMin = Math.min(b.wx0 * bs0, b.wx0 * bs1);
          const bMax = Math.max(b.wx1 * bs0, b.wx1 * bs1);
          if (Math.max(aMin, bMin) < Math.min(aMax, bMax)) {
            const distA = a.wx0 > 0 ? a.wx0 : a.wx1 < 0 ? -a.wx1 : 0;
            const distB = b.wx0 > 0 ? b.wx0 : b.wx1 < 0 ? -b.wx1 : 0;
            if (distA < distB) inversions += 1;
          }
        }
      }
      assert.equal(inversions, 0);

      // Verify top border stroke (0.7px), front crest highlight (rgba(255,255,255,0.34)), and Geist font spec
      assert.ok(ops.some((o) => o.op === 'stroke' && o.lineWidth === 0.7));
      assert.ok(
        ops.some(
          (o) =>
            o.op === 'stroke' &&
            o.strokeStyle === 'rgba(255,255,255,0.34)' &&
            o.lineWidth === 0.9,
        ),
      );
      assert.ok(
        ops.some(
          (o) =>
            o.op === 'fillText' &&
            o.font === RELIEF_FONT_SPEC &&
            Math.abs(o.transform[0]) > 0.2,
        ),
      );
      assert.ok(sortElevatedBlocksForPainter([], cam.cx).length === 0);
    });
  });

  describe('Suite 4 — Six-Ink Calibrated Palette & Architectural Cream Contrast', () => {
    it('defines exact 6 contour layers (cobalt -> royal -> ice -> cream -> apricot -> vermilion) with cardstock border', () => {
      assert.equal(SIX_INK_CONTOUR_LAYERS.length, 6);
      assert.deepEqual(
        SIX_INK_CONTOUR_LAYERS.map((l) => [l.top, l.front, l.side, l.text, l.border]),
        [
          ['#244A9E', '#1A387C', '#142C63', '#FFFFFF', 'rgba(20,44,98,0.20)'],
          ['#5278C4', '#3D62AE', '#305091', '#FFFFFF', 'rgba(30,58,120,0.16)'],
          ['#A2BCE5', '#82A2D6', '#6B8DC4', '#0F172A', 'rgba(30,58,120,0.16)'],
          ['#F3EDE2', '#DDD3C2', '#C7BCA8', '#111827', 'rgba(15,23,42,0.17)'],
          ['#EEA98E', '#D68B6E', '#BE7458', '#111827', 'rgba(120,53,35,0.18)'],
          ['#E05246', '#C23C31', '#A42E24', '#111827', 'rgba(120,25,20,0.20)'],
        ],
      );
    });
  });

  describe('Suite 5 — FieldNotes Research Word Corpus & Staggered Swiss Rhythm', () => {
    it('contains all required uppercase phrases and * separators staggered across rows', () => {
      const tokens = tokenizeReliefCorpus();
      for (const expectedWord of [
        'FIELDNOTES',
        'EVERY',
        'CLUE',
        'RISES',
        'SIX',
        'INKS',
        'ONTOLOGY',
        'CONTOURS',
        'HYPOTHESES',
        'SYNTHESIS',
        'RELIEF',
        'COLOUR',
        'NEVER',
        'FLAT',
        'CITATIONS',
        '*',
      ]) {
        assert.ok(tokens.includes(expectedWord), `Corpus missing token: ${expectedWord}`);
      }
      assert.equal(FIELDNOTES_RELIEF_CORPUS, FIELDNOTES_RELIEF_CORPUS.toUpperCase());

      const cam = createReliefCamera(1440, 900);
      const grid = buildReliefWordGrid(cam, createTokenWidthMeasurer(null));
      const row0 = grid.filter((b) => b.row === 0);
      const row1 = grid.filter((b) => b.row === 1);
      assert.ok(row0.length > 5 && row1.length > 5);
      assert.notEqual(row0[0]?.token, row1[0]?.token);
      assert.notEqual(row0[0]?.wx0, row1[0]?.wx0);
    });
  });

  describe('Suite 6 — sessionStorage Anti-Reintercept, TopNav Return & #5/#6 Zero-Regression', () => {
    it('persists workbench entry per session and preserves TopNav cover return without sticker wording', () => {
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

      assert.equal(hasEnteredWorkbenchInSession(memoryStorage), false);
      assert.equal(resolveInitialCoverVisibility({ storage: memoryStorage }), true);

      markWorkbenchEnteredInSession(memoryStorage);
      assert.equal(store.get(KINETIC_COVER_SESSION_KEY), '1');
      assert.equal(hasEnteredWorkbenchInSession(memoryStorage), true);
      assert.equal(resolveInitialCoverVisibility({ storage: memoryStorage }), false);

      resetCoverInSession(memoryStorage);
      assert.equal(hasEnteredWorkbenchInSession(memoryStorage), false);
      assert.equal(resolveInitialCoverVisibility({ storage: memoryStorage }), true);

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

      // TopNav brand button updates cleanly in ZH & EN without legacy sticker copy
      const zhNav = renderZh(
        React.createElement(TopNav, {
          stage: 'sources',
          onSelectStage: noop,
          onOpenAddSource: noop,
          onReturnToCover: noop,
        }),
      );
      assert.match(zhNav, /<button[^>]*data-testid="topnav-brand-cover-btn"/);
      assert.match(zhNav, /title="返回 FieldNotes 封面"/);
      assert.match(zhNav, /aria-label="返回 FieldNotes 封面"/);
      assert.equal(zhNav.includes('贴纸'), false);
      assert.match(zhNav, /data-testid="topnav-settings-btn"/);

      const enNav = renderEn(
        React.createElement(TopNav, {
          stage: 'sources',
          onSelectStage: noop,
          onOpenAddSource: noop,
          onReturnToCover: noop,
        }),
      );
      assert.match(enNav, /title="Return to FieldNotes cover"/);
      assert.match(enNav, /aria-label="Return to FieldNotes cover"/);
      assert.equal(enNav.toLowerCase().includes('sticker'), false);

      // Full <App /> SSR mounts R3 cover alongside #5/#6 workbench invariants
      const appHtml = renderToStaticMarkup(React.createElement(App));
      assert.match(appHtml, /data-testid="kinetic-cover-root"/);
      assert.match(appHtml, /data-testid="kinetic-cover-dock"/);
      assert.match(appHtml, /data-testid="topnav-brand-cover-btn"/);
      assert.match(appHtml, /data-testid="topnav-settings-btn"/);
      assert.match(appHtml, /线索整理/);

      const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
      assert.match(appSrc, /if\s*\(showCover\)\s*return;/);
      assert.match(appSrc, /onReturnToCover=\{handleReturnToCover\}/);
      assert.match(appSrc, /inert=\{backendConnected === null \|\| showCover\}/);
      assert.match(appSrc, /<KineticReliefCover\s+onEnterWorkbench=\{handleEnterWorkbenchFromCover\}/);
    });
  });

  describe('Suite 7 — 3A-3 Bottom Dock, Zero Central Card, Zero Pause Button & Silent Reduced Motion', () => {
    it('renders full-width #EEF1F6 bottom dock with FieldNotes. + architectural CTA, removes card/pause pill, and respects reduced motion', () => {
      assert.equal(
        detectPrefersReducedMotion({
          matchMedia: (q) => ({ matches: q.includes('prefers-reduced-motion') }),
        }),
        true,
      );
      assert.equal(detectPrefersReducedMotion(null), false);

      const zhCopy = getKineticCoverCopy('zh');
      const enCopy = getKineticCoverCopy('en');
      assert.equal(zhCopy.enterCta, '进入工作台');
      assert.equal(enCopy.enterCta, 'Enter Workbench');
      assert.equal('pauseMotion' in zhCopy, false);
      assert.equal('resumeMotion' in zhCopy, false);

      // Running ZH SSR
      const runningZhHtml = renderZh(
        React.createElement(KineticReliefCover, {
          onEnterWorkbench: noop,
          initialReducedMotion: false,
        }),
      );
      assert.match(runningZhHtml, /data-testid="kinetic-cover-root"/);
      assert.match(runningZhHtml, /data-motion-state="running"/);
      assert.match(runningZhHtml, /data-reduced-motion="false"/);
      assert.match(runningZhHtml, /data-pointer-active="false"/);
      assert.match(runningZhHtml, /data-testid="kinetic-relief-canvas"/);
      assert.match(runningZhHtml, /data-testid="kinetic-cover-dock"/);
      assert.match(runningZhHtml, /data-testid="kinetic-cover-enter-btn"/);

      // Zero central floating white card & zero manual pause pill
      assert.equal(runningZhHtml.includes('kinetic-cover-card'), false);
      assert.equal(runningZhHtml.includes('kinetic-cover-pause-btn'), false);
      assert.equal(runningZhHtml.includes('暂停动效'), false);
      assert.equal(runningZhHtml.includes('继续动效'), false);

      // Strict 3A-3 dock styling & exact 2-element children (FieldNotes. left + architectural CTA right)
      assert.match(
        runningZhHtml,
        /<footer[^>]*data-testid="kinetic-cover-dock"[^>]*class="[^"]*inset-x-0[^"]*bottom-0[^"]*h-\[80px\][^"]*px-6 sm:px-14[^"]*bg-\[#EEF1F6\][^"]*border-t border-\[rgba\(15,23,42,0\.12\)\][^"]*rounded-none[^"]*shadow-none[^"]*"/,
      );
      const dockMatch = runningZhHtml.match(
        /<footer[^>]*data-testid="kinetic-cover-dock"[^>]*>([\s\S]*?)<\/footer>/,
      );
      assert.ok(dockMatch, 'Dock footer markup must exist');
      assert.match(
        dockMatch[1]!,
        /^<h1[^>]*class="[^"]*text-\[28px\] sm:text-\[32px\][^"]*font-bold[^"]*tracking-\[-0\.04em\][^"]*text-\[#111827\][^"]*">FieldNotes<span[^>]*class="text-\[#1A4BE0\]">\.<\/span><\/h1><button[^>]*data-testid="kinetic-cover-enter-btn"[^>]*class="[^"]*h-\[42px\][^"]*px-\[22px\][^"]*rounded-\[6px\][^"]*bg-\[#111827\][^"]*hover:bg-\[#1E293B\][^"]*text-\[#FFFFFF\][^"]*text-\[14px\][^"]*font-medium[^"]*"[^>]*><span>进入工作台<\/span><span[^>]*>→<\/span><\/button>$/,
      );

      // Reduced motion silently settles at paused static t=0 frame without pause button
      const reducedEnHtml = renderEn(
        React.createElement(KineticReliefCover, {
          onEnterWorkbench: noop,
          initialReducedMotion: true,
        }),
      );
      assert.match(reducedEnHtml, /data-motion-state="paused"/);
      assert.match(reducedEnHtml, /data-reduced-motion="true"/);
      assert.match(reducedEnHtml, /Enter Workbench/);
      assert.equal(reducedEnHtml.includes('Pause motion'), false);
      assert.equal(reducedEnHtml.includes('Resume motion'), false);
      assert.equal(reducedEnHtml.includes('kinetic-cover-pause-btn'), false);
      assert.equal(reducedEnHtml.includes('kinetic-cover-card'), false);

      // Zero extraneous corner copy or feature badges
      for (const bannedText of [
        'RESEARCH WORKBENCH',
        'Sheet & Biro',
        'WebGL',
        '01–04 WORKBENCH',
        'KNOWLEDGE GRAPH',
        'SIX INKS',
        'Canvas 2D',
      ]) {
        assert.equal(
          runningZhHtml.includes(bannedText),
          false,
          `Cover DOM must not leak corner or dock clutter: "${bannedText}"`,
        );
      }

      // Reduced-motion mode halts rAF and pointer canvas redraws, and identical (t, probe) renders deterministically
      const coverSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/KineticReliefCover.tsx'),
        'utf8',
      );
      assert.match(
        coverSrc,
        /if\s*\(typeof window === 'undefined' \|\| reducedMotion\)\s*\{\s*return;\s*\}/,
      );
      assert.match(coverSrc, /if\s*\(reducedMotionRef\.current\)\s*\{\s*return;\s*\}/);
      assert.equal(coverSrc.includes('kinetic-cover-card'), false);
      assert.equal(coverSrc.includes('kinetic-cover-pause-btn'), false);

      const cam = createReliefCamera(1440, 900);
      const grid = buildReliefWordGrid(cam, createTokenWidthMeasurer(null));
      const frameA = createRecordingCanvasContext();
      const frameB = createRecordingCanvasContext();
      renderKineticReliefFrame(frameA.ctx, { camera: cam, dpr: 2, grid, timeSec: 0, probe: null });
      renderKineticReliefFrame(frameB.ctx, { camera: cam, dpr: 2, grid, timeSec: 0, probe: null });
      assert.deepEqual(frameA.ops, frameB.ops);
    });
  });

  describe('Suite 8 — Design Redlines (#EEF1F6 Zero Purple, Zero Blur) & Complete R1 Elimination', () => {
    it('registers #EEF1F6 dockBg with zero OKLCH purple, zero backdrop-filter, zero external fonts, and zero R1 remnants', () => {
      assert.equal(KINETIC_RELIEF_TOKENS.dockBg, '#EEF1F6');

      const allTokens = getAllDesignSystemHexTokens();
      assert.ok(allTokens.some((t) => t.name === 'KINETIC_RELIEF_TOKENS.dockBg' && t.hex === '#EEF1F6'));
      assert.ok(allTokens.some((t) => t.name.startsWith('SIX_INK_CONTOUR_LAYERS.')));
      assert.equal(
        allTokens.some((t) => t.name.startsWith('PEEL_COVER_TOKENS.')),
        false,
      );

      for (const token of allTokens) {
        assert.equal(
          isForbiddenPurpleOklch(token.hex),
          false,
          `Design token ${token.name} (${token.hex}) must not be OKLCH purple`,
        );
      }

      const targetFiles = [
        'src/domain/kineticReliefState.ts',
        'src/components/kineticReliefRenderer.ts',
        'src/components/KineticReliefCover.tsx',
        'src/lib/designTokens.ts',
        'src/index.css',
        'src/main.tsx',
        'index.html',
      ];
      for (const rel of targetFiles) {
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

      const mainSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/main.tsx'), 'utf8');
      assert.match(mainSrc, /@fontsource\/geist\/700\.css/);

      // All 5 R1 files and legacy tokens/CSS classes must remain deleted
      for (const removedRel of [
        'src/components/PeelStickerCover.tsx',
        'src/components/peelStickerTextures.ts',
        'src/components/peelStickerWebgl.ts',
        'src/domain/peelStickerState.ts',
        'src/components/__tests__/peel_sticker_cover.test.ts',
      ]) {
        assert.equal(
          fs.existsSync(path.resolve(process.cwd(), removedRel)),
          false,
          `R1 file ${removedRel} must be deleted`,
        );
      }

      const tokensSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/lib/designTokens.ts'),
        'utf8',
      );
      const cssSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
      assert.equal(tokensSrc.includes('PEEL_COVER_TOKENS'), false);
      assert.equal(cssSrc.includes('fn-peel-cover-grid'), false);
    });
  });
});
