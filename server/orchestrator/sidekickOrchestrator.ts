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
import {
  ingestCase04Preset,
  LensNotFoundError,
  ProjectNotFoundError,
  switchProjectLens,
} from '../db/workspaceHydrator';
import {
  enrichWorkspaceNonSeedSlices,
  HttpRequestError,
  hydrateEnrichedWorkspace,
} from '../routes/projects';
import type { ExplicitGovernanceOperation } from '../skills/graph-curator/schema';
import { isModelOnboardingIntent } from '../skills/model-onboarding/schema';
import {
  CurateFirstGateError,
  OntologyValidationError,
} from '../skills/ontology-architect/handler';
import type { ExplicitEvolutionHint } from '../skills/ontology-architect/schema';
import {
  defaultSkillRegistry,
  type SkillRegistry,
} from '../skills/registry';
import {
  ModelNotConfiguredError,
  type ModelRouterInterface,
  type SkillExecutionContext,
} from '../skills/types';
import type { BlobStorageAdapter } from '../storage/blobStorage';
import {
  createStreamingSurfaceSanitizer,
  sanitizeArtifactSurface,
  sanitizeResearcherSurfaceText,
  sanitizeWorkspaceSurface,
} from '../harness/surfaceSanitizer';
import {
  detectStage03KgBuildIntent,
  runAutonomousAgentTurn,
} from './agentHarness';
import {
  classifyTurnWritePolicy,
  detectStage03GovernanceAdjudicationIntent,
  detectStage04SynthesisIntent,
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
  if (!/[\uD800-\uDFFF]/.test(input)) {
    return input;
  }
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < input.length) {
        const next = input.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += input.slice(i, i + 2);
          i += 1;
          continue;
        }
      }
      out += '\uFFFD';
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += input[i]!;
    }
  }
  return out;
}

export function sliceWellFormedUtf16(input: string, maxUnits: number): string {
  const wellFormed = sanitizeWellFormedUtf16(input);
  if (maxUnits <= 0) {
    return '';
  }
  if (wellFormed.length <= maxUnits) {
    return wellFormed;
  }
  let cut = wellFormed.slice(0, maxUnits);
  const lastCode = cut.charCodeAt(cut.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut = cut.slice(0, -1);
  }
  return cut;
}

export function formatSafePrimitive(value: unknown): string {
  if (typeof value === 'string') {
    return sliceWellFormedUtf16(value, 120);
  }
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint' ||
    value === null ||
    value === undefined
  ) {
    return String(value);
  }
  if (Array.isArray(value)) {
    return '[invalid array]';
  }
  return '[invalid non-primitive]';
}

export function containsNullByte(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.includes('\0');
  }
  if (Array.isArray(value)) {
    return value.some(containsNullByte);
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    !Buffer.isBuffer(value) &&
    !(value instanceof Uint8Array)
  ) {
    for (const [k, v] of Object.entries(value)) {
      if (k.includes('\0') || containsNullByte(v)) {
        return true;
      }
    }
  }
  return false;
}

export function scrubSafeErrorMessage(
  rawMessage: unknown,
  fallback: string,
): string {
  const safeStr = typeof rawMessage === 'string' ? rawMessage : '';
  const trimmed = sanitizeWellFormedUtf16(safeStr.trim());
  if (!trimmed) {
    return fallback;
  }
  const failedQueryMatch = trimmed.match(/\bFailed query:/i);
  if (failedQueryMatch && failedQueryMatch.index !== undefined) {
    if (failedQueryMatch.index === 0) {
      return fallback;
    }
    const scrubbed = trimmed.slice(0, failedQueryMatch.index).trim();
    return scrubbed || fallback;
  }
  return trimmed;
}

export type SidekickSseEmitter = <K extends SidekickSseEventName>(
  event: K,
  data: SidekickSseEventMap[K],
) => void;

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
  skillRegistry?: SkillRegistry;
}

export interface RunSidekickStreamParams {
  projectId: string;
  request: ParsedSidekickStreamInput;
  emit: SidekickSseEmitter;
  signal?: AbortSignal;
}

export interface SidekickOrchestrator {
  validateRequest(
    projectId: string,
    rawBody: unknown,
  ): Promise<ParsedSidekickStreamInput>;
  runStream(params: RunSidekickStreamParams): Promise<void>;
}

const MAX_PERSISTED_PROMPT_CHARS = 65_536;
const MAX_LLM_PROMPT_CHARS = 12_000;
const MAX_CLASSIFIER_HEAD_CHARS = 1_000;

function sliceClassifierHead(
  prompt: string,
  maxUnits = MAX_CLASSIFIER_HEAD_CHARS,
): string {
  const trimmed = prompt.trim();
  if (!trimmed) return '';
  if (trimmed.length <= maxUnits) {
    return trimmed;
  }
  const window = trimmed.slice(0, maxUnits + 1);
  return sliceWellFormedUtf16(window, maxUnits);
}

const VALID_ENTITY_COLORS: ReadonlySet<EntityColorKey> = new Set([
  'teal',
  'lapis',
  'amber',
  'crimson',
  'plum',
  'forest',
]);

const VALID_DELIVERABLE_KINDS: ReadonlySet<DeliverableKind> = new Set([
  'framework',
  'design',
  'contradictions',
  'timeline',
  'custom',
]);

const VALID_OVERRIDE_KINDS: ReadonlySet<UserGraphOverrideKind> = new Set([
  'merge_node',
  'rename_node',
  'retype_node',
  'delete_node',
  'delete_edge',
  'set_edge_nature',
  'add_edge',
]);

const KNOWN_CASE04_PRESET_IDS: ReadonlySet<string> = new Set([
  'PRESET-IMG-RELAY',
  'PRESET-PDF-SENSOR',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireOptionalString(
  value: unknown,
  fieldPath: string,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new SidekickValidationError(
      `Field "${fieldPath}" must be a string, got ${formatSafePrimitive(value)}.`,
    );
  }
  return sanitizeWellFormedUtf16(value);
}

function requireNullableString(
  value: unknown,
  fieldPath: string,
): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new SidekickValidationError(
      `Field "${fieldPath}" must be a string or null, got ${formatSafePrimitive(value)}.`,
    );
  }
  return sanitizeWellFormedUtf16(value);
}

function requireOptionalNonEmptyString(
  value: unknown,
  fieldPath: string,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new SidekickValidationError(
      `Field "${fieldPath}" must be a string, got ${formatSafePrimitive(value)}.`,
    );
  }
  const trimmed = sanitizeWellFormedUtf16(value).trim();
  if (trimmed.length === 0) {
    throw new SidekickValidationError(
      `Field "${fieldPath}" must not be empty when provided.`,
    );
  }
  return trimmed;
}

function requireNullableNonEmptyString(
  value: unknown,
  fieldPath: string,
): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new SidekickValidationError(
      `Field "${fieldPath}" must be a string or null, got ${formatSafePrimitive(value)}.`,
    );
  }
  const trimmed = sanitizeWellFormedUtf16(value).trim();
  if (trimmed.length === 0) {
    throw new SidekickValidationError(
      `Field "${fieldPath}" must not be empty when provided.`,
    );
  }
  return trimmed;
}

function requireOptionalStringArray(
  value: unknown,
  fieldPath: string,
): string[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (
    !Array.isArray(value) ||
    !value.every((item): item is string => typeof item === 'string')
  ) {
    throw new SidekickValidationError(
      `Field "${fieldPath}" must be an array of strings.`,
    );
  }
  return value.map((item) => sanitizeWellFormedUtf16(item));
}

function requireOptionalBoolean(
  value: unknown,
  fieldPath: string,
): boolean | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    throw new SidekickValidationError(
      `Field "${fieldPath}" must be a boolean, got ${formatSafePrimitive(value)}.`,
    );
  }
  return value;
}

function requireOptionalEntityColor(
  value: unknown,
  fieldPath: string,
): EntityColorKey | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (
    typeof value !== 'string' ||
    !VALID_ENTITY_COLORS.has(value as EntityColorKey)
  ) {
    throw new SidekickValidationError(
      `Field "${fieldPath}" must be one of teal, lapis, amber, crimson, plum, or forest, got ${formatSafePrimitive(value)}.`,
    );
  }
  return value as EntityColorKey;
}

function requireOptionalEdgeNature(
  value: unknown,
  fieldPath: string,
): EdgeNature | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (value !== 'observed' && value !== 'tension' && value !== 'hypothesis') {
    throw new SidekickValidationError(
      `Field "${fieldPath}" must be "observed", "tension", or "hypothesis", got ${formatSafePrimitive(value)}.`,
    );
  }
  return value;
}

function requireNullableNonNegativeInt(
  value: unknown,
  fieldPath: string,
): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new SidekickValidationError(
      `Field "${fieldPath}" must be a non-negative integer or null, got ${formatSafePrimitive(value)}.`,
    );
  }
  return value;
}

function formatHHMM(date = new Date()): string {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function normalizeStageInput(raw: unknown): StageId {
  if (raw === undefined || raw === null || raw === '') {
    return 'sources';
  }
  if (raw === 'sources' || raw === 'ontology' || raw === 'studio' || raw === 'synthesis') {
    return raw;
  }
  if (raw === 'graph') {
    return 'studio';
  }
  if (raw === 'report') {
    return 'synthesis';
  }
  throw new SidekickValidationError(
    `Invalid stage "${formatSafePrimitive(raw)}". Expected "sources", "ontology", "studio", or "synthesis".`,
  );
}

function parseExplicitAction(
  raw: unknown,
): {
  action?: SidekickExplicitAction;
  extraHints: ParsedSidekickStreamInput['extraHints'];
} {
  if (raw === undefined || raw === null) {
    return { extraHints: {} };
  }
  if (!isPlainObject(raw) || typeof raw.kind !== 'string') {
    throw new SidekickValidationError(
      'Field "explicitAction" must be an object with a string "kind".',
    );
  }

  const kind = raw.kind;
  const extraHints: ParsedSidekickStreamInput['extraHints'] = {};

  switch (kind) {
    case 'open_model_setup':
      return { action: { kind: 'open_model_setup' }, extraHints };

    case 'induce_lenses':
      return { action: { kind: 'induce_lenses' }, extraHints };

    case 'evolve_ontology': {
      const color = requireOptionalEntityColor(
        raw.color,
        'explicitAction.color',
      );
      extraHints.explicitEvolutionExtras = {
        examples: requireNullableString(
          raw.examples,
          'explicitAction.examples',
        ),
        relationLabel: requireNullableString(
          raw.relationLabel,
          'explicitAction.relationLabel',
        ),
        isSymmetric: requireOptionalBoolean(
          raw.isSymmetric,
          'explicitAction.isSymmetric',
        ),
      };
      return {
        action: {
          kind: 'evolve_ontology',
          entityName: requireOptionalString(
            raw.entityName,
            'explicitAction.entityName',
          ),
          color,
          description: requireOptionalString(
            raw.description,
            'explicitAction.description',
          ),
          relationName: requireOptionalString(
            raw.relationName,
            'explicitAction.relationName',
          ),
          fromTypeId: requireOptionalString(
            raw.fromTypeId,
            'explicitAction.fromTypeId',
          ),
          toTypeId: requireOptionalString(
            raw.toTypeId,
            'explicitAction.toTypeId',
          ),
        },
        extraHints,
      };
    }

    case 'run_epistemic_audit':
      return { action: { kind: 'run_epistemic_audit' }, extraHints };

    case 'curate_graph': {
      const operationField = requireOptionalString(
        raw.operation,
        'explicitAction.operation',
      );
      const operationKindField = requireOptionalString(
        raw.operationKind,
        'explicitAction.operationKind',
      );
      const opRaw = operationField ?? operationKindField;
      let operation: UserGraphOverrideKind | undefined;
      if (opRaw === 'merge_nodes') {
        operation = 'merge_node';
      } else if (
        opRaw &&
        VALID_OVERRIDE_KINDS.has(opRaw as UserGraphOverrideKind)
      ) {
        operation = opRaw as UserGraphOverrideKind;
      } else if (opRaw !== undefined) {
        throw new SidekickValidationError(
          `Unsupported curate_graph operation "${formatSafePrimitive(opRaw)}".`,
        );
      }

      const targetId = requireOptionalNonEmptyString(
        raw.targetId,
        'explicitAction.targetId',
      );
      const edgeNature = requireOptionalEdgeNature(
        raw.edgeNature,
        'explicitAction.edgeNature',
      );

      extraHints.explicitGovernanceExtras = {
        targetNodeId: requireNullableNonEmptyString(
          raw.targetNodeId,
          'explicitAction.targetNodeId',
        ),
        absorbedNodeIds: requireOptionalStringArray(
          raw.absorbedNodeIds,
          'explicitAction.absorbedNodeIds',
        ),
        mergedIntoNodeId: requireNullableString(
          raw.mergedIntoNodeId,
          'explicitAction.mergedIntoNodeId',
        ),
        newName: requireNullableString(raw.newName, 'explicitAction.newName'),
        newEntityTypeId: requireNullableString(
          raw.newEntityTypeId,
          'explicitAction.newEntityTypeId',
        ),
        targetEdgeId: requireNullableNonEmptyString(
          raw.targetEdgeId,
          'explicitAction.targetEdgeId',
        ),
        fromNodeId: requireNullableString(
          raw.fromNodeId,
          'explicitAction.fromNodeId',
        ),
        toNodeId: requireNullableString(raw.toNodeId, 'explicitAction.toNodeId'),
        relationTypeId: requireNullableString(
          raw.relationTypeId,
          'explicitAction.relationTypeId',
        ),
        edgeNature,
        evidenceNote: requireNullableString(
          raw.evidenceNote,
          'explicitAction.evidenceNote',
        ),
        judgmentReason: requireNullableString(
          raw.judgmentReason,
          'explicitAction.judgmentReason',
        ),
        sliceIds: requireOptionalStringArray(
          raw.sliceIds,
          'explicitAction.sliceIds',
        ),
        reason: requireNullableString(raw.reason, 'explicitAction.reason'),
      };

      return {
        action: {
          kind: 'curate_graph',
          operation,
          targetId,
        },
        extraHints,
      };
    }

    case 'synthesize_artifact': {
      const artifactKindRaw =
        requireOptionalString(
          raw.artifactKind,
          'explicitAction.artifactKind',
        ) ?? 'framework';
      if (!VALID_DELIVERABLE_KINDS.has(artifactKindRaw as DeliverableKind)) {
        throw new SidekickValidationError(
          `Invalid deliverable artifactKind "${formatSafePrimitive(artifactKindRaw)}".`,
        );
      }
      const targetSectionIndex = requireNullableNonNegativeInt(
        raw.targetSectionIndex,
        'explicitAction.targetSectionIndex',
      );
      const parentArtifactId =
        requireNullableString(
          raw.parentArtifactId,
          'explicitAction.parentArtifactId',
        ) ?? null;

      extraHints.rewriteInstruction = requireOptionalString(
        raw.rewriteInstruction,
        'explicitAction.rewriteInstruction',
      );
      extraHints.sectionId = requireOptionalString(
        raw.sectionId,
        'explicitAction.sectionId',
      );
      extraHints.targetSectionHeading = requireOptionalString(
        raw.targetSectionHeading,
        'explicitAction.targetSectionHeading',
      );
      extraHints.targetArtifactId = requireOptionalString(
        raw.targetArtifactId,
        'explicitAction.targetArtifactId',
      );

      return {
        action: {
          kind: 'synthesize_artifact',
          artifactKind: artifactKindRaw as DeliverableKind,
          parentArtifactId,
          targetSectionIndex,
        },
        extraHints,
      };
    }

    case 'ingest_preset': {
      const presetId = requireOptionalString(
        raw.presetId,
        'explicitAction.presetId',
      )?.trim();
      if (!presetId) {
        throw new SidekickValidationError(
          'ingest_preset explicitAction requires a non-empty "presetId".',
          'UNKNOWN_PRESET',
          400,
        );
      }
      if (!KNOWN_CASE04_PRESET_IDS.has(presetId)) {
        throw new SidekickValidationError(
          `Unknown Case #04 preset ID: "${formatSafePrimitive(presetId)}".`,
          'UNKNOWN_PRESET',
          400,
        );
      }
      return {
        action: {
          kind: 'ingest_preset',
          presetId,
        },
        extraHints,
      };
    }

    default:
      throw new SidekickValidationError(
        `Unsupported explicitAction kind "${formatSafePrimitive(kind)}".`,
      );
  }
}

function defaultDisplayPromptForAction(action?: SidekickExplicitAction): string {
  if (!action) return 'Ask Sidekick';
  switch (action.kind) {
    case 'open_model_setup':
      return 'Configure 4-slot models';
    case 'induce_lenses':
      return 'Induce research lenses from focused slices';
    case 'evolve_ontology':
      return action.entityName
        ? `Add custom dimension "${action.entityName}"`
        : action.relationName
          ? `Add custom relation "${action.relationName}"`
          : 'Evolve ontology schema';
    case 'run_epistemic_audit':
      return 'Run epistemic audit on knowledge graph';
    case 'curate_graph':
      return action.operation
        ? `Curate graph (${action.operation})`
        : 'Curate knowledge graph';
    case 'synthesize_artifact':
      return action.targetSectionIndex !== null &&
        action.targetSectionIndex !== undefined
        ? `Rewrite section ${action.targetSectionIndex + 1} of ${action.artifactKind} deliverable`
        : `Draft ${action.artifactKind} deliverable`;
    case 'ingest_preset':
      return `Ingest field preset ${action.presetId}`;
  }
}

function clampPromptForLlm(prompt: string): string {
  const wellFormed = sanitizeWellFormedUtf16(prompt);
  if (wellFormed.length <= MAX_LLM_PROMPT_CHARS) {
    return wellFormed;
  }
  const head = sliceWellFormedUtf16(wellFormed, MAX_LLM_PROMPT_CHARS);
  return `${head}\n…[truncated ${
    wellFormed.length - head.length
  } additional characters]`;
}

function isPureRestoreAllPrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 140) return false;
  return /^(?:restore\s+all(?:\s+slices)?(?:\s+in\s+curate)?|reset\s+(?:all\s+)?(?:curate\s+)?filters?|show\s+all(?:\s+slices)?|clear\s+(?:all\s+)?filters?|include\s+all\s+slices|恢复全部(?:切片)?|重置(?:全部)?(?:筛选|过滤)|显示全部(?:切片)?)\s*[.!?。！？]*$/i.test(
    trimmed,
  );
}

const PRESET_INGEST_VERB_RE =
  /\b(?:add|ingest|import|include(?!\s{1,4}only)|pull\s{1,4}in|bring\s{1,4}in|load|activate)\b|添加|导入|加入|补采|引入|加载/i;
const PRESET_RELAY_ID_RE = /\bPRESET-IMG-RELAY\b/i;
const PRESET_RELAY_SUBJECT_RE = /\b(?:R-?04|relay)\b|继电器/i;
const PRESET_RELAY_MEDIA_RE =
  /\b(?:photo|image|picture|inspection)\b|照片|图片|巡检照|图像/i;
const PRESET_SENSOR_ID_RE = /\bPRESET-PDF-SENSOR\b/i;
const PRESET_SENSOR_TARGET_RE =
  /\b(?:footfall|pedestrian(?:\s{1,4}(?:counter|sensor|report|log|data))?|sensor(?:\s{1,4}(?:report|log|pdf|data|summary))?)\b|人流传感器|客流传感器|人流统计|传感器报告|传感器/i;
const PRESET_SENSOR_STRICT_CMD_TARGET_RE =
  /\b(?:footfall|pedestrian(?:\s{1,4}(?:counter|sensor|report|log|data))?|sensor\s{1,4}(?:report|log|pdf|data|summary))\b|人流传感器|客流传感器|人流统计|传感器报告/i;

function isCorePresetIngestPrompt(head: string): boolean {
  if (!head || head.length > 500) return false;
  if (
    /\b(?:filter|focus|scope|narrow|exclude|remove|drop|delete|slices?|entity\s{1,4}types?|relation\s{1,4}types?|dimensions?)\b|筛选|聚焦|过滤|切片|排除|移除|剔除|实体类型|关系类型|维度/i.test(
      head,
    )
  ) {
    return false;
  }
  const trimmed = head.trim();
  if (/^PRESET-(?:IMG-RELAY|PDF-SENSOR)$/i.test(trimmed)) {
    return true;
  }
  if (!PRESET_INGEST_VERB_RE.test(trimmed)) {
    return false;
  }
  const matchesRelay =
    PRESET_RELAY_ID_RE.test(trimmed) ||
    (PRESET_RELAY_SUBJECT_RE.test(trimmed) &&
      PRESET_RELAY_MEDIA_RE.test(trimmed));
  const matchesSensor =
    PRESET_SENSOR_ID_RE.test(trimmed) ||
    PRESET_SENSOR_STRICT_CMD_TARGET_RE.test(trimmed);
  return matchesRelay || matchesSensor;
}

function matchCase04PresetPrompt(
  prompt: string,
  stagedPresetIds: ReadonlySet<string>,
): string | null {
  if (stagedPresetIds.size === 0) return null;
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 500) return null;

  if (
    isDiagnosticOrInterrogativeGraphPrompt(trimmed) ||
    isExplicitCurateScoperPrompt(trimmed) ||
    /\b(?:filter|focus|scope|narrow|exclude|remove|drop|delete|slices?)\b|筛选|聚焦|过滤|切片|排除|移除|剔除/i.test(
      trimmed,
    ) ||
    detectDeliverableIntent(trimmed, undefined) !== null
  ) {
    return null;
  }

  if (
    stagedPresetIds.has('PRESET-IMG-RELAY') &&
    (/^PRESET-IMG-RELAY$/i.test(trimmed) ||
      (PRESET_INGEST_VERB_RE.test(trimmed) &&
        (PRESET_RELAY_ID_RE.test(trimmed) ||
          (PRESET_RELAY_SUBJECT_RE.test(trimmed) &&
            PRESET_RELAY_MEDIA_RE.test(trimmed)))))
  ) {
    return 'PRESET-IMG-RELAY';
  }
  if (
    stagedPresetIds.has('PRESET-PDF-SENSOR') &&
    (/^PRESET-PDF-SENSOR$/i.test(trimmed) ||
      (PRESET_INGEST_VERB_RE.test(trimmed) &&
        (PRESET_SENSOR_ID_RE.test(trimmed) ||
          PRESET_SENSOR_TARGET_RE.test(trimmed))))
  ) {
    return 'PRESET-PDF-SENSOR';
  }
  return null;
}

function isLensComparisonPrompt(
  prompt: string,
  lenses: ReadonlyArray<OntologyLensConfig>,
): boolean {
  if (lenses.length < 2) return false;
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 500) return false;
  // R17 (C1-R16-F3): a prepositional lens SCOPE (`under the Audit lens`, `（在当前视角下）`) is not a lens being compared
  const scopeStripped = stripGovernanceLensContext(trimmed);
  return (
    /\bcompare\b[^\n]{0,80}\blens(?:es)?\b|\bdifference(?:s)?\s+between\b[^\n]{0,80}\blens(?:es)?\b|\bvs\.?\b[^\n]{0,80}\blens(?:es)?\b|(?:对比|比较)[^\n]{0,80}(?:透镜|视角)/i.test(
      scopeStripped,
    ) && !/\b(?:induce|generate|create|add)\b|归纳|生成|新增|添加/i.test(trimmed)
  );
}

const LENS_LOOKUP_SUFFIXES = [
  ' lenses',
  ' lens',
  ' 透镜',
  ' 视角',
  '透镜',
  '视角',
] as const;

const LENS_WRAP_QUOTES = new Set([
  '"',
  "'",
  '`',
  '\u201c',
  '\u201d',
  '\u2018',
  '\u2019',
  '\u300c',
  '\u300d',
  '\u300e',
  '\u300f',
  '\u300a',
  '\u300b',
]);

function stripSurroundingLensQuotes(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && LENS_WRAP_QUOTES.has(s[start]!)) {
    start++;
  }
  while (end > start && LENS_WRAP_QUOTES.has(s[end - 1]!)) {
    end--;
  }
  return start === 0 && end === s.length ? s : s.slice(start, end).trim();
}

function normalizeLensLookupToken(raw: string): string {
  let token = stripSurroundingLensQuotes(sliceWellFormedUtf16(raw.trim(), 160))
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .replace(/^(?:the|our|a|an)\s{1,4}/, '')
    .trim();
  for (const suffix of LENS_LOOKUP_SUFFIXES) {
    if (token.endsWith(suffix) && token.length > suffix.length) {
      token = stripSurroundingLensQuotes(
        token.slice(0, -suffix.length).trim(),
      )
        .replace(/^(?:the|our|a|an)\s{1,4}/, '')
        .trim();
      break;
    }
  }
  return token;
}

function isAsciiWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57)
  );
}

const GENERIC_LENS_STOPWORDS = new Set([
  'lens',
  'lenses',
  '透镜',
  '视角',
  'the',
  'view',
  'switch',
  'change',
  'set',
  'from',
  'into',
  'as',
  'activate',
  'apply',
  'select',
  'use',
  'project',
  'current',
  'active',
  'existing',
  '切换',
  '启用',
  '使用',
  '应用',
  '切到',
  '切至',
  '换到',
  '换至',
  '换成',
  '改为',
  '改成',
  '设为',
  '设成',
  '选择',
  '当前',
  '现有',
]);

function containsLensCandidate(haystack: string, candidate: string): boolean {
  if (!candidate || GENERIC_LENS_STOPWORDS.has(candidate)) return false;
  const hasCjk = /[\u4e00-\u9fff]/.test(candidate);
  const minLen = hasCjk ? 2 : 3;
  if (candidate.length < minLen) return false;

  let pos = haystack.indexOf(candidate);
  while (pos !== -1) {
    if (hasCjk) {
      return true;
    }
    const before = pos > 0 ? haystack[pos - 1] : undefined;
    const after =
      pos + candidate.length < haystack.length
        ? haystack[pos + candidate.length]
        : undefined;
    const leftOk =
      !isAsciiWordChar(candidate[0]) || !isAsciiWordChar(before);
    const rightOk =
      !isAsciiWordChar(candidate[candidate.length - 1]) ||
      !isAsciiWordChar(after);
    if (leftOk && rightOk) {
      return true;
    }
    pos = haystack.indexOf(candidate, pos + 1);
  }
  return false;
}

function scrubNonLensAuditTerms(text: string): string {
  return text.replace(
    /\b(?:epistemic|evidence|graph|cross[-\s]?source)\s{1,4}audits?\b|认识论审计|证据审计|图谱审计/gi,
    ' ',
  );
}

function matchCase04LensAlias(
  text: string,
  lenses: ReadonlyArray<OntologyLensConfig>,
): OntologyLensConfig | null {
  const scrubbed = scrubNonLensAuditTerms(text);
  if (
    /\bsafety\b|\bperception\b|安全感知|安全与感知|安全|感知|情绪|心理/i.test(
      scrubbed,
    )
  ) {
    const found = lenses.find(
      (l) =>
        (l.slug ?? l.id) === 'safety' ||
        /\bsafety\b|\bperception\b/i.test(l.name),
    );
    if (found) return found;
  }
  if (
    /\bmaintenance\b|\baudit\b|\bchain\b|维护链|故障链|市政维护|维护|运维|检修|审计/i.test(
      scrubbed,
    )
  ) {
    const found = lenses.find(
      (l) =>
        (l.slug ?? l.id) === 'audit' ||
        /\bmaintenance\b|\baudit\b/i.test(l.name),
    );
    if (found) return found;
  }
  if (
    /socio[-\s]?technical|\bbalanced\b|社会[-\s]?技术|均衡|平衡|全貌|综合/i.test(
      scrubbed,
    )
  ) {
    const found = lenses.find(
      (l) =>
        (l.slug ?? l.id) === 'balanced' || /socio|\bbalanced\b/i.test(l.name),
    );
    if (found) return found;
  }
  return null;
}

interface ParsedPureLensSwitch {
  targetRaw: string;
  sourceRaw: string | null;
  hasExplicitLensWord: boolean;
}

const PURE_SWITCH_FORBIDDEN_AUDIT_RE =
  /\b(?:epistemic|evidence|graph|cross[-\s]?source)\s{1,4}audits?\b|认识论审计|证据审计|图谱审计/i;

const PURE_SWITCH_ALWAYS_FORBIDDEN_OBJECT_RE =
  /\b(?:slices?|sources?|filters?|curate|nodes?|entities|entity|edges?|links?|triples?|REL-\d{1,8}|TR-\d{1,8}|stages?|studio|graphs?|deliverables?|sections?|presets?|entity\s{1,4}types?|relation\s{1,4}types?|dimensions?|type\s{1,4}of)\b|切片|素材|筛选|过滤|筛选页|节点|实体|连线|三元组|图谱|本体页|交付物|预设|实体类型|关系类型|维度/i;

const PURE_SWITCH_EVOLUTION_HEAD_RE =
  /\b(?:reframe|evolve|extend|introduce)\b|新增|添加|增加|创建|定义|扩展|补充|重构|重塑/i;

const PURE_SWITCH_EN_TRAILING_TASK_RE =
  /\b(?:to|and|then)\s{1,4}(?:(?:please|now)\s{1,4})?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4}(?:please\s{1,4})?)?(?:(?:please\s{1,4})?help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?)?(?:analyze|analyse|summarize|summarise|explain|evaluate|assess|spot|find|check|confirm|verify|promote|delete|remove|merge|combine|rename|relabel|retype|reclassify|draft|write|generate|synthesize|inspect|investigate|diagnose|identify|examine|review|describe|outline|clarify|elaborate|surface|tell|see|determine|look|break|walk|talk|take|give|run|perform|conduct|infer|detect|uncover|filter|focus|scope|add|create|evolve|induce|highlight|compare|contrast|trace|validate|corroborate|cross[-\s]?check)\b|\b(?:and|then)\s{1,4}(?:(?:please|now)\s{1,4})?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4}(?:please\s{1,4})?)?(?:(?:please\s{1,4})?help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?)?(?:audit(?!\s{1,4}(?:chain\s{1,4})?lens(?:es)?\b)|change|set)\b|\b(?:and|then)\s{1,4}(?:(?:please|now)\s{1,4})?(?:is|are|was|were|does|do|did|has|have|had|can|could|would|will|may|should|what|why|how|where|which|who|when|whether)\b|\blens(?:es)?["'`\u201d\u2019\u300d\u300f\u300b]{0,4}\s{1,4}to\s{1,4}(?:(?:please|now)\s{1,4})?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4}(?:please\s{1,4})?)?(?:(?:please\s{1,4})?help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?)?(?:audit\s{1,4}(?!(?:chain(?:\s{1,4}lens(?:es)?)?|lens(?:es)?)\b|from\b|please\b|now\b|(?:in|for|within|on)\s{1,4}(?:(?:this|the|our)\s{1,4}(?:(?:current|active)\s{1,4})?|(?:current|active)\s{1,4})(?:project|workspace|study|case)\b)[a-z0-9#"'\u201c\u2018]|(?:change|set)\s{1,4}[a-z0-9#"'\u201c\u2018])/i;

const PURE_SWITCH_ZH_TRAILING_TASK_RE =
  /(?:(?:透镜|视角)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}\s{0,4}(?:[，,]\s{0,4})?(?:(?:并|并且|再|然后|同时|顺便|来|去|以|以便)\s{0,4})?|(?:并|并且|再|然后|同时|顺便|以便|(?<![未过往进出回上下本原外])(?:来|去)|(?<!可)以)\s{0,4})(?:请(?:问)?\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我|帮我们|替我们|给我|给我们)\s{0,2})?(?:进行|开展|做|完成|审计|分析|排查|评估|诊断|检查|查看|审视|观察|确认|核实|验证|核查|核对|复盘|研判|比对|对比|比较|追踪|追溯|印证|佐证|寻找|发现|识别|梳理|总结|生成|起草|撰写|整理|输出|汇总|编制|编写|制作|看看|看下|看一看|解释|说明|讲一下|讲一讲|讲讲|说一下|说一说|说说|谈一下|谈一谈|谈谈|聊一下|聊一聊|聊聊|解读|介绍|描述|概括|概述|剖析|盘点|探讨|查查|查一下|查一查|了解|告诉|合并|删除|删掉|移除|剔除|忽略|驳回|重命名|改名|改类|采信|升格|新增|归纳|筛选|过滤|聚焦|高亮)|(?:切换到|切换至|切换为|切换|切到|切至|换到|换至|换成|改为|改成|设为|设成|启用|使用)\s{0,2}[^\s，,。！？.!?视角透镜切换改设从由把将（()）]{2,16}?(?:(?:讲一下|讲一讲|讲讲|说一下|说一说|说说|谈一下|谈一谈|谈谈|聊一下|聊一聊|聊聊|看看|看下|看一看|查一下|查一查)\s{0,2}[^\s，,。！？.!?吗视角透镜（()）][^\n，,。！？.!?吗视角透镜（()）]{0,28}|(?:进行|开展|做(?:一(?:次|番|个|轮|下|点)|一下)?|完成)\s{0,2}[^\n，,。！？.!?视角透镜吗（()）]{0,18}?(?:审计|分析|排查|评估|诊断|检查|核实|验证|核查)|(?:审计|分析|排查|评估|诊断|检查|查看|(?<![已未待])确认|核实|验证|核查|解释|说明|解读|介绍|梳理|盘点|剖析|对比|比较|追踪|追溯|印证|佐证)(?:一下)?(?!\s{0,2}(?:视角|透镜|吗|切换到|切换至|切换为|切到|切至|换到|换至|换成|改为|改成|设为|设成|[（()）]))\s{0,2}[^\s，,。！？.!?视角透镜吗（()）][^\n，,。！？.!?视角透镜吗（()）]{1,28})(?![^\n，,。！？]{0,24}(?:视角|透镜)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}(?:\s{0,2}[（(][^\n）)]{1,30}[）)])?\s{0,4}(?:吗)?\s{0,4}[。！？.!?]{0,4}$)/;

const PURE_SWITCH_ZH_LOCATIVE_LENS_RE =
  /(?:视角|透镜)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}\s{0,4}(?:[，,]\s{0,4})?(?:下|中|里|内)/;

const PURE_SWITCH_EN_PREP_LENS_CUE_RE =
  /\b(?:under|within|according\s{1,4}to|using|via|citing|based\s{1,4}on)\s{1,4}|\bwith\s{1,4}(?:the|this|our|current|active|existing)\s{1,4}/i;

const PURE_SWITCH_INTERROGATIVE_RE =
  /\b(?:what|why|how|where|which|who|when|whether)\b|^(?:should|did|does|do|is|are|was|were|has|have|had)\b|什么|哪些|哪个|哪里|哪儿|为什么|怎么|如何|是否|有没有|有无|是不是|存不存在|(?:了吗|呢|好吗|行吗|对吗)\s{0,4}[。！？.!?]{0,4}$/i;

const PURE_SWITCH_STANDALONE_FORBIDDEN_RE =
  /\b(?:frameworks?|timelines?|briefs?|reports?|memos?|observed|confirmed|verified|fact|solid|tensions?|hypothes[ei]s|contradictions?|blind\s{0,4}spots?|evidence\s{1,4}gaps?)\b|演化|研究框架|分析框架|设计简报|干预简报|矛盾报告|张力报告|简报|报告|框架|时间线|备忘录|综述|孤证|断链|盲区|缺口|实线|虚线|事实|张力|假设|矛盾/i;

