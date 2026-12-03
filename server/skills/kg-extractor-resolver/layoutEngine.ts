export interface LayoutNodeInput {
  id: string;
  canonicalName: string;
  primaryTypeId: string;
  entityTypeName?: string;
  /** Non-null finite coords from DB are 100% pinned and NEVER altered */
  existingLayoutX?: number | null;
  existingLayoutY?: number | null;
}

export interface LayoutEdgeInput {
  fromNodeId: string;
  toNodeId: string;
  relationTypeId?: string;
}

export interface LayoutBoundsConfig {
  canvasWidth?: number;
  canvasHeight?: number;
  minX?: number;
  maxX?: number;
  minY?: number;
  maxY?: number;
  cardWidth?: number;
  cardHeight?: number;
  minGapX?: number;
  minGapY?: number;
  minEuclideanSep?: number;
}

export interface ComputedNodePosition {
  id: string;
  layoutX: number;
  layoutY: number;
  preserved: boolean;
}

function clamp(val: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, val));
}

function round1(val: number): number {
  const rounded = Math.round(val * 10) / 10;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function classifySemanticRole(node: LayoutNodeInput): 'left' | 'middle' | 'right' | 'neutral' {
  const text = `${node.primaryTypeId} ${node.entityTypeName ?? ''}`.toLowerCase();
  if (/(actor|person|resident|commuter|user|group|stakeholder|human|行动|居民|人物|主体)/.test(text)) {
    return 'left';
  }
  if (
    /(record|ticket|work.?order|incident|condition|fault|hazard|outcome|governance|policy|audit|工单|记录|故障|事件|盲区)/.test(
      text,
    )
  ) {
    return 'right';
  }
  if (/(place|corridor|alley|street|zone|site|asset|hardware|lamp|relay|device|空间|地点|设施|路灯|硬件)/.test(text)) {
    return 'middle';
  }
  return 'neutral';
}

/**
 * Deterministic, zero-randomness layered + collision-free spatial layout engine
 * for the `940 × 500` GraphStudioStage SVG canvas (`x ∈ [90, 850]`, `y ∈ [70, 430]`).
 *
 * Guarantees:
 * 1. 100% exact coordinate preservation for all nodes with finite `(existingLayoutX, existingLayoutY)`.
 * 2. Zero `186 × 62` card bounding-box collisions and minimum Euclidean separation for all placed nodes
 *    (up to canvas packing capacity, scaling gracefully for ultra-dense graphs).
 * 3. Deterministic output independent of call timing (`0` uses of `Math.random()`).
 */
export function computeLayeredGraphLayout(
  nodes: ReadonlyArray<LayoutNodeInput>,
  edges: ReadonlyArray<LayoutEdgeInput>,
  config?: LayoutBoundsConfig,
): ComputedNodePosition[] {
  if (nodes.length === 0) {
    return [];
  }

  const minX = config?.minX ?? 90;
  const maxX = config?.maxX ?? 850;
  const minY = config?.minY ?? 70;
  const maxY = config?.maxY ?? 430;
  const cardWidth = config?.cardWidth ?? 186;
  const cardHeight = config?.cardHeight ?? 62;
  const minGapX = config?.minGapX ?? 4;
  const minGapY = config?.minGapY ?? 8;
  const baseReqDx = cardWidth + minGapX; // 190px default -> 5 cols in [90..850]
  const baseReqDy = cardHeight + minGapY; // 70px default -> 6 rows in [70..430]
  const baseMinDist = config?.minEuclideanSep ?? 70;

  // Sort internally by id ASC so layout is 100% invariant to input array permutation
  const sortedNodes = [...nodes].sort((a, b) => a.id.localeCompare(b.id));
  const totalCount = sortedNodes.length;

  const reqDx = baseReqDx;
  const reqDy = baseReqDy;
  const minDist =
    totalCount <= 30
      ? baseMinDist
      : Math.max(34, Math.floor(baseMinDist * Math.sqrt(30 / totalCount)));

  const overlapsCard = (x1: number, y1: number, x2: number, y2: number): boolean =>
    Math.abs(x1 - x2) < cardWidth && Math.abs(y1 - y2) < cardHeight;

  const collides = (x1: number, y1: number, x2: number, y2: number): boolean => {
    const dx = Math.abs(x1 - x2);
    const dy = Math.abs(y1 - y2);
    if (dx < cardWidth && dy < cardHeight) return true;
    if (dx < reqDx && dy < reqDy) return true;
    return Math.hypot(dx, dy) < minDist;
  };

  const placedMap = new Map<string, ComputedNodePosition>();
  const unplaced: LayoutNodeInput[] = [];

  for (const node of sortedNodes) {
    if (
      typeof node.existingLayoutX === 'number' &&
      Number.isFinite(node.existingLayoutX) &&
      typeof node.existingLayoutY === 'number' &&
      Number.isFinite(node.existingLayoutY)
    ) {
      placedMap.set(node.id, {
        id: node.id,
        layoutX: node.existingLayoutX,
        layoutY: node.existingLayoutY,
        preserved: true,
      });
    } else {
      unplaced.push(node);
    }
  }

  if (unplaced.length === 0) {
    return nodes.map((n) => placedMap.get(n.id)!);
  }

  // Build adjacency & degree statistics over valid node IDs
  const validNodeIds = new Set(sortedNodes.map((n) => n.id));
  const inDegree = new Map<string, number>();
  const outDegree = new Map<string, number>();
  const neighbors = new Map<string, string[]>();

  for (const n of sortedNodes) {
    inDegree.set(n.id, 0);
    outDegree.set(n.id, 0);
    neighbors.set(n.id, []);
  }

  const sortedEdges = [...edges]
    .filter(
      (e) =>
        e.fromNodeId !== e.toNodeId &&
        validNodeIds.has(e.fromNodeId) &&
        validNodeIds.has(e.toNodeId),
    )
    .sort((a, b) =>
      `${a.fromNodeId}|${a.toNodeId}|${a.relationTypeId ?? ''}`.localeCompare(
        `${b.fromNodeId}|${b.toNodeId}|${b.relationTypeId ?? ''}`,
      ),
    );

  for (const edge of sortedEdges) {
    outDegree.set(edge.fromNodeId, (outDegree.get(edge.fromNodeId) ?? 0) + 1);
    inDegree.set(edge.toNodeId, (inDegree.get(edge.toNodeId) ?? 0) + 1);
    const fList = neighbors.get(edge.fromNodeId)!;
    if (!fList.includes(edge.toNodeId)) fList.push(edge.toNodeId);
    const tList = neighbors.get(edge.toNodeId)!;
    if (!tList.includes(edge.fromNodeId)) tList.push(edge.fromNodeId);
  }

  // 5 x 6 = 30 maximal-packing lattice ([90, 280, 470, 660, 850] x [70, 142, 214, 286, 358, 430])
  const grid5X = [0, 1, 2, 3, 4].map((i) =>
    round1(clamp(minX + ((maxX - minX) * i) / 4, minX, maxX)),
  );
  const grid6Y = [0, 1, 2, 3, 4, 5].map((j) =>
    round1(clamp(minY + ((maxY - minY) * j) / 5, minY, maxY)),
  );

  const numCols =
    totalCount === 1
      ? 1
      : totalCount <= 3
      ? 2
      : totalCount <= 12
      ? 3
      : totalCount <= 20
      ? 4
      : 5;

  // Nested subsets of grid5X so batch & incremental waves never fragment the 30-card lattice
  const colXCoords: number[] =
    numCols === 1
      ? [grid5X[2]!]
      : numCols === 2
      ? [grid5X[1]!, grid5X[3]!]
      : numCols === 3
      ? [grid5X[0]!, grid5X[2]!, grid5X[4]!]
      : numCols === 4
      ? [grid5X[0]!, grid5X[1]!, grid5X[3]!, grid5X[4]!]
      : [...grid5X];

  // Assign each unplaced node to an ideal column
  const colBuckets: LayoutNodeInput[][] = Array.from({ length: numCols }, () => []);
  const assignedCol = new Map<string, number>();

  for (const node of unplaced) {
    const role = classifySemanticRole(node);
    const inDeg = inDegree.get(node.id) ?? 0;
    const outDeg = outDegree.get(node.id) ?? 0;
    let col = Math.floor(numCols / 2);

    if (numCols === 1) {
      col = 0;
    } else if (role === 'left' || (role === 'neutral' && inDeg === 0 && outDeg > 0)) {
      col = 0;
    } else if (role === 'right' || (role === 'neutral' && inDeg > 0 && outDeg === 0)) {
      col = numCols - 1;
    } else if (numCols >= 4 && outDeg > inDeg) {
      col = 1;
    } else if (numCols >= 4 && inDeg > outDeg) {
      col = numCols - 2;
    }

    assignedCol.set(node.id, col);
    colBuckets[col]!.push(node);
  }

  // Rebalance heavily skewed columns (> 6 nodes) into adjacent columns
  if (numCols > 1) {
    for (let c = 0; c < numCols; c++) {
      while (colBuckets[c]!.length > 6) {
        let bestAlt = -1;
        let bestLen = Infinity;
        for (let alt = 0; alt < numCols; alt++) {
          if (alt === c) continue;
          const penalty = Math.abs(alt - c) * 1.5 + colBuckets[alt]!.length;
          if (colBuckets[alt]!.length < 6 && penalty < bestLen) {
            bestLen = penalty;
            bestAlt = alt;
          }
        }
        if (bestAlt === -1) break;
        const overflow = colBuckets[c]!.pop()!;
        assignedCol.set(overflow.id, bestAlt);
        colBuckets[bestAlt]!.push(overflow);
      }
    }
  }

  // Deterministic initial sort & 2-pass Barycenter ordering within columns
  const idealPos = new Map<string, { x: number; y: number }>();

  const assignColumnIdealYs = () => {
    for (let c = 0; c < numCols; c++) {
      const bucket = colBuckets[c]!;
      const count = bucket.length;
      for (let i = 0; i < count; i++) {
        const y =
          count === 1
            ? (minY + maxY) / 2
            : minY + ((maxY - minY) * i) / (count - 1);
        idealPos.set(bucket[i]!.id, {
          x: colXCoords[c]!,
          y: clamp(y, minY, maxY),
        });
      }
    }
  };

  for (let c = 0; c < numCols; c++) {
    colBuckets[c]!.sort((a, b) =>
      `${a.primaryTypeId}|${a.canonicalName}|${a.id}`.localeCompare(
        `${b.primaryTypeId}|${b.canonicalName}|${b.id}`,
      ),
    );
  }
  assignColumnIdealYs();

  for (let sweep = 0; sweep < 2; sweep++) {
    for (let c = 0; c < numCols; c++) {
      colBuckets[c]!.sort((a, b) => {
        const bary = (nodeId: string): number => {
          const nbrs = neighbors.get(nodeId) ?? [];
          let sumY = 0;
          let cnt = 0;
          for (const nid of nbrs) {
            const pinned = placedMap.get(nid);
            if (pinned) {
              sumY += pinned.layoutY;
              cnt++;
            } else {
              const idp = idealPos.get(nid);
              if (idp) {
                sumY += idp.y;
                cnt++;
              }
            }
          }
          return cnt > 0 ? sumY / cnt : idealPos.get(nodeId)?.y ?? (minY + maxY) / 2;
        };
        const diff = bary(a.id) - bary(b.id);
        if (Math.abs(diff) > 1e-4) return diff;
        return `${a.primaryTypeId}|${a.canonicalName}|${a.id}`.localeCompare(
          `${b.primaryTypeId}|${b.canonicalName}|${b.id}`,
        );
      });
    }
    assignColumnIdealYs();
  }

  // Bias unplaced nodes connected to pinned nodes toward clean adjacent positions
  for (const node of unplaced) {
    const curIdeal = idealPos.get(node.id)!;
    const pinnedNbrs = (neighbors.get(node.id) ?? [])
      .map((nid) => placedMap.get(nid))
      .filter((p): p is ComputedNodePosition => Boolean(p && p.preserved));

    if (pinnedNbrs.length > 0) {
      const avgX = pinnedNbrs.reduce((acc, p) => acc + p.layoutX, 0) / pinnedNbrs.length;
      const avgY = pinnedNbrs.reduce((acc, p) => acc + p.layoutY, 0) / pinnedNbrs.length;
      const role = classifySemanticRole(node);
      let targetX = curIdeal.x;
      if (role === 'left' && avgX > minX + 220) {
        targetX = clamp(avgX - 280, minX, maxX);
      } else if (role === 'right' && avgX < maxX - 220) {
        targetX = clamp(avgX + 280, minX, maxX);
      }
      idealPos.set(node.id, {
        x: clamp(curIdeal.x * 0.55 + targetX * 0.45, minX, maxX),
        y: clamp(curIdeal.y * 0.45 + avgY * 0.55, minY, maxY),
      });
    }
  }

  // Primary 5x6 maximal-packing lattice AHEAD of any off-grid secondary candidates
  const primaryLattice: Array<{ x: number; y: number }> = [];
  for (const cx of grid5X) {
    for (const cy of grid6Y) {
      primaryLattice.push({ x: cx, y: cy });
    }
  }

  const secondaryXs = Array.from(
    new Set([150, 790, 215, 345, 595, 725].map((x) => round1(clamp(x, minX, maxX)))),
  );
  const secondaryYs = Array.from(
    new Set([100, 210, 315, 425, 175, 250, 390].map((y) => round1(clamp(y, minY, maxY)))),
  );
  const secondaryLattice: Array<{ x: number; y: number }> = [];
  for (const cx of Array.from(new Set([...grid5X, ...secondaryXs]))) {
    for (const cy of Array.from(new Set([...grid6Y, ...secondaryYs]))) {
      if (!primaryLattice.some((p) => p.x === cx && p.y === cy)) {
        secondaryLattice.push({ x: cx, y: cy });
      }
    }
  }

  const baseFineXs: number[] = [];
  for (let gx = minX; gx < maxX; gx += 15) {
    baseFineXs.push(round1(gx));
  }
  baseFineXs.push(round1(maxX));

  const baseFineYs: number[] = [];
  for (let gy = minY; gy < maxY; gy += 10) {
    baseFineYs.push(round1(gy));
  }
  baseFineYs.push(round1(maxY));

  // Place unplaced nodes greedily in column-major order onto collision-free slots
  const orderedUnplaced = colBuckets.flat();
  const snappedToPrimaryIds = new Set<string>();

  for (const node of orderedUnplaced) {
    const target = idealPos.get(node.id)!;
    const existingPositions = Array.from(placedMap.values());

    let chosen: { x: number; y: number } | null = null;
    let bestScore = Infinity;

    // Pass 1: Primary 5x6 maximal-packing lattice (zero fragmentation across N <= 30 & multi-wave runs)
    for (const cand of primaryLattice) {
      const hit = existingPositions.some((p) => collides(cand.x, cand.y, p.layoutX, p.layoutY));
      if (hit) continue;
      const score = Math.abs(cand.x - target.x) * 1.15 + Math.abs(cand.y - target.y);
      if (score < bestScore) {
        bestScore = score;
        chosen = cand;
      }
    }

    if (chosen) {
      snappedToPrimaryIds.add(node.id);
    }

    // Pass 2: Secondary lattice + padded reqDx x reqDy fine-grid scan (stepX = 15, stepY = 10)
    if (!chosen) {
      for (const cand of secondaryLattice) {
        const hit = existingPositions.some((p) => collides(cand.x, cand.y, p.layoutX, p.layoutY));
        if (hit) continue;
        const score = Math.abs(cand.x - target.x) * 1.15 + Math.abs(cand.y - target.y);
        if (score < bestScore) {
          bestScore = score;
          chosen = cand;
        }
      }
    }

    if (!chosen) {
      for (const gx of baseFineXs) {
        for (const gy of baseFineYs) {
          const hit = existingPositions.some((p) => collides(gx, gy, p.layoutX, p.layoutY));
          if (hit) continue;
          const score = Math.abs(gx - target.x) * 1.15 + Math.abs(gy - target.y);
          if (score < bestScore) {
            bestScore = score;
            chosen = { x: gx, y: gy };
          }
        }
      }
    }

    // Pass 3: Exact non-overlapping cardWidth x cardHeight (186 x 62) fine-grid + tight-tangent scan
    // Handles tight packing around custom off-grid pinned nodes (e.g. Case #04 x = 150, 445, 765)
    if (!chosen) {
      const exactXsSet = new Set<number>(baseFineXs);
      const exactYsSet = new Set<number>(baseFineYs);
      for (const p of existingPositions) {
        exactXsSet.add(round1(clamp(p.layoutX - cardWidth, minX, maxX)));
        exactXsSet.add(round1(clamp(p.layoutX + cardWidth, minX, maxX)));
        exactYsSet.add(round1(clamp(p.layoutY - cardHeight, minY, maxY)));
        exactYsSet.add(round1(clamp(p.layoutY + cardHeight, minY, maxY)));
      }
      const exactXs = Array.from(exactXsSet).sort((a, b) => a - b);
      const exactYs = Array.from(exactYsSet).sort((a, b) => a - b);

      for (const gx of exactXs) {
        for (const gy of exactYs) {
          const hitOverlap = existingPositions.some((p) =>
            overlapsCard(gx, gy, p.layoutX, p.layoutY),
          );
          if (hitOverlap) continue;
          const score = Math.abs(gx - target.x) * 1.15 + Math.abs(gy - target.y);
          if (score < bestScore) {
            bestScore = score;
            chosen = { x: gx, y: gy };
          }
        }
      }
    }

    // Pass 4: Ultra-dense fallback (N > 30 only, when >30 cards exceed canvas packing capacity)
    // Maximizes normalized rectangular clearance max(|dx|/cardWidth, |dy|/cardHeight) with Euclidean tie-breaker
    if (!chosen) {
      let bestRectClear = -1;
      let bestEuclidTie = -1;
      let bestTargetDist = Infinity;

      const interstitialXs = [0, 1, 2, 3].map((i) => round1((grid5X[i]! + grid5X[i + 1]!) / 2));
      const interstitialYs = [0, 1, 2, 3, 4].map((j) => round1((grid6Y[j]! + grid6Y[j + 1]!) / 2));
      const denseXs = Array.from(new Set([...baseFineXs, ...interstitialXs])).sort((a, b) => a - b);
      const denseYs = Array.from(new Set([...baseFineYs, ...interstitialYs])).sort((a, b) => a - b);

      for (const gx of denseXs) {
        for (const gy of denseYs) {
          let minRect = Infinity;
          let minEuclid = Infinity;
          for (const p of existingPositions) {
            const dx = Math.abs(gx - p.layoutX);
            const dy = Math.abs(gy - p.layoutY);
            const rectNorm = Math.max(dx / cardWidth, dy / cardHeight);
            if (rectNorm < minRect) minRect = rectNorm;
            const euclid = Math.hypot(dx, dy);
            if (euclid < minEuclid) minEuclid = euclid;
          }
          const targetDist = Math.abs(gx - target.x) * 1.15 + Math.abs(gy - target.y);
          const isBetter =
            minRect > bestRectClear + 1e-6 ||
            (Math.abs(minRect - bestRectClear) <= 1e-6 &&
              (minEuclid > bestEuclidTie + 1e-6 ||
                (Math.abs(minEuclid - bestEuclidTie) <= 1e-6 && targetDist < bestTargetDist)));

          if (isBetter) {
            bestRectClear = minRect;
            bestEuclidTie = minEuclid;
            bestTargetDist = targetDist;
            chosen = { x: gx, y: gy };
          }
        }
      }
    }

    const finalPt = chosen ?? { x: clamp(target.x, minX, maxX), y: clamp(target.y, minY, maxY) };
    placedMap.set(node.id, {
      id: node.id,
      layoutX: round1(clamp(finalPt.x, minX, maxX)),
      layoutY: round1(clamp(finalPt.y, minY, maxY)),
      preserved: false,
    });
  }

  // Deterministic collision-guarded relaxation polish on off-lattice unplaced nodes ONLY
  // (Nodes snapped to the 5x6 primary lattice stay crisp on-grid so incremental waves never fragment!)
  for (let iter = 0; iter < 20; iter++) {
    for (const node of orderedUnplaced) {
      if (snappedToPrimaryIds.has(node.id)) continue;

      const cur = placedMap.get(node.id)!;
      const target = idealPos.get(node.id)!;

      let hadCardOverlap = false;
      let hadPaddedCollision = false;
      let curMinRectClear = Infinity;

      for (const other of placedMap.values()) {
        if (other.id === node.id) continue;
        if (overlapsCard(cur.layoutX, cur.layoutY, other.layoutX, other.layoutY)) {
          hadCardOverlap = true;
        }
        if (collides(cur.layoutX, cur.layoutY, other.layoutX, other.layoutY)) {
          hadPaddedCollision = true;
        }
        const rectNorm = Math.max(
          Math.abs(cur.layoutX - other.layoutX) / cardWidth,
          Math.abs(cur.layoutY - other.layoutY) / cardHeight,
        );
        if (rectNorm < curMinRectClear) curMinRectClear = rectNorm;
      }

      let fx = (target.x - cur.layoutX) * 0.12;
      let fy = (target.y - cur.layoutY) * 0.12;

      for (const other of placedMap.values()) {
        if (other.id === node.id) continue;
        const dx = cur.layoutX - other.layoutX;
        const dy = cur.layoutY - other.layoutY;
        const absDx = Math.abs(dx);
        const absDy = Math.abs(dy);
        if (absDx < reqDx * 1.15 && absDy < reqDy * 1.15) {
          const pushX = (reqDx * 1.15 - absDx) * 0.08 * (dx >= 0 ? 1 : -1);
          const pushY = (reqDy * 1.15 - absDy) * 0.14 * (dy >= 0 ? 1 : -1);
          fx += pushX;
          fy += pushY;
        }
      }

      const candX = round1(clamp(cur.layoutX + clamp(fx, -14, 14), minX, maxX));
      const candY = round1(clamp(cur.layoutY + clamp(fy, -10, 10), minY, maxY));

      let candHasCardOverlap = false;
      let candHasPaddedCollision = false;
      let candMinRectClear = Infinity;

      for (const other of placedMap.values()) {
        if (other.id === node.id) continue;
        if (overlapsCard(candX, candY, other.layoutX, other.layoutY)) {
          candHasCardOverlap = true;
        }
        if (collides(candX, candY, other.layoutX, other.layoutY)) {
          candHasPaddedCollision = true;
        }
        const rectNorm = Math.max(
          Math.abs(candX - other.layoutX) / cardWidth,
          Math.abs(candY - other.layoutY) / cardHeight,
        );
        if (rectNorm < candMinRectClear) candMinRectClear = rectNorm;
      }

      // NEVER introduce a 186x62 card overlap or padded collision where none existed!
      if (!hadCardOverlap && candHasCardOverlap) continue;
      if (!hadPaddedCollision && candHasPaddedCollision) continue;
      if (hadCardOverlap && candMinRectClear < curMinRectClear - 1e-6) continue;

      cur.layoutX = candX;
      cur.layoutY = candY;
    }
  }

  return nodes.map((n) => placedMap.get(n.id)!);
}
