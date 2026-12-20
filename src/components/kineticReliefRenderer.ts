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
import { KINETIC_RELIEF_TOKENS, KINETIC_RELIEF_TOKENS_DARK, SIX_INK_CONTOUR_LAYERS, SIX_INK_CONTOUR_LAYERS_DARK } from '../lib/designTokens';

export const RELIEF_FONT_SPEC = `700 ${RELIEF_WORLD_FONT_SIZE}px "Geist", -apple-system, BlinkMacSystemFont, sans-serif`;
export const RELIEF_TITLE_FONT_SPEC = '800 76px "Inter", sans-serif';
export const RELIEF_TITLE_LETTER_SPACING = '-0.8px';
export const RELIEF_TITLE_TEXT = 'FieldNotes';
export const RELIEF_KEYCAP_FONT_SPEC = '700 15.5px "Geist", sans-serif';
export const RELIEF_KEYCAP_LETTER_SPACING = '1.0px';

export type ReliefCanvas2DLike = Omit<
  Pick<
    CanvasRenderingContext2D,
    | 'fillStyle' | 'strokeStyle' | 'lineWidth' | 'lineJoin' | 'lineCap' | 'font' | 'textAlign' | 'textBaseline' | 'globalAlpha'
    | 'setTransform' | 'fillRect' | 'beginPath' | 'moveTo' | 'lineTo' | 'quadraticCurveTo' | 'closePath' | 'fill' | 'stroke'
    | 'fillText' | 'strokeText' | 'measureText' | 'createLinearGradient'
  >,
  'setTransform'
> & {
  letterSpacing?: string;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
};

export interface ReliefFontDocumentLike {
  fonts?: { ready?: Promise<unknown>; load?: (font: string, text?: string) => Promise<unknown>; } | null;
}
export interface ReliefKeycapPose { hoverMix: number; pressMix: number; }
export interface ReliefRenderParams {
  camera: ReliefCamera; dpr: number; grid: ReadonlyArray<ReliefGridBlock>;
  timeSec: number; probe?: PointerProbeState | null; keycap?: ReliefKeycapPose; theme?: 'light' | 'dark';
}
export interface ReliefRenderStats {
  passOrder: ['pass1:flat', 'pass2:shadows', 'pass3:columns'];
  flatCount: number; elevatedCount: number; pass3Ids: string[]; keycapHeight: number;
  sortedColumns: Array<{ id: string; row: number; col: number; levelCount: number; screenCenterX: number; sideMode: 'left' | 'right' | 'none'; }>;
  levelCounts: Record<0 | 1 | 2 | 3 | 4 | 5 | 6, number>;
}

type RGB = readonly [number, number, number];
type PreparedElevatedBlock = PainterSortableBlock & { kind: 'column'; id: string; block: ReliefGridBlock; elevation: BlockElevation };
type PreparedPass3Item = PreparedElevatedBlock | (PainterSortableBlock & { kind: 'monument-wordmark' | 'monument-enter'; id: 'monument-wordmark' | 'monument-enter' });
interface RoundedRectVertex { wx: number; wz: number; nx: number; nz: number; }

