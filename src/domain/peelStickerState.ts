import type { AppLocale } from './i18n';

export const PEEL_SESSION_STORAGE_KEY = 'fieldnotes_peel_entered_v1';
export const PEEL_COMMIT_THRESHOLD = 0.55;
export const PEEL_HOVER_PROGRESS = 0.11;
export const CLICK_DRAG_SLOP_PX = 8;

export const STICKER_BASE_WIDTH = 660;
export const STICKER_BASE_HEIGHT = 272;
export const STICKER_OUTER_RADIUS = 42;
export const STICKER_BORDER_WIDTH = 19;
export const STICKER_INNER_RADIUS = 26;

export type PeelRenderMode = 'webgl2' | 'fallback';
export type PeelPhase = 'idle' | 'hover' | 'peeling' | 'entering';
export type StickerCornerId =
  | 'top-left'
  | 'top-right'
  | 'bottom-right'
  | 'bottom-left';

export interface Vec2 {
  x: number;
  y: number;
}

export interface PeelMachineState {
  phase: PeelPhase;
  progress: number;
  targetProgress: number;
  velocity: number;
  normal: Vec2;
  targetNormal: Vec2;
  activeCorner: StickerCornerId | null;
  pointerLocal: Vec2;
  hoverAmount: number;
  flyOffset: Vec2;
  coverOpacity: number;
  stickerOpacity: number;
  reducedMotion: boolean;
  completed: boolean;
}

export interface PeelDragContext {
  startPoint: Vec2;
  startProgress: number;
  anchorNormal: Vec2;
  maxDistance: number;
  fromCornerHotspot: boolean;
  hasLockedDirection: boolean;
}

export interface StickerResponsiveLayout {
  width: number;
  height: number;
  scale: number;
  centerX: number;
  centerY: number;
}

export interface CornerHotspotMatch {
  corner: StickerCornerId;
  normal: Vec2;
  proximity: number;
}

export interface FallbackPeelCssGeometry {
  frontClipPath: string;
  flapClipPath: string;
  flapMatrixCss: string;
  showFlap: boolean;
  sFold: number;
}

export interface PeelCoverCopy {
  topLeftMeta: string;
  topRightMetaWebgl2: string;
  topRightMetaFallback: string;
  badgeTopLeft: string;
  badgeTopRight: string;
  badgeSubtitle: string;
  bottomHint: string;
  stickerAriaLabel: string;
  returnToCoverLabel: string;
}

const DEFAULT_INWARD_NORMAL: Vec2 = normalizeVec2({ x: -0.76, y: -0.65 });

export function getPeelCoverCopy(locale: AppLocale): PeelCoverCopy {
  const isEn = locale === 'en';
  return {
    topLeftMeta: '• FIELDNOTES · RESEARCH WORKBENCH',
    topRightMetaWebgl2: 'Sheet & Biro · WebGL 2 Peel',
    topRightMetaFallback: 'Sheet & Biro',
    badgeTopLeft: '01–04 WORKBENCH',
    badgeTopRight: 'KNOWLEDGE GRAPH',
    badgeSubtitle: isEn
      ? 'Cross-Source Evidence · Ontology · Knowledge Graph · Deliverables'
      : '跨文献实证线索 · 本体框架 · 知识图谱 · 综合成果',
    bottomHint: isEn
      ? 'Drag a corner to peel, or click to enter FieldNotes'
      : '拖拽边角撕开，或点击进入 FieldNotes',
    stickerAriaLabel: isEn
      ? 'FieldNotes die-cut sticker cover — drag a corner to peel, or click, press Enter or Space to enter workbench'
      : 'FieldNotes 模切贴纸封面 — 拖拽边角撕开，或点击、按回车与空格键进入工作台',
    returnToCoverLabel: isEn
      ? 'Return to FieldNotes sticker cover'
      : '返回 FieldNotes 贴纸封面',
  };
}

