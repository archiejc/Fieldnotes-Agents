import type { GraphNodeLayoutEntry } from './apiTypes';
import { case04TemplateId } from './case04Ids';
import type { CanonicalGraphNode, DerivedGraphEdge } from './workspace';

export interface GraphLayoutChangePayload {
  entries: GraphNodeLayoutEntry[];
  resetAll?: boolean;
  onlyIfUnset?: boolean;
  immediate?: boolean;
}
import { computeAntiOverlapLayout, computeGraphNodeMetrics, type NodeCoord, type NodeMetric } from './graphLayout';

export type GraphArrangeMode = 'relation' | 'category';

export interface NodeBox {
  halfW: number;
  topH: number;
  bottomH: number;
  cyOff: number;
  halfH: number;
  width: number;
  height: number;
}

export interface DragNudgeState {
  /** Tracks last horizontal push sign per node to avoid left/right flip jitter near centerlines. */
  lastSignX: Map<string, 1 | -1>;
  /** Tracks last vertical push sign per node to avoid top/bottom flip jitter near centerlines. */
  lastSignY?: Map<string, 1 | -1>;
  /** Tracks last dominant push axis per node to avoid single-pixel X/Y axis flicker at exact center overlap. */
  lastAxis?: Map<string, 'x' | 'y'>;
  /** Tracks locked entry axis ('x' horizontal approach vs 'y' vertical approach) for smooth 2D envelope detour. */
  entryAxis?: Map<string, 'x' | 'y'>;
  /** Tracks previous-frame position per deflected Ring-1/Ring-2 node for smooth frame-to-frame continuity. */
  prevPos?: Map<string, NodeCoord>;
  /** Tracks locked horizontal escape side when a Ring-2 node smoothly glides out of a vertical column pinch. */
  exitDir?: Map<string, 1 | -1>;
  /** Tracks previous-frame dragged node coordinate for Lipschitz pointer-scaled return convergence. */
  prevDragPos?: NodeCoord;
}

export interface TwoRingNudgeResult {
  coords: Map<string, NodeCoord>;
  ring1Ids: Set<string>;
  ring2Ids: Set<string>;
  movedIds: Set<string>;
  /** True when at least one exited pass-through node is still smoothly gliding back toward its home snapshot. */
  hasSettlingNodes?: boolean;
}

export interface ArrangeResult {
  coords: Map<string, NodeCoord>;
  movedCount: number;
  pinnedCount: number;
}

export interface FullGraphCoordResolution {
  coords: Map<string, NodeCoord>;
  hasUserLayout: boolean;
  newlyPlacedIds: string[];
}

const DEFAULT_PAD_X = 12;
const DEFAULT_PAD_Y = 10;
const FLIP_DEADZONE_X = 14;
const FLIP_DEADZONE_Y = 10;

export const FIXED_COORDS_COMPAT: Record<string, NodeCoord> = {
  'node-lin': { x: 150, y: 100 },
  'node-east-alley': { x: 470, y: 100 },
  'node-south-street': { x: 150, y: 315 },
  'node-lamp-07': { x: 470, y: 265 },
  'node-wo-612': { x: 790, y: 105 },
  'node-blackout': { x: 790, y: 320 },
  'node-relay-r04': { x: 470, y: 430 },
};

