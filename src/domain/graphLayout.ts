import type { EdgeNature, GraphCanvasFilter } from './data';
import type {
  CanonicalGraphNode,
  DerivedGraphEdge,
  DerivedKnowledgeGraph,
} from './workspace';

export type GraphScopeMode = 'core' | 'full';

export interface NodeCoord {
  x: number;
  y: number;
}

export interface NodeMetric {
  crossSourceCount: number;
  degree: number;
  radius: number;
  isHub: boolean;
  hasTensionOrHypothesis: boolean;
}

export interface GraphSubgraphOptions {
  scopeMode: GraphScopeMode;
  sourceFilterId?: string | null;
  entityTypeFilterId?: string | null;
  canvasFilter?: GraphCanvasFilter | null;
  focusNodeId?: string | null;
  focusHops?: 1 | 2;
}

export interface GraphSubgraphResult {
  nodes: CanonicalGraphNode[];
  edges: DerivedGraphEdge[];
  totalNodeCount: number;
  totalEdgeCount: number;
  coreHubCount: number;
  tensionEdgeCount: number;
  metricsByNodeId: Map<string, NodeMetric>;
}

/**
 * Large graphs (>30 nodes) default to the cross-paper core skeleton + tension/hypothesis subgraph;
 * small graphs (<=30 nodes, e.g. Case #04's 7 nodes) default to full graph.
 */
export function getDefaultGraphScopeMode(nodeCount: number): GraphScopeMode {
  return nodeCount > 30 ? 'core' : 'full';
}

/**
 * Resolves the canonical epistemic nature of a graph edge (`observed` | `tension` | `hypothesis`).
 */
export function resolveCanonicalEdgeNature(edge: DerivedGraphEdge): EdgeNature {
  if (edge.edgeNature) {
    if ((edge.edgeNature as string) === 'confirmed') return 'observed';
    return edge.edgeNature;
  }
  const relUpper = `${edge.relationName} ${edge.relationLabel}`.toUpperCase();
  if (
    relUpper.includes('CONTRADICT') ||
    relUpper.includes('INVALIDATE') ||
    relUpper.includes('CONFLICT') ||
    relUpper.includes('矛盾') ||
    relUpper.includes('张力')
  ) {
    return 'tension';
  }
  if (edge.status === 'suggested' || edge.trustTier === 'high_stakes') {
    return 'hypothesis';
  }
  return 'observed';
}

/**
 * Computes per-node cross-paper coverage, edge degree, and gentle circle radius mapping.
 */
export function computeGraphNodeMetrics(
  graph: DerivedKnowledgeGraph,
): Map<string, NodeMetric> {
  const sourceSets = new Map<string, Set<string>>();
  const degrees = new Map<string, number>();
  const tensionTouch = new Set<string>();

  for (const node of graph.nodes) {
    sourceSets.set(node.id, new Set(node.sourceIds ?? []));
    degrees.set(node.id, 0);
  }

  for (const edge of graph.edges) {
    degrees.set(edge.fromNodeId, (degrees.get(edge.fromNodeId) ?? 0) + 1);
    degrees.set(edge.toNodeId, (degrees.get(edge.toNodeId) ?? 0) + 1);

    const fromSet = sourceSets.get(edge.fromNodeId);
    const toSet = sourceSets.get(edge.toNodeId);
    for (const sid of edge.sourceIds ?? []) {
      fromSet?.add(sid);
      toSet?.add(sid);
    }

    const nature = resolveCanonicalEdgeNature(edge);
    if (nature === 'tension' || nature === 'hypothesis') {
      tensionTouch.add(edge.fromNodeId);
      tensionTouch.add(edge.toNodeId);
    }
  }

  const metrics = new Map<string, NodeMetric>();
  for (const node of graph.nodes) {
    const crossSourceCount = sourceSets.get(node.id)?.size ?? 0;
    const degree = degrees.get(node.id) ?? 0;
    const radius = Math.round(
      Math.max(9, Math.min(20, 8.5 + crossSourceCount * 2.1 + Math.sqrt(degree) * 1.35)),
    );
    metrics.set(node.id, {
      crossSourceCount,
      degree,
      radius,
      isHub: crossSourceCount >= 2,
      hasTensionOrHypothesis: tensionTouch.has(node.id),
    });
  }

  return metrics;
}

