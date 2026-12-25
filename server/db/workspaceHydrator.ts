import crypto from 'node:crypto';
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';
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
  type SliceContentCategory,
  type SliceFocusThemeId,
  type SourceAnchorKind,
  type SourceModality,
  type SourcesSubPageId,
  type TextSegment,
  type TrustTier,
  type VerificationStatus,
  type VideoKeyframe,
} from '../../src/domain/data';
import type {
  AnchorBBoxJson,
  AnchorStructuredPayloadJson,
  ImportProjectMode,
  ImportProjectResponse,
  MissingBlobSourceInfo,
  ProjectExportBundle,
  ProjectSummary,
  UserGraphOverrideKind,
  UserGraphOverridePayloadJson,
  UserGraphOverrideRecord,
} from '../../src/domain/apiTypes';
import type { StudioState } from '../../src/domain/workspace';
import { GUEST_UID_RE, GuestError, hasGuestUidPrefix } from '../guest/contract';
import { BlobDeletionError, type BlobStorageAdapter } from '../storage/blobStorage';
import type { AppDatabase } from './client';
import * as schema from './schema';
import {
  classifySourceMediaFamily,
  classifyUploadedMediaFamily,
  cleanMediaMimeType,
  coerceDate,
  defaultProjectUiState,
  IncompatibleMediaTypeError,
  isLegacyArtifactKind,
  isPlainRecord,
  isPresetOntologyLensId,
  isPresetSliceFocusThemeId,
  isStaleProjectMediaUrl,
  LensNotFoundError,
  parseJsonValue,
  ProjectBundleValidationError,
  ProjectNotFoundError,
  resolveBundleMembershipLenses,
  SourceNotFoundError,
  VALID_ANCHOR_KINDS,
  VALID_ARTIFACT_KINDS,
  VALID_BUNDLE_MODALITIES,
  VALID_EDGE_NATURES,
  VALID_ENTITY_COLOR_KEYS,
  VALID_OVERRIDE_KINDS,
  VALID_SOURCES_SUBPAGES,
  VALID_TRUST_TIERS,
  VALID_VERIFICATION_STATUSES,
  validateAndNormalizeBundle,
  type SourceMediaFamily,
} from './hydratorShared';

export {
  classifySourceMediaFamily,
  classifyUploadedMediaFamily,
  IncompatibleMediaTypeError,
  LensNotFoundError,
  ProjectBundleValidationError,
  ProjectNotFoundError,
  SourceNotFoundError,
  type SourceMediaFamily,
};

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

const semanticTripleKey = (fromId: string, relTypeId: string, toId: string) => `${fromId}|${relTypeId}|${toId}`;
const promoteSuggestedMentions = (mentions: EntityMention[], endpoints: Set<string>) =>
  endpoints.size === 0
    ? mentions
    : mentions.map((m) => (endpoints.has(m.canonicalNodeId) && m.status === 'suggested' ? { ...m, status: 'verified' as const } : m));

