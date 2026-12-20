import type {
  CanonicalNodeMeta,
  DataSlice,
  EntityMention,
  ProjectSource,
  RelationTriple,
} from './data';
import type { CanonicalGraphNode, DerivedGraphEdge } from './workspace';

export interface EntityGovernanceRow {
  node: CanonicalGraphNode;
  crossSourceCount: number;
  sourceIds: string[];
  mentionCount: number;
  relationCount: number;
  aliases: string[];
  description: string;
}

export interface OntologyEntityFilterOptions {
  entityTypeId?: string | null;
  searchQuery?: string;
  hideSingleSourceEdge?: boolean;
}

export interface RelationTypeTripleInstance {
  edge: DerivedGraphEdge;
  supportingSlices: DataSlice[];
  supportingSources: ProjectSource[];
}

export function computeCrossSourceRankedEntities(
  nodes: ReadonlyArray<CanonicalGraphNode>,
  mentions: ReadonlyArray<EntityMention> = [],
  relations: ReadonlyArray<Pick<RelationTriple, 'fromNodeId' | 'toNodeId' | 'sourceIds'>> = [],
  canonicalNodes: ReadonlyArray<CanonicalNodeMeta> = [],
): EntityGovernanceRow[] {
  const metaById = new Map(canonicalNodes.map((m) => [m.id, m]));

  const rows: EntityGovernanceRow[] = nodes.map((node) => {
    const sourceSet = new Set<string>((node.sourceIds ?? []).filter(Boolean));
    let activeMentions = 0;
    for (const m of mentions) {
      if (m.canonicalNodeId === node.id && m.status !== 'rejected') {
        activeMentions += 1;
        if (m.sourceId) sourceSet.add(m.sourceId);
      }
    }
    const mentionCount = Math.max(node.mentions?.length ?? 0, activeMentions);

    let relationCount = 0;
    for (const rel of relations) {
      if (rel.fromNodeId === node.id || rel.toNodeId === node.id) {
        relationCount += 1;
        for (const sid of rel.sourceIds ?? []) {
          if (sid) sourceSet.add(sid);
        }
      }
    }

    const meta = metaById.get(node.id);
    const aliases = Array.from(new Set([...(node.aliases ?? []), ...(meta?.aliases ?? [])].filter(Boolean)));
    return {
      node,
      crossSourceCount: sourceSet.size,
      sourceIds: Array.from(sourceSet),
      mentionCount,
      relationCount,
      aliases,
      description: (meta?.description ?? '').trim(),
    };
  });

  return rows.sort((a, b) =>
    b.crossSourceCount - a.crossSourceCount ||
    b.relationCount - a.relationCount ||
    b.mentionCount - a.mentionCount ||
    a.node.name.localeCompare(b.node.name),
  );
}

export function filterGovernanceEntities(
  rows: ReadonlyArray<EntityGovernanceRow>,
  opts: OntologyEntityFilterOptions,
): { visible: EntityGovernanceRow[]; hiddenSingleSourceCount: number } {
  const query = (opts.searchQuery ?? '').trim().toLowerCase();
  let hiddenSingleSourceCount = 0;
  const visible: EntityGovernanceRow[] = [];

  for (const row of rows) {
    if (opts.entityTypeId && row.node.entityTypeId !== opts.entityTypeId) continue;
    if (query) {
      const hay = [row.node.name, row.node.entityTypeName, ...row.aliases, row.description]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(query)) continue;
    }
    if (opts.hideSingleSourceEdge && row.crossSourceCount <= 1) {
      hiddenSingleSourceCount += 1;
      continue;
    }
    visible.push(row);
  }
  return { visible, hiddenSingleSourceCount };
}

export function getTriplesForRelationType(
  relationTypeId: string | null,
  edges: ReadonlyArray<DerivedGraphEdge>,
  slices: ReadonlyArray<DataSlice>,
  sources: ReadonlyArray<ProjectSource>,
): RelationTypeTripleInstance[] {
  if (!relationTypeId) return [];
  const sliceById = new Map(slices.map((s) => [s.id, s]));
  const sourceById = new Map(sources.map((s) => [s.id, s]));

  return edges
    .filter((edge) => edge.relationTypeId === relationTypeId)
    .sort((a, b) => b.sourceIds.length - a.sourceIds.length || b.confidence - a.confidence)
    .map((edge) => ({
      edge,
      supportingSlices: edge.sliceIds.map((id) => sliceById.get(id)).filter((s): s is DataSlice => Boolean(s)),
      supportingSources: edge.sourceIds.map((id) => sourceById.get(id)).filter((s): s is ProjectSource => Boolean(s)),
    }));
}
