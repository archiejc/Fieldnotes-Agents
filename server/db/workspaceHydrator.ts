import crypto from 'node:crypto';
import path from 'node:path';
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import {
  CASE_04_PROJECT_ID,
  STAGED_PRESET_SOURCES,
  normalizeWorkspaceStage,
  type AgentActionChip,
  type AgentMessage,
  type ArtifactKind,
  type CanonicalNodeMeta,
  type DataSlice,
  type DeliverableKind,
  type EdgeNature,
  type EntityColorKey,
  type EntityMention,
  type EvidenceGapAction,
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
  type SourceAnchorKind,
  type SourceModality,
  type TextSegment,
  type TrustTier,
  type VerificationStatus,
  type VideoKeyframe,
} from '../../src/domain/data';
import type {
  ImportProjectMode,
  ImportProjectResponse,
  ImportProjectSummary,
  MissingBlobSourceInfo,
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

export class ProjectBundleValidationError extends Error {
  public readonly statusCode = 400;
  public readonly code = 'BAD_REQUEST';
  public readonly fieldPath?: string;

  constructor(message: string, fieldPath?: string) {
    super(message);
    this.name = 'ProjectBundleValidationError';
    if (fieldPath !== undefined) {
      this.fieldPath = fieldPath;
    }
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
  missingBlobSourceIds?: ReadonlySet<string>,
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

  const rowHasBlob = Boolean(row.hasBlob || row.blobKey);
  const hasBackedBlob = Boolean(rowHasBlob || row.mediaUrl);
  const missingOriginalBlob = Boolean(!rowHasBlob && missingBlobSourceIds?.has(row.id));
  const resolvedMediaUrl = hasBackedBlob
    ? row.mediaUrl ?? `/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(row.id)}/media`
    : undefined;

  const source: ProjectSource = {
    id: row.id,
    title: row.title,
    filename: row.filename,
    modality: row.modality,
    included: row.included,
    hasBlob: rowHasBlob,
    missingOriginalBlob,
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
          mediaUrl: resolvedMediaUrl,
          mimeType: row.mimeType,
          ...(row.blobKey ? { blobKey: row.blobKey } : {}),
        }
      : missingOriginalBlob && row.mimeType
        ? { mimeType: row.mimeType }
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

  const missingBlobSourceIds = new Set<string>(
    Array.isArray(project.uiStateJson?.missingBlobSourceIds)
      ? project.uiStateJson.missingBlobSourceIds
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean)
      : [],
  );

  const sources: ProjectSource[] = sourceRows.map((row) =>
    hydrateSourceFromRow(
      projectId,
      row,
      anchorsBySourceId.get(row.id) ?? [],
      missingBlobSourceIds,
    ),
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
    ownerUid: project.ownerUid ?? null,
    ownerEmail: project.ownerEmail ?? null,
    visibility: project.visibility === 'team' ? 'team' : 'private',
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
  };
}

export async function listProjects(
  db: AppDatabase,
  scope?: { uid: string } | null,
): Promise<ProjectSummary[]> {
  const baseQuery = db.select().from(schema.projects);
  const rows = scope?.uid
    ? await baseQuery
        .where(or(eq(schema.projects.visibility, 'team'), eq(schema.projects.ownerUid, scope.uid)))
        .orderBy(desc(schema.projects.isCase04Seed), desc(schema.projects.updatedAt), asc(schema.projects.id))
    : await baseQuery.orderBy(
        desc(schema.projects.isCase04Seed),
        desc(schema.projects.updatedAt),
        asc(schema.projects.id),
      );

  return Promise.all(rows.map((row) => buildProjectSummary(db, row)));
}

export async function updateProjectVisibility(
  db: AppDatabase,
  projectId: string,
  visibility: 'private' | 'team',
): Promise<ProjectSummary> {
  const [updated] = await db
    .update(schema.projects)
    .set({ visibility, updatedAt: new Date() })
    .where(eq(schema.projects.id, projectId))
    .returning();
  if (!updated) {
    throw new ProjectNotFoundError(projectId);
  }
  return buildProjectSummary(db, updated);
}

const activeProjectIdCache = new WeakMap<AppDatabase, string>();
const activeProjectIdEpoch = new WeakMap<AppDatabase, number>();
const activeProjectMutationsInFlight = new WeakMap<AppDatabase, number>();
const latestCommittedProjectSeq = new WeakMap<AppDatabase, number>();
let nextProjectCommitSeq = 0;

function bumpActiveProjectEpoch(db: AppDatabase): number {
  const next = (activeProjectIdEpoch.get(db) ?? 0) + 1;
  activeProjectIdEpoch.set(db, next);
  return next;
}

export function invalidateActiveProjectIdCache(db: AppDatabase): void {
  bumpActiveProjectEpoch(db);
  activeProjectIdCache.delete(db);
}

export function setCachedActiveProjectId(
  db: AppDatabase,
  _projectId: string | null,
): void {
  invalidateActiveProjectIdCache(db);
}

function beginActiveProjectMutation(db: AppDatabase): void {
  activeProjectMutationsInFlight.set(
    db,
    (activeProjectMutationsInFlight.get(db) ?? 0) + 1,
  );
  invalidateActiveProjectIdCache(db);
}

function endActiveProjectMutationSuccess(
  db: AppDatabase,
  _activeProjectId: string | null,
  commitSeq: number,
  _shouldCache = true,
): void {
  const remaining = Math.max(
    0,
    (activeProjectMutationsInFlight.get(db) ?? 1) - 1,
  );
  activeProjectMutationsInFlight.set(db, remaining);
  const prevSeq = latestCommittedProjectSeq.get(db) ?? 0;
  if (commitSeq >= prevSeq) {
    latestCommittedProjectSeq.set(db, commitSeq);
  }
  invalidateActiveProjectIdCache(db);
}

function endActiveProjectMutationFailure(db: AppDatabase): void {
  const remaining = Math.max(
    0,
    (activeProjectMutationsInFlight.get(db) ?? 1) - 1,
  );
  activeProjectMutationsInFlight.set(db, remaining);
  invalidateActiveProjectIdCache(db);
}

export async function getActiveProjectId(db: AppDatabase): Promise<string | null> {
  const inFlight = activeProjectMutationsInFlight.get(db) ?? 0;
  if (inFlight === 0) {
    const cached = activeProjectIdCache.get(db);
    if (cached !== undefined) {
      return cached;
    }
  }

  const readEpoch = activeProjectIdEpoch.get(db) ?? 0;
  const activeRows = await db
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .where(eq(schema.projects.isActive, true));

  if (activeRows.length > 0) {
    const activeId = activeRows[0]!.id;
    if (
      (activeProjectMutationsInFlight.get(db) ?? 0) === 0 &&
      (activeProjectIdEpoch.get(db) ?? 0) === readEpoch
    ) {
      activeProjectIdCache.set(db, activeId);
    }
    return activeId;
  }

  const fallback = await db
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .orderBy(desc(schema.projects.updatedAt), asc(schema.projects.id))
    .limit(1);

  const fallbackId = fallback[0]?.id ?? null;
  if (
    fallbackId &&
    (activeProjectMutationsInFlight.get(db) ?? 0) === 0 &&
    (activeProjectIdEpoch.get(db) ?? 0) === readEpoch
  ) {
    activeProjectIdCache.set(db, fallbackId);
  }
  return fallbackId;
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
  input: {
    id?: string;
    title: string;
    description?: string;
    ownerUid?: string | null;
    ownerEmail?: string | null;
    visibility?: 'private' | 'team';
  },
): Promise<{ project: ProjectSummary; workspace: StudioState }> {
  const cleanTitle = (input.title ?? '').trim() || 'Untitled Research Project';
  const cleanDesc = (input.description ?? '').trim();
  const projectId = input.id?.trim() || slugifyProjectId(cleanTitle);
  const now = new Date();

  let insertedRow!: typeof schema.projects.$inferSelect;

  beginActiveProjectMutation(db);
  try {
    const commitSeq = await db.transaction(async (tx) => {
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
          ownerUid: input.ownerUid ?? null,
          ownerEmail: input.ownerEmail ?? null,
          visibility: input.visibility === 'team' ? 'team' : 'private',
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
      nextProjectCommitSeq += 1;
      return nextProjectCommitSeq;
    });
    endActiveProjectMutationSuccess(db, projectId, commitSeq);
  } catch (err) {
    endActiveProjectMutationFailure(db);
    throw err;
  }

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
  beginActiveProjectMutation(db);
  try {
    const commitSeq = await db.transaction(async (tx) => {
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
      nextProjectCommitSeq += 1;
      return nextProjectCommitSeq;
    });
    endActiveProjectMutationSuccess(db, projectId, commitSeq);
  } catch (err) {
    endActiveProjectMutationFailure(db);
    throw err;
  }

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
  beginActiveProjectMutation(db);
  try {
    const result = await db.transaction(async (tx) => {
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
      nextProjectCommitSeq += 1;
      return {
        ok: true as const,
        activeProjectId,
        workspace,
        commitSeq: nextProjectCommitSeq,
      };
    });
    endActiveProjectMutationSuccess(db, result.activeProjectId, result.commitSeq);
    return {
      ok: result.ok,
      activeProjectId: result.activeProjectId,
      workspace: result.workspace,
    };
  } catch (err) {
    endActiveProjectMutationFailure(db);
    throw err;
  }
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
      hasBlob: Boolean(src.hasBlob),
      missingOriginalBlob: Boolean(src.missingOriginalBlob),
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
  };
}

export interface ImportProjectBundleOptions {
  mode?: ImportProjectMode;
  targetProjectId?: string;
  title?: string;
  activate?: boolean;
  ownerUid?: string | null;
  ownerEmail?: string | null;
  visibility?: 'private' | 'team';
}

const VALID_BUNDLE_MODALITIES: ReadonlySet<string> = new Set([
  'document',
  'audio',
  'image',
  'video',
]);

const VALID_ENTITY_COLOR_KEYS: ReadonlySet<string> = new Set([
  'teal',
  'lapis',
  'amber',
  'crimson',
  'forest',
  'plum',
]);

const VALID_ARTIFACT_KINDS: ReadonlySet<string> = new Set([
  'framework',
  'design',
  'contradictions',
  'timeline',
  'custom',
]);

const VALID_ANCHOR_KINDS: ReadonlySet<string> = new Set([
  'paragraph',
  'heading',
  'table',
  'formula',
  'footnote',
  'figure',
  'speaker_turn',
  'audio_segment',
  'audio_event',
  'image_region',
  'video_keyframe',
  'raw_text',
]);

const VALID_VERIFICATION_STATUSES: ReadonlySet<string> = new Set([
  'verified',
  'suggested',
  'rejected',
]);

const VALID_TRUST_TIERS: ReadonlySet<string> = new Set(['routine', 'high_stakes']);
const VALID_EDGE_NATURES: ReadonlySet<string> = new Set([
  'observed',
  'hypothesis',
  'tension',
]);
const VALID_OVERRIDE_KINDS: ReadonlySet<string> = new Set([
  'merge_node',
  'rename_node',
  'retype_node',
  'delete_node',
  'delete_edge',
  'set_edge_nature',
  'add_edge',
]);

const STALE_PROJECT_MEDIA_URL_RE = /^\/?api\/projects\/[^/]+\/(?:blobs|sources)\//i;

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isStaleProjectMediaUrl(val: unknown): boolean {
  return typeof val === 'string' && STALE_PROJECT_MEDIA_URL_RE.test(val.trim());
}

function failBundleValidation(message: string, fieldPath?: string): never {
  throw new ProjectBundleValidationError(message, fieldPath);
}

function requireNonEmptyStr(val: unknown, label: string, fieldPath = label): string {
  if (typeof val !== 'string' || !val.trim()) {
    throw new ProjectBundleValidationError(
      `Invalid or missing "${label}" in project backup bundle.`,
      fieldPath,
    );
  }
  return val.trim();
}

function assertFiniteNumber(val: unknown, fieldPath: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    failBundleValidation(`Backup bundle "${fieldPath}" must be a finite number.`, fieldPath);
  }
  return val;
}

interface LensResolutionEntry {
  id: string;
  slug: string;
  entityTypes?: Array<{ id: string }>;
  relationTypes?: Array<{ id: string }>;
}

interface MembershipResolutionInput {
  lensId: string;
  memberKind: 'entity' | 'relation';
  entityTypeId?: string | null;
  relationTypeId?: string | null;
}

function resolveBundleMembershipLenses(
  lenses: ReadonlyArray<LensResolutionEntry>,
  memberships: ReadonlyArray<MembershipResolutionInput>,
): Map<string, string> {
  const lensSlugSet = new Set(lenses.map((l) => l.slug));
  const lensOldIdToSlug = new Map<string, string>();
  for (const l of lenses) {
    if (l.id) {
      lensOldIdToSlug.set(l.id, l.slug);
    }
  }
  const sortedSlugsDesc = [...lenses].sort((a, b) => b.slug.length - a.slug.length);

  const membershipsByRawLensId = new Map<string, MembershipResolutionInput[]>();
  for (const m of memberships) {
    const list = membershipsByRawLensId.get(m.lensId);
    if (list) {
      list.push(m);
    } else {
      membershipsByRawLensId.set(m.lensId, [m]);
    }
  }

  const resolvedSlugByRawLensId = new Map<string, string>();
  const claimedSlugs = new Set<string>();

  // Pass A: exact ID, exact slug, or longest `-${slug}` suffix match
  for (const rawLensId of membershipsByRawLensId.keys()) {
    const directSlug =
      lensOldIdToSlug.get(rawLensId) ?? (lensSlugSet.has(rawLensId) ? rawLensId : undefined);
    if (directSlug) {
      resolvedSlugByRawLensId.set(rawLensId, directSlug);
      claimedSlugs.add(directSlug);
      continue;
    }
    const suffixMatch = sortedSlugsDesc.find((entry) => rawLensId.endsWith(`-${entry.slug}`));
    if (suffixMatch) {
      resolvedSlugByRawLensId.set(rawLensId, suffixMatch.slug);
      claimedSlugs.add(suffixMatch.slug);
    }
  }

  // Pass B: fallback structural signature matching for arbitrary opaque lens PKs (e.g. LENS-xyz)
  for (const [rawLensId, group] of membershipsByRawLensId.entries()) {
    if (resolvedSlugByRawLensId.has(rawLensId)) continue;
    const entIds = new Set(
      group
        .filter((m) => m.memberKind === 'entity' && typeof m.entityTypeId === 'string' && m.entityTypeId)
        .map((m) => m.entityTypeId!),
    );
    const relIds = new Set(
      group
        .filter(
          (m) => m.memberKind === 'relation' && typeof m.relationTypeId === 'string' && m.relationTypeId,
        )
        .map((m) => m.relationTypeId!),
    );
    let bestCandidate: { slug: string; score: number } | null = null;
    for (const entry of lenses) {
      if (claimedSlugs.has(entry.slug)) continue;
      const lensEntIds = new Set((entry.entityTypes ?? []).map((e) => e.id));
      const lensRelIds = new Set((entry.relationTypes ?? []).map((r) => r.id));
      let score = 0;
      for (const eid of entIds) {
        score += lensEntIds.has(eid) ? 2 : -1;
      }
      for (const rid of relIds) {
        score += lensRelIds.has(rid) ? 2 : -1;
      }
      if (entIds.size === lensEntIds.size && relIds.size === lensRelIds.size) {
        score += 5;
      }
      if (!bestCandidate || score > bestCandidate.score) {
        bestCandidate = { slug: entry.slug, score };
      }
    }
    if (bestCandidate) {
      resolvedSlugByRawLensId.set(rawLensId, bestCandidate.slug);
      claimedSlugs.add(bestCandidate.slug);
    }
  }

  return resolvedSlugByRawLensId;
}