const CANVAS_MIN_X = 104;
const CANVAS_MAX_X = 836;
const CANVAS_MIN_Y = 46;
const CANVAS_MAX_Y = 454;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function round1(v: number): number {
  const r = Math.round(v * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
}

function hashPair(a: string, b: string): number {
  const s = `${a}\u0000${b}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 0xffffffff;
}

function estimateLabelPixelWidth(name: string, maxChars = 18): number {
  const trimmed = name.trim();
  const shown = trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1)}…` : trimmed;
  let w = 0;
  for (let i = 0; i < shown.length; i += 1) {
    const code = shown.charCodeAt(i);
    if (code >= 0x2e80) w += 11.4;
    else if (code >= 0x41 && code <= 0x5a) w += 7.2;
    else w += 6.2;
  }
  return clamp(Math.ceil(w) + 10, 40, 176);
}

/**
 * Computes the actual visual footprint (circle + rendered label below it) around a node's center (x, y).
 * Used for both collision avoidance and the tightened SVG pointer hit-box.
 */
export function estimateNodeFootprint(
  node: Pick<CanonicalGraphNode, 'name'>,
  radius = 12,
): NodeBox {
  const r = Math.max(9, Math.min(22, radius));
  const labelW = estimateLabelPixelWidth(node.name ?? '', 18);
  const halfW = Math.ceil(Math.max(r + 8, labelW / 2));
  const topH = Math.ceil(r + 7);
  const bottomH = Math.ceil(r + 24);
  const height = topH + bottomH;
  const width = halfW * 2;
  const cyOff = (bottomH - topH) / 2;
  const halfH = height / 2;
  return { halfW, topH, bottomH, cyOff, halfH, width, height };
}

export function buildNodeBoxes(
  nodes: ReadonlyArray<CanonicalGraphNode>,
  metrics?: ReadonlyMap<string, NodeMetric>,
): Map<string, NodeBox> {
  const boxes = new Map<string, NodeBox>();
  for (const n of nodes) {
    const r = metrics?.get(n.id)?.radius ?? 12;
    boxes.set(n.id, estimateNodeFootprint(n, r));
  }
  return boxes;
}

export function boxesOverlap(
  ax: number,
  ay: number,
  boxA: NodeBox,
  bx: number,
  by: number,
  boxB: NodeBox,
  padX = DEFAULT_PAD_X,
  padY = DEFAULT_PAD_Y,
): boolean {
  const dx = Math.abs(ax - bx);
  const dy = Math.abs((ay + boxA.cyOff) - (by + boxB.cyOff));
  return dx < boxA.halfW + boxB.halfW + padX - 0.01 && dy < boxA.halfH + boxB.halfH + padY - 0.01;
}

function resolvePushOut(
  moverX: number,
  moverY: number,
  moverBox: NodeBox,
  anchorX: number,
  anchorY: number,
  anchorBox: NodeBox,
  moverId: string,
  anchorId: string,
  padX: number,
  padY: number,
  dragState?: DragNudgeState,
  preferredSideX?: 1 | -1,
  moveAxisHint?: 'x' | 'y',
): NodeCoord | null {
  const minDx = moverBox.halfW + anchorBox.halfW + padX;
  const minDy = moverBox.halfH + anchorBox.halfH + padY;
  const rawDx = moverX - anchorX;
  const rawDy = (moverY + moverBox.cyOff) - (anchorY + anchorBox.cyOff);
  const absDx = Math.abs(rawDx);
  const absDy = Math.abs(rawDy);
  if (absDx >= minDx - 0.01 || absDy >= minDy - 0.01) return null;

  const pairKey = `${anchorId}->${moverId}`;

  // Coincident centers with no active drag trajectory: deterministic radial push out
  const hasActiveHistory = Boolean(dragState?.entryAxis?.has(pairKey) || dragState?.prevPos?.has(moverId));
  if (Math.hypot(rawDx, rawDy) < 1e-2 && !hasActiveHistory) {
    const angle = hashPair(anchorId, moverId) * Math.PI * 2;
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    const tx = Math.abs(ux) > 1e-4 ? minDx / Math.abs(ux) : Infinity;
    const ty = Math.abs(uy) > 1e-4 ? minDy / Math.abs(uy) : Infinity;
    const scale = Math.min(tx, ty) + 0.5;
    return { x: round1(anchorX + ux * scale), y: round1(anchorY + uy * scale) };
  }

  const u = rawDx / minDx;
  const v = rawDy / minDy;
  const absU = Math.abs(u);
  const absV = Math.abs(v);

  // Lock entry axis per (anchor -> mover) pair on first contact so sweeping through center
  // (dy=0 or dx=0) or near diagonals smoothly detours along one continuous 2D envelope arc
  // without inheriting a stale axis when a node transitions between Ring-2 and Ring-1.
  // When entering near an edge (max(|u|,|v|) >= 0.72), the crossed edge determines the axis;
  // when starting deep inside a box, prefer the actual pointer movement axis so a vertical drag
  // never gets locked into horizontal bulldozer mode (or vice versa).
  let entryAxis = dragState?.entryAxis?.get(pairKey);
  if (!entryAxis) {
    if (Math.max(absU, absV) >= 0.72) {
      entryAxis = absV >= absU ? 'y' : 'x';
    } else if (moveAxisHint) {
      entryAxis = moveAxisHint;
    } else {
      entryAxis = absV >= absU ? 'y' : 'x';
    }
    dragState?.entryAxis?.set(pairKey, entryAxis);
  } else if (moveAxisHint && entryAxis !== moveAxisHint && Math.max(absU, absV) < 0.35) {
    // Deep-start refinement: if the drag started directly on top of a node before any pointer
    // velocity existed, align the axis to the first real pointer movement direction while still
    // near center (only a few px away on the flank).
    entryAxis = moveAxisHint;
    dragState?.entryAxis?.set(pairKey, entryAxis);
  }

  const prevPt = dragState?.prevPos?.get(moverId);

  let signX = dragState?.lastSignX.get(pairKey);
  if (!signX) {
    if (prevPt && Math.abs(prevPt.x - anchorX) >= 8) {
      signX = prevPt.x >= anchorX ? 1 : -1;
    } else if (preferredSideX && absDx < FLIP_DEADZONE_X * 2) {
      signX = preferredSideX;
    } else if (absDx >= FLIP_DEADZONE_X) {
      signX = rawDx >= 0 ? 1 : -1;
    } else if (preferredSideX) {
      signX = preferredSideX;
    } else {
      signX = hashPair(anchorId, moverId) >= 0.5 ? 1 : -1;
    }
    dragState?.lastSignX.set(pairKey, signX);
  }

  let signY = dragState?.lastSignY?.get(pairKey);
  if (!signY) {
    if (prevPt && Math.abs((prevPt.y + moverBox.cyOff) - (anchorY + anchorBox.cyOff)) >= 8) {
      signY = (prevPt.y + moverBox.cyOff) >= (anchorY + anchorBox.cyOff) ? 1 : -1;
    } else if (absDy >= FLIP_DEADZONE_Y) {
      signY = rawDy >= 0 ? 1 : -1;
    } else if (absDy >= 1e-3) {
      signY = rawDy >= 0 ? 1 : -1;
    } else {
      signY = hashPair(moverId, anchorId) >= 0.5 ? 1 : -1;
    }
    dragState?.lastSignY?.set(pairKey, signY);
  }

  if (entryAxis === 'y') {
    // Vertical pass: smoothly glide laterally to flank `signX` as |v| enters [0, alphaY],
    // sweep smoothly across v = 0 along the flank uOut = signX, then glide smoothly back to u as |v| -> 1.
    const alphaY = 0.45;
    let uOut: number;
    let vOut: number;
    if (absV >= alphaY) {
      const s = clamp((1 - absV) / (1 - alphaY), 0, 1);
      uOut = u + s * (signX - u);
      vOut = v >= 0 ? 1 : -1;
    } else {
      uOut = signX;
      vOut = v / alphaY;
    }
    const targetX = anchorX + uOut * (minDx + 0.5);
    const targetY = (anchorY + anchorBox.cyOff) + vOut * (minDy + 0.5) - moverBox.cyOff;
    return { x: round1(targetX), y: round1(targetY) };
  }

  // Horizontal pass: smoothly glide vertically to flank `signY` as |u| enters [0, alphaX],
  // sweep smoothly across u = 0 along the flank vOut = signY, then glide smoothly back to v as |u| -> 1.
  const alphaX = 0.24;
  let uOut: number;
  let vOut: number;
  if (absU >= alphaX) {
    const s = clamp((1 - absU) / (1 - alphaX), 0, 1);
    vOut = v + s * (signY - v);
    uOut = u >= 0 ? 1 : -1;
  } else {
    vOut = signY;
    uOut = u / alphaX;
  }
  const targetX = anchorX + uOut * (minDx + 0.5);
  const targetY = (anchorY + anchorBox.cyOff) + vOut * (minDy + 0.5) - moverBox.cyOff;
  return { x: round1(targetX), y: round1(targetY) };
}

type ObstacleBox = { id: string; x: number; y: number; box: NodeBox };

function findContinuousLocalSpot(params: {
  anchorX: number;
  anchorY: number;
  snapPt: NodeCoord;
  prevPt?: NodeCoord;
  targetBox: NodeBox;
  obstacles: ReadonlyArray<ObstacleBox>;
  seedKey: string;
  padX: number;
  padY: number;
}): NodeCoord {
  const { anchorX, anchorY, snapPt, prevPt, targetBox, obstacles, seedKey, padX, padY } = params;
  const tightX = Math.min(padX, 5);
  const tightY = Math.min(padY, 5);

  const isClear = (cx: number, cy: number, px: number, py: number) =>
    !obstacles.some((o) => boxesOverlap(cx, cy, targetBox, o.x, o.y, o.box, px, py));

  if (isClear(anchorX, anchorY, padX, padY)) {
    return { x: round1(anchorX), y: round1(anchorY) };
  }

  const scoreCandidate = (cx: number, cy: number): number => {
    const dSnap = Math.hypot(cx - snapPt.x, cy - snapPt.y);
    const dAnchor = Math.hypot(cx - anchorX, cy - anchorY);
    if (prevPt) {
      const dPrev = Math.hypot(cx - prevPt.x, cy - prevPt.y);
      return dPrev * 3.0 + dSnap * 0.55 + dAnchor * 0.3;
    }
    return dSnap * 1.15 + dAnchor * 0.55;
  };

  // Continuity lock: if previous frame's displaced spot is still completely clear of all obstacles,
  // strongly prefer staying near it (or gently drifting toward anchor along clear local steps)
  // rather than flipping to the far side of the canvas on a 1px pointer move.
  if (prevPt && isClear(prevPt.x, prevPt.y, tightX, tightY)) {
    let bestX = round1(prevPt.x);
    let bestY = round1(prevPt.y);
    let bestScore = scoreCandidate(bestX, bestY);
    const dxToA = anchorX - prevPt.x;
    const dyToA = anchorY - prevPt.y;
    const distToA = Math.hypot(dxToA, dyToA);
    if (distToA > 0.5) {
      for (const step of [4, 10, 18]) {
        const frac = Math.min(1, step / distToA);
        const cx = round1(prevPt.x + dxToA * frac);
        const cy = round1(prevPt.y + dyToA * frac);
        if (isClear(cx, cy, tightX, tightY)) {
          const sc = scoreCandidate(cx, cy);
          if (sc < bestScore) {
            bestScore = sc;
            bestX = cx;
            bestY = cy;
          }
        }
      }
    }
    return { x: bestX, y: bestY };
  }

  const refX = prevPt ? prevPt.x : snapPt.x;
  const refY = prevPt ? prevPt.y : snapPt.y;

  // Pass 0 (Ultra-local continuity escape when prevPt is barely clipped):
  // Prefer a strictly overlap-free spot (>= 5px visual gap) within 28px of prevPt BEFORE
  // searching further away for full comfort padding, preventing sudden 100px+ jumps across gutters.
  if (prevPt) {
    let bestNear: { x: number; y: number; score: number } | null = null;
    const considerNear = (cx: number, cy: number) => {
      const rx = round1(cx);
      const ry = round1(cy);
      const dPrev = Math.hypot(rx - prevPt.x, ry - prevPt.y);
      if (dPrev > 28) return;
      if (!isClear(rx, ry, tightX, tightY)) return;
      const sc = dPrev * 1.4 + Math.hypot(rx - anchorX, ry - anchorY) * 1.1 + Math.hypot(rx - snapPt.x, ry - snapPt.y) * 0.25;
      if (bestNear === null || sc < bestNear.score) bestNear = { x: rx, y: ry, score: sc };
    };
    for (const obs of obstacles) {
      if (!boxesOverlap(prevPt.x, prevPt.y, targetBox, obs.x, obs.y, obs.box, tightX + 4, tightY + 4)) continue;
      const minDx = targetBox.halfW + obs.box.halfW + tightX + 0.6;
      const minDy = targetBox.halfH + obs.box.halfH + tightY + 0.6;
      const obsCy = obs.y + obs.box.cyOff;
      considerNear(obs.x - minDx, prevPt.y);
      considerNear(obs.x + minDx, prevPt.y);
      considerNear(prevPt.x, obsCy - minDy - targetBox.cyOff);
      considerNear(prevPt.x, obsCy + minDy - targetBox.cyOff);
      // Tangent slides along obstacle faces toward anchor
      const dirX = Math.sign(anchorX - prevPt.x) || 1;
      const dirY = Math.sign(anchorY - prevPt.y) || 1;
      for (const slide of [6, 12, 18]) {
        considerNear(prevPt.x + dirX * slide, obsCy - minDy - targetBox.cyOff);
        considerNear(prevPt.x + dirX * slide, obsCy + minDy - targetBox.cyOff);
        considerNear(obs.x - minDx, prevPt.y + dirY * slide);
        considerNear(obs.x + minDx, prevPt.y + dirY * slide);
      }
    }
    for (const rad of [2, 4, 7, 10, 14, 18, 24]) {
      for (let k = 0; k < 24; k += 1) {
        const a = (k / 24) * Math.PI * 2;
        considerNear(prevPt.x + Math.cos(a) * rad, prevPt.y + Math.sin(a) * rad);
      }
      if (bestNear !== null && rad >= 14) break;
    }
    const nearFound = bestNear as { x: number; y: number; score: number } | null;
    if (nearFound) return { x: nearFound.x, y: nearFound.y };
  }

  const searchLocal = (px: number, py: number, maxRadius: number): NodeCoord | null => {
    let best: { x: number; y: number; score: number } | null = null;
    const consider = (cx: number, cy: number) => {
      const rx = round1(cx);
      const ry = round1(cy);
      if (Math.hypot(rx - refX, ry - refY) > maxRadius + 24) return;
      if (!isClear(rx, ry, px, py)) return;
      const sc = scoreCandidate(rx, ry);
      if (best === null || sc < best.score) best = { x: rx, y: ry, score: sc };
    };

    // 1. Exact AABB boundary-tangent slides against nearby obstacles
    const ySeeds = prevPt ? [prevPt.y, snapPt.y, anchorY] : [snapPt.y, anchorY];
    const xSeeds = prevPt ? [prevPt.x, snapPt.x, anchorX] : [snapPt.x, anchorX];
    for (const obs of obstacles) {
      if (Math.hypot(obs.x - refX, obs.y - refY) > maxRadius + 160) continue;
      const minDx = targetBox.halfW + obs.box.halfW + px + 0.6;
      const minDy = targetBox.halfH + obs.box.halfH + py + 0.6;
      const obsCy = obs.y + obs.box.cyOff;
      const topY = obsCy - minDy - targetBox.cyOff;
      const botY = obsCy + minDy - targetBox.cyOff;
      const leftX = obs.x - minDx;
      const rightX = obs.x + minDx;
      for (const sy of ySeeds) {
        consider(leftX, sy);
        consider(rightX, sy);
      }
      for (const sx of xSeeds) {
        consider(sx, topY);
        consider(sx, botY);
      }
      consider(leftX, topY);
      consider(rightX, topY);
      consider(leftX, botY);
      consider(rightX, botY);
    }

    // 2. Fine local polar rings around ref (prevPt ?? snapPt)
    const baseAngle = hashPair(seedKey, 'local-spot') * Math.PI * 2;
    const radii = [12, 24, 38, 56, 78, 104, 134, 168, 206];
    const angleSteps = 24;
    for (const rad of radii) {
      if (rad > maxRadius) break;
      for (let k = 0; k < angleSteps; k += 1) {
        const a = baseAngle + (k / angleSteps) * Math.PI * 2;
        consider(refX + Math.cos(a) * rad, refY + Math.sin(a) * rad);
      }
      if (best !== null && rad >= 104) break;
    }

    const found = best as { x: number; y: number; score: number } | null;
    return found ? { x: found.x, y: found.y } : null;
  };

  // Tier A: local neighborhood with full comfort padding
  const localFull = searchLocal(padX, padY, 210);
  if (localFull) return localFull;

  // Tier B: local neighborhood with tight visual clearance (>= 5px gap, strictly 0 visual overlap)
  const localTight = searchLocal(tightX, tightY, 240);
  if (localTight) return localTight;

  // Tier C: continuity-scored expanding search from ref with tight clearance (last resort if 4-sided solid wall)
  const baseAngle = hashPair(seedKey, 'free-spot') * Math.PI * 2;
  const angleSteps = 24;
  const stepR = Math.max(20, Math.min(targetBox.halfW, targetBox.halfH) * 0.72);
  for (let ring = 1; ring <= 48; ring += 1) {
    const rad = ring * stepR;
    let best: { x: number; y: number; score: number } | null = null;
    for (let k = 0; k < angleSteps; k += 1) {
      const a = baseAngle + (k / angleSteps) * Math.PI * 2;
      const cx = round1(refX + Math.cos(a) * rad * 1.15);
      const cy = round1(refY + Math.sin(a) * rad * 0.9);
      if (!isClear(cx, cy, tightX, tightY)) continue;
      const sc = scoreCandidate(cx, cy);
      if (!best || sc < best.score) best = { x: cx, y: cy, score: sc };
    }
    if (best) return { x: best.x, y: best.y };
  }

  return { x: round1(refX + targetBox.width + tightX), y: round1(refY) };
}

/**
 * Computes a smooth horizontal pre-pinch glide when a Ring-2 node is compressed vertically
 * between a moving Ring-1 node and a stationary Ring-3+ (or pinned) obstacle in the same column.
 * As the vertical air gap narrows from `comfortSlack` to `pinchSlack`, the Ring-2 node glides
 * smoothly sideways (~4-6px per 1px pointer step) into the open adjacent gutter while remaining
 * strictly overlap-free on every single frame.
 */
function trySmoothVerticalCorridorGlide(params: {
  id: string;
  snapPt: NodeCoord;
  box: NodeBox;
  nearestR1: ObstacleBox;
  blockers: ReadonlyArray<ObstacleBox>;
  padX: number;
  padY: number;
  dragState?: DragNudgeState;
}): NodeCoord | null {
  const { id, snapPt, box, nearestR1, blockers, padX, padY, dragState } = params;
  const tightX = Math.min(padX, 5);
  const tightY = Math.min(padY, 5);

  const sameColX = Math.abs(snapPt.x - nearestR1.x) < box.halfW + nearestR1.box.halfW * 0.75;
  if (!sameColX) return null;

  const dyFromR1 = (snapPt.y + box.cyOff) - (nearestR1.y + nearestR1.box.cyOff);
  const pushSignY: 1 | -1 = dyFromR1 >= 0 ? 1 : -1;

  let wall: ObstacleBox | null = null;
  let bestWallDist = Infinity;
  for (const obs of blockers) {
    if (obs.id === nearestR1.id) continue;
    if (Math.abs(obs.x - snapPt.x) >= box.halfW + obs.box.halfW + tightX) continue;
    const obsDy = (obs.y + obs.box.cyOff) - (snapPt.y + box.cyOff);
    if (pushSignY > 0 ? obsDy <= 0 : obsDy >= 0) continue;
    const dist = Math.abs(obsDy);
    if (dist < bestWallDist) {
      bestWallDist = dist;
      wall = obs;
    }
  }
  if (!wall) return null;

  const topLim = pushSignY > 0 ? nearestR1.y + nearestR1.box.bottomH : wall.y + wall.box.bottomH;
  const botLim = pushSignY > 0 ? wall.y - wall.box.topH : nearestR1.y - nearestR1.box.topH;
  const airGap = botLim - topLim;
  const slack = airGap - box.height;
  const comfortSlack = 2 * padY + 12;
  const pinchSlack = 2 * tightY + 2;

  const isClear = (cx: number, cy: number) =>
    !blockers.some((o) => boxesOverlap(cx, cy, box, o.x, o.y, o.box, tightX, tightY));

  const midY = round1((topLim + botLim) / 2 - box.cyOff);

  if (slack >= comfortSlack) {
    const desiredY = pushSignY > 0
      ? Math.max(snapPt.y, topLim + padY + box.topH + 0.5)
      : Math.min(snapPt.y, botLim - padY - box.bottomH - 0.5);
    const clampedY = pushSignY > 0
      ? Math.min(desiredY, botLim - tightY - box.bottomH - 0.5)
      : Math.max(desiredY, topLim + tightY + box.topH + 0.5);
    if (isClear(snapPt.x, clampedY)) {
      return { x: round1(snapPt.x), y: round1(clampedY) };
    }
    return null;
  }

  const minClearDx = Math.max(nearestR1.box.halfW, wall.box.halfW) + box.halfW + tightX + 1;
  const maxScanDx = minClearDx + box.width + 72;
  const exitY = round1(clamp(midY, snapPt.y - 26, snapPt.y + 26));

  const findExitOnSide = (dir: 1 | -1): { x: number; y: number; dist: number } | null => {
    for (let dx = minClearDx; dx <= maxScanDx; dx += 4) {
      const candX = round1(snapPt.x + dir * dx);
      for (const candY of [exitY, snapPt.y, midY, exitY - 14, exitY + 14, exitY - 28, exitY + 28]) {
        if (!isClear(candX, candY)) continue;
        return { x: candX, y: round1(candY), dist: dx };
      }
    }
    return null;
  };

  const lockedDir = dragState?.exitDir?.get(id);
  let chosenDir: 1 | -1 | null = null;
  let chosenExit: { x: number; y: number; dist: number } | null = null;

  if (lockedDir !== undefined) {
    // Never flip across the column to the opposite side when lockedDir is temporarily clipped;
    // return null so the continuity-anchored local solver glides smoothly from prevPos instead.
    const lockedExit = findExitOnSide(lockedDir);
    if (!lockedExit) return null;
    chosenDir = lockedDir;
    chosenExit = lockedExit;
  } else {
    const leftExit = findExitOnSide(-1);
    const rightExit = findExitOnSide(1);
    const r1OffsetX = snapPt.x - nearestR1.x;
    if (Math.abs(r1OffsetX) >= 2 && leftExit && rightExit) {
      // Glide AWAY from Ring-1's lateral detour side so Ring-2 never walks into Ring-1's path
      chosenDir = r1OffsetX > 0 ? 1 : -1;
      chosenExit = chosenDir === -1 ? leftExit : rightExit;
    } else if (leftExit && rightExit) {
      if (Math.abs(leftExit.dist - rightExit.dist) > 2) {
        chosenDir = leftExit.dist < rightExit.dist ? -1 : 1;
      } else {
        chosenDir = hashPair(id, nearestR1.id) >= 0.5 ? 1 : -1;
      }
      chosenExit = chosenDir === -1 ? leftExit : rightExit;
    } else if (leftExit) {
      chosenDir = -1;
      chosenExit = leftExit;
    } else if (rightExit) {
      chosenDir = 1;
      chosenExit = rightExit;
    }
  }

  if (!chosenExit || !chosenDir) return null;
  dragState?.exitDir?.set(id, chosenDir);

  const t = clamp((comfortSlack - slack) / Math.max(1, comfortSlack - pinchSlack), 0, 1);
  const gx = round1(snapPt.x + t * (chosenExit.x - snapPt.x));
  const gy = t < 1 ? round1(midY + t * (chosenExit.y - midY)) : chosenExit.y;
  if (isClear(gx, gy)) {
    return { x: gx, y: gy };
  }
  if (t >= 0.65 && isClear(chosenExit.x, chosenExit.y)) {
    return { x: chosenExit.x, y: chosenExit.y };
  }
  return null;
}

/**
 * Advances a displaced node from its previous-frame position `prevPt` toward a valid `targetPt`
 * without exceeding `maxStep` (scaled to pointer movement) while guaranteeing strict non-overlap
 * against `obstacles`. Eliminates single-frame jumps when a node promotes from Ring-2 to Ring-1
 * or switches corridor-escape branches.
 */
function stepSmoothlyTowardTarget(params: {
  prevPt: NodeCoord;
  targetPt: NodeCoord;
  maxStep: number;
  targetBox: NodeBox;
  obstacles: ReadonlyArray<ObstacleBox>;
  seedKey: string;
  padX: number;
  padY: number;
}): { pt: NodeCoord; settling: boolean } {
  const { prevPt, targetPt, maxStep, targetBox, obstacles, seedKey, padX, padY } = params;
  const tightX = Math.min(padX, 5);
  const tightY = Math.min(padY, 5);
  const isClear = (cx: number, cy: number) =>
    !obstacles.some((o) => boxesOverlap(cx, cy, targetBox, o.x, o.y, o.box, tightX, tightY));

  const dist = Math.hypot(targetPt.x - prevPt.x, targetPt.y - prevPt.y);
  if (!Number.isFinite(maxStep) || dist <= maxStep) {
    return { pt: targetPt, settling: false };
  }

  for (const scale of [1, 0.75, 0.5, 0.25]) {
    const step = maxStep * scale;
    const frac = step / dist;
    const cx = round1(prevPt.x + (targetPt.x - prevPt.x) * frac);
    const cy = round1(prevPt.y + (targetPt.y - prevPt.y) * frac);
    if (isClear(cx, cy)) {
      return { pt: { x: cx, y: cy }, settling: true };
    }
  }

  if (isClear(prevPt.x, prevPt.y)) {
    let best: { x: number; y: number; distToTarget: number } | null = null;
    const prevDist = dist;
    const angleSteps = 16;
    for (const rad of [Math.min(maxStep, 12), Math.min(maxStep * 0.6, 7)]) {
      for (let k = 0; k < angleSteps; k += 1) {
        const a = (k / angleSteps) * Math.PI * 2;
        const cx = round1(prevPt.x + Math.cos(a) * rad);
        const cy = round1(prevPt.y + Math.sin(a) * rad);
        if (!isClear(cx, cy)) continue;
        const dT = Math.hypot(targetPt.x - cx, targetPt.y - cy);
        if (dT < prevDist - 0.2 && (!best || dT < best.distToTarget)) {
          best = { x: cx, y: cy, distToTarget: dT };
        }
      }
      if (best) return { pt: { x: best.x, y: best.y }, settling: true };
    }
    return { pt: { x: round1(prevPt.x), y: round1(prevPt.y) }, settling: true };
  }

  const localNear = findContinuousLocalSpot({
    anchorX: targetPt.x,
    anchorY: targetPt.y,
    snapPt: prevPt,
    prevPt,
    targetBox,
    obstacles,
    seedKey,
    padX,
    padY,
  });
  return { pt: localNear, settling: Math.hypot(targetPt.x - localNear.x, targetPt.y - localNear.y) > 0.5 };
}

function findNearestFreeSpot(
  targetX: number,
  targetY: number,
  targetBox: NodeBox,
  obstacles: ReadonlyArray<{ id: string; x: number; y: number; box: NodeBox }>,
  seedKey: string,
  padX = DEFAULT_PAD_X,
  padY = DEFAULT_PAD_Y,
): NodeCoord {
  const isClear = (cx: number, cy: number) =>
    !obstacles.some((o) => boxesOverlap(cx, cy, targetBox, o.x, o.y, o.box, padX, padY));

  if (isClear(targetX, targetY)) return { x: round1(targetX), y: round1(targetY) };

  const baseAngle = hashPair(seedKey, 'free-spot') * Math.PI * 2;
  const angleSteps = 20;
  const stepR = Math.max(20, Math.min(targetBox.halfW, targetBox.halfH) * 0.72);

  for (let ring = 1; ring <= 48; ring += 1) {
    const rad = ring * stepR;
    let best: { x: number; y: number; dist: number } | null = null;
    for (let k = 0; k < angleSteps; k += 1) {
      const a = baseAngle + (k / angleSteps) * Math.PI * 2;
      const cx = round1(targetX + Math.cos(a) * rad * 1.15);
      const cy = round1(targetY + Math.sin(a) * rad * 0.9);
      if (!isClear(cx, cy)) continue;
      const dist = Math.hypot(cx - targetX, cy - targetY);
      if (!best || dist < best.dist) best = { x: cx, y: cy, dist };
    }
    if (best) return { x: best.x, y: best.y };
  }

  return { x: round1(targetX + targetBox.width + padX), y: round1(targetY) };
}

/**
 * Deterministic 2-ring local nudge during pointer drag.
 * - Always starts fresh from `snapshotCoords` (zero velocity, zero inertia, pass-through nodes return home).
 * - Only Ring 1 (directly colliding with dragged node) and Ring 2 (colliding with displaced Ring 1 nodes) move.
 * - Nodes outside Ring 1 & Ring 2 have STRICTLY 0 displacement AND act as stationary rigid obstacles
 *   so Ring-2 nodes never land overlapping stationary Ring-3+ labels.
 * - Pinned nodes (other than `draggedId` itself) have STRICTLY 0 displacement.
 * - All nodes in the full graph (including currently hidden/filtered nodes) participate in collision avoidance.
 */
export function computeTwoRingNudge(params: {
  draggedId: string;
  targetX: number;
  targetY: number;
  snapshotCoords: ReadonlyMap<string, NodeCoord>;
  boxes: ReadonlyMap<string, NodeBox>;
  pinnedIds: ReadonlySet<string>;
  dragState?: DragNudgeState;
  padX?: number;
  padY?: number;
  settleReturning?: boolean;
}): TwoRingNudgeResult {
  const {
    draggedId,
    targetX,
    targetY,
    snapshotCoords,
    boxes,
    pinnedIds,
    dragState,
    padX = DEFAULT_PAD_X,
    padY = DEFAULT_PAD_Y,
    settleReturning = false,
  } = params;

  if (dragState) {
    if (!dragState.lastSignY) dragState.lastSignY = new Map();
    if (!dragState.lastAxis) dragState.lastAxis = new Map();
    if (!dragState.entryAxis) dragState.entryAxis = new Map();
    if (!dragState.prevPos) dragState.prevPos = new Map();
    if (!dragState.exitDir) dragState.exitDir = new Map();
  }

  const coords = new Map<string, NodeCoord>();
  for (const [id, pt] of snapshotCoords.entries()) {
    coords.set(id, { x: pt.x, y: pt.y });
  }
  const draggedBox = boxes.get(draggedId);
  const ring1Ids = new Set<string>();
  const ring2Ids = new Set<string>();
  const movedIds = new Set<string>();

  const nextDragged: NodeCoord = { x: round1(targetX), y: round1(targetY) };
  coords.set(draggedId, nextDragged);
  const origDragged = snapshotCoords.get(draggedId);
  if (!origDragged || origDragged.x !== nextDragged.x || origDragged.y !== nextDragged.y) {
    movedIds.add(draggedId);
  }
  if (!draggedBox) {
    return { coords, ring1Ids, ring2Ids, movedIds };
  }

  const moveDx = dragState?.prevDragPos ? nextDragged.x - dragState.prevDragPos.x : 0;
  const moveDy = dragState?.prevDragPos ? nextDragged.y - dragState.prevDragPos.y : 0;
  const pointerStep = dragState?.prevDragPos ? Math.hypot(moveDx, moveDy) : Infinity;
  const moveAxisHint: 'x' | 'y' | undefined =
    dragState?.prevDragPos && pointerStep > 0.2
      ? (Math.abs(moveDy) >= Math.abs(moveDx) ? 'y' : 'x')
      : undefined;
  const maxActiveStep = settleReturning || !Number.isFinite(pointerStep)
    ? Infinity
    : Math.max(12, pointerStep * 10);
  let hasSettlingNodes = false;

  // Collect immutable obstacles for Ring-1 deflection (dragged node + all pinned nodes except draggedId)
  const fixedObstacles: Array<{ id: string; x: number; y: number; box: NodeBox }> = [
    { id: draggedId, x: nextDragged.x, y: nextDragged.y, box: draggedBox },
  ];
  for (const pid of pinnedIds) {
    if (pid === draggedId) continue;
    const pt = snapshotCoords.get(pid);
    const b = boxes.get(pid);
    if (pt && b) fixedObstacles.push({ id: pid, x: pt.x, y: pt.y, box: b });
  }

  // Ring 1: direct collisions with dragged node (non-pinned nodes only)
  const ring1List: Array<{ id: string; x: number; y: number; box: NodeBox }> = [];
  for (const [id, snapPt] of snapshotCoords.entries()) {
    if (id === draggedId || pinnedIds.has(id)) continue;
    const box = boxes.get(id);
    if (!box) continue;
    if (!boxesOverlap(nextDragged.x, nextDragged.y, draggedBox, snapPt.x, snapPt.y, box, padX, padY)) {
      continue;
    }
    // Pick preferred lateral flank for near-center vertical approaches: prefer whichever horizontal side
    // has fewer nearby nodes at snapPt.y so Ring-1 glides cleanly into open inter-column gutters.
    let preferredSideX: 1 | -1 | undefined;
    if (!dragState?.lastSignX.has(`${draggedId}->${id}`)) {
      const probeDx = box.halfW + draggedBox.halfW + Math.min(padX, 5) + 4;
      let leftClear = true;
      let rightClear = true;
      for (const [oid, opt] of snapshotCoords.entries()) {
        if (oid === draggedId || oid === id) continue;
        const ob = boxes.get(oid);
        if (!ob) continue;
        if (leftClear && boxesOverlap(snapPt.x - probeDx, snapPt.y, box, opt.x, opt.y, ob, 5, 5)) leftClear = false;
        if (rightClear && boxesOverlap(snapPt.x + probeDx, snapPt.y, box, opt.x, opt.y, ob, 5, 5)) rightClear = false;
        if (!leftClear && !rightClear) break;
      }
      if (leftClear !== rightClear) preferredSideX = leftClear ? -1 : 1;
    }
    const pushed = resolvePushOut(
      snapPt.x, snapPt.y, box,
      nextDragged.x, nextDragged.y, draggedBox,
      id, draggedId, padX, padY, dragState, preferredSideX, moveAxisHint,
    );
    if (!pushed) continue;
    let fx = pushed.x;
    let fy = pushed.y;
    // Keep Ring-1 node clear of pinned nodes & dragged node using continuity-anchored local solver
    if (fixedObstacles.some((obs) => boxesOverlap(fx, fy, box, obs.x, obs.y, obs.box, padX, padY))) {
      const safe = findContinuousLocalSpot({
        anchorX: fx,
        anchorY: fy,
        snapPt,
        prevPt: dragState?.prevPos?.get(id),
        targetBox: box,
        obstacles: fixedObstacles,
        seedKey: `${draggedId}:${id}`,
        padX,
        padY,
      });
      fx = safe.x;
      fy = safe.y;
    }
    // Smooth transition if this node just promoted from Ring-2 or shifted branches
    const prevR1 = dragState?.prevPos?.get(id);
    if (prevR1 && Number.isFinite(maxActiveStep)) {
      const stepped = stepSmoothlyTowardTarget({
        prevPt: prevR1,
        targetPt: { x: fx, y: fy },
        maxStep: maxActiveStep,
        targetBox: box,
        obstacles: fixedObstacles,
        seedKey: `r1-step:${id}`,
        padX,
        padY,
      });
      fx = stepped.pt.x;
      fy = stepped.pt.y;
      if (stepped.settling) hasSettlingNodes = true;
    }
    ring1Ids.add(id);
    coords.set(id, { x: fx, y: fy });
    if (fx !== snapPt.x || fy !== snapPt.y) movedIds.add(id);
    ring1List.push({ id, x: fx, y: fy, box });
  }

  // Separate Ring-1 nodes that got pushed onto each other BEFORE discovering Ring-2
  if (ring1List.length > 1) {
    const tightX = Math.min(padX, 5);
    const tightY = Math.min(padY, 5);
    ring1List.sort((a, b) => a.id.localeCompare(b.id));
    for (let pass = 0; pass < 3; pass += 1) {
      let anyMoved = false;
      for (let i = 0; i < ring1List.length; i += 1) {
        for (let j = i + 1; j < ring1List.length; j += 1) {
          const a = ring1List[i]!;
          const b = ring1List[j]!;
          if (!boxesOverlap(a.x, a.y, a.box, b.x, b.y, b.box, tightX, tightY)) continue;
          const blockers = [...fixedObstacles, ...ring1List.filter((item) => item.id !== b.id)];
          const snapB = snapshotCoords.get(b.id) ?? { x: b.x, y: b.y };
          const prevB = dragState?.prevPos?.get(b.id) ?? snapB;
          const pushedB = resolvePushOut(b.x, b.y, b.box, a.x, a.y, a.box, b.id, a.id, tightX, tightY);
          const candidate = pushedB && !blockers.some((obs) => boxesOverlap(pushedB.x, pushedB.y, b.box, obs.x, obs.y, obs.box, tightX, tightY))
            ? pushedB
            : findContinuousLocalSpot({
                anchorX: pushedB?.x ?? b.x,
                anchorY: pushedB?.y ?? b.y,
                snapPt: snapB,
                prevPt: prevB,
                targetBox: b.box,
                obstacles: blockers,
                seedKey: `${a.id}:${b.id}`,
                padX,
                padY,
              });
          const stepped = Number.isFinite(maxActiveStep)
            ? stepSmoothlyTowardTarget({
                prevPt: prevB,
                targetPt: candidate,
                maxStep: maxActiveStep,
                targetBox: b.box,
                obstacles: blockers,
                seedKey: `r1sep:${a.id}:${b.id}`,
                padX,
                padY,
              })
            : { pt: candidate, settling: false };
          b.x = stepped.pt.x;
          b.y = stepped.pt.y;
          if (stepped.settling) hasSettlingNodes = true;
          coords.set(b.id, { x: b.x, y: b.y });
          anyMoved = true;
        }
      }
      if (!anyMoved) break;
    }
  }

  // Ring 2: non-pinned nodes colliding with any displaced Ring-1 node
  if (ring1List.length > 0) {
    const ring2Candidates: string[] = [];
    const ring2CandidateSet = new Set<string>();
    for (const [id, snapPt] of snapshotCoords.entries()) {
      if (id === draggedId || pinnedIds.has(id) || ring1Ids.has(id)) continue;
      const box = boxes.get(id);
      if (!box) continue;
      if (ring1List.some((r1) => boxesOverlap(r1.x, r1.y, r1.box, snapPt.x, snapPt.y, box, padX, padY))) {
        ring2Candidates.push(id);
        ring2CandidateSet.add(id);
      }
    }
    ring2Candidates.sort((a, b) => a.localeCompare(b));

    // All nodes outside {draggedId} U Ring1 U Ring2 are stationary rigid obstacles (Ring 3+ & pinned).
    // They stay at STRICTLY 0 displacement while preventing Ring-2 nodes from landing on top of them.
    const stationaryObstacles: Array<{ id: string; x: number; y: number; box: NodeBox }> = [];
    for (const [id, snapPt] of snapshotCoords.entries()) {
      if (id === draggedId || ring1Ids.has(id) || ring2CandidateSet.has(id)) continue;
      const b = boxes.get(id);
      if (b) stationaryObstacles.push({ id, x: snapPt.x, y: snapPt.y, box: b });
    }

    const ring2Blockers: Array<{ id: string; x: number; y: number; box: NodeBox }> = [
      { id: draggedId, x: nextDragged.x, y: nextDragged.y, box: draggedBox },
      ...stationaryObstacles,
      ...ring1List,
    ];

    for (const id of ring2Candidates) {
      const snapPt = snapshotCoords.get(id)!;
      const box = boxes.get(id)!;
      // Push away from the closest colliding Ring-1 node
      let nearestR1 = ring1List[0]!;
      let bestDist = Infinity;
      for (const r1 of ring1List) {
        if (!boxesOverlap(r1.x, r1.y, r1.box, snapPt.x, snapPt.y, box, padX, padY)) continue;
        const d = Math.hypot(snapPt.x - r1.x, snapPt.y - r1.y);
        if (d < bestDist) {
          bestDist = d;
          nearestR1 = r1;
        }
      }

      // First try smooth continuous corridor glide (eliminates sudden jumps in crowded columns)
      const glided = trySmoothVerticalCorridorGlide({
        id,
        snapPt,
        box,
        nearestR1,
        blockers: ring2Blockers,
        padX,
        padY,
        dragState,
      });

      let fx: number;
      let fy: number;
      if (glided) {
        fx = glided.x;
        fy = glided.y;
      } else {
        const pushed = resolvePushOut(
          snapPt.x, snapPt.y, box,
          nearestR1.x, nearestR1.y, nearestR1.box,
          id, nearestR1.id, padX, padY, dragState,
        );
        fx = pushed?.x ?? snapPt.x;
        fy = pushed?.y ?? snapPt.y;
        const tightX = Math.min(padX, 5);
        const tightY = Math.min(padY, 5);
        if (ring2Blockers.some((obs) => boxesOverlap(fx, fy, box, obs.x, obs.y, obs.box, tightX, tightY))) {
          const safe = findContinuousLocalSpot({
            anchorX: fx,
            anchorY: fy,
            snapPt,
            prevPt: dragState?.prevPos?.get(id),
            targetBox: box,
            obstacles: ring2Blockers,
            seedKey: `r2:${id}`,
            padX,
            padY,
          });
          fx = safe.x;
          fy = safe.y;
        }
      }
      // Enforce smooth frame-to-frame step limit for Ring-2 (prevents branch-switch or entry jumps)
      const prevR2 = dragState?.prevPos?.get(id) ?? (Number.isFinite(maxActiveStep) ? snapPt : undefined);
      if (prevR2 && Number.isFinite(maxActiveStep)) {
        const stepped = stepSmoothlyTowardTarget({
          prevPt: prevR2,
          targetPt: { x: fx, y: fy },
          maxStep: maxActiveStep,
          targetBox: box,
          obstacles: ring2Blockers,
          seedKey: `r2-step:${id}`,
          padX,
          padY,
        });
        fx = stepped.pt.x;
        fy = stepped.pt.y;
        if (stepped.settling) hasSettlingNodes = true;
      }
      ring2Ids.add(id);
      coords.set(id, { x: fx, y: fy });
      if (fx !== snapPt.x || fy !== snapPt.y) movedIds.add(id);
      ring2Blockers.push({ id, x: fx, y: fy, box });
    }
  }

  // Smooth Lipschitz return convergence for nodes that exited Ring-1 / Ring-2:
  // Never snap a displaced node back 100px+ in a single 1px pointer step when it leaves the collision set.
  // Scale return step to pointer displacement (instant on fast flicks/jumps, <=10px/step on 1px slow sweeps,
  // and settles cleanly to exact base within <=180ms when pointer pauses or releases).
  if (dragState?.prevPos) {
    dragState.prevDragPos = { x: nextDragged.x, y: nextDragged.y };
    const maxReturnStep = settleReturning || !Number.isFinite(pointerStep)
      ? Infinity
      : Math.max(10, pointerStep * 8);
    const tightX = Math.min(padX, 5);
    const tightY = Math.min(padY, 5);

    const exitingIds = Array.from(dragState.prevPos.keys())
      .filter((id) => !ring1Ids.has(id) && !ring2Ids.has(id))
      .sort((a, b) => a.localeCompare(b));

    for (const id of exitingIds) {
      const prevPt = dragState.prevPos.get(id)!;
      const snapPt = snapshotCoords.get(id);
      const box = boxes.get(id);
      if (!snapPt || !box) {
        dragState.prevPos.delete(id);
        continue;
      }
      const distToHome = Math.hypot(snapPt.x - prevPt.x, snapPt.y - prevPt.y);
      if (distToHome <= Math.max(0.5, maxReturnStep)) {
        coords.set(id, { x: snapPt.x, y: snapPt.y });
        dragState.prevPos.delete(id);
        dragState.exitDir?.delete(id);
        const suffix = `->${id}`;
        for (const k of Array.from(dragState.lastSignX.keys())) {
          if (k === id || k.endsWith(suffix)) dragState.lastSignX.delete(k);
        }
        if (dragState.lastSignY) {
          for (const k of Array.from(dragState.lastSignY.keys())) {
            if (k === id || k.endsWith(suffix)) dragState.lastSignY.delete(k);
          }
        }
        if (dragState.lastAxis) {
          for (const k of Array.from(dragState.lastAxis.keys())) {
            if (k === id || k.endsWith(suffix)) dragState.lastAxis.delete(k);
          }
        }
        if (dragState.entryAxis) {
          for (const k of Array.from(dragState.entryAxis.keys())) {
            if (k === id || k.endsWith(suffix)) dragState.entryAxis.delete(k);
          }
        }
        continue;
      }

      const frac = maxReturnStep / distToHome;
      let rx = round1(prevPt.x + (snapPt.x - prevPt.x) * frac);
      let ry = round1(prevPt.y + (snapPt.y - prevPt.y) * frac);

      // Ensure intermediate glide position stays strictly overlap-free against all current nodes
      const obstacles: ObstacleBox[] = [];
      for (const [oid, opt] of coords.entries()) {
        if (oid === id) continue;
        const ob = boxes.get(oid);
        if (ob) obstacles.push({ id: oid, x: opt.x, y: opt.y, box: ob });
      }
      const isClearTight = (cx: number, cy: number) =>
        !obstacles.some((o) => boxesOverlap(cx, cy, box, o.x, o.y, o.box, tightX, tightY));

      if (!isClearTight(rx, ry)) {
        if (isClearTight(prevPt.x, prevPt.y)) {
          rx = round1(prevPt.x);
          ry = round1(prevPt.y);
        } else {
          const safe = findContinuousLocalSpot({
            anchorX: rx,
            anchorY: ry,
            snapPt,
            prevPt,
            targetBox: box,
            obstacles,
            seedKey: `ret:${id}`,
            padX,
            padY,
          });
          rx = safe.x;
          ry = safe.y;
        }
      }

      coords.set(id, { x: rx, y: ry });
      dragState.prevPos.set(id, { x: rx, y: ry });
      movedIds.add(id);
      if (Math.hypot(snapPt.x - rx, snapPt.y - ry) > 0.5) {
        hasSettlingNodes = true;
      }
    }

    for (const id of ring1Ids) {
      const pt = coords.get(id);
      if (pt) dragState.prevPos.set(id, { x: pt.x, y: pt.y });
    }
    for (const id of ring2Ids) {
      const pt = coords.get(id);
      if (pt) dragState.prevPos.set(id, { x: pt.x, y: pt.y });
    }
  }

  return { coords, ring1Ids, ring2Ids, movedIds, hasSettlingNodes };
}

/**
 * Resolves the final drop position on pointerup.
 * - If the dragged node lands on top of any pinned node (other than itself), it slides cleanly
 *   to the nearest non-overlapping free spot.
 * - Applies 2-ring nudge with stationary Ring-3+ rigid obstacles, and performs a final
 *   overlap-free guarantee for all displaced nodes ({draggedId} U Ring1 U Ring2) while keeping
 *   pinned nodes and Ring-3+ nodes strictly at 0 displacement.
 */
export function resolveDropCoords(params: {
  draggedId: string;
  targetX: number;
  targetY: number;
  snapshotCoords: ReadonlyMap<string, NodeCoord>;
  boxes: ReadonlyMap<string, NodeBox>;
  pinnedIds: ReadonlySet<string>;
  dragState?: DragNudgeState;
  padX?: number;
  padY?: number;
}): TwoRingNudgeResult {
  const { draggedId, targetX, targetY, snapshotCoords, boxes, pinnedIds, padX = DEFAULT_PAD_X, padY = DEFAULT_PAD_Y } = params;
  const draggedBox = boxes.get(draggedId);
  let settledX = round1(targetX);
  let settledY = round1(targetY);

  if (draggedBox) {
    const pinnedObstacles: Array<{ id: string; x: number; y: number; box: NodeBox }> = [];
    for (const pid of pinnedIds) {
      if (pid === draggedId) continue;
      const pt = snapshotCoords.get(pid);
      const b = boxes.get(pid);
      if (pt && b) pinnedObstacles.push({ id: pid, x: pt.x, y: pt.y, box: b });
    }
    if (pinnedObstacles.some((obs) => boxesOverlap(settledX, settledY, draggedBox, obs.x, obs.y, obs.box, padX, padY))) {
      const safe = findNearestFreeSpot(settledX, settledY, draggedBox, pinnedObstacles, `drop:${draggedId}`, padX, padY);
      settledX = safe.x;
      settledY = safe.y;
    }
  }

  const nudge = computeTwoRingNudge({
    ...params,
    targetX: settledX,
    targetY: settledY,
    settleReturning: true,
  });

  // Final overlap-free safety pass on movable drop set ({draggedId} U Ring1 U Ring2)
  // against ALL other nodes (including stationary Ring-3+ & pinned nodes, which NEVER move).
  const tightX = Math.min(padX, 5);
  const tightY = Math.min(padY, 5);
  const checkOrder = [
    ...Array.from(nudge.ring2Ids).sort((a, b) => a.localeCompare(b)),
    ...Array.from(nudge.ring1Ids).sort((a, b) => a.localeCompare(b)),
  ];
  for (const id of checkOrder) {
    const pt = nudge.coords.get(id);
    const box = boxes.get(id);
    if (!pt || !box) continue;
    const obstacles: Array<{ id: string; x: number; y: number; box: NodeBox }> = [];
    for (const [otherId, otherPt] of nudge.coords.entries()) {
      if (otherId === id) continue;
      const ob = boxes.get(otherId);
      if (ob) obstacles.push({ id: otherId, x: otherPt.x, y: otherPt.y, box: ob });
    }
    if (obstacles.some((obs) => boxesOverlap(pt.x, pt.y, box, obs.x, obs.y, obs.box, tightX, tightY))) {
      const snapPt = snapshotCoords.get(id) ?? pt;
      const safe = findContinuousLocalSpot({
        anchorX: pt.x,
        anchorY: pt.y,
        snapPt,
        prevPt: pt,
        targetBox: box,
        obstacles,
        seedKey: `drop-clear:${id}`,
        padX,
        padY,
      });
      nudge.coords.set(id, safe);
      if (!snapshotCoords.get(id) || safe.x !== snapPt.x || safe.y !== snapPt.y) nudge.movedIds.add(id);
    }
  }

  return nudge;
}

/**
 * Deterministic complete AABB de-overlap pass. Pinned nodes remain strictly fixed (0 displacement).
 */
export function resolveAllBoxOverlaps(
  coords: Map<string, NodeCoord>,
  boxes: ReadonlyMap<string, NodeBox>,
  pinnedIds: ReadonlySet<string>,
  padX = 14,
  padY = 12,
): void {
  const ids = Array.from(coords.keys()).sort((a, b) => a.localeCompare(b));
  if (ids.length <= 1) return;

  const maxPasses = ids.length > 120 ? 48 : 80;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    let anyMoved = false;
    for (let i = 0; i < ids.length; i += 1) {
      const idA = ids[i]!;
      const ptA = coords.get(idA)!;
      const boxA = boxes.get(idA);
      if (!boxA) continue;
      const pinA = pinnedIds.has(idA);

      for (let j = i + 1; j < ids.length; j += 1) {
        const idB = ids[j]!;
        const ptB = coords.get(idB)!;
        const boxB = boxes.get(idB);
        if (!boxB) continue;
        const pinB = pinnedIds.has(idB);
        if (pinA && pinB) continue;

        const minDx = boxA.halfW + boxB.halfW + padX;
        const minDy = boxA.halfH + boxB.halfH + padY;
        const dx = ptB.x - ptA.x;
        const dy = (ptB.y + boxB.cyOff) - (ptA.y + boxA.cyOff);
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);
        if (absDx >= minDx - 0.01 || absDy >= minDy - 0.01) continue;

        anyMoved = true;
        const ovX = minDx - absDx + 0.5;
        const ovY = minDy - absDy + 0.5;
        const normX = ovX / minDx;
        const normY = ovY / minDy;

        let pushX = 0;
        let pushY = 0;
        if (absDx < 1e-3 && absDy < 1e-3) {
          const angle = hashPair(idA, idB) * Math.PI * 2;
          pushX = Math.cos(angle) * (minDx + 1);
          pushY = Math.sin(angle) * (minDy + 1);
        } else if (normX <= normY) {
          const s = dx === 0 ? (hashPair(idA, idB) >= 0.5 ? 1 : -1) : Math.sign(dx);
          pushX = s * ovX;
        } else {
          const s = dy === 0 ? (hashPair(idB, idA) >= 0.5 ? 1 : -1) : Math.sign(dy);
          pushY = s * ovY;
        }

        if (pinA) {
          ptB.x += pushX;
          ptB.y += pushY;
        } else if (pinB) {
          ptA.x -= pushX;
          ptA.y -= pushY;
        } else {
          ptA.x -= pushX * 0.5;
          ptA.y -= pushY * 0.5;
          ptB.x += pushX * 0.5;
          ptB.y += pushY * 0.5;
        }
      }
    }
    if (!anyMoved) break;
  }

  // Final deterministic fallback guarantee: relocate any still-overlapping movable node to a free spot
  const placed: Array<{ id: string; x: number; y: number; box: NodeBox }> = [];
  for (const id of ids) {
    if (!pinnedIds.has(id)) continue;
    const pt = coords.get(id)!;
    const box = boxes.get(id);
    if (box) placed.push({ id, x: pt.x, y: pt.y, box });
  }
  for (const id of ids) {
    if (pinnedIds.has(id)) continue;
    const pt = coords.get(id)!;
    const box = boxes.get(id);
    if (!box) continue;
    if (placed.some((o) => boxesOverlap(pt.x, pt.y, box, o.x, o.y, o.box, padX, padY))) {
      const safe = findNearestFreeSpot(pt.x, pt.y, box, placed, `deov:${id}`, padX, padY);
      pt.x = safe.x;
      pt.y = safe.y;
    } else {
      pt.x = round1(pt.x);
      pt.y = round1(pt.y);
    }
    placed.push({ id, x: pt.x, y: pt.y, box });
  }
}

