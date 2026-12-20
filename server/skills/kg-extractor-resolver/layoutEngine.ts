import { clamp } from '../shared';

export interface LayoutNodeInput {
  id: string;
  canonicalName: string;
  primaryTypeId: string;
  entityTypeName?: string;
  /** Non-null finite coords from DB are 100% pinned and NEVER altered */
  existingLayoutX?: number | null;
  existingLayoutY?: number | null;
}
export interface LayoutEdgeInput { fromNodeId: string; toNodeId: string; relationTypeId?: string; }
export interface LayoutBoundsConfig {
  canvasWidth?: number; canvasHeight?: number;
  minX?: number; maxX?: number; minY?: number; maxY?: number;
  cardWidth?: number; cardHeight?: number;
  minGapX?: number; minGapY?: number; minEuclideanSep?: number;
}
export interface ComputedNodePosition { id: string; layoutX: number; layoutY: number; preserved: boolean; }
type Point = { x: number; y: number };

const round1 = (v: number): number => {
  const r = Math.round(v * 10) / 10;
  return Object.is(r, -0) ? 0 : r;
};
const nodeSortKey = (n: LayoutNodeInput): string => `${n.primaryTypeId}|${n.canonicalName}|${n.id}`;
const uniqSorted = (vals: number[]): number[] => Array.from(new Set(vals)).sort((a, b) => a - b);

function classifySemanticRole(node: LayoutNodeInput): 'left' | 'middle' | 'right' | 'neutral' {
  const text = `${node.primaryTypeId} ${node.entityTypeName ?? ''}`.toLowerCase();
  if (/(actor|person|resident|commuter|user|group|stakeholder|human|行动|居民|人物|主体)/.test(text)) return 'left';
  if (/(record|ticket|work.?order|incident|condition|fault|hazard|outcome|governance|policy|audit|工单|记录|故障|事件|盲区)/.test(text)) return 'right';
  if (/(place|corridor|alley|street|zone|site|asset|hardware|lamp|relay|device|空间|地点|设施|路灯|硬件)/.test(text)) return 'middle';
  return 'neutral';
}

function buildSteppedAxis(lo: number, hi: number, step: number): number[] {
  const out: number[] = [];
  for (let v = lo; v < hi; v += step) out.push(round1(v));
  out.push(round1(hi));
  return out;
}

function pickBestCandidate(
  candidates: ReadonlyArray<Point>,
  target: Point,
  existing: ReadonlyArray<ComputedNodePosition>,
  isBlocked: (x1: number, y1: number, x2: number, y2: number) => boolean,
): Point | null {
  let chosen: Point | null = null;
  let bestScore = Infinity;
  for (const cand of candidates) {
    if (existing.some((p) => isBlocked(cand.x, cand.y, p.layoutX, p.layoutY))) continue;
    const score = Math.abs(cand.x - target.x) * 1.15 + Math.abs(cand.y - target.y);
    if (score < bestScore) {
      bestScore = score;
      chosen = cand;
    }
  }
  return chosen;
}

function assignColumnBuckets(
  unplaced: ReadonlyArray<LayoutNodeInput>,
  numCols: number,
  inDeg: ReadonlyMap<string, number>,
  outDeg: ReadonlyMap<string, number>,
): LayoutNodeInput[][] {
  const buckets: LayoutNodeInput[][] = Array.from({ length: numCols }, () => []);
  for (const node of unplaced) {
    const role = classifySemanticRole(node);
    const i = inDeg.get(node.id) ?? 0, o = outDeg.get(node.id) ?? 0;
    let col = Math.floor(numCols / 2);
    if (numCols === 1) col = 0;
    else if (role === 'left' || (role === 'neutral' && i === 0 && o > 0)) col = 0;
    else if (role === 'right' || (role === 'neutral' && i > 0 && o === 0)) col = numCols - 1;
    else if (numCols >= 4 && o > i) col = 1;
    else if (numCols >= 4 && i > o) col = numCols - 2;
    buckets[col]!.push(node);
  }
  // Rebalance heavily skewed columns (> 6 nodes) into adjacent columns
  for (let c = 0; numCols > 1 && c < numCols; c++) {
    while (buckets[c]!.length > 6) {
      let bestAlt = -1, bestPenalty = Infinity;
      for (let alt = 0; alt < numCols; alt++) {
        if (alt === c || buckets[alt]!.length >= 6) continue;
        const p = Math.abs(alt - c) * 1.5 + buckets[alt]!.length;
        if (p < bestPenalty) {
          bestPenalty = p;
          bestAlt = alt;
        }
      }
      if (bestAlt === -1) break;
      buckets[bestAlt]!.push(buckets[c]!.pop()!);
    }
  }
  return buckets;
}