/** Deterministic 7-step human governance override engine (merge, delete, rename/retype, edge ops, dedup). */
export function applyUserGraphOverrides(input: ApplyUserGraphOverridesInput): ApplyUserGraphOverridesOutput {
  const activeOverrides = input.overrides.filter((ov) => ov.active !== false);
  const redirectMap = new Map<string, string>();
  const resolveNodeId = (startId: string): string => {
    let curr = startId;
    const visited = new Set<string>([curr]);
    while (redirectMap.has(curr)) {
      const next = redirectMap.get(curr);
      if (!next || visited.has(next)) break;
      visited.add(next);
      curr = next;
    }
    return curr;
  };
  const addMergeRedirect = (fromId: string, intoId: string) => {
    if (!fromId || !intoId || fromId === intoId) return;
    const target = resolveNodeId(intoId);
    if (target !== fromId) redirectMap.set(fromId, target);
  };

  for (const [nodeId, mergedIntoId] of input.nodeMergedIntoMap?.entries() ?? []) {
    if (mergedIntoId) addMergeRedirect(nodeId, mergedIntoId);
  }
  for (const ov of activeOverrides) {
    if (ov.overrideKind === 'merge_node' && ov.targetNodeId && ov.mergedIntoNodeId) addMergeRedirect(ov.targetNodeId, ov.mergedIntoNodeId);
  }

  const rawNodeById = new Map(input.canonicalNodes.map((n) => [n.id, { ...n, aliases: n.aliases ? [...n.aliases] : undefined }]));
  for (const srcId of redirectMap.keys()) {
    const destId = resolveNodeId(srcId);
    const src = rawNodeById.get(srcId);
    const dest = rawNodeById.get(destId);
    if (destId === srcId || !src || !dest) continue;
    const merged = Array.from(new Set([...(dest.aliases ?? []), src.canonicalName, ...(src.aliases ?? [])].filter((a) => a && a !== dest.canonicalName)));
    dest.aliases = merged.length > 0 ? merged : dest.aliases;
  }

  const deletedNodeIds = new Set<string>();
  for (const ov of activeOverrides) {
    if (ov.overrideKind === 'delete_node' && ov.targetNodeId) {
      deletedNodeIds.add(ov.targetNodeId);
      deletedNodeIds.add(resolveNodeId(ov.targetNodeId));
    }
  }
  const survivingNodeMap = new Map<string, CanonicalNodeMeta>();
  for (const [id, node] of rawNodeById.entries()) {
    if (resolveNodeId(id) === id && !deletedNodeIds.has(id)) survivingNodeMap.set(id, node);
  }

  let workingMentions: EntityMention[] = [];
  for (const m of input.mentions) {
    const targetId = resolveNodeId(m.canonicalNodeId);
    if (deletedNodeIds.has(m.canonicalNodeId) || deletedNodeIds.has(targetId)) continue;
    const target = survivingNodeMap.get(targetId);
    workingMentions.push(
      targetId !== m.canonicalNodeId && target
        ? { ...m, canonicalNodeId: target.id, canonicalName: target.canonicalName, entityTypeId: target.primaryTypeId }
        : { ...m },
    );
  }

  for (const ov of activeOverrides) {
    if (!ov.targetNodeId) continue;
    const resolvedId = resolveNodeId(ov.targetNodeId);
    if (deletedNodeIds.has(resolvedId)) continue;
    const node = survivingNodeMap.get(resolvedId);
    if (ov.overrideKind === 'rename_node') {
      const newName = ov.payload?.newName?.trim();
      if (!newName) continue;
      if (node) {
        const prev = node.canonicalName;
        node.canonicalName = newName;
        const aliases = Array.from(new Set([...(node.aliases ?? []), ...(ov.payload?.aliases ?? []), prev].filter((a) => a && a !== newName)));
        node.aliases = aliases.length > 0 ? aliases : node.aliases;
      }
      workingMentions = workingMentions.map((m) => (m.canonicalNodeId === resolvedId ? { ...m, canonicalName: newName } : m));
    } else if (ov.overrideKind === 'retype_node') {
      const newTypeId = ov.payload?.newEntityTypeId?.trim();
      if (!newTypeId) continue;
      if (node) node.primaryTypeId = newTypeId;
      workingMentions = workingMentions.map((m) => (m.canonicalNodeId === resolvedId ? { ...m, entityTypeId: newTypeId } : m));
    }
  }

  let workingRelations: WorkingTriple[] = [];
  for (const r of input.relations) {
    const nextFrom = resolveNodeId(r.fromNodeId);
    const nextTo = resolveNodeId(r.toNodeId);
    const dropped =
      deletedNodeIds.has(r.fromNodeId) ||
      deletedNodeIds.has(r.toNodeId) ||
      deletedNodeIds.has(nextFrom) ||
      deletedNodeIds.has(nextTo) ||
      nextFrom === nextTo;
    if (dropped) continue;
    workingRelations.push({
      ...r, fromNodeId: nextFrom, toNodeId: nextTo, sourceIds: [...r.sourceIds], sliceIds: [...r.sliceIds],
      ...(nextFrom !== r.fromNodeId || nextTo !== r.toNodeId ? { __endpointMerged: true } : {}),
    });
  }

  const selectedEdgeOrder = new Map<string, number>();
  for (const [order, ov] of activeOverrides.entries()) {
    const ovSemKey = ov.fromNodeId && ov.relationTypeId && ov.toNodeId
      ? semanticTripleKey(resolveNodeId(ov.fromNodeId), ov.relationTypeId, resolveNodeId(ov.toNodeId))
      : null;

    if (ov.overrideKind === 'delete_edge') {
      const suppress = new Set<string>(ovSemKey ? [ovSemKey] : []);
      if (ov.targetEdgeId) {
        for (const r of workingRelations) {
          if (r.id === ov.targetEdgeId) suppress.add(semanticTripleKey(r.fromNodeId, r.relationTypeId, r.toNodeId));
        }
      }
      workingRelations = workingRelations.filter((r) =>
        !(ov.targetEdgeId && r.id === ov.targetEdgeId) && !suppress.has(semanticTripleKey(r.fromNodeId, r.relationTypeId, r.toNodeId)),
      );
    } else if (ov.overrideKind === 'add_edge') {
      if (!ov.fromNodeId || !ov.relationTypeId || !ov.toNodeId) continue;
      const fromId = resolveNodeId(ov.fromNodeId);
      const toId = resolveNodeId(ov.toNodeId);
      if (fromId === toId || deletedNodeIds.has(fromId) || deletedNodeIds.has(toId)) continue;
      const nature: EdgeNature = ov.payload?.edgeNature ?? 'observed';
      const id = ov.targetEdgeId || `REL-OV-${ov.id}`;
      workingRelations.push({
        id, relationTypeId: ov.relationTypeId, fromNodeId: fromId, toNodeId: toId,
        sourceIds: ov.payload?.sourceIds ? [...ov.payload.sourceIds] : [],
        sliceIds: ov.payload?.sliceIds ? [...ov.payload.sliceIds] : [],
        evidenceNote: ov.payload?.evidenceNote?.trim() || ov.reason?.trim() || 'Connected via Sidekick graph governance.',
        confidence: ov.payload?.confidence ?? 1.0,
        status: ov.payload?.status ?? (nature === 'observed' ? 'verified' : 'suggested'),
        trustTier: nature === 'observed' ? 'routine' : 'high_stakes',
        edgeNature: nature,
        ...(ov.payload?.judgmentReason ? { judgmentReason: ov.payload.judgmentReason } : {}),
        __userManaged: true,
      });
      if (nature === 'observed') workingMentions = promoteSuggestedMentions(workingMentions, new Set([fromId, toId]));
      selectedEdgeOrder.set(id, order);
    } else if (ov.overrideKind === 'set_edge_nature') {
      const nextNature: EdgeNature = ov.payload?.edgeNature ?? 'observed';
      const promoted = new Set<string>();
      workingRelations = workingRelations.map((r) => {
        const matchesId = Boolean(ov.targetEdgeId && r.id === ov.targetEdgeId);
        const matchesSem = ovSemKey !== null && semanticTripleKey(r.fromNodeId, r.relationTypeId, r.toNodeId) === ovSemKey;
        if (!matchesId && !matchesSem) return r;
        if (matchesId) selectedEdgeOrder.set(r.id, order);
        if (nextNature === 'observed') {
          promoted.add(r.fromNodeId);
          promoted.add(r.toNodeId);
        }
        return {
          ...r, edgeNature: nextNature,
          status: ov.payload?.status ?? (nextNature === 'observed' ? 'verified' : 'suggested'),
          trustTier: nextNature === 'observed' ? 'routine' : 'high_stakes',
          ...(ov.payload?.evidenceNote ? { evidenceNote: ov.payload.evidenceNote } : {}),
          ...(nextNature !== 'observed' && ov.payload?.judgmentReason ? { judgmentReason: ov.payload.judgmentReason } : {}),
          __userManaged: true,
        };
      });
      workingMentions = promoteSuggestedMentions(workingMentions, promoted);
    }
  }

  const grouped = new Map<string, WorkingTriple[]>();
  for (const r of workingRelations) {
    const key = semanticTripleKey(r.fromNodeId, r.relationTypeId, r.toNodeId);
    const bucket = grouped.get(key);
    if (bucket) bucket.push(r);
    else grouped.set(key, [r]);
  }
  const relations: RelationTriple[] = [];
  for (const group of grouped.values()) {
    if (group.length <= 1 || !group.some((g) => g.__endpointMerged || g.__userManaged)) {
      for (const { __userManaged: _u, __endpointMerged: _m, ...clean } of group) relations.push(clean);
      continue;
    }
    const [winner] = [...group].sort((a, b) =>
      (selectedEdgeOrder.get(b.id) ?? -1) - (selectedEdgeOrder.get(a.id) ?? -1) ||
      (b.__userManaged ? 1 : 0) - (a.__userManaged ? 1 : 0) ||
      (b.status === 'verified' ? 1 : 0) - (a.status === 'verified' ? 1 : 0) ||
      b.confidence - a.confidence,
    );
    const { __userManaged: _u, __endpointMerged: _m, ...clean } = winner!;
    relations.push({
      ...clean,
      sliceIds: Array.from(new Set(group.flatMap((g) => g.sliceIds))),
      sourceIds: Array.from(new Set(group.flatMap((g) => g.sourceIds))),
    });
  }

  return { canonicalNodes: Array.from(survivingNodeMap.values()), mentions: workingMentions, relations, resolveNodeId, deletedNodeIds };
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

export async function recordUserGraphOverride(db: AppDatabase, input: RecordUserGraphOverrideInput): Promise<UserGraphOverrideRecord> {
  const id = input.id ?? `UGO-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  lastOverrideEpochMs = Math.max(Date.now(), lastOverrideEpochMs + 1);
  const now = new Date(lastOverrideEpochMs);
  const payload = input.payload ?? {};
  let fromNodeId = input.fromNodeId ?? null;
  let relationTypeId = input.relationTypeId ?? null;
  let toNodeId = input.toNodeId ?? null;

  await db.transaction(async (tx) => {
    const needsEdgeLookup =
      (input.overrideKind === 'delete_edge' || input.overrideKind === 'set_edge_nature') &&
      Boolean(input.targetEdgeId) &&
      (!fromNodeId || !relationTypeId || !toNodeId);
    if (needsEdgeLookup && input.targetEdgeId) {
      const [triple] = await tx
        .select({
          fromNodeId: schema.relationTriples.fromNodeId,
          relationTypeId: schema.relationTriples.relationTypeId,
          toNodeId: schema.relationTriples.toNodeId,
        })
        .from(schema.relationTriples)
        .where(and(eq(schema.relationTriples.projectId, input.projectId), eq(schema.relationTriples.id, input.targetEdgeId)))
        .limit(1);
      const syntheticId = input.targetEdgeId.startsWith('REL-OV-') ? input.targetEdgeId.slice(7) : null;
      const edgeMatchCond = syntheticId
        ? or(eq(schema.userGraphOverrides.targetEdgeId, input.targetEdgeId), eq(schema.userGraphOverrides.id, syntheticId))
        : eq(schema.userGraphOverrides.targetEdgeId, input.targetEdgeId);
      const found = triple ?? (await tx
        .select({
          fromNodeId: schema.userGraphOverrides.fromNodeId,
          relationTypeId: schema.userGraphOverrides.relationTypeId,
          toNodeId: schema.userGraphOverrides.toNodeId,
        })
        .from(schema.userGraphOverrides)
        .where(and(
          eq(schema.userGraphOverrides.projectId, input.projectId),
          eq(schema.userGraphOverrides.overrideKind, 'add_edge'),
          eq(schema.userGraphOverrides.active, true),
          edgeMatchCond,
        ))
        .orderBy(desc(schema.userGraphOverrides.createdAt), desc(schema.userGraphOverrides.id))
        .limit(1))[0];
      if (found) {
        fromNodeId = fromNodeId ?? found.fromNodeId ?? null;
        relationTypeId = relationTypeId ?? found.relationTypeId ?? null;
        toNodeId = toNodeId ?? found.toNodeId ?? null;
      }
    }
    await tx.insert(schema.userGraphOverrides).values({
      id, projectId: input.projectId, overrideKind: input.overrideKind,
      targetNodeId: input.targetNodeId ?? null, mergedIntoNodeId: input.mergedIntoNodeId ?? null,
      targetEdgeId: input.targetEdgeId ?? null, fromNodeId, relationTypeId, toNodeId,
      payloadJson: payload, reason: input.reason ?? '', active: true, createdAt: now,
    });
    if (input.overrideKind === 'merge_node' && input.targetNodeId && input.mergedIntoNodeId && input.targetNodeId !== input.mergedIntoNodeId) {
      const nodes = await tx
        .select({ id: schema.canonicalNodes.id, mergedIntoId: schema.canonicalNodes.mergedIntoId })
        .from(schema.canonicalNodes)
        .where(eq(schema.canonicalNodes.projectId, input.projectId));
      const mergedMap = new Map(nodes.map((n) => [n.id, n.mergedIntoId ?? null]));
      if (mergedMap.has(input.targetNodeId) && mergedMap.has(input.mergedIntoNodeId)) {
        let curr: string | null = input.mergedIntoNodeId;
        const visited = new Set<string>();
        let cycle = false;
        while (curr) {
          if (curr === input.targetNodeId || visited.has(curr)) {
            cycle = true;
            break;
          }
          visited.add(curr);
          curr = mergedMap.get(curr) ?? null;
        }
        if (!cycle) {
          await tx.update(schema.canonicalNodes).set({ mergedIntoId: input.mergedIntoNodeId, updatedAt: now })
            .where(and(eq(schema.canonicalNodes.projectId, input.projectId), eq(schema.canonicalNodes.id, input.targetNodeId)));
        }
      }
    }
  });
  return {
    id, projectId: input.projectId, overrideKind: input.overrideKind,
    targetNodeId: input.targetNodeId ?? null, mergedIntoNodeId: input.mergedIntoNodeId ?? null,
    targetEdgeId: input.targetEdgeId ?? null, fromNodeId, relationTypeId, toNodeId,
    payload, reason: input.reason ?? '', active: true, createdAt: now.toISOString(),
  };
}

type ColMeta = { _: { name: string; data: unknown; notNull: boolean } };
type SnapRow<T extends { _: { columns: Record<string, ColMeta> } }> = {
  [K in keyof T['_']['columns'] as T['_']['columns'][K]['_']['name']]:
    T['_']['columns'][K]['_']['notNull'] extends true
      ? T['_']['columns'][K]['_']['data']
      : T['_']['columns'][K]['_']['data'] | null;
};
type SnapProjectRow = SnapRow<typeof schema.projects>;
type SnapSourceRow = SnapRow<typeof schema.sources>;
type SnapAnchorRow = SnapRow<typeof schema.sourceAnchors>;
type SnapThemeRow = SnapRow<typeof schema.projectThemes>;
type SnapSliceRow = SnapRow<typeof schema.dataSlices>;
type SnapEntityTypeRow = SnapRow<typeof schema.ontologyEntityTypes>;
type SnapRelationTypeRow = SnapRow<typeof schema.ontologyRelationTypes>;
type SnapLensRow = SnapRow<typeof schema.ontologyLenses>;
type SnapMembershipRow = SnapRow<typeof schema.lensTypeMemberships>;
type SnapNodeRow = SnapRow<typeof schema.canonicalNodes>;
type SnapMentionRow = SnapRow<typeof schema.entityMentions>;
type SnapTripleRow = SnapRow<typeof schema.relationTriples>;
type SnapTripleSliceRow = SnapRow<typeof schema.tripleSlices>;
type SnapOverrideRow = SnapRow<typeof schema.userGraphOverrides>;
type SnapArtifactRow = Omit<SnapRow<typeof schema.artifacts>, 'created_at'> & { created_at: Date | string | null };
type SnapMessageRow = SnapRow<typeof schema.agentMessages>;

function hydrateSourceFromSnap(
  projectId: string,
  row: SnapSourceRow,
  anchors: SnapAnchorRow[],
  missingIds: ReadonlySet<string>,
): ProjectSource {
  const segments: TextSegment[] = [];
  const regions: ImageRegion[] = [];
  const keyframes: VideoKeyframe[] = [];
  for (const anc of anchors) {
    if (anc.anchor_kind === 'image_region' && anc.bbox_json) {
      const b = anc.bbox_json;
      regions.push({ id: anc.id, label: anc.locator, x: b.x, y: b.y, w: b.w, h: b.h, caption: anc.raw_text ?? '' });
    } else if (anc.anchor_kind === 'video_keyframe' && anc.start_sec !== null && anc.start_sec !== undefined) {
      const scene = typeof anc.structured_payload_json?.scene === 'string' && anc.structured_payload_json.scene
        ? anc.structured_payload_json.scene : anc.locator;
      keyframes.push({ id: anc.id, timestampSec: anc.start_sec, locator: anc.locator, caption: anc.raw_text ?? '', scene });
    } else {
      segments.push({
        id: anc.id, locator: anc.locator,
        ...(anc.speaker ? { speaker: anc.speaker } : {}),
        ...(anc.start_sec !== null && anc.start_sec !== undefined ? { startTimeSec: anc.start_sec } : {}),
        ...(anc.end_sec !== null && anc.end_sec !== undefined ? { endTimeSec: anc.end_sec } : {}),
        text: anc.raw_text ?? '',
      });
    }
  }
  const hasBlob = Boolean(row.has_blob || row.blob_key);
  const hasBacked = Boolean(hasBlob || row.media_url);
  const missingOriginalBlob = Boolean(!hasBlob && missingIds.has(row.id));
  return {
    id: row.id, title: row.title, filename: row.filename, modality: row.modality,
    included: Boolean(row.included), hasBlob, missingOriginalBlob,
    meta: row.meta ?? '', summary: row.summary ?? '', dateRecorded: row.date_recorded ?? '',
    ...(row.duration_sec !== null && row.duration_sec !== undefined ? { durationSec: row.duration_sec } : {}),
    ...(row.waveform_json?.length ? { waveform: [...row.waveform_json] } : {}),
    ...(row.image_url ? { imageUrl: row.image_url } : {}),
    ...(keyframes.length > 0 ? { keyframes } : {}),
    ...(regions.length > 0 ? { regions } : {}),
    ...(segments.length > 0 ? { segments } : {}),
    ...(hasBacked ? {
      mediaUrl: row.media_url ?? `/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(row.id)}/media`,
      mimeType: row.mime_type ?? null,
      ...(row.blob_key ? { blobKey: row.blob_key } : {}),
    } : missingOriginalBlob && row.mime_type ? { mimeType: row.mime_type } : {}),
    ...(row.content_sha256 ? { contentSha256: row.content_sha256 } : {}),
    ...(row.ingest_status && row.ingest_status !== 'ready' ? { ingestStatus: row.ingest_status } : {}),
  };
}

type PoolEntityRow = Pick<typeof schema.ontologyEntityTypes.$inferSelect, 'id' | 'name' | 'color' | 'description' | 'examples' | 'origin'>;
type PoolRelationRow = Pick<
  typeof schema.ontologyRelationTypes.$inferSelect,
  'id' | 'name' | 'label' | 'fromTypeId' | 'toTypeId' | 'description' | 'isSymmetric' | 'origin'
>;
type PoolLensRow = Pick<
  typeof schema.ontologyLenses.$inferSelect,
  'id' | 'slug' | 'name' | 'shortLabel' | 'tagline' | 'description' | 'origin'
>;
type PoolMembershipRow = Omit<typeof schema.lensTypeMemberships.$inferSelect, 'id' | 'projectId'>;

function projectOntologyLenses(
  entityPoolRows: PoolEntityRow[],
  relationPoolRows: PoolRelationRow[],
  lensRows: PoolLensRow[],
  membershipRows: PoolMembershipRow[],
) {
  const entityPool: OntologyEntityType[] = entityPoolRows.map((r) => ({
    id: r.id, name: r.name, color: r.color, description: r.description, examples: r.examples, origin: r.origin,
  }));
  const relationPool: OntologyRelationType[] = relationPoolRows.map((r) => ({
    id: r.id, name: r.name, label: r.label, fromTypeId: r.fromTypeId, toTypeId: r.toTypeId,
    description: r.description, ...(r.isSymmetric ? { isSymmetric: true } : {}), origin: r.origin,
  }));
  const entMap = new Map(entityPool.map((e) => [e.id, e]));
  const relMap = new Map(relationPool.map((r) => [r.id, r]));
  const byLens = new Map<string, PoolMembershipRow[]>();
  for (const m of membershipRows) {
    const arr = byLens.get(m.lensId);
    if (arr) arr.push(m);
    else byLens.set(m.lensId, [m]);
  }
  const lenses: OntologyLensConfig[] = lensRows.map((lensRow) => {
    const ms = byLens.get(lensRow.id) ?? [];
    const entityTypes = ms.filter((m) => m.memberKind === 'entity' && m.entityTypeId).sort((a, b) => a.sortOrder - b.sortOrder)
      .flatMap((m) => {
        const b = entMap.get(m.entityTypeId!);
        if (!b) return [];
        return [{
          id: b.id, name: m.overrideName ?? b.name, color: b.color,
          description: m.overrideDescription ?? b.description, examples: m.overrideExamples ?? b.examples, origin: b.origin,
        }];
      });
    const entIds = new Set(entityTypes.map((e) => e.id));
    const relationTypes = ms.filter((m) => m.memberKind === 'relation' && m.relationTypeId).sort((a, b) => a.sortOrder - b.sortOrder)
      .flatMap((m) => {
        const b = relMap.get(m.relationTypeId!);
        if (!b || !entIds.has(b.fromTypeId) || !entIds.has(b.toTypeId)) return [];
        return [{
          id: b.id, name: m.overrideName ?? b.name, label: m.overrideLabel ?? b.label,
          fromTypeId: b.fromTypeId, toTypeId: b.toTypeId, description: m.overrideDescription ?? b.description,
          ...(b.isSymmetric ? { isSymmetric: true } : {}), origin: b.origin,
        }];
      });
    return {
      id: lensRow.slug, slug: lensRow.slug, name: lensRow.name, shortLabel: lensRow.shortLabel,
      tagline: lensRow.tagline, description: lensRow.description, origin: lensRow.origin, entityTypes, relationTypes,
    };
  });
  return { entityPool, relationPool, lenses };
}

function hydrateArtifactFromSnap(a: SnapArtifactRow): GeneratedArtifact {
  return {
    id: a.id, kind: a.kind, versionNo: Number(a.version_no ?? 1),
    parentArtifactId: a.parent_artifact_id ?? null,
    ...(a.custom_prompt ? { customPrompt: a.custom_prompt } : {}),
    title: a.title, subtitle: a.subtitle ?? '',
    generatedAtVersion: Number(a.generated_at_version ?? 1),
    groundedNodeCount: Number(a.grounded_node_count ?? 0),
    groundedEdgeCount: Number(a.grounded_edge_count ?? 0),
    sections: Array.isArray(a.sections_json) ? a.sections_json : [],
    evidenceGaps: Array.isArray(a.evidence_gaps_json) ? a.evidence_gaps_json : [],
    markdownContent: a.markdown_content ?? '',
    createdAt: coerceDate(a.created_at).toISOString(),
  };
}

function hydrateArtifactFromRow(
  a: typeof schema.artifacts.$inferSelect,
): GeneratedArtifact & { markdownContent: string; createdAt: string } {
  return {
    id: a.id, kind: a.kind, versionNo: a.versionNo, parentArtifactId: a.parentArtifactId ?? null,
    ...(a.customPrompt ? { customPrompt: a.customPrompt } : {}),
    title: a.title, subtitle: a.subtitle, generatedAtVersion: a.generatedAtVersion,
    groundedNodeCount: a.groundedNodeCount, groundedEdgeCount: a.groundedEdgeCount,
    sections: Array.isArray(a.sectionsJson) ? a.sectionsJson : [],
    evidenceGaps: Array.isArray(a.evidenceGapsJson) ? a.evidenceGapsJson : [],
    markdownContent: a.markdownContent, createdAt: a.createdAt.toISOString(),
  };
}

function pruneSoftDeletedGraphOrphans(params: {
  governed: ApplyUserGraphOverridesOutput;
  activeSourceIds: ReadonlySet<string>;
  activeSliceIds: ReadonlySet<string>;
  deletedMentionNodeIds: ReadonlySet<string>;
  tripleHadSupportIds: ReadonlySet<string>;
}): { canonicalNodes: CanonicalNodeMeta[]; relations: RelationTriple[]; droppedNodeIds: Set<string>; droppedEdgeIds: Set<string> } {
  const { governed, activeSourceIds, activeSliceIds, deletedMentionNodeIds, tripleHadSupportIds } = params;
  const activeMentionNodeIds = new Set(governed.mentions.map((m) => m.canonicalNodeId));
  const resolvedDeletedNodeIds = new Set<string>();
  for (const nid of deletedMentionNodeIds) {
    resolvedDeletedNodeIds.add(nid);
    resolvedDeletedNodeIds.add(governed.resolveNodeId(nid));
  }

  const droppedNodeIds = new Set<string>();
  const canonicalNodes = governed.canonicalNodes.filter((n) => {
    const isOrphanFromTrash = !activeMentionNodeIds.has(n.id) && resolvedDeletedNodeIds.has(n.id);
    if (isOrphanFromTrash) {
      droppedNodeIds.add(n.id);
      return false;
    }
    return true;
  });
  const survivingNodeIds = new Set(canonicalNodes.map((n) => n.id));

  const droppedEdgeIds = new Set<string>();
  const relations: RelationTriple[] = [];
  for (const r of governed.relations) {
    const nextSourceIds = r.sourceIds.filter((sid) => activeSourceIds.has(sid));
    const nextSliceIds = r.sliceIds.filter((sid) => activeSliceIds.has(sid));
    const hadSupport = tripleHadSupportIds.has(r.id) || r.sourceIds.length > 0 || r.sliceIds.length > 0;
    const missingEndpoint = !survivingNodeIds.has(r.fromNodeId) || !survivingNodeIds.has(r.toNodeId);
    const lostAllSupport = hadSupport && nextSourceIds.length === 0 && nextSliceIds.length === 0;
    if (missingEndpoint || lostAllSupport) {
      droppedEdgeIds.add(r.id);
      continue;
    }
    relations.push({ ...r, sourceIds: nextSourceIds, sliceIds: nextSliceIds });
  }

  return { canonicalNodes, relations, droppedNodeIds, droppedEdgeIds };
}

function assembleStudioStateFromSnapshotRow(projectId: string, snap: Record<string, unknown>): StudioState {
  const rawProject = parseJsonValue<SnapProjectRow | null>(snap.project, null);
  if (!rawProject) throw new ProjectNotFoundError(projectId);
  const ui: schema.ProjectUiStateJson = isPlainRecord(rawProject.ui_state_json) ? rawProject.ui_state_json : {};

  const anchorsBySource = new Map<string, SnapAnchorRow[]>();
  for (const sa of parseJsonValue<SnapAnchorRow[]>(snap.anchors, [])) {
    const arr = anchorsBySource.get(sa.source_id);
    if (arr) arr.push(sa);
    else anchorsBySource.set(sa.source_id, [sa]);
  }
  const missingBlobIds = new Set<string>(
    Array.isArray(ui.missingBlobSourceIds)
      ? ui.missingBlobSourceIds.filter((id): id is string => typeof id === 'string').map((id) => id.trim()).filter(Boolean)
      : [],
  );
  const sources = parseJsonValue<SnapSourceRow[]>(snap.sources, []).map((s) =>
    hydrateSourceFromSnap(projectId, s, anchorsBySource.get(s.id) ?? [], missingBlobIds),
  );
  const activeSourceIds = new Set(sources.map((s) => s.id));
  const deletedMentionNodeIds = new Set(
    parseJsonValue<string[]>(snap.deletedMentionNodeIds, []).filter((id): id is string => typeof id === 'string' && id.length > 0),
  );
  const deletedTripleSliceIds = new Set(
    parseJsonValue<string[]>(snap.deletedTripleSliceIds, []).filter((id): id is string => typeof id === 'string' && id.length > 0),
  );
  const projectThemes: ProjectThemeItem[] = parseJsonValue<SnapThemeRow[]>(snap.themes, []).map((pt) => ({
    id: pt.id, slug: pt.slug, label: pt.label, takeaway: pt.takeaway ?? '', description: pt.description ?? '', origin: pt.origin ?? 'agent',
  }));
  const slices: DataSlice[] = parseJsonValue<SnapSliceRow[]>(snap.slices, []).map((ds) => ({
    id: ds.id, sourceId: ds.source_id, anchorId: ds.anchor_id, method: ds.method, locator: ds.locator,
    headline: ds.headline, summary: ds.summary,
    fields: Array.isArray(ds.fields_json) ? ds.fields_json.map((f) => ({ label: f.label, value: f.value })) : [],
    signals: [...(ds.signals ?? [])], themes: [...(ds.theme_ids ?? [])],
    ...(ds.audio_range_json ? { audioRangeSec: [ds.audio_range_json[0], ds.audio_range_json[1]] as [number, number] } : {}),
    ...(ds.video_range_json ? { videoRangeSec: [ds.video_range_json[0], ds.video_range_json[1]] as [number, number] } : {}),
    ...(ds.region_id ? { regionId: ds.region_id } : {}),
    ...(ds.keyframe_id ? { keyframeId: ds.keyframe_id } : {}),
    ...(ds.raw_quote !== null && ds.raw_quote !== undefined ? { rawQuote: ds.raw_quote } : {}),
    ...(ds.highlight_span !== null && ds.highlight_span !== undefined ? { highlightSpan: ds.highlight_span } : {}),
    boundary: ds.epistemic_boundary ?? '', focused: Boolean(ds.focused),
  }));
  const activeSliceIds = new Set(slices.map((sl) => sl.id));

  const { entityPool, relationPool, lenses } = projectOntologyLenses(
    parseJsonValue<SnapEntityTypeRow[]>(snap.entityTypes, []).map((et) => ({
      id: et.id, name: et.name, color: et.color, description: et.description ?? '', examples: et.examples ?? '', origin: et.origin ?? 'agent',
    })),
    parseJsonValue<SnapRelationTypeRow[]>(snap.relationTypes, []).map((rt) => ({
      id: rt.id, name: rt.name, label: rt.label, fromTypeId: rt.from_type_id, toTypeId: rt.to_type_id,
      description: rt.description ?? '', isSymmetric: Boolean(rt.is_symmetric), origin: rt.origin ?? 'agent',
    })),
    parseJsonValue<SnapLensRow[]>(snap.lenses, []).map((ol) => ({
      id: ol.id, slug: ol.slug, name: ol.name, shortLabel: ol.short_label,
      tagline: ol.tagline ?? '', description: ol.description ?? '', origin: ol.origin ?? 'agent',
    })),
    parseJsonValue<SnapMembershipRow[]>(snap.memberships, []).map((ltm) => ({
      lensId: ltm.lens_id, memberKind: ltm.member_kind, entityTypeId: ltm.entity_type_id ?? null, relationTypeId: ltm.relation_type_id ?? null,
      overrideName: ltm.override_name ?? null, overrideLabel: ltm.override_label ?? null, overrideDescription: ltm.override_description ?? null,
      overrideExamples: ltm.override_examples ?? null, sortOrder: ltm.sort_order ?? 0,
    })),
  );
  const coldStart = Boolean(rawProject.ontology_cold_start);
  const matchedLens = rawProject.active_lens_id ? lenses.find((l) => l.slug === rawProject.active_lens_id || l.id === rawProject.active_lens_id) : undefined;
  const activeEntityTypes = coldStart ? [] : matchedLens ? [...matchedLens.entityTypes] : [...entityPool];
  const activeRelationTypes = coldStart ? [] : matchedLens ? [...matchedLens.relationTypes] : [...relationPool];

  const tripleSlicesByTriple = new Map<string, Array<{ sliceId: string; sourceId: string }>>();
  for (const ts of parseJsonValue<SnapTripleSliceRow[]>(snap.tripleSlices, [])) {
    if (!activeSourceIds.has(ts.source_id) || !activeSliceIds.has(ts.slice_id)) continue;
    const arr = tripleSlicesByTriple.get(ts.triple_id);
    if (arr) arr.push({ sliceId: ts.slice_id, sourceId: ts.source_id });
    else tripleSlicesByTriple.set(ts.triple_id, [{ sliceId: ts.slice_id, sourceId: ts.source_id }]);
  }
  const rawNodes = parseJsonValue<SnapNodeRow[]>(snap.nodes, []);
  const rawTriples = parseJsonValue<SnapTripleRow[]>(snap.triples, []);
  const rawOverrides = parseJsonValue<SnapOverrideRow[]>(snap.overrides, []);

  const tripleHadSupportIds = new Set<string>(deletedTripleSliceIds);
  const sanitizedTriples: RelationTriple[] = rawTriples.map((row) => {
    const tsRows = tripleSlicesByTriple.get(row.id) ?? [];
    const origSourceIds = row.source_ids?.length ? row.source_ids : tsRows.map((t) => t.sourceId);
    if (origSourceIds.length > 0 || tsRows.length > 0) tripleHadSupportIds.add(row.id);
    return {
      id: row.id, relationTypeId: row.relation_type_id, fromNodeId: row.from_node_id, toNodeId: row.to_node_id,
      sourceIds: Array.from(new Set([
        ...origSourceIds.filter((sid) => activeSourceIds.has(sid)),
        ...tsRows.map((t) => t.sourceId),
      ])),
      sliceIds: tsRows.map((t) => t.sliceId),
      evidenceNote: row.evidence_note ?? '', confidence: Number(row.confidence),
      status: row.status, trustTier: row.trust_tier, edgeNature: row.edge_nature,
      ...(row.judgment_reason ? { judgmentReason: row.judgment_reason } : {}),
    };
  });
  for (const ov of rawOverrides) {
    if (ov.active !== false && ov.override_kind === 'add_edge') {
      const ovId = ov.target_edge_id || `REL-OV-${ov.id}`;
      if ((ov.payload_json?.sourceIds?.length ?? 0) > 0 || (ov.payload_json?.sliceIds?.length ?? 0) > 0) {
        tripleHadSupportIds.add(ovId);
      }
    }
  }

  const governed = applyUserGraphOverrides({
    canonicalNodes: rawNodes.map((row) => ({
      id: row.id, canonicalName: row.canonical_name, primaryTypeId: row.primary_type_id, layoutX: Number(row.layout_x), layoutY: Number(row.layout_y),
      ...(row.user_layout_x !== null && row.user_layout_x !== undefined && Number.isFinite(Number(row.user_layout_x)) ? { userLayoutX: Number(row.user_layout_x) } : {}),
      ...(row.user_layout_y !== null && row.user_layout_y !== undefined && Number.isFinite(Number(row.user_layout_y)) ? { userLayoutY: Number(row.user_layout_y) } : {}),
      ...(typeof row.layout_pinned === 'boolean' ? { layoutPinned: row.layout_pinned } : {}),
      ...(row.aliases?.length ? { aliases: [...row.aliases] } : {}),
      ...(row.description ? { description: row.description } : {}),
    })),
    nodeMergedIntoMap: new Map(rawNodes.map((row) => [row.id, row.merged_into_id ?? null])),
    mentions: parseJsonValue<SnapMentionRow[]>(snap.mentions, [])
      .filter((em) => activeSourceIds.has(em.source_id))
      .map((em) => ({
        id: em.id, canonicalNodeId: em.canonical_node_id, canonicalName: em.canonical_name, entityTypeId: em.entity_type_id, sourceId: em.source_id,
        ...(em.slice_id ? { sliceId: em.slice_id } : {}),
        ...(em.anchor_id ? { anchorId: em.anchor_id } : {}),
        locator: em.locator,
        ...(em.segment_id ? { segmentId: em.segment_id } : {}),
        ...(em.region_id ? { regionId: em.region_id } : {}),
        excerpt: em.excerpt, confidence: Number(em.confidence), rationale: em.rationale ?? '', status: em.status,
      })),
    relations: sanitizedTriples,
    overrides: rawOverrides.map((ov) => ({
      id: ov.id, overrideKind: ov.override_kind, targetNodeId: ov.target_node_id ?? null, mergedIntoNodeId: ov.merged_into_node_id ?? null,
      targetEdgeId: ov.target_edge_id ?? null, fromNodeId: ov.from_node_id ?? null, relationTypeId: ov.relation_type_id ?? null,
      toNodeId: ov.to_node_id ?? null, payload: ov.payload_json ?? {}, reason: ov.reason ?? '', active: ov.active !== false,
    })),
  });

  const pruned = pruneSoftDeletedGraphOrphans({
    governed,
    activeSourceIds,
    activeSliceIds,
    deletedMentionNodeIds,
    tripleHadSupportIds,
  });

  const artifactHistory = parseJsonValue<SnapArtifactRow[]>(snap.artifacts, []).map(hydrateArtifactFromSnap);
  const latestArtifact = artifactHistory[0] ?? null;
  const artifactById = new Map(artifactHistory.filter((a): a is GeneratedArtifact & { id: string } => typeof a.id === 'string').map((a) => [a.id, a]));
  const agentMessages: AgentMessage[] = parseJsonValue<SnapMessageRow[]>(snap.messages, []).map((am) => {
    const linked = (am.artifact_id ? artifactById.get(am.artifact_id) : undefined) ?? am.artifact_snapshot_json ?? undefined;
    return {
      id: am.id, role: am.role, timestamp: am.timestamp, text: am.text,
      ...(am.actions_json?.length ? { actions: am.actions_json } : {}),
      ...(am.page_update_json ? { pageUpdate: am.page_update_json } : {}),
      ...(linked ? { artifact: linked } : {}),
      ...(am.artifact_id ? { artifactId: am.artifact_id } : {}),
      ...(am.artifact_markdown ? { artifactMarkdown: am.artifact_markdown } : {}),
      ...(am.model_setup_card ? { modelSetupCard: true } : {}),
    };
  });

  const resolvedLensSlug = matchedLens?.slug ?? rawProject.active_lens_id ?? null;
  const activeThemeSlug: string = ui.activeThemeSlug ?? ui.activeSliceTheme ?? 'all';
  const rawSel = ui.selectedGraphItemId ?? null;
  let selectedGraphItemId: string | null = null;
  if (rawSel) {
    if (pruned.relations.some((r) => r.id === rawSel)) selectedGraphItemId = rawSel;
    else {
      const rId = governed.resolveNodeId(rawSel);
      const deleted = governed.deletedNodeIds.has(rawSel) || governed.deletedNodeIds.has(rId) || pruned.droppedNodeIds.has(rId) || pruned.droppedEdgeIds.has(rawSel);
      const exists = pruned.canonicalNodes.some((n) => n.id === rId)
        || governed.mentions.some((m) => m.canonicalNodeId === rId && m.status !== 'rejected');
      selectedGraphItemId = !deleted && exists ? rId : null;
    }
  }
  const sourceFilterId = ui.sourceFilterId && activeSourceIds.has(ui.sourceFilterId) ? ui.sourceFilterId : null;
  const highlightedSliceId = ui.highlightedSliceId && activeSliceIds.has(ui.highlightedSliceId) ? ui.highlightedSliceId : null;

  return {
    projectId: rawProject.id, projectTitle: rawProject.title, caseDossierTitle: rawProject.case_dossier_title,
    isCase04Seed: Boolean(rawProject.is_case04_seed),
    stage: normalizeWorkspaceStage(rawProject.active_stage, ui),
    sourcesSubPage: ui.sourcesSubPage ?? 'curation', highlightedSliceId,
    sources, slices,
    sourceFilterId, curateModalityFilter: ui.curateModalityFilter ?? null,
    curateContentCategoryFilter: ui.curateContentCategoryFilter ?? null, curateSignalFilterId: ui.curateSignalFilterId ?? null,
    activeSliceTheme: isPresetSliceFocusThemeId(activeThemeSlug) ? activeThemeSlug : 'all',
    activeThemeSlug, projectThemes, sourcesSidebarCollapsed: Boolean(ui.sourcesSidebarCollapsed),
    ontologyColdStart: coldStart,
    activeLens: isPresetOntologyLensId(resolvedLensSlug) ? resolvedLensSlug : resolvedLensSlug ? 'custom' : 'balanced',
    activeLensId: resolvedLensSlug, lenses, schemaVersion: Number(rawProject.schema_version ?? 0),
    entityTypes: activeEntityTypes, relationTypes: activeRelationTypes,
    canonicalNodes: pruned.canonicalNodes, mentions: governed.mentions, relations: pruned.relations,
    selectedGraphItemId, graphCanvasFilter: ui.graphCanvasFilter ?? null, includeSuggestedInGraph: ui.includeSuggestedInGraph ?? true,
    activeArtifactKind: isLegacyArtifactKind(ui.activeArtifactKind)
      ? ui.activeArtifactKind
      : latestArtifact && isLegacyArtifactKind(latestArtifact.kind) ? latestArtifact.kind
        : latestArtifact?.kind === 'timeline' ? 'custom' : 'framework',
    customSynthesisPrompt: ui.customSynthesisPrompt ?? '', generatedArtifact: latestArtifact,
    latestArtifact, artifactHistory, dismissedNudgeIds: ui.dismissedNudgeIds ? [...ui.dismissedNudgeIds] : [],
    agentMessages, agentDrawerOpen: Boolean(ui.agentDrawerOpen), addSourceModalOpen: Boolean(ui.addSourceModalOpen),
    notice: ui.notice ?? '', seq: ui.seq ?? 1,
  };
}

export async function hydrateWorkspaceState(db: AppDatabase, projectId: string): Promise<StudioState> {
  const q = await db.execute(sql`SELECT fn_hydrate_project_snapshot(${projectId}) AS snap`);
  const snap = parseJsonValue<Record<string, unknown> | null>((q.rows[0] as { snap?: unknown } | undefined)?.snap, null);
  if (!snap || !snap.project) throw new ProjectNotFoundError(projectId);
  return assembleStudioStateFromSnapshotRow(projectId, snap);
}

export async function switchProjectLens(
  db: AppDatabase,
  projectId: string,
  lensId: string,
  targetStage?: 'ontology' | 'studio',
): Promise<{ workspace: StudioState; elapsedMs: number }> {
  const t0 = performance.now();
  const q = await db.execute(sql`SELECT fn_switch_project_lens(${projectId}, ${lensId}, ${targetStage ?? null}) AS snap`);
  const snap = parseJsonValue<Record<string, unknown> | null>((q.rows[0] as { snap?: unknown } | undefined)?.snap, null);
  if (!snap || !snap.project) {
    const rows = await db.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.id, projectId));
    if (rows.length === 0) throw new ProjectNotFoundError(projectId);
    throw new LensNotFoundError(projectId, lensId);
  }
  return { workspace: assembleStudioStateFromSnapshotRow(projectId, snap), elapsedMs: Number((performance.now() - t0).toFixed(3)) };
}

export async function ingestCase04Preset(
  db: AppDatabase,
  projectId: string,
  presetId: string,
  opts: { stayOnStage?: boolean } = {},
): Promise<{ alreadyIngested: boolean; workspace: StudioState }> {
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  if (!project) throw new ProjectNotFoundError(projectId);
  const presetDef = STAGED_PRESET_SOURCES.find((p) => p.presetId === presetId);
  if (!presetDef) throw new Error(`Unknown Case #04 preset ID: "${presetId}"`);
  const [staged] = await db.select().from(schema.sources).where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.presetId, presetId)));
  if (!staged) throw new Error(`Preset "${presetId}" is not staged in project "${projectId}".`);
  const now = new Date();
  if (!staged.isStagedPreset) {
    await db.update(schema.projects).set({
      activeStage: opts.stayOnStage ? project.activeStage : 'sources',
      uiStateJson: {
        ...(project.uiStateJson ?? {}), sourcesSubPage: staged.modality, sourceFilterId: staged.id,
        highlightedSliceId: null, addSourceModalOpen: false, notice: `${staged.title} is already curated.`,
      },
      updatedAt: now,
    }).where(eq(schema.projects.id, projectId));
    return { alreadyIngested: true, workspace: await hydrateWorkspaceState(db, projectId) };
  }

  const stayInStudio = Boolean(opts.stayOnStage && project.activeStage === 'studio');
  await db.transaction(async (tx) => {
    const scope = (tbl: { projectId: AnyPgColumn; presetId: AnyPgColumn }) =>
      and(eq(tbl.projectId, projectId), eq(tbl.presetId, presetId));
    await tx.update(schema.sources).set({ isStagedPreset: false, included: true, updatedAt: now }).where(scope(schema.sources));
    const promoted = await tx.update(schema.dataSlices)
      .set({ isStagedPreset: false, focused: true, updatedAt: now })
      .where(scope(schema.dataSlices))
      .returning({ id: schema.dataSlices.id, sortOrder: schema.dataSlices.sortOrder });
    await tx.update(schema.entityMentions).set({ isStagedPreset: false, updatedAt: now }).where(scope(schema.entityMentions));
    const promotedRels = await tx.update(schema.relationTriples)
      .set({ isStagedPreset: false, active: true, updatedAt: now })
      .where(scope(schema.relationTriples))
      .returning({ id: schema.relationTriples.id, createdAt: schema.relationTriples.createdAt });
    promotedRels.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    const leadNotice = presetDef.relations.length > 0 ? ` and ${presetDef.relations.length} new lead(s)` : '';
    const prevSel = project.uiStateJson?.selectedGraphItemId ?? null;
    await tx.update(schema.projects).set({
      activeStage: stayInStudio ? 'studio' : 'sources',
      uiStateJson: {
        ...(project.uiStateJson ?? {}), sourcesSubPage: presetDef.source.modality, sourceFilterId: null,
        curateModalityFilter: null, curateContentCategoryFilter: null, curateSignalFilterId: null,
        highlightedSliceId: promoted.sort((a, b) => a.sortOrder - b.sortOrder)[0]?.id ?? null,
        selectedGraphItemId: stayInStudio ? (promotedRels[0]?.id ?? presetDef.relations[0]?.id ?? prevSel) : prevSel,
        activeSliceTheme: 'all', activeThemeSlug: 'all', addSourceModalOpen: false,
        notice: `Curated ${presetDef.source.title} into ${presetDef.slices.length} new slice(s)${leadNotice}.`,
      },
      updatedAt: now,
    }).where(eq(schema.projects.id, projectId));
  });
  return { alreadyIngested: false, workspace: await hydrateWorkspaceState(db, projectId) };
}

