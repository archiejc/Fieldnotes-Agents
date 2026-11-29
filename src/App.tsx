/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import {
  STAGES,
  type AgentActionChip,
  type ArtifactKind,
  type OntologyLensId,
  type SliceFocusThemeId,
  type StageId,
} from './domain/data';
import {
  addCustomNoteSource,
  addEntityType,
  addManualRelation,
  addPresetSource,
  addRelationType,
  applyCurateFilters,
  applyOntologyLens,
  applySliceFocusCluster,
  approveAllHighStakesLeads,
  approveGraphLead,
  createInitialStudioState,
  deriveKnowledgeGraph,
  dismissStageNudge,
  formatArtifactAsMarkdown,
  generateArtifactFromKG,
  getActiveStageNudge,
  jumpToCuratedSlice,
  removeEntityType,
  resetCurateFilters,
  resetToColdStart,
  reviewRelation,
  sendAgentMessage,
  updateOrMergeNode,
  type EvidenceGapAction,
  type StudioState,
} from './domain/workspace';
import { TopNav } from './components/TopNav';
import { EvidenceLocker } from './components/EvidenceLocker';
import { SourcesStage } from './components/SourcesStage';
import { OntologyStage } from './components/OntologyStage';
import { GraphStudioStage } from './components/GraphStudioStage';
import { AgentRail } from './components/AgentRail';
import { AddSourceModal } from './components/AddSourceModal';