function validateAndNormalizeBundle(raw: unknown): ProjectExportBundle {
  if (!isPlainRecord(raw)) {
    failBundleValidation(
      'Backup payload must be a JSON object matching fieldnotes-project-export-v1.',
    );
  }
  if (raw.formatVersion !== 'fieldnotes-project-export-v1') {
    failBundleValidation(
      'Unsupported or missing backup formatVersion. Expected "fieldnotes-project-export-v1".',
      'formatVersion',
    );
  }
  if (!isPlainRecord(raw.project)) {
    failBundleValidation('Backup bundle is missing a valid "project" object.', 'project');
  }
  const projectTitle = requireNonEmptyStr(raw.project.title, 'project.title', 'project.title');
  if (
    raw.project.uiState !== undefined &&
    raw.project.uiState !== null &&
    !isPlainRecord(raw.project.uiState)
  ) {
    failBundleValidation('Backup bundle "project.uiState" must be an object.', 'project.uiState');
  }
  if (
    raw.project.activeLensId !== undefined &&
    raw.project.activeLensId !== null &&
    typeof raw.project.activeLensId !== 'string'
  ) {
    failBundleValidation(
      'Backup bundle "project.activeLensId" must be a string.',
      'project.activeLensId',
    );
  }

  // 1. Validate & normalize sources
  if (!Array.isArray(raw.sources)) {
    failBundleValidation('Backup bundle "sources" must be an array.', 'sources');
  }
  const sourceIdSet = new Set<string>();
  const normalizedSources: ProjectExportBundle['sources'] = [];
  for (let i = 0; i < raw.sources.length; i++) {
    const src = raw.sources[i];
    if (!isPlainRecord(src)) {
      failBundleValidation(`Backup bundle "sources[${i}]" must be an object.`, `sources[${i}]`);
    }
    const id = requireNonEmptyStr(src.id, `sources[${i}].id`, `sources[${i}].id`);
    if (sourceIdSet.has(id)) {
      failBundleValidation(`Duplicate source id "${id}" in backup bundle.`, `sources[${i}].id`);
    }
    sourceIdSet.add(id);
    if (typeof src.title !== 'string') {
      failBundleValidation(
        `Backup bundle "sources[${i}].title" must be a string.`,
        `sources[${i}].title`,
      );
    }
    if (typeof src.modality !== 'string' || !VALID_BUNDLE_MODALITIES.has(src.modality)) {
      failBundleValidation(
        `Backup bundle "sources[${i}].modality" is invalid.`,
        `sources[${i}].modality`,
      );
    }
    if (src.filename !== undefined && typeof src.filename !== 'string') {
      failBundleValidation(
        `Backup bundle "sources[${i}].filename" must be a string.`,
        `sources[${i}].filename`,
      );
    }

    let normalizedSegments: TextSegment[] | undefined;
    if (src.segments !== undefined) {
      if (!Array.isArray(src.segments)) {
        failBundleValidation(
          `Backup bundle "sources[${i}].segments" must be an array.`,
          `sources[${i}].segments`,
        );
      }
      normalizedSegments = [];
      for (let j = 0; j < src.segments.length; j++) {
        const seg = src.segments[j];
        if (!isPlainRecord(seg)) {
          failBundleValidation(
            `Backup bundle "sources[${i}].segments[${j}]" must be an object.`,
            `sources[${i}].segments[${j}]`,
          );
        }
        if (seg.id !== undefined && typeof seg.id !== 'string') {
          failBundleValidation(
            `Backup bundle "sources[${i}].segments[${j}].id" must be a string.`,
            `sources[${i}].segments[${j}].id`,
          );
        }
        if (seg.text !== undefined && typeof seg.text !== 'string') {
          failBundleValidation(
            `Backup bundle "sources[${i}].segments[${j}].text" must be a string.`,
            `sources[${i}].segments[${j}].text`,
          );
        }
        if (seg.locator !== undefined && typeof seg.locator !== 'string') {
          failBundleValidation(
            `Backup bundle "sources[${i}].segments[${j}].locator" must be a string.`,
            `sources[${i}].segments[${j}].locator`,
          );
        }
        if (seg.speaker !== undefined && typeof seg.speaker !== 'string') {
          failBundleValidation(
            `Backup bundle "sources[${i}].segments[${j}].speaker" must be a string.`,
            `sources[${i}].segments[${j}].speaker`,
          );
        }
        if (seg.startTimeSec !== undefined && seg.startTimeSec !== null) {
          assertFiniteNumber(seg.startTimeSec, `sources[${i}].segments[${j}].startTimeSec`);
        }
        if (seg.endTimeSec !== undefined && seg.endTimeSec !== null) {
          assertFiniteNumber(seg.endTimeSec, `sources[${i}].segments[${j}].endTimeSec`);
        }
        normalizedSegments.push({
          ...(seg as unknown as TextSegment),
          ...(typeof seg.id === 'string' && seg.id.trim() ? { id: seg.id.trim() } : {}),
        });
      }
    }

    let normalizedRegions: ImageRegion[] | undefined;
    if (src.regions !== undefined) {
      if (!Array.isArray(src.regions)) {
        failBundleValidation(
          `Backup bundle "sources[${i}].regions" must be an array.`,
          `sources[${i}].regions`,
        );
      }
      normalizedRegions = [];
      for (let j = 0; j < src.regions.length; j++) {
        const reg = src.regions[j];
        if (!isPlainRecord(reg)) {
          failBundleValidation(
            `Backup bundle "sources[${i}].regions[${j}]" must be an object.`,
            `sources[${i}].regions[${j}]`,
          );
        }
        if (reg.id !== undefined && typeof reg.id !== 'string') {
          failBundleValidation(
            `Backup bundle "sources[${i}].regions[${j}].id" must be a string.`,
            `sources[${i}].regions[${j}].id`,
          );
        }
        normalizedRegions.push({
          ...(reg as unknown as ImageRegion),
          ...(typeof reg.id === 'string' && reg.id.trim() ? { id: reg.id.trim() } : {}),
        });
      }
    }

    let normalizedKeyframes: VideoKeyframe[] | undefined;
    if (src.keyframes !== undefined) {
      if (!Array.isArray(src.keyframes)) {
        failBundleValidation(
          `Backup bundle "sources[${i}].keyframes" must be an array.`,
          `sources[${i}].keyframes`,
        );
      }
      normalizedKeyframes = [];
      for (let j = 0; j < src.keyframes.length; j++) {
        const kf = src.keyframes[j];
        if (!isPlainRecord(kf)) {
          failBundleValidation(
            `Backup bundle "sources[${i}].keyframes[${j}]" must be an object.`,
            `sources[${i}].keyframes[${j}]`,
          );
        }
        if (kf.id !== undefined && typeof kf.id !== 'string') {
          failBundleValidation(
            `Backup bundle "sources[${i}].keyframes[${j}].id" must be a string.`,
            `sources[${i}].keyframes[${j}].id`,
          );
        }
        normalizedKeyframes.push({
          ...(kf as unknown as VideoKeyframe),
          ...(typeof kf.id === 'string' && kf.id.trim() ? { id: kf.id.trim() } : {}),
        });
      }
    }

    if (src.waveform !== undefined && src.waveform !== null) {
      if (!Array.isArray(src.waveform)) {
        failBundleValidation(
          `Backup bundle "sources[${i}].waveform" must be an array.`,
          `sources[${i}].waveform`,
        );
      }
      for (let j = 0; j < src.waveform.length; j++) {
        assertFiniteNumber(src.waveform[j], `sources[${i}].waveform[${j}]`);
      }
    }

    normalizedSources.push({
      ...(src as unknown as ProjectExportBundle['sources'][number]),
      id,
      ...(normalizedSegments !== undefined ? { segments: normalizedSegments } : {}),
      ...(normalizedRegions !== undefined ? { regions: normalizedRegions } : {}),
      ...(normalizedKeyframes !== undefined ? { keyframes: normalizedKeyframes } : {}),
    });
  }

  // 2. Validate & normalize sourceAnchors
  if (raw.sourceAnchors !== undefined && !Array.isArray(raw.sourceAnchors)) {
    failBundleValidation('Backup bundle "sourceAnchors" must be an array.', 'sourceAnchors');
  }
  const rawAnchors = Array.isArray(raw.sourceAnchors) ? raw.sourceAnchors : [];
  const anchorIdSet = new Set<string>();
  const normalizedSourceAnchors: ProjectExportBundle['sourceAnchors'] = [];
  for (let i = 0; i < rawAnchors.length; i++) {
    const anc = rawAnchors[i];
    if (!isPlainRecord(anc)) {
      failBundleValidation(
        `Backup bundle "sourceAnchors[${i}]" must be an object.`,
        `sourceAnchors[${i}]`,
      );
    }
    const id = requireNonEmptyStr(anc.id, `sourceAnchors[${i}].id`, `sourceAnchors[${i}].id`);
    if (anchorIdSet.has(id)) {
      failBundleValidation(
        `Duplicate sourceAnchor id "${id}" in backup bundle.`,
        `sourceAnchors[${i}].id`,
      );
    }
    anchorIdSet.add(id);
    const sourceId = requireNonEmptyStr(
      anc.sourceId,
      `sourceAnchors[${i}].sourceId`,
      `sourceAnchors[${i}].sourceId`,
    );
    if (!sourceIdSet.has(sourceId)) {
      failBundleValidation(
        `Backup bundle "sourceAnchors[${i}]" references unknown sourceId "${sourceId}".`,
        `sourceAnchors[${i}].sourceId`,
      );
    }
    if (
      anc.anchorKind !== undefined &&
      anc.anchorKind !== null &&
      (typeof anc.anchorKind !== 'string' || !VALID_ANCHOR_KINDS.has(anc.anchorKind))
    ) {
      failBundleValidation(
        `Backup bundle "sourceAnchors[${i}].anchorKind" is invalid.`,
        `sourceAnchors[${i}].anchorKind`,
      );
    }
    if (anc.locator !== undefined && anc.locator !== null && typeof anc.locator !== 'string') {
      failBundleValidation(
        `Backup bundle "sourceAnchors[${i}].locator" must be a string.`,
        `sourceAnchors[${i}].locator`,
      );
    }
    if (anc.rawText !== undefined && anc.rawText !== null && typeof anc.rawText !== 'string') {
      failBundleValidation(
        `Backup bundle "sourceAnchors[${i}].rawText" must be a string.`,
        `sourceAnchors[${i}].rawText`,
      );
    }
    if (anc.bbox !== undefined && anc.bbox !== null) {
      if (!isPlainRecord(anc.bbox)) {
        failBundleValidation(
          `Backup bundle "sourceAnchors[${i}].bbox" must be an object.`,
          `sourceAnchors[${i}].bbox`,
        );
      }
      for (const coord of ['x', 'y', 'w', 'h'] as const) {
        if (anc.bbox[coord] !== undefined) {
          assertFiniteNumber(anc.bbox[coord], `sourceAnchors[${i}].bbox.${coord}`);
        }
      }
    }
    if (
      anc.structuredPayload !== undefined &&
      anc.structuredPayload !== null &&
      !isPlainRecord(anc.structuredPayload)
    ) {
      failBundleValidation(
        `Backup bundle "sourceAnchors[${i}].structuredPayload" must be an object.`,
        `sourceAnchors[${i}].structuredPayload`,
      );
    }
    normalizedSourceAnchors.push({
      ...(anc as unknown as ProjectExportBundle['sourceAnchors'][number]),
      id,
      sourceId,
    });
  }

  // 3. Validate & normalize themes
  if (raw.themes !== undefined && !Array.isArray(raw.themes)) {
    failBundleValidation('Backup bundle "themes" must be an array.', 'themes');
  }
  const rawThemes = Array.isArray(raw.themes) ? raw.themes : [];
  const themeIdSet = new Set<string>();
  const themeSlugSet = new Set<string>();
  const normalizedThemes: ProjectThemeItem[] = [];
  for (let i = 0; i < rawThemes.length; i++) {
    const theme = rawThemes[i];
    if (!isPlainRecord(theme)) {
      failBundleValidation(`Backup bundle "themes[${i}]" must be an object.`, `themes[${i}]`);
    }
    const id = requireNonEmptyStr(theme.id, `themes[${i}].id`, `themes[${i}].id`);
    if (themeIdSet.has(id)) {
      failBundleValidation(`Duplicate theme id "${id}" in backup bundle.`, `themes[${i}].id`);
    }
    themeIdSet.add(id);
    if (theme.slug !== undefined && theme.slug !== null && typeof theme.slug !== 'string') {
      failBundleValidation(
        `Backup bundle "themes[${i}].slug" must be a string.`,
        `themes[${i}].slug`,
      );
    }
    const slug = (
      (theme.slug as string | null | undefined) ?? id
    ).trim();
    if (!slug) {
      failBundleValidation(
        `Invalid or missing "themes[${i}].slug" in project backup bundle.`,
        `themes[${i}].slug`,
      );
    }
    if (themeSlugSet.has(slug)) {
      failBundleValidation(
        `Duplicate theme slug "${slug}" in backup bundle.`,
        `themes[${i}].slug`,
      );
    }
    themeSlugSet.add(slug);
    normalizedThemes.push({
      ...(theme as unknown as ProjectThemeItem),
      id,
      slug,
    });
  }

  // 4. Validate & normalize slices
  if (!Array.isArray(raw.slices)) {
    failBundleValidation('Backup bundle "slices" must be an array.', 'slices');
  }
  const sliceIdSet = new Set<string>();
  const normalizedSlices: DataSlice[] = [];
  for (let i = 0; i < raw.slices.length; i++) {
    const sl = raw.slices[i];
    if (!isPlainRecord(sl)) {
      failBundleValidation(`Backup bundle "slices[${i}]" must be an object.`, `slices[${i}]`);
    }
    const id = requireNonEmptyStr(sl.id, `slices[${i}].id`, `slices[${i}].id`);
    if (sliceIdSet.has(id)) {
      failBundleValidation(`Duplicate slice id "${id}" in backup bundle.`, `slices[${i}].id`);
    }
    sliceIdSet.add(id);
    const sourceId = requireNonEmptyStr(
      sl.sourceId,
      `slices[${i}].sourceId`,
      `slices[${i}].sourceId`,
    );
    if (!sourceIdSet.has(sourceId)) {
      failBundleValidation(
        `Backup bundle "slices[${i}]" references unknown sourceId "${sourceId}".`,
        `slices[${i}].sourceId`,
      );
    }
    if (sl.anchorId !== undefined && sl.anchorId !== null && typeof sl.anchorId !== 'string') {
      failBundleValidation(
        `Backup bundle "slices[${i}].anchorId" must be a string.`,
        `slices[${i}].anchorId`,
      );
    }
    if (sl.fields !== undefined) {
      if (!Array.isArray(sl.fields)) {
        failBundleValidation(
          `Backup bundle "slices[${i}].fields" must be an array.`,
          `slices[${i}].fields`,
        );
      }
      for (let j = 0; j < sl.fields.length; j++) {
        if (!isPlainRecord(sl.fields[j])) {
          failBundleValidation(
            `Backup bundle "slices[${i}].fields[${j}]" must be an object.`,
            `slices[${i}].fields[${j}]`,
          );
        }
      }
    }
    if (sl.signals !== undefined) {
      if (!Array.isArray(sl.signals)) {
        failBundleValidation(
          `Backup bundle "slices[${i}].signals" must be an array.`,
          `slices[${i}].signals`,
        );
      }
      for (let j = 0; j < sl.signals.length; j++) {
        if (typeof sl.signals[j] !== 'string') {
          failBundleValidation(
            `Backup bundle "slices[${i}].signals[${j}]" must be a string.`,
            `slices[${i}].signals[${j}]`,
          );
        }
      }
    }
    if (sl.themes !== undefined) {
      if (!Array.isArray(sl.themes)) {
        failBundleValidation(
          `Backup bundle "slices[${i}].themes" must be an array.`,
          `slices[${i}].themes`,
        );
      }
      for (let j = 0; j < sl.themes.length; j++) {
        if (typeof sl.themes[j] !== 'string') {
          failBundleValidation(
            `Backup bundle "slices[${i}].themes[${j}]" must be a string.`,
            `slices[${i}].themes[${j}]`,
          );
        }
      }
    }
    if (sl.audioRangeSec !== undefined && sl.audioRangeSec !== null) {
      if (
        !Array.isArray(sl.audioRangeSec) ||
        sl.audioRangeSec.length !== 2 ||
        typeof sl.audioRangeSec[0] !== 'number' ||
        !Number.isFinite(sl.audioRangeSec[0]) ||
        typeof sl.audioRangeSec[1] !== 'number' ||
        !Number.isFinite(sl.audioRangeSec[1])
      ) {
        failBundleValidation(
          `Backup bundle "slices[${i}].audioRangeSec" must be a 2-number array.`,
          `slices[${i}].audioRangeSec`,
        );
      }
    }
    if (sl.videoRangeSec !== undefined && sl.videoRangeSec !== null) {
      if (
        !Array.isArray(sl.videoRangeSec) ||
        sl.videoRangeSec.length !== 2 ||
        typeof sl.videoRangeSec[0] !== 'number' ||
        !Number.isFinite(sl.videoRangeSec[0]) ||
        typeof sl.videoRangeSec[1] !== 'number' ||
        !Number.isFinite(sl.videoRangeSec[1])
      ) {
        failBundleValidation(
          `Backup bundle "slices[${i}].videoRangeSec" must be a 2-number array.`,
          `slices[${i}].videoRangeSec`,
        );
      }
    }
    normalizedSlices.push({
      ...(sl as unknown as DataSlice),
      id,
      sourceId,
      ...(typeof sl.anchorId === 'string' ? { anchorId: sl.anchorId.trim() } : {}),
      ...(typeof sl.regionId === 'string' && sl.regionId.trim()
        ? { regionId: sl.regionId.trim() }
        : {}),
      ...(typeof sl.keyframeId === 'string' && sl.keyframeId.trim()
        ? { keyframeId: sl.keyframeId.trim() }
        : {}),
    });
  }

  // 5. Validate & normalize ontologyPool
  if (!isPlainRecord(raw.ontologyPool)) {
    failBundleValidation('Backup bundle is missing "ontologyPool" object.', 'ontologyPool');
  }
  const pool = raw.ontologyPool;
  for (const poolKey of ['entityTypes', 'relationTypes', 'lenses', 'memberships'] as const) {
    if (!Array.isArray(pool[poolKey])) {
      failBundleValidation(
        `Backup bundle "ontologyPool.${poolKey}" must be an array.`,
        `ontologyPool.${poolKey}`,
      );
    }
  }
  const rawEntityTypes = pool.entityTypes as unknown[];
  const rawRelationTypes = pool.relationTypes as unknown[];
  const rawLenses = pool.lenses as unknown[];
  const rawMemberships = pool.memberships as unknown[];

  const entityTypeIdSet = new Set<string>();
  const normalizedEntityTypes: OntologyEntityType[] = [];
  for (let i = 0; i < rawEntityTypes.length; i++) {
    const et = rawEntityTypes[i];
    if (!isPlainRecord(et)) {
      failBundleValidation(
        `Backup bundle "ontologyPool.entityTypes[${i}]" must be an object.`,
        `ontologyPool.entityTypes[${i}]`,
      );
    }
    const id = requireNonEmptyStr(
      et.id,
      `ontologyPool.entityTypes[${i}].id`,
      `ontologyPool.entityTypes[${i}].id`,
    );
    if (entityTypeIdSet.has(id)) {
      failBundleValidation(
        `Duplicate entityType id "${id}" in backup bundle.`,
        `ontologyPool.entityTypes[${i}].id`,
      );
    }
    entityTypeIdSet.add(id);
    if (typeof et.name !== 'string') {
      failBundleValidation(
        `Backup bundle "ontologyPool.entityTypes[${i}].name" must be a string.`,
        `ontologyPool.entityTypes[${i}].name`,
      );
    }
    normalizedEntityTypes.push({
      ...(et as unknown as OntologyEntityType),
      id,
    });
  }

  const relationTypeIdSet = new Set<string>();
  const normalizedRelationTypes: OntologyRelationType[] = [];
  for (let i = 0; i < rawRelationTypes.length; i++) {
    const rt = rawRelationTypes[i];
    if (!isPlainRecord(rt)) {
      failBundleValidation(
        `Backup bundle "ontologyPool.relationTypes[${i}]" must be an object.`,
        `ontologyPool.relationTypes[${i}]`,
      );
    }
    const id = requireNonEmptyStr(
      rt.id,
      `ontologyPool.relationTypes[${i}].id`,
      `ontologyPool.relationTypes[${i}].id`,
    );
    if (relationTypeIdSet.has(id)) {
      failBundleValidation(
        `Duplicate relationType id "${id}" in backup bundle.`,
        `ontologyPool.relationTypes[${i}].id`,
      );
    }
    relationTypeIdSet.add(id);
    if (typeof rt.name !== 'string') {
      failBundleValidation(
        `Backup bundle "ontologyPool.relationTypes[${i}].name" must be a string.`,
        `ontologyPool.relationTypes[${i}].name`,
      );
    }
    const fromTypeId = requireNonEmptyStr(
      rt.fromTypeId,
      `ontologyPool.relationTypes[${i}].fromTypeId`,
      `ontologyPool.relationTypes[${i}].fromTypeId`,
    );
    const toTypeId = requireNonEmptyStr(
      rt.toTypeId,
      `ontologyPool.relationTypes[${i}].toTypeId`,
      `ontologyPool.relationTypes[${i}].toTypeId`,
    );
    if (!entityTypeIdSet.has(fromTypeId)) {
      failBundleValidation(
        `Backup bundle "ontologyPool.relationTypes[${i}]" references unknown entity type "${fromTypeId}".`,
        `ontologyPool.relationTypes[${i}].fromTypeId`,
      );
    }
    if (!entityTypeIdSet.has(toTypeId)) {
      failBundleValidation(
        `Backup bundle "ontologyPool.relationTypes[${i}]" references unknown entity type "${toTypeId}".`,
        `ontologyPool.relationTypes[${i}].toTypeId`,
      );
    }
    normalizedRelationTypes.push({
      ...(rt as unknown as OntologyRelationType),
      id,
      fromTypeId,
      toTypeId,
    });
  }

  const lensIdSet = new Set<string>();
  const lensSlugSet = new Set<string>();
  const normalizedLenses: OntologyLensConfig[] = [];
  for (let i = 0; i < rawLenses.length; i++) {
    const lens = rawLenses[i];
    if (!isPlainRecord(lens)) {
      failBundleValidation(
        `Backup bundle "ontologyPool.lenses[${i}]" must be an object.`,
        `ontologyPool.lenses[${i}]`,
      );
    }
    const id = requireNonEmptyStr(
      lens.id,
      `ontologyPool.lenses[${i}].id`,
      `ontologyPool.lenses[${i}].id`,
    );
    if (lensIdSet.has(id)) {
      failBundleValidation(
        `Duplicate lens id "${id}" in backup bundle.`,
        `ontologyPool.lenses[${i}].id`,
      );
    }
    lensIdSet.add(id);
    if (lens.slug !== undefined && lens.slug !== null && typeof lens.slug !== 'string') {
      failBundleValidation(
        `Backup bundle "ontologyPool.lenses[${i}].slug" must be a string.`,
        `ontologyPool.lenses[${i}].slug`,
      );
    }
    const slug = (
      typeof lens.slug === 'string' && lens.slug.trim() ? lens.slug : id
    ).trim();
    if (lensSlugSet.has(slug)) {
      failBundleValidation(
        `Duplicate lens slug "${slug}" in backup bundle.`,
        `ontologyPool.lenses[${i}].slug`,
      );
    }
    lensSlugSet.add(slug);

    let normLensEntityTypes: OntologyEntityType[] | undefined;
    if (lens.entityTypes !== undefined) {
      if (!Array.isArray(lens.entityTypes)) {
        failBundleValidation(
          `Backup bundle "ontologyPool.lenses[${i}].entityTypes" must be an array.`,
          `ontologyPool.lenses[${i}].entityTypes`,
        );
      }
      normLensEntityTypes = [];
      for (let j = 0; j < lens.entityTypes.length; j++) {
        const et = lens.entityTypes[j];
        if (!isPlainRecord(et)) {
          failBundleValidation(
            `Backup bundle "ontologyPool.lenses[${i}].entityTypes[${j}]" must be an object.`,
            `ontologyPool.lenses[${i}].entityTypes[${j}]`,
          );
        }
        normLensEntityTypes.push({
          ...(et as unknown as OntologyEntityType),
          ...(typeof et.id === 'string' && et.id.trim() ? { id: et.id.trim() } : {}),
        });
      }
    }

    let normLensRelationTypes: OntologyRelationType[] | undefined;
    if (lens.relationTypes !== undefined) {
      if (!Array.isArray(lens.relationTypes)) {
        failBundleValidation(
          `Backup bundle "ontologyPool.lenses[${i}].relationTypes" must be an array.`,
          `ontologyPool.lenses[${i}].relationTypes`,
        );
      }
      normLensRelationTypes = [];
      for (let j = 0; j < lens.relationTypes.length; j++) {
        const rt = lens.relationTypes[j];
        if (!isPlainRecord(rt)) {
          failBundleValidation(
            `Backup bundle "ontologyPool.lenses[${i}].relationTypes[${j}]" must be an object.`,
            `ontologyPool.lenses[${i}].relationTypes[${j}]`,
          );
        }
        normLensRelationTypes.push({
          ...(rt as unknown as OntologyRelationType),
          ...(typeof rt.id === 'string' && rt.id.trim() ? { id: rt.id.trim() } : {}),
        });
      }
    }

    normalizedLenses.push({
      ...(lens as unknown as OntologyLensConfig),
      id,
      slug,
      ...(normLensEntityTypes !== undefined ? { entityTypes: normLensEntityTypes } : {}),
      ...(normLensRelationTypes !== undefined ? { relationTypes: normLensRelationTypes } : {}),
    });
  }

  const membershipIdSet = new Set<string>();
  const rawMembershipCompositeSet = new Set<string>();
  const normalizedMemberships: ProjectExportBundle['ontologyPool']['memberships'] = [];
  for (let i = 0; i < rawMemberships.length; i++) {
    const m = rawMemberships[i];
    if (!isPlainRecord(m)) {
      failBundleValidation(
        `Backup bundle "ontologyPool.memberships[${i}]" must be an object.`,
        `ontologyPool.memberships[${i}]`,
      );
    }
    const id = requireNonEmptyStr(
      m.id,
      `ontologyPool.memberships[${i}].id`,
      `ontologyPool.memberships[${i}].id`,
    );
    if (membershipIdSet.has(id)) {
      failBundleValidation(
        `Duplicate membership id "${id}" in backup bundle.`,
        `ontologyPool.memberships[${i}].id`,
      );
    }
    membershipIdSet.add(id);

    const lensId = requireNonEmptyStr(
      m.lensId,
      `ontologyPool.memberships[${i}].lensId`,
      `ontologyPool.memberships[${i}].lensId`,
    );
    if (m.memberKind !== 'entity' && m.memberKind !== 'relation') {
      failBundleValidation(
        `Backup bundle "ontologyPool.memberships[${i}].memberKind" must be "entity" or "relation".`,
        `ontologyPool.memberships[${i}].memberKind`,
      );
    }

    let targetId: string;
    let entityTypeId: string | null = null;
    let relationTypeId: string | null = null;
    if (m.memberKind === 'entity') {
      targetId = requireNonEmptyStr(
        m.entityTypeId,
        `ontologyPool.memberships[${i}].entityTypeId`,
        `ontologyPool.memberships[${i}].entityTypeId`,
      );
      if (!entityTypeIdSet.has(targetId)) {
        failBundleValidation(
          `Membership "${id}" references unknown entityTypeId "${targetId}".`,
          `ontologyPool.memberships[${i}].entityTypeId`,
        );
      }
      entityTypeId = targetId;
    } else {
      targetId = requireNonEmptyStr(
        m.relationTypeId,
        `ontologyPool.memberships[${i}].relationTypeId`,
        `ontologyPool.memberships[${i}].relationTypeId`,
      );
      if (!relationTypeIdSet.has(targetId)) {
        failBundleValidation(
          `Membership "${id}" references unknown relationTypeId "${targetId}".`,
          `ontologyPool.memberships[${i}].relationTypeId`,
        );
      }
      relationTypeId = targetId;
    }

    const rawCompositeKey = `${lensId}|${m.memberKind}|${targetId}`;
    if (rawMembershipCompositeSet.has(rawCompositeKey)) {
      failBundleValidation(
        `Duplicate membership (${lensId}, ${m.memberKind}, ${targetId}) in backup bundle.`,
        `ontologyPool.memberships[${i}]`,
      );
    }
    rawMembershipCompositeSet.add(rawCompositeKey);

    normalizedMemberships.push({
      ...(m as unknown as ProjectExportBundle['ontologyPool']['memberships'][number]),
      id,
      lensId,
      memberKind: m.memberKind,
      entityTypeId,
      relationTypeId,
    });
  }

  const resolvedLensSlugByRawId = resolveBundleMembershipLenses(
    normalizedLenses.map((l) => ({
      id: l.id,
      slug: l.slug ?? l.id,
      entityTypes: l.entityTypes,
      relationTypes: l.relationTypes,
    })),
    normalizedMemberships,
  );
  const resolvedMembershipCompositeSet = new Set<string>();
  for (let i = 0; i < normalizedMemberships.length; i++) {
    const m = normalizedMemberships[i]!;
    const resolvedSlug = resolvedLensSlugByRawId.get(m.lensId);
    if (!resolvedSlug) {
      failBundleValidation(
        `Membership "${m.id}" references unknown lensId "${m.lensId}".`,
        `ontologyPool.memberships[${i}].lensId`,
      );
    }
    const targetId = m.memberKind === 'entity' ? m.entityTypeId! : m.relationTypeId!;
    const resolvedCompositeKey = `${resolvedSlug}|${m.memberKind}|${targetId}`;
    if (resolvedMembershipCompositeSet.has(resolvedCompositeKey)) {
      failBundleValidation(
        `Duplicate resolved lens membership (${resolvedSlug}, ${m.memberKind}, ${targetId}) in backup bundle.`,
        `ontologyPool.memberships[${i}]`,
      );
    }
    resolvedMembershipCompositeSet.add(resolvedCompositeKey);
  }

  // 6. Validate & normalize knowledgeGraph
  if (!isPlainRecord(raw.knowledgeGraph)) {
    failBundleValidation('Backup bundle is missing "knowledgeGraph" object.', 'knowledgeGraph');
  }
  const kg = raw.knowledgeGraph;
  for (const kgKey of [
    'canonicalNodes',
    'mentions',
    'relations',
    'tripleSlices',
    'overrides',
  ] as const) {
    if (!Array.isArray(kg[kgKey])) {
      failBundleValidation(
        `Backup bundle "knowledgeGraph.${kgKey}" must be an array.`,
        `knowledgeGraph.${kgKey}`,
      );
    }
  }
  const rawNodes = kg.canonicalNodes as unknown[];
  const rawMentions = kg.mentions as unknown[];
  const rawRelations = kg.relations as unknown[];
  const rawTripleSlices = kg.tripleSlices as unknown[];
  const rawOverrides = kg.overrides as unknown[];

  const nodeIdSet = new Set<string>();
  const normalizedNodes: ProjectExportBundle['knowledgeGraph']['canonicalNodes'] = [];
  for (let i = 0; i < rawNodes.length; i++) {
    const node = rawNodes[i];
    if (!isPlainRecord(node)) {
      failBundleValidation(
        `Backup bundle "knowledgeGraph.canonicalNodes[${i}]" must be an object.`,
        `knowledgeGraph.canonicalNodes[${i}]`,
      );
    }
    const id = requireNonEmptyStr(
      node.id,
      `knowledgeGraph.canonicalNodes[${i}].id`,
      `knowledgeGraph.canonicalNodes[${i}].id`,
    );
    if (nodeIdSet.has(id)) {
      failBundleValidation(
        `Duplicate canonicalNode id "${id}" in backup bundle.`,
        `knowledgeGraph.canonicalNodes[${i}].id`,
      );
    }
    nodeIdSet.add(id);
    const primaryTypeId = requireNonEmptyStr(
      node.primaryTypeId,
      `knowledgeGraph.canonicalNodes[${i}].primaryTypeId`,
      `knowledgeGraph.canonicalNodes[${i}].primaryTypeId`,
    );
    if (!entityTypeIdSet.has(primaryTypeId)) {
      failBundleValidation(
        `Canonical node "${id}" references unknown primaryTypeId "${primaryTypeId}".`,
        `knowledgeGraph.canonicalNodes[${i}].primaryTypeId`,
      );
    }
    if (node.aliases !== undefined && node.aliases !== null) {
      if (!Array.isArray(node.aliases)) {
        failBundleValidation(
          `Backup bundle "knowledgeGraph.canonicalNodes[${i}].aliases" must be an array.`,
          `knowledgeGraph.canonicalNodes[${i}].aliases`,
        );
      }
      for (let j = 0; j < node.aliases.length; j++) {
        if (typeof node.aliases[j] !== 'string') {
          failBundleValidation(
            `Backup bundle "knowledgeGraph.canonicalNodes[${i}].aliases[${j}]" must be a string.`,
            `knowledgeGraph.canonicalNodes[${i}].aliases[${j}]`,
          );
        }
      }
    }
    if (
      node.mergedIntoId !== undefined &&
      node.mergedIntoId !== null &&
      typeof node.mergedIntoId !== 'string'
    ) {
      failBundleValidation(
        `Backup bundle "knowledgeGraph.canonicalNodes[${i}].mergedIntoId" must be a string or null.`,
        `knowledgeGraph.canonicalNodes[${i}].mergedIntoId`,
      );
    }
    const cleanMergedInto =
      typeof node.mergedIntoId === 'string' && node.mergedIntoId.trim()
        ? node.mergedIntoId.trim()
        : null;
    normalizedNodes.push({
      ...(node as unknown as ProjectExportBundle['knowledgeGraph']['canonicalNodes'][number]),
      id,
      primaryTypeId,
      mergedIntoId: cleanMergedInto,
    });
  }
  // Pass 2: verify mergedIntoId referential integrity
  for (let i = 0; i < normalizedNodes.length; i++) {
    const mergedIntoId = normalizedNodes[i]!.mergedIntoId;
    if (mergedIntoId && !nodeIdSet.has(mergedIntoId)) {
      failBundleValidation(
        `Canonical node "${normalizedNodes[i]!.id}" references unknown mergedIntoId "${mergedIntoId}".`,
        `knowledgeGraph.canonicalNodes[${i}].mergedIntoId`,
      );
    }
  }

  const mentionIdSet = new Set<string>();
  const normalizedMentions: EntityMention[] = [];
  for (let i = 0; i < rawMentions.length; i++) {
    const m = rawMentions[i];
    if (!isPlainRecord(m)) {
      failBundleValidation(
        `Backup bundle "knowledgeGraph.mentions[${i}]" must be an object.`,
        `knowledgeGraph.mentions[${i}]`,
      );
    }
    const id = requireNonEmptyStr(
      m.id,
      `knowledgeGraph.mentions[${i}].id`,
      `knowledgeGraph.mentions[${i}].id`,
    );
    if (mentionIdSet.has(id)) {
      failBundleValidation(
        `Duplicate entityMention id "${id}" in backup bundle.`,
        `knowledgeGraph.mentions[${i}].id`,
      );
    }
    mentionIdSet.add(id);
    const canonicalNodeId = requireNonEmptyStr(
      m.canonicalNodeId,
      `knowledgeGraph.mentions[${i}].canonicalNodeId`,
      `knowledgeGraph.mentions[${i}].canonicalNodeId`,
    );
    const entityTypeId = requireNonEmptyStr(
      m.entityTypeId,
      `knowledgeGraph.mentions[${i}].entityTypeId`,
      `knowledgeGraph.mentions[${i}].entityTypeId`,
    );
    const sourceId = requireNonEmptyStr(
      m.sourceId,
      `knowledgeGraph.mentions[${i}].sourceId`,
      `knowledgeGraph.mentions[${i}].sourceId`,
    );
    if (!nodeIdSet.has(canonicalNodeId)) {
      failBundleValidation(
        `Entity mention "${id}" references unknown canonicalNodeId "${canonicalNodeId}".`,
        `knowledgeGraph.mentions[${i}].canonicalNodeId`,
      );
    }
    if (!entityTypeIdSet.has(entityTypeId)) {
      failBundleValidation(
        `Entity mention "${id}" references unknown entityTypeId "${entityTypeId}".`,
        `knowledgeGraph.mentions[${i}].entityTypeId`,
      );
    }
    if (!sourceIdSet.has(sourceId)) {
      failBundleValidation(
        `Entity mention "${id}" references unknown sourceId "${sourceId}".`,
        `knowledgeGraph.mentions[${i}].sourceId`,
      );
    }
    if (m.sliceId !== undefined && m.sliceId !== null && typeof m.sliceId !== 'string') {
      failBundleValidation(
        `Backup bundle "knowledgeGraph.mentions[${i}].sliceId" must be a string.`,
        `knowledgeGraph.mentions[${i}].sliceId`,
      );
    }
    normalizedMentions.push({
      ...(m as unknown as EntityMention),
      id,
      canonicalNodeId,
      entityTypeId,
      sourceId,
      ...(typeof m.sliceId === 'string' && m.sliceId.trim() ? { sliceId: m.sliceId.trim() } : {}),
      ...(typeof m.anchorId === 'string' && m.anchorId.trim()
        ? { anchorId: m.anchorId.trim() }
        : {}),
      ...(typeof m.segmentId === 'string' && m.segmentId.trim()
        ? { segmentId: m.segmentId.trim() }
        : {}),
      ...(typeof m.regionId === 'string' && m.regionId.trim()
        ? { regionId: m.regionId.trim() }
        : {}),
    });
  }

  const relationIdSet = new Set<string>();
  const relationCompositeSet = new Set<string>();
  const normalizedRelations: RelationTriple[] = [];
  for (let i = 0; i < rawRelations.length; i++) {
    const r = rawRelations[i];
    if (!isPlainRecord(r)) {
      failBundleValidation(
        `Backup bundle "knowledgeGraph.relations[${i}]" must be an object.`,
        `knowledgeGraph.relations[${i}]`,
      );
    }
    const id = requireNonEmptyStr(
      r.id,
      `knowledgeGraph.relations[${i}].id`,
      `knowledgeGraph.relations[${i}].id`,
    );
    if (relationIdSet.has(id)) {
      failBundleValidation(
        `Duplicate relation id "${id}" in backup bundle.`,
        `knowledgeGraph.relations[${i}].id`,
      );
    }
    relationIdSet.add(id);
    const relationTypeId = requireNonEmptyStr(
      r.relationTypeId,
      `knowledgeGraph.relations[${i}].relationTypeId`,
      `knowledgeGraph.relations[${i}].relationTypeId`,
    );
    const fromNodeId = requireNonEmptyStr(
      r.fromNodeId,
      `knowledgeGraph.relations[${i}].fromNodeId`,
      `knowledgeGraph.relations[${i}].fromNodeId`,
    );
    const toNodeId = requireNonEmptyStr(
      r.toNodeId,
      `knowledgeGraph.relations[${i}].toNodeId`,
      `knowledgeGraph.relations[${i}].toNodeId`,
    );
    if (!relationTypeIdSet.has(relationTypeId)) {
      failBundleValidation(
        `Relation "${id}" references unknown relationTypeId "${relationTypeId}".`,
        `knowledgeGraph.relations[${i}].relationTypeId`,
      );
    }
    if (!nodeIdSet.has(fromNodeId)) {
      failBundleValidation(
        `Relation "${id}" references unknown fromNodeId "${fromNodeId}".`,
        `knowledgeGraph.relations[${i}].fromNodeId`,
      );
    }
    if (!nodeIdSet.has(toNodeId)) {
      failBundleValidation(
        `Relation "${id}" references unknown toNodeId "${toNodeId}".`,
        `knowledgeGraph.relations[${i}].toNodeId`,
      );
    }
    const compositeKey = `${fromNodeId}|${relationTypeId}|${toNodeId}`;
    if (relationCompositeSet.has(compositeKey)) {
      failBundleValidation(
        `Duplicate relation (${fromNodeId}, ${relationTypeId}, ${toNodeId}) in backup bundle.`,
        `knowledgeGraph.relations[${i}]`,
      );
    }
    relationCompositeSet.add(compositeKey);

    let normalizedSourceIds: string[] = [];
    if (r.sourceIds !== undefined) {
      if (!Array.isArray(r.sourceIds)) {
        failBundleValidation(
          `Backup bundle "knowledgeGraph.relations[${i}].sourceIds" must be an array.`,
          `knowledgeGraph.relations[${i}].sourceIds`,
        );
      }
      for (let j = 0; j < r.sourceIds.length; j++) {
        if (typeof r.sourceIds[j] !== 'string') {
          failBundleValidation(
            `Backup bundle "knowledgeGraph.relations[${i}].sourceIds[${j}]" must be a string.`,
            `knowledgeGraph.relations[${i}].sourceIds[${j}]`,
          );
        }
      }
      normalizedSourceIds = r.sourceIds.map((s) => (s as string).trim()).filter(Boolean);
    }
    let normalizedSliceIds: string[] = [];
    if (r.sliceIds !== undefined) {
      if (!Array.isArray(r.sliceIds)) {
        failBundleValidation(
          `Backup bundle "knowledgeGraph.relations[${i}].sliceIds" must be an array.`,
          `knowledgeGraph.relations[${i}].sliceIds`,
        );
      }
      for (let j = 0; j < r.sliceIds.length; j++) {
        if (typeof r.sliceIds[j] !== 'string') {
          failBundleValidation(
            `Backup bundle "knowledgeGraph.relations[${i}].sliceIds[${j}]" must be a string.`,
            `knowledgeGraph.relations[${i}].sliceIds[${j}]`,
          );
        }
      }
      normalizedSliceIds = r.sliceIds.map((s) => (s as string).trim()).filter(Boolean);
    }

    normalizedRelations.push({
      ...(r as unknown as RelationTriple),
      id,
      relationTypeId,
      fromNodeId,
      toNodeId,
      sourceIds: normalizedSourceIds,
      sliceIds: normalizedSliceIds,
    });
  }

  const tripleSliceIdSet = new Set<string>();
  const tripleSlicePairSet = new Set<string>();
  const normalizedTripleSlices: ProjectExportBundle['knowledgeGraph']['tripleSlices'] = [];
  for (let i = 0; i < rawTripleSlices.length; i++) {
    const ts = rawTripleSlices[i];
    if (!isPlainRecord(ts)) {
      failBundleValidation(
        `Backup bundle "knowledgeGraph.tripleSlices[${i}]" must be an object.`,
        `knowledgeGraph.tripleSlices[${i}]`,
      );
    }
    const id = requireNonEmptyStr(
      ts.id,
      `knowledgeGraph.tripleSlices[${i}].id`,
      `knowledgeGraph.tripleSlices[${i}].id`,
    );
    if (tripleSliceIdSet.has(id)) {
      failBundleValidation(
        `Duplicate tripleSlice id "${id}" in backup bundle.`,
        `knowledgeGraph.tripleSlices[${i}].id`,
      );
    }
    tripleSliceIdSet.add(id);
    const tripleId = requireNonEmptyStr(
      ts.tripleId,
      `knowledgeGraph.tripleSlices[${i}].tripleId`,
      `knowledgeGraph.tripleSlices[${i}].tripleId`,
    );
    if (!relationIdSet.has(tripleId)) {
      failBundleValidation(
        `TripleSlice "${id}" references unknown tripleId "${tripleId}".`,
        `knowledgeGraph.tripleSlices[${i}].tripleId`,
      );
    }
    const sliceId = requireNonEmptyStr(
      ts.sliceId,
      `knowledgeGraph.tripleSlices[${i}].sliceId`,
      `knowledgeGraph.tripleSlices[${i}].sliceId`,
    );
    if (!sliceIdSet.has(sliceId)) {
      failBundleValidation(
        `TripleSlice "${id}" references unknown sliceId "${sliceId}".`,
        `knowledgeGraph.tripleSlices[${i}].sliceId`,
      );
    }
    let normalizedSourceId = '';
    if (ts.sourceId !== undefined && ts.sourceId !== null) {
      normalizedSourceId = requireNonEmptyStr(
        ts.sourceId,
        `knowledgeGraph.tripleSlices[${i}].sourceId`,
        `knowledgeGraph.tripleSlices[${i}].sourceId`,
      );
      if (!sourceIdSet.has(normalizedSourceId)) {
        failBundleValidation(
          `TripleSlice "${id}" references unknown sourceId "${normalizedSourceId}".`,
          `knowledgeGraph.tripleSlices[${i}].sourceId`,
        );
      }
    }
    const pairKey = `${tripleId}|${sliceId}`;
    if (tripleSlicePairSet.has(pairKey)) {
      failBundleValidation(
        `Duplicate tripleSlice (${tripleId}, ${sliceId}) in backup bundle.`,
        `knowledgeGraph.tripleSlices[${i}]`,
      );
    }
    tripleSlicePairSet.add(pairKey);
    normalizedTripleSlices.push({
      ...(ts as unknown as ProjectExportBundle['knowledgeGraph']['tripleSlices'][number]),
      id,
      tripleId,
      sliceId,
      sourceId: normalizedSourceId,
    });
  }

  const overrideIdSet = new Set<string>();
  const normalizedOverrides: UserGraphOverrideRecord[] = [];
  for (let i = 0; i < rawOverrides.length; i++) {
    const ov = rawOverrides[i];
    if (!isPlainRecord(ov)) {
      failBundleValidation(
        `Backup bundle "knowledgeGraph.overrides[${i}]" must be an object.`,
        `knowledgeGraph.overrides[${i}]`,
      );
    }
    const id = requireNonEmptyStr(
      ov.id,
      `knowledgeGraph.overrides[${i}].id`,
      `knowledgeGraph.overrides[${i}].id`,
    );
    if (overrideIdSet.has(id)) {
      failBundleValidation(
        `Duplicate override id "${id}" in backup bundle.`,
        `knowledgeGraph.overrides[${i}].id`,
      );
    }
    overrideIdSet.add(id);
    if (typeof ov.overrideKind !== 'string' || !VALID_OVERRIDE_KINDS.has(ov.overrideKind)) {
      failBundleValidation(
        `Backup bundle "knowledgeGraph.overrides[${i}].overrideKind" is invalid.`,
        `knowledgeGraph.overrides[${i}].overrideKind`,
      );
    }
    if (ov.payload !== undefined && ov.payload !== null && !isPlainRecord(ov.payload)) {
      failBundleValidation(
        `Backup bundle "knowledgeGraph.overrides[${i}].payload" must be an object.`,
        `knowledgeGraph.overrides[${i}].payload`,
      );
    }
    const trimNullableField = (field: string): string | null => {
      const val = ov[field];
      if (val === undefined || val === null) return null;
      if (typeof val !== 'string') {
        failBundleValidation(
          `Backup bundle "knowledgeGraph.overrides[${i}].${field}" must be a string.`,
          `knowledgeGraph.overrides[${i}].${field}`,
        );
      }
      return val.trim() || null;
    };
    normalizedOverrides.push({
      ...(ov as unknown as UserGraphOverrideRecord),
      id,
      overrideKind: ov.overrideKind as UserGraphOverrideKind,
      targetNodeId: trimNullableField('targetNodeId'),
      mergedIntoNodeId: trimNullableField('mergedIntoNodeId'),
      targetEdgeId: trimNullableField('targetEdgeId'),
      fromNodeId: trimNullableField('fromNodeId'),
      relationTypeId: trimNullableField('relationTypeId'),
      toNodeId: trimNullableField('toNodeId'),
    });
  }

  // 7. Validate & normalize artifacts
  if (raw.artifacts !== undefined && !Array.isArray(raw.artifacts)) {
    failBundleValidation('Backup bundle "artifacts" must be an array.', 'artifacts');
  }
  const rawArtifacts = Array.isArray(raw.artifacts) ? raw.artifacts : [];
  const artifactIdSet = new Set<string>();
  const artifactKindVersionSet = new Set<string>();
  const normalizedArtifacts: ProjectExportBundle['artifacts'] = [];
  for (let i = 0; i < rawArtifacts.length; i++) {
    const art = rawArtifacts[i];
    if (!isPlainRecord(art)) {
      failBundleValidation(
        `Backup bundle "artifacts[${i}]" must be an object.`,
        `artifacts[${i}]`,
      );
    }
    const id = requireNonEmptyStr(art.id, `artifacts[${i}].id`, `artifacts[${i}].id`);
    if (artifactIdSet.has(id)) {
      failBundleValidation(
        `Duplicate artifact id "${id}" in backup bundle.`,
        `artifacts[${i}].id`,
      );
    }
    artifactIdSet.add(id);

    let kind: DeliverableKind | undefined;
    if (art.kind !== undefined && art.kind !== null) {
      if (typeof art.kind !== 'string' || !VALID_ARTIFACT_KINDS.has(art.kind)) {
        failBundleValidation(
          `Backup bundle "artifacts[${i}].kind" is invalid.`,
          `artifacts[${i}].kind`,
        );
      }
      kind = art.kind as DeliverableKind;
    }
    let versionNo: number | undefined;
    if (art.versionNo !== undefined && art.versionNo !== null) {
      if (
        typeof art.versionNo !== 'number' ||
        !Number.isFinite(art.versionNo) ||
        !Number.isInteger(art.versionNo) ||
        art.versionNo < 1
      ) {
        failBundleValidation(
          `Backup bundle "artifacts[${i}].versionNo" must be a positive integer.`,
          `artifacts[${i}].versionNo`,
        );
      }
      versionNo = art.versionNo;
    }
    if (kind !== undefined && versionNo !== undefined) {
      const kvKey = `${kind}|${versionNo}`;
      if (artifactKindVersionSet.has(kvKey)) {
        failBundleValidation(
          `Duplicate artifact (kind="${kind}", versionNo=${versionNo}) in backup bundle.`,
          `artifacts[${i}]`,
        );
      }
      artifactKindVersionSet.add(kvKey);
    }

    if (art.sections !== undefined) {
      if (!Array.isArray(art.sections)) {
        failBundleValidation(
          `Backup bundle "artifacts[${i}].sections" must be an array.`,
          `artifacts[${i}].sections`,
        );
      }
      for (let j = 0; j < art.sections.length; j++) {
        if (!isPlainRecord(art.sections[j])) {
          failBundleValidation(
            `Backup bundle "artifacts[${i}].sections[${j}]" must be an object.`,
            `artifacts[${i}].sections[${j}]`,
          );
        }
      }
    }
    if (art.evidenceGaps !== undefined) {
      if (!Array.isArray(art.evidenceGaps)) {
        failBundleValidation(
          `Backup bundle "artifacts[${i}].evidenceGaps" must be an array.`,
          `artifacts[${i}].evidenceGaps`,
        );
      }
      for (let j = 0; j < art.evidenceGaps.length; j++) {
        if (!isPlainRecord(art.evidenceGaps[j])) {
          failBundleValidation(
            `Backup bundle "artifacts[${i}].evidenceGaps[${j}]" must be an object.`,
            `artifacts[${i}].evidenceGaps[${j}]`,
          );
        }
      }
    }
    for (const strKey of [
      'title',
      'subtitle',
      'markdownContent',
      'customPrompt',
      'parentArtifactId',
      'createdAt',
    ] as const) {
      const v = art[strKey];
      if (v !== undefined && v !== null && typeof v !== 'string') {
        failBundleValidation(
          `Backup bundle "artifacts[${i}].${strKey}" must be a string.`,
          `artifacts[${i}].${strKey}`,
        );
      }
    }

    normalizedArtifacts.push({
      ...(art as unknown as ProjectExportBundle['artifacts'][number]),
      id,
      ...(typeof art.parentArtifactId === 'string'
        ? { parentArtifactId: art.parentArtifactId.trim() || null }
        : {}),
    });
  }

  // 8. Validate & normalize agentMessages
  if (raw.agentMessages !== undefined && !Array.isArray(raw.agentMessages)) {
    failBundleValidation('Backup bundle "agentMessages" must be an array.', 'agentMessages');
  }
  const rawMessages = Array.isArray(raw.agentMessages) ? raw.agentMessages : [];
  const messageIdSet = new Set<string>();
  const normalizedMessages: AgentMessage[] = [];
  for (let i = 0; i < rawMessages.length; i++) {
    const msg = rawMessages[i];
    if (!isPlainRecord(msg)) {
      failBundleValidation(
        `Backup bundle "agentMessages[${i}]" must be an object.`,
        `agentMessages[${i}]`,
      );
    }
    const id = requireNonEmptyStr(msg.id, `agentMessages[${i}].id`, `agentMessages[${i}].id`);
    if (messageIdSet.has(id)) {
      failBundleValidation(
        `Duplicate agentMessage id "${id}" in backup bundle.`,
        `agentMessages[${i}].id`,
      );
    }
    messageIdSet.add(id);
    if (msg.text !== undefined && msg.text !== null && typeof msg.text !== 'string') {
      failBundleValidation(
        `Backup bundle "agentMessages[${i}].text" must be a string.`,
        `agentMessages[${i}].text`,
      );
    }
    if (msg.actions !== undefined && msg.actions !== null) {
      if (!Array.isArray(msg.actions)) {
        failBundleValidation(
          `Backup bundle "agentMessages[${i}].actions" must be an array.`,
          `agentMessages[${i}].actions`,
        );
      }
      for (let j = 0; j < msg.actions.length; j++) {
        if (!isPlainRecord(msg.actions[j])) {
          failBundleValidation(
            `Backup bundle "agentMessages[${i}].actions[${j}]" must be an object.`,
            `agentMessages[${i}].actions[${j}]`,
          );
        }
      }
    }
    if (msg.pageUpdate !== undefined && msg.pageUpdate !== null && !isPlainRecord(msg.pageUpdate)) {
      failBundleValidation(
        `Backup bundle "agentMessages[${i}].pageUpdate" must be an object.`,
        `agentMessages[${i}].pageUpdate`,
      );
    }
    if (msg.artifact !== undefined && msg.artifact !== null && !isPlainRecord(msg.artifact)) {
      failBundleValidation(
        `Backup bundle "agentMessages[${i}].artifact" must be an object.`,
        `agentMessages[${i}].artifact`,
      );
    }
    normalizedMessages.push({
      ...(msg as unknown as AgentMessage),
      id,
      ...(typeof msg.artifactId === 'string'
        ? { artifactId: msg.artifactId.trim() || null }
        : {}),
    });
  }

  return {
    ...(raw as unknown as ProjectExportBundle),
    project: {
      ...(raw.project as unknown as ProjectExportBundle['project']),
      title: projectTitle,
      ...(typeof raw.project.activeLensId === 'string'
        ? { activeLensId: raw.project.activeLensId.trim() || null }
        : {}),
    },
    themes: normalizedThemes,
    sources: normalizedSources,
    sourceAnchors: normalizedSourceAnchors,
    slices: normalizedSlices,
    ontologyPool: {
      entityTypes: normalizedEntityTypes,
      relationTypes: normalizedRelationTypes,
      lenses: normalizedLenses,
      memberships: normalizedMemberships,
    },
    knowledgeGraph: {
      canonicalNodes: normalizedNodes,
      mentions: normalizedMentions,
      relations: normalizedRelations,
      tripleSlices: normalizedTripleSlices,
      overrides: normalizedOverrides,
    },
    artifacts: normalizedArtifacts,
    agentMessages: normalizedMessages,
  };
}