/**
 * Extracts 1-hop or 2-hop neighborhood node IDs around `focusNodeId`.
 */
export function collectKHopNeighborhood(
  edges: ReadonlyArray<DerivedGraphEdge>,
  focusNodeId: string,
  hops: 1 | 2,
): Set<string> {
  const visited = new Set<string>([focusNodeId]);
  let frontier = new Set<string>([focusNodeId]);

  for (let step = 0; step < hops; step += 1) {
    const next = new Set<string>();
    for (const edge of edges) {
      if (frontier.has(edge.fromNodeId) && !visited.has(edge.toNodeId)) {
        visited.add(edge.toNodeId);
        next.add(edge.toNodeId);
      }
      if (frontier.has(edge.toNodeId) && !visited.has(edge.fromNodeId)) {
        visited.add(edge.fromNodeId);
        next.add(edge.fromNodeId);
      }
    }
    frontier = next;
    if (frontier.size === 0) break;
  }

  return visited;
}

/**
 * Produces the active Stage 03 subgraph according to scope (`core` vs `full`),
 * paper/source filter, entity-type filter, and optional 1-2 hop neighborhood focus.
 */
export function selectGraphSubgraph(
  graph: DerivedKnowledgeGraph,
  opts: GraphSubgraphOptions,
): GraphSubgraphResult {
  const metricsByNodeId = computeGraphNodeMetrics(graph);
  const tensionEdges = graph.edges.filter((e) => {
    const n = resolveCanonicalEdgeNature(e);
    return n === 'tension' || n === 'hypothesis';
  });

  const coreHubIds = new Set<string>();
  for (const node of graph.nodes) {
    if ((metricsByNodeId.get(node.id)?.crossSourceCount ?? 0) >= 2) {
      coreHubIds.add(node.id);
    }
  }

  let candidateNodes: CanonicalGraphNode[];
  let candidateEdges: DerivedGraphEdge[];

  if (opts.scopeMode === 'core' && graph.nodes.length > 30) {
    const keepIds = new Set<string>(coreHubIds);
    for (const edge of tensionEdges) {
      keepIds.add(edge.fromNodeId);
      keepIds.add(edge.toNodeId);
    }
    // Fallback: if a large synthetic graph has neither multi-source hubs nor tensions, keep top 28 by degree
    if (keepIds.size === 0) {
      const sorted = [...graph.nodes].sort(
        (a, b) =>
          (metricsByNodeId.get(b.id)?.degree ?? 0) -
          (metricsByNodeId.get(a.id)?.degree ?? 0),
      );
      for (const n of sorted.slice(0, 28)) keepIds.add(n.id);
    }

    candidateNodes = graph.nodes.filter((n) => keepIds.has(n.id));
    candidateEdges = graph.edges.filter(
      (e) => keepIds.has(e.fromNodeId) && keepIds.has(e.toNodeId),
    );
  } else {
    candidateNodes = [...graph.nodes];
    candidateEdges = [...graph.edges];
  }

  // Filter by source paper
  if (opts.sourceFilterId) {
    const sid = opts.sourceFilterId;
    const nodeIdsFromSource = new Set(
      candidateNodes
        .filter((n) => n.sourceIds.includes(sid))
        .map((n) => n.id),
    );
    for (const edge of candidateEdges) {
      if (edge.sourceIds.includes(sid)) {
        nodeIdsFromSource.add(edge.fromNodeId);
        nodeIdsFromSource.add(edge.toNodeId);
      }
    }
    candidateNodes = candidateNodes.filter((n) => nodeIdsFromSource.has(n.id));
    const finalSet = new Set(candidateNodes.map((n) => n.id));
    candidateEdges = candidateEdges.filter(
      (e) =>
        finalSet.has(e.fromNodeId) &&
        finalSet.has(e.toNodeId) &&
        (e.sourceIds.includes(sid) ||
          (nodeIdsFromSource.has(e.fromNodeId) && nodeIdsFromSource.has(e.toNodeId))),
    );
  }

  // Filter by entity type
  if (opts.entityTypeFilterId) {
    const matchingIds = new Set(
      candidateNodes
        .filter((n) => n.entityTypeId === opts.entityTypeFilterId)
        .map((n) => n.id),
    );
    candidateNodes = candidateNodes.filter((n) => matchingIds.has(n.id));
    candidateEdges = candidateEdges.filter(
      (e) => matchingIds.has(e.fromNodeId) && matchingIds.has(e.toNodeId),
    );
  }

  // 1-2 hop neighborhood focus
  if (opts.focusNodeId) {
    // Allow focusing on any node in the full graph even if we were in core mode
    const inCandidate = candidateNodes.some((n) => n.id === opts.focusNodeId);
    const poolNodes = inCandidate ? candidateNodes : graph.nodes;
    const poolEdges = inCandidate ? candidateEdges : graph.edges;
    const hopIds = collectKHopNeighborhood(
      poolEdges,
      opts.focusNodeId,
      opts.focusHops ?? 1,
    );
    candidateNodes = poolNodes.filter((n) => hopIds.has(n.id));
    const kept = new Set(candidateNodes.map((n) => n.id));
    candidateEdges = poolEdges.filter(
      (e) => kept.has(e.fromNodeId) && kept.has(e.toNodeId),
    );
  }

  return {
    nodes: candidateNodes,
    edges: candidateEdges,
    totalNodeCount: graph.nodes.length,
    totalEdgeCount: graph.edges.length,
    coreHubCount: coreHubIds.size,
    tensionEdgeCount: tensionEdges.length,
    metricsByNodeId,
  };
}

