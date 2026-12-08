import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FolderSync,
  Image as ImageIcon,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import {
  ENTITY_COLOR_STYLES,
  type DataSlice,
  type EdgeNature,
  type GraphCanvasFilter,
  type ProjectSource,
  type SourceModality,
} from '../domain/data';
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
import { MODALITY_BAR_STYLE } from './SliceDistributionChart';

export interface GraphStudioStageProps {
  projectId?: string;
  activeArtifactId?: string | null;
  graph: DerivedKnowledgeGraph;
  sources: ProjectSource[];
  slices: DataSlice[];
  selectedItemId: string | null;
  canvasFilter: GraphCanvasFilter | null;
  exportTitle: string;
  exportMarkdown: string;
  onSelectGraphItem: (id: string) => void;
  onChangeCanvasFilter: (next: GraphCanvasFilter | null) => void;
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
// The server packs its outer node columns slightly closer to the canvas edges.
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
      const x = node.layoutX;
      coords.set(node.id, {
        x: x >= SERVER_LAYOUT_MIN_X && x <= SERVER_LAYOUT_MAX_X
          ? x
          : clampCoord(x, CANVAS_MIN_X, CANVAS_MAX_X),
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

  if (unplaced.length === 0) {
    return coords;
  }

  const placedList = Array.from(coords.values());
  const totalSlotsNeeded = nodes.length + 4;
  const cols = Math.max(3, Math.min(4, Math.ceil(Math.sqrt(totalSlotsNeeded))));
  const rows = Math.max(4, Math.ceil(totalSlotsNeeded / cols));

  const candidateSlots: Array<{ x: number; y: number }> = [];
  for (let r = 0; r < rows; r++) {
    const y =
      rows === 1 ? 250 : Math.round(88 + (r / (rows - 1)) * (424 - 88));
    for (let c = 0; c < cols; c++) {
      const x =
        cols === 1 ? 470 : Math.round(148 + (c / (cols - 1)) * (792 - 148));
      candidateSlots.push({
        x: clampCoord(x, CANVAS_MIN_X, CANVAS_MAX_X),
        y: clampCoord(y, CANVAS_MIN_Y, CANVAS_MAX_Y),
      });
    }
  }

  const collidesWithPlaced = (pt: { x: number; y: number }) =>
    placedList.some(
      (p) => Math.abs(pt.x - p.x) < 190 && Math.abs(pt.y - p.y) < 66,
    );

  for (let i = 0; i < unplaced.length; i++) {
    const freeSlot = candidateSlots.find((slot) => !collidesWithPlaced(slot));
    let chosen: { x: number; y: number };
    if (freeSlot) {
      chosen = freeSlot;
    } else {
      let bestSlot = candidateSlots[i % candidateSlots.length]!;
      let bestClearance = -1;
      for (const slot of candidateSlots) {
        const minClearance = placedList.reduce((acc, p) => {
          const normDist = Math.hypot((slot.x - p.x) / 190, (slot.y - p.y) / 66);
          return Math.min(acc, normDist);
        }, Infinity);
        if (minClearance > bestClearance) {
          bestClearance = minClearance;
          bestSlot = slot;
        }
      }
      chosen = bestSlot;
    }
    coords.set(unplaced[i]!.id, chosen);
    placedList.push(chosen);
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
  if (raw === 'observed' || raw === 'confirmed') {
    return 'observed';
  }
  if (raw === 'tension') {
    return 'tension';
  }
  if (raw === 'hypothesis') {
    return 'hypothesis';
  }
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

const EDGE_NATURE_LABEL_ZH: Record<'Observed' | 'Tension' | 'Hypothesis', string> = {
  Observed: '已观测',
  Tension: '张力',
  Hypothesis: '假设',
};

const MODALITY_HEX: Record<SourceModality, string> = {
  document: '#007AFF',
  audio: '#FF9500',
  image: '#34C759',
  video: '#30B0C7',
};

const MODALITY_ORDER: ReadonlyArray<SourceModality> = [
  'document',
  'audio',
  'image',
  'video',
];

function compactEntityName(name: string): string {
  return name
    .replace(/^Post-Repair\s+/i, '')
    .replace(/^Work Order\s+/i, '')
    .replace(/^Wall Relay Cabinet\s+/i, '')
    .replace(/^Resident\s+/i, '')
    .trim();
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
  onSelectGraphItem,
  onChangeCanvasFilter,
  onOpenGoogleDrive,
  onBuildKnowledgeGraph,
  buildingGraph = false,
  buildGraphError = null,
  buildGraphNotice = null,
}: GraphStudioStageProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const sourceMap = useMemo(
    () => new Map(sources.map((s) => [s.id, s])),
    [sources],
  );
  const sliceMap = useMemo(
    () => new Map(slices.map((sl) => [sl.id, sl])),
    [slices],
  );

  const [expandedDossierSliceId, setExpandedDossierSliceId] = useState<
    string | null
  >(null);
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>(
    () => Object.create(null) as Record<string, boolean>,
  );
  const [copiedMd, setCopiedMd] = useState(false);

  const player = useMediaSegmentPlayer({ projectId });

  const tensionEdges = useMemo(
    () => graph.edges.filter((e) => isTensionOrHypothesis(e)),
    [graph.edges],
  );

  const coords = useMemo(
    () => resolveGraphNodeCoords(graph.nodes),
    [graph.nodes],
  );

  const effectiveSelectedId =
    selectedItemId &&
    (graph.nodes.some((n) => n.id === selectedItemId) ||
      graph.edges.some((e) => e.id === selectedItemId))
      ? selectedItemId
      : (tensionEdges[0]?.id ?? graph.edges[0]?.id ?? graph.nodes[0]?.id ?? null);

  const selectedNode =
    graph.nodes.find((n) => n.id === effectiveSelectedId) ?? null;
  const selectedEdge =
    graph.edges.find((e) => e.id === effectiveSelectedId) ?? null;

  const connectedEdgesForSelectedNode = useMemo(() => {
    if (!selectedNode) return [];
    return graph.edges.filter(
      (e) => e.fromNodeId === selectedNode.id || e.toNodeId === selectedNode.id,
    );
  }, [graph.edges, selectedNode]);

  // Active neighborhood for subtle focus spotlighting (protects attention without hiding structure)
  const activeNeighborNodeIds = useMemo(() => {
    const set = new Set<string>();
    if (selectedEdge) {
      set.add(selectedEdge.fromNodeId);
      set.add(selectedEdge.toNodeId);
    } else if (selectedNode) {
      set.add(selectedNode.id);
      for (const e of connectedEdgesForSelectedNode) {
        set.add(e.fromNodeId);
        set.add(e.toNodeId);
      }
    }
    return set;
  }, [selectedEdge, selectedNode, connectedEdgesForSelectedNode]);

  // Interactive legend highlight matching sets
  const { highlightedNodeIds, highlightedEdgeIds, activeHighlightLabel } =
    useMemo(() => {
      if (!canvasFilter) {
        return {
          highlightedNodeIds: null as Set<string> | null,
          highlightedEdgeIds: null as Set<string> | null,
          activeHighlightLabel: null as string | null,
        };
      }

      if (canvasFilter.kind === 'modality') {
        const targetMod = canvasFilter.modality;
        const nSet = new Set(
          graph.nodes
            .filter((n) => n.modalities.includes(targetMod))
            .map((n) => n.id),
        );
        const eSet = new Set(
          graph.edges
            .filter((e) =>
              e.sourceIds.some(
                (sid) => sourceMap.get(sid)?.modality === targetMod,
              ),
            )
            .map((e) => e.id),
        );
        return {
          highlightedNodeIds: nSet,
          highlightedEdgeIds: eSet,
          activeHighlightLabel: getModalityLabel(targetMod, locale),
        };
      }

      if (canvasFilter.kind === 'entityType') {
        const nSet = new Set(
          graph.nodes
            .filter((n) => n.entityTypeId === canvasFilter.entityTypeId)
            .map((n) => n.id),
        );
        const eSet = new Set(
          graph.edges
            .filter((e) => nSet.has(e.fromNodeId) || nSet.has(e.toNodeId))
            .map((e) => e.id),
        );
        return {
          highlightedNodeIds: nSet,
          highlightedEdgeIds: eSet,
          activeHighlightLabel: isEn ? 'Entity Type' : '实体类型',
        };
      }

      const wantHypothesis = canvasFilter.nature === 'hypothesis';
      const matchingEdges = graph.edges.filter(
        (e) => isTensionOrHypothesis(e) === wantHypothesis,
      );
      const eSet = new Set(matchingEdges.map((e) => e.id));
      const nSet = new Set<string>();
      for (const e of matchingEdges) {
        nSet.add(e.fromNodeId);
        nSet.add(e.toNodeId);
      }
      return {
        highlightedNodeIds: nSet,
        highlightedEdgeIds: eSet,
        activeHighlightLabel: wantHypothesis
          ? isEn
            ? 'Tension / Hypothesis'
            : '张力 / 假设'
          : isEn
            ? 'Observed'
            : '已观测',
      };
    }, [canvasFilter, graph.edges, graph.nodes, sourceMap, locale, isEn]);

  useEffect(() => {
    setExpandedDossierSliceId(null);
    player.stop();
  }, [effectiveSelectedId, player.stop]);

  const formatTime = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const renderHighlightedQuote = (quote: string, span?: string) => {
    if (!span) return <>“{quote}”</>;
    const idx = quote.indexOf(span);
    if (idx < 0) return <>“{quote}”</>;
    return (
      <>
        “{quote.slice(0, idx)}
        <mark className="bg-[var(--accent)]/15 text-[var(--ink)] px-1 rounded-xs">
          {span}
        </mark>
        {quote.slice(idx + span.length)}”
      </>
    );
  };

  const handleToggleModalityFilter = (modality: SourceModality) => {
    onChangeCanvasFilter(
      canvasFilter?.kind === 'modality' && canvasFilter.modality === modality
        ? null
        : { kind: 'modality', modality },
    );
  };

  const handleToggleEdgeNatureFilter = (nature: 'observed' | 'hypothesis') => {
    onChangeCanvasFilter(
      canvasFilter?.kind === 'edgeNature' && canvasFilter.nature === nature
        ? null
        : { kind: 'edgeNature', nature },
    );
  };

  const handleCopyMarkdown = async () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(exportMarkdown);
      } catch {
        // Ignore clipboard permission errors in sandboxed iframes
      }
    }
    setCopiedMd(true);
    if (typeof window !== 'undefined') {
      window.setTimeout(() => setCopiedMd(false), 1800);
    }
  };

