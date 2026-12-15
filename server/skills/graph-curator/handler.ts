import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { UserGraphOverrideRecord } from '../../../src/domain/apiTypes';
import type {
  AgentActionChip,
  CanonicalNodeMeta,
  EdgeNature,
  RelationTriple,
  VerificationStatus,
} from '../../../src/domain/data';
import {
  deriveKnowledgeGraph,
  isMentionInFocusedSlice,
  type StudioState,
} from '../../../src/domain/workspace';
import type { AppDatabase } from '../../db/client';
import * as schema from '../../db/schema';
import {
  hydrateWorkspaceState,
  ProjectNotFoundError,
  recordUserGraphOverride,
} from '../../db/workspaceHydrator';
import {
  loadSkillMarkdown,
  ModelNotConfiguredError,
  type SkillExecutionContext,
  type SkillModule,
} from '../types';
import {
  GraphCuratorInputSchema,
  GraphCuratorOutputSchema,
  GraphGovernanceLlmSchema,
  type GraphCuratorInput,
  type GraphCuratorOutput,
  type LlmGovernanceOperation,
} from './schema';

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SKILL_MD_PATH = path.join(SKILL_DIR, 'SKILL.md');

let skillRunSeq = 0;

function shortHash(value: string, len = 6): string {
  return crypto.createHash('sha1').update(value).digest('hex').slice(0, len);
}