/** Case #04 golden preset coordinates (preserved for small 7-node default view). */
export const CASE_04_FIXED_COORDS: Record<string, NodeCoord> = {
  'node-lin': { x: 150, y: 118 },
  'node-east-alley': { x: 458, y: 82 },
  'node-south-street': { x: 150, y: 312 },
  'node-lamp-07': { x: 778, y: 120 },
  'node-wo-612': { x: 778, y: 392 },
  'node-blackout': { x: 468, y: 248 },
  'node-relay-r04': { x: 458, y: 416 },
};

function hashStringToUnit(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10000) / 10000;
}

/**
 * Computes deterministic, zero-NaN, anti-overlap 2D layout coordinates.
 * - For small graphs (<=30 nodes) that carry explicit server `layoutX`/`layoutY` or Case #04
 *   preset coordinates, preserves those exact coordinates for visual stability & test parity.
 * - For large graphs (>30 nodes) or unpositioned nodes, runs a deterministic radial-hub seeded
 *   force-directed layout followed by spatial-grid collision projection so 276+ nodes never stack.
 */
export function computeAntiOverlapLayout(
  nodes: ReadonlyArray<CanonicalGraphNode>,
  edges: ReadonlyArray<DerivedGraphEdge>,
  opts?: {
    width?: number;
    height?: number;
    minSeparation?: number;
  },
): Map<string, NodeCoord> {
  const result = new Map<string, NodeCoord>();
  if (nodes.length === 0) return result;

  const isSmallGraph = nodes.length <= 30;
  if (isSmallGraph) {
    const usedCoords: NodeCoord[] = [];
    const fallbackUnplaced: CanonicalGraphNode[] = [];

    for (const node of nodes) {
      if (
        typeof node.layoutX === 'number' &&
        Number.isFinite(node.layoutX) &&
        typeof node.layoutY === 'number' &&
        Number.isFinite(node.layoutY)
      ) {
        const pt = {
          x: Math.round(Math.max(88, Math.min(852, node.layoutX))),
          y: Math.round(Math.max(44, Math.min(456, node.layoutY))),
        };
        result.set(node.id, pt);
        usedCoords.push(pt);
      } else if (Object.prototype.hasOwnProperty.call(CASE_04_FIXED_COORDS, node.id)) {
        const pt = CASE_04_FIXED_COORDS[node.id]!;
        result.set(node.id, { ...pt });
        usedCoords.push(pt);
      } else {
        fallbackUnplaced.push(node);
      }
    }

    if (fallbackUnplaced.length === 0) {
      return result;
    }

    // Place remaining unpositioned small-graph nodes cleanly on non-overlapping concentric ring
    const cx = 470;
    const cy = 250;
    fallbackUnplaced.forEach((node, idx) => {
      const angle = (idx / Math.max(1, fallbackUnplaced.length)) * Math.PI * 2 - Math.PI / 2;
      const rx = 310;
      const ry = 172;
      let x = Math.round(cx + Math.cos(angle) * rx);
      let y = Math.round(cy + Math.sin(angle) * ry);
      // Push away if close to any existing coord
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const collides = usedCoords.some(
          (p) => Math.hypot(p.x - x, p.y - y) < 88,
        );
        if (!collides) break;
        const nextAngle = angle + (attempt + 1) * 0.35;
        x = Math.round(Math.max(96, Math.min(844, cx + Math.cos(nextAngle) * (rx * 0.85))));
        y = Math.round(Math.max(52, Math.min(448, cy + Math.sin(nextAngle) * (ry * 0.85))));
      }
      const pt = { x, y };
      result.set(node.id, pt);
      usedCoords.push(pt);
    });

    return result;
  }

  // Large-graph deterministic anti-overlap layout (supports 276+ nodes & 310+ edges smoothly)
  const count = nodes.length;
  const minSep = opts?.minSeparation ?? (count > 160 ? 54 : 68);
  const spreadScale = Math.sqrt(count) * (minSep * 1.18);
  const width = Math.max(opts?.width ?? 1200, spreadScale * 1.35);
  const height = Math.max(opts?.height ?? 800, spreadScale * 1.05);
  const cx = width / 2;
  const cy = height / 2;

  // Degree & cross-source importance for concentric hub seeding
  const degree = new Map<string, number>();
  for (const n of nodes) degree.set(n.id, 0);
  for (const e of edges) {
    degree.set(e.fromNodeId, (degree.get(e.fromNodeId) ?? 0) + 1);
    degree.set(e.toNodeId, (degree.get(e.toNodeId) ?? 0) + 1);
  }

  const ordered = [...nodes].sort((a, b) => {
    const sDiff = (b.sourceIds?.length ?? 0) - (a.sourceIds?.length ?? 0);
    if (sDiff !== 0) return sDiff;
    const dDiff = (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0);
    if (dDiff !== 0) return dDiff;
    return a.id.localeCompare(b.id);
  });

  // Phyllotaxis golden-angle spiral initialization (zero initial overlap, hubs at center)
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const posX = new Float64Array(count);
  const posY = new Float64Array(count);
  const indexById = new Map<string, number>();

  ordered.forEach((node, i) => {
    indexById.set(node.id, i);
    const radius = minSep * 0.78 * Math.sqrt(i + 0.5);
    const angle = i * goldenAngle + hashStringToUnit(node.id) * 0.15;
    posX[i] = cx + Math.cos(angle) * radius * 1.18;
    posY[i] = cy + Math.sin(angle) * radius * 0.92;
  });

  // Indexed edges for fast spring forces
  const edgePairs: Array<[number, number]> = [];
  for (const e of edges) {
    const a = indexById.get(e.fromNodeId);
    const b = indexById.get(e.toNodeId);
    if (a !== undefined && b !== undefined && a !== b) {
      edgePairs.push([a, b]);
    }
  }

  const dispX = new Float64Array(count);
  const dispY = new Float64Array(count);
  const idealEdgeLen = minSep * 2.05;
  const iterations = count > 180 ? 36 : 48;

  for (let iter = 0; iter < iterations; iter += 1) {
    dispX.fill(0);
    dispY.fill(0);

    // Spatial-bucketed local repulsion + center gravity (O(n * k) fast even for 500+ nodes)
    const cellSize = minSep * 2.6;
    const grid = new Map<string, number[]>();
    for (let i = 0; i < count; i += 1) {
      const gx = Math.floor(posX[i]! / cellSize);
      const gy = Math.floor(posY[i]! / cellSize);
      const key = `${gx},${gy}`;
      const bucket = grid.get(key);
      if (bucket) bucket.push(i);
      else grid.set(key, [i]);
    }

    for (let i = 0; i < count; i += 1) {
      const gx = Math.floor(posX[i]! / cellSize);
      const gy = Math.floor(posY[i]! / cellSize);
      for (let dxCell = -1; dxCell <= 1; dxCell += 1) {
        for (let dyCell = -1; dyCell <= 1; dyCell += 1) {
          const neighbors = grid.get(`${gx + dxCell},${gy + dyCell}`);
          if (!neighbors) continue;
          for (const j of neighbors) {
            if (j <= i) continue;
            let dx = posX[i]! - posX[j]!;
            let dy = posY[i]! - posY[j]!;
            let dist = Math.hypot(dx, dy);
            if (dist < 0.01) {
              dx = 1;
              dy = 0;
              dist = 1;
            }
            if (dist < cellSize) {
              const rep = ((minSep * minSep) / dist) * 0.42;
              const fx = (dx / dist) * rep;
              const fy = (dy / dist) * rep;
              dispX[i]! += fx;
              dispY[i]! += fy;
              dispX[j]! -= fx;
              dispY[j]! -= fy;
            }
          }
        }
      }

      // Gentle gravity toward center so disconnected components stay compact
      dispX[i]! += (cx - posX[i]!) * 0.018;
      dispY[i]! += (cy - posY[i]!) * 0.018;
    }

    // Spring attraction along edges
    for (const [a, b] of edgePairs) {
      const dx = posX[b]! - posX[a]!;
      const dy = posY[b]! - posY[a]!;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const pull = ((dist - idealEdgeLen) / dist) * 0.06;
      const fx = dx * pull;
      const fy = dy * pull;
      dispX[a]! += fx;
      dispY[a]! += fy;
      dispX[b]! -= fx;
      dispY[b]! -= fy;
    }

    const temp = Math.max(4, minSep * 0.65 * (1 - iter / iterations));
    for (let i = 0; i < count; i += 1) {
      const mag = Math.hypot(dispX[i]!, dispY[i]!);
      if (mag > 0.001) {
        const step = Math.min(mag, temp);
        posX[i]! += (dispX[i]! / mag) * step;
        posY[i]! += (dispY[i]! / mag) * step;
      }
    }
  }

  // Final deterministic collision-separation passes (guarantees 0 tightly overlapping node pairs)
  const hardMinDist = Math.max(46, minSep * 0.96);
  for (let pass = 0; pass < 48; pass += 1) {
    const cellSize = hardMinDist;
    const grid = new Map<string, number[]>();
    for (let i = 0; i < count; i += 1) {
      const gx = Math.floor(posX[i]! / cellSize);
      const gy = Math.floor(posY[i]! / cellSize);
      const key = `${gx},${gy}`;
      const bucket = grid.get(key);
      if (bucket) bucket.push(i);
      else grid.set(key, [i]);
    }

    let moved = false;
    for (let i = 0; i < count; i += 1) {
      const gx = Math.floor(posX[i]! / cellSize);
      const gy = Math.floor(posY[i]! / cellSize);
      for (let dxCell = -1; dxCell <= 1; dxCell += 1) {
        for (let dyCell = -1; dyCell <= 1; dyCell += 1) {
          const neighbors = grid.get(`${gx + dxCell},${gy + dyCell}`);
          if (!neighbors) continue;
          for (const j of neighbors) {
            if (j <= i) continue;
            let dx = posX[i]! - posX[j]!;
            let dy = posY[i]! - posY[j]!;
            let dist = Math.hypot(dx, dy);
            if (dist < hardMinDist) {
              if (dist < 0.01) {
                dx = 1;
                dy = 0.25;
                dist = Math.hypot(dx, dy);
              }
              const push = (hardMinDist - dist) * 0.56;
              const px = (dx / dist) * push;
              const py = (dy / dist) * push;
              posX[i]! += px;
              posY[i]! += py;
              posX[j]! -= px;
              posY[j]! -= py;
              moved = true;
            }
          }
        }
      }
    }
    if (!moved) break;
  }

  // Normalize cleanly into positive padded bounding box (zero NaN)
  let minX = Infinity;
  let minY = Infinity;
  for (let i = 0; i < count; i += 1) {
    if (posX[i]! < minX) minX = posX[i]!;
    if (posY[i]! < minY) minY = posY[i]!;
  }
  const padX = 96;
  const padY = 72;

  ordered.forEach((node, i) => {
    const x = Math.round(posX[i]! - minX + padX);
    const y = Math.round(posY[i]! - minY + padY);
    result.set(node.id, {
      x: Number.isFinite(x) ? x : padX,
      y: Number.isFinite(y) ? y : padY,
    });
  });

  return result;
}

