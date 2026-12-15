import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, asc, cosineDistance, desc, eq, isNotNull, sql } from 'drizzle-orm';
import type {
  UserGraphOverrideKind,
  UserGraphOverridePayloadJson,
} from '../../../src/domain/apiTypes';
import type {
  AgentActionChip,
  EdgeNature,
  VerificationStatus,
} from '../../../src/domain/data';
import type { AppDatabase } from '../../db/client';
import * as schema from '../../db/schema';
import {
  computeDeterministicTextEmbedding768,
  DETERMINISTIC_EMBEDDING_SPACE_ID,
} from '../../db/seedCase04';
import {
  applyUserGraphOverrides,
  hydrateWorkspaceState,
  ProjectNotFoundError,
  type OverrideRuleInput,
} from '../../db/workspaceHydrator';
import {
  loadSkillMarkdown,
  ModelNotConfiguredError,
  normalizeEmbeddingTo768,
  type SkillExecutionContext,
  type SkillModule,
} from '../types';
import {
  buildDomainProtocolPrompt,
  buildInvariantContractPrompt,
} from '../../harness/invDomContracts';
import { retrieveDomainExperiencesForTurn } from '../../harness/experienceStore';
import {
  inspectStage03GraphCandidate,
  MAX_STAGE_ATTEMPTS,
} from '../../harness/referenceFreeGuard';
import { sanitizeResearcherSurfaceText } from '../../harness/surfaceSanitizer';
import { partitionBalancedKgBatches } from '../balancedSampler';
import { computeLayeredGraphLayout } from './layoutEngine';
import {
  KgExtractionBatchLlmSchema,
  KgExtractorInputSchema,
  KgExtractorOutputSchema,
  type KgExtractorInput,
  type KgExtractorOutput,
  type LlmExtractedMention,
} from './schema';

export { computeLayeredGraphLayout };

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SKILL_MD_PATH = path.join(SKILL_DIR, 'SKILL.md');

export const DEFAULT_KG_BATCH_TIMEOUT_MS = 240_000;

const MAX_PROMPT_HEADLINE_CHARS = 160;
const MAX_PROMPT_SUMMARY_CHARS = 260;
const MAX_PROMPT_QUOTE_CHARS = 320;
const MAX_PROMPT_BOUNDARY_CHARS = 180;
const MAX_PROMPT_EXISTING_NODES = 80;
const MAX_PROMPT_NODE_ALIASES = 3;
const MAX_PROMPT_ALIAS_CHARS = 48;

function normalizeAndCapPromptText(
  raw: string | null | undefined,
  maxLen: number,
): string {
  const normalized = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export class KgBatchTimeoutError extends Error {
  public readonly statusCode = 504;
  public readonly isTransient = true;

  constructor(message: string) {
    super(message);
    this.name = 'KgBatchTimeoutError';
  }
}

function resolveKgBatchTimeoutMs(explicit?: number | null): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
    return Math.floor(explicit);
  }
  const envRaw = process.env.FIELDNOTES_KG_BATCH_TIMEOUT_MS?.trim();
  if (envRaw) {
    const parsed = Number.parseInt(envRaw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_KG_BATCH_TIMEOUT_MS;
}

function isKgBatchTimeoutError(err: unknown): boolean {
  if (err instanceof KgBatchTimeoutError) {
    return true;
  }
  const name = err instanceof Error ? err.name : '';
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:timeout|timed?\s*out|etimedout|deadline[_\s-]*exceeded|gateway\s+timeout)/i.test(
    `${name} ${code} ${msg}`,
  );
}

function isTransientKgBatchError(err: unknown): boolean {
  if (err instanceof ModelNotConfiguredError) {
    return false;
  }
  if (err instanceof KgBatchTimeoutError) {
    return true;
  }
  if (err && typeof err === 'object') {
    const status =
      typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : typeof (err as { statusCode?: unknown }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : null;
    if (status !== null && [408, 429, 500, 502, 503, 504].includes(status)) {
      return true;
    }
  }
  const name = err instanceof Error ? err.name : '';
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  const msg = err instanceof Error ? err.message : String(err);
  return /(?:timeout|timed?\s*out|abort|503|502|504|429|unavailable|overloaded|econnreset|econnrefused|etimedout|epipe|fetch\s+failed|network|rate\s*limit|transient|temporary|bad\s+gateway|gateway\s+timeout)/i.test(
    `${name} ${code} ${msg}`,
  );
}

let skillRunSeq = 0;

function shortHash(value: string, len = 6): string {
  return crypto.createHash('sha1').update(value).digest('hex').slice(0, len);
}

function deterministicSlug(raw: string, fallbackPrefix: string): string {
  const trimmed = raw.normalize('NFKC').trim();
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 26);
  const hasNonAscii = /[^\x00-\x7f]/.test(trimmed);
  if (ascii.length >= 2 && !hasNonAscii) {
    return ascii;
  }
  const digest = shortHash(trimmed.toLowerCase() || fallbackPrefix, 6);
  return ascii ? `${ascii}-${digest}` : `${fallbackPrefix}-${digest}`;
}