const PURE_SWITCH_CURRENT_ONLY_TARGET_RE =
  /^(?:(?:the|our|this|that)\s{1,4})?(?:current|active|existing|present|same)(?:\s{1,4}(?:research|ontology))?(?:\s{1,4}lens(?:es)?)?$|^(?:(?:the|our|this|that)\s{1,4})?(?:(?:active|current|existing|present|same|research|ontology)\s{1,4}){0,3}lens(?:es)?$|^(?:当前|现有|目前|原本|原来)(?:的)?(?:研究|本体)?(?:视角|透镜)?$|^(?:本|这个|那个|该|此)(?:的)?(?:研究|本体)?(?:视角|透镜)$|^(?:研究|本体)?(?:视角|透镜)$/i;

const PURE_SWITCH_FORBIDDEN_TARGET_HEAD_RE =
  /^(?:analyze|analyse|summarize|summarise|explain|evaluate|assess|check|inspect|investigate|diagnose|verify|confirm|examine|review|describe|outline|clarify|elaborate|surface|tell|see|determine|look|break|walk|talk|infer|detect|uncover|delete|remove|drop|dismiss|merge|combine|rename|relabel|retype|reclassify|promote|draft|write|generate|synthesize|filter|focus|scope|highlight|induce|evolve)\b/i;

const EN_PROJECT_SCOPE_PREFIX_RE =
  /^(?:in|for|within|on)\s{1,4}(?:(?:this|the|our)\s{1,4}(?:(?:current|active)\s{1,4})?|(?:current|active)\s{1,4})(?:project|workspace|study|case)(?:\s{0,4},\s{0,4}|\s{1,4})/i;

const EN_POLITE_SWITCH_PREFIX_RE =
  /^(?:(?:please|now)\s{1,4}(?:,\s{0,4})?)?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4}(?:please\s{1,4})?)?(?:(?:please\s{1,4})?help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?)?/i;

const EN_DEICTIC_SWITCH_VERB_RE =
  /^(?:change|set|switch|use)\s{1,4}(?:(?:it|them)(?:\b|\s*$)|(?:this|that)(?!\s{1,4}(?:(?:active|current|existing|research|ontology)\s{1,4}){0,3}lens(?:es)?\b)(?:\b|\s*$))/i;

const EN_DEICTIC_PRONOUN_TARGET_RE = /^(?:it|this|that|them)\b/i;

const EN_TARGET_FIRST_TO_HEAD_RE =
  /^(?:switch|change|set|activate|apply|select)(?:\s{1,4}(?:(?:the|our|this|that|active|current|existing|research|ontology)\s{1,4}){0,3}lens(?:es)?)?\s{1,4}(?:to|into|as)\s{1,4}/i;

const EN_SOURCE_FIRST_FROM_HEAD_RE =
  /^(?:switch|change|set)(?:\s{1,4}(?:(?:the|our|this|that|active|current|existing|research|ontology)\s{1,4}){0,3}lens(?:es)?)?\s{1,4}from\s{1,4}/i;

const EN_DIRECT_VERB_HEAD_RE =
  /^(?:switch|change|set|activate|apply|select|use)\s{1,4}/i;

const ZH_PROJECT_SCOPE_PREFIX_RE =
  /^(?:在(?:当前|现有|本)?(?:的)?(?:研究)?(?:课题|项目|工作区)(?:中|里|内)[，,\s]{0,4})/;

const ZH_POLITE_SWITCH_PREFIX_RE =
  /^(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我|帮我们|替我们)\s{0,2})?/;

const ZH_SWITCH_TRANSITION_VERBS = [
  '切换到',
  '切换至',
  '切换为',
  '切到',
  '切至',
  '换到',
  '换至',
  '换成',
  '改为',
  '改成',
  '设为',
  '设成',
] as const;

const EN_TRAILING_PROJECT_SCOPES = [
  ' in this project',
  ' in the current project',
  ' in our current project',
  ' in this current project',
  ' in the active project',
  ' in the project',
  ' in our project',
  ' for this project',
  ' within this project',
  ' in this study',
  ' in the current study',
  ' in this workspace',
  ' in the current workspace',
] as const;

function hasPrepositionalLensScope(trimmed: string): boolean {
  if (PURE_SWITCH_ZH_LOCATIVE_LENS_RE.test(trimmed)) {
    return true;
  }
  let offset = 0;
  while (offset < trimmed.length) {
    const sub = trimmed.slice(offset);
    const m = PURE_SWITCH_EN_PREP_LENS_CUE_RE.exec(sub);
    if (!m || m.index === undefined) {
      return false;
    }
    const cueStart = offset + m.index;
    const window = trimmed.slice(cueStart, Math.min(trimmed.length, cueStart + 60));
    if (/\blens(?:es)?\b/i.test(window)) {
      return true;
    }
    offset = cueStart + Math.max(1, m[0].length);
  }
  return false;
}

function stripSwitchPunctAndTrailingScope(
  raw: string,
  allowPoliteMa: boolean,
): { enBody: string; zhBody: string } {
  let end = raw.length;
  let punctCount = 0;
  while (end > 0 && punctCount < 6 && '.!?。！？'.includes(raw[end - 1]!)) {
    end--;
    punctCount++;
  }
  const base = raw.slice(0, end).trimEnd();

  let zhBody = base;
  if (allowPoliteMa && zhBody.endsWith('吗') && zhBody.length > 1) {
    zhBody = zhBody.slice(0, -1).trimEnd();
  }

  let enBody = base;
  if (
    (enBody.toLowerCase().endsWith(' please') ||
      enBody.toLowerCase().endsWith('\tplease')) &&
    enBody.length > 7
  ) {
    enBody = enBody.slice(0, -7).trimEnd();
  }
  const lowerEn = enBody.toLowerCase();
  for (const suffix of EN_TRAILING_PROJECT_SCOPES) {
    if (lowerEn.endsWith(suffix) && enBody.length > suffix.length) {
      enBody = enBody.slice(0, -suffix.length).trimEnd();
      break;
    }
  }
  if (
    (enBody.toLowerCase().endsWith(' please') ||
      enBody.toLowerCase().endsWith('\tplease')) &&
    enBody.length > 7
  ) {
    enBody = enBody.slice(0, -7).trimEnd();
  }
  return { enBody, zhBody };
}

function stripEnglishLensCommandPreamble(enBody: string): string {
  let rest = enBody.trimStart();
  const p1 = EN_POLITE_SWITCH_PREFIX_RE.exec(rest);
  if (p1 && p1[0].length > 0) {
    rest = rest.slice(p1[0].length).trimStart();
  }
  const sc = EN_PROJECT_SCOPE_PREFIX_RE.exec(rest);
  if (sc && sc[0].length > 0) {
    rest = rest.slice(sc[0].length).trimStart();
  }
  const p2 = EN_POLITE_SWITCH_PREFIX_RE.exec(rest);
  if (p2 && p2[0].length > 0) {
    rest = rest.slice(p2[0].length).trimStart();
  }
  return rest.trim();
}

function stripChineseLensCommandPreamble(zhBody: string): string {
  let rest = zhBody.trimStart();
  const p1 = ZH_POLITE_SWITCH_PREFIX_RE.exec(rest);
  if (p1 && p1[0].length > 0) {
    rest = rest.slice(p1[0].length).trimStart();
  }
  const sc = ZH_PROJECT_SCOPE_PREFIX_RE.exec(rest);
  if (sc && sc[0].length > 0) {
    rest = rest.slice(sc[0].length).trimStart();
  }
  const p2 = ZH_POLITE_SWITCH_PREFIX_RE.exec(rest);
  if (p2 && p2[0].length > 0) {
    rest = rest.slice(p2[0].length).trimStart();
  }
  return rest.trim();
}

function findAsciiSpaceKeywordSplit(
  text: string,
  keywords: ReadonlyArray<string>,
): { lhs: string; rhs: string } | null {
  const lower = text.toLowerCase();
  for (const kw of keywords) {
    const kwLen = kw.length;
    for (let i = 1; i + kwLen + 1 <= lower.length; i++) {
      const prev = lower.charCodeAt(i - 1);
      if ((prev === 32 || prev === 9) && lower.startsWith(kw, i)) {
        const next = lower.charCodeAt(i + kwLen);
        if (next === 32 || next === 9) {
          const lhs = text.slice(0, i - 1).trim();
          let rhsIdx = i + kwLen + 1;
          while (
            rhsIdx < text.length &&
            (text.charCodeAt(rhsIdx) === 32 || text.charCodeAt(rhsIdx) === 9)
          ) {
            rhsIdx++;
          }
          const rhs = text.slice(rhsIdx).trim();
          if (lhs.length > 0 && rhs.length > 0) {
            return { lhs, rhs };
          }
        }
      }
    }
  }
  return null;
}

function parsePureLensSwitchCommand(
  prompt: string,
  stage: StageId,
  opts?: { onlySelfOrDeicticTarget?: boolean },
): ParsedPureLensSwitch | null {
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 200 || trimmed.includes('\n')) {
    return null;
  }

  if (
    PURE_SWITCH_FORBIDDEN_AUDIT_RE.test(trimmed) ||
    PURE_SWITCH_ALWAYS_FORBIDDEN_OBJECT_RE.test(trimmed) ||
    PURE_SWITCH_EVOLUTION_HEAD_RE.test(trimmed) ||
    PURE_SWITCH_EN_TRAILING_TASK_RE.test(trimmed) ||
    PURE_SWITCH_ZH_TRAILING_TASK_RE.test(trimmed) ||
    PURE_SWITCH_INTERROGATIVE_RE.test(trimmed) ||
    hasPrepositionalLensScope(trimmed) ||
    isOntologyInductionPrompt(trimmed) ||
    isCoreDeliverableSynthesisPrompt(trimmed)
  ) {
    return null;
  }

  const endsWithMa = /吗\s{0,4}[。！？.!?]{0,4}$/.test(trimmed);
  const allowPoliteMa =
    endsWithMa &&
    /^(?:在(?:当前|现有|本)?(?:的)?(?:研究)?(?:课题|项目|工作区)(?:中|里|内)[，,\s]{0,4})?(?:请(?:问)?\s{0,2})?(?:可以|能|能够)/.test(
      trimmed,
    );
  if (endsWithMa && !allowPoliteMa) {
    return null;
  }

  const hasExplicitLensWord = /\blens(?:es)?\b|透镜|视角/i.test(trimmed);
  if (
    !hasExplicitLensWord &&
    PURE_SWITCH_STANDALONE_FORBIDDEN_RE.test(trimmed)
  ) {
    return null;
  }

  const { enBody, zhBody } = stripSwitchPunctAndTrailingScope(
    trimmed,
    allowPoliteMa,
  );

  const coreEn = stripEnglishLensCommandPreamble(enBody);
  if (EN_DEICTIC_SWITCH_VERB_RE.test(coreEn)) {
    return null;
  }

  let targetRaw: string | null = null;
  let sourceRaw: string | null = null;

  // EN-1: "<Verb> [lens] to/into/as <Target> [from <Source>]"
  const enTargetToHead = EN_TARGET_FIRST_TO_HEAD_RE.exec(coreEn);
  if (enTargetToHead) {
    const afterHead = coreEn.slice(enTargetToHead[0].length).trim();
    const fromSplit = findAsciiSpaceKeywordSplit(afterHead, ['from']);
    if (fromSplit) {
      if (
        (hasExplicitLensWord || stage === 'ontology') &&
        fromSplit.lhs.length <= 65 &&
        fromSplit.rhs.length <= 65 &&
        !fromSplit.lhs.includes(',') &&
        !fromSplit.rhs.includes(',')
      ) {
        targetRaw = fromSplit.lhs;
        sourceRaw = fromSplit.rhs;
      }
    } else if (afterHead.length > 0 && afterHead.length <= 65 && !afterHead.includes(',')) {
      if (hasExplicitLensWord) {
        targetRaw = afterHead;
      } else if (
        stage === 'ontology' &&
        /^(?:switch|change|set)\b/i.test(coreEn) &&
        /^[a-z0-9"'\u201c\u2018][\w\s&"'\u201c\u201d\u2018\u2019-]{1,44}$/i.test(
          afterHead,
        )
      ) {
        targetRaw = afterHead;
      }
    }
  }

  // EN-2: "Switch/Change/Set from <Source> to/into/as <Target>"
  if (!targetRaw) {
    const enFromHead = EN_SOURCE_FIRST_FROM_HEAD_RE.exec(coreEn);
    if (enFromHead) {
      const afterFrom = coreEn.slice(enFromHead[0].length).trim();
      const toSplit = findAsciiSpaceKeywordSplit(afterFrom, ['to', 'into', 'as']);
      if (
        toSplit &&
        (hasExplicitLensWord || stage === 'ontology') &&
        toSplit.lhs.length <= 65 &&
        toSplit.rhs.length <= 65 &&
        !toSplit.lhs.includes(',') &&
        !toSplit.rhs.includes(',')
      ) {
        sourceRaw = toSplit.lhs;
        targetRaw = toSplit.rhs;
      }
    }
  }

  // EN-3: "<Verb> <Target lens> [from <Source>]" or "<Verb> <Source lens> to <Target>"
  if (!targetRaw) {
    const enDirectHead = EN_DIRECT_VERB_HEAD_RE.exec(coreEn);
    if (enDirectHead) {
      const afterVerb = coreEn.slice(enDirectHead[0].length).trim();
      const fromSplit = findAsciiSpaceKeywordSplit(afterVerb, ['from']);
      if (
        fromSplit &&
        /\blens(?:es)?\b|透镜|视角/i.test(fromSplit.lhs) &&
        fromSplit.lhs.length <= 65 &&
        fromSplit.rhs.length <= 65 &&
        !fromSplit.lhs.includes(',') &&
        !fromSplit.rhs.includes(',')
      ) {
        targetRaw = fromSplit.lhs;
        sourceRaw = fromSplit.rhs;
      } else {
        const toSplit = findAsciiSpaceKeywordSplit(afterVerb, [
          'to',
          'into',
          'as',
        ]);
        if (
          toSplit &&
          /^(?:switch|change|set)\b/i.test(coreEn) &&
          /\blens(?:es)?\b|透镜|视角/i.test(toSplit.lhs) &&
          toSplit.lhs.length <= 65 &&
          toSplit.rhs.length <= 65 &&
          !toSplit.lhs.includes(',') &&
          !toSplit.rhs.includes(',')
        ) {
          sourceRaw = toSplit.lhs;
          targetRaw = toSplit.rhs;
        } else if (
          afterVerb.length > 0 &&
          afterVerb.length <= 65 &&
          !afterVerb.includes(',') &&
          /(?:\blens(?:es)?|透镜|视角)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}$/i.test(
            afterVerb,
          )
        ) {
          targetRaw = afterVerb;
        }
      }
    }
  }

  if (!targetRaw) {
    const coreZh = stripChineseLensCommandPreamble(zhBody);

    // ZH-1: Target-first "切换到/改为/设为 <Target> [（从<Source>） | 从<Source视角>]"
    let matchedZhTransitionHead: string | null = null;
    for (const v of ZH_SWITCH_TRANSITION_VERBS) {
      if (coreZh.startsWith(v)) {
        matchedZhTransitionHead = v;
        break;
      }
    }
    if (matchedZhTransitionHead) {
      const rest = coreZh.slice(matchedZhTransitionHead.length).trim();
      const openParenIdx =
        rest.indexOf('（') >= 0 ? rest.indexOf('（') : rest.indexOf('(');
      if (
        openParenIdx > 0 &&
        (rest.endsWith('）') || rest.endsWith(')'))
      ) {
        const lhs = rest.slice(0, openParenIdx).trim();
        const inside = rest.slice(openParenIdx + 1, -1).trim();
        if (/^(?:从|自|由|原为|原本是|原)\s{0,2}/.test(inside)) {
          const src = inside
            .replace(/^(?:从|自|由|原为|原本是|原)\s{0,2}/, '')
            .trim();
          if (
            lhs.length >= 2 &&
            lhs.length <= 44 &&
            src.length >= 2 &&
            src.length <= 44 &&
            !/[，,]/.test(lhs) &&
            (hasExplicitLensWord || stage === 'ontology')
          ) {
            targetRaw = lhs;
            sourceRaw = src;
          }
        }
      } else {
        let congSplitIdx = -1;
        for (let i = 2; i + 2 <= rest.length; i++) {
          if (rest[i] === '从' || rest[i] === '由') {
            const lhs = rest.slice(0, i).trim();
            const rhs = rest.slice(i + 1).trim();
            if (
              lhs.length >= 2 &&
              lhs.length <= 44 &&
              /(?:视角|透镜)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}$/.test(lhs) &&
              rhs.length >= 2 &&
              rhs.length <= 44 &&
              /(?:视角|透镜)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}$/.test(rhs)
            ) {
              congSplitIdx = i;
              break;
            }
          }
        }
        if (congSplitIdx >= 2) {
          const lhs = rest.slice(0, congSplitIdx).trim();
          const rhs = rest.slice(congSplitIdx + 1).trim();
          if (lhs.length >= 2 && lhs.length <= 44 && !/[，,]/.test(lhs)) {
            targetRaw = lhs;
            sourceRaw = rhs;
          }
        } else if (rest.length >= 2 && rest.length <= 46 && !/[，,]/.test(rest)) {
          if (
            hasExplicitLensWord &&
            /(?:\blens(?:es)?|透镜|视角)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}$/i.test(
              rest,
            )
          ) {
            targetRaw = rest;
          } else if (
            !hasExplicitLensWord &&
            stage === 'ontology' &&
            /^(?:切换到|切换至|切到|切至|换到|换至)$/.test(matchedZhTransitionHead)
          ) {
            targetRaw = rest;
          }
        }
      }
    }

    // ZH-2: Source-first "把/将/从/由 <Source> 切换到/改为/设为 <Target>"
    if (!targetRaw && /^(?:把|将|从|由)/.test(coreZh)) {
      let bestIdx = -1;
      let bestVerb = '';
      for (const v of ZH_SWITCH_TRANSITION_VERBS) {
        const idx = coreZh.indexOf(v, 2);
        if (idx >= 2 && (bestIdx < 0 || idx < bestIdx)) {
          bestIdx = idx;
          bestVerb = v;
        }
      }
      if (bestIdx >= 2 && bestVerb) {
        const beforeVerb = coreZh.slice(0, bestIdx).trim();
        const afterVerb = coreZh.slice(bestIdx + bestVerb.length).trim();
        if (
          (afterVerb.length >= 2 ||
            (hasExplicitLensWord && /^(?:本|该|此|它)$/.test(afterVerb))) &&
          afterVerb.length <= 46 &&
          !/[，,]/.test(afterVerb) &&
          !/[，,]/.test(beforeVerb)
        ) {
          const baLensFromMatch =
            /^(?:把|将)\s{0,2}(?:当前|现有|本)?(?:的)?(?:研究|本体)?(?:视角|透镜)\s{0,4}(?:从|由)\s{0,2}(.{1,34})$/.exec(
              beforeVerb,
            );
          const frontedWithLensMatch = !baLensFromMatch
            ? /^(?:把|将|从|由)\s{0,2}(.{0,34}?(?:视角|透镜)["'`\u201d\u2019\u300d\u300f\u300b]{0,4})$/.exec(
                beforeVerb,
              )
            : null;
          if (baLensFromMatch?.[1]) {
            sourceRaw = baLensFromMatch[1].trim();
            targetRaw = afterVerb;
          } else if (frontedWithLensMatch?.[1]) {
            sourceRaw = frontedWithLensMatch[1].trim();
            targetRaw = afterVerb;
          } else if (
            /^(?:把|将|从|由)/.test(beforeVerb) &&
            /(?:视角|透镜)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}$/.test(
              afterVerb,
            )
          ) {
            const rawSrc = beforeVerb.slice(1).trim();
            if (
              rawSrc.length >= 2 &&
              rawSrc.length <= 32 &&
              !/^(?:它|这个|这条|这些|那个|那条|选中)$/.test(rawSrc)
            ) {
              sourceRaw = rawSrc;
              targetRaw = afterVerb;
            }
          } else if (
            /^(?:从|由)/.test(beforeVerb) &&
            /^(?:切换到|切换至|切换为|切到|切至|换到|换至|换成)$/.test(
              bestVerb,
            ) &&
            (hasExplicitLensWord || stage === 'ontology')
          ) {
            const rawSrc = beforeVerb.slice(1).trim();
            if (rawSrc.length >= 2 && rawSrc.length <= 32) {
              sourceRaw = rawSrc;
              targetRaw = afterVerb;
            }
          }
        }
      }
    }

    // ZH-3: Direct explicit-lens-word verb "切换/启用/应用/选择/使用 <Target视角/透镜>"
    if (!targetRaw) {
      const zhDirectMatch =
        /^(?:切换|启用|应用|选择|使用)\s{0,4}([^\s，,][^，,]{0,44}?(?:\blens(?:es)?|透镜|视角)["'`\u201d\u2019\u300d\u300f\u300b]{0,4})$/i.exec(
          coreZh,
        );
      if (zhDirectMatch?.[1]) {
        targetRaw = zhDirectMatch[1].trim();
      }
    }
  }

  if (!targetRaw) return null;

  const cleanedTarget = stripSurroundingLensQuotes(targetRaw).trim();
  if (
    !cleanedTarget ||
    PURE_SWITCH_FORBIDDEN_TARGET_HEAD_RE.test(cleanedTarget) ||
    findAsciiSpaceKeywordSplit(cleanedTarget, ['from']) !== null
  ) {
    return null;
  }

  const isSelfOrDeicticTarget =
    PURE_SWITCH_CURRENT_ONLY_TARGET_RE.test(cleanedTarget) ||
    (hasExplicitLensWord &&
      (/^(?:it|this|that|them|same)$/i.test(cleanedTarget) ||
        /^(?:本|这个|那个|该|此|它|同一|同一个)$/.test(cleanedTarget)));
  if (opts?.onlySelfOrDeicticTarget) {
    if (!isSelfOrDeicticTarget) {
      return null;
    }
  } else if (
    isSelfOrDeicticTarget ||
    EN_DEICTIC_PRONOUN_TARGET_RE.test(cleanedTarget) ||
    /^same$/i.test(cleanedTarget) ||
    /^(?:本|这个|那个|该|此|它|同一|同一个)$/.test(cleanedTarget)
  ) {
    return null;
  }

  const targetHasLensWord = /\blens(?:es)?\b|透镜|视角/i.test(cleanedTarget);
  if (targetHasLensWord) {
    if (
      !/(?:\blens(?:es)?|透镜|视角)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}$/i.test(
        cleanedTarget,
      )
    ) {
      return null;
    }
  } else if (
    PURE_SWITCH_STANDALONE_FORBIDDEN_RE.test(cleanedTarget) ||
    findAsciiSpaceKeywordSplit(cleanedTarget, ['to', 'from', 'then']) !== null
  ) {
    return null;
  }

  return {
    targetRaw: cleanedTarget,
    sourceRaw,
    hasExplicitLensWord,
  };
}

function isPureLensSwitchCommand(prompt: string, stage: StageId): boolean {
  return parsePureLensSwitchCommand(prompt, stage) !== null;
}

const BARE_SELF_KEEP_LENS_RE =
  /^(?:(?:keep(?:\s{1,4}using)?|stay\s{1,4}on|remain\s{1,4}on)\s{1,4}(?:(?:the|our|this|that)\s{1,4})?(?:(?:active|current|existing|present|same|research|ontology)\s{1,4}){0,3}lens(?:es)?|(?:保持|保留|维持)\s{0,4}(?:当前|现有|目前|原本|原来|本|这个|那个|该|此)?(?:的)?(?:研究|本体)?(?:视角|透镜))$/i;

function isBareSelfOrDeicticLensSwitchPrompt(
  prompt: string,
  stage: StageId = 'ontology',
): boolean {
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 200 || trimmed.includes('\n')) {
    return false;
  }

  const endsWithMa = /吗\s{0,4}[。！？.!?]{0,4}$/.test(trimmed);
  const allowPoliteMa =
    endsWithMa &&
    /^(?:在(?:当前|现有|本)?(?:的)?(?:研究)?(?:课题|项目|工作区)(?:中|里|内)[，,\s]{0,4})?(?:请(?:问)?\s{0,2})?(?:可以|能|能够)/.test(
      trimmed,
    );

  const parsedSelf = parsePureLensSwitchCommand(trimmed, 'ontology', {
    onlySelfOrDeicticTarget: true,
  });
  if (parsedSelf) {
    if (parsedSelf.hasExplicitLensWord || stage === 'ontology') {
      return true;
    }
    const { zhBody } = stripSwitchPunctAndTrailingScope(trimmed, allowPoliteMa);
    const coreZh = stripChineseLensCommandPreamble(zhBody);
    return /^(?:切换到|切换至|切换为|切到|切至)\s{0,2}(?:当前|现有|目前|原本|原来)$/.test(
      coreZh,
    );
  }

  if (
    PURE_SWITCH_FORBIDDEN_AUDIT_RE.test(trimmed) ||
    PURE_SWITCH_ALWAYS_FORBIDDEN_OBJECT_RE.test(trimmed) ||
    PURE_SWITCH_EVOLUTION_HEAD_RE.test(trimmed) ||
    PURE_SWITCH_EN_TRAILING_TASK_RE.test(trimmed) ||
    PURE_SWITCH_ZH_TRAILING_TASK_RE.test(trimmed) ||
    PURE_SWITCH_INTERROGATIVE_RE.test(trimmed) ||
    hasPrepositionalLensScope(trimmed) ||
    isOntologyInductionPrompt(trimmed) ||
    isKnowledgeGraphBuildPrompt(trimmed) ||
    isCoreDeliverableSynthesisPrompt(trimmed)
  ) {
    return false;
  }

  if (endsWithMa && !allowPoliteMa) {
    return false;
  }

  const { enBody, zhBody } = stripSwitchPunctAndTrailingScope(
    trimmed,
    allowPoliteMa,
  );
  const coreEn = stripEnglishLensCommandPreamble(enBody);
  if (BARE_SELF_KEEP_LENS_RE.test(coreEn)) {
    return true;
  }

  const coreZh = stripChineseLensCommandPreamble(zhBody);
  return BARE_SELF_KEEP_LENS_RE.test(coreZh);
}

function hasNonSwitchLensTaskContext(
  trimmed: string,
  stage: StageId,
  lenses: ReadonlyArray<OntologyLensConfig>,
  selectedGraphItemId: string | null,
): boolean {
  if (isDiagnosticOrInterrogativeGraphPrompt(trimmed)) return true;
  if (isEpistemicAuditPrompt(trimmed)) return true;
  if (
    stage === 'studio' &&
    Boolean(selectedGraphItemId) &&
    isDeicticGraphGovernancePrompt(trimmed, selectedGraphItemId)
  ) {
    return true;
  }
  if (isLensComparisonPrompt(trimmed, lenses)) return true;
  const hasExplicitLensWord = /\blens(?:es)?\b|透镜|视角/i.test(trimmed);
  if (
    detectDeliverableIntent(trimmed, undefined) !== null ||
    isGraphGovernancePrompt(trimmed) ||
    isOntologyEvolutionPrompt(trimmed) ||
    isOntologyInductionPrompt(trimmed) ||
    isKnowledgeGraphBuildPrompt(trimmed) ||
    isExplicitCurateScoperPrompt(trimmed) ||
    (!hasExplicitLensWord && isCurationScoperPrompt(trimmed))
  ) {
    return true;
  }
  return parsePureLensSwitchCommand(trimmed, stage) === null;
}

function matchTargetLensSwitch(
  prompt: string,
  lenses: ReadonlyArray<OntologyLensConfig>,
  stage: StageId,
  selectedGraphItemId: string | null = null,
): OntologyLensConfig | null {
  if (lenses.length === 0) return null;
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 200) return null;

  if (
    hasNonSwitchLensTaskContext(trimmed, stage, lenses, selectedGraphItemId)
  ) {
    return null;
  }

  const parsed = parsePureLensSwitchCommand(trimmed, stage);
  if (!parsed) {
    return null;
  }

  const cleanTarget = scrubNonLensAuditTerms(parsed.targetRaw);
  const normTarget = normalizeLensLookupToken(cleanTarget);
  if (!normTarget) {
    return null;
  }

  if (!parsed.hasExplicitLensWord) {
    for (const lens of lenses) {
      const candidates = [lens.slug, lens.id, lens.name, lens.shortLabel]
        .filter((v): v is string => Boolean(v && v.trim()))
        .map(normalizeLensLookupToken);

      if (candidates.some((c) => c.length >= 2 && c === normTarget)) {
        return lens;
      }
    }

    return matchCase04LensAlias(normTarget, lenses);
  }

  const lower = cleanTarget.toLowerCase();
  const normalizedHaystack = sliceWellFormedUtf16(cleanTarget, 200)
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim();

  // Pass 1: Exact normalized token match on targetRaw ONLY
  for (const lens of lenses) {
    const normCandidates = [lens.slug, lens.id, lens.name, lens.shortLabel]
      .filter((v): v is string => Boolean(v && v.trim()))
      .map(normalizeLensLookupToken);
    if (normCandidates.some((c) => c.length >= 2 && c === normTarget)) {
      return lens;
    }
  }

  // Pass 2: Longest candidate match on targetRaw ONLY
  let bestLens: OntologyLensConfig | null = null;
  let bestLen = 0;
  for (const lens of lenses) {
    const candidateSet = new Set<string>();
    for (const v of [lens.slug, lens.id, lens.name, lens.shortLabel]) {
      if (!v || !v.trim()) continue;
      candidateSet.add(v.trim().toLowerCase());
      const norm = normalizeLensLookupToken(v);
      if (norm) {
        candidateSet.add(norm);
      }
    }

    for (const c of candidateSet) {
      if (
        (containsLensCandidate(lower, c) ||
          containsLensCandidate(normalizedHaystack, c)) &&
        c.length > bestLen
      ) {
        bestLens = lens;
        bestLen = c.length;
      }
    }
  }
  if (bestLens) {
    return bestLens;
  }

  return matchCase04LensAlias(cleanTarget, lenses);
}

function isUnmatchedPureLensSwitchAttempt(
  prompt: string,
  stage: StageId,
  lenses: ReadonlyArray<OntologyLensConfig>,
  selectedGraphItemId: string | null = null,
): boolean {
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 200) return false;

  if (
    hasNonSwitchLensTaskContext(trimmed, stage, lenses, selectedGraphItemId)
  ) {
    return false;
  }

  return parsePureLensSwitchCommand(trimmed, stage) !== null;
}

const EN_HIGHLIGHT_EDGE_HYPOTHESIS_RE =
  /^(?:highlight|show\s{1,4}only|filter\s{1,4}(?:the\s{1,4})?(?:graph|canvas)\s{1,4}to|focus\s{1,4}on)\s{1,4}(?:the\s{1,4})?(?:epistemic\s{1,4})?(?:tensions?(?:\s{1,4}(?:and|&)\s{1,4}hypotheses)?|hypotheses(?:\s{1,4}(?:and|&)\s{1,4}tensions?)?|dashed\s{1,4}(?:edges|links|lines))\b/i;

const ZH_HIGHLIGHT_EDGE_HYPOTHESIS_RE =
  /^(?:请)?(?:高亮|只看|筛选)[^\n]{0,30}(?:张力|假设|虚线)/;

const EN_HIGHLIGHT_EDGE_OBSERVED_RE =
  /^(?:highlight|show\s{1,4}only|filter\s{1,4}(?:the\s{1,4})?(?:graph|canvas)\s{1,4}to)\s{1,4}(?:the\s{1,4})?(?:confirmed\s{1,4}|verified\s{1,4})?observed\s{1,4}(?:edges|links|relations|facts)\b/i;

const ZH_HIGHLIGHT_EDGE_OBSERVED_RE =
  /^(?:请)?(?:高亮|只看|筛选)[^\n]{0,30}(?:实线|事实关系)/;

const EN_CLEAR_HIGHLIGHT_RE =
  /^(?:clear|reset|remove)\s{1,4}(?:the\s{1,4})?(?:graph|canvas)\s{1,4}(?:highlight|filter)\b|^show\s{1,4}all\s{1,4}(?:graph\s{1,4})?(?:edges|links)\b/i;

const ZH_CLEAR_HIGHLIGHT_RE =
  /^(?:请)?清除[^\n]{0,20}画布[^\n]{0,20}筛选|^(?:请)?恢复全部连线/;

const ZH_HIGHLIGHT_LEAD_PREFIX_RE =
  /^(?:(?:在|使用|利用|用)[^\n，,。！？]{1,28}?(?:视角|透镜|图谱)(?:下|中|里|内|上)?[，,\s]{0,4})?(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我)\s{0,2})?/;

function stripCanvasHighlightLeadPrefix(trimmed: string): string {
  let s = trimmed;
  const afterPrep = extractAfterEnglishPrepositionalScope(s);
  if (afterPrep.length > 0) {
    s = afterPrep[0]!;
  }
  const enPolite = EN_POLITE_SWITCH_PREFIX_RE.exec(s);
  if (enPolite && enPolite[0].length > 0) {
    s = s.slice(enPolite[0].length).trimStart();
  }
  const zhPolite = ZH_HIGHLIGHT_LEAD_PREFIX_RE.exec(s);
  if (zhPolite && zhPolite[0].length > 0) {
    s = s.slice(zhPolite[0].length).trimStart();
  }
  return s.trim();
}

function isCoreCanvasHighlightPrompt(head: string): boolean {
  if (!head || head.length > 180) return false;
  if (
    /\b(?:slice|slices|curate|source|sources|audio|video|pdf|document|interview|clip|photo|note|what|why|how|whether|if)s?\b|切片|素材|资料|访谈|音频|视频|筛选页|为什么|怎么|如何|是否|有没有/i.test(
      head,
    )
  ) {
    return false;
  }
  const stripped = stripCanvasHighlightLeadPrefix(head.trim());
  if (
    EN_HIGHLIGHT_EDGE_HYPOTHESIS_RE.test(stripped) ||
    ZH_HIGHLIGHT_EDGE_HYPOTHESIS_RE.test(stripped) ||
    EN_HIGHLIGHT_EDGE_OBSERVED_RE.test(stripped) ||
    ZH_HIGHLIGHT_EDGE_OBSERVED_RE.test(stripped) ||
    EN_CLEAR_HIGHLIGHT_RE.test(stripped) ||
    ZH_CLEAR_HIGHLIGHT_RE.test(stripped)
  ) {
    return true;
  }
  return (
    /^highlight\s{1,4}(?:(?:the\s{1,4})?(?:canonical\s{1,4}|graph\s{1,4})?(?:node|entity|edge|link|relation)\s{1,4}|[^\n.!?。！？]{2,56})$/i.test(
      stripped.replace(/[.!?。！？]{1,4}$/, '').trim(),
    ) ||
    /^高亮\s{0,4}(?:(?:图谱|画布)(?:上|中)?(?:的)?\s{0,4})?(?:节点|实体|连线|关系)?\s{0,4}[^\s.!?。！？\n][^\n.!?。！？]{1,50}$/.test(
      stripped.replace(/(?:吗)?[.!?。！？]{0,4}$/, '').trim(),
    )
  );
}