export default function App() {
  const [state, setState] = useState<StudioState>(() => createInitialStudioState());

  // Global keyboard shortcuts: [Esc] close overlays, [← / →] move between the 3 calm stages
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
        if (prev.addSourceModalOpen || prev.agentDrawerOpen) return prev;
        const idx = STAGES.findIndex((s) => s.id === prev.stage);
        if (idx < 0) return prev;
        const nextIdx =
          (idx + (e.key === 'ArrowLeft' ? STAGES.length - 1 : 1)) % STAGES.length;
        const nextStage = STAGES[nextIdx].id;
        return {
          ...prev,
          stage: nextStage,
          generatedArtifact:
            nextStage === 'studio'
              ? generateArtifactFromKG(prev, prev.activeArtifactKind)
              : prev.generatedArtifact,
        };
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const fullGraph = useMemo(
    () => deriveKnowledgeGraph(state, state.includeSuggestedInGraph),
    [state],
  );
  const previewGraph = useMemo(() => deriveKnowledgeGraph(state, true), [state]);
  const pendingLeadCount = useMemo(
    () => previewGraph.edges.filter((e) => e.status === 'suggested').length,
    [previewGraph],
  );
  const focusedSliceCount = useMemo(
    () => state.slices.filter((sl) => sl.focused).length,
    [state.slices],
  );
  const stageNudge = useMemo(() => getActiveStageNudge(state), [state]);
  const artifactMarkdown = useMemo(
    () =>
      state.generatedArtifact
        ? formatArtifactAsMarkdown(state, state.generatedArtifact)
        : '',
    [state],
  );

  const handleAgentAction = (act: AgentActionChip) => {
    setState((prev) => {
      if (act.actionType === 'focus_theme') {
        return {
          ...applySliceFocusCluster(prev, act.payload as SliceFocusThemeId),
          stage: 'sources',
          sourcesSubPage: 'curation',
          agentDrawerOpen: false,
        };
      }
      if (act.actionType === 'apply_lens') {
        return {
          ...applyOntologyLens(prev, act.payload as OntologyLensId),
          stage: 'ontology',
          agentDrawerOpen: false,
        };
      }
      if (act.actionType === 'goto_stage') {
        const targetStage = act.payload as StageId;
        return {
          ...prev,
          stage: targetStage,
          agentDrawerOpen: false,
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
          agentDrawerOpen: false,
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
          agentDrawerOpen: false,
        };
      }
      if (act.actionType === 'generate_artifact') {
        const kind = act.payload as ArtifactKind;
        return {
          ...prev,
          stage: 'studio',
          activeArtifactKind: kind,
          generatedArtifact: generateArtifactFromKG(prev, kind),
          agentDrawerOpen: false,
        };
      }
      if (act.actionType === 'open_add_source') {
        if (act.payload === 'modal') {
          return { ...prev, addSourceModalOpen: true, agentDrawerOpen: false };
        }
        return {
          ...addPresetSource(prev, act.payload, { stayOnStage: prev.stage === 'studio' }),
          agentDrawerOpen: false,
        };
      }
      return prev;
    });
  };

  const handleGapAction = (gap: EvidenceGapAction) => {
    setState((prev) => {
      if (gap.actionType === 'review_lead') {
        return {
          ...prev,
          includeSuggestedInGraph: true,
          selectedGraphItemId: gap.payload,
        };
      }
      if (gap.actionType === 'ingest_preset') {
        return addPresetSource(prev, gap.payload, { stayOnStage: true });
      }
      if (gap.actionType === 'open_add_source') {
        return { ...prev, addSourceModalOpen: true };
      }
      return prev;
    });
  };

  return (
    <div className="min-h-dvh lg:h-dvh lg:overflow-hidden grid grid-cols-[minmax(0,1fr)] grid-rows-[auto_1fr_auto] bg-[var(--bg)] text-[var(--ink)]">
      <a
        href="#main-stage"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-3 focus:z-50 focus:px-3.5 focus:py-2 focus:rounded-full focus:bg-[var(--surface-solid)] focus:text-[var(--accent)] focus:border focus:border-[var(--accent)] text-sm font-medium"
      >
        Skip to workspace
      </a>

      <TopNav
        stage={state.stage}
        pendingLeadCount={pendingLeadCount}
        onSelectStage={(stage) =>
          setState((prev) => ({
            ...prev,
            stage,
            generatedArtifact:
              stage === 'studio'
                ? generateArtifactFromKG(prev, prev.activeArtifactKind)
                : prev.generatedArtifact,
          }))
        }
        onOpenAgent={() => setState((prev) => ({ ...prev, agentDrawerOpen: true }))}
        onOpenAddSource={() => setState((prev) => ({ ...prev, addSourceModalOpen: true }))}
      />

      {state.stage === 'sources' ? (
        /* Stage 01: Unified Single-View Curate Shell (Source Filter Sidebar + Visual Filters + Inline Media Slices) */
        <div className="w-full min-w-0 max-w-[1400px] mx-auto px-5 md:px-10 py-6 md:py-10 lg:min-h-0 lg:overflow-hidden flex flex-col lg:grid lg:grid-cols-[auto_minmax(0,1fr)] lg:gap-14 gap-6">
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
            className="min-w-0 lg:min-h-0 lg:overflow-y-auto lg:pr-3 focus:outline-none"
          >
            <SourcesStage
              sources={state.sources}
              slices={state.slices}
              highlightedSliceId={state.highlightedSliceId}
              sourceFilterId={state.sourceFilterId}
              modalityFilter={state.curateModalityFilter}
              signalFilterId={state.curateSignalFilterId}
              activeSliceTheme={state.activeSliceTheme}
              stageNudge={stageNudge}
              onTriggerAgentAction={handleAgentAction}
              onDismissNudge={(id) => setState((prev) => dismissStageNudge(prev, id))}
              onUpdateFilters={(patch) =>
                setState((prev) => applyCurateFilters(prev, patch))
              }
              onResetFilters={() => setState((prev) => resetCurateFilters(prev))}
              onContinueToOntology={() =>
                setState((prev) => ({ ...prev, stage: 'ontology' }))
              }
              onJumpToStudio={() =>
                setState((prev) => ({
                  ...prev,
                  stage: 'studio',
                  generatedArtifact: generateArtifactFromKG(prev, prev.activeArtifactKind),
                }))
              }
            />
          </main>
        </div>
      ) : (
        /* Stages 02 & 03: Single Focused Canvas */
        <div className="w-full min-w-0 max-w-[1400px] mx-auto px-5 md:px-10 py-6 md:py-10 lg:min-h-0 lg:overflow-y-auto">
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
                schemaVersion={state.schemaVersion}
                sources={state.sources}
                entityTypes={state.entityTypes}
                relationTypes={state.relationTypes}
                previewGraph={previewGraph}
                stageNudge={stageNudge}
                onTriggerAgentAction={handleAgentAction}
                onDismissNudge={(id) => setState((prev) => dismissStageNudge(prev, id))}
                onResetColdStart={() => setState((prev) => resetToColdStart(prev))}
                onApplyLens={(lensId) =>
                  setState((prev) => applyOntologyLens(prev, lensId))
                }
                onSelectTheme={(themeId) =>
                  setState((prev) => applySliceFocusCluster(prev, themeId))
                }
                onAddEntityType={(name, color, desc) => {
                  const res = addEntityType(state, name, color, desc);
                  if (!res.error) setState(res.state);
                  return res.error;
                }}
                onRemoveEntityType={(id) => setState((prev) => removeEntityType(prev, id))}
                onAddRelationType={(name, fromId, toId, desc) => {
                  const res = addRelationType(state, name, fromId, toId, desc);
                  if (!res.error) setState(res.state);
                  return res.error;
                }}
                onInspectInStudio={(itemId) =>
                  setState((prev) => ({
                    ...prev,
                    stage: 'studio',
                    includeSuggestedInGraph: true,
                    selectedGraphItemId: itemId,
                    generatedArtifact: generateArtifactFromKG(prev, prev.activeArtifactKind),
                  }))
                }
                onAskAgentAboutOntology={(prompt) =>
                  setState((prev) => ({
                    ...sendAgentMessage(prev, prompt),
                    agentDrawerOpen: true,
                  }))
                }
                onProceedToStudio={() =>
                  setState((prev) => ({
                    ...prev,
                    stage: 'studio',
                    generatedArtifact: generateArtifactFromKG(prev, prev.activeArtifactKind),
                  }))
                }
              />
            )}

            {state.stage === 'studio' && (
              <GraphStudioStage
                graph={fullGraph}
                sources={state.sources}
                slices={state.slices}
                entityTypes={state.entityTypes}
                relationTypes={state.relationTypes}
                selectedItemId={state.selectedGraphItemId}
                includeSuggested={state.includeSuggestedInGraph}
                activeArtifactKind={state.activeArtifactKind}
                customSynthesisPrompt={state.customSynthesisPrompt}
                artifact={state.generatedArtifact}
                artifactMarkdown={artifactMarkdown}
                stageNudge={stageNudge}
                onTriggerAgentAction={handleAgentAction}
                onDismissNudge={(id) => setState((prev) => dismissStageNudge(prev, id))}
                onSelectGraphItem={(id) =>
                  setState((prev) => ({ ...prev, selectedGraphItemId: id }))
                }
                onToggleIncludeSuggested={() =>
                  setState((prev) => ({
                    ...prev,
                    includeSuggestedInGraph: !prev.includeSuggestedInGraph,
                  }))
                }
                onApproveLead={(relId) =>
                  setState((prev) => approveGraphLead(prev, relId))
                }
                onApproveAllLeads={() =>
                  setState((prev) => approveAllHighStakesLeads(prev))
                }
                onDismissRelation={(relId) =>
                  setState((prev) => reviewRelation(prev, relId, 'rejected'))
                }
                onUnverifyRelation={(relId) =>
                  setState((prev) => reviewRelation(prev, relId, 'suggested'))
                }
                onUpdateOrMergeNode={(nodeId, params) => {
                  const res = updateOrMergeNode(state, nodeId, params);
                  if (!res.error) setState(res.state);
                  return res.error;
                }}
                onAddManualRelation={(params) => {
                  const res = addManualRelation(state, params);
                  if (!res.error) setState(res.state);
                  return res.error;
                }}
                onJumpToSlice={(sliceId) =>
                  setState((prev) => jumpToCuratedSlice(prev, sliceId))
                }
                onInspectSource={(sourceId) =>
                  setState((prev) => ({
                    ...applyCurateFilters(prev, {
                      sourceFilterId: sourceId,
                      modalityFilter: null,
                      signalFilterId: null,
                      themeFilter: 'all',
                    }),
                    stage: 'sources',
                  }))
                }
                onGenerateArtifact={(kind, customPrompt) =>
                  setState((prev) => {
                    const nextCustomPrompt =
                      customPrompt !== undefined ? customPrompt : prev.customSynthesisPrompt;
                    return {
                      ...prev,
                      activeArtifactKind: kind,
                      customSynthesisPrompt: nextCustomPrompt,
                      generatedArtifact: generateArtifactFromKG(prev, kind, nextCustomPrompt),
                    };
                  })
                }
                onTriggerGapAction={handleGapAction}
              />
            )}
          </main>
        </div>
      )}

      {/* Minimal Accessibility & Keyboard Shortcuts Footer */}
      <footer
        aria-label="Keyboard Shortcuts"
        className="w-full border-t border-[var(--border)] bg-[var(--bg)] pb-20 md:pb-0"
      >
        <div className="max-w-[1400px] mx-auto px-5 md:px-10 py-3.5 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-[11.5px] text-[var(--ink-muted)]">
          <span>FieldNotes · Multimodal Knowledge Sidekick</span>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 font-mono text-[11px]">
            <span>[Esc] Close</span>
            <span>[← / →] Stages</span>
            <span>[⌘+Enter] Send</span>
          </div>
        </div>
      </footer>

      <AgentRail
        stage={state.stage}
        messages={state.agentMessages}
        open={state.agentDrawerOpen}
        onClose={() => setState((prev) => ({ ...prev, agentDrawerOpen: false }))}
        onSendMessage={(prompt) => setState((prev) => sendAgentMessage(prev, prompt))}
        onTriggerAction={handleAgentAction}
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
