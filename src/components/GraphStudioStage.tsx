import { Check, Eye, FileText, Compass, AlertTriangle, RefreshCw } from 'lucide-react';
import {
  ENTITY_COLOR_STYLES,
  type ArtifactKind,
  type ProjectSource,
} from '../domain/data';
import type {
  DerivedKnowledgeGraph,
  GeneratedArtifact,
} from '../domain/workspace';
import { MODALITY_SHORT } from './EvidenceLocker';

interface GraphStudioStageProps {
  graph: DerivedKnowledgeGraph;
  sources: ProjectSource[];
  selectedItemId: string | null;
  includeSuggested: boolean;
  activeArtifactKind: ArtifactKind;
  artifact: GeneratedArtifact | null;
  onSelectGraphItem: (id: string) => void;
  onToggleIncludeSuggested: () => void;
  onVerifyRelationFromGraph: (relId: string) => void;
  onInspectSource: (sourceId: string) => void;
  onGenerateArtifact: (kind: ArtifactKind) => void;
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

export function GraphStudioStage({
  graph,
  sources,
  selectedItemId,
  includeSuggested,
  activeArtifactKind,
  artifact,
  onSelectGraphItem,
  onToggleIncludeSuggested,
  onVerifyRelationFromGraph,
  onInspectSource,
  onGenerateArtifact,
}: GraphStudioStageProps) {
  const sourceMap = new Map(sources.map((s) => [s.id, s]));

  // Compute deterministic coordinates for all nodes (including user-created entities)
  const coords = new Map<string, { x: number; y: number }>();
  let customIdx = 0;
  for (const node of graph.nodes) {
    if (FIXED_COORDS[node.id]) {
      coords.set(node.id, FIXED_COORDS[node.id]);
    } else {
      const col = customIdx % 3;
      coords.set(node.id, {
        x: 165 + col * 305,
        y: 415,
      });
      customIdx++;
    }
  }

  const effectiveSelectedId =
    selectedItemId &&
    (graph.nodes.some((n) => n.id === selectedItemId) ||
      graph.edges.some((e) => e.id === selectedItemId))
      ? selectedItemId
      : graph.edges[0]?.id ?? graph.nodes[0]?.id ?? null;

  const selectedNode = graph.nodes.find((n) => n.id === effectiveSelectedId) ?? null;
  const selectedEdge = graph.edges.find((e) => e.id === effectiveSelectedId) ?? null;

  const ARTIFACT_TABS: ReadonlyArray<{
    kind: ArtifactKind;
    label: string;
    icon: typeof Compass;
  }> = [
    { kind: 'framework', label: 'Research Framework', icon: Compass },
    { kind: 'design', label: 'Design Brief', icon: FileText },
    { kind: 'contradictions', label: 'Discrepancy Audit', icon: AlertTriangle },
  ];

  return (
    <div className="space-y-6 pb-4">
      {/* Upper Section: Interactive Detective Knowledge Graph + Evidence Dossier */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        <article className="lg:col-span-8 rounded-2xl bg-[var(--surface)] border border-[var(--border)] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[var(--border)] flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-[15.5px] font-semibold text-[var(--ink)]">
                Cross-Modal Knowledge Graph
              </h2>
              <p className="text-[12px] text-[var(--ink-muted)] tabular-nums">
                {graph.nodes.length} canonical entities · {graph.edges.length} relational threads
              </p>
            </div>

            <button
              type="button"
              aria-pressed={includeSuggested}
              onClick={onToggleIncludeSuggested}
              className={`min-h-[34px] px-3.5 rounded-full border text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                includeSuggested
                  ? 'bg-[#FF9500]/10 border-[#FF9500]/40 text-[#D97706] dark:text-[#FF9F0A]'
                  : 'bg-[var(--subtle)] border-[var(--border)] text-[var(--ink-muted)]'
              }`}
            >
              <Eye className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{includeSuggested ? 'Showing Candidate Ghosts' : 'Verified KG Only'}</span>
            </button>
          </div>

          {graph.nodes.length === 0 ? (
            <div className="p-12 text-center text-[14px] text-[var(--ink-muted)]">
              No active Knowledge Graph nodes. Define an ontology or include at least one labeled source.
            </div>
          ) : (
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

              {/* Edges */}
              {graph.edges.map((edge) => {
                const p1 = coords.get(edge.fromNodeId);
                const p2 = coords.get(edge.toNodeId);
                if (!p1 || !p2) return null;

                const dx = p2.x - p1.x;
                const dy = p2.y - p1.y;
                const hw = 93;
                const hh = 31;
                const scaleStart =
                  1 / Math.max(Math.abs(dx) / (hw + 2), Math.abs(dy) / (hh + 2), 0.001);
                const scaleEnd =
                  1 / Math.max(Math.abs(dx) / (hw + 7), Math.abs(dy) / (hh + 7), 0.001);
                const sx = p1.x + dx * scaleStart;
                const sy = p1.y + dy * scaleStart;
                const ex = p2.x - dx * scaleEnd;
                const ey = p2.y - dy * scaleEnd;
                const mx = (sx + ex) / 2;
                const my = (sy + ey) / 2;

                const labelText =
                  edge.relationName.length > 16
                    ? `${edge.relationName.slice(0, 15)}…`
                    : edge.relationName;
                const pillW = Math.max(88, Math.round(labelText.length * 6.4 + 16));

                const isSelected = effectiveSelectedId === edge.id;
                const isSuggested = edge.status === 'suggested';

                return (
                  <g
                    key={edge.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`Relation ${edge.fromName} ${edge.relationName} ${edge.toName}`}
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
                      fontSize={9.5}
                      fontWeight={600}
                      className={`font-mono pointer-events-none ${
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

              {/* Nodes */}
              {graph.nodes.map((node) => {
                const pt = coords.get(node.id);
                if (!pt) return null;
                const isSelected = effectiveSelectedId === node.id;
                const color = ENTITY_COLOR_STYLES[node.color];
                const isGhostOnly = node.verifiedCount === 0;
                const modBadges = node.modalities.map((m) => MODALITY_SHORT[m]).join('·');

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
                      y={pt.y - 31}
                      width={186}
                      height={62}
                      rx={14}
                      strokeDasharray={isGhostOnly ? '4 3' : undefined}
                      strokeWidth={isSelected ? 2.6 : 1.5}
                      stroke={isSelected ? '#007AFF' : color.strokeHex}
                      className="fill-white dark:fill-[#1C1C1E]"
                    />
                    <circle cx={pt.x - 76} cy={pt.y - 11} r={4} fill={color.strokeHex} />
                    <text
                      x={pt.x - 66}
                      y={pt.y - 7.5}
                      fontSize={9.5}
                      fontWeight={600}
                      className="font-mono fill-[#6E6E73] dark:fill-[#98989D] pointer-events-none"
                    >
                      {node.entityTypeName} · {modBadges}
                    </text>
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
          )}
        </article>

        {/* Right: Selected Node / Edge Provenance Dossier */}
        <aside
          aria-label="Graph Evidence Dossier"
          className="lg:col-span-4 rounded-2xl bg-[var(--surface)] border border-[var(--border)] p-5 space-y-4"
        >
          {selectedNode ? (
            <>
              <div className="space-y-1">
                <p className="font-mono text-[11px] uppercase tracking-[0.08em] text-[var(--ink-muted)]">
                  Entity Node · {selectedNode.entityTypeName}
                </p>
                <h3 className="text-[20px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
                  {selectedNode.name}
                </h3>
                <p className="text-[12.5px] text-[var(--ink-muted)]">
                  Corroborated across {selectedNode.sourceIds.length} source(s):{' '}
                  <span className="font-mono">
                    {selectedNode.modalities.map((m) => MODALITY_SHORT[m]).join(', ')}
                  </span>
                </p>
              </div>

              <div className="space-y-2.5 pt-3 border-t border-[var(--border)]">
                <p className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[var(--ink-muted)]">
                  Source Mentions ({selectedNode.mentions.length})
                </p>
                {selectedNode.mentions.map((m) => {
                  const src = sourceMap.get(m.sourceId);
                  return (
                    <div
                      key={m.id}
                      className="rounded-xl bg-[var(--bg)] border border-[var(--border)] p-3 space-y-1.5"
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                        <span className="text-[var(--ink)] font-semibold">
                          {src ? MODALITY_SHORT[src.modality] : ''} · {m.sourceId}
                        </span>
                        <span className="text-[var(--ink-muted)]">{m.locator}</span>
                      </div>
                      <p className="text-[12.5px] leading-relaxed text-[var(--ink-muted)]">
                        “{m.excerpt}”
                      </p>
                      <button
                        type="button"
                        onClick={() => onInspectSource(m.sourceId)}
                        className="text-[11.5px] font-medium text-[var(--accent)] hover:underline cursor-pointer"
                      >
                        Open in Curation Page →
                      </button>
                    </div>
                  );
                })}
              </div>
            </>
          ) : selectedEdge ? (
            <>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11.5px] font-mono">
                  <span className="text-[var(--ink-muted)]">{selectedEdge.id}</span>
                  <span
                    className={
                      selectedEdge.status === 'verified'
                        ? 'text-[var(--accent)] font-semibold'
                        : 'text-[#D97706] dark:text-[#FF9F0A] font-semibold'
                    }
                  >
                    {selectedEdge.status === 'verified' ? 'Verified Triple' : 'Candidate Ghost'}
                  </span>
                </div>
                <h3 className="text-[16.5px] font-semibold text-[var(--ink)] leading-snug">
                  {selectedEdge.fromName}{' '}
                  <span className="font-mono text-[13px] text-[var(--accent)]">
                    ──{selectedEdge.relationName}──▶
                  </span>{' '}
                  {selectedEdge.toName}
                </h3>
              </div>

              <p className="text-[13.5px] leading-relaxed text-[var(--ink-muted)]">
                {selectedEdge.evidenceNote}
              </p>

              <div className="pt-3 border-t border-[var(--border)] space-y-2">
                <p className="text-[12px] text-[var(--ink-muted)]">
                  Backing Sources: {selectedEdge.sourceIds.join(', ')}
                </p>
                <div className="flex flex-wrap gap-2">
                  {selectedEdge.status === 'suggested' && (
                    <button
                      type="button"
                      onClick={() => onVerifyRelationFromGraph(selectedEdge.id)}
                      className="min-h-[36px] px-4 rounded-full bg-[var(--accent)] text-white text-[12.5px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Verify into Final KG</span>
                    </button>
                  )}
                  {selectedEdge.sourceIds.map((sid) => (
                    <button
                      key={sid}
                      type="button"
                      onClick={() => onInspectSource(sid)}
                      className="min-h-[36px] px-3.5 rounded-full border border-[var(--border)] text-[12px] font-mono text-[var(--ink)] cursor-pointer"
                    >
                      Open {sid}
                    </button>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <p className="text-[13.5px] text-[var(--ink-muted)]">
              Select any entity node or relation thread on the canvas to inspect its multimodal provenance.
            </p>
          )}
        </aside>
      </div>

      {/* Lower Section: Agent Synthesis Studio Powered Strictly by Verified KG */}
      <section className="rounded-2xl bg-[var(--surface)] border border-[var(--border)] p-5 md:p-7 space-y-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-5 border-b border-[var(--border)]">
          <div className="space-y-1">
            <p className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-[var(--ink-muted)]">
              Agent Synthesis Studio · Grounded Strictly in Verified Knowledge Graph
            </p>
            <h2 className="text-[22px] md:text-[26px] font-semibold tracking-[-0.03em] text-[var(--ink)]">
              Generate Deliverables from Your Knowledge Graph
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {ARTIFACT_TABS.map((tab) => {
              const Icon = tab.icon;
              const active = activeArtifactKind === tab.kind;
              return (
                <button
                  key={tab.kind}
                  type="button"
                  onClick={() => onGenerateArtifact(tab.kind)}
                  className={`min-h-[38px] px-4 rounded-full border text-[13px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap transition-colors cursor-pointer ${
                    active
                      ? 'bg-[var(--ink)] text-[var(--bg)] border-[var(--ink)]'
                      : 'bg-transparent border-[var(--border)] text-[var(--ink-muted)] hover:text-[var(--ink)]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => onGenerateArtifact(activeArtifactKind)}
              aria-label="Regenerate from current verified KG"
              title="Regenerate from current verified KG"
              className="min-h-[38px] px-3.5 rounded-full border border-[var(--border)] text-[var(--accent)] inline-flex items-center gap-1.5 text-[12.5px] font-medium cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Sync KG</span>
            </button>
          </div>
        </div>

        {artifact && (
          <div className="space-y-5">
            <div className="space-y-1">
              <h3 className="text-[19px] md:text-[21px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
                {artifact.title}
              </h3>
              <p className="text-[13px] text-[var(--ink-muted)] tabular-nums">
                {artifact.subtitle}
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {artifact.sections.map((sec) => (
                <div
                  key={sec.heading}
                  className="rounded-2xl bg-[var(--bg)] border border-[var(--border)] p-4 flex flex-col justify-between gap-4"
                >
                  <div className="space-y-2">
                    <h4 className="text-[14px] font-semibold text-[var(--ink)]">
                      {sec.heading}
                    </h4>
                    <p className="text-[13.5px] leading-relaxed text-[var(--ink-muted)]">
                      {sec.body}
                    </p>
                  </div>

                  {(sec.citedEdgeIds.length > 0 || sec.citedNodeIds.length > 0) && (
                    <div className="pt-3 border-t border-[var(--border)] flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-[var(--ink-muted)] mr-1">KG Trace:</span>
                      {sec.citedEdgeIds.map((eid) => (
                        <button
                          key={eid}
                          type="button"
                          onClick={() => onSelectGraphItem(eid)}
                          className="font-mono text-[11px] px-2 py-0.5 rounded-md bg-[var(--surface-solid)] border border-[var(--border)] text-[var(--accent)] hover:border-[var(--accent)] cursor-pointer"
                        >
                          {eid}
                        </button>
                      ))}
                      {sec.citedNodeIds.map((nid) => {
                        const nName = graph.nodes.find((n) => n.id === nid)?.name ?? nid;
                        return (
                          <button
                            key={nid}
                            type="button"
                            onClick={() => onSelectGraphItem(nid)}
                            className="font-mono text-[11px] px-2 py-0.5 rounded-md bg-[var(--surface-solid)] border border-[var(--border)] text-[var(--ink)] hover:border-[var(--ink-muted)] cursor-pointer"
                          >
                            {nName}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
