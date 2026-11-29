import React, { useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCheck,
  Image as ImageIcon,
  Link2,
  Plus,
  Sparkles,
  X,
} from 'lucide-react';
import {
  ENTITY_COLOR_STYLES,
  type EntityMention,
  type OntologyEntityType,
  type OntologyRelationType,
  type ProjectSource,
  type RelationTriple,
  type VerificationStatus,
} from '../domain/data';
import type { CanonicalGraphNode } from '../domain/workspace';
import { MODALITY_SHORT } from './EvidenceLocker';

interface LabelingStageProps {
  sources: ProjectSource[];
  selectedSource: ProjectSource;
  entityTypes: OntologyEntityType[];
  relationTypes: OntologyRelationType[];
  mentions: EntityMention[];
  relations: RelationTriple[];
  canonicalNodes: CanonicalGraphNode[];
  onSelectSource: (sourceId: string) => void;
  onReviewMention: (id: string, status: VerificationStatus, overrideTypeId?: string) => void;
  onReviewRelation: (id: string, status: VerificationStatus) => void;
  onApproveHighConfidence: () => void;
  onAddManualMention: (params: {
    canonicalName: string;
    entityTypeId: string;
    sourceId: string;
    locator: string;
    excerpt: string;
    segmentId?: string;
    regionId?: string;
  }) => string | null;
  onAddManualRelation: (params: {
    fromNodeId: string;
    relationTypeId: string;
    toNodeId: string;
    sourceId: string;
    evidenceNote: string;
  }) => string | null;
  onProceedToStudio: () => void;
}