export async function waitForReliefFontsReady(doc?: ReliefFontDocumentLike | null, timeoutMs = 2000): Promise<void> {
  const fontSet = (doc !== undefined ? doc : typeof document !== 'undefined' ? document : undefined)?.fonts;
  if (!fontSet) return;
  const tasks: Array<Promise<unknown>> = [];
  if (fontSet.ready) tasks.push(fontSet.ready.catch(() => undefined));
  if (typeof fontSet.load === 'function') {
    tasks.push(Promise.all(['600 16px "Geist"', '700 18px "Geist"', '800 76px "Inter"'].map((f) => fontSet.load!(f).catch(() => undefined))));
  }
  if (tasks.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([Promise.all(tasks).then(() => undefined), new Promise<void>((r) => { timer = setTimeout(r, timeoutMs); })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createTokenWidthMeasurer(ctx?: Pick<CanvasRenderingContext2D, 'font' | 'measureText'> | null, fontSize = RELIEF_WORLD_FONT_SIZE): (token: string) => number {
  const cache = new Map<string, number>();
  const fontSpec = `700 ${fontSize}px "Geist", -apple-system, BlinkMacSystemFont, sans-serif`;
  return (token: string) => {
    const cached = cache.get(token);
    if (cached !== undefined) return cached;
    let w: number;
    if (ctx && typeof ctx.measureText === 'function') {
      ctx.font = fontSpec;
      const mw = ctx.measureText(token).width;
      w = Number.isFinite(mw) ? mw : token.length * fontSize * 0.62;
    } else {
      w = token === '*' ? fontSize * 0.55 : Math.max(12, token.length * fontSize * 0.62);
    }
    cache.set(token, w);
    return w;
  };
}

function isQuadPotentiallyVisible(pts: ReadonlyArray<ProjectedPoint>, vw: number, vh: number, mx = 140, my = 100): boolean {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const pt of pts) {
    if (pt.x < minX) minX = pt.x; if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y; if (pt.y > maxY) maxY = pt.y;
  }
  return !(maxX < -mx || minX > vw + mx || maxY < -my || minY > vh + my);
}

function fillQuad(ctx: ReliefCanvas2DLike, p0: ProjectedPoint, p1: ProjectedPoint, p2: ProjectedPoint, p3: ProjectedPoint, fillStyle: string): void {
  ctx.beginPath(); ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.lineTo(p3.x, p3.y); ctx.closePath();
  ctx.fillStyle = fillStyle; ctx.fill();
}

function applyWorldPlaneTransform(ctx: ReliefCanvas2DLike, x0: number, x1: number, z0: number, z1: number, wy: number, bw: number, bh: number, cam: ReliefCamera, dpr: number): void {
  const tl = projectReliefPoint(x0, wy, z0, cam), tr = projectReliefPoint(x1, wy, z0, cam), bl = projectReliefPoint(x0, wy, z1, cam);
  ctx.setTransform((dpr * (tr.x - tl.x)) / bw, (dpr * (tr.y - tl.y)) / bw, (dpr * (bl.x - tl.x)) / bh, (dpr * (bl.y - tl.y)) / bh, dpr * tl.x, dpr * tl.y);
}

const toHex = (n: number) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0').toUpperCase();
const lerpRgb = (c0: RGB, c1: RGB, t: number) => {
  const k = clamp(t, 0, 1);
  return `#${toHex(c0[0] + (c1[0] - c0[0]) * k)}${toHex(c0[1] + (c1[1] - c0[1]) * k)}${toHex(c0[2] + (c1[2] - c0[2]) * k)}`;
};
const lerpHex = (h0: string, h1: string, t: number) => {
  if (t <= 0) return h0;
  if (t >= 1) return h1;
  const a = parseInt(h0.replace('#', ''), 16), b = parseInt(h1.replace('#', ''), 16);
  return lerpRgb([(a >> 16) & 255, (a >> 8) & 255, a & 255], [(b >> 16) & 255, (b >> 8) & 255, b & 255], t);
};
const norm3 = (x: number, y: number, z: number): readonly [number, number, number] => {
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
};
const dot3 = (a: readonly [number, number, number], b: readonly [number, number, number]) => Math.max(0, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
const resetFontState = (ctx: ReliefCanvas2DLike) => {
  ctx.font = RELIEF_FONT_SPEC; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round'; ctx.letterSpacing = '0px';
};

function sampleRoundedRectWorld(x0: number, x1: number, z0: number, z1: number, radius: number, segs = 7): RoundedRectVertex[] {
  const r = clamp(radius, 0, Math.max(0, Math.min((x1 - x0) * 0.5, (z1 - z0) * 0.5)));
  const corners = [
    [x1 - r, z0 + r, -Math.PI * 0.5, 0], [x1 - r, z1 - r, 0, Math.PI * 0.5],
    [x0 + r, z1 - r, Math.PI * 0.5, Math.PI], [x0 + r, z0 + r, Math.PI, Math.PI * 1.5],
  ] as const;
  const ring: RoundedRectVertex[] = [];
  for (const [cx, cz, a0, a1] of corners) {
    for (let s = 0; s <= segs; s += 1) {
      const th = a0 + ((a1 - a0) * s) / segs;
      const nx = Math.cos(th), nz = Math.sin(th);
      ring.push({ wx: cx + r * nx, wz: cz + r * nz, nx, nz });
    }
  }
  return ring;
}

function traceProjectedRing(ctx: ReliefCanvas2DLike, ring: ReadonlyArray<RoundedRectVertex>, wy: number, cam: ReliefCamera): void {
  ctx.beginPath();
  for (let i = 0; i < ring.length; i += 1) {
    const pt = projectReliefPoint(ring[i]!.wx, wy, ring[i]!.wz, cam);
    if (i === 0) ctx.moveTo(pt.x, pt.y); else ctx.lineTo(pt.x, pt.y);
  }
  ctx.closePath();
}

function drawSculptedWordmark(ctx: ReliefCanvas2DLike, cam: ReliefCamera, dpr: number, isDark = false): void {
  const bw = 468, bh = 84, zSpan = bh * RELIEF_WORDMARK_Z_COMPENSATION, cz = RELIEF_WORDMARK_CZ;
  const x0 = -bw * 0.5, x1 = bw * 0.5, z0 = cz - zSpan * 0.5, z1 = cz + zSpan * 0.5, cy = bh * 0.55;
  ctx.globalAlpha = 1; ctx.font = RELIEF_TITLE_FONT_SPEC; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.letterSpacing = RELIEF_TITLE_LETTER_SPACING;

  const fillGlyph = (dx: number, dz: number, wy: number, fillStyle: string) => {
    applyWorldPlaneTransform(ctx, x0 + dx, x1 + dx, z0 + dz, z1 + dz, wy, bw, bh, cam, dpr);
    ctx.fillStyle = fillStyle;
    ctx.fillText(RELIEF_TITLE_TEXT, bw * 0.5, cy);
  };

  for (let s = 1; s <= 10; s += 1) {
    const f = s / 10;
    fillGlyph(3.8 * f, 5.2 * f, 0, isDark ? 'rgba(0, 0, 0, 0.055)' : 'rgba(17, 17, 19, 0.020)');
  }
  fillGlyph(0.7, 1.3, 0, isDark ? 'rgba(0, 0, 0, 0.36)' : 'rgba(17, 17, 19, 0.12)');

  const ext = isDark
    ? ([[23, 23, 23], [46, 46, 46], [31, 31, 31], [61, 61, 61], [50, 50, 50], [95, 95, 95], [38, 38, 38], [73, 73, 73]] as const)
    : ([[146, 151, 158], [172, 177, 184], [184, 189, 196], [208, 212, 218], [226, 229, 234], [245, 247, 250], [198, 202, 208], [225, 228, 232]] as const);
  for (let k = 1; k <= 27; k += 1) {
    const y = Number((k * 0.35).toFixed(2)), t = y / RELIEF_WORDMARK_HEIGHT, fl = (1 - t) * 0.5;
    fillGlyph(1.15 + fl, 0.55 + fl * 0.5, y, lerpRgb(ext[0], ext[1], t));
    fillGlyph(0, 0.65 + fl * 0.6, y, lerpRgb(ext[2], ext[3], t));
    fillGlyph(-1.15 - fl, -0.35, y, lerpRgb(ext[4], ext[5], t));
    fillGlyph(0, 0, y, lerpRgb(ext[6], ext[7], t));
  }
  for (const y of [9.68, 9.88]) {
    fillGlyph(0.72, 0.52, y, isDark ? '#444444' : '#B8BDC4');
    fillGlyph(-0.82, -0.5, y, isDark ? '#949494' : '#FFFFFF');
    fillGlyph(0, 0, y, isDark ? '#5E5E5E' : '#F5F7FA');
  }
  fillGlyph(0, 0, RELIEF_WORDMARK_HEIGHT, (isDark ? KINETIC_RELIEF_TOKENS_DARK : KINETIC_RELIEF_TOKENS).wordmarkTopInk);
  ctx.letterSpacing = '0px'; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

const KEYCAP_L_KEY = norm3(-0.52, 0.62, 0.58);
const KEYCAP_L_FILL = norm3(0.4, 0.5, -0.3);

export function computeKeycapWorldHeight(pose?: ReliefKeycapPose): number {
  return Math.max(RELIEF_KEYCAP_BASE_HEIGHT + 5.5, RELIEF_KEYCAP_REST_HEIGHT - clamp(pose?.hoverMix ?? 0, 0, 1) * 1.8 - clamp(pose?.pressMix ?? 0, 0, 1) * 17.5);
}

function drawMechanicalEnterKeycap(ctx: ReliefCanvas2DLike, cam: ReliefCamera, dpr: number, pose?: ReliefKeycapPose, isDark = false): number {
  const hoverMix = clamp(pose?.hoverMix ?? 0, 0, 1), pressMix = clamp(pose?.pressMix ?? 0, 0, 1);
  const hBase = RELIEF_KEYCAP_BASE_HEIGHT, hKey = computeKeycapWorldHeight({ hoverMix, pressMix });
  const shScale = 1 - 0.55 * pressMix - 0.05 * hoverMix, cz = RELIEF_KEYCAP_CZ;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.globalAlpha = 1;
  for (let s = 1; s <= 10; s += 1) {
    const f = s / 10, dx = 7.5 * f * shScale, dz = 10.5 * f * shScale, ex = 5.5 * f * shScale;
    traceProjectedRing(ctx, sampleRoundedRectWorld(-86 - ex + dx, 86 + ex + dx, cz - 28 - ex + dz, cz + 28 + ex + dz, 14 + ex * 0.45), 0, cam);
    ctx.fillStyle = isDark ? 'rgba(0, 0, 0, 0.065)' : 'rgba(17, 17, 19, 0.024)'; ctx.fill();
  }
  const aoDx = 0.9 * shScale, aoDz = 1.6 * shScale;
  traceProjectedRing(ctx, sampleRoundedRectWorld(-87 + aoDx, 87 + aoDx, cz - 29 + aoDz, cz + 29 + aoDz, 14.45), 0, cam);
  ctx.fillStyle = isDark ? 'rgba(0, 0, 0, 0.42)' : 'rgba(17, 17, 19, 0.19)'; ctx.fill();

  const quads: Array<{ p0: ProjectedPoint; p1: ProjectedPoint; p2: ProjectedPoint; p3: ProjectedPoint; depth: number; fillStyle: string }> = [];
  const pushBand = (y0: number, y1: number, r0: ReadonlyArray<RoundedRectVertex>, r1: ReadonlyArray<RoundedRectVertex>, cD: RGB, cL: RGB) => {
    for (let j = 0; j < r0.length; j += 1) {
      const nJ = (j + 1) % r0.length, v00 = r0[j]!, v01 = r0[nJ]!, v10 = r1[j]!, v11 = r1[nJ]!;
      const p0 = projectReliefPoint(v00.wx, y0, v00.wz, cam), p1 = projectReliefPoint(v01.wx, y0, v01.wz, cam);
      const p2 = projectReliefPoint(v11.wx, y1, v11.wz, cam), p3 = projectReliefPoint(v10.wx, y1, v10.wz, cam);
      const normal = norm3((v00.nx + v01.nx) * 0.45, 0.34, (v00.nz + v01.nz) * 0.45);
      const shade = clamp((0.18 + 0.62 * dot3(normal, KEYCAP_L_KEY) + 0.2 * dot3(normal, KEYCAP_L_FILL)) * (1 + 0.09 * hoverMix), 0, 1);
      quads.push({ p0, p1, p2, p3, depth: (p0.depth + p1.depth + p2.depth + p3.depth) * 0.25, fillStyle: lerpRgb(cD, cL, shade) });
    }
  };

  for (let c = 0; c < 3; c += 1) {
    const f0 = c / 3, f1 = (c + 1) / 3;
    pushBand(hBase * f0, hBase * f1,
      sampleRoundedRectWorld(-(86 - 2.5 * f0), 86 - 2.5 * f0, cz - 28 + 1.5 * f0, cz + 28 - 1.5 * f0, 14.5 - f0),
      sampleRoundedRectWorld(-(86 - 2.5 * f1), 86 - 2.5 * f1, cz - 28 + 1.5 * f1, cz + 28 - 1.5 * f1, 14.5 - f1),
      isDark ? [13, 13, 13] : [16, 17, 19], isDark ? [40, 40, 40] : [44, 45, 48]);
  }
  const skirtSpan = hKey - hBase;
  for (let k = 0; k < 42; k += 1) {
    const t0 = k / 42, t1 = (k + 1) / 42, s0 = Math.pow(t0, 0.86), s1 = Math.pow(t1, 0.86);
    pushBand(hBase + skirtSpan * t0 - (k > 0 ? 0.12 : 0), hBase + skirtSpan * t1,
      sampleRoundedRectWorld(-(83.5 - 11 * s0), 83.5 - 11 * s0, cz - 26.5 + 4.8 * s0, cz + 26.5 - 8.8 * s0, 13.5 - 3 * s0),
      sampleRoundedRectWorld(-(83.5 - 11 * s1), 83.5 - 11 * s1, cz - 26.5 + 4.8 * s1, cz + 26.5 - 8.8 * s1, 13.5 - 3 * s1),
      isDark ? [17, 17, 17] : [20, 21, 23], isDark ? [59, 59, 59] : [64, 65, 68]);
  }
  quads.sort((a, b) => b.depth - a.depth);
  for (const q of quads) fillQuad(ctx, q.p0, q.p1, q.p2, q.p3, q.fillStyle);

  const fillRingGrad = (ring: RoundedRectVertex[], y: number, stops: ReadonlyArray<[number, string]>, stroke: string, lw: number) => {
    const p0 = projectReliefPoint(ring[0]!.wx, y, ring[0]!.wz, cam), p1 = projectReliefPoint(ring[Math.floor(ring.length / 2)]!.wx, y, ring[Math.floor(ring.length / 2)]!.wz, cam);
    const g = ctx.createLinearGradient(p0.x, p0.y, p1.x, p1.y);
    for (const [o, c] of stops) g.addColorStop(o, c);
    traceProjectedRing(ctx, ring, y, cam); ctx.fillStyle = g; ctx.fill();
    traceProjectedRing(ctx, ring, y, cam); ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke();
  };

  fillRingGrad(sampleRoundedRectWorld(-72.5, 72.5, cz - 21.7, cz + 17.7, 10.5), hKey,
    isDark
      ? [[0, lerpHex('#474747', '#535353', hoverMix)], [0.52, lerpHex('#2C2C2C', '#363636', hoverMix)], [1, lerpHex('#181818', '#202020', hoverMix)]]
      : [[0, lerpHex('#3E3F43', '#4B4C51', hoverMix)], [0.52, lerpHex('#26272A', '#303134', hoverMix)], [1, lerpHex('#161719', '#1C1D20', hoverMix)]],
    `rgba(255, 255, 255, ${((isDark ? 0.42 : 0.34) + 0.18 * hoverMix).toFixed(3)})`, 1.05);

  const dx0 = -69.9, dx1 = 69.9, dz0 = cz - 19.1, dz1 = cz + 15.1;
  fillRingGrad(sampleRoundedRectWorld(dx0, dx1, dz0, dz1, 8.7), hKey - 0.35,
    isDark ? [[0, '#131313'], [0.5, '#1B1B1B'], [1, '#2A2A2A']] : [[0, '#111214'], [0.5, '#161719'], [1, '#222326']],
    isDark ? 'rgba(255, 255, 255, 0.18)' : 'rgba(255, 255, 255, 0.14)', 0.85);

  const dishBw = dx1 - dx0, dishBh = (dz1 - dz0) / RELIEF_WORDMARK_Z_COMPENSATION, midY = dishBh * 0.5;
  applyWorldPlaneTransform(ctx, dx0, dx1, dz0, dz1, hKey - 0.3, dishBw, dishBh, cam, dpr);
  ctx.font = RELIEF_KEYCAP_FONT_SPEC; ctx.letterSpacing = RELIEF_KEYCAP_LETTER_SPACING;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  const legendColor = (isDark ? KINETIC_RELIEF_TOKENS_DARK : KINETIC_RELIEF_TOKENS).keycapLegendInk;
  ctx.fillStyle = legendColor; ctx.strokeStyle = legendColor;
  ctx.lineWidth = 0.7; ctx.strokeText('ENTER', dishBw * 0.5 - 13, midY + 0.4); ctx.fillText('ENTER', dishBw * 0.5 - 13, midY + 0.4);

  const stemX = dishBw * 0.5 + 39, topY = midY - 4.8, botY = midY + 3.4, tipX = dishBw * 0.5 + 22;
  ctx.lineWidth = 2.2;
  ctx.beginPath(); ctx.moveTo(stemX, topY); ctx.lineTo(stemX, botY - 3); ctx.quadraticCurveTo(stemX, botY, stemX - 3, botY); ctx.lineTo(tipX, botY); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(tipX + 3.7, botY - 3.25); ctx.lineTo(tipX, botY); ctx.lineTo(tipX + 3.7, botY + 3.25); ctx.stroke();
  ctx.letterSpacing = '0px'; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return hKey;
}

export function renderKineticReliefFrame(ctx: ReliefCanvas2DLike, params: ReliefRenderParams): ReliefRenderStats {
  const { camera, dpr, grid, timeSec, probe, keycap, theme = 'light' } = params;
  const isDark = theme === 'dark';
  const tokens = isDark ? KINETIC_RELIEF_TOKENS_DARK : KINETIC_RELIEF_TOKENS;
  const contours = isDark ? SIX_INK_CONTOUR_LAYERS_DARK : SIX_INK_CONTOUR_LAYERS;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const keycapHeight = computeKeycapWorldHeight(keycap);
  const projRect = (x0: number, x1: number, z0: number, z1: number, y: number) =>
    [projectReliefPoint(x0, y, z0, camera), projectReliefPoint(x1, y, z0, camera), projectReliefPoint(x1, y, z1, camera), projectReliefPoint(x0, y, z1, camera)] as const;

  ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  ctx.globalAlpha = 1; ctx.fillStyle = tokens.paperBg; ctx.fillRect(0, 0, camera.vw, camera.vh);

  const flatBlocks: ReliefGridBlock[] = [], elevatedBlocks: PreparedElevatedBlock[] = [];
  const levelCounts: Record<0 | 1 | 2 | 3 | 4 | 5 | 6, number> = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };

  for (const block of grid) {
    const elevation = evaluateBlockElevation(block.wxCenter, block.wzCenter, timeSec, probe, block.isSeparator);
    levelCounts[elevation.levelCount] += 1;
    if (elevation.levelCount === 0) flatBlocks.push(block);
    else elevatedBlocks.push({ kind: 'column', id: block.id, block, elevation, row: block.row, screenCenter: projectReliefPoint(block.wxCenter, elevation.worldH * 0.5, block.wzCenter, camera) });
  }

  ctx.font = RELIEF_FONT_SPEC; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.globalAlpha = isDark ? 0.94 : 0.92;
  for (const b of flatBlocks) {
    const [tl, tr, br, bl] = projRect(b.wx0, b.wx1, b.wz0, b.wz1, 0);
    if (!isQuadPotentiallyVisible([tl, tr, br, bl], camera.vw, camera.vh)) continue;
    const m = computeQuadTextAffineTransform(tl, tr, br, bl, b.blockW, b.blockD, safeDpr);
    ctx.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
    ctx.fillStyle = b.isSeparator ? tokens.flatSeparatorInk : tokens.flatWordInk;
    ctx.fillText(b.token, 0, 0.8);
  }

  ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0); ctx.globalAlpha = 1;
  for (const { block: b, elevation: el } of elevatedBlocks) {
    const [tl, tr, br, bl] = projRect(b.wx0 + el.shadowDx, b.wx1 + el.shadowDx, b.wz0 + el.shadowDz, b.wz1 + el.shadowDz, 0);
    if (!isQuadPotentiallyVisible([tl, tr, br, bl], camera.vw, camera.vh)) continue;
    fillQuad(ctx, tl, tr, br, bl, isDark ? `rgba(0, 0, 0, ${Math.min(0.45, el.shadowAlpha * 3.1).toFixed(4)})` : `rgba(17, 17, 19, ${el.shadowAlpha.toFixed(4)})`);
  }

  const pass3Items: PreparedPass3Item[] = [
    ...elevatedBlocks,
    { kind: 'monument-wordmark', id: 'monument-wordmark', row: Math.round(RELIEF_WORDMARK_CZ / RELIEF_ROW_STEP_Z), screenCenter: projectReliefPoint(0, RELIEF_WORDMARK_HEIGHT * 0.5, RELIEF_WORDMARK_CZ, camera) },
    { kind: 'monument-enter', id: 'monument-enter', row: Math.round(RELIEF_KEYCAP_CZ / RELIEF_ROW_STEP_Z), screenCenter: projectReliefPoint(0, keycapHeight * 0.5, RELIEF_KEYCAP_CZ, camera) },
  ];
  const sorted = sortElevatedBlocksForPainter(pass3Items, camera.cx);
  resetFontState(ctx);
  const eyeWx = camera.camDist * camera.sinPitch * camera.sinRoll;
  const pass3Ids: string[] = [];
  const sortedColumns: ReliefRenderStats['sortedColumns'] = [];

  for (const item of sorted) {
    if (item.kind === 'monument-wordmark') { pass3Ids.push(item.id); drawSculptedWordmark(ctx, camera, safeDpr, isDark); resetFontState(ctx); continue; }
    if (item.kind === 'monument-enter') { pass3Ids.push(item.id); drawMechanicalEnterKeycap(ctx, camera, safeDpr, keycap, isDark); resetFontState(ctx); continue; }
    if (item.kind !== 'column') continue;
    const { block: b, elevation: el } = item;
    const lc = el.levelCount, sliceH = el.worldH / lc, sideMode = resolveVisibleSideFace(b.wx0, b.wx1, eyeWx);
    const visPts = [projectReliefPoint(b.wx0, 0, b.wz0, camera), projectReliefPoint(b.wx1, el.worldH, b.wz0, camera), projectReliefPoint(b.wx1, el.worldH, b.wz1, camera), projectReliefPoint(b.wx0, 0, b.wz1, camera)];
    if (!isQuadPotentiallyVisible(visPts, camera.vw, camera.vh, 160, 140)) continue;

    pass3Ids.push(b.id);
    sortedColumns.push({ id: b.id, row: b.row, col: b.col, levelCount: lc, screenCenterX: item.screenCenter.x, sideMode });

    for (let k = 0; k < lc; k += 1) {
      const ink = contours[k]!, y0 = k === 0 ? 0 : k * sliceH - 0.35, y1 = (k + 1) * sliceH;
      const bFl = projectReliefPoint(b.wx0, y0, b.wz1, camera), bFr = projectReliefPoint(b.wx1, y0, b.wz1, camera);
      const tFr = projectReliefPoint(b.wx1, y1, b.wz1, camera), tFl = projectReliefPoint(b.wx0, y1, b.wz1, camera);
      if (sideMode === 'left') fillQuad(ctx, projectReliefPoint(b.wx0, y0, b.wz0, camera), bFl, tFl, projectReliefPoint(b.wx0, y1, b.wz0, camera), ink.side);
      else if (sideMode === 'right') fillQuad(ctx, bFr, projectReliefPoint(b.wx1, y0, b.wz0, camera), projectReliefPoint(b.wx1, y1, b.wz0, camera), tFr, ink.side);
      fillQuad(ctx, bFl, bFr, tFr, tFl, ink.front);
    }

    const topInk = contours[lc - 1]!;
    const [tl, tr, br, bl] = projRect(b.wx0, b.wx1, b.wz0, b.wz1, el.worldH);
    fillQuad(ctx, tl, tr, br, bl, topInk.top);
    ctx.beginPath(); ctx.moveTo(tl.x, tl.y); ctx.lineTo(tr.x, tr.y); ctx.lineTo(br.x, br.y); ctx.lineTo(bl.x, bl.y); ctx.closePath();
    ctx.strokeStyle = topInk.border; ctx.lineWidth = 0.7; ctx.stroke();
    ctx.beginPath(); ctx.moveTo(bl.x, bl.y); ctx.lineTo(br.x, br.y);
    ctx.strokeStyle = isDark ? 'rgba(255,255,255,0.24)' : 'rgba(255,255,255,0.34)'; ctx.lineWidth = 0.9; ctx.stroke();

    const m = computeQuadTextAffineTransform(tl, tr, br, bl, b.blockW, b.blockD, safeDpr);
    ctx.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
    ctx.fillStyle = topInk.text; ctx.fillText(b.token, 0, 0.8);
    ctx.setTransform(safeDpr, 0, 0, safeDpr, 0, 0);
  }

  return { passOrder: ['pass1:flat', 'pass2:shadows', 'pass3:columns'], flatCount: flatBlocks.length, elevatedCount: elevatedBlocks.length, pass3Ids, keycapHeight, sortedColumns, levelCounts };
}