export function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0 || 1), 0, 1);
  return t * t * (3 - 2 * t);
}

export function dotVec2(a: Vec2, b: Vec2): number {
  return a.x * b.x + a.y * b.y;
}

export function normalizeVec2(v: Vec2, fallback: Vec2 = { x: -0.76, y: -0.65 }): Vec2 {
  const len = Math.hypot(v.x, v.y);
  if (!Number.isFinite(len) || len < 1e-6) {
    const fbLen = Math.hypot(fallback.x, fallback.y) || 1;
    return { x: fallback.x / fbLen, y: fallback.y / fbLen };
  }
  return { x: v.x / len, y: v.y / len };
}

export function getCornerInwardNormal(corner: StickerCornerId): Vec2 {
  switch (corner) {
    case 'top-left':
      return normalizeVec2({ x: 0.76, y: 0.65 });
    case 'top-right':
      return normalizeVec2({ x: -0.76, y: 0.65 });
    case 'bottom-right':
      return normalizeVec2({ x: -0.76, y: -0.65 });
    case 'bottom-left':
      return normalizeVec2({ x: 0.76, y: -0.65 });
  }
}

export function getNearestCornerForPoint(localPoint: Vec2): StickerCornerId {
  if (localPoint.x >= 0) {
    return localPoint.y >= 0 ? 'bottom-right' : 'top-right';
  }
  return localPoint.y >= 0 ? 'bottom-left' : 'top-left';
}

export function computeResponsiveStickerLayout(
  viewportWidth: number,
  viewportHeight: number,
): StickerResponsiveLayout {
  const safeW = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
  const safeH = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 800;

  const scaleX = (safeW - 72) / STICKER_BASE_WIDTH;
  const scaleY = (safeH - 196) / STICKER_BASE_HEIGHT;
  const scale = clamp(Math.min(1, scaleX, scaleY), 0.42, 1);

  return {
    width: STICKER_BASE_WIDTH * scale,
    height: STICKER_BASE_HEIGHT * scale,
    scale,
    centerX: safeW * 0.5,
    centerY: safeH * 0.485,
  };
}

export function detectCornerHotspot(
  localPoint: Vec2,
  width = STICKER_BASE_WIDTH,
  height = STICKER_BASE_HEIGHT,
): CornerHotspotMatch | null {
  const halfW = width * 0.5;
  const halfH = height * 0.5;
  if (Math.abs(localPoint.x) > halfW + 28 || Math.abs(localPoint.y) > halfH + 28) {
    return null;
  }

  const cornerZoneX = width * 0.28;
  const cornerZoneY = height * 0.42;
  const inCornerZone =
    Math.abs(localPoint.x) >= halfW - cornerZoneX &&
    Math.abs(localPoint.y) >= halfH - cornerZoneY;
  const nearOuterRim =
    Math.abs(localPoint.x) >= halfW - 24 ||
    Math.abs(localPoint.y) >= halfH - 20;

  if (!inCornerZone && !nearOuterRim) {
    return null;
  }

  const corner = getNearestCornerForPoint(localPoint);
  const cornerX = corner.includes('right') ? halfW : -halfW;
  const cornerY = corner.includes('bottom') ? halfH : -halfH;
  const distToCorner = Math.hypot(localPoint.x - cornerX, localPoint.y - cornerY);
  const maxZoneDist = Math.hypot(cornerZoneX, cornerZoneY) || 1;
  const proximity = inCornerZone
    ? clamp(1 - distToCorner / (maxZoneDist * 1.15), 0.25, 1)
    : 0.3;

  return {
    corner,
    normal: getCornerInwardNormal(corner),
    proximity,
  };
}

export function computeStickerSpanAlongNormal(
  normal: Vec2,
  width = STICKER_BASE_WIDTH,
  height = STICKER_BASE_HEIGHT,
): { sMin: number; sMax: number; span: number } {
  const n = normalizeVec2(normal);
  const sMax = 0.5 * (Math.abs(n.x) * width + Math.abs(n.y) * height);
  const sMin = -sMax;
  return {
    sMin,
    sMax,
    span: Math.max(1, sMax - sMin),
  };
}

