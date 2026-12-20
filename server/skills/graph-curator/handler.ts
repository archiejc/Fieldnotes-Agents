import { and, asc, eq, inArray } from 'drizzle-orm';
import type { UserGraphOverrideRecord } from '../../../src/domain/apiTypes';
import type { CanonicalNodeMeta, EdgeNature, RelationTriple, VerificationStatus } from '../../../src/domain/data';
import { deriveKnowledgeGraph, isMentionInFocusedSlice, type StudioState } from '../../../src/domain/workspace';
import * as schema from '../../db/schema';
import { hydrateWorkspaceState, ProjectNotFoundError, recordUserGraphOverride } from '../../db/workspaceHydrator';
import { resolveSkillMarkdownPath } from '../../runtimePaths';
import {
  buildEntityOrRelationAliasIndex,
  bumpProjectUiState,
  deterministicSlug,
  normalizeTextKey,
  recordSkillRun,
  shortHash,
  type DbOrTx,
} from '../shared';
import { loadSkillMarkdown, ModelNotConfiguredError, type SkillExecutionContext, type SkillModule } from '../types';
import {
  GraphCuratorInputSchema,
  GraphCuratorOutputSchema,
  GraphGovernanceLlmSchema,
  type GraphCuratorInput,
  type GraphCuratorOutput,
  type LlmGovernanceOperation,
} from './schema';

export const SKILL_MD_PATH = resolveSkillMarkdownPath('graph-curator', import.meta.url);
const normalizeBare = normalizeTextKey;
let skillRunSeq = 0;

function normalizeKey(raw: string): string {
  return (raw || '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff#-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function containsBoundedAlnumPhrase(haystack: string, rawNeedle: string): boolean {
  const needle = rawNeedle.trim();
  if (!needle) return false;
  const startsAlnum = /^[A-Za-z0-9]/.test(needle);
  const endsAlnum = /[A-Za-z0-9]$/.test(needle);
  if (!startsAlnum && !endsAlnum) return haystack.includes(needle);
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`${startsAlnum ? '(?<![A-Za-z0-9])' : ''}${escaped}${endsAlnum ? '(?![A-Za-z0-9])' : ''}`, 'i').test(haystack);
}

function formatRelationUpperName(raw: string): string {
  const trimmed = raw.normalize('NFKC').trim();
  const asciiUpper = trimmed.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 36);
  if (asciiUpper.length >= 2 && !/[^\x00-\x7f]/.test(trimmed)) return asciiUpper;
  const digest = shortHash(trimmed.toLowerCase(), 6).toUpperCase();
  return asciiUpper ? `${asciiUpper}_${digest}` : `REL_${digest}`;
}

// --- Bilingual Deictic Phrase Detection ---

const EN_DEICTIC_MARKERS = new Set(['this', 'that', 'selected', 'current', 'currently', 'active', 'highlighted', 'focused']);
const EN_NODE_VOCAB = new Set([
  ...EN_DEICTIC_MARKERS, 'the', 'a', 'an', 'target', 'graph', 'canonical', 'node', 'entity', 'item', 'vertex', 'element',
]);
const EN_EDGE_VOCAB = new Set([
  ...EN_DEICTIC_MARKERS, 'the', 'a', 'an', 'target', 'amber', 'dashed', 'solid', 'dotted', 'tentative', 'provisional',
  'unconfirmed', 'weak', 'speculative', 'causal', 'cause', 'epistemic', 'observed', 'verified', 'suggested', 'graph',
  'edge', 'link', 'relation', 'relationship', 'connection', 'arrow', 'line', 'lead', 'hypothesis', 'tension',
  'contradiction', 'conflict', 'claim',
]);
const ZH_DEICTIC_RE = /(当前|目前|现在|选中|所选|已选|高亮|这|那|该|此)/;
const ZH_NODE_STRIP_RE = /(当前|目前|现在|选中|所选|已选|高亮|激活|目标|这|那|该|此|个|名|项|条|的|图谱|画布|中|里|上|节点|实体|对象|元素|\s)/g;
const ZH_EDGE_STRIP_RE = /(当前|目前|现在|选中|所选|已选|高亮|激活|目标|这|那|该|此|条|根|个|段|项|的|图谱|画布|中|里|上|琥珀色|黄色|牵强|存疑|待考|待验证|未确认|实线|虚线|因果|机制|观测|事实|假设|猜想|张力|冲突|矛盾|线索|边|连线|连接|关系|箭头|链路|\s)/g;

const SELECTOR_STOP_WORDS = new Set([
  ...EN_EDGE_VOCAB, ...EN_NODE_VOCAB,
  'confirm', 'verify', 'adjudicate', 'adopt', 'approve', 'uphold', 'ratify', 'accept', 'promote', 'solidify',
  'reject', 'dismiss', 'overrule', 'veto', 'drop', 'delete', 'remove', 'mark', 'set', 'change', 'please', 'kindly',
  'help', 'can', 'could', 'would', 'will', 'may', 'you', 'now', 'then', 'just', 'also', 'only', 'still', 'between',
  'from', 'into', 'with', 'and', 'for', 'under', 'using', 'based', 'lens', 'conflicting', 'hypotheses', 'tensions',
  'conflicts', 'contradictions', 'edges', 'links', 'relations', 'relationships', 'triples', 'connections', 'pending',
  'facts', 'fact', 'leads', 'claims', 'our', 'their', 'your', 'its', 'some', 'any', 'every', 'each', 'all', 'both',
  'go', 'ahead', 'let', 'make', 'sure', 'really', 'simply', 'merely', 'actually', 'maybe', 'probably', 'already',
  'here', 'there', 'onto', 'about', 'around', 'through', 'within', 'without', 'shown', 'visible', 'studio',
  'ontology', 'canvas', 'workspace', 'overview', 'panel', 'card', 'view', 'should', 'might', 'must', 'does', 'did',
  'has', 'have', 'had', 'was', 'were', 'been', 'being', 'are', 'not', 'after', 'before', 'until', 'unless', 'once',
  'well', 'lock', 'locked', 'unlock', 'override', 'overrides', 'govern', 'governance', 'retype', 'reclassify',
  'rename', 'merge', 'add', 'create', 'update', 'modify', 'apply', 'preserve', 'audit', 'balanced',
]);
const GENERIC_NODE_STOP_WORDS = new Set([
  ...EN_EDGE_VOCAB, ...EN_NODE_VOCAB, 'main', 'power', 'system', 'unit', 'line', 'zone', 'site', 'data', 'report', 'audit',
]);

function isDeicticPhrase(ref: string, maxTokens: number, vocab: ReadonlySet<string>, zhStrip: RegExp): boolean {
  const trimmed = (ref || '').trim();
  if (!trimmed || /\d/.test(trimmed)) return false;
  const norm = normalizeBare(trimmed);
  if (!norm) return false;
  if (/[\u4e00-\u9fff]/.test(norm)) return ZH_DEICTIC_RE.test(norm) && norm.replace(zhStrip, '').trim().length === 0;
  const tokens = norm.split(' ').filter(Boolean);
  return tokens.length > 0 && tokens.length <= maxTokens && tokens.some((t) => EN_DEICTIC_MARKERS.has(t)) && tokens.every((t) => vocab.has(t));
}

export const isDeicticNodePhrase = (ref: string): boolean => isDeicticPhrase(ref, 6, EN_NODE_VOCAB, ZH_NODE_STRIP_RE);
export const isDeicticEdgePhrase = (ref: string): boolean => isDeicticPhrase(ref, 7, EN_EDGE_VOCAB, ZH_EDGE_STRIP_RE);

// --- Node & Edge Disambiguation ---

type NodeLookupOutcome = { kind: 'found'; node: CanonicalNodeMeta } | { kind: 'ambiguous'; candidates: CanonicalNodeMeta[] } | { kind: 'not_found' };
type EdgeLookupOutcome = { kind: 'found'; edge: RelationTriple } | { kind: 'ambiguous'; candidates: RelationTriple[] } | { kind: 'not_found' };

function pickSelectedOrAmbiguous<T extends { id: string }>(candidates: T[], selectedId: string | null): { kind: 'found'; item: T } | { kind: 'ambiguous'; candidates: T[] } {
  if (candidates.length === 1) return { kind: 'found', item: candidates[0]! };
  const sel = selectedId ? candidates.find((c) => c.id === selectedId) : undefined;
  return sel ? { kind: 'found', item: sel } : { kind: 'ambiguous', candidates };
}

const toNodeOutcome = (res: { kind: 'found'; item: CanonicalNodeMeta } | { kind: 'ambiguous'; candidates: CanonicalNodeMeta[] }): NodeLookupOutcome =>
  res.kind === 'found' ? { kind: 'found', node: res.item } : res;
const toEdgeOutcome = (res: { kind: 'found'; item: RelationTriple } | { kind: 'ambiguous'; candidates: RelationTriple[] }): EdgeLookupOutcome =>
  res.kind === 'found' ? { kind: 'found', edge: res.item } : res;

