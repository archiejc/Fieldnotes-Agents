import { and, asc, cosineDistance, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { AgentActionChip, EdgeNature, VerificationStatus } from '../../../src/domain/data';
import * as schema from '../../db/schema';
import { hydrateWorkspaceState, ProjectNotFoundError } from '../../db/workspaceHydrator';
import { retrieveDomainExperiencesForTurn } from '../../harness/experienceStore';
import { buildDomainProtocolPrompt, buildInvariantContractPrompt } from '../../harness/invDomContracts';
import { inspectStage03GraphCandidate, MAX_STAGE_ATTEMPTS } from '../../harness/referenceFreeGuard';
import { sanitizeResearcherSurfaceText } from '../../harness/surfaceSanitizer';
import { resolveSkillMarkdownPath } from '../../runtimePaths';
import { partitionBalancedKgBatches } from '../balancedSampler';
import {
  buildBaseOverrideLocks, buildEntityOrRelationAliasIndex, capPromptText, clamp,
  computeBatchEmbeddings768, cosineSimilarity768, deterministicSlug, normalizeTextKey,
  recordSkillRun, shortHash, type BaseOverrideLockSets, type RawOverrideRow,
} from '../shared';
import { loadSkillMarkdown, ModelNotConfiguredError, normalizeEmbeddingTo768, type SkillExecutionContext, type SkillModule } from '../types';
import { computeLayeredGraphLayout } from './layoutEngine';
import {
  KgExtractionBatchLlmSchema, KgExtractorInputSchema, KgExtractorOutputSchema,
  type KgExtractionBatchLlmResult, type KgExtractorInput, type KgExtractorOutput, type LlmExtractedMention,
} from './schema';

export { computeLayeredGraphLayout };
export const SKILL_MD_PATH = resolveSkillMarkdownPath('kg-extractor-resolver', import.meta.url);
export const DEFAULT_KG_BATCH_TIMEOUT_MS = 240_000;
export const normalizeSurface = normalizeTextKey;

const MAX_PROMPT_EXISTING_NODES = 80;
const CODE_TOKEN_RE = /(?:^|[^a-zA-Z0-9])([a-zA-Z]{1,5}-\d{1,6}[a-zA-Z]?)(?=$|[^a-zA-Z0-9])/g;
const GENERIC_CONTAINER_STOPWORDS = new Set([
  'lamp', 'pole', 'luminaire', 'streetlight', 'light', 'wall', 'relay', 'cabinet', 'box',
  'work', 'order', 'ticket', 'resident', 'commuter', 'alley', 'street', 'st', 'junction',
  'corridor', 'the', 'of', 'at',
]);
const DIRECTION_TIME_STOPWORDS = new Set(['north', 'south', 'east', 'west', 'central', 'night', 'nighttime', 'daytime']);
const STUDIO_ACTION: AgentActionChip[] = [{ id: 'act-kg-goto-studio', label: 'Open Graph Studio', actionType: 'goto_stage', payload: 'studio' }];
let skillRunSeq = 0;

// --- Timeout & Transient Retry Helpers ---

export class KgBatchTimeoutError extends Error {
  public readonly statusCode = 504;
  public readonly isTransient = true;
  constructor(message: string) {
    super(message);
    this.name = 'KgBatchTimeoutError';
  }
}

function getErrTextAndStatus(err: unknown): { text: string; status: number | null } {
  const name = err instanceof Error ? err.name : '';
  const code = err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : '';
  const msg = err instanceof Error ? err.message : String(err);
  const s = err && typeof err === 'object'
    ? (err as { status?: unknown; statusCode?: unknown }).status ?? (err as { statusCode?: unknown }).statusCode : null;
  return { text: `${name} ${code} ${msg}`, status: typeof s === 'number' ? s : null };
}

function resolveKgBatchTimeoutMs(explicit?: number | null): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
  const parsed = Number.parseInt(process.env.FIELDNOTES_KG_BATCH_TIMEOUT_MS?.trim() ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_KG_BATCH_TIMEOUT_MS;
}

const isKgBatchTimeoutError = (err: unknown): boolean =>
  err instanceof KgBatchTimeoutError || /(?:timeout|timed?\s*out|etimedout|deadline[_\s-]*exceeded|gateway\s+timeout)/i.test(getErrTextAndStatus(err).text);

function isTransientKgBatchError(err: unknown): boolean {
  if (err instanceof ModelNotConfiguredError) return false;
  if (err instanceof KgBatchTimeoutError) return true;
  const { text, status } = getErrTextAndStatus(err);
  return (status !== null && [408, 429, 500, 502, 503, 504].includes(status)) || new RegExp(
      '(?:timeout|timed?\\s*out|abort|503|502|504|429|unavailable|overloaded|econnreset|econnrefused|etimedout|epipe|fetch\\s+failed|network|'
      + 'rate\\s*limit|transient|temporary|bad\\s+gateway|gateway\\s+timeout)',
      'i',
    ).test(text);
}

// --- Asset Identifier & Sub-Category Helpers ---

export type AssetSubCategory = 'luminaire' | 'relay_cabinet' | 'box' | 'sensor' | 'record';
export interface AssetIdentifierSet { codes: Set<string>; nums: Set<string>; subCategory: AssetSubCategory | null; }

const setsIntersect = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  for (const item of a) if (b.has(item)) return true;
  return false;
};

export function normalizeCoreConcept(raw: string): string {
  const tokens = normalizeSurface(raw).replace(/(路灯|灯杆|继电器柜|继电器|配电箱|工单|居民|交叉口|巷口)/g, ' ')
    .replace(/\s+/g, ' ').trim().split(' ').filter((t) => t && !GENERIC_CONTAINER_STOPWORDS.has(t));
  return tokens.length > 0 ? tokens.join(' ') : normalizeSurface(raw);
}

export function classifyAssetSubCategory(strings: ReadonlyArray<string>): AssetSubCategory | null {
  const joined = strings.filter(Boolean).map((s) => s.normalize('NFKC')).join(' ');
  if (!joined.trim()) return null;
  if (/\b(?:work\s*order|ticket|log)s?\b|(?:^|[^a-zA-Z0-9])wo-\d+|(工单|台账|维修单|记录)/i.test(joined)) return 'record';
  if (/\b(?:relay|cabinet)s?\b|(继电器柜|继电器|控制柜)/i.test(joined)) return 'relay_cabinet';
  if (/\b(?:box|boxes)\b|(配电箱|接线箱|电箱)/i.test(joined)) return 'box';
  if (/\b(?:sensor|photoresistor|photocell|camera)s?\b|(探头|传感器|光敏电阻|摄像头)/i.test(joined)) return 'sensor';
  if (/\b(?:lamp|pole|luminaire|streetlight|light)s?\b|(路灯|灯杆|灯具|灯)/i.test(joined)) return 'luminaire';
  return null;
}

function extractNonNumericCore(strings: ReadonlyArray<string>): string {
  for (const s of strings) {
    const cleaned = normalizeCoreConcept(s).replace(/\b\d+\b/g, ' ').replace(/号/g, ' ').replace(/\s+/g, ' ').trim();
    if (cleaned.length >= 2) return cleaned;
  }
  return '';
}

function hasCompatibleNumCategory(a: AssetIdentifierSet, b: AssetIdentifierSet, aStrs: ReadonlyArray<string>, bStrs: ReadonlyArray<string>): boolean {
  if (a.subCategory !== null && b.subCategory !== null) return a.subCategory === b.subCategory;
  const coreA = extractNonNumericCore(aStrs);
  return coreA.length >= 2 && coreA === extractNonNumericCore(bStrs);
}

function hasLexicalOverlap(candCore: string, candNorms: ReadonlyArray<string>, nodeStrings: ReadonlyArray<string>, nodeNorms: ReadonlyArray<string>): boolean {
  if (candCore.length >= 3 && nodeStrings.map(normalizeCoreConcept).filter((c) => c.length >= 3).includes(candCore)) return true;
  return candNorms.some((cs) => nodeNorms.some((ns) => cs.length >= 4 && ns.length >= 4 && (cs.includes(ns) || ns.includes(cs))));
}

/** Extracts alphanumeric codes (`CODE:WO-612`), numbered IDs (`NUM:7`), and hardware sub-category. */
export function extractAssetIdentifiers(strings: ReadonlyArray<string>): AssetIdentifierSet {
  const codes = new Set<string>(), nums = new Set<string>();
  const numRegexes = [
    /(?:^|[^a-zA-Z0-9-])#\s*0*(\d+)\b/g,
    /\b(?:lamp|pole|luminaire|streetlight|light|relay|cabinet|box|sensor|camera|ticket|node|unit|station|pillar)\s*#?\s*0*(\d+)\b/gi,
    /(?:^|[^\d-])0*(\d+)\s*号(?:路灯|灯杆|灯|继电器柜|继电器|配电箱|柜|探头|传感器|节点)?/g,
  ];
  for (const raw of strings) {
    if (!raw) continue;
    const text = raw.normalize('NFKC');
    let m: RegExpExecArray | null;
    CODE_TOKEN_RE.lastIndex = 0;
    while ((m = CODE_TOKEN_RE.exec(text)) !== null) codes.add(`CODE:${m[1]!.toUpperCase()}`);
    // Strip CODE spans so R-04 does not also register NUM:4
    const withoutCodes = text.replace(CODE_TOKEN_RE, ' ');
    for (const re of numRegexes) {
      re.lastIndex = 0;
      while ((m = re.exec(withoutCodes)) !== null) nums.add(`NUM:${Number.parseInt(m[1]!, 10)}`);
    }
  }
  return { codes, nums, subCategory: classifyAssetSubCategory(strings) };
}