async function buildProjectSummary(db: AppDatabase, project: typeof schema.projects.$inferSelect): Promise<ProjectSummary> {
  const [srcRows, slRows, nodeRows, edgeRows, activeMentionRows, deletedMentionRows, activeTsRows, deletedTsRows, ovRows] = await Promise.all([
    db.select({ id: schema.sources.id }).from(schema.sources)
      .where(and(eq(schema.sources.projectId, project.id), eq(schema.sources.isStagedPreset, false), isNull(schema.sources.deletedAt))),
    db.select({ id: schema.dataSlices.id }).from(schema.dataSlices)
      .innerJoin(schema.sources, eq(schema.dataSlices.sourceId, schema.sources.id))
      .where(and(
        eq(schema.dataSlices.projectId, project.id),
        eq(schema.dataSlices.isStagedPreset, false),
        eq(schema.sources.isStagedPreset, false),
        isNull(schema.sources.deletedAt),
      )),
    db.select({
      id: schema.canonicalNodes.id, canonicalName: schema.canonicalNodes.canonicalName,
      primaryTypeId: schema.canonicalNodes.primaryTypeId, layoutX: schema.canonicalNodes.layoutX,
      layoutY: schema.canonicalNodes.layoutY, mergedIntoId: schema.canonicalNodes.mergedIntoId,
    }).from(schema.canonicalNodes)
      .where(eq(schema.canonicalNodes.projectId, project.id))
      .orderBy(asc(schema.canonicalNodes.createdAt), asc(schema.canonicalNodes.id)),
    db.select({
      id: schema.relationTriples.id, relationTypeId: schema.relationTriples.relationTypeId,
      fromNodeId: schema.relationTriples.fromNodeId, toNodeId: schema.relationTriples.toNodeId,
      edgeNature: schema.relationTriples.edgeNature, status: schema.relationTriples.status,
      trustTier: schema.relationTriples.trustTier, confidence: schema.relationTriples.confidence,
      sourceIds: schema.relationTriples.sourceIds,
    }).from(schema.relationTriples)
      .where(and(eq(schema.relationTriples.projectId, project.id), eq(schema.relationTriples.isStagedPreset, false), eq(schema.relationTriples.active, true)))
      .orderBy(asc(schema.relationTriples.createdAt), asc(schema.relationTriples.id)),
    db.select({
      id: schema.entityMentions.id, canonicalNodeId: schema.entityMentions.canonicalNodeId,
      canonicalName: schema.entityMentions.canonicalName, entityTypeId: schema.entityMentions.entityTypeId,
      sourceId: schema.entityMentions.sourceId,
    }).from(schema.entityMentions)
      .innerJoin(schema.sources, eq(schema.entityMentions.sourceId, schema.sources.id))
      .where(and(
        eq(schema.entityMentions.projectId, project.id),
        eq(schema.entityMentions.isStagedPreset, false),
        eq(schema.sources.isStagedPreset, false),
        isNull(schema.sources.deletedAt),
      )),
    db.selectDistinct({ canonicalNodeId: schema.entityMentions.canonicalNodeId })
      .from(schema.entityMentions)
      .innerJoin(schema.sources, eq(schema.entityMentions.sourceId, schema.sources.id))
      .where(and(
        eq(schema.entityMentions.projectId, project.id),
        eq(schema.entityMentions.isStagedPreset, false),
        isNotNull(schema.sources.deletedAt),
      )),
    db.select({
      tripleId: schema.tripleSlices.tripleId, sliceId: schema.tripleSlices.sliceId, sourceId: schema.tripleSlices.sourceId,
    }).from(schema.tripleSlices)
      .innerJoin(schema.sources, eq(schema.tripleSlices.sourceId, schema.sources.id))
      .where(and(
        eq(schema.tripleSlices.projectId, project.id),
        eq(schema.sources.isStagedPreset, false),
        isNull(schema.sources.deletedAt),
      )),
    db.selectDistinct({ tripleId: schema.tripleSlices.tripleId })
      .from(schema.tripleSlices)
      .innerJoin(schema.sources, eq(schema.tripleSlices.sourceId, schema.sources.id))
      .where(and(eq(schema.tripleSlices.projectId, project.id), isNotNull(schema.sources.deletedAt))),
    db.select().from(schema.userGraphOverrides)
      .where(and(eq(schema.userGraphOverrides.projectId, project.id), eq(schema.userGraphOverrides.active, true)))
      .orderBy(asc(schema.userGraphOverrides.createdAt), asc(schema.userGraphOverrides.id)),
  ]);
  const activeSourceIds = new Set(srcRows.map((s) => s.id));
  const activeSliceIds = new Set(slRows.map((s) => s.id));
  const deletedMentionNodeIds = new Set(deletedMentionRows.map((r) => r.canonicalNodeId));
  const tripleHadSupportIds = new Set(deletedTsRows.map((r) => r.tripleId));
  const activeTsByTriple = new Map<string, Array<{ sliceId: string; sourceId: string }>>();
  for (const ts of activeTsRows) {
    if (!activeSourceIds.has(ts.sourceId) || !activeSliceIds.has(ts.sliceId)) continue;
    const arr = activeTsByTriple.get(ts.tripleId);
    if (arr) arr.push({ sliceId: ts.sliceId, sourceId: ts.sourceId });
    else activeTsByTriple.set(ts.tripleId, [{ sliceId: ts.sliceId, sourceId: ts.sourceId }]);
  }
  const hasSoftDeleteImpact = deletedMentionNodeIds.size > 0 || tripleHadSupportIds.size > 0 || edgeRows.some((r) => r.sourceIds.some((sid) => !activeSourceIds.has(sid)));
  let nodeCount = nodeRows.length;
  let edgeCount = edgeRows.length;
  if (ovRows.length > 0 || nodeRows.some((n) => Boolean(n.mergedIntoId)) || hasSoftDeleteImpact) {
    const sanitizedRelations: RelationTriple[] = edgeRows.map((r) => {
      const tsRows = activeTsByTriple.get(r.id) ?? [];
      const origSourceIds = r.sourceIds.length > 0 ? r.sourceIds : tsRows.map((t) => t.sourceId);
      if (origSourceIds.length > 0 || tsRows.length > 0) tripleHadSupportIds.add(r.id);
      return {
        ...r,
        sourceIds: Array.from(new Set([...origSourceIds.filter((sid) => activeSourceIds.has(sid)), ...tsRows.map((t) => t.sourceId)])),
        sliceIds: tsRows.map((t) => t.sliceId),
        evidenceNote: '',
      };
    });
    for (const ov of ovRows) {
      if (ov.active && ov.overrideKind === 'add_edge') {
        const ovId = ov.targetEdgeId || `REL-OV-${ov.id}`;
        if ((ov.payloadJson?.sourceIds?.length ?? 0) > 0 || (ov.payloadJson?.sliceIds?.length ?? 0) > 0) tripleHadSupportIds.add(ovId);
      }
    }
    const governed = applyUserGraphOverrides({
      canonicalNodes: nodeRows.map((n) => ({
        id: n.id, canonicalName: n.canonicalName, primaryTypeId: n.primaryTypeId, layoutX: n.layoutX, layoutY: n.layoutY,
      })),
      mentions: activeMentionRows.map((m) => ({
        id: m.id, canonicalNodeId: m.canonicalNodeId, canonicalName: m.canonicalName, entityTypeId: m.entityTypeId,
        sourceId: m.sourceId, locator: '', excerpt: '', confidence: 1, rationale: '', status: 'verified' as const,
      })),
      relations: sanitizedRelations,
      nodeMergedIntoMap: new Map(nodeRows.map((n) => [n.id, n.mergedIntoId ?? null])),
      overrides: ovRows.map((ov) => ({ ...ov, payload: ov.payloadJson ?? {} })),
    });
    const pruned = pruneSoftDeletedGraphOrphans({
      governed,
      activeSourceIds,
      activeSliceIds,
      deletedMentionNodeIds,
      tripleHadSupportIds,
    });
    nodeCount = pruned.canonicalNodes.length;
    edgeCount = pruned.relations.length;
  }
  return {
    id: project.id, title: project.title, description: project.description, caseDossierTitle: project.caseDossierTitle,
    isCase04Seed: project.isCase04Seed, isActive: project.isActive,
    activeStage: normalizeWorkspaceStage(project.activeStage, project.uiStateJson),
    sourceCount: srcRows.length, sliceCount: slRows.length, nodeCount, edgeCount,
    ownerUid: project.ownerUid ?? null, ownerEmail: project.ownerEmail ?? null,
    visibility: project.visibility === 'team' ? 'team' : 'private',
    createdAt: project.createdAt.toISOString(), updatedAt: project.updatedAt.toISOString(),
  };
}