function buildUndirectedAdj(
  nodes: ReadonlyArray<CanonicalGraphNode>,
  edges: ReadonlyArray<DerivedGraphEdge>,
): Map<string, string[]> {
  const idSet = new Set(nodes.map((n) => n.id));
  const adjSet = new Map<string, Set<string>>(nodes.map((n) => [n.id, new Set()]));
  for (const e of edges) {
    if (e.fromNodeId === e.toNodeId) continue;
    if (!idSet.has(e.fromNodeId) || !idSet.has(e.toNodeId)) continue;
    adjSet.get(e.fromNodeId)!.add(e.toNodeId);
    adjSet.get(e.toNodeId)!.add(e.fromNodeId);
  }
  const adj = new Map<string, string[]>();
  for (const [id, set] of adjSet.entries()) {
    adj.set(id, Array.from(set).sort((a, b) => a.localeCompare(b)));
  }
  return adj;
}

function countMoved(
  prevCoords: ReadonlyMap<string, NodeCoord> | undefined,
  nextCoords: ReadonlyMap<string, NodeCoord>,
  pinnedIds: ReadonlySet<string>,
): number {
  let moved = 0;
  for (const [id, next] of nextCoords.entries()) {
    if (pinnedIds.has(id)) continue;
    const prev = prevCoords?.get(id);
    if (!prev || Math.hypot(next.x - prev.x, next.y - prev.y) > 0.5) {
      moved += 1;
    }
  }
  return moved;
}

