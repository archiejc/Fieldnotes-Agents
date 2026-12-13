import crypto from 'node:crypto';
import { and, asc, desc, eq, or, sql } from 'drizzle-orm';
import {
  STAGED_PRESET_SOURCES,
  normalizeWorkspaceStage,
  type AgentMessage,
  type ArtifactKind,
  type CanonicalNodeMeta,
  type DataSlice,
  type EdgeNature,
  type EntityMention,
  type GeneratedArtifact,
  type ImageRegion,
  type OntologyEntityType,
  type OntologyLensConfig,
  type OntologyLensId,
  type OntologyRelationType,
  type ProjectSource,
  type ProjectThemeItem,
  type RelationTriple,
  type SliceFocusThemeId,
  type TextSegment,
  type VideoKeyframe,
} from '../../src/domain/data';
import type {
  ProjectExportBundle,
  ProjectSummary,
  UserGraphOverrideKind,
  UserGraphOverridePayloadJson,
  UserGraphOverrideRecord,
} from '../../src/domain/apiTypes';
import type { StudioState } from '../../src/domain/workspace';
import { BlobDeletionError, type BlobStorageAdapter } from '../storage/blobStorage';
import type { AppDatabase } from './client';
import * as schema from './schema';

export class ProjectNotFoundError extends Error {
  public readonly statusCode = 404;
  public readonly code = 'PROJECT_NOT_FOUND';

  constructor(projectId: string) {
    super(`Project "${projectId}" not found.`);
    this.name = 'ProjectNotFoundError';
  }
}

export class LensNotFoundError extends Error {
  public readonly statusCode = 404;
  public readonly code = 'LENS_NOT_FOUND';

  constructor(projectId: string, lensId: string) {
    super(`Ontology lens "${lensId}" not found in project "${projectId}".`);
    this.name = 'LensNotFoundError';
  }
}

function isPresetOntologyLensId(id: string | null | undefined): id is OntologyLensId {
  return id === 'balanced' || id === 'safety' || id === 'audit';
}

function isPresetSliceFocusThemeId(id: string | null | undefined): id is SliceFocusThemeId {
  return id === 'all' || id === 'contradiction' || id === 'mobility' || id === 'hardware';
}

function isLegacyArtifactKind(kind: string | null | undefined): kind is ArtifactKind {
  return (
    kind === 'framework' ||
    kind === 'design' ||
    kind === 'contradictions' ||
    kind === 'custom'
  );
}

export interface OverrideRuleInput {
  id: string;
  overrideKind: UserGraphOverrideKind;
  targetNodeId?: string | null;
  mergedIntoNodeId?: string | null;
  targetEdgeId?: string | null;
  fromNodeId?: string | null;
  relationTypeId?: string | null;
  toNodeId?: string | null;
  payload?: UserGraphOverridePayloadJson | null;
  reason?: string;
  active?: boolean;
}

export interface ApplyUserGraphOverridesInput {
  canonicalNodes: CanonicalNodeMeta[];
  mentions: EntityMention[];
  relations: RelationTriple[];
  overrides: ReadonlyArray<OverrideRuleInput>;
  nodeMergedIntoMap?: ReadonlyMap<string, string | null | undefined>;
}

export interface ApplyUserGraphOverridesOutput {
  canonicalNodes: CanonicalNodeMeta[];
  mentions: EntityMention[];
  relations: RelationTriple[];
  resolveNodeId: (nodeId: string) => string;
  deletedNodeIds: Set<string>;
}

interface WorkingTriple extends RelationTriple {
  __userManaged?: boolean;
  __endpointMerged?: boolean;
}

/**
 * Deterministic 7-step human governance override engine:
 * 1. Cycle-safe transitive `merge_node` redirection + alias folding + self-loop elimination
 * 2. `delete_node` suppression across nodes, mentions, and incident triples
 * 3. Chronological `rename_node` & `retype_node` locks across nodes and mentions
 * 4. `delete_edge` suppression by both `targetEdgeId` AND semantic `(from, relationType, to)`
 * 5. `add_edge` materialization for researcher-authored grounded triples
 * 6. `set_edge_nature` promotion/demotion (promoting `'suggested'` endpoint mentions on `'observed'`)
 * 7. Parallel `(fromNodeId, relationTypeId, toNodeId)` deduplication across merged/overridden triples
 */
