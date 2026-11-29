/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { Bot } from 'lucide-react';
import type {
  AgentActionChip,
  ArtifactKind,
  OntologyLensId,
  StageId,
} from './domain/data';
import {
  addCustomNoteSource,
  addEntityType,
  addManualMention,
  addManualRelation,
  addPresetSource,
  addRelationType,
  applyOntologyLens,
  applySliceFocusCluster,
  applySliceIdsFocus,
  approveHighConfidence,
  createInitialStudioState,
  deriveKnowledgeGraph,
  focusAllSources,
  generateArtifactFromKG,
  includeSlicesInFocus,
  isMentionInFocusedSlice,
  jumpToCuratedSlice,
  jumpToSourceSubPage,
  removeEntityType,
  resetToColdStart,
  reviewMention,
  reviewRelation,
  sendAgentMessage,
  setSourcesSubPage,
  toggleSliceFocus,
  toggleSourceInclusion,
  type StudioState,
} from './domain/workspace';
import { TopNav } from './components/TopNav';
import { EvidenceLocker } from './components/EvidenceLocker';
import { SourcesStage } from './components/SourcesStage';
import { OntologyStage } from './components/OntologyStage';
import { LabelingStage } from './components/LabelingStage';
import { GraphStudioStage } from './components/GraphStudioStage';
import { AgentRail } from './components/AgentRail';
import { AddSourceModal } from './components/AddSourceModal';