/** Deterministic layered + collision-free spatial layout for the `940 × 500` SVG canvas. */
export function computeLayeredGraphLayout(
  nodes: ReadonlyArray<LayoutNodeInput>,
  edges: ReadonlyArray<LayoutEdgeInput>,
  config?: LayoutBoundsConfig,
): ComputedNodePosition[] {
  if (nodes.length === 0) return [];
  const minX = config?.minX ?? 90, maxX = config?.maxX ?? 850;
  const minY = config?.minY ?? 70, maxY = config?.maxY ?? 430;
  const cardWidth = config?.cardWidth ?? 186, cardHeight = config?.cardHeight ?? 62;
  const reqDx = cardWidth + (config?.minGapX ?? 4), reqDy = cardHeight + (config?.minGapY ?? 8);
  const baseMinDist = config?.minEuclideanSep ?? 70;

  const sortedNodes = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const totalCount = sortedNodes.length;
  const minDist = totalCount <= 30 ? baseMinDist : Math.max(34, Math.floor(baseMinDist * Math.sqrt(30 / totalCount)));

  const overlapsCard = (x1: number, y1: number, x2: number, y2: number) => Math.abs(x1 - x2) < cardWidth && Math.abs(y1 - y2) < cardHeight;
  const collides = (x1: number, y1: number, x2: number, y2: number) => {
    const dx = Math.abs(x1 - x2), dy = Math.abs(y1 - y2);
    return (dx < cardWidth && dy < cardHeight) || (dx < reqDx && dy < reqDy) || Math.hypot(dx, dy) < minDist;
  };

  const placedMap = new Map<string, ComputedNodePosition>();
  const unplaced: LayoutNodeInput[] = [];
  for (const n of sortedNodes) {
    if (Number.isFinite(n.existingLayoutX) && Number.isFinite(n.existingLayoutY)) {
      placedMap.set(n.id, { id: n.id, layoutX: n.existingLayoutX!, layoutY: n.existingLayoutY!, preserved: true });
    } else {
      unplaced.push(n);
    }
  }
  if (unplaced.length === 0) return nodes.map((n) => placedMap.get(n.id)!);

  const validIds = new Set(sortedNodes.map((n) => n.id));
  const inDeg = new Map<string, number>(), outDeg = new Map<string, number>();
  const neighbors = new Map<string, string[]>(sortedNodes.map((n) => [n.id, []]));
  const sortedEdges = edges
    .filter((e) => e.fromNodeId !== e.toNodeId && validIds.has(e.fromNodeId) && validIds.has(e.toNodeId))
    .sort((a, b) => `${a.fromNodeId}|${a.toNodeId}|${a.relationTypeId ?? ''}`.localeCompare(`${b.fromNodeId}|${b.toNodeId}|${b.relationTypeId ?? ''}`));
  for (const e of sortedEdges) {
    outDeg.set(e.fromNodeId, (outDeg.get(e.fromNodeId) ?? 0) + 1);
    inDeg.set(e.toNodeId, (inDeg.get(e.toNodeId) ?? 0) + 1);
    if (!neighbors.get(e.fromNodeId)!.includes(e.toNodeId)) neighbors.get(e.fromNodeId)!.push(e.toNodeId);
    if (!neighbors.get(e.toNodeId)!.includes(e.fromNodeId)) neighbors.get(e.toNodeId)!.push(e.fromNodeId);
  }

  // 5x6 maximal-packing lattice ([90,280,470,660,850] x [70,142,214,286,358,430])
  const grid5X = [0, 1, 2, 3, 4].map((i) => round1(clamp(minX + ((maxX - minX) * i) / 4, minX, maxX)));
  const grid6Y = [0, 1, 2, 3, 4, 5].map((j) => round1(clamp(minY + ((maxY - minY) * j) / 5, minY, maxY)));
  const colXCoords = totalCount === 1 ? [grid5X[2]!] : totalCount <= 3 ? [grid5X[1]!, grid5X[3]!]
    : totalCount <= 12 ? [grid5X[0]!, grid5X[2]!, grid5X[4]!]
      : totalCount <= 20 ? [grid5X[0]!, grid5X[1]!, grid5X[3]!, grid5X[4]!] : [...grid5X];

  const colBuckets = assignColumnBuckets(unplaced, colXCoords.length, inDeg, outDeg);
  const idealPos = new Map<string, Point>();
  const assignIdealYs = () => colBuckets.forEach((b, c) => b.forEach((n, i) => {
    const y = b.length === 1 ? (minY + maxY) / 2 : minY + ((maxY - minY) * i) / (b.length - 1);
    idealPos.set(n.id, { x: colXCoords[c]!, y: clamp(y, minY, maxY) });
  }));
  colBuckets.forEach((b) => b.sort((a, z) => nodeSortKey(a).localeCompare(nodeSortKey(z))));
  assignIdealYs();

  // 2-pass Barycenter ordering within columns
  const baryOf = (id: string): number => {
    const ys = (neighbors.get(id) ?? []).map((nid) => placedMap.get(nid)?.layoutY ?? idealPos.get(nid)?.y).filter((y): y is number => y !== undefined);
    return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : idealPos.get(id)?.y ?? (minY + maxY) / 2;
  };
  for (let sweep = 0; sweep < 2; sweep++) {
    colBuckets.forEach((b) => b.sort((a, z) => {
      const diff = baryOf(a.id) - baryOf(z.id);
      return Math.abs(diff) > 1e-4 ? diff : nodeSortKey(a).localeCompare(nodeSortKey(z));
    }));
    assignIdealYs();
  }

  // Bias unplaced nodes connected to pinned nodes toward adjacent positions
  for (const node of unplaced) {
    const cur = idealPos.get(node.id)!;
    const pinnedNbrs = (neighbors.get(node.id) ?? []).map((id) => placedMap.get(id)).filter((p): p is ComputedNodePosition => Boolean(p?.preserved));
    if (!pinnedNbrs.length) continue;
    const avgX = pinnedNbrs.reduce((s, p) => s + p.layoutX, 0) / pinnedNbrs.length;
    const avgY = pinnedNbrs.reduce((s, p) => s + p.layoutY, 0) / pinnedNbrs.length;
    const role = classifySemanticRole(node);
    const tx = role === 'left' && avgX > minX + 220 ? clamp(avgX - 280, minX, maxX)
      : role === 'right' && avgX < maxX - 220 ? clamp(avgX + 280, minX, maxX) : cur.x;
    idealPos.set(node.id, { x: clamp(cur.x * 0.55 + tx * 0.45, minX, maxX), y: clamp(cur.y * 0.45 + avgY * 0.55, minY, maxY) });
  }

  const primaryLattice = grid5X.flatMap((x) => grid6Y.map((y) => ({ x, y })));
  const primarySet = new Set(primaryLattice.map((p) => `${p.x}|${p.y}`));
  const secXs = Array.from(new Set([...grid5X, ...[150, 790, 215, 345, 595, 725].map((x) => round1(clamp(x, minX, maxX)))]));
  const secYs = Array.from(new Set([...grid6Y, ...[100, 210, 315, 425, 175, 250, 390].map((y) => round1(clamp(y, minY, maxY)))]));
  const secondaryLattice = secXs.flatMap((x) => secYs.map((y) => ({ x, y }))).filter((p) => !primarySet.has(`${p.x}|${p.y}`));
  const baseFineXs = buildSteppedAxis(minX, maxX, 15);
  const baseFineYs = buildSteppedAxis(minY, maxY, 10);
  const baseFineGrid = baseFineXs.flatMap((x) => baseFineYs.map((y) => ({ x, y })));

  const orderedUnplaced = colBuckets.flat();
  const snappedIds = new Set<string>();
  for (const node of orderedUnplaced) {
    const target = idealPos.get(node.id)!;
    const existing = Array.from(placedMap.values());
    let chosen = pickBestCandidate(primaryLattice, target, existing, collides);
    if (chosen) snappedIds.add(node.id);
    else chosen = pickBestCandidate(secondaryLattice, target, existing, collides) ?? pickBestCandidate(baseFineGrid, target, existing, collides);
    // Pass 3: exact cardWidth x cardHeight tight-tangent scan around off-grid pinned nodes
    if (!chosen) {
      const exactXs = uniqSorted([...baseFineXs, ...existing.flatMap((p) => [round1(clamp(p.layoutX - cardWidth, minX, maxX)), round1(clamp(p.layoutX + cardWidth, minX, maxX))])]);
      const exactYs = uniqSorted([...baseFineYs, ...existing.flatMap((p) => [round1(clamp(p.layoutY - cardHeight, minY, maxY)), round1(clamp(p.layoutY + cardHeight, minY, maxY))])]);
      chosen = pickBestCandidate(exactXs.flatMap((x) => exactYs.map((y) => ({ x, y }))), target, existing, overlapsCard);
    }
    // Pass 4: ultra-dense fallback (N > 30) maximizing normalized rectangular clearance
    if (!chosen) {
      const denseXs = uniqSorted([...baseFineXs, ...[0, 1, 2, 3].map((i) => round1((grid5X[i]! + grid5X[i + 1]!) / 2))]);
      const denseYs = uniqSorted([...baseFineYs, ...[0, 1, 2, 3, 4].map((j) => round1((grid6Y[j]! + grid6Y[j + 1]!) / 2))]);
      let bestRect = -1, bestEuclid = -1, bestDist = Infinity;
      for (const gx of denseXs) {
        for (const gy of denseYs) {
          let minRect = Infinity, minEuclid = Infinity;
          for (const p of existing) {
            const dx = Math.abs(gx - p.layoutX), dy = Math.abs(gy - p.layoutY);
            minRect = Math.min(minRect, Math.max(dx / cardWidth, dy / cardHeight));
            minEuclid = Math.min(minEuclid, Math.hypot(dx, dy));
          }
          const dist = Math.abs(gx - target.x) * 1.15 + Math.abs(gy - target.y);
          if (minRect > bestRect + 1e-6 || (Math.abs(minRect - bestRect) <= 1e-6 && (minEuclid > bestEuclid + 1e-6 || (Math.abs(minEuclid - bestEuclid) <= 1e-6 && dist < bestDist)))) {
            bestRect = minRect;
            bestEuclid = minEuclid;
            bestDist = dist;
            chosen = { x: gx, y: gy };
          }
        }
      }
    }
    const finalPt = chosen ?? target;
    placedMap.set(node.id, { id: node.id, layoutX: round1(clamp(finalPt.x, minX, maxX)), layoutY: round1(clamp(finalPt.y, minY, maxY)), preserved: false });
  }

  // Collision-guarded relaxation on off-lattice unplaced nodes ONLY
  const evalAt = (selfId: string, x: number, y: number) => {
    let cardOv = false, padCol = false, minRect = Infinity;
    for (const o of placedMap.values()) {
      if (o.id === selfId) continue;
      if (overlapsCard(x, y, o.layoutX, o.layoutY)) cardOv = true;
      if (collides(x, y, o.layoutX, o.layoutY)) padCol = true;
      minRect = Math.min(minRect, Math.max(Math.abs(x - o.layoutX) / cardWidth, Math.abs(y - o.layoutY) / cardHeight));
    }
    return { cardOv, padCol, minRect };
  };
  for (let iter = 0; iter < 20; iter++) {
    for (const node of orderedUnplaced) {
      if (snappedIds.has(node.id)) continue;
      const cur = placedMap.get(node.id)!, target = idealPos.get(node.id)!;
      const curStat = evalAt(node.id, cur.layoutX, cur.layoutY);
      let fx = (target.x - cur.layoutX) * 0.12, fy = (target.y - cur.layoutY) * 0.12;
      for (const o of placedMap.values()) {
        if (o.id === node.id) continue;
        const dx = cur.layoutX - o.layoutX, dy = cur.layoutY - o.layoutY;
        if (Math.abs(dx) < reqDx * 1.15 && Math.abs(dy) < reqDy * 1.15) {
          fx += (reqDx * 1.15 - Math.abs(dx)) * 0.08 * (dx >= 0 ? 1 : -1);
          fy += (reqDy * 1.15 - Math.abs(dy)) * 0.14 * (dy >= 0 ? 1 : -1);
        }
      }
      const candX = round1(clamp(cur.layoutX + clamp(fx, -14, 14), minX, maxX));
      const candY = round1(clamp(cur.layoutY + clamp(fy, -10, 10), minY, maxY));
      const nextStat = evalAt(node.id, candX, candY);
      if ((!curStat.cardOv && nextStat.cardOv) || (!curStat.padCol && nextStat.padCol) || (curStat.cardOv && nextStat.minRect < curStat.minRect - 1e-6)) continue;
      cur.layoutX = candX;
      cur.layoutY = candY;
    }
  }
  return nodes.map((n) => placedMap.get(n.id)!);
}
