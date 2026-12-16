import {
  RELIEF_KEYCAP_BASE_HEIGHT,
  RELIEF_KEYCAP_CZ,
  RELIEF_KEYCAP_REST_HEIGHT,
  RELIEF_ROW_STEP_Z,
  RELIEF_WORDMARK_CZ,
  RELIEF_WORDMARK_HEIGHT,
  RELIEF_WORDMARK_Z_COMPENSATION,
  RELIEF_WORLD_FONT_SIZE,
  clamp,
  computeQuadTextAffineTransform,
  evaluateBlockElevation,
  projectReliefPoint,
  resolveVisibleSideFace,
  sortElevatedBlocksForPainter,
  type BlockElevation,
  type PainterSortableBlock,
  type PointerProbeState,
  type ProjectedPoint,
  type ReliefCamera,
  type ReliefGridBlock,
} from '../domain/kineticReliefState';
import {
  KINETIC_RELIEF_TOKENS,
  KINETIC_RELIEF_TOKENS_DARK,
  SIX_INK_CONTOUR_LAYERS,
  SIX_INK_CONTOUR_LAYERS_DARK,
} from '../lib/designTokens';

export const RELIEF_FONT_SPEC = `700 ${RELIEF_WORLD_FONT_SIZE}px "Geist", -apple-system, BlinkMacSystemFont, sans-serif`;
export const RELIEF_TITLE_FONT_SPEC = '800 76px "Inter", sans-serif';
export const RELIEF_TITLE_LETTER_SPACING = '-0.8px';
export const RELIEF_TITLE_TEXT = 'FieldNotes';
export const RELIEF_KEYCAP_FONT_SPEC = '700 15.5px "Geist", sans-serif';
export const RELIEF_KEYCAP_LETTER_SPACING = '1.0px';

export type ReliefCanvas2DLike = Omit<
  Pick<
    CanvasRenderingContext2D,
    | 'fillStyle'
    | 'strokeStyle'
    | 'lineWidth'
    | 'lineJoin'
    | 'lineCap'
    | 'font'
    | 'textAlign'
    | 'textBaseline'
    | 'globalAlpha'
    | 'setTransform'
    | 'fillRect'
    | 'beginPath'
    | 'moveTo'
    | 'lineTo'
    | 'quadraticCurveTo'
    | 'closePath'
    | 'fill'
    | 'stroke'
    | 'fillText'
    | 'strokeText'
    | 'measureText'
    | 'createLinearGradient'
  >,
  'setTransform'
> & {
  letterSpacing?: string;
  setTransform(
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ): void;
};

export interface ReliefFontDocumentLike {
  fonts?: {
    ready?: Promise<unknown>;
    load?: (font: string, text?: string) => Promise<unknown>;
  } | null;
}

export interface ReliefKeycapPose {
  hoverMix: number;
  pressMix: number;
}

export interface ReliefRenderParams {
  camera: ReliefCamera;
  dpr: number;
  grid: ReadonlyArray<ReliefGridBlock>;
  timeSec: number;
  probe?: PointerProbeState | null;
  keycap?: ReliefKeycapPose;
  theme?: 'light' | 'dark';
}

export interface ReliefRenderStats {
  passOrder: ['pass1:flat', 'pass2:shadows', 'pass3:columns'];
  flatCount: number;
  elevatedCount: number;
  pass3Ids: string[];
  keycapHeight: number;
  sortedColumns: Array<{
    id: string;
    row: number;
    col: number;
    levelCount: number;
    screenCenterX: number;
    sideMode: 'left' | 'right' | 'none';
  }>;
  levelCounts: Record<0 | 1 | 2 | 3 | 4 | 5 | 6, number>;
}

interface PreparedElevatedBlock extends PainterSortableBlock {
  kind: 'column';
  id: string;
  block: ReliefGridBlock;
  elevation: BlockElevation;
}

interface PreparedMonumentItem extends PainterSortableBlock {
  kind: 'monument-wordmark' | 'monument-enter';
  id: 'monument-wordmark' | 'monument-enter';
}

type PreparedPass3Item = PreparedElevatedBlock | PreparedMonumentItem;

interface RoundedRectVertex {
  wx: number;
  wz: number;
  nx: number;
  nz: number;
}

