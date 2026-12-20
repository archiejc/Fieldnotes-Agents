import type { ArtifactSection, DataSlice, GeneratedArtifact, ProjectSource } from '../../../src/domain/data';
import type { DerivedKnowledgeGraph } from '../../../src/domain/workspace';

export interface ActiveSubgraphContext {
  graph: DerivedKnowledgeGraph;
  slices: ReadonlyArray<DataSlice>;
  sources?: ReadonlyArray<ProjectSource>;
}
export interface CitationValidationOptions {
  extraExcludedNodeIds?: ReadonlySet<string>;
  extraExcludedEdgeIds?: ReadonlySet<string>;
}
export interface CitationValidationResult {
  sections: ArtifactSection[];
  groundedNodeCount: number;
  groundedEdgeCount: number;
  strippedNodeIds: string[];
  strippedEdgeIds: string[];
}

function filterValidCitations(
  rawIds: ReadonlyArray<string> | undefined,
  validIds: ReadonlySet<string>,
  stripped: Set<string>,
  globalGrounded: Set<string>,
): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const rawId of rawIds ?? []) {
    const id = (rawId || '').trim();
    if (!id) continue;
    if (!validIds.has(id)) {
      stripped.add(id);
    } else if (!seen.has(id)) {
      seen.add(id);
      kept.push(id);
      globalGrounded.add(id);
    }
  }
  return kept;
}

/** Validates and deduplicates section citations against `subgraph`, stripping invalid IDs. */
export function validateAndStripCitations(
  sections: ReadonlyArray<ArtifactSection>,
  subgraph: DerivedKnowledgeGraph,
  opts?: CitationValidationOptions,
): CitationValidationResult {
  const validNodeIds = new Set(subgraph.nodes.filter((n) => !opts?.extraExcludedNodeIds?.has(n.id)).map((n) => n.id));
  const validEdgeIds = new Set(
    subgraph.edges
      .filter((e) => !opts?.extraExcludedEdgeIds?.has(e.id) && validNodeIds.has(e.fromNodeId) && validNodeIds.has(e.toNodeId))
      .map((e) => e.id),
  );
  const strippedNodes = new Set<string>();
  const strippedEdges = new Set<string>();
  const groundedNodes = new Set<string>();
  const groundedEdges = new Set<string>();
  const seenHeadings = new Set<string>();

  const cleanedSections = sections.map((sec, idx): ArtifactSection => {
    const citedNodeIds = filterValidCitations(sec.citedNodeIds, validNodeIds, strippedNodes, groundedNodes);
    const citedEdgeIds = filterValidCitations(sec.citedEdgeIds, validEdgeIds, strippedEdges, groundedEdges);
    const base = (sec.heading ?? '').trim() || `Section ${idx + 1}`;
    let heading = base;
    if (seenHeadings.has(heading)) {
      heading = `${idx + 1}. ${base}`;
      for (let s = 2; seenHeadings.has(heading); s++) heading = `${idx + 1}.${s} ${base}`;
    }
    seenHeadings.add(heading);
    return { heading, takeaway: sec.takeaway, body: sec.body, citedEdgeIds, citedNodeIds };
  });

  return {
    sections: cleanedSections,
    groundedNodeCount: groundedNodes.size,
    groundedEdgeCount: groundedEdges.size,
    strippedNodeIds: Array.from(strippedNodes),
    strippedEdgeIds: Array.from(strippedEdges),
  };
}

/** Renders a validated `GeneratedArtifact` into portable, traceable Markdown. */
export function renderArtifactMarkdown(artifact: GeneratedArtifact, ctx: ActiveSubgraphContext): string {
  const nodeMap = new Map(ctx.graph.nodes.map((n) => [n.id, n]));
  const edgeMap = new Map(ctx.graph.edges.map((e) => [e.id, e]));
  const sliceMap = new Map(ctx.slices.map((sl) => [sl.id, sl]));
  const lines: string[] = [`# ${artifact.title}`, '', `> ${artifact.subtitle}`, ''];

  for (const sec of artifact.sections) {
    lines.push(`## ${sec.heading}`, '');
    if (sec.takeaway?.trim()) lines.push(`*Takeaway:* ${sec.takeaway.trim()}`, '');
    lines.push(sec.body, '');

    const traceLines: string[] = [];
    for (const eid of sec.citedEdgeIds) {
      const edge = edgeMap.get(eid);
      if (!edge) continue;
      const refs = edge.sliceIds
        .map((sid) => {
          const sl = sliceMap.get(sid);
          return sl ? `${sl.id} (${sl.locator})` : sid;
        })
        .join(', ');
      traceLines.push(`- **${edge.id}** [${edge.edgeNature ?? 'observed'}]: ${edge.fromName} \`${edge.relationName}\` ${edge.toName}${refs ? ` — *${refs}*` : ''}`);
    }
    const nodeNames = sec.citedNodeIds.filter((nid) => nodeMap.has(nid)).map((nid) => nodeMap.get(nid)!.name);
    if (nodeNames.length > 0) traceLines.push(`- **Cited entities**: ${nodeNames.join(', ')}`);
    if (traceLines.length > 0) lines.push('**Verified KG Trace:**', ...traceLines, '');
  }

  if (artifact.evidenceGaps?.length) {
    lines.push('## Field Evidence Gaps', '');
    for (const gap of artifact.evidenceGaps) lines.push(`- **${gap.label}** (${gap.actionType}): ${gap.detail}`);
    lines.push('');
  }
  return `${lines.join('\n').trim()}\n`;
}
