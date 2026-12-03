import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Edit3,
  FileJson,
  Loader2,
  MessageSquare,
  Plus,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type {
  AgentActionChip,
  AgentMessage,
  EvidenceGapAction,
  GeneratedArtifact,
  PageUpdateNotice,
  StageId,
} from '../domain/data';
import type {
  ModelOnboardingStatus,
  TaskModelSlot,
} from '../domain/apiTypes';
import type { DerivedKnowledgeGraph } from '../domain/workspace';
import {
  downloadArtifactMarkdown,
  getArtifactMarkdownUrl,
} from '../api/client';
import { SidekickModelSetupCard } from './SidekickModelSetupCard';

export interface AgentWorkingState {
  prompt: string;
  promptPersisted?: boolean;
  steps: string[];
  skillChain?: string[];
  activeStepIdx: number;
  activeSkill?: string;
  streamingText?: string;
  pageUpdate?: PageUpdateNotice | null;
}

export interface AgentRailProps {
  projectId?: string;
  stage: StageId;
  contextLabel: string;
  messages: AgentMessage[];
  graph: DerivedKnowledgeGraph;
  open: boolean;
  workingState: AgentWorkingState | null;
  recentPageUpdate: PageUpdateNotice | null;
  artifactHistory?: GeneratedArtifact[];
  modelStatus?: ModelOnboardingStatus | null;
  modelSetupOpen?: boolean;
  setupRequiredSlot?: TaskModelSlot | null;
  onCloseModelSetup?: () => void;
  onModelStatusUpdated?: (next: ModelOnboardingStatus) => void;
  onRewriteArtifactSection?: (
    artifact: GeneratedArtifact,
    sectionIndex: number,
    instruction: string,
  ) => void;
  onExportProjectJson?: () => void;
  onToggleOpen: (nextOpen: boolean) => void;
  onSendMessage: (text: string) => void;
  onTriggerAction: (action: AgentActionChip) => void;
  onTraceGraphItem: (itemId: string) => void;
  onTriggerGapAction: (gap: EvidenceGapAction) => void;
}

const STAGE_PROMPTS: Record<
  StageId,
  ReadonlyArray<{ label: string; prompt: string }>
> = {
  sources: [
    {
      label: 'Focus #WO-612 tension',
      prompt: 'Focus the #WO-612 repair tension slices',
    },
    { label: 'Only video', prompt: 'Filter Curate to video slices only' },
    {
      label: 'Add R-04 photo',
      prompt: 'Add R-04 inspection photo into this investigation',
    },
    { label: 'Restore all', prompt: 'Restore all slices in Curate' },
    { label: 'Model setup', prompt: '配置模型' },
  ],
  ontology: [
    {
      label: 'Safety & Perception',
      prompt: 'Switch to the Safety & Perception lens',
    },
    {
      label: 'Maintenance Chain',
      prompt: 'Switch to the Maintenance Chain lens',
    },
    {
      label: 'Add Community Trust',
      prompt: 'Explore another angle focusing on Community Trust',
    },
    {
      label: 'Compare lenses',
      prompt: 'Compare Safety & Perception vs. Maintenance Chain lenses',
    },
    { label: 'Model setup', prompt: '配置模型' },
  ],
  studio: [
    {
      label: 'Highlight tensions',
      prompt: 'Highlight tensions and hypotheses on the graph',
    },
    {
      label: 'Research Framework',
      prompt: 'Draft a Research Framework from the current graph',
    },
    {
      label: 'Timeline',
      prompt: 'Draft a chronological timeline from the current graph',
    },
    {
      label: 'Add R-04 photo',
      prompt: 'Add R-04 inspection photo to the graph',
    },
    {
      label: 'Spot gaps',
      prompt: 'What evidence is still missing from our graph?',
    },
    { label: 'Model setup', prompt: '配置模型' },
  ],
};

const STAGE_PLACEHOLDER: Record<StageId, string> = {
  sources: 'Filter slices, focus tensions, or ingest a new source…',
  ontology: 'Switch lenses, add a dimension, or reframe this ontology…',
  studio:
    'Highlight links, govern entities via natural language, or draft a framework / brief / timeline…',
};

const STAGE_COMPACT_HINT: Record<StageId, string> = {
  sources: 'Ask Sidekick…',
  ontology: 'Ask Sidekick…',
  studio: 'Ask Sidekick…',
};