export function normalizeSurface(raw: string): string {
  return (raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const GENERIC_CONTAINER_STOPWORDS = new Set([
  'lamp',
  'pole',
  'luminaire',
  'streetlight',
  'light',
  'wall',
  'relay',
  'cabinet',
  'box',
  'work',
  'order',
  'ticket',
  'resident',
  'commuter',
  'alley',
  'street',
  'st',
  'junction',
  'corridor',
  'the',
  'of',
  'at',
]);

export function normalizeCoreConcept(raw: string): string {
  const norm = normalizeSurface(raw)
    .replace(/(路灯|灯杆|继电器柜|继电器|配电箱|工单|居民|交叉口|巷口)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = norm.split(' ').filter((t) => t && !GENERIC_CONTAINER_STOPWORDS.has(t));
  return tokens.length > 0 ? tokens.join(' ') : normalizeSurface(raw);
}

export type AssetSubCategory =
  | 'luminaire'
  | 'relay_cabinet'
  | 'box'
  | 'sensor'
  | 'record';

export interface AssetIdentifierSet {
  codes: Set<string>;
  nums: Set<string>;
  subCategory: AssetSubCategory | null;
}

export function classifyAssetSubCategory(
  strings: ReadonlyArray<string>,
): AssetSubCategory | null {
  const joined = strings
    .filter(Boolean)
    .map((s) => s.normalize('NFKC'))
    .join(' ');
  if (!joined.trim()) return null;

  if (
    /\b(?:work\s*order|ticket|log)s?\b|(?:^|[^a-zA-Z0-9])wo-\d+|(工单|台账|维修单|记录)/i.test(
      joined,
    )
  ) {
    return 'record';
  }
  if (/\b(?:relay|cabinet)s?\b|(继电器柜|继电器|控制柜)/i.test(joined)) {
    return 'relay_cabinet';
  }
  if (/\b(?:box|boxes)\b|(配电箱|接线箱|电箱)/i.test(joined)) {
    return 'box';
  }
  if (
    /\b(?:sensor|photoresistor|photocell|camera)s?\b|(探头|传感器|光敏电阻|摄像头)/i.test(
      joined,
    )
  ) {
    return 'sensor';
  }
  if (/\b(?:lamp|pole|luminaire|streetlight|light)s?\b|(路灯|灯杆|灯具|灯)/i.test(joined)) {
    return 'luminaire';
  }
  return null;
}

function extractNonNumericCore(strings: ReadonlyArray<string>): string {
  for (const s of strings) {
    const cleaned = normalizeCoreConcept(s)
      .replace(/\b\d+\b/g, ' ')
      .replace(/号/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned.length >= 2) return cleaned;
  }
  return '';
}

function hasCompatibleNumCategory(
  a: AssetIdentifierSet,
  b: AssetIdentifierSet,
  aStrings: ReadonlyArray<string>,
  bStrings: ReadonlyArray<string>,
): boolean {
  if (a.subCategory !== null && b.subCategory !== null) {
    return a.subCategory === b.subCategory;
  }
  const coreA = extractNonNumericCore(aStrings);
  const coreB = extractNonNumericCore(bStrings);
  return coreA.length >= 2 && coreA === coreB;
}

/**
 * Extracts explicit alphanumeric asset/ticket codes (`CODE:WO-612`, `CODE:R-04`),
 * numbered physical identifiers (`NUM:7` from `#07`, `Lamp #07`, `Pole 07`, `7号路灯`),
 * and hardware/asset sub-category (`luminaire | relay_cabinet | box | sensor | record`).
 */
export function extractAssetIdentifiers(strings: ReadonlyArray<string>): AssetIdentifierSet {
  const codes = new Set<string>();
  const nums = new Set<string>();

  for (const raw of strings) {
    if (!raw) continue;
    const text = raw.normalize('NFKC');

    const codeRegex = /(?:^|[^a-zA-Z0-9])([a-zA-Z]{1,5}-\d{1,6}[a-zA-Z]?)(?=$|[^a-zA-Z0-9])/g;
    let m: RegExpExecArray | null;
    while ((m = codeRegex.exec(text)) !== null) {
      codes.add(`CODE:${m[1]!.toUpperCase()}`);
    }

    // Strip matched CODE spans before scanning NUM patterns so R-04 does not also register NUM:4
    const withoutCodes = text.replace(
      /(?:^|[^a-zA-Z0-9])([a-zA-Z]{1,5}-\d{1,6}[a-zA-Z]?)(?=$|[^a-zA-Z0-9])/g,
      ' ',
    );

    const hashNumRegex = /(?:^|[^a-zA-Z0-9-])#\s*0*(\d+)\b/g;
    while ((m = hashNumRegex.exec(withoutCodes)) !== null) {
      nums.add(`NUM:${Number.parseInt(m[1]!, 10)}`);
    }

    const assetWordNumRegex =
      /\b(?:lamp|pole|luminaire|streetlight|light|relay|cabinet|box|sensor|camera|ticket|node|unit|station|pillar)\s*#?\s*0*(\d+)\b/gi;
    while ((m = assetWordNumRegex.exec(withoutCodes)) !== null) {
      nums.add(`NUM:${Number.parseInt(m[1]!, 10)}`);
    }

    const cjkHaoRegex =
      /(?:^|[^\d-])0*(\d+)\s*号(?:路灯|灯杆|灯|继电器柜|继电器|配电箱|柜|探头|传感器|节点)?/g;
    while ((m = cjkHaoRegex.exec(withoutCodes)) !== null) {
      nums.add(`NUM:${Number.parseInt(m[1]!, 10)}`);
    }
  }

  const subCategory = classifyAssetSubCategory(strings);
  return { codes, nums, subCategory };
}

function setsIntersect(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const item of a) {
    if (b.has(item)) return true;
  }
  return false;
}

/**
 * Hard Disjoint Identifier & Hardware Sub-Category Veto:
 * Prevents conflating distinct numbered/coded assets (`Lamp #07` vs `Lamp #08`, `Lamp #07` vs `Cabinet R-04`,
 * or `Lamp #07` vs `Relay Cabinet #07` / `7号配电箱` / `Sensor #07`) even at 1.0 cosine similarity.
 */
export function hasDisjointIdentifierConflict(
  a: AssetIdentifierSet,
  b: AssetIdentifierSet,
): boolean {
  if (a.subCategory && b.subCategory && a.subCategory !== b.subCategory) {
    return true;
  }
  const allA = new Set<string>([...a.codes, ...a.nums]);
  const allB = new Set<string>([...b.codes, ...b.nums]);
  if (allA.size > 0 && allB.size > 0 && !setsIntersect(allA, allB)) {
    return true;
  }
  if (a.codes.size > 0 && b.codes.size > 0 && !setsIntersect(a.codes, b.codes)) {
    return true;
  }
  if (a.nums.size > 0 && b.nums.size > 0 && !setsIntersect(a.nums, b.nums)) {
    return true;
  }
  return false;
}

function cosineSimilarity768(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return dot;
}

interface DeletedNodeFingerprint {
  typeIds: Set<string>;
  strings: string[];
  identifiers: AssetIdentifierSet;
}

interface GovernanceLockIndex {
  resolveNodeId: (nodeId: string) => string;
  deletedNodeIds: Set<string>;
  deletedNormalizedNames: Set<string>;
  deletedNodeFingerprints: DeletedNodeFingerprint[];
  lockedNodeNames: Map<string, string>;
  lockedNodeTypes: Map<string, string>;
  suppressedSemanticEdges: Set<string>;
  lockedEdgeNatures: Map<
    string,
    { edgeNature: EdgeNature; status: VerificationStatus }
  >;
}

function isSuppressedByDeletedNode(
  locks: GovernanceLockIndex,
  params: {
    matchedExistingNodeId?: string | null;
    entityTypeId: string;
    candidateStrings: ReadonlyArray<string>;
    candNormSurfaces: ReadonlyArray<string>;
    candIds: AssetIdentifierSet;
  },
): boolean {
  if (params.matchedExistingNodeId?.trim()) {
    const ref = params.matchedExistingNodeId.trim();
    if (locks.deletedNodeIds.has(ref) || locks.deletedNodeIds.has(locks.resolveNodeId(ref))) {
      return true;
    }
  }
  if (params.candNormSurfaces.some((ns) => locks.deletedNormalizedNames.has(ns))) {
    return true;
  }
  if (params.candIds.codes.size > 0 || params.candIds.nums.size > 0) {
    for (const fp of locks.deletedNodeFingerprints) {
      if (!fp.typeIds.has(params.entityTypeId)) continue;
      if (hasDisjointIdentifierConflict(params.candIds, fp.identifiers)) continue;
      const sharesCode =
        params.candIds.codes.size > 0 &&
        fp.identifiers.codes.size > 0 &&
        setsIntersect(params.candIds.codes, fp.identifiers.codes);
      const sharesNum =
        params.candIds.nums.size > 0 &&
        fp.identifiers.nums.size > 0 &&
        setsIntersect(params.candIds.nums, fp.identifiers.nums) &&
        hasCompatibleNumCategory(
          params.candIds,
          fp.identifiers,
          params.candidateStrings,
          fp.strings,
        );
      if (sharesCode || sharesNum) {
        return true;
      }
    }
  }
  return false;
}

function buildGovernanceLockIndex(params: {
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
  rawOverrides: ReadonlyArray<{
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
  }>;
}): GovernanceLockIndex {
  const nodeMergedIntoMap = new Map<string, string | null>(
    params.rawNodes.map((n) => [n.id, n.mergedIntoId]),
  );

  const overrideRules: OverrideRuleInput[] = params.rawOverrides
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

  const governed = applyUserGraphOverrides({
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
    nodeMergedIntoMap,
  });

  const { resolveNodeId, deletedNodeIds } = governed;
  const deletedNormalizedNames = new Set<string>();
  const deletedGroupMap = new Map<string, { typeIds: Set<string>; strings: string[] }>();

  const addDeletedSurface = (groupId: string, rawStr: string | null | undefined) => {
    const trimmed = (rawStr ?? '').trim();
    if (!trimmed) return;
    const norm = normalizeSurface(trimmed);
    if (norm) deletedNormalizedNames.add(norm);
    const entry = deletedGroupMap.get(groupId);
    if (entry && !entry.strings.includes(trimmed)) {
      entry.strings.push(trimmed);
    }
  };

  for (const n of params.rawNodes) {
    const rootId = resolveNodeId(n.id);
    if (deletedNodeIds.has(n.id) || deletedNodeIds.has(rootId)) {
      let entry = deletedGroupMap.get(rootId);
      if (!entry) {
        entry = { typeIds: new Set<string>(), strings: [] };
        deletedGroupMap.set(rootId, entry);
      }
      entry.typeIds.add(n.primaryTypeId);
      addDeletedSurface(rootId, n.canonicalName);
      for (const alias of n.aliases ?? []) {
        addDeletedSurface(rootId, alias);
      }
    }
  }

  for (const ov of overrideRules) {
    const candTargetIds = [ov.targetNodeId, ov.mergedIntoNodeId].filter(
      (id): id is string => Boolean(id && id.trim()),
    );
    for (const rawTid of candTargetIds) {
      const rootId = resolveNodeId(rawTid);
      if (deletedNodeIds.has(rawTid) || deletedNodeIds.has(rootId)) {
        let entry = deletedGroupMap.get(rootId);
        if (!entry) {
          entry = { typeIds: new Set<string>(), strings: [] };
          deletedGroupMap.set(rootId, entry);
        }
        if (ov.payload?.newEntityTypeId?.trim()) {
          entry.typeIds.add(ov.payload.newEntityTypeId.trim());
        }
        if (ov.payload?.newName) {
          addDeletedSurface(rootId, ov.payload.newName);
        }
        for (const alias of ov.payload?.aliases ?? []) {
          addDeletedSurface(rootId, alias);
        }
      }
    }
  }

  const deletedNodeFingerprints: DeletedNodeFingerprint[] = [];
  for (const entry of deletedGroupMap.values()) {
    const identifiers = extractAssetIdentifiers(entry.strings);
    if (identifiers.codes.size > 0 || identifiers.nums.size > 0) {
      deletedNodeFingerprints.push({
        typeIds: entry.typeIds,
        strings: entry.strings,
        identifiers,
      });
    }
  }

  const lockedNodeNames = new Map<string, string>();
  const lockedNodeTypes = new Map<string, string>();
  const suppressedSemanticEdges = new Set<string>();
  const lockedEdgeNatures = new Map<
    string,
    { edgeNature: EdgeNature; status: VerificationStatus }
  >();

  const tripleById = new Map(params.rawTriples.map((t) => [t.id, t]));

  for (const ov of overrideRules) {
    if (ov.overrideKind === 'rename_node' && ov.targetNodeId && ov.payload?.newName?.trim()) {
      lockedNodeNames.set(resolveNodeId(ov.targetNodeId), ov.payload.newName.trim());
    } else if (
      ov.overrideKind === 'retype_node' &&
      ov.targetNodeId &&
      ov.payload?.newEntityTypeId?.trim()
    ) {
      lockedNodeTypes.set(resolveNodeId(ov.targetNodeId), ov.payload.newEntityTypeId.trim());
    } else if (ov.overrideKind === 'delete_edge') {
      if (ov.fromNodeId && ov.relationTypeId && ov.toNodeId) {
        suppressedSemanticEdges.add(
          `${resolveNodeId(ov.fromNodeId)}|${ov.relationTypeId}|${resolveNodeId(ov.toNodeId)}`,
        );
      }
      if (ov.targetEdgeId) {
        const matched = tripleById.get(ov.targetEdgeId);
        if (matched) {
          suppressedSemanticEdges.add(
            `${resolveNodeId(matched.fromNodeId)}|${matched.relationTypeId}|${resolveNodeId(matched.toNodeId)}`,
          );
        }
      }
    } else if (ov.overrideKind === 'set_edge_nature' || ov.overrideKind === 'add_edge') {
      const nextNature: EdgeNature = ov.payload?.edgeNature ?? 'observed';
      const nextStatus: VerificationStatus =
        ov.payload?.status ?? (nextNature === 'observed' ? 'verified' : 'suggested');
      let fromId = ov.fromNodeId;
      let relTypeId = ov.relationTypeId;
      let toId = ov.toNodeId;
      if ((!fromId || !relTypeId || !toId) && ov.targetEdgeId) {
        const matched = tripleById.get(ov.targetEdgeId);
        if (matched) {
          fromId = fromId ?? matched.fromNodeId;
          relTypeId = relTypeId ?? matched.relationTypeId;
          toId = toId ?? matched.toNodeId;
        }
      }
      if (fromId && relTypeId && toId) {
        lockedEdgeNatures.set(
          `${resolveNodeId(fromId)}|${relTypeId}|${resolveNodeId(toId)}`,
          { edgeNature: nextNature, status: nextStatus },
        );
      }
    }
  }

  return {
    resolveNodeId,
    deletedNodeIds,
    deletedNormalizedNames,
    deletedNodeFingerprints,
    lockedNodeNames,
    lockedNodeTypes,
    suppressedSemanticEdges,
    lockedEdgeNatures,
  };
}

async function computeBatchEmbeddings768(
  ctx: SkillExecutionContext,
  texts: string[],
): Promise<Array<{ vector: number[]; spaceId: string }>> {
  if (texts.length === 0) return [];
  const result = await ctx.modelRouter.isSlotConfigured('embedding')
    ? await ctx.modelRouter.embedTexts(texts, { isQuery: false })
    : null;

  return texts.map((text, idx) => {
    const raw = result?.vectors[idx];
    if (result && raw?.length) {
      const vector = normalizeEmbeddingTo768(raw);
      if (vector.some((value) => value !== 0)) {
        return { vector, spaceId: result.embeddingSpaceId ?? result.modelId };
      }
    }
    return {
      vector: computeDeterministicTextEmbedding768(text),
      spaceId: DETERMINISTIC_EMBEDDING_SPACE_ID,
    };
  });
}

async function recordSkillRun(
  db: AppDatabase,
  params: {
    skillRunId: string;
    projectExists: boolean;
    projectId: string;
    rawMessageId: string | null;
    rawProviderId: string | null;
    modelId: string | null;
    status: 'succeeded' | 'failed';
    inputSummary: Record<string, unknown>;
    outputSummary: Record<string, unknown>;
    errorMessage?: string | null;
    startedAt: Date;
  },
): Promise<void> {
  const completedAt = new Date();
  const latencyMs = Math.max(0, completedAt.getTime() - params.startedAt.getTime());

  let safeProviderId: string | null = null;
  if (params.rawProviderId) {
    const pRows = await db
      .select({ id: schema.providerProfiles.id })
      .from(schema.providerProfiles)
      .where(eq(schema.providerProfiles.id, params.rawProviderId))
      .limit(1);
    if (pRows.length > 0) safeProviderId = pRows[0]!.id;
  }

  let safeMessageId: string | null = null;
  if (params.rawMessageId) {
    const mRows = await db
      .select({ id: schema.agentMessages.id })
      .from(schema.agentMessages)
      .where(eq(schema.agentMessages.id, params.rawMessageId))
      .limit(1);
    if (mRows.length > 0) safeMessageId = mRows[0]!.id;
  }

  await db.insert(schema.agentSkillRuns).values({
    id: params.skillRunId,
    projectId: params.projectExists ? params.projectId : null,
    messageId: safeMessageId,
    skillName: 'kg-extractor-resolver',
    slot: 'fast_extract',
    providerId: safeProviderId,
    modelId: params.modelId,
    stage: 'ontology',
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

interface WorkingCanonicalNode {
  id: string;
  canonicalName: string;
  aliases: string[];
  primaryTypeId: string;
  description: string;
  existingLayoutX: number | null;
  existingLayoutY: number | null;
  embedding: number[];
  embeddingSpaceId: string | null;
  isNew: boolean;
  dirtyExisting: boolean;
}

export async function runKgExtractorResolver(
  rawInput: KgExtractorInput,
  ctx: SkillExecutionContext,
): Promise<KgExtractorOutput> {
  const startedAt = new Date();
  const projHash = shortHash(ctx.projectId, 6);
  const skillRunId = `sr-kgx-${projHash}-${Date.now()}-${++skillRunSeq}`;
  const input = KgExtractorInputSchema.parse(rawInput);
  const mode = input.mode ?? 'full';
  const resume = input.resume === true;
  const rawMessageId = input.messageId ?? null;
  let projectExists = false;
  let rawProviderId: string | null = null;
  let usedModelId: string | null = null;

  try {
    ctx.emitStep?.('Loading focused slices, ontology pool & researcher governance locks…');

    const projectRows = await ctx.db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.id, ctx.projectId))
      .limit(1);
    const project = projectRows[0];
    if (!project) {
      throw new ProjectNotFoundError(ctx.projectId);
    }
    projectExists = true;

    const [
      allSources,
      allAnchors,
      allSlices,
      poolEntityTypes,
      poolRelationTypes,
      allMemberships,
      rawNodes,
      rawMentions,
      rawTriples,
      rawOverrides,
    ] = await Promise.all([
      ctx.db
        .select()
        .from(schema.sources)
        .where(eq(schema.sources.projectId, ctx.projectId))
        .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
      ctx.db
        .select()
        .from(schema.sourceAnchors)
        .where(eq(schema.sourceAnchors.projectId, ctx.projectId))
        .orderBy(asc(schema.sourceAnchors.sortOrder), asc(schema.sourceAnchors.id)),
      ctx.db
        .select()
        .from(schema.dataSlices)
        .where(eq(schema.dataSlices.projectId, ctx.projectId))
        .orderBy(asc(schema.dataSlices.sortOrder), asc(schema.dataSlices.id)),
      ctx.db
        .select()
        .from(schema.ontologyEntityTypes)
        .where(eq(schema.ontologyEntityTypes.projectId, ctx.projectId))
        .orderBy(asc(schema.ontologyEntityTypes.sortOrder), asc(schema.ontologyEntityTypes.id)),
      ctx.db
        .select()
        .from(schema.ontologyRelationTypes)
        .where(eq(schema.ontologyRelationTypes.projectId, ctx.projectId))
        .orderBy(asc(schema.ontologyRelationTypes.sortOrder), asc(schema.ontologyRelationTypes.id)),
      ctx.db
        .select()
        .from(schema.lensTypeMemberships)
        .where(eq(schema.lensTypeMemberships.projectId, ctx.projectId))
        .orderBy(asc(schema.lensTypeMemberships.sortOrder), asc(schema.lensTypeMemberships.id)),
      ctx.db
        .select()
        .from(schema.canonicalNodes)
        .where(eq(schema.canonicalNodes.projectId, ctx.projectId))
        .orderBy(asc(schema.canonicalNodes.createdAt), asc(schema.canonicalNodes.id)),
      ctx.db
        .select()
        .from(schema.entityMentions)
        .where(eq(schema.entityMentions.projectId, ctx.projectId))
        .orderBy(asc(schema.entityMentions.createdAt), asc(schema.entityMentions.id)),
      ctx.db
        .select()
        .from(schema.relationTriples)
        .where(eq(schema.relationTriples.projectId, ctx.projectId))
        .orderBy(asc(schema.relationTriples.createdAt), asc(schema.relationTriples.id)),
      ctx.db
        .select()
        .from(schema.userGraphOverrides)
        .where(eq(schema.userGraphOverrides.projectId, ctx.projectId))
        .orderBy(asc(schema.userGraphOverrides.createdAt), asc(schema.userGraphOverrides.id)),
    ]);

    const includedSources = allSources.filter((s) => !s.isStagedPreset && s.included);
    const includedSourceMap = new Map(includedSources.map((s) => [s.id, s]));
    const anchorById = new Map(allAnchors.map((a) => [a.id, a]));

    const requestedSliceFilter =
      input.sliceIds && input.sliceIds.length > 0 ? new Set(input.sliceIds) : null;
    const extractedSliceIds = resume
      ? new Set(
          rawMentions
            .filter(
              (m) =>
                !m.isStagedPreset &&
                typeof m.sliceId === 'string' &&
                m.sliceId.trim().length > 0,
            )
            .map((m) => m.sliceId!.trim()),
        )
      : null;
    const targetSlices = allSlices.filter(
      (sl) =>
        !sl.isStagedPreset &&
        sl.focused &&
        includedSourceMap.has(sl.sourceId) &&
        (!requestedSliceFilter || requestedSliceFilter.has(sl.id)) &&
        (!extractedSliceIds || !extractedSliceIds.has(sl.id)),
    );

    const entityTypeById = new Map(poolEntityTypes.map((et) => [et.id, et]));
    const entityTypeByNormName = new Map<string, typeof poolEntityTypes[number]>();
    for (const et of poolEntityTypes) {
      entityTypeByNormName.set(normalizeSurface(et.name), et);
      entityTypeByNormName.set(normalizeSurface(et.id), et);
    }
    for (const m of allMemberships) {
      if (m.memberKind === 'entity' && m.entityTypeId && m.overrideName) {
        const et = entityTypeById.get(m.entityTypeId);
        const normOv = normalizeSurface(m.overrideName);
        if (et && normOv && !entityTypeByNormName.has(normOv)) {
          entityTypeByNormName.set(normOv, et);
        }
      }
    }

    const relationTypeById = new Map(poolRelationTypes.map((rt) => [rt.id, rt]));
    const relationTypeByNormName = new Map<string, typeof poolRelationTypes[number]>();
    for (const rt of poolRelationTypes) {
      relationTypeByNormName.set(normalizeSurface(rt.name), rt);
      relationTypeByNormName.set(normalizeSurface(rt.label), rt);
      relationTypeByNormName.set(normalizeSurface(rt.id), rt);
    }
    for (const m of allMemberships) {
      if (m.memberKind === 'relation' && m.relationTypeId) {
        const rt = relationTypeById.get(m.relationTypeId);
        if (rt) {
          if (m.overrideName) {
            const normName = normalizeSurface(m.overrideName);
            if (normName && !relationTypeByNormName.has(normName)) {
              relationTypeByNormName.set(normName, rt);
            }
          }
          if (m.overrideLabel) {
            const normLabel = normalizeSurface(m.overrideLabel);
            if (normLabel && !relationTypeByNormName.has(normLabel)) {
              relationTypeByNormName.set(normLabel, rt);
            }
          }
        }
      }
    }

    // Determine target entity & relation types for full vs incremental mode
    let targetEntityTypes = poolEntityTypes;
    let targetRelationTypes = poolRelationTypes;

    if (mode === 'incremental') {
      const reqEntIds = new Set(input.entityTypeIds ?? []);
      const reqRelIds = new Set(input.relationTypeIds ?? []);
      targetRelationTypes = poolRelationTypes.filter((rt) => reqRelIds.has(rt.id));
      const endpointEntIds = new Set<string>();
      for (const rt of targetRelationTypes) {
        endpointEntIds.add(rt.fromTypeId);
        endpointEntIds.add(rt.toTypeId);
      }
      targetEntityTypes = poolEntityTypes.filter(
        (et) => reqEntIds.has(et.id) || endpointEntIds.has(et.id),
      );
    } else {
      if (input.entityTypeIds && input.entityTypeIds.length > 0) {
        const reqEntIds = new Set(input.entityTypeIds);
        targetEntityTypes = poolEntityTypes.filter((et) => reqEntIds.has(et.id));
      }
      if (input.relationTypeIds && input.relationTypeIds.length > 0) {
        const reqRelIds = new Set(input.relationTypeIds);
        targetRelationTypes = poolRelationTypes.filter((rt) => reqRelIds.has(rt.id));
      }
    }

    // Short-circuit cleanly if nothing to extract (0 slices or empty incremental delta)
    if (
      targetSlices.length === 0 ||
      (targetEntityTypes.length === 0 && targetRelationTypes.length === 0)
    ) {
      await recordSkillRun(ctx.db, {
        skillRunId,
        projectExists,
        projectId: ctx.projectId,
        rawMessageId,
        rawProviderId: null,
        modelId: null,
        status: 'succeeded',
        inputSummary: {
          mode,
          resume,
          sliceCount: targetSlices.length,
          entityTypeCount: targetEntityTypes.length,
          relationTypeCount: targetRelationTypes.length,
        },
        outputSummary: { skipped: true },
        startedAt,
      });
      const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
      return {
        mode,
        canonicalNodesCreated: 0,
        canonicalNodesMerged: 0,
        mentionsInserted: 0,
        insertedMentionCount: 0,
        observedTriplesInserted: 0,
        insertedTripleCount: 0,
        canonicalNodeIds: [],
        upsertedNodeIds: [],
        observedTripleIds: [],
        batchesTotal: 0,
        batchesSucceeded: 0,
        batchesFailed: 0,
        partialSuccess: false,
        mutated: false,
        retainedBaseline: false,
        outcomeStatus: 'no_output',
        warnings: [],
        replyText: 'No focused slices or incremental ontology types required extraction.',
        pageUpdate: {
          stage: 'studio',
          summary: 'Knowledge graph already up to date.',
        },
        actions: [],
        skillRunId,
        workspace,
      };
    }

    if (!(await ctx.modelRouter.isSlotConfigured('fast_extract'))) {
      throw new ModelNotConfiguredError('fast_extract');
    }

    const preLocks = buildGovernanceLockIndex({
      rawNodes,
      rawTriples,
      rawOverrides,
    });

    const rawOriginalTypeById = new Map<string, string>(
      rawNodes.map((n) => [n.id, n.primaryTypeId]),
    );
    const reservedDbNodeIds = new Set<string>(rawNodes.map((n) => n.id));

    // Build surviving working nodes before LLM calls
    let workingNodes = new Map<string, WorkingCanonicalNode>();
    const nodesMissingEmbedding: WorkingCanonicalNode[] = [];

    for (const row of rawNodes) {
      const resolvedId = preLocks.resolveNodeId(row.id);
      if (resolvedId !== row.id || preLocks.deletedNodeIds.has(row.id)) {
        continue;
      }
      const lockedName = preLocks.lockedNodeNames.get(row.id);
      const lockedType = preLocks.lockedNodeTypes.get(row.id);
      const aliases = Array.from(new Set(row.aliases ?? []));
      if (lockedName && row.canonicalName !== lockedName && !aliases.includes(row.canonicalName)) {
        aliases.push(row.canonicalName);
      }

      const hasValidEmb = Array.isArray(row.embedding) && row.embedding.length === 768;
      const wNode: WorkingCanonicalNode = {
        id: row.id,
        canonicalName: lockedName ?? row.canonicalName,
        aliases,
        primaryTypeId: lockedType ?? row.primaryTypeId,
        description: row.description ?? '',
        existingLayoutX: row.layoutX,
        existingLayoutY: row.layoutY,
        embedding: hasValidEmb ? normalizeEmbeddingTo768(row.embedding!) : [],
        embeddingSpaceId: row.embeddingSpaceId,
        isNew: false,
        dirtyExisting: false,
      };
      workingNodes.set(wNode.id, wNode);
      if (!hasValidEmb) {
        nodesMissingEmbedding.push(wNode);
      }
    }

    // Also fold aliases from absorbed merged nodes into their surviving working node
    for (const row of rawNodes) {
      const survivorId = preLocks.resolveNodeId(row.id);
      if (survivorId !== row.id) {
        const survivor = workingNodes.get(survivorId);
        if (survivor) {
          for (const candidateAlias of [row.canonicalName, ...(row.aliases ?? [])]) {
            if (
              candidateAlias &&
              candidateAlias !== survivor.canonicalName &&
              !survivor.aliases.includes(candidateAlias)
            ) {
              survivor.aliases.push(candidateAlias);
              survivor.dirtyExisting = true;
            }
          }
        }
      }
    }

    // Backfill missing vectors in memory first; only persist to DB inside the first committed batch transaction
    // so an all-rejected KEEP_BASE run executes zero writes against the workspace database.
    const pendingMissingEmbeddingUpdates: Array<{
      id: string;
      embedding: number[];
      embeddingSpaceId: string;
    }> = [];
    if (nodesMissingEmbedding.length > 0) {
      const missingTexts = nodesMissingEmbedding.map(
        (n) => `${n.canonicalName} ${n.aliases.join(' ')} ${n.description}`.trim(),
      );
      const backfilled = await computeBatchEmbeddings768(ctx, missingTexts);
      for (let i = 0; i < nodesMissingEmbedding.length; i++) {
        const node = nodesMissingEmbedding[i]!;
        const { vector, spaceId } = backfilled[i]!;
        node.embedding = vector;
        node.embeddingSpaceId = spaceId;
        pendingMissingEmbeddingUpdates.push({
          id: node.id,
          embedding: vector,
          embeddingSpaceId: spaceId,
        });
      }
    }

    let surfaceToNodeId = new Map<string, string>();
    for (const wNode of workingNodes.values()) {
      for (const s of [wNode.canonicalName, ...wNode.aliases]) {
        const ns = normalizeSurface(s);
        if (ns) surfaceToNodeId.set(ns, wNode.id);
      }
    }

    const sliceById = new Map(targetSlices.map((sl) => [sl.id, sl]));
    const allowedEntityIds = new Set(targetEntityTypes.map((et) => et.id));
    const allowedRelIds = new Set(targetRelationTypes.map((r) => r.id));

    const initialHadBaselineGraph =
      workingNodes.size > 0 ||
      rawTriples.some((t) => t.active && !t.isStagedPreset);

    const validEntityTypeKeys = new Set<string>();
    for (const et of targetEntityTypes) {
      for (const k of [et.id, et.name]) {
        const lower = k.trim().toLowerCase();
        const norm = normalizeSurface(k);
        if (lower) validEntityTypeKeys.add(lower);
        if (norm) validEntityTypeKeys.add(norm);
      }
    }
    for (const m of allMemberships) {
      if (
        m.memberKind === 'entity' &&
        m.entityTypeId &&
        allowedEntityIds.has(m.entityTypeId) &&
        m.overrideName
      ) {
        const lower = m.overrideName.trim().toLowerCase();
        const norm = normalizeSurface(m.overrideName);
        if (lower) validEntityTypeKeys.add(lower);
        if (norm) validEntityTypeKeys.add(norm);
      }
    }

    const sliceBatches = partitionBalancedKgBatches(targetSlices, {
      sources: includedSources,
      anchorsById: anchorById,
      ...(input.targetBatchSize ? { targetBatchSize: input.targetBatchSize } : {}),
    });

    const batchQueue: Array<{
      slices: typeof targetSlices;
      label: string;
      splitDepth: number;
    }> = sliceBatches.map((b, idx) => ({
      slices: b,
      label: `${idx + 1}/${sliceBatches.length}`,
      splitDepth: 0,
    }));

    let batchesTotal = batchQueue.length;
    const batchTimeoutMs = resolveKgBatchTimeoutMs(input.batchTimeoutMs);
    const maxBatchRetries =
      typeof input.maxBatchRetries === 'number' && Number.isFinite(input.maxBatchRetries)
        ? Math.max(0, Math.min(5, Math.floor(input.maxBatchRetries)))
        : 2;
    const retryBaseDelayMs =
      typeof input.retryBaseDelayMs === 'number' && Number.isFinite(input.retryBaseDelayMs)
        ? Math.max(0, Math.floor(input.retryBaseDelayMs))
        : 300;

    const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);
    ctx.emitStep?.(
      `Extracting mentions & observed triples across ${targetSlices.length} focused slice(s) in ${batchesTotal} cross-source batch(es)…`,
    );

    let canonicalNodesCreated = 0;
    let canonicalNodesMerged = 0;
    let mentionsInserted = 0;
    let observedTriplesInserted = 0;
    let persistedNodeCount = rawNodes.length;
    let mentionSeq = 0;
    let tripleSeq = 0;
    const upsertedNodeIds = new Set<string>();
    const observedTripleIds: string[] = [];

    let batchesSucceeded = 0;
    let batchesFailed = 0;
    let unsafeBatchesRejected = 0;
    const warnings: string[] = [];
    let lastBatchError: unknown = null;

    while (batchQueue.length > 0) {
      const currentBatch = batchQueue.shift()!;
      const batchSlices = currentBatch.slices;
      const batchLabel = currentBatch.label;
      ctx.emitStep?.(
        `Processing KG batch ${batchLabel} (${batchSlices.length} cross-source slices)…`,
      );

      const slicePromptLines = batchSlices.map((sl) => {
        const src = includedSourceMap.get(sl.sourceId);
        const cleanLocator = normalizeAndCapPromptText(sl.locator, 120);
        const cleanHeadline = normalizeAndCapPromptText(sl.headline, MAX_PROMPT_HEADLINE_CHARS);
        const cleanSummary = normalizeAndCapPromptText(sl.summary, MAX_PROMPT_SUMMARY_CHARS);
        const rawQuoteFull = (sl.rawQuote ?? '').replace(/\s+/g, ' ').trim();
        const cappedQuote = normalizeAndCapPromptText(rawQuoteFull, MAX_PROMPT_QUOTE_CHARS);
        const normSummary = normalizeSurface(cleanSummary);
        const normQuoteFull = normalizeSurface(rawQuoteFull);
        const normCappedQuote = normalizeSurface(cappedQuote);
        const quoteRedundant =
          !rawQuoteFull ||
          (cleanSummary.length > 0 &&
            ((normQuoteFull.length > 0 &&
              (normSummary === normQuoteFull || normSummary.includes(normQuoteFull))) ||
              (normCappedQuote.length > 0 &&
                (normSummary === normCappedQuote || normSummary.includes(normCappedQuote))) ||
              cleanSummary.toLowerCase().includes(rawQuoteFull.toLowerCase())));
        const cleanBoundary = sl.epistemicBoundary
          ? normalizeAndCapPromptText(sl.epistemicBoundary, MAX_PROMPT_BOUNDARY_CHARS)
          : '';

        return [
          `- Slice [${sl.id}] (sourceId=${sl.sourceId}, modality=${src?.modality ?? 'document'}, locator="${cleanLocator}")`,
          `  Headline: ${cleanHeadline}`,
          `  Summary: ${cleanSummary}`,
          !quoteRedundant ? `  Excerpt/Quote: "${cappedQuote}"` : null,
          cleanBoundary ? `  Epistemic Boundary: ${cleanBoundary}` : null,
        ]
          .filter(Boolean)
          .join('\n');
      });

      const allSurvivingNodes = Array.from(workingNodes.values());
      let selectedExistingNodes = allSurvivingNodes;
      if (allSurvivingNodes.length > MAX_PROMPT_EXISTING_NODES) {
        const batchTextSurface = normalizeSurface(
          batchSlices.map((sl) => `${sl.headline} ${sl.summary} ${sl.rawQuote ?? ''}`).join(' '),
        );
        const matchedNodes: WorkingCanonicalNode[] = [];
        const otherNodes: WorkingCanonicalNode[] = [];
        for (const n of allSurvivingNodes) {
          const surfaces = [n.canonicalName, ...n.aliases]
            .map(normalizeSurface)
            .filter((s) => s.length >= 3);
          if (surfaces.some((s) => batchTextSurface.includes(s))) {
            matchedNodes.push(n);
          } else {
            otherNodes.push(n);
          }
        }
        selectedExistingNodes = [...matchedNodes, ...otherNodes.reverse()].slice(
          0,
          MAX_PROMPT_EXISTING_NODES,
        );
      }

      const existingNodesLines = selectedExistingNodes.map((n) => {
        const cleanName = normalizeAndCapPromptText(n.canonicalName, 80);
        const shortAliases = n.aliases
          .map((a) => normalizeAndCapPromptText(a, MAX_PROMPT_ALIAS_CHARS))
          .filter((a) => a.length > 0 && normalizeSurface(a) !== normalizeSurface(cleanName))
          .slice(0, MAX_PROMPT_NODE_ALIASES);
        return shortAliases.length > 0
          ? `- [${n.id}] "${cleanName}" (${n.primaryTypeId}; aka: ${shortAliases.join(', ')})`
          : `- [${n.id}] "${cleanName}" (${n.primaryTypeId})`;
      });

      const suppressedLines = Array.from(preLocks.suppressedSemanticEdges);

      const batchExperienceCtx = retrieveDomainExperiencesForTurn({
        prompt: batchSlices.map((sl) => `${sl.headline} ${sl.summary}`).join(' '),
        stage: ctx.stage ?? 'studio',
        skillName: 'kg-extractor-resolver',
        workspace: {
          projectTitle: project.title,
          caseDossierTitle: project.title,
          sources: allSources as unknown as [],
          slices: allSlices as unknown as [],
        },
      });
      const batchInvContract = buildInvariantContractPrompt({
        stage: ctx.stage ?? 'studio',
        maxStageAttempts: MAX_STAGE_ATTEMPTS,
      });
      const batchDomProtocol = buildDomainProtocolPrompt({
        stage: ctx.stage ?? 'studio',
        taskKind: 'kg_extraction',
        hypothesisPriorsBlock: batchExperienceCtx.injectedPromptBlock || null,
      });

      const batchPrompt = [
        `Extraction Mode: ${mode}`,
        batchInvContract,
        '',
        batchDomProtocol,
        '',
        `Target Entity Types (${targetEntityTypes.length}):`,
        ...targetEntityTypes.map((et) => `- [${et.id}] ${et.name}: ${et.description}`),
        '',
        `Target Relation Types (${targetRelationTypes.length}):`,
        ...targetRelationTypes.map(
          (rt) => `- [${rt.id}] ${rt.name} ("${rt.label}"): ${rt.fromTypeId} -> ${rt.toTypeId}`,
        ),
        '',
        workingNodes.size > MAX_PROMPT_EXISTING_NODES
          ? `Existing Surviving Canonical Nodes (${existingNodesLines.length} of ${workingNodes.size} shown):`
          : `Existing Surviving Canonical Nodes (${workingNodes.size}):`,
        ...(existingNodesLines.length > 0 ? existingNodesLines : ['- (none yet)']),
        '',
        suppressedLines.length > 0
          ? `Suppressed Edges (NEVER re-extract): ${suppressedLines.join(', ')}`
          : null,
        '',
        `Focused Slices Batch (${batchSlices.length}):`,
        ...slicePromptLines,
      ]
        .filter((line): line is string => line !== null)
        .join('\n');

      try {
        let batchRes: Awaited<
          ReturnType<typeof ctx.modelRouter.generateStructured<typeof KgExtractionBatchLlmSchema._output>>
        > | null = null;
        let shouldAdaptiveSplit = false;
        let repairDirective = '';
        let batchUnsafeRejected = false;
        let lastBatchRejectReasons: string[] = [];

        const validBatchSliceIds = new Set(targetSlices.map((sl) => sl.id));

        for (let qualityAttempt = 1; qualityAttempt <= MAX_STAGE_ATTEMPTS; qualityAttempt++) {
          const attemptPrompt = repairDirective
            ? `${batchPrompt}\n\nPrevious Draft Validation Defects (retry atomically with ZERO dangling or out-of-focus slice references):\n${repairDirective}`
            : batchPrompt;
          batchRes = null;
          shouldAdaptiveSplit = false;

          for (let attempt = 0; attempt <= maxBatchRetries; attempt++) {
            const controller = new AbortController();
            let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
            try {
              const generatePromise = ctx.modelRouter.generateStructured({
                slot: 'fast_extract',
                schemaName: 'kg_extraction_batch',
                outputSchema: KgExtractionBatchLlmSchema,
                systemInstruction: skillDoc.body,
                userPrompt: attemptPrompt,
                ...({ signal: controller.signal } as Record<string, unknown>),
              });
              void generatePromise.catch(() => undefined);
              const timeoutPromise = new Promise<never>((_resolve, reject) => {
                timeoutHandle = setTimeout(() => {
                  controller.abort();
                  reject(
                    new KgBatchTimeoutError(
                      `KG extraction batch ${batchLabel} timed out after ${batchTimeoutMs}ms.`,
                    ),
                  );
                }, batchTimeoutMs);
              });
              batchRes = await Promise.race([generatePromise, timeoutPromise]);
              break;
            } catch (attemptErr) {
              if (attemptErr instanceof ModelNotConfiguredError) {
                throw attemptErr;
              }
              if (isKgBatchTimeoutError(attemptErr) && batchSlices.length > 3) {
                shouldAdaptiveSplit = true;
                break;
              }
              if (attempt < maxBatchRetries && isTransientKgBatchError(attemptErr)) {
                const retryDelay = retryBaseDelayMs * Math.pow(2, attempt);
                ctx.emitStep?.(
                  `Transient failure on KG batch ${batchLabel} (attempt ${attempt + 1}/${maxBatchRetries + 1}) — retrying in ${retryDelay}ms…`,
                );
                if (retryDelay > 0) {
                  await new Promise<void>((resolve) => setTimeout(resolve, retryDelay));
                }
                continue;
              }
              throw attemptErr;
            } finally {
              if (timeoutHandle !== null) {
                clearTimeout(timeoutHandle);
              }
            }
          }

          if (shouldAdaptiveSplit) {
            break;
          }

          if (!batchRes) {
            throw new Error(`KG extraction batch ${batchLabel} returned no result.`);
          }

          rawProviderId = batchRes.providerId;
          usedModelId = batchRes.modelId;

          const rawBatchCheck = inspectStage03GraphCandidate(
            {
              mode,
              focusedSliceCount: batchSlices.length,
              mentions: batchRes.data.mentions,
              observedTriples: batchRes.data.observedTriples,
            },
            {
              validSliceIds: validBatchSliceIds,
              orderedSlices: allSlices,
              existingNodeIds: new Set(workingNodes.keys()),
              existingNodeSurfaces: new Set(
                Array.from(workingNodes.values()).flatMap((n) => [
                  n.canonicalName.trim().toLowerCase(),
                  normalizeSurface(n.canonicalName),
                  ...n.aliases.flatMap((a) => [a.trim().toLowerCase(), normalizeSurface(a)]),
                ]),
              ),
              validEntityTypeKeys,
            },
          );

          const isEmptyIncremental =
            batchSlices.length > 0 &&
            batchRes.data.mentions.length === 0 &&
            batchRes.data.observedTriples.length === 0;

          if (rawBatchCheck.verdict === 'SAFE' && !isEmptyIncremental) {
            batchUnsafeRejected = false;
            break;
          }

          batchUnsafeRejected = true;
          lastBatchRejectReasons =
            rawBatchCheck.details.length > 0
              ? rawBatchCheck.details
              : ['Extraction batch produced zero grounded mentions or observed triples.'];
          repairDirective = [
            ...lastBatchRejectReasons,
            `Valid focused slice IDs in this workspace: ${Array.from(validBatchSliceIds).join(', ')}`,
          ].join(' ');

          if (qualityAttempt < MAX_STAGE_ATTEMPTS) {
            ctx.emitStep?.(
              `KG batch ${batchLabel} failed grounding check (attempt ${qualityAttempt}/${MAX_STAGE_ATTEMPTS}) — regenerating cleanly…`,
            );
          }
        }

        if (shouldAdaptiveSplit) {
          const mid = Math.ceil(batchSlices.length / 2);
          const firstHalf = batchSlices.slice(0, mid);
          const secondHalf = batchSlices.slice(mid);
          ctx.emitStep?.(
            `KG batch ${batchLabel} (${batchSlices.length} slices) timed out — splitting adaptively into ${firstHalf.length} + ${secondHalf.length} slices…`,
          );
          batchQueue.unshift(
            {
              slices: firstHalf,
              label: `${batchLabel}.1`,
              splitDepth: currentBatch.splitDepth + 1,
            },
            {
              slices: secondHalf,
              label: `${batchLabel}.2`,
              splitDepth: currentBatch.splitDepth + 1,
            },
          );
          batchesTotal += 1;
          continue;
        }

        if (!batchRes) {
          throw new Error(`KG extraction batch ${batchLabel} returned no result.`);
        }

        if (batchUnsafeRejected) {
          unsafeBatchesRejected += 1;
          batchesFailed += 1;
          warnings.push(
            `KG batch ${batchLabel}: rejected entire candidate (${lastBatchRejectReasons.join(' ')}) and preserved the baseline graph.`,
          );
          continue;
        }

        const batchExtractedMentions = batchRes.data.mentions;
        const batchExtractedTriples = batchRes.data.observedTriples;

        // Stage candidate working node mutations on a batch clone so failed transactions never taint working state
        const batchWorkingNodes = new Map<string, WorkingCanonicalNode>();
        for (const [nid, wNode] of workingNodes.entries()) {
          batchWorkingNodes.set(nid, {
            ...wNode,
            aliases: [...wNode.aliases],
          });
        }
        const batchSurfaceToNodeId = new Map<string, string>(surfaceToNodeId);
        const batchMentionTempIdToNodeId = new Map<string, string>();

        // Filter valid grounded mentions & compute 768-d embeddings OUTSIDE transaction
        const validCandidateMentions: Array<{
          raw: LlmExtractedMention;
          resolvedEntityTypeId: string;
          slice: typeof targetSlices[number];
        }> = [];

        for (const m of batchExtractedMentions) {
          const slice = sliceById.get(m.sliceId.trim());
          if (!slice) continue;
          const directEt =
            entityTypeById.get(m.entityTypeId.trim()) ??
            entityTypeByNormName.get(normalizeSurface(m.entityTypeId));
          if (!directEt || !allowedEntityIds.has(directEt.id)) continue;
          const cleanName = (m.canonicalName || m.surfaceName || '').trim();
          if (!cleanName) continue;
          validCandidateMentions.push({
            raw: m,
            resolvedEntityTypeId: directEt.id,
            slice,
          });
        }

        const mentionEmbedTexts = validCandidateMentions.map(({ raw }) =>
          `${raw.canonicalName} ${raw.surfaceName} ${raw.aliases.join(' ')} ${raw.description}`.trim(),
        );
        const mentionEmbeddings = await computeBatchEmbeddings768(ctx, mentionEmbedTexts);

        // Pre-query pgvector cosine similarity against persisted canonical_nodes OUTSIDE transaction
        const pgVectorMatchesByIdx = new Map<
          number,
          Array<{ id: string; similarity: number }>
        >();

        if (persistedNodeCount > 0 && validCandidateMentions.length > 0) {
          for (let idx = 0; idx < validCandidateMentions.length; idx++) {
            const { vector, spaceId } = mentionEmbeddings[idx]!;
            const simExpr = sql<number>`1 - (${cosineDistance(schema.canonicalNodes.embedding, vector)})`;
            const nearest = await ctx.db
              .select({
                id: schema.canonicalNodes.id,
                similarity: simExpr,
              })
              .from(schema.canonicalNodes)
              .where(
                and(
                  eq(schema.canonicalNodes.projectId, ctx.projectId),
                  eq(schema.canonicalNodes.embeddingSpaceId, spaceId),
                  isNotNull(schema.canonicalNodes.embedding),
                ),
              )
              .orderBy(desc(simExpr))
              .limit(8);

            pgVectorMatchesByIdx.set(
              idx,
              nearest.map((r) => ({ id: r.id, similarity: Number(r.similarity) })),
            );
          }
        }

        // Execute 4-Tier Cross-Modal Co-Reference Cascade for this batch
        let batchNodesCreated = 0;
        let batchNodesMerged = 0;
        const batchUpsertedNodeIds = new Set<string>();

        const resolvedMentionsToPersist: Array<{
          canonicalNodeId: string;
          slice: typeof targetSlices[number];
          excerpt: string;
          confidence: number;
          rationale: string;
        }> = [];

        for (let idx = 0; idx < validCandidateMentions.length; idx++) {
          const { raw, resolvedEntityTypeId, slice } = validCandidateMentions[idx]!;
          const { vector, spaceId } = mentionEmbeddings[idx]!;
          const candidateStrings = [
            raw.canonicalName,
            raw.surfaceName,
            ...raw.aliases,
          ].filter((s) => Boolean(s && s.trim()));
          const candNormSurfaces = candidateStrings.map(normalizeSurface).filter(Boolean);
          const candIds = extractAssetIdentifiers(candidateStrings);
          const candCore = normalizeCoreConcept(raw.canonicalName || raw.surfaceName);

          if (
            isSuppressedByDeletedNode(preLocks, {
              matchedExistingNodeId: raw.matchedExistingNodeId,
              entityTypeId: resolvedEntityTypeId,
              candidateStrings,
              candNormSurfaces,
              candIds,
            })
          ) {
            continue;
          }

          const candHasExplicitId = candIds.codes.size > 0 || candIds.nums.size > 0;
          let matchedNode: WorkingCanonicalNode | null = null;

          // Tier 0: Explicit LLM matchedExistingNodeId redirected through merge overrides
          if (raw.matchedExistingNodeId?.trim()) {
            const redirectedId = preLocks.resolveNodeId(raw.matchedExistingNodeId.trim());
            if (!preLocks.deletedNodeIds.has(redirectedId)) {
              const candidateNode = batchWorkingNodes.get(redirectedId);
              if (candidateNode) {
                const nodeStrings = [candidateNode.canonicalName, ...candidateNode.aliases];
                const nodeIds = extractAssetIdentifiers(nodeStrings);
                if (!hasDisjointIdentifierConflict(candIds, nodeIds)) {
                  const nodeHasExplicitId = nodeIds.codes.size > 0 || nodeIds.nums.size > 0;
                  const nodeSurfaces = nodeStrings.map(normalizeSurface).filter(Boolean);
                  const nodeCores = nodeStrings
                    .map(normalizeCoreConcept)
                    .filter((c) => c.length >= 3);

                  const exactSurfaceOverlap = candNormSurfaces.some((cs) =>
                    nodeSurfaces.includes(cs),
                  );
                  const hasLexicalOverlap =
                    (candCore.length >= 3 && nodeCores.includes(candCore)) ||
                    candNormSurfaces.some((cs) =>
                      nodeSurfaces.some(
                        (ns) =>
                          cs.length >= 4 &&
                          ns.length >= 4 &&
                          (cs.includes(ns) || ns.includes(cs)),
                      ),
                    );

                  const extractDistinctiveTokens = (norms: ReadonlyArray<string>): Set<string> => {
                    const toks = new Set<string>();
                    for (const s of norms) {
                      for (const tk of s.split(' ')) {
                        if (
                          tk.length >= 5 &&
                          !/\d/.test(tk) &&
                          !GENERIC_CONTAINER_STOPWORDS.has(tk) &&
                          !['north', 'south', 'east', 'west', 'central', 'night', 'nighttime', 'daytime'].includes(tk)
                        ) {
                          toks.add(tk);
                        }
                      }
                    }
                    return toks;
                  };

                  const retypedSameEntityOverlap =
                    exactSurfaceOverlap ||
                    hasLexicalOverlap ||
                    (rawOriginalTypeById.get(candidateNode.id) === resolvedEntityTypeId &&
                      candHasExplicitId === nodeHasExplicitId &&
                      setsIntersect(
                        extractDistinctiveTokens(candNormSurfaces),
                        extractDistinctiveTokens(nodeSurfaces),
                      ));

                  const tier0TypeCompatible =
                    candidateNode.primaryTypeId === resolvedEntityTypeId ||
                    (preLocks.lockedNodeTypes.has(candidateNode.id) && retypedSameEntityOverlap);

                  const parityMismatch =
                    candHasExplicitId !== nodeHasExplicitId ||
                    Boolean(candIds.subCategory) !== Boolean(nodeIds.subCategory);

                  if (
                    tier0TypeCompatible &&
                    (!parityMismatch || exactSurfaceOverlap || hasLexicalOverlap)
                  ) {
                    matchedNode = candidateNode;
                  }
                }
              }
            }
          }

          // Tier 1: Exact normalized surface / alias match (honors retyped/renamed nodes too)
          if (!matchedNode) {
            for (const ns of candNormSurfaces) {
              const hitId = batchSurfaceToNodeId.get(ns);
              if (hitId) {
                const redirectedId = preLocks.resolveNodeId(hitId);
                const candidateNode = batchWorkingNodes.get(redirectedId);
                if (candidateNode && !preLocks.deletedNodeIds.has(redirectedId)) {
                  const nodeStrings = [candidateNode.canonicalName, ...candidateNode.aliases];
                  const nodeIds = extractAssetIdentifiers(nodeStrings);
                  if (!hasDisjointIdentifierConflict(candIds, nodeIds)) {
                    matchedNode = candidateNode;
                    break;
                  }
                }
              }
            }
          }

          // Tier 2: Cross-modal shared asset CODE / NUM identifier match
          if (!matchedNode && (candIds.codes.size > 0 || candIds.nums.size > 0)) {
            for (const wNode of batchWorkingNodes.values()) {
              const typeCompatible = wNode.primaryTypeId === resolvedEntityTypeId;
              if (!typeCompatible) continue;

              const nodeStrings = [wNode.canonicalName, ...wNode.aliases];
              const nodeIds = extractAssetIdentifiers(nodeStrings);
              if (hasDisjointIdentifierConflict(candIds, nodeIds)) continue;

              const sharesCode =
                candIds.codes.size > 0 &&
                nodeIds.codes.size > 0 &&
                setsIntersect(candIds.codes, nodeIds.codes);
              const sharesNum =
                candIds.nums.size > 0 &&
                nodeIds.nums.size > 0 &&
                setsIntersect(candIds.nums, nodeIds.nums) &&
                hasCompatibleNumCategory(candIds, nodeIds, candidateStrings, nodeStrings);

              if (sharesCode || sharesNum) {
                matchedNode = wNode;
                break;
              }
            }
          }

          // Tier 3: 768-d cosine similarity
          if (!matchedNode) {
            const pgScores = new Map<string, number>();
            for (const row of pgVectorMatchesByIdx.get(idx) ?? []) {
              const redirected = preLocks.resolveNodeId(row.id);
              const prev = pgScores.get(redirected) ?? -1;
              if (row.similarity > prev) {
                pgScores.set(redirected, row.similarity);
              }
            }

            let bestSim = -1;
            let bestCandidate: WorkingCanonicalNode | null = null;

            for (const wNode of batchWorkingNodes.values()) {
              const typeCompatible = wNode.primaryTypeId === resolvedEntityTypeId;
              if (!typeCompatible) continue;

              const nodeStrings = [wNode.canonicalName, ...wNode.aliases];
              const nodeIds = extractAssetIdentifiers(nodeStrings);
              if (hasDisjointIdentifierConflict(candIds, nodeIds)) continue;

              const pgSim = pgScores.get(wNode.id);
              const inMemSim =
                wNode.embeddingSpaceId === spaceId && wNode.embedding.length === 768
                  ? cosineSimilarity768(vector, wNode.embedding)
                  : -1;
              const cosine = Math.max(pgSim ?? -1, inMemSim);

              const nodeCore = normalizeCoreConcept(wNode.canonicalName);
              const nodeSurfaces = nodeStrings.map(normalizeSurface).filter(Boolean);
              const hasLexicalOverlap =
                (candCore.length >= 3 && nodeCore.length >= 3 && candCore === nodeCore) ||
                candNormSurfaces.some((cs) =>
                  nodeSurfaces.some(
                    (ns) =>
                      cs.length >= 4 &&
                      ns.length >= 4 &&
                      (cs.includes(ns) || ns.includes(cs)),
                  ),
                );

              const nodeHasExplicitId = nodeIds.codes.size > 0 || nodeIds.nums.size > 0;
              if (
                (candHasExplicitId !== nodeHasExplicitId ||
                  Boolean(candIds.subCategory) !== Boolean(nodeIds.subCategory)) &&
                !hasLexicalOverlap
              ) {
                continue;
              }

              const threshold = hasLexicalOverlap ? 0.72 : 0.86;
              if (cosine >= threshold && cosine > bestSim) {
                bestSim = cosine;
                bestCandidate = wNode;
              }
            }

            if (bestCandidate) {
              matchedNode = bestCandidate;
            }
          }

          // Tier 4: Mint new CanonicalNode in working pool (immediately reusable in current & subsequent batches)
          if (!matchedNode) {
            const cleanCanonical = raw.canonicalName.trim() || raw.surfaceName.trim();
            let mintedId = `node-${projHash}-${deterministicSlug(cleanCanonical, 'ent')}`;
            let seq = 2;
            while (
              batchWorkingNodes.has(mintedId) ||
              preLocks.deletedNodeIds.has(mintedId) ||
              reservedDbNodeIds.has(mintedId)
            ) {
              mintedId = `node-${projHash}-${deterministicSlug(cleanCanonical, 'ent')}-${seq++}`;
            }

            const aliasSet = new Set<string>();
            for (const a of [raw.surfaceName, ...raw.aliases]) {
              const trimmed = a.trim();
              if (trimmed && trimmed !== cleanCanonical) {
                aliasSet.add(trimmed);
              }
            }

            matchedNode = {
              id: mintedId,
              canonicalName: cleanCanonical,
              aliases: Array.from(aliasSet),
              primaryTypeId: resolvedEntityTypeId,
              description: raw.description.trim() || `${cleanCanonical} extracted from field slice.`,
              existingLayoutX: null,
              existingLayoutY: null,
              embedding: vector,
              embeddingSpaceId: spaceId,
              isNew: true,
              dirtyExisting: false,
            };
            batchWorkingNodes.set(matchedNode.id, matchedNode);
            batchNodesCreated++;
          } else {
            batchNodesMerged++;
            // Fold new cross-modal aliases without overwriting locked canonicalName
            for (const a of [raw.canonicalName, raw.surfaceName, ...raw.aliases]) {
              const trimmed = a.trim();
              if (
                trimmed &&
                trimmed !== matchedNode.canonicalName &&
                !matchedNode.aliases.some((ex) => normalizeSurface(ex) === normalizeSurface(trimmed))
              ) {
                matchedNode.aliases.push(trimmed);
                if (!matchedNode.isNew) {
                  matchedNode.dirtyExisting = true;
                }
              }
            }
          }

          batchUpsertedNodeIds.add(matchedNode.id);
          for (const s of [matchedNode.canonicalName, ...matchedNode.aliases, ...candidateStrings]) {
            const ns = normalizeSurface(s);
            if (ns) batchSurfaceToNodeId.set(ns, matchedNode.id);
          }
          if (raw.mentionTempId.trim()) {
            batchMentionTempIdToNodeId.set(raw.mentionTempId.trim(), matchedNode.id);
          }

          resolvedMentionsToPersist.push({
            canonicalNodeId: matchedNode.id,
            slice,
            excerpt: (raw.excerpt.trim() || slice.rawQuote || slice.summary).slice(0, 360),
            confidence: Math.max(0.1, Math.min(1, Number.isFinite(raw.confidence) ? raw.confidence : 0.9)),
            rationale: raw.rationale.trim() || `Grounded in ${slice.id} (${slice.locator}).`,
          });
        }

        let batchMentionsInserted = 0;
        let batchObservedTriplesInserted = 0;
        const batchObservedTripleIds: string[] = [];
        let txUnsafeReason: string | null = null;

        // Atomic per-batch persistence inside db.transaction, re-checking fresh user_graph_overrides!
        await ctx.db.transaction(async (tx) => {
          const [freshNodes, freshMentions, freshTriples, freshOverrides] = await Promise.all([
            tx
              .select()
              .from(schema.canonicalNodes)
              .where(eq(schema.canonicalNodes.projectId, ctx.projectId)),
            tx
              .select()
              .from(schema.entityMentions)
              .where(eq(schema.entityMentions.projectId, ctx.projectId)),
            tx
              .select()
              .from(schema.relationTriples)
              .where(eq(schema.relationTriples.projectId, ctx.projectId)),
            tx
              .select()
              .from(schema.userGraphOverrides)
              .where(eq(schema.userGraphOverrides.projectId, ctx.projectId))
              .orderBy(asc(schema.userGraphOverrides.createdAt), asc(schema.userGraphOverrides.id)),
          ]);

          const txLocks = buildGovernanceLockIndex({
            rawNodes: freshNodes,
            rawTriples: freshTriples,
            rawOverrides: freshOverrides,
          });

          // Reconcile batchWorkingNodes with fresh txLocks (including concurrent delete_node alias/ID suppression)
          for (const [id, wNode] of Array.from(batchWorkingNodes.entries())) {
            const redirected = txLocks.resolveNodeId(id);
            if (
              redirected !== id ||
              txLocks.deletedNodeIds.has(id) ||
              txLocks.deletedNodeIds.has(redirected)
            ) {
              batchWorkingNodes.delete(id);
              batchUpsertedNodeIds.delete(id);
              continue;
            }
            if (wNode.isNew) {
              const wStrings = [wNode.canonicalName, ...wNode.aliases];
              const wNorms = wStrings.map(normalizeSurface).filter(Boolean);
              const wIds = extractAssetIdentifiers(wStrings);
              if (
                isSuppressedByDeletedNode(txLocks, {
                  matchedExistingNodeId: null,
                  entityTypeId: wNode.primaryTypeId,
                  candidateStrings: wStrings,
                  candNormSurfaces: wNorms,
                  candIds: wIds,
                })
              ) {
                batchWorkingNodes.delete(id);
                batchUpsertedNodeIds.delete(id);
                batchNodesCreated = Math.max(0, batchNodesCreated - 1);
                continue;
              }
            }
            const lockedName = txLocks.lockedNodeNames.get(id);
            if (lockedName) {
              if (wNode.canonicalName !== lockedName && !wNode.aliases.includes(wNode.canonicalName)) {
                wNode.aliases.push(wNode.canonicalName);
              }
              wNode.canonicalName = lockedName;
            }
            const lockedType = txLocks.lockedNodeTypes.get(id);
            if (lockedType) {
              wNode.primaryTypeId = lockedType;
            }
          }

          // Resolve candidate triples before layout so layout engine sees new edge topology
          const resolveEndpointRef = (ref: string): string | null => {
            const trimmed = (ref || '').trim();
            if (!trimmed) return null;
            const fromTemp = batchMentionTempIdToNodeId.get(trimmed);
            if (fromTemp) {
              const r = txLocks.resolveNodeId(fromTemp);
              return batchWorkingNodes.has(r) && !txLocks.deletedNodeIds.has(r) ? r : null;
            }
            const directRedirect = txLocks.resolveNodeId(trimmed);
            if (batchWorkingNodes.has(directRedirect) && !txLocks.deletedNodeIds.has(directRedirect)) {
              return directRedirect;
            }
            const bySurf = batchSurfaceToNodeId.get(normalizeSurface(trimmed));
            if (bySurf) {
              const r = txLocks.resolveNodeId(bySurf);
              return batchWorkingNodes.has(r) && !txLocks.deletedNodeIds.has(r) ? r : null;
            }
            return null;
          };

          const txOriginalTypeById = new Map<string, string>(
            freshNodes.map((n) => [n.id, n.primaryTypeId]),
          );

          const activeTripleBySemKey = new Map<string, typeof freshTriples[number]>();
          for (const existing of freshTriples) {
            if (!existing.active || existing.isStagedPreset) continue;
            const rFrom = txLocks.resolveNodeId(existing.fromNodeId);
            const rTo = txLocks.resolveNodeId(existing.toNodeId);
            activeTripleBySemKey.set(`${rFrom}|${existing.relationTypeId}|${rTo}`, existing);
          }

          const validatedTriples: Array<{
            fromNodeId: string;
            toNodeId: string;
            relationTypeId: string;
            sliceIds: string[];
            sourceIds: string[];
            evidenceNote: string;
            confidence: number;
          }> = [];

          for (const rawTriple of batchExtractedTriples) {
            let fromId = resolveEndpointRef(rawTriple.fromRef);
            let toId = resolveEndpointRef(rawTriple.toRef);
            if (!fromId || !toId) {
              txUnsafeReason = `Stage 03 triple referenced unresolved endpoint(s): ${[!fromId ? rawTriple.fromRef : '', !toId ? rawTriple.toRef : ''].filter(Boolean).join(', ')}.`;
              return;
            }
            if (fromId === toId) continue;

            const fromNode = batchWorkingNodes.get(fromId);
            const toNode = batchWorkingNodes.get(toId);
            if (!fromNode || !toNode) {
              txUnsafeReason = `Stage 03 triple referenced unavailable endpoint node(s): ${fromId}, ${toId}.`;
              return;
            }

            const rt =
              relationTypeById.get(rawTriple.relationTypeId.trim()) ??
              relationTypeByNormName.get(normalizeSurface(rawTriple.relationTypeId));
            if (!rt || !allowedRelIds.has(rt.id)) continue;

            // 1. Immediate bidirectional delete_edge suppression check BEFORE orientation
            const preFwdKey = `${fromId}|${rt.id}|${toId}`;
            const preRevKey = `${toId}|${rt.id}|${fromId}`;
            if (
              txLocks.suppressedSemanticEdges.has(preFwdKey) ||
              txLocks.suppressedSemanticEdges.has(preRevKey)
            ) {
              continue;
            }

            // 2. Anchored Domain -> Range validation & orientation across user-retyped endpoints
            const matchesEndpoint = (
              nodeId: string,
              node: WorkingCanonicalNode,
              expectedTypeId: string,
            ): boolean =>
              node.primaryTypeId === expectedTypeId ||
              (txLocks.lockedNodeTypes.has(nodeId) &&
                txOriginalTypeById.get(nodeId) === expectedTypeId);

            const fwdValid =
              matchesEndpoint(fromId, fromNode, rt.fromTypeId) &&
              matchesEndpoint(toId, toNode, rt.toTypeId);
            const swapValid =
              matchesEndpoint(toId, toNode, rt.fromTypeId) &&
              matchesEndpoint(fromId, fromNode, rt.toTypeId);

            if (!fwdValid && !swapValid) {
              continue;
            }

            if (!fwdValid && swapValid) {
              const tmp = fromId;
              fromId = toId;
              toId = tmp;
            } else if (fwdValid && swapValid && rt.fromTypeId !== rt.toTypeId) {
              const fwdExisting =
                activeTripleBySemKey.has(preFwdKey) || txLocks.lockedEdgeNatures.has(preFwdKey);
              const swapExisting =
                activeTripleBySemKey.has(preRevKey) || txLocks.lockedEdgeNatures.has(preRevKey);

              if (!fwdExisting && swapExisting) {
                const tmp = fromId;
                fromId = toId;
                toId = tmp;
              } else if (fwdExisting === swapExisting) {
                const anchoredFwd =
                  (!txLocks.lockedNodeTypes.has(fromId) && fromNode.primaryTypeId === rt.fromTypeId) ||
                  (!txLocks.lockedNodeTypes.has(toId) && toNode.primaryTypeId === rt.toTypeId);
                const anchoredSwap =
                  (!txLocks.lockedNodeTypes.has(toId) && toNode.primaryTypeId === rt.fromTypeId) ||
                  (!txLocks.lockedNodeTypes.has(fromId) && fromNode.primaryTypeId === rt.toTypeId);
                const exactFwd =
                  fromNode.primaryTypeId === rt.fromTypeId && toNode.primaryTypeId === rt.toTypeId;
                const exactSwap =
                  toNode.primaryTypeId === rt.fromTypeId && fromNode.primaryTypeId === rt.toTypeId;

                if ((!anchoredFwd && anchoredSwap) || (!exactFwd && exactSwap)) {
                  const tmp = fromId;
                  fromId = toId;
                  toId = tmp;
                }
              }
            }

            const semKey = `${fromId}|${rt.id}|${toId}`;
            const revSemKey = `${toId}|${rt.id}|${fromId}`;
            if (
              txLocks.suppressedSemanticEdges.has(semKey) ||
              txLocks.suppressedSemanticEdges.has(revSemKey)
            ) {
              continue;
            }

            const validSliceIds = Array.from(
              new Set(
                rawTriple.sliceIds
                  .map((sid) => sid.trim())
                  .filter((sid) => sliceById.has(sid)),
              ),
            );
            if (validSliceIds.length === 0) continue;

            const validSourceIds = Array.from(
              new Set(validSliceIds.map((sid) => sliceById.get(sid)!.sourceId)),
            );

            validatedTriples.push({
              fromNodeId: fromId,
              toNodeId: toId,
              relationTypeId: rt.id,
              sliceIds: validSliceIds,
              sourceIds: validSourceIds,
              evidenceNote:
                rawTriple.evidenceNote.trim() ||
                `Observed in ${validSliceIds.join(', ')}.`,
              confidence: Math.max(
                0.1,
                Math.min(1, Number.isFinite(rawTriple.confidence) ? rawTriple.confidence : 0.9),
              ),
            });
          }

          // Compute deterministic layered layout (100% preserving existing coordinates)
          const layoutInputs = Array.from(batchWorkingNodes.values()).map((n) => ({
            id: n.id,
            canonicalName: n.canonicalName,
            primaryTypeId: n.primaryTypeId,
            entityTypeName: entityTypeById.get(n.primaryTypeId)?.name,
            existingLayoutX: n.existingLayoutX,
            existingLayoutY: n.existingLayoutY,
          }));

          const layoutEdges = [
            ...freshTriples
              .filter((t) => t.active && !t.isStagedPreset)
              .map((t) => ({
                fromNodeId: txLocks.resolveNodeId(t.fromNodeId),
                toNodeId: txLocks.resolveNodeId(t.toNodeId),
                relationTypeId: t.relationTypeId,
              })),
            ...validatedTriples.map((t) => ({
              fromNodeId: t.fromNodeId,
              toNodeId: t.toNodeId,
              relationTypeId: t.relationTypeId,
            })),
          ];

          const computedPositions = computeLayeredGraphLayout(layoutInputs, layoutEdges);
          const posById = new Map(computedPositions.map((p) => [p.id, p]));
          const now = new Date();

          // Persist new & updated CanonicalNodes
          for (const wNode of batchWorkingNodes.values()) {
            const pos = posById.get(wNode.id)!;
            if (wNode.isNew) {
              await tx.insert(schema.canonicalNodes).values({
                id: wNode.id,
                projectId: ctx.projectId,
                canonicalName: wNode.canonicalName,
                aliases: wNode.aliases,
                primaryTypeId: wNode.primaryTypeId,
                description: wNode.description,
                layoutX: pos.layoutX,
                layoutY: pos.layoutY,
                mergedIntoId: null,
                embedding: wNode.embedding,
                embeddingSpaceId: wNode.embeddingSpaceId,
                createdAt: now,
                updatedAt: now,
              });
              wNode.existingLayoutX = pos.layoutX;
              wNode.existingLayoutY = pos.layoutY;
            } else if (wNode.dirtyExisting) {
              // NEVER alter layoutX/layoutY, locked canonicalName, or locked primaryTypeId
              await tx
                .update(schema.canonicalNodes)
                .set({
                  aliases: wNode.aliases,
                  updatedAt: now,
                })
                .where(eq(schema.canonicalNodes.id, wNode.id));
            }
          }

          // Persist EntityMentions (deduplicating on canonicalNodeId + sliceId + excerpt across all committed batches)
          const existingMentionKeys = new Set(
            freshMentions.map(
              (m) =>
                `${txLocks.resolveNodeId(m.canonicalNodeId)}|${m.sliceId ?? ''}|${normalizeSurface(m.excerpt)}`,
            ),
          );

          for (const item of resolvedMentionsToPersist) {
            const finalNodeId = txLocks.resolveNodeId(item.canonicalNodeId);
            if (txLocks.deletedNodeIds.has(finalNodeId)) continue;
            const finalNode = batchWorkingNodes.get(finalNodeId);
            if (!finalNode) continue;

            const dedupKey = `${finalNodeId}|${item.slice.id}|${normalizeSurface(item.excerpt)}`;
            if (existingMentionKeys.has(dedupKey)) continue;
            existingMentionKeys.add(dedupKey);

            const anchor = anchorById.get(item.slice.anchorId);
            const regionId =
              item.slice.regionId ??
              (anchor?.anchorKind === 'image_region' ? item.slice.anchorId : null);
            const segmentId = regionId ? null : item.slice.anchorId;

            const mentionId = `mnt-${projHash}-${shortHash(`${dedupKey}-${++mentionSeq}`, 8)}`;
            await tx.insert(schema.entityMentions).values({
              id: mentionId,
              projectId: ctx.projectId,
              canonicalNodeId: finalNodeId,
              canonicalName: finalNode.canonicalName,
              entityTypeId: finalNode.primaryTypeId,
              sourceId: item.slice.sourceId,
              sliceId: item.slice.id,
              anchorId: item.slice.anchorId,
              segmentId,
              regionId,
              locator: item.slice.locator || anchor?.locator || 'Slice',
              excerpt: item.excerpt,
              confidence: item.confidence,
              rationale: item.rationale,
              status: 'verified',
              isStagedPreset: false,
              presetId: null,
              createdAt: new Date(now.getTime() + mentionSeq),
              updatedAt: new Date(now.getTime() + mentionSeq),
            });
            batchMentionsInserted++;
          }

          // Persist Observed RelationTriples + TripleSlices (honoring delete_edge & set_edge_nature locks)
          for (const vt of validatedTriples) {
            const semKey = `${vt.fromNodeId}|${vt.relationTypeId}|${vt.toNodeId}`;
            const revSemKey = `${vt.toNodeId}|${vt.relationTypeId}|${vt.fromNodeId}`;
            if (
              txLocks.suppressedSemanticEdges.has(semKey) ||
              txLocks.suppressedSemanticEdges.has(revSemKey)
            ) {
              continue;
            }

            const rtDef = relationTypeById.get(vt.relationTypeId);
            const existingTriple =
              activeTripleBySemKey.get(semKey) ??
              (!rtDef?.isSymmetric && txLocks.lockedEdgeNatures.has(revSemKey)
                ? activeTripleBySemKey.get(revSemKey)
                : undefined);

            if (!existingTriple && !rtDef?.isSymmetric && txLocks.lockedEdgeNatures.has(revSemKey)) {
              continue;
            }

            if (existingTriple) {
              const mergedSources = Array.from(
                new Set([...(existingTriple.sourceIds ?? []), ...vt.sourceIds]),
              );
              if (mergedSources.length > (existingTriple.sourceIds ?? []).length) {
                await tx
                  .update(schema.relationTriples)
                  .set({
                    sourceIds: mergedSources,
                    updatedAt: now,
                  })
                  .where(eq(schema.relationTriples.id, existingTriple.id));
              }

              for (let sIdx = 0; sIdx < vt.sliceIds.length; sIdx++) {
                const sid = vt.sliceIds[sIdx]!;
                const sl = sliceById.get(sid)!;
                await tx
                  .insert(schema.tripleSlices)
                  .values({
                    id: `ts-${existingTriple.id}-${sid}`,
                    projectId: ctx.projectId,
                    tripleId: existingTriple.id,
                    sliceId: sid,
                    sourceId: sl.sourceId,
                    sortOrder: sIdx,
                  })
                  .onConflictDoNothing();
              }
              batchObservedTripleIds.push(existingTriple.id);
              continue;
            }

            const lockedNature = txLocks.lockedEdgeNatures.get(semKey);
            const finalNature: EdgeNature = lockedNature?.edgeNature ?? 'observed';
            const finalStatus: VerificationStatus = lockedNature?.status ?? 'verified';
            const finalTrust = finalNature === 'observed' ? 'routine' : 'high_stakes';

            const tripleId = `rel-${projHash}-${shortHash(`${semKey}-${++tripleSeq}`, 8)}`;
            await tx.insert(schema.relationTriples).values({
              id: tripleId,
              projectId: ctx.projectId,
              relationTypeId: vt.relationTypeId,
              fromNodeId: vt.fromNodeId,
              toNodeId: vt.toNodeId,
              edgeNature: finalNature,
              status: finalStatus,
              trustTier: finalTrust,
              evidenceNote: vt.evidenceNote,
              judgmentReason: null,
              confidence: vt.confidence,
              sourceIds: vt.sourceIds,
              active: true,
              origin: 'agent',
              isStagedPreset: false,
              presetId: null,
              createdAt: new Date(now.getTime() + tripleSeq),
              updatedAt: new Date(now.getTime() + tripleSeq),
            });

            for (let sIdx = 0; sIdx < vt.sliceIds.length; sIdx++) {
              const sid = vt.sliceIds[sIdx]!;
              const sl = sliceById.get(sid)!;
              await tx
                .insert(schema.tripleSlices)
                .values({
                  id: `ts-${tripleId}-${sid}`,
                  projectId: ctx.projectId,
                  tripleId,
                  sliceId: sid,
                  sourceId: sl.sourceId,
                  sortOrder: sIdx,
                })
                .onConflictDoNothing();
            }

            activeTripleBySemKey.set(semKey, {
              id: tripleId,
              projectId: ctx.projectId,
              relationTypeId: vt.relationTypeId,
              fromNodeId: vt.fromNodeId,
              toNodeId: vt.toNodeId,
              edgeNature: finalNature,
              status: finalStatus,
              trustTier: finalTrust,
              evidenceNote: vt.evidenceNote,
              judgmentReason: null,
              confidence: vt.confidence,
              sourceIds: vt.sourceIds,
              active: true,
              origin: 'agent',
              isStagedPreset: false,
              presetId: null,
              createdAt: now,
              updatedAt: now,
            });
            batchObservedTriplesInserted++;
            batchObservedTripleIds.push(tripleId);
          }

          if (
            pendingMissingEmbeddingUpdates.length > 0 &&
            (batchMentionsInserted > 0 ||
              batchObservedTriplesInserted > 0 ||
              batchNodesCreated > 0 ||
              Array.from(batchWorkingNodes.values()).some((w) => w.isNew || w.dirtyExisting))
          ) {
            for (const upd of pendingMissingEmbeddingUpdates) {
              await tx
                .update(schema.canonicalNodes)
                .set({
                  embedding: upd.embedding,
                  embeddingSpaceId: upd.embeddingSpaceId,
                })
                .where(eq(schema.canonicalNodes.id, upd.id));
            }
          }
        });

        if (txUnsafeReason !== null) {
          unsafeBatchesRejected += 1;
          batchesFailed += 1;
          warnings.push(
            `KG batch ${batchLabel}: rejected entire candidate (${txUnsafeReason}) and preserved the ${initialHadBaselineGraph ? 'baseline graph' : 'clean workspace state'}.`,
          );
          continue;
        }

        // Batch transaction succeeded: commit staged workingNodes & counters
        if (
          pendingMissingEmbeddingUpdates.length > 0 &&
          (batchMentionsInserted > 0 ||
            batchObservedTriplesInserted > 0 ||
            batchNodesCreated > 0 ||
            Array.from(batchWorkingNodes.values()).some((w) => w.isNew || w.dirtyExisting))
        ) {
          pendingMissingEmbeddingUpdates.length = 0;
        }
        for (const wNode of batchWorkingNodes.values()) {
          wNode.isNew = false;
          wNode.dirtyExisting = false;
          reservedDbNodeIds.add(wNode.id);
        }
        workingNodes = batchWorkingNodes;
        surfaceToNodeId = batchSurfaceToNodeId;
        persistedNodeCount += batchNodesCreated;
        canonicalNodesCreated += batchNodesCreated;
        canonicalNodesMerged += batchNodesMerged;
        mentionsInserted += batchMentionsInserted;
        observedTriplesInserted += batchObservedTriplesInserted;
        for (const nid of batchUpsertedNodeIds) {
          upsertedNodeIds.add(nid);
        }
        observedTripleIds.push(...batchObservedTripleIds);
        batchesSucceeded += 1;
      } catch (batchErr) {
        if (batchErr instanceof ModelNotConfiguredError) {
          throw batchErr;
        }
        batchesFailed += 1;
        lastBatchError = batchErr;
        const errText = batchErr instanceof Error ? batchErr.message : String(batchErr);
        warnings.push(
          `Batch ${batchLabel} failed (${batchSlices.length} slices): ${errText}`,
        );
      }
    }

    if (batchesSucceeded === 0 && batchesTotal > 0) {
      if (lastBatchError !== null) {
        throw lastBatchError;
      }
      const noBatchOutcomeStatus = initialHadBaselineGraph
        ? ('retained_base' as const)
        : ('no_output' as const);
      await recordSkillRun(ctx.db, {
        skillRunId,
        projectExists,
        projectId: ctx.projectId,
        rawMessageId,
        rawProviderId,
        modelId: usedModelId,
        status: 'succeeded',
        inputSummary: {
          mode,
          resume,
          sliceCount: targetSlices.length,
          entityTypeCount: targetEntityTypes.length,
          relationTypeCount: targetRelationTypes.length,
          batchesTotal,
        },
        outputSummary: {
          canonicalNodesCreated: 0,
          canonicalNodesMerged: 0,
          mentionsInserted: 0,
          observedTriplesInserted: 0,
          batchesTotal,
          batchesSucceeded: 0,
          batchesFailed,
          unsafeBatchesRejected,
          partialSuccess: false,
          mutated: false,
          retainedBaseline: initialHadBaselineGraph,
          outcomeStatus: noBatchOutcomeStatus,
          ...(warnings.length > 0 ? { warnings } : {}),
        },
        startedAt,
      });

      const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
      const retainedSummary = sanitizeResearcherSurfaceText(
        initialHadBaselineGraph
          ? `Retained existing baseline knowledge graph without writing ungrounded updates (0/${batchesTotal} batch(es) applied).`
          : `No grounded knowledge graph entities or relations were saved (0/${batchesTotal} batch(es) applied).`,
      );
      return {
        mode,
        canonicalNodesCreated: 0,
        canonicalNodesMerged: 0,
        mentionsInserted: 0,
        insertedMentionCount: 0,
        observedTriplesInserted: 0,
        insertedTripleCount: 0,
        canonicalNodeIds: [],
        upsertedNodeIds: [],
        observedTripleIds: [],
        batchesTotal,
        batchesSucceeded: 0,
        batchesFailed,
        partialSuccess: false,
        mutated: false,
        retainedBaseline: initialHadBaselineGraph,
        outcomeStatus: noBatchOutcomeStatus,
        warnings,
        replyText: retainedSummary,
        pageUpdate: {
          stage: 'studio',
          summary: retainedSummary,
        },
        actions: [
          {
            id: 'act-kg-goto-studio',
            label: 'Open Graph Studio',
            actionType: 'goto_stage',
            payload: 'studio',
          },
        ],
        skillRunId,
        workspace,
      };
    }

    const partialSuccess = batchesSucceeded > 0 && batchesFailed > 0;
    const didMutate =
      canonicalNodesCreated > 0 ||
      canonicalNodesMerged > 0 ||
      mentionsInserted > 0 ||
      observedTriplesInserted > 0;
    const retainedBaseline = !didMutate && initialHadBaselineGraph;
    const outcomeStatus = didMutate
      ? 'created_or_updated'
      : initialHadBaselineGraph
        ? 'retained_base'
        : 'no_output';
    const nodeIdList = Array.from(upsertedNodeIds);

    await recordSkillRun(ctx.db, {
      skillRunId,
      projectExists,
      projectId: ctx.projectId,
      rawMessageId,
      rawProviderId,
      modelId: usedModelId,
      status: 'succeeded',
      inputSummary: {
        mode,
        resume,
        sliceCount: targetSlices.length,
        entityTypeCount: targetEntityTypes.length,
        relationTypeCount: targetRelationTypes.length,
        batchesTotal,
      },
      outputSummary: {
        canonicalNodesCreated,
        canonicalNodesMerged,
        mentionsInserted,
        observedTriplesInserted,
        batchesTotal,
        batchesSucceeded,
        batchesFailed,
        unsafeBatchesRejected,
        partialSuccess,
        mutated: didMutate,
        retainedBaseline,
        outcomeStatus,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
      startedAt,
    });

    const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
    const partialNote = partialSuccess
      ? ` (${batchesSucceeded}/${batchesTotal} batches succeeded; ${batchesFailed} batch(es) skipped with warnings)`
      : '';
    const pageSummary = sanitizeResearcherSurfaceText(
      didMutate
        ? `Extracted ${mentionsInserted} grounded mention(s), ${canonicalNodesCreated} new node(s) (${canonicalNodesMerged} co-referenced), and ${observedTriplesInserted} observed link(s)${partialNote}.`
        : retainedBaseline
          ? `Retained existing baseline knowledge graph with no net graph changes${partialNote}.`
          : `No grounded knowledge graph entities or relations were saved${partialNote}.`,
    );
    const actions: AgentActionChip[] = [
      {
        id: 'act-kg-goto-studio',
        label: 'Open Graph Studio',
        actionType: 'goto_stage',
        payload: 'studio',
      },
    ];

    return {
      mode,
      canonicalNodesCreated,
      canonicalNodesMerged,
      mentionsInserted,
      insertedMentionCount: mentionsInserted,
      observedTriplesInserted,
      insertedTripleCount: observedTriplesInserted,
      canonicalNodeIds: nodeIdList,
      upsertedNodeIds: nodeIdList,
      observedTripleIds: Array.from(new Set(observedTripleIds)),
      batchesTotal,
      batchesSucceeded,
      batchesFailed,
      partialSuccess,
      mutated: didMutate,
      retainedBaseline,
      outcomeStatus,
      warnings,
      replyText: pageSummary,
      pageUpdate: {
        stage: 'studio',
        summary: pageSummary,
      },
      actions,
      skillRunId,
      workspace,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    await recordSkillRun(ctx.db, {
      skillRunId,
      projectExists,
      projectId: ctx.projectId,
      rawMessageId,
      rawProviderId,
      modelId: usedModelId,
      status: 'failed',
      inputSummary: {
        mode,
        entityTypeIds: rawInput?.entityTypeIds ?? null,
        relationTypeIds: rawInput?.relationTypeIds ?? null,
      },
      outputSummary: {},
      errorMessage: errMsg,
      startedAt,
    }).catch(() => undefined);
    throw err;
  }
}

export const kgExtractorResolverSkill: SkillModule<KgExtractorInput, KgExtractorOutput> = {
  name: 'kg-extractor-resolver',
  slot: 'fast_extract',
  skillMdPath: SKILL_MD_PATH,
  inputSchema: KgExtractorInputSchema,
  outputSchema: KgExtractorOutputSchema,
  run: runKgExtractorResolver,
};

export const skill = kgExtractorResolverSkill;
export default kgExtractorResolverSkill;
