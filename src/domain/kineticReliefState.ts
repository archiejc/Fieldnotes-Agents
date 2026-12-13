import type { AppLocale } from './i18n';

export const KINETIC_COVER_SESSION_KEY = 'fieldnotes_cover_entered_v2';
export const FIELDNOTES_SESSION_VIEW_KEY = 'fieldnotes_session_view_v1';
export type PostCoverSessionView = 'hub' | 'workbench';

export const RELIEF_ROLL_DEG = -5.4;
export const RELIEF_PITCH_DEG = 34;
export const RELIEF_CAM_DIST = 1720;
export const RELIEF_BASE_FOCAL = 1600;
export const RELIEF_MAX_WORLD_HEIGHT = 88;
export const RELIEF_WORLD_FONT_SIZE = 18;
export const RELIEF_BLOCK_DEPTH_Z = 22.5;
export const RELIEF_ROW_STEP_Z = 31;
export const RELIEF_ELEVATION_THRESHOLD = 0.04;
export const RELIEF_WAVE_TIME_SCALE = 0.6;

export const RELIEF_WORDMARK_Z_COMPENSATION = 1.18;
export const RELIEF_WORDMARK_HEIGHT = 10.0;
export const RELIEF_WORDMARK_CZ = -29;
export const RELIEF_KEYCAP_CZ = 53;
export const RELIEF_KEYCAP_BASE_HEIGHT = 2.2;
export const RELIEF_KEYCAP_REST_HEIGHT = 30.0;

export const FIELDNOTES_RELIEF_CORPUS =
  'FIELDNOTES * EVERY CLUE RISES * READ IN LAYERS * SIX INKS * ONE CORPUS * SOURCES * SLICES * ANCHORS * ONTOLOGY * CONTOURS * ENTITIES * RELATIONS * TENSIONS * HYPOTHESES * SYNTHESIS * EVIDENCE * THE PAGE IS THE RELIEF * A PATTERN IS A HEIGHT * A HEIGHT IS A COLOUR * NEVER FLAT * GRAPH * ISLANDS * CLUSTERS * BLOOM * CITATIONS *';

export interface ReliefCamera {
  vw: number;
  vh: number;
  cx: number;
  cy: number;
  camDist: number;
  focal: number;
  vScale: number;
  sinPitch: number;
  cosPitch: number;
  sinRoll: number;
  cosRoll: number;
}

export interface ProjectedPoint {
  x: number;
  y: number;
  depth: number;
  scale: number;
}

export interface ReliefGridBlock {
  id: string;
  row: number;
  col: number;
  token: string;
  isSeparator: boolean;
  wx0: number;
  wx1: number;
  wz0: number;
  wz1: number;
  wxCenter: number;
  wzCenter: number;
  blockW: number;
  blockD: number;
}

export interface PointerProbeState {
  active: boolean;
  wx: number;
  wz: number;
  targetWx: number;
  targetWz: number;
  strength: number;
}

export interface BlockElevation {
  hNorm: number;
  levelCount: 0 | 1 | 2 | 3 | 4 | 5 | 6;
  worldH: number;
  shadowDx: number;
  shadowDz: number;
  shadowAlpha: number;
}

export interface PainterSortableBlock {
  row: number;
  screenCenter: { x: number; y: number };
}

export interface QuadAffineTransform {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

export interface EnterKeycapScreenBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface KineticCoverCopy {
  enterCta: string;
  returnToCover: string;
}

export function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const span = edge1 - edge0;
  const t = clamp(span === 0 ? 0 : (x - edge0) / span, 0, 1);
  return t * t * (3 - 2 * t);
}

function posMod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

export function tokenizeReliefCorpus(
  corpus: string = FIELDNOTES_RELIEF_CORPUS,
): string[] {
  return corpus.trim().split(/\s+/).filter(Boolean);
}