async function findCollidingIdsInTable(
  tx: AppDatabase,
  table: any,
  idColumn: any,
  candidateIds: string[],
): Promise<Set<string>> {
  const unique = Array.from(new Set(candidateIds.filter(Boolean)));
  const colliding = new Set<string>();
  const CHUNK_SIZE = 400;
  for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
    const chunk = unique.slice(i, i + CHUNK_SIZE);
    const rows = await tx.select({ id: idColumn }).from(table).where(inArray(idColumn, chunk));
    for (const r of rows as Array<{ id: string }>) {
      colliding.add(r.id);
    }
  }
  return colliding;
}

async function insertInChunks<T extends Record<string, unknown>>(
  tx: AppDatabase,
  table: any,
  rows: T[],
): Promise<void> {
  if (rows.length === 0) return;
  const CHUNK_SIZE = 200;
  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    await tx.insert(table).values(rows.slice(i, i + CHUNK_SIZE));
  }
}

/**
 * Validates and atomically imports a portable `fieldnotes-project-export-v1` JSON backup bundle
 * into PostgreSQL / PGlite, remapping global single-column PKs & internal FKs cleanly on
 * `create_new` or cross-project collisions while scrubbing stale project blob URLs.
 */
export async function importProjectBundle(
  db: AppDatabase,
  rawBundle: unknown,
  opts: ImportProjectBundleOptions = {},
): Promise<ImportProjectResponse> {
  const mode: ImportProjectMode = opts.mode ?? 'create_new';
  if (mode !== 'create_new' && mode !== 'overwrite_existing') {
    throw new ProjectBundleValidationError(
      `Invalid import mode "${String(opts.mode)}". Expected "create_new" or "overwrite_existing".`,
      'mode',
    );
  }
  if (opts.title !== undefined && typeof opts.title !== 'string') {
    throw new ProjectBundleValidationError('Option "title" must be a string.', 'title');
  }
  if (opts.activate !== undefined && typeof opts.activate !== 'boolean') {
    throw new ProjectBundleValidationError('Option "activate" must be a boolean.', 'activate');
  }
  const requestedTargetProjectId =
    typeof opts.targetProjectId === 'string' ? opts.targetProjectId.trim() : '';
  if (mode === 'overwrite_existing' && !requestedTargetProjectId) {
    throw new ProjectBundleValidationError(
      'Option "targetProjectId" is required when mode is "overwrite_existing".',
      'targetProjectId',
    );
  }

  const bundle = validateAndNormalizeBundle(rawBundle);
  const finalTitle = (opts.title?.trim() || bundle.project.title.trim()) || 'Imported Project';
  const shouldActivate = opts.activate !== false;
  const importTag = crypto.randomBytes(4).toString('hex');
  const now = new Date();
  const baseEpoch = now.getTime();

  beginActiveProjectMutation(db);
  try {
    const result = await db.transaction(async (tx) => {
      await lockProjectLifecycle(tx);

    let targetProjectId = requestedTargetProjectId;
    let existingProjectRow: typeof schema.projects.$inferSelect | undefined;

    if (mode === 'overwrite_existing') {
      const existingRows = await tx
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, targetProjectId));
      existingProjectRow = existingRows[0];
      if (!existingProjectRow) {
        throw new ProjectNotFoundError(targetProjectId);
      }

      // Clear existing child records for targetProjectId in reverse dependency order
      await tx.delete(schema.tripleSlices).where(eq(schema.tripleSlices.projectId, targetProjectId));
      await tx
        .delete(schema.entityMentions)
        .where(eq(schema.entityMentions.projectId, targetProjectId));
      await tx
        .delete(schema.relationTriples)
        .where(eq(schema.relationTriples.projectId, targetProjectId));
      await tx
        .delete(schema.userGraphOverrides)
        .where(eq(schema.userGraphOverrides.projectId, targetProjectId));
      await tx
        .delete(schema.canonicalNodes)
        .where(eq(schema.canonicalNodes.projectId, targetProjectId));
      await tx.delete(schema.dataSlices).where(eq(schema.dataSlices.projectId, targetProjectId));
      await tx
        .delete(schema.sourceAnchors)
        .where(eq(schema.sourceAnchors.projectId, targetProjectId));
      await tx.delete(schema.sources).where(eq(schema.sources.projectId, targetProjectId));
      await tx
        .delete(schema.projectThemes)
        .where(eq(schema.projectThemes.projectId, targetProjectId));
      await tx
        .delete(schema.lensTypeMemberships)
        .where(eq(schema.lensTypeMemberships.projectId, targetProjectId));
      await tx
        .delete(schema.ontologyLenses)
        .where(eq(schema.ontologyLenses.projectId, targetProjectId));
      await tx
        .delete(schema.ontologyRelationTypes)
        .where(eq(schema.ontologyRelationTypes.projectId, targetProjectId));
      await tx
        .delete(schema.ontologyEntityTypes)
        .where(eq(schema.ontologyEntityTypes.projectId, targetProjectId));
      await tx
        .delete(schema.agentMessages)
        .where(eq(schema.agentMessages.projectId, targetProjectId));
      await tx.delete(schema.artifacts).where(eq(schema.artifacts.projectId, targetProjectId));
    } else {
      for (let attempt = 0; attempt < 8; attempt++) {
        const candidate = slugifyProjectId(finalTitle);
        const dup = await tx
          .select({ id: schema.projects.id })
          .from(schema.projects)
          .where(eq(schema.projects.id, candidate))
          .limit(1);
        if (dup.length === 0) {
          targetProjectId = candidate;
          break;
        }
      }
      if (!targetProjectId) {
        targetProjectId = `proj-${crypto.randomUUID()}`;
      }
    }

    const remapAll = mode === 'create_new';

    // Detect any PK collisions with other projects when mode === 'overwrite_existing'
    const [
      colSources,
      colAnchors,
      colThemes,
      colSlices,
      colEntityTypes,
      colRelationTypes,
      colLenses,
      colMemberships,
      colNodes,
      colMentions,
      colTriples,
      colTripleSlices,
      colOverrides,
      colArtifacts,
      colMessages,
    ] = remapAll
      ? Array.from({ length: 15 }, () => new Set<string>())
      : await Promise.all([
          findCollidingIdsInTable(
            tx,
            schema.sources,
            schema.sources.id,
            bundle.sources.map((s) => s.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.sourceAnchors,
            schema.sourceAnchors.id,
            bundle.sourceAnchors.map((a) => a.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.projectThemes,
            schema.projectThemes.id,
            bundle.themes.map((t) => t.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.dataSlices,
            schema.dataSlices.id,
            bundle.slices.map((s) => s.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.ontologyEntityTypes,
            schema.ontologyEntityTypes.id,
            bundle.ontologyPool.entityTypes.map((e) => e.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.ontologyRelationTypes,
            schema.ontologyRelationTypes.id,
            bundle.ontologyPool.relationTypes.map((r) => r.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.ontologyLenses,
            schema.ontologyLenses.id,
            bundle.ontologyPool.lenses.map((l) => l.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.lensTypeMemberships,
            schema.lensTypeMemberships.id,
            bundle.ontologyPool.memberships.map((m) => m.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.canonicalNodes,
            schema.canonicalNodes.id,
            bundle.knowledgeGraph.canonicalNodes.map((n) => n.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.entityMentions,
            schema.entityMentions.id,
            bundle.knowledgeGraph.mentions.map((m) => m.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.relationTriples,
            schema.relationTriples.id,
            bundle.knowledgeGraph.relations.map((r) => r.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.tripleSlices,
            schema.tripleSlices.id,
            bundle.knowledgeGraph.tripleSlices.map((ts) => ts.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.userGraphOverrides,
            schema.userGraphOverrides.id,
            bundle.knowledgeGraph.overrides.map((ov) => ov.id),
          ),
          findCollidingIdsInTable(
            tx,
            schema.artifacts,
            schema.artifacts.id,
            bundle.artifacts.map((a) => a.id ?? '').filter(Boolean),
          ),
          findCollidingIdsInTable(
            tx,
            schema.agentMessages,
            schema.agentMessages.id,
            bundle.agentMessages.map((m) => m.id),
          ),
        ]);

    const makeAllocator = (prefix: string, colliding: Set<string>) => {
      const used = new Set<string>();
      let seq = 1;
      return (oldId?: string | null): string => {
        const cleanOld = typeof oldId === 'string' ? oldId.trim() : '';
        if (!remapAll && cleanOld && !colliding.has(cleanOld) && !used.has(cleanOld)) {
          used.add(cleanOld);
          return cleanOld;
        }
        while (true) {
          const candidate = `${prefix}-${importTag}-${seq++}`;
          if (!colliding.has(candidate) && !used.has(candidate)) {
            used.add(candidate);
            return candidate;
          }
        }
      };
    };

    const allocSourceId = makeAllocator('src', colSources!);
    const allocAnchorId = makeAllocator('anc', colAnchors!);
    const allocThemeId = makeAllocator('thm', colThemes!);
    const allocSliceId = makeAllocator('slc', colSlices!);
    const allocEntityTypeId = makeAllocator('et', colEntityTypes!);
    const allocRelationTypeId = makeAllocator('rt', colRelationTypes!);
    const allocLensId = makeAllocator('lens', colLenses!);
    const allocMembershipId = makeAllocator('ltm', colMemberships!);
    const allocNodeId = makeAllocator('node', colNodes!);
    const allocMentionId = makeAllocator('m', colMentions!);
    const allocTripleId = makeAllocator('rel', colTriples!);
    const allocTripleSliceId = makeAllocator('ts', colTripleSlices!);
    const allocOverrideId = makeAllocator('ugo', colOverrides!);
    const allocArtifactId = makeAllocator('art', colArtifacts!);
    const allocMessageId = makeAllocator('msg', colMessages!);

    // 1. Pre-allocate ID maps across all entities so FKs & uiStateJson resolve in one pass
    const sourceIdMap = new Map<string, string>();
    const embeddedAnchorBySourceAndId = new Map<
      string,
      {
        anchorKind: SourceAnchorKind;
        locator: string;
        startSec: number | null;
        endSec: number | null;
        bboxJson: { x: number; y: number; w: number; h: number } | null;
        speaker: string | null;
        rawText: string;
      }
    >();
    for (const src of bundle.sources) {
      const newSrcId = allocSourceId(src.id);
      sourceIdMap.set(src.id, newSrcId);
      for (const seg of src.segments ?? []) {
        embeddedAnchorBySourceAndId.set(`${src.id}|${seg.id}`, {
          anchorKind:
            src.modality === 'audio' || src.modality === 'video'
              ? 'audio_segment'
              : seg.speaker
                ? 'speaker_turn'
                : 'paragraph',
          locator: seg.locator || 'Segment',
          startSec: seg.startTimeSec ?? null,
          endSec: seg.endTimeSec ?? null,
          bboxJson: null,
          speaker: seg.speaker ?? null,
          rawText: seg.text ?? '',
        });
      }
      for (const reg of src.regions ?? []) {
        embeddedAnchorBySourceAndId.set(`${src.id}|${reg.id}`, {
          anchorKind: 'image_region',
          locator: reg.label || 'Region',
          startSec: null,
          endSec: null,
          bboxJson: { x: reg.x, y: reg.y, w: reg.w, h: reg.h },
          speaker: null,
          rawText: reg.caption ?? '',
        });
      }
      for (const kf of src.keyframes ?? []) {
        embeddedAnchorBySourceAndId.set(`${src.id}|${kf.id}`, {
          anchorKind: 'video_keyframe',
          locator: kf.locator || 'Keyframe',
          startSec: kf.timestampSec ?? null,
          endSec: null,
          bboxJson: null,
          speaker: null,
          rawText: kf.caption ?? '',
        });
      }
    }

    const anchorIdMap = new Map<string, string>();
    for (const anc of bundle.sourceAnchors) {
      anchorIdMap.set(anc.id, allocAnchorId(anc.id));
    }

    const themeIdMap = new Map<string, string>();
    const normalizedThemes: ProjectThemeItem[] = bundle.themes;
    for (const theme of bundle.themes) {
      themeIdMap.set(theme.id, allocThemeId(theme.id));
    }

    const sliceIdMap = new Map<string, string>();
    const sliceNewSourceMap = new Map<string, string>();
    for (const sl of bundle.slices) {
      const newSlId = allocSliceId(sl.id);
      sliceIdMap.set(sl.id, newSlId);
      sliceNewSourceMap.set(newSlId, sourceIdMap.get(sl.sourceId)!);
    }

    const entityTypeIdMap = new Map<string, string>();
    for (const et of bundle.ontologyPool.entityTypes) {
      entityTypeIdMap.set(et.id, allocEntityTypeId(et.id));
    }

    const relationTypeIdMap = new Map<string, string>();
    for (const rt of bundle.ontologyPool.relationTypes) {
      relationTypeIdMap.set(rt.id, allocRelationTypeId(rt.id));
    }

    const lensSlugToNewId = new Map<string, string>();
    const normalizedLenses: Array<{ lens: OntologyLensConfig; slug: string; newId: string }> = [];
    for (const lens of bundle.ontologyPool.lenses) {
      const slug = (lens.slug || lens.id || '').trim();
      const newLensId = allocLensId(lens.id);
      lensSlugToNewId.set(slug, newLensId);
      normalizedLenses.push({ lens, slug, newId: newLensId });
    }

    const nodeIdMap = new Map<string, string>();
    for (const node of bundle.knowledgeGraph.canonicalNodes) {
      nodeIdMap.set(node.id, allocNodeId(node.id));
    }

    const mentionIdMap = new Map<string, string>();
    for (const m of bundle.knowledgeGraph.mentions) {
      mentionIdMap.set(m.id, allocMentionId(m.id));
    }

    // Map overrides first so synthetic REL-OV-* IDs are known before mapping relations
    const overrideIdMap = new Map<string, string>();
    const syntheticEdgeIdMap = new Map<string, string>();
    const activeSyntheticAddEdgeOldIds = new Set<string>();
    for (const ov of bundle.knowledgeGraph.overrides) {
      const newOvId = allocOverrideId(ov.id);
      overrideIdMap.set(ov.id, newOvId);
      if (ov.overrideKind === 'add_edge') {
        const oldSyntheticId = ov.targetEdgeId || `REL-OV-${ov.id}`;
        const newSyntheticId =
          ov.targetEdgeId && !ov.targetEdgeId.startsWith('REL-OV-')
            ? allocTripleId(ov.targetEdgeId)
            : `REL-OV-${newOvId}`;
        syntheticEdgeIdMap.set(oldSyntheticId, newSyntheticId);
        if (ov.active !== false) {
          activeSyntheticAddEdgeOldIds.add(oldSyntheticId);
        }
      }
    }

    const tripleSliceTripleIdSet = new Set(
      bundle.knowledgeGraph.tripleSlices.map((ts) => ts.tripleId),
    );
    const relationIdMap = new Map<string, string>();
    const relationsToInsert: RelationTriple[] = [];
    for (const rel of bundle.knowledgeGraph.relations) {
      const isPureSyntheticAddEdge =
        activeSyntheticAddEdgeOldIds.has(rel.id) && !tripleSliceTripleIdSet.has(rel.id);
      if (isPureSyntheticAddEdge) {
        continue;
      }
      relationIdMap.set(rel.id, allocTripleId(rel.id));
      relationsToInsert.push(rel);
    }

    const remapEdgeId = (rawEdgeId: string | null | undefined): string | null => {
      if (typeof rawEdgeId !== 'string' || !rawEdgeId.trim()) return null;
      const trimmed = rawEdgeId.trim();
      const mappedDirect = relationIdMap.get(trimmed) ?? syntheticEdgeIdMap.get(trimmed);
      if (mappedDirect) return mappedDirect;
      if (trimmed.startsWith('REL-OV-')) {
        const oldOvId = trimmed.slice('REL-OV-'.length);
        const mappedOvId = overrideIdMap.get(oldOvId);
        if (mappedOvId) return `REL-OV-${mappedOvId}`;
      }
      return trimmed;
    };

    const artifactIdMap = new Map<string, string>();
    for (const art of bundle.artifacts) {
      const oldArtId = typeof art.id === 'string' && art.id.trim() ? art.id.trim() : '';
      const newArtId = allocArtifactId(oldArtId);
      if (oldArtId) {
        artifactIdMap.set(oldArtId, newArtId);
      }
    }

    const messageIdMap = new Map<string, string>();
    for (const msg of bundle.agentMessages) {
      messageIdMap.set(msg.id, allocMessageId(msg.id));
    }

    // Resolve activeLensId (slug preferred, matching fn_switch_project_lens & hydrateWorkspaceState)
    let resolvedActiveLensId: string | null = bundle.project.activeLensId ?? null;
    if (resolvedActiveLensId) {
      const matched = normalizedLenses.find(
        (entry) => entry.slug === resolvedActiveLensId || entry.lens.id === resolvedActiveLensId,
      );
      if (matched) {
        resolvedActiveLensId = matched.slug;
      }
    }

    // Rewrite IDs inside uiStateJson and prepare source rows + missing blob tracking
    const rawUi = isPlainRecord(bundle.project.uiState) ? bundle.project.uiState : {};
    const rawUiMissingBlobIds = new Set<string>(
      Array.isArray(rawUi.missingBlobSourceIds)
        ? rawUi.missingBlobSourceIds
            .filter((id): id is string => typeof id === 'string')
            .map((id) => id.trim())
            .filter(Boolean)
        : [],
    );

    const missingBlobSourceIds: string[] = [];
    const missingBlobSources: MissingBlobSourceInfo[] = [];
    const sourceRowsToInsert: Array<typeof schema.sources.$inferInsert> = bundle.sources.map(
      (src, idx) => {
        const newSourceId = sourceIdMap.get(src.id)!;
        const cleanBlobKey =
          typeof src.blobKey === 'string' && src.blobKey.trim().length > 0
            ? src.blobKey.trim()
            : '';
        const hadBlob = Boolean(
          src.hasBlob ||
            src.missingOriginalBlob ||
            cleanBlobKey ||
            isStaleProjectMediaUrl(src.mediaUrl) ||
            rawUiMissingBlobIds.has(src.id),
        );
        const resolvedFilename =
          typeof src.filename === 'string' && src.filename.trim() ? src.filename : src.title;
        const resolvedMimeType =
          typeof src.mimeType === 'string' && src.mimeType.trim() ? src.mimeType : null;
        if (hadBlob) {
          missingBlobSourceIds.push(newSourceId);
          missingBlobSources.push({
            sourceId: newSourceId,
            title: src.title,
            modality: src.modality,
            ...(resolvedFilename ? { fileName: resolvedFilename } : {}),
            ...(resolvedMimeType ? { mimeType: resolvedMimeType } : {}),
          });
        }
        const safeMediaUrl =
          hadBlob || isStaleProjectMediaUrl(src.mediaUrl)
            ? null
            : typeof src.mediaUrl === 'string' && src.mediaUrl.trim()
              ? src.mediaUrl.trim()
              : null;
        const safeImageUrl = isStaleProjectMediaUrl(src.imageUrl)
          ? null
          : typeof src.imageUrl === 'string' && src.imageUrl.trim()
            ? src.imageUrl.trim()
            : null;
        const ts = new Date(baseEpoch + idx);
        return {
          id: newSourceId,
          projectId: targetProjectId,
          title: src.title,
          filename: resolvedFilename,
          modality: src.modality,
          mimeType: typeof src.mimeType === 'string' ? src.mimeType : null,
          blobKey: null,
          hasBlob: false,
          sizeBytes: null,
          mediaUrl: safeMediaUrl,
          imageUrl: safeImageUrl,
          included: typeof src.included === 'boolean' ? src.included : true,
          isStagedPreset: false,
          presetId: null,
          meta: typeof src.meta === 'string' ? src.meta : '',
          summary: typeof src.summary === 'string' ? src.summary : '',
          dateRecorded: typeof src.dateRecorded === 'string' ? src.dateRecorded : '',
          durationSec:
            typeof src.durationSec === 'number' && Number.isFinite(src.durationSec)
              ? src.durationSec
              : null,
          waveformJson: Array.isArray(src.waveform)
            ? src.waveform.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
            : null,
          ingestStatus:
            src.ingestStatus === 'processing' || src.ingestStatus === 'failed'
              ? src.ingestStatus
              : 'ready',
          ingestError: typeof src.ingestError === 'string' ? src.ingestError : null,
          sortOrder: idx,
          createdAt: ts,
          updatedAt: ts,
        };
      },
    );

    const rawCanvasFilter = rawUi.graphCanvasFilter;
    let remappedCanvasFilter: schema.ProjectUiStateJson['graphCanvasFilter'] = null;
    if (isPlainRecord(rawCanvasFilter)) {
      if (rawCanvasFilter.kind === 'entityType' && typeof rawCanvasFilter.entityTypeId === 'string') {
        const mappedTypeId = entityTypeIdMap.get(rawCanvasFilter.entityTypeId.trim());
        if (mappedTypeId) {
          remappedCanvasFilter = { kind: 'entityType', entityTypeId: mappedTypeId };
        }
      } else if (
        rawCanvasFilter.kind === 'edgeNature' &&
        (rawCanvasFilter.nature === 'observed' || rawCanvasFilter.nature === 'hypothesis')
      ) {
        remappedCanvasFilter = { kind: 'edgeNature', nature: rawCanvasFilter.nature };
      } else if (
        rawCanvasFilter.kind === 'modality' &&
        typeof rawCanvasFilter.modality === 'string' &&
        VALID_BUNDLE_MODALITIES.has(rawCanvasFilter.modality)
      ) {
        remappedCanvasFilter = {
          kind: 'modality',
          modality: rawCanvasFilter.modality as SourceModality,
        };
      }
    }

    const rawSelectedGraphItemId =
      typeof rawUi.selectedGraphItemId === 'string' ? rawUi.selectedGraphItemId.trim() : '';
    let remappedSelectedGraphItemId: string | null = null;
    if (rawSelectedGraphItemId) {
      if (relationIdMap.has(rawSelectedGraphItemId)) {
        remappedSelectedGraphItemId = relationIdMap.get(rawSelectedGraphItemId)!;
      } else if (syntheticEdgeIdMap.has(rawSelectedGraphItemId)) {
        remappedSelectedGraphItemId = syntheticEdgeIdMap.get(rawSelectedGraphItemId)!;
      } else if (rawSelectedGraphItemId.startsWith('REL-OV-')) {
        const mapped = remapEdgeId(rawSelectedGraphItemId);
        remappedSelectedGraphItemId = mapped;
      } else if (nodeIdMap.has(rawSelectedGraphItemId)) {
        remappedSelectedGraphItemId = nodeIdMap.get(rawSelectedGraphItemId)!;
      }
    }

    const nextUiState: schema.ProjectUiStateJson = {
      sourcesSubPage:
        rawUi.sourcesSubPage === 'curation' ||
        rawUi.sourcesSubPage === 'document' ||
        rawUi.sourcesSubPage === 'audio' ||
        rawUi.sourcesSubPage === 'image' ||
        rawUi.sourcesSubPage === 'video'
          ? rawUi.sourcesSubPage
          : 'curation',
      highlightedSliceId:
        typeof rawUi.highlightedSliceId === 'string'
          ? (sliceIdMap.get(rawUi.highlightedSliceId.trim()) ?? null)
          : null,
      sourceFilterId:
        typeof rawUi.sourceFilterId === 'string'
          ? (sourceIdMap.get(rawUi.sourceFilterId.trim()) ?? null)
          : null,
      curateModalityFilter:
        typeof rawUi.curateModalityFilter === 'string' &&
        VALID_BUNDLE_MODALITIES.has(rawUi.curateModalityFilter)
          ? (rawUi.curateModalityFilter as SourceModality)
          : null,
      curateContentCategoryFilter:
        typeof rawUi.curateContentCategoryFilter === 'string'
          ? (rawUi.curateContentCategoryFilter as schema.ProjectUiStateJson['curateContentCategoryFilter'])
          : null,
      curateSignalFilterId:
        typeof rawUi.curateSignalFilterId === 'string' ? rawUi.curateSignalFilterId : null,
      activeSliceTheme: isPresetSliceFocusThemeId(rawUi.activeSliceTheme as string)
        ? (rawUi.activeSliceTheme as SliceFocusThemeId)
        : 'all',
      activeThemeSlug:
        typeof rawUi.activeThemeSlug === 'string' && rawUi.activeThemeSlug.trim()
          ? rawUi.activeThemeSlug
          : 'all',
      sourcesSidebarCollapsed: Boolean(rawUi.sourcesSidebarCollapsed),
      selectedGraphItemId: remappedSelectedGraphItemId,
      graphCanvasFilter: remappedCanvasFilter,
      includeSuggestedInGraph:
        typeof rawUi.includeSuggestedInGraph === 'boolean'
          ? rawUi.includeSuggestedInGraph
          : true,
      activeArtifactKind:
        typeof rawUi.activeArtifactKind === 'string' &&
        VALID_ARTIFACT_KINDS.has(rawUi.activeArtifactKind)
          ? (rawUi.activeArtifactKind as ArtifactKind)
          : 'framework',
      customSynthesisPrompt:
        typeof rawUi.customSynthesisPrompt === 'string' ? rawUi.customSynthesisPrompt : '',
      dismissedNudgeIds: Array.isArray(rawUi.dismissedNudgeIds)
        ? rawUi.dismissedNudgeIds.filter((id): id is string => typeof id === 'string')
        : [],
      agentDrawerOpen: Boolean(rawUi.agentDrawerOpen),
      addSourceModalOpen: false,
      ...(missingBlobSourceIds.length > 0 ? { missingBlobSourceIds } : {}),
      notice: typeof rawUi.notice === 'string' ? rawUi.notice : '',
      seq:
        typeof rawUi.seq === 'number' && Number.isFinite(rawUi.seq) && rawUi.seq >= 1
          ? Math.floor(rawUi.seq)
          : 1,
    };

    if (shouldActivate) {
      await tx.update(schema.projects).set({ isActive: false });
    }

    const nextIsCase04Seed =
      targetProjectId === CASE_04_PROJECT_ID ? Boolean(bundle.project.isCase04Seed) : false;
    const nextCaseDossierTitle = opts.title?.trim()
      ? opts.title.trim()
      : (bundle.project.caseDossierTitle?.trim() || finalTitle);
    const nextActiveStage = normalizeWorkspaceStage(bundle.project.activeStage, nextUiState);
    const nextSchemaVersion =
      typeof bundle.project.schemaVersion === 'number' &&
      Number.isFinite(bundle.project.schemaVersion) &&
      bundle.project.schemaVersion >= 0
        ? Math.floor(bundle.project.schemaVersion)
        : 1;

    let projectRow!: typeof schema.projects.$inferSelect;
    if (mode === 'overwrite_existing') {
      const [updated] = await tx
        .update(schema.projects)
        .set({
          title: finalTitle,
          description: typeof bundle.project.description === 'string' ? bundle.project.description : '',
          caseDossierTitle: nextCaseDossierTitle,
          isCase04Seed: nextIsCase04Seed,
          isActive: shouldActivate ? true : existingProjectRow!.isActive,
          activeStage: nextActiveStage,
          activeLensId: resolvedActiveLensId,
          ontologyColdStart: Boolean(bundle.project.ontologyColdStart),
          schemaVersion: nextSchemaVersion,
          embeddingModelId:
            typeof bundle.project.embeddingModelId === 'string'
              ? bundle.project.embeddingModelId
              : null,
          uiStateJson: nextUiState,
          updatedAt: now,
        })
        .where(eq(schema.projects.id, targetProjectId))
        .returning();
      projectRow = updated!;
    } else {
      const [inserted] = await tx
        .insert(schema.projects)
        .values({
          id: targetProjectId,
          title: finalTitle,
          description: typeof bundle.project.description === 'string' ? bundle.project.description : '',
          caseDossierTitle: nextCaseDossierTitle,
          isCase04Seed: nextIsCase04Seed,
          isActive: shouldActivate,
          activeStage: nextActiveStage,
          activeLensId: resolvedActiveLensId,
          ontologyColdStart: Boolean(bundle.project.ontologyColdStart),
          schemaVersion: nextSchemaVersion,
          embeddingModelId:
            typeof bundle.project.embeddingModelId === 'string'
              ? bundle.project.embeddingModelId
              : null,
          uiStateJson: nextUiState,
          ownerUid: opts.ownerUid ?? null,
          ownerEmail: opts.ownerEmail ?? null,
          visibility: opts.visibility === 'team' ? 'team' : 'private',
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      projectRow = inserted!;
    }

    // 2. Insert sources (scrubbing stale project blob/media URLs and resetting hasBlob/blobKey)
    await insertInChunks(tx, schema.sources, sourceRowsToInsert);

    // 3. Insert source_anchors & synthesize fallback anchors for any slice with missing anchorId
    const anchorRowsToInsert: Array<typeof schema.sourceAnchors.$inferInsert> = [];
    for (let idx = 0; idx < bundle.sourceAnchors.length; idx++) {
      const anc = bundle.sourceAnchors[idx]!;
      const newSrcId = sourceIdMap.get(anc.sourceId);
      const newAncId = anchorIdMap.get(anc.id);
      if (!newSrcId || !newAncId) continue;
      const anchorKind: SourceAnchorKind =
        typeof anc.anchorKind === 'string' && VALID_ANCHOR_KINDS.has(anc.anchorKind)
          ? anc.anchorKind
          : 'paragraph';
      anchorRowsToInsert.push({
        id: newAncId,
        projectId: targetProjectId,
        sourceId: newSrcId,
        anchorKind,
        pageNo:
          typeof anc.pageNo === 'number' && Number.isFinite(anc.pageNo) ? anc.pageNo : null,
        locator: typeof anc.locator === 'string' && anc.locator ? anc.locator : 'Anchor',
        startSec:
          typeof anc.startSec === 'number' && Number.isFinite(anc.startSec)
            ? anc.startSec
            : null,
        endSec:
          typeof anc.endSec === 'number' && Number.isFinite(anc.endSec) ? anc.endSec : null,
        bboxJson: isPlainRecord(anc.bbox) ? (anc.bbox as typeof schema.sourceAnchors.$inferInsert['bboxJson']) : null,
        speaker: typeof anc.speaker === 'string' ? anc.speaker : null,
        rawText: typeof anc.rawText === 'string' ? anc.rawText : '',
        structuredPayloadJson: isPlainRecord(anc.structuredPayload)
          ? (anc.structuredPayload as typeof schema.sourceAnchors.$inferInsert['structuredPayloadJson'])
          : null,
        sortOrder:
          typeof anc.sortOrder === 'number' && Number.isFinite(anc.sortOrder)
            ? anc.sortOrder
            : idx,
        createdAt: new Date(baseEpoch + idx),
      });
    }

    let synthAnchorOrder = anchorRowsToInsert.length;
    const sliceAnchorIdByOldSliceId = new Map<string, string>();
    for (const sl of bundle.slices) {
      const newSrcId = sourceIdMap.get(sl.sourceId)!;
      const rawAnchorId = typeof sl.anchorId === 'string' ? sl.anchorId.trim() : '';
      let mappedAnchorId = rawAnchorId ? anchorIdMap.get(rawAnchorId) : undefined;
      if (!mappedAnchorId) {
        mappedAnchorId = allocAnchorId(rawAnchorId || undefined);
        if (rawAnchorId) {
          anchorIdMap.set(rawAnchorId, mappedAnchorId);
        }
        const embedded = rawAnchorId
          ? embeddedAnchorBySourceAndId.get(`${sl.sourceId}|${rawAnchorId}`)
          : undefined;
        const fallbackAnchorKind: SourceAnchorKind =
          typeof sl.anchorKind === 'string' && VALID_ANCHOR_KINDS.has(sl.anchorKind)
            ? sl.anchorKind
            : embedded?.anchorKind ??
              (sl.method === 'image_region'
                ? 'image_region'
                : sl.method === 'video_clip'
                  ? 'video_keyframe'
                  : sl.method === 'audio_window'
                    ? 'audio_segment'
                    : 'paragraph');
        anchorRowsToInsert.push({
          id: mappedAnchorId,
          projectId: targetProjectId,
          sourceId: newSrcId,
          anchorKind: fallbackAnchorKind,
          pageNo:
            typeof sl.pageNo === 'number' && Number.isFinite(sl.pageNo) ? sl.pageNo : null,
          locator:
            embedded?.locator ||
            (typeof sl.locator === 'string' && sl.locator ? sl.locator : 'Restored Anchor'),
          startSec:
            embedded?.startSec ??
            (Array.isArray(sl.audioRangeSec) ? sl.audioRangeSec[0] : sl.videoRangeSec?.[0]) ??
            null,
          endSec:
            embedded?.endSec ??
            (Array.isArray(sl.audioRangeSec) ? sl.audioRangeSec[1] : sl.videoRangeSec?.[1]) ??
            null,
          bboxJson: embedded?.bboxJson ?? (isPlainRecord(sl.bbox) ? (sl.bbox as any) : null),
          speaker: embedded?.speaker ?? null,
          rawText:
            embedded?.rawText ||
            (typeof sl.rawQuote === 'string' && sl.rawQuote
              ? sl.rawQuote
              : typeof sl.summary === 'string' && sl.summary
                ? sl.summary
                : typeof sl.headline === 'string'
                  ? sl.headline
                  : ''),
          structuredPayloadJson: isPlainRecord(sl.structuredPayload)
            ? (sl.structuredPayload as any)
            : null,
          sortOrder: synthAnchorOrder++,
          createdAt: new Date(baseEpoch + synthAnchorOrder),
        });
      }
      sliceAnchorIdByOldSliceId.set(sl.id, mappedAnchorId);
    }
    await insertInChunks(tx, schema.sourceAnchors, anchorRowsToInsert);

    // 4. Insert project_themes
    const themeRowsToInsert: Array<typeof schema.projectThemes.$inferInsert> = normalizedThemes.map(
      (theme, idx) => ({
        id: themeIdMap.get(theme.id)!,
        projectId: targetProjectId,
        slug: (theme.slug || theme.id).trim(),
        label: typeof theme.label === 'string' ? theme.label : theme.slug,
        takeaway: typeof theme.takeaway === 'string' ? theme.takeaway : '',
        description: typeof theme.description === 'string' ? theme.description : '',
        origin:
          theme.origin === 'seed' || theme.origin === 'user' ? theme.origin : 'agent',
        sortOrder: idx,
        createdAt: new Date(baseEpoch + idx),
        updatedAt: new Date(baseEpoch + idx),
      }),
    );
    await insertInChunks(tx, schema.projectThemes, themeRowsToInsert);

    // 5. Insert data_slices
    const sliceRowsToInsert: Array<typeof schema.dataSlices.$inferInsert> = bundle.slices.map(
      (sl, idx) => {
        const ts = new Date(baseEpoch + 1000 + idx);
        const mappedRegionId =
          typeof sl.regionId === 'string' && sl.regionId
            ? (anchorIdMap.get(sl.regionId) ?? sl.regionId)
            : null;
        const mappedKeyframeId =
          typeof sl.keyframeId === 'string' && sl.keyframeId
            ? (anchorIdMap.get(sl.keyframeId) ?? sl.keyframeId)
            : null;
        return {
          id: sliceIdMap.get(sl.id)!,
          projectId: targetProjectId,
          sourceId: sourceIdMap.get(sl.sourceId)!,
          anchorId: sliceAnchorIdByOldSliceId.get(sl.id)!,
          method: typeof sl.method === 'string' && sl.method ? sl.method : 'text_span',
          locator: typeof sl.locator === 'string' ? sl.locator : '',
          headline: typeof sl.headline === 'string' ? sl.headline : '',
          summary: typeof sl.summary === 'string' ? sl.summary : '',
          fieldsJson: Array.isArray(sl.fields)
            ? sl.fields
                .filter((f): f is { label: string; value: string } => isPlainRecord(f))
                .map((f) => ({
                  label: typeof f.label === 'string' ? f.label : '',
                  value: typeof f.value === 'string' ? f.value : '',
                }))
            : [],
          signals: Array.isArray(sl.signals)
            ? sl.signals.filter((s): s is string => typeof s === 'string')
            : [],
          themeIds: Array.isArray(sl.themes)
            ? sl.themes.filter((t): t is string => typeof t === 'string')
            : [],
          epistemicBoundary: typeof sl.boundary === 'string' ? sl.boundary : '',
          rawQuote: typeof sl.rawQuote === 'string' ? sl.rawQuote : null,
          highlightSpan: typeof sl.highlightSpan === 'string' ? sl.highlightSpan : null,
          audioRangeJson:
            Array.isArray(sl.audioRangeSec) && sl.audioRangeSec.length === 2
              ? ([Number(sl.audioRangeSec[0]), Number(sl.audioRangeSec[1])] as [number, number])
              : null,
          videoRangeJson:
            Array.isArray(sl.videoRangeSec) && sl.videoRangeSec.length === 2
              ? ([Number(sl.videoRangeSec[0]), Number(sl.videoRangeSec[1])] as [number, number])
              : null,
          regionId: mappedRegionId,
          keyframeId: mappedKeyframeId,
          focused: typeof sl.focused === 'boolean' ? sl.focused : true,
          isStagedPreset: false,
          presetId: null,
          embedding: null,
          embeddingSpaceId: null,
          sortOrder: idx,
          createdAt: ts,
          updatedAt: ts,
        };
      },
    );
    await insertInChunks(tx, schema.dataSlices, sliceRowsToInsert);

    // 6. Insert ontology_entity_types & ontology_relation_types
    const entityTypeRowsToInsert: Array<typeof schema.ontologyEntityTypes.$inferInsert> =
      bundle.ontologyPool.entityTypes.map((et, idx) => ({
        id: entityTypeIdMap.get(et.id)!,
        projectId: targetProjectId,
        name: et.name,
        color: (typeof et.color === 'string' && VALID_ENTITY_COLOR_KEYS.has(et.color)
          ? et.color
          : 'teal') as EntityColorKey,
        description: typeof et.description === 'string' ? et.description : '',
        examples: typeof et.examples === 'string' ? et.examples : '',
        origin: et.origin === 'user' ? 'user' : 'agent',
        sortOrder: idx,
        createdAt: new Date(baseEpoch + idx),
        updatedAt: new Date(baseEpoch + idx),
      }));
    await insertInChunks(tx, schema.ontologyEntityTypes, entityTypeRowsToInsert);

    const relationTypeRowsToInsert: Array<typeof schema.ontologyRelationTypes.$inferInsert> =
      bundle.ontologyPool.relationTypes.map((rt, idx) => ({
        id: relationTypeIdMap.get(rt.id)!,
        projectId: targetProjectId,
        name: rt.name,
        label: typeof rt.label === 'string' ? rt.label : rt.name,
        fromTypeId: entityTypeIdMap.get(rt.fromTypeId)!,
        toTypeId: entityTypeIdMap.get(rt.toTypeId)!,
        description: typeof rt.description === 'string' ? rt.description : '',
        isSymmetric: Boolean(rt.isSymmetric),
        origin: rt.origin === 'user' ? 'user' : 'agent',
        sortOrder: idx,
        createdAt: new Date(baseEpoch + idx),
        updatedAt: new Date(baseEpoch + idx),
      }));
    await insertInChunks(tx, schema.ontologyRelationTypes, relationTypeRowsToInsert);

    // 7. Insert ontology_lenses & lens_type_memberships
    const lensRowsToInsert: Array<typeof schema.ontologyLenses.$inferInsert> =
      normalizedLenses.map(({ lens, slug, newId }, idx) => ({
        id: newId,
        projectId: targetProjectId,
        slug,
        name: typeof lens.name === 'string' ? lens.name : slug,
        shortLabel: typeof lens.shortLabel === 'string' ? lens.shortLabel : slug,
        tagline: typeof lens.tagline === 'string' ? lens.tagline : '',
        description: typeof lens.description === 'string' ? lens.description : '',
        origin:
          lens.origin === 'seed' || lens.origin === 'user' ? lens.origin : 'agent',
        sortOrder: idx,
        createdAt: new Date(baseEpoch + idx),
        updatedAt: new Date(baseEpoch + idx),
      }));
    await insertInChunks(tx, schema.ontologyLenses, lensRowsToInsert);

    // Match raw membership.lensId (which may be a DB lens PK like 'case04-lens-balanced' or 'LENS-...')
    // against normalizedLenses (whose exported `id` was projected to `slug`).
    const resolvedLensSlugByRawId = resolveBundleMembershipLenses(
      normalizedLenses.map((entry) => ({
        id: entry.lens.id,
        slug: entry.slug,
        entityTypes: entry.lens.entityTypes,
        relationTypes: entry.lens.relationTypes,
      })),
      bundle.ontologyPool.memberships,
    );
    const resolvedMembershipLensId = new Map<string, string>();
    for (const [rawLensId, slug] of resolvedLensSlugByRawId.entries()) {
      const newLensId = lensSlugToNewId.get(slug);
      if (newLensId) {
        resolvedMembershipLensId.set(rawLensId, newLensId);
      }
    }

    const membershipRowsToInsert: Array<typeof schema.lensTypeMemberships.$inferInsert> = [];
    for (let idx = 0; idx < bundle.ontologyPool.memberships.length; idx++) {
      const m = bundle.ontologyPool.memberships[idx]!;
      const mappedLensId = resolvedMembershipLensId.get(m.lensId);
      if (!mappedLensId) continue;
      if (m.memberKind === 'entity') {
        const mappedEntityId = m.entityTypeId ? entityTypeIdMap.get(m.entityTypeId) : undefined;
        if (!mappedEntityId) continue;
        membershipRowsToInsert.push({
          id: allocMembershipId(m.id),
          projectId: targetProjectId,
          lensId: mappedLensId,
          memberKind: 'entity',
          entityTypeId: mappedEntityId,
          relationTypeId: null,
          overrideName: m.overrideName ?? null,
          overrideLabel: null,
          overrideDescription: m.overrideDescription ?? null,
          overrideExamples: m.overrideExamples ?? null,
          sortOrder:
            typeof m.sortOrder === 'number' && Number.isFinite(m.sortOrder)
              ? m.sortOrder
              : idx,
        });
      } else if (m.memberKind === 'relation') {
        const mappedRelId = m.relationTypeId ? relationTypeIdMap.get(m.relationTypeId) : undefined;
        if (!mappedRelId) continue;
        membershipRowsToInsert.push({
          id: allocMembershipId(m.id),
          projectId: targetProjectId,
          lensId: mappedLensId,
          memberKind: 'relation',
          entityTypeId: null,
          relationTypeId: mappedRelId,
          overrideName: m.overrideName ?? null,
          overrideLabel: m.overrideLabel ?? null,
          overrideDescription: m.overrideDescription ?? null,
          overrideExamples: null,
          sortOrder:
            typeof m.sortOrder === 'number' && Number.isFinite(m.sortOrder)
              ? m.sortOrder
              : idx,
        });
      }
    }
    if (membershipRowsToInsert.length === 0 && normalizedLenses.length > 0) {
      for (const entry of normalizedLenses) {
        (entry.lens.entityTypes ?? []).forEach((et, eIdx) => {
          const mappedEtId = entityTypeIdMap.get(et.id);
          if (!mappedEtId) return;
          membershipRowsToInsert.push({
            id: allocMembershipId(),
            projectId: targetProjectId,
            lensId: entry.newId,
            memberKind: 'entity',
            entityTypeId: mappedEtId,
            relationTypeId: null,
            overrideName: null,
            overrideLabel: null,
            overrideDescription: null,
            overrideExamples: null,
            sortOrder: eIdx,
          });
        });
        (entry.lens.relationTypes ?? []).forEach((rt, rIdx) => {
          const mappedRtId = relationTypeIdMap.get(rt.id);
          if (!mappedRtId) return;
          membershipRowsToInsert.push({
            id: allocMembershipId(),
            projectId: targetProjectId,
            lensId: entry.newId,
            memberKind: 'relation',
            entityTypeId: null,
            relationTypeId: mappedRtId,
            overrideName: null,
            overrideLabel: null,
            overrideDescription: null,
            overrideExamples: null,
            sortOrder: rIdx,
          });
        });
      }
    }
    await insertInChunks(tx, schema.lensTypeMemberships, membershipRowsToInsert);

    // 8. Two-pass canonical_nodes insertion (mergedIntoId: null first, then update self-FK)
    const nodeRowsToInsert: Array<typeof schema.canonicalNodes.$inferInsert> =
      bundle.knowledgeGraph.canonicalNodes.map((node, idx) => ({
        id: nodeIdMap.get(node.id)!,
        projectId: targetProjectId,
        canonicalName: typeof node.canonicalName === 'string' ? node.canonicalName : node.id,
        aliases: Array.isArray(node.aliases)
          ? node.aliases.filter((a): a is string => typeof a === 'string')
          : [],
        primaryTypeId: entityTypeIdMap.get(node.primaryTypeId)!,
        description: typeof node.description === 'string' ? node.description : '',
        layoutX:
          typeof node.layoutX === 'number' && Number.isFinite(node.layoutX) ? node.layoutX : 0,
        layoutY:
          typeof node.layoutY === 'number' && Number.isFinite(node.layoutY) ? node.layoutY : 0,
        mergedIntoId: null,
        embedding: null,
        embeddingSpaceId: null,
        createdAt: new Date(baseEpoch + 2000 + idx),
        updatedAt: new Date(baseEpoch + 2000 + idx),
      }));
    await insertInChunks(tx, schema.canonicalNodes, nodeRowsToInsert);

    for (const node of bundle.knowledgeGraph.canonicalNodes) {
      if (!node.mergedIntoId) continue;
      const newId = nodeIdMap.get(node.id);
      const targetMergedIntoId = nodeIdMap.get(node.mergedIntoId);
      if (newId && targetMergedIntoId && newId !== targetMergedIntoId) {
        await tx
          .update(schema.canonicalNodes)
          .set({ mergedIntoId: targetMergedIntoId })
          .where(
            and(
              eq(schema.canonicalNodes.projectId, targetProjectId),
              eq(schema.canonicalNodes.id, newId),
            ),
          );
      }
    }

    // 9. Insert entity_mentions
    const mentionRowsToInsert: Array<typeof schema.entityMentions.$inferInsert> =
      bundle.knowledgeGraph.mentions.map((m, idx) => ({
        id: mentionIdMap.get(m.id)!,
        projectId: targetProjectId,
        canonicalNodeId: nodeIdMap.get(m.canonicalNodeId)!,
        canonicalName: typeof m.canonicalName === 'string' ? m.canonicalName : '',
        entityTypeId: entityTypeIdMap.get(m.entityTypeId)!,
        sourceId: sourceIdMap.get(m.sourceId)!,
        sliceId: m.sliceId ? (sliceIdMap.get(m.sliceId) ?? null) : null,
        anchorId: m.anchorId ? (anchorIdMap.get(m.anchorId) ?? null) : null,
        segmentId: m.segmentId ? (anchorIdMap.get(m.segmentId) ?? m.segmentId) : null,
        regionId: m.regionId ? (anchorIdMap.get(m.regionId) ?? m.regionId) : null,
        locator: typeof m.locator === 'string' ? m.locator : '',
        excerpt: typeof m.excerpt === 'string' ? m.excerpt : '',
        confidence:
          typeof m.confidence === 'number' && Number.isFinite(m.confidence) ? m.confidence : 0.9,
        rationale: typeof m.rationale === 'string' ? m.rationale : '',
        status: (typeof m.status === 'string' && VALID_VERIFICATION_STATUSES.has(m.status)
          ? m.status
          : 'verified') as VerificationStatus,
        isStagedPreset: false,
        presetId: null,
        createdAt: new Date(baseEpoch + 3000 + idx),
        updatedAt: new Date(baseEpoch + 3000 + idx),
      }));
    await insertInChunks(tx, schema.entityMentions, mentionRowsToInsert);

    // 10. Insert relation_triples & triple_slices
    const tripleRowsToInsert: Array<typeof schema.relationTriples.$inferInsert> =
      relationsToInsert.map((rel, idx) => ({
        id: relationIdMap.get(rel.id)!,
        projectId: targetProjectId,
        relationTypeId: relationTypeIdMap.get(rel.relationTypeId)!,
        fromNodeId: nodeIdMap.get(rel.fromNodeId)!,
        toNodeId: nodeIdMap.get(rel.toNodeId)!,
        edgeNature: (typeof rel.edgeNature === 'string' &&
        VALID_EDGE_NATURES.has(rel.edgeNature)
          ? rel.edgeNature
          : rel.status === 'suggested' || rel.trustTier === 'high_stakes'
            ? 'hypothesis'
            : 'observed') as EdgeNature,
        status: (typeof rel.status === 'string' && VALID_VERIFICATION_STATUSES.has(rel.status)
          ? rel.status
          : 'verified') as VerificationStatus,
        trustTier: (typeof rel.trustTier === 'string' && VALID_TRUST_TIERS.has(rel.trustTier)
          ? rel.trustTier
          : 'routine') as TrustTier,
        evidenceNote: typeof rel.evidenceNote === 'string' ? rel.evidenceNote : '',
        judgmentReason: typeof rel.judgmentReason === 'string' ? rel.judgmentReason : null,
        confidence:
          typeof rel.confidence === 'number' && Number.isFinite(rel.confidence)
            ? rel.confidence
            : 0.9,
        sourceIds: Array.isArray(rel.sourceIds)
          ? rel.sourceIds
              .map((sid) => sourceIdMap.get(sid))
              .filter((sid): sid is string => Boolean(sid))
          : [],
        active: true,
        origin: 'agent',
        isStagedPreset: false,
        presetId: null,
        createdAt: new Date(baseEpoch + 4000 + idx),
        updatedAt: new Date(baseEpoch + 4000 + idx),
      }));
    await insertInChunks(tx, schema.relationTriples, tripleRowsToInsert);

    const insertedTripleSlicePairs = new Set<string>();
    const tripleSliceRowsToInsert: Array<typeof schema.tripleSlices.$inferInsert> = [];
    for (let idx = 0; idx < bundle.knowledgeGraph.tripleSlices.length; idx++) {
      const ts = bundle.knowledgeGraph.tripleSlices[idx]!;
      const newTripleId = relationIdMap.get(ts.tripleId);
      const newSliceId = sliceIdMap.get(ts.sliceId);
      const newSourceId =
        (ts.sourceId ? sourceIdMap.get(ts.sourceId) : undefined) ??
        (newSliceId ? sliceNewSourceMap.get(newSliceId) : undefined);
      if (!newTripleId || !newSliceId || !newSourceId) continue;
      const pairKey = `${newTripleId}|${newSliceId}`;
      insertedTripleSlicePairs.add(pairKey);
      tripleSliceRowsToInsert.push({
        id: allocTripleSliceId(ts.id),
        projectId: targetProjectId,
        tripleId: newTripleId,
        sliceId: newSliceId,
        sourceId: newSourceId,
        sortOrder:
          typeof ts.sortOrder === 'number' && Number.isFinite(ts.sortOrder)
            ? ts.sortOrder
            : idx,
      });
    }
    for (const rel of relationsToInsert) {
      const newTripleId = relationIdMap.get(rel.id)!;
      const relSliceIds = Array.isArray(rel.sliceIds) ? rel.sliceIds : [];
      for (let sIdx = 0; sIdx < relSliceIds.length; sIdx++) {
        const oldSliceId = relSliceIds[sIdx]!;
        const newSliceId = sliceIdMap.get(oldSliceId);
        const newSourceId = newSliceId ? sliceNewSourceMap.get(newSliceId) : undefined;
        if (!newSliceId || !newSourceId) continue;
        const pairKey = `${newTripleId}|${newSliceId}`;
        if (insertedTripleSlicePairs.has(pairKey)) continue;
        insertedTripleSlicePairs.add(pairKey);
        tripleSliceRowsToInsert.push({
          id: allocTripleSliceId(),
          projectId: targetProjectId,
          tripleId: newTripleId,
          sliceId: newSliceId,
          sourceId: newSourceId,
          sortOrder: sIdx,
        });
      }
    }
    await insertInChunks(tx, schema.tripleSlices, tripleSliceRowsToInsert);

    // 11. Insert user_graph_overrides (remapping target IDs, payload IDs, and preserving monotonic chronological order)
    let prevOverrideMs = baseEpoch + 4500;
    const overrideRowsToInsert: Array<typeof schema.userGraphOverrides.$inferInsert> = [];
    for (const ov of bundle.knowledgeGraph.overrides) {
      if (typeof ov.overrideKind !== 'string' || !VALID_OVERRIDE_KINDS.has(ov.overrideKind)) {
        continue;
      }
      const parsedMs = ov.createdAt ? Date.parse(ov.createdAt) : Number.NaN;
      const ovMs =
        Number.isFinite(parsedMs) && parsedMs > prevOverrideMs ? parsedMs : prevOverrideMs + 1;
      prevOverrideMs = ovMs;

      const rawPayload = isPlainRecord(ov.payload) ? ov.payload : {};
      const remappedPayload: UserGraphOverridePayloadJson = {
        ...(typeof rawPayload.newName === 'string' ? { newName: rawPayload.newName } : {}),
        ...(Array.isArray(rawPayload.aliases)
          ? { aliases: rawPayload.aliases.filter((a): a is string => typeof a === 'string') }
          : {}),
        ...(typeof rawPayload.newEntityTypeId === 'string'
          ? {
              newEntityTypeId:
                entityTypeIdMap.get(rawPayload.newEntityTypeId) ?? rawPayload.newEntityTypeId,
            }
          : {}),
        ...(typeof rawPayload.edgeNature === 'string' &&
        VALID_EDGE_NATURES.has(rawPayload.edgeNature)
          ? { edgeNature: rawPayload.edgeNature as EdgeNature }
          : {}),
        ...(typeof rawPayload.status === 'string' &&
        VALID_VERIFICATION_STATUSES.has(rawPayload.status)
          ? { status: rawPayload.status as VerificationStatus }
          : {}),
        ...(typeof rawPayload.evidenceNote === 'string'
          ? { evidenceNote: rawPayload.evidenceNote }
          : {}),
        ...(typeof rawPayload.judgmentReason === 'string'
          ? { judgmentReason: rawPayload.judgmentReason }
          : {}),
        ...(Array.isArray(rawPayload.sliceIds)
          ? {
              sliceIds: rawPayload.sliceIds
                .filter((id): id is string => typeof id === 'string')
                .map((id) => sliceIdMap.get(id) ?? id),
            }
          : {}),
        ...(Array.isArray(rawPayload.sourceIds)
          ? {
              sourceIds: rawPayload.sourceIds
                .filter((id): id is string => typeof id === 'string')
                .map((id) => sourceIdMap.get(id) ?? id),
            }
          : {}),
        ...(typeof rawPayload.confidence === 'number' && Number.isFinite(rawPayload.confidence)
          ? { confidence: rawPayload.confidence }
          : {}),
      };

      overrideRowsToInsert.push({
        id: overrideIdMap.get(ov.id)!,
        projectId: targetProjectId,
        overrideKind: ov.overrideKind,
        targetNodeId: ov.targetNodeId ? (nodeIdMap.get(ov.targetNodeId) ?? ov.targetNodeId) : null,
        mergedIntoNodeId: ov.mergedIntoNodeId
          ? (nodeIdMap.get(ov.mergedIntoNodeId) ?? ov.mergedIntoNodeId)
          : null,
        targetEdgeId: remapEdgeId(ov.targetEdgeId),
        fromNodeId: ov.fromNodeId ? (nodeIdMap.get(ov.fromNodeId) ?? ov.fromNodeId) : null,
        relationTypeId: ov.relationTypeId
          ? (relationTypeIdMap.get(ov.relationTypeId) ?? ov.relationTypeId)
          : null,
        toNodeId: ov.toNodeId ? (nodeIdMap.get(ov.toNodeId) ?? ov.toNodeId) : null,
        payloadJson: remappedPayload,
        reason: typeof ov.reason === 'string' ? ov.reason : '',
        active: ov.active !== false,
        createdAt: new Date(ovMs),
      });
    }
    await insertInChunks(tx, schema.userGraphOverrides, overrideRowsToInsert);

    // Helper for rewriting artifact citations & evidence gaps
    const rewriteArtifactSections = (rawSections: unknown) => {
      if (!Array.isArray(rawSections)) return [];
      return rawSections
        .filter((sec): sec is Record<string, unknown> => isPlainRecord(sec))
        .map((sec) => ({
          heading: typeof sec.heading === 'string' ? sec.heading : '',
          takeaway: typeof sec.takeaway === 'string' ? sec.takeaway : '',
          body: typeof sec.body === 'string' ? sec.body : '',
          citedNodeIds: Array.isArray(sec.citedNodeIds)
            ? sec.citedNodeIds
                .filter((x): x is string => typeof x === 'string')
                .map((id) => nodeIdMap.get(id) ?? id)
            : [],
          citedEdgeIds: Array.isArray(sec.citedEdgeIds)
            ? sec.citedEdgeIds
                .filter((x): x is string => typeof x === 'string')
                .map((id) => remapEdgeId(id) ?? id)
            : [],
        }));
    };

    const rewriteEvidenceGaps = (rawGaps: unknown): EvidenceGapAction[] => {
      if (!Array.isArray(rawGaps)) return [];
      return rawGaps
        .filter((g): g is Record<string, unknown> => isPlainRecord(g))
        .map((g, gIdx) => {
          const actionType: EvidenceGapAction['actionType'] =
            g.actionType === 'ingest_preset' ||
            g.actionType === 'review_lead' ||
            g.actionType === 'open_add_source'
              ? g.actionType
              : 'open_add_source';
          const rawPayload = typeof g.payload === 'string' ? g.payload : '';
          const payload =
            actionType === 'review_lead' && rawPayload
              ? (remapEdgeId(rawPayload) ?? rawPayload)
              : rawPayload;
          return {
            id: typeof g.id === 'string' && g.id.trim() ? g.id : `gap-${gIdx + 1}`,
            label: typeof g.label === 'string' ? g.label : '',
            detail: typeof g.detail === 'string' ? g.detail : '',
            actionType,
            payload,
          };
        });
    };

    // 12. Two-pass artifacts insertion (parentArtifactId: null first, then update self-FK)
    const maxVersionByKind = new Map<DeliverableKind, number>();
    const usedVersionByKind = new Map<DeliverableKind, Set<number>>();
    const artifactRowsToInsert: Array<typeof schema.artifacts.$inferInsert> = [];
    const artifactParentUpdates: Array<{ newId: string; parentNewId: string }> = [];

    for (let idx = 0; idx < bundle.artifacts.length; idx++) {
      const art = bundle.artifacts[idx]!;
      const oldId = typeof art.id === 'string' && art.id.trim() ? art.id.trim() : '';
      const newId = oldId ? artifactIdMap.get(oldId)! : allocArtifactId();
      const kind: DeliverableKind =
        typeof art.kind === 'string' && VALID_ARTIFACT_KINDS.has(art.kind)
          ? (art.kind as DeliverableKind)
          : 'custom';
      const usedVers = usedVersionByKind.get(kind) ?? new Set<number>();
      let ver =
        typeof art.versionNo === 'number' && Number.isFinite(art.versionNo) && art.versionNo >= 1
          ? Math.floor(art.versionNo)
          : (maxVersionByKind.get(kind) ?? 0) + 1;
      while (usedVers.has(ver)) {
        ver = (maxVersionByKind.get(kind) ?? ver) + 1;
      }
      usedVers.add(ver);
      usedVersionByKind.set(kind, usedVers);
      maxVersionByKind.set(kind, Math.max(maxVersionByKind.get(kind) ?? 0, ver));

      const parsedCreated = art.createdAt ? Date.parse(art.createdAt) : Number.NaN;
      const createdDate = Number.isFinite(parsedCreated)
        ? new Date(parsedCreated)
        : new Date(baseEpoch + 5000 + idx);

      artifactRowsToInsert.push({
        id: newId,
        projectId: targetProjectId,
        kind,
        versionNo: ver,
        parentArtifactId: null,
        customPrompt: typeof art.customPrompt === 'string' ? art.customPrompt : null,
        title: typeof art.title === 'string' ? art.title : 'Untitled Report',
        subtitle: typeof art.subtitle === 'string' ? art.subtitle : '',
        generatedAtVersion:
          typeof art.generatedAtVersion === 'number' && Number.isFinite(art.generatedAtVersion)
            ? art.generatedAtVersion
            : 1,
        groundedNodeCount:
          typeof art.groundedNodeCount === 'number' && Number.isFinite(art.groundedNodeCount)
            ? art.groundedNodeCount
            : 0,
        groundedEdgeCount:
          typeof art.groundedEdgeCount === 'number' && Number.isFinite(art.groundedEdgeCount)
            ? art.groundedEdgeCount
            : 0,
        sectionsJson: rewriteArtifactSections(art.sections),
        evidenceGapsJson: rewriteEvidenceGaps(art.evidenceGaps),
        markdownContent: typeof art.markdownContent === 'string' ? art.markdownContent : '',
        createdAt: createdDate,
      });

      if (typeof art.parentArtifactId === 'string' && art.parentArtifactId.trim()) {
        const parentNewId = artifactIdMap.get(art.parentArtifactId.trim());
        if (parentNewId && parentNewId !== newId) {
          artifactParentUpdates.push({ newId, parentNewId });
        }
      }
    }
    await insertInChunks(tx, schema.artifacts, artifactRowsToInsert);
    for (const upd of artifactParentUpdates) {
      await tx
        .update(schema.artifacts)
        .set({ parentArtifactId: upd.parentNewId })
        .where(
          and(
            eq(schema.artifacts.projectId, targetProjectId),
            eq(schema.artifacts.id, upd.newId),
          ),
        );
    }

    // 13. Insert agent_messages (rewriting artifactId, action chip payloads, and embedded artifact snapshot)
    const messageRowsToInsert: Array<typeof schema.agentMessages.$inferInsert> =
      bundle.agentMessages.map((msg, idx) => {
        const remappedArtifactId =
          typeof msg.artifactId === 'string' && msg.artifactId.trim()
            ? (artifactIdMap.get(msg.artifactId.trim()) ?? null)
            : null;
        const remappedActions: AgentActionChip[] | null = Array.isArray(msg.actions)
          ? msg.actions.map((act) => {
              let payload = act.payload;
              if (act.actionType === 'inspect_slice') {
                payload = sliceIdMap.get(payload) ?? payload;
              } else if (act.actionType === 'inspect_source') {
                payload = sourceIdMap.get(payload) ?? payload;
              } else if (act.actionType === 'approve_lead') {
                payload = remapEdgeId(payload) ?? payload;
              }
              return { ...act, payload };
            })
          : null;

        let remappedSnapshot: GeneratedArtifact | null = null;
        if (msg.artifact && isPlainRecord(msg.artifact)) {
          const snap = msg.artifact;
          const snapId =
            typeof snap.id === 'string' && snap.id.trim()
              ? (artifactIdMap.get(snap.id.trim()) ?? snap.id.trim())
              : undefined;
          const snapParentId =
            typeof snap.parentArtifactId === 'string' && snap.parentArtifactId.trim()
              ? (artifactIdMap.get(snap.parentArtifactId.trim()) ?? null)
              : null;
          remappedSnapshot = {
            ...snap,
            ...(snapId ? { id: snapId } : {}),
            parentArtifactId: snapParentId,
            sections: rewriteArtifactSections(snap.sections),
            evidenceGaps: rewriteEvidenceGaps(snap.evidenceGaps),
          };
        }

        return {
          id: messageIdMap.get(msg.id)!,
          projectId: targetProjectId,
          role: msg.role === 'user' ? 'user' : 'agent',
          timestamp: typeof msg.timestamp === 'string' ? msg.timestamp : '',
          stage: msg.stage ?? null,
          text: typeof msg.text === 'string' ? msg.text : '',
          actionsJson: remappedActions,
          pageUpdateJson: msg.pageUpdate ?? null,
          artifactId: remappedArtifactId,
          artifactSnapshotJson: remappedSnapshot,
          artifactMarkdown:
            typeof msg.artifactMarkdown === 'string' ? msg.artifactMarkdown : null,
          modelSetupCard: Boolean(msg.modelSetupCard),
          sortOrder: idx,
          createdAt: new Date(baseEpoch + 6000 + idx),
        };
      });
    await insertInChunks(tx, schema.agentMessages, messageRowsToInsert);

    const [project, workspace] = await Promise.all([
      buildProjectSummary(tx, projectRow),
      hydrateWorkspaceState(tx, targetProjectId),
    ]);

    const summary: ImportProjectSummary = {
      mode,
      projectId: targetProjectId,
      sourceCount: project.sourceCount,
      sliceCount: project.sliceCount,
      nodeCount: project.nodeCount,
      edgeCount: project.edgeCount,
      artifactCount: artifactRowsToInsert.length,
      messageCount: messageRowsToInsert.length,
      missingBlobSourceCount: missingBlobSources.length,
      missingBlobSources,
    };

      nextProjectCommitSeq += 1;
      return {
        project,
        workspace,
        summary,
        missingBlobSources,
        commitSeq: nextProjectCommitSeq,
      };
    });
    endActiveProjectMutationSuccess(
      db,
      result.project.isActive ? result.project.id : null,
      result.commitSeq,
      result.project.isActive,
    );
    return {
      project: result.project,
      workspace: result.workspace,
      summary: result.summary,
      missingBlobSources: result.missingBlobSources,
    };
  } catch (err) {
    endActiveProjectMutationFailure(db);
    throw err;
  }
}

export type SourceMediaFamily = 'image' | 'pdf' | 'audio' | 'video' | 'text';

const TEXT_UPLOAD_MIMES: ReadonlySet<string> = new Set([
  'text/plain',
  'text/markdown',
  'text/x-markdown',
  'application/markdown',
  'text/csv',
  'text/tab-separated-values',
]);

function cleanMediaMimeType(mimeType?: string | null): string {
  return (mimeType ?? '').split(';')[0]!.trim().toLowerCase();
}

function lowerPosixExtname(filename?: string | null): string {
  const normalized = (filename ?? '').trim().replace(/\\/g, '/');
  return normalized ? path.posix.extname(normalized).toLowerCase() : '';
}

export function classifySourceMediaFamily(input: {
  modality: SourceModality;
  mimeType?: string | null;
  filename?: string | null;
}): SourceMediaFamily {
  if (input.modality === 'image') return 'image';
  if (input.modality === 'audio') return 'audio';
  if (input.modality === 'video') return 'video';
  const cleanMime = cleanMediaMimeType(input.mimeType);
  const ext = lowerPosixExtname(input.filename);
  if (cleanMime === 'application/pdf' || ext === '.pdf') {
    return 'pdf';
  }
  return 'text';
}

export function classifyUploadedMediaFamily(input: {
  mimeType?: string | null;
  filename?: string | null;
}): SourceMediaFamily | null {
  const cleanMime = cleanMediaMimeType(input.mimeType);
  const ext = lowerPosixExtname(input.filename);
  if (cleanMime === 'application/pdf' || ext === '.pdf') {
    return 'pdf';
  }
  if (cleanMime.startsWith('image/')) {
    return 'image';
  }
  if (cleanMime.startsWith('audio/')) {
    return 'audio';
  }
  if (cleanMime.startsWith('video/')) {
    return 'video';
  }
  if (TEXT_UPLOAD_MIMES.has(cleanMime)) {
    return 'text';
  }
  return null;
}

function describeMediaFamilyLabel(family: SourceMediaFamily | 'unknown'): string {
  switch (family) {
    case 'image':
      return 'an image file';
    case 'pdf':
      return 'a PDF document';
    case 'audio':
      return 'an audio file';
    case 'video':
      return 'a video file';
    case 'text':
      return 'a text document';
    case 'unknown':
      return 'an unrecognized file type';
  }
}

export class IncompatibleMediaTypeError extends Error {
  public readonly statusCode = 422;
  public readonly code = 'INCOMPATIBLE_MEDIA_TYPE';
  public readonly expectedModality: SourceModality;
  public readonly expectedMediaFamily: SourceMediaFamily;
  public readonly actualMediaFamily: SourceMediaFamily | 'unknown';
  public readonly actualMimeType: string;

  constructor(params: {
    expectedModality: SourceModality;
    expectedMediaFamily: SourceMediaFamily;
    actualMediaFamily: SourceMediaFamily | 'unknown';
    actualMimeType: string;
    message?: string;
  }) {
    const cleanActualMime = cleanMediaMimeType(params.actualMimeType) || 'application/octet-stream';
    super(
      params.message ??
        `Incompatible media type: this source expects ${describeMediaFamilyLabel(params.expectedMediaFamily)}, but received ${describeMediaFamilyLabel(params.actualMediaFamily)} (${cleanActualMime}).`,
    );
    this.name = 'IncompatibleMediaTypeError';
    this.expectedModality = params.expectedModality;
    this.expectedMediaFamily = params.expectedMediaFamily;
    this.actualMediaFamily = params.actualMediaFamily;
    this.actualMimeType = cleanActualMime;
  }
}

export class SourceNotFoundError extends Error {
  public readonly statusCode = 404;
  public readonly code = 'SOURCE_NOT_FOUND';

  constructor(projectId: string, sourceId: string) {
    super(`Source "${sourceId}" not found in project "${projectId}".`);
    this.name = 'SourceNotFoundError';
  }
}

export interface RebindSourceBlobInDbParams {
  projectId: string;
  sourceId: string;
  filename: string;
  mimeType: string;
  blobKey: string;
  sizeBytes: number;
}

export async function rebindSourceBlobInDb(
  db: AppDatabase,
  params: RebindSourceBlobInDbParams,
): Promise<{ previousBlobKey: string | null }> {
  const { projectId, sourceId, filename, mimeType, blobKey, sizeBytes } = params;
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('fieldnotes:curation'), hashtext(${projectId}))`,
    );

    const projectRows = await tx
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId))
      .limit(1);
    const projectRow = projectRows[0];
    if (!projectRow) {
      throw new ProjectNotFoundError(projectId);
    }

    const sourceRows = await tx
      .select()
      .from(schema.sources)
      .where(
        and(
          eq(schema.sources.projectId, projectId),
          eq(schema.sources.id, sourceId),
        ),
      )
      .limit(1);
    const existingSource = sourceRows[0];
    if (!existingSource) {
      throw new SourceNotFoundError(projectId, sourceId);
    }

    const expectedMediaFamily = classifySourceMediaFamily({
      modality: existingSource.modality,
      mimeType: existingSource.mimeType,
      filename: existingSource.filename,
    });
    const actualMediaFamily = classifyUploadedMediaFamily({ mimeType, filename });
    if (!actualMediaFamily || actualMediaFamily !== expectedMediaFamily) {
      throw new IncompatibleMediaTypeError({
        expectedModality: existingSource.modality,
        expectedMediaFamily,
        actualMediaFamily: actualMediaFamily ?? 'unknown',
        actualMimeType: cleanMediaMimeType(mimeType) || 'application/octet-stream',
      });
    }

    const now = new Date();
    const previousBlobKey = existingSource.blobKey ?? null;
    const mediaUrl =
      '/api/projects/' +
      encodeURIComponent(projectId) +
      '/sources/' +
      encodeURIComponent(sourceId) +
      '/media';
    const imageUrl = existingSource.modality === 'image' ? mediaUrl : existingSource.imageUrl;

    await tx
      .update(schema.sources)
      .set({
        filename,
        mimeType,
        blobKey,
        hasBlob: true,
        sizeBytes,
        mediaUrl,
        imageUrl,
        ingestStatus: 'ready',
        ingestError: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.sources.projectId, projectId),
          eq(schema.sources.id, sourceId),
        ),
      );

    const prevUi: schema.ProjectUiStateJson = isPlainRecord(projectRow.uiStateJson)
      ? { ...projectRow.uiStateJson }
      : {};
    if (Array.isArray(prevUi.missingBlobSourceIds)) {
      const filteredMissingIds = prevUi.missingBlobSourceIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && id !== sourceId);
      if (filteredMissingIds.length > 0) {
        prevUi.missingBlobSourceIds = filteredMissingIds;
      } else {
        delete prevUi.missingBlobSourceIds;
      }
    }
    if (typeof prevUi.seq === 'number' && Number.isFinite(prevUi.seq)) {
      prevUi.seq = prevUi.seq + 1;
    }

    await tx
      .update(schema.projects)
      .set({
        uiStateJson: prevUi,
        updatedAt: now,
      })
      .where(eq(schema.projects.id, projectId));

    return { previousBlobKey };
  });
}