export default function App() {
  const [state, setState] = useState<StudioState>(() => createInitialStudioState());

  // Global Escape shortcut for closing AddSourceModal or on-demand Agent drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setState((prev) => {
        if (prev.addSourceModalOpen) return { ...prev, addSourceModalOpen: false };
        if (prev.agentDrawerOpen) return { ...prev, agentDrawerOpen: false };
        return prev;
      });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const includedSourceIds = new Set(
    state.sources.filter((s) => s.included).map((s) => s.id),
  );
  const sliceFocusByAnchor = new Map(
    state.slices.map((sl) => [sl.anchorId, sl.focused]),
  );

  // Mentions scoped to active focused slices for downstream Labeling
  const activeScopedMentions = state.mentions.filter((m) =>
    isMentionInFocusedSlice(m, includedSourceIds, sliceFocusByAnchor),
  );

  const selectedSource =
    state.sources.find((s) => s.id === state.selectedSourceId) ?? state.sources[0];

  const fullGraph = deriveKnowledgeGraph(state, state.includeSuggestedInGraph);
  const allCanonicalNodes = deriveKnowledgeGraph(state, true).nodes;

  const handleAgentAction = (act: AgentActionChip) => {
    setState((prev) => {
      if (act.actionType === 'apply_lens') {
        const next = applyOntologyLens(prev, act.payload as OntologyLensId);
        return {
          ...next,
          stage: 'ontology',
          agentDrawerOpen: false,
          generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
        };
      }
      if (act.actionType === 'goto_stage') {
        return {
          ...prev,
          stage: act.payload as StageId,
          agentDrawerOpen: false,
        };
      }
      if (act.actionType === 'inspect_source') {
        return {
          ...jumpToSourceSubPage(prev, act.payload),
          selectedSourceId: act.payload,
          agentDrawerOpen: false,
        };
      }
      if (act.actionType === 'approve_high_conf') {
        const next = approveHighConfidence(prev);
        return {
          ...next,
          stage: 'studio',
          agentDrawerOpen: false,
          generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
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
        onOpenAddSource={() => setState((prev) => ({ ...prev, addSourceModalOpen: true }))}
      />

      {state.stage === 'sources' ? (
        /* Stage 01: Variation 5 Two-Column Split Shell (280px Source Materials + Scrollable Curation Area) */
        <div className="w-full min-w-0 max-w-[1400px] mx-auto px-5 md:px-10 py-6 md:py-10 lg:min-h-0 lg:overflow-hidden flex flex-col lg:grid lg:grid-cols-[auto_minmax(0,1fr)] lg:gap-14 gap-6">
          <EvidenceLocker
            sources={state.sources}
            slices={state.slices}
            sourcesSubPage={state.sourcesSubPage}
            sourceFilterId={state.sourceFilterId}
            collapsed={state.sourcesSidebarCollapsed}
            onSelectSourceFilter={(sourceId) =>
              setState((prev) => jumpToSourceSubPage(prev, sourceId))
            }
            onToggleSourceIncluded={(sourceId) =>
              setState((prev) => {
                const next = toggleSourceInclusion(prev, sourceId);
                return {
                  ...next,
                  generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
                };
              })
            }
            onToggleSelectAll={(focused) =>
              setState((prev) => {
                const next = focusAllSources(prev, focused);
                return {
                  ...next,
                  generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
                };
              })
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
              mentions={state.mentions}
              sourcesSubPage={state.sourcesSubPage}
              highlightedSliceId={state.highlightedSliceId}
              sourceFilterId={state.sourceFilterId}
              activeSliceTheme={state.activeSliceTheme}
              onSelectSubPage={(subPage) =>
                setState((prev) => setSourcesSubPage(prev, subPage))
              }
              onJumpToSlice={(sliceId) =>
                setState((prev) => jumpToCuratedSlice(prev, sliceId))
              }
              onSelectSourceFilter={(sourceId) =>
                setState((prev) => ({ ...prev, sourceFilterId: sourceId }))
              }
              onToggleSliceFocus={(sliceId) =>
                setState((prev) => {
                  const next = toggleSliceFocus(prev, sliceId);
                  return {
                    ...next,
                    generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
                  };
                })
              }
              onApplyFocusCluster={(themeId) =>
                setState((prev) => {
                  const next = applySliceFocusCluster(prev, themeId);
                  return {
                    ...next,
                    generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
                  };
                })
              }
              onApplySliceIdsFocus={(sliceIds, label) =>
                setState((prev) => {
                  const next = applySliceIdsFocus(prev, sliceIds, label);
                  return {
                    ...next,
                    generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
                  };
                })
              }
              onIncludeModalitySlices={(sliceIds) =>
                setState((prev) => {
                  const next = includeSlicesInFocus(prev, sliceIds);
                  return {
                    ...next,
                    generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
                  };
                })
              }
              onSelectAllSlices={() =>
                setState((prev) => {
                  const next = focusAllSources(prev, true);
                  return {
                    ...next,
                    activeSliceTheme: 'all',
                    generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
                  };
                })
              }
              onContinueToOntology={() =>
                setState((prev) => ({ ...prev, stage: 'ontology' }))
              }
            />
          </main>
        </div>
      ) : (
        /* Stages 02–04: Single Focused Canvas + On-Demand Co-Investigator Drawer */
        <div className="w-full min-w-0 max-w-[1400px] mx-auto px-5 md:px-10 py-6 md:py-10 lg:min-h-0 lg:overflow-y-auto space-y-5">
          <div className="flex items-center justify-end">
            <button
              type="button"
              onClick={() => setState((prev) => ({ ...prev, agentDrawerOpen: true }))}
              className="min-h-[36px] px-4 rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--accent)] hover:border-[var(--accent)]/50 text-[12.5px] font-medium inline-flex items-center gap-2 whitespace-nowrap cursor-pointer transition-colors"
            >
              <Bot className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Co-Investigator</span>
            </button>
          </div>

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
                schemaVersion={state.schemaVersion}
                entityTypes={state.entityTypes}
                relationTypes={state.relationTypes}
                onResetColdStart={() => setState((prev) => resetToColdStart(prev))}
                onApplyLens={(lensId) =>
                  setState((prev) => {
                    const next = applyOntologyLens(prev, lensId);
                    return {
                      ...next,
                      generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
                    };
                  })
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
                onAskAgentAboutOntology={(prompt) =>
                  setState((prev) => ({
                    ...sendAgentMessage(prev, prompt),
                    agentDrawerOpen: true,
                  }))
                }
                onProceedToLabeling={() => setState((prev) => ({ ...prev, stage: 'labeling' }))}
              />
            )}

            {state.stage === 'labeling' && (
              <LabelingStage
                sources={state.sources}
                selectedSource={selectedSource}
                entityTypes={state.entityTypes}
                relationTypes={state.relationTypes}
                mentions={activeScopedMentions}
                relations={state.relations}
                canonicalNodes={allCanonicalNodes}
                onSelectSource={(id) => setState((prev) => ({ ...prev, selectedSourceId: id }))}
                onReviewMention={(id, status, overrideTypeId) =>
                  setState((prev) => {
                    const next = reviewMention(prev, id, status, overrideTypeId);
                    return {
                      ...next,
                      generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
                    };
                  })
                }
                onReviewRelation={(id, status) =>
                  setState((prev) => {
                    const next = reviewRelation(prev, id, status);
                    return {
                      ...next,
                      generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
                    };
                  })
                }
                onApproveHighConfidence={() =>
                  setState((prev) => {
                    const next = approveHighConfidence(prev);
                    return {
                      ...next,
                      generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
                    };
                  })
                }
                onAddManualMention={(params) => {
                  const res = addManualMention(state, params);
                  if (!res.error) {
                    setState({
                      ...res.state,
                      generatedArtifact: generateArtifactFromKG(
                        res.state,
                        res.state.activeArtifactKind,
                      ),
                    });
                  }
                  return res.error;
                }}
                onAddManualRelation={(params) => {
                  const res = addManualRelation(state, params);
                  if (!res.error) {
                    setState({
                      ...res.state,
                      generatedArtifact: generateArtifactFromKG(
                        res.state,
                        res.state.activeArtifactKind,
                      ),
                    });
                  }
                  return res.error;
                }}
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
                selectedItemId={state.selectedGraphItemId}
                includeSuggested={state.includeSuggestedInGraph}
                activeArtifactKind={state.activeArtifactKind}
                artifact={state.generatedArtifact}
                onSelectGraphItem={(id) =>
                  setState((prev) => ({ ...prev, selectedGraphItemId: id }))
                }
                onToggleIncludeSuggested={() =>
                  setState((prev) => ({
                    ...prev,
                    includeSuggestedInGraph: !prev.includeSuggestedInGraph,
                  }))
                }
                onVerifyRelationFromGraph={(relId) =>
                  setState((prev) => {
                    const next = reviewRelation(prev, relId, 'verified');
                    return {
                      ...next,
                      generatedArtifact: generateArtifactFromKG(next, next.activeArtifactKind),
                    };
                  })
                }
                onInspectSource={(sourceId) =>
                  setState((prev) => ({
                    ...jumpToSourceSubPage(prev, sourceId),
                    selectedSourceId: sourceId,
                  }))
                }
                onGenerateArtifact={(kind) =>
                  setState((prev) => ({
                    ...prev,
                    activeArtifactKind: kind,
                    generatedArtifact: generateArtifactFromKG(prev, kind),
                  }))
                }
              />
            )}
          </main>
        </div>
      )}

      {/* Minimal Variation 5 Accessibility & Keyboard Shortcuts Footer */}
      <footer
        aria-label="Keyboard Shortcuts"
        className="w-full border-t border-[var(--border)] bg-[var(--bg)] pb-20 md:pb-0"
      >
        <div className="max-w-[1400px] mx-auto px-5 md:px-10 py-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-2 text-[11.5px] text-[var(--ink-muted)]">
          <span>FieldNotes Investigation Framework</span>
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
        onAddPreset={(presetId) => setState((prev) => addPresetSource(prev, presetId))}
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