/**
 * Deterministic Arrange Mode 1: 「按关系整理」 (By Relation)
 * - Cross-source core hubs centered
 * - Connected entities clustered together
 * - Disconnected components packed in clean blocks
 * - Isolated entities gathered neatly on one side
 * - Complete de-overlap using circle + real label dimensions
 * - Pinned nodes remain strictly immovable (0 displacement)
 * - 100% idempotent: ignores previous positions of non-pinned nodes
 */
export function arrangeByRelation(params: {
  nodes: ReadonlyArray<CanonicalGraphNode>;
  edges: ReadonlyArray<DerivedGraphEdge>;
  pinnedCoords: ReadonlyMap<string, NodeCoord>;
  currentCoords?: ReadonlyMap<string, NodeCoord>;
  metrics?: ReadonlyMap<string, NodeMetric>;
}): ArrangeResult {
  const { nodes, edges, pinnedCoords, currentCoords } = params;
  const pinnedIds = new Set<string>();
  const result = new Map<string, NodeCoord>();

  for (const n of nodes) {
    const p = pinnedCoords.get(n.id);
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
      pinnedIds.add(n.id);
      result.set(n.id, { x: round1(p.x), y: round1(p.y) });
    }
  }
  if (nodes.length === 0) return { coords: result, movedCount: 0, pinnedCount: 0 };
  if (pinnedIds.size === nodes.length) {
    return { coords: result, movedCount: 0, pinnedCount: pinnedIds.size };
  }

  const metrics = params.metrics ?? computeGraphNodeMetrics({ nodes: [...nodes], edges: [...edges] });
  const boxes = buildNodeBoxes(nodes, metrics);
  const adj = buildUndirectedAdj(nodes, edges);
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  const centralityOf = (id: string): number => {
    const m = metrics.get(id);
    return (m?.crossSourceCount ?? 0) * 12 + (m?.degree ?? 0) * 3;
  };

  // Find connected components deterministically
  const sortedIds = nodes.map((n) => n.id).sort((a, b) => a.localeCompare(b));
  const visited = new Set<string>();
  const components: string[][] = [];
  const isolatedMovable: string[] = [];

  for (const startId of sortedIds) {
    if (visited.has(startId)) continue;
    const queue = [startId];
    visited.add(startId);
    const comp: string[] = [];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      comp.push(curr);
      for (const nb of adj.get(curr) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
    comp.sort((a, b) => centralityOf(b) - centralityOf(a) || a.localeCompare(b));
    if (comp.length === 1 && !pinnedIds.has(comp[0]!)) {
      isolatedMovable.push(comp[0]!);
    } else {
      components.push(comp);
    }
  }

  // Sort components: pinned-anchored first, then largest/most-central first
  components.sort((a, b) => {
    const pinA = a.some((id) => pinnedIds.has(id)) ? 1 : 0;
    const pinB = b.some((id) => pinnedIds.has(id)) ? 1 : 0;
    if (pinA !== pinB) return pinB - pinA;
    const maxCA = Math.max(...a.map(centralityOf));
    const maxCB = Math.max(...b.map(centralityOf));
    if (a.length !== b.length) return b.length - a.length;
    if (maxCA !== maxCB) return maxCB - maxCA;
    return a[0]!.localeCompare(b[0]!);
  });

  const layoutSingleComponent = (compIds: string[]): { local: Map<string, NodeCoord>; anchored: boolean } => {
    const compPinned = compIds.filter((id) => pinnedIds.has(id));
    const anchored = compPinned.length > 0;
    let cx = 0;
    let cy = 0;
    if (anchored) {
      cx = compPinned.reduce((s, id) => s + result.get(id)!.x, 0) / compPinned.length;
      cy = compPinned.reduce((s, id) => s + result.get(id)!.y, 0) / compPinned.length;
    }

    const pos = new Map<string, NodeCoord>();
    for (const pid of compPinned) {
      const pt = result.get(pid)!;
      pos.set(pid, { x: pt.x, y: pt.y });
    }

    // BFS layers from top-centrality root(s)
    const root = compIds[0]!;
    const layerOf = new Map<string, number>([[root, 0]]);
    const layers: string[][] = [[root]];
    const q = [root];
    while (q.length > 0) {
      const curr = q.shift()!;
      const d = layerOf.get(curr)!;
      for (const nb of adj.get(curr) ?? []) {
        if (!layerOf.has(nb)) {
          layerOf.set(nb, d + 1);
          if (!layers[d + 1]) layers[d + 1] = [];
          layers[d + 1]!.push(nb);
          q.push(nb);
        }
      }
    }

    const baseRingStep = compIds.length > 60 ? 155 : 170;
    const angleOf = new Map<string, number>([[root, 0]]);
    if (!pos.has(root)) pos.set(root, { x: cx, y: cy });

    for (let d = 1; d < layers.length; d += 1) {
      const ring = layers[d]!;
      // Sort ring nodes by average parent angle to reduce crossings
      ring.sort((a, b) => {
        const pAngles = (id: string) =>
          (adj.get(id) ?? [])
            .filter((nb) => (layerOf.get(nb) ?? 999) < d && angleOf.has(nb))
            .map((nb) => angleOf.get(nb)!);
        const pa = pAngles(a);
        const pb = pAngles(b);
        const avgA = pa.length ? pa.reduce((s, v) => s + v, 0) / pa.length : 0;
        const avgB = pb.length ? pb.reduce((s, v) => s + v, 0) / pb.length : 0;
        return Math.abs(avgA - avgB) > 1e-4 ? avgA - avgB : a.localeCompare(b);
      });
      const ringRadius = Math.max(d * baseRingStep, (ring.length * 140) / (Math.PI * 2));
      ring.forEach((id, idx) => {
        const angle = (idx / Math.max(1, ring.length)) * Math.PI * 2 - Math.PI / 2 + d * 0.25;
        angleOf.set(id, angle);
        if (!pos.has(id)) {
          pos.set(id, {
            x: cx + Math.cos(angle) * ringRadius * 1.18,
            y: cy + Math.sin(angle) * ringRadius * 0.88,
          });
        }
      });
    }

    // Deterministic force refinement (edge springs + hub centering + box-aware repulsion)
    if (compIds.length > 1) {
      const compSet = new Set(compIds);
      const compEdges: Array<[string, string]> = [];
      for (const id of compIds) {
        for (const nb of adj.get(id) ?? []) {
          if (nb > id && compSet.has(nb)) compEdges.push([id, nb]);
        }
      }
      const iterations = compIds.length > 120 ? 45 : 72;
      const idealLen = compIds.length > 80 ? 155 : 175;
      const maxCent = Math.max(1, ...compIds.map(centralityOf));

      for (let iter = 0; iter < iterations; iter += 1) {
        const fx = new Map<string, number>(compIds.map((id) => [id, 0]));
        const fy = new Map<string, number>(compIds.map((id) => [id, 0]));

        // Repulsion
        for (let i = 0; i < compIds.length; i += 1) {
          const idA = compIds[i]!;
          const pA = pos.get(idA)!;
          const bA = boxes.get(idA)!;
          for (let j = i + 1; j < compIds.length; j += 1) {
            const idB = compIds[j]!;
            const pB = pos.get(idB)!;
            const bB = boxes.get(idB)!;
            let dx = pB.x - pA.x;
            let dy = pB.y - pA.y;
            let dist = Math.hypot(dx, dy);
            const repSpan = (bA.halfW + bB.halfW + 70) * 1.35;
            if (dist >= repSpan) continue;
            if (dist < 0.1) {
              const a = hashPair(idA, idB) * Math.PI * 2;
              dx = Math.cos(a);
              dy = Math.sin(a);
              dist = 1;
            }
            const rep = ((repSpan - dist) / repSpan) * 28;
            const rx = (dx / dist) * rep;
            const ry = (dy / dist) * rep;
            fx.set(idA, fx.get(idA)! - rx);
            fy.set(idA, fy.get(idA)! - ry);
            fx.set(idB, fx.get(idB)! + rx);
            fy.set(idB, fy.get(idB)! + ry);
          }
        }

        // Edge attraction
        for (const [idA, idB] of compEdges) {
          const pA = pos.get(idA)!;
          const pB = pos.get(idB)!;
          const dx = pB.x - pA.x;
          const dy = pB.y - pA.y;
          const dist = Math.max(1, Math.hypot(dx, dy));
          const pull = (dist - idealLen) * 0.085;
          const px = (dx / dist) * pull;
          const py = (dy / dist) * pull;
          fx.set(idA, fx.get(idA)! + px);
          fy.set(idA, fy.get(idA)! + py);
          fx.set(idB, fx.get(idB)! - px);
          fy.set(idB, fy.get(idB)! - py);
        }

        // Hub centering gravity
        for (const id of compIds) {
          if (pinnedIds.has(id)) continue;
          const p = pos.get(id)!;
          const weight = 0.015 + 0.055 * (centralityOf(id) / maxCent);
          fx.set(id, fx.get(id)! + (cx - p.x) * weight);
          fy.set(id, fy.get(id)! + (cy - p.y) * weight);
        }

        const stepCap = Math.max(4, 34 * (1 - iter / iterations));
        for (const id of compIds) {
          if (pinnedIds.has(id)) continue;
          const p = pos.get(id)!;
          const dx = fx.get(id)!;
          const dy = fy.get(id)!;
          const mag = Math.hypot(dx, dy);
          if (mag > 0.01) {
            const s = Math.min(mag, stepCap);
            p.x += (dx / mag) * s;
            p.y += (dy / mag) * s;
          }
        }
      }
    }

    resolveAllBoxOverlaps(pos, boxes, pinnedIds, 16, 14);
    return { local: pos, anchored };
  };

  // Layout all components and pack unanchored components cleanly
  const occupiedRects: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const getCompRect = (local: Map<string, NodeCoord>) => {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const [id, pt] of local.entries()) {
      const b = boxes.get(id)!;
      x1 = Math.min(x1, pt.x - b.halfW);
      y1 = Math.min(y1, pt.y - b.topH);
      x2 = Math.max(x2, pt.x + b.halfW);
      y2 = Math.max(y2, pt.y + b.bottomH);
    }
    return { x1, y1, x2, y2, w: x2 - x1, h: y2 - y1 };
  };

  const freeComps: Array<{ local: Map<string, NodeCoord>; rect: ReturnType<typeof getCompRect> }> = [];
  for (const comp of components) {
    const { local, anchored } = layoutSingleComponent(comp);
    const rect = getCompRect(local);
    if (anchored) {
      for (const [id, pt] of local.entries()) result.set(id, { x: round1(pt.x), y: round1(pt.y) });
      occupiedRects.push({ x1: rect.x1 - 24, y1: rect.y1 - 24, x2: rect.x2 + 24, y2: rect.y2 + 24 });
    } else {
      freeComps.push({ local, rect });
    }
  }

  // Pack free components on a clean row-wrapped shelf avoiding occupiedRects
  const compGap = 72;
  const shelfBaseX = occupiedRects.length > 0 ? Math.min(...occupiedRects.map((r) => r.x1)) : 80;
  let cursorX = occupiedRects.length > 0 ? Math.max(...occupiedRects.map((r) => r.x2)) + compGap : 80;
  let cursorY = occupiedRects.length > 0 ? Math.min(...occupiedRects.map((r) => r.y1)) : 70;
  let rowMaxH = 0;
  const maxShelfW = Math.max(1200, Math.sqrt(nodes.length) * 240);

  for (const fc of freeComps) {
    if (cursorX > shelfBaseX && (cursorX - shelfBaseX) + fc.rect.w > maxShelfW) {
      cursorX = shelfBaseX;
      cursorY += rowMaxH + compGap;
      rowMaxH = 0;
    }
    const shiftX = cursorX - fc.rect.x1;
    const shiftY = cursorY - fc.rect.y1;
    for (const [id, pt] of fc.local.entries()) {
      result.set(id, { x: round1(pt.x + shiftX), y: round1(pt.y + shiftY) });
    }
    occupiedRects.push({
      x1: cursorX - 20,
      y1: cursorY - 20,
      x2: cursorX + fc.rect.w + 20,
      y2: cursorY + fc.rect.h + 20,
    });
    cursorX += fc.rect.w + compGap;
    rowMaxH = Math.max(rowMaxH, fc.rect.h);
  }

  // Gather isolated movable entities neatly on the right side
  if (isolatedMovable.length > 0) {
    isolatedMovable.sort((a, b) => {
      const nA = nodeById.get(a)!;
      const nB = nodeById.get(b)!;
      return (
        (metrics.get(b)?.crossSourceCount ?? 0) - (metrics.get(a)?.crossSourceCount ?? 0) ||
        nA.entityTypeId.localeCompare(nB.entityTypeId) ||
        nA.name.localeCompare(nB.name) ||
        a.localeCompare(b)
      );
    });
    const maxIsoW = Math.max(...isolatedMovable.map((id) => boxes.get(id)!.width), 120);
    const maxIsoH = Math.max(...isolatedMovable.map((id) => boxes.get(id)!.height), 54);
    const isoCols = isolatedMovable.length <= 6 ? 1 : isolatedMovable.length <= 18 ? 2 : Math.ceil(isolatedMovable.length / 9);
    const isoStartX = occupiedRects.length > 0 ? Math.max(...occupiedRects.map((r) => r.x2)) + 84 : 140;
    const isoStartY = occupiedRects.length > 0 ? Math.min(...occupiedRects.map((r) => r.y1)) + 24 : 90;
    const colPitch = maxIsoW + 28;
    const rowPitch = maxIsoH + 22;
    const perCol = Math.ceil(isolatedMovable.length / isoCols);

    isolatedMovable.forEach((id, idx) => {
      const col = Math.floor(idx / perCol);
      const row = idx % perCol;
      result.set(id, {
        x: round1(isoStartX + col * colPitch + maxIsoW / 2),
        y: round1(isoStartY + row * rowPitch + maxIsoH / 2),
      });
    });
  }

  // Global final de-overlap (guarantees zero overlap even across pinned + free + isolated)
  resolveAllBoxOverlaps(result, boxes, pinnedIds, 14, 12);

  // Normalize origin cleanly only when no nodes are pinned (so pinned nodes NEVER move)
  if (pinnedIds.size === 0 && result.size > 0) {
    let minX = Infinity, minY = Infinity;
    for (const [id, pt] of result.entries()) {
      const b = boxes.get(id)!;
      minX = Math.min(minX, pt.x - b.halfW);
      minY = Math.min(minY, pt.y - b.topH);
    }
    const offsetX = 80 - minX;
    const offsetY = 64 - minY;
    for (const pt of result.values()) {
      pt.x = round1(pt.x + offsetX);
      pt.y = round1(pt.y + offsetY);
    }
  } else {
    // Re-stamp pinned nodes to guarantee exact 0 floating-point drift
    for (const pid of pinnedIds) {
      const p = pinnedCoords.get(pid)!;
      result.set(pid, { x: round1(p.x), y: round1(p.y) });
    }
  }

  return {
    coords: result,
    movedCount: countMoved(currentCoords, result, pinnedIds),
    pinnedCount: pinnedIds.size,
  };
}