export function applyUserGraphOverrides(
  input: ApplyUserGraphOverridesInput,
): ApplyUserGraphOverridesOutput {
  const activeOverrides = input.overrides.filter((ov) => ov.active !== false);
  const redirectMap = new Map<string, string>();

  const resolveNodeId = (startId: string): string => {
    let curr = startId;
    const visited = new Set<string>([curr]);
    while (redirectMap.has(curr)) {
      const next = redirectMap.get(curr);
      if (!next || visited.has(next)) {
        break;
      }
      visited.add(next);
      curr = next;
    }
    return curr;
  };

  const addMergeRedirectSafely = (fromId: string, intoId: string) => {
    if (!fromId || !intoId || fromId === intoId) return;
    const resolvedTarget = resolveNodeId(intoId);
    if (resolvedTarget === fromId) {
      // Cycle guard (e.g. A -> B followed by B -> A): preserve DAG invariant without looping
      return;
    }
    redirectMap.set(fromId, resolvedTarget);
  };

  if (input.nodeMergedIntoMap) {
    for (const [nodeId, mergedIntoId] of input.nodeMergedIntoMap.entries()) {
      if (mergedIntoId) {
        addMergeRedirectSafely(nodeId, mergedIntoId);
      }
    }
  }

  for (const ov of activeOverrides) {
    if (ov.overrideKind === 'merge_node' && ov.targetNodeId && ov.mergedIntoNodeId) {
      addMergeRedirectSafely(ov.targetNodeId, ov.mergedIntoNodeId);
    }
  }

  // Step 1: Fold merged canonical nodes into their surviving target node
  const rawNodeById = new Map<string, CanonicalNodeMeta>();
  for (const n of input.canonicalNodes) {
    rawNodeById.set(n.id, {
      ...n,
      aliases: n.aliases ? [...n.aliases] : undefined,
    });
  }

  for (const [srcId] of redirectMap.entries()) {
    const destId = resolveNodeId(srcId);
    if (destId === srcId) continue;
    const srcNode = rawNodeById.get(srcId);
    const destNode = rawNodeById.get(destId);
    if (srcNode && destNode) {
      const combinedAliases = Array.from(
        new Set(
          [
            ...(destNode.aliases ?? []),
            srcNode.canonicalName,
            ...(srcNode.aliases ?? []),
          ].filter((alias) => alias && alias !== destNode.canonicalName),
        ),
      );
      destNode.aliases = combinedAliases.length > 0 ? combinedAliases : destNode.aliases;
    }
  }

  // Step 2: Collect deleted nodes
  const deletedNodeIds = new Set<string>();
  for (const ov of activeOverrides) {
    if (ov.overrideKind === 'delete_node' && ov.targetNodeId) {
      deletedNodeIds.add(ov.targetNodeId);
      deletedNodeIds.add(resolveNodeId(ov.targetNodeId));
    }
  }

  const survivingNodeMap = new Map<string, CanonicalNodeMeta>();
  for (const [id, node] of rawNodeById.entries()) {
    if (resolveNodeId(id) !== id) continue;
    if (deletedNodeIds.has(id)) continue;
    survivingNodeMap.set(id, node);
  }

  // Rewrite mentions for merged nodes and filter out deleted nodes
  let workingMentions: EntityMention[] = [];
  for (const m of input.mentions) {
    const targetId = resolveNodeId(m.canonicalNodeId);
    if (deletedNodeIds.has(m.canonicalNodeId) || deletedNodeIds.has(targetId)) {
      continue;
    }
    const targetNode = survivingNodeMap.get(targetId);
    if (targetId !== m.canonicalNodeId && targetNode) {
      workingMentions.push({
        ...m,
        canonicalNodeId: targetNode.id,
        canonicalName: targetNode.canonicalName,
        entityTypeId: targetNode.primaryTypeId,
      });
    } else {
      workingMentions.push({ ...m });
    }
  }

  // Step 3: Apply chronological `rename_node` and `retype_node` locks
  for (const ov of activeOverrides) {
    if (ov.overrideKind === 'rename_node' && ov.targetNodeId) {
      const resolvedId = resolveNodeId(ov.targetNodeId);
      const newName = ov.payload?.newName?.trim();
      if (!newName || deletedNodeIds.has(resolvedId)) continue;
      const node = survivingNodeMap.get(resolvedId);
      if (node) {
        const prevName = node.canonicalName;
        node.canonicalName = newName;
        const mergedAliases = Array.from(
          new Set(
            [...(node.aliases ?? []), ...(ov.payload?.aliases ?? []), prevName].filter(
              (a) => a && a !== newName,
            ),
          ),
        );
        node.aliases = mergedAliases.length > 0 ? mergedAliases : node.aliases;
      }
      workingMentions = workingMentions.map((m) =>
        m.canonicalNodeId === resolvedId ? { ...m, canonicalName: newName } : m,
      );
    } else if (ov.overrideKind === 'retype_node' && ov.targetNodeId) {
      const resolvedId = resolveNodeId(ov.targetNodeId);
      const newTypeId = ov.payload?.newEntityTypeId?.trim();
      if (!newTypeId || deletedNodeIds.has(resolvedId)) continue;
      const node = survivingNodeMap.get(resolvedId);
      if (node) {
        node.primaryTypeId = newTypeId;
      }
      workingMentions = workingMentions.map((m) =>
        m.canonicalNodeId === resolvedId ? { ...m, entityTypeId: newTypeId } : m,
      );
    }
  }

  // Rewrite endpoints on base relations and eliminate merge-induced self-loops & deleted nodes
  let workingRelations: WorkingTriple[] = [];
  for (const r of input.relations) {
    const nextFrom = resolveNodeId(r.fromNodeId);
    const nextTo = resolveNodeId(r.toNodeId);
    if (deletedNodeIds.has(r.fromNodeId) || deletedNodeIds.has(r.toNodeId)) continue;
    if (deletedNodeIds.has(nextFrom) || deletedNodeIds.has(nextTo)) continue;
    if (nextFrom === nextTo) continue; // Self-loop elimination
    const endpointMerged = nextFrom !== r.fromNodeId || nextTo !== r.toNodeId;
    workingRelations.push({
      ...r,
      fromNodeId: nextFrom,
      toNodeId: nextTo,
      sourceIds: [...r.sourceIds],
      sliceIds: [...r.sliceIds],
      ...(endpointMerged ? { __endpointMerged: true } : {}),
    });
  }

  const semanticTripleKey = (fromId: string, relTypeId: string, toId: string): string =>
    `${fromId}|${relTypeId}|${toId}`;

  // Steps 4, 5, 6: Apply chronological `delete_edge`, `add_edge`, and `set_edge_nature` rules
  const selectedEdgeOrder = new Map<string, number>();
  for (const [order, ov] of activeOverrides.entries()) {
    if (ov.overrideKind === 'delete_edge') {
      const explicitSemanticKey =
        ov.fromNodeId && ov.relationTypeId && ov.toNodeId
          ? semanticTripleKey(
              resolveNodeId(ov.fromNodeId),
              ov.relationTypeId,
              resolveNodeId(ov.toNodeId),
            )
          : null;

      const semanticKeysToSuppress = new Set<string>();
      if (explicitSemanticKey) {
        semanticKeysToSuppress.add(explicitSemanticKey);
      }

      if (ov.targetEdgeId) {
        for (const r of workingRelations) {
          if (r.id === ov.targetEdgeId) {
            semanticKeysToSuppress.add(
              semanticTripleKey(r.fromNodeId, r.relationTypeId, r.toNodeId),
            );
          }
        }
      }

      workingRelations = workingRelations.filter((r) => {
        if (ov.targetEdgeId && r.id === ov.targetEdgeId) return false;
        const rKey = semanticTripleKey(r.fromNodeId, r.relationTypeId, r.toNodeId);
        if (semanticKeysToSuppress.has(rKey)) return false;
        return true;
      });
    } else if (ov.overrideKind === 'add_edge') {
      if (!ov.fromNodeId || !ov.relationTypeId || !ov.toNodeId) continue;
      const fromId = resolveNodeId(ov.fromNodeId);
      const toId = resolveNodeId(ov.toNodeId);
      if (fromId === toId) continue;
      if (deletedNodeIds.has(fromId) || deletedNodeIds.has(toId)) continue;

      const nature: EdgeNature = ov.payload?.edgeNature ?? 'observed';
      const status =
        ov.payload?.status ?? (nature === 'observed' ? 'verified' : 'suggested');
      const trustTier = nature === 'observed' ? 'routine' : 'high_stakes';

      const manualEdgeId = ov.targetEdgeId || `REL-OV-${ov.id}`;
      const addedTriple: WorkingTriple = {
        id: manualEdgeId,
        relationTypeId: ov.relationTypeId,
        fromNodeId: fromId,
        toNodeId: toId,
        sourceIds: ov.payload?.sourceIds ? [...ov.payload.sourceIds] : [],
        sliceIds: ov.payload?.sliceIds ? [...ov.payload.sliceIds] : [],
        evidenceNote:
          ov.payload?.evidenceNote?.trim() ||
          ov.reason?.trim() ||
          'Connected via Sidekick graph governance.',
        confidence: ov.payload?.confidence ?? 1.0,
        status,
        trustTier,
        edgeNature: nature,
        ...(ov.payload?.judgmentReason ? { judgmentReason: ov.payload.judgmentReason } : {}),
        __userManaged: true,
      };

      if (nature === 'observed') {
        const endpoints = new Set([fromId, toId]);
        workingMentions = workingMentions.map((m) =>
          endpoints.has(m.canonicalNodeId) && m.status === 'suggested'
            ? { ...m, status: 'verified' }
            : m,
        );
      }

      workingRelations.push(addedTriple);
      selectedEdgeOrder.set(manualEdgeId, order);
    } else if (ov.overrideKind === 'set_edge_nature') {
      const nextNature: EdgeNature = ov.payload?.edgeNature ?? 'observed';
      const targetSemanticKey =
        ov.fromNodeId && ov.relationTypeId && ov.toNodeId
          ? semanticTripleKey(
              resolveNodeId(ov.fromNodeId),
              ov.relationTypeId,
              resolveNodeId(ov.toNodeId),
            )
          : null;

      const promotedEndpoints = new Set<string>();
      workingRelations = workingRelations.map((r) => {
        const matchesId = Boolean(ov.targetEdgeId && r.id === ov.targetEdgeId);
        const matchesSemantic =
          targetSemanticKey !== null &&
          semanticTripleKey(r.fromNodeId, r.relationTypeId, r.toNodeId) === targetSemanticKey;

        if (!matchesId && !matchesSemantic) {
          return r;
        }
        if (matchesId) selectedEdgeOrder.set(r.id, order);

        if (nextNature === 'observed') {
          promotedEndpoints.add(r.fromNodeId);
          promotedEndpoints.add(r.toNodeId);
          return {
            ...r,
            edgeNature: 'observed',
            status: ov.payload?.status ?? 'verified',
            trustTier: 'routine',
            ...(ov.payload?.evidenceNote ? { evidenceNote: ov.payload.evidenceNote } : {}),
            __userManaged: true,
          };
        }

        return {
          ...r,
          edgeNature: nextNature,
          status: ov.payload?.status ?? 'suggested',
          trustTier: 'high_stakes',
          ...(ov.payload?.evidenceNote ? { evidenceNote: ov.payload.evidenceNote } : {}),
          ...(ov.payload?.judgmentReason ? { judgmentReason: ov.payload.judgmentReason } : {}),
          __userManaged: true,
        };
      });

      if (promotedEndpoints.size > 0) {
        workingMentions = workingMentions.map((m) =>
          promotedEndpoints.has(m.canonicalNodeId) && m.status === 'suggested'
            ? { ...m, status: 'verified' }
            : m,
        );
      }
    }
  }

  // Step 7: Parallel triple deduplication by (fromNodeId, relationTypeId, toNodeId)
  const groupedBySemantic = new Map<string, WorkingTriple[]>();
  const keyOrder: string[] = [];

  for (const r of workingRelations) {
    const key = semanticTripleKey(r.fromNodeId, r.relationTypeId, r.toNodeId);
    const bucket = groupedBySemantic.get(key);
    if (bucket) {
      bucket.push(r);
    } else {
      groupedBySemantic.set(key, [r]);
      keyOrder.push(key);
    }
  }

  const deduplicatedRelations: RelationTriple[] = [];
  for (const key of keyOrder) {
    const group = groupedBySemantic.get(key)!;
    const shouldCollapse =
      group.length > 1 && group.some((g) => g.__endpointMerged || g.__userManaged);

    if (!shouldCollapse) {
      for (const item of group) {
        const {
          __userManaged: _u,
          __endpointMerged: _m,
          ...clean
        } = item;
        deduplicatedRelations.push(clean);
      }
      continue;
    }

    const sortedWinners = [...group].sort((a, b) => {
      // Keep the latest explicitly governed edge ID when semantic matches share its lock.
      const selectedOrder = (selectedEdgeOrder.get(b.id) ?? -1) - (selectedEdgeOrder.get(a.id) ?? -1);
      if (selectedOrder !== 0) return selectedOrder;
      const aUser = a.__userManaged ? 1 : 0;
      const bUser = b.__userManaged ? 1 : 0;
      if (bUser !== aUser) return bUser - aUser;
      const aVer = a.status === 'verified' ? 1 : 0;
      const bVer = b.status === 'verified' ? 1 : 0;
      if (bVer !== aVer) return bVer - aVer;
      return b.confidence - a.confidence;
    });

    const winner = sortedWinners[0]!;
    const mergedSliceIds = Array.from(new Set(group.flatMap((g) => g.sliceIds)));
    const mergedSourceIds = Array.from(new Set(group.flatMap((g) => g.sourceIds)));
    const {
      __userManaged: _u,
      __endpointMerged: _m,
      ...cleanWinner
    } = winner;
    deduplicatedRelations.push({
      ...cleanWinner,
      sliceIds: mergedSliceIds,
      sourceIds: mergedSourceIds,
    });
  }

  return {
    canonicalNodes: Array.from(survivingNodeMap.values()),
    mentions: workingMentions,
    relations: deduplicatedRelations,
    resolveNodeId,
    deletedNodeIds,
  };
}

export interface RecordUserGraphOverrideInput {
  id?: string;
  projectId: string;
  overrideKind: UserGraphOverrideKind;
  targetNodeId?: string | null;
  mergedIntoNodeId?: string | null;
  targetEdgeId?: string | null;
  fromNodeId?: string | null;
  relationTypeId?: string | null;
  toNodeId?: string | null;
  payload?: UserGraphOverridePayloadJson;
  reason?: string;
}

let lastOverrideEpochMs = 0;

/**
 * Persists an immutable human governance lock into `user_graph_overrides`
 * (snapshotting semantic endpoints on `delete_edge`/`set_edge_nature`, enforcing strictly
 * monotonic `created_at`, and preventing multi-hop cycles in `canonical_nodes.merged_into_id`).
 */
