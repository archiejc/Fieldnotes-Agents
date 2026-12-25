import crypto from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type {
  UserGraphOverrideKind,
  UserGraphOverridePayloadJson,
} from '../../src/domain/apiTypes';
import type {
  AgentMessage,
  EdgeNature,
  StageId,
  VerificationStatus,
} from '../../src/domain/data';
import type { AppDatabase } from '../db/client';
import * as schema from '../db/schema';
import {
  computeDeterministicTextEmbedding768,
  DETERMINISTIC_EMBEDDING_SPACE_ID,
} from '../db/seedCase04';
import { applyUserGraphOverrides, type OverrideRuleInput } from '../db/workspaceHydrator';
import { getActiveGuestUid } from '../guest/guestWork';
import {
  normalizeEmbeddingTo768,
  type SkillExecutionContext,
  type TaskModelSlot,
} from './types';

export type DbOrTx = Pick<AppDatabase, 'select' | 'insert' | 'update'>;

// --- Shared Strict Zod Enums & Schemas ---

export const StageIdSchema = z.enum(['sources', 'ontology', 'studio', 'synthesis']);
export const SourceModalitySchema = z.enum(['document', 'audio', 'image', 'video']);
export const VALID_ENTITY_COLORS = ['teal', 'lapis', 'amber', 'crimson', 'plum', 'forest'] as const;
export const EntityColorKeySchema = z.enum(VALID_ENTITY_COLORS);
export const EdgeNatureSchema = z.enum(['observed', 'tension', 'hypothesis']);
export const VerificationStatusSchema = z.enum(['verified', 'suggested', 'rejected']);
export const TrustTierSchema = z.enum(['routine', 'high_stakes']);
export const DeliverableKindSchema = z.enum(['framework', 'design', 'contradictions', 'timeline', 'custom']);

export const PageUpdateNoticeSchema = z.object({
  stage: StageIdSchema,
  summary: z.string(),
});

export const AgentActionChipSchema = z.object({
  id: z.string(),
  label: z.string(),
  actionType: z.enum([
    'focus_theme', 'apply_lens', 'goto_stage', 'inspect_slice', 'inspect_source',
    'approve_lead', 'generate_artifact', 'open_add_source', 'open_model_setup', 'induce_lenses',
    'restore_source',
  ]),
  payload: z.string(),
});

export const EvidenceGapActionSchema = z.object({
  id: z.string(),
  label: z.string(),
  detail: z.string(),
  actionType: z.enum(['ingest_preset', 'open_add_source', 'review_lead']),
  payload: z.string(),
});

// --- Pure String / Hash / Math Helpers ---

export function shortHash(value: string, len = 6): string {
  return crypto.createHash('sha1').update(value).digest('hex').slice(0, len);
}

export function deterministicSlug(raw: string, fallbackPrefix: string, maxAscii = 26): string {
  const trimmed = raw.normalize('NFKC').trim();
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxAscii);
  if (ascii.length >= 2 && !/[^\x00-\x7f]/.test(trimmed)) return ascii;
  const digest = shortHash(trimmed.toLowerCase() || fallbackPrefix, 6);
  return ascii ? `${ascii}-${digest}` : `${fallbackPrefix}-${digest}`;
}

export function normalizeTextKey(raw: string): string {
  return (raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function capPromptText(raw: string | null | undefined, maxLen: number): string {
  const normalized = (raw ?? '').replace(/\s+/g, ' ').trim();
  return normalized.length <= maxLen
    ? normalized
    : `${normalized.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function formatHHMM(date = new Date()): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

export function cleanNonEmptyStrings(arr: ReadonlyArray<string> | null | undefined): string[] | null {
  if (!arr || arr.length === 0) return null;
  const cleaned = Array.from(new Set(arr.map((s) => s.trim()).filter(Boolean)));
  return cleaned.length > 0 ? cleaned : null;
}

export const escapeLikePattern = (raw: string): string => raw.replace(/[\\%_]/g, (m) => `\\${m}`);

export function maxNumericIdSuffix(ids: Iterable<string>, prefix: string): number {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escaped}(\\d+)$`, 'i');
  let maxVal = 0;
  for (const id of ids) {
    const m = re.exec(id);
    if (m) {
      const n = Number.parseInt(m[1]!, 10);
      if (Number.isFinite(n) && n > maxVal) maxVal = n;
    }
  }
  return maxVal;
}

export function cosineSimilarity768(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) dot += (a[i] ?? 0) * (b[i] ?? 0);
  return dot;
}

export function clamp(val: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, val));
}

// --- Shared DB & Telemetry Helpers ---