export function computeCurlRadius(progress: number, scale = 1): number {
  return (14 + 32 * smoothstep(0, 0.38, progress)) * scale;
}

export function createInitialPeelState(opts?: {
  reducedMotion?: boolean;
}): PeelMachineState {
  return {
    phase: 'idle',
    progress: 0,
    targetProgress: 0,
    velocity: 0,
    normal: { ...DEFAULT_INWARD_NORMAL },
    targetNormal: { ...DEFAULT_INWARD_NORMAL },
    activeCorner: null,
    pointerLocal: { x: 0, y: 0 },
    hoverAmount: 0,
    flyOffset: { x: 0, y: 0 },
    coverOpacity: 1,
    stickerOpacity: 1,
    reducedMotion: Boolean(opts?.reducedMotion),
    completed: false,
  };
}

export function applyPointerHover(
  state: PeelMachineState,
  localPoint: Vec2,
  insideSticker: boolean,
): PeelMachineState {
  if (state.phase === 'peeling' || state.phase === 'entering') {
    return state;
  }

  const hotspot = detectCornerHotspot(localPoint);
  const pointerActive = insideSticker || hotspot !== null;
  const hoverAmount = pointerActive ? 1 : 0;

  if (hotspot && !state.reducedMotion) {
    const settleNormal =
      state.progress <= 0.01 ? hotspot.normal : state.normal;
    return {
      ...state,
      phase: 'hover',
      pointerLocal: { ...localPoint },
      hoverAmount,
      activeCorner: hotspot.corner,
      normal: settleNormal,
      targetNormal: hotspot.normal,
      targetProgress: PEEL_HOVER_PROGRESS,
    };
  }

  return {
    ...state,
    phase: state.progress > 0.01 ? 'hover' : 'idle',
    pointerLocal: { ...localPoint },
    hoverAmount,
    activeCorner: null,
    targetProgress: 0,
  };
}

export function applyPointerLeave(state: PeelMachineState): PeelMachineState {
  if (state.phase === 'peeling' || state.phase === 'entering') {
    return state;
  }
  return {
    ...state,
    phase: 'idle',
    hoverAmount: 0,
    activeCorner: null,
    targetProgress: 0,
  };
}

export function beginPeelDrag(
  state: PeelMachineState,
  startLocalPoint: Vec2,
): { state: PeelMachineState; dragCtx: PeelDragContext } {
  if (state.phase === 'entering') {
    const anchorNormal = state.normal;
    return {
      state,
      dragCtx: {
        startPoint: { ...startLocalPoint },
        startProgress: state.progress,
        anchorNormal,
        maxDistance: 0,
        fromCornerHotspot: false,
        hasLockedDirection: true,
      },
    };
  }

  const hotspot = detectCornerHotspot(startLocalPoint);
  const nearestCorner = hotspot?.corner ?? getNearestCornerForPoint(startLocalPoint);
  const anchorNormal = hotspot?.normal ?? getCornerInwardNormal(nearestCorner);
  const nextNormal = state.progress > 0.01 ? state.normal : anchorNormal;

  return {
    state: {
      ...state,
      phase: 'peeling',
      activeCorner: hotspot?.corner ?? state.activeCorner ?? nearestCorner,
      pointerLocal: { ...startLocalPoint },
      hoverAmount: 1,
      normal: nextNormal,
      targetNormal: anchorNormal,
      velocity: 0,
    },
    dragCtx: {
      startPoint: { ...startLocalPoint },
      startProgress: state.progress,
      anchorNormal,
      maxDistance: 0,
      fromCornerHotspot: Boolean(hotspot),
      hasLockedDirection: Boolean(hotspot),
    },
  };
}