export async function recordUserGraphOverride(
  db: AppDatabase,
  input: RecordUserGraphOverrideInput,
): Promise<UserGraphOverrideRecord> {
  const id = input.id ?? `UGO-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  lastOverrideEpochMs = Math.max(Date.now(), lastOverrideEpochMs + 1);
  const now = new Date(lastOverrideEpochMs);
  const payload = input.payload ?? {};

  let resolvedFromNodeId = input.fromNodeId ?? null;
  let resolvedRelationTypeId = input.relationTypeId ?? null;
  let resolvedToNodeId = input.toNodeId ?? null;

  await db.transaction(async (tx) => {
    if (
      (input.overrideKind === 'delete_edge' || input.overrideKind === 'set_edge_nature') &&
      input.targetEdgeId &&
      (!resolvedFromNodeId || !resolvedRelationTypeId || !resolvedToNodeId)
    ) {
      const tripleRows = await tx
        .select({
          fromNodeId: schema.relationTriples.fromNodeId,
          relationTypeId: schema.relationTriples.relationTypeId,
          toNodeId: schema.relationTriples.toNodeId,
        })
        .from(schema.relationTriples)
        .where(
          and(
            eq(schema.relationTriples.projectId, input.projectId),
            eq(schema.relationTriples.id, input.targetEdgeId),
          ),
        )
        .limit(1);

      if (tripleRows.length > 0) {
        resolvedFromNodeId = resolvedFromNodeId ?? tripleRows[0]!.fromNodeId;
        resolvedRelationTypeId = resolvedRelationTypeId ?? tripleRows[0]!.relationTypeId;
        resolvedToNodeId = resolvedToNodeId ?? tripleRows[0]!.toNodeId;
      } else {
        const syntheticOverrideId = input.targetEdgeId.startsWith('REL-OV-')
          ? input.targetEdgeId.slice('REL-OV-'.length)
          : null;
        const addEdgeRows = await tx
          .select({
            fromNodeId: schema.userGraphOverrides.fromNodeId,
            relationTypeId: schema.userGraphOverrides.relationTypeId,
            toNodeId: schema.userGraphOverrides.toNodeId,
          })
          .from(schema.userGraphOverrides)
          .where(
            and(
              eq(schema.userGraphOverrides.projectId, input.projectId),
              eq(schema.userGraphOverrides.overrideKind, 'add_edge'),
              eq(schema.userGraphOverrides.active, true),
              syntheticOverrideId
                ? or(
                    eq(schema.userGraphOverrides.targetEdgeId, input.targetEdgeId),
                    eq(schema.userGraphOverrides.id, syntheticOverrideId),
                  )
                : eq(schema.userGraphOverrides.targetEdgeId, input.targetEdgeId),
            ),
          )
          .orderBy(desc(schema.userGraphOverrides.createdAt), desc(schema.userGraphOverrides.id))
          .limit(1);

        if (addEdgeRows.length > 0) {
          resolvedFromNodeId = resolvedFromNodeId ?? addEdgeRows[0]!.fromNodeId ?? null;
          resolvedRelationTypeId =
            resolvedRelationTypeId ?? addEdgeRows[0]!.relationTypeId ?? null;
          resolvedToNodeId = resolvedToNodeId ?? addEdgeRows[0]!.toNodeId ?? null;
        }
      }
    }

    await tx.insert(schema.userGraphOverrides).values({
      id,
      projectId: input.projectId,
      overrideKind: input.overrideKind,
      targetNodeId: input.targetNodeId ?? null,
      mergedIntoNodeId: input.mergedIntoNodeId ?? null,
      targetEdgeId: input.targetEdgeId ?? null,
      fromNodeId: resolvedFromNodeId,
      relationTypeId: resolvedRelationTypeId,
      toNodeId: resolvedToNodeId,
      payloadJson: payload,
      reason: input.reason ?? '',
      active: true,
      createdAt: now,
    });

    if (
      input.overrideKind === 'merge_node' &&
      input.targetNodeId &&
      input.mergedIntoNodeId &&
      input.targetNodeId !== input.mergedIntoNodeId
    ) {
      const allProjectNodes = await tx
        .select({
          id: schema.canonicalNodes.id,
          mergedIntoId: schema.canonicalNodes.mergedIntoId,
        })
        .from(schema.canonicalNodes)
        .where(eq(schema.canonicalNodes.projectId, input.projectId));

      const mergedMap = new Map<string, string | null>(
        allProjectNodes.map((n) => [n.id, n.mergedIntoId ?? null]),
      );

      if (mergedMap.has(input.targetNodeId) && mergedMap.has(input.mergedIntoNodeId)) {
        let curr: string | null = input.mergedIntoNodeId;
        const visited = new Set<string>();
        let createsCycle = false;
        while (curr) {
          if (curr === input.targetNodeId || visited.has(curr)) {
            createsCycle = true;
            break;
          }
          visited.add(curr);
          curr = mergedMap.get(curr) ?? null;
        }

        if (!createsCycle) {
          await tx
            .update(schema.canonicalNodes)
            .set({ mergedIntoId: input.mergedIntoNodeId, updatedAt: now })
            .where(
              and(
                eq(schema.canonicalNodes.projectId, input.projectId),
                eq(schema.canonicalNodes.id, input.targetNodeId),
              ),
            );
        }
      }
    }
  });

  return {
    id,
    projectId: input.projectId,
    overrideKind: input.overrideKind,
    targetNodeId: input.targetNodeId ?? null,
    mergedIntoNodeId: input.mergedIntoNodeId ?? null,
    targetEdgeId: input.targetEdgeId ?? null,
    fromNodeId: resolvedFromNodeId,
    relationTypeId: resolvedRelationTypeId,
    toNodeId: resolvedToNodeId,
    payload,
    reason: input.reason ?? '',
    active: true,
    createdAt: now.toISOString(),
  };
}

function hydrateSourceFromRow(
  projectId: string,
  row: typeof schema.sources.$inferSelect,
  anchors: Array<typeof schema.sourceAnchors.$inferSelect>,
): ProjectSource {
  const segments: TextSegment[] = [];
  const regions: ImageRegion[] = [];
  const keyframes: VideoKeyframe[] = [];

  for (const anc of anchors) {
    if (anc.anchorKind === 'image_region' && anc.bboxJson) {
      const bbox = anc.bboxJson;
      regions.push({
        id: anc.id,
        label: anc.locator,
        x: bbox.x,
        y: bbox.y,
        w: bbox.w,
        h: bbox.h,
        caption: anc.rawText,
      });
    } else if (anc.anchorKind === 'video_keyframe' && anc.startSec !== null) {
      const scene =
        typeof anc.structuredPayloadJson?.scene === 'string' && anc.structuredPayloadJson.scene
          ? anc.structuredPayloadJson.scene
          : anc.locator;
      keyframes.push({
        id: anc.id,
        timestampSec: anc.startSec,
        locator: anc.locator,
        caption: anc.rawText,
        scene,
      });
    } else {
      const seg: TextSegment = {
        id: anc.id,
        locator: anc.locator,
        ...(anc.speaker ? { speaker: anc.speaker } : {}),
        ...(anc.startSec !== null && anc.startSec !== undefined
          ? { startTimeSec: anc.startSec }
          : {}),
        ...(anc.endSec !== null && anc.endSec !== undefined ? { endTimeSec: anc.endSec } : {}),
        text: anc.rawText,
      };
      segments.push(seg);
    }
  }

  const hasBackedBlob = Boolean(row.hasBlob || row.blobKey || row.mediaUrl);
  const resolvedMediaUrl = hasBackedBlob
    ? row.mediaUrl ?? `/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(row.id)}/media`
    : undefined;

  const source: ProjectSource = {
    id: row.id,
    title: row.title,
    filename: row.filename,
    modality: row.modality,
    included: row.included,
    meta: row.meta,
    summary: row.summary,
    dateRecorded: row.dateRecorded,
    ...(row.durationSec !== null && row.durationSec !== undefined
      ? { durationSec: row.durationSec }
      : {}),
    ...(row.waveformJson && row.waveformJson.length > 0 ? { waveform: [...row.waveformJson] } : {}),
    ...(row.imageUrl ? { imageUrl: row.imageUrl } : {}),
    ...(keyframes.length > 0 ? { keyframes } : {}),
    ...(regions.length > 0 ? { regions } : {}),
    ...(segments.length > 0 ? { segments } : {}),
    ...(hasBackedBlob
      ? {
          hasBlob: Boolean(row.hasBlob || row.blobKey),
          mediaUrl: resolvedMediaUrl,
          mimeType: row.mimeType,
          ...(row.blobKey ? { blobKey: row.blobKey } : {}),
        }
      : {}),
    ...(row.ingestStatus && row.ingestStatus !== 'ready'
      ? { ingestStatus: row.ingestStatus }
      : {}),
  };

  return source;
}

function hydrateSliceFromRow(row: typeof schema.dataSlices.$inferSelect): DataSlice {
  return {
    id: row.id,
    sourceId: row.sourceId,
    anchorId: row.anchorId,
    method: row.method,
    locator: row.locator,
    headline: row.headline,
    summary: row.summary,
    fields: Array.isArray(row.fieldsJson)
      ? row.fieldsJson.map((f) => ({ label: f.label, value: f.value }))
      : [],
    signals: [...(row.signals ?? [])],
    themes: [...(row.themeIds ?? [])],
    ...(row.audioRangeJson ? { audioRangeSec: [row.audioRangeJson[0], row.audioRangeJson[1]] } : {}),
    ...(row.videoRangeJson ? { videoRangeSec: [row.videoRangeJson[0], row.videoRangeJson[1]] } : {}),
    ...(row.regionId ? { regionId: row.regionId } : {}),
    ...(row.keyframeId ? { keyframeId: row.keyframeId } : {}),
    ...(row.rawQuote !== null && row.rawQuote !== undefined ? { rawQuote: row.rawQuote } : {}),
    ...(row.highlightSpan !== null && row.highlightSpan !== undefined
      ? { highlightSpan: row.highlightSpan }
      : {}),
    boundary: row.epistemicBoundary,
    focused: row.focused,
  };
}

function hydrateMentionFromRow(row: typeof schema.entityMentions.$inferSelect): EntityMention {
  return {
    id: row.id,
    canonicalNodeId: row.canonicalNodeId,
    canonicalName: row.canonicalName,
    entityTypeId: row.entityTypeId,
    sourceId: row.sourceId,
    ...(row.sliceId ? { sliceId: row.sliceId } : {}),
    ...(row.anchorId ? { anchorId: row.anchorId } : {}),
    locator: row.locator,
    ...(row.segmentId ? { segmentId: row.segmentId } : {}),
    ...(row.regionId ? { regionId: row.regionId } : {}),
    excerpt: row.excerpt,
    confidence: row.confidence,
    rationale: row.rationale,
    status: row.status,
  };
}

function hydrateArtifactFromRow(row: typeof schema.artifacts.$inferSelect): GeneratedArtifact {
  return {
    id: row.id,
    kind: row.kind,
    versionNo: row.versionNo,
    parentArtifactId: row.parentArtifactId ?? null,
    ...(row.customPrompt ? { customPrompt: row.customPrompt } : {}),
    title: row.title,
    subtitle: row.subtitle,
    generatedAtVersion: row.generatedAtVersion,
    groundedNodeCount: row.groundedNodeCount,
    groundedEdgeCount: row.groundedEdgeCount,
    sections: Array.isArray(row.sectionsJson) ? row.sectionsJson : [],
    evidenceGaps: Array.isArray(row.evidenceGapsJson) ? row.evidenceGapsJson : [],
    markdownContent: row.markdownContent,
    createdAt: row.createdAt.toISOString(),
  };
}

function hydrateMessageFromRow(
  row: typeof schema.agentMessages.$inferSelect,
  artifactById: Map<string, GeneratedArtifact>,
): AgentMessage {
  const linkedArtifact =
    (row.artifactId ? artifactById.get(row.artifactId) : undefined) ??
    row.artifactSnapshotJson ??
    undefined;

  return {
    id: row.id,
    role: row.role,
    timestamp: row.timestamp,
    text: row.text,
    ...(row.actionsJson && row.actionsJson.length > 0 ? { actions: row.actionsJson } : {}),
    ...(row.pageUpdateJson ? { pageUpdate: row.pageUpdateJson } : {}),
    ...(linkedArtifact ? { artifact: linkedArtifact } : {}),
    ...(row.artifactId ? { artifactId: row.artifactId } : {}),
    ...(row.artifactMarkdown ? { artifactMarkdown: row.artifactMarkdown } : {}),
    ...(row.modelSetupCard ? { modelSetupCard: true } : {}),
  };
}

function projectOntologyLenses(
  entityPoolRows: Array<typeof schema.ontologyEntityTypes.$inferSelect>,
  relationPoolRows: Array<typeof schema.ontologyRelationTypes.$inferSelect>,
  lensRows: Array<typeof schema.ontologyLenses.$inferSelect>,
  membershipRows: Array<typeof schema.lensTypeMemberships.$inferSelect>,
): {
  entityPool: OntologyEntityType[];
  relationPool: OntologyRelationType[];
  lenses: OntologyLensConfig[];
} {
  const entityPool: OntologyEntityType[] = entityPoolRows.map((row) => ({
    id: row.id,
    name: row.name,
    color: row.color,
    description: row.description,
    examples: row.examples,
    origin: row.origin,
  }));

  const relationPool: OntologyRelationType[] = relationPoolRows.map((row) => ({
    id: row.id,
    name: row.name,
    label: row.label,
    fromTypeId: row.fromTypeId,
    toTypeId: row.toTypeId,
    description: row.description,
    ...(row.isSymmetric ? { isSymmetric: true } : {}),
    origin: row.origin,
  }));

  const entityMap = new Map(entityPool.map((et) => [et.id, et]));
  const relationMap = new Map(relationPool.map((rt) => [rt.id, rt]));

  const membershipsByLens = new Map<
    string,
    Array<typeof schema.lensTypeMemberships.$inferSelect>
  >();
  for (const m of membershipRows) {
    const list = membershipsByLens.get(m.lensId);
    if (list) {
      list.push(m);
    } else {
      membershipsByLens.set(m.lensId, [m]);
    }
  }

  const lenses: OntologyLensConfig[] = lensRows.map((lensRow) => {
    const ms = membershipsByLens.get(lensRow.id) ?? [];
    const entityMembers = ms
      .filter((m) => m.memberKind === 'entity' && m.entityTypeId)
      .sort((a, b) => a.sortOrder - b.sortOrder);
    const relationMembers = ms
      .filter((m) => m.memberKind === 'relation' && m.relationTypeId)
      .sort((a, b) => a.sortOrder - b.sortOrder);

    const projectedEntities: OntologyEntityType[] = [];
    for (const m of entityMembers) {
      const base = entityMap.get(m.entityTypeId!);
      if (!base) continue;
      projectedEntities.push({
        id: base.id,
        name: m.overrideName ?? base.name,
        color: base.color,
        description: m.overrideDescription ?? base.description,
        examples: m.overrideExamples ?? base.examples,
        origin: base.origin,
      });
    }

    const projectedEntityIds = new Set(projectedEntities.map((et) => et.id));
    const projectedRelations: OntologyRelationType[] = [];
    for (const m of relationMembers) {
      const base = relationMap.get(m.relationTypeId!);
      if (!base) continue;
      if (!projectedEntityIds.has(base.fromTypeId) || !projectedEntityIds.has(base.toTypeId)) {
        continue;
      }
      projectedRelations.push({
        id: base.id,
        name: m.overrideName ?? base.name,
        label: m.overrideLabel ?? base.label,
        fromTypeId: base.fromTypeId,
        toTypeId: base.toTypeId,
        description: m.overrideDescription ?? base.description,
        ...(base.isSymmetric ? { isSymmetric: true } : {}),
        origin: base.origin,
      });
    }

    return {
      id: lensRow.slug,
      slug: lensRow.slug,
      name: lensRow.name,
      shortLabel: lensRow.shortLabel,
      tagline: lensRow.tagline,
      description: lensRow.description,
      origin: lensRow.origin,
      entityTypes: projectedEntities,
      relationTypes: projectedRelations,
    };
  });

  return { entityPool, relationPool, lenses };
}

function coerceDate(val: Date | string | null | undefined): Date {
  if (val instanceof Date) return val;
  if (typeof val === 'string' && val) return new Date(val);
  return new Date(0);
}

function parseJsonValue<T>(val: unknown, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'string') {
    try {
      return JSON.parse(val) as T;
    } catch {
      return fallback;
    }
  }
  return val as T;
}

interface RawProjectJson {
  id: string;
  title: string;
  description: string;
  caseDossierTitle: string;
  isCase04Seed: boolean;
  isActive: boolean;
  activeStage: StudioState['stage'];
  activeLensId: string | null;
  ontologyColdStart: boolean;
  schemaVersion: number;
  embeddingModelId: string | null;
  uiStateJson: schema.ProjectUiStateJson;
}

// Snapshot JSON structure returned by fn_hydrate_project_snapshot / fn_switch_project_lens

function assembleStudioStateFromSnapshotRow(
  projectId: string,
  snap: Record<string, unknown>,
): StudioState {
  const rawProject = parseJsonValue<Record<string, any> | null>(snap.project, null);
  if (!rawProject) {
    throw new ProjectNotFoundError(projectId);
  }

  const rawUiState =
    rawProject.ui_state_json &&
    typeof rawProject.ui_state_json === 'object' &&
    !Array.isArray(rawProject.ui_state_json)
      ? rawProject.ui_state_json
      : {};

  const project: RawProjectJson = {
    id: rawProject.id,
    title: rawProject.title,
    description: rawProject.description ?? '',
    caseDossierTitle: rawProject.case_dossier_title,
    isCase04Seed: Boolean(rawProject.is_case04_seed),
    isActive: Boolean(rawProject.is_active),
    activeStage: normalizeWorkspaceStage(rawProject.active_stage, rawUiState),
    activeLensId: rawProject.active_lens_id ?? null,
    ontologyColdStart: Boolean(rawProject.ontology_cold_start),
    schemaVersion: Number(rawProject.schema_version ?? 0),
    embeddingModelId: rawProject.embedding_model_id ?? null,
    uiStateJson: rawUiState,
  };

  const sourceRows = parseJsonValue<any[]>(snap.sources, []).map((s) => ({
    id: s.id,
    projectId,
    title: s.title,
    filename: s.filename,
    modality: s.modality,
    mimeType: s.mime_type ?? null,
    blobKey: s.blob_key ?? null,
    hasBlob: Boolean(s.has_blob),
    sizeBytes: null,
    mediaUrl: s.media_url ?? null,
    imageUrl: s.image_url ?? null,
    included: Boolean(s.included),
    isStagedPreset: false,
    presetId: null,
    meta: s.meta ?? '',
    summary: s.summary ?? '',
    dateRecorded: s.date_recorded ?? '',
    durationSec: s.duration_sec ?? null,
    waveformJson: s.waveform_json ?? null,
    ingestStatus: s.ingest_status ?? 'ready',
    ingestError: null,
    sortOrder: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  })) as Array<typeof schema.sources.$inferSelect>;

  const anchorRows = parseJsonValue<any[]>(snap.anchors, []).map((sa) => ({
    id: sa.id,
    projectId,
    sourceId: sa.source_id,
    anchorKind: sa.anchor_kind,
    pageNo: sa.page_no ?? null,
    locator: sa.locator,
    startSec: sa.start_sec ?? null,
    endSec: sa.end_sec ?? null,
    bboxJson: sa.bbox_json ?? null,
    speaker: sa.speaker ?? null,
    rawText: sa.raw_text ?? '',
    structuredPayloadJson: sa.structured_payload_json ?? null,
    sortOrder: sa.sort_order ?? 0,
    createdAt: new Date(0),
  })) as Array<typeof schema.sourceAnchors.$inferSelect>;

  const projectThemes: ProjectThemeItem[] = parseJsonValue<any[]>(snap.themes, []).map((pt) => ({
    id: pt.id,
    slug: pt.slug,
    label: pt.label,
    takeaway: pt.takeaway ?? '',
    description: pt.description ?? '',
    origin: pt.origin ?? 'agent',
  }));

  const slices: DataSlice[] = parseJsonValue<any[]>(snap.slices, []).map((ds) =>
    hydrateSliceFromRow({
      id: ds.id,
      projectId,
      sourceId: ds.source_id,
      anchorId: ds.anchor_id,
      method: ds.method,
      locator: ds.locator,
      headline: ds.headline,
      summary: ds.summary,
      fieldsJson: ds.fields_json ?? [],
      signals: ds.signals ?? [],
      themeIds: ds.theme_ids ?? [],
      epistemicBoundary: ds.epistemic_boundary ?? '',
      rawQuote: ds.raw_quote ?? null,
      highlightSpan: ds.highlight_span ?? null,
      audioRangeJson: ds.audio_range_json ?? null,
      videoRangeJson: ds.video_range_json ?? null,
      regionId: ds.region_id ?? null,
      keyframeId: ds.keyframe_id ?? null,
      focused: Boolean(ds.focused),
      isStagedPreset: false,
      presetId: null,
      embedding: null,
      embeddingSpaceId: null,
      sortOrder: 0,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }),
  );

  const entityTypeRows = parseJsonValue<any[]>(snap.entityTypes, []).map((et) => ({
    id: et.id,
    projectId,
    name: et.name,
    color: et.color,
    description: et.description ?? '',
    examples: et.examples ?? '',
    origin: et.origin ?? 'agent',
    sortOrder: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  })) as Array<typeof schema.ontologyEntityTypes.$inferSelect>;

  const relationTypeRows = parseJsonValue<any[]>(snap.relationTypes, []).map((rt) => ({
    id: rt.id,
    projectId,
    name: rt.name,
    label: rt.label,
    fromTypeId: rt.from_type_id,
    toTypeId: rt.to_type_id,
    description: rt.description ?? '',
    isSymmetric: Boolean(rt.is_symmetric),
    origin: rt.origin ?? 'agent',
    sortOrder: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  })) as Array<typeof schema.ontologyRelationTypes.$inferSelect>;

  const lensRows = parseJsonValue<any[]>(snap.lenses, []).map((ol) => ({
    id: ol.id,
    projectId,
    slug: ol.slug,
    name: ol.name,
    shortLabel: ol.short_label,
    tagline: ol.tagline ?? '',
    description: ol.description ?? '',
    origin: ol.origin ?? 'agent',
    sortOrder: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  })) as Array<typeof schema.ontologyLenses.$inferSelect>;

  const membershipRows = parseJsonValue<any[]>(snap.memberships, []).map((ltm) => ({
    id: ltm.id,
    projectId,
    lensId: ltm.lens_id,
    memberKind: ltm.member_kind,
    entityTypeId: ltm.entity_type_id ?? null,
    relationTypeId: ltm.relation_type_id ?? null,
    overrideName: ltm.override_name ?? null,
    overrideLabel: ltm.override_label ?? null,
    overrideDescription: ltm.override_description ?? null,
    overrideExamples: ltm.override_examples ?? null,
    sortOrder: ltm.sort_order ?? 0,
  })) as Array<typeof schema.lensTypeMemberships.$inferSelect>;

  const rawNodes = parseJsonValue<any[]>(snap.nodes, []);
  const rawMentions = parseJsonValue<any[]>(snap.mentions, []);
  const rawTriples = parseJsonValue<any[]>(snap.triples, []);
  const rawTripleSlices = parseJsonValue<any[]>(snap.tripleSlices, []);
  const rawOverrides = parseJsonValue<any[]>(snap.overrides, []);
  const rawArtifacts = parseJsonValue<any[]>(snap.artifacts, []);
  const rawMessages = parseJsonValue<any[]>(snap.messages, []);

  const anchorsBySourceId = new Map<string, Array<typeof schema.sourceAnchors.$inferSelect>>();
  for (const anc of anchorRows) {
    const arr = anchorsBySourceId.get(anc.sourceId);
    if (arr) {
      arr.push(anc);
    } else {
      anchorsBySourceId.set(anc.sourceId, [anc]);
    }
  }

  const sources: ProjectSource[] = sourceRows.map((row) =>
    hydrateSourceFromRow(projectId, row, anchorsBySourceId.get(row.id) ?? []),
  );

  const { entityPool, relationPool, lenses } = projectOntologyLenses(
    entityTypeRows,
    relationTypeRows,
    lensRows,
    membershipRows,
  );

  const matchedLens = project.activeLensId
    ? lenses.find((l) => l.slug === project.activeLensId || l.id === project.activeLensId)
    : undefined;

  let activeEntityTypes: OntologyEntityType[] = [];
  let activeRelationTypes: OntologyRelationType[] = [];

  if (!project.ontologyColdStart) {
    if (matchedLens) {
      activeEntityTypes = [...matchedLens.entityTypes];
      activeRelationTypes = [...matchedLens.relationTypes];
    } else {
      activeEntityTypes = [...entityPool];
      activeRelationTypes = [...relationPool];
    }
  }

  const tripleSlicesByTripleId = new Map<
    string,
    Array<{ sliceId: string; sourceId: string; sortOrder: number }>
  >();
  for (const ts of rawTripleSlices) {
    const item = {
      sliceId: ts.slice_id as string,
      sourceId: ts.source_id as string,
      sortOrder: Number(ts.sort_order ?? 0),
    };
    const arr = tripleSlicesByTripleId.get(ts.triple_id);
    if (arr) {
      arr.push(item);
    } else {
      tripleSlicesByTripleId.set(ts.triple_id, [item]);
    }
  }

  const baseCanonicalNodes: CanonicalNodeMeta[] = rawNodes.map((row) => ({
    id: row.id,
    canonicalName: row.canonical_name,
    primaryTypeId: row.primary_type_id,
    layoutX: Number(row.layout_x),
    layoutY: Number(row.layout_y),
    ...(row.aliases && row.aliases.length > 0 ? { aliases: [...row.aliases] } : {}),
    ...(row.description ? { description: row.description } : {}),
  }));

  const nodeMergedIntoMap = new Map<string, string | null>(
    rawNodes.map((row) => [row.id as string, (row.merged_into_id as string | null) ?? null]),
  );

  const baseMentions: EntityMention[] = rawMentions.map((em) =>
    hydrateMentionFromRow({
      id: em.id,
      projectId,
      canonicalNodeId: em.canonical_node_id,
      canonicalName: em.canonical_name,
      entityTypeId: em.entity_type_id,
      sourceId: em.source_id,
      sliceId: em.slice_id ?? null,
      anchorId: em.anchor_id ?? null,
      segmentId: em.segment_id ?? null,
      regionId: em.region_id ?? null,
      locator: em.locator,
      excerpt: em.excerpt,
      confidence: Number(em.confidence),
      rationale: em.rationale ?? '',
      status: em.status,
      isStagedPreset: false,
      presetId: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    }),
  );

  const baseRelations: RelationTriple[] = rawTriples.map((row) => {
    const tsRows = tripleSlicesByTripleId.get(row.id) ?? [];
    const orderedSliceIds = tsRows.map((ts) => ts.sliceId);
    const orderedSourceIds =
      row.source_ids && row.source_ids.length > 0
        ? [...row.source_ids]
        : Array.from(new Set(tsRows.map((ts) => ts.sourceId)));

    return {
      id: row.id,
      relationTypeId: row.relation_type_id,
      fromNodeId: row.from_node_id,
      toNodeId: row.to_node_id,
      sourceIds: orderedSourceIds,
      sliceIds: orderedSliceIds,
      evidenceNote: row.evidence_note ?? '',
      confidence: Number(row.confidence),
      status: row.status,
      trustTier: row.trust_tier,
      edgeNature: row.edge_nature,
      ...(row.judgment_reason ? { judgmentReason: row.judgment_reason } : {}),
    };
  });

  const governed = applyUserGraphOverrides({
    canonicalNodes: baseCanonicalNodes,
    mentions: baseMentions,
    relations: baseRelations,
    nodeMergedIntoMap,
    overrides: rawOverrides.map((ov) => ({
      id: ov.id,
      overrideKind: ov.override_kind,
      targetNodeId: ov.target_node_id ?? null,
      mergedIntoNodeId: ov.merged_into_node_id ?? null,
      targetEdgeId: ov.target_edge_id ?? null,
      fromNodeId: ov.from_node_id ?? null,
      relationTypeId: ov.relation_type_id ?? null,
      toNodeId: ov.to_node_id ?? null,
      payload: ov.payload_json ?? {},
      reason: ov.reason ?? '',
      active: ov.active !== false,
    })),
  });

  const artifactHistory: GeneratedArtifact[] = rawArtifacts.map((a) =>
    hydrateArtifactFromRow({
      id: a.id,
      projectId,
      kind: a.kind,
      versionNo: Number(a.version_no ?? 1),
      parentArtifactId: a.parent_artifact_id ?? null,
      customPrompt: a.custom_prompt ?? null,
      title: a.title,
      subtitle: a.subtitle ?? '',
      generatedAtVersion: Number(a.generated_at_version ?? 1),
      groundedNodeCount: Number(a.grounded_node_count ?? 0),
      groundedEdgeCount: Number(a.grounded_edge_count ?? 0),
      sectionsJson: a.sections_json ?? [],
      evidenceGapsJson: a.evidence_gaps_json ?? [],
      markdownContent: a.markdown_content ?? '',
      createdAt: coerceDate(a.created_at),
    }),
  );
  const latestArtifact: GeneratedArtifact | null = artifactHistory[0] ?? null;
  const artifactById = new Map<string, GeneratedArtifact>(
    artifactHistory
      .filter((a): a is GeneratedArtifact & { id: string } => typeof a.id === 'string')
      .map((a) => [a.id, a]),
  );

  const agentMessages: AgentMessage[] = rawMessages.map((am) =>
    hydrateMessageFromRow(
      {
        id: am.id,
        projectId,
        role: am.role,
        timestamp: am.timestamp,
        stage: am.stage ?? null,
        text: am.text,
        actionsJson: am.actions_json ?? null,
        pageUpdateJson: am.page_update_json ?? null,
        artifactId: am.artifact_id ?? null,
        artifactSnapshotJson: am.artifact_snapshot_json ?? null,
        artifactMarkdown: am.artifact_markdown ?? null,
        modelSetupCard: Boolean(am.model_setup_card),
        sortOrder: 0,
        createdAt: new Date(0),
      },
      artifactById,
    ),
  );

  const ui = project.uiStateJson ?? {};
  const resolvedLensSlug = matchedLens?.slug ?? project.activeLensId ?? null;
  const activeLens: OntologyLensId | 'custom' = isPresetOntologyLensId(resolvedLensSlug)
    ? resolvedLensSlug
    : resolvedLensSlug
    ? 'custom'
    : 'balanced';

  const activeThemeSlug = ui.activeThemeSlug ?? ui.activeSliceTheme ?? 'all';
  const activeSliceTheme: SliceFocusThemeId = isPresetSliceFocusThemeId(activeThemeSlug)
    ? activeThemeSlug
    : 'all';

  const activeArtifactKind: ArtifactKind = isLegacyArtifactKind(ui.activeArtifactKind)
    ? ui.activeArtifactKind
    : latestArtifact && isLegacyArtifactKind(latestArtifact.kind)
    ? latestArtifact.kind
    : latestArtifact?.kind === 'timeline'
    ? 'custom'
    : 'framework';

  const rawSelectedItemId = ui.selectedGraphItemId ?? null;
  let selectedGraphItemId: string | null = null;
  if (rawSelectedItemId) {
    if (governed.relations.some((r) => r.id === rawSelectedItemId)) {
      selectedGraphItemId = rawSelectedItemId;
    } else {
      const resolvedNodeId = governed.resolveNodeId(rawSelectedItemId);
      const isDeletedNode =
        governed.deletedNodeIds.has(rawSelectedItemId) ||
        governed.deletedNodeIds.has(resolvedNodeId);
      const nodeExists =
        !isDeletedNode &&
        (governed.canonicalNodes.some((n) => n.id === resolvedNodeId) ||
          governed.mentions.some(
            (m) => m.canonicalNodeId === resolvedNodeId && m.status !== 'rejected',
          ));
      selectedGraphItemId = nodeExists ? resolvedNodeId : null;
    }
  }

  return {
    projectId: project.id,
    projectTitle: project.title,
    caseDossierTitle: project.caseDossierTitle,
    isCase04Seed: project.isCase04Seed,
    stage: project.activeStage,
    sourcesSubPage: ui.sourcesSubPage ?? 'curation',
    highlightedSliceId: ui.highlightedSliceId ?? null,
    sources,
    slices,
    sourceFilterId: ui.sourceFilterId ?? null,
    curateModalityFilter: ui.curateModalityFilter ?? null,
    curateContentCategoryFilter: ui.curateContentCategoryFilter ?? null,
    curateSignalFilterId: ui.curateSignalFilterId ?? null,
    activeSliceTheme,
    activeThemeSlug,
    projectThemes,
    sourcesSidebarCollapsed: Boolean(ui.sourcesSidebarCollapsed),
    ontologyColdStart: project.ontologyColdStart,
    activeLens,
    activeLensId: resolvedLensSlug,
    lenses,
    schemaVersion: project.schemaVersion,
    entityTypes: activeEntityTypes,
    relationTypes: activeRelationTypes,
    canonicalNodes: governed.canonicalNodes,
    mentions: governed.mentions,
    relations: governed.relations,
    selectedGraphItemId,
    graphCanvasFilter: ui.graphCanvasFilter ?? null,
    includeSuggestedInGraph: ui.includeSuggestedInGraph ?? true,
    activeArtifactKind,
    customSynthesisPrompt: ui.customSynthesisPrompt ?? '',
    generatedArtifact: latestArtifact,
    latestArtifact,
    artifactHistory,
    dismissedNudgeIds: ui.dismissedNudgeIds ? [...ui.dismissedNudgeIds] : [],
    agentMessages,
    agentDrawerOpen: Boolean(ui.agentDrawerOpen),
    addSourceModalOpen: Boolean(ui.addSourceModalOpen),
    notice: ui.notice ?? '',
    seq: ui.seq ?? 1,
  };
}

/**
 * Reconstructs the complete `StudioState` for `projectId` from PostgreSQL / PGlite via
 * `fn_hydrate_project_snapshot` (cached generic plan, single round-trip, omitting 768-d vectors),
 * enforcing staged-preset isolation, active lens projection, and deterministic `user_graph_overrides`.
 */
export async function hydrateWorkspaceState(
  db: AppDatabase,
  projectId: string,
): Promise<StudioState> {
  const snapshotQuery = await db.execute(
    sql`SELECT fn_hydrate_project_snapshot(${projectId}) AS snap`,
  );

  const row = snapshotQuery.rows[0] as { snap?: unknown } | undefined;
  const snap = parseJsonValue<Record<string, unknown> | null>(row?.snap, null);
  if (!snap || !snap.project) {
    throw new ProjectNotFoundError(projectId);
  }

  return assembleStudioStateFromSnapshotRow(projectId, snap);
}

/**
 * Projects a saved lens over `lens_type_memberships` without a model call.
 * The database updates the active lens and hydrates the workspace in one round trip.
 */
export async function switchProjectLens(
  db: AppDatabase,
  projectId: string,
  lensId: string,
  targetStage?: 'ontology' | 'studio',
): Promise<{ workspace: StudioState; elapsedMs: number }> {
  const t0 = performance.now();

  const snapshotQuery = await db.execute(
    sql`SELECT fn_switch_project_lens(${projectId}, ${lensId}, ${targetStage ?? null}) AS snap`,
  );

  const row = snapshotQuery.rows[0] as { snap?: unknown } | undefined;
  const snap = parseJsonValue<Record<string, unknown> | null>(row?.snap, null);
  if (!snap || !snap.project) {
    const projectRows = await db
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId));
    if (projectRows.length === 0) {
      throw new ProjectNotFoundError(projectId);
    }
    throw new LensNotFoundError(projectId, lensId);
  }

  const workspace = assembleStudioStateFromSnapshotRow(projectId, snap);
  const elapsedMs = Number((performance.now() - t0).toFixed(3));
  return { workspace, elapsedMs };
}

/**
 * Unstages a Case #04 field preset (`PRESET-IMG-RELAY` or `PRESET-PDF-SENSOR`) idempotently.
 */
export async function ingestCase04Preset(
  db: AppDatabase,
  projectId: string,
  presetId: string,
  opts: { stayOnStage?: boolean } = {},
): Promise<{ alreadyIngested: boolean; workspace: StudioState }> {
  const projectRows = await db
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId));
  const project = projectRows[0];
  if (!project) {
    throw new ProjectNotFoundError(projectId);
  }

  const presetDef = STAGED_PRESET_SOURCES.find((p) => p.presetId === presetId);
  if (!presetDef) {
    throw new Error(`Unknown Case #04 preset ID: "${presetId}"`);
  }

  const matchingSources = await db
    .select()
    .from(schema.sources)
    .where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.presetId, presetId)));

  const stagedSource = matchingSources[0];
  if (!stagedSource) {
    throw new Error(`Preset "${presetId}" is not staged in project "${projectId}".`);
  }

  const stayInStudio = Boolean(opts.stayOnStage && project.activeStage === 'studio');
  const now = new Date();

  if (!stagedSource.isStagedPreset) {
    const nextUi: schema.ProjectUiStateJson = {
      ...(project.uiStateJson ?? {}),
      sourcesSubPage: stagedSource.modality,
      sourceFilterId: stagedSource.id,
      highlightedSliceId: null,
      addSourceModalOpen: false,
      notice: `${stagedSource.title} is already curated.`,
    };
    await db
      .update(schema.projects)
      .set({
        activeStage: opts.stayOnStage ? project.activeStage : 'sources',
        uiStateJson: nextUi,
        updatedAt: now,
      })
      .where(eq(schema.projects.id, projectId));

    const workspace = await hydrateWorkspaceState(db, projectId);
    return { alreadyIngested: true, workspace };
  }

  await db.transaction(async (tx) => {
    await tx
      .update(schema.sources)
      .set({ isStagedPreset: false, included: true, updatedAt: now })
      .where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.presetId, presetId)));

    const promotedSlices = await tx
      .update(schema.dataSlices)
      .set({ isStagedPreset: false, focused: true, updatedAt: now })
      .where(
        and(eq(schema.dataSlices.projectId, projectId), eq(schema.dataSlices.presetId, presetId)),
      )
      .returning({ id: schema.dataSlices.id, sortOrder: schema.dataSlices.sortOrder });

    await tx
      .update(schema.entityMentions)
      .set({ isStagedPreset: false, updatedAt: now })
      .where(
        and(
          eq(schema.entityMentions.projectId, projectId),
          eq(schema.entityMentions.presetId, presetId),
        ),
      );

    await tx
      .update(schema.relationTriples)
      .set({ isStagedPreset: false, active: true, updatedAt: now })
      .where(
        and(
          eq(schema.relationTriples.projectId, projectId),
          eq(schema.relationTriples.presetId, presetId),
        ),
      );

    const nextUi: schema.ProjectUiStateJson = {
      ...(project.uiStateJson ?? {}),
      sourcesSubPage: presetDef.source.modality,
      sourceFilterId: null,
      curateModalityFilter: null,
      curateContentCategoryFilter: null,
      curateSignalFilterId: null,
      highlightedSliceId: promotedSlices.sort((a, b) => a.sortOrder - b.sortOrder)[0]?.id ?? null,
      selectedGraphItemId: stayInStudio
        ? presetDef.relations[0]?.id ?? project.uiStateJson?.selectedGraphItemId ?? null
        : project.uiStateJson?.selectedGraphItemId ?? null,
      activeSliceTheme: 'all',
      activeThemeSlug: 'all',
      addSourceModalOpen: false,
      notice: `Curated ${presetDef.source.title} into ${presetDef.slices.length} new slice(s)${
        presetDef.relations.length > 0 ? ` and ${presetDef.relations.length} new lead(s)` : ''
      }.`,
    };

    await tx
      .update(schema.projects)
      .set({
        activeStage: stayInStudio ? 'studio' : 'sources',
        uiStateJson: nextUi,
        updatedAt: now,
      })
      .where(eq(schema.projects.id, projectId));
  });

  const workspace = await hydrateWorkspaceState(db, projectId);
  return { alreadyIngested: false, workspace };
}