export function createReliefCamera(
  viewportWidth: number,
  viewportHeight: number,
): ReliefCamera {
  const safeW =
    Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1440;
  const safeH =
    Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 900;

  const vScale = Math.max(safeH / 900, (safeW / 1440) * 0.72);
  const pitchRad = (RELIEF_PITCH_DEG * Math.PI) / 180;
  const rollRad = (RELIEF_ROLL_DEG * Math.PI) / 180;

  return {
    vw: safeW,
    vh: safeH,
    cx: safeW * 0.5,
    cy: Math.max(40, safeH * 0.51),
    camDist: RELIEF_CAM_DIST,
    focal: RELIEF_BASE_FOCAL * vScale,
    vScale,
    sinPitch: Math.sin(pitchRad),
    cosPitch: Math.cos(pitchRad),
    sinRoll: Math.sin(rollRad),
    cosRoll: Math.cos(rollRad),
  };
}

export function projectReliefPoint(
  wx: number,
  wy: number,
  wz: number,
  camera: ReliefCamera,
): ProjectedPoint {
  const rx = wx * camera.cosRoll - wz * camera.sinRoll;
  const rz = wx * camera.sinRoll + wz * camera.cosRoll;
  const yCam = rz * camera.cosPitch - wy * camera.sinPitch;
  const depth = Math.max(
    200,
    camera.camDist - (rz * camera.sinPitch + wy * camera.cosPitch),
  );
  const scale = camera.focal / depth;
  return {
    x: camera.cx + rx * scale,
    y: camera.cy + yCam * scale,
    depth,
    scale,
  };
}

export function screenToGroundWorld(
  sx: number,
  sy: number,
  camera: ReliefCamera,
): { wx: number; wz: number } {
  const dx = sx - camera.cx;
  const dy = sy - camera.cy;
  const denom = Math.max(
    80,
    camera.cosPitch * camera.focal + dy * camera.sinPitch,
  );
  const rz = (dy * camera.camDist) / denom;
  const depth = camera.camDist - rz * camera.sinPitch;
  const rx = (dx * depth) / camera.focal;
  return {
    wx: rx * camera.cosRoll + rz * camera.sinRoll,
    wz: -rx * camera.sinRoll + rz * camera.cosRoll,
  };
}

export function collidesWithMonumentFootprint(
  wx0: number,
  wx1: number,
  wz0: number,
  wz1: number,
): boolean {
  const hitsTitleSlot = wx1 > -214 && wx0 < 214 && wz1 > -72 && wz0 < 18;
  const hitsEnterSlot = wx1 > -110 && wx0 < 110 && wz1 > 18 && wz0 < 92;
  return hitsTitleSlot || hitsEnterSlot;
}