export async function resolveSafeSkillRunFks(
  db: DbOrTx,
  params: { projectId?: string | null; rawProviderId?: string | null; rawMessageId?: string | null },
): Promise<{ projectId: string | null; providerId: string | null; messageId: string | null }> {
  const cleanProj = (params.projectId ?? '').trim();
  const [projRows, provRows, msgRows] = await Promise.all([
    cleanProj
      ? db.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.id, cleanProj)).limit(1)
      : Promise.resolve([]),
    params.rawProviderId
      ? db.select({ id: schema.providerProfiles.id }).from(schema.providerProfiles).where(eq(schema.providerProfiles.id, params.rawProviderId)).limit(1)
      : Promise.resolve([]),
    params.rawMessageId
      ? db.select({ id: schema.agentMessages.id }).from(schema.agentMessages).where(eq(schema.agentMessages.id, params.rawMessageId)).limit(1)
      : Promise.resolve([]),
  ]);
  return {
    projectId: projRows[0]?.id ?? null,
    providerId: provRows[0]?.id ?? null,
    messageId: msgRows[0]?.id ?? null,
  };
}

interface RecordSkillRunParams {
  id: string;
  projectExists?: boolean;
  projectId: string | null;
  skillName: string;
  slot: TaskModelSlot | 'none';
  stage: StageId;
  rawMessageId?: string | null;
  rawProviderId?: string | null;
  modelId?: string | null;
  status: 'succeeded' | 'failed';
  inputSummary: Record<string, unknown>;
  outputSummary: Record<string, unknown>;
  errorMessage?: string | null;
  startedAt: Date;
  skipFkCheck?: boolean;
}

export async function recordSkillRun(db: DbOrTx, params: RecordSkillRunParams): Promise<void> {
  const isGuestContext = Boolean(getActiveGuestUid());
  if (isGuestContext && (params.projectExists === false || !params.projectId?.trim())) {
    return;
  }

  const completedAt = new Date();
  const latencyMs = Math.max(0, completedAt.getTime() - params.startedAt.getTime());

  let safeProjectId = params.projectExists === false ? null : params.projectId;
  let safeProviderId = params.rawProviderId ?? null;
  let safeMessageId = params.rawMessageId ?? null;

  if (!params.skipFkCheck) {
    const fks = await resolveSafeSkillRunFks(db, {
      projectId: params.projectExists === true ? null : params.projectId,
      rawProviderId: params.rawProviderId,
      rawMessageId: params.rawMessageId,
    });
    if (params.projectExists === undefined) safeProjectId = fks.projectId;
    safeProviderId = fks.providerId;
    safeMessageId = fks.messageId;
  }

  if (isGuestContext && !safeProjectId?.trim()) {
    return;
  }

  await db.insert(schema.agentSkillRuns).values({
    id: params.id,
    projectId: safeProjectId,
    messageId: safeMessageId,
    skillName: params.skillName,
    slot: params.slot,
    providerId: safeProviderId,
    modelId: params.modelId ?? null,
    stage: params.stage,
    status: params.status,
    inputSummaryJson: {
      ...params.inputSummary,
      ...(params.rawMessageId ? { rawMessageId: params.rawMessageId } : {}),
    },
    outputSummaryJson: {
      ...params.outputSummary,
      ...(params.rawProviderId ? { rawProviderId: params.rawProviderId } : {}),
    },
    errorMessage: params.errorMessage ?? null,
    latencyMs,
    startedAt: params.startedAt,
    completedAt,
  });
}

export async function persistAgentMessage(
  db: DbOrTx,
  projectId: string,
  msg: AgentMessage,
  opts?: {
    stage?: StageId;
    artifactId?: string | null;
    artifactSnapshotJson?: AgentMessage['artifact'] | null;
    artifactMarkdown?: string | null;
    createdAt?: Date;
  },
): Promise<string> {
  const sortRes = await db
    .select({ maxSort: sql<number>`COALESCE(MAX(${schema.agentMessages.sortOrder}), -1)` })
    .from(schema.agentMessages)
    .where(eq(schema.agentMessages.projectId, projectId));
  const nextSort = Number(sortRes[0]?.maxSort ?? -1) + 1;

  await db.insert(schema.agentMessages).values({
    id: msg.id,
    projectId,
    role: msg.role,
    timestamp: msg.timestamp,
    stage: opts?.stage ?? msg.stage ?? 'sources',
    text: msg.text,
    actionsJson: msg.actions ?? null,
    pageUpdateJson: msg.pageUpdate ?? null,
    artifactId: opts?.artifactId ?? msg.artifactId ?? null,
    artifactSnapshotJson: opts?.artifactSnapshotJson ?? null,
    artifactMarkdown: opts?.artifactMarkdown ?? null,
    modelSetupCard: Boolean(msg.modelSetupCard),
    sortOrder: nextSort,
    createdAt: opts?.createdAt ?? new Date(),
  });
  return msg.id;
}