function matchCanvasHighlightFilter(
  prompt: string,
  stage: StageId,
  workspace?: StudioState,
): {
  filter: GraphCanvasFilter | null;
  selectedItemId?: string;
  summary: string;
  reply: string;
} | null {
  const trimmed = prompt.trim();
  if (!trimmed || trimmed.length > 180) return null;

  if (isDiagnosticOrInterrogativeGraphPrompt(trimmed)) {
    return null;
  }

  if (
    /\b(?:slice|slices|curate|source|sources|audio|video|pdf|document|interview|clip|photo|note)s?\b|切片|素材|资料|访谈|音频|视频|筛选页/i.test(
      trimmed,
    )
  ) {
    return null;
  }

  if (
    detectDeliverableIntent(trimmed, undefined) !== null ||
    isGraphGovernancePrompt(trimmed) ||
    isOntologyEvolutionPrompt(trimmed) ||
    isOntologyInductionPrompt(trimmed) ||
    isKnowledgeGraphBuildPrompt(trimmed)
  ) {
    return null;
  }

  const strippedHighlightHead = stripCanvasHighlightLeadPrefix(trimmed);

  // Named Node / Edge spotlight highlight ("Highlight Lamp #07", "Can you highlight Lamp #07?")
  if (workspace) {
    const cleanedEnd = strippedHighlightHead
      .replace(/(?:吗)?[.!?。！？]{0,4}$/, '')
      .trim();
    const cleanedEnEnd =
      cleanedEnd.toLowerCase().endsWith(' please') && cleanedEnd.length > 7
        ? cleanedEnd.slice(0, -7).trimEnd()
        : cleanedEnd;
    const itemSpotlightMatch =
      /^highlight\s{1,4}(?:(?:the\s{1,4})?(?:canonical\s{1,4}|graph\s{1,4})?(?:node|entity|edge|link|relation)\s{1,4})?([^\n]{2,60})$/i.exec(
        cleanedEnEnd.replace(
          /\s{1,4}(?:on|in)\s{1,4}the\s{1,4}(?:graph|canvas)$/i,
          '',
        ),
      ) ??
      /^高亮\s{0,4}(?:(?:图谱|画布)(?:上|中)?(?:的)?\s{0,4})?(?:节点|实体|连线|关系)?\s{0,4}([^\n]{2,60})$/.exec(
        cleanedEnd.replace(/在(?:图谱|画布)上$/, '').trim(),
      );
    if (itemSpotlightMatch?.[1]) {
      const targetPhrase = stripOuterQuotes(itemSpotlightMatch[1].trim());
      if (
        !/\b(?:tensions?|hypotheses|hypothesis|dashed|observed|edges|links|lines|relations|facts)\b|张力|假设|虚线|实线|事实关系/i.test(
          targetPhrase,
        )
      ) {
        const matchedEdge = workspace.relations.find(
          (r) => r.id.toLowerCase() === targetPhrase.toLowerCase(),
        );
        const matchedNodeId = matchedEdge
          ? null
          : resolveWorkspaceSurvivorNodeId(targetPhrase, workspace, null);
        const resolvedId = matchedEdge?.id ?? matchedNodeId;
        if (resolvedId) {
          const matchedNode =
            (workspace.canonicalNodes ?? []).find((n) => n.id === resolvedId) ??
            deriveKnowledgeGraph(workspace, true).nodes.find(
              (n) => n.id === resolvedId,
            );
          const displayLabel = matchedEdge
            ? matchedEdge.id
            : matchedNode && 'canonicalName' in matchedNode
              ? matchedNode.canonicalName
              : (matchedNode?.name ?? resolvedId);
          return {
            filter: null,
            selectedItemId: resolvedId,
            summary: `Highlighted ${displayLabel} (${resolvedId}) on the graph canvas.`,
            reply: `Highlighted **${displayLabel}** (\`${resolvedId}\`) and spotlighted its connected neighborhood on the **03 Graph** canvas.`,
          };
        }
      }
    }
  }

  if (
    stage !== 'studio' &&
    !/\b(?:on\s{1,4}the\s{1,4}graph|in\s{1,4}the\s{1,4}graph|graph\s{1,4}canvas|on\s{1,4}the\s{1,4}canvas|dashed\s{1,4}(?:lines?|edges?|links?))\b|图谱上|画布上|虚线/i.test(
      trimmed,
    )
  ) {
    return null;
  }

  if (
    EN_HIGHLIGHT_EDGE_HYPOTHESIS_RE.test(strippedHighlightHead) ||
    ZH_HIGHLIGHT_EDGE_HYPOTHESIS_RE.test(strippedHighlightHead)
  ) {
    return {
      filter: { kind: 'edgeNature', nature: 'hypothesis' },
      summary: 'Highlighted tensions and causal hypotheses on the graph canvas.',
      reply:
        'Applied the **Tensions & Hypotheses** canvas filter — amber dashed epistemic leads are highlighted while routine observed edges are dimmed for inspection.',
    };
  }

  if (
    EN_HIGHLIGHT_EDGE_OBSERVED_RE.test(strippedHighlightHead) ||
    ZH_HIGHLIGHT_EDGE_OBSERVED_RE.test(strippedHighlightHead)
  ) {
    return {
      filter: { kind: 'edgeNature', nature: 'observed' },
      summary: 'Highlighted confirmed observed relations on the graph canvas.',
      reply:
        'Applied the **Observed Facts** canvas filter — solid empirical edges remain highlighted on the graph.',
    };
  }

  if (
    EN_CLEAR_HIGHLIGHT_RE.test(strippedHighlightHead) ||
    ZH_CLEAR_HIGHLIGHT_RE.test(strippedHighlightHead)
  ) {
    return {
      filter: null,
      summary: 'Cleared graph canvas filter — showing all nodes and edges.',
      reply:
        'Cleared the graph canvas filter so both solid `observed` relations and dashed `tension` / `hypothesis` leads are visible together.',
    };
  }

  return null;
}