/** Hard veto preventing conflation of distinct coded/numbered assets or hardware sub-categories. */
export function hasDisjointIdentifierConflict(a: AssetIdentifierSet, b: AssetIdentifierSet): boolean {
  if (a.subCategory && b.subCategory && a.subCategory !== b.subCategory) return true;
  const allA = new Set([...a.codes, ...a.nums]), allB = new Set([...b.codes, ...b.nums]);
  return (allA.size > 0 && allB.size > 0 && !setsIntersect(allA, allB)) ||
    (a.codes.size > 0 && b.codes.size > 0 && !setsIntersect(a.codes, b.codes)) ||
    (a.nums.size > 0 && b.nums.size > 0 && !setsIntersect(a.nums, b.nums));
}

// --- Governance Lock Index (reuses buildBaseOverrideLocks + deleted alias/ID fingerprints) ---

interface DeletedNodeFingerprint { typeIds: Set<string>; strings: string[]; identifiers: AssetIdentifierSet; }
interface GovernanceLockIndex extends BaseOverrideLockSets { deletedNormalizedNames: Set<string>; deletedNodeFingerprints: DeletedNodeFingerprint[]; }

function buildGovernanceLockIndex(params: {
  rawNodes: ReadonlyArray<{ id: string; canonicalName: string; aliases: string[]; primaryTypeId: string; layoutX: number; layoutY: number; mergedIntoId: string | null }>;
  rawTriples: ReadonlyArray<{ id: string; fromNodeId: string; relationTypeId: string; toNodeId: string }>;
  rawOverrides: ReadonlyArray<RawOverrideRow>;
}): GovernanceLockIndex {
  const base = buildBaseOverrideLocks(params);
  const deletedNormalizedNames = new Set<string>();
  const groupMap = new Map<string, { typeIds: Set<string>; strings: string[] }>();
  const ensureGroup = (rootId: string) => {
    let e = groupMap.get(rootId);
    if (!e) {
      e = { typeIds: new Set(), strings: [] };
      groupMap.set(rootId, e);
    }
    return e;
  };
  const addSurface = (rootId: string, raw: string | null | undefined) => {
    const t = (raw ?? '').trim();
    if (!t) return;
    const norm = normalizeSurface(t);
    if (norm) deletedNormalizedNames.add(norm);
    const e = groupMap.get(rootId);
    if (e && !e.strings.includes(t)) e.strings.push(t);
  };
  for (const n of params.rawNodes) {
    const rid = base.resolveNodeId(n.id);
    if (base.deletedNodeIds.has(n.id) || base.deletedNodeIds.has(rid)) {
      ensureGroup(rid).typeIds.add(n.primaryTypeId);
      [n.canonicalName, ...(n.aliases ?? [])].forEach((s) => addSurface(rid, s));
    }
  }
  const tripleById = new Map(params.rawTriples.map((t) => [t.id, t]));
  for (const ov of base.overrideRules) {
    for (const tid of [ov.targetNodeId, ov.mergedIntoNodeId]) {
      if (!tid?.trim()) continue;
      const rid = base.resolveNodeId(tid);
      if (base.deletedNodeIds.has(tid) || base.deletedNodeIds.has(rid)) {
        const e = ensureGroup(rid);
        if (ov.payload?.newEntityTypeId?.trim()) e.typeIds.add(ov.payload.newEntityTypeId.trim());
        [ov.payload?.newName, ...(ov.payload?.aliases ?? [])].forEach((s) => addSurface(rid, s));
      }
    }
    if (ov.overrideKind === 'delete_edge' && ov.targetEdgeId) {
      const m = tripleById.get(ov.targetEdgeId);
      if (m) base.suppressedSemanticEdges.add(`${base.resolveNodeId(m.fromNodeId)}|${m.relationTypeId}|${base.resolveNodeId(m.toNodeId)}`);
    }
  }
  const deletedNodeFingerprints: DeletedNodeFingerprint[] = [];
  for (const e of groupMap.values()) {
    const identifiers = extractAssetIdentifiers(e.strings);
    if (identifiers.codes.size > 0 || identifiers.nums.size > 0) deletedNodeFingerprints.push({ typeIds: e.typeIds, strings: e.strings, identifiers });
  }
  return { ...base, deletedNormalizedNames, deletedNodeFingerprints };
}

function isSuppressedByDeletedNode(
  locks: GovernanceLockIndex, entityTypeId: string,
  candidateStrings: ReadonlyArray<string>,
  candNorms: ReadonlyArray<string>, candIds: AssetIdentifierSet,
  matchedExistingNodeId?: string | null,
): boolean {
  const ref = matchedExistingNodeId?.trim();
  if (ref && (locks.deletedNodeIds.has(ref) || locks.deletedNodeIds.has(locks.resolveNodeId(ref)))) return true;
  if (candNorms.some((ns) => locks.deletedNormalizedNames.has(ns))) return true;
  if (candIds.codes.size === 0 && candIds.nums.size === 0) return false;
  return locks.deletedNodeFingerprints.some((fp) => {
    if (!fp.typeIds.has(entityTypeId) || hasDisjointIdentifierConflict(candIds, fp.identifiers)) return false;
    return (candIds.codes.size > 0 && fp.identifiers.codes.size > 0 && setsIntersect(candIds.codes, fp.identifiers.codes)) ||
      (candIds.nums.size > 0 && fp.identifiers.nums.size > 0 && setsIntersect(candIds.nums, fp.identifiers.nums) &&
        hasCompatibleNumCategory(candIds, fp.identifiers, candidateStrings, fp.strings));
  });
}

// --- Working Types & Helpers ---

type SliceRow = typeof schema.dataSlices.$inferSelect;
type SourceRow = typeof schema.sources.$inferSelect;
type EntityTypeRow = typeof schema.ontologyEntityTypes.$inferSelect;
type RelationTypeRow = typeof schema.ontologyRelationTypes.$inferSelect;
type TripleRow = typeof schema.relationTriples.$inferSelect;
interface WorkingCanonicalNode {
  id: string; canonicalName: string; aliases: string[]; primaryTypeId: string; description: string;
  existingLayoutX: number | null; existingLayoutY: number | null;
  embedding: number[]; embeddingSpaceId: string | null; isNew: boolean; dirtyExisting: boolean;
}

const isEdgeSuppressed = (locks: BaseOverrideLockSets, f: string, r: string, t: string): boolean =>
  locks.suppressedSemanticEdges.has(`${f}|${r}|${t}`) || locks.suppressedSemanticEdges.has(`${t}|${r}|${f}`);

function foldAliases(node: WorkingCanonicalNode, raws: ReadonlyArray<string>, markDirtyIfExisting: boolean): void {
  for (const raw of raws) {
    const t = raw.trim();
    if (!t || t === node.canonicalName) continue;
    const norm = normalizeSurface(t);
    if (node.aliases.some((ex) => normalizeSurface(ex) === norm)) continue;
    node.aliases.push(t);
    if (markDirtyIfExisting && !node.isNew) node.dirtyExisting = true;
  }
}

function buildSurfaceIndex(nodes: Iterable<WorkingCanonicalNode>): Map<string, string> {
  const map = new Map<string, string>();
  for (const n of nodes) {
    for (const s of [n.canonicalName, ...n.aliases]) {
      const ns = normalizeSurface(s);
      if (ns) map.set(ns, n.id);
    }
  }
  return map;
}

function extractDistinctiveTokens(norms: ReadonlyArray<string>): Set<string> {
  const toks = new Set<string>();
  for (const s of norms) for (const tk of s.split(' ')) {
    if (tk.length >= 5 && !/\d/.test(tk) && !GENERIC_CONTAINER_STOPWORDS.has(tk) && !DIRECTION_TIME_STOPWORDS.has(tk)) toks.add(tk);
  }
  return toks;
}

