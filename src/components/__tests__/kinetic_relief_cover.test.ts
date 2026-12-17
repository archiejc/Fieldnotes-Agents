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
  RELIEF_BLOCK_DEPTH_Z,
  RELIEF_CAM_DIST,
  RELIEF_KEYCAP_BASE_HEIGHT,
  RELIEF_KEYCAP_CZ,
  RELIEF_KEYCAP_REST_HEIGHT,
  RELIEF_MAX_WORLD_HEIGHT,
  RELIEF_PITCH_DEG,
  RELIEF_ROLL_DEG,
  RELIEF_ROW_STEP_Z,
  RELIEF_WAVE_TIME_SCALE,
  RELIEF_WORDMARK_CZ,
  RELIEF_WORDMARK_HEIGHT,
  RELIEF_WORDMARK_Z_COMPENSATION,
  RELIEF_WORLD_FONT_SIZE,
  buildReliefWordGrid,
  collidesWithMonumentFootprint,
  computeEnterKeycapScreenBounds,
  computeMonumentProtectionMask,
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
  shouldYieldPointerToMonument,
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
  RELIEF_KEYCAP_FONT_SPEC,
  RELIEF_TITLE_FONT_SPEC,
  RELIEF_TITLE_TEXT,
  createTokenWidthMeasurer,
  renderKineticReliefFrame,
  waitForReliefFontsReady,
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
  op: 'fillRect' | 'fill' | 'stroke' | 'fillText' | 'strokeText';
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  globalAlpha: number;
  font: string;
  letterSpacing: string;
  text?: string;
  pts: Array<{ x: number; y: number }>;
  hasQuadCurve?: boolean;
  transform: [number, number, number, number, number, number];
}

function createRecordingCanvasContext(): {
  ctx: ReliefCanvas2DLike;
  ops: RecordedDrawOp[];
} {
  const ops: RecordedDrawOp[] = [];
  let currentPath: Array<{ x: number; y: number }> = [];
  let currentHasQuadCurve = false;
  let currentTransform: [number, number, number, number, number, number] = [
    1, 0, 0, 1, 0, 0,
  ];

  const ctx: ReliefCanvas2DLike = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineJoin: 'miter',
    lineCap: 'butt',
    font: '10px sans-serif',
    letterSpacing: '0px',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    globalAlpha: 1,
    setTransform(
      a: number,
      b: number,
      c: number,
      d: number,
      e: number,
      f: number,
    ) {
      currentTransform = [a, b, c, d, e, f];
    },
    fillRect(x: number, y: number, w: number, h: number) {
      ops.push({
        op: 'fillRect',
        fillStyle: String(this.fillStyle),
        strokeStyle: String(this.strokeStyle),
        lineWidth: this.lineWidth,
        lineCap: this.lineCap,
        lineJoin: this.lineJoin,
        globalAlpha: this.globalAlpha,
        font: this.font,
        letterSpacing: this.letterSpacing ?? '0px',
        pts: [
          { x, y },
          { x: x + w, y: y + h },
        ],
        transform: [...currentTransform],
      });
    },
    beginPath() {
      currentPath = [];
      currentHasQuadCurve = false;
    },
    moveTo(x: number, y: number) {
      currentPath.push({ x, y });
    },
    lineTo(x: number, y: number) {
      currentPath.push({ x, y });
    },
    quadraticCurveTo(cpx: number, cpy: number, x: number, y: number) {
      currentHasQuadCurve = true;
      currentPath.push({ x: cpx, y: cpy }, { x, y });
    },
    closePath() {},
    fill() {
      ops.push({
        op: 'fill',
        fillStyle: String(this.fillStyle),
        strokeStyle: String(this.strokeStyle),
        lineWidth: this.lineWidth,
        lineCap: this.lineCap,
        lineJoin: this.lineJoin,
        globalAlpha: this.globalAlpha,
        font: this.font,
        letterSpacing: this.letterSpacing ?? '0px',
        pts: currentPath.map((p) => ({ ...p })),
        hasQuadCurve: currentHasQuadCurve,
        transform: [...currentTransform],
      });
    },
    stroke() {
      ops.push({
        op: 'stroke',
        fillStyle: String(this.fillStyle),
        strokeStyle: String(this.strokeStyle),
        lineWidth: this.lineWidth,
        lineCap: this.lineCap,
        lineJoin: this.lineJoin,
        globalAlpha: this.globalAlpha,
        font: this.font,
        letterSpacing: this.letterSpacing ?? '0px',
        pts: currentPath.map((p) => ({ ...p })),
        hasQuadCurve: currentHasQuadCurve,
        transform: [...currentTransform],
      });
    },
    fillText(text: string) {
      ops.push({
        op: 'fillText',
        fillStyle: String(this.fillStyle),
        strokeStyle: String(this.strokeStyle),
        lineWidth: this.lineWidth,
        lineCap: this.lineCap,
        lineJoin: this.lineJoin,
        globalAlpha: this.globalAlpha,
        font: this.font,
        letterSpacing: this.letterSpacing ?? '0px',
        text,
        pts: [],
        transform: [...currentTransform],
      });
    },
    strokeText(text: string) {
      ops.push({
        op: 'strokeText',
        fillStyle: String(this.fillStyle),
        strokeStyle: String(this.strokeStyle),
        lineWidth: this.lineWidth,
        lineCap: this.lineCap,
        lineJoin: this.lineJoin,
        globalAlpha: this.globalAlpha,
        font: this.font,
        letterSpacing: this.letterSpacing ?? '0px',
        text,
        pts: [],
        transform: [...currentTransform],
      });
    },
    measureText(text: string) {
      return { width: text === '*' ? 10 : text.length * 11 } as TextMetrics;
    },
    createLinearGradient() {
      const stops: Array<{ offset: number; color: string }> = [];
      return {
        addColorStop(offset: number, color: string) {
          stops.push({ offset, color });
        },
        toString() {
          return `linear-gradient(${stops.map((s) => `${s.offset}:${s.color}`).join(',')})`;
        },
      } as unknown as CanvasGradient;
    },
  };

  return { ctx, ops };
}