export async function listProjects(db: AppDatabase, scope?: { uid: string } | null): Promise<ProjectSummary[]> {
  const q = db.select().from(schema.projects);
  const isGuest = Boolean(scope?.uid && hasGuestUidPrefix(scope.uid));
  const filtered = scope?.uid
    ? isGuest
      ? q.where(eq(schema.projects.ownerUid, scope.uid))
      : q.where(or(eq(schema.projects.visibility, 'team'), eq(schema.projects.ownerUid, scope.uid)))
    : q;
  const rows = await filtered.orderBy(desc(schema.projects.isCase04Seed), desc(schema.projects.updatedAt), asc(schema.projects.id));
  const summaries = await Promise.all(rows.map((row) => buildProjectSummary(db, row)));
  return isGuest ? summaries.map((s) => ({ ...s, ownerEmail: null })) : summaries;
}

export async function updateProjectVisibility(db: AppDatabase, projectId: string, visibility: 'private' | 'team'): Promise<ProjectSummary> {
  const [updated] = await db.update(schema.projects).set({ visibility, updatedAt: new Date() }).where(eq(schema.projects.id, projectId)).returning();
  if (!updated) throw new ProjectNotFoundError(projectId);
  return buildProjectSummary(db, updated);
}

const activeProjectIdCache = new WeakMap<AppDatabase, string>();
const activeProjectIdEpoch = new WeakMap<AppDatabase, number>();
const activeProjectMutationsInFlight = new WeakMap<AppDatabase, number>();
let nextProjectCommitSeq = 0;

export function invalidateActiveProjectIdCache(db: AppDatabase): void {
  activeProjectIdEpoch.set(db, (activeProjectIdEpoch.get(db) ?? 0) + 1);
  activeProjectIdCache.delete(db);
}
export function setCachedActiveProjectId(db: AppDatabase, _projectId: string | null): void {
  invalidateActiveProjectIdCache(db);
}
async function runProjectMutation<T>(db: AppDatabase, fn: (tx: AppDatabase) => Promise<T>): Promise<T> {
  activeProjectMutationsInFlight.set(db, (activeProjectMutationsInFlight.get(db) ?? 0) + 1);
  invalidateActiveProjectIdCache(db);
  try {
    return await db.transaction(async (tx) => {
      await lockProjectLifecycle(tx);
      const out = await fn(tx);
      nextProjectCommitSeq += 1;
      return out;
    });
  } finally {
    activeProjectMutationsInFlight.set(db, Math.max(0, (activeProjectMutationsInFlight.get(db) ?? 1) - 1));
    invalidateActiveProjectIdCache(db);
  }
}

export async function getActiveProjectId(db: AppDatabase): Promise<string | null> {
  if ((activeProjectMutationsInFlight.get(db) ?? 0) === 0) {
    const cached = activeProjectIdCache.get(db);
    if (cached !== undefined) return cached;
  }
  const readEpoch = activeProjectIdEpoch.get(db) ?? 0;
  const [active] = await db.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.isActive, true));
  const fallbackRow = active ? undefined : (
    await db.select({ id: schema.projects.id }).from(schema.projects)
      .orderBy(desc(schema.projects.updatedAt), asc(schema.projects.id)).limit(1)
  )[0];
  const id = active?.id ?? fallbackRow?.id ?? null;
  if (id && (activeProjectMutationsInFlight.get(db) ?? 0) === 0 && (activeProjectIdEpoch.get(db) ?? 0) === readEpoch) {
    activeProjectIdCache.set(db, id);
  }
  return id;
}

const slugifyProjectId = (title: string): string =>
  `proj-${title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36) || 'untitled'}-${crypto.randomBytes(3).toString('hex')}`;

export async function lockProjectLifecycle(db: AppDatabase): Promise<void> {
  await db.execute(sql`SELECT pg_advisory_xact_lock(hashtext('fieldnotes:project-lifecycle'))`);
}

export async function assertGuestProjectLimitInTx(
  tx: AppDatabase,
  ownerUid: string | null | undefined,
  maxProjectsForGuest: number | undefined,
): Promise<void> {
  if (!ownerUid || !GUEST_UID_RE.test(ownerUid) || maxProjectsForGuest === undefined) return;
  const res = await tx.execute(sql`
    SELECT COUNT(*)::int AS cnt
    FROM projects
    WHERE owner_uid = ${ownerUid}
  `);
  const rows = Array.isArray(res)
    ? (res as Array<{ cnt?: number | string }>)
    : ((res as { rows?: Array<{ cnt?: number | string }> }).rows ?? []);
  const activeCount = Number(rows[0]?.cnt ?? 0);
  if (activeCount >= maxProjectsForGuest) {
    throw new GuestError(
      429,
      'GUEST_LIMIT_REACHED',
      `Guest visits can keep up to ${maxProjectsForGuest} projects. Delete one or sign in with Google to continue.`,
    );
  }
}