function semanticTypeOrderHint(typeId: string, typeName: string): number {
  const t = `${typeId} ${typeName}`.toLowerCase();
  if (/(actor|person|resident|user|group|stakeholder|author|行动|居民|人物|主体|人群)/.test(t)) return 0;
  if (/(place|space|corridor|location|site|region|空间|地点|场所|区域)/.test(t)) return 1;
  if (/(asset|device|hardware|system|method|tool|infra|设施|硬件|设备|系统|方法)/.test(t)) return 2;
  if (/(event|action|behavior|process|incident|事件|行为|过程|现象)/.test(t)) return 3;
  if (/(record|ticket|policy|governance|outcome|fault|risk|gap|工单|记录|治理|故障|结果|风险)/.test(t)) return 4;
  return 2.5;
}

/**
 * Deterministic Arrange Mode 2: 「按类别分栏」 (By Category)
 * - Groups entities into vertical columns by `entityTypeId`
 * - Orders columns along dominant directed relation flow
 * - Orders entities inside each column using barycenter method to reduce edge crossings
 * - Automatically splits tall columns into side-by-side double columns
 * - Complete de-overlap using circle + real label dimensions
 * - Pinned nodes remain strictly immovable (0 displacement)
 * - 100% idempotent
 */
export function arrangeByCategory(params: {
  nodes: ReadonlyArray<CanonicalGraphNode>;
  edges: ReadonlyArray<DerivedGraphEdge>;
  pinnedCoords: ReadonlyMap<string, NodeCoord>;
  currentCoords?: ReadonlyMap<string, NodeCoord>;
  metrics?: ReadonlyMap<string, NodeMetric>;
}): ArrangeResult {
  const { nodes, edges, pinnedCoords, currentCoords } = params;
  const pinnedIds = new Set<string>();
  const result = new Map<string, NodeCoord>();

  for (const n of nodes) {
    const p = pinnedCoords.get(n.id);
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
      pinnedIds.add(n.id);
      result.set(n.id, { x: round1(p.x), y: round1(p.y) });
    }
  }
  if (nodes.length === 0) return { coords: result, movedCount: 0, pinnedCount: 0 };
  if (pinnedIds.size === nodes.length) {
    return { coords: result, movedCount: 0, pinnedCount: pinnedIds.size };
  }

  const metrics = params.metrics ?? computeGraphNodeMetrics({ nodes: [...nodes], edges: [...edges] });
  const boxes = buildNodeBoxes(nodes, metrics);
  const adj = buildUndirectedAdj(nodes, edges);
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  // Group nodes by entityTypeId
  const typeMeta = new Map<string, { id: string; name: string; movable: CanonicalGraphNode[]; all: CanonicalGraphNode[] }>();
  for (const n of nodes) {
    let entry = typeMeta.get(n.entityTypeId);
    if (!entry) {
      entry = { id: n.entityTypeId, name: n.entityTypeName, movable: [], all: [] };
      typeMeta.set(n.entityTypeId, entry);
    }
    entry.all.push(n);
    if (!pinnedIds.has(n.id)) entry.movable.push(n);
  }

  // Directed cross-type edge counts for column ordering
  const pairFlow = new Map<string, number>();
  const outCross = new Map<string, number>();
  const inCross = new Map<string, number>();
  for (const e of edges) {
    const fn = nodeById.get(e.fromNodeId);
    const tn = nodeById.get(e.toNodeId);
    if (!fn || !tn || fn.entityTypeId === tn.entityTypeId) continue;
    const key = `${fn.entityTypeId}->${tn.entityTypeId}`;
    pairFlow.set(key, (pairFlow.get(key) ?? 0) + 1);
    outCross.set(fn.entityTypeId, (outCross.get(fn.entityTypeId) ?? 0) + 1);
    inCross.set(tn.entityTypeId, (inCross.get(tn.entityTypeId) ?? 0) + 1);
  }

  const activeTypes = Array.from(typeMeta.values()).filter((t) => t.movable.length > 0);
  const flowScore = (tid: string): number => {
    const o = outCross.get(tid) ?? 0;
    const i = inCross.get(tid) ?? 0;
    return o + i === 0 ? 0 : (o - i) / (o + i);
  };

  activeTypes.sort((a, b) => {
    const diff = flowScore(b.id) - flowScore(a.id);
    if (Math.abs(diff) > 1e-4) return diff;
    const hintDiff = semanticTypeOrderHint(a.id, a.name) - semanticTypeOrderHint(b.id, b.name);
    if (Math.abs(hintDiff) > 1e-4) return hintDiff;
    return a.id.localeCompare(b.id);
  });

  // Adjacent swap refinement along dominant directed relation flow
  for (let pass = 0; pass < activeTypes.length; pass += 1) {
    let swapped = false;
    for (let i = 0; i < activeTypes.length - 1; i += 1) {
      const left = activeTypes[i]!;
      const right = activeTypes[i + 1]!;
      const fwd = pairFlow.get(`${left.id}->${right.id}`) ?? 0;
      const rev = pairFlow.get(`${right.id}->${left.id}`) ?? 0;
      if (rev > fwd) {
        activeTypes[i] = right;
        activeTypes[i + 1] = left;
        swapped = true;
      }
    }
    if (!swapped) break;
  }

  // Initial deterministic intra-column order
  for (const col of activeTypes) {
    col.movable.sort((a, b) =>
      (metrics.get(b.id)?.crossSourceCount ?? 0) - (metrics.get(a.id)?.crossSourceCount ?? 0) ||
      (metrics.get(b.id)?.degree ?? 0) - (metrics.get(a.id)?.degree ?? 0) ||
      a.name.localeCompare(b.name) ||
      a.id.localeCompare(b.id),
    );
  }

  // Barycenter ordering sweeps (4 passes left-to-right & right-to-left)
  const rankY = new Map<string, number>();
  const updateRanks = () => {
    for (const col of activeTypes) {
      const denom = Math.max(1, col.movable.length - 1);
      col.movable.forEach((n, idx) => {
        rankY.set(n.id, col.movable.length === 1 ? 0.5 : idx / denom);
      });
    }
  };
  updateRanks();

  // Incorporate pinned nodes' relative vertical positions into barycenter calculation
  if (pinnedIds.size > 0) {
    const pinnedYs = Array.from(pinnedIds).map((id) => result.get(id)!.y);
    const minPY = Math.min(...pinnedYs);
    const maxPY = Math.max(...pinnedYs);
    const spanPY = Math.max(1, maxPY - minPY);
    for (const pid of pinnedIds) {
      rankY.set(pid, pinnedYs.length === 1 ? 0.5 : (result.get(pid)!.y - minPY) / spanPY);
    }
  }

  const colIndexByType = new Map(activeTypes.map((t, idx) => [t.id, idx]));
  const reorderColumnByBarycenter = (colIdx: number) => {
    const col = activeTypes[colIdx]!;
    if (col.movable.length <= 1) return;
    const bary = new Map<string, number>();
    for (const n of col.movable) {
      const crossNbrs = (adj.get(n.id) ?? []).filter((nbId) => {
        const nb = nodeById.get(nbId);
        return nb && colIndexByType.get(nb.entityTypeId) !== colIdx && rankY.has(nbId);
      });
      if (crossNbrs.length > 0) {
        const avg = crossNbrs.reduce((s, nbId) => s + rankY.get(nbId)!, 0) / crossNbrs.length;
        bary.set(n.id, avg);
      } else {
        bary.set(n.id, rankY.get(n.id) ?? 0.5);
      }
    }
    col.movable.sort((a, b) => {
      const diff = (bary.get(a.id) ?? 0.5) - (bary.get(b.id) ?? 0.5);
      return Math.abs(diff) > 1e-4 ? diff : a.id.localeCompare(b.id);
    });
  };

  for (let sweep = 0; sweep < 4; sweep += 1) {
    for (let i = 0; i < activeTypes.length; i += 1) reorderColumnByBarycenter(i);
    updateRanks();
    for (let i = activeTypes.length - 1; i >= 0; i -= 1) reorderColumnByBarycenter(i);
    updateRanks();
  }

  // Compute physical coordinates: split tall columns (>8 nodes) into side-by-side double columns (or multi-subcol for huge graphs)
  const colGap = 126;
  const subColGap = 28;
  const rowGap = 28;

  interface ColumnPlan {
    typeId: string;
    subCols: CanonicalGraphNode[][];
    subColWidths: number[];
    rowPitch: number;
    totalWidth: number;
    totalHeight: number;
  }

  const plans: ColumnPlan[] = activeTypes.map((col) => {
    const count = col.movable.length;
    const numSubCols = count <= 8 ? 1 : count <= 28 ? 2 : Math.min(4, Math.ceil(count / 14));
    const rowsPerSub = Math.ceil(count / numSubCols);
    const subCols: CanonicalGraphNode[][] = Array.from({ length: numSubCols }, () => []);
    // Fill row-major across sub-columns so vertical barycenter ordering is preserved!
    col.movable.forEach((n, idx) => {
      const subIdx = idx % numSubCols;
      subCols[subIdx]!.push(n);
    });
    const subColWidths = subCols.map((sc) =>
      Math.max(112, ...sc.map((n) => boxes.get(n.id)!.width)),
    );
    const maxBoxH = Math.max(54, ...col.movable.map((n) => boxes.get(n.id)!.height));
    const rowPitch = maxBoxH + rowGap;
    const totalWidth = subColWidths.reduce((s, w) => s + w, 0) + (numSubCols - 1) * subColGap;
    const totalHeight = Math.max(1, rowsPerSub) * rowPitch - rowGap;
    return { typeId: col.id, subCols, subColWidths, rowPitch, totalWidth, totalHeight };
  });

  const maxTotalH = Math.max(...plans.map((p) => p.totalHeight), 200);
  const baseCenterY = pinnedIds.size > 0
    ? Array.from(pinnedIds).reduce((s, id) => s + result.get(id)!.y, 0) / pinnedIds.size
    : 80 + maxTotalH / 2;
  let cursorX = 90;

  for (const plan of plans) {
    const startY = baseCenterY - plan.totalHeight / 2;
    let subX = cursorX;
    for (let s = 0; s < plan.subCols.length; s += 1) {
      const sc = plan.subCols[s]!;
      const scW = plan.subColWidths[s]!;
      const colCenterX = subX + scW / 2;
      const scHeight = Math.max(1, sc.length) * plan.rowPitch - rowGap;
      const scStartY = startY + (plan.totalHeight - scHeight) / 2;
      sc.forEach((n, rowIdx) => {
        const box = boxes.get(n.id)!;
        result.set(n.id, {
          x: round1(colCenterX),
          y: round1(scStartY + rowIdx * plan.rowPitch + box.topH),
        });
      });
      subX += scW + subColGap;
    }
    cursorX += plan.totalWidth + colGap;
  }

  // Final de-overlap pass preserving all pinned nodes strictly
  resolveAllBoxOverlaps(result, boxes, pinnedIds, 14, 12);

  if (pinnedIds.size === 0 && result.size > 0) {
    let minX = Infinity, minY = Infinity;
    for (const [id, pt] of result.entries()) {
      const b = boxes.get(id)!;
      minX = Math.min(minX, pt.x - b.halfW);
      minY = Math.min(minY, pt.y - b.topH);
    }
    const offsetX = 80 - minX;
    const offsetY = 64 - minY;
    for (const pt of result.values()) {
      pt.x = round1(pt.x + offsetX);
      pt.y = round1(pt.y + offsetY);
    }
  } else {
    for (const pid of pinnedIds) {
      const p = pinnedCoords.get(pid)!;
      result.set(pid, { x: round1(p.x), y: round1(p.y) });
    }
  }

  return {
    coords: result,
    movedCount: countMoved(currentCoords, result, pinnedIds),
    pinnedCount: pinnedIds.size,
  };
}

