import type { AppLocale } from './i18n';

export const KINETIC_COVER_SESSION_KEY = 'fieldnotes_cover_entered_v2';

export const RELIEF_ROLL_DEG = -5.4;
export const RELIEF_PITCH_DEG = 34;
export const RELIEF_CAM_DIST = 1720;
export const RELIEF_BASE_FOCAL = 1600;
export const RELIEF_MAX_WORLD_HEIGHT = 84;
export const RELIEF_WORLD_FONT_SIZE = 24;
export const RELIEF_BLOCK_DEPTH_Z = 34;
export const RELIEF_ROW_STEP_Z = 45;
export const RELIEF_ELEVATION_THRESHOLD = 0.24;
export const RELIEF_DOCK_HEIGHT_PX = 80;
export const RELIEF_WAVE_TIME_SCALE = 0.6;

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
    cy: Math.max(40, (safeH - RELIEF_DOCK_HEIGHT_PX) * 0.51),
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
  const y1 = wz * camera.sinPitch - wy * camera.cosPitch;
  const z1 = wz * camera.cosPitch + wy * camera.sinPitch;
  const depth = Math.max(120, camera.camDist - z1);
  const scale = camera.focal / depth;
  const px = wx * scale;
  const py = y1 * scale;

  return {
    x: camera.cx + px * camera.cosRoll - py * camera.sinRoll,
    y: camera.cy + px * camera.sinRoll + py * camera.cosRoll,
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
  const px = dx * camera.cosRoll + dy * camera.sinRoll;
  const py = -dx * camera.sinRoll + dy * camera.cosRoll;
  const denom = Math.max(
    80,
    camera.sinPitch * camera.focal + py * camera.cosPitch,
  );
  const wz = (py * camera.camDist) / denom;
  const depth = camera.camDist - wz * camera.cosPitch;
  const wx = (px * depth) / camera.focal;
  return { wx, wz };
}

export function buildReliefWordGrid(
  camera: ReliefCamera,
  measureTokenWidth: (token: string) => number,
): ReliefGridBlock[] {
  const tokens = tokenizeReliefCorpus();
  if (tokens.length === 0) return [];

  const pad = 72 * camera.vScale;
  const corners = [
    screenToGroundWorld(-pad, -pad, camera),
    screenToGroundWorld(camera.vw + pad, -pad, camera),
    screenToGroundWorld(camera.vw + pad, camera.vh + pad, camera),
    screenToGroundWorld(-pad, camera.vh + pad, camera),
  ];

  const rawWzMin = Math.min(...corners.map((c) => c.wz)) - 60;
  const rawWzMax = Math.max(...corners.map((c) => c.wz)) + 60;
  const maxSafeWz = camera.camDist / camera.cosPitch - 320;
  const wzMin = rawWzMin;
  const wzMax = Math.min(rawWzMax, maxSafeWz);

  const wordGap = 13;
  const blocks: ReliefGridBlock[] = [];
  let row = 0;

  for (let wz = wzMin; wz <= wzMax; wz += RELIEF_ROW_STEP_Z) {
    const depth = Math.max(120, camera.camDist - wz * camera.cosPitch);
    const scale = camera.focal / depth;
    const py = wz * camera.sinPitch * scale;
    const pxLeft = (-pad - camera.cx + py * camera.sinRoll) / camera.cosRoll;
    const pxRight =
      (camera.vw + pad - camera.cx + py * camera.sinRoll) / camera.cosRoll;
    const rowWxMin = pxLeft / scale - 180;
    const rowWxMax = pxRight / scale + 180;

    const staggerX = (row * 67) % 150;
    let cursorWx = rowWxMin - staggerX;
    let tokenIdx = (row * 11) % tokens.length;
    let col = 0;

    while (cursorWx <= rowWxMax) {
      const token = tokens[tokenIdx]!;
      const isSeparator = token === '*';
      const measuredW = measureTokenWidth(token);
      const blockW = isSeparator ? 36 : Math.max(40, measuredW + 18);
      const wx0 = cursorWx;
      const wx1 = cursorWx + blockW;
      const wz0 = wz - RELIEF_BLOCK_DEPTH_Z * 0.5;
      const wz1 = wz + RELIEF_BLOCK_DEPTH_Z * 0.5;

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

      cursorWx = wx1 + wordGap;
      tokenIdx = (tokenIdx + 1) % tokens.length;
      col += 1;
    }

    row += 1;
  }

  return blocks;
}

export function shouldYieldPointerToDock(
  sy: number,
  viewportHeight: number,
  dockHeightPx = RELIEF_DOCK_HEIGHT_PX,
): boolean {
  return sy >= viewportHeight - dockHeightPx;
}