function buildKgBatchPrompt(params: {
  mode: 'full' | 'incremental'; projectTitle: string; stage: SkillExecutionContext['stage'];
  batchSlices: SliceRow[]; allSources: SourceRow[]; allSlices: SliceRow[];
  includedSourceMap: ReadonlyMap<string, SourceRow>; targetEntityTypes: EntityTypeRow[];
  targetRelationTypes: RelationTypeRow[]; workingNodes: ReadonlyMap<string, WorkingCanonicalNode>; suppressedEdges: ReadonlySet<string>;
}): string {
  const sliceLines = params.batchSlices.map((sl) => {
    const summary = capPromptText(sl.summary, 260);
    const rawQ = (sl.rawQuote ?? '').replace(/\s+/g, ' ').trim();
    const capQ = capPromptText(rawQ, 320);
    const nSum = normalizeSurface(summary);
    const nQ = normalizeSurface(rawQ);
    const nCap = normalizeSurface(capQ);
    const redundant = !rawQ || (
      summary.length > 0 && (
        (nQ.length > 0 && (nSum === nQ || nSum.includes(nQ)))
        || (nCap.length > 0 && (nSum === nCap || nSum.includes(nCap)))
        || summary.toLowerCase().includes(rawQ.toLowerCase())
      )
    );
    const boundary = sl.epistemicBoundary ? capPromptText(sl.epistemicBoundary, 180) : '';
    return [
      `- Slice [${sl.id}] (sourceId=${sl.sourceId}, modality=${params.includedSourceMap.get(sl.sourceId)?.modality ?? 'document'}, locator="${capPromptText(sl.locator, 120)}")`,
      `  Headline: ${capPromptText(sl.headline, 160)}`, `  Summary: ${summary}`,
      !redundant ? `  Excerpt/Quote: "${capQ}"` : null, boundary ? `  Epistemic Boundary: ${boundary}` : null,
    ].filter(Boolean).join('\n');
  });

  const allNodes = Array.from(params.workingNodes.values());
  let selected = allNodes;
  if (allNodes.length > MAX_PROMPT_EXISTING_NODES) {
    const surface = normalizeSurface(params.batchSlices.map((sl) => `${sl.headline} ${sl.summary} ${sl.rawQuote ?? ''}`).join(' '));
    const matched: WorkingCanonicalNode[] = [], others: WorkingCanonicalNode[] = [];
    for (const n of allNodes) ([n.canonicalName, ...n.aliases].map(normalizeSurface).filter((s) => s.length >= 3).some((s) => surface.includes(s)) ? matched : others).push(n);
    selected = [...matched, ...others.reverse()].slice(0, MAX_PROMPT_EXISTING_NODES);
  }
  const existingLines = selected.map((n) => {
    const name = capPromptText(n.canonicalName, 80);
    const aliases = n.aliases.map((a) => capPromptText(a, 48)).filter((a) => a.length > 0 && normalizeSurface(a) !== normalizeSurface(name)).slice(0, 3);
    return aliases.length ? `- [${n.id}] "${name}" (${n.primaryTypeId}; aka: ${aliases.join(', ')})` : `- [${n.id}] "${name}" (${n.primaryTypeId})`;
  });
  const stage = params.stage ?? 'studio';
  const exp = retrieveDomainExperiencesForTurn({
    prompt: params.batchSlices.map((sl) => `${sl.headline} ${sl.summary}`).join(' '), stage, skillName: 'kg-extractor-resolver',
    workspace: { projectTitle: params.projectTitle, caseDossierTitle: params.projectTitle, sources: params.allSources as unknown as [], slices: params.allSlices as unknown as [] },
  });
  const suppressed = Array.from(params.suppressedEdges);
  return [
    `Extraction Mode: ${params.mode}`,
    buildInvariantContractPrompt({ stage, maxStageAttempts: MAX_STAGE_ATTEMPTS }), '',
    buildDomainProtocolPrompt({ stage, taskKind: 'kg_extraction', hypothesisPriorsBlock: exp.injectedPromptBlock || null }), '',
    `Target Entity Types (${params.targetEntityTypes.length}):`, ...params.targetEntityTypes.map((et) => `- [${et.id}] ${et.name}: ${et.description}`), '',
    `Target Relation Types (${params.targetRelationTypes.length}):`, ...params.targetRelationTypes.map((rt) => `- [${rt.id}] ${rt.name} ("${rt.label}"): ${rt.fromTypeId} -> ${rt.toTypeId}`), '',
    allNodes.length > MAX_PROMPT_EXISTING_NODES ? `Existing Surviving Canonical Nodes (${existingLines.length} of ${allNodes.length} shown):` : `Existing Surviving Canonical Nodes (${allNodes.length}):`,
    ...(existingLines.length ? existingLines : ['- (none yet)']), '',
    suppressed.length ? `Suppressed Edges (NEVER re-extract): ${suppressed.join(', ')}` : null, '',
    `Focused Slices Batch (${params.batchSlices.length}):`, ...sliceLines,
  ].filter((l): l is string => l !== null).join('\n');
}

async function generateBatchWithRetryAndGuard(params: {
  ctx: SkillExecutionContext; skillDocBody: string; batchPrompt: string; batchLabel: string;
  batchSlices: SliceRow[]; mode: 'full' | 'incremental'; allSlices: SliceRow[]; validBatchSliceIds: Set<string>;
  workingNodes: ReadonlyMap<string, WorkingCanonicalNode>; validEntityTypeKeys: Set<string>;
  batchTimeoutMs: number; maxBatchRetries: number; retryBaseDelayMs: number;
}) {
  let repairDirective = '', lastReasons: string[] = [], unsafeRejected = false;
  let lastRes: Awaited<ReturnType<typeof params.ctx.modelRouter.generateStructured<KgExtractionBatchLlmResult>>> | null = null;
  for (let qAttempt = 1; qAttempt <= MAX_STAGE_ATTEMPTS; qAttempt++) {
    const prompt = repairDirective ? `${params.batchPrompt}\n\nPrevious Draft Validation Defects (retry atomically with ZERO dangling or out-of-focus slice references):\n${repairDirective}` : params.batchPrompt;
    lastRes = null;
    for (let attempt = 0; attempt <= params.maxBatchRetries; attempt++) {
      const controller = new AbortController();
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      try {
        const gen = params.ctx.modelRouter.generateStructured({
          slot: 'fast_extract', schemaName: 'kg_extraction_batch', outputSchema: KgExtractionBatchLlmSchema,
          systemInstruction: params.skillDocBody, userPrompt: prompt, ...({ signal: controller.signal } as Record<string, unknown>),
        });
        void gen.catch(() => undefined);
        lastRes = await Promise.race([gen, new Promise<never>((_r, reject) => {
          timeoutHandle = setTimeout(() => {
            controller.abort();
            reject(new KgBatchTimeoutError(`KG extraction batch ${params.batchLabel} timed out after ${params.batchTimeoutMs}ms.`));
          }, params.batchTimeoutMs);
        })]);
        break;
      } catch (err) {
        if (err instanceof ModelNotConfiguredError) throw err;
        if (isKgBatchTimeoutError(err) && params.batchSlices.length > 3) return { split: true as const, res: null, unsafeRejected: false, reasons: [] };
        if (attempt < params.maxBatchRetries && isTransientKgBatchError(err)) {
          const delay = params.retryBaseDelayMs * Math.pow(2, attempt);
          params.ctx.emitStep?.(`Transient failure on KG batch ${params.batchLabel} (attempt ${attempt + 1}/${params.maxBatchRetries + 1}) — retrying in ${delay}ms…`);
          if (delay > 0) await new Promise<void>((r) => setTimeout(r, delay));
          continue;
        }
        throw err;
      } finally { if (timeoutHandle !== null) clearTimeout(timeoutHandle); }
    }
    if (!lastRes) throw new Error(`KG extraction batch ${params.batchLabel} returned no result.`);
    const check = inspectStage03GraphCandidate(
      { mode: params.mode, focusedSliceCount: params.batchSlices.length, mentions: lastRes.data.mentions, observedTriples: lastRes.data.observedTriples },
      {
        validSliceIds: params.validBatchSliceIds, orderedSlices: params.allSlices, existingNodeIds: new Set(params.workingNodes.keys()),
        existingNodeSurfaces: new Set(Array.from(params.workingNodes.values()).flatMap((n) => [
          n.canonicalName.trim().toLowerCase(), normalizeSurface(n.canonicalName),
          ...n.aliases.flatMap((a) => [a.trim().toLowerCase(), normalizeSurface(a)]),
        ])),
        validEntityTypeKeys: params.validEntityTypeKeys,
      },
    );
    const isEmpty = params.batchSlices.length > 0 && lastRes.data.mentions.length === 0 && lastRes.data.observedTriples.length === 0;
    if (check.verdict === 'SAFE' && !isEmpty) {
      unsafeRejected = false;
      break;
    }
    unsafeRejected = true;
    lastReasons = check.details.length ? check.details : ['Extraction batch produced zero grounded mentions or observed triples.'];
    repairDirective = [...lastReasons, `Valid focused slice IDs in this workspace: ${Array.from(params.validBatchSliceIds).join(', ')}`].join(' ');
    if (qAttempt < MAX_STAGE_ATTEMPTS) params.ctx.emitStep?.(`KG batch ${params.batchLabel} failed grounding check (attempt ${qAttempt}/${MAX_STAGE_ATTEMPTS}) — regenerating cleanly…`);
  }
  return { split: false as const, res: lastRes, unsafeRejected, reasons: lastReasons };
}