export interface CreateBlankProjectInput {
  id?: string; title: string; description?: string;
  ownerUid?: string | null; ownerEmail?: string | null; visibility?: 'private' | 'team';
  workspaceDir?: string | null;
  maxProjectsForGuest?: number;
}
export async function createBlankProject(
  db: AppDatabase,
  input: CreateBlankProjectInput,
): Promise<{ project: ProjectSummary; workspace: StudioState }> {
  const cleanTitle = (input.title ?? '').trim() || 'Untitled Research Project';
  const projectId = input.id?.trim() || slugifyProjectId(cleanTitle);
  const scopedOwner = input.ownerUid?.trim() || null;
  const isGuestOwner = hasGuestUidPrefix(scopedOwner);
  const now = new Date();
  const inserted = await runProjectMutation(db, async (tx) => {
    await assertGuestProjectLimitInTx(tx, scopedOwner, input.maxProjectsForGuest);
    if (scopedOwner) {
      await tx.update(schema.projects).set({ isActive: false }).where(eq(schema.projects.ownerUid, scopedOwner));
    } else {
      await tx.update(schema.projects).set({ isActive: false });
    }
    const [created] = await tx.insert(schema.projects).values({
      id: projectId, title: cleanTitle, description: (input.description ?? '').trim(), caseDossierTitle: cleanTitle,
      isCase04Seed: false, isActive: true, activeStage: 'sources', activeLensId: null,
      ontologyColdStart: true, schemaVersion: 0, embeddingModelId: null,
      ownerUid: scopedOwner, ownerEmail: isGuestOwner ? null : (input.ownerEmail ?? null),
      visibility: isGuestOwner ? 'private' : (input.visibility === 'team' ? 'team' : 'private'),
      workspaceDir: typeof input.workspaceDir === 'string' && input.workspaceDir.trim() ? input.workspaceDir.trim() : null,
      uiStateJson: defaultProjectUiState(), createdAt: now, updatedAt: now,
    }).returning();
    return created!;
  });
  const [project, workspace] = await Promise.all([buildProjectSummary(db, inserted), hydrateWorkspaceState(db, projectId)]);
  return { project, workspace };
}

export async function activateProject(
  db: AppDatabase,
  projectId: string,
  ownerUid?: string | null,
): Promise<{ activeProjectId: string; workspace: StudioState }> {
  await runProjectMutation(db, async (tx) => {
    const [existing] = await tx.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.id, projectId));
    if (!existing) throw new ProjectNotFoundError(projectId);
    if (ownerUid?.trim()) {
      await tx.update(schema.projects).set({ isActive: false }).where(eq(schema.projects.ownerUid, ownerUid.trim()));
    } else {
      await tx.update(schema.projects).set({ isActive: false });
    }
    await tx.update(schema.projects).set({ isActive: true, updatedAt: new Date() }).where(eq(schema.projects.id, projectId));
  });
  return { activeProjectId: projectId, workspace: await hydrateWorkspaceState(db, projectId) };
}

export async function deleteProject(
  db: AppDatabase,
  blobStorage: BlobStorageAdapter,
  projectId: string,
  ownerUid?: string | null,
): Promise<{ ok: true; activeProjectId: string | null; workspace: StudioState | null }> {
  return runProjectMutation(db, async (tx) => {
    const [deleted] = await tx.delete(schema.projects).where(eq(schema.projects.id, projectId))
      .returning({ id: schema.projects.id, ownerUid: schema.projects.ownerUid });
    if (!deleted) throw new ProjectNotFoundError(projectId);
    // Atomically record deleted guest project ID inside the same lifecycle transaction
    // so a concurrent guest exit always observes either the project row or its tombstone (P1-9).
    if (deleted.ownerUid && GUEST_UID_RE.test(deleted.ownerUid)) {
      await tx.execute(sql`
        UPDATE guest_sessions
        SET deleted_project_ids = CASE
          WHEN ${deleted.id} = ANY(deleted_project_ids) THEN deleted_project_ids
          ELSE array_append(deleted_project_ids, ${deleted.id})
        END
        WHERE id = ${deleted.ownerUid}
      `);
    }
    const scopedOwner = ownerUid?.trim() || deleted.ownerUid?.trim() || null;
    const isGuestOwner = hasGuestUidPrefix(scopedOwner);
    const nextBase = tx.select({
      id: schema.projects.id,
      isActive: schema.projects.isActive,
      ownerUid: schema.projects.ownerUid,
    }).from(schema.projects);
    const scopedNextQuery = scopedOwner
      ? isGuestOwner
        ? nextBase.where(eq(schema.projects.ownerUid, scopedOwner))
        : nextBase.where(or(eq(schema.projects.ownerUid, scopedOwner), eq(schema.projects.visibility, 'team')))
      : nextBase;
    const [next] = await scopedNextQuery
      .orderBy(desc(schema.projects.isActive), desc(schema.projects.updatedAt), asc(schema.projects.id)).limit(1);
    let workspace: StudioState | null = null;
    if (next) {
      const canFlipActive = !scopedOwner || next.ownerUid === scopedOwner;
      if (!next.isActive && canFlipActive) {
        await tx.update(schema.projects).set({ isActive: true, updatedAt: new Date() }).where(eq(schema.projects.id, next.id));
      }
      workspace = await hydrateWorkspaceState(tx, next.id);
    }
    try { await blobStorage.deleteProjectBlobs(projectId); } catch (err) {
      throw err instanceof BlobDeletionError ? err : new BlobDeletionError(projectId, { cause: err });
    }
    return { ok: true as const, activeProjectId: next?.id ?? null, workspace };
  });
}

export async function exportProjectBundle(db: AppDatabase, projectId: string): Promise<ProjectExportBundle> {
  const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId));
  if (!project) throw new ProjectNotFoundError(projectId);
  const [
    ws, sourceRows, anchorRows, entityTypeRows, relationTypeRows,
    lensRows, membershipRows, nodeRows, tripleSliceRows, overrideRows, artifactRows,
  ] = await Promise.all([
    hydrateWorkspaceState(db, projectId),
    db.select().from(schema.sources)
      .where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.isStagedPreset, false), isNull(schema.sources.deletedAt)))
      .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
    db.select().from(schema.sourceAnchors).where(eq(schema.sourceAnchors.projectId, projectId))
      .orderBy(asc(schema.sourceAnchors.sortOrder), asc(schema.sourceAnchors.id)),
    db.select().from(schema.ontologyEntityTypes).where(eq(schema.ontologyEntityTypes.projectId, projectId))
      .orderBy(asc(schema.ontologyEntityTypes.sortOrder), asc(schema.ontologyEntityTypes.id)),
    db.select().from(schema.ontologyRelationTypes).where(eq(schema.ontologyRelationTypes.projectId, projectId))
      .orderBy(asc(schema.ontologyRelationTypes.sortOrder), asc(schema.ontologyRelationTypes.id)),
    db.select().from(schema.ontologyLenses).where(eq(schema.ontologyLenses.projectId, projectId))
      .orderBy(asc(schema.ontologyLenses.sortOrder), asc(schema.ontologyLenses.id)),
    db.select().from(schema.lensTypeMemberships).where(eq(schema.lensTypeMemberships.projectId, projectId))
      .orderBy(asc(schema.lensTypeMemberships.sortOrder), asc(schema.lensTypeMemberships.id)),
    db.select().from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, projectId))
      .orderBy(asc(schema.canonicalNodes.createdAt), asc(schema.canonicalNodes.id)),
    db.select().from(schema.tripleSlices).where(eq(schema.tripleSlices.projectId, projectId))
      .orderBy(asc(schema.tripleSlices.sortOrder), asc(schema.tripleSlices.id)),
    db.select().from(schema.userGraphOverrides).where(eq(schema.userGraphOverrides.projectId, projectId))
      .orderBy(asc(schema.userGraphOverrides.createdAt), asc(schema.userGraphOverrides.id)),
    db.select().from(schema.artifacts).where(eq(schema.artifacts.projectId, projectId))
      .orderBy(asc(schema.artifacts.createdAt), asc(schema.artifacts.versionNo), asc(schema.artifacts.id)),
  ]);
  const activeSrc = new Set(sourceRows.map((s) => s.id));
  const activeSl = new Set(ws.slices.map((s) => s.id));
  const activeTr = new Set(ws.relations.map((r) => r.id));
  const survivingNodeIds = new Set<string>([
    ...(ws.canonicalNodes ?? []).map((n) => n.id),
    ...ws.mentions.map((m) => m.canonicalNodeId),
    ...ws.relations.flatMap((r) => [r.fromNodeId, r.toNodeId]),
  ]);
  // Preserve merged-into nodes whose redirect chain leads to a surviving node.
  const mergedMap = new Map(nodeRows.map((n) => [n.id, n.mergedIntoId ?? null]));
  const exportNodeIds = new Set(survivingNodeIds);
  for (const n of nodeRows) {
    if (!n.mergedIntoId) continue;
    let curr: string | null = n.mergedIntoId;
    const seen = new Set<string>([n.id]);
    while (curr && !seen.has(curr)) {
      if (survivingNodeIds.has(curr)) {
        exportNodeIds.add(n.id);
        break;
      }
      seen.add(curr);
      curr = mergedMap.get(curr) ?? null;
    }
  }
  const blobKeyBySrc = new Map(sourceRows.map((s) => [s.id, s.blobKey]));
  const { entityPool, relationPool, lenses } = projectOntologyLenses(
    entityTypeRows, relationTypeRows, lensRows, membershipRows,
  );

  const exportUiState: Record<string, unknown> = isPlainRecord(project.uiStateJson) ? { ...project.uiStateJson } : {};
  delete exportUiState.workspaceDirLastSyncedAt;
  delete exportUiState.workspaceDir;

  return {
    formatVersion: 'fieldnotes-project-export-v1', version: '1.0', exportedAt: new Date().toISOString(),
    project: {
      id: project.id, title: project.title, description: project.description, caseDossierTitle: project.caseDossierTitle,
      isCase04Seed: project.isCase04Seed, activeStage: normalizeWorkspaceStage(project.activeStage, project.uiStateJson),
      activeLensId: project.activeLensId, ontologyColdStart: project.ontologyColdStart, schemaVersion: project.schemaVersion,
      embeddingModelId: project.embeddingModelId, uiState: exportUiState,
      createdAt: project.createdAt.toISOString(), updatedAt: project.updatedAt.toISOString(),
    },
    themes: ws.projectThemes ?? [],
    sources: ws.sources.map((src) => ({
      ...src, hasBlob: Boolean(src.hasBlob), missingOriginalBlob: Boolean(src.missingOriginalBlob),
      blobKey: blobKeyBySrc.get(src.id) ?? null,
    })),
    sourceAnchors: anchorRows.filter((a) => activeSrc.has(a.sourceId)).map((a) => ({
      id: a.id, sourceId: a.sourceId, anchorKind: a.anchorKind, pageNo: a.pageNo ?? null, locator: a.locator,
      startSec: a.startSec ?? null, endSec: a.endSec ?? null, bbox: a.bboxJson ?? null, speaker: a.speaker ?? null,
      rawText: a.rawText, structuredPayload: a.structuredPayloadJson ?? null, sortOrder: a.sortOrder,
    })),
    slices: ws.slices,
    ontologyPool: {
      entityTypes: entityPool, relationTypes: relationPool, lenses,
      memberships: membershipRows.map((m) => ({
        id: m.id, lensId: m.lensId, memberKind: m.memberKind, entityTypeId: m.entityTypeId ?? null,
        relationTypeId: m.relationTypeId ?? null, overrideName: m.overrideName ?? null,
        overrideLabel: m.overrideLabel ?? null, overrideDescription: m.overrideDescription ?? null,
        overrideExamples: m.overrideExamples ?? null, sortOrder: m.sortOrder,
      })),
    },
    knowledgeGraph: {
      canonicalNodes: nodeRows.filter((n) => exportNodeIds.has(n.id)).map((n) => ({
        id: n.id, canonicalName: n.canonicalName, aliases: [...(n.aliases ?? [])], primaryTypeId: n.primaryTypeId,
        description: n.description, layoutX: n.layoutX, layoutY: n.layoutY,
        ...(n.userLayoutX !== null && n.userLayoutX !== undefined ? { userLayoutX: n.userLayoutX } : {}),
        ...(n.userLayoutY !== null && n.userLayoutY !== undefined ? { userLayoutY: n.userLayoutY } : {}),
        ...(typeof n.layoutPinned === 'boolean' ? { layoutPinned: n.layoutPinned } : {}),
        mergedIntoId: n.mergedIntoId && exportNodeIds.has(n.mergedIntoId) ? n.mergedIntoId : null,
      })),
      mentions: ws.mentions, relations: ws.relations,
      tripleSlices: tripleSliceRows.filter((ts) => activeTr.has(ts.tripleId) && activeSl.has(ts.sliceId) && activeSrc.has(ts.sourceId)).map((ts) => ({
        id: ts.id, tripleId: ts.tripleId, sliceId: ts.sliceId, sourceId: ts.sourceId, sortOrder: ts.sortOrder,
      })),
      overrides: overrideRows.map((ov) => ({
        id: ov.id, overrideKind: ov.overrideKind, targetNodeId: ov.targetNodeId ?? null,
        mergedIntoNodeId: ov.mergedIntoNodeId ?? null, targetEdgeId: ov.targetEdgeId ?? null,
        fromNodeId: ov.fromNodeId ?? null, relationTypeId: ov.relationTypeId ?? null, toNodeId: ov.toNodeId ?? null,
        payload: ov.payloadJson ?? {}, reason: ov.reason, active: ov.active, createdAt: ov.createdAt.toISOString(),
      })),
    },
    artifacts: artifactRows.map(hydrateArtifactFromRow),
    agentMessages: ws.agentMessages,
  };
}

export interface ImportProjectBundleOptions {
  mode?: ImportProjectMode;
  targetProjectId?: string;
  projectId?: string;
  title?: string;
  activate?: boolean;
  ownerUid?: string | null;
  ownerEmail?: string | null;
  visibility?: 'private' | 'team';
  maxProjectsForGuest?: number;
}

const OVERWRITE_DELETE_ORDER = [
  schema.tripleSlices, schema.entityMentions, schema.relationTriples, schema.userGraphOverrides,
  schema.canonicalNodes, schema.dataSlices, schema.sourceAnchors, schema.sources,
  schema.projectThemes, schema.lensTypeMemberships, schema.ontologyLenses, schema.ontologyRelationTypes,
  schema.ontologyEntityTypes, schema.agentMessages, schema.artifacts,
] as const;

type IdTable = PgTable & { id: AnyPgColumn };

async function findCollidingIds(tx: AppDatabase, table: IdTable, candidateIds: string[]): Promise<Set<string>> {
  const unique = Array.from(new Set(candidateIds.filter(Boolean)));
  const colliding = new Set<string>();
  for (let i = 0; i < unique.length; i += 400) {
    const rows = await tx.select({ id: table.id }).from(table).where(inArray(table.id, unique.slice(i, i + 400)));
    for (const r of rows) {
      if (typeof r.id === 'string') colliding.add(r.id);
    }
  }
  return colliding;
}

export async function insertInChunks<T extends PgTable>(
  tx: AppDatabase,
  table: T,
  rows: ReadonlyArray<T['$inferInsert']>,
): Promise<void> {
  for (let i = 0; i < rows.length; i += 200) {
    await tx.insert(table).values(rows.slice(i, i + 200) as T['$inferInsert'][]);
  }
}