function resolveSurvivingNode(ref: string | null | undefined, nodes: ReadonlyArray<CanonicalNodeMeta>, selectedId: string | null): NodeLookupOutcome {
  const trimmed = (ref ?? '').trim();
  if (!trimmed || isDeicticNodePhrase(trimmed)) {
    const sel = selectedId ? nodes.find((n) => n.id === selectedId) : undefined;
    return sel ? { kind: 'found', node: sel } : { kind: 'not_found' };
  }
  const exactId = nodes.find((n) => n.id === trimmed || n.id.toLowerCase() === trimmed.toLowerCase());
  if (exactId) return { kind: 'found', node: exactId };

  const normBare = normalizeBare(trimmed);
  const normKey = normalizeKey(trimmed);
  const exactNames = nodes.filter((n) => normalizeBare(n.canonicalName) === normBare || normalizeKey(n.canonicalName) === normKey);
  if (exactNames.length) return toNodeOutcome(pickSelectedOrAmbiguous(exactNames, selectedId));

  const aliasMatches = nodes.filter((n) => (n.aliases ?? []).some((a) => normalizeBare(a) === normBare || normalizeKey(a) === normKey));
  if (aliasMatches.length) return toNodeOutcome(pickSelectedOrAmbiguous(aliasMatches, selectedId));

  if (normBare.length >= 2) {
    const subMatches = nodes.filter((n) => [n.canonicalName, ...(n.aliases ?? [])].map(normalizeBare)
      .some((s) => containsBoundedAlnumPhrase(s, normBare) || (s.length >= 3 && containsBoundedAlnumPhrase(normBare, s))));
    if (subMatches.length) return toNodeOutcome(pickSelectedOrAmbiguous(subMatches, selectedId));
  }
  return { kind: 'not_found' };
}