function normalizeKey(raw: string): string {
  return (raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff#-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeBare(raw: string): string {
  return (raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function containsBoundedAlnumPhrase(haystack: string, rawNeedle: string): boolean {
  const needle = rawNeedle.trim();
  if (!needle) return false;
  const startsAlnum = /^[A-Za-z0-9]/.test(needle);
  const endsAlnum = /[A-Za-z0-9]$/.test(needle);
  if (!startsAlnum && !endsAlnum) {
    return haystack.includes(needle);
  }
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefix = startsAlnum ? '(?<![A-Za-z0-9])' : '';
  const suffix = endsAlnum ? '(?![A-Za-z0-9])' : '';
  return new RegExp(`${prefix}${escaped}${suffix}`, 'i').test(haystack);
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

function formatRelationUpperName(raw: string): string {
  const trimmed = raw.normalize('NFKC').trim();
  const asciiUpper = trimmed
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 36);
  const hasNonAscii = /[^\x00-\x7f]/.test(trimmed);
  if (asciiUpper.length >= 2 && !hasNonAscii) return asciiUpper;
  const digest = shortHash(trimmed.toLowerCase(), 6).toUpperCase();
  return asciiUpper ? `${asciiUpper}_${digest}` : `REL_${digest}`;
}

const EN_DEICTIC_MARKERS = new Set([
  'this',
  'that',
  'selected',
  'current',
  'currently',
  'active',
  'highlighted',
  'focused',
]);

const EN_NODE_VOCAB = new Set([
  ...EN_DEICTIC_MARKERS,
  'the',
  'a',
  'an',
  'target',
  'graph',
  'canonical',
  'node',
  'entity',
  'item',
  'vertex',
  'element',
]);

const EN_EDGE_VOCAB = new Set([
  ...EN_DEICTIC_MARKERS,
  'the',
  'a',
  'an',
  'target',
  'amber',
  'dashed',
  'solid',
  'dotted',
  'tentative',
  'provisional',
  'unconfirmed',
  'weak',
  'speculative',
  'causal',
  'cause',
  'epistemic',
  'observed',
  'verified',
  'suggested',
  'graph',
  'edge',
  'link',
  'relation',
  'relationship',
  'connection',
  'arrow',
  'line',
  'lead',
  'hypothesis',
  'tension',
  'contradiction',
  'conflict',
  'claim',
]);

export function isDeicticNodePhrase(ref: string): boolean {
  const trimmed = (ref || '').trim();
  if (!trimmed || /\d/.test(trimmed)) return false;
  const norm = normalizeBare(trimmed);
  if (!norm) return false;

  if (/[\u4e00-\u9fff]/.test(norm)) {
    if (!/(当前|目前|现在|选中|所选|已选|高亮|这|那|该|此)/.test(norm)) {
      return false;
    }
    const remainder = norm
      .replace(
        /(当前|目前|现在|选中|所选|已选|高亮|激活|目标|这|那|该|此|个|名|项|条|的|图谱|画布|中|里|上|节点|实体|对象|元素|\s)/g,
        '',
      )
      .trim();
    return remainder.length === 0;
  }

  const tokens = norm.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > 6) return false;
  const hasMarker = tokens.some((t) => EN_DEICTIC_MARKERS.has(t));
  return hasMarker && tokens.every((t) => EN_NODE_VOCAB.has(t));
}

export function isDeicticEdgePhrase(ref: string): boolean {
  const trimmed = (ref || '').trim();
  if (!trimmed || /\d/.test(trimmed)) return false;
  const norm = normalizeBare(trimmed);
  if (!norm) return false;

  if (/[\u4e00-\u9fff]/.test(norm)) {
    if (!/(当前|目前|现在|选中|所选|已选|高亮|这|那|该|此)/.test(norm)) {
      return false;
    }
    const remainder = norm
      .replace(
        /(当前|目前|现在|选中|所选|已选|高亮|激活|目标|这|那|该|此|条|根|个|段|项|的|图谱|画布|中|里|上|琥珀色|黄色|牵强|存疑|待考|待验证|未确认|实线|虚线|因果|机制|观测|事实|假设|猜想|张力|冲突|矛盾|线索|边|连线|连接|关系|箭头|链路|\s)/g,
        '',
      )
      .trim();
    return remainder.length === 0;
  }

  const tokens = norm.split(' ').filter(Boolean);
  if (tokens.length === 0 || tokens.length > 7) return false;
  const hasMarker = tokens.some((t) => EN_DEICTIC_MARKERS.has(t));
  return hasMarker && tokens.every((t) => EN_EDGE_VOCAB.has(t));
}

type NodeLookupOutcome =
  | { kind: 'found'; node: CanonicalNodeMeta }
  | { kind: 'ambiguous'; candidates: CanonicalNodeMeta[] }
  | { kind: 'not_found' };

function pickSelectedOrAmbiguousNode(
  candidates: CanonicalNodeMeta[],
  selectedGraphItemId: string | null,
): NodeLookupOutcome {
  if (candidates.length === 1) return { kind: 'found', node: candidates[0]! };
  if (selectedGraphItemId) {
    const sel = candidates.find((c) => c.id === selectedGraphItemId);
    if (sel) return { kind: 'found', node: sel };
  }
  return { kind: 'ambiguous', candidates };
}

function resolveSurvivingNode(
  ref: string | null | undefined,
  nodes: ReadonlyArray<CanonicalNodeMeta>,
  selectedGraphItemId: string | null,
): NodeLookupOutcome {
  const trimmed = (ref ?? '').trim();
  if (!trimmed) {
    if (selectedGraphItemId) {
      const bySel = nodes.find((n) => n.id === selectedGraphItemId);
      if (bySel) return { kind: 'found', node: bySel };
    }
    return { kind: 'not_found' };
  }

  if (isDeicticNodePhrase(trimmed)) {
    if (selectedGraphItemId) {
      const bySel = nodes.find((n) => n.id === selectedGraphItemId);
      if (bySel) return { kind: 'found', node: bySel };
    }
    return { kind: 'not_found' };
  }

  // 1. Exact ID match
  const exactId = nodes.find((n) => n.id === trimmed || n.id.toLowerCase() === trimmed.toLowerCase());
  if (exactId) return { kind: 'found', node: exactId };

  const normBare = normalizeBare(trimmed);
  const normKey = normalizeKey(trimmed);

  // 2. Exact canonicalName match
  const exactNameMatches = nodes.filter(
    (n) => normalizeBare(n.canonicalName) === normBare || normalizeKey(n.canonicalName) === normKey,
  );
  if (exactNameMatches.length >= 1) {
    return pickSelectedOrAmbiguousNode(exactNameMatches, selectedGraphItemId);
  }

  // 3. Exact alias match
  const aliasMatches = nodes.filter((n) =>
    (n.aliases ?? []).some(
      (a) => normalizeBare(a) === normBare || normalizeKey(a) === normKey,
    ),
  );
  if (aliasMatches.length >= 1) {
    return pickSelectedOrAmbiguousNode(aliasMatches, selectedGraphItemId);
  }

  // 4. Bounded token/phrase match (>= 2 chars)
  if (normBare.length >= 2) {
    const subMatches = nodes.filter((n) => {
      const allSurfaces = [n.canonicalName, ...(n.aliases ?? [])].map(normalizeBare);
      return allSurfaces.some(
        (s) =>
          containsBoundedAlnumPhrase(s, normBare) ||
          (s.length >= 3 && containsBoundedAlnumPhrase(normBare, s)),
      );
    });
    if (subMatches.length >= 1) {
      return pickSelectedOrAmbiguousNode(subMatches, selectedGraphItemId);
    }
  }

  return { kind: 'not_found' };
}

type EdgeLookupOutcome =
  | { kind: 'found'; edge: RelationTriple }
  | { kind: 'ambiguous'; candidates: RelationTriple[] }
  | { kind: 'not_found' };

function pickSelectedOrAmbiguousEdge(
  candidates: RelationTriple[],
  selectedGraphItemId: string | null,
): EdgeLookupOutcome {
  if (candidates.length === 1) return { kind: 'found', edge: candidates[0]! };
  if (selectedGraphItemId) {
    const sel = candidates.find((e) => e.id === selectedGraphItemId);
    if (sel) return { kind: 'found', edge: sel };
  }
  return { kind: 'ambiguous', candidates };
}

function resolveGovernedEdge(params: {
  targetEdgeRef: string | null;
  fromNodeRef: string | null;
  toNodeRef: string | null;
  relationTypeRef: string | null;
  prompt: string;
  relations: ReadonlyArray<RelationTriple>;
  nodes: ReadonlyArray<CanonicalNodeMeta>;
  relationTypes?: ReadonlyArray<{ id: string; name: string; label?: string | null }>;
  slices?: ReadonlyArray<{
    id: string;
    headline?: string | null;
    summary?: string | null;
    rawQuote?: string | null;
    locator?: string | null;
  }>;
  relationTypeLookup: (ref: string) => string | null;
  selectedGraphItemId: string | null;
  isMultiOperationBatch?: boolean;
  operationKind?: 'delete_edge' | 'set_edge_nature';
}): EdgeLookupOutcome {
  const {
    targetEdgeRef,
    fromNodeRef,
    toNodeRef,
    relationTypeRef,
    prompt,
    relations,
    nodes,
    relationTypes = [],
    slices = [],
    relationTypeLookup,
    selectedGraphItemId,
    isMultiOperationBatch = false,
    operationKind,
  } = params;

  const trimmedEdgeRef = (targetEdgeRef ?? '').trim();

  const stripDestinationAndLensClauses = (raw: string): string =>
    (raw || '')
      .replace(
        /\b(?:switch(?:ing)?|change)\s+(?:to\s+)?(?:the\s+)?[^\n,.!?]{1,36}\s+lens(?:\s+(?:and|,|then))?/gi,
        ' ',
      )
      .replace(
        /\b(?:in|under|on)\s+(?:the\s+)?[^\n,.!?]{1,36}\s+lens\b(?:\s*,)?/gi,
        ' ',
      )
      .replace(
        /\s+\b(?:as|to|into)\s+(?:an?\s+)?(?:observed|confirmed|verified|fact|solid|solidified|tension|conflict|contradiction|hypothesis|pending|dashed|rejected|dismissed|suggested)\b[\s\S]*$/i,
        '',
      )
      .replace(
        /\s+\b(?:using|with|via|citing|backed\s+by|based\s+on)\b[\s\S]*$/i,
        '',
      )
      .replace(
        /\s*(?:(?:为|成|标为|设为|标记为|升格为|采信为|确认为)\s*(?:已确认(?:的)?\s*|已核实(?:的)?\s*|已验证(?:的)?\s*)?(?:实线|事实|观察事实|已确认|已核实|已验证|张力|冲突|矛盾|假设|待核|虚线|驳回)[\s\S]*|(?:已核实|已确认|已验证)(?:(?:的)?\s*(?:实线|事实|观察事实|状态))?(?:\s*[（(]?(?:基于|引用|根据|结合|使用)[^\n。！？]*)?[\s。.!！]*)$/,
        '',
      )
      .replace(/\s*[（(]?(?:基于|引用|根据|结合|使用)[^\n。！？]*$/, '')
      .trim();

  const strippedPromptSelector = stripDestinationAndLensClauses(prompt);
  const hasExplicitOpSelector = Boolean(
    trimmedEdgeRef || fromNodeRef?.trim() || toNodeRef?.trim() || relationTypeRef?.trim(),
  );
  const selectorCueParts =
    isMultiOperationBatch && hasExplicitOpSelector
      ? [
          trimmedEdgeRef,
          fromNodeRef?.trim() ?? '',
          toNodeRef?.trim() ?? '',
          relationTypeRef?.trim() ?? '',
        ].filter(Boolean)
      : [
          trimmedEdgeRef && !isDeicticEdgePhrase(trimmedEdgeRef) ? trimmedEdgeRef : '',
          strippedPromptSelector,
        ].filter(Boolean);
  const selectorCue = selectorCueParts.join(' ').trim();
  const selectorCueLower = selectorCue.toLowerCase();

  const explicitEdgeIdMatches = Array.from(
    selectorCue.matchAll(/(?:^|[^A-Za-z0-9])((?:REL|TR)-\d+)(?![A-Za-z0-9])/gi),
  ).map((m) => m[1]!.toUpperCase());

  const asksConflictTension =
    /(?:tension|contradict(?:ion)?|conflict(?:ing)?|张力|冲突|矛盾)/i.test(selectorCueLower);
  const asksCausalHypothesis = /(?:causal|cause|hypothesis|hypotheses|假设|因果|机制|猜想)/i.test(
    selectorCueLower,
  );
  const asksDashedPending =
    /(?:dashed|pending|unconfirmed|suggested|provisional|tentative|虚线|待核|待考|未确认)/i.test(
      selectorCueLower,
    );

  const selectorStopWords = new Set([
    ...EN_EDGE_VOCAB,
    ...EN_NODE_VOCAB,
    'confirm',
    'verify',
    'adjudicate',
    'adopt',
    'approve',
    'uphold',
    'ratify',
    'accept',
    'promote',
    'solidify',
    'reject',
    'dismiss',
    'overrule',
    'veto',
    'drop',
    'delete',
    'remove',
    'mark',
    'set',
    'change',
    'please',
    'kindly',
    'help',
    'can',
    'could',
    'would',
    'will',
    'may',
    'you',
    'now',
    'then',
    'just',
    'also',
    'only',
    'still',
    'between',
    'from',
    'into',
    'with',
    'and',
    'for',
    'under',
    'using',
    'based',
    'lens',
    'conflicting',
    'hypotheses',
    'tensions',
    'conflicts',
    'contradictions',
    'edges',
    'links',
    'relations',
    'relationships',
    'triples',
    'connections',
    'pending',
    'facts',
    'fact',
    'leads',
    'claims',
    'our',
    'their',
    'your',
    'its',
    'some',
    'any',
    'every',
    'each',
    'all',
    'both',
    'go',
    'ahead',
    'let',
    'make',
    'sure',
    'really',
    'simply',
    'merely',
    'actually',
    'maybe',
    'probably',
    'already',
    'here',
    'there',
    'then',
    'into',
    'onto',
    'about',
    'around',
    'through',
    'within',
    'without',
    'shown',
    'visible',
    'studio',
    'ontology',
    'canvas',
    'workspace',
    'overview',
    'panel',
    'card',
    'view',
    'should',
    'might',
    'must',
    'does',
    'did',
    'has',
    'have',
    'had',
    'was',
    'were',
    'been',
    'being',
    'are',
    'not',
    'after',
    'before',
    'until',
    'unless',
    'once',
    'well',
    'lock',
    'locked',
    'unlock',
    'override',
    'overrides',
    'govern',
    'governance',
    'retype',
    'reclassify',
    'rename',
    'merge',
    'add',
    'create',
    'update',
    'modify',
    'apply',
    'preserve',
    'audit',
    'balanced',
  ]);

  const rawQualifierTokens = (
    selectorCueLower.match(/(?:#?[a-z0-9][a-z0-9_-]{1,}|[a-z]{3,})/g) ?? []
  ).filter((tok) => {
    const bare = tok.replace(/^#/, '');
    if (selectorStopWords.has(tok) || selectorStopWords.has(bare)) return false;
    if (/^(?:rel|tr)-\d+$/i.test(bare)) return false;
    return /\d/.test(bare) || bare.length >= 3;
  });
  const requiredQualifierTokens = Array.from(new Set(rawQualifierTokens));

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const relTypeById = new Map(relationTypes.map((rt) => [rt.id, rt]));
  const sliceById = new Map(slices.map((sl) => [sl.id, sl]));

  const buildEdgeSearchableText = (edge: RelationTriple): string => {
    const fromNode = nodeById.get(edge.fromNodeId);
    const toNode = nodeById.get(edge.toNodeId);
    const relType = relTypeById.get(edge.relationTypeId);
    const linkedSlicesText = (edge.sliceIds ?? [])
      .map((sid) => sliceById.get(sid))
      .filter((sl): sl is NonNullable<typeof sl> => Boolean(sl))
      .map((sl) =>
        [sl.id, sl.headline ?? '', sl.summary ?? '', sl.rawQuote ?? '', sl.locator ?? ''].join(' '),
      )
      .join(' ');
    return [
      edge.id,
      edge.evidenceNote,
      edge.relationTypeId,
      relType?.name ?? '',
      relType?.label ?? '',
      fromNode?.canonicalName ?? '',
      ...(fromNode?.aliases ?? []),
      fromNode?.description ?? '',
      toNode?.canonicalName ?? '',
      ...(toNode?.aliases ?? []),
      toNode?.description ?? '',
      linkedSlicesText,
    ]
      .join(' ')
      .normalize('NFKC')
      .toLowerCase();
  };

  const matchesSelectorConstraints = (edge: RelationTriple): boolean => {
    if (
      explicitEdgeIdMatches.length > 0 &&
      !explicitEdgeIdMatches.includes(edge.id.toUpperCase())
    ) {
      return false;
    }
    if (asksConflictTension && !asksCausalHypothesis && edge.edgeNature !== 'tension') {
      return false;
    }
    if (asksCausalHypothesis && !asksConflictTension && edge.edgeNature !== 'hypothesis') {
      return false;
    }
    if (
      asksDashedPending &&
      edge.edgeNature !== 'hypothesis' &&
      edge.edgeNature !== 'tension' &&
      edge.status !== 'suggested'
    ) {
      return false;
    }
    if (requiredQualifierTokens.length > 0) {
      const searchable = buildEdgeSearchableText(edge);
      for (const tok of requiredQualifierTokens) {
        if (!containsBoundedAlnumPhrase(searchable, tok)) {
          return false;
        }
      }
    }
    return true;
  };

  const isPureDeicticSelectedLeadDismissal = (edge: RelationTriple): boolean =>
    operationKind === 'delete_edge' &&
    !isMultiOperationBatch &&
    Boolean(selectedGraphItemId && edge.id === selectedGraphItemId) &&
    !/(?:^|[^A-Za-z0-9])(?:REL|TR)-\d+(?![A-Za-z0-9])/i.test(strippedPromptSelector) &&
    explicitEdgeIdMatches.every((id) =>
      Boolean(selectedGraphItemId && id === selectedGraphItemId.toUpperCase()),
    ) &&
    requiredQualifierTokens.length === 0 &&
    !fromNodeRef?.trim() &&
    !toNodeRef?.trim() &&
    !relationTypeRef?.trim() &&
    /\b(?:this|that|selected|current|highlighted|active)\b|这[条根段个]|那[条根段个]|当前|选中|所选/i.test(
      strippedPromptSelector,
    ) &&
    (edge.status === 'suggested' || edge.edgeNature !== 'observed');

  const finalizeCandidates = (
    candidates: ReadonlyArray<RelationTriple>,
  ): EdgeLookupOutcome | null => {
    const constrained = candidates.filter(matchesSelectorConstraints);
    if (constrained.length === 0) {
      return null;
    }
    return pickSelectedOrAmbiguousEdge(constrained, selectedGraphItemId);
  };

  // 1. Exact edge ID match (subject to selector constraints when explicit qualifiers exist)
  if (trimmedEdgeRef && !isDeicticEdgePhrase(trimmedEdgeRef)) {
    const exact = relations.find(
      (r) => r.id === trimmedEdgeRef || r.id.toLowerCase() === trimmedEdgeRef.toLowerCase(),
    );
    if (exact) {
      return matchesSelectorConstraints(exact) || isPureDeicticSelectedLeadDismissal(exact)
        ? { kind: 'found', edge: exact }
        : { kind: 'not_found' };
    }
    if (/^(?:REL|TR)-\d+$/i.test(trimmedEdgeRef)) {
      return { kind: 'not_found' };
    }
  }

  // If the prompt explicitly named an edge ID like REL-999 that does not exist, fail closed
  if (
    explicitEdgeIdMatches.length > 0 &&
    !relations.some((r) => explicitEdgeIdMatches.includes(r.id.toUpperCase()))
  ) {
    return { kind: 'not_found' };
  }

  // 2. Deictic selectedGraphItemId match if it points to an edge AND satisfies all selector constraints
  if (
    (!trimmedEdgeRef || isDeicticEdgePhrase(trimmedEdgeRef)) &&
    selectedGraphItemId &&
    !fromNodeRef &&
    !toNodeRef
  ) {
    const selectedEdge = relations.find((r) => r.id === selectedGraphItemId);
    if (
      selectedEdge &&
      (matchesSelectorConstraints(selectedEdge) ||
        isPureDeicticSelectedLeadDismissal(selectedEdge))
    ) {
      return { kind: 'found', edge: selectedEdge };
    }
  }

  // 3. Match by endpoints + optional relationType
  const fromOutcome = fromNodeRef?.trim()
    ? resolveSurvivingNode(fromNodeRef, nodes, selectedGraphItemId)
    : null;
  const toOutcome = toNodeRef?.trim()
    ? resolveSurvivingNode(toNodeRef, nodes, selectedGraphItemId)
    : null;
  if (fromOutcome?.kind === 'ambiguous' || toOutcome?.kind === 'ambiguous') {
    return { kind: 'not_found' };
  }

  const fromId = fromOutcome?.kind === 'found' ? fromOutcome.node.id : null;
  const toId = toOutcome?.kind === 'found' ? toOutcome.node.id : null;
  const relTypeId = relationTypeRef ? relationTypeLookup(relationTypeRef) : null;
  if (relationTypeRef?.trim() && !relTypeId) {
    return { kind: 'not_found' };
  }

  if (fromId || toId || relTypeId) {
    let candidates = relations.filter((r) => {
      if (fromId && toId) {
        const direct = r.fromNodeId === fromId && r.toNodeId === toId;
        const rev = r.fromNodeId === toId && r.toNodeId === fromId;
        if (!direct && !rev) return false;
      } else if (fromId) {
        if (r.fromNodeId !== fromId && r.toNodeId !== fromId) return false;
      } else if (toId) {
        if (r.fromNodeId !== toId && r.toNodeId !== toId) return false;
      }
      if (relTypeId && r.relationTypeId !== relTypeId) return false;
      return true;
    });

    if (candidates.length > 1 && fromId && toId) {
      const directed = candidates.filter((r) => r.fromNodeId === fromId && r.toNodeId === toId);
      if (directed.length > 0) candidates = directed;
    }

    const constrainedOutcome = finalizeCandidates(candidates);
    if (constrainedOutcome) {
      return constrainedOutcome;
    }
    return { kind: 'not_found' };
  }

  const genericNodeStopWords = new Set([
    ...EN_EDGE_VOCAB,
    ...EN_NODE_VOCAB,
    'main',
    'power',
    'system',
    'unit',
    'line',
    'zone',
    'site',
    'data',
    'report',
    'audit',
  ]);

  const lookupEdgesByNodeCue = (cueText: string): EdgeLookupOutcome | null => {
    const normalizedCue = cueText.normalize('NFKC').trim().toLowerCase();
    if (!normalizedCue) return null;

    const exactMatchedNodeIds = new Set<string>();
    const tokenMatchedNodeIds = new Set<string>();

    for (const node of nodes) {
      const names = [node.canonicalName, ...(node.aliases ?? [])];
      let exactHit = false;
      let tokenHit = false;
      for (const rawName of names) {
        const lower = rawName.normalize('NFKC').trim().toLowerCase();
        if (lower.length < 3) continue;
        if (containsBoundedAlnumPhrase(normalizedCue, lower)) {
          exactHit = true;
          break;
        }
        const tokens = lower.split(/[^a-z0-9\u4e00-\u9fff]+/).filter((tok) => tok.length >= 4);
        if (
          tokens.some(
            (tok) =>
              !genericNodeStopWords.has(tok) &&
              containsBoundedAlnumPhrase(normalizedCue, tok),
          )
        ) {
          tokenHit = true;
        }
      }
      if (exactHit) exactMatchedNodeIds.add(node.id);
      else if (tokenHit) tokenMatchedNodeIds.add(node.id);
    }

    const matchedNodeIds =
      exactMatchedNodeIds.size > 0 ? exactMatchedNodeIds : tokenMatchedNodeIds;
    if (matchedNodeIds.size === 0) return null;

    let incident = relations.filter(
      (r) => matchedNodeIds.has(r.fromNodeId) || matchedNodeIds.has(r.toNodeId),
    );
    if (matchedNodeIds.size >= 2) {
      const connectingBoth = incident.filter(
        (r) => matchedNodeIds.has(r.fromNodeId) && matchedNodeIds.has(r.toNodeId),
      );
      if (connectingBoth.length > 0) {
        incident = connectingBoth;
      }
    }
    return finalizeCandidates(incident);
  };

  // 3b. Match named node entities referenced directly in targetEdgeRef
  if (trimmedEdgeRef && !isDeicticEdgePhrase(trimmedEdgeRef)) {
    const directRefMatch = lookupEdgesByNodeCue(trimmedEdgeRef);
    if (directRefMatch) {
      return directRefMatch;
    }
  }

  // 4. Contextual qualifier match on dashed hypothesis/tension edges (e.g. "删掉这条牵强的因果虚线")
  let qualifierMatch: EdgeLookupOutcome | null = null;
  if (asksCausalHypothesis && !asksConflictTension) {
    qualifierMatch = finalizeCandidates(relations.filter((r) => r.edgeNature === 'hypothesis'));
  } else if (asksConflictTension && !asksCausalHypothesis) {
    qualifierMatch = finalizeCandidates(relations.filter((r) => r.edgeNature === 'tension'));
  } else if (asksDashedPending) {
    qualifierMatch = finalizeCandidates(
      relations.filter(
        (r) => r.edgeNature === 'hypothesis' || r.edgeNature === 'tension' || r.status === 'suggested',
      ),
    );
  }

  if (qualifierMatch?.kind === 'found') {
    return qualifierMatch;
  }

  // 4b. Prompt-level node-name match strictly subject to edgeNature & attribute qualifiers
  const promptNodeMatch = lookupEdgesByNodeCue(
    isMultiOperationBatch && hasExplicitOpSelector ? selectorCue : strippedPromptSelector || prompt,
  );
  if (promptNodeMatch?.kind === 'found') {
    return promptNodeMatch;
  }

  return qualifierMatch ?? promptNodeMatch ?? { kind: 'not_found' };
}

function wouldMergeCreateCycle(
  absorbedId: string,
  survivorId: string,
  mergedIntoMap: ReadonlyMap<string, string | null>,
): boolean {
  if (absorbedId === survivorId) return true;
  let curr: string | null = survivorId;
  const visited = new Set<string>();
  while (curr) {
    if (curr === absorbedId || visited.has(curr)) {
      return true;
    }
    visited.add(curr);
    curr = mergedIntoMap.get(curr) ?? null;
  }
  return false;
}

function chaseRootSurvivorId(
  startId: string,
  mergedIntoMap: ReadonlyMap<string, string | null>,
): string {
  let curr = startId;
  const visited = new Set<string>([curr]);
  while (true) {
    const next = mergedIntoMap.get(curr) ?? null;
    if (!next || visited.has(next)) {
      break;
    }
    visited.add(next);
    curr = next;
  }
  return curr;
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
    skillName: 'graph-curator',
    slot: 'fast_extract',
    providerId: safeProviderId,
    modelId: params.modelId,
    stage: 'studio',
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

type RelationTypeForGovernance = Pick<
  typeof schema.ontologyRelationTypes.$inferSelect,
  'id' | 'name' | 'label' | 'fromTypeId' | 'toTypeId' | 'isSymmetric'
>;

type ValidatedAction =
  | {
      kind: 'merge_node';
      absorbedId: string;
      survivorId: string;
      finalSurvivorName: string;
      mergedAliases: string[];
      survivorTypeId: string;
      reason: string;
    }
  | {
      kind: 'rename_node';
      targetNodeId: string;
      newName: string;
      updatedAliases: string[];
      reason: string;
    }
  | {
      kind: 'retype_node';
      targetNodeId: string;
      newEntityTypeId: string;
      newEntityTypeName: string;
      reason: string;
    }
  | {
      kind: 'delete_node';
      targetNodeId: string;
      targetNodeName: string;
      reason: string;
    }
  | {
      kind: 'delete_edge';
      targetEdgeId: string;
      fromNodeId: string;
      relationTypeId: string;
      toNodeId: string;
      reason: string;
    }
  | {
      kind: 'set_edge_nature';
      targetEdgeId: string;
      fromNodeId: string;
      relationTypeId: string;
      toNodeId: string;
      edgeNature: EdgeNature;
      status: VerificationStatus;
      evidenceNote: string | null;
      judgmentReason: string | null;
      reason: string;
    }
  | {
      kind: 'add_edge';
      targetEdgeId: string;
      fromNodeId: string;
      toNodeId: string;
      relationTypeId: string;
      mintNewRelationType: RelationTypeForGovernance | null;
      edgeNature: EdgeNature;
      status: VerificationStatus;
      evidenceNote: string;
      sliceIds: string[];
      sourceIds: string[];
      reason: string;
    };

export async function runGraphCurator(
  rawInput: GraphCuratorInput,
  ctx: SkillExecutionContext,
): Promise<GraphCuratorOutput> {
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

    // Phase 1: Read state OUTSIDE any transaction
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

    if (!(await ctx.modelRouter.isSlotConfigured('fast_extract'))) {
      throw new ModelNotConfiguredError('fast_extract');
    }

    const hydrated: StudioState = await hydrateWorkspaceState(ctx.db, ctx.projectId);
    const selectedItemId =
      input.selectedGraphItemId !== undefined
        ? input.selectedGraphItemId
        : hydrated.selectedGraphItemId;

    const [
      allRawNodes,
      poolEntityTypes,
      poolRelationTypes,
      allLenses,
      allMemberships,
    ] = await Promise.all([
      ctx.db
        .select()
        .from(schema.canonicalNodes)
        .where(eq(schema.canonicalNodes.projectId, ctx.projectId))
        .orderBy(asc(schema.canonicalNodes.createdAt), asc(schema.canonicalNodes.id)),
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
        .from(schema.ontologyLenses)
        .where(eq(schema.ontologyLenses.projectId, ctx.projectId))
        .orderBy(asc(schema.ontologyLenses.sortOrder), asc(schema.ontologyLenses.id)),
      ctx.db
        .select()
        .from(schema.lensTypeMemberships)
        .where(eq(schema.lensTypeMemberships.projectId, ctx.projectId))
        .orderBy(asc(schema.lensTypeMemberships.sortOrder), asc(schema.lensTypeMemberships.id)),
    ]);

    // Build shared + per-lens entity & relation type lookup maps
    const entityTypeAliasMap = new Map<string, typeof poolEntityTypes[number]>();
    for (const et of poolEntityTypes) {
      entityTypeAliasMap.set(et.id.toLowerCase(), et);
      entityTypeAliasMap.set(normalizeBare(et.name), et);
    }
    for (const lens of hydrated.lenses ?? []) {
      for (const et of lens.entityTypes) {
        const base = poolEntityTypes.find((b) => b.id === et.id);
        if (base) {
          entityTypeAliasMap.set(normalizeBare(et.name), base);
        }
      }
    }
    for (const m of allMemberships) {
      if (m.memberKind === 'entity' && m.entityTypeId && m.overrideName) {
        const base = poolEntityTypes.find((b) => b.id === m.entityTypeId);
        if (base) entityTypeAliasMap.set(normalizeBare(m.overrideName), base);
      }
    }

    const relationTypeAliasMap = new Map<string, typeof poolRelationTypes[number]>();
    for (const rt of poolRelationTypes) {
      relationTypeAliasMap.set(rt.id.toLowerCase(), rt);
      relationTypeAliasMap.set(normalizeBare(rt.name), rt);
      relationTypeAliasMap.set(normalizeBare(rt.label), rt);
    }
    for (const lens of hydrated.lenses ?? []) {
      for (const rt of lens.relationTypes) {
        const base = poolRelationTypes.find((b) => b.id === rt.id);
        if (base) {
          relationTypeAliasMap.set(normalizeBare(rt.name), base);
          relationTypeAliasMap.set(normalizeBare(rt.label), base);
        }
      }
    }
    for (const m of allMemberships) {
      if (m.memberKind === 'relation' && m.relationTypeId) {
        const base = poolRelationTypes.find((b) => b.id === m.relationTypeId);
        if (base) {
          if (m.overrideName) relationTypeAliasMap.set(normalizeBare(m.overrideName), base);
          if (m.overrideLabel) relationTypeAliasMap.set(normalizeBare(m.overrideLabel), base);
        }
      }
    }

    const resolveEntityType = (ref: string | null | undefined) => {
      const trimmed = (ref ?? '').trim();
      if (!trimmed) return null;
      return (
        entityTypeAliasMap.get(trimmed.toLowerCase()) ??
        entityTypeAliasMap.get(normalizeBare(trimmed)) ??
        poolEntityTypes.find((et) => normalizeBare(et.name).includes(normalizeBare(trimmed))) ??
        null
      );
    };

    const resolveRelationType = (ref: string | null | undefined) => {
      const trimmed = (ref ?? '').trim();
      if (!trimmed) return null;
      return (
        relationTypeAliasMap.get(trimmed.toLowerCase()) ??
        relationTypeAliasMap.get(normalizeBare(trimmed)) ??
        null
      );
    };

    // Build surviving CanonicalNodeMeta list (hydrated.canonicalNodes + fallback from mentions)
    const survivingNodesMap = new Map<string, CanonicalNodeMeta>();
    for (const cn of hydrated.canonicalNodes ?? []) {
      survivingNodesMap.set(cn.id, {
        ...cn,
        aliases: [...(cn.aliases ?? [])],
      });
    }
    const derivedGraph = deriveKnowledgeGraph(hydrated, true);
    for (const gn of derivedGraph.nodes) {
      if (!survivingNodesMap.has(gn.id)) {
        survivingNodesMap.set(gn.id, {
          id: gn.id,
          canonicalName: gn.name,
          primaryTypeId: gn.entityTypeId,
          aliases: gn.aliases ? [...gn.aliases] : [],
          layoutX: gn.layoutX ?? 470,
          layoutY: gn.layoutY ?? 250,
        });
      }
    }
    const survivingNodes = Array.from(survivingNodesMap.values());
    const governedRelations = hydrated.relations;

    // Phase 2: Compile natural-language governance instruction via LLM OUTSIDE transaction
    let compiledOps: LlmGovernanceOperation[] = [];
    let llmNeedsClarification = false;
    let llmClarificationQuestion: string | null = null;
    let llmReplyText = '';

    if (input.explicitOperation && !prompt) {
      const exp = input.explicitOperation;
      const hasExplicitAbsorbedList = Boolean(
        exp.absorbedNodeIds && exp.absorbedNodeIds.length > 0,
      );
      compiledOps = [
        {
          operationKind: exp.operationKind,
          targetNodeRef: hasExplicitAbsorbedList ? null : exp.targetNodeId ?? null,
          absorbedNodeRefs: exp.absorbedNodeIds ?? null,
          survivorNodeRef: exp.mergedIntoNodeId ?? null,
          newName: exp.newName ?? null,
          newEntityTypeRef: exp.newEntityTypeId ?? null,
          targetEdgeRef: exp.targetEdgeId ?? null,
          fromNodeRef: exp.fromNodeId ?? null,
          toNodeRef: exp.toNodeId ?? null,
          relationTypeRef: exp.relationTypeId ?? null,
          edgeNature: exp.edgeNature ?? null,
          evidenceNote: exp.evidenceNote ?? null,
          judgmentReason: exp.judgmentReason ?? null,
          sliceIds: exp.sliceIds ?? null,
          reason: exp.reason ?? 'Explicit researcher governance command.',
        },
      ];
    } else {
      ctx.emitStep?.('Compiling researcher natural-language governance instruction…');
      const skillDoc = loadSkillMarkdown(SKILL_MD_PATH);

      const lensOverrideNotes: string[] = [];
      for (const lens of hydrated.lenses ?? []) {
        lensOverrideNotes.push(
          `- Lens [${lens.id}] (${lens.name}): entities=[${lens.entityTypes
            .map((e) => `${e.id}:"${e.name}"`)
            .join(', ')}], relations=[${lens.relationTypes
            .map((r) => `${r.id}:"${r.name}"/"${r.label}"`)
            .join(', ')}]`,
        );
      }

      const govPrompt = [
        `Project: ${project.title} (activeLens=${hydrated.activeLensId ?? hydrated.activeLens})`,
        `Selected Graph Item ID: ${selectedItemId ?? 'null'}`,
        input.explicitOperation
          ? `Explicit Hint: ${JSON.stringify(input.explicitOperation)}`
          : null,
        `Researcher Command: ${prompt}`,
        '',
        `Surviving Canonical Nodes (${survivingNodes.length}):`,
        ...survivingNodes.map(
          (n) =>
            `- [${n.id}] "${n.canonicalName}" (type=${n.primaryTypeId}${
              n.aliases && n.aliases.length > 0 ? `, aliases=${JSON.stringify(n.aliases)}` : ''
            })`,
        ),
        '',
        `All Raw Nodes Including Previously Merged (${allRawNodes.length}):`,
        ...allRawNodes
          .filter((r) => r.mergedIntoId !== null)
          .map((r) => `- [${r.id}] "${r.canonicalName}" (mergedInto=${r.mergedIntoId})`),
        '',
        `Governed Active Edges (${governedRelations.length}):`,
        ...governedRelations.map((r) => {
          const rt = poolRelationTypes.find((x) => x.id === r.relationTypeId);
          return `- [${r.id}] (${r.edgeNature ?? 'observed'}, ${r.status}): ${r.fromNodeId} -[${r.relationTypeId}:${rt?.name ?? r.relationTypeId}]-> ${r.toNodeId} | slices=[${r.sliceIds.join(', ')}] | ${r.evidenceNote}`;
        }),
        '',
        `Shared Entity Types: ${poolEntityTypes.map((e) => `${e.id}:"${e.name}"`).join(', ')}`,
        `Shared Relation Types: ${poolRelationTypes
          .map((r) => `${r.id}:"${r.name}" (${r.fromTypeId}->${r.toTypeId})`)
          .join(', ')}`,
        ...(lensOverrideNotes.length > 0 ? ['Per-Lens Display Names:', ...lensOverrideNotes] : []),
      ]
        .filter((line): line is string => line !== null)
        .join('\n');

      const llmRes = await ctx.modelRouter.generateStructured({
        slot: 'fast_extract',
        schemaName: 'graph_governance_plan',
        outputSchema: GraphGovernanceLlmSchema,
        systemInstruction: skillDoc.body,
        userPrompt: govPrompt,
      });

      rawProviderId = llmRes.providerId;
      usedModelId = llmRes.modelId;
      llmNeedsClarification = llmRes.data.needsClarification;
      llmClarificationQuestion = llmRes.data.clarificationQuestion;
      llmReplyText = llmRes.data.replyText;
      compiledOps = llmRes.data.operations;
    }

    // Phase 3: Deterministic Validation, Ambiguity Guard & Cycle Guard (0 DB mutations on failure!)
    const returnClarification = async (question: string): Promise<GraphCuratorOutput> => {
      await recordSkillRun(ctx.db, {
        skillRunId,
        projectExists,
        projectId: ctx.projectId,
        rawMessageId,
        rawProviderId,
        modelId: usedModelId,
        status: 'succeeded',
        inputSummary: { prompt, selectedGraphItemId: selectedItemId ?? null },
        outputSummary: { status: 'clarification_needed', clarificationQuestion: question },
        startedAt,
      });
      return {
        status: 'clarification_needed',
        appliedOverrides: [],
        clarificationQuestion: question,
        replyText: question,
        pageUpdate: null,
        actions: [],
        skillRunId,
        workspace: hydrated,
      };
    };

    if (llmNeedsClarification || compiledOps.length === 0) {
      return returnClarification(
        llmClarificationQuestion?.trim() ||
          llmReplyText.trim() ||
          'Could you clarify which specific node or relation in the graph you would like to update?',
      );
    }

    const mergedIntoChain = new Map<string, string | null>(
      allRawNodes.map((n) => [n.id, n.mergedIntoId ?? null]),
    );
    const rawNodeById = new Map(allRawNodes.map((n) => [n.id, n]));
    const includedSourceIds = new Set(hydrated.sources.filter((source) => source.included).map((source) => source.id));
    const focusedSlices = hydrated.slices.filter((slice) => slice.focused && includedSourceIds.has(slice.sourceId));
    const focusedSliceIds = new Set(focusedSlices.map((sl) => sl.id));
    const sliceSourceMap = new Map(hydrated.slices.map((sl) => [sl.id, sl.sourceId]));
    const sliceFocusByAnchor = new Map(hydrated.slices.map((sl) => [sl.anchorId, sl.focused]));
    const sliceFocusById = new Map(hydrated.slices.map((sl) => [sl.id, sl.focused]));
    const sliceIdByAnchor = new Map(hydrated.slices.map((sl) => [sl.anchorId, sl.id]));

    const getSurvivingNodes = (): CanonicalNodeMeta[] => Array.from(survivingNodesMap.values());
    const validatedActions: ValidatedAction[] = [];
    const plannedRelationTypes = new Map<string, RelationTypeForGovernance>();
    const queuedAbsorbedNodeIds = new Set<string>();

    for (const op of compiledOps) {
      const reason = (op.reason || prompt || 'Researcher graph governance').trim();

      if (op.operationKind === 'merge_nodes' || op.operationKind === 'merge_node') {
        const rawSurvivorRef = op.survivorNodeRef ?? null;
        const rawAbsorbedList = Array.from(
          new Set(
            [
              ...(op.absorbedNodeRefs ?? []),
              ...(op.targetNodeRef ? [op.targetNodeRef] : []),
            ]
              .map((r) => (r ?? '').trim())
              .filter(Boolean),
          ),
        );

        if (!rawSurvivorRef || rawAbsorbedList.length === 0) {
          return returnClarification(
            'Please specify both the surviving target node and the duplicate node(s) to merge into it.',
          );
        }

        // Check raw node ID first (for explicit cycle-guard tests on already-merged chains!), then surviving lookup
        let survivorCandidateId: string;
        const rawSurvRow = !isDeicticNodePhrase(rawSurvivorRef)
          ? rawNodeById.get(rawSurvivorRef.trim())
          : undefined;
        if (rawSurvRow) {
          survivorCandidateId = rawSurvRow.id;
        } else {
          const survOut = resolveSurvivingNode(
            rawSurvivorRef,
            getSurvivingNodes(),
            selectedItemId ?? null,
          );
          if (survOut.kind === 'ambiguous') {
            return returnClarification(
              `Ambiguous merge target "${rawSurvivorRef}": matches ${survOut.candidates
                .map((c) => `"${c.canonicalName}" [${c.id}]`)
                .join(', ')}.`,
            );
          }
          if (survOut.kind === 'not_found') {
            return returnClarification(`Could not find merge target node "${rawSurvivorRef}".`);
          }
          survivorCandidateId = survOut.node.id;
        }

        const mergedInCurrentOp = new Set<string>();
        const mergedSurfacesInCurrentOp = new Set<string>();

        for (const absRef of rawAbsorbedList) {
          let absorbedMeta: CanonicalNodeMeta;
          const rawAbsRow = !isDeicticNodePhrase(absRef)
            ? rawNodeById.get(absRef.trim())
            : undefined;
          if (rawAbsRow) {
            if (mergedInCurrentOp.has(rawAbsRow.id) || queuedAbsorbedNodeIds.has(rawAbsRow.id)) {
              continue;
            }
            const existingMeta = survivingNodesMap.get(rawAbsRow.id);
            absorbedMeta = existingMeta
              ? { ...existingMeta, aliases: [...(existingMeta.aliases ?? [])] }
              : {
                  id: rawAbsRow.id,
                  canonicalName: rawAbsRow.canonicalName,
                  primaryTypeId: rawAbsRow.primaryTypeId,
                  aliases: [...(rawAbsRow.aliases ?? [])],
                  layoutX: rawAbsRow.layoutX,
                  layoutY: rawAbsRow.layoutY,
                };
          } else {
            const absOut = resolveSurvivingNode(
              absRef,
              getSurvivingNodes(),
              selectedItemId ?? null,
            );
            if (absOut.kind === 'ambiguous') {
              return returnClarification(
                `Ambiguous source node "${absRef}": matches ${absOut.candidates
                  .map((c) => `"${c.canonicalName}" [${c.id}]`)
                  .join(', ')}.`,
              );
            }
            if (absOut.kind === 'not_found') {
              return returnClarification(`Could not find node "${absRef}" to merge.`);
            }
            absorbedMeta = {
              ...absOut.node,
              aliases: [...(absOut.node.aliases ?? [])],
            };
          }

          const rootSurvivorId = chaseRootSurvivorId(survivorCandidateId, mergedIntoChain);
          const resolvedViaJustMergedAlias =
            mergedInCurrentOp.size > 0 &&
            (absorbedMeta.id === survivorCandidateId || absorbedMeta.id === rootSurvivorId) &&
            (mergedSurfacesInCurrentOp.has(normalizeBare(absRef)) ||
              mergedSurfacesInCurrentOp.has(normalizeKey(absRef)) ||
              rawAbsorbedList.length > 1);

          if (resolvedViaJustMergedAlias) {
            continue;
          }

          if (absorbedMeta.id === survivorCandidateId) {
            if (rawAbsorbedList.length === 1 && mergedInCurrentOp.size === 0) {
              return returnClarification(
                `Cannot merge node "${absorbedMeta.canonicalName}" [${absorbedMeta.id}] into itself.`,
              );
            }
            continue;
          }

          if (wouldMergeCreateCycle(absorbedMeta.id, survivorCandidateId, mergedIntoChain)) {
            const candName =
              survivingNodesMap.get(survivorCandidateId)?.canonicalName ??
              rawNodeById.get(survivorCandidateId)?.canonicalName ??
              survivorCandidateId;
            return returnClarification(
              `Cycle guard: merging "${absorbedMeta.canonicalName}" [${absorbedMeta.id}] into "${candName}" [${survivorCandidateId}] would create a merge cycle.`,
            );
          }

          // Chase mergedIntoChain to the ultimate unmerged root survivor ID (e.g. D -> A where A -> C resolves to C)
          if (absorbedMeta.id === rootSurvivorId) {
            if (rawAbsorbedList.length === 1 && mergedInCurrentOp.size === 0) {
              return returnClarification(
                `Cannot merge node "${absorbedMeta.canonicalName}" [${absorbedMeta.id}] into itself.`,
              );
            }
            continue;
          }

          if (queuedAbsorbedNodeIds.has(absorbedMeta.id)) {
            continue;
          }
          queuedAbsorbedNodeIds.add(absorbedMeta.id);
          mergedInCurrentOp.add(absorbedMeta.id);
          for (const surf of [
            absorbedMeta.id,
            absorbedMeta.canonicalName,
            ...(absorbedMeta.aliases ?? []),
          ]) {
            const nb = normalizeBare(surf);
            const nk = normalizeKey(surf);
            if (nb) mergedSurfacesInCurrentOp.add(nb);
            if (nk) mergedSurfacesInCurrentOp.add(nk);
          }

          // Remove absorbed node from survivingNodesMap immediately BEFORE folding its aliases into survivor!
          survivingNodesMap.delete(absorbedMeta.id);

          let survivorMeta = survivingNodesMap.get(rootSurvivorId);
          if (!survivorMeta) {
            const rawRoot = rawNodeById.get(rootSurvivorId)!;
            survivorMeta = {
              id: rawRoot.id,
              canonicalName: rawRoot.canonicalName,
              primaryTypeId: rawRoot.primaryTypeId,
              aliases: [...(rawRoot.aliases ?? [])],
              layoutX: rawRoot.layoutX,
              layoutY: rawRoot.layoutY,
            };
            survivingNodesMap.set(rootSurvivorId, survivorMeta);
          }

          mergedIntoChain.set(absorbedMeta.id, rootSurvivorId);
          const finalName = op.newName?.trim() || survivorMeta.canonicalName;
          const aliasSet = new Set<string>([
            ...(survivorMeta.aliases ?? []),
            absorbedMeta.canonicalName,
            ...(absorbedMeta.aliases ?? []),
            ...(finalName !== survivorMeta.canonicalName ? [survivorMeta.canonicalName] : []),
          ]);
          aliasSet.delete(finalName);

          const mergedAliases = Array.from(aliasSet).filter(Boolean);
          survivorMeta.canonicalName = finalName;
          survivorMeta.aliases = [...mergedAliases];

          validatedActions.push({
            kind: 'merge_node',
            absorbedId: absorbedMeta.id,
            survivorId: rootSurvivorId,
            finalSurvivorName: finalName,
            mergedAliases: [...mergedAliases],
            survivorTypeId: survivorMeta.primaryTypeId,
            reason,
          });
        }
      } else if (op.operationKind === 'rename_node') {
        const nextName = (op.newName ?? '').trim();
        if (!nextName) {
          return returnClarification('Please provide a non-empty new name for the node.');
        }
        const nodeOut = resolveSurvivingNode(
          op.targetNodeRef,
          getSurvivingNodes(),
          selectedItemId ?? null,
        );
        if (nodeOut.kind === 'ambiguous') {
          return returnClarification(
            `Ambiguous node "${op.targetNodeRef}": matches ${nodeOut.candidates
              .map((c) => `"${c.canonicalName}" [${c.id}]`)
              .join(', ')}.`,
          );
        }
        if (nodeOut.kind === 'not_found') {
          return returnClarification(
            `Could not find node "${op.targetNodeRef ?? 'selected'}" to rename.`,
          );
        }
        const target = nodeOut.node;
        const aliasSet = new Set<string>(target.aliases ?? []);
        if (target.canonicalName !== nextName) {
          aliasSet.add(target.canonicalName);
        }
        aliasSet.delete(nextName);
        const updatedAliases = Array.from(aliasSet).filter(Boolean);
        target.canonicalName = nextName;
        target.aliases = [...updatedAliases];
        validatedActions.push({
          kind: 'rename_node',
          targetNodeId: target.id,
          newName: nextName,
          updatedAliases,
          reason,
        });
      } else if (op.operationKind === 'retype_node') {
        const nodeOut = resolveSurvivingNode(
          op.targetNodeRef,
          getSurvivingNodes(),
          selectedItemId ?? null,
        );
        if (nodeOut.kind === 'ambiguous') {
          return returnClarification(
            `Ambiguous node "${op.targetNodeRef}": matches ${nodeOut.candidates
              .map((c) => `"${c.canonicalName}" [${c.id}]`)
              .join(', ')}.`,
          );
        }
        if (nodeOut.kind === 'not_found') {
          return returnClarification(
            `Could not find node "${op.targetNodeRef ?? 'selected'}" to reclassify.`,
          );
        }
        const targetEt = resolveEntityType(op.newEntityTypeRef);
        if (!targetEt) {
          return returnClarification(
            `Entity type "${op.newEntityTypeRef ?? ''}" does not exist in the ontology pool. Available types: ${poolEntityTypes
              .map((e) => e.name)
              .join(', ')}.`,
          );
        }
        nodeOut.node.primaryTypeId = targetEt.id;
        validatedActions.push({
          kind: 'retype_node',
          targetNodeId: nodeOut.node.id,
          newEntityTypeId: targetEt.id,
          newEntityTypeName: targetEt.name,
          reason,
        });
      } else if (op.operationKind === 'delete_node') {
        const nodeOut = resolveSurvivingNode(
          op.targetNodeRef,
          getSurvivingNodes(),
          selectedItemId ?? null,
        );
        if (nodeOut.kind === 'ambiguous') {
          return returnClarification(
            `Ambiguous node "${op.targetNodeRef}": matches ${nodeOut.candidates
              .map((c) => `"${c.canonicalName}" [${c.id}]`)
              .join(', ')}.`,
          );
        }
        if (nodeOut.kind === 'not_found') {
          return returnClarification(
            `Could not find node "${op.targetNodeRef ?? 'selected'}" to remove.`,
          );
        }
        survivingNodesMap.delete(nodeOut.node.id);
        validatedActions.push({
          kind: 'delete_node',
          targetNodeId: nodeOut.node.id,
          targetNodeName: nodeOut.node.canonicalName,
          reason,
        });
      } else if (op.operationKind === 'delete_edge') {
        const edgeOut = resolveGovernedEdge({
          targetEdgeRef: op.targetEdgeRef,
          fromNodeRef: op.fromNodeRef,
          toNodeRef: op.toNodeRef,
          relationTypeRef: op.relationTypeRef,
          prompt,
          relations: governedRelations,
          nodes: getSurvivingNodes(),
          relationTypes: poolRelationTypes,
          slices: hydrated.slices,
          relationTypeLookup: (ref) => resolveRelationType(ref)?.id ?? null,
          selectedGraphItemId: selectedItemId ?? null,
          isMultiOperationBatch: compiledOps.length > 1,
          operationKind: 'delete_edge',
        });
        if (edgeOut.kind === 'ambiguous') {
          return returnClarification(
            `Multiple edges match (${edgeOut.candidates
              .map((e) => `[${e.id}] ${e.fromNodeId} -> ${e.toNodeId}`)
              .join(', ')}). Please specify which edge to remove.`,
          );
        }
        if (edgeOut.kind === 'not_found') {
          return returnClarification(
            `Could not locate the target relation to remove.`,
          );
        }
        validatedActions.push({
          kind: 'delete_edge',
          targetEdgeId: edgeOut.edge.id,
          fromNodeId: edgeOut.edge.fromNodeId,
          relationTypeId: edgeOut.edge.relationTypeId,
          toNodeId: edgeOut.edge.toNodeId,
          reason,
        });
      } else if (op.operationKind === 'set_edge_nature') {
        const nextNature: EdgeNature = op.edgeNature ?? 'observed';
        const edgeOut = resolveGovernedEdge({
          targetEdgeRef: op.targetEdgeRef,
          fromNodeRef: op.fromNodeRef,
          toNodeRef: op.toNodeRef,
          relationTypeRef: op.relationTypeRef,
          prompt,
          relations: governedRelations,
          nodes: getSurvivingNodes(),
          relationTypes: poolRelationTypes,
          slices: hydrated.slices,
          relationTypeLookup: (ref) => resolveRelationType(ref)?.id ?? null,
          selectedGraphItemId: selectedItemId ?? null,
          isMultiOperationBatch: compiledOps.length > 1,
          operationKind: 'set_edge_nature',
        });
        if (edgeOut.kind === 'ambiguous') {
          return returnClarification(
            `Multiple edges match (${edgeOut.candidates
              .map((e) => `[${e.id}] ${e.fromNodeId} -> ${e.toNodeId}`)
              .join(', ')}). Please specify which edge to update.`,
          );
        }
        if (edgeOut.kind === 'not_found') {
          return returnClarification(
            `Could not locate the target relation to update.`,
          );
        }
        const nextStatus: VerificationStatus =
          nextNature === 'observed' ? 'verified' : 'suggested';
        validatedActions.push({
          kind: 'set_edge_nature',
          targetEdgeId: edgeOut.edge.id,
          fromNodeId: edgeOut.edge.fromNodeId,
          relationTypeId: edgeOut.edge.relationTypeId,
          toNodeId: edgeOut.edge.toNodeId,
          edgeNature: nextNature,
          status: nextStatus,
          evidenceNote: op.evidenceNote?.trim() || null,
          judgmentReason: op.judgmentReason?.trim() || null,
          reason,
        });
      } else if (op.operationKind === 'add_edge') {
        const currentNodes = getSurvivingNodes();
        const fromOut = resolveSurvivingNode(
          op.fromNodeRef,
          currentNodes,
          selectedItemId ?? null,
        );
        const toOut = resolveSurvivingNode(
          op.toNodeRef,
          currentNodes,
          selectedItemId ?? null,
        );
        if (fromOut.kind === 'ambiguous') {
          return returnClarification(
            `Ambiguous source node "${op.fromNodeRef}": matches ${fromOut.candidates
              .map((c) => `"${c.canonicalName}" [${c.id}]`)
              .join(', ')}.`,
          );
        }
        if (toOut.kind === 'ambiguous') {
          return returnClarification(
            `Ambiguous target node "${op.toNodeRef}": matches ${toOut.candidates
              .map((c) => `"${c.canonicalName}" [${c.id}]`)
              .join(', ')}.`,
          );
        }
        if (fromOut.kind === 'not_found' || toOut.kind === 'not_found') {
          return returnClarification(
            `Could not resolve both endpoint nodes ("${op.fromNodeRef ?? '?'}" -> "${op.toNodeRef ?? '?'}") for adding a relation.`,
          );
        }
        if (fromOut.node.id === toOut.node.id) {
          return returnClarification(
            `Cannot add a self-loop relation on "${fromOut.node.canonicalName}".`,
          );
        }

        const relationRef = op.relationTypeRef?.trim();
        if (!relationRef) {
          return returnClarification(
            'Please specify the relation type to connect the two entities.',
          );
        }

        let relationType: RelationTypeForGovernance | null = resolveRelationType(relationRef);
        let mintNewRelationType: RelationTypeForGovernance | null = null;
        if (!relationType) {
          const upperName = formatRelationUpperName(relationRef);
          const mintedId = `rt-${projHash}-${deterministicSlug(upperName, 'user-rt')}`;
          relationType = plannedRelationTypes.get(mintedId) ?? null;
          if (
            (relationType && relationType.name !== upperName) ||
            poolRelationTypes.some((type) => type.id === mintedId)
          ) {
            return returnClarification(`Please choose a distinct name for relation "${relationRef}".`);
          }
          if (!relationType) {
            relationType = {
              id: mintedId,
              name: upperName,
              label: Array.from(relationRef.toLowerCase().replace(/_/g, ' ')).slice(0, 24).join('') || 'relates to',
              fromTypeId: fromOut.node.primaryTypeId,
              toTypeId: toOut.node.primaryTypeId,
              isSymmetric: false,
            };
            plannedRelationTypes.set(mintedId, relationType);
            mintNewRelationType = relationType;
          }
        }

        const fromType = fromOut.node.primaryTypeId;
        const toType = toOut.node.primaryTypeId;
        const matchesDirection = relationType.fromTypeId === fromType && relationType.toTypeId === toType;
        const matchesSymmetricDirection = relationType.isSymmetric &&
          relationType.fromTypeId === toType && relationType.toTypeId === fromType;
        if (!matchesDirection && !matchesSymmetricDirection) {
          return returnClarification(
            `The relation "${relationType.label}" does not connect these entity types. Which relation should connect them?`,
          );
        }

        // Use cited in-scope evidence or existing evidence attached to the endpoints.
        const citedFocusedSlices = (op.sliceIds ?? [])
          .map((s) => s.trim())
          .filter((s) => focusedSliceIds.has(s));
        if (op.sliceIds?.length && citedFocusedSlices.length === 0) {
          return returnClarification('Which focused evidence slice supports this relation? The cited slices are unavailable in the current focus.');
        }

        const endpointMentions = hydrated.mentions.filter((mention) => {
          const isEndpoint =
            mention.canonicalNodeId === fromOut.node.id || mention.canonicalNodeId === toOut.node.id;
          return (
            isEndpoint && mention.status !== 'rejected' &&
            isMentionInFocusedSlice(mention, includedSourceIds, sliceFocusByAnchor, sliceFocusById)
          );
        });
        const endpointFocusedSlices = new Set<string>();
        for (const mention of endpointMentions) {
          const anchorId = mention.anchorId ?? mention.segmentId ?? mention.regionId;
          const sliceId = mention.sliceId && sliceSourceMap.has(mention.sliceId)
            ? mention.sliceId
            : anchorId ? sliceIdByAnchor.get(anchorId) : undefined;
          if (sliceId && focusedSliceIds.has(sliceId)) endpointFocusedSlices.add(sliceId);
        }

        const finalSliceIds = citedFocusedSlices.length > 0
          ? Array.from(new Set(citedFocusedSlices))
          : Array.from(endpointFocusedSlices).slice(0, 3);

        const finalSourceIds = Array.from(
          new Set(
            finalSliceIds
              .map((sid) => sliceSourceMap.get(sid))
              .filter((s): s is string => Boolean(s)),
          ),
        );
        if (finalSourceIds.length === 0) {
          finalSourceIds.push(...new Set(endpointMentions.map((mention) => mention.sourceId)));
        }
        if (finalSourceIds.length === 0) {
          return returnClarification('Which focused evidence slice supports this relation?');
        }

        const edgeNature: EdgeNature = op.edgeNature ?? 'observed';
        const status: VerificationStatus =
          edgeNature === 'observed' ? 'verified' : 'suggested';
        const targetEdgeId = `REL-USER-${projHash}-${shortHash(
          `${fromOut.node.id}|${relationType.id}|${toOut.node.id}|${Date.now()}`,
          6,
        ).toUpperCase()}`;

        validatedActions.push({
          kind: 'add_edge',
          targetEdgeId,
          fromNodeId: fromOut.node.id,
          toNodeId: toOut.node.id,
          relationTypeId: relationType.id,
          mintNewRelationType,
          edgeNature,
          status,
          evidenceNote:
            op.evidenceNote?.trim() ||
            `Researcher-curated relation: ${fromOut.node.canonicalName} -> ${toOut.node.canonicalName}.`,
          sliceIds: finalSliceIds,
          sourceIds: finalSourceIds,
          reason,
        });
      }
    }

    if (validatedActions.length === 0) {
      return returnClarification(
        'No valid governance operations could be resolved from that request.',
      );
    }

    ctx.emitStep?.('Recording immutable user_graph_overrides & synchronizing base graph…');

    const appliedOverrides: UserGraphOverrideRecord[] = [];
    const activeLensRow =
      allLenses.find((l) => l.slug === project.activeLensId || l.id === project.activeLensId) ??
      null;

    await ctx.db.transaction(async (tx) => {
      // Commit new relation types, immutable overrides, and base graph changes together.
      for (const act of validatedActions) {
        if (act.kind === 'add_edge' && act.mintNewRelationType) {
          const m = act.mintNewRelationType;
          await tx
            .insert(schema.ontologyRelationTypes)
            .values({
              id: m.id,
              projectId: ctx.projectId,
              name: m.name,
              label: m.label,
              fromTypeId: m.fromTypeId,
              toTypeId: m.toTypeId,
              description: `User-curated relation ${m.name}.`,
              isSymmetric: m.isSymmetric,
              origin: 'user',
              sortOrder: poolRelationTypes.length + 1,
            })
            .onConflictDoNothing();
        }
      }

      for (const act of validatedActions) {
        if (act.kind === 'merge_node') {
          const rec = await recordUserGraphOverride(tx, {
            projectId: ctx.projectId,
            overrideKind: 'merge_node',
            targetNodeId: act.absorbedId,
            mergedIntoNodeId: act.survivorId,
            payload: {
              aliases: act.mergedAliases,
              ...(act.finalSurvivorName ? { newName: act.finalSurvivorName } : {}),
            },
            reason: act.reason,
          });
          appliedOverrides.push(rec);
        } else if (act.kind === 'rename_node') {
          const rec = await recordUserGraphOverride(tx, {
            projectId: ctx.projectId,
            overrideKind: 'rename_node',
            targetNodeId: act.targetNodeId,
            payload: {
              newName: act.newName,
              aliases: act.updatedAliases,
            },
            reason: act.reason,
          });
          appliedOverrides.push(rec);
        } else if (act.kind === 'retype_node') {
          const rec = await recordUserGraphOverride(tx, {
            projectId: ctx.projectId,
            overrideKind: 'retype_node',
            targetNodeId: act.targetNodeId,
            payload: {
              newEntityTypeId: act.newEntityTypeId,
            },
            reason: act.reason,
          });
          appliedOverrides.push(rec);
        } else if (act.kind === 'delete_node') {
          const rec = await recordUserGraphOverride(tx, {
            projectId: ctx.projectId,
            overrideKind: 'delete_node',
            targetNodeId: act.targetNodeId,
            reason: act.reason,
          });
          appliedOverrides.push(rec);
        } else if (act.kind === 'delete_edge') {
          const rec = await recordUserGraphOverride(tx, {
            projectId: ctx.projectId,
            overrideKind: 'delete_edge',
            targetEdgeId: act.targetEdgeId,
            fromNodeId: act.fromNodeId,
            relationTypeId: act.relationTypeId,
            toNodeId: act.toNodeId,
            reason: act.reason,
          });
          appliedOverrides.push(rec);
        } else if (act.kind === 'set_edge_nature') {
          const rec = await recordUserGraphOverride(tx, {
            projectId: ctx.projectId,
            overrideKind: 'set_edge_nature',
            targetEdgeId: act.targetEdgeId,
            fromNodeId: act.fromNodeId,
            relationTypeId: act.relationTypeId,
            toNodeId: act.toNodeId,
            payload: {
              edgeNature: act.edgeNature,
              status: act.status,
              ...(act.evidenceNote ? { evidenceNote: act.evidenceNote } : {}),
              ...(act.judgmentReason ? { judgmentReason: act.judgmentReason } : {}),
            },
            reason: act.reason,
          });
          appliedOverrides.push(rec);
        } else if (act.kind === 'add_edge') {
          const rec = await recordUserGraphOverride(tx, {
            projectId: ctx.projectId,
            overrideKind: 'add_edge',
            targetEdgeId: act.targetEdgeId,
            fromNodeId: act.fromNodeId,
            relationTypeId: act.relationTypeId,
            toNodeId: act.toNodeId,
            payload: {
              edgeNature: act.edgeNature,
              status: act.status,
              evidenceNote: act.evidenceNote,
              sliceIds: act.sliceIds,
              sourceIds: act.sourceIds,
              confidence: 1.0,
            },
            reason: act.reason,
          });
          appliedOverrides.push(rec);
        }
      }

      const now = new Date();
      let nextSelectedItemId: string | null | undefined = undefined;

      const ensureEntityInActiveLens = async (entityTypeId: string) => {
        if (!activeLensRow) return;
        const existing = await tx
          .select({ id: schema.lensTypeMemberships.id })
          .from(schema.lensTypeMemberships)
          .where(
            and(
              eq(schema.lensTypeMemberships.lensId, activeLensRow.id),
              eq(schema.lensTypeMemberships.memberKind, 'entity'),
              eq(schema.lensTypeMemberships.entityTypeId, entityTypeId),
            ),
          )
          .limit(1);
        if (existing.length === 0) {
          await tx.insert(schema.lensTypeMemberships).values({
            id: `ltm-${projHash}-${activeLensRow.slug}-ent-${shortHash(`${entityTypeId}-${Date.now()}`, 6)}`,
            projectId: ctx.projectId,
            lensId: activeLensRow.id,
            memberKind: 'entity',
            entityTypeId,
            relationTypeId: null,
            overrideName: null,
            overrideLabel: null,
            overrideDescription: null,
            overrideExamples: null,
            sortOrder: 99,
          });
        }
      };

      const ensureRelationInActiveLens = async (relationTypeId: string) => {
        if (!activeLensRow) return;
        const rtRows = await tx
          .select()
          .from(schema.ontologyRelationTypes)
          .where(eq(schema.ontologyRelationTypes.id, relationTypeId))
          .limit(1);
        if (rtRows[0]) {
          await ensureEntityInActiveLens(rtRows[0].fromTypeId);
          await ensureEntityInActiveLens(rtRows[0].toTypeId);
        }
        const existing = await tx
          .select({ id: schema.lensTypeMemberships.id })
          .from(schema.lensTypeMemberships)
          .where(
            and(
              eq(schema.lensTypeMemberships.lensId, activeLensRow.id),
              eq(schema.lensTypeMemberships.memberKind, 'relation'),
              eq(schema.lensTypeMemberships.relationTypeId, relationTypeId),
            ),
          )
          .limit(1);
        if (existing.length === 0) {
          await tx.insert(schema.lensTypeMemberships).values({
            id: `ltm-${projHash}-${activeLensRow.slug}-rel-${shortHash(`${relationTypeId}-${Date.now()}`, 6)}`,
            projectId: ctx.projectId,
            lensId: activeLensRow.id,
            memberKind: 'relation',
            entityTypeId: null,
            relationTypeId,
            overrideName: null,
            overrideLabel: null,
            overrideDescription: null,
            overrideExamples: null,
            sortOrder: 99,
          });
        }
      };

      for (const act of validatedActions) {
        if (act.kind === 'merge_node') {
          const txNodeRows = await tx
            .select({
              id: schema.canonicalNodes.id,
              canonicalName: schema.canonicalNodes.canonicalName,
              aliases: schema.canonicalNodes.aliases,
              primaryTypeId: schema.canonicalNodes.primaryTypeId,
              mergedIntoId: schema.canonicalNodes.mergedIntoId,
            })
            .from(schema.canonicalNodes)
            .where(eq(schema.canonicalNodes.projectId, ctx.projectId));

          const txChain = new Map<string, string | null>(
            txNodeRows.map((n) => [n.id, n.mergedIntoId ?? mergedIntoChain.get(n.id) ?? null]),
          );
          const rootSurvivorId = chaseRootSurvivorId(act.survivorId, txChain);
          const rootRow = txNodeRows.find((n) => n.id === rootSurvivorId);
          const rootFinalName =
            rootSurvivorId === act.survivorId
              ? act.finalSurvivorName
              : rootRow?.canonicalName ?? act.finalSurvivorName;
          const rootTypeId = rootRow?.primaryTypeId ?? act.survivorTypeId;

          const groupNodes = txNodeRows.filter(
            (n) => chaseRootSurvivorId(n.id, txChain) === rootSurvivorId,
          );
          const groupNodeIds = groupNodes.map((n) => n.id);

          const fullAliasSet = new Set<string>(act.mergedAliases);
          for (const gn of groupNodes) {
            if (gn.id !== rootSurvivorId && gn.canonicalName) {
              fullAliasSet.add(gn.canonicalName);
            }
            for (const a of gn.aliases ?? []) {
              if (a) fullAliasSet.add(a);
            }
          }
          fullAliasSet.delete(rootFinalName);
          const finalRootAliases = Array.from(fullAliasSet).filter(Boolean);

          // Never DELETE absorbed canonical_nodes row (merged_into_id was already set by recordUserGraphOverride)
          await tx
            .update(schema.canonicalNodes)
            .set({
              canonicalName: rootFinalName,
              aliases: finalRootAliases,
              updatedAt: now,
            })
            .where(eq(schema.canonicalNodes.id, rootSurvivorId));

          if (groupNodeIds.length > 0) {
            await tx
              .update(schema.entityMentions)
              .set({
                canonicalNodeId: rootSurvivorId,
                canonicalName: rootFinalName,
                entityTypeId: rootTypeId,
                updatedAt: now,
              })
              .where(
                and(
                  eq(schema.entityMentions.projectId, ctx.projectId),
                  inArray(schema.entityMentions.canonicalNodeId, groupNodeIds),
                ),
              );
          }

          // Rewrite active relation_triples endpoints through full transitive chain, drop self-loops, and deduplicate parallel triples
          const projTriples = await tx
            .select()
            .from(schema.relationTriples)
            .where(
              and(
                eq(schema.relationTriples.projectId, ctx.projectId),
                eq(schema.relationTriples.active, true),
              ),
            );

          for (const t of projTriples) {
            const nextFrom = chaseRootSurvivorId(t.fromNodeId, txChain);
            const nextTo = chaseRootSurvivorId(t.toNodeId, txChain);
            if (nextFrom === nextTo) {
              await tx
                .update(schema.relationTriples)
                .set({ active: false, updatedAt: now })
                .where(eq(schema.relationTriples.id, t.id));
            } else if (nextFrom !== t.fromNodeId || nextTo !== t.toNodeId) {
              await tx
                .update(schema.relationTriples)
                .set({
                  fromNodeId: nextFrom,
                  toNodeId: nextTo,
                  updatedAt: now,
                })
                .where(eq(schema.relationTriples.id, t.id));
            }
          }

          // Deduplicate parallel active triples after transitive endpoint rewrite
          const rewrittenTriples = await tx
            .select()
            .from(schema.relationTriples)
            .where(
              and(
                eq(schema.relationTriples.projectId, ctx.projectId),
                eq(schema.relationTriples.active, true),
                eq(schema.relationTriples.isStagedPreset, false),
              ),
            );

          const groups = new Map<string, typeof rewrittenTriples>();
          for (const t of rewrittenTriples) {
            const key = `${t.fromNodeId}|${t.relationTypeId}|${t.toNodeId}`;
            const g = groups.get(key) ?? [];
            g.push(t);
            groups.set(key, g);
          }

          for (const g of groups.values()) {
            if (g.length <= 1) continue;
            g.sort((a, b) => {
              const rank = (x: typeof a) =>
                (x.origin === 'user' ? 100 : 0) +
                (x.status === 'verified' ? 10 : 0) +
                x.confidence;
              return rank(b) - rank(a);
            });
            const winner = g[0]!;
            const losers = g.slice(1);
            const unionSources = Array.from(
              new Set(g.flatMap((x) => x.sourceIds ?? [])),
            );

            await tx
              .update(schema.relationTriples)
              .set({ sourceIds: unionSources, updatedAt: now })
              .where(eq(schema.relationTriples.id, winner.id));

            for (const loser of losers) {
              const loserSlices = await tx
                .select()
                .from(schema.tripleSlices)
                .where(eq(schema.tripleSlices.tripleId, loser.id));
              for (const ls of loserSlices) {
                await tx
                  .insert(schema.tripleSlices)
                  .values({
                    id: `ts-${winner.id}-${ls.sliceId}`,
                    projectId: ctx.projectId,
                    tripleId: winner.id,
                    sliceId: ls.sliceId,
                    sourceId: ls.sourceId,
                    sortOrder: ls.sortOrder,
                  })
                  .onConflictDoNothing();
              }
              await tx
                .update(schema.relationTriples)
                .set({ active: false, updatedAt: now })
                .where(eq(schema.relationTriples.id, loser.id));
            }
          }

          nextSelectedItemId = rootSurvivorId;
        } else if (act.kind === 'rename_node') {
          await tx
            .update(schema.canonicalNodes)
            .set({
              canonicalName: act.newName,
              aliases: act.updatedAliases,
              updatedAt: now,
            })
            .where(eq(schema.canonicalNodes.id, act.targetNodeId));

          await tx
            .update(schema.entityMentions)
            .set({
              canonicalName: act.newName,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.entityMentions.projectId, ctx.projectId),
                eq(schema.entityMentions.canonicalNodeId, act.targetNodeId),
              ),
            );
          nextSelectedItemId = act.targetNodeId;
        } else if (act.kind === 'retype_node') {
          await ensureEntityInActiveLens(act.newEntityTypeId);
          await tx
            .update(schema.canonicalNodes)
            .set({
              primaryTypeId: act.newEntityTypeId,
              updatedAt: now,
            })
            .where(eq(schema.canonicalNodes.id, act.targetNodeId));

          await tx
            .update(schema.entityMentions)
            .set({
              entityTypeId: act.newEntityTypeId,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.entityMentions.projectId, ctx.projectId),
                eq(schema.entityMentions.canonicalNodeId, act.targetNodeId),
              ),
            );
          nextSelectedItemId = act.targetNodeId;
        } else if (act.kind === 'delete_node') {
          await tx
            .update(schema.relationTriples)
            .set({ active: false, status: 'rejected', updatedAt: now })
            .where(
              and(
                eq(schema.relationTriples.projectId, ctx.projectId),
                eq(schema.relationTriples.fromNodeId, act.targetNodeId),
              ),
            );
          await tx
            .update(schema.relationTriples)
            .set({ active: false, status: 'rejected', updatedAt: now })
            .where(
              and(
                eq(schema.relationTriples.projectId, ctx.projectId),
                eq(schema.relationTriples.toNodeId, act.targetNodeId),
              ),
            );
          if (selectedItemId === act.targetNodeId) {
            nextSelectedItemId = null;
          }
        } else if (act.kind === 'delete_edge') {
          await tx
            .update(schema.relationTriples)
            .set({ active: false, status: 'rejected', updatedAt: now })
            .where(eq(schema.relationTriples.id, act.targetEdgeId));
          if (selectedItemId === act.targetEdgeId) {
            nextSelectedItemId = null;
          }
        } else if (act.kind === 'set_edge_nature') {
          const trustTier = act.edgeNature === 'observed' ? 'routine' : 'high_stakes';
          await tx
            .update(schema.relationTriples)
            .set({
              edgeNature: act.edgeNature,
              status: act.status,
              trustTier,
              ...(act.evidenceNote ? { evidenceNote: act.evidenceNote } : {}),
              ...(act.judgmentReason ? { judgmentReason: act.judgmentReason } : {}),
              updatedAt: now,
            })
            .where(eq(schema.relationTriples.id, act.targetEdgeId));

          if (act.edgeNature === 'observed') {
            await tx
              .update(schema.entityMentions)
              .set({ status: 'verified', updatedAt: now })
              .where(
                and(
                  eq(schema.entityMentions.projectId, ctx.projectId),
                  inArray(schema.entityMentions.canonicalNodeId, [act.fromNodeId, act.toNodeId]),
                  eq(schema.entityMentions.status, 'suggested'),
                ),
              );
          }
          nextSelectedItemId = act.targetEdgeId;
        } else if (act.kind === 'add_edge') {
          const fromNodeMeta = survivingNodesMap.get(act.fromNodeId);
          const toNodeMeta = survivingNodesMap.get(act.toNodeId);
          if (fromNodeMeta) await ensureEntityInActiveLens(fromNodeMeta.primaryTypeId);
          if (toNodeMeta) await ensureEntityInActiveLens(toNodeMeta.primaryTypeId);
          await ensureRelationInActiveLens(act.relationTypeId);

          const trustTier = act.edgeNature === 'observed' ? 'routine' : 'high_stakes';
          await tx.insert(schema.relationTriples).values({
            id: act.targetEdgeId,
            projectId: ctx.projectId,
            relationTypeId: act.relationTypeId,
            fromNodeId: act.fromNodeId,
            toNodeId: act.toNodeId,
            edgeNature: act.edgeNature,
            status: act.status,
            trustTier,
            evidenceNote: act.evidenceNote,
            judgmentReason: null,
            confidence: 1.0,
            sourceIds: act.sourceIds,
            active: true,
            origin: 'user',
            isStagedPreset: false,
            presetId: null,
            createdAt: now,
            updatedAt: now,
          });

          for (let sIdx = 0; sIdx < act.sliceIds.length; sIdx++) {
            const sid = act.sliceIds[sIdx]!;
            const srcId = sliceSourceMap.get(sid) ?? act.sourceIds[0];
            if (srcId) {
              await tx
                .insert(schema.tripleSlices)
                .values({
                  id: `ts-${act.targetEdgeId}-${sid}`,
                  projectId: ctx.projectId,
                  tripleId: act.targetEdgeId,
                  sliceId: sid,
                  sourceId: srcId,
                  sortOrder: sIdx,
                })
                .onConflictDoNothing();
            }
          }

          if (act.edgeNature === 'observed') {
            await tx
              .update(schema.entityMentions)
              .set({ status: 'verified', updatedAt: now })
              .where(
                and(
                  eq(schema.entityMentions.projectId, ctx.projectId),
                  inArray(schema.entityMentions.canonicalNodeId, [act.fromNodeId, act.toNodeId]),
                  eq(schema.entityMentions.status, 'suggested'),
                ),
              );
          }

          nextSelectedItemId = act.targetEdgeId;
        }
      }

      const prevUi = project.uiStateJson ?? {};
      const summaryText = `Applied ${appliedOverrides.length} graph governance update(s) and locked in user_graph_overrides.`;
      await tx
        .update(schema.projects)
        .set({
          uiStateJson: {
            ...prevUi,
            ...(nextSelectedItemId !== undefined
              ? { selectedGraphItemId: nextSelectedItemId }
              : {}),
            notice: summaryText,
            seq: (prevUi.seq ?? 1) + 1,
          },
          updatedAt: now,
        })
        .where(eq(schema.projects.id, ctx.projectId));
    });

    // Phase 6: Re-hydrate & record telemetry OUTSIDE transaction
    const workspace = await hydrateWorkspaceState(ctx.db, ctx.projectId);
    const pageSummary = `Applied ${appliedOverrides.length} natural-language graph governance rule(s).`;

    await recordSkillRun(ctx.db, {
      skillRunId,
      projectExists,
      projectId: ctx.projectId,
      rawMessageId,
      rawProviderId,
      modelId: usedModelId,
      status: 'succeeded',
      inputSummary: {
        prompt,
        selectedGraphItemId: selectedItemId ?? null,
      },
      outputSummary: {
        status: 'applied',
        overrideCount: appliedOverrides.length,
        overrideKinds: appliedOverrides.map((o) => o.overrideKind),
      },
      startedAt,
    });

    const actions: AgentActionChip[] = [
      {
        id: 'act-cur-synth',
        label: 'Synthesize Grounded Deliverable',
        actionType: 'generate_artifact',
        payload: 'framework',
      },
    ];

    return {
      status: 'applied',
      appliedOverrides,
      clarificationQuestion: null,
      replyText: llmReplyText.trim() || pageSummary,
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
        prompt,
        selectedGraphItemId: rawInput?.selectedGraphItemId ?? null,
      },
      outputSummary: {},
      errorMessage: errMsg,
      startedAt,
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