export async function bumpProjectUiState(
  db: DbOrTx,
  projectId: string,
  prevUi: unknown,
  patch: Record<string, unknown>,
  now = new Date(),
): Promise<void> {
  const base = prevUi && typeof prevUi === 'object' ? { ...(prevUi as Record<string, unknown>) } : {};
  await db
    .update(schema.projects)
    .set({
      uiStateJson: {
        ...base,
        ...patch,
        seq: (typeof base.seq === 'number' ? base.seq : 1) + 1,
      },
      updatedAt: now,
    })
    .where(eq(schema.projects.id, projectId));
}

// --- Shared Override / Lock Index Helpers ---

export interface RawOverrideRow {
  id: string;
  overrideKind: UserGraphOverrideKind;
  targetNodeId: string | null;
  mergedIntoNodeId: string | null;
  targetEdgeId: string | null;
  fromNodeId: string | null;
  relationTypeId: string | null;
  toNodeId: string | null;
  payloadJson: UserGraphOverridePayloadJson;
  reason: string;
  active: boolean;
}

export function mapActiveOverrideRules(rawOverrides: ReadonlyArray<RawOverrideRow>): OverrideRuleInput[] {
  return rawOverrides
    .filter((ov) => ov.active)
    .map((ov) => ({
      id: ov.id,
      overrideKind: ov.overrideKind,
      targetNodeId: ov.targetNodeId,
      mergedIntoNodeId: ov.mergedIntoNodeId,
      targetEdgeId: ov.targetEdgeId,
      fromNodeId: ov.fromNodeId,
      relationTypeId: ov.relationTypeId,
      toNodeId: ov.toNodeId,
      payload: ov.payloadJson,
      reason: ov.reason,
      active: ov.active,
    }));
}

function resolveOverrideEdgeKey(
  ov: OverrideRuleInput,
  tripleById: ReadonlyMap<string, { fromNodeId: string; relationTypeId: string; toNodeId: string }>,
  resolveNodeId: (id: string) => string,
): string | null {
  let { fromNodeId: fromId, relationTypeId: relTypeId, toNodeId: toId } = ov;
  if ((!fromId || !relTypeId || !toId) && ov.targetEdgeId) {
    const matched = tripleById.get(ov.targetEdgeId);
    if (matched) {
      fromId = fromId ?? matched.fromNodeId;
      relTypeId = relTypeId ?? matched.relationTypeId;
      toId = toId ?? matched.toNodeId;
    }
  }
  return fromId && relTypeId && toId
    ? `${resolveNodeId(fromId)}|${relTypeId}|${resolveNodeId(toId)}`
    : null;
}

export interface BaseOverrideLockSets {
  overrideRules: OverrideRuleInput[];
  resolveNodeId: (nodeId: string) => string;
  deletedNodeIds: Set<string>;
  lockedNodeNames: Map<string, string>;
  lockedNodeTypes: Map<string, string>;
  suppressedSemanticEdges: Set<string>;
  lockedEdgeNatures: Map<string, { edgeNature: EdgeNature; status: VerificationStatus }>;
}

