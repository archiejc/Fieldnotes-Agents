import React, { useState } from 'react';
import { ArrowRight, MessageSquare, Plus, RotateCcw, Trash2 } from 'lucide-react';
import {
  ENTITY_COLOR_STYLES,
  ONTOLOGY_LENSES,
  type EntityColorKey,
  type OntologyEntityType,
  type OntologyLensId,
  type OntologyRelationType,
} from '../domain/data';

interface OntologyStageProps {
  coldStart: boolean;
  activeLens: OntologyLensId | 'custom';
  schemaVersion: number;
  entityTypes: OntologyEntityType[];
  relationTypes: OntologyRelationType[];
  onResetColdStart: () => void;
  onApplyLens: (lensId: OntologyLensId) => void;
  onAddEntityType: (name: string, color: EntityColorKey, desc: string) => string | null;
  onRemoveEntityType: (id: string) => void;
  onAddRelationType: (name: string, fromId: string, toId: string, desc: string) => string | null;
  onAskAgentAboutOntology: (prompt: string) => void;
  onProceedToLabeling: () => void;
}

const COLOR_OPTIONS: ReadonlyArray<{ key: EntityColorKey; label: string }> = [
  { key: 'teal', label: 'Teal' },
  { key: 'lapis', label: 'Lapis' },
  { key: 'amber', label: 'Amber' },
  { key: 'crimson', label: 'Crimson' },
  { key: 'plum', label: 'Plum' },
  { key: 'forest', label: 'Forest' },
];