export async function waitForReliefFontsReady(
  doc?: ReliefFontDocumentLike | null,
  timeoutMs = 2000,
): Promise<void> {
  const targetDoc =
    doc !== undefined
      ? doc
      : typeof document !== 'undefined'
        ? document
        : undefined;
  const fontSet = targetDoc?.fonts;
  if (!fontSet) return;

  const tasks: Array<Promise<unknown>> = [];
  if (fontSet.ready) {
    tasks.push(fontSet.ready.catch(() => undefined));
  }
  if (typeof fontSet.load === 'function') {
    tasks.push(
      Promise.all([
        fontSet.load('600 16px "Geist"').catch(() => undefined),
        fontSet.load('700 18px "Geist"').catch(() => undefined),
        fontSet.load('800 76px "Inter"').catch(() => undefined),
      ]),
    );
  }
  if (tasks.length === 0) return;

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(tasks).then(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function createTokenWidthMeasurer(
  ctx?: Pick<CanvasRenderingContext2D, 'font' | 'measureText'> | null,
  fontSize = RELIEF_WORLD_FONT_SIZE,
): (token: string) => number {
  const cache = new Map<string, number>();
  const fontSpec = `700 ${fontSize}px "Geist", -apple-system, BlinkMacSystemFont, sans-serif`;

  return (token: string): number => {
    const cached = cache.get(token);
    if (cached !== undefined) {
      return cached;
    }

    let measured: number;
    if (ctx && typeof ctx.measureText === 'function') {
      ctx.font = fontSpec;
      const metrics = ctx.measureText(token);
      measured = Number.isFinite(metrics.width)
        ? metrics.width
        : token.length * fontSize * 0.62;
    } else {
      measured =
        token === '*'
          ? fontSize * 0.55
          : Math.max(12, token.length * fontSize * 0.62);
    }

    cache.set(token, measured);
    return measured;
  };
}

function isQuadPotentiallyVisible(
  pts: ReadonlyArray<ProjectedPoint>,
  vw: number,
  vh: number,
  marginX = 140,
  marginY = 100,
): boolean {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of pts) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }
  return !(
    maxX < -marginX ||
    minX > vw + marginX ||
    maxY < -marginY ||
    minY > vh + marginY
  );
}

function fillQuad(
  ctx: ReliefCanvas2DLike,
  p0: ProjectedPoint,
  p1: ProjectedPoint,
  p2: ProjectedPoint,
  p3: ProjectedPoint,
  fillStyle: string,
): void {
  ctx.beginPath();
  ctx.moveTo(p0.x, p0.y);
  ctx.lineTo(p1.x, p1.y);
  ctx.lineTo(p2.x, p2.y);
  ctx.lineTo(p3.x, p3.y);
  ctx.closePath();
  ctx.fillStyle = fillStyle;
  ctx.fill();
}

function applyWorldPlaneTransform(
  ctx: ReliefCanvas2DLike,
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  wy: number,
  bw: number,
  bh: number,
  camera: ReliefCamera,
  safeDpr: number,
): void {
  const pTL = projectReliefPoint(x0, wy, z0, camera);
  const pTR = projectReliefPoint(x1, wy, z0, camera);
  const pBL = projectReliefPoint(x0, wy, z1, camera);
  ctx.setTransform(
    (safeDpr * (pTR.x - pTL.x)) / bw,
    (safeDpr * (pTR.y - pTL.y)) / bw,
    (safeDpr * (pBL.x - pTL.x)) / bh,
    (safeDpr * (pBL.y - pTL.y)) / bh,
    safeDpr * pTL.x,
    safeDpr * pTL.y,
  );
}

function toHexByte(n: number): string {
  return clamp(Math.round(n), 0, 255)
    .toString(16)
    .padStart(2, '0')
    .toUpperCase();
}

function lerpRgb(
  c0: readonly [number, number, number],
  c1: readonly [number, number, number],
  t: number,
): string {
  const k = clamp(t, 0, 1);
  return `#${toHexByte(c0[0] + (c1[0] - c0[0]) * k)}${toHexByte(
    c0[1] + (c1[1] - c0[1]) * k,
  )}${toHexByte(c0[2] + (c1[2] - c0[2]) * k)}`;
}

function hexToRgbTuple(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  const num = parseInt(clean, 16);
  return [(num >> 16) & 0xff, (num >> 8) & 0xff, num & 0xff];
}

function lerpHex(h0: string, h1: string, t: number): string {
  if (t <= 0) return h0;
  if (t >= 1) return h1;
  return lerpRgb(hexToRgbTuple(h0), hexToRgbTuple(h1), t);
}