async function buildProjectSummary(
  db: AppDatabase,
  project: typeof schema.projects.$inferSelect,
): Promise<ProjectSummary> {
  const [srcRows, slRows, nodeRows, edgeRows, overrideRows] = await Promise.all([
    db
      .select({ id: schema.sources.id })
      .from(schema.sources)
      .where(
        and(eq(schema.sources.projectId, project.id), eq(schema.sources.isStagedPreset, false)),
      ),
    db
      .select({ id: schema.dataSlices.id })
      .from(schema.dataSlices)
      .where(
        and(
          eq(schema.dataSlices.projectId, project.id),
          eq(schema.dataSlices.isStagedPreset, false),
        ),
      ),
    db
      .select({
        id: schema.canonicalNodes.id,
        canonicalName: schema.canonicalNodes.canonicalName,
        primaryTypeId: schema.canonicalNodes.primaryTypeId,
        layoutX: schema.canonicalNodes.layoutX,
        layoutY: schema.canonicalNodes.layoutY,
        mergedIntoId: schema.canonicalNodes.mergedIntoId,
      })
      .from(schema.canonicalNodes)
      .where(eq(schema.canonicalNodes.projectId, project.id))
      .orderBy(asc(schema.canonicalNodes.createdAt), asc(schema.canonicalNodes.id)),
    db
      .select({
        id: schema.relationTriples.id,
        relationTypeId: schema.relationTriples.relationTypeId,
        fromNodeId: schema.relationTriples.fromNodeId,
        toNodeId: schema.relationTriples.toNodeId,
        edgeNature: schema.relationTriples.edgeNature,
        status: schema.relationTriples.status,
        trustTier: schema.relationTriples.trustTier,
        confidence: schema.relationTriples.confidence,
      })
      .from(schema.relationTriples)
      .where(
        and(
          eq(schema.relationTriples.projectId, project.id),
          eq(schema.relationTriples.isStagedPreset, false),
          eq(schema.relationTriples.active, true),
        ),
      )
      .orderBy(asc(schema.relationTriples.createdAt), asc(schema.relationTriples.id)),
    db
      .select()
      .from(schema.userGraphOverrides)
      .where(
        and(
          eq(schema.userGraphOverrides.projectId, project.id),
          eq(schema.userGraphOverrides.active, true),
        ),
      )
      .orderBy(asc(schema.userGraphOverrides.createdAt), asc(schema.userGraphOverrides.id)),
  ]);

  let nodeCount = nodeRows.length;
  let edgeCount = edgeRows.length;

  if (overrideRows.length > 0 || nodeRows.some((n) => Boolean(n.mergedIntoId))) {
    const governed = applyUserGraphOverrides({
      canonicalNodes: nodeRows.map((n) => ({
        id: n.id,
        canonicalName: n.canonicalName,
        primaryTypeId: n.primaryTypeId,
        layoutX: n.layoutX,
        layoutY: n.layoutY,
      })),
      mentions: [],
      relations: edgeRows.map((r) => ({
        id: r.id,
        relationTypeId: r.relationTypeId,
        fromNodeId: r.fromNodeId,
        toNodeId: r.toNodeId,
        sourceIds: [],
        sliceIds: [],
        evidenceNote: '',
        confidence: r.confidence,
        status: r.status,
        trustTier: r.trustTier,
        edgeNature: r.edgeNature,
      })),
      nodeMergedIntoMap: new Map(nodeRows.map((n) => [n.id, n.mergedIntoId ?? null])),
      overrides: overrideRows.map((ov) => ({
        id: ov.id,
        overrideKind: ov.overrideKind,
        targetNodeId: ov.targetNodeId ?? null,
        mergedIntoNodeId: ov.mergedIntoNodeId ?? null,
        targetEdgeId: ov.targetEdgeId ?? null,
        fromNodeId: ov.fromNodeId ?? null,
        relationTypeId: ov.relationTypeId ?? null,
        toNodeId: ov.toNodeId ?? null,
        payload: ov.payloadJson ?? {},
        reason: ov.reason,
        active: ov.active,
      })),
    });
    nodeCount = governed.canonicalNodes.length;
    edgeCount = governed.relations.length;
  }

  return {
    id: project.id,
    title: project.title,
    description: project.description,
    caseDossierTitle: project.caseDossierTitle,
    isCase04Seed: project.isCase04Seed,
    isActive: project.isActive,
    activeStage: normalizeWorkspaceStage(project.activeStage, project.uiStateJson),
    sourceCount: srcRows.length,
    sliceCount: slRows.length,
    nodeCount,
    edgeCount,
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
  };
}

