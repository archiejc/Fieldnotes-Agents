import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check, ChevronDown, ChevronRight, ChevronUp, Columns3, Copy, Crosshair, Download, ExternalLink, FileText,
  FolderSync, GitBranch, Layers, LayoutGrid, Loader2, Maximize2, Network, RefreshCw, RotateCcw, Search, Sparkles, Tag, Undo2, X,
} from 'lucide-react';
import type { GraphNodeLayoutEntry } from '../domain/apiTypes';
import { type DataSlice, type EdgeNature, type GeneratedArtifact, type GraphCanvasFilter, type ProjectSource, type SourceModality } from '../domain/data';
import {
  computeGraphBounds, getDefaultGraphScopeMode, resolveCanonicalEdgeNature,
  selectGraphSubgraph, selectVisibleNodeLabels, type GraphScopeMode, type NodeCoord,
} from '../domain/graphLayout';
import {
  arrangeByCategory, arrangeByRelation, buildNodeBoxes, computeTwoRingNudge,
  resolveDropCoords, resolveFullGraphCoords, resolveInitialSmallGraphCoords,
  type DragNudgeState, type GraphArrangeMode, type GraphLayoutChangePayload,
} from '../domain/graphArrange';
import { formatExcerptChipLabel, formatShortSourceNameForLocale, formatSliceSpotForLocale, formatSourceSpanCount, getModalityLabel, useLocale } from '../domain/i18n';
import type { CanonicalGraphNode, DerivedGraphEdge, DerivedKnowledgeGraph } from '../domain/workspace';
import { downloadArtifactMarkdown } from '../api/client';
import { useMediaSegmentPlayer } from '../hooks/useMediaSegmentPlayer';
import { useTheme } from '../domain/theme';
import { BTN_ACCENT_CHIP, BTN_SUBTLE_CHIP, BTN_SURFACE_SM, ClipPlayButton, resolveEntityPalette, resolveModalityHex, truncateCompactLabel, useCopyMarkdown } from './stageSharedUi';

export type Stage03ViewMode = 'graph' | 'report' | 'split';
export type NodeFacetId = 'overview' | 'relations' | 'aliases' | 'evidence';

export interface GraphFocusRequest { seq: number; nodeId: string; hops: 1 | 2; }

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
  onCommitGraphLayout?: (payload: GraphLayoutChangePayload) => void;
  layoutSaveError?: string | null;
  onRetrySaveLayout?: () => void;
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

const formatVB = (v: number) => (!Number.isFinite(v) ? '0' : Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1));
const FACET_ORDER: ReadonlyArray<NodeFacetId> = ['aliases', 'overview', 'relations', 'evidence'];

const SELECT_CLS = 'h-[28px] shrink min-w-0 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[12px] text-[var(--ink)] truncate';
const ZOOM_BTN_CLS =
  'h-full w-[28px] inline-flex items-center justify-center text-[14px] text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] cursor-pointer transition-colors';
const HDR_BAR_CLS = 'h-[48px] shrink-0 border-b border-[var(--border)] px-4 flex items-center justify-between gap-2 flex-nowrap overflow-hidden';
const ROLODEX_CLOSE_CLS =
  'h-[24px] px-2 rounded-[4px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)]'
  + ' text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center shrink-0 cursor-pointer transition-colors whitespace-nowrap';
const SOURCE_CHIP_CLS =
  'h-6 px-1.5 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)]'
  + ' text-[var(--accent-text)] text-[10.5px] font-medium inline-flex items-center gap-1 cursor-pointer hover:bg-[var(--accent-border)]/70';
const ALIAS_BTN_CLS =
  'inline-flex items-center px-2.5 py-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface)]'
  + ' hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--accent-text)] cursor-pointer transition-colors';
const FACET_CARD_OPEN =
  'flex-initial min-h-0 flex flex-col overflow-hidden rounded-[8px] border border-[var(--border)] bg-[var(--surface)] shadow-none px-4 py-3';
const SEARCH_BOX_CLS =
  'h-[36px] flex items-center gap-1.5 px-2.5 rounded-[6px] bg-[var(--surface)] border border-[var(--border)]'
  + ' focus-within:border-[var(--accent)] shadow-[var(--sort-pill-shadow)] transition-colors';
const BUILD_EMPTY_BTN_CLS = 'lg-btn-primary h-[36px] px-4 rounded-[6px] text-[13px] font-medium inline-flex items-center gap-2 cursor-pointer'
  + ' disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed';
const ROLODEX_ASIDE_CLS = 'absolute right-4 top-[56px] bottom-3 w-[332px] xl:w-[366px] max-w-[calc(100%-32px)] z-20'
  + ' bg-transparent border-0 shadow-none p-0 pointer-events-auto flex flex-col overflow-hidden';
const ZOOM_BAR_CLS = 'inline-flex items-center h-[32px] rounded-[6px] bg-[var(--surface)]'
  + ' border border-[var(--border)] shadow-[var(--sort-pill-shadow)] overflow-hidden select-none';
const ARRANGE_MENU_CLS = 'absolute bottom-full right-0 mb-2 z-30 w-[268px] rounded-[8px] border border-[var(--border)]'
  + ' bg-[var(--surface)] shadow-[var(--shadow-card)] p-1.5 text-left';
const ARRANGE_ITEM_CLS = 'w-full px-2.5 py-2 rounded-[6px] text-left flex items-start gap-2.5 cursor-pointer'
  + ' hover:bg-[var(--subtle)] transition-colors';
const TOAST_CLS = 'absolute bottom-[52px] left-1/2 -translate-x-1/2 z-20 max-w-[calc(100%-32px)]'
  + ' rounded-[8px] border border-[var(--border)] bg-[var(--surface)] shadow-[var(--shadow-card)]'
  + ' px-3 py-1.5 flex items-center gap-2.5 text-[12px] text-[var(--ink)]';
const TOAST_ACTION_CLS = 'h-[24px] px-2 rounded-[6px] border border-[var(--accent-border)] bg-[var(--accent-tint)]'
  + ' hover:bg-[var(--accent-border)]/70 text-[11.5px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1 shrink-0 cursor-pointer transition-colors whitespace-nowrap';
const SEARCH_DROPDOWN_CLS = 'absolute top-full left-0 right-0 mt-1 z-40 rounded-[6px] border border-[var(--border)] bg-[var(--surface)]'
  + ' shadow-[var(--shadow-card)] max-h-[280px] overflow-y-auto fn-scroll py-1';
const FIT_BTN_CLS = 'h-full px-2.5 inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--ink-body)]'
  + ' hover:text-[var(--ink)] hover:bg-[var(--subtle)] cursor-pointer transition-colors whitespace-nowrap';
const RESET_FOCUS_BTN_CLS = 'h-[26px] w-[26px] rounded-[6px] border border-[var(--border)] text-[var(--ink-secondary)] hover:text-[var(--ink)]'
  + ' hover:bg-[var(--subtle)] inline-flex items-center justify-center cursor-pointer transition-colors';
interface PendingCenterReq {
  id: number;
  nodeId: string;
  force: boolean;
  resetZoom?: boolean;
  pointOverride?: { x: number; y: number };
}
const LEGEND_BASE = 'h-[24px] px-2 rounded-[4px] inline-flex items-center gap-1.5 text-[11.5px] cursor-pointer transition-colors whitespace-nowrap';

export function resolveGraphNodeCoords(
  nodes: ReadonlyArray<Pick<CanonicalGraphNode, 'id' | 'layoutX' | 'layoutY' | 'userLayoutX' | 'userLayoutY'>>,
): Map<string, { x: number; y: number }> {
  return resolveInitialSmallGraphCoords(nodes);
}

type EdgeNatureInput = Pick<DerivedGraphEdge, 'status' | 'relationName' | 'trustTier'> & { edgeNature?: EdgeNature | 'confirmed' | string };

export function resolveEdgeNature(edge: EdgeNatureInput): EdgeNature {
  const raw = edge.edgeNature;
  if (raw === 'observed' || raw === 'confirmed') return 'observed';
  if (raw === 'tension' || raw === 'hypothesis') return raw;
  if (edge.relationName.includes('CONTRADICT') || edge.relationName.includes('INVALIDATE')) return 'tension';
  if (edge.status === 'suggested' || edge.trustTier === 'high_stakes') return 'hypothesis';
  return 'observed';
}

export const isTensionOrHypothesis = (edge: EdgeNatureInput) => resolveEdgeNature(edge) !== 'observed';
export const edgeNatureTag = (edge: EdgeNatureInput): 'Observed' | 'Tension' | 'Hypothesis' => {
  const n = resolveEdgeNature(edge);
  return n === 'tension' ? 'Tension' : n === 'hypothesis' ? 'Hypothesis' : 'Observed';
};

interface SearchMatchItem {
  node: CanonicalGraphNode;
  matchedAlias: string | null;
  degree: number;
  score: number;
}
const isTensionEdge = (e: DerivedGraphEdge) => {
  const n = resolveCanonicalEdgeNature(e);
  return n === 'tension' || n === 'hypothesis';
};

const getArrowMarker = (id: string, fill: string) => (
  <marker key={id} id={id} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1.5 L 10 5 L 0 8.5 z" fill={fill} /></marker>
);