export function buildBaseOverrideLocks(params: {
  rawNodes: ReadonlyArray<{
    id: string;
    canonicalName: string;
    aliases: string[];
    primaryTypeId: string;
    layoutX: number;
    layoutY: number;
    mergedIntoId: string | null;
  }>;
  rawTriples: ReadonlyArray<{
    id: string;
    fromNodeId: string;
    relationTypeId: string;
    toNodeId: string;
  }>;
  rawOverrides: ReadonlyArray<RawOverrideRow>;
}): BaseOverrideLockSets {
  const overrideRules = mapActiveOverrideRules(params.rawOverrides);
  const { resolveNodeId, deletedNodeIds } = applyUserGraphOverrides({
    canonicalNodes: params.rawNodes.map((n) => ({
      id: n.id,
      canonicalName: n.canonicalName,
      primaryTypeId: n.primaryTypeId,
      aliases: [...(n.aliases ?? [])],
      layoutX: n.layoutX,
      layoutY: n.layoutY,
    })),
    mentions: [],
    relations: [],
    overrides: overrideRules,
    nodeMergedIntoMap: new Map(params.rawNodes.map((n) => [n.id, n.mergedIntoId])),
  });

  const tripleById = new Map(params.rawTriples.map((t) => [t.id, t]));
  const lockedNodeNames = new Map<string, string>();
  const lockedNodeTypes = new Map<string, string>();
  const suppressedSemanticEdges = new Set<string>();
  const lockedEdgeNatures = new Map<string, { edgeNature: EdgeNature; status: VerificationStatus }>();

  for (const ov of overrideRules) {
    if (ov.overrideKind === 'rename_node' && ov.targetNodeId && ov.payload?.newName?.trim()) {
      lockedNodeNames.set(resolveNodeId(ov.targetNodeId), ov.payload.newName.trim());
    } else if (ov.overrideKind === 'retype_node' && ov.targetNodeId && ov.payload?.newEntityTypeId?.trim()) {
      lockedNodeTypes.set(resolveNodeId(ov.targetNodeId), ov.payload.newEntityTypeId.trim());
    } else if (ov.overrideKind === 'delete_edge') {
      const semKey = resolveOverrideEdgeKey(ov, tripleById, resolveNodeId);
      if (semKey) suppressedSemanticEdges.add(semKey);
    } else if (ov.overrideKind === 'set_edge_nature' || ov.overrideKind === 'add_edge') {
      const semKey = resolveOverrideEdgeKey(ov, tripleById, resolveNodeId);
      if (semKey) {
        const edgeNature: EdgeNature = ov.payload?.edgeNature ?? 'observed';
        const status: VerificationStatus = ov.payload?.status ?? (edgeNature === 'observed' ? 'verified' : 'suggested');
        lockedEdgeNatures.set(semKey, { edgeNature, status });
      }
    }
  }

  return {
    overrideRules,
    resolveNodeId,
    deletedNodeIds,
    lockedNodeNames,
    lockedNodeTypes,
    suppressedSemanticEdges,
    lockedEdgeNatures,
  };
}

// --- Shared 768-d Embedding Helpers ---

export async function computeBatchEmbeddings768(
  ctx: SkillExecutionContext,
  texts: string[],
): Promise<Array<{ vector: number[]; spaceId: string }>> {
  if (texts.length === 0) return [];
  const result = (await ctx.modelRouter.isSlotConfigured('embedding'))
    ? await ctx.modelRouter.embedTexts(texts, { isQuery: false })
    : null;
  return texts.map((text, idx) => {
    const raw = result?.vectors[idx];
    if (result && raw?.length) {
      const vector = normalizeEmbeddingTo768(raw);
      if (vector.some((v) => v !== 0)) {
        return { vector, spaceId: result.embeddingSpaceId ?? result.modelId };
      }
    }
    return {
      vector: computeDeterministicTextEmbedding768(text),
      spaceId: DETERMINISTIC_EMBEDDING_SPACE_ID,
    };
  });
}

export async function computeQueryEmbedding768(
  ctx: SkillExecutionContext,
  query: string,
  allowedSpaceIds: ReadonlySet<string>,
): Promise<{ vector: number[]; spaceId: string } | null> {
  if (allowedSpaceIds.size > 0 && (await ctx.modelRouter.isSlotConfigured('embedding'))) {
    const embRes = await ctx.modelRouter.embedTexts([query], { isQuery: true });
    const spaceId = embRes.embeddingSpaceId ?? embRes.modelId;
    if (embRes.vectors[0]?.length && allowedSpaceIds.has(spaceId)) {
      const vector = normalizeEmbeddingTo768(embRes.vectors[0]);
      if (vector.some((v) => v !== 0)) return { vector, spaceId };
    }
  }
  if (allowedSpaceIds.has(DETERMINISTIC_EMBEDDING_SPACE_ID)) {
    const vector = computeDeterministicTextEmbedding768(query);
    if (vector.some((v) => v !== 0)) {
      return { vector, spaceId: DETERMINISTIC_EMBEDDING_SPACE_ID };
    }
  }
  return null;
}

// --- Shared Alias Lookup Helper ---

export function buildEntityOrRelationAliasIndex<T>(
  items: ReadonlyArray<T>,
  getKeys: (item: T) => ReadonlyArray<string | null | undefined>,
): Map<string, T> {
  const map = new Map<string, T>();
  for (const item of items) {
    for (const raw of getKeys(item)) {
      if (!raw) continue;
      const lower = raw.trim().toLowerCase();
      if (lower && !map.has(lower)) map.set(lower, item);
      const norm = normalizeTextKey(raw);
      if (norm && !map.has(norm)) map.set(norm, item);
    }
  }
  return map;
}