function detectDeliverableIntent(
  prompt: string,
  latestArtifact: GeneratedArtifact | null | undefined,
  stage: StageId = 'studio',
): {
  kind: DeliverableKind;
  isSectionRewrite: boolean;
  inferredSectionIndex: number | null;
} | null {
  const head = sliceClassifierHead(prompt);
  if (!head) return null;

  if (
    hasNegatedDirective(head) ||
    hasConditionalOrDeferredQualifier(head) ||
    isReportExplanationOrReadOnlyInquiry(head) ||
    isUnpunctuatedOrExplicitQuestion(head, stage)
  ) {
    return null;
  }

  const enSecMatch = head.match(
    /\b(?:rewrite|revise|update|refine|expand|tighten)\s+(?:section|chapter|part)\s+(?:#?(\d{1,3})|"([^"\n]{1,120})")/i,
  );
  const zhSecMatch = head.match(
    /(?:定向)?(?:精修|改写|重写|修改|润色|扩写|更新)[^\n。！？]{0,80}?第\s*([0-9一二三四五六七八九十两]{1,4})\s*[节章段部分]/,
  );

  if (enSecMatch || zhSecMatch) {
    let idx: number | null = null;
    if (enSecMatch?.[1]) {
      const parsed = Number.parseInt(enSecMatch[1], 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        idx = parsed - 1;
      }
    } else if (enSecMatch?.[2] && latestArtifact) {
      const targetHeading = enSecMatch[2].trim().toLowerCase();
      const foundIdx = latestArtifact.sections.findIndex((s) =>
        s.heading.toLowerCase().includes(targetHeading),
      );
      if (foundIdx >= 0) idx = foundIdx;
    } else if (zhSecMatch?.[1]) {
      const zhMap: Record<string, number> = {
        一: 1,
        二: 2,
        两: 2,
        三: 3,
        四: 4,
        五: 5,
        六: 6,
        七: 7,
        八: 8,
        九: 9,
        十: 10,
      };
      const rawNum = zhSecMatch[1];
      const parsed = zhMap[rawNum] ?? Number.parseInt(rawNum, 10);
      if (Number.isFinite(parsed) && parsed >= 1) {
        idx = parsed - 1;
      }
    }

    return {
      kind: latestArtifact?.kind ?? inferDeliverableKindFromPrompt(head),
      isSectionRewrite: true,
      inferredSectionIndex: idx,
    };
  }

  if (
    isDiagnosticOrInterrogativeGraphPrompt(head, stage) ||
    isOntologyInductionPrompt(head) ||
    isKnowledgeGraphBuildPrompt(head) ||
    isOntologyEvolutionPrompt(head) ||
    isGraphGovernancePrompt(head)
  ) {
    return null;
  }

  if (
    /\b(?:create|build|add|define|introduce)\s+(?:(?:an?|the|new|custom|observed|tension|hypothesis)\s+){0,4}(?:entity|entities|relation|relations|edge|edges|link|links|triple|triples|node|nodes|dimension|dimensions|type|types|lens|lenses)\b/i.test(
      head,
    )
  ) {
    return null;
  }

  const stage04 = detectStage04SynthesisIntent(head, stage, latestArtifact);
  if (stage04) {
    return {
      kind: stage04.kind,
      isSectionRewrite: stage04.isSectionRewrite,
      inferredSectionIndex: stage04.inferredSectionIndex,
    };
  }

  const isSynthesisPrompt =
    (/\b(?:draft|generate|synthesize|write|compose|produce|create|build|consolidate|combine|unify|compile|summarize|summarise|distill)\b[\s\S]{0,70}\b(?:research\s+framework|analytical\s+framework|framework|design\s+brief|intervention\s+brief|action\s+brief|contradictions?\s+(?:report|brief|summary)|tensions?\s*(?:&|and)\s*blindspots?|tensions?\s+(?:report|brief|summary)|chronological\s+timeline|event\s+timeline|timeline|field\s+memo|synthesis\s+memo|deliverables?|report|brief|memo)\b/i.test(
      head,
    ) &&
      !EN_EPISTEMIC_SOURCE_REPORT_SUMMARY_RE.test(head)) ||
    ZH_VO_DELIVERABLE_SYNTHESIS_RE.test(head) ||
    ZH_VO_SHULI_DELIVERABLE_RE.test(head) ||
    ZH_OV_DELIVERABLE_SYNTHESIS_RE.test(head);

  if (!isSynthesisPrompt) {
    return null;
  }

  return {
    kind: inferDeliverableKindFromPrompt(head),
    isSectionRewrite: false,
    inferredSectionIndex: null,
  };
}

const ZH_VO_DELIVERABLE_SYNTHESIS_RE =
  /(?:起草|生成|合成|撰写|整理|输出|合并|整合|汇总|总结|编制|编写|制作)[^\n]{0,35}(?:研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|研究报告|调查报告|分析报告|报告|事件时间线|时间线|时序梳理|研究备忘录|备忘录|交付物|综述)(?!\s{0,2}(?:中|里|内)(?:的)?)/;

const ZH_VO_SHULI_DELIVERABLE_RE =
  /梳理[^\n，,。！？]{0,20}?(?:事件时间线|时间线|时序梳理|研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|研究报告|调查报告|分析报告|研究备忘录|备忘录|交付物|综述)(?!\s{0,2}(?:中|里|内)(?:的)?)/;

const EN_CONFIRM_GOVERNANCE_RE =
  /\bconfirm\s{1,4}(?:(?:this|it|that|selected|current)|(?:(?:an?|the|our|this|selected|current|active|highlighted|focused|target|unconfirmed|suggested|dotted|provisional|tentative|causal|epistemic|weak|dashed|amber|solid|observed|confirmed|verified|canonical|graph)\s{1,4}){0,3}(?:nodes?|entities|entity|items?|edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|leads?|observed)(?:\s{1,4}(?:REL|TR)-\d{1,8}(?!\d))?|that\s{1,4}(?:(?:selected|current|active|highlighted|focused|target|unconfirmed|suggested|dotted|provisional|tentative|causal|epistemic|weak|dashed|amber|solid|observed|confirmed|verified|canonical|graph)\s{1,4}){0,3}(?:node|entity|item|edge|link|relation|triple|hypothesis|tension|lead)(?:\s{1,4}(?:REL|TR)-\d{1,8}(?!\d))?|(?:REL|TR)-\d{1,8}(?!\d))(?=(?:\s{1,4}(?:to|as|into)\s{1,4}(?:(?:an?|the)\s{1,4})?(?:(?:confirmed|verified|epistemic|cross[-\s]source|causal|provisional)\s{1,4})?(?:observed|confirmed|verified|fact|solid|tensions?|hypothes[ei]s)(?:\s{1,4}(?:facts?|edges?|links?|relations?|triples?|states?|status)|\s{1,4}by\s{1,4}(?:our|the|field)\s{1,4}(?:audit|inspection|logs?))?)?(?:\s{1,4}(?:using|with|citing|backed(?:\s{1,4}by)?|via|from)\s{1,4}(?:(?:the\s{1,4})?slices?\b|SLC-\d{1,8}(?!\d))[^\n.!?。！？]{0,28})?(?:\s{1,4}(?:in|on|under|within|for|using|with|according\s{1,4}to)\s{1,4}(?:(?:the|this|that|our|current|active|existing)\s{1,4})?(?:[a-z0-9&'\u2019-]{1,24}\s{1,4}){0,4}(?:lens(?:es)?|projects?|workspaces?|studies|study|graphs?|canvas))?(?:[,\s]{1,4}please)?\s{0,4}[.!?。！？]{0,4}$)/i;

const EN_VERIFY_GOVERNANCE_RE =
  /\bverify\s{1,4}(?:(?:this|it|that|selected|current)(?=\s{1,4}(?:(?:to|as|into)\b|(?:using|with|citing|backed(?:\s{1,4}by)?|via|from)\s{1,4}(?:(?:the\s{1,4})?slices?\b|SLC-\d{1,8}(?!\d))))|(?:(?:an?|the|our|this|selected|current|active|highlighted|focused|target|unconfirmed|suggested|dotted|provisional|tentative|causal|epistemic|weak|dashed|amber|solid|observed|confirmed|verified|canonical|graph)\s{1,4}){0,3}(?:edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|leads?)(?:\s{1,4}(?:REL|TR)-\d{1,8}(?!\d))?(?=\s{1,4}(?:to|as|into)\b)|that\s{1,4}(?:(?:selected|current|active|highlighted|focused|target|unconfirmed|suggested|dotted|provisional|tentative|causal|epistemic|weak|dashed|amber|solid|observed|confirmed|verified|canonical|graph)\s{1,4}){0,3}(?:hypothesis|tension|lead)(?:\s{1,4}(?:REL|TR)-\d{1,8}(?!\d))?(?=\s{1,4}(?:to|as|into)\b)|(?:REL|TR)-\d{1,8}(?!\d)(?=\s{1,4}(?:to|as|into)\b)|(?:this|selected|current|(?:the\s{1,4})?(?:selected|current))\s{1,4}(?:edges?|links?|relations?|triples?|nodes?|entities|entity|items?)(?:\s{1,4}(?:REL|TR)-\d{1,8}(?!\d))?|that\s{1,4}(?:(?:selected|current|active|highlighted|focused|target|unconfirmed|suggested|dotted|provisional|tentative|causal|epistemic|weak|dashed|amber|solid|observed|confirmed|verified|canonical|graph)\s{1,4}){0,3}(?:edge|link|relation|triple|node|entity|item)(?:\s{1,4}(?:REL|TR)-\d{1,8}(?!\d))?)(?=(?:\s{1,4}(?:to|as|into)\s{1,4}(?:(?:an?|the)\s{1,4})?(?:(?:confirmed|verified|epistemic|cross[-\s]source|causal|provisional)\s{1,4})?(?:observed|confirmed|verified|fact|solid|tensions?|hypothes[ei]s)(?:\s{1,4}(?:facts?|edges?|links?|relations?|triples?|states?|status)|\s{1,4}by\s{1,4}(?:our|the|field)\s{1,4}(?:audit|inspection|logs?))?)?(?:\s{1,4}(?:using|with|citing|backed(?:\s{1,4}by)?|via|from)\s{1,4}(?:(?:the\s{1,4})?slices?\b|SLC-\d{1,8}(?!\d))[^\n.!?。！？]{0,28})?(?:\s{1,4}(?:in|on|under|within|for|using|with|according\s{1,4}to)\s{1,4}(?:(?:the|this|that|our|current|active|existing)\s{1,4})?(?:[a-z0-9&'\u2019-]{1,24}\s{1,4}){0,4}(?:lens(?:es)?|projects?|workspaces?|studies|study|graphs?|canvas))?(?:[,\s]{1,4}please)?\s{0,4}[.!?。！？]{0,4}$)/i;

const ZH_CONFIRM_GOVERNANCE_RE =
  /(?<![已未待])确认(?:\s{0,2}一下)?\s{0,2}(?!(?:是否|有没有|有无|是不是|存不存在))(?:(?:为(?!什么|何)|成)|(?:这条|这根|这段|这个|那条|那根|那段|那个|当前|选中|所选|它)(?=\s{0,4}(?:(?:(?:为(?!什么|何)|成)\s{0,2})?(?:已核实|已确认|已验证)(?:(?:的)?\s{0,2}(?:实线|事实|观察事实|状态))?)?\s{0,4}(?:吗)?\s{0,4}(?:[。！？.!?]|$|(?:为(?!什么|何)|成)|[，,]?\s{0,2}[（(]?\s{0,2}(?:在|使用|用|结合|基于|通过|引用|根据)[^\n，,。！？.!?确认]{1,24}?(?:视角|透镜|切片|SLC-\d+)\s{0,4}(?:下|中|里|内)?[）)]?\s{0,4}(?:吗)?\s{0,4}[。！？.!?]{0,4}$))|(?:(?:这条|这根|这段|这个|那条|那根|那段|那个|该|此|当前|选中|所选)(?:的)?\s{0,2})?(?:(?:待考|待核|冲突|矛盾|张力|假设|牵强|因果|跨源|未确认|已确认|已核实|虚线|实线)(?:的)?\s{0,2}){0,2}(?:节点|实体|连线|关系|边|三元组|假设|张力|虚线|实线|(?:REL|TR)-\d{1,8}(?!\d))(?=\s{0,4}(?:(?:(?:为(?!什么|何)|成)\s{0,2})?(?:已核实|已确认|已验证)(?:(?:的)?\s{0,2}(?:实线|事实|观察事实|状态))?)?\s{0,4}(?:吗)?\s{0,4}(?:[。！？.!?]|$|(?:为(?!什么|何)|成)|[，,]?\s{0,2}[（(]?\s{0,2}(?:在|使用|用|结合|基于|通过|引用|根据)[^\n，,。！？.!?确认]{1,24}?(?:视角|透镜|切片|SLC-\d+)\s{0,4}(?:下|中|里|内)?[）)]?\s{0,4}(?:吗)?\s{0,4}[。！？.!?]{0,4}$)))/i;

const ZH_OV_DELIVERABLE_SYNTHESIS_RE =
  /(?:进行|开展|做(?:一(?:份|个|版|次|番|轮|下|点)|一下)?|完成)[^\n，,。！？]{0,20}?(?:研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|研究报告|调查报告|分析报告|报告|事件时间线|时间线|时序梳理|研究备忘录|备忘录|交付物|综述)(?:的)?\s{0,4}(?:生成|起草|合成|撰写|整理|输出|汇总|总结|梳理|编制|编写|制作)/;

// ---------------------------------------------------------------------------
// R17 Left-Hand Imperative Command-Head Anchoring (R16-1-F1..F2, R16-2-F1..F3, C1-R16-F1..F2, C2-R16-F1)
// ---------------------------------------------------------------------------

// `把/将 <GraphNP> 确认(一下)?` BA-construction governance — tested ONLY on a stripped command clause (anchored `^` + end-of-clause)
const ZH_BA_CONFIRM_GOVERNANCE_RE =
  /^(?:把|将)\s{0,2}(?:(?:这条|这根|这段|那条|那根|那段|它)|(?:(?:这条|这根|这段|这个|那条|那根|那段|那个|该|此|当前|选中|所选)(?:的)?\s{0,2})?(?:(?:待考|待核|冲突|矛盾|张力|假设|牵强|因果|跨源|未确认|已确认|已核实|虚线|实线)(?:的)?\s{0,2}){0,2}(?:节点|实体|连线|关系|边|三元组|假设|张力|虚线|实线|(?:REL|TR)-\d{1,8}(?!\d)))\s{0,2}(?:确认(?:\s{0,2}一下)?|标为|标记为|设为|改为|转为)(?:\s{0,2}(?:(?:为|成)\s{0,2})?(?:已核实|已确认|已验证)(?:(?:的)?\s{0,2}(?:实线|事实|观察事实|状态))?)?(?=\s{0,4}(?:吗)?\s{0,4}[。！？.!?]{0,4}$)/i;

// Governance mutation verb tokens (scope gate for the non-imperative guard)
const EN_GOVERNANCE_GUARD_VERB_RE =
  /\b(?:merge|combine|unify|consolidate|deduplicate|rename|relabel|retype|reclassify|delete|remove|dismiss|drop|reject|promote|solidify|confirm|adjudicate|adopt|approve|uphold|overrule|verify|mark|set|change|connect|link)\b/i;
const ZH_GOVERNANCE_GUARD_VERB_RE =
  /确认|裁决|采纳|核准|批准|否决|采信|升格|删|移除|剔除|忽略|驳回|合并|归并|重命名|改名|改类|转为|改为|设为|标为|标记为|添加关系|新增连线|建立连线/;

// Governance mutation verb tokens that may head an English imperative clause (scan set for left-hand anchoring)
const EN_IMPERATIVE_GOVERNANCE_VERB_RE =
  /\b(?:merge|combine|unify|consolidate|deduplicate|rename|relabel|retype|reclassify|change|delete|remove|dismiss|drop|reject|promote|solidify|confirm|adjudicate|adopt|approve|uphold|overrule|verify|mark|set|add|create|build|connect|link)\b/i;

// Allowed English imperative lead-ins before a governance verb (polite / sequencing / 2nd-person request frames)
const EN_COMMAND_LEAD_RE =
  /^(?:(?:please|kindly|now|then|also|just|ok|okay|so|first|next|finally|and)\s{0,4},?\s{1,4}|go\s{1,4}ahead\s{1,4}and\s{1,4}|let['\u2019]s\s{1,4}|let\s{1,4}us\s{1,4}|(?:can|could|would|will)\s{1,4}you\s{1,4}|help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?|i\s{1,4}(?:want|need|would\s{1,4}like)\s{1,4}(?:you\s{1,4})?to\s{1,4}|i['\u2019]d\s{1,4}like\s{1,4}(?:you\s{1,4})?to\s{1,4}|we\s{1,4}(?:want|need)\s{1,4}(?:you\s{1,4})?to\s{1,4}){0,6}/i;

// Allowed Chinese imperative lead-ins (polite 2nd-person request frames & slice-evidence frames; NEVER `请问`)
const ZH_COMMAND_LEAD_RE =
  /^(?:(?:请(?!问)(?:你|您)?|麻烦(?:你|您)?|劳驾|能否|可否|可以|能不能|可不可以|你能|您能|你可以|您可以|能够|能|帮忙|帮我们|帮我|替我们|替我|给我们|给我|现在|先|再|直接|马上|立即|立刻|然后|那就|就|也|(?:使用|用|结合|基于|通过|引用|根据|依据)\s{0,2}(?:(?:这些|该|这个|当前)?切片(?:\s{0,2}SLC-\d{1,8}(?:\s{0,2}[、,，和与及]\s{0,2}SLC-\d{1,8}){0,4})?|SLC-\d{1,8}(?:\s{0,2}[、,，和与及]\s{0,2}SLC-\d{1,8}){0,4})\s{0,2}[，,]?\s{0,2}(?:来|去)?)\s{0,2}){0,6}/i;

// Negated governance (`do not / don't / cannot / never ... <verb>`, `不要/先别/请勿/不能/无法 ... <verb>`)
const EN_NEGATED_GOVERNANCE_RE =
  /\b(?:do\s{1,4}not|don['\u2019]?t|does\s{1,4}not|doesn['\u2019]?t|did\s{1,4}not|didn['\u2019]?t|can\s{0,4}not|can['\u2019]t|could\s{1,4}not|couldn['\u2019]?t|should\s{1,4}not|shouldn['\u2019]?t|would\s{1,4}not|wouldn['\u2019]?t|will\s{1,4}not|won['\u2019]t|must\s{1,4}not|mustn['\u2019]?t|need\s{1,4}not|needn['\u2019]?t|never|not\s{1,4}to|no\s{1,4}need\s{1,4}to)\s{1,4}(?:(?:please|yet|ever|just|actually|really|now|go\s{1,4}ahead\s{1,4}and|be\s{1,4}able\s{1,4}to|able\s{1,4}to|(?:want|wish|intend|plan|mean|need|have|try)\s{1,4}to)\s{1,4}){0,2}(?:confirm|adjudicate|adopt|approve|uphold|overrule|verify|promote|solidify|delete|remove|dismiss|drop|reject|merge|combine|unify|consolidate|deduplicate|rename|relabel|retype|reclassify|mark|set|change|link|connect)\b/i;
const ZH_NEGATED_GOVERNANCE_RE =
  /(?:(?<![能可要用需该应])(?:不要|不用|不必|不需要|不能|不可以|不可|不该|不应该|不应|不准|不得)|无需|无须|毋须|无法|没法|没办法|(?<![识区类分特个级性差辨告派鉴])别|请勿|切勿|勿|禁止|(?<!有)没有|并未|尚未|还未|未曾|暂不|暂时不|暂缓|推迟|延后|搁置|(?<![能可要用需该应是有存])不)\s{0,2}(?:(?:再|先|急着|着急|直接|马上|立即|立刻|随便|轻易|贸然|去|想|打算|准备|会|愿意|希望|要)\s{0,2}){0,2}(?:(?:把|将)\s{0,2}[^\n，,。！？]{1,40}?\s{0,2})?(?:确认|裁决|采纳|核准|批准|否决|核实|验证|采信|升格|删除|删掉|删了|删去|删|移除|剔除|忽略|驳回|合并|归并|重命名|改名|改类|转为|改为|设为|标为|标记为)/;

// Unquoted wh-interrogative words (questions about governance are read-only)
const EN_WH_INTERROGATIVE_WORD_RE =
  /\b(?:why|how|where|who|whom|whose|when|whether|(?:what|which)(?!\s{1,4}slices?\b))\b/i;
const ZH_WH_INTERROGATIVE_WORD_RE =
  /什么|哪些|哪个|哪条|哪根|哪份|哪段|哪里|哪儿|谁|多少|为什么|为何|怎么|怎样|如何/;

// Deliberative / conditional governance (`should we ...`, `是否/是不是/要不要/应该 ...`, `如果 ...`)
const EN_DELIBERATIVE_GOVERNANCE_RE =
  /\b(?:should|shall|ought\s{1,4}to|must)\s{1,4}(?:we|i|they|you|it|the|this|that|these|those|our)\b|\b(?:do|does|did)\s{1,4}(?:we|i|you|they)\s{1,4}(?:need|have|want)\s{1,4}to\b|\bis\s{1,4}it\s{1,4}(?:ok|okay|safe|wise|necessary|worth|appropriate|right|better|possible)\b|\bwhether\s{1,4}to\b/i;
const ZH_DELIBERATIVE_GOVERNANCE_RE =
  /是否|是不是|要不要|该不该|应不应该|应不应|需不需要|值不值得|应该|应当|有没有必要|有必要吗|如果|假如|假若|倘若/;
const EN_CONDITIONAL_CLAUSE_HEAD_RE =
  /^(?:if|once|suppose|supposing|assuming|unless|in\s{1,4}case)\b/i;
const ZH_CONDITIONAL_CLAUSE_HEAD_RE = /^(?:要是|万一|一旦|若是|若)/;

// Clause-initial interrogatives evaluated on the raw head AND every scope/polite-stripped sub-clause (Branch 1)
const EN_CLAUSE_INITIAL_INTERROGATIVE_RE =
  /^(?:is|are|was|were|does|do|did|has|have|had|should|shall|(?:can|could|would|will|may|might)(?=\s{1,4}(?!(?:you|we|i|u|please|it\s{1,4}be)\b)[a-z0-9#"'\u201c])|(?:(?:please\s{1,4})?(?:tell\s{1,4}(?:me|us)\s{1,4})?)?(?:what|which|why|how|where|who|whom|whose|when|whether)(?!\s{1,4}slices?\b))\b/i;
const ZH_CLAUSE_INITIAL_INTERROGATIVE_RE =
  /^(?:请问\s{0,2})?(?:为什么|为何|怎么|怎样|如何|什么是|是什么|有哪些|哪些(?!\s{0,2}(?:切片|素材))|哪个(?!\s{0,2}(?:切片|素材))|哪条(?!\s{0,2}(?:切片|素材))|哪根|哪份|哪段(?!\s{0,2}(?:切片|素材))|哪里|哪儿|存在什么|存在哪些|有什么|什么(?!\s{0,2}(?:切片|素材))|谁|多少|是否|有没有|有无|是不是|要不要|该不该|应不应该|需不需要)/;

// `summarize the contradictions in/from the <source> report` — epistemic audit over a source report, NOT a new deliverable (C2-R16-F2)
const EN_EPISTEMIC_SOURCE_REPORT_SUMMARY_RE =
  /\b(?:summari[sz]e|distill|compile|outline)\s{1,4}(?:(?:all|the|our|these|those|any|key|main|major)\s{1,4}){0,3}(?:[a-z-]{1,20}\s{1,4}){0,2}(?:contradictions|tensions|anomalies|discrepancies|conflicts|gaps|inconsistencies|blind\s{0,4}spots|hypotheses)\s{1,4}(?:(?:and|&)\s{1,4}(?:[a-z-]{1,20}\s{1,4}){0,1}(?:contradictions|tensions|anomalies|discrepancies|conflicts|gaps|inconsistencies)\s{1,4})?(?:in|from|within|across|inside|of)\s{1,4}(?:the|this|that|these|those|our)\s{1,4}(?:[a-z0-9#-]{1,24}\s{1,4}){0,3}(?:reports?|logs?|memos?|briefs?|documents?|notes?)\b(?![^\n]{0,60}\b(?:into|as)\s{1,4}(?:an?\s{1,4}|the\s{1,4}|our\s{1,4})?(?:[a-z-]{1,20}\s{1,4}){0,3}(?:report|brief|memo|framework|timeline|summary|deliverable)\b)/i;

function inferDeliverableKindFromPrompt(prompt: string): DeliverableKind {
  const head = sliceClassifierHead(prompt);
  if (!head) return 'custom';
  if (/\btimeline\b|\bchronolog|时间线|时序/i.test(head)) {
    return 'timeline';
  }
  if (/\bdesign\s+brief\b|\bintervention\b|\baction\s+brief\b|设计简报|干预/i.test(head)) {
    return 'design';
  }
  if (
    /\bcontradictions?\b|\btensions?\s*(?:&|and)\s*blindspots?\b|\btensions?\s+(?:report|brief|summary)\b|矛盾报告|张力报告|张力[^\n]{0,25}盲区/i.test(
      head,
    )
  ) {
    return 'contradictions';
  }
  if (/\bframework\b|研究框架|分析框架|框架/i.test(head)) {
    return 'framework';
  }
  return 'custom';
}

function isOntologyInductionPrompt(prompt: string): boolean {
  const head = sliceClassifierHead(prompt);
  if (!head || /^请问/.test(head)) return false;
  if (
    EN_NEGATED_GOVERNANCE_RE.test(head) ||
    /\b(?:do\s{1,4}not|don['\u2019]?t|never|not\s{1,4}yet)\b|不要|不用|不必|先别|请勿|切勿|暂不/i.test(
      head,
    )
  ) {
    return false;
  }
  return collectCommandClauses(head).some((clause) => {
    const en = stripEnglishCommandLead(clause);
    const zh = stripChineseCommandLead(clause);
    return (
      /^(?:induce|propose|discover|derive|generate|build|construct)\b[^\n.!?]{0,48}\b(?:lenses|ontology(?:\s{1,4}(?:framework|schema|structure|model))?)\b/i.test(
        en,
      ) ||
      /^(?:从(?:当前|已)?(?:聚焦|选中|选定)(?:的)?(?:切片|线索)\s{0,2}|(?:根据|基于|结合)(?:这些|当前|上述|已有)?(?:切片|线索|材料|文献)\s{0,2})?(?:归纳|生成|冷启动|提取|构建|建立|搭建)[^\n。！？]{0,28}(?:透镜|视角|本体框架|本体结构|本体模型)/.test(
        zh,
      )
    );
  });
}

function isKnowledgeGraphBuildPrompt(prompt: string): boolean {
  const head = sliceClassifierHead(prompt);
  if (!head || /^请问/.test(head)) return false;
  if (
    EN_NEGATED_GOVERNANCE_RE.test(head) ||
    /\b(?:do\s{1,4}not|don['\u2019]?t|never|not\s{1,4}yet)\b|不要|不用|不必|先别|请勿|切勿|暂不/i.test(
      head,
    )
  ) {
    return false;
  }
  // Never match single-edge governance ("build/create/add an edge between X and Y")
  if (
    matchesEnAddEdgeBetweenPattern(head) ||
    /(?:之间|从[^\n，,。！？]{1,24}到)[^\n。！？]{0,20}(?:添加|新增|建立|创建)(?:关系|连线|边|三元组)/.test(
      head,
    )
  ) {
    return false;
  }
  if (detectStage03KgBuildIntent(head)) {
    return true;
  }
  return collectCommandClauses(head).some((clause) => {
    const en = stripEnglishCommandLead(clause);
    const zh = stripChineseCommandLead(clause);
    return (
      /^(?:one[-\s]?click\s{1,4})?(?:re[-\s]?build|re[-\s]?extract|re[-\s]?generate|build|extract|generate|construct|populate|refresh)\b[^\n.!?]{0,56}\b(?:knowledge\s{1,4}graph|kg\b|(?:(?:the|our|this|current|project|full|entire|stage\s{0,2}0?3)\s{1,4}){0,2}graph\b(?!\s{1,4}(?:filter|highlight|deliverable|report|brief|memo)\b)|(?:(?:all|the|canonical|grounded|observed)\s{1,4}){0,2}(?:entities|nodes)\s{0,4}(?:,|&|\band\b|\bwith\b|\bplus\b)\s{0,4}(?:(?:all|the|observed|directed|canonical)\s{1,4}){0,2}(?:relations|relationships|edges|triples|links))\b/i.test(
        en,
      ) ||
      /^(?:从[^\n，,。！？]{0,24}(?:切片|线索|文献|论文|材料)\s{0,2}[，,]?\s{0,2}|(?:根据|基于|结合|针对)[^\n，,。！？]{0,24}(?:切片|线索|材料|文献|论文|数据源)\s{0,2}[，,]?\s{0,2})?(?:一键\s{0,2})?(?:(?:开始|立即|直接|自动)\s{0,2})?(?:(?:重新|再次)\s{0,2})?(?:建图(?=$|[。！？.!?\s]|吗|吧)|(?:构建|提取|抽取|生成|建立|搭建|填充|重建|刷新)[^\n。！？]{0,30}(?:知识图谱|图谱|(?:规范)?(?:实体|节点)(?:与|和|及|以及|、)(?:观测)?(?:关系|连线|三元组)))/.test(
        zh,
      )
    );
  });
}

function isOntologyEvolutionPrompt(prompt: string): boolean {
  const head = sliceClassifierHead(prompt);
  if (!head || /^请问/.test(head)) return false;
  if (
    isPureLensSwitchCommand(head, 'ontology') ||
    isBareSelfOrDeicticLensSwitchPrompt(head, 'ontology')
  ) {
    return false;
  }
  return collectCommandClauses(head).some(
    (clause) =>
      /^(?:(?:add|create|define|introduce|evolve|extend)\b[^\n.!?]{0,40}\b(?:(?:custom|new)\s{1,4}type|entity\s{1,4}type|relation\s{1,4}type|dimension|concept|category|ontology(?:\s{1,4}type)?)\b|reframe\b[^\n.!?]{0,30}\b(?:ontology|schema|lenses?)\b|explore\s{1,4}another\s{1,4}angle\b)/i.test(
        stripEnglishCommandLead(clause),
      ) ||
      /^(?:新增|添加|增加|创建|定义|引入|扩展|补充|演化|重构|重塑)[^\n。！？]{0,20}(?:自定义)?(?:实体类型|关系类型|维度|概念|本体|透镜|视角)/.test(
        stripChineseCommandLead(clause),
      ),
  );
}

function isCoreDeliverableSynthesisPrompt(head: string): boolean {
  if (!head) return false;
  if (isKnowledgeGraphBuildPrompt(head)) return false;
  if (
    /\b(?:rewrite|revise|update|refine|expand)\s{1,4}section\s{1,4}(?:#?\d{1,3}|"[^"\n]{1,120}")/i.test(
      head,
    ) ||
    /(?:改写|重写|修改|润色|扩写)\s{0,4}第\s{0,4}[0-9一二三四五六七八九十]{1,4}\s{0,4}[节章段]/.test(
      head,
    )
  ) {
    return true;
  }
  if (
    /\b(?:create|build|add|define|introduce)\s{1,4}(?:(?:an?|the|new|custom|observed|tension|hypothesis)\s{1,4}){0,4}(?:entity|entities|relation|relations|edge|edges|link|links|triple|triples|node|nodes|dimension|dimensions|type|types|lens|lenses)\b/i.test(
      head,
    )
  ) {
    return false;
  }
  return (
    (/\b(?:draft|generate|synthesize|write|compose|produce|create|build|consolidate|combine|unify|compile|summarize|summarise|distill)\b[^\n]{0,70}\b(?:research\s{1,4}framework|analytical\s{1,4}framework|framework|design\s{1,4}brief|intervention\s{1,4}brief|action\s{1,4}brief|contradictions?\s{1,4}(?:report|brief|summary)|tensions?\s{0,4}(?:&|and)\s{0,4}blindspots?|tensions?\s{1,4}(?:report|brief|summary)|chronological\s{1,4}timeline|event\s{1,4}timeline|timeline|field\s{1,4}memo|synthesis\s{1,4}memo|deliverables?|report|brief|memo)\b/i.test(
      head,
    ) &&
      !EN_EPISTEMIC_SOURCE_REPORT_SUMMARY_RE.test(head)) ||
    ZH_VO_DELIVERABLE_SYNTHESIS_RE.test(head) ||
    ZH_VO_SHULI_DELIVERABLE_RE.test(head) ||
    ZH_OV_DELIVERABLE_SYNTHESIS_RE.test(head) ||
    detectStage04SynthesisIntent(head, 'studio') !== null
  );
}

function isCoreGraphGovernanceMutationPrompt(head: string): boolean {
  if (!head) return false;

  const hasExplicitGraphElementNoun =
    /\b(?:nodes?|entities|entity|edges?|links?|relations?|triples?|REL-\d+|TR-\d+)\b|节点|实体|连线|关系|三元组|实线|虚线/i.test(
      head,
    );
  const hasExplicitGraphTarget =
    hasExplicitGraphElementNoun || /\bgraph\b|图谱/i.test(head);
  const hasEvidenceBackingSlicePhrase =
    /\b(?:using|with|from|backed(?:\s{1,4}by)?|via|citing)\s{1,4}(?:(?:the\s{1,4})?slices?\b|SLC-\d+\b)|(?:引用|使用|结合|基于|根据)\s{0,2}切片/i.test(
      head,
    );

  if (
    /\b(?:slices?|curate|sources?)\b|切片|筛选页|素材/i.test(head) &&
    !hasExplicitGraphTarget &&
    !hasEvidenceBackingSlicePhrase
  ) {
    return false;
  }

  // Exclude deliverable synthesis targets even when graph nodes/edges/实线/虚线 are cited as inputs
  if (
    /\b(?:into|to\s+(?:produce|generate|draft|create|build|write|synthesize))\s+(?:(?:an?\s+|our\s+|the\s+)[\w\s&-]{0,25}\b(?:framework|brief|report|timeline|memo|deliverables?)|[\w\s&-]{0,25}\b(?:research\s+framework|analytical\s+framework|framework|design\s+brief|intervention\s+brief|action\s+brief|contradictions?\s+(?:report|brief|summary)|tensions?\s+(?:report|brief|summary)|chronological\s+timeline|event\s+timeline|timeline|field\s+memo|synthesis\s+memo|deliverables?))\b/i.test(
      head,
    ) ||
    /\b(?:draft|generate|synthesize|write|compose|produce|compile|summarize|summarise|distill)\b[^\n]{0,70}\b(?:research\s+framework|analytical\s+framework|framework|design\s+brief|intervention\s+brief|action\s+brief|contradictions?\s+(?:report|brief|summary)|tensions?\s*(?:&|and)\s*blindspots?|tensions?\s+(?:report|brief|summary)|chronological\s+timeline|event\s+timeline|timeline|field\s+memo|synthesis\s+memo|deliverables?|report|brief|memo)\b/i.test(
      head,
    ) ||
    /(?:生成|起草|输出|撰写|合成|整理|形成|汇总|总结|整合成|合并成|汇总成|编制|编写|制作)[^\n]{0,20}(?:研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|研究报告|调查报告|分析报告|报告|事件时间线|时间线|时序梳理|研究备忘录|备忘录|交付物|综述)(?!\s{0,2}(?:中|里|内)(?:的)?)/i.test(
      head,
    ) ||
    ZH_VO_SHULI_DELIVERABLE_RE.test(head) ||
    ZH_OV_DELIVERABLE_SYNTHESIS_RE.test(head) ||
    (!hasExplicitGraphElementNoun &&
      /\b(?:research\s+framework|analytical\s+framework|framework|design\s+brief|intervention\s+brief|action\s+brief|contradictions?\s+(?:report|brief|summary)|tensions?\s*(?:&|and)\s*blindspots?|tensions?\s+(?:report|brief|summary)|chronological\s+timeline|event\s+timeline|timeline|field\s+memo|synthesis\s+memo|deliverables?)\b|研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|报告|事件时间线|时间线|时序梳理|研究备忘录|备忘录|交付物|综述/i.test(
        head,
      ))
  ) {
    return false;
  }

  // R17 (R16-2-F2, C2-R16-F1): negated / wh-interrogative / deliberative / conditional governance is NEVER a mutation command
  if (isNonImperativeGovernanceForm(head)) {
    return false;
  }

  // R17 (R16-1-F1, R16-2-F1..F2, C1-R16-F1, C2-R16-F1): English mutation verbs must stand at the left-hand imperative
  // command head (after polite/scope prefixes), and `confirm`/`verify`/`确认` (+ `把/将 <GraphNP> 确认`) must match AT the
  // stripped command head AND end-of-clause — never inside declarative subject+verb or 3rd-person modal clauses.
  return (
    (hasEnglishImperativeGovernanceHead(head) &&
      matchesEnglishGovernanceMutationPatterns(head)) ||
    isAnchoredEnConfirmGovernance(head) ||
    isAnchoredEnVerifyGovernance(head) ||
    (matchesChineseGovernanceMutationPatterns(head) &&
      hasChineseGovernanceCommandHead(head)) ||
    isAnchoredZhConfirmGovernance(head) ||
    detectStage03GovernanceAdjudicationIntent(head, 'studio')
  );
}

// English graph-governance mutation patterns (excluding `confirm`/`verify`, which are command-head anchored separately)
function matchesEnglishGovernanceMutationPatterns(head: string): boolean {
  return (
    /\b(?:merge|combine|unify|consolidate|deduplicate)\b[\s\S]{0,80}\b(?:nodes?|entities|entity|duplicates?)\b/i.test(
      head,
    ) ||
    /\b(?:merge|combine|unify)\b\s+(?![^\n]{0,120}\b(?:slices?|sources?|curate|framework|brief|report|timeline|memo|deliverables?|facts?|evidence|findings?)\b)[^\n]{1,80}?\s+\b(?:into|with)\b\s+/i.test(
      head,
    ) ||
    /\b(?:rename|relabel)\b[\s\S]{0,80}\b(?:nodes?|entities|entity)\b/i.test(
      head,
    ) ||
    /\b(?:rename|relabel)\b\s+[^\n]{1,80}?\s+\b(?:to|as)\b\s+/i.test(head) ||
    /\b(?:retype|reclassify|change\s+(?:the\s+)?type\s+of)\b[\s\S]{0,80}\b(?:nodes?|entities|entity|to|as)\b/i.test(
      head,
    ) ||
    /\b(?:delete|remove|dismiss|drop|reject)\b[\s\S]{0,80}\b(?:nodes?|entities|entity|edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|leads?|observed\s+(?:edges?|links?|relations?|facts?)|REL-\d+|TR-\d+)\b/i.test(
      head,
    ) ||
    /\b(?:promote|solidify)\b[\s\S]{0,80}\b(?:edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|leads?|observed|REL-\d+|TR-\d+)\b/i.test(
      head,
    ) ||
    /\b(?:mark|set|change)\s{1,4}(?:this|it|that|selected|current)\s{1,4}(?:to|as|into)\s{1,4}(?:(?:an?|the)\s{1,4})?(?:confirmed\s{1,4}|verified\s{1,4})?(?:observed|fact|solid|tensions?|hypothes[ei]s)\b/i.test(
      head,
    ) ||
    /\b(?:mark|set|change)\b[^\n]{0,60}\b(?:edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|leads?|REL-\d+|TR-\d+)\b[^\n]{0,40}\b(?:to|as|into)\s{1,4}(?:(?:an?|the)\s{1,4})?(?:confirmed\s{1,4}|verified\s{1,4})?(?:observed|fact|solid|tensions?|hypothes[ei]s)\b/i.test(
      head,
    ) ||
    matchesEnAddEdgeBetweenPattern(head)
  );
}

// Chinese graph-governance mutation patterns (excluding `确认` governance targets, which are command-head anchored separately)
function matchesChineseGovernanceMutationPatterns(head: string): boolean {
  return (
    /(?:重命名|改名|改类|修改(?:(?:这个|那个|当前|选中)?(?:节点|实体))?类型|归类为|(?:转为|改为|设为|标为|标记为)(?:已确认|已核实|已验证)?(?:实线|事实|观察事实|张力|矛盾|因果假设|假设|已核实|已确认|已验证)|采信为(?:实线|事实|已确认|已核实)|升格为|添加关系|新增连线|建立连线)/.test(
      head,
    ) ||
    /(?:合并|归并|删掉|删除|移除|剔除|忽略|驳回|采信|确认为(?!什么|何))[\s\S]{0,30}(?:节点|实体|连线|关系|边|三元组|假设|张力|虚线|实线|图谱|REL-\d+|TR-\d+)/i.test(
      head,
    ) ||
    /(?:节点|实体|连线|关系|边|三元组|假设|张力|虚线|实线|REL-\d+|TR-\d+)[\s\S]{0,20}(?:合并|归并|删掉|删除|移除|剔除|忽略|驳回|采信|确认为(?!什么|何)|标为|标记为|设为|改为|转为|升格)/i.test(
      head,
    ) ||
    (matchesZhMergeIntoPattern(head) &&
      !/(?:切片|素材|框架|简报|报告|时间线|备忘录|交付物|综述)/.test(head))
  );
}

function matchesEnAddEdgeBetweenPattern(head: string): boolean {
  if (
    !/\b(?:edge|link|relation|triple)\b/i.test(head) ||
    !/\b(?:between|from|to)\b/i.test(head)
  ) {
    return false;
  }
  let offset = 0;
  while (offset < head.length) {
    const sub = head.slice(offset);
    const m = /\b(?:add|create|build|connect)\b/i.exec(sub);
    if (!m || m.index === undefined) return false;
    const idx = offset + m.index;
    const window = head.slice(idx, Math.min(head.length, idx + 120));
    if (
      /^(?:add|create|build|connect)\b[\s\S]{0,30}\b(?:an?\s{1,4})?(?:observed\s{1,4}|tension\s{1,4}|hypothesis\s{1,4})?(?:edge|link|relation|triple)\b[\s\S]{0,40}\b(?:between|from|to)\b/i.test(
        window,
      )
    ) {
      return true;
    }
    offset = idx + Math.max(1, m[0].length);
  }
  return false;
}

function matchesZhMergeIntoPattern(head: string): boolean {
  if (!/(?:合并|归并)/.test(head) || !/(?:到|至|入)/.test(head)) {
    return false;
  }
  let offset = 0;
  while (offset < head.length) {
    const sub = head.slice(offset);
    const m = /合并|归并/.exec(sub);
    if (!m || m.index === undefined) return false;
    const mIdx = offset + m.index;
    const after = head.slice(mIdx, Math.min(head.length, mIdx + 140));
    if (
      /^(?:合并|归并)\s{0,4}[^\n，,。！？]{1,60}?\s{0,4}(?:到|至|入)\s{0,4}[^\s\n，,。！？]/.test(
        after,
      )
    ) {
      return true;
    }
    if (
      /^(?:合并|归并)\s{0,4}(?:到|至|入)\s{0,4}[^\s\n，,。！？]/.test(after)
    ) {
      const before = head.slice(Math.max(0, mIdx - 68), mIdx);
      let clauseBefore = before;
      for (let i = before.length - 1; i >= 0; i--) {
        if ('\n，,。！？'.includes(before[i]!)) {
          clauseBefore = before.slice(i + 1);
          break;
        }
      }
      if (/(?:把|将)\s{0,4}[^\s\n，,。！？]/.test(clauseBefore)) {
        return true;
      }
    }
    offset = mIdx + 2;
  }
  return false;
}

const EN_PREPOSITIONAL_START_RE =
  /^(?:(?:please|now)\s{1,4}(?:,\s{0,4})?)?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4}(?:please\s{1,4})?)?(?:in|under|within|using|use|with|according\s{1,4}to|from|based\s{1,4}on|on|for)\s{1,4}/i;

const EN_SCOPE_BOUNDARY_NOUN_RE =
  /\b(?:lens(?:es)?|projects?|workspaces?|studies|study|cases?|stages?|graphs?|canvas|views?)\b/i;

const EN_POLITE_MODAL_HELP_PREFIX_RE =
  /^(?:(?:please|now)\s{1,4}(?:,\s{0,4})?)?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4}(?:please\s{1,4})?)?(?:(?:please\s{1,4})?help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?)?/i;

const EN_COMPOUND_SWITCH_PREFIX_RE =
  /^(?:(?:please|now)\s{1,4}(?:,\s{0,4})?)?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4}(?:please\s{1,4})?)?(?:(?:in|for|within|on)\s{1,4}(?:(?:this|the|our)\s{1,4}(?:(?:current|active)\s{1,4})?|(?:current|active)\s{1,4})(?:project|workspace|study|case)(?:\s{0,4},\s{0,4}|\s{1,4}))?(?:(?:please|now)\s{1,4}(?:,\s{0,4})?)?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4}(?:please\s{1,4})?)?(?:(?:please\s{1,4})?help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?)?(?:switch|change|set|activate|apply|select|use)\s{1,4}/i;

const EN_ANALYTICAL_VERB_WORD_RE =
  /^(?:audit(?!\s{1,4}(?:chain\s{1,4})?lens(?:es)?\b)|check|analyze|compare|contrast|trace|validate|corroborate|cross[-\s]?check|analyse|inspect|investigate|diagnose|spot|find|identify|surface|evaluate|assess|summarize|summarise|outline|explain|describe|clarify|elaborate|review|examine|determine|see|infer|detect|uncover|(?:walk|talk)\s{1,4}(?:(?:me|us)\s{1,4})?through|talk\s{1,4}about|break\s{1,4}(?:(?:it|this|that|them)\s{1,4})?down|look\s{1,4}(?:(?:closely|carefully)\s{1,4})?(?:at|into|for|over|through)|(?:take|have)\s{1,4}a\s{1,4}(?:closer\s{1,4}|quick\s{1,4}|brief\s{1,4})?look|give\s{1,4}(?:(?:me|us)\s{1,4})?(?:an?\s{1,4})?(?:(?:quick|brief|short|detailed)\s{1,4})?(?:overview|summary|breakdown|explanation|analysis|assessment|rundown)|(?:run|perform|conduct|do)\s{1,4}(?:an?\s{1,4}|the\s{1,4})?(?:[\w-]{1,20}\s{1,4}){0,3}(?:analysis|audit|check|diagnosis|inspection|review|assessment|evaluation|investigation)|tell\s{1,4}(?:me|us|if|whether|what|why|how|which|where|who|when)|what|why|how|where|which|who|when|whether|is|are|was|were|does|do|did|has|have|had|should|(?:can|could|would|will|may)(?!\s{1,4}(?:you|we|i)\b))\b/i;

const EN_DIRECT_POLITE_MODAL_RE =
  /^(?:(?:please|now|kindly)\s{1,4}(?:,\s{0,4})?)?(?:can|could|would|will|may)\s{1,4}you\b|^(?:please|kindly)\s{1,4}/i;

const ZH_DIAG_YN_MARKER_RE = /是否|有没有|有无|是不是|存不存在/;
const ZH_DIAG_COMPLEMENT_MARKER_RE =
  /是否|有没有|有无|是不是|存不存在|什么|哪些|哪个|哪里|哪儿|为什么|怎么|如何|多少/;
const ZH_DIAG_MATRIX_VERB_RE =
  /确认|核实|验证|看看|看下|看一看|查查|查一下|告诉(?:我|我们)|了解(?:一下)?/;
const ZH_CLAUSE_BREAK_RE = /[\n。！？]/;

const ZH_ANALYTICAL_WITH_CONTEXT_RE =
  /^(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我|帮我们|替我们|给我|给我们)\s{0,2})?(?:(?:(?:(?:把|将|从|由)[^\n，,。！？]{0,34}?)?(?:切换到|切换至|切换为|切到|切至|换到|换至|换成|改为|改成|设为|设成|切换|启用|应用|选择|使用)(?:[^\n，,。！？]{0,26}?(?:透镜|视角)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}(?:\s{0,2}[（(][^\n）)]{1,30}[）)])?\s{0,4}(?:[，,]\s{0,4})?(?:(?:并|并且|再|然后|同时|顺便|来|去|以|以便)\s{0,4})?|[^\n，,。！？]{1,28}?(?:[，,]\s{0,4}(?:(?:并|并且|再|然后|同时|顺便|来|去|以|以便)\s{0,4})?|\s{0,4}(?:并|并且|再|然后|同时|顺便|来|去|以|以便)\s{0,4}))|(?:在|基于|结合|根据|围绕|针对)(?:[^\n，,。！？]{1,30}?(?:视角|透镜|课题|项目|工作区|图谱|阶段)(?:下|中|里|内|上|基础上)?[，,\s]{0,4}|[^\n，,。！？透镜视角]{1,24}?[，,]\s{0,4})|(?:基于|结合|根据)[^\n，,。！？透镜视角]{1,24}?\s{0,4}|从[^\n，,。！？切换改设]{1,26}?(?:视角|透镜|角度|层面)(?:下|中|里|内|出发|来看)?[，,\s]{0,4}(?!\s{0,2}(?:切换|切到|切至|换到|换至|换成|改为|改成|设为|设成))|(?:使用|利用|用|通过|借助|以)[^\n，,。！？]{0,24}?(?:透镜|视角|课题|项目|工作区|图谱)(?:下|中|里|内)?[，,\s]{0,4}(?:(?:并|并且|再|然后|同时|顺便|来|去|以|以便)\s{0,4})?)(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我|帮我们|替我们|给我|给我们)\s{0,2})?(?:(?:并|并且|再|然后|同时|顺便|来|去|以|以便)\s{0,4})?){0,2}(?:(?:进行|开展|做(?:一(?:次|番|个|轮|下|点|份|版)|一下)?|完成)\s{0,4}(?![^\n，,。！？]{0,20}(?:研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|研究报告|调查报告|分析报告|报告|事件时间线|时间线|时序梳理|研究备忘录|备忘录|交付物|综述)(?:的)?\s{0,4}(?:生成|起草|合成|撰写|整理|输出|汇总|总结|梳理|编制|编写|制作))[^\n，,。！？]{0,18}?)?(?:审计|检查|诊断|分析|查看|审视|观察|(?:核实|验证)(?:一下)?(?!\s{0,2}(?:一下\s{0,2})?(?:为|成))|(?<![已未待])确认(?:\s{0,2}一下)?(?!\s{0,2}(?:一下\s{0,2})?(?:(?:为(?!什么|何)|成)|(?:这条|这根|这段|这个|那条|那根|那段|那个|当前|选中|所选|它)(?=\s{0,4}(?:(?:(?:为(?!什么|何)|成)\s{0,2})?(?:已核实|已确认|已验证)(?:(?:的)?\s{0,2}(?:实线|事实|观察事实|状态))?)?\s{0,4}(?:吗)?\s{0,4}(?:[。！？.!?]|$|[，,]?\s{0,2}[（(]?\s{0,2}(?:在|使用|用|结合|基于|通过|引用|根据)[^\n，,。！？.!?确认]{1,24}?(?:视角|透镜|切片|SLC-\d+)\s{0,4}(?:下|中|里|内)?[）)]?\s{0,4}(?:吗)?\s{0,4}[。！？.!?]{0,4}$))|(?:(?:这条|这根|这段|这个|那条|那根|那段|那个|该|此|当前|选中|所选)(?:的)?\s{0,2})?(?:(?:待考|待核|冲突|矛盾|张力|假设|牵强|因果|跨源|未确认|已确认|已核实|虚线|实线)(?:的)?\s{0,2}){0,2}(?:节点|实体|连线|关系|边|三元组|假设|张力|虚线|实线|(?:REL|TR)-\d{1,8}(?!\d))(?=\s{0,4}(?:(?:(?:为(?!什么|何)|成)\s{0,2})?(?:已核实|已确认|已验证)(?:(?:的)?\s{0,2}(?:实线|事实|观察事实|状态))?)?\s{0,4}(?:吗)?\s{0,4}(?:[。！？.!?]|$|(?:为(?!什么|何)|成)|[，,]?\s{0,2}[（(]?\s{0,2}(?:在|使用|用|结合|基于|通过|引用|根据)[^\n，,。！？.!?确认]{1,24}?(?:视角|透镜|切片|SLC-\d+)\s{0,4}(?:下|中|里|内)?[）)]?\s{0,4}(?:吗)?\s{0,4}[。！？.!?]{0,4}$))))|核查|核对|复盘|研判|比对|对比|比较|追踪|追溯|印证|佐证|看看|看下|看一看|排查|寻找|发现|识别|评估|解释|说明|描述|介绍|解读|总结|梳理|概括|概述|讲一下|讲一讲|讲讲|说一下|说一说|说说|谈一下|谈一谈|谈谈|聊一下|聊一聊|聊聊|剖析|盘点|探讨|查一下|查一查|查查|了解一下|了解|告诉(?:我|我们|大家|一下)?|为什么|怎么|如何|什么是|是什么|有哪些|哪些|哪个|哪里|哪儿|存在什么|存在哪些|有什么|什么|多少|谁|是否|有没有|有无|是不是|存不存在)|^(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我|帮我们|替我们|给我|给我们)\s{0,2})?(?:在[^\n，,。！？]{1,24}?(?:课题|项目|工作区)(?:中|里|内)?[，,\s]{0,4})?(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我|帮我们|替我们|给我|给我们)\s{0,2})?(?:(?:把|将|从|由)[^\n，,。！？]{0,30}?)?(?:切换到|切换至|切换为|切换|切到|切至|换到|换至|换成|改为|改成|设为|设成|启用|使用)\s{0,2}[^\s，,。！？.!?视角透镜切换改设从由把将（()）]{2,16}?(?:(?:讲一下|讲一讲|讲讲|说一下|说一说|说说|谈一下|谈一谈|谈谈|聊一下|聊一聊|聊聊|看看|看下|看一看|查一下|查一查)\s{0,2}[^\s，,。！？.!?吗视角透镜（()）][^\n，,。！？.!?吗视角透镜（()）]{0,28}|(?:进行|开展|做(?:一(?:次|番|个|轮|下|点)|一下)?|完成)\s{0,2}[^\n，,。！？.!?视角透镜吗（()）]{0,18}?(?:审计|分析|排查|评估|诊断|检查|核实|验证|核查)|(?:审计|分析|排查|评估|诊断|检查|查看|核实|验证|核查|解释|说明|解读|介绍|梳理|盘点|剖析|对比|比较|追踪|追溯|印证|佐证)(?:一下)?(?!\s{0,2}(?:视角|透镜|吗|切换到|切换至|切换为|切到|切至|换到|换至|换成|改为|改成|设为|设成|[（()）]))\s{0,2}[^\s，,。！？.!?视角透镜吗（()）][^\n，,。！？.!?视角透镜吗（()）]{1,28})(?![^\n，,。！？]{0,24}(?:视角|透镜)["'`\u201d\u2019\u300d\u300f\u300b]{0,4}(?:\s{0,2}[（(][^\n）)]{1,30}[）)])?\s{0,4}(?:吗)?\s{0,4}[。！？.!?]{0,4}$)/;

const ZH_INTERROGATIVE_PATTERN_RE =
  /是什么关系|是什么原因|有哪些(?:问题|矛盾|张力|风险|隐患|盲区|缺口|证据|原因)|存在(?:什么|哪些)(?:问题|矛盾|张力|风险|隐患|盲区|缺口|关系)|为什么/;

const ZH_POLITE_REQUEST_MODAL_RE =
  /^(?:(?:在|从|基于|结合|根据|使用|利用|用|通过)[^\n，,。！？]{1,30}?(?:(?:视角|透镜|课题|项目|工作区|图谱|阶段)(?:下|中|里|内|上)?[，,\s]{0,4}|[，,]\s{0,4}))?(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:能否|可以|能不能|可不可以|麻烦|劳驾|请帮我|请替我|请|能帮我|能够帮我|(?:能|能够)(?=把|将|删|改|合|重|采|转|设|切|高|筛|只|恢|添|导|归|新|起|生|进|开|完|做|编|写|制|梳|汇|总|整|撰|输|确|构|提|抽|建|搭|填|一))/;

const WH_OR_DIAG_INTERROGATIVE_RE =
  /\b(?:what|why|how|where|which|who|when|whether)\b|\b(?:verify|confirm|see|determine|check)\s{1,4}if\b|\b(?:blind\s{0,4}spots?|evidence\s{1,4}gaps?|contradictions?|root\s{1,4}causes?)\b|什么|哪些|哪个|哪儿|哪里|谁|多少|为什么|怎么|如何|是否|有没有|有无|是不是|存不存在|了吗\s{0,4}[？?]$|孤证|断链|盲区|缺口/i;

const POLITE_NON_ANALYTICAL_CMD_VERB_RE =
  /\b(?:rename|relabel|retype|reclassify|delete|remove|drop|dismiss|reject|merge|combine|unify|promote|solidify|link|connect|highlight|clear|reset|restore|filter|focus|scope|narrow|show\s{1,4}only|exclude|unfocus|hide|add|ingest|import|load|pull\s{1,4}in|bring\s{1,4}in|activate|switch|change|set|mark|draft|generate|synthesize|write|compose|produce|create|build|rebuild|re-build|extract|re-extract|populate|construct|refresh|evolve|extend|induce|configure|setup|bind)\b|重命名|改名|改类|修改|归类|删(?:掉|除|了)?|移除|剔除|忽略|驳回|合并|归并|采信|确认为(?!什么|何)|升格|转为|改为|设为|建立连线|新增连线|添加关系|高亮|清除|重置|恢复|筛选|聚焦|过滤|只看|只保留|去掉|排除|添加|导入|加入|补采|引入|加载|切换|切到|切至|换到|换至|换成|启用|新增|增加|创建|定义|扩展|演化|归纳|构建|提取|抽取|重建|重新建图|建图|搭建|建立|填充|起草|生成|撰写|合成|编制|编写|制作|整理|输出|汇总|总结|梳理[^\n，,。！？]{0,20}?(?:事件时间线|时间线|时序梳理|研究框架|分析框架|框架|设计简报|干预简报|简报|矛盾报告|张力报告|研究报告|调查报告|分析报告|研究备忘录|备忘录|交付物|综述)(?!\s{0,2}(?:中|里|内)(?:的)?)|配置模型|绑定模型/i;

function extractAfterEnglishPrepositionalScope(head: string): string[] {
  const prep = EN_PREPOSITIONAL_START_RE.exec(head);
  if (!prep) return [];
  const prepEnd = prep[0].length;
  const maxEnd = Math.min(head.length, prepEnd + 72);
  let clauseEnd = maxEnd;
  for (let i = prepEnd; i < maxEnd; i++) {
    const ch = head[i];
    if (ch === '.' || ch === '!' || ch === '?' || ch === '\n') {
      clauseEnd = i;
      break;
    }
  }
  const window = head.slice(prepEnd, clauseEnd);
  const out: string[] = [];

  const commaIdx = window.indexOf(',');
  if (commaIdx >= 1) {
    const afterComma = head.slice(prepEnd + commaIdx + 1).trimStart();
    if (afterComma) {
      out.push(afterComma);
    }
  }

  let searchOffset = 0;
  while (searchOffset < window.length) {
    const sub = window.slice(searchOffset);
    const m = EN_SCOPE_BOUNDARY_NOUN_RE.exec(sub);
    if (!m || m.index === undefined) break;
    const nounEndInWindow = searchOffset + m.index + m[0].length;
    const rawAfter = head.slice(prepEnd + nounEndInWindow);
    const sepMatch = /^(?:\s{0,4},\s{0,4}|\s{1,4}to\s{1,4}|\s{1,4})/i.exec(
      rawAfter,
    );
    if (sepMatch) {
      const afterNoun = rawAfter.slice(sepMatch[0].length).trimStart();
      if (afterNoun && !out.includes(afterNoun)) {
        out.push(afterNoun);
      }
    }
    searchOffset = nounEndInWindow;
  }

  return out;
}

// Sub-clauses following an English compound switch prefix (`switch to X and/then/to <clause>`, `switch to X, <clause>`)
function extractAfterEnglishCompoundSwitch(head: string): string[] {
  const sw = EN_COMPOUND_SWITCH_PREFIX_RE.exec(head);
  if (!sw) return [];
  const out: string[] = [];
  const swEnd = sw[0].length;
  const maxSw = Math.min(head.length, swEnd + 140);
  let swClauseEnd = maxSw;
  for (let i = swEnd; i < maxSw; i++) {
    const ch = head[i];
    if (ch === '.' || ch === '!' || ch === '?' || ch === '\n') {
      swClauseEnd = i;
      break;
    }
  }
  const swWindow = head.slice(swEnd, swClauseEnd);
  const lowerSw = swWindow.toLowerCase();
  for (const conn of [' and ', ' then ', ' to ']) {
    let pos = lowerSw.indexOf(conn);
    while (pos >= 0) {
      const afterConn = head.slice(swEnd + pos + conn.length).trimStart();
      if (afterConn) out.push(afterConn);
      pos = lowerSw.indexOf(conn, pos + conn.length);
    }
  }
  const commaPos = swWindow.indexOf(',');
  if (commaPos >= 1) {
    const afterComma = head
      .slice(swEnd + commaPos + 1)
      .trimStart()
      .replace(/^(?:and|then)\s{1,4}/i, '');
    if (afterComma) out.push(afterComma);
  }
  return out;
}

// R17: every candidate command clause of a prompt — the raw head, the lens/scope/polite-stripped head, every clause after a
// leading prepositional scope (`Under the X lens, ...`, `In this project, ...`), and every clause after a compound switch.
function collectCommandClauses(head: string): string[] {
  const out: string[] = [];
  const push = (clause: string): void => {
    const t = clause.trim();
    if (t && out.length < 16 && !out.includes(t)) out.push(t);
  };
  push(head);
  const stripped = stripGovernanceLensContext(head);
  push(stripped);
  for (const base of [head, stripped]) {
    if (!base) continue;
    for (const afterPrep of extractAfterEnglishPrepositionalScope(base)) {
      push(afterPrep);
      for (const afterPrep2 of extractAfterEnglishPrepositionalScope(afterPrep)) {
        push(afterPrep2);
      }
    }
    for (const afterSwitch of extractAfterEnglishCompoundSwitch(base)) {
      push(afterSwitch);
    }
  }
  return out;
}

function stripEnglishCommandLead(clause: string): string {
  const m = EN_COMMAND_LEAD_RE.exec(clause);
  return m && m[0].length > 0 ? clause.slice(m[0].length).trimStart() : clause;
}

function stripChineseCommandLead(clause: string): string {
  const m = ZH_COMMAND_LEAD_RE.exec(clause);
  return m && m[0].length > 0 ? clause.slice(m[0].length).trimStart() : clause;
}

function hasChineseGovernanceCommandHead(head: string): boolean {
  if (/^请问/.test(head)) return false;
  return collectCommandClauses(head).some((clause) =>
    /^(?:把|将(?!会|要|被)|(?:(?:这个|那个|这条|那条|当前|选中)?(?:节点|实体|连线|关系|三元组|假设|张力|虚线|实线)|(?:REL|TR)-\d{1,8})?\s{0,2}(?:合并|归并|重命名|改名|改类|修改|归类|删|移除|剔除|忽略|驳回|采信|确认为(?!什么|何)|升格|转为|改为|设为|标为|标记为|添加关系|新增连线|建立连线))/i.test(
      stripChineseCommandLead(clause),
    ),
  );
}

function matchesAtCommandHead(clause: string, re: RegExp): boolean {
  const m = re.exec(clause);
  return m !== null && m.index === 0;
}

// `confirm <GraphNP>` governance ONLY when `confirm` is the imperative head of a stripped command clause (+ end-of-clause)
function isAnchoredEnConfirmGovernance(head: string): boolean {
  if (!/\bconfirm\b/i.test(head)) return false;
  return collectCommandClauses(head).some((clause) =>
    matchesAtCommandHead(stripEnglishCommandLead(clause), EN_CONFIRM_GOVERNANCE_RE),
  );
}

// `verify <GraphNP> as/to <nature>` governance ONLY when `verify` is the imperative head of a stripped command clause
function isAnchoredEnVerifyGovernance(head: string): boolean {
  if (!/\bverify\b/i.test(head)) return false;
  return collectCommandClauses(head).some((clause) =>
    matchesAtCommandHead(stripEnglishCommandLead(clause), EN_VERIFY_GOVERNANCE_RE),
  );
}

// `确认 <GraphNP>` / `把/将 <GraphNP> 确认(一下)` governance ONLY at the stripped Chinese command head (+ end-of-clause)
function isAnchoredZhConfirmGovernance(head: string): boolean {
  if (!head.includes('确认')) return false;
  return collectCommandClauses(head).some((clause) => {
    const core = stripChineseCommandLead(clause);
    return (
      matchesAtCommandHead(core, ZH_CONFIRM_GOVERNANCE_RE) ||
      ZH_BA_CONFIRM_GOVERNANCE_RE.test(core)
    );
  });
}

function hasEnglishImperativeGovernanceHead(head: string): boolean {
  if (!EN_IMPERATIVE_GOVERNANCE_VERB_RE.test(head)) return false;
  return collectCommandClauses(head).some((clause) =>
    // A new sentence can follow a context note. Conjunctions and commas can belong to declarative clauses.
    stripQuotedSpans(clause).split(/[.!?]\s{1,4}(?=[A-Z*>\u2022-])/).some((sentence) =>
      matchesAtCommandHead(
        stripEnglishCommandLead(sentence.replace(/^[*>\u2022-]{1,4}\s{0,2}/, '')),
        EN_IMPERATIVE_GOVERNANCE_VERB_RE,
      ),
    ),
  );
}

function stripQuotedSpans(head: string): string {
  return head.replace(
    /"[^"\n]{0,160}"|\u201c[^\u201d\n]{0,160}\u201d|\u300c[^\u300d\n]{0,160}\u300d|\u300e[^\u300f\n]{0,160}\u300f/g,
    ' ',
  );
}

function isOtherNonGovernanceCommand(head: string): boolean {
  return (
    isOntologyEvolutionPrompt(head) ||
    isOntologyInductionPrompt(head) ||
    isKnowledgeGraphBuildPrompt(head) ||
    isExplicitCurateScoperPrompt(head) ||
    isCoreDeliverableSynthesisPrompt(head) ||
    isCorePresetIngestPrompt(head) ||
    isCoreCanvasHighlightPrompt(head)
  );
}

// R17 (R16-2-F2, C2-R16-F1, C1-R16-F1, R16-1-F1): negated, wh-interrogative, deliberative, or conditional governance phrasing
// (`Please don't delete REL-06`, `不要确认这条假设`, `谁删除了REL-06？`, `我们是否应该删除REL-06？`, `如果确认这条假设，…？`)
// is a read-only question/statement — NEVER a graph mutation.
function isNonImperativeGovernanceForm(head: string, stage: StageId = 'studio'): boolean {
  if (!head) return false;
  const unquoted = stripQuotedSpans(head);
  const hasEnVerb = EN_GOVERNANCE_GUARD_VERB_RE.test(unquoted);
  const hasZhVerb = ZH_GOVERNANCE_GUARD_VERB_RE.test(unquoted);
  if (!hasEnVerb && !hasZhVerb) return false;

  // Stage 01 slice/source curation without an explicit graph target stays with curation-scoper
  if (
    /\b(?:slices?|curate|sources?)\b|切片|筛选页|素材/i.test(unquoted) &&
    !/\b(?:nodes?|entities|entity|edges?|links?|relations?|triples?|hypothes[ei]s|tensions?|REL-\d+|TR-\d+|graph)\b|节点|实体|连线|关系|三元组|实线|虚线|假设|张力|图谱/i.test(
      unquoted,
    )
  ) {
    return false;
  }

  if (
    hasNegatedDirective(unquoted) ||
    hasConditionalOrDeferredQualifier(unquoted) ||
    isReportExplanationOrReadOnlyInquiry(unquoted) ||
    isUnpunctuatedOrExplicitQuestion(unquoted, stage)
  ) {
    return true;
  }

  if (
    EN_NEGATED_GOVERNANCE_RE.test(unquoted) ||
    ZH_NEGATED_GOVERNANCE_RE.test(unquoted) ||
    EN_WH_INTERROGATIVE_WORD_RE.test(unquoted) ||
    ZH_WH_INTERROGATIVE_WORD_RE.test(unquoted) ||
    EN_DELIBERATIVE_GOVERNANCE_RE.test(unquoted) ||
    ZH_DELIBERATIVE_GOVERNANCE_RE.test(unquoted) ||
    /(?:节点|实体|连线|关系|边|假设|张力|它|这个|那个|(?:REL|TR)-\d{1,8})\s{0,2}(?:会不会|(?:之后|以后|后)\s{0,2}(?:还|也)|(?:会|能)(?:影响|导致|造成|改变|解决|保留|破坏|丢失|让|使|有))[^\n。！？?]{0,60}(?:吗|么|[？?])[。！？?!]{0,4}$/i.test(unquoted)
  ) {
    return true;
  }

  return collectCommandClauses(unquoted).some(
    (clause) =>
      EN_CONDITIONAL_CLAUSE_HEAD_RE.test(stripEnglishCommandLead(clause)) ||
      ZH_CONDITIONAL_CLAUSE_HEAD_RE.test(stripChineseCommandLead(clause)),
  );
}

function matchesDirectEnglishAnalytical(clause: string): boolean {
  const pre = EN_POLITE_MODAL_HELP_PREFIX_RE.exec(clause);
  const rest = pre ? clause.slice(pre[0].length).trimStart() : clause;
  if (/^confirm\b/i.test(rest)) {
    return !matchesAtCommandHead(rest, EN_CONFIRM_GOVERNANCE_RE);
  }
  if (/^verify\b/i.test(rest)) {
    return !matchesAtCommandHead(rest, EN_VERIFY_GOVERNANCE_RE);
  }
  return EN_ANALYTICAL_VERB_WORD_RE.test(rest);
}

function matchesEnglishAnalyticalWithContext(head: string): boolean {
  if (matchesDirectEnglishAnalytical(head)) {
    return true;
  }

  for (const afterPrep of extractAfterEnglishPrepositionalScope(head)) {
    if (matchesDirectEnglishAnalytical(afterPrep)) {
      return true;
    }
    for (const afterPrep2 of extractAfterEnglishPrepositionalScope(afterPrep)) {
      if (matchesDirectEnglishAnalytical(afterPrep2)) {
        return true;
      }
    }
  }

  return extractAfterEnglishCompoundSwitch(head).some((afterSwitch) =>
    matchesDirectEnglishAnalytical(afterSwitch),
  );
}

function hasBoundedZhDiagnosticComplement(
  head: string,
  markerRe: RegExp,
): boolean {
  if (!markerRe.test(head)) return false;
  let searchFrom = 0;
  while (searchFrom < head.length) {
    const rel = head.slice(searchFrom).search(ZH_DIAG_MATRIX_VERB_RE);
    if (rel < 0) return false;
    const verbIdx = searchFrom + rel;
    const window = head.slice(verbIdx, Math.min(head.length, verbIdx + 36));
    const punctIdx = window.search(ZH_CLAUSE_BREAK_RE);
    const clause = punctIdx >= 0 ? window.slice(0, punctIdx) : window;
    if (markerRe.test(clause)) return true;
    searchFrom = verbIdx + 2;
  }
  return false;
}

function isDiagnosticOrInterrogativeGraphPrompt(
  prompt: string,
  stage: StageId = 'studio',
): boolean {
  const trimmed = prompt.trim();
  if (!trimmed) return false;

  // Step 0: Pure lens-switch and bare self/deictic lens-switch commands are never diagnostic/interrogative graph prompts
  if (
    isPureLensSwitchCommand(trimmed, 'ontology') ||
    isBareSelfOrDeicticLensSwitchPrompt(trimmed, 'ontology')
  ) {
    return false;
  }

  const head = sliceClassifierHead(trimmed);

  // Unified read-only guard: negation, conditional/deferred, report explanation, unpunctuated questions
  if (
    hasNegatedDirective(head) ||
    hasConditionalOrDeferredQualifier(head) ||
    isReportExplanationOrReadOnlyInquiry(head) ||
    isUnpunctuatedOrExplicitQuestion(head, stage)
  ) {
    return true;
  }

  // Branch 1: Explicit interrogative/declarative complementizers ("if/whether/which/what/why/how/that <S>", "是否/有没有"), direct diagnostic audit/inspect heads, & pure auxiliary/wh starts
  if (
    /\b(?:verify|confirm|see|determine|check|clarify|explain|understand|analy[sz]e|investigate|examine|assess|evaluate|wonder|ask|find\s{1,4}out|know|tell\s{1,4}(?:me|us))\s{1,4}(?:if|whether|which|what|why|how|where|who)\b/i.test(
      head,
    ) ||
    (/\b(?:verify|confirm|see|determine|check|find\s{1,4}out|know|tell\s{1,4}(?:me|us))\s{1,4}that\s{1,4}/i.test(
      head,
    ) &&
      !isAnchoredEnConfirmGovernance(head) &&
      !isAnchoredEnVerifyGovernance(head)) ||
    /^(?:(?:please|now)\s{1,4}(?:,\s{0,4})?)?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4}(?:please\s{1,4})?)?(?:(?:please\s{1,4})?help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?)?(?:audit(?!\s{1,4}(?:chain\s{1,4})?lens(?:es)?\b)|inspect|investigate|diagnose|evaluate|assess|explain|describe)\b/i.test(
      head,
    ) ||
    /^(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我|帮我们|替我们|给我|给我们)\s{0,2})?(?:审计|诊断|评估|解释|说明|描述|介绍|解读)/.test(
      head,
    ) ||
    hasBoundedZhDiagnosticComplement(head, ZH_DIAG_YN_MARKER_RE) ||
    // R17 (R16-1-F1, R16-2-F1, C1-R16-F1, C2-R16-F1): auxiliary / 3rd-person modal / wh starts on the raw head AND on every
    // scope-, lens-, switch- & polite-stripped clause (`Under the Audit lens, which ...`, `在当前视角下，为什么 ...`, `请问哪些 ...`)
    collectCommandClauses(head).some(
      (clause) =>
        EN_CLAUSE_INITIAL_INTERROGATIVE_RE.test(clause) ||
        EN_CLAUSE_INITIAL_INTERROGATIVE_RE.test(stripEnglishCommandLead(clause)) ||
        ZH_CLAUSE_INITIAL_INTERROGATIVE_RE.test(clause) ||
        ZH_CLAUSE_INITIAL_INTERROGATIVE_RE.test(stripChineseCommandLead(clause)),
    ) ||
    // R17 (R16-2-F2, C2-R16-F1): negated / wh / deliberative / conditional governance phrasing is read-only
    (isNonImperativeGovernanceForm(head, stage) && !isOtherNonGovernanceCommand(head))
  ) {
    return true;
  }

  const isNonAnalyticalCommand =
    isOntologyEvolutionPrompt(head) ||
    isOntologyInductionPrompt(head) ||
    isKnowledgeGraphBuildPrompt(head) ||
    isExplicitCurateScoperPrompt(head) ||
    isCoreDeliverableSynthesisPrompt(head) ||
    isCoreGraphGovernanceMutationPrompt(head) ||
    isCorePresetIngestPrompt(head) ||
    isCoreCanvasHighlightPrompt(head);

  if (isNonAnalyticalCommand) {
    return false;
  }

  // After excluding all governance/deliverable/evolution/scoper commands, standalone `verify`/`confirm`, non-governance Chinese
  // `确认`, and non-imperative English governance clauses (`The logs confirm ...`, `Field crews merge ...`) are read-only/diagnostic
  if (
    /\b(?:verify|confirm)\b/i.test(head) ||
    (/(?<![已未待])确认/.test(head) && !isAnchoredZhConfirmGovernance(head)) ||
    (matchesEnglishGovernanceMutationPatterns(head) &&
      !hasEnglishImperativeGovernanceHead(head))
  ) {
    return true;
  }

  // Branch 2: Unified English & Chinese analytical / explanatory / wh-interrogative patterns
  const matchesAnalyticalWithContext =
    matchesEnglishAnalyticalWithContext(head) ||
    ZH_ANALYTICAL_WITH_CONTEXT_RE.test(head) ||
    hasBoundedZhDiagnosticComplement(head, ZH_DIAG_COMPLEMENT_MARKER_RE) ||
    ZH_INTERROGATIVE_PATTERN_RE.test(head);

  if (matchesAnalyticalWithContext) {
    return true;
  }

  // Branch 3: Trailing '?' / '？' fallback (exempts polite requests ONLY when zero interrogative cues AND an explicit non-analytical action verb is present)
  if (trimmed.endsWith('?') || trimmed.endsWith('？')) {
    const isPoliteRequestModal =
      EN_DIRECT_POLITE_MODAL_RE.test(head) ||
      extractAfterEnglishPrepositionalScope(head).some((sub) =>
        EN_DIRECT_POLITE_MODAL_RE.test(sub),
      ) ||
      ZH_POLITE_REQUEST_MODAL_RE.test(head);

    if (isPoliteRequestModal) {
      const hasInterrogativeCue =
        WH_OR_DIAG_INTERROGATIVE_RE.test(head) ||
        (/\b(?:verify|confirm|see|determine|check|find\s{1,4}out|know|tell\s{1,4}(?:me|us))\s{1,4}that\s{1,4}/i.test(
          head,
        ) &&
          !isAnchoredEnConfirmGovernance(head) &&
          !isAnchoredEnVerifyGovernance(head));
      // R17 (C1-R16-F3): a leading `switch to <X> lens and/,` scope must not mask an analytical `?` question via `switch`/`切换`
      const strippedForCmd = stripGovernanceLensContext(head);
      const cmdVerbHaystack = /[a-z\u4e00-\u9fff]{2}/i.test(
        strippedForCmd.replace(/\b(?:please|thanks|thank\s{1,4}you|now)\b/gi, ''),
      )
        ? strippedForCmd
        : head;
      const hasExplicitNonAnalyticalActionVerb =
        POLITE_NON_ANALYTICAL_CMD_VERB_RE.test(cmdVerbHaystack) ||
        isAnchoredEnConfirmGovernance(head) ||
        isAnchoredEnVerifyGovernance(head) ||
        isAnchoredZhConfirmGovernance(head);

      if (!hasInterrogativeCue && hasExplicitNonAnalyticalActionVerb) {
        return false;
      }
    }

    return true;
  }

  return false;
}

