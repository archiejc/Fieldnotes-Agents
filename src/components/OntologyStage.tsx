import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Sparkles,
  X,
} from 'lucide-react';
import {
  ENTITY_COLOR_STYLES,
  formatShortSourceName,
  MODALITY_READABLE,
  ONTOLOGY_LENSES,
  SLICE_FOCUS_THEMES,
  type DataSlice,
  type OntologyEntityType,
  type OntologyLensId,
  type OntologyRelationType,
  type ProjectSource,
  type SliceFocusThemeId,
  type SourceModality,
} from '../domain/data';
import type {
  CanonicalGraphNode,
  DerivedGraphEdge,
  DerivedKnowledgeGraph,
} from '../domain/workspace';

interface OntologyStageProps {
  coldStart: boolean;
  activeLens: OntologyLensId | 'custom';
  activeSliceTheme: SliceFocusThemeId;
  focusedSliceCount: number;
  totalSliceCount: number;
  sources: ProjectSource[];
  slices: DataSlice[];
  entityTypes: OntologyEntityType[];
  relationTypes: OntologyRelationType[];
  previewGraph: DerivedKnowledgeGraph;
  onApplyLens: (lensId: OntologyLensId) => void;
  onAskNewLens: (contextSummary: string, starterPrompt: string) => void;
  onProceedToStudio: () => void;
}

const SHORT_LENS_LABEL: Record<OntologyLensId, string> = {
  balanced: 'Socio-Technical',
  safety: 'Safety & Perception',
  audit: 'Maintenance Chain',
};

const MODALITY_DOT_COLOR: Record<SourceModality, string> = {
  document: '#3B82F6',
  audio: '#10B981',
  image: '#F59E0B',
  video: '#8B5CF6',
};

function SourceProvenanceInline({
  sliceIds,
  sourceIds,
  evidenceNote,
  sliceMap,
  sourceMap,
}: {
  sliceIds: ReadonlyArray<string>;
  sourceIds: ReadonlyArray<string>;
  evidenceNote?: string;
  sliceMap: Map<string, DataSlice>;
  sourceMap: Map<string, ProjectSource>;
}) {
  const supportingSlices = sliceIds
    .map((id) => sliceMap.get(id))
    .filter((sl): sl is DataSlice => Boolean(sl));

  const fallbackSources =
    supportingSlices.length === 0
      ? sourceIds
          .map((id) => sourceMap.get(id))
          .filter((src): src is ProjectSource => Boolean(src))
      : [];

  return (
    <div className="mt-2.5 pt-2.5 border-t border-[var(--border)] space-y-2">
      {evidenceNote && (
        <p className="text-[12.5px] leading-relaxed text-[var(--ink)]">
          {evidenceNote}
        </p>
      )}

      {supportingSlices.length > 0 ? (
        <div className="space-y-1.5">
          {supportingSlices.map((sl) => {
            const src = sourceMap.get(sl.sourceId);
            const modality: SourceModality = src?.modality ?? 'document';
            const sourceName = src ? formatShortSourceName(src.title) : sl.sourceId;
            return (
              <div
                key={sl.id}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-3 py-2 space-y-1"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink)]">
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ backgroundColor: MODALITY_DOT_COLOR[modality] }}
                      aria-hidden="true"
                    />
                    <span>{sourceName}</span>
                    <span className="text-[11px] font-normal px-1.5 py-0.5 rounded bg-[var(--subtle)] text-[var(--ink-muted)]">
                      {MODALITY_READABLE[modality]}
                    </span>
                  </span>
                  <span className="font-mono text-[11px] text-[var(--ink-muted)]">
                    {sl.locator}
                  </span>
                </div>
                <p className="text-[12.5px] font-medium text-[var(--ink)] leading-snug">
                  {sl.headline}
                </p>
                {sl.rawQuote && (
                  <p className="text-[12px] text-[var(--ink-muted)] leading-relaxed">
                    “{sl.rawQuote}”
                  </p>
                )}
              </div>
            );
          })}
        </div>
      ) : fallbackSources.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {fallbackSources.map((src) => (
            <span
              key={src.id}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] text-[12px] text-[var(--ink)]"
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: MODALITY_DOT_COLOR[src.modality] }}
                aria-hidden="true"
              />
              <span>{formatShortSourceName(src.title)}</span>
              <span className="text-[11px] text-[var(--ink-muted)]">
                · {MODALITY_READABLE[src.modality]}
              </span>
            </span>
          ))}
        </div>
      ) : (
        <p className="text-[12px] text-[var(--ink-muted)]">
          No backing sources in the current Curate selection.
        </p>
      )}
    </div>
  );
}

