/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CASE_04_PROJECT_ID,
  CASE_DOSSIER_TITLE,
  STAGES,
  type AgentActionChip,
  type AgentMessage,
  type DeliverableKind,
  type GeneratedArtifact,
  type OntologyLensId,
  type PageUpdateNotice,
  type SliceFocusThemeId,
  type SourceModality,
  type StageId,
} from './domain/data';
import type {
  ModelOnboardingStatus,
  ProjectSummary,
  SidekickExplicitAction,
  TaskModelSlot,
} from './domain/apiTypes';
import {
  addCustomNoteSource,
  addPresetSource,
  applyCurateFilters,
  applyOntologyLens,
  applySliceFocusCluster,
  approveAllHighStakesLeads,
  approveGraphLead,
  createInitialStudioState,
  deriveKnowledgeGraph,
  focusAllSources,
  formatArtifactAsMarkdown,
  generateArtifactFromKG,
  jumpToCuratedSlice,
  planSidekickThinkingSteps,
  resetCurateFilters,
  sendAgentMessage,
  toggleSliceFocus,
  toggleSourceInclusion,
  type CurateFilterPatch,
  type EvidenceGapAction,
  type StudioState,
} from './domain/workspace';
import {
  activateProject,
  createProject,
  createSourceNote,
  deleteProject,
  downloadProjectExport,
  getBootstrap,
  ingestSourcePreset,
  isModelNotConfiguredError,
  listProjects,
  patchCuration,
  streamSidekick,
  switchOntologyLens,
  uploadSourceFile,
} from './api/client';
import { TopNav } from './components/TopNav';
import { EvidenceLocker } from './components/EvidenceLocker';
import { SourcesStage } from './components/SourcesStage';
import { OntologyStage } from './components/OntologyStage';
import { GraphStudioStage } from './components/GraphStudioStage';
import { AgentRail, type AgentWorkingState } from './components/AgentRail';
import {
  AddSourceModal,
  type ModelSetupRedirectInfo,
} from './components/AddSourceModal';

const SHORT_LENS_LABEL: Record<OntologyLensId, string> = {
  balanced: 'Socio-Technical',
  safety: 'Safety & Perception',
  audit: 'Maintenance Chain',
};

function getPresetShortLabel(id: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(SHORT_LENS_LABEL, id)
    ? SHORT_LENS_LABEL[id as OntologyLensId]
    : undefined;
}