export function buildReliefWordGrid(
  camera: ReliefCamera,
  measureTokenWidth: (token: string) => number,
): ReliefGridBlock[] {
  const tokens = tokenizeReliefCorpus();
  if (tokens.length === 0) return [];

  const pad = 76 * camera.vScale;
  const bottomExtra = 64 * camera.vScale;
  const poly = [
    screenToGroundWorld(-pad, -pad, camera),
    screenToGroundWorld(camera.vw + pad, -pad, camera),
    screenToGroundWorld(camera.vw + pad, camera.vh + pad + bottomExtra, camera),
    screenToGroundWorld(-pad, camera.vh + pad + bottomExtra, camera),
  ];

  const polyWzMin = Math.min(...poly.map((c) => c.wz));
  const polyWzMax = Math.max(...poly.map((c) => c.wz));
  const maxSafeWz = (camera.camDist - 320) / camera.sinPitch;
  const wzMin = polyWzMin - 45;
  const wzMax = Math.min(polyWzMax + 45, maxSafeWz);
  const rowMin = Math.floor(wzMin / RELIEF_ROW_STEP_Z);
  const rowMax = Math.ceil(wzMax / RELIEF_ROW_STEP_Z);

  const blocks: ReliefGridBlock[] = [];

  for (let row = rowMin; row <= rowMax; row += 1) {
    const wz = row * RELIEF_ROW_STEP_Z;
    const wzQ = clamp(wz, polyWzMin, polyWzMax);
    const edgeXs: number[] = [];
    for (let i = 0; i < poly.length; i += 1) {
      const a = poly[i]!;
      const b = poly[(i + 1) % poly.length]!;
      const minZ = Math.min(a.wz, b.wz);
      const maxZ = Math.max(a.wz, b.wz);
      if (wzQ >= minZ - 1e-6 && wzQ <= maxZ + 1e-6) {
        if (Math.abs(b.wz - a.wz) < 1e-6) {
          edgeXs.push(a.wx, b.wx);
        } else {
          const u = (wzQ - a.wz) / (b.wz - a.wz);
          edgeXs.push(a.wx + u * (b.wx - a.wx));
        }
      }
    }

    const rowWxMin = (edgeXs.length > 0 ? Math.min(...edgeXs) : -900) - 160;
    const rowWxMax = (edgeXs.length > 0 ? Math.max(...edgeXs) : 900) + 160;

    const staggerX = posMod(row * 137, 160) - 80;
    let cursorWx = rowWxMin - staggerX;
    let tokenIdx = posMod(row * 11, tokens.length);
    let col = 0;

    while (cursorWx <= rowWxMax) {
      const token = tokens[tokenIdx]!;
      const isSeparator = token === '*';
      const measuredW = measureTokenWidth(token);
      const padX = isSeparator ? 3 : 8;
      const blockW = Math.max(isSeparator ? 14 : 30, measuredW + padX * 2);
      const wordGap = isSeparator ? 8 : 10;
      const wx0 = cursorWx;
      const wx1 = cursorWx + blockW;
      const wz0 = wz - RELIEF_BLOCK_DEPTH_Z * 0.5;
      const wz1 = wz + RELIEF_BLOCK_DEPTH_Z * 0.5;

      if (!collidesWithMonumentFootprint(wx0, wx1, wz0, wz1)) {
        blocks.push({
          id: `${row}:${col}`,
          row,
          col,
          token,
          isSeparator,
          wx0,
          wx1,
          wz0,
          wz1,
          wxCenter: (wx0 + wx1) * 0.5,
          wzCenter: wz,
          blockW,
          blockD: RELIEF_BLOCK_DEPTH_Z,
        });
      }

      cursorWx = wx1 + wordGap;
      tokenIdx = (tokenIdx + 1) % tokens.length;
      col += 1;
    }
  }

  return blocks;
}

export function shouldYieldPointerToMonument(
  wx: number,
  wz: number,
): boolean {
  return Math.hypot(wx / 265, (wz - 12) / 138) <= 1;
}

export function computeMonumentProtectionMask(
  wx: number,
  wz: number,
): number {
  return smoothstep(0.95, 1.38, Math.hypot(wx / 265, (wz - 12) / 138));
}