export function GraphStudioStage({
  projectId, activeArtifactId, graph, sources, slices, selectedItemId, canvasFilter, exportTitle, exportMarkdown,
  focusRequest = null, initialRolodexOpen = false, onSelectGraphItem, onChangeCanvasFilter, onInspectSlice,
  onOpenGoogleDrive, onBuildKnowledgeGraph, onCommitGraphLayout, layoutSaveError = null, onRetrySaveLayout,
  buildingGraph = false, buildGraphError = null, buildGraphNotice = null,
}: GraphStudioStageProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const isDark = useTheme().resolvedTheme === 'dark';
  const entityPalette = resolveEntityPalette(isDark);
  const modalityHex = resolveModalityHex(isDark);

  const [scopeMode, setScopeMode] = useState<GraphScopeMode>(() => getDefaultGraphScopeMode(graph.nodes.length));
  const [sourceFilterId, setSourceFilterId] = useState<string | null>(null);
  const [entityTypeFilterId, setEntityTypeFilterId] = useState<string | null>(null);
  const [focusNodeId, setFocusNodeId] = useState<string | null>(() => focusRequest?.nodeId ?? null);
  const [focusHops, setFocusHops] = useState<1 | 2>(() => focusRequest?.hops ?? 1);
  const [rolodexOpen, setRolodexOpen] = useState(() => Boolean(initialRolodexOpen || focusRequest));
  const [searchQuery, setSearchQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [activeSearchIndex, setActiveSearchIndex] = useState(0);
  const [centerTick, setCenterTick] = useState(0);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [expandedEvidenceId, setExpandedEvidenceId] = useState<string | null>(null);
  const [aliasesExpanded, setAliasesExpanded] = useState(false);
  const [activeFacet, setActiveFacet] = useState<NodeFacetId>('overview');
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [arrangeMenuOpen, setArrangeMenuOpen] = useState(false);
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const [animCoords, setAnimCoords] = useState<Map<string, NodeCoord> | null>(null);
  const [standaloneLayout, setStandaloneLayout] = useState<Map<string, { x: number | null; y: number | null; pinned: boolean | null }> | null>(null);
  const [layoutToast, setLayoutToast] = useState<{ text: string; canUndo: boolean } | null>(null);
  const [undoSnapshot, setUndoSnapshot] = useState<{ entries: GraphNodeLayoutEntry[]; hadUserLayout: boolean } | null>(null);

  const panRef = useRef(pan);
  panRef.current = pan;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const svgRef = useRef<SVGSVGElement | null>(null);
  const canvasContainerRef = useRef<HTMLDivElement | null>(null);
  const searchContainerRef = useRef<HTMLDivElement | null>(null);
  const arrangeContainerRef = useRef<HTMLDivElement | null>(null);
  const panAnimRafRef = useRef<number | null>(null);
  const arrangeAnimRafRef = useRef<number | null>(null);
  const nodeDragRafRef = useRef<number | null>(null);
  const nodeElMapRef = useRef<Map<string, SVGGElement>>(new Map());
  const edgeElMapRef = useRef<Map<string, SVGGElement>>(new Map());
  const dragRef = useRef({ active: false, startX: 0, startY: 0, origX: 0, origY: 0, moved: false });
  const nodeDragRef = useRef<{
    active: boolean;
    nodeId: string;
    pointerId: number;
    captured: boolean;
    startClientX: number;
    startClientY: number;
    latestClientX: number;
    latestClientY: number;
    offsetX: number;
    offsetY: number;
    moved: boolean;
    snapshotCoords: Map<string, NodeCoord>;
    liveCoords: Map<string, NodeCoord>;
    prevMovedIds: Set<string>;
    dragState: DragNudgeState;
  } | null>(null);
  const lastDragAtRef = useRef(0);
  const lastNodeDragAtRef = useRef(0);
  const lastWheelAtRef = useRef(0);
  const autoPersistedNewKeyRef = useRef<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const centerReqIdRef = useRef(focusRequest?.nodeId ? 1 : 0);
  const completedCenterIdRef = useRef(0);
  const pendingCenterRef = useRef<PendingCenterReq | null>(focusRequest?.nodeId ? { id: 1, nodeId: focusRequest.nodeId, force: true, resetZoom: true } : null);
  const prevProjectIdRef = useRef(projectId);
  const prevLargeGraphRef = useRef(graph.nodes.length > 30);
  const lastHandledFocusSeqRef = useRef<number | null>(focusRequest?.seq ?? null);

  const player = useMediaSegmentPlayer({ projectId });
  const visibleClipId = rolodexOpen && activeFacet === 'evidence' ? expandedEvidenceId : null;
  const playbackFailed = player.hasMediaError(player.activeSourceId);
  const hasReport = exportMarkdown.trim().length > 0;
  const { copied, copy: handleCopyMarkdown } = useCopyMarkdown(exportMarkdown);

  useEffect(() => {
    if (player.activeSliceId && (player.activeSliceId !== visibleClipId || playbackFailed)) player.stop();
  }, [visibleClipId, playbackFailed, player.activeSliceId, player.stop]);

  const stopPanAnimation = () => {
    if (panAnimRafRef.current !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(panAnimRafRef.current);
      panAnimRafRef.current = null;
    }
  };
  const stopArrangeAnimation = () => {
    if (arrangeAnimRafRef.current !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(arrangeAnimRafRef.current);
      arrangeAnimRafRef.current = null;
    }
  };
  const stopNodeDragRaf = () => {
    if (nodeDragRafRef.current !== null && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(nodeDragRafRef.current);
      nodeDragRafRef.current = null;
    }
  };
  useEffect(() => () => {
    stopPanAnimation();
    stopArrangeAnimation();
    stopNodeDragRaf();
    if (toastTimerRef.current !== null && typeof window !== 'undefined') window.clearTimeout(toastTimerRef.current);
  }, []);

  useEffect(() => {
    const projectChanged = prevProjectIdRef.current !== projectId;
    const largeChanged = prevLargeGraphRef.current !== (graph.nodes.length > 30);
    if (!projectChanged && !largeChanged) return;
    prevProjectIdRef.current = projectId;
    prevLargeGraphRef.current = graph.nodes.length > 30;
    stopPanAnimation();
    stopArrangeAnimation();
    stopNodeDragRaf();
    setAnimCoords(null);
    setDraggingNodeId(null);
    nodeDragRef.current = null;
    setScopeMode(getDefaultGraphScopeMode(graph.nodes.length));
    setZoom(1);
    setPan({ x: 0, y: 0 });
    if (!focusRequest?.nodeId) setFocusNodeId(null);
    if (projectChanged) {
      setRolodexOpen(Boolean(initialRolodexOpen || focusRequest));
      setSearchQuery('');
      setSearchOpen(false);
      setArrangeMenuOpen(false);
      setLayoutToast(null);
      setUndoSnapshot(null);
      setStandaloneLayout(null);
      autoPersistedNewKeyRef.current = null;
    }
  }, [projectId, graph.nodes.length > 30]);

  useEffect(() => { if (initialRolodexOpen) setRolodexOpen(true); }, [initialRolodexOpen]);

  const sourceMap = useMemo(() => new Map(sources.map((s) => [s.id, s])), [sources]);
  const sliceMap = useMemo(() => new Map(slices.map((s) => [s.id, s])), [slices]);
  const graphEntityTypes = useMemo(() => {
    const byId = new Map<string, { id: string; name: string; count: number }>();
    for (const n of graph.nodes) {
      const ex = byId.get(n.entityTypeId);
      if (ex) ex.count += 1;
      else byId.set(n.entityTypeId, { id: n.entityTypeId, name: n.entityTypeName, count: 1 });
    }
    return Array.from(byId.values()).sort((a, b) => b.count - a.count);
  }, [graph.nodes]);

  const effectiveGraph = useMemo<DerivedKnowledgeGraph>(() => {
    if (onCommitGraphLayout || !standaloneLayout) return graph;
    return {
      ...graph,
      nodes: graph.nodes.map((n) => {
        const ov = standaloneLayout.get(n.id);
        if (!ov) return n;
        const next = { ...n };
        if (ov.x === null || ov.y === null) {
          delete next.userLayoutX;
          delete next.userLayoutY;
        } else {
          next.userLayoutX = ov.x;
          next.userLayoutY = ov.y;
        }
        if (ov.pinned === null) delete next.layoutPinned;
        else if (typeof ov.pinned === 'boolean') next.layoutPinned = ov.pinned;
        return next;
      }),
    };
  }, [graph, onCommitGraphLayout, standaloneLayout]);

  const subgraph = useMemo(
    () => selectGraphSubgraph(effectiveGraph, { scopeMode, sourceFilterId, entityTypeFilterId, canvasFilter, focusNodeId, focusHops }),
    [effectiveGraph, scopeMode, sourceFilterId, entityTypeFilterId, canvasFilter, focusNodeId, focusHops],
  );
  const { nodes: visibleNodes, edges: visibleEdges } = subgraph;
  const isLargeGraph = effectiveGraph.nodes.length > 30;
  const isFilteredView = (scopeMode === 'core' && effectiveGraph.nodes.length > 30)
    || Boolean(sourceFilterId) || Boolean(entityTypeFilterId) || Boolean(focusNodeId) || Boolean(canvasFilter);

  const fullBoxes = useMemo(
    () => buildNodeBoxes(effectiveGraph.nodes, subgraph.metricsByNodeId),
    [effectiveGraph.nodes, subgraph.metricsByNodeId],
  );
  const pinnedNodeIds = useMemo(
    () => new Set(effectiveGraph.nodes.filter((n) => n.layoutPinned === true).map((n) => n.id)),
    [effectiveGraph.nodes],
  );
  const fullResolution = useMemo(
    () => resolveFullGraphCoords(effectiveGraph.nodes, effectiveGraph.edges, subgraph.metricsByNodeId),
    [effectiveGraph.nodes, effectiveGraph.edges, subgraph.metricsByNodeId],
  );
  const coords = animCoords ?? fullResolution.coords;

  const computeBoundsFromCoords = (coordMap: ReadonlyMap<string, NodeCoord>, hasUserLayout: boolean) => {
    if (!hasUserLayout && effectiveGraph.nodes.length <= 30 && visibleNodes.length <= 30) {
      return { minX: 0, minY: 0, maxX: 940, maxY: 500, width: 940, height: 500 };
    }
    const visCoords = new Map<string, NodeCoord>();
    for (const n of visibleNodes) {
      const pt = coordMap.get(n.id);
      if (pt) visCoords.set(n.id, pt);
    }
    return computeGraphBounds(visCoords);
  };

  const viewportTriggerKey = `${projectId ?? ''}|${scopeMode}|${sourceFilterId ?? ''}|${entityTypeFilterId ?? ''}|${focusNodeId ?? ''}|${focusHops}|${effectiveGraph.nodes.length === 0 ? 0 : 1}`;
  const [lockedBounds, setLockedBounds] = useState(() => computeBoundsFromCoords(fullResolution.coords, fullResolution.hasUserLayout));
  const lastViewportTriggerRef = useRef(viewportTriggerKey);
  useEffect(() => {
    if (lastViewportTriggerRef.current === viewportTriggerKey) return;
    lastViewportTriggerRef.current = viewportTriggerKey;
    setLockedBounds(computeBoundsFromCoords(fullResolution.coords, fullResolution.hasUserLayout));
  }, [viewportTriggerKey, fullResolution.coords, fullResolution.hasUserLayout, visibleNodes]);

  const bounds = lockedBounds;

  const visibleEdgesByNodeId = useMemo(() => {
    const map = new Map<string, DerivedGraphEdge[]>();
    for (const e of visibleEdges) {
      const a = map.get(e.fromNodeId);
      if (a) a.push(e);
      else map.set(e.fromNodeId, [e]);
      const b = map.get(e.toNodeId);
      if (b) b.push(e);
      else map.set(e.toNodeId, [e]);
    }
    return map;
  }, [visibleEdges]);

  const showLayoutToast = (text: string, canUndo: boolean, autoHideMs = 7000) => {
    setLayoutToast({ text, canUndo });
    if (typeof window !== 'undefined') {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (autoHideMs > 0) {
        toastTimerRef.current = window.setTimeout(() => {
          setLayoutToast(null);
          toastTimerRef.current = null;
        }, autoHideMs);
      }
    }
  };

  // Auto-persist newly added entities (whose userLayoutX/Y are null) once when project already has user layout
  useEffect(() => {
    if (!fullResolution.hasUserLayout || fullResolution.newlyPlacedIds.length === 0) return;
    const key = `${projectId ?? 'local'}:${[...fullResolution.newlyPlacedIds].sort().join(',')}`;
    if (autoPersistedNewKeyRef.current === key) return;
    autoPersistedNewKeyRef.current = key;
    const entries: GraphNodeLayoutEntry[] = [];
    for (const nid of fullResolution.newlyPlacedIds) {
      const pt = fullResolution.coords.get(nid);
      if (!pt) continue;
      entries.push({ nodeId: nid, userLayoutX: pt.x, userLayoutY: pt.y });
    }
    if (entries.length === 0) return;
    if (onCommitGraphLayout) {
      onCommitGraphLayout({ entries, onlyIfUnset: true, immediate: true });
    } else {
      setStandaloneLayout((prev) => {
        const next = new Map(prev ?? []);
        for (const e of entries) {
          if (!next.has(e.nodeId)) next.set(e.nodeId, { x: e.userLayoutX, y: e.userLayoutY, pinned: null });
        }
        return next;
      });
    }
    showLayoutToast(
      isEn
        ? `Added ${entries.length} new ${entries.length === 1 ? 'entity' : 'entities'} beside related items; existing positions unchanged.`
        : `新加入 ${entries.length} 个实体，已放在相关内容旁边，原来的位置没有变动。`,
      false,
      6500,
    );
  }, [projectId, fullResolution.hasUserLayout, fullResolution.newlyPlacedIds.join(','), isEn]);

  const searchMatches = useMemo<SearchMatchItem[]>(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [];
    const matches: SearchMatchItem[] = [];
    for (const node of graph.nodes) {
      const label = ((node as { label?: string }).label ?? node.name ?? '').trim().toLowerCase();
      let score = label === q ? 100 : label.startsWith(q) ? 80 : label.includes(q) ? 60 : -1;
      let matchedAlias: string | null = null;
      if (score < 0) {
        for (const raw of node.aliases ?? []) {
          const a = typeof raw === 'string' ? raw.trim() : '';
          const al = a.toLowerCase();
          if (!a) continue;
          if (al === q) {
            score = 70;
            matchedAlias = a;
            break;
          }
          if (al.startsWith(q) && score < 50) {
            score = 50;
            matchedAlias = a;
          } else if (al.includes(q) && score < 30) {
            score = 30;
            matchedAlias = a;
          }
        }
      }
      if (score >= 0) matches.push({ node, matchedAlias, degree: subgraph.metricsByNodeId.get(node.id)?.degree ?? 0, score });
    }
    return matches
      .sort((a, b) => b.score - a.score || b.degree - a.degree || a.node.name.localeCompare(b.node.name))
      .slice(0, 16);
  }, [searchQuery, graph.nodes, subgraph.metricsByNodeId]);

  useEffect(() => { setActiveSearchIndex(0); }, [searchQuery]);
  useEffect(() => {
    if (!searchOpen || typeof document === 'undefined') return;
    const onDown = (e: PointerEvent) => {
      if (searchContainerRef.current && e.target instanceof Node && !searchContainerRef.current.contains(e.target)) {
        setSearchOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [searchOpen]);

  const tensionEdges = useMemo(() => graph.edges.filter(isTensionEdge), [graph.edges]);
  const effectiveSelectedId = useMemo(() => {
    if (selectedItemId && (graph.nodes.some((n) => n.id === selectedItemId) || graph.edges.some((e) => e.id === selectedItemId))) {
      return selectedItemId;
    }
    return tensionEdges[0]?.id ?? visibleEdges[0]?.id ?? visibleNodes[0]?.id ?? graph.edges[0]?.id ?? graph.nodes[0]?.id ?? null;
  }, [selectedItemId, graph.nodes, graph.edges, tensionEdges, visibleEdges, visibleNodes]);

  const selectedNode = useMemo(() => graph.nodes.find((n) => n.id === effectiveSelectedId) ?? null, [graph.nodes, effectiveSelectedId]);
  const selectedEdge = useMemo(() => graph.edges.find((e) => e.id === effectiveSelectedId) ?? null, [graph.edges, effectiveSelectedId]);
  const focalNode = useMemo(() => {
    if (selectedNode) return selectedNode;
    if (selectedEdge) {
      return graph.nodes.find((n) => n.id === selectedEdge.fromNodeId)
        ?? graph.nodes.find((n) => n.id === selectedEdge.toNodeId)
        ?? null;
    }
    return visibleNodes[0] ?? graph.nodes[0] ?? null;
  }, [selectedNode, selectedEdge, graph.nodes, visibleNodes]);

  const activeNeighborIds = useMemo(() => {
    const ids = new Set<string>();
    const targetId = selectedNode?.id ?? hoveredNodeId;
    if (targetId) {
      ids.add(targetId);
      for (const e of visibleEdges) {
        if (e.fromNodeId === targetId) ids.add(e.toNodeId);
        if (e.toNodeId === targetId) ids.add(e.fromNodeId);
      }
    } else if (selectedEdge) {
      ids.add(selectedEdge.fromNodeId);
      ids.add(selectedEdge.toNodeId);
    }
    return ids;
  }, [selectedNode, selectedEdge, hoveredNodeId, visibleEdges]);

  const visibleLabelIds = useMemo(
    () => selectVisibleNodeLabels(visibleNodes, coords, subgraph.metricsByNodeId, {
      zoom, selectedNodeId: selectedNode?.id ?? null, hoveredNodeId, neighborIds: activeNeighborIds,
    }),
    [visibleNodes, coords, subgraph.metricsByNodeId, zoom, selectedNode?.id, hoveredNodeId, activeNeighborIds],
  );

  const isEdgeHighlighted = (edge: DerivedGraphEdge) => {
    if (!canvasFilter) return true;
    if (canvasFilter.kind === 'edgeNature') {
      const n = resolveCanonicalEdgeNature(edge);
      return canvasFilter.nature === 'hypothesis' ? n === 'hypothesis' || n === 'tension' : n === 'observed';
    }
    return canvasFilter.kind === 'modality'
      ? edge.sourceIds.some((sid) => sourceMap.get(sid)?.modality === canvasFilter.modality)
      : true;
  };
  const isNodeHighlighted = (node: CanonicalGraphNode) => {
    if (!canvasFilter) return true;
    if (canvasFilter.kind === 'modality') return node.modalities.includes(canvasFilter.modality);
    if (canvasFilter.kind === 'entityType') return node.entityTypeId === canvasFilter.entityTypeId;
    return canvasFilter.kind === 'edgeNature'
      ? visibleEdges.some((e) => (e.fromNodeId === node.id || e.toNodeId === node.id) && isEdgeHighlighted(e))
      : true;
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
      void downloadArtifactMarkdown(projectId, activeArtifactId, exportMarkdown, filename);
      return;
    }
    if (typeof document !== 'undefined' && typeof Blob !== 'undefined') {
      const url = URL.createObjectURL(new Blob([exportMarkdown], { type: 'text/markdown;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body?.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }
  };

  const viewMetrics = (targetBounds: typeof bounds, targetZoom: number) => {
    const viewW = Math.max(240, targetBounds.width / targetZoom);
    const viewH = Math.max(180, targetBounds.height / targetZoom);
    const cx = targetBounds.minX + targetBounds.width / 2;
    const cy = targetBounds.minY + targetBounds.height / 2;
    const rect = canvasContainerRef.current?.getBoundingClientRect();
    const rolodexW = typeof window !== 'undefined' && window.innerWidth >= 1280 ? 366 : 332;
    return { viewW, viewH, cx, cy, rect, rolodexW };
  };

  const computeCenteredPan = (pt: { x: number; y: number }, targetBounds: typeof bounds, targetZoom: number) => {
    const { viewW, viewH, cx, cy, rect, rolodexW } = viewMetrics(targetBounds, targetZoom);
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return { x: Number((targetZoom * (cx - pt.x - viewW * 0.18)).toFixed(1)), y: Number((targetZoom * (cy - pt.y)).toFixed(1)) };
    }
    const scale = Math.min(rect.width / viewW, rect.height / viewH);
    const unoccludedW = Math.max(120, rect.width - Math.min(rect.width * 0.62, rolodexW + 24));
    const vcx = pt.x - (unoccludedW / 2 - rect.width / 2) / scale;
    return { x: Number((targetZoom * (cx - vcx)).toFixed(1)), y: Number((targetZoom * (cy - pt.y)).toFixed(1)) };
  };

  const isPointOccluded = (pt: { x: number; y: number }, targetBounds: typeof bounds, targetZoom: number, curPan: { x: number; y: number }) => {
    const { viewW, viewH, cx, cy, rect, rolodexW } = viewMetrics(targetBounds, targetZoom);
    if (!rect || rect.width <= 0 || rect.height <= 0) return false;
    const scale = Math.min(rect.width / viewW, rect.height / viewH);
    const pxX = rect.width / 2 + (pt.x - (cx - curPan.x / targetZoom)) * scale;
    const pxY = rect.height / 2 + (pt.y - (cy - curPan.y / targetZoom)) * scale;
    return pxX > rect.width - rolodexW - 40 || pxX < 36 || pxY < 56 || pxY > rect.height - 40;
  };

  const animatePanTo = (targetPan: { x: number; y: number }, targetZoom?: number, onDone?: () => void) => {
    stopPanAnimation();
    const reduced = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const sPan = { ...panRef.current };
    const sZoom = zoomRef.current;
    const eZoom = targetZoom ?? sZoom;
    const near = Math.abs(targetPan.x - sPan.x) < 1 && Math.abs(targetPan.y - sPan.y) < 1 && Math.abs(eZoom - sZoom) < 0.005;
    if (reduced || typeof requestAnimationFrame === 'undefined' || typeof performance === 'undefined' || near) {
      if (targetZoom !== undefined) setZoom(eZoom);
      setPan(targetPan);
      onDone?.();
      return;
    }
    const startTime = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - startTime) / 220);
      const ease = 1 - Math.pow(1 - t, 3);
      setPan({
        x: Number((sPan.x + (targetPan.x - sPan.x) * ease).toFixed(1)), y: Number((sPan.y + (targetPan.y - sPan.y) * ease).toFixed(1)),
      });
      if (targetZoom !== undefined) setZoom(Number((sZoom + (eZoom - sZoom) * ease).toFixed(3)));
      if (t < 1) {
        panAnimRafRef.current = requestAnimationFrame(step);
      } else {
        panAnimRafRef.current = null;
        onDone?.();
      }
    };
    panAnimRafRef.current = requestAnimationFrame(step);
  };

  const scheduleCenterOn = (opts: Omit<PendingCenterReq, 'id'>) => {
    pendingCenterRef.current = { id: ++centerReqIdRef.current, ...opts };
    setCenterTick((t) => t + 1);
  };
  const clearFocusAndReset = () => {
    setFocusNodeId(null);
    handleResetView();
  };
  const clearSearchBox = () => {
    setSearchQuery('');
    setSearchOpen(false);
  };
  const handleZoomBy = (delta: number) => {
    stopPanAnimation();
    setZoom((z) => Number(Math.max(0.45, Math.min(3.5, z + delta)).toFixed(2)));
  };
  useEffect(() => {
    if (!arrangeMenuOpen || typeof document === 'undefined') return;
    const onDown = (e: PointerEvent) => {
      if (arrangeContainerRef.current && e.target instanceof Node && !arrangeContainerRef.current.contains(e.target)) {
        setArrangeMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setArrangeMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [arrangeMenuOpen]);

  const handleResetView = () => {
    stopPanAnimation();
    setLockedBounds(computeBoundsFromCoords(coords, fullResolution.hasUserLayout));
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };
  const handleCloseRolodex = () => {
    setRolodexOpen(false);
    setSearchOpen(false);
    setSearchQuery('');
  };
  const focusNodeNeighborhood = (nodeId: string, hops: 1 | 2) => {
    setFocusNodeId(nodeId);
    setFocusHops(hops);
    scheduleCenterOn({ nodeId, force: true, resetZoom: true });
  };

  const handleSelectSearchEntity = (node: CanonicalGraphNode) => {
    onSelectGraphItem(node.id);
    setSourceFilterId(null);
    setEntityTypeFilterId(null);
    setRolodexOpen(true);
    setActiveFacet('overview');
    setSearchOpen(false);
    setSearchQuery(node.name);
    focusNodeNeighborhood(node.id, 1);
  };
  const commitLayoutEntries = (payload: GraphLayoutChangePayload) => {
    if (onCommitGraphLayout) {
      onCommitGraphLayout(payload);
      return;
    }
    if (payload.resetAll) {
      setStandaloneLayout(null);
      return;
    }
    setStandaloneLayout((prev) => {
      const next = new Map(prev ?? []);
      for (const e of payload.entries) {
        const existing = next.get(e.nodeId);
        next.set(e.nodeId, {
          x: e.userLayoutX,
          y: e.userLayoutY,
          pinned: e.layoutPinned !== undefined ? e.layoutPinned : (existing?.pinned ?? null),
        });
      }
      return next;
    });
  };

  const animateCoordsTo = (
    fromCoords: ReadonlyMap<string, NodeCoord>,
    toCoords: ReadonlyMap<string, NodeCoord>,
    onDone?: () => void,
  ) => {
    stopArrangeAnimation();
    const reduced = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced || typeof requestAnimationFrame === 'undefined' || typeof performance === 'undefined') {
      setAnimCoords(null);
      onDone?.();
      return;
    }
    const startTime = performance.now();
    const durationMs = 280;
    const step = (now: number) => {
      const t = Math.min(1, (now - startTime) / durationMs);
      const ease = 1 - Math.pow(1 - t, 3);
      const frame = new Map<string, NodeCoord>();
      for (const [id, target] of toCoords.entries()) {
        const start = fromCoords.get(id) ?? target;
        frame.set(id, {
          x: start.x + (target.x - start.x) * ease,
          y: start.y + (target.y - start.y) * ease,
        });
      }
      setAnimCoords(frame);
      if (t < 1) {
        arrangeAnimRafRef.current = requestAnimationFrame(step);
      } else {
        arrangeAnimRafRef.current = null;
        setAnimCoords(null);
        onDone?.();
      }
    };
    arrangeAnimRafRef.current = requestAnimationFrame(step);
  };

  const captureCurrentUndoSnapshot = (): { entries: GraphNodeLayoutEntry[]; hadUserLayout: boolean } => ({
    hadUserLayout: fullResolution.hasUserLayout,
    entries: effectiveGraph.nodes.map((n) => {
      const pt = coords.get(n.id);
      return {
        nodeId: n.id,
        userLayoutX: fullResolution.hasUserLayout ? (pt?.x ?? n.userLayoutX ?? null) : null,
        userLayoutY: fullResolution.hasUserLayout ? (pt?.y ?? n.userLayoutY ?? null) : null,
        layoutPinned: typeof n.layoutPinned === 'boolean' ? n.layoutPinned : null,
      };
    }),
  });

  const handleArrangeGraph = (mode: GraphArrangeMode) => {
    setArrangeMenuOpen(false);
    if (effectiveGraph.nodes.length < 2) return;
    const pinnedCoords = new Map<string, NodeCoord>();
    for (const n of effectiveGraph.nodes) {
      if (n.layoutPinned === true) {
        const pt = coords.get(n.id);
        if (pt) pinnedCoords.set(n.id, { x: pt.x, y: pt.y });
      }
    }
    if (pinnedCoords.size === effectiveGraph.nodes.length) {
      showLayoutToast(
        isEn ? 'All entities are pinned; nothing to move.' : '所有实体都已固定，没有可移动的',
        false,
        4500,
      );
      return;
    }

    const prevSnapshot = captureCurrentUndoSnapshot();
    const prevCoords = new Map<string, NodeCoord>();
    for (const [id, pt] of coords.entries()) prevCoords.set(id, { x: pt.x, y: pt.y });

    const arranged = mode === 'relation'
      ? arrangeByRelation({
          nodes: effectiveGraph.nodes,
          edges: effectiveGraph.edges,
          pinnedCoords,
          currentCoords: prevCoords,
          metrics: subgraph.metricsByNodeId,
        })
      : arrangeByCategory({
          nodes: effectiveGraph.nodes,
          edges: effectiveGraph.edges,
          pinnedCoords,
          currentCoords: prevCoords,
          metrics: subgraph.metricsByNodeId,
        });

    if (arranged.movedCount === 0 && fullResolution.hasUserLayout) {
      const keepUndo = Boolean(undoSnapshot);
      showLayoutToast(
        isEn ? 'Already arranged; no positions changed.' : '已是当前整理排布，位置未变动。',
        keepUndo,
        keepUndo ? 8000 : 3500,
      );
      return;
    }

    const entries: GraphNodeLayoutEntry[] = effectiveGraph.nodes.map((n) => {
      const pt = arranged.coords.get(n.id) ?? prevCoords.get(n.id) ?? { x: 0, y: 0 };
      return {
        nodeId: n.id,
        userLayoutX: pt.x,
        userLayoutY: pt.y,
        layoutPinned: n.layoutPinned === true ? true : null,
      };
    });

    setUndoSnapshot(prevSnapshot);
    commitLayoutEntries({ entries });
    stopPanAnimation();
    setLockedBounds(computeBoundsFromCoords(arranged.coords, true));
    setZoom(1);
    setPan({ x: 0, y: 0 });
    if (arranged.movedCount > 0) animateCoordsTo(prevCoords, arranged.coords);

    const toastText = arranged.pinnedCount > 0
      ? (isEn
          ? `Arranged ${arranged.movedCount} entities; ${arranged.pinnedCount} pinned stayed in place.`
          : `已整理 ${arranged.movedCount} 个实体，${arranged.pinnedCount} 个固定的没有移动。`)
      : (isEn
          ? `Arranged ${arranged.movedCount} entities.`
          : `已整理 ${arranged.movedCount} 个实体。`);
    showLayoutToast(toastText, true, 8000);
  };

  const handleResetInitialLayout = () => {
    setArrangeMenuOpen(false);
    const prevSnapshot = captureCurrentUndoSnapshot();
    const prevCoords = new Map<string, NodeCoord>();
    for (const [id, pt] of coords.entries()) prevCoords.set(id, { x: pt.x, y: pt.y });

    const clearedNodes = effectiveGraph.nodes.map((n) => {
      const copy = { ...n };
      delete copy.userLayoutX;
      delete copy.userLayoutY;
      delete copy.layoutPinned;
      return copy;
    });
    const defaultRes = resolveFullGraphCoords(clearedNodes, effectiveGraph.edges, subgraph.metricsByNodeId);

    setUndoSnapshot(prevSnapshot);
    commitLayoutEntries({ resetAll: true, entries: [] });
    stopPanAnimation();
    setLockedBounds(computeBoundsFromCoords(defaultRes.coords, false));
    setZoom(1);
    setPan({ x: 0, y: 0 });
    animateCoordsTo(prevCoords, defaultRes.coords);
    showLayoutToast(isEn ? 'Restored initial layout.' : '已恢复最初排布。', true, 8000);
  };

  const handleUndoLayout = () => {
    if (!undoSnapshot) return;
    const prevCoords = new Map<string, NodeCoord>();
    for (const [id, pt] of coords.entries()) prevCoords.set(id, { x: pt.x, y: pt.y });
    const snap = undoSnapshot;
    setUndoSnapshot(null);
    setLayoutToast(null);

    if (!snap.hadUserLayout) {
      const clearedNodes = effectiveGraph.nodes.map((n) => {
        const copy = { ...n };
        delete copy.userLayoutX;
        delete copy.userLayoutY;
        delete copy.layoutPinned;
        return copy;
      });
      const defaultRes = resolveFullGraphCoords(clearedNodes, effectiveGraph.edges, subgraph.metricsByNodeId);
      commitLayoutEntries({ resetAll: true, entries: [] });
      stopPanAnimation();
      setLockedBounds(computeBoundsFromCoords(defaultRes.coords, false));
      setZoom(1);
      setPan({ x: 0, y: 0 });
      animateCoordsTo(prevCoords, defaultRes.coords);
      return;
    }

    const restoredMap = new Map<string, NodeCoord>();
    for (const e of snap.entries) {
      if (typeof e.userLayoutX === 'number' && typeof e.userLayoutY === 'number') {
        restoredMap.set(e.nodeId, { x: e.userLayoutX, y: e.userLayoutY });
      }
    }
    commitLayoutEntries({ entries: snap.entries });
    stopPanAnimation();
    setLockedBounds(computeBoundsFromCoords(restoredMap, true));
    setZoom(1);
    setPan({ x: 0, y: 0 });
    animateCoordsTo(prevCoords, restoredMap);
  };

  const handleToggleNodePin = (e: React.MouseEvent | React.KeyboardEvent, nodeId: string) => {
    e.stopPropagation();
    const currentlyPinned = pinnedNodeIds.has(nodeId);
    const nextPinned = !currentlyPinned;
    const entries: GraphNodeLayoutEntry[] = [];
    if (!fullResolution.hasUserLayout) {
      // First manual layout edit: lock in baseline positions of all nodes in the project
      for (const n of effectiveGraph.nodes) {
        const pt = coords.get(n.id);
        if (!pt) continue;
        entries.push({
          nodeId: n.id,
          userLayoutX: pt.x,
          userLayoutY: pt.y,
          layoutPinned: n.id === nodeId ? nextPinned : (n.layoutPinned === true ? true : null),
        });
      }
    } else {
      const pt = coords.get(nodeId);
      if (!pt) return;
      entries.push({
        nodeId,
        userLayoutX: pt.x,
        userLayoutY: pt.y,
        layoutPinned: nextPinned,
      });
    }
    commitLayoutEntries({ entries });
  };

  const screenToSvg = (clientX: number, clientY: number): NodeCoord | null => {
    const svg = svgRef.current;
    if (!svg) return null;
    const ctm = typeof svg.getScreenCTM === 'function' ? svg.getScreenCTM() : null;
    if (!ctm) return null;
    const pt = svg.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    const transformed = pt.matrixTransform(ctm.inverse());
    if (!Number.isFinite(transformed.x) || !Number.isFinite(transformed.y)) return null;
    return { x: transformed.x, y: transformed.y };
  };

  const applyNodeCoordToDom = (nodeId: string, pt: NodeCoord) => {
    const g = nodeElMapRef.current.get(nodeId);
    if (!g) return;
    const metric = subgraph.metricsByNodeId.get(nodeId);
    const radius = metric?.radius ?? 12;
    const box = fullBoxes.get(nodeId);
    const rx = Math.round(pt.x * 10) / 10;
    const ry = Math.round(pt.y * 10) / 10;
    const rIntX = Math.round(rx);
    const rIntY = Math.round(ry);
    g.setAttribute('data-layout-x', String(rIntX));
    g.setAttribute('data-layout-y', String(rIntY));
    const hitbox = g.querySelector('[data-part="hitbox"]');
    if (hitbox && box) {
      hitbox.setAttribute('x', String(Math.round(rx - box.halfW)));
      hitbox.setAttribute('y', String(Math.round(ry - box.topH)));
    }
    const knockout = g.querySelector('[data-part="knockout"]');
    if (knockout) {
      const kr = Number(knockout.getAttribute('data-kr')) || (radius + 3.5);
      knockout.setAttribute('x', String(rx - kr));
      knockout.setAttribute('y', String(ry - kr));
    }
    const halo = g.querySelector('[data-part="halo"]');
    if (halo) {
      halo.setAttribute('cx', String(rx));
      halo.setAttribute('cy', String(ry));
    }
    const dot = g.querySelector('[data-part="dot"]');
    if (dot) {
      dot.setAttribute('cx', String(rx));
      dot.setAttribute('cy', String(ry));
    }
    const badge = g.querySelector('[data-part="badge"]');
    if (badge) {
      badge.setAttribute('x', String(rx));
      badge.setAttribute('y', String(ry));
    }
    const label = g.querySelector('[data-part="label"]');
    if (label) {
      label.setAttribute('x', String(rx));
      label.setAttribute('y', String(ry + radius + 14));
    }
    const pin = g.querySelector('[data-part="pin"]');
    if (pin) {
      pin.setAttribute('transform', `translate(${(rx + radius + 4).toFixed(1)}, ${(ry - radius - 4).toFixed(1)})`);
    }
  };

  const applyEdgeCoordToDom = (edge: DerivedGraphEdge, coordMap: ReadonlyMap<string, NodeCoord>) => {
    const eg = edgeElMapRef.current.get(edge.id);
    if (!eg) return;
    const p1 = coordMap.get(edge.fromNodeId);
    const p2 = coordMap.get(edge.toNodeId);
    if (!p1 || !p2) return;
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const dist = Math.max(1, Math.hypot(dx, dy));
    const r1 = (subgraph.metricsByNodeId.get(edge.fromNodeId)?.radius ?? 12) + 3;
    const r2 = (subgraph.metricsByNodeId.get(edge.toNodeId)?.radius ?? 12) + 7;
    const x1 = (p1.x + (dx / dist) * Math.min(r1, dist * 0.4)).toFixed(1);
    const y1 = (p1.y + (dy / dist) * Math.min(r1, dist * 0.4)).toFixed(1);
    const x2 = (p2.x - (dx / dist) * Math.min(r2, dist * 0.45)).toFixed(1);
    const y2 = (p2.y - (dy / dist) * Math.min(r2, dist * 0.45)).toFixed(1);
    const lines = eg.querySelectorAll('line');
    lines.forEach((line) => {
      line.setAttribute('x1', x1);
      line.setAttribute('y1', y1);
      line.setAttribute('x2', x2);
      line.setAttribute('y2', y2);
    });
    const bridge = eg.querySelector('[data-part="edge-bridge"]');
    if (bridge) {
      bridge.setAttribute('d', `M ${x1} ${y1} L ${x2} ${y2}`);
    }
    const edgeLabel = eg.querySelector('[data-part="edge-label"]');
    if (edgeLabel) {
      edgeLabel.setAttribute('transform', `translate(${((Number(x1) + Number(x2)) / 2).toFixed(1)}, ${((Number(y1) + Number(y2)) / 2).toFixed(1)})`);
    }
  };

  const applyDirtyNodesAndEdgesToDom = (dirtyIds: ReadonlySet<string>, coordMap: ReadonlyMap<string, NodeCoord>) => {
    const touchedEdges = new Set<DerivedGraphEdge>();
    for (const id of dirtyIds) {
      const pt = coordMap.get(id);
      if (pt) applyNodeCoordToDom(id, pt);
      const inc = visibleEdgesByNodeId.get(id);
      if (inc) for (const e of inc) touchedEdges.add(e);
    }
    for (const edge of touchedEdges) applyEdgeCoordToDom(edge, coordMap);
  };

  const handleNodeClick = (e: React.MouseEvent | React.KeyboardEvent, nodeId: string) => {
    e.stopPropagation();
    if (Date.now() - lastNodeDragAtRef.current < 260) return;
    const wasClosed = !rolodexOpen;
    onSelectGraphItem(nodeId);
    setRolodexOpen(true);
    setActiveFacet('overview');
    setSearchOpen(false);
    scheduleCenterOn({ nodeId, force: wasClosed });
  };
  const handleEdgeClick = (e: React.MouseEvent | React.KeyboardEvent, edge: DerivedGraphEdge) => {
    e.stopPropagation();
    const wasClosed = !rolodexOpen;
    onSelectGraphItem(edge.id);
    setRolodexOpen(true);
    setActiveFacet('overview');
    setSearchOpen(false);
    const p1 = coords.get(edge.fromNodeId);
    const p2 = coords.get(edge.toNodeId);
    scheduleCenterOn({
      nodeId: edge.fromNodeId, force: wasClosed,
      pointOverride: p1 && p2 ? { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 } : p1 ?? p2,
    });
  };

  const handleSvgPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    const targetEl = e.target as Element | null;
    if (targetEl?.closest('[data-node-pin]')) return;
    const nodeEl = targetEl?.closest('[data-node-id]') as Element | null;
    if (nodeEl) {
      const nodeId = nodeEl.getAttribute('data-node-id');
      if (!nodeId) return;
      const startPt = coords.get(nodeId);
      const svgPt = screenToSvg(e.clientX, e.clientY);
      if (!startPt || !svgPt) return;
      stopPanAnimation();
      stopArrangeAnimation();
      setAnimCoords(null);
      const snapshot = new Map<string, NodeCoord>();
      for (const n of effectiveGraph.nodes) {
        const pt = coords.get(n.id);
        if (pt) snapshot.set(n.id, { x: pt.x, y: pt.y });
      }
      nodeDragRef.current = {
        active: true,
        nodeId,
        pointerId: e.pointerId,
        captured: false,
        startClientX: e.clientX,
        startClientY: e.clientY,
        latestClientX: e.clientX,
        latestClientY: e.clientY,
        offsetX: startPt.x - svgPt.x,
        offsetY: startPt.y - svgPt.y,
        moved: false,
        snapshotCoords: snapshot,
        liveCoords: new Map(snapshot),
        prevMovedIds: new Set(),
        dragState: { lastSignX: new Map(), lastSignY: new Map(), lastAxis: new Map(), entryAxis: new Map(), prevPos: new Map(), exitDir: new Map() },
      };
      return;
    }
    if (targetEl?.closest('[data-edge-id]')) return;
    dragRef.current = { active: true, startX: e.clientX, startY: e.clientY, origX: pan.x, origY: pan.y, moved: false };
  };

  const flushDragFrame = () => {
    nodeDragRafRef.current = null;
    const st = nodeDragRef.current;
    if (!st || !st.active || !st.moved) return;
    const svgPt = screenToSvg(st.latestClientX, st.latestClientY);
    if (!svgPt) return;
    const res = computeTwoRingNudge({
      draggedId: st.nodeId,
      targetX: svgPt.x + st.offsetX,
      targetY: svgPt.y + st.offsetY,
      snapshotCoords: st.snapshotCoords,
      boxes: fullBoxes,
      pinnedIds: pinnedNodeIds,
      dragState: st.dragState,
    });
    const dirtyIds = new Set<string>(st.prevMovedIds);
    for (const id of res.movedIds) dirtyIds.add(id);
    dirtyIds.add(st.nodeId);
    st.liveCoords = res.coords;
    st.prevMovedIds = res.movedIds;
    applyDirtyNodesAndEdgesToDom(dirtyIds, res.coords);
    if (res.hasSettlingNodes && st.active && st.moved && typeof requestAnimationFrame !== 'undefined') {
      nodeDragRafRef.current = requestAnimationFrame(flushDragFrame);
    }
  };

  const handleSvgPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const nd = nodeDragRef.current;
    if (nd && nd.active && nd.pointerId === e.pointerId) {
      nd.latestClientX = e.clientX;
      nd.latestClientY = e.clientY;
      if (!nd.moved) {
        if (Math.hypot(e.clientX - nd.startClientX, e.clientY - nd.startClientY) <= 4) return;
        nd.moved = true;
        setDraggingNodeId(nd.nodeId);
        if (!nd.captured && svgRef.current && typeof svgRef.current.setPointerCapture === 'function') {
          try {
            svgRef.current.setPointerCapture(e.pointerId);
            nd.captured = true;
          } catch { /* synthetic pointer events may not support capture */ }
        }
      }
      if (typeof requestAnimationFrame === 'undefined') {
        flushDragFrame();
      } else if (nodeDragRafRef.current === null) {
        nodeDragRafRef.current = requestAnimationFrame(flushDragFrame);
      }
      return;
    }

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

  const finishNodeDrag = (clientX: number, clientY: number, commit: boolean) => {
    stopNodeDragRaf();
    const nd = nodeDragRef.current;
    nodeDragRef.current = null;
    if (!nd) return;
    if (nd.captured && svgRef.current && typeof svgRef.current.releasePointerCapture === 'function') {
      try { svgRef.current.releasePointerCapture(nd.pointerId); } catch { /* ignore */ }
    }
    setDraggingNodeId(null);
    if (!nd.moved) return;

    lastNodeDragAtRef.current = Date.now();
    lastDragAtRef.current = Date.now();

    if (!commit) {
      const revertDirty = new Set<string>(nd.prevMovedIds);
      revertDirty.add(nd.nodeId);
      applyDirtyNodesAndEdgesToDom(revertDirty, nd.snapshotCoords);
      return;
    }

    const svgPt = screenToSvg(clientX, clientY);
    const fallbackPt = nd.liveCoords.get(nd.nodeId) ?? nd.snapshotCoords.get(nd.nodeId)!;
    const settled = resolveDropCoords({
      draggedId: nd.nodeId,
      targetX: svgPt ? svgPt.x + nd.offsetX : fallbackPt.x,
      targetY: svgPt ? svgPt.y + nd.offsetY : fallbackPt.y,
      snapshotCoords: nd.snapshotCoords,
      boxes: fullBoxes,
      pinnedIds: pinnedNodeIds,
      dragState: nd.dragState,
    });

    const dirtyIds = new Set<string>(nd.prevMovedIds);
    for (const id of settled.movedIds) dirtyIds.add(id);
    dirtyIds.add(nd.nodeId);
    applyDirtyNodesAndEdgesToDom(dirtyIds, settled.coords);

    // Note: manually dragging an unpinned node NEVER auto-pins it!
    const entries: GraphNodeLayoutEntry[] = [];
    if (!fullResolution.hasUserLayout) {
      for (const n of effectiveGraph.nodes) {
        const pt = settled.coords.get(n.id);
        if (!pt) continue;
        entries.push({
          nodeId: n.id,
          userLayoutX: pt.x,
          userLayoutY: pt.y,
          ...(typeof n.layoutPinned === 'boolean' ? { layoutPinned: n.layoutPinned } : {}),
        });
      }
    } else {
      for (const id of settled.movedIds) {
        const pt = settled.coords.get(id);
        if (!pt) continue;
        entries.push({ nodeId: id, userLayoutX: pt.x, userLayoutY: pt.y });
      }
    }
    if (entries.length > 0) commitLayoutEntries({ entries });
  };

  const handleSvgPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (nodeDragRef.current && nodeDragRef.current.active && nodeDragRef.current.pointerId === e.pointerId) {
      finishNodeDrag(e.clientX, e.clientY, true);
      return;
    }
    if (!dragRef.current.active) return;
    if (dragRef.current.moved || Math.hypot(e.clientX - dragRef.current.startX, e.clientY - dragRef.current.startY) > 4) {
      lastDragAtRef.current = Date.now();
    }
    dragRef.current.active = false;
  };
  const handleFacetStackWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (Math.abs(e.deltaY) < 12) return;
    const target = e.target as HTMLElement | null;
    const scrollEl = target?.closest('[data-focused="true"]') ? (target.closest('.fn-scroll') as HTMLElement | null) : null;
    if (scrollEl && ((e.deltaY > 0 && scrollEl.scrollTop + scrollEl.clientHeight < scrollEl.scrollHeight - 1) || (e.deltaY < 0 && scrollEl.scrollTop > 1))) {
      return;
    }
    const now = Date.now();
    if (now - lastWheelAtRef.current < 200) return;
    lastWheelAtRef.current = now;
    const cur = Math.max(0, FACET_ORDER.indexOf(activeFacet));
    const next = Math.max(0, Math.min(FACET_ORDER.length - 1, cur + (e.deltaY > 0 ? 1 : -1)));
    if (next !== cur) {
      e.preventDefault();
      setActiveFacet(FACET_ORDER[next]!);
    }
  };

  useEffect(() => {
    if (!focusRequest?.nodeId || lastHandledFocusSeqRef.current === focusRequest.seq) return;
    lastHandledFocusSeqRef.current = focusRequest.seq;
    setRolodexOpen(true);
    setActiveFacet('overview');
    setSearchOpen(false);
    setSourceFilterId(null);
    setEntityTypeFilterId(null);
    setFocusNodeId(focusRequest.nodeId);
    setFocusHops(focusRequest.hops);
    const matchesFocus = selectedItemId === focusRequest.nodeId
      || graph.edges.some((e) => e.id === selectedItemId && (e.fromNodeId === focusRequest.nodeId || e.toNodeId === focusRequest.nodeId));
    if (!matchesFocus) onSelectGraphItem(focusRequest.nodeId);
    scheduleCenterOn({ nodeId: focusRequest.nodeId, force: true, resetZoom: true });
  }, [focusRequest?.seq, focusRequest?.nodeId, focusRequest?.hops]);

  useEffect(() => {
    const req = pendingCenterRef.current;
    if (!req || req.id === completedCenterIdRef.current) return;
    const pt = req.pointOverride ?? coords.get(req.nodeId);
    if (!pt) return;
    const tz = req.resetZoom ? 1 : zoomRef.current;
    if (!req.force && !isPointOccluded(pt, bounds, tz, panRef.current)) {
      completedCenterIdRef.current = req.id;
      if (pendingCenterRef.current?.id === req.id) pendingCenterRef.current = null;
      return;
    }
    animatePanTo(computeCenteredPan(pt, bounds, tz), req.resetZoom ? 1 : undefined, () => {
      completedCenterIdRef.current = req.id;
      if (pendingCenterRef.current?.id === req.id) pendingCenterRef.current = null;
    });
  }, [centerTick, coords, bounds]);

  useEffect(() => {
    setAliasesExpanded(false);
    setActiveFacet('overview');
  }, [focalNode?.id]);

  const viewBoxW = Math.max(240, bounds.width / zoom);
  const viewBoxH = Math.max(180, bounds.height / zoom);
  const viewBoxX = bounds.minX + (bounds.width - viewBoxW) / 2 - pan.x / zoom;
  const viewBoxY = bounds.minY + (bounds.height - viewBoxH) / 2 - pan.y / zoom;
  const countText = isEn ? `${visibleNodes.length} entities · ${visibleEdges.length} relations` : `${visibleNodes.length} 个实体 · ${visibleEdges.length} 条关系`;
  const noReportHint = hasReport ? undefined : (isEn ? 'Generate a report in Synthesis first' : '请先在综合成果中生成报告');

  const renderCompactSliceCard = (sl: DataSlice) => {
    const src = sourceMap.get(sl.sourceId);
    const mod: SourceModality = src?.modality ?? 'document';
    const isExp = expandedEvidenceId === sl.id;
    const showClip = visibleClipId === sl.id && (mod === 'audio' || mod === 'video') && Boolean(sl.audioRangeSec ?? sl.videoRangeSec);
    const mediaUrl = showClip ? player.getSliceMediaUrl(src) : null;
    const isPlaying = player.isSlicePlaying(sl.id);

    return (
      <div key={sl.id} className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2 space-y-1.5">
        <div className="flex items-start justify-between gap-2">
          <button type="button" aria-expanded={isExp} onClick={() => setExpandedEvidenceId(isExp ? null : sl.id)} className="flex-1 min-w-0 text-left cursor-pointer group">
            <p className="text-[12.5px] font-medium text-[var(--ink)] group-hover:text-[var(--accent-text)] leading-snug">{sl.headline}</p>
            <p className="text-[11px] text-[var(--ink-secondary)] mt-0.5 truncate tabular-nums">{formatExcerptChipLabel(sl.id, isEn)} · {formatSliceSpotForLocale(sl, src, locale)}</p></button>
          <div className="flex items-center gap-1 shrink-0">{onInspectSlice && (
              <button type="button" onClick={() => onInspectSlice(sl.id)} title={isEn ? 'Open original excerpt in Stage 01' : '在 01 线索整理查看原文摘录'} className={SOURCE_CHIP_CLS}>
                <span>{isEn ? 'Source' : '原文'}</span><ExternalLink className="w-2.5 h-2.5" aria-hidden="true" /></button>
            )}
            <button type="button" onClick={() => setExpandedEvidenceId(isExp ? null : sl.id)} aria-label={isExp ? 'Collapse evidence' : 'Expand evidence'}
              className="h-6 w-6 rounded-[4px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:bg-[var(--subtle-hover)] cursor-pointer">
              {isExp ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}</button>
          </div>
        </div>
        <div className="fn-accordion" data-open={isExp ? 'true' : 'false'}>
          <div className="fn-accordion-inner">
            <div className="pt-1.5 border-t border-[var(--border-subtle)] space-y-2 text-[12px]">{mod === 'image' && src?.imageUrl && (
                <div className="relative rounded-[6px] overflow-hidden bg-[#111318] max-h-[150px]">
                  <img src={src.imageUrl} alt={src.title} className="w-full max-h-[150px] object-cover block" />
                </div>
              )}
              {showClip && src && (
                <>
                  {mediaUrl && (mod === 'video' ? (
                    <video ref={player.getMediaRefCallback(sl.id)} src={mediaUrl} preload="none" playsInline
                      aria-label={sl.headline} className="w-full max-h-[150px] rounded-[6px] bg-[#111318] object-contain" data-testid={`evidence-video-${sl.id}`} />
                  ) : (
                    <audio ref={player.getMediaRefCallback(sl.id)} src={mediaUrl} preload="none" data-testid={`evidence-audio-${sl.id}`} />
                  ))}
                  <div className="flex items-center gap-2">{player.hasMediaError(src.id)
                      ? <span role="status" className="text-[11px] text-[var(--ink-secondary)]">{isEn ? 'Clip unavailable' : '片段暂时无法播放'}</span>
                      : (
                        <ClipPlayButton isPlaying={isPlaying} sizeClass="h-6 w-6 rounded-[4px]" iconClass="w-3 h-3"
                          ariaLabel={isEn ? `${isPlaying ? 'Pause' : 'Play'} ${mod} clip` : `${isPlaying ? '暂停' : '播放'}${mod === 'audio' ? '音频' : '视频'}片段`}
                          onClick={() => player.toggleSlice(sl, src)} />
                      )}
                    <span className="text-[11px] text-[var(--ink-secondary)] tabular-nums">{sl.locator}</span>
                  </div>
                </>
              )}
              {sl.rawQuote && <p className="text-[12.5px] text-[var(--ink)] leading-relaxed">“{sl.rawQuote}”</p>}
              {sl.boundary && <p className="text-[11.5px] text-[var(--ink-secondary)] leading-relaxed">{sl.boundary}</p>}
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderToolbarActions = () => (
    <div className="flex items-center gap-1.5 shrink-0 flex-nowrap">
      <span className="hidden xl:inline text-[12px] font-semibold tracking-[-0.01em] text-[var(--ink-secondary)] whitespace-nowrap">{isEn ? 'Knowledge Graph' : '知识图谱'}</span>
      <span className="hidden xl:inline text-[11px] text-[var(--ink-faint)] tabular-nums whitespace-nowrap mr-1">{countText}</span>
      {onBuildKnowledgeGraph && (
        <button type="button" data-testid="build-kg-toolbar-btn" disabled={buildingGraph} onClick={() => void onBuildKnowledgeGraph('full')} className={BTN_SURFACE_SM}>
          {buildingGraph
            ? <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent-text)]" aria-hidden="true" />
            : <RefreshCw className="w-3.5 h-3.5 text-[var(--accent-text)]" aria-hidden="true" />}
          <span>{graph.nodes.length > 0 ? (isEn ? 'Rebuild Graph' : '重建图谱') : (isEn ? 'Build Graph' : '构建知识图谱')}</span></button>
      )}
      <button type="button" aria-label={copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy MD' : '复制 MD')}
        disabled={!hasReport} title={noReportHint} onClick={() => void handleCopyMarkdown()} className={BTN_SURFACE_SM}>
        {copied ? <Check className="w-3.5 h-3.5 text-[var(--success-text)]" aria-hidden="true" /> : <Copy className="w-3.5 h-3.5 text-[var(--ink-secondary)]" aria-hidden="true" />}
        <span className="hidden xl:inline">{copied ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy MD' : '复制 MD')}</span></button>
      {onOpenGoogleDrive && (
        <button type="button" data-testid="studio-save-drive-btn" aria-label={isEn ? 'Save to Google Drive' : '保存到 Google Drive'} onClick={onOpenGoogleDrive} className={BTN_SURFACE_SM}>
          <FolderSync className="w-3.5 h-3.5 text-[var(--accent-text)]" aria-hidden="true" /><span className="hidden xl:inline">Drive</span></button>
      )}
      <button type="button" aria-label={isEn ? 'Download Markdown' : '下载 Markdown'} disabled={!hasReport} title={noReportHint} onClick={handleDownloadMarkdown} className={BTN_SURFACE_SM}>
        <Download className="w-3.5 h-3.5 text-[var(--ink-secondary)]" aria-hidden="true" /><span className="hidden xl:inline">{isEn ? 'Download' : '下载'}</span></button>
    </div>
  );

  const renderRolodexBody = () => {
    if (!focalNode) {
      return (
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-4">
          <p className="text-[13px] text-[var(--ink-secondary)]">{isEn ? 'Select a node or edge on the graph to inspect cross-source evidence.' : '点击图谱中的实体节点或关系连线，查看跨资料证据与原文摘录。'}</p>
        </div>
      );
    }
    const style = entityPalette[focalNode.color] ?? entityPalette.teal;
    const connectedEdges = graph.edges.filter((e) => e.fromNodeId === focalNode.id || e.toNodeId === focalNode.id);
    const tensionEdgesForNode = connectedEdges.filter(isTensionEdge);
    const nodeSlices = focalNode.sliceIds.map((id) => sliceMap.get(id)).filter((s): s is DataSlice => Boolean(s));
    const evIds = selectedEdge ? Array.from(new Set([...selectedEdge.sliceIds, ...focalNode.sliceIds])) : focalNode.sliceIds;
    const evidenceSlices = evIds.map((id) => sliceMap.get(id)).filter((s): s is DataSlice => Boolean(s));
    const crossPaperCount = subgraph.metricsByNodeId.get(focalNode.id)?.crossSourceCount ?? focalNode.sourceIds.length;
    const totalPaperCount = Math.max(crossPaperCount, sources.length);
    const allAliases = focalNode.aliases ?? [];
    const hiddenAliasCount = Math.max(0, allAliases.length - 5);
    const shownAliases = aliasesExpanded || hiddenAliasCount === 0 ? allAliases : allAliases.slice(0, 5);
    const activeIdx = Math.max(0, FACET_ORDER.indexOf(activeFacet));
    const highlightEdge = selectedEdge ?? tensionEdgesForNode[0] ?? null;

    const relSummary = isEn
      ? `${connectedEdges.length} rels${tensionEdgesForNode.length > 0 ? ` (${tensionEdgesForNode.length} tensions)` : ''}`
      : `${connectedEdges.length} 条${tensionEdgesForNode.length > 0 ? ` · ${tensionEdgesForNode.length} 张力` : ''}`;
    const facetMeta: Record<NodeFacetId, { title: string; summary: string; icon: React.ComponentType<{ className?: string }> }> = {
      aliases: { title: isEn ? 'Aliases' : '别名清单', summary: isEn ? `${allAliases.length} aliases` : `${allAliases.length} 个`, icon: Tag },
      overview: {
        title: isEn ? 'Overview & Coverage' : '实体概览与跨篇覆盖',
        summary: isEn ? `${crossPaperCount} / ${totalPaperCount} papers` : `${crossPaperCount} / ${totalPaperCount} 篇文献`, icon: Layers,
      },
      relations: { title: isEn ? 'Relations & Tensions' : '关联关系与张力/假设', summary: relSummary, icon: GitBranch },
      evidence: { title: isEn ? 'Original Evidence' : '原始摘录', summary: isEn ? `${evidenceSlices.length} excerpts` : `${evidenceSlices.length} 条`, icon: FileText },
    };

    const gridCells = [
      [
        isEn ? 'Cross-Source' : '跨篇提及',
        isEn ? `${formatSourceSpanCount(crossPaperCount, true)} · ${nodeSlices.length} excerpts` : `${formatSourceSpanCount(crossPaperCount, false)} · ${nodeSlices.length} 条摘录`,
        'pr-3 py-2 border-r border-b',
      ],
      [
        isEn ? 'Relations' : '图谱关系',
        isEn
          ? `${connectedEdges.length} rels${tensionEdgesForNode.length > 0 ? ` · ${tensionEdgesForNode.length} tensions` : ''}`
          : `${connectedEdges.length} 条${tensionEdgesForNode.length > 0 ? ` · ${tensionEdgesForNode.length} 张力` : ''}`,
        'pl-3 py-2 border-b',
      ],
      [isEn ? 'Type' : '主导透镜', focalNode.entityTypeName, 'pr-3 py-2 border-r'],
      [isEn ? 'Modalities' : '证据模态', focalNode.modalities.map((m) => getModalityLabel(m, locale)).join(' · '), 'pl-3 py-2'],
    ] as const;

    return (
      <div data-testid="focused-facet-stack" onWheel={handleFacetStackWheel} className="my-auto max-h-full min-h-0 flex flex-col gap-1.5 w-full overflow-hidden">
        {FACET_ORDER.map((facetId, idx) => {
          const { title, summary, icon: FacetIcon } = facetMeta[facetId];
          const distance = Math.abs(idx - activeIdx);
          const isFocused = distance === 0;
          const cardCls = isFocused
            ? FACET_CARD_OPEN
            : `shrink-0 ${distance >= 2 ? 'h-[36px] opacity-[0.88]' : 'h-[38px]'} rounded-[8px] px-3.5 border border-[var(--border)] bg-[var(--surface)] shadow-none overflow-hidden`;

          return (
            <section key={facetId} data-testid={`facet-card-${facetId}`} data-focused={isFocused ? 'true' : 'false'} className={`fn-rolodex-card ${cardCls}`}>
              <div className={isFocused ? 'shrink-0 flex items-center justify-between gap-2 pb-2 mb-2.5 border-b border-[var(--border-subtle)]' : 'h-full flex items-center justify-between gap-2'}>
                <button type="button" data-testid={`facet-trigger-${facetId}`} aria-expanded={isFocused}
                  onClick={() => setActiveFacet(facetId)} className="flex-1 min-w-0 h-full flex items-center justify-between gap-2 text-left cursor-pointer">
                  <span className="min-w-0 flex items-center gap-2">
                    <FacetIcon className={`w-3.5 h-3.5 shrink-0 ${isFocused ? 'text-[var(--accent-text)]' : 'text-[var(--ink-secondary)]'}`} aria-hidden="true" />
                    <span className={`text-[12.5px] truncate ${isFocused ? 'font-semibold' : 'font-medium'} text-[var(--ink)]`}>{title}</span></span>
                  <span className="flex items-center gap-1 shrink-0">
                    <span className={`text-[11px] tabular-nums truncate max-w-[120px] ${isFocused && facetId === 'overview' ? 'font-semibold text-[var(--accent-text)]' : 'text-[var(--ink-secondary)]'}`}>
                      {summary}</span>
                    {!isFocused && <ChevronRight className="w-3.5 h-3.5 text-[var(--ink-secondary)]" aria-hidden="true" />}</span></button>
                {isFocused && (
                  <button type="button" data-testid="rolodex-close-btn" onClick={handleCloseRolodex} aria-label={isEn ? 'Close Rolodex' : '收起详情栈'} className={ROLODEX_CLOSE_CLS}>
                    {isEn ? 'Close ✕' : '收起 ✕'}</button>
                )}
              </div>

              <div className={`fn-facet-body ${isFocused ? 'flex-initial min-h-0 grid-rows-[minmax(0,1fr)]' : 'h-0 overflow-hidden'}`}
                data-open={isFocused ? 'true' : 'false'} aria-hidden={!isFocused}>
                <div className="fn-facet-body-inner flex flex-col min-h-0">{facetId === 'overview' && (
                    <div className="min-h-0 overflow-y-auto fn-scroll pr-0.5 space-y-3">{highlightEdge && (() => {
                        const n = resolveCanonicalEdgeNature(highlightEdge);
                        const isT = n === 'tension' || n === 'hypothesis';
                        const label = n === 'tension'
                          ? (isEn ? 'Epistemic Tension' : '认知张力')
                          : n === 'hypothesis' ? (isEn ? 'Hypothesis' : '待证假设') : (isEn ? 'Observed Relation' : '观测关系');
                        const edgeNote = highlightEdge.evidenceNote || highlightEdge.judgmentReason;
                        return (
                          <div data-testid={isT ? 'rolodex-tension-note' : 'overview-active-edge-badge'}
                            style={{ background: 'transparent', borderLeft: `2px solid ${isT ? '#C27803' : isDark ? '#1072C3' : '#1258DC'}` }} className="pl-3 py-0.5 space-y-1">
                            <div className="flex items-center justify-between gap-2 text-[11px]">
                              <span className={`font-semibold ${isT ? 'text-[var(--tension-text)]' : 'text-[var(--accent-text)]'}`}>{label}</span>
                              <span className="text-[var(--ink-secondary)] tabular-nums">
                                {formatSourceSpanCount(highlightEdge.sourceIds.length, isEn)} · {highlightEdge.sliceIds.length} {isEn ? 'excerpts' : '条摘录'}</span>
                            </div>
                            <p className="text-[12px] font-medium text-[var(--ink)] leading-snug">{highlightEdge.fromName} → {highlightEdge.relationLabel} → {highlightEdge.toName}</p>
                            {edgeNote && <p className="text-[11.5px] text-[var(--ink-secondary)] leading-snug line-clamp-2">{edgeNote}</p>}
                          </div>
                        );
                      })()}
                      <h3 className="font-serif text-[20px] font-semibold tracking-[-0.02em] text-[var(--ink)] leading-snug">{focalNode.name}</h3>
                      <div data-testid="rolodex-open-grid" className="grid grid-cols-2 bg-transparent border-t border-b border-[var(--border-subtle)]">{gridCells.map(([k, v, cls], ci) => (
                          <div key={k} className={`bg-transparent ${cls} border-[var(--border-subtle)] space-y-0.5 min-w-0`}>
                            <div className="text-[11px] font-medium text-[var(--ink-secondary)]">{k}</div>
                            <div className="text-[12.5px] font-semibold text-[var(--ink)] tabular-nums flex items-center gap-1.5 min-w-0">
                              {ci === 2 && <span className={`w-2 h-2 rounded-full shrink-0 ${style.dot}`} aria-hidden="true" />}
                              <span className="truncate">{v}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                      <div className="pt-0.5 flex items-center justify-between gap-2">
                        <span className="text-[12px] font-medium text-[var(--ink-secondary)] whitespace-nowrap">{isEn ? 'Neighborhood' : '邻域聚焦'}</span>
                        <div className="flex items-center gap-1 shrink-0">{([1, 2] as const).map((h) => (
                            <button key={h} type="button" data-testid={`inspector-focus-${h}hop`} onClick={() => focusNodeNeighborhood(focalNode.id, h)}
                              className={`h-[26px] px-2 rounded-[6px] border text-[11.5px] inline-flex items-center gap-1 cursor-pointer transition-colors ${
                              focusNodeId === focalNode.id && focusHops === h ? BTN_ACCENT_CHIP : BTN_SUBTLE_CHIP }`}>
                              {h === 1 && <Crosshair className="w-3 h-3" aria-hidden="true" />}
                              <span>{h === 1 ? (isEn ? '1-Hop' : '1 跳邻域') : (isEn ? '2-Hop' : '2 跳扩展')}</span></button>
                          ))}
                          {focusNodeId && (
                            <button type="button" onClick={clearFocusAndReset} aria-label={isEn ? 'Clear neighborhood focus' : '取消邻域聚焦'} className={RESET_FOCUS_BTN_CLS}>
                              <RotateCcw className="w-3 h-3" aria-hidden="true" /></button>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                  {facetId === 'relations' && (
                    <div className="min-h-0 overflow-y-auto fn-scroll pr-0.5 divide-y divide-[var(--border-subtle)]">{connectedEdges.length === 0 ? (
                        <p className="text-[12.5px] text-[var(--ink-secondary)] py-1">{isEn ? 'No connected relations in scope.' : '暂无关联三元组。'}</p>
                      ) : connectedEdges.map((e) => {
                        const isT = isTensionEdge(e);
                        const isCur = selectedEdge?.id === e.id;
                        const rowTone = isT
                          ? `border-l-2 border-l-[var(--tension)] ${isCur ? 'bg-[var(--subtle)]' : 'bg-transparent hover:bg-[var(--rail-bg)]'}`
                          : isCur ? 'border-l-2 border-l-[var(--accent)] bg-[var(--accent-tint)]' : 'bg-transparent hover:bg-[var(--rail-bg)]';
                        return (
                          <button key={e.id} type="button" onClick={() => onSelectGraphItem(e.id)}
                            className={`w-full text-left px-2.5 py-2 text-[12px] leading-snug cursor-pointer transition-colors ${rowTone} text-[var(--ink)]`}>
                            <span className="font-medium">{e.fromName}</span>{' '}
                            <span className={isT ? 'text-[var(--tension-text)] font-medium' : 'text-[var(--ink-secondary)]'}>→ {e.relationLabel} →</span>{' '}
                            <span className="font-medium">{e.toName}</span></button>
                        );
                      })}
                    </div>
                  )}

                  {facetId === 'aliases' && (
                    <div className="min-h-0 overflow-y-auto fn-scroll pr-0.5 space-y-2 text-[12.5px] text-[var(--ink-secondary)]">{allAliases.length > 0 ? (
                        <>
                          <p className="leading-snug break-words text-[var(--ink)]">{isEn ? `Aliases: ${shownAliases.join(', ')}` : `别名：${shownAliases.join('、')}`}</p>
                          {hiddenAliasCount > 0 && (
                            <button type="button" data-testid="inspector-aliases-toggle" aria-expanded={aliasesExpanded}
                              onClick={() => setAliasesExpanded((v) => !v)} className={ALIAS_BTN_CLS}>
                              {aliasesExpanded
                                ? (isEn ? 'Collapse aliases' : '收起别名')
                                : (isEn ? `+${hiddenAliasCount} more aliases` : `+${hiddenAliasCount} 更多别名`)}</button>
                          )}
                        </>
                      ) : <p>{isEn ? 'No recorded aliases.' : '暂无登记别名。'}</p>}
                    </div>
                  )}

                  {facetId === 'evidence' && (
                    <div className="min-h-0 overflow-y-auto fn-scroll pr-0.5 space-y-2">{evidenceSlices.length === 0
                        ? <p className="text-[12.5px] text-[var(--ink-secondary)]">{isEn ? 'No linked excerpts.' : '暂无关联摘录。'}</p>
                        : evidenceSlices.map(renderCompactSliceCard)}
                    </div>
                  )}
                </div>
              </div>
            </section>
          );
        })}
      </div>
    );
  };

  const showSearchDropdown = searchOpen && searchQuery.trim().length > 0;
  const legendBtnCls = (active: boolean, tension = false) => `${LEGEND_BASE} ${
    active
      ? (tension ? 'bg-[var(--subtle)] text-[var(--tension-text)] font-semibold' : 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold')
      : 'text-[var(--ink-secondary)] hover:bg-[var(--subtle)] hover:text-[var(--ink)]'
  }`;

  const obsActive = canvasFilter?.kind === 'edgeNature' && canvasFilter.nature === 'observed';
  const tensionActive = canvasFilter?.kind === 'edgeNature' && canvasFilter.nature === 'hypothesis';

  return (
    <div className="h-full min-h-0 flex-1 flex flex-col relative overflow-hidden bg-[var(--bg)] rounded-none border-0 shadow-none" data-testid="graph-studio-stage">{buildGraphError && (
        <div role="alert" className="border-b border-[var(--danger-border)] bg-[var(--danger-tint)] px-4 py-2 text-[12.5px] text-[var(--danger-text)] shrink-0">{buildGraphError}</div>
      )}
      {buildGraphNotice && !buildGraphError && (
        <div role="status" className="border-b border-[var(--success-border)] bg-[var(--success-tint)] px-4 py-2 text-[12.5px] text-[var(--success-text)] shrink-0">{buildGraphNotice}</div>
      )}

      {graph.nodes.length === 0 ? (
        <>
          <header className={`${HDR_BAR_CLS} bg-[var(--surface)]`}>
            <span className="text-[12px] font-semibold tracking-[-0.01em] text-[var(--ink-secondary)] whitespace-nowrap">{isEn ? 'Knowledge Graph' : '知识图谱'}</span>{renderToolbarActions()}
          </header>
          <div className="flex-1 min-h-0 studio-dot-grid p-8 flex flex-col items-center justify-center text-center space-y-4">
            <div className="w-10 h-10 mx-auto rounded-[8px] bg-[var(--accent-tint)] border border-[var(--border)] text-[var(--accent-text)] inline-flex items-center justify-center">
              <Network className="w-5 h-5" aria-hidden="true" />
            </div>
            <div className="space-y-1.5 max-w-[44ch] mx-auto">
              <h2 className="font-serif text-[20px] font-semibold text-[var(--ink)]">{isEn ? 'Knowledge Graph Not Built Yet' : '尚未构建知识图谱'}</h2>
              <p className="text-[13.5px] text-[var(--ink-secondary)] leading-relaxed">{isEn
                  ? 'Extract cross-source entities, relations, and epistemic tensions from your curated excerpts.'
                  : '从已提取摘录中抽取跨资料实体、关系三元组与张力假设，自动构建交互知识图谱。'}</p>
            </div>
            {onBuildKnowledgeGraph && (
              <button type="button" data-testid="build-kg-empty-btn" disabled={buildingGraph} onClick={() => void onBuildKnowledgeGraph('full')} className={BUILD_EMPTY_BTN_CLS}>
                {buildingGraph ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Sparkles className="w-4 h-4" aria-hidden="true" />}
                <span>{buildingGraph ? (isEn ? 'Building Knowledge Graph…' : '正在构建知识图谱…') : (isEn ? 'Build Knowledge Graph' : '一键构建知识图谱')}</span></button>
            )}
          </div>
          <div className="h-[40px] shrink-0 border-t border-[var(--border)] bg-[var(--bg)] px-4 flex items-center justify-between text-[11px] text-[var(--ink-faint)] tabular-nums">
            <span>{isEn ? '0 entities · 0 relations' : '0 个实体 · 0 条关系'}</span>
          </div>
        </>
      ) : (
        <>
          <header className={`${HDR_BAR_CLS} bg-[var(--bg)]`}>
            <div className="flex items-center gap-1.5 min-w-0 flex-nowrap">
              <div role="group" aria-label={isEn ? 'Graph scope mode' : '图谱视图范围'} className="inline-flex items-center p-0.5 rounded-[6px] bg-[var(--subtle)] border border-[var(--border)] shrink-0">
                {(['core', 'full'] as const).map((m) => (
                  <button
                    key={m} type="button" data-testid={`graph-scope-${m}`} aria-pressed={scopeMode === m}
                    onClick={() => {
                      setScopeMode(m);
                      clearFocusAndReset();
                    }}
                    className={`h-[24px] px-2 rounded-[4px] text-[11.5px] tabular-nums cursor-pointer transition-colors whitespace-nowrap ${
                      scopeMode === m ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold' : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
                    }`}>
                    {m === 'core' ? (isEn ? `Core ${subgraph.coreHubCount}` : `核心 ${subgraph.coreHubCount}`) : (isEn ? `Full ${graph.nodes.length}` : `全量 ${graph.nodes.length}`)}</button>
                ))}
              </div>
              <select
                data-testid="graph-source-filter" aria-label={isEn ? 'Filter graph by source' : '按资料来源筛选图谱'}
                value={sourceFilterId ?? ''} onChange={(e) => {
                  setSourceFilterId(e.target.value || null);
                  handleResetView();
                }}
                className={`${SELECT_CLS} w-[90px] xl:w-[134px]`}>
                <option value="">{isEn ? 'All Sources' : '全部资料'}</option>
                {sources.map((s) => <option key={s.id} value={s.id}>{formatShortSourceNameForLocale(s, locale)}</option>)}
              </select>
              <select
                data-testid="graph-entity-type-filter" aria-label={isEn ? 'Filter graph by entity type' : '按实体类别筛选图谱'}
                value={entityTypeFilterId ?? ''} onChange={(e) => {
                  setEntityTypeFilterId(e.target.value || null);
                  handleResetView();
                }}
                className={`${SELECT_CLS} w-[88px] xl:w-[128px]`}>
                <option value="">{isEn ? 'All Types' : '全部实体类'}</option>
                {graphEntityTypes.map((et) => <option key={et.id} value={et.id}>{et.name} ({et.count})</option>)}
              </select>
              {focusNodeId && (
                <div data-testid="graph-hop-focus-banner" className={'inline-flex items-center gap-0.5 px-1.5 h-[28px] rounded-[6px] bg-[var(--subtle)]'
                  + ' border border-[var(--border)] text-[11.5px] text-[var(--ink)] shrink-0 whitespace-nowrap'}>
                  <Crosshair className="w-3 h-3 shrink-0 text-[var(--accent-text)] mr-0.5" aria-hidden="true" />
                  {([1, 2] as const).map((h) => (
                    <button key={h} type="button" onClick={() => setFocusHops(h)} className={`px-1.5 py-0.5 rounded-[4px] tabular-nums cursor-pointer transition-colors ${
                      focusHops === h ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold' : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium' }`}>
                      {isEn ? `${h}-Hop` : `${h}跳`}</button>
                  ))}
                  <button type="button" data-testid="graph-clear-hop-focus" onClick={clearFocusAndReset}
                    aria-label={isEn ? 'Clear neighborhood focus' : '取消邻域聚焦'} className="ml-0.5 text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer">
                    <X className="w-3 h-3" aria-hidden="true" /></button>
                </div>
              )}
            </div>
            {renderToolbarActions()}
          </header>

          <div ref={canvasContainerRef} className="relative flex-1 min-h-0 studio-dot-grid overflow-hidden select-none">{canvasFilter && (
              <div
                className="absolute top-3 left-4 z-10 inline-flex items-center gap-1.5 px-2.5 h-[28px] rounded-[6px] bg-[var(--surface)] border border-[var(--border)] text-[12px] text-[var(--ink)]">
                <span>{canvasFilter.kind === 'modality'
                    ? getModalityLabel(canvasFilter.modality, locale)
                    : canvasFilter.kind === 'edgeNature'
                      ? (canvasFilter.nature === 'observed' ? (isEn ? 'Observed edges' : '观测边') : (isEn ? 'Tension / Hypothesis' : '张力 / 假设边'))
                      : canvasFilter.entityTypeId}</span>
                <button type="button" onClick={() => onChangeCanvasFilter(null)} aria-label={isEn ? 'Clear visual filter' : '清除图例高亮'}
                  className="text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer">
                  <X className="w-3.5 h-3.5" aria-hidden="true" /></button>
              </div>
            )}

            <div ref={searchContainerRef} className="absolute top-3 right-4 z-30 w-[264px] sm:w-[272px] max-w-[calc(100%-32px)]">
              <div className={SEARCH_BOX_CLS}>
                <Search className="w-3.5 h-3.5 text-[var(--ink-secondary)] shrink-0" aria-hidden="true" />
                <input
                  type="text" data-testid="graph-entity-search-input" role="combobox"
                  aria-expanded={showSearchDropdown} aria-controls="graph-entity-search-results" aria-autocomplete="list"
                  aria-label={isEn ? 'Search graph entities or aliases' : '搜索图谱实体或别名'}
                  placeholder={isEn ? 'Search entity or alias…' : '搜索实体或别名…'}
                  value={searchQuery}
                  onFocus={() => searchQuery.trim() && setSearchOpen(true)}
                  onClick={() => searchQuery.trim() && setSearchOpen(true)}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setSearchOpen(e.target.value.trim().length > 0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.stopPropagation();
                      setSearchOpen(false);
                      return;
                    }
                    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && searchMatches.length > 0) {
                      e.preventDefault();
                      setSearchOpen(true);
                      setActiveSearchIndex((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + searchMatches.length) % searchMatches.length);
                    } else if (e.key === 'Enter') {
                      const t = searchMatches[activeSearchIndex] ?? searchMatches[0];
                      if (t) {
                        e.preventDefault();
                        handleSelectSearchEntity(t.node);
                      }
                    }
                  }}
                  className="flex-1 min-w-0 bg-transparent text-[12.5px] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:outline-none" />
                {searchQuery && (
                  <button
                    type="button" aria-label={isEn ? 'Clear search' : '清除搜索'} onClick={clearSearchBox}
                    className="h-5 w-5 rounded-[4px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] cursor-pointer shrink-0"
                  >
                    <X className="w-3 h-3" aria-hidden="true" /></button>
                )}
              </div>
              {showSearchDropdown && (
                <div id="graph-entity-search-results" data-testid="graph-entity-search-results" role="listbox" aria-label={isEn ? 'Entity search results' : '实体搜索结果'}
                  className={SEARCH_DROPDOWN_CLS}>
                  {searchMatches.length === 0 ? (
                    <div className="px-3 py-2 text-[12px] text-[var(--ink-secondary)]">{isEn ? 'No matching entities' : '未找到匹配实体'}</div>
                  ) : searchMatches.map((item, idx) => (
                    <button key={item.node.id} type="button" role="option" aria-selected={idx === activeSearchIndex} data-testid={`graph-entity-search-option-${item.node.id}`}
                      onMouseEnter={() => setActiveSearchIndex(idx)} onClick={() => handleSelectSearchEntity(item.node)}
                      className={`w-full px-2.5 py-1.5 text-left flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                      idx === activeSearchIndex ? 'bg-[var(--accent-tint)]' : 'bg-transparent hover:bg-[var(--rail-bg)]' } text-[var(--ink)]`}>
                      <span className="min-w-0 flex items-center gap-2">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${(entityPalette[item.node.color] ?? entityPalette.teal).dot}`} aria-hidden="true" />
                        <span className="min-w-0 flex flex-col">
                          <span className="text-[12.5px] font-medium truncate">{item.node.name}</span>
                          {item.matchedAlias && (
                            <span className="text-[11px] text-[var(--ink-secondary)] truncate">{isEn ? `aka ${item.matchedAlias}` : `别名 · ${item.matchedAlias}`}</span>
                          )}</span></span>
                      <span className="text-[10.5px] text-[var(--ink-secondary)] tabular-nums shrink-0">{item.node.entityTypeName} · {item.degree}</span></button>
                  ))}
                </div>
              )}
            </div>

            <svg
              ref={svgRef}
              role="group"
              aria-label={isEn ? 'Interactive Knowledge Graph canvas' : '交互知识图谱画布'}
              viewBox={`${formatVB(viewBoxX)} ${formatVB(viewBoxY)} ${formatVB(viewBoxW)} ${formatVB(viewBoxH)}`}
              onWheel={(e) => {
                if (e.ctrlKey || e.metaKey || isLargeGraph) {
                  e.preventDefault();
                  handleZoomBy(e.deltaY < 0 ? 0.16 : -0.16);
                }
              }}
              onPointerDown={handleSvgPointerDown}
              onPointerMove={handleSvgPointerMove}
              onPointerUp={handleSvgPointerUp}
              onPointerCancel={(e) => {
                if (nodeDragRef.current?.active) finishNodeDrag(e.clientX, e.clientY, false);
                dragRef.current.active = false;
              }}
              onPointerLeave={() => {
                if (!nodeDragRef.current?.captured) dragRef.current.active = false;
              }}
              onClick={(e) => {
                if (!(e.target as Element).closest('[data-node-id],[data-edge-id]') && Date.now() - lastDragAtRef.current >= 300) {
                  handleCloseRolodex();
                }
              }}
              className={`w-full h-full block ${draggingNodeId ? 'cursor-grabbing' : 'cursor-grab active:cursor-grabbing'}`}>
              <defs>
                {getArrowMarker('kg-arrow-muted', isDark ? '#808080' : '#767676')}
                {getArrowMarker('kg-arrow-selected', isDark ? '#1072C3' : '#1258DC')}
                {getArrowMarker('kg-arrow-tension', isDark ? '#FBBF24' : '#B45309')}
              </defs>
              <g>
                {[...visibleEdges]
                  .sort((a, b) => {
                    const aTop = effectiveSelectedId === a.id || selectedNode?.id === a.fromNodeId || selectedNode?.id === a.toNodeId || hoveredNodeId === a.fromNodeId || hoveredNodeId === a.toNodeId ? 1 : 0;
                    const bTop = effectiveSelectedId === b.id || selectedNode?.id === b.fromNodeId || selectedNode?.id === b.toNodeId || hoveredNodeId === b.fromNodeId || hoveredNodeId === b.toNodeId ? 1 : 0;
                    return aTop - bTop;
                  })
                  .map((edge) => {
                  const p1 = coords.get(edge.fromNodeId);
                  const p2 = coords.get(edge.toNodeId);
                  if (!p1 || !p2) return null;
                  const nature: EdgeNature = resolveCanonicalEdgeNature(edge);
                  const isT = nature === 'tension' || nature === 'hypothesis';
                  const isSel = effectiveSelectedId === edge.id;
                  const touches = selectedNode?.id === edge.fromNodeId
                    || selectedNode?.id === edge.toNodeId
                    || hoveredNodeId === edge.fromNodeId
                    || hoveredNodeId === edge.toNodeId;
                  const passes = isEdgeHighlighted(edge);
                  const dx = p2.x - p1.x;
                  const dy = p2.y - p1.y;
                  const dist = Math.max(1, Math.hypot(dx, dy));
                  const r1 = (subgraph.metricsByNodeId.get(edge.fromNodeId)?.radius ?? 12) + 3;
                  const r2 = (subgraph.metricsByNodeId.get(edge.toNodeId)?.radius ?? 12) + 7;
                  const x1 = p1.x + (dx / dist) * Math.min(r1, dist * 0.4);
                  const y1 = p1.y + (dy / dist) * Math.min(r1, dist * 0.4);
                  const x2 = p2.x - (dx / dist) * Math.min(r2, dist * 0.45);
                  const y2 = p2.y - (dy / dist) * Math.min(r2, dist * 0.45);
                  const showLabel = isSel || touches || (visibleEdges.length <= 24 && passes) || (isT && visibleEdges.length <= 60);
                  const opacity = !passes ? 0.14 : isSel || touches ? 1 : visibleEdges.length > 80 ? (isT ? 0.96 : 0.92) : 0.94;
                  const rectFill = isSel
                    ? (isT ? (isDark ? '#92400E' : '#9A5B02') : isDark ? '#1072C3' : '#1258DC')
                    : isDark ? '#1A1D22' : '#FFFFFF';
                  const rectStroke = isSel ? 'none' : isT ? (isDark ? '#F59E0B' : '#B45309') : isDark ? '#26292E' : '#E8EAEE';
                  const textFill = isSel ? '#FFFFFF' : isT ? (isDark ? '#FBBF24' : '#9A5B02') : isDark ? '#D8DCE3' : '#1F232A';

                  return (
                    <g
                      key={edge.id}
                      ref={(el) => {
                        if (el) edgeElMapRef.current.set(edge.id, el);
                        else edgeElMapRef.current.delete(edge.id);
                      }}
                      data-edge-id={edge.id} data-edge-nature={nature} role="button" tabIndex={0}
                      aria-label={`Relation ${edge.fromName} ${edge.relationLabel} ${edge.toName}`}
                      onClick={(e) => handleEdgeClick(e, edge)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleEdgeClick(e, edge);
                        }
                      }}
                      style={{ opacity }} className="cursor-pointer focus:outline-none">
                      <line x1={x1.toFixed(1)} y1={y1.toFixed(1)} x2={x2.toFixed(1)} y2={y2.toFixed(1)} stroke="transparent" strokeWidth={16} />
                      {(isSel || touches) && !isT && (
                        <path
                          data-part="edge-bridge"
                          d={`M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)}`}
                          stroke={isDark ? '#0F1115' : '#FFFFFF'}
                          strokeWidth={isSel ? 5.5 : 4.5}
                          strokeLinecap="round"
                          fill="none"
                        />
                      )}
                      <line x1={x1.toFixed(1)} y1={y1.toFixed(1)} x2={x2.toFixed(1)} y2={y2.toFixed(1)} strokeWidth={isSel ? 2.5 : isT ? 2 : 1.35} strokeDasharray={isT ? '5 4' : undefined}
                        className={isT ? 'stroke-[#B45309] dark:stroke-[#FBBF24]' : isSel || touches ? 'stroke-[var(--accent)]' : 'stroke-[#767676] dark:stroke-[#808080]'}
                        markerEnd={isT ? 'url(#kg-arrow-tension)' : isSel || touches ? 'url(#kg-arrow-selected)' : 'url(#kg-arrow-muted)'} />
                      {showLabel && (
                        <g data-part="edge-label" transform={`translate(${((x1 + x2) / 2).toFixed(1)}, ${((y1 + y2) / 2).toFixed(1)})`}>
                          <rect x={-48} y={-10} width={96} height={20} rx={4} fill={rectFill} stroke={rectStroke} strokeWidth={1} />
                          <text textAnchor="middle" dominantBaseline="central" fontSize={10.5} fontWeight={isSel ? 600 : 500} fill={textFill}>{truncateCompactLabel(edge.relationLabel, 14)}
                          </text>
                        </g>
                      )}
                    </g>
                  );
                })}
              </g>
              <g>
                {visibleNodes.map((node) => {
                  const pos = coords.get(node.id);
                  if (!pos) return null;
                  const metric = subgraph.metricsByNodeId.get(node.id) ?? {
                    crossSourceCount: node.sourceIds.length, degree: 0, radius: 12,
                    isHub: node.sourceIds.length >= 2, hasTensionOrHypothesis: false,
                  };
                  const style = entityPalette[node.color] ?? entityPalette.teal;
                  const isSel = effectiveSelectedId === node.id;
                  const isRoot = focusNodeId === node.id;
                  const isHov = hoveredNodeId === node.id;
                  const isPinned = pinnedNodeIds.has(node.id);
                  const isDraggingThis = draggingNodeId === node.id;
                  const showPin = isPinned || isHov || isSel;
                  const box = fullBoxes.get(node.id)!;
                  const rx = Math.round(pos.x * 10) / 10;
                  const ry = Math.round(pos.y * 10) / 10;
                  const rIntX = Math.round(rx);
                  const rIntY = Math.round(ry);
                  const pinLabel = isPinned ? (isEn ? 'Unpin position' : '取消固定') : (isEn ? 'Pin position' : '固定位置');

                  return (
                    <g
                      key={node.id}
                      ref={(el) => {
                        if (el) nodeElMapRef.current.set(node.id, el);
                        else nodeElMapRef.current.delete(node.id);
                      }}
                      data-node-id={node.id}
                      data-layout-x={rIntX}
                      data-layout-y={rIntY}
                      data-pinned={isPinned ? 'true' : 'false'}
                      role="button" tabIndex={0}
                      aria-label={`Entity ${node.name} (${node.entityTypeName})`}
                      onClick={(e) => handleNodeClick(e, node.id)}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        setRolodexOpen(true);
                        focusNodeNeighborhood(node.id, 1);
                      }}
                      onMouseEnter={() => setHoveredNodeId(node.id)} onMouseLeave={() => setHoveredNodeId(null)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleNodeClick(e, node.id);
                        }
                      }}
                      style={{ opacity: isNodeHighlighted(node) ? 1 : 0.16 }}
                      className={`${isDraggingThis ? 'cursor-grabbing' : 'cursor-grab'} focus:outline-none`}>
                      <rect
                        data-part="hitbox"
                        data-node-hitbox="true"
                        x={Math.round(rx - box.halfW)}
                        y={Math.round(ry - box.topH)}
                        width={box.width}
                        height={box.height}
                        fill="transparent"
                      />
                      {(() => {
                        const kr = (isSel || isRoot || isHov || isDraggingThis) ? metric.radius + 7.5 : metric.radius + 3.5;
                        return (
                          <rect
                            data-part="knockout"
                            data-kr={kr}
                            x={rx - kr}
                            y={ry - kr}
                            width={kr * 2}
                            height={kr * 2}
                            rx={kr}
                            fill={isDark ? '#0F1115' : '#FFFFFF'}
                            pointerEvents="none"
                          />
                        );
                      })()}
                      {(isSel || isRoot || isHov || isDraggingThis) && (
                        <circle data-part="halo" cx={rx} cy={ry} r={metric.radius + 5} fill="none" stroke={isRoot ? (isDark ? '#F59E0B' : '#C27803') : isDark ? '#1072C3' : '#1258DC'}
                          strokeWidth={2} strokeDasharray={isRoot ? '3 2' : undefined} />
                      )}
                      <circle data-part="dot" cx={rx} cy={ry} r={metric.radius} fill={isSel ? style.strokeHex : style.fill} stroke={style.strokeHex} strokeWidth={metric.isHub || isSel ? 2.2 : 1.5} />
                      {metric.crossSourceCount >= 2 && (
                        <text data-part="badge" x={rx} y={ry} textAnchor="middle" dominantBaseline="central" fontSize={10} fontWeight={600} fontFamily="var(--font-sans, sans-serif)"
                          fill={isSel ? (isDark ? '#0F1115' : '#FFFFFF') : style.text}>
                          {metric.crossSourceCount}</text>
                      )}
                      {visibleLabelIds.has(node.id) && (
                        <text data-part="label" x={rx} y={ry + metric.radius + 14} textAnchor="middle" fontSize={isSel || isHov ? 12 : 11} fontWeight={isSel || metric.isHub ? 600 : 500}
                          fill={isDark ? '#F3F5F8' : '#111318'} paintOrder="stroke" stroke={isDark ? '#0F1115' : '#FFFFFF'} strokeWidth={3.5} strokeLinejoin="round">
                          {truncateCompactLabel(node.name, isSel || isHov ? 32 : 18)}</text>
                      )}
                      {showPin && (
                        <g
                          data-part="pin"
                          data-node-pin={node.id}
                          data-pinned={isPinned ? 'true' : 'false'}
                          role="button"
                          tabIndex={0}
                          aria-label={pinLabel}
                          transform={`translate(${(rx + metric.radius + 4).toFixed(1)}, ${(ry - metric.radius - 4).toFixed(1)})`}
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => handleToggleNodePin(e, node.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              handleToggleNodePin(e, node.id);
                            }
                          }}
                          className="cursor-pointer focus:outline-none">
                          <title>{pinLabel}</title>
                          <rect
                            x={-9} y={-9} width={18} height={18} rx={6}
                            fill={isPinned ? (isDark ? '#14233C' : '#EAF2FE') : (isDark ? '#1A1D22' : '#FFFFFF')}
                            stroke={isPinned ? (isDark ? '#1C3E73' : '#BFDBFE') : (isDark ? '#33373D' : '#CFD6E2')}
                            strokeWidth={1}
                          />
                          <path
                            d="M -2.5 -4.2 L 2.5 -4.2 L 2.5 -1.4 L 4 0.8 L -4 0.8 L -2.5 -1.4 Z M 0 0.8 L 0 4.6"
                            fill={isPinned ? (isDark ? '#60A5FA' : '#1258DC') : 'none'}
                            stroke={isPinned ? (isDark ? '#60A5FA' : '#1258DC') : (isDark ? '#9CA0A6' : '#585C64')}
                            strokeWidth={1.25}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </g>
                      )}
                    </g>
                  );
                })}
              </g>
            </svg>

            {rolodexOpen && (
              <aside role="complementary" aria-label={isEn ? 'Graph Evidence Dossier' : '图谱证据详情面板'} data-testid="graph-floating-rolodex" className={ROLODEX_ASIDE_CLS}>
                {renderRolodexBody()}
              </aside>
            )}
          </div>

          <div ref={arrangeContainerRef} className="absolute bottom-[52px] left-4 z-20 inline-flex items-center">
            <div data-testid="graph-zoom-controls" className={ZOOM_BAR_CLS}>
              <button type="button" onClick={() => handleZoomBy(-0.2)} aria-label={isEn ? 'Zoom out' : '缩小画布'} className={ZOOM_BTN_CLS}>−</button>
              <span className="text-[11px] font-medium text-[var(--ink)] px-1.5 min-w-[44px] text-center tabular-nums">{Math.round(zoom * 100)}%</span>
              <button type="button" onClick={() => handleZoomBy(0.2)} aria-label={isEn ? 'Zoom in' : '放大画布'} className={ZOOM_BTN_CLS}>+</button>
              <span className="h-4 w-px bg-[var(--border)]" aria-hidden="true" />
              <button type="button" onClick={handleResetView} aria-label={isEn ? 'Fit and reset graph canvas' : '适配并重置画布'} title={isEn ? 'Fit Canvas' : '适配画布'} className={FIT_BTN_CLS}>
                <Maximize2 className="w-3 h-3" aria-hidden="true" /><span>{isEn ? 'Fit Canvas' : '适配画布'}</span></button>
              {effectiveGraph.nodes.length >= 2 && (
                <>
                  <span className="h-4 w-px bg-[var(--border)]" aria-hidden="true" />
                  <button
                    type="button"
                    data-testid="graph-arrange-trigger"
                    aria-haspopup="menu"
                    aria-expanded={arrangeMenuOpen}
                    onClick={() => setArrangeMenuOpen((v) => !v)}
                    className={`${FIT_BTN_CLS} ${arrangeMenuOpen ? 'bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold' : ''}`}
                  >
                    <LayoutGrid className="w-3 h-3" aria-hidden="true" />
                    <span>{isEn ? 'Arrange graph' : '整理图谱'}</span>
                  </button>
                </>
              )}
            </div>
            {arrangeMenuOpen && effectiveGraph.nodes.length >= 2 && (
              <div role="menu" data-testid="graph-arrange-menu" aria-label={isEn ? 'Arrange graph layout' : '整理图谱方式'} className={ARRANGE_MENU_CLS}>
                <button type="button" role="menuitem" data-testid="graph-arrange-relation" onClick={() => handleArrangeGraph('relation')} className={ARRANGE_ITEM_CLS}>
                  <Network className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />
                  <span className="min-w-0 flex flex-col">
                    <span className="text-[12.5px] font-medium text-[var(--ink)] leading-snug">{isEn ? 'By relation' : '按关系整理'}</span>
                    <span className="text-[11px] text-[var(--ink-secondary)] leading-snug">{isEn ? 'Group connected entities together' : '有关联的实体排在一起'}</span>
                  </span>
                </button>
                <button type="button" role="menuitem" data-testid="graph-arrange-category" onClick={() => handleArrangeGraph('category')} className={ARRANGE_ITEM_CLS}>
                  <Columns3 className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />
                  <span className="min-w-0 flex flex-col">
                    <span className="text-[12.5px] font-medium text-[var(--ink)] leading-snug">{isEn ? 'By category' : '按类别分栏'}</span>
                    <span className="text-[11px] text-[var(--ink-secondary)] leading-snug">{isEn ? 'Arrange same-type entities in columns' : '同一类实体排成一栏'}</span>
                  </span>
                </button>
                <div className="my-1 border-t border-[var(--border-subtle)]" />
                <button type="button" role="menuitem" data-testid="graph-arrange-reset" onClick={handleResetInitialLayout} className={ARRANGE_ITEM_CLS}>
                  <RotateCcw className="w-3.5 h-3.5 mt-0.5 shrink-0 text-[var(--ink-secondary)]" aria-hidden="true" />
                  <span className="min-w-0 flex flex-col">
                    <span className="text-[12.5px] font-medium text-[var(--ink)] leading-snug">{isEn ? 'Reset initial layout' : '恢复最初排布'}</span>
                    <span className="text-[11px] text-[var(--ink-secondary)] leading-snug">{isEn ? 'Clear custom positions and pins' : '清除手动摆放与图钉固定'}</span>
                  </span>
                </button>
                {isFilteredView && (
                  <p data-testid="graph-arrange-filter-note" className="mt-1 px-2.5 py-1.5 border-t border-[var(--border-subtle)] text-[11px] text-[var(--ink-secondary)] leading-snug">
                    {isEn ? 'Arranges the entire graph, including currently hidden entities.' : '会整理整张图谱，包括当前没有显示的实体'}
                  </p>
                )}
              </div>
            )}
          </div>

          {(layoutSaveError || layoutToast) && (
            <div role="status" data-testid={layoutSaveError ? 'graph-layout-save-error' : 'graph-layout-toast'} className={TOAST_CLS}>
              <span className="truncate">{layoutSaveError ? (isEn ? 'Positions not saved yet' : '位置还没有保存') : layoutToast?.text}</span>
              {layoutSaveError && onRetrySaveLayout && (
                <button type="button" data-testid="graph-layout-retry-btn" onClick={onRetrySaveLayout} className={TOAST_ACTION_CLS}>
                  {isEn ? 'Retry' : '重试'}
                </button>
              )}
              {!layoutSaveError && layoutToast?.canUndo && undoSnapshot && (
                <button type="button" data-testid="graph-layout-undo-btn" onClick={handleUndoLayout} className={TOAST_ACTION_CLS}>
                  <Undo2 className="w-3 h-3" aria-hidden="true" />
                  <span>{isEn ? 'Undo' : '撤销'}</span>
                </button>
              )}
              {!layoutSaveError && (
                <button type="button" aria-label={isEn ? 'Dismiss notice' : '关闭提示'} onClick={() => setLayoutToast(null)}
                  className="h-5 w-5 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] cursor-pointer shrink-0">
                  <X className="w-3 h-3" aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          <div role="group" aria-label={isEn ? 'Graph visual highlight legend' : '图谱视觉高亮图例'}
            className="h-[40px] shrink-0 border-t border-[var(--border)] bg-[var(--bg)] px-4 flex items-center justify-between gap-2 overflow-x-auto no-scrollbar">
            <div className="flex items-center gap-1 shrink-0">{(['document', 'audio', 'image', 'video'] as SourceModality[]).map((mod) => {
                const active = canvasFilter?.kind === 'modality' && canvasFilter.modality === mod;
                return (
                  <button key={mod} type="button" aria-pressed={active} onClick={() => onChangeCanvasFilter(active ? null : { kind: 'modality', modality: mod })} className={legendBtnCls(active)}>
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: modalityHex[mod] }} aria-hidden="true" />
                    <span>{getModalityLabel(mod, locale)}</span></button>
                );
              })}
              <span className="h-3.5 w-px bg-[var(--border)] mx-1" aria-hidden="true" />
              <button type="button" aria-label={isEn ? 'Observed' : '观测边'} aria-pressed={obsActive}
                onClick={() => onChangeCanvasFilter(obsActive ? null : { kind: 'edgeNature', nature: 'observed' })} className={legendBtnCls(obsActive)}>
                <span className="w-4 h-0.5 bg-[var(--ink-secondary)]" aria-hidden="true" /><span>{isEn ? 'Observed' : '观测边'}</span></button>
              <button type="button" aria-label={isEn ? 'Tension' : '张力 / 假设'} aria-pressed={tensionActive}
                onClick={() => onChangeCanvasFilter(tensionActive ? null : { kind: 'edgeNature', nature: 'hypothesis' })} className={legendBtnCls(tensionActive, true)}>
                <span className="w-4 border-t-2 border-dashed border-[var(--tension)]" aria-hidden="true" /><span>{isEn ? 'Tension' : '张力 / 假设'}</span></button>
            </div>
            <span className="hidden sm:inline text-[11px] text-[var(--ink-faint)] tabular-nums whitespace-nowrap">{countText}</span>
          </div>
        </>
      )}
    </div>
  );
}