export function commitPeelEntry(state: PeelMachineState): PeelMachineState {
  if (state.reducedMotion) {
    return {
      ...state,
      phase: 'entering',
      progress: 0,
      targetProgress: 0,
      velocity: 0,
      activeCorner: null,
      hoverAmount: 0,
    };
  }

  const entryNormal = normalizeVec2(state.normal, DEFAULT_INWARD_NORMAL);
  return {
    ...state,
    phase: 'entering',
    normal: entryNormal,
    targetNormal: entryNormal,
    targetProgress: 1.18,
    velocity: 0,
    activeCorner: null,
    hoverAmount: 0,
  };
}

export function triggerDirectPeelEntry(
  state: PeelMachineState,
  preferredCorner: StickerCornerId = 'bottom-right',
): PeelMachineState {
  if (state.phase === 'entering') {
    return state;
  }
  const dir =
    state.progress > 0.01
      ? state.normal
      : getCornerInwardNormal(preferredCorner);

  return commitPeelEntry({
    ...state,
    normal: dir,
    targetNormal: dir,
    activeCorner: preferredCorner,
  });
}

export function updatePeelDrag(
  state: PeelMachineState,
  dragCtx: PeelDragContext,
  currentLocalPoint: Vec2,
): PeelMachineState {
  if (state.phase === 'entering') {
    return state;
  }

  const delta: Vec2 = {
    x: currentLocalPoint.x - dragCtx.startPoint.x,
    y: currentLocalPoint.y - dragCtx.startPoint.y,
  };
  const dist = Math.hypot(delta.x, delta.y);
  dragCtx.maxDistance = Math.max(dragCtx.maxDistance, dist);

  let nextNormal = state.normal;
  if (dist >= 6) {
    const dragDir = normalizeVec2(delta, dragCtx.anchorNormal);
    if (!dragCtx.hasLockedDirection) {
      // Starting away from a corner: allow whichever inward/natural direction user drags first
      if (dotVec2(dragDir, dragCtx.anchorNormal) > 0.1) {
        nextNormal = normalizeVec2({
          x: dragCtx.anchorNormal.x * 0.45 + dragDir.x * 0.55,
          y: dragCtx.anchorNormal.y * 0.45 + dragDir.y * 0.55,
        });
      } else {
        dragCtx.anchorNormal = dragDir;
        nextNormal = dragDir;
      }
      dragCtx.hasLockedDirection = true;
    } else if (dotVec2(dragDir, dragCtx.anchorNormal) > 0.1) {
      nextNormal = normalizeVec2({
        x: dragCtx.anchorNormal.x * 0.45 + dragDir.x * 0.55,
        y: dragCtx.anchorNormal.y * 0.45 + dragDir.y * 0.55,
      });
    } else {
      nextNormal = dragCtx.anchorNormal;
    }
  }

  const projectedDrag = Math.max(0, dotVec2(delta, nextNormal));
  const { span } = computeStickerSpanAlongNormal(nextNormal);
  const nextProgress = clamp(
    dragCtx.startProgress + projectedDrag / (1.08 * span),
    0,
    1.2,
  );

  const updatedState: PeelMachineState = {
    ...state,
    phase: 'peeling',
    pointerLocal: { ...currentLocalPoint },
    hoverAmount: 1,
    normal: nextNormal,
    targetNormal: nextNormal,
    progress: nextProgress,
    targetProgress: nextProgress,
    velocity: 0,
  };

  if (nextProgress >= PEEL_COMMIT_THRESHOLD) {
    return commitPeelEntry(updatedState);
  }
  return updatedState;
}

export function endPeelDrag(
  state: PeelMachineState,
  dragCtx: PeelDragContext,
): PeelMachineState {
  if (state.phase === 'entering') {
    return state;
  }

  if (dragCtx.maxDistance < CLICK_DRAG_SLOP_PX) {
    return triggerDirectPeelEntry(state, state.activeCorner ?? 'bottom-right');
  }

  if (state.progress >= PEEL_COMMIT_THRESHOLD) {
    return commitPeelEntry(state);
  }

  return {
    ...state,
    phase: 'idle',
    activeCorner: null,
    targetProgress: 0,
  };
}