describe('hq#8 — Full-Viewport 6-Ink Contour Relief with Inter ExtraBold FieldNotes & Mechanical ENTER Keycap', () => {
  describe('Suite 1 — Dock Elimination, Full-Viewport cy=0.51*H Camera, Central Basin & Footprint Collision', () => {
    it('removes bottom dock constants, sets cy=height*0.51, keeps 0.6x wave pace & central basin, and culls colliding monument blocks', () => {
      assert.equal('RELIEF_DOCK_HEIGHT_PX' in kineticReliefState, false);
      assert.equal('shouldYieldPointerToDock' in kineticReliefState, false);
      assert.equal('dockBg' in KINETIC_RELIEF_TOKENS, false);

      assert.equal(RELIEF_ROLL_DEG, -5.4);
      assert.equal(RELIEF_PITCH_DEG, 34);
      assert.equal(RELIEF_CAM_DIST, 1720);
      assert.equal(RELIEF_BASE_FOCAL, 1600);
      assert.equal(RELIEF_WAVE_TIME_SCALE, 0.6);
      assert.equal(RELIEF_WORLD_FONT_SIZE, 18);
      assert.equal(RELIEF_BLOCK_DEPTH_Z, 22.5);
      assert.equal(RELIEF_ROW_STEP_Z, 31);
      assert.equal(RELIEF_MAX_WORLD_HEIGHT, 88);

      const cam1440 = createReliefCamera(1440, 900);
      assert.equal(cam1440.cx, 720);
      assert.ok(Math.abs(cam1440.cy - 900 * 0.51) < 1e-9);
      assert.equal(cam1440.focal, RELIEF_BASE_FOCAL);

      const cam1024 = createReliefCamera(1024, 768);
      assert.ok(Math.abs(cam1024.cy - 768 * 0.51) < 1e-9);

      // Full-viewport 1440x900 contains all 7 levels (0..6) and 4 outer quadrants >= 5 at t=0
      const zones = { TL: 0, TR: 0, BL: 0, BR: 0 };
      const presentLevels = new Set<number>();
      for (let sy = 24; sy < 900 - 20; sy += 24) {
        for (let sx = 24; sx < 1440 - 20; sx += 24) {
          const { wx, wz } = screenToGroundWorld(sx, sy, cam1440);
          const elev = evaluateBlockElevation(wx, wz, 0);
          presentLevels.add(elev.levelCount);
          const q =
            `${sy < cam1440.cy ? 'T' : 'B'}${sx < cam1440.cx ? 'L' : 'R'}` as keyof typeof zones;
          zones[q] = Math.max(zones[q], elev.levelCount);
        }
      }
      for (const lvl of [0, 1, 2, 3, 4, 5, 6]) {
        assert.ok(
          presentLevels.has(lvl),
          `Expected level ${lvl} present at t=0`,
        );
      }
      assert.ok(
        zones.TL >= 5 && zones.TR >= 5 && zones.BL >= 5 && zones.BR >= 5,
        `Expected all 4 quadrants to reach >= 5 at t=0, got ${JSON.stringify(zones)}`,
      );

      // Central basin remains gentle flat word flow (levelCount === 0) without a blank rectangular cutout
      assert.equal(evaluateBlockElevation(0, -29, 0).levelCount, 0);
      assert.equal(evaluateBlockElevation(0, 53, 0).levelCount, 0);
      assert.equal(evaluateBlockElevation(-170, 20, 0).levelCount, 0);
      // '*' separators stay flat everywhere
      assert.equal(evaluateBlockElevation(-360, -140, 0, null, true).levelCount, 0);

      // 40% wave slowdown
      const pt = { wx: -360, wz: -150 };
      const deltaSlow = Math.abs(
        evaluateBaseTerrainField(pt.wx, pt.wz, 0.5) -
          evaluateBaseTerrainField(pt.wx, pt.wz, 0),
      );
      const deltaUnscaled = Math.abs(
        evaluateBaseTerrainField(pt.wx, pt.wz, 0.5 / RELIEF_WAVE_TIME_SCALE) -
          evaluateBaseTerrainField(pt.wx, pt.wz, 0),
      );
      assert.ok(deltaSlow > 0.002 && deltaSlow < deltaUnscaled);

      // Footprint collision culls blocks overlapping FieldNotes and ENTER ↵ slots
      assert.equal(collidesWithMonumentFootprint(-50, 50, -40, -10), true);
      assert.equal(collidesWithMonumentFootprint(-40, 40, 35, 65), true);
      assert.equal(collidesWithMonumentFootprint(-320, -240, -40, -10), false);

      const measure = createTokenWidthMeasurer(null);
      const grid1440 = buildReliefWordGrid(cam1440, measure);
      assert.equal(
        grid1440.some((b) =>
          collidesWithMonumentFootprint(b.wx0, b.wx1, b.wz0, b.wz1),
        ),
        false,
        'No word block may collide with monument slots',
      );
      // Surrounding flat words still ring the monument inside the central basin
      const ringingFlat = grid1440.filter(
        (b) =>
          !b.isSeparator &&
          Math.abs(b.wxCenter) <= 260 &&
          Math.abs(b.wzCenter) <= 100 &&
          evaluateBlockElevation(b.wxCenter, b.wzCenter, 0, null, b.isSeparator)
            .levelCount === 0,
      );
      assert.ok(
        ringingFlat.length >= 5,
        `Expected flat words ringing the central monument basin, got ${ringingFlat.length}`,
      );
    });

    it('covers all 4 screen corners with staggered full-bleed word blocks across 1440x900, 1024x768, 1920x1080 & 375x667', () => {
      const measure = createTokenWidthMeasurer(null);
      for (const [vw, vh] of [
        [1440, 900],
        [1024, 768],
        [1920, 1080],
        [375, 667],
      ] as const) {
        const cam = createReliefCamera(vw, vh);
        const grid = buildReliefWordGrid(cam, measure);
        assert.ok(grid.length > 400, `Expected dense grid for ${vw}x${vh}`);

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
            const minX = Math.min(p0.x, p1.x) - 35;
            const maxX = Math.max(p0.x, p1.x) + 35;
            const minY = Math.min(p0.y, p1.y) - 28;
            const maxY = Math.max(p0.y, p1.y) + 28;
            return (
              corner.sx >= minX &&
              corner.sx <= maxX &&
              corner.sy >= minY &&
              corner.sy <= maxY
            );
          });
          assert.equal(
            hit,
            true,
            `Corner ${corner.name} must be filled at ${vw}x${vh}`,
          );
        }
      }
    });
  });

  describe('Suite 2 — Roll-First Ground Inverse Projection, Outer Probe Lift & Central Monument Protection', () => {
    it('inverts ground points within 1e-6, lifts outer valleys >= 4 levels, and shields central FieldNotes + ENTER zone', () => {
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
        assert.ok(
          Math.abs(back.wx - wx) < 1e-6,
          `wx mismatch: ${back.wx} vs ${wx}`,
        );
        assert.ok(
          Math.abs(back.wz - wz) < 1e-6,
          `wz mismatch: ${back.wz} vs ${wz}`,
        );
      }

      // Outer natural flat valley lifts >= 4 contour layers under probe, then decays to 0
      const flatOuter = { wx: -560, wz: -120 };
      assert.equal(
        evaluateBlockElevation(flatOuter.wx, flatOuter.wz, 0).levelCount,
        0,
      );

      let probe = {
        ...createInitialPointerProbe(),
        active: true,
        wx: flatOuter.wx,
        wz: flatOuter.wz,
        targetWx: flatOuter.wx,
        targetWz: flatOuter.wz,
      };
      for (let i = 0; i < 40; i += 1) {
        probe = stepPointerProbe(probe, 1 / 60);
      }
      assert.ok(probe.strength > 0.95);
      const lifted = evaluateBlockElevation(
        flatOuter.wx,
        flatOuter.wz,
        0,
        probe,
      );
      assert.ok(
        lifted.levelCount >= 4,
        `Expected outer probe lift >= 4, got ${lifted.levelCount}`,
      );

      probe = { ...probe, active: false };
      for (let i = 0; i < 90; i += 1) {
        probe = stepPointerProbe(probe, 1 / 60);
      }
      assert.ok(probe.strength < 0.01);
      assert.equal(
        evaluateBlockElevation(flatOuter.wx, flatOuter.wz, 0, probe).levelCount,
        0,
      );

      // Central protection zone yields pointer probe and masks residual wave spillover
      assert.equal(shouldYieldPointerToMonument(0, -29), true);
      assert.equal(shouldYieldPointerToMonument(0, 53), true);
      assert.equal(shouldYieldPointerToMonument(-560, -120), false);
      assert.equal(computeMonumentProtectionMask(0, 12), 0);
      assert.equal(computeMonumentProtectionMask(-560, -120), 1);

      const edgeProbe = {
        active: true,
        wx: -270,
        wz: -29,
        targetWx: -270,
        targetWz: -29,
        strength: 1,
      };
      assert.equal(
        evaluateBlockElevation(-120, -29, 0, edgeProbe).levelCount,
        0,
      );

      const coverSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/KineticReliefCover.tsx'),
        'utf8',
      );
      assert.match(
        coverSrc,
        /closest\('\[data-testid="kinetic-cover-enter-btn"\]'\)/,
      );
      assert.match(coverSrc, /shouldYieldPointerToMonument\(wx,\s*wz\)/);
      assert.equal(coverSrc.includes('kinetic-cover-dock'), false);
      assert.equal(coverSrc.includes('shouldYieldPointerToDock'), false);
    });
  });

  describe('Suite 3 — Local @fontsource/inter (800) + @fontsource/geist (600/700) & Font Ready Gate', () => {
    it('bundles local Inter 800 & Geist 600/700 and awaits them explicitly in waitForReliefFontsReady', async () => {
      const pkg = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'),
      ) as { dependencies: Record<string, string> };
      assert.ok(pkg.dependencies['@fontsource/inter']);
      assert.ok(pkg.dependencies['@fontsource/geist']);

      const mainSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/main.tsx'),
        'utf8',
      );
      assert.match(mainSrc, /@fontsource\/geist\/600\.css/);
      assert.match(mainSrc, /@fontsource\/geist\/700\.css/);
      assert.match(mainSrc, /@fontsource\/inter\/800\.css/);

      const loadedFonts: string[] = [];
      await waitForReliefFontsReady(
        {
          fonts: {
            ready: Promise.resolve(),
            load: async (fontSpec: string) => {
              loadedFonts.push(fontSpec);
              return [];
            },
          },
        },
        500,
      );
      assert.deepEqual(loadedFonts, [
        '600 16px "Geist"',
        '700 18px "Geist"',
        '800 76px "Inter"',
      ]);

      // Timeout fallback must resolve cleanly without throwing
      await waitForReliefFontsReady(
        {
          fonts: {
            ready: new Promise(() => {}),
            load: () => new Promise(() => {}),
          },
        },
        15,
      );
    });
  });

  describe('Suite 4 — Sculpted Inter 800 FieldNotes Wordmark, Mechanical ENTER ↵ Keycap & Unified Pass 3 Painter Order', () => {
    it('renders FieldNotes paper-sculpted column (1.18x comp, H=10, #FFFFFF bevel, #141922 solid face, zero outline), mechanical ENTER ↵ keycap (H=30 -> hover -> press), and strict Pass 3 sorting', () => {
      assert.equal(RELIEF_WORDMARK_Z_COMPENSATION, 1.18);
      assert.equal(RELIEF_WORDMARK_HEIGHT, 10.0);
      assert.equal(RELIEF_WORDMARK_CZ, -29);
      assert.equal(RELIEF_KEYCAP_CZ, 53);
      assert.equal(RELIEF_KEYCAP_BASE_HEIGHT, 2.2);
      assert.equal(RELIEF_KEYCAP_REST_HEIGHT, 30.0);

      const cam = createReliefCamera(1440, 900);
      const measure = createTokenWidthMeasurer(null);
      const grid = buildReliefWordGrid(cam, measure);

      const restFrame = createRecordingCanvasContext();
      const restStats = renderKineticReliefFrame(restFrame.ctx, {
        camera: cam,
        dpr: 2,
        grid,
        timeSec: 0,
        probe: createInitialPointerProbe(),
        keycap: { hoverMix: 0, pressMix: 0 },
      });

      assert.deepEqual(restStats.passOrder, [
        'pass1:flat',
        'pass2:shadows',
        'pass3:columns',
      ]);
      assert.equal(restStats.keycapHeight, 30.0);
      assert.equal(restFrame.ops[0]?.op, 'fillRect');
      assert.equal(restFrame.ops[0]?.fillStyle, KINETIC_RELIEF_TOKENS.paperBg);

      // Wordmark & keycap are integrated inside Pass 3 in strict back-to-front row order
      const wordmarkPassIdx = restStats.pass3Ids.indexOf('monument-wordmark');
      const enterPassIdx = restStats.pass3Ids.indexOf('monument-enter');
      assert.ok(wordmarkPassIdx >= 0 && enterPassIdx > wordmarkPassIdx);

      for (let i = 1; i < restStats.sortedColumns.length; i += 1) {
        const prev = restStats.sortedColumns[i - 1]!;
        const curr = restStats.sortedColumns[i]!;
        assert.ok(prev.row <= curr.row);
        if (prev.row === curr.row) {
          assert.ok(
            Math.abs(prev.screenCenterX - cam.cx) >=
              Math.abs(curr.screenCenterX - cam.cx) - 1e-6,
          );
        }
      }

      // FieldNotes 3D wordmark draw invariants: Inter 800, 10 shadow + AO + 27*4 extrusion + 2*3 bevel + 1 solid #141922 top = 126 fillText, 0 strokeText
      const titleFills = restFrame.ops.filter(
        (o) => o.op === 'fillText' && o.text === RELIEF_TITLE_TEXT,
      );
      const titleStrokes = restFrame.ops.filter(
        (o) => o.op === 'strokeText' && o.text === RELIEF_TITLE_TEXT,
      );
      assert.equal(titleFills.length, 126);
      assert.equal(titleStrokes.length, 0);
      assert.ok(titleFills.every((o) => o.font === RELIEF_TITLE_FONT_SPEC));
      assert.equal(
        titleFills[titleFills.length - 1]?.fillStyle,
        KINETIC_RELIEF_TOKENS.wordmarkTopInk,
      );
      assert.ok(titleFills.some((o) => o.fillStyle === '#FFFFFF'));
      assert.ok(titleFills.some((o) => o.fillStyle === '#B8BDC4'));
      assert.ok(titleFills.some((o) => o.fillStyle === '#F5F7FA'));

      // Mechanical ENTER ↵ keycap invariants: top chamfer gradient, concave dish gradient, #F3F5F8 ENTER + rounded-elbow quadraticCurveTo arrow
      const enterTextFills = restFrame.ops.filter(
        (o) => o.op === 'fillText' && o.text === 'ENTER',
      );
      const enterTextStrokes = restFrame.ops.filter(
        (o) => o.op === 'strokeText' && o.text === 'ENTER',
      );
      assert.equal(enterTextFills.length, 1);
      assert.equal(enterTextStrokes.length, 1);
      assert.equal(enterTextFills[0]?.font, RELIEF_KEYCAP_FONT_SPEC);
      assert.equal(
        enterTextFills[0]?.fillStyle,
        KINETIC_RELIEF_TOKENS.keycapLegendInk,
      );

      assert.ok(
        restFrame.ops.some(
          (o) =>
            o.op === 'stroke' &&
            o.hasQuadCurve === true &&
            o.lineWidth === 2.2 &&
            o.lineCap === 'round' &&
            o.lineJoin === 'round' &&
            o.strokeStyle === KINETIC_RELIEF_TOKENS.keycapLegendInk,
        ),
        'Expected rounded-elbow ↵ arrow path',
      );

      assert.ok(
        restFrame.ops.some(
          (o) =>
            o.op === 'fill' &&
            o.fillStyle.includes('#3E3F43') &&
            o.fillStyle.includes('#161719'),
        ),
      );
      assert.ok(
        restFrame.ops.some(
          (o) =>
            o.op === 'fill' &&
            o.fillStyle.includes('#111214') &&
            o.fillStyle.includes('#222326'),
        ),
      );

      // Hover & Press reduce keycap height monotonically without bounce
      const hoverFrame = createRecordingCanvasContext();
      const hoverStats = renderKineticReliefFrame(hoverFrame.ctx, {
        camera: cam,
        dpr: 2,
        grid,
        timeSec: 0,
        probe: null,
        keycap: { hoverMix: 1, pressMix: 0 },
      });
      assert.ok(Math.abs(hoverStats.keycapHeight - 28.2) < 1e-6);
      assert.ok(
        hoverFrame.ops.some(
          (o) => o.op === 'fill' && o.fillStyle.includes('#4B4C51'),
        ),
      );

      const pressFrame = createRecordingCanvasContext();
      const pressStats = renderKineticReliefFrame(pressFrame.ctx, {
        camera: cam,
        dpr: 2,
        grid,
        timeSec: 0,
        probe: null,
        keycap: { hoverMix: 1, pressMix: 1 },
      });
      assert.ok(pressStats.keycapHeight < hoverStats.keycapHeight);
      assert.ok(pressStats.keycapHeight <= 12.5);

      // Side-face inward visibility invariant
      assert.equal(resolveVisibleSideFace(20, 110), 'left');
      assert.equal(resolveVisibleSideFace(-110, -20), 'right');
      assert.equal(resolveVisibleSideFace(-30, 30), 'none');
      assert.equal(sortElevatedBlocksForPainter([], cam.cx).length, 0);
      assert.ok(
        restFrame.ops.some(
          (o) => o.op === 'fillText' && o.font === RELIEF_FONT_SPEC,
        ),
      );
    });
  });

  describe('Suite 5 — Six-Ink Calibrated Palette & Architectural Cream Contrast', () => {
    it('defines exact 6 contour layers (cobalt -> royal -> ice -> cream -> apricot -> vermilion) with cardstock border', () => {
      assert.equal(SIX_INK_CONTOUR_LAYERS.length, 6);
      assert.deepEqual(
        SIX_INK_CONTOUR_LAYERS.map((l) => [
          l.top,
          l.front,
          l.side,
          l.text,
          l.border,
        ]),
        [
          ['#0E6FA8', '#0A598A', '#07446B', '#FFFFFF', 'rgba(14,52,82,0.20)'],
          ['#288CC4', '#1E73A6', '#155C88', '#FFFFFF', 'rgba(20,66,102,0.16)'],
          ['#7CC2DF', '#60A9CC', '#4990B6', '#141618', 'rgba(20,66,102,0.16)'],
          ['#F3EDE2', '#DDD3C2', '#C7BCA8', '#141618', 'rgba(20,22,24,0.17)'],
          ['#EFC28A', '#D6A66E', '#BE8E58', '#141618', 'rgba(120,62,32,0.18)'],
          ['#DF7B38', '#C26326', '#A4501C', '#141618', 'rgba(118,48,20,0.20)'],
        ],
      );
    });
  });

  describe('Suite 6 — FieldNotes Research Word Corpus & Staggered Swiss Rhythm', () => {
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
        assert.ok(
          tokens.includes(expectedWord),
          `Corpus missing token: ${expectedWord}`,
        );
      }
      assert.equal(
        FIELDNOTES_RELIEF_CORPUS,
        FIELDNOTES_RELIEF_CORPUS.toUpperCase(),
      );

      const cam = createReliefCamera(1440, 900);
      const grid = buildReliefWordGrid(cam, createTokenWidthMeasurer(null));
      const row0 = grid.filter((b) => b.row === 0);
      const row1 = grid.filter((b) => b.row === 1);
      assert.ok(row0.length > 5 && row1.length > 5);
      assert.notEqual(row0[0]?.token, row1[0]?.token);
      assert.notEqual(row0[0]?.wx0, row1[0]?.wx0);
    });
  });

  describe('Suite 7 — Accessible Transparent Keycap Hit Button, Silent Reduced Motion & Session/TopNav Flow', () => {
    it('aligns transparent button bounds to projected keycap silhouette, clears dock/DOM text, respects reducedMotion, and preserves #5/#6 flow', () => {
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

      const camDesktop = createReliefCamera(1440, 900);
      const boundsDesktop = computeEnterKeycapScreenBounds(camDesktop);
      assert.ok(boundsDesktop.width > 160 && boundsDesktop.height > 65);
      assert.ok(boundsDesktop.left > 600 && boundsDesktop.top > 440);

      const camMobile = createReliefCamera(375, 667);
      const boundsMobile = computeEnterKeycapScreenBounds(camMobile);
      assert.ok(boundsMobile.width > 120 && boundsMobile.height > 50);

      // Running ZH SSR: transparent keycap button with zero visible DOM text and zero dock/card/pause elements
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
      assert.match(
        runningZhHtml,
        /<button[^>]*data-testid="kinetic-cover-enter-btn"[^>]*data-keycap-state="rest"[^>]*aria-label="进入工作台"[^>]*title="进入工作台"[^>]*focus-visible:outline-\[var\(--accent\)\][^>]*><\/button>/,
      );

      assert.equal(runningZhHtml.includes('kinetic-cover-dock'), false);
      assert.equal(runningZhHtml.includes('kinetic-cover-card'), false);
      assert.equal(runningZhHtml.includes('kinetic-cover-pause-btn'), false);
      assert.equal(runningZhHtml.includes('<footer'), false);
      assert.equal(runningZhHtml.includes('<h1'), false);

      const reducedEnHtml = renderEn(
        React.createElement(KineticReliefCover, {
          onEnterWorkbench: noop,
          initialReducedMotion: true,
        }),
      );
      assert.match(reducedEnHtml, /data-motion-state="paused"/);
      assert.match(reducedEnHtml, /data-reduced-motion="true"/);
      assert.match(reducedEnHtml, /aria-label="Enter Workbench"/);

      // Reduced motion halts rAF & pointer probes and triggers immediate synchronous entry
      const coverSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/components/KineticReliefCover.tsx'),
        'utf8',
      );
      assert.match(
        coverSrc,
        /if\s*\(typeof window === 'undefined' \|\| reducedMotion\)\s*\{\s*return;\s*\}/,
      );
      assert.match(coverSrc, /if\s*\(reducedMotionRef\.current\)\s*\{\s*return;\s*\}/);

      // sessionStorage & query overrides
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
      assert.equal(
        resolveInitialCoverVisibility({ storage: memoryStorage }),
        true,
      );
      markWorkbenchEnteredInSession(memoryStorage);
      assert.equal(store.get(KINETIC_COVER_SESSION_KEY), '1');
      assert.equal(
        resolveInitialCoverVisibility({ storage: memoryStorage }),
        false,
      );
      assert.equal(
        resolveInitialCoverVisibility({
          storage: memoryStorage,
          search: '?cover=1',
        }),
        true,
      );
      resetCoverInSession(memoryStorage);
      assert.equal(
        resolveInitialCoverVisibility({
          storage: memoryStorage,
          search: '?cover=0',
        }),
        false,
      );

      // TopNav return-to-cover & settings button zero regression
      const zhNav = renderZh(
        React.createElement(TopNav, {
          stage: 'sources',
          onSelectStage: noop,
          onOpenAddSource: noop,
          onReturnToCover: noop,
        }),
      );
      assert.match(zhNav, /data-testid="topnav-brand-cover-btn"/);
      assert.match(zhNav, /title="返回 FieldNotes 封面"/);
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

      // Full <App /> SSR mounts dock-free cover over ProjectHub alongside #5/#6/#9 invariants
      const appHtml = renderToStaticMarkup(React.createElement(App));
      assert.match(appHtml, /data-testid="kinetic-cover-root"/);
      assert.match(appHtml, /data-testid="kinetic-cover-enter-btn"/);
      assert.equal(appHtml.includes('kinetic-cover-dock'), false);
      assert.match(appHtml, /data-testid="project-hub-view"/);
      assert.match(appHtml, /data-testid="hub-brand-cover-btn"/);
      assert.match(appHtml, /data-testid="hub-settings-btn"/);
      assert.match(appHtml, /研究工作区/);

      const frameA = createRecordingCanvasContext();
      const frameB = createRecordingCanvasContext();
      const grid = buildReliefWordGrid(
        camDesktop,
        createTokenWidthMeasurer(null),
      );
      renderKineticReliefFrame(frameA.ctx, {
        camera: camDesktop,
        dpr: 2,
        grid,
        timeSec: 0,
        probe: null,
      });
      renderKineticReliefFrame(frameB.ctx, {
        camera: camDesktop,
        dpr: 2,
        grid,
        timeSec: 0,
        probe: null,
      });
      assert.deepEqual(frameA.ops, frameB.ops);
    });
  });

  describe('Suite 8 — Design Redlines (Zero Purple, Zero Blur, Zero External Font CDN) & R1 Elimination', () => {
    it('enforces zero OKLCH purple across all tokens & cover draw colors, zero backdrop-filter, zero external fonts, and zero R1 remnants', () => {
      assert.equal(KINETIC_RELIEF_TOKENS.wordmarkTopInk, '#14161A');
      assert.equal(KINETIC_RELIEF_TOKENS.keycapLegendInk, '#F3F5F8');

      const allTokens = getAllDesignSystemHexTokens();
      assert.ok(
        allTokens.some(
          (t) =>
            t.name === 'KINETIC_RELIEF_TOKENS.wordmarkTopInk' &&
            t.hex === '#14161A',
        ),
      );
      assert.ok(
        allTokens.some(
          (t) =>
            t.name === 'KINETIC_RELIEF_TOKENS.keycapLegendInk' &&
            t.hex === '#F3F5F8',
        ),
      );
      assert.equal(
        allTokens.some((t) => t.name === 'KINETIC_RELIEF_TOKENS.dockBg'),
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
          /fonts\.googleapis\.com|fonts\.gstatic\.com|https?:\/\/cdn/i.test(
            content,
          ),
          false,
          `External font/CDN reference found in ${rel}`,
        );
      }

      // Check rendered frame hex colors (including interpolated PBT skirt colors) are all non-purple
      const cam = createReliefCamera(1440, 900);
      const grid = buildReliefWordGrid(cam, createTokenWidthMeasurer(null));
      const { ctx, ops } = createRecordingCanvasContext();
      renderKineticReliefFrame(ctx, {
        camera: cam,
        dpr: 2,
        grid,
        timeSec: 0,
        probe: null,
        keycap: { hoverMix: 1, pressMix: 0.5 },
      });
      for (const op of ops) {
        const hexes = `${op.fillStyle} ${op.strokeStyle}`.match(/#[0-9a-fA-F]{6}\b/g) ?? [];
        for (const hex of hexes) {
          assert.equal(
            isForbiddenPurpleOklch(hex),
            false,
            `Rendered hex ${hex} must not be OKLCH purple`,
          );
        }
      }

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
    });
  });
});