function norm3(
  x: number,
  y: number,
  z: number,
): readonly [number, number, number] {
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

function sampleRoundedRectWorld(
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  radius: number,
  segmentsPerCorner = 7,
): RoundedRectVertex[] {
  const maxR = Math.min((x1 - x0) * 0.5, (z1 - z0) * 0.5);
  const r = clamp(radius, 0, Math.max(0, maxR));
  const corners: ReadonlyArray<{
    cx: number;
    cz: number;
    startAngle: number;
    endAngle: number;
  }> = [
    { cx: x1 - r, cz: z0 + r, startAngle: -Math.PI * 0.5, endAngle: 0 },
    { cx: x1 - r, cz: z1 - r, startAngle: 0, endAngle: Math.PI * 0.5 },
    { cx: x0 + r, cz: z1 - r, startAngle: Math.PI * 0.5, endAngle: Math.PI },
    { cx: x0 + r, cz: z0 + r, startAngle: Math.PI, endAngle: Math.PI * 1.5 },
  ];

  const ring: RoundedRectVertex[] = [];
  for (const c of corners) {
    for (let s = 0; s <= segmentsPerCorner; s += 1) {
      const theta =
        c.startAngle + ((c.endAngle - c.startAngle) * s) / segmentsPerCorner;
      const cosA = Math.cos(theta);
      const sinA = Math.sin(theta);
      ring.push({
        wx: c.cx + r * cosA,
        wz: c.cz + r * sinA,
        nx: cosA,
        nz: sinA,
      });
    }
  }
  return ring;
}

function traceProjectedRing(
  ctx: ReliefCanvas2DLike,
  ring: ReadonlyArray<RoundedRectVertex>,
  wy: number,
  camera: ReliefCamera,
): ProjectedPoint[] {
  const pts = ring.map((v) => projectReliefPoint(v.wx, wy, v.wz, camera));
  ctx.beginPath();
  for (let i = 0; i < pts.length; i += 1) {
    const pt = pts[i]!;
    if (i === 0) {
      ctx.moveTo(pt.x, pt.y);
    } else {
      ctx.lineTo(pt.x, pt.y);
    }
  }
  ctx.closePath();
  return pts;
}

function drawSculptedWordmark(
  ctx: ReliefCanvas2DLike,
  camera: ReliefCamera,
  safeDpr: number,
  isDark = false,
): void {
  const bw = 468;
  const bh = 84;
  const zSpan = bh * RELIEF_WORDMARK_Z_COMPENSATION;
  const cz = RELIEF_WORDMARK_CZ;
  const x0 = -bw * 0.5;
  const x1 = bw * 0.5;
  const z0 = cz - zSpan * 0.5;
  const z1 = cz + zSpan * 0.5;
  const cy = bh * 0.55;

  ctx.globalAlpha = 1;
  ctx.font = RELIEF_TITLE_FONT_SPEC;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.letterSpacing = RELIEF_TITLE_LETTER_SPACING;

  const fillGlyph = (
    dx: number,
    dz: number,
    wy: number,
    fillStyle: string,
  ) => {
    applyWorldPlaneTransform(
      ctx,
      x0 + dx,
      x1 + dx,
      z0 + dz,
      z1 + dz,
      wy,
      bw,
      bh,
      camera,
      safeDpr,
    );
    ctx.fillStyle = fillStyle;
    ctx.fillText(RELIEF_TITLE_TEXT, bw * 0.5, cy);
  };

  // 1. Soft directional ground shadow (10 passes) + contact AO
  for (let s = 1; s <= 10; s += 1) {
    const f = s / 10;
    fillGlyph(
      3.8 * f,
      5.2 * f,
      0,
      isDark ? 'rgba(0, 0, 0, 0.055)' : 'rgba(15, 23, 42, 0.020)',
    );
  }
  fillGlyph(
    0.7,
    1.3,
    0,
    isDark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(15, 23, 42, 0.12)',
  );

  // 2. Low-slung, flared 3-directional sculpted extrusion (27 steps)
  for (let k = 1; k <= 27; k += 1) {
    const y = Number((k * 0.35).toFixed(2));
    const t = y / RELIEF_WORDMARK_HEIGHT;
    const flare = (1 - t) * 0.5;
    if (isDark) {
      fillGlyph(
        1.15 + flare,
        0.55 + flare * 0.5,
        y,
        lerpRgb([22, 27, 37], [44, 53, 71], t),
      );
      fillGlyph(
        0,
        0.65 + flare * 0.6,
        y,
        lerpRgb([30, 36, 49], [58, 69, 91], t),
      );
      fillGlyph(
        -1.15 - flare,
        -0.35,
        y,
        lerpRgb([48, 58, 78], [92, 107, 134], t),
      );
      fillGlyph(0, 0, y, lerpRgb([36, 44, 59], [70, 82, 108], t));
    } else {
      fillGlyph(
        1.15 + flare,
        0.55 + flare * 0.5,
        y,
        lerpRgb([140, 152, 173], [166, 178, 197], t),
      );
      fillGlyph(
        0,
        0.65 + flare * 0.6,
        y,
        lerpRgb([178, 190, 209], [203, 213, 228], t),
      );
      fillGlyph(
        -1.15 - flare,
        -0.35,
        y,
        lerpRgb([224, 231, 242], [244, 247, 252], t),
      );
      fillGlyph(0, 0, y, lerpRgb([194, 204, 222], [223, 230, 240], t));
    }
  }

  // 3. Chamfered top rim collar
  for (const y of [9.68, 9.88]) {
    fillGlyph(0.72, 0.52, y, isDark ? '#3F4A61' : '#B4C0D3');
    fillGlyph(-0.82, -0.5, y, isDark ? '#8E99AD' : '#FFFFFF');
    fillGlyph(0, 0, y, isDark ? '#5A657C' : '#F5F7FB');
  }

  // 4. 100% solid top face
  fillGlyph(
    0,
    0,
    RELIEF_WORDMARK_HEIGHT,
    isDark
      ? KINETIC_RELIEF_TOKENS_DARK.wordmarkTopInk
      : KINETIC_RELIEF_TOKENS.wordmarkTopInk,
  );

  ctx.letterSpacing = '0px';
  ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
}

const KEYCAP_L_KEY = norm3(-0.52, 0.62, 0.58);
const KEYCAP_L_FILL = norm3(0.4, 0.5, -0.3);

export function computeKeycapWorldHeight(pose?: ReliefKeycapPose): number {
  const hoverMix = clamp(pose?.hoverMix ?? 0, 0, 1);
  const pressMix = clamp(pose?.pressMix ?? 0, 0, 1);
  return Math.max(
    RELIEF_KEYCAP_BASE_HEIGHT + 5.5,
    RELIEF_KEYCAP_REST_HEIGHT - hoverMix * 1.8 - pressMix * 17.5,
  );
}

function drawMechanicalEnterKeycap(
  ctx: ReliefCanvas2DLike,
  camera: ReliefCamera,
  safeDpr: number,
  pose?: ReliefKeycapPose,
  isDark = false,
): number {
  const hoverMix = clamp(pose?.hoverMix ?? 0, 0, 1);
  const pressMix = clamp(pose?.pressMix ?? 0, 0, 1);

  const hBase = RELIEF_KEYCAP_BASE_HEIGHT;
  const hKey = computeKeycapWorldHeight({ hoverMix, pressMix });
  const shScale = 1 - 0.55 * pressMix - 0.05 * hoverMix;
  const cz = RELIEF_KEYCAP_CZ;

  ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  ctx.globalAlpha = 1;

  // 1. 10-layer ground cast shadow + contact AO
  for (let s = 1; s <= 10; s += 1) {
    const f = s / 10;
    const dx = 7.5 * f * shScale;
    const dz = 10.5 * f * shScale;
    const expand = 5.5 * f * shScale;
    const shadowRing = sampleRoundedRectWorld(
      -86 - expand + dx,
      86 + expand + dx,
      cz - 28 - expand + dz,
      cz + 28 + expand + dz,
      14 + expand * 0.45,
    );
    traceProjectedRing(ctx, shadowRing, 0, camera);
    ctx.fillStyle = isDark
      ? 'rgba(0, 0, 0, 0.065)'
      : 'rgba(15, 23, 42, 0.024)';
    ctx.fill();
  }

  const aoExpand = 1.0;
  const aoDx = 0.9 * shScale;
  const aoDz = 1.6 * shScale;
  const aoRing = sampleRoundedRectWorld(
    -86 - aoExpand + aoDx,
    86 + aoExpand + aoDx,
    cz - 28 - aoExpand + aoDz,
    cz + 28 + aoExpand + aoDz,
    14 + aoExpand * 0.45,
  );
  traceProjectedRing(ctx, aoRing, 0, camera);
  ctx.fillStyle = isDark
    ? 'rgba(0, 0, 0, 0.42)'
    : 'rgba(15, 23, 42, 0.19)';
  ctx.fill();

  // 2. Base collar (y: 0 -> hBase) + 42-step tapered rounded PBT skirt (y: hBase -> hKey)
  interface SkirtQuad {
    p0: ProjectedPoint;
    p1: ProjectedPoint;
    p2: ProjectedPoint;
    p3: ProjectedPoint;
    depth: number;
    fillStyle: string;
  }
  const quads: SkirtQuad[] = [];

  const pushBandQuads = (
    y0: number,
    y1: number,
    ring0: ReadonlyArray<RoundedRectVertex>,
    ring1: ReadonlyArray<RoundedRectVertex>,
    cDark: readonly [number, number, number],
    cLit: readonly [number, number, number],
  ) => {
    const count = ring0.length;
    for (let j = 0; j < count; j += 1) {
      const nextJ = (j + 1) % count;
      const v00 = ring0[j]!;
      const v01 = ring0[nextJ]!;
      const v10 = ring1[j]!;
      const v11 = ring1[nextJ]!;

      const p0 = projectReliefPoint(v00.wx, y0, v00.wz, camera);
      const p1 = projectReliefPoint(v01.wx, y0, v01.wz, camera);
      const p2 = projectReliefPoint(v11.wx, y1, v11.wz, camera);
      const p3 = projectReliefPoint(v10.wx, y1, v10.wz, camera);

      const nx = (v00.nx + v01.nx) * 0.5;
      const nz = (v00.nz + v01.nz) * 0.5;
      const normal = norm3(nx * 0.9, 0.34, nz * 0.9);

      const diffKey = Math.max(
        0,
        normal[0] * KEYCAP_L_KEY[0] +
          normal[1] * KEYCAP_L_KEY[1] +
          normal[2] * KEYCAP_L_KEY[2],
      );
      const diffFill = Math.max(
        0,
        normal[0] * KEYCAP_L_FILL[0] +
          normal[1] * KEYCAP_L_FILL[1] +
          normal[2] * KEYCAP_L_FILL[2],
      );
      const shade = clamp(
        (0.18 + 0.62 * diffKey + 0.2 * diffFill) * (1 + 0.09 * hoverMix),
        0,
        1,
      );

      quads.push({
        p0,
        p1,
        p2,
        p3,
        depth: (p0.depth + p1.depth + p2.depth + p3.depth) * 0.25,
        fillStyle: lerpRgb(cDark, cLit, shade),
      });
    }
  };

  // Base collar (3 steps)
  const collarSteps = 3;
  for (let c = 0; c < collarSteps; c += 1) {
    const f0 = c / collarSteps;
    const f1 = (c + 1) / collarSteps;
    const hw0 = 86.0 - 2.5 * f0;
    const hw1 = 86.0 - 2.5 * f1;
    const ring0 = sampleRoundedRectWorld(
      -hw0,
      hw0,
      cz - 28.0 + 1.5 * f0,
      cz + 28.0 - 1.5 * f0,
      14.5 - 1.0 * f0,
    );
    const ring1 = sampleRoundedRectWorld(
      -hw1,
      hw1,
      cz - 28.0 + 1.5 * f1,
      cz + 28.0 - 1.5 * f1,
      14.5 - 1.0 * f1,
    );
    pushBandQuads(
      hBase * f0,
      hBase * f1,
      ring0,
      ring1,
      isDark ? [11, 14, 20] : [15, 19, 27],
      isDark ? [38, 46, 62] : [44, 52, 68],
    );
  }

  // Tapered rounded PBT skirt (42 steps)
  const skirtSteps = 42;
  const skirtSpan = hKey - hBase;
  for (let k = 0; k < skirtSteps; k += 1) {
    const t0 = k / skirtSteps;
    const t1 = (k + 1) / skirtSteps;
    const s0 = Math.pow(t0, 0.86);
    const s1 = Math.pow(t1, 0.86);

    const hw0 = 83.5 - 11.0 * s0;
    const hw1 = 83.5 - 11.0 * s1;

    const ring0 = sampleRoundedRectWorld(
      -hw0,
      hw0,
      cz - 26.5 + 4.8 * s0,
      cz + 26.5 - 8.8 * s0,
      13.5 - 3.0 * s0,
    );
    const ring1 = sampleRoundedRectWorld(
      -hw1,
      hw1,
      cz - 26.5 + 4.8 * s1,
      cz + 26.5 - 8.8 * s1,
      13.5 - 3.0 * s1,
    );

    const y0 = hBase + skirtSpan * t0 - (k > 0 ? 0.12 : 0);
    const y1 = hBase + skirtSpan * t1;
    pushBandQuads(
      y0,
      y1,
      ring0,
      ring1,
      isDark ? [15, 19, 28] : [19, 24, 34],
      isDark ? [58, 70, 94] : [64, 76, 98],
    );
  }

  quads.sort((a, b) => b.depth - a.depth);
  for (const q of quads) {
    fillQuad(ctx, q.p0, q.p1, q.p2, q.p3, q.fillStyle);
  }

  // 3. Top rim highlight chamfer gradient + top edge stroke
  const topRing = sampleRoundedRectWorld(
    -72.5,
    72.5,
    cz - 21.7,
    cz + 17.7,
    10.5,
  );
  const topGradStart = projectReliefPoint(-72.5, hKey, cz - 21.7, camera);
  const topGradEnd = projectReliefPoint(72.5, hKey, cz + 17.7, camera);
  const topGrad = ctx.createLinearGradient(
    topGradStart.x,
    topGradStart.y,
    topGradEnd.x,
    topGradEnd.y,
  );
  if (isDark) {
    topGrad.addColorStop(0, lerpHex('#455168', '#4F5E78', hoverMix));
    topGrad.addColorStop(0.52, lerpHex('#2A3344', '#333E52', hoverMix));
    topGrad.addColorStop(1, lerpHex('#181E29', '#1E2533', hoverMix));
  } else {
    topGrad.addColorStop(0, lerpHex('#3C4659', '#48546B', hoverMix));
    topGrad.addColorStop(0.52, lerpHex('#252D3B', '#2D3748', hoverMix));
    topGrad.addColorStop(1, lerpHex('#161B25', '#1A202C', hoverMix));
  }

  traceProjectedRing(ctx, topRing, hKey, camera);
  ctx.fillStyle = topGrad;
  ctx.fill();

  traceProjectedRing(ctx, topRing, hKey, camera);
  ctx.strokeStyle = `rgba(255, 255, 255, ${((isDark ? 0.42 : 0.34) + 0.18 * hoverMix).toFixed(3)})`;
  ctx.lineWidth = 1.05;
  ctx.stroke();

  // 4. Concave finger-dish surface (inset = 2.6)
  const inset = 2.6;
  const dishX0 = -72.5 + inset;
  const dishX1 = 72.5 - inset;
  const dishZ0 = cz - 21.7 + inset;
  const dishZ1 = cz + 17.7 - inset;
  const dishRing = sampleRoundedRectWorld(
    dishX0,
    dishX1,
    dishZ0,
    dishZ1,
    10.5 - 1.8,
  );
  const dishStart = projectReliefPoint(dishX0, hKey - 0.35, dishZ0, camera);
  const dishEnd = projectReliefPoint(dishX1, hKey - 0.35, dishZ1, camera);
  const dishGrad = ctx.createLinearGradient(
    dishStart.x,
    dishStart.y,
    dishEnd.x,
    dishEnd.y,
  );
  if (isDark) {
    dishGrad.addColorStop(0, '#121722');
    dishGrad.addColorStop(0.5, '#1A2130');
    dishGrad.addColorStop(1, '#283245');
  } else {
    dishGrad.addColorStop(0, '#10141D');
    dishGrad.addColorStop(0.5, '#161B25');
    dishGrad.addColorStop(1, '#222A38');
  }

  traceProjectedRing(ctx, dishRing, hKey - 0.35, camera);
  ctx.fillStyle = dishGrad;
  ctx.fill();

  traceProjectedRing(ctx, dishRing, hKey - 0.35, camera);
  ctx.strokeStyle = isDark
    ? 'rgba(255, 255, 255, 0.18)'
    : 'rgba(255, 255, 255, 0.14)';
  ctx.lineWidth = 0.85;
  ctx.stroke();

  // 5. Double-shot #F3F5F8 ENTER legend & rounded-elbow return arrow
  const dishBw = dishX1 - dishX0;
  const dishBh = (dishZ1 - dishZ0) / RELIEF_WORDMARK_Z_COMPENSATION;
  const midY = dishBh * 0.5;

  applyWorldPlaneTransform(
    ctx,
    dishX0,
    dishX1,
    dishZ0,
    dishZ1,
    hKey - 0.3,
    dishBw,
    dishBh,
    camera,
    safeDpr,
  );

  ctx.font = RELIEF_KEYCAP_FONT_SPEC;
  ctx.letterSpacing = RELIEF_KEYCAP_LETTER_SPACING;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  const legendColor = isDark
    ? KINETIC_RELIEF_TOKENS_DARK.keycapLegendInk
    : KINETIC_RELIEF_TOKENS.keycapLegendInk;
  ctx.fillStyle = legendColor;
  ctx.strokeStyle = legendColor;

  ctx.lineWidth = 0.7;
  ctx.strokeText('ENTER', dishBw * 0.5 - 13, midY + 0.4);
  ctx.fillText('ENTER', dishBw * 0.5 - 13, midY + 0.4);

  const stemX = dishBw * 0.5 + 39;
  const topY = midY - 4.8;
  const botY = midY + 3.4;
  const tipX = dishBw * 0.5 + 22;
  const elbowR = 3.0;

  ctx.lineWidth = 2.2;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(stemX, topY);
  ctx.lineTo(stemX, botY - elbowR);
  ctx.quadraticCurveTo(stemX, botY, stemX - elbowR, botY);
  ctx.lineTo(tipX, botY);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(tipX + 3.7, botY - 3.25);
  ctx.lineTo(tipX, botY);
  ctx.lineTo(tipX + 3.7, botY + 3.25);
  ctx.stroke();

  ctx.letterSpacing = '0px';
  ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  return hKey;
}

export function renderKineticReliefFrame(
  ctx: ReliefCanvas2DLike,
  params: ReliefRenderParams,
): ReliefRenderStats {
  const { camera, dpr, grid, timeSec, probe, keycap, theme = 'light' } = params;
  const isDark = theme === 'dark';
  const reliefTokens = isDark ? KINETIC_RELIEF_TOKENS_DARK : KINETIC_RELIEF_TOKENS;
  const contourLayers = isDark
    ? SIX_INK_CONTOUR_LAYERS_DARK
    : SIX_INK_CONTOUR_LAYERS;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const keycapHeight = computeKeycapWorldHeight(keycap);

  // Base gallery ground clear
  ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = reliefTokens.paperBg;
  ctx.fillRect(0, 0, camera.vw, camera.vh);

  const flatBlocks: ReliefGridBlock[] = [];
  const elevatedBlocks: PreparedElevatedBlock[] = [];
  const levelCounts: Record<0 | 1 | 2 | 3 | 4 | 5 | 6, number> = {
    0: 0,
    1: 0,
    2: 0,
    3: 0,
    4: 0,
    5: 0,
    6: 0,
  };

  for (const block of grid) {
    const elevation = evaluateBlockElevation(
      block.wxCenter,
      block.wzCenter,
      timeSec,
      probe,
      block.isSeparator,
    );
    levelCounts[elevation.levelCount] += 1;

    if (elevation.levelCount === 0) {
      flatBlocks.push(block);
    } else {
      const screenCenter = projectReliefPoint(
        block.wxCenter,
        elevation.worldH * 0.5,
        block.wzCenter,
        camera,
      );
      elevatedBlocks.push({
        kind: 'column',
        id: block.id,
        block,
        elevation,
        row: block.row,
        screenCenter,
      });
    }
  }

  // Pass 1: Flat word stream printed into the gallery ground
  ctx.font = RELIEF_FONT_SPEC;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.globalAlpha = isDark ? 0.94 : 0.92;

  for (const block of flatBlocks) {
    const tl = projectReliefPoint(block.wx0, 0, block.wz0, camera);
    const tr = projectReliefPoint(block.wx1, 0, block.wz0, camera);
    const br = projectReliefPoint(block.wx1, 0, block.wz1, camera);
    const bl = projectReliefPoint(block.wx0, 0, block.wz1, camera);

    if (!isQuadPotentiallyVisible([tl, tr, br, bl], camera.vw, camera.vh)) {
      continue;
    }

    const mat = computeQuadTextAffineTransform(
      tl,
      tr,
      br,
      bl,
      block.blockW,
      block.blockD,
      safeDpr,
    );
    ctx.setTransform(mat.a, mat.b, mat.c, mat.d, mat.e, mat.f);
    ctx.fillStyle = block.isSeparator
      ? reliefTokens.flatSeparatorInk
      : reliefTokens.flatWordInk;
    ctx.fillText(block.token, 0, 0.8);
  }

  // Pass 2: Directional cast shadows on the ground surface
  ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  ctx.globalAlpha = 1;

  for (const item of elevatedBlocks) {
    const { block, elevation } = item;
    const sTl = projectReliefPoint(
      block.wx0 + elevation.shadowDx,
      0,
      block.wz0 + elevation.shadowDz,
      camera,
    );
    const sTr = projectReliefPoint(
      block.wx1 + elevation.shadowDx,
      0,
      block.wz0 + elevation.shadowDz,
      camera,
    );
    const sBr = projectReliefPoint(
      block.wx1 + elevation.shadowDx,
      0,
      block.wz1 + elevation.shadowDz,
      camera,
    );
    const sBl = projectReliefPoint(
      block.wx0 + elevation.shadowDx,
      0,
      block.wz1 + elevation.shadowDz,
      camera,
    );

    if (
      !isQuadPotentiallyVisible([sTl, sTr, sBr, sBl], camera.vw, camera.vh)
    ) {
      continue;
    }

    const shadowColor = isDark
      ? `rgba(0, 0, 0, ${Math.min(0.45, elevation.shadowAlpha * 3.1).toFixed(4)})`
      : `rgba(15, 23, 42, ${elevation.shadowAlpha.toFixed(4)})`;

    fillQuad(ctx, sTl, sTr, sBr, sBl, shadowColor);
  }

  // Pass 3: Six-ink contour prisms + sculpted FieldNotes wordmark + mechanical ENTER keycap sorted back-to-front
  const wordmarkItem: PreparedMonumentItem = {
    kind: 'monument-wordmark',
    id: 'monument-wordmark',
    row: Math.round(RELIEF_WORDMARK_CZ / RELIEF_ROW_STEP_Z),
    screenCenter: projectReliefPoint(
      0,
      RELIEF_WORDMARK_HEIGHT * 0.5,
      RELIEF_WORDMARK_CZ,
      camera,
    ),
  };
  const enterItem: PreparedMonumentItem = {
    kind: 'monument-enter',
    id: 'monument-enter',
    row: Math.round(RELIEF_KEYCAP_CZ / RELIEF_ROW_STEP_Z),
    screenCenter: projectReliefPoint(
      0,
      keycapHeight * 0.5,
      RELIEF_KEYCAP_CZ,
      camera,
    ),
  };

  const pass3Items: PreparedPass3Item[] = [
    ...elevatedBlocks,
    wordmarkItem,
    enterItem,
  ];
  const sorted = sortElevatedBlocksForPainter(pass3Items, camera.cx);

  ctx.font = RELIEF_FONT_SPEC;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.letterSpacing = '0px';

  const eyeWx = camera.camDist * camera.sinPitch * camera.sinRoll;
  const pass3Ids: string[] = [];
  const sortedColumns: ReliefRenderStats['sortedColumns'] = [];

  for (const item of sorted) {
    if (item.kind === 'monument-wordmark') {
      pass3Ids.push(item.id);
      drawSculptedWordmark(ctx, camera, safeDpr, isDark);
      ctx.font = RELIEF_FONT_SPEC;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.letterSpacing = '0px';
      continue;
    }

    if (item.kind === 'monument-enter') {
      pass3Ids.push(item.id);
      drawMechanicalEnterKeycap(ctx, camera, safeDpr, keycap, isDark);
      ctx.font = RELIEF_FONT_SPEC;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.letterSpacing = '0px';
      continue;
    }

    if (item.kind !== 'column') {
      continue;
    }

    const { block, elevation } = item;
    const levelCount = elevation.levelCount;
    const sliceH = elevation.worldH / levelCount;
    const sideMode = resolveVisibleSideFace(block.wx0, block.wx1, eyeWx);

    const baseTl = projectReliefPoint(block.wx0, 0, block.wz0, camera);
    const topBr = projectReliefPoint(
      block.wx1,
      elevation.worldH,
      block.wz1,
      camera,
    );
    const topTr = projectReliefPoint(
      block.wx1,
      elevation.worldH,
      block.wz0,
      camera,
    );
    const baseBl = projectReliefPoint(block.wx0, 0, block.wz1, camera);

    if (
      !isQuadPotentiallyVisible(
        [baseTl, topTr, topBr, baseBl],
        camera.vw,
        camera.vh,
        160,
        140,
      )
    ) {
      continue;
    }

    pass3Ids.push(block.id);
    sortedColumns.push({
      id: block.id,
      row: block.row,
      col: block.col,
      levelCount,
      screenCenterX: item.screenCenter.x,
      sideMode,
    });

    for (let k = 0; k < levelCount; k += 1) {
      const ink = contourLayers[k]!;
      const y0 = k === 0 ? 0 : k * sliceH - 0.35;
      const y1 = (k + 1) * sliceH;

      const bFl = projectReliefPoint(block.wx0, y0, block.wz1, camera);
      const bFr = projectReliefPoint(block.wx1, y0, block.wz1, camera);
      const tFr = projectReliefPoint(block.wx1, y1, block.wz1, camera);
      const tFl = projectReliefPoint(block.wx0, y1, block.wz1, camera);

      if (sideMode === 'left') {
        const bBl = projectReliefPoint(block.wx0, y0, block.wz0, camera);
        const tBl = projectReliefPoint(block.wx0, y1, block.wz0, camera);
        fillQuad(ctx, bBl, bFl, tFl, tBl, ink.side);
      } else if (sideMode === 'right') {
        const bBr = projectReliefPoint(block.wx1, y0, block.wz0, camera);
        const tBr = projectReliefPoint(block.wx1, y1, block.wz0, camera);
        fillQuad(ctx, bFr, bBr, tBr, tFr, ink.side);
      }

      fillQuad(ctx, bFl, bFr, tFr, tFl, ink.front);
    }

    const topInk = contourLayers[levelCount - 1]!;
    const tl = projectReliefPoint(
      block.wx0,
      elevation.worldH,
      block.wz0,
      camera,
    );
    const tr = projectReliefPoint(
      block.wx1,
      elevation.worldH,
      block.wz0,
      camera,
    );
    const br = projectReliefPoint(
      block.wx1,
      elevation.worldH,
      block.wz1,
      camera,
    );
    const bl = projectReliefPoint(
      block.wx0,
      elevation.worldH,
      block.wz1,
      camera,
    );

    fillQuad(ctx, tl, tr, br, bl, topInk.top);

    ctx.beginPath();
    ctx.moveTo(tl.x, tl.y);
    ctx.lineTo(tr.x, tr.y);
    ctx.lineTo(br.x, br.y);
    ctx.lineTo(bl.x, bl.y);
    ctx.closePath();
    ctx.strokeStyle = topInk.border;
    ctx.lineWidth = 0.7;
    ctx.stroke();

    ctx.beginPath();
    ctx.moveTo(bl.x, bl.y);
    ctx.lineTo(br.x, br.y);
    ctx.strokeStyle = isDark
      ? 'rgba(255,255,255,0.24)'
      : 'rgba(255,255,255,0.34)';
    ctx.lineWidth = 0.9;
    ctx.stroke();

    const mat = computeQuadTextAffineTransform(
      tl,
      tr,
      br,
      bl,
      block.blockW,
      block.blockD,
      safeDpr,
    );
    ctx.setTransform(mat.a, mat.b, mat.c, mat.d, mat.e, mat.f);
    ctx.fillStyle = topInk.text;
    ctx.fillText(block.token, 0, 0.8);
    ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  }

  return {
    passOrder: ['pass1:flat', 'pass2:shadows', 'pass3:columns'],
    flatCount: flatBlocks.length,
    elevatedCount: elevatedBlocks.length,
    pass3Ids,
    keycapHeight,
    sortedColumns,
    levelCounts,
  };
}