export function OntologyStage({
  coldStart,
  activeLens,
  activeSliceTheme,
  focusedSliceCount,
  totalSliceCount,
  sources,
  slices,
  entityTypes,
  relationTypes,
  previewGraph,
  onApplyLens,
  onAskNewLens,
  onProceedToStudio,
}: OntologyStageProps) {
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [expandedRelId, setExpandedRelId] = useState<string | null>(null);
  const [expandedNodeId, setExpandedNodeId] = useState<string | null>(null);
  const [expandedEdgeId, setExpandedEdgeId] = useState<string | null>(null);

  const entityMap = useMemo(
    () => new Map(entityTypes.map((e) => [e.id, e])),
    [entityTypes],
  );
  const sourceMap = useMemo(
    () => new Map(sources.map((s) => [s.id, s])),
    [sources],
  );
  const sliceMap = useMemo(
    () => new Map(slices.map((sl) => [sl.id, sl])),
    [slices],
  );

  const selectedEntity = selectedEntityId ? entityMap.get(selectedEntityId) ?? null : null;
  const expandedRel = expandedRelId
    ? relationTypes.find((rt) => rt.id === expandedRelId) ?? null
    : null;

  const activeLensMeta =
    activeLens !== 'custom' ? ONTOLOGY_LENSES[activeLens] : null;
  const activeLensShort =
    activeLens !== 'custom' ? SHORT_LENS_LABEL[activeLens] : 'Custom';

  const activeThemeLabel =
    activeSliceTheme !== 'all'
      ? SLICE_FOCUS_THEMES.find((t) => t.id === activeSliceTheme)?.label ?? null
      : null;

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

  const selectedEntityNodes = selectedEntity ? nodesByType.get(selectedEntity.id) ?? [] : [];

  const linkedRelationsCount = selectedEntity
    ? relationTypes.filter(
        (rt) => rt.fromTypeId === selectedEntity.id || rt.toTypeId === selectedEntity.id,
      ).length
    : 0;

  const getModalitiesForSources = (sourceIds: ReadonlyArray<string>): SourceModality[] => {
    const set = new Set<SourceModality>();
    for (const id of sourceIds) {
      const mod = sourceMap.get(id)?.modality;
      if (mod) set.add(mod);
    }
    return Array.from(set);
  };

  const formatSourceSummary = (sourceIds: ReadonlyArray<string>) => {
    const names = sourceIds
      .map((id) => sourceMap.get(id))
      .filter((s): s is ProjectSource => Boolean(s))
      .map((s) => formatShortSourceName(s.title));
    if (names.length === 0) return '';
    if (names.length <= 2) return names.join(', ');
    return `${names.slice(0, 2).join(', ')} +${names.length - 2}`;
  };

  const handleExploreAnotherAngle = () => {
    const scopeText =
      focusedSliceCount === totalSliceCount
        ? `${totalSliceCount} Curate slices`
        : `${focusedSliceCount} of ${totalSliceCount} Curate slices${activeThemeLabel ? ` (${activeThemeLabel})` : ''}`;
    const contextSummary = `02. Ontology · ${activeLensShort} lens · ${scopeText}`;
    const starterPrompt = `Looking at my ${scopeText} (currently exploring the ${activeLensShort} lens), propose another ontology lens focusing on `;
    onAskNewLens(contextSummary, starterPrompt);
  };

  const scopeBadgeText =
    focusedSliceCount === totalSliceCount
      ? `Based on ${totalSliceCount} Curate slices`
      : `Based on ${focusedSliceCount} of ${totalSliceCount} Curate slices${activeThemeLabel ? ` · ${activeThemeLabel}` : ''}`;

  return (
    <div className="space-y-5 pb-4">
      {/* Calm Header: Title + Read-Only Curate Scope + Primary Next Step */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-3">
          <h1 className="text-[28px] md:text-[34px] font-semibold tracking-[-0.035em] leading-none text-[var(--ink)]">
            Ontology
          </h1>
          <span className="text-[12.5px] text-[var(--ink-muted)] tabular-nums">
            {scopeBadgeText}
          </span>
        </div>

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

      {/* Single Unified Control Bar: AI-Proposed Lenses + Explore Another Angle */}
      <div className="rounded-2xl bg-[var(--subtle)] border border-[var(--border)] overflow-hidden divide-y divide-[var(--border)]">
        <div className="px-4 py-3 flex flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center justify-center min-w-[76px] px-2.5 py-1 rounded-lg bg-[var(--ink)] text-[var(--bg)] font-mono text-[11px] font-bold uppercase tracking-[0.08em] shrink-0">
            Lenses
          </span>

          <div
            className="flex flex-wrap items-center gap-1.5"
            role="group"
            aria-label="AI-proposed ontology lenses"
          >
            {(Object.keys(ONTOLOGY_LENSES) as OntologyLensId[]).map((lensKey) => {
              const lens = ONTOLOGY_LENSES[lensKey];
              const isSelected = !coldStart && activeLens === lensKey;
              return (
                <button
                  key={lensKey}
                  type="button"
                  aria-pressed={isSelected}
                  title={lens.tagline}
                  onClick={() => {
                    setSelectedEntityId(null);
                    setExpandedRelId(null);
                    setExpandedNodeId(null);
                    setExpandedEdgeId(null);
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

            <button
              type="button"
              onClick={handleExploreAnotherAngle}
              className="min-h-[34px] px-3.5 rounded-full border border-dashed border-[var(--accent)]/55 bg-[var(--accent)]/6 hover:bg-[var(--accent)]/12 text-[var(--accent)] text-[12.5px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>Explore another angle</span>
            </button>
          </div>
        </div>

        {/* Active Lens Overview & Structural Summary */}
        <div className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-[12.5px] bg-[var(--surface)]/65">
          <p className="text-[var(--ink-muted)] leading-snug">
            {activeLensMeta
              ? activeLensMeta.tagline
              : 'Custom ontology lens shaped with your Co-Investigator.'}
          </p>
          <span className="text-[12px] text-[var(--ink-muted)] tabular-nums shrink-0">
            {entityTypes.length} types · {previewGraph.nodes.length} entities · {previewGraph.edges.length} links
          </span>
        </div>
      </div>

      {/* Empty Fallback (only if programmatically cleared) */}
      {(coldStart || entityTypes.length === 0) && (
        <div className="rounded-2xl bg-[var(--surface)] border border-dashed border-[var(--border)] p-8 text-center max-w-md mx-auto space-y-3">
          <p className="text-[15px] font-semibold text-[var(--ink)]">
            No lens active yet
          </p>
          <p className="text-[12.5px] text-[var(--ink-muted)]">
            Pick an AI-proposed lens above or describe a new analytical angle.
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <button
              type="button"
              onClick={() => onApplyLens('balanced')}
              className="min-h-[36px] px-4 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12.5px] font-medium cursor-pointer"
            >
              Load Socio-Technical
            </button>
            <button
              type="button"
              onClick={handleExploreAnotherAngle}
              className="min-h-[36px] px-4 rounded-full border border-[var(--accent)]/50 text-[var(--accent)] text-[12.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Explore another angle</span>
            </button>
          </div>
        </div>
      )}

      {/* Structural Explorer: Entities + Relations (Zero CRUD / Zero Audit / Inline Provenance) */}
      {entityTypes.length > 0 && (
        <div className="space-y-5">
          {/* 1. Entities Card */}
          <section className="rounded-2xl bg-[var(--surface)] border border-[var(--border)] overflow-hidden">
            <div className="px-4 sm:px-5 py-3 bg-[var(--subtle)]/75 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--ink)] text-[var(--bg)] font-mono text-[10.5px] font-bold uppercase tracking-[0.08em]">
                  Entities
                </h2>
                <span className="text-[12px] text-[var(--ink-muted)]">
                  Click a type to view discovered entities &amp; highlight linked relations
                </span>
              </div>
            </div>

            <div className="p-4 sm:p-5 space-y-3.5">
              <div className="flex flex-wrap items-center gap-2.5">
                {entityTypes.map((et) => {
                  const style = ENTITY_COLOR_STYLES[et.color];
                  const active = selectedEntityId === et.id;
                  const usedByExpandedRel =
                    expandedRel !== null &&
                    (expandedRel.fromTypeId === et.id || expandedRel.toTypeId === et.id);
                  const matched = nodesByType.get(et.id) ?? [];
                  const empty = matched.length === 0;

                  return (
                    <button
                      key={et.id}
                      type="button"
                      aria-expanded={active}
                      onClick={() => {
                        setSelectedEntityId(active ? null : et.id);
                        setExpandedNodeId(null);
                      }}
                      className={`min-h-[38px] px-3.5 rounded-xl border inline-flex items-center gap-2 text-[13px] font-medium transition-all cursor-pointer ${
                        active
                          ? `${style.subtleBg} ${style.border} text-[var(--ink)] font-semibold ring-2 ring-[var(--accent)]/35`
                          : usedByExpandedRel
                            ? `${style.subtleBg} ${style.border} text-[var(--ink)] font-semibold`
                            : empty
                              ? 'bg-[var(--bg)] border-dashed border-[var(--border)] text-[var(--ink-muted)] opacity-50 hover:opacity-85'
                              : 'bg-[var(--bg)] border-[var(--border)] text-[var(--ink)] hover:border-[var(--ink-muted)]'
                      }`}
                    >
                      <span
                        className={`w-2.5 h-2.5 rounded-full ${style.dot}`}
                        aria-hidden="true"
                      />
                      <span>{et.name}</span>
                      <span className="text-[11.5px] text-[var(--ink-muted)] tabular-nums">
                        {matched.length}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Expanded Entity Type -> Clickable Instances -> Inline Sources */}
              {selectedEntity && (
                <div className="rounded-xl bg-[var(--bg)] border border-[var(--border)] px-4 py-3 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                    <p className="text-[var(--ink-muted)]">{selectedEntity.description}</p>
                    <span className="text-[12px] text-[var(--ink-muted)] tabular-nums shrink-0">
                      {selectedEntityNodes.length}{' '}
                      {selectedEntityNodes.length === 1 ? 'entity' : 'entities'} · click one to inspect sources
                    </span>
                  </div>

                  {selectedEntityNodes.length === 0 ? (
                    <p className="text-[12px] text-[var(--ink-muted)]">
                      No entities of this type appear in the current Curate selection.
                    </p>
                  ) : (
                    <div className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)] bg-[var(--surface)] overflow-hidden">
                      {selectedEntityNodes.map((node) => {
                        const isNodeOpen = expandedNodeId === node.id;
                        const sourceSummary = formatSourceSummary(node.sourceIds);
                        const mods = getModalitiesForSources(node.sourceIds);
                        return (
                          <div key={node.id} className="px-3.5 py-2.5">
                            <button
                              type="button"
                              aria-expanded={isNodeOpen}
                              onClick={() =>
                                setExpandedNodeId(isNodeOpen ? null : node.id)
                              }
                              className="w-full flex flex-wrap items-center justify-between gap-2 text-left cursor-pointer"
                            >
                              <div className="flex flex-wrap items-center gap-2 min-w-0">
                                <span className="text-[13px] font-medium text-[var(--ink)]">
                                  {node.name}
                                </span>
                                {sourceSummary && (
                                  <span className="text-[12px] text-[var(--ink-muted)]">
                                    {sourceSummary}
                                  </span>
                                )}
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                {mods.length > 0 && (
                                  <span
                                    className="inline-flex items-center gap-1"
                                    aria-label={`Modalities: ${mods.map((m) => MODALITY_READABLE[m]).join(', ')}`}
                                  >
                                    {mods.map((m) => (
                                      <span
                                        key={m}
                                        className="w-2 h-2 rounded-full"
                                        style={{ backgroundColor: MODALITY_DOT_COLOR[m] }}
                                        title={MODALITY_READABLE[m]}
                                      />
                                    ))}
                                  </span>
                                )}
                                <span className="text-[11.5px] text-[var(--ink-muted)] tabular-nums">
                                  {node.sourceIds.length}{' '}
                                  {node.sourceIds.length === 1 ? 'source' : 'sources'}
                                </span>
                                {isNodeOpen ? (
                                  <ChevronUp
                                    className="w-3.5 h-3.5 text-[var(--ink-muted)]"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <ChevronDown
                                    className="w-3.5 h-3.5 text-[var(--ink-muted)]"
                                    aria-hidden="true"
                                  />
                                )}
                              </div>
                            </button>

                            {isNodeOpen && (
                              <SourceProvenanceInline
                                sliceIds={node.sliceIds}
                                sourceIds={node.sourceIds}
                                sliceMap={sliceMap}
                                sourceMap={sourceMap}
                              />
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </section>

          {/* 2. Relations Card */}
          <section className="rounded-2xl bg-[var(--surface)] border border-[var(--border)] overflow-hidden">
            <div className="px-4 sm:px-5 py-3 bg-[var(--subtle)]/75 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="inline-flex items-center px-2 py-0.5 rounded-md bg-[var(--ink)] text-[var(--bg)] font-mono text-[10.5px] font-bold uppercase tracking-[0.08em]">
                  Relations
                </h2>
                {selectedEntity ? (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedEntityId(null);
                      setExpandedNodeId(null);
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-[var(--accent)]/12 text-[var(--accent)] text-[11.5px] font-semibold hover:bg-[var(--accent)]/20 cursor-pointer"
                  >
                    <span>
                      Linked to {selectedEntity.name} ({linkedRelationsCount})
                    </span>
                    <X className="w-3 h-3" aria-hidden="true" />
                  </button>
                ) : (
                  <span className="text-[12px] text-[var(--ink-muted)]">
                    Click a pattern to inspect discovered links &amp; backing sources
                  </span>
                )}
              </div>
            </div>

            <div className="p-4 sm:p-5">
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
                  const empty = matchedEdges.length === 0;

                  const linkedToSelectedEntity =
                    selectedEntityId !== null &&
                    (rt.fromTypeId === selectedEntityId || rt.toTypeId === selectedEntityId);
                  const dimmedByEntity =
                    selectedEntityId !== null && !linkedToSelectedEntity && !isExp;

                  return (
                    <div
                      key={rt.id}
                      className={`px-4 py-3 transition-all ${
                        linkedToSelectedEntity
                          ? 'bg-[var(--accent)]/6 border-l-[3px] border-l-[var(--accent)]'
                          : dimmedByEntity
                            ? 'opacity-35 hover:opacity-100'
                            : empty && !isExp
                              ? 'opacity-50 hover:opacity-85'
                              : ''
                      }`}
                    >
                      <button
                        type="button"
                        aria-expanded={isExp}
                        onClick={() => {
                          setExpandedRelId(isExp ? null : rt.id);
                          setExpandedEdgeId(null);
                        }}
                        className="w-full flex items-center justify-between gap-3 text-left cursor-pointer"
                      >
                        <div className="flex flex-wrap items-center gap-2 text-[13px] min-w-0">
                          <span
                            className={`inline-flex items-center gap-1.5 ${
                              selectedEntityId === rt.fromTypeId
                                ? 'font-semibold text-[var(--accent)]'
                                : 'font-medium text-[var(--ink)]'
                            }`}
                          >
                            <span
                              className={`w-2 h-2 rounded-full ${fromColor.dot}`}
                              aria-hidden="true"
                            />
                            <span>{fromEt?.name ?? 'Entity'}</span>
                          </span>
                          <span aria-hidden="true" className="text-[var(--ink-muted)]">
                            ──
                          </span>
                          <span className="text-[12.5px] font-medium px-2.5 py-0.5 rounded-full bg-[var(--subtle)] text-[var(--accent)]">
                            {rt.label}
                          </span>
                          <span aria-hidden="true" className="text-[var(--ink-muted)]">
                            ─▶
                          </span>
                          <span
                            className={`inline-flex items-center gap-1.5 ${
                              selectedEntityId === rt.toTypeId
                                ? 'font-semibold text-[var(--accent)]'
                                : 'font-medium text-[var(--ink)]'
                            }`}
                          >
                            <span
                              className={`w-2 h-2 rounded-full ${toColor.dot}`}
                              aria-hidden="true"
                            />
                            <span>{toEt?.name ?? 'Entity'}</span>
                          </span>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <span className="text-[12px] text-[var(--ink-muted)] tabular-nums">
                            {matchedEdges.length}{' '}
                            {matchedEdges.length === 1 ? 'link' : 'links'}
                          </span>
                          {isExp ? (
                            <ChevronUp
                              className="w-4 h-4 text-[var(--ink-muted)] shrink-0"
                              aria-hidden="true"
                            />
                          ) : (
                            <ChevronDown
                              className="w-4 h-4 text-[var(--ink-muted)] shrink-0"
                              aria-hidden="true"
                            />
                          )}
                        </div>
                      </button>

                      {isExp && (
                        <div className="mt-3 pt-2.5 border-t border-[var(--border)] space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
                            <p className="text-[var(--ink-muted)]">{rt.description}</p>
                            {matchedEdges.length > 0 && (
                              <span className="text-[12px] text-[var(--ink-muted)] shrink-0">
                                Click a link to see its sources
                              </span>
                            )}
                          </div>

                          {matchedEdges.length === 0 ? (
                            <p className="text-[12px] text-[var(--ink-muted)]">
                              No links of this pattern appear in the current Curate selection.
                            </p>
                          ) : (
                            <div className="space-y-1.5">
                              {matchedEdges.map((edge) => {
                                const isEdgeOpen = expandedEdgeId === edge.id;
                                const srcNames = formatSourceSummary(edge.sourceIds);
                                const mods = getModalitiesForSources(edge.sourceIds);
                                return (
                                  <div
                                    key={edge.id}
                                    className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5"
                                  >
                                    <button
                                      type="button"
                                      aria-expanded={isEdgeOpen}
                                      onClick={() =>
                                        setExpandedEdgeId(isEdgeOpen ? null : edge.id)
                                      }
                                      className="w-full flex flex-wrap items-center justify-between gap-2 text-left cursor-pointer"
                                    >
                                      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                                        <span className="text-[13px] font-medium text-[var(--ink)]">
                                          {edge.fromName}
                                        </span>
                                        <span className="text-[12px] text-[var(--accent)] font-medium">
                                          {edge.relationLabel}
                                        </span>
                                        <span className="text-[13px] font-medium text-[var(--ink)]">
                                          {edge.toName}
                                        </span>
                                        {srcNames && (
                                          <span className="text-[12px] text-[var(--ink-muted)] ml-1">
                                            · {srcNames}
                                          </span>
                                        )}
                                      </div>

                                      <div className="flex items-center gap-2 shrink-0">
                                        {mods.length > 0 && (
                                          <span
                                            className="inline-flex items-center gap-1"
                                            aria-label={`Modalities: ${mods.map((m) => MODALITY_READABLE[m]).join(', ')}`}
                                          >
                                            {mods.map((m) => (
                                              <span
                                                key={m}
                                                className="w-2 h-2 rounded-full"
                                                style={{ backgroundColor: MODALITY_DOT_COLOR[m] }}
                                                title={MODALITY_READABLE[m]}
                                              />
                                            ))}
                                          </span>
                                        )}
                                        <span className="text-[11.5px] text-[var(--ink-muted)] tabular-nums">
                                          {edge.sourceIds.length}{' '}
                                          {edge.sourceIds.length === 1 ? 'source' : 'sources'}
                                        </span>
                                        {isEdgeOpen ? (
                                          <ChevronUp
                                            className="w-3.5 h-3.5 text-[var(--ink-muted)]"
                                            aria-hidden="true"
                                          />
                                        ) : (
                                          <ChevronDown
                                            className="w-3.5 h-3.5 text-[var(--ink-muted)]"
                                            aria-hidden="true"
                                          />
                                        )}
                                      </div>
                                    </button>

                                    {isEdgeOpen && (
                                      <SourceProvenanceInline
                                        sliceIds={edge.sliceIds}
                                        sourceIds={edge.sourceIds}
                                        evidenceNote={edge.evidenceNote}
                                        sliceMap={sliceMap}
                                        sourceMap={sourceMap}
                                      />
                                    )}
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