/**
 * Incrementally places newly extracted/added nodes (whose userLayoutX/Y are null)
 * without moving any existing placed node by even 0.1px.
 * - Connected new nodes: nearest non-overlapping spot adjacent to their placed neighbor(s).
 * - Unconnected new nodes: tidy outer edge column.
 */
export function placeNewNodesIncrementally(params: {
  nodes: ReadonlyArray<CanonicalGraphNode>;
  edges: ReadonlyArray<DerivedGraphEdge>;
  existingCoords: ReadonlyMap<string, NodeCoord>;
  newNodeIds: ReadonlyArray<string>;
  metrics?: ReadonlyMap<string, NodeMetric>;
}): Map<string, NodeCoord> {
  const { nodes, edges, existingCoords, newNodeIds } = params;
  const result = new Map<string, NodeCoord>();
  for (const [id, pt] of existingCoords.entries()) {
    result.set(id, { x: pt.x, y: pt.y });
  }
  if (newNodeIds.length === 0) return result;

  const metrics = params.metrics ?? computeGraphNodeMetrics({ nodes: [...nodes], edges: [...edges] });
  const boxes = buildNodeBoxes(nodes, metrics);
  const adj = buildUndirectedAdj(nodes, edges);

  const occupied: Array<{ id: string; x: number; y: number; box: NodeBox }> = [];
  for (const [id, pt] of result.entries()) {
    const b = boxes.get(id);
    if (b) occupied.push({ id, x: pt.x, y: pt.y, box: b });
  }

  // Place nodes connected to existing placed nodes first, then isolated new nodes
  const existingSet = new Set(existingCoords.keys());
  const orderedNew = [...newNodeIds].sort((a, b) => {
    const connA = (adj.get(a) ?? []).filter((nb) => existingSet.has(nb)).length;
    const connB = (adj.get(b) ?? []).filter((nb) => existingSet.has(nb)).length;
    return connB - connA || a.localeCompare(b);
  });

  const padX = 14;
  const padY = 12;

  for (const nid of orderedNew) {
    const box = boxes.get(nid) ?? estimateNodeFootprint({ name: nid }, 12);
    const placedNbrs = (adj.get(nid) ?? [])
      .map((nbId) => result.get(nbId))
      .filter((pt): pt is NodeCoord => Boolean(pt));

    let chosen: NodeCoord;
    if (placedNbrs.length > 0) {
      const tx = placedNbrs.reduce((s, p) => s + p.x, 0) / placedNbrs.length;
      const ty = placedNbrs.reduce((s, p) => s + p.y, 0) / placedNbrs.length;
      chosen = findNearestFreeSpot(tx, ty, box, occupied, `inc:${nid}`, padX, padY);
    } else {
      // Neat outer right edge slot aligned vertically with the actual existing graph bounds
      let maxRight = -Infinity;
      let minTop = Infinity;
      let maxBottom = -Infinity;
      for (const o of occupied) {
        maxRight = Math.max(maxRight, o.x + o.box.halfW);
        minTop = Math.min(minTop, o.y - o.box.topH);
        maxBottom = Math.max(maxBottom, o.y + o.box.bottomH);
      }
      const hasOccupied = occupied.length > 0 && Number.isFinite(maxRight) && Number.isFinite(minTop);
      const startX = hasOccupied ? maxRight + 56 + box.halfW : 160;
      const startY = hasOccupied ? Math.max(minTop + box.topH, (minTop + maxBottom) / 2 - box.height) : 120;
      const rowStep = box.height + 22;
      const colStep = box.width + 36;
      let found: NodeCoord | null = null;
      for (let col = 0; col < 12 && !found; col += 1) {
        for (let row = 0; row < 10 && !found; row += 1) {
          const cx = round1(startX + col * colStep);
          const cy = round1(startY + row * rowStep);
          if (!occupied.some((o) => boxesOverlap(cx, cy, box, o.x, o.y, o.box, padX, padY))) {
            found = { x: cx, y: cy };
          }
        }
      }
      chosen = found ?? findNearestFreeSpot(startX, startY, box, occupied, `inc-iso:${nid}`, padX, padY);
    }

    result.set(nid, chosen);
    occupied.push({ id: nid, x: chosen.x, y: chosen.y, box });
  }

  return result;
}