export async function importProjectBundle(
  db: AppDatabase,
  rawBundle: unknown,
  opts: ImportProjectBundleOptions = {},
): Promise<ImportProjectResponse> {
  const mode: ImportProjectMode = opts.mode ?? 'create_new';
  if (mode !== 'create_new' && mode !== 'overwrite_existing') {
    throw new ProjectBundleValidationError(`Invalid import mode "${String(opts.mode)}". Expected "create_new" or "overwrite_existing".`, 'mode');
  }
  if (opts.title !== undefined && typeof opts.title !== 'string') {
    throw new ProjectBundleValidationError('Option "title" must be a string.', 'title');
  }
  if (opts.activate !== undefined && typeof opts.activate !== 'boolean') {
    throw new ProjectBundleValidationError('Option "activate" must be a boolean.', 'activate');
  }
  const requestedTarget = typeof opts.targetProjectId === 'string' ? opts.targetProjectId.trim() : '';
  if (mode === 'overwrite_existing' && !requestedTarget) {
    throw new ProjectBundleValidationError('Option "targetProjectId" is required when mode is "overwrite_existing".', 'targetProjectId');
  }

  const bundle = validateAndNormalizeBundle(rawBundle);
  const finalTitle = (opts.title?.trim() || bundle.project.title.trim()) || 'Imported Project';
  const shouldActivate = opts.activate !== false;
  const importTag = crypto.randomBytes(4).toString('hex');
  const now = new Date();
  const baseEpoch = now.getTime();
  const tsAt = (offset: number) => new Date(baseEpoch + offset);

  return runProjectMutation(db, async (tx) => {
    let targetProjectId = mode === 'overwrite_existing' ? requestedTarget : '';
    let existingRow: typeof schema.projects.$inferSelect | undefined;
    if (mode === 'overwrite_existing') {
      [existingRow] = await tx.select().from(schema.projects).where(eq(schema.projects.id, targetProjectId));
      if (!existingRow) throw new ProjectNotFoundError(targetProjectId);
      for (const tbl of OVERWRITE_DELETE_ORDER) await tx.delete(tbl).where(eq(tbl.projectId, targetProjectId));
    } else {
      await assertGuestProjectLimitInTx(tx, opts.ownerUid?.trim() || null, opts.maxProjectsForGuest);
      const requestedNewId = typeof opts.projectId === 'string' ? opts.projectId.trim() : '';
      if (requestedNewId) {
        const existing = await tx.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.id, requestedNewId)).limit(1);
        if (existing.length === 0) targetProjectId = requestedNewId;
      }
      for (let attempt = 0; attempt < 8 && !targetProjectId; attempt++) {
        const cand = requestedNewId ? `proj_${crypto.randomBytes(8).toString('hex')}` : slugifyProjectId(finalTitle);
        const existing = await tx.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.id, cand)).limit(1);
        if (existing.length === 0) targetProjectId = cand;
      }
      if (!targetProjectId) targetProjectId = `proj-${crypto.randomUUID()}`;
    }

    const remapAll = mode === 'create_new';
    const collisionSpecs: Array<[IdTable, string[]]> = [
      [schema.sources, bundle.sources.map((x) => x.id)],
      [schema.sourceAnchors, bundle.sourceAnchors.map((x) => x.id)],
      [schema.projectThemes, bundle.themes.map((x) => x.id)],
      [schema.dataSlices, bundle.slices.map((x) => x.id)],
      [schema.ontologyEntityTypes, bundle.ontologyPool.entityTypes.map((x) => x.id)],
      [schema.ontologyRelationTypes, bundle.ontologyPool.relationTypes.map((x) => x.id)],
      [schema.ontologyLenses, bundle.ontologyPool.lenses.map((x) => x.id)],
      [schema.lensTypeMemberships, bundle.ontologyPool.memberships.map((x) => x.id)],
      [schema.canonicalNodes, bundle.knowledgeGraph.canonicalNodes.map((x) => x.id)],
      [schema.entityMentions, bundle.knowledgeGraph.mentions.map((x) => x.id)],
      [schema.relationTriples, bundle.knowledgeGraph.relations.map((x) => x.id)],
      [schema.tripleSlices, bundle.knowledgeGraph.tripleSlices.map((x) => x.id)],
      [schema.userGraphOverrides, bundle.knowledgeGraph.overrides.map((x) => x.id)],
      [schema.artifacts, bundle.artifacts.map((x) => x.id ?? '').filter(Boolean)],
      [schema.agentMessages, bundle.agentMessages.map((x) => x.id)],
    ];
    const collisions = remapAll
      ? collisionSpecs.map(() => new Set<string>())
      : await Promise.all(collisionSpecs.map(([tbl, ids]) => findCollidingIds(tx, tbl, ids)));

    const makeAlloc = (prefix: string, idx: number) => {
      const col = collisions[idx]!;
      const used = new Set<string>();
      let seq = 1;
      return (oldId?: string | null): string => {
        const clean = typeof oldId === 'string' ? oldId.trim() : '';
        if (!remapAll && clean && !col.has(clean) && !used.has(clean)) {
          used.add(clean);
          return clean;
        }
        for (;;) {
          const cand = `${prefix}-${importTag}-${seq++}`;
          if (!col.has(cand) && !used.has(cand)) {
            used.add(cand);
            return cand;
          }
        }
      };
    };
    const [
      allocSrc, allocAnc, allocThm, allocSlc, allocEt, allocRt, allocLens, allocLtm,
      allocNode, allocMen, allocRel, allocTs, allocOv, allocArt, allocMsg,
    ] = ['src', 'anc', 'thm', 'slc', 'et', 'rt', 'lens', 'ltm', 'node', 'm', 'rel', 'ts', 'ugo', 'art', 'msg'].map((p, i) => makeAlloc(p, i));

    interface EmbeddedAnchor {
      anchorKind: SourceAnchorKind; locator: string; startSec: number | null; endSec: number | null;
      bboxJson: AnchorBBoxJson | null; speaker: string | null; rawText: string;
    }
    const sourceIdMap = new Map<string, string>();
    const embeddedAnchors = new Map<string, EmbeddedAnchor>();
    for (const src of bundle.sources) {
      sourceIdMap.set(src.id, allocSrc!(src.id));
      for (const seg of src.segments ?? []) {
        const kind: SourceAnchorKind = src.modality === 'audio' || src.modality === 'video'
          ? 'audio_segment' : seg.speaker ? 'speaker_turn' : 'paragraph';
        embeddedAnchors.set(`${src.id}|${seg.id}`, {
          anchorKind: kind, locator: seg.locator || 'Segment', startSec: seg.startTimeSec ?? null,
          endSec: seg.endTimeSec ?? null, bboxJson: null, speaker: seg.speaker ?? null, rawText: seg.text ?? '',
        });
      }
      for (const reg of src.regions ?? []) {
        embeddedAnchors.set(`${src.id}|${reg.id}`, {
          anchorKind: 'image_region', locator: reg.label || 'Region', startSec: null, endSec: null,
          bboxJson: { x: reg.x, y: reg.y, w: reg.w, h: reg.h }, speaker: null, rawText: reg.caption ?? '',
        });
      }
      for (const kf of src.keyframes ?? []) {
        embeddedAnchors.set(`${src.id}|${kf.id}`, {
          anchorKind: 'video_keyframe', locator: kf.locator || 'Keyframe', startSec: kf.timestampSec ?? null,
          endSec: null, bboxJson: null, speaker: null, rawText: kf.caption ?? '',
        });
      }
    }
    const anchorIdMap = new Map(bundle.sourceAnchors.map((a) => [a.id, allocAnc!(a.id)]));
    const themeIdMap = new Map(bundle.themes.map((t) => [t.id, allocThm!(t.id)]));
    const sliceIdMap = new Map<string, string>();
    const sliceNewSourceMap = new Map<string, string>();
    for (const sl of bundle.slices) {
      const nId = allocSlc!(sl.id);
      sliceIdMap.set(sl.id, nId);
      sliceNewSourceMap.set(nId, sourceIdMap.get(sl.sourceId)!);
    }
    const entityTypeIdMap = new Map(bundle.ontologyPool.entityTypes.map((e) => [e.id, allocEt!(e.id)]));
    const relationTypeIdMap = new Map(bundle.ontologyPool.relationTypes.map((r) => [r.id, allocRt!(r.id)]));
    const lensSlugToNewId = new Map<string, string>();
    const normalizedLenses = bundle.ontologyPool.lenses.map((lens) => {
      const slug = (lens.slug || lens.id || '').trim();
      const newId = allocLens!(lens.id);
      lensSlugToNewId.set(slug, newId);
      return { lens, slug, newId };
    });
    const nodeIdMap = new Map(bundle.knowledgeGraph.canonicalNodes.map((n) => [n.id, allocNode!(n.id)]));
    const mentionIdMap = new Map(bundle.knowledgeGraph.mentions.map((m) => [m.id, allocMen!(m.id)]));

    const overrideIdMap = new Map<string, string>();
    const syntheticEdgeIdMap = new Map<string, string>();
    const activeSyntheticAddEdges = new Set<string>();
    for (const ov of bundle.knowledgeGraph.overrides) {
      const newOvId = allocOv!(ov.id);
      overrideIdMap.set(ov.id, newOvId);
      if (ov.overrideKind === 'add_edge') {
        const oldSyn = ov.targetEdgeId || `REL-OV-${ov.id}`;
        syntheticEdgeIdMap.set(oldSyn, ov.targetEdgeId && !ov.targetEdgeId.startsWith('REL-OV-') ? allocRel!(ov.targetEdgeId) : `REL-OV-${newOvId}`);
        if (ov.active !== false) activeSyntheticAddEdges.add(oldSyn);
      }
    }
    const tsTripleIds = new Set(bundle.knowledgeGraph.tripleSlices.map((ts) => ts.tripleId));
    const relationIdMap = new Map<string, string>();
    const relationsToInsert: RelationTriple[] = [];
    for (const rel of bundle.knowledgeGraph.relations) {
      if (activeSyntheticAddEdges.has(rel.id) && !tsTripleIds.has(rel.id)) continue;
      relationIdMap.set(rel.id, allocRel!(rel.id));
      relationsToInsert.push(rel);
    }
    const remapEdgeId = (rawEdgeId: string | null | undefined): string | null => {
      if (typeof rawEdgeId !== 'string' || !rawEdgeId.trim()) return null;
      const t = rawEdgeId.trim();
      const direct = relationIdMap.get(t) ?? syntheticEdgeIdMap.get(t);
      if (direct) return direct;
      if (t.startsWith('REL-OV-')) {
        const mappedOv = overrideIdMap.get(t.slice(7));
        if (mappedOv) return `REL-OV-${mappedOv}`;
      }
      return t;
    };
    const artifactIdMap = new Map<string, string>();
    for (const art of bundle.artifacts) {
      const oldId = typeof art.id === 'string' && art.id.trim() ? art.id.trim() : '';
      const newId = allocArt!(oldId);
      if (oldId) artifactIdMap.set(oldId, newId);
    }
    const messageIdMap = new Map(bundle.agentMessages.map((m) => [m.id, allocMsg!(m.id)]));

    let resolvedActiveLensId = bundle.project.activeLensId ?? null;
    if (resolvedActiveLensId) {
      const matched = normalizedLenses.find((e) => e.slug === resolvedActiveLensId || e.lens.id === resolvedActiveLensId);
      if (matched) resolvedActiveLensId = matched.slug;
    }

    const asStr = (v: unknown, fb = ''): string => (typeof v === 'string' ? v : fb);
    const asOptStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);
    const asFin = (v: unknown, fb: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fb);
    const asOptFin = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const asStrArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    const asPair = (v: unknown): [number, number] | null =>
      Array.isArray(v) && v.length === 2 ? [Number(v[0]), Number(v[1])] : null;
    const rawUi = isPlainRecord(bundle.project.uiState) ? bundle.project.uiState : {};
    const rawUiMissing = new Set(asStrArr(rawUi.missingBlobSourceIds).map((id) => id.trim()).filter(Boolean));
    const missingBlobSourceIds: string[] = [];
    const missingBlobSources: MissingBlobSourceInfo[] = [];
    const sourceRows = bundle.sources.map((src, idx) => {
      const newSourceId = sourceIdMap.get(src.id)!;
      const hadBlob = Boolean(
        src.hasBlob || src.missingOriginalBlob ||
        (typeof src.blobKey === 'string' && src.blobKey.trim()) ||
        isStaleProjectMediaUrl(src.mediaUrl) || rawUiMissing.has(src.id),
      );
      const filename = typeof src.filename === 'string' && src.filename.trim() ? src.filename : src.title;
      const mimeType = typeof src.mimeType === 'string' && src.mimeType.trim() ? src.mimeType : null;
      if (hadBlob) {
        missingBlobSourceIds.push(newSourceId);
        missingBlobSources.push({
          sourceId: newSourceId, title: src.title, modality: src.modality,
          ...(filename ? { fileName: filename } : {}), ...(mimeType ? { mimeType } : {}),
        });
      }
      const ts = tsAt(idx);
      const cleanMediaUrl = typeof src.mediaUrl === 'string' && src.mediaUrl.trim() ? src.mediaUrl.trim() : null;
      return {
        id: newSourceId, projectId: targetProjectId, title: src.title, filename, modality: src.modality, mimeType,
        blobKey: null, hasBlob: false, sizeBytes: null,
        mediaUrl: hadBlob || isStaleProjectMediaUrl(src.mediaUrl) ? null : cleanMediaUrl,
        imageUrl: isStaleProjectMediaUrl(src.imageUrl) ? null : (typeof src.imageUrl === 'string' && src.imageUrl.trim() ? src.imageUrl.trim() : null),
        included: typeof src.included === 'boolean' ? src.included : true, isStagedPreset: false, presetId: null,
        meta: asStr(src.meta), summary: asStr(src.summary), dateRecorded: asStr(src.dateRecorded),
        durationSec: asOptFin(src.durationSec),
        waveformJson: Array.isArray(src.waveform) ? src.waveform.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)) : null,
        ingestStatus: src.ingestStatus === 'processing' || src.ingestStatus === 'failed' ? src.ingestStatus : 'ready',
        ingestError: asOptStr(src.ingestError), sortOrder: idx, createdAt: ts, updatedAt: ts,
      } satisfies typeof schema.sources.$inferInsert;
    });

    const rawCf = rawUi.graphCanvasFilter;
    let remappedCf: schema.ProjectUiStateJson['graphCanvasFilter'] = null;
    if (isPlainRecord(rawCf)) {
      if (rawCf.kind === 'entityType' && typeof rawCf.entityTypeId === 'string') {
        const mapped = entityTypeIdMap.get(rawCf.entityTypeId.trim());
        if (mapped) remappedCf = { kind: 'entityType', entityTypeId: mapped };
      } else if (rawCf.kind === 'edgeNature' && (rawCf.nature === 'observed' || rawCf.nature === 'hypothesis')) {
        remappedCf = { kind: 'edgeNature', nature: rawCf.nature };
      } else if (rawCf.kind === 'modality' && typeof rawCf.modality === 'string' && VALID_BUNDLE_MODALITIES.has(rawCf.modality)) {
        remappedCf = { kind: 'modality', modality: rawCf.modality as SourceModality };
      }
    }
    const rawSel = typeof rawUi.selectedGraphItemId === 'string' ? rawUi.selectedGraphItemId.trim() : '';
    const remappedSel = !rawSel ? null
      : relationIdMap.get(rawSel) ?? syntheticEdgeIdMap.get(rawSel) ?? (rawSel.startsWith('REL-OV-') ? remapEdgeId(rawSel) : nodeIdMap.get(rawSel) ?? null);

    const rawModFilter = rawUi.curateModalityFilter;
    const rawArtKind = rawUi.activeArtifactKind;
    const nextUiState = defaultProjectUiState({
      sourcesSubPage: typeof rawUi.sourcesSubPage === 'string' && VALID_SOURCES_SUBPAGES.has(rawUi.sourcesSubPage)
        ? (rawUi.sourcesSubPage as SourcesSubPageId) : 'curation',
      highlightedSliceId: typeof rawUi.highlightedSliceId === 'string' ? (sliceIdMap.get(rawUi.highlightedSliceId.trim()) ?? null) : null,
      sourceFilterId: typeof rawUi.sourceFilterId === 'string' ? (sourceIdMap.get(rawUi.sourceFilterId.trim()) ?? null) : null,
      curateModalityFilter: typeof rawModFilter === 'string' && VALID_BUNDLE_MODALITIES.has(rawModFilter)
        ? (rawModFilter as SourceModality) : null,
      curateContentCategoryFilter: typeof rawUi.curateContentCategoryFilter === 'string'
        ? (rawUi.curateContentCategoryFilter as SliceContentCategory) : null,
      curateSignalFilterId: typeof rawUi.curateSignalFilterId === 'string' ? rawUi.curateSignalFilterId : null,
      activeSliceTheme: isPresetSliceFocusThemeId(rawUi.activeSliceTheme as string) ? rawUi.activeSliceTheme as SliceFocusThemeId : 'all',
      activeThemeSlug: typeof rawUi.activeThemeSlug === 'string' && rawUi.activeThemeSlug.trim() ? rawUi.activeThemeSlug : 'all',
      sourcesSidebarCollapsed: Boolean(rawUi.sourcesSidebarCollapsed),
      selectedGraphItemId: remappedSel, graphCanvasFilter: remappedCf,
      includeSuggestedInGraph: typeof rawUi.includeSuggestedInGraph === 'boolean' ? rawUi.includeSuggestedInGraph : true,
      activeArtifactKind: typeof rawArtKind === 'string' && VALID_ARTIFACT_KINDS.has(rawArtKind)
        ? (rawArtKind as ArtifactKind) : 'framework',
      customSynthesisPrompt: typeof rawUi.customSynthesisPrompt === 'string' ? rawUi.customSynthesisPrompt : '',
      dismissedNudgeIds: Array.isArray(rawUi.dismissedNudgeIds) ? rawUi.dismissedNudgeIds.filter((id): id is string => typeof id === 'string') : [],
      agentDrawerOpen: Boolean(rawUi.agentDrawerOpen),
      ...(missingBlobSourceIds.length > 0 ? { missingBlobSourceIds } : {}),
      notice: typeof rawUi.notice === 'string' ? rawUi.notice : '',
      seq: typeof rawUi.seq === 'number' && Number.isFinite(rawUi.seq) && rawUi.seq >= 1 ? Math.floor(rawUi.seq) : 1,
    });

    const scopedOwner = opts.ownerUid?.trim() || null;
    const isGuestOwner = hasGuestUidPrefix(scopedOwner);
    if (shouldActivate) {
      if (scopedOwner) {
        await tx.update(schema.projects).set({ isActive: false }).where(eq(schema.projects.ownerUid, scopedOwner));
      } else {
        await tx.update(schema.projects).set({ isActive: false });
      }
    }
    const rawVer = bundle.project.schemaVersion;
    const projectFields = {
      title: finalTitle,
      description: typeof bundle.project.description === 'string' ? bundle.project.description : '',
      caseDossierTitle: opts.title?.trim() || bundle.project.caseDossierTitle?.trim() || finalTitle,
      isCase04Seed: targetProjectId === CASE_04_PROJECT_ID ? Boolean(bundle.project.isCase04Seed) : false,
      isActive: mode === 'overwrite_existing' ? (shouldActivate ? true : existingRow!.isActive) : shouldActivate,
      activeStage: normalizeWorkspaceStage(bundle.project.activeStage, nextUiState),
      activeLensId: resolvedActiveLensId,
      ontologyColdStart: Boolean(bundle.project.ontologyColdStart),
      schemaVersion: typeof rawVer === 'number' && Number.isFinite(rawVer) && rawVer >= 0 ? Math.floor(rawVer) : 1,
      embeddingModelId: typeof bundle.project.embeddingModelId === 'string' ? bundle.project.embeddingModelId : null,
      uiStateJson: nextUiState,
      updatedAt: now,
    };
    const [projectRow] = mode === 'overwrite_existing'
      ? await tx.update(schema.projects).set(projectFields).where(eq(schema.projects.id, targetProjectId)).returning()
      : await tx.insert(schema.projects).values({
          id: targetProjectId, ...projectFields,
          ownerUid: scopedOwner,
          ownerEmail: isGuestOwner ? null : (opts.ownerEmail ?? null),
          visibility: isGuestOwner ? 'private' : (opts.visibility === 'team' ? 'team' : 'private'),
          createdAt: now,
        }).returning();

    await insertInChunks(tx, schema.sources, sourceRows);

    const anchorRows: Array<typeof schema.sourceAnchors.$inferInsert> = bundle.sourceAnchors.flatMap((anc, idx) => {
      const sourceId = sourceIdMap.get(anc.sourceId);
      const id = anchorIdMap.get(anc.id);
      if (!sourceId || !id) return [];
      return [{
        id, projectId: targetProjectId, sourceId,
        anchorKind: (typeof anc.anchorKind === 'string' && VALID_ANCHOR_KINDS.has(anc.anchorKind)
          ? anc.anchorKind : 'paragraph') as SourceAnchorKind,
        pageNo: asOptFin(anc.pageNo), locator: asStr(anc.locator) || 'Anchor',
        startSec: asOptFin(anc.startSec), endSec: asOptFin(anc.endSec),
        bboxJson: isPlainRecord(anc.bbox) ? (anc.bbox as unknown as AnchorBBoxJson) : null, speaker: asOptStr(anc.speaker),
        rawText: asStr(anc.rawText),
        structuredPayloadJson: isPlainRecord(anc.structuredPayload)
          ? (anc.structuredPayload as unknown as AnchorStructuredPayloadJson) : null,
        sortOrder: asFin(anc.sortOrder, idx), createdAt: tsAt(idx),
      }];
    });
    const sliceAnchorMap = new Map<string, string>();
    for (const sl of bundle.slices) {
      const rawAncId = typeof sl.anchorId === 'string' ? sl.anchorId.trim() : '';
      let mapped = rawAncId ? anchorIdMap.get(rawAncId) : undefined;
      if (!mapped) {
        mapped = allocAnc!(rawAncId || undefined);
        if (rawAncId) anchorIdMap.set(rawAncId, mapped);
        const emb = rawAncId ? embeddedAnchors.get(`${sl.sourceId}|${rawAncId}`) : undefined;
        const fallbackKind: SourceAnchorKind = sl.method === 'image_region' ? 'image_region'
          : sl.method === 'video_clip' ? 'video_keyframe' : sl.method === 'audio_window' ? 'audio_segment' : 'paragraph';
        const anchorKind: SourceAnchorKind = typeof sl.anchorKind === 'string' && VALID_ANCHOR_KINDS.has(sl.anchorKind)
          ? (sl.anchorKind as SourceAnchorKind) : (emb?.anchorKind ?? fallbackKind);
        anchorRows.push({
          id: mapped, projectId: targetProjectId, sourceId: sourceIdMap.get(sl.sourceId)!,
          anchorKind, pageNo: asOptFin(sl.pageNo), locator: emb?.locator || asStr(sl.locator) || 'Restored Anchor',
          startSec: emb?.startSec ?? (Array.isArray(sl.audioRangeSec) ? sl.audioRangeSec[0] : sl.videoRangeSec?.[0]) ?? null,
          endSec: emb?.endSec ?? (Array.isArray(sl.audioRangeSec) ? sl.audioRangeSec[1] : sl.videoRangeSec?.[1]) ?? null,
          bboxJson: emb?.bboxJson ?? (isPlainRecord(sl.bbox) ? (sl.bbox as unknown as AnchorBBoxJson) : null),
          speaker: emb?.speaker ?? null,
          rawText: emb?.rawText || asStr(sl.rawQuote) || asStr(sl.summary) || asStr(sl.headline),
          structuredPayloadJson: isPlainRecord(sl.structuredPayload)
            ? (sl.structuredPayload as unknown as AnchorStructuredPayloadJson) : null,
          sortOrder: anchorRows.length, createdAt: tsAt(anchorRows.length + 1),
        });
      }
      sliceAnchorMap.set(sl.id, mapped);
    }
    await insertInChunks(tx, schema.sourceAnchors, anchorRows);
    await insertInChunks(tx, schema.projectThemes, bundle.themes.map((t, idx) => ({
      id: themeIdMap.get(t.id)!, projectId: targetProjectId, slug: (t.slug || t.id).trim(),
      label: asStr(t.label, t.slug), takeaway: asStr(t.takeaway), description: asStr(t.description),
      origin: t.origin === 'seed' || t.origin === 'user' ? t.origin : 'agent', sortOrder: idx, createdAt: tsAt(idx), updatedAt: tsAt(idx),
    })));
    await insertInChunks(tx, schema.dataSlices, bundle.slices.map((sl, idx) => ({
      id: sliceIdMap.get(sl.id)!, projectId: targetProjectId, sourceId: sourceIdMap.get(sl.sourceId)!, anchorId: sliceAnchorMap.get(sl.id)!,
      method: asStr(sl.method) || 'text_span', locator: asStr(sl.locator), headline: asStr(sl.headline), summary: asStr(sl.summary),
      fieldsJson: Array.isArray(sl.fields) ? sl.fields.filter(isPlainRecord).map((f) => ({ label: asStr(f.label), value: asStr(f.value) })) : [],
      signals: asStrArr(sl.signals), themeIds: asStrArr(sl.themes), epistemicBoundary: asStr(sl.boundary),
      rawQuote: asOptStr(sl.rawQuote), highlightSpan: asOptStr(sl.highlightSpan),
      audioRangeJson: asPair(sl.audioRangeSec), videoRangeJson: asPair(sl.videoRangeSec),
      regionId: typeof sl.regionId === 'string' && sl.regionId ? (anchorIdMap.get(sl.regionId) ?? sl.regionId) : null,
      keyframeId: typeof sl.keyframeId === 'string' && sl.keyframeId ? (anchorIdMap.get(sl.keyframeId) ?? sl.keyframeId) : null,
      focused: typeof sl.focused === 'boolean' ? sl.focused : true, isStagedPreset: false, presetId: null,
      embedding: null, embeddingSpaceId: null, sortOrder: idx, createdAt: tsAt(1000 + idx), updatedAt: tsAt(1000 + idx),
    })));
    await insertInChunks(tx, schema.ontologyEntityTypes, bundle.ontologyPool.entityTypes.map((et, idx) => ({
      id: entityTypeIdMap.get(et.id)!, projectId: targetProjectId, name: et.name,
      color: (typeof et.color === 'string' && VALID_ENTITY_COLOR_KEYS.has(et.color) ? et.color : 'teal') as EntityColorKey,
      description: asStr(et.description), examples: asStr(et.examples),
      origin: et.origin === 'user' ? 'user' : 'agent', sortOrder: idx, createdAt: tsAt(idx), updatedAt: tsAt(idx),
    })));
    await insertInChunks(tx, schema.ontologyRelationTypes, bundle.ontologyPool.relationTypes.map((rt, idx) => ({
      id: relationTypeIdMap.get(rt.id)!, projectId: targetProjectId, name: rt.name, label: asStr(rt.label, rt.name),
      fromTypeId: entityTypeIdMap.get(rt.fromTypeId)!, toTypeId: entityTypeIdMap.get(rt.toTypeId)!,
      description: asStr(rt.description), isSymmetric: Boolean(rt.isSymmetric),
      origin: rt.origin === 'user' ? 'user' : 'agent', sortOrder: idx, createdAt: tsAt(idx), updatedAt: tsAt(idx),
    })));
    await insertInChunks(tx, schema.ontologyLenses, normalizedLenses.map(({ lens, slug, newId }, idx) => ({
      id: newId, projectId: targetProjectId, slug, name: asStr(lens.name, slug), shortLabel: asStr(lens.shortLabel, slug),
      tagline: asStr(lens.tagline), description: asStr(lens.description),
      origin: lens.origin === 'seed' || lens.origin === 'user' ? lens.origin : 'agent', sortOrder: idx, createdAt: tsAt(idx), updatedAt: tsAt(idx),
    })));

    const resolvedLensSlugByRaw = resolveBundleMembershipLenses(
      normalizedLenses.map((e) => ({ id: e.lens.id, slug: e.slug, entityTypes: e.lens.entityTypes, relationTypes: e.lens.relationTypes })),
      bundle.ontologyPool.memberships,
    );
    const pushMem = (lensId: string, kind: 'entity' | 'relation', typeId: string, sortOrder: number, m?: typeof bundle.ontologyPool.memberships[number]) => ({
      id: allocLtm!(m?.id), projectId: targetProjectId, lensId, memberKind: kind,
      entityTypeId: kind === 'entity' ? typeId : null, relationTypeId: kind === 'relation' ? typeId : null,
      overrideName: m?.overrideName ?? null, overrideLabel: kind === 'relation' ? (m?.overrideLabel ?? null) : null,
      overrideDescription: m?.overrideDescription ?? null, overrideExamples: kind === 'entity' ? (m?.overrideExamples ?? null) : null, sortOrder,
    });
    const membershipRows: Array<typeof schema.lensTypeMemberships.$inferInsert> = bundle.ontologyPool.memberships.flatMap((m, idx) => {
      const slug = resolvedLensSlugByRaw.get(m.lensId);
      const lensId = slug ? lensSlugToNewId.get(slug) : undefined;
      const typeId = m.memberKind === 'entity'
        ? (m.entityTypeId ? entityTypeIdMap.get(m.entityTypeId) : undefined)
        : (m.relationTypeId ? relationTypeIdMap.get(m.relationTypeId) : undefined);
      return lensId && typeId ? [pushMem(lensId, m.memberKind, typeId, asFin(m.sortOrder, idx), m)] : [];
    });
    if (membershipRows.length === 0) {
      for (const e of normalizedLenses) {
        (e.lens.entityTypes ?? []).forEach((et, i) => {
          const eid = entityTypeIdMap.get(et.id);
          if (eid) membershipRows.push(pushMem(e.newId, 'entity', eid, i));
        });
        (e.lens.relationTypes ?? []).forEach((rt, i) => {
          const rid = relationTypeIdMap.get(rt.id);
          if (rid) membershipRows.push(pushMem(e.newId, 'relation', rid, i));
        });
      }
    }
    await insertInChunks(tx, schema.lensTypeMemberships, membershipRows);

    // Two-pass canonical_nodes (mergedIntoId: null first, then update self-FK)
    await insertInChunks(tx, schema.canonicalNodes, bundle.knowledgeGraph.canonicalNodes.map((n, idx) => ({
      id: nodeIdMap.get(n.id)!, projectId: targetProjectId, canonicalName: asStr(n.canonicalName, n.id),
      aliases: asStrArr(n.aliases), primaryTypeId: entityTypeIdMap.get(n.primaryTypeId)!, description: asStr(n.description),
      layoutX: asFin(n.layoutX, 0), layoutY: asFin(n.layoutY, 0),
      userLayoutX: asOptFin(n.userLayoutX), userLayoutY: asOptFin(n.userLayoutY),
      layoutPinned: typeof n.layoutPinned === 'boolean' ? n.layoutPinned : null,
      mergedIntoId: null, embedding: null, embeddingSpaceId: null, createdAt: tsAt(2000 + idx), updatedAt: tsAt(2000 + idx),
    })));
    for (const n of bundle.knowledgeGraph.canonicalNodes) {
      const newId = nodeIdMap.get(n.id);
      const targetId = n.mergedIntoId ? nodeIdMap.get(n.mergedIntoId) : undefined;
      if (newId && targetId && newId !== targetId) {
        await tx.update(schema.canonicalNodes).set({ mergedIntoId: targetId })
          .where(and(eq(schema.canonicalNodes.projectId, targetProjectId), eq(schema.canonicalNodes.id, newId)));
      }
    }

    await insertInChunks(tx, schema.entityMentions, bundle.knowledgeGraph.mentions.map((m, idx) => ({
      id: mentionIdMap.get(m.id)!, projectId: targetProjectId, canonicalNodeId: nodeIdMap.get(m.canonicalNodeId)!,
      canonicalName: asStr(m.canonicalName), entityTypeId: entityTypeIdMap.get(m.entityTypeId)!,
      sourceId: sourceIdMap.get(m.sourceId)!, sliceId: m.sliceId ? (sliceIdMap.get(m.sliceId) ?? null) : null,
      anchorId: m.anchorId ? (anchorIdMap.get(m.anchorId) ?? null) : null,
      segmentId: m.segmentId ? (anchorIdMap.get(m.segmentId) ?? m.segmentId) : null,
      regionId: m.regionId ? (anchorIdMap.get(m.regionId) ?? m.regionId) : null,
      locator: asStr(m.locator), excerpt: asStr(m.excerpt), confidence: asFin(m.confidence, 0.9), rationale: asStr(m.rationale),
      status: (typeof m.status === 'string' && VALID_VERIFICATION_STATUSES.has(m.status) ? m.status : 'verified') as VerificationStatus,
      isStagedPreset: false, presetId: null, createdAt: tsAt(3000 + idx), updatedAt: tsAt(3000 + idx),
    })));
    await insertInChunks(tx, schema.relationTriples, relationsToInsert.map((rel, idx) => {
      const defaultNature: EdgeNature = rel.status === 'suggested' || rel.trustTier === 'high_stakes' ? 'hypothesis' : 'observed';
      const edgeNature = (typeof rel.edgeNature === 'string' && VALID_EDGE_NATURES.has(rel.edgeNature)
        ? rel.edgeNature : defaultNature) as EdgeNature;
      return {
        id: relationIdMap.get(rel.id)!, projectId: targetProjectId, relationTypeId: relationTypeIdMap.get(rel.relationTypeId)!,
        fromNodeId: nodeIdMap.get(rel.fromNodeId)!, toNodeId: nodeIdMap.get(rel.toNodeId)!,
        edgeNature,
        status: (typeof rel.status === 'string' && VALID_VERIFICATION_STATUSES.has(rel.status) ? rel.status : 'verified') as VerificationStatus,
        trustTier: (typeof rel.trustTier === 'string' && VALID_TRUST_TIERS.has(rel.trustTier) ? rel.trustTier : 'routine') as TrustTier,
        evidenceNote: asStr(rel.evidenceNote), judgmentReason: asOptStr(rel.judgmentReason), confidence: asFin(rel.confidence, 0.9),
        sourceIds: Array.isArray(rel.sourceIds) ? rel.sourceIds.map((sid) => sourceIdMap.get(sid)).filter((s): s is string => Boolean(s)) : [],
        active: true, origin: 'agent', isStagedPreset: false, presetId: null, createdAt: tsAt(4000 + idx), updatedAt: tsAt(4000 + idx),
      };
    }));

    const seenTsPairs = new Set<string>();
    const tripleSliceRows: Array<typeof schema.tripleSlices.$inferInsert> = [];
    const pushTs = (tripleId: string, sliceId: string, sourceId: string, sortOrder: number, id?: string) => {
      const pair = `${tripleId}|${sliceId}`;
      if (seenTsPairs.has(pair)) return;
      seenTsPairs.add(pair);
      tripleSliceRows.push({ id: allocTs!(id), projectId: targetProjectId, tripleId, sliceId, sourceId, sortOrder });
    };
    bundle.knowledgeGraph.tripleSlices.forEach((ts, idx) => {
      const trId = relationIdMap.get(ts.tripleId);
      const slId = sliceIdMap.get(ts.sliceId);
      const srcId = (ts.sourceId ? sourceIdMap.get(ts.sourceId) : undefined) ?? (slId ? sliceNewSourceMap.get(slId) : undefined);
      if (trId && slId && srcId) pushTs(trId, slId, srcId, typeof ts.sortOrder === 'number' && Number.isFinite(ts.sortOrder) ? ts.sortOrder : idx, ts.id);
    });
    for (const rel of relationsToInsert) {
      const trId = relationIdMap.get(rel.id)!;
      (Array.isArray(rel.sliceIds) ? rel.sliceIds : []).forEach((oldSl, sIdx) => {
        const slId = sliceIdMap.get(oldSl);
        const srcId = slId ? sliceNewSourceMap.get(slId) : undefined;
        if (slId && srcId) pushTs(trId, slId, srcId, sIdx);
      });
    }
    await insertInChunks(tx, schema.tripleSlices, tripleSliceRows);

    let prevOvMs = baseEpoch + 4500;
    await insertInChunks(tx, schema.userGraphOverrides, bundle.knowledgeGraph.overrides.flatMap((ov) => {
      if (typeof ov.overrideKind !== 'string' || !VALID_OVERRIDE_KINDS.has(ov.overrideKind)) return [];
      const parsedMs = ov.createdAt ? Date.parse(ov.createdAt) : Number.NaN;
      prevOvMs = Number.isFinite(parsedMs) && parsedMs > prevOvMs ? parsedMs : prevOvMs + 1;
      const p = isPlainRecord(ov.payload) ? ov.payload : {};
      const payloadJson: UserGraphOverridePayloadJson = {
        ...(typeof p.newName === 'string' ? { newName: p.newName } : {}),
        ...(Array.isArray(p.aliases) ? { aliases: p.aliases.filter((a): a is string => typeof a === 'string') } : {}),
        ...(typeof p.newEntityTypeId === 'string' ? { newEntityTypeId: entityTypeIdMap.get(p.newEntityTypeId) ?? p.newEntityTypeId } : {}),
        ...(typeof p.edgeNature === 'string' && VALID_EDGE_NATURES.has(p.edgeNature) ? { edgeNature: p.edgeNature as EdgeNature } : {}),
        ...(typeof p.status === 'string' && VALID_VERIFICATION_STATUSES.has(p.status) ? { status: p.status as VerificationStatus } : {}),
        ...(typeof p.evidenceNote === 'string' ? { evidenceNote: p.evidenceNote } : {}),
        ...(typeof p.judgmentReason === 'string' ? { judgmentReason: p.judgmentReason } : {}),
        ...(Array.isArray(p.sliceIds) ? { sliceIds: asStrArr(p.sliceIds).map((id) => sliceIdMap.get(id) ?? id) } : {}),
        ...(Array.isArray(p.sourceIds) ? { sourceIds: asStrArr(p.sourceIds).map((id) => sourceIdMap.get(id) ?? id) } : {}),
        ...(typeof p.confidence === 'number' && Number.isFinite(p.confidence) ? { confidence: p.confidence } : {}),
      };
      return [{
        id: overrideIdMap.get(ov.id)!, projectId: targetProjectId, overrideKind: ov.overrideKind,
        targetNodeId: ov.targetNodeId ? (nodeIdMap.get(ov.targetNodeId) ?? ov.targetNodeId) : null,
        mergedIntoNodeId: ov.mergedIntoNodeId ? (nodeIdMap.get(ov.mergedIntoNodeId) ?? ov.mergedIntoNodeId) : null,
        targetEdgeId: remapEdgeId(ov.targetEdgeId),
        fromNodeId: ov.fromNodeId ? (nodeIdMap.get(ov.fromNodeId) ?? ov.fromNodeId) : null,
        relationTypeId: ov.relationTypeId ? (relationTypeIdMap.get(ov.relationTypeId) ?? ov.relationTypeId) : null,
        toNodeId: ov.toNodeId ? (nodeIdMap.get(ov.toNodeId) ?? ov.toNodeId) : null,
        payloadJson, reason: typeof ov.reason === 'string' ? ov.reason : '', active: ov.active !== false, createdAt: new Date(prevOvMs),
      }];
    }));

    const rewriteSections = (rawSec: unknown) =>
      Array.isArray(rawSec) ? rawSec.filter(isPlainRecord).map((sec) => ({
        heading: typeof sec.heading === 'string' ? sec.heading : '', takeaway: typeof sec.takeaway === 'string' ? sec.takeaway : '',
        body: typeof sec.body === 'string' ? sec.body : '',
        citedNodeIds: asStrArr(sec.citedNodeIds).map((id) => nodeIdMap.get(id) ?? id),
        citedEdgeIds: asStrArr(sec.citedEdgeIds).map((id) => remapEdgeId(id) ?? id),
      })) : [];
    const rewriteGaps = (rawGaps: unknown): EvidenceGapAction[] =>
      Array.isArray(rawGaps) ? rawGaps.filter(isPlainRecord).map((g, gIdx) => {
        const at = g.actionType;
        const actionType: EvidenceGapAction['actionType'] =
          at === 'ingest_preset' || at === 'review_lead' || at === 'open_add_source' ? at : 'open_add_source';
        const rawPayload = typeof g.payload === 'string' ? g.payload : '';
        return {
          id: typeof g.id === 'string' && g.id.trim() ? g.id : `gap-${gIdx + 1}`,
          label: typeof g.label === 'string' ? g.label : '', detail: typeof g.detail === 'string' ? g.detail : '',
          actionType, payload: actionType === 'review_lead' && rawPayload ? (remapEdgeId(rawPayload) ?? rawPayload) : rawPayload,
        };
      }) : [];

    // Two-pass artifacts (parentArtifactId: null first, then update self-FK)
    const maxVerByKind = new Map<DeliverableKind, number>();
    const usedVerByKind = new Map<DeliverableKind, Set<number>>();
    const artParentUpdates: Array<{ newId: string; parentNewId: string }> = [];
    const artifactRows = bundle.artifacts.map((art, idx) => {
      const oldId = typeof art.id === 'string' && art.id.trim() ? art.id.trim() : '';
      const newId = oldId ? artifactIdMap.get(oldId)! : allocArt!();
      const kind: DeliverableKind = typeof art.kind === 'string' && VALID_ARTIFACT_KINDS.has(art.kind) ? art.kind as DeliverableKind : 'custom';
      const usedVers = usedVerByKind.get(kind) ?? new Set<number>();
      let ver = typeof art.versionNo === 'number' && Number.isFinite(art.versionNo) && art.versionNo >= 1
        ? Math.floor(art.versionNo) : (maxVerByKind.get(kind) ?? 0) + 1;
      while (usedVers.has(ver)) ver = (maxVerByKind.get(kind) ?? ver) + 1;
      usedVers.add(ver);
      usedVerByKind.set(kind, usedVers);
      maxVerByKind.set(kind, Math.max(maxVerByKind.get(kind) ?? 0, ver));
      if (typeof art.parentArtifactId === 'string' && art.parentArtifactId.trim()) {
        const parentNewId = artifactIdMap.get(art.parentArtifactId.trim());
        if (parentNewId && parentNewId !== newId) artParentUpdates.push({ newId, parentNewId });
      }
      const parsed = art.createdAt ? Date.parse(art.createdAt) : Number.NaN;
      return {
        id: newId, projectId: targetProjectId, kind, versionNo: ver, parentArtifactId: null,
        customPrompt: typeof art.customPrompt === 'string' ? art.customPrompt : null,
        title: typeof art.title === 'string' ? art.title : 'Untitled Report', subtitle: typeof art.subtitle === 'string' ? art.subtitle : '',
        generatedAtVersion: typeof art.generatedAtVersion === 'number' && Number.isFinite(art.generatedAtVersion) ? art.generatedAtVersion : 1,
        groundedNodeCount: typeof art.groundedNodeCount === 'number' && Number.isFinite(art.groundedNodeCount) ? art.groundedNodeCount : 0,
        groundedEdgeCount: typeof art.groundedEdgeCount === 'number' && Number.isFinite(art.groundedEdgeCount) ? art.groundedEdgeCount : 0,
        sectionsJson: rewriteSections(art.sections), evidenceGapsJson: rewriteGaps(art.evidenceGaps),
        markdownContent: typeof art.markdownContent === 'string' ? art.markdownContent : '',
        createdAt: Number.isFinite(parsed) ? new Date(parsed) : tsAt(5000 + idx),
      };
    });
    await insertInChunks(tx, schema.artifacts, artifactRows);
    for (const { newId, parentNewId } of artParentUpdates) {
      await tx.update(schema.artifacts).set({ parentArtifactId: parentNewId })
        .where(and(eq(schema.artifacts.projectId, targetProjectId), eq(schema.artifacts.id, newId)));
    }

    const messageRows: Array<typeof schema.agentMessages.$inferInsert> = bundle.agentMessages.map((msg, idx) => {
      const actions: AgentActionChip[] | null = Array.isArray(msg.actions)
        ? msg.actions.map((act) => ({
            ...act,
            payload: act.actionType === 'inspect_slice' ? (sliceIdMap.get(act.payload) ?? act.payload)
              : act.actionType === 'inspect_source' ? (sourceIdMap.get(act.payload) ?? act.payload)
                : act.actionType === 'approve_lead' ? (remapEdgeId(act.payload) ?? act.payload) : act.payload,
          }))
        : null;
      const snap = isPlainRecord(msg.artifact) ? msg.artifact : null;
      const remappedSnap: GeneratedArtifact | null = snap ? {
        ...(snap as unknown as GeneratedArtifact),
        ...(typeof snap.id === 'string' && snap.id.trim() ? { id: artifactIdMap.get(snap.id.trim()) ?? snap.id.trim() } : {}),
        parentArtifactId: typeof snap.parentArtifactId === 'string' && snap.parentArtifactId.trim()
          ? (artifactIdMap.get(snap.parentArtifactId.trim()) ?? null) : null,
        sections: rewriteSections(snap.sections), evidenceGaps: rewriteGaps(snap.evidenceGaps),
      } : null;
      return {
        id: messageIdMap.get(msg.id)!, projectId: targetProjectId, role: msg.role === 'user' ? 'user' : 'agent',
        timestamp: typeof msg.timestamp === 'string' ? msg.timestamp : '', stage: msg.stage ?? null,
        text: typeof msg.text === 'string' ? msg.text : '', actionsJson: actions, pageUpdateJson: msg.pageUpdate ?? null,
        artifactId: typeof msg.artifactId === 'string' && msg.artifactId.trim() ? (artifactIdMap.get(msg.artifactId.trim()) ?? null) : null,
        artifactSnapshotJson: remappedSnap, artifactMarkdown: typeof msg.artifactMarkdown === 'string' ? msg.artifactMarkdown : null,
        modelSetupCard: Boolean(msg.modelSetupCard), sortOrder: idx, createdAt: tsAt(6000 + idx),
      };
    });
    await insertInChunks(tx, schema.agentMessages, messageRows);

    const [project, workspace] = await Promise.all([buildProjectSummary(tx, projectRow!), hydrateWorkspaceState(tx, targetProjectId)]);
    return {
      project, workspace, missingBlobSources,
      summary: {
        mode, projectId: targetProjectId, sourceCount: project.sourceCount, sliceCount: project.sliceCount,
        nodeCount: project.nodeCount, edgeCount: project.edgeCount, artifactCount: artifactRows.length,
        messageCount: messageRows.length, missingBlobSourceCount: missingBlobSources.length, missingBlobSources,
      },
    };
  });
}