function buildArtifactFallbackMarkdown(artifact: GeneratedArtifact): string {
  if (artifact.markdownContent && artifact.markdownContent.trim().length > 0) {
    return artifact.markdownContent;
  }
  const lines: string[] = [
    `# ${artifact.title}`,
    '',
    `> ${artifact.subtitle}`,
    '',
  ];
  for (const sec of artifact.sections) {
    lines.push(`## ${sec.heading}`, '', sec.body, '');
  }
  return `${lines.join('\n').trim()}\n`;
}

function SidekickDeliverableCard({
  projectId,
  artifact,
  markdown,
  artifactHistory,
  graph,
  onTraceGraphItem,
  onTriggerGapAction,
  onRewriteSection,
  onExportProjectJson,
}: {
  projectId?: string;
  artifact: GeneratedArtifact;
  markdown: string;
  artifactHistory?: GeneratedArtifact[];
  graph: DerivedKnowledgeGraph;
  onTraceGraphItem: (itemId: string) => void;
  onTriggerGapAction: (gap: EvidenceGapAction) => void;
  onRewriteSection?: (
    artifact: GeneratedArtifact,
    sectionIndex: number,
    instruction: string,
  ) => void;
  onExportProjectJson?: () => void;
}) {
  const matchingVersions = useMemo(() => {
    const pool = (artifactHistory ?? []).filter((a) => a.kind === artifact.kind);
    const byKey = new Map<string, GeneratedArtifact>();
    for (const item of pool) {
      const key = item.id ?? `v-${item.versionNo ?? 1}-${item.title}`;
      byKey.set(key, item);
    }
    const selfKey = artifact.id ?? `v-${artifact.versionNo ?? 1}-${artifact.title}`;
    if (!byKey.has(selfKey)) {
      byKey.set(selfKey, artifact);
    }
    return Array.from(byKey.values()).sort(
      (a, b) => (a.versionNo ?? 1) - (b.versionNo ?? 1),
    );
  }, [artifact, artifactHistory]);

  const initialVerIdx = useMemo(() => {
    const idx = matchingVersions.findIndex(
      (v) =>
        (artifact.id && v.id === artifact.id) ||
        (artifact.versionNo !== undefined && v.versionNo === artifact.versionNo),
    );
    return idx >= 0 ? idx : matchingVersions.length - 1;
  }, [artifact.id, artifact.versionNo, matchingVersions]);

  const [selectedVerIdx, setSelectedVerIdx] = useState<number>(initialVerIdx);
  const [expandedIdx, setExpandedIdx] = useState<number | null>(0);
  const [copied, setCopied] = useState(false);
  const [rewriteIdx, setRewriteIdx] = useState<number | null>(null);
  const [rewriteDraft, setRewriteDraft] = useState('');

  useEffect(() => {
    setSelectedVerIdx(initialVerIdx);
  }, [initialVerIdx]);

  const activeArtifact = matchingVersions[selectedVerIdx] ?? artifact;
  const activeMarkdown =
    activeArtifact === artifact
      ? markdown || buildArtifactFallbackMarkdown(activeArtifact)
      : buildArtifactFallbackMarkdown(activeArtifact);

  const versionNo = activeArtifact.versionNo ?? selectedVerIdx + 1;
  const slug =
    (activeArtifact.title || 'fieldnotes-brief')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'fieldnotes-brief';
  const downloadFilename = `${slug}-v${versionNo}.md`;
  const serverMarkdownUrl =
    projectId && activeArtifact.id
      ? getArtifactMarkdownUrl(projectId, activeArtifact.id)
      : null;

  const handleCopy = async () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(activeMarkdown);
      } catch {
        // Ignore clipboard permission errors in sandboxed iframes
      }
    }
    setCopied(true);
    if (typeof window !== 'undefined') {
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

  const handleDownload = async () => {
    await downloadArtifactMarkdown(
      projectId ?? '',
      activeArtifact.id,
      activeMarkdown,
      downloadFilename,
    );
  };

  const handleRewriteSubmit = (e: React.FormEvent, secIdx: number) => {
    e.preventDefault();
    const clean = rewriteDraft.trim();
    if (!clean) return;
    onRewriteSection?.(activeArtifact, secIdx, clean);
    setRewriteDraft('');
    setRewriteIdx(null);
  };

  return (
    <div
      data-testid="sidekick-deliverable-card"
      className="mt-2 rounded-2xl border border-[var(--border)] bg-[var(--surface-solid)] p-3.5 space-y-2.5 text-[var(--ink)]"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[13px] font-semibold leading-snug text-[var(--ink)]">
              {activeArtifact.title}
            </h3>

            {matchingVersions.length > 1 ? (
              <div
                role="group"
                aria-label="Deliverable versions"
                data-testid="deliverable-version-switcher"
                className="inline-flex items-center gap-0.5 p-0.5 rounded-full lg-track"
              >
                {matchingVersions.map((ver, idx) => {
                  const vNum = ver.versionNo ?? idx + 1;
                  const active = idx === selectedVerIdx;
                  return (
                    <button
                      key={ver.id ?? `v-${vNum}`}
                      type="button"
                      aria-pressed={active}
                      data-testid={`deliverable-version-v${vNum}`}
                      onClick={() => setSelectedVerIdx(idx)}
                      className={`px-2 py-0.5 rounded-full font-mono text-[10.5px] cursor-pointer transition-all ${
                        active
                          ? 'lg-pill-active font-semibold text-[var(--accent)]'
                          : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                      }`}
                    >
                      v{vNum}
                    </button>
                  );
                })}
              </div>
            ) : (
              <span className="px-2 py-0.5 rounded-full bg-[var(--subtle)] font-mono text-[10.5px] font-medium text-[var(--ink-muted)]">
                v{versionNo}
              </span>
            )}
          </div>

          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#34C759]/12 text-[#248A3D] dark:text-[#30D158] text-[11px] font-medium">
            <ShieldCheck className="w-3 h-3 shrink-0" aria-hidden="true" />
            <span>
              Grounded in {activeArtifact.groundedEdgeCount}{' '}
              {activeArtifact.groundedEdgeCount === 1 ? 'link' : 'links'} ·{' '}
              {activeArtifact.groundedNodeCount} entities
            </span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="lg-btn min-h-[26px] px-2.5 rounded-full text-[11px] font-medium text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer"
          >
            {copied ? (
              <Check className="w-3 h-3 text-[#34C759]" aria-hidden="true" />
            ) : (
              <Copy
                className="w-3 h-3 text-[var(--ink-muted)]"
                aria-hidden="true"
              />
            )}
            <span>{copied ? 'Copied' : 'Copy MD'}</span>
          </button>

          {serverMarkdownUrl ? (
            <a
              href={serverMarkdownUrl}
              download={downloadFilename}
              data-testid="deliverable-download-md"
              onClick={(e) => {
                e.preventDefault();
                void handleDownload();
              }}
              aria-label="Download Markdown"
              title="Download Traced Markdown"
              className="lg-btn min-h-[26px] px-2 rounded-full text-[11px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer"
            >
              <Download className="w-3 h-3" aria-hidden="true" />
              <span>MD</span>
            </a>
          ) : (
            <button
              type="button"
              data-testid="deliverable-download-md"
              onClick={() => void handleDownload()}
              aria-label="Download Markdown"
              title="Download Markdown"
              className="lg-btn min-h-[26px] px-2 rounded-full text-[11px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer"
            >
              <Download className="w-3 h-3" aria-hidden="true" />
              <span>MD</span>
            </button>
          )}

          {onExportProjectJson && (
            <button
              type="button"
              data-testid="deliverable-export-json"
              onClick={onExportProjectJson}
              title="Export full project JSON backup"
              className="lg-btn min-h-[26px] px-2 rounded-full text-[11px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer"
            >
              <FileJson className="w-3 h-3" aria-hidden="true" />
              <span>JSON</span>
            </button>
          )}
        </div>
      </div>

      <div className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--bg)]/60 overflow-hidden">
        {activeArtifact.sections.map((sec, idx) => {
          const isExp = expandedIdx === idx;
          const isRewriting = rewriteIdx === idx;
          return (
            <div key={`${idx}-${sec.heading}`} className="p-2.5 space-y-1.5">
              <div className="flex items-start justify-between gap-2">
                <button
                  type="button"
                  aria-expanded={isExp}
                  onClick={() => setExpandedIdx(isExp ? null : idx)}
                  className="flex-1 min-w-0 text-left flex items-start justify-between gap-2 cursor-pointer group"
                >
                  <div className="min-w-0 space-y-0.5">
                    <p className="text-[12px] font-semibold text-[var(--ink)] group-hover:text-[var(--accent)]">
                      {sec.heading}
                    </p>
                    <p className="text-[11.5px] text-[var(--ink-muted)] leading-snug">
                      {sec.takeaway}
                    </p>
                  </div>
                  {isExp ? (
                    <ChevronUp
                      className="w-3.5 h-3.5 text-[var(--ink-muted)] shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                  ) : (
                    <ChevronDown
                      className="w-3.5 h-3.5 text-[var(--ink-muted)] shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                  )}
                </button>

                {onRewriteSection && (
                  <button
                    type="button"
                    data-testid={`rewrite-section-btn-${idx}`}
                    onClick={() => {
                      setRewriteIdx(isRewriting ? null : idx);
                      setRewriteDraft('');
                    }}
                    title="Rewrite this section inline"
                    className="lg-btn min-h-[22px] px-2 rounded-full text-[10.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--accent)] inline-flex items-center gap-1 shrink-0 cursor-pointer"
                  >
                    <Edit3 className="w-2.5 h-2.5" aria-hidden="true" />
                    <span>Rewrite</span>
                  </button>
                )}
              </div>

              <div className="fn-accordion" data-open={isExp ? 'true' : 'false'}>
                <div className="fn-accordion-inner">
                  <p className="pt-1.5 border-t border-[var(--border)] text-[12px] leading-relaxed text-[var(--ink-secondary)]">
                    {sec.body}
                  </p>
                </div>
              </div>

              {isRewriting && (
                <form
                  onSubmit={(e) => handleRewriteSubmit(e, idx)}
                  className="pt-1.5 flex items-center gap-1.5"
                >
                  <input
                    type="text"
                    value={rewriteDraft}
                    onChange={(e) => setRewriteDraft(e.target.value)}
                    placeholder={`Instruction for "${sec.heading}" (e.g. emphasize hardware root cause)…`}
                    aria-label={`Rewrite instruction for ${sec.heading}`}
                    className="flex-1 min-w-0 h-7 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[11.5px] text-[var(--ink)]"
                  />
                  <button
                    type="submit"
                    disabled={!rewriteDraft.trim()}
                    className="min-h-[28px] px-2.5 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-40 text-white text-[11px] font-semibold cursor-pointer"
                  >
                    Apply
                  </button>
                </form>
              )}

              {(sec.citedEdgeIds.length > 0 || sec.citedNodeIds.length > 0) && (
                <div className="pt-1 flex flex-wrap gap-1">
                  {sec.citedEdgeIds.map((eid) => {
                    const edge = graph.edges.find((e) => e.id === eid);
                    if (!edge) return null;
                    return (
                      <button
                        key={eid}
                        type="button"
                        onClick={() => onTraceGraphItem(eid)}
                        className="px-2 py-0.5 rounded-full bg-[var(--surface-solid)] border border-[var(--border)] hover:border-[var(--accent)] text-[11px] font-medium text-[var(--accent)] cursor-pointer"
                      >
                        {edge.relationLabel}
                      </button>
                    );
                  })}
                  {sec.citedNodeIds.map((nid) => {
                    const node = graph.nodes.find((n) => n.id === nid);
                    if (!node) return null;
                    return (
                      <button
                        key={nid}
                        type="button"
                        onClick={() => onTraceGraphItem(nid)}
                        className="px-2 py-0.5 rounded-full bg-[var(--surface-solid)] border border-[var(--border)] hover:border-[var(--ink-muted)] text-[11px] font-medium text-[var(--ink)] cursor-pointer"
                      >
                        {node.name}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {activeArtifact.evidenceGaps.length > 0 && (
        <div className="pt-0.5 flex flex-wrap items-center gap-1.5">
          <span className="lg-eyebrow">Next</span>
          {activeArtifact.evidenceGaps.slice(0, 3).map((gap) => (
            <button
              key={gap.id}
              type="button"
              title={gap.detail}
              onClick={() => onTriggerGapAction(gap)}
              className="lg-btn min-h-[24px] px-2.5 rounded-full text-[11px] font-medium text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer"
            >
              <Plus
                className="w-2.5 h-2.5 text-[var(--accent)]"
                aria-hidden="true"
              />
              <span>{gap.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Refractive Apple Liquid Glass Sidekick Capsule:
 * Rests weightlessly as a compact pill at bottom center so core research content commands 100% attention.
 * Clicking zooms open a frosted composer + upward thread; outside click or Esc shrinks it back down
 * (strictly guarded when `SidekickModelSetupCard` is open or SSE streaming is active).
 */
export function AgentRail({
  projectId,
  stage,
  contextLabel,
  messages,
  graph,
  open,
  workingState,
  recentPageUpdate,
  artifactHistory,
  modelStatus = null,
  modelSetupOpen,
  setupRequiredSlot = null,
  onCloseModelSetup,
  onModelStatusUpdated,
  onRewriteArtifactSection,
  onExportProjectJson,
  onToggleOpen,
  onSendMessage,
  onTriggerAction,
  onTraceGraphItem,
  onTriggerGapAction,
}: AgentRailProps) {
  const [draft, setDraft] = useState('');
  const [dockExpanded, setDockExpanded] = useState(false);
  const dockRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const latestSetupMsgIdx = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.modelSetupCard) {
        return i;
      }
    }
    return -1;
  }, [messages]);

  const isSetupCardVisible =
    modelSetupOpen !== undefined ? modelSetupOpen : latestSetupMsgIdx !== -1;
  const threadOpen = open || isSetupCardVisible || Boolean(workingState);
  const isExpanded = dockExpanded || threadOpen;

  useEffect(() => {
    if (threadOpen && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [
    messages.length,
    workingState?.activeStepIdx,
    workingState?.prompt,
    workingState?.streamingText,
    threadOpen,
    isSetupCardVisible,
  ]);

  useEffect(() => {
    if (!isExpanded || typeof document === 'undefined') return;
    const onPointerDown = (e: PointerEvent) => {
      if (workingState || isSetupCardVisible || draft.trim()) return;
      const target = e.target as Node | null;
      if (dockRef.current && target && !dockRef.current.contains(target)) {
        setDockExpanded(false);
        if (open) onToggleOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (workingState) return;
        if (isSetupCardVisible) {
          onCloseModelSetup?.();
        }
        setDockExpanded(false);
        if (open) onToggleOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [
    isExpanded,
    open,
    workingState,
    isSetupCardVisible,
    draft,
    onToggleOpen,
    onCloseModelSetup,
  ]);

  const handleActivateDock = (alsoOpenThread = false) => {
    setDockExpanded(true);
    if (alsoOpenThread) onToggleOpen(true);
    if (typeof window !== 'undefined') {
      window.setTimeout(() => {
        textareaRef.current?.focus();
      }, 60);
    }
  };

  const handleMinimizeDock = () => {
    if (isSetupCardVisible) {
      onCloseModelSetup?.();
    }
    setDockExpanded(false);
    if (open) onToggleOpen(false);
  };

  const submitDraft = () => {
    const clean = draft.trim();
    if (!clean || workingState) return;
    setDockExpanded(true);
    onSendMessage(clean);
    setDraft('');
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    submitDraft();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && (!e.shiftKey || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submitDraft();
    }
  };

  const handleFallbackSectionRewrite = (
    art: GeneratedArtifact,
    secIdx: number,
    instruction: string,
  ) => {
    if (onRewriteArtifactSection) {
      onRewriteArtifactSection(art, secIdx, instruction);
      return;
    }
    const secTitle = art.sections[secIdx]?.heading ?? `Section ${secIdx + 1}`;
    onSendMessage(`Rewrite section "${secTitle}" of ${art.title}: ${instruction}`);
  };

  const userTurnCount = messages.filter((m) => m.role === 'user').length;
  const activeStepText = workingState
    ? (workingState.steps[workingState.activeStepIdx] ?? workingState.steps[0])
    : null;

  return (
    <section
      aria-label="Sidekick Command & Chat Dock"
      className="fixed bottom-[64px] md:bottom-5 left-1/2 -translate-x-1/2 z-40 w-[calc(100%-24px)] flex justify-center pointer-events-none"
    >
      <div
        ref={dockRef}
        className={`fn-dock-shell lg-dock pointer-events-auto w-full overflow-hidden ${
          isExpanded
            ? 'max-w-[680px] rounded-[26px] scale-100'
            : 'max-w-[320px] rounded-full scale-[0.97] hover:scale-100'
        }`}
      >
        {!isExpanded ? (
          /* Quiet Weightless Resting Pill */
          <button
            type="button"
            onClick={() => handleActivateDock(false)}
            aria-label="Expand Sidekick input"
            className="w-full px-4 py-2 flex items-center justify-between gap-2.5 text-left cursor-pointer group"
          >
            <div className="min-w-0 flex items-center gap-2 text-[12.5px]">
              <Sparkles
                className="w-3.5 h-3.5 text-[var(--accent)] shrink-0 transition-transform duration-200 group-hover:scale-110"
                aria-hidden="true"
              />
              {recentPageUpdate ? (
                <span className="inline-flex items-center gap-1.5 font-medium text-[#15803D] dark:text-[#30D158] truncate">
                  <CheckCircle2
                    className="w-3.5 h-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span className="truncate">{recentPageUpdate.summary}</span>
                </span>
              ) : (
                <span className="text-[var(--ink-muted)] group-hover:text-[var(--ink)] transition-colors truncate">
                  {STAGE_COMPACT_HINT[stage]}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {userTurnCount > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-[var(--subtle)] text-[10.5px] font-mono font-medium text-[var(--ink-muted)] tabular-nums">
                  {messages.length}
                </span>
              )}
              <span
                aria-hidden="true"
                className="h-6 w-6 rounded-full bg-[var(--accent)]/12 text-[var(--accent)] group-hover:bg-[var(--accent)] group-hover:text-white inline-flex items-center justify-center transition-all duration-200"
              >
                <ArrowUp className="w-3.5 h-3.5" />
              </span>
            </div>
          </button>
        ) : (
          /* Expanded Refractive Liquid Glass Sheet */
          <div className="fn-reveal">
            <div
              className="fn-accordion"
              data-open={threadOpen ? 'true' : 'false'}
            >
              <div className="fn-accordion-inner">
                <div className="border-b border-[var(--border)]">
                  <div className="px-4 py-2.5 border-b border-[var(--border)] flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Sparkles
                        className="w-3.5 h-3.5 text-[var(--accent)] shrink-0"
                        aria-hidden="true"
                      />
                      <span className="text-[12.5px] font-semibold text-[var(--ink)] shrink-0">
                        Sidekick
                      </span>
                      <span className="text-[11.5px] text-[var(--ink-muted)] truncate">
                        · {contextLabel}
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={handleMinimizeDock}
                      aria-label="Minimize Sidekick"
                      title="Minimize (Esc)"
                      className="min-h-[26px] px-2.5 rounded-full text-[11.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] inline-flex items-center gap-1 cursor-pointer transition-colors shrink-0"
                    >
                      <span>Minimize</span>
                      <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>

                  <div
                    ref={scrollRef}
                    className="max-h-[44dvh] overflow-y-auto px-4 py-3 space-y-2.5"
                  >
                    {messages.map((msg, idx) => {
                      const renderSetupHere =
                        isSetupCardVisible && idx === latestSetupMsgIdx;
                      const showReopenSetupBtn =
                        Boolean(msg.modelSetupCard) && !renderSetupHere;

                      return (
                        <div
                          key={`${idx}-${msg.id}`}
                          className={`rounded-2xl px-3.5 py-2.5 space-y-2 text-[12.5px] leading-relaxed ${
                            msg.role === 'user'
                              ? 'bg-[var(--accent)] text-white ml-12 shadow-xs'
                              : 'bg-[var(--surface-solid)] text-[var(--ink)] border border-[var(--border)]'
                          }`}
                        >
                          {msg.pageUpdate && (
                            <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#34C759]/12 text-[#15803D] dark:text-[#30D158] text-[11px] font-semibold">
                              <CheckCircle2
                                className="w-3 h-3 shrink-0"
                                aria-hidden="true"
                              />
                              <span>Updated · {msg.pageUpdate.summary}</span>
                            </div>
                          )}

                          <p>{msg.text}</p>

                          {renderSetupHere && (
                            <SidekickModelSetupCard
                              modelStatus={modelStatus}
                              requiredSlot={setupRequiredSlot}
                              onStatusUpdated={onModelStatusUpdated}
                              onClose={onCloseModelSetup}
                            />
                          )}

                          {showReopenSetupBtn && (
                            <div>
                              <button
                                type="button"
                                onClick={() =>
                                  onTriggerAction({
                                    id: `reopen-setup-${idx}-${msg.id}`,
                                    label: 'Configure Model Slots',
                                    actionType: 'open_model_setup',
                                    payload: 'card',
                                  })
                                }
                                className="lg-btn min-h-[26px] px-3 rounded-full text-[11.5px] font-semibold text-[var(--accent)] inline-flex items-center gap-1.5 cursor-pointer"
                              >
                                <Sparkles
                                  className="w-3 h-3 shrink-0"
                                  aria-hidden="true"
                                />
                                <span>Configure Model Slots · 配置模型</span>
                              </button>
                            </div>
                          )}

                          {msg.artifact && (
                            <SidekickDeliverableCard
                              projectId={projectId}
                              artifact={msg.artifact}
                              markdown={
                                msg.artifactMarkdown ??
                                buildArtifactFallbackMarkdown(msg.artifact)
                              }
                              artifactHistory={artifactHistory}
                              graph={graph}
                              onTraceGraphItem={onTraceGraphItem}
                              onTriggerGapAction={onTriggerGapAction}
                              onRewriteSection={handleFallbackSectionRewrite}
                              onExportProjectJson={onExportProjectJson}
                            />
                          )}

                          {msg.actions && msg.actions.length > 0 && (
                            <div className="flex flex-wrap gap-1.5 pt-1">
                              {msg.actions.map((act) => (
                                <button
                                  key={act.id}
                                  type="button"
                                  onClick={() => onTriggerAction(act)}
                                  className="lg-btn min-h-[26px] px-2.5 rounded-full text-[11.5px] font-medium text-[var(--accent)] cursor-pointer inline-flex items-center gap-1"
                                >
                                  <Sparkles
                                    className="w-3 h-3 shrink-0"
                                    aria-hidden="true"
                                  />
                                  <span>{act.label}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}

                    {/* Dedicated single-instance Setup Card when opened directly without a setup message */}
                    {isSetupCardVisible && latestSetupMsgIdx === -1 && (
                      <SidekickModelSetupCard
                        modelStatus={modelStatus}
                        requiredSlot={setupRequiredSlot}
                        onStatusUpdated={onModelStatusUpdated}
                        onClose={onCloseModelSetup}
                      />
                    )}

                    {workingState && (
                      <>
                        {!workingState.promptPersisted && (
                          <div className="rounded-2xl px-3.5 py-2.5 text-[12.5px] leading-relaxed bg-[var(--accent)] text-white ml-12 shadow-xs">
                            <p>{workingState.prompt}</p>
                          </div>
                        )}

                        <div
                          role="status"
                          aria-live="polite"
                          data-testid="sidekick-working-card"
                          className="rounded-2xl px-3.5 py-2.5 bg-[var(--surface-solid)] border border-[var(--border)] space-y-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2 text-[11.5px] font-semibold text-[var(--accent)]">
                              <Loader2
                                className="w-3.5 h-3.5 animate-spin shrink-0"
                                aria-hidden="true"
                              />
                              <span>Updating workspace…</span>
                            </div>

                            {workingState.activeSkill && (
                              <span className="px-2 py-0.5 rounded-full bg-[var(--subtle)] font-mono text-[10.5px] text-[var(--ink-muted)]">
                                {workingState.activeSkill}
                              </span>
                            )}
                          </div>

                          {workingState.pageUpdate && (
                            <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#34C759]/12 text-[#15803D] dark:text-[#30D158] text-[11px] font-semibold">
                              <CheckCircle2
                                className="w-3 h-3 shrink-0"
                                aria-hidden="true"
                              />
                              <span>
                                Updated · {workingState.pageUpdate.summary}
                              </span>
                            </div>
                          )}

                          <div className="space-y-1 pl-5">
                            {workingState.steps.map((step, idx) => {
                              const done = idx < workingState.activeStepIdx;
                              const active = idx === workingState.activeStepIdx;
                              return (
                                <div
                                  key={`${idx}-${step}`}
                                  className={`flex items-center gap-1.5 text-[11.5px] transition-opacity ${
                                    done
                                      ? 'text-[#15803D] dark:text-[#30D158]'
                                      : active
                                        ? 'text-[var(--ink)] font-medium'
                                        : 'text-[var(--ink-muted)] opacity-55'
                                  }`}
                                >
                                  {done ? (
                                    <Check
                                      className="w-3 h-3 shrink-0"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <span
                                      aria-hidden="true"
                                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                                        active
                                          ? 'bg-[var(--accent)] animate-pulse'
                                          : 'bg-[var(--ink-muted)]/50'
                                      }`}
                                    />
                                  )}
                                  <span>{step}</span>
                                </div>
                              );
                            })}
                          </div>

                          {workingState.streamingText && (
                            <p
                              data-testid="sidekick-streaming-text"
                              className="pt-2 border-t border-[var(--border)] text-[12.5px] leading-relaxed text-[var(--ink)] whitespace-pre-wrap"
                            >
                              {workingState.streamingText}
                            </p>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {!threadOpen && (
              <div className="px-4 pt-2.5 pb-1 flex items-center justify-between gap-2">
                <div className="min-w-0 flex items-center gap-1.5 text-[11.5px]">
                  {workingState ? (
                    <span className="inline-flex items-center gap-1.5 font-medium text-[var(--accent)] truncate">
                      <Loader2
                        className="w-3 h-3 animate-spin shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate">{activeStepText}</span>
                    </span>
                  ) : recentPageUpdate ? (
                    <span className="inline-flex items-center gap-1.5 font-medium text-[#15803D] dark:text-[#30D158] truncate">
                      <CheckCircle2
                        className="w-3 h-3 shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        Updated · {recentPageUpdate.summary}
                      </span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-[var(--ink-muted)] truncate">
                      <Sparkles
                        className="w-3 h-3 text-[var(--accent)] shrink-0"
                        aria-hidden="true"
                      />
                      <span className="font-medium text-[var(--ink)] shrink-0">
                        Sidekick
                      </span>
                      <span className="truncate">· {contextLabel}</span>
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => onToggleOpen(true)}
                    aria-label="Expand Sidekick conversation"
                    className="px-2 py-0.5 rounded-full hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer transition-colors"
                  >
                    <MessageSquare
                      className="w-3 h-3 shrink-0"
                      aria-hidden="true"
                    />
                    <span>
                      {userTurnCount > 0 ? `Thread (${messages.length})` : 'History'}
                    </span>
                    <ChevronUp className="w-3 h-3 shrink-0" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={handleMinimizeDock}
                    aria-label="Shrink Sidekick bar"
                    title="Shrink (Esc)"
                    className="px-1.5 py-0.5 rounded-full hover:bg-[var(--subtle)] text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center cursor-pointer transition-colors"
                  >
                    <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            )}

            <form onSubmit={handleSubmit} className="px-3.5 pt-1.5 pb-2">
              <label htmlFor="sidekick-floating-input" className="sr-only">
                Ask Sidekick anything on this page
              </label>
              <div className="flex items-end gap-2 rounded-2xl lg-track focus-within:bg-[var(--surface-solid)] focus-within:ring-1 focus-within:ring-[var(--accent)]/45 px-3 py-1.5 transition-all">
                <textarea
                  ref={textareaRef}
                  id="sidekick-floating-input"
                  rows={1}
                  value={draft}
                  disabled={Boolean(workingState)}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder={STAGE_PLACEHOLDER[stage]}
                  className="flex-1 min-w-0 max-h-[88px] bg-transparent border-0 resize-none text-[13px] leading-snug text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none py-1 disabled:opacity-60"
                />
                <button
                  type="submit"
                  disabled={!draft.trim() || Boolean(workingState)}
                  aria-label="Send message to Sidekick"
                  title="Send (Enter)"
                  className="h-8 w-8 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-25 text-white inline-flex items-center justify-center shrink-0 cursor-pointer transition-opacity"
                >
                  {workingState ? (
                    <Loader2
                      className="w-3.5 h-3.5 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <ArrowUp className="w-4 h-4" aria-hidden="true" />
                  )}
                </button>
              </div>
            </form>

            <div className="px-3.5 pb-2.5 flex items-center gap-1.5 overflow-x-auto no-scrollbar">
              {STAGE_PROMPTS[stage].map((item) => (
                <button
                  key={item.label}
                  type="button"
                  disabled={Boolean(workingState)}
                  onClick={() => onSendMessage(item.prompt)}
                  className="min-h-[25px] px-2.5 py-0.5 rounded-full bg-[var(--subtle)]/75 hover:bg-[var(--surface-solid)] hover:text-[var(--accent)] disabled:opacity-40 text-[11.5px] font-medium text-[var(--ink-muted)] whitespace-nowrap cursor-pointer transition-colors shrink-0"
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
