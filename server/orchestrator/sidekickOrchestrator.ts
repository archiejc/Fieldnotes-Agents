import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type {
  AgentActionChip,
  AgentMessage,
  DeliverableKind,
  EdgeNature,
  EntityColorKey,
  GeneratedArtifact,
  GraphCanvasFilter,
  ModelOnboardingStatus,
  OntologyLensConfig,
  PageUpdateNotice,
  SidekickExplicitAction,
  SidekickSseEventMap,
  SidekickSseEventName,
  SidekickStreamRequest,
  StageId,
  StudioState,
  TaskModelSlot,
  UserGraphOverrideKind,
} from '../../src/domain/apiTypes';
import { deriveKnowledgeGraph } from '../../src/domain/workspace';
import { schema, type AppDatabase } from '../db/client';
import type { ProjectUiStateJson } from '../db/schema';
import { ingestCase04Preset, LensNotFoundError, ProjectNotFoundError, SourceNotFoundError, switchProjectLens } from '../db/workspaceHydrator';
import {
  findDuplicateSourceGroupsInProject,
  matchSourcesByTargetCandidates,
  restoreSourceInDb,
  softDeleteConfirmedDuplicateSourcesInDb,
  softDeleteSourceInDb,
  SourceNotTrashedError,
  SourceRestoreAmbiguousError,
  SourceRestoreBatchMismatchError,
  TrashEmptyError,
} from '../db/sourceLifecycle';
import { enrichWorkspaceNonSeedSlices, HttpRequestError, hydrateEnrichedWorkspace } from '../routes/projects';
import type { ExplicitGovernanceOperation } from '../skills/graph-curator/schema';
import { isModelOnboardingIntent } from '../skills/model-onboarding/schema';
import { CurateFirstGateError, OntologyValidationError } from '../skills/ontology-architect/handler';
import type { ExplicitEvolutionHint } from '../skills/ontology-architect/schema';
import { defaultSkillRegistry, type SkillRegistry } from '../skills/registry';
import { ModelNotConfiguredError, type ModelRouterInterface, type SkillExecutionContext } from '../skills/types';
import type { BlobStorageAdapter } from '../storage/blobStorage';
import type { ProjectMirrorService } from '../storage/projectMirror';
import {
  createStreamingSurfaceSanitizer,
  sanitizeArtifactSurface,
  sanitizeResearcherSurfaceText,
  sanitizeWorkspaceSurface,
} from '../harness/surfaceSanitizer';
import { detectStage03KgBuildIntent, runAutonomousAgentTurn } from './agentHarness';
import { EDGE_NATURES, ENTITY_COLORS, isPlainObject, runKgBuildChain, updateProjectStageAndUi } from './orchShared';
import {
  classifyTurnWritePolicy,
  detectStage01BlockedDeleteGuard,
  detectStage01SourceLifecycleIntent,
  detectStage03GovernanceAdjudicationIntent,
  detectStage04SynthesisIntent,
  getSourceTargetCandidates,
  hasConditionalOrDeferredQualifier,
  hasNegatedDirective,
  isReportExplanationOrReadOnlyInquiry,
  isUnpunctuatedOrExplicitQuestion,
} from './stageIntentDetectors';

export class SidekickValidationError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  constructor(message: string, code = 'BAD_REQUEST', statusCode = 400) {
    super(message);
    this.name = 'SidekickValidationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function sanitizeWellFormedUtf16(input: string): string {
  if (!/[\uD800-\uDFFF]/.test(input)) return input;
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += input.slice(i, i + 2);
        i += 1;
      } else out += '\uFFFD';
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else out += input[i]!;
  }
  return out;
}

export function sliceWellFormedUtf16(input: string, maxUnits: number): string {
  const wf = sanitizeWellFormedUtf16(input);
  if (maxUnits <= 0) return '';
  if (wf.length <= maxUnits) return wf;
  const cut = wf.slice(0, maxUnits);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

export function formatSafePrimitive(value: unknown): string {
  if (typeof value === 'string') return sliceWellFormedUtf16(value, 120);
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return Array.isArray(value) ? '[invalid array]' : '[invalid non-primitive]';
}

export function containsNullByte(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\0');
  if (Array.isArray(value)) return value.some(containsNullByte);
  if (typeof value === 'object' && value !== null && !Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    return Object.entries(value).some(([k, v]) => k.includes('\0') || containsNullByte(v));
  }
  return false;
}

export function scrubSafeErrorMessage(rawMessage: unknown, fallback: string): string {
  const trimmed = sanitizeWellFormedUtf16((typeof rawMessage === 'string' ? rawMessage : '').trim());
  if (!trimmed) return fallback;
  const m = trimmed.match(/\bFailed query:/i);
  if (m && m.index !== undefined) return m.index === 0 ? fallback : trimmed.slice(0, m.index).trim() || fallback;
  return trimmed;
}

export type SidekickSseEmitter = <K extends SidekickSseEventName>(event: K, data: SidekickSseEventMap[K]) => void;

export interface ParsedSidekickStreamInput {
  prompt: string;
  stage: StageId;
  selectedGraphItemId: string | null;
  hasSelectedGraphItemKey: boolean;
  explicitAction?: SidekickExplicitAction;
  extraHints: {
    rewriteInstruction?: string;
    sectionId?: string;
    targetSectionHeading?: string;
    targetArtifactId?: string;
    explicitEvolutionExtras?: Partial<ExplicitEvolutionHint>;
    explicitGovernanceExtras?: Partial<ExplicitGovernanceOperation>;
  };
}

export interface SidekickOrchestratorDeps {
  db: AppDatabase;
  blobStorage: BlobStorageAdapter;
  modelRouter: ModelRouterInterface;
  projectMirror?: ProjectMirrorService;
  skillRegistry?: SkillRegistry;
}

export interface RunSidekickStreamParams {
  projectId: string;
  request: ParsedSidekickStreamInput;
  emit: SidekickSseEmitter;
  signal?: AbortSignal;
}

export interface SidekickOrchestrator {
  validateRequest(projectId: string, rawBody: unknown): Promise<ParsedSidekickStreamInput>;
  runStream(params: RunSidekickStreamParams): Promise<void>;
}

const MAX_PERSISTED_PROMPT_CHARS = 65_536;
const MAX_LLM_PROMPT_CHARS = 12_000;
const MAX_CLASSIFIER_HEAD_CHARS = 1_000;
const sliceClassifierHead = (prompt: string, maxUnits = MAX_CLASSIFIER_HEAD_CHARS): string => {
  const t = prompt.trim();
  return !t ? '' : t.length <= maxUnits ? t : sliceWellFormedUtf16(t.slice(0, maxUnits + 1), maxUnits);
};
const VALID_DELIVERABLE_KINDS: ReadonlySet<DeliverableKind> = new Set(['framework', 'design', 'contradictions', 'timeline', 'custom']);
const VALID_OVERRIDE_KINDS: ReadonlySet<UserGraphOverrideKind> = new Set(['merge_node', 'rename_node', 'retype_node', 'delete_node', 'delete_edge', 'set_edge_nature', 'add_edge']);
const KNOWN_CASE04_PRESET_IDS: ReadonlySet<string> = new Set(['PRESET-IMG-RELAY', 'PRESET-PDF-SENSOR']);
const STAGE_MAP: Record<string, StageId> = { sources: 'sources', ontology: 'ontology', studio: 'studio', synthesis: 'synthesis', graph: 'studio', report: 'synthesis' };

function optStr(v: unknown, fp: string, opts: { nullable?: boolean; nonEmpty?: boolean } = {}): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return opts.nullable ? null : undefined;
  if (typeof v !== 'string') throw new SidekickValidationError(`Field "${fp}" must be a string${opts.nullable ? ' or null' : ''}, got ${formatSafePrimitive(v)}.`);
  const wf = sanitizeWellFormedUtf16(v);
  if (opts.nonEmpty) {
    const t = wf.trim();
    if (!t) throw new SidekickValidationError(`Field "${fp}" must not be empty when provided.`);
    return t;
  }
  return wf;
}
function optStrArr(v: unknown, fp: string): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.every((i): i is string => typeof i === 'string')) throw new SidekickValidationError(`Field "${fp}" must be an array of strings.`);
  return v.map(sanitizeWellFormedUtf16);
}
function optBool(v: unknown, fp: string): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new SidekickValidationError(`Field "${fp}" must be a boolean, got ${formatSafePrimitive(v)}.`);
  return v;
}
function optEnum<T extends string>(v: unknown, fp: string, allowed: ReadonlySet<T>, label: string): T | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !allowed.has(v as T)) throw new SidekickValidationError(`Field "${fp}" must be ${label}, got ${formatSafePrimitive(v)}.`);
  return v as T;
}
function reqNullNonNegInt(v: unknown, fp: string): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new SidekickValidationError(`Field "${fp}" must be a non-negative integer or null, got ${formatSafePrimitive(v)}.`);
  return v;
}

const formatHHMM = (d = new Date()): string => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
function normalizeStageInput(raw: unknown): StageId {
  if (raw === undefined || raw === null || raw === '') return 'sources';
  const mapped = typeof raw === 'string' ? STAGE_MAP[raw] : undefined;
  if (!mapped) throw new SidekickValidationError(`Invalid stage "${formatSafePrimitive(raw)}". Expected "sources", "ontology", "studio", or "synthesis".`);
  return mapped;
}

type ActionParser = (raw: Record<string, unknown>, extraHints: ParsedSidekickStreamInput['extraHints']) => SidekickExplicitAction;
const ACTION_PARSERS: Record<string, ActionParser> = {
  open_model_setup: () => ({ kind: 'open_model_setup' }),
  induce_lenses: () => ({ kind: 'induce_lenses' }),
  run_epistemic_audit: () => ({ kind: 'run_epistemic_audit' }),
  evolve_ontology: (raw, extraHints) => {
    const color = optEnum<EntityColorKey>(raw.color, 'explicitAction.color', ENTITY_COLORS, 'one of teal, lapis, amber, crimson, plum, or forest');
    extraHints.explicitEvolutionExtras = {
      examples: optStr(raw.examples, 'explicitAction.examples', { nullable: true }),
      relationLabel: optStr(raw.relationLabel, 'explicitAction.relationLabel', { nullable: true }),
      isSymmetric: optBool(raw.isSymmetric, 'explicitAction.isSymmetric'),
    };
    return {
      kind: 'evolve_ontology',
      entityName: optStr(raw.entityName, 'explicitAction.entityName') as string | undefined,
      color,
      description: optStr(raw.description, 'explicitAction.description') as string | undefined,
      relationName: optStr(raw.relationName, 'explicitAction.relationName') as string | undefined,
      fromTypeId: optStr(raw.fromTypeId, 'explicitAction.fromTypeId') as string | undefined,
      toTypeId: optStr(raw.toTypeId, 'explicitAction.toTypeId') as string | undefined,
    };
  },
  curate_graph: (raw, extraHints) => {
    const opRaw = (optStr(raw.operation, 'explicitAction.operation') ?? optStr(raw.operationKind, 'explicitAction.operationKind')) as string | undefined;
    const operation: UserGraphOverrideKind | undefined =
      opRaw === 'merge_nodes' ? 'merge_node' : opRaw && VALID_OVERRIDE_KINDS.has(opRaw as UserGraphOverrideKind) ? (opRaw as UserGraphOverrideKind) : undefined;
    if (opRaw !== undefined && !operation) throw new SidekickValidationError(`Unsupported curate_graph operation "${formatSafePrimitive(opRaw)}".`);
    const targetId = optStr(raw.targetId, 'explicitAction.targetId', { nonEmpty: true }) as string | undefined;
    const edgeNature = optEnum<EdgeNature>(raw.edgeNature, 'explicitAction.edgeNature', EDGE_NATURES, '"observed", "tension", or "hypothesis"');
    extraHints.explicitGovernanceExtras = {
      targetNodeId: optStr(raw.targetNodeId, 'explicitAction.targetNodeId', { nullable: true, nonEmpty: true }),
      absorbedNodeIds: optStrArr(raw.absorbedNodeIds, 'explicitAction.absorbedNodeIds'),
      mergedIntoNodeId: optStr(raw.mergedIntoNodeId, 'explicitAction.mergedIntoNodeId', { nullable: true }),
      newName: optStr(raw.newName, 'explicitAction.newName', { nullable: true }),
      newEntityTypeId: optStr(raw.newEntityTypeId, 'explicitAction.newEntityTypeId', { nullable: true }),
      targetEdgeId: optStr(raw.targetEdgeId, 'explicitAction.targetEdgeId', { nullable: true, nonEmpty: true }),
      fromNodeId: optStr(raw.fromNodeId, 'explicitAction.fromNodeId', { nullable: true }),
      toNodeId: optStr(raw.toNodeId, 'explicitAction.toNodeId', { nullable: true }),
      relationTypeId: optStr(raw.relationTypeId, 'explicitAction.relationTypeId', { nullable: true }),
      edgeNature,
      evidenceNote: optStr(raw.evidenceNote, 'explicitAction.evidenceNote', { nullable: true }),
      judgmentReason: optStr(raw.judgmentReason, 'explicitAction.judgmentReason', { nullable: true }),
      sliceIds: optStrArr(raw.sliceIds, 'explicitAction.sliceIds'),
      reason: optStr(raw.reason, 'explicitAction.reason', { nullable: true }),
    };
    return { kind: 'curate_graph', operation, targetId };
  },
  synthesize_artifact: (raw, extraHints) => {
    const kindRaw = (optStr(raw.artifactKind, 'explicitAction.artifactKind') as string | undefined) ?? 'framework';
    if (!VALID_DELIVERABLE_KINDS.has(kindRaw as DeliverableKind)) throw new SidekickValidationError(`Invalid deliverable artifactKind "${formatSafePrimitive(kindRaw)}".`);
    const targetSectionIndex = reqNullNonNegInt(raw.targetSectionIndex, 'explicitAction.targetSectionIndex');
    const parentArtifactId = optStr(raw.parentArtifactId, 'explicitAction.parentArtifactId', { nullable: true }) ?? null;
    extraHints.rewriteInstruction = optStr(raw.rewriteInstruction, 'explicitAction.rewriteInstruction') as string | undefined;
    extraHints.sectionId = optStr(raw.sectionId, 'explicitAction.sectionId') as string | undefined;
    extraHints.targetSectionHeading = optStr(raw.targetSectionHeading, 'explicitAction.targetSectionHeading') as string | undefined;
    extraHints.targetArtifactId = optStr(raw.targetArtifactId, 'explicitAction.targetArtifactId') as string | undefined;
    return { kind: 'synthesize_artifact', artifactKind: kindRaw as DeliverableKind, parentArtifactId, targetSectionIndex };
  },
  ingest_preset: (raw) => {
    const presetId = (optStr(raw.presetId, 'explicitAction.presetId') as string | undefined)?.trim();
    if (!presetId) throw new SidekickValidationError('ingest_preset explicitAction requires a non-empty "presetId".', 'UNKNOWN_PRESET', 400);
    if (!KNOWN_CASE04_PRESET_IDS.has(presetId)) throw new SidekickValidationError(`Unknown Case #04 preset ID: "${formatSafePrimitive(presetId)}".`, 'UNKNOWN_PRESET', 400);
    return { kind: 'ingest_preset', presetId };
  },
};

function parseExplicitAction(raw: unknown): { action?: SidekickExplicitAction; extraHints: ParsedSidekickStreamInput['extraHints'] } {
  if (raw === undefined || raw === null) return { extraHints: {} };
  if (!isPlainObject(raw) || typeof raw.kind !== 'string') throw new SidekickValidationError('Field "explicitAction" must be an object with a string "kind".');
  const parser = ACTION_PARSERS[raw.kind];
  if (!parser) throw new SidekickValidationError(`Unsupported explicitAction kind "${formatSafePrimitive(raw.kind)}".`);
  const extraHints: ParsedSidekickStreamInput['extraHints'] = {};
  return { action: parser(raw, extraHints), extraHints };
}

function defaultDisplayPromptForAction(action?: SidekickExplicitAction): string {
  if (!action) return 'Ask Sidekick';
  switch (action.kind) {
    case 'open_model_setup': return 'Configure 4-slot models';
    case 'induce_lenses': return 'Induce research lenses from focused slices';
    case 'evolve_ontology': return action.entityName ? `Add custom dimension "${action.entityName}"` : action.relationName ? `Add custom relation "${action.relationName}"` : 'Evolve ontology schema';
    case 'run_epistemic_audit': return 'Run epistemic audit on knowledge graph';
    case 'curate_graph': return action.operation ? `Curate graph (${action.operation})` : 'Curate knowledge graph';
    case 'synthesize_artifact': return action.targetSectionIndex != null ? `Rewrite section ${action.targetSectionIndex + 1} of ${action.artifactKind} deliverable` : `Draft ${action.artifactKind} deliverable`;
    case 'ingest_preset': return `Ingest field preset ${action.presetId}`;
  }
}

const clampPromptForLlm = (prompt: string): string => {
  const wf = sanitizeWellFormedUtf16(prompt);
  if (wf.length <= MAX_LLM_PROMPT_CHARS) return wf;
  const head = sliceWellFormedUtf16(wf, MAX_LLM_PROMPT_CHARS);
  return `${head}\n…[truncated ${wf.length - head.length} additional characters]`;
};

const isPureRestoreAllPrompt = (prompt: string): boolean => {
  const t = prompt.trim();
  return Boolean(t && t.length <= 140 && /^(?:restore\s+all(?:\s+slices)?(?:\s+in\s+curate)?|reset\s+(?:all\s+)?(?:curate\s+)?filters?|show\s+all(?:\s+slices)?|clear\s+(?:all\s+)?filters?|include\s+all\s+slices|恢复全部(?:切片)?|重置(?:全部)?(?:筛选|过滤)|显示全部(?:切片)?)\s*[.!?。！？]*$/i.test(t));
};

const PRESET_INGEST_VERB_RE = /\b(?:add|ingest|import|include(?!\s{1,4}only)|pull\s{1,4}in|bring\s{1,4}in|load|activate)\b|添加|导入|加入|补采|引入|加载/i;
const PRESET_RELAY_ID_RE = /\bPRESET-IMG-RELAY\b/i;
const PRESET_RELAY_SUBJECT_RE = /\b(?:R-?04|relay)\b|继电器/i;
const PRESET_RELAY_MEDIA_RE = /\b(?:photo|image|picture|inspection)\b|照片|图片|巡检照|图像/i;
const PRESET_SENSOR_ID_RE = /\bPRESET-PDF-SENSOR\b/i;
const PRESET_SENSOR_TARGET_RE = /\b(?:footfall|pedestrian(?:\s{1,4}(?:counter|sensor|report|log|data))?|sensor(?:\s{1,4}(?:report|log|pdf|data|summary))?)\b|人流传感器|客流传感器|人流统计|传感器报告|传感器/i;
const PRESET_SENSOR_STRICT_RE = /\b(?:footfall|pedestrian(?:\s{1,4}(?:counter|sensor|report|log|data))?|sensor\s{1,4}(?:report|log|pdf|data|summary))\b|人流传感器|客流传感器|人流统计|传感器报告/i;

function isCorePresetIngestPrompt(head: string): boolean {
  if (!head || head.length > 500 || /\b(?:filter|focus|scope|narrow|exclude|remove|drop|delete|slices?|entity\s{1,4}types?|relation\s{1,4}types?|dimensions?)\b|筛选|聚焦|过滤|切片|排除|移除|剔除|实体类型|关系类型|维度/i.test(head)) return false;
  const t = head.trim();
  if (/^PRESET-(?:IMG-RELAY|PDF-SENSOR)$/i.test(t)) return true;
  return PRESET_INGEST_VERB_RE.test(t) && (
    PRESET_RELAY_ID_RE.test(t) || (PRESET_RELAY_SUBJECT_RE.test(t) && PRESET_RELAY_MEDIA_RE.test(t)) ||
    PRESET_SENSOR_ID_RE.test(t) || PRESET_SENSOR_STRICT_RE.test(t)
  );
}

function matchCase04PresetPrompt(prompt: string, stagedPresetIds: ReadonlySet<string>): string | null {
  if (stagedPresetIds.size === 0) return null;
  const t = prompt.trim();
  if (!t || t.length > 500 || isDiagnosticOrInterrogativeGraphPrompt(t) || isExplicitCurateScoperPrompt(t)
    || /\b(?:filter|focus|scope|narrow|exclude|remove|drop|delete|slices?)\b|筛选|聚焦|过滤|切片|排除|移除|剔除/i.test(t)
    || detectDeliverableIntent(t, undefined) !== null) return null;
  if (stagedPresetIds.has('PRESET-IMG-RELAY') && (/^PRESET-IMG-RELAY$/i.test(t) || (PRESET_INGEST_VERB_RE.test(t) && (PRESET_RELAY_ID_RE.test(t) || (PRESET_RELAY_SUBJECT_RE.test(t) && PRESET_RELAY_MEDIA_RE.test(t)))))) return 'PRESET-IMG-RELAY';
  if (stagedPresetIds.has('PRESET-PDF-SENSOR') && (/^PRESET-PDF-SENSOR$/i.test(t) || (PRESET_INGEST_VERB_RE.test(t) && (PRESET_SENSOR_ID_RE.test(t) || PRESET_SENSOR_TARGET_RE.test(t))))) {
    return 'PRESET-PDF-SENSOR';
  }
  return null;
}

const isLensComparisonPrompt = (prompt: string, lenses: ReadonlyArray<OntologyLensConfig>): boolean => {
  const t = prompt.trim();
  return lenses.length >= 2 && Boolean(t && t.length <= 500) &&
    /\bcompare\b[^\n]{0,80}\blens(?:es)?\b|\bdifference(?:s)?\s+between\b[^\n]{0,80}\blens(?:es)?\b|\bvs\.?\b[^\n]{0,80}\blens(?:es)?\b|(?:对比|比较)[^\n]{0,80}(?:透镜|视角)/i.test(stripGovernanceLensContext(t)) &&
    !/\b(?:induce|generate|create|add)\b|归纳|生成|新增|添加/i.test(t);
};

const LENS_SUFFIXES = [' lenses', ' lens', ' 透镜', ' 视角', '透镜', '视角'] as const;
const LENS_WRAP_QUOTES = new Set(['"', "'", '`', '\u201c', '\u201d', '\u2018', '\u2019', '\u300c', '\u300d', '\u300e', '\u300f', '\u300a', '\u300b']);
const GENERIC_LENS_STOPWORDS = new Set([
  'lens', 'lenses', '透镜', '视角', 'the', 'view', 'switch', 'change', 'set', 'from', 'into', 'as', 'activate', 'apply', 'select', 'use', 'project', 'current', 'active', 'existing',
  '切换', '启用', '使用', '应用', '切到', '切至', '换到', '换至', '换成', '改为', '改成', '设为', '设成', '选择', '当前', '现有',
]);

function stripWrappingQuotes(s: string, set = LENS_WRAP_QUOTES): string {
  let a = 0, b = s.length;
  while (a < b && set.has(s[a]!)) a++;
  while (b > a && set.has(s[b - 1]!)) b--;
  return a === 0 && b === s.length ? s : s.slice(a, b).trim();
}
const stripOuterQuotes = (raw: string): string => {
  const c = raw.trim();
  const pairs: Record<string, string> = { '"': '"', "'": "'", '“': '”', '「': '」' };
  return pairs[c[0] ?? ''] === c[c.length - 1] && c.length >= 2 ? c.slice(1, -1).trim() : c;
};
function normalizeLensLookupToken(raw: string): string {
  let tok = stripWrappingQuotes(sliceWellFormedUtf16(raw.trim(), 160)).toLowerCase().replace(/[\s_-]+/g, ' ').replace(/^(?:the|our|a|an)\s{1,4}/, '').trim();
  for (const sfx of LENS_SUFFIXES) {
    if (tok.endsWith(sfx) && tok.length > sfx.length) {
      tok = stripWrappingQuotes(tok.slice(0, -sfx.length).trim()).replace(/^(?:the|our|a|an)\s{1,4}/, '').trim();
      break;
    }
  }
  return tok;
}
const isAsciiWordChar = (ch: string | undefined): boolean => Boolean(ch && /[A-Za-z0-9]/.test(ch));
function containsLensCandidate(haystack: string, candidate: string): boolean {
  if (!candidate || GENERIC_LENS_STOPWORDS.has(candidate)) return false;
  const hasCjk = /[\u4e00-\u9fff]/.test(candidate);
  if (candidate.length < (hasCjk ? 2 : 3)) return false;
  let pos = haystack.indexOf(candidate);
  while (pos !== -1) {
    if (hasCjk) return true;
    const leftOk = !isAsciiWordChar(candidate[0]) || !isAsciiWordChar(haystack[pos - 1]);
    const rightOk = !isAsciiWordChar(candidate[candidate.length - 1]) || !isAsciiWordChar(haystack[pos + candidate.length]);
    if (leftOk && rightOk) return true;
    pos = haystack.indexOf(candidate, pos + 1);
  }
  return false;
}
const scrubNonLensAuditTerms = (t: string): string => t.replace(/\b(?:epistemic|evidence|graph|cross[-\s]?source)\s{1,4}audits?\b|认识论审计|证据审计|图谱审计/gi, ' ');
function matchCase04LensAlias(text: string, lenses: ReadonlyArray<OntologyLensConfig>): OntologyLensConfig | null {
  const s = scrubNonLensAuditTerms(text);
  const rules: Array<[RegExp, string, RegExp]> = [
    [/\bsafety\b|\bperception\b|安全感知|安全与感知|安全|感知|情绪|心理/i, 'safety', /\bsafety\b|\bperception\b/i],
    [/\bmaintenance\b|\baudit\b|\bchain\b|维护链|故障链|市政维护|维护|运维|检修|审计/i, 'audit', /\bmaintenance\b|\baudit\b/i],
    [/socio[-\s]?technical|\bbalanced\b|社会[-\s]?技术|均衡|平衡|全貌|综合/i, 'balanced', /socio|\bbalanced\b/i],
  ];
  for (const [re, slug, nameRe] of rules) {
    if (re.test(s)) {
      const f = lenses.find((l) => (l.slug ?? l.id) === slug || nameRe.test(l.name));
      if (f) return f;
    }
  }
  return null;
}