export interface RebindSourceBlobInDbParams {
  projectId: string;
  sourceId: string;
  filename: string;
  mimeType: string;
  blobKey: string;
  sizeBytes: number;
  contentSha256?: string | null;
}

export async function rebindSourceBlobInDb(db: AppDatabase, params: RebindSourceBlobInDbParams): Promise<{ previousBlobKey: string | null }> {
  const { projectId, sourceId, filename, mimeType, blobKey, sizeBytes, contentSha256 } = params;
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('fieldnotes:curation'), hashtext(${projectId}))`);
    const [projectRow] = await tx.select().from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1);
    if (!projectRow) throw new ProjectNotFoundError(projectId);
    const [existingSource] = await tx.select().from(schema.sources)
      .where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.id, sourceId))).limit(1);
    if (!existingSource || existingSource.deletedAt !== null) throw new SourceNotFoundError(projectId, sourceId);

    const expectedMediaFamily = classifySourceMediaFamily(existingSource);
    const actualMediaFamily = classifyUploadedMediaFamily({ mimeType, filename });
    if (!actualMediaFamily || actualMediaFamily !== expectedMediaFamily) {
      throw new IncompatibleMediaTypeError({
        expectedModality: existingSource.modality, expectedMediaFamily,
        actualMediaFamily: actualMediaFamily ?? 'unknown',
        actualMimeType: cleanMediaMimeType(mimeType) || 'application/octet-stream',
      });
    }

    const now = new Date();
    const mediaUrl = `/api/projects/${encodeURIComponent(projectId)}/sources/${encodeURIComponent(sourceId)}/media`;
    await tx.update(schema.sources).set({
      filename, mimeType, blobKey, hasBlob: true, sizeBytes, mediaUrl,
      ...(contentSha256 !== undefined ? { contentSha256 } : {}),
      imageUrl: existingSource.modality === 'image' ? mediaUrl : existingSource.imageUrl,
      ingestStatus: 'ready', ingestError: null, updatedAt: now,
    }).where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.id, sourceId)));

    const prevUi: schema.ProjectUiStateJson = isPlainRecord(projectRow.uiStateJson) ? { ...projectRow.uiStateJson } : {};
    if (Array.isArray(prevUi.missingBlobSourceIds)) {
      const nextIds = prevUi.missingBlobSourceIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter((id) => id && id !== sourceId);
      if (nextIds.length > 0) prevUi.missingBlobSourceIds = nextIds;
      else delete prevUi.missingBlobSourceIds;
    }
    if (typeof prevUi.seq === 'number' && Number.isFinite(prevUi.seq)) prevUi.seq += 1;
    await tx.update(schema.projects).set({ uiStateJson: prevUi, updatedAt: now }).where(eq(schema.projects.id, projectId));
    return { previousBlobKey: existingSource.blobKey ?? null };
  });
}