  const handleDownloadMarkdown = () => {
    const slug = (exportTitle || 'fieldnotes-graph')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    void downloadArtifactMarkdown(
      projectId ?? '',
      activeArtifactId,
      exportMarkdown,
      `${slug}.md`,
    );
  };

  const handleTrackClickSeek = (
    e: React.MouseEvent<HTMLElement>,
    sl: DataSlice,
    src: ProjectSource | undefined,
    range: [number, number],
  ) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!(rect.width > 0)) return;
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const targetSec = range[0] + ratio * (range[1] - range[0]);
    player.seekSlice(sl, src, targetSec);
  };

  // Self-contained inline multimodal evidence row (clean vertical reading axis)
  const renderCompactSliceCard = (sl: DataSlice) => {
    const src = sourceMap.get(sl.sourceId);
    const mod: SourceModality = src?.modality ?? 'document';
    const sliceMediaUrl = player.getSliceMediaUrl(src);
    const isAudio = mod === 'audio' && Boolean(sl.audioRangeSec);
    const isVideo = mod === 'video' && Boolean(sl.videoRangeSec);
    const resolvedImageUrl = src
      ? src.imageUrl || (mod === 'image' ? sliceMediaUrl : null)
      : null;
    const isImage = mod === 'image' && Boolean(resolvedImageUrl);
    const isPlaying = player.isSlicePlaying(sl.id);
    const isActiveSlice = player.activeSliceId === sl.id;
    const isExp = expandedDossierSliceId === sl.id;
    const clipRange = sl.audioRangeSec ?? sl.videoRangeSec;
    const displaySec = isActiveSlice
      ? player.currentTime
      : (clipRange?.[0] ?? 0);
    const progressPct = isActiveSlice ? player.progressPct : 0;
    const region =
      isImage && src && sl.regionId
        ? (src.regions?.find((r) => r.id === sl.regionId) ?? null)
        : null;

    return (
      <div
        key={sl.id}
        className={`rounded-2xl border transition-all px-3.5 py-2.5 ${
          isExp
            ? 'bg-[var(--surface-solid)] border-[var(--accent)]/35 shadow-xs'
            : 'bg-[var(--surface-solid)]/65 border-[var(--border)] hover:bg-[var(--surface-solid)]'
        }`}
      >
        <button
          type="button"
          aria-expanded={isExp}
          onClick={() => setExpandedDossierSliceId(isExp ? null : sl.id)}
          className="w-full flex items-center justify-between gap-2.5 text-left cursor-pointer group"
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex items-center gap-2 min-w-0">
              <span
                aria-hidden="true"
                className={`w-2 h-2 rounded-full shrink-0 ${MODALITY_BAR_STYLE[mod].fillClass}`}
              />
              <p className="text-[13px] font-medium text-[var(--ink)] group-hover:text-[var(--accent)] transition-colors truncate">
                {sl.headline}
              </p>
            </div>
            <p className="text-[11px] text-[var(--ink-muted)] pl-4 truncate">
              {formatSliceSpotForLocale(sl, src, locale)}
            </p>
          </div>

          <span className="text-[var(--ink-muted)] opacity-55 group-hover:opacity-100 shrink-0">
            {isExp ? (
              <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </span>
        </button>

        <div className="fn-accordion" data-open={isExp ? 'true' : 'false'}>
          <div className="fn-accordion-inner">
            <div className="pt-2.5 mt-2 border-t border-[var(--border)] space-y-2">
              {(isImage || (isVideo && (sliceMediaUrl || src?.imageUrl))) &&
                src && (
                  <div className="relative rounded-xl overflow-hidden bg-[#1D1D1F] max-h-[120px]">
                    {isVideo && sliceMediaUrl ? (
                      <video
                        ref={player.getMediaRefCallback(sl.id)}
                        src={sliceMediaUrl}
                        poster={src.imageUrl ?? undefined}
                        playsInline
                        preload={isExp || isActiveSlice ? 'metadata' : 'none'}
                        onError={() =>
                          player.markMediaElementError(src.id, sl, src)
                        }
                        className="w-full max-h-[120px] object-cover block"
                        data-testid={`graph-video-${sl.id}`}
                      />
                    ) : !(
                        Object.prototype.hasOwnProperty.call(
                          failedImages,
                          src.id,
                        ) && Boolean(failedImages[src.id])
                      ) &&
                      (resolvedImageUrl || src.imageUrl) ? (
                      <img
                        src={resolvedImageUrl || src.imageUrl || undefined}
                        alt={src.title}
                        referrerPolicy="no-referrer"
                        onError={() =>
                          setFailedImages((prev) => {
                            const next: Record<string, boolean> = Object.assign(
                              Object.create(null) as Record<string, boolean>,
                              prev,
                            );
                            next[src.id] = true;
                            return next;
                          })
                        }
                        className="w-full max-h-[120px] object-cover block"
                      />
                    ) : (
                      <div className="h-[80px] flex items-center justify-center text-white/70">
                        <ImageIcon className="w-5 h-5" aria-hidden="true" />
                      </div>
                    )}
                    {region && (
                      <div
                        aria-hidden="true"
                        style={{
                          left: `${region.x}%`,
                          top: `${region.y}%`,
                          width: `${region.w}%`,
                          height: `${region.h}%`,
                        }}
                        className="absolute rounded-md border-2 border-[#0A84FF] bg-[#0A84FF]/20 pointer-events-none"
                      />
                    )}
                    {isVideo && (
                      <span className="absolute top-1.5 left-1.5 font-mono text-[10.5px] font-medium px-2 py-0.5 rounded-full bg-black/70 backdrop-blur-xs text-white tabular-nums pointer-events-none">
                        {isPlaying && clipRange
                          ? `${formatTime(displaySec)} / ${formatTime(clipRange[1])}`
                          : sl.locator}
                      </span>
                    )}
                  </div>
                )}

              {isAudio && clipRange && (
                <div className="flex items-center gap-2.5 rounded-xl bg-[var(--subtle)] px-2.5 py-2">
                  {sliceMediaUrl && (
                    <audio
                      ref={player.getMediaRefCallback(sl.id)}
                      src={sliceMediaUrl}
                      preload={isExp || isActiveSlice ? 'metadata' : 'none'}
                      onError={() =>
                        src && player.markMediaElementError(src.id, sl, src)
                      }
                      className="sr-only"
                      data-testid={`graph-audio-${sl.id}`}
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => player.toggleSlice(sl, src)}
                    aria-label={
                      isEn
                        ? `${isPlaying ? 'Pause' : 'Play'} audio clip`
                        : `${isPlaying ? '暂停' : '播放'}音频片段`
                    }
                    className="h-6 w-6 rounded-full bg-[var(--accent)] text-white inline-flex items-center justify-center shrink-0 cursor-pointer"
                  >
                    {isPlaying ? (
                      <Pause className="w-3 h-3" aria-hidden="true" />
                    ) : (
                      <Play className="w-3 h-3 ml-0.5" aria-hidden="true" />
                    )}
                  </button>
                  <div
                    role="slider"
                    aria-label={isEn ? 'Seek audio clip' : '拖动音频片段进度'}
                    aria-valuemin={clipRange[0]}
                    aria-valuemax={clipRange[1]}
                    aria-valuenow={Math.round(displaySec)}
                    tabIndex={0}
                    onClick={(e) => handleTrackClickSeek(e, sl, src, clipRange)}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowRight') {
                        player.seekSlice(sl, src, displaySec + 1);
                      } else if (e.key === 'ArrowLeft') {
                        player.seekSlice(sl, src, displaySec - 1);
                      }
                    }}
                    className="flex-1 flex items-center gap-0.5 h-5 cursor-pointer"
                  >
                    {(
                      src?.waveform ?? [
                        34, 60, 44, 78, 52, 68, 84, 42, 62, 74, 48, 58, 70, 40,
                        56, 46,
                      ]
                    ).map((amp, idx, arr) => {
                      const lit =
                        isActiveSlice &&
                        ((idx + 1) / arr.length) * 100 <= progressPct;
                      return (
                        <span
                          key={idx}
                          style={{ height: `${Math.max(22, amp)}%` }}
                          className={`flex-1 rounded-full transition-colors ${
                            lit
                              ? 'bg-[var(--accent)]'
                              : 'bg-[var(--ink-muted)]/30'
                          }`}
                        />
                      );
                    })}
                  </div>
                  <span className="font-mono text-[10.5px] tabular-nums text-[var(--ink-muted)] shrink-0">
                    {formatTime(displaySec)}/{formatTime(clipRange[1])}
                  </span>
                </div>
              )}

              {isVideo && clipRange && (
                <div className="flex items-center gap-2.5 rounded-xl bg-[var(--subtle)] px-2.5 py-1.5">
                  <button
                    type="button"
                    onClick={() => player.toggleSlice(sl, src)}
                    aria-label={
                      isEn
                        ? `${isPlaying ? 'Pause' : 'Play'} video clip`
                        : `${isPlaying ? '暂停' : '播放'}视频片段`
                    }
                    className="h-6 w-6 rounded-full bg-[var(--accent)] text-white inline-flex items-center justify-center shrink-0 cursor-pointer"
                  >
                    {isPlaying ? (
                      <Pause className="w-3 h-3" aria-hidden="true" />
                    ) : (
                      <Play className="w-3 h-3 ml-0.5" aria-hidden="true" />
                    )}
                  </button>
                  <div
                    role="slider"
                    aria-label={isEn ? 'Seek video clip' : '拖动视频片段进度'}
                    aria-valuemin={clipRange[0]}
                    aria-valuemax={clipRange[1]}
                    aria-valuenow={Math.round(displaySec)}
                    tabIndex={0}
                    onClick={(e) => handleTrackClickSeek(e, sl, src, clipRange)}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowRight') {
                        player.seekSlice(sl, src, displaySec + 1);
                      } else if (e.key === 'ArrowLeft') {
                        player.seekSlice(sl, src, displaySec - 1);
                      }
                    }}
                    className="flex-1 h-1.5 rounded-full bg-[var(--bg)] overflow-hidden cursor-pointer"
                  >
                    <div
                      style={{ width: `${progressPct}%` }}
                      className="h-full rounded-full bg-[var(--accent)] transition-all duration-150"
                    />
                  </div>
                  <span className="font-mono text-[10.5px] tabular-nums text-[var(--ink-muted)] shrink-0">
                    {formatTime(displaySec)}/{formatTime(clipRange[1])}
                  </span>
                </div>
              )}

              <div className="space-y-1.5 text-[12px]">
                {sl.rawQuote && (
                  <blockquote className="leading-relaxed text-[var(--ink)]">
                    {renderHighlightedQuote(sl.rawQuote, sl.highlightSpan)}
                  </blockquote>
                )}
                <p className="text-[var(--ink-muted)] leading-snug">
                  {sl.boundary}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const selectedEdgeSlices: DataSlice[] = selectedEdge
    ? selectedEdge.sliceIds
        .map((id) => sliceMap.get(id))
        .filter((s): s is DataSlice => Boolean(s))
    : [];

  const selectedNodeSlices: DataSlice[] = selectedNode
    ? selectedNode.sliceIds
        .map((id) => sliceMap.get(id))
        .filter((s): s is DataSlice => Boolean(s))
    : [];

  return (
    <div className="space-y-4 pb-28 md:pb-24">
      {/* 1. Calm Header + Tactile Liquid Glass Export Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="text-[28px] md:text-[32px] font-semibold tracking-[-0.035em] leading-none text-[var(--ink)]">
            {isEn ? 'Knowledge Graph' : '知识图谱'}
          </h1>
          <span className="text-[13px] text-[var(--ink-muted)] tabular-nums">
            {isEn
              ? `${graph.nodes.length} ${graph.nodes.length === 1 ? 'entity' : 'entities'} · ${graph.edges.length} ${graph.edges.length === 1 ? 'relation' : 'relations'}`
              : `${graph.nodes.length} 个实体 · ${graph.edges.length} 条关联`}
            {tensionEdges.length > 0 && (
              <span className="text-[#B45309] dark:text-[#FBBF24] font-medium">
                {' '}
                ·{' '}
                {isEn
                  ? `${tensionEdges.length} ${tensionEdges.length === 1 ? 'tension' : 'tensions'}`
                  : `${tensionEdges.length} 处张力`}
              </span>
            )}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="build-kg-toolbar-btn"
            onClick={() => void onBuildKnowledgeGraph?.('full')}
            disabled={buildingGraph}
            className="lg-btn min-h-[32px] px-3.5 rounded-full disabled:opacity-50 text-[var(--accent)] text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
          >
            {buildingGraph ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : graph.nodes.length === 0 ? (
              <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>
              {buildingGraph
                ? isEn
                  ? 'Building…'
                  : '构建中…'
                : graph.nodes.length === 0
                  ? isEn
                    ? 'Build Graph'
                    : '构建知识图谱'
                  : isEn
                    ? 'Rebuild Graph'
                    : '重建图谱'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => void handleCopyMarkdown()}
            disabled={graph.nodes.length === 0}
            className="lg-btn min-h-[32px] px-3.5 rounded-full disabled:opacity-40 text-[var(--ink)] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
          >
            {copiedMd ? (
              <Check
                className="w-3.5 h-3.5 text-[#34C759]"
                aria-hidden="true"
              />
            ) : (
              <Copy
                className="w-3.5 h-3.5 text-[var(--ink-muted)]"
                aria-hidden="true"
              />
            )}
            <span>{copiedMd ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy MD' : '复制 MD')}</span>
          </button>

          {onOpenGoogleDrive && (
            <button
              type="button"
              data-testid="studio-save-drive-btn"
              onClick={onOpenGoogleDrive}
              disabled={graph.nodes.length === 0}
              className="lg-btn min-h-[32px] px-3.5 rounded-full disabled:opacity-40 text-[var(--ink)] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <FolderSync
                className="w-3.5 h-3.5 text-[var(--accent)]"
                aria-hidden="true"
              />
              <span>{isEn ? 'Save to Drive' : '存入 Drive'}</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleDownloadMarkdown}
            disabled={graph.nodes.length === 0}
            aria-label={isEn ? 'Download Markdown brief' : '下载 Markdown 摘要'}
            title={isEn ? 'Download Markdown' : '下载 Markdown'}
            className="lg-btn min-h-[32px] w-[32px] rounded-full text-[var(--ink-muted)] hover:text-[var(--ink)] disabled:opacity-40 inline-flex items-center justify-center cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {graph.nodes.length > 0 && buildGraphError && (
        <div
          role="alert"
          data-testid="build-kg-error"
          className="rounded-2xl border border-[#FF3B30]/30 bg-[#FF3B30]/10 px-4 py-2.5 text-[12.5px] text-[#FF3B30] dark:text-[#FF453A]"
        >
          {buildGraphError}
        </div>
      )}

      {graph.nodes.length > 0 && buildGraphNotice && !buildGraphError && (
        <div
          role="status"
          data-testid="build-kg-notice"
          className="rounded-2xl border border-[var(--border)] bg-[var(--surface-solid)]/80 px-4 py-2.5 text-[12.5px] text-[var(--ink-secondary)]"
        >
          {buildGraphNotice}
        </div>
      )}

      {/* 2. Equal-Height Spatial Graph + Self-Contained Evidence Dossier */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 lg:items-stretch lg:h-[clamp(560px,calc(100dvh-195px),740px)]">
        {/* Left: Panoramic Spatial Canvas (zero top header clutter) */}
        <article className="lg:col-span-8 lg-card rounded-[24px] overflow-hidden flex flex-col lg:h-full">
          {graph.nodes.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center p-10 sm:p-12 text-center space-y-4">
              <div className="space-y-1.5 max-w-md">
                <p className="text-[14px] font-medium text-[var(--ink)]">
                  {isEn
                    ? 'No entities match the current slice scope and ontology lens.'
                    : '当前切片筛选范围与透镜下暂无实体。'}
                </p>
                <p className="text-[12.5px] text-[var(--ink-muted)] leading-relaxed">
                  {isEn
                    ? 'Extract canonical entities, relations, and cross-source tensions directly from your curated slices.'
                    : '基于当前已整理的跨素材切片，一键抽取规范实体、关联关系与跨源张力。'}
                </p>
              </div>

              <button
                type="button"
                data-testid="build-kg-empty-btn"
                disabled={buildingGraph}
                onClick={() => void onBuildKnowledgeGraph?.('full')}
                className="min-h-[40px] px-5 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-55 text-white text-[13.5px] font-semibold shadow-sm inline-flex items-center gap-2 cursor-pointer transition-all"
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

              {buildGraphError && (
                <p
                  role="alert"
                  data-testid="build-kg-error"
                  className="max-w-md rounded-xl border border-[#FF3B30]/30 bg-[#FF3B30]/10 px-3.5 py-2 text-[12px] text-[#FF3B30] dark:text-[#FF453A]"
                >
                  {buildGraphError}
                </p>
              )}

              {buildGraphNotice && !buildGraphError && (
                <p
                  role="status"
                  data-testid="build-kg-notice"
                  className="max-w-md rounded-xl border border-[var(--border)] bg-[var(--surface-solid)]/80 px-3.5 py-2 text-[12px] text-[var(--ink-secondary)]"
                >
                  {buildGraphNotice}
                </p>
              )}
            </div>
          ) : (
            <>
              <div className="relative flex-1 min-h-[380px] lg:min-h-0 flex items-center justify-center studio-dot-grid overflow-x-auto p-3">
                {activeHighlightLabel && (
                  <button
                    type="button"
                    onClick={() => onChangeCanvasFilter(null)}
                    className="lg-btn absolute top-3.5 right-3.5 z-10 inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[var(--accent)] text-[11.5px] font-semibold cursor-pointer"
                  >
                    <span>{activeHighlightLabel}</span>
                    <X className="w-3 h-3" aria-hidden="true" />
                  </button>
                )}

                <svg
                  role="group"
                  aria-label={isEn ? 'Interactive knowledge graph canvas' : '交互式知识图谱画布'}
                  viewBox="0 0 940 500"
                  preserveAspectRatio="xMidYMid meet"
                  className="block w-full h-full min-w-[600px] overflow-visible"
                >
                  <defs>
                    <filter
                      id="kg-glass-shadow"
                      x="-12%"
                      y="-12%"
                      width="124%"
                      height="132%"
                    >
                      <feDropShadow
                        dx="0"
                        dy="5"
                        stdDeviation="7"
                        floodColor="#0F172A"
                        floodOpacity="0.065"
                      />
                      <feDropShadow
                        dx="0"
                        dy="1"
                        stdDeviation="1.5"
                        floodColor="#0F172A"
                        floodOpacity="0.04"
                      />
                    </filter>
                    <marker
                      id="kg-arrow-muted"
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="5.5"
                      markerHeight="5.5"
                      orient="auto-start-reverse"
                    >
                      <path
                        d="M0 1.5 9.5 5 0 8.5z"
                        className="fill-[#94A3B8] dark:fill-[#64748B]"
                      />
                    </marker>
                    <marker
                      id="kg-arrow-selected"
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path
                        d="M0 1 10 5 0 9z"
                        className="fill-[#007AFF] dark:fill-[#0A84FF]"
                      />
                    </marker>
                    <marker
                      id="kg-arrow-tension"
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M0 1 10 5 0 9z" fill="#F59E0B" />
                    </marker>
                  </defs>

                  {graph.edges.map((edge) => {
                    const p1 = coords.get(edge.fromNodeId);
                    const p2 = coords.get(edge.toNodeId);
                    if (!p1 || !p2) return null;
                    const dx = p2.x - p1.x;
                    const dy = p2.y - p1.y;
                    const scaleStart =
                      1 /
                      Math.max(Math.abs(dx) / 95, Math.abs(dy) / 34, 0.001);
                    const scaleEnd =
                      1 /
                      Math.max(Math.abs(dx) / 100, Math.abs(dy) / 39, 0.001);
                    const sx = p1.x + dx * scaleStart;
                    const sy = p1.y + dy * scaleStart;
                    const ex = p2.x - dx * scaleEnd;
                    const ey = p2.y - dy * scaleEnd;
                    const mx = (sx + ex) / 2;
                    const my = (sy + ey) / 2;
                    const labelText =
                      edge.relationLabel.length > 16
                        ? `${edge.relationLabel.slice(0, 15)}…`
                        : edge.relationLabel;
                    const visualUnits = Array.from(labelText).reduce(
                      (acc, ch) =>
                        acc + (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 1.85 : 1),
                      0,
                    );
                    const pillW = Math.max(
                      76,
                      Math.round(visualUnits * 6.4 + 22),
                    );
                    const isSelected = effectiveSelectedId === edge.id;
                    const isConnectedToSelectedNode =
                      selectedNode !== null &&
                      (edge.fromNodeId === selectedNode.id ||
                        edge.toNodeId === selectedNode.id);
                    const resolvedNature = resolveEdgeNature(edge);
                    const isTension =
                      resolvedNature === 'tension' ||
                      resolvedNature === 'hypothesis';
                    const isFilterDimmed =
                      highlightedEdgeIds !== null &&
                      !highlightedEdgeIds.has(edge.id);

                    const edgeOpacity = isFilterDimmed
                      ? 0.14
                      : highlightedEdgeIds !== null || isSelected || isConnectedToSelectedNode
                        ? 1
                        : isTension
                          ? 0.9
                          : 0.62;

                    return (
                      <g
                        key={edge.id}
                        data-edge-id={edge.id}
                        data-edge-nature={resolvedNature}
                        role="button"
                        tabIndex={0}
                        aria-label={
                          isEn
                            ? `Relation ${edge.fromName} ${edge.relationLabel} ${edge.toName}`
                            : `关系 ${edge.fromName} ${edge.relationLabel} ${edge.toName}`
                        }
                        onClick={() => onSelectGraphItem(edge.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectGraphItem(edge.id);
                          }
                        }}
                        style={{
                          opacity: edgeOpacity,
                          transition: 'opacity 200ms ease',
                        }}
                        className="cursor-pointer outline-none"
                      >
                        <line
                          x1={sx}
                          y1={sy}
                          x2={ex}
                          y2={ey}
                          stroke="transparent"
                          strokeWidth={24}
                        />
                        <line
                          x1={sx}
                          y1={sy}
                          x2={ex}
                          y2={ey}
                          strokeDasharray={isTension ? '5 4' : undefined}
                          strokeWidth={
                            isSelected ? 2.6 : isTension ? 1.9 : 1.45
                          }
                          className={
                            isTension
                              ? 'stroke-[#F59E0B]'
                              : isSelected || isConnectedToSelectedNode
                                ? 'stroke-[#007AFF] dark:stroke-[#0A84FF]'
                                : 'stroke-[#94A3B8] dark:stroke-[#64748B]'
                          }
                          markerEnd={
                            isTension
                              ? 'url(#kg-arrow-tension)'
                              : isSelected || isConnectedToSelectedNode
                                ? 'url(#kg-arrow-selected)'
                                : 'url(#kg-arrow-muted)'
                          }
                        />
                        <rect
                          x={mx - pillW / 2}
                          y={my - 11}
                          width={pillW}
                          height={22}
                          rx={11}
                          className={
                            isSelected
                              ? isTension
                                ? 'fill-[#D97706] stroke-[#D97706]'
                                : 'fill-[#007AFF] dark:fill-[#0A84FF] stroke-[#007AFF]'
                              : isTension
                                ? 'fill-white/95 dark:fill-[#262830] stroke-[#F59E0B]/55'
                                : 'fill-white/95 dark:fill-[#262830] stroke-[#E2E8F0] dark:stroke-[#383A42]'
                          }
                          strokeWidth={1}
                        />
                        <text
                          x={mx}
                          y={my + 3.5}
                          textAnchor="middle"
                          fontSize={10.5}
                          fontWeight={600}
                          className={`pointer-events-none ${
                            isSelected
                              ? 'fill-white'
                              : isTension
                                ? 'fill-[#B45309] dark:fill-[#FBBF24]'
                                : 'fill-[#475569] dark:fill-[#CBD5E1]'
                          }`}
                        >
                          {labelText}
                        </text>
                      </g>
                    );
                  })}

                  {graph.nodes.map((node) => {
                    const pt = coords.get(node.id);
                    if (!pt) return null;
                    const isSelected = effectiveSelectedId === node.id;
                    const isActiveNeighbor = activeNeighborNodeIds.has(node.id);
                    const color =
                      ENTITY_COLOR_STYLES[node.color] ??
                      ENTITY_COLOR_STYLES.teal;
                    const nodeMods = MODALITY_ORDER.filter((m) =>
                      node.modalities.includes(m),
                    );
                    const isFilterDimmed =
                      highlightedNodeIds !== null &&
                      !highlightedNodeIds.has(node.id);

                    const nodeOpacity = isFilterDimmed
                      ? 0.15
                      : isSelected || isActiveNeighbor
                        ? 1
                        : 0.84;

                    return (
                      <g
                        key={node.id}
                        data-node-id={node.id}
                        data-layout-x={pt.x}
                        data-layout-y={pt.y}
                        role="button"
                        tabIndex={0}
                        aria-label={
                          isEn
                            ? `Entity ${node.name} (${node.entityTypeName})`
                            : `实体 ${node.name}（${node.entityTypeName}）`
                        }
                        onClick={() => onSelectGraphItem(node.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectGraphItem(node.id);
                          }
                        }}
                        style={{
                          opacity: nodeOpacity,
                          transition: 'opacity 200ms ease',
                        }}
                        className="cursor-pointer outline-none"
                      >
                        <title>{node.name}</title>
                        {/* Liquid Glass Squircle Node (zero colored category borders) */}
                        <rect
                          x={pt.x - 93}
                          y={pt.y - 31}
                          width={186}
                          height={62}
                          rx={18}
                          filter="url(#kg-glass-shadow)"
                          strokeWidth={
                            isSelected ? 2.2 : isActiveNeighbor ? 1.4 : 1
                          }
                          className={
                            isSelected
                              ? 'fill-white dark:fill-[#2B2D36] stroke-[#007AFF] dark:stroke-[#0A84FF]'
                              : isActiveNeighbor
                                ? 'fill-white/96 dark:fill-[#262830]/96 stroke-[#007AFF]/40 dark:stroke-[#0A84FF]/45'
                                : 'fill-white/92 dark:fill-[#23252C]/92 stroke-[#0F172A]/10 dark:stroke-white/12'
                          }
                        />
                        <circle
                          cx={pt.x - 75}
                          cy={pt.y - 11}
                          r={3.5}
                          fill={color.strokeHex}
                        />
                        <text
                          x={pt.x - 66}
                          y={pt.y - 7.5}
                          fontSize={10}
                          fontWeight={500}
                          className="fill-[#86868B] dark:fill-[#98989D] pointer-events-none"
                        >
                          {node.entityTypeName}
                        </text>

                        {nodeMods.map((mod, idx) => {
                          const offsetFromRight =
                            (nodeMods.length - 1 - idx) * 8.5;
                          return (
                            <circle
                              key={mod}
                              cx={pt.x + 77 - offsetFromRight}
                              cy={pt.y - 11}
                              r={2.8}
                              fill={MODALITY_HEX[mod]}
                              opacity={0.78}
                            >
                              <title>{getModalityLabel(mod, locale)}</title>
                            </circle>
                          );
                        })}

                        <text
                          x={pt.x}
                          y={pt.y + 13}
                          textAnchor="middle"
                          fontSize={12.5}
                          fontWeight={600}
                          className="fill-[#1D1D1F] dark:fill-[#F5F5F7] pointer-events-none"
                        >
                          {node.name.length > 22
                            ? node.name.slice(0, 21) + '…'
                            : node.name}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>

              {/* Whisper-Quiet Recessed Liquid Glass Legend */}
              <div
                role="group"
                aria-label={isEn ? 'Graph visual highlight legend' : '图谱视觉高亮图例'}
                className="px-4 py-2.5 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-2 text-[11.5px] shrink-0"
              >
                <div className="inline-flex flex-wrap items-center gap-0.5 p-0.5 rounded-full lg-track">
                  {MODALITY_ORDER.map((m) => {
                    const active =
                      canvasFilter?.kind === 'modality' &&
                      canvasFilter.modality === m;
                    return (
                      <button
                        key={m}
                        type="button"
                        aria-pressed={active}
                        onClick={() => handleToggleModalityFilter(m)}
                        className={`min-h-[26px] px-2.5 rounded-full inline-flex items-center gap-1.5 transition-all cursor-pointer ${
                          active
                            ? 'lg-pill-active font-semibold'
                            : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                        }`}
                      >
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${MODALITY_BAR_STYLE[m].fillClass}`}
                        />
                        <span>{getModalityLabel(m, locale)}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="inline-flex flex-wrap items-center gap-0.5 p-0.5 rounded-full lg-track">
                  <button
                    type="button"
                    aria-pressed={
                      canvasFilter?.kind === 'edgeNature' &&
                      canvasFilter.nature === 'observed'
                    }
                    onClick={() => handleToggleEdgeNatureFilter('observed')}
                    className={`min-h-[26px] px-2.5 rounded-full inline-flex items-center gap-1.5 transition-all cursor-pointer ${
                      canvasFilter?.kind === 'edgeNature' &&
                      canvasFilter.nature === 'observed'
                        ? 'lg-pill-active font-semibold'
                        : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                    }`}
                  >
                    <span className="w-3 h-[1.5px] rounded-full bg-[#64748B]" />
                    <span>{isEn ? 'Observed' : '已观测'}</span>
                  </button>

                  <button
                    type="button"
                    aria-pressed={
                      canvasFilter?.kind === 'edgeNature' &&
                      canvasFilter.nature === 'hypothesis'
                    }
                    onClick={() => handleToggleEdgeNatureFilter('hypothesis')}
                    className={`min-h-[26px] px-2.5 rounded-full inline-flex items-center gap-1.5 transition-all cursor-pointer ${
                      canvasFilter?.kind === 'edgeNature' &&
                      canvasFilter.nature === 'hypothesis'
                        ? 'lg-pill-active font-semibold text-[#B45309] dark:text-[#FBBF24]'
                        : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                    }`}
                  >
                    <span className="w-3 border-t-2 border-dashed border-[#F59E0B]" />
                    <span>{isEn ? 'Tension / Hypothesis' : '张力 / 假设'}</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </article>

        {/* Right: Self-Contained Liquid Glass Evidence Dossier (zero approval buttons) */}
        <aside
          aria-label={isEn ? 'Graph evidence dossier' : '图谱证据档案'}
          className="lg:col-span-4 lg-card rounded-[24px] p-5 flex flex-col lg:h-full overflow-hidden"
        >
          {selectedEdge ? (
            <>
              <div className="space-y-2.5 pb-3.5 shrink-0">
                <div className="flex items-center justify-between gap-2 text-[11.5px]">
                  <span
                    className={
                      isTensionOrHypothesis(selectedEdge)
                        ? 'px-2.5 py-0.5 rounded-full bg-[#F59E0B]/14 text-[#B45309] dark:text-[#FBBF24] font-semibold'
                        : 'px-2.5 py-0.5 rounded-full bg-[var(--subtle)] text-[var(--ink-secondary)] font-medium'
                    }
                  >
                    {isEn
                      ? edgeNatureTag(selectedEdge)
                      : EDGE_NATURE_LABEL_ZH[edgeNatureTag(selectedEdge)]}
                  </span>
                  <span className="text-[var(--ink-muted)] tabular-nums">
                    {isEn
                      ? `${selectedEdgeSlices.length} slice${selectedEdgeSlices.length === 1 ? '' : 's'}`
                      : `${selectedEdgeSlices.length} 条切片`}
                  </span>
                </div>

                <h2 className="text-[15.5px] font-semibold text-[var(--ink)] leading-snug flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onSelectGraphItem(selectedEdge.fromNodeId)}
                    className="hover:text-[var(--accent)] transition-colors cursor-pointer text-left"
                  >
                    {selectedEdge.fromName}
                  </button>
                  <span
                    className={`text-[12px] font-medium px-2.5 py-0.5 rounded-full ${
                      isTensionOrHypothesis(selectedEdge)
                        ? 'bg-[#F59E0B]/12 text-[#B45309] dark:text-[#FBBF24]'
                        : 'bg-[var(--subtle)] text-[var(--accent)]'
                    }`}
                  >
                    {selectedEdge.relationLabel}
                  </span>
                  <button
                    type="button"
                    onClick={() => onSelectGraphItem(selectedEdge.toNodeId)}
                    className="hover:text-[var(--accent)] transition-colors cursor-pointer text-left"
                  >
                    {selectedEdge.toName}
                  </button>
                </h2>

                {(selectedEdge.evidenceNote || selectedEdge.judgmentReason) && (
                  <p className="text-[13px] leading-relaxed text-[var(--ink-secondary)]">
                    {selectedEdge.evidenceNote || selectedEdge.judgmentReason}
                  </p>
                )}
              </div>

              <div className="space-y-2 pt-3.5 border-t border-[var(--border)] lg:flex-1 lg:min-h-0 lg:overflow-y-auto pr-0.5">
                <div className="px-0.5 pb-0.5">
                  <span className="lg-eyebrow">
                    {isEn ? 'Supporting Evidence' : '支撑证据'}
                  </span>
                </div>

                {selectedEdgeSlices.length > 0 ? (
                  selectedEdgeSlices.map((sl) => renderCompactSliceCard(sl))
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {selectedEdge.sourceIds.map((sid) => {
                      const s = sourceMap.get(sid);
                      const mod: SourceModality = s?.modality ?? 'document';
                      return (
                        <span
                          key={sid}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-[var(--border)] bg-[var(--surface-solid)] text-[12px] font-medium text-[var(--ink)]"
                        >
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${MODALITY_BAR_STYLE[mod].fillClass}`}
                          />
                          <span>
                            {s
                              ? formatShortSourceNameForLocale(s.id, locale, s.title)
                              : sid}
                          </span>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          ) : selectedNode ? (
            <>
              <div className="space-y-1.5 pb-3.5 shrink-0">
                <div className="flex items-center justify-between gap-2 text-[11.5px]">
                  <span className="inline-flex items-center gap-1.5">
                    <span
                      className={`w-2 h-2 rounded-full ${(ENTITY_COLOR_STYLES[selectedNode.color] ?? ENTITY_COLOR_STYLES.teal).dot}`}
                      aria-hidden="true"
                    />
                    <span className="lg-eyebrow">
                      {selectedNode.entityTypeName}
                    </span>
                  </span>
                  <span className="text-[var(--ink-muted)] tabular-nums">
                    {isEn
                      ? `${selectedNode.sourceIds.length} source${selectedNode.sourceIds.length === 1 ? '' : 's'}`
                      : `${selectedNode.sourceIds.length} 份素材`}
                  </span>
                </div>
                <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
                  {selectedNode.name}
                </h2>
                {selectedNode.aliases && selectedNode.aliases.length > 0 && (
                  <p
                    data-testid="selected-node-aliases"
                    className="text-[11.5px] text-[var(--ink-muted)] leading-snug"
                  >
                    {isEn
                      ? `Aliases: ${selectedNode.aliases.join(', ')}`
                      : `别名：${selectedNode.aliases.join('、')}`}
                  </p>
                )}
              </div>

              <div className="space-y-4 pt-3.5 border-t border-[var(--border)] lg:flex-1 lg:min-h-0 lg:overflow-y-auto pr-0.5">
                {connectedEdgesForSelectedNode.length > 0 && (
                  <div className="space-y-2">
                    <span className="lg-eyebrow block px-0.5">
                      {isEn
                        ? `Connected Relations · ${connectedEdgesForSelectedNode.length}`
                        : `关联关系 · ${connectedEdgesForSelectedNode.length}`}
                    </span>
                    <div className="space-y-1.5">
                      {connectedEdgesForSelectedNode.map((edge) => {
                        const isTension = isTensionOrHypothesis(edge);
                        return (
                          <button
                            key={edge.id}
                            type="button"
                            onClick={() => onSelectGraphItem(edge.id)}
                            className={`w-full rounded-2xl border px-3 py-2 text-left flex items-center justify-between gap-2 transition-all cursor-pointer ${
                              isTension
                                ? 'border-[#F59E0B]/35 bg-[#F59E0B]/6 hover:bg-[#F59E0B]/12'
                                : 'border-[var(--border)] bg-[var(--surface-solid)]/65 hover:bg-[var(--surface-solid)]'
                            }`}
                          >
                            <div className="min-w-0 flex items-center gap-2">
                              <span
                                aria-hidden="true"
                                className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                  isTension ? 'bg-[#F59E0B]' : 'bg-[#64748B]'
                                }`}
                              />
                              <span className="text-[12.5px] text-[var(--ink)] truncate">
                                <span className="font-medium">
                                  {compactEntityName(edge.fromName)}
                                </span>{' '}
                                <span
                                  className={
                                    isTension
                                      ? 'text-[#B45309] dark:text-[#FBBF24] font-medium'
                                      : 'text-[var(--accent)] font-medium'
                                  }
                                >
                                  {edge.relationLabel}
                                </span>{' '}
                                <span className="font-medium">
                                  {compactEntityName(edge.toName)}
                                </span>
                              </span>
                            </div>
                            {isTension && (
                              <span className="text-[11px] font-semibold text-[#B45309] dark:text-[#FBBF24] shrink-0">
                                {isEn
                                  ? edgeNatureTag(edge)
                                  : EDGE_NATURE_LABEL_ZH[edgeNatureTag(edge)]}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <span className="lg-eyebrow block px-0.5">
                    {isEn
                      ? `Supporting Evidence · ${selectedNodeSlices.length}`
                      : `支撑证据 · ${selectedNodeSlices.length}`}
                  </span>
                  {selectedNodeSlices.map((sl) => renderCompactSliceCard(sl))}
                </div>
              </div>
            </>
          ) : (
            <p className="text-[13px] text-[var(--ink-muted)]">
              {isEn
                ? 'Select an entity or relation on the graph to inspect its supporting evidence.'
                : '点击图谱中的实体或连线以查看对应支撑证据。'}
            </p>
          )}
        </aside>
      </div>
    </div>
  );
}
