import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  ALL_TASK_MODEL_SLOTS,
  type ActiveConversationEngineDTO,
  type AntigravityAcpStatus,
  type CliHarnessId,
  type CliHarnessStatus,
  type CodexCliStatus,
  type DeleteProviderResponse,
  type EmbeddingStatusDTO,
  type GoogleComplianceNotice,
  type LocalDeployStatusDTO,
  type ModelOnboardingStatus,
  type ModelProbeDiagnosticsDTO,
  type ParserServiceStatus,
  type ProviderAuthMode,
  type ProviderExtraConfigJson,
  type ProviderKind,
  type ProviderProfileDTO,
  type ProviderUnverifiedDraftStored,
  type ProviderUnverifiedDraftSummary,
  type ResetModelsRequest,
  type ResetModelsResponse,
  type SlotBindingMode,
  type TaskModelBindingDTO,
  type TaskModelSlot,
  type TestProviderErrorKind,
  type TestProviderRequest,
  type TestProviderResponse,
  type UpdateBindingsRequest,
  type UpsertProviderRequest,
} from '../../src/domain/apiTypes';
import type { AppDatabase } from '../db/client';
import * as schema from '../db/schema';
import {
  buildMultimodalPlanContext,
  computePlannedParserRoute,
  getHostCliVisionCacheGeneration,
  invalidateHostCliVisionStatusCache,
} from '../parsers/ppStructureV3Parser';
import {
  EMBEDDING_DIMENSIONS,
  ModelNotConfiguredError,
  type ModelRouterInterface,
  type MultimodalPlanContext,
  type ParserStatusProbeOptions,
  type StructuredGenerateInput,
} from '../skills/types';
import {
  AntigravityAcpProviderAdapter,
  getAntigravityAcpStatus,
  type AcpMcpServerLaunchSpec,
} from './antigravityAcpProvider';
import {
  CLI_ELIGIBLE_SLOTS,
  GenericCliHarnessAdapter,
  detectAllCliHarnesses,
  detectCliHarness,
  harnessIdForProviderKind,
  isCliProviderKind,
  selectPreferredReadyHarness,
  type CliHarnessOptions,
} from './cliHarnessRegistry';
import {
  CodexCliProviderAdapter,
  getCodexCliStatus,
  type CodexAgentMcpServerConfig,
} from './codexCliProvider';
import {
  decryptSecret,
  encryptSecret,
  maskApiKey,
  type SecretCryptoOptions,
} from './crypto';
import {
  GeminiProviderAdapter,
  validateVertexCredentialsJson,
} from './geminiProvider';
import {
  DEFAULT_LOCAL_DEPLOY_BASE_URL,
  DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
  normalizeLocalBaseUrl,
  normalizeLocalTimeoutSec,
  normalizeOrigin,
  readLocalDeployAutoConfig,
  resolveAndProbeLocalDeploy,
  scrubSecretFromMessage,
  type ResolvedLocalDeployProbe,
} from './localDeployConfig';
import {
  LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID,
  LOCAL_DETERMINISTIC_EMBEDDING_SPACE_ID,
  embedTextsLocally,
} from './localEmbedding';
import {
  OpenAICompatibleProviderAdapter,
  createOriginSafeFetch,
  hasAuthHeaders,
  isAuthHeaderName,
  stripAuthHeaders,
} from './openaiCompatibleProvider';

export { normalizeOrigin, isAuthHeaderName, stripAuthHeaders, hasAuthHeaders };

export function normalizeEndpointUrl(
  rawUrl: string | null | undefined,
): string | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const origin = parsed.origin.toLowerCase();
    // R3-02: the OpenAI-compatible client sends internal slashes and the query
    // string verbatim, so verification identity must preserve both - collapsing
    // them would let a changed endpoint reuse an old pass with 0 requests.
    // The SDK joins `${baseURL}/models` and drops at most ONE trailing slash, so
    // `/v1//` is sent as `/v1//models`: only a single trailing slash may fold.
    // A `#fragment` also alters the final request path, so it stays in the identity.
    const normalizedPath = parsed.pathname.replace(/\/$/, '');
    return `${origin}${normalizedPath}${parsed.search}${parsed.hash}`;
  } catch {
    return null;
  }
}

export function resolveEffectiveAuthMode(req: {
  authMode?: ProviderAuthMode | null;
  apiKey?: string | null;
  extraConfig?: { headers?: Record<string, string> | null } | null;
  hasExplicitProfileId?: boolean;
  canReuseStoredCredentials?: boolean;
}): ProviderAuthMode {
  if (
    req.authMode === 'anonymous' ||
    req.authMode === 'replace' ||
    req.authMode === 'saved'
  ) {
    return req.authMode;
  }
  const hasInlineKey =
    typeof req.apiKey === 'string' && req.apiKey.trim().length > 0;
  if (hasInlineKey || hasAuthHeaders(req.extraConfig?.headers)) {
    return 'replace';
  }
  if (req.apiKey === null) {
    return 'anonymous';
  }
  if (typeof req.apiKey === 'string' && req.apiKey.trim().length === 0) {
    return req.hasExplicitProfileId && req.canReuseStoredCredentials
      ? 'saved'
      : 'anonymous';
  }
  return 'saved';
}

export function isOriginScopedProviderKind(
  kind: ProviderKind,
  baseUrl?: string | null,
  extra?: ProviderExtraConfigJson | null,
): boolean {
  if (kind === 'openai_compatible' || kind === 'pi_cli') {
    return true;
  }
  if (kind === 'gemini_api') {
    return Boolean(
      baseUrl?.trim() ||
        extra?.credentialOrigin?.trim() ||
        extra?.authHeadersOrigin?.trim(),
    );
  }
  return false;
}

export function canAttachStoredCredentials(
  row:
    | {
        kind: ProviderKind;
        baseUrl?: string | null;
        apiKeyEncrypted?: string | null;
        extraConfigJson?: ProviderExtraConfigJson | null;
      }
    | null
    | undefined,
  targetKind: ProviderKind,
  targetBaseUrl?: string | null,
  authMode: ProviderAuthMode = 'saved',
): boolean {
  if (!row) return false;
  if (authMode === 'anonymous' || authMode === 'replace') return false;
  if (row.kind !== targetKind) return false;

  const extra: ProviderExtraConfigJson =
    row.extraConfigJson && typeof row.extraConfigJson === 'object'
      ? row.extraConfigJson
      : {};
  if (extra.credentialKind && extra.credentialKind !== targetKind) {
    return false;
  }

  const originScoped = isOriginScopedProviderKind(targetKind, targetBaseUrl, extra) ||
    (targetKind === 'gemini_api' && Boolean(row.baseUrl?.trim()));
  if (!originScoped) {
    return true;
  }

  const targetOrigin = normalizeOrigin(targetBaseUrl);
  const rowOrigin = normalizeOrigin(row.baseUrl);
  const credOrigin =
    extra.credentialOrigin === null
      ? null
      : typeof extra.credentialOrigin === 'string' && extra.credentialOrigin.trim()
        ? (normalizeOrigin(extra.credentialOrigin) ??
          extra.credentialOrigin.trim().toLowerCase())
        : rowOrigin;

  return Boolean(
    targetOrigin &&
      rowOrigin &&
      credOrigin &&
      rowOrigin === targetOrigin &&
      credOrigin === targetOrigin,
  );
}

export function isVirtualProviderId(id: string | null | undefined): boolean {
  if (typeof id !== 'string') return false;
  return /^(?:local:deterministic|env:|cli:|builtin:)/.test(id.trim());
}

export class InvalidSlotBindingError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(
    message: string,
    statusCode = 400,
    code = 'INVALID_SLOT_BINDING',
  ) {
    super(message);
    this.name = 'InvalidSlotBindingError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface ProbeStateSnapshot {
  key: string;
  checkedAtMs: number;
  /**
   * hq#18 R3 P1-3: monotonic probe-round sequence number (see `probeRunSeq`); a
   * round with a lower sequence never overwrites a newer committed round.
   */
  probeSeq?: number;
  checkedAt: string;
  codexCli: CodexCliStatus;
  antigravityAcp: AntigravityAcpStatus;
  localProbe: ResolvedLocalDeployProbe;
  cliHarnesses: CliHarnessStatus[];
  parserService?: ParserServiceStatus;
  parserProbeError?: string | null;
  /**
   * hq#18: the inputs `parserService` was derived from. The snapshot is the single
   * authority for parser/host-CLI-vision status and is only reused while the live
   * Sidekick CLI (`null` = none) and the multimodal slot state still equal these.
   */
  parserInputs?: ParserSnapshotInputs;
}

export interface ParserSnapshotInputs {
  preferredCliHarnessId: CliHarnessId | null;
  multimodalConfigured: boolean;
  multimodalProviderLabel: string | null;
  multimodalIsRemote: boolean;
}

export interface CreateModelRouterOptions {
  db: AppDatabase;
  secretKeyPath?: string;
  masterKey?: string | Buffer;
  codexPath?: string;
  agyPath?: string;
  piPath?: string;
  claudePath?: string;
  dshPath?: string;
  localFetchFn?: typeof fetch;
  scratchDir?: string;
  env?: Record<string, string | undefined>;
  /**
   * Allow zero-config env fallback (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_CLOUD_PROJECT`+ADC)
   * when no DB provider profiles have been configured yet. Default: true.
   */
  enableEnvFallback?: boolean;
  /**
   * Auto-detect ready host CLI harnesses (`codex`, `agy`, Local Deploy, `claude`, `dsh`)
   * for text reasoning slots when zero DB providers and zero cloud API keys are present.
   * Defaults to `enableEnvFallback` (`true` on normal boot, `false` in isolated `enableEnvFallback: false` tests).
   */
  enableCliAutoDetect?: boolean;
  /**
   * Automatically fall back to deterministic 768-d local hash embeddings when no cloud embedding
   * provider is configured. Default: true.
   */
  enableLocalEmbeddingFallback?: boolean;
  /**
   * Optional probe callback reporting local `PP-StructureV3` Docker / built-in
   * parser status. hq#18: receives the live Sidekick CLI (`preferredCliHarnessId`,
   * `null` = none), the multimodal slot state and the CLI statuses of the same probe
   * round, so probed host-CLI-vision status follows the live selection without
   * probing every CLI again.
   */
  getParserStatus?: (opts?: ParserStatusProbeOptions) => Promise<ParserServiceStatus>;
  /**
   * Test hook (R3-08): invoked immediately before the main provider-profile
   * write transaction commits, so tests can pause a real in-flight commit.
   */
  beforeCommitHook?: (info: { op: string }) => Promise<void> | void;
}

export type TestProviderConnectionInput = Omit<TestProviderRequest, 'kind'> & {
  kind?: ProviderKind;
  extraConfig?: NonNullable<TestProviderRequest['extraConfig']> & {
    headers?: Record<string, string>;
  };
};

export interface AgentTurnDispatchInput {
  preferredSlots?: ReadonlyArray<Exclude<TaskModelSlot, 'embedding'>>;
  systemInstruction: string;
  userPrompt: string;
  cwd: string;
  tools: Array<{
    name: string;
    description: string;
    parametersJsonSchema: Record<string, unknown>;
  }>;
  mcpServer?: CodexAgentMcpServerConfig;
  maxSteps?: number;
  signal?: AbortSignal;
  hasExternalSideEffects?: () => boolean;
  onToolCall: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onTextDelta?: (delta: string) => void;
  onExternalToolUpdate?: (info: { toolName: string; status: string; title?: string }) => void;
  onExternalPlanUpdate?: (steps: string[]) => void;
}

export interface AgentTurnDispatchResult {
  handled: boolean;
  unsupportedFallback?: boolean;
  providerKind: ProviderKind;
  providerId: string;
  modelId: string;
  replyText: string;
  toolCallCount: number;
}

export interface FastHealthConfiguredSummary {
  fastConfigured: boolean;
  deepConfigured: boolean;
  modelConfigured: boolean;
}

export interface ManageableModelRouter extends ModelRouterInterface {
  getOnboardingStatus(opts?: {
    refresh?: boolean;
    probeMode?: 'stale-snapshot';
    carryProbeState?: ProbeStateSnapshot | null;
  }): Promise<ModelOnboardingStatus>;
  upsertProviderProfile(
    req: UpsertProviderRequest,
    opts?: { requireVerification?: boolean },
  ): Promise<ModelOnboardingStatus>;
  updateSlotBindings(
    req: UpdateBindingsRequest,
    opts?: { requireVerification?: boolean },
  ): Promise<ModelOnboardingStatus>;
  promoteUnverifiedDraft(
    providerId: string,
    opts?: { requireVerification?: boolean },
  ): Promise<ModelOnboardingStatus>;
  discardUnverifiedDraft(providerId: string): Promise<ModelOnboardingStatus>;
  deleteProviderProfile(providerId: string): Promise<ModelOnboardingStatus>;
  deleteProviderProfileWithImpact(providerId: string): Promise<DeleteProviderResponse>;
  clearProviderCredential(providerId: string): Promise<ModelOnboardingStatus>;
  resetModels(req: ResetModelsRequest): Promise<ResetModelsResponse>;
  testProviderConnection(req: TestProviderConnectionInput): Promise<TestProviderResponse>;
  getCodexCliStatus(): Promise<CodexCliStatus>;
  getAntigravityAcpStatus(): Promise<AntigravityAcpStatus>;
  getCliHarnessesStatus(opts?: { refresh?: boolean }): Promise<CliHarnessStatus[]>;
  /**
   * hq#18 R3 P1-2: CLI harness statuses PLUS the real sampling moment of the list
   * (optional: routers that cannot report it simply omit the method).
   */
  getCliHarnessesStatusSnapshot?(opts?: { refresh?: boolean }): Promise<{
    harnesses: CliHarnessStatus[];
    checkedAtMs: number;
  }>;
  /**
   * hq#18 R3 P2-1: resolves the plan metadata of a multimodal slot DTO against the
   * slot's REAL endpoint - including `env:*` virtual fallback slots whose URL only
   * exists in the environment. Routes must use this instead of recomputing `isRemote`
   * from a possibly missing provider URL (optional: stubs may omit the method and
   * keep their local fallback).
   */
  resolveMultimodalSlotPlan?(
    slot: TaskModelBindingDTO,
    providers?: ReadonlyArray<{ id: string; baseUrl: string | null }>,
  ): Promise<MultimodalPlanContext>;
  getFastHealthConfiguredSummary(): Promise<FastHealthConfiguredSummary>;
  getSlotProviderKind(slot: TaskModelSlot): Promise<ProviderKind | null>;
  runAgentTurn(input: AgentTurnDispatchInput): Promise<AgentTurnDispatchResult>;
}

const PLACEHOLDER_API_KEYS = new Set([
  '',
  'my_gemini_api_key',
  'your_api_key',
  'your_gemini_api_key',
  'your_openai_api_key',
  'replace_me',
  'changeme',
  'placeholder',
  'insert_api_key_here',
]);

function isRealEnvApiKey(raw: string | undefined): raw is string {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (PLACEHOLDER_API_KEYS.has(trimmed.toLowerCase())) return false;
  if (/^<.*>$/.test(trimmed)) return false;
  return true;
}

function detectPassiveVertexAdc(envSource: Record<string, string | undefined>): boolean {
  const project =
    envSource.GOOGLE_CLOUD_PROJECT?.trim() || envSource.GCLOUD_PROJECT?.trim() || '';
  if (!project) return false;

  const explicitAdc =
    envSource.GOOGLE_APPLICATION_CREDENTIALS?.trim() ||
    envSource.google_application_credentials?.trim();
  if (explicitAdc && fs.existsSync(explicitAdc)) {
    return true;
  }

  // The SDK's explicit Vertex opt-in also supports an ADC chain with no local file.
  if (envSource.GOOGLE_GENAI_USE_VERTEXAI?.trim().toLowerCase() === 'true') {
    return true;
  }

  const homeDir = envSource.HOME?.trim() || os.homedir();
  const configDir =
    envSource.CLOUDSDK_CONFIG?.trim() ||
    (process.platform === 'win32'
      ? envSource.APPDATA && path.join(envSource.APPDATA, 'gcloud')
      : homeDir && path.join(homeDir, '.config', 'gcloud'));
  return Boolean(
    configDir && fs.existsSync(path.join(configDir, 'application_default_credentials.json')),
  );
}

export function eligibleSlotsForProviderKind(kind: ProviderKind): TaskModelSlot[] {
  if (isCliProviderKind(kind)) {
    return [...CLI_ELIGIBLE_SLOTS];
  }
  if (kind === 'local_deterministic') {
    return ['embedding'];
  }
  return [...ALL_TASK_MODEL_SLOTS];
}

function assertSlotCompatibleWithKind(
  slot: TaskModelSlot,
  kind: ProviderKind,
  label: string,
): void {
  const eligible = eligibleSlotsForProviderKind(kind);
  if (!eligible.includes(slot)) {
    if (kind === 'local_deterministic') {
      throw new InvalidSlotBindingError(
        `Provider "${label}" (${kind}) cannot be bound to slot "${slot}". Local deterministic embeddings only support the "embedding" slot.`,
      );
    }
    throw new InvalidSlotBindingError(
      `Provider "${label}" (${kind}) cannot be bound to slot "${slot}". CLI providers (${kind}) support text-only reasoning slots (${eligible.join(', ')}); use Gemini or an OpenAI-compatible provider for "${slot}".`,
    );
  }
}

function isLegacyRemovedProviderKind(kind: unknown): boolean {
  return String(kind ?? '') === 'gemini_cli';
}

export function buildGoogleComplianceNotice(): GoogleComplianceNotice {
  return {
    headline: 'Google Subscription & Antigravity (`agy acp`) Compliance Notice',
    summary:
      'Use official host CLI harnesses (`codex`, `agy acp`, Local Deploy, `claude`, `dsh` via unmodified local channels), Gemini API Key, or Vertex AI ADC. Extracting or proxying raw consumer `agy` OAuth tokens remains prohibited under Google Terms of Service Clause 6.',
    prohibitedChannelWarning:
      'STRICTLY PROHIBITED (Clause 6 Account Suspension Risk): Do NOT extract, proxy, or wrap raw personal Google consumer `agy` OAuth tokens directly. For subscription-backed integration, use unmodified `agy acp` / `agy -p` ACP mode, official host CLIs, AI Studio API Key, Vertex AI ADC, or Google Cloud Credits.',
    recommendedChannels: [
      'Official Host CLI Harnesses (`codex`, `agy acp`, Local Deploy, `claude`, `dsh` — zero-API-key local sessions)',
      'Google AI Studio API Key (`gemini_api` — official free & pay-as-you-go Gemini API channel)',
      'Vertex AI Application Default Credentials (`vertex_adc` — enterprise IAM or `gcloud auth application-default login`)',
      'Official Local OpenAI Codex CLI (`codex login` — compliant ChatGPT Plus/Pro reuse for `fast_extract` & `deep_reasoning`)',
      'OpenAI-Compatible Endpoints (`openai_compatible` — custom `baseURL` + optional `apiKey` + model ID)',
    ],
  };
}

interface ResolvedSlotTarget {
  providerId: string;
  providerKind: ProviderKind;
  providerLabel: string;
  modelId: string;
  baseUrl: string | null;
  apiKey: string | null;
  extraConfig: {
    project?: string;
    location?: string;
    credentialsJson?: string;
    headers?: Record<string, string>;
    timeoutSec?: number;
  };
}

function defaultEnvModelForSlot(
  kind: 'gemini_api' | 'vertex_adc' | 'openai_compatible',
  slot: TaskModelSlot,
): string {
  if (kind === 'openai_compatible') {
    if (slot === 'embedding') return 'text-embedding-3-small';
    if (slot === 'deep_reasoning' || slot === 'multimodal_ingest') return 'gpt-4o';
    return 'gpt-4o-mini';
  }
  if (kind === 'vertex_adc') {
    if (slot === 'embedding') return 'gemini-embedding-001';
    return 'gemini-helium';
  }
  if (slot === 'embedding') return 'gemini-embedding-2';
  return 'gemini-helium';
}

interface TestLedgerEntry {
  ok: boolean;
  capability: NonNullable<TestProviderResponse['capability']>;
  requestedModel: string | null;
  effectiveModel: string | null;
  downgradeReason: string | null;
  errorKind?: TestProviderErrorKind;
  message: string;
  checkedAtMs: number;
  catalogModels: string[];
}

type InternalProviderUnverifiedDraftStored = ProviderUnverifiedDraftStored & {
  draftId?: string;
  draftVersion?: number;
};

type InternalProviderExtraConfigJson = ProviderExtraConfigJson & {
  instanceToken?: string;
  verifiedEndpoint?: string | null;
  lastTestEndpoint?: string | null;
  verifiedModelsByCapability?: {
    text?: string[];
    embedding?: string[];
  };
  lastDraftVersion?: number;
  unverifiedDraft?: InternalProviderUnverifiedDraftStored | null;
};

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

function parseExtraConfig(raw: unknown): InternalProviderExtraConfigJson {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? { ...(raw as InternalProviderExtraConfigJson) }
    : {};
}

// R3-04: unique per-row instance identity so a delete + recreate with the same
// profile ID (which resets configVersion/credentialVersion back to 1/1) can
// never be overwritten by an in-flight save of the previous instance (ABA).
function providerInstanceTokenOf(
  extra: InternalProviderExtraConfigJson,
): string | null {
  return typeof extra.instanceToken === 'string' && extra.instanceToken.trim()
    ? extra.instanceToken
    : null;
}

// R3-05: per-slot state signature (mode + owning binding) used to detect
// concurrent slot changes (especially disabled) during in-flight verification.
function slotStateSignature(
  slotModes: Partial<Record<TaskModelSlot, SlotBindingMode>>,
  bindings: ReadonlyArray<{
    slot: TaskModelSlot;
    providerId: string;
    modelId: string;
  }>,
): Record<string, string> {
  const bySlot = new Map<TaskModelSlot, { providerId: string; modelId: string }>();
  for (const b of bindings) {
    bySlot.set(b.slot, { providerId: b.providerId, modelId: b.modelId });
  }
  const out: Record<string, string> = {};
  for (const slot of ALL_TASK_MODEL_SLOTS) {
    const mode = slotModes[slot] ?? '';
    const binding = bySlot.get(slot);
    // Unambiguous tuple serialization: IDs may legally contain ':' or '|'.
    out[slot] = JSON.stringify([
      mode,
      binding?.providerId ?? null,
      binding?.modelId ?? null,
    ]);
  }
  return out;
}

function parsePgInt(raw: unknown, fallback = 1): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.trunc(raw);
  }
  if (typeof raw === 'bigint') {
    return Number(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) {
      return Math.trunc(parsed);
    }
  }
  return fallback;
}

function extractPgRows(rawResult: unknown): Array<Record<string, unknown>> {
  if (
    rawResult &&
    typeof rawResult === 'object' &&
    'rows' in rawResult &&
    Array.isArray((rawResult as { rows?: unknown[] }).rows)
  ) {
    return (rawResult as { rows: Array<Record<string, unknown>> }).rows;
  }
  if (Array.isArray(rawResult)) {
    return rawResult as Array<Record<string, unknown>>;
  }
  return [];
}

function isUndefinedTableError(err: unknown, tableHint: string): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  const causeCode =
    err &&
    typeof err === 'object' &&
    'cause' in err &&
    (err as { cause?: unknown }).cause &&
    typeof (err as { cause?: unknown }).cause === 'object'
      ? String(((err as { cause?: { code?: unknown } }).cause?.code) ?? '')
      : '';
  return (
    code === '42P01' ||
    causeCode === '42P01' ||
    new RegExp(`${tableHint}.*does not exist`, 'i').test(msg)
  );
}

function cleanHeaderRecord(
  headers?: Record<string, string> | null,
): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) {
    return undefined;
  }
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const trimmedKey = k.trim();
    if (
      !trimmedKey ||
      trimmedKey === '__proto__' ||
      trimmedKey === 'constructor' ||
      trimmedKey === 'prototype' ||
      v === undefined ||
      v === null
    ) {
      continue;
    }
    cleaned[trimmedKey] = String(v);
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

// Order- and header-name-case-insensitive equality of two header records
// (undefined === empty). Values compare exactly.
function headerRecordsEqual(
  a?: Record<string, string> | null,
  b?: Record<string, string> | null,
): boolean {
  const toSorted = (h?: Record<string, string> | null): string =>
    JSON.stringify(
      Object.entries(cleanHeaderRecord(h) ?? {})
        .map(([k, v]) => [k.toLowerCase(), v])
        .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)),
    );
  return toSorted(a) === toSorted(b);
}

function normalizeModelToken(modelId?: string | null): string {
  const trimmed = (modelId ?? '').trim();
  if (!trimmed || trimmed === 'default' || trimmed.toLowerCase() === 'auto') {
    return 'default';
  }
  return trimmed;
}

function isExplicitModelToken(modelId?: string | null): boolean {
  const trimmed = (modelId ?? '').trim();
  return Boolean(trimmed && trimmed !== 'default' && trimmed.toLowerCase() !== 'auto');
}

function canonicalAuthHeadersSignature(headers?: Record<string, string> | null): string {
  if (!headers || typeof headers !== 'object') return '';
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(headers)) {
    if (isAuthHeaderName(k) && v !== undefined && v !== null) {
      entries.push([k.trim().toLowerCase(), String(v)]);
    }
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  return JSON.stringify(entries);
}

function canonicalHeadersSignature(headers?: Record<string, string> | null): string {
  if (!headers || typeof headers !== 'object') return '';
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(headers)) {
    const trimmedKey = k.trim().toLowerCase();
    if (trimmedKey && v !== undefined && v !== null) {
      entries.push([trimmedKey, String(v)]);
    }
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  return JSON.stringify(entries);
}

function canonicalProviderBindingsSignature(
  bindings: ReadonlyArray<{ slot: TaskModelSlot; modelId: string }>,
  slotModes: Partial<Record<TaskModelSlot, SlotBindingMode>>,
): string {
  const entries = bindings
    .map((b) => `${b.slot}:${b.modelId.trim()}:${slotModes[b.slot] ?? 'explicit'}`)
    .sort((a, b) => a.localeCompare(b));
  return JSON.stringify(entries);
}

function computeCredentialFingerprint(params: {
  kind: ProviderKind;
  apiKey?: string | null;
  credentialsJson?: string | null;
  headers?: Record<string, string> | null;
}): string {
  return sha256Hex(
    JSON.stringify({
      kind: params.kind,
      apiKey: params.apiKey?.trim() ?? '',
      credentialsJson: params.credentialsJson?.trim() ?? '',
      // R3-03: non-auth custom headers (e.g. X-Tenant) affect request routing,
      // so every header is part of the verification fingerprint.
      headers: canonicalHeadersSignature(params.headers),
    }),
  );
}

export class ModelRouter implements ManageableModelRouter {
  private readonly db: AppDatabase;
  private readonly cryptoOptions: SecretCryptoOptions;
  private readonly codexPath?: string;
  private readonly agyPath?: string;
  private readonly piPath?: string;
  private readonly claudePath?: string;
  private readonly dshPath?: string;
  private readonly localFetchFn?: typeof fetch;
  private readonly scratchDir?: string;
  private readonly envSource: Record<string, string | undefined>;
  private readonly enableEnvFallback: boolean;
  private readonly enableCliAutoDetect: boolean;
  private readonly enableLocalEmbeddingFallback: boolean;
  private readonly getParserStatus?: (
    opts?: ParserStatusProbeOptions,
  ) => Promise<ParserServiceStatus>;
  /**
   * hq#18 R3 P1-1: every shared probe is ONE entry object owning its promise, its
   * settled flag and its linger timer together. Cleanup always checks entry identity,
   * so an older generation's timer can never touch a newer generation's state.
   */
  private readonly singleFlights = new Map<
    string,
    { promise: Promise<unknown>; settled: boolean }
  >();
  private static readonly SINGLE_FLIGHT_LINGER_MS = 250;
  private readonly inflightParserAlignments = new Map<
    string,
    Promise<{ parserService?: ParserServiceStatus; parserProbeError: string | null }>
  >();
  private readonly beforeCommitHook?: (info: { op: string }) => Promise<void> | void;
  private static readonly PROBE_CACHE_TTL_MS = 15_000;
  private static readonly TEST_LEDGER_TTL_MS = 10 * 60 * 1000;
  private readonly testLedger = new Map<string, TestLedgerEntry>();
  private cachedProbeState: ProbeStateSnapshot | null = null;
  private probeCacheEpoch = 0;
  /**
   * hq#18 R3 P1-3: strictly increasing per-probe-round sequence numbers. A late
   * finishing OLDER round (same configuration epoch) may never overwrite the probe
   * snapshot committed by a NEWER round.
   */
  private probeRunSeq = 0;
  private latestCommittedProbeSeq = 0;
  /**
   * hq#18 R4 P1-2: bumped every time a NEW probe round commits. The shared
   * short-lived caches (e.g. the 250ms `active-cli` linger) are keyed by this
   * generation, so committing a newer round immediately retires every result
   * computed for an older round - a forced refresh can never leave a stale
   * `active-cli` behind for the first consumer (or the first PDF) right after it.
   */
  private probeRoundGen = 0;
  private inflightProbeRefresh: Promise<void> | null = null;
  private inflightProbeRefreshEpoch = 0;
  private cachedHealthDbSnapshot: {
    providerRows: Array<typeof schema.providerProfiles.$inferSelect>;
    bindingRows: Array<typeof schema.taskModelBindings.$inferSelect>;
    slotModes: Partial<Record<TaskModelSlot, SlotBindingMode>>;
  } | null = null;
  private healthDbSnapshotEpoch = 0;
  private healthDbMutationsInFlight = 0;
  private healthDbRefreshSeq = 0;
  private dbWriteMutex: Promise<void> = Promise.resolve();
  private routerMetaEnsured = false;

  constructor(options: CreateModelRouterOptions) {
    this.db = options.db;
    this.envSource = options.env ?? process.env;
    this.cryptoOptions = {
      masterKey: options.masterKey,
      secretKeyPath: options.secretKeyPath,
      env: this.envSource,
    };
    this.codexPath = options.codexPath;
    this.agyPath = options.agyPath;
    this.piPath = options.piPath;
    this.claudePath = options.claudePath;
    this.dshPath = options.dshPath;
    this.localFetchFn = options.localFetchFn
      ? createOriginSafeFetch(options.localFetchFn)
      : undefined;
    this.scratchDir = options.scratchDir;
    this.enableEnvFallback = options.enableEnvFallback ?? true;
    this.enableCliAutoDetect = options.enableCliAutoDetect ?? this.enableEnvFallback;
    this.enableLocalEmbeddingFallback = options.enableLocalEmbeddingFallback ?? true;
    this.getParserStatus = options.getParserStatus;
    this.beforeCommitHook = options.beforeCommitHook;
  }