export function evaluateBaseTerrainField(
  wx: number,
  wz: number,
  timeSec: number,
): number {
  const t = timeSec * RELIEF_WAVE_TIME_SCALE;
  const nx = wx / 420;
  const nz = wz / 330;

  const waveA = Math.sin(nx * 2.2 - nz * 1.65 + 0.5 - t * 0.52) * 0.5 + 0.5;
  const waveB = Math.cos(nx * 1.4 + nz * 2.05 - 0.8 + t * 0.42) * 0.5 + 0.5;
  const ripple =
    Math.sin(
      Math.hypot(
        nx - 0.15 * Math.cos(t * 0.31),
        nz + 0.05 * Math.sin(t * 0.27),
      ) *
        3.8 -
        1.1 -
        t * 0.82,
    ) *
      0.5 +
    0.5;

  const gaussianPeak = (
    cx: number,
    cz: number,
    invVarX: number,
    invVarZ: number,
  ): number => {
    const dx = nx - cx;
    const dz = nz - cz;
    return Math.exp(-(dx * dx * invVarX + dz * dz * invVarZ));
  };

  const peakTL = gaussianPeak(
    -0.82 + 0.06 * Math.cos(t * 0.29 + 0.2),
    -0.48 + 0.05 * Math.sin(t * 0.23 + 0.5),
    4.6,
    5.4,
  );
  const peakTR = gaussianPeak(
    0.8 + 0.06 * Math.sin(t * 0.26 + 1.4),
    -0.52 + 0.05 * Math.cos(t * 0.21 + 0.9),
    4.6,
    5.4,
  );
  const peakBL = gaussianPeak(
    -0.74 + 0.06 * Math.sin(t * 0.32 + 2.3),
    0.56 + 0.05 * Math.cos(t * 0.28 + 1.7),
    4.8,
    5.6,
  );
  const peakBR = gaussianPeak(
    0.76 + 0.06 * Math.cos(t * 0.27 + 3.1),
    0.46 + 0.05 * Math.sin(t * 0.25 + 2.6),
    4.8,
    5.6,
  );

  let v =
    waveA * waveB * 0.55 +
    ripple * 0.24 +
    Math.max(peakTL, peakTR, peakBL, peakBR) * 0.75;

  const centerDist = Math.hypot(nx / 0.53, nz / 0.35);
  if (centerDist < 1.25) {
    const valley = clamp((centerDist - 0.58) / 0.62, 0, 1);
    v *= 0.04 + 0.96 * valley * valley;
  }

  return clamp((v - 0.38) / 0.6, 0, 1);
}

export function createInitialPointerProbe(): PointerProbeState {
  return {
    active: false,
    wx: 0,
    wz: 0,
    targetWx: 0,
    targetWz: 0,
    strength: 0,
  };
}

export function stepPointerProbe(
  prev: PointerProbeState,
  dtSec: number,
): PointerProbeState {
  const dt = clamp(dtSec, 0.001, 0.05);
  const posAlpha = 1 - Math.exp(-dt * 14);
  const strAlpha = 1 - Math.exp(-dt * (prev.active ? 12 : 7));

  const nextStrength = prev.active
    ? prev.strength + (1 - prev.strength) * strAlpha
    : prev.strength * (1 - strAlpha);

  return {
    active: prev.active,
    wx: prev.wx + (prev.targetWx - prev.wx) * posAlpha,
    wz: prev.wz + (prev.targetWz - prev.wz) * posAlpha,
    targetWx: prev.targetWx,
    targetWz: prev.targetWz,
    strength: nextStrength < 0.002 && !prev.active ? 0 : nextStrength,
  };
}

export function computePointerProbeBoost(
  wx: number,
  wz: number,
  probe?: PointerProbeState | null,
): number {
  if (!probe || probe.strength <= 0.002) {
    return 0;
  }
  const mask = computeMonumentProtectionMask(wx, wz);
  if (mask <= 0) {
    return 0;
  }
  const dx = wx - probe.wx;
  const dz = (wz - probe.wz) * (wz < 0 ? 0.72 : 1.0);
  return (
    probe.strength *
    0.88 *
    Math.exp(-0.5 * ((dx / 185) ** 2 + (dz / 165) ** 2)) *
    mask
  );
}