export function LabelingStage({
  sources,
  selectedSource,
  entityTypes,
  relationTypes,
  mentions,
  relations,
  canonicalNodes,
  onSelectSource,
  onReviewMention,
  onReviewRelation,
  onApproveHighConfidence,
  onAddManualMention,
  onAddManualRelation,
  onProceedToStudio,
}: LabelingStageProps) {
  const [queueFilter, setQueueFilter] = useState<'all' | 'suggested' | 'verified'>('all');
  const [showManualTag, setShowManualTag] = useState(false);
  const [manualName, setManualName] = useState('');
  const [manualTypeId, setManualTypeId] = useState('');
  const [manualLocator, setManualLocator] = useState('');
  const [manualExcerpt, setManualExcerpt] = useState('');
  const [manualError, setManualError] = useState<string | null>(null);

  const [showThreadBuilder, setShowThreadBuilder] = useState(false);
  const [relFromNode, setRelFromNode] = useState('');
  const [relTypeId, setRelTypeId] = useState('');
  const [relToNode, setRelToNode] = useState('');
  const [relNote, setRelNote] = useState('');
  const [relError, setRelError] = useState<string | null>(null);
  const [imageFailed, setImageFailed] = useState(false);

  const entityTypeMap = new Map(entityTypes.map((e) => [e.id, e]));
  const relationTypeMap = new Map(relationTypes.map((r) => [r.id, r]));
  const sourceMap = new Map(sources.map((s) => [s.id, s]));

  // Pre-fill manual entity tagger from clicked segment or image region
  const prefillFromAnchor = (locator: string, excerpt: string) => {
    setManualLocator(locator);
    setManualExcerpt(excerpt);
    setShowManualTag(true);
  };

  const handleManualMentionSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const typeId = manualTypeId || entityTypes[0]?.id || '';
    const err = onAddManualMention({
      canonicalName: manualName,
      entityTypeId: typeId,
      sourceId: selectedSource.id,
      locator: manualLocator || 'Manual Selection',
      excerpt: manualExcerpt,
    });
    if (err) {
      setManualError(err);
      return;
    }
    setManualName('');
    setManualExcerpt('');
    setManualError(null);
    setShowManualTag(false);
  };

  const handleManualRelSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const fromId = relFromNode || canonicalNodes[0]?.id || '';
    const rType = relTypeId || relationTypes[0]?.id || '';
    const toId = relToNode || canonicalNodes[1]?.id || '';
    const err = onAddManualRelation({
      fromNodeId: fromId,
      relationTypeId: rType,
      toNodeId: toId,
      sourceId: selectedSource.id,
      evidenceNote: relNote,
    });
    if (err) {
      setRelError(err);
      return;
    }
    setRelNote('');
    setRelError(null);
    setShowThreadBuilder(false);
  };

  const activeMentions = mentions.filter((m) => {
    if (m.status === 'rejected') return false;
    if (queueFilter === 'suggested') return m.status === 'suggested';
    if (queueFilter === 'verified') return m.status === 'verified';
    return true;
  });

  const activeRelations = relations.filter((r) => {
    if (r.status === 'rejected') return false;
    if (queueFilter === 'suggested') return r.status === 'suggested';
    if (queueFilter === 'verified') return r.status === 'verified';
    return true;
  });

  const pendingTotal =
    mentions.filter((m) => m.status === 'suggested').length +
    relations.filter((r) => r.status === 'suggested').length;

  const findNodeName = (nodeId: string) =>
    canonicalNodes.find((n) => n.id === nodeId)?.name ??
    mentions.find((m) => m.canonicalNodeId === nodeId)?.canonicalName ??
    nodeId;

  return (
    <div className="space-y-5 pb-4">
      {/* Top Operational Toolbar */}
      <section className="rounded-2xl bg-[var(--surface)] border border-[var(--border)] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--ink-muted)]">
            <span>Stage 03 · Human-in-the-Loop NER & REL</span>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums text-[var(--ink)]">
              {pendingTotal} pending review
            </span>
          </div>
          <h2 className="text-[24px] md:text-[30px] font-semibold tracking-[-0.035em] text-[var(--ink)]">
            Detective Evidence Labeling Board
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {pendingTotal > 0 && (
            <button
              type="button"
              onClick={onApproveHighConfidence}
              className="min-h-[40px] px-4 rounded-full border border-[var(--accent)]/35 bg-[var(--accent)]/10 text-[var(--accent)] text-[12.5px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <CheckCheck className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Verify ≥90% Clues</span>
            </button>
          )}
          <button
            type="button"
            onClick={onProceedToStudio}
            className="min-h-[40px] px-5 rounded-full bg-[var(--accent)] hover:opacity-90 text-white text-[13px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap transition-opacity cursor-pointer"
          >
            <span>Open Studio</span>
            <ArrowRight className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          </button>
        </div>
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left Column: Multimodal Source Annotator */}
        <section className="lg:col-span-6 rounded-2xl bg-[var(--surface)] border border-[var(--border)] p-5 space-y-4">
          <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--border)]">
            <div className="min-w-0">
              <p className="font-mono text-[11px] text-[var(--ink-muted)]">
                {MODALITY_SHORT[selectedSource.modality]} · {selectedSource.id}
              </p>
              <h3 className="text-[15.5px] font-semibold text-[var(--ink)] truncate">
                {selectedSource.title}
              </h3>
            </div>
            <button
              type="button"
              onClick={() => {
                const firstSeg = selectedSource.segments?.[0];
                const firstReg = selectedSource.regions?.[0];
                prefillFromAnchor(
                  firstSeg?.locator ?? firstReg?.label ?? 'Selection',
                  firstSeg?.text ?? firstReg?.caption ?? '',
                );
              }}
              className="min-h-[36px] px-3.5 rounded-full border border-[var(--border)] text-[12px] font-medium text-[var(--ink)] hover:bg-[var(--subtle)] inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Tag Entity</span>
            </button>
          </div>

          {/* Quick source switcher pills */}
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            {sources.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => {
                  setImageFailed(false);
                  onSelectSource(s.id);
                }}
                className={`min-h-[32px] px-3 rounded-full font-mono text-[11.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  s.id === selectedSource.id
                    ? 'bg-[var(--ink)] text-[var(--bg)] font-semibold'
                    : 'bg-[var(--subtle)] text-[var(--ink-muted)] hover:text-[var(--ink)]'
                }`}
              >
                {s.id} · {MODALITY_SHORT[s.modality]}
              </button>
            ))}
          </div>

          {/* Manual NER Tagger Drawer */}
          {showManualTag && (
            <form
              onSubmit={handleManualMentionSubmit}
              className="rounded-xl bg-[var(--subtle)] border border-[var(--border)] p-4 space-y-3"
            >
              <p className="text-[12px] font-semibold text-[var(--ink)]">
                Manual Entity Tag on {selectedSource.id}
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label htmlFor="manual-ner-name" className="block text-[11px] text-[var(--ink-muted)] mb-1">
                    Canonical Entity Name
                  </label>
                  <input
                    id="manual-ner-name"
                    type="text"
                    placeholder="e.g. Cafe Storefronts"
                    value={manualName}
                    onChange={(e) => {
                      setManualName(e.target.value);
                      if (manualError) setManualError(null);
                    }}
                    className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-3 text-[13px] text-[var(--ink)]"
                  />
                </div>
                <div>
                  <label htmlFor="manual-ner-type" className="block text-[11px] text-[var(--ink-muted)] mb-1">
                    Ontology Type
                  </label>
                  <select
                    id="manual-ner-type"
                    value={manualTypeId || entityTypes[0]?.id || ''}
                    onChange={(e) => setManualTypeId(e.target.value)}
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
                <label htmlFor="manual-ner-excerpt" className="block text-[11px] text-[var(--ink-muted)] mb-1">
                  Evidence Span / Region Note ({manualLocator || 'Custom'})
                </label>
                <input
                  id="manual-ner-excerpt"
                  type="text"
                  value={manualExcerpt}
                  onChange={(e) => setManualExcerpt(e.target.value)}
                  className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-3 text-[13px] text-[var(--ink)]"
                />
              </div>
              {manualError && (
                <p role="alert" className="text-[12px] text-[#FF3B30] dark:text-[#FF453A]">
                  {manualError}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowManualTag(false)}
                  className="min-h-[34px] px-3 text-[12px] text-[var(--ink-muted)] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="min-h-[34px] px-4 rounded-full bg-[var(--accent)] text-white text-[12.5px] font-medium cursor-pointer"
                >
                  Save Verified Entity
                </button>
              </div>
            </form>
          )}

          {/* Source Content Surface with Click-to-Tag Affordance */}
          {selectedSource.modality === 'image' ? (
            <div className="space-y-3">
              <div className="relative rounded-xl overflow-hidden bg-[#1D1D1F] border border-[var(--border)]">
                {!imageFailed && selectedSource.imageUrl ? (
                  <img
                    src={selectedSource.imageUrl}
                    alt={selectedSource.title}
                    referrerPolicy="no-referrer"
                    onError={() => setImageFailed(true)}
                    className="w-full h-auto block"
                  />
                ) : (
                  <div className="aspect-video flex items-center justify-center text-white/70">
                    <ImageIcon className="w-7 h-7" aria-hidden="true" />
                  </div>
                )}
                {(selectedSource.regions ?? []).map((reg, idx) => (
                  <button
                    key={reg.id}
                    type="button"
                    onClick={() => prefillFromAnchor(reg.label, reg.caption)}
                    aria-label={`Tag visual region ${reg.label}`}
                    style={{
                      left: `${reg.x}%`,
                      top: `${reg.y}%`,
                      width: `${reg.w}%`,
                      height: `${reg.h}%`,
                    }}
                    className="absolute rounded-md border-2 border-[#0A84FF] bg-[#0A84FF]/15 hover:bg-[#0A84FF]/30 transition-colors cursor-pointer flex items-start p-1"
                  >
                    <span className="font-mono text-[10px] font-semibold px-1 py-0.5 rounded bg-black/85 text-white">
                      #{idx + 1}
                    </span>
                  </button>
                ))}
              </div>
              <p className="text-[12px] text-[var(--ink-muted)]">
                Tip: Click any bounding box on the photo to tag a visual entity and link it into the KG.
              </p>
            </div>
          ) : (
            <div className="space-y-2.5">
              {(selectedSource.segments ?? []).map((seg) => {
                const segMentions = mentions.filter(
                  (m) => m.sourceId === selectedSource.id && m.segmentId === seg.id && m.status !== 'rejected',
                );
                return (
                  <div
                    key={seg.id}
                    className="rounded-xl border border-[var(--border)] p-3.5 space-y-2 bg-[var(--bg)]"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11.5px] text-[var(--ink-muted)]">
                      <span className="font-mono tabular-nums">
                        {seg.locator}
                        {seg.speaker ? ` · ${seg.speaker}` : ''}
                      </span>
                      <button
                        type="button"
                        onClick={() => prefillFromAnchor(seg.locator, seg.text)}
                        className="text-[var(--accent)] font-medium hover:underline cursor-pointer"
                      >
                        + Tag span
                      </button>
                    </div>
                    <p className="text-[14px] leading-relaxed text-[var(--ink)]">
                      {seg.text}
                    </p>
                    {segMentions.length > 0 && (
                      <div className="flex flex-wrap gap-2 pt-1">
                        {segMentions.map((m) => {
                          const et = entityTypeMap.get(m.entityTypeId);
                          const style = et ? ENTITY_COLOR_STYLES[et.color] : ENTITY_COLOR_STYLES.lapis;
                          return (
                            <span
                              key={m.id}
                              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11.5px] ${style.subtleBg} ${style.border}`}
                            >
                              <span className={`w-1.5 h-1.5 rounded-full ${style.dot}`} aria-hidden="true" />
                              <span className="font-medium text-[var(--ink)]">
                                {m.canonicalName}
                              </span>
                              <span className="font-mono text-[10.5px] opacity-75">
                                {m.status === 'suggested' ? '?' : '✓'}
                              </span>
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Right Column: NER & REL Detective Verification Queue + Cross-Source Thread Linker */}
        <section className="lg:col-span-6 rounded-2xl bg-[var(--surface)] border border-[var(--border)] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[var(--border)]">
            <div
              role="group"
              aria-label="Filter extraction queue"
              className="inline-flex p-1 rounded-full bg-[var(--subtle)] border border-[var(--border)]"
            >
              {(
                [
                  ['all', 'All Clues'],
                  ['suggested', 'Suggested'],
                  ['verified', 'Verified'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={queueFilter === key}
                  onClick={() => setQueueFilter(key)}
                  className={`min-h-[30px] px-3 rounded-full text-[12px] font-medium cursor-pointer ${
                    queueFilter === key
                      ? 'bg-[var(--surface-solid)] text-[var(--ink)] shadow-xs font-semibold'
                      : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setShowThreadBuilder((v) => !v)}
              className="min-h-[36px] px-4 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
            >
              <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Connect Thread (REL)</span>
            </button>
          </div>

          {/* Cross-Source Relation Thread Builder */}
          {showThreadBuilder && (
            <form
              onSubmit={handleManualRelSubmit}
              className="rounded-xl bg-[var(--subtle)] border border-[var(--border)] p-4 space-y-3"
            >
              <p className="text-[12px] font-semibold text-[var(--ink)]">
                Link Two Entities Across Sources (REL Triple)
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div>
                  <label htmlFor="thread-from" className="block text-[11px] text-[var(--ink-muted)] mb-1">
                    Source Entity
                  </label>
                  <select
                    id="thread-from"
                    value={relFromNode || canonicalNodes[0]?.id || ''}
                    onChange={(e) => setRelFromNode(e.target.value)}
                    className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2 text-[12.5px] text-[var(--ink)]"
                  >
                    {canonicalNodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="thread-rel" className="block text-[11px] text-[var(--ink-muted)] mb-1">
                    Relation
                  </label>
                  <select
                    id="thread-rel"
                    value={relTypeId || relationTypes[0]?.id || ''}
                    onChange={(e) => setRelTypeId(e.target.value)}
                    className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2 font-mono text-[12px] text-[var(--ink)]"
                  >
                    {relationTypes.map((rt) => (
                      <option key={rt.id} value={rt.id}>
                        {rt.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="thread-to" className="block text-[11px] text-[var(--ink-muted)] mb-1">
                    Target Entity
                  </label>
                  <select
                    id="thread-to"
                    value={relToNode || canonicalNodes[1]?.id || ''}
                    onChange={(e) => setRelToNode(e.target.value)}
                    className="w-full h-9 rounded-lg border border-[var(--border)] bg-[var(--surface-solid)] px-2 text-[12.5px] text-[var(--ink)]"
                  >
                    {canonicalNodes.map((n) => (
                      <option key={n.id} value={n.id}>
                        {n.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div>
                <label htmlFor="thread-note" className="block text-[11px] text-[var(--ink-muted)] mb-1">
                  Detective Evidence Rationale
                </label>
                <input
                  id="thread-note"
                  type="text"
                  placeholder="Why does this link hold across your sources?"
                  value={relNote}
                  onChange={(e) => setRelNote(e.target.value)}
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
                  onClick={() => setShowThreadBuilder(false)}
                  className="min-h-[34px] px-3 text-[12px] text-[var(--ink-muted)] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="min-h-[34px] px-4 rounded-full bg-[var(--accent)] text-white text-[12.5px] font-medium cursor-pointer"
                >
                  Add Verified Triple
                </button>
              </div>
            </form>
          )}

          {/* Relation Triples Review Section */}
          <div className="space-y-2.5">
            <h4 className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[var(--ink-muted)]">
              Relational Triples (REL · {activeRelations.length})
            </h4>
            <div className="space-y-2">
              {activeRelations.map((rel) => {
                const rt = relationTypeMap.get(rel.relationTypeId);
                const isSuggested = rel.status === 'suggested';
                return (
                  <div
                    key={rel.id}
                    className={`rounded-xl border p-3.5 space-y-2 transition-colors ${
                      isSuggested
                        ? 'bg-[#FF9500]/[0.06] border-[#FF9500]/35'
                        : 'bg-[var(--bg)] border-[var(--border)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11.5px]">
                      <span className="font-mono text-[var(--ink-muted)] tabular-nums">
                        {rel.id} · {rel.sourceIds.join(' + ')} · {Math.round(rel.confidence * 100)}%
                      </span>
                      <span
                        className={`font-medium ${
                          isSuggested
                            ? 'text-[#D97706] dark:text-[#FF9F0A]'
                            : 'text-[var(--accent)]'
                        }`}
                      >
                        {isSuggested ? 'Suggested Clue' : 'Verified in KG'}
                      </span>
                    </div>

                    <p className="text-[13.5px] font-semibold text-[var(--ink)]">
                      {findNodeName(rel.fromNodeId)}{' '}
                      <span className="font-mono text-[12px] px-1.5 py-0.5 rounded bg-[var(--subtle)] text-[var(--accent)]">
                        {rt?.name ?? 'LINKED_TO'}
                      </span>{' '}
                      → {findNodeName(rel.toNodeId)}
                    </p>

                    <p className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
                      {rel.evidenceNote}
                    </p>

                    <div className="flex items-center gap-2 pt-1">
                      {isSuggested ? (
                        <button
                          type="button"
                          onClick={() => onReviewRelation(rel.id, 'verified')}
                          aria-label={`Verify relation ${rel.id}`}
                          className="min-h-[34px] px-3.5 rounded-full bg-[var(--accent)] hover:opacity-90 text-white text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>Verify Triple</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => onReviewRelation(rel.id, 'suggested')}
                          className="min-h-[34px] px-3 rounded-full border border-[var(--border)] text-[12px] text-[var(--ink-muted)] cursor-pointer"
                        >
                          Unverify
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onReviewRelation(rel.id, 'rejected')}
                        aria-label={`Reject relation ${rel.id}`}
                        className="min-h-[34px] px-2.5 rounded-full text-[12px] text-[var(--ink-muted)] hover:text-[#FF3B30] inline-flex items-center gap-1 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Dismiss</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Entity Mentions Review Section */}
          <div className="space-y-2.5 pt-2 border-t border-[var(--border)]">
            <h4 className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[var(--ink-muted)]">
              Entity Mentions (NER · {activeMentions.length})
            </h4>
            <div className="space-y-2 max-h-[360px] overflow-y-auto pr-1">
              {activeMentions.map((m) => {
                const et = entityTypeMap.get(m.entityTypeId);
                const src = sourceMap.get(m.sourceId);
                const isSuggested = m.status === 'suggested';
                const color = et ? ENTITY_COLOR_STYLES[et.color] : ENTITY_COLOR_STYLES.lapis;

                return (
                  <div
                    key={m.id}
                    className={`rounded-xl border p-3 space-y-1.5 ${
                      isSuggested
                        ? 'bg-[#FF9500]/[0.05] border-[#FF9500]/30'
                        : 'bg-[var(--bg)] border-[var(--border)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11.5px]">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--ink)]">
                        <span className={`w-2 h-2 rounded-full ${color.dot}`} aria-hidden="true" />
                        <span>{m.canonicalName}</span>
                        <span className="font-mono text-[11px] font-normal text-[var(--ink-muted)]">
                          ({et?.name ?? 'Unmapped'})
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => onSelectSource(m.sourceId)}
                        className="font-mono text-[11px] text-[var(--accent)] hover:underline cursor-pointer"
                      >
                        {src ? MODALITY_SHORT[src.modality] : ''} {m.sourceId} · {m.locator}
                      </button>
                    </div>
                    <p className="text-[12.5px] text-[var(--ink-muted)] line-clamp-2">
                      “{m.excerpt}”
                    </p>
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <span className="inline-flex items-center gap-1 text-[11px] text-[var(--ink-muted)]">
                        <Sparkles className="w-3 h-3" aria-hidden="true" />
                        <span>{m.rationale}</span>
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {isSuggested && (
                          <button
                            type="button"
                            onClick={() => onReviewMention(m.id, 'verified')}
                            aria-label={`Verify mention ${m.canonicalName}`}
                            className="min-h-[30px] px-3 rounded-full bg-[var(--accent)] text-white text-[11.5px] font-medium cursor-pointer"
                          >
                            Verify
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onReviewMention(m.id, 'rejected')}
                          aria-label={`Reject mention ${m.canonicalName}`}
                          className="min-h-[30px] px-2 rounded-full text-[11.5px] text-[var(--ink-muted)] hover:text-[#FF3B30] cursor-pointer"
                        >
                          Dismiss
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