/**
 * Legacy-compatible <=30 default coordinate resolver when no user layout exists yet.
 * Preserves existing baseline test behavior (server layoutX/Y -> FIXED_COORDS -> bounded grid).
 */
export function resolveInitialSmallGraphCoords(
  nodes: ReadonlyArray<Pick<CanonicalGraphNode, 'id' | 'layoutX' | 'layoutY' | 'userLayoutX' | 'userLayoutY'>>,
): Map<string, NodeCoord> {
  const coords = new Map<string, NodeCoord>();
  const unplaced: Array<Pick<CanonicalGraphNode, 'id'>> = [];

  for (const node of nodes) {
    if (
      typeof node.userLayoutX === 'number' && Number.isFinite(node.userLayoutX) &&
      typeof node.userLayoutY === 'number' && Number.isFinite(node.userLayoutY)
    ) {
      coords.set(node.id, { x: node.userLayoutX, y: node.userLayoutY });
    } else if (
      typeof node.layoutX === 'number' && Number.isFinite(node.layoutX) &&
      typeof node.layoutY === 'number' && Number.isFinite(node.layoutY)
    ) {
      const clampedX = node.layoutX >= 90 && node.layoutX <= 850
        ? node.layoutX
        : clamp(node.layoutX, CANVAS_MIN_X, CANVAS_MAX_X);
      coords.set(node.id, { x: clampedX, y: clamp(node.layoutY, CANVAS_MIN_Y, CANVAS_MAX_Y) });
    } else if (Object.prototype.hasOwnProperty.call(FIXED_COORDS_COMPAT, case04TemplateId(node.id))) {
      const f = FIXED_COORDS_COMPAT[case04TemplateId(node.id)]!;
      coords.set(node.id, { x: clamp(f.x, CANVAS_MIN_X, CANVAS_MAX_X), y: clamp(f.y, CANVAS_MIN_Y, CANVAS_MAX_Y) });
    } else {
      unplaced.push(node);
    }
  }
  if (unplaced.length === 0) return coords;

  const cols = Math.max(2, Math.min(4, Math.ceil(Math.sqrt(nodes.length))));
  const rows = Math.max(2, Math.ceil(nodes.length / cols));
  const isTooClose = (cx: number, cy: number) => {
    for (const p of coords.values()) {
      if (Math.abs(p.x - cx) < 190 && Math.abs(p.y - cy) < 66) return true;
    }
    return false;
  };
  let slot = 0;
  for (const node of unplaced) {
    let placed: NodeCoord | null = null;
    for (let attempt = 0; attempt < Math.max(24, rows * cols * 3); attempt += 1) {
      const idx = slot + attempt;
      const x = cols === 1 ? 470 : Math.round(148 + ((idx % cols) / (cols - 1)) * (792 - 148));
      const y = rows === 1 ? 250 : Math.round(88 + ((Math.floor(idx / cols) % rows) / (rows - 1)) * (424 - 88));
      if (!isTooClose(x, y)) {
        placed = { x, y };
        slot = idx + 1;
        break;
      }
    }
    if (!placed) {
      const angle = (slot++ / Math.max(1, unplaced.length)) * Math.PI * 2;
      placed = {
        x: Math.round(clamp(470 + Math.cos(angle) * 280, CANVAS_MIN_X, CANVAS_MAX_X)),
        y: Math.round(clamp(250 + Math.sin(angle) * 168, CANVAS_MIN_Y, CANVAS_MAX_Y)),
      };
    }
    coords.set(node.id, placed);
  }
  return coords;
}