export function evaluateBlockElevation(
  wx: number,
  wz: number,
  timeSec: number,
  probe?: PointerProbeState | null,
  isSeparator = false,
): BlockElevation {
  if (isSeparator) {
    return {
      hNorm: 0,
      levelCount: 0,
      worldH: 0,
      shadowDx: 0,
      shadowDz: 0,
      shadowAlpha: 0,
    };
  }

  const shaped = evaluateBaseTerrainField(wx, wz, timeSec);
  const probeBoost = computePointerProbeBoost(wx, wz, probe);
  const hNorm = clamp(Math.max(shaped, shaped * 0.55 + probeBoost), 0, 1);

  if (hNorm <= RELIEF_ELEVATION_THRESHOLD) {
    return {
      hNorm: 0,
      levelCount: 0,
      worldH: 0,
      shadowDx: 0,
      shadowDz: 0,
      shadowAlpha: 0,
    };
  }

  const levelCount = clamp(Math.ceil(hNorm * 6), 1, 6) as 1 | 2 | 3 | 4 | 5 | 6;
  const worldH = hNorm * RELIEF_MAX_WORLD_HEIGHT + 5;
  const shadowDx = worldH * 0.22;
  const shadowDz = worldH * 0.28;
  const shadowAlpha = Math.min(0.13, 0.035 + hNorm * 0.095);

  return {
    hNorm,
    levelCount,
    worldH,
    shadowDx,
    shadowDz,
    shadowAlpha,
  };
}

export function sortElevatedBlocksForPainter<T extends PainterSortableBlock>(
  items: ReadonlyArray<T>,
  cx: number,
): T[] {
  return [...items].sort((a, b) => {
    if (a.row !== b.row) {
      return a.row - b.row;
    }
    return Math.abs(b.screenCenter.x - cx) - Math.abs(a.screenCenter.x - cx);
  });
}

export function resolveVisibleSideFace(
  wx0: number,
  wx1: number,
  eyeWx = 0,
): 'left' | 'right' | 'none' {
  if (wx0 > eyeWx) return 'left';
  if (wx1 < eyeWx) return 'right';
  return 'none';
}

export function computeEnterKeycapScreenBounds(
  camera: ReliefCamera,
): EnterKeycapScreenBounds {
  const cz = RELIEF_KEYCAP_CZ;
  const corners: ReadonlyArray<readonly [number, number, number]> = [
    [-86, 0, cz - 28],
    [86, 0, cz - 28],
    [86, 0, cz + 28],
    [-86, 0, cz + 28],
    [-72.5, RELIEF_KEYCAP_REST_HEIGHT, cz - 21.7],
    [72.5, RELIEF_KEYCAP_REST_HEIGHT, cz - 21.7],
    [72.5, RELIEF_KEYCAP_REST_HEIGHT, cz + 17.7],
    [-72.5, RELIEF_KEYCAP_REST_HEIGHT, cz + 17.7],
  ];

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const [wx, wy, wz] of corners) {
    const pt = projectReliefPoint(wx, wy, wz, camera);
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  return {
    left: minX - 4,
    top: minY - 4,
    width: maxX - minX + 8,
    height: maxY - minY + 8,
  };
}

export function computeQuadTextAffineTransform(
  tl: { x: number; y: number },
  tr: { x: number; y: number },
  br: { x: number; y: number },
  bl: { x: number; y: number },
  blockW: number,
  blockD: number,
  dpr = 1,
): QuadAffineTransform {
  const safeW = blockW > 1e-3 ? blockW : 1;
  const safeD = blockD > 1e-3 ? blockD : 1;

  const mlX = (tl.x + bl.x) * 0.5;
  const mlY = (tl.y + bl.y) * 0.5;
  const mrX = (tr.x + br.x) * 0.5;
  const mrY = (tr.y + br.y) * 0.5;

  const mtX = (tl.x + tr.x) * 0.5;
  const mtY = (tl.y + tr.y) * 0.5;
  const mbX = (bl.x + br.x) * 0.5;
  const mbY = (bl.y + br.y) * 0.5;

  const centerX = (tl.x + tr.x + br.x + bl.x) * 0.25;
  const centerY = (tl.y + tr.y + br.y + bl.y) * 0.25;

  const ux = (mrX - mlX) / safeW;
  const uy = (mrY - mlY) / safeW;
  const vx = (mbX - mtX) / safeD;
  const vy = (mbY - mtY) / safeD;

  return {
    a: dpr * ux,
    b: dpr * uy,
    c: dpr * vx,
    d: dpr * vy,
    e: dpr * centerX,
    f: dpr * centerY,
  };
}

