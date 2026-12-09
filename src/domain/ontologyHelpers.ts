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

/**
 * Computes exact cross-literature coverage (`sourceIds` union across `node.sourceIds`,
 * matching `mentions`, and incident `relations[].sourceIds`) and ranks entities descending
 * by cross-source paper count so hub concepts spanning >=2 papers appear at the top.
 */
export function computeCrossSourceRankedEntities(
  nodes: ReadonlyArray<CanonicalGraphNode>,
  mentions: ReadonlyArray<EntityMention> = [],
  relations: ReadonlyArray<Pick<RelationTriple, 'fromNodeId' | 'toNodeId' | 'sourceIds'>> = [],
  canonicalNodes: ReadonlyArray<CanonicalNodeMeta> = [],
): EntityGovernanceRow[] {
  const metaById = new Map(canonicalNodes.map((m) => [m.id, m]));

  const rows: EntityGovernanceRow[] = nodes.map((node) => {
    const sourceSet = new Set<string>();
    for (const sid of node.sourceIds ?? []) {
      if (sid) sourceSet.add(sid);
    }

    let mentionCount = node.mentions?.length ?? 0;
    for (const m of mentions) {
      if (m.canonicalNodeId === node.id && m.status !== 'rejected') {
        if (m.sourceId) sourceSet.add(m.sourceId);
      }
    }
    const matchingMentions = mentions.filter(
      (m) => m.canonicalNodeId === node.id && m.status !== 'rejected',
    );
    if (matchingMentions.length > mentionCount) {
      mentionCount = matchingMentions.length;
    }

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
    const aliases = Array.from(
      new Set([...(node.aliases ?? []), ...(meta?.aliases ?? [])].filter(Boolean)),
    );
    const description = (meta?.description ?? '').trim();

    return {
      node,
      crossSourceCount: sourceSet.size,
      sourceIds: Array.from(sourceSet),
      mentionCount,
      relationCount,
      aliases,
      description,
    };
  });

  rows.sort((a, b) => {
    if (b.crossSourceCount !== a.crossSourceCount) {
      return b.crossSourceCount - a.crossSourceCount;
    }
    if (b.relationCount !== a.relationCount) {
      return b.relationCount - a.relationCount;
    }
    if (b.mentionCount !== a.mentionCount) {
      return b.mentionCount - a.mentionCount;
    }
    return a.node.name.localeCompare(b.node.name);
  });

  return rows;
}

export interface OntologyEntityFilterOptions {
  entityTypeId?: string | null;
  searchQuery?: string;
  hideSingleSourceEdge?: boolean;
}

/**
 * Filters cross-source ranked entities by entity type, keyword search (canonical name,
 * aliases, description, type name), and optional collapse/hide of single-source peripheral entities.
 */
export function filterGovernanceEntities(
  rows: ReadonlyArray<EntityGovernanceRow>,
  opts: OntologyEntityFilterOptions,
): {
  visible: EntityGovernanceRow[];
  hiddenSingleSourceCount: number;
} {
  const query = (opts.searchQuery ?? '').trim().toLowerCase();
  let hiddenSingleSourceCount = 0;

  const visible: EntityGovernanceRow[] = [];
  for (const row of rows) {
    if (opts.entityTypeId && row.node.entityTypeId !== opts.entityTypeId) {
      continue;
    }
    if (query.length > 0) {
      const haystack = [
        row.node.name,
        row.node.entityTypeName,
        ...row.aliases,
        row.description,
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(query)) continue;
    }
    if (opts.hideSingleSourceEdge && row.crossSourceCount <= 1) {
      hiddenSingleSourceCount += 1;
      continue;
    }
    visible.push(row);
  }

  return { visible, hiddenSingleSourceCount };
}

export interface RelationTypeTripleInstance {
  edge: DerivedGraphEdge;
  supportingSlices: DataSlice[];
  supportingSources: ProjectSource[];
}

/**
 * Resolves all concrete triples (`fromName -> relationLabel -> toName`) and supporting slices/sources
 * for a selected ontology relation type (`relationTypes[].id`).
 */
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
    .sort((a, b) => {
      if (b.sourceIds.length !== a.sourceIds.length) {
        return b.sourceIds.length - a.sourceIds.length;
      }
      return b.confidence - a.confidence;
    })
    .map((edge) => {
      const supportingSlices = edge.sliceIds
        .map((id) => sliceById.get(id))
        .filter((s): s is DataSlice => Boolean(s));
      const supportingSources = edge.sourceIds
        .map((id) => sourceById.get(id))
        .filter((s): s is ProjectSource => Boolean(s));
      return { edge, supportingSlices, supportingSources };
    });
}