export function OntologyStage({
  coldStart,
  activeLens,
  schemaVersion,
  entityTypes,
  relationTypes,
  onResetColdStart,
  onApplyLens,
  onAddEntityType,
  onRemoveEntityType,
  onAddRelationType,
  onAskAgentAboutOntology,
  onProceedToLabeling,
}: OntologyStageProps) {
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
    <div className="space-y-6 pb-4">
      {/* Header & Discovery Lens Switcher */}
      <section className="rounded-2xl bg-[var(--surface)] border border-[var(--border)] p-5 md:p-7 space-y-5">
        <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
          <div className="space-y-1.5 max-w-2xl">
            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--ink-muted)]">
              <span>Stage 02 · Ontology Co-Discovery</span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums text-[var(--ink)]">
                Schema v{schemaVersion}
              </span>
            </div>
            <h2 className="text-[26px] md:text-[34px] font-semibold tracking-[-0.035em] leading-tight text-[var(--ink)]">
              {coldStart
                ? 'Start from Zero — Discover an Ontology with Agents'
                : 'Investigative Ontology Blueprint'}
            </h2>
            <p className="text-[14px] leading-relaxed text-[var(--ink-muted)]">
              Don’t know the right schema upfront? Ask the Co-Investigator to scan your PDF, interview, MP3, and photos to propose candidate NER classes and REL rules—or test a lens below.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            {!coldStart && (
              <button
                type="button"
                onClick={onResetColdStart}
                className="min-h-[38px] px-4 rounded-full border border-[var(--border)] text-[12.5px] font-medium text-[var(--ink-muted)] hover:text-[var(--ink)] inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Test Blank Start</span>
              </button>
            )}
            <button
              type="button"
              onClick={onProceedToLabeling}
              disabled={entityTypes.length === 0}
              className="min-h-[40px] px-5 rounded-full bg-[var(--accent)] hover:opacity-90 disabled:opacity-40 text-white text-[13px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap transition-opacity cursor-pointer"
            >
              <span>Lock & Label Sources</span>
              <ArrowRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Agent-Discovered Candidate Lenses */}
        <div className="pt-4 border-t border-[var(--border)] space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[var(--ink-muted)]">
              Agent-Proposed Investigation Lenses
            </span>
            <button
              type="button"
              onClick={() =>
                onAskAgentAboutOntology('I have no idea about the ontology—help me figure out a schema from my 4 sources.')
              }
              className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--accent)] hover:underline underline-offset-4 cursor-pointer"
            >
              <MessageSquare className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Discuss Ontology with Co-Investigator</span>
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {(Object.keys(ONTOLOGY_LENSES) as OntologyLensId[]).map((lensKey) => {
              const lens = ONTOLOGY_LENSES[lensKey];
              const isSelected = !coldStart && activeLens === lensKey;
              return (
                <button
                  key={lensKey}
                  type="button"
                  onClick={() => onApplyLens(lensKey)}
                  className={`text-left rounded-xl border p-4 space-y-1.5 transition-all cursor-pointer ${
                    isSelected
                      ? 'bg-[var(--surface-solid)] border-[var(--accent)] shadow-xs'
                      : 'bg-transparent border-[var(--border)] hover:border-[var(--ink-muted)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13.5px] font-semibold text-[var(--ink)]">
                      {lens.name}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--ink-muted)] tabular-nums whitespace-nowrap">
                      {lens.entityTypes.length}E · {lens.relationTypes.length}R
                    </span>
                  </div>
                  <p className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
                    {lens.tagline}
                  </p>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* Cold-Start Empty Prompt */}
      {coldStart || entityTypes.length === 0 ? (
        <article className="rounded-2xl bg-[var(--surface)] border border-dashed border-[var(--border)] p-8 text-center max-w-xl mx-auto space-y-4">
          <h3 className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
            No Ontology Defined Yet
          </h3>
          <p className="text-[14px] leading-relaxed text-[var(--ink-muted)]">
            Select one of the Agent-Proposed Lenses above, ask the Co-Investigator Agent to scan your multimodal sources, or define your first Entity Type manually below.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <button
              type="button"
              onClick={() => onApplyLens('balanced')}
              className="min-h-[42px] px-5 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[13px] font-medium cursor-pointer"
            >
              Auto-Discover Socio-Technical Schema
            </button>
            <button
              type="button"
              onClick={() => setShowEntityForm(true)}
              className="min-h-[42px] px-5 rounded-full border border-[var(--border)] text-[13px] font-medium text-[var(--ink)] cursor-pointer"
            >
              + Create Custom Entity Type
            </button>
          </div>
        </article>
      ) : null}

      {/* Two-Column Schema Editor: Entity Types (NER) + Relation Rules (REL) */}
      {(entityTypes.length > 0 || showEntityForm) && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left: NER Entity Classes */}
          <section className="lg:col-span-5 rounded-2xl bg-[var(--surface)] border border-[var(--border)] p-5 space-y-4">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--border)]">
              <div>
                <h3 className="text-[15px] font-semibold text-[var(--ink)]">
                  Entity Types (NER)
                </h3>
                <p className="text-[12px] text-[var(--ink-muted)]">
                  Node classes extracted across text, audio & image regions
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowEntityForm((v) => !v)}
                className="min-h-[36px] px-3.5 rounded-full border border-[var(--border)] text-[12.5px] font-medium text-[var(--ink)] hover:bg-[var(--subtle)] inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Add Type</span>
              </button>
            </div>

            {showEntityForm && (
              <form
                onSubmit={handleEntitySubmit}
                className="rounded-xl bg-[var(--subtle)] p-4 space-y-3 border border-[var(--border)]"
              >
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div className="sm:col-span-2">
                    <label htmlFor="new-entity-name" className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1">
                      Class Name
                    </label>
                    <input
                      id="new-entity-name"
                      type="text"
                      placeholder="e.g. TimeWindow or SensorMetric"
                      value={newEntityName}
                      onChange={(e) => {
                        setNewEntityName(e.target.value);
                        if (entityError) setEntityError(null);
                      }}
                      className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-3 text-[13px] text-[var(--ink)]"
                    />
                  </div>
                  <div>
                    <label htmlFor="new-entity-color" className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1">
                      Color Key
                    </label>
                    <select
                      id="new-entity-color"
                      value={newEntityColor}
                      onChange={(e) => setNewEntityColor(e.target.value as EntityColorKey)}
                      className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[13px] text-[var(--ink)]"
                    >
                      {COLOR_OPTIONS.map((c) => (
                        <option key={c.key} value={c.key}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div>
                  <label htmlFor="new-entity-desc" className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1">
                    Operational Definition
                  </label>
                  <input
                    id="new-entity-desc"
                    type="text"
                    placeholder="What counts as an instance of this entity?"
                    value={newEntityDesc}
                    onChange={(e) => setNewEntityDesc(e.target.value)}
                    className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-3 text-[13px] text-[var(--ink)]"
                  />
                </div>
                {entityError && (
                  <p role="alert" className="text-[12px] text-[#FF3B30] dark:text-[#FF453A]">
                    {entityError}
                  </p>
                )}
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowEntityForm(false)}
                    className="min-h-[34px] px-3 rounded-full text-[12.5px] text-[var(--ink-muted)] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="min-h-[34px] px-4 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12.5px] font-medium cursor-pointer"
                  >
                    Save Entity Type
                  </button>
                </div>
              </form>
            )}

            <div className="divide-y divide-[var(--border)]">
              {entityTypes.map((et) => {
                const style = ENTITY_COLOR_STYLES[et.color];
                return (
                  <div key={et.id} className="py-3.5 first:pt-1 last:pb-1 flex items-start justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${style.dot}`} aria-hidden="true" />
                        <span className="font-mono text-[13.5px] font-semibold text-[var(--ink)]">
                          {et.name}
                        </span>
                        <span className="text-[11.5px] text-[var(--ink-muted)]">
                          · {et.origin === 'user' ? 'custom' : 'agent'}
                        </span>
                      </div>
                      <p className="text-[13px] leading-relaxed text-[var(--ink-muted)]">
                        {et.description}
                      </p>
                      <p className="text-[11.5px] text-[var(--ink-muted)] opacity-80">
                        Examples: {et.examples}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => onRemoveEntityType(et.id)}
                      aria-label={`Remove entity type ${et.name}`}
                      className="p-1.5 rounded-lg text-[var(--ink-muted)] hover:text-[#FF3B30] hover:bg-[var(--subtle)] shrink-0 cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Right: REL Directed Relation Rules */}
          <section className="lg:col-span-7 rounded-2xl bg-[var(--surface)] border border-[var(--border)] p-5 space-y-4">
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--border)]">
              <div>
                <h3 className="text-[15px] font-semibold text-[var(--ink)]">
                  Relation Rules (REL)
                </h3>
                <p className="text-[12px] text-[var(--ink-muted)]">
                  Typed semantic threads connecting entities across sources
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowRelForm((v) => !v)}
                disabled={entityTypes.length === 0}
                className="min-h-[36px] px-3.5 rounded-full border border-[var(--border)] text-[12.5px] font-medium text-[var(--ink)] hover:bg-[var(--subtle)] inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Add Relation</span>
              </button>
            </div>

            {showRelForm && entityTypes.length > 0 && (
              <form
                onSubmit={handleRelSubmit}
                className="rounded-xl bg-[var(--subtle)] p-4 space-y-3 border border-[var(--border)]"
              >
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div>
                    <label htmlFor="rel-from-select" className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1">
                      Domain (From)
                    </label>
                    <select
                      id="rel-from-select"
                      value={newRelFrom || entityTypes[0]?.id}
                      onChange={(e) => setNewRelFrom(e.target.value)}
                      className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[13px] text-[var(--ink)]"
                    >
                      {entityTypes.map((et) => (
                        <option key={et.id} value={et.id}>
                          {et.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label htmlFor="rel-name-input" className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1">
                      Predicate Label
                    </label>
                    <input
                      id="rel-name-input"
                      type="text"
                      placeholder="e.g. CORROBORATES"
                      value={newRelName}
                      onChange={(e) => {
                        setNewRelName(e.target.value);
                        if (relError) setRelError(null);
                      }}
                      className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-3 font-mono text-[12.5px] text-[var(--ink)]"
                    />
                  </div>
                  <div>
                    <label htmlFor="rel-to-select" className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1">
                      Range (To)
                    </label>
                    <select
                      id="rel-to-select"
                      value={newRelTo || entityTypes[1]?.id || entityTypes[0]?.id}
                      onChange={(e) => setNewRelTo(e.target.value)}
                      className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2.5 text-[13px] text-[var(--ink)]"
                    >
                      {entityTypes.map((et) => (
                        <option key={et.id} value={et.id}>
                          {et.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                <div>
                  <label htmlFor="rel-desc-input" className="block text-[11.5px] font-medium text-[var(--ink-muted)] mb-1">
                    When should investigators link two entities with this predicate?
                  </label>
                  <input
                    id="rel-desc-input"
                    type="text"
                    placeholder="Evidence rule for this relation..."
                    value={newRelDesc}
                    onChange={(e) => setNewRelDesc(e.target.value)}
                    className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-3 text-[13px] text-[var(--ink)]"
                  />
                </div>
                {relError && (
                  <p role="alert" className="text-[12px] text-[#FF3B30] dark:text-[#FF453A]">
                    {relError}
                  </p>
                )}
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowRelForm(false)}
                    className="min-h-[34px] px-3 rounded-full text-[12.5px] text-[var(--ink-muted)] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="min-h-[34px] px-4 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12.5px] font-medium cursor-pointer"
                  >
                    Save Relation Rule
                  </button>
                </div>
              </form>
            )}

            <div className="divide-y divide-[var(--border)]">
              {relationTypes.map((rt) => {
                const fromEt = entityMap.get(rt.fromTypeId);
                const toEt = entityMap.get(rt.toTypeId);
                const fromColor = fromEt ? ENTITY_COLOR_STYLES[fromEt.color] : ENTITY_COLOR_STYLES.teal;
                const toColor = toEt ? ENTITY_COLOR_STYLES[toEt.color] : ENTITY_COLOR_STYLES.lapis;

                return (
                  <div key={rt.id} className="py-3.5 first:pt-1 last:pb-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2 text-[13px]">
                      <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink)]">
                        <span className={`w-2 h-2 rounded-full ${fromColor.dot}`} aria-hidden="true" />
                        <span>{fromEt?.name ?? 'Entity'}</span>
                      </span>
                      <span aria-hidden="true" className="text-[var(--ink-muted)]">──</span>
                      <span className="font-mono text-[12px] font-semibold px-2 py-0.5 rounded bg-[var(--subtle)] text-[var(--accent)]">
                        {rt.name}
                      </span>
                      <span aria-hidden="true" className="text-[var(--ink-muted)]">──▶</span>
                      <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink)]">
                        <span className={`w-2 h-2 rounded-full ${toColor.dot}`} aria-hidden="true" />
                        <span>{toEt?.name ?? 'Entity'}</span>
                      </span>
                    </div>
                    <p className="text-[13px] leading-relaxed text-[var(--ink-muted)]">
                      {rt.description}
                    </p>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