function nowHHMM(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(
    now.getMinutes(),
  ).padStart(2, '0')}`;
}

function buildFallbackProjectSummary(ws: StudioState): ProjectSummary {
  const graph = deriveKnowledgeGraph(ws, true);
  const nowIso = new Date().toISOString();
  return {
    id: ws.projectId ?? CASE_04_PROJECT_ID,
    title: ws.projectTitle ?? ws.caseDossierTitle ?? CASE_DOSSIER_TITLE,
    description: 'Case #04 East Alley nighttime mobility & lighting audit.',
    caseDossierTitle: ws.caseDossierTitle ?? CASE_DOSSIER_TITLE,
    isCase04Seed: ws.isCase04Seed !== false,
    isActive: true,
    activeStage: ws.stage,
    sourceCount: ws.sources.length,
    sliceCount: ws.slices.length,
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function computeMonotonicSeq(
  prevSeq: number,
  incomingSeq: number | undefined,
  messages: ReadonlyArray<{ id: string }>,
): number {
  let maxMsgNum = 0;
  for (const msg of messages) {
    const match = /^MSG-(\d+)$/.exec(msg.id);
    if (match) {
      const parsed = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(parsed) && parsed > maxMsgNum) {
        maxMsgNum = parsed;
      }
    }
  }
  const safePrev = Number.isFinite(prevSeq) ? Math.max(0, prevSeq) : 0;
  const safeIncoming =
    incomingSeq !== undefined && Number.isFinite(incomingSeq)
      ? Math.max(0, incomingSeq)
      : 0;
  return Math.max(safePrev, safeIncoming, maxMsgNum);
}

export function mintUniqueMessageId(
  state: Pick<StudioState, 'seq' | 'agentMessages'>,
): { id: string; nextSeq: number } {
  const existingIds = new Set<string>();
  for (const msg of state.agentMessages) {
    existingIds.add(msg.id);
  }
  let n = computeMonotonicSeq(state.seq, undefined, state.agentMessages) + 1;
  while (existingIds.has(`MSG-${n}`) || existingIds.has(`MSG-0${n}`)) {
    n += 1;
  }
  return { id: `MSG-${n}`, nextSeq: n };
}

function normalizeWorkspaceMessages(
  ws: StudioState,
  prevSeq = 0,
): StudioState {
  const agentMessages = ws.agentMessages.map((msg) => {
    if (msg.artifact && !msg.artifactMarkdown) {
      const md =
        msg.artifact.markdownContent &&
        msg.artifact.markdownContent.trim().length > 0
          ? msg.artifact.markdownContent
          : formatArtifactAsMarkdown(ws, msg.artifact, {
              includeAllDiscovered: true,
            });
      return { ...msg, artifactMarkdown: md };
    }
    return msg;
  });
  return {
    ...ws,
    seq: computeMonotonicSeq(prevSeq, ws.seq, agentMessages),
    agentMessages,
  };
}

function mergeWorkspacePreservingUi(
  prev: StudioState,
  incoming: StudioState,
): StudioState {
  const normalized = normalizeWorkspaceMessages(incoming, prev.seq);
  return {
    ...normalized,
    sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
    agentDrawerOpen: prev.agentDrawerOpen,
    addSourceModalOpen: prev.addSourceModalOpen,
  };
}

function mergeWorkspaceWithFinalMessage(
  prev: StudioState,
  incoming: StudioState,
  finalMessage: AgentMessage,
): StudioState {
  const base = normalizeWorkspaceMessages(incoming, prev.seq);
  const enrichedFinal: AgentMessage =
    finalMessage.artifact && !finalMessage.artifactMarkdown
      ? {
          ...finalMessage,
          artifactMarkdown:
            finalMessage.artifact.markdownContent &&
            finalMessage.artifact.markdownContent.trim().length > 0
              ? finalMessage.artifact.markdownContent
              : formatArtifactAsMarkdown(base, finalMessage.artifact, {
                  includeAllDiscovered: true,
                }),
        }
      : finalMessage;

  const hasFinalAlready = base.agentMessages.some(
    (m) => m.id === enrichedFinal.id,
  );
  const agentMessages = hasFinalAlready
    ? base.agentMessages.map((m) =>
        m.id === enrichedFinal.id ? enrichedFinal : m,
      )
    : [...base.agentMessages, enrichedFinal];

  return {
    ...base,
    seq: computeMonotonicSeq(prev.seq, base.seq, agentMessages),
    agentMessages,
    sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
    agentDrawerOpen: true,
    addSourceModalOpen: prev.addSourceModalOpen,
  };
}

const MODEL_SETUP_INTENT_RE =
  /配置模型|切换接口|模型设置|切换模型|绑定模型|\b(model\s*setup|setup\s*model|configure\s*models?|switch\s*models?)\b/i;

export default function App() {
  const [state, setState] = useState<StudioState>(() =>
    createInitialStudioState(),
  );
  const [projects, setProjects] = useState<ProjectSummary[]>(() => [
    buildFallbackProjectSummary(createInitialStudioState()),
  ]);
  const [activeProjectId, setActiveProjectId] =
    useState<string>(CASE_04_PROJECT_ID);
  const [projectBusy, setProjectBusy] = useState<boolean>(false);
  const [modelStatus, setModelStatus] =
    useState<ModelOnboardingStatus | null>(null);
  const [modelSetupOpen, setModelSetupOpen] = useState<boolean>(false);
  const [setupRequiredSlot, setSetupRequiredSlot] =
    useState<TaskModelSlot | null>(null);
  const [backendConnected, setBackendConnected] = useState<boolean>(false);

  const [workingState, setWorkingState] = useState<AgentWorkingState | null>(
    null,
  );
  const [recentPageUpdate, setRecentPageUpdate] =
    useState<PageUpdateNotice | null>(null);

  const streamAbortRef = useRef<AbortController | null>(null);
  const updateBannerTimerRef = useRef<number | null>(null);
  const projectEpochRef = useRef<number>(0);
  const activeProjectIdRef = useRef<string>(CASE_04_PROJECT_ID);
  const curationReqSeqRef = useRef<number>(0);
  const lensReqSeqRef = useRef<number>(0);

  const invalidateInFlightProjectRequests = () => {
    projectEpochRef.current += 1;
    curationReqSeqRef.current += 1;
    lensReqSeqRef.current += 1;
    streamAbortRef.current?.abort();
    setWorkingState(null);
  };

  const transitionActiveProject = (nextProjectId: string) => {
    invalidateInFlightProjectRequests();
    activeProjectIdRef.current = nextProjectId;
    setActiveProjectId(nextProjectId);
  };

  const isStaleProjectResponse = (
    reqEpoch: number,
    reqProjectId: string,
    resWorkspace?: StudioState | null,
  ): boolean =>
    reqEpoch !== projectEpochRef.current ||
    activeProjectIdRef.current !== reqProjectId ||
    (Boolean(resWorkspace?.projectId) &&
      resWorkspace?.projectId !== reqProjectId);

  // Bootstrap workspace & model routing status from GET /api/bootstrap on mount
  useEffect(() => {
    const bootAbort = new AbortController();
    void getBootstrap({ signal: bootAbort.signal })
      .then((res) => {
        if (bootAbort.signal.aborted) return;
        setBackendConnected(true);
        setProjects(res.projects);
        transitionActiveProject(res.activeProjectId);
        const hydrated = normalizeWorkspaceMessages(res.workspace, 0);
        const shouldOpenSetup = !res.modelStatus.configured;
        setModelStatus(res.modelStatus);
        if (shouldOpenSetup) {
          setModelSetupOpen(true);
        }
        setState({
          ...hydrated,
          agentDrawerOpen: shouldOpenSetup ? true : hydrated.agentDrawerOpen,
        });
      })
      .catch(() => {
        // Offline / pure unit environment: retain createInitialStudioState() silently
      });

    return () => {
      bootAbort.abort();
      streamAbortRef.current?.abort();
      if (
        updateBannerTimerRef.current !== null &&
        typeof window !== 'undefined'
      ) {
        window.clearTimeout(updateBannerTimerRef.current);
      }
    };
  }, []);

  // Global keyboard shortcuts: [Esc] minimize overlays/thread, [← / →] move between the 3 calm stages
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setState((prev) => {
          if (prev.addSourceModalOpen) {
            return { ...prev, addSourceModalOpen: false };
          }
          if (prev.agentDrawerOpen && !workingState) {
            return { ...prev, agentDrawerOpen: false };
          }
          return prev;
        });
        return;
      }

      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          target.getAttribute('role') === 'tab')
      ) {
        return;
      }

      setState((prev) => {
        if (prev.addSourceModalOpen) return prev;
        const idx = STAGES.findIndex((s) => s.id === prev.stage);
        if (idx < 0) return prev;
        const nextIdx =
          (idx + (e.key === 'ArrowLeft' ? STAGES.length - 1 : 1)) %
          STAGES.length;
        return {
          ...prev,
          stage: STAGES[nextIdx].id,
        };
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [workingState]);

  const previewGraph = useMemo(
    () => deriveKnowledgeGraph(state, true),
    [state],
  );
  const focusedSliceCount = useMemo(
    () => state.slices.filter((sl) => sl.focused).length,
    [state.slices],
  );
  const studioArtifact = useMemo(
    () =>
      generateArtifactFromKG(
        state,
        state.activeArtifactKind,
        state.customSynthesisPrompt,
        undefined,
        { includeAllDiscovered: true },
      ),
    [state],
  );
  const activeExportArtifact =
    state.latestArtifact ?? state.generatedArtifact ?? studioArtifact;
  const artifactMarkdown = useMemo(() => {
    if (
      activeExportArtifact.markdownContent &&
      activeExportArtifact.markdownContent.trim().length > 0
    ) {
      return activeExportArtifact.markdownContent;
    }
    return formatArtifactAsMarkdown(state, activeExportArtifact, {
      includeAllDiscovered: true,
    });
  }, [state, activeExportArtifact]);

  // Live context badge shown inside the unified floating bottom Sidekick dock
  const sidekickContextLabel = useMemo(() => {
    if (state.stage === 'sources') {
      return focusedSliceCount === state.slices.length
        ? `01 Curate · ${state.slices.length} slices`
        : `01 Curate · ${focusedSliceCount}/${state.slices.length} slices`;
    }
    if (state.stage === 'ontology') {
      if (state.ontologyColdStart) {
        return `02 Ontology · Cold Start (${focusedSliceCount} slices)`;
      }
      const effectiveKey = state.activeLensId ?? state.activeLens;
      const dynamicMatch = state.lenses?.find(
        (l) => l.id === effectiveKey || l.slug === effectiveKey,
      );
      const lensName =
        dynamicMatch?.shortLabel ??
        dynamicMatch?.name ??
        getPresetShortLabel(effectiveKey) ??
        'Custom Lens';
      return `02 Ontology · ${lensName} (${state.entityTypes.length} types)`;
    }
    const selEdge = previewGraph.edges.find(
      (e) => e.id === state.selectedGraphItemId,
    );
    if (selEdge) {
      return `03 Graph · ${selEdge.fromName} ${selEdge.relationLabel} ${selEdge.toName}`;
    }
    const selNode = previewGraph.nodes.find(
      (n) => eNodeMatches(n.id, state.selectedGraphItemId),
    );
    if (selNode) {
      return `03 Graph · ${selNode.name}`;
    }
    return `03 Graph · ${previewGraph.nodes.length} entities · ${previewGraph.edges.length} links`;
  }, [
    state.stage,
    state.slices.length,
    state.ontologyColdStart,
    state.activeLens,
    state.activeLensId,
    state.lenses,
    state.entityTypes.length,
    state.selectedGraphItemId,
    focusedSliceCount,
    previewGraph.nodes,
    previewGraph.edges,
  ]);

  const syncSummaryFromWorkspace = (ws: StudioState) => {
    const targetId = ws.projectId ?? activeProjectIdRef.current;
    const g = deriveKnowledgeGraph(ws, true);
    setProjects((prev) =>
      prev.map((p) =>
        p.id === targetId
          ? {
              ...p,
              title: ws.projectTitle ?? p.title,
              activeStage: ws.stage,
              sourceCount: ws.sources.length,
              sliceCount: ws.slices.length,
              nodeCount: g.nodes.length,
              edgeCount: g.edges.length,
              updatedAt: new Date().toISOString(),
            }
          : p,
      ),
    );
  };

  const showRecentPageUpdate = (update: PageUpdateNotice | undefined) => {
    if (!update) return;
    setRecentPageUpdate(update);
    if (typeof window !== 'undefined') {
      if (updateBannerTimerRef.current !== null) {
        window.clearTimeout(updateBannerTimerRef.current);
      }
      updateBannerTimerRef.current = window.setTimeout(() => {
        setRecentPageUpdate(null);
        updateBannerTimerRef.current = null;
      }, 4500);
    }
  };

  /**
   * Streams Sidekick tool orchestration over POST /api/projects/:projectId/sidekick/stream (SSE),
   * falling back cleanly to local deterministic workspace transitions only when offline.
   */
  const handleSendSidekickMessage = (
    rawPrompt: string,
    explicitAction?: SidekickExplicitAction,
  ) => {
    const prompt = rawPrompt.trim();
    if (!prompt || workingState) return;

    const wantsModelSetup =
      explicitAction?.kind === 'open_model_setup' ||
      MODEL_SETUP_INTENT_RE.test(prompt);

    if (wantsModelSetup) {
      setModelSetupOpen(true);
      setSetupRequiredSlot(null);
      setState((prev) => ({ ...prev, agentDrawerOpen: true }));

      if (!backendConnected) {
        setState((prev) => {
          const ts = nowHHMM();
          const first = mintUniqueMessageId(prev);
          const userMsg: AgentMessage = {
            id: first.id,
            role: 'user',
            timestamp: ts,
            text: prompt,
          };
          const second = mintUniqueMessageId({
            seq: first.nextSeq,
            agentMessages: [...prev.agentMessages, userMsg],
          });
          const setupMsg: AgentMessage = {
            id: second.id,
            role: 'agent',
            timestamp: ts,
            text: 'Configure your 4 task capability slots below (Google Official Gemini / Vertex ADC, Local Codex CLI text reasoning, or any OpenAI-compatible API).',
            modelSetupCard: true,
          };
          return {
            ...prev,
            seq: second.nextSeq,
            agentDrawerOpen: true,
            agentMessages: [...prev.agentMessages, userMsg, setupMsg],
          };
        });
        return;
      }
    }

    const resolvedAction: SidekickExplicitAction | undefined =
      explicitAction ??
      (wantsModelSetup ? { kind: 'open_model_setup' } : undefined);

    if (!backendConnected) {
      setState((prev) => {
        const safeSeq = computeMonotonicSeq(
          prev.seq,
          undefined,
          prev.agentMessages,
        );
        const next = sendAgentMessage(
          { ...prev, seq: safeSeq, agentDrawerOpen: true },
          prompt,
        );
        const latestUpdate = next.agentMessages.at(-1)?.pageUpdate;
        showRecentPageUpdate(latestUpdate);
        syncSummaryFromWorkspace(next);
        return next;
      });
      return;
    }

    streamAbortRef.current?.abort();
    const controller = new AbortController();
    streamAbortRef.current = controller;
    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;

    const initialSteps = planSidekickThinkingSteps(state, prompt);
    setState((prev) => ({ ...prev, agentDrawerOpen: true }));
    setWorkingState({
      prompt,
      steps: initialSteps,
      activeStepIdx: 0,
      streamingText: '',
    });

    let errorHandled = false;

    void (async () => {
      try {
        await streamSidekick(
          reqProjectId,
          {
            prompt,
            stage: state.stage,
            selectedGraphItemId: state.selectedGraphItemId,
            explicitAction: resolvedAction,
          },
          {
            onStepPlan: (payload) => {
              if (isStaleProjectResponse(reqEpoch, reqProjectId)) return;
              setWorkingState((prev) =>
                prev
                  ? {
                      ...prev,
                      steps:
                        payload.steps.length > 0 ? payload.steps : prev.steps,
                      skillChain: payload.skillChain,
                    }
                  : null,
              );
            },
            onStepProgress: (payload) => {
              if (isStaleProjectResponse(reqEpoch, reqProjectId)) return;
              setWorkingState((prev) => {
                if (!prev) return null;
                const nextSteps = [...prev.steps];
                if (
                  payload.stepLabel &&
                  payload.activeStepIdx >= nextSteps.length
                ) {
                  nextSteps.push(payload.stepLabel);
                }
                return {
                  ...prev,
                  steps: nextSteps,
                  activeStepIdx: payload.activeStepIdx,
                  activeSkill: payload.skill,
                };
              });
            },
            onTokenDelta: (payload) => {
              if (isStaleProjectResponse(reqEpoch, reqProjectId)) return;
              setWorkingState((prev) =>
                prev
                  ? {
                      ...prev,
                      streamingText: `${prev.streamingText ?? ''}${payload.delta}`,
                    }
                  : null,
              );
            },
            onStatePatch: (payload) => {
              if (
                isStaleProjectResponse(
                  reqEpoch,
                  reqProjectId,
                  payload.workspace,
                )
              ) {
                return;
              }
              setState((prev) => {
                const merged = mergeWorkspacePreservingUi(
                  prev,
                  payload.workspace,
                );
                syncSummaryFromWorkspace(merged);
                return merged;
              });
            },
            onPageUpdate: (payload) => {
              if (isStaleProjectResponse(reqEpoch, reqProjectId)) return;
              showRecentPageUpdate(payload);
              setWorkingState((prev) =>
                prev ? { ...prev, pageUpdate: payload } : null,
              );
            },
            onMessageFinal: (payload) => {
              if (
                isStaleProjectResponse(
                  reqEpoch,
                  reqProjectId,
                  payload.workspace,
                )
              ) {
                return;
              }
              if (payload.modelStatus) {
                setModelStatus(payload.modelStatus);
              }
              if (payload.message.modelSetupCard) {
                setModelSetupOpen(true);
              }
              if (payload.message.pageUpdate) {
                showRecentPageUpdate(payload.message.pageUpdate);
              }
              setState((prev) => {
                const merged = mergeWorkspaceWithFinalMessage(
                  prev,
                  payload.workspace,
                  payload.message,
                );
                syncSummaryFromWorkspace(merged);
                return merged;
              });
            },
            onError: (payload) => {
              if (isStaleProjectResponse(reqEpoch, reqProjectId)) return;
              errorHandled = true;
              if (payload.modelStatus) {
                setModelStatus(payload.modelStatus);
              }
              const needsSetup =
                Boolean(payload.onboardingRequired) ||
                payload.code === 'MODEL_NOT_CONFIGURED';
              if (needsSetup) {
                setModelSetupOpen(true);
              }
              setState((prev) => {
                const ts = nowHHMM();
                const first = mintUniqueMessageId(prev);
                const userMsg: AgentMessage = {
                  id: first.id,
                  role: 'user',
                  timestamp: ts,
                  text: prompt,
                };
                const second = mintUniqueMessageId({
                  seq: first.nextSeq,
                  agentMessages: [...prev.agentMessages, userMsg],
                });
                const errMsg: AgentMessage = {
                  id: second.id,
                  role: 'agent',
                  timestamp: ts,
                  text: payload.message,
                  modelSetupCard: needsSetup || undefined,
                };
                return {
                  ...prev,
                  seq: second.nextSeq,
                  agentDrawerOpen: true,
                  agentMessages: [...prev.agentMessages, userMsg, errMsg],
                };
              });
            },
          },
          controller.signal,
        );
      } catch (err: unknown) {
        if ((err as { name?: string } | null)?.name === 'AbortError') {
          return;
        }
        if (isStaleProjectResponse(reqEpoch, reqProjectId)) {
          return;
        }
        if (isModelNotConfiguredError(err)) {
          setSetupRequiredSlot(err.requiredSlot);
          if (err.modelStatus) {
            setModelStatus(err.modelStatus);
          }
          setModelSetupOpen(true);
        }
        if (errorHandled) {
          return;
        }
        if (isModelNotConfiguredError(err)) {
          setState((prev) => {
            const ts = nowHHMM();
            const first = mintUniqueMessageId(prev);
            const userMsg: AgentMessage = {
              id: first.id,
              role: 'user',
              timestamp: ts,
              text: prompt,
            };
            const second = mintUniqueMessageId({
              seq: first.nextSeq,
              agentMessages: [...prev.agentMessages, userMsg],
            });
            const setupMsg: AgentMessage = {
              id: second.id,
              role: 'agent',
              timestamp: ts,
              text: err.message,
              modelSetupCard: true,
            };
            return {
              ...prev,
              seq: second.nextSeq,
              agentDrawerOpen: true,
              agentMessages: [...prev.agentMessages, userMsg, setupMsg],
            };
          });
          return;
        }
        if (err instanceof TypeError) {
          setBackendConnected(false);
          setState((prev) => {
            const safeSeq = computeMonotonicSeq(
              prev.seq,
              undefined,
              prev.agentMessages,
            );
            const next = sendAgentMessage(
              { ...prev, seq: safeSeq, agentDrawerOpen: true },
              prompt,
            );
            const latestUpdate = next.agentMessages.at(-1)?.pageUpdate;
            showRecentPageUpdate(latestUpdate);
            syncSummaryFromWorkspace(next);
            return next;
          });
          return;
        }
        const message =
          err instanceof Error ? err.message : 'Sidekick request failed.';
        setState((prev) => {
          const ts = nowHHMM();
          const first = mintUniqueMessageId(prev);
          const userMsg: AgentMessage = {
            id: first.id,
            role: 'user',
            timestamp: ts,
            text: prompt,
          };
          const second = mintUniqueMessageId({
            seq: first.nextSeq,
            agentMessages: [...prev.agentMessages, userMsg],
          });
          const errMsg: AgentMessage = {
            id: second.id,
            role: 'agent',
            timestamp: ts,
            text: message,
          };
          return {
            ...prev,
            seq: second.nextSeq,
            agentDrawerOpen: true,
            agentMessages: [...prev.agentMessages, userMsg, errMsg],
          };
        });
      } finally {
        if (streamAbortRef.current === controller) {
          setWorkingState(null);
        }
      }
    })();
  };

  // --- Multi-Project Lifecycle Handlers (F17) ---
  const handleSelectProject = async (projectId: string) => {
    if (projectId === activeProjectIdRef.current || projectBusy) return;
    invalidateInFlightProjectRequests();

    if (!backendConnected) {
      transitionActiveProject(projectId);
      setProjects((prev) =>
        prev.map((p) => ({ ...p, isActive: p.id === projectId })),
      );
      return;
    }

    setProjectBusy(true);
    try {
      const res = await activateProject(projectId);
      transitionActiveProject(res.activeProjectId);
      setProjects((prev) =>
        prev.map((p) => ({ ...p, isActive: p.id === res.activeProjectId })),
      );
      setState(normalizeWorkspaceMessages(res.workspace, 0));
    } catch {
      // Ignore transient switch error
    } finally {
      setProjectBusy(false);
    }
  };

  const handleCreateProject = async (title: string, description?: string) => {
    const cleanTitle = title.trim();
    if (!cleanTitle || projectBusy) return;
    invalidateInFlightProjectRequests();

    if (!backendConnected) {
      const newId = `proj-${Date.now()}`;
      const blankState: StudioState = {
        ...createInitialStudioState(),
        seq: 0,
        projectId: newId,
        projectTitle: cleanTitle,
        caseDossierTitle: cleanTitle,
        isCase04Seed: false,
        stage: 'sources',
        sources: [],
        slices: [],
        projectThemes: [],
        ontologyColdStart: true,
        activeLens: 'custom',
        activeLensId: null,
        lenses: [],
        entityTypes: [],
        relationTypes: [],
        canonicalNodes: [],
        mentions: [],
        relations: [],
        selectedGraphItemId: null,
        generatedArtifact: null,
        latestArtifact: null,
        artifactHistory: [],
        agentMessages: [],
      };
      const summary = buildFallbackProjectSummary(blankState);
      transitionActiveProject(newId);
      setProjects((prev) => [
        { ...summary, isActive: true },
        ...prev.map((p) => ({ ...p, isActive: false })),
      ]);
      setState(blankState);
      return;
    }

    setProjectBusy(true);
    try {
      const res = await createProject({ title: cleanTitle, description });
      transitionActiveProject(res.project.id);
      setProjects((prev) => [
        { ...res.project, isActive: true },
        ...prev.map((p) => ({ ...p, isActive: false })),
      ]);
      setState(normalizeWorkspaceMessages(res.workspace, 0));
    } catch {
      // Ignore transient creation error
    } finally {
      setProjectBusy(false);
    }
  };

  const handleDeleteProject = async (projectId: string) => {
    if (projects.length <= 1 || projectBusy) return;
    invalidateInFlightProjectRequests();

    if (!backendConnected) {
      const remaining = projects.filter((p) => p.id !== projectId);
      const nextActive = remaining[0];
      if (!nextActive) return;
      transitionActiveProject(nextActive.id);
      setProjects(
        remaining.map((p, idx) => ({ ...p, isActive: idx === 0 })),
      );
      return;
    }

    setProjectBusy(true);
    try {
      const res = await deleteProject(projectId);
      transitionActiveProject(res.activeProjectId);
      const deleteEpoch = projectEpochRef.current;
      setState(normalizeWorkspaceMessages(res.workspace, 0));
      try {
        const listed = await listProjects();
        if (deleteEpoch === projectEpochRef.current) {
          setProjects(listed.projects);
        }
      } catch {
        if (deleteEpoch === projectEpochRef.current) {
          setProjects((prev) =>
            prev
              .filter((p) => p.id !== projectId)
              .map((p) => ({ ...p, isActive: p.id === res.activeProjectId })),
          );
        }
      }
    } catch {
      // Ignore transient delete error
    } finally {
      setProjectBusy(false);
    }
  };

  const handleExportProject = async (projectId?: string) => {
    const targetId = projectId || activeProjectIdRef.current;
    try {
      await downloadProjectExport(targetId);
    } catch {
      // Fallback: serialize active StudioState snapshot in browser if offline
      if (typeof document !== 'undefined' && typeof URL !== 'undefined') {
        const blob = new Blob([JSON.stringify({ workspace: state }, null, 2)], {
          type: 'application/json;charset=utf-8',
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${targetId}-backup.json`;
        a.click();
        URL.revokeObjectURL(url);
      }
    }
  };

  // --- Stage 01 Multimodal Upload, Presets & Curation Sync (F18) ---
  const handleUploadSourceFile = async (file: File, customTitle?: string) => {
    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    let res;
    try {
      res = await uploadSourceFile(reqProjectId, file, customTitle);
    } catch (err) {
      if (isStaleProjectResponse(reqEpoch, reqProjectId)) {
        return;
      }
      throw err;
    }
    if (isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)) {
      return;
    }
    setState((prev) => {
      const hydrated = normalizeWorkspaceMessages(res.workspace, prev.seq);
      syncSummaryFromWorkspace(hydrated);
      return {
        ...hydrated,
        sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
        addSourceModalOpen: false,
        stage: 'sources',
        highlightedSliceId:
          res.slices[0]?.id ?? hydrated.highlightedSliceId ?? null,
      };
    });
    showRecentPageUpdate({
      stage: 'sources',
      summary: `Sliced ${res.source.title} into ${res.slices.length} ${res.slices.length === 1 ? 'slice' : 'slices'}`,
    });
  };

  const handleRequireModelSetup = (info: ModelSetupRedirectInfo) => {
    if (info.modelStatus) {
      setModelStatus(info.modelStatus);
    }
    setSetupRequiredSlot(info.requiredSlot);
    setModelSetupOpen(true);
    setState((prev) => {
      const minted = mintUniqueMessageId(prev);
      const setupMsg: AgentMessage = {
        id: minted.id,
        role: 'agent',
        timestamp: nowHHMM(),
        text: `Model slot "${info.requiredSlot}" is required: ${info.message}`,
        modelSetupCard: true,
      };
      return {
        ...prev,
        seq: minted.nextSeq,
        addSourceModalOpen: false,
        agentDrawerOpen: true,
        agentMessages: [...prev.agentMessages, setupMsg],
      };
    });
  };

  const handleAddPresetSource = async (presetId: string) => {
    if (!backendConnected) {
      setState((prev) => {
        const next = addPresetSource(prev, presetId, {
          stayOnStage: prev.stage === 'studio',
        });
        syncSummaryFromWorkspace(next);
        return next;
      });
      return;
    }

    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    const res = await ingestSourcePreset(reqProjectId, presetId);
    if (isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)) {
      return;
    }
    setState((prev) => {
      const hydrated = normalizeWorkspaceMessages(res.workspace, prev.seq);
      syncSummaryFromWorkspace(hydrated);
      return {
        ...hydrated,
        sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
        addSourceModalOpen: false,
      };
    });
  };

  const handleAddCustomNoteSource = async (
    title: string,
    modality: SourceModality,
    content: string,
  ): Promise<string | null> => {
    if (!title.trim() || !content.trim()) {
      return 'Please provide both a source title and excerpt content.';
    }

    if (!backendConnected) {
      const res = addCustomNoteSource(state, title, modality, content);
      if (!res.error) {
        setState(res.state);
        syncSummaryFromWorkspace(res.state);
      }
      return res.error;
    }

    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    try {
      const res = await createSourceNote(reqProjectId, {
        title: title.trim(),
        modality,
        content: content.trim(),
      });
      if (isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)) {
        return null;
      }
      setState((prev) => {
        const hydrated = normalizeWorkspaceMessages(res.workspace, prev.seq);
        syncSummaryFromWorkspace(hydrated);
        return {
          ...hydrated,
          sourcesSidebarCollapsed: prev.sourcesSidebarCollapsed,
          addSourceModalOpen: false,
          stage: 'sources',
          highlightedSliceId:
            res.slices[0]?.id ?? hydrated.highlightedSliceId ?? null,
        };
      });
      showRecentPageUpdate({
        stage: 'sources',
        summary: `Added "${res.source.title}" (${res.slices.length} slices)`,
      });
      return null;
    } catch (err) {
      if (isStaleProjectResponse(reqEpoch, reqProjectId)) {
        return null;
      }
      if (isModelNotConfiguredError(err)) {
        handleRequireModelSetup({
          requiredSlot: err.requiredSlot,
          message: err.message,
          modelStatus: err.modelStatus,
        });
        return null;
      }
      return err instanceof Error ? err.message : 'Failed to save note source.';
    }
  };

  const handleUpdateFilters = (patch: CurateFilterPatch) => {
    setState((prev) => applyCurateFilters(prev, patch));
    if (!backendConnected) return;
    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    const seq = ++curationReqSeqRef.current;
    void patchCuration(reqProjectId, {
      ...(patch.sourceFilterId !== undefined
        ? { sourceFilterId: patch.sourceFilterId }
        : {}),
      ...(patch.modalityFilter !== undefined
        ? { modalityFilter: patch.modalityFilter }
        : {}),
      ...(patch.signalFilterId !== undefined
        ? { signalFilterId: patch.signalFilterId }
        : {}),
      ...(patch.themeFilter !== undefined
        ? { themeFilter: patch.themeFilter }
        : {}),
    })
      .then((res) => {
        if (
          seq !== curationReqSeqRef.current ||
          isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
        ) {
          return;
        }
        setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace));
      })
      .catch(() => {});
  };

  const handleResetFilters = () => {
    setState((prev) => focusAllSources(resetCurateFilters(prev), true));
    if (!backendConnected) return;
    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    const seq = ++curationReqSeqRef.current;
    void patchCuration(reqProjectId, { resetFilters: true, focusAll: true })
      .then((res) => {
        if (
          seq !== curationReqSeqRef.current ||
          isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
        ) {
          return;
        }
        setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace));
      })
      .catch(() => {});
  };

  const handleToggleSliceFocus = (sliceId: string) => {
    setState((prev) => toggleSliceFocus(prev, sliceId));
    if (!backendConnected) return;
    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    const seq = ++curationReqSeqRef.current;
    void patchCuration(reqProjectId, { toggleSliceId: sliceId })
      .then((res) => {
        if (
          seq !== curationReqSeqRef.current ||
          isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
        ) {
          return;
        }
        setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace));
      })
      .catch(() => {});
  };

  const handleToggleSourceInclusion = (sourceId: string) => {
    setState((prev) => toggleSourceInclusion(prev, sourceId));
    if (!backendConnected) return;
    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    const seq = ++curationReqSeqRef.current;
    void patchCuration(reqProjectId, { toggleSourceId: sourceId })
      .then((res) => {
        if (
          seq !== curationReqSeqRef.current ||
          isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
        ) {
          return;
        }
        setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace));
      })
      .catch(() => {});
  };

  // --- Stage 02 Lens Switch & Cold-Start Induction (F19) ---
  const handleApplyLens = (lensId: OntologyLensId | string) => {
    setState((prev) => applyOntologyLens(prev, lensId));
    if (!backendConnected) return;
    const reqEpoch = projectEpochRef.current;
    const reqProjectId = activeProjectIdRef.current;
    const seq = ++lensReqSeqRef.current;
    void switchOntologyLens(reqProjectId, lensId)
      .then((res) => {
        if (
          seq !== lensReqSeqRef.current ||
          isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
        ) {
          return;
        }
        setState((prev) => mergeWorkspacePreservingUi(prev, res.workspace));
      })
      .catch(() => {});
  };

  const handleInduceLenses = () => {
    handleSendSidekickMessage('从聚焦切片归纳研究透镜', {
      kind: 'induce_lenses',
    });
  };

  const handleRewriteArtifactSection = (
    artifact: GeneratedArtifact,
    sectionIndex: number,
    instruction: string,
  ) => {
    const secTitle =
      artifact.sections[sectionIndex]?.heading ?? `Section ${sectionIndex + 1}`;
    handleSendSidekickMessage(
      `Rewrite section "${secTitle}" of "${artifact.title}": ${instruction}`,
      {
        kind: 'synthesize_artifact',
        artifactKind: artifact.kind,
        parentArtifactId: artifact.id ?? null,
        targetSectionIndex: sectionIndex,
      },
    );
  };

  const handleAgentAction = (act: AgentActionChip) => {
    if (act.actionType === 'open_model_setup') {
      setModelSetupOpen(true);
      setSetupRequiredSlot(null);
      setState((prev) => ({ ...prev, agentDrawerOpen: true }));
      return;
    }

    if (act.actionType === 'induce_lenses') {
      setState((prev) => ({ ...prev, stage: 'ontology' }));
      handleSendSidekickMessage('从聚焦切片归纳研究透镜', {
        kind: 'induce_lenses',
      });
      return;
    }

    if (act.actionType === 'generate_artifact') {
      const kind = (act.payload || 'framework') as DeliverableKind;
      const promptByKind: Record<DeliverableKind, string> = {
        framework: 'Draft a Research Framework from the current graph',
        design: 'Draft a Design Brief from the current graph',
        contradictions:
          'Draft a Tensions & Blindspots Brief from the current graph',
        timeline: 'Draft a chronological timeline from the current graph',
        custom:
          state.customSynthesisPrompt ||
          'Summarize key findings from the current graph',
      };
      handleSendSidekickMessage(
        promptByKind[kind] ?? promptByKind.custom,
        {
          kind: 'synthesize_artifact',
          artifactKind: kind,
        },
      );
      return;
    }

    if (act.actionType === 'focus_theme') {
      setState((prev) => {
        const next =
          act.payload === 'all'
            ? resetCurateFilters(prev)
            : applySliceFocusCluster(prev, act.payload as SliceFocusThemeId);
        return {
          ...next,
          stage: 'sources',
          sourcesSubPage: 'curation',
        };
      });
      if (backendConnected) {
        const reqEpoch = projectEpochRef.current;
        const reqProjectId = activeProjectIdRef.current;
        const seq = ++curationReqSeqRef.current;
        void patchCuration(
          reqProjectId,
          act.payload === 'all'
            ? { resetFilters: true, focusAll: true }
            : { themeFilter: act.payload },
        )
          .then((res) => {
            if (
              seq !== curationReqSeqRef.current ||
              isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
            ) {
              return;
            }
            setState((prev) =>
              mergeWorkspacePreservingUi(
                { ...prev, stage: 'sources' },
                res.workspace,
              ),
            );
          })
          .catch(() => {});
      }
      return;
    }

    if (act.actionType === 'apply_lens') {
      setState((prev) => ({
        ...applyOntologyLens(prev, act.payload),
        stage: 'ontology',
      }));
      if (backendConnected) {
        const reqEpoch = projectEpochRef.current;
        const reqProjectId = activeProjectIdRef.current;
        const seq = ++lensReqSeqRef.current;
        void switchOntologyLens(reqProjectId, act.payload)
          .then((res) => {
            if (
              seq !== lensReqSeqRef.current ||
              isStaleProjectResponse(reqEpoch, reqProjectId, res.workspace)
            ) {
              return;
            }
            setState((prev) =>
              mergeWorkspacePreservingUi(
                { ...prev, stage: 'ontology' },
                res.workspace,
              ),
            );
          })
          .catch(() => {});
      }
      return;
    }

    setState((prev) => {
      if (act.actionType === 'goto_stage') {
        const targetStage = act.payload as StageId;
        return {
          ...prev,
          stage: targetStage,
          generatedArtifact:
            targetStage === 'studio'
              ? generateArtifactFromKG(prev, prev.activeArtifactKind)
              : prev.generatedArtifact,
        };
      }
      if (act.actionType === 'inspect_slice') {
        return {
          ...jumpToCuratedSlice(prev, act.payload),
          agentDrawerOpen: false,
        };
      }
      if (act.actionType === 'inspect_source') {
        return {
          ...applyCurateFilters(prev, {
            sourceFilterId: act.payload,
            modalityFilter: null,
            signalFilterId: null,
            themeFilter: 'all',
          }),
          stage: 'sources',
        };
      }
      if (act.actionType === 'approve_lead') {
        const next =
          act.payload === 'all'
            ? approveAllHighStakesLeads(prev)
            : approveGraphLead(prev, act.payload);
        return {
          ...next,
          stage: 'studio',
        };
      }
      if (act.actionType === 'open_add_source') {
        if (act.payload === 'modal') {
          return { ...prev, addSourceModalOpen: true };
        }
        return addPresetSource(prev, act.payload, { stayOnStage: true });
      }
      return prev;
    });
  };

  const handleGapAction = (gap: EvidenceGapAction) => {
    if (gap.actionType === 'ingest_preset') {
      const reqEpoch = projectEpochRef.current;
      const reqProjectId = activeProjectIdRef.current;
      const reqStage = state.stage;
      void handleAddPresetSource(gap.payload)
        .then(() => {
          if (isStaleProjectResponse(reqEpoch, reqProjectId)) return;
          showRecentPageUpdate({
            stage: reqStage,
            summary: `Added ${gap.label}`,
          });
        })
        .catch(() => {});
      return;
    }

    setState((prev) => {
      if (gap.actionType === 'review_lead') {
        return {
          ...prev,
          stage: 'studio',
          selectedGraphItemId: gap.payload,
          graphCanvasFilter: null,
          agentDrawerOpen: false,
        };
      }
      if (gap.actionType === 'open_add_source') {
        return { ...prev, addSourceModalOpen: true };
      }
      return prev;
    });
  };

  return (
    <div className="min-h-dvh lg:h-dvh lg:overflow-hidden grid grid-cols-[minmax(0,1fr)] grid-rows-[auto_1fr] bg-[var(--bg)] text-[var(--ink)]">
      <a
        href="#main-stage"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-3 focus:z-50 focus:px-3.5 focus:py-2 focus:rounded-full focus:bg-[var(--surface-solid)] focus:text-[var(--accent)] focus:border focus:border-[var(--accent)] text-sm font-medium"
      >
        Skip to workspace
      </a>

      <TopNav
        stage={state.stage}
        projects={projects}
        activeProjectId={activeProjectId}
        activeProjectTitle={state.projectTitle ?? state.caseDossierTitle}
        projectBusy={projectBusy}
        onSelectProject={handleSelectProject}
        onCreateProject={handleCreateProject}
        onDeleteProject={handleDeleteProject}
        onExportProject={handleExportProject}
        onSelectStage={(stage) => setState((prev) => ({ ...prev, stage }))}
        onOpenAddSource={() =>
          setState((prev) => ({ ...prev, addSourceModalOpen: true }))
        }
      />

      {state.stage === 'sources' ? (
        /* Stage 01: Unified Single-View Curate Shell */
        <div className="w-full min-w-0 max-w-[1400px] mx-auto px-5 md:px-10 py-6 md:py-8 lg:min-h-0 lg:overflow-hidden flex flex-col lg:grid lg:grid-cols-[auto_minmax(0,1fr)] lg:gap-7 gap-5">
          <EvidenceLocker
            sources={state.sources}
            slices={state.slices}
            sourceFilterId={state.sourceFilterId}
            collapsed={state.sourcesSidebarCollapsed}
            onSelectSourceFilter={(sourceId) =>
              handleUpdateFilters({ sourceFilterId: sourceId })
            }
            onToggleCollapsed={() =>
              setState((prev) => ({
                ...prev,
                sourcesSidebarCollapsed: !prev.sourcesSidebarCollapsed,
              }))
            }
          />

          <main
            id="main-stage"
            role="tabpanel"
            tabIndex={-1}
            className="min-w-0 lg:min-h-0 lg:overflow-y-auto lg:pr-2 focus:outline-none"
          >
            <SourcesStage
              projectId={activeProjectId}
              sources={state.sources}
              slices={state.slices}
              highlightedSliceId={state.highlightedSliceId}
              sourceFilterId={state.sourceFilterId}
              modalityFilter={state.curateModalityFilter}
              signalFilterId={state.curateSignalFilterId}
              activeSliceTheme={state.activeSliceTheme}
              activeThemeSlug={state.activeThemeSlug}
              projectThemes={state.projectThemes}
              onUpdateFilters={handleUpdateFilters}
              onResetFilters={handleResetFilters}
              onToggleSliceFocus={handleToggleSliceFocus}
              onToggleSourceInclusion={handleToggleSourceInclusion}
            />
          </main>
        </div>
      ) : (
        /* Stages 02 & 03: Single Focused Canvas */
        <div className="w-full min-w-0 max-w-[1400px] mx-auto px-5 md:px-10 py-6 md:py-8 lg:min-h-0 lg:overflow-y-auto">
          <main
            id="main-stage"
            role="tabpanel"
            tabIndex={-1}
            className="min-w-0 focus:outline-none"
          >
            {state.stage === 'ontology' && (
              <OntologyStage
                coldStart={state.ontologyColdStart}
                activeLens={state.activeLens}
                activeLensId={state.activeLensId}
                lenses={state.lenses}
                isCase04Seed={state.isCase04Seed}
                activeSliceTheme={state.activeSliceTheme}
                activeThemeSlug={state.activeThemeSlug}
                projectThemes={state.projectThemes}
                focusedSliceCount={focusedSliceCount}
                totalSliceCount={state.slices.length}
                sources={state.sources}
                slices={state.slices}
                entityTypes={state.entityTypes}
                relationTypes={state.relationTypes}
                previewGraph={previewGraph}
                isInducing={Boolean(workingState && state.stage === 'ontology')}
                onApplyLens={handleApplyLens}
                onInduceLenses={handleInduceLenses}
                onGotoCurate={() =>
                  setState((prev) => ({ ...prev, stage: 'sources' }))
                }
              />
            )}

            {state.stage === 'studio' && (
              <GraphStudioStage
                projectId={activeProjectId}
                activeArtifactId={activeExportArtifact.id ?? null}
                graph={previewGraph}
                sources={state.sources}
                slices={state.slices}
                selectedItemId={state.selectedGraphItemId}
                canvasFilter={state.graphCanvasFilter}
                exportTitle={activeExportArtifact.title}
                exportMarkdown={artifactMarkdown}
                onSelectGraphItem={(id) =>
                  setState((prev) => ({ ...prev, selectedGraphItemId: id }))
                }
                onChangeCanvasFilter={(next) =>
                  setState((prev) => ({ ...prev, graphCanvasFilter: next }))
                }
              />
            )}
          </main>
        </div>
      )}

      {/* Unified Floating Bottom Sidekick Dock Across All 3 Stages */}
      <AgentRail
        projectId={activeProjectId}
        stage={state.stage}
        contextLabel={sidekickContextLabel}
        messages={state.agentMessages}
        graph={previewGraph}
        open={state.agentDrawerOpen}
        workingState={workingState}
        recentPageUpdate={recentPageUpdate}
        artifactHistory={state.artifactHistory}
        modelStatus={modelStatus}
        modelSetupOpen={modelSetupOpen}
        setupRequiredSlot={setupRequiredSlot}
        onCloseModelSetup={() => {
          setModelSetupOpen(false);
          setSetupRequiredSlot(null);
        }}
        onModelStatusUpdated={(next) => {
          setModelStatus(next);
          if (setupRequiredSlot && next.slots[setupRequiredSlot]?.configured) {
            setSetupRequiredSlot(null);
            setModelSetupOpen(false);
          } else if (!setupRequiredSlot && next.configured) {
            setModelSetupOpen(false);
          }
        }}
        onRewriteArtifactSection={handleRewriteArtifactSection}
        onExportProjectJson={() => void handleExportProject(activeProjectId)}
        onToggleOpen={(nextOpen) =>
          setState((prev) => ({ ...prev, agentDrawerOpen: nextOpen }))
        }
        onSendMessage={(text) => handleSendSidekickMessage(text)}
        onTriggerAction={handleAgentAction}
        onTraceGraphItem={(itemId) =>
          setState((prev) => ({
            ...prev,
            stage: 'studio',
            selectedGraphItemId: itemId,
            graphCanvasFilter: null,
            agentDrawerOpen: false,
          }))
        }
        onTriggerGapAction={handleGapAction}
      />

      <AddSourceModal
        open={state.addSourceModalOpen}
        existingSources={state.sources}
        projectId={activeProjectId}
        isCase04Seed={state.isCase04Seed}
        onClose={() =>
          setState((prev) => ({ ...prev, addSourceModalOpen: false }))
        }
        onUploadFile={handleUploadSourceFile}
        onAddPreset={handleAddPresetSource}
        onAddCustom={handleAddCustomNoteSource}
        onRequireModelSetup={handleRequireModelSetup}
      />

      <div className="sr-only" role="status" aria-live="polite">
        {state.notice}
      </div>
    </div>
  );
}

function eNodeMatches(nodeId: string, selectedId: string | null): boolean {
  return Boolean(selectedId && nodeId === selectedId);
}