  private async withDbWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.dbWriteMutex;
    let release!: () => void;
    this.dbWriteMutex = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private invalidateHealthDbSnapshot(): void {
    this.healthDbSnapshotEpoch += 1;
    this.cachedHealthDbSnapshot = null;
  }

  /**
   * R3-08: atomically re-capture the committed health snapshot AFTER a write
   * transaction has finished (committed or rolled back). Unlike
   * invalidateHealthDbSnapshot, this never leaves the read path without a
   * snapshot, so /api/health keeps serving the last committed state and stays
   * non-blocking while a write transaction is in flight.
   */
  private async refreshHealthDbSnapshot(): Promise<void> {
    const seq = ++this.healthDbRefreshSeq;
    const readEpoch = this.healthDbSnapshotEpoch;
    try {
      const [providerRows, bindingRows, slotModes] = await Promise.all([
        this.db.select().from(schema.providerProfiles),
        this.db.select().from(schema.taskModelBindings),
        this.readSlotModes(),
      ]);
      if (
        seq === this.healthDbRefreshSeq &&
        this.healthDbMutationsInFlight === 0 &&
        this.healthDbSnapshotEpoch === readEpoch
      ) {
        this.cachedHealthDbSnapshot = { providerRows, bindingRows, slotModes };
      }
    } catch {
      this.invalidateHealthDbSnapshot();
    }
  }

  /**
   * Coalesces concurrent identical probes of the same configuration version: callers that
   * arrive while a probe is running (or within a short linger after it settled) share its
   * result instead of spawning another CLI probe. Keyed by the probe-cache epoch, so a
   * binding change never shares a result across versions.
   */
  private singleFlight<T>(name: string, run: () => Promise<T>): Promise<T> {
    // R4 P1-2: the key is bound to the committed probe-round generation as well,
    // so a newer committed round instantly invalidates every settled (or later
    // re-requested) shared result of the previous round.
    const key = `${this.probeCacheEpoch}:${this.probeRoundGen}:${name}`;
    const existing = this.singleFlights.get(key);
    if (existing) return existing.promise as Promise<T>;
    const entry: { promise: Promise<T>; settled: boolean } = {
      // assigned immediately below; `run()` never throws synchronously (all callers
      // pass async functions), so the placeholder is never observed.
      promise: undefined as unknown as Promise<T>,
      settled: false,
    };
    entry.promise = run();
    this.singleFlights.set(key, entry);
    entry.promise.then(
      () => {
        // Only THIS entry gets marked settled and gets its own linger timer. The
        // timer removes the entry exclusively when it is still the map occupant -
        // a newer generation that replaced it in the meantime is never touched
        // (R3 P1-1: the old bug cleared the newer round's settled marker here).
        entry.settled = true;
        const timer = setTimeout(() => {
          if (this.singleFlights.get(key) === entry) {
            this.singleFlights.delete(key);
          }
        }, ModelRouter.SINGLE_FLIGHT_LINGER_MS);
        timer.unref?.();
      },
      () => {
        if (this.singleFlights.get(key) === entry) {
          this.singleFlights.delete(key);
        }
      },
    );
    return entry.promise;
  }

  /**
   * Drops every already-SETTLED shared probe result (including its short post-settle
   * linger window) so a forced refresh never re-publishes - or lets consumers reuse -
   * a verdict computed BEFORE the refresh (e.g. an offline `codex-status` or a stale
   * `active-cli` harness resolution). Probes still IN FLIGHT stay shared, so
   * concurrent forced refreshes coalesce into a single probe round. Settled state
   * lives on the entry itself, so a lingering timer of an older generation can
   * never erase the settled marker of a newer one (R3 P1-1).
   */
  private discardSettledProbeFlights(): void {
    for (const [key, entry] of this.singleFlights) {
      if (entry.settled) this.singleFlights.delete(key);
    }
  }

  private invalidateProbeCaches(): void {
    this.probeCacheEpoch += 1;
    this.cachedProbeState = null;
    this.inflightProbeRefresh = null;
    this.singleFlights.clear();
    this.inflightParserAlignments.clear();
    // Binding / preference changes also invalidate the host CLI vision probe cache
    // (and fence off probes still in flight) so no stale readiness can survive them.
    invalidateHostCliVisionStatusCache();
  }

  private async ensureRouterMetaTable(): Promise<void> {
    if (this.routerMetaEnsured) {
      return;
    }
    const nowMs = Date.now();
    await this.db.execute(sql`
      CREATE TABLE IF NOT EXISTS model_router_meta (
        key TEXT PRIMARY KEY,
        value_int BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      )
    `);
    await this.db.execute(sql`
      INSERT INTO model_router_meta (key, value_int, updated_at)
      VALUES ('reset_generation', 1, ${nowMs})
      ON CONFLICT (key) DO NOTHING
    `);
    this.routerMetaEnsured = true;
  }

  private async readResetGeneration(
    executor: Pick<AppDatabase, 'execute'> = this.db,
  ): Promise<number> {
    try {
      const regRes = await executor.execute(
        sql`SELECT to_regclass('model_router_meta') AS reg`,
      );
      if (!extractPgRows(regRes)[0]?.reg) {
        return 1;
      }
      const rawResult = await executor.execute(
        sql`SELECT value_int FROM model_router_meta WHERE key = 'reset_generation'`,
      );
      const rows = extractPgRows(rawResult);
      if (rows.length === 0) {
        return 1;
      }
      return parsePgInt(rows[0]?.value_int, 1);
    } catch (err) {
      if (isUndefinedTableError(err, 'model_router_meta')) {
        return 1;
      }
      throw err;
    }
  }

  private async lockResetGenerationInTx(
    tx: Pick<AppDatabase, 'execute'>,
  ): Promise<number> {
    const rawResult = await tx.execute(
      sql`SELECT value_int FROM model_router_meta WHERE key = 'reset_generation' FOR UPDATE`,
    );
    const rows = extractPgRows(rawResult);
    if (rows.length === 0) {
      const nowMs = Date.now();
      await tx.execute(sql`
        INSERT INTO model_router_meta (key, value_int, updated_at)
        VALUES ('reset_generation', 1, ${nowMs})
        ON CONFLICT (key) DO NOTHING
      `);
      return 1;
    }
    return parsePgInt(rows[0]?.value_int, 1);
  }

  private async ensureSlotModesTable(tx: {
    execute: AppDatabase['execute'];
  }): Promise<void> {
    await tx.execute(sql`
      CREATE TABLE IF NOT EXISTS task_slot_modes (
        slot TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        updated_at BIGINT NOT NULL
      )
    `);
  }

  private async readSlotModes(
    executor: Pick<AppDatabase, 'execute'> = this.db,
  ): Promise<Partial<Record<TaskModelSlot, SlotBindingMode>>> {
    try {
      const regRes = await executor.execute(
        sql`SELECT to_regclass('task_slot_modes') AS reg`,
      );
      if (!extractPgRows(regRes)[0]?.reg) {
        return {};
      }
      const rawResult = await executor.execute(
        sql`SELECT slot, mode FROM task_slot_modes`,
      );
      const rows = extractPgRows(rawResult);
      const modes: Partial<Record<TaskModelSlot, SlotBindingMode>> = {};
      for (const row of rows) {
        const slot = typeof row.slot === 'string' ? (row.slot as TaskModelSlot) : null;
        const mode = typeof row.mode === 'string' ? (row.mode as SlotBindingMode) : null;
        if (
          slot &&
          ALL_TASK_MODEL_SLOTS.includes(slot) &&
          (mode === 'auto' || mode === 'explicit' || mode === 'disabled')
        ) {
          modes[slot] = mode;
        }
      }
      return modes;
    } catch (err) {
      if (isUndefinedTableError(err, 'task_slot_modes')) {
        return {};
      }
      throw err;
    }
  }

  private getCliOptions(overrides?: Partial<CliHarnessOptions>): CliHarnessOptions {
    const explicitLocalFetch = overrides?.localFetchFn ?? this.localFetchFn;
    const hasLocalHttpTarget = Boolean(
      normalizeLocalBaseUrl(overrides?.localBaseUrl) ||
        explicitLocalFetch ||
        readLocalDeployAutoConfig(this.envSource).baseUrl,
    );
    const safeLocalFetchFn = explicitLocalFetch
      ? createOriginSafeFetch(explicitLocalFetch)
      : hasLocalHttpTarget
        ? createOriginSafeFetch(globalThis.fetch)
        : undefined;
    return {
      agyPath: this.agyPath,
      codexPath: this.codexPath,
      piPath: this.piPath,
      claudePath: this.claudePath,
      dshPath: this.dshPath,
      scratchDir: this.scratchDir,
      env: this.envSource,
      ...(overrides ?? {}),
      localFetchFn: safeLocalFetchFn,
    };
  }

  private getEnvDetection(): ModelOnboardingStatus['envDetected'] {
    return {
      geminiApiKey:
        isRealEnvApiKey(this.envSource.GEMINI_API_KEY) ||
        isRealEnvApiKey(this.envSource.GOOGLE_API_KEY),
      openaiApiKey: isRealEnvApiKey(this.envSource.OPENAI_API_KEY),
      vertexAdc: detectPassiveVertexAdc(this.envSource),
    };
  }

  private getEnvGeminiApiKey(): string | null {
    if (!this.enableEnvFallback) return null;
    if (isRealEnvApiKey(this.envSource.GEMINI_API_KEY)) {
      return this.envSource.GEMINI_API_KEY.trim();
    }
    if (isRealEnvApiKey(this.envSource.GOOGLE_API_KEY)) {
      return this.envSource.GOOGLE_API_KEY.trim();
    }
    return null;
  }

  private hasValidVertexAuth(extra?: ProviderExtraConfigJson | null): boolean {
    if (extra?.credentialsJsonEncrypted) {
      try {
        const raw = decryptSecret(extra.credentialsJsonEncrypted, this.cryptoOptions);
        return validateVertexCredentialsJson(raw).ok;
      } catch {
        return false;
      }
    }
    return this.getEnvDetection().vertexAdc;
  }

  private resolveStoredConfigVersion(
    row: typeof schema.providerProfiles.$inferSelect,
  ): number {
    const extra = parseExtraConfig(row.extraConfigJson);
    return typeof extra.configVersion === 'number' && Number.isFinite(extra.configVersion)
      ? Math.trunc(extra.configVersion)
      : 1;
  }

  private resolveStoredCredentialVersion(
    row: typeof schema.providerProfiles.$inferSelect,
  ): number {
    const extra = parseExtraConfig(row.extraConfigJson);
    if (
      typeof extra.credentialVersion === 'number' &&
      Number.isFinite(extra.credentialVersion)
    ) {
      return Math.trunc(extra.credentialVersion);
    }
    return row.apiKeyEncrypted ||
      extra.credentialsJsonEncrypted ||
      hasAuthHeaders(extra.headers)
      ? 1
      : 0;
  }

  private areAuthHeadersBoundForTarget(
    row: typeof schema.providerProfiles.$inferSelect,
    targetKind: ProviderKind,
    targetBaseUrl?: string | null,
    authMode: ProviderAuthMode = 'saved',
  ): boolean {
    const extra = parseExtraConfig(row.extraConfigJson);
    if (!extra.headers || Object.keys(extra.headers).length === 0) {
      return true;
    }
    if (authMode === 'anonymous' || authMode === 'replace') {
      return false;
    }
    if (row.kind !== targetKind) {
      return false;
    }
    const originScoped =
      isOriginScopedProviderKind(targetKind, targetBaseUrl, extra) ||
      (targetKind === 'gemini_api' && Boolean(row.baseUrl?.trim()));
    if (!hasAuthHeaders(extra.headers)) {
      if (!originScoped) {
        return true;
      }
      const targetOrigin = normalizeOrigin(targetBaseUrl);
      const rowOrigin = normalizeOrigin(row.baseUrl);
      return Boolean(targetOrigin && rowOrigin && rowOrigin === targetOrigin);
    }
    if (!canAttachStoredCredentials(row, targetKind, targetBaseUrl, authMode)) {
      return false;
    }
    if (extra.authHeadersKind && extra.authHeadersKind !== targetKind) {
      return false;
    }
    const credVer = this.resolveStoredCredentialVersion(row);
    if (
      typeof extra.authHeadersCredentialVersion === 'number' &&
      extra.authHeadersCredentialVersion !== credVer
    ) {
      return false;
    }
    if (!originScoped) {
      return true;
    }
    const targetOrigin = normalizeOrigin(targetBaseUrl);
    const rowOrigin = normalizeOrigin(row.baseUrl);
    const hdrOrigin =
      extra.authHeadersOrigin === null
        ? null
        : typeof extra.authHeadersOrigin === 'string' && extra.authHeadersOrigin.trim()
          ? (normalizeOrigin(extra.authHeadersOrigin) ??
            extra.authHeadersOrigin.trim().toLowerCase())
          : rowOrigin;
    return Boolean(
      targetOrigin &&
        rowOrigin &&
        hdrOrigin &&
        rowOrigin === targetOrigin &&
        hdrOrigin === targetOrigin,
    );
  }

  private pruneTestLedger(nowMs = Date.now()): void {
    for (const [k, entry] of this.testLedger.entries()) {
      if (nowMs - entry.checkedAtMs > ModelRouter.TEST_LEDGER_TTL_MS) {
        this.testLedger.delete(k);
      }
    }
  }

  private makeLedgerModelKey(
    kind: ProviderKind,
    endpoint: string | null,
    credFingerprint: string,
    modelId: string,
    capGroup: 'text' | 'embedding',
  ): string {
    return sha256Hex(
      JSON.stringify(['model', kind, endpoint ?? '', credFingerprint, modelId, capGroup]),
    );
  }

  private makeLedgerBaseKey(
    kind: ProviderKind,
    endpoint: string | null,
    credFingerprint: string,
  ): string {
    return sha256Hex(JSON.stringify(['base', kind, endpoint ?? '', credFingerprint]));
  }

  private makeLedgerBaseCapKey(
    kind: ProviderKind,
    endpoint: string | null,
    credFingerprint: string,
    capGroup: 'text' | 'embedding',
  ): string {
    return sha256Hex(
      JSON.stringify(['base_cap', kind, endpoint ?? '', credFingerprint, capGroup]),
    );
  }

  private recordTestLedgerResult(params: {
    kind: ProviderKind;
    endpoint: string | null;
    credFingerprint: string;
    requestedModel: string | null;
    result: TestProviderResponse;
  }): void {
    const nowMs = Date.now();
    this.pruneTestLedger(nowMs);
    const { kind, endpoint, credFingerprint, requestedModel, result } = params;
    const cap: NonNullable<TestProviderResponse['capability']> =
      result.capability ?? 'chat';
    const capGroup: 'text' | 'embedding' = cap === 'embedding' ? 'embedding' : 'text';
    const normReqModel = normalizeModelToken(requestedModel);
    const entry: TestLedgerEntry = {
      ok: result.ok,
      capability: cap,
      requestedModel,
      effectiveModel: result.effectiveModel ?? null,
      downgradeReason: result.downgradeReason ?? null,
      ...(result.errorKind ? { errorKind: result.errorKind } : {}),
      message: result.message,
      checkedAtMs: nowMs,
      catalogModels: Array.isArray(result.catalogModels) ? result.catalogModels : [],
    };

    const baseKey = this.makeLedgerBaseKey(kind, endpoint, credFingerprint);
    const baseCapKey = this.makeLedgerBaseCapKey(kind, endpoint, credFingerprint, capGroup);
    const reqModelKey = this.makeLedgerModelKey(
      kind,
      endpoint,
      credFingerprint,
      normReqModel,
      capGroup,
    );

    if (result.ok) {
      this.testLedger.delete(baseKey);
      this.testLedger.set(baseCapKey, entry);
      this.testLedger.set(reqModelKey, entry);
      if (
        result.effectiveModel &&
        result.effectiveModel.trim() &&
        !result.downgradeReason
      ) {
        const effKey = this.makeLedgerModelKey(
          kind,
          endpoint,
          credFingerprint,
          normalizeModelToken(result.effectiveModel),
          capGroup,
        );
        this.testLedger.set(effKey, entry);
      }
    } else {
      this.testLedger.set(reqModelKey, entry);
      if (
        result.errorKind !== 'model_not_found' &&
        result.errorKind !== 'model_mismatch'
      ) {
        this.testLedger.set(baseKey, entry);
      }
    }
  }

  private getLedgerEntry(key: string, nowMs = Date.now()): TestLedgerEntry | undefined {
    const entry = this.testLedger.get(key);
    if (!entry) return undefined;
    if (nowMs - entry.checkedAtMs > ModelRouter.TEST_LEDGER_TTL_MS) {
      this.testLedger.delete(key);
      return undefined;
    }
    return entry;
  }

  private evaluateLedgerStatus(params: {
    kind: ProviderKind;
    endpoint: string | null;
    credFingerprint: string;
    modelId: string | null;
    capGroup: 'text' | 'embedding';
  }): { failedEntry: TestLedgerEntry | null; passedEntry: TestLedgerEntry | null } {
    const nowMs = Date.now();
    this.pruneTestLedger(nowMs);
    const { kind, endpoint, credFingerprint, modelId, capGroup } = params;
    const normModel = normalizeModelToken(modelId);

    const baseFail = this.getLedgerEntry(
      this.makeLedgerBaseKey(kind, endpoint, credFingerprint),
      nowMs,
    );
    const modelEntry = this.getLedgerEntry(
      this.makeLedgerModelKey(kind, endpoint, credFingerprint, normModel, capGroup),
      nowMs,
    );
    const baseCapEntry = !isExplicitModelToken(modelId)
      ? this.getLedgerEntry(
          this.makeLedgerBaseCapKey(kind, endpoint, credFingerprint, capGroup),
          nowMs,
        )
      : undefined;

    if (modelEntry && !modelEntry.ok) {
      return { failedEntry: modelEntry, passedEntry: null };
    }
    if (baseFail && !baseFail.ok) {
      if (modelEntry && modelEntry.ok && modelEntry.checkedAtMs > baseFail.checkedAtMs) {
        return { failedEntry: null, passedEntry: modelEntry };
      }
      if (
        baseCapEntry &&
        baseCapEntry.ok &&
        baseCapEntry.checkedAtMs > baseFail.checkedAtMs
      ) {
        return { failedEntry: null, passedEntry: baseCapEntry };
      }
      return { failedEntry: baseFail, passedEntry: null };
    }

    if (modelEntry && modelEntry.ok) {
      return { failedEntry: null, passedEntry: modelEntry };
    }
    if (baseCapEntry && baseCapEntry.ok) {
      return { failedEntry: null, passedEntry: baseCapEntry };
    }
    return { failedEntry: null, passedEntry: null };
  }

  private assertSameProviderInstance(
    fresh: typeof schema.providerProfiles.$inferSelect,
    initialInstanceToken: string | null,
    initialCreatedAtMs: number | null,
    message: string,
    code: string,
  ): void {
    const freshToken = providerInstanceTokenOf(parseExtraConfig(fresh.extraConfigJson));
    const sameInstance =
      initialInstanceToken !== null
        ? freshToken === initialInstanceToken
        : fresh.createdAt.getTime() === initialCreatedAtMs;
    if (!sameInstance) {
      throw new InvalidSlotBindingError(message, 409, code);
    }
  }

  private hasDbVerificationProof(params: {
    row: typeof schema.providerProfiles.$inferSelect | undefined;
    targetKind: ProviderKind;
    targetBaseUrl: string | null;
    targetCredVersion: number;
    modelId: string | null;
    capGroup: 'text' | 'embedding';
    configUnchanged: boolean;
  }): boolean {
    const {
      row,
      targetKind,
      targetBaseUrl,
      targetCredVersion,
      modelId,
      capGroup,
      configUnchanged,
    } = params;
    if (!row || !configUnchanged || row.lastTestOk !== true) {
      return false;
    }
    const extra = parseExtraConfig(row.extraConfigJson);
    if (extra.verifiedKind !== targetKind) {
      return false;
    }
    if (extra.verifiedCredentialVersion !== targetCredVersion) {
      return false;
    }
    const originScoped =
      isOriginScopedProviderKind(targetKind, targetBaseUrl, extra) ||
      (targetKind === 'gemini_api' && Boolean(row.baseUrl?.trim()));
    if (originScoped) {
      const targetOrigin = normalizeOrigin(targetBaseUrl);
      const targetEndpoint = normalizeEndpointUrl(targetBaseUrl);
      if (!targetOrigin || extra.verifiedOrigin !== targetOrigin) {
        return false;
      }
      if (!targetEndpoint || extra.verifiedEndpoint !== targetEndpoint) {
        return false;
      }
    }
    const caps = Array.isArray(extra.verifiedCapabilities)
      ? extra.verifiedCapabilities
      : [];
    const capSatisfied =
      capGroup === 'embedding'
        ? caps.includes('embedding')
        : caps.some((c) => c === 'chat' || c === 'multimodal' || c === 'cli_text');
    if (!capSatisfied) {
      return false;
    }
    if (!isExplicitModelToken(modelId)) {
      return true;
    }
    const cleanModel = modelId!.trim();
    const byCapList = extra.verifiedModelsByCapability?.[capGroup];
    if (Array.isArray(byCapList)) {
      return byCapList.includes(cleanModel);
    }
    const hasOtherCapGroup =
      capGroup === 'embedding'
        ? caps.some((c) => c === 'chat' || c === 'multimodal' || c === 'cli_text')
        : caps.includes('embedding');
    if (hasOtherCapGroup) {
      return false;
    }
    if (extra.verifiedModel === cleanModel) {
      return true;
    }
    return Array.isArray(extra.verifiedModels) && extra.verifiedModels.includes(cleanModel);
  }

  private applyVerifiedOutcomesToExtra(params: {
    extra: InternalProviderExtraConfigJson;
    kind: ProviderKind;
    baseUrl: string | null;
    credVersion: number;
    outcomes: ReadonlyArray<{ res: TestProviderResponse; requestedModel?: string | null }>;
    resetExisting?: boolean;
  }): void {
    const { extra, kind, baseUrl, credVersion, outcomes, resetExisting } = params;
    const origin = normalizeOrigin(baseUrl);
    const endpoint = normalizeEndpointUrl(baseUrl);
    const isUrlBased =
      isOriginScopedProviderKind(kind, baseUrl, extra) ||
      (kind === 'gemini_api' && Boolean(baseUrl?.trim()));

    extra.verifiedOrigin = isUrlBased ? origin : null;
    extra.verifiedEndpoint = isUrlBased ? endpoint : null;
    extra.verifiedKind = kind;
    extra.verifiedCredentialVersion = credVersion;

    const existingCaps =
      !resetExisting && Array.isArray(extra.verifiedCapabilities)
        ? [...extra.verifiedCapabilities]
        : [];
    const existingModels =
      !resetExisting && Array.isArray(extra.verifiedModels)
        ? [...extra.verifiedModels]
        : [];
    const textModels =
      !resetExisting && Array.isArray(extra.verifiedModelsByCapability?.text)
        ? [...extra.verifiedModelsByCapability.text]
        : [];
    const embeddingModels =
      !resetExisting && Array.isArray(extra.verifiedModelsByCapability?.embedding)
        ? [...extra.verifiedModelsByCapability.embedding]
        : [];

    const recordModel = (model: string, capGroup: 'text' | 'embedding'): void => {
      const clean = model.trim();
      if (!clean) return;
      if (!existingModels.includes(clean)) {
        existingModels.push(clean);
      }
      const bucket = capGroup === 'embedding' ? embeddingModels : textModels;
      if (!bucket.includes(clean)) {
        bucket.push(clean);
      }
      extra.verifiedModel = clean;
    };

    for (const { res: out, requestedModel } of outcomes) {
      const cap = out.capability ?? 'chat';
      const capGroup: 'text' | 'embedding' = cap === 'embedding' ? 'embedding' : 'text';
      if (!existingCaps.includes(cap)) {
        existingCaps.push(cap);
      }
      if (out.effectiveModel && out.effectiveModel.trim()) {
        recordModel(out.effectiveModel, capGroup);
      }
      const reqModel = requestedModel !== undefined ? requestedModel : out.requestedModel;
      if (reqModel && isExplicitModelToken(reqModel) && !out.downgradeReason) {
        recordModel(reqModel, capGroup);
      }
    }

    extra.verifiedCapabilities = existingCaps;
    extra.verifiedModels = existingModels.slice(-20);
    extra.verifiedModelsByCapability = {
      text: textModels.slice(-20),
      embedding: embeddingModels.slice(-20),
    };
    extra.lastTestError = null;
    extra.lastTestDetail = null;
    extra.lastTestErrorKind = null;
    extra.lastTestOrigin = origin;
    extra.lastTestEndpoint = endpoint;
    extra.lastTestCredentialVersion = credVersion;
  }

  private resolveStoredCredentialOrigin(
    row: typeof schema.providerProfiles.$inferSelect,
  ): string | null {
    const extra = parseExtraConfig(row.extraConfigJson);
    if (extra.credentialOrigin === null) {
      return null;
    }
    if (typeof extra.credentialOrigin === 'string' && extra.credentialOrigin.trim()) {
      return normalizeOrigin(extra.credentialOrigin) ?? extra.credentialOrigin.trim().toLowerCase();
    }
    return normalizeOrigin(row.baseUrl);
  }