export function stepPeelPhysics(
  state: PeelMachineState,
  dtSec: number,
): PeelMachineState {
  if (state.completed) {
    return state;
  }

  const dt = clamp(dtSec, 0.001, 0.05);
  const normalBlend = 1 - Math.exp(-dt * 14);
  const nextNormal = normalizeVec2({
    x: state.normal.x + (state.targetNormal.x - state.normal.x) * normalBlend,
    y: state.normal.y + (state.targetNormal.y - state.normal.y) * normalBlend,
  });

  if (state.phase === 'entering') {
    if (state.reducedMotion) {
      const nextCoverOpacity = Math.max(0, state.coverOpacity - dt * 5.2);
      const completed = nextCoverOpacity <= 0.01;
      return {
        ...state,
        normal: nextNormal,
        progress: 0,
        targetProgress: 0,
        velocity: 0,
        coverOpacity: completed ? 0 : nextCoverOpacity,
        stickerOpacity: completed ? 0 : nextCoverOpacity,
        completed,
      };
    }

    const progressFollow = 1 - Math.exp(-dt * 8.5);
    const nextProgress = clamp(
      state.progress + (1.22 - state.progress) * progressFollow,
      0,
      1.22,
    );

    const flyRate = smoothstep(0.42, 0.9, nextProgress);
    const nextFlyOffset: Vec2 = {
      x: state.flyOffset.x + nextNormal.x * 680 * flyRate * dt,
      y:
        state.flyOffset.y +
        (nextNormal.y * 680 - 110) * flyRate * dt,
    };

    const nextStickerOpacity =
      nextProgress > 0.72
        ? Math.max(0, state.stickerOpacity - dt * 3.9)
        : state.stickerOpacity;

    const coverFadeRate = nextProgress > 0.68 ? 3.8 : 1.15;
    const nextCoverOpacity = Math.max(
      0,
      state.coverOpacity - dt * coverFadeRate,
    );

    const completed = nextCoverOpacity <= 0.01 && nextProgress >= 0.98;
    return {
      ...state,
      normal: nextNormal,
      progress: nextProgress,
      velocity: 0,
      flyOffset: nextFlyOffset,
      stickerOpacity: completed ? 0 : nextStickerOpacity,
      coverOpacity: completed ? 0 : nextCoverOpacity,
      completed,
    };
  }

  if (state.phase === 'peeling') {
    return {
      ...state,
      normal: nextNormal,
    };
  }

  // Spring integration for idle / hover micro-lift & rebound
  const stiffness = 220;
  const damping = 25;
  const accel =
    stiffness * (state.targetProgress - state.progress) -
    damping * state.velocity;
  const nextVelocity = state.velocity + accel * dt;
  const rawProgress = state.progress + nextVelocity * dt;
  const nextProgress = Math.max(0, rawProgress);

  const settled =
    state.targetProgress === 0 &&
    nextProgress < 0.002 &&
    Math.abs(nextVelocity) < 0.01;

  if (settled) {
    return {
      ...state,
      phase: 'idle',
      progress: 0,
      velocity: 0,
      normal: nextNormal,
    };
  }

  return {
    ...state,
    normal: nextNormal,
    progress: nextProgress,
    velocity: nextProgress === 0 && rawProgress < 0 ? 0 : nextVelocity,
  };
}

