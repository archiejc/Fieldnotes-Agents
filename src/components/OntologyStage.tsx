import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  HelpCircle,
  MessageSquare,
  Plus,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import {
  ENTITY_COLOR_STYLES,
  formatShortSourceName,
  ONTOLOGY_LENSES,
  SLICE_FOCUS_THEMES,
  type AgentActionChip,
  type EntityColorKey,
  type OntologyEntityType,
  type OntologyLensId,
  type OntologyRelationType,
  type ProjectSource,
  type SliceFocusThemeId,
} from '../domain/data';
import type {
  CanonicalGraphNode,
  DerivedGraphEdge,
  DerivedKnowledgeGraph,
  StageNudge,
} from '../domain/workspace';
import { StageNudgeBar } from './StageNudgeBar';

interface OntologyStageProps {
  coldStart: boolean;
  activeLens: OntologyLensId | 'custom';
  activeSliceTheme: SliceFocusThemeId;
  focusedSliceCount: number;
  totalSliceCount: number;
  schemaVersion: number;
  sources: ProjectSource[];
  entityTypes: OntologyEntityType[];
  relationTypes: OntologyRelationType[];
  previewGraph: DerivedKnowledgeGraph;
  stageNudge: StageNudge | null;
  onTriggerAgentAction: (action: AgentActionChip) => void;
  onDismissNudge: (nudgeId: string) => void;
  onResetColdStart: () => void;
  onApplyLens: (lensId: OntologyLensId) => void;
  onSelectTheme: (themeId: SliceFocusThemeId) => void;
  onAddEntityType: (name: string, color: EntityColorKey, desc: string) => string | null;
  onRemoveEntityType: (id: string) => void;
  onAddRelationType: (name: string, fromId: string, toId: string, desc: string) => string | null;
  onInspectInStudio: (itemId: string) => void;
  onAskAgentAboutOntology: (prompt: string) => void;
  onProceedToStudio: () => void;
}

const COLOR_OPTIONS: ReadonlyArray<{ key: EntityColorKey; label: string }> = [
  { key: 'teal', label: 'Teal' },
  { key: 'lapis', label: 'Lapis' },
  { key: 'amber', label: 'Amber' },
  { key: 'crimson', label: 'Crimson' },
  { key: 'plum', label: 'Plum' },
  { key: 'forest', label: 'Forest' },
];

const SHORT_LENS_LABEL: Record<OntologyLensId, string> = {
  balanced: 'Socio-Technical',
  safety: 'Safety & Perception',
  audit: 'Maintenance Chain',
};

const SHORT_THEME_LABEL: Record<SliceFocusThemeId, string> = {
  all: 'All',
  contradiction: 'Contradiction',
  mobility: 'Mobility',
  hardware: 'Hardware',
};