  private toProviderProfileDTO(
    row: typeof schema.providerProfiles.$inferSelect,
  ): ProviderProfileDTO {
    const extra = parseExtraConfig(row.extraConfigJson);
    const timeoutSec =
      extra.timeoutSec !== undefined
        ? normalizeLocalTimeoutSec(extra.timeoutSec)
        : row.kind === 'pi_cli'
          ? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC
          : undefined;
    const inferredOrigin =
      row.apiKeyEncrypted || hasAuthHeaders(extra.headers)
        ? this.resolveStoredCredentialOrigin(row)
        : (extra.credentialOrigin ?? null);
    const configVersion = this.resolveStoredConfigVersion(row);
    const credentialVersion = this.resolveStoredCredentialVersion(row);
    const draftStored = extra.unverifiedDraft ?? null;
    const unverifiedDraft: ProviderUnverifiedDraftSummary | null = draftStored
      ? {
          kind: draftStored.kind,
          label: draftStored.label,
          baseUrl: draftStored.baseUrl ?? null,
          defaultModel: draftStored.defaultModel ?? null,
          ...(draftStored.timeoutSec !== undefined
            ? { timeoutSec: normalizeLocalTimeoutSec(draftStored.timeoutSec) }
            : {}),
          ...(draftStored.project ? { project: draftStored.project } : {}),
          ...(draftStored.location ? { location: draftStored.location } : {}),
          hasApiKey: Boolean(draftStored.apiKeyEncrypted),
          maskedApiKey: draftStored.apiKeyHint ?? null,
          hasCredentialsJson: Boolean(draftStored.credentialsJsonEncrypted),
          lastTestError: draftStored.lastTestError ?? null,
          savedAt: draftStored.savedAt,
        }
      : null;

    return {
      id: row.id,
      kind: row.kind,
      label: row.label,
      baseUrl: row.baseUrl ?? null,
      hasApiKey: Boolean(row.apiKeyEncrypted),
      maskedApiKey: row.apiKeyHint ?? null,
      defaultModel: row.defaultModel ?? null,
      ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      extraConfig: {
        ...(extra.project ? { project: extra.project } : {}),
        ...(extra.location ? { location: extra.location } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        hasCredentialsJson: Boolean(extra.credentialsJsonEncrypted),
      },
      enabled: row.enabled,
      eligibleSlots: eligibleSlotsForProviderKind(row.kind),
      lastTestedAt: row.lastTestedAt ? row.lastTestedAt.toISOString() : null,
      lastTestOk: row.lastTestOk ?? null,
      credentialOrigin: inferredOrigin,
      configVersion,
      credentialVersion,
      ...(providerInstanceTokenOf(extra)
        ? { instanceToken: providerInstanceTokenOf(extra)! }
        : {}),
      ...(extra.verifiedOrigin !== undefined ? { verifiedOrigin: extra.verifiedOrigin } : {}),
      ...(typeof extra.verifiedCredentialVersion === 'number' &&
      Number.isFinite(extra.verifiedCredentialVersion)
        ? { verifiedCredentialVersion: Math.trunc(extra.verifiedCredentialVersion) }
        : {}),
      ...(extra.verifiedModel !== undefined ? { verifiedModel: extra.verifiedModel } : {}),
      ...(Array.isArray(extra.verifiedCapabilities)
        ? { verifiedCapabilities: extra.verifiedCapabilities }
        : {}),
      lastTestError: extra.lastTestError ?? null,
      ...(Array.isArray(extra.verifiedModels)
        ? { verifiedModels: extra.verifiedModels }
        : {}),
      hasUnverifiedDraft: Boolean(unverifiedDraft),
      unverifiedDraft,
    };
  }

  private resolveEnvFallbackTarget(slot: TaskModelSlot): ResolvedSlotTarget | null {
    if (!this.enableEnvFallback) {
      return null;
    }
    const envDetected = this.getEnvDetection();

    if (envDetected.geminiApiKey) {
      const rawKey =
        (isRealEnvApiKey(this.envSource.GEMINI_API_KEY)
          ? this.envSource.GEMINI_API_KEY.trim()
          : this.envSource.GOOGLE_API_KEY?.trim()) ?? '';
      return {
        providerId: 'env:gemini_api',
        providerKind: 'gemini_api',
        providerLabel: 'Environment GEMINI_API_KEY',
        modelId: defaultEnvModelForSlot('gemini_api', slot),
        baseUrl: this.envSource.GEMINI_BASE_URL?.trim() || null,
        apiKey: rawKey,
        extraConfig: {},
      };
    }

    if (envDetected.vertexAdc) {
      return {
        providerId: 'env:vertex_adc',
        providerKind: 'vertex_adc',
        providerLabel: 'Environment Vertex AI ADC',
        modelId: defaultEnvModelForSlot('vertex_adc', slot),
        baseUrl: null,
        apiKey: null,
        extraConfig: {
          project:
            this.envSource.GOOGLE_CLOUD_PROJECT?.trim() ||
            this.envSource.GCLOUD_PROJECT?.trim(),
          location: this.envSource.GOOGLE_CLOUD_LOCATION?.trim() || 'us-central1',
        },
      };
    }

    if (envDetected.openaiApiKey) {
      return {
        providerId: 'env:openai_compatible',
        providerKind: 'openai_compatible',
        providerLabel: 'Environment OPENAI_API_KEY',
        modelId: defaultEnvModelForSlot('openai_compatible', slot),
        baseUrl: this.envSource.OPENAI_BASE_URL?.trim() || null,
        apiKey: this.envSource.OPENAI_API_KEY!.trim(),
        extraConfig: {},
      };
    }

    return null;
  }

  private isCliHarnessAutoRouteEligible(
    h: CliHarnessStatus,
    antigravityAcp?: AntigravityAcpStatus,
    codexCli?: CodexCliStatus,
  ): boolean {
    if (!h.installed || !h.loggedIn || !h.ready) {
      return false;
    }
    if (h.providerKind === 'antigravity_acp' || h.id === 'agy') {
      if (
        antigravityAcp &&
        (!antigravityAcp.installed ||
          !antigravityAcp.acpSupported ||
          !antigravityAcp.loggedIn)
      ) {
        return false;
      }
    }
    if (h.providerKind === 'codex_cli' || h.id === 'codex') {
      if (codexCli && (!codexCli.installed || !codexCli.loggedIn)) {
        return false;
      }
    }
    return true;
  }

  private async resolveSlotTarget(slot: TaskModelSlot): Promise<ResolvedSlotTarget | null> {
    const [bindingRows, providerRows, slotModes] = await Promise.all([
      this.db
        .select()
        .from(schema.taskModelBindings)
        .where(eq(schema.taskModelBindings.slot, slot)),
      this.db.select().from(schema.providerProfiles),
      this.readSlotModes(),
    ]);

    if (slotModes[slot] === 'disabled') {
      return null;
    }

    const activeProviderRows = providerRows.filter(
      (p) => !isLegacyRemovedProviderKind(p.kind),
    );
    const rawProviderMap = new Map(providerRows.map((p) => [p.id, p]));

    const binding = bindingRows[0];
    if (binding) {
      const provider = activeProviderRows.find((p) => p.id === binding.providerId);
      const rawBoundProvider = rawProviderMap.get(binding.providerId);
      // Silent read-only downgrade when a legacy persisted profile pointed to removed `gemini_cli`
      if (rawBoundProvider && isLegacyRemovedProviderKind(rawBoundProvider.kind)) {
        // fall through to auto-detect/fallback cleanly without throwing
      } else {
        if (!provider || !provider.enabled || !binding.modelId.trim()) {
          return null;
        }
        if (!eligibleSlotsForProviderKind(provider.kind).includes(slot)) {
          return null;
        }

        const rawExtra = parseExtraConfig(provider.extraConfigJson);

        let storedApiKey: string | null = null;
        if (
          provider.apiKeyEncrypted &&
          canAttachStoredCredentials(provider, provider.kind, provider.baseUrl, 'saved')
        ) {
          storedApiKey = decryptSecret(provider.apiKeyEncrypted, this.cryptoOptions);
        }

        const effectiveStoredHeaders = this.areAuthHeadersBoundForTarget(
          provider,
          provider.kind,
          provider.baseUrl,
          'saved',
        )
          ? rawExtra.headers
          : undefined;

        const timeoutSec =
          rawExtra.timeoutSec !== undefined
            ? normalizeLocalTimeoutSec(rawExtra.timeoutSec)
            : provider.kind === 'pi_cli'
              ? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC
              : undefined;

        if (provider.kind === 'codex_cli') {
          const codexStatus = await this.getCodexCliStatus();
          if (!codexStatus.installed || !codexStatus.loggedIn) {
            return null;
          }
        } else if (provider.kind === 'antigravity_acp') {
          const agyStatus = await this.getAntigravityAcpStatus();
          if (!agyStatus.installed || !agyStatus.acpSupported || !agyStatus.loggedIn) {
            return null;
          }
        } else if (provider.kind === 'pi_cli') {
          const autoConfig = readLocalDeployAutoConfig(this.envSource);
          const effectiveLocalBaseUrl =
            normalizeLocalBaseUrl(provider.baseUrl) ??
            autoConfig.baseUrl ??
            (this.piPath ? null : DEFAULT_LOCAL_DEPLOY_BASE_URL);
          const localCredsAllowed =
            effectiveLocalBaseUrl &&
            canAttachStoredCredentials(provider, 'pi_cli', effectiveLocalBaseUrl, 'saved');
          const localApiKey =
            localCredsAllowed && provider.apiKeyEncrypted
              ? decryptSecret(provider.apiKeyEncrypted, this.cryptoOptions)
              : null;
          const localHeaders =
            effectiveLocalBaseUrl &&
            this.areAuthHeadersBoundForTarget(
              provider,
              'pi_cli',
              effectiveLocalBaseUrl,
              'saved',
            )
              ? rawExtra.headers
              : undefined;
          const harnessStatus = await detectCliHarness(
            'pi',
            this.getCliOptions({
              localBaseUrl: effectiveLocalBaseUrl,
              localApiKey,
            }),
          );
          if (!harnessStatus.installed || !harnessStatus.loggedIn || !harnessStatus.ready) {
            return null;
          }
          const resolvedModel =
            binding.modelId.trim() && binding.modelId.trim() !== 'default'
              ? binding.modelId.trim()
              : provider.defaultModel?.trim() ||
                harnessStatus.availableModels?.[0] ||
                autoConfig.defaultModel ||
                'default';
          return {
            providerId: provider.id,
            providerKind: 'pi_cli',
            providerLabel: provider.label,
            modelId: resolvedModel,
            baseUrl: effectiveLocalBaseUrl,
            apiKey: localApiKey,
            extraConfig: {
              headers: localHeaders,
              timeoutSec: timeoutSec ?? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
            },
          };
        } else if (isCliProviderKind(provider.kind)) {
          const harnessStatus = await detectCliHarness(
            harnessIdForProviderKind(provider.kind),
            this.getCliOptions(),
          );
          if (!harnessStatus.installed || !harnessStatus.loggedIn || !harnessStatus.ready) {
            return null;
          }
        }

        if (provider.kind === 'local_deterministic') {
          return {
            providerId: provider.id,
            providerKind: 'local_deterministic',
            providerLabel: provider.label,
            modelId: binding.modelId.trim() || LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID,
            baseUrl: null,
            apiKey: null,
            extraConfig: {},
          };
        }

        const apiKey =
          storedApiKey ??
          (provider.kind === 'gemini_api' && !provider.baseUrl?.trim()
            ? this.getEnvGeminiApiKey()
            : null);

        if (provider.kind === 'gemini_api' && !apiKey) {
          return null;
        }

        if (provider.kind === 'vertex_adc' && !this.hasValidVertexAuth(rawExtra)) {
          return null;
        }

        const credentialsJson = rawExtra.credentialsJsonEncrypted
          ? decryptSecret(rawExtra.credentialsJsonEncrypted, this.cryptoOptions)
          : undefined;

        return {
          providerId: provider.id,
          providerKind: provider.kind,
          providerLabel: provider.label,
          modelId: binding.modelId.trim(),
          baseUrl: provider.baseUrl ?? null,
          apiKey,
          extraConfig: {
            project: rawExtra.project,
            location: rawExtra.location,
            credentialsJson,
            headers: effectiveStoredHeaders,
            ...(timeoutSec !== undefined ? { timeoutSec } : {}),
          },
        };
      }
    }

    const hasEnabledDbProviders = activeProviderRows.some((p) => p.enabled);
    const allBindingRows = await this.db.select().from(schema.taskModelBindings);
    const hasAnyExplicitBindings = allBindingRows.some((b) => {
      const p = rawProviderMap.get(b.providerId);
      return p && !isLegacyRemovedProviderKind(p.kind);
    });

    // Only fall back to environment variables or auto-detected host CLI harnesses when no enabled DB profiles or explicit bindings exist
    if (!hasEnabledDbProviders && !hasAnyExplicitBindings) {
      const envTarget = this.resolveEnvFallbackTarget(slot);
      if (envTarget) {
        return envTarget;
      }

      if (
        this.enableCliAutoDetect &&
        (slot === 'fast_extract' || slot === 'deep_reasoning')
      ) {
        const harnesses = await this.getCliHarnessesStatus();
        const freshCache =
          this.cachedProbeState &&
          Date.now() - this.cachedProbeState.checkedAtMs <= ModelRouter.PROBE_CACHE_TTL_MS
            ? this.cachedProbeState
            : null;
        const eligibleHarnesses: CliHarnessStatus[] = [];
        for (const h of harnesses) {
          if (
            !this.isCliHarnessAutoRouteEligible(
              h,
              freshCache?.antigravityAcp,
              freshCache?.codexCli,
            )
          ) {
            continue;
          }
          if (h.providerKind === 'antigravity_acp' && !freshCache) {
            const agyStatus = await this.getAntigravityAcpStatus();
            if (!agyStatus.installed || !agyStatus.acpSupported || !agyStatus.loggedIn) {
              continue;
            }
          } else if (h.providerKind === 'codex_cli' && !freshCache) {
            const codexStatus = await this.getCodexCliStatus();
            if (!codexStatus.installed || !codexStatus.loggedIn) {
              continue;
            }
          }
          eligibleHarnesses.push(h);
        }
        const preferred = selectPreferredReadyHarness(
          eligibleHarnesses,
          this.envSource.FIELDNOTES_CLI_HARNESS,
        );
        if (preferred) {
          if (preferred.id === 'pi') {
            const autoConfig = readLocalDeployAutoConfig(this.envSource);
            return {
              providerId: `cli:${preferred.id}`,
              providerKind: preferred.providerKind,
              providerLabel: preferred.displayName,
              modelId:
                preferred.availableModels?.[0] ||
                autoConfig.defaultModel ||
                'default',
              baseUrl:
                autoConfig.baseUrl ??
                (this.piPath ? null : DEFAULT_LOCAL_DEPLOY_BASE_URL),
              apiKey: null,
              extraConfig: {
                timeoutSec: DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
              },
            };
          }
          return {
            providerId: `cli:${preferred.id}`,
            providerKind: preferred.providerKind,
            providerLabel: preferred.displayName,
            modelId: 'default',
            baseUrl: null,
            apiKey: null,
            extraConfig: {},
          };
        }
      }
    }

    if (slot === 'embedding' && this.enableLocalEmbeddingFallback) {
      return {
        providerId: 'local:deterministic',
        providerKind: 'local_deterministic',
        providerLabel: 'Local Deterministic Hash (768-d)',
        modelId: LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID,
        baseUrl: null,
        apiKey: null,
        extraConfig: {},
      };
    }

    return null;
  }

  /**
   * Synchronous/DB-only readiness check for `/api/health` (<50ms).
   * Reads DB bindings/profiles + env vars + cached in-memory probe state ONLY —
   * ZERO HTTP `/models` fetches and ZERO subprocess spawns.
   */
  async getFastHealthConfiguredSummary(): Promise<FastHealthConfiguredSummary> {
    let providerRows: Array<typeof schema.providerProfiles.$inferSelect>;
    let bindingRows: Array<typeof schema.taskModelBindings.$inferSelect>;
    let slotModes: Partial<Record<TaskModelSlot, SlotBindingMode>>;
    // R3-08: serve the last committed snapshot even while a write transaction
    // is in flight - never queue this read behind the paused PGlite tx.
    if (this.cachedHealthDbSnapshot) {
      ({ providerRows, bindingRows, slotModes } = this.cachedHealthDbSnapshot);
    } else {
      const readEpoch = this.healthDbSnapshotEpoch;
      [providerRows, bindingRows, slotModes] = await Promise.all([
        this.db.select().from(schema.providerProfiles),
        this.db.select().from(schema.taskModelBindings),
        this.readSlotModes(),
      ]);
      if (
        this.healthDbMutationsInFlight === 0 &&
        this.healthDbSnapshotEpoch === readEpoch
      ) {
        this.cachedHealthDbSnapshot = { providerRows, bindingRows, slotModes };
      }
    }

    const activeProviderRows = providerRows.filter(
      (p) => !isLegacyRemovedProviderKind(p.kind),
    );
    const providerMap = new Map(activeProviderRows.map((p) => [p.id, p]));
    const rawProviderMap = new Map(providerRows.map((p) => [p.id, p]));
    const bindingMap = new Map(bindingRows.map((b) => [b.slot, b]));
    const hasEnabledDbProviders = activeProviderRows.some((p) => p.enabled);
    const hasAnyExplicitBindings = bindingRows.some((b) => {
      const p = rawProviderMap.get(b.providerId);
      return p && !isLegacyRemovedProviderKind(p.kind);
    });

    const cachedHarnesses = this.cachedProbeState?.cliHarnesses;
    const cachedAgy = this.cachedProbeState?.antigravityAcp;
    const cachedCodex = this.cachedProbeState?.codexCli;
    const cachedHarnessByKind = cachedHarnesses
      ? new Map(cachedHarnesses.map((h) => [h.providerKind, h]))
      : null;

    const isCoreSlotFastConfigured = (slot: 'fast_extract' | 'deep_reasoning'): boolean => {
      if (slotModes[slot] === 'disabled') {
        return false;
      }
      const binding = bindingMap.get(slot);
      const rawBoundProvider = binding ? rawProviderMap.get(binding.providerId) : undefined;
      const isLegacy = Boolean(
        rawBoundProvider && isLegacyRemovedProviderKind(rawBoundProvider.kind),
      );
      if (binding && !isLegacy) {
        const provider = providerMap.get(binding.providerId);
        if (!provider || !provider.enabled || !binding.modelId.trim()) {
          return false;
        }
        if (!eligibleSlotsForProviderKind(provider.kind).includes(slot)) {
          return false;
        }
        if (provider.kind === 'gemini_api') {
          return Boolean(
            provider.apiKeyEncrypted ||
              (!provider.baseUrl?.trim() && this.getEnvGeminiApiKey()),
          );
        }
        if (provider.kind === 'vertex_adc') {
          return this.hasValidVertexAuth(provider.extraConfigJson);
        }
        if (provider.kind === 'pi_cli') {
          if (provider.lastTestOk === false) {
            return false;
          }
          const localUrl = normalizeLocalBaseUrl(provider.baseUrl);
          if (localUrl) {
            const cachedLocal = this.cachedProbeState?.localProbe;
            if (cachedLocal) {
              const cachedEndpoint = normalizeEndpointUrl(cachedLocal.baseUrl);
              const provEndpoint = normalizeEndpointUrl(localUrl);
              if (!cachedEndpoint || !provEndpoint || cachedEndpoint === provEndpoint) {
                if (!cachedLocal.healthy) {
                  return false;
                }
              }
            }
            const cachedHarness = cachedHarnessByKind?.get('pi_cli');
            if (
              cachedHarness &&
              (!cachedHarness.installed || !cachedHarness.loggedIn || !cachedHarness.ready)
            ) {
              return false;
            }
            return true;
          }
          const cached = cachedHarnessByKind?.get('pi_cli');
          return cached
            ? Boolean(cached.installed && cached.loggedIn && cached.ready)
            : true;
        }
        if (isCliProviderKind(provider.kind)) {
          if (provider.lastTestOk === false) {
            return false;
          }
          const cached = cachedHarnessByKind?.get(provider.kind);
          if (cached) {
            return this.isCliHarnessAutoRouteEligible(cached, cachedAgy, cachedCodex);
          }
          if (provider.kind === 'antigravity_acp' && cachedAgy) {
            return Boolean(
              cachedAgy.installed && cachedAgy.acpSupported && cachedAgy.loggedIn,
            );
          }
          if (provider.kind === 'codex_cli' && cachedCodex) {
            return Boolean(cachedCodex.installed && cachedCodex.loggedIn);
          }
          return true;
        }
        return true;
      }

      if (!hasEnabledDbProviders && !hasAnyExplicitBindings) {
        if (this.resolveEnvFallbackTarget(slot)) {
          return true;
        }
        if (this.enableCliAutoDetect && cachedHarnesses) {
          const eligibleCached = cachedHarnesses.filter((h) =>
            this.isCliHarnessAutoRouteEligible(h, cachedAgy, cachedCodex),
          );
          return Boolean(
            selectPreferredReadyHarness(
              eligibleCached,
              this.envSource.FIELDNOTES_CLI_HARNESS,
            ),
          );
        }
      }
      return false;
    };

    const fastConfigured = isCoreSlotFastConfigured('fast_extract');
    const deepConfigured = isCoreSlotFastConfigured('deep_reasoning');
    return {
      fastConfigured,
      deepConfigured,
      modelConfigured: fastConfigured && deepConfigured,
    };
  }

  async isSlotConfigured(slot: TaskModelSlot): Promise<boolean> {
    try {
      const target = await this.resolveSlotTarget(slot);
      return target !== null;
    } catch {
      return false;
    }
  }

  async getCodexCliStatus(): Promise<CodexCliStatus> {
    return this.singleFlight('codex-status', () =>
      getCodexCliStatus({
        codexPath: this.codexPath,
        scratchDir: this.scratchDir,
        env: this.envSource as NodeJS.ProcessEnv,
      }),
    );
  }

  async getAntigravityAcpStatus(): Promise<AntigravityAcpStatus> {
    return this.singleFlight('agy-status', () =>
      getAntigravityAcpStatus({
        agyPath: this.agyPath,
        scratchDir: this.scratchDir,
        env: this.envSource as NodeJS.ProcessEnv,
      }),
    );
  }

  async getCliHarnessesStatus(opts?: { refresh?: boolean }): Promise<CliHarnessStatus[]> {
    const snapshot = await this.getCliHarnessesStatusSnapshot(opts);
    return snapshot.harnesses;
  }

  /**
   * hq#18 R3 P1-2: like `getCliHarnessesStatus` but ALSO reports the REAL sampling
   * moment (`checkedAtMs`) of the returned list. A list served from the 15s model
   * probe cache may already be older than the 10s host-CLI-vision TTL; consumers
   * (e.g. `GET /api/parsers/status`) must gate on that timestamp instead of
   * re-validating an old list as a fresh probe round.
   */
  async getCliHarnessesStatusSnapshot(opts?: {
    refresh?: boolean;
  }): Promise<{ harnesses: CliHarnessStatus[]; checkedAtMs: number }> {
    if (!opts?.refresh && this.cachedProbeState) {
      const age = Date.now() - this.cachedProbeState.checkedAtMs;
      if (age <= ModelRouter.PROBE_CACHE_TTL_MS) {
        return {
          harnesses: this.cachedProbeState.cliHarnesses,
          checkedAtMs: this.cachedProbeState.checkedAtMs,
        };
      }
    }
    if (opts?.refresh) {
      // Forced refresh: never share a settled pre-refresh (lingering) harness result.
      this.discardSettledProbeFlights();
    }
    return this.singleFlight('cli-harnesses', async () => {
      // The sampling moment belongs to the flight itself: coalesced callers share it.
      const sampledAtMs = Date.now();
      // Share the (single-flighted) codex / agy probes instead of probing them again.
      const [codexStatus, agyStatus] = await Promise.all([
        this.getCodexCliStatus(),
        this.getAntigravityAcpStatus(),
      ]);
      const harnesses = await detectAllCliHarnesses({
        ...this.getCliOptions(),
        precomputedAgyStatus: agyStatus,
        precomputedCodexStatus: codexStatus,
      });
      return { harnesses, checkedAtMs: sampledAtMs };
    });
  }

  async getSlotProviderKind(slot: TaskModelSlot): Promise<ProviderKind | null> {
    const target = await this.resolveSlotTarget(slot);
    return target?.providerKind ?? null;
  }

  /**
   * hq#18: resolves the CLI harness currently selected in Sidekick
   * (`activeCliHarnessId`) using the SAME strict `deep_reasoning ->
   * fast_extract` rule as `getOnboardingStatus`, covering both auto-detected
   * and manually bound slots. Never calls `getParserStatus` (zero recursion)
   * and degrades to `null` on any error.
   */
  async resolveActiveCliHarnessId(): Promise<CliHarnessId | null> {
    return this.singleFlight('active-cli', () => this.resolveActiveCliHarnessIdOnce());
  }

  /** Multimodal slot metadata, identical to what the onboarding status uses for the plan. */
  async getMultimodalPlanContext(): Promise<MultimodalPlanContext> {
    return this.singleFlight('multimodal-plan', async () => {
      try {
        const target = await this.resolveSlotTarget('multimodal_ingest');
        return buildMultimodalPlanContext({
          configured: target !== null,
          providerLabel: target?.providerLabel ?? null,
          baseUrl: target?.baseUrl ?? null,
        });
      } catch {
        return buildMultimodalPlanContext({ configured: false });
      }
    });
  }

  private resolveMultimodalPlanForSlots(
    slot: TaskModelBindingDTO,
    providerMap: ReadonlyMap<string, { baseUrl: string | null }>,
  ): MultimodalPlanContext {
    // hq#18 R3 P2-1: resolve the REAL endpoint of the multimodal slot - including
    // `env:*` virtual fallback slots, whose URL only exists in the environment - so
    // `/api/models/status` and `/api/parsers/status` classify loopback vs remote
    // identically instead of disagreeing over a missing URL.
    let baseUrl: string | null | undefined;
    if (slot.providerId && !isVirtualProviderId(slot.providerId)) {
      baseUrl = providerMap.get(slot.providerId)?.baseUrl ?? null;
    } else if (slot.configured && slot.providerId?.startsWith('env:')) {
      baseUrl = this.resolveEnvFallbackTarget('multimodal_ingest')?.baseUrl ?? null;
    }
    return buildMultimodalPlanContext({
      configured: slot.configured,
      providerLabel: slot.providerLabel,
      baseUrl,
    });
  }

  /**
   * hq#18 R3 P2-1: public accessor for the shared multimodal plan resolution. Routes
   * (e.g. `GET /api/models/status`) call this with the response's own slot DTO so the
   * `plannedRoute` they enrich is derived from the slot's REAL endpoint (including
   * `env:*` virtual fallbacks) - the SAME metadata the router used to align its parser
   * snapshot - instead of a plan recomputed from a possibly missing provider URL.
   */
  async resolveMultimodalSlotPlan(
    slot: TaskModelBindingDTO,
    providers?: ReadonlyArray<{ id: string; baseUrl: string | null }>,
  ): Promise<MultimodalPlanContext> {
    const providerMap = new Map<string, { baseUrl: string | null }>(
      (providers ?? []).map((p) => [p.id, { baseUrl: p.baseUrl }]),
    );
    return this.resolveMultimodalPlanForSlots(slot, providerMap);
  }

  private async resolveActiveCliHarnessIdOnce(): Promise<CliHarnessId | null> {
    try {
      const deepKind = await this.getSlotProviderKind('deep_reasoning');
      if (deepKind && isCliProviderKind(deepKind)) {
        return harnessIdForProviderKind(deepKind);
      }
      const fastKind = await this.getSlotProviderKind('fast_extract');
      if (fastKind && isCliProviderKind(fastKind)) {
        return harnessIdForProviderKind(fastKind);
      }
      return null;
    } catch {
      return null;
    }
  }

  private async runLiveProbes(params: {
    cacheKey: string;
    savedLocalRow: typeof schema.providerProfiles.$inferSelect | undefined;
    savedLocalBaseUrl: string | null;
    savedLocalApiKey: string | null;
    savedLocalTimeoutSec: number;
    startEpoch?: number;
    startResetGen?: number;
    startLocalConfigVersion?: number | null;
    startLocalEnabled?: boolean | null;
    startLocalCredVersion?: number | null;
  }): Promise<ProbeStateSnapshot> {
    // hq#18 R3 P1-3: every probe round gets a strictly increasing sequence number;
    // only the newest committed round may own `cachedProbeState`.
    const probeSeq = ++this.probeRunSeq;
    const capturedEpoch = params.startEpoch ?? this.probeCacheEpoch;
    const {
      cacheKey,
      savedLocalRow,
      savedLocalBaseUrl,
      savedLocalApiKey,
      savedLocalTimeoutSec,
      startResetGen,
      startLocalConfigVersion,
      startLocalEnabled,
      startLocalCredVersion,
    } = params;
    const autoConfig = readLocalDeployAutoConfig(this.envSource);
    const checkedAt = new Date().toISOString();

    const [codexCli, antigravityAcp, localProbeResult] = await Promise.all([
      this.getCodexCliStatus(),
      this.getAntigravityAcpStatus(),
      (async (): Promise<ResolvedLocalDeployProbe> => {
        if (!this.enableCliAutoDetect && !savedLocalRow && !this.localFetchFn) {
          return {
            serviceName: autoConfig.serviceName ?? 'Kapitsa',
            baseUrl: DEFAULT_LOCAL_DEPLOY_BASE_URL,
            autoDetectedBaseUrl: autoConfig.baseUrl ?? DEFAULT_LOCAL_DEPLOY_BASE_URL,
            isCustomBaseUrl: false,
            defaultModel: autoConfig.defaultModel ?? null,
            autoDetectedModel: autoConfig.defaultModel,
            availableModels: autoConfig.configuredModels,
            reachable: false,
            healthy: false,
            probeKind: 'none',
            configSource: autoConfig.found ? 'pi_config' : 'kapitsa_default',
            statusText: `Kapitsa local service not probed (${DEFAULT_LOCAL_DEPLOY_BASE_URL}).`,
            checkedAt,
            probeState: 'offline',
            latencyMs: 0,
            error: null,
          };
        }
        try {
          return await resolveAndProbeLocalDeploy({
            env: this.envSource,
            overrideBaseUrl: savedLocalBaseUrl,
            overrideModel: savedLocalRow?.defaultModel ?? null,
            apiKey: savedLocalApiKey,
            timeoutMs: Math.min(savedLocalTimeoutSec * 1000, 1_500),
            fetchFn: createOriginSafeFetch(this.localFetchFn ?? globalThis.fetch),
          });
        } catch (err) {
          const msg = scrubSecretFromMessage(
            err instanceof Error ? err.message : String(err),
            savedLocalApiKey,
          );
          return {
            serviceName: autoConfig.serviceName ?? 'Kapitsa',
            baseUrl: savedLocalBaseUrl ?? DEFAULT_LOCAL_DEPLOY_BASE_URL,
            autoDetectedBaseUrl: autoConfig.baseUrl ?? DEFAULT_LOCAL_DEPLOY_BASE_URL,
            isCustomBaseUrl: Boolean(savedLocalBaseUrl),
            defaultModel: savedLocalRow?.defaultModel ?? autoConfig.defaultModel ?? null,
            autoDetectedModel: autoConfig.defaultModel,
            availableModels: autoConfig.configuredModels,
            reachable: false,
            healthy: false,
            probeKind: 'none',
            configSource: savedLocalBaseUrl ? 'override' : 'kapitsa_default',
            statusText: msg,
            checkedAt: new Date().toISOString(),
            probeState: /timed?\s*out/i.test(msg) ? 'timeout' : 'offline',
            latencyMs: 0,
            error: msg,
          };
        }
      })(),
    ]);

    const cliHarnesses = await detectAllCliHarnesses({
      ...this.getCliOptions({
        localBaseUrl: savedLocalBaseUrl,
        localApiKey: savedLocalApiKey,
        precomputedLocalDeploy: localProbeResult,
      }),
      precomputedAgyStatus: antigravityAcp,
      precomputedCodexStatus: codexCli,
    });

    const entry: ProbeStateSnapshot = {
      key: cacheKey,
      checkedAtMs: Date.now(),
      probeSeq,
      checkedAt: localProbeResult.checkedAt || checkedAt,
      codexCli,
      antigravityAcp,
      localProbe: localProbeResult,
      cliHarnesses,
    };

    let shouldCommitProbeCache = this.probeCacheEpoch === capturedEpoch;
    if (shouldCommitProbeCache) {
      const [currentResetGen, latestPiRows] = await Promise.all([
        this.readResetGeneration(),
        this.db
          .select()
          .from(schema.providerProfiles)
          .where(eq(schema.providerProfiles.kind, 'pi_cli')),
      ]);
      if (startResetGen !== undefined && currentResetGen !== startResetGen) {
        shouldCommitProbeCache = false;
      } else if (this.probeCacheEpoch !== capturedEpoch) {
        shouldCommitProbeCache = false;
      } else if (savedLocalRow) {
        const curLocal = latestPiRows.find((r) => r.id === savedLocalRow.id);
        const expectedConfigVersion =
          startLocalConfigVersion ?? this.resolveStoredConfigVersion(savedLocalRow);
        const expectedCredVersion =
          startLocalCredVersion ?? this.resolveStoredCredentialVersion(savedLocalRow);
        const expectedEnabled =
          startLocalEnabled !== undefined && startLocalEnabled !== null
            ? startLocalEnabled
            : Boolean(savedLocalRow.enabled);
        if (
          !curLocal ||
          curLocal.kind !== savedLocalRow.kind ||
          Boolean(curLocal.enabled) !== expectedEnabled ||
          normalizeEndpointUrl(curLocal.baseUrl) !==
            normalizeEndpointUrl(savedLocalBaseUrl) ||
          this.resolveStoredConfigVersion(curLocal) !== expectedConfigVersion ||
          this.resolveStoredCredentialVersion(curLocal) !== expectedCredVersion
        ) {
          shouldCommitProbeCache = false;
        }
      } else if (latestPiRows.length > 0) {
        shouldCommitProbeCache = false;
      }
    }

    if (shouldCommitProbeCache && probeSeq > this.latestCommittedProbeSeq) {
      // R3 P1-3: a late-finishing OLDER round (same config epoch) must never roll
      // the committed snapshot back to its outdated verdict.
      this.cachedProbeState = entry;
      this.latestCommittedProbeSeq = probeSeq;
      // R4 P1-2: retiring every settled shared probe (the `active-cli` linger
      // window included) with the new committed round guarantees that any read -
      // including `resolveActiveCliHarnessId()` and the FIRST PDF right after a
      // concurrent `models/status?refresh=1` + `parsers/status` race - resolves
      // against this round instead of a pre-commit verdict cached for 250ms.
      this.probeRoundGen += 1;
      this.discardSettledProbeFlights();
    } else if (
      probeSeq < this.latestCommittedProbeSeq &&
      this.cachedProbeState &&
      this.cachedProbeState.key === cacheKey &&
      (this.cachedProbeState.probeSeq ?? 0) >= probeSeq
    ) {
      // R4 P2-1: this round was superseded by a NEWER committed round for the
      // SAME configuration. Returning its own outdated snapshot would let a
      // late response mix old active slots / CLI verdicts with the new round's
      // vision list inside ONE HTTP body. Re-read the committed snapshot so
      // every field of THIS response comes from one consistent round.
      return this.cachedProbeState;
    }
    return entry;
  }

  private triggerBackgroundProbeRefresh(params: {
    cacheKey: string;
    savedLocalRow: typeof schema.providerProfiles.$inferSelect | undefined;
    savedLocalBaseUrl: string | null;
    savedLocalApiKey: string | null;
    savedLocalTimeoutSec: number;
    startEpoch?: number;
    startResetGen?: number;
    startLocalConfigVersion?: number | null;
    startLocalEnabled?: boolean | null;
    startLocalCredVersion?: number | null;
  }): void {
    const startEpoch = params.startEpoch ?? this.probeCacheEpoch;
    if (
      this.inflightProbeRefresh &&
      this.inflightProbeRefreshEpoch === startEpoch
    ) {
      return;
    }
    this.inflightProbeRefreshEpoch = startEpoch;
    const promise = this.runLiveProbes({ ...params, startEpoch })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        if (this.inflightProbeRefresh === promise) {
          this.inflightProbeRefresh = null;
        }
      });
    this.inflightProbeRefresh = promise;
  }

  /**
   * hq#18: returns the authoritative parser status snapshot for the given live inputs.
   * The snapshot cached on the probe state is reused while its recorded inputs (live
   * Sidekick CLI incl. `null`, multimodal slot state) are unchanged; otherwise it is
   * rebuilt from the SAME probe round's CLI statuses (no second CLI probe round) and
   * written back unless the probe cache was invalidated meanwhile (epoch fence). A
   * failing callback revokes the mismatched old snapshot (so a stale `ready` can never
   * outlive its inputs) and only keeps the diagnostic.
   */
  private async alignParserServiceSnapshot(
    probeState: ProbeStateSnapshot,
    inputs: ParserSnapshotInputs,
    version: { epoch: number; generation: number; reuseSameRoundHarnesses: boolean },
  ): Promise<{ parserService?: ParserServiceStatus; parserProbeError: string | null }> {
    const getParserStatus = this.getParserStatus;
    if (!getParserStatus) {
      return {
        ...(probeState.parserService ? { parserService: probeState.parserService } : {}),
        parserProbeError: probeState.parserProbeError ?? null,
      };
    }
    const recorded = probeState.parserInputs;
    if (
      recorded &&
      recorded.preferredCliHarnessId === inputs.preferredCliHarnessId &&
      recorded.multimodalConfigured === inputs.multimodalConfigured &&
      recorded.multimodalProviderLabel === inputs.multimodalProviderLabel &&
      recorded.multimodalIsRemote === inputs.multimodalIsRemote
    ) {
      return {
        ...(probeState.parserService ? { parserService: probeState.parserService } : {}),
        parserProbeError: probeState.parserProbeError ?? null,
      };
    }

    // The CLI list of this probe round may only be handed down while the configuration
    // version it belongs to is still current; an older list never feeds a newer cache.
    // R3 P1-3: within one configuration epoch the MONOTONIC probe sequence also has
    // to be the newest committed one - a late-finishing older round must not feed
    // its outdated harness list into the vision cache or the parser alignment.
    const sameRoundIsCurrent =
      version.reuseSameRoundHarnesses &&
      this.probeCacheEpoch === version.epoch &&
      (probeState.probeSeq ?? Number.MAX_SAFE_INTEGER) >= this.latestCommittedProbeSeq;
    const epoch = version.epoch;
    const coalesceKey = [
      epoch,
      probeState.probeSeq ?? 0,
      probeState.checkedAtMs,
      inputs.preferredCliHarnessId ?? '',
      inputs.multimodalConfigured ? 1 : 0,
      inputs.multimodalProviderLabel ?? '',
      inputs.multimodalIsRemote ? 1 : 0,
      sameRoundIsCurrent ? 1 : 0,
    ].join('|');
    const existing = this.inflightParserAlignments.get(coalesceKey);
    if (existing) return existing;

    const run = (async (): Promise<{
      parserService?: ParserServiceStatus;
      parserProbeError: string | null;
    }> => {
      let result: { parserService?: ParserServiceStatus; parserProbeError: string | null };
      try {
        const ps = await getParserStatus({
          preferredCliHarnessId: inputs.preferredCliHarnessId,
          multimodalConfigured: inputs.multimodalConfigured,
          multimodalProviderLabel: inputs.multimodalProviderLabel,
          multimodalIsRemote: inputs.multimodalIsRemote,
          ...(sameRoundIsCurrent
            ? {
                precomputedCliHarnesses: probeState.cliHarnesses,
                precomputedGeneration: version.generation,
                // R3 P1-2: the REAL sampling moment of this list - the vision cache
                // lifetime always counts from it, never from the consuming `now`.
                precomputedCliHarnessesCheckedAtMs: probeState.checkedAtMs,
              }
            : {}),
        });
        result = { parserService: ps, parserProbeError: ps.probeError ?? null };
      } catch (err) {
        result = {
          parserProbeError: scrubSecretFromMessage(
            err instanceof Error ? err.message : String(err),
          ),
        };
      }
      if (this.probeCacheEpoch === epoch && this.cachedProbeState === probeState) {
        const { parserService: _oldParser, parserProbeError: _oldError, ...rest } = probeState;
        this.cachedProbeState = {
          ...rest,
          ...(result.parserService ? { parserService: result.parserService } : {}),
          parserProbeError: result.parserProbeError,
          parserInputs: inputs,
        };
      }
      return result;
    })().finally(() => {
      if (this.inflightParserAlignments.get(coalesceKey) === run) {
        this.inflightParserAlignments.delete(coalesceKey);
      }
    });
    this.inflightParserAlignments.set(coalesceKey, run);
    return run;
  }

  async getOnboardingStatus(
    opts?: {
      refresh?: boolean;
      probeMode?: 'stale-snapshot';
      carryProbeState?: ProbeStateSnapshot | null;
    },
    attempt = 0,
  ): Promise<ModelOnboardingStatus> {
    // A forced refresh must probe EVERYTHING afresh: drop all settled shared probe
    // results (their lingering window included) so no verdict computed before the
    // refresh - e.g. an offline `codex-status` or a stale `active-cli` harness
    // resolution - can leak into this probe round or into consumers that run right
    // after it (`resolveActiveCliHarnessId`, `GET /api/parsers/status`). In-flight
    // probes stay shared so concurrent refreshes still coalesce.
    if (opts?.refresh) {
      this.discardSettledProbeFlights();
    }
    const startEpoch = this.probeCacheEpoch;
    const startHostGeneration = getHostCliVisionCacheGeneration();
    const [providerRows, bindingRows, slotModes, startResetGen] = await Promise.all([
      this.db
        .select()
        .from(schema.providerProfiles)
        .orderBy(
          asc(schema.providerProfiles.createdAt),
          asc(schema.providerProfiles.id),
        ),
      this.db.select().from(schema.taskModelBindings),
      this.readSlotModes(),
      this.readResetGeneration(),
    ]);

    // Silently hide legacy removed `gemini_cli` profiles on read without crashing
    const activeProviderRows = providerRows.filter(
      (row) => !isLegacyRemovedProviderKind(row.kind),
    );
    const savedLocalRow = activeProviderRows.find((row) => row.kind === 'pi_cli');
    const savedLocalExtra = parseExtraConfig(savedLocalRow?.extraConfigJson);
    const savedLocalTimeoutSec = normalizeLocalTimeoutSec(
      savedLocalExtra.timeoutSec,
      DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
    );
    const savedLocalBaseUrl = savedLocalRow?.baseUrl?.trim() || null;
    const savedLocalEnabled = savedLocalRow ? Boolean(savedLocalRow.enabled) : null;
    const savedLocalConfigVersion = savedLocalRow
      ? this.resolveStoredConfigVersion(savedLocalRow)
      : null;
    const savedLocalCredVersion = savedLocalRow
      ? this.resolveStoredCredentialVersion(savedLocalRow)
      : null;
    const savedLocalApiKey =
      savedLocalRow?.apiKeyEncrypted &&
      savedLocalBaseUrl &&
      canAttachStoredCredentials(savedLocalRow, 'pi_cli', savedLocalBaseUrl, 'saved')
        ? decryptSecret(savedLocalRow.apiKeyEncrypted, this.cryptoOptions)
        : null;

    const cacheKey = JSON.stringify([
      startResetGen,
      savedLocalRow?.id ?? null,
      savedLocalRow?.kind ?? null,
      savedLocalEnabled,
      normalizeEndpointUrl(savedLocalBaseUrl),
      savedLocalBaseUrl,
      savedLocalConfigVersion,
      savedLocalCredVersion,
      Boolean(savedLocalApiKey),
      savedLocalRow?.defaultModel ?? null,
      savedLocalTimeoutSec,
      Boolean(this.getParserStatus),
    ]);

    const probeParams = {
      cacheKey,
      savedLocalRow,
      savedLocalBaseUrl,
      savedLocalApiKey,
      savedLocalTimeoutSec,
      startEpoch,
      startResetGen,
      startLocalConfigVersion: savedLocalConfigVersion,
      startLocalEnabled: savedLocalEnabled,
      startLocalCredVersion: savedLocalCredVersion,
    };

    let probeState: ProbeStateSnapshot;
    let isStale = false;
    const cached = this.cachedProbeState;

    if (!opts?.refresh && cached && cached.key === cacheKey) {
      const ageMs = Date.now() - cached.checkedAtMs;
      probeState = cached;
      if (ageMs > ModelRouter.PROBE_CACHE_TTL_MS) {
        isStale = true;
        this.triggerBackgroundProbeRefresh(probeParams);
      }
    } else if (opts?.probeMode === 'stale-snapshot' && opts.carryProbeState) {
      // R3-06: retry budget exhausted while the configuration kept changing.
      // Never publish the stale probe's online verdict. The carried snapshot is
      // only a structural base: every availability field derived from the Local
      // Deploy probe (the probe itself AND the pi harness readiness that feeds
      // slot / conversation-engine `configured` and `lastTestOk`) is forced to
      // an explicit offline/expired state for the CURRENT persisted config.
      const carry = opts.carryProbeState;
      const expiredText =
        'Verification result discarded: configuration changed during probe; re-verification required.';
      probeState = {
        ...carry,
        cliHarnesses: carry.cliHarnesses.map((h) =>
          h.providerKind === 'pi_cli'
            ? {
                ...h,
                loggedIn: false,
                ready: false,
                baseUrl: savedLocalBaseUrl ?? h.baseUrl,
                availableModels: [],
                statusText: expiredText,
                probeError: null,
              }
            : h,
        ),
        localProbe: {
          ...carry.localProbe,
          baseUrl: savedLocalBaseUrl ?? carry.localProbe.baseUrl,
          isCustomBaseUrl: Boolean(savedLocalBaseUrl),
          defaultModel:
            savedLocalRow?.defaultModel ?? carry.localProbe.defaultModel ?? null,
          availableModels: [],
          reachable: false,
          healthy: false,
          probeKind: 'none',
          probeState: 'offline',
          latencyMs: 0,
          error: null,
          statusText: expiredText,
        },
      };
      isStale = true;
    } else {
      probeState = await this.runLiveProbes(probeParams);
      isStale = false;

      let drifted = this.probeCacheEpoch !== startEpoch;
      if (!drifted) {
        const [curResetGen, curPiRows] = await Promise.all([
          this.readResetGeneration(),
          this.db
            .select()
            .from(schema.providerProfiles)
            .where(eq(schema.providerProfiles.kind, 'pi_cli')),
        ]);
        if (curResetGen !== startResetGen) {
          drifted = true;
        } else if (savedLocalRow) {
          const curLocal = curPiRows.find((r) => r.id === savedLocalRow.id);
          if (
            !curLocal ||
            curLocal.kind !== savedLocalRow.kind ||
            Boolean(curLocal.enabled) !== Boolean(savedLocalEnabled) ||
            normalizeEndpointUrl(curLocal.baseUrl) !==
              normalizeEndpointUrl(savedLocalBaseUrl) ||
            this.resolveStoredConfigVersion(curLocal) !== savedLocalConfigVersion ||
            this.resolveStoredCredentialVersion(curLocal) !== savedLocalCredVersion
          ) {
            drifted = true;
          }
        } else if (curPiRows.length > 0) {
          drifted = true;
        }
      }
      if (drifted) {
        if (attempt < 3) {
          return this.getOnboardingStatus({ refresh: true }, attempt + 1);
        }
        // R3-06: retry limit reached - refuse to republish the stale probe
        // as online. Re-enter WITHOUT `refresh` and WITHOUT clearing caches so a
        // newer confirmed probe for the current config version (e.g. the
        // offline v5 result) is preferred; only when none exists is the DTO
        // rebuilt from the carried snapshot forced into an offline state.
        return this.getOnboardingStatus(
          {
            probeMode: 'stale-snapshot',
            carryProbeState: probeState,
          },
          attempt + 1,
        );
      }
    }

    const {
      codexCli,
      antigravityAcp,
      localProbe,
      cliHarnesses,
    } = probeState;

    const localDeploy: LocalDeployStatusDTO = {
      serviceName: localProbe.serviceName,
      baseUrl: localProbe.baseUrl ?? DEFAULT_LOCAL_DEPLOY_BASE_URL,
      autoDetectedBaseUrl: localProbe.autoDetectedBaseUrl,
      isCustomBaseUrl: Boolean(savedLocalBaseUrl) && localProbe.isCustomBaseUrl,
      hasApiKey: Boolean(savedLocalRow?.apiKeyEncrypted),
      maskedApiKey: savedLocalRow?.apiKeyHint ?? null,
      defaultModel: localProbe.defaultModel,
      autoDetectedModel: localProbe.autoDetectedModel,
      availableModels: localProbe.availableModels,
      reachable: localProbe.reachable,
      healthy: localProbe.healthy,
      probeKind: localProbe.probeKind,
      configSource: localProbe.configSource,
      timeoutSec: savedLocalTimeoutSec,
      statusText: localProbe.statusText,
      checkedAt: localProbe.checkedAt ?? probeState.checkedAt,
      stale: isStale,
      probeState: localProbe.probeState,
      latencyMs: localProbe.latencyMs,
      error: localProbe.error ?? null,
    };

    const eligibleHarnesses = cliHarnesses.filter((h) =>
      this.isCliHarnessAutoRouteEligible(h, antigravityAcp, codexCli),
    );
    const preferredReadyHarness = selectPreferredReadyHarness(
      eligibleHarnesses,
      this.envSource.FIELDNOTES_CLI_HARNESS,
    );
    const harnessByKind = new Map(cliHarnesses.map((h) => [h.providerKind, h]));

    const providerMap = new Map(activeProviderRows.map((p) => [p.id, p]));
    const rawProviderMap = new Map(providerRows.map((p) => [p.id, p]));
    const bindingMap = new Map(bindingRows.map((b) => [b.slot, b]));
    const envDetected = this.getEnvDetection();
    const hasEnabledDbProviders = activeProviderRows.some((p) => p.enabled);
    const hasAnyExplicitBindings = bindingRows.some((b) => {
      const p = rawProviderMap.get(b.providerId);
      return p && !isLegacyRemovedProviderKind(p.kind);
    });

    const slots = {} as Record<TaskModelSlot, TaskModelBindingDTO>;
    for (const slot of ALL_TASK_MODEL_SLOTS) {
      if (slotModes[slot] === 'disabled') {
        slots[slot] = {
          slot,
          providerId: null,
          providerKind: null,
          providerLabel: null,
          modelId: null,
          configured: false,
          bindingMode: 'disabled',
          isVirtualFallback: false,
        };
        continue;
      }

      const binding = bindingMap.get(slot);
      const rawBoundProvider = binding ? rawProviderMap.get(binding.providerId) : undefined;
      const isLegacyBinding = Boolean(
        rawBoundProvider && isLegacyRemovedProviderKind(rawBoundProvider.kind),
      );
      if (binding && !isLegacyBinding) {
        const provider = providerMap.get(binding.providerId);
        const isEligible = provider
          ? eligibleSlotsForProviderKind(provider.kind).includes(slot)
          : false;
        let hasRequiredCreds = true;
        if (provider?.kind === 'gemini_api') {
          hasRequiredCreds = Boolean(
            provider.apiKeyEncrypted ||
              (!provider.baseUrl?.trim() && this.getEnvGeminiApiKey()),
          );
        } else if (provider?.kind === 'vertex_adc') {
          hasRequiredCreds = this.hasValidVertexAuth(provider.extraConfigJson);
        } else if (provider?.kind === 'codex_cli') {
          hasRequiredCreds = codexCli.installed && codexCli.loggedIn;
        } else if (provider?.kind === 'antigravity_acp') {
          hasRequiredCreds =
            antigravityAcp.installed &&
            antigravityAcp.acpSupported &&
            antigravityAcp.loggedIn;
        } else if (provider && isCliProviderKind(provider.kind)) {
          const h = harnessByKind.get(provider.kind);
          hasRequiredCreds = Boolean(h && h.installed && h.loggedIn && h.ready);
        }

        const configured = Boolean(
          provider &&
            provider.enabled &&
            isEligible &&
            hasRequiredCreds &&
            binding.modelId.trim().length > 0,
        );

        slots[slot] = {
          slot,
          providerId: provider ? provider.id : null,
          providerKind: provider ? provider.kind : null,
          providerLabel: provider ? provider.label : null,
          modelId: binding.modelId.trim() || null,
          configured,
          bindingMode: 'explicit',
          isVirtualFallback: false,
        };
        continue;
      }

      if (!hasEnabledDbProviders && !hasAnyExplicitBindings) {
        const envTarget = this.resolveEnvFallbackTarget(slot);
        if (envTarget) {
          slots[slot] = {
            slot,
            providerId: envTarget.providerId,
            providerKind: envTarget.providerKind,
            providerLabel: envTarget.providerLabel,
            modelId: envTarget.modelId,
            configured: true,
            bindingMode: 'auto',
            isVirtualFallback: true,
          };
          continue;
        }

        if (
          this.enableCliAutoDetect &&
          preferredReadyHarness &&
          (slot === 'fast_extract' || slot === 'deep_reasoning')
        ) {
          slots[slot] = {
            slot,
            providerId: `cli:${preferredReadyHarness.id}`,
            providerKind: preferredReadyHarness.providerKind,
            providerLabel: preferredReadyHarness.displayName,
            modelId:
              preferredReadyHarness.id === 'pi'
                ? (preferredReadyHarness.availableModels?.[0] ?? 'default')
                : 'default',
            configured: true,
            bindingMode: 'auto',
            isVirtualFallback: true,
          };
          continue;
        }
      }

      if (slot === 'embedding' && this.enableLocalEmbeddingFallback) {
        slots[slot] = {
          slot,
          providerId: 'local:deterministic',
          providerKind: 'local_deterministic',
          providerLabel: 'Local Deterministic Hash (768-d)',
          modelId: LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID,
          configured: true,
          bindingMode: 'auto',
          isVirtualFallback: true,
        };
        continue;
      }

      slots[slot] = {
        slot,
        providerId: null,
        providerKind: null,
        providerLabel: null,
        modelId: null,
        configured: false,
        bindingMode: 'auto',
        isVirtualFallback: false,
      };
    }

    let activeCliHarnessId: CliHarnessId | null = null;
    if (
      slots.deep_reasoning.configured &&
      slots.deep_reasoning.providerKind &&
      isCliProviderKind(slots.deep_reasoning.providerKind)
    ) {
      activeCliHarnessId = harnessIdForProviderKind(slots.deep_reasoning.providerKind);
    } else if (
      slots.fast_extract.configured &&
      slots.fast_extract.providerKind &&
      isCliProviderKind(slots.fast_extract.providerKind)
    ) {
      activeCliHarnessId = harnessIdForProviderKind(slots.fast_extract.providerKind);
    }

    const configured = slots.fast_extract.configured && slots.deep_reasoning.configured;
    const allSlotsConfigured = ALL_TASK_MODEL_SLOTS.every((s) => slots[s].configured);

    // W2-07 + F05: Active Conversation Engine (strictly deep_reasoning -> fast_extract)
    const convSourceSlot: 'deep_reasoning' | 'fast_extract' | null =
      slots.deep_reasoning.configured
        ? 'deep_reasoning'
        : slots.fast_extract.configured
          ? 'fast_extract'
          : null;
    let activeConversationEngine: ActiveConversationEngineDTO;
    if (convSourceSlot) {
      const convBinding = slots[convSourceSlot];
      const savedRow =
        convBinding.providerId && !isVirtualProviderId(convBinding.providerId)
          ? providerMap.get(convBinding.providerId)
          : undefined;
      const harness =
        convBinding.providerKind && isCliProviderKind(convBinding.providerKind)
          ? harnessByKind.get(convBinding.providerKind)
          : undefined;
      const serviceLabel =
        convBinding.providerKind === 'pi_cli'
          ? localDeploy.serviceName
            ? `Local Deploy (${localDeploy.serviceName})`
            : convBinding.providerLabel || 'Local Deploy'
          : convBinding.providerLabel || convBinding.providerKind || 'AI Engine';

      let lastVerifiedAt: string | null = null;
      let lastTestOk: boolean | null = null;
      if (savedRow) {
        const savedExtra = parseExtraConfig(savedRow.extraConfigJson);
        const savedOrigin = normalizeOrigin(savedRow.baseUrl);
        const savedEndpoint = normalizeEndpointUrl(savedRow.baseUrl);
        const savedCredVer = this.resolveStoredCredentialVersion(savedRow);
        const originScoped =
          isOriginScopedProviderKind(savedRow.kind, savedRow.baseUrl, savedExtra) ||
          (savedRow.kind === 'gemini_api' && Boolean(savedRow.baseUrl?.trim()));
        const originOk =
          !originScoped ||
          (savedOrigin !== null &&
            savedExtra.verifiedOrigin === savedOrigin &&
            savedEndpoint !== null &&
            savedExtra.verifiedEndpoint === savedEndpoint);
        const kindOk = savedExtra.verifiedKind === savedRow.kind;
        const credVerOk = savedExtra.verifiedCredentialVersion === savedCredVer;
        const modelToken = convBinding.modelId?.trim() || null;
        const modelOk =
          !isExplicitModelToken(modelToken) ||
          (Array.isArray(savedExtra.verifiedModelsByCapability?.text)
            ? savedExtra.verifiedModelsByCapability.text.includes(modelToken!)
            : savedExtra.verifiedModel === modelToken ||
              (Array.isArray(savedExtra.verifiedModels) &&
                savedExtra.verifiedModels.includes(modelToken!)));
        const isCurrentVerified = Boolean(
          savedRow.lastTestOk === true &&
            savedRow.lastTestedAt &&
            originOk &&
            kindOk &&
            credVerOk &&
            modelOk,
        );

        if (isCurrentVerified) {
          lastTestOk = true;
          lastVerifiedAt = savedRow.lastTestedAt!.toISOString();
        } else if (
          savedRow.kind === 'pi_cli' &&
          savedRow.lastTestOk !== false &&
          normalizeLocalBaseUrl(savedRow.baseUrl) &&
          localProbe.healthy &&
          normalizeEndpointUrl(localProbe.baseUrl) === savedEndpoint
        ) {
          lastTestOk = true;
          lastVerifiedAt = localDeploy.checkedAt ?? probeState.checkedAt ?? null;
        } else {
          const isCurrentFailed =
            savedRow.lastTestOk === false &&
            (!savedExtra.lastTestOrigin ||
              !originScoped ||
              savedExtra.lastTestOrigin === savedOrigin) &&
            (!savedExtra.lastTestEndpoint ||
              !originScoped ||
              savedExtra.lastTestEndpoint === savedEndpoint) &&
            (savedExtra.lastTestCredentialVersion === undefined ||
              savedExtra.lastTestCredentialVersion === savedCredVer);
          lastTestOk = isCurrentFailed ? false : null;
          lastVerifiedAt = null;
        }
      } else if (harness) {
        const harnessReady = this.isCliHarnessAutoRouteEligible(
          harness,
          antigravityAcp,
          codexCli,
        );
        lastTestOk = harnessReady ? true : null;
        lastVerifiedAt = harnessReady
          ? (harness.checkedAt ?? probeState.checkedAt ?? null)
          : null;
      }

      activeConversationEngine = {
        configured: true,
        sourceSlot: convSourceSlot,
        providerId: convBinding.providerId,
        providerKind: convBinding.providerKind,
        serviceLabel,
        modelId: convBinding.modelId,
        lastVerifiedAt,
        lastTestOk,
        requestedModel: harness?.requestedModel ?? convBinding.modelId,
        effectiveModel: harness?.effectiveModel ?? convBinding.modelId,
        downgradeReason: harness?.downgradeReason ?? null,
      };
    } else {
      activeConversationEngine = {
        configured: false,
        sourceSlot: null,
        providerId: null,
        providerKind: null,
        serviceLabel: 'Not Configured',
        modelId: null,
        lastVerifiedAt: null,
        lastTestOk: null,
      };
    }

    // W2-07: Embedding Status (external vs builtin_keyword_hash with fallbackReason)
    const embSlot = slots.embedding;
    let embeddingStatus: EmbeddingStatusDTO;
    if (
      embSlot.configured &&
      embSlot.providerKind &&
      embSlot.providerKind !== 'local_deterministic' &&
      embSlot.providerId !== 'local:deterministic'
    ) {
      embeddingStatus = {
        mode: 'external',
        providerId: embSlot.providerId,
        providerLabel: embSlot.providerLabel ?? embSlot.providerKind,
        modelId: embSlot.modelId ?? 'text-embedding-3-small',
        spaceId: embSlot.modelId ?? 'external-embedding',
        dimensions: EMBEDDING_DIMENSIONS,
        fallbackReason: null,
      };
    } else {
      const explicitEmbBinding = bindingMap.get('embedding');
      const fallbackReason = explicitEmbBinding
        ? 'Bound external embedding provider is disabled or missing credentials; using built-in offline keyword hash similarity (768-d).'
        : 'No external embedding model bound; using built-in offline keyword hash similarity (768-d).';
      embeddingStatus = {
        mode: 'builtin_keyword_hash',
        providerId: this.enableLocalEmbeddingFallback ? 'local:deterministic' : null,
        providerLabel: 'Built-in Local Hash Embedding',
        modelId: LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID,
        spaceId: LOCAL_DETERMINISTIC_EMBEDDING_SPACE_ID,
        dimensions: EMBEDDING_DIMENSIONS,
        fallbackReason,
      };
    }

    // hq#18 R3 P2-1: ONE multimodal plan metadata for this response - resolved with the
    // REAL endpoint of the slot (including `env:*` virtual fallbacks) and shared by the
    // parser alignment and the planned-route enrichment, so `/api/models/status` and
    // `/api/parsers/status` can never disagree. It stays INTERNAL to the router (never
    // leaks into the public DTO); routes re-resolve it via `resolveMultimodalSlotPlan`.
    const multimodalPlan = this.resolveMultimodalPlanForSlots(
      slots.multimodal_ingest,
      providerMap,
    );

    // hq#18: the parser snapshot is derived from THIS response's live CLI + slots (active
    // CLI first, then the parser status from that preference) so both always agree.
    let parserService: ParserServiceStatus | undefined;
    let parserProbeError: string | null | undefined;
    if (opts?.probeMode === 'stale-snapshot') {
      parserService = probeState.parserService;
      parserProbeError = probeState.parserProbeError;
    } else {
      const aligned = await this.alignParserServiceSnapshot(
        probeState,
        {
          preferredCliHarnessId: activeCliHarnessId,
          multimodalConfigured: multimodalPlan.configured,
          multimodalProviderLabel: multimodalPlan.providerLabel,
          multimodalIsRemote: multimodalPlan.isRemote,
        },
        {
          epoch: startEpoch,
          generation: startHostGeneration,
          reuseSameRoundHarnesses: !isStale,
        },
      );
      // The configuration may have changed while the parser status was probed: never
      // return a snapshot derived for the old version. Re-read (bounded) instead.
      if (this.probeCacheEpoch !== startEpoch) {
        if (attempt < 3) {
          return this.getOnboardingStatus({ refresh: false }, attempt + 1);
        }
        aligned.parserService = undefined;
        aligned.parserProbeError =
          'Parser status discarded: configuration changed during probe; re-read required.';
      } else if (
        // hq#18 R5 P2: this round was committed BY ITSELF (probeSeq=n) but a NEWER
        // round B (probeSeq>n) committed for the SAME configuration while this
        // response was still assembling - typically during the async DB re-check or
        // the parser-alignment suspension above. Returning this round's OWN model /
        // CLI fields glued onto B's parser verdict with `stale:false` would mix two
        // rounds inside ONE HTTP body. Rebuild the WHOLE response from the newest
        // committed snapshot (same bounded retry budget as the cross-config guard).
        // NOTE: only the probe-sequence fence decides this - a differing
        // `selectedHarness` vs `activeCliHarnessId` is a legitimate hard pin /
        // soft fallback and must NOT be treated as a superseded round.
        this.cachedProbeState &&
        this.cachedProbeState.key === cacheKey &&
        (probeState.probeSeq ?? 0) < (this.cachedProbeState.probeSeq ?? 0)
      ) {
        if (attempt < 3) {
          return this.getOnboardingStatus({ refresh: false }, attempt + 1);
        }
        // Retry budget exhausted under continuous supersession: never claim this
        // stitched response is fresh.
        isStale = true;
      }
      parserService = aligned.parserService;
      parserProbeError = aligned.parserProbeError;
    }

    // W2-07: Enrich parserService.plannedRoute with multimodal_ingest slot state when unified status is present
    if (
      parserService &&
      (parserService.channels !== undefined || parserService.plannedRoute !== undefined)
    ) {
      parserService = {
        ...parserService,
        plannedRoute: computePlannedParserRoute(parserService, multimodalPlan),
      };
    }

    // W2-04: Never swallow probe errors — surface them in probeDiagnostics
    const cliProbeErrors: Partial<Record<CliHarnessId, string>> = {};
    for (const h of cliHarnesses) {
      if (h.probeError && h.probeError.trim().length > 0) {
        cliProbeErrors[h.id] = h.probeError.trim();
      }
    }
    const hasCliProbeErrors = Object.keys(cliProbeErrors).length > 0;
    const probeDiagnostics: ModelProbeDiagnosticsDTO = {
      checkedAt: probeState.checkedAt,
      stale: isStale,
      localDeployError: localDeploy.error ?? null,
      ...(hasCliProbeErrors ? { cliProbeErrors } : {}),
      parserProbeError: parserProbeError ?? parserService?.probeError ?? null,
    };

    return {
      configured,
      allSlotsConfigured,
      slots,
      providers: activeProviderRows.map((row) => this.toProviderProfileDTO(row)),
      codexCli,
      antigravityAcp,
      cliHarnesses,
      localDeploy,
      activeCliHarnessId,
      ...(parserService ? { parserService } : {}),
      localEmbeddingFallback: {
        enabled: this.enableLocalEmbeddingFallback,
        modelId: LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID,
        dimensions: EMBEDDING_DIMENSIONS,
        spaceId: LOCAL_DETERMINISTIC_EMBEDDING_SPACE_ID,
      },
      envDetected,
      complianceNotice: buildGoogleComplianceNotice(),
      activeConversationEngine,
      embeddingStatus,
      probeDiagnostics,
    };
  }

  private async verifyCliProviderReadyForBinding(
    kind: ProviderKind,
    baseUrl: string | null,
    label: string,
  ): Promise<void> {
    if (!isCliProviderKind(kind)) return;
    // `pi_cli` with an HTTP Local Deploy Base URL routes via HTTP OpenAI-compatible adapter (no binary needed)
    if (kind === 'pi_cli' && normalizeLocalBaseUrl(baseUrl)) {
      return;
    }
    const harnessId = harnessIdForProviderKind(kind);
    const status = await detectCliHarness(harnessId, this.getCliOptions({ localBaseUrl: baseUrl }));
    if (!status.installed || !status.loggedIn || !status.ready) {
      throw new InvalidSlotBindingError(
        `Cannot bind slots to "${label}" (${kind}): ${status.statusText} Sign in first or save as draft (saveAsDraft: true).`,
        400,
        'CLI_NOT_READY',
      );
    }
  }

  async clearProviderCredential(providerId: string): Promise<ModelOnboardingStatus> {
    const cleanId = providerId.trim();
    if (!cleanId) {
      throw new InvalidSlotBindingError('Provider ID is required.', 400);
    }

    await this.withDbWriteLock(async () => {
      await this.ensureRouterMetaTable();
      this.healthDbMutationsInFlight += 1;
      try {
        await this.db.transaction(async (tx) => {
          await this.lockResetGenerationInTx(tx);
          await tx.execute(
            sql`SELECT id FROM provider_profiles WHERE id = ${cleanId} FOR UPDATE`,
          );
          const rows = await tx
            .select()
            .from(schema.providerProfiles)
            .where(eq(schema.providerProfiles.id, cleanId));
          const existing = rows[0];
          if (!existing) {
            throw new InvalidSlotBindingError(
              `Provider profile "${cleanId}" does not exist.`,
              404,
              'PROVIDER_NOT_FOUND',
            );
          }

          const nextExtra = parseExtraConfig(existing.extraConfigJson);
          const prevConfigVer = this.resolveStoredConfigVersion(existing);
          const prevCredVer = this.resolveStoredCredentialVersion(existing);
          nextExtra.credentialOrigin = null;
          nextExtra.credentialKind = null;
          delete nextExtra.headers;
          delete nextExtra.authHeadersOrigin;
          delete nextExtra.authHeadersKind;
          delete nextExtra.authHeadersCredentialVersion;
          delete nextExtra.credentialsJsonEncrypted;
          nextExtra.configVersion = prevConfigVer + 1;
          nextExtra.credentialVersion = prevCredVer + 1;
          nextExtra.verifiedOrigin = null;
          nextExtra.verifiedEndpoint = null;
          nextExtra.verifiedKind = null;
          delete nextExtra.verifiedCredentialVersion;
          nextExtra.verifiedModel = null;
          nextExtra.verifiedCapabilities = [];
          nextExtra.verifiedModels = [];
          delete nextExtra.verifiedModelsByCapability;
          nextExtra.lastTestError = null;
          nextExtra.lastTestDetail = null;
          nextExtra.lastTestErrorKind = null;
          nextExtra.lastTestOrigin = null;
          nextExtra.lastTestEndpoint = null;
          delete nextExtra.lastTestCredentialVersion;

          await tx
            .update(schema.providerProfiles)
            .set({
              apiKeyEncrypted: null,
              apiKeyHint: null,
              lastTestedAt: null,
              lastTestOk: null,
              extraConfigJson: nextExtra,
              updatedAt: new Date(),
            })
            .where(eq(schema.providerProfiles.id, cleanId));
        });
      } finally {
        this.healthDbMutationsInFlight = Math.max(0, this.healthDbMutationsInFlight - 1);
        await this.refreshHealthDbSnapshot();
      }
    });

    this.invalidateProbeCaches();
    return this.getOnboardingStatus();
  }

  private async findDedupCandidate(
    kind: ProviderKind,
    baseUrl: string | null | undefined,
    dbOrTx: Pick<AppDatabase, 'select'> = this.db,
  ): Promise<typeof schema.providerProfiles.$inferSelect | undefined> {
    const rows = await dbOrTx
      .select()
      .from(schema.providerProfiles)
      .orderBy(
        asc(schema.providerProfiles.createdAt),
        asc(schema.providerProfiles.id),
      );
    const active = rows.filter((r) => !isLegacyRemovedProviderKind(r.kind));

    const isSingletonKind =
      kind === 'codex_cli' ||
      kind === 'antigravity_acp' ||
      kind === 'claude_cli' ||
      kind === 'dsh_cli' ||
      kind === 'pi_cli' ||
      kind === 'vertex_adc' ||
      kind === 'local_deterministic';

    if (isSingletonKind) {
      return active.find((r) => r.kind === kind);
    }

    const targetOrigin = normalizeOrigin(baseUrl);
    return active.find(
      (r) => r.kind === kind && normalizeOrigin(r.baseUrl) === targetOrigin,
    );
  }

  async upsertProviderProfile(
    req: UpsertProviderRequest,
    opts?: { requireVerification?: boolean },
  ): Promise<ModelOnboardingStatus> {
    // 1. Snapshot reset generation & resolve existing profile BEFORE any slow upstream probes
    const initialResetGeneration = await this.readResetGeneration();
    let existing: typeof schema.providerProfiles.$inferSelect | undefined;
    if (req.id?.trim()) {
      const existingRows = await this.db
        .select()
        .from(schema.providerProfiles)
        .where(eq(schema.providerProfiles.id, req.id.trim()));
      existing = existingRows[0];
    } else if (!req.createNew) {
      existing = await this.findDedupCandidate(req.kind, req.baseUrl);
    }

    // 2. clearApiKeyOnly: true clears ONLY credential fields without persisting unsaved form edits
    if (req.clearApiKeyOnly) {
      if (!existing) {
        throw new InvalidSlotBindingError(
          'Cannot clear credential: provider profile does not exist.',
          404,
          'PROVIDER_NOT_FOUND',
        );
      }
      return this.clearProviderCredential(existing.id);
    }

    const cleanLabel = (req.label ?? '').trim();
    if (!cleanLabel) {
      throw new InvalidSlotBindingError('Provider profile label must not be empty.');
    }

    if (req.bindSlots && !req.saveAsDraft) {
      for (const [rawSlot, rawModel] of Object.entries(req.bindSlots)) {
        const slot = rawSlot as TaskModelSlot;
        if (!ALL_TASK_MODEL_SLOTS.includes(slot)) {
          throw new InvalidSlotBindingError(`Unknown task model slot "${rawSlot}".`);
        }
        if (typeof rawModel === 'string' && rawModel.trim().length > 0) {
          assertSlotCompatibleWithKind(slot, req.kind, cleanLabel);
        }
      }
    }

    const providerId =
      existing?.id ||
      req.id?.trim() ||
      `prov-${req.kind.replace(/_/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;

    const existedBefore = Boolean(existing);
    const initialConfigVersion = existing ? this.resolveStoredConfigVersion(existing) : 0;
    const initialCredentialVersion = existing
      ? this.resolveStoredCredentialVersion(existing)
      : 0;
    const [existingProfileBindings, initialSlotModes] = await Promise.all([
      existing
        ? this.db
            .select()
            .from(schema.taskModelBindings)
            .where(eq(schema.taskModelBindings.providerId, existing.id))
        : Promise.resolve([]),
      this.readSlotModes(),
    ]);
    const initialBindingsSig = canonicalProviderBindingsSignature(
      existingProfileBindings,
      initialSlotModes,
    );

    // R3-04: capture the instance identity of the row being saved so a
    // delete + recreate with the same ID cannot be silently overwritten.
    const initialInstanceToken = existing
      ? providerInstanceTokenOf(parseExtraConfig(existing.extraConfigJson))
      : null;
    const initialCreatedAtMs = existing ? existing.createdAt.getTime() : null;
    // R3-05: snapshot every slot's state before verification so concurrent
    // changes (especially disabled) to slots written by this save are caught
    // at commit time.
    const allSlotBindings = await this.db
      .select()
      .from(schema.taskModelBindings);
    const initialSlotState = slotStateSignature(initialSlotModes, allSlotBindings);
    const writtenSlots = new Set<TaskModelSlot>();
    if (req.bindSlots && !req.saveAsDraft) {
      for (const [rawSlot, rawModel] of Object.entries(req.bindSlots)) {
        if (
          ALL_TASK_MODEL_SLOTS.includes(rawSlot as TaskModelSlot) &&
          typeof rawModel === 'string' &&
          rawModel.trim().length > 0
        ) {
          writtenSlots.add(rawSlot as TaskModelSlot);
        }
      }
    }
    if (req.slotModes && !req.saveAsDraft) {
      for (const rawSlot of Object.keys(req.slotModes)) {
        if (ALL_TASK_MODEL_SLOTS.includes(rawSlot as TaskModelSlot)) {
          writtenSlots.add(rawSlot as TaskModelSlot);
        }
      }
    }

    const prevExtra = parseExtraConfig(existing?.extraConfigJson);
    const autoConfig = readLocalDeployAutoConfig(this.envSource);

    let baseUrl: string | null;
    if (req.baseUrl !== undefined) {
      baseUrl = req.baseUrl?.trim() || null;
    } else if (existing) {
      baseUrl = existing.baseUrl ?? null;
    } else if (req.kind === 'pi_cli') {
      const detectedBase =
        this.cachedProbeState?.localProbe.healthy && this.cachedProbeState.localProbe.baseUrl
          ? this.cachedProbeState.localProbe.baseUrl
          : autoConfig.baseUrl ?? null;
      baseUrl = detectedBase;
    } else {
      baseUrl = null;
    }

    let defaultModel: string | null;
    if (req.defaultModel !== undefined) {
      const trimmedReqModel = req.defaultModel?.trim() || null;
      if (
        req.kind === 'pi_cli' &&
        trimmedReqModel === 'default' &&
        existing?.defaultModel &&
        existing.defaultModel !== 'default'
      ) {
        defaultModel = existing.defaultModel;
      } else if (
        req.kind === 'pi_cli' &&
        (!trimmedReqModel || trimmedReqModel === 'default') &&
        !existing
      ) {
        defaultModel =
          this.cachedProbeState?.localProbe.defaultModel ||
          autoConfig.defaultModel ||
          trimmedReqModel;
      } else {
        defaultModel = trimmedReqModel;
      }
    } else {
      defaultModel = existing?.defaultModel ?? null;
    }

    const prevOrigin = existing ? normalizeOrigin(existing.baseUrl) : null;
    const prevCredOrigin = existing ? this.resolveStoredCredentialOrigin(existing) : null;
    const nextOrigin = normalizeOrigin(baseUrl);
    const prevEndpoint = existing ? normalizeEndpointUrl(existing.baseUrl) : null;
    const nextEndpoint = normalizeEndpointUrl(baseUrl);
    const kindChanged = Boolean(existing && existing.kind !== req.kind);
    const originChanged = Boolean(
      existing && (prevOrigin !== nextOrigin || (prevCredOrigin !== null && prevCredOrigin !== nextOrigin)),
    );
    const endpointChanged = Boolean(existing && prevEndpoint !== nextEndpoint);
    const isUrlBasedProvider =
      isOriginScopedProviderKind(req.kind, baseUrl, prevExtra) ||
      (req.kind === 'gemini_api' && Boolean(nextOrigin));

    const hasExplicitProfileId = Boolean(req.id?.trim() && existing);
    const existingHasStoredCreds = Boolean(
      existing &&
        (existing.apiKeyEncrypted ||
          prevExtra.credentialsJsonEncrypted ||
          hasAuthHeaders(prevExtra.headers)),
    );
    const canReuseStoredCreds = Boolean(
      existing &&
        existingHasStoredCreds &&
        !kindChanged &&
        !originChanged &&
        canAttachStoredCredentials(existing, req.kind, baseUrl, 'saved') &&
        this.areAuthHeadersBoundForTarget(existing, req.kind, baseUrl, 'saved'),
    );
    const authMode = resolveEffectiveAuthMode({
      authMode: req.authMode,
      apiKey: req.apiKey,
      extraConfig: req.extraConfig,
      hasExplicitProfileId,
      canReuseStoredCredentials: canReuseStoredCreds,
    });
    const hasNewApiKey =
      typeof req.apiKey === 'string' && req.apiKey.trim().length > 0;
    const requestedTimeoutSec =
      req.timeoutSec !== undefined
        ? req.timeoutSec
        : req.extraConfig?.timeoutSec !== undefined
          ? req.extraConfig.timeoutSec
          : undefined;
    const resolvedTimeoutSec =
      requestedTimeoutSec !== undefined
        ? normalizeLocalTimeoutSec(requestedTimeoutSec)
        : prevExtra.timeoutSec !== undefined
          ? normalizeLocalTimeoutSec(prevExtra.timeoutSec)
          : req.kind === 'pi_cli'
            ? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC
            : undefined;

    const reqInlineHeaders =
      req.extraConfig?.headers !== undefined
        ? cleanHeaderRecord(req.extraConfig.headers)
        : undefined;

    // F08 & R2-04: When updating an ALREADY verified/active/bound provider with saveAsDraft: true,
    // store edits separately inside extraConfigJson.unverifiedDraft without touching live profile or bindings.
    if (req.saveAsDraft && existing && existing.enabled) {
      const isActiveVerifiedOrBound =
        existing.lastTestOk === true || existingProfileBindings.length > 0;

      if (isActiveVerifiedOrBound) {
        let draftApiKeyEncrypted: string | null = null;
        let draftApiKeyHint: string | null = null;
        if (hasNewApiKey && authMode !== 'anonymous') {
          const trimmedKey = req.apiKey!.trim();
          if (!isRealEnvApiKey(trimmedKey)) {
            throw new InvalidSlotBindingError(
              `API key "${trimmedKey}" is a placeholder value. Provide a valid API key instead.`,
            );
          }
          draftApiKeyEncrypted = encryptSecret(trimmedKey, this.cryptoOptions);
          draftApiKeyHint = maskApiKey(trimmedKey);
        } else if (
          req.apiKey === null ||
          authMode === 'anonymous' ||
          authMode === 'replace' ||
          originChanged ||
          kindChanged
        ) {
          draftApiKeyEncrypted = null;
          draftApiKeyHint = null;
        } else {
          draftApiKeyEncrypted = existing.apiKeyEncrypted ?? null;
          draftApiKeyHint = existing.apiKeyHint ?? null;
        }

        let draftCredsEncrypted: string | undefined;
        let draftLastError: string | null = null;
        if (req.kind === 'vertex_adc') {
          if (req.extraConfig?.credentialsJson !== undefined) {
            const rawCreds = req.extraConfig.credentialsJson?.trim() ?? '';
            const validation = validateVertexCredentialsJson(rawCreds);
            if (!validation.ok) {
              draftLastError = validation.message;
            } else {
              draftCredsEncrypted = encryptSecret(rawCreds, this.cryptoOptions);
            }
          } else if (!kindChanged && prevExtra.credentialsJsonEncrypted) {
            draftCredsEncrypted = prevExtra.credentialsJsonEncrypted;
          }
        }

        let draftHeaders: Record<string, string> | undefined;
        if (req.extraConfig?.headers !== undefined) {
          draftHeaders =
            authMode === 'anonymous'
              ? stripAuthHeaders(reqInlineHeaders)
              : reqInlineHeaders;
        } else if (
          originChanged ||
          kindChanged ||
          authMode === 'anonymous' ||
          req.apiKey === null
        ) {
          draftHeaders = undefined;
        } else if (authMode === 'replace') {
          draftHeaders = stripAuthHeaders(prevExtra.headers);
        } else {
          draftHeaders = prevExtra.headers;
        }

        const draftProject =
          req.extraConfig?.project !== undefined
            ? req.extraConfig.project.trim() || undefined
            : prevExtra.project;
        const draftLocation =
          req.extraConfig?.location !== undefined
            ? req.extraConfig.location.trim() || undefined
            : prevExtra.location;

        const nextDraftVersion =
          Math.max(
            prevExtra.lastDraftVersion ?? 0,
            prevExtra.unverifiedDraft?.draftVersion ?? 0,
          ) + 1;
        const draftEntry: InternalProviderUnverifiedDraftStored = {
          draftId: crypto.randomUUID(),
          draftVersion: nextDraftVersion,
          kind: req.kind,
          label: cleanLabel,
          baseUrl,
          defaultModel,
          ...(resolvedTimeoutSec !== undefined ? { timeoutSec: resolvedTimeoutSec } : {}),
          ...(draftProject ? { project: draftProject } : {}),
          ...(draftLocation ? { location: draftLocation } : {}),
          apiKeyEncrypted: draftApiKeyEncrypted,
          apiKeyHint: draftApiKeyHint,
          ...(draftCredsEncrypted ? { credentialsJsonEncrypted: draftCredsEncrypted } : {}),
          ...(draftHeaders && Object.keys(draftHeaders).length > 0
            ? { headers: draftHeaders }
            : {}),
          lastTestError: draftLastError,
          savedAt: new Date().toISOString(),
        };

        await this.withDbWriteLock(async () => {
          await this.ensureRouterMetaTable();
          this.healthDbMutationsInFlight += 1;
          try {
            await this.db.transaction(async (tx) => {
              const curResetGen = await this.lockResetGenerationInTx(tx);
              if (curResetGen !== initialResetGeneration) {
                throw new InvalidSlotBindingError(
                  'Model configuration was reset while saving draft.',
                  409,
                  'STATE_CONFLICT',
                );
              }
              await tx.execute(
                sql`SELECT id FROM provider_profiles WHERE id = ${providerId} FOR UPDATE`,
              );
              const [fresh] = await tx
                .select()
                .from(schema.providerProfiles)
                .where(eq(schema.providerProfiles.id, providerId));
              if (!fresh) {
                throw new InvalidSlotBindingError(
                  `Provider profile "${providerId}" was deleted concurrently.`,
                  409,
                  'STATE_CONFLICT',
                );
              }
              if (
                this.resolveStoredConfigVersion(fresh) !== initialConfigVersion ||
                this.resolveStoredCredentialVersion(fresh) !== initialCredentialVersion
              ) {
                throw new InvalidSlotBindingError(
                  `Provider profile "${providerId}" was modified concurrently while saving draft.`,
                  409,
                  'STATE_CONFLICT',
                );
              }
              this.assertSameProviderInstance(
                fresh,
                initialInstanceToken,
                initialCreatedAtMs,
                `Provider profile "${providerId}" was deleted and recreated concurrently while saving draft.`,
                'STATE_CONFLICT',
              );
              const freshBindings = await tx
                .select()
                .from(schema.taskModelBindings)
                .where(eq(schema.taskModelBindings.providerId, providerId));
              const freshSlotModes = await this.readSlotModes(tx);
              if (
                canonicalProviderBindingsSignature(freshBindings, freshSlotModes) !==
                initialBindingsSig
              ) {
                throw new InvalidSlotBindingError(
                  `Slot bindings for provider "${providerId}" changed concurrently while saving draft.`,
                  409,
                  'STATE_CONFLICT',
                );
              }

              const freshExtra = parseExtraConfig(fresh.extraConfigJson);
              const committedDraftVersion =
                Math.max(
                  freshExtra.lastDraftVersion ?? 0,
                  freshExtra.unverifiedDraft?.draftVersion ?? 0,
                ) + 1;
              freshExtra.configVersion = this.resolveStoredConfigVersion(fresh) + 1;
              freshExtra.lastDraftVersion = committedDraftVersion;
              freshExtra.unverifiedDraft = {
                ...draftEntry,
                draftVersion: committedDraftVersion,
              };
              await tx
                .update(schema.providerProfiles)
                .set({
                  extraConfigJson: freshExtra,
                  updatedAt: new Date(),
                })
                .where(eq(schema.providerProfiles.id, providerId));
            });
          } finally {
            this.healthDbMutationsInFlight = Math.max(
              0,
              this.healthDbMutationsInFlight - 1,
            );
            await this.refreshHealthDbSnapshot();
          }
        });
        this.invalidateProbeCaches();
        return this.getOnboardingStatus();
      }
    }

    // W2-03 B09: Vertex ADC credentialsJson validation BEFORE saving/binding slots
    let vertexValidationFailedMsg: string | null = null;
    let validCredentialsToEncrypt: string | null = null;
    if (req.kind === 'vertex_adc') {
      if (req.extraConfig?.credentialsJson !== undefined) {
        const rawCreds = req.extraConfig.credentialsJson?.trim() ?? '';
        const validation = validateVertexCredentialsJson(rawCreds);
        if (!validation.ok) {
          if (req.saveAsDraft) {
            vertexValidationFailedMsg = validation.message;
          } else {
            throw new InvalidSlotBindingError(
              validation.message,
              400,
              'INVALID_CREDENTIALS_JSON',
            );
          }
        } else {
          validCredentialsToEncrypt = rawCreds;
        }
      } else if (
        !req.saveAsDraft &&
        req.bindSlots &&
        Object.values(req.bindSlots).some((v) => typeof v === 'string' && v.trim().length > 0) &&
        prevExtra.credentialsJsonEncrypted &&
        !kindChanged
      ) {
        const existingCreds = decryptSecret(
          prevExtra.credentialsJsonEncrypted,
          this.cryptoOptions,
        );
        const validation = validateVertexCredentialsJson(existingCreds);
        if (!validation.ok) {
          throw new InvalidSlotBindingError(
            validation.message,
            400,
            'INVALID_CREDENTIALS_JSON',
          );
        }
      }
    }

    const allowedSlots = eligibleSlotsForProviderKind(req.kind);
    const disallowedSlots = ALL_TASK_MODEL_SLOTS.filter((s) => !allowedSlots.includes(s));

    const effectiveEnabled = req.saveAsDraft
      ? false
      : req.enabled !== undefined
        ? Boolean(req.enabled)
        : (existing ? Boolean(existing.enabled) : true);

    const effectiveBindingMap = new Map<TaskModelSlot, string>();
    if (!req.saveAsDraft) {
      for (const b of existingProfileBindings) {
        if (
          !disallowedSlots.includes(b.slot) &&
          req.slotModes?.[b.slot] !== 'disabled' &&
          req.slotModes?.[b.slot] !== 'auto' &&
          b.modelId.trim().length > 0
        ) {
          effectiveBindingMap.set(b.slot, b.modelId.trim());
        }
      }
      if (req.bindSlots) {
        for (const [rawSlot, rawModel] of Object.entries(req.bindSlots)) {
          const slot = rawSlot as TaskModelSlot;
          const cleanModel = typeof rawModel === 'string' ? rawModel.trim() : '';
          if (!cleanModel) continue;
          if (
            !disallowedSlots.includes(slot) &&
            req.slotModes?.[slot] !== 'disabled' &&
            req.slotModes?.[slot] !== 'auto'
          ) {
            effectiveBindingMap.set(slot, cleanModel);
          }
        }
      }
    }
    const effectiveBindings = Array.from(effectiveBindingMap.entries()).map(
      ([slot, modelId]) => ({ slot, modelId }),
    );

    if (!req.saveAsDraft && effectiveBindings.length > 0) {
      await this.verifyCliProviderReadyForBinding(req.kind, baseUrl, cleanLabel);
    }

    // W2-01 & F01/F02 & R2-01: Origin/kind-scoped credential & header isolation
    let apiKeyEncrypted = existing && !kindChanged ? (existing.apiKeyEncrypted ?? null) : null;
    let apiKeyHint = existing && !kindChanged ? (existing.apiKeyHint ?? null) : null;
    let apiKeyChanged = Boolean(kindChanged && existing?.apiKeyEncrypted);
    let candidatePlainApiKey: string | null = null;

    if (hasNewApiKey && authMode !== 'anonymous') {
      const trimmedKey = req.apiKey!.trim();
      if (!isRealEnvApiKey(trimmedKey)) {
        throw new InvalidSlotBindingError(
          `API key "${trimmedKey}" is a placeholder value. Provide a valid API key instead.`,
        );
      }
      candidatePlainApiKey = trimmedKey;
      let prevPlainKey: string | null = null;
      if (existing?.apiKeyEncrypted) {
        try {
          prevPlainKey = decryptSecret(existing.apiKeyEncrypted, this.cryptoOptions);
        } catch {
          prevPlainKey = null;
        }
      }
      if (prevPlainKey !== trimmedKey) {
        apiKeyChanged = true;
      }
      apiKeyEncrypted = encryptSecret(trimmedKey, this.cryptoOptions);
      apiKeyHint = maskApiKey(trimmedKey);
    } else if (
      req.apiKey === null ||
      authMode === 'anonymous' ||
      authMode === 'replace' ||
      originChanged ||
      kindChanged
    ) {
      if (existing?.apiKeyEncrypted) {
        apiKeyChanged = true;
      }
      apiKeyEncrypted = null;
      apiKeyHint = null;
      candidatePlainApiKey = null;
    } else if (apiKeyEncrypted) {
      try {
        candidatePlainApiKey = decryptSecret(apiKeyEncrypted, this.cryptoOptions);
      } catch {
        candidatePlainApiKey = null;
      }
    }

    // R2-01: Drop ALL stored headers on anonymous, originChanged, kindChanged, or req.apiKey === null
    let nextHeaders: Record<string, string> | undefined;
    if (req.extraConfig?.headers !== undefined) {
      nextHeaders =
        authMode === 'anonymous'
          ? stripAuthHeaders(reqInlineHeaders)
          : reqInlineHeaders;
    } else if (
      originChanged ||
      kindChanged ||
      authMode === 'anonymous' ||
      req.apiKey === null
    ) {
      nextHeaders = undefined;
    } else if (authMode === 'replace') {
      nextHeaders = stripAuthHeaders(prevExtra.headers);
    } else {
      nextHeaders = prevExtra.headers;
    }
    const authHeadersChanged =
      canonicalAuthHeadersSignature(prevExtra.headers) !==
      canonicalAuthHeadersSignature(nextHeaders);
    const headersChanged =
      canonicalHeadersSignature(prevExtra.headers) !==
      canonicalHeadersSignature(nextHeaders);

    let candidateCredentialsJson: string | undefined;
    let credJsonChanged = false;
    let nextCredentialsJsonEncrypted: string | undefined =
      !kindChanged ? prevExtra.credentialsJsonEncrypted : undefined;
    if (kindChanged && prevExtra.credentialsJsonEncrypted) {
      credJsonChanged = true;
    }
    if (validCredentialsToEncrypt) {
      candidateCredentialsJson = validCredentialsToEncrypt;
      let prevPlainCredJson: string | null = null;
      if (prevExtra.credentialsJsonEncrypted) {
        try {
          prevPlainCredJson = decryptSecret(
            prevExtra.credentialsJsonEncrypted,
            this.cryptoOptions,
          );
        } catch {
          prevPlainCredJson = null;
        }
      }
      if (prevPlainCredJson !== validCredentialsToEncrypt) {
        credJsonChanged = true;
      }
      nextCredentialsJsonEncrypted = encryptSecret(
        validCredentialsToEncrypt,
        this.cryptoOptions,
      );
    } else if (vertexValidationFailedMsg) {
      if (prevExtra.credentialsJsonEncrypted) {
        credJsonChanged = true;
      }
      nextCredentialsJsonEncrypted = undefined;
    } else if (nextCredentialsJsonEncrypted) {
      try {
        candidateCredentialsJson = decryptSecret(
          nextCredentialsJsonEncrypted,
          this.cryptoOptions,
        );
      } catch {
        candidateCredentialsJson = undefined;
      }
    }

    const prevConfigVer = existing ? this.resolveStoredConfigVersion(existing) : 0;
    const prevCredVer = existing ? this.resolveStoredCredentialVersion(existing) : 0;
    const hasAnyCandidateCred = Boolean(
      apiKeyEncrypted || nextCredentialsJsonEncrypted || hasAuthHeaders(nextHeaders),
    );
    const credentialChanged = existing
      ? originChanged ||
        kindChanged ||
        apiKeyChanged ||
        credJsonChanged ||
        authHeadersChanged ||
        headersChanged
      : false;
    const nextConfigVersion = existing ? prevConfigVer + 1 : 1;
    const nextCredentialVersion = existing
      ? credentialChanged
        ? prevCredVer + 1
        : prevCredVer
      : hasAnyCandidateCred || Boolean(nextHeaders && Object.keys(nextHeaders).length > 0)
        ? 1
        : 0;

    // Undefined-safe merge so `{ timeoutSec: undefined }` never wipes out saved extraConfig fields
    const nextExtra: InternalProviderExtraConfigJson = { ...prevExtra };
    delete nextExtra.unverifiedDraft;
    nextExtra.configVersion = nextConfigVersion;
    nextExtra.credentialVersion = nextCredentialVersion;

    if (req.extraConfig?.project !== undefined) {
      const p = req.extraConfig.project.trim();
      if (p) nextExtra.project = p;
      else delete nextExtra.project;
    }
    if (req.extraConfig?.location !== undefined) {
      const l = req.extraConfig.location.trim();
      if (l) nextExtra.location = l;
      else delete nextExtra.location;
    }
    if (nextHeaders && Object.keys(nextHeaders).length > 0) {
      nextExtra.headers = nextHeaders;
    } else {
      delete nextExtra.headers;
    }
    if (resolvedTimeoutSec !== undefined) {
      nextExtra.timeoutSec = resolvedTimeoutSec;
    }

    if (hasAnyCandidateCred) {
      nextExtra.credentialKind = req.kind;
      nextExtra.credentialOrigin = isUrlBasedProvider ? nextOrigin : null;
    } else {
      nextExtra.credentialKind = null;
      nextExtra.credentialOrigin = null;
    }

    if (hasAuthHeaders(nextHeaders)) {
      nextExtra.authHeadersOrigin = isUrlBasedProvider ? nextOrigin : null;
      nextExtra.authHeadersKind = req.kind;
      nextExtra.authHeadersCredentialVersion = nextCredentialVersion;
    } else {
      delete nextExtra.authHeadersOrigin;
      delete nextExtra.authHeadersKind;
      delete nextExtra.authHeadersCredentialVersion;
    }

    if (nextCredentialsJsonEncrypted) {
      nextExtra.credentialsJsonEncrypted = nextCredentialsJsonEncrypted;
    } else {
      delete nextExtra.credentialsJsonEncrypted;
    }
    if (vertexValidationFailedMsg) {
      nextExtra.lastTestError = vertexValidationFailedMsg;
    }

    const configUnchanged = Boolean(
      existing && !originChanged && !endpointChanged && !kindChanged && !credentialChanged,
    );
    let lastTestOkUpdate: boolean | null | undefined;
    let lastTestedAtUpdate: Date | null | undefined;
    if (vertexValidationFailedMsg) {
      lastTestOkUpdate = false;
      lastTestedAtUpdate = new Date();
    } else if (existing && !configUnchanged) {
      // Wipe prior verification whenever origin, endpoint, kind, or credentials change!
      nextExtra.verifiedOrigin = null;
      nextExtra.verifiedEndpoint = null;
      nextExtra.verifiedKind = null;
      delete nextExtra.verifiedCredentialVersion;
      nextExtra.verifiedModel = null;
      nextExtra.verifiedCapabilities = [];
      nextExtra.verifiedModels = [];
      delete nextExtra.verifiedModelsByCapability;
      nextExtra.lastTestError = null;
      nextExtra.lastTestDetail = null;
      nextExtra.lastTestErrorKind = null;
      nextExtra.lastTestOrigin = null;
      nextExtra.lastTestEndpoint = null;
      delete nextExtra.lastTestCredentialVersion;
      lastTestOkUpdate = null;
      lastTestedAtUpdate = null;
    }

    // F03: Vertex ADC auth guard
    if (
      !req.saveAsDraft &&
      req.kind === 'vertex_adc' &&
      (effectiveEnabled || effectiveBindings.length > 0)
    ) {
      if (!this.hasValidVertexAuth(nextExtra)) {
        throw new InvalidSlotBindingError(
          'Vertex AI ADC is not configured: provide valid credentialsJson or configure GOOGLE_CLOUD_PROJECT + Application Default Credentials.',
          400,
          'VERTEX_ADC_NOT_CONFIGURED',
        );
      }
    }

    // R2-02: Enforce verification based on effective post-save state whenever enabled or bound
    const needsActivationVerification =
      !req.saveAsDraft &&
      req.kind !== 'local_deterministic' &&
      (effectiveEnabled || effectiveBindings.length > 0);

    const verifiedProofOutcomes: Array<{
      res: TestProviderResponse;
      requestedModel: string | null;
    }> = [];
    if (needsActivationVerification) {
      const probeTargets = new Map<
        string,
        { slot: TaskModelSlot; capGroup: 'text' | 'embedding'; modelId: string | null }
      >();

      for (const b of effectiveBindings) {
        assertSlotCompatibleWithKind(b.slot, req.kind, cleanLabel);
        const capGroup: 'text' | 'embedding' =
          b.slot === 'embedding' ? 'embedding' : 'text';
        const key = `${capGroup}:${normalizeModelToken(b.modelId)}`;
        if (!probeTargets.has(key)) {
          probeTargets.set(key, { slot: b.slot, capGroup, modelId: b.modelId });
        }
      }

      if (effectiveBindings.length === 0) {
        const m = defaultModel || null;
        const capGroup: 'text' | 'embedding' =
          m && m.toLowerCase().includes('embed') ? 'embedding' : 'text';
        probeTargets.set(`${capGroup}:${normalizeModelToken(m)}`, {
          slot: capGroup === 'embedding' ? 'embedding' : 'fast_extract',
          capGroup,
          modelId: m,
        });
      } else if (
        defaultModel &&
        isExplicitModelToken(defaultModel) &&
        !effectiveBindings.some(
          (b) => normalizeModelToken(b.modelId) === normalizeModelToken(defaultModel),
        )
      ) {
        const capGroup: 'text' | 'embedding' =
          defaultModel.toLowerCase().includes('embed') ? 'embedding' : 'text';
        const targetSlot: TaskModelSlot =
          capGroup === 'embedding' ? 'embedding' : 'fast_extract';
        if (allowedSlots.includes(targetSlot)) {
          const key = `${capGroup}:${normalizeModelToken(defaultModel)}`;
          if (!probeTargets.has(key)) {
            probeTargets.set(key, {
              slot: targetSlot,
              capGroup,
              modelId: defaultModel,
            });
          }
        }
      }

      const probeApiKey =
        candidatePlainApiKey ??
        (req.kind === 'gemini_api' && !baseUrl ? this.getEnvGeminiApiKey() : null);
      const candCredFp = computeCredentialFingerprint({
        kind: req.kind,
        apiKey: probeApiKey,
        credentialsJson: candidateCredentialsJson ?? null,
        headers: nextHeaders,
      });

      if (configUnchanged && existing?.lastTestOk === false) {
        throw new InvalidSlotBindingError(
          `Cannot activate or bind "${cleanLabel}" (${req.kind}): last connection check failed. Run and pass a connectivity test first.`,
          400,
          'PROVIDER_VERIFICATION_FAILED',
        );
      }

      for (const target of probeTargets.values()) {
        const ledger = this.evaluateLedgerStatus({
          kind: req.kind,
          endpoint: nextEndpoint,
          credFingerprint: candCredFp,
          modelId: target.modelId,
          capGroup: target.capGroup,
        });
        if (ledger.failedEntry) {
          throw new InvalidSlotBindingError(
            `Cannot activate or bind "${cleanLabel}" (${req.kind}): ${ledger.failedEntry.message}`,
            400,
            'PROVIDER_VERIFICATION_FAILED',
          );
        }

        const hasDbProof = this.hasDbVerificationProof({
          row: existing,
          targetKind: req.kind,
          targetBaseUrl: baseUrl,
          targetCredVersion: nextCredentialVersion,
          modelId: target.modelId,
          capGroup: target.capGroup,
          configUnchanged,
        });

        if (hasDbProof) {
          continue;
        }
        if (ledger.passedEntry) {
          const entryCapGroup: 'text' | 'embedding' =
            ledger.passedEntry.capability === 'embedding' ? 'embedding' : 'text';
          if (entryCapGroup !== target.capGroup) {
            throw new InvalidSlotBindingError(
              `Cannot activate or bind "${cleanLabel}" (${req.kind}) model "${target.modelId ?? 'default'}" to slot "${target.slot}": model capability "${ledger.passedEntry.capability}" is incompatible with "${target.slot}".`,
              400,
              'PROVIDER_VERIFICATION_FAILED',
            );
          }
          verifiedProofOutcomes.push({
            requestedModel: target.modelId,
            res: {
              ok: true,
              latencyMs: 1,
              message: ledger.passedEntry.message,
              capability: ledger.passedEntry.capability,
              requestedModel: target.modelId,
              effectiveModel: ledger.passedEntry.effectiveModel ?? target.modelId,
              downgradeReason: ledger.passedEntry.downgradeReason,
            },
          });
          continue;
        }

        if (opts?.requireVerification) {
          const probeRes = await this.executeProviderProbe({
            kind: req.kind,
            baseUrl,
            apiKey: probeApiKey,
            authMode: probeApiKey || hasAuthHeaders(nextHeaders) ? 'replace' : 'anonymous',
            project: nextExtra.project,
            location: nextExtra.location,
            credentialsJson: candidateCredentialsJson,
            headers: nextHeaders,
            timeoutSec: resolvedTimeoutSec ?? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
            modelId: target.modelId,
            slot: target.slot,
            exactModelRequired: isExplicitModelToken(target.modelId),
          });
          if ((await this.readResetGeneration()) === initialResetGeneration) {
            this.recordTestLedgerResult({
              kind: req.kind,
              endpoint: nextEndpoint,
              credFingerprint: candCredFp,
              requestedModel: target.modelId,
              result: probeRes,
            });
          }
          if (!probeRes.ok) {
            throw new InvalidSlotBindingError(
              `Cannot activate or bind "${cleanLabel}" (${req.kind}): ${probeRes.error || probeRes.message}`,
              400,
              'PROVIDER_VERIFICATION_FAILED',
            );
          }
          const actualCapGroup: 'text' | 'embedding' =
            probeRes.capability === 'embedding' ? 'embedding' : 'text';
          if (actualCapGroup !== target.capGroup) {
            throw new InvalidSlotBindingError(
              `Cannot activate or bind "${cleanLabel}" (${req.kind}) model "${target.modelId ?? 'default'}" to slot "${target.slot}": model capability "${probeRes.capability ?? actualCapGroup}" is incompatible with "${target.slot}".`,
              400,
              'PROVIDER_VERIFICATION_FAILED',
            );
          }
          verifiedProofOutcomes.push({
            requestedModel: target.modelId,
            res: probeRes,
          });
        }
      }
    }

    const now = new Date();
    if (verifiedProofOutcomes.length > 0) {
      this.applyVerifiedOutcomesToExtra({
        extra: nextExtra,
        kind: req.kind,
        baseUrl,
        credVersion: nextCredentialVersion,
        outcomes: verifiedProofOutcomes,
      });
      lastTestOkUpdate = true;
      lastTestedAtUpdate = now;
    }

    const hasBindSlotWrites = Boolean(
      req.bindSlots &&
        !req.saveAsDraft &&
        Object.values(req.bindSlots).some(
          (m) => typeof m === 'string' && m.trim().length > 0,
        ),
    );
    const hasSlotModeWrites = Boolean(req.slotModes && !req.saveAsDraft);

    await this.withDbWriteLock(async () => {
      await this.ensureRouterMetaTable();
      if (hasBindSlotWrites || hasSlotModeWrites) {
        await this.ensureSlotModesTable(this.db);
      }

      this.healthDbMutationsInFlight += 1;
      try {
        await this.db.transaction(async (tx) => {
          const curResetGen = await this.lockResetGenerationInTx(tx);
          if (curResetGen !== initialResetGeneration) {
            throw new InvalidSlotBindingError(
              'Model configuration was reset concurrently while saving provider profile.',
              409,
              'STATE_CONFLICT',
            );
          }

          // R3-05: reject the save when any slot written by this request
          // changed since the snapshot (especially set to disabled).
          const freshSlotState = slotStateSignature(
            await this.readSlotModes(tx),
            await tx.select().from(schema.taskModelBindings),
          );
          for (const slot of writtenSlots) {
            if (freshSlotState[slot] !== initialSlotState[slot]) {
              throw new InvalidSlotBindingError(
                `Slot "${slot}" changed concurrently while saving provider profile.`,
                409,
                'STATE_CONFLICT',
              );
            }
          }

          if (existedBefore) {
            await tx.execute(
              sql`SELECT id FROM provider_profiles WHERE id = ${providerId} FOR UPDATE`,
            );
            const [fresh] = await tx
              .select()
              .from(schema.providerProfiles)
              .where(eq(schema.providerProfiles.id, providerId));
            if (!fresh) {
              throw new InvalidSlotBindingError(
                `Provider profile "${providerId}" was deleted concurrently.`,
                409,
                'STATE_CONFLICT',
              );
            }
            if (
              this.resolveStoredConfigVersion(fresh) !== initialConfigVersion ||
              this.resolveStoredCredentialVersion(fresh) !== initialCredentialVersion
            ) {
              throw new InvalidSlotBindingError(
                `Provider profile "${providerId}" was modified concurrently.`,
                409,
                'STATE_CONFLICT',
              );
            }
            this.assertSameProviderInstance(
              fresh,
              initialInstanceToken,
              initialCreatedAtMs,
              `Provider profile "${providerId}" was deleted and recreated concurrently.`,
              'STATE_CONFLICT',
            );
            const freshBindings = await tx
              .select()
              .from(schema.taskModelBindings)
              .where(eq(schema.taskModelBindings.providerId, providerId));
            const freshSlotModes = await this.readSlotModes(tx);
            if (
              canonicalProviderBindingsSignature(freshBindings, freshSlotModes) !==
              initialBindingsSig
            ) {
              throw new InvalidSlotBindingError(
                `Slot bindings for provider "${providerId}" changed concurrently.`,
                409,
                'STATE_CONFLICT',
              );
            }

            await tx
              .update(schema.providerProfiles)
              .set({
                kind: req.kind,
                label: cleanLabel,
                baseUrl,
                apiKeyEncrypted,
                apiKeyHint,
                defaultModel,
                extraConfigJson: nextExtra,
                enabled: effectiveEnabled,
                ...(lastTestOkUpdate !== undefined
                  ? { lastTestOk: lastTestOkUpdate, lastTestedAt: lastTestedAtUpdate ?? null }
                  : {}),
                updatedAt: now,
              })
              .where(eq(schema.providerProfiles.id, providerId));

            if (disallowedSlots.length > 0 && !req.saveAsDraft) {
              await tx
                .delete(schema.taskModelBindings)
                .where(
                  and(
                    eq(schema.taskModelBindings.providerId, providerId),
                    inArray(schema.taskModelBindings.slot, disallowedSlots),
                  ),
                );
            }
          } else {
            await tx.execute(
              sql`SELECT id FROM provider_profiles WHERE id = ${providerId} FOR UPDATE`,
            );
            const [collision] = await tx
              .select({ id: schema.providerProfiles.id })
              .from(schema.providerProfiles)
              .where(eq(schema.providerProfiles.id, providerId));
            if (collision) {
              throw new InvalidSlotBindingError(
                `Provider profile "${providerId}" was created concurrently.`,
                409,
                'STATE_CONFLICT',
              );
            }
            if (!req.id?.trim() && !req.createNew) {
              await tx.execute(sql`SELECT id FROM provider_profiles FOR UPDATE`);
              const dedupMatch = await this.findDedupCandidate(req.kind, baseUrl, tx);
              if (dedupMatch) {
                throw new InvalidSlotBindingError(
                  `A matching provider profile ("${dedupMatch.id}") was created concurrently.`,
                  409,
                  'STATE_CONFLICT',
                );
              }
            }

            // R3-04: stamp a unique instance token on every new row.
            nextExtra.instanceToken = crypto.randomUUID();

            await tx.insert(schema.providerProfiles).values({
              id: providerId,
              kind: req.kind,
              label: cleanLabel,
              baseUrl,
              apiKeyEncrypted,
              apiKeyHint,
              defaultModel,
              extraConfigJson: nextExtra,
              enabled: effectiveEnabled,
              ...(lastTestOkUpdate !== undefined
                ? { lastTestOk: lastTestOkUpdate, lastTestedAt: lastTestedAtUpdate ?? null }
                : {}),
              createdAt: now,
              updatedAt: now,
            });
          }

          const nowMs = now.getTime();
          if (req.bindSlots && !req.saveAsDraft) {
            for (const [rawSlot, rawModel] of Object.entries(req.bindSlots)) {
              const slot = rawSlot as TaskModelSlot;
              const cleanModel = typeof rawModel === 'string' ? rawModel.trim() : '';
              if (!cleanModel) continue;

              await tx.execute(sql`
                INSERT INTO task_slot_modes (slot, mode, updated_at)
                VALUES (${slot}, 'explicit', ${nowMs})
                ON CONFLICT (slot) DO UPDATE SET mode = 'explicit', updated_at = ${nowMs}
              `);

              await tx
                .insert(schema.taskModelBindings)
                .values({
                  slot,
                  providerId,
                  modelId: cleanModel,
                  createdAt: now,
                  updatedAt: now,
                })
                .onConflictDoUpdate({
                  target: schema.taskModelBindings.slot,
                  set: {
                    providerId,
                    modelId: cleanModel,
                    updatedAt: now,
                  },
                });
            }
          }

          if (req.slotModes && !req.saveAsDraft) {
            for (const [rawSlot, mode] of Object.entries(req.slotModes)) {
              const slot = rawSlot as TaskModelSlot;
              if (!ALL_TASK_MODEL_SLOTS.includes(slot)) continue;
              if (mode === 'auto' || mode === 'disabled') {
                await tx
                  .delete(schema.taskModelBindings)
                  .where(eq(schema.taskModelBindings.slot, slot));
                await tx.execute(sql`
                  INSERT INTO task_slot_modes (slot, mode, updated_at)
                  VALUES (${slot}, ${mode}, ${nowMs})
                  ON CONFLICT (slot) DO UPDATE SET mode = ${mode}, updated_at = ${nowMs}
                `);
              } else if (mode === 'explicit') {
                await tx.execute(sql`
                  INSERT INTO task_slot_modes (slot, mode, updated_at)
                  VALUES (${slot}, 'explicit', ${nowMs})
                  ON CONFLICT (slot) DO UPDATE SET mode = 'explicit', updated_at = ${nowMs}
                `);
              }
            }
          }
          if (this.beforeCommitHook) {
            await this.beforeCommitHook({ op: 'upsertProviderProfile' });
          }
        });
      } finally {
        this.healthDbMutationsInFlight = Math.max(0, this.healthDbMutationsInFlight - 1);
        await this.refreshHealthDbSnapshot();
      }
    });

    this.invalidateProbeCaches();
    return this.getOnboardingStatus();
  }

  async promoteUnverifiedDraft(
    providerId: string,
    opts?: { requireVerification?: boolean },
  ): Promise<ModelOnboardingStatus> {
    const cleanId = providerId.trim();
    if (!cleanId) {
      throw new InvalidSlotBindingError('Provider ID is required.', 400);
    }

    const initialResetGeneration = await this.readResetGeneration();
    const rows = await this.db
      .select()
      .from(schema.providerProfiles)
      .where(eq(schema.providerProfiles.id, cleanId));
    const existing = rows[0];
    if (!existing) {
      throw new InvalidSlotBindingError(
        `Provider profile "${cleanId}" does not exist.`,
        404,
        'PROVIDER_NOT_FOUND',
      );
    }

    const prevExtra = parseExtraConfig(existing.extraConfigJson);
    const draft = prevExtra.unverifiedDraft;
    if (!draft) {
      throw new InvalidSlotBindingError(
        `Provider profile "${cleanId}" has no unverified draft to promote.`,
        400,
        'NO_UNVERIFIED_DRAFT',
      );
    }

    const initialConfigVersion = this.resolveStoredConfigVersion(existing);
    const initialCredentialVersion = this.resolveStoredCredentialVersion(existing);
    const initialDraftId = draft.draftId ?? null;
    const initialDraftVersion = draft.draftVersion ?? null;
    const initialDraftSavedAt = draft.savedAt;
    const [existingProfileBindings, initialSlotModes] = await Promise.all([
      this.db
        .select()
        .from(schema.taskModelBindings)
        .where(eq(schema.taskModelBindings.providerId, cleanId)),
      this.readSlotModes(),
    ]);
    const initialBindingsSig = canonicalProviderBindingsSignature(
      existingProfileBindings,
      initialSlotModes,
    );
    // R3-04: instance identity guard against delete + recreate (ABA).
    const initialInstanceToken = providerInstanceTokenOf(prevExtra);
    const initialCreatedAtMs = existing.createdAt.getTime();

    if (draft.kind === 'vertex_adc') {
      if (draft.credentialsJsonEncrypted) {
        const rawCreds = decryptSecret(draft.credentialsJsonEncrypted, this.cryptoOptions);
        const validation = validateVertexCredentialsJson(rawCreds);
        if (!validation.ok) {
          throw new InvalidSlotBindingError(
            validation.message,
            400,
            'INVALID_CREDENTIALS_JSON',
          );
        }
      } else if (!this.getEnvDetection().vertexAdc) {
        throw new InvalidSlotBindingError(
          'Vertex AI ADC is not configured: provide valid credentialsJson or configure GOOGLE_CLOUD_PROJECT + Application Default Credentials.',
          400,
          'VERTEX_ADC_NOT_CONFIGURED',
        );
      }
    }

    const draftOrigin = normalizeOrigin(draft.baseUrl);
    const draftEndpoint = normalizeEndpointUrl(draft.baseUrl);
    const prevOrigin = normalizeOrigin(existing.baseUrl);
    const prevEndpoint = normalizeEndpointUrl(existing.baseUrl);
    const originChanged = prevOrigin !== draftOrigin;
    const endpointChanged = prevEndpoint !== draftEndpoint;
    const kindChanged = existing.kind !== draft.kind;
    const isUrlBasedProvider =
      isOriginScopedProviderKind(draft.kind, draft.baseUrl, prevExtra) ||
      (draft.kind === 'gemini_api' && Boolean(draftOrigin));

    const allowedSlots = eligibleSlotsForProviderKind(draft.kind);
    const disallowedSlots = ALL_TASK_MODEL_SLOTS.filter((s) => !allowedSlots.includes(s));
    const retainedBindings = existingProfileBindings.filter(
      (b) =>
        allowedSlots.includes(b.slot) &&
        initialSlotModes[b.slot] !== 'disabled' &&
        b.modelId.trim().length > 0,
    );

    if (retainedBindings.length > 0) {
      await this.verifyCliProviderReadyForBinding(
        draft.kind,
        draft.baseUrl ?? null,
        draft.label,
      );
    }

    let draftPlainKey: string | null = null;
    if (draft.apiKeyEncrypted) {
      try {
        draftPlainKey = decryptSecret(draft.apiKeyEncrypted, this.cryptoOptions);
      } catch {
        draftPlainKey = null;
      }
    }
    let draftCredJson: string | undefined;
    if (draft.credentialsJsonEncrypted) {
      try {
        draftCredJson = decryptSecret(draft.credentialsJsonEncrypted, this.cryptoOptions);
      } catch {
        draftCredJson = undefined;
      }
    }

    const probeTargets = new Map<
      string,
      { slot: TaskModelSlot; capGroup: 'text' | 'embedding'; modelId: string | null }
    >();
    for (const b of retainedBindings) {
      const cleanModel = b.modelId.trim();
      const capGroup: 'text' | 'embedding' =
        b.slot === 'embedding' ? 'embedding' : 'text';
      const key = `${capGroup}:${normalizeModelToken(cleanModel)}`;
      if (!probeTargets.has(key)) {
        probeTargets.set(key, { slot: b.slot, capGroup, modelId: cleanModel });
      }
    }

    const probeDefaultModel = draft.defaultModel?.trim() || null;
    if (retainedBindings.length === 0) {
      const capGroup: 'text' | 'embedding' =
        probeDefaultModel && probeDefaultModel.toLowerCase().includes('embed')
          ? 'embedding'
          : 'text';
      probeTargets.set(`${capGroup}:${normalizeModelToken(probeDefaultModel)}`, {
        slot: capGroup === 'embedding' ? 'embedding' : 'fast_extract',
        capGroup,
        modelId: probeDefaultModel,
      });
    } else if (
      probeDefaultModel &&
      isExplicitModelToken(probeDefaultModel) &&
      !retainedBindings.some(
        (b) =>
          normalizeModelToken(b.modelId) === normalizeModelToken(probeDefaultModel),
      )
    ) {
      const capGroup: 'text' | 'embedding' =
        probeDefaultModel.toLowerCase().includes('embed') ? 'embedding' : 'text';
      const targetSlot: TaskModelSlot =
        capGroup === 'embedding' ? 'embedding' : 'fast_extract';
      if (allowedSlots.includes(targetSlot)) {
        const key = `${capGroup}:${normalizeModelToken(probeDefaultModel)}`;
        if (!probeTargets.has(key)) {
          probeTargets.set(key, {
            slot: targetSlot,
            capGroup,
            modelId: probeDefaultModel,
          });
        }
      }
    }

    const probeApiKey =
      draftPlainKey ??
      (draft.kind === 'gemini_api' && !draft.baseUrl ? this.getEnvGeminiApiKey() : null);

    const verifiedOutcomes: Array<{
      res: TestProviderResponse;
      requestedModel: string | null;
    }> = [];

    if (draft.kind !== 'local_deterministic') {
      const credFp = computeCredentialFingerprint({
        kind: draft.kind,
        apiKey: probeApiKey,
        credentialsJson: draftCredJson ?? null,
        headers: draft.headers,
      });

      for (const target of probeTargets.values()) {
        const ledger = this.evaluateLedgerStatus({
          kind: draft.kind,
          endpoint: draftEndpoint,
          credFingerprint: credFp,
          modelId: target.modelId,
          capGroup: target.capGroup,
        });
        if (ledger.failedEntry) {
          throw new InvalidSlotBindingError(
            `Cannot promote draft for "${draft.label}" (${draft.kind}): ${ledger.failedEntry.message}`,
            400,
            'PROVIDER_VERIFICATION_FAILED',
          );
        }

        if (ledger.passedEntry) {
          const entryCapGroup: 'text' | 'embedding' =
            ledger.passedEntry.capability === 'embedding' ? 'embedding' : 'text';
          if (entryCapGroup !== target.capGroup) {
            throw new InvalidSlotBindingError(
              `Cannot promote draft for "${draft.label}" (${draft.kind}) model "${target.modelId ?? 'default'}" onto slot "${target.slot}": model capability "${ledger.passedEntry.capability}" is incompatible with "${target.slot}".`,
              400,
              'PROVIDER_VERIFICATION_FAILED',
            );
          }
          verifiedOutcomes.push({
            requestedModel: target.modelId,
            res: {
              ok: true,
              latencyMs: 1,
              message: ledger.passedEntry.message,
              capability: ledger.passedEntry.capability,
              requestedModel: target.modelId,
              effectiveModel: ledger.passedEntry.effectiveModel ?? target.modelId,
              downgradeReason: ledger.passedEntry.downgradeReason,
            },
          });
        } else if (opts?.requireVerification) {
          const probeRes = await this.executeProviderProbe({
            kind: draft.kind,
            baseUrl: draft.baseUrl ?? null,
            apiKey: probeApiKey,
            authMode:
              probeApiKey || hasAuthHeaders(draft.headers) ? 'replace' : 'anonymous',
            project: draft.project,
            location: draft.location,
            credentialsJson: draftCredJson,
            headers: draft.headers,
            timeoutSec: draft.timeoutSec ?? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
            modelId: target.modelId,
            slot: target.slot,
            exactModelRequired: isExplicitModelToken(target.modelId),
          });
          if ((await this.readResetGeneration()) === initialResetGeneration) {
            this.recordTestLedgerResult({
              kind: draft.kind,
              endpoint: draftEndpoint,
              credFingerprint: credFp,
              requestedModel: target.modelId,
              result: probeRes,
            });
          }
          if (!probeRes.ok) {
            throw new InvalidSlotBindingError(
              `Cannot promote draft for "${draft.label}" (${draft.kind}): ${probeRes.error || probeRes.message}`,
              400,
              'PROVIDER_VERIFICATION_FAILED',
            );
          }
          const actualCapGroup: 'text' | 'embedding' =
            probeRes.capability === 'embedding' ? 'embedding' : 'text';
          if (actualCapGroup !== target.capGroup) {
            throw new InvalidSlotBindingError(
              `Cannot promote draft for "${draft.label}" (${draft.kind}) model "${target.modelId ?? 'default'}" onto slot "${target.slot}": model capability "${probeRes.capability ?? actualCapGroup}" is incompatible with "${target.slot}".`,
              400,
              'PROVIDER_VERIFICATION_FAILED',
            );
          }
          verifiedOutcomes.push({
            requestedModel: target.modelId,
            res: probeRes,
          });
        }
      }
    }

    const prevConfigVer = this.resolveStoredConfigVersion(existing);
    const prevCredVer = this.resolveStoredCredentialVersion(existing);
    const authHeadersChanged =
      canonicalAuthHeadersSignature(prevExtra.headers) !==
      canonicalAuthHeadersSignature(draft.headers);
    const headersChanged =
      canonicalHeadersSignature(prevExtra.headers) !==
      canonicalHeadersSignature(draft.headers);
    const apiKeyChanged =
      (existing.apiKeyEncrypted ?? null) !== (draft.apiKeyEncrypted ?? null);
    const credJsonChanged =
      (prevExtra.credentialsJsonEncrypted ?? null) !==
      (draft.credentialsJsonEncrypted ?? null);
    const credChanged =
      originChanged ||
      kindChanged ||
      apiKeyChanged ||
      credJsonChanged ||
      authHeadersChanged ||
      headersChanged;
    const nextCredVer = credChanged ? prevCredVer + 1 : prevCredVer;

    const nextExtra: InternalProviderExtraConfigJson = { ...prevExtra };
    delete nextExtra.unverifiedDraft;
    nextExtra.configVersion = prevConfigVer + 1;
    nextExtra.credentialVersion = nextCredVer;
    if (draft.project) nextExtra.project = draft.project;
    else delete nextExtra.project;
    if (draft.location) nextExtra.location = draft.location;
    else delete nextExtra.location;
    if (draft.timeoutSec !== undefined) nextExtra.timeoutSec = draft.timeoutSec;
    if (draft.headers && Object.keys(draft.headers).length > 0) {
      nextExtra.headers = draft.headers;
    } else {
      delete nextExtra.headers;
    }
    if (draft.credentialsJsonEncrypted) {
      nextExtra.credentialsJsonEncrypted = draft.credentialsJsonEncrypted;
    } else {
      delete nextExtra.credentialsJsonEncrypted;
    }

    const hasAnyCred = Boolean(
      draft.apiKeyEncrypted || draft.credentialsJsonEncrypted || hasAuthHeaders(draft.headers),
    );
    if (hasAnyCred) {
      nextExtra.credentialKind = draft.kind;
      nextExtra.credentialOrigin = isUrlBasedProvider ? draftOrigin : null;
    } else {
      nextExtra.credentialKind = null;
      nextExtra.credentialOrigin = null;
    }
    if (hasAuthHeaders(draft.headers)) {
      nextExtra.authHeadersOrigin = isUrlBasedProvider ? draftOrigin : null;
      nextExtra.authHeadersKind = draft.kind;
      nextExtra.authHeadersCredentialVersion = nextCredVer;
    } else {
      delete nextExtra.authHeadersOrigin;
      delete nextExtra.authHeadersKind;
      delete nextExtra.authHeadersCredentialVersion;
    }

    const now = new Date();
    if (verifiedOutcomes.length > 0) {
      this.applyVerifiedOutcomesToExtra({
        extra: nextExtra,
        kind: draft.kind,
        baseUrl: draft.baseUrl ?? null,
        credVersion: nextCredVer,
        outcomes: verifiedOutcomes,
        resetExisting: true,
      });
    } else if (credChanged || endpointChanged) {
      nextExtra.verifiedOrigin = null;
      nextExtra.verifiedEndpoint = null;
      nextExtra.verifiedKind = null;
      delete nextExtra.verifiedCredentialVersion;
      nextExtra.verifiedModel = null;
      nextExtra.verifiedCapabilities = [];
      nextExtra.verifiedModels = [];
      delete nextExtra.verifiedModelsByCapability;
      nextExtra.lastTestError = null;
      nextExtra.lastTestDetail = null;
      nextExtra.lastTestErrorKind = null;
      nextExtra.lastTestOrigin = null;
      nextExtra.lastTestEndpoint = null;
      delete nextExtra.lastTestCredentialVersion;
    }

    await this.withDbWriteLock(async () => {
      await this.ensureRouterMetaTable();
      this.healthDbMutationsInFlight += 1;
      try {
        await this.db.transaction(async (tx) => {
          const curResetGen = await this.lockResetGenerationInTx(tx);
          if (curResetGen !== initialResetGeneration) {
            throw new InvalidSlotBindingError(
              'Model configuration was reset concurrently while promoting draft.',
              409,
              'DRAFT_CONFLICT',
            );
          }

          await tx.execute(
            sql`SELECT id FROM provider_profiles WHERE id = ${cleanId} FOR UPDATE`,
          );
          const [fresh] = await tx
            .select()
            .from(schema.providerProfiles)
            .where(eq(schema.providerProfiles.id, cleanId));
          if (!fresh) {
            throw new InvalidSlotBindingError(
              `Provider profile "${cleanId}" was deleted concurrently while promoting draft.`,
              409,
              'DRAFT_CONFLICT',
            );
          }
          const freshExtra = parseExtraConfig(fresh.extraConfigJson);
          const freshDraft = freshExtra.unverifiedDraft;
          if (!freshDraft) {
            throw new InvalidSlotBindingError(
              `Unverified draft for "${cleanId}" was discarded or promoted concurrently.`,
              409,
              'DRAFT_CONFLICT',
            );
          }
          if (
            this.resolveStoredConfigVersion(fresh) !== initialConfigVersion ||
            this.resolveStoredCredentialVersion(fresh) !== initialCredentialVersion ||
            (freshDraft.draftId ?? null) !== initialDraftId ||
            (freshDraft.draftVersion ?? null) !== initialDraftVersion ||
            freshDraft.savedAt !== initialDraftSavedAt
          ) {
            throw new InvalidSlotBindingError(
              `Unverified draft for "${cleanId}" was modified concurrently while promoting.`,
              409,
              'DRAFT_CONFLICT',
            );
          }
          this.assertSameProviderInstance(
            fresh,
            initialInstanceToken,
            initialCreatedAtMs,
            `Provider profile "${cleanId}" was deleted and recreated concurrently while promoting draft.`,
            'DRAFT_CONFLICT',
          );

          const freshBindings = await tx
            .select()
            .from(schema.taskModelBindings)
            .where(eq(schema.taskModelBindings.providerId, cleanId));
          const freshSlotModes = await this.readSlotModes(tx);
          if (
            canonicalProviderBindingsSignature(freshBindings, freshSlotModes) !==
            initialBindingsSig
          ) {
            throw new InvalidSlotBindingError(
              `Slot bindings for "${cleanId}" changed concurrently while promoting draft.`,
              409,
              'DRAFT_CONFLICT',
            );
          }

          await tx
            .update(schema.providerProfiles)
            .set({
              kind: draft.kind,
              label: draft.label,
              baseUrl: draft.baseUrl ?? null,
              apiKeyEncrypted: draft.apiKeyEncrypted ?? null,
              apiKeyHint: draft.apiKeyHint ?? null,
              defaultModel: draft.defaultModel ?? null,
              extraConfigJson: nextExtra,
              enabled: true,
              ...(verifiedOutcomes.length > 0
                ? { lastTestOk: true, lastTestedAt: now }
                : credChanged || endpointChanged
                  ? { lastTestOk: null, lastTestedAt: null }
                  : {}),
              updatedAt: now,
            })
            .where(eq(schema.providerProfiles.id, cleanId));

          if (disallowedSlots.length > 0) {
            await tx
              .delete(schema.taskModelBindings)
              .where(
                and(
                  eq(schema.taskModelBindings.providerId, cleanId),
                  inArray(schema.taskModelBindings.slot, disallowedSlots),
                ),
              );
          }
        });
      } finally {
        this.healthDbMutationsInFlight = Math.max(0, this.healthDbMutationsInFlight - 1);
        await this.refreshHealthDbSnapshot();
      }
    });

    this.invalidateProbeCaches();
    return this.getOnboardingStatus();
  }

  async discardUnverifiedDraft(providerId: string): Promise<ModelOnboardingStatus> {
    const cleanId = providerId.trim();
    if (!cleanId) {
      throw new InvalidSlotBindingError('Provider ID is required.', 400);
    }

    await this.withDbWriteLock(async () => {
      await this.ensureRouterMetaTable();
      this.healthDbMutationsInFlight += 1;
      try {
        await this.db.transaction(async (tx) => {
          await this.lockResetGenerationInTx(tx);
          await tx.execute(
            sql`SELECT id FROM provider_profiles WHERE id = ${cleanId} FOR UPDATE`,
          );
          const rows = await tx
            .select()
            .from(schema.providerProfiles)
            .where(eq(schema.providerProfiles.id, cleanId));
          const existing = rows[0];
          if (!existing) {
            throw new InvalidSlotBindingError(
              `Provider profile "${cleanId}" does not exist.`,
              404,
              'PROVIDER_NOT_FOUND',
            );
          }

          const nextExtra = parseExtraConfig(existing.extraConfigJson);
          delete nextExtra.unverifiedDraft;
          nextExtra.configVersion = this.resolveStoredConfigVersion(existing) + 1;

          await tx
            .update(schema.providerProfiles)
            .set({
              extraConfigJson: nextExtra,
              updatedAt: new Date(),
            })
            .where(eq(schema.providerProfiles.id, cleanId));
        });
      } finally {
        this.healthDbMutationsInFlight = Math.max(0, this.healthDbMutationsInFlight - 1);
        await this.refreshHealthDbSnapshot();
      }
    });

    this.invalidateProbeCaches();
    return this.getOnboardingStatus();
  }

  async updateSlotBindings(
    req: UpdateBindingsRequest,
    opts?: { requireVerification?: boolean },
  ): Promise<ModelOnboardingStatus> {
    const initialResetGeneration = await this.readResetGeneration();
    // R3-05: snapshot every slot's state before verification so concurrent
    // changes (especially disabled) to slots written by this request are
    // caught at commit time.
    const initialSlotState = slotStateSignature(
      await this.readSlotModes(),
      await this.db.select().from(schema.taskModelBindings),
    );
    const providerRows = await this.db.select().from(schema.providerProfiles);
    const providerMap = new Map(providerRows.map((p) => [p.id, p]));
    const initialProviderSnapshots = new Map<
      string,
      {
        configVersion: number;
        credentialVersion: number;
        kind: ProviderKind;
        endpoint: string | null;
        instanceToken: string | null;
        createdAtMs: number;
      }
    >();

    const toDelete: TaskModelSlot[] = [];
    const toUpsert: Array<{ slot: TaskModelSlot; providerId: string; modelId: string }> = [];
    const nextDisabled = new Set<TaskModelSlot>();
    const providerVerificationUpdates = new Map<
      string,
      Array<{ res: TestProviderResponse; requestedModel: string | null }>
    >();
    const verifiedCombosThisCall = new Set<string>();
    const affectedSlots = new Set<TaskModelSlot>();

    for (const entry of req.bindings ?? []) {
      if (!ALL_TASK_MODEL_SLOTS.includes(entry.slot)) {
        throw new InvalidSlotBindingError(`Unknown task model slot "${String(entry.slot)}".`);
      }
      affectedSlots.add(entry.slot);

      const mode: SlotBindingMode | undefined = entry.mode;
      if (
        mode !== undefined &&
        mode !== 'auto' &&
        mode !== 'explicit' &&
        mode !== 'disabled'
      ) {
        throw new InvalidSlotBindingError(`Invalid slot binding mode "${String(mode)}".`);
      }

      const cleanProviderId = entry.providerId?.trim() || '';
      const cleanModelId = entry.modelId?.trim() || '';

      // NEVER insert virtual fallback IDs (`local:deterministic`, `env:*`, `cli:*`, `builtin:*`) into task_model_bindings
      if (
        mode === 'disabled' ||
        mode === 'auto' ||
        isVirtualProviderId(cleanProviderId) ||
        !cleanProviderId ||
        !cleanModelId
      ) {
        toDelete.push(entry.slot);
        if (mode === 'disabled') {
          nextDisabled.add(entry.slot);
        } else {
          nextDisabled.delete(entry.slot);
        }
        continue;
      }

      const provider = providerMap.get(cleanProviderId);
      if (!provider || isLegacyRemovedProviderKind(provider.kind)) {
        throw new InvalidSlotBindingError(
          `Provider profile "${cleanProviderId}" does not exist.`,
        );
      }

      if (!provider.enabled) {
        throw new InvalidSlotBindingError(
          `Provider profile "${provider.label}" is disabled/draft and cannot be bound to slot "${entry.slot}".`,
        );
      }

      if (!initialProviderSnapshots.has(provider.id)) {
        initialProviderSnapshots.set(provider.id, {
          configVersion: this.resolveStoredConfigVersion(provider),
          credentialVersion: this.resolveStoredCredentialVersion(provider),
          kind: provider.kind,
          endpoint: normalizeEndpointUrl(provider.baseUrl),
          instanceToken: providerInstanceTokenOf(
            parseExtraConfig(provider.extraConfigJson),
          ),
          createdAtMs: provider.createdAt.getTime(),
        });
      }

      assertSlotCompatibleWithKind(entry.slot, provider.kind, provider.label);

      const provExtra = parseExtraConfig(provider.extraConfigJson);
      if (provider.kind === 'vertex_adc') {
        if (provExtra.credentialsJsonEncrypted) {
          const decryptedCreds = decryptSecret(
            provExtra.credentialsJsonEncrypted,
            this.cryptoOptions,
          );
          const validation = validateVertexCredentialsJson(decryptedCreds);
          if (!validation.ok) {
            throw new InvalidSlotBindingError(
              validation.message,
              400,
              'INVALID_CREDENTIALS_JSON',
            );
          }
        }
        if (!this.hasValidVertexAuth(provExtra)) {
          throw new InvalidSlotBindingError(
            'Vertex AI ADC is not configured: provide valid credentialsJson or configure GOOGLE_CLOUD_PROJECT + Application Default Credentials.',
            400,
            'VERTEX_ADC_NOT_CONFIGURED',
          );
        }
      }

      await this.verifyCliProviderReadyForBinding(
        provider.kind,
        provider.baseUrl ?? null,
        provider.label,
      );

      if (provider.kind !== 'local_deterministic') {
        const capGroup: 'text' | 'embedding' =
          entry.slot === 'embedding' ? 'embedding' : 'text';
        const provOrigin = normalizeOrigin(provider.baseUrl);
        const provEndpoint = normalizeEndpointUrl(provider.baseUrl);
        const provCredVer = this.resolveStoredCredentialVersion(provider);

        let provApiKey: string | null = null;
        if (
          provider.apiKeyEncrypted &&
          canAttachStoredCredentials(provider, provider.kind, provider.baseUrl, 'saved')
        ) {
          provApiKey = decryptSecret(provider.apiKeyEncrypted, this.cryptoOptions);
        } else if (provider.kind === 'gemini_api' && !provider.baseUrl?.trim()) {
          provApiKey = this.getEnvGeminiApiKey();
        }
        let provCredJson: string | undefined;
        if (provExtra.credentialsJsonEncrypted) {
          try {
            provCredJson = decryptSecret(
              provExtra.credentialsJsonEncrypted,
              this.cryptoOptions,
            );
          } catch {
            provCredJson = undefined;
          }
        }
        const provHeaders = this.areAuthHeadersBoundForTarget(
          provider,
          provider.kind,
          provider.baseUrl,
          'saved',
        )
          ? provExtra.headers
          : undefined;

        const credFp = computeCredentialFingerprint({
          kind: provider.kind,
          apiKey: provApiKey,
          credentialsJson: provCredJson ?? null,
          headers: provHeaders,
        });

        const originScoped = isOriginScopedProviderKind(
          provider.kind,
          provider.baseUrl,
          provExtra,
        );
        const isLastTestFailedAtCurrent =
          provider.lastTestOk === false &&
          (!provExtra.lastTestOrigin ||
            !originScoped ||
            provExtra.lastTestOrigin === provOrigin) &&
          (!provExtra.lastTestEndpoint ||
            !originScoped ||
            provExtra.lastTestEndpoint === provEndpoint) &&
          (provExtra.lastTestCredentialVersion === undefined ||
            provExtra.lastTestCredentialVersion === provCredVer);

        if (isLastTestFailedAtCurrent) {
          throw new InvalidSlotBindingError(
            `Cannot bind "${provider.label}" (${provider.kind}) to slot "${entry.slot}": last connection check failed. Run and pass a connectivity test first.`,
            400,
            'PROVIDER_VERIFICATION_FAILED',
          );
        }

        const ledger = this.evaluateLedgerStatus({
          kind: provider.kind,
          endpoint: provEndpoint,
          credFingerprint: credFp,
          modelId: cleanModelId,
          capGroup,
        });
        if (ledger.failedEntry) {
          throw new InvalidSlotBindingError(
            `Cannot bind "${provider.label}" (${provider.kind}) to slot "${entry.slot}": ${ledger.failedEntry.message}`,
            400,
            'PROVIDER_VERIFICATION_FAILED',
          );
        }

        const hasDbProof = this.hasDbVerificationProof({
          row: provider,
          targetKind: provider.kind,
          targetBaseUrl: provider.baseUrl ?? null,
          targetCredVersion: provCredVer,
          modelId: cleanModelId,
          capGroup,
          configUnchanged: true,
        });

        const comboKey = `${provider.id}:${capGroup}:${normalizeModelToken(cleanModelId)}`;
        if (!hasDbProof && !verifiedCombosThisCall.has(comboKey)) {
          if (ledger.passedEntry) {
            const entryCapGroup: 'text' | 'embedding' =
              ledger.passedEntry.capability === 'embedding' ? 'embedding' : 'text';
            if (entryCapGroup !== capGroup) {
              throw new InvalidSlotBindingError(
                `Cannot bind "${provider.label}" (${provider.kind}) model "${cleanModelId}" to slot "${entry.slot}": model capability "${ledger.passedEntry.capability}" is incompatible with "${entry.slot}".`,
                400,
                'PROVIDER_VERIFICATION_FAILED',
              );
            }
            verifiedCombosThisCall.add(comboKey);
            const list = providerVerificationUpdates.get(provider.id) ?? [];
            list.push({
              requestedModel: cleanModelId,
              res: {
                ok: true,
                latencyMs: 1,
                message: ledger.passedEntry.message,
                capability: ledger.passedEntry.capability,
                requestedModel: cleanModelId,
                effectiveModel: ledger.passedEntry.effectiveModel ?? cleanModelId,
                downgradeReason: ledger.passedEntry.downgradeReason,
              },
            });
            providerVerificationUpdates.set(provider.id, list);
          } else if (opts?.requireVerification) {
            const probeRes = await this.executeProviderProbe({
              kind: provider.kind,
              baseUrl: provider.baseUrl ?? null,
              apiKey: provApiKey,
              authMode:
                provApiKey || hasAuthHeaders(provHeaders) ? 'replace' : 'anonymous',
              project: provExtra.project,
              location: provExtra.location,
              credentialsJson: provCredJson,
              headers: provHeaders,
              timeoutSec: normalizeLocalTimeoutSec(
                provExtra.timeoutSec,
                DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
              ),
              modelId: cleanModelId,
              slot: entry.slot,
              exactModelRequired: isExplicitModelToken(cleanModelId),
            });
            if ((await this.readResetGeneration()) === initialResetGeneration) {
              this.recordTestLedgerResult({
                kind: provider.kind,
                endpoint: provEndpoint,
                credFingerprint: credFp,
                requestedModel: cleanModelId,
                result: probeRes,
              });
            }
            if (!probeRes.ok) {
              throw new InvalidSlotBindingError(
                `Cannot bind "${provider.label}" (${provider.kind}) to slot "${entry.slot}": ${probeRes.error || probeRes.message}`,
                400,
                'PROVIDER_VERIFICATION_FAILED',
              );
            }
            const actualCapGroup: 'text' | 'embedding' =
              probeRes.capability === 'embedding' ? 'embedding' : 'text';
            if (actualCapGroup !== capGroup) {
              throw new InvalidSlotBindingError(
                `Cannot bind "${provider.label}" (${provider.kind}) model "${cleanModelId}" to slot "${entry.slot}": model capability "${probeRes.capability ?? actualCapGroup}" is incompatible with "${entry.slot}".`,
                400,
                'PROVIDER_VERIFICATION_FAILED',
              );
            }
            verifiedCombosThisCall.add(comboKey);
            const list = providerVerificationUpdates.get(provider.id) ?? [];
            list.push({ requestedModel: cleanModelId, res: probeRes });
            providerVerificationUpdates.set(provider.id, list);
          }
        }
      }

      nextDisabled.delete(entry.slot);
      toUpsert.push({
        slot: entry.slot,
        providerId: cleanProviderId,
        modelId: cleanModelId,
      });
    }

    const now = new Date();
    const nowMs = now.getTime();
    const referencedProviderIds = Array.from(
      new Set([
        ...toUpsert.map((i) => i.providerId),
        ...providerVerificationUpdates.keys(),
      ]),
    ).sort((a, b) => a.localeCompare(b));

    await this.withDbWriteLock(async () => {
      await this.ensureRouterMetaTable();
      if (toDelete.length > 0 || toUpsert.length > 0) {
        await this.ensureSlotModesTable(this.db);
      }

      this.healthDbMutationsInFlight += 1;
      try {
        await this.db.transaction(async (tx) => {
          const curResetGen = await this.lockResetGenerationInTx(tx);
          if (curResetGen !== initialResetGeneration) {
            throw new InvalidSlotBindingError(
              'Model configuration was reset concurrently while updating slot bindings.',
              409,
              'STATE_CONFLICT',
            );
          }

          const lockedProviders = new Map<
            string,
            typeof schema.providerProfiles.$inferSelect
          >();
          for (const pid of referencedProviderIds) {
            await tx.execute(
              sql`SELECT id FROM provider_profiles WHERE id = ${pid} FOR UPDATE`,
            );
            const [cur] = await tx
              .select()
              .from(schema.providerProfiles)
              .where(eq(schema.providerProfiles.id, pid));
            const snap = initialProviderSnapshots.get(pid);
            if (
              !cur ||
              !cur.enabled ||
              !snap ||
              this.resolveStoredConfigVersion(cur) !== snap.configVersion ||
              this.resolveStoredCredentialVersion(cur) !== snap.credentialVersion ||
              cur.kind !== snap.kind ||
              normalizeEndpointUrl(cur.baseUrl) !== snap.endpoint
            ) {
              throw new InvalidSlotBindingError(
                `Provider profile "${pid}" changed or was deleted concurrently while updating slot bindings.`,
                409,
                'STATE_CONFLICT',
              );
            }
            // R3-04/R3-06: delete + same-ID recreate resets versions to 1/1;
            // only the instance identity distinguishes the new row.
            this.assertSameProviderInstance(
              cur,
              snap.instanceToken,
              snap.createdAtMs,
              `Provider profile "${pid}" was deleted and recreated while updating slot bindings.`,
              'STATE_CONFLICT',
            );
            lockedProviders.set(pid, cur);
          }

          // R3-05: reject the write when any slot this request modifies
          // changed since the snapshot (especially set to disabled).
          const freshSlotState = slotStateSignature(
            await this.readSlotModes(tx),
            await tx.select().from(schema.taskModelBindings),
          );
          for (const slot of affectedSlots) {
            if (freshSlotState[slot] !== initialSlotState[slot]) {
              throw new InvalidSlotBindingError(
                `Slot "${slot}" changed concurrently while updating slot bindings.`,
                409,
                'STATE_CONFLICT',
              );
            }
          }

          for (const [pid, outcomes] of providerVerificationUpdates.entries()) {
            const cur = lockedProviders.get(pid);
            if (!cur) continue;
            const curExtra = parseExtraConfig(cur.extraConfigJson);
            const curCredVer = this.resolveStoredCredentialVersion(cur);
            this.applyVerifiedOutcomesToExtra({
              extra: curExtra,
              kind: cur.kind,
              baseUrl: cur.baseUrl ?? null,
              credVersion: curCredVer,
              outcomes,
            });
            await tx
              .update(schema.providerProfiles)
              .set({
                lastTestOk: true,
                lastTestedAt: now,
                extraConfigJson: curExtra,
                updatedAt: now,
              })
              .where(eq(schema.providerProfiles.id, pid));
          }

          for (const slot of toDelete) {
            const modeVal: SlotBindingMode = nextDisabled.has(slot) ? 'disabled' : 'auto';
            await tx
              .delete(schema.taskModelBindings)
              .where(eq(schema.taskModelBindings.slot, slot));
            await tx.execute(sql`
              INSERT INTO task_slot_modes (slot, mode, updated_at)
              VALUES (${slot}, ${modeVal}, ${nowMs})
              ON CONFLICT (slot) DO UPDATE SET mode = ${modeVal}, updated_at = ${nowMs}
            `);
          }

          for (const item of toUpsert) {
            await tx.execute(sql`
              INSERT INTO task_slot_modes (slot, mode, updated_at)
              VALUES (${item.slot}, 'explicit', ${nowMs})
              ON CONFLICT (slot) DO UPDATE SET mode = 'explicit', updated_at = ${nowMs}
            `);
            await tx
              .insert(schema.taskModelBindings)
              .values({
                slot: item.slot,
                providerId: item.providerId,
                modelId: item.modelId,
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: schema.taskModelBindings.slot,
                set: {
                  providerId: item.providerId,
                  modelId: item.modelId,
                  updatedAt: now,
                },
              });
          }
        });
      } finally {
        this.healthDbMutationsInFlight = Math.max(0, this.healthDbMutationsInFlight - 1);
        await this.refreshHealthDbSnapshot();
      }
    });

    this.invalidateProbeCaches();
    return this.getOnboardingStatus();
  }

  async deleteProviderProfileWithImpact(
    providerId: string,
  ): Promise<DeleteProviderResponse> {
    const cleanId = providerId.trim();
    if (!cleanId) {
      throw new InvalidSlotBindingError('Provider ID is required.', 400);
    }

    let affectedSlots: TaskModelSlot[] = [];
    await this.withDbWriteLock(async () => {
      await this.ensureRouterMetaTable();
      this.healthDbMutationsInFlight += 1;
      try {
        await this.db.transaction(async (tx) => {
          await this.lockResetGenerationInTx(tx);
          await tx.execute(
            sql`SELECT id FROM provider_profiles WHERE id = ${cleanId} FOR UPDATE`,
          );
          const deletedBindings = await tx
            .delete(schema.taskModelBindings)
            .where(eq(schema.taskModelBindings.providerId, cleanId))
            .returning({ slot: schema.taskModelBindings.slot });
          affectedSlots = deletedBindings.map((r) => r.slot);

          const deletedProviders = await tx
            .delete(schema.providerProfiles)
            .where(eq(schema.providerProfiles.id, cleanId))
            .returning({ id: schema.providerProfiles.id });
          if (deletedProviders.length === 0) {
            throw new InvalidSlotBindingError(
              `Provider profile "${cleanId}" does not exist.`,
              404,
              'PROVIDER_NOT_FOUND',
            );
          }
        });
      } finally {
        this.healthDbMutationsInFlight = Math.max(0, this.healthDbMutationsInFlight - 1);
        await this.refreshHealthDbSnapshot();
      }
    });

    this.invalidateProbeCaches();
    const status = await this.getOnboardingStatus();
    return {
      ...status,
      deletedProviderId: cleanId,
      affectedSlots,
    };
  }

  async deleteProviderProfile(providerId: string): Promise<ModelOnboardingStatus> {
    const cleanId = providerId.trim();
    if (!cleanId) {
      return this.getOnboardingStatus();
    }
    return this.deleteProviderProfileWithImpact(cleanId);
  }

  async resetModels(req: ResetModelsRequest): Promise<ResetModelsResponse> {
    const mode = req.mode;
    if (mode !== 'routing_only' && mode !== 'full_local_reset') {
      throw new InvalidSlotBindingError(
        `Invalid reset mode "${String(mode)}". Expected "routing_only" or "full_local_reset".`,
        400,
      );
    }

    let clearedSlots: TaskModelSlot[] = [];
    let clearedProviderIds: string[] = [];

    await this.withDbWriteLock(async () => {
      await this.ensureRouterMetaTable();
      this.healthDbMutationsInFlight += 1;
      try {
        await this.db.transaction(async (tx) => {
          await this.lockResetGenerationInTx(tx);
          const nowMs = Date.now();
          await tx.execute(sql`
            UPDATE model_router_meta
            SET value_int = value_int + 1, updated_at = ${nowMs}
            WHERE key = 'reset_generation'
          `);

          if (mode === 'full_local_reset') {
            await tx.execute(
              sql`SELECT id FROM provider_profiles ORDER BY id FOR UPDATE`,
            );
          }

          const deletedBindings = await tx
            .delete(schema.taskModelBindings)
            .returning({ slot: schema.taskModelBindings.slot });
          clearedSlots = deletedBindings.map((r) => r.slot);

          const regRes = await tx.execute(
            sql`SELECT to_regclass('public.task_slot_modes') AS reg`,
          );
          const regRow = extractPgRows(regRes)[0];
          if (regRow?.reg) {
            await tx.execute(sql`DELETE FROM task_slot_modes`);
          }

          if (mode === 'full_local_reset') {
            const deletedProviders = await tx
              .delete(schema.providerProfiles)
              .returning({ id: schema.providerProfiles.id });
            clearedProviderIds = deletedProviders.map((r) => r.id);
          }
        });
        if (mode === 'full_local_reset') {
          this.testLedger.clear();
        }
      } finally {
        this.healthDbMutationsInFlight = Math.max(0, this.healthDbMutationsInFlight - 1);
        await this.refreshHealthDbSnapshot();
      }
    });

    this.invalidateProbeCaches();
    const status = await this.getOnboardingStatus({ refresh: true });
    return {
      ...status,
      resetMode: mode,
      clearedSlots,
      clearedProviderIds,
    };
  }

  private async executeProviderProbe(params: {
    kind: ProviderKind;
    baseUrl: string | null;
    apiKey: string | null;
    authMode: ProviderAuthMode;
    project?: string;
    location?: string;
    credentialsJson?: string;
    headers?: Record<string, string>;
    timeoutSec: number;
    modelId: string | null;
    slot?: TaskModelSlot;
    exactModelRequired: boolean;
  }): Promise<TestProviderResponse> {
    const started = Date.now();
    const checkedAt = new Date().toISOString();
    const {
      kind,
      baseUrl,
      apiKey,
      authMode,
      project,
      location,
      credentialsJson,
      headers,
      timeoutSec,
      modelId,
      slot,
      exactModelRequired,
    } = params;
    const effectiveTimeoutMs = timeoutSec * 1000;
    const isAnonymous = authMode === 'anonymous';
    const effectiveHeaders = isAnonymous ? stripAuthHeaders(headers) : headers;

    if (kind === 'gemini_api' || kind === 'vertex_adc') {
      const adapter = new GeminiProviderAdapter({
        kind,
        apiKey: isAnonymous ? null : apiKey,
        baseUrl,
        project,
        location,
        credentialsJson: isAnonymous ? undefined : credentialsJson,
        headers: effectiveHeaders,
        env: this.envSource,
      });
      return adapter.testConnection({
        modelId,
        slot,
        exactModelRequired,
      });
    }

    if (kind === 'openai_compatible') {
      const adapter = new OpenAICompatibleProviderAdapter({
        apiKey: isAnonymous ? null : apiKey,
        baseUrl,
        headers: effectiveHeaders,
        anonymous: isAnonymous,
        timeoutMs: effectiveTimeoutMs,
      });
      return adapter.testConnection({
        modelId,
        slot,
        exactModelRequired,
      });
    }

    if (kind === 'antigravity_acp') {
      const adapter = new AntigravityAcpProviderAdapter({
        agyPath: this.agyPath,
        scratchDir: this.scratchDir,
        env: this.envSource as NodeJS.ProcessEnv,
      });
      return adapter.testConnection({
        slot,
        modelId,
        exactModelRequired,
      });
    }

    if (kind === 'codex_cli') {
      const adapter = new CodexCliProviderAdapter({
        codexPath: this.codexPath,
        scratchDir: this.scratchDir,
        env: this.envSource as NodeJS.ProcessEnv,
      });
      return adapter.testConnection({
        slot,
        modelId,
        exactModelRequired,
      });
    }

    if (kind === 'pi_cli') {
      const apiKeyForLocalTest = isAnonymous ? '' : apiKey;
      const adapter = new GenericCliHarnessAdapter(
        'pi_cli',
        this.getCliOptions({
          localBaseUrl: baseUrl,
          localApiKey: apiKeyForLocalTest,
          ...(!this.piPath
            ? { localFetchFn: createOriginSafeFetch(this.localFetchFn ?? globalThis.fetch) }
            : {}),
        }),
      );
      return adapter.testConnection({
        modelId,
        slot,
        baseUrl,
        apiKey: apiKeyForLocalTest,
        timeoutSec,
        exactModelRequired,
      });
    }

    if (isCliProviderKind(kind)) {
      const adapter = new GenericCliHarnessAdapter(kind, this.getCliOptions());
      return adapter.testConnection({
        modelId,
        slot,
        exactModelRequired,
      });
    }

    const probe = embedTextsLocally(['connectivity check']);
    const ok =
      probe.vectors.length === 1 && probe.vectors[0]?.length === EMBEDDING_DIMENSIONS;
    return {
      ok,
      latencyMs: Math.max(1, Date.now() - started),
      message: ok
        ? `Local deterministic 768-d hash embedding ready (${LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID}).`
        : 'Local deterministic embedding probe failed.',
      serviceReachable: true,
      modelInCatalog: true,
      inferenceVerified: false,
      embeddingVerified: ok,
      capability: 'embedding',
      checkedAt,
      requestedModel: modelId,
      effectiveModel: ok ? LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID : null,
      downgradeReason: null,
      error: ok ? null : 'Local deterministic embedding probe failed.',
      catalogModels: [LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID],
      detectedModels: [LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID],
    };
  }

  async testProviderConnection(req: TestProviderConnectionInput): Promise<TestProviderResponse> {
    const started = Date.now();
    const checkedAt = new Date().toISOString();
    const initialResetGeneration = await this.readResetGeneration();

    let stored: typeof schema.providerProfiles.$inferSelect | undefined;
    if (req.providerId?.trim()) {
      const cleanPid = req.providerId.trim();
      const storedRows = await this.db
        .select()
        .from(schema.providerProfiles)
        .where(eq(schema.providerProfiles.id, cleanPid));
      stored = storedRows[0];
      if (!stored) {
        throw new InvalidSlotBindingError(
          `Provider profile "${cleanPid}" does not exist.`,
          400,
          'PROVIDER_NOT_FOUND',
        );
      }
      if (req.kind !== undefined && req.kind !== stored.kind) {
        throw new InvalidSlotBindingError(
          `Provider profile "${stored.id}" has kind "${stored.kind}", not "${req.kind}".`,
          400,
          'PROVIDER_KIND_MISMATCH',
        );
      }
    } else if (req.authMode === 'saved' && req.kind) {
      stored = await this.findDedupCandidate(req.kind, req.baseUrl);
    }

    const kind = req.kind ?? stored?.kind;
    if (!kind) {
      throw new InvalidSlotBindingError(
        'Provider kind is required for connectivity testing.',
        400,
        'INVALID_PROVIDER_KIND',
      );
    }

    if (req.slot && !eligibleSlotsForProviderKind(kind).includes(req.slot)) {
      const msg = `Provider kind "${kind}" cannot serve slot "${req.slot}".`;
      return {
        ok: false,
        latencyMs: 1,
        message: msg,
        error: msg,
        errorKind: 'unknown',
        serviceReachable: false,
        modelInCatalog: null,
        inferenceVerified: false,
        embeddingVerified: false,
        checkedAt,
        catalogModels: [],
        detectedModels: [],
      };
    }

    const explicitApiKey =
      typeof req.apiKey === 'string' && req.apiKey.trim().length > 0
        ? req.apiKey.trim()
        : null;
    if (explicitApiKey && !isRealEnvApiKey(explicitApiKey)) {
      throw new InvalidSlotBindingError(
        `API key "${explicitApiKey}" is a placeholder value. Provide a valid API key instead.`,
      );
    }

    const inlineHeaders = cleanHeaderRecord(req.extraConfig?.headers);

    const effectiveBaseUrl =
      req.baseUrl !== undefined
        ? req.baseUrl?.trim() || null
        : (stored?.baseUrl ?? null);

    const storedExtra = parseExtraConfig(stored?.extraConfigJson);
    const snapshot = stored
      ? {
          id: stored.id,
          kind: stored.kind,
          origin: normalizeOrigin(stored.baseUrl),
          endpoint: normalizeEndpointUrl(stored.baseUrl),
          configVersion: this.resolveStoredConfigVersion(stored),
          credentialVersion: this.resolveStoredCredentialVersion(stored),
          instanceToken: providerInstanceTokenOf(storedExtra),
          createdAtMs: stored.createdAt.getTime(),
          headers: cleanHeaderRecord(storedExtra.headers),
        }
      : null;

    const requestedModel = req.modelId?.trim() || null;
    const modelId = requestedModel || stored?.defaultModel || null;
    const exactModelRequired =
      req.exactModelRequired ??
      Boolean(
        requestedModel &&
          requestedModel !== 'default' &&
          requestedModel.toLowerCase() !== 'auto',
      );

    // W2-01 & F01/F02 Origin/kind mismatch guard: NEVER send stored key or stored auth headers to a different origin/kind!
    const targetOrigin = normalizeOrigin(effectiveBaseUrl);
    const targetEndpoint = normalizeEndpointUrl(effectiveBaseUrl);
    const storedOrigin = stored ? this.resolveStoredCredentialOrigin(stored) : null;
    const storedRowOrigin = stored ? normalizeOrigin(stored.baseUrl) : null;
    const originChanged = Boolean(
      stored &&
        (storedRowOrigin !== targetOrigin ||
          (storedOrigin !== null && storedOrigin !== targetOrigin)),
    );
    const kindChanged = Boolean(stored && stored.kind !== kind);

    const storedHasCreds = Boolean(
      stored &&
        (stored.apiKeyEncrypted ||
          storedExtra.credentialsJsonEncrypted ||
          hasAuthHeaders(storedExtra.headers)),
    );
    const canReuseStoredCreds = Boolean(
      stored &&
        storedHasCreds &&
        canAttachStoredCredentials(stored, kind, effectiveBaseUrl, 'saved') &&
        this.areAuthHeadersBoundForTarget(stored, kind, effectiveBaseUrl, 'saved'),
    );
    const effectiveAuthMode = resolveEffectiveAuthMode({
      authMode: req.authMode,
      apiKey: req.apiKey,
      extraConfig: inlineHeaders ? { headers: inlineHeaders } : undefined,
      hasExplicitProfileId: Boolean(req.providerId?.trim()),
      canReuseStoredCredentials: canReuseStoredCreds,
    });
    const canUseStoredCreds = !stored || !storedHasCreds
      ? true
      : canAttachStoredCredentials(stored, kind, effectiveBaseUrl, effectiveAuthMode) &&
        this.areAuthHeadersBoundForTarget(stored, kind, effectiveBaseUrl, effectiveAuthMode);

    if (effectiveAuthMode === 'saved' && stored && storedHasCreds && !canUseStoredCreds) {
      const mismatchMsg = `Target origin (${targetOrigin ?? 'none'}) or kind (${kind}) does not match saved credential origin (${storedOrigin ?? 'none'}) / kind (${stored.kind}). Provide a new API key or switch to anonymous mode.`;
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: mismatchMsg,
        error: mismatchMsg,
        errorKind: 'origin_mismatch',
        serviceReachable: false,
        modelInCatalog: null,
        inferenceVerified: false,
        embeddingVerified: false,
        capability: req.slot === 'embedding' ? 'embedding' : 'chat',
        checkedAt,
        requestedModel,
        effectiveModel: null,
        catalogModels: [],
        detectedModels: [],
      };
    }

    let resolvedApiKey: string | null = null;
    if (effectiveAuthMode === 'anonymous') {
      resolvedApiKey = null;
    } else if (effectiveAuthMode === 'replace') {
      resolvedApiKey = explicitApiKey;
    } else {
      // 'saved'
      if (
        stored?.apiKeyEncrypted &&
        canAttachStoredCredentials(stored, kind, effectiveBaseUrl, 'saved')
      ) {
        resolvedApiKey = decryptSecret(stored.apiKeyEncrypted, this.cryptoOptions);
      } else if (kind === 'gemini_api' && !effectiveBaseUrl) {
        resolvedApiKey = this.getEnvGeminiApiKey();
      }
    }

    const requestedTimeoutSec =
      req.timeoutSec !== undefined
        ? req.timeoutSec
        : req.extraConfig?.timeoutSec !== undefined
          ? req.extraConfig.timeoutSec
          : undefined;
    const effectiveTimeoutSec = normalizeLocalTimeoutSec(
      requestedTimeoutSec ?? storedExtra.timeoutSec,
      DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
    );

    const baseUrlForProbe =
      req.baseUrl !== undefined ? (req.baseUrl?.trim() || null) : (stored?.baseUrl ?? null);

    const credentialsJson =
      typeof req.extraConfig?.credentialsJson === 'string' &&
      req.extraConfig.credentialsJson.trim().length > 0
        ? req.extraConfig.credentialsJson.trim()
        : effectiveAuthMode === 'saved' &&
            storedExtra.credentialsJsonEncrypted &&
            canAttachStoredCredentials(stored, kind, effectiveBaseUrl, 'saved')
          ? decryptSecret(storedExtra.credentialsJsonEncrypted, this.cryptoOptions)
          : undefined;

    // R2-01: NEVER read storedExtra.headers on anonymous, originChanged, kindChanged, or req.apiKey === null
    let effectiveHeaders: Record<string, string> | undefined;
    if (
      effectiveAuthMode === 'anonymous' ||
      originChanged ||
      kindChanged ||
      req.apiKey === null
    ) {
      effectiveHeaders =
        effectiveAuthMode === 'anonymous'
          ? stripAuthHeaders(inlineHeaders)
          : inlineHeaders;
    } else if (effectiveAuthMode === 'replace') {
      const nonAuthStored =
        stored &&
        this.areAuthHeadersBoundForTarget(stored, kind, effectiveBaseUrl, 'saved')
          ? stripAuthHeaders(storedExtra.headers)
          : undefined;
      effectiveHeaders = inlineHeaders
        ? { ...(nonAuthStored ?? {}), ...inlineHeaders }
        : nonAuthStored;
    } else {
      const safeStored =
        stored &&
        this.areAuthHeadersBoundForTarget(stored, kind, effectiveBaseUrl, 'saved')
          ? storedExtra.headers
          : undefined;
      effectiveHeaders = inlineHeaders
        ? { ...(safeStored ?? {}), ...inlineHeaders }
        : safeStored;
    }

    const result = await this.executeProviderProbe({
      kind,
      baseUrl: baseUrlForProbe,
      apiKey: resolvedApiKey,
      authMode: effectiveAuthMode,
      project: req.extraConfig?.project ?? storedExtra.project,
      location: req.extraConfig?.location ?? storedExtra.location,
      credentialsJson,
      headers: effectiveHeaders,
      timeoutSec: effectiveTimeoutSec,
      modelId,
      slot: req.slot,
      exactModelRequired,
    });

    const credFp = computeCredentialFingerprint({
      kind,
      apiKey: resolvedApiKey,
      credentialsJson: credentialsJson ?? null,
      headers: effectiveHeaders,
    });
    if ((await this.readResetGeneration()) === initialResetGeneration) {
      this.recordTestLedgerResult({
        kind,
        endpoint: targetEndpoint,
        credFingerprint: credFp,
        requestedModel: modelId,
        result,
      });
    }

    const hasInlineCredOverride = Boolean(
      explicitApiKey ||
        hasAuthHeaders(inlineHeaders) ||
        (typeof req.extraConfig?.credentialsJson === 'string' &&
          req.extraConfig.credentialsJson.trim().length > 0),
    );
    // R3-03: only write back when the effective request headers (ALL custom
    // headers, not just auth) equal the persisted ones; a temporary override such
    // as `X-Tenant: other` must never touch the saved credential's proof.
    const headersMatchStored =
      snapshot !== null &&
      headerRecordsEqual(effectiveHeaders, snapshot.headers);
    const shouldWriteBack = Boolean(
      snapshot &&
        effectiveAuthMode === 'saved' &&
        !hasInlineCredOverride &&
        headersMatchStored &&
        kind === snapshot.kind &&
        targetOrigin === snapshot.origin &&
        targetEndpoint === snapshot.endpoint,
    );

    if (shouldWriteBack && snapshot) {
      await this.withDbWriteLock(async () => {
        await this.ensureRouterMetaTable();
        this.healthDbMutationsInFlight += 1;
        try {
          await this.db.transaction(async (tx) => {
            const curResetGen = await this.lockResetGenerationInTx(tx);
            if (curResetGen !== initialResetGeneration) {
              return;
            }
            await tx.execute(
              sql`SELECT id FROM provider_profiles WHERE id = ${snapshot.id} FOR UPDATE`,
            );
            const [current] = await tx
              .select()
              .from(schema.providerProfiles)
              .where(eq(schema.providerProfiles.id, snapshot.id));
            if (!current) return;

            // R3-04/R3-06: a delete + same-ID recreate resets versions to 1/1;
            // discard the late result unless this is still the original instance.
            const curToken = providerInstanceTokenOf(
              parseExtraConfig(current.extraConfigJson),
            );
            const sameInstance =
              snapshot.instanceToken !== null
                ? curToken === snapshot.instanceToken
                : current.createdAt.getTime() === snapshot.createdAtMs;
            if (!sameInstance) return;

            const curConfigVer = this.resolveStoredConfigVersion(current);
            const curCredVer = this.resolveStoredCredentialVersion(current);
            const curOrigin = normalizeOrigin(current.baseUrl);
            const curEndpoint = normalizeEndpointUrl(current.baseUrl);
            if (
              curConfigVer !== snapshot.configVersion ||
              curCredVer !== snapshot.credentialVersion ||
              current.kind !== snapshot.kind ||
              curOrigin !== snapshot.origin ||
              curEndpoint !== snapshot.endpoint
            ) {
              return;
            }

            const curExtra = parseExtraConfig(current.extraConfigJson);
            const nextExtra: InternalProviderExtraConfigJson = { ...curExtra };
            const errText = result.ok
              ? null
              : (result.error ?? result.message ?? 'Connection check failed');
            nextExtra.lastTestError = errText;
            nextExtra.lastTestDetail = errText;
            nextExtra.lastTestErrorKind = result.ok
              ? null
              : (result.errorKind ?? 'unknown');
            nextExtra.lastTestOrigin = targetOrigin;
            nextExtra.lastTestEndpoint = targetEndpoint;
            nextExtra.lastTestCredentialVersion = snapshot.credentialVersion;

            if (result.ok) {
              this.applyVerifiedOutcomesToExtra({
                extra: nextExtra,
                kind,
                baseUrl: effectiveBaseUrl,
                credVersion: snapshot.credentialVersion,
                outcomes: [{ res: result, requestedModel: result.requestedModel ?? modelId }],
              });
            } else {
              const existingVerified = Array.isArray(curExtra.verifiedModels)
                ? [...curExtra.verifiedModels]
                : [];
              if (result.requestedModel) {
                nextExtra.verifiedModels = existingVerified.filter(
                  (m) => m !== result.requestedModel,
                );
                if (curExtra.verifiedModelsByCapability) {
                  nextExtra.verifiedModelsByCapability = {
                    text: (curExtra.verifiedModelsByCapability.text ?? []).filter(
                      (m) => m !== result.requestedModel,
                    ),
                    embedding: (
                      curExtra.verifiedModelsByCapability.embedding ?? []
                    ).filter((m) => m !== result.requestedModel),
                  };
                }
              }
              const isEndpointOrCredFail =
                result.errorKind !== 'model_not_found' &&
                result.errorKind !== 'model_mismatch';
              if (
                isEndpointOrCredFail ||
                !result.requestedModel ||
                curExtra.verifiedModel === result.requestedModel
              ) {
                nextExtra.verifiedOrigin = null;
                nextExtra.verifiedEndpoint = null;
                nextExtra.verifiedKind = null;
                delete nextExtra.verifiedCredentialVersion;
                nextExtra.verifiedModel = null;
                nextExtra.verifiedCapabilities = [];
                if (isEndpointOrCredFail || !result.requestedModel) {
                  delete nextExtra.verifiedModelsByCapability;
                }
              }
            }

            await tx
              .update(schema.providerProfiles)
              .set({
                lastTestedAt: new Date(),
                lastTestOk: result.ok,
                extraConfigJson: nextExtra,
                updatedAt: new Date(),
              })
              .where(eq(schema.providerProfiles.id, snapshot.id));
          });
        } finally {
          this.healthDbMutationsInFlight = Math.max(0, this.healthDbMutationsInFlight - 1);
          await this.refreshHealthDbSnapshot();
        }
      });
      if (snapshot.kind === 'pi_cli') {
        this.invalidateProbeCaches();
      }
    }

    return result;
  }

  async generateStructured<T>(
    input: StructuredGenerateInput<T>,
  ): Promise<{ data: T; providerId: string; modelId: string }> {
    let target = await this.resolveSlotTarget(input.slot);
    let effectiveInput = input;

    if (
      !target &&
      input.slot === 'multimodal_ingest' &&
      (!input.attachments || input.attachments.length === 0)
    ) {
      target = await this.resolveSlotTarget('fast_extract');
      if (target) {
        effectiveInput = { ...input, slot: 'fast_extract' };
      }
    }

    if (!target) {
      throw new ModelNotConfiguredError(input.slot);
    }

    if (target.providerKind === 'gemini_api' || target.providerKind === 'vertex_adc') {
      const adapter = new GeminiProviderAdapter({
        kind: target.providerKind,
        apiKey: target.apiKey,
        baseUrl: target.baseUrl,
        project: target.extraConfig.project,
        location: target.extraConfig.location,
        credentialsJson: target.extraConfig.credentialsJson,
        headers: target.extraConfig.headers,
        env: this.envSource,
      });
      const data = await adapter.generateStructured(target.modelId, effectiveInput);
      return {
        data,
        providerId: target.providerId,
        modelId: target.modelId,
      };
    }

    if (target.providerKind === 'openai_compatible') {
      const timeoutMs = target.extraConfig.timeoutSec
        ? normalizeLocalTimeoutSec(target.extraConfig.timeoutSec) * 1000
        : undefined;
      const adapter = new OpenAICompatibleProviderAdapter({
        apiKey: target.apiKey,
        baseUrl: target.baseUrl,
        headers: target.extraConfig.headers,
        ...(timeoutMs ? { timeoutMs } : {}),
      });
      const data = await adapter.generateStructured(target.modelId, effectiveInput);
      return {
        data,
        providerId: target.providerId,
        modelId: target.modelId,
      };
    }

    if (target.providerKind === 'pi_cli' && normalizeLocalBaseUrl(target.baseUrl)) {
      const timeoutMs =
        normalizeLocalTimeoutSec(
          target.extraConfig.timeoutSec,
          DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
        ) * 1000;
      const adapter = new OpenAICompatibleProviderAdapter({
        apiKey: target.apiKey,
        baseUrl: target.baseUrl,
        headers: target.extraConfig.headers,
        timeoutMs,
        ...(this.localFetchFn ? { fetchFn: this.localFetchFn } : {}),
      });
      const data = await adapter.generateStructured(target.modelId, effectiveInput);
      return {
        data,
        providerId: target.providerId,
        modelId: target.modelId,
      };
    }

    if (target.providerKind === 'antigravity_acp') {
      const agyAdapter = new AntigravityAcpProviderAdapter({
        agyPath: this.agyPath,
        scratchDir: this.scratchDir,
        env: this.envSource as NodeJS.ProcessEnv,
      });
      const data = await agyAdapter.generateStructured(target.modelId, effectiveInput);
      return {
        data,
        providerId: target.providerId,
        modelId: target.modelId,
      };
    }

    if (target.providerKind === 'codex_cli') {
      const codexAdapter = new CodexCliProviderAdapter({
        codexPath: this.codexPath,
        scratchDir: this.scratchDir,
        env: this.envSource as NodeJS.ProcessEnv,
      });
      const data = await codexAdapter.generateStructured(target.modelId, effectiveInput);
      return {
        data,
        providerId: target.providerId,
        modelId: target.modelId,
      };
    }

    if (isCliProviderKind(target.providerKind)) {
      const cliTimeoutMs = target.extraConfig.timeoutSec
        ? normalizeLocalTimeoutSec(target.extraConfig.timeoutSec) * 1000
        : undefined;
      const cliAdapter = new GenericCliHarnessAdapter(
        target.providerKind,
        this.getCliOptions(cliTimeoutMs ? { execTimeoutMs: cliTimeoutMs } : undefined),
      );
      const data = await cliAdapter.generateStructured(target.modelId, effectiveInput);
      return {
        data,
        providerId: target.providerId,
        modelId: target.modelId,
      };
    }

    throw new ModelNotConfiguredError(
      input.slot,
      `Provider kind "${target.providerKind}" does not support structured text generation.`,
    );
  }

  async runAgentTurn(input: AgentTurnDispatchInput): Promise<AgentTurnDispatchResult> {
    const candidateSlots = input.preferredSlots ?? ['deep_reasoning', 'fast_extract'];
    let target: ResolvedSlotTarget | null = null;
    for (const slot of candidateSlots) {
      target = await this.resolveSlotTarget(slot);
      if (target) break;
    }
    if (!target) {
      throw new ModelNotConfiguredError(candidateSlots[0] ?? 'deep_reasoning');
    }

    if (target.providerKind === 'antigravity_acp') {
      const adapter = new AntigravityAcpProviderAdapter({
        agyPath: this.agyPath,
        scratchDir: this.scratchDir,
        env: this.envSource as NodeJS.ProcessEnv,
      });
      const mcpServers: AcpMcpServerLaunchSpec[] = input.mcpServer
        ? [
            {
              name: input.mcpServer.name,
              command: input.mcpServer.command,
              args: input.mcpServer.args,
              env: input.mcpServer.env
                ? Object.entries(input.mcpServer.env).map(([name, value]) => ({ name, value }))
                : undefined,
            },
          ]
        : [];
      const res = await adapter.runAgentTurn({
        systemInstruction: input.systemInstruction,
        userPrompt: input.userPrompt,
        cwd: input.cwd,
        modelId: target.modelId,
        mcpServers,
        signal: input.signal,
        onTextDelta: input.onTextDelta,
        onToolUpdate: input.onExternalToolUpdate,
        onPlanUpdate: input.onExternalPlanUpdate,
      });
      return {
        handled: true,
        providerKind: target.providerKind,
        providerId: target.providerId,
        modelId: target.modelId,
        replyText: res.replyText,
        toolCallCount: 0,
      };
    }

    if (target.providerKind === 'codex_cli') {
      const adapter = new CodexCliProviderAdapter({
        codexPath: this.codexPath,
        scratchDir: this.scratchDir,
        env: this.envSource as NodeJS.ProcessEnv,
      });
      const res = await adapter.runAgentTurn({
        systemInstruction: input.systemInstruction,
        userPrompt: input.userPrompt,
        cwd: input.cwd,
        modelId: target.modelId,
        mcpServers: input.mcpServer ? [input.mcpServer] : [],
        signal: input.signal,
        hasExternalSideEffects: input.hasExternalSideEffects,
        onTextDelta: input.onTextDelta,
      });
      return {
        handled: true,
        providerKind: target.providerKind,
        providerId: target.providerId,
        modelId: target.modelId,
        replyText: res.replyText,
        toolCallCount: 0,
      };
    }

    if (target.providerKind === 'pi_cli' && normalizeLocalBaseUrl(target.baseUrl)) {
      const timeoutMs =
        normalizeLocalTimeoutSec(
          target.extraConfig.timeoutSec,
          DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
        ) * 1000;
      const openaiAdapter = new OpenAICompatibleProviderAdapter({
        apiKey: target.apiKey,
        baseUrl: target.baseUrl,
        headers: target.extraConfig.headers,
        timeoutMs,
        ...(this.localFetchFn ? { fetchFn: this.localFetchFn } : {}),
      });
      const res = await openaiAdapter.generateAgentToolLoop({
        modelId: target.modelId,
        systemInstruction: input.systemInstruction,
        userPrompt: input.userPrompt,
        tools: input.tools,
        maxSteps: input.maxSteps,
        signal: input.signal,
        onToolCall: input.onToolCall,
        onTextDelta: input.onTextDelta,
      });
      return {
        handled: !res.unsupportedFallback,
        unsupportedFallback: res.unsupportedFallback,
        providerKind: target.providerKind,
        providerId: target.providerId,
        modelId: target.modelId,
        replyText: res.replyText,
        toolCallCount: res.toolCallCount,
      };
    }

    if (isCliProviderKind(target.providerKind)) {
      const cliTimeoutMs = target.extraConfig.timeoutSec
        ? normalizeLocalTimeoutSec(target.extraConfig.timeoutSec) * 1000
        : undefined;
      const adapter = new GenericCliHarnessAdapter(
        target.providerKind,
        this.getCliOptions(cliTimeoutMs ? { execTimeoutMs: cliTimeoutMs } : undefined),
      );
      const res = await adapter.runAgentTurn({
        systemInstruction: input.systemInstruction,
        userPrompt: input.userPrompt,
        cwd: input.cwd,
        modelId: target.modelId,
        signal: input.signal,
        onTextDelta: input.onTextDelta,
      });
      return {
        handled: true,
        providerKind: target.providerKind,
        providerId: target.providerId,
        modelId: target.modelId,
        replyText: res.replyText,
        toolCallCount: 0,
      };
    }

    if (target.providerKind === 'gemini_api' || target.providerKind === 'vertex_adc') {
      const adapter = new GeminiProviderAdapter({
        kind: target.providerKind,
        apiKey: target.apiKey,
        baseUrl: target.baseUrl,
        project: target.extraConfig.project,
        location: target.extraConfig.location,
        credentialsJson: target.extraConfig.credentialsJson,
        headers: target.extraConfig.headers,
        env: this.envSource,
      });
      const res = await adapter.generateAgentToolLoop({
        modelId: target.modelId,
        systemInstruction: input.systemInstruction,
        userPrompt: input.userPrompt,
        tools: input.tools,
        maxSteps: input.maxSteps,
        signal: input.signal,
        onToolCall: input.onToolCall,
        onTextDelta: input.onTextDelta,
      });
      return {
        handled: true,
        providerKind: target.providerKind,
        providerId: target.providerId,
        modelId: target.modelId,
        replyText: res.replyText,
        toolCallCount: res.toolCallCount,
      };
    }

    if (target.providerKind === 'openai_compatible') {
      const timeoutMs = target.extraConfig.timeoutSec
        ? normalizeLocalTimeoutSec(target.extraConfig.timeoutSec) * 1000
        : undefined;
      const openaiAdapter = new OpenAICompatibleProviderAdapter({
        apiKey: target.apiKey,
        baseUrl: target.baseUrl,
        headers: target.extraConfig.headers,
        ...(timeoutMs ? { timeoutMs } : {}),
      });
      const res = await openaiAdapter.generateAgentToolLoop({
        modelId: target.modelId,
        systemInstruction: input.systemInstruction,
        userPrompt: input.userPrompt,
        tools: input.tools,
        maxSteps: input.maxSteps,
        signal: input.signal,
        onToolCall: input.onToolCall,
        onTextDelta: input.onTextDelta,
      });
      return {
        handled: !res.unsupportedFallback,
        unsupportedFallback: res.unsupportedFallback,
        providerKind: target.providerKind,
        providerId: target.providerId,
        modelId: target.modelId,
        replyText: res.replyText,
        toolCallCount: res.toolCallCount,
      };
    }

    throw new ModelNotConfiguredError(
      candidateSlots[0] ?? 'deep_reasoning',
      `Provider kind "${target.providerKind}" does not support agent turns.`,
    );
  }

  async embedTexts(
    texts: string[],
    opts?: { isQuery?: boolean },
  ): Promise<{ vectors: number[][]; modelId: string; embeddingSpaceId: string }> {
    const slotModes = await this.readSlotModes();
    if (slotModes.embedding === 'disabled') {
      throw new ModelNotConfiguredError(
        'embedding',
        'Embedding slot is explicitly disabled.',
      );
    }
    const target = await this.resolveSlotTarget('embedding');
    if (!target || target.providerKind === 'local_deterministic') {
      if (target?.providerKind === 'local_deterministic' || this.enableLocalEmbeddingFallback) {
        return embedTextsLocally(texts);
      }
      throw new ModelNotConfiguredError('embedding');
    }

    const modelId = target.modelId;
    const envEndpointMap: Record<ProviderKind, string | undefined> = {
      gemini_api: this.envSource.GOOGLE_GEMINI_BASE_URL ?? process.env.GOOGLE_GEMINI_BASE_URL,
      vertex_adc: this.envSource.GOOGLE_VERTEX_BASE_URL ?? process.env.GOOGLE_VERTEX_BASE_URL,
      openai_compatible: this.envSource.OPENAI_BASE_URL ?? process.env.OPENAI_BASE_URL,
      antigravity_acp: undefined,
      codex_cli: undefined,
      pi_cli: undefined,
      claude_cli: undefined,
      dsh_cli: undefined,
      local_deterministic: undefined,
    };
    const envEndpoint = envEndpointMap[target.providerKind]?.trim();
    const vertexProject =
      target.providerKind === 'vertex_adc'
        ? target.extraConfig.project ||
          this.envSource.GOOGLE_CLOUD_PROJECT ||
          this.envSource.GCLOUD_PROJECT
        : undefined;
    const vertexLocation =
      target.providerKind === 'vertex_adc'
        ? target.extraConfig.location || this.envSource.GOOGLE_CLOUD_LOCATION || 'us-central1'
        : undefined;
    const embeddingSpaceId = crypto
      .createHash('sha256')
      .update(
        JSON.stringify([
          target.providerKind,
          target.providerId,
          target.baseUrl || envEndpoint,
          vertexProject?.trim(),
          vertexLocation?.trim(),
          modelId,
        ]),
      )
      .digest('hex');
    if (texts.length === 0) return { vectors: [], modelId, embeddingSpaceId };

    if (target.providerKind === 'gemini_api' || target.providerKind === 'vertex_adc') {
      const adapter = new GeminiProviderAdapter({
        kind: target.providerKind,
        apiKey: target.apiKey,
        baseUrl: target.baseUrl,
        project: target.extraConfig.project,
        location: target.extraConfig.location,
        credentialsJson: target.extraConfig.credentialsJson,
        headers: target.extraConfig.headers,
        env: this.envSource,
      });
      const vectors = await adapter.embedTexts(target.modelId, texts, opts);
      return { vectors, modelId, embeddingSpaceId };
    }

    if (target.providerKind === 'openai_compatible') {
      const adapter = new OpenAICompatibleProviderAdapter({
        apiKey: target.apiKey,
        baseUrl: target.baseUrl,
        headers: target.extraConfig.headers,
      });
      const vectors = await adapter.embedTexts(target.modelId, texts);
      return { vectors, modelId, embeddingSpaceId };
    }

    if (this.enableLocalEmbeddingFallback) {
      return embedTextsLocally(texts);
    }

    throw new ModelNotConfiguredError(
      'embedding',
      `Provider kind "${target.providerKind}" does not support embedding vectors.`,
    );
  }
}

export function createModelRouter(options: CreateModelRouterOptions): ModelRouter {
  return new ModelRouter(options);
}