function stripDestinationAndLensClauses(raw: string): string {
  return (raw || '')
    .replace(/\b(?:switch(?:ing)?|change)\s+(?:to\s+)?(?:the\s+)?[^\n,.!?]{1,36}\s+lens(?:\s+(?:and|,|then))?/gi, ' ')
    .replace(/\b(?:in|under|on)\s+(?:the\s+)?[^\n,.!?]{1,36}\s+lens\b(?:\s*,)?/gi, ' ')
    .replace(/\s+\b(?:as|to|into)\s+(?:an?\s+)?(?:observed|confirmed|verified|fact|solid|solidified|tension|conflict|contradiction|hypothesis|pending|dashed|rejected|dismissed|suggested)\b[\s\S]*$/i, '')
    .replace(/\s+\b(?:using|with|via|citing|backed\s+by|based\s+on)\b[\s\S]*$/i, '')
    .replace(/\s*(?:(?:为|成|标为|设为|标记为|升格为|采信为|确认为)\s*(?:已确认(?:的)?\s*|已核实(?:的)?\s*|已验证(?:的)?\s*)?(?:实线|事实|观察事实|已确认|已核实|已验证|张力|冲突|矛盾|假设|待核|虚线|驳回)[\s\S]*|(?:已核实|已确认|已验证)(?:(?:的)?\s*(?:实线|事实|观察事实|状态))?(?:\s*[（(]?(?:基于|引用|根据|结合|使用)[^\n。！？]*)?[\s。.!！]*)$/, '')
    .replace(/\s*[（(]?(?:基于|引用|根据|结合|使用)[^\n。！？]*$/, '')
    .trim();
}

function resolveGovernedEdge(params: {
  targetEdgeRef: string | null; fromNodeRef: string | null; toNodeRef: string | null; relationTypeRef: string | null;
  prompt: string; relations: ReadonlyArray<RelationTriple>; nodes: ReadonlyArray<CanonicalNodeMeta>;
  relationTypes?: ReadonlyArray<{ id: string; name: string; label?: string | null }>;
  slices?: ReadonlyArray<{ id: string; headline?: string | null; summary?: string | null; rawQuote?: string | null; locator?: string | null }>;
  relationTypeLookup: (ref: string) => string | null; selectedGraphItemId: string | null;
  isMultiOperationBatch?: boolean; operationKind?: 'delete_edge' | 'set_edge_nature';
}): EdgeLookupOutcome {
  const { targetEdgeRef, fromNodeRef, toNodeRef, relationTypeRef, prompt, relations, nodes, selectedGraphItemId, isMultiOperationBatch = false, operationKind } = params;
  const trimmedEdgeRef = (targetEdgeRef ?? '').trim();
  const strippedPrompt = stripDestinationAndLensClauses(prompt);
  const hasExplicitOpSelector = Boolean(trimmedEdgeRef || fromNodeRef?.trim() || toNodeRef?.trim() || relationTypeRef?.trim());
  const selectorCue = (isMultiOperationBatch && hasExplicitOpSelector
    ? [trimmedEdgeRef, fromNodeRef?.trim() ?? '', toNodeRef?.trim() ?? '', relationTypeRef?.trim() ?? '']
    : [trimmedEdgeRef && !isDeicticEdgePhrase(trimmedEdgeRef) ? trimmedEdgeRef : '', strippedPrompt]
  ).filter(Boolean).join(' ').trim();
  const cueLower = selectorCue.toLowerCase();

  const explicitEdgeIds = Array.from(selectorCue.matchAll(/(?:^|[^A-Za-z0-9])((?:REL|TR)-\d+)(?![A-Za-z0-9])/gi)).map((m) => m[1]!.toUpperCase());
  const asksTension = /(?:tension|contradict(?:ion)?|conflict(?:ing)?|张力|冲突|矛盾)/i.test(cueLower);
  const asksHyp = /(?:causal|cause|hypothesis|hypotheses|假设|因果|机制|猜想)/i.test(cueLower);
  const asksDashed = /(?:dashed|pending|unconfirmed|suggested|provisional|tentative|虚线|待核|待考|未确认)/i.test(cueLower);
  const requiredTokens = Array.from(new Set((cueLower.match(/(?:#?[a-z0-9][a-z0-9_-]{1,}|[a-z]{3,})/g) ?? []).filter((tok) => {
    const bare = tok.replace(/^#/, '');
    return !SELECTOR_STOP_WORDS.has(tok) && !SELECTOR_STOP_WORDS.has(bare) && !/^(?:rel|tr)-\d+$/i.test(bare) && (/\d/.test(bare) || bare.length >= 3);
  })));

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const relTypeById = new Map((params.relationTypes ?? []).map((rt) => [rt.id, rt]));
  const sliceById = new Map((params.slices ?? []).map((sl) => [sl.id, sl]));

  const matchesConstraints = (edge: RelationTriple): boolean => {
    if (explicitEdgeIds.length > 0 && !explicitEdgeIds.includes(edge.id.toUpperCase())) return false;
    if (asksTension && !asksHyp && edge.edgeNature !== 'tension') return false;
    if (asksHyp && !asksTension && edge.edgeNature !== 'hypothesis') return false;
    if (asksDashed && edge.edgeNature !== 'hypothesis' && edge.edgeNature !== 'tension' && edge.status !== 'suggested') return false;
    if (requiredTokens.length > 0) {
      const fn = nodeById.get(edge.fromNodeId), tn = nodeById.get(edge.toNodeId), rt = relTypeById.get(edge.relationTypeId);
      const sliceText = (edge.sliceIds ?? []).map((sid) => sliceById.get(sid)).filter(Boolean)
        .map((sl) => `${sl!.id} ${sl!.headline ?? ''} ${sl!.summary ?? ''} ${sl!.rawQuote ?? ''} ${sl!.locator ?? ''}`).join(' ');
      const searchable = [
        edge.id, edge.evidenceNote, edge.relationTypeId, rt?.name ?? '', rt?.label ?? '',
        fn?.canonicalName ?? '', ...(fn?.aliases ?? []), fn?.description ?? '',
        tn?.canonicalName ?? '', ...(tn?.aliases ?? []), tn?.description ?? '', sliceText,
      ].join(' ').normalize('NFKC').toLowerCase();
      if (requiredTokens.some((tok) => !containsBoundedAlnumPhrase(searchable, tok))) return false;
    }
    return true;
  };

  const isPureDeicticDismiss = (edge: RelationTriple): boolean =>
    operationKind === 'delete_edge' && !isMultiOperationBatch && selectedGraphItemId === edge.id &&
    !/(?:^|[^A-Za-z0-9])(?:REL|TR)-\d+(?![A-Za-z0-9])/i.test(strippedPrompt) &&
    explicitEdgeIds.every((id) => Boolean(selectedGraphItemId && id === selectedGraphItemId.toUpperCase())) &&
    requiredTokens.length === 0 && !fromNodeRef?.trim() && !toNodeRef?.trim() && !relationTypeRef?.trim() &&
    /\b(?:this|that|selected|current|highlighted|active)\b|这[条根段个]|那[条根段个]|当前|选中|所选/i.test(strippedPrompt) &&
    (edge.status === 'suggested' || edge.edgeNature !== 'observed');

  const finalize = (cands: ReadonlyArray<RelationTriple>): EdgeLookupOutcome | null => {
    const filtered = cands.filter(matchesConstraints);
    return filtered.length ? toEdgeOutcome(pickSelectedOrAmbiguous(filtered, selectedGraphItemId)) : null;
  };

  // 1. Exact edge ID match
  if (trimmedEdgeRef && !isDeicticEdgePhrase(trimmedEdgeRef)) {
    const exact = relations.find((r) => r.id === trimmedEdgeRef || r.id.toLowerCase() === trimmedEdgeRef.toLowerCase());
    if (exact) return matchesConstraints(exact) || isPureDeicticDismiss(exact) ? { kind: 'found', edge: exact } : { kind: 'not_found' };
    if (/^(?:REL|TR)-\d+$/i.test(trimmedEdgeRef)) return { kind: 'not_found' };
  }
  if (explicitEdgeIds.length > 0 && !relations.some((r) => explicitEdgeIds.includes(r.id.toUpperCase()))) return { kind: 'not_found' };

  // 2. Deictic selectedGraphItemId match
  if ((!trimmedEdgeRef || isDeicticEdgePhrase(trimmedEdgeRef)) && selectedGraphItemId && !fromNodeRef && !toNodeRef) {
    const sel = relations.find((r) => r.id === selectedGraphItemId);
    if (sel && (matchesConstraints(sel) || isPureDeicticDismiss(sel))) return { kind: 'found', edge: sel };
  }

  // 3. Match by endpoints + optional relationType
  const fromOut = fromNodeRef?.trim() ? resolveSurvivingNode(fromNodeRef, nodes, selectedGraphItemId) : null;
  const toOut = toNodeRef?.trim() ? resolveSurvivingNode(toNodeRef, nodes, selectedGraphItemId) : null;
  if (fromOut?.kind === 'ambiguous' || toOut?.kind === 'ambiguous') return { kind: 'not_found' };
  const fromId = fromOut?.kind === 'found' ? fromOut.node.id : null;
  const toId = toOut?.kind === 'found' ? toOut.node.id : null;
  const relTypeId = relationTypeRef ? params.relationTypeLookup(relationTypeRef) : null;
  if (relationTypeRef?.trim() && !relTypeId) return { kind: 'not_found' };

  if (fromId || toId || relTypeId) {
    let cands = relations.filter((r) => {
      if (fromId && toId) {
        if (!((r.fromNodeId === fromId && r.toNodeId === toId) || (r.fromNodeId === toId && r.toNodeId === fromId))) return false;
      } else if (fromId && r.fromNodeId !== fromId && r.toNodeId !== fromId) return false;
      else if (toId && r.fromNodeId !== toId && r.toNodeId !== toId) return false;
      return !relTypeId || r.relationTypeId === relTypeId;
    });
    if (cands.length > 1 && fromId && toId) {
      const directed = cands.filter((r) => r.fromNodeId === fromId && r.toNodeId === toId);
      if (directed.length > 0) cands = directed;
    }
    return finalize(cands) ?? { kind: 'not_found' };
  }

  const lookupByNodeCue = (cueText: string): EdgeLookupOutcome | null => {
    const normCue = cueText.normalize('NFKC').trim().toLowerCase();
    if (!normCue) return null;
    const exactIds = new Set<string>(), tokenIds = new Set<string>();
    for (const node of nodes) {
      let exact = false, token = false;
      for (const raw of [node.canonicalName, ...(node.aliases ?? [])]) {
        const lower = raw.normalize('NFKC').trim().toLowerCase();
        if (lower.length < 3) continue;
        if (containsBoundedAlnumPhrase(normCue, lower)) { exact = true; break; }
        if (lower.split(/[^a-z0-9\u4e00-\u9fff]+/).filter((t) => t.length >= 4).some((t) => !GENERIC_NODE_STOP_WORDS.has(t) && containsBoundedAlnumPhrase(normCue, t))) token = true;
      }
      if (exact) exactIds.add(node.id);
      else if (token) tokenIds.add(node.id);
    }
    const ids = exactIds.size > 0 ? exactIds : tokenIds;
    if (ids.size === 0) return null;
    let incident = relations.filter((r) => ids.has(r.fromNodeId) || ids.has(r.toNodeId));
    if (ids.size >= 2) {
      const between = incident.filter((r) => ids.has(r.fromNodeId) && ids.has(r.toNodeId));
      if (between.length > 0) incident = between;
    }
    return finalize(incident);
  };

  if (trimmedEdgeRef && !isDeicticEdgePhrase(trimmedEdgeRef)) {
    const direct = lookupByNodeCue(trimmedEdgeRef);
    if (direct) return direct;
  }

  const qualifierMatch = asksHyp && !asksTension
    ? finalize(relations.filter((r) => r.edgeNature === 'hypothesis'))
    : asksTension && !asksHyp
      ? finalize(relations.filter((r) => r.edgeNature === 'tension'))
      : asksDashed
        ? finalize(relations.filter((r) => r.edgeNature === 'hypothesis' || r.edgeNature === 'tension' || r.status === 'suggested'))
        : null;
  if (qualifierMatch?.kind === 'found') return qualifierMatch;

  const promptMatch = lookupByNodeCue(isMultiOperationBatch && hasExplicitOpSelector ? selectorCue : strippedPrompt || prompt);
  if (promptMatch?.kind === 'found') return promptMatch;
  return qualifierMatch ?? promptMatch ?? { kind: 'not_found' };
}

// --- Merge Chain Helpers ---

function wouldMergeCreateCycle(absorbedId: string, survivorId: string, mergedIntoMap: ReadonlyMap<string, string | null>): boolean {
  if (absorbedId === survivorId) return true;
  let curr: string | null = survivorId;
  const visited = new Set<string>();
  while (curr) {
    if (curr === absorbedId || visited.has(curr)) return true;
    visited.add(curr);
    curr = mergedIntoMap.get(curr) ?? null;
  }
  return false;
}

function chaseRootSurvivorId(startId: string, mergedIntoMap: ReadonlyMap<string, string | null>): string {
  let curr = startId;
  const visited = new Set<string>([curr]);
  while (true) {
    const next = mergedIntoMap.get(curr) ?? null;
    if (!next || visited.has(next)) break;
    visited.add(next);
    curr = next;
  }
  return curr;
}

// --- Action Types & Validation ---

type EntityTypeRow = typeof schema.ontologyEntityTypes.$inferSelect;
type RelationTypeRow = typeof schema.ontologyRelationTypes.$inferSelect;
type RawNodeRow = typeof schema.canonicalNodes.$inferSelect;
type LensRow = typeof schema.ontologyLenses.$inferSelect;
type RelationTypeForGovernance = Pick<RelationTypeRow, 'id' | 'name' | 'label' | 'fromTypeId' | 'toTypeId' | 'isSymmetric'>;

type ValidatedAction =
  | { kind: 'merge_node'; absorbedId: string; survivorId: string; finalSurvivorName: string; mergedAliases: string[]; survivorTypeId: string; reason: string }
  | { kind: 'rename_node'; targetNodeId: string; newName: string; updatedAliases: string[]; reason: string }
  | { kind: 'retype_node'; targetNodeId: string; newEntityTypeId: string; newEntityTypeName: string; reason: string }
  | { kind: 'delete_node'; targetNodeId: string; targetNodeName: string; reason: string }
  | { kind: 'delete_edge'; targetEdgeId: string; fromNodeId: string; relationTypeId: string; toNodeId: string; reason: string }
  | { kind: 'set_edge_nature'; targetEdgeId: string; fromNodeId: string; relationTypeId: string; toNodeId: string; edgeNature: EdgeNature; status: VerificationStatus; evidenceNote: string | null; judgmentReason: string | null; reason: string }
  | { kind: 'add_edge'; targetEdgeId: string; fromNodeId: string; toNodeId: string; relationTypeId: string; mintNewRelationType: RelationTypeForGovernance | null; edgeNature: EdgeNature; status: VerificationStatus; evidenceNote: string; sliceIds: string[]; sourceIds: string[]; reason: string };

const formatAmbiguousNodes = (cands: CanonicalNodeMeta[]) => cands.map((c) => `"${c.canonicalName}" [${c.id}]`).join(', ');
const formatAmbiguousEdges = (cands: RelationTriple[]) => cands.map((e) => `[${e.id}] ${e.fromNodeId} -> ${e.toNodeId}`).join(', ');

function validateGovernanceOps(params: {
  compiledOps: LlmGovernanceOperation[];
  prompt: string;
  projHash: string;
  hydrated: StudioState;
  allRawNodes: RawNodeRow[];
  poolEntityTypes: EntityTypeRow[];
  poolRelationTypes: RelationTypeRow[];
  survivingNodesMap: Map<string, CanonicalNodeMeta>;
  selectedItemId: string | null;
  resolveEntityType: (ref: string | null | undefined) => EntityTypeRow | null;
  resolveRelationType: (ref: string | null | undefined) => RelationTypeRow | null;
}): { actions: ValidatedAction[]; mergedIntoChain: Map<string, string | null>; sliceSourceMap: Map<string, string>; clarification: string | null } {
  const { compiledOps, prompt, projHash, hydrated, allRawNodes, survivingNodesMap, selectedItemId } = params;
  const mergedIntoChain = new Map<string, string | null>(allRawNodes.map((n) => [n.id, n.mergedIntoId ?? null]));
  const rawNodeById = new Map(allRawNodes.map((n) => [n.id, n]));
  const includedSourceIds = new Set(hydrated.sources.filter((s) => s.included).map((s) => s.id));
  const focusedSliceIds = new Set(hydrated.slices.filter((sl) => sl.focused && includedSourceIds.has(sl.sourceId)).map((sl) => sl.id));
  const sliceSourceMap = new Map(hydrated.slices.map((sl) => [sl.id, sl.sourceId]));
  const sliceFocusByAnchor = new Map(hydrated.slices.map((sl) => [sl.anchorId, sl.focused]));
  const sliceFocusById = new Map(hydrated.slices.map((sl) => [sl.id, sl.focused]));
  const sliceIdByAnchor = new Map(hydrated.slices.map((sl) => [sl.anchorId, sl.id]));
  const getSurviving = () => Array.from(survivingNodesMap.values());
  const actions: ValidatedAction[] = [];
  const plannedRelTypes = new Map<string, RelationTypeForGovernance>();
  const queuedAbsorbed = new Set<string>();
  const fail = (clarification: string) => ({ actions: [], mergedIntoChain, sliceSourceMap, clarification });

  for (const op of compiledOps) {
    const reason = (op.reason || prompt || 'Researcher graph governance').trim();
    if (op.operationKind === 'merge_nodes' || op.operationKind === 'merge_node') {
      const rawSurvRef = op.survivorNodeRef ?? null;
      const rawAbsList = Array.from(new Set([...(op.absorbedNodeRefs ?? []), ...(op.targetNodeRef ? [op.targetNodeRef] : [])].map((r) => (r ?? '').trim()).filter(Boolean)));
      if (!rawSurvRef || rawAbsList.length === 0) return fail('Please specify both the surviving target node and the duplicate node(s) to merge into it.');

      const rawSurvRow = !isDeicticNodePhrase(rawSurvRef) ? rawNodeById.get(rawSurvRef.trim()) : undefined;
      let survivorCandidateId: string;
      if (rawSurvRow) {
        survivorCandidateId = rawSurvRow.id;
      } else {
        const survOut = resolveSurvivingNode(rawSurvRef, getSurviving(), selectedItemId);
        if (survOut.kind === 'ambiguous') return fail(`Ambiguous merge target "${rawSurvRef}": matches ${formatAmbiguousNodes(survOut.candidates)}.`);
        if (survOut.kind === 'not_found') return fail(`Could not find merge target node "${rawSurvRef}".`);
        survivorCandidateId = survOut.node.id;
      }

      const mergedInOp = new Set<string>(), mergedSurfaces = new Set<string>();
      for (const absRef of rawAbsList) {
        const rawAbsRow = !isDeicticNodePhrase(absRef) ? rawNodeById.get(absRef.trim()) : undefined;
        let absorbedMeta: CanonicalNodeMeta;
        if (rawAbsRow) {
          if (mergedInOp.has(rawAbsRow.id) || queuedAbsorbed.has(rawAbsRow.id)) continue;
          const ex = survivingNodesMap.get(rawAbsRow.id);
          absorbedMeta = ex ? { ...ex, aliases: [...(ex.aliases ?? [])] } : { id: rawAbsRow.id, canonicalName: rawAbsRow.canonicalName, primaryTypeId: rawAbsRow.primaryTypeId, aliases: [...(rawAbsRow.aliases ?? [])], layoutX: rawAbsRow.layoutX, layoutY: rawAbsRow.layoutY };
        } else {
          const absOut = resolveSurvivingNode(absRef, getSurviving(), selectedItemId);
          if (absOut.kind === 'ambiguous') return fail(`Ambiguous source node "${absRef}": matches ${formatAmbiguousNodes(absOut.candidates)}.`);
          if (absOut.kind === 'not_found') return fail(`Could not find node "${absRef}" to merge.`);
          absorbedMeta = { ...absOut.node, aliases: [...(absOut.node.aliases ?? [])] };
        }

        const rootId = chaseRootSurvivorId(survivorCandidateId, mergedIntoChain);
        const viaJustMerged = mergedInOp.size > 0 && (absorbedMeta.id === survivorCandidateId || absorbedMeta.id === rootId) &&
          (mergedSurfaces.has(normalizeBare(absRef)) || mergedSurfaces.has(normalizeKey(absRef)) || rawAbsList.length > 1);
        if (viaJustMerged) continue;

        if (absorbedMeta.id === survivorCandidateId) {
          if (rawAbsList.length === 1 && mergedInOp.size === 0) return fail(`Cannot merge node "${absorbedMeta.canonicalName}" [${absorbedMeta.id}] into itself.`);
          continue;
        }
        if (wouldMergeCreateCycle(absorbedMeta.id, survivorCandidateId, mergedIntoChain)) {
          const candName = survivingNodesMap.get(survivorCandidateId)?.canonicalName ?? rawNodeById.get(survivorCandidateId)?.canonicalName ?? survivorCandidateId;
          return fail(`Cycle guard: merging "${absorbedMeta.canonicalName}" [${absorbedMeta.id}] into "${candName}" [${survivorCandidateId}] would create a merge cycle.`);
        }
        if (absorbedMeta.id === rootId) {
          if (rawAbsList.length === 1 && mergedInOp.size === 0) return fail(`Cannot merge node "${absorbedMeta.canonicalName}" [${absorbedMeta.id}] into itself.`);
          continue;
        }
        if (queuedAbsorbed.has(absorbedMeta.id)) continue;
        queuedAbsorbed.add(absorbedMeta.id);
        mergedInOp.add(absorbedMeta.id);
        for (const s of [absorbedMeta.id, absorbedMeta.canonicalName, ...(absorbedMeta.aliases ?? [])]) {
          const nb = normalizeBare(s), nk = normalizeKey(s);
          if (nb) mergedSurfaces.add(nb);
          if (nk) mergedSurfaces.add(nk);
        }
        survivingNodesMap.delete(absorbedMeta.id);
        let survMeta = survivingNodesMap.get(rootId);
        if (!survMeta) {
          const rawRoot = rawNodeById.get(rootId)!;
          survMeta = { id: rawRoot.id, canonicalName: rawRoot.canonicalName, primaryTypeId: rawRoot.primaryTypeId, aliases: [...(rawRoot.aliases ?? [])], layoutX: rawRoot.layoutX, layoutY: rawRoot.layoutY };
          survivingNodesMap.set(rootId, survMeta);
        }
        mergedIntoChain.set(absorbedMeta.id, rootId);
        const finalName = op.newName?.trim() || survMeta.canonicalName;
        const aliasSet = new Set<string>([...(survMeta.aliases ?? []), absorbedMeta.canonicalName, ...(absorbedMeta.aliases ?? []), ...(finalName !== survMeta.canonicalName ? [survMeta.canonicalName] : [])]);
        aliasSet.delete(finalName);
        const mergedAliases = Array.from(aliasSet).filter(Boolean);
        survMeta.canonicalName = finalName;
        survMeta.aliases = [...mergedAliases];
        actions.push({ kind: 'merge_node', absorbedId: absorbedMeta.id, survivorId: rootId, finalSurvivorName: finalName, mergedAliases, survivorTypeId: survMeta.primaryTypeId, reason });
      }
    } else if (op.operationKind === 'rename_node' || op.operationKind === 'retype_node' || op.operationKind === 'delete_node') {
      const nextName = op.operationKind === 'rename_node' ? (op.newName ?? '').trim() : '';
      if (op.operationKind === 'rename_node' && !nextName) return fail('Please provide a non-empty new name for the node.');
      const verb = op.operationKind === 'rename_node' ? 'rename' : op.operationKind === 'retype_node' ? 'reclassify' : 'remove';
      const nodeOut = resolveSurvivingNode(op.targetNodeRef, getSurviving(), selectedItemId);
      if (nodeOut.kind === 'ambiguous') return fail(`Ambiguous node "${op.targetNodeRef}": matches ${formatAmbiguousNodes(nodeOut.candidates)}.`);
      if (nodeOut.kind === 'not_found') return fail(`Could not find node "${op.targetNodeRef ?? 'selected'}" to ${verb}.`);
      const target = nodeOut.node;
      if (op.operationKind === 'rename_node') {
        const aliasSet = new Set<string>(target.aliases ?? []);
        if (target.canonicalName !== nextName) aliasSet.add(target.canonicalName);
        aliasSet.delete(nextName);
        const updatedAliases = Array.from(aliasSet).filter(Boolean);
        target.canonicalName = nextName;
        target.aliases = [...updatedAliases];
        actions.push({ kind: 'rename_node', targetNodeId: target.id, newName: nextName, updatedAliases, reason });
      } else if (op.operationKind === 'retype_node') {
        const et = params.resolveEntityType(op.newEntityTypeRef);
        if (!et) return fail(`Entity type "${op.newEntityTypeRef ?? ''}" does not exist in the ontology pool. Available types: ${params.poolEntityTypes.map((e) => e.name).join(', ')}.`);
        target.primaryTypeId = et.id;
        actions.push({ kind: 'retype_node', targetNodeId: target.id, newEntityTypeId: et.id, newEntityTypeName: et.name, reason });
      } else {
        survivingNodesMap.delete(target.id);
        actions.push({ kind: 'delete_node', targetNodeId: target.id, targetNodeName: target.canonicalName, reason });
      }
    } else if (op.operationKind === 'delete_edge' || op.operationKind === 'set_edge_nature') {
      const edgeOut = resolveGovernedEdge({
        targetEdgeRef: op.targetEdgeRef, fromNodeRef: op.fromNodeRef, toNodeRef: op.toNodeRef, relationTypeRef: op.relationTypeRef,
        prompt, relations: hydrated.relations, nodes: getSurviving(), relationTypes: params.poolRelationTypes, slices: hydrated.slices,
        relationTypeLookup: (ref) => params.resolveRelationType(ref)?.id ?? null, selectedGraphItemId: selectedItemId,
        isMultiOperationBatch: compiledOps.length > 1, operationKind: op.operationKind,
      });
      const verb = op.operationKind === 'delete_edge' ? 'remove' : 'update';
      if (edgeOut.kind === 'ambiguous') return fail(`Multiple edges match (${formatAmbiguousEdges(edgeOut.candidates)}). Please specify which edge to ${verb}.`);
      if (edgeOut.kind === 'not_found') return fail(`Could not locate the target relation to ${verb}.`);
      if (op.operationKind === 'delete_edge') {
        actions.push({ kind: 'delete_edge', targetEdgeId: edgeOut.edge.id, fromNodeId: edgeOut.edge.fromNodeId, relationTypeId: edgeOut.edge.relationTypeId, toNodeId: edgeOut.edge.toNodeId, reason });
      } else {
        const edgeNature: EdgeNature = op.edgeNature ?? 'observed';
        actions.push({
          kind: 'set_edge_nature', targetEdgeId: edgeOut.edge.id, fromNodeId: edgeOut.edge.fromNodeId,
          relationTypeId: edgeOut.edge.relationTypeId, toNodeId: edgeOut.edge.toNodeId, edgeNature,
          status: edgeNature === 'observed' ? 'verified' : 'suggested',
          evidenceNote: op.evidenceNote?.trim() || null, judgmentReason: op.judgmentReason?.trim() || null, reason,
        });
      }
    } else if (op.operationKind === 'add_edge') {
      const currentNodes = getSurviving();
      const fromOut = resolveSurvivingNode(op.fromNodeRef, currentNodes, selectedItemId);
      const toOut = resolveSurvivingNode(op.toNodeRef, currentNodes, selectedItemId);
      if (fromOut.kind === 'ambiguous') return fail(`Ambiguous source node "${op.fromNodeRef}": matches ${formatAmbiguousNodes(fromOut.candidates)}.`);
      if (toOut.kind === 'ambiguous') return fail(`Ambiguous target node "${op.toNodeRef}": matches ${formatAmbiguousNodes(toOut.candidates)}.`);
      if (fromOut.kind === 'not_found' || toOut.kind === 'not_found') return fail(`Could not resolve both endpoint nodes ("${op.fromNodeRef ?? '?'}" -> "${op.toNodeRef ?? '?'}") for adding a relation.`);
      if (fromOut.node.id === toOut.node.id) return fail(`Cannot add a self-loop relation on "${fromOut.node.canonicalName}".`);
      const relRef = op.relationTypeRef?.trim();
      if (!relRef) return fail('Please specify the relation type to connect the two entities.');

      let relationType: RelationTypeForGovernance | null = params.resolveRelationType(relRef);
      let mintNewRelationType: RelationTypeForGovernance | null = null;
      if (!relationType) {
        const upperName = formatRelationUpperName(relRef);
        const mintedId = `rt-${projHash}-${deterministicSlug(upperName, 'user-rt')}`;
        relationType = plannedRelTypes.get(mintedId) ?? null;
        if ((relationType && relationType.name !== upperName) || params.poolRelationTypes.some((t) => t.id === mintedId)) {
          return fail(`Please choose a distinct name for relation "${relRef}".`);
        }
        if (!relationType) {
          relationType = {
            id: mintedId, name: upperName,
            label: Array.from(relRef.toLowerCase().replace(/_/g, ' ')).slice(0, 24).join('') || 'relates to',
            fromTypeId: fromOut.node.primaryTypeId, toTypeId: toOut.node.primaryTypeId, isSymmetric: false,
          };
          plannedRelTypes.set(mintedId, relationType);
          mintNewRelationType = relationType;
        }
      }
      const ft = fromOut.node.primaryTypeId, tt = toOut.node.primaryTypeId;
      if (!(relationType.fromTypeId === ft && relationType.toTypeId === tt) && !(relationType.isSymmetric && relationType.fromTypeId === tt && relationType.toTypeId === ft)) {
        return fail(`The relation "${relationType.label}" does not connect these entity types. Which relation should connect them?`);
      }

      const citedFocused = (op.sliceIds ?? []).map((s) => s.trim()).filter((s) => focusedSliceIds.has(s));
      if (op.sliceIds?.length && citedFocused.length === 0) {
        return fail('Which focused evidence slice supports this relation? The cited slices are unavailable in the current focus.');
      }
      const endpointMentions = hydrated.mentions.filter((m) =>
        (m.canonicalNodeId === fromOut.node.id || m.canonicalNodeId === toOut.node.id) &&
        m.status !== 'rejected' && isMentionInFocusedSlice(m, includedSourceIds, sliceFocusByAnchor, sliceFocusById),
      );
      const endpointSlices = new Set<string>();
      for (const m of endpointMentions) {
        const anchorId = m.anchorId ?? m.segmentId ?? m.regionId;
        const sid = m.sliceId && sliceSourceMap.has(m.sliceId) ? m.sliceId : anchorId ? sliceIdByAnchor.get(anchorId) : undefined;
        if (sid && focusedSliceIds.has(sid)) endpointSlices.add(sid);
      }
      const finalSliceIds = citedFocused.length > 0 ? Array.from(new Set(citedFocused)) : Array.from(endpointSlices).slice(0, 3);
      const finalSourceIds = Array.from(new Set(finalSliceIds.map((sid) => sliceSourceMap.get(sid)).filter((s): s is string => Boolean(s))));
      if (finalSourceIds.length === 0) finalSourceIds.push(...new Set(endpointMentions.map((m) => m.sourceId)));
      if (finalSourceIds.length === 0) return fail('Which focused evidence slice supports this relation?');

      const edgeNature: EdgeNature = op.edgeNature ?? 'observed';
      actions.push({
        kind: 'add_edge',
        targetEdgeId: `REL-USER-${projHash}-${shortHash(`${fromOut.node.id}|${relationType.id}|${toOut.node.id}|${Date.now()}`, 6).toUpperCase()}`,
        fromNodeId: fromOut.node.id, toNodeId: toOut.node.id, relationTypeId: relationType.id, mintNewRelationType,
        edgeNature, status: edgeNature === 'observed' ? 'verified' : 'suggested',
        evidenceNote: op.evidenceNote?.trim() || `Researcher-curated relation: ${fromOut.node.canonicalName} -> ${toOut.node.canonicalName}.`,
        sliceIds: finalSliceIds, sourceIds: finalSourceIds, reason,
      });
    }
  }
  return { actions, mergedIntoChain, sliceSourceMap, clarification: null };
}

// --- Transaction Persistence Helpers ---

async function writeOverrideForAction(tx: DbOrTx, projectId: string, act: ValidatedAction): Promise<UserGraphOverrideRecord> {
  if (act.kind === 'merge_node') {
    return recordUserGraphOverride(tx as Parameters<typeof recordUserGraphOverride>[0], {
      projectId, overrideKind: 'merge_node', targetNodeId: act.absorbedId, mergedIntoNodeId: act.survivorId,
      payload: { aliases: act.mergedAliases, ...(act.finalSurvivorName ? { newName: act.finalSurvivorName } : {}) }, reason: act.reason,
    });
  }
  if (act.kind === 'rename_node') {
    return recordUserGraphOverride(tx as Parameters<typeof recordUserGraphOverride>[0], {
      projectId, overrideKind: 'rename_node', targetNodeId: act.targetNodeId, payload: { newName: act.newName, aliases: act.updatedAliases }, reason: act.reason,
    });
  }
  if (act.kind === 'retype_node') {
    return recordUserGraphOverride(tx as Parameters<typeof recordUserGraphOverride>[0], {
      projectId, overrideKind: 'retype_node', targetNodeId: act.targetNodeId, payload: { newEntityTypeId: act.newEntityTypeId }, reason: act.reason,
    });
  }
  if (act.kind === 'delete_node') {
    return recordUserGraphOverride(tx as Parameters<typeof recordUserGraphOverride>[0], {
      projectId, overrideKind: 'delete_node', targetNodeId: act.targetNodeId, reason: act.reason,
    });
  }
  if (act.kind === 'delete_edge') {
    return recordUserGraphOverride(tx as Parameters<typeof recordUserGraphOverride>[0], {
      projectId, overrideKind: 'delete_edge', targetEdgeId: act.targetEdgeId, fromNodeId: act.fromNodeId,
      relationTypeId: act.relationTypeId, toNodeId: act.toNodeId, reason: act.reason,
    });
  }
  if (act.kind === 'set_edge_nature') {
    return recordUserGraphOverride(tx as Parameters<typeof recordUserGraphOverride>[0], {
      projectId, overrideKind: 'set_edge_nature', targetEdgeId: act.targetEdgeId, fromNodeId: act.fromNodeId,
      relationTypeId: act.relationTypeId, toNodeId: act.toNodeId,
      payload: { edgeNature: act.edgeNature, status: act.status, ...(act.evidenceNote ? { evidenceNote: act.evidenceNote } : {}), ...(act.judgmentReason ? { judgmentReason: act.judgmentReason } : {}) },
      reason: act.reason,
    });
  }
  return recordUserGraphOverride(tx as Parameters<typeof recordUserGraphOverride>[0], {
    projectId, overrideKind: 'add_edge', targetEdgeId: act.targetEdgeId, fromNodeId: act.fromNodeId,
    relationTypeId: act.relationTypeId, toNodeId: act.toNodeId,
    payload: { edgeNature: act.edgeNature, status: act.status, evidenceNote: act.evidenceNote, sliceIds: act.sliceIds, sourceIds: act.sourceIds, confidence: 1.0 },
    reason: act.reason,
  });
}

async function ensureLensMembership(tx: DbOrTx, projectId: string, projHash: string, activeLens: LensRow | null, memberKind: 'entity' | 'relation', typeId: string): Promise<void> {
  if (!activeLens) return;
  if (memberKind === 'relation') {
    const [rt] = await tx.select().from(schema.ontologyRelationTypes).where(eq(schema.ontologyRelationTypes.id, typeId)).limit(1);
    if (rt) {
      await ensureLensMembership(tx, projectId, projHash, activeLens, 'entity', rt.fromTypeId);
      await ensureLensMembership(tx, projectId, projHash, activeLens, 'entity', rt.toTypeId);
    }
  }
  const typeCol = memberKind === 'entity' ? schema.lensTypeMemberships.entityTypeId : schema.lensTypeMemberships.relationTypeId;
  const existing = await tx.select({ id: schema.lensTypeMemberships.id }).from(schema.lensTypeMemberships)
    .where(and(eq(schema.lensTypeMemberships.lensId, activeLens.id), eq(schema.lensTypeMemberships.memberKind, memberKind), eq(typeCol, typeId))).limit(1);
  if (existing.length > 0) return;
  await tx.insert(schema.lensTypeMemberships).values({
    id: `ltm-${projHash}-${activeLens.slug}-${memberKind === 'entity' ? 'ent' : 'rel'}-${shortHash(`${typeId}-${Date.now()}`, 6)}`,
    projectId, lensId: activeLens.id, memberKind,
    entityTypeId: memberKind === 'entity' ? typeId : null,
    relationTypeId: memberKind === 'relation' ? typeId : null,
    overrideName: null, overrideLabel: null, overrideDescription: null, overrideExamples: null, sortOrder: 99,
  });
}

async function verifySuggestedEndpointMentions(tx: DbOrTx, projectId: string, nodeIds: string[], now: Date): Promise<void> {
  await tx.update(schema.entityMentions).set({ status: 'verified', updatedAt: now })
    .where(and(eq(schema.entityMentions.projectId, projectId), inArray(schema.entityMentions.canonicalNodeId, nodeIds), eq(schema.entityMentions.status, 'suggested')));
}

async function applyActionToBaseGraph(params: {
  tx: DbOrTx; projectId: string; projHash: string; act: ValidatedAction; now: Date;
  activeLens: LensRow | null; mergedIntoChain: ReadonlyMap<string, string | null>;
  survivingNodesMap: ReadonlyMap<string, CanonicalNodeMeta>; sliceSourceMap: ReadonlyMap<string, string>;
  selectedItemId: string | null;
}): Promise<string | null | undefined> {
  const { tx, projectId, projHash, act, now, activeLens, selectedItemId } = params;

  if (act.kind === 'merge_node') {
    const txNodes = await tx.select({
      id: schema.canonicalNodes.id, canonicalName: schema.canonicalNodes.canonicalName,
      aliases: schema.canonicalNodes.aliases, primaryTypeId: schema.canonicalNodes.primaryTypeId, mergedIntoId: schema.canonicalNodes.mergedIntoId,
    }).from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, projectId));
    const txChain = new Map<string, string | null>(txNodes.map((n) => [n.id, n.mergedIntoId ?? params.mergedIntoChain.get(n.id) ?? null]));
    const rootId = chaseRootSurvivorId(act.survivorId, txChain);
    const rootRow = txNodes.find((n) => n.id === rootId);
    const rootName = rootId === act.survivorId ? act.finalSurvivorName : rootRow?.canonicalName ?? act.finalSurvivorName;
    const rootType = rootRow?.primaryTypeId ?? act.survivorTypeId;
    const groupNodes = txNodes.filter((n) => chaseRootSurvivorId(n.id, txChain) === rootId);
    const fullAliases = new Set<string>(act.mergedAliases);
    for (const gn of groupNodes) {
      if (gn.id !== rootId && gn.canonicalName) fullAliases.add(gn.canonicalName);
      for (const a of gn.aliases ?? []) if (a) fullAliases.add(a);
    }
    fullAliases.delete(rootName);

    // Never DELETE absorbed canonical_nodes row (merged_into_id set by recordUserGraphOverride)
    await tx.update(schema.canonicalNodes).set({ canonicalName: rootName, aliases: Array.from(fullAliases).filter(Boolean), updatedAt: now }).where(eq(schema.canonicalNodes.id, rootId));
    if (groupNodes.length > 0) {
      await tx.update(schema.entityMentions).set({ canonicalNodeId: rootId, canonicalName: rootName, entityTypeId: rootType, updatedAt: now })
        .where(and(eq(schema.entityMentions.projectId, projectId), inArray(schema.entityMentions.canonicalNodeId, groupNodes.map((g) => g.id))));
    }
    const activeTriples = await tx.select().from(schema.relationTriples).where(and(eq(schema.relationTriples.projectId, projectId), eq(schema.relationTriples.active, true)));
    for (const t of activeTriples) {
      const nf = chaseRootSurvivorId(t.fromNodeId, txChain), nt = chaseRootSurvivorId(t.toNodeId, txChain);
      if (nf === nt) await tx.update(schema.relationTriples).set({ active: false, updatedAt: now }).where(eq(schema.relationTriples.id, t.id));
      else if (nf !== t.fromNodeId || nt !== t.toNodeId) await tx.update(schema.relationTriples).set({ fromNodeId: nf, toNodeId: nt, updatedAt: now }).where(eq(schema.relationTriples.id, t.id));
    }
    // Deduplicate parallel active non-staged triples after endpoint rewrite
    const rewritten = await tx.select().from(schema.relationTriples).where(and(eq(schema.relationTriples.projectId, projectId), eq(schema.relationTriples.active, true), eq(schema.relationTriples.isStagedPreset, false)));
    const groups = new Map<string, typeof rewritten>();
    for (const t of rewritten) { const k = `${t.fromNodeId}|${t.relationTypeId}|${t.toNodeId}`; groups.set(k, [...(groups.get(k) ?? []), t]); }
    for (const g of groups.values()) {
      if (g.length <= 1) continue;
      g.sort((a, b) => ((b.origin === 'user' ? 100 : 0) + (b.status === 'verified' ? 10 : 0) + b.confidence) - ((a.origin === 'user' ? 100 : 0) + (a.status === 'verified' ? 10 : 0) + a.confidence));
      const [winner, ...losers] = g;
      await tx.update(schema.relationTriples).set({ sourceIds: Array.from(new Set(g.flatMap((x) => x.sourceIds ?? []))), updatedAt: now }).where(eq(schema.relationTriples.id, winner!.id));
      for (const loser of losers) {
        const loserSlices = await tx.select().from(schema.tripleSlices).where(eq(schema.tripleSlices.tripleId, loser.id));
        for (const ls of loserSlices) {
          await tx.insert(schema.tripleSlices).values({ id: `ts-${winner!.id}-${ls.sliceId}`, projectId, tripleId: winner!.id, sliceId: ls.sliceId, sourceId: ls.sourceId, sortOrder: ls.sortOrder }).onConflictDoNothing();
        }
        await tx.update(schema.relationTriples).set({ active: false, updatedAt: now }).where(eq(schema.relationTriples.id, loser.id));
      }
    }
    return rootId;
  }
  if (act.kind === 'rename_node') {
    await tx.update(schema.canonicalNodes).set({ canonicalName: act.newName, aliases: act.updatedAliases, updatedAt: now }).where(eq(schema.canonicalNodes.id, act.targetNodeId));
    await tx.update(schema.entityMentions).set({ canonicalName: act.newName, updatedAt: now }).where(and(eq(schema.entityMentions.projectId, projectId), eq(schema.entityMentions.canonicalNodeId, act.targetNodeId)));
    return act.targetNodeId;
  }
  if (act.kind === 'retype_node') {
    await ensureLensMembership(tx, projectId, projHash, activeLens, 'entity', act.newEntityTypeId);
    await tx.update(schema.canonicalNodes).set({ primaryTypeId: act.newEntityTypeId, updatedAt: now }).where(eq(schema.canonicalNodes.id, act.targetNodeId));
    await tx.update(schema.entityMentions).set({ entityTypeId: act.newEntityTypeId, updatedAt: now }).where(and(eq(schema.entityMentions.projectId, projectId), eq(schema.entityMentions.canonicalNodeId, act.targetNodeId)));
    return act.targetNodeId;
  }
  if (act.kind === 'delete_node') {
    for (const col of [schema.relationTriples.fromNodeId, schema.relationTriples.toNodeId]) {
      await tx.update(schema.relationTriples).set({ active: false, status: 'rejected', updatedAt: now }).where(and(eq(schema.relationTriples.projectId, projectId), eq(col, act.targetNodeId)));
    }
    return selectedItemId === act.targetNodeId ? null : undefined;
  }
  if (act.kind === 'delete_edge') {
    await tx.update(schema.relationTriples).set({ active: false, status: 'rejected', updatedAt: now }).where(eq(schema.relationTriples.id, act.targetEdgeId));
    return selectedItemId === act.targetEdgeId ? null : undefined;
  }
  if (act.kind === 'set_edge_nature') {
    await tx.update(schema.relationTriples).set({
      edgeNature: act.edgeNature, status: act.status, trustTier: act.edgeNature === 'observed' ? 'routine' : 'high_stakes',
      ...(act.evidenceNote ? { evidenceNote: act.evidenceNote } : {}), ...(act.judgmentReason ? { judgmentReason: act.judgmentReason } : {}), updatedAt: now,
    }).where(eq(schema.relationTriples.id, act.targetEdgeId));
    if (act.edgeNature === 'observed') await verifySuggestedEndpointMentions(tx, projectId, [act.fromNodeId, act.toNodeId], now);
    return act.targetEdgeId;
  }
  const fromMeta = params.survivingNodesMap.get(act.fromNodeId), toMeta = params.survivingNodesMap.get(act.toNodeId);
  if (fromMeta) await ensureLensMembership(tx, projectId, projHash, activeLens, 'entity', fromMeta.primaryTypeId);
  if (toMeta) await ensureLensMembership(tx, projectId, projHash, activeLens, 'entity', toMeta.primaryTypeId);
  await ensureLensMembership(tx, projectId, projHash, activeLens, 'relation', act.relationTypeId);
  await tx.insert(schema.relationTriples).values({
    id: act.targetEdgeId, projectId, relationTypeId: act.relationTypeId, fromNodeId: act.fromNodeId, toNodeId: act.toNodeId,
    edgeNature: act.edgeNature, status: act.status, trustTier: act.edgeNature === 'observed' ? 'routine' : 'high_stakes',
    evidenceNote: act.evidenceNote, judgmentReason: null, confidence: 1.0, sourceIds: act.sourceIds,
    active: true, origin: 'user', isStagedPreset: false, presetId: null, createdAt: now, updatedAt: now,
  });
  for (let i = 0; i < act.sliceIds.length; i++) {
    const sid = act.sliceIds[i]!, srcId = params.sliceSourceMap.get(sid) ?? act.sourceIds[0];
    if (srcId) await tx.insert(schema.tripleSlices).values({ id: `ts-${act.targetEdgeId}-${sid}`, projectId, tripleId: act.targetEdgeId, sliceId: sid, sourceId: srcId, sortOrder: i }).onConflictDoNothing();
  }
  if (act.edgeNature === 'observed') await verifySuggestedEndpointMentions(tx, projectId, [act.fromNodeId, act.toNodeId], now);
  return act.targetEdgeId;
}

// --- Main Entry Point ---

export async function runGraphCurator(rawInput: GraphCuratorInput, ctx: SkillExecutionContext): Promise<GraphCuratorOutput> {
  const startedAt = new Date();
  const projHash = shortHash(ctx.projectId, 6);
  const skillRunId = `sr-cur-${projHash}-${Date.now()}-${++skillRunSeq}`;
  const input = GraphCuratorInputSchema.parse(rawInput);
  const prompt = (input.prompt ?? '').trim();
  const rawMessageId = input.messageId ?? null;
  let projectExists = false;
  let rawProviderId: string | null = null;
  let usedModelId: string | null = null;

  try {
    ctx.emitStep?.('Loading governed Stage 03 knowledge graph & ontology pool…');
    const [project] = await ctx.db.select().from(schema.projects).where(eq(schema.projects.id, ctx.projectId)).limit(1);
    if (!project) throw new ProjectNotFoundError(ctx.projectId);
    projectExists = true;
    if (!(await ctx.modelRouter.isSlotConfigured('fast_extract'))) throw new ModelNotConfiguredError('fast_extract');

    const hydrated: StudioState = await hydrateWorkspaceState(ctx.db, ctx.projectId);
    const selectedItemId = input.selectedGraphItemId !== undefined ? input.selectedGraphItemId : hydrated.selectedGraphItemId;
    const pid = ctx.projectId;
    const [allRawNodes, poolEntityTypes, poolRelationTypes, allLenses, allMemberships] = await Promise.all([
      ctx.db.select().from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, pid)).orderBy(asc(schema.canonicalNodes.createdAt), asc(schema.canonicalNodes.id)),
      ctx.db.select().from(schema.ontologyEntityTypes).where(eq(schema.ontologyEntityTypes.projectId, pid)).orderBy(asc(schema.ontologyEntityTypes.sortOrder), asc(schema.ontologyEntityTypes.id)),
      ctx.db.select().from(schema.ontologyRelationTypes).where(eq(schema.ontologyRelationTypes.projectId, pid)).orderBy(asc(schema.ontologyRelationTypes.sortOrder), asc(schema.ontologyRelationTypes.id)),
      ctx.db.select().from(schema.ontologyLenses).where(eq(schema.ontologyLenses.projectId, pid)).orderBy(asc(schema.ontologyLenses.sortOrder), asc(schema.ontologyLenses.id)),
      ctx.db.select().from(schema.lensTypeMemberships).where(eq(schema.lensTypeMemberships.projectId, pid)).orderBy(asc(schema.lensTypeMemberships.sortOrder), asc(schema.lensTypeMemberships.id)),
    ]);

    const entKeys = new Map<string, string[]>(), relKeys = new Map<string, string[]>();
    const pushKey = (map: Map<string, string[]>, id: string, ...vals: Array<string | null | undefined>) => {
      const cleaned = vals.filter((v): v is string => Boolean(v));
      if (cleaned.length) map.set(id, [...(map.get(id) ?? []), ...cleaned]);
    };
    for (const lens of hydrated.lenses ?? []) {
      for (const et of lens.entityTypes) pushKey(entKeys, et.id, et.name);
      for (const rt of lens.relationTypes) pushKey(relKeys, rt.id, rt.name, rt.label);
    }
    for (const m of allMemberships) {
      if (m.memberKind === 'entity' && m.entityTypeId) pushKey(entKeys, m.entityTypeId, m.overrideName);
      if (m.memberKind === 'relation' && m.relationTypeId) pushKey(relKeys, m.relationTypeId, m.overrideName, m.overrideLabel);
    }
    const entityAliasMap = buildEntityOrRelationAliasIndex(poolEntityTypes, (et) => [et.id, et.name, ...(entKeys.get(et.id) ?? [])]);
    const relAliasMap = buildEntityOrRelationAliasIndex(poolRelationTypes, (rt) => [rt.id, rt.name, rt.label, ...(relKeys.get(rt.id) ?? [])]);
    const resolveEntityType = (ref: string | null | undefined) => {
      const t = (ref ?? '').trim();
      return t ? entityAliasMap.get(t.toLowerCase()) ?? entityAliasMap.get(normalizeBare(t)) ?? poolEntityTypes.find((et) => normalizeBare(et.name).includes(normalizeBare(t))) ?? null : null;
    };
    const resolveRelationType = (ref: string | null | undefined) => {
      const t = (ref ?? '').trim();
      return t ? relAliasMap.get(t.toLowerCase()) ?? relAliasMap.get(normalizeBare(t)) ?? null : null;
    };

    const survivingNodesMap = new Map<string, CanonicalNodeMeta>((hydrated.canonicalNodes ?? []).map((cn) => [cn.id, { ...cn, aliases: [...(cn.aliases ?? [])] }]));
    for (const gn of deriveKnowledgeGraph(hydrated, true).nodes) {
      if (!survivingNodesMap.has(gn.id)) {
        survivingNodesMap.set(gn.id, { id: gn.id, canonicalName: gn.name, primaryTypeId: gn.entityTypeId, aliases: gn.aliases ? [...gn.aliases] : [], layoutX: gn.layoutX ?? 470, layoutY: gn.layoutY ?? 250 });
      }
    }
    const survivingNodes = Array.from(survivingNodesMap.values());

    let compiledOps: LlmGovernanceOperation[] = [];
    let llmNeedsClarification = false;
    let llmClarificationQuestion: string | null = null;
    let llmReplyText = '';

    if (input.explicitOperation && !prompt) {
      const e = input.explicitOperation;
      compiledOps = [{
        operationKind: e.operationKind, targetNodeRef: e.absorbedNodeIds?.length ? null : e.targetNodeId ?? null,
        absorbedNodeRefs: e.absorbedNodeIds ?? null, survivorNodeRef: e.mergedIntoNodeId ?? null,
        newName: e.newName ?? null, newEntityTypeRef: e.newEntityTypeId ?? null, targetEdgeRef: e.targetEdgeId ?? null,
        fromNodeRef: e.fromNodeId ?? null, toNodeRef: e.toNodeId ?? null, relationTypeRef: e.relationTypeId ?? null,
        edgeNature: e.edgeNature ?? null, evidenceNote: e.evidenceNote ?? null, judgmentReason: e.judgmentReason ?? null,
        sliceIds: e.sliceIds ?? null, reason: e.reason ?? 'Explicit researcher governance command.',
      }];
    } else {
      ctx.emitStep?.('Compiling researcher natural-language governance instruction…');
      const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);
      const lensNotes = (hydrated.lenses ?? []).map((l) => `- Lens [${l.id}] (${l.name}): entities=[${l.entityTypes.map((e) => `${e.id}:"${e.name}"`).join(', ')}], relations=[${l.relationTypes.map((r) => `${r.id}:"${r.name}"/"${r.label}"`).join(', ')}]`);
      const govPrompt = [
        `Project: ${project.title} (activeLens=${hydrated.activeLensId ?? hydrated.activeLens})`,
        `Selected Graph Item ID: ${selectedItemId ?? 'null'}`,
        input.explicitOperation ? `Explicit Hint: ${JSON.stringify(input.explicitOperation)}` : null,
        `Researcher Command: ${prompt}`, '',
        `Surviving Canonical Nodes (${survivingNodes.length}):`,
        ...survivingNodes.map((n) => `- [${n.id}] "${n.canonicalName}" (type=${n.primaryTypeId}${n.aliases?.length ? `, aliases=${JSON.stringify(n.aliases)}` : ''})`), '',
        `All Raw Nodes Including Previously Merged (${allRawNodes.length}):`,
        ...allRawNodes.filter((r) => r.mergedIntoId !== null).map((r) => `- [${r.id}] "${r.canonicalName}" (mergedInto=${r.mergedIntoId})`), '',
        `Governed Active Edges (${hydrated.relations.length}):`,
        ...hydrated.relations.map((r) => `- [${r.id}] (${r.edgeNature ?? 'observed'}, ${r.status}): ${r.fromNodeId} -[${r.relationTypeId}:${poolRelationTypes.find((x) => x.id === r.relationTypeId)?.name ?? r.relationTypeId}]-> ${r.toNodeId} | slices=[${r.sliceIds.join(', ')}] | ${r.evidenceNote}`), '',
        `Shared Entity Types: ${poolEntityTypes.map((e) => `${e.id}:"${e.name}"`).join(', ')}`,
        `Shared Relation Types: ${poolRelationTypes.map((r) => `${r.id}:"${r.name}" (${r.fromTypeId}->${r.toTypeId})`).join(', ')}`,
        ...(lensNotes.length > 0 ? ['Per-Lens Display Names:', ...lensNotes] : []),
      ].filter((l): l is string => l !== null).join('\n');

      const llmRes = await ctx.modelRouter.generateStructured({
        slot: 'fast_extract', schemaName: 'graph_governance_plan', outputSchema: GraphGovernanceLlmSchema,
        systemInstruction: skillDoc.body, userPrompt: govPrompt,
      });
      rawProviderId = llmRes.providerId; usedModelId = llmRes.modelId;
      llmNeedsClarification = llmRes.data.needsClarification;
      llmClarificationQuestion = llmRes.data.clarificationQuestion;
      llmReplyText = llmRes.data.replyText;
      compiledOps = llmRes.data.operations;
    }

    const returnClarification = async (question: string): Promise<GraphCuratorOutput> => {
      await recordSkillRun(ctx.db, {
        id: skillRunId, projectExists, projectId: pid, skillName: 'graph-curator', slot: 'fast_extract', stage: 'studio',
        rawMessageId, rawProviderId, modelId: usedModelId, status: 'succeeded',
        inputSummary: { prompt, selectedGraphItemId: selectedItemId ?? null },
        outputSummary: { status: 'clarification_needed', clarificationQuestion: question }, startedAt,
      });
      return { status: 'clarification_needed', appliedOverrides: [], clarificationQuestion: question, replyText: question, pageUpdate: null, actions: [], skillRunId, workspace: hydrated };
    };

    if (llmNeedsClarification || compiledOps.length === 0) {
      return returnClarification(llmClarificationQuestion?.trim() || llmReplyText.trim() || 'Could you clarify which specific node or relation in the graph you would like to update?');
    }

    const validated = validateGovernanceOps({
      compiledOps, prompt, projHash, hydrated, allRawNodes, poolEntityTypes, poolRelationTypes,
      survivingNodesMap, selectedItemId: selectedItemId ?? null, resolveEntityType, resolveRelationType,
    });
    if (validated.clarification) return returnClarification(validated.clarification);
    if (validated.actions.length === 0) return returnClarification('No valid governance operations could be resolved from that request.');

    ctx.emitStep?.('Recording immutable user_graph_overrides & synchronizing base graph…');
    const appliedOverrides: UserGraphOverrideRecord[] = [];
    const activeLens = allLenses.find((l) => l.slug === project.activeLensId || l.id === project.activeLensId) ?? null;

    await ctx.db.transaction(async (tx) => {
      for (const act of validated.actions) {
        if (act.kind === 'add_edge' && act.mintNewRelationType) {
          const m = act.mintNewRelationType;
          await tx.insert(schema.ontologyRelationTypes).values({
            id: m.id, projectId: pid, name: m.name, label: m.label, fromTypeId: m.fromTypeId, toTypeId: m.toTypeId,
            description: `User-curated relation ${m.name}.`, isSymmetric: m.isSymmetric, origin: 'user', sortOrder: poolRelationTypes.length + 1,
          }).onConflictDoNothing();
        }
      }
      for (const act of validated.actions) appliedOverrides.push(await writeOverrideForAction(tx, pid, act));

      const now = new Date();
      let nextSelectedItemId: string | null | undefined = undefined;
      for (const act of validated.actions) {
        const sel = await applyActionToBaseGraph({
          tx, projectId: pid, projHash, act, now, activeLens, mergedIntoChain: validated.mergedIntoChain,
          survivingNodesMap, sliceSourceMap: validated.sliceSourceMap, selectedItemId: selectedItemId ?? null,
        });
        if (sel !== undefined) nextSelectedItemId = sel;
      }
      await bumpProjectUiState(tx, pid, project.uiStateJson, {
        ...(nextSelectedItemId !== undefined ? { selectedGraphItemId: nextSelectedItemId } : {}),
        notice: `Applied ${appliedOverrides.length} graph governance update(s) and locked in user_graph_overrides.`,
      }, now);
    });

    const workspace = await hydrateWorkspaceState(ctx.db, pid);
    const pageSummary = `Applied ${appliedOverrides.length} natural-language graph governance rule(s).`;
    await recordSkillRun(ctx.db, {
      id: skillRunId, projectExists, projectId: pid, skillName: 'graph-curator', slot: 'fast_extract', stage: 'studio',
      rawMessageId, rawProviderId, modelId: usedModelId, status: 'succeeded',
      inputSummary: { prompt, selectedGraphItemId: selectedItemId ?? null },
      outputSummary: { status: 'applied', overrideCount: appliedOverrides.length, overrideKinds: appliedOverrides.map((o) => o.overrideKind) },
      startedAt,
    });
    return {
      status: 'applied', appliedOverrides, clarificationQuestion: null,
      replyText: llmReplyText.trim() || pageSummary,
      pageUpdate: { stage: 'studio', summary: pageSummary },
      actions: [{ id: 'act-cur-synth', label: 'Synthesize Grounded Deliverable', actionType: 'generate_artifact', payload: 'framework' }],
      skillRunId, workspace,
    };
  } catch (err) {
    await recordSkillRun(ctx.db, {
      id: skillRunId, projectExists, projectId: ctx.projectId, skillName: 'graph-curator', slot: 'fast_extract', stage: 'studio',
      rawMessageId, rawProviderId, modelId: usedModelId, status: 'failed',
      inputSummary: { prompt, selectedGraphItemId: rawInput?.selectedGraphItemId ?? null },
      outputSummary: {}, errorMessage: err instanceof Error ? err.message : String(err), startedAt,
    }).catch(() => undefined);
    throw err;
  }
}

export const graphCuratorSkill: SkillModule<GraphCuratorInput, GraphCuratorOutput> = {
  name: 'graph-curator',
  slot: 'fast_extract',
  skillMdPath: SKILL_MD_PATH,
  inputSchema: GraphCuratorInputSchema,
  outputSchema: GraphCuratorOutputSchema,
  run: runGraphCurator,
};

export const skill = graphCuratorSkill;
export default graphCuratorSkill;