export function getKineticCoverCopy(locale: AppLocale): KineticCoverCopy {
  const isEn = locale === 'en';
  return {
    enterCta: isEn ? 'Enter Workbench' : '进入工作台',
    returnToCover: isEn
      ? 'Return to FieldNotes cover'
      : '返回 FieldNotes 封面',
  };
}

function getSafeSessionStorage(
  explicitStorage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  if (explicitStorage !== undefined) {
    return explicitStorage;
  }
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function hasEnteredWorkbenchInSession(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): boolean {
  const s = getSafeSessionStorage(storage);
  if (!s) return false;
  try {
    return s.getItem(KINETIC_COVER_SESSION_KEY) === '1';
  } catch {
    return false;
  }
}

export function markWorkbenchEnteredInSession(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): void {
  const s = getSafeSessionStorage(storage);
  if (!s) return;
  try {
    s.setItem(KINETIC_COVER_SESSION_KEY, '1');
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

export function markProjectHubEnteredInSession(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): void {
  markWorkbenchEnteredInSession(storage);
  const s = getSafeSessionStorage(storage);
  if (!s) return;
  try {
    s.setItem(FIELDNOTES_SESSION_VIEW_KEY, 'hub');
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

export function markProjectWorkbenchEnteredInSession(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): void {
  markWorkbenchEnteredInSession(storage);
  const s = getSafeSessionStorage(storage);
  if (!s) return;
  try {
    s.setItem(FIELDNOTES_SESSION_VIEW_KEY, 'workbench');
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

export function resetCoverInSession(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): void {
  const s = getSafeSessionStorage(storage);
  if (!s) return;
  try {
    s.removeItem(KINETIC_COVER_SESSION_KEY);
    s.removeItem(FIELDNOTES_SESSION_VIEW_KEY);
  } catch {
    // Ignore storage quota or sandbox errors
  }
}

export function resolveInitialCoverVisibility(opts?: {
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  search?: string;
}): boolean {
  const search =
    opts?.search ??
    (typeof window !== 'undefined' ? window.location.search : '');
  if (search) {
    try {
      const params = new URLSearchParams(search);
      const coverParam = params.get('cover')?.trim().toLowerCase();
      if (coverParam === '1' || coverParam === 'always') return true;
      if (coverParam === '0') return false;
      const view = params.get('view')?.trim().toLowerCase();
      if (view === 'hub' || view === 'workbench' || params.get('project')?.trim() || params.get('stage')?.trim()) {
        return false;
      }
    } catch {
      // Ignore query parse failures
    }
  }
  return !hasEnteredWorkbenchInSession(opts?.storage);
}

export function resolveInitialPostCoverView(opts?: {
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  search?: string;
}): PostCoverSessionView {
  const search =
    opts?.search ??
    (typeof window !== 'undefined' ? window.location.search : '');
  if (search) {
    try {
      const params = new URLSearchParams(search);
      const viewParam = params.get('view')?.trim().toLowerCase();
      if (viewParam === 'hub') return 'hub';
      if (viewParam === 'workbench') return 'workbench';
      if (params.get('project')?.trim() || params.get('stage')?.trim()) return 'workbench';
    } catch {
      // Ignore query parse failures
    }
  }
  const s = getSafeSessionStorage(opts?.storage);
  if (!s) return 'hub';
  try {
    return s.getItem(FIELDNOTES_SESSION_VIEW_KEY) === 'workbench'
      ? 'workbench'
      : 'hub';
  } catch {
    return 'hub';
  }
}

export function detectPrefersReducedMotion(
  win?: { matchMedia?: (q: string) => { matches: boolean } } | null,
): boolean {
  const target =
    win !== undefined ? win : typeof window !== 'undefined' ? window : null;
  if (!target?.matchMedia) return false;
  try {
    return Boolean(
      target.matchMedia('(prefers-reduced-motion: reduce)').matches,
    );
  } catch {
    return false;
  }
}
