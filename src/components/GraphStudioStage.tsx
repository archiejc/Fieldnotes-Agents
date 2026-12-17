import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Crosshair,
  Download,
  ExternalLink,
  FileText,
  FolderSync,
  GitBranch,
  Layers,
  Loader2,
  Maximize2,
  Network,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Tag,
  X,
} from 'lucide-react';
import {
  ENTITY_COLOR_STYLES,
  type DataSlice,
  type EdgeNature,
  type GeneratedArtifact,
  type GraphCanvasFilter,
  type ProjectSource,
  type SourceModality,
} from '../domain/data';
import {
  computeAntiOverlapLayout,
  computeGraphBounds,
  getDefaultGraphScopeMode,
  resolveCanonicalEdgeNature,
  selectGraphSubgraph,
  selectVisibleNodeLabels,
  type GraphScopeMode,
} from '../domain/graphLayout';
import {
  formatExcerptChipLabel,
  formatShortSourceNameForLocale,
  formatSliceSpotForLocale,
  formatSourceSpanCount,
  getModalityLabel,
  useLocale,
} from '../domain/i18n';
import type {
  CanonicalGraphNode,
  DerivedGraphEdge,
  DerivedKnowledgeGraph,
} from '../domain/workspace';
import { downloadArtifactMarkdown } from '../api/client';
import { useMediaSegmentPlayer } from '../hooks/useMediaSegmentPlayer';
import { useTheme } from '../domain/theme';
import {
  ENTITY_SEMANTIC_COLORS_DARK,
  MODALITY_SEMANTIC_COLORS,
  MODALITY_SEMANTIC_COLORS_DARK,
} from '../lib/designTokens';

/** Deprecated alias kept solely for external type compatibility; Stage 03 renders pure graph exploration. */
export type Stage03ViewMode = 'graph' | 'report' | 'split';
export type NodeFacetId = 'overview' | 'relations' | 'aliases' | 'evidence';

export interface GraphFocusRequest {
  seq: number;
  nodeId: string;
  hops: 1 | 2;
}

export interface GraphStudioStageProps {
  projectId?: string;
  activeArtifactId?: string | null;
  artifact?: GeneratedArtifact | null;
  artifactHistory?: GeneratedArtifact[];
  graph: DerivedKnowledgeGraph;
  sources: ProjectSource[];
  slices: DataSlice[];
  selectedItemId: string | null;
  canvasFilter: GraphCanvasFilter | null;
  exportTitle: string;
  exportMarkdown: string;
  focusRequest?: GraphFocusRequest | null;
  initialRolodexOpen?: boolean;
  onSelectGraphItem: (id: string) => void;
  onChangeCanvasFilter: (next: GraphCanvasFilter | null) => void;
  onInspectSlice?: (sliceId: string) => void;
  onOpenGoogleDrive?: () => void;
  onBuildKnowledgeGraph?: (mode?: 'full' | 'incremental') => void | Promise<void>;
  buildingGraph?: boolean;
  buildGraphError?: string | null;
  buildGraphNotice?: string | null;
}