interface ParsedPureLensSwitch { targetRaw: string; sourceRaw: string | null; hasExplicitLensWord: boolean; }
const PURE_SWITCH_FORBIDDEN_AUDIT_RE = /\b(?:epistemic|evidence|graph|cross[-\s]?source)\s{1,4}audits?\b|认识论审计|证据审计|图谱审计/i;
const EN_GOV_NO = 'nodes?|entities|entity|edges?|links?|relations?|triples?';
const EN_GOV_EXT = 'edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|leads?';
const ZH_GRAPH_NO = '节点|实体|连线|关系|边|三元组|假设|张力|虚线|实线';
const EN_DELIV_ZH = '研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|研究报告|调查报告|分析报告|报告|事件时间线|时间线|时序梳理|研究备忘录|备忘录|交付物|综述';
const ZH_TALK_V = '讲一下|讲一讲|讲讲|说一下|说一说|说说|谈一下|谈一谈|谈谈|聊一下|聊一聊|聊聊';
const ZH_CONF_SFX = '(?:(?:(?:为(?!什么|何)|成)\\s{0,2})?(?:已核实|已确认|已验证)(?:(?:的)?\\s{0,2}(?:实线|事实|观察事实|状态))?)?';
const EN_POL_PLS = '(?:(?:please|now)\\s{1,4}(?:,\\s{0,4})?)?(?:(?:can|could|would|will|may)\\s{1,4}you\\s{1,4}(?:please\\s{1,4})?)?';
const EN_POLITE_OPT = `(?:(?:please|now)\\s{1,4})?(?:(?:can|could|would|will|may)\\s{1,4}you\\s{1,4}(?:please\\s{1,4})?)?(?:(?:please\\s{1,4})?help\\s{1,4}(?:(?:me|us)\\s{1,4})?(?:to\\s{1,4})?)?`;
const ZH_POLITE_OPT = `(?:请(?:问)?\\s{0,2})?(?:(?:现在|先)\\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\\s{0,2})?(?:请\\s{0,2})?(?:(?:帮我|替我|帮我们|替我们|给我|给我们)\\s{0,2})?`;
const ZH_POLITE_SHORT = `(?:请(?:问)?\\s{0,2})?(?:(?:现在|先)\\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\\s{0,2})?(?:请\\s{0,2})?(?:(?:帮我|替我|帮我们|替我们)\\s{0,2})?`;
const LENS_Q_SRC = `["'\`\\u201d\\u2019\\u300d\\u300f\\u300b]{0,4}`;
const ZH_SW_CONJ = `(?:并|并且|再|然后|同时|顺便|来|去|以|以便)\\s{0,4}`;
const ZH_SW_VERBS = `切换到|切换至|切换为|切到|切至|换到|换至|换成|改为|改成|设为|设成`;
const EN_SW_MOD = `(?:(?:the|our|this|that|active|current|existing|research|ontology)\\s{1,4}){0,3}lens(?:es)?`;
const EN_SW_PROJ = `(?:in|for|within|on)\\s{1,4}(?:(?:this|the|our)\\s{1,4}(?:(?:current|active)\\s{1,4})?|(?:current|active)\\s{1,4})(?:project|workspace|study|case)`;
const EN_CONFIRM_MOD_SRC = `(?:(?:an?|the|our|this|selected|current|active|highlighted|focused|target|unconfirmed|suggested|dotted|provisional|tentative|causal|epistemic|weak|dashed|amber|solid|observed|confirmed|verified|canonical|graph)\\s{1,4}){0,3}`;
const EN_CONFIRM_TAIL_SRC = `(?=(?:\\s{1,4}(?:to|as|into)\\s{1,4}(?:(?:an?|the)\\s{1,4})?(?:(?:confirmed|verified|epistemic|cross[-\\s]source|causal|provisional)\\s{1,4})?(?:observed|confirmed|verified|fact|solid|tensions?|hypothes[ei]s)(?:\\s{1,4}(?:facts?|edges?|links?|relations?|triples?|states?|status)|\\s{1,4}by\\s{1,4}(?:our|the|field)\\s{1,4}(?:audit|inspection|logs?))?)?(?:\\s{1,4}(?:using|with|citing|backed(?:\\s{1,4}by)?|via|from)\\s{1,4}(?:(?:the\\s{1,4})?slices?\\b|SLC-\\d{1,8}(?!\\d))[^\\n.!?。！？]{0,28})?(?:\\s{1,4}(?:in|on|under|within|for|using|with|according\\s{1,4}to)\\s{1,4}(?:(?:the|this|that|our|current|active|existing)\\s{1,4})?(?:[a-z0-9&'\\u2019-]{1,24}\\s{1,4}){0,4}(?:lens(?:es)?|projects?|workspaces?|studies|study|graphs?|canvas))?(?:[,\\s]{1,4}please)?\\s{0,4}[.!?。！？]{0,4}$)`;
const ZH_CONFIRM_TAIL_SRC = `(?=\\s{0,4}${ZH_CONF_SFX}\\s{0,4}(?:吗)?\\s{0,4}(?:[。！？.!?]|$|(?:为(?!什么|何)|成)|[，,]?\\s{0,2}[（(]?\\s{0,2}(?:在|使用|用|结合|基于|通过|引用|根据)[^\\n，,。！？.!?确认]{1,24}?(?:视角|透镜|切片|SLC-\\d+)\\s{0,4}(?:下|中|里|内)?[）)]?\\s{0,4}(?:吗)?\\s{0,4}[。！？.!?]{0,4}$))`;
const ZH_CONFIRM_OBJ_SRC = `(?:(?:这条|这根|这段|这个|那条|那根|那段|那个|当前|选中|所选|它)${ZH_CONFIRM_TAIL_SRC}|(?:(?:这条|这根|这段|这个|那条|那根|那段|那个|该|此|当前|选中|所选)(?:的)?\\s{0,2})?(?:(?:待考|待核|冲突|矛盾|张力|假设|牵强|因果|跨源|未确认|已确认|已核实|虚线|实线)(?:的)?\\s{0,2}){0,2}(?:${ZH_GRAPH_NO}|(?:REL|TR)-\\d{1,8}(?!\\d))${ZH_CONFIRM_TAIL_SRC})`;
const ZH_SWITCH_ANALYZE_TAIL_SRC = `(?:${ZH_SW_VERBS}|切换|启用|使用)\\s{0,2}[^\\s，,。！？.!?视角透镜切换改设从由把将（()）]{2,16}?(?:(?:${ZH_TALK_V}|看看|看下|看一看|查一下|查一查)\\s{0,2}[^\\s，,。！？.!?吗视角透镜（()）][^\\n，,。！？.!?吗视角透镜（()）]{0,28}|(?:进行|开展|做(?:一(?:次|番|个|轮|下|点)|一下)?|完成)\\s{0,2}[^\\n，,。！？.!?视角透镜吗（()）]{0,18}?(?:审计|分析|排查|评估|诊断|检查|核实|验证|核查)|(?:审计|分析|排查|评估|诊断|检查|查看|(?<![已未待])确认|核实|验证|核查|解释|说明|解读|介绍|梳理|盘点|剖析|对比|比较|追踪|追溯|印证|佐证)(?:一下)?(?!\\s{0,2}(?:视角|透镜|吗|${ZH_SW_VERBS}|[（()）]))\\s{0,2}[^\\s，,。！？.!?视角透镜吗（()）][^\\n，,。！？.!?视角透镜吗（()）]{1,28})(?![^\\n，,。！？]{0,24}(?:视角|透镜)${LENS_Q_SRC}(?:\\s{0,2}[（(][^\\n）)]{1,30}[）)])?\\s{0,4}(?:吗)?\\s{0,4}[。！？.!?]{0,4}$)`;
const EN_SW_VERB_TAIL = `analyze|analyse|summarize|summarise|explain|evaluate|assess|spot|find|check|confirm|verify|promote|delete|remove|merge|combine|rename|relabel|retype|reclassify|draft|write|generate|synthesize|inspect|investigate|diagnose|identify|examine|review|describe|outline|clarify|elaborate|surface|tell|see|determine|look|break|walk|talk|take|give|run|perform|conduct|infer|detect|uncover|filter|focus|scope|add|create|evolve|induce|highlight|compare|contrast|trace|validate|corroborate|cross[-\\s]?check`;
const PURE_SWITCH_ALWAYS_FORBIDDEN_OBJECT_RE = /\b(?:slices?|sources?|filters?|curate|nodes?|entities|entity|edges?|links?|triples?|REL-\d{1,8}|TR-\d{1,8}|stages?|studio|graphs?|deliverables?|sections?|presets?|entity\s{1,4}types?|relation\s{1,4}types?|dimensions?|type\s{1,4}of)\b|切片|素材|筛选|过滤|筛选页|节点|实体|连线|三元组|图谱|本体页|交付物|预设|实体类型|关系类型|维度/i;
const PURE_SWITCH_EVOLUTION_HEAD_RE = /\b(?:reframe|evolve|extend|introduce)\b|新增|添加|增加|创建|定义|扩展|补充|重构|重塑/i;
const PURE_SWITCH_EN_TRAILING_TASK_RE = new RegExp(
  [
    `\\b(?:to|and|then)\\s{1,4}${EN_POLITE_OPT}(?:${EN_SW_VERB_TAIL})\\b|\\b(?:and|then)\\s{1,4}${EN_POLITE_OPT}(?:audit(?!\\s{1,4}(?:chain\\s{1,4})?lens(?:es)?\\b)`,
    `|change|set)\\b|\\b(?:and|then)\\s{1,4}(?:(?:please|now)\\s{1,4})?(?:is|are|was|were|does|do|did|has|have|had|can|could|would|will|may|should|what|why|how|where`,
    `|which|who|when|whether)\\b|\\blens(?:es)?${LENS_Q_SRC}\\s{1,4}to\\s{1,4}${EN_POLITE_OPT}(?:audit\\s{1,4}(?!(?:chain(?:\\s{1,4}lens(?:es)?)?|lens(?:es)?)\\b|from\\b`,
    `|please\\b|now\\b|${EN_SW_PROJ}\\b)[a-z0-9#"'\\u201c\\u2018]|(?:change|set)\\s{1,4}[a-z0-9#"'\\u201c\\u2018])`,
  ].join(''),
  'i',
);
const PURE_SWITCH_ZH_TRAILING_TASK_RE = new RegExp(
  [
    `(?:(?:透镜|视角)${LENS_Q_SRC}\\s{0,4}(?:[，,]\\s{0,4})?(?:${ZH_SW_CONJ})?|(?:并|并且|再|然后|同时|顺便|以便|(?<![未过往进出回上下本原外])(?:来|去)|(?<!可)以)\\s{0,4})${ZH_POLITE_OPT}(?:进行|开展|做|完成`,
    `|审计|分析|排查|评估|诊断|检查|查看|审视|观察|确认|核实|验证|核查|核对|复盘|研判|比对|对比|比较|追踪|追溯|印证|佐证|寻找|发现|识别|梳理|总结|生成|起草|撰写|整理|输出|汇总|编制|编写|制作|看看|看下|看一看|解释|说明|${ZH_TALK_V}|解读|介绍|描述|概括|概述|剖析|盘点|探讨`,
    `|查查|查一下|查一查|了解|告诉|合并|删除|删掉|移除|剔除|忽略|驳回|重命名|改名|改类|采信|升格|新增|归纳|筛选|过滤|聚焦|高亮)|${ZH_SWITCH_ANALYZE_TAIL_SRC}`,
  ].join(''),
);
const PURE_SWITCH_ZH_LOCATIVE_LENS_RE = new RegExp(`(?:视角|透镜)${LENS_Q_SRC}\\s{0,4}(?:[，,]\\s{0,4})?(?:下|中|里|内)`);
const PURE_SWITCH_EN_PREP_LENS_CUE_RE = /\b(?:under|within|according\s{1,4}to|using|via|citing|based\s{1,4}on)\s{1,4}|\bwith\s{1,4}(?:the|this|our|current|active|existing)\s{1,4}/i;
const PURE_SWITCH_INTERROGATIVE_RE =
  /\b(?:what|why|how|where|which|who|when|whether)\b|^(?:should|did|does|do|is|are|was|were|has|have|had)\b|什么|哪些|哪个|哪里|哪儿|为什么|怎么|如何|是否|有没有|有无|是不是|存不存在|(?:了吗|呢|好吗|行吗|对吗)\s{0,4}[。！？.!?]{0,4}$/i;
const PURE_SWITCH_STANDALONE_FORBIDDEN_RE = /\b(?:frameworks?|timelines?|briefs?|reports?|memos?|observed|confirmed|verified|fact|solid|tensions?|hypothes[ei]s|contradictions?|blind\s{0,4}spots?|evidence\s{1,4}gaps?)\b|演化|研究框架|分析框架|设计简报|干预简报|矛盾报告|张力报告|简报|报告|框架|时间线|备忘录|综述|孤证|断链|盲区|缺口|实线|虚线|事实|张力|假设|矛盾/i;
const PURE_SWITCH_CURRENT_ONLY_TARGET_RE = new RegExp(
  [
    `^(?:(?:the|our|this|that)\\s{1,4})?(?:current|active|existing|present|same)(?:\\s{1,4}(?:research|ontology))?(?:\\s{1,4}lens(?:es)?)?$|^(?:(?:the|our|this`,
    `|that)\\s{1,4})?(?:(?:active|current|existing|present|same|research|ontology)\\s{1,4}){0,3}lens(?:es)?$|^(?:当前|现有|目前|原本|原来)(?:的)?(?:研究|本体)?(?:视角|透镜)?$|^(?:本|这个|那个|该`,
    `|此)(?:的)?(?:研究|本体)?(?:视角|透镜)$|^(?:研究|本体)?(?:视角|透镜)$`,
  ].join(''),
  'i',
);
const PURE_SWITCH_FORBIDDEN_TARGET_HEAD_RE = /^(?:analyze|analyse|summarize|summarise|explain|evaluate|assess|check|inspect|investigate|diagnose|verify|confirm|examine|review|describe|outline|clarify|elaborate|surface|tell|see|determine|look|break|walk|talk|infer|detect|uncover|delete|remove|drop|dismiss|merge|combine|rename|relabel|retype|reclassify|promote|draft|write|generate|synthesize|filter|focus|scope|highlight|induce|evolve)\b/i;
const EN_PROJECT_SCOPE_PREFIX_RE = new RegExp(`^${EN_SW_PROJ}(?:\\s{0,4},\\s{0,4}|\\s{1,4})`, 'i');
const EN_POLITE_SWITCH_PREFIX_RE = new RegExp(`^${EN_POLITE_OPT.replace('(?:(?:please|now)\\s{1,4})?', '(?:(?:please|now)\\s{1,4}(?:,\\s{0,4})?)?')}`, 'i');
const EN_DEICTIC_SWITCH_VERB_RE = new RegExp(`^(?:change|set|switch|use)\\s{1,4}(?:(?:it|them)(?:\\b|\\s*$)|(?:this|that)(?!\\s{1,4}(?:(?:active|current|existing|research|ontology)\\s{1,4}){0,3}lens(?:es)?\\b)(?:\\b|\\s*$))`, 'i');
const EN_TARGET_FIRST_TO_HEAD_RE = new RegExp(`^(?:switch|change|set|activate|apply|select)(?:\\s{1,4}${EN_SW_MOD})?\\s{1,4}(?:to|into|as)\\s{1,4}`, 'i');
const EN_SOURCE_FIRST_FROM_HEAD_RE = new RegExp(`^(?:switch|change|set)(?:\\s{1,4}${EN_SW_MOD})?\\s{1,4}from\\s{1,4}`, 'i');
const EN_DIRECT_VERB_HEAD_RE = /^(?:switch|change|set|activate|apply|select|use)\s{1,4}/i;
const ZH_PROJECT_SCOPE_PREFIX_RE = /^(?:在(?:当前|现有|本)?(?:的)?(?:研究)?(?:课题|项目|工作区)(?:中|里|内)[，,\s]{0,4})/;
const ZH_POLITE_SWITCH_PREFIX_RE = new RegExp(`^${ZH_POLITE_SHORT}`);
const ZH_SWITCH_TRANSITION_VERBS = ['切换到', '切换至', '切换为', '切到', '切至', '换到', '换至', '换成', '改为', '改成', '设为', '设成'] as const;
const EN_TRAILING_PROJECT_SCOPES = [
  ' in this project', ' in the current project', ' in our current project', ' in this current project', ' in the active project',
  ' in the project', ' in our project', ' for this project', ' within this project', ' in this study', ' in the current study',
  ' in this workspace', ' in the current workspace',
] as const;
const LENS_TAIL_RE = new RegExp(`(?:\\blens(?:es)?|透镜|视角)${LENS_Q_SRC}$`, 'i');
const POLITE_MA_RE = /^(?:在(?:当前|现有|本)?(?:的)?(?:研究)?(?:课题|项目|工作区)(?:中|里|内)[，,\s]{0,4})?(?:请(?:问)?\s{0,2})?(?:可以|能|能够)/;
const BARE_SELF_KEEP_LENS_RE = /^(?:(?:keep(?:\s{1,4}using)?|stay\s{1,4}on|remain\s{1,4}on)\s{1,4}(?:(?:the|our|this|that)\s{1,4})?(?:(?:active|current|existing|present|same|research|ontology)\s{1,4}){0,3}lens(?:es)?|(?:保持|保留|维持)\s{0,4}(?:当前|现有|目前|原本|原来|本|这个|那个|该|此)?(?:的)?(?:研究|本体)?(?:视角|透镜))$/i;

function hasPrepositionalLensScope(trimmed: string): boolean {
  if (PURE_SWITCH_ZH_LOCATIVE_LENS_RE.test(trimmed)) return true;
  let offset = 0;
  while (offset < trimmed.length) {
    const m = PURE_SWITCH_EN_PREP_LENS_CUE_RE.exec(trimmed.slice(offset));
    if (!m || m.index === undefined) return false;
    const start = offset + m.index;
    if (/\blens(?:es)?\b/i.test(trimmed.slice(start, Math.min(trimmed.length, start + 60)))) return true;
    offset = start + Math.max(1, m[0].length);
  }
  return false;
}

const stripLeadRegexes = (s: string, res: RegExp[]): string => {
  let rest = s.trimStart();
  for (const re of res) {
    const m = re.exec(rest);
    if (m && m[0].length > 0) rest = rest.slice(m[0].length).trimStart();
  }
  return rest.trim();
};

function stripSwitchPunctAndTrailingScope(raw: string, allowPoliteMa: boolean): { enBody: string; zhBody: string } {
  const base = trimTrailingPunct(raw, 6);
  const zhBody = allowPoliteMa && base.endsWith('吗') && base.length > 1 ? base.slice(0, -1).trimEnd() : base;
  const trimPlease = (s: string) => (s.length > 7 && /\splease$/i.test(s) ? s.slice(0, -7).trimEnd() : s);
  let enBody = trimPlease(base);
  const lower = enBody.toLowerCase();
  for (const sfx of EN_TRAILING_PROJECT_SCOPES) {
    if (lower.endsWith(sfx) && enBody.length > sfx.length) {
      enBody = enBody.slice(0, -sfx.length).trimEnd();
      break;
    }
  }
  return { enBody: trimPlease(enBody), zhBody };
}

function findAsciiSpaceKeywordSplit(text: string, keywords: ReadonlyArray<string>): { lhs: string; rhs: string } | null {
  const lower = text.toLowerCase();
  for (const kw of keywords) {
    for (let i = 1; i + kw.length + 1 <= lower.length; i++) {
      if ((lower.charCodeAt(i - 1) === 32 || lower.charCodeAt(i - 1) === 9) && lower.startsWith(kw, i)) {
        const next = lower.charCodeAt(i + kw.length);
        if (next === 32 || next === 9) {
          const lhs = text.slice(0, i - 1).trim();
          const rhs = text.slice(i + kw.length + 1).trim();
          if (lhs && rhs) return { lhs, rhs };
        }
      }
    }
  }
  return null;
}

const isPureSwitchBlocked = (t: string): boolean =>
  PURE_SWITCH_FORBIDDEN_AUDIT_RE.test(t) || PURE_SWITCH_ALWAYS_FORBIDDEN_OBJECT_RE.test(t) || PURE_SWITCH_EVOLUTION_HEAD_RE.test(t) ||
  PURE_SWITCH_EN_TRAILING_TASK_RE.test(t) || PURE_SWITCH_ZH_TRAILING_TASK_RE.test(t) || PURE_SWITCH_INTERROGATIVE_RE.test(t) ||
  hasPrepositionalLensScope(t) || isOntologyInductionPrompt(t) || isCoreDeliverableSynthesisPrompt(t);

