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
  Sparkles,
  Tag,
  X,
  ZoomIn,
  ZoomOut,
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
  formatShortSourceNameForLocale,
  formatSliceSpotForLocale,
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
import { MODALITY_SEMANTIC_COLORS } from '../lib/designTokens';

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
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [expandedEvidenceId, setExpandedEvidenceId] = useState<string | null>(null);
  const [aliasesExpanded, setAliasesExpanded] = useState(false);
  const [activeFacet, setActiveFacet] = useState<NodeFacetId>('overview');

  // Interactive Zoom & Pan state
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ active: boolean; startX: number; startY: number; origX: number; origY: number }>({
    active: false,
    startX: 0,
    startY: 0,
    origX: 0,
    origY: 0,
  });

  const player = useMediaSegmentPlayer({ projectId });

  useEffect(() => {
    setScopeMode(getDefaultGraphScopeMode(graph.nodes.length));
    setZoom(1);
    setPan({ x: 0, y: 0 });
    if (!focusRequest?.nodeId) {
      setFocusNodeId(null);
    }
  }, [projectId, graph.nodes.length > 30]);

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

  const handleCopyMarkdown = async () => {
    try {
      await navigator.clipboard?.writeText(exportMarkdown);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard error in headless test environments
    }
  };

  const handleDownloadMarkdown = () => {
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

  const handleZoomBy = (delta: number) => {
    setZoom((z) => Number(Math.max(0.45, Math.min(3.5, z + delta)).toFixed(2)));
  };

  const handleResetView = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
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
    };
  };

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    setPan({ x: dragRef.current.origX + dx, y: dragRef.current.origY + dy });
  };

  const handleSvgPointerUp = () => {
    dragRef.current.active = false;
  };

  // Cross-page provenance focus from Stage 04 Synthesis: automatically focus 1-hop neighborhood
  useEffect(() => {
    if (!focusRequest?.nodeId) return;
    setSourceFilterId(null);
    setEntityTypeFilterId(null);
    setFocusNodeId(focusRequest.nodeId);
    setFocusHops(focusRequest.hops);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [focusRequest?.seq, focusRequest?.nodeId, focusRequest?.hops]);

  useEffect(() => {
    setAliasesExpanded(false);
    setActiveFacet('overview');
  }, [selectedNode?.id]);

  // Computed viewBox incorporating zoom and pan cleanly (zero NaN!)
  const viewBoxW = Math.max(240, bounds.width / zoom);
  const viewBoxH = Math.max(180, bounds.height / zoom);
  const viewBoxX = bounds.minX + (bounds.width - viewBoxW) / 2 - pan.x / zoom;
  const viewBoxY = bounds.minY + (bounds.height - viewBoxH) / 2 - pan.y / zoom;

  const renderCompactSliceCard = (sl: DataSlice) => {
    const src = sourceMap.get(sl.sourceId);
    const mod: SourceModality = src?.modality ?? 'document';
    const isExp = expandedEvidenceId === sl.id;
    const clipRange = sl.audioRangeSec ?? sl.videoRangeSec;
    const isPlaying = player.isSlicePlaying(sl.id);
    const spotLabel = formatSliceSpotForLocale(sl, src, locale);

    return (
      <div
        key={sl.id}
        className="rounded-[6px] border border-[#D5CFC3] bg-[#FBFAF7] px-3 py-2 space-y-1.5"
      >
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            aria-expanded={isExp}
            onClick={() => setExpandedEvidenceId(isExp ? null : sl.id)}
            className="flex-1 min-w-0 text-left cursor-pointer group"
          >
            <p className="text-[12.5px] font-medium text-[#1D2530] group-hover:text-[#2C5877] leading-snug">
              {sl.headline}
            </p>
            <p className="text-[11px] font-mono text-[#525A66] mt-0.5 truncate">
              {sl.id} · {spotLabel}
            </p>
          </button>
          <div className="flex items-center gap-1 shrink-0">
            {onInspectSlice && (
              <button
                type="button"
                onClick={() => onInspectSlice(sl.id)}
                title={isEn ? 'Open original slice in Stage 01' : '在 01 线索整理查看原文锚点'}
                className="h-6 px-1.5 rounded-[4px] border border-[#C5D5E0] bg-[#EBF1F5] text-[#2C5877] text-[10.5px] font-medium inline-flex items-center gap-1 cursor-pointer hover:bg-[#DCE7EF]"
              >
                <span>{isEn ? 'Source' : '原文'}</span>
                <ExternalLink className="w-2.5 h-2.5" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setExpandedEvidenceId(isExp ? null : sl.id)}
              aria-label={isExp ? 'Collapse evidence' : 'Expand evidence'}
              className="h-6 w-6 rounded-[4px] inline-flex items-center justify-center text-[#525A66] hover:bg-[#E6E2D9] cursor-pointer"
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
            <div className="pt-1.5 border-t border-[#E3DED4] space-y-2 text-[12px]">
              {mod === 'image' && src?.imageUrl && (
                <div className="relative rounded-[4px] overflow-hidden bg-[#1D2530] max-h-[150px]">
                  <img
                    src={src.imageUrl}
                    alt={src.title}
                    className="w-full max-h-[150px] object-cover block"
                  />
                </div>
              )}
              {mod === 'video' && src && clipRange && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => player.toggleSlice(sl, src)}
                    className="lg-btn-primary h-6 w-6 rounded-[4px] inline-flex items-center justify-center cursor-pointer"
                  >
                    {isPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                  </button>
                  <span className="font-mono text-[11px] text-[#525A66]">
                    {sl.locator}
                  </span>
                </div>
              )}
              {mod === 'audio' && src && clipRange && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => player.toggleSlice(sl, src)}
                    className="lg-btn-primary h-6 w-6 rounded-[4px] inline-flex items-center justify-center cursor-pointer"
                  >
                    {isPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
                  </button>
                  <span className="font-mono text-[11px] text-[#525A66]">
                    {sl.locator}
                  </span>
                </div>
              )}
              {sl.rawQuote && (
                <p className="text-[12.5px] text-[#1D2530] leading-relaxed">
                  “{sl.rawQuote}”
                </p>
              )}
              {sl.boundary && (
                <p className="text-[11.5px] text-[#525A66] leading-relaxed">
                  {sl.boundary}
                </p>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderGraphWorkspace = () => {
    if (graph.nodes.length === 0) {
      return (
        <div className="flex-1 fn-paper-card rounded-[16px] bg-[#FBFAF7] border border-[#E5DFD3] p-10 flex flex-col items-center justify-center text-center space-y-4">
          <div className="w-10 h-10 mx-auto rounded-[10px] bg-[#EBF1F5] border border-[#C5D5E0] text-[#2C5877] inline-flex items-center justify-center">
            <Network className="w-5 h-5" aria-hidden="true" />
          </div>
          <div className="space-y-1.5 max-w-[44ch] mx-auto">
            <h2 className="text-[18px] font-semibold text-[#1C1B18]">
              {isEn ? 'Knowledge Graph Not Built Yet' : '尚未构建知识图谱'}
            </h2>
            <p className="text-[13.5px] text-[#6B665E] leading-relaxed">
              {isEn
                ? 'Extract cross-paper entities, relations, and epistemic tensions from your curated slices.'
                : '从已整理切片中抽取跨文献实体、关系三元组与张力假设，自动构建交互知识图谱。'}
            </p>
          </div>
          {onBuildKnowledgeGraph && (
            <button
              type="button"
              data-testid="build-kg-empty-btn"
              disabled={buildingGraph}
              onClick={() => void onBuildKnowledgeGraph('full')}
              className="lg-btn-primary h-[36px] px-4 rounded-[8px] text-[13.5px] font-medium inline-flex items-center gap-2 cursor-pointer disabled:opacity-50"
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
      );
    }

    const activeNodeForInspector = selectedNode;
    const activeEdgeForInspector = selectedEdge;

    return (
      <div className="flex-1 lg:min-h-0 flex flex-col lg:flex-row gap-4 items-stretch min-w-0">
        {/* Left/Center: Interactive Graph Canvas Panel */}
        <section className="flex-1 min-w-0 min-h-0 fn-paper-card rounded-[16px] bg-[#FBFAF7] border border-[#E5DFD3] overflow-hidden flex flex-col">
          {/* Interactive Controls Toolbar */}
          <div className="px-3.5 py-2.5 border-b border-[#ECE7DC] bg-[#FBFAF7] flex flex-wrap items-center justify-between gap-2 shrink-0">
            <div className="flex flex-wrap items-center gap-2">
              {/* Core Skeleton vs Full Graph Toggle */}
              <div
                role="group"
                aria-label={isEn ? 'Graph scope mode' : '图谱视图范围'}
                className="inline-flex items-center p-0.5 rounded-[6px] bg-[#E6E2D9] border border-[#D5CFC3]"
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
                  className={`h-[26px] px-2.5 rounded-[4px] text-[12px] font-medium cursor-pointer transition-colors ${
                    scopeMode === 'core'
                      ? 'bg-[#FBFAF7] text-[#1D2530] font-semibold shadow-xs'
                      : 'text-[#525A66] hover:text-[#1D2530]'
                  }`}
                >
                  {isEn
                    ? `Core Skeleton (${subgraph.coreHubCount})`
                    : `核心骨架 (${subgraph.coreHubCount})`}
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
                  className={`h-[26px] px-2.5 rounded-[4px] text-[12px] font-medium cursor-pointer transition-colors ${
                    scopeMode === 'full'
                      ? 'bg-[#FBFAF7] text-[#1D2530] font-semibold shadow-xs'
                      : 'text-[#525A66] hover:text-[#1D2530]'
                  }`}
                >
                  {isEn
                    ? `Full Graph (${graph.nodes.length})`
                    : `全量图谱 (${graph.nodes.length})`}
                </button>
              </div>

              {/* Filter by Source Paper */}
              <select
                data-testid="graph-source-filter"
                aria-label={isEn ? 'Filter graph by source' : '按论文来源筛选图谱'}
                value={sourceFilterId ?? ''}
                onChange={(e) => {
                  setSourceFilterId(e.target.value || null);
                  handleResetView();
                }}
                className="h-[28px] max-w-[168px] rounded-[4px] border border-[#D5CFC3] bg-[#FBFAF7] px-2 text-[12px] text-[#1D2530]"
              >
                <option value="">{isEn ? 'All Papers' : '全部论文'}</option>
                {sources.map((s) => (
                  <option key={s.id} value={s.id}>
                    {formatShortSourceNameForLocale(s.id, locale, s.title)}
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
                className="h-[28px] max-w-[144px] rounded-[4px] border border-[#D5CFC3] bg-[#FBFAF7] px-2 text-[12px] text-[#1D2530]"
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
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[4px] bg-[#EBF1F5] border border-[#2C5877]/45 text-[11.5px] text-[#2C5877]"
                >
                  <Crosshair className="w-3 h-3 shrink-0" aria-hidden="true" />
                  <button
                    type="button"
                    onClick={() => setFocusHops(1)}
                    className={`px-1 rounded-[3px] cursor-pointer ${
                      focusHops === 1 ? 'bg-[#2C5877] text-white font-semibold' : ''
                    }`}
                  >
                    1跳
                  </button>
                  <button
                    type="button"
                    onClick={() => setFocusHops(2)}
                    className={`px-1 rounded-[3px] cursor-pointer ${
                      focusHops === 2 ? 'bg-[#2C5877] text-white font-semibold' : ''
                    }`}
                  >
                    2跳
                  </button>
                  <button
                    type="button"
                    data-testid="graph-clear-hop-focus"
                    onClick={() => {
                      setFocusNodeId(null);
                      handleResetView();
                    }}
                    aria-label={isEn ? 'Clear neighborhood focus' : '取消邻域聚焦'}
                    className="ml-0.5 hover:text-[#1D2530] cursor-pointer"
                  >
                    <X className="w-3 h-3" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>

            {/* Zoom / Pan / Fit Controls */}
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => handleZoomBy(-0.2)}
                aria-label={isEn ? 'Zoom out' : '缩小画布'}
                className="lg-btn h-[28px] w-[28px] rounded-[4px] inline-flex items-center justify-center text-[#3D4654] cursor-pointer"
              >
                <ZoomOut className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
              <span className="font-mono text-[11px] text-[#525A66] w-[42px] text-center tabular-nums">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                onClick={() => handleZoomBy(0.2)}
                aria-label={isEn ? 'Zoom in' : '放大画布'}
                className="lg-btn h-[28px] w-[28px] rounded-[4px] inline-flex items-center justify-center text-[#3D4654] cursor-pointer"
              >
                <ZoomIn className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={handleResetView}
                aria-label={isEn ? 'Fit and reset graph canvas' : '适配并重置画布'}
                title={isEn ? 'Fit to canvas' : '一键适配画布'}
                className="lg-btn h-[28px] px-2 rounded-[4px] inline-flex items-center gap-1 text-[11.5px] text-[#3D4654] cursor-pointer"
              >
                <Maximize2 className="w-3 h-3" aria-hidden="true" />
                <span className="hidden sm:inline">{isEn ? 'Fit' : '适配'}</span>
              </button>
            </div>
          </div>

          {/* Interactive SVG Canvas */}
          <div className="relative flex-1 min-h-[420px] lg:min-h-0 studio-dot-grid overflow-hidden select-none">
            {/* Active filter chip overlay */}
            {canvasFilter && (
              <div className="absolute top-3 right-3 z-10 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[4px] bg-[#FBFAF7] border border-[#D5CFC3] text-[12px] text-[#1D2530]">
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
                  className="text-[#525A66] hover:text-[#1D2530] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            )}

            <svg
              role="group"
              aria-label={
                isEn ? 'Interactive Knowledge Graph canvas' : '交互知识图谱画布'
              }
              viewBox={`${viewBoxX.toFixed(1)} ${viewBoxY.toFixed(1)} ${viewBoxW.toFixed(1)} ${viewBoxH.toFixed(1)}`}
              onWheel={handleSvgWheel}
              onPointerDown={handleSvgPointerDown}
              onPointerMove={handleSvgPointerMove}
              onPointerUp={handleSvgPointerUp}
              onPointerLeave={handleSvgPointerUp}
              className="w-full h-full min-h-[420px] lg:min-h-0 block cursor-grab active:cursor-grabbing"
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
                  <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#7D8694" />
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
                  <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#2C5877" />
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
                  <path d="M 0 1.5 L 10 5 L 0 8.5 z" fill="#F59E0B" />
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
                    ? 0.12
                    : isSelected || touchesActive
                      ? 1
                      : visibleEdges.length > 80
                        ? isTensionOrHyp
                          ? 0.85
                          : 0.35
                        : 0.78;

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
                      onClick={() => onSelectGraphItem(edge.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectGraphItem(edge.id);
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
                            ? 'stroke-[#F59E0B]'
                            : isSelected || touchesActive
                              ? 'stroke-[#2C5877]'
                              : 'stroke-[#8A94A3]'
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
                                  ? '#B45309'
                                  : '#2C5877'
                                : isTensionOrHyp
                                  ? '#FEF6E7'
                                  : '#FBFAF7'
                            }
                            stroke={
                              isSelected
                                ? 'none'
                                : isTensionOrHyp
                                  ? '#E8CEA3'
                                  : '#D5CFC3'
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
                                  ? '#B45309'
                                  : '#3D4654'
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
                    ENTITY_COLOR_STYLES[node.color] ?? ENTITY_COLOR_STYLES.teal;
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
                      onClick={() => onSelectGraphItem(node.id)}
                      onDoubleClick={() => {
                        setFocusNodeId(node.id);
                        setFocusHops(1);
                        handleResetView();
                      }}
                      onMouseEnter={() => setHoveredNodeId(node.id)}
                      onMouseLeave={() => setHoveredNodeId(null)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectGraphItem(node.id);
                        }
                      }}
                      style={{ opacity: passesFilter ? 1 : 0.16 }}
                      className="cursor-pointer focus:outline-none"
                    >
                      {/* Transparent geometry anchor preserving bounding-box contract without brick clutter */}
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
                          stroke={isFocusedRoot ? '#B45309' : '#2C5877'}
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

                      {/* Hub cross-paper count badge inside circle when >= 2 papers */}
                      {metric.crossSourceCount >= 2 && (
                        <text
                          x={rx}
                          y={ry}
                          textAnchor="middle"
                          dominantBaseline="central"
                          fontSize={10}
                          fontWeight={600}
                          fontFamily="var(--font-mono)"
                          fill={isSelected ? '#FFFFFF' : style.text}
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
                          fill="#1D2530"
                          paintOrder="stroke"
                          stroke="#FBFAF7"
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

            {/* Bottom Legend Bar */}
            <div
              role="group"
              aria-label={isEn ? 'Graph visual highlight legend' : '图谱视觉高亮图例'}
              className="absolute bottom-3 inset-x-3 flex flex-wrap items-center justify-between gap-2 pointer-events-none"
            >
              <div className="pointer-events-auto inline-flex flex-wrap items-center gap-1 px-2 py-1 rounded-[6px] bg-[#FBFAF7] border border-[#D5CFC3]">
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
                      className={`h-[24px] px-2 rounded-[4px] inline-flex items-center gap-1.5 text-[11.5px] cursor-pointer transition-colors ${
                        active
                          ? 'bg-[#EBF1F5] text-[#2C5877] font-semibold'
                          : 'text-[#3D4654] hover:bg-[#E6E2D9]'
                      }`}
                    >
                      <span
                        className="w-2 h-2 rounded-full"
                        style={{ backgroundColor: MODALITY_HEX[mod] }}
                        aria-hidden="true"
                      />
                      <span>{getModalityLabel(mod, locale)}</span>
                    </button>
                  );
                })}
              </div>

              <div className="pointer-events-auto inline-flex items-center gap-1 px-2 py-1 rounded-[6px] bg-[#FBFAF7] border border-[#D5CFC3]">
                <button
                  type="button"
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
                  className={`h-[24px] px-2 rounded-[4px] inline-flex items-center gap-1.5 text-[11.5px] cursor-pointer ${
                    canvasFilter?.kind === 'edgeNature' &&
                    canvasFilter.nature === 'observed'
                      ? 'bg-[#EBF1F5] text-[#2C5877] font-semibold'
                      : 'text-[#3D4654] hover:bg-[#E6E2D9]'
                  }`}
                >
                  <span className="w-4 h-0.5 bg-[#525A66]" aria-hidden="true" />
                  <span>{isEn ? 'Observed' : '观测边'}</span>
                </button>
                <button
                  type="button"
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
                  className={`h-[24px] px-2 rounded-[4px] inline-flex items-center gap-1.5 text-[11.5px] cursor-pointer ${
                    canvasFilter?.kind === 'edgeNature' &&
                    canvasFilter.nature === 'hypothesis'
                      ? 'bg-[#FEF6E7] text-[#B45309] font-semibold'
                      : 'text-[#3D4654] hover:bg-[#E6E2D9]'
                  }`}
                >
                  <span
                    className="w-4 border-t-2 border-dashed border-[#F59E0B]"
                    aria-hidden="true"
                  />
                  <span>{isEn ? 'Tension / Hypothesis' : '张力 / 假设'}</span>
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* Right Node Inspector: Video 2 Focused Facet Stack (Strictly 1 Focused Card Open + 3 Compact Summary Bars) */}
        <aside
          role="complementary"
          aria-label={isEn ? 'Graph Evidence Dossier' : '图谱证据详情面板'}
          data-testid="graph-right-inspector"
          className="w-full lg:w-[348px] xl:w-[372px] shrink-0 fn-paper-card rounded-[16px] bg-[#FBFAF7] border border-[#E5DFD3] flex flex-col lg:h-full min-h-0 overflow-hidden"
        >
          <div className="px-4 py-3 border-b border-[#ECE7DC] bg-[#FBFAF7] flex items-center justify-between gap-2 shrink-0">
            <span className="lg-eyebrow text-[#1C1B18]">
              {isEn ? 'Node Inspector' : '图谱节点检视'}
            </span>
            <span className="font-mono text-[11.5px] text-[#6B665E] tabular-nums">
              {visibleNodes.length}/{graph.nodes.length} · {visibleEdges.length}/{graph.edges.length}
            </span>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto fn-scroll p-3">
            {activeEdgeForInspector ? (() => {
              const nature = resolveCanonicalEdgeNature(activeEdgeForInspector);
              const isTension = nature === 'tension' || nature === 'hypothesis';
              const edgeSlices = activeEdgeForInspector.sliceIds
                .map((id) => sliceMap.get(id))
                .filter((s): s is DataSlice => Boolean(s));

              return (
                <div className="space-y-3">
                  <div className="rounded-[15px] border border-[#E5DFD3] bg-[#FBFAF7] p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`px-2 py-0.5 rounded-[6px] text-[11.5px] font-semibold border ${
                          isTension
                            ? 'bg-[#FEF6E7] border-[#E8CEA3] text-[#B45309]'
                            : 'bg-[#EBF1F5] border-[#C5D5E0] text-[#2C5877]'
                        }`}
                      >
                        {nature === 'tension'
                          ? isEn
                            ? 'Epistemic Tension'
                            : '认知张力'
                          : nature === 'hypothesis'
                            ? isEn
                              ? 'Hypothesis'
                              : '待证假设'
                            : isEn
                              ? 'Observed Relation'
                              : '观测关系'}
                      </span>
                      <span className="font-mono text-[11.5px] text-[#6B665E] tabular-nums">
                        {isEn
                          ? `${activeEdgeForInspector.sourceIds.length} papers · ${edgeSlices.length} slices`
                          : `${activeEdgeForInspector.sourceIds.length} 篇 · ${edgeSlices.length} 切片`}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[13.5px]">
                      <button
                        type="button"
                        onClick={() => onSelectGraphItem(activeEdgeForInspector.fromNodeId)}
                        className="font-semibold text-[#1C1B18] hover:text-[#2C5877] underline decoration-[#D5CFC3] cursor-pointer"
                      >
                        {activeEdgeForInspector.fromName}
                      </button>
                      <span className="px-2 py-0.5 rounded-[6px] bg-[#F3F1EC] text-[#2C5877] text-[12px] font-medium">
                        {activeEdgeForInspector.relationLabel}
                      </span>
                      <button
                        type="button"
                        onClick={() => onSelectGraphItem(activeEdgeForInspector.toNodeId)}
                        className="font-semibold text-[#1C1B18] hover:text-[#2C5877] underline decoration-[#D5CFC3] cursor-pointer"
                      >
                        {activeEdgeForInspector.toName}
                      </button>
                    </div>

                    {(activeEdgeForInspector.evidenceNote ||
                      activeEdgeForInspector.judgmentReason) && (
                      <p className="text-[13px] text-[#3D4654] leading-relaxed">
                        {activeEdgeForInspector.evidenceNote ||
                          activeEdgeForInspector.judgmentReason}
                      </p>
                    )}
                  </div>

                  <div className="rounded-[15px] border border-[#E5DFD3] bg-[#FBFAF7] p-3.5 space-y-2">
                    <h3 className="lg-eyebrow text-[#1C1B18]">
                      {isEn ? 'Supporting Evidence' : '支撑原文切片'}
                    </h3>
                    {edgeSlices.length === 0 ? (
                      <p className="text-[12.5px] text-[#6B665E]">
                        {isEn ? 'No linked slices.' : '暂无关联切片。'}
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {edgeSlices.map(renderCompactSliceCard)}
                      </div>
                    )}
                  </div>
                </div>
              );
            })() : activeNodeForInspector ? (() => {
              const style =
                ENTITY_COLOR_STYLES[activeNodeForInspector.color] ??
                ENTITY_COLOR_STYLES.teal;
              const connectedEdges = graph.edges.filter(
                (e) =>
                  e.fromNodeId === activeNodeForInspector.id ||
                  e.toNodeId === activeNodeForInspector.id,
              );
              const tensionCount = connectedEdges.filter((e) => {
                const n = resolveCanonicalEdgeNature(e);
                return n === 'tension' || n === 'hypothesis';
              }).length;
              const nodeSlices = activeNodeForInspector.sliceIds
                .map((id) => sliceMap.get(id))
                .filter((s): s is DataSlice => Boolean(s));
              const metric = subgraph.metricsByNodeId.get(activeNodeForInspector.id);
              const crossPaperCount =
                metric?.crossSourceCount ?? activeNodeForInspector.sourceIds.length;
              const allAliases = activeNodeForInspector.aliases ?? [];
              const ALIAS_PREVIEW_LIMIT = 5;
              const hiddenAliasCount = Math.max(0, allAliases.length - ALIAS_PREVIEW_LIMIT);
              const shownAliases =
                aliasesExpanded || hiddenAliasCount === 0
                  ? allAliases
                  : allAliases.slice(0, ALIAS_PREVIEW_LIMIT);

              const facets: ReadonlyArray<{
                id: NodeFacetId;
                title: string;
                summary: string;
                icon: React.ComponentType<{ className?: string }>;
              }> = [
                {
                  id: 'overview',
                  title: isEn ? 'Overview & Coverage' : '实体概览与跨篇覆盖',
                  summary: isEn
                    ? `${crossPaperCount} papers`
                    : `${crossPaperCount} 篇文献`,
                  icon: Layers,
                },
                {
                  id: 'relations',
                  title: isEn ? 'Relations & Tensions' : '关联关系与张力/假设',
                  summary: isEn
                    ? `${connectedEdges.length} rels${tensionCount > 0 ? ` (${tensionCount} tensions)` : ''}`
                    : `关联关系 · ${connectedEdges.length} 条${tensionCount > 0 ? `（含 ${tensionCount} 张力）` : ''}`,
                  icon: GitBranch,
                },
                {
                  id: 'aliases',
                  title: isEn ? 'Aliases' : '别名清单',
                  summary: isEn
                    ? `Aliases · ${allAliases.length}`
                    : `别名 · ${allAliases.length} 个`,
                  icon: Tag,
                },
                {
                  id: 'evidence',
                  title: isEn ? 'Original Evidence' : '原始证据切片',
                  summary: isEn
                    ? `Evidence · ${nodeSlices.length}`
                    : `原文证据 · ${nodeSlices.length} 条`,
                  icon: FileText,
                },
              ];

              return (
                <div
                  data-testid="focused-facet-stack"
                  className="flex flex-col gap-2"
                >
                  {facets.map((facet) => {
                    const isFocused = activeFacet === facet.id;
                    const FacetIcon = facet.icon;

                    return (
                      <section
                        key={facet.id}
                        data-testid={`facet-card-${facet.id}`}
                        data-focused={isFocused ? 'true' : 'false'}
                        className={`rounded-[15px] border bg-[#FBFAF7] overflow-hidden transition-colors ${
                          isFocused
                            ? 'border-[#2C5877]/45 shadow-[0_4px_16px_rgba(28,27,24,0.05)]'
                            : 'border-[#E5DFD3]'
                        }`}
                      >
                        <button
                          type="button"
                          data-testid={`facet-trigger-${facet.id}`}
                          aria-expanded={isFocused}
                          onClick={() => setActiveFacet(facet.id)}
                          className={`w-full h-[44px] px-3 flex items-center justify-between gap-2 text-left cursor-pointer transition-colors ${
                            isFocused
                              ? 'bg-[#FBFAF7]'
                              : 'hover:bg-[#F3F1EC]/75'
                          }`}
                        >
                          <div className="min-w-0 flex items-center gap-2">
                            <span
                              className={`w-6 h-6 rounded-[7px] inline-flex items-center justify-center shrink-0 ${
                                isFocused
                                  ? 'bg-[#EBF1F5] text-[#2C5877]'
                                  : 'bg-[#F3F1EC] text-[#6B665E]'
                              }`}
                            >
                              <FacetIcon className="w-3.5 h-3.5" aria-hidden="true" />
                            </span>
                            <span
                              className={`text-[13px] truncate ${
                                isFocused
                                  ? 'font-semibold text-[#1C1B18]'
                                  : 'font-medium text-[#1C1B18]'
                              }`}
                            >
                              {facet.title}
                            </span>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            <span className="font-mono text-[11px] text-[#6B665E] tabular-nums truncate max-w-[146px]">
                              {facet.summary}
                            </span>
                            {isFocused ? (
                              <ChevronUp
                                className="w-3.5 h-3.5 text-[#2C5877]"
                                aria-hidden="true"
                              />
                            ) : (
                              <ChevronRight
                                className="w-3.5 h-3.5 text-[#6B665E]/65"
                                aria-hidden="true"
                              />
                            )}
                          </div>
                        </button>

                        <div
                          className="fn-facet-body"
                          data-open={isFocused ? 'true' : 'false'}
                          aria-hidden={!isFocused}
                        >
                          <div className="fn-facet-body-inner">
                            <div className="px-3.5 pb-3.5 pt-2.5 border-t border-[#ECE7DC] space-y-2.5">
                              {facet.id === 'overview' && (
                                <>
                                  <div className="flex items-center justify-between gap-2">
                                    <span
                                      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[6px] border text-[11.5px] font-medium ${style.chip}`}
                                    >
                                      <span className={`w-2 h-2 rounded-full ${style.dot}`} />
                                      <span>{activeNodeForInspector.entityTypeName}</span>
                                    </span>
                                    <span className="font-mono text-[11.5px] text-[#6B665E] tabular-nums">
                                      {isEn
                                        ? `${crossPaperCount} papers · ${nodeSlices.length} slices`
                                        : `${crossPaperCount} 篇文献 · ${nodeSlices.length} 切片`}
                                    </span>
                                  </div>

                                  <h3 className="text-[16.5px] font-semibold text-[#1C1B18] leading-snug">
                                    {activeNodeForInspector.name}
                                  </h3>

                                  <div className="flex flex-wrap gap-1">
                                    {activeNodeForInspector.modalities.map((mod) => (
                                      <span
                                        key={mod}
                                        className="px-2 py-0.5 rounded-[5px] bg-[#F3F1EC] text-[11px] font-medium text-[#3D4654] inline-flex items-center gap-1"
                                      >
                                        <span
                                          className="w-1.5 h-1.5 rounded-full"
                                          style={{ backgroundColor: MODALITY_HEX[mod] }}
                                          aria-hidden="true"
                                        />
                                        <span>{getModalityLabel(mod, locale)}</span>
                                      </span>
                                    ))}
                                  </div>

                                  <div className="flex flex-wrap items-center gap-1.5 pt-1">
                                    <button
                                      type="button"
                                      data-testid="inspector-focus-1hop"
                                      onClick={() => {
                                        setFocusNodeId(activeNodeForInspector.id);
                                        setFocusHops(1);
                                        handleResetView();
                                      }}
                                      className={`h-[27px] px-2.5 rounded-[6px] border text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                                        focusNodeId === activeNodeForInspector.id && focusHops === 1
                                          ? 'bg-[#2C5877] border-[#2C5877] text-white'
                                          : 'lg-btn text-[#2C5877]'
                                      }`}
                                    >
                                      <Crosshair className="w-3 h-3" aria-hidden="true" />
                                      <span>{isEn ? '1-Hop Focus' : '聚焦 1 跳邻域'}</span>
                                    </button>
                                    <button
                                      type="button"
                                      data-testid="inspector-focus-2hop"
                                      onClick={() => {
                                        setFocusNodeId(activeNodeForInspector.id);
                                        setFocusHops(2);
                                        handleResetView();
                                      }}
                                      className={`h-[27px] px-2.5 rounded-[6px] border text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                                        focusNodeId === activeNodeForInspector.id && focusHops === 2
                                          ? 'bg-[#2C5877] border-[#2C5877] text-white'
                                          : 'lg-btn text-[#2C5877]'
                                      }`}
                                    >
                                      <span>{isEn ? '2-Hop' : '2 跳'}</span>
                                    </button>
                                    {focusNodeId && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setFocusNodeId(null);
                                          handleResetView();
                                        }}
                                        className="h-[27px] px-2 rounded-[6px] text-[11.5px] text-[#6B665E] hover:text-[#1C1B18] cursor-pointer"
                                      >
                                        <RotateCcw className="w-3 h-3 inline mr-0.5" />
                                        {isEn ? 'Clear' : '重置'}
                                      </button>
                                    )}
                                  </div>
                                </>
                              )}

                              {facet.id === 'relations' && (
                                <div className="space-y-1.5 max-h-[260px] overflow-y-auto fn-scroll pr-0.5">
                                  {connectedEdges.length === 0 ? (
                                    <p className="text-[12.5px] text-[#6B665E]">
                                      {isEn
                                        ? 'No connected relations in scope.'
                                        : '暂无关联三元组。'}
                                    </p>
                                  ) : (
                                    connectedEdges.map((e) => {
                                      const n = resolveCanonicalEdgeNature(e);
                                      const isT = n === 'tension' || n === 'hypothesis';
                                      return (
                                        <button
                                          key={e.id}
                                          type="button"
                                          onClick={() => onSelectGraphItem(e.id)}
                                          className={`w-full text-left px-2.5 py-2 rounded-[8px] border text-[12px] leading-snug cursor-pointer transition-colors ${
                                            isT
                                              ? 'bg-[#FEF6E7] border-[#E8CEA3] text-[#B45309] hover:bg-[#FCECC8]'
                                              : 'bg-[#F3F1EC] border-[#E5DFD3] text-[#1C1B18] hover:bg-[#EBF1F5]'
                                          }`}
                                        >
                                          <span className="font-medium">{e.fromName}</span>{' '}
                                          <span className="opacity-75">→ {e.relationLabel} →</span>{' '}
                                          <span className="font-medium">{e.toName}</span>
                                        </button>
                                      );
                                    })
                                  )}
                                </div>
                              )}

                              {facet.id === 'aliases' && (
                                <div className="space-y-1.5 text-[12.5px] text-[#525A66]">
                                  {allAliases.length > 0 ? (
                                    <>
                                      <p className="leading-snug break-words text-[#1C1B18]">
                                        {isEn
                                          ? `Aliases: ${shownAliases.join(', ')}`
                                          : `别名：${shownAliases.join('、')}`}
                                      </p>
                                      {hiddenAliasCount > 0 && (
                                        <button
                                          type="button"
                                          data-testid="inspector-aliases-toggle"
                                          aria-expanded={aliasesExpanded}
                                          onClick={() => setAliasesExpanded((v) => !v)}
                                          className="inline-flex items-center px-2 py-0.5 rounded-[6px] border border-[#E5DFD3] bg-[#F3F1EC] hover:bg-[#E6E2D9] text-[11px] font-medium text-[#2C5877] cursor-pointer transition-colors"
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
                                    <p className="text-[12.5px] text-[#6B665E]">
                                      {isEn ? 'No recorded aliases.' : '暂无登记别名。'}
                                    </p>
                                  )}
                                </div>
                              )}

                              {facet.id === 'evidence' && (
                                <div className="space-y-2 max-h-[280px] overflow-y-auto fn-scroll pr-0.5">
                                  {nodeSlices.length === 0 ? (
                                    <p className="text-[12.5px] text-[#6B665E]">
                                      {isEn ? 'No linked slices.' : '暂无关联证据切片。'}
                                    </p>
                                  ) : (
                                    nodeSlices.map(renderCompactSliceCard)
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      </section>
                    );
                  })}
                </div>
              );
            })() : (
              <p className="text-[13px] text-[#6B665E] p-2">
                {isEn
                  ? 'Select a node or edge on the graph to inspect cross-paper evidence.'
                  : '点击图谱中的实体节点或关系连线，查看跨文献证据与原文切片。'}
              </p>
            )}
          </div>
        </aside>
      </div>
    );
  };

  return (
    <div className="flex-1 lg:h-full min-h-0 flex flex-col gap-3" data-testid="graph-studio-stage">
      {/* Stage 03 Header (Pure Large-Graph Interactive Exploration) */}
      <div className="flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="text-[22px] md:text-[26px] font-semibold tracking-[-0.03em] leading-none text-[#1C1B18]">
            {isEn ? 'Knowledge Graph' : '知识图谱'}
          </h1>
          <span className="text-[13px] text-[#6B665E] tabular-nums">
            {isEn
              ? `${graph.nodes.length} entities · ${graph.edges.length} relations`
              : `${graph.nodes.length} 实体 · ${graph.edges.length} 关系`}
            {tensionEdges.length > 0 && (
              <span className="ml-2 font-medium text-[#B45309]">
                · {isEn ? `${tensionEdges.length} tensions` : `${tensionEdges.length} 张力/假设`}
              </span>
            )}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onBuildKnowledgeGraph && (
            <button
              type="button"
              data-testid="build-kg-toolbar-btn"
              disabled={buildingGraph}
              onClick={() => void onBuildKnowledgeGraph('full')}
              className="lg-btn h-[32px] px-3 rounded-[8px] text-[12.5px] font-medium text-[#1C1B18] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {buildingGraph ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#2C5877]" aria-hidden="true" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5 text-[#2C5877]" aria-hidden="true" />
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
            onClick={() => void handleCopyMarkdown()}
            className="lg-btn h-[32px] px-2.5 rounded-[8px] text-[12px] font-medium text-[#1C1B18] inline-flex items-center gap-1.5 cursor-pointer"
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-[#1F6A4A]" aria-hidden="true" />
            ) : (
              <Copy className="w-3.5 h-3.5 text-[#525A66]" aria-hidden="true" />
            )}
            <span className="hidden sm:inline">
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
              onClick={onOpenGoogleDrive}
              className="lg-btn h-[32px] px-2.5 rounded-[8px] text-[12px] font-medium text-[#1C1B18] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <FolderSync className="w-3.5 h-3.5 text-[#2C5877]" aria-hidden="true" />
              <span className="hidden sm:inline">Drive</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleDownloadMarkdown}
            className="lg-btn h-[32px] px-2.5 rounded-[8px] text-[12px] font-medium text-[#1C1B18] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-[#525A66]" aria-hidden="true" />
            <span className="hidden sm:inline">{isEn ? 'Download' : '下载'}</span>
          </button>
        </div>
      </div>

      {buildGraphError && (
        <div
          role="alert"
          className="rounded-[10px] border border-[#E4BEC5] bg-[#FAECEE] px-3.5 py-2.5 text-[13px] text-[#A63446] shrink-0"
        >
          {buildGraphError}
        </div>
      )}

      {buildGraphNotice && !buildGraphError && (
        <div
          role="status"
          className="rounded-[10px] border border-[#BBDAD7] bg-[#EAF4EE] px-3.5 py-2.5 text-[13px] text-[#1F6A4A] shrink-0"
        >
          {buildGraphNotice}
        </div>
      )}

      {/* Main Pure Large-Graph Interactive Exploration Canvas + Focused Facet Stack Inspector */}
      {renderGraphWorkspace()}
    </div>
  );
}
