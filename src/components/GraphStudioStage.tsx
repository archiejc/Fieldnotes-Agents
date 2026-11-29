import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronUp,
  Compass,
  Copy,
  Download,
  FileText,
  Image as ImageIcon,
  Link2,
  Network,
  Pause,
  Pencil,
  Play,
  Plus,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import {
  ENTITY_COLOR_STYLES,
  formatShortSourceName,
  formatSliceSpot,
  type AgentActionChip,
  type ArtifactKind,
  type DataSlice,
  type OntologyEntityType,
  type OntologyRelationType,
  type ProjectSource,
  type SourceModality,
} from '../domain/data';
import type {
  DerivedKnowledgeGraph,
  EvidenceGapAction,
  GeneratedArtifact,
  StageNudge,
} from '../domain/workspace';
import { MODALITY_BAR_STYLE } from './SliceDistributionChart';
import { StageNudgeBar } from './StageNudgeBar';

interface GraphStudioStageProps {
  graph: DerivedKnowledgeGraph;
  sources: ProjectSource[];
  slices: DataSlice[];
  entityTypes: OntologyEntityType[];
  relationTypes: OntologyRelationType[];
  selectedItemId: string | null;
  includeSuggested: boolean;
  totalPendingLeadCount: number;
  activeArtifactKind: ArtifactKind;
  customSynthesisPrompt: string;
  artifact: GeneratedArtifact | null;
  artifactMarkdown: string;
  stageNudge: StageNudge | null;
  onTriggerAgentAction: (action: AgentActionChip) => void;
  onDismissNudge: (nudgeId: string) => void;
  onSelectGraphItem: (id: string) => void;
  onSetIncludeSuggested: (show: boolean) => void;
  onApproveLead: (relId: string) => void;
  onApproveAllLeads: () => void;
  onDismissRelation: (relId: string) => void;
  onUnverifyRelation: (relId: string) => void;
  onUpdateOrMergeNode: (
    nodeId: string,
    params: { newName?: string; newEntityTypeId?: string; mergeIntoNodeId?: string },
  ) => string | null;
  onAddManualRelation: (params: {
    fromNodeId: string;
    relationTypeId: string;
    toNodeId: string;
    evidenceNote: string;
    sliceId?: string;
  }) => string | null;
  onJumpToSlice: (sliceId: string) => void;
  onInspectSource: (sourceId: string) => void;
  onGenerateArtifact: (kind: ArtifactKind, customPrompt?: string) => void;
  onTriggerGapAction: (gap: EvidenceGapAction) => void;
}