function isGraphGovernancePrompt(prompt: string): boolean {
  const head = sliceClassifierHead(prompt);
  if (!head) return false;

  if (
    isPureLensSwitchCommand(head, 'ontology') ||
    isBareSelfOrDeicticLensSwitchPrompt(head, 'ontology')
  ) {
    return false;
  }

  if (isDiagnosticOrInterrogativeGraphPrompt(head)) {
    return false;
  }

  // Exclude ontology schema-level induction / additions & full KG builds so they route to SK3/SK4
  if (
    isOntologyInductionPrompt(head) ||
    isOntologyEvolutionPrompt(head) ||
    isKnowledgeGraphBuildPrompt(head)
  ) {
    return false;
  }

  // Exclude Stage 01 slice/source curation commands unless an explicit graph target is governed
  if (isExplicitCurateScoperPrompt(head)) {
    return false;
  }

  return isCoreGraphGovernanceMutationPrompt(head);
}

function isEpistemicAuditPrompt(prompt: string): boolean {
  const head = sliceClassifierHead(prompt);
  if (!head) return false;

  if (
    isPureLensSwitchCommand(head, 'ontology') ||
    isBareSelfOrDeicticLensSwitchPrompt(head, 'ontology')
  ) {
    return false;
  }

  if (isCoreDeliverableSynthesisPrompt(head)) {
    return false;
  }

  if (
    /\b(?:epistemic\s+audit|evidence\s+audit|evidence\s+gaps?|what\s+evidence\s+is\s+(?:still\s+)?missing|spot\s+(?:the\s+)?(?:evidence\s+|field\s+)?gaps?|blind\s*spots?|missing\s+evidence|single[-\s]source|isolated\s+claims?|broken\s+chains?|infer\s+(?:tensions?|hypotheses)|find\s+contradictions?)\b/i.test(
      head,
    ) ||
    /\b(?:what|which|where|any|check|inspect|investigate|examine|analyze|analyse|detect|identify|surface|diagnose|spot|compare|contrast|trace|validate|corroborate|cross[-\s]?check)\b[\s\S]{0,40}\b(?:contradictions?|tensions?|hypotheses|hypothesis|conflicts?|gaps?|blind\s*spots?)\b/i.test(
      head,
    ) ||
    /(?:认识论审计|证据审计|检查孤证|孤证|断链|缺失证据|什么证据|盲区|缺口诊断|推理张力|发现矛盾)/.test(
      head,
    ) ||
    /(?:有哪些|存在什么|有什么|检查|诊断|分析|排查|梳理|总结|汇总|概括)[\s\S]{0,15}(?:矛盾|张力|假设|冲突|盲区|缺口)/.test(
      head,
    )
  ) {
    return true;
  }

  if (
    /^(?:(?:please\s+)?(?:(?:can|could|would|will|may)\s+you\s+)?(?:please\s+)?)?audit\b/i.test(
      head,
    ) ||
    /\b(?:epistemic\s+audit|(?:run|perform|execute|do)\s+(?:an?\s+)?(?:epistemic\s+|evidence\s+|graph\s+)?audit|audit\s+(?:the\s+|this\s+|our\s+|selected\s+|current\s+)?(?:graph|subgraph|knowledge\s+graph|node|nodes|entity|entities|edge|edges|link|links|relation|relations|lead|leads|hypothesis|hypotheses|tension|tensions|claims?|evidence))\b/i.test(
      head,
    )
  ) {
    return true;
  }

  return false;
}

function requestsGraphAudit(head: string): boolean {
  return collectCommandClauses(head).some((clause) => {
    const en = stripEnglishCommandLead(clause);
    const zh = stripChineseCommandLead(clause);
    return (
      /^(?:re[- ]?run|run|perform|execute|start)\s{1,4}(?:(?:an?|the)\s{1,4})?(?:(?:epistemic|evidence|graph)\s{1,4})?audit\b/i.test(en) ||
      /^audit\b(?!\s{1,4}(?:if|whether|why|how|what|which)\b)/i.test(en) ||
      /^infer\s{1,4}(?:cross-source\s{1,4})?(?:tensions?|hypotheses)\b/i.test(en) ||
      /^(?:(?:运行|执行|开始|重新)\s{0,2})?(?:(?:认识论|证据|图谱)审计|审计(?:图谱|证据)|推理(?:跨源)?(?:张力|假设))/.test(zh)
    );
  });
}

function isDeicticGraphGovernancePrompt(
  prompt: string,
  selectedGraphItemId: string | null,
): boolean {
  if (!selectedGraphItemId) return false;
  const head = sliceClassifierHead(prompt);
  if (!head) return false;

  if (
    isPureLensSwitchCommand(head, 'studio') ||
    isBareSelfOrDeicticLensSwitchPrompt(head, 'studio')
  ) {
    return false;
  }

  if (isDiagnosticOrInterrogativeGraphPrompt(prompt)) {
    return false;
  }

  if (isEpistemicAuditPrompt(head)) {
    return false;
  }

  if (isExplicitCurateScoperPrompt(head)) {
    return false;
  }

  const deicticScanHead = head
    .replace(
      /\b(?:current|active|existing|selected|this|that)\s{1,4}(?:(?:active|current|existing|research|ontology)\s{1,4}){0,3}(?:lens(?:es)?|projects?|workspaces?|studies|study|stages?)\b|(?:当前|现有|本|这个|那个|选中)(?:的)?(?:研究|本体)?(?:视角|透镜|课题|项目|工作区|阶段)/gi,
      ' ',
    )
    .replace(
      /\b(confirm|verify|check|see|show|prove|indicate|suggest|ensure|determine|know|find\s{1,4}out)\s{1,4}that\b(?!\s{0,4}(?:[.!?。！？]|$)|\s{1,4}(?:to|as|into|in|on|under|within|for|with|from|using|according|citing|backed|via|please)\b|\s{1,4}(?:(?:selected|current|active|highlighted|focused|target|unconfirmed|suggested|dotted|provisional|tentative|causal|epistemic|weak|dashed|amber|solid|observed|confirmed|verified|canonical|graph)\s{1,4}){0,3}(?:node|entity|item|edge|link|relation|triple|hypothesis|tension|lead)(?:\s{1,4}(?:REL|TR)-\d{1,8}(?!\d))?(?=\s{0,4}(?:[.!?。！？]|$)|\s{1,4}(?:to|as|into|in|on|under|within|for|with|from|using|according|citing|backed|via|please)\b))/gi,
      '$1 ',
    );

  const hasDeicticRef =
    /\b(?:(?:this|that)(?!\s{1,4}(?:(?:active|current|existing|research|ontology)\s{1,4}){0,3}lens(?:es)?\b)|selected|current|it)\b|当前|选中|这条|那条|该|此|(?:这个|那个)(?!\s{0,2}(?:的\s{0,2})?(?:研究|本体)?(?:视角|透镜))|它/i.test(
      deicticScanHead,
    );
  if (!hasDeicticRef) return false;

  if (
    /\b(?:slices?|curate)\b|切片|筛选页/i.test(head) &&
    !/\b(?:using|with|from|backed(?:\s{1,4}by)?|via|citing|in)\s{1,4}(?:(?:the\s{1,4})?slices?\b|SLC-\d+\b)|(?:引用|使用|结合|基于|根据)\s{0,2}切片/i.test(
      head,
    ) &&
    !/\b(?:nodes?|entities|entity|edges?|links?|relations?|triples?|REL-\d+|TR-\d+)\b|节点|实体|连线|关系|假设|张力|虚线|实线/i.test(
      head,
    )
  ) {
    return false;
  }

  // R17 (R16-2-F2, C2-R16-F1): negated / wh / deliberative / conditional governance is never a deictic mutation
  if (isNonImperativeGovernanceForm(head)) {
    return false;
  }

  return (
    (hasEnglishImperativeGovernanceHead(head) &&
      (/\b(?:merge|combine|unify|rename|relabel|retype|reclassify|delete|remove|dismiss|drop|reject|promote|solidify|mark|set|change|connect)\b/i.test(
        head,
      ) ||
        /(?:^|\bplease\s+|\b(?:can|could|would|will|may)\s+you\s+(?:please\s+)?)link\s+(?:this|that|selected|current|it|the)\b/i.test(
          head,
        ))) ||
    isAnchoredEnConfirmGovernance(head) ||
    isAnchoredEnVerifyGovernance(head) ||
    (/(?:合并|归并|重命名|改名|改类|修改|删|移除|剔除|忽略|驳回|采信|确认为(?!什么|何)|标为|标记为|升格|转为|改为|设为)/.test(
      head,
    ) && hasChineseGovernanceCommandHead(head)) ||
    isAnchoredZhConfirmGovernance(head) ||
    detectStage03GovernanceAdjudicationIntent(head, 'studio')
  );
}

function isExplicitCurateScoperPrompt(prompt: string): boolean {
  const head = sliceClassifierHead(prompt);
  if (!head) return false;

  if (isPureRestoreAllPrompt(head)) {
    return true;
  }

  const hasReadOnlySliceInquiry =
    /(?:有(?:哪些|多少)|看看|查看|了解|总结|讨论)[^\n]{0,20}(?:聚焦|当前)?[^\n]{0,6}切片/.test(
      head,
    );

  if (
    /\b(?:in\s+curate|curate\s+to|filter\s+(?:curate|slices|sources)|focus\s+(?:only\s+|the\s+|on\s+)?[^\n]{0,30}\bslices?|scope\s+slices?|narrow\s+slices?|only\s+show\s+[^\n]{0,30}\bslices?|(?:show|keep|include)\s+only\s+[^\n]{0,40}\bslices?|(?:unfocus|hide)\s+[^\n]{0,30}\bslices?|(?:which|what)\s+slices\b)\b/i.test(
      head,
    ) ||
    (!hasReadOnlySliceInquiry &&
      /(?:在)?筛选页|(?:筛选|(?<!从|基于|根据|结合|当前|已|已经|所有|全部)聚焦|过滤|只看|恢复|只保留|保留|去掉)[^\n]{0,15}切片/.test(
        head,
      ))
  ) {
    return true;
  }

  const enRemoveSlicesMatch = head.match(
    /\b(?:remove|drop|delete|exclude|dismiss)\s+([^.!?\n]{0,30}?)\bslices?\b/i,
  );
  if (
    enRemoveSlicesMatch &&
    !/\b(?:nodes?|entities|entity|edges?|links?|relations?|triples?|REL-\d+|TR-\d+)\b/i.test(
      enRemoveSlicesMatch[1] ?? '',
    )
  ) {
    return true;
  }

  const zhRemoveSlicesMatch = head.match(
    /(?:删除|删掉|移除|剔除|排除|忽略|去掉)([^。！？\n]{0,15}?)(?:切片|素材)/,
  );
  if (
    zhRemoveSlicesMatch &&
    !/(?:节点|实体|连线|关系|图谱|REL-\d+|TR-\d+)/i.test(
      zhRemoveSlicesMatch[1] ?? '',
    )
  ) {
    return true;
  }

  const zhBaRemoveSlicesMatch = head.match(
    /(?:把|将)([^。！？\n]{0,20}?)(?:切片|素材)[^。！？\n]{0,6}?(?:删除|删掉|移除|剔除|排除|忽略|去掉)/,
  );
  if (
    zhBaRemoveSlicesMatch &&
    !/(?:节点|实体|连线|关系|图谱|REL-\d+|TR-\d+)/i.test(
      zhBaRemoveSlicesMatch[1] ?? '',
    )
  ) {
    return true;
  }

  return false;
}

function isCurationScoperPrompt(prompt: string): boolean {
  const head = sliceClassifierHead(prompt);
  if (!head) return false;
  return (
    isExplicitCurateScoperPrompt(head) ||
    /\b(?:filter|focus|scope|narrow|only\s+show|exclude|include|restore|slice|slices|curate)\b/i.test(
      head,
    ) ||
    /(?:筛选|聚焦|过滤|切片|只看|排除|恢复|只保留|去掉)/i.test(head)
  );
}

const CO_INVESTIGATOR_DISCUSSION_SCHEMA = z.object({
  replyText: z.string().min(1),
});

export function isCoInvestigatorDiscussionPrompt(prompt: string): boolean {
  const head = sliceClassifierHead(prompt);
  if (!head) return false;
  if (isExplicitCurateScoperPrompt(head) || isPureRestoreAllPrompt(head)) {
    return false;
  }
  return (
    /(?:讨论|商量|聊聊|谈谈|探讨|研究方案|分析方案|方案设计|分析思路|研究思路|研究计划|工作流|方法论|怎么分析|如何分析|怎么设计|如何设计|接下来怎么|下一步怎么|你能做什么|你会什么|能做什么|可以做什么|只能执行|只会执行|什么意思|讲了什么|核心贡献|主要内容|对比这两篇|对比当前|这两篇论文)/i.test(
      head,
    ) ||
    /\b(?:discuss|brainstorm|research\s+plan|analysis\s+plan|methodology|study\s+design|workflow|how\s+should\s+we|what\s+can\s+you\s+do|can\s+you\s+discuss|let'?s\s+plan|next\s+steps?|compare\s+(?:these|current)\s+(?:papers|sources))\b/i.test(
      head,
    )
  );
}

function isStudioPlanDiscussionOverride(prompt: string): boolean {
  const head = sliceClassifierHead(prompt);
  if (!head) return false;
  if (
    isExplicitCurateScoperPrompt(head) ||
    isKnowledgeGraphBuildPrompt(head) ||
    isEpistemicAuditPrompt(head) ||
    isDiagnosticOrInterrogativeGraphPrompt(head)
  ) {
    return false;
  }
  return (
    /(?:你能做什么|你会什么|可以讨论方案吗|能讨论方案吗|只会执行|只能执行|讨论(?:一下)?(?:研究|分析|整体|下一步)?方案|聊聊(?:研究|分析)?方案|探讨(?:一下)?(?:研究|分析)?方案)/i.test(
      head,
    ) ||
    /\b(?:what\s+can\s+you\s+do|can\s+you\s+discuss\s+(?:a|our|the)?\s*plan|let'?s\s+discuss\s+(?:a|our|the)\s+(?:research\s+)?plan)\b/i.test(
      head,
    )
  );
}

function isNonMutatingAckOrRefusalPrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (!trimmed) return false;
  if (
    /^(?:hi|hello|hey|good\s+(?:morning|afternoon|evening)|thanks|thank\s+you|thx|ok|okay|你好|您好|谢谢|多谢)[!.。！,\s]*$/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  if (
    /(?:\b(?:please\s+)?(?:do\s+not|don['\u2019]?t)\s+(?:generate|induce|create|add|evolve|run|build|modify|confirm|adjudicate|approve|verify|delete|remove|merge|rename|retype|rewrite|revise|synthesize|synthesise|draft)\b[^\n]{0,80}\byet\b|先不要(?:生成|归纳|创建|添加|演化|修改|确认|裁决|采纳|核准|删除|合并|改写|重写|合成)|暂不要?(?:生成|归纳|创建|添加|演化|修改|确认|裁决|采纳|核准|删除|合并|改写|重写|合成))/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  if (
    /\b(?:the\s+team|we|reviewers?|researchers?)\s+(?:may|might)\s+(?:add|create|generate|induce|propose|define)\s+[^\n]{0,60}\blater\b/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  return false;
}

function buildNonMutatingAckReply(prompt: string, workspace: StudioState): string {
  const isZh = /[\u4e00-\u9fff]/.test(prompt);
  const title = workspace.projectTitle ?? workspace.caseDossierTitle;
  if (
    /(?:do\s+not|先不要|暂不要?|later)/i.test(prompt)
  ) {
    return isZh
      ? `好的，已确认——本轮不会写入或修改《${title}》的本体透镜、图谱或切片范围。当你准备好继续讨论方案或执行操作时再告诉我。`
      : `Understood — no ontology lenses, schema versions, or graph writes were triggered for "${title}". Let me know whenever you are ready to discuss a plan or run an explicit step.`;
  }
  return isZh
    ? `你好！当前课题为《${title}》（${workspace.sources.length} 份素材 · ${workspace.slices.length} 条切片）。你可以和我自由讨论研究方案，或指令我筛选切片、归纳本体透镜与审阅知识图谱。`
    : `Ready to collaborate on "${title}" (${workspace.sources.length} sources · ${workspace.slices.length} slices). Feel free to discuss your research plan or ask me to scope slices, induce ontology lenses, or audit the knowledge graph.`;
}

function isCompoundMultiStagePrompt(prompt: string): boolean {
  const head = sliceClassifierHead(prompt);
  if (!head) return false;
  const hasCurate = isExplicitCurateScoperPrompt(head);
  const hasOntologyOrKg =
    isOntologyInductionPrompt(head) ||
    isOntologyEvolutionPrompt(head) ||
    isKnowledgeGraphBuildPrompt(head);
  const hasSynth = detectDeliverableIntent(head, null) !== null;
  const hasAudit =
    requestsGraphAudit(head) && /\b(?:and|then)\b|并且|然后|接着|顺便/i.test(head);
  const stageHitCount =
    (hasCurate ? 1 : 0) +
    (hasOntologyOrKg ? 1 : 0) +
    (hasSynth ? 1 : 0) +
    (hasAudit ? 1 : 0);
  return stageHitCount >= 2;
}

function buildLensComparisonReply(workspace: StudioState, prompt: string): {
  replyText: string;
  actions: AgentActionChip[];
} {
  const lenses = workspace.lenses ?? [];
  const lower = prompt.toLowerCase();
  const matched = lenses.filter((l) => {
    const slug = (l.slug ?? l.id).toLowerCase();
    return (
      lower.includes(slug) ||
      lower.includes(l.name.toLowerCase()) ||
      lower.includes(l.shortLabel.toLowerCase())
    );
  });
  const selected = matched.length >= 2 ? matched : lenses.slice(0, 3);

  const lines: string[] = [
    `Compared **${selected.length}** project lenses over the shared ontology pool (Schema v${workspace.schemaVersion}):`,
    '',
  ];

  for (const lens of selected) {
    const entityNames = lens.entityTypes.map((e) => `\`${e.name}\``).join(', ');
    const relationLabels = lens.relationTypes
      .map((r) => `\`${r.label || r.name}\``)
      .join(', ');
    lines.push(
      `- **${lens.name}** (${lens.tagline || lens.shortLabel}): **${lens.entityTypes.length}** entity types (${entityNames || 'none'}) · **${lens.relationTypes.length}** relation types (${relationLabels || 'none'}).`,
    );
  }

  lines.push(
    '',
    'All lenses project over the same shared canonical node and relation pool — switching between them updates projected labels and Domain → Range focus in `<10ms` with zero re-extraction.',
  );

  const actions: AgentActionChip[] = selected.slice(0, 3).map((lens) => ({
    id: `act-compare-lens-${lens.slug ?? lens.id}`,
    label: `Switch to ${lens.shortLabel || lens.name}`,
    actionType: 'apply_lens',
    payload: lens.slug ?? lens.id,
  }));

  return {
    replyText: lines.join('\n'),
    actions,
  };
}

function stripOuterQuotes(raw: string): string {
  let candidate = raw.trim();
  if (
    (candidate.startsWith('"') && candidate.endsWith('"')) ||
    (candidate.startsWith("'") && candidate.endsWith("'")) ||
    (candidate.startsWith('“') && candidate.endsWith('”')) ||
    (candidate.startsWith('「') && candidate.endsWith('」'))
  ) {
    candidate = candidate.slice(1, -1).trim();
  }
  return candidate;
}

function normalizeGovernanceLookupBare(raw: string): string {
  return (raw || '')
    .normalize('NFKC')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripGovernanceLensContext(raw: string): string {
  let s = sanitizeWellFormedUtf16(raw.trim());
  if (!s) return '';

  s = s
    .replace(
      /^(?:(?:(?:please|now)\s{1,4})?(?:(?:can|could|would|will)\s{1,4}you\s{1,4}(?:please\s{1,4})?)?(?:(?:under|within|in|using|use|with|according\s{1,4}to)\s{1,4}(?:(?:the|this|our)\s{1,4})?|(?:switch|change|set)(?:\s{1,4}(?:(?:the|this|our|current|active)\s{1,4}){0,2}lens(?:es)?)?\s{1,4}to\s{1,4}(?:(?:the|this|our)\s{1,4})?)[^,\n.!?]{1,44}?\blens(?:es)?(?:\s{0,4},\s{0,4}(?:(?:and|then)\s{1,4})?|\s{1,4}(?:to|and|then)\s{1,4}(?=(?:please|help|can|could|would|will|rename|relabel|retype|reclassify|delete|remove|drop|dismiss|reject|merge|combine|unify|promote|confirm|solidify|verify|mark|set|change|update|convert|link|connect|add|create|build)\b)|\s{1,4}(?=(?:please|help|can|could|would|will|rename|relabel|retype|reclassify|delete|remove|drop|dismiss|reject|merge|combine|unify|promote|confirm|solidify|verify|mark|set|change|update|convert|link|connect|add|create|build)\b)))/i,
      '',
    )
    .replace(
      /^(?:(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我|帮我们)\s{0,2})?)(?:在[^\n，,。！？]{1,24}?(?:视角|透镜)(?:下|中|里|内)[，,\s]{0,4}|(?:使用|利用|用|结合|基于|通过)(?:当前|现有|本)?(?:的)?[^\n，,。！？]{0,20}?(?:视角|透镜)(?:下|中|里|内)?[，,\s]{0,4}(?:(?:并|并且|再|然后|来|去)\s{0,4})?|(?:(?:把|将|从|由)[^\n，,。！？]{0,24}?)?(?:切换到|切换至|切换为|切到|切至|换到|换至)[^\n，,。！？]{1,24}?(?:视角|透镜)[，,\s]{0,4}(?:(?:并|并且|再|然后|来|去)\s{0,4})?)(?:(?:请(?:问)?\s{0,2})?(?:(?:现在|先)\s{0,2})?(?:(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)\s{0,2})?(?:请\s{0,2})?(?:(?:帮我|替我|帮我们)\s{0,2})?)?/,
      '',
    )
    .trim();
  if (!s) return '';

  let tailStart = Math.max(0, s.length - 120);
  if (tailStart > 0) {
    const code = s.charCodeAt(tailStart);
    if (code >= 0xdc00 && code <= 0xdfff) {
      tailStart -= 1;
    }
  }
  const bodyPrefix = s.slice(0, tailStart);
  let tail = s.slice(tailStart);

  let endIdx = tail.length;
  let strippedPunctCount = 0;
  while (
    endIdx > 0 &&
    strippedPunctCount < 8 &&
    '.!?。！？'.includes(tail[endIdx - 1]!)
  ) {
    endIdx--;
    strippedPunctCount++;
  }
  if (endIdx < tail.length) {
    tail = tail.slice(0, endIdx).trimEnd();
  }

  tail = tail
    .replace(
      /(?:^|[^\s])\s{1,4}(?:(?:under|within|according\s{1,4}to)\s{1,4}(?:(?:the|this|our)\s{1,4})?|(?:in|for|using|with)\s{1,4}(?:the|this|our|current|active|existing)\s{1,4})[^.!?\n]{0,40}?\blens(?:es)?$/i,
      (match) => (match.startsWith(' ') || match.startsWith('\t') ? '' : match[0]!),
    )
    .replace(
      /[，,\s（(]{0,4}(?:在[^\n。！？.!?）)]{1,24}?(?:视角|透镜)(?:下|中|里|内)|(?:使用|用|结合|基于)(?:当前|现有|本)?[^\n。！？.!?）)]{0,20}?(?:视角|透镜))[）)]?$/,
      '',
    )
    .trimEnd();

  return sanitizeWellFormedUtf16(`${bodyPrefix}${tail}`.trim());
}

function extractPartialRenameNewName(prompt: string): string | null {
  const cleaned = stripGovernanceLensContext(prompt);
  if (!cleaned || cleaned.length > 300) return null;
  const m =
    cleaned.match(
      /^(?:(?:please\s+)?(?:(?:can|could|would|will|may)\s+you\s+)?(?:please\s+)?(?:help\s+(?:(?:me|us)\s+)?(?:to\s+)?)?(?:rename|relabel)(?:\s+(?:(?:this|that|selected|current|the)\s+)?(?:node|entity|item)|\s+(?:this|that|selected|current|it))?\s+(?:to|as))\s+([^\n]{1,160}?)\s{0,4}[.!?。！？]{0,4}$/i,
    ) ??
    cleaned.match(
      /^(?:(?:请)?(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?(?:(?:把|将)?(?:这个|那个|当前|选中|它)?(?:节点|实体)?\s*)?(?:(?:重命名|改名)\s*(?:(?:这个|那个|当前|选中|它)(?:节点|实体)?|(?:节点|实体))\s*(?:为|成)|(?:重命名|改名)(?:为|成))\s*([^\n]{1,160}?)\s{0,4}[.!?。！？]{0,4}$/,
    );
  if (!m?.[1]) return null;
  const candidate = stripOuterQuotes(stripGovernanceLensContext(m[1]));
  return candidate.length > 0 ? candidate : null;
}

function extractPartialRetypePhrase(prompt: string): string | null {
  const cleaned = stripGovernanceLensContext(prompt);
  if (!cleaned || cleaned.length > 300) return null;
  const m =
    cleaned.match(
      /^(?:(?:please\s+)?(?:(?:can|could|would|will|may)\s+you\s+)?(?:please\s+)?(?:help\s+(?:(?:me|us)\s+)?(?:to\s+)?)?(?:(?:retype|reclassify)(?:\s+(?:(?:this|that|selected|current|the)\s+)?(?:node|entity|item)|\s+(?:this|that|selected|current|it))?\s+(?:to|as)|(?:change|set)\s+(?:the\s+)?type(?:\s+of\s+(?:this|that|selected|current|it|(?:(?:this|that|selected|current|the)\s+)?(?:node|entity|item)))?\s+(?:to|as)))\s+([^\n]{1,160}?)\s{0,4}[.!?。！？]{0,4}$/i,
    ) ??
    cleaned.match(
      /^(?:(?:请)?(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?(?:(?:把|将)?(?:这个|那个|当前|选中|它)?(?:节点|实体)?\s*)?(?:改类\s*(?:(?:这个|那个|当前|选中|它)(?:节点|实体)?|(?:节点|实体))?\s*(?:为|成)?|修改\s*(?:(?:这个|那个|当前|选中|它)(?:节点|实体)?|(?:节点|实体))?类型\s*(?:为|成)?|归类\s*(?:(?:这个|那个|当前|选中|它)(?:节点|实体)?|(?:节点|实体))?\s*(?:为|成)|设为类型)\s*([^\n]{1,160}?)\s{0,4}[.!?。！？]{0,4}$/,
    );
  if (!m?.[1]) return null;
  const candidate = stripOuterQuotes(stripGovernanceLensContext(m[1]));
  return candidate.length > 0 ? candidate : null;
}

function resolveWorkspaceEntityTypeId(
  phrase: string | null,
  workspace: StudioState,
): string | null {
  if (!phrase) return null;
  const trimmed = phrase.trim();
  if (!trimmed) return null;

  const entries: Array<{ id: string; name: string }> = [];
  for (const et of workspace.entityTypes) {
    entries.push({ id: et.id, name: et.name });
  }
  for (const lens of workspace.lenses ?? []) {
    for (const et of lens.entityTypes) {
      entries.push({ id: et.id, name: et.name });
    }
  }

  const lower = trimmed.toLowerCase();
  const exactId = entries.find((e) => e.id.toLowerCase() === lower);
  if (exactId) return exactId.id;

  const normPhrase = normalizeGovernanceLookupBare(trimmed);
  const compactPhrase = normPhrase.replace(/\s+/g, '');
  if (!normPhrase) return null;

  const exactNameIds = new Set(
    entries
      .filter((e) => {
        const normName = normalizeGovernanceLookupBare(e.name);
        return (
          normName === normPhrase || normName.replace(/\s+/g, '') === compactPhrase
        );
      })
      .map((e) => e.id),
  );
  if (exactNameIds.size === 1) {
    return Array.from(exactNameIds)[0]!;
  }

  if (normPhrase.length >= 2) {
    const subIds = new Set(
      entries
        .filter((e) => {
          const normName = normalizeGovernanceLookupBare(e.name);
          const compactName = normName.replace(/\s+/g, '');
          return (
            normName.includes(normPhrase) ||
            compactName.includes(compactPhrase) ||
            (normName.length >= 3 && normPhrase.includes(normName)) ||
            (compactName.length >= 3 && compactPhrase.includes(compactName))
          );
        })
        .map((e) => e.id),
    );
    if (subIds.size === 1) {
      return Array.from(subIds)[0]!;
    }
  }

  // Fallback on distinctive head/tail word (>= 4 chars) when unique across all ontology entity types (e.g. "Infrastructure Asset" -> GridAsset / ET-ASSET)
  const phraseTokens = normPhrase.split(' ').filter((t) => t.length >= 4);
  if (phraseTokens.length > 0) {
    const tokenMatchedIds = new Set(
      entries
        .filter((e) => {
          const entryTokens = [
            ...normalizeGovernanceLookupBare(e.name).split(' '),
            ...normalizeGovernanceLookupBare(e.id.replace(/^et[-_]/i, '')).split(' '),
          ];
          return phraseTokens.some((pt) => entryTokens.includes(pt));
        })
        .map((e) => e.id),
    );
    if (tokenMatchedIds.size === 1) {
      return Array.from(tokenMatchedIds)[0]!;
    }
  }

  return null;
}

function inferDeicticNodeRetypeId(
  prompt: string,
  selectedGraphItemId: string | null,
  workspace: StudioState,
): string | null {
  if (!selectedGraphItemId) return null;
  const cleaned = stripGovernanceLensContext(prompt);
  if (!cleaned || cleaned.length > 240) return null;

  const isKnownNode =
    (workspace.canonicalNodes ?? []).some(
      (n) => n.id === selectedGraphItemId,
    ) ||
    deriveKnowledgeGraph(workspace, true).nodes.some(
      (n) => n.id === selectedGraphItemId,
    );
  if (!isKnownNode) return null;

  const m =
    cleaned.match(
      /^(?:(?:please\s{1,4})?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4})?(?:please\s{1,4})?(?:help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?)?(?:change|set)\s{1,4}(?:this|that|it|selected|current)(?:\s{1,4}(?:node|entity|item))?\s{1,4}(?:to|as))\s{1,4}([^\s.!?\n][^.!?\n]{1,120}?)[.!?]{0,4}$/i,
    ) ??
    cleaned.match(
      /^(?:(?:请)?(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?(?:把|将)\s{0,2}(?:这个|那个|当前|选中|它)(?:节点|实体)?\s{0,2}(?:改为|改成|设为|设成|归类为|改类为)\s{0,4}([^\s.!?\n。！？][^.!?\n。！？]{1,120}?)[.!?。！？]{0,4}$/,
    );
  if (!m?.[1]) return null;

  const phrase = stripOuterQuotes(stripGovernanceLensContext(m[1]));
  if (!phrase) return null;

  if (
    /^(?:observed|confirmed|verified|fact|solid|tension|tensions|hypothesis|hypotheses|实线|事实|张力|矛盾|冲突|假设|因果假设|虚线)$/i.test(
      phrase,
    )
  ) {
    return null;
  }

  return resolveWorkspaceEntityTypeId(phrase, workspace);
}

function extractPartialMergeSurvivorPhrase(prompt: string): string | null {
  const cleaned = stripGovernanceLensContext(prompt);
  if (!cleaned || cleaned.length > 300) return null;
  const m =
    cleaned.match(
      /^(?:(?:please\s+)?(?:(?:can|could|would|will|may)\s+you\s+)?(?:please\s+)?(?:help\s+(?:(?:me|us)\s+)?(?:to\s+)?)?(?:merge|combine|unify)(?:\s+(?:(?:this|that|selected|current|the)\s+)?(?:node|entity|item)|\s+(?:this|that|selected|current|it))?\s+(?:into|with|to))\s+([^\n]{1,160}?)\s{0,4}[.!?。！？]{0,4}$/i,
    ) ??
    cleaned.match(
      /^(?:(?:请)?(?:能否|可以|能不能|麻烦)?(?:请)?(?:帮我|替我)?)?(?:(?:把|将)(?:这个|那个|当前|选中|它)?(?:节点|实体)?\s*(?:合并|归并)|(?:合并|归并)\s*(?:这个|那个|当前|选中|它)?(?:节点|实体)?)\s*(?:到|至|入)\s*(?:节点|实体)?\s*([^\n]{1,160}?)\s{0,4}[.!?。！？]{0,4}$/,
    );
  if (!m?.[1]) return null;
  const candidate = stripOuterQuotes(stripGovernanceLensContext(m[1]));
  return candidate.length > 0 ? candidate : null;
}

function resolveWorkspaceSurvivorNodeId(
  phrase: string | null,
  workspace: StudioState,
  excludeNodeId: string | null,
): string | null {
  if (!phrase) return null;
  const trimmed = phrase.trim();
  if (!trimmed) return null;

  const byId = new Map<
    string,
    { id: string; canonicalName: string; aliases: string[] }
  >();
  for (const cn of workspace.canonicalNodes ?? []) {
    byId.set(cn.id, {
      id: cn.id,
      canonicalName: cn.canonicalName,
      aliases: [...(cn.aliases ?? [])],
    });
  }
  for (const gn of deriveKnowledgeGraph(workspace, true).nodes) {
    if (!byId.has(gn.id)) {
      byId.set(gn.id, {
        id: gn.id,
        canonicalName: gn.name,
        aliases: gn.aliases ? [...gn.aliases] : [],
      });
    }
  }

  const allCandidates = Array.from(byId.values());
  const otherCandidates = excludeNodeId
    ? allCandidates.filter((n) => n.id !== excludeNodeId)
    : allCandidates;

  const lower = trimmed.toLowerCase();
  const exactOtherId = otherCandidates.find(
    (n) => n.id.toLowerCase() === lower,
  );
  if (exactOtherId) return exactOtherId.id;

  const normPhrase = normalizeGovernanceLookupBare(trimmed);
  if (!normPhrase) return null;

  const exactNameMatches = otherCandidates.filter(
    (n) => normalizeGovernanceLookupBare(n.canonicalName) === normPhrase,
  );
  if (exactNameMatches.length === 1) {
    return exactNameMatches[0]!.id;
  }
  if (exactNameMatches.length > 1) {
    return null;
  }

  const exactAliasMatches = otherCandidates.filter((n) =>
    n.aliases.some((a) => normalizeGovernanceLookupBare(a) === normPhrase),
  );
  if (exactAliasMatches.length === 1) {
    return exactAliasMatches[0]!.id;
  }
  if (exactAliasMatches.length > 1) {
    return null;
  }

  if (normPhrase.length >= 2) {
    const subMatches = otherCandidates.filter((n) => {
      const surfaces = [n.canonicalName, ...n.aliases].map(
        normalizeGovernanceLookupBare,
      );
      return surfaces.some(
        (s) =>
          s.includes(normPhrase) || (s.length >= 3 && normPhrase.includes(s)),
      );
    });
    if (subMatches.length === 1) {
      return subMatches[0]!.id;
    }
    if (subMatches.length > 1) {
      return null;
    }
  }

  // If the researcher explicitly named the excluded self node (self-merge test), let graph-curator's self-merge guard surface clarification cleanly
  if (excludeNodeId) {
    const selfNode = byId.get(excludeNodeId);
    if (
      selfNode &&
      (selfNode.id.toLowerCase() === lower ||
        normalizeGovernanceLookupBare(selfNode.canonicalName) === normPhrase)
    ) {
      return selfNode.id;
    }
  }

  return null;
}

function inferEdgeNatureFromPrompt(prompt: string): EdgeNature | null {
  const head = sliceClassifierHead(prompt, 500);
  if (!head) return null;
  const matchesObserved =
    /\b(?:observed|confirmed|verified|fact|solid|promote|solidify)\b|实线|已确认|确认为|采信|升格|事实/i.test(
      head,
    );
  const matchesTension = /\btensions?\b|张力|冲突|矛盾/i.test(head);
  const matchesHypothesis = /\bhypothes[ei]s\b|假设/i.test(head);
  const count =
    (matchesObserved ? 1 : 0) +
    (matchesTension ? 1 : 0) +
    (matchesHypothesis ? 1 : 0);
  if (count === 1) {
    if (matchesObserved) return 'observed';
    if (matchesTension) return 'tension';
    if (matchesHypothesis) return 'hypothesis';
  }
  const targetsTension =
    matchesTension &&
    (/\b(?:to|as|into)\s+(?:an?\s+)?(?:epistemic\s+|cross[-\s]source\s+)?tensions?\b/i.test(
      head,
    ) ||
      /(?:转为|改为|设为|标为|标记为)\s*(?:跨源)?(?:张力|矛盾|冲突)/.test(head));
  if (targetsTension) {
    return 'tension';
  }
  const targetsHypothesis =
    matchesHypothesis &&
    (/\b(?:to|as|into)\s+(?:an?\s+)?(?:causal\s+|provisional\s+)?hypothes[ei]s\b/i.test(
      head,
    ) ||
      /(?:转为|改为|设为|标为|标记为)\s*(?:因果|待考)?假设/.test(head));
  if (targetsHypothesis) {
    return 'hypothesis';
  }
  if (
    matchesObserved &&
    (/\b(?:to|as|into)\s+(?:an?\s+)?(?:confirmed\s+|verified\s+)?(?:observed|fact|solid)\b/i.test(
      head,
    ) ||
      /(?:转为|改为|设为|升格为|采信为|确认为)\s*(?:已确认)?(?:的)?(?:实线|事实|已确认)/.test(
        head,
      ) ||
      /\b(?:promote|solidify)\b|采信|升格/i.test(head))
  ) {
    return 'observed';
  }
  return null;
}

function buildGovernanceHintFromAction(
  action: Extract<SidekickExplicitAction, { kind: 'curate_graph' }>,
  extras: Partial<ExplicitGovernanceOperation> | undefined,
  prompt: string,
  fallbackSelectedGraphItemId: string | null,
  workspace: StudioState,
): ExplicitGovernanceOperation | null {
  const op = action.operation ?? extras?.operationKind;
  if (!op) {
    return null;
  }

  const isEdgeOp = op === 'delete_edge' || op === 'set_edge_nature' || op === 'add_edge';
  const relationIds = new Set(workspace.relations.map((r) => r.id));
  const graphNodes = deriveKnowledgeGraph(workspace, true).nodes;
  const nodeIds = new Set<string>([
    ...(workspace.canonicalNodes ?? []).map((n) => n.id),
    ...graphNodes.map((n) => n.id),
  ]);

  const fallbackNodeId =
    fallbackSelectedGraphItemId &&
    (nodeIds.has(fallbackSelectedGraphItemId) ||
      (!relationIds.has(fallbackSelectedGraphItemId) &&
        !/^(?:REL|TR)-/i.test(fallbackSelectedGraphItemId)))
      ? fallbackSelectedGraphItemId
      : null;
  const fallbackEdgeId =
    fallbackSelectedGraphItemId &&
    (relationIds.has(fallbackSelectedGraphItemId) ||
      /^(?:REL|TR)-/i.test(fallbackSelectedGraphItemId))
      ? fallbackSelectedGraphItemId
      : null;

  const targetNodeId =
    extras?.targetNodeId ??
    (!isEdgeOp ? (action.targetId ?? fallbackNodeId) : null);
  const targetEdgeId =
    extras?.targetEdgeId ??
    (op === 'delete_edge' || op === 'set_edge_nature'
      ? (action.targetId ?? fallbackEdgeId)
      : isEdgeOp && action.targetId
        ? action.targetId
        : null);

  const inferredNewName =
    op === 'rename_node' && (!extras?.newName || !extras.newName.trim())
      ? extractPartialRenameNewName(prompt)
      : null;
  const inferredNewEntityTypeId =
    op === 'retype_node' &&
    (!extras?.newEntityTypeId || !extras.newEntityTypeId.trim())
      ? resolveWorkspaceEntityTypeId(extractPartialRetypePhrase(prompt), workspace)
      : null;
  const inferredMergedIntoNodeId =
    (op === 'merge_node' || op === 'merge_nodes') &&
    (!extras?.mergedIntoNodeId || !extras.mergedIntoNodeId.trim())
      ? resolveWorkspaceSurvivorNodeId(
          extractPartialMergeSurvivorPhrase(prompt),
          workspace,
          targetNodeId,
        )
      : null;
  const inferredEdgeNature =
    op === 'set_edge_nature' && !extras?.edgeNature
      ? inferEdgeNatureFromPrompt(prompt)
      : null;

  return {
    operationKind: op,
    targetNodeId,
    absorbedNodeIds: extras?.absorbedNodeIds ?? null,
    mergedIntoNodeId:
      extras?.mergedIntoNodeId ?? inferredMergedIntoNodeId ?? null,
    newName: extras?.newName ?? inferredNewName ?? null,
    newEntityTypeId:
      extras?.newEntityTypeId ?? inferredNewEntityTypeId ?? null,
    targetEdgeId,
    fromNodeId: extras?.fromNodeId ?? null,
    toNodeId: extras?.toNodeId ?? null,
    relationTypeId: extras?.relationTypeId ?? null,
    edgeNature: extras?.edgeNature ?? inferredEdgeNature ?? null,
    evidenceNote: extras?.evidenceNote ?? null,
    judgmentReason: extras?.judgmentReason ?? null,
    sliceIds: extras?.sliceIds ?? null,
    reason: extras?.reason ?? null,
  };
}

function isCompleteExplicitGovernanceOp(
  op: ExplicitGovernanceOperation | null,
): op is ExplicitGovernanceOperation {
  if (!op) return false;
  switch (op.operationKind) {
    case 'delete_edge':
      return Boolean(op.targetEdgeId && op.targetEdgeId.trim());
    case 'delete_node':
      return Boolean(op.targetNodeId && op.targetNodeId.trim());
    case 'set_edge_nature':
      return Boolean(op.targetEdgeId && op.targetEdgeId.trim() && op.edgeNature);
    case 'rename_node':
      return Boolean(
        op.targetNodeId &&
          op.targetNodeId.trim() &&
          op.newName &&
          op.newName.trim(),
      );
    case 'retype_node':
      return Boolean(
        op.targetNodeId &&
          op.targetNodeId.trim() &&
          op.newEntityTypeId &&
          op.newEntityTypeId.trim(),
      );
    case 'merge_node':
    case 'merge_nodes':
      return Boolean(
        op.mergedIntoNodeId &&
          op.mergedIntoNodeId.trim() &&
          ((op.targetNodeId && op.targetNodeId.trim()) ||
            (op.absorbedNodeIds &&
              op.absorbedNodeIds.some((id) => id.trim().length > 0))),
      );
    case 'add_edge':
      return Boolean(
        op.fromNodeId &&
          op.fromNodeId.trim() &&
          op.toNodeId &&
          op.toNodeId.trim() &&
          op.relationTypeId &&
          op.relationTypeId.trim(),
      );
  }
}

function waitForTurnOrAbort(
  waitPromise: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    return waitPromise;
  }
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void waitPromise.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          resolve();
        }
      },
      () => {
        signal.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          resolve();
        }
      },
    );
  });
}