function matchMentionCascade(params: {
  raw: LlmExtractedMention; resolvedEntityTypeId: string; candidateStrings: string[]; candNorms: string[];
  candIds: AssetIdentifierSet; candCore: string; vector: number[]; spaceId: string;
  pgNearest: ReadonlyArray<{ id: string; similarity: number }>; preLocks: GovernanceLockIndex;
  rawOriginalTypeById: ReadonlyMap<string, string>; workingNodes: ReadonlyMap<string, WorkingCanonicalNode>; surfaceToNodeId: ReadonlyMap<string, string>;
}): WorkingCanonicalNode | null {
  const { raw, resolvedEntityTypeId, candidateStrings, candNorms, candIds, candCore, vector, spaceId, preLocks, workingNodes } = params;
  const candHasId = candIds.codes.size > 0 || candIds.nums.size > 0;

  // Tier 0: Explicit LLM matchedExistingNodeId with type/parity/disjoint hard veto
  if (raw.matchedExistingNodeId?.trim()) {
    const rid = preLocks.resolveNodeId(raw.matchedExistingNodeId.trim());
    const cand = !preLocks.deletedNodeIds.has(rid) ? workingNodes.get(rid) : undefined;
    if (cand) {
      const nStrs = [cand.canonicalName, ...cand.aliases], nIds = extractAssetIdentifiers(nStrs);
      if (!hasDisjointIdentifierConflict(candIds, nIds)) {
        const nNorms = nStrs.map(normalizeSurface).filter(Boolean), nHasId = nIds.codes.size > 0 || nIds.nums.size > 0;
        const exactSurf = candNorms.some((cs) => nNorms.includes(cs));
        const lexOv = hasLexicalOverlap(candCore, candNorms, nStrs, nNorms);
        const retypedSame = exactSurf || lexOv || (params.rawOriginalTypeById.get(cand.id) === resolvedEntityTypeId && candHasId === nHasId && setsIntersect(extractDistinctiveTokens(candNorms), extractDistinctiveTokens(nNorms)));
        const typeOk = cand.primaryTypeId === resolvedEntityTypeId || (preLocks.lockedNodeTypes.has(cand.id) && retypedSame);
        if (typeOk && ((candHasId === nHasId && Boolean(candIds.subCategory) === Boolean(nIds.subCategory)) || exactSurf || lexOv)) return cand;
      }
    }
  }
  // Tier 1: Exact normalized surface / alias match
  for (const ns of candNorms) {
    const hit = params.surfaceToNodeId.get(ns);
    if (!hit) continue;
    const rid = preLocks.resolveNodeId(hit);
    const cand = !preLocks.deletedNodeIds.has(rid) ? workingNodes.get(rid) : undefined;
    if (cand && !hasDisjointIdentifierConflict(candIds, extractAssetIdentifiers([cand.canonicalName, ...cand.aliases]))) return cand;
  }
  // Tier 2: Cross-modal shared asset CODE / NUM identifier match
  if (candHasId) {
    for (const wn of workingNodes.values()) {
      if (wn.primaryTypeId !== resolvedEntityTypeId) continue;
      const nStrs = [wn.canonicalName, ...wn.aliases], nIds = extractAssetIdentifiers(nStrs);
      if (hasDisjointIdentifierConflict(candIds, nIds)) continue;
      if ((candIds.codes.size > 0 && nIds.codes.size > 0 && setsIntersect(candIds.codes, nIds.codes)) ||
        (candIds.nums.size > 0 && nIds.nums.size > 0 && setsIntersect(candIds.nums, nIds.nums) && hasCompatibleNumCategory(candIds, nIds, candidateStrings, nStrs))) return wn;
    }
  }
  // Tier 3: 768-d cosine similarity
  const pgScores = new Map<string, number>();
  for (const r of params.pgNearest) {
    const rid = preLocks.resolveNodeId(r.id);
    if (r.similarity > (pgScores.get(rid) ?? -1)) pgScores.set(rid, r.similarity);
  }
  let bestSim = -1, bestNode: WorkingCanonicalNode | null = null;
  for (const wn of workingNodes.values()) {
    if (wn.primaryTypeId !== resolvedEntityTypeId) continue;
    const nStrs = [wn.canonicalName, ...wn.aliases], nIds = extractAssetIdentifiers(nStrs);
    if (hasDisjointIdentifierConflict(candIds, nIds)) continue;
    const inMem = wn.embeddingSpaceId === spaceId && wn.embedding.length === 768 ? cosineSimilarity768(vector, wn.embedding) : -1;
    const cosine = Math.max(pgScores.get(wn.id) ?? -1, inMem);
    const lexOv = hasLexicalOverlap(candCore, candNorms, [wn.canonicalName], nStrs.map(normalizeSurface).filter(Boolean));
    const nHasId = nIds.codes.size > 0 || nIds.nums.size > 0;
    if ((candHasId !== nHasId || Boolean(candIds.subCategory) !== Boolean(nIds.subCategory)) && !lexOv) continue;
    if (cosine >= (lexOv ? 0.72 : 0.86) && cosine > bestSim) {
      bestSim = cosine;
      bestNode = wn;
    }
  }
  return bestNode;
}

function validateAndOrientTriples(params: {
  rawTriples: KgExtractionBatchLlmResult['observedTriples']; workingNodes: ReadonlyMap<string, WorkingCanonicalNode>;
  tempIdToNodeId: ReadonlyMap<string, string>; surfaceToNodeId: ReadonlyMap<string, string>;
  txLocks: GovernanceLockIndex; txOriginalTypeById: ReadonlyMap<string, string>; activeTripleBySemKey: ReadonlyMap<string, TripleRow>;
  relationTypeById: ReadonlyMap<string, RelationTypeRow>; relationTypeByNorm: ReadonlyMap<string, RelationTypeRow>;
  allowedRelIds: ReadonlySet<string>; sliceById: ReadonlyMap<string, SliceRow>;
}) {
  const { txLocks, workingNodes } = params;
  const resolveRef = (ref: string): string | null => {
    const t = (ref || '').trim();
    if (!t) return null;
    for (const c of [params.tempIdToNodeId.get(t), t, params.surfaceToNodeId.get(normalizeSurface(t))]) {
      if (!c) continue;
      const r = txLocks.resolveNodeId(c);
      if (workingNodes.has(r) && !txLocks.deletedNodeIds.has(r)) return r;
    }
    return null;
  };
  const matches = (id: string, node: WorkingCanonicalNode, exp: string) => node.primaryTypeId === exp || (txLocks.lockedNodeTypes.has(id) && params.txOriginalTypeById.get(id) === exp);

  const triples: Array<{ fromNodeId: string; toNodeId: string; relationTypeId: string; sliceIds: string[]; sourceIds: string[]; evidenceNote: string; confidence: number }> = [];
  for (const raw of params.rawTriples) {
    let fromId = resolveRef(raw.fromRef), toId = resolveRef(raw.toRef);
    if (!fromId || !toId) return { unsafeReason: `Stage 03 triple referenced unresolved endpoint(s): ${[!fromId ? raw.fromRef : '', !toId ? raw.toRef : ''].filter(Boolean).join(', ')}.`, triples: [] };
    if (fromId === toId) continue;
    const fn = workingNodes.get(fromId), tn = workingNodes.get(toId);
    if (!fn || !tn) return { unsafeReason: `Stage 03 triple referenced unavailable endpoint node(s): ${fromId}, ${toId}.`, triples: [] };
    const rt = params.relationTypeById.get(raw.relationTypeId.trim()) ?? params.relationTypeByNorm.get(normalizeSurface(raw.relationTypeId));
    if (!rt || !params.allowedRelIds.has(rt.id) || isEdgeSuppressed(txLocks, fromId, rt.id, toId)) continue;

    const fwd = matches(fromId, fn, rt.fromTypeId) && matches(toId, tn, rt.toTypeId);
    const swap = matches(toId, tn, rt.fromTypeId) && matches(fromId, fn, rt.toTypeId);
    if (!fwd && !swap) continue;
    let shouldSwap = !fwd && swap;
    if (fwd && swap && rt.fromTypeId !== rt.toTypeId) {
      const fKey = `${fromId}|${rt.id}|${toId}`, rKey = `${toId}|${rt.id}|${fromId}`;
      const fEx = params.activeTripleBySemKey.has(fKey) || txLocks.lockedEdgeNatures.has(fKey);
      const sEx = params.activeTripleBySemKey.has(rKey) || txLocks.lockedEdgeNatures.has(rKey);
      if (!fEx && sEx) shouldSwap = true;
      else if (fEx === sEx) {
        const ancF = (!txLocks.lockedNodeTypes.has(fromId) && fn.primaryTypeId === rt.fromTypeId) || (!txLocks.lockedNodeTypes.has(toId) && tn.primaryTypeId === rt.toTypeId);
        const ancS = (!txLocks.lockedNodeTypes.has(toId) && tn.primaryTypeId === rt.fromTypeId) || (!txLocks.lockedNodeTypes.has(fromId) && fn.primaryTypeId === rt.toTypeId);
        const exF = fn.primaryTypeId === rt.fromTypeId && tn.primaryTypeId === rt.toTypeId;
        const exS = tn.primaryTypeId === rt.fromTypeId && fn.primaryTypeId === rt.toTypeId;
        shouldSwap = (!ancF && ancS) || (!exF && exS);
      }
    }
    if (shouldSwap) [fromId, toId] = [toId, fromId];
    if (isEdgeSuppressed(txLocks, fromId, rt.id, toId)) continue;
    const validSliceIds = Array.from(new Set(raw.sliceIds.map((s) => s.trim()).filter((s) => params.sliceById.has(s))));
    if (!validSliceIds.length) continue;
    triples.push({
      fromNodeId: fromId, toNodeId: toId, relationTypeId: rt.id, sliceIds: validSliceIds,
      sourceIds: Array.from(new Set(validSliceIds.map((sid) => params.sliceById.get(sid)!.sourceId))),
      evidenceNote: raw.evidenceNote.trim() || `Observed in ${validSliceIds.join(', ')}.`, confidence: clamp(Number.isFinite(raw.confidence) ? raw.confidence : 0.9, 0.1, 1),
    });
  }
  return { unsafeReason: null, triples };
}

function makeKgOutput(
  base: Pick<KgExtractorOutput, 'mode' | 'replyText' | 'actions' | 'skillRunId' | 'workspace'>, pageSummary: string,
  extra?: Partial<KgExtractorOutput>,
): KgExtractorOutput {
  const m = extra?.mentionsInserted ?? 0, t = extra?.observedTriplesInserted ?? 0, nIds = extra?.upsertedNodeIds ?? [];
  return {
    canonicalNodesCreated: 0, canonicalNodesMerged: 0, mentionsInserted: m, insertedMentionCount: m,
    observedTriplesInserted: t, insertedTripleCount: t, canonicalNodeIds: nIds, upsertedNodeIds: nIds, observedTripleIds: [], batchesTotal: 0, batchesSucceeded: 0, batchesFailed: 0,
    partialSuccess: false, mutated: false, retainedBaseline: false, outcomeStatus: 'no_output', warnings: [],
    pageUpdate: { stage: 'studio', summary: pageSummary }, ...extra, ...base,
  };
}

