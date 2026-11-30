/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  STAGES,
  type AgentActionChip,
  type ArtifactKind,
  type OntologyLensId,
  type PageUpdateNotice,
  type SliceFocusThemeId,
  type StageId,
} from './domain/data';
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
  formatArtifactAsMarkdown,
  generateArtifactFromKG,
  jumpToCuratedSlice,
  planSidekickThinkingSteps,
  resetCurateFilters,
  sendAgentMessage,
  type EvidenceGapAction,
  type StudioState,
} from './domain/workspace';
import { TopNav } from './components/TopNav';
import { EvidenceLocker } from './components/EvidenceLocker';
import { SourcesStage } from './components/SourcesStage';
import { OntologyStage } from './components/OntologyStage';
import { GraphStudioStage } from './components/GraphStudioStage';
import { AgentRail, type AgentWorkingState } from './components/AgentRail';
import { AddSourceModal } from './components/AddSourceModal';

const SHORT_LENS_LABEL: Record<OntologyLensId, string> = {
  balanced: 'Socio-Technical',
  safety: 'Safety & Perception',
  audit: 'Maintenance Chain',
};

export default function App() {
  const [state, setState] = useState<StudioState>(() => createInitialStudioState());
  const [workingState, setWorkingState] = useState<AgentWorkingState | null>(null);
  const [recentPageUpdate, setRecentPageUpdate] = useState<PageUpdateNotice | null>(null);
  const workTimersRef = useRef<number[]>([]);
  const updateBannerTimerRef = useRef<number | null>(null);

  const clearWorkTimers = () => {
    for (const id of workTimersRef.current) {
      window.clearTimeout(id);
    }
    workTimersRef.current = [];
  };

  useEffect(() => {
    return () => {
      clearWorkTimers();
      if (updateBannerTimerRef.current !== null) {
        window.clearTimeout(updateBannerTimerRef.current);
      }
    };
  }, []);

  // Global keyboard shortcuts: [Esc] minimize overlays/thread, [← / →] move between the 3 calm stages
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setState((prev) => {
          if (prev.addSourceModalOpen) return { ...prev, addSourceModalOpen: false };
          if (prev.agentDrawerOpen) return { ...prev, agentDrawerOpen: false };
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
          (idx + (e.key === 'ArrowLeft' ? STAGES.length - 1 : 1)) % STAGES.length;
        return {
          ...prev,
          stage: STAGES[nextIdx].id,
        };
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const previewGraph = useMemo(() => deriveKnowledgeGraph(state, true), [state]);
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
  const artifactMarkdown = useMemo(
    () => formatArtifactAsMarkdown(state, studioArtifact, { includeAllDiscovered: true }),
    [state, studioArtifact],
  );

  // Live context badge shown inside the unified floating bottom Sidekick dock
  const sidekickContextLabel = useMemo(() => {
    if (state.stage === 'sources') {
      return focusedSliceCount === state.slices.length
        ? `01 Curate · ${state.slices.length} slices`
        : `01 Curate · ${focusedSliceCount}/${state.slices.length} slices`;
    }
    if (state.stage === 'ontology') {
      const lensName =
        state.activeLens === 'custom'
          ? 'Custom Lens'
          : SHORT_LENS_LABEL[state.activeLens];
      return `02 Ontology · ${lensName} (${state.entityTypes.length} types)`;
    }
    const selEdge = previewGraph.edges.find((e) => e.id === state.selectedGraphItemId);
    if (selEdge) {
      return `03 Graph · ${selEdge.fromName} ${selEdge.relationLabel} ${selEdge.toName}`;
    }
    const selNode = previewGraph.nodes.find((n) => n.id === state.selectedGraphItemId);
    if (selNode) {
      return `03 Graph · ${selNode.name}`;
    }
    return `03 Graph · ${previewGraph.nodes.length} entities · ${previewGraph.edges.length} links`;
  }, [
    state.stage,
    state.slices.length,
    state.activeLens,
    state.entityTypes.length,
    state.selectedGraphItemId,
    focusedSliceCount,
    previewGraph.nodes,
    previewGraph.edges,
  ]);

  const showRecentPageUpdate = (update: PageUpdateNotice | undefined) => {
    if (!update) return;
    setRecentPageUpdate(update);
    if (updateBannerTimerRef.current !== null) {
      window.clearTimeout(updateBannerTimerRef.current);
    }
    updateBannerTimerRef.current = window.setTimeout(() => {
      setRecentPageUpdate(null);
      updateBannerTimerRef.current = null;
    }, 4500);
  };

  /**
   * Runs Sidekick's visible thinking/working loop and then live-updates the active page.
   * Cleanly isolated so streaming `@google/genai` tool calls can drop right in later.
   */
  const handleSendSidekickMessage = (rawPrompt: string) => {
    const prompt = rawPrompt.trim();
    if (!prompt || workingState) return;

    clearWorkTimers();
    const steps = planSidekickThinkingSteps(state, prompt);
    setState((prev) => ({ ...prev, agentDrawerOpen: true }));
    setWorkingState({ prompt, steps, activeStepIdx: 0 });

    const stepTimer = window.setTimeout(() => {
      setWorkingState((prev) =>
        prev ? { ...prev, activeStepIdx: Math.min(1, prev.steps.length - 1) } : null,
      );
    }, 400);

    const finishTimer = window.setTimeout(() => {
      setState((prev) => {
        const next = sendAgentMessage(prev, prompt);
        const latestUpdate = next.agentMessages.at(-1)?.pageUpdate;
        showRecentPageUpdate(latestUpdate);
        return next;
      });
      setWorkingState(null);
    }, 860);

    workTimersRef.current = [stepTimer, finishTimer];
  };

  const handleAgentAction = (act: AgentActionChip) => {
    if (act.actionType === 'generate_artifact') {
      const kind = act.payload as ArtifactKind;
      const promptByKind: Record<ArtifactKind, string> = {
        framework: 'Draft a Research Framework from the current graph',
        design: 'Draft a Design Brief from the current graph',
        contradictions: 'Draft a Tensions & Blindspots Brief from the current graph',
        custom: state.customSynthesisPrompt || 'Summarize key findings from the current graph',
      };
      handleSendSidekickMessage(promptByKind[kind]);
      return;
    }

    setState((prev) => {
      if (act.actionType === 'focus_theme') {
        const next =
          act.payload === 'all'
            ? resetCurateFilters(prev)
            : applySliceFocusCluster(prev, act.payload as SliceFocusThemeId);
        return {
          ...next,
          stage: 'sources',
          sourcesSubPage: 'curation',
        };
      }
      if (act.actionType === 'apply_lens') {
        return {
          ...applyOntologyLens(prev, act.payload as OntologyLensId),
          stage: 'ontology',
        };
      }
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
      if (gap.actionType === 'ingest_preset') {
        const next = addPresetSource(prev, gap.payload, { stayOnStage: true });
        showRecentPageUpdate({
          stage: next.stage,
          summary: `Added ${gap.label}`,
        });
        return next;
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
        onSelectStage={(stage) => setState((prev) => ({ ...prev, stage }))}
        onOpenAddSource={() => setState((prev) => ({ ...prev, addSourceModalOpen: true }))}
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
              setState((prev) => applyCurateFilters(prev, { sourceFilterId: sourceId }))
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
              sources={state.sources}
              slices={state.slices}
              highlightedSliceId={state.highlightedSliceId}
              sourceFilterId={state.sourceFilterId}
              modalityFilter={state.curateModalityFilter}
              signalFilterId={state.curateSignalFilterId}
              activeSliceTheme={state.activeSliceTheme}
              onUpdateFilters={(patch) =>
                setState((prev) => applyCurateFilters(prev, patch))
              }
              onResetFilters={() => setState((prev) => resetCurateFilters(prev))}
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
                activeSliceTheme={state.activeSliceTheme}
                focusedSliceCount={focusedSliceCount}
                totalSliceCount={state.slices.length}
                sources={state.sources}
                slices={state.slices}
                entityTypes={state.entityTypes}
                relationTypes={state.relationTypes}
                previewGraph={previewGraph}
                onApplyLens={(lensId) =>
                  setState((prev) => applyOntologyLens(prev, lensId))
                }
              />
            )}

            {state.stage === 'studio' && (
              <GraphStudioStage
                graph={previewGraph}
                sources={state.sources}
                slices={state.slices}
                selectedItemId={state.selectedGraphItemId}
                canvasFilter={state.graphCanvasFilter}
                exportTitle={studioArtifact.title}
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
        stage={state.stage}
        contextLabel={sidekickContextLabel}
        messages={state.agentMessages}
        graph={previewGraph}
        open={state.agentDrawerOpen}
        workingState={workingState}
        recentPageUpdate={recentPageUpdate}
        onToggleOpen={(nextOpen) =>
          setState((prev) => ({ ...prev, agentDrawerOpen: nextOpen }))
        }
        onSendMessage={handleSendSidekickMessage}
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
        onClose={() => setState((prev) => ({ ...prev, addSourceModalOpen: false }))}
        onAddPreset={(presetId) =>
          setState((prev) =>
            addPresetSource(prev, presetId, { stayOnStage: prev.stage === 'studio' }),
          )
        }
        onAddCustom={(title, modality, content) => {
          const res = addCustomNoteSource(state, title, modality, content);
          if (!res.error) setState(res.state);
          return res.error;
        }}
      />

      <div className="sr-only" role="status" aria-live="polite">
        {state.notice}
      </div>
    </div>
  );
}
