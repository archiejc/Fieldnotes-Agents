import type {
  ArtifactSection,
  DataSlice,
  GeneratedArtifact,
  ProjectSource,
} from '../../../src/domain/data';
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

/**
 * Deterministically validates every `citedNodeIds` and `citedEdgeIds` entry across `sections`
 * against the active projected subgraph (`deriveKnowledgeGraph`), stripping 100% of:
 * - hallucinated / non-existent IDs
 * - merged-away (`merged_into_id != null` / `merge_node`) node IDs
 * - deleted (`delete_node` / `delete_edge` / `active = false`) node & edge IDs
 * - out-of-lens entity/relation type IDs
 * - unfocused-slice / excluded-source node & edge IDs
 *
 * Also deduplicates valid citations within each section and recomputes exact distinct
 * `groundedNodeCount` and `groundedEdgeCount` across the entire deliverable.
 */
export function validateAndStripCitations(
  sections: ReadonlyArray<ArtifactSection>,
  subgraph: DerivedKnowledgeGraph,
  opts?: CitationValidationOptions,
): CitationValidationResult {
  const excludedNodes = opts?.extraExcludedNodeIds;
  const excludedEdges = opts?.extraExcludedEdgeIds;

  const validNodeIds = new Set<string>();
  for (const n of subgraph.nodes) {
    if (!excludedNodes?.has(n.id)) {
      validNodeIds.add(n.id);
    }
  }

  const validEdgeIds = new Set<string>();
  for (const e of subgraph.edges) {
    if (
      !excludedEdges?.has(e.id) &&
      validNodeIds.has(e.fromNodeId) &&
      validNodeIds.has(e.toNodeId)
    ) {
      validEdgeIds.add(e.id);
    }
  }

  const strippedNodeSet = new Set<string>();
  const strippedEdgeSet = new Set<string>();
  const allGroundedNodes = new Set<string>();
  const allGroundedEdges = new Set<string>();

  // Normalize trimmed/fallback headings first and deterministically disambiguate any collisions
  const seenHeadings = new Set<string>();

  const cleanedSections: ArtifactSection[] = sections.map((sec, idx) => {
    const seenSecNodes = new Set<string>();
    const validSecNodes: string[] = [];
    for (const rawId of sec.citedNodeIds ?? []) {
      const id = (rawId || '').trim();
      if (!id) continue;
      if (!validNodeIds.has(id)) {
        strippedNodeSet.add(id);
        continue;
      }
      if (!seenSecNodes.has(id)) {
        seenSecNodes.add(id);
        validSecNodes.push(id);
        allGroundedNodes.add(id);
      }
    }

    const seenSecEdges = new Set<string>();
    const validSecEdges: string[] = [];
    for (const rawId of sec.citedEdgeIds ?? []) {
      const id = (rawId || '').trim();
      if (!id) continue;
      if (!validEdgeIds.has(id)) {
        strippedEdgeSet.add(id);
        continue;
      }
      if (!seenSecEdges.has(id)) {
        seenSecEdges.add(id);
        validSecEdges.push(id);
        allGroundedEdges.add(id);
      }
    }

    const base = (sec.heading ?? '').trim() || `Section ${idx + 1}`;
    let candidate = base;
    if (seenHeadings.has(candidate)) {
      candidate = `${idx + 1}. ${base}`;
      let suffix = 2;
      while (seenHeadings.has(candidate)) {
        candidate = `${idx + 1}.${suffix++} ${base}`;
      }
    }
    seenHeadings.add(candidate);

    return {
      heading: candidate,
      takeaway: sec.takeaway,
      body: sec.body,
      citedEdgeIds: validSecEdges,
      citedNodeIds: validSecNodes,
    };
  });

  return {
    sections: cleanedSections,
    groundedNodeCount: allGroundedNodes.size,
    groundedEdgeCount: allGroundedEdges.size,
    strippedNodeIds: Array.from(strippedNodeSet),
    strippedEdgeIds: Array.from(strippedEdgeSet),
  };
}

/**
 * Renders a validated `GeneratedArtifact` into portable, traceable Markdown
 * preserving the `# title`, `> subtitle`, `## heading`, `*Takeaway:*`, `**Verified KG Trace:**`,
 * `[observed | tension | hypothesis]` epistemic tags, slice locators, and `## Field Evidence Gaps`.
 */
export function renderArtifactMarkdown(
  artifact: GeneratedArtifact,
  ctx: ActiveSubgraphContext,
): string {
  const validNodeMap = new Map(ctx.graph.nodes.map((n) => [n.id, n]));
  const validEdgeMap = new Map(ctx.graph.edges.map((e) => [e.id, e]));
  const sliceMap = new Map(ctx.slices.map((sl) => [sl.id, sl]));

  const lines: string[] = [
    `# ${artifact.title}`,
    '',
    `> ${artifact.subtitle}`,
    '',
  ];

  for (const sec of artifact.sections) {
    lines.push(`## ${sec.heading}`, '');
    if (sec.takeaway && sec.takeaway.trim()) {
      lines.push(`*Takeaway:* ${sec.takeaway.trim()}`, '');
    }
    lines.push(sec.body, '');

    const traceLines: string[] = [];
    for (const eid of sec.citedEdgeIds) {
      const edge = validEdgeMap.get(eid);
      if (!edge) continue;
      const nature = edge.edgeNature ?? 'observed';
      const sliceRefs = edge.sliceIds
        .map((sid) => {
          const sl = sliceMap.get(sid);
          return sl ? `${sl.id} (${sl.locator})` : sid;
        })
        .join(', ');
      traceLines.push(
        `- **${edge.id}** [${nature}]: ${edge.fromName} \`${edge.relationName}\` ${edge.toName}${
          sliceRefs ? ` — *${sliceRefs}*` : ''
        }`,
      );
    }

    const validSecNodes = sec.citedNodeIds.filter((nid) => validNodeMap.has(nid));
    if (validSecNodes.length > 0) {
      const nodeNames = validSecNodes
        .map((nid) => validNodeMap.get(nid)!.name)
        .join(', ');
      traceLines.push(`- **Cited entities**: ${nodeNames}`);
    }

    if (traceLines.length > 0) {
      lines.push('**Verified KG Trace:**', ...traceLines, '');
    }
  }

  if (artifact.evidenceGaps && artifact.evidenceGaps.length > 0) {
    lines.push('## Field Evidence Gaps', '');
    for (const gap of artifact.evidenceGaps) {
      lines.push(`- **${gap.label}** (${gap.actionType}): ${gap.detail}`);
    }
    lines.push('');
  }

  return lines.join('\n').trim() + '\n';
}