/**
 * Computes bounding box of all positioned nodes for "Fit to Canvas" zoom/pan calculation.
 */
export function computeGraphBounds(coords: Map<string, NodeCoord>): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
} {
  if (coords.size === 0) {
    return { minX: 0, minY: 0, maxX: 940, maxY: 500, width: 940, height: 500 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pt of coords.values()) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  const pad = 110;
  return {
    minX: minX - pad,
    minY: minY - pad,
    maxX: maxX + pad,
    maxY: maxY + pad,
    width: Math.max(360, maxX - minX + pad * 2),
    height: Math.max(260, maxY - minY + pad * 2),
  };
}

/**
 * Selects which node labels should be rendered at the current zoom level without overlapping.
 * Always includes selected, hovered, and 1-hop neighbor nodes; prioritizes cross-paper hubs first.
 */
export function selectVisibleNodeLabels(
  nodes: ReadonlyArray<CanonicalGraphNode>,
  coords: Map<string, NodeCoord>,
  metrics: Map<string, NodeMetric>,
  opts: {
    zoom: number;
    selectedNodeId: string | null;
    hoveredNodeId: string | null;
    neighborIds: Set<string>;
  },
): Set<string> {
  if (nodes.length <= 36) {
    return new Set(nodes.map((n) => n.id));
  }

  const visible = new Set<string>();
  const placedBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];

  const prioritized = [...nodes].sort((a, b) => {
    const score = (n: CanonicalGraphNode) => {
      if (n.id === opts.selectedNodeId) return 10_000;
      if (n.id === opts.hoveredNodeId) return 9_000;
      if (opts.neighborIds.has(n.id)) return 5_000;
      const m = metrics.get(n.id);
      return (m?.crossSourceCount ?? 0) * 100 + (m?.degree ?? 0) * 10;
    };
    return score(b) - score(a);
  });

  const invZoom = 1 / Math.max(0.35, opts.zoom);
  for (const node of prioritized) {
    const pt = coords.get(node.id);
    if (!pt) continue;
    const isPriority =
      node.id === opts.selectedNodeId ||
      node.id === opts.hoveredNodeId ||
      opts.neighborIds.has(node.id);

    const halfW = Math.min(82, Math.max(36, node.name.length * 4.5)) * invZoom;
    const halfH = 12 * invZoom;
    const box = {
      x1: pt.x - halfW,
      y1: pt.y + 12,
      x2: pt.x + halfW,
      y2: pt.y + 12 + halfH * 2,
    };

    const collides = placedBoxes.some(
      (b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2),
    );

    if (isPriority || !collides) {
      visible.add(node.id);
      placedBoxes.push(box);
    }
  }

  return visible;
}