export const FIXED_COORDS: Record<string, { x: number; y: number }> = {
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
const SERVER_LAYOUT_MIN_X = 90;
const SERVER_LAYOUT_MAX_X = 850;

function clampCoord(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

/**
 * 3-Tier spatial coordinate resolver for 940x500 SVG canvas:
 * 1. Preserve valid server `(node.layoutX, node.layoutY)`, including fractional coordinates.
 * 2. Case #04 `FIXED_COORDS` fallback when `layoutX/layoutY` are absent.
 * 3. Deterministic collision-avoiding bounded grid inside `[148, 792] x [88, 424]`.
 */
export function resolveGraphNodeCoords(
  nodes: ReadonlyArray<Pick<CanonicalGraphNode, 'id' | 'layoutX' | 'layoutY'>>,
): Map<string, { x: number; y: number }> {
  const coords = new Map<string, { x: number; y: number }>();
  const unplaced: Array<Pick<CanonicalGraphNode, 'id'>> = [];

  for (const node of nodes) {
    if (
      typeof node.layoutX === 'number' &&
      Number.isFinite(node.layoutX) &&
      typeof node.layoutY === 'number' &&
      Number.isFinite(node.layoutY)
    ) {
      const clampedX =
        node.layoutX >= SERVER_LAYOUT_MIN_X && node.layoutX <= SERVER_LAYOUT_MAX_X
          ? node.layoutX
          : clampCoord(node.layoutX, CANVAS_MIN_X, CANVAS_MAX_X);
      coords.set(node.id, {
        x: clampedX,
        y: clampCoord(node.layoutY, CANVAS_MIN_Y, CANVAS_MAX_Y),
      });
    } else if (Object.prototype.hasOwnProperty.call(FIXED_COORDS, node.id)) {
      const fixed = FIXED_COORDS[node.id]!;
      coords.set(node.id, {
        x: clampCoord(fixed.x, CANVAS_MIN_X, CANVAS_MAX_X),
        y: clampCoord(fixed.y, CANVAS_MIN_Y, CANVAS_MAX_Y),
      });
    } else {
      unplaced.push(node);
    }
  }

  if (unplaced.length === 0) return coords;

  const totalCount = nodes.length;
  const cols = Math.max(2, Math.min(4, Math.ceil(Math.sqrt(totalCount))));
  const rows = Math.max(2, Math.ceil(totalCount / cols));
  const minX = 148;
  const maxX = 792;
  const minY = 88;
  const maxY = 424;

  const isTooClose = (cx: number, cy: number): boolean => {
    for (const existing of coords.values()) {
      if (Math.abs(existing.x - cx) < 190 && Math.abs(existing.y - cy) < 66) {
        return true;
      }
    }
    return false;
  };

  let slotIndex = 0;
  for (const node of unplaced) {
    let placed: { x: number; y: number } | null = null;
    const maxAttempts = Math.max(24, rows * cols * 3);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const idx = slotIndex + attempt;
      const col = idx % cols;
      const row = Math.floor(idx / cols) % rows;
      const x =
        cols === 1 ? 470 : Math.round(minX + (col / (cols - 1)) * (maxX - minX));
      const y =
        rows === 1 ? 250 : Math.round(minY + (row / (rows - 1)) * (maxY - minY));
      if (!isTooClose(x, y)) {
        placed = { x, y };
        slotIndex = idx + 1;
        break;
      }
    }
    if (!placed) {
      const angle = (slotIndex / Math.max(1, unplaced.length)) * Math.PI * 2;
      placed = {
        x: Math.round(clampCoord(470 + Math.cos(angle) * 280, CANVAS_MIN_X, CANVAS_MAX_X)),
        y: Math.round(clampCoord(250 + Math.sin(angle) * 168, CANVAS_MIN_Y, CANVAS_MAX_Y)),
      };
      slotIndex += 1;
    }
    coords.set(node.id, placed);
  }

  return coords;
}

/**
 * Epistemic edge nature resolver:
 * - Explicit `edgeNature` ('observed' | 'confirmed' | 'tension' | 'hypothesis') takes strict priority.
 * - Legacy heuristic fallback runs ONLY when `edge.edgeNature` is undefined.
 */
export function resolveEdgeNature(
  edge: Pick<DerivedGraphEdge, 'status' | 'relationName' | 'trustTier'> & {
    edgeNature?: EdgeNature | 'confirmed' | string;
  },
): EdgeNature {
  const raw = edge.edgeNature;
  if (raw === 'observed' || raw === 'confirmed') return 'observed';
  if (raw === 'tension') return 'tension';
  if (raw === 'hypothesis') return 'hypothesis';
  if (
    edge.relationName.includes('CONTRADICT') ||
    edge.relationName.includes('INVALIDATE')
  ) {
    return 'tension';
  }
  if (edge.status === 'suggested' || edge.trustTier === 'high_stakes') {
    return 'hypothesis';
  }
  return 'observed';
}

export function isTensionOrHypothesis(
  edge: Pick<DerivedGraphEdge, 'status' | 'relationName' | 'trustTier'> & {
    edgeNature?: EdgeNature | 'confirmed' | string;
  },
): boolean {
  const nature = resolveEdgeNature(edge);
  return nature === 'tension' || nature === 'hypothesis';
}

export function edgeNatureTag(
  edge: Pick<DerivedGraphEdge, 'status' | 'relationName' | 'trustTier'> & {
    edgeNature?: EdgeNature | 'confirmed' | string;
  },
): 'Observed' | 'Tension' | 'Hypothesis' {
  const nature = resolveEdgeNature(edge);
  if (nature === 'tension') return 'Tension';
  if (nature === 'hypothesis') return 'Hypothesis';
  return 'Observed';
}

const MODALITY_HEX: Record<SourceModality, string> = {
  document: MODALITY_SEMANTIC_COLORS.document.hex,
  audio: MODALITY_SEMANTIC_COLORS.audio.hex,
  image: MODALITY_SEMANTIC_COLORS.image.hex,
  video: MODALITY_SEMANTIC_COLORS.video.hex,
};

function truncateLabel(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

const FACET_ORDER: ReadonlyArray<NodeFacetId> = [
  'aliases',
  'overview',
  'relations',
  'evidence',
];

function formatViewBoxNumber(val: number): string {
  if (!Number.isFinite(val)) return '0';
  const rounded = Math.round(val);
  if (Math.abs(val - rounded) < 0.05) return String(rounded);
  return val.toFixed(1);
}

interface SearchMatchItem {
  node: CanonicalGraphNode;
  matchedAlias: string | null;
  degree: number;
  score: number;
}

export function GraphStudioStage({
  projectId,
  activeArtifactId,
  graph,
  sources,
  slices,
  selectedItemId,
  canvasFilter,
  exportTitle,
  exportMarkdown,
  focusRequest = null,
  initialRolodexOpen = false,
  onSelectGraphItem,
  onChangeCanvasFilter,
  onInspectSlice,
  onOpenGoogleDrive,
  onBuildKnowledgeGraph,
  buildingGraph = false,
  buildGraphError = null,
  buildGraphNotice = null,
}: GraphStudioStageProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const { resolvedTheme } = useTheme();
  const isDark = resolvedTheme === 'dark';
  const entityPalette = isDark ? ENTITY_SEMANTIC_COLORS_DARK : ENTITY_COLOR_STYLES;
  const modalityHex: Record<SourceModality, string> = isDark
    ? {
        document: MODALITY_SEMANTIC_COLORS_DARK.document.hex,
        audio: MODALITY_SEMANTIC_COLORS_DARK.audio.hex,
        image: MODALITY_SEMANTIC_COLORS_DARK.image.hex,
        video: MODALITY_SEMANTIC_COLORS_DARK.video.hex,
      }
    : MODALITY_HEX;

  // Large-graph scope: >30 nodes defaults to 'core' (hubs >=2 papers + tensions/hypotheses); <=30 defaults to 'full'
  const [scopeMode, setScopeMode] = useState<GraphScopeMode>(() =>
    getDefaultGraphScopeMode(graph.nodes.length),
  );
  const [sourceFilterId, setSourceFilterId] = useState<string | null>(null);
  const [entityTypeFilterId, setEntityTypeFilterId] = useState<string | null>(null);
  const [focusNodeId, setFocusNodeId] = useState<string | null>(
    () => focusRequest?.nodeId ?? null,
  );
  const [focusHops, setFocusHops] = useState<1 | 2>(
    () => focusRequest?.hops ?? 1,
  );
  const [rolodexOpen, setRolodexOpen] = useState<boolean>(() =>
    Boolean(initialRolodexOpen || focusRequest),
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeSearchIndex, setActiveSearchIndex] = useState(0);
  const [centerTick, setCenterTick] = useState(0);

  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [expandedEvidenceId, setExpandedEvidenceId] = useState<string | null>(null);
  const [aliasesExpanded, setAliasesExpanded] = useState(false);
  const [activeFacet, setActiveFacet] = useState<NodeFacetId>('overview');

  // Interactive Zoom & Pan state
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const panRef = useRef(pan);
  panRef.current = pan;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;

  const canvasContainerRef = useRef<HTMLDivElement | null>(null);
  const searchContainerRef = useRef<HTMLDivElement | null>(null);
  const panAnimRafRef = useRef<number | null>(null);
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  }>({
    active: false,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
    moved: false,
  });
  const lastDragAtRef = useRef<number>(0);
  const lastWheelAtRef = useRef<number>(0);
  const centerReqIdRef = useRef<number>(focusRequest?.nodeId ? 1 : 0);
  const completedCenterIdRef = useRef<number>(0);
  const pendingCenterRef = useRef<{
    id: number;
    nodeId: string;
    force: boolean;
    resetZoom?: boolean;
    pointOverride?: { x: number; y: number };
  } | null>(
    focusRequest?.nodeId
      ? { id: 1, nodeId: focusRequest.nodeId, force: true, resetZoom: true }
      : null,
  );
  const prevProjectIdRef = useRef<string | undefined>(projectId);
  const prevLargeGraphRef = useRef<boolean>(graph.nodes.length > 30);
  const lastHandledFocusSeqRef = useRef<number | null>(focusRequest?.seq ?? null);

  const player = useMediaSegmentPlayer({ projectId });
  const visibleClipId = rolodexOpen && activeFacet === 'evidence' ? expandedEvidenceId : null;
  const playbackFailed = player.hasMediaError(player.activeSourceId);
  useEffect(() => {
    // The other facets stay mounted while hidden. Stop both native and sample playback.
    if (player.activeSliceId && (player.activeSliceId !== visibleClipId || playbackFailed)) {
      player.stop();
    }
  }, [visibleClipId, playbackFailed, player.activeSliceId, player.stop]);

  const stopPanAnimation = () => {
    if (
      panAnimRafRef.current !== null &&
      typeof cancelAnimationFrame !== 'undefined'
    ) {
      cancelAnimationFrame(panAnimRafRef.current);
      panAnimRafRef.current = null;
    }
  };

  useEffect(() => () => stopPanAnimation(), []);

  useEffect(() => {
    const projectChanged = prevProjectIdRef.current !== projectId;
    const largeChanged = prevLargeGraphRef.current !== (graph.nodes.length > 30);
    if (!projectChanged && !largeChanged) return;
    prevProjectIdRef.current = projectId;
    prevLargeGraphRef.current = graph.nodes.length > 30;
    stopPanAnimation();
    setScopeMode(getDefaultGraphScopeMode(graph.nodes.length));
    setZoom(1);
    setPan({ x: 0, y: 0 });
    if (!focusRequest?.nodeId) {
      setFocusNodeId(null);
    }
    if (projectChanged) {
      setRolodexOpen(Boolean(initialRolodexOpen || focusRequest));
      setSearchQuery('');
      setSearchOpen(false);
    }
  }, [projectId, graph.nodes.length > 30]);

  useEffect(() => {
    if (initialRolodexOpen) {
      setRolodexOpen(true);
    }
  }, [initialRolodexOpen]);

  const sourceMap = useMemo(
    () => new Map(sources.map((s) => [s.id, s])),
    [sources],
  );
  const sliceMap = useMemo(
    () => new Map(slices.map((s) => [s.id, s])),
    [slices],
  );

  // Available entity types in graph for dropdown filter
  const graphEntityTypes = useMemo(() => {
    const byId = new Map<string, { id: string; name: string; count: number }>();
    for (const n of graph.nodes) {
      const existing = byId.get(n.entityTypeId);
      if (existing) existing.count += 1;
      else byId.set(n.entityTypeId, { id: n.entityTypeId, name: n.entityTypeName, count: 1 });
    }
    return Array.from(byId.values()).sort((a, b) => b.count - a.count);
  }, [graph.nodes]);

  const subgraph = useMemo(
    () =>
      selectGraphSubgraph(graph, {
        scopeMode,
        sourceFilterId,
        entityTypeFilterId,
        canvasFilter,
        focusNodeId,
        focusHops,
      }),
    [graph, scopeMode, sourceFilterId, entityTypeFilterId, canvasFilter, focusNodeId, focusHops],
  );

  const visibleNodes = subgraph.nodes;
  const visibleEdges = subgraph.edges;
  const isLargeGraph = graph.nodes.length > 30;

  const coords = useMemo(() => {
    if (visibleNodes.length <= 30) {
      return resolveGraphNodeCoords(visibleNodes);
    }
    return computeAntiOverlapLayout(visibleNodes, visibleEdges);
  }, [visibleNodes, visibleEdges]);

  const bounds = useMemo(() => {
    if (visibleNodes.length <= 30) {
      return { minX: 0, minY: 0, maxX: 940, maxY: 500, width: 940, height: 500 };
    }
    return computeGraphBounds(coords);
  }, [coords, visibleNodes.length]);

  const searchMatches = useMemo<SearchMatchItem[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];

    const matches: SearchMatchItem[] = [];
    for (const node of graph.nodes) {
      const canonicalLabel = (
        (node as { label?: string }).label ??
        node.name ??
        ''
      ).trim();
      const canonicalLower = canonicalLabel.toLowerCase();
      const aliases = (node.aliases ?? []).filter(
        (a) => typeof a === 'string' && a.trim().length > 0,
      );

      let score = -1;
      let matchedAlias: string | null = null;

      if (canonicalLower === q) {
        score = 100;
      } else if (canonicalLower.startsWith(q)) {
        score = 80;
      } else if (canonicalLower.includes(q)) {
        score = 60;
      } else {
        for (const alias of aliases) {
          const aliasLower = alias.trim().toLowerCase();
          if (aliasLower === q) {
            score = 70;
            matchedAlias = alias.trim();
            break;
          }
          if (aliasLower.startsWith(q) && score < 50) {
            score = 50;
            matchedAlias = alias.trim();
          } else if (aliasLower.includes(q) && score < 30) {
            score = 30;
            matchedAlias = alias.trim();
          }
        }
      }

      if (score >= 0) {
        const degree = subgraph.metricsByNodeId.get(node.id)?.degree ?? 0;
        matches.push({ node, matchedAlias, degree, score });
      }
    }

    matches.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.degree !== a.degree) return b.degree - a.degree;
      return a.node.name.localeCompare(b.node.name);
    });

    return matches.slice(0, 16);
  }, [searchQuery, graph.nodes, subgraph.metricsByNodeId]);

  useEffect(() => {
    setActiveSearchIndex(0);
  }, [searchQuery]);

  useEffect(() => {
    if (!searchOpen || typeof document === 'undefined') return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        searchContainerRef.current &&
        target &&
        !searchContainerRef.current.contains(target)
      ) {
        setSearchOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [searchOpen]);

  const tensionEdges = useMemo(
    () =>
      graph.edges.filter((e) => {
        const n = resolveCanonicalEdgeNature(e);
        return n === 'tension' || n === 'hypothesis';
      }),
    [graph.edges],
  );

  const effectiveSelectedId = useMemo(() => {
    if (
      selectedItemId &&
      (graph.nodes.some((n) => n.id === selectedItemId) ||
        graph.edges.some((e) => e.id === selectedItemId))
    ) {
      return selectedItemId;
    }
    return (
      tensionEdges[0]?.id ??
      visibleEdges[0]?.id ??
      visibleNodes[0]?.id ??
      graph.edges[0]?.id ??
      graph.nodes[0]?.id ??
      null
    );
  }, [selectedItemId, graph.nodes, graph.edges, tensionEdges, visibleEdges, visibleNodes]);

  const selectedNode = useMemo(
    () => graph.nodes.find((n) => n.id === effectiveSelectedId) ?? null,
    [graph.nodes, effectiveSelectedId],
  );
  const selectedEdge = useMemo(
    () => graph.edges.find((e) => e.id === effectiveSelectedId) ?? null,
    [graph.edges, effectiveSelectedId],
  );

  const focalNode = useMemo(() => {
    if (selectedNode) return selectedNode;
    if (selectedEdge) {
      const fromNode = graph.nodes.find((n) => n.id === selectedEdge.fromNodeId);
      if (fromNode) return fromNode;
      const toNode = graph.nodes.find((n) => n.id === selectedEdge.toNodeId);
      if (toNode) return toNode;
    }
    return visibleNodes[0] ?? graph.nodes[0] ?? null;
  }, [selectedNode, selectedEdge, graph.nodes, visibleNodes]);

  const activeNeighborIds = useMemo(() => {
    const ids = new Set<string>();
    const targetNodeId = selectedNode?.id ?? hoveredNodeId;
    if (targetNodeId) {
      ids.add(targetNodeId);
      for (const e of visibleEdges) {
        if (e.fromNodeId === targetNodeId) ids.add(e.toNodeId);
        if (e.toNodeId === targetNodeId) ids.add(e.fromNodeId);
      }
    } else if (selectedEdge) {
      ids.add(selectedEdge.fromNodeId);
      ids.add(selectedEdge.toNodeId);
    }
    return ids;
  }, [selectedNode, selectedEdge, hoveredNodeId, visibleEdges]);

  const visibleLabelIds = useMemo(
    () =>
      selectVisibleNodeLabels(visibleNodes, coords, subgraph.metricsByNodeId, {
        zoom,
        selectedNodeId: selectedNode?.id ?? null,
        hoveredNodeId,
        neighborIds: activeNeighborIds,
      }),
    [
      visibleNodes,
      coords,
      subgraph.metricsByNodeId,
      zoom,
      selectedNode?.id,
      hoveredNodeId,
      activeNeighborIds,
    ],
  );

  const isEdgeHighlightedByCanvasFilter = (edge: DerivedGraphEdge): boolean => {
    if (!canvasFilter) return true;
    const nature = resolveCanonicalEdgeNature(edge);
    if (canvasFilter.kind === 'edgeNature') {
      if (canvasFilter.nature === 'hypothesis') {
        return nature === 'hypothesis' || nature === 'tension';
      }
      return nature === 'observed';
    }
    if (canvasFilter.kind === 'modality') {
      return edge.sourceIds.some(
        (sid) => sourceMap.get(sid)?.modality === canvasFilter.modality,
      );
    }
    return true;
  };

  const isNodeHighlightedByCanvasFilter = (node: CanonicalGraphNode): boolean => {
    if (!canvasFilter) return true;
    if (canvasFilter.kind === 'modality') {
      return node.modalities.includes(canvasFilter.modality);
    }
    if (canvasFilter.kind === 'entityType') {
      return node.entityTypeId === canvasFilter.entityTypeId;
    }
    if (canvasFilter.kind === 'edgeNature') {
      return visibleEdges.some(
        (e) =>
          (e.fromNodeId === node.id || e.toNodeId === node.id) &&
          isEdgeHighlightedByCanvasFilter(e),
      );
    }
    return true;
  };

  const hasReport = exportMarkdown.trim().length > 0;
  const noReportHint = hasReport
    ? undefined
    : isEn ? 'Generate a report in Synthesis first' : '请先在综合成果中生成报告';

  const handleCopyMarkdown = async () => {
    if (!hasReport) return;
    try {
      await navigator.clipboard?.writeText(exportMarkdown);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard error in headless test environments
    }
  };

  const handleDownloadMarkdown = () => {
    if (!hasReport) return;
    const slug = (exportTitle || 'fieldnotes-synthesis')
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
    const filename = `${slug || 'fieldnotes-synthesis'}.md`;
    if (projectId && activeArtifactId) {
      void downloadArtifactMarkdown(
        projectId,
        activeArtifactId,
        exportMarkdown,
        filename,
      );
      return;
    }
    if (typeof document !== 'undefined' && typeof Blob !== 'undefined') {
      const blob = new Blob([exportMarkdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body?.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }
  };

  const computeCenteredPanForNode = (
    pt: { x: number; y: number },
    targetBounds: { minX: number; minY: number; width: number; height: number },
    targetZoom: number,
    rolodexActive: boolean,
  ): { x: number; y: number } => {
    const rect = canvasContainerRef.current?.getBoundingClientRect();
    const boundsCenterX = targetBounds.minX + targetBounds.width / 2;
    const boundsCenterY = targetBounds.minY + targetBounds.height / 2;
    const viewW = Math.max(240, targetBounds.width / targetZoom);
    const viewH = Math.max(180, targetBounds.height / targetZoom);

    if (!rect || rect.width <= 0 || rect.height <= 0) {
      const offsetSvgX = rolodexActive ? -viewW * 0.18 : 0;
      return {
        x: Number((targetZoom * (boundsCenterX - pt.x + offsetSvgX)).toFixed(1)),
        y: Number((targetZoom * (boundsCenterY - pt.y)).toFixed(1)),
      };
    }

    const widthPx = rect.width;
    const heightPx = rect.height;
    const scale = Math.min(widthPx / viewW, heightPx / viewH);
    const rolodexWidthPx =
      typeof window !== 'undefined' && window.innerWidth >= 1280 ? 366 : 332;
    const reservedRightPx = rolodexActive
      ? Math.min(widthPx * 0.62, rolodexWidthPx + 24)
      : 0;
    const unoccludedWidthPx = Math.max(120, widthPx - reservedRightPx);
    const targetPxX = unoccludedWidthPx / 2;
    const targetPxY = heightPx / 2;

    const viewBoxCenterX = pt.x - (targetPxX - widthPx / 2) / scale;
    const viewBoxCenterY = pt.y - (targetPxY - heightPx / 2) / scale;

    return {
      x: Number((targetZoom * (boundsCenterX - viewBoxCenterX)).toFixed(1)),
      y: Number((targetZoom * (boundsCenterY - viewBoxCenterY)).toFixed(1)),
    };
  };

  const isPointOccludedOrEdge = (
    pt: { x: number; y: number },
    targetBounds: { minX: number; minY: number; width: number; height: number },
    targetZoom: number,
    currentPan: { x: number; y: number },
  ): boolean => {
    const rect = canvasContainerRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    const viewW = Math.max(240, targetBounds.width / targetZoom);
    const viewH = Math.max(180, targetBounds.height / targetZoom);
    const scale = Math.min(rect.width / viewW, rect.height / viewH);
    const viewCenterX =
      targetBounds.minX + targetBounds.width / 2 - currentPan.x / targetZoom;
    const viewCenterY =
      targetBounds.minY + targetBounds.height / 2 - currentPan.y / targetZoom;
    const pxX = rect.width / 2 + (pt.x - viewCenterX) * scale;
    const pxY = rect.height / 2 + (pt.y - viewCenterY) * scale;
    const rolodexWidthPx =
      typeof window !== 'undefined' && window.innerWidth >= 1280 ? 366 : 332;
    const safeRight = rect.width - rolodexWidthPx - 40;
    return pxX > safeRight || pxX < 36 || pxY < 56 || pxY > rect.height - 40;
  };

  const animatePanTo = (
    targetPan: { x: number; y: number },
    targetZoom?: number,
    onDone?: () => void,
  ) => {
    stopPanAnimation();
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (
      reducedMotion ||
      typeof requestAnimationFrame === 'undefined' ||
      typeof performance === 'undefined'
    ) {
      if (targetZoom !== undefined) setZoom(targetZoom);
      setPan(targetPan);
      onDone?.();
      return;
    }
    const startPan = { ...panRef.current };
    const startZoom = zoomRef.current;
    const endZoom = targetZoom ?? startZoom;
    if (
      Math.abs(targetPan.x - startPan.x) < 1 &&
      Math.abs(targetPan.y - startPan.y) < 1 &&
      Math.abs(endZoom - startZoom) < 0.005
    ) {
      if (targetZoom !== undefined) setZoom(endZoom);
      setPan(targetPan);
      onDone?.();
      return;
    }
    const startTime = performance.now();
    const duration = 220;
    const step = (now: number) => {
      const t = Math.min(1, (now - startTime) / duration);
      const ease = 1 - Math.pow(1 - t, 3);
      setPan({
        x: Number((startPan.x + (targetPan.x - startPan.x) * ease).toFixed(1)),
        y: Number((startPan.y + (targetPan.y - startPan.y) * ease).toFixed(1)),
      });
      if (targetZoom !== undefined) {
        setZoom(Number((startZoom + (endZoom - startZoom) * ease).toFixed(3)));
      }
      if (t < 1) {
        panAnimRafRef.current = requestAnimationFrame(step);
      } else {
        panAnimRafRef.current = null;
        onDone?.();
      }
    };
    panAnimRafRef.current = requestAnimationFrame(step);
  };

  const scheduleCenterOn = (opts: {
    nodeId: string;
    force: boolean;
    resetZoom?: boolean;
    pointOverride?: { x: number; y: number };
  }) => {
    const id = ++centerReqIdRef.current;
    pendingCenterRef.current = { id, ...opts };
    setCenterTick((t) => t + 1);
  };

  const handleZoomBy = (delta: number) => {
    stopPanAnimation();
    setZoom((z) => Number(Math.max(0.45, Math.min(3.5, z + delta)).toFixed(2)));
  };

  const handleResetView = () => {
    stopPanAnimation();
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const handleCloseRolodex = () => {
    setRolodexOpen(false);
    setSearchOpen(false);
    setSearchQuery('');
  };

  const handleSelectSearchEntity = (node: CanonicalGraphNode) => {
    onSelectGraphItem(node.id);
    setSourceFilterId(null);
    setEntityTypeFilterId(null);
    setFocusNodeId(node.id);
    setFocusHops(1);
    setRolodexOpen(true);
    setActiveFacet('overview');
    setSearchOpen(false);
    setSearchQuery(node.name);
    scheduleCenterOn({ nodeId: node.id, force: true, resetZoom: true });
  };

  const handleNodeClick = (
    e: React.MouseEvent | React.KeyboardEvent,
    nodeId: string,
  ) => {
    e.stopPropagation();
    const wasClosed = !rolodexOpen;
    onSelectGraphItem(nodeId);
    setRolodexOpen(true);
    setActiveFacet('overview');
    setSearchOpen(false);
    scheduleCenterOn({ nodeId, force: wasClosed });
  };

  const handleEdgeClick = (
    e: React.MouseEvent | React.KeyboardEvent,
    edge: DerivedGraphEdge,
  ) => {
    e.stopPropagation();
    const wasClosed = !rolodexOpen;
    onSelectGraphItem(edge.id);
    setRolodexOpen(true);
    setActiveFacet('overview');
    setSearchOpen(false);
    const p1 = coords.get(edge.fromNodeId);
    const p2 = coords.get(edge.toNodeId);
    const mid =
      p1 && p2
        ? { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 }
        : p1 ?? p2;
    scheduleCenterOn({
      nodeId: edge.fromNodeId,
      force: wasClosed,
      pointOverride: mid,
    });
  };

  const handleSvgWheel = (e: React.WheelEvent<SVGSVGElement>) => {
    if (e.ctrlKey || e.metaKey || isLargeGraph) {
      e.preventDefault();
      handleZoomBy(e.deltaY < 0 ? 0.16 : -0.16);
    }
  };

  const handleSvgPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if ((e.target as Element).closest('[data-node-id],[data-edge-id]')) return;
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      origX: pan.x,
      origY: pan.y,
      moved: false,
    };
  };

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (Math.hypot(dx, dy) > 4) {
      dragRef.current.moved = true;
      lastDragAtRef.current = Date.now();
      stopPanAnimation();
      setPan({ x: dragRef.current.origX + dx, y: dragRef.current.origY + dy });
    }
  };

  const handleSvgPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!dragRef.current.active) return;
    const moved =
      dragRef.current.moved ||
      Math.hypot(
        e.clientX - dragRef.current.startX,
        e.clientY - dragRef.current.startY,
      ) > 4;
    if (moved) {
      lastDragAtRef.current = Date.now();
    }
    dragRef.current.active = false;
  };

  const handleSvgPointerCancel = () => {
    dragRef.current.active = false;
  };

  const handleSvgClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if ((e.target as Element).closest('[data-node-id],[data-edge-id]')) return;
    if (Date.now() - lastDragAtRef.current < 300) return;
    handleCloseRolodex();
  };

  const handleFacetStackWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (Math.abs(e.deltaY) < 12) return;
    const target = e.target as HTMLElement | null;
    const openCard = target?.closest('[data-focused="true"]');
    const scrollEl = openCard
      ? (target?.closest('.fn-scroll') as HTMLElement | null)
      : null;
    if (scrollEl) {
      const { scrollTop, scrollHeight, clientHeight } = scrollEl;
      const canScrollDown =
        e.deltaY > 0 && scrollTop + clientHeight < scrollHeight - 1;
      const canScrollUp = e.deltaY < 0 && scrollTop > 1;
      if (canScrollDown || canScrollUp) {
        return;
      }
    }
    const now = Date.now();
    if (now - lastWheelAtRef.current < 200) return;
    lastWheelAtRef.current = now;

    const currentIdx = FACET_ORDER.indexOf(activeFacet);
    const safeIdx = currentIdx === -1 ? 1 : currentIdx;
    const nextIdx = Math.max(
      0,
      Math.min(FACET_ORDER.length - 1, safeIdx + (e.deltaY > 0 ? 1 : -1)),
    );
    if (nextIdx !== safeIdx) {
      e.preventDefault();
      setActiveFacet(FACET_ORDER[nextIdx]!);
    }
  };

  // Cross-page provenance focus from Stage 04 Synthesis or Stage 02 Drill:
  // open Rolodex, focus 1-hop neighborhood, select target node, and pan slightly left of center
  useEffect(() => {
    if (!focusRequest?.nodeId) return;
    if (lastHandledFocusSeqRef.current === focusRequest.seq) return;
    lastHandledFocusSeqRef.current = focusRequest.seq;

    setRolodexOpen(true);
    setActiveFacet('overview');
    setSearchOpen(false);
    setSourceFilterId(null);
    setEntityTypeFilterId(null);
    setFocusNodeId(focusRequest.nodeId);
    setFocusHops(focusRequest.hops);

    const selectedMatchesFocus =
      selectedItemId === focusRequest.nodeId ||
      graph.edges.some(
        (e) =>
          e.id === selectedItemId &&
          (e.fromNodeId === focusRequest.nodeId ||
            e.toNodeId === focusRequest.nodeId),
      );
    if (!selectedMatchesFocus) {
      onSelectGraphItem(focusRequest.nodeId);
    }

    scheduleCenterOn({
      nodeId: focusRequest.nodeId,
      force: true,
      resetZoom: true,
    });
  }, [focusRequest?.seq, focusRequest?.nodeId, focusRequest?.hops]);

  // Execute pending smooth pan/center once updated coords & bounds are ready
  useEffect(() => {
    const req = pendingCenterRef.current;
    if (!req || req.id === completedCenterIdRef.current) return;

    const pt = req.pointOverride ?? coords.get(req.nodeId);
    if (!pt) return;

    const targetZoom = req.resetZoom ? 1 : zoomRef.current;
    if (
      !req.force &&
      !isPointOccludedOrEdge(pt, bounds, targetZoom, panRef.current)
    ) {
      completedCenterIdRef.current = req.id;
      if (pendingCenterRef.current?.id === req.id) {
        pendingCenterRef.current = null;
      }
      return;
    }
    const targetPan = computeCenteredPanForNode(pt, bounds, targetZoom, true);
    animatePanTo(targetPan, req.resetZoom ? 1 : undefined, () => {
      completedCenterIdRef.current = req.id;
      if (pendingCenterRef.current?.id === req.id) {
        pendingCenterRef.current = null;
      }
    });
  }, [centerTick, coords, bounds]);

  useEffect(() => {
    setAliasesExpanded(false);
    setActiveFacet('overview');
  }, [focalNode?.id]);

  // Computed viewBox incorporating zoom and pan cleanly (zero NaN!)
  const viewBoxW = Math.max(240, bounds.width / zoom);
  const viewBoxH = Math.max(180, bounds.height / zoom);
  const viewBoxX = bounds.minX + (bounds.width - viewBoxW) / 2 - pan.x / zoom;
  const viewBoxY = bounds.minY + (bounds.height - viewBoxH) / 2 - pan.y / zoom;

  const renderCompactSliceCard = (sl: DataSlice) => {
    const src = sourceMap.get(sl.sourceId);
    const mod: SourceModality = src?.modality ?? 'document';
    const isExp = expandedEvidenceId === sl.id;
    const showClip =
      visibleClipId === sl.id && (mod === 'audio' || mod === 'video') &&
      Boolean(sl.audioRangeSec ?? sl.videoRangeSec);
    const mediaUrl = showClip ? player.getSliceMediaUrl(src) : null;
    const isPlaying = player.isSlicePlaying(sl.id);
    const spotLabel = formatSliceSpotForLocale(sl, src, locale);

    return (
      <div
        key={sl.id}
        className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2 space-y-1.5"
      >
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            aria-expanded={isExp}
            onClick={() => setExpandedEvidenceId(isExp ? null : sl.id)}
            className="flex-1 min-w-0 text-left cursor-pointer group"
          >
            <p className="text-[12.5px] font-medium text-[var(--ink)] group-hover:text-[var(--accent-text)] leading-snug">
              {sl.headline}
            </p>
            <p className="text-[11px] text-[var(--ink-secondary)] mt-0.5 truncate tabular-nums">
              {formatExcerptChipLabel(sl.id, isEn)} · {spotLabel}
            </p>
          </button>
          <div className="flex items-center gap-1 shrink-0">
            {onInspectSlice && (
              <button
                type="button"
                onClick={() => onInspectSlice(sl.id)}
                title={isEn ? 'Open original excerpt in Stage 01' : '在 01 线索整理查看原文摘录'}
                className="h-6 px-1.5 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)] text-[10.5px] font-medium inline-flex items-center gap-1 cursor-pointer hover:bg-[var(--accent-border)]/70"
              >
                <span>{isEn ? 'Source' : '原文'}</span>
                <ExternalLink className="w-2.5 h-2.5" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setExpandedEvidenceId(isExp ? null : sl.id)}
              aria-label={isExp ? 'Collapse evidence' : 'Expand evidence'}
              className="h-6 w-6 rounded-[4px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:bg-[var(--subtle-hover)] cursor-pointer"
            >
              {isExp ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>

        <div
          className="fn-accordion"
          data-open={isExp ? 'true' : 'false'}
        >
          <div className="fn-accordion-inner">
            <div className="pt-1.5 border-t border-[var(--border-subtle)] space-y-2 text-[12px]">
              {mod === 'image' && src?.imageUrl && (
                <div className="relative rounded-[6px] overflow-hidden bg-[#111318] max-h-[150px]">
                  <img
                    src={src.imageUrl}
                    alt={src.title}
                    className="w-full max-h-[150px] object-cover block"
                  />
                </div>
              )}
              {showClip && src && (
                <>
                  {mediaUrl && (mod === 'video' ? (
                    <video
                      ref={player.getMediaRefCallback(sl.id)}
                      src={mediaUrl}
                      preload="none"
                      playsInline
                      aria-label={sl.headline}
                      className="w-full max-h-[150px] rounded-[6px] bg-[#111318] object-contain"
                      data-testid={`evidence-video-${sl.id}`}
                    />
                  ) : (
                    <audio
                      ref={player.getMediaRefCallback(sl.id)}
                      src={mediaUrl}
                      preload="none"
                      data-testid={`evidence-audio-${sl.id}`}
                    />
                  ))}
                  <div className="flex items-center gap-2">
                    {player.hasMediaError(src.id) ? (
                      <span role="status" className="text-[11px] text-[var(--ink-secondary)]">
                        {isEn ? 'Clip unavailable' : '片段暂时无法播放'}
                      </span>
                    ) : (
                      <button
                        type="button"
                        aria-label={
                          isEn
                            ? `${isPlaying ? 'Pause' : 'Play'} ${mod} clip`
                            : `${isPlaying ? '暂停' : '播放'}${mod === 'audio' ? '音频' : '视频'}片段`
                        }
                        onClick={() => player.toggleSlice(sl, src)}
                        className="lg-btn-primary h-6 w-6 rounded-[4px] inline-flex items-center justify-center cursor-pointer"
                      >
                        {isPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                      </button>
                    )}
                    <span className="text-[11px] text-[var(--ink-secondary)] tabular-nums">
                      {sl.locator}
                    </span>
                  </div>
                </>
              )}
              {sl.rawQuote && (
                <p className="text-[12.5px] text-[var(--ink)] leading-relaxed">
                  “{sl.rawQuote}”
                </p>
              )}
              {sl.boundary && (
                <p className="text-[11.5px] text-[var(--ink-secondary)] leading-relaxed">
                  {sl.boundary}
                </p>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderToolbarActions = () => (
    <div className="flex items-center gap-1.5 shrink-0 flex-nowrap">
      <span className="hidden xl:inline text-[12px] font-semibold tracking-[-0.01em] text-[var(--ink-secondary)] whitespace-nowrap">
        {isEn ? 'Knowledge Graph' : '知识图谱'}
      </span>
      <span className="hidden xl:inline text-[11px] text-[var(--ink-faint)] tabular-nums whitespace-nowrap mr-1">
        {isEn
          ? `${visibleNodes.length} entities · ${visibleEdges.length} relations`
          : `${visibleNodes.length} 个实体 · ${visibleEdges.length} 条关系`}
      </span>

      {onBuildKnowledgeGraph && (
        <button
          type="button"
          data-testid="build-kg-toolbar-btn"
          disabled={buildingGraph}
          onClick={() => void onBuildKnowledgeGraph('full')}
          className="h-[28px] px-2 xl:px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
        >
          {buildingGraph ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-text)]" aria-hidden="true" />
          ) : (
            <RefreshCw className="w-3.5 h-3.5 text-[var(--accent-text)]" aria-hidden="true" />
          )}
          <span>
            {graph.nodes.length > 0
              ? isEn
                ? 'Rebuild Graph'
                : '重建图谱'
              : isEn
                ? 'Build Graph'
                : '构建知识图谱'}
          </span>
        </button>
      )}

      <button
        type="button"
        aria-label={
          copied
            ? isEn
              ? 'Copied'
              : '已复制'
            : isEn
              ? 'Copy MD'
              : '复制 MD'
        }
        disabled={!hasReport}
        title={noReportHint}
        onClick={() => void handleCopyMarkdown()}
        className="h-[28px] px-2 xl:px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
      >
        {copied ? (
          <Check className="w-3.5 h-3.5 text-[var(--success-text)]" aria-hidden="true" />
        ) : (
          <Copy className="w-3.5 h-3.5 text-[var(--ink-secondary)]" aria-hidden="true" />
        )}
        <span className="hidden xl:inline">
          {copied
            ? isEn
              ? 'Copied'
              : '已复制'
            : isEn
              ? 'Copy MD'
              : '复制 MD'}
        </span>
      </button>

      {onOpenGoogleDrive && (
        <button
          type="button"
          data-testid="studio-save-drive-btn"
          aria-label={isEn ? 'Save to Google Drive' : '保存到 Google Drive'}
          onClick={onOpenGoogleDrive}
          className="h-[28px] px-2 xl:px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer transition-colors whitespace-nowrap"
        >
          <FolderSync className="w-3.5 h-3.5 text-[var(--accent-text)]" aria-hidden="true" />
          <span className="hidden xl:inline">Drive</span>
        </button>
      )}

      <button
        type="button"
        aria-label={isEn ? 'Download Markdown' : '下载 Markdown'}
        disabled={!hasReport}
        title={noReportHint}
        onClick={handleDownloadMarkdown}
        className="h-[28px] px-2 xl:px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
      >
        <Download className="w-3.5 h-3.5 text-[var(--ink-secondary)]" aria-hidden="true" />
        <span className="hidden xl:inline">{isEn ? 'Download' : '下载'}</span>
      </button>
    </div>
  );

  const renderGraphWorkspace = () => {
    if (graph.nodes.length === 0) {
      return (
        <>
          <header className="h-[48px] shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-4 flex items-center justify-between gap-2 flex-nowrap overflow-hidden">
            <span className="text-[12px] font-semibold tracking-[-0.01em] text-[var(--ink-secondary)] whitespace-nowrap">
              {isEn ? 'Knowledge Graph' : '知识图谱'}
            </span>
            {renderToolbarActions()}
          </header>
          <div className="flex-1 min-h-0 studio-dot-grid p-8 flex flex-col items-center justify-center text-center space-y-4">
            <div className="w-10 h-10 mx-auto rounded-[8px] bg-[var(--accent-tint)] border border-[var(--border)] text-[var(--accent-text)] inline-flex items-center justify-center">
              <Network className="w-5 h-5" aria-hidden="true" />
            </div>
            <div className="space-y-1.5 max-w-[44ch] mx-auto">
              <h2 className="font-serif text-[20px] font-semibold text-[var(--ink)]">
                {isEn ? 'Knowledge Graph Not Built Yet' : '尚未构建知识图谱'}
              </h2>
              <p className="text-[13.5px] text-[var(--ink-secondary)] leading-relaxed">
                {isEn
                  ? 'Extract cross-source entities, relations, and epistemic tensions from your curated excerpts.'
                  : '从已提取摘录中抽取跨资料实体、关系三元组与张力假设，自动构建交互知识图谱。'}
              </p>
            </div>
            {onBuildKnowledgeGraph && (
              <button
                type="button"
                data-testid="build-kg-empty-btn"
                disabled={buildingGraph}
                onClick={() => void onBuildKnowledgeGraph('full')}
                className="lg-btn-primary h-[36px] px-4 rounded-[6px] text-[13px] font-medium inline-flex items-center gap-2 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
              >
                {buildingGraph ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Sparkles className="w-4 h-4" aria-hidden="true" />
                )}
                <span>
                  {buildingGraph
                    ? isEn
                      ? 'Building Knowledge Graph…'
                      : '正在构建知识图谱…'
                    : isEn
                      ? 'Build Knowledge Graph'
                      : '一键构建知识图谱'}
                </span>
              </button>
            )}
          </div>
          <div className="h-[40px] shrink-0 border-t border-[var(--border)] bg-[var(--bg)] px-4 flex items-center justify-between text-[11px] text-[var(--ink-faint)] tabular-nums">
            <span>{isEn ? '0 entities · 0 relations' : '0 个实体 · 0 条关系'}</span>
          </div>
        </>
      );
    }

    const activeIdx = Math.max(0, FACET_ORDER.indexOf(activeFacet));
    const showSearchDropdown = searchOpen && searchQuery.trim().length > 0;

    return (
      <>
        {/* Clean 48px Top Bar (zero wrapping at 1024px & 1440px) */}
        <header className="h-[48px] shrink-0 border-b border-[var(--border)] bg-[var(--bg)] px-4 flex items-center justify-between gap-2 flex-nowrap overflow-hidden">
          <div className="flex items-center gap-1.5 min-w-0 flex-nowrap">
            {/* Core Skeleton vs Full Graph Segmented Toggle */}
            <div
              role="group"
              aria-label={isEn ? 'Graph scope mode' : '图谱视图范围'}
              className="inline-flex items-center p-0.5 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)] shrink-0"
            >
              <button
                type="button"
                data-testid="graph-scope-core"
                aria-pressed={scopeMode === 'core'}
                onClick={() => {
                  setScopeMode('core');
                  setFocusNodeId(null);
                  handleResetView();
                }}
                className={`h-[24px] px-2 rounded-[4px] text-[11.5px] tabular-nums cursor-pointer transition-colors whitespace-nowrap ${
                  scopeMode === 'core'
                    ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
                }`}
              >
                {isEn
                  ? `Core ${subgraph.coreHubCount}`
                  : `核心 ${subgraph.coreHubCount}`}
              </button>
              <button
                type="button"
                data-testid="graph-scope-full"
                aria-pressed={scopeMode === 'full'}
                onClick={() => {
                  setScopeMode('full');
                  setFocusNodeId(null);
                  handleResetView();
                }}
                className={`h-[24px] px-2 rounded-[4px] text-[11.5px] tabular-nums cursor-pointer transition-colors whitespace-nowrap ${
                  scopeMode === 'full'
                    ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
                }`}
              >
                {isEn
                  ? `Full ${graph.nodes.length}`
                  : `全量 ${graph.nodes.length}`}
              </button>
            </div>

            {/* Filter by Source */}
            <select
              data-testid="graph-source-filter"
              aria-label={isEn ? 'Filter graph by source' : '按资料来源筛选图谱'}
              value={sourceFilterId ?? ''}
              onChange={(e) => {
                setSourceFilterId(e.target.value || null);
                handleResetView();
              }}
              className="h-[28px] w-[90px] xl:w-[134px] shrink min-w-0 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[12px] text-[var(--ink)] truncate"
            >
              <option value="">{isEn ? 'All Sources' : '全部资料'}</option>
              {sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {formatShortSourceNameForLocale(s, locale)}
                </option>
              ))}
            </select>

            {/* Filter by Entity Type */}
            <select
              data-testid="graph-entity-type-filter"
              aria-label={isEn ? 'Filter graph by entity type' : '按实体类别筛选图谱'}
              value={entityTypeFilterId ?? ''}
              onChange={(e) => {
                setEntityTypeFilterId(e.target.value || null);
                handleResetView();
              }}
              className="h-[28px] w-[88px] xl:w-[128px] shrink min-w-0 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[12px] text-[var(--ink)] truncate"
            >
              <option value="">{isEn ? 'All Types' : '全部实体类'}</option>
              {graphEntityTypes.map((et) => (
                <option key={et.id} value={et.id}>
                  {et.name} ({et.count})
                </option>
              ))}
            </select>

            {/* Active 1-2 Hop Neighborhood Focus Banner */}
            {focusNodeId && (
              <div
                data-testid="graph-hop-focus-banner"
                className="inline-flex items-center gap-0.5 px-1.5 h-[28px] rounded-[6px] bg-[var(--subtle)] border border-[var(--border)] text-[11.5px] text-[var(--ink)] shrink-0 whitespace-nowrap"
              >
                <Crosshair className="w-3 h-3 shrink-0 text-[var(--accent-text)] mr-0.5" aria-hidden="true" />
                <button
                  type="button"
                  onClick={() => setFocusHops(1)}
                  className={`px-1.5 py-0.5 rounded-[4px] tabular-nums cursor-pointer transition-colors ${
                    focusHops === 1
                      ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
                  }`}
                >
                  {isEn ? '1-Hop' : '1跳'}
                </button>
                <button
                  type="button"
                  onClick={() => setFocusHops(2)}
                  className={`px-1.5 py-0.5 rounded-[4px] tabular-nums cursor-pointer transition-colors ${
                    focusHops === 2
                      ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                      : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
                  }`}
                >
                  {isEn ? '2-Hop' : '2跳'}
                </button>
                <button
                  type="button"
                  data-testid="graph-clear-hop-focus"
                  onClick={() => {
                    setFocusNodeId(null);
                    handleResetView();
                  }}
                  aria-label={isEn ? 'Clear neighborhood focus' : '取消邻域聚焦'}
                  className="ml-0.5 text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer"
                >
                  <X className="w-3 h-3" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>

          {renderToolbarActions()}
        </header>

        {/* Continuous Full-Width Pure White Dot-Grid SVG Canvas + Floating Entity Search + Floating Rolodex */}
        <div
          ref={canvasContainerRef}
          className="relative flex-1 min-h-0 studio-dot-grid overflow-hidden select-none"
        >
          {/* Active filter chip overlay (top-left so top-right stays clean for search) */}
          {canvasFilter && (
            <div className="absolute top-3 left-4 z-10 inline-flex items-center gap-1.5 px-2.5 h-[28px] rounded-[6px] bg-[var(--surface)] border border-[var(--border)] text-[12px] text-[var(--ink)]">
              <span>
                {canvasFilter.kind === 'modality'
                  ? getModalityLabel(canvasFilter.modality, locale)
                  : canvasFilter.kind === 'edgeNature'
                    ? canvasFilter.nature === 'observed'
                      ? isEn
                        ? 'Observed edges'
                        : '观测边'
                      : isEn
                        ? 'Tension / Hypothesis'
                        : '张力 / 假设边'
                    : canvasFilter.entityTypeId}
              </span>
              <button
                type="button"
                onClick={() => onChangeCanvasFilter(null)}
                aria-label={isEn ? 'Clear visual filter' : '清除图例高亮'}
                className="text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          )}

          {/* Top-Right Floating Entity & Alias Search Box (sits cleanly above top: 56px Rolodex) */}
          <div
            ref={searchContainerRef}
            className="absolute top-3 right-4 z-30 w-[264px] sm:w-[272px] max-w-[calc(100%-32px)]"
          >
            <div className="h-[36px] flex items-center gap-1.5 px-2.5 rounded-[6px] bg-[var(--surface)] border border-[var(--border)] focus-within:border-[var(--accent)] shadow-[var(--sort-pill-shadow)] transition-colors">
              <Search className="w-3.5 h-3.5 text-[var(--ink-secondary)] shrink-0" aria-hidden="true" />
              <input
                type="text"
                data-testid="graph-entity-search-input"
                role="combobox"
                aria-expanded={showSearchDropdown}
                aria-controls="graph-entity-search-results"
                aria-autocomplete="list"
                aria-label={
                  isEn
                    ? 'Search graph entities or aliases'
                    : '搜索图谱实体或别名'
                }
                placeholder={
                  isEn ? 'Search entity or alias…' : '搜索实体或别名…'
                }
                value={searchQuery}
                onFocus={() => {
                  if (searchQuery.trim().length > 0) {
                    setSearchOpen(true);
                  }
                }}
                onClick={() => {
                  if (searchQuery.trim().length > 0) {
                    setSearchOpen(true);
                  }
                }}
                onChange={(e) => {
                  const val = e.target.value;
                  setSearchQuery(val);
                  setSearchOpen(val.trim().length > 0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setSearchOpen(false);
                    return;
                  }
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    if (searchMatches.length > 0) {
                      setSearchOpen(true);
                      setActiveSearchIndex((idx) =>
                        (idx + 1) % searchMatches.length,
                      );
                    }
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    if (searchMatches.length > 0) {
                      setSearchOpen(true);
                      setActiveSearchIndex((idx) =>
                        (idx - 1 + searchMatches.length) % searchMatches.length,
                      );
                    }
                    return;
                  }
                  if (e.key === 'Enter') {
                    const target =
                      searchMatches[activeSearchIndex] ?? searchMatches[0];
                    if (target) {
                      e.preventDefault();
                      handleSelectSearchEntity(target.node);
                    }
                  }
                }}
                className="flex-1 min-w-0 bg-transparent text-[12.5px] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:outline-none"
              />
              {searchQuery.length > 0 && (
                <button
                  type="button"
                  aria-label={isEn ? 'Clear search' : '清除搜索'}
                  onClick={() => {
                    setSearchQuery('');
                    setSearchOpen(false);
                  }}
                  className="h-5 w-5 rounded-[4px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] cursor-pointer shrink-0"
                >
                  <X className="w-3 h-3" aria-hidden="true" />
                </button>
              )}
            </div>

            {showSearchDropdown && (
              <div
                id="graph-entity-search-results"
                data-testid="graph-entity-search-results"
                role="listbox"
                aria-label={isEn ? 'Entity search results' : '实体搜索结果'}
                className="absolute top-full left-0 right-0 mt-1 z-40 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)] max-h-[280px] overflow-y-auto fn-scroll py-1"
              >
                {searchMatches.length === 0 ? (
                  <div className="px-3 py-2 text-[12px] text-[var(--ink-secondary)]">
                    {isEn ? 'No matching entities' : '未找到匹配实体'}
                  </div>
                ) : (
                  searchMatches.map((item, idx) => {
                    const style =
                      entityPalette[item.node.color] ??
                      entityPalette.teal;
                    const isHighlighted = idx === activeSearchIndex;
                    return (
                      <button
                        key={item.node.id}
                        type="button"
                        role="option"
                        aria-selected={isHighlighted}
                        data-testid={`graph-entity-search-option-${item.node.id}`}
                        onMouseEnter={() => setActiveSearchIndex(idx)}
                        onClick={() => handleSelectSearchEntity(item.node)}
                        className={`w-full px-2.5 py-1.5 text-left flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                          isHighlighted
                            ? 'bg-[var(--accent-tint)] text-[var(--ink)]'
                            : 'bg-transparent hover:bg-[var(--rail-bg)] text-[var(--ink)]'
                        }`}
                      >
                        <span className="min-w-0 flex items-center gap-2">
                          <span
                            className={`w-2 h-2 rounded-full shrink-0 ${style.dot}`}
                            aria-hidden="true"
                          />
                          <span className="min-w-0 flex flex-col">
                            <span className="text-[12.5px] font-medium text-[var(--ink)] truncate">
                              {item.node.name}
                            </span>
                            {item.matchedAlias && (
                              <span className="text-[11px] text-[var(--ink-secondary)] truncate">
                                {isEn
                                  ? `aka ${item.matchedAlias}`
                                  : `别名 · ${item.matchedAlias}`}
                              </span>
                            )}
                          </span>
                        </span>
                        <span className="text-[10.5px] text-[var(--ink-secondary)] tabular-nums shrink-0">
                          {item.node.entityTypeName} · {item.degree}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            )}
          </div>

          {/* Interactive SVG Graph Canvas */}
          <svg
            role="group"
            aria-label={
              isEn ? 'Interactive Knowledge Graph canvas' : '交互知识图谱画布'
            }
            viewBox={`${formatViewBoxNumber(viewBoxX)} ${formatViewBoxNumber(viewBoxY)} ${formatViewBoxNumber(viewBoxW)} ${formatViewBoxNumber(viewBoxH)}`}
            onWheel={handleSvgWheel}
            onPointerDown={handleSvgPointerDown}
            onPointerMove={handleSvgPointerMove}
            onPointerUp={handleSvgPointerUp}
            onPointerCancel={handleSvgPointerCancel}
            onPointerLeave={handleSvgPointerCancel}
            onClick={handleSvgClick}
            className="w-full h-full block cursor-grab active:cursor-grabbing"
          >
            <defs>
              <marker
                id="kg-arrow-muted"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill={isDark ? '#7D8188' : '#737982'} />
              </marker>
              <marker
                id="kg-arrow-selected"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill={isDark ? '#1072C3' : '#1258DC'} />
              </marker>
              <marker
                id="kg-arrow-tension"
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill={isDark ? '#FBBF24' : '#B45309'} />
              </marker>
            </defs>

            {/* Edges Layer */}
            <g>
              {visibleEdges.map((edge) => {
                const p1 = coords.get(edge.fromNodeId);
                const p2 = coords.get(edge.toNodeId);
                if (!p1 || !p2) return null;

                const nature: EdgeNature = resolveCanonicalEdgeNature(edge);
                const isTensionOrHyp = nature === 'tension' || nature === 'hypothesis';
                const isSelected = effectiveSelectedId === edge.id;
                const touchesActive =
                  selectedNode?.id === edge.fromNodeId ||
                  selectedNode?.id === edge.toNodeId ||
                  hoveredNodeId === edge.fromNodeId ||
                  hoveredNodeId === edge.toNodeId;
                const passesFilter = isEdgeHighlightedByCanvasFilter(edge);

                const dx = p2.x - p1.x;
                const dy = p2.y - p1.y;
                const dist = Math.max(1, Math.hypot(dx, dy));
                const r1 = (subgraph.metricsByNodeId.get(edge.fromNodeId)?.radius ?? 12) + 3;
                const r2 = (subgraph.metricsByNodeId.get(edge.toNodeId)?.radius ?? 12) + 7;
                const x1 = p1.x + (dx / dist) * Math.min(r1, dist * 0.4);
                const y1 = p1.y + (dy / dist) * Math.min(r1, dist * 0.4);
                const x2 = p2.x - (dx / dist) * Math.min(r2, dist * 0.45);
                const y2 = p2.y - (dy / dist) * Math.min(r2, dist * 0.45);
                const midX = (x1 + x2) / 2;
                const midY = (y1 + y2) / 2;

                const edgeOpacity = !passesFilter
                  ? 0.14
                  : isSelected || touchesActive
                    ? 1
                    : visibleEdges.length > 80
                      ? isTensionOrHyp
                        ? 0.96
                        : 0.92
                      : 0.94;

                const showMidLabel =
                  isSelected ||
                  touchesActive ||
                  (visibleEdges.length <= 24 && passesFilter) ||
                  (isTensionOrHyp && visibleEdges.length <= 60);

                return (
                  <g
                    key={edge.id}
                    data-edge-id={edge.id}
                    data-edge-nature={nature}
                    role="button"
                    tabIndex={0}
                    aria-label={`Relation ${edge.fromName} ${edge.relationLabel} ${edge.toName}`}
                    onClick={(e) => handleEdgeClick(e, edge)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleEdgeClick(e, edge);
                      }
                    }}
                    style={{ opacity: edgeOpacity }}
                    className="cursor-pointer focus:outline-none"
                  >
                    <line
                      x1={x1.toFixed(1)}
                      y1={y1.toFixed(1)}
                      x2={x2.toFixed(1)}
                      y2={y2.toFixed(1)}
                      stroke="transparent"
                      strokeWidth={16}
                    />
                    <line
                      x1={x1.toFixed(1)}
                      y1={y1.toFixed(1)}
                      x2={x2.toFixed(1)}
                      y2={y2.toFixed(1)}
                      strokeWidth={isSelected ? 2.5 : isTensionOrHyp ? 2 : 1.35}
                      strokeDasharray={isTensionOrHyp ? '5 4' : undefined}
                      className={
                        isTensionOrHyp
                          ? 'stroke-[#B45309] dark:stroke-[#FBBF24]'
                          : isSelected || touchesActive
                            ? 'stroke-[var(--accent)]'
                            : 'stroke-[#737982] dark:stroke-[#7D8188]'
                      }
                      markerEnd={
                        isTensionOrHyp
                          ? 'url(#kg-arrow-tension)'
                          : isSelected || touchesActive
                            ? 'url(#kg-arrow-selected)'
                            : 'url(#kg-arrow-muted)'
                      }
                    />

                    {showMidLabel && (
                      <g transform={`translate(${midX.toFixed(1)}, ${midY.toFixed(1)})`}>
                        <rect
                          x={-48}
                          y={-10}
                          width={96}
                          height={20}
                          rx={4}
                          fill={
                            isSelected
                              ? isTensionOrHyp
                                ? isDark
                                  ? '#92400E'
                                  : '#9A5B02'
                                : isDark
                                  ? '#1072C3'
                                  : '#1258DC'
                              : isDark
                                ? '#1A1D22'
                                : '#FFFFFF'
                          }
                          stroke={
                            isSelected
                              ? 'none'
                              : isTensionOrHyp
                                ? isDark
                                  ? '#F59E0B'
                                  : '#B45309'
                                : isDark
                                  ? '#26292E'
                                  : '#E8EAEE'
                          }
                          strokeWidth={1}
                        />
                        <text
                          textAnchor="middle"
                          dominantBaseline="central"
                          fontSize={10.5}
                          fontWeight={isSelected ? 600 : 500}
                          fill={
                            isSelected
                              ? '#FFFFFF'
                              : isTensionOrHyp
                                ? isDark
                                  ? '#FBBF24'
                                  : '#9A5B02'
                                : isDark
                                  ? '#D8DCE3'
                                  : '#1F232A'
                          }
                        >
                          {truncateLabel(edge.relationLabel, 14)}
                        </text>
                      </g>
                    )}
                  </g>
                );
              })}
            </g>

            {/* Nodes Layer: Lightweight Semantic Circles + Anti-Collision Single-Line Labels */}
            <g>
              {visibleNodes.map((node) => {
                const pos = coords.get(node.id);
                if (!pos) return null;
                const metric = subgraph.metricsByNodeId.get(node.id) ?? {
                  crossSourceCount: node.sourceIds.length,
                  degree: 0,
                  radius: 12,
                  isHub: node.sourceIds.length >= 2,
                  hasTensionOrHypothesis: false,
                };
                const style =
                  entityPalette[node.color] ?? entityPalette.teal;
                const isSelected = effectiveSelectedId === node.id;
                const isFocusedRoot = focusNodeId === node.id;
                const isHovered = hoveredNodeId === node.id;
                const passesFilter = isNodeHighlightedByCanvasFilter(node);
                const showLabel = visibleLabelIds.has(node.id);
                const rx = Math.round(pos.x);
                const ry = Math.round(pos.y);

                return (
                  <g
                    key={node.id}
                    data-node-id={node.id}
                    data-layout-x={rx}
                    data-layout-y={ry}
                    role="button"
                    tabIndex={0}
                    aria-label={`Entity ${node.name} (${node.entityTypeName})`}
                    onClick={(e) => handleNodeClick(e, node.id)}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      setFocusNodeId(node.id);
                      setFocusHops(1);
                      setRolodexOpen(true);
                      scheduleCenterOn({
                        nodeId: node.id,
                        force: true,
                        resetZoom: true,
                      });
                    }}
                    onMouseEnter={() => setHoveredNodeId(node.id)}
                    onMouseLeave={() => setHoveredNodeId(null)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleNodeClick(e, node.id);
                      }
                    }}
                    style={{ opacity: passesFilter ? 1 : 0.16 }}
                    className="cursor-pointer focus:outline-none"
                  >
                    {/* Transparent geometry anchor preserving bounding-box contract */}
                    <rect
                      x={rx - 93}
                      y={ry - 31}
                      width={186}
                      height={62}
                      fill="transparent"
                    />

                    {/* Selection / Focus Halo Ring */}
                    {(isSelected || isFocusedRoot || isHovered) && (
                      <circle
                        cx={rx}
                        cy={ry}
                        r={metric.radius + 5}
                        fill="none"
                        stroke={
                          isFocusedRoot
                            ? isDark
                              ? '#F59E0B'
                              : '#C27803'
                            : isDark
                              ? '#1072C3'
                              : '#1258DC'
                        }
                        strokeWidth={2}
                        strokeDasharray={isFocusedRoot ? '3 2' : undefined}
                      />
                    )}

                    {/* Crisp Semantic Circle Node */}
                    <circle
                      cx={rx}
                      cy={ry}
                      r={metric.radius}
                      fill={isSelected ? style.strokeHex : style.fill}
                      stroke={style.strokeHex}
                      strokeWidth={metric.isHub || isSelected ? 2.2 : 1.5}
                    />

                    {/* Hub cross-source count badge inside circle when >= 2 sources */}
                    {metric.crossSourceCount >= 2 && (
                      <text
                        x={rx}
                        y={ry}
                        textAnchor="middle"
                        dominantBaseline="central"
                        fontSize={10}
                        fontWeight={600}
                        fontFamily="var(--font-sans, sans-serif)"
                        fill={
                          isSelected
                            ? isDark
                              ? '#0F1115'
                              : '#FFFFFF'
                            : style.text
                        }
                      >
                        {metric.crossSourceCount}
                      </text>
                    )}

                    {/* Compact Single-Line Label (collision-culled at scale) */}
                    {showLabel && (
                      <text
                        x={rx}
                        y={ry + metric.radius + 14}
                        textAnchor="middle"
                        fontSize={isSelected || isHovered ? 12 : 11}
                        fontWeight={isSelected || metric.isHub ? 600 : 500}
                        fill={isDark ? '#F3F5F8' : '#111318'}
                        paintOrder="stroke"
                        stroke={isDark ? '#0F1115' : '#FFFFFF'}
                        strokeWidth={3.5}
                        strokeLinejoin="round"
                      >
                        {truncateLabel(node.name, isSelected || isHovered ? 32 : 18)}
                      </text>
                    )}
                  </g>
                );
              })}
            </g>
          </svg>

          {/* Floating Frameless 4-Card Rolodex Stack (only rendered when rolodexOpen === true) */}
          {rolodexOpen && (
            <aside
              role="complementary"
              aria-label={isEn ? 'Graph Evidence Dossier' : '图谱证据详情面板'}
              data-testid="graph-floating-rolodex"
              className="absolute right-4 top-[56px] bottom-3 w-[332px] xl:w-[366px] max-w-[calc(100%-32px)] z-20 bg-transparent border-0 shadow-none p-0 pointer-events-auto flex flex-col overflow-hidden"
            >
              {focalNode ? (() => {
                const style =
                  entityPalette[focalNode.color] ?? entityPalette.teal;
                const connectedEdges = graph.edges.filter(
                  (e) =>
                    e.fromNodeId === focalNode.id || e.toNodeId === focalNode.id,
                );
                const tensionCount = connectedEdges.filter((e) => {
                  const n = resolveCanonicalEdgeNature(e);
                  return n === 'tension' || n === 'hypothesis';
                }).length;
                const focalTensionEdge =
                  connectedEdges.find((e) => {
                    const n = resolveCanonicalEdgeNature(e);
                    return n === 'tension' || n === 'hypothesis';
                  }) ?? null;
                const nodeSlices = focalNode.sliceIds
                  .map((id) => sliceMap.get(id))
                  .filter((s): s is DataSlice => Boolean(s));
                const evidenceSliceIds = selectedEdge
                  ? Array.from(
                      new Set([...selectedEdge.sliceIds, ...focalNode.sliceIds]),
                    )
                  : focalNode.sliceIds;
                const evidenceSlices = evidenceSliceIds
                  .map((id) => sliceMap.get(id))
                  .filter((s): s is DataSlice => Boolean(s));
                const metric = subgraph.metricsByNodeId.get(focalNode.id);
                const crossPaperCount =
                  metric?.crossSourceCount ?? focalNode.sourceIds.length;
                const totalPaperCount = Math.max(crossPaperCount, sources.length);
                const allAliases = focalNode.aliases ?? [];
                const ALIAS_PREVIEW_LIMIT = 5;
                const hiddenAliasCount = Math.max(
                  0,
                  allAliases.length - ALIAS_PREVIEW_LIMIT,
                );
                const shownAliases =
                  aliasesExpanded || hiddenAliasCount === 0
                    ? allAliases
                    : allAliases.slice(0, ALIAS_PREVIEW_LIMIT);

                const facetMeta: Record<
                  NodeFacetId,
                  {
                    title: string;
                    summary: string;
                    icon: React.ComponentType<{ className?: string }>;
                  }
                > = {
                  aliases: {
                    title: isEn ? 'Aliases' : '别名清单',
                    summary: isEn
                      ? `${allAliases.length} aliases`
                      : `${allAliases.length} 个`,
                    icon: Tag,
                  },
                  overview: {
                    title: isEn ? 'Overview & Coverage' : '实体概览与跨篇覆盖',
                    summary: isEn
                      ? `${crossPaperCount} / ${totalPaperCount} papers`
                      : `${crossPaperCount} / ${totalPaperCount} 篇文献`,
                    icon: Layers,
                  },
                  relations: {
                    title: isEn ? 'Relations & Tensions' : '关联关系与张力/假设',
                    summary: isEn
                      ? `${connectedEdges.length} rels${tensionCount > 0 ? ` (${tensionCount} tensions)` : ''}`
                      : `${connectedEdges.length} 条${tensionCount > 0 ? ` · ${tensionCount} 张力` : ''}`,
                    icon: GitBranch,
                  },
                  evidence: {
                    title: isEn ? 'Original Evidence' : '原始摘录',
                    summary: isEn
                      ? `${evidenceSlices.length} excerpts`
                      : `${evidenceSlices.length} 条`,
                    icon: FileText,
                  },
                };

                const highlightEdgeForBanner =
                  selectedEdge ?? focalTensionEdge;

                return (
                  <div
                    data-testid="focused-facet-stack"
                    onWheel={handleFacetStackWheel}
                    className="my-auto max-h-full min-h-0 flex flex-col gap-1.5 w-full overflow-hidden"
                  >
                    {FACET_ORDER.map((facetId, idx) => {
                      const facet = facetMeta[facetId];
                      const FacetIcon = facet.icon;
                      const distance = Math.abs(idx - activeIdx);
                      const isFocused = distance === 0;
                      const isRecessed = !isFocused && distance >= 2;

                      const collapsedClass = isRecessed
                        ? 'shrink-0 h-[36px] opacity-[0.88] rounded-[8px] px-3.5 border border-[var(--border)] bg-[var(--surface)] shadow-none overflow-hidden'
                        : 'shrink-0 h-[38px] rounded-[8px] px-3.5 border border-[var(--border)] bg-[var(--surface)] shadow-none overflow-hidden';

                      const focusedClass =
                        'flex-initial min-h-0 flex flex-col overflow-hidden rounded-[8px] border border-[var(--border)] bg-[var(--surface)] shadow-none px-4 py-3';

                      return (
                        <section
                          key={facetId}
                          data-testid={`facet-card-${facetId}`}
                          data-focused={isFocused ? 'true' : 'false'}
                          className={`fn-rolodex-card ${isFocused ? focusedClass : collapsedClass}`}
                        >
                          <div
                            className={
                              isFocused
                                ? 'shrink-0 flex items-center justify-between gap-2 pb-2 mb-2.5 border-b border-[var(--border-subtle)]'
                                : 'h-full flex items-center justify-between gap-2'
                            }
                          >
                            <button
                              type="button"
                              data-testid={`facet-trigger-${facetId}`}
                              aria-expanded={isFocused}
                              onClick={() => setActiveFacet(facetId)}
                              className="flex-1 min-w-0 h-full flex items-center justify-between gap-2 text-left cursor-pointer"
                            >
                              <span className="min-w-0 flex items-center gap-2">
                                <FacetIcon
                                  className={`w-3.5 h-3.5 shrink-0 ${
                                    isFocused ? 'text-[var(--accent-text)]' : 'text-[var(--ink-secondary)]'
                                  }`}
                                  aria-hidden="true"
                                />
                                <span
                                  className={`text-[12.5px] truncate ${
                                    isFocused
                                      ? 'font-semibold text-[var(--ink)]'
                                      : 'font-medium text-[var(--ink)]'
                                  }`}
                                >
                                  {facet.title}
                                </span>
                              </span>

                              <span className="flex items-center gap-1 shrink-0">
                                <span
                                  className={`text-[11px] tabular-nums truncate max-w-[120px] ${
                                    isFocused && facetId === 'overview'
                                      ? 'font-semibold text-[var(--accent-text)]'
                                      : 'text-[var(--ink-secondary)]'
                                  }`}
                                >
                                  {facet.summary}
                                </span>
                                {!isFocused && (
                                  <ChevronRight
                                    className="w-3.5 h-3.5 text-[var(--ink-secondary)]"
                                    aria-hidden="true"
                                  />
                                )}
                              </span>
                            </button>

                            {isFocused && (
                              <button
                                type="button"
                                data-testid="rolodex-close-btn"
                                onClick={handleCloseRolodex}
                                aria-label={isEn ? 'Close Rolodex' : '收起详情栈'}
                                className="h-[24px] px-2 rounded-[4px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center shrink-0 cursor-pointer transition-colors whitespace-nowrap"
                              >
                                {isEn ? 'Close ✕' : '收起 ✕'}
                              </button>
                            )}
                          </div>

                          <div
                            className={`fn-facet-body ${
                              isFocused
                                ? 'flex-initial min-h-0 grid-rows-[minmax(0,1fr)]'
                                : 'h-0 overflow-hidden'
                            }`}
                            data-open={isFocused ? 'true' : 'false'}
                            aria-hidden={!isFocused}
                          >
                            <div className="fn-facet-body-inner flex flex-col min-h-0">
                              {facetId === 'overview' && (
                                <div className="min-h-0 overflow-y-auto fn-scroll pr-0.5 space-y-3">
                                  {highlightEdgeForBanner && (() => {
                                    const edgeNature = resolveCanonicalEdgeNature(
                                      highlightEdgeForBanner,
                                    );
                                    const isEdgeTension =
                                      edgeNature === 'tension' ||
                                      edgeNature === 'hypothesis';
                                    const natureLabel =
                                      edgeNature === 'tension'
                                        ? isEn
                                          ? 'Epistemic Tension'
                                          : '认知张力'
                                        : edgeNature === 'hypothesis'
                                          ? isEn
                                            ? 'Hypothesis'
                                            : '待证假设'
                                          : isEn
                                            ? 'Observed Relation'
                                            : '观测关系';
                                    return (
                                      <div
                                        data-testid={
                                          isEdgeTension
                                            ? 'rolodex-tension-note'
                                            : 'overview-active-edge-badge'
                                        }
                                        style={{
                                          background: 'transparent',
                                          borderLeft: isEdgeTension
                                            ? '2px solid #C27803'
                                            : isDark
                                              ? '2px solid #1072C3'
                                              : '2px solid #1258DC',
                                        }}
                                        className="pl-3 py-0.5 space-y-1"
                                      >
                                        <div className="flex items-center justify-between gap-2 text-[11px]">
                                          <span
                                            className={`font-semibold ${
                                              isEdgeTension
                                                ? 'text-[var(--tension-text)]'
                                                : 'text-[var(--accent-text)]'
                                            }`}
                                          >
                                            {natureLabel}
                                          </span>
                                          <span className="text-[var(--ink-secondary)] tabular-nums">
                                            {isEn
                                              ? `${formatSourceSpanCount(highlightEdgeForBanner.sourceIds.length, true)} · ${highlightEdgeForBanner.sliceIds.length} excerpts`
                                              : `${formatSourceSpanCount(highlightEdgeForBanner.sourceIds.length, false)} · ${highlightEdgeForBanner.sliceIds.length} 条摘录`}
                                          </span>
                                        </div>
                                        <p className="text-[12px] font-medium text-[var(--ink)] leading-snug">
                                          {highlightEdgeForBanner.fromName} →{' '}
                                          {highlightEdgeForBanner.relationLabel} →{' '}
                                          {highlightEdgeForBanner.toName}
                                        </p>
                                        {(highlightEdgeForBanner.evidenceNote ||
                                          highlightEdgeForBanner.judgmentReason) && (
                                          <p className="text-[11.5px] text-[var(--ink-secondary)] leading-snug line-clamp-2">
                                            {highlightEdgeForBanner.evidenceNote ||
                                              highlightEdgeForBanner.judgmentReason}
                                          </p>
                                        )}
                                      </div>
                                    );
                                  })()}

                                  <h3 className="font-serif text-[20px] font-semibold tracking-[-0.02em] text-[var(--ink)] leading-snug">
                                    {focalNode.name}
                                  </h3>

                                  {/* De-nested 2x2 Open Hairline Cross-Grid */}
                                  <div
                                    data-testid="rolodex-open-grid"
                                    className="grid grid-cols-2 bg-transparent border-t border-b border-[var(--border-subtle)]"
                                  >
                                    <div className="bg-transparent pr-3 py-2 border-r border-b border-[var(--border-subtle)] space-y-0.5 min-w-0">
                                      <div className="text-[11px] font-medium text-[var(--ink-secondary)]">
                                        {isEn ? 'Cross-Source' : '跨篇提及'}
                                      </div>
                                      <div className="text-[12.5px] font-semibold text-[var(--ink)] tabular-nums truncate">
                                        {isEn
                                          ? `${formatSourceSpanCount(crossPaperCount, true)} · ${nodeSlices.length} excerpts`
                                          : `${formatSourceSpanCount(crossPaperCount, false)} · ${nodeSlices.length} 条摘录`}
                                      </div>
                                    </div>

                                    <div className="bg-transparent pl-3 py-2 border-b border-[var(--border-subtle)] space-y-0.5 min-w-0">
                                      <div className="text-[11px] font-medium text-[var(--ink-secondary)]">
                                        {isEn ? 'Relations' : '图谱关系'}
                                      </div>
                                      <div className="text-[12.5px] font-semibold text-[var(--ink)] tabular-nums truncate">
                                        {isEn
                                          ? `${connectedEdges.length} rels${tensionCount > 0 ? ` · ${tensionCount} tensions` : ''}`
                                          : `${connectedEdges.length} 条${tensionCount > 0 ? ` · ${tensionCount} 张力` : ''}`}
                                      </div>
                                    </div>

                                    <div className="bg-transparent pr-3 py-2 border-r border-[var(--border-subtle)] space-y-0.5 min-w-0">
                                      <div className="text-[11px] font-medium text-[var(--ink-secondary)]">
                                        {isEn ? 'Type' : '主导透镜'}
                                      </div>
                                      <div className="text-[12.5px] font-semibold text-[var(--ink)] flex items-center gap-1.5 min-w-0">
                                        <span
                                          className={`w-2 h-2 rounded-full shrink-0 ${style.dot}`}
                                          aria-hidden="true"
                                        />
                                        <span className="truncate">
                                          {focalNode.entityTypeName}
                                        </span>
                                      </div>
                                    </div>

                                    <div className="bg-transparent pl-3 py-2 space-y-0.5 min-w-0">
                                      <div className="text-[11px] font-medium text-[var(--ink-secondary)]">
                                        {isEn ? 'Modalities' : '证据模态'}
                                      </div>
                                      <div className="text-[12.5px] font-semibold text-[var(--ink)] truncate">
                                        {focalNode.modalities
                                          .map((m) => getModalityLabel(m, locale))
                                          .join(' · ')}
                                      </div>
                                    </div>
                                  </div>

                                  {/* De-nested Neighborhood Scope Bar */}
                                  <div className="pt-0.5 flex items-center justify-between gap-2">
                                    <span className="text-[12px] font-medium text-[var(--ink-secondary)] whitespace-nowrap">
                                      {isEn ? 'Neighborhood' : '邻域聚焦'}
                                    </span>
                                    <div className="flex items-center gap-1 shrink-0">
                                      <button
                                        type="button"
                                        data-testid="inspector-focus-1hop"
                                        onClick={() => {
                                          setFocusNodeId(focalNode.id);
                                          setFocusHops(1);
                                          scheduleCenterOn({
                                            nodeId: focalNode.id,
                                            force: true,
                                            resetZoom: true,
                                          });
                                        }}
                                        className={`h-[26px] px-2 rounded-[6px] border text-[11.5px] inline-flex items-center gap-1 cursor-pointer transition-colors ${
                                          focusNodeId === focalNode.id &&
                                          focusHops === 1
                                            ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                                            : 'bg-[var(--surface)] border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] font-medium'
                                        }`}
                                      >
                                        <Crosshair
                                          className="w-3 h-3"
                                          aria-hidden="true"
                                        />
                                        <span>{isEn ? '1-Hop' : '1 跳邻域'}</span>
                                      </button>
                                      <button
                                        type="button"
                                        data-testid="inspector-focus-2hop"
                                        onClick={() => {
                                          setFocusNodeId(focalNode.id);
                                          setFocusHops(2);
                                          scheduleCenterOn({
                                            nodeId: focalNode.id,
                                            force: true,
                                            resetZoom: true,
                                          });
                                        }}
                                        className={`h-[26px] px-2 rounded-[6px] border text-[11.5px] inline-flex items-center gap-1 cursor-pointer transition-colors ${
                                          focusNodeId === focalNode.id &&
                                          focusHops === 2
                                            ? 'bg-[var(--accent-tint)] border-[var(--accent-border)] text-[var(--accent-text)] font-semibold'
                                            : 'bg-[var(--surface)] border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] font-medium'
                                        }`}
                                      >
                                        <span>{isEn ? '2-Hop' : '2 跳扩展'}</span>
                                      </button>
                                      {focusNodeId && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setFocusNodeId(null);
                                            handleResetView();
                                          }}
                                          aria-label={
                                            isEn
                                              ? 'Clear neighborhood focus'
                                              : '取消邻域聚焦'
                                          }
                                          className="h-[26px] w-[26px] rounded-[6px] border border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] inline-flex items-center justify-center cursor-pointer transition-colors"
                                        >
                                          <RotateCcw
                                            className="w-3 h-3"
                                            aria-hidden="true"
                                          />
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              )}

                              {facetId === 'relations' && (
                                <div className="min-h-0 overflow-y-auto fn-scroll pr-0.5 divide-y divide-[var(--border-subtle)]">
                                  {connectedEdges.length === 0 ? (
                                    <p className="text-[12.5px] text-[var(--ink-secondary)] py-1">
                                      {isEn
                                        ? 'No connected relations in scope.'
                                        : '暂无关联三元组。'}
                                    </p>
                                  ) : (
                                    connectedEdges.map((e) => {
                                      const n = resolveCanonicalEdgeNature(e);
                                      const isT =
                                        n === 'tension' || n === 'hypothesis';
                                      const isCurrentEdge = selectedEdge?.id === e.id;
                                      return (
                                        <button
                                          key={e.id}
                                          type="button"
                                          onClick={() => onSelectGraphItem(e.id)}
                                          className={`w-full text-left px-2.5 py-2 text-[12px] leading-snug cursor-pointer transition-colors ${
                                            isT
                                              ? isCurrentEdge
                                                ? 'border-l-2 border-l-[var(--tension)] bg-[var(--subtle)] text-[var(--ink)]'
                                                : 'border-l-2 border-l-[var(--tension)] bg-transparent hover:bg-[var(--rail-bg)] text-[var(--ink)]'
                                              : isCurrentEdge
                                                ? 'border-l-2 border-l-[var(--accent)] bg-[var(--accent-tint)] text-[var(--ink)]'
                                                : 'bg-transparent hover:bg-[var(--rail-bg)] text-[var(--ink)]'
                                          }`}
                                        >
                                          <span className="font-medium">
                                            {e.fromName}
                                          </span>{' '}
                                          <span
                                            className={
                                              isT
                                                ? 'text-[var(--tension-text)] font-medium'
                                                : 'text-[var(--ink-secondary)]'
                                            }
                                          >
                                            → {e.relationLabel} →
                                          </span>{' '}
                                          <span className="font-medium">
                                            {e.toName}
                                          </span>
                                        </button>
                                      );
                                    })
                                  )}
                                </div>
                              )}

                              {facetId === 'aliases' && (
                                <div className="min-h-0 overflow-y-auto fn-scroll pr-0.5 space-y-2 text-[12.5px] text-[var(--ink-secondary)]">
                                  {allAliases.length > 0 ? (
                                    <>
                                      <p className="leading-snug break-words text-[var(--ink)]">
                                        {isEn
                                          ? `Aliases: ${shownAliases.join(', ')}`
                                          : `别名：${shownAliases.join('、')}`}
                                      </p>
                                      {hiddenAliasCount > 0 && (
                                        <button
                                          type="button"
                                          data-testid="inspector-aliases-toggle"
                                          aria-expanded={aliasesExpanded}
                                          onClick={() =>
                                            setAliasesExpanded((v) => !v)
                                          }
                                          className="inline-flex items-center px-2.5 py-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--accent-text)] cursor-pointer transition-colors"
                                        >
                                          {aliasesExpanded
                                            ? isEn
                                              ? 'Collapse aliases'
                                              : '收起别名'
                                            : isEn
                                              ? `+${hiddenAliasCount} more aliases`
                                              : `+${hiddenAliasCount} 更多别名`}
                                        </button>
                                      )}
                                    </>
                                  ) : (
                                    <p className="text-[12.5px] text-[var(--ink-secondary)]">
                                      {isEn
                                        ? 'No recorded aliases.'
                                        : '暂无登记别名。'}
                                    </p>
                                  )}
                                </div>
                              )}

                              {facetId === 'evidence' && (
                                <div className="min-h-0 overflow-y-auto fn-scroll pr-0.5 space-y-2">
                                  {evidenceSlices.length === 0 ? (
                                    <p className="text-[12.5px] text-[var(--ink-secondary)]">
                                      {isEn
                                        ? 'No linked excerpts.'
                                        : '暂无关联摘录。'}
                                    </p>
                                  ) : (
                                    evidenceSlices.map(renderCompactSliceCard)
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        </section>
                      );
                    })}
                  </div>
                );
              })() : (
                <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-4">
                  <p className="text-[13px] text-[var(--ink-secondary)]">
                    {isEn
                      ? 'Select a node or edge on the graph to inspect cross-source evidence.'
                      : '点击图谱中的实体节点或关系连线，查看跨资料证据与原文摘录。'}
                  </p>
                </div>
              )}
            </aside>
          )}
        </div>

        {/* Bottom-Left Floating Zoom / Fit Control (above 40px legend bar) */}
        <div
          data-testid="graph-zoom-controls"
          className="absolute bottom-[52px] left-4 z-20 inline-flex items-center h-[32px] rounded-[6px] bg-[var(--surface)] border border-[var(--border)] shadow-[var(--sort-pill-shadow)] overflow-hidden select-none"
        >
          <button
            type="button"
            onClick={() => handleZoomBy(-0.2)}
            aria-label={isEn ? 'Zoom out' : '缩小画布'}
            className="h-full w-[28px] inline-flex items-center justify-center text-[14px] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] cursor-pointer transition-colors"
          >
            −
          </button>
          <span className="text-[11px] font-medium text-[var(--ink)] px-1.5 min-w-[44px] text-center tabular-nums">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={() => handleZoomBy(0.2)}
            aria-label={isEn ? 'Zoom in' : '放大画布'}
            className="h-full w-[28px] inline-flex items-center justify-center text-[14px] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] cursor-pointer transition-colors"
          >
            +
          </button>
          <span className="h-4 w-px bg-[var(--border)]" aria-hidden="true" />
          <button
            type="button"
            onClick={handleResetView}
            aria-label={isEn ? 'Fit and reset graph canvas' : '适配并重置画布'}
            title={isEn ? 'Fit Canvas' : '适配画布'}
            className="h-full px-2.5 inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] cursor-pointer transition-colors whitespace-nowrap"
          >
            <Maximize2 className="w-3 h-3" aria-hidden="true" />
            <span>{isEn ? 'Fit Canvas' : '适配画布'}</span>
          </button>
        </div>

        {/* Clean 40px Bottom Legend Bar */}
        <div
          role="group"
          aria-label={isEn ? 'Graph visual highlight legend' : '图谱视觉高亮图例'}
          className="h-[40px] shrink-0 border-t border-[var(--border)] bg-[var(--bg)] px-4 flex items-center justify-between gap-2 overflow-x-auto no-scrollbar"
        >
          <div className="flex items-center gap-1 shrink-0">
            {(['document', 'audio', 'image', 'video'] as SourceModality[]).map((mod) => {
              const active =
                canvasFilter?.kind === 'modality' && canvasFilter.modality === mod;
              return (
                <button
                  key={mod}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    onChangeCanvasFilter(
                      active ? null : { kind: 'modality', modality: mod },
                    )
                  }
                  className={`h-[24px] px-2 rounded-[4px] inline-flex items-center gap-1.5 text-[11.5px] cursor-pointer transition-colors whitespace-nowrap ${
                    active
                      ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                      : 'text-[var(--ink-secondary)] hover:bg-[var(--subtle)] hover:text-[var(--ink)]'
                  }`}
                >
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: modalityHex[mod] }}
                    aria-hidden="true"
                  />
                  <span>{getModalityLabel(mod, locale)}</span>
                </button>
              );
            })}

            <span className="h-3.5 w-px bg-[var(--border)] mx-1" aria-hidden="true" />

            <button
              type="button"
              aria-label={isEn ? 'Observed' : '观测边'}
              aria-pressed={
                canvasFilter?.kind === 'edgeNature' &&
                canvasFilter.nature === 'observed'
              }
              onClick={() =>
                onChangeCanvasFilter(
                  canvasFilter?.kind === 'edgeNature' &&
                    canvasFilter.nature === 'observed'
                    ? null
                    : { kind: 'edgeNature', nature: 'observed' },
                )
              }
              className={`h-[24px] px-2 rounded-[4px] inline-flex items-center gap-1.5 text-[11.5px] cursor-pointer transition-colors whitespace-nowrap ${
                canvasFilter?.kind === 'edgeNature' &&
                canvasFilter.nature === 'observed'
                  ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                  : 'text-[var(--ink-secondary)] hover:bg-[var(--subtle)] hover:text-[var(--ink)]'
              }`}
            >
              <span className="w-4 h-0.5 bg-[var(--ink-secondary)]" aria-hidden="true" />
              <span>{isEn ? 'Observed' : '观测边'}</span>
            </button>
            <button
              type="button"
              aria-label={isEn ? 'Tension' : '张力 / 假设'}
              aria-pressed={
                canvasFilter?.kind === 'edgeNature' &&
                canvasFilter.nature === 'hypothesis'
              }
              onClick={() =>
                onChangeCanvasFilter(
                  canvasFilter?.kind === 'edgeNature' &&
                    canvasFilter.nature === 'hypothesis'
                    ? null
                    : { kind: 'edgeNature', nature: 'hypothesis' },
                )
              }
              className={`h-[24px] px-2 rounded-[4px] inline-flex items-center gap-1.5 text-[11.5px] cursor-pointer transition-colors whitespace-nowrap ${
                canvasFilter?.kind === 'edgeNature' &&
                canvasFilter.nature === 'hypothesis'
                  ? 'bg-[var(--subtle)] text-[var(--tension-text)] font-semibold'
                  : 'text-[var(--ink-secondary)] hover:bg-[var(--subtle)] hover:text-[var(--ink)]'
              }`}
            >
              <span
                className="w-4 border-t-2 border-dashed border-[var(--tension)]"
                aria-hidden="true"
              />
              <span>{isEn ? 'Tension' : '张力 / 假设'}</span>
            </button>
          </div>

          <span className="hidden sm:inline text-[11px] text-[var(--ink-faint)] tabular-nums whitespace-nowrap">
            {isEn
              ? `${visibleNodes.length} entities · ${visibleEdges.length} relations`
              : `${visibleNodes.length} 个实体 · ${visibleEdges.length} 条关系`}
          </span>
        </div>
      </>
    );
  };

  return (
    <div
      className="h-full min-h-0 flex-1 flex flex-col relative overflow-hidden bg-[var(--bg)] rounded-none border-0 shadow-none"
      data-testid="graph-studio-stage"
    >
      {buildGraphError && (
        <div
          role="alert"
          className="border-b border-[var(--danger-border)] bg-[var(--danger-tint)] px-4 py-2 text-[12.5px] text-[var(--danger-text)] shrink-0"
        >
          {buildGraphError}
        </div>
      )}

      {buildGraphNotice && !buildGraphError && (
        <div
          role="status"
          className="border-b border-[var(--success-border)] bg-[var(--success-tint)] px-4 py-2 text-[12.5px] text-[var(--success-text)] shrink-0"
        >
          {buildGraphNotice}
        </div>
      )}

      {/* Unified Full-Width Continuous Canvas + Top Bar + Floating Search & Rolodex + Bottom Legend */}
      {renderGraphWorkspace()}
    </div>
  );
}