export async function runKgExtractorResolver(rawInput: KgExtractorInput, ctx: SkillExecutionContext): Promise<KgExtractorOutput> {
  const startedAt = new Date();
  const pid = ctx.projectId, projHash = shortHash(pid, 6);
  const skillRunId = `sr-kgx-${projHash}-${Date.now()}-${++skillRunSeq}`;
  const input = KgExtractorInputSchema.parse(rawInput);
  const mode = input.mode ?? 'full', resume = input.resume === true, rawMessageId = input.messageId ?? null;
  let projectExists = false, rawProviderId: string | null = null, usedModelId: string | null = null;
  const logRun = (status: 'succeeded' | 'failed', inputSummary: Record<string, unknown>, outputSummary: Record<string, unknown>, errorMessage?: string) =>
    recordSkillRun(ctx.db, {
      id: skillRunId, projectExists, projectId: pid, skillName: 'kg-extractor-resolver', slot: 'fast_extract', stage: 'ontology', rawMessageId, rawProviderId, modelId: usedModelId,
      status, inputSummary, outputSummary, errorMessage, startedAt,
    });

  try {
    ctx.emitStep?.('Loading focused slices, ontology pool & researcher governance locks…');
    const [project] = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, pid)).limit(1);
    if (!project) throw new ProjectNotFoundError(pid);
    projectExists = true;

    const [allSources, allAnchors, allSlices, poolEntityTypes, poolRelationTypes, allMemberships, rawNodes, rawMentions, deletedMentionNodeRows, rawTriples, rawOverrides] = await Promise.all([
      ctx.db.select().from(schema.sources)
        .where(and(eq(schema.sources.projectId, pid), isNull(schema.sources.deletedAt)))
        .orderBy(asc(schema.sources.sortOrder), asc(schema.sources.id)),
      ctx.db.select({
        id: schema.sourceAnchors.id, projectId: schema.sourceAnchors.projectId, sourceId: schema.sourceAnchors.sourceId,
        anchorKind: schema.sourceAnchors.anchorKind, pageNo: schema.sourceAnchors.pageNo, locator: schema.sourceAnchors.locator,
        startSec: schema.sourceAnchors.startSec, endSec: schema.sourceAnchors.endSec, bboxJson: schema.sourceAnchors.bboxJson,
        speaker: schema.sourceAnchors.speaker, rawText: schema.sourceAnchors.rawText,
        structuredPayloadJson: schema.sourceAnchors.structuredPayloadJson, sortOrder: schema.sourceAnchors.sortOrder,
        createdAt: schema.sourceAnchors.createdAt,
      }).from(schema.sourceAnchors)
        .innerJoin(schema.sources, eq(schema.sourceAnchors.sourceId, schema.sources.id))
        .where(and(eq(schema.sourceAnchors.projectId, pid), isNull(schema.sources.deletedAt)))
        .orderBy(asc(schema.sourceAnchors.sortOrder), asc(schema.sourceAnchors.id)),
      ctx.db.select({
        id: schema.dataSlices.id, projectId: schema.dataSlices.projectId, sourceId: schema.dataSlices.sourceId,
        anchorId: schema.dataSlices.anchorId, method: schema.dataSlices.method, locator: schema.dataSlices.locator,
        headline: schema.dataSlices.headline, summary: schema.dataSlices.summary, fieldsJson: schema.dataSlices.fieldsJson,
        signals: schema.dataSlices.signals, themeIds: schema.dataSlices.themeIds, epistemicBoundary: schema.dataSlices.epistemicBoundary,
        rawQuote: schema.dataSlices.rawQuote, highlightSpan: schema.dataSlices.highlightSpan,
        audioRangeJson: schema.dataSlices.audioRangeJson, videoRangeJson: schema.dataSlices.videoRangeJson,
        regionId: schema.dataSlices.regionId, keyframeId: schema.dataSlices.keyframeId,
        focused: schema.dataSlices.focused, isStagedPreset: schema.dataSlices.isStagedPreset, presetId: schema.dataSlices.presetId,
        embedding: schema.dataSlices.embedding, embeddingSpaceId: schema.dataSlices.embeddingSpaceId,
        sortOrder: schema.dataSlices.sortOrder, createdAt: schema.dataSlices.createdAt, updatedAt: schema.dataSlices.updatedAt,
      }).from(schema.dataSlices)
        .innerJoin(schema.sources, eq(schema.dataSlices.sourceId, schema.sources.id))
        .where(and(eq(schema.dataSlices.projectId, pid), isNull(schema.sources.deletedAt)))
        .orderBy(asc(schema.dataSlices.sortOrder), asc(schema.dataSlices.id)),
      ctx.db.select().from(schema.ontologyEntityTypes).where(eq(schema.ontologyEntityTypes.projectId, pid)).orderBy(asc(schema.ontologyEntityTypes.sortOrder), asc(schema.ontologyEntityTypes.id)),
      ctx.db.select().from(schema.ontologyRelationTypes).where(eq(schema.ontologyRelationTypes.projectId, pid))
        .orderBy(asc(schema.ontologyRelationTypes.sortOrder), asc(schema.ontologyRelationTypes.id)),
      ctx.db.select().from(schema.lensTypeMemberships).where(eq(schema.lensTypeMemberships.projectId, pid)).orderBy(asc(schema.lensTypeMemberships.sortOrder), asc(schema.lensTypeMemberships.id)),
      ctx.db.select().from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, pid)).orderBy(asc(schema.canonicalNodes.createdAt), asc(schema.canonicalNodes.id)),
      ctx.db.select({
        id: schema.entityMentions.id, projectId: schema.entityMentions.projectId, canonicalNodeId: schema.entityMentions.canonicalNodeId,
        canonicalName: schema.entityMentions.canonicalName, entityTypeId: schema.entityMentions.entityTypeId,
        sourceId: schema.entityMentions.sourceId, sliceId: schema.entityMentions.sliceId, anchorId: schema.entityMentions.anchorId,
        segmentId: schema.entityMentions.segmentId, regionId: schema.entityMentions.regionId, locator: schema.entityMentions.locator,
        excerpt: schema.entityMentions.excerpt, confidence: schema.entityMentions.confidence, rationale: schema.entityMentions.rationale,
        status: schema.entityMentions.status, isStagedPreset: schema.entityMentions.isStagedPreset, presetId: schema.entityMentions.presetId,
        createdAt: schema.entityMentions.createdAt, updatedAt: schema.entityMentions.updatedAt,
      }).from(schema.entityMentions)
        .innerJoin(schema.sources, eq(schema.entityMentions.sourceId, schema.sources.id))
        .where(and(eq(schema.entityMentions.projectId, pid), isNull(schema.sources.deletedAt)))
        .orderBy(asc(schema.entityMentions.createdAt), asc(schema.entityMentions.id)),
      ctx.db.selectDistinct({ canonicalNodeId: schema.entityMentions.canonicalNodeId })
        .from(schema.entityMentions)
        .innerJoin(schema.sources, eq(schema.entityMentions.sourceId, schema.sources.id))
        .where(and(eq(schema.entityMentions.projectId, pid), eq(schema.entityMentions.isStagedPreset, false), isNotNull(schema.sources.deletedAt))),
      ctx.db.select().from(schema.relationTriples).where(eq(schema.relationTriples.projectId, pid)).orderBy(asc(schema.relationTriples.createdAt), asc(schema.relationTriples.id)),
      ctx.db.select().from(schema.userGraphOverrides).where(eq(schema.userGraphOverrides.projectId, pid)).orderBy(asc(schema.userGraphOverrides.createdAt), asc(schema.userGraphOverrides.id)),
    ]);

    const includedSources = allSources.filter((s) => !s.isStagedPreset && s.included);
    const includedSourceMap = new Map(includedSources.map((s) => [s.id, s]));
    const anchorById = new Map(allAnchors.map((a) => [a.id, a]));
    const reqSliceFilter = input.sliceIds?.length ? new Set(input.sliceIds) : null;
    const extractedSliceIds = resume ? new Set(rawMentions.filter((m) => !m.isStagedPreset && m.sliceId?.trim()).map((m) => m.sliceId!.trim())) : null;
    const targetSlices = allSlices.filter((sl) => !sl.isStagedPreset && sl.focused && includedSourceMap.has(sl.sourceId) && (!reqSliceFilter || reqSliceFilter.has(sl.id)) && (!extractedSliceIds || !extractedSliceIds.has(sl.id)));

    const entityTypeById = new Map(poolEntityTypes.map((et) => [et.id, et]));
    const relationTypeById = new Map(poolRelationTypes.map((rt) => [rt.id, rt]));
    const entOv = new Map<string, string[]>(), relOv = new Map<string, string[]>();
    for (const m of allMemberships) {
      if (m.memberKind === 'entity' && m.entityTypeId && m.overrideName) entOv.set(m.entityTypeId, [...(entOv.get(m.entityTypeId) ?? []), m.overrideName]);
      if (m.memberKind === 'relation' && m.relationTypeId) {
        const vals = [m.overrideName, m.overrideLabel].filter((v): v is string => Boolean(v));
        if (vals.length) relOv.set(m.relationTypeId, [...(relOv.get(m.relationTypeId) ?? []), ...vals]);
      }
    }
    const entityTypeByNorm = buildEntityOrRelationAliasIndex(poolEntityTypes, (et) => [et.id, et.name, ...(entOv.get(et.id) ?? [])]);
    const relationTypeByNorm = buildEntityOrRelationAliasIndex(poolRelationTypes, (rt) => [rt.id, rt.name, rt.label, ...(relOv.get(rt.id) ?? [])]);

    let targetEntityTypes = poolEntityTypes, targetRelationTypes = poolRelationTypes;
    if (mode === 'incremental') {
      const reqEnt = new Set(input.entityTypeIds ?? []), reqRel = new Set(input.relationTypeIds ?? []);
      targetRelationTypes = poolRelationTypes.filter((rt) => reqRel.has(rt.id));
      const eps = new Set(targetRelationTypes.flatMap((rt) => [rt.fromTypeId, rt.toTypeId]));
      targetEntityTypes = poolEntityTypes.filter((et) => reqEnt.has(et.id) || eps.has(et.id));
    } else {
      if (input.entityTypeIds?.length) {
        const s = new Set(input.entityTypeIds);
        targetEntityTypes = poolEntityTypes.filter((et) => s.has(et.id));
      }
      if (input.relationTypeIds?.length) {
        const s = new Set(input.relationTypeIds);
        targetRelationTypes = poolRelationTypes.filter((rt) => s.has(rt.id));
      }
    }

    const baseInputSummary = { mode, resume, sliceCount: targetSlices.length, entityTypeCount: targetEntityTypes.length, relationTypeCount: targetRelationTypes.length };
    if (!targetSlices.length || (!targetEntityTypes.length && !targetRelationTypes.length)) {
      await logRun('succeeded', baseInputSummary, { skipped: true });
      return makeKgOutput(
        { mode, replyText: 'No focused slices or incremental ontology types required extraction.', actions: [], skillRunId, workspace: await hydrateWorkspaceState(ctx.db, pid) },
        'Knowledge graph already up to date.',
      );
    }
    if (!(await ctx.modelRouter.isSlotConfigured('fast_extract'))) throw new ModelNotConfiguredError('fast_extract');

    const preLocks = buildGovernanceLockIndex({ rawNodes, rawTriples, rawOverrides });
    const rawOriginalTypeById = new Map(rawNodes.map((n) => [n.id, n.primaryTypeId]));
    const reservedDbNodeIds = new Set(rawNodes.map((n) => n.id));
    const activeMentionNodeIds = new Set(rawMentions.filter((m) => !m.isStagedPreset).map((m) => preLocks.resolveNodeId(m.canonicalNodeId)));
    const trashedOnlyNodeIds = new Set<string>();
    for (const r of deletedMentionNodeRows) {
      const rid = preLocks.resolveNodeId(r.canonicalNodeId);
      if (!activeMentionNodeIds.has(rid)) {
        trashedOnlyNodeIds.add(r.canonicalNodeId);
        trashedOnlyNodeIds.add(rid);
      }
    }
    let workingNodes = new Map<string, WorkingCanonicalNode>();
    const missingEmbNodes: WorkingCanonicalNode[] = [];

    for (const row of rawNodes) {
      if (preLocks.resolveNodeId(row.id) !== row.id || preLocks.deletedNodeIds.has(row.id) || trashedOnlyNodeIds.has(row.id)) continue;
      const lockedName = preLocks.lockedNodeNames.get(row.id);
      const aliases = Array.from(new Set(row.aliases ?? []));
      if (lockedName && row.canonicalName !== lockedName && !aliases.includes(row.canonicalName)) aliases.push(row.canonicalName);
      const hasValidEmb = Array.isArray(row.embedding) && row.embedding.length === 768;
      const wn: WorkingCanonicalNode = {
        id: row.id, canonicalName: lockedName ?? row.canonicalName, aliases, primaryTypeId: preLocks.lockedNodeTypes.get(row.id) ?? row.primaryTypeId,
        description: row.description ?? '', existingLayoutX: row.layoutX, existingLayoutY: row.layoutY, embedding: hasValidEmb ? normalizeEmbeddingTo768(row.embedding!) : [],
        embeddingSpaceId: row.embeddingSpaceId, isNew: false, dirtyExisting: false,
      };
      workingNodes.set(wn.id, wn);
      if (!hasValidEmb) missingEmbNodes.push(wn);
    }
    for (const row of rawNodes) {
      const sid = preLocks.resolveNodeId(row.id), surv = sid !== row.id ? workingNodes.get(sid) : undefined;
      if (surv) foldAliases(surv, [row.canonicalName, ...(row.aliases ?? [])], true);
    }

    // Defer missing embedding persistence until first committed batch tx (zero writes on all-rejected KEEP_BASE)
    const pendingEmbUpdates: Array<{ id: string; embedding: number[]; embeddingSpaceId: string }> = [];
    if (missingEmbNodes.length > 0) {
      const backfilled = await computeBatchEmbeddings768(ctx, missingEmbNodes.map((n) => `${n.canonicalName} ${n.aliases.join(' ')} ${n.description}`.trim()));
      missingEmbNodes.forEach((n, i) => {
        n.embedding = backfilled[i]!.vector;
        n.embeddingSpaceId = backfilled[i]!.spaceId;
        pendingEmbUpdates.push({ id: n.id, embedding: n.embedding, embeddingSpaceId: n.embeddingSpaceId });
      });
    }

    let surfaceToNodeId = buildSurfaceIndex(workingNodes.values());
    const sliceById = new Map(targetSlices.map((sl) => [sl.id, sl]));
    const allowedEntityIds = new Set(targetEntityTypes.map((et) => et.id));
    const allowedRelIds = new Set(targetRelationTypes.map((rt) => rt.id));
    const initialHadBaseline = workingNodes.size > 0 || rawTriples.some((t) => t.active && !t.isStagedPreset);
    const validEntityTypeKeys = new Set(targetEntityTypes.flatMap((et) => [et.id, et.name, ...(entOv.get(et.id) ?? [])]).flatMap((k) => [k.trim().toLowerCase(), normalizeSurface(k)]).filter(Boolean));

    const sliceBatches = partitionBalancedKgBatches(targetSlices, { sources: includedSources, anchorsById: anchorById, ...(input.targetBatchSize ? { targetBatchSize: input.targetBatchSize } : {}) });
    const batchQueue = sliceBatches.map((slices, i) => ({ slices, label: `${i + 1}/${sliceBatches.length}` }));
    let batchesTotal = batchQueue.length;
    const batchTimeoutMs = resolveKgBatchTimeoutMs(input.batchTimeoutMs);
    const maxBatchRetries = typeof input.maxBatchRetries === 'number' && Number.isFinite(input.maxBatchRetries) ? clamp(Math.floor(input.maxBatchRetries), 0, 5) : 2;
    const retryBaseDelayMs = typeof input.retryBaseDelayMs === 'number' && Number.isFinite(input.retryBaseDelayMs) ? Math.max(0, Math.floor(input.retryBaseDelayMs)) : 300;
    const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);
    ctx.emitStep?.(`Extracting mentions & observed triples across ${targetSlices.length} focused slice(s) in ${batchesTotal} cross-source batch(es)…`);

    let nodesCreated = 0, nodesMerged = 0, mentionsInserted = 0, triplesInserted = 0;
    let persistedNodeCount = rawNodes.length, mentionSeq = 0, tripleSeq = 0;
    let batchesSucceeded = 0, batchesFailed = 0, unsafeBatchesRejected = 0;
    const upsertedNodeIds = new Set<string>(), observedTripleIds: string[] = [], warnings: string[] = [];
    let lastBatchError: unknown = null;
    const validBatchSliceIds = new Set(targetSlices.map((sl) => sl.id));

    while (batchQueue.length > 0) {
      const { slices: batchSlices, label: batchLabel } = batchQueue.shift()!;
      ctx.emitStep?.(`Processing KG batch ${batchLabel} (${batchSlices.length} cross-source slices)…`);
      const batchPrompt = buildKgBatchPrompt({
        mode, projectTitle: project.title, stage: ctx.stage, batchSlices, allSources, allSlices,
        includedSourceMap, targetEntityTypes, targetRelationTypes, workingNodes, suppressedEdges: preLocks.suppressedSemanticEdges,
      });
      try {
        const gen = await generateBatchWithRetryAndGuard({
          ctx, skillDocBody: skillDoc.body, batchPrompt, batchLabel, batchSlices, mode,
          allSlices, validBatchSliceIds, workingNodes, validEntityTypeKeys, batchTimeoutMs, maxBatchRetries, retryBaseDelayMs,
        });
        if (gen.split) {
          const mid = Math.ceil(batchSlices.length / 2);
          ctx.emitStep?.(`KG batch ${batchLabel} (${batchSlices.length} slices) timed out — splitting adaptively into ${mid} + ${batchSlices.length - mid} slices…`);
          batchQueue.unshift({ slices: batchSlices.slice(0, mid), label: `${batchLabel}.1` }, { slices: batchSlices.slice(mid), label: `${batchLabel}.2` });
          batchesTotal += 1;
          continue;
        }
        const batchRes = gen.res!;
        rawProviderId = batchRes.providerId;
        usedModelId = batchRes.modelId;
        if (gen.unsafeRejected) {
          unsafeBatchesRejected += 1;
          batchesFailed += 1;
          warnings.push(`KG batch ${batchLabel}: rejected entire candidate (${gen.reasons.join(' ')}) and preserved the baseline graph.`);
          continue;
        }

        const batchNodes = new Map(Array.from(workingNodes.entries()).map(([k, v]) => [k, { ...v, aliases: [...v.aliases] }]));
        const batchSurfaces = new Map(surfaceToNodeId), tempIdToNodeId = new Map<string, string>();
        const validCands: Array<{ raw: LlmExtractedMention; etId: string; slice: SliceRow }> = [];
        for (const m of batchRes.data.mentions) {
          const slice = sliceById.get(m.sliceId.trim());
          const et = entityTypeById.get(m.entityTypeId.trim()) ?? entityTypeByNorm.get(normalizeSurface(m.entityTypeId));
          if (slice && et && allowedEntityIds.has(et.id) && (m.canonicalName || m.surfaceName || '').trim()) validCands.push({ raw: m, etId: et.id, slice });
        }

        const embeddings = await computeBatchEmbeddings768(ctx, validCands.map(({ raw }) => `${raw.canonicalName} ${raw.surfaceName} ${raw.aliases.join(' ')} ${raw.description}`.trim()));
        const pgMatchesByIdx = new Map<number, Array<{ id: string; similarity: number }>>();
        if (persistedNodeCount > 0) {
          for (let i = 0; i < validCands.length; i++) {
            const { vector, spaceId } = embeddings[i]!;
            const simExpr = sql<number>`1 - (${cosineDistance(schema.canonicalNodes.embedding, vector)})`;
            const nearest = await ctx.db.select({ id: schema.canonicalNodes.id, similarity: simExpr }).from(schema.canonicalNodes)
              .where(and(eq(schema.canonicalNodes.projectId, pid), eq(schema.canonicalNodes.embeddingSpaceId, spaceId), isNotNull(schema.canonicalNodes.embedding)))
              .orderBy(desc(simExpr)).limit(8);
            pgMatchesByIdx.set(i, nearest.filter((r) => !trashedOnlyNodeIds.has(r.id)).map((r) => ({ id: r.id, similarity: Number(r.similarity) })));
          }
        }

        let bCreated = 0, bMerged = 0;
        const bUpserted = new Set<string>();
        const mentionsToPersist: Array<{ canonicalNodeId: string; slice: SliceRow; excerpt: string; confidence: number; rationale: string }> = [];
        for (let i = 0; i < validCands.length; i++) {
          const { raw, etId, slice } = validCands[i]!, { vector, spaceId } = embeddings[i]!;
          const cStrs = [raw.canonicalName, raw.surfaceName, ...raw.aliases].filter((s) => Boolean(s?.trim()));
          const cNorms = cStrs.map(normalizeSurface).filter(Boolean), cIds = extractAssetIdentifiers(cStrs);
          if (isSuppressedByDeletedNode(preLocks, etId, cStrs, cNorms, cIds, raw.matchedExistingNodeId)) continue;
          let matched = matchMentionCascade({
            raw, resolvedEntityTypeId: etId, candidateStrings: cStrs, candNorms: cNorms, candIds: cIds,
            candCore: normalizeCoreConcept(raw.canonicalName || raw.surfaceName), vector, spaceId,
            pgNearest: pgMatchesByIdx.get(i) ?? [], preLocks, rawOriginalTypeById, workingNodes: batchNodes, surfaceToNodeId: batchSurfaces,
          });
          if (!matched) {
            const name = raw.canonicalName.trim() || raw.surfaceName.trim();
            const baseSlug = `node-${projHash}-${deterministicSlug(name, 'ent')}`;
            let mintedId = baseSlug;
            for (let seq = 2; batchNodes.has(mintedId) || preLocks.deletedNodeIds.has(mintedId) || reservedDbNodeIds.has(mintedId); seq++) mintedId = `${baseSlug}-${seq}`;
            matched = {
              id: mintedId, canonicalName: name, aliases: Array.from(new Set([raw.surfaceName, ...raw.aliases].map((a) => a.trim()).filter((a) => a && a !== name))),
              primaryTypeId: etId, description: raw.description.trim() || `${name} extracted from field slice.`,
              existingLayoutX: null, existingLayoutY: null, embedding: vector, embeddingSpaceId: spaceId, isNew: true, dirtyExisting: false,
            };
            batchNodes.set(matched.id, matched);
            bCreated++;
          } else {
            bMerged++;
            foldAliases(matched, [raw.canonicalName, raw.surfaceName, ...raw.aliases], true);
          }
          bUpserted.add(matched.id);
          for (const s of [matched.canonicalName, ...matched.aliases, ...cStrs]) {
            const ns = normalizeSurface(s);
            if (ns) batchSurfaces.set(ns, matched.id);
          }
          if (raw.mentionTempId.trim()) tempIdToNodeId.set(raw.mentionTempId.trim(), matched.id);
          mentionsToPersist.push({
            canonicalNodeId: matched.id, slice, excerpt: (raw.excerpt.trim() || slice.rawQuote || slice.summary).slice(0, 360),
            confidence: clamp(Number.isFinite(raw.confidence) ? raw.confidence : 0.9, 0.1, 1),
            rationale: raw.rationale.trim() || `Grounded in ${slice.id} (${slice.locator}).`,
          });
        }

        let bMentions = 0, bTriples = 0, txUnsafeReason: string | null = null, committedWrites = false;
        const bTripleIds: string[] = [];

        await ctx.db.transaction(async (tx) => {
          const [freshNodes, freshMentions, freshTriples, freshOverrides] = await Promise.all([
            tx.select().from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, pid)),
            tx.select().from(schema.entityMentions).where(eq(schema.entityMentions.projectId, pid)),
            tx.select().from(schema.relationTriples).where(eq(schema.relationTriples.projectId, pid)),
            tx.select().from(schema.userGraphOverrides).where(eq(schema.userGraphOverrides.projectId, pid)).orderBy(asc(schema.userGraphOverrides.createdAt), asc(schema.userGraphOverrides.id)),
          ]);
          const txLocks = buildGovernanceLockIndex({ rawNodes: freshNodes, rawTriples: freshTriples, rawOverrides: freshOverrides });
          for (const [id, wn] of Array.from(batchNodes.entries())) {
            const rid = txLocks.resolveNodeId(id);
            if (rid !== id || txLocks.deletedNodeIds.has(id) || txLocks.deletedNodeIds.has(rid)) {
              batchNodes.delete(id);
              bUpserted.delete(id);
              continue;
            }
            if (wn.isNew) {
              const ws = [wn.canonicalName, ...wn.aliases];
              if (isSuppressedByDeletedNode(txLocks, wn.primaryTypeId, ws, ws.map(normalizeSurface).filter(Boolean), extractAssetIdentifiers(ws))) {
                batchNodes.delete(id);
                bUpserted.delete(id);
                bCreated = Math.max(0, bCreated - 1);
                continue;
              }
            }
            const lockedName = txLocks.lockedNodeNames.get(id);
            if (lockedName) {
              if (wn.canonicalName !== lockedName && !wn.aliases.includes(wn.canonicalName)) wn.aliases.push(wn.canonicalName);
              wn.canonicalName = lockedName;
            }
            if (txLocks.lockedNodeTypes.has(id)) wn.primaryTypeId = txLocks.lockedNodeTypes.get(id)!;
          }

          const activeTripleByKey = new Map<string, TripleRow>();
          for (const ex of freshTriples) if (ex.active && !ex.isStagedPreset) activeTripleByKey.set(`${txLocks.resolveNodeId(ex.fromNodeId)}|${ex.relationTypeId}|${txLocks.resolveNodeId(ex.toNodeId)}`, ex);
          const validated = validateAndOrientTriples({
            rawTriples: batchRes.data.observedTriples, workingNodes: batchNodes, tempIdToNodeId, surfaceToNodeId: batchSurfaces,
            txLocks, txOriginalTypeById: new Map(freshNodes.map((n) => [n.id, n.primaryTypeId])),
            activeTripleBySemKey: activeTripleByKey, relationTypeById, relationTypeByNorm, allowedRelIds, sliceById,
          });
          if (validated.unsafeReason !== null) {
            txUnsafeReason = validated.unsafeReason;
            return;
          }

          const posById = new Map(computeLayeredGraphLayout(
            Array.from(batchNodes.values()).map((n) => ({
              id: n.id, canonicalName: n.canonicalName, primaryTypeId: n.primaryTypeId, entityTypeName: entityTypeById.get(n.primaryTypeId)?.name,
              existingLayoutX: n.existingLayoutX, existingLayoutY: n.existingLayoutY,
            })),
            [
              ...freshTriples.filter((t) => t.active && !t.isStagedPreset).map((t) => ({
                fromNodeId: txLocks.resolveNodeId(t.fromNodeId), toNodeId: txLocks.resolveNodeId(t.toNodeId), relationTypeId: t.relationTypeId,
              })),
              ...validated.triples.map((t) => ({ fromNodeId: t.fromNodeId, toNodeId: t.toNodeId, relationTypeId: t.relationTypeId })),
            ],
          ).map((p) => [p.id, p]));

          const now = new Date();
          let nodeMutated = false;
          for (const wn of batchNodes.values()) {
            const pos = posById.get(wn.id)!;
            if (wn.isNew) {
              await tx.insert(schema.canonicalNodes).values({
                id: wn.id, projectId: pid, canonicalName: wn.canonicalName, aliases: wn.aliases, primaryTypeId: wn.primaryTypeId,
                description: wn.description, layoutX: pos.layoutX, layoutY: pos.layoutY, mergedIntoId: null,
                embedding: wn.embedding, embeddingSpaceId: wn.embeddingSpaceId, createdAt: now, updatedAt: now,
              });
              wn.existingLayoutX = pos.layoutX;
              wn.existingLayoutY = pos.layoutY;
              nodeMutated = true;
            } else if (wn.dirtyExisting) {
              await tx.update(schema.canonicalNodes).set({ aliases: wn.aliases, updatedAt: now }).where(eq(schema.canonicalNodes.id, wn.id));
              nodeMutated = true;
            }
          }

          const existingMentionKeys = new Set(freshMentions.map((m) => `${txLocks.resolveNodeId(m.canonicalNodeId)}|${m.sliceId ?? ''}|${normalizeSurface(m.excerpt)}`));
          for (const item of mentionsToPersist) {
            const finalId = txLocks.resolveNodeId(item.canonicalNodeId);
            const finalNode = !txLocks.deletedNodeIds.has(finalId) ? batchNodes.get(finalId) : undefined;
            if (!finalNode) continue;
            const dedupKey = `${finalId}|${item.slice.id}|${normalizeSurface(item.excerpt)}`;
            if (existingMentionKeys.has(dedupKey)) continue;
            existingMentionKeys.add(dedupKey);
            const anchor = anchorById.get(item.slice.anchorId);
            const regionId = item.slice.regionId ?? (anchor?.anchorKind === 'image_region' ? item.slice.anchorId : null);
            const ts = new Date(now.getTime() + ++mentionSeq);
            await tx.insert(schema.entityMentions).values({
              id: `mnt-${projHash}-${shortHash(`${dedupKey}-${mentionSeq}`, 8)}`, projectId: pid,
              canonicalNodeId: finalId, canonicalName: finalNode.canonicalName, entityTypeId: finalNode.primaryTypeId,
              sourceId: item.slice.sourceId, sliceId: item.slice.id, anchorId: item.slice.anchorId,
              segmentId: regionId ? null : item.slice.anchorId, regionId, locator: item.slice.locator || anchor?.locator || 'Slice',
              excerpt: item.excerpt, confidence: item.confidence, rationale: item.rationale, status: 'verified', isStagedPreset: false, presetId: null, createdAt: ts, updatedAt: ts,
            });
            bMentions++;
          }

          for (const vt of validated.triples) {
            if (isEdgeSuppressed(txLocks, vt.fromNodeId, vt.relationTypeId, vt.toNodeId)) continue;
            const semKey = `${vt.fromNodeId}|${vt.relationTypeId}|${vt.toNodeId}`, revKey = `${vt.toNodeId}|${vt.relationTypeId}|${vt.fromNodeId}`;
            const hasRevLock = !relationTypeById.get(vt.relationTypeId)?.isSymmetric && txLocks.lockedEdgeNatures.has(revKey);
            const existing = activeTripleByKey.get(semKey) ?? (hasRevLock ? activeTripleByKey.get(revKey) : undefined);
            if (!existing && hasRevLock) continue;
            let tripleId: string;
            if (existing) {
              tripleId = existing.id;
              const mergedSources = Array.from(new Set([...(existing.sourceIds ?? []), ...vt.sourceIds]));
              if (mergedSources.length > (existing.sourceIds ?? []).length) await tx.update(schema.relationTriples).set({ sourceIds: mergedSources, updatedAt: now }).where(eq(schema.relationTriples.id, existing.id));
            } else {
              const lock = txLocks.lockedEdgeNatures.get(semKey);
              const finalNature: EdgeNature = lock?.edgeNature ?? 'observed', finalStatus: VerificationStatus = lock?.status ?? 'verified';
              const ts = new Date(now.getTime() + ++tripleSeq);
              tripleId = `rel-${projHash}-${shortHash(`${semKey}-${tripleSeq}`, 8)}`;
              const row: TripleRow = {
                id: tripleId, projectId: pid, relationTypeId: vt.relationTypeId, fromNodeId: vt.fromNodeId, toNodeId: vt.toNodeId,
                edgeNature: finalNature, status: finalStatus, trustTier: finalNature === 'observed' ? 'routine' : 'high_stakes',
                evidenceNote: vt.evidenceNote, judgmentReason: null, confidence: vt.confidence, sourceIds: vt.sourceIds,
                active: true, origin: 'agent', isStagedPreset: false, presetId: null, createdAt: ts, updatedAt: ts,
              };
              await tx.insert(schema.relationTriples).values(row);
              activeTripleByKey.set(semKey, row);
              bTriples++;
            }
            for (let sIdx = 0; sIdx < vt.sliceIds.length; sIdx++) {
              const sid = vt.sliceIds[sIdx]!;
              await tx.insert(schema.tripleSlices).values({
                id: `ts-${tripleId}-${sid}`, projectId: pid, tripleId, sliceId: sid, sourceId: sliceById.get(sid)!.sourceId, sortOrder: sIdx,
              }).onConflictDoNothing();
            }
            bTripleIds.push(tripleId);
          }

          committedWrites = bMentions > 0 || bTriples > 0 || bCreated > 0 || nodeMutated;
          if (pendingEmbUpdates.length && committedWrites) {
            for (const u of pendingEmbUpdates) await tx.update(schema.canonicalNodes).set({ embedding: u.embedding, embeddingSpaceId: u.embeddingSpaceId }).where(eq(schema.canonicalNodes.id, u.id));
          }
        });

        if (txUnsafeReason !== null) {
          unsafeBatchesRejected += 1;
          batchesFailed += 1;
          warnings.push(`KG batch ${batchLabel}: rejected entire candidate (${txUnsafeReason}) and preserved the ${initialHadBaseline ? 'baseline graph' : 'clean workspace state'}.`);
          continue;
        }
        if (pendingEmbUpdates.length && committedWrites) pendingEmbUpdates.length = 0;
        batchNodes.forEach((wn) => {
          wn.isNew = false;
          wn.dirtyExisting = false;
          reservedDbNodeIds.add(wn.id);
        });
        workingNodes = batchNodes;
        surfaceToNodeId = batchSurfaces;
        persistedNodeCount += bCreated;
        nodesCreated += bCreated;
        nodesMerged += bMerged;
        mentionsInserted += bMentions;
        triplesInserted += bTriples;
        bUpserted.forEach((id) => upsertedNodeIds.add(id));
        observedTripleIds.push(...bTripleIds);
        batchesSucceeded += 1;
      } catch (batchErr) {
        if (batchErr instanceof ModelNotConfiguredError) throw batchErr;
        batchesFailed += 1;
        lastBatchError = batchErr;
        warnings.push(`Batch ${batchLabel} failed (${batchSlices.length} slices): ${batchErr instanceof Error ? batchErr.message : String(batchErr)}`);
      }
    }

    if (batchesSucceeded === 0 && batchesTotal > 0 && lastBatchError !== null) throw lastBatchError;
    const allFailedKeepBase = batchesSucceeded === 0 && batchesTotal > 0;
    const partialSuccess = !allFailedKeepBase && batchesSucceeded > 0 && batchesFailed > 0;
    const didMutate = !allFailedKeepBase && (nodesCreated > 0 || nodesMerged > 0 || mentionsInserted > 0 || triplesInserted > 0);
    const retainedBaseline = allFailedKeepBase ? initialHadBaseline : !didMutate && initialHadBaseline;
    const outcomeStatus = didMutate ? 'created_or_updated' : initialHadBaseline ? 'retained_base' : 'no_output';
    const counts = allFailedKeepBase
      ? { canonicalNodesCreated: 0, canonicalNodesMerged: 0, mentionsInserted: 0, observedTriplesInserted: 0 }
      : { canonicalNodesCreated: nodesCreated, canonicalNodesMerged: nodesMerged, mentionsInserted, observedTriplesInserted: triplesInserted };

    await logRun('succeeded', { ...baseInputSummary, batchesTotal }, {
      ...counts, batchesTotal, batchesSucceeded, batchesFailed, unsafeBatchesRejected,
      partialSuccess, mutated: didMutate, retainedBaseline, outcomeStatus, ...(warnings.length ? { warnings } : {}),
    });
    const partialNote = partialSuccess ? ` (${batchesSucceeded}/${batchesTotal} batches succeeded; ${batchesFailed} batch(es) skipped with warnings)` : '';
    const pageSummary = sanitizeResearcherSurfaceText(
      allFailedKeepBase
        ? initialHadBaseline ? `Retained existing baseline knowledge graph without writing ungrounded updates (0/${batchesTotal} batch(es) applied).` : `No grounded knowledge graph entities or relations were saved (0/${batchesTotal} batch(es) applied).`
        : didMutate ? `Extracted ${mentionsInserted} grounded mention(s), ${nodesCreated} new node(s) (${nodesMerged} co-referenced), and ${triplesInserted} observed link(s)${partialNote}.`
          : retainedBaseline ? `Retained existing baseline knowledge graph with no net graph changes${partialNote}.` : `No grounded knowledge graph entities or relations were saved${partialNote}.`,
    );
    return makeKgOutput(
      { mode, replyText: pageSummary, actions: STUDIO_ACTION, skillRunId, workspace: await hydrateWorkspaceState(ctx.db, pid) },
      pageSummary,
      {
        ...counts, upsertedNodeIds: allFailedKeepBase ? [] : Array.from(upsertedNodeIds),
        observedTripleIds: allFailedKeepBase ? [] : Array.from(new Set(observedTripleIds)),
        batchesTotal, batchesSucceeded, batchesFailed, partialSuccess, mutated: didMutate, retainedBaseline, outcomeStatus, warnings,
      },
    );
  } catch (err) {
    await logRun('failed', { mode, entityTypeIds: rawInput?.entityTypeIds ?? null, relationTypeIds: rawInput?.relationTypeIds ?? null }, {}, err instanceof Error ? err.message : String(err)).catch(() => undefined);
    throw err;
  }
}

export const kgExtractorResolverSkill: SkillModule<KgExtractorInput, KgExtractorOutput> = {
  name: 'kg-extractor-resolver', slot: 'fast_extract', skillMdPath: SKILL_MD_PATH, inputSchema: KgExtractorInputSchema, outputSchema: KgExtractorOutputSchema, run: runKgExtractorResolver,
};
export const skill = kgExtractorResolverSkill;
export default kgExtractorResolverSkill;