/**
 * Unified full-graph coordinate resolver:
 * - Always computes over the FULL project graph (never changes when toggling Core/Full or filters).
 * - If any node has persisted userLayoutX/Y:
 *     - Keeps all existing userLayoutX/Y UNCLAMPED (0 displacement).
 *     - Places any newly added nodes (null userLayoutX/Y) incrementally without moving existing nodes.
 * - If no node has userLayoutX/Y yet:
 *     - <= 30 nodes: preserves legacy default coordinates for baseline compatibility.
 *     - > 30 nodes: computes deterministic anti-overlap layout across the full graph once.
 */
export function resolveFullGraphCoords(
  nodes: ReadonlyArray<CanonicalGraphNode>,
  edges: ReadonlyArray<DerivedGraphEdge>,
  metrics?: ReadonlyMap<string, NodeMetric>,
): FullGraphCoordResolution {
  if (nodes.length === 0) {
    return { coords: new Map(), hasUserLayout: false, newlyPlacedIds: [] };
  }

  const userPlaced = new Map<string, NodeCoord>();
  const missingUserIds: string[] = [];
  for (const n of nodes) {
    if (
      typeof n.userLayoutX === 'number' && Number.isFinite(n.userLayoutX) &&
      typeof n.userLayoutY === 'number' && Number.isFinite(n.userLayoutY)
    ) {
      userPlaced.set(n.id, { x: n.userLayoutX, y: n.userLayoutY });
    } else {
      missingUserIds.push(n.id);
    }
  }

  if (userPlaced.size > 0) {
    if (missingUserIds.length === 0) {
      return { coords: userPlaced, hasUserLayout: true, newlyPlacedIds: [] };
    }
    const merged = placeNewNodesIncrementally({
      nodes,
      edges,
      existingCoords: userPlaced,
      newNodeIds: missingUserIds,
      metrics,
    });
    return { coords: merged, hasUserLayout: true, newlyPlacedIds: missingUserIds };
  }

  if (nodes.length <= 30) {
    return {
      coords: resolveInitialSmallGraphCoords(nodes),
      hasUserLayout: false,
      newlyPlacedIds: [],
    };
  }

  return {
    coords: computeAntiOverlapLayout(nodes, edges),
    hasUserLayout: false,
    newlyPlacedIds: [],
  };
}

export interface LocalGraphLayoutOverrideEntry {
  userLayoutX: number | null;
  userLayoutY: number | null;
  layoutPinned?: boolean | null;
}

export interface LocalGraphLayoutOverlay {
  projectId: string | null;
  resetAll: boolean;
  nodes: Map<string, LocalGraphLayoutOverrideEntry>;
  hasPendingSave: boolean;
}

export function createEmptyGraphLayoutOverlay(): LocalGraphLayoutOverlay {
  return {
    projectId: null,
    resetAll: false,
    nodes: new Map(),
    hasPendingSave: false,
  };
}

/**
 * Overlays unsaved / locally-committed user node positions onto incoming server canonicalNodes
 * for the same project so concurrent server refreshes (Sidekick SSE, curation, etc.) never cause
 * node positions to flash back while newly extracted nodes remain unset for incremental placement.
 */
export function applyLocalGraphLayoutOverlay<
  T extends {
    id: string;
    userLayoutX?: number | null;
    userLayoutY?: number | null;
    layoutPinned?: boolean | null;
  },
>(
  incomingNodes: ReadonlyArray<T> | undefined,
  overlay: LocalGraphLayoutOverlay | null | undefined,
  incomingProjectId: string | null | undefined,
): T[] | undefined {
  if (!incomingNodes) return incomingNodes;
  if (!overlay || !overlay.projectId || !incomingProjectId || overlay.projectId !== incomingProjectId) {
    return [...incomingNodes];
  }
  if (!overlay.hasPendingSave && !overlay.resetAll && overlay.nodes.size === 0) {
    return [...incomingNodes];
  }
  return incomingNodes.map((node) => {
    const ov = overlay.nodes.get(node.id);
    if (ov) {
      const next: T = { ...node };
      if (ov.userLayoutX === null || ov.userLayoutY === null) {
        delete next.userLayoutX;
        delete next.userLayoutY;
      } else {
        next.userLayoutX = ov.userLayoutX;
        next.userLayoutY = ov.userLayoutY;
      }
      if (ov.layoutPinned !== undefined) {
        if (ov.layoutPinned === null) delete next.layoutPinned;
        else next.layoutPinned = ov.layoutPinned;
      }
      return next;
    }
    if (overlay.resetAll) {
      const next: T = { ...node };
      delete next.userLayoutX;
      delete next.userLayoutY;
      delete next.layoutPinned;
      return next;
    }
    return node;
  });
}

