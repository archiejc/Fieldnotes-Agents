import { case04TemplateId } from './case04Ids';
import type { EdgeNature, GraphCanvasFilter } from './data';
import type { CanonicalGraphNode, DerivedGraphEdge, DerivedKnowledgeGraph } from './workspace';

export type GraphScopeMode = 'core' | 'full';
export interface NodeCoord { x: number; y: number }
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

export const getDefaultGraphScopeMode = (nodeCount: number): GraphScopeMode =>
  nodeCount > 30 ? 'core' : 'full';

export function resolveCanonicalEdgeNature(edge: DerivedGraphEdge): EdgeNature {
  if (edge.edgeNature) {
    return (edge.edgeNature as string) === 'confirmed' ? 'observed' : edge.edgeNature;
  }
  const relUpper = `${edge.relationName} ${edge.relationLabel}`.toUpperCase();
  if (/CONTRADICT|INVALIDATE|CONFLICT|矛盾|张力/.test(relUpper)) return 'tension';
  if (edge.status === 'suggested' || edge.trustTier === 'high_stakes') return 'hypothesis';
  return 'observed';
}

export function computeGraphNodeMetrics(graph: DerivedKnowledgeGraph): Map<string, NodeMetric> {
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
    const radius = Math.round(Math.max(9, Math.min(20, 8.5 + crossSourceCount * 2.1 + Math.sqrt(degree) * 1.35)));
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

export function collectKHopNeighborhood(
  edges: ReadonlyArray<DerivedGraphEdge>,
  focusNodeId: string,
  hops: 1 | 2,
): Set<string> {
  const visited = new Set<string>([focusNodeId]);
  let frontier = new Set<string>([focusNodeId]);
  for (let step = 0; step < hops && frontier.size > 0; step += 1) {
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
  }
  return visited;
}

export function selectGraphSubgraph(
  graph: DerivedKnowledgeGraph,
  opts: GraphSubgraphOptions,
): GraphSubgraphResult {
  const metricsByNodeId = computeGraphNodeMetrics(graph);
  const tensionEdges = graph.edges.filter((e) => {
    const n = resolveCanonicalEdgeNature(e);
    return n === 'tension' || n === 'hypothesis';
  });
  const coreHubIds = new Set(
    graph.nodes.filter((n) => (metricsByNodeId.get(n.id)?.crossSourceCount ?? 0) >= 2).map((n) => n.id),
  );

  let nodes: CanonicalGraphNode[];
  let edges: DerivedGraphEdge[];

  if (opts.scopeMode === 'core' && graph.nodes.length > 30) {
    const keepIds = new Set<string>(coreHubIds);
    for (const edge of tensionEdges) {
      keepIds.add(edge.fromNodeId);
      keepIds.add(edge.toNodeId);
    }
    if (keepIds.size === 0) {
      [...graph.nodes]
        .sort((a, b) => (metricsByNodeId.get(b.id)?.degree ?? 0) - (metricsByNodeId.get(a.id)?.degree ?? 0))
        .slice(0, 28)
        .forEach((n) => keepIds.add(n.id));
    }
    nodes = graph.nodes.filter((n) => keepIds.has(n.id));
    edges = graph.edges.filter((e) => keepIds.has(e.fromNodeId) && keepIds.has(e.toNodeId));
  } else {
    nodes = [...graph.nodes];
    edges = [...graph.edges];
  }

  if (opts.sourceFilterId) {
    const sid = opts.sourceFilterId;
    const hitIds = new Set(nodes.filter((n) => n.sourceIds.includes(sid)).map((n) => n.id));
    for (const e of edges) {
      if (e.sourceIds.includes(sid)) {
        hitIds.add(e.fromNodeId);
        hitIds.add(e.toNodeId);
      }
    }
    nodes = nodes.filter((n) => hitIds.has(n.id));
    const finalSet = new Set(nodes.map((n) => n.id));
    edges = edges.filter((e) => finalSet.has(e.fromNodeId) && finalSet.has(e.toNodeId));
  }

  if (opts.entityTypeFilterId) {
    const matchIds = new Set(nodes.filter((n) => n.entityTypeId === opts.entityTypeFilterId).map((n) => n.id));
    nodes = nodes.filter((n) => matchIds.has(n.id));
    edges = edges.filter((e) => matchIds.has(e.fromNodeId) && matchIds.has(e.toNodeId));
  }

  if (opts.focusNodeId) {
    const inCand = nodes.some((n) => n.id === opts.focusNodeId);
    const poolNodes = inCand ? nodes : graph.nodes;
    const poolEdges = inCand ? edges : graph.edges;
    const hopIds = collectKHopNeighborhood(poolEdges, opts.focusNodeId, opts.focusHops ?? 1);
    nodes = poolNodes.filter((n) => hopIds.has(n.id));
    const kept = new Set(nodes.map((n) => n.id));
    edges = poolEdges.filter((e) => kept.has(e.fromNodeId) && kept.has(e.toNodeId));
  }

  return {
    nodes,
    edges,
    totalNodeCount: graph.nodes.length,
    totalEdgeCount: graph.edges.length,
    coreHubCount: coreHubIds.size,
    tensionEdgeCount: tensionEdges.length,
    metricsByNodeId,
  };
}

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

function forEachSpatialPair(
  posX: Float64Array,
  posY: Float64Array,
  cellSize: number,
  visit: (i: number, j: number) => void,
): void {
  const count = posX.length;
  const grid = new Map<string, number[]>();
  for (let i = 0; i < count; i += 1) {
    const key = `${Math.floor(posX[i]! / cellSize)},${Math.floor(posY[i]! / cellSize)}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push(i);
    else grid.set(key, [i]);
  }
  for (let i = 0; i < count; i += 1) {
    const gx = Math.floor(posX[i]! / cellSize);
    const gy = Math.floor(posY[i]! / cellSize);
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const neighbors = grid.get(`${gx + dx},${gy + dy}`);
        if (!neighbors) continue;
        for (const j of neighbors) {
          if (j > i) visit(i, j);
        }
      }
    }
  }
}

export function computeAntiOverlapLayout(
  nodes: ReadonlyArray<CanonicalGraphNode>,
  edges: ReadonlyArray<DerivedGraphEdge>,
  opts?: { width?: number; height?: number; minSeparation?: number },
): Map<string, NodeCoord> {
  const result = new Map<string, NodeCoord>();
  if (nodes.length === 0) return result;

  if (nodes.length <= 30) {
    const usedCoords: NodeCoord[] = [];
    const unplaced: CanonicalGraphNode[] = [];
    for (const node of nodes) {
      if (
        typeof node.layoutX === 'number' && Number.isFinite(node.layoutX) &&
        typeof node.layoutY === 'number' && Number.isFinite(node.layoutY)
      ) {
        const pt = {
          x: Math.round(Math.max(88, Math.min(852, node.layoutX))),
          y: Math.round(Math.max(44, Math.min(456, node.layoutY))),
        };
        result.set(node.id, pt);
        usedCoords.push(pt);
      } else if (Object.prototype.hasOwnProperty.call(CASE_04_FIXED_COORDS, case04TemplateId(node.id))) {
        const pt = CASE_04_FIXED_COORDS[case04TemplateId(node.id)]!;
        result.set(node.id, { ...pt });
        usedCoords.push(pt);
      } else {
        unplaced.push(node);
      }
    }
    unplaced.forEach((node, idx) => {
      const baseAngle = (idx / Math.max(1, unplaced.length)) * Math.PI * 2 - Math.PI / 2;
      let x = Math.round(470 + Math.cos(baseAngle) * 310);
      let y = Math.round(250 + Math.sin(baseAngle) * 172);
      for (let attempt = 0; attempt < 8; attempt += 1) {
        if (!usedCoords.some((p) => Math.hypot(p.x - x, p.y - y) < 88)) break;
        const a = baseAngle + (attempt + 1) * 0.35;
        x = Math.round(Math.max(96, Math.min(844, 470 + Math.cos(a) * 263.5)));
        y = Math.round(Math.max(52, Math.min(448, 250 + Math.sin(a) * 146.2)));
      }
      const pt = { x, y };
      result.set(node.id, pt);
      usedCoords.push(pt);
    });
    return result;
  }

  const count = nodes.length;
  const minSep = opts?.minSeparation ?? (count > 160 ? 54 : 68);
  const spread = Math.sqrt(count) * (minSep * 1.18);
  const cx = Math.max(opts?.width ?? 1200, spread * 1.35) / 2;
  const cy = Math.max(opts?.height ?? 800, spread * 1.05) / 2;

  const degree = new Map<string, number>(nodes.map((n) => [n.id, 0]));
  for (const e of edges) {
    degree.set(e.fromNodeId, (degree.get(e.fromNodeId) ?? 0) + 1);
    degree.set(e.toNodeId, (degree.get(e.toNodeId) ?? 0) + 1);
  }
  const ordered = [...nodes].sort(
    (a, b) =>
      (b.sourceIds?.length ?? 0) - (a.sourceIds?.length ?? 0) ||
      (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) ||
      a.id.localeCompare(b.id),
  );

  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const posX = new Float64Array(count);
  const posY = new Float64Array(count);
  const indexById = new Map<string, number>();
  ordered.forEach((node, i) => {
    indexById.set(node.id, i);
    const r = minSep * 0.78 * Math.sqrt(i + 0.5);
    const angle = i * goldenAngle + hashStringToUnit(node.id) * 0.15;
    posX[i] = cx + Math.cos(angle) * r * 1.18;
    posY[i] = cy + Math.sin(angle) * r * 0.92;
  });

  const edgePairs: Array<[number, number]> = [];
  for (const e of edges) {
    const a = indexById.get(e.fromNodeId);
    const b = indexById.get(e.toNodeId);
    if (a !== undefined && b !== undefined && a !== b) edgePairs.push([a, b]);
  }

  const dispX = new Float64Array(count);
  const dispY = new Float64Array(count);
  const idealLen = minSep * 2.05;
  const iterations = count > 180 ? 36 : 48;
  const cellSize = minSep * 2.6;

  for (let iter = 0; iter < iterations; iter += 1) {
    dispX.fill(0);
    dispY.fill(0);
    forEachSpatialPair(posX, posY, cellSize, (i, j) => {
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
        dispX[i]! += (dx / dist) * rep;
        dispY[i]! += (dy / dist) * rep;
        dispX[j]! -= (dx / dist) * rep;
        dispY[j]! -= (dy / dist) * rep;
      }
    });
    for (let i = 0; i < count; i += 1) {
      dispX[i]! += (cx - posX[i]!) * 0.018;
      dispY[i]! += (cy - posY[i]!) * 0.018;
    }
    for (const [a, b] of edgePairs) {
      const dx = posX[b]! - posX[a]!;
      const dy = posY[b]! - posY[a]!;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const pull = ((dist - idealLen) / dist) * 0.06;
      dispX[a]! += dx * pull;
      dispY[a]! += dy * pull;
      dispX[b]! -= dx * pull;
      dispY[b]! -= dy * pull;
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

  const hardMin = Math.max(46, minSep * 0.96);
  for (let pass = 0; pass < 48; pass += 1) {
    let moved = false;
    forEachSpatialPair(posX, posY, hardMin, (i, j) => {
      let dx = posX[i]! - posX[j]!;
      let dy = posY[i]! - posY[j]!;
      let dist = Math.hypot(dx, dy);
      if (dist < hardMin) {
        if (dist < 0.01) {
          dx = 1;
          dy = 0.25;
          dist = Math.hypot(dx, dy);
        }
        const push = (hardMin - dist) * 0.56;
        posX[i]! += (dx / dist) * push;
        posY[i]! += (dy / dist) * push;
        posX[j]! -= (dx / dist) * push;
        posY[j]! -= (dy / dist) * push;
        moved = true;
      }
    });
    if (!moved) break;
  }

  let minX = Infinity;
  let minY = Infinity;
  for (let i = 0; i < count; i += 1) {
    if (posX[i]! < minX) minX = posX[i]!;
    if (posY[i]! < minY) minY = posY[i]!;
  }
  ordered.forEach((node, i) => {
    const x = Math.round(posX[i]! - minX + 96);
    const y = Math.round(posY[i]! - minY + 72);
    result.set(node.id, { x: Number.isFinite(x) ? x : 96, y: Number.isFinite(y) ? y : 72 });
  });
  return result;
}

export function computeGraphBounds(coords: Map<string, NodeCoord>) {
  if (coords.size === 0) return { minX: 0, minY: 0, maxX: 940, maxY: 500, width: 940, height: 500 };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const pt of coords.values()) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  const pad = 110;
  return {
    minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad,
    width: Math.max(360, maxX - minX + pad * 2), height: Math.max(260, maxY - minY + pad * 2),
  };
}

export function selectVisibleNodeLabels(
  nodes: ReadonlyArray<CanonicalGraphNode>,
  coords: Map<string, NodeCoord>,
  metrics: Map<string, NodeMetric>,
  opts: { zoom: number; selectedNodeId: string | null; hoveredNodeId: string | null; neighborIds: Set<string> },
): Set<string> {
  if (nodes.length <= 36) return new Set(nodes.map((n) => n.id));
  const score = (n: CanonicalGraphNode) =>
    n.id === opts.selectedNodeId ? 10_000
      : n.id === opts.hoveredNodeId ? 9_000
        : opts.neighborIds.has(n.id) ? 5_000
          : (metrics.get(n.id)?.crossSourceCount ?? 0) * 100 + (metrics.get(n.id)?.degree ?? 0) * 10;

  const visible = new Set<string>();
  const placed: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const invZoom = 1 / Math.max(0.35, opts.zoom);

  for (const node of [...nodes].sort((a, b) => score(b) - score(a))) {
    const pt = coords.get(node.id);
    if (!pt) continue;
    const isPriority = node.id === opts.selectedNodeId || node.id === opts.hoveredNodeId || opts.neighborIds.has(node.id);
    const halfW = Math.min(82, Math.max(36, node.name.length * 4.5)) * invZoom;
    const box = { x1: pt.x - halfW, y1: pt.y + 12, x2: pt.x + halfW, y2: pt.y + 12 + 24 * invZoom };
    const collides = placed.some((b) => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2));
    if (isPriority || !collides) {
      visible.add(node.id);
      placed.push(box);
    }
  }
  return visible;
}