function clipPolygonHalfPlane(
  poly: ReadonlyArray<Vec2>,
  keepFn: (p: Vec2) => number,
): Vec2[] {
  if (poly.length === 0) return [];
  const out: Vec2[] = [];
  for (let i = 0; i < poly.length; i += 1) {
    const curr = poly[i]!;
    const prev = poly[(i + poly.length - 1) % poly.length]!;
    const dCurr = keepFn(curr);
    const dPrev = keepFn(prev);
    const currInside = dCurr >= -1e-6;
    const prevInside = dPrev >= -1e-6;

    if (currInside) {
      if (!prevInside) {
        const denom = dPrev - dCurr;
        const t = Math.abs(denom) < 1e-9 ? 0.5 : dPrev / denom;
        out.push({
          x: prev.x + t * (curr.x - prev.x),
          y: prev.y + t * (curr.y - prev.y),
        });
      }
      out.push(curr);
    } else if (prevInside) {
      const denom = dPrev - dCurr;
      const t = Math.abs(denom) < 1e-9 ? 0.5 : dPrev / denom;
      out.push({
        x: prev.x + t * (curr.x - prev.x),
        y: prev.y + t * (curr.y - prev.y),
      });
    }
  }
  return out;
}

function formatPolygonPct(
  poly: ReadonlyArray<Vec2>,
  width: number,
  height: number,
): string {
  if (poly.length < 3) {
    return 'polygon(0% 0%, 0% 0%, 0% 0%)';
  }
  const halfW = width * 0.5;
  const halfH = height * 0.5;
  const pts = poly.map((p) => {
    const px = clamp(((p.x + halfW) / width) * 100, -10, 110);
    const py = clamp(((p.y + halfH) / height) * 100, -10, 110);
    return `${px.toFixed(2)}% ${py.toFixed(2)}%`;
  });
  return `polygon(${pts.join(', ')})`;
}

export function computeFallbackPeelCssGeometry(
  state: Pick<PeelMachineState, 'progress' | 'normal'>,
  width = STICKER_BASE_WIDTH,
  height = STICKER_BASE_HEIGHT,
): FallbackPeelCssGeometry {
  const n = normalizeVec2(state.normal, DEFAULT_INWARD_NORMAL);
  const { sMin, span } = computeStickerSpanAlongNormal(n, width, height);
  const sFold = sMin + state.progress * span;

  if (state.progress <= 0.002) {
    return {
      frontClipPath: 'polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%)',
      flapClipPath: 'polygon(0% 0%, 0% 0%, 0% 0%)',
      flapMatrixCss: 'matrix(1, 0, 0, 1, 0, 0)',
      showFlap: false,
      sFold,
    };
  }

  const halfW = width * 0.5;
  const halfH = height * 0.5;
  const box: Vec2[] = [
    { x: -halfW, y: -halfH },
    { x: halfW, y: -halfH },
    { x: halfW, y: halfH },
    { x: -halfW, y: halfH },
  ];

  const frontPoly = clipPolygonHalfPlane(box, (p) => dotVec2(p, n) - sFold);
  const flapPoly = clipPolygonHalfPlane(box, (p) => sFold - dotVec2(p, n));

  const centerDotN = halfW * n.x + halfH * n.y;
  const k = 2 * (centerDotN + sFold);
  const a = 1 - 2 * n.x * n.x;
  const b = -2 * n.x * n.y;
  const c = -2 * n.x * n.y;
  const d = 1 - 2 * n.y * n.y;
  const tx = k * n.x;
  const ty = k * n.y;

  return {
    frontClipPath: formatPolygonPct(frontPoly, width, height),
    flapClipPath: formatPolygonPct(flapPoly, width, height),
    flapMatrixCss: `matrix(${a.toFixed(5)}, ${b.toFixed(5)}, ${c.toFixed(5)}, ${d.toFixed(5)}, ${tx.toFixed(2)}, ${ty.toFixed(2)})`,
    showFlap: flapPoly.length >= 3,
    sFold,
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
    return s.getItem(PEEL_SESSION_STORAGE_KEY) === '1';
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
    s.setItem(PEEL_SESSION_STORAGE_KEY, '1');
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
    s.removeItem(PEEL_SESSION_STORAGE_KEY);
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
    return Boolean(target.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}