export function OntologyStage({
  coldStart,
  activeLens,
  activeSliceTheme,
  focusedSliceCount,
  totalSliceCount,
  schemaVersion,
  sources,
  entityTypes,
  relationTypes,
  previewGraph,
  stageNudge,
  onTriggerAgentAction,
  onDismissNudge,
  onResetColdStart,
  onApplyLens,
  onSelectTheme,
  onAddEntityType,
  onRemoveEntityType,
  onAddRelationType,
  onInspectInStudio,
  onAskAgentAboutOntology,
  onProceedToStudio,
}: OntologyStageProps) {
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [expandedRelId, setExpandedRelId] = useState<string | null>(null);

  const [showEntityForm, setShowEntityForm] = useState(false);
  const [newEntityName, setNewEntityName] = useState('');
  const [newEntityColor, setNewEntityColor] = useState<EntityColorKey>('lapis');
  const [newEntityDesc, setNewEntityDesc] = useState('');
  const [entityError, setEntityError] = useState<string | null>(null);

  const [showRelForm, setShowRelForm] = useState(false);
  const [newRelName, setNewRelName] = useState('');
  const [newRelFrom, setNewRelFrom] = useState('');
  const [newRelTo, setNewRelTo] = useState('');
  const [newRelDesc, setNewRelDesc] = useState('');
  const [relError, setRelError] = useState<string | null>(null);

  const entityMap = new Map(entityTypes.map((e) => [e.id, e]));
  const sourceTitleMap = useMemo(
    () => new Map(sources.map((s) => [s.id, formatShortSourceName(s.title)])),
    [sources],
  );
  const selectedEntity = selectedEntityId ? entityMap.get(selectedEntityId) ?? null : null;

  const nodesByType = useMemo(() => {
    const map = new Map<string, CanonicalGraphNode[]>();
    for (const node of previewGraph.nodes) {
      const list = map.get(node.entityTypeId) ?? [];
      list.push(node);
      map.set(node.entityTypeId, list);
    }
    return map;
  }, [previewGraph.nodes]);

  const edgesByType = useMemo(() => {
    const map = new Map<string, DerivedGraphEdge[]>();
    for (const edge of previewGraph.edges) {
      const list = map.get(edge.relationTypeId) ?? [];
      list.push(edge);
      map.set(edge.relationTypeId, list);
    }
    return map;
  }, [previewGraph.edges]);

  const pendingNodesCount = previewGraph.nodes.filter(
    (n) => n.verifiedCount === 0 && n.suggestedCount > 0,
  ).length;
  const pendingEdgesCount = previewGraph.edges.filter((e) => e.status === 'suggested').length;
  const totalToCheck = pendingNodesCount + pendingEdgesCount;

  const selectedEntityNodes = selectedEntity ? nodesByType.get(selectedEntity.id) ?? [] : [];
  const selectedEntityFound = selectedEntityNodes.filter((n) => n.verifiedCount > 0).length;
  const selectedEntityLeads = selectedEntityNodes.filter(
    (n) => n.verifiedCount === 0 && n.suggestedCount > 0,
  ).length;

  const formatSourceNames = (sourceIds: ReadonlyArray<string>) => {
    const names = sourceIds.map((id) => sourceTitleMap.get(id)).filter(Boolean) as string[];
    if (names.length === 0) return '';
    if (names.length <= 2) return names.join(', ');
    return `${names.slice(0, 2).join(', ')} +${names.length - 2}`;
  };

  const handleEntitySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const err = onAddEntityType(newEntityName, newEntityColor, newEntityDesc);
    if (err) {
      setEntityError(err);
      return;
    }
    setNewEntityName('');
    setNewEntityDesc('');
    setEntityError(null);
    setShowEntityForm(false);
  };

  const handleRelSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const fromId = newRelFrom || entityTypes[0]?.id || '';
    const toId = newRelTo || entityTypes[1]?.id || entityTypes[0]?.id || '';
    const err = onAddRelationType(newRelName, fromId, toId, newRelDesc);
    if (err) {
      setRelError(err);
      return;
    }
    setNewRelName('');
    setNewRelDesc('');
    setRelError(null);
    setShowRelForm(false);
  };

  return (
    <div className="space-y-5 pb-4">
      {/* Compact Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-baseline gap-3">
          <h1 className="text-[28px] md:text-[34px] font-semibold tracking-[-0.035em] leading-none text-[var(--ink)]">
            Ontology
          </h1>
          <span className="text-[12.5px] text-[var(--ink-muted)] tabular-nums">
            Version {schemaVersion}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() =>
              onAskAgentAboutOntology('Propose the best lens for my focused slices.')
            }
            className="min-h-[34px] px-3 rounded-full border border-[var(--border)] text-[12px] font-medium text-[var(--accent)] hover:border-[var(--accent)]/50 inline-flex items-center gap-1.5 cursor-pointer"
          >
            <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Ask Sidekick</span>
          </button>
          {!coldStart && (
            <button
              type="button"
              onClick={onResetColdStart}
              className="min-h-[34px] px-3 rounded-full border border-[var(--border)] text-[12px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" aria-hidden="true" />
              <span>Blank</span>
            </button>
          )}
          <button
            type="button"
            onClick={onProceedToStudio}
            disabled={entityTypes.length === 0}
            className="min-h-[36px] px-4 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-40 text-white text-[13px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
          >
            <span>Graph &amp; Studio</span>
            <ArrowRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          </button>
        </div>
      </div>

      <StageNudgeBar
        nudge={stageNudge}
        onTriggerAction={onTriggerAgentAction}
        onDismiss={onDismissNudge}
      />

      {/* Dedicated Control Dock: LENS (Perspective) + THEME (Evidence Scope) */}
      <div className="rounded-2xl bg-[var(--subtle)] border border-[var(--border)] overflow-hidden divide-y divide-[var(--border)]">
        {/* Row 1: LENS Control Row */}
        <div className="px-4 py-3 flex flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center justify-center min-w-[76px] px-2.5 py-1 rounded-lg bg-[var(--ink)] text-[var(--bg)] font-mono text-[11px] font-bold uppercase tracking-[0.08em] shrink-0">
            Lens
          </span>
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Ontology lens">
            {(Object.keys(ONTOLOGY_LENSES) as OntologyLensId[]).map((lensKey) => {
              const lens = ONTOLOGY_LENSES[lensKey];
              const isSelected = !coldStart && activeLens === lensKey;
              return (
                <button
                  key={lensKey}
                  type="button"
                  title={lens.tagline}
                  onClick={() => {
                    setSelectedEntityId(null);
                    setExpandedRelId(null);
                    onApplyLens(lensKey);
                  }}
                  className={`min-h-[34px] px-3.5 rounded-full border text-[12.5px] inline-flex items-center transition-all cursor-pointer ${
                    isSelected
                      ? 'bg-[var(--ink)] text-[var(--bg)] border-[var(--ink)] font-semibold shadow-xs'
                      : 'bg-[var(--surface-solid)] border-[var(--border)] text-[var(--ink)] hover:border-[var(--ink-muted)] font-medium'
                  }`}
                >
                  {SHORT_LENS_LABEL[lensKey]}
                </button>
              );
            })}
          </div>
        </div>

        {/* Row 2: THEME Scope Row + Quiet Scope Summary */}
        <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2.5" role="group" aria-label="Theme scope">
            <span className="inline-flex items-center justify-center min-w-[76px] px-2.5 py-1 rounded-lg bg-[var(--accent)] text-white font-mono text-[11px] font-bold uppercase tracking-[0.08em] shrink-0">
              Theme
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {SLICE_FOCUS_THEMES.map((theme) => {
                const isSelected = activeSliceTheme === theme.id;
                return (
                  <button
                    key={theme.id}
                    type="button"
                    aria-pressed={isSelected}
                    title={theme.description}
                    onClick={() => onSelectTheme(theme.id)}
                    className={`min-h-[32px] px-3.5 rounded-full border text-[12.5px] transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-[var(--accent)] border-[var(--accent)] text-white font-semibold shadow-xs'
                        : 'bg-[var(--surface-solid)] border-[var(--border)] text-[var(--ink)] hover:border-[var(--accent)]/60 font-medium'
                    }`}
                  >
                    {SHORT_THEME_LABEL[theme.id]}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[12px] tabular-nums">
            <span className="px-2.5 py-1 rounded-lg bg-[var(--surface-solid)] border border-[var(--border)] text-[var(--ink-muted)] font-medium">
              {focusedSliceCount === totalSliceCount
                ? `${totalSliceCount} slices`
                : `${focusedSliceCount} of ${totalSliceCount} slices`}
            </span>
            {totalToCheck > 0 && (
              <span className="px-2.5 py-1 rounded-lg bg-[#D97706]/14 text-[#B45309] dark:text-[#FBBF24] font-semibold">
                {totalToCheck} to check
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Cold-Start Prompt */}
      {coldStart || entityTypes.length === 0 ? (
        <div className="rounded-2xl bg-[var(--surface)] border border-dashed border-[var(--border)] p-8 text-center max-w-md mx-auto space-y-3">
          <p className="text-[15px] font-semibold text-[var(--ink)]">Blank Ontology</p>
          <div className="flex flex-wrap justify-center gap-2">
            <button
              type="button"
              onClick={() => onApplyLens('balanced')}
              className="min-h-[36px] px-4 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12.5px] font-medium cursor-pointer"
            >
              Auto-Discover
            </button>
            <button
              type="button"
              onClick={() => setShowEntityForm(true)}
              className="min-h-[36px] px-4 rounded-full border border-[var(--border)] text-[12.5px] font-medium text-[var(--ink)] cursor-pointer"
            >
              + Entity Type
            </button>
          </div>
        </div>
      ) : null}

      {/* Visual Schema Content Cards (Quiet Items, Stats Revealed On Click) */}
      {(entityTypes.length > 0 || showEntityForm) && (
        <div className="space-y-5">
          {/* 1. Entities Content Card */}
          <section className="rounded-2xl bg-[var(--surface)] border border-[var(--border)] overflow-hidden">
            <div className="px-4 sm:px-5 py-3 bg-[var(--subtle)]/75 border-b border-[var(--border)] flex items-center justify-between gap-2">
              <h2 className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--ink)] text-[var(--bg)] font-mono text-[10.5px] font-bold uppercase tracking-[0.08em]">
                Entities
              </h2>
              <button
                type="button"
                onClick={() => setShowEntityForm((v) => !v)}
                className="min-h-[28px] px-3 rounded-full border border-[var(--border)] bg-[var(--surface-solid)] text-[12px] font-medium text-[var(--ink)] hover:border-[var(--ink-muted)] inline-flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3 h-3" aria-hidden="true" />
                <span>Add</span>
              </button>
            </div>

            <div className="p-4 sm:p-5 space-y-3.5">
              <div className="flex flex-wrap items-center gap-2.5">
                {entityTypes.map((et) => {
                  const style = ENTITY_COLOR_STYLES[et.color];
                  const active = selectedEntityId === et.id;
                  const matched = nodesByType.get(et.id) ?? [];
                  const hasLead = matched.some(
                    (n) => n.verifiedCount === 0 && n.suggestedCount > 0,
                  );
                  const empty = matched.length === 0;

                  return (
                    <button
                      key={et.id}
                      type="button"
                      aria-expanded={active}
                      onClick={() => setSelectedEntityId(active ? null : et.id)}
                      className={`min-h-[38px] px-3.5 rounded-xl border inline-flex items-center gap-2 text-[13px] font-medium transition-all cursor-pointer ${
                        active
                          ? `${style.subtleBg} ${style.border} text-[var(--ink)] font-semibold ring-1 ring-[var(--accent)]/30`
                          : empty
                            ? 'bg-[var(--bg)] border-dashed border-[var(--border)] text-[var(--ink-muted)] opacity-50 hover:opacity-85'
                            : 'bg-[var(--bg)] border-[var(--border)] text-[var(--ink)] hover:border-[var(--ink-muted)]'
                      }`}
                    >
                      <span className={`w-2.5 h-2.5 rounded-full ${style.dot}`} aria-hidden="true" />
                      <span>{et.name}</span>
                      {hasLead && (
                        <span
                          title="Contains unverified lead to check"
                          className="w-2 h-2 rounded-full bg-[#D97706] dark:bg-[#FBBF24]"
                        />
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Click-to-Expand Inline Details: Plain-English Counts + Extracted Instances */}
              {selectedEntity && (
                <div className="rounded-xl bg-[var(--bg)] border border-[var(--border)] px-4 py-3 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <p className="text-[12.5px] text-[var(--ink-muted)]">
                        {selectedEntity.description}
                      </p>
                      <span className="text-[12px] font-medium text-[var(--ink)]">
                        · {selectedEntityFound} found
                        {selectedEntityLeads > 0 ? `, ${selectedEntityLeads} to check` : ''}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        onRemoveEntityType(selectedEntity.id);
                        setSelectedEntityId(null);
                      }}
                      aria-label={`Remove ${selectedEntity.name}`}
                      className="min-h-[28px] px-2.5 rounded-full text-[12px] text-[var(--ink-muted)] hover:text-[#FF3B30] hover:bg-[var(--subtle)] inline-flex items-center gap-1 shrink-0 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Remove</span>
                    </button>
                  </div>

                  {selectedEntityNodes.length === 0 ? (
                    <p className="text-[12px] text-[var(--ink-muted)]">
                      None found under “{SHORT_THEME_LABEL[activeSliceTheme]}”.
                    </p>
                  ) : (
                    <div className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
                      {selectedEntityNodes.map((node) => {
                        const isLead = node.verifiedCount === 0 && node.suggestedCount > 0;
                        const sourceLabel = formatSourceNames(node.sourceIds);
                        return (
                          <div
                            key={node.id}
                            className="px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                          >
                            <div className="flex flex-wrap items-center gap-2 min-w-0">
                              {isLead ? (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#B45309]/12 text-[#B45309] dark:text-[#FBBF24] text-[11px] font-semibold">
                                  <HelpCircle className="w-3 h-3" aria-hidden="true" />
                                  Check
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#34C759]/12 text-[#248A3D] dark:text-[#30D158] text-[11px] font-semibold">
                                  <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                                  Found
                                </span>
                              )}
                              <span className="text-[13px] font-medium text-[var(--ink)]">
                                {node.name}
                              </span>
                              {sourceLabel && (
                                <span className="text-[12px] text-[var(--ink-muted)]">
                                  {sourceLabel}
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() => onInspectInStudio(node.id)}
                              className="min-h-[26px] px-2.5 rounded-full border border-[var(--border)] text-[11.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--accent)] hover:border-[var(--accent)]/40 inline-flex items-center gap-1 cursor-pointer"
                            >
                              <span>Graph</span>
                              <ArrowUpRight className="w-3 h-3" aria-hidden="true" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {showEntityForm && (
                <form
                  onSubmit={handleEntitySubmit}
                  className="rounded-xl bg-[var(--subtle)] p-3.5 space-y-2.5 border border-[var(--border)]"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <input
                      id="new-entity-name"
                      type="text"
                      placeholder="Class Name (e.g. SensorMetric)"
                      value={newEntityName}
                      onChange={(e) => {
                        setNewEntityName(e.target.value);
                        if (entityError) setEntityError(null);
                      }}
                      className="sm:col-span-2 h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-3 text-[13px] text-[var(--ink)]"
                    />
                    <select
                      id="new-entity-color"
                      aria-label="Color key"
                      value={newEntityColor}
                      onChange={(e) => setNewEntityColor(e.target.value as EntityColorKey)}
                      className="h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[13px] text-[var(--ink)]"
                    >
                      {COLOR_OPTIONS.map((c) => (
                        <option key={c.key} value={c.key}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <input
                    id="new-entity-desc"
                    type="text"
                    placeholder="Short definition (optional)"
                    value={newEntityDesc}
                    onChange={(e) => setNewEntityDesc(e.target.value)}
                    className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-3 text-[13px] text-[var(--ink)]"
                  />
                  {entityError && (
                    <p role="alert" className="text-[12px] text-[#FF3B30]">
                      {entityError}
                    </p>
                  )}
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowEntityForm(false)}
                      className="px-3 py-1 text-[12px] text-[var(--ink-muted)] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="px-4 py-1 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12px] font-medium cursor-pointer"
                    >
                      Save
                    </button>
                  </div>
                </form>
              )}
            </div>
          </section>

          {/* 2. Relations Content Card */}
          <section className="rounded-2xl bg-[var(--surface)] border border-[var(--border)] overflow-hidden">
            <div className="px-4 sm:px-5 py-3 bg-[var(--subtle)]/75 border-b border-[var(--border)] flex items-center justify-between gap-2">
              <h2 className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--ink)] text-[var(--bg)] font-mono text-[10.5px] font-bold uppercase tracking-[0.08em]">
                Relations
              </h2>
              <button
                type="button"
                onClick={() => setShowRelForm((v) => !v)}
                disabled={entityTypes.length === 0}
                className="min-h-[28px] px-3 rounded-full border border-[var(--border)] bg-[var(--surface-solid)] text-[12px] font-medium text-[var(--ink)] hover:border-[var(--ink-muted)] inline-flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3 h-3" aria-hidden="true" />
                <span>Add</span>
              </button>
            </div>

            <div className="p-4 sm:p-5 space-y-3.5">
              {showRelForm && entityTypes.length > 0 && (
                <form
                  onSubmit={handleRelSubmit}
                  className="rounded-xl bg-[var(--subtle)] p-3.5 space-y-2.5 border border-[var(--border)]"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <select
                      aria-label="From entity type"
                      value={newRelFrom || entityTypes[0]?.id}
                      onChange={(e) => setNewRelFrom(e.target.value)}
                      className="h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[13px] text-[var(--ink)]"
                    >
                      {entityTypes.map((et) => (
                        <option key={et.id} value={et.id}>
                          {et.name}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      placeholder="PREDICATE"
                      value={newRelName}
                      onChange={(e) => {
                        setNewRelName(e.target.value);
                        if (relError) setRelError(null);
                      }}
                      className="h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-3 font-mono text-[12.5px] text-[var(--ink)]"
                    />
                    <select
                      aria-label="To entity type"
                      value={newRelTo || entityTypes[1]?.id || entityTypes[0]?.id}
                      onChange={(e) => setNewRelTo(e.target.value)}
                      className="h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[13px] text-[var(--ink)]"
                    >
                      {entityTypes.map((et) => (
                        <option key={et.id} value={et.id}>
                          {et.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <input
                    type="text"
                    placeholder="Short rule (optional)"
                    value={newRelDesc}
                    onChange={(e) => setNewRelDesc(e.target.value)}
                    className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-3 text-[13px] text-[var(--ink)]"
                  />
                  {relError && (
                    <p role="alert" className="text-[12px] text-[#FF3B30]">
                      {relError}
                    </p>
                  )}
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowRelForm(false)}
                      className="px-3 py-1 text-[12px] text-[var(--ink-muted)] cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="px-4 py-1 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12px] font-medium cursor-pointer"
                    >
                      Save
                    </button>
                  </div>
                </form>
              )}

              <div className="divide-y divide-[var(--border)] rounded-xl border border-[var(--border)] bg-[var(--bg)] overflow-hidden">
                {relationTypes.map((rt) => {
                  const fromEt = entityMap.get(rt.fromTypeId);
                  const toEt = entityMap.get(rt.toTypeId);
                  const fromColor = fromEt
                    ? ENTITY_COLOR_STYLES[fromEt.color]
                    : ENTITY_COLOR_STYLES.teal;
                  const toColor = toEt
                    ? ENTITY_COLOR_STYLES[toEt.color]
                    : ENTITY_COLOR_STYLES.lapis;
                  const isExp = expandedRelId === rt.id;
                  const matchedEdges = edgesByType.get(rt.id) ?? [];
                  const foundCount = matchedEdges.filter((e) => e.status === 'verified').length;
                  const leadCount = matchedEdges.filter((e) => e.status === 'suggested').length;
                  const empty = matchedEdges.length === 0;

                  return (
                    <div
                      key={rt.id}
                      className={`px-4 py-2.5 transition-opacity ${
                        empty && !isExp ? 'opacity-50 hover:opacity-85' : ''
                      }`}
                    >
                      <button
                        type="button"
                        aria-expanded={isExp}
                        onClick={() => setExpandedRelId(isExp ? null : rt.id)}
                        className="w-full flex items-center justify-between gap-3 text-left cursor-pointer"
                      >
                        <div className="flex flex-wrap items-center gap-2 text-[13px] min-w-0">
                          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink)]">
                            <span className={`w-2 h-2 rounded-full ${fromColor.dot}`} aria-hidden="true" />
                            <span>{fromEt?.name ?? 'Entity'}</span>
                          </span>
                          <span aria-hidden="true" className="text-[var(--ink-muted)]">──</span>
                          <span className="font-mono text-[11.5px] font-semibold px-2 py-0.5 rounded-full bg-[var(--subtle)] text-[var(--accent)]">
                            {rt.name}
                          </span>
                          <span aria-hidden="true" className="text-[var(--ink-muted)]">─▶</span>
                          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink)]">
                            <span className={`w-2 h-2 rounded-full ${toColor.dot}`} aria-hidden="true" />
                            <span>{toEt?.name ?? 'Entity'}</span>
                          </span>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {leadCount > 0 && (
                            <span className="px-2 py-0.5 rounded-full bg-[#B45309]/14 text-[#B45309] dark:text-[#FBBF24] text-[11px] font-semibold">
                              Needs check
                            </span>
                          )}
                          {isExp ? (
                            <ChevronUp className="w-4 h-4 text-[var(--ink-muted)] shrink-0" aria-hidden="true" />
                          ) : (
                            <ChevronDown className="w-4 h-4 text-[var(--ink-muted)] shrink-0" aria-hidden="true" />
                          )}
                        </div>
                      </button>

                      {isExp && (
                        <div className="mt-2.5 pt-2.5 border-t border-[var(--border)] space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                            <p className="text-[var(--ink-muted)]">{rt.description}</p>
                            <span className="text-[12px] font-medium text-[var(--ink)]">
                              {foundCount} found{leadCount > 0 ? `, ${leadCount} to check` : ''}
                            </span>
                          </div>
                          {matchedEdges.length === 0 ? (
                            <p className="text-[12px] text-[var(--ink-muted)]">
                              No links found under “{SHORT_THEME_LABEL[activeSliceTheme]}”.
                            </p>
                          ) : (
                            <div className="space-y-1.5">
                              {matchedEdges.map((edge) => {
                                const isLead = edge.status === 'suggested';
                                const srcNames = formatSourceNames(edge.sourceIds);
                                return (
                                  <div
                                    key={edge.id}
                                    className={`rounded-lg border px-3 py-2 flex flex-wrap items-center justify-between gap-2 ${
                                      isLead
                                        ? 'border-dashed border-[#B45309]/45 bg-[#B45309]/5'
                                        : 'border-[var(--border)] bg-[var(--surface)]'
                                    }`}
                                  >
                                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                                      {isLead ? (
                                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#B45309]/12 text-[#B45309] dark:text-[#FBBF24] text-[11px] font-semibold">
                                          <HelpCircle className="w-3 h-3" aria-hidden="true" />
                                          Check
                                        </span>
                                      ) : (
                                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#34C759]/12 text-[#248A3D] dark:text-[#30D158] text-[11px] font-semibold">
                                          <CheckCircle2 className="w-3 h-3" aria-hidden="true" />
                                          Found
                                        </span>
                                      )}
                                      <span className="text-[13px] font-medium text-[var(--ink)]">
                                        {edge.fromName} → {edge.toName}
                                      </span>
                                      <span className="text-[12px] text-[var(--ink-muted)]">
                                        {edge.judgmentReason ?? srcNames}
                                      </span>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => onInspectInStudio(edge.id)}
                                      className={`min-h-[26px] px-2.5 rounded-full border text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                                        isLead
                                          ? 'border-[#B45309]/45 text-[#B45309] dark:text-[#FBBF24] hover:bg-[#B45309]/10'
                                          : 'border-[var(--border)] text-[var(--ink-muted)] hover:text-[var(--accent)] hover:border-[var(--accent)]/40'
                                      }`}
                                    >
                                      <span>{isLead ? 'Investigate' : 'Graph'}</span>
                                      <ArrowUpRight className="w-3 h-3" aria-hidden="true" />
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