const FIXED_COORDS: Record<string, { x: number; y: number }> = {
  'node-lin': { x: 150, y: 105 },
  'node-east-alley': { x: 470, y: 105 },
  'node-south-street': { x: 150, y: 300 },
  'node-lamp-07': { x: 470, y: 255 },
  'node-wo-612': { x: 790, y: 110 },
  'node-blackout': { x: 790, y: 305 },
  'node-relay-r04': { x: 470, y: 405 },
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

const QUICK_SYNTHESIS_PROMPTS: ReadonlyArray<{ label: string; prompt: string }> = [
  { label: 'Timeline', prompt: 'Draft a chronological timeline' },
  { label: 'Stakeholder memo', prompt: 'Write a concise stakeholder memo' },
  { label: 'Contradiction brief', prompt: 'Summarize the maintenance contradiction' },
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
  graph,
  sources,
  slices,
  entityTypes,
  relationTypes,
  selectedItemId,
  includeSuggested,
  totalPendingLeadCount,
  activeArtifactKind,
  customSynthesisPrompt,
  artifact,
  artifactMarkdown,
  stageNudge,
  onTriggerAgentAction,
  onDismissNudge,
  onSelectGraphItem,
  onSetIncludeSuggested,
  onApproveLead,
  onApproveAllLeads,
  onDismissRelation,
  onUnverifyRelation,
  onUpdateOrMergeNode,
  onAddManualRelation,
  onJumpToSlice,
  onInspectSource,
  onGenerateArtifact,
  onTriggerGapAction,
}: GraphStudioStageProps) {
  const sourceMap = useMemo(() => new Map(sources.map((s) => [s.id, s])), [sources]);
  const sliceMap = useMemo(() => new Map(slices.map((sl) => [sl.id, sl])), [slices]);
  const focusedSlices = useMemo(() => slices.filter((sl) => sl.focused), [slices]);

  // Single focused canvas at a time: "graph" | "synthesis"
  const [studioView, setStudioView] = useState<'graph' | 'synthesis'>('graph');
  const [expandedDossierSliceId, setExpandedDossierSliceId] = useState<string | null>(null);
  const [expandedSectionIdx, setExpandedSectionIdx] = useState<number | null>(null);

  // Inline "+ Link" popover state
  const [showLinkForm, setShowLinkForm] = useState(false);
  const [linkFrom, setLinkFrom] = useState('');
  const [linkRelType, setLinkRelType] = useState('');
  const [linkTo, setLinkTo] = useState('');
  const [linkSliceId, setLinkSliceId] = useState('');
  const [linkNote, setLinkNote] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);

  // Inline Node "Edit / Merge" state
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [editNodeName, setEditNodeName] = useState('');
  const [editNodeTypeId, setEditNodeTypeId] = useState('');
  const [mergeTargetId, setMergeTargetId] = useState('');
  const [editNodeError, setEditNodeError] = useState<string | null>(null);

  // Inline audio/video playback inside Dossier
  const [playingSliceId, setPlayingSliceId] = useState<string | null>(null);
  const [playheadSec, setPlayheadSec] = useState(0);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});

  // Custom synthesis & Markdown export state
  const [customDraft, setCustomDraft] = useState(customSynthesisPrompt);
  const [copiedMd, setCopiedMd] = useState(false);

  const pendingLeads = useMemo(
    () => graph.edges.filter((e) => e.status === 'suggested'),
    [graph.edges],
  );
  const verifiedEdgeCount = useMemo(
    () => graph.edges.filter((e) => e.status === 'verified').length,
    [graph.edges],
  );

  const coords = new Map<string, { x: number; y: number }>();
  let customIdx = 0;
  for (const node of graph.nodes) {
    if (FIXED_COORDS[node.id]) {
      coords.set(node.id, FIXED_COORDS[node.id]);
    } else {
      const col = customIdx % 3;
      const row = Math.floor(customIdx / 3);
      coords.set(node.id, { x: 175 + col * 295, y: 418 + row * 72 });
      customIdx++;
    }
  }

  const effectiveSelectedId =
    selectedItemId &&
    (graph.nodes.some((n) => n.id === selectedItemId) ||
      graph.edges.some((e) => e.id === selectedItemId))
      ? selectedItemId
      : pendingLeads[0]?.id ?? graph.edges[0]?.id ?? graph.nodes[0]?.id ?? null;

  const selectedNode = graph.nodes.find((n) => n.id === effectiveSelectedId) ?? null;
  const selectedEdge = graph.edges.find((e) => e.id === effectiveSelectedId) ?? null;

  const connectedEdgesForSelectedNode = useMemo(() => {
    if (!selectedNode) return [];
    return graph.edges.filter(
      (e) => e.fromNodeId === selectedNode.id || e.toNodeId === selectedNode.id,
    );
  }, [graph.edges, selectedNode]);

  useEffect(() => {
    setEditingNodeId(null);
    setEditNodeError(null);
    setExpandedDossierSliceId(null);
    setPlayingSliceId(null);
  }, [effectiveSelectedId]);

  useEffect(() => {
    if (!playingSliceId) return;
    const sl = sliceMap.get(playingSliceId);
    const clipRange = sl?.audioRangeSec ?? sl?.videoRangeSec;
    if (!clipRange) {
      setPlayingSliceId(null);
      return;
    }
    const [startSec, endSec] = clipRange;
    const isVideo = Boolean(sl?.videoRangeSec);

    const triggerPulse = () => {
      if (isVideo) return;
      try {
        const AudioCtx =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;
        if (!audioCtxRef.current) audioCtxRef.current = new AudioCtx();
        const ctx = audioCtxRef.current;
        if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(320, ctx.currentTime);
        gain.gain.setValueAtTime(0.014, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.06);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        osc.stop(ctx.currentTime + 0.065);
      } catch {
        // Ignore headless audio restrictions
      }
    };

    triggerPulse();
    const interval = window.setInterval(() => {
      setPlayheadSec((prev) => {
        if (prev + 1 > endSec) {
          setPlayingSliceId(null);
          return startSec;
        }
        if ((prev + 1 - startSec) % 5 === 0) triggerPulse();
        return prev + 1;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [playingSliceId, sliceMap]);

  useEffect(() => {
    return () => {
      audioCtxRef.current?.close().catch(() => {});
    };
  }, []);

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

  const handleOpenNodeEdit = () => {
    if (!selectedNode) return;
    if (editingNodeId === selectedNode.id) {
      setEditingNodeId(null);
      return;
    }
    setEditingNodeId(selectedNode.id);
    setEditNodeName(selectedNode.name);
    setEditNodeTypeId(selectedNode.entityTypeId);
    setMergeTargetId('');
    setEditNodeError(null);
  };

  const handleSaveNodeEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedNode) return;
    const err = onUpdateOrMergeNode(selectedNode.id, {
      newName: editNodeName,
      newEntityTypeId: editNodeTypeId,
      mergeIntoNodeId: mergeTargetId || undefined,
    });
    if (err) {
      setEditNodeError(err);
      return;
    }
    setEditingNodeId(null);
    setMergeTargetId('');
    setEditNodeError(null);
  };

  const handleLinkSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const fromId = linkFrom || graph.nodes[0]?.id || '';
    const relType = linkRelType || relationTypes[0]?.id || '';
    const toId = linkTo || graph.nodes[1]?.id || '';
    const err = onAddManualRelation({
      fromNodeId: fromId,
      relationTypeId: relType,
      toNodeId: toId,
      evidenceNote: linkNote,
      sliceId: linkSliceId || undefined,
    });
    if (err) {
      setLinkError(err);
      return;
    }
    setLinkNote('');
    setLinkSliceId('');
    setLinkError(null);
    setShowLinkForm(false);
  };

  const handleCustomSynthesisSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customDraft.trim()) return;
    setExpandedSectionIdx(null);
    onGenerateArtifact('custom', customDraft.trim());
  };

  const handleCopyMarkdown = async () => {
    try {
      await navigator.clipboard.writeText(artifactMarkdown);
    } catch {
      // Ignore clipboard permission errors in sandboxed iframes
    }
    setCopiedMd(true);
    window.setTimeout(() => setCopiedMd(false), 1800);
  };

  const handleDownloadMarkdown = () => {
    const slug = (artifact?.title ?? 'fieldnotes-synthesis')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const blob = new Blob([artifactMarkdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Compact click-to-expand inline slice provenance card (matching Curate media grammar)
  const renderCompactSliceCard = (sl: DataSlice) => {
    const src = sourceMap.get(sl.sourceId);
    const mod: SourceModality = src?.modality ?? 'document';
    const isAudio = mod === 'audio' && sl.audioRangeSec;
    const isVideo = mod === 'video' && sl.videoRangeSec;
    const isImage = mod === 'image' && src?.imageUrl;
    const isPlaying = playingSliceId === sl.id;
    const isExp = expandedDossierSliceId === sl.id;
    const clipRange = sl.audioRangeSec ?? sl.videoRangeSec;
    const progressPct =
      clipRange && isPlaying && clipRange[1] > clipRange[0]
        ? Math.min(
            100,
            Math.max(
              0,
              ((playheadSec - clipRange[0]) / (clipRange[1] - clipRange[0])) * 100,
            ),
          )
        : 0;
    const region =
      isImage && sl.regionId
        ? src.regions?.find((r) => r.id === sl.regionId) ?? null
        : null;

    return (
      <div
        key={sl.id}
        className="rounded-xl bg-[var(--bg)] border border-[var(--border)] p-3 space-y-2"
      >
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            aria-expanded={isExp}
            onClick={() => setExpandedDossierSliceId(isExp ? null : sl.id)}
            className="flex-1 min-w-0 text-left space-y-0.5 cursor-pointer group"
          >
            <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--ink-muted)]">
              <span
                aria-hidden="true"
                className={`w-2 h-2 rounded-full shrink-0 ${MODALITY_BAR_STYLE[mod].fillClass}`}
              />
              <span className="truncate">{formatSliceSpot(sl, src)}</span>
            </div>
            <p className="text-[12.5px] font-medium text-[var(--ink)] group-hover:text-[var(--accent)] truncate">
              {sl.headline}
            </p>
          </button>

          <button
            type="button"
            onClick={() => onJumpToSlice(sl.id)}
            aria-label={`Open ${formatSliceSpot(sl, src)} in Curate`}
            title={`Open ${formatSliceSpot(sl, src)} in Curate`}
            className="p-1 text-[var(--accent)] hover:opacity-80 shrink-0 cursor-pointer"
          >
            <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-expanded={isExp}
            onClick={() => setExpandedDossierSliceId(isExp ? null : sl.id)}
            aria-label={`${isExp ? 'Collapse' : 'Expand'} ${formatSliceSpot(sl, src)}`}
            className="p-1 text-[var(--ink-muted)] hover:text-[var(--ink)] shrink-0 cursor-pointer"
          >
            {isExp ? (
              <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </button>
        </div>

        {/* Visual Media (Photo crop / Video keyframe) */}
        {(isImage || (isVideo && src?.imageUrl)) && src && (
          <div className="relative rounded-lg overflow-hidden bg-[#1D1D1F] max-h-[104px]">
            {!failedImages[src.id] ? (
              <img
                src={src.imageUrl}
                alt={src.title}
                referrerPolicy="no-referrer"
                onError={() =>
                  setFailedImages((prev) => ({ ...prev, [src.id]: true }))
                }
                className="w-full max-h-[104px] object-cover block"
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
                className="absolute rounded border-2 border-[#0A84FF] bg-[#0A84FF]/20"
              />
            )}
            {isVideo && (
              <span className="absolute top-1.5 left-1.5 text-[11px] font-medium px-2 py-0.5 rounded bg-black/75 text-white tabular-nums">
                {isPlaying && clipRange
                  ? `${formatTime(playheadSec)} / ${formatTime(clipRange[1])}`
                  : `Video · ${sl.locator}`}
              </span>
            )}
          </div>
        )}

        {/* Audio Waveform Scrubber / Video Progress Scrubber */}
        {isAudio && clipRange && (
          <div className="flex items-center gap-2.5 rounded-lg bg-[var(--subtle)] px-2.5 py-2">
            <button
              type="button"
              onClick={() => {
                if (isPlaying) setPlayingSliceId(null);
                else {
                  setPlayheadSec(clipRange[0]);
                  setPlayingSliceId(sl.id);
                }
              }}
              aria-label={`${isPlaying ? 'Pause' : 'Play'} audio clip`}
              className="h-6 w-6 rounded-full bg-[var(--ink)] text-[var(--bg)] inline-flex items-center justify-center shrink-0 cursor-pointer"
            >
              {isPlaying ? (
                <Pause className="w-3 h-3" aria-hidden="true" />
              ) : (
                <Play className="w-3 h-3 ml-0.5" aria-hidden="true" />
              )}
            </button>
            <div className="flex-1 flex items-center gap-0.5 h-5" aria-hidden="true">
              {(src?.waveform ?? [34, 60, 44, 78, 52, 68, 84, 42, 62, 74, 48, 58, 70, 40, 56, 46]).map(
                (amp, idx, arr) => {
                  const lit = isPlaying && ((idx + 1) / arr.length) * 100 <= progressPct;
                  return (
                    <span
                      key={idx}
                      style={{ height: `${Math.max(22, amp)}%` }}
                      className={`flex-1 rounded-full transition-colors ${
                        lit ? 'bg-[var(--accent)]' : 'bg-[var(--ink-muted)]/35'
                      }`}
                    />
                  );
                },
              )}
            </div>
            <span className="font-mono text-[10.5px] tabular-nums text-[var(--ink-muted)] shrink-0">
              {formatTime(isPlaying ? playheadSec : clipRange[0])}/{formatTime(clipRange[1])}
            </span>
          </div>
        )}

        {isVideo && clipRange && (
          <div className="flex items-center gap-2.5 rounded-lg bg-[var(--subtle)] px-2.5 py-1.5">
            <button
              type="button"
              onClick={() => {
                if (isPlaying) setPlayingSliceId(null);
                else {
                  setPlayheadSec(clipRange[0]);
                  setPlayingSliceId(sl.id);
                }
              }}
              aria-label={`${isPlaying ? 'Pause' : 'Play'} video clip`}
              className="h-6 w-6 rounded-full bg-[var(--ink)] text-[var(--bg)] inline-flex items-center justify-center shrink-0 cursor-pointer"
            >
              {isPlaying ? (
                <Pause className="w-3 h-3" aria-hidden="true" />
              ) : (
                <Play className="w-3 h-3 ml-0.5" aria-hidden="true" />
              )}
            </button>
            <div className="flex-1 h-1.5 rounded-full bg-[var(--bg)] overflow-hidden">
              <div
                style={{ width: `${isPlaying ? progressPct : 0}%` }}
                className="h-full rounded-full bg-[var(--accent)] transition-all duration-300"
              />
            </div>
            <span className="font-mono text-[10.5px] tabular-nums text-[var(--ink-muted)] shrink-0">
              {formatTime(isPlaying ? playheadSec : clipRange[0])}/{formatTime(clipRange[1])}
            </span>
          </div>
        )}

        {/* Click-to-Expand Quote & Boundary */}
        {isExp && (
          <div className="pt-2 border-t border-[var(--border)] space-y-1.5 text-[12px]">
            {sl.rawQuote && (
              <blockquote className="leading-relaxed text-[var(--ink)]">
                {renderHighlightedQuote(sl.rawQuote, sl.highlightSpan)}
              </blockquote>
            )}
            <p className="text-[var(--ink-muted)]">
              <span className="font-medium text-[var(--ink)]">Boundary:</span> {sl.boundary}
            </p>
          </div>
        )}
      </div>
    );
  };

  const ARTIFACT_TABS: ReadonlyArray<{
    kind: Exclude<ArtifactKind, 'custom'>;
    label: string;
    icon: typeof Compass;
  }> = [
    { kind: 'framework', label: 'Framework', icon: Compass },
    { kind: 'design', label: 'Design Brief', icon: FileText },
    { kind: 'contradictions', label: 'Audit', icon: AlertTriangle },
  ];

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
    <div className="space-y-5 pb-4">
      {/* Compact Header with Single-Canvas Switcher: Graph | Synthesis */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-[28px] md:text-[34px] font-semibold tracking-[-0.035em] leading-none text-[var(--ink)]">
            Studio
          </h1>
          <div
            role="tablist"
            aria-label="Studio Canvas Mode"
            className="inline-flex p-1 rounded-full bg-[var(--subtle)] border border-[var(--border)]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={studioView === 'graph'}
              onClick={() => setStudioView('graph')}
              className={`min-h-[30px] px-3.5 rounded-full text-[12.5px] inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                studioView === 'graph'
                  ? 'bg-[var(--surface-solid)] text-[var(--ink)] font-semibold shadow-xs'
                  : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
              }`}
            >
              <Network className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Graph</span>
              {totalPendingLeadCount > 0 && (
                <span className="font-mono text-[10.5px] px-1.5 rounded-full bg-[#FF9500]/15 text-[#D97706] dark:text-[#FF9F0A]">
                  {totalPendingLeadCount}
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={studioView === 'synthesis'}
              onClick={() => setStudioView('synthesis')}
              className={`min-h-[30px] px-3.5 rounded-full text-[12.5px] inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                studioView === 'synthesis'
                  ? 'bg-[var(--surface-solid)] text-[var(--ink)] font-semibold shadow-xs'
                  : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
              }`}
            >
              <FileText className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Synthesis</span>
            </button>
          </div>
        </div>

        <span className="font-mono text-[12px] text-[var(--ink-muted)] tabular-nums">
          {graph.nodes.length} nodes · {verifiedEdgeCount} verified
          {totalPendingLeadCount > 0 ? ` · ${totalPendingLeadCount} pending` : ''}
        </span>
      </div>

      <StageNudgeBar
        nudge={stageNudge}
        onTriggerAction={onTriggerAgentAction}
        onDismiss={onDismissNudge}
      />

      {/* VIEW 1: GRAPH + INLINE PROVENANCE DOSSIER */}
      {studioView === 'graph' ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          <article className="lg:col-span-8 rounded-2xl bg-[var(--surface)] border border-[var(--border)] overflow-hidden">
            {/* Distinct Tinted Toolbar + Human-Readable Pending Review Bar */}
            <div
              className={`px-4 py-3 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2 ${
                includeSuggested && pendingLeads.length > 0
                  ? 'bg-[#D97706]/8'
                  : 'bg-[var(--subtle)]/75'
              }`}
            >
              <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                {includeSuggested && pendingLeads.length > 0 ? (
                  <>
                    <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[#D97706] text-white font-mono text-[10.5px] font-bold uppercase tracking-[0.08em] mr-0.5">
                      Review · {pendingLeads.length}
                    </span>
                    {pendingLeads.map((lead) => {
                      const active = effectiveSelectedId === lead.id;
                      const readableLead = `${compactEntityName(lead.fromName)} ${lead.relationLabel} ${compactEntityName(lead.toName)}`;
                      return (
                        <button
                          key={lead.id}
                          type="button"
                          onClick={() => onSelectGraphItem(lead.id)}
                          className={`min-h-[28px] px-2.5 rounded-full border text-[12px] font-medium transition-colors cursor-pointer ${
                            active
                              ? 'bg-[#D97706] text-white border-[#D97706] font-semibold'
                              : 'bg-[var(--surface-solid)] text-[var(--ink)] border-[#D97706]/45 hover:border-[#D97706]'
                          }`}
                        >
                          {readableLead}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      onClick={onApproveAllLeads}
                      className="min-h-[28px] px-2.5 rounded-full bg-[var(--accent)] text-white text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer"
                    >
                      <CheckCheck className="w-3 h-3" aria-hidden="true" />
                      <span>Approve all</span>
                    </button>
                  </>
                ) : (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--ink)] text-[var(--bg)] font-mono text-[10.5px] font-bold uppercase tracking-[0.08em]">
                    {includeSuggested ? 'Graph' : 'Verified Only'}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={graph.nodes.length < 2 || relationTypes.length === 0}
                  onClick={() => setShowLinkForm((v) => !v)}
                  className="min-h-[30px] px-2.5 rounded-full border border-[var(--border)] bg-[var(--surface-solid)] text-[var(--ink)] text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                >
                  <Link2 className="w-3 h-3" aria-hidden="true" />
                  <span>+ Link</span>
                </button>

                {/* Clear Segmented Switch: All | Verified */}
                <div
                  role="group"
                  aria-label="Graph visibility"
                  className="inline-flex p-0.5 rounded-full bg-[var(--bg)] border border-[var(--border)]"
                >
                  <button
                    type="button"
                    aria-pressed={includeSuggested}
                    onClick={() => onSetIncludeSuggested(true)}
                    className={`min-h-[26px] px-2.5 rounded-full text-[11.5px] cursor-pointer transition-colors ${
                      includeSuggested
                        ? 'bg-[var(--ink)] text-[var(--bg)] font-semibold'
                        : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                    }`}
                  >
                    All
                  </button>
                  <button
                    type="button"
                    aria-pressed={!includeSuggested}
                    onClick={() => onSetIncludeSuggested(false)}
                    className={`min-h-[26px] px-2.5 rounded-full text-[11.5px] cursor-pointer transition-colors ${
                      !includeSuggested
                        ? 'bg-[var(--accent)] text-white font-semibold'
                        : 'text-[var(--ink-muted)] hover:text-[var(--ink)] font-medium'
                    }`}
                  >
                    Verified
                  </button>
                </div>
              </div>
            </div>

            {showLinkForm && graph.nodes.length >= 2 && relationTypes.length > 0 && (
              <form
                onSubmit={handleLinkSubmit}
                className="px-4 py-3 border-b border-[var(--border)] bg-[var(--subtle)] space-y-2"
              >
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <select
                    aria-label="Source entity"
                    value={linkFrom || graph.nodes[0]?.id || ''}
                    onChange={(e) => setLinkFrom(e.target.value)}
                    className="h-8 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2 text-[12px] text-[var(--ink)]"
                  >
                    {graph.nodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Relation verb"
                    value={linkRelType || relationTypes[0]?.id || ''}
                    onChange={(e) => setLinkRelType(e.target.value)}
                    className="h-8 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2 text-[12px] text-[var(--ink)]"
                  >
                    {relationTypes.map((rt) => (
                      <option key={rt.id} value={rt.id}>
                        {rt.label}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Target entity"
                    value={linkTo || graph.nodes[1]?.id || ''}
                    onChange={(e) => setLinkTo(e.target.value)}
                    className="h-8 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2 text-[12px] text-[var(--ink)]"
                  >
                    {graph.nodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    placeholder="Evidence note..."
                    value={linkNote}
                    onChange={(e) => {
                      setLinkNote(e.target.value);
                      if (linkError) setLinkError(null);
                    }}
                    className="flex-1 min-w-[160px] h-8 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[12px] text-[var(--ink)]"
                  />
                  <select
                    aria-label="Backing slice"
                    value={linkSliceId}
                    onChange={(e) => setLinkSliceId(e.target.value)}
                    className="h-8 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2 text-[11.5px] text-[var(--ink)]"
                  >
                    <option value="">Auto slices</option>
                    {focusedSlices.map((sl) => (
                      <option key={sl.id} value={sl.id}>
                        {formatSliceSpot(sl, sourceMap.get(sl.sourceId))}
                      </option>
                    ))}
                  </select>
                  <button
                    type="submit"
                    className="h-8 px-3.5 rounded-full bg-[var(--accent)] text-white text-[12px] font-medium cursor-pointer"
                  >
                    Link
                  </button>
                </div>
                {linkError && (
                  <p role="alert" className="text-[11.5px] text-[#FF3B30]">
                    {linkError}
                  </p>
                )}
              </form>
            )}

            {graph.nodes.length === 0 ? (
              <div className="p-12 text-center text-[13.5px] text-[var(--ink-muted)]">
                No active nodes.
              </div>
            ) : (
              <>
                <svg
                  role="group"
                  aria-label="Interactive Knowledge Graph canvas"
                  viewBox="0 0 940 475"
                  className="block w-full h-auto min-h-[260px] bg-[var(--bg)] studio-dot-grid"
                >
                  <defs>
                    <marker
                      id="kg-arrow-solid"
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M0 1 10 5 0 9z" className="fill-[#007AFF] dark:fill-[#0A84FF]" />
                    </marker>
                    <marker
                      id="kg-arrow-dashed"
                      viewBox="0 0 10 10"
                      refX="9"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M0 1 10 5 0 9z" fill="#FF9500" />
                    </marker>
                  </defs>

                  {graph.edges.map((edge) => {
                    const p1 = coords.get(edge.fromNodeId);
                    const p2 = coords.get(edge.toNodeId);
                    if (!p1 || !p2) return null;
                    const dx = p2.x - p1.x;
                    const dy = p2.y - p1.y;
                    const scaleStart =
                      1 / Math.max(Math.abs(dx) / 95, Math.abs(dy) / 34, 0.001);
                    const scaleEnd =
                      1 / Math.max(Math.abs(dx) / 100, Math.abs(dy) / 39, 0.001);
                    const sx = p1.x + dx * scaleStart;
                    const sy = p1.y + dy * scaleStart;
                    const ex = p2.x - dx * scaleEnd;
                    const ey = p2.y - dy * scaleEnd;
                    const mx = (sx + ex) / 2;
                    const my = (sy + ey) / 2;
                    const labelText =
                      edge.relationLabel.length > 18
                        ? `${edge.relationLabel.slice(0, 17)}…`
                        : edge.relationLabel;
                    const pillW = Math.max(82, Math.round(labelText.length * 6.3 + 18));
                    const isSelected = effectiveSelectedId === edge.id;
                    const isSuggested = edge.status === 'suggested';

                    return (
                      <g
                        key={edge.id}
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
                        className="cursor-pointer outline-none"
                      >
                        <line x1={sx} y1={sy} x2={ex} y2={ey} stroke="transparent" strokeWidth={24} />
                        <line
                          x1={sx}
                          y1={sy}
                          x2={ex}
                          y2={ey}
                          strokeDasharray={isSuggested ? '5 4' : undefined}
                          strokeWidth={isSelected ? 2.8 : 1.75}
                          className={
                            isSuggested
                              ? 'stroke-[#FF9500]'
                              : 'stroke-[#007AFF] dark:stroke-[#0A84FF]'
                          }
                          markerEnd={isSuggested ? 'url(#kg-arrow-dashed)' : 'url(#kg-arrow-solid)'}
                        />
                        <rect
                          x={mx - pillW / 2}
                          y={my - 11}
                          width={pillW}
                          height={22}
                          rx={11}
                          className={
                            isSelected
                              ? 'fill-[#1D1D1F] dark:fill-[#F5F5F7] stroke-[#1D1D1F]'
                              : 'fill-white dark:fill-[#1C1C1E] stroke-[#E5E5EA] dark:stroke-[#38383A]'
                          }
                          strokeWidth={1.2}
                        />
                        <text
                          x={mx}
                          y={my + 3.5}
                          textAnchor="middle"
                          fontSize={10.5}
                          fontWeight={600}
                          className={`pointer-events-none ${
                            isSelected
                              ? 'fill-white dark:fill-[#000000]'
                              : isSuggested
                              ? 'fill-[#D97706] dark:fill-[#FF9F0A]'
                              : 'fill-[#007AFF] dark:fill-[#0A84FF]'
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
                    const color = ENTITY_COLOR_STYLES[node.color];
                    const isGhostOnly = node.verifiedCount === 0;
                    const nodeMods = MODALITY_ORDER.filter((m) => node.modalities.includes(m));

                    return (
                      <g
                        key={node.id}
                        role="button"
                        tabIndex={0}
                        aria-label={`Entity ${node.name} (${node.entityTypeName})`}
                        onClick={() => onSelectGraphItem(node.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectGraphItem(node.id);
                          }
                        }}
                        className="cursor-pointer outline-none"
                      >
                        <rect
                          x={pt.x - 93}
                          y={pt.y - 32}
                          width={186}
                          height={64}
                          rx={14}
                          strokeDasharray={isGhostOnly ? '4 3' : undefined}
                          strokeWidth={isSelected ? 2.6 : 1.5}
                          stroke={isSelected ? '#007AFF' : color.strokeHex}
                          className="fill-white dark:fill-[#1C1C1E]"
                        />
                        <circle cx={pt.x - 76} cy={pt.y - 12} r={4} fill={color.strokeHex} />
                        <text
                          x={pt.x - 66}
                          y={pt.y - 8.5}
                          fontSize={10}
                          fontWeight={600}
                          className="fill-[#6E6E73] dark:fill-[#98989D] pointer-events-none"
                        >
                          {node.entityTypeName}
                        </text>

                        {/* Multimodal Evidence Dots (right side of node header) */}
                        {nodeMods.map((mod, idx) => {
                          const offsetFromRight = (nodeMods.length - 1 - idx) * 10;
                          return (
                            <circle
                              key={mod}
                              cx={pt.x + 78 - offsetFromRight}
                              cy={pt.y - 12}
                              r={3.5}
                              fill={MODALITY_HEX[mod]}
                            >
                              <title>{MODALITY_BAR_STYLE[mod].label}</title>
                            </circle>
                          );
                        })}

                        <text
                          x={pt.x}
                          y={pt.y + 14}
                          textAnchor="middle"
                          fontSize={12.5}
                          fontWeight={600}
                          className="fill-[#1D1D1F] dark:fill-[#F5F5F7] pointer-events-none"
                        >
                          {node.name.length > 22 ? node.name.slice(0, 21) + '…' : node.name}
                        </text>
                      </g>
                    );
                  })}
                </svg>

                {/* Subtle Modality & Edge Legend Footer */}
                <div className="px-4 py-2 border-t border-[var(--border)] bg-[var(--subtle)]/50 flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--ink-muted)]">
                  <div className="flex flex-wrap items-center gap-3">
                    {MODALITY_ORDER.map((m) => (
                      <span key={m} className="inline-flex items-center gap-1.5">
                        <span className={`w-2 h-2 rounded-full ${MODALITY_BAR_STYLE[m].fillClass}`} />
                        <span>{MODALITY_BAR_STYLE[m].label}</span>
                      </span>
                    ))}
                  </div>
                  <div className="flex items-center gap-3.5">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-4 h-0.5 bg-[#007AFF] dark:bg-[#0A84FF] rounded-full" />
                      <span>Verified</span>
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="w-4 border-t-2 border-dashed border-[#FF9500]" />
                      <span>Pending review</span>
                    </span>
                  </div>
                </div>
              </>
            )}
          </article>

          {/* Compact Provenance Dossier */}
          <aside
            aria-label="Graph Evidence Dossier"
            className="lg:col-span-4 rounded-2xl bg-[var(--surface)] border border-[var(--border)] p-4 space-y-3.5 lg:max-h-[580px] lg:overflow-y-auto"
          >
            {selectedEdge ? (
              <>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11.5px]">
                    <span className="font-medium text-[var(--ink-muted)] tabular-nums">
                      Backed by {selectedEdgeSlices.length}{' '}
                      {selectedEdgeSlices.length === 1 ? 'slice' : 'slices'}
                    </span>
                    <span
                      className={
                        selectedEdge.status === 'verified'
                          ? 'px-2 py-0.5 rounded-md bg-[var(--accent)] text-white font-semibold'
                          : 'px-2 py-0.5 rounded-md bg-[#D97706] text-white font-semibold'
                      }
                    >
                      {selectedEdge.status === 'verified' ? 'Verified' : 'Pending review'}
                    </span>
                  </div>
                  <h2 className="text-[15px] font-semibold text-[var(--ink)] leading-snug">
                    {selectedEdge.fromName}{' '}
                    <span className="text-[13px] font-medium px-2 py-0.5 rounded-full bg-[var(--subtle)] text-[var(--accent)]">
                      {selectedEdge.relationLabel}
                    </span>{' '}
                    {selectedEdge.toName}
                  </h2>
                  {selectedEdge.status === 'suggested' && selectedEdge.judgmentReason && (
                    <p className="text-[12px] text-[#D97706] dark:text-[#FF9F0A] font-medium">
                      {selectedEdge.judgmentReason}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {selectedEdge.status === 'suggested' ? (
                    <button
                      type="button"
                      onClick={() => onApproveLead(selectedEdge.id)}
                      className="min-h-[32px] px-3.5 rounded-full bg-[var(--accent)] hover:opacity-90 text-white text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Approve</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onUnverifyRelation(selectedEdge.id)}
                      className="min-h-[30px] px-3 rounded-full border border-[var(--border)] text-[12px] text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer"
                    >
                      Move to review
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onDismissRelation(selectedEdge.id)}
                    className="min-h-[30px] px-2.5 rounded-full text-[12px] text-[var(--ink-muted)] hover:text-[#FF3B30] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Dismiss</span>
                  </button>
                </div>

                <div className="space-y-2.5 pt-3 border-t border-[var(--border)]">
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--ink)] text-[var(--bg)] font-mono text-[10.5px] font-bold uppercase tracking-[0.08em]">
                      Evidence
                    </span>
                    <span className="text-[12px] font-medium text-[var(--ink-muted)] tabular-nums">
                      {selectedEdgeSlices.length} {selectedEdgeSlices.length === 1 ? 'slice' : 'slices'}
                    </span>
                  </div>
                  {selectedEdgeSlices.length > 0 ? (
                    selectedEdgeSlices.map((sl) => renderCompactSliceCard(sl))
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {selectedEdge.sourceIds.map((sid) => {
                        const s = sourceMap.get(sid);
                        return (
                          <button
                            key={sid}
                            type="button"
                            onClick={() => onInspectSource(sid)}
                            className="px-2.5 py-1 rounded-full border border-[var(--border)] text-[12px] font-medium cursor-pointer"
                          >
                            {s ? formatShortSourceName(s.title) : sid} ↗
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            ) : selectedNode ? (
              <>
                <div className="flex items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                      <span className="px-2 py-0.5 rounded-md bg-[var(--ink)] text-[var(--bg)] font-mono text-[10.5px] font-bold uppercase tracking-[0.06em]">
                        {selectedNode.entityTypeName}
                      </span>
                      <span className="text-[var(--ink-muted)] tabular-nums">
                        {selectedNode.sourceIds.length}{' '}
                        {selectedNode.sourceIds.length === 1 ? 'source' : 'sources'}
                      </span>
                    </div>
                    <h2 className="text-[18px] font-semibold text-[var(--ink)]">
                      {selectedNode.name}
                    </h2>
                  </div>
                  <button
                    type="button"
                    onClick={handleOpenNodeEdit}
                    aria-expanded={editingNodeId === selectedNode.id}
                    className="min-h-[30px] px-2.5 rounded-full border border-[var(--border)] text-[11.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-1 shrink-0 cursor-pointer"
                  >
                    <Pencil className="w-3 h-3" aria-hidden="true" />
                    <span>Edit</span>
                  </button>
                </div>

                {editingNodeId === selectedNode.id && (
                  <form
                    onSubmit={handleSaveNodeEdit}
                    className="rounded-xl bg-[var(--subtle)] border border-[var(--border)] p-3 space-y-2"
                  >
                    <input
                      aria-label="Canonical name"
                      type="text"
                      value={editNodeName}
                      onChange={(e) => setEditNodeName(e.target.value)}
                      className="w-full h-8 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[12px] text-[var(--ink)]"
                    />
                    <select
                      aria-label="Ontology type"
                      value={editNodeTypeId}
                      onChange={(e) => setEditNodeTypeId(e.target.value)}
                      className="w-full h-8 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2 text-[12px] text-[var(--ink)]"
                    >
                      {entityTypes.map((et) => (
                        <option key={et.id} value={et.id}>
                          {et.name}
                        </option>
                      ))}
                    </select>
                    {graph.nodes.length > 1 && (
                      <select
                        aria-label="Merge duplicate into"
                        value={mergeTargetId}
                        onChange={(e) => setMergeTargetId(e.target.value)}
                        className="w-full h-8 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2 text-[12px] text-[var(--ink)]"
                      >
                        <option value="">Keep separate</option>
                        {graph.nodes
                          .filter((n) => n.id !== selectedNode.id)
                          .map((n) => (
                            <option key={n.id} value={n.id}>
                              Merge → {n.name}
                            </option>
                          ))}
                      </select>
                    )}
                    {editNodeError && (
                      <p role="alert" className="text-[11.5px] text-[#FF3B30]">
                        {editNodeError}
                      </p>
                    )}
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setEditingNodeId(null)}
                        className="px-2 py-1 text-[11.5px] text-[var(--ink-muted)] cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        className="px-3 py-1 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[11.5px] font-medium cursor-pointer"
                      >
                        {mergeTargetId ? 'Merge' : 'Save'}
                      </button>
                    </div>
                  </form>
                )}

                {/* Connected Relations & Pending Leads */}
                {connectedEdgesForSelectedNode.length > 0 && (
                  <div className="space-y-2 pt-3 border-t border-[var(--border)]">
                    <div className="flex items-center gap-2">
                      <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--ink)] text-[var(--bg)] font-mono text-[10.5px] font-bold uppercase tracking-[0.08em]">
                        Connections
                      </span>
                      <span className="text-[12px] font-medium text-[var(--ink-muted)] tabular-nums">
                        {connectedEdgesForSelectedNode.length}
                      </span>
                    </div>
                    <div className="space-y-1.5">
                      {connectedEdgesForSelectedNode.map((edge) => {
                        const isLead = edge.status === 'suggested';
                        return (
                          <button
                            key={edge.id}
                            type="button"
                            onClick={() => onSelectGraphItem(edge.id)}
                            className={`w-full rounded-xl border px-3 py-2 text-left flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                              isLead
                                ? 'border-dashed border-[#D97706]/50 bg-[#D97706]/5 hover:border-[#D97706]'
                                : 'border-[var(--border)] bg-[var(--bg)] hover:border-[var(--accent)]/60'
                            }`}
                          >
                            <div className="min-w-0 flex items-center gap-2">
                              <span
                                aria-hidden="true"
                                className={`w-2 h-2 rounded-full shrink-0 ${
                                  isLead ? 'bg-[#D97706]' : 'bg-[var(--accent)]'
                                }`}
                              />
                              <span className="text-[12px] text-[var(--ink)] truncate">
                                <span className="font-medium">{compactEntityName(edge.fromName)}</span>{' '}
                                <span className="text-[var(--accent)] font-medium">
                                  {edge.relationLabel}
                                </span>{' '}
                                <span className="font-medium">{compactEntityName(edge.toName)}</span>
                              </span>
                            </div>
                            <span
                              className={`text-[11px] font-semibold shrink-0 ${
                                isLead
                                  ? 'text-[#B45309] dark:text-[#FBBF24]'
                                  : 'text-[var(--ink-muted)]'
                              }`}
                            >
                              {isLead ? 'Review' : 'Inspect'}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="space-y-2.5 pt-3 border-t border-[var(--border)]">
                  <div className="flex items-center gap-2">
                    <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--ink)] text-[var(--bg)] font-mono text-[10.5px] font-bold uppercase tracking-[0.08em]">
                      Evidence
                    </span>
                    <span className="text-[12px] font-medium text-[var(--ink-muted)] tabular-nums">
                      {selectedNodeSlices.length}{' '}
                      {selectedNodeSlices.length === 1 ? 'slice' : 'slices'}
                    </span>
                  </div>
                  {selectedNodeSlices.map((sl) => renderCompactSliceCard(sl))}
                </div>
              </>
            ) : (
              <p className="text-[13px] text-[var(--ink-muted)]">
                Click any node or edge to inspect evidence.
              </p>
            )}
          </aside>
        </div>
      ) : (
        /* VIEW 2: DEDICATED GROUNDED SYNTHESIS CANVAS (Control Dock + Trust Strip + Content Cards) */
        <div className="space-y-5">
          {/* Synthesis Control Dock: PRESET + CUSTOM PROMPT + QUICK EXAMPLES */}
          <div className="rounded-2xl bg-[var(--subtle)] border border-[var(--border)] overflow-hidden divide-y divide-[var(--border)]">
            <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center justify-center min-w-[76px] px-2.5 py-1 rounded-lg bg-[var(--ink)] text-[var(--bg)] font-mono text-[11px] font-bold uppercase tracking-[0.08em] shrink-0">
                  Preset
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {ARTIFACT_TABS.map((tab) => {
                    const Icon = tab.icon;
                    const active = activeArtifactKind === tab.kind;
                    return (
                      <button
                        key={tab.kind}
                        type="button"
                        onClick={() => {
                          setExpandedSectionIdx(null);
                          onGenerateArtifact(tab.kind);
                        }}
                        className={`min-h-[34px] px-3.5 rounded-full border text-[12.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-all ${
                          active
                            ? 'bg-[var(--ink)] text-[var(--bg)] border-[var(--ink)] font-semibold shadow-xs'
                            : 'bg-[var(--surface-solid)] border-[var(--border)] text-[var(--ink)] hover:border-[var(--ink-muted)]'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                        <span>{tab.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleCopyMarkdown}
                  className="min-h-[32px] px-3 rounded-full border border-[var(--border)] bg-[var(--surface-solid)] text-[var(--ink)] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {copiedMd ? (
                    <Check className="w-3.5 h-3.5 text-[#34C759]" aria-hidden="true" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>{copiedMd ? 'Copied' : 'Copy MD'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleDownloadMarkdown}
                  aria-label="Download Markdown"
                  className="min-h-[32px] px-2.5 rounded-full border border-[var(--border)] bg-[var(--surface-solid)] text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="px-4 py-3 space-y-2.5">
              <form onSubmit={handleCustomSynthesisSubmit} className="flex flex-wrap sm:flex-nowrap items-center gap-2.5">
                <span className="inline-flex items-center justify-center min-w-[76px] px-2.5 py-1 rounded-lg bg-[var(--accent)] text-white font-mono text-[11px] font-bold uppercase tracking-[0.08em] shrink-0">
                  Prompt
                </span>
                <div className="flex-1 min-w-[180px] flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface-solid)] px-3.5 h-9 focus-within:border-[var(--accent)]">
                  <Sparkles className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" aria-hidden="true" />
                  <input
                    type="text"
                    value={customDraft}
                    onChange={(e) => setCustomDraft(e.target.value)}
                    placeholder="Ask for a custom verified brief..."
                    className="flex-1 bg-transparent border-0 text-[12.5px] text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!customDraft.trim()}
                  className="min-h-[34px] px-4 rounded-full bg-[var(--accent)] disabled:opacity-40 text-white text-[12px] font-semibold cursor-pointer"
                >
                  Draft
                </button>
              </form>

              <div className="flex flex-wrap items-center gap-1.5 sm:pl-[86px]">
                <span className="text-[11.5px] text-[var(--ink-muted)] mr-0.5">Try:</span>
                {QUICK_SYNTHESIS_PROMPTS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => {
                      setCustomDraft(preset.prompt);
                      setExpandedSectionIdx(null);
                      onGenerateArtifact('custom', preset.prompt);
                    }}
                    className="px-2.5 py-1 rounded-full bg-[var(--surface-solid)] border border-[var(--border)] hover:border-[var(--accent)] text-[11.5px] font-medium text-[var(--ink)] cursor-pointer transition-colors"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <section className="rounded-2xl bg-[var(--surface)] border border-[var(--border)] p-5 md:p-6 space-y-5">
            {artifact && (
              <div className="space-y-4">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
                      {artifact.title}
                    </h2>
                  </div>

                  {/* Clear Grounded Trust Strip */}
                  <div className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#34C759]/12 text-[#248A3D] dark:text-[#30D158] font-medium">
                      <ShieldCheck className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>
                        Grounded in {artifact.groundedEdgeCount} verified{' '}
                        {artifact.groundedEdgeCount === 1 ? 'link' : 'links'} across{' '}
                        {artifact.groundedNodeCount} nodes
                      </span>
                    </span>

                    {totalPendingLeadCount > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          onSetIncludeSuggested(true);
                          setStudioView('graph');
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[#D97706]/12 text-[#B45309] dark:text-[#FBBF24] hover:bg-[#D97706]/20 font-medium cursor-pointer transition-colors"
                      >
                        <span>
                          {totalPendingLeadCount} pending{' '}
                          {totalPendingLeadCount === 1 ? 'lead' : 'leads'} excluded · Review
                        </span>
                        <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Scannable 1-Line Takeaway Cards (Click to Expand Full Grounded Prose) */}
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
                  {artifact.sections.map((sec, idx) => {
                    const isExp = expandedSectionIdx === idx;
                    return (
                      <div
                        key={sec.heading}
                        className="rounded-2xl bg-[var(--bg)] border border-[var(--border)] p-4 flex flex-col justify-between gap-3"
                      >
                        <div className="space-y-1.5">
                          <button
                            type="button"
                            aria-expanded={isExp}
                            onClick={() => setExpandedSectionIdx(isExp ? null : idx)}
                            className="w-full text-left flex items-start justify-between gap-2 cursor-pointer group"
                          >
                            <h3 className="text-[13.5px] font-semibold text-[var(--ink)] group-hover:text-[var(--accent)]">
                              {sec.heading}
                            </h3>
                            {isExp ? (
                              <ChevronUp className="w-4 h-4 text-[var(--ink-muted)] shrink-0 mt-0.5" aria-hidden="true" />
                            ) : (
                              <ChevronDown className="w-4 h-4 text-[var(--ink-muted)] shrink-0 mt-0.5" aria-hidden="true" />
                            )}
                          </button>

                          <p className="text-[13px] font-medium text-[var(--ink-muted)] leading-snug">
                            {sec.takeaway}
                          </p>

                          {isExp && (
                            <p className="pt-2 border-t border-[var(--border)] text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
                              {sec.body}
                            </p>
                          )}
                        </div>

                        {(sec.citedEdgeIds.length > 0 || sec.citedNodeIds.length > 0) && (
                          <div className="pt-2.5 border-t border-[var(--border)] flex flex-wrap items-center gap-1.5">
                            {sec.citedEdgeIds.map((eid) => {
                              const matchedEdge = graph.edges.find((e) => e.id === eid);
                              const edgeText = matchedEdge
                                ? matchedEdge.relationLabel
                                : 'verified link';
                              return (
                                <button
                                  key={eid}
                                  type="button"
                                  onClick={() => {
                                    onSelectGraphItem(eid);
                                    setStudioView('graph');
                                  }}
                                  className="text-[11.5px] font-medium px-2.5 py-0.5 rounded-md bg-[var(--surface-solid)] border border-[var(--border)] text-[var(--accent)] hover:border-[var(--accent)] cursor-pointer"
                                >
                                  {edgeText}
                                </button>
                              );
                            })}
                            {sec.citedNodeIds.map((nid) => {
                              const nName = graph.nodes.find((n) => n.id === nid)?.name ?? nid;
                              return (
                                <button
                                  key={nid}
                                  type="button"
                                  onClick={() => {
                                    onSelectGraphItem(nid);
                                    setStudioView('graph');
                                  }}
                                  className="text-[11.5px] font-medium px-2.5 py-0.5 rounded-md bg-[var(--surface-solid)] border border-[var(--border)] text-[var(--ink)] hover:border-[var(--ink-muted)] cursor-pointer"
                                >
                                  {nName}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Compact "+ Next Evidence" Pill Row */}
                {artifact.evidenceGaps.length > 0 && (
                  <div className="pt-3 border-t border-[var(--border)] flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--ink)] text-[var(--bg)] font-mono text-[10.5px] font-bold uppercase tracking-[0.08em] mr-0.5">
                      Next
                    </span>
                    {artifact.evidenceGaps.slice(0, 3).map((gap) => (
                      <button
                        key={gap.id}
                        type="button"
                        title={gap.detail}
                        onClick={() => {
                          if (gap.actionType === 'review_lead') {
                            onSetIncludeSuggested(true);
                            setStudioView('graph');
                          }
                          onTriggerGapAction(gap);
                        }}
                        className="min-h-[30px] px-3 rounded-full bg-[var(--bg)] border border-[var(--border)] hover:border-[var(--accent)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer transition-colors"
                      >
                        <Plus className="w-3 h-3 text-[var(--accent)]" aria-hidden="true" />
                        <span>{gap.label}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