export function createSidekickOrchestrator(
  deps: SidekickOrchestratorDeps,
): SidekickOrchestrator {
  const { db, blobStorage, modelRouter } = deps;
  const registry = deps.skillRegistry ?? defaultSkillRegistry;
  const projectTurnQueues = new Map<string, Promise<void>>();

  async function validateRequest(
    projectId: string,
    rawBody: unknown,
  ): Promise<ParsedSidekickStreamInput> {
    const projectRows = await db
      .select({ id: schema.projects.id })
      .from(schema.projects)
      .where(eq(schema.projects.id, projectId))
      .limit(1);
    if (projectRows.length === 0) {
      throw new ProjectNotFoundError(projectId);
    }

    if (!isPlainObject(rawBody)) {
      throw new SidekickValidationError('Request body must be a JSON object.');
    }

    const stage = normalizeStageInput(rawBody.stage);
    const { action: explicitAction, extraHints } = parseExplicitAction(
      rawBody.explicitAction,
    );

    if (explicitAction?.kind === 'ingest_preset') {
      const presetRows = await db
        .select({ id: schema.sources.id })
        .from(schema.sources)
        .where(
          and(
            eq(schema.sources.projectId, projectId),
            eq(schema.sources.presetId, explicitAction.presetId),
          ),
        )
        .limit(1);
      if (presetRows.length === 0) {
        throw new HttpRequestError(
          404,
          'PRESET_NOT_AVAILABLE',
          `Preset "${explicitAction.presetId}" is not available in project "${projectId}".`,
        );
      }
    }

    if (rawBody.prompt !== undefined && typeof rawBody.prompt !== 'string') {
      throw new SidekickValidationError('Field "prompt" must be a string.');
    }

    const rawPrompt = typeof rawBody.prompt === 'string' ? rawBody.prompt : '';
    if (!explicitAction && rawPrompt.trim().length === 0) {
      throw new SidekickValidationError(
        'Sidekick prompt must not be empty or whitespace.',
      );
    }

    if (
      rawBody.selectedGraphItemId !== undefined &&
      rawBody.selectedGraphItemId !== null &&
      typeof rawBody.selectedGraphItemId !== 'string'
    ) {
      throw new SidekickValidationError(
        'Field "selectedGraphItemId" must be a string or null.',
      );
    }

    const hasSelectedGraphItemKey =
      Object.prototype.hasOwnProperty.call(rawBody, 'selectedGraphItemId') &&
      rawBody.selectedGraphItemId !== undefined;

    const selectedGraphItemId =
      rawBody.selectedGraphItemId === null || rawBody.selectedGraphItemId === undefined
        ? null
        : sanitizeWellFormedUtf16(rawBody.selectedGraphItemId);

    const cleanPrompt = sliceWellFormedUtf16(
      rawPrompt.trim(),
      MAX_PERSISTED_PROMPT_CHARS,
    );

    return {
      prompt: cleanPrompt,
      stage,
      selectedGraphItemId,
      hasSelectedGraphItemKey,
      explicitAction,
      extraHints,
    };
  }

  async function persistUserTurnStart(params: {
    projectId: string;
    stage: StageId;
    selectedGraphItemId: string | null;
    hasSelectedGraphItemKey: boolean;
    userText: string;
    turnStartDate: Date;
  }): Promise<{
    userMsgId: string;
    turnStartMs: number;
  }> {
    const cleanUserText = sanitizeWellFormedUtf16(params.userText);

    return db.transaction(async (tx) => {
      await tx.execute(
        sql`LOCK TABLE agent_messages IN SHARE ROW EXCLUSIVE MODE`,
      );

      const [allGlobalIds, projectMessageRows, projRows] = await Promise.all([
        tx
          .select({ id: schema.agentMessages.id })
          .from(schema.agentMessages),
        tx
          .select({
            sortOrder: schema.agentMessages.sortOrder,
            createdAt: schema.agentMessages.createdAt,
          })
          .from(schema.agentMessages)
          .where(eq(schema.agentMessages.projectId, params.projectId)),
        tx
          .select({ uiStateJson: schema.projects.uiStateJson })
          .from(schema.projects)
          .where(eq(schema.projects.id, params.projectId))
          .limit(1),
      ]);

      if (projRows.length === 0) {
        throw new ProjectNotFoundError(params.projectId);
      }

      const existingIdSet = new Set<string>();
      let globalMaxMsgNum = 0;
      for (const row of allGlobalIds) {
        existingIdSet.add(row.id);
        const match = row.id.match(/^MSG-(\d+)$/);
        if (match) {
          const parsed = Number.parseInt(match[1]!, 10);
          if (Number.isFinite(parsed) && parsed > globalMaxMsgNum) {
            globalMaxMsgNum = parsed;
          }
        }
      }

      let maxProjectSort = -1;
      let maxProjectCreatedAtMs = 0;
      for (const row of projectMessageRows) {
        if (row.sortOrder > maxProjectSort) {
          maxProjectSort = row.sortOrder;
        }
        const rowMs =
          row.createdAt instanceof Date ? row.createdAt.getTime() : 0;
        if (rowMs > maxProjectCreatedAtMs) {
          maxProjectCreatedAtMs = rowMs;
        }
      }

      const prevUi: ProjectUiStateJson = isPlainObject(projRows[0]?.uiStateJson)
        ? { ...projRows[0].uiStateJson }
        : {};
      const prevSeq =
        typeof prevUi.seq === 'number' && Number.isFinite(prevUi.seq)
          ? prevUi.seq
          : 1;

      let cursor = Math.max(prevSeq, globalMaxMsgNum) + 1;
      while (existingIdSet.has(`MSG-${cursor}`)) {
        cursor += 1;
      }
      const userMsgId = `MSG-${cursor}`;

      const nextSortOrder = maxProjectSort + 1;
      const createdAtMs = Math.max(
        params.turnStartDate.getTime(),
        Date.now(),
        maxProjectCreatedAtMs + 1,
      );
      const userCreatedAt = new Date(createdAtMs);

      await tx.insert(schema.agentMessages).values({
        id: userMsgId,
        projectId: params.projectId,
        role: 'user',
        timestamp: formatHHMM(userCreatedAt),
        stage: params.stage,
        text: cleanUserText,
        actionsJson: null,
        pageUpdateJson: null,
        artifactId: null,
        artifactSnapshotJson: null,
        artifactMarkdown: null,
        modelSetupCard: false,
        sortOrder: nextSortOrder,
        createdAt: userCreatedAt,
      });

      const nextUi: ProjectUiStateJson = {
        ...prevUi,
        ...(params.hasSelectedGraphItemKey
          ? { selectedGraphItemId: params.selectedGraphItemId }
          : {}),
        seq: Math.max(prevSeq + 1, cursor),
      };

      await tx
        .update(schema.projects)
        .set({
          activeStage: params.stage,
          uiStateJson: nextUi,
          updatedAt: userCreatedAt,
        })
        .where(eq(schema.projects.id, params.projectId));

      return {
        userMsgId,
        turnStartMs: createdAtMs,
      };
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
    const cleanText = sanitizeWellFormedUtf16(
      sanitizeResearcherSurfaceText(params.text),
    );
    const cleanPageUpdate = params.pageUpdate
      ? {
          ...params.pageUpdate,
          summary: sanitizeResearcherSurfaceText(params.pageUpdate.summary),
        }
      : null;

    const { assistantMsgId, assistantCreatedAt } = await db.transaction(
      async (tx) => {
        await tx.execute(
          sql`LOCK TABLE agent_messages IN SHARE ROW EXCLUSIVE MODE`,
        );

        const [allGlobalIds, projectMessageRows, projRows] = await Promise.all([
          tx
            .select({ id: schema.agentMessages.id })
            .from(schema.agentMessages),
          tx
            .select({
              sortOrder: schema.agentMessages.sortOrder,
              createdAt: schema.agentMessages.createdAt,
            })
            .from(schema.agentMessages)
            .where(eq(schema.agentMessages.projectId, params.projectId)),
          tx
            .select({ uiStateJson: schema.projects.uiStateJson })
            .from(schema.projects)
            .where(eq(schema.projects.id, params.projectId))
            .limit(1),
        ]);

        const existingIdSet = new Set<string>();
        let globalMaxMsgNum = 0;
        for (const row of allGlobalIds) {
          existingIdSet.add(row.id);
          const match = row.id.match(/^MSG-(\d+)$/);
          if (match) {
            const parsed = Number.parseInt(match[1]!, 10);
            if (Number.isFinite(parsed) && parsed > globalMaxMsgNum) {
              globalMaxMsgNum = parsed;
            }
          }
        }

        let maxProjectSort = -1;
        let maxProjectCreatedAtMs = 0;
        for (const row of projectMessageRows) {
          if (row.sortOrder > maxProjectSort) {
            maxProjectSort = row.sortOrder;
          }
          const rowMs =
            row.createdAt instanceof Date ? row.createdAt.getTime() : 0;
          if (rowMs > maxProjectCreatedAtMs) {
            maxProjectCreatedAtMs = rowMs;
          }
        }

        const latestUi: ProjectUiStateJson = isPlainObject(
          projRows[0]?.uiStateJson,
        )
          ? { ...projRows[0].uiStateJson }
          : {};
        const currentSeq =
          typeof latestUi.seq === 'number' && Number.isFinite(latestUi.seq)
            ? latestUi.seq
            : 1;

        let cursor = Math.max(currentSeq, globalMaxMsgNum) + 1;
        while (existingIdSet.has(`MSG-${cursor}`)) {
          cursor += 1;
        }
        const mintedAssistantId = `MSG-${cursor}`;

        const nextSortOrder = maxProjectSort + 1;
        const createdAt = new Date(
          Math.max(
            Date.now(),
            params.turnStartMs + 1,
            maxProjectCreatedAtMs + 1,
          ),
        );

        await tx.insert(schema.agentMessages).values({
          id: mintedAssistantId,
          projectId: params.projectId,
          role: 'agent',
          timestamp: formatHHMM(createdAt),
          stage: params.stage,
          text: cleanText,
          actionsJson:
            params.actions && params.actions.length > 0 ? params.actions : null,
          pageUpdateJson: cleanPageUpdate,
          artifactId: params.artifactId ?? null,
          artifactSnapshotJson: params.artifact ?? null,
          artifactMarkdown: params.artifactMarkdown ?? null,
          modelSetupCard: Boolean(params.modelSetupCard),
          sortOrder: nextSortOrder,
          createdAt,
        });

        await tx
          .update(schema.projects)
          .set({
            ...(params.activeStageOverride
              ? { activeStage: params.activeStageOverride }
              : {}),
            uiStateJson: {
              ...latestUi,
              seq: Math.max(currentSeq + 1, cursor + 1),
            },
            updatedAt: createdAt,
          })
          .where(eq(schema.projects.id, params.projectId));

        return {
          assistantMsgId: mintedAssistantId,
          assistantCreatedAt: createdAt,
        };
      },
    );

    const workspace = await hydrateEnrichedWorkspace(db, params.projectId);
    const hydratedMsg = workspace.agentMessages.find(
      (m) => m.id === assistantMsgId,
    );

    const fallbackMsg: AgentMessage = {
      id: assistantMsgId,
      role: 'agent',
      timestamp: formatHHMM(assistantCreatedAt),
      text: cleanText,
      ...(params.actions && params.actions.length > 0
        ? { actions: params.actions }
        : {}),
      ...(cleanPageUpdate ? { pageUpdate: cleanPageUpdate } : {}),
      ...(params.artifact
        ? { artifact: sanitizeArtifactSurface(params.artifact) }
        : {}),
      ...(params.artifactId ? { artifactId: params.artifactId } : {}),
      ...(params.artifactMarkdown
        ? {
            artifactMarkdown: sanitizeResearcherSurfaceText(
              params.artifactMarkdown,
            ),
          }
        : {}),
      ...(params.modelSetupCard ? { modelSetupCard: true } : {}),
    };

    const sanitizedWorkspace = sanitizeWorkspaceSurface(workspace);
    const chosenMsg = hydratedMsg ?? fallbackMsg;
    const sanitizedMessage: AgentMessage = {
      ...chosenMsg,
      text: sanitizeResearcherSurfaceText(chosenMsg.text),
      ...(chosenMsg.pageUpdate
        ? {
            pageUpdate: {
              ...chosenMsg.pageUpdate,
              summary: sanitizeResearcherSurfaceText(chosenMsg.pageUpdate.summary),
            },
          }
        : {}),
      ...(chosenMsg.artifact
        ? { artifact: sanitizeArtifactSurface(chosenMsg.artifact) }
        : {}),
      ...(typeof chosenMsg.artifactMarkdown === 'string'
        ? {
            artifactMarkdown: sanitizeResearcherSurfaceText(
              chosenMsg.artifactMarkdown,
            ),
          }
        : {}),
    };

    return {
      message: sanitizedMessage,
      workspace: sanitizedWorkspace,
    };
  }

  async function executeSerializedTurn(
    params: RunSidekickStreamParams,
  ): Promise<void> {
    const { projectId, request, emit, signal } = params;

    const rawEmit: SidekickSseEmitter = (event, data) => {
      if (signal?.aborted) return;
      emit(event, data);
    };

    const turnStreamSanitizer = createStreamingSurfaceSanitizer((cleanDelta) =>
      rawEmit('token_delta', { delta: cleanDelta }),
    );

    const safeEmit: SidekickSseEmitter = (event, data) => {
      if (signal?.aborted) return;
      if (event === 'token_delta') {
        const d = data as SidekickSseEventMap['token_delta'];
        turnStreamSanitizer.push(d.delta);
        return;
      }
      if (event === 'step_plan') {
        const p = data as SidekickSseEventMap['step_plan'];
        rawEmit('step_plan', {
          ...p,
          steps: p.steps.map((s) => sanitizeResearcherSurfaceText(s)),
        });
        return;
      }
      if (event === 'step_progress') {
        const p = data as SidekickSseEventMap['step_progress'];
        rawEmit('step_progress', {
          ...p,
          stepLabel: sanitizeResearcherSurfaceText(p.stepLabel),
        });
        return;
      }
      if (event === 'page_update') {
        const p = data as SidekickSseEventMap['page_update'];
        rawEmit('page_update', {
          ...p,
          summary: sanitizeResearcherSurfaceText(p.summary),
        });
        return;
      }
      if (event === 'state_patch') {
        const patch = data as SidekickSseEventMap['state_patch'];
        rawEmit('state_patch', {
          ...patch,
          ...(patch.workspace
            ? { workspace: sanitizeWorkspaceSurface(patch.workspace) }
            : {}),
        });
        return;
      }
      if (event === 'message_final') {
        turnStreamSanitizer.flush();
        const f = data as SidekickSseEventMap['message_final'];
        rawEmit('message_final', {
          ...f,
          ...(f.workspace
            ? { workspace: sanitizeWorkspaceSurface(f.workspace) }
            : {}),
          message: {
            ...f.message,
            text: sanitizeResearcherSurfaceText(f.message.text),
            ...(f.message.pageUpdate
              ? {
                  pageUpdate: {
                    ...f.message.pageUpdate,
                    summary: sanitizeResearcherSurfaceText(
                      f.message.pageUpdate.summary,
                    ),
                  },
                }
              : {}),
            ...(f.message.artifact
              ? { artifact: sanitizeArtifactSurface(f.message.artifact) }
              : {}),
            ...(typeof f.message.artifactMarkdown === 'string'
              ? {
                  artifactMarkdown: sanitizeResearcherSurfaceText(
                    f.message.artifactMarkdown,
                  ),
                }
              : {}),
          },
        });
        return;
      }
      if (event === 'error') {
        turnStreamSanitizer.flush();
        const e = data as SidekickSseEventMap['error'];
        rawEmit('error', {
          ...e,
          message: sanitizeResearcherSurfaceText(e.message),
        });
        return;
      }
      rawEmit(event, data);
    };

    let stepIdxCounter = -1;
    const emitStepProgress = (stepLabel: string, skill: string): void => {
      stepIdxCounter += 1;
      safeEmit('step_progress', {
        activeStepIdx: stepIdxCounter,
        stepLabel,
        skill,
      });
    };

    const makeSkillCtx = (skillName: string): SkillExecutionContext => ({
      db,
      blobStorage,
      modelRouter,
      projectId,
      stage: request.stage,
      emitStep: (stepLabel: string) => emitStepProgress(stepLabel, skillName),
      emitTokenDelta: (delta: string) => safeEmit('token_delta', { delta }),
    });

    const emitReplyPreviewDelta = (replyText: string): void => {
      if (!replyText || signal?.aborted) return;
      const cleaned = sanitizeResearcherSurfaceText(replyText);
      const preview = sliceWellFormedUtf16(cleaned, 480);
      turnStreamSanitizer.push(preview);
      turnStreamSanitizer.flush();
    };

    const turnStartDate = new Date();
    let turnStartMs = turnStartDate.getTime();
    const userDisplayText =
      request.prompt.length > 0
        ? request.prompt
        : defaultDisplayPromptForAction(request.explicitAction);
    const llmPrompt = clampPromptForLlm(userDisplayText);

    const runOnboardingFallback = async (
      missingSlot: TaskModelSlot | null,
    ): Promise<void> => {
      const onboardingSkill = registry.getSkill('model-onboarding');
      if (stepIdxCounter < 0) {
        safeEmit('step_plan', {
          steps: [
            'Checking 4-slot model configuration & compliance status…',
            'Preparing inline model onboarding card…',
          ],
          skillChain: ['model-onboarding'],
        });
      }
      emitStepProgress(
        missingSlot
          ? `Slot "${missingSlot}" is unconfigured — opening inline model setup…`
          : 'Inspecting 4-slot model configuration & Codex CLI status…',
        'model-onboarding',
      );

      const onboardOut = await onboardingSkill.run(
        {
          action: 'status',
          prompt: llmPrompt,
          stage: request.stage,
          missingSlot,
          persistMessage: false,
        },
        makeSkillCtx('model-onboarding'),
      );

      emitReplyPreviewDelta(onboardOut.assistantMessage.text);

      const finalized = await persistAssistantAndHydrate({
        projectId,
        turnStartMs,
        stage: request.stage,
        text: onboardOut.assistantMessage.text,
        actions: onboardOut.assistantMessage.actions ?? null,
        pageUpdate: onboardOut.assistantMessage.pageUpdate ?? null,
        modelSetupCard: true,
      });

      safeEmit('message_final', {
        message: finalized.message,
        workspace: finalized.workspace,
        modelStatus: onboardOut.status,
      });
    };

    const handleCurateFirstBlocked = async (
      err: CurateFirstGateError,
    ): Promise<void> => {
      const actions: AgentActionChip[] = [
        {
          id: 'act-curate-first-goto-sources',
          label: 'Go to 01 Curate',
          actionType: 'goto_stage',
          payload: 'sources',
        },
        {
          id: 'act-curate-first-add-source',
          label: 'Add Field Source',
          actionType: 'open_add_source',
          payload: 'modal',
        },
      ];
      emitReplyPreviewDelta(err.message);
      const finalized = await persistAssistantAndHydrate({
        projectId,
        turnStartMs,
        stage: 'ontology',
        text: err.message,
        actions,
      });
      safeEmit('message_final', {
        message: finalized.message,
        workspace: finalized.workspace,
      });
    };

    try {
      const userTurn = await persistUserTurnStart({
        projectId,
        stage: request.stage,
        selectedGraphItemId: request.selectedGraphItemId,
        hasSelectedGraphItemKey: request.hasSelectedGraphItemKey,
        userText: userDisplayText,
        turnStartDate,
      });
      const userMsgId = userTurn.userMsgId;
      turnStartMs = userTurn.turnStartMs;

      if (signal?.aborted) return;

      const promptHead = sliceClassifierHead(request.prompt);

      // 1. Direct Model Onboarding (Skill 0)
      if (
        request.explicitAction?.kind === 'open_model_setup' ||
        (!request.explicitAction && isModelOnboardingIntent(promptHead))
      ) {
        await runOnboardingFallback(null);
        return;
      }

      // Load current workspace & project presets (both staged & already-ingested) to make stage-aware routing decisions
      const [initialWorkspace, projectPresetRows] = await Promise.all([
        hydrateEnrichedWorkspace(db, projectId),
        db
          .select({ presetId: schema.sources.presetId })
          .from(schema.sources)
          .where(
            and(
              eq(schema.sources.projectId, projectId),
              isNotNull(schema.sources.presetId),
            ),
          ),
      ]);

      if (signal?.aborted) return;

      const projectPresetIds = new Set(
        projectPresetRows
          .map((r) => r.presetId)
          .filter((v): v is string => Boolean(v)),
      );

      const effectiveSelectedGraphItemId: string | null =
        request.hasSelectedGraphItemKey
          ? request.selectedGraphItemId
          : (initialWorkspace.selectedGraphItemId ?? null);

      const focusedSlices = initialWorkspace.slices.filter((sl) => {
        if (!sl.focused) return false;
        const parent = initialWorkspace.sources.find((s) => s.id === sl.sourceId);
        return parent ? parent.included : true;
      });

      const manageableRouter =
        'getSlotProviderKind' in modelRouter &&
        typeof modelRouter.getSlotProviderKind === 'function' &&
        'runAgentTurn' in modelRouter &&
        typeof modelRouter.runAgentTurn === 'function'
          ? (modelRouter as import('../providers/modelRouter').ManageableModelRouter)
          : null;

      const activeDeepKind = manageableRouter
        ? await manageableRouter.getSlotProviderKind('deep_reasoning')
        : null;
      const activeFastKind =
        activeDeepKind ??
        (manageableRouter
          ? await manageableRouter.getSlotProviderKind('fast_extract')
          : null);
      const isAutonomousCliHarnessActive =
        activeFastKind === 'antigravity_acp' ||
        activeFastKind === 'claude_cli' ||
        activeFastKind === 'dsh_cli' ||
        activeFastKind === 'pi_cli';
      const turnWritePolicy = classifyTurnWritePolicy(
        request.prompt,
        request.stage,
        Boolean(request.explicitAction),
      );
      const allowNlWrites = !turnWritePolicy.readOnly;
      const isDirectStage03KgBuild =
        !request.explicitAction &&
        allowNlWrites &&
        !isCompoundMultiStagePrompt(request.prompt) &&
        (isKnowledgeGraphBuildPrompt(promptHead) ||
          detectStage03KgBuildIntent(
            request.prompt,
            request.stage,
            initialWorkspace,
          )) &&
        !isDiagnosticOrInterrogativeGraphPrompt(promptHead, request.stage);

      const isDirectDeliverableSynthesis =
        !request.explicitAction &&
        allowNlWrites &&
        !isCompoundMultiStagePrompt(request.prompt) &&
        detectDeliverableIntent(
          request.prompt,
          initialWorkspace.latestArtifact,
          request.stage,
        ) !== null;

      const isDirectStage03Governance =
        !request.explicitAction &&
        allowNlWrites &&
        !isCompoundMultiStagePrompt(request.prompt) &&
        detectStage03GovernanceAdjudicationIntent(request.prompt, request.stage) &&
        !isDiagnosticOrInterrogativeGraphPrompt(promptHead, request.stage);

      const tryRunAutonomousAgent = async (): Promise<boolean> => {
        if (!manageableRouter) {
          return false;
        }
        let streamedAgentTokens = false;
        const agentOutcome = await runAutonomousAgentTurn({
          db,
          blobStorage,
          modelRouter: manageableRouter,
          skillRegistry: registry,
          projectId,
          userMsgId,
          prompt: llmPrompt,
          stage: request.stage,
          selectedGraphItemId: effectiveSelectedGraphItemId,
          initialWorkspace,
          signal,
          emitStepPlan: (steps, skillChain) =>
            safeEmit('step_plan', { steps, skillChain }),
          emitStepProgress: (stepLabel, skill) =>
            emitStepProgress(stepLabel, skill),
          emitStatePatch: (ws) => safeEmit('state_patch', { workspace: ws }),
          emitPageUpdate: (pu) => safeEmit('page_update', pu),
          emitTokenDelta: (delta) => {
            if (!delta || signal?.aborted) return;
            streamedAgentTokens = true;
            safeEmit('token_delta', { delta });
          },
        });
        if (!agentOutcome.handled) {
          return false;
        }
        if (!streamedAgentTokens) {
          emitReplyPreviewDelta(agentOutcome.replyText);
        }
        const finalStage = agentOutcome.latestPageUpdate?.stage ?? request.stage;
        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: finalStage,
          activeStageOverride: agentOutcome.latestPageUpdate?.stage,
          text: agentOutcome.replyText,
          actions:
            agentOutcome.actions.length > 0 ? agentOutcome.actions : null,
          pageUpdate: agentOutcome.latestPageUpdate,
          artifactId: agentOutcome.latestArtifact?.artifactId ?? null,
          artifact: agentOutcome.latestArtifact?.artifact ?? null,
          artifactMarkdown:
            agentOutcome.latestArtifact?.artifactMarkdown ?? null,
        });
        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
        return true;
      };

      // 1a. Non-mutating greeting / negative-consent / deferred-hypothetical guard
      if (
        !request.explicitAction &&
        !isAutonomousCliHarnessActive &&
        isNonMutatingAckOrRefusalPrompt(promptHead)
      ) {
        const replyText = buildNonMutatingAckReply(
          request.prompt,
          initialWorkspace,
        );
        emitReplyPreviewDelta(replyText);
        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: request.stage,
          text: replyText,
        });
        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
        return;
      }

      // 1b. Autonomous Agent Mode:
      // - Whenever an MCP-first CLI harness (`antigravity_acp`, `claude_cli`, `dsh_cli`, `pi_cli`) is active, delegate general NL turns to MCP Skills (except direct deterministic Stage 03/04 skills).
      // - For other runtimes (`codex_cli`, `gemini_api`, `vertex_adc`, `openai_compatible`), delegate explicit compound multi-stage prompts to the tool-calling agent harness.
      if (
        !request.explicitAction &&
        !isDirectStage03KgBuild &&
        !isDirectDeliverableSynthesis &&
        !isDirectStage03Governance &&
        (isAutonomousCliHarnessActive || isCompoundMultiStagePrompt(request.prompt))
      ) {
        if (await tryRunAutonomousAgent()) {
          return;
        }
      }

      // 2. Staged Case #04 Preset Ingestion (idempotent across repeat NL clicks)
      const matchedPresetId =
        request.explicitAction?.kind === 'ingest_preset'
          ? request.explicitAction.presetId
          : !request.explicitAction && allowNlWrites
            ? matchCase04PresetPrompt(request.prompt, projectPresetIds)
            : null;

      if (matchedPresetId) {
        safeEmit('step_plan', {
          steps: [
            `Activating staged field preset ${matchedPresetId}…`,
            'Projecting preset anchors & slices into workspace…',
          ],
          skillChain: ['multimodal-slicer'],
        });
        emitStepProgress(
          `Ingesting staged field evidence (${matchedPresetId})…`,
          'multimodal-slicer',
        );

        const stayOnStage = request.stage === 'studio';
        const presetResult = await ingestCase04Preset(
          db,
          projectId,
          matchedPresetId,
          { stayOnStage },
        );
        const enrichedWs = await enrichWorkspaceNonSeedSlices(
          db,
          presetResult.workspace,
        );
        const targetStage: StageId = stayOnStage ? 'studio' : 'sources';
        const pageUpdate: PageUpdateNotice = {
          stage: targetStage,
          summary: presetResult.alreadyIngested
            ? `Preset ${matchedPresetId} is already active in this workspace.`
            : `Ingested field preset ${matchedPresetId} into the active workspace.`,
        };

        safeEmit('state_patch', { workspace: enrichedWs });
        safeEmit('page_update', pageUpdate);

        const replyText = presetResult.alreadyIngested
          ? `Preset **${matchedPresetId}** was already ingested — all associated slices and graph evidence remain active.`
          : `Added **${matchedPresetId}** into the investigation (${enrichedWs.sources.length} sources, ${enrichedWs.slices.length} slices).`;

        emitReplyPreviewDelta(replyText);

        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: targetStage,
          text: replyText,
          pageUpdate,
          actions:
            targetStage === 'sources'
              ? [
                  {
                    id: 'act-preset-goto-studio',
                    label: 'Inspect in 03 Graph',
                    actionType: 'goto_stage',
                    payload: 'studio',
                  },
                ]
              : undefined,
        });

        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
        return;
      }

      // 3. Natural-Language Lens Comparison (when >= 2 lenses exist and no explicitAction)
      if (
        !request.explicitAction &&
        isLensComparisonPrompt(request.prompt, initialWorkspace.lenses ?? [])
      ) {
        safeEmit('step_plan', {
          steps: ['Comparing entity & relation projections across project lenses…'],
          skillChain: ['ontology-architect'],
        });
        emitStepProgress(
          'Comparing Domain -> Range coverage across candidate lenses…',
          'ontology-architect',
        );

        const { replyText, actions } = buildLensComparisonReply(
          initialWorkspace,
          request.prompt,
        );
        emitReplyPreviewDelta(replyText);

        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: request.stage,
          text: replyText,
          actions,
        });

        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
        return;
      }

      const switchSelectedGraphItemId =
        request.stage === 'studio' ? effectiveSelectedGraphItemId : null;

      // 4. Fast <10ms Lens Switch by Name (zero LLM calls)
      if (!request.explicitAction && allowNlWrites) {
        const targetLens = matchTargetLensSwitch(
          request.prompt,
          initialWorkspace.lenses ?? [],
          request.stage,
          switchSelectedGraphItemId,
        );
        if (targetLens) {
          const lensKey = targetLens.slug ?? targetLens.id;
          safeEmit('step_plan', {
            steps: [`Projecting shared ontology pool through "${targetLens.name}"…`],
            skillChain: ['ontology-architect'],
          });
          emitStepProgress(
            `Switching active lens to "${targetLens.name}"…`,
            'ontology-architect',
          );

          const targetStage: StageId =
            request.stage === 'studio' ? 'studio' : 'ontology';
          const switched = await switchProjectLens(db, projectId, lensKey, targetStage);
          const enrichedWs = await enrichWorkspaceNonSeedSlices(db, switched.workspace);
          const pageUpdate: PageUpdateNotice = {
            stage: targetStage,
            summary: `Switched active lens to ${targetLens.name} (${switched.elapsedMs.toFixed(1)} ms).`,
          };

          safeEmit('state_patch', { workspace: enrichedWs });
          safeEmit('page_update', pageUpdate);

          const replyText = `Switched active lens to **${targetLens.name}** (${targetLens.entityTypes.length} entity types · ${targetLens.relationTypes.length} relation types) in \`${switched.elapsedMs.toFixed(1)} ms\` without re-running extraction.`;
          emitReplyPreviewDelta(replyText);

          const finalized = await persistAssistantAndHydrate({
            projectId,
            turnStartMs,
            stage: pageUpdate.stage,
            text: replyText,
            pageUpdate,
            actions: [
              {
                id: 'act-after-lens-goto-studio',
                label: 'Explore in 03 Graph',
                actionType: 'goto_stage',
                payload: 'studio',
              },
            ],
          });

          safeEmit('message_final', {
            message: finalized.message,
            workspace: finalized.workspace,
          });
          return;
        }

        const isUnmatchedSwitch = isUnmatchedPureLensSwitchAttempt(
          request.prompt,
          request.stage,
          initialWorkspace.lenses ?? [],
          switchSelectedGraphItemId,
        );
        const isBareSelfSwitch =
          !isUnmatchedSwitch &&
          isBareSelfOrDeicticLensSwitchPrompt(request.prompt, request.stage);

        if (isUnmatchedSwitch || isBareSelfSwitch) {
          const currentLenses = initialWorkspace.lenses ?? [];
          const isZhPrompt = /[\u4e00-\u9fff]/.test(request.prompt);

          if (currentLenses.length === 0) {
            safeEmit('step_plan', {
              steps: ['Checking project ontology & candidate lens status…'],
              skillChain: ['ontology-architect'],
            });
            emitStepProgress(
              'No research lenses have been induced for this project yet…',
              'ontology-architect',
            );

            const hasReadySlices = focusedSlices.length > 0;
            const coldStartReplyText = hasReadySlices
              ? isZhPrompt
                ? `当前课题尚未归纳任何研究透镜（冷启动待归纳状态，已有 ${focusedSlices.length} 条聚焦切片就绪）。请先在 **02 Ontology** 归纳候选研究透镜，再进行视角切换。`
                : `No research lenses have been induced for this project yet (${focusedSlices.length} focused slice(s) ready in cold-start state). Induce candidate research lenses in **02 Ontology** first before switching lenses.`
              : isZhPrompt
                ? '当前课题尚未添加聚焦切片或归纳研究透镜（严格遵循 Curate-First 门禁）。请先在 **01 Curate** 导入并聚焦田野素材切片，再归纳与切换研究透镜。'
                : 'No focused slices or research lenses exist in this project yet (Curate-First gate). Add and focus Stage 01 field slices first before inducing or switching research lenses.';

            const coldStartActions: AgentActionChip[] = hasReadySlices
              ? [
                  {
                    id: 'act-coldstart-induce-lenses',
                    label: isZhPrompt ? '归纳研究透镜' : 'Induce Research Lenses',
                    actionType: 'induce_lenses',
                    payload: 'induce',
                  },
                ]
              : [
                  {
                    id: 'act-coldstart-goto-sources',
                    label: 'Go to 01 Curate',
                    actionType: 'goto_stage',
                    payload: 'sources',
                  },
                  {
                    id: 'act-coldstart-add-source',
                    label: 'Add Field Source',
                    actionType: 'open_add_source',
                    payload: 'modal',
                  },
                ];

            emitReplyPreviewDelta(coldStartReplyText);

            const finalized = await persistAssistantAndHydrate({
              projectId,
              turnStartMs,
              stage: request.stage,
              text: coldStartReplyText,
              actions: coldStartActions,
            });

            safeEmit('message_final', {
              message: finalized.message,
              workspace: finalized.workspace,
            });
            return;
          }

          if (isBareSelfSwitch) {
            safeEmit('step_plan', {
              steps: ['Confirming currently active ontology lens projection…'],
              skillChain: ['ontology-architect'],
            });
            emitStepProgress(
              'Keeping currently active ontology lens projection…',
              'ontology-architect',
            );

            const activeLensObj =
              currentLenses.find(
                (l) =>
                  (l.slug ?? l.id) === initialWorkspace.activeLens ||
                  l.id === initialWorkspace.activeLens,
              ) ?? null;
            const activeLensName = activeLensObj
              ? activeLensObj.shortLabel &&
                activeLensObj.shortLabel !== activeLensObj.name
                ? `${activeLensObj.name} (${activeLensObj.shortLabel})`
                : activeLensObj.name
              : initialWorkspace.activeLens;

            const selfReplyText = isZhPrompt
              ? `当前课题已处于 **${activeLensName}** 视角下，激活透镜与本体 Schema 保持不变。`
              : `Keeping the currently active **${activeLensName}** lens — active lens projection and ontology schema remain unchanged.`;

            const selfActions: AgentActionChip[] = currentLenses
              .slice(0, 3)
              .map((lens) => ({
                id: `act-available-lens-${lens.slug ?? lens.id}`,
                label: `Switch to ${lens.shortLabel || lens.name}`,
                actionType: 'apply_lens',
                payload: lens.slug ?? lens.id,
              }));

            emitReplyPreviewDelta(selfReplyText);

            const finalized = await persistAssistantAndHydrate({
              projectId,
              turnStartMs,
              stage: request.stage,
              text: selfReplyText,
              actions: selfActions,
            });

            safeEmit('message_final', {
              message: finalized.message,
              workspace: finalized.workspace,
            });
            return;
          }

          safeEmit('step_plan', {
            steps: ['Checking available ontology lenses in project workspace…'],
            skillChain: ['ontology-architect'],
          });
          emitStepProgress(
            'Verifying requested lens against active project lenses…',
            'ontology-architect',
          );

          const availableLensList = currentLenses
            .map((l) =>
              l.shortLabel && l.shortLabel !== l.name
                ? `**${l.shortLabel}** (${l.name})`
                : `**${l.name}**`,
            )
            .join(', ');
          const replyText = isZhPrompt
            ? `未找到匹配的研究透镜。当前课题可用透镜为：${availableLensList}（当前激活透镜与本体 Schema 保持不变）。`
            : `No matching research lens was found in this project. Available lenses: ${availableLensList} (active lens and ontology schema remain unchanged).`;

          const actions: AgentActionChip[] = currentLenses
            .slice(0, 3)
            .map((lens) => ({
              id: `act-available-lens-${lens.slug ?? lens.id}`,
              label: `Switch to ${lens.shortLabel || lens.name}`,
              actionType: 'apply_lens',
              payload: lens.slug ?? lens.id,
            }));

          emitReplyPreviewDelta(replyText);

          const finalized = await persistAssistantAndHydrate({
            projectId,
            turnStartMs,
            stage: request.stage,
            text: replyText,
            actions,
          });

          safeEmit('message_final', {
            message: finalized.message,
            workspace: finalized.workspace,
          });
          return;
        }
      }

      // 5. Canvas Highlight Filter ("Highlight tensions and hypotheses on the graph")
      if (!request.explicitAction && allowNlWrites) {
        const highlightMatch = matchCanvasHighlightFilter(
          request.prompt,
          request.stage,
          initialWorkspace,
        );
        if (highlightMatch) {
          safeEmit('step_plan', {
            steps: ['Updating Stage 03 epistemic edge canvas filter…'],
            skillChain: ['epistemic-auditor'],
          });
          emitStepProgress(
            'Applying epistemic edge highlight filter to graph canvas…',
            'epistemic-auditor',
          );

          const projRows = await db
            .select({ uiStateJson: schema.projects.uiStateJson })
            .from(schema.projects)
            .where(eq(schema.projects.id, projectId))
            .limit(1);
          const prevUi: ProjectUiStateJson = isPlainObject(
            projRows[0]?.uiStateJson,
          )
            ? { ...projRows[0].uiStateJson }
            : {};

          await db
            .update(schema.projects)
            .set({
              activeStage: 'studio',
              uiStateJson: {
                ...prevUi,
                graphCanvasFilter: highlightMatch.filter,
                ...(highlightMatch.selectedItemId
                  ? { selectedGraphItemId: highlightMatch.selectedItemId }
                  : {}),
                notice: highlightMatch.summary,
              },
              updatedAt: new Date(),
            })
            .where(eq(schema.projects.id, projectId));

          const patchedWs = await hydrateEnrichedWorkspace(db, projectId);
          const pageUpdate: PageUpdateNotice = {
            stage: 'studio',
            summary: highlightMatch.summary,
          };

          safeEmit('state_patch', { workspace: patchedWs });
          safeEmit('page_update', pageUpdate);
          emitReplyPreviewDelta(highlightMatch.reply);

          const finalized = await persistAssistantAndHydrate({
            projectId,
            turnStartMs,
            stage: 'studio',
            text: highlightMatch.reply,
            pageUpdate,
          });

          safeEmit('message_final', {
            message: finalized.message,
            workspace: finalized.workspace,
          });
          return;
        }
      }

      // Determine primary skill route for remaining explicit actions & natural-language prompts
      const nlDeliverable =
        !request.explicitAction && allowNlWrites
          ? detectDeliverableIntent(
              request.prompt,
              initialWorkspace.latestArtifact,
              request.stage,
            )
          : null;

      // 6. Deliverable Synthesis & Inline Section Rewrite (Skill 7: grounded-synthesizer)
      if (
        request.explicitAction?.kind === 'synthesize_artifact' ||
        nlDeliverable !== null
      ) {
        if (!(await modelRouter.isSlotConfigured('deep_reasoning'))) {
          await runOnboardingFallback('deep_reasoning');
          return;
        }

        const synthSkill = registry.getSkill('grounded-synthesizer');
        const artifactKind: DeliverableKind =
          request.explicitAction?.kind === 'synthesize_artifact'
            ? request.explicitAction.artifactKind
            : nlDeliverable!.kind;

        const parentArtifactId =
          request.explicitAction?.kind === 'synthesize_artifact'
            ? (request.explicitAction.parentArtifactId ?? null)
            : nlDeliverable?.isSectionRewrite
              ? (initialWorkspace.latestArtifact?.id ?? null)
              : null;

        const targetSectionIndex =
          request.explicitAction?.kind === 'synthesize_artifact'
            ? (request.explicitAction.targetSectionIndex ?? null)
            : (nlDeliverable?.inferredSectionIndex ?? null);

        safeEmit('step_plan', {
          steps: [
            'Loading governed Stage 03 subgraph & slice provenance…',
            targetSectionIndex !== null
              ? `Rewriting section ${targetSectionIndex + 1} with grounded KG citations…`
              : `Synthesizing grounded ${artifactKind} deliverable…`,
            'Validating graph concept & source excerpt provenance deterministically…',
          ],
          skillChain: ['grounded-synthesizer'],
        });

        const synthPrompt =
          llmPrompt ||
          (request.extraHints.rewriteInstruction
            ? clampPromptForLlm(request.extraHints.rewriteInstruction)
            : `Synthesize ${artifactKind} deliverable`);

        const synthOut = await synthSkill.run(
          {
            artifactKind,
            prompt: synthPrompt,
            parentArtifactId,
            targetArtifactId: request.extraHints.targetArtifactId ?? null,
            targetSectionIndex,
            sectionId: request.extraHints.sectionId ?? null,
            targetSectionHeading: request.extraHints.targetSectionHeading ?? null,
            messageId: userMsgId,
          },
          makeSkillCtx('grounded-synthesizer'),
        );

        const synthDidMutate =
          typeof (synthOut as { mutated?: boolean }).mutated === 'boolean'
            ? Boolean((synthOut as { mutated?: boolean }).mutated)
            : Boolean(synthOut.artifactId && synthOut.versionNo > 0);
        const enrichedWs = sanitizeWorkspaceSurface(
          await enrichWorkspaceNonSeedSlices(
            db,
            synthOut.workspace,
          ),
        );
        safeEmit('state_patch', { workspace: enrichedWs });
        if (synthDidMutate) {
          safeEmit('page_update', {
            ...synthOut.pageUpdate,
            summary: sanitizeResearcherSurfaceText(synthOut.pageUpdate.summary),
          });
        }
        emitReplyPreviewDelta(sanitizeResearcherSurfaceText(synthOut.replyText));

        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: synthOut.pageUpdate.stage,
          text: synthOut.replyText,
          actions: synthOut.actions,
          pageUpdate: synthDidMutate ? synthOut.pageUpdate : null,
          artifactId: synthDidMutate && synthOut.artifactId ? synthOut.artifactId : null,
          artifact: synthDidMutate && synthOut.artifactId ? synthOut.artifact : null,
          artifactMarkdown:
            synthDidMutate && synthOut.artifactId ? synthOut.artifactMarkdown : null,
        });

        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
        return;
      }

      // 7. Cross-Stage Ontology Induction & Knowledge Graph Extraction Chain: SK3 -> SK4 -> SK5 (or SK4 -> SK5)
      const requestsOntologyInduction =
        !request.explicitAction &&
        allowNlWrites &&
        isOntologyInductionPrompt(promptHead) &&
        !isDiagnosticOrInterrogativeGraphPrompt(promptHead);
      const requestsKgBuild =
        !request.explicitAction &&
        allowNlWrites &&
        (isKnowledgeGraphBuildPrompt(promptHead) ||
          detectStage03KgBuildIntent(
            request.prompt,
            request.stage,
            initialWorkspace,
          )) &&
        !isDiagnosticOrInterrogativeGraphPrompt(promptHead);
      const hasZeroOntologyTypes =
        initialWorkspace.entityTypes.length === 0 &&
        (initialWorkspace.lenses ?? []).every((l) => l.entityTypes.length === 0);
      const shouldInduceLenses =
        request.explicitAction?.kind === 'induce_lenses' ||
        requestsOntologyInduction ||
        (requestsKgBuild && (initialWorkspace.ontologyColdStart || hasZeroOntologyTypes));

      if (shouldInduceLenses) {
        const sk3 = registry.getSkill('ontology-architect');
        const sk4 = registry.getSkill('kg-extractor-resolver');
        const sk5 = registry.getSkill('epistemic-auditor');

        safeEmit('step_plan', {
          steps: [
            'Inducing 3 comparative research lenses from focused Stage 01 slices…',
            'Extracting shared base entities & observed relations across union pool…',
            'Auditing cross-source tensions, causal hypotheses & evidence gaps…',
          ],
          skillChain: [
            'ontology-architect',
            'kg-extractor-resolver',
            'epistemic-auditor',
          ],
        });

        // Strict Curate-First check FIRST: when 0 focused slices exist, let SK3 throw CurateFirstGateError immediately (0 LLM calls, 0 DB writes)
        if (focusedSlices.length === 0) {
          await sk3.run(
            {
              mode: 'induce_lenses',
              prompt: llmPrompt,
              messageId: userMsgId,
            },
            makeSkillCtx('ontology-architect'),
          );
          return;
        }

        // Pre-flight check BOTH chained model slots BEFORE mutating DB in SK3
        if (!(await modelRouter.isSlotConfigured('deep_reasoning'))) {
          await runOnboardingFallback('deep_reasoning');
          return;
        }
        if (!(await modelRouter.isSlotConfigured('fast_extract'))) {
          await runOnboardingFallback('fast_extract');
          return;
        }
        if (signal?.aborted) return;

        // Finish dependent writes once ontology induction has started, even if the SSE client disconnects.
        const sk3Out = await sk3.run(
          {
            mode: 'induce_lenses',
            prompt: llmPrompt,
            messageId: userMsgId,
          },
          makeSkillCtx('ontology-architect'),
        );
        const wsAfterSk3 = await enrichWorkspaceNonSeedSlices(
          db,
          sk3Out.workspace,
        );
        safeEmit('state_patch', { workspace: wsAfterSk3 });
        safeEmit('page_update', sk3Out.pageUpdate);

        const sk4Out = await sk4.run(
          {
            mode: 'full',
            entityTypeIds: sk3Out.unionEntityTypeIds,
            relationTypeIds: sk3Out.unionRelationTypeIds,
            messageId: userMsgId,
          },
          makeSkillCtx('kg-extractor-resolver'),
        );
        const wsAfterSk4 = await enrichWorkspaceNonSeedSlices(
          db,
          sk4Out.workspace,
        );
        safeEmit('state_patch', { workspace: wsAfterSk4 });

        const sk5Out = await sk5.run(
          {
            prompt: llmPrompt,
            messageId: userMsgId,
          },
          makeSkillCtx('epistemic-auditor'),
        );
        const wantsStudioGraphView =
          requestsKgBuild || /\bknowledge\s+graph\b|知识图谱|图谱|建图/i.test(promptHead);
        const finalPageUpdate: PageUpdateNotice = wantsStudioGraphView
          ? {
              stage: 'studio',
              summary: `Built ontology framework (v${sk3Out.schemaVersion}) and extracted ${sk4Out.canonicalNodesCreated} entities & ${sk4Out.observedTriplesInserted} relations into 03 Knowledge Graph.`,
            }
          : sk3Out.pageUpdate;
        const wsAfterSk5Raw = await enrichWorkspaceNonSeedSlices(
          db,
          sk5Out.workspace,
        );
        const wsAfterSk5: StudioState = {
          ...wsAfterSk5Raw,
          stage: finalPageUpdate.stage,
        };
        safeEmit('state_patch', { workspace: wsAfterSk5 });
        safeEmit('page_update', finalPageUpdate);

        const lensNames = sk3Out.lenses.map((l) => `**${l.name}**`).join(', ');
        const combinedReply = [
          sk3Out.replyText,
          '',
          `- **Induced Lenses (Schema v${sk3Out.schemaVersion})**: ${lensNames}.`,
          `- **Shared Base KG**: **${sk4Out.canonicalNodesCreated}** canonical node(s), **${sk4Out.mentionsInserted}** grounded mention(s), and **${sk4Out.observedTriplesInserted}** observed relation(s).`,
          `- **Epistemic Audit**: **${sk5Out.tensionsInferred}** cross-source tension(s), **${sk5Out.hypothesesInferred}** causal hypothesis lead(s), and **${sk5Out.evidenceGaps.length}** field evidence gap(s).`,
        ].join('\n');

        emitReplyPreviewDelta(combinedReply);

        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: finalPageUpdate.stage,
          activeStageOverride: finalPageUpdate.stage,
          text: combinedReply,
          actions: sk3Out.actions,
          pageUpdate: finalPageUpdate,
        });

        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
        return;
      }

      if (requestsKgBuild && !initialWorkspace.ontologyColdStart && !hasZeroOntologyTypes) {
        if (focusedSlices.length === 0) {
          await handleCurateFirstBlocked(
            new CurateFirstGateError(
              'Curate-First gate: focus at least 1 field slice in 01 Curate before extracting the knowledge graph.',
            ),
          );
          return;
        }
        if (!(await modelRouter.isSlotConfigured('fast_extract'))) {
          await runOnboardingFallback('fast_extract');
          return;
        }
        if (!(await modelRouter.isSlotConfigured('deep_reasoning'))) {
          await runOnboardingFallback('deep_reasoning');
          return;
        }
        if (signal?.aborted) return;

        const sk4 = registry.getSkill('kg-extractor-resolver');
        const sk5 = registry.getSkill('epistemic-auditor');
        safeEmit('step_plan', {
          steps: [
            'Extracting entities & observed relations across focused slices…',
            'Auditing cross-source tensions, causal hypotheses & evidence gaps…',
          ],
          skillChain: ['kg-extractor-resolver', 'epistemic-auditor'],
        });

        const allEntityTypeIds = Array.from(
          new Set([
            ...initialWorkspace.entityTypes.map((e) => e.id),
            ...(initialWorkspace.lenses ?? []).flatMap((l) =>
              l.entityTypes.map((e) => e.id),
            ),
          ]),
        );
        const allRelationTypeIds = Array.from(
          new Set([
            ...initialWorkspace.relationTypes.map((r) => r.id),
            ...(initialWorkspace.lenses ?? []).flatMap((l) =>
              l.relationTypes.map((r) => r.id),
            ),
          ]),
        );

        const sk4Out = await sk4.run(
          {
            mode: 'full',
            entityTypeIds: allEntityTypeIds,
            relationTypeIds: allRelationTypeIds,
            messageId: userMsgId,
          },
          makeSkillCtx('kg-extractor-resolver'),
        );
        const wsAfterSk4 = await enrichWorkspaceNonSeedSlices(
          db,
          sk4Out.workspace,
        );
        safeEmit('state_patch', { workspace: wsAfterSk4 });

        const sk5Out = await sk5.run(
          {
            prompt: llmPrompt,
            messageId: userMsgId,
          },
          makeSkillCtx('epistemic-auditor'),
        );
        const kgPageUpdate: PageUpdateNotice = {
          stage: 'studio',
          summary: `Extracted ${sk4Out.canonicalNodesCreated} canonical entities & ${sk4Out.observedTriplesInserted} observed relations into 03 Knowledge Graph.`,
        };
        const wsAfterSk5Raw = await enrichWorkspaceNonSeedSlices(
          db,
          sk5Out.workspace,
        );
        const wsAfterSk5: StudioState = {
          ...wsAfterSk5Raw,
          stage: 'studio',
        };
        safeEmit('state_patch', { workspace: wsAfterSk5 });
        safeEmit('page_update', kgPageUpdate);

        const isZh = /[\u4e00-\u9fff]/.test(request.prompt);
        const kgReply = isZh
          ? [
              `已基于当前聚焦线索完成知识图谱实体抽取与证据审计，并同步至 **03 知识图谱**：`,
              '',
              `- **基础图谱实体与关系**：共对齐 **${sk4Out.canonicalNodesCreated}** 个规范实体节点、**${sk4Out.mentionsInserted}** 处切片提及与 **${sk4Out.observedTriplesInserted}** 条观测关系。`,
              `- **认知审计**：识别 **${sk5Out.tensionsInferred}** 条跨源张力、**${sk5Out.hypothesesInferred}** 条因果假设线索与 **${sk5Out.evidenceGaps.length}** 项证据缺口。`,
            ].join('\n')
          : [
              `Extracted and audited the knowledge graph from your focused slices and updated **03 Knowledge Graph**:`,
              '',
              `- **Shared Base KG**: **${sk4Out.canonicalNodesCreated}** canonical node(s), **${sk4Out.mentionsInserted}** grounded mention(s), and **${sk4Out.observedTriplesInserted}** observed relation(s).`,
              `- **Epistemic Audit**: **${sk5Out.tensionsInferred}** cross-source tension(s), **${sk5Out.hypothesesInferred}** causal hypothesis lead(s), and **${sk5Out.evidenceGaps.length}** field evidence gap(s).`,
            ].join('\n');

        emitReplyPreviewDelta(kgReply);

        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: 'studio',
          activeStageOverride: 'studio',
          text: kgReply,
          pageUpdate: kgPageUpdate,
        });

        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
        return;
      }

      // 8. Incremental Custom Dimension Evolution Chain: SK3 -> SK4(incremental) -> SK5
      const shouldEvolveOntology =
        request.explicitAction?.kind === 'evolve_ontology' ||
        (!request.explicitAction &&
          allowNlWrites &&
          isOntologyEvolutionPrompt(promptHead) &&
          !isDiagnosticOrInterrogativeGraphPrompt(promptHead));

      if (shouldEvolveOntology) {
        const sk3 = registry.getSkill('ontology-architect');
        const sk4 = registry.getSkill('kg-extractor-resolver');
        const sk5 = registry.getSkill('epistemic-auditor');

        const explicitEvolution: ExplicitEvolutionHint | null =
          request.explicitAction?.kind === 'evolve_ontology'
            ? {
                entityName: request.explicitAction.entityName ?? null,
                color: request.explicitAction.color ?? null,
                description: request.explicitAction.description ?? null,
                relationName: request.explicitAction.relationName ?? null,
                fromTypeId: request.explicitAction.fromTypeId ?? null,
                toTypeId: request.explicitAction.toTypeId ?? null,
                examples:
                  request.extraHints.explicitEvolutionExtras?.examples ?? null,
                relationLabel:
                  request.extraHints.explicitEvolutionExtras?.relationLabel ??
                  null,
                isSymmetric:
                  request.extraHints.explicitEvolutionExtras?.isSymmetric ?? null,
              }
            : null;

        safeEmit('step_plan', {
          steps: [
            'Evolving ontology schema with custom research dimension…',
            'Running incremental KG extraction for newly added types…',
            'Updating epistemic tensions & field gap diagnostics…',
          ],
          skillChain:
            focusedSlices.length > 0
              ? [
                  'ontology-architect',
                  'kg-extractor-resolver',
                  'epistemic-auditor',
                ]
              : ['ontology-architect'],
        });

        // If 0 focused slices and 0 existing entity types, let SK3 enforce CurateFirstGateError
        if (
          focusedSlices.length === 0 &&
          initialWorkspace.entityTypes.length === 0
        ) {
          await sk3.run(
            {
              mode: 'evolve_dimension',
              prompt: llmPrompt,
              explicitEvolution,
              messageId: userMsgId,
            },
            makeSkillCtx('ontology-architect'),
          );
          return;
        }

        if (!(await modelRouter.isSlotConfigured('deep_reasoning'))) {
          await runOnboardingFallback('deep_reasoning');
          return;
        }
        if (
          focusedSlices.length > 0 &&
          !(await modelRouter.isSlotConfigured('fast_extract'))
        ) {
          await runOnboardingFallback('fast_extract');
          return;
        }
        if (signal?.aborted) return;

        // Keep incremental extraction and audit in the same serialized turn as the schema write.
        const sk3Out = await sk3.run(
          {
            mode: 'evolve_dimension',
            prompt: llmPrompt,
            explicitEvolution,
            messageId: userMsgId,
          },
          makeSkillCtx('ontology-architect'),
        );
        const wsAfterSk3 = await enrichWorkspaceNonSeedSlices(
          db,
          sk3Out.workspace,
        );
        safeEmit('state_patch', { workspace: wsAfterSk3 });
        safeEmit('page_update', sk3Out.pageUpdate);

        let replyLines = [sk3Out.replyText];

        if (
          (sk3Out.addedEntityTypeIds.length > 0 ||
            sk3Out.addedRelationTypeIds.length > 0) &&
          focusedSlices.length > 0
        ) {
          const sk4Out = await sk4.run(
            {
              mode: 'incremental',
              entityTypeIds: sk3Out.addedEntityTypeIds,
              relationTypeIds: sk3Out.addedRelationTypeIds,
              messageId: userMsgId,
            },
            makeSkillCtx('kg-extractor-resolver'),
          );
          const wsAfterSk4 = await enrichWorkspaceNonSeedSlices(
            db,
            sk4Out.workspace,
          );
          safeEmit('state_patch', { workspace: wsAfterSk4 });

          const sk5Out = await sk5.run(
            {
              prompt: llmPrompt,
              messageId: userMsgId,
            },
            makeSkillCtx('epistemic-auditor'),
          );
          const wsAfterSk5 = await enrichWorkspaceNonSeedSlices(
            db,
            sk5Out.workspace,
          );
          safeEmit('state_patch', { workspace: wsAfterSk5 });

          replyLines = [
            sk3Out.replyText,
            '',
            `Incremental backfill across **${focusedSlices.length}** focused slice(s): **+${sk4Out.canonicalNodesCreated}** canonical node(s), **+${sk4Out.mentionsInserted}** mention(s), **+${sk4Out.observedTriplesInserted}** observed relation(s), and **${sk5Out.tensionsInferred + sk5Out.hypothesesInferred}** epistemic lead(s).`,
          ];
        }

        const combinedReply = replyLines.join('\n');
        emitReplyPreviewDelta(combinedReply);

        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: sk3Out.pageUpdate.stage,
          text: combinedReply,
          actions: sk3Out.actions,
          pageUpdate: sk3Out.pageUpdate,
        });

        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
        return;
      }

      // 9. Stage 03 Natural-Language Graph Governance (Skill 6: graph-curator)
      const activeGraphNodeCount = deriveKnowledgeGraph(
        initialWorkspace,
        true,
      ).nodes.length;

      const hasExplicitGraphTargetForCrossStage =
        /\b(?:nodes?|entities|entity|edges?|links?|relations?|triples?|REL-\d+|TR-\d+|graph)\b|节点|实体|连线|关系|图谱|实线|虚线/i.test(
          promptHead,
        );
      const allowNlGraphGovernanceOnStage =
        !isExplicitCurateScoperPrompt(promptHead) &&
        (request.stage === 'studio' ||
          request.stage === 'ontology' ||
          (activeGraphNodeCount > 0 &&
            (request.stage !== 'sources' ||
              !isCurationScoperPrompt(promptHead) ||
              hasExplicitGraphTargetForCrossStage)));

      if (
        request.explicitAction?.kind === 'curate_graph' ||
        (!request.explicitAction &&
          allowNlWrites &&
          allowNlGraphGovernanceOnStage &&
          (isGraphGovernancePrompt(request.prompt) ||
            (request.stage === 'studio' &&
              activeGraphNodeCount > 0 &&
              Boolean(effectiveSelectedGraphItemId) &&
              isDeicticGraphGovernancePrompt(
                request.prompt,
                effectiveSelectedGraphItemId,
              ))))
      ) {
        if (!(await modelRouter.isSlotConfigured('fast_extract'))) {
          await runOnboardingFallback('fast_extract');
          return;
        }

        const curatorSkill = registry.getSkill('graph-curator');
        const rawExplicitOperation =
          request.explicitAction?.kind === 'curate_graph'
            ? buildGovernanceHintFromAction(
                request.explicitAction,
                request.extraHints.explicitGovernanceExtras,
                request.prompt,
                effectiveSelectedGraphItemId,
                initialWorkspace,
              )
            : null;
        const isCompleteExplicitOp =
          isCompleteExplicitGovernanceOp(rawExplicitOperation);

        const explicitOperation: ExplicitGovernanceOperation | null =
          isCompleteExplicitOp
            ? {
                ...rawExplicitOperation,
                reason:
                  rawExplicitOperation.reason ??
                  (request.prompt.length > 0 ? llmPrompt : undefined),
              }
            : rawExplicitOperation;

        const explicitTargetFallback =
          request.explicitAction?.kind === 'curate_graph'
            ? (request.explicitAction.targetId ??
              rawExplicitOperation?.targetNodeId ??
              rawExplicitOperation?.targetEdgeId ??
              effectiveSelectedGraphItemId ??
              '')
            : '';

        const deicticRetypeEntityTypeId =
          !request.explicitAction && !isCompleteExplicitOp
            ? inferDeicticNodeRetypeId(
                request.prompt,
                effectiveSelectedGraphItemId,
                initialWorkspace,
              )
            : null;

        const cleanedGovernancePrompt =
          request.prompt.length > 0 ? stripGovernanceLensContext(llmPrompt) : '';
        const rawEffectiveGovernancePrompt =
          cleanedGovernancePrompt.length > 0 ? cleanedGovernancePrompt : llmPrompt;

        const isSelectedNode =
          Boolean(effectiveSelectedGraphItemId) &&
          ((initialWorkspace.canonicalNodes ?? []).some(
            (n) => n.id === effectiveSelectedGraphItemId,
          ) ||
            deriveKnowledgeGraph(initialWorkspace, true).nodes.some(
              (n) => n.id === effectiveSelectedGraphItemId,
            ));
        const isSelectedEdge =
          Boolean(effectiveSelectedGraphItemId) &&
          !isSelectedNode &&
          initialWorkspace.relations.some(
            (r) => r.id === effectiveSelectedGraphItemId,
          );

        const effectiveGovernancePrompt =
          rawEffectiveGovernancePrompt.length <= 300 && isSelectedNode
            ? rawEffectiveGovernancePrompt
                .replace(
                  /^((?:(?:please\s{1,4})?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4})?(?:please\s{1,4})?(?:help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?)?)?(?:rename|relabel|retype|reclassify|delete|remove|drop|merge|combine|unify))\s{1,4}(?:it|that)(?=\s{0,4}(?:[.!?。！？]{1,4}$|$)|\s{1,4}(?:to|as|into|with|in|on|under|within|for|from|using|according|please)\b)/i,
                  '$1 this node',
                )
                .replace(
                  /^((?:(?:请)?(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)?(?:请)?(?:帮我|替我)?\s{0,2})?(?:把|将))\s{0,2}(?:它|(?:这个|那个)(?!\s{0,2}(?:节点|实体)))\s{0,2}(?:删(?:掉|除|了)|移除|剔除)/,
                  '$1这个节点删除',
                )
                .replace(
                  /^((?:(?:请)?(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)?(?:请)?(?:帮我|替我)?\s{0,2})?(?:把|将))\s{0,2}(?:它|(?:这个|那个)(?!\s{0,2}(?:节点|实体)))\s{0,2}(重命名|改名|改类|修改类型|归类|合并|归并)/,
                  '$1这个节点$2',
                )
                .replace(
                  /^((?:(?:请)?(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)?(?:请)?(?:帮我|替我)?\s{0,2})?)(?:删(?:掉|除|了)|移除|剔除)\s{0,2}(?:它|(?:这个|那个)(?!\s{0,2}(?:节点|实体)))([.!?。！？]{0,4})$/,
                  '$1删除这个节点$2',
                )
            : rawEffectiveGovernancePrompt.length <= 300 && isSelectedEdge
              ? rawEffectiveGovernancePrompt
                  .replace(
                    /^((?:(?:please\s{1,4})?(?:(?:can|could|would|will|may)\s{1,4}you\s{1,4})?(?:please\s{1,4})?(?:help\s{1,4}(?:(?:me|us)\s{1,4})?(?:to\s{1,4})?)?)?(?:delete|remove|drop|dismiss|reject|promote|confirm|solidify|verify|mark|set|change))\s{1,4}(?:it|that)(?=\s{0,4}(?:[.!?。！？]{1,4}$|$)|\s{1,4}(?:to|as|into|in|on|under|within|for|with|from|using|according|citing|backed|via|please)\b)/i,
                    '$1 this edge',
                  )
                  .replace(
                    /^((?:(?:请)?(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)?(?:请)?(?:帮我|替我)?\s{0,2})?(?:把|将))\s{0,2}(?:它|(?:这条|那条|这个|那个)(?!\s{0,2}(?:连线|关系|假设|张力|边|三元组)))\s{0,2}(?:删(?:掉|除|了)|移除|剔除|忽略|驳回)/,
                    '$1这条连线删除',
                  )
                  .replace(
                    /^((?:(?:请)?(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)?(?:请)?(?:帮我|替我)?\s{0,2})?(?:把|将))\s{0,2}(?:它|(?:这条|那条|这个|那个)(?!\s{0,2}(?:连线|关系|假设|张力|边|三元组)))\s{0,2}(转为|改为|设为|标为|标记为|升格为|采信为|确认为)/,
                    '$1这条连线$2',
                  )
                  .replace(
                    /^((?:(?:请)?(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)?(?:请)?(?:帮我|替我)?\s{0,2})?)(?:删(?:掉|除|了)|移除|剔除|忽略|驳回)\s{0,2}(?:它|(?:这条|那条|这个|那个)(?!\s{0,2}(?:连线|关系|假设|张力|边|三元组)))([.!?。！？]{0,4})$/,
                    '$1删除这条连线$2',
                  )
                  .replace(
                    /^((?:(?:请)?(?:能否|可以|能不能|可不可以|麻烦|劳驾|能|能够)?(?:请)?(?:帮我|替我)?\s{0,2})?)(采信|确认|升格)(?:一下)?\s{0,2}(?:它|当前|选中|所选|(?:这条|这根|这段|那条|那根|那段|这个|那个)(?!\s{0,2}(?:连线|关系|假设|张力|边|三元组)))(?:吗)?([.!?。！？]{0,4})$/,
                    '$1$2这条连线$3',
                  )
              : rawEffectiveGovernancePrompt;

        const curatorPrompt = isCompleteExplicitOp
          ? undefined
          : explicitOperation && request.explicitAction?.kind === 'curate_graph'
            ? `${effectiveGovernancePrompt} [Explicit governance target: operation=${explicitOperation.operationKind}, targetId=${explicitTargetFallback}]`.trim()
            : deicticRetypeEntityTypeId
              ? `Reclassify this node to "${deicticRetypeEntityTypeId}". ${effectiveGovernancePrompt}`
              : request.prompt.length > 0
                ? effectiveGovernancePrompt
                : undefined;

        const curatorSelectedGraphItemId =
          rawExplicitOperation?.targetNodeId ??
          rawExplicitOperation?.targetEdgeId ??
          effectiveSelectedGraphItemId;

        safeEmit('step_plan', {
          steps: [
            'Loading governed Stage 03 knowledge graph & ontology pool…',
            'Compiling natural-language graph governance instruction…',
            'Recording researcher graph confirmations & syncing base graph…',
          ],
          skillChain: ['graph-curator'],
        });

        const curatorOut = await curatorSkill.run(
          {
            prompt: curatorPrompt,
            selectedGraphItemId: curatorSelectedGraphItemId,
            explicitOperation,
            messageId: userMsgId,
          },
          makeSkillCtx('graph-curator'),
        );

        const enrichedWs = await enrichWorkspaceNonSeedSlices(
          db,
          curatorOut.workspace,
        );
        safeEmit('state_patch', { workspace: enrichedWs });
        if (curatorOut.pageUpdate !== null) {
          safeEmit('page_update', curatorOut.pageUpdate);
        }
        emitReplyPreviewDelta(curatorOut.replyText);

        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: 'studio',
          text: curatorOut.replyText,
          actions: curatorOut.actions,
          pageUpdate: curatorOut.pageUpdate,
        });

        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
        return;
      }

      const runCoInvestigatorDiscussion = async (): Promise<void> => {
        const isZhPrompt = /[\u4e00-\u9fff]/.test(request.prompt);
        const focusedSlices = initialWorkspace.slices.filter((sl) => sl.focused);
        const discussionActions: AgentActionChip[] = [];

        if (initialWorkspace.sources.length === 0) {
          discussionActions.push({
            id: 'act-discuss-add-source',
            label: isZhPrompt ? '添加研究素材' : 'Add Field Source',
            actionType: 'open_add_source',
            payload: 'modal',
          });
        } else if (initialWorkspace.ontologyColdStart && focusedSlices.length > 0) {
          discussionActions.push({
            id: 'act-discuss-induce-lenses',
            label: isZhPrompt ? '归纳 3 个研究透镜' : 'Induce 3 Research Lenses',
            actionType: 'induce_lenses',
            payload: 'induce',
          });
          if (request.stage !== 'ontology') {
            discussionActions.push({
              id: 'act-discuss-goto-ontology',
              label: isZhPrompt ? '前往 02 Ontology' : 'Open 02 Ontology',
              actionType: 'goto_stage',
              payload: 'ontology',
            });
          }
        } else if (!initialWorkspace.ontologyColdStart) {
          if (request.stage === 'sources') {
            discussionActions.push({
              id: 'act-discuss-goto-ontology',
              label: isZhPrompt ? '查看 02 本体透镜' : 'Open 02 Ontology',
              actionType: 'goto_stage',
              payload: 'ontology',
            });
          }
          if (request.stage !== 'studio' && activeGraphNodeCount > 0) {
            discussionActions.push({
              id: 'act-discuss-goto-studio',
              label: isZhPrompt ? '查看 03 知识图谱' : 'Open 03 Graph',
              actionType: 'goto_stage',
              payload: 'studio',
            });
          }
        }

        if (
          await modelRouter.isSlotConfigured('deep_reasoning') ||
          await modelRouter.isSlotConfigured('fast_extract')
        ) {
          if (await tryRunAutonomousAgent()) {
            return;
          }
        }

        const hasDeep = await modelRouter.isSlotConfigured('deep_reasoning');
        const hasFast = !hasDeep && (await modelRouter.isSlotConfigured('fast_extract'));
        const chosenSlot: TaskModelSlot | null = hasDeep
          ? 'deep_reasoning'
          : hasFast
            ? 'fast_extract'
            : null;

        if (!chosenSlot) {
          const fallbackText = isZhPrompt
            ? initialWorkspace.ontologyColdStart
              ? `当然可以讨论研究方案！当前课题《${initialWorkspace.projectTitle ?? initialWorkspace.caseDossierTitle}》已载入 ${initialWorkspace.sources.length} 份素材、共 ${initialWorkspace.slices.length} 条切片（当前聚焦 ${focusedSlices.length} 条）。配置推理模型槽位后，我可以结合切片内容与你深入推敲研究问题、跨文献对比与本体透镜设计；你也可以在准备好后直接归纳研究透镜。`
              : `当然可以讨论方案！当前课题《${initialWorkspace.projectTitle ?? initialWorkspace.caseDossierTitle}》包含 ${initialWorkspace.sources.length} 份素材、${focusedSlices.length}/${initialWorkspace.slices.length} 条聚焦切片，以及 ${initialWorkspace.entityTypes.length} 类实体与 ${initialWorkspace.relationTypes.length} 类关系。配置模型后我可以结合证据与你展开多轮方法论与本体方案讨论。`
            : initialWorkspace.ontologyColdStart
              ? `We can discuss your research plan anytime. This workspace currently holds ${initialWorkspace.sources.length} sources and ${focusedSlices.length}/${initialWorkspace.slices.length} focused slices. Configure a reasoning model slot for multi-turn methodological brainstorming, or induce research lenses when your focused slices are ready.`
              : `We can discuss research plans, compare lenses, or refine entity and relation types together. Configure a reasoning model slot for open-ended methodological discussion, or ask me to switch/compare lenses anytime.`;

          discussionActions.push({
            id: 'act-discuss-model-setup',
            label: isZhPrompt ? '配置模型槽位' : 'Configure Model Slots',
            actionType: 'open_model_setup',
            payload: 'card',
          });

          emitReplyPreviewDelta(fallbackText);
          const finalized = await persistAssistantAndHydrate({
            projectId,
            turnStartMs,
            stage: request.stage,
            text: fallbackText,
            actions: discussionActions,
          });
          safeEmit('message_final', finalized);
          return;
        }

        safeEmit('step_plan', {
          steps: isZhPrompt
            ? [
                '读取当前课题文献与证据切片上下文…',
                '结合方法论与本体视角推演研究方案建议…',
              ]
            : [
                'Reading current project sources, slices & ontology state…',
                'Synthesizing Co-Investigator methodological & research plan response…',
              ],
          skillChain: ['co-investigator'],
        });
        emitStepProgress(
          isZhPrompt
            ? '结合当前证据切片组织研究方案讨论…'
            : 'Synthesizing Co-Investigator research plan discussion…',
          'co-investigator',
        );

        const sourceMap = new Map(
          initialWorkspace.sources.map((s) => [s.id, s]),
        );
        const anchorStats = {
          table: 0,
          formula: 0,
          figure: 0,
          prose: 0,
        };
        for (const sl of initialWorkspace.slices) {
          if (sl.anchorKind === 'table' || sl.structuredPayload?.markdownTable) {
            anchorStats.table += 1;
          } else if (sl.anchorKind === 'formula' || sl.structuredPayload?.latex) {
            anchorStats.formula += 1;
          } else if (sl.anchorKind === 'figure' || sl.structuredPayload?.figureCaption) {
            anchorStats.figure += 1;
          } else {
            anchorStats.prose += 1;
          }
        }

        // Sample diverse slices across all sources so multi-paper comparisons cover every source
        const samplePool = focusedSlices.length > 0 ? focusedSlices : initialWorkspace.slices;
        const perSourceBuckets = new Map<string, typeof samplePool>();
        for (const sl of samplePool) {
          const arr = perSourceBuckets.get(sl.sourceId) ?? [];
          arr.push(sl);
          perSourceBuckets.set(sl.sourceId, arr);
        }
        const sampledSlices: typeof samplePool = [];
        let round = 0;
        while (sampledSlices.length < 18 && perSourceBuckets.size > 0) {
          let added = false;
          for (const bucket of perSourceBuckets.values()) {
            if (round < bucket.length && sampledSlices.length < 18) {
              sampledSlices.push(bucket[round]!);
              added = true;
            }
          }
          if (!added) break;
          round += 1;
        }

        const recentHistoryLines = initialWorkspace.agentMessages
          .slice(-6)
          .map(
            (m) =>
              `- [${m.role === 'user' ? 'Researcher' : 'Sidekick'}]: ${sliceWellFormedUtf16(m.text, 280)}`,
          );

        const discussionSystemPrompt = [
          'You are FieldNotes Sidekick acting in **Read-Only Co-Investigator & Methodological Advisor** mode.',
          'Your job is to think alongside the researcher: discuss research plans, compare uploaded papers/field sources, brainstorm analytical frameworks, propose candidate ontology entity/relation schemas, critique blind spots, and clarify what Sidekick can do across the 3 stages.',
          '',
          'Key Workspace Capabilities (for context when asked what you can do):',
          '- **Open Discussion (Read-Only, Any Stage)**: Discuss research questions, compare sources/methods/tables/formulas, design qualitative + quantitative coding plans, and brainstorm ontology schemas WITHOUT altering workspace filters or graph state.',
          '- **01 Curate**: PP-StructureV3 layout slicing (sections, Markdown tables, equations, figures) + conversational slice scoping ("只看表格切片", "聚焦某某主题切片", "恢复全部切片").',
          '- **02 Ontology**: Induce 3 complementary research lenses over focused slices, switch/compare lenses, or evolve custom entity & relation types.',
          '- **03 Graph**: Extract grounded canonical entities & triples, audit cross-source epistemic tensions & causal hypotheses, govern nodes/edges, and draft citation-verified Markdown deliverables.',
          '',
          'Response Guidelines:',
          '1. Reply in the SAME language as the researcher (Chinese for Chinese prompts, English for English prompts).',
          '2. Ground your discussion concretely in the actual sources and sample slices below (mention specific concepts, methods, metrics, or tables from their uploaded materials rather than generic platitudes).',
          '3. Keep the response focused, structured, and conversational (roughly 150–320 words using clear bullets or numbered points where helpful), ending with 1–2 concrete next-step options or questions to continue the discussion.',
          '4. Do NOT claim that you mutated slices, lenses, or graph edges in this turn.',
        ].join('\n');

        const discussionUserPrompt = [
          `Project Title: ${initialWorkspace.projectTitle ?? initialWorkspace.caseDossierTitle}`,
          `Active Stage: ${request.stage === 'sources' ? '01 Curate' : request.stage === 'ontology' ? '02 Ontology' : request.stage === 'synthesis' ? '04 Synthesis' : '03 Graph'}`,
          `Sources (${initialWorkspace.sources.length}):`,
          ...(initialWorkspace.sources.length > 0
            ? initialWorkspace.sources.map(
                (s) =>
                  `- [${s.id}] "${s.title}" (${s.modality}${s.meta ? ` · ${s.meta}` : ''}) — ${sliceWellFormedUtf16(s.summary || '', 220)}`,
              )
            : ['- (No sources uploaded yet)']),
          '',
          `Curated Slices: ${focusedSlices.length} focused / ${initialWorkspace.slices.length} total (prose=${anchorStats.prose}, tables=${anchorStats.table}, formulas=${anchorStats.formula}, figures=${anchorStats.figure})`,
          ...(sampledSlices.length > 0
            ? [
                'Representative Evidence Slices:',
                ...sampledSlices.map((sl) => {
                  const sTitle = sourceMap.get(sl.sourceId)?.title ?? sl.sourceId;
                  const kindTag =
                    sl.anchorKind === 'table' || sl.structuredPayload?.markdownTable
                      ? 'TABLE'
                      : sl.anchorKind === 'formula' || sl.structuredPayload?.latex
                        ? 'FORMULA'
                        : sl.anchorKind === 'figure' || sl.structuredPayload?.figureCaption
                          ? 'FIGURE'
                          : 'SECTION';
                  const excerpt = sl.rawQuote || sl.summary;
                  return `- [${sl.id} | ${kindTag} | ${sliceWellFormedUtf16(sTitle, 48)} | ${sl.locator}]: ${sl.headline} — ${sliceWellFormedUtf16(excerpt, 200)}`;
                }),
              ]
            : []),
          '',
          `Ontology State: ${
            initialWorkspace.ontologyColdStart
              ? 'Cold-start (lenses not induced yet)'
              : `${(initialWorkspace.lenses ?? []).length} lenses (${(initialWorkspace.lenses ?? []).map((l) => l.name).join(', ')}); ${initialWorkspace.entityTypes.length} entity types; ${initialWorkspace.relationTypes.length} relation types; ${activeGraphNodeCount} graph nodes`
          }`,
          ...(recentHistoryLines.length > 0
            ? ['', 'Recent Conversation Context:', ...recentHistoryLines]
            : []),
          '',
          `Researcher Message: ${llmPrompt}`,
        ].join('\n');

        const generated = await modelRouter.generateStructured({
          slot: chosenSlot,
          schemaName: 'co_investigator_discussion',
          outputSchema: CO_INVESTIGATOR_DISCUSSION_SCHEMA,
          systemInstruction: discussionSystemPrompt,
          userPrompt: discussionUserPrompt,
        });

        const replyText = generated.data.replyText.trim();
        emitReplyPreviewDelta(replyText);

        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: request.stage,
          text: replyText,
          actions: discussionActions.length > 0 ? discussionActions : null,
        });
        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
      };

      if (
        !request.explicitAction &&
        (request.stage === 'studio' || request.stage === 'synthesis') &&
        isStudioPlanDiscussionOverride(promptHead)
      ) {
        await runCoInvestigatorDiscussion();
        return;
      }

      // 10. Stage 03 Epistemic Audit (Skill 5: epistemic-auditor)
      const explicitlyTargetsGraph =
        /\b(?:knowledge\s+graph|subgraph|graph)\b|图谱/i.test(promptHead);
      const shouldRunEpistemicAudit =
        request.explicitAction?.kind === 'run_epistemic_audit' ||
        (!request.explicitAction &&
          ((request.stage === 'studio' &&
            (!allowNlWrites || !isExplicitCurateScoperPrompt(promptHead))) ||
            ((request.stage === 'ontology' || request.stage === 'synthesis') &&
              (isEpistemicAuditPrompt(promptHead) ||
                isDiagnosticOrInterrogativeGraphPrompt(promptHead)) &&
              (!allowNlWrites || !isExplicitCurateScoperPrompt(promptHead))) ||
            (request.stage === 'sources' &&
              activeGraphNodeCount > 0 &&
              isEpistemicAuditPrompt(promptHead) &&
              (explicitlyTargetsGraph ||
                (!isCurationScoperPrompt(promptHead) &&
                  (!allowNlWrites || !isExplicitCurateScoperPrompt(promptHead)))))));

      if (shouldRunEpistemicAudit) {
        if (!(await modelRouter.isSlotConfigured('deep_reasoning'))) {
          await runOnboardingFallback('deep_reasoning');
          return;
        }

        const auditorSkill = registry.getSkill('epistemic-auditor');
        safeEmit('step_plan', {
          steps: [
            'Loading governed base graph, slices & staged field presets…',
            'Auditing cross-source contradictions, causal hypotheses & field blind spots…',
            'Validating inferred leads against schema bounds & researcher confirmations…',
          ],
          skillChain: ['epistemic-auditor'],
        });

        const auditOut = await auditorSkill.run(
          {
            prompt: llmPrompt,
            focusItemId: effectiveSelectedGraphItemId,
            messageId: userMsgId,
            readOnly:
              !allowNlWrites ||
              (request.explicitAction?.kind !== 'run_epistemic_audit' &&
                !requestsGraphAudit(promptHead)),
          },
          makeSkillCtx('epistemic-auditor'),
        );

        const enrichedWs = await enrichWorkspaceNonSeedSlices(
          db,
          auditOut.workspace,
        );
        safeEmit('state_patch', { workspace: enrichedWs });
        safeEmit('page_update', auditOut.pageUpdate);
        emitReplyPreviewDelta(auditOut.replyText);

        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: auditOut.pageUpdate.stage,
          text: auditOut.replyText,
          actions: auditOut.actions,
          pageUpdate: auditOut.pageUpdate,
        });

        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
        return;
      }

      if (
        (request.stage === 'ontology' || request.stage === 'synthesis') &&
        (!allowNlWrites || !isCurationScoperPrompt(promptHead))
      ) {
        await runCoInvestigatorDiscussion();
        return;
      }

      if (
        request.stage === 'sources' &&
        !request.explicitAction &&
        (turnWritePolicy.reason === 'negated_directive' ||
          turnWritePolicy.reason === 'conditional_or_deferred' ||
          turnWritePolicy.reason === 'report_explanation' ||
          (!isPureRestoreAllPrompt(request.prompt) &&
            !isExplicitCurateScoperPrompt(promptHead) &&
            isCoInvestigatorDiscussionPrompt(promptHead)))
      ) {
        await runCoInvestigatorDiscussion();
        return;
      }

      // 11. Stage 01 Curation Scoping (Skill 2: curation-scoper)
      const scoperSkill = registry.getSkill('curation-scoper');
      const isRestoreAll = isPureRestoreAllPrompt(request.prompt);

      if (!isRestoreAll && !(await modelRouter.isSlotConfigured('fast_extract'))) {
        await runOnboardingFallback('fast_extract');
        return;
      }

      safeEmit('step_plan', {
        steps: isRestoreAll
          ? ['Restoring all Stage 01 sources and slices into active scope…']
          : [
              'Compiling natural-language Stage 01 curation scope…',
              'Executing hybrid multi-dimensional + pgvector cosine slice search…',
            ],
        skillChain: ['curation-scoper'],
      });

      const scoperOut = await scoperSkill.run(
        isRestoreAll
          ? {
              prompt: null,
              explicitFilters: { mode: 'reset_all' },
              persistMessage: false,
            }
          : {
              prompt: llmPrompt,
              persistMessage: false,
            },
        makeSkillCtx('curation-scoper'),
      );

      let rawScoperWs = scoperOut.workspace;
      if (request.stage !== 'sources' || rawScoperWs.stage !== 'sources') {
        await db
          .update(schema.projects)
          .set({ activeStage: 'sources' })
          .where(eq(schema.projects.id, projectId));
        rawScoperWs = {
          ...rawScoperWs,
          stage: 'sources',
        };
      }

      const enrichedWs = await enrichWorkspaceNonSeedSlices(db, rawScoperWs);
      safeEmit('state_patch', { workspace: enrichedWs });
      safeEmit('page_update', scoperOut.pageUpdate);
      emitReplyPreviewDelta(scoperOut.assistantMessage.text);

      const finalized = await persistAssistantAndHydrate({
        projectId,
        turnStartMs,
        stage: scoperOut.pageUpdate.stage,
        text: scoperOut.assistantMessage.text,
        actions: scoperOut.assistantMessage.actions ?? null,
        pageUpdate: scoperOut.pageUpdate,
      });

      safeEmit('message_final', {
        message: finalized.message,
        workspace: finalized.workspace,
      });
    } catch (err: unknown) {
      if (signal?.aborted) {
        return;
      }
      if (err instanceof ModelNotConfiguredError) {
        await runOnboardingFallback(err.slot);
        return;
      }
      if (err instanceof CurateFirstGateError) {
        await handleCurateFirstBlocked(err);
        return;
      }
      if (err instanceof OntologyValidationError) {
        emitReplyPreviewDelta(err.message);
        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: 'ontology',
          text: err.message,
        });
        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
        return;
      }
      if (err instanceof LensNotFoundError) {
        emitReplyPreviewDelta(err.message);
        const finalized = await persistAssistantAndHydrate({
          projectId,
          turnStartMs,
          stage: request.stage,
          text: err.message,
        });
        safeEmit('message_final', {
          message: finalized.message,
          workspace: finalized.workspace,
        });
        return;
      }

      const errMessage = scrubSafeErrorMessage(
        err instanceof Error ? err.message : undefined,
        'An unexpected error occurred during Sidekick execution.',
      );
      const errCode =
        isPlainObject(err) && typeof err.code === 'string'
          ? err.code
          : 'SIDEKICK_EXECUTION_ERROR';

      let modelStatus: ModelOnboardingStatus | undefined;
      try {
        modelStatus = await modelRouter.getOnboardingStatus();
      } catch {
        modelStatus = undefined;
      }

      safeEmit('error', {
        code: errCode,
        message: errMessage,
        ...(modelStatus ? { modelStatus } : {}),
      });
    }
  }

  async function runStream(params: RunSidekickStreamParams): Promise<void> {
    const { projectId, signal } = params;
    const prevTail = projectTurnQueues.get(projectId) ?? Promise.resolve();
    let releaseTurnGate!: () => void;
    const currentTurnGate = new Promise<void>((resolve) => {
      releaseTurnGate = resolve;
    });
    const nextTail = prevTail.then(
      () => currentTurnGate,
      () => currentTurnGate,
    );
    projectTurnQueues.set(projectId, nextTail);
    void nextTail.finally(() => {
      if (projectTurnQueues.get(projectId) === nextTail) {
        projectTurnQueues.delete(projectId);
      }
    });

    try {
      if (signal?.aborted) {
        return;
      }
      await waitForTurnOrAbort(prevTail, signal);
      if (signal?.aborted) {
        return;
      }
      await executeSerializedTurn(params);
    } finally {
      releaseTurnGate();
    }
  }

  return {
    validateRequest,
    runStream,
  };
}

export type { SidekickStreamRequest };