export async function listProjects(db: AppDatabase): Promise<ProjectSummary[]> {
  const rows = await db
    .select()
    .from(schema.projects)
    .orderBy(desc(schema.projects.isCase04Seed), desc(schema.projects.updatedAt), asc(schema.projects.id));

  return Promise.all(rows.map((row) => buildProjectSummary(db, row)));
}

export async function getActiveProjectId(db: AppDatabase): Promise<string | null> {
  const activeRows = await db
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .where(eq(schema.projects.isActive, true));

  if (activeRows.length > 0) {
    return activeRows[0]!.id;
  }

  const fallback = await db
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .orderBy(desc(schema.projects.updatedAt), asc(schema.projects.id));

  return fallback[0]?.id ?? null;
}

function slugifyProjectId(title: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 36);
  const rand = crypto.randomBytes(3).toString('hex');
  return `proj-${base || 'untitled'}-${rand}`;
}

export async function lockProjectLifecycle(db: AppDatabase): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext('fieldnotes:project-lifecycle'))`);
}

/**
 * Creates a clean blank research project starting on Stage 01 (`sources`)
 * with `ontologyColdStart: true` and activates it immediately.
 */
export async function createBlankProject(
  db: AppDatabase,
  input: { id?: string; title: string; description?: string },
): Promise<{ project: ProjectSummary; workspace: StudioState }> {
  const cleanTitle = (input.title ?? '').trim() || 'Untitled Research Project';
  const cleanDesc = (input.description ?? '').trim();
  const projectId = input.id?.trim() || slugifyProjectId(cleanTitle);
  const now = new Date();

  let insertedRow!: typeof schema.projects.$inferSelect;

  await db.transaction(async (tx) => {
    await lockProjectLifecycle(tx);
    await tx.update(schema.projects).set({ isActive: false });
    const [created] = await tx
      .insert(schema.projects)
      .values({
        id: projectId,
        title: cleanTitle,
        description: cleanDesc,
        caseDossierTitle: cleanTitle,
        isCase04Seed: false,
        isActive: true,
        activeStage: 'sources',
        activeLensId: null,
        ontologyColdStart: true,
        schemaVersion: 0,
        embeddingModelId: null,
        uiStateJson: {
          sourcesSubPage: 'curation',
          highlightedSliceId: null,
          sourceFilterId: null,
          curateModalityFilter: null,
          curateContentCategoryFilter: null,
          curateSignalFilterId: null,
          activeSliceTheme: 'all',
          activeThemeSlug: 'all',
          sourcesSidebarCollapsed: false,
          selectedGraphItemId: null,
          graphCanvasFilter: null,
          includeSuggestedInGraph: true,
          activeArtifactKind: 'framework',
          customSynthesisPrompt: '',
          dismissedNudgeIds: [],
          agentDrawerOpen: false,
          addSourceModalOpen: false,
          notice: '',
          seq: 1,
        },
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    insertedRow = created!;
  });

  const [project, workspace] = await Promise.all([
    buildProjectSummary(db, insertedRow),
    hydrateWorkspaceState(db, projectId),
  ]);

  return { project, workspace };
}

export async function activateProject(
  db: AppDatabase,
  projectId: string,
): Promise<{ activeProjectId: string; workspace: StudioState }> {
  await db.transaction(async (tx) => {
    await lockProjectLifecycle(tx);
    const [existing] = await tx
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId));
    if (!existing) throw new ProjectNotFoundError(projectId);

    await tx.update(schema.projects).set({ isActive: false });
    await tx
      .update(schema.projects)
      .set({ isActive: true, updatedAt: new Date() })
      .where(eq(schema.projects.id, projectId));
  });

  const workspace = await hydrateWorkspaceState(db, projectId);
  return { activeProjectId: projectId, workspace };
}

/**
 * Deletes `projectId` (cascading all relational/vector/KG rows and purging project blobs).
 * If zero projects remain, returns `activeProjectId: null` and `workspace: null`
 * without auto-creating a replacement blank project.
 */
export async function deleteProject(
  db: AppDatabase,
  blobStorage: BlobStorageAdapter,
  projectId: string,
): Promise<{ ok: true; activeProjectId: string | null; workspace: StudioState | null }> {
  return db.transaction(async (tx) => {
    await lockProjectLifecycle(tx);
    const [deleted] = await tx
      .delete(schema.projects)
      .where(eq(schema.projects.id, projectId))
      .returning({ id: schema.projects.id });
    if (!deleted) throw new ProjectNotFoundError(projectId);

    const [nextProject] = await tx
      .select({ id: schema.projects.id, isActive: schema.projects.isActive })
      .from(schema.projects)
      .orderBy(desc(schema.projects.isActive), desc(schema.projects.updatedAt), asc(schema.projects.id))
      .limit(1);

    let workspace: StudioState | null = null;
    let activeProjectId: string | null = null;
    if (nextProject) {
      activeProjectId = nextProject.id;
      if (!nextProject.isActive) {
        await tx
          .update(schema.projects)
          .set({ isActive: true, updatedAt: new Date() })
          .where(eq(schema.projects.id, activeProjectId));
      }
      workspace = await hydrateWorkspaceState(tx, activeProjectId);
    }

    // A failed or partial blob purge leaves the project ID available for retry.
    // Both storage adapters make deletion of already removed blobs idempotent.
    try {
      await blobStorage.deleteProjectBlobs(projectId);
    } catch (err) {
      if (err instanceof BlobDeletionError) throw err;
      throw new BlobDeletionError(projectId, { cause: err });
    }
    return {
      ok: true as const,
      activeProjectId,
      workspace,
    };
  });
}

/**
 * Exports a portable self-contained JSON backup bundle (`fieldnotes-project-export-v1`)
 * capturing all active sources, granular anchors, slices, themes, shared ontology pool,
 * lenses & memberships, canonical nodes, mentions, triples, governance overrides,
 * versioned artifacts, conversation history, and hydrated workspace snapshot.
 */
export async function exportProjectBundle(
  db: AppDatabase,
  projectId: string,
): Promise<ProjectExportBundle> {
  const projectRows = await db
    .select()
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId));

  const project = projectRows[0];
  if (!project) {
    throw new ProjectNotFoundError(projectId);
  }

  const [
    workspaceSnapshot,
    sourceRows,
    anchorRows,
    entityTypeRows,
    relationTypeRows,
    lensRows,
    membershipRows,
    nodeRows,
    tripleSliceRows,
    overrideRows,
    artifactRows,
  ] = await Promise.all([
    hydrateWorkspaceState(db, projectId),
    db
      .select()
      .from(schema.sources)
      .where(
        and(eq(schema.sources.projectId, projectId), eq(schema.sources.isStagedPreset, false)),
      )
      .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
    db
      .select()
      .from(schema.sourceAnchors)
      .where(eq(schema.sourceAnchors.projectId, projectId))
      .orderBy(asc(schema.sourceAnchors.sortOrder), asc(schema.sourceAnchors.id)),
    db
      .select()
      .from(schema.ontologyEntityTypes)
      .where(eq(schema.ontologyEntityTypes.projectId, projectId))
      .orderBy(asc(schema.ontologyEntityTypes.sortOrder), asc(schema.ontologyEntityTypes.id)),
    db
      .select()
      .from(schema.ontologyRelationTypes)
      .where(eq(schema.ontologyRelationTypes.projectId, projectId))
      .orderBy(asc(schema.ontologyRelationTypes.sortOrder), asc(schema.ontologyRelationTypes.id)),
    db
      .select()
      .from(schema.ontologyLenses)
      .where(eq(schema.ontologyLenses.projectId, projectId))
      .orderBy(asc(schema.ontologyLenses.sortOrder), asc(schema.ontologyLenses.id)),
    db
      .select()
      .from(schema.lensTypeMemberships)
      .where(eq(schema.lensTypeMemberships.projectId, projectId))
      .orderBy(asc(schema.lensTypeMemberships.sortOrder), asc(schema.lensTypeMemberships.id)),
    db
      .select()
      .from(schema.canonicalNodes)
      .where(eq(schema.canonicalNodes.projectId, projectId))
      .orderBy(asc(schema.canonicalNodes.createdAt), asc(schema.canonicalNodes.id)),
    db
      .select()
      .from(schema.tripleSlices)
      .where(eq(schema.tripleSlices.projectId, projectId))
      .orderBy(asc(schema.tripleSlices.sortOrder), asc(schema.tripleSlices.id)),
    db
      .select()
      .from(schema.userGraphOverrides)
      .where(eq(schema.userGraphOverrides.projectId, projectId))
      .orderBy(asc(schema.userGraphOverrides.createdAt), asc(schema.userGraphOverrides.id)),
    db
      .select()
      .from(schema.artifacts)
      .where(eq(schema.artifacts.projectId, projectId))
      .orderBy(
        asc(schema.artifacts.createdAt),
        asc(schema.artifacts.versionNo),
        asc(schema.artifacts.id),
      ),
  ]);

  const activeSourceIds = new Set(sourceRows.map((s) => s.id));
  const activeSliceIds = new Set(workspaceSnapshot.slices.map((sl) => sl.id));
  const activeTripleIds = new Set(workspaceSnapshot.relations.map((r) => r.id));

  const { entityPool, relationPool, lenses } = projectOntologyLenses(
    entityTypeRows,
    relationTypeRows,
    lensRows,
    membershipRows,
  );

  const blobKeyBySourceId = new Map(sourceRows.map((s) => [s.id, s.blobKey]));

  return {
    formatVersion: 'fieldnotes-project-export-v1',
    version: '1.0',
    exportedAt: new Date().toISOString(),
    project: {
      id: project.id,
      title: project.title,
      description: project.description,
      caseDossierTitle: project.caseDossierTitle,
      isCase04Seed: project.isCase04Seed,
      activeStage: normalizeWorkspaceStage(project.activeStage, project.uiStateJson),
      activeLensId: project.activeLensId,
      ontologyColdStart: project.ontologyColdStart,
      schemaVersion: project.schemaVersion,
      embeddingModelId: project.embeddingModelId,
      uiState:
        project.uiStateJson &&
        typeof project.uiStateJson === 'object' &&
        !Array.isArray(project.uiStateJson)
          ? { ...project.uiStateJson }
          : {},
      createdAt: project.createdAt.toISOString(),
      updatedAt: project.updatedAt.toISOString(),
    },
    themes: workspaceSnapshot.projectThemes ?? [],
    sources: workspaceSnapshot.sources.map((src) => ({
      ...src,
      blobKey: blobKeyBySourceId.get(src.id) ?? null,
    })),
    sourceAnchors: anchorRows
      .filter((anc) => activeSourceIds.has(anc.sourceId))
      .map((anc) => ({
        id: anc.id,
        sourceId: anc.sourceId,
        anchorKind: anc.anchorKind,
        pageNo: anc.pageNo ?? null,
        locator: anc.locator,
        startSec: anc.startSec ?? null,
        endSec: anc.endSec ?? null,
        bbox: anc.bboxJson ?? null,
        speaker: anc.speaker ?? null,
        rawText: anc.rawText,
        structuredPayload: anc.structuredPayloadJson ?? null,
        sortOrder: anc.sortOrder,
      })),
    slices: workspaceSnapshot.slices,
    ontologyPool: {
      entityTypes: entityPool,
      relationTypes: relationPool,
      lenses,
      memberships: membershipRows.map((m) => ({
        id: m.id,
        lensId: m.lensId,
        memberKind: m.memberKind,
        entityTypeId: m.entityTypeId ?? null,
        relationTypeId: m.relationTypeId ?? null,
        overrideName: m.overrideName ?? null,
        overrideLabel: m.overrideLabel ?? null,
        overrideDescription: m.overrideDescription ?? null,
        overrideExamples: m.overrideExamples ?? null,
        sortOrder: m.sortOrder,
      })),
    },
    knowledgeGraph: {
      canonicalNodes: nodeRows.map((n) => ({
        id: n.id,
        canonicalName: n.canonicalName,
        aliases: [...(n.aliases ?? [])],
        primaryTypeId: n.primaryTypeId,
        description: n.description,
        layoutX: n.layoutX,
        layoutY: n.layoutY,
        mergedIntoId: n.mergedIntoId ?? null,
      })),
      mentions: workspaceSnapshot.mentions,
      relations: workspaceSnapshot.relations,
      tripleSlices: tripleSliceRows
        .filter((ts) => activeTripleIds.has(ts.tripleId) && activeSliceIds.has(ts.sliceId))
        .map((ts) => ({
          id: ts.id,
          tripleId: ts.tripleId,
          sliceId: ts.sliceId,
          sourceId: ts.sourceId,
          sortOrder: ts.sortOrder,
        })),
      overrides: overrideRows.map((ov) => ({
        id: ov.id,
        overrideKind: ov.overrideKind,
        targetNodeId: ov.targetNodeId ?? null,
        mergedIntoNodeId: ov.mergedIntoNodeId ?? null,
        targetEdgeId: ov.targetEdgeId ?? null,
        fromNodeId: ov.fromNodeId ?? null,
        relationTypeId: ov.relationTypeId ?? null,
        toNodeId: ov.toNodeId ?? null,
        payload: ov.payloadJson ?? {},
        reason: ov.reason,
        active: ov.active,
        createdAt: ov.createdAt.toISOString(),
      })),
    },
    artifacts: artifactRows.map((a) => ({
      ...hydrateArtifactFromRow(a),
      markdownContent: a.markdownContent,
      createdAt: a.createdAt.toISOString(),
    })),
    agentMessages: workspaceSnapshot.agentMessages,
    workspaceSnapshot,
    workspace: workspaceSnapshot,
  };
}