function parsePureLensSwitchCommand(prompt: string, stage: StageId, opts?: { onlySelfOrDeicticTarget?: boolean }): ParsedPureLensSwitch | null {
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 200 || trimmed.includes('\n') || isPureSwitchBlocked(trimmed)) return null;
  const endsWithMa = /吗\s{0,4}[。！？.!?]{0,4}$/.test(trimmed);
  const allowPoliteMa = endsWithMa && POLITE_MA_RE.test(trimmed);
  if (endsWithMa && !allowPoliteMa) return null;
  const hasExplicitLensWord = /\blens(?:es)?\b|透镜|视角/i.test(trimmed);
  if (!hasExplicitLensWord && PURE_SWITCH_STANDALONE_FORBIDDEN_RE.test(trimmed)) return null;

  const { enBody, zhBody } = stripSwitchPunctAndTrailingScope(trimmed, allowPoliteMa);
  const coreEn = stripLeadRegexes(enBody, [EN_POLITE_SWITCH_PREFIX_RE, EN_PROJECT_SCOPE_PREFIX_RE, EN_POLITE_SWITCH_PREFIX_RE]);
  if (EN_DEICTIC_SWITCH_VERB_RE.test(coreEn)) return null;

  let targetRaw: string | null = null;
  let sourceRaw: string | null = null;
  const fitEn = (s: string) => s.length > 0 && s.length <= 65 && !s.includes(',');

  const enTo = EN_TARGET_FIRST_TO_HEAD_RE.exec(coreEn);
  if (enTo) {
    const after = coreEn.slice(enTo[0].length).trim();
    const sp = findAsciiSpaceKeywordSplit(after, ['from']);
    if (sp && (hasExplicitLensWord || stage === 'ontology') && fitEn(sp.lhs) && fitEn(sp.rhs)) {
      targetRaw = sp.lhs;
      sourceRaw = sp.rhs;
    } else if (!sp && fitEn(after) && (hasExplicitLensWord || (stage === 'ontology' && /^(?:switch|change|set)\b/i.test(coreEn)
      && /^[a-z0-9"'\u201c\u2018][\w\s&"'\u201c\u201d\u2018\u2019-]{1,44}$/i.test(after)))) {
      targetRaw = after;
    }
  }
  if (!targetRaw) {
    const enFrom = EN_SOURCE_FIRST_FROM_HEAD_RE.exec(coreEn);
    const sp = enFrom ? findAsciiSpaceKeywordSplit(coreEn.slice(enFrom[0].length).trim(), ['to', 'into', 'as']) : null;
    if (sp && (hasExplicitLensWord || stage === 'ontology') && fitEn(sp.lhs) && fitEn(sp.rhs)) {
      sourceRaw = sp.lhs;
      targetRaw = sp.rhs;
    }
  }
  if (!targetRaw) {
    const enDir = EN_DIRECT_VERB_HEAD_RE.exec(coreEn);
    if (enDir) {
      const after = coreEn.slice(enDir[0].length).trim();
      const fromSp = findAsciiSpaceKeywordSplit(after, ['from']);
      const toSp = !fromSp ? findAsciiSpaceKeywordSplit(after, ['to', 'into', 'as']) : null;
      if (fromSp && /\blens(?:es)?\b|透镜|视角/i.test(fromSp.lhs) && fitEn(fromSp.lhs) && fitEn(fromSp.rhs)) {
        targetRaw = fromSp.lhs;
        sourceRaw = fromSp.rhs;
      } else if (toSp && /^(?:switch|change|set)\b/i.test(coreEn) && /\blens(?:es)?\b|透镜|视角/i.test(toSp.lhs) && fitEn(toSp.lhs) && fitEn(toSp.rhs)) {
        sourceRaw = toSp.lhs;
        targetRaw = toSp.rhs;
      } else if (!fromSp && !toSp && fitEn(after) && LENS_TAIL_RE.test(after)) {
        targetRaw = after;
      }
    }
  }

  if (!targetRaw) {
    const coreZh = stripLeadRegexes(zhBody, [ZH_POLITE_SWITCH_PREFIX_RE, ZH_PROJECT_SCOPE_PREFIX_RE, ZH_POLITE_SWITCH_PREFIX_RE]);
    const headV = ZH_SWITCH_TRANSITION_VERBS.find((v) => coreZh.startsWith(v));
    if (headV) {
      const rest = coreZh.slice(headV.length).trim();
      const openIdx = rest.indexOf('（') >= 0 ? rest.indexOf('（') : rest.indexOf('(');
      if (openIdx > 0 && (rest.endsWith('）') || rest.endsWith(')'))) {
        const lhs = rest.slice(0, openIdx).trim();
        const inside = rest.slice(openIdx + 1, -1).trim();
        if (/^(?:从|自|由|原为|原本是|原)\s{0,2}/.test(inside)) {
          const src = inside.replace(/^(?:从|自|由|原为|原本是|原)\s{0,2}/, '').trim();
          if (lhs.length >= 2 && lhs.length <= 44 && src.length >= 2 && src.length <= 44 && !/[，,]/.test(lhs) && (hasExplicitLensWord || stage === 'ontology')) {
            targetRaw = lhs;
            sourceRaw = src;
          }
        }
      } else {
        for (let i = 2; i + 2 <= rest.length; i++) {
          if (rest[i] === '从' || rest[i] === '由') {
            const lhs = rest.slice(0, i).trim(), rhs = rest.slice(i + 1).trim();
            if (lhs.length >= 2 && lhs.length <= 44 && rhs.length >= 2 && rhs.length <= 44 && /(?:视角|透镜)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}$/.test(lhs) && /(?:视角|透镜)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}$/.test(rhs)) {
              if (!/[，,]/.test(lhs)) {
                targetRaw = lhs;
                sourceRaw = rhs;
              }
              break;
            }
          }
        }
        if (!targetRaw && rest.length >= 2 && rest.length <= 46 && !/[，,]/.test(rest)) {
          if ((hasExplicitLensWord && LENS_TAIL_RE.test(rest)) || (!hasExplicitLensWord && stage === 'ontology' && /^(?:切换到|切换至|切到|切至|换到|换至)$/.test(headV))) {
            targetRaw = rest;
          }
        }
      }
    }
    if (!targetRaw && /^(?:把|将|从|由)/.test(coreZh)) {
      let bestIdx = -1, bestV = '';
      for (const v of ZH_SWITCH_TRANSITION_VERBS) {
        const idx = coreZh.indexOf(v, 2);
        if (idx >= 2 && (bestIdx < 0 || idx < bestIdx)) {
          bestIdx = idx;
          bestV = v;
        }
      }
      if (bestIdx >= 2 && bestV) {
        const before = coreZh.slice(0, bestIdx).trim(), after = coreZh.slice(bestIdx + bestV.length).trim();
        if ((after.length >= 2 || (hasExplicitLensWord && /^(?:本|该|此|它)$/.test(after))) && after.length <= 46 && !/[，,]/.test(after) && !/[，,]/.test(before)) {
          const baM = /^(?:把|将)\s{0,2}(?:当前|现有|本)?(?:的)?(?:研究|本体)?(?:视角|透镜)\s{0,4}(?:从|由)\s{0,2}(.{1,34})$/.exec(before);
          const frM = !baM ? /^(?:把|将|从|由)\s{0,2}(.{0,34}?(?:视角|透镜)["'`\u201d\u2019\u300d\u300f\u300b]{0,4})$/.exec(before) : null;
          if (baM?.[1] || frM?.[1]) {
            sourceRaw = (baM?.[1] ?? frM?.[1])!.trim();
            targetRaw = after;
          }
          else if (/(?:视角|透镜)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}$/.test(after)) {
            const rawSrc = before.slice(1).trim();
            if (rawSrc.length >= 2 && rawSrc.length <= 32 && !/^(?:它|这个|这条|这些|那个|那条|选中)$/.test(rawSrc)) {
              sourceRaw = rawSrc;
              targetRaw = after;
            }
          } else if (/^(?:从|由)/.test(before) && /^(?:切换到|切换至|切换为|切到|切至|换到|换至|换成)$/.test(bestV) && (hasExplicitLensWord || stage === 'ontology')) {
            const rawSrc = before.slice(1).trim();
            if (rawSrc.length >= 2 && rawSrc.length <= 32) {
              sourceRaw = rawSrc;
              targetRaw = after;
            }
          }
        }
      }
    }
    if (!targetRaw) {
      const m = /^(?:切换|启用|应用|选择|使用)\s{0,4}([^\s，,][^，,]{0,44}?(?:\blens(?:es)?|透镜|视角)["'`\u201d\u2019\u300d\u300f\u300b]{0,4})$/i.exec(coreZh);
      if (m?.[1]) targetRaw = m[1].trim();
    }
  }

  if (!targetRaw) return null;
  const cleaned = stripWrappingQuotes(targetRaw).trim();
  if (!cleaned || PURE_SWITCH_FORBIDDEN_TARGET_HEAD_RE.test(cleaned) || findAsciiSpaceKeywordSplit(cleaned, ['from'])) return null;
  const isSelf = PURE_SWITCH_CURRENT_ONLY_TARGET_RE.test(cleaned) || (hasExplicitLensWord && (/^(?:it|this|that|them|same)$/i.test(cleaned) || /^(?:本|这个|那个|该|此|它|同一|同一个)$/.test(cleaned)));
  if (opts?.onlySelfOrDeicticTarget ? !isSelf : (isSelf || /^(?:it|this|that|them|same)\b/i.test(cleaned) || /^(?:本|这个|那个|该|此|它|同一|同一个)$/.test(cleaned))) return null;
  if (/\blens(?:es)?\b|透镜|视角/i.test(cleaned) ? !LENS_TAIL_RE.test(cleaned) : (PURE_SWITCH_STANDALONE_FORBIDDEN_RE.test(cleaned)
    || Boolean(findAsciiSpaceKeywordSplit(cleaned, ['to', 'from', 'then'])))) return null;
  return { targetRaw: cleaned, sourceRaw, hasExplicitLensWord };
}

const isPureLensSwitchCommand = (prompt: string, stage: StageId): boolean => parsePureLensSwitchCommand(prompt, stage) !== null;

function isBareSelfOrDeicticLensSwitchPrompt(prompt: string, stage: StageId = 'ontology'): boolean {
  const t = prompt.trim();
  if (!t || t.length > 200 || t.includes('\n')) return false;
  const endsWithMa = /吗\s{0,4}[。！？.!?]{0,4}$/.test(t);
  const allowPoliteMa = endsWithMa && POLITE_MA_RE.test(t);
  const { enBody, zhBody } = stripSwitchPunctAndTrailingScope(t, allowPoliteMa);
  const coreZh = stripLeadRegexes(zhBody, [ZH_POLITE_SWITCH_PREFIX_RE, ZH_PROJECT_SCOPE_PREFIX_RE, ZH_POLITE_SWITCH_PREFIX_RE]);
  const parsedSelf = parsePureLensSwitchCommand(t, 'ontology', { onlySelfOrDeicticTarget: true });
  if (parsedSelf) {
    return parsedSelf.hasExplicitLensWord || stage === 'ontology' || /^(?:切换到|切换至|切换为|切到|切至)\s{0,2}(?:当前|现有|目前|原本|原来)$/.test(coreZh);
  }
  if (isPureSwitchBlocked(t) || isKnowledgeGraphBuildPrompt(t) || (endsWithMa && !allowPoliteMa)) return false;
  const coreEn = stripLeadRegexes(enBody, [EN_POLITE_SWITCH_PREFIX_RE, EN_PROJECT_SCOPE_PREFIX_RE, EN_POLITE_SWITCH_PREFIX_RE]);
  return BARE_SELF_KEEP_LENS_RE.test(coreEn) || BARE_SELF_KEEP_LENS_RE.test(coreZh);
}

function hasNonSwitchLensTaskContext(t: string, stage: StageId, lenses: ReadonlyArray<OntologyLensConfig>, selectedId: string | null): boolean {
  if (isDiagnosticOrInterrogativeGraphPrompt(t) || isEpistemicAuditPrompt(t)) return true;
  if (stage === 'studio' && selectedId && isDeicticGraphGovernancePrompt(t, selectedId)) return true;
  if (isLensComparisonPrompt(t, lenses)) return true;
  if (
    detectDeliverableIntent(t, undefined) !== null || isGraphGovernancePrompt(t) || isOntologyEvolutionPrompt(t) ||
    isOntologyInductionPrompt(t) || isKnowledgeGraphBuildPrompt(t) || isExplicitCurateScoperPrompt(t) ||
    (!/\blens(?:es)?\b|透镜|视角/i.test(t) && isCurationScoperPrompt(t))
  ) return true;
  return parsePureLensSwitchCommand(t, stage) === null;
}

function matchTargetLensSwitch(prompt: string, lenses: ReadonlyArray<OntologyLensConfig>, stage: StageId, selectedId: string | null = null): OntologyLensConfig | null {
  const t = prompt.trim();
  if (!lenses.length || !t || t.length > 200 || hasNonSwitchLensTaskContext(t, stage, lenses, selectedId)) return null;
  const parsed = parsePureLensSwitchCommand(t, stage);
  if (!parsed) return null;
  const clean = scrubNonLensAuditTerms(parsed.targetRaw);
  const normTarget = normalizeLensLookupToken(clean);
  if (!normTarget) return null;
  const candsOf = (l: OntologyLensConfig) => [l.slug, l.id, l.name, l.shortLabel].filter((v): v is string => Boolean(v?.trim()));
  for (const l of lenses) {
    if (candsOf(l).map(normalizeLensLookupToken).some((c) => c.length >= 2 && c === normTarget)) return l;
  }
  if (!parsed.hasExplicitLensWord) return matchCase04LensAlias(normTarget, lenses);
  const lower = clean.toLowerCase();
  const normHay = sliceWellFormedUtf16(clean, 200).toLowerCase().replace(/[\s_-]+/g, ' ').trim();
  let best: OntologyLensConfig | null = null, bestLen = 0;
  for (const l of lenses) {
    for (const v of candsOf(l)) {
      for (const c of [v.trim().toLowerCase(), normalizeLensLookupToken(v)]) {
        if (c && (containsLensCandidate(lower, c) || containsLensCandidate(normHay, c)) && c.length > bestLen) {
          best = l;
          bestLen = c.length;
        }
      }
    }
  }
  return best ?? matchCase04LensAlias(clean, lenses);
}

const isUnmatchedPureLensSwitchAttempt = (p: string, stage: StageId, lenses: ReadonlyArray<OntologyLensConfig>, sel: string | null = null): boolean => {
  const t = p.trim();
  return Boolean(t && t.length <= 200 && !hasNonSwitchLensTaskContext(t, stage, lenses, sel) && parsePureLensSwitchCommand(t, stage));
};

const EN_HIGHLIGHT_HYP_RE = /^(?:highlight|show\s{1,4}only|filter\s{1,4}(?:the\s{1,4})?(?:graph|canvas)\s{1,4}to|focus\s{1,4}on)\s{1,4}(?:the\s{1,4})?(?:epistemic\s{1,4})?(?:tensions?(?:\s{1,4}(?:and|&)\s{1,4}hypotheses)?|hypotheses(?:\s{1,4}(?:and|&)\s{1,4}tensions?)?|dashed\s{1,4}(?:edges|links|lines))\b/i;
const ZH_HIGHLIGHT_HYP_RE = /^(?:请)?(?:高亮|只看|筛选)[^\n]{0,30}(?:张力|假设|虚线)/;
const EN_HIGHLIGHT_OBS_RE =
  /^(?:highlight|show\s{1,4}only|filter\s{1,4}(?:the\s{1,4})?(?:graph|canvas)\s{1,4}to)\s{1,4}(?:the\s{1,4})?(?:confirmed\s{1,4}|verified\s{1,4})?observed\s{1,4}(?:edges|links|relations|facts)\b/i;
const ZH_HIGHLIGHT_OBS_RE = /^(?:请)?(?:高亮|只看|筛选)[^\n]{0,30}(?:实线|事实关系)/;
const EN_CLEAR_HL_RE = /^(?:clear|reset|remove)\s{1,4}(?:the\s{1,4})?(?:graph|canvas)\s{1,4}(?:highlight|filter)\b|^show\s{1,4}all\s{1,4}(?:graph\s{1,4})?(?:edges|links)\b/i;
const ZH_CLEAR_HL_RE = /^(?:请)?清除[^\n]{0,20}画布[^\n]{0,20}筛选|^(?:请)?恢复全部连线/;
const ZH_HL_LEAD_RE =
  /^(?:(?:在|使用|利用|用)[^\n，,。！？]{1,28}?(?:视角|透镜|图谱)(?:下|中|里|内|上)?[，,\s]{0,4})?(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我)\s{0,2})?/;

function stripCanvasHighlightLeadPrefix(trimmed: string): string {
  const afterPrep = extractAfterEnglishPrepositionalScope(trimmed);
  return stripLeadRegexes(afterPrep[0] ?? trimmed, [EN_POLITE_SWITCH_PREFIX_RE, ZH_HL_LEAD_RE]);
}

const HL_NON_GRAPH_RE = /\b(?:slice|slices|curate|source|sources|audio|video|pdf|document|interview|clip|photo|note)s?\b|切片|素材|资料|访谈|音频|视频|筛选页/i;

function isCoreCanvasHighlightPrompt(head: string): boolean {
  if (!head || head.length > 180 || HL_NON_GRAPH_RE.test(head) || /\b(?:what|why|how|whether|if)\b|为什么|怎么|如何|是否|有没有/i.test(head)) {
    return false;
  }
  const s = stripCanvasHighlightLeadPrefix(head.trim());
  if (
    EN_HIGHLIGHT_HYP_RE.test(s) || ZH_HIGHLIGHT_HYP_RE.test(s)
    || EN_HIGHLIGHT_OBS_RE.test(s) || ZH_HIGHLIGHT_OBS_RE.test(s)
    || EN_CLEAR_HL_RE.test(s) || ZH_CLEAR_HL_RE.test(s)
  ) return true;
  return /^highlight\s{1,4}(?:(?:the\s{1,4})?(?:canonical\s{1,4}|graph\s{1,4})?(?:node|entity|edge|link|relation)\s{1,4}|[^\n.!?。！？]{2,56})$/i
    .test(s.replace(/[.!?。！？]{1,4}$/, '').trim())
    || /^高亮\s{0,4}(?:(?:图谱|画布)(?:上|中)?(?:的)?\s{0,4})?(?:节点|实体|连线|关系)?\s{0,4}[^\s.!?。！？\n][^\n.!?。！？]{1,50}$/
      .test(s.replace(/(?:吗)?[.!?。！？]{0,4}$/, '').trim());
}

function matchCanvasHighlightFilter(
  prompt: string,
  stage: StageId,
  workspace?: StudioState,
): { filter: GraphCanvasFilter | null; selectedItemId?: string; summary: string; reply: string } | null {
  const t = prompt.trim();
  if (!t || t.length > 180 || isDiagnosticOrInterrogativeGraphPrompt(t) || HL_NON_GRAPH_RE.test(t)) return null;
  if (detectDeliverableIntent(t, undefined) !== null || isGraphGovernancePrompt(t) || isOntologyEvolutionPrompt(t) || isOntologyInductionPrompt(t) || isKnowledgeGraphBuildPrompt(t)) return null;
  const head = stripCanvasHighlightLeadPrefix(t);
  if (workspace) {
    const cleanEnd = head.replace(/(?:吗)?[.!?。！？]{0,4}$/, '').trim();
    const cleanEn = cleanEnd.length > 7 && cleanEnd.toLowerCase().endsWith(' please') ? cleanEnd.slice(0, -7).trimEnd() : cleanEnd;
    const m = /^highlight\s{1,4}(?:(?:the\s{1,4})?(?:canonical\s{1,4}|graph\s{1,4})?(?:node|entity|edge|link|relation)\s{1,4})?([^\n]{2,60})$/i
      .exec(cleanEn.replace(/\s{1,4}(?:on|in)\s{1,4}the\s{1,4}(?:graph|canvas)$/i, ''))
      ?? /^高亮\s{0,4}(?:(?:图谱|画布)(?:上|中)?(?:的)?\s{0,4})?(?:节点|实体|连线|关系)?\s{0,4}([^\n]{2,60})$/
        .exec(cleanEnd.replace(/在(?:图谱|画布)上$/, '').trim());
    if (m?.[1]) {
      const phrase = stripOuterQuotes(m[1].trim());
      if (!/\b(?:tensions?|hypotheses|hypothesis|dashed|observed|edges|links|lines|relations|facts)\b|张力|假设|虚线|实线|事实关系/i.test(phrase)) {
        const edge = workspace.relations.find((r) => r.id.toLowerCase() === phrase.toLowerCase());
        const resolvedId = edge?.id ?? resolveWorkspaceSurvivorNodeId(phrase, workspace, null);
        if (resolvedId) {
          const node = (workspace.canonicalNodes ?? []).find((n) => n.id === resolvedId) ?? deriveKnowledgeGraph(workspace, true).nodes.find((n) => n.id === resolvedId);
          const label = edge ? edge.id : node && 'canonicalName' in node ? node.canonicalName : (node?.name ?? resolvedId);
          return {
            filter: null, selectedItemId: resolvedId,
            summary: `Highlighted ${label} (${resolvedId}) on the graph canvas.`,
            reply: `Highlighted **${label}** (\`${resolvedId}\`) and spotlighted its connected neighborhood on the **03 Graph** canvas.`,
          };
        }
      }
    }
  }
  if (stage !== 'studio' && !/\b(?:(?:on|in)\s{1,4}the\s{1,4}graph|graph\s{1,4}canvas|on\s{1,4}the\s{1,4}canvas|dashed\s{1,4}(?:lines?|edges?|links?))\b|图谱上|画布上|虚线/i.test(t)) {
    return null;
  }
  if (EN_HIGHLIGHT_HYP_RE.test(head) || ZH_HIGHLIGHT_HYP_RE.test(head)) {
    return {
      filter: { kind: 'edgeNature', nature: 'hypothesis' },
      summary: 'Highlighted tensions and causal hypotheses on the graph canvas.',
      reply: 'Applied the **Tensions & Hypotheses** canvas filter — amber dashed epistemic leads are highlighted while routine observed edges are dimmed for inspection.',
    };
  }
  if (EN_HIGHLIGHT_OBS_RE.test(head) || ZH_HIGHLIGHT_OBS_RE.test(head)) {
    return {
      filter: { kind: 'edgeNature', nature: 'observed' },
      summary: 'Highlighted confirmed observed relations on the graph canvas.',
      reply: 'Applied the **Observed Facts** canvas filter — solid empirical edges remain highlighted on the graph.',
    };
  }
  if (EN_CLEAR_HL_RE.test(head) || ZH_CLEAR_HL_RE.test(head)) {
    return {
      filter: null,
      summary: 'Cleared graph canvas filter — showing all nodes and edges.',
      reply: 'Cleared the graph canvas filter so both solid `observed` relations and dashed `tension` / `hypothesis` leads are visible together.',
    };
  }
  return null;
}

const ZH_VO_DELIV_RE = new RegExp(`(?:起草|生成|合成|撰写|整理|输出|合并|整合|汇总|总结|编制|编写|制作)[^\\n]{0,35}(?:${EN_DELIV_ZH})(?!\\s{0,2}(?:中|里|内)(?:的)?)`);
const ZH_VO_SHULI_RE = /梳理[^\n，,。！？]{0,20}?(?:事件时间线|时间线|时序梳理|研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|研究报告|调查报告|分析报告|研究备忘录|备忘录|交付物|综述)(?!\s{0,2}(?:中|里|内)(?:的)?)/;
const ZH_OV_DELIV_RE = new RegExp(`(?:进行|开展|做(?:一(?:份|个|版|次|番|轮|下|点)|一下)?|完成)[^\\n，,。！？]{0,20}?(?:${EN_DELIV_ZH})(?:的)?\\s{0,4}(?:生成|起草|合成|撰写|整理|输出|汇总|总结|梳理|编制|编写|制作)`);
const EN_EPISTEMIC_SOURCE_REPORT_SUMMARY_RE = /\b(?:summari[sz]e|distill|compile|outline)\s{1,4}(?:(?:all|the|our|these|those|any|key|main|major)\s{1,4}){0,3}(?:[a-z-]{1,20}\s{1,4}){0,2}(?:contradictions|tensions|anomalies|discrepancies|conflicts|gaps|inconsistencies|blind\s{0,4}spots|hypotheses)\s{1,4}(?:(?:and|&)\s{1,4}(?:[a-z-]{1,20}\s{1,4}){0,1}(?:contradictions|tensions|anomalies|discrepancies|conflicts|gaps|inconsistencies)\s{1,4})?(?:in|from|within|across|inside|of)\s{1,4}(?:the|this|that|these|those|our)\s{1,4}(?:[a-z0-9#-]{1,24}\s{1,4}){0,3}(?:reports?|logs?|memos?|briefs?|documents?|notes?)\b(?![^\n]{0,60}\b(?:into|as)\s{1,4}(?:an?\s{1,4}|the\s{1,4}|our\s{1,4})?(?:[a-z-]{1,20}\s{1,4}){0,3}(?:report|brief|memo|framework|timeline|summary|deliverable)\b)/i;
const ZH_DIGIT_MAP: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

function inferDeliverableKindFromPrompt(prompt: string): DeliverableKind {
  const h = sliceClassifierHead(prompt);
  if (/\btimeline\b|\bchronolog|时间线|时序/i.test(h)) return 'timeline';
  if (/\bdesign\s+brief\b|\bintervention\b|\baction\s+brief\b|设计简报|干预/i.test(h)) return 'design';
  if (/\bcontradictions?\b|\btensions?\s*(?:&|and)\s*blindspots?\b|\btensions?\s+(?:report|brief|summary)\b|矛盾报告|张力报告|张力[^\n]{0,25}盲区/i.test(h)) return 'contradictions';
  if (/\bframework\b|研究框架|分析框架|框架/i.test(h)) return 'framework';
  return 'custom';
}

function detectDeliverableIntent(prompt: string, latestArtifact: GeneratedArtifact | null | undefined,
  stage: StageId = 'studio'): { kind: DeliverableKind; isSectionRewrite: boolean; inferredSectionIndex: number | null } | null {
  const head = sliceClassifierHead(prompt);
  if (!head || hasNegatedDirective(head) || hasConditionalOrDeferredQualifier(head) || isReportExplanationOrReadOnlyInquiry(head) || isUnpunctuatedOrExplicitQuestion(head, stage)) return null;
  const enSec = head.match(/\b(?:rewrite|revise|update|refine|expand|tighten)\s+(?:section|chapter|part)\s+(?:#?(\d{1,3})|"([^"\n]{1,120})")/i);
  const zhSec = head.match(/(?:定向)?(?:精修|改写|重写|修改|润色|扩写|更新)[^\n。！？]{0,80}?第\s*([0-9一二三四五六七八九十两]{1,4})\s*[节章段部分]/);
  if (enSec || zhSec) {
    let idx: number | null = null;
    if (enSec?.[1]) {
      const p = Number.parseInt(enSec[1], 10);
      if (Number.isFinite(p) && p >= 1) idx = p - 1;
    }
    else if (enSec?.[2] && latestArtifact) {
      const found = latestArtifact.sections.findIndex((s) => s.heading.toLowerCase().includes(enSec[2]!.trim().toLowerCase()));
      if (found >= 0) idx = found;
    }
    else if (zhSec?.[1]) {
      const p = ZH_DIGIT_MAP[zhSec[1]] ?? Number.parseInt(zhSec[1], 10);
      if (Number.isFinite(p) && p >= 1) idx = p - 1;
    }
    return { kind: latestArtifact?.kind ?? inferDeliverableKindFromPrompt(head), isSectionRewrite: true, inferredSectionIndex: idx };
  }
  if (isDiagnosticOrInterrogativeGraphPrompt(head, stage) || isOntologyInductionPrompt(head) || isKnowledgeGraphBuildPrompt(head)
    || isOntologyEvolutionPrompt(head) || isGraphGovernancePrompt(head)) return null;
  if (/\b(?:create|build|add|define|introduce)\s+(?:(?:an?|the|new|custom|observed|tension|hypothesis)\s+){0,4}(?:entity|entities|relation|relations|edge|edges|link|links|triple|triples|node|nodes|dimension|dimensions|type|types|lens|lenses)\b/i.test(head)) return null;
  const s04 = detectStage04SynthesisIntent(head, stage, latestArtifact);
  if (s04) return { kind: s04.kind, isSectionRewrite: s04.isSectionRewrite, inferredSectionIndex: s04.inferredSectionIndex };
  const ok = (EN_DELIVERABLE_SYNTH_RE.test(head) && !EN_EPISTEMIC_SOURCE_REPORT_SUMMARY_RE.test(head))
    || ZH_VO_DELIV_RE.test(head) || ZH_VO_SHULI_RE.test(head) || ZH_OV_DELIV_RE.test(head);
  return ok ? { kind: inferDeliverableKindFromPrompt(head), isSectionRewrite: false, inferredSectionIndex: null } : null;
}

const EN_CONFIRM_GOV_RE = new RegExp(
  [
    `\\bconfirm\\s{1,4}(?:(?:this|it|that|selected|current)|${EN_CONFIRM_MOD_SRC}(?:nodes?|entities|entity|items?|${EN_GOV_EXT}|observed)(?:\\s{1,4}(?:REL`,
    `|TR)-\\d{1,8}(?!\\d))?|that\\s{1,4}${EN_CONFIRM_MOD_SRC}(?:node|entity|item|edge|link|relation|triple|hypothesis|tension|lead)(?:\\s{1,4}(?:REL`,
    `|TR)-\\d{1,8}(?!\\d))?|(?:REL|TR)-\\d{1,8}(?!\\d))${EN_CONFIRM_TAIL_SRC}`,
  ].join(''),
  'i',
);
const EN_VERIFY_GOV_RE = new RegExp(
  [
    `\\bverify\\s{1,4}(?:(?:this|it|that|selected|current)(?=\\s{1,4}(?:(?:to|as|into)\\b|(?:using|with|citing|backed(?:\\s{1,4}by)?|via`,
    `|from)\\s{1,4}(?:(?:the\\s{1,4})?slices?\\b|SLC-\\d{1,8}(?!\\d))))|${EN_CONFIRM_MOD_SRC}(?:${EN_GOV_EXT})(?:\\s{1,4}(?:REL|TR)-\\d{1,8}(?!\\d))?(?=\\s{1,4}(?:to|as`,
    `|into)\\b)|that\\s{1,4}${EN_CONFIRM_MOD_SRC}(?:hypothesis|tension|lead)(?:\\s{1,4}(?:REL|TR)-\\d{1,8}(?!\\d))?(?=\\s{1,4}(?:to|as|into)\\b)|(?:REL`,
    `|TR)-\\d{1,8}(?!\\d)(?=\\s{1,4}(?:to|as|into)\\b)|(?:this|selected|current|(?:the\\s{1,4})?(?:selected|current))\\s{1,4}(?:edges?|links?|relations?|triples?|nodes?`,
    `|entities|entity|items?)(?:\\s{1,4}(?:REL|TR)-\\d{1,8}(?!\\d))?|that\\s{1,4}${EN_CONFIRM_MOD_SRC}(?:edge|link|relation|triple|node|entity|item)(?:\\s{1,4}(?:REL`,
    `|TR)-\\d{1,8}(?!\\d))?)${EN_CONFIRM_TAIL_SRC}`,
  ].join(''),
  'i',
);
const ZH_CONFIRM_GOV_RE = new RegExp(
  `(?<![已未待])确认(?:\\s{0,2}一下)?\\s{0,2}(?!(?:是否|有没有|有无|是不是|存不存在))(?:(?:为(?!什么|何)|成)|${ZH_CONFIRM_OBJ_SRC})`,
  'i',
);
const ZH_BA_CONFIRM_GOV_RE = /^(?:把|将)\s{0,2}(?:(?:这条|这根|这段|那条|那根|那段|它)|(?:(?:这条|这根|这段|这个|那条|那根|那段|那个|该|此|当前|选中|所选)(?:的)?\s{0,2})?(?:(?:待考|待核|冲突|矛盾|张力|假设|牵强|因果|跨源|未确认|已确认|已核实|虚线|实线)(?:的)?\s{0,2}){0,2}(?:节点|实体|连线|关系|边|三元组|假设|张力|虚线|实线|(?:REL|TR)-\d{1,8}(?!\d)))\s{0,2}(?:确认(?:\s{0,2}一下)?|标为|标记为|设为|改为|转为)(?:\s{0,2}(?:(?:为|成)\s{0,2})?(?:已核实|已确认|已验证)(?:(?:的)?\s{0,2}(?:实线|事实|观察事实|状态))?)?(?=\s{0,4}(?:吗)?\s{0,4}[。！？.!?]{0,4}$)/i;
const EN_GOV_GUARD_VERB_RE = /\b(?:merge|combine|unify|consolidate|deduplicate|rename|relabel|retype|reclassify|delete|remove|dismiss|drop|reject|promote|solidify|confirm|adjudicate|adopt|approve|uphold|overrule|verify|mark|set|change|connect|link)\b/i;
const ZH_GOV_GUARD_VERB_RE = /确认|裁决|采纳|核准|批准|否决|采信|升格|删|移除|剔除|忽略|驳回|合并|归并|重命名|改名|改类|转为|改为|设为|标为|标记为|添加关系|新增连线|建立连线/;
const EN_IMP_GOV_VERB_RE = /\b(?:merge|combine|unify|consolidate|deduplicate|rename|relabel|retype|reclassify|change|delete|remove|dismiss|drop|reject|promote|solidify|confirm|adjudicate|adopt|approve|uphold|overrule|verify|mark|set|add|create|build|connect|link)\b/i;
const EN_CMD_LEAD_RE = /^(?:(?:please|kindly|now|then|also|just|ok|okay|so|first|next|finally|and)\s{0,4},?\s{1,4}|go\s{1,4}ahead\s{1,4}and\s{1,4}|let['\u2019]s\s{1,4}|let\s{1,4}us\s{1,4}|(?:can|could|would|will)\s{1,4}you\s{1,4}|help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?|i\s{1,4}(?:want|need|would\s{1,4}like)\s{1,4}(?:you\s{1,4})?to\s{1,4}|i['\u2019]d\s{1,4}like\s{1,4}(?:you\s{1,4})?to\s{1,4}|we\s{1,4}(?:want|need)\s{1,4}(?:you\s{1,4})?to\s{1,4}){0,6}/i;
const ZH_CMD_LEAD_RE = /^(?:(?:请(?!问)(?:你|您)?|麻烦(?:你|您)?|劳驾|能否|可否|可以|能不能|可不可以|你能|您能|你可以|您可以|能够|能|帮忙|帮我们|帮我|替我们|替我|给我们|给我|现在|先|再|直接|马上|立即|立刻|然后|那就|就|也|(?:使用|用|结合|基于|通过|引用|根据|依据)\s{0,2}(?:(?:这些|该|这个|当前)?切片(?:\s{0,2}SLC-\d{1,8}(?:\s{0,2}[、,，和与及]\s{0,2}SLC-\d{1,8}){0,4})?|SLC-\d{1,8}(?:\s{0,2}[、,，和与及]\s{0,2}SLC-\d{1,8}){0,4})\s{0,2}[，,]?\s{0,2}(?:来|去)?)\s{0,2}){0,6}/i;
const EN_NEG_GOV_RE = /\b(?:do\s{1,4}not|don['\u2019]?t|does\s{1,4}not|doesn['\u2019]?t|did\s{1,4}not|didn['\u2019]?t|can\s{0,4}not|can['\u2019]t|could\s{1,4}not|couldn['\u2019]?t|should\s{1,4}not|shouldn['\u2019]?t|would\s{1,4}not|wouldn['\u2019]?t|will\s{1,4}not|won['\u2019]?t|must\s{1,4}not|mustn['\u2019]?t|need\s{1,4}not|needn['\u2019]?t|never|not\s{1,4}to|no\s{1,4}need\s{1,4}to)\s{1,4}(?:(?:please|yet|ever|just|actually|really|now|go\s{1,4}ahead\s{1,4}and|be\s{1,4}able\s{1,4}to|able\s{1,4}to|(?:want|wish|intend|plan|mean|need|have|try)\s{1,4}to)\s{1,4}){0,2}(?:confirm|adjudicate|adopt|approve|uphold|overrule|verify|promote|solidify|delete|remove|dismiss|drop|reject|merge|combine|unify|consolidate|deduplicate|rename|relabel|retype|reclassify|mark|set|change|link|connect)\b/i;
const ZH_NEG_GOV_RE = /(?:(?<![能可要用需该应])(?:不要|不用|不必|不需要|不能|不可以|不可|不该|不应该|不应|不准|不得)|无需|无须|毋须|无法|没法|没办法|(?<![识区类分特个级性差辨告派鉴])别|请勿|切勿|勿|禁止|(?<!有)没有|并未|尚未|还未|未曾|暂不|暂时不|暂缓|推迟|延后|搁置|(?<![能可要用需该应是有存])不)\s{0,2}(?:(?:再|先|急着|着急|直接|马上|立即|立刻|随便|轻易|贸然|去|想|打算|准备|会|愿意|希望|要)\s{0,2}){0,2}(?:(?:把|将)\s{0,2}[^\n，,。！？]{1,40}?\s{0,2})?(?:确认|裁决|采纳|核准|批准|否决|核实|验证|采信|升格|删除|删掉|删了|删去|删|移除|剔除|忽略|驳回|合并|归并|重命名|改名|改类|转为|改为|设为|标为|标记为)/;
const EN_WH_RE = /\b(?:why|how|where|who|whom|whose|when|whether|(?:what|which)(?!\s{1,4}slices?\b))\b/i;
const ZH_WH_RE = /什么|哪些|哪个|哪条|哪根|哪份|哪段|哪里|哪儿|谁|多少|为什么|为何|怎么|怎样|如何/;
const EN_DELIB_RE = /\b(?:should|shall|ought\s{1,4}to|must)\s{1,4}(?:we|i|they|you|it|the|this|that|these|those|our)\b|\b(?:do|does|did)\s{1,4}(?:we|i|you|they)\s{1,4}(?:need|have|want)\s{1,4}to\b|\bis\s{1,4}it\s{1,4}(?:ok|okay|safe|wise|necessary|worth|appropriate|right|better|possible)\b|\bwhether\s{1,4}to\b/i;
const ZH_DELIB_RE = /是否|是不是|要不要|该不该|应不应该|应不应|需不需要|值不值得|应该|应当|有没有必要|有必要吗|如果|假如|假若|倘若/;
const EN_CLAUSE_INIT_Q_RE = /^(?:is|are|was|were|does|do|did|has|have|had|should|shall|(?:can|could|would|will|may|might)(?=\s{1,4}(?!(?:you|we|i|u|please|it\s{1,4}be)\b)[a-z0-9#"'\u201c])|(?:(?:please\s{1,4})?(?:tell\s{1,4}(?:me|us)\s{1,4})?)?(?:what|which|why|how|where|who|whom|whose|when|whether)(?!\s{1,4}slices?\b))\b/i;
const ZH_CLAUSE_INIT_Q_RE = /^(?:请问\s{0,2})?(?:为什么|为何|怎么|怎样|如何|什么是|是什么|有哪些|哪些(?!\s{0,2}(?:切片|素材))|哪个(?!\s{0,2}(?:切片|素材))|哪条(?!\s{0,2}(?:切片|素材))|哪根|哪份|哪段(?!\s{0,2}(?:切片|素材))|哪里|哪儿|存在什么|存在哪些|有什么|什么(?!\s{0,2}(?:切片|素材))|谁|多少|是否|有没有|有无|是不是|要不要|该不该|应不应该|需不需要)/;
const EN_PREP_START_RE = new RegExp(`^${EN_POL_PLS}(?:in|under|within|using|use|with|according\\s{1,4}to|from|based\\s{1,4}on|on|for)\\s{1,4}`, 'i');
const EN_SCOPE_NOUN_RE = /\b(?:lens(?:es)?|projects?|workspaces?|studies|study|cases?|stages?|graphs?|canvas|views?)\b/i;
const EN_COMPOUND_SW_RE = new RegExp(
  `^${EN_POL_PLS}(?:${EN_SW_PROJ}(?:\\s{0,4},\\s{0,4}|\\s{1,4}))?${EN_POLITE_OPT.replace('(?:(?:please|now)\\s{1,4})?', '(?:(?:please|now)\\s{1,4}(?:,\\s{0,4})?)?')}(?:switch|change|set|activate|apply|select|use)\\s{1,4}`,
  'i',
);
const EN_ANALYTICAL_RE = /^(?:audit(?!\s{1,4}(?:chain\s{1,4})?lens(?:es)?\b)|check|analyze|compare|contrast|trace|validate|corroborate|cross[-\s]?check|analyse|inspect|investigate|diagnose|spot|find|identify|surface|evaluate|assess|summarize|summarise|outline|explain|describe|clarify|elaborate|review|examine|determine|see|infer|detect|uncover|(?:walk|talk)\s{1,4}(?:(?:me|us)\s{1,4})?through|talk\s{1,4}about|break\s{1,4}(?:(?:it|this|that|them)\s{1,4})?down|look\s{1,4}(?:(?:closely|carefully)\s{1,4})?(?:at|into|for|over|through)|(?:take|have)\s{1,4}a\s{1,4}(?:closer\s{1,4}|quick\s{1,4}|brief\s{1,4})?look|give\s{1,4}(?:(?:me|us)\s{1,4})?(?:an?\s{1,4})?(?:(?:quick|brief|short|detailed)\s{1,4})?(?:overview|summary|breakdown|explanation|analysis|assessment|rundown)|(?:run|perform|conduct|do)\s{1,4}(?:an?\s{1,4}|the\s{1,4})?(?:[\w-]{1,20}\s{1,4}){0,3}(?:analysis|audit|check|diagnosis|inspection|review|assessment|evaluation|investigation)|tell\s{1,4}(?:me|us|if|whether|what|why|how|which|where|who|when)|what|why|how|where|which|who|when|whether|is|are|was|were|does|do|did|has|have|had|should|(?:can|could|would|will|may)(?!\s{1,4}(?:you|we|i)\b))\b/i;
const EN_DIRECT_POLITE_RE = /^(?:(?:please|now|kindly)\s{1,4}(?:,\s{0,4})?)?(?:can|could|would|will|may)\s{1,4}you\b|^(?:please|kindly)\s{1,4}/i;
const ZH_DIAG_YN_RE = /是否|有没有|有无|是不是|存不存在/;
const ZH_DIAG_COMP_RE = /是否|有没有|有无|是不是|存不存在|什么|哪些|哪个|哪里|哪儿|为什么|怎么|如何|多少/;
const ZH_DIAG_MATRIX_RE = /确认|核实|验证|看看|看下|看一看|查查|查一下|告诉(?:我|我们)|了解(?:一下)?/;
const ZH_ANALYTICAL_CTX_RE = new RegExp(
  [
    `^${ZH_POLITE_OPT}(?:(?:(?:(?:把|将|从|由)[^\\n，,。！？]{0,34}?)?(?:${ZH_SW_VERBS}|切换|启用|应用|选择|使用)(?:[^\\n，,。！？]{0,26}?(?:透镜`,
    `|视角)${LENS_Q_SRC}(?:\\s{0,2}[（(][^\\n）)]{1,30}[）)])?\\s{0,4}(?:[，,]\\s{0,4})?(?:${ZH_SW_CONJ})?|[^\\n，,。！？]{1,28}?(?:[，,]\\s{0,4}(?:${ZH_SW_CONJ})?`,
    `|\\s{0,4}${ZH_SW_CONJ}))|(?:在|基于|结合|根据|围绕|针对)(?:[^\\n，,。！？]{1,30}?(?:视角|透镜|课题|项目|工作区|图谱|阶段)(?:下|中|里|内|上|基础上)?[，,\\s]{0,4}|[^\\n，,。！？透镜视角]{1,24}?[，,]\\s{0,4})|(?:基于`,
    `|结合|根据)[^\\n，,。！？透镜视角]{1,24}?\\s{0,4}|从[^\\n，,。！？切换改设]{1,26}?(?:视角|透镜|角度|层面)(?:下|中|里|内|出发|来看)?[，,\\s]{0,4}(?!\\s{0,2}(?:切换|切到|切至|换到|换至|换成|改为|改成|设为|设成))|(?:使用|利用|用`,
    `|通过|借助|以)[^\\n，,。！？]{0,24}?(?:透镜|视角|课题|项目|工作区|图谱)(?:下|中|里|内)?[，,\\s]{0,4}(?:${ZH_SW_CONJ})?)${ZH_POLITE_OPT}(?:${ZH_SW_CONJ})?){0,2}(?:(?:进行|开展|做(?:一(?:次|番|个|轮|下|点`,
    `|份|版)|一下)?|完成)\\s{0,4}(?![^\\n，,。！？]{0,20}(?:${EN_DELIV_ZH})(?:的)?\\s{0,4}(?:生成|起草|合成|撰写|整理|输出|汇总|总结|梳理|编制|编写|制作))[^\\n，,。！？]{0,18}?)?(?:审计|检查|诊断|分析|查看|审视|观察|(?:核实`,
    `|验证)(?:一下)?(?!\\s{0,2}(?:一下\\s{0,2})?(?:为|成))|(?<![已未待])确认(?:\\s{0,2}一下)?(?!\\s{0,2}(?:一下\\s{0,2})?(?:(?:为(?!什么|何)|成)|(?:这条|这根|这段|这个|那条|那根|那段|那个|当前|选中|所选`,
    `|它)(?=\\s{0,4}${ZH_CONF_SFX}\\s{0,4}(?:吗)?\\s{0,4}(?:[。！？.!?]|$|[，,]?\\s{0,2}[（(]?\\s{0,2}(?:在|使用|用|结合|基于|通过|引用|根据)[^\\n，,。！？.!?确认]{1,24}?(?:视角|透镜|切片`,
    `|SLC-\\d+)\\s{0,4}(?:下|中|里|内)?[）)]?\\s{0,4}(?:吗)?\\s{0,4}[。！？.!?]{0,4}$))|(?:(?:这条|这根|这段|这个|那条|那根|那段|那个|该|此|当前|选中|所选)(?:的)?\\s{0,2})?(?:(?:待考|待核|冲突|矛盾|张力|假设|牵强|因果`,
    `|跨源|未确认|已确认|已核实|虚线|实线)(?:的)?\\s{0,2}){0,2}(?:${ZH_GRAPH_NO}|(?:REL|TR)-\\d{1,8}(?!\\d))(?=\\s{0,4}${ZH_CONF_SFX}\\s{0,4}(?:吗)?\\s{0,4}(?:[。！？.!?]|$|(?:为(?!什么|何)|成)`,
    `|[，,]?\\s{0,2}[（(]?\\s{0,2}(?:在|使用|用|结合|基于|通过|引用|根据)[^\\n，,。！？.!?确认]{1,24}?(?:视角|透镜|切片|SLC-\\d+)\\s{0,4}(?:下|中|里|内)?[）)]?\\s{0,4}(?:吗)?\\s{0,4}[。！？.!?]{0,4}$))))|核查`,
    `|核对|复盘|研判|比对|对比|比较|追踪|追溯|印证|佐证|看看|看下|看一看|排查|寻找|发现|识别|评估|解释|说明|描述|介绍|解读|总结|梳理|概括|概述|${ZH_TALK_V}|剖析|盘点|探讨|查一下|查一查|查查|了解一下|了解|告诉(?:我|我们|大家|一下)?|为什么|怎么|如何|什么是|是什么|有哪些`,
    `|哪些|哪个|哪里|哪儿|存在什么|存在哪些|有什么|什么|多少|谁|是否|有没有|有无|是不是|存不存在)|^${ZH_POLITE_OPT}(?:在[^\\n，,。！？]{1,24}?(?:课题|项目|工作区)(?:中|里|内)?[，,\\s]{0,4})?${ZH_POLITE_OPT}(?:(?:把|将|从`,
    `|由)[^\\n，,。！？]{0,30}?)?(?:切换到|切换至|切换为|切换|切到|切至|换到|换至|换成|改为|改成|设为|设成|启用|使用)\\s{0,2}[^\\s，,。！？.!?视角透镜切换改设从由把将（()）]{2,16}?(?:(?:${ZH_TALK_V}|看看|看下|看一看|查一下`,
    `|查一查)\\s{0,2}[^\\s，,。！？.!?吗视角透镜（()）][^\\n，,。！？.!?吗视角透镜（()）]{0,28}|(?:进行|开展|做(?:一(?:次|番|个|轮|下|点)|一下)?|完成)\\s{0,2}[^\\n，,。！？.!?视角透镜吗（()）]{0,18}?(?:审计|分析|排查|评估|诊断|检查`,
    `|核实|验证|核查)|(?:审计|分析|排查|评估|诊断|检查|查看|核实|验证|核查|解释|说明|解读|介绍|梳理|盘点|剖析|对比|比较|追踪|追溯|印证|佐证)(?:一下)?(?!\\s{0,2}(?:视角|透镜|吗|${ZH_SW_VERBS}`,
    `|[（()）]))\\s{0,2}[^\\s，,。！？.!?视角透镜吗（()）][^\\n，,。！？.!?视角透镜吗（()）]{1,28})(?![^\\n，,。！？]{0,24}(?:视角`,
    `|透镜)${LENS_Q_SRC}(?:\\s{0,2}[（(][^\\n）)]{1,30}[）)])?\\s{0,4}(?:吗)?\\s{0,4}[。！？.!?]{0,4}$)`,
  ].join(''),
);
const ZH_INT_PAT_RE = /是什么关系|是什么原因|有哪些(?:问题|矛盾|张力|风险|隐患|盲区|缺口|证据|原因)|存在(?:什么|哪些)(?:问题|矛盾|张力|风险|隐患|盲区|缺口|关系)|为什么/;
const ZH_POLITE_MODAL_RE = /^(?:(?:在|从|基于|结合|根据|使用|利用|用|通过)[^\n，,。！？]{1,30}?(?:(?:视角|透镜|课题|项目|工作区|图谱|阶段)(?:下|中|里|内|上)?[，,\s]{0,4}|[，,]\s{0,4}))?(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:能否|可以|能不能|可不可以|麻烦|劳驾|请帮我|请替我|请|能帮我|能够帮我|(?:能|能够)(?=把|将|删|改|合|重|采|转|设|切|高|筛|只|恢|添|导|归|新|起|生|进|开|完|做|编|写|制|梳|汇|总|整|撰|输|确|构|提|抽|建|搭|填|一))/;
const WH_OR_DIAG_RE = /\b(?:what|why|how|where|which|who|when|whether)\b|\b(?:verify|confirm|see|determine|check)\s{1,4}if\b|\b(?:blind\s{0,4}spots?|evidence\s{1,4}gaps?|contradictions?|root\s{1,4}causes?)\b|什么|哪些|哪个|哪儿|哪里|谁|多少|为什么|怎么|如何|是否|有没有|有无|是不是|存不存在|了吗\s{0,4}[？?]$|孤证|断链|盲区|缺口/i;
const POLITE_NON_ANALYTICAL_CMD_RE = /\b(?:rename|relabel|retype|reclassify|delete|remove|drop|dismiss|reject|merge|combine|unify|promote|solidify|link|connect|highlight|clear|reset|restore|filter|focus|scope|narrow|show\s{1,4}only|exclude|unfocus|hide|add|ingest|import|load|pull\s{1,4}in|bring\s{1,4}in|activate|switch|change|set|mark|draft|generate|synthesize|write|compose|produce|create|build|rebuild|re-build|extract|re-extract|populate|construct|refresh|evolve|extend|induce|configure|setup|bind)\b|重命名|改名|改类|修改|归类|删(?:掉|除|了)?|移除|剔除|忽略|驳回|合并|归并|采信|确认为(?!什么|何)|升格|转为|改为|设为|建立连线|新增连线|添加关系|高亮|清除|重置|恢复|筛选|聚焦|过滤|只看|只保留|去掉|排除|添加|导入|加入|补采|引入|加载|切换|切到|切至|换到|换至|换成|启用|新增|增加|创建|定义|扩展|演化|归纳|构建|提取|抽取|重建|重新建图|建图|搭建|建立|填充|起草|生成|撰写|合成|编制|编写|制作|整理|输出|汇总|总结|梳理[^\n，,。！？]{0,20}?(?:事件时间线|时间线|时序梳理|研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|研究报告|调查报告|分析报告|研究备忘录|备忘录|交付物|综述)(?!\s{0,2}(?:中|里|内)(?:的)?)|配置模型|绑定模型/i;
const stripQuotedSpans = (h: string): string => h.replace(/"[^"\n]{0,160}"|\u201c[^\u201d\n]{0,160}\u201d|\u300c[^\u300d\n]{0,160}\u300d|\u300e[^\u300f\n]{0,160}\u300f/g, ' ');
const stripEnCmd = (c: string): string => {
  const m = EN_CMD_LEAD_RE.exec(c);
  return m && m[0].length ? c.slice(m[0].length).trimStart() : c;
};
const stripZhCmd = (c: string): string => {
  const m = ZH_CMD_LEAD_RE.exec(c);
  return m && m[0].length ? c.slice(m[0].length).trimStart() : c;
};
const atHead = (c: string, re: RegExp): boolean => re.exec(c)?.index === 0;

function extractAfterEnglishPrepositionalScope(head: string): string[] {
  const prep = EN_PREP_START_RE.exec(head);
  if (!prep) return [];
  const start = prep[0].length;
  const end = findAsciiClauseEnd(head, start, 72);
  const win = head.slice(start, end);
  const out: string[] = [];
  const ci = win.indexOf(',');
  if (ci >= 1) {
    const a = head.slice(start + ci + 1).trimStart();
    if (a) out.push(a);
  }
  let off = 0;
  while (off < win.length) {
    const m = EN_SCOPE_NOUN_RE.exec(win.slice(off));
    if (!m || m.index === undefined) break;
    const nEnd = off + m.index + m[0].length;
    const raw = head.slice(start + nEnd);
    const sep = /^(?:\s{0,4},\s{0,4}|\s{1,4}to\s{1,4}|\s{1,4})/i.exec(raw);
    if (sep) {
      const a = raw.slice(sep[0].length).trimStart();
      if (a && !out.includes(a)) out.push(a);
    }
    off = nEnd;
  }
  return out;
}

function extractAfterEnglishCompoundSwitch(head: string): string[] {
  const sw = EN_COMPOUND_SW_RE.exec(head);
  if (!sw) return [];
  const out: string[] = [];
  const start = sw[0].length;
  const end = findAsciiClauseEnd(head, start, 140);
  const win = head.slice(start, end), lower = win.toLowerCase();
  for (const conn of [' and ', ' then ', ' to ']) {
    let pos = lower.indexOf(conn);
    while (pos >= 0) {
      const a = head.slice(start + pos + conn.length).trimStart();
      if (a) out.push(a);
      pos = lower.indexOf(conn, pos + conn.length);
    }
  }
  const ci = win.indexOf(',');
  if (ci >= 1) {
    const a = head.slice(start + ci + 1).trimStart().replace(/^(?:and|then)\s{1,4}/i, '');
    if (a) out.push(a);
  }
  return out;
}

function collectCommandClauses(head: string): string[] {
  const out: string[] = [];
  const push = (c: string) => {
    const t = c.trim();
    if (t && out.length < 16 && !out.includes(t)) out.push(t);
  };
  push(head);
  const stripped = stripGovernanceLensContext(head);
  push(stripped);
  for (const base of [head, stripped]) {
    if (!base) continue;
    for (const a1 of extractAfterEnglishPrepositionalScope(base)) {
      push(a1);
      for (const a2 of extractAfterEnglishPrepositionalScope(a1)) push(a2);
    }
    for (const a of extractAfterEnglishCompoundSwitch(base)) push(a);
  }
  return out;
}

const isAnchoredEnConfirmGov = (h: string): boolean => /\bconfirm\b/i.test(h) && collectCommandClauses(h).some((c) => atHead(stripEnCmd(c), EN_CONFIRM_GOV_RE));
const isAnchoredEnVerifyGov = (h: string): boolean => /\bverify\b/i.test(h) && collectCommandClauses(h).some((c) => atHead(stripEnCmd(c), EN_VERIFY_GOV_RE));
const isAnchoredZhConfirmGov = (h: string): boolean =>
  h.includes('确认') && collectCommandClauses(h).some((c) => {
    const core = stripZhCmd(c);
    return atHead(core, ZH_CONFIRM_GOV_RE) || ZH_BA_CONFIRM_GOV_RE.test(core);
  });
const hasEnImpGovHead = (h: string): boolean =>
  EN_IMP_GOV_VERB_RE.test(h) && collectCommandClauses(h).some((c) =>
    stripQuotedSpans(c).split(/[.!?]\s{1,4}(?=[A-Z*>\u2022-])/)
      .some((s) => atHead(stripEnCmd(s.replace(/^[*>\u2022-]{1,4}\s{0,2}/, '')), EN_IMP_GOV_VERB_RE)),
  );
const hasZhGovCmdHead = (h: string): boolean =>
  !/^请问/.test(h) && collectCommandClauses(h).some((c) =>
    /^(?:把|将(?!会|要|被)|(?:(?:这个|那个|这条|那条|当前|选中)?(?:节点|实体|连线|关系|三元组|假设|张力|虚线|实线)|(?:REL|TR)-\d{1,8})?\s{0,2}(?:合并|归并|重命名|改名|改类|修改|归类|删|移除|剔除|忽略|驳回|采信|确认为(?!什么|何)|升格|转为|改为|设为|标为|标记为|添加关系|新增连线|建立连线))/i
      .test(stripZhCmd(c)),
  );

function matchesEnAddEdgeBetween(head: string): boolean {
  if (!/\b(?:edge|link|relation|triple)\b/i.test(head) || !/\b(?:between|from|to)\b/i.test(head)) return false;
  let off = 0;
  while (off < head.length) {
    const m = /\b(?:add|create|build|connect)\b/i.exec(head.slice(off));
    if (!m || m.index === undefined) return false;
    const idx = off + m.index;
    if (/^(?:add|create|build|connect)\b[\s\S]{0,30}\b(?:an?\s{1,4})?(?:observed\s{1,4}|tension\s{1,4}|hypothesis\s{1,4})?(?:edge|link|relation|triple)\b[\s\S]{0,40}\b(?:between|from|to)\b/i.test(head.slice(idx, idx + 120))) return true;
    off = idx + Math.max(1, m[0].length);
  }
  return false;
}

function matchesZhMergeInto(head: string): boolean {
  if (!/(?:合并|归并)/.test(head) || !/(?:到|至|入)/.test(head)) return false;
  let off = 0;
  while (off < head.length) {
    const m = /合并|归并/.exec(head.slice(off));
    if (!m || m.index === undefined) return false;
    const idx = off + m.index, after = head.slice(idx, idx + 140);
    if (/^(?:合并|归并)\s{0,4}[^\n，,。！？]{1,60}?\s{0,4}(?:到|至|入)\s{0,4}[^\s\n，,。！？]/.test(after)) return true;
    if (/^(?:合并|归并)\s{0,4}(?:到|至|入)\s{0,4}[^\s\n，,。！？]/.test(after)) {
      const before = head.slice(Math.max(0, idx - 68), idx);
      let cb = before;
      for (let i = before.length - 1; i >= 0; i--) {
        if ('\n，,。！？'.includes(before[i]!)) {
          cb = before.slice(i + 1);
          break;
        }
      }
      if (/(?:把|将)\s{0,4}[^\s\n，,。！？]/.test(cb)) return true;
    }
    off = idx + 2;
  }
  return false;
}

const matchesEnGovMut = (h: string): boolean =>
  /\b(?:merge|combine|unify|consolidate|deduplicate)\b[\s\S]{0,80}\b(?:nodes?|entities|entity|duplicates?)\b/i.test(h) ||
  /\b(?:merge|combine|unify)\b\s+(?![^\n]{0,120}\b(?:slices?|sources?|curate|framework|brief|report|timeline|memo|deliverables?|facts?|evidence|findings?)\b)[^\n]{1,80}?\s+\b(?:into|with)\b\s+/i.test(h) ||
  /\b(?:rename|relabel)\b[\s\S]{0,80}\b(?:nodes?|entities|entity)\b/i.test(h) ||
  /\b(?:rename|relabel)\b\s+[^\n]{1,80}?\s+\b(?:to|as)\b\s+/i.test(h) ||
  /\b(?:retype|reclassify|change\s+(?:the\s+)?type\s+of)\b[\s\S]{0,80}\b(?:nodes?|entities|entity|to|as)\b/i.test(h) ||
  /\b(?:delete|remove|dismiss|drop|reject)\b[\s\S]{0,80}\b(?:nodes?|entities|entity|edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|leads?|observed\s+(?:edges?|links?|relations?|facts?)|REL-\d+|TR-\d+)\b/i.test(h) ||
  /\b(?:promote|solidify)\b[\s\S]{0,80}\b(?:edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|leads?|observed|REL-\d+|TR-\d+)\b/i.test(h) ||
  /\b(?:mark|set|change)\s{1,4}(?:this|it|that|selected|current)\s{1,4}(?:to|as|into)\s{1,4}(?:(?:an?|the)\s{1,4})?(?:confirmed\s{1,4}|verified\s{1,4})?(?:observed|fact|solid|tensions?|hypothes[ei]s)\b/i.test(h) ||
  /\b(?:mark|set|change)\b[^\n]{0,60}\b(?:edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|leads?|REL-\d+|TR-\d+)\b[^\n]{0,40}\b(?:to|as|into)\s{1,4}(?:(?:an?|the)\s{1,4})?(?:confirmed\s{1,4}|verified\s{1,4})?(?:observed|fact|solid|tensions?|hypothes[ei]s)\b/i.test(h) ||
  matchesEnAddEdgeBetween(h);

const matchesZhGovMut = (h: string): boolean =>
  /(?:重命名|改名|改类|修改(?:(?:这个|那个|当前|选中)?(?:节点|实体))?类型|归类为|(?:转为|改为|设为|标为|标记为)(?:已确认|已核实|已验证)?(?:实线|事实|观察事实|张力|矛盾|因果假设|假设|已核实|已确认|已验证)|采信为(?:实线|事实|已确认|已核实)|升格为|添加关系|新增连线|建立连线)/.test(h) ||
  /(?:合并|归并|删掉|删除|移除|剔除|忽略|驳回|采信|确认为(?!什么|何))[\s\S]{0,30}(?:节点|实体|连线|关系|边|三元组|假设|张力|虚线|实线|图谱|REL-\d+|TR-\d+)/i.test(h) ||
  /(?:节点|实体|连线|关系|边|三元组|假设|张力|虚线|实线|REL-\d+|TR-\d+)[\s\S]{0,20}(?:合并|归并|删掉|删除|移除|剔除|忽略|驳回|采信|确认为(?!什么|何)|标为|标记为|设为|改为|转为|升格)/i.test(h) ||
  (matchesZhMergeInto(h) && !/(?:切片|素材|框架|简报|报告|时间线|备忘录|交付物|综述)/.test(h));

const trimTrailingPunct = (raw: string, maxChars: number): string => {
  let end = raw.length;
  let count = 0;
  while (end > 0 && count < maxChars && '.!?。！？'.includes(raw[end - 1]!)) {
    end -= 1;
    count += 1;
  }
  return raw.slice(0, end).trimEnd();
};

const findAsciiClauseEnd = (text: string, start: number, maxLen: number): number => {
  const maxEnd = Math.min(text.length, start + maxLen);
  for (let i = start; i < maxEnd; i++) {
    if ('.!?\n'.includes(text[i]!)) return i;
  }
  return maxEnd;
};

const EN_DELIVERABLE_NOUN_SRC =
  '(?:research\\s+framework|analytical\\s+framework|framework|design\\s+brief|intervention\\s+brief|action\\s+brief|contradictions?\\s+(?:report|brief|summary)|tensions?\\s*(?:&|and)\\s*blindspots?|tensions?\\s+(?:report|brief|summary)|chronological\\s+timeline|event\\s+timeline|timeline|field\\s+memo|synthesis\\s+memo|deliverables?|report|brief|memo)';
const EN_DELIVERABLE_SYNTH_RE = new RegExp(
  `\\b(?:draft|generate|synthesize|write|compose|produce|create|build|consolidate|combine|unify|compile|summarize|summarise|distill)\\b[\\s\\S]{0,70}\\b${EN_DELIVERABLE_NOUN_SRC}\\b`,
  'i',
);
const EN_DELIVERABLE_SYNTH_LINE_RE = new RegExp(
  `\\b(?:draft|generate|synthesize|write|compose|produce|create|build|consolidate|combine|unify|compile|summarize|summarise|distill)\\b[^\\n]{0,70}\\b${EN_DELIVERABLE_NOUN_SRC}\\b`,
  'i',
);
const isBlockedOntOrKgHead = (h: string): boolean =>
  !h || /^请问/.test(h) || EN_NEG_GOV_RE.test(h) ||
  /\b(?:do\s{1,4}not|don['\u2019]?t|never|not\s{1,4}yet)\b|不要|不用|不必|先别|请勿|切勿|暂不/i.test(h);

function isOntologyInductionPrompt(prompt: string): boolean {
  const h = sliceClassifierHead(prompt);
  if (isBlockedOntOrKgHead(h)) return false;
  return collectCommandClauses(h).some((c) =>
    /^(?:induce|propose|discover|derive|generate|build|construct)\b[^\n.!?]{0,48}\b(?:lenses|ontology(?:\s{1,4}(?:framework|schema|structure|model))?)\b/i.test(stripEnCmd(c)) ||
    /^(?:从(?:当前|已)?(?:聚焦|选中|选定)(?:的)?(?:切片|线索)\s{0,2}|(?:根据|基于|结合)(?:这些|当前|上述|已有)?(?:切片|线索|材料|文献)\s{0,2})?(?:归纳|生成|冷启动|提取|构建|建立|搭建)[^\n。！？]{0,28}(?:透镜|视角|本体框架|本体结构|本体模型)/.test(stripZhCmd(c)),
  );
}

function isKnowledgeGraphBuildPrompt(prompt: string): boolean {
  const h = sliceClassifierHead(prompt);
  if (isBlockedOntOrKgHead(h)) return false;
  if (matchesEnAddEdgeBetween(h) || /(?:之间|从[^\n，,。！？]{1,24}到)[^\n。！？]{0,20}(?:添加|新增|建立|创建)(?:关系|连线|边|三元组)/.test(h)) return false;
  if (detectStage03KgBuildIntent(h)) return true;
  return collectCommandClauses(h).some((c) =>
    /^(?:one[-\s]?click\s{1,4})?(?:re[-\s]?build|re[-\s]?extract|re[-\s]?generate|build|extract|generate|construct|populate|refresh)\b[^\n.!?]{0,56}\b(?:knowledge\s{1,4}graph|kg\b|(?:(?:the|our|this|current|project|full|entire|stage\s{0,2}0?3)\s{1,4}){0,2}graph\b(?!\s{1,4}(?:filter|highlight|deliverable|report|brief|memo)\b)|(?:(?:all|the|canonical|grounded|observed)\s{1,4}){0,2}(?:entities|nodes)\s{0,4}(?:,|&|\band\b|\bwith\b|\bplus\b)\s{0,4}(?:(?:all|the|observed|directed|canonical)\s{1,4}){0,2}(?:relations|relationships|edges|triples|links))\b/i.test(stripEnCmd(c)) ||
    /^(?:从[^\n，,。！？]{0,24}(?:切片|线索|文献|论文|材料)\s{0,2}[，,]?\s{0,2}|(?:根据|基于|结合|针对)[^\n，,。！？]{0,24}(?:切片|线索|材料|文献|论文|数据源)\s{0,2}[，,]?\s{0,2})?(?:一键\s{0,2})?(?:(?:开始|立即|直接|自动)\s{0,2})?(?:(?:重新|再次)\s{0,2})?(?:建图(?=$|[。！？.!?\s]|吗|吧)|(?:构建|提取|抽取|生成|建立|搭建|填充|重建|刷新)[^\n。！？]{0,30}(?:知识图谱|图谱|(?:规范)?(?:实体|节点)(?:与|和|及|以及|、)(?:观测)?(?:关系|连线|三元组)))/.test(stripZhCmd(c)),
  );
}

function isOntologyEvolutionPrompt(prompt: string): boolean {
  const h = sliceClassifierHead(prompt);
  if (!h || /^请问/.test(h) || isPureLensSwitchCommand(h, 'ontology') || isBareSelfOrDeicticLensSwitchPrompt(h, 'ontology')) return false;
  return collectCommandClauses(h).some((c) =>
    /^(?:(?:add|create|define|introduce|evolve|extend)\b[^\n.!?]{0,40}\b(?:(?:custom|new)\s{1,4}type|entity\s{1,4}type|relation\s{1,4}type|dimension|concept|category|ontology(?:\s{1,4}type)?)\b|reframe\b[^\n.!?]{0,30}\b(?:ontology|schema|lenses?)\b|explore\s{1,4}another\s{1,4}angle\b)/i.test(stripEnCmd(c)) ||
    /^(?:新增|添加|增加|创建|定义|引入|扩展|补充|演化|重构|重塑)[^\n。！？]{0,20}(?:自定义)?(?:实体类型|关系类型|维度|概念|本体|透镜|视角)/.test(stripZhCmd(c)),
  );
}

function isCoreDeliverableSynthesisPrompt(h: string): boolean {
  if (!h || isKnowledgeGraphBuildPrompt(h)) return false;
  if (/\b(?:rewrite|revise|update|refine|expand)\s{1,4}section\s{1,4}(?:#?\d{1,3}|"[^"\n]{1,120}")/i.test(h) || /(?:改写|重写|修改|润色|扩写)\s{0,4}第\s{0,4}[0-9一二三四五六七八九十]{1,4}\s{0,4}[节章段]/.test(h)) {
    return true;
  }
  if (/\b(?:create|build|add|define|introduce)\s{1,4}(?:(?:an?|the|new|custom|observed|tension|hypothesis)\s{1,4}){0,4}(?:entity|entities|relation|relations|edge|edges|link|links|triple|triples|node|nodes|dimension|dimensions|type|types|lens|lenses)\b/i.test(h)) return false;
  return (EN_DELIVERABLE_SYNTH_LINE_RE.test(h) && !EN_EPISTEMIC_SOURCE_REPORT_SUMMARY_RE.test(h))
    || ZH_VO_DELIV_RE.test(h) || ZH_VO_SHULI_RE.test(h) || ZH_OV_DELIV_RE.test(h) || detectStage04SynthesisIntent(h, 'studio') !== null;
}

function isNonImperativeGovernanceForm(head: string, stage: StageId = 'studio'): boolean {
  if (!head) return false;
  const u = stripQuotedSpans(head);
  if (!EN_GOV_GUARD_VERB_RE.test(u) && !ZH_GOV_GUARD_VERB_RE.test(u)) return false;
  if (
    /\b(?:slices?|curate|sources?)\b|切片|筛选页|素材/i.test(u)
    && !/\b(?:nodes?|entities|entity|edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|REL-\d+|TR-\d+|graph)\b|节点|实体|连线|关系|三元组|实线|虚线|假设|张力|图谱/i.test(u)
  ) return false;
  if (
    hasNegatedDirective(u) || hasConditionalOrDeferredQualifier(u) || isReportExplanationOrReadOnlyInquiry(u) || isUnpunctuatedOrExplicitQuestion(u, stage) ||
    EN_NEG_GOV_RE.test(u) || ZH_NEG_GOV_RE.test(u) || EN_WH_RE.test(u) || ZH_WH_RE.test(u) || EN_DELIB_RE.test(u) || ZH_DELIB_RE.test(u) ||
    /(?:节点|实体|连线|关系|边|假设|张力|它|这个|那个|(?:REL|TR)-\d{1,8})\s{0,2}(?:会不会|(?:之后|以后|后)\s{0,2}(?:还|也)|(?:会|能)(?:影响|导致|造成|改变|解决|保留|破坏|丢失|让|使|有))[^\n。！？?]{0,60}(?:吗|么|[？?])[。！？?!]{0,4}$/i.test(u)
  ) return true;
  return collectCommandClauses(u).some((c) => /^(?:if|once|suppose|supposing|assuming|unless|in\s{1,4}case)\b/i.test(stripEnCmd(c)) || /^(?:要是|万一|一旦|若是|若)/.test(stripZhCmd(c)));
}

function isCoreGraphGovernanceMutationPrompt(head: string): boolean {
  if (!head) return false;
  const hasEl = /\b(?:nodes?|entities|entity|edges?|links?|relations?|triples?|REL-\d+|TR-\d+)\b|节点|实体|连线|关系|三元组|实线|虚线/i.test(head);
  const hasEv = /\b(?:using|with|from|backed(?:\s{1,4}by)?|via|citing)\s{1,4}(?:(?:the\s{1,4})?slices?\b|SLC-\d+\b)|(?:引用|使用|结合|基于|根据)\s{0,2}切片/i.test(head);
  if (/\b(?:slices?|curate|sources?)\b|切片|筛选页|素材/i.test(head) && !(hasEl || /\bgraph\b|图谱/i.test(head)) && !hasEv) return false;
  if (
    /\b(?:into|to\s+(?:produce|generate|draft|create|build|write|synthesize))\s+(?:(?:an?\s+|our\s+|the\s+)[\w\s&-]{0,25}\b(?:framework|brief|report|timeline|memo|deliverables?)|[\w\s&-]{0,25}\b(?:research\s+framework|analytical\s+framework|framework|design\s+brief|intervention\s+brief|action\s+brief|contradictions?\s+(?:report|brief|summary)|tensions?\s+(?:report|brief|summary)|chronological\s+timeline|event\s+timeline|timeline|field\s+memo|synthesis\s+memo|deliverables?))\b/i.test(head) ||
    /\b(?:draft|generate|synthesize|write|compose|produce|compile|summarize|summarise|distill)\b[^\n]{0,70}\b(?:research\s+framework|analytical\s+framework|framework|design\s+brief|intervention\s+brief|action\s+brief|contradictions?\s+(?:report|brief|summary)|tensions?\s*(?:&|and)\s*blindspots?|tensions?\s+(?:report|brief|summary)|chronological\s+timeline|event\s+timeline|timeline|field\s+memo|synthesis\s+memo|deliverables?|report|brief|memo)\b/i.test(head) ||
    /(?:生成|起草|输出|撰写|合成|整理|形成|汇总|总结|整合成|合并成|汇总成|编制|编写|制作)[^\n]{0,20}(?:研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|研究报告|调查报告|分析报告|报告|事件时间线|时间线|时序梳理|研究备忘录|备忘录|交付物|综述)(?!\s{0,2}(?:中|里|内)(?:的)?)/i.test(head) ||
    ZH_VO_SHULI_RE.test(head) || ZH_OV_DELIV_RE.test(head) ||
    (!hasEl && /\b(?:research\s+framework|analytical\s+framework|framework|design\s+brief|intervention\s+brief|action\s+brief|contradictions?\s+(?:report|brief|summary)|tensions?\s*(?:&|and)\s*blindspots?|tensions?\s+(?:report|brief|summary)|chronological\s+timeline|event\s+timeline|timeline|field\s+memo|synthesis\s+memo|deliverables?)\b|研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|报告|事件时间线|时间线|时序梳理|研究备忘录|备忘录|交付物|综述/i.test(head))
  ) return false;
  if (isNonImperativeGovernanceForm(head)) return false;
  return (hasEnImpGovHead(head) && matchesEnGovMut(head)) || isAnchoredEnConfirmGov(head) || isAnchoredEnVerifyGov(head) ||
    (matchesZhGovMut(head) && hasZhGovCmdHead(head)) || isAnchoredZhConfirmGov(head) || detectStage03GovernanceAdjudicationIntent(head, 'studio');
}

function matchesDirectEnAnalytical(c: string): boolean {
  const m = EN_POLITE_SWITCH_PREFIX_RE.exec(c);
  const rest = m ? c.slice(m[0].length).trimStart() : c;
  if (/^confirm\b/i.test(rest)) return !atHead(rest, EN_CONFIRM_GOV_RE);
  if (/^verify\b/i.test(rest)) return !atHead(rest, EN_VERIFY_GOV_RE);
  return EN_ANALYTICAL_RE.test(rest);
}
function hasBoundedZhDiag(h: string, markerRe: RegExp): boolean {
  if (!markerRe.test(h)) return false;
  let from = 0;
  while (from < h.length) {
    const rel = h.slice(from).search(ZH_DIAG_MATRIX_RE);
    if (rel < 0) return false;
    const idx = from + rel, win = h.slice(idx, idx + 36), pIdx = win.search(/[\n。！？]/);
    if (markerRe.test(pIdx >= 0 ? win.slice(0, pIdx) : win)) return true;
    from = idx + 2;
  }
  return false;
}
const isOtherNonGovCmd = (h: string): boolean =>
  isOntologyEvolutionPrompt(h) || isOntologyInductionPrompt(h) || isKnowledgeGraphBuildPrompt(h) ||
  isExplicitCurateScoperPrompt(h) || isCoreDeliverableSynthesisPrompt(h) || isCorePresetIngestPrompt(h) || isCoreCanvasHighlightPrompt(h);

function isDiagnosticOrInterrogativeGraphPrompt(prompt: string, stage: StageId = 'studio'): boolean {
  const t = prompt.trim();
  if (!t || isPureLensSwitchCommand(t, 'ontology') || isBareSelfOrDeicticLensSwitchPrompt(t, 'ontology')) return false;
  const h = sliceClassifierHead(t);
  if (hasNegatedDirective(h) || hasConditionalOrDeferredQualifier(h) || isReportExplanationOrReadOnlyInquiry(h) || isUnpunctuatedOrExplicitQuestion(h, stage)) return true;
  if (
    /\b(?:verify|confirm|see|determine|check|clarify|explain|understand|analy[sz]e|investigate|examine|assess|evaluate|wonder|ask|find\s{1,4}out|know|tell\s{1,4}(?:me|us))\s{1,4}(?:if|whether|which|what|why|how|where|who)\b/i.test(h) ||
    (/\b(?:verify|confirm|see|determine|check|find\s{1,4}out|know|tell\s{1,4}(?:me|us))\s{1,4}that\s{1,4}/i.test(h) && !isAnchoredEnConfirmGov(h) && !isAnchoredEnVerifyGov(h)) ||
    /^(?:(?:please|now)\s{1,4}(?:,\s{0,4})?)?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4}(?:please\s{1,4})?)?(?:(?:please\s{1,4})?help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?)?(?:audit(?!\s{1,4}(?:chain\s{1,4})?lens(?:es)?\b)|inspect|investigate|diagnose|evaluate|assess|explain|describe)\b/i.test(h) ||
    /^(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我|帮我们|替我们|给我|给我们)\s{0,2})?(?:审计|诊断|评估|解释|说明|描述|介绍|解读)/.test(h) ||
    hasBoundedZhDiag(h, ZH_DIAG_YN_RE) ||
    collectCommandClauses(h).some((c) => EN_CLAUSE_INIT_Q_RE.test(c) || EN_CLAUSE_INIT_Q_RE.test(stripEnCmd(c)) || ZH_CLAUSE_INIT_Q_RE.test(c) || ZH_CLAUSE_INIT_Q_RE.test(stripZhCmd(c))) ||
    (isNonImperativeGovernanceForm(h, stage) && !isOtherNonGovCmd(h))
  ) return true;
  if (isOtherNonGovCmd(h) || isCoreGraphGovernanceMutationPrompt(h)) return false;
  if (/\b(?:verify|confirm)\b/i.test(h) || (/(?<![已未待])确认/.test(h) && !isAnchoredZhConfirmGov(h)) || (matchesEnGovMut(h) && !hasEnImpGovHead(h))) return true;
  if (matchesDirectEnAnalytical(h) || extractAfterEnglishPrepositionalScope(h).some((a) => matchesDirectEnAnalytical(a)
    || extractAfterEnglishPrepositionalScope(a).some(matchesDirectEnAnalytical)) || extractAfterEnglishCompoundSwitch(h).some(matchesDirectEnAnalytical)
    || ZH_ANALYTICAL_CTX_RE.test(h) || hasBoundedZhDiag(h, ZH_DIAG_COMP_RE) || ZH_INT_PAT_RE.test(h)) return true;
  if (t.endsWith('?') || t.endsWith('？')) {
    const polite = EN_DIRECT_POLITE_RE.test(h) || extractAfterEnglishPrepositionalScope(h).some((s) => EN_DIRECT_POLITE_RE.test(s)) || ZH_POLITE_MODAL_RE.test(h);
    if (polite) {
      const qCue = WH_OR_DIAG_RE.test(h) || (/\b(?:verify|confirm|see|determine|check|find\s{1,4}out|know|tell\s{1,4}(?:me|us))\s{1,4}that\s{1,4}/i.test(h)
        && !isAnchoredEnConfirmGov(h) && !isAnchoredEnVerifyGov(h));
      const stripped = stripGovernanceLensContext(h);
      const hay = /[a-z\u4e00-\u9fff]{2}/i.test(stripped.replace(/\b(?:please|thanks|thank\s{1,4}you|now)\b/gi, '')) ? stripped : h;
      if (!qCue && (POLITE_NON_ANALYTICAL_CMD_RE.test(hay) || isAnchoredEnConfirmGov(h) || isAnchoredEnVerifyGov(h) || isAnchoredZhConfirmGov(h))) return false;
    }
    return true;
  }
  return false;
}

const isGraphGovernancePrompt = (p: string): boolean => {
  const h = sliceClassifierHead(p);
  return Boolean(h && !isPureLensSwitchCommand(h, 'ontology') && !isBareSelfOrDeicticLensSwitchPrompt(h, 'ontology')
    && !isDiagnosticOrInterrogativeGraphPrompt(h) && !isOntologyInductionPrompt(h) && !isOntologyEvolutionPrompt(h)
    && !isKnowledgeGraphBuildPrompt(h) && !isExplicitCurateScoperPrompt(h) && isCoreGraphGovernanceMutationPrompt(h));
};

function isEpistemicAuditPrompt(prompt: string): boolean {
  const h = sliceClassifierHead(prompt);
  if (!h || isPureLensSwitchCommand(h, 'ontology') || isBareSelfOrDeicticLensSwitchPrompt(h, 'ontology') || isCoreDeliverableSynthesisPrompt(h)) return false;
  return /\b(?:epistemic\s+audit|evidence\s+audit|evidence\s+gaps?|what\s+evidence\s+is\s+(?:still\s+)?missing|spot\s+(?:the\s+)?(?:evidence\s+|field\s+)?gaps?|blind\s*spots?|missing\s+evidence|single[-\s]source|isolated\s+claims?|broken\s+chains?|infer\s+(?:tensions?|hypotheses)|find\s+contradictions?)\b/i.test(h) ||
    /\b(?:what|which|where|any|check|inspect|investigate|examine|analyze|analyse|detect|identify|surface|diagnose|spot|compare|contrast|trace|validate|corroborate|cross[-\s]?check)\b[\s\S]{0,40}\b(?:contradictions?|tensions?|hypotheses|hypothesis|conflicts?|gaps?|blind\s*spots?)\b/i.test(h) ||
    /(?:认识论审计|证据审计|检查孤证|孤证|断链|缺失证据|什么证据|盲区|缺口诊断|推理张力|发现矛盾)/.test(h) ||
    /(?:有哪些|存在什么|有什么|检查|诊断|分析|排查|梳理|总结|汇总|概括)[\s\S]{0,15}(?:矛盾|张力|假设|冲突|盲区|缺口)/.test(h) ||
    /^(?:(?:please\s+)?(?:(?:can|could|would|will|may)\s+you\s+)?(?:please\s+)?)?audit\b/i.test(h) ||
    /\b(?:epistemic\s+audit|(?:run|perform|execute|do)\s+(?:an?\s+)?(?:epistemic\s+|evidence\s+|graph\s+)?audit|audit\s+(?:the\s+|this\s+|our\s+|selected\s+|current\s+)?(?:graph|subgraph|knowledge\s+graph|node|nodes|entity|entities|edge|edges|link|links|relation|relations|lead|leads|hypothesis|hypotheses|tension|tensions|claims?|evidence))\b/i.test(h);
}

const requestsGraphAudit = (h: string): boolean => collectCommandClauses(h).some((c) => {
  const en = stripEnCmd(c), zh = stripZhCmd(c);
  return /^(?:re[- ]?run|run|perform|execute|start)\s{1,4}(?:(?:an?|the)\s{1,4})?(?:(?:epistemic|evidence|graph)\s{1,4})?audit\b/i.test(en) ||
    /^audit\b(?!\s{1,4}(?:if|whether|why|how|what|which)\b)/i.test(en) ||
    /^infer\s{1,4}(?:cross-source\s{1,4})?(?:tensions?|hypotheses)\b/i.test(en) ||
    /^(?:(?:运行|执行|开始|重新)\s{0,2})?(?:(?:认识论|证据|图谱)审计|审计(?:图谱|证据)|推理(?:跨源)?(?:张力|假设))/.test(zh);
});

function isDeicticGraphGovernancePrompt(prompt: string, selectedId: string | null): boolean {
  if (!selectedId) return false;
  const h = sliceClassifierHead(prompt);
  if (!h || isPureLensSwitchCommand(h, 'studio') || isBareSelfOrDeicticLensSwitchPrompt(h, 'studio')
    || isDiagnosticOrInterrogativeGraphPrompt(prompt) || isEpistemicAuditPrompt(h) || isExplicitCurateScoperPrompt(h)) return false;
  const scan = h
    .replace(/\b(?:current|active|existing|selected|this|that)\s{1,4}(?:(?:active|current|existing|research|ontology)\s{1,4}){0,3}(?:lens(?:es)?|projects?|workspaces?|studies|study|stages?)\b|(?:当前|现有|本|这个|那个|选中)(?:的)?(?:研究|本体)?(?:视角|透镜|课题|项目|工作区|阶段)/gi, ' ')
    .replace(/\b(confirm|verify|check|see|show|prove|indicate|suggest|ensure|determine|know|find\s{1,4}out)\s{1,4}that\b(?!\s{0,4}(?:[.!?。！？]|$)|\s{1,4}(?:to|as|into|in|on|under|within|for|with|from|using|according|citing|backed|via|please)\b|\s{1,4}(?:(?:selected|current|active|highlighted|focused|target|unconfirmed|suggested|dotted|provisional|tentative|causal|epistemic|weak|dashed|amber|solid|observed|confirmed|verified|canonical|graph)\s{1,4}){0,3}(?:node|entity|item|edge|link|relation|triple|hypothesis|tension|lead)(?:\s{1,4}(?:REL|TR)-\d{1,8}(?!\d))?(?=\s{0,4}(?:[.!?。！？]|$)|\s{1,4}(?:to|as|into|in|on|under|within|for|with|from|using|according|citing|backed|via|please)\b))/gi, '$1 ');
  if (!/\b(?:(?:this|that)(?!\s{1,4}(?:(?:active|current|existing|research|ontology)\s{1,4}){0,3}lens(?:es)?\b)|selected|current|it)\b|当前|选中|这条|那条|该|此|(?:这个|那个)(?!\s{0,2}(?:的\s{0,2})?(?:研究|本体)?(?:视角|透镜))|它/i.test(scan)) return false;
  if (/\b(?:slices?|curate)\b|切片|筛选页/i.test(h) && !/\b(?:using|with|from|backed(?:\s{1,4}by)?|via|citing|in)\s{1,4}(?:(?:the\s{1,4})?slices?\b|SLC-\d+\b)|(?:引用|使用|结合|基于|根据)\s{0,2}切片/i.test(h)
    && !/\b(?:nodes?|entities|entity|edges?|links?|relations?|triples?|REL-\d+|TR-\d+)\b|节点|实体|连线|关系|假设|张力|虚线|实线/i.test(h)) return false;
  if (isNonImperativeGovernanceForm(h)) return false;
  return (hasEnImpGovHead(h) && (/\b(?:merge|combine|unify|rename|relabel|retype|reclassify|delete|remove|dismiss|drop|reject|promote|solidify|mark|set|change|connect)\b/i.test(h)
    || /(?:^|\bplease\s+|\b(?:can|could|would|will|may)\s+you\s+(?:please\s+)?)link\s+(?:this|that|selected|current|it|the)\b/i.test(h)))
    || isAnchoredEnConfirmGov(h) || isAnchoredEnVerifyGov(h)
    || (/(?:合并|归并|重命名|改名|改类|修改|删|移除|剔除|忽略|驳回|采信|确认为(?!什么|何)|标为|标记为|升格|转为|改为|设为)/.test(h) && hasZhGovCmdHead(h))
    || isAnchoredZhConfirmGov(h) || detectStage03GovernanceAdjudicationIntent(h, 'studio');
}

function isExplicitCurateScoperPrompt(prompt: string): boolean {
  const h = sliceClassifierHead(prompt);
  if (!h || detectStage01SourceLifecycleIntent(h, 'sources') !== null) return false;
  if (isPureRestoreAllPrompt(h)) return true;
  const readOnly = /(?:有(?:哪些|多少)|看看|查看|了解|总结|讨论)[^\n]{0,20}(?:聚焦|当前)?[^\n]{0,6}切片/.test(h);
  if (/\b(?:in\s+curate|curate\s+to|filter\s+(?:curate|slices|sources)|focus\s+(?:only\s+|the\s+|on\s+)?[^\n]{0,30}\bslices?|scope\s+slices?|narrow\s+slices?|only\s+show\s+[^\n]{0,30}\bslices?|(?:show|keep|include)\s+only\s+[^\n]{0,40}\bslices?|(?:unfocus|hide)\s+[^\n]{0,30}\bslices?|(?:which|what)\s+slices\b)\b/i.test(h)
    || (!readOnly && /(?:在)?筛选页|(?:筛选|(?<!从|基于|根据|结合|当前|已|已经|所有|全部)聚焦|过滤|只看|恢复|只保留|保留|去掉)[^\n]{0,15}切片/.test(h))) return true;
  const enR = h.match(/\b(?:remove|drop|delete|exclude|dismiss)\s+([^.!?\n]{0,30}?)\bslices?\b/i);
  if (enR && !/\b(?:nodes?|entities|entity|edges?|links?|relations?|triples?|REL-\d+|TR-\d+)\b/i.test(enR[1] ?? '')) return true;
  const zhR = h.match(/(?:删除|删掉|移除|剔除|排除|忽略|去掉)([^。！？\n]{0,15}?)(?:切片|素材)/) ?? h.match(/(?:把|将)([^。！？\n]{0,20}?)(?:切片|素材)[^。！？\n]{0,6}?(?:删除|删掉|移除|剔除|排除|忽略|去掉)/);
  return Boolean(zhR && !/(?:节点|实体|连线|关系|图谱|REL-\d+|TR-\d+)/i.test(zhR[1] ?? ''));
}

const isCurationScoperPrompt = (p: string): boolean => {
  const h = sliceClassifierHead(p);
  return Boolean(h && detectStage01SourceLifecycleIntent(h, 'sources') === null && (isExplicitCurateScoperPrompt(h) || /\b(?:filter|focus|scope|narrow|only\s+show|exclude|include|restore|slice|slices|curate)\b/i.test(h)
    || /(?:筛选|聚焦|过滤|切片|只看|排除|恢复|只保留|去掉)/i.test(h)));
};

const CO_INVESTIGATOR_DISCUSSION_SCHEMA = z.object({ replyText: z.string().min(1) });
export function isCoInvestigatorDiscussionPrompt(prompt: string): boolean {
  const h = sliceClassifierHead(prompt);
  if (!h || isExplicitCurateScoperPrompt(h) || isPureRestoreAllPrompt(h)) return false;
  return /(?:讨论|商量|聊聊|谈谈|探讨|研究方案|分析方案|方案设计|分析思路|研究思路|研究计划|工作流|方法论|怎么分析|如何分析|怎么设计|如何设计|接下来怎么|下一步怎么|你能做什么|你会什么|能做什么|可以做什么|只能执行|只会执行|什么意思|讲了什么|核心贡献|主要内容|对比这两篇|对比当前|这两篇论文)/i.test(h) ||
    /\b(?:discuss|brainstorm|research\s+plan|analysis\s+plan|methodology|study\s+design|workflow|how\s+should\s+we|what\s+can\s+you\s+do|can\s+you\s+discuss|let'?s\s+plan|next\s+steps?|compare\s+(?:these|current)\s+(?:papers|sources))\b/i.test(h);
}
const isStudioPlanDiscussionOverride = (p: string): boolean => {
  const h = sliceClassifierHead(p);
  return Boolean(h && !isExplicitCurateScoperPrompt(h) && !isKnowledgeGraphBuildPrompt(h) && !isEpistemicAuditPrompt(h) && !isDiagnosticOrInterrogativeGraphPrompt(h) &&
    (/(?:你能做什么|你会什么|可以讨论方案吗|能讨论方案吗|只会执行|只能执行|讨论(?:一下)?(?:研究|分析|整体|下一步)?方案|聊聊(?:研究|分析)?方案|探讨(?:一下)?(?:研究|分析)?方案)/i.test(h)
      || /\b(?:what\s+can\s+you\s+do|can\s+you\s+discuss\s+(?:a|our|the)?\s*plan|let'?s\s+discuss\s+(?:a|our|the)\s+(?:research\s+)?plan)\b/i.test(h)));
};
const isNonMutatingAckOrRefusalPrompt = (p: string): boolean => {
  const t = p.trim();
  return Boolean(t && (
    /^(?:hi|hello|hey|good\s+(?:morning|afternoon|evening)|thanks|thank\s+you|thx|ok|okay|你好|您好|谢谢|多谢)[!.。！,\s]*$/i.test(t) ||
    /(?:\b(?:please\s+)?(?:do\s+not|don['\u2019]?t)\s+(?:generate|induce|create|add|evolve|run|build|modify|confirm|adjudicate|approve|verify|delete|remove|merge|rename|retype|rewrite|revise|synthesize|synthesise|draft)\b[^\n]{0,80}\byet\b|先不要(?:生成|归纳|创建|添加|演化|修改|确认|裁决|采纳|核准|删除|合并|改写|重写|合成)|暂不要?(?:生成|归纳|创建|添加|演化|修改|确认|裁决|采纳|核准|删除|合并|改写|重写|合成))/i.test(t) ||
    /\b(?:the\s+team|we|reviewers?|researchers?)\s+(?:may|might)\s+(?:add|create|generate|induce|propose|define)\s+[^\n]{0,60}\blater\b/i.test(t)
  ));
};
const isCompoundMultiStagePrompt = (p: string): boolean => {
  const h = sliceClassifierHead(p);
  if (!h) return false;
  return Number(isExplicitCurateScoperPrompt(h)) + Number(isOntologyInductionPrompt(h) || isOntologyEvolutionPrompt(h) || isKnowledgeGraphBuildPrompt(h)) +
    Number(detectDeliverableIntent(h, null) !== null) + Number(requestsGraphAudit(h) && /\b(?:and|then)\b|并且|然后|接着|顺便/i.test(h)) >= 2;
};

function buildLensComparisonReply(ws: StudioState, prompt: string): { replyText: string; actions: AgentActionChip[] } {
  const lenses = ws.lenses ?? [], lower = prompt.toLowerCase();
  const matched = lenses.filter((l) => lower.includes((l.slug ?? l.id).toLowerCase()) || lower.includes(l.name.toLowerCase()) || lower.includes(l.shortLabel.toLowerCase()));
  const selected = matched.length >= 2 ? matched : lenses.slice(0, 3);
  const lines = [`Compared **${selected.length}** project lenses over the shared ontology pool (Schema v${ws.schemaVersion}):`, ''];
  for (const l of selected) {
    lines.push(`- **${l.name}** (${l.tagline || l.shortLabel}): **${l.entityTypes.length}** entity types (${l.entityTypes.map((e) => `\`${e.name}\``).join(', ') || 'none'}) · **${l.relationTypes.length}** relation types (${l.relationTypes.map((r) => `\`${r.label || r.name}\``).join(', ') || 'none'}).`);
  }
  lines.push('', 'All lenses project over the same shared canonical node and relation pool — switching between them updates projected labels and Domain → Range focus in `<10ms` with zero re-extraction.');
  return {
    replyText: lines.join('\n'),
    actions: selected.slice(0, 3).map((l) => ({ id: `act-compare-lens-${l.slug ?? l.id}`, label: `Switch to ${l.shortLabel || l.name}`, actionType: 'apply_lens', payload: l.slug ?? l.id })),
  };
}

const normGovBare = (raw: string): string => (raw || '').normalize('NFKC').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').replace(/\s+/g, ' ').trim();

function stripGovernanceLensContext(raw: string): string {
  let s = sanitizeWellFormedUtf16(raw.trim());
  if (!s) return '';
  const enGovVerbs =
    'please|help|can|could|would|will|rename|relabel|retype|reclassify|delete|remove|drop|dismiss|reject|merge|combine|unify|promote|confirm|soli'
    + 'dify|verify|mark|set|change|update|convert|link|connect|add|create|build';
  const zhCtxOpt = `(?:(?:请(?:问)?\\s{0,2})?(?:(?:现在|先)\\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\\s{0,2})?(?:请\\s{0,2})?(?:(?:帮我|替我|帮我们)\\s{0,2})?)`;
  s = s
    .replace(new RegExp(`^(?:(?:(?:please|now)\\s{1,4})?(?:(?:can|could|would|will)\\s{1,4}you\\s{1,4}(?:please\\s{1,4})?)?(?:(?:under|within|in|using|use|with|according\\s{1,4}to)\\s{1,4}(?:(?:the|this|our)\\s{1,4})?|(?:switch|change|set)(?:\\s{1,4}(?:(?:the|this|our|current|active)\\s{1,4}){0,2}lens(?:es)?)?\\s{1,4}to\\s{1,4}(?:(?:the|this|our)\\s{1,4})?)[^,\\n.!?]{1,44}?\\blens(?:es)?(?:\\s{0,4},\\s{0,4}(?:(?:and|then)\\s{1,4})?|\\s{1,4}(?:to|and|then)\\s{1,4}(?=(?:${enGovVerbs})\\b)|\\s{1,4}(?=(?:${enGovVerbs})\\b)))`, 'i'), '')
    .replace(new RegExp(`^${zhCtxOpt}(?:在[^\\n，,。！？]{1,24}?(?:视角|透镜)(?:下|中|里|内)[，,\\s]{0,4}|(?:使用|利用|用|结合|基于|通过)(?:当前|现有|本)?(?:的)?[^\\n，,。！？]{0,20}?(?:视角|透镜)(?:下|中|里|内)?[，,\\s]{0,4}(?:(?:并|并且|再|然后|来|去)\\s{0,4})?|(?:(?:把|将|从|由)[^\\n，,。！？]{0,24}?)?(?:切换到|切换至|切换为|切到|切至|换到|换至)[^\\n，,。！？]{1,24}?(?:视角|透镜)[，,\\s]{0,4}(?:(?:并|并且|再|然后|来|去)\\s{0,4})?)${zhCtxOpt}?`), '')
    .trim();
  if (!s) return '';
  let ts = Math.max(0, s.length - 120);
  if (ts > 0 && s.charCodeAt(ts) >= 0xdc00 && s.charCodeAt(ts) <= 0xdfff) ts -= 1;
  const tail = trimTrailingPunct(s.slice(ts), 8)
    .replace(/(?:^|[^\s])\s{1,4}(?:(?:under|within|according\s{1,4}to)\s{1,4}(?:(?:the|this|our)\s{1,4})?|(?:in|for|using|with)\s{1,4}(?:the|this|our|current|active|existing)\s{1,4})[^.!?\n]{0,40}?\blens(?:es)?$/i, (m) => (m[0] === ' ' || m[0] === '\t' ? '' : m[0]!))
    .replace(/[，,\s（(]{0,4}(?:在[^\n。！？.!?）)]{1,24}?(?:视角|透镜)(?:下|中|里|内)|(?:使用|用|结合|基于)(?:当前|现有|本)?[^\n。！？.!?）)]{0,20}?(?:视角|透镜))[）)]?$/, '')
    .trimEnd();
  return sanitizeWellFormedUtf16(`${s.slice(0, ts)}${tail}`.trim());
}

const extractPartialPhrase = (prompt: string, enRe: RegExp, zhRe: RegExp): string | null => {
  const c = stripGovernanceLensContext(prompt);
  if (!c || c.length > 300) return null;
  const m = c.match(enRe) ?? c.match(zhRe);
  if (!m?.[1]) return null;
  const cand = stripOuterQuotes(stripGovernanceLensContext(m[1]));
  return cand || null;
};
const extractPartialRename = (p: string) => extractPartialPhrase(p,
  /^(?:(?:please\s+)?(?:(?:can|could|would|will|may)\s+you\s+)?(?:please\s+)?(?:help\s+(?:(?:me|us)\s+)?(?:to\s+)?)?(?:rename|relabel)(?:\s+(?:(?:this|that|selected|current|the)\s+)?(?:node|entity|item)|\s+(?:this|that|selected|current|it))?\s+(?:to|as))\s+([^\n]{1,160}?)\s{0,4}[.!?。！？]{0,4}$/i,
  /^(?:(?:请)?(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?(?:(?:把|将)?(?:这个|那个|当前|选中|它)?(?:节点|实体)?\s*)?(?:(?:重命名|改名)\s*(?:(?:这个|那个|当前|选中|它)(?:节点|实体)?|(?:节点|实体))\s*(?:为|成)|(?:重命名|改名)(?:为|成))\s*([^\n]{1,160}?)\s{0,4}[.!?。！？]{0,4}$/);
const extractPartialRetype = (p: string) => extractPartialPhrase(p,
  /^(?:(?:please\s+)?(?:(?:can|could|would|will|may)\s+you\s+)?(?:please\s+)?(?:help\s+(?:(?:me|us)\s+)?(?:to\s+)?)?(?:(?:retype|reclassify)(?:\s+(?:(?:this|that|selected|current|the)\s+)?(?:node|entity|item)|\s+(?:this|that|selected|current|it))?\s+(?:to|as)|(?:change|set)\s+(?:the\s+)?type(?:\s+of\s+(?:this|that|selected|current|it|(?:(?:this|that|selected|current|the)\s+)?(?:node|entity|item)))?\s+(?:to|as)))\s+([^\n]{1,160}?)\s{0,4}[.!?。！？]{0,4}$/i,
  /^(?:(?:请)?(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?(?:(?:把|将)?(?:这个|那个|当前|选中|它)?(?:节点|实体)?\s*)?(?:改类\s*(?:(?:这个|那个|当前|选中|它)(?:节点|实体)?|(?:节点|实体))?\s*(?:为|成)?|修改\s*(?:(?:这个|那个|当前|选中|它)(?:节点|实体)?|(?:节点|实体))?类型\s*(?:为|成)?|归类\s*(?:(?:这个|那个|当前|选中|它)(?:节点|实体)?|(?:节点|实体))?\s*(?:为|成)|设为类型)\s*([^\n]{1,160}?)\s{0,4}[.!?。！？]{0,4}$/);
const extractPartialMergeSurvivor = (p: string) => extractPartialPhrase(p,
  /^(?:(?:please\s+)?(?:(?:can|could|would|will|may)\s+you\s+)?(?:please\s+)?(?:help\s+(?:(?:me|us)\s+)?(?:to\s+)?)?(?:merge|combine|unify)(?:\s+(?:(?:this|that|selected|current|the)\s+)?(?:node|entity|item)|\s+(?:this|that|selected|current|it))?\s+(?:into|with|to))\s+([^\n]{1,160}?)\s{0,4}[.!?。！？]{0,4}$/i,
  /^(?:(?:请)?(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?(?:(?:把|将)(?:这个|那个|当前|选中|它)?(?:节点|实体)?\s*(?:合并|归并)|(?:合并|归并)\s*(?:这个|那个|当前|选中|它)?(?:节点|实体)?)\s*(?:到|至|入)\s*(?:节点|实体)?\s*([^\n]{1,160}?)\s{0,4}[.!?。！？]{0,4}$/);

function resolveWorkspaceEntityTypeId(phrase: string | null, ws: StudioState): string | null {
  const t = phrase?.trim();
  if (!t) return null;
  const entries = [...ws.entityTypes, ...(ws.lenses ?? []).flatMap((l) => l.entityTypes)].map((e) => ({ id: e.id, name: e.name }));
  const lower = t.toLowerCase();
  const exactId = entries.find((e) => e.id.toLowerCase() === lower);
  if (exactId) return exactId.id;
  const np = normGovBare(t), cp = np.replace(/\s+/g, '');
  if (!np) return null;
  const uniqueOf = (pred: (e: { id: string; name: string }, nn: string, cn: string) => boolean) => {
    const ids = new Set(entries.filter((e) => {
      const nn = normGovBare(e.name);
      return pred(e, nn, nn.replace(/\s+/g, ''));
    }).map((e) => e.id));
    return ids.size === 1 ? Array.from(ids)[0]! : null;
  };
  return uniqueOf((_e, nn, cn) => nn === np || cn === cp)
    ?? (np.length >= 2 ? uniqueOf((_e, nn, cn) => nn.includes(np) || cn.includes(cp) || (nn.length >= 3 && np.includes(nn)) || (cn.length >= 3 && cp.includes(cn))) : null)
    ?? (() => {
      const toks = np.split(' ').filter((x) => x.length >= 4);
      return toks.length
        ? uniqueOf((e, nn) => {
            const et = [...nn.split(' '), ...normGovBare(e.id.replace(/^et[-_]/i, '')).split(' ')];
            return toks.some((pt) => et.includes(pt));
          })
        : null;
    })();
}

function inferDeicticNodeRetypeId(prompt: string, selectedId: string | null, ws: StudioState): string | null {
  const cleaned = selectedId ? stripGovernanceLensContext(prompt) : '';
  if (!cleaned || cleaned.length > 240) return null;
  if (!((ws.canonicalNodes ?? []).some((n) => n.id === selectedId) || deriveKnowledgeGraph(ws, true).nodes.some((n) => n.id === selectedId))) return null;
  const m = cleaned.match(/^(?:(?:please\s{1,4})?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4})?(?:please\s{1,4})?(?:help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?)?(?:change|set)\s{1,4}(?:this|that|it|selected|current)(?:\s{1,4}(?:node|entity|item))?\s{1,4}(?:to|as))\s{1,4}([^\s.!?\n][^.!?\n]{1,120}?)[.!?]{0,4}$/i)
    ?? cleaned.match(/^(?:(?:请)?(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?(?:把|将)\s{0,2}(?:这个|那个|当前|选中|它)(?:节点|实体)?\s{0,2}(?:改为|改成|设为|设成|归类为|改类为)\s{0,4}([^\s.!?\n。！？][^.!?\n。！？]{1,120}?)[.!?。！？]{0,4}$/);
  if (!m?.[1]) return null;
  const phrase = stripOuterQuotes(stripGovernanceLensContext(m[1]));
  if (!phrase || /^(?:observed|confirmed|verified|fact|solid|tension|tensions|hypothesis|hypotheses|实线|事实|张力|矛盾|冲突|假设|因果假设|虚线)$/i.test(phrase)) return null;
  return resolveWorkspaceEntityTypeId(phrase, ws);
}

function resolveWorkspaceSurvivorNodeId(phrase: string | null, ws: StudioState, excludeId: string | null): string | null {
  const t = phrase?.trim();
  if (!t) return null;
  const byId = new Map<string, { id: string; canonicalName: string; aliases: string[] }>();
  for (const cn of ws.canonicalNodes ?? []) byId.set(cn.id, { id: cn.id, canonicalName: cn.canonicalName, aliases: [...(cn.aliases ?? [])] });
  for (const gn of deriveKnowledgeGraph(ws, true).nodes) if (!byId.has(gn.id)) byId.set(gn.id, { id: gn.id, canonicalName: gn.name, aliases: [...(gn.aliases ?? [])] });
  const others = excludeId ? Array.from(byId.values()).filter((n) => n.id !== excludeId) : Array.from(byId.values());
  const lower = t.toLowerCase();
  const exactId = others.find((n) => n.id.toLowerCase() === lower);
  if (exactId) return exactId.id;
  const np = normGovBare(t);
  if (!np) return null;
  const checks: Array<(n: { id: string; canonicalName: string; aliases: string[] }) => boolean> = [
    (n) => normGovBare(n.canonicalName) === np,
    (n) => n.aliases.some((a) => normGovBare(a) === np),
    ...(np.length >= 2 ? [(n: { canonicalName: string; aliases: string[] }) => [n.canonicalName, ...n.aliases].map(normGovBare).some((s) => s.includes(np) || (s.length >= 3 && np.includes(s)))] : []),
  ];
  for (const fn of checks) {
    const hits = others.filter(fn);
    if (hits.length === 1) return hits[0]!.id;
    if (hits.length > 1) return null;
  }
  const self = excludeId ? byId.get(excludeId) : undefined;
  return self && (self.id.toLowerCase() === lower || normGovBare(self.canonicalName) === np) ? self.id : null;
}

function inferEdgeNatureFromPrompt(prompt: string): EdgeNature | null {
  const h = sliceClassifierHead(prompt, 500);
  if (!h) return null;
  const obs = /\b(?:observed|confirmed|verified|fact|solid|promote|solidify)\b|实线|已确认|确认为|采信|升格|事实/i.test(h);
  const ten = /\btensions?\b|张力|冲突|矛盾/i.test(h);
  const hyp = /\bhypothes[ei]s\b|假设/i.test(h);
  if (Number(obs) + Number(ten) + Number(hyp) === 1) return obs ? 'observed' : ten ? 'tension' : 'hypothesis';
  if (ten && (/\b(?:to|as|into)\s+(?:an?\s+)?(?:epistemic\s+|cross[-\s]source\s+)?tensions?\b/i.test(h) || /(?:转为|改为|设为|标为|标记为)\s*(?:跨源)?(?:张力|矛盾|冲突)/.test(h))) return 'tension';
  if (hyp && (/\b(?:to|as|into)\s+(?:an?\s+)?(?:causal\s+|provisional\s+)?hypothes[ei]s\b/i.test(h) || /(?:转为|改为|设为|标为|标记为)\s*(?:因果|待考)?假设/.test(h))) return 'hypothesis';
  if (obs && (/\b(?:to|as|into)\s+(?:an?\s+)?(?:confirmed\s+|verified\s+)?(?:observed|fact|solid)\b/i.test(h)
    || /(?:转为|改为|设为|升格为|采信为|确认为)\s*(?:已确认)?(?:的)?(?:实线|事实|已确认)/.test(h) || /\b(?:promote|solidify)\b|采信|升格/i.test(h))) return 'observed';
  return null;
}

function buildGovernanceHintFromAction(action: Extract<SidekickExplicitAction, { kind: 'curate_graph' }>,
  extras: Partial<ExplicitGovernanceOperation> | undefined, prompt: string, fallbackId: string | null,
  ws: StudioState): ExplicitGovernanceOperation | null {
  const op = action.operation ?? extras?.operationKind;
  if (!op) return null;
  const isEdgeOp = op === 'delete_edge' || op === 'set_edge_nature' || op === 'add_edge';
  const relIds = new Set(ws.relations.map((r) => r.id));
  const nodeIds = new Set([...(ws.canonicalNodes ?? []).map((n) => n.id), ...deriveKnowledgeGraph(ws, true).nodes.map((n) => n.id)]);
  const fbNode = fallbackId && (nodeIds.has(fallbackId) || (!relIds.has(fallbackId) && !/^(?:REL|TR)-/i.test(fallbackId))) ? fallbackId : null;
  const fbEdge = fallbackId && (relIds.has(fallbackId) || /^(?:REL|TR)-/i.test(fallbackId)) ? fallbackId : null;
  const targetNodeId = extras?.targetNodeId ?? (!isEdgeOp ? (action.targetId ?? fbNode) : null);
  const targetEdgeId = extras?.targetEdgeId ?? (op === 'delete_edge' || op === 'set_edge_nature' ? (action.targetId ?? fbEdge) : isEdgeOp && action.targetId ? action.targetId : null);
  return {
    operationKind: op,
    targetNodeId,
    absorbedNodeIds: extras?.absorbedNodeIds ?? null,
    mergedIntoNodeId: extras?.mergedIntoNodeId ?? ((op === 'merge_node' || op === 'merge_nodes') ? resolveWorkspaceSurvivorNodeId(extractPartialMergeSurvivor(prompt), ws, targetNodeId) : null),
    newName: extras?.newName ?? (op === 'rename_node' ? extractPartialRename(prompt) : null),
    newEntityTypeId: extras?.newEntityTypeId ?? (op === 'retype_node' ? resolveWorkspaceEntityTypeId(extractPartialRetype(prompt), ws) : null),
    targetEdgeId,
    fromNodeId: extras?.fromNodeId ?? null,
    toNodeId: extras?.toNodeId ?? null,
    relationTypeId: extras?.relationTypeId ?? null,
    edgeNature: extras?.edgeNature ?? (op === 'set_edge_nature' ? inferEdgeNatureFromPrompt(prompt) : null),
    evidenceNote: extras?.evidenceNote ?? null,
    judgmentReason: extras?.judgmentReason ?? null,
    sliceIds: extras?.sliceIds ?? null,
    reason: extras?.reason ?? null,
  };
}

function isCompleteExplicitGovernanceOp(op: ExplicitGovernanceOperation | null): op is ExplicitGovernanceOperation {
  if (!op) return false;
  const ok = (v: string | null | undefined) => Boolean(v?.trim());
  switch (op.operationKind) {
    case 'delete_edge': return ok(op.targetEdgeId);
    case 'delete_node': return ok(op.targetNodeId);
    case 'set_edge_nature': return ok(op.targetEdgeId) && Boolean(op.edgeNature);
    case 'rename_node': return ok(op.targetNodeId) && ok(op.newName);
    case 'retype_node': return ok(op.targetNodeId) && ok(op.newEntityTypeId);
    case 'merge_node':
    case 'merge_nodes': return ok(op.mergedIntoNodeId) && (ok(op.targetNodeId) || Boolean(op.absorbedNodeIds?.some(ok)));
    case 'add_edge': return ok(op.fromNodeId) && ok(op.toNodeId) && ok(op.relationTypeId);
  }
}

function waitForTurnOrAbort(waitPromise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return waitPromise;
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        signal.removeEventListener('abort', finish);
        resolve();
      }
    };
    signal.addEventListener('abort', finish, { once: true });
    void waitPromise.then(finish, finish);
  });
}

function sanitizeMsgSurface(m: AgentMessage): AgentMessage {
  return {
    ...m,
    text: sanitizeResearcherSurfaceText(m.text),
    ...(m.pageUpdate ? { pageUpdate: { ...m.pageUpdate, summary: sanitizeResearcherSurfaceText(m.pageUpdate.summary) } } : {}),
    ...(m.artifact ? { artifact: sanitizeArtifactSurface(m.artifact) } : {}),
    ...(typeof m.artifactMarkdown === 'string' ? { artifactMarkdown: sanitizeResearcherSurfaceText(m.artifactMarkdown) } : {}),
  };
}

export function createSidekickOrchestrator(deps: SidekickOrchestratorDeps): SidekickOrchestrator {
  const { db, blobStorage, modelRouter, projectMirror } = deps;
  const registry = deps.skillRegistry ?? defaultSkillRegistry;
  const projectTurnQueues = new Map<string, Promise<void>>();

  async function validateRequest(projectId: string, rawBody: unknown): Promise<ParsedSidekickStreamInput> {
    if ((await db.select({ id: schema.projects.id }).from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1)).length === 0) throw new ProjectNotFoundError(projectId);
    if (!isPlainObject(rawBody)) throw new SidekickValidationError('Request body must be a JSON object.');
    const stage = normalizeStageInput(rawBody.stage);
    const { action: explicitAction, extraHints } = parseExplicitAction(rawBody.explicitAction);
    if (explicitAction?.kind === 'ingest_preset') {
      const pRows = await db.select({ id: schema.sources.id }).from(schema.sources).where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.presetId, explicitAction.presetId))).limit(1);
      if (pRows.length === 0) throw new HttpRequestError(404, 'PRESET_NOT_AVAILABLE', `Preset "${explicitAction.presetId}" is not available in project "${projectId}".`);
    }
    if (rawBody.prompt !== undefined && typeof rawBody.prompt !== 'string') throw new SidekickValidationError('Field "prompt" must be a string.');
    const rawPrompt = typeof rawBody.prompt === 'string' ? rawBody.prompt : '';
    if (!explicitAction && !rawPrompt.trim()) throw new SidekickValidationError('Sidekick prompt must not be empty or whitespace.');
    if (rawBody.selectedGraphItemId !== undefined && rawBody.selectedGraphItemId !== null && typeof rawBody.selectedGraphItemId !== 'string') {
      throw new SidekickValidationError('Field "selectedGraphItemId" must be a string or null.');
    }
    return {
      prompt: sliceWellFormedUtf16(rawPrompt.trim(), MAX_PERSISTED_PROMPT_CHARS),
      stage,
      selectedGraphItemId: rawBody.selectedGraphItemId == null ? null : sanitizeWellFormedUtf16(rawBody.selectedGraphItemId),
      hasSelectedGraphItemKey: Object.prototype.hasOwnProperty.call(rawBody, 'selectedGraphItemId') && rawBody.selectedGraphItemId !== undefined,
      explicitAction,
      extraHints,
    };
  }

  async function allocateAndInsertMessage(params: {
    projectId: string;
    role: 'user' | 'agent';
    stage: StageId;
    activeStageOverride?: StageId;
    text: string;
    minCreatedAtMs: number;
    seqBump: number;
    requireProject?: boolean;
    uiPatch?: Record<string, unknown>;
    actions?: AgentActionChip[] | null;
    pageUpdate?: PageUpdateNotice | null;
    artifactId?: string | null;
    artifact?: GeneratedArtifact | null;
    artifactMarkdown?: string | null;
    modelSetupCard?: boolean;
  }): Promise<{ msgId: string; createdAt: Date }> {
    return db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE agent_messages IN SHARE ROW EXCLUSIVE MODE`);
      const [allIds, projMsgs, projRows] = await Promise.all([
        tx.select({ id: schema.agentMessages.id }).from(schema.agentMessages),
        tx.select({ sortOrder: schema.agentMessages.sortOrder, createdAt: schema.agentMessages.createdAt }).from(schema.agentMessages).where(eq(schema.agentMessages.projectId, params.projectId)),
        tx.select({ uiStateJson: schema.projects.uiStateJson }).from(schema.projects).where(eq(schema.projects.id, params.projectId)).limit(1),
      ]);
      if (params.requireProject && projRows.length === 0) throw new ProjectNotFoundError(params.projectId);
      const idSet = new Set<string>();
      let maxNum = 0;
      for (const r of allIds) {
        idSet.add(r.id);
        const m = r.id.match(/^MSG-(\d+)$/);
        if (m) {
          const n = Number.parseInt(m[1]!, 10);
          if (Number.isFinite(n) && n > maxNum) maxNum = n;
        }
      }
      let maxSort = -1, maxMs = 0;
      for (const r of projMsgs) {
        if (r.sortOrder > maxSort) maxSort = r.sortOrder;
        const ms = r.createdAt instanceof Date ? r.createdAt.getTime() : 0;
        if (ms > maxMs) maxMs = ms;
      }
      const prevUi: ProjectUiStateJson = isPlainObject(projRows[0]?.uiStateJson) ? { ...projRows[0].uiStateJson } : {};
      const prevSeq = typeof prevUi.seq === 'number' && Number.isFinite(prevUi.seq) ? prevUi.seq : 1;
      let cursor = Math.max(prevSeq, maxNum) + 1;
      while (idSet.has(`MSG-${cursor}`)) cursor += 1;
      const msgId = `MSG-${cursor}`;
      const createdAt = new Date(Math.max(params.minCreatedAtMs, Date.now(), maxMs + 1));

      await tx.insert(schema.agentMessages).values({
        id: msgId, projectId: params.projectId, role: params.role, timestamp: formatHHMM(createdAt), stage: params.stage,
        text: params.text,
        actionsJson: params.actions?.length ? params.actions : null,
        pageUpdateJson: params.pageUpdate ?? null,
        artifactId: params.artifactId ?? null,
        artifactSnapshotJson: params.artifact ?? null,
        artifactMarkdown: params.artifactMarkdown ?? null,
        modelSetupCard: Boolean(params.modelSetupCard),
        sortOrder: maxSort + 1,
        createdAt,
      });
      await tx.update(schema.projects).set({
        ...(params.activeStageOverride ? { activeStage: params.activeStageOverride } : {}),
        uiStateJson: { ...prevUi, ...params.uiPatch, seq: Math.max(prevSeq + 1, cursor + params.seqBump) },
        updatedAt: createdAt,
      }).where(eq(schema.projects.id, params.projectId));
      return { msgId, createdAt };
    });
  }

  async function persistAssistantAndHydrate(params: {
    projectId: string;
    turnStartMs: number;
    stage: StageId;
    activeStageOverride?: StageId;
    text: string;
    actions?: AgentActionChip[] | null;
    pageUpdate?: PageUpdateNotice | null;
    artifactId?: string | null;
    artifact?: GeneratedArtifact | null;
    artifactMarkdown?: string | null;
    modelSetupCard?: boolean;
  }): Promise<{ message: AgentMessage; workspace: StudioState }> {
    const cleanText = sanitizeWellFormedUtf16(sanitizeResearcherSurfaceText(params.text));
    const cleanUpdate = params.pageUpdate ? { ...params.pageUpdate, summary: sanitizeResearcherSurfaceText(params.pageUpdate.summary) } : null;
    const { msgId, createdAt } = await allocateAndInsertMessage({
      ...params, role: 'agent', text: cleanText, pageUpdate: cleanUpdate, minCreatedAtMs: params.turnStartMs + 1, seqBump: 1,
    });
    const workspace = sanitizeWorkspaceSurface(await hydrateEnrichedWorkspace(db, params.projectId));
    const fallback: AgentMessage = {
      id: msgId, role: 'agent', timestamp: formatHHMM(createdAt), text: cleanText,
      ...(params.actions?.length ? { actions: params.actions } : {}),
      ...(cleanUpdate ? { pageUpdate: cleanUpdate } : {}),
      ...(params.artifact ? { artifact: sanitizeArtifactSurface(params.artifact) } : {}),
      ...(params.artifactId ? { artifactId: params.artifactId } : {}),
      ...(params.artifactMarkdown ? { artifactMarkdown: sanitizeResearcherSurfaceText(params.artifactMarkdown) } : {}),
      ...(params.modelSetupCard ? { modelSetupCard: true } : {}),
    };
    return { message: sanitizeMsgSurface(workspace.agentMessages.find((m) => m.id === msgId) ?? fallback), workspace };
  }

  async function executeSerializedTurn(params: RunSidekickStreamParams): Promise<void> {
    const { projectId, request, emit, signal } = params;
    const rawEmit: SidekickSseEmitter = (event, data) => { if (!signal?.aborted) emit(event, data); };
    const streamSanitizer = createStreamingSurfaceSanitizer((d) => rawEmit('token_delta', { delta: d }));
    const safeEmit: SidekickSseEmitter = (event, data) => {
      if (signal?.aborted) return;
      if (event === 'token_delta') {
        streamSanitizer.push((data as SidekickSseEventMap['token_delta']).delta);
        return;
      }
      if (event === 'step_plan') {
        const p = data as SidekickSseEventMap['step_plan'];
        rawEmit('step_plan', { ...p, steps: p.steps.map(sanitizeResearcherSurfaceText) });
        return;
      }
      if (event === 'step_progress') {
        const p = data as SidekickSseEventMap['step_progress'];
        rawEmit('step_progress', { ...p, stepLabel: sanitizeResearcherSurfaceText(p.stepLabel) });
        return;
      }
      if (event === 'page_update') {
        const p = data as SidekickSseEventMap['page_update'];
        rawEmit('page_update', { ...p, summary: sanitizeResearcherSurfaceText(p.summary) });
        return;
      }
      if (event === 'state_patch') {
        const p = data as SidekickSseEventMap['state_patch'];
        rawEmit('state_patch', { ...p, ...(p.workspace ? { workspace: sanitizeWorkspaceSurface(p.workspace) } : {}) });
        return;
      }
      if (event === 'message_final') {
        streamSanitizer.flush();
        const f = data as SidekickSseEventMap['message_final'];
        rawEmit('message_final', { ...f, ...(f.workspace ? { workspace: sanitizeWorkspaceSurface(f.workspace) } : {}), message: sanitizeMsgSurface(f.message) });
        return;
      }
      if (event === 'error') {
        streamSanitizer.flush();
        const e = data as SidekickSseEventMap['error'];
        rawEmit('error', { ...e, message: sanitizeResearcherSurfaceText(e.message) });
        return;
      }
      rawEmit(event, data);
    };

    let stepIdx = -1;
    const emitStepProgress = (stepLabel: string, skill: string) => safeEmit('step_progress', { activeStepIdx: ++stepIdx, stepLabel, skill });
    const makeSkillCtx = (skillName: string): SkillExecutionContext => ({
      db, blobStorage, modelRouter, ...(projectMirror ? { projectMirror } : {}), projectId, stage: request.stage,
      emitStep: (l) => emitStepProgress(l, skillName),
      emitTokenDelta: (d) => safeEmit('token_delta', { delta: d }),
    });
    const emitReplyPreview = (text: string) => {
      if (!text || signal?.aborted) return;
      streamSanitizer.push(sliceWellFormedUtf16(sanitizeResearcherSurfaceText(text), 480));
      streamSanitizer.flush();
    };
    const turnStartDate = new Date();
    let turnStartMs = turnStartDate.getTime();
    const userDisplayText = request.prompt || defaultDisplayPromptForAction(request.explicitAction);
    const llmPrompt = clampPromptForLlm(userDisplayText);

    const finalize = async (opts: {
      stage: StageId;
      activeStageOverride?: StageId;
      text: string;
      actions?: AgentActionChip[] | null;
      pageUpdate?: PageUpdateNotice | null;
      artifactId?: string | null;
      artifact?: GeneratedArtifact | null;
      artifactMarkdown?: string | null;
      modelSetupCard?: boolean;
      modelStatus?: ModelOnboardingStatus;
      skipPreview?: boolean;
    }) => {
      if (!opts.skipPreview) emitReplyPreview(opts.text);
      const out = await persistAssistantAndHydrate({ projectId, turnStartMs, ...opts });
      safeEmit('message_final', { message: out.message, workspace: out.workspace, ...(opts.modelStatus ? { modelStatus: opts.modelStatus } : {}) });
    };

    const runOnboardingFallback = async (missingSlot: TaskModelSlot | null) => {
      if (stepIdx < 0) safeEmit('step_plan', { steps: ['Checking 4-slot model configuration & compliance status…', 'Preparing inline model onboarding card…'], skillChain: ['model-onboarding'] });
      emitStepProgress(missingSlot ? `Slot "${missingSlot}" is unconfigured — opening inline model setup…` : 'Inspecting 4-slot model configuration & Codex CLI status…', 'model-onboarding');
      const out = await registry.getSkill('model-onboarding').run({ action: 'status', prompt: llmPrompt, stage: request.stage, missingSlot, persistMessage: false }, makeSkillCtx('model-onboarding'));
      await finalize({ stage: request.stage, text: out.assistantMessage.text, actions: out.assistantMessage.actions ?? null,
        pageUpdate: out.assistantMessage.pageUpdate ?? null, modelSetupCard: true, modelStatus: out.status });
    };

    const requireSlot = async (slot: TaskModelSlot): Promise<boolean> => {
      if (await modelRouter.isSlotConfigured(slot)) return true;
      await runOnboardingFallback(slot);
      return false;
    };
    const emitEnrichedPatch = async (ws: StudioState) =>
      safeEmit('state_patch', { workspace: await enrichWorkspaceNonSeedSlices(db, ws) });
    const formatKgBullets = (
      sk4: { canonicalNodesCreated: number; mentionsInserted: number; observedTriplesInserted: number },
      sk5: { tensionsInferred: number; hypothesesInferred: number; evidenceGaps: unknown[] },
      zh: boolean,
    ) => zh
      ? [
          `- **基础图谱实体与关系**：共对齐 **${sk4.canonicalNodesCreated}** 个规范实体节点、**${sk4.mentionsInserted}** 处切片提及与 **${sk4.observedTriplesInserted}** 条观测关系。`,
          `- **认知审计**：识别 **${sk5.tensionsInferred}** 条跨源张力、**${sk5.hypothesesInferred}** 条因果假设线索与 **${sk5.evidenceGaps.length}** 项证据缺口。`,
        ]
      : [
          `- **Shared Base KG**: **${sk4.canonicalNodesCreated}** canonical node(s), **${sk4.mentionsInserted}** grounded mention(s), and **${sk4.observedTriplesInserted}** observed relation(s).`,
          `- **Epistemic Audit**: **${sk5.tensionsInferred}** cross-source tension(s), **${sk5.hypothesesInferred}** causal hypothesis lead(s), and **${sk5.evidenceGaps.length}** field evidence gap(s).`,
        ];

    const handleCurateFirstBlocked = (err: CurateFirstGateError) => finalize({
      stage: 'ontology', text: err.message,
      actions: [
        { id: 'act-curate-first-goto-sources', label: 'Go to 01 Curate', actionType: 'goto_stage', payload: 'sources' },
        { id: 'act-curate-first-add-source', label: 'Add Field Source', actionType: 'open_add_source', payload: 'modal' },
      ],
    });

    try {
      const userTurn = await allocateAndInsertMessage({
        projectId, role: 'user', stage: request.stage, activeStageOverride: request.stage,
        text: sanitizeWellFormedUtf16(userDisplayText), minCreatedAtMs: turnStartDate.getTime(), seqBump: 0, requireProject: true,
        uiPatch: request.hasSelectedGraphItemKey ? { selectedGraphItemId: request.selectedGraphItemId } : undefined,
      });
      const userMsgId = userTurn.msgId;
      turnStartMs = userTurn.createdAt.getTime();
      if (signal?.aborted) return;

      const promptHead = sliceClassifierHead(request.prompt);
      if (request.explicitAction?.kind === 'open_model_setup' || (!request.explicitAction && isModelOnboardingIntent(promptHead))) {
        await runOnboardingFallback(null);
        return;
      }

      const [ws0, presetRows] = await Promise.all([
        hydrateEnrichedWorkspace(db, projectId),
        db.select({ presetId: schema.sources.presetId }).from(schema.sources).where(and(eq(schema.sources.projectId, projectId), isNotNull(schema.sources.presetId))),
      ]);
      if (signal?.aborted) return;

      const presetIds = new Set(presetRows.map((r) => r.presetId).filter((v): v is string => Boolean(v)));
      const selectedItemId = request.hasSelectedGraphItemKey ? request.selectedGraphItemId : (ws0.selectedGraphItemId ?? null);
      const focusedSlices = ws0.slices.filter((sl) => {
        if (!sl.focused) return false;
        const p = ws0.sources.find((s) => s.id === sl.sourceId);
        return p ? p.included : true;
      });
      const isZh = /[\u4e00-\u9fff]/.test(request.prompt);
      const manageable = 'getSlotProviderKind' in modelRouter && typeof modelRouter.getSlotProviderKind === 'function' && 'runAgentTurn' in modelRouter
        && typeof modelRouter.runAgentTurn === 'function'
        ? (modelRouter as import('../providers/modelRouter').ManageableModelRouter) : null;
      const activeFastKind = manageable ? ((await manageable.getSlotProviderKind('deep_reasoning')) ?? (await manageable.getSlotProviderKind('fast_extract'))) : null;
      const isAutoCli = activeFastKind === 'antigravity_acp' || activeFastKind === 'claude_cli' || activeFastKind === 'dsh_cli' || activeFastKind === 'pi_cli';
      const turnPolicy = classifyTurnWritePolicy(request.prompt, request.stage, Boolean(request.explicitAction));
      const allowNlWrites = !turnPolicy.readOnly;
      const sourceLifecycle = !request.explicitAction ? detectStage01SourceLifecycleIntent(request.prompt, request.stage) : null;
      const blockedDeleteGuard = !request.explicitAction ? detectStage01BlockedDeleteGuard(request.prompt, request.stage) : null;
      const isDirectKgBuild = !request.explicitAction && allowNlWrites && !isCompoundMultiStagePrompt(request.prompt)
        && (isKnowledgeGraphBuildPrompt(promptHead) || detectStage03KgBuildIntent(request.prompt, request.stage, ws0))
        && !isDiagnosticOrInterrogativeGraphPrompt(promptHead, request.stage);
      const isDirectSynth = !request.explicitAction && allowNlWrites && !isCompoundMultiStagePrompt(request.prompt)
        && detectDeliverableIntent(request.prompt, ws0.latestArtifact, request.stage) !== null;
      const isDirectGov = !request.explicitAction && allowNlWrites && !isCompoundMultiStagePrompt(request.prompt)
        && detectStage03GovernanceAdjudicationIntent(request.prompt, request.stage) && !isDiagnosticOrInterrogativeGraphPrompt(promptHead,
        request.stage);

      const tryAutonomous = async (): Promise<boolean> => {
        if (!manageable) return false;
        let streamed = false;
        const out = await runAutonomousAgentTurn({
          db, blobStorage, modelRouter: manageable, skillRegistry: registry, projectId, userMsgId,
          prompt: llmPrompt, stage: request.stage, selectedGraphItemId: selectedItemId, initialWorkspace: ws0, signal,
          emitStepPlan: (steps, skillChain) => safeEmit('step_plan', { steps, skillChain }),
          emitStepProgress, emitStatePatch: (workspace) => safeEmit('state_patch', { workspace }),
          emitPageUpdate: (pu) => safeEmit('page_update', pu),
          emitTokenDelta: (delta) => {
            if (delta && !signal?.aborted) {
              streamed = true;
              safeEmit('token_delta', { delta });
            }
          },
        });
        if (!out.handled) return false;
        if (projectMirror?.enabled) {
          const prevSourceIds = ws0.sources.map((s) => s.id).join('\0');
          const nextSourceIds = out.latestWorkspace ? out.latestWorkspace.sources.map((s) => s.id).join('\0') : prevSourceIds;
          if (out.latestArtifact || prevSourceIds !== nextSourceIds) {
            await projectMirror.syncProjectBestEffort(projectId);
          }
        }
        await finalize({
          stage: out.latestPageUpdate?.stage ?? request.stage, activeStageOverride: out.latestPageUpdate?.stage,
          text: out.replyText, actions: out.actions.length ? out.actions : null, pageUpdate: out.latestPageUpdate,
          artifactId: out.latestArtifact?.artifactId ?? null, artifact: out.latestArtifact?.artifact ?? null,
          artifactMarkdown: out.latestArtifact?.artifactMarkdown ?? null, skipPreview: streamed,
        });
        return true;
      };

      if (blockedDeleteGuard) {
        const text = blockedDeleteGuard.kind === 'qualified_duplicate_delete'
          ? (isZh
            ? '自动去重不支持自定义保留或附加限定条件，未执行任何删除。如需自动清理已确认的重复资料（每组保留最早一份），请直接发送「删除重复资料」；如需删除特定某份，请单独指定该资料 ID（如「删除 SRC-02」）。'
            : 'Automatic duplicate cleanup does not support custom retention rules or extra scope qualifiers, so no changes were made. Send "delete duplicate sources" to keep the earliest confirmed copy per group, or specify a single source ID directly (e.g. "delete SRC-02").')
          : blockedDeleteGuard.kind === 'unmatched_restore'
            ? (isZh
              ? '当前仅支持整份资料恢复，不支持局部对象、多个目标或附加限定后缀，未执行任何恢复。请使用标准恢复指令，如「撤销删除」「恢复 SRC-01」「恢复《完整标题》」。'
              : 'Only whole-source restore is supported. Partial objects, multiple targets, and extra suffixes are not supported, so no changes were made. Use a standard restore command such as "undo delete", "restore source SRC-01", or "restore \"Exact Title\"".')
            : (isZh
              ? '当前仅支持整份资料软删除（移至回收站），不支持删除局部对象、多个目标或附加限定后缀，未执行任何删除。请使用标准整份指令，如「删除 SRC-01」「删除《完整标题》」「把《完整标题》这份资料删掉」。'
              : 'Only whole-source soft deletion (moving an entire source to Trash) is supported. Partial objects, multiple targets, and extra suffixes are not supported, so no changes were made. Use a whole-source command such as "delete source SRC-01" or "delete \"Exact Title\"".');
        await finalize({ stage: request.stage, text });
        return;
      }

      if (!request.explicitAction && !isAutoCli && isNonMutatingAckOrRefusalPrompt(promptHead)) {
        const title = ws0.projectTitle ?? ws0.caseDossierTitle;
        const text = /(?:do\s+not|先不要|暂不要?|later)/i.test(request.prompt)
          ? (isZh ? `好的，已确认——本轮不会写入或修改《${title}》的本体透镜、图谱或切片范围。当你准备好继续讨论方案或执行操作时再告诉我。` : `Understood — no ontology lenses, schema versions, or graph writes were triggered for "${title}". Let me know whenever you are ready to discuss a plan or run an explicit step.`)
          : (isZh ? `你好！当前课题为《${title}》（${ws0.sources.length} 份素材 · ${ws0.slices.length} 条切片）。你可以和我自由讨论研究方案，或指令我筛选切片、归纳本体透镜与审阅知识图谱。` : `Ready to collaborate on "${title}" (${ws0.sources.length} sources · ${ws0.slices.length} slices). Feel free to discuss your research plan or ask me to scope slices, induce ontology lenses, or audit the knowledge graph.`);
        await finalize({ stage: request.stage, text });
        return;
      }

      if (!request.explicitAction && !isDirectKgBuild && !isDirectSynth && !isDirectGov && (isAutoCli || isCompoundMultiStagePrompt(request.prompt))) {
        if (await tryAutonomous()) return;
      }

      // 1b. Stage 01 source lifecycle (dedup check, delete duplicates, soft-delete, restore)
      if (sourceLifecycle && (sourceLifecycle.kind === 'find_duplicates' || allowNlWrites)) {
        if (sourceLifecycle.kind === 'find_duplicates') {
          safeEmit('step_plan', {
            steps: [isZh ? '正在扫描当前课题中的重复资料…' : 'Scanning active sources for duplicate content…'],
            skillChain: ['multimodal-slicer'],
          });
          emitStepProgress(isZh ? '正在比对活跃资料内容指纹…' : 'Comparing active source fingerprints…', 'multimodal-slicer');
          const scan = await findDuplicateSourceGroupsInProject(db, blobStorage, projectId);
          if (scan.duplicateGroups.length === 0) {
            const text = isZh
              ? `已检查当前 ${scan.totalActiveSources} 份资料，未发现重复内容（未执行任何改动）。`
              : `Scanned ${scan.totalActiveSources} active source(s) and found no duplicates (no workspace changes made).`;
            await finalize({ stage: request.stage, text });
            return;
          }
          const confirmed = scan.duplicateGroups.filter((g) => !g.suspected && g.matchKind === 'content_sha256');
          const suspected = scan.duplicateGroups.filter((g) => g.suspected || g.matchKind === 'title_filename');
          const formatGroupLine = (g: (typeof scan.duplicateGroups)[number], idx: number, isSuspected: boolean) => {
            const matchLabel = isSuspected
              ? (isZh ? '疑似重复（无原件哈希，不会自动批量删除）' : 'Suspected duplicate (no original file hash; will not be auto-deleted in batch)')
              : (isZh ? '内容一致' : 'Confirmed identical content');
            const items = g.sources
              .map((s) => isZh
                ? `「${s.title}」（${s.id}，${s.filename}，${s.sliceCount} 条摘录）`
                : `"${s.title}" (${s.id}, ${s.filename}, ${s.sliceCount} excerpt(s))`)
              .join(' / ');
            return isZh ? `- 第 ${idx + 1} 组（${matchLabel}）：${items}` : `- Group ${idx + 1} (${matchLabel}): ${items}`;
          };
          const lines = [
            isZh
              ? `在 ${scan.totalActiveSources} 份活跃资料中发现 ${confirmed.length} 组已确认重复、${suspected.length} 组疑似重复（共 ${scan.duplicateSourceCount} 份候选副本，未执行任何改动）：`
              : `Found ${confirmed.length} confirmed duplicate group(s) and ${suspected.length} suspected duplicate group(s) (${scan.duplicateSourceCount} candidate copy/copies) across ${scan.totalActiveSources} active source(s) (no workspace changes made):`,
            '',
          ];
          confirmed.forEach((g, idx) => lines.push(formatGroupLine(g, idx, false)));
          suspected.forEach((g, idx) => lines.push(formatGroupLine(g, confirmed.length + idx, true)));
          lines.push(
            '',
            isZh
              ? '如需清理已确认重复副本，请明确指令「删除重复资料」（将保留每组最早导入的一份，并移至回收站；疑似重复组不会自动删除）。'
              : 'To clean up confirmed duplicates, explicitly ask to "delete duplicate sources" (earliest copy per confirmed group is kept; suspected groups are not auto-deleted).',
          );
          await finalize({ stage: request.stage, text: lines.join('\n') });
          return;
        }

        if (sourceLifecycle.kind === 'delete_duplicates') {
          if (sourceLifecycle.hasCustomRetention) {
            const text = isZh
              ? '你指定了自定义保留规则，未执行任何删除。请明确指定要移至回收站的资料 ID 或完整标题。'
              : 'You requested a custom retention rule, so no sources were deleted. Please specify the exact source ID or full title to move to trash.';
            await finalize({ stage: request.stage, text });
            return;
          }
          safeEmit('step_plan', {
            steps: [
              isZh ? '扫描已确认重复资料并保留每组最早记录…' : 'Scanning confirmed duplicate groups (keeping earliest per group)…',
              isZh ? '将多余副本移至回收站并同步图谱投影…' : 'Moving redundant copies to trash & updating workspace…',
            ],
            skillChain: ['multimodal-slicer'],
          });
          const res = await softDeleteConfirmedDuplicateSourcesInDb(db, blobStorage, projectId);
          if (res.deleted.length > 0) await projectMirror?.syncProjectBestEffort(projectId);
          const formatSuspected = () =>
            res.suspectedGroups.map((g, i) => {
              const items = g.sources
                .map((s) => (isZh ? `「${s.title}」（${s.id}，${s.filename}）` : `"${s.title}" (${s.id}, ${s.filename})`))
                .join(' / ');
              return isZh
                ? `- 疑似第 ${i + 1} 组（无原件哈希，不会自动批量删除）：${items}`
                : `- Suspected group ${i + 1} (no original file hash; skipped): ${items}`;
            });
          if (res.deleted.length === 0 && res.suspectedGroups.length > 0) {
            const text = [
              isZh
                ? `仅发现 ${res.suspectedGroups.length} 组疑似重复资料（缺少可靠原件哈希），不会自动批量删除（已删除 0 份资料）：`
                : `Only ${res.suspectedGroups.length} suspected duplicate group(s) were found (no reliable original file hash), so 0 sources were automatically deleted:`,
              ...formatSuspected(),
              '',
              isZh ? '如需删除其中某一份，请明确指定其资料 ID。' : 'To remove one manually, please specify its exact source ID.',
            ].join('\n');
            await finalize({ stage: request.stage, text });
            return;
          }
          if (res.deleted.length === 0) {
            const text = isZh
              ? `已检查 ${res.totalActiveSources} 份活跃资料，未发现重复资料，未执行任何删除。`
              : `Scanned ${res.totalActiveSources} active source(s); no duplicates were found and no deletions were performed.`;
            await finalize({ stage: request.stage, text });
            return;
          }
          const actions: AgentActionChip[] = [];
          const lines: string[] = [];
          let totalSlices = 0;
          let totalNodes = 0;
          let totalEdges = 0;
          for (const entry of res.deleted) {
            totalSlices += entry.sliceCount;
            totalNodes += entry.orphanNodeCount;
            totalEdges += entry.orphanEdgeCount;
            actions.push({
              id: `act-restore-source-${entry.sourceId}`,
              label: isZh ? `撤销删除「${entry.title}」` : `Undo delete "${entry.title}"`,
              actionType: 'restore_source',
              payload: `${entry.sourceId}::${entry.deletedAt}`,
            });
            lines.push(
              isZh
                ? `- 已移除副本「${entry.title}」（${entry.sourceId}，保留「${entry.keptTitle}」）：隐藏 ${entry.sliceCount} 条摘录、${entry.orphanNodeCount} 个孤立节点、${entry.orphanEdgeCount} 条孤立关系`
                : `- Trashed duplicate "${entry.title}" (${entry.sourceId}, kept "${entry.keptTitle}"): hid ${entry.sliceCount} excerpt(s), ${entry.orphanNodeCount} orphan node(s), ${entry.orphanEdgeCount} orphan edge(s)`,
            );
          }
          if (res.suspectedGroups.length > 0) {
            lines.push(
              '',
              isZh
                ? `另有 ${res.suspectedGroups.length} 组疑似重复（无原件哈希）已跳过，未自动删除：`
                : `Skipped ${res.suspectedGroups.length} suspected duplicate group(s) (no reliable original file hash):`,
              ...formatSuspected(),
            );
          }
          const summary = isZh
            ? `已清理 ${res.deleted.length} 份已确认重复资料（移至回收站，可随时撤销），隐藏 ${totalSlices} 条摘录、${totalNodes} 个节点和 ${totalEdges} 条关系。`
            : `Moved ${res.deleted.length} confirmed duplicate source(s) to trash (recoverable); hid ${totalSlices} excerpt(s), ${totalNodes} node(s), and ${totalEdges} edge(s).`;
          const pageUpdate: PageUpdateNotice = { stage: 'sources', summary };
          await emitEnrichedPatch(res.workspace);
          safeEmit('page_update', pageUpdate);
          await finalize({ stage: 'sources', activeStageOverride: 'sources', text: [summary, '', ...lines].join('\n'), actions, pageUpdate });
          return;
        }

        if (sourceLifecycle.kind === 'delete_source') {
          const active = ws0.sources;
          const candidates = getSourceTargetCandidates(sourceLifecycle);
          if (candidates.length === 0) {
            const list = active
              .slice(0, 8)
              .map((s) => isZh
                ? `- 「${s.title}」（${s.id}，${s.filename}）`
                : `- "${s.title}" (${s.id}, ${s.filename})`)
              .join('\n');
            const text = active.length === 0
              ? (isZh ? '当前课题暂无可删除的活跃资料。' : 'There are no active sources to delete in this project.')
              : (isZh
                ? `请明确指定要移至回收站的资料 ID 或完整标题（未执行任何删除）：\n${list}`
                : `Please specify the exact source ID or title to move to trash (no changes made):\n${list}`);
            await finalize({ stage: request.stage, text });
            return;
          }
          const targetLabel = sourceLifecycle.targetValue?.trim() || candidates[0]!.targetValue;
          const matches = matchSourcesByTargetCandidates(active, candidates);
          if (matches.length === 0) {
            const text = isZh
              ? `未找到匹配「${targetLabel}」的活跃资料，未执行任何删除。`
              : `No active source matched "${targetLabel}". No changes were made.`;
            await finalize({ stage: request.stage, text });
            return;
          }
          if (matches.length > 1) {
            const list = matches
              .slice(0, 8)
              .map((m) => isZh
                ? `- 「${m.title}」（${m.id}，${m.filename}）`
                : `- "${m.title}" (${m.id}, ${m.filename})`)
              .join('\n');
            const text = isZh
              ? `「${targetLabel}」匹配到 ${matches.length} 份活跃资料，存在歧义，未执行任何删除。请用书名号/引号包裹完整标题（如《完整标题》或 "..."），或提供明确资料 ID：\n${list}`
              : `"${targetLabel}" matched ${matches.length} active sources (ambiguous; no changes made). Please wrap the exact title in quotes ("..." / 《...》) or provide the exact source ID:\n${list}`;
            await finalize({ stage: request.stage, text });
            return;
          }
          const target = matches[0]!;
          safeEmit('step_plan', {
            steps: [isZh ? `正在将「${target.title}」移至回收站…` : `Moving "${target.title}" to trash…`],
            skillChain: ['multimodal-slicer'],
          });
          emitStepProgress(isZh ? '执行软删除并同步摘录与图谱投影…' : 'Soft-deleting source & updating projection…', 'multimodal-slicer');
          const delRes = await softDeleteSourceInDb(db, projectId, target.id);
          await projectMirror?.removeSourceBestEffort(projectId, delRes.sourceId);
          const summary = isZh
            ? `已将「${delRes.title}」（${delRes.sourceId}）移至回收站：隐藏 ${delRes.sliceCount} 条摘录、${delRes.orphanNodeCount} 个关联实体节点和 ${delRes.orphanEdgeCount} 条关系。可点击下方按钮撤销删除。`
            : `Moved "${delRes.title}" (${delRes.sourceId}) to trash: hid ${delRes.sliceCount} excerpt(s), ${delRes.orphanNodeCount} orphan node(s), and ${delRes.orphanEdgeCount} orphan edge(s). Use the chip below to undo.`;
          const pageUpdate: PageUpdateNotice = { stage: 'sources', summary };
          const actions: AgentActionChip[] = [{
            id: `act-restore-source-${delRes.sourceId}`,
            label: isZh ? `撤销删除「${delRes.title}」` : `Undo delete "${delRes.title}"`,
            actionType: 'restore_source',
            payload: `${delRes.sourceId}::${delRes.deletedAt}`,
          }];
          await emitEnrichedPatch(delRes.workspace);
          safeEmit('page_update', pageUpdate);
          await finalize({ stage: 'sources', activeStageOverride: 'sources', text: summary, actions, pageUpdate });
          return;
        }

        if (sourceLifecycle.kind === 'restore_source') {
          const candidates = getSourceTargetCandidates(sourceLifecycle);
          safeEmit('step_plan', {
            steps: [isZh ? '正在从回收站恢复资料…' : 'Restoring source from trash…'],
            skillChain: ['multimodal-slicer'],
          });
          emitStepProgress(isZh ? '恢复资料及关联摘录、实体与关系…' : 'Restoring source, excerpts, nodes & edges…', 'multimodal-slicer');
          try {
            const res = await restoreSourceInDb(
              db,
              projectId,
              sourceLifecycle.targetMode === 'id' ? sourceLifecycle.targetValue : null,
              {
                query: sourceLifecycle.targetMode === 'title' ? sourceLifecycle.targetValue : null,
                targetMode: sourceLifecycle.targetMode,
                targetCandidates: candidates.length > 0 ? candidates : null,
              },
            );
            await projectMirror?.syncSourceBestEffort(projectId, res.sourceId);
            const summary = isZh
              ? `已恢复「${res.title}」（${res.sourceId}）：恢复 ${res.sliceCount} 条摘录、${res.restoredNodeCount} 个关联实体节点和 ${res.restoredEdgeCount} 条关系。`
              : `Restored "${res.title}" (${res.sourceId}): restored ${res.sliceCount} excerpt(s), ${res.restoredNodeCount} node(s), and ${res.restoredEdgeCount} edge(s).`;
            const pageUpdate: PageUpdateNotice = { stage: 'sources', summary };
            await emitEnrichedPatch(res.workspace);
            safeEmit('page_update', pageUpdate);
            await finalize({ stage: 'sources', activeStageOverride: 'sources', text: summary, pageUpdate });
            return;
          } catch (err) {
            if (
              err instanceof SourceNotFoundError ||
              err instanceof SourceNotTrashedError ||
              err instanceof SourceRestoreAmbiguousError ||
              err instanceof SourceRestoreBatchMismatchError ||
              err instanceof TrashEmptyError
            ) {
              const targetLabel = sourceLifecycle.targetValue ?? '';
              const text = err instanceof TrashEmptyError
                ? (isZh ? '回收站为空，没有可恢复的已删除资料。' : 'Trash is empty; there are no deleted sources to restore.')
                : err instanceof SourceNotTrashedError
                  ? (isZh ? `资料「${err.title}」（${err.sourceId}）当前处于活跃状态，不在回收站中。` : `Source "${err.title}" (${err.sourceId}) is already active and not in trash.`)
                  : err instanceof SourceRestoreAmbiguousError
                    ? [
                        isZh
                          ? `回收站中有 ${err.candidates.length} 份匹配「${err.query}」的资料，存在歧义，未执行恢复。请用书名号/引号包裹完整标题（如《完整标题》或 "..."），或指定明确资料 ID：`
                          : `${err.candidates.length} trashed sources matched "${err.query}" (ambiguous; no changes made). Please wrap the exact title in quotes ("..." / 《...》) or specify the exact source ID:`,
                        ...err.candidates.map((c) => isZh ? `- 「${c.title}」（${c.id}，${c.filename}）` : `- "${c.title}" (${c.id}, ${c.filename})`),
                      ].join('\n')
                    : err instanceof SourceRestoreBatchMismatchError
                      ? (isZh ? `该撤销凭据已过期（${err.sourceId}），未恢复其他批次。` : `This undo token is stale for ${err.sourceId}. No other deletion batch was restored.`)
                      : (isZh ? `未在回收站中找到资料「${targetLabel}」，未恢复其他资料。` : `Source "${targetLabel}" was not found in trash. No other source was restored.`);
              await finalize({ stage: request.stage, text });
              return;
            }
            throw err;
          }
        }
      }

      // 2. Preset ingestion
      const presetId = request.explicitAction?.kind === 'ingest_preset' ? request.explicitAction.presetId : (!request.explicitAction
        && allowNlWrites ? matchCase04PresetPrompt(request.prompt, presetIds) : null);
      if (presetId) {
        safeEmit('step_plan', { steps: [`Activating staged field preset ${presetId}…`, 'Projecting preset anchors & slices into workspace…'], skillChain: ['multimodal-slicer'] });
        emitStepProgress(`Ingesting staged field evidence (${presetId})…`, 'multimodal-slicer');
        const stay = request.stage === 'studio';
        const res = await ingestCase04Preset(db, projectId, presetId, { stayOnStage: stay });
        const enriched = await enrichWorkspaceNonSeedSlices(db, res.workspace);
        const stage: StageId = stay ? 'studio' : 'sources';
        const pageUpdate: PageUpdateNotice = { stage, summary: res.alreadyIngested ? `Preset ${presetId} is already active in this workspace.` : `Ingested field preset ${presetId} into the active workspace.` };
        safeEmit('state_patch', { workspace: enriched });
        safeEmit('page_update', pageUpdate);
        await finalize({
          stage, pageUpdate,
          text: res.alreadyIngested ? `Preset **${presetId}** was already ingested — all associated slices and graph evidence remain active.` : `Added **${presetId}** into the investigation (${enriched.sources.length} sources, ${enriched.slices.length} slices).`,
          actions: stage === 'sources' ? [{ id: 'act-preset-goto-studio', label: 'Inspect in 03 Graph', actionType: 'goto_stage', payload: 'studio' }] : undefined,
        });
        return;
      }

      // 3. Lens comparison
      if (!request.explicitAction && isLensComparisonPrompt(request.prompt, ws0.lenses ?? [])) {
        safeEmit('step_plan', { steps: ['Comparing entity & relation projections across project lenses…'], skillChain: ['ontology-architect'] });
        emitStepProgress('Comparing Domain -> Range coverage across candidate lenses…', 'ontology-architect');
        const cmp = buildLensComparisonReply(ws0, request.prompt);
        await finalize({ stage: request.stage, text: cmp.replyText, actions: cmp.actions });
        return;
      }

      // 4. Fast <10ms lens switch / unmatched / self-keep
      const swSelId = request.stage === 'studio' ? selectedItemId : null;
      if (!request.explicitAction && allowNlWrites) {
        const lenses = ws0.lenses ?? [];
        const targetLens = matchTargetLensSwitch(request.prompt, lenses, request.stage, swSelId);
        if (targetLens) {
          safeEmit('step_plan', { steps: [`Projecting shared ontology pool through "${targetLens.name}"…`], skillChain: ['ontology-architect'] });
          emitStepProgress(`Switching active lens to "${targetLens.name}"…`, 'ontology-architect');
          const stage: StageId = request.stage === 'studio' ? 'studio' : 'ontology';
          const switched = await switchProjectLens(db, projectId, targetLens.slug ?? targetLens.id, stage);
          const pageUpdate: PageUpdateNotice = { stage, summary: `Switched active lens to ${targetLens.name} (${switched.elapsedMs.toFixed(1)} ms).` };
          safeEmit('state_patch', { workspace: await enrichWorkspaceNonSeedSlices(db, switched.workspace) });
          safeEmit('page_update', pageUpdate);
          await finalize({
            stage, pageUpdate,
            text: `Switched active lens to **${targetLens.name}** (${targetLens.entityTypes.length} entity types · ${targetLens.relationTypes.length} relation types) in \`${switched.elapsedMs.toFixed(1)} ms\` without re-running extraction.`,
            actions: [{ id: 'act-after-lens-goto-studio', label: 'Explore in 03 Graph', actionType: 'goto_stage', payload: 'studio' }],
          });
          return;
        }
        const unmatched = isUnmatchedPureLensSwitchAttempt(request.prompt, request.stage, lenses, swSelId);
        const selfSwitch = !unmatched && isBareSelfOrDeicticLensSwitchPrompt(request.prompt, request.stage);
        if (unmatched || selfSwitch) {
          const lensActions = (): AgentActionChip[] => lenses.slice(0, 3).map((l) => ({ id: `act-available-lens-${l.slug ?? l.id}`, label: `Switch to ${l.shortLabel || l.name}`, actionType: 'apply_lens', payload: l.slug ?? l.id }));
          if (lenses.length === 0) {
            safeEmit('step_plan', { steps: ['Checking project ontology & candidate lens status…'], skillChain: ['ontology-architect'] });
            emitStepProgress('No research lenses have been induced for this project yet…', 'ontology-architect');
            const ready = focusedSlices.length > 0;
            const text = ready
              ? (isZh ? `当前课题尚未归纳任何研究透镜（冷启动待归纳状态，已有 ${focusedSlices.length} 条聚焦切片就绪）。请先在 **02 Ontology** 归纳候选研究透镜，再进行视角切换。` : `No research lenses have been induced for this project yet (${focusedSlices.length} focused slice(s) ready in cold-start state). Induce candidate research lenses in **02 Ontology** first before switching lenses.`)
              : (isZh ? '当前课题尚未添加聚焦切片或归纳研究透镜（严格遵循 Curate-First 门禁）。请先在 **01 Curate** 导入并聚焦田野素材切片，再归纳与切换研究透镜。' : 'No focused slices or research lenses exist in this project yet (Curate-First gate). Add and focus Stage 01 field slices first before inducing or switching research lenses.');
            await finalize({
              stage: request.stage, text,
              actions: ready
                ? [{ id: 'act-coldstart-induce-lenses', label: isZh ? '归纳研究透镜' : 'Induce Research Lenses', actionType: 'induce_lenses', payload: 'induce' }]
                : [{ id: 'act-coldstart-goto-sources', label: 'Go to 01 Curate', actionType: 'goto_stage',
                  payload: 'sources' }, { id: 'act-coldstart-add-source', label: 'Add Field Source',
                  actionType: 'open_add_source', payload: 'modal' }],
            });
            return;
          }
          if (selfSwitch) {
            safeEmit('step_plan', { steps: ['Confirming currently active ontology lens projection…'], skillChain: ['ontology-architect'] });
            emitStepProgress('Keeping currently active ontology lens projection…', 'ontology-architect');
            const active = lenses.find((l) => (l.slug ?? l.id) === ws0.activeLens || l.id === ws0.activeLens);
            const name = active ? (active.shortLabel && active.shortLabel !== active.name ? `${active.name} (${active.shortLabel})` : active.name) : ws0.activeLens;
            await finalize({
              stage: request.stage, actions: lensActions(),
              text: isZh ? `当前课题已处于 **${name}** 视角下，激活透镜与本体 Schema 保持不变。` : `Keeping the currently active **${name}** lens — active lens projection and ontology schema remain unchanged.`,
            });
            return;
          }
          safeEmit('step_plan', { steps: ['Checking available ontology lenses in project workspace…'], skillChain: ['ontology-architect'] });
          emitStepProgress('Verifying requested lens against active project lenses…', 'ontology-architect');
          const list = lenses.map((l) => (l.shortLabel && l.shortLabel !== l.name ? `**${l.shortLabel}** (${l.name})` : `**${l.name}**`)).join(', ');
          await finalize({
            stage: request.stage, actions: lensActions(),
            text: isZh ? `未找到匹配的研究透镜。当前课题可用透镜为：${list}（当前激活透镜与本体 Schema 保持不变）。` : `No matching research lens was found in this project. Available lenses: ${list} (active lens and ontology schema remain unchanged).`,
          });
          return;
        }
      }

      // 5. Canvas highlight filter
      if (!request.explicitAction && allowNlWrites) {
        const hl = matchCanvasHighlightFilter(request.prompt, request.stage, ws0);
        if (hl) {
          safeEmit('step_plan', { steps: ['Updating Stage 03 epistemic edge canvas filter…'], skillChain: ['epistemic-auditor'] });
          emitStepProgress('Applying epistemic edge highlight filter to graph canvas…', 'epistemic-auditor');
          await updateProjectStageAndUi(db, projectId, 'studio', { graphCanvasFilter: hl.filter, ...(hl.selectedItemId ? { selectedGraphItemId: hl.selectedItemId } : {}), notice: hl.summary });
          const pageUpdate: PageUpdateNotice = { stage: 'studio', summary: hl.summary };
          safeEmit('state_patch', { workspace: await hydrateEnrichedWorkspace(db, projectId) });
          safeEmit('page_update', pageUpdate);
          await finalize({ stage: 'studio', text: hl.reply, pageUpdate });
          return;
        }
      }

      // 6. Deliverable synthesis
      const nlDeliv = !request.explicitAction && allowNlWrites ? detectDeliverableIntent(request.prompt, ws0.latestArtifact, request.stage) : null;
      if (request.explicitAction?.kind === 'synthesize_artifact' || nlDeliv !== null) {
        if (!(await requireSlot('deep_reasoning'))) return;
        const kind: DeliverableKind = request.explicitAction?.kind === 'synthesize_artifact' ? request.explicitAction.artifactKind : nlDeliv!.kind;
        const parentArtifactId = request.explicitAction?.kind === 'synthesize_artifact' ? (request.explicitAction.parentArtifactId ?? null) : (nlDeliv?.isSectionRewrite ? (ws0.latestArtifact?.id ?? null) : null);
        const targetSectionIndex = request.explicitAction?.kind === 'synthesize_artifact' ? (request.explicitAction.targetSectionIndex ?? null) : (nlDeliv?.inferredSectionIndex ?? null);
        safeEmit('step_plan', {
          steps: ['Loading governed Stage 03 subgraph & slice provenance…', targetSectionIndex !== null ? `Rewriting section ${targetSectionIndex + 1} with grounded KG citations…` : `Synthesizing grounded ${kind} deliverable…`, 'Validating graph concept & source excerpt provenance deterministically…'],
          skillChain: ['grounded-synthesizer'],
        });
        const out = await registry.getSkill('grounded-synthesizer').run({
          artifactKind: kind, prompt: llmPrompt || (request.extraHints.rewriteInstruction ? clampPromptForLlm(request.extraHints.rewriteInstruction) : `Synthesize ${kind} deliverable`),
          parentArtifactId, targetArtifactId: request.extraHints.targetArtifactId ?? null, targetSectionIndex,
          sectionId: request.extraHints.sectionId ?? null, targetSectionHeading: request.extraHints.targetSectionHeading ?? null, messageId: userMsgId,
        }, makeSkillCtx('grounded-synthesizer'));
        const didMutate = typeof (out as { mutated?: boolean }).mutated === 'boolean' ? Boolean((out as { mutated?: boolean }).mutated) : Boolean(out.artifactId && out.versionNo > 0);
        safeEmit('state_patch', { workspace: sanitizeWorkspaceSurface(await enrichWorkspaceNonSeedSlices(db, out.workspace)) });
        if (didMutate) safeEmit('page_update', out.pageUpdate);
        await finalize({
          stage: out.pageUpdate.stage, text: out.replyText, actions: out.actions,
          pageUpdate: didMutate ? out.pageUpdate : null,
          artifactId: didMutate && out.artifactId ? out.artifactId : null,
          artifact: didMutate && out.artifactId ? out.artifact : null,
          artifactMarkdown: didMutate && out.artifactId ? out.artifactMarkdown : null,
        });
        return;
      }

      // 7. Ontology induction & KG build chains (cold-start SK3->SK4->SK5 vs rebuild SK4->SK5)
      const reqOntInduce = !request.explicitAction && allowNlWrites && isOntologyInductionPrompt(promptHead) && !isDiagnosticOrInterrogativeGraphPrompt(promptHead);
      const reqKgBuild = !request.explicitAction && allowNlWrites && (isKnowledgeGraphBuildPrompt(promptHead)
        || detectStage03KgBuildIntent(request.prompt, request.stage, ws0)) && !isDiagnosticOrInterrogativeGraphPrompt(promptHead);
      const zeroTypes = ws0.entityTypes.length === 0 && (ws0.lenses ?? []).every((l) => l.entityTypes.length === 0);
      if (request.explicitAction?.kind === 'induce_lenses' || reqOntInduce || (reqKgBuild && (ws0.ontologyColdStart || zeroTypes))) {
        safeEmit('step_plan', {
          steps: ['Inducing 3 comparative research lenses from focused Stage 01 slices…', 'Extracting shared base entities & observed relations across union pool…',
            'Auditing cross-source tensions, causal hypotheses & evidence gaps…'],
          skillChain: ['ontology-architect', 'kg-extractor-resolver', 'epistemic-auditor'],
        });
        if (focusedSlices.length === 0) {
          await registry.getSkill('ontology-architect').run({ mode: 'induce_lenses', prompt: llmPrompt, messageId: userMsgId }, makeSkillCtx('ontology-architect'));
          return;
        }
        if (!(await requireSlot('deep_reasoning')) || !(await requireSlot('fast_extract'))) return;
        if (signal?.aborted) return;
        let sk3PageUpdate: PageUpdateNotice | null = null;
        const chain = await runKgBuildChain({
          branch: 'cold_start_induce', db, registry, makeCtx: makeSkillCtx, prompt: llmPrompt, messageId: userMsgId,
          onAfterSk3: (ws, pu) => {
            sk3PageUpdate = pu;
            safeEmit('state_patch', { workspace: ws });
            safeEmit('page_update', pu);
          },
          onAfterSk4: (ws) => safeEmit('state_patch', { workspace: ws }),
        });
        const sk3 = chain.sk3Out as { schemaVersion: number; lenses: OntologyLensConfig[]; replyText: string; actions: AgentActionChip[] };
        const sk4 = chain.sk4Out!;
        const sk5 = chain.sk5Out!;
        const wantsStudio = reqKgBuild || /\bknowledge\s+graph\b|知识图谱|图谱|建图/i.test(promptHead);
        const pageUpdate: PageUpdateNotice = wantsStudio
          ? { stage: 'studio', summary: `Built ontology framework (v${sk3.schemaVersion}) and extracted ${sk4.canonicalNodesCreated} entities & ${sk4.observedTriplesInserted} relations into 03 Knowledge Graph.` }
          : sk3PageUpdate!;
        safeEmit('state_patch', { workspace: { ...(await enrichWorkspaceNonSeedSlices(db, sk5.workspace)), stage: pageUpdate.stage } });
        safeEmit('page_update', pageUpdate);
        const text = [
          sk3.replyText, '',
          `- **Induced Lenses (Schema v${sk3.schemaVersion})**: ${sk3.lenses.map((l) => `**${l.name}**`).join(', ')}.`,
          ...formatKgBullets(sk4, sk5, false),
        ].join('\n');
        await finalize({ stage: pageUpdate.stage, activeStageOverride: pageUpdate.stage, text, actions: sk3.actions, pageUpdate });
        return;
      }

      if (reqKgBuild && !ws0.ontologyColdStart && !zeroTypes) {
        if (focusedSlices.length === 0) {
          await handleCurateFirstBlocked(new CurateFirstGateError('Curate-First gate: focus at least 1 field slice in 01 Curate before extracting the knowledge graph.'));
          return;
        }
        if (!(await requireSlot('fast_extract')) || !(await requireSlot('deep_reasoning'))) return;
        if (signal?.aborted) return;
        safeEmit('step_plan', { steps: ['Extracting entities & observed relations across focused slices…',
          'Auditing cross-source tensions, causal hypotheses & evidence gaps…'], skillChain: ['kg-extractor-resolver',
          'epistemic-auditor'] });
        const chain = await runKgBuildChain({
          branch: 'rebuild_existing', db, registry, makeCtx: makeSkillCtx, prompt: llmPrompt, messageId: userMsgId,
          existingEntityTypeIds: Array.from(new Set([...ws0.entityTypes.map((e) => e.id), ...(ws0.lenses ?? []).flatMap((l) => l.entityTypes.map((e) => e.id))])),
          existingRelationTypeIds: Array.from(new Set([...ws0.relationTypes.map((r) => r.id), ...(ws0.lenses ?? []).flatMap((l) => l.relationTypes.map((r) => r.id))])),
          onAfterSk4: (ws) => safeEmit('state_patch', { workspace: ws }),
        });
        const sk4 = chain.sk4Out!;
        const sk5 = chain.sk5Out!;
        const pageUpdate: PageUpdateNotice = { stage: 'studio', summary: `Extracted ${sk4.canonicalNodesCreated} canonical entities & ${sk4.observedTriplesInserted} observed relations into 03 Knowledge Graph.` };
        safeEmit('state_patch', { workspace: { ...(await enrichWorkspaceNonSeedSlices(db, sk5.workspace)), stage: 'studio' } });
        safeEmit('page_update', pageUpdate);
        const text = [
          isZh
            ? `已基于当前聚焦线索完成知识图谱实体抽取与证据审计，并同步至 **03 知识图谱**：`
            : `Extracted and audited the knowledge graph from your focused slices and updated **03 Knowledge Graph**:`,
          '',
          ...formatKgBullets(sk4, sk5, isZh),
        ].join('\n');
        await finalize({ stage: 'studio', activeStageOverride: 'studio', text, pageUpdate });
        return;
      }

      // 8. Incremental dimension evolution: SK3 -> SK4(incremental) -> SK5
      if (request.explicitAction?.kind === 'evolve_ontology' || (!request.explicitAction && allowNlWrites
        && isOntologyEvolutionPrompt(promptHead) && !isDiagnosticOrInterrogativeGraphPrompt(promptHead))) {
        const explicitEvolution: ExplicitEvolutionHint | null = request.explicitAction?.kind === 'evolve_ontology'
          ? {
              entityName: request.explicitAction.entityName ?? null, color: request.explicitAction.color ?? null,
              description: request.explicitAction.description ?? null, relationName: request.explicitAction.relationName ?? null,
              fromTypeId: request.explicitAction.fromTypeId ?? null, toTypeId: request.explicitAction.toTypeId ?? null,
              examples: request.extraHints.explicitEvolutionExtras?.examples ?? null,
              relationLabel: request.extraHints.explicitEvolutionExtras?.relationLabel ?? null,
              isSymmetric: request.extraHints.explicitEvolutionExtras?.isSymmetric ?? null,
            } : null;
        safeEmit('step_plan', {
          steps: ['Evolving ontology schema with custom research dimension…', 'Running incremental KG extraction for newly added types…', 'Updating epistemic tensions & field gap diagnostics…'],
          skillChain: focusedSlices.length > 0 ? ['ontology-architect', 'kg-extractor-resolver', 'epistemic-auditor'] : ['ontology-architect'],
        });
        if (focusedSlices.length === 0 && ws0.entityTypes.length === 0) {
          await registry.getSkill('ontology-architect').run({ mode: 'evolve_dimension', prompt: llmPrompt, explicitEvolution, messageId: userMsgId }, makeSkillCtx('ontology-architect'));
          return;
        }
        if (!(await requireSlot('deep_reasoning'))) return;
        if (focusedSlices.length > 0 && !(await requireSlot('fast_extract'))) return;
        if (signal?.aborted) return;
        const chain = await runKgBuildChain({
          branch: 'evolve_incremental', db, registry, makeCtx: makeSkillCtx, prompt: llmPrompt, messageId: userMsgId,
          explicitEvolution, runKgAndAudit: focusedSlices.length > 0,
          onAfterSk3: (ws, pu) => {
            safeEmit('state_patch', { workspace: ws });
            safeEmit('page_update', pu);
          },
          onAfterSk4: (ws) => safeEmit('state_patch', { workspace: ws }),
          onAfterSk5: (ws) => safeEmit('state_patch', { workspace: ws }),
        });
        const sk3 = chain.sk3Out as { replyText: string; actions: AgentActionChip[]; pageUpdate: PageUpdateNotice };
        const text = chain.sk4Out && chain.sk5Out
          ? `${sk3.replyText}\n\nIncremental backfill across **${focusedSlices.length}** focused slice(s): **+${chain.sk4Out.canonicalNodesCreated}** canonical node(s), **+${chain.sk4Out.mentionsInserted}** mention(s), **+${chain.sk4Out.observedTriplesInserted}** observed relation(s), and **${chain.sk5Out.tensionsInferred + chain.sk5Out.hypothesesInferred}** epistemic lead(s).`
          : sk3.replyText;
        await finalize({ stage: sk3.pageUpdate.stage, text, actions: sk3.actions, pageUpdate: sk3.pageUpdate });
        return;
      }

      // 9. Stage 03 Graph governance
      const graphNodeCount = deriveKnowledgeGraph(ws0, true).nodes.length;
      const hasExplicitTarget = /\b(?:nodes?|entities|entity|edges?|links?|relations?|triples?|REL-\d+|TR-\d+|graph)\b|节点|实体|连线|关系|图谱|实线|虚线/i.test(promptHead);
      const allowGovOnStage = !isExplicitCurateScoperPrompt(promptHead) && (request.stage === 'studio' || request.stage === 'ontology' || (graphNodeCount > 0
        && (request.stage !== 'sources' || !isCurationScoperPrompt(promptHead) || hasExplicitTarget)));
      if (request.explicitAction?.kind === 'curate_graph' || (!request.explicitAction && allowNlWrites && allowGovOnStage && (isGraphGovernancePrompt(request.prompt) || (request.stage === 'studio' && graphNodeCount > 0 && Boolean(selectedItemId) && isDeicticGraphGovernancePrompt(request.prompt, selectedItemId))))) {
        if (!(await modelRouter.isSlotConfigured('fast_extract'))) {
          await runOnboardingFallback('fast_extract');
          return;
        }
        const rawOp = request.explicitAction?.kind === 'curate_graph' ? buildGovernanceHintFromAction(request.explicitAction,
          request.extraHints.explicitGovernanceExtras, request.prompt, selectedItemId, ws0) : null;
        const complete = isCompleteExplicitGovernanceOp(rawOp);
        const explicitOperation: ExplicitGovernanceOperation | null = complete ? { ...rawOp, reason: rawOp.reason ?? (request.prompt.length > 0 ? llmPrompt : undefined) } : rawOp;
        const targetFb = request.explicitAction?.kind === 'curate_graph' ? (request.explicitAction.targetId ?? rawOp?.targetNodeId ?? rawOp?.targetEdgeId ?? selectedItemId ?? '') : '';
        const deicticRetype = !request.explicitAction && !complete ? inferDeicticNodeRetypeId(request.prompt, selectedItemId, ws0) : null;
        const rawGovPrompt = (request.prompt.length > 0 ? stripGovernanceLensContext(llmPrompt) : '') || llmPrompt;
        const isSelNode = Boolean(selectedItemId) && ((ws0.canonicalNodes ?? []).some((n) => n.id === selectedItemId) || deriveKnowledgeGraph(ws0, true).nodes.some((n) => n.id === selectedItemId));
        const isSelEdge = Boolean(selectedItemId) && !isSelNode && ws0.relations.some((r) => r.id === selectedItemId);
        let effGovPrompt = rawGovPrompt;
        const enDeicticHead = `^((?:(?:please\\s{1,4})?(?:(?:can|could|would|will|may)\\s{1,4}you\\s{1,4})?(?:please\\s{1,4})?(?:help\\s{1,4}(?:(?:me|us)\\s{1,4})?(?:to\\s{1,4})?)?)?`;
        const zhDeicticHead = `^((?:(?:请)?(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)?(?:请)?(?:帮我|替我)?\\s{0,2})?`;
        const zhNodeDeictic = `(?:它|(?:这个|那个)(?!\\s{0,2}(?:节点|实体)))`;
        const zhEdgeDeictic = `(?:它|(?:这条|那条|这个|那个)(?!\\s{0,2}(?:连线|关系|假设|张力|边|三元组)))`;
        if (rawGovPrompt.length <= 300 && isSelNode) {
          effGovPrompt = rawGovPrompt
            .replace(new RegExp(`${enDeicticHead}(?:rename|relabel|retype|reclassify|delete|remove|drop|merge|combine|unify))\\s{1,4}(?:it|that)(?=\\s{0,4}(?:[.!?。！？]{1,4}$|$)|\\s{1,4}(?:to|as|into|with|in|on|under|within|for|from|using|according|please)\\b)`, 'i'), '$1 this node')
            .replace(new RegExp(`${zhDeicticHead}(?:把|将))\\s{0,2}${zhNodeDeictic}\\s{0,2}(?:删(?:掉|除|了)|移除|剔除)`), '$1这个节点删除')
            .replace(new RegExp(`${zhDeicticHead}(?:把|将))\\s{0,2}${zhNodeDeictic}\\s{0,2}(重命名|改名|改类|修改类型|归类|合并|归并)`), '$1这个节点$2')
            .replace(new RegExp(`${zhDeicticHead})(?:删(?:掉|除|了)|移除|剔除)\\s{0,2}${zhNodeDeictic}([.!?。！？]{0,4})$`), '$1删除这个节点$2');
        } else if (rawGovPrompt.length <= 300 && isSelEdge) {
          effGovPrompt = rawGovPrompt
            .replace(new RegExp(`${enDeicticHead}(?:delete|remove|drop|dismiss|reject|promote|confirm|solidify|verify|mark|set|change))\\s{1,4}(?:it|that)(?=\\s{0,4}(?:[.!?。！？]{1,4}$|$)|\\s{1,4}(?:to|as|into|in|on|under|within|for|with|from|using|according|citing|backed|via|please)\\b)`, 'i'), '$1 this edge')
            .replace(new RegExp(`${zhDeicticHead}(?:把|将))\\s{0,2}${zhEdgeDeictic}\\s{0,2}(?:删(?:掉|除|了)|移除|剔除|忽略|驳回)`), '$1这条连线删除')
            .replace(new RegExp(`${zhDeicticHead}(?:把|将))\\s{0,2}${zhEdgeDeictic}\\s{0,2}(转为|改为|设为|标为|标记为|升格为|采信为|确认为)`), '$1这条连线$2')
            .replace(new RegExp(`${zhDeicticHead})(?:删(?:掉|除|了)|移除|剔除|忽略|驳回)\\s{0,2}${zhEdgeDeictic}([.!?。！？]{0,4})$`), '$1删除这条连线$2')
            .replace(new RegExp(`${zhDeicticHead})(采信|确认|升格)(?:一下)?\\s{0,2}(?:它|当前|选中|所选|(?:这条|这根|这段|那条|那根|那段|这个|那个)(?!\\s{0,2}(?:连线|关系|假设|张力|边|三元组)))(?:吗)?([.!?。！？]{0,4})$`), '$1$2这条连线$3');
        }
        const curatorPrompt = complete ? undefined
          : explicitOperation && request.explicitAction?.kind === 'curate_graph' ? `${effGovPrompt} [Explicit governance target: operation=${explicitOperation.operationKind}, targetId=${targetFb}]`.trim()
            : deicticRetype ? `Reclassify this node to "${deicticRetype}". ${effGovPrompt}`
              : request.prompt.length > 0 ? effGovPrompt : undefined;
        safeEmit('step_plan', { steps: ['Loading governed Stage 03 knowledge graph & ontology pool…',
          'Compiling natural-language graph governance instruction…', 'Recording researcher graph confirmations & syncing base graph…'],
          skillChain: ['graph-curator'] });
        const out = await registry.getSkill('graph-curator').run({ prompt: curatorPrompt, selectedGraphItemId: rawOp?.targetNodeId ?? rawOp?.targetEdgeId ?? selectedItemId, explicitOperation, messageId: userMsgId }, makeSkillCtx('graph-curator'));
        await emitEnrichedPatch(out.workspace);
        if (out.pageUpdate !== null) safeEmit('page_update', out.pageUpdate);
        await finalize({ stage: 'studio', text: out.replyText, actions: out.actions, pageUpdate: out.pageUpdate });
        return;
      }

      const runCoInvestigator = async (): Promise<void> => {
        const focused = ws0.slices.filter((sl) => sl.focused);
        const actions: AgentActionChip[] = [];
        if (ws0.sources.length === 0) actions.push({ id: 'act-discuss-add-source', label: isZh ? '添加研究素材' : 'Add Field Source', actionType: 'open_add_source', payload: 'modal' });
        else if (ws0.ontologyColdStart && focused.length > 0) {
          actions.push({ id: 'act-discuss-induce-lenses', label: isZh ? '归纳 3 个研究透镜' : 'Induce 3 Research Lenses', actionType: 'induce_lenses', payload: 'induce' });
          if (request.stage !== 'ontology') actions.push({ id: 'act-discuss-goto-ontology', label: isZh ? '前往 02 Ontology' : 'Open 02 Ontology', actionType: 'goto_stage', payload: 'ontology' });
        } else if (!ws0.ontologyColdStart) {
          if (request.stage === 'sources') actions.push({ id: 'act-discuss-goto-ontology', label: isZh ? '查看 02 本体透镜' : 'Open 02 Ontology', actionType: 'goto_stage', payload: 'ontology' });
          if (request.stage !== 'studio' && graphNodeCount > 0) actions.push({ id: 'act-discuss-goto-studio',
            label: isZh ? '查看 03 知识图谱' : 'Open 03 Graph', actionType: 'goto_stage', payload: 'studio' });
        }
        const hasDeep = await modelRouter.isSlotConfigured('deep_reasoning');
        const hasFast = !hasDeep && (await modelRouter.isSlotConfigured('fast_extract'));
        if ((hasDeep || hasFast) && (await tryAutonomous())) return;
        const slot: TaskModelSlot | null = hasDeep ? 'deep_reasoning' : hasFast ? 'fast_extract' : null;
        if (!slot) {
          const title = ws0.projectTitle ?? ws0.caseDossierTitle;
          const text = isZh
            ? (ws0.ontologyColdStart
              ? `当然可以讨论研究方案！当前课题《${title}》已载入 ${ws0.sources.length} 份素材、共 ${ws0.slices.length} 条切片（当前聚焦 ${focused.length} 条）。配置推理模型槽位后，我可以结合切片内容与你深入推敲研究问题、跨文献对比与本体透镜设计；你也可以在准备好后直接归纳研究透镜。`
              : `当然可以讨论方案！当前课题《${title}》包含 ${ws0.sources.length} 份素材、${focused.length}/${ws0.slices.length} 条聚焦切片，以及 ${ws0.entityTypes.length} 类实体与 ${ws0.relationTypes.length} 类关系。配置模型后我可以结合证据与你展开多轮方法论与本体方案讨论。`)
            : (ws0.ontologyColdStart
              ? `We can discuss your research plan anytime. This workspace currently holds ${ws0.sources.length} sources and ${focused.length}/${ws0.slices.length} focused slices. Configure a reasoning model slot for multi-turn methodological brainstorming, or induce research lenses when your focused slices are ready.`
              : `We can discuss research plans, compare lenses, or refine entity and relation types together. Configure a reasoning model slot for open-ended methodological discussion, or ask me to switch/compare lenses anytime.`);
          actions.push({ id: 'act-discuss-model-setup', label: isZh ? '配置模型槽位' : 'Configure Model Slots', actionType: 'open_model_setup', payload: 'card' });
          await finalize({ stage: request.stage, text, actions });
          return;
        }
        safeEmit('step_plan', { steps: isZh ? ['读取当前课题文献与证据切片上下文…', '结合方法论与本体视角推演研究方案建议…'] : ['Reading current project sources, slices & ontology state…',
          'Synthesizing Co-Investigator methodological & research plan response…'], skillChain: ['co-investigator'] });
        emitStepProgress(isZh ? '结合当前证据切片组织研究方案讨论…' : 'Synthesizing Co-Investigator research plan discussion…', 'co-investigator');
        const srcMap = new Map(ws0.sources.map((s) => [s.id, s]));
        const stats = { table: 0, formula: 0, figure: 0, prose: 0 };
        for (const sl of ws0.slices) {
          if (sl.anchorKind === 'table' || sl.structuredPayload?.markdownTable) stats.table++;
          else if (sl.anchorKind === 'formula' || sl.structuredPayload?.latex) stats.formula++;
          else if (sl.anchorKind === 'figure' || sl.structuredPayload?.figureCaption) stats.figure++;
          else stats.prose++;
        }
        const pool = focused.length ? focused : ws0.slices;
        const buckets = new Map<string, typeof pool>();
        for (const sl of pool) {
          const a = buckets.get(sl.sourceId) ?? [];
          a.push(sl);
          buckets.set(sl.sourceId, a);
        }
        const sampled: typeof pool = [];
        for (let r = 0; sampled.length < 18; r++) {
          let added = false;
          for (const b of buckets.values()) {
            if (r < b.length && sampled.length < 18) {
              sampled.push(b[r]!);
              added = true;
            }
          }
          if (!added) break;
        }
        const generated = await modelRouter.generateStructured({
          slot, schemaName: 'co_investigator_discussion', outputSchema: CO_INVESTIGATOR_DISCUSSION_SCHEMA,
          systemInstruction: [
            'You are FieldNotes Sidekick acting in **Read-Only Co-Investigator & Methodological Advisor** mode.',
            'Discuss research plans, compare uploaded sources, brainstorm analytical frameworks, propose ontology schemas, and explain capabilities across 01 Curate, 02 Ontology, and 03 Graph without altering workspace state.',
            'Reply in the SAME language as the researcher, ground concretely in the provided sources/slices (~150-320 words), end with 1-2 concrete next-step options, and NEVER claim mutations.',
          ].join('\n'),
          userPrompt: [
            `Project Title: ${ws0.projectTitle ?? ws0.caseDossierTitle}`,
            `Active Stage: ${request.stage === 'sources' ? '01 Curate' : request.stage === 'ontology' ? '02 Ontology' : request.stage === 'synthesis' ? '04 Synthesis' : '03 Graph'}`,
            `Sources (${ws0.sources.length}):`, ...(ws0.sources.length ? ws0.sources.map((s) => `- [${s.id}] "${s.title}" (${s.modality}${s.meta ? ` · ${s.meta}` : ''}) — ${sliceWellFormedUtf16(s.summary || '', 220)}`) : ['- (No sources uploaded yet)']),
            `Curated Slices: ${focused.length} focused / ${ws0.slices.length} total (prose=${stats.prose}, tables=${stats.table}, formulas=${stats.formula}, figures=${stats.figure})`,
            ...(sampled.length ? ['Representative Evidence Slices:', ...sampled.map((sl) => `- [${sl.id} | ${(sl.anchorKind ?? 'SECTION').toUpperCase()} | ${sliceWellFormedUtf16(srcMap.get(sl.sourceId)?.title ?? sl.sourceId, 48)} | ${sl.locator}]: ${sl.headline} — ${sliceWellFormedUtf16(sl.rawQuote || sl.summary, 200)}`)] : []),
            `Ontology State: ${ws0.ontologyColdStart ? 'Cold-start' : `${(ws0.lenses ?? []).length} lenses (${(ws0.lenses ?? []).map((l) => l.name).join(', ')}); ${ws0.entityTypes.length} entity types; ${ws0.relationTypes.length} relation types; ${graphNodeCount} graph nodes`}`,
            ...ws0.agentMessages.slice(-6).map((m) => `- [${m.role === 'user' ? 'Researcher' : 'Sidekick'}]: ${sliceWellFormedUtf16(m.text, 280)}`),
            `Researcher Message: ${llmPrompt}`,
          ].join('\n'),
        });
        await finalize({ stage: request.stage, text: generated.data.replyText.trim(), actions: actions.length ? actions : null });
      };

      if (!request.explicitAction && (request.stage === 'studio' || request.stage === 'synthesis') && isStudioPlanDiscussionOverride(promptHead)) {
        await runCoInvestigator();
        return;
      }

      // 10. Epistemic audit
      const targetsGraph = /\b(?:knowledge\s+graph|subgraph|graph)\b|图谱/i.test(promptHead);
      const shouldAudit = request.explicitAction?.kind === 'run_epistemic_audit' || (!request.explicitAction && (
        (request.stage === 'studio' && (!allowNlWrites || !isExplicitCurateScoperPrompt(promptHead))) ||
        ((request.stage === 'ontology' || request.stage === 'synthesis') && (isEpistemicAuditPrompt(promptHead)
          || isDiagnosticOrInterrogativeGraphPrompt(promptHead)) && (!allowNlWrites || !isExplicitCurateScoperPrompt(promptHead))) ||
        (request.stage === 'sources' && graphNodeCount > 0 && isEpistemicAuditPrompt(promptHead) && (targetsGraph
          || (!isCurationScoperPrompt(promptHead) && (!allowNlWrites || !isExplicitCurateScoperPrompt(promptHead)))))
      ));
      if (shouldAudit) {
        if (!(await requireSlot('deep_reasoning'))) return;
        safeEmit('step_plan', { steps: ['Loading governed base graph, slices & staged field presets…',
          'Auditing cross-source contradictions, causal hypotheses & field blind spots…', 'Validating inferred leads against schema bounds & researcher confirmations…'],
          skillChain: ['epistemic-auditor'] });
        const out = await registry.getSkill('epistemic-auditor').run({
          prompt: llmPrompt, focusItemId: selectedItemId, messageId: userMsgId,
          readOnly: !allowNlWrites || (request.explicitAction?.kind !== 'run_epistemic_audit' && !requestsGraphAudit(promptHead)),
        }, makeSkillCtx('epistemic-auditor'));
        await emitEnrichedPatch(out.workspace);
        safeEmit('page_update', out.pageUpdate);
        await finalize({ stage: out.pageUpdate.stage, text: out.replyText, actions: out.actions, pageUpdate: out.pageUpdate });
        return;
      }

      if ((request.stage === 'ontology' || request.stage === 'synthesis') && (!allowNlWrites || !isCurationScoperPrompt(promptHead))) {
        await runCoInvestigator();
        return;
      }
      if (request.stage === 'sources' && !request.explicitAction && (turnPolicy.reason === 'negated_directive' || turnPolicy.reason === 'conditional_or_deferred' || turnPolicy.reason === 'report_explanation' || (!isPureRestoreAllPrompt(request.prompt)
        && !isExplicitCurateScoperPrompt(promptHead) && isCoInvestigatorDiscussionPrompt(promptHead)))) {
        await runCoInvestigator();
        return;
      }

      // 11. Stage 01 curation scoping
      const isRestoreAll = isPureRestoreAllPrompt(request.prompt);
      if (!isRestoreAll && !(await requireSlot('fast_extract'))) return;
      safeEmit('step_plan', { steps: isRestoreAll ? ['Restoring all Stage 01 sources and slices into active scope…'] : ['Compiling natural-language Stage 01 curation scope…',
        'Executing hybrid multi-dimensional + pgvector cosine slice search…'], skillChain: ['curation-scoper'] });
      const scoperOut = await registry.getSkill('curation-scoper').run(isRestoreAll ? { prompt: null,
        explicitFilters: { mode: 'reset_all' }, persistMessage: false } : { prompt: llmPrompt, persistMessage: false },
        makeSkillCtx('curation-scoper'));
      let rawWs = scoperOut.workspace;
      if (request.stage !== 'sources' || rawWs.stage !== 'sources') {
        await db.update(schema.projects).set({ activeStage: 'sources' }).where(eq(schema.projects.id, projectId));
        rawWs = { ...rawWs, stage: 'sources' };
      }
      safeEmit('state_patch', { workspace: await enrichWorkspaceNonSeedSlices(db, rawWs) });
      safeEmit('page_update', scoperOut.pageUpdate);
      await finalize({ stage: scoperOut.pageUpdate.stage, text: scoperOut.assistantMessage.text, actions: scoperOut.assistantMessage.actions ?? null, pageUpdate: scoperOut.pageUpdate });
    } catch (err: unknown) {
      if (signal?.aborted) return;
      if (err instanceof ModelNotConfiguredError) {
        await runOnboardingFallback(err.slot);
        return;
      }
      if (err instanceof CurateFirstGateError) {
        await handleCurateFirstBlocked(err);
        return;
      }
      if (err instanceof OntologyValidationError) {
        await finalize({ stage: 'ontology', text: err.message });
        return;
      }
      if (err instanceof LensNotFoundError) {
        await finalize({ stage: request.stage, text: err.message });
        return;
      }
      const errMessage = scrubSafeErrorMessage(err instanceof Error ? err.message : undefined, 'An unexpected error occurred during Sidekick execution.');
      const errCode = isPlainObject(err) && typeof err.code === 'string' ? err.code : 'SIDEKICK_EXECUTION_ERROR';
      let modelStatus: ModelOnboardingStatus | undefined;
      try {
        modelStatus = await modelRouter.getOnboardingStatus();
      } catch {
        modelStatus = undefined;
      }
      safeEmit('error', { code: errCode, message: errMessage, ...(modelStatus ? { modelStatus } : {}) });
    }
  }

  async function runStream(params: RunSidekickStreamParams): Promise<void> {
    const { projectId, signal } = params;
    const prevTail = projectTurnQueues.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const nextTail = prevTail.then(() => gate, () => gate);
    projectTurnQueues.set(projectId, nextTail);
    void nextTail.finally(() => {
      if (projectTurnQueues.get(projectId) === nextTail) projectTurnQueues.delete(projectId);
    });
    try {
      if (signal?.aborted) return;
      await waitForTurnOrAbort(prevTail, signal);
      if (signal?.aborted) return;
      await executeSerializedTurn(params);
    } finally { release(); }
  }

  return { validateRequest, runStream };
}

export type { SidekickStreamRequest };