export function evaluateBaseTerrainField(
  wx: number,
  wz: number,
  timeSec: number,
): number {
  const t = timeSec * RELIEF_WAVE_TIME_SCALE;
  const uz = wz < 0 ? wz * 0.58 : wz * 1.12;
  const ux = wx * 0.85;

  // 1. Slow vortex warp
  const rad = Math.hypot(ux, uz) / 900;
  const swirl = (0.28 * Math.sin(t * 0.24 + rad * 1.6)) / (1 + rad * 0.45);
  const cs = Math.cos(swirl);
  const sn = Math.sin(swirl);
  const qx = ux * cs - uz * sn;
  const qz = ux * sn + uz * cs;

  // 2. Diagonal contour ridges spanning seamlessly across center & corners
  const ridge1 = Math.sin(qx * 0.0062 + qz * 0.0078 - t * 0.62);
  const ridge2 = Math.sin(qx * -0.0068 + qz * 0.0054 + t * 0.48 + 1.1);
  const ridges = 0.54 * ridge1 + 0.46 * ridge2;

  // 3. Concentric ripples
  const rippleDist = Math.hypot(
    qx - 120 * Math.cos(t * 0.31),
    qz + 90 * Math.sin(t * 0.27),
  );
  const ripples = Math.cos(rippleDist * 0.0108 - t * 1.05);

  // 4. Drifting island peaks balanced across 4 quadrants + central archipelago massif
  const peaks = [
    {
      x: -640 + 110 * Math.cos(t * 0.29 + 0.2),
      z: -530 + 85 * Math.sin(t * 0.23 + 0.5),
      sx: 280,
      sz: 240,
      amp: 1.06,
    },
    {
      x: 650 + 105 * Math.sin(t * 0.26 + 1.4),
      z: -510 + 90 * Math.cos(t * 0.21 + 0.9),
      sx: 280,
      sz: 240,
      amp: 1.06,
    },
    {
      x: -455 + 85 * Math.sin(t * 0.32 + 2.3),
      z: 340 + 55 * Math.cos(t * 0.28 + 1.7),
      sx: 225,
      sz: 185,
      amp: 1.1,
    },
    {
      x: 445 + 90 * Math.cos(t * 0.27 + 3.1),
      z: 330 + 55 * Math.sin(t * 0.25 + 2.6),
      sx: 225,
      sz: 185,
      amp: 1.08,
    },
    {
      x: -20 + 130 * Math.sin(t * 0.25 + 0.4),
      z: -30 + 75 * Math.cos(t * 0.22 + 0.7),
      sx: 245,
      sz: 195,
      amp: 1.08,
    },
    {
      x: 180 * Math.sin(t * 0.22 + 0.8),
      z: -770 + 70 * Math.cos(t * 0.19 + 1.2),
      sx: 290,
      sz: 205,
      amp: 0.86,
    },
  ];

  let islandBoost = 0;
  for (const pk of peaks) {
    const dx = (ux - pk.x) / pk.sx;
    const dz = (uz - pk.z) / pk.sz;
    islandBoost = Math.max(
      islandBoost,
      pk.amp * Math.exp(-0.5 * (dx * dx + dz * dz)),
    );
  }

  const waveNorm = 0.5 + 0.35 * ridges + 0.15 * ripples;
  return waveNorm * 0.56 + islandBoost * 0.76 - 0.29;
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
  const dx = wx - probe.wx;
  const dz = (wz - probe.wz) * (wz < 0 ? 0.72 : 1.0);
  return (
    probe.strength *
    0.88 *
    Math.exp(-0.5 * ((dx / 185) ** 2 + (dz / 165) ** 2))
  );
}

export function evaluateBlockElevation(
  wx: number,
  wz: number,
  timeSec: number,
  probe?: PointerProbeState | null,
): BlockElevation {
  const baseField = Math.max(0, evaluateBaseTerrainField(wx, wz, timeSec));
  const probeBoost = computePointerProbeBoost(wx, wz, probe);
  const combined = clamp(
    Math.max(baseField, baseField * 0.55 + probeBoost),
    0,
    1,
  );

  if (combined < RELIEF_ELEVATION_THRESHOLD) {
    return {
      hNorm: 0,
      levelCount: 0,
      worldH: 0,
      shadowDx: 0,
      shadowDz: 0,
      shadowAlpha: 0,
    };
  }

  const hNorm = clamp(
    (combined - RELIEF_ELEVATION_THRESHOLD) /
      (0.94 - RELIEF_ELEVATION_THRESHOLD),
    0.02,
    1,
  );
  const levelCount = clamp(Math.ceil(hNorm * 6), 1, 6) as 1 | 2 | 3 | 4 | 5 | 6;
  const worldH = Math.max(8, hNorm * RELIEF_MAX_WORLD_HEIGHT);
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
): 'left' | 'right' | 'none' {
  if (wx0 > 0) return 'left';
  if (wx1 < 0) return 'right';
  return 'none';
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

export function resetCoverInSession(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
): void {
  const s = getSafeSessionStorage(storage);
  if (!s) return;
  try {
    s.removeItem(KINETIC_COVER_SESSION_KEY);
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
      const coverParam = params.get('cover')?.trim();
      if (coverParam === '1') return true;
      if (coverParam === '0') return false;
    } catch {
      // Ignore query parse failures
    }
  }
  return !hasEnteredWorkbenchInSession(opts?.storage);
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
