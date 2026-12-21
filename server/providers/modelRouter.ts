import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import {
  ALL_TASK_MODEL_SLOTS, type ActiveConversationEngineDTO, type AntigravityAcpStatus, type CliHarnessId,
  type CliHarnessStatus, type CodexCliStatus, type DeleteProviderResponse, type EmbeddingStatusDTO,
  type GoogleComplianceNotice, type LocalDeployStatusDTO, type ModelOnboardingStatus, type ModelProbeDiagnosticsDTO,
  type ParserServiceStatus, type ProviderAuthMode, type ProviderExtraConfigJson, type ProviderKind,
  type ProviderProfileDTO, type ProviderUnverifiedDraftStored, type ProviderUnverifiedDraftSummary,
  type ResetModelsRequest, type ResetModelsResponse, type SlotBindingMode, type TaskModelBindingDTO,
  type TaskModelSlot, type TestProviderErrorKind, type TestProviderRequest, type TestProviderResponse,
  type UpdateBindingsRequest, type UpsertProviderRequest,
} from '../../src/domain/apiTypes';
import type { AppDatabase } from '../db/client';
import * as schema from '../db/schema';
import {
  buildMultimodalPlanContext, computePlannedParserRoute, getHostCliVisionCacheGeneration,
  invalidateHostCliVisionStatusCache,
} from '../parsers/ppStructureV3Parser';
import {
  EMBEDDING_DIMENSIONS, ModelNotConfiguredError, type ModelRouterInterface, type MultimodalPlanContext,
  type ParserStatusProbeOptions, type StructuredGenerateInput,
} from '../skills/types';
import { AntigravityAcpProviderAdapter, getAntigravityAcpStatus, type AcpMcpServerLaunchSpec } from './antigravityAcpProvider';
import {
  CLI_ELIGIBLE_SLOTS, GenericCliHarnessAdapter, detectAllCliHarnesses, detectCliHarness,
  harnessIdForProviderKind, isCliProviderKind, selectPreferredReadyHarness, type CliHarnessOptions,
} from './cliHarnessRegistry';
import { CodexCliProviderAdapter, getCodexCliStatus, type CodexAgentMcpServerConfig } from './codexCliProvider';
import { decryptSecret, encryptSecret, maskApiKey, type SecretCryptoOptions } from './crypto';
import { GeminiProviderAdapter, validateVertexCredentialsJson } from './geminiProvider';
import {
  DEFAULT_LOCAL_DEPLOY_BASE_URL, DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC, normalizeLocalBaseUrl,
  normalizeLocalTimeoutSec, normalizeOrigin, readLocalDeployAutoConfig, resolveAndProbeLocalDeploy,
  scrubSecretFromMessage, type ResolvedLocalDeployProbe,
} from './localDeployConfig';
import { LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID, LOCAL_DETERMINISTIC_EMBEDDING_SPACE_ID, embedTextsLocally } from './localEmbedding';
import {
  OpenAICompatibleProviderAdapter, createOriginSafeFetch, hasAuthHeaders, isAuthHeaderName, stripAuthHeaders,
} from './openaiCompatibleProvider';
import { buildTestResponse, makeAbortError } from './providerShared';

export { normalizeOrigin, isAuthHeaderName, stripAuthHeaders, hasAuthHeaders };

type ProviderRow = typeof schema.providerProfiles.$inferSelect;
type BindingRow = typeof schema.taskModelBindings.$inferSelect;
type DbTx = Parameters<Parameters<AppDatabase['transaction']>[0]>[0];
type SlotModesMap = Partial<Record<TaskModelSlot, SlotBindingMode>>;
type VerificationOutcome = { res: TestProviderResponse; requestedModel?: string | null };

export function normalizeEndpointUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    // Preserve internal slashes, query, and fragment; fold at most one trailing slash (R3-02).
    return `${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/$/, '')}${parsed.search}${parsed.hash}`;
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
  if (req.authMode === 'anonymous' || req.authMode === 'replace' || req.authMode === 'saved') return req.authMode;
  if ((typeof req.apiKey === 'string' && req.apiKey.trim().length > 0) || hasAuthHeaders(req.extraConfig?.headers)) return 'replace';
  if (req.apiKey === null) return 'anonymous';
  if (typeof req.apiKey === 'string' && req.apiKey.trim().length === 0) {
    return req.hasExplicitProfileId && req.canReuseStoredCredentials ? 'saved' : 'anonymous';
  }
  return 'saved';
}

export function isOriginScopedProviderKind(kind: ProviderKind, baseUrl?: string | null, extra?: ProviderExtraConfigJson | null): boolean {
  if (kind === 'openai_compatible' || kind === 'pi_cli') return true;
  return kind === 'gemini_api' && Boolean(baseUrl?.trim() || extra?.credentialOrigin?.trim() || extra?.authHeadersOrigin?.trim());
}

const isUrlBasedKind = (kind: ProviderKind, baseUrl?: string | null, extra?: ProviderExtraConfigJson | null): boolean =>
  isOriginScopedProviderKind(kind, baseUrl, extra) || (kind === 'gemini_api' && Boolean(baseUrl?.trim()));

export function canAttachStoredCredentials(
  row: { kind: ProviderKind; baseUrl?: string | null; apiKeyEncrypted?: string | null; extraConfigJson?: ProviderExtraConfigJson | null } | null | undefined,
  targetKind: ProviderKind,
  targetBaseUrl?: string | null,
  authMode: ProviderAuthMode = 'saved',
): boolean {
  if (!row || authMode === 'anonymous' || authMode === 'replace' || row.kind !== targetKind) return false;
  const extra: ProviderExtraConfigJson = row.extraConfigJson && typeof row.extraConfigJson === 'object' ? row.extraConfigJson : {};
  if (extra.credentialKind && extra.credentialKind !== targetKind) return false;
  if (!isUrlBasedKind(targetKind, targetBaseUrl, extra) && !(targetKind === 'gemini_api' && row.baseUrl?.trim())) return true;
  const targetOrigin = normalizeOrigin(targetBaseUrl);
  const rowOrigin = normalizeOrigin(row.baseUrl);
  const credOrigin =
    extra.credentialOrigin === null
      ? null
      : typeof extra.credentialOrigin === 'string' && extra.credentialOrigin.trim()
        ? normalizeOrigin(extra.credentialOrigin) ?? extra.credentialOrigin.trim().toLowerCase()
        : rowOrigin;
  return Boolean(targetOrigin && rowOrigin && credOrigin && rowOrigin === targetOrigin && credOrigin === targetOrigin);
}

export function isVirtualProviderId(id: string | null | undefined): boolean {
  return typeof id === 'string' && /^(?:local:deterministic|env:|cli:|builtin:)/.test(id.trim());
}

export class InvalidSlotBindingError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  constructor(message: string, statusCode = 400, code = 'INVALID_SLOT_BINDING') {
    super(message);
    this.name = 'InvalidSlotBindingError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface ProbeStateSnapshot {
  key: string;
  checkedAtMs: number;
  probeSeq?: number;
  checkedAt: string;
  codexCli: CodexCliStatus;
  antigravityAcp: AntigravityAcpStatus;
  localProbe: ResolvedLocalDeployProbe;
  cliHarnesses: CliHarnessStatus[];
  parserService?: ParserServiceStatus;
  parserProbeError?: string | null;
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
  enableEnvFallback?: boolean;
  enableCliAutoDetect?: boolean;
  enableLocalEmbeddingFallback?: boolean;
  getParserStatus?: (opts?: ParserStatusProbeOptions) => Promise<ParserServiceStatus>;
  beforeCommitHook?: (info: { op: string }) => Promise<void> | void;
}

export type TestProviderConnectionInput = Omit<TestProviderRequest, 'kind'> & {
  kind?: ProviderKind;
  extraConfig?: NonNullable<TestProviderRequest['extraConfig']> & { headers?: Record<string, string> };
};

export interface AgentTurnDispatchInput {
  preferredSlots?: ReadonlyArray<Exclude<TaskModelSlot, 'embedding'>>;
  systemInstruction: string;
  userPrompt: string;
  cwd: string;
  tools: Array<{ name: string; description: string; parametersJsonSchema: Record<string, unknown> }>;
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
  getOnboardingStatus(opts?: { refresh?: boolean; probeMode?: 'stale-snapshot'; carryProbeState?: ProbeStateSnapshot | null }): Promise<ModelOnboardingStatus>;
  upsertProviderProfile(req: UpsertProviderRequest, opts?: { requireVerification?: boolean }): Promise<ModelOnboardingStatus>;
  updateSlotBindings(req: UpdateBindingsRequest, opts?: { requireVerification?: boolean }): Promise<ModelOnboardingStatus>;
  promoteUnverifiedDraft(providerId: string, opts?: { requireVerification?: boolean }): Promise<ModelOnboardingStatus>;
  discardUnverifiedDraft(providerId: string): Promise<ModelOnboardingStatus>;
  deleteProviderProfile(providerId: string): Promise<ModelOnboardingStatus>;
  deleteProviderProfileWithImpact(providerId: string): Promise<DeleteProviderResponse>;
  clearProviderCredential(providerId: string): Promise<ModelOnboardingStatus>;
  resetModels(req: ResetModelsRequest): Promise<ResetModelsResponse>;
  testProviderConnection(req: TestProviderConnectionInput): Promise<TestProviderResponse>;
  getCodexCliStatus(): Promise<CodexCliStatus>;
  getAntigravityAcpStatus(): Promise<AntigravityAcpStatus>;
  getCliHarnessesStatus(opts?: { refresh?: boolean }): Promise<CliHarnessStatus[]>;
  getCliHarnessesStatusSnapshot?(opts?: { refresh?: boolean }): Promise<{ harnesses: CliHarnessStatus[]; checkedAtMs: number }>;
  resolveMultimodalSlotPlan?(slot: TaskModelBindingDTO, providers?: ReadonlyArray<{ id: string; baseUrl: string | null }>): Promise<MultimodalPlanContext>;
  getFastHealthConfiguredSummary(): Promise<FastHealthConfiguredSummary>;
  getSlotProviderKind(slot: TaskModelSlot): Promise<ProviderKind | null>;
  runAgentTurn(input: AgentTurnDispatchInput): Promise<AgentTurnDispatchResult>;
}

const PLACEHOLDER_API_KEYS = new Set([
  '', 'my_gemini_api_key', 'your_api_key', 'your_gemini_api_key', 'your_openai_api_key',
  'replace_me', 'changeme', 'placeholder', 'insert_api_key_here',
]);

function isRealEnvApiKey(raw: string | undefined): raw is string {
  const trimmed = raw?.trim() ?? '';
  return Boolean(trimmed && !PLACEHOLDER_API_KEYS.has(trimmed.toLowerCase()) && !/^<.*>$/.test(trimmed));
}

function detectPassiveVertexAdc(env: Record<string, string | undefined>): boolean {
  if (!(env.GOOGLE_CLOUD_PROJECT?.trim() || env.GCLOUD_PROJECT?.trim())) return false;
  const explicitAdc = env.GOOGLE_APPLICATION_CREDENTIALS?.trim() || env.google_application_credentials?.trim();
  if (explicitAdc && fs.existsSync(explicitAdc)) return true;
  if (env.GOOGLE_GENAI_USE_VERTEXAI?.trim().toLowerCase() === 'true') return true;
  const home = env.HOME?.trim() || os.homedir();
  const cfgDir = env.CLOUDSDK_CONFIG?.trim() || (process.platform === 'win32' ? env.APPDATA && path.join(env.APPDATA, 'gcloud') : home && path.join(home, '.config', 'gcloud'));
  return Boolean(cfgDir && fs.existsSync(path.join(cfgDir, 'application_default_credentials.json')));
}

export function eligibleSlotsForProviderKind(kind: ProviderKind): TaskModelSlot[] {
  if (isCliProviderKind(kind)) return [...CLI_ELIGIBLE_SLOTS];
  return kind === 'local_deterministic' ? ['embedding'] : [...ALL_TASK_MODEL_SLOTS];
}

function assertSlotCompatibleWithKind(slot: TaskModelSlot, kind: ProviderKind, label: string): void {
  const eligible = eligibleSlotsForProviderKind(kind);
  if (eligible.includes(slot)) return;
  throw slotErr(
    kind === 'local_deterministic'
      ? `Provider "${label}" (${kind}) cannot be bound to slot "${slot}". Local deterministic embeddings only support the "embedding" slot.`
      : `Provider "${label}" (${kind}) cannot be bound to slot "${slot}". `
        + `CLI providers (${kind}) support text-only reasoning slots (${eligible.join(', ')}); use Gemini or an OpenAI-compatible provider for "${slot}".`,
  );
}

const isLegacyRemovedProviderKind = (kind: unknown): boolean => String(kind ?? '') === 'gemini_cli';
const isSingletonProviderKind = (kind: ProviderKind): boolean =>
  ['codex_cli', 'antigravity_acp', 'claude_cli', 'dsh_cli', 'pi_cli', 'vertex_adc', 'local_deterministic'].includes(kind);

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
  extraConfig: { project?: string; location?: string; credentialsJson?: string; headers?: Record<string, string>; timeoutSec?: number };
}

function defaultEnvModelForSlot(kind: 'gemini_api' | 'vertex_adc' | 'openai_compatible', slot: TaskModelSlot): string {
  if (kind === 'openai_compatible') {
    return slot === 'embedding' ? 'text-embedding-3-small' : slot === 'fast_extract' ? 'gpt-4o-mini' : 'gpt-4o';
  }
  return slot === 'embedding' ? (kind === 'vertex_adc' ? 'gemini-embedding-001' : 'gemini-embedding-2') : 'gemini-helium';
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

type InternalDraft = ProviderUnverifiedDraftStored & { draftId?: string; draftVersion?: number };
type InternalExtra = ProviderExtraConfigJson & {
  instanceToken?: string;
  verifiedEndpoint?: string | null;
  lastTestEndpoint?: string | null;
  verifiedModelsByCapability?: { text?: string[]; embedding?: string[] };
  lastDraftVersion?: number;
  unverifiedDraft?: InternalDraft | null;
};

const sha256Hex = (raw: string) => crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
const parseExtra = (raw: unknown): InternalExtra =>
  raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as InternalExtra) } : {};
const instanceTokenOf = (extra: InternalExtra): string | null =>
  typeof extra.instanceToken === 'string' && extra.instanceToken.trim() ? extra.instanceToken : null;

const isUrlScopedKind = (kind: ProviderKind, baseUrl: string | null | undefined, extra?: ProviderExtraConfigJson | null): boolean =>
  isUrlBasedKind(kind, baseUrl, extra) || (kind === 'gemini_api' && Boolean(baseUrl?.trim()));

function clearVerificationState(extra: InternalExtra): void {
  Object.assign(extra, {
    verifiedOrigin: null, verifiedEndpoint: null, verifiedKind: null, verifiedModel: null,
    verifiedCapabilities: [], verifiedModels: [], lastTestError: null, lastTestDetail: null,
    lastTestErrorKind: null, lastTestOrigin: null, lastTestEndpoint: null,
  });
  delete extra.verifiedCredentialVersion;
  delete extra.verifiedModelsByCapability;
  delete extra.lastTestCredentialVersion;
}

function applyTestFailureToExtra(
  ce: InternalExtra,
  nextExtra: InternalExtra,
  result: TestProviderResponse,
): void {
  if (result.requestedModel) {
    nextExtra.verifiedModels = (Array.isArray(ce.verifiedModels) ? ce.verifiedModels : []).filter((m) => m !== result.requestedModel);
    if (ce.verifiedModelsByCapability) {
      nextExtra.verifiedModelsByCapability = {
        text: (ce.verifiedModelsByCapability.text ?? []).filter((m) => m !== result.requestedModel),
        embedding: (ce.verifiedModelsByCapability.embedding ?? []).filter((m) => m !== result.requestedModel),
      };
    }
  }
  const isEndpointFail = result.errorKind !== 'model_not_found' && result.errorKind !== 'model_mismatch';
  if (isEndpointFail || !result.requestedModel || ce.verifiedModel === result.requestedModel) {
    Object.assign(nextExtra, { verifiedOrigin: null, verifiedEndpoint: null, verifiedKind: null, verifiedModel: null, verifiedCapabilities: [] });
    delete nextExtra.verifiedCredentialVersion;
    if (isEndpointFail || !result.requestedModel) delete nextExtra.verifiedModelsByCapability;
  }
}

function isModelVerifiedInExtra(extra: InternalExtra, modelToken: string, capGroup: 'text' | 'embedding' = 'text'): boolean {
  const byCap = extra.verifiedModelsByCapability?.[capGroup];
  if (Array.isArray(byCap)) return byCap.includes(modelToken);
  const caps = Array.isArray(extra.verifiedCapabilities) ? extra.verifiedCapabilities : [];
  const hasOtherCap = capGroup === 'embedding'
    ? caps.some((c) => c === 'chat' || c === 'multimodal' || c === 'cli_text')
    : caps.includes('embedding');
  return !hasOtherCap && (extra.verifiedModel === modelToken || (Array.isArray(extra.verifiedModels) && extra.verifiedModels.includes(modelToken)));
}

function slotStateSignature(slotModes: SlotModesMap, bindings: ReadonlyArray<{ slot: TaskModelSlot; providerId: string; modelId: string }>): Record<string, string> {
  const bySlot = new Map(bindings.map((b) => [b.slot, b]));
  const out: Record<string, string> = {};
  for (const slot of ALL_TASK_MODEL_SLOTS) {
    const b = bySlot.get(slot);
    out[slot] = JSON.stringify([slotModes[slot] ?? '', b?.providerId ?? null, b?.modelId ?? null]);
  }
  return out;
}

function parsePgInt(raw: unknown, fallback = 1): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.trunc(raw);
  if (typeof raw === 'bigint') return Number(raw);
  if (typeof raw === 'string' && raw.trim() && Number.isFinite(Number(raw.trim()))) return Math.trunc(Number(raw.trim()));
  return fallback;
}

function extractPgRows(rawResult: unknown): Array<Record<string, unknown>> {
  if (rawResult && typeof rawResult === 'object' && 'rows' in rawResult && Array.isArray((rawResult as { rows?: unknown[] }).rows)) {
    return (rawResult as { rows: Array<Record<string, unknown>> }).rows;
  }
  return Array.isArray(rawResult) ? (rawResult as Array<Record<string, unknown>>) : [];
}

function isUndefinedTableError(err: unknown, tableHint: string): boolean {
  const code = (err as { code?: unknown; cause?: { code?: unknown } } | null)?.code ?? (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return String(code ?? '') === '42P01' || new RegExp(`${tableHint}.*does not exist`, 'i').test(err instanceof Error ? err.message : String(err));
}

function cleanHeaderRecord(headers?: Record<string, string> | null): Record<string, string> | undefined {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined;
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.trim();
    if (key && !['__proto__', 'constructor', 'prototype'].includes(key) && v != null) cleaned[key] = String(v);
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

const canonicalHeadersSig = (headers?: Record<string, string> | null, authOnly = false): string => {
  if (!headers || typeof headers !== 'object') return '';
  const entries = Object.entries(headers)
    .filter(([k, v]) => k.trim() && v != null && (!authOnly || isAuthHeaderName(k)))
    .map(([k, v]) => [k.trim().toLowerCase(), String(v)] as [string, string])
    .sort((a, b) => a[0].localeCompare(b[0]));
  return JSON.stringify(entries);
};

const headerRecordsEqual = (a?: Record<string, string> | null, b?: Record<string, string> | null): boolean =>
  canonicalHeadersSig(cleanHeaderRecord(a)) === canonicalHeadersSig(cleanHeaderRecord(b));

const normalizeModelToken = (modelId?: string | null): string => {
  const t = (modelId ?? '').trim();
  return !t || t === 'default' || t.toLowerCase() === 'auto' ? 'default' : t;
};
const isExplicitModelToken = (modelId?: string | null): boolean => normalizeModelToken(modelId) !== 'default';

const canonicalBindingsSig = (bindings: ReadonlyArray<{ slot: TaskModelSlot; modelId: string }>, slotModes: SlotModesMap): string =>
  JSON.stringify(bindings.map((b) => `${b.slot}:${b.modelId.trim()}:${slotModes[b.slot] ?? 'explicit'}`).sort((a, b) => a.localeCompare(b)));

const computeCredentialFingerprint = (p: { kind: ProviderKind; apiKey?: string | null; credentialsJson?: string | null; headers?: Record<string, string> | null }) =>
  sha256Hex(JSON.stringify({ kind: p.kind, apiKey: p.apiKey?.trim() ?? '', credentialsJson: p.credentialsJson?.trim() ?? '', headers: canonicalHeadersSig(p.headers) }));

function resolveNextHeaders(
  reqHeaders: Record<string, string> | undefined,
  prevHeaders: Record<string, string> | undefined,
  opts: { authMode: ProviderAuthMode; originChanged: boolean; kindChanged: boolean; nullApiKey: boolean },
): Record<string, string> | undefined {
  if (reqHeaders !== undefined) return opts.authMode === 'anonymous' ? stripAuthHeaders(reqHeaders) : reqHeaders;
  if (opts.originChanged || opts.kindChanged || opts.authMode === 'anonymous' || opts.nullApiKey) return undefined;
  return opts.authMode === 'replace' ? stripAuthHeaders(prevHeaders) : prevHeaders;
}

function applyCredMeta(
  extra: InternalExtra,
  opts: { kind: ProviderKind; origin: string | null; isUrlBased: boolean; credVersion: number; hasCred: boolean; headers?: Record<string, string> },
): void {
  extra.credentialKind = opts.hasCred ? opts.kind : null;
  extra.credentialOrigin = opts.hasCred && opts.isUrlBased ? opts.origin : null;
  if (hasAuthHeaders(opts.headers)) {
    extra.authHeadersOrigin = opts.isUrlBased ? opts.origin : null;
    extra.authHeadersKind = opts.kind;
    extra.authHeadersCredentialVersion = opts.credVersion;
  } else {
    delete extra.authHeadersOrigin;
    delete extra.authHeadersKind;
    delete extra.authHeadersCredentialVersion;
  }
}

async function setSlotModeSql(tx: Pick<AppDatabase, 'execute'>, slot: TaskModelSlot, mode: SlotBindingMode, nowMs: number): Promise<void> {
  await tx.execute(sql`
    INSERT INTO task_slot_modes (slot, mode, updated_at)
    VALUES (${slot}, ${mode}, ${nowMs})
    ON CONFLICT (slot) DO UPDATE SET mode = ${mode}, updated_at = ${nowMs}
  `);
}

async function upsertBindingSql(tx: DbTx, slot: TaskModelSlot, providerId: string, modelId: string, now: Date): Promise<void> {
  await setSlotModeSql(tx, slot, 'explicit', now.getTime());
  await tx.insert(schema.taskModelBindings).values({ slot, providerId, modelId, createdAt: now, updatedAt: now }).onConflictDoUpdate({
    target: schema.taskModelBindings.slot,
    set: { providerId, modelId, updatedAt: now },
  });
}

const slotErr = (msg: string, status = 400, code?: string) => new InvalidSlotBindingError(msg, status, code);
const byProfileId = (id: string) => eq(schema.providerProfiles.id, id);
const LOCAL_TMO = DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC;
const LOCAL_EMB = LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID;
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
  private readonly getParserStatus?: (opts?: ParserStatusProbeOptions) => Promise<ParserServiceStatus>;
  private readonly beforeCommitHook?: (info: { op: string }) => Promise<void> | void;
  private selectProfiles = () => this.db.select().from(schema.providerProfiles);
  private selectBindings = () => this.db.select().from(schema.taskModelBindings);
  private requireId(id: string): string {
    const c = id.trim();
    if (!c) throw slotErr('Provider ID is required.', 400);
    return c;
  }
  private finishMutation() {
    this.invalidateProbeCaches();
    return this.getOnboardingStatus();
  }
  private readonly singleFlights = new Map<string, { promise: Promise<unknown>; settled: boolean }>();
  private readonly inflightParserAlignments = new Map<string, Promise<{ parserService?: ParserServiceStatus; parserProbeError: string | null }>>();
  private readonly testLedger = new Map<string, TestLedgerEntry>();
  private static readonly SINGLE_FLIGHT_LINGER_MS = 250;
  private static readonly PROBE_CACHE_TTL_MS = 15_000;
  private static readonly TEST_LEDGER_TTL_MS = 10 * 60 * 1000;
  private cachedProbeState: ProbeStateSnapshot | null = null;
  private probeCacheEpoch = 0;
  private probeRunSeq = 0;
  private latestCommittedProbeSeq = 0;
  private probeRoundGen = 0;
  private inflightProbeRefresh: Promise<void> | null = null;
  private inflightProbeRefreshEpoch = 0;
  private cachedHealthDbSnapshot: { providerRows: ProviderRow[]; bindingRows: BindingRow[]; slotModes: SlotModesMap } | null = null;
  private healthDbSnapshotEpoch = 0;
  private healthDbMutationsInFlight = 0;
  private healthDbRefreshSeq = 0;
  private dbWriteMutex: Promise<void> = Promise.resolve();
  private routerMetaEnsured = false;

  constructor(options: CreateModelRouterOptions) {
    this.db = options.db;
    this.envSource = options.env ?? process.env;
    this.cryptoOptions = { masterKey: options.masterKey, secretKeyPath: options.secretKeyPath, env: this.envSource };
    this.codexPath = options.codexPath;
    this.agyPath = options.agyPath;
    this.piPath = options.piPath;
    this.claudePath = options.claudePath;
    this.dshPath = options.dshPath;
    this.localFetchFn = options.localFetchFn ? createOriginSafeFetch(options.localFetchFn) : undefined;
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
    this.dbWriteMutex = new Promise<void>((r) => { release = r; });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async runDbMutation<T>(opts: { ensureSlotModes?: boolean; fn: (tx: DbTx) => Promise<T> }): Promise<T> {
    return this.withDbWriteLock(async () => {
      await this.ensureRouterMetaTable();
      if (opts.ensureSlotModes) await this.ensureSlotModesTable(this.db);
      this.healthDbMutationsInFlight += 1;
      try {
        return await this.db.transaction(opts.fn);
      } finally {
        this.healthDbMutationsInFlight = Math.max(0, this.healthDbMutationsInFlight - 1);
        await this.refreshHealthDbSnapshot();
      }
    });
  }

  private invalidateHealthDbSnapshot(): void {
    this.healthDbSnapshotEpoch += 1;
    this.cachedHealthDbSnapshot = null;
  }

  private async refreshHealthDbSnapshot(): Promise<void> {
    const seq = ++this.healthDbRefreshSeq;
    const readEpoch = this.healthDbSnapshotEpoch;
    try {
      const [providerRows, bindingRows, slotModes] = await Promise.all([
        this.selectProfiles(),
        this.selectBindings(),
        this.readSlotModes(),
      ]);
      if (seq === this.healthDbRefreshSeq && this.healthDbMutationsInFlight === 0 && this.healthDbSnapshotEpoch === readEpoch) {
        this.cachedHealthDbSnapshot = { providerRows, bindingRows, slotModes };
      }
    } catch {
      this.invalidateHealthDbSnapshot();
    }
  }

  private singleFlight<T>(name: string, run: () => Promise<T>): Promise<T> {
    const key = `${this.probeCacheEpoch}:${this.probeRoundGen}:${name}`;
    const existing = this.singleFlights.get(key);
    if (existing) return existing.promise as Promise<T>;
    const entry = { promise: undefined as unknown as Promise<T>, settled: false };
    entry.promise = run();
    this.singleFlights.set(key, entry);
    entry.promise.then(
      () => {
        entry.settled = true;
        const timer = setTimeout(() => {
          if (this.singleFlights.get(key) === entry) this.singleFlights.delete(key);
        }, ModelRouter.SINGLE_FLIGHT_LINGER_MS);
        timer.unref?.();
      },
      () => {
        if (this.singleFlights.get(key) === entry) this.singleFlights.delete(key);
      },
    );
    return entry.promise;
  }

  private discardSettledProbeFlights(): void {
    for (const [key, entry] of this.singleFlights) if (entry.settled) this.singleFlights.delete(key);
  }

  private invalidateProbeCaches(): void {
    this.probeCacheEpoch += 1;
    this.cachedProbeState = null;
    this.inflightProbeRefresh = null;
    this.singleFlights.clear();
    this.inflightParserAlignments.clear();
    invalidateHostCliVisionStatusCache();
  }

  private async ensureRouterMetaTable(): Promise<void> {
    if (this.routerMetaEnsured) return;
    await this.db.execute(sql`CREATE TABLE IF NOT EXISTS model_router_meta (key TEXT PRIMARY KEY, value_int BIGINT NOT NULL, updated_at BIGINT NOT NULL)`);
    await this.db.execute(sql`INSERT INTO model_router_meta (key, value_int, updated_at) VALUES ('reset_generation', 1, ${Date.now()}) ON CONFLICT (key) DO NOTHING`);
    this.routerMetaEnsured = true;
  }

  private async readResetGeneration(executor: Pick<AppDatabase, 'execute'> = this.db): Promise<number> {
    try {
      const reg = await executor.execute(sql`SELECT to_regclass('model_router_meta') AS reg`);
      if (!extractPgRows(reg)[0]?.reg) return 1;
      const rows = extractPgRows(await executor.execute(sql`SELECT value_int FROM model_router_meta WHERE key = 'reset_generation'`));
      return rows.length ? parsePgInt(rows[0]?.value_int, 1) : 1;
    } catch (err) {
      if (isUndefinedTableError(err, 'model_router_meta')) return 1;
      throw err;
    }
  }

  private async lockResetGenerationInTx(tx: Pick<AppDatabase, 'execute'>): Promise<number> {
    const rows = extractPgRows(await tx.execute(sql`SELECT value_int FROM model_router_meta WHERE key = 'reset_generation' FOR UPDATE`));
    if (!rows.length) {
      await tx.execute(sql`INSERT INTO model_router_meta (key, value_int, updated_at) VALUES ('reset_generation', 1, ${Date.now()}) ON CONFLICT (key) DO NOTHING`);
      return 1;
    }
    return parsePgInt(rows[0]?.value_int, 1);
  }

  private async ensureSlotModesTable(tx: Pick<AppDatabase, 'execute'>): Promise<void> {
    await tx.execute(sql`CREATE TABLE IF NOT EXISTS task_slot_modes (slot TEXT PRIMARY KEY, mode TEXT NOT NULL, updated_at BIGINT NOT NULL)`);
  }

  private async readSlotModes(executor: Pick<AppDatabase, 'execute'> = this.db): Promise<SlotModesMap> {
    try {
      const reg = await executor.execute(sql`SELECT to_regclass('task_slot_modes') AS reg`);
      if (!extractPgRows(reg)[0]?.reg) return {};
      const modes: SlotModesMap = {};
      for (const row of extractPgRows(await executor.execute(sql`SELECT slot, mode FROM task_slot_modes`))) {
        const slot = row.slot as TaskModelSlot;
        const mode = row.mode as SlotBindingMode;
        if (ALL_TASK_MODEL_SLOTS.includes(slot) && (mode === 'auto' || mode === 'explicit' || mode === 'disabled')) modes[slot] = mode;
      }
      return modes;
    } catch (err) {
      if (isUndefinedTableError(err, 'task_slot_modes')) return {};
      throw err;
    }
  }

  private getCliOptions(overrides?: Partial<CliHarnessOptions>): CliHarnessOptions {
    const explicitFetch = overrides?.localFetchFn ?? this.localFetchFn;
    const hasTarget = Boolean(normalizeLocalBaseUrl(overrides?.localBaseUrl) || explicitFetch || readLocalDeployAutoConfig(this.envSource).baseUrl);
    return {
      agyPath: this.agyPath, codexPath: this.codexPath, piPath: this.piPath, claudePath: this.claudePath, dshPath: this.dshPath,
      scratchDir: this.scratchDir, env: this.envSource, ...(overrides ?? {}),
      localFetchFn: explicitFetch ? createOriginSafeFetch(explicitFetch) : hasTarget ? createOriginSafeFetch(globalThis.fetch) : undefined,
    };
  }

  private getEnvDetection(): ModelOnboardingStatus['envDetected'] {
    return {
      geminiApiKey: isRealEnvApiKey(this.envSource.GEMINI_API_KEY) || isRealEnvApiKey(this.envSource.GOOGLE_API_KEY),
      openaiApiKey: isRealEnvApiKey(this.envSource.OPENAI_API_KEY),
      vertexAdc: detectPassiveVertexAdc(this.envSource),
    };
  }

  private getEnvGeminiApiKey(): string | null {
    if (!this.enableEnvFallback) return null;
    if (isRealEnvApiKey(this.envSource.GEMINI_API_KEY)) return this.envSource.GEMINI_API_KEY.trim();
    return isRealEnvApiKey(this.envSource.GOOGLE_API_KEY) ? this.envSource.GOOGLE_API_KEY.trim() : null;
  }

  private safeDecrypt(enc: string | null | undefined): string | null {
    if (!enc) return null;
    try {
      return decryptSecret(enc, this.cryptoOptions);
    } catch {
      return null;
    }
  }

  private hasValidVertexAuth(extra?: ProviderExtraConfigJson | null): boolean {
    if (extra?.credentialsJsonEncrypted) {
      const raw = this.safeDecrypt(extra.credentialsJsonEncrypted);
      return raw ? validateVertexCredentialsJson(raw).ok : false;
    }
    return this.getEnvDetection().vertexAdc;
  }

  private configVerOf(row: ProviderRow): number {
    const v = parseExtra(row.extraConfigJson).configVersion;
    return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : 1;
  }

  private credVerOf(row: ProviderRow): number {
    const extra = parseExtra(row.extraConfigJson);
    if (typeof extra.credentialVersion === 'number' && Number.isFinite(extra.credentialVersion)) return Math.trunc(extra.credentialVersion);
    return row.apiKeyEncrypted || extra.credentialsJsonEncrypted || hasAuthHeaders(extra.headers) ? 1 : 0;
  }

  private credOriginOf(row: ProviderRow): string | null {
    const extra = parseExtra(row.extraConfigJson);
    if (extra.credentialOrigin === null) return null;
    if (typeof extra.credentialOrigin === 'string' && extra.credentialOrigin.trim()) {
      return normalizeOrigin(extra.credentialOrigin) ?? extra.credentialOrigin.trim().toLowerCase();
    }
    return normalizeOrigin(row.baseUrl);
  }

  private areAuthHeadersBound(row: ProviderRow, targetKind: ProviderKind, targetBaseUrl?: string | null, authMode: ProviderAuthMode = 'saved'): boolean {
    const extra = parseExtra(row.extraConfigJson);
    if (!extra.headers || !Object.keys(extra.headers).length) return true;
    if (authMode === 'anonymous' || authMode === 'replace' || row.kind !== targetKind) return false;
    const urlScoped = isUrlBasedKind(targetKind, targetBaseUrl, extra) || (targetKind === 'gemini_api' && Boolean(row.baseUrl?.trim()));
    if (!hasAuthHeaders(extra.headers)) {
      return !urlScoped || Boolean(normalizeOrigin(targetBaseUrl) && normalizeOrigin(row.baseUrl) === normalizeOrigin(targetBaseUrl));
    }
    if (!canAttachStoredCredentials(row, targetKind, targetBaseUrl, authMode)) return false;
    if (extra.authHeadersKind && extra.authHeadersKind !== targetKind) return false;
    if (typeof extra.authHeadersCredentialVersion === 'number' && extra.authHeadersCredentialVersion !== this.credVerOf(row)) return false;
    if (!urlScoped) return true;
    const targetOrigin = normalizeOrigin(targetBaseUrl);
    const rowOrigin = normalizeOrigin(row.baseUrl);
    const hdrOrigin =
      extra.authHeadersOrigin === null
        ? null
        : typeof extra.authHeadersOrigin === 'string' && extra.authHeadersOrigin.trim()
          ? normalizeOrigin(extra.authHeadersOrigin) ?? extra.authHeadersOrigin.trim().toLowerCase()
          : rowOrigin;
    return Boolean(targetOrigin && rowOrigin && hdrOrigin && rowOrigin === targetOrigin && hdrOrigin === targetOrigin);
  }

  private pruneTestLedger(nowMs = Date.now()): void {
    for (const [k, entry] of this.testLedger.entries()) {
      if (nowMs - entry.checkedAtMs > ModelRouter.TEST_LEDGER_TTL_MS) this.testLedger.delete(k);
    }
  }

  private ledgerKey = (...parts: unknown[]) => sha256Hex(JSON.stringify(parts));

  private recordTestLedgerResult(p: { kind: ProviderKind; endpoint: string | null; credFingerprint: string; requestedModel: string | null; result: TestProviderResponse }): void {
    const nowMs = Date.now();
    this.pruneTestLedger(nowMs);
    const cap = p.result.capability ?? 'chat';
    const capGroup: 'text' | 'embedding' = cap === 'embedding' ? 'embedding' : 'text';
    const entry: TestLedgerEntry = {
      ok: p.result.ok, capability: cap, requestedModel: p.requestedModel,
      effectiveModel: p.result.effectiveModel ?? null, downgradeReason: p.result.downgradeReason ?? null,
      ...(p.result.errorKind ? { errorKind: p.result.errorKind } : {}),
      message: p.result.message, checkedAtMs: nowMs,
      catalogModels: Array.isArray(p.result.catalogModels) ? p.result.catalogModels : [],
    };
    const baseKey = this.ledgerKey('base', p.kind, p.endpoint ?? '', p.credFingerprint);
    const baseCapKey = this.ledgerKey('base_cap', p.kind, p.endpoint ?? '', p.credFingerprint, capGroup);
    const reqKey = this.ledgerKey('model', p.kind, p.endpoint ?? '', p.credFingerprint, normalizeModelToken(p.requestedModel), capGroup);
    if (p.result.ok) {
      this.testLedger.delete(baseKey);
      this.testLedger.set(baseCapKey, entry);
      this.testLedger.set(reqKey, entry);
      if (p.result.effectiveModel?.trim() && !p.result.downgradeReason) {
        this.testLedger.set(this.ledgerKey('model', p.kind, p.endpoint ?? '', p.credFingerprint, normalizeModelToken(p.result.effectiveModel), capGroup), entry);
      }
    } else {
      this.testLedger.set(reqKey, entry);
      if (p.result.errorKind !== 'model_not_found' && p.result.errorKind !== 'model_mismatch') this.testLedger.set(baseKey, entry);
    }
  }

  private hasExplicitNonLegacyBinding(
    bindings: ReadonlyArray<{ providerId: string }>,
    rawMap: Map<string, ProviderRow>,
  ): boolean {
    return bindings.some((b) => {
      const p = rawMap.get(b.providerId);
      return Boolean(p && !isLegacyRemovedProviderKind(p.kind));
    });
  }

  private targetTimeoutMs(target: ResolvedSlotTarget): number | undefined {
    return target.extraConfig.timeoutSec
      ? normalizeLocalTimeoutSec(target.extraConfig.timeoutSec, LOCAL_TMO) * 1000
      : undefined;
  }

  private createOpenAiTargetAdapter(target: ResolvedSlotTarget, timeoutMs?: number) {
    return this.openaiAdapter({
      apiKey: target.apiKey,
      baseUrl: target.baseUrl,
      headers: target.extraConfig.headers,
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(target.providerKind === 'pi_cli' && this.localFetchFn ? { fetchFn: this.localFetchFn } : {}),
    });
  }

  private evaluateLedger(p: {
    kind: ProviderKind;
    endpoint: string | null;
    credFingerprint: string;
    modelId: string | null;
    capGroup: 'text' | 'embedding';
  }): { failedEntry: TestLedgerEntry | null; passedEntry: TestLedgerEntry | null } {
    const nowMs = Date.now();
    this.pruneTestLedger(nowMs);
    const get = (k: string) => {
      const e = this.testLedger.get(k);
      if (e && nowMs - e.checkedAtMs <= ModelRouter.TEST_LEDGER_TTL_MS) return e;
      if (e) this.testLedger.delete(k);
      return undefined;
    };
    const baseFail = get(this.ledgerKey('base', p.kind, p.endpoint ?? '', p.credFingerprint));
    const modelEntry = get(
      this.ledgerKey('model', p.kind, p.endpoint ?? '', p.credFingerprint, normalizeModelToken(p.modelId), p.capGroup),
    );
    const baseCap = !isExplicitModelToken(p.modelId)
      ? get(this.ledgerKey('base_cap', p.kind, p.endpoint ?? '', p.credFingerprint, p.capGroup))
      : undefined;
    if (modelEntry && !modelEntry.ok) return { failedEntry: modelEntry, passedEntry: null };
    if (baseFail && !baseFail.ok) {
      if (modelEntry?.ok && modelEntry.checkedAtMs > baseFail.checkedAtMs) {
        return { failedEntry: null, passedEntry: modelEntry };
      }
      if (baseCap?.ok && baseCap.checkedAtMs > baseFail.checkedAtMs) {
        return { failedEntry: null, passedEntry: baseCap };
      }
      return { failedEntry: baseFail, passedEntry: null };
    }
    return { failedEntry: null, passedEntry: modelEntry?.ok ? modelEntry : baseCap?.ok ? baseCap : null };
  }

  private assertSameInstance(fresh: ProviderRow, initialToken: string | null, initialCreatedMs: number | null, message: string, code: string): void {
    const same = initialToken !== null ? instanceTokenOf(parseExtra(fresh.extraConfigJson)) === initialToken : fresh.createdAt.getTime() === initialCreatedMs;
    if (!same) throw slotErr(message, 409, code);
  }

  private hasDbProof(p: { row: ProviderRow | undefined; kind: ProviderKind; baseUrl: string | null; credVer: number; modelId: string | null; capGroup: 'text' | 'embedding'; unchanged: boolean }): boolean {
    if (!p.row || !p.unchanged || p.row.lastTestOk !== true) return false;
    const extra = parseExtra(p.row.extraConfigJson);
    if (extra.verifiedKind !== p.kind || extra.verifiedCredentialVersion !== p.credVer) return false;
    if (isUrlScopedKind(p.kind, p.row.baseUrl, extra) || isUrlBasedKind(p.kind, p.baseUrl, extra)) {
      const origin = normalizeOrigin(p.baseUrl);
      const endpoint = normalizeEndpointUrl(p.baseUrl);
      if (!origin || extra.verifiedOrigin !== origin || !endpoint || extra.verifiedEndpoint !== endpoint) return false;
    }
    const caps = Array.isArray(extra.verifiedCapabilities) ? extra.verifiedCapabilities : [];
    const capOk = p.capGroup === 'embedding' ? caps.includes('embedding') : caps.some((c) => c === 'chat' || c === 'multimodal' || c === 'cli_text');
    if (!capOk) return false;
    return !isExplicitModelToken(p.modelId) || isModelVerifiedInExtra(extra, p.modelId!.trim(), p.capGroup);
  }

  private applyVerifiedOutcomes(p: { extra: InternalExtra; kind: ProviderKind; baseUrl: string | null; credVersion: number; outcomes: ReadonlyArray<VerificationOutcome>; resetExisting?: boolean }): void {
    const origin = normalizeOrigin(p.baseUrl);
    const endpoint = normalizeEndpointUrl(p.baseUrl);
    const urlBased = isUrlScopedKind(p.kind, p.baseUrl, p.extra);
    p.extra.verifiedOrigin = urlBased ? origin : null;
    p.extra.verifiedEndpoint = urlBased ? endpoint : null;
    p.extra.verifiedKind = p.kind;
    p.extra.verifiedCredentialVersion = p.credVersion;

    const caps = !p.resetExisting && Array.isArray(p.extra.verifiedCapabilities) ? [...p.extra.verifiedCapabilities] : [];
    const models = !p.resetExisting && Array.isArray(p.extra.verifiedModels) ? [...p.extra.verifiedModels] : [];
    const textModels = !p.resetExisting && Array.isArray(p.extra.verifiedModelsByCapability?.text) ? [...p.extra.verifiedModelsByCapability.text] : [];
    const embModels = !p.resetExisting && Array.isArray(p.extra.verifiedModelsByCapability?.embedding) ? [...p.extra.verifiedModelsByCapability.embedding] : [];

    const addModel = (raw: string, grp: 'text' | 'embedding') => {
      const m = raw.trim();
      if (!m) return;
      if (!models.includes(m)) models.push(m);
      const bucket = grp === 'embedding' ? embModels : textModels;
      if (!bucket.includes(m)) bucket.push(m);
      p.extra.verifiedModel = m;
    };

    for (const { res, requestedModel } of p.outcomes) {
      const cap = res.capability ?? 'chat';
      const grp: 'text' | 'embedding' = cap === 'embedding' ? 'embedding' : 'text';
      if (!caps.includes(cap)) caps.push(cap);
      if (res.effectiveModel?.trim()) addModel(res.effectiveModel, grp);
      const reqM = requestedModel !== undefined ? requestedModel : res.requestedModel;
      if (reqM && isExplicitModelToken(reqM) && !res.downgradeReason) addModel(reqM, grp);
    }

    p.extra.verifiedCapabilities = caps;
    p.extra.verifiedModels = models.slice(-20);
    p.extra.verifiedModelsByCapability = { text: textModels.slice(-20), embedding: embModels.slice(-20) };
    p.extra.lastTestError = null;
    p.extra.lastTestDetail = null;
    p.extra.lastTestErrorKind = null;
    p.extra.lastTestOrigin = origin;
    p.extra.lastTestEndpoint = endpoint;
    p.extra.lastTestCredentialVersion = p.credVersion;
  }

  private async verifyTargets(params: {
    contextLabel: string;
    kind: ProviderKind;
    baseUrl: string | null;
    apiKey: string | null;
    credentialsJson?: string;
    headers?: Record<string, string>;
    project?: string;
    location?: string;
    timeoutSec: number;
    targets: ReadonlyArray<{ slot: TaskModelSlot; capGroup: 'text' | 'embedding'; modelId: string | null }>;
    existingRow?: ProviderRow;
    credVersion: number;
    configUnchanged: boolean;
    initialResetGen: number;
    requireVerification?: boolean;
  }): Promise<VerificationOutcome[]> {
    const endpoint = normalizeEndpointUrl(params.baseUrl);
    const credFp = computeCredentialFingerprint({ kind: params.kind, apiKey: params.apiKey, credentialsJson: params.credentialsJson ?? null, headers: params.headers });
    const outcomes: VerificationOutcome[] = [];

    for (const target of params.targets) {
      const ledger = this.evaluateLedger({ kind: params.kind, endpoint, credFingerprint: credFp, modelId: target.modelId, capGroup: target.capGroup });
      if (ledger.failedEntry) {
        throw slotErr(`${params.contextLabel}: ${ledger.failedEntry.message}`, 400, 'PROVIDER_VERIFICATION_FAILED');
      }
      if (this.hasDbProof({ row: params.existingRow, kind: params.kind, baseUrl: params.baseUrl, credVer: params.credVersion,
        modelId: target.modelId, capGroup: target.capGroup, unchanged: params.configUnchanged })) {
        continue;
      }
      if (ledger.passedEntry) {
        const entryGrp = ledger.passedEntry.capability === 'embedding' ? 'embedding' : 'text';
        if (entryGrp !== target.capGroup) {
          throw slotErr(
            `${params.contextLabel} model "${target.modelId ?? 'default'}" to slot "${target.slot}": `
              + `model capability "${ledger.passedEntry.capability}" is incompatible with "${target.slot}".`,
            400, 'PROVIDER_VERIFICATION_FAILED',
          );
        }
        outcomes.push({
          requestedModel: target.modelId,
          res: { ok: true, latencyMs: 1, message: ledger.passedEntry.message, capability: ledger.passedEntry.capability,
            requestedModel: target.modelId, effectiveModel: ledger.passedEntry.effectiveModel ?? target.modelId,
            downgradeReason: ledger.passedEntry.downgradeReason },
        });
        continue;
      }
      if (params.requireVerification) {
        const probeRes = await this.executeProviderProbe({
          kind: params.kind, baseUrl: params.baseUrl, apiKey: params.apiKey,
          authMode: params.apiKey || hasAuthHeaders(params.headers) ? 'replace' : 'anonymous',
          project: params.project, location: params.location, credentialsJson: params.credentialsJson,
          headers: params.headers, timeoutSec: params.timeoutSec, modelId: target.modelId,
          slot: target.slot, exactModelRequired: isExplicitModelToken(target.modelId),
        });
        if ((await this.readResetGeneration()) === params.initialResetGen) {
          this.recordTestLedgerResult({ kind: params.kind, endpoint, credFingerprint: credFp, requestedModel: target.modelId, result: probeRes });
        }
        if (!probeRes.ok) {
          throw slotErr(`${params.contextLabel}: ${probeRes.error || probeRes.message}`, 400, 'PROVIDER_VERIFICATION_FAILED');
        }
        const actualGrp = probeRes.capability === 'embedding' ? 'embedding' : 'text';
        if (actualGrp !== target.capGroup) {
          throw slotErr(
            `${params.contextLabel} model "${target.modelId ?? 'default'}" to slot "${target.slot}": `
              + `model capability "${probeRes.capability ?? actualGrp}" is incompatible with "${target.slot}".`,
            400, 'PROVIDER_VERIFICATION_FAILED',
          );
        }
        outcomes.push({ requestedModel: target.modelId, res: probeRes });
      }
    }
    return outcomes;
  }

  private buildProbeTargets(bindings: ReadonlyArray<{ slot: TaskModelSlot; modelId: string }>, defaultModel: string | null, allowedSlots: ReadonlyArray<TaskModelSlot>) {
    const map = new Map<string, { slot: TaskModelSlot; capGroup: 'text' | 'embedding'; modelId: string | null }>();
    const add = (slot: TaskModelSlot, capGroup: 'text' | 'embedding', modelId: string | null) => {
      const key = `${capGroup}:${normalizeModelToken(modelId)}`;
      if (!map.has(key)) map.set(key, { slot, capGroup, modelId });
    };
    for (const b of bindings) add(b.slot, b.slot === 'embedding' ? 'embedding' : 'text', b.modelId);
    if (!bindings.length) {
      const capGroup: 'text' | 'embedding' = defaultModel?.toLowerCase().includes('embed') ? 'embedding' : 'text';
      add(capGroup === 'embedding' ? 'embedding' : 'fast_extract', capGroup, defaultModel);
    } else if (defaultModel && isExplicitModelToken(defaultModel) && !bindings.some((b) => normalizeModelToken(b.modelId) === normalizeModelToken(defaultModel))) {
      const capGroup: 'text' | 'embedding' = defaultModel.toLowerCase().includes('embed') ? 'embedding' : 'text';
      const slot: TaskModelSlot = capGroup === 'embedding' ? 'embedding' : 'fast_extract';
      if (allowedSlots.includes(slot)) add(slot, capGroup, defaultModel);
    }
    return [...map.values()];
  }

  private toProviderProfileDTO(row: ProviderRow): ProviderProfileDTO {
    const extra = parseExtra(row.extraConfigJson);
    const timeoutSec = extra.timeoutSec !== undefined ? normalizeLocalTimeoutSec(extra.timeoutSec) : row.kind === 'pi_cli' ? LOCAL_TMO : undefined;
    const credOrigin = row.apiKeyEncrypted || hasAuthHeaders(extra.headers) ? this.credOriginOf(row) : (extra.credentialOrigin ?? null);
    const d = extra.unverifiedDraft ?? null;
    const unverifiedDraft: ProviderUnverifiedDraftSummary | null = d ? {
      kind: d.kind, label: d.label, baseUrl: d.baseUrl ?? null, defaultModel: d.defaultModel ?? null,
      ...(d.timeoutSec !== undefined ? { timeoutSec: normalizeLocalTimeoutSec(d.timeoutSec) } : {}),
      ...(d.project ? { project: d.project } : {}), ...(d.location ? { location: d.location } : {}),
      hasApiKey: Boolean(d.apiKeyEncrypted), maskedApiKey: d.apiKeyHint ?? null, hasCredentialsJson: Boolean(d.credentialsJsonEncrypted),
      lastTestError: d.lastTestError ?? null, savedAt: d.savedAt,
    } : null;
    const inst = instanceTokenOf(extra);
    return {
      id: row.id, kind: row.kind, label: row.label, baseUrl: row.baseUrl ?? null,
      hasApiKey: Boolean(row.apiKeyEncrypted), maskedApiKey: row.apiKeyHint ?? null, defaultModel: row.defaultModel ?? null,
      ...(timeoutSec !== undefined ? { timeoutSec } : {}),
      extraConfig: { ...(extra.project ? { project: extra.project } : {}), ...(extra.location ? { location: extra.location } : {}),
        ...(timeoutSec !== undefined ? { timeoutSec } : {}), hasCredentialsJson: Boolean(extra.credentialsJsonEncrypted) },
      enabled: row.enabled, eligibleSlots: eligibleSlotsForProviderKind(row.kind),
      lastTestedAt: row.lastTestedAt ? row.lastTestedAt.toISOString() : null, lastTestOk: row.lastTestOk ?? null,
      credentialOrigin: credOrigin, configVersion: this.configVerOf(row), credentialVersion: this.credVerOf(row),
      ...(inst ? { instanceToken: inst } : {}),
      ...(extra.verifiedOrigin !== undefined ? { verifiedOrigin: extra.verifiedOrigin } : {}),
      ...(typeof extra.verifiedCredentialVersion === 'number' && Number.isFinite(extra.verifiedCredentialVersion) ? { verifiedCredentialVersion: Math.trunc(extra.verifiedCredentialVersion) } : {}),
      ...(extra.verifiedModel !== undefined ? { verifiedModel: extra.verifiedModel } : {}),
      ...(Array.isArray(extra.verifiedCapabilities) ? { verifiedCapabilities: extra.verifiedCapabilities } : {}),
      lastTestError: extra.lastTestError ?? null,
      ...(Array.isArray(extra.verifiedModels) ? { verifiedModels: extra.verifiedModels } : {}),
      hasUnverifiedDraft: Boolean(unverifiedDraft), unverifiedDraft,
    };
  }

  private resolveEnvFallbackTarget(slot: TaskModelSlot): ResolvedSlotTarget | null {
    if (!this.enableEnvFallback) return null;
    const env = this.getEnvDetection();
    const mk = (kind: 'gemini_api' | 'vertex_adc' | 'openai_compatible', label: string, baseUrl: string | null,
      apiKey: string | null, extraConfig: ResolvedSlotTarget['extraConfig'] = {}): ResolvedSlotTarget => ({
      providerId: `env:${kind}`, providerKind: kind, providerLabel: label, modelId: defaultEnvModelForSlot(kind, slot), baseUrl, apiKey, extraConfig,
    });
    if (env.geminiApiKey) {
      const key = (isRealEnvApiKey(this.envSource.GEMINI_API_KEY) ? this.envSource.GEMINI_API_KEY : this.envSource.GOOGLE_API_KEY)?.trim() ?? '';
      return mk('gemini_api', 'Environment GEMINI_API_KEY', this.envSource.GEMINI_BASE_URL?.trim() || null, key);
    }
    if (env.vertexAdc) {
      const project = this.envSource.GOOGLE_CLOUD_PROJECT?.trim() || this.envSource.GCLOUD_PROJECT?.trim();
      const location = this.envSource.GOOGLE_CLOUD_LOCATION?.trim() || 'us-central1';
      return mk('vertex_adc', 'Environment Vertex AI ADC', null, null, { project, location });
    }
    if (env.openaiApiKey) return mk('openai_compatible', 'Environment OPENAI_API_KEY', this.envSource.OPENAI_BASE_URL?.trim() || null, this.envSource.OPENAI_API_KEY!.trim());
    return null;
  }

  private resolveStoredApiKey(row: ProviderRow, kind: ProviderKind, baseUrl: string | null | undefined, includeEnvGemini = false): string | null {
    const stored = row.apiKeyEncrypted && canAttachStoredCredentials(row, kind, baseUrl, 'saved')
      ? decryptSecret(row.apiKeyEncrypted, this.cryptoOptions) : null;
    return stored ?? (includeEnvGemini && kind === 'gemini_api' && !baseUrl?.trim() ? this.getEnvGeminiApiKey() : null);
  }

  private resolveBoundHeaders(row: ProviderRow, kind: ProviderKind, baseUrl: string | null | undefined): Record<string, string> | undefined {
    return this.areAuthHeadersBound(row, kind, baseUrl, 'saved') ? parseExtra(row.extraConfigJson).headers : undefined;
  }

  private isCliAutoRouteEligible(h: CliHarnessStatus, agy?: AntigravityAcpStatus, codex?: CodexCliStatus): boolean {
    if (!h.installed || !h.loggedIn || !h.ready) return false;
    if ((h.providerKind === 'antigravity_acp' || h.id === 'agy') && agy && (!agy.installed || !agy.acpSupported || !agy.loggedIn)) return false;
    if ((h.providerKind === 'codex_cli' || h.id === 'codex') && codex && (!codex.installed || !codex.loggedIn)) return false;
    return true;
  }

  private isBoundProviderCredReady(
    p: ProviderRow,
    byKind: ReadonlyMap<ProviderKind, CliHarnessStatus> | null,
    agy?: AntigravityAcpStatus,
    codex?: CodexCliStatus,
    mode: 'onboarding' | 'health' = 'onboarding',
  ): boolean {
    if (p.kind === 'gemini_api') return Boolean(p.apiKeyEncrypted || (!p.baseUrl?.trim() && this.getEnvGeminiApiKey()));
    if (p.kind === 'vertex_adc') return this.hasValidVertexAuth(p.extraConfigJson);
    if (!isCliProviderKind(p.kind)) return true;
    const ch = byKind?.get(p.kind);
    if (mode === 'health') {
      if (p.lastTestOk === false) return false;
      if (p.kind === 'pi_cli') {
        const localUrl = normalizeLocalBaseUrl(p.baseUrl);
        if (localUrl) {
          const cl = this.cachedProbeState?.localProbe;
          if (cl && (!normalizeEndpointUrl(cl.baseUrl) || normalizeEndpointUrl(cl.baseUrl) === normalizeEndpointUrl(localUrl)) && !cl.healthy) return false;
          return !ch || Boolean(ch.installed && ch.loggedIn && ch.ready);
        }
        return ch ? Boolean(ch.installed && ch.loggedIn && ch.ready) : true;
      }
      if (ch) return this.isCliAutoRouteEligible(ch, agy, codex);
      if (p.kind === 'antigravity_acp' && agy) return Boolean(agy.installed && agy.acpSupported && agy.loggedIn);
      if (p.kind === 'codex_cli' && codex) return Boolean(codex.installed && codex.loggedIn);
      return true;
    }
    if (p.kind === 'codex_cli') return Boolean(codex?.installed && codex.loggedIn);
    if (p.kind === 'antigravity_acp') return Boolean(agy?.installed && agy.acpSupported && agy.loggedIn);
    return Boolean(ch?.installed && ch.loggedIn && ch.ready);
  }

  private async resolveSlotTarget(slot: TaskModelSlot): Promise<ResolvedSlotTarget | null> {
    const [bindingRows, providerRows, slotModes] = await Promise.all([
      this.selectBindings().where(eq(schema.taskModelBindings.slot, slot)),
      this.selectProfiles(),
      this.readSlotModes(),
    ]);
    if (slotModes[slot] === 'disabled') return null;

    const active = providerRows.filter((p) => !isLegacyRemovedProviderKind(p.kind));
    const rawMap = new Map(providerRows.map((p) => [p.id, p]));
    const binding = bindingRows[0];

    if (binding && !(rawMap.get(binding.providerId) && isLegacyRemovedProviderKind(rawMap.get(binding.providerId)!.kind))) {
      const provider = active.find((p) => p.id === binding.providerId);
      if (!provider || !provider.enabled || !binding.modelId.trim() || !eligibleSlotsForProviderKind(provider.kind).includes(slot)) return null;
      const rawExtra = parseExtra(provider.extraConfigJson);
      const timeoutSec = rawExtra.timeoutSec !== undefined ? normalizeLocalTimeoutSec(rawExtra.timeoutSec) : provider.kind === 'pi_cli' ? LOCAL_TMO : undefined;

      if (provider.kind === 'codex_cli') {
        const s = await this.getCodexCliStatus();
        if (!s.installed || !s.loggedIn) return null;
      } else if (provider.kind === 'antigravity_acp') {
        const s = await this.getAntigravityAcpStatus();
        if (!s.installed || !s.acpSupported || !s.loggedIn) return null;
      } else if (provider.kind === 'pi_cli') {
        const autoConfig = readLocalDeployAutoConfig(this.envSource);
        const effectiveUrl = normalizeLocalBaseUrl(provider.baseUrl) ?? autoConfig.baseUrl ?? (this.piPath ? null : DEFAULT_LOCAL_DEPLOY_BASE_URL);
        const localKey = effectiveUrl && canAttachStoredCredentials(provider, 'pi_cli', effectiveUrl, 'saved') ? this.safeDecrypt(provider.apiKeyEncrypted) : null;
        const localHeaders = effectiveUrl && this.areAuthHeadersBound(provider, 'pi_cli', effectiveUrl, 'saved') ? rawExtra.headers : undefined;
        const h = await detectCliHarness('pi', this.getCliOptions({ localBaseUrl: effectiveUrl, localApiKey: localKey }));
        if (!h.installed || !h.loggedIn || !h.ready) return null;
        const modelId = binding.modelId.trim() !== 'default' ? binding.modelId.trim() : provider.defaultModel?.trim() || h.availableModels?.[0] || autoConfig.defaultModel || 'default';
        return { providerId: provider.id, providerKind: 'pi_cli', providerLabel: provider.label, modelId, baseUrl: effectiveUrl,
          apiKey: localKey, extraConfig: { headers: localHeaders, timeoutSec: timeoutSec ?? LOCAL_TMO } };
      } else if (isCliProviderKind(provider.kind)) {
        const h = await detectCliHarness(harnessIdForProviderKind(provider.kind), this.getCliOptions());
        if (!h.installed || !h.loggedIn || !h.ready) return null;
      }

      if (provider.kind === 'local_deterministic') {
        return { providerId: provider.id, providerKind: 'local_deterministic', providerLabel: provider.label, modelId: binding.modelId.trim()
          || LOCAL_EMB, baseUrl: null, apiKey: null, extraConfig: {} };
      }
      const storedKey = this.resolveStoredApiKey(provider, provider.kind, provider.baseUrl);
      const apiKey = storedKey ?? (provider.kind === 'gemini_api' && !provider.baseUrl?.trim() ? this.getEnvGeminiApiKey() : null);
      if (provider.kind === 'gemini_api' && !apiKey) return null;
      if (provider.kind === 'vertex_adc' && !this.hasValidVertexAuth(rawExtra)) return null;
      return {
        providerId: provider.id, providerKind: provider.kind, providerLabel: provider.label, modelId: binding.modelId.trim(), baseUrl: provider.baseUrl ?? null, apiKey,
        extraConfig: {
          project: rawExtra.project, location: rawExtra.location,
          credentialsJson: rawExtra.credentialsJsonEncrypted ? decryptSecret(rawExtra.credentialsJsonEncrypted, this.cryptoOptions) : undefined,
          headers: this.resolveBoundHeaders(provider, provider.kind, provider.baseUrl),
          ...(timeoutSec !== undefined ? { timeoutSec } : {}),
        },
      };
    }

    const allBindings = await this.selectBindings();
    const hasExplicit = this.hasExplicitNonLegacyBinding(allBindings, rawMap);
    if (!active.some((p) => p.enabled) && !hasExplicit) {
      const envTarget = this.resolveEnvFallbackTarget(slot);
      if (envTarget) return envTarget;
      if (this.enableCliAutoDetect && (slot === 'fast_extract' || slot === 'deep_reasoning')) {
        const harnesses = await this.getCliHarnessesStatus();
        const fresh = this.cachedProbeState && Date.now() - this.cachedProbeState.checkedAtMs <= ModelRouter.PROBE_CACHE_TTL_MS ? this.cachedProbeState : null;
        const eligible: CliHarnessStatus[] = [];
        for (const h of harnesses) {
          if (!this.isCliAutoRouteEligible(h, fresh?.antigravityAcp, fresh?.codexCli)) continue;
          if (!fresh && h.providerKind === 'antigravity_acp') {
            const s = await this.getAntigravityAcpStatus();
            if (!s.installed || !s.acpSupported || !s.loggedIn) continue;
          } else if (!fresh && h.providerKind === 'codex_cli') {
            const s = await this.getCodexCliStatus();
            if (!s.installed || !s.loggedIn) continue;
          }
          eligible.push(h);
        }
        const pref = selectPreferredReadyHarness(eligible, this.envSource.FIELDNOTES_CLI_HARNESS);
        if (pref) {
          if (pref.id === 'pi') {
            const auto = readLocalDeployAutoConfig(this.envSource);
            return {
              providerId: `cli:${pref.id}`, providerKind: pref.providerKind, providerLabel: pref.displayName,
              modelId: pref.availableModels?.[0] || auto.defaultModel || 'default',
              baseUrl: auto.baseUrl ?? (this.piPath ? null : DEFAULT_LOCAL_DEPLOY_BASE_URL), apiKey: null,
              extraConfig: { timeoutSec: LOCAL_TMO },
            };
          }
          return { providerId: `cli:${pref.id}`, providerKind: pref.providerKind, providerLabel: pref.displayName, modelId: 'default', baseUrl: null, apiKey: null, extraConfig: {} };
        }
      }
    }

    if (slot === 'embedding' && this.enableLocalEmbeddingFallback) {
      return { providerId: 'local:deterministic', providerKind: 'local_deterministic', providerLabel: 'Local Deterministic Hash (768-d)',
        modelId: LOCAL_EMB, baseUrl: null, apiKey: null, extraConfig: {} };
    }
    return null;
  }

  async getFastHealthConfiguredSummary(): Promise<FastHealthConfiguredSummary> {
    let snap = this.cachedHealthDbSnapshot;
    if (!snap) {
      const readEpoch = this.healthDbSnapshotEpoch;
      const [providerRows, bindingRows, slotModes] = await Promise.all([
        this.selectProfiles(),
        this.selectBindings(),
        this.readSlotModes(),
      ]);
      snap = { providerRows, bindingRows, slotModes };
      if (this.healthDbMutationsInFlight === 0 && this.healthDbSnapshotEpoch === readEpoch) this.cachedHealthDbSnapshot = snap;
    }
    const active = snap.providerRows.filter((p) => !isLegacyRemovedProviderKind(p.kind));
    const providerMap = new Map(active.map((p) => [p.id, p]));
    const rawMap = new Map(snap.providerRows.map((p) => [p.id, p]));
    const bindingMap = new Map(snap.bindingRows.map((b) => [b.slot, b]));
    const hasEnabled = active.some((p) => p.enabled);
    const hasExplicit = this.hasExplicitNonLegacyBinding(snap.bindingRows, rawMap);
    const cachedH = this.cachedProbeState?.cliHarnesses;
    const cachedAgy = this.cachedProbeState?.antigravityAcp;
    const cachedCodex = this.cachedProbeState?.codexCli;
    const byKind = cachedH ? new Map(cachedH.map((h) => [h.providerKind, h])) : null;

    const isReady = (slot: 'fast_extract' | 'deep_reasoning'): boolean => {
      if (snap!.slotModes[slot] === 'disabled') return false;
      const b = bindingMap.get(slot);
      const rawP = b ? rawMap.get(b.providerId) : undefined;
      if (b && !(rawP && isLegacyRemovedProviderKind(rawP.kind))) {
        const p = providerMap.get(b.providerId);
        return Boolean(p && p.enabled && b.modelId.trim() && eligibleSlotsForProviderKind(p.kind).includes(slot) && this.isBoundProviderCredReady(p, byKind, cachedAgy, cachedCodex, 'health'));
      }
      if (!hasEnabled && !hasExplicit) {
        if (this.resolveEnvFallbackTarget(slot)) return true;
        if (this.enableCliAutoDetect && cachedH) {
          return Boolean(selectPreferredReadyHarness(cachedH.filter((h) => this.isCliAutoRouteEligible(h, cachedAgy, cachedCodex)), this.envSource.FIELDNOTES_CLI_HARNESS));
        }
      }
      return false;
    };
    const fastConfigured = isReady('fast_extract');
    const deepConfigured = isReady('deep_reasoning');
    return { fastConfigured, deepConfigured, modelConfigured: fastConfigured && deepConfigured };
  }

  async isSlotConfigured(slot: TaskModelSlot): Promise<boolean> {
    try {
      return (await this.resolveSlotTarget(slot)) !== null;
    } catch {
      return false;
    }
  }

  getCodexCliStatus(): Promise<CodexCliStatus> {
    return this.singleFlight('codex-status', () => getCodexCliStatus({ codexPath: this.codexPath, scratchDir: this.scratchDir, env: this.envSource as NodeJS.ProcessEnv }));
  }

  getAntigravityAcpStatus(): Promise<AntigravityAcpStatus> {
    return this.singleFlight('agy-status', () => getAntigravityAcpStatus({ agyPath: this.agyPath, scratchDir: this.scratchDir, env: this.envSource as NodeJS.ProcessEnv }));
  }

  async getCliHarnessesStatus(opts?: { refresh?: boolean }): Promise<CliHarnessStatus[]> {
    return (await this.getCliHarnessesStatusSnapshot(opts)).harnesses;
  }

  async getCliHarnessesStatusSnapshot(opts?: { refresh?: boolean }): Promise<{ harnesses: CliHarnessStatus[]; checkedAtMs: number }> {
    if (!opts?.refresh && this.cachedProbeState && Date.now() - this.cachedProbeState.checkedAtMs <= ModelRouter.PROBE_CACHE_TTL_MS) {
      return { harnesses: this.cachedProbeState.cliHarnesses, checkedAtMs: this.cachedProbeState.checkedAtMs };
    }
    if (opts?.refresh) this.discardSettledProbeFlights();
    return this.singleFlight('cli-harnesses', async () => {
      const checkedAtMs = Date.now();
      const [codex, agy] = await Promise.all([this.getCodexCliStatus(), this.getAntigravityAcpStatus()]);
      const harnesses = await detectAllCliHarnesses({ ...this.getCliOptions(), precomputedAgyStatus: agy, precomputedCodexStatus: codex });
      return { harnesses, checkedAtMs };
    });
  }

  async getSlotProviderKind(slot: TaskModelSlot): Promise<ProviderKind | null> {
    return (await this.resolveSlotTarget(slot))?.providerKind ?? null;
  }

  resolveActiveCliHarnessId(): Promise<CliHarnessId | null> {
    return this.singleFlight('active-cli', async () => {
      try {
        const deep = await this.getSlotProviderKind('deep_reasoning');
        if (deep && isCliProviderKind(deep)) return harnessIdForProviderKind(deep);
        const fast = await this.getSlotProviderKind('fast_extract');
        return fast && isCliProviderKind(fast) ? harnessIdForProviderKind(fast) : null;
      } catch {
        return null;
      }
    });
  }

  getMultimodalPlanContext(): Promise<MultimodalPlanContext> {
    return this.singleFlight('multimodal-plan', async () => {
      try {
        const t = await this.resolveSlotTarget('multimodal_ingest');
        return buildMultimodalPlanContext({ configured: t !== null, providerLabel: t?.providerLabel ?? null, baseUrl: t?.baseUrl ?? null });
      } catch {
        return buildMultimodalPlanContext({ configured: false });
      }
    });
  }

  private resolveMultimodalPlanForSlots(slot: TaskModelBindingDTO, providerMap: ReadonlyMap<string, { baseUrl: string | null }>): MultimodalPlanContext {
    let baseUrl: string | null | undefined;
    if (slot.providerId && !isVirtualProviderId(slot.providerId)) baseUrl = providerMap.get(slot.providerId)?.baseUrl ?? null;
    else if (slot.configured && slot.providerId?.startsWith('env:')) baseUrl = this.resolveEnvFallbackTarget('multimodal_ingest')?.baseUrl ?? null;
    return buildMultimodalPlanContext({ configured: slot.configured, providerLabel: slot.providerLabel, baseUrl });
  }

  async resolveMultimodalSlotPlan(slot: TaskModelBindingDTO, providers?: ReadonlyArray<{ id: string; baseUrl: string | null }>): Promise<MultimodalPlanContext> {
    return this.resolveMultimodalPlanForSlots(slot, new Map((providers ?? []).map((p) => [p.id, { baseUrl: p.baseUrl }])));
  }

  private async runLiveProbes(params: {
    cacheKey: string;
    savedLocalRow: ProviderRow | undefined;
    savedLocalBaseUrl: string | null;
    savedLocalApiKey: string | null;
    savedLocalTimeoutSec: number;
    startEpoch?: number;
    startResetGen?: number;
    startLocalConfigVersion?: number | null;
    startLocalEnabled?: boolean | null;
    startLocalCredVersion?: number | null;
  }): Promise<ProbeStateSnapshot> {
    const probeSeq = ++this.probeRunSeq;
    const capturedEpoch = params.startEpoch ?? this.probeCacheEpoch;
    const auto = readLocalDeployAutoConfig(this.envSource);
    const checkedAt = new Date().toISOString();

    const [codexCli, antigravityAcp, localProbe] = await Promise.all([
      this.getCodexCliStatus(),
      this.getAntigravityAcpStatus(),
      (async (): Promise<ResolvedLocalDeployProbe> => {
        const offlineBase = (statusText: string, error: string | null): ResolvedLocalDeployProbe => ({
          serviceName: auto.serviceName ?? 'Kapitsa', baseUrl: params.savedLocalBaseUrl ?? DEFAULT_LOCAL_DEPLOY_BASE_URL,
          autoDetectedBaseUrl: auto.baseUrl ?? DEFAULT_LOCAL_DEPLOY_BASE_URL, isCustomBaseUrl: Boolean(params.savedLocalBaseUrl),
          defaultModel: params.savedLocalRow?.defaultModel ?? auto.defaultModel ?? null, autoDetectedModel: auto.defaultModel,
          availableModels: auto.configuredModels, reachable: false, healthy: false, probeKind: 'none',
          configSource: params.savedLocalBaseUrl ? 'override' : auto.found ? 'pi_config' : 'kapitsa_default',
          statusText, checkedAt: new Date().toISOString(), probeState: error && /timed?\s*out/i.test(error) ? 'timeout' : 'offline', latencyMs: 0, error,
        });
        if (!this.enableCliAutoDetect && !params.savedLocalRow && !this.localFetchFn) {
          return offlineBase(`Kapitsa local service not probed (${DEFAULT_LOCAL_DEPLOY_BASE_URL}).`, null);
        }
        try {
          return await resolveAndProbeLocalDeploy({
            env: this.envSource, overrideBaseUrl: params.savedLocalBaseUrl, overrideModel: params.savedLocalRow?.defaultModel ?? null,
            apiKey: params.savedLocalApiKey, timeoutMs: Math.min(params.savedLocalTimeoutSec * 1000, 1_500),
            fetchFn: createOriginSafeFetch(this.localFetchFn ?? globalThis.fetch),
          });
        } catch (err) {
          const msg = scrubSecretFromMessage(err instanceof Error ? err.message : String(err), params.savedLocalApiKey);
          return offlineBase(msg, msg);
        }
      })(),
    ]);

    const cliHarnesses = await detectAllCliHarnesses({
      ...this.getCliOptions({ localBaseUrl: params.savedLocalBaseUrl, localApiKey: params.savedLocalApiKey, precomputedLocalDeploy: localProbe }),
      precomputedAgyStatus: antigravityAcp, precomputedCodexStatus: codexCli,
    });
    const entry: ProbeStateSnapshot = {
      key: params.cacheKey, checkedAtMs: Date.now(), probeSeq, checkedAt: localProbe.checkedAt || checkedAt,
      codexCli, antigravityAcp, localProbe, cliHarnesses,
    };

    let shouldCommit = this.probeCacheEpoch === capturedEpoch;
    if (shouldCommit) {
      const [curResetGen, latestPi] = await Promise.all([
        this.readResetGeneration(),
        this.selectProfiles().where(eq(schema.providerProfiles.kind, 'pi_cli')),
      ]);
      if ((params.startResetGen !== undefined && curResetGen !== params.startResetGen) || this.probeCacheEpoch !== capturedEpoch) {
        shouldCommit = false;
      } else if (
        this.hasLocalRowDrifted(params.savedLocalRow, latestPi, {
          enabled: params.savedLocalRow ? (params.startLocalEnabled ?? Boolean(params.savedLocalRow.enabled)) : null,
          baseUrl: params.savedLocalBaseUrl,
          configVer: params.savedLocalRow ? (params.startLocalConfigVersion ?? this.configVerOf(params.savedLocalRow)) : null,
          credVer: params.savedLocalRow ? (params.startLocalCredVersion ?? this.credVerOf(params.savedLocalRow)) : null,
        })
      ) {
        shouldCommit = false;
      }
    }

    if (shouldCommit && probeSeq > this.latestCommittedProbeSeq) {
      this.cachedProbeState = entry;
      this.latestCommittedProbeSeq = probeSeq;
      this.probeRoundGen += 1;
      this.discardSettledProbeFlights();
    } else if (probeSeq < this.latestCommittedProbeSeq && this.cachedProbeState?.key === params.cacheKey && (this.cachedProbeState.probeSeq ?? 0) >= probeSeq) {
      return this.cachedProbeState;
    }
    return entry;
  }

  private triggerBackgroundProbeRefresh(params: Parameters<ModelRouter['runLiveProbes']>[0]): void {
    const startEpoch = params.startEpoch ?? this.probeCacheEpoch;
    if (this.inflightProbeRefresh && this.inflightProbeRefreshEpoch === startEpoch) return;
    this.inflightProbeRefreshEpoch = startEpoch;
    const p = this.runLiveProbes({ ...params, startEpoch }).then(() => undefined, () => undefined).finally(() => {
      if (this.inflightProbeRefresh === p) this.inflightProbeRefresh = null;
    });
    this.inflightProbeRefresh = p;
  }

  private async alignParserServiceSnapshot(
    probeState: ProbeStateSnapshot,
    inputs: ParserSnapshotInputs,
    version: { epoch: number; generation: number; reuseSameRoundHarnesses: boolean },
  ): Promise<{ parserService?: ParserServiceStatus; parserProbeError: string | null }> {
    const getParserStatus = this.getParserStatus;
    if (!getParserStatus) {
      return { ...(probeState.parserService ? { parserService: probeState.parserService } : {}), parserProbeError: probeState.parserProbeError ?? null };
    }
    const r = probeState.parserInputs;
    if (r && r.preferredCliHarnessId === inputs.preferredCliHarnessId && r.multimodalConfigured === inputs.multimodalConfigured
      && r.multimodalProviderLabel === inputs.multimodalProviderLabel && r.multimodalIsRemote === inputs.multimodalIsRemote) {
      return { ...(probeState.parserService ? { parserService: probeState.parserService } : {}), parserProbeError: probeState.parserProbeError ?? null };
    }
    const sameRound = version.reuseSameRoundHarnesses && this.probeCacheEpoch === version.epoch && (probeState.probeSeq ?? Number.MAX_SAFE_INTEGER) >= this.latestCommittedProbeSeq;
    const coalesceKey = [version.epoch, probeState.probeSeq ?? 0, probeState.checkedAtMs, inputs.preferredCliHarnessId ?? '',
      inputs.multimodalConfigured ? 1 : 0, inputs.multimodalProviderLabel ?? '', inputs.multimodalIsRemote ? 1 : 0,
      sameRound ? 1 : 0].join('|');
    const existing = this.inflightParserAlignments.get(coalesceKey);
    if (existing) return existing;

    const run = (async () => {
      let result: { parserService?: ParserServiceStatus; parserProbeError: string | null };
      try {
        const ps = await getParserStatus({
          preferredCliHarnessId: inputs.preferredCliHarnessId,
          multimodalConfigured: inputs.multimodalConfigured,
          multimodalProviderLabel: inputs.multimodalProviderLabel,
          multimodalIsRemote: inputs.multimodalIsRemote,
          ...(sameRound ? { precomputedCliHarnesses: probeState.cliHarnesses, precomputedGeneration: version.generation, precomputedCliHarnessesCheckedAtMs: probeState.checkedAtMs } : {}),
        });
        result = { parserService: ps, parserProbeError: ps.probeError ?? null };
      } catch (err) {
        result = { parserProbeError: scrubSecretFromMessage(err instanceof Error ? err.message : String(err)) };
      }
      if (this.probeCacheEpoch === version.epoch && this.cachedProbeState === probeState) {
        const { parserService: _p, parserProbeError: _e, ...rest } = probeState;
        this.cachedProbeState = { ...rest, ...(result.parserService ? { parserService: result.parserService } : {}), parserProbeError: result.parserProbeError, parserInputs: inputs };
      }
      return result;
    })().finally(() => {
      if (this.inflightParserAlignments.get(coalesceKey) === run) this.inflightParserAlignments.delete(coalesceKey);
    });
    this.inflightParserAlignments.set(coalesceKey, run);
    return run;
  }

  async getOnboardingStatus(opts?: { refresh?: boolean; probeMode?: 'stale-snapshot'; carryProbeState?: ProbeStateSnapshot | null }, attempt = 0): Promise<ModelOnboardingStatus> {
    if (opts?.refresh) this.discardSettledProbeFlights();
    const startEpoch = this.probeCacheEpoch;
    const startHostGen = getHostCliVisionCacheGeneration();
    const [providerRows, bindingRows, slotModes, startResetGen] = await Promise.all([
      this.selectProfiles().orderBy(asc(schema.providerProfiles.createdAt), asc(schema.providerProfiles.id)),
      this.selectBindings(),
      this.readSlotModes(),
      this.readResetGeneration(),
    ]);

    const active = providerRows.filter((r) => !isLegacyRemovedProviderKind(r.kind));
    const savedLocal = active.find((r) => r.kind === 'pi_cli');
    const savedLocalTimeoutSec = normalizeLocalTimeoutSec(parseExtra(savedLocal?.extraConfigJson).timeoutSec, LOCAL_TMO);
    const savedLocalBaseUrl = savedLocal?.baseUrl?.trim() || null;
    const savedLocalEnabled = savedLocal ? Boolean(savedLocal.enabled) : null;
    const savedLocalCfgVer = savedLocal ? this.configVerOf(savedLocal) : null;
    const savedLocalCredVer = savedLocal ? this.credVerOf(savedLocal) : null;
    const savedLocalApiKey = savedLocal && savedLocalBaseUrl ? this.resolveStoredApiKey(savedLocal, 'pi_cli', savedLocalBaseUrl) : null;

    const cacheKey = JSON.stringify([
      startResetGen, savedLocal?.id ?? null, savedLocal?.kind ?? null, savedLocalEnabled,
      normalizeEndpointUrl(savedLocalBaseUrl), savedLocalBaseUrl, savedLocalCfgVer, savedLocalCredVer,
      Boolean(savedLocalApiKey), savedLocal?.defaultModel ?? null, savedLocalTimeoutSec, Boolean(this.getParserStatus),
    ]);
    const probeParams = {
      cacheKey, savedLocalRow: savedLocal, savedLocalBaseUrl, savedLocalApiKey, savedLocalTimeoutSec,
      startEpoch, startResetGen, startLocalConfigVersion: savedLocalCfgVer,
      startLocalEnabled: savedLocalEnabled, startLocalCredVersion: savedLocalCredVer,
    };

    let probeState: ProbeStateSnapshot;
    let isStale = false;
    if (!opts?.refresh && this.cachedProbeState?.key === cacheKey) {
      probeState = this.cachedProbeState;
      if (Date.now() - probeState.checkedAtMs > ModelRouter.PROBE_CACHE_TTL_MS) {
        isStale = true;
        this.triggerBackgroundProbeRefresh(probeParams);
      }
    } else if (opts?.probeMode === 'stale-snapshot' && opts.carryProbeState) {
      const expired = 'Verification result discarded: configuration changed during probe; re-verification required.';
      probeState = {
        ...opts.carryProbeState,
        cliHarnesses: opts.carryProbeState.cliHarnesses.map((h) => h.providerKind === 'pi_cli'
          ? { ...h, loggedIn: false, ready: false, baseUrl: savedLocalBaseUrl ?? h.baseUrl, availableModels: [], statusText: expired, probeError: null }
          : h),
        localProbe: {
          ...opts.carryProbeState.localProbe,
          baseUrl: savedLocalBaseUrl ?? opts.carryProbeState.localProbe.baseUrl,
          isCustomBaseUrl: Boolean(savedLocalBaseUrl),
          defaultModel: savedLocal?.defaultModel ?? opts.carryProbeState.localProbe.defaultModel ?? null,
          availableModels: [], reachable: false, healthy: false, probeKind: 'none', probeState: 'offline',
          latencyMs: 0, error: null, statusText: expired,
        },
      };
      isStale = true;
    } else {
      probeState = await this.runLiveProbes(probeParams);
      let drifted = this.probeCacheEpoch !== startEpoch;
      if (!drifted) {
        const [curResetGen, curPi] = await Promise.all([this.readResetGeneration(), this.selectProfiles().where(eq(schema.providerProfiles.kind, 'pi_cli'))]);
        drifted = curResetGen !== startResetGen || this.hasLocalRowDrifted(savedLocal, curPi, { enabled: savedLocalEnabled,
          baseUrl: savedLocalBaseUrl, configVer: savedLocalCfgVer, credVer: savedLocalCredVer });
      }
      if (drifted) {
        return attempt < 3
          ? this.getOnboardingStatus({ refresh: true }, attempt + 1)
          : this.getOnboardingStatus({ probeMode: 'stale-snapshot', carryProbeState: probeState }, attempt + 1);
      }
    }

    const { codexCli, antigravityAcp, localProbe, cliHarnesses } = probeState;
    const localDeploy: LocalDeployStatusDTO = {
      serviceName: localProbe.serviceName, baseUrl: localProbe.baseUrl ?? DEFAULT_LOCAL_DEPLOY_BASE_URL,
      autoDetectedBaseUrl: localProbe.autoDetectedBaseUrl, isCustomBaseUrl: Boolean(savedLocalBaseUrl) && localProbe.isCustomBaseUrl,
      hasApiKey: Boolean(savedLocal?.apiKeyEncrypted), maskedApiKey: savedLocal?.apiKeyHint ?? null,
      defaultModel: localProbe.defaultModel, autoDetectedModel: localProbe.autoDetectedModel, availableModels: localProbe.availableModels,
      reachable: localProbe.reachable, healthy: localProbe.healthy, probeKind: localProbe.probeKind, configSource: localProbe.configSource,
      timeoutSec: savedLocalTimeoutSec, statusText: localProbe.statusText, checkedAt: localProbe.checkedAt ?? probeState.checkedAt,
      stale: isStale, probeState: localProbe.probeState, latencyMs: localProbe.latencyMs, error: localProbe.error ?? null,
    };

    const preferredReady = selectPreferredReadyHarness(cliHarnesses.filter((h) => this.isCliAutoRouteEligible(h, antigravityAcp, codexCli)), this.envSource.FIELDNOTES_CLI_HARNESS);
    const harnessByKind = new Map(cliHarnesses.map((h) => [h.providerKind, h]));
    const providerMap = new Map(active.map((p) => [p.id, p]));
    const rawMap = new Map(providerRows.map((p) => [p.id, p]));
    const bindingMap = new Map(bindingRows.map((b) => [b.slot, b]));
    const hasEnabled = active.some((p) => p.enabled);
    const hasExplicit = this.hasExplicitNonLegacyBinding(bindingRows, rawMap);

    const emptySlot = (slot: TaskModelSlot, bindingMode: SlotBindingMode = 'auto'): TaskModelBindingDTO => ({
      slot,
      providerId: null,
      providerKind: null,
      providerLabel: null,
      modelId: null,
      configured: false,
      bindingMode,
      isVirtualFallback: false,
    });
    const slots = {} as Record<TaskModelSlot, TaskModelBindingDTO>;
    for (const slot of ALL_TASK_MODEL_SLOTS) {
      if (slotModes[slot] === 'disabled') {
        slots[slot] = emptySlot(slot, 'disabled');
        continue;
      }
      const b = bindingMap.get(slot);
      const rawP = b ? rawMap.get(b.providerId) : undefined;
      if (b && !(rawP && isLegacyRemovedProviderKind(rawP.kind))) {
        const p = providerMap.get(b.providerId);
        const hasCreds = !p || this.isBoundProviderCredReady(p, harnessByKind, antigravityAcp, codexCli, 'onboarding');
        slots[slot] = {
          slot,
          providerId: p?.id ?? null,
          providerKind: p?.kind ?? null,
          providerLabel: p?.label ?? null,
          modelId: b.modelId.trim() || null,
          configured: Boolean(
            p?.enabled && eligibleSlotsForProviderKind(p.kind).includes(slot) && hasCreds && b.modelId.trim().length > 0,
          ),
          bindingMode: 'explicit',
          isVirtualFallback: false,
        };
        continue;
      }
      if (!hasEnabled && !hasExplicit) {
        const envT = this.resolveEnvFallbackTarget(slot);
        if (envT) {
          slots[slot] = {
            slot,
            providerId: envT.providerId,
            providerKind: envT.providerKind,
            providerLabel: envT.providerLabel,
            modelId: envT.modelId,
            configured: true,
            bindingMode: 'auto',
            isVirtualFallback: true,
          };
          continue;
        }
        if (this.enableCliAutoDetect && preferredReady && (slot === 'fast_extract' || slot === 'deep_reasoning')) {
          slots[slot] = {
            slot,
            providerId: `cli:${preferredReady.id}`,
            providerKind: preferredReady.providerKind,
            providerLabel: preferredReady.displayName,
            modelId: preferredReady.id === 'pi' ? (preferredReady.availableModels?.[0] ?? 'default') : 'default',
            configured: true,
            bindingMode: 'auto',
            isVirtualFallback: true,
          };
          continue;
        }
      }
      slots[slot] = slot === 'embedding' && this.enableLocalEmbeddingFallback
        ? { slot, providerId: 'local:deterministic', providerKind: 'local_deterministic', providerLabel: 'Local Deterministic Hash (768-d)',
          modelId: LOCAL_EMB, configured: true, bindingMode: 'auto', isVirtualFallback: true }
        : emptySlot(slot);
    }

    const activeCliHarnessId: CliHarnessId | null =
      slots.deep_reasoning.configured && slots.deep_reasoning.providerKind && isCliProviderKind(slots.deep_reasoning.providerKind)
        ? harnessIdForProviderKind(slots.deep_reasoning.providerKind)
        : slots.fast_extract.configured && slots.fast_extract.providerKind && isCliProviderKind(slots.fast_extract.providerKind)
          ? harnessIdForProviderKind(slots.fast_extract.providerKind) : null;

    const convSlot: 'deep_reasoning' | 'fast_extract' | null = slots.deep_reasoning.configured ? 'deep_reasoning' : slots.fast_extract.configured ? 'fast_extract' : null;
    let activeConversationEngine: ActiveConversationEngineDTO = { configured: false, sourceSlot: null, providerId: null,
      providerKind: null, serviceLabel: 'Not Configured', modelId: null, lastVerifiedAt: null, lastTestOk: null };
    if (convSlot) {
      const cb = slots[convSlot];
      const savedRow = cb.providerId && !isVirtualProviderId(cb.providerId) ? providerMap.get(cb.providerId) : undefined;
      const harness = cb.providerKind && isCliProviderKind(cb.providerKind) ? harnessByKind.get(cb.providerKind) : undefined;
      let lastVerifiedAt: string | null = null;
      let lastTestOk: boolean | null = null;
      if (savedRow) {
        const se = parseExtra(savedRow.extraConfigJson);
        const so = normalizeOrigin(savedRow.baseUrl);
        const sep = normalizeEndpointUrl(savedRow.baseUrl);
        const scv = this.credVerOf(savedRow);
        const scoped = isUrlScopedKind(savedRow.kind, savedRow.baseUrl, se);
        const modelToken = cb.modelId?.trim() || null;
        const modelOk = !isExplicitModelToken(modelToken) || isModelVerifiedInExtra(se, modelToken!, 'text');
        const verified = Boolean(savedRow.lastTestOk === true && savedRow.lastTestedAt && (!scoped || (so && se.verifiedOrigin === so
          && sep && se.verifiedEndpoint === sep)) && se.verifiedKind === savedRow.kind && se.verifiedCredentialVersion === scv
          && modelOk);
        if (verified) {
          lastTestOk = true;
          lastVerifiedAt = savedRow.lastTestedAt!.toISOString();
        } else if (
          savedRow.kind === 'pi_cli'
          && savedRow.lastTestOk !== false
          && normalizeLocalBaseUrl(savedRow.baseUrl)
          && localProbe.healthy
          && normalizeEndpointUrl(localProbe.baseUrl) === sep
        ) {
          lastTestOk = true;
          lastVerifiedAt = localDeploy.checkedAt ?? probeState.checkedAt ?? null;
        } else {
          lastTestOk = this.isRowLastTestFailed(savedRow, se, scv, scoped) ? false : null;
        }
      } else if (harness) {
        const ready = this.isCliAutoRouteEligible(harness, antigravityAcp, codexCli);
        lastTestOk = ready ? true : null;
        lastVerifiedAt = ready ? (harness.checkedAt ?? probeState.checkedAt ?? null) : null;
      }
      activeConversationEngine = {
        configured: true, sourceSlot: convSlot, providerId: cb.providerId, providerKind: cb.providerKind,
        serviceLabel:
          cb.providerKind === 'pi_cli'
            ? localDeploy.serviceName ? `Local Deploy (${localDeploy.serviceName})` : cb.providerLabel || 'Local Deploy'
            : cb.providerLabel || cb.providerKind || 'AI Engine',
        modelId: cb.modelId, lastVerifiedAt, lastTestOk,
        requestedModel: harness?.requestedModel ?? cb.modelId, effectiveModel: harness?.effectiveModel ?? cb.modelId, downgradeReason: harness?.downgradeReason ?? null,
      };
    }

    const embSlot = slots.embedding;
    const embeddingStatus: EmbeddingStatusDTO =
      embSlot.configured && embSlot.providerKind && embSlot.providerKind !== 'local_deterministic' && embSlot.providerId !== 'local:deterministic'
        ? {
          mode: 'external', providerId: embSlot.providerId,
          providerLabel: embSlot.providerLabel ?? embSlot.providerKind,
          modelId: embSlot.modelId ?? 'text-embedding-3-small',
          spaceId: embSlot.modelId ?? 'external-embedding',
          dimensions: EMBEDDING_DIMENSIONS, fallbackReason: null,
        }
        : {
            mode: 'builtin_keyword_hash', providerId: this.enableLocalEmbeddingFallback ? 'local:deterministic' : null, providerLabel: 'Built-in Local Hash Embedding',
            modelId: LOCAL_EMB, spaceId: LOCAL_DETERMINISTIC_EMBEDDING_SPACE_ID, dimensions: EMBEDDING_DIMENSIONS,
            fallbackReason: bindingMap.get('embedding')
              ? 'Bound external embedding provider is disabled or missing credentials; using built-in offline keyword hash similarity (768-d).'
              : 'No external embedding model bound; using built-in offline keyword hash similarity (768-d).',
          };

    const multimodalPlan = this.resolveMultimodalPlanForSlots(slots.multimodal_ingest, providerMap);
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
        { epoch: startEpoch, generation: startHostGen, reuseSameRoundHarnesses: !isStale },
      );
      if (this.probeCacheEpoch !== startEpoch) {
        if (attempt < 3) return this.getOnboardingStatus({ refresh: false }, attempt + 1);
        aligned.parserService = undefined;
        aligned.parserProbeError = 'Parser status discarded: configuration changed during probe; re-read required.';
      } else if (this.cachedProbeState?.key === cacheKey && (probeState.probeSeq ?? 0) < (this.cachedProbeState.probeSeq ?? 0)) {
        if (attempt < 3) return this.getOnboardingStatus({ refresh: false }, attempt + 1);
        isStale = true;
      }
      parserService = aligned.parserService;
      parserProbeError = aligned.parserProbeError;
    }
    if (parserService && (parserService.channels !== undefined || parserService.plannedRoute !== undefined)) {
      parserService = { ...parserService, plannedRoute: computePlannedParserRoute(parserService, multimodalPlan) };
    }

    const cliProbeErrors: Partial<Record<CliHarnessId, string>> = {};
    for (const h of cliHarnesses) if (h.probeError?.trim()) cliProbeErrors[h.id] = h.probeError.trim();
    const probeDiagnostics: ModelProbeDiagnosticsDTO = {
      checkedAt: probeState.checkedAt, stale: isStale, localDeployError: localDeploy.error ?? null,
      ...(Object.keys(cliProbeErrors).length ? { cliProbeErrors } : {}),
      parserProbeError: parserProbeError ?? parserService?.probeError ?? null,
    };

    return {
      configured: slots.fast_extract.configured && slots.deep_reasoning.configured,
      allSlotsConfigured: ALL_TASK_MODEL_SLOTS.every((s) => slots[s].configured),
      slots, providers: active.map((r) => this.toProviderProfileDTO(r)),
      codexCli, antigravityAcp, cliHarnesses, localDeploy, activeCliHarnessId,
      ...(parserService ? { parserService } : {}),
      localEmbeddingFallback: { enabled: this.enableLocalEmbeddingFallback, modelId: LOCAL_EMB, dimensions: EMBEDDING_DIMENSIONS, spaceId: LOCAL_DETERMINISTIC_EMBEDDING_SPACE_ID },
      envDetected: this.getEnvDetection(), complianceNotice: buildGoogleComplianceNotice(),
      activeConversationEngine, embeddingStatus, probeDiagnostics,
    };
  }

  private async verifyCliReadyForBinding(kind: ProviderKind, baseUrl: string | null, label: string): Promise<void> {
    if (!isCliProviderKind(kind) || (kind === 'pi_cli' && normalizeLocalBaseUrl(baseUrl))) return;
    const status = await detectCliHarness(harnessIdForProviderKind(kind), this.getCliOptions({ localBaseUrl: baseUrl }));
    if (!status.installed || !status.loggedIn || !status.ready) {
      throw slotErr(`Cannot bind slots to "${label}" (${kind}): ${status.statusText} Sign in first or save as draft (saveAsDraft: true).`, 400, 'CLI_NOT_READY');
    }
  }

  private async findDedupCandidate(kind: ProviderKind, baseUrl: string | null | undefined, dbOrTx: Pick<AppDatabase, 'select'> = this.db): Promise<ProviderRow | undefined> {
    const active = (await dbOrTx.select().from(schema.providerProfiles).orderBy(asc(schema.providerProfiles.createdAt), asc(schema.providerProfiles.id))).filter((r) => !isLegacyRemovedProviderKind(r.kind));
    return isSingletonProviderKind(kind) ? active.find((r) => r.kind === kind) : active.find((r) => r.kind === kind && normalizeOrigin(r.baseUrl) === normalizeOrigin(baseUrl));
  }

  private async checkRowConcurrencyInTx(
    tx: DbTx,
    providerId: string,
    snap: { initialResetGen: number; configVersion: number; credVersion: number; instanceToken: string | null; createdAtMs: number | null; bindingsSig?: string; errorCode: string; label: string },
  ): Promise<ProviderRow> {
    if ((await this.lockResetGenerationInTx(tx)) !== snap.initialResetGen) {
      throw slotErr(`Model configuration was reset concurrently while ${snap.label}.`, 409, snap.errorCode);
    }
    await tx.execute(sql`SELECT id FROM provider_profiles WHERE id = ${providerId} FOR UPDATE`);
    const [fresh] = await tx.select().from(schema.providerProfiles).where(byProfileId(providerId));
    if (!fresh) throw slotErr(`Provider profile "${providerId}" was deleted concurrently while ${snap.label}.`, 409, snap.errorCode);
    if (this.configVerOf(fresh) !== snap.configVersion || this.credVerOf(fresh) !== snap.credVersion) {
      throw slotErr(`Provider profile "${providerId}" was modified concurrently while ${snap.label}.`, 409, snap.errorCode);
    }
    this.assertSameInstance(fresh, snap.instanceToken, snap.createdAtMs, `Provider profile "${providerId}" was deleted and recreated concurrently while ${snap.label}.`, snap.errorCode);
    if (snap.bindingsSig !== undefined) {
      const [fb, fm] = await Promise.all([tx.select().from(schema.taskModelBindings).where(eq(schema.taskModelBindings.providerId, providerId)), this.readSlotModes(tx)]);
      if (canonicalBindingsSig(fb, fm) !== snap.bindingsSig) {
        throw slotErr(`Slot bindings for "${providerId}" changed concurrently while ${snap.label}.`, 409, snap.errorCode);
      }
    }
    return fresh;
  }

  private async checkSlotsUnchangedInTx(tx: DbTx, slots: Iterable<TaskModelSlot>, initialState: Record<string, string>, label: string): Promise<void> {
    const fresh = slotStateSignature(await this.readSlotModes(tx), await tx.select().from(schema.taskModelBindings));
    for (const slot of slots) {
      if (fresh[slot] !== initialState[slot]) throw slotErr(`Slot "${slot}" changed concurrently while ${label}.`, 409, 'STATE_CONFLICT');
    }
  }

  private async mutateAndRefresh(opts: { ensureSlotModes?: boolean; fn: (tx: DbTx) => Promise<void> }): Promise<ModelOnboardingStatus> {
    await this.runDbMutation(opts);
    return this.finishMutation();
  }

  private async lockExistingProfile(tx: DbTx, cleanId: string): Promise<ProviderRow> {
    await this.lockResetGenerationInTx(tx);
    await tx.execute(sql`SELECT id FROM provider_profiles WHERE id = ${cleanId} FOR UPDATE`);
    const [existing] = await tx.select().from(schema.providerProfiles).where(byProfileId(cleanId));
    if (!existing) throw slotErr(`Provider profile "${cleanId}" does not exist.`, 404, 'PROVIDER_NOT_FOUND');
    return existing;
  }

  async clearProviderCredential(providerId: string): Promise<ModelOnboardingStatus> {
    const cleanId = this.requireId(providerId);
    return this.mutateAndRefresh({
      fn: async (tx) => {
        const existing = await this.lockExistingProfile(tx, cleanId);
        const nextExtra = parseExtra(existing.extraConfigJson);
        nextExtra.credentialOrigin = null;
        nextExtra.credentialKind = null;
        delete nextExtra.headers;
        delete nextExtra.authHeadersOrigin;
        delete nextExtra.authHeadersKind;
        delete nextExtra.authHeadersCredentialVersion;
        delete nextExtra.credentialsJsonEncrypted;
        nextExtra.configVersion = this.configVerOf(existing) + 1;
        nextExtra.credentialVersion = this.credVerOf(existing) + 1;
        clearVerificationState(nextExtra);
        await tx.update(schema.providerProfiles).set({ apiKeyEncrypted: null, apiKeyHint: null, lastTestedAt: null,
          lastTestOk: null, extraConfigJson: nextExtra, updatedAt: new Date() }).where(byProfileId(cleanId));
      },
    });
  }

  private syncExtraFields(
    nextExtra: InternalExtra,
    src: {
      project?: string | null;
      location?: string | null;
      timeoutSec?: number;
      headers?: Record<string, string>;
      credentialsJsonEncrypted?: string | null;
    },
  ): void {
    const assignOrDelete = <K extends 'project' | 'location' | 'credentialsJsonEncrypted'>(
      key: K,
      val: InternalExtra[K] | null | undefined,
    ) => {
      if (val) nextExtra[key] = val;
      else delete nextExtra[key];
    };
    assignOrDelete('project', src.project);
    assignOrDelete('location', src.location);
    if (src.timeoutSec !== undefined) nextExtra.timeoutSec = src.timeoutSec;
    if (src.headers && Object.keys(src.headers).length) nextExtra.headers = src.headers;
    else delete nextExtra.headers;
    assignOrDelete('credentialsJsonEncrypted', src.credentialsJsonEncrypted);
  }

  private isRowLastTestFailed(row: ProviderRow, extra: InternalExtra, credVer: number, scoped: boolean): boolean {
    const origin = normalizeOrigin(row.baseUrl);
    const endpoint = normalizeEndpointUrl(row.baseUrl);
    return (
      row.lastTestOk === false &&
      (!extra.lastTestOrigin || !scoped || extra.lastTestOrigin === origin) &&
      (!extra.lastTestEndpoint || !scoped || extra.lastTestEndpoint === endpoint) &&
      (extra.lastTestCredentialVersion === undefined || extra.lastTestCredentialVersion === credVer)
    );
  }

  async upsertProviderProfile(req: UpsertProviderRequest, opts?: { requireVerification?: boolean }): Promise<ModelOnboardingStatus> {
    const initialResetGen = await this.readResetGeneration();
    const existing = req.id?.trim()
      ? (await this.selectProfiles().where(byProfileId(req.id.trim())))[0]
      : !req.createNew ? await this.findDedupCandidate(req.kind, req.baseUrl) : undefined;

    if (req.clearApiKeyOnly) {
      if (!existing) throw slotErr('Cannot clear credential: provider profile does not exist.', 404, 'PROVIDER_NOT_FOUND');
      return this.clearProviderCredential(existing.id);
    }

    const cleanLabel = (req.label ?? '').trim();
    if (!cleanLabel) throw slotErr('Provider profile label must not be empty.');
    if (req.bindSlots && !req.saveAsDraft) {
      for (const [rawSlot, rawModel] of Object.entries(req.bindSlots)) {
        const slot = rawSlot as TaskModelSlot;
        if (!ALL_TASK_MODEL_SLOTS.includes(slot)) throw slotErr(`Unknown task model slot "${rawSlot}".`);
        if (typeof rawModel === 'string' && rawModel.trim()) assertSlotCompatibleWithKind(slot, req.kind, cleanLabel);
      }
    }

    const providerId = existing?.id || req.id?.trim() || `prov-${req.kind.replace(/_/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    const existedBefore = Boolean(existing);
    const initialCfgVer = existing ? this.configVerOf(existing) : 0;
    const initialCredVer = existing ? this.credVerOf(existing) : 0;
    const [existingBindings, initialSlotModes, allBindings] = await Promise.all([
      existing ? this.selectBindings().where(eq(schema.taskModelBindings.providerId, existing.id)) : Promise.resolve([]),
      this.readSlotModes(),
      this.selectBindings(),
    ]);
    const initialBindingsSig = canonicalBindingsSig(existingBindings, initialSlotModes);
    const initialInstToken = existing ? instanceTokenOf(parseExtra(existing.extraConfigJson)) : null;
    const initialCreatedMs = existing ? existing.createdAt.getTime() : null;
    const initialSlotState = slotStateSignature(initialSlotModes, allBindings);
    const writtenSlots = new Set<TaskModelSlot>();
    if (!req.saveAsDraft) {
      for (const [s, m] of Object.entries(req.bindSlots ?? {})) if (ALL_TASK_MODEL_SLOTS.includes(s as TaskModelSlot) && typeof m === 'string' && m.trim()) writtenSlots.add(s as TaskModelSlot);
      for (const s of Object.keys(req.slotModes ?? {})) if (ALL_TASK_MODEL_SLOTS.includes(s as TaskModelSlot)) writtenSlots.add(s as TaskModelSlot);
    }

    const prevExtra = parseExtra(existing?.extraConfigJson);
    const autoConfig = readLocalDeployAutoConfig(this.envSource);
    const baseUrl = req.baseUrl !== undefined ? (req.baseUrl?.trim() || null)
      : existing ? (existing.baseUrl ?? null)
      : req.kind === 'pi_cli' ? (this.cachedProbeState?.localProbe.healthy && this.cachedProbeState.localProbe.baseUrl ? this.cachedProbeState.localProbe.baseUrl : autoConfig.baseUrl ?? null)
      : null;
    const trimmedReqModel = req.defaultModel?.trim() || null;
    const defaultModel = req.defaultModel === undefined ? (existing?.defaultModel ?? null)
      : req.kind === 'pi_cli' && trimmedReqModel === 'default' && existing?.defaultModel && existing.defaultModel !== 'default' ? existing.defaultModel
      : req.kind === 'pi_cli' && (!trimmedReqModel || trimmedReqModel === 'default') && !existing ? (this.cachedProbeState?.localProbe.defaultModel || autoConfig.defaultModel || trimmedReqModel)
      : trimmedReqModel;

    const prevOrigin = existing ? normalizeOrigin(existing.baseUrl) : null;
    const prevCredOrigin = existing ? this.credOriginOf(existing) : null;
    const nextOrigin = normalizeOrigin(baseUrl);
    const kindChanged = Boolean(existing && existing.kind !== req.kind);
    const originChanged = Boolean(existing && (prevOrigin !== nextOrigin || (prevCredOrigin !== null && prevCredOrigin !== nextOrigin)));
    const endpointChanged = Boolean(existing && normalizeEndpointUrl(existing.baseUrl) !== normalizeEndpointUrl(baseUrl));
    const urlBased = isUrlScopedKind(req.kind, baseUrl, prevExtra);
    const existingHasCreds = Boolean(existing && (existing.apiKeyEncrypted || prevExtra.credentialsJsonEncrypted || hasAuthHeaders(prevExtra.headers)));
    const canReuse = Boolean(existing && existingHasCreds && !kindChanged && !originChanged && canAttachStoredCredentials(existing, req.kind, baseUrl, 'saved')
      && this.areAuthHeadersBound(existing, req.kind, baseUrl, 'saved'));
    const authMode = resolveEffectiveAuthMode({ authMode: req.authMode, apiKey: req.apiKey, extraConfig: req.extraConfig,
      hasExplicitProfileId: Boolean(req.id?.trim() && existing), canReuseStoredCredentials: canReuse });
    const hasNewKey = typeof req.apiKey === 'string' && req.apiKey.trim().length > 0;
    const resolvedTimeoutSec = req.timeoutSec !== undefined || req.extraConfig?.timeoutSec !== undefined
      ? normalizeLocalTimeoutSec(req.timeoutSec ?? req.extraConfig?.timeoutSec)
      : prevExtra.timeoutSec !== undefined ? normalizeLocalTimeoutSec(prevExtra.timeoutSec)
      : req.kind === 'pi_cli' ? LOCAL_TMO : undefined;
    const reqHeaders = req.extraConfig?.headers !== undefined ? cleanHeaderRecord(req.extraConfig.headers) : undefined;
    const nextHeaders = resolveNextHeaders(reqHeaders, prevExtra.headers, { authMode, originChanged, kindChanged, nullApiKey: req.apiKey === null });

    const resolveApiKeyUpdate = (preserveOnKeep: boolean) => {
      if (hasNewKey && authMode !== 'anonymous') {
        const k = req.apiKey!.trim();
        if (!isRealEnvApiKey(k)) throw slotErr(`API key "${k}" is a placeholder value. Provide a valid API key instead.`);
        return { encrypted: encryptSecret(k, this.cryptoOptions), hint: maskApiKey(k), plain: k, changed: this.safeDecrypt(existing?.apiKeyEncrypted) !== k };
      }
      if (req.apiKey === null || authMode === 'anonymous' || authMode === 'replace' || originChanged || kindChanged) {
        return { encrypted: null, hint: null, plain: null, changed: Boolean(existing?.apiKeyEncrypted) };
      }
      const enc = preserveOnKeep ? (existing?.apiKeyEncrypted ?? null) : null;
      return { encrypted: enc, hint: preserveOnKeep ? (existing?.apiKeyHint ?? null) : null, plain: this.safeDecrypt(enc), changed: false };
    };

    // Draft-on-active-provider path (F08 & R2-04): store inside extraConfigJson.unverifiedDraft.
    if (req.saveAsDraft && existing?.enabled && (existing.lastTestOk === true || existingBindings.length > 0)) {
      const keyUpd = resolveApiKeyUpdate(true);
      let draftCredsEnc: string | undefined;
      let draftLastError: string | null = null;
      if (req.kind === 'vertex_adc') {
        if (req.extraConfig?.credentialsJson !== undefined) {
          const raw = req.extraConfig.credentialsJson?.trim() ?? '';
          const v = validateVertexCredentialsJson(raw);
          if (!v.ok) draftLastError = v.message;
          else draftCredsEnc = encryptSecret(raw, this.cryptoOptions);
        } else if (!kindChanged && prevExtra.credentialsJsonEncrypted) draftCredsEnc = prevExtra.credentialsJsonEncrypted;
      }
      const draftProject = req.extraConfig?.project !== undefined ? req.extraConfig.project.trim() || undefined : prevExtra.project;
      const draftLocation = req.extraConfig?.location !== undefined ? req.extraConfig.location.trim() || undefined : prevExtra.location;
      const draftEntry: InternalDraft = {
        draftId: crypto.randomUUID(), draftVersion: Math.max(prevExtra.lastDraftVersion ?? 0, prevExtra.unverifiedDraft?.draftVersion ?? 0) + 1,
        kind: req.kind, label: cleanLabel, baseUrl, defaultModel,
        ...(resolvedTimeoutSec !== undefined ? { timeoutSec: resolvedTimeoutSec } : {}),
        ...(draftProject ? { project: draftProject } : {}), ...(draftLocation ? { location: draftLocation } : {}),
        apiKeyEncrypted: keyUpd.encrypted, apiKeyHint: keyUpd.hint,
        ...(draftCredsEnc ? { credentialsJsonEncrypted: draftCredsEnc } : {}),
        ...(nextHeaders && Object.keys(nextHeaders).length ? { headers: nextHeaders } : {}),
        lastTestError: draftLastError, savedAt: new Date().toISOString(),
      };
      await this.runDbMutation({
        fn: async (tx) => {
          const fresh = await this.checkRowConcurrencyInTx(tx, providerId, {
            initialResetGen, configVersion: initialCfgVer, credVersion: initialCredVer,
            instanceToken: initialInstToken, createdAtMs: initialCreatedMs,
            bindingsSig: initialBindingsSig, errorCode: 'STATE_CONFLICT', label: 'saving draft',
          });
          const fe = parseExtra(fresh.extraConfigJson);
          const dv = Math.max(fe.lastDraftVersion ?? 0, fe.unverifiedDraft?.draftVersion ?? 0) + 1;
          fe.configVersion = this.configVerOf(fresh) + 1;
          fe.lastDraftVersion = dv;
          fe.unverifiedDraft = { ...draftEntry, draftVersion: dv };
          await tx.update(schema.providerProfiles).set({ extraConfigJson: fe, updatedAt: new Date() }).where(byProfileId(providerId));
        },
      });
      return this.finishMutation();
    }

    let vertexFailedMsg: string | null = null;
    let validCredsToEncrypt: string | null = null;
    if (req.kind === 'vertex_adc') {
      if (req.extraConfig?.credentialsJson !== undefined) {
        const raw = req.extraConfig.credentialsJson?.trim() ?? '';
        const v = validateVertexCredentialsJson(raw);
        if (!v.ok) {
          if (req.saveAsDraft) vertexFailedMsg = v.message;
          else throw slotErr(v.message, 400, 'INVALID_CREDENTIALS_JSON');
        } else validCredsToEncrypt = raw;
      } else if (!req.saveAsDraft && req.bindSlots && Object.values(req.bindSlots).some((v) => typeof v === 'string' && v.trim()) && prevExtra.credentialsJsonEncrypted && !kindChanged) {
        const v = validateVertexCredentialsJson(decryptSecret(prevExtra.credentialsJsonEncrypted, this.cryptoOptions));
        if (!v.ok) throw slotErr(v.message, 400, 'INVALID_CREDENTIALS_JSON');
      }
    }

    const allowedSlots = eligibleSlotsForProviderKind(req.kind);
    const disallowedSlots = ALL_TASK_MODEL_SLOTS.filter((s) => !allowedSlots.includes(s));
    const effectiveEnabled = req.saveAsDraft ? false : req.enabled !== undefined ? Boolean(req.enabled) : existing ? Boolean(existing.enabled) : true;
    const bindMap = new Map<TaskModelSlot, string>();
    if (!req.saveAsDraft) {
      for (const b of existingBindings) if (!disallowedSlots.includes(b.slot) && req.slotModes?.[b.slot] !== 'disabled' && req.slotModes?.[b.slot] !== 'auto' && b.modelId.trim()) bindMap.set(b.slot,
        b.modelId.trim());
      for (const [rs, rm] of Object.entries(req.bindSlots ?? {})) {
        const s = rs as TaskModelSlot;
        const m = typeof rm === 'string' ? rm.trim() : '';
        if (m && !disallowedSlots.includes(s) && req.slotModes?.[s] !== 'disabled' && req.slotModes?.[s] !== 'auto') bindMap.set(s, m);
      }
    }
    const effectiveBindings = [...bindMap.entries()].map(([slot, modelId]) => ({ slot, modelId }));
    if (!req.saveAsDraft && effectiveBindings.length) await this.verifyCliReadyForBinding(req.kind, baseUrl, cleanLabel);

    const keyUpd = resolveApiKeyUpdate(!kindChanged);
    let candCredJson: string | undefined;
    let credJsonChanged = Boolean(kindChanged && prevExtra.credentialsJsonEncrypted);
    let nextCredJsonEnc: string | undefined = !kindChanged ? prevExtra.credentialsJsonEncrypted : undefined;
    if (validCredsToEncrypt) {
      candCredJson = validCredsToEncrypt;
      if (this.safeDecrypt(prevExtra.credentialsJsonEncrypted) !== validCredsToEncrypt) credJsonChanged = true;
      nextCredJsonEnc = encryptSecret(validCredsToEncrypt, this.cryptoOptions);
    } else if (vertexFailedMsg) {
      if (prevExtra.credentialsJsonEncrypted) credJsonChanged = true;
      nextCredJsonEnc = undefined;
    } else if (nextCredJsonEnc) {
      candCredJson = this.safeDecrypt(nextCredJsonEnc) ?? undefined;
    }

    const headersChanged = canonicalHeadersSig(prevExtra.headers) !== canonicalHeadersSig(nextHeaders);
    const hasAnyCred = Boolean(keyUpd.encrypted || nextCredJsonEnc || hasAuthHeaders(nextHeaders));
    const credChanged = existing ? (originChanged || kindChanged || keyUpd.changed || credJsonChanged || headersChanged) : false;
    const nextCredVer = existing ? (credChanged ? initialCredVer + 1 : initialCredVer) : (hasAnyCred || Boolean(nextHeaders && Object.keys(nextHeaders).length) ? 1 : 0);

    const nextExtra: InternalExtra = { ...prevExtra, configVersion: existing ? initialCfgVer + 1 : 1, credentialVersion: nextCredVer };
    delete nextExtra.unverifiedDraft;
    this.syncExtraFields(nextExtra, {
      project: req.extraConfig?.project !== undefined ? (req.extraConfig.project.trim() || null) : prevExtra.project,
      location: req.extraConfig?.location !== undefined ? (req.extraConfig.location.trim() || null) : prevExtra.location,
      timeoutSec: resolvedTimeoutSec,
      headers: nextHeaders,
      credentialsJsonEncrypted: nextCredJsonEnc,
    });
    applyCredMeta(nextExtra, { kind: req.kind, origin: nextOrigin, isUrlBased: urlBased, credVersion: nextCredVer, hasCred: hasAnyCred, headers: nextHeaders });
    if (vertexFailedMsg) nextExtra.lastTestError = vertexFailedMsg;

    const configUnchanged = Boolean(existing && !originChanged && !endpointChanged && !kindChanged && !credChanged);
    let lastTestOkUpdate: boolean | null | undefined;
    let lastTestedAtUpdate: Date | null | undefined;
    if (vertexFailedMsg) {
      lastTestOkUpdate = false;
      lastTestedAtUpdate = new Date();
    } else if (existing && !configUnchanged) {
      clearVerificationState(nextExtra);
      lastTestOkUpdate = null;
      lastTestedAtUpdate = null;
    }

    if (!req.saveAsDraft && req.kind === 'vertex_adc' && (effectiveEnabled || effectiveBindings.length) && !this.hasValidVertexAuth(nextExtra)) {
      throw slotErr('Vertex AI ADC is not configured: provide valid credentialsJson or configure GOOGLE_CLOUD_PROJECT + Application Default Credentials.', 400, 'VERTEX_ADC_NOT_CONFIGURED');
    }

    let outcomes: VerificationOutcome[] = [];
    if (!req.saveAsDraft && req.kind !== 'local_deterministic' && (effectiveEnabled || effectiveBindings.length)) {
      if (configUnchanged && existing?.lastTestOk === false) {
        throw slotErr(`Cannot activate or bind "${cleanLabel}" (${req.kind}): last connection check failed. Run and pass a connectivity test first.`, 400, 'PROVIDER_VERIFICATION_FAILED');
      }
      outcomes = await this.verifyTargets({
        contextLabel: `Cannot activate or bind "${cleanLabel}" (${req.kind})`,
        kind: req.kind, baseUrl, apiKey: keyUpd.plain ?? (req.kind === 'gemini_api' && !baseUrl ? this.getEnvGeminiApiKey() : null),
        credentialsJson: candCredJson, headers: nextHeaders, project: nextExtra.project, location: nextExtra.location,
        timeoutSec: resolvedTimeoutSec ?? LOCAL_TMO,
        targets: this.buildProbeTargets(effectiveBindings, defaultModel, allowedSlots),
        existingRow: existing, credVersion: nextCredVer, configUnchanged, initialResetGen, requireVerification: opts?.requireVerification,
      });
    }

    const now = new Date();
    if (outcomes.length) {
      this.applyVerifiedOutcomes({ extra: nextExtra, kind: req.kind, baseUrl, credVersion: nextCredVer, outcomes });
      lastTestOkUpdate = true;
      lastTestedAtUpdate = now;
    }

    const commonRowFields = {
      kind: req.kind, label: cleanLabel, baseUrl, apiKeyEncrypted: keyUpd.encrypted, apiKeyHint: keyUpd.hint, defaultModel,
      extraConfigJson: nextExtra, enabled: effectiveEnabled,
      ...(lastTestOkUpdate !== undefined ? { lastTestOk: lastTestOkUpdate, lastTestedAt: lastTestedAtUpdate ?? null } : {}),
      updatedAt: now,
    };
    const hasModeOrBind = Boolean(!req.saveAsDraft && (req.slotModes || Object.values(req.bindSlots ?? {}).some((m) => typeof m === 'string' && m.trim())));
    await this.runDbMutation({
      ensureSlotModes: hasModeOrBind,
      fn: async (tx) => {
        if ((await this.lockResetGenerationInTx(tx)) !== initialResetGen) throw slotErr('Model configuration was reset concurrently while saving provider profile.', 409, 'STATE_CONFLICT');
        await this.checkSlotsUnchangedInTx(tx, writtenSlots, initialSlotState, 'saving provider profile');
        if (existedBefore) {
          await this.checkRowConcurrencyInTx(tx, providerId, { initialResetGen, configVersion: initialCfgVer, credVersion: initialCredVer,
            instanceToken: initialInstToken, createdAtMs: initialCreatedMs, bindingsSig: initialBindingsSig, errorCode: 'STATE_CONFLICT',
            label: 'saving provider profile' });
          await tx.update(schema.providerProfiles).set(commonRowFields).where(byProfileId(providerId));
          if (disallowedSlots.length && !req.saveAsDraft) {
            await tx.delete(schema.taskModelBindings).where(and(eq(schema.taskModelBindings.providerId, providerId), inArray(schema.taskModelBindings.slot, disallowedSlots)));
          }
        } else {
          await tx.execute(sql`SELECT id FROM provider_profiles WHERE id = ${providerId} FOR UPDATE`);
          if ((await tx.select({ id: schema.providerProfiles.id }).from(schema.providerProfiles).where(byProfileId(providerId)))[0]) {
            throw slotErr(`Provider profile "${providerId}" was created concurrently.`, 409, 'STATE_CONFLICT');
          }
          if (!req.id?.trim() && !req.createNew) {
            await tx.execute(sql`SELECT id FROM provider_profiles FOR UPDATE`);
            const dup = await this.findDedupCandidate(req.kind, baseUrl, tx);
            if (dup) throw slotErr(`A matching provider profile ("${dup.id}") was created concurrently.`, 409, 'STATE_CONFLICT');
          }
          nextExtra.instanceToken = crypto.randomUUID();
          await tx.insert(schema.providerProfiles).values({ id: providerId, ...commonRowFields, createdAt: now });
        }
        if (!req.saveAsDraft) {
          for (const [rs, rm] of Object.entries(req.bindSlots ?? {})) {
            if (typeof rm === 'string' && rm.trim()) await upsertBindingSql(tx, rs as TaskModelSlot, providerId, rm.trim(), now);
          }
          for (const [rs, mode] of Object.entries(req.slotModes ?? {})) {
            const slot = rs as TaskModelSlot;
            if (!ALL_TASK_MODEL_SLOTS.includes(slot)) continue;
            if (mode === 'auto' || mode === 'disabled') {
              await tx.delete(schema.taskModelBindings).where(eq(schema.taskModelBindings.slot, slot));
              await setSlotModeSql(tx, slot, mode, now.getTime());
            } else if (mode === 'explicit') await setSlotModeSql(tx, slot, 'explicit', now.getTime());
          }
        }
        if (this.beforeCommitHook) await this.beforeCommitHook({ op: 'upsertProviderProfile' });
      },
    });
    return this.finishMutation();
  }

  async promoteUnverifiedDraft(providerId: string, opts?: { requireVerification?: boolean }): Promise<ModelOnboardingStatus> {
    const cleanId = this.requireId(providerId);
    const initialResetGen = await this.readResetGeneration();
    const [existing] = await this.selectProfiles().where(byProfileId(cleanId));
    if (!existing) throw slotErr(`Provider profile "${cleanId}" does not exist.`, 404, 'PROVIDER_NOT_FOUND');
    const prevExtra = parseExtra(existing.extraConfigJson);
    const draft = prevExtra.unverifiedDraft;
    if (!draft) throw slotErr(`Provider profile "${cleanId}" has no unverified draft to promote.`, 400, 'NO_UNVERIFIED_DRAFT');

    const initialCfgVer = this.configVerOf(existing);
    const initialCredVer = this.credVerOf(existing);
    const [existingBindings, initialSlotModes] = await Promise.all([
      this.selectBindings().where(eq(schema.taskModelBindings.providerId, cleanId)),
      this.readSlotModes(),
    ]);
    const initialBindingsSig = canonicalBindingsSig(existingBindings, initialSlotModes);
    const initialInstToken = instanceTokenOf(prevExtra);
    const initialCreatedMs = existing.createdAt.getTime();

    if (draft.kind === 'vertex_adc') {
      if (draft.credentialsJsonEncrypted) await this.checkVertexCredsOrThrow(draft.credentialsJsonEncrypted);
      else if (!this.getEnvDetection().vertexAdc) {
        throw slotErr('Vertex AI ADC is not configured: provide valid credentialsJson or configure GOOGLE_CLOUD_PROJECT + Application Default Credentials.', 400, 'VERTEX_ADC_NOT_CONFIGURED');
      }
    }

    const draftOrigin = normalizeOrigin(draft.baseUrl);
    const originChanged = normalizeOrigin(existing.baseUrl) !== draftOrigin;
    const endpointChanged = normalizeEndpointUrl(existing.baseUrl) !== normalizeEndpointUrl(draft.baseUrl);
    const kindChanged = existing.kind !== draft.kind;
    const urlBased = isUrlScopedKind(draft.kind, draft.baseUrl, prevExtra);
    const allowedSlots = eligibleSlotsForProviderKind(draft.kind);
    const disallowedSlots = ALL_TASK_MODEL_SLOTS.filter((s) => !allowedSlots.includes(s));
    const retained = existingBindings.filter((b) => allowedSlots.includes(b.slot) && initialSlotModes[b.slot] !== 'disabled' && b.modelId.trim());
    if (retained.length) await this.verifyCliReadyForBinding(draft.kind, draft.baseUrl ?? null, draft.label);

    const draftKey = this.safeDecrypt(draft.apiKeyEncrypted);
    const draftCredJson = this.safeDecrypt(draft.credentialsJsonEncrypted) ?? undefined;
    const outcomes = draft.kind === 'local_deterministic' ? [] : await this.verifyTargets({
      contextLabel: `Cannot promote draft for "${draft.label}" (${draft.kind})`,
      kind: draft.kind, baseUrl: draft.baseUrl ?? null, apiKey: draftKey ?? (draft.kind === 'gemini_api' && !draft.baseUrl ? this.getEnvGeminiApiKey() : null),
      credentialsJson: draftCredJson, headers: draft.headers, project: draft.project, location: draft.location,
      timeoutSec: draft.timeoutSec ?? LOCAL_TMO,
      targets: this.buildProbeTargets(retained.map((b) => ({ slot: b.slot, modelId: b.modelId.trim() })), draft.defaultModel?.trim() || null, allowedSlots),
      credVersion: initialCredVer, configUnchanged: false, initialResetGen, requireVerification: opts?.requireVerification,
    });

    const credChanged = originChanged || kindChanged || (existing.apiKeyEncrypted ?? null) !== (draft.apiKeyEncrypted ?? null)
      || (prevExtra.credentialsJsonEncrypted ?? null) !== (draft.credentialsJsonEncrypted ?? null) || canonicalHeadersSig(prevExtra.headers) !== canonicalHeadersSig(draft.headers);
    const nextCredVer = credChanged ? initialCredVer + 1 : initialCredVer;
    const nextExtra: InternalExtra = { ...prevExtra };
    delete nextExtra.unverifiedDraft;
    nextExtra.configVersion = initialCfgVer + 1;
    nextExtra.credentialVersion = nextCredVer;
    this.syncExtraFields(nextExtra, {
      project: draft.project,
      location: draft.location,
      timeoutSec: draft.timeoutSec,
      headers: draft.headers,
      credentialsJsonEncrypted: draft.credentialsJsonEncrypted,
    });
    applyCredMeta(nextExtra, { kind: draft.kind, origin: draftOrigin, isUrlBased: urlBased, credVersion: nextCredVer,
      hasCred: Boolean(draft.apiKeyEncrypted || draft.credentialsJsonEncrypted || hasAuthHeaders(draft.headers)),
      headers: draft.headers });
    if (outcomes.length) this.applyVerifiedOutcomes({ extra: nextExtra, kind: draft.kind, baseUrl: draft.baseUrl ?? null, credVersion: nextCredVer, outcomes, resetExisting: true });
    else if (credChanged || endpointChanged) clearVerificationState(nextExtra);

    const now = new Date();
    await this.runDbMutation({
      fn: async (tx) => {
        const fresh = await this.checkRowConcurrencyInTx(tx, cleanId, { initialResetGen, configVersion: initialCfgVer,
          credVersion: initialCredVer, instanceToken: initialInstToken, createdAtMs: initialCreatedMs, bindingsSig: initialBindingsSig,
          errorCode: 'DRAFT_CONFLICT', label: 'promoting draft' });
        const fd = parseExtra(fresh.extraConfigJson).unverifiedDraft;
        if (!fd || (fd.draftId ?? null) !== (draft.draftId ?? null) || (fd.draftVersion ?? null) !== (draft.draftVersion ?? null) || fd.savedAt !== draft.savedAt) {
          throw slotErr(`Unverified draft for "${cleanId}" was modified or discarded concurrently while promoting.`, 409, 'DRAFT_CONFLICT');
        }
        await tx.update(schema.providerProfiles).set({
          kind: draft.kind, label: draft.label, baseUrl: draft.baseUrl ?? null, apiKeyEncrypted: draft.apiKeyEncrypted ?? null,
            apiKeyHint: draft.apiKeyHint ?? null, defaultModel: draft.defaultModel ?? null,
          extraConfigJson: nextExtra, enabled: true,
          ...(outcomes.length ? { lastTestOk: true, lastTestedAt: now } : credChanged || endpointChanged ? { lastTestOk: null, lastTestedAt: null } : {}),
          updatedAt: now,
        }).where(byProfileId(cleanId));
        if (disallowedSlots.length) await tx.delete(schema.taskModelBindings).where(and(eq(schema.taskModelBindings.providerId, cleanId), inArray(schema.taskModelBindings.slot, disallowedSlots)));
      },
    });
    return this.finishMutation();
  }

  async discardUnverifiedDraft(providerId: string): Promise<ModelOnboardingStatus> {
    const cleanId = this.requireId(providerId);
    return this.mutateAndRefresh({
      fn: async (tx) => {
        const existing = await this.lockExistingProfile(tx, cleanId);
        const nextExtra = parseExtra(existing.extraConfigJson);
        delete nextExtra.unverifiedDraft;
        nextExtra.configVersion = this.configVerOf(existing) + 1;
        await tx.update(schema.providerProfiles).set({ extraConfigJson: nextExtra, updatedAt: new Date() }).where(byProfileId(cleanId));
      },
    });
  }

  async updateSlotBindings(req: UpdateBindingsRequest, opts?: { requireVerification?: boolean }): Promise<ModelOnboardingStatus> {
    const initialResetGen = await this.readResetGeneration();
    const initialSlotState = slotStateSignature(await this.readSlotModes(), await this.selectBindings());
    const providerMap = new Map((await this.selectProfiles()).map((p) => [p.id, p]));
    const snaps = new Map<string, { configVersion: number; credVersion: number; kind: ProviderKind; endpoint: string | null; instanceToken: string | null; createdAtMs: number }>();
    const toDelete: TaskModelSlot[] = [];
    const toUpsert: Array<{ slot: TaskModelSlot; providerId: string; modelId: string }> = [];
    const nextDisabled = new Set<TaskModelSlot>();
    const verUpdates = new Map<string, VerificationOutcome[]>();
    const verifiedCombos = new Set<string>();
    const affectedSlots = new Set<TaskModelSlot>();

    for (const entry of req.bindings ?? []) {
      if (!ALL_TASK_MODEL_SLOTS.includes(entry.slot)) throw slotErr(`Unknown task model slot "${String(entry.slot)}".`);
      affectedSlots.add(entry.slot);
      const mode = entry.mode;
      if (mode !== undefined && mode !== 'auto' && mode !== 'explicit' && mode !== 'disabled') throw slotErr(`Invalid slot binding mode "${String(mode)}".`);
      const pid = entry.providerId?.trim() || '';
      const mid = entry.modelId?.trim() || '';
      if (mode === 'disabled' || mode === 'auto' || isVirtualProviderId(pid) || !pid || !mid) {
        toDelete.push(entry.slot);
        if (mode === 'disabled') nextDisabled.add(entry.slot);
        else nextDisabled.delete(entry.slot);
        continue;
      }
      const p = providerMap.get(pid);
      if (!p || isLegacyRemovedProviderKind(p.kind)) throw slotErr(`Provider profile "${pid}" does not exist.`);
      if (!p.enabled) throw slotErr(`Provider profile "${p.label}" is disabled/draft and cannot be bound to slot "${entry.slot}".`);
      if (!snaps.has(p.id)) {
        snaps.set(p.id, { configVersion: this.configVerOf(p), credVersion: this.credVerOf(p), kind: p.kind, endpoint: normalizeEndpointUrl(p.baseUrl),
          instanceToken: instanceTokenOf(parseExtra(p.extraConfigJson)), createdAtMs: p.createdAt.getTime() });
      }
      assertSlotCompatibleWithKind(entry.slot, p.kind, p.label);
      const pe = parseExtra(p.extraConfigJson);
      if (p.kind === 'vertex_adc') {
        await this.checkVertexCredsOrThrow(pe.credentialsJsonEncrypted);
        if (!this.hasValidVertexAuth(pe)) {
        throw slotErr(
          'Vertex AI ADC is not configured: provide valid credentialsJson or configure GOOGLE_CLOUD_PROJECT + Application Default Credentials.',
          400, 'VERTEX_ADC_NOT_CONFIGURED',
        );
      }
      }
      await this.verifyCliReadyForBinding(p.kind, p.baseUrl ?? null, p.label);

      if (p.kind !== 'local_deterministic') {
        const capGroup: 'text' | 'embedding' = entry.slot === 'embedding' ? 'embedding' : 'text';
        const pCredVer = this.credVerOf(p);
        if (this.isRowLastTestFailed(p, pe, pCredVer, isOriginScopedProviderKind(p.kind, p.baseUrl, pe))) {
          throw slotErr(`Cannot bind "${p.label}" (${p.kind}) to slot "${entry.slot}": last connection check failed. Run and pass a connectivity test first.`, 400, 'PROVIDER_VERIFICATION_FAILED');
        }
        const comboKey = `${p.id}:${capGroup}:${normalizeModelToken(mid)}`;
        if (!verifiedCombos.has(comboKey)) {
          const apiKey = this.resolveStoredApiKey(p, p.kind, p.baseUrl, true);
          const outcomes = await this.verifyTargets({
            contextLabel: `Cannot bind "${p.label}" (${p.kind}) to slot "${entry.slot}"`,
            kind: p.kind, baseUrl: p.baseUrl ?? null, apiKey, credentialsJson: this.safeDecrypt(pe.credentialsJsonEncrypted) ?? undefined,
            headers: this.resolveBoundHeaders(p, p.kind, p.baseUrl),
            project: pe.project, location: pe.location, timeoutSec: normalizeLocalTimeoutSec(pe.timeoutSec, LOCAL_TMO),
            targets: [{ slot: entry.slot, capGroup, modelId: mid }], existingRow: p, credVersion: pCredVer, configUnchanged: true, initialResetGen, requireVerification: opts?.requireVerification,
          });
          if (outcomes.length) {
            verifiedCombos.add(comboKey);
            verUpdates.set(p.id, [...(verUpdates.get(p.id) ?? []), ...outcomes]);
          }
        }
      }
      nextDisabled.delete(entry.slot);
      toUpsert.push({ slot: entry.slot, providerId: pid, modelId: mid });
    }

    const now = new Date();
    const refIds = [...new Set([...toUpsert.map((i) => i.providerId), ...verUpdates.keys()])].sort((a, b) => a.localeCompare(b));
    await this.runDbMutation({
      ensureSlotModes: toDelete.length > 0 || toUpsert.length > 0,
      fn: async (tx) => {
        if ((await this.lockResetGenerationInTx(tx)) !== initialResetGen) throw slotErr('Model configuration was reset concurrently while updating slot bindings.', 409, 'STATE_CONFLICT');
        const locked = new Map<string, ProviderRow>();
        for (const pid of refIds) {
          const snap = snaps.get(pid)!;
          const cur = await this.checkRowConcurrencyInTx(tx, pid, { initialResetGen, configVersion: snap.configVersion,
            credVersion: snap.credVersion, instanceToken: snap.instanceToken, createdAtMs: snap.createdAtMs, errorCode: 'STATE_CONFLICT',
            label: 'updating slot bindings' });
          if (!cur.enabled || cur.kind !== snap.kind || normalizeEndpointUrl(cur.baseUrl) !== snap.endpoint) {
            throw slotErr(`Provider profile "${pid}" changed or was deleted concurrently while updating slot bindings.`, 409, 'STATE_CONFLICT');
          }
          locked.set(pid, cur);
        }
        await this.checkSlotsUnchangedInTx(tx, affectedSlots, initialSlotState, 'updating slot bindings');
        for (const [pid, outcomes] of verUpdates.entries()) {
          const cur = locked.get(pid)!;
          const extra = parseExtra(cur.extraConfigJson);
          this.applyVerifiedOutcomes({ extra, kind: cur.kind, baseUrl: cur.baseUrl ?? null, credVersion: this.credVerOf(cur), outcomes });
          await tx.update(schema.providerProfiles).set({ lastTestOk: true, lastTestedAt: now, extraConfigJson: extra, updatedAt: now }).where(byProfileId(pid));
        }
        for (const slot of toDelete) {
          await tx.delete(schema.taskModelBindings).where(eq(schema.taskModelBindings.slot, slot));
          await setSlotModeSql(tx, slot, nextDisabled.has(slot) ? 'disabled' : 'auto', now.getTime());
        }
        for (const item of toUpsert) await upsertBindingSql(tx, item.slot, item.providerId, item.modelId, now);
      },
    });
    return this.finishMutation();
  }

  async deleteProviderProfileWithImpact(providerId: string): Promise<DeleteProviderResponse> {
    const cleanId = this.requireId(providerId);
    let affectedSlots: TaskModelSlot[] = [];
    await this.runDbMutation({
      fn: async (tx) => {
        await this.lockResetGenerationInTx(tx);
        await tx.execute(sql`SELECT id FROM provider_profiles WHERE id = ${cleanId} FOR UPDATE`);
        affectedSlots = (await tx.delete(schema.taskModelBindings).where(eq(schema.taskModelBindings.providerId, cleanId)).returning({ slot: schema.taskModelBindings.slot })).map((r) => r.slot);
        if (!(await tx.delete(schema.providerProfiles).where(byProfileId(cleanId)).returning({ id: schema.providerProfiles.id })).length) {
          throw slotErr(`Provider profile "${cleanId}" does not exist.`, 404, 'PROVIDER_NOT_FOUND');
        }
      },
    });
    this.invalidateProbeCaches();
    return { ...(await this.getOnboardingStatus()), deletedProviderId: cleanId, affectedSlots };
  }

  async deleteProviderProfile(providerId: string): Promise<ModelOnboardingStatus> {
    return providerId.trim() ? this.deleteProviderProfileWithImpact(providerId.trim()) : this.getOnboardingStatus();
  }

  async resetModels(req: ResetModelsRequest): Promise<ResetModelsResponse> {
    const mode = req.mode;
    if (mode !== 'routing_only' && mode !== 'full_local_reset') {
      throw slotErr(`Invalid reset mode "${String(mode)}". Expected "routing_only" or "full_local_reset".`, 400);
    }
    let clearedSlots: TaskModelSlot[] = [];
    let clearedProviderIds: string[] = [];
    await this.runDbMutation({
      fn: async (tx) => {
        await this.lockResetGenerationInTx(tx);
        await tx.execute(sql`UPDATE model_router_meta SET value_int = value_int + 1, updated_at = ${Date.now()} WHERE key = 'reset_generation'`);
        if (mode === 'full_local_reset') await tx.execute(sql`SELECT id FROM provider_profiles ORDER BY id FOR UPDATE`);
        clearedSlots = (await tx.delete(schema.taskModelBindings).returning({ slot: schema.taskModelBindings.slot })).map((r) => r.slot);
        if (extractPgRows(await tx.execute(sql`SELECT to_regclass('public.task_slot_modes') AS reg`))[0]?.reg) await tx.execute(sql`DELETE FROM task_slot_modes`);
        if (mode === 'full_local_reset') clearedProviderIds = (await tx.delete(schema.providerProfiles).returning({ id: schema.providerProfiles.id })).map((r) => r.id);
      },
    });
    if (mode === 'full_local_reset') this.testLedger.clear();
    this.invalidateProbeCaches();
    return { ...(await this.getOnboardingStatus({ refresh: true })), resetMode: mode, clearedSlots, clearedProviderIds };
  }

  private async checkVertexCredsOrThrow(enc: string | null | undefined): Promise<void> {
    if (!enc) return;
    const v = validateVertexCredentialsJson(decryptSecret(enc, this.cryptoOptions));
    if (!v.ok) throw slotErr(v.message, 400, 'INVALID_CREDENTIALS_JSON');
  }

  private hasLocalRowDrifted(
    savedLocal: ProviderRow | undefined,
    curPi: ReadonlyArray<ProviderRow>,
    expected: { enabled: boolean | null; baseUrl: string | null; configVer: number | null; credVer: number | null },
  ): boolean {
    if (!savedLocal) return curPi.length > 0;
    const cur = curPi.find((r) => r.id === savedLocal.id);
    return (
      !cur ||
      cur.kind !== savedLocal.kind ||
      Boolean(cur.enabled) !== Boolean(expected.enabled) ||
      normalizeEndpointUrl(cur.baseUrl) !== normalizeEndpointUrl(expected.baseUrl) ||
      this.configVerOf(cur) !== expected.configVer ||
      this.credVerOf(cur) !== expected.credVer
    );
  }

  private agyAdapter() {
    return new AntigravityAcpProviderAdapter({ agyPath: this.agyPath, scratchDir: this.scratchDir, env: this.envSource as NodeJS.ProcessEnv });
  }

  private codexAdapter() {
    return new CodexCliProviderAdapter({ codexPath: this.codexPath, scratchDir: this.scratchDir, env: this.envSource as NodeJS.ProcessEnv });
  }

  private geminiAdapter(p: { kind: 'gemini_api' | 'vertex_adc'; apiKey?: string | null; baseUrl?: string | null; project?: string; location?: string; credentialsJson?: string; headers?: Record<string,
    string> }) {
    return new GeminiProviderAdapter({ ...p, env: this.envSource });
  }

  private openaiAdapter(p: { apiKey?: string | null; baseUrl?: string | null; headers?: Record<string, string>; anonymous?: boolean; timeoutMs?: number; fetchFn?: typeof fetch }) {
    return new OpenAICompatibleProviderAdapter(p);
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
    const isAnon = params.authMode === 'anonymous';
    const headers = isAnon ? stripAuthHeaders(params.headers) : params.headers;
    if (params.kind === 'gemini_api' || params.kind === 'vertex_adc') {
      return this.geminiAdapter({ kind: params.kind, apiKey: isAnon ? null : params.apiKey, baseUrl: params.baseUrl,
        project: params.project, location: params.location, credentialsJson: isAnon ? undefined : params.credentialsJson,
        headers }).testConnection({ modelId: params.modelId, slot: params.slot, exactModelRequired: params.exactModelRequired });
    }
    if (params.kind === 'openai_compatible') {
      return this.openaiAdapter({ apiKey: isAnon ? null : params.apiKey, baseUrl: params.baseUrl, headers, anonymous: isAnon,
        timeoutMs: params.timeoutSec * 1000 }).testConnection({ modelId: params.modelId, slot: params.slot, exactModelRequired: params.exactModelRequired });
    }
    if (params.kind === 'antigravity_acp') {
      return this.agyAdapter().testConnection({ slot: params.slot, modelId: params.modelId, exactModelRequired: params.exactModelRequired });
    }
    if (params.kind === 'codex_cli') {
      return this.codexAdapter().testConnection({ slot: params.slot, modelId: params.modelId, exactModelRequired: params.exactModelRequired });
    }
    if (params.kind === 'pi_cli') {
      const key = isAnon ? '' : params.apiKey;
      return new GenericCliHarnessAdapter('pi_cli', this.getCliOptions({ localBaseUrl: params.baseUrl, localApiKey: key,
        ...(!this.piPath ? { localFetchFn: createOriginSafeFetch(this.localFetchFn ?? globalThis.fetch) } : {}) })).testConnection({ modelId: params.modelId,
        slot: params.slot, baseUrl: params.baseUrl, apiKey: key, timeoutSec: params.timeoutSec, exactModelRequired: params.exactModelRequired });
    }
    if (isCliProviderKind(params.kind)) {
      return new GenericCliHarnessAdapter(params.kind, this.getCliOptions()).testConnection({ modelId: params.modelId, slot: params.slot, exactModelRequired: params.exactModelRequired });
    }
    const ok = embedTextsLocally(['connectivity check']).vectors[0]?.length === EMBEDDING_DIMENSIONS;
    return buildTestResponse({
      startedAt: Date.now(), checkedAt: new Date().toISOString(), ok, capability: 'embedding',
      message: ok ? `Local deterministic 768-d hash embedding ready (${LOCAL_EMB}).` : 'Local deterministic embedding probe failed.',
      serviceReachable: true, modelInCatalog: true, embeddingVerified: ok, requestedModel: params.modelId,
      effectiveModel: ok ? LOCAL_EMB : null, downgradeReason: null, catalogModels: [LOCAL_EMB],
    });
  }

  async testProviderConnection(req: TestProviderConnectionInput): Promise<TestProviderResponse> {
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();
    const initialResetGen = await this.readResetGeneration();
    let stored: ProviderRow | undefined;
    if (req.providerId?.trim()) {
      stored = (await this.selectProfiles().where(byProfileId(req.providerId.trim())))[0];
      if (!stored) throw slotErr(`Provider profile "${req.providerId.trim()}" does not exist.`, 400, 'PROVIDER_NOT_FOUND');
      if (req.kind !== undefined && req.kind !== stored.kind) throw slotErr(`Provider profile "${stored.id}" has kind "${stored.kind}", not "${req.kind}".`, 400, 'PROVIDER_KIND_MISMATCH');
    } else if (req.authMode === 'saved' && req.kind) {
      stored = await this.findDedupCandidate(req.kind, req.baseUrl);
    }

    const kind = req.kind ?? stored?.kind;
    if (!kind) throw slotErr('Provider kind is required for connectivity testing.', 400, 'INVALID_PROVIDER_KIND');
    if (req.slot && !eligibleSlotsForProviderKind(kind).includes(req.slot)) {
      return buildTestResponse({
        startedAt,
        checkedAt,
        ok: false,
        errorKind: 'unknown',
        serviceReachable: false,
        effectiveModel: null,
        detectedModels: [],
        message: `Provider kind "${kind}" cannot serve slot "${req.slot}".`,
      });
    }

    const explicitKey = typeof req.apiKey === 'string' && req.apiKey.trim() ? req.apiKey.trim() : null;
    if (explicitKey && !isRealEnvApiKey(explicitKey)) throw slotErr(`API key "${explicitKey}" is a placeholder value. Provide a valid API key instead.`);

    const inlineHeaders = cleanHeaderRecord(req.extraConfig?.headers);
    const effectiveBaseUrl = req.baseUrl !== undefined ? (req.baseUrl?.trim() || null) : (stored?.baseUrl ?? null);
    const storedExtra = parseExtra(stored?.extraConfigJson);
    const snapshot = stored ? { id: stored.id, kind: stored.kind, origin: normalizeOrigin(stored.baseUrl), endpoint: normalizeEndpointUrl(stored.baseUrl),
      configVersion: this.configVerOf(stored), credVersion: this.credVerOf(stored), instanceToken: instanceTokenOf(storedExtra),
      createdAtMs: stored.createdAt.getTime(), headers: cleanHeaderRecord(storedExtra.headers) } : null;

    const requestedModel = req.modelId?.trim() || null;
    const modelId = requestedModel || stored?.defaultModel || null;
    const exactModelRequired = req.exactModelRequired ?? isExplicitModelToken(requestedModel);
    const targetOrigin = normalizeOrigin(effectiveBaseUrl);
    const targetEndpoint = normalizeEndpointUrl(effectiveBaseUrl);
    const storedOrigin = stored ? this.credOriginOf(stored) : null;
    const originChanged = Boolean(stored && (normalizeOrigin(stored.baseUrl) !== targetOrigin || (storedOrigin !== null && storedOrigin !== targetOrigin)));
    const kindChanged = Boolean(stored && stored.kind !== kind);
    const storedHasCreds = Boolean(stored && (stored.apiKeyEncrypted || storedExtra.credentialsJsonEncrypted || hasAuthHeaders(storedExtra.headers)));
    const canReuse = Boolean(stored && storedHasCreds && canAttachStoredCredentials(stored, kind, effectiveBaseUrl, 'saved') && this.areAuthHeadersBound(stored, kind, effectiveBaseUrl, 'saved'));
    const authMode = resolveEffectiveAuthMode({ authMode: req.authMode, apiKey: req.apiKey, extraConfig: inlineHeaders ? { headers: inlineHeaders } : undefined,
      hasExplicitProfileId: Boolean(req.providerId?.trim()), canReuseStoredCredentials: canReuse });
    const canUseStored = !stored || !storedHasCreds || (canAttachStoredCredentials(stored, kind, effectiveBaseUrl, authMode) && this.areAuthHeadersBound(stored, kind, effectiveBaseUrl, authMode));

    if (authMode === 'saved' && stored && storedHasCreds && !canUseStored) {
      return buildTestResponse({
        startedAt, checkedAt, ok: false, errorKind: 'origin_mismatch', serviceReachable: false,
          capability: req.slot === 'embedding' ? 'embedding' : 'chat', requestedModel, effectiveModel: null,
          detectedModels: [],
        message:
          `Target origin (${targetOrigin ?? 'none'}) or kind (${kind}) does not match saved credential origin `
          + `(${storedOrigin ?? 'none'}) / kind (${stored.kind}). Provide a new API key or switch to anonymous mode.`,
      });
    }

    const resolvedApiKey = authMode === 'anonymous' ? null
      : authMode === 'replace' ? explicitKey
      : stored?.apiKeyEncrypted && canAttachStoredCredentials(stored, kind, effectiveBaseUrl, 'saved') ? decryptSecret(stored.apiKeyEncrypted, this.cryptoOptions)
      : kind === 'gemini_api' && !effectiveBaseUrl ? this.getEnvGeminiApiKey() : null;
    const timeoutSec = normalizeLocalTimeoutSec(req.timeoutSec ?? req.extraConfig?.timeoutSec ?? storedExtra.timeoutSec, LOCAL_TMO);
    const credentialsJson = typeof req.extraConfig?.credentialsJson === 'string' && req.extraConfig.credentialsJson.trim()
      ? req.extraConfig.credentialsJson.trim()
      : authMode === 'saved' && storedExtra.credentialsJsonEncrypted && canAttachStoredCredentials(stored, kind,
        effectiveBaseUrl, 'saved') ? decryptSecret(storedExtra.credentialsJsonEncrypted, this.cryptoOptions) : undefined;

    const boundStoredHeaders = stored && this.areAuthHeadersBound(stored, kind, effectiveBaseUrl, 'saved') ? storedExtra.headers : undefined;
    const effectiveHeaders =
      authMode === 'anonymous' || originChanged || kindChanged || req.apiKey === null
        ? (authMode === 'anonymous' ? stripAuthHeaders(inlineHeaders) : inlineHeaders)
        : authMode === 'replace'
          ? (inlineHeaders ? { ...(stripAuthHeaders(boundStoredHeaders) ?? {}), ...inlineHeaders } : stripAuthHeaders(boundStoredHeaders))
          : (inlineHeaders ? { ...(boundStoredHeaders ?? {}), ...inlineHeaders } : boundStoredHeaders);

    const result = await this.executeProviderProbe({
      kind, baseUrl: req.baseUrl !== undefined ? (req.baseUrl?.trim() || null) : (stored?.baseUrl ?? null),
      apiKey: resolvedApiKey, authMode, project: req.extraConfig?.project ?? storedExtra.project, location: req.extraConfig?.location ?? storedExtra.location,
      credentialsJson, headers: effectiveHeaders, timeoutSec, modelId, slot: req.slot, exactModelRequired,
    });
    const credFp = computeCredentialFingerprint({ kind, apiKey: resolvedApiKey, credentialsJson: credentialsJson ?? null, headers: effectiveHeaders });
    if ((await this.readResetGeneration()) === initialResetGen) {
      this.recordTestLedgerResult({ kind, endpoint: targetEndpoint, credFingerprint: credFp, requestedModel: modelId, result });
    }

    const hasInlineOverride = Boolean(explicitKey || hasAuthHeaders(inlineHeaders) || (typeof req.extraConfig?.credentialsJson === 'string' && req.extraConfig.credentialsJson.trim()));
    if (snapshot && authMode === 'saved' && !hasInlineOverride && headerRecordsEqual(effectiveHeaders, snapshot.headers)
      && kind === snapshot.kind && targetOrigin === snapshot.origin && targetEndpoint === snapshot.endpoint) {
      await this.runDbMutation({
        fn: async (tx) => {
          if ((await this.lockResetGenerationInTx(tx)) !== initialResetGen) return;
          await tx.execute(sql`SELECT id FROM provider_profiles WHERE id = ${snapshot.id} FOR UPDATE`);
          const [cur] = await tx.select().from(schema.providerProfiles).where(byProfileId(snapshot.id));
          if (!cur) return;
          const sameInst = snapshot.instanceToken !== null ? instanceTokenOf(parseExtra(cur.extraConfigJson)) === snapshot.instanceToken : cur.createdAt.getTime() === snapshot.createdAtMs;
          if (!sameInst || this.configVerOf(cur) !== snapshot.configVersion || this.credVerOf(cur) !== snapshot.credVersion
            || cur.kind !== snapshot.kind || normalizeOrigin(cur.baseUrl) !== snapshot.origin || normalizeEndpointUrl(cur.baseUrl) !== snapshot.endpoint) return;
          const ce = parseExtra(cur.extraConfigJson);
          const nextExtra: InternalExtra = { ...ce };
          const errText = result.ok ? null : (result.error ?? result.message ?? 'Connection check failed');
          nextExtra.lastTestError = errText;
          nextExtra.lastTestDetail = errText;
          nextExtra.lastTestErrorKind = result.ok ? null : (result.errorKind ?? 'unknown');
          nextExtra.lastTestOrigin = targetOrigin;
          nextExtra.lastTestEndpoint = targetEndpoint;
          nextExtra.lastTestCredentialVersion = snapshot.credVersion;
          if (result.ok) {
            this.applyVerifiedOutcomes({ extra: nextExtra, kind, baseUrl: effectiveBaseUrl, credVersion: snapshot.credVersion,
              outcomes: [{ res: result, requestedModel: result.requestedModel ?? modelId }] });
          } else {
            applyTestFailureToExtra(ce, nextExtra, result);
          }
          await tx.update(schema.providerProfiles).set({ lastTestedAt: new Date(), lastTestOk: result.ok, extraConfigJson: nextExtra, updatedAt: new Date() }).where(byProfileId(snapshot.id));
        },
      });
      if (snapshot.kind === 'pi_cli') this.invalidateProbeCaches();
    }
    return result;
  }

  async generateStructured<T>(input: StructuredGenerateInput<T>): Promise<{ data: T; providerId: string; modelId: string }> {
    if (input.signal?.aborted) throw makeAbortError('Structured generation cancelled by caller AbortSignal.', input.signal);
    let target = await this.resolveSlotTarget(input.slot);
    if (input.signal?.aborted) throw makeAbortError('Structured generation cancelled by caller AbortSignal.', input.signal);
    let eff = input;
    if (!target && input.slot === 'multimodal_ingest' && !input.attachments?.length) {
      target = await this.resolveSlotTarget('fast_extract');
      if (target) eff = { ...input, slot: 'fast_extract' };
    }
    if (!target) throw new ModelNotConfiguredError(input.slot);

    const k = target.providerKind;
    const timeoutMs = this.targetTimeoutMs(target);
    let data: T;
    if (k === 'gemini_api' || k === 'vertex_adc') {
      data = await this.geminiAdapter({ kind: k, apiKey: target.apiKey, baseUrl: target.baseUrl, ...target.extraConfig }).generateStructured(target.modelId, eff);
    } else if (k === 'openai_compatible' || (k === 'pi_cli' && normalizeLocalBaseUrl(target.baseUrl))) {
      data = await this.createOpenAiTargetAdapter(target, timeoutMs).generateStructured(target.modelId, eff);
    } else if (k === 'antigravity_acp') {
      data = await this.agyAdapter().generateStructured(target.modelId, eff);
    } else if (k === 'codex_cli') {
      data = await this.codexAdapter().generateStructured(target.modelId, eff);
    } else if (isCliProviderKind(k)) {
      data = await new GenericCliHarnessAdapter(k, this.getCliOptions(timeoutMs ? { execTimeoutMs: timeoutMs } : undefined)).generateStructured(target.modelId, eff);
    } else {
      throw new ModelNotConfiguredError(input.slot, `Provider kind "${k}" does not support structured text generation.`);
    }
    return { data, providerId: target.providerId, modelId: target.modelId };
  }

  async runAgentTurn(input: AgentTurnDispatchInput): Promise<AgentTurnDispatchResult> {
    const candidateSlots = input.preferredSlots ?? ['deep_reasoning', 'fast_extract'];
    let target: ResolvedSlotTarget | null = null;
    for (const slot of candidateSlots) {
      target = await this.resolveSlotTarget(slot);
      if (target) break;
    }
    if (!target) throw new ModelNotConfiguredError(candidateSlots[0] ?? 'deep_reasoning');

    const k = target.providerKind;
    const baseResult = { providerKind: k, providerId: target.providerId, modelId: target.modelId };
    const timeoutMs = this.targetTimeoutMs(target);

    if (k === 'antigravity_acp') {
      const mcpServers: AcpMcpServerLaunchSpec[] = input.mcpServer
        ? [{
            name: input.mcpServer.name,
            command: input.mcpServer.command,
            args: input.mcpServer.args,
            env: input.mcpServer.env ? Object.entries(input.mcpServer.env).map(([name, value]) => ({ name, value })) : undefined,
          }]
        : [];
      const res = await this.agyAdapter().runAgentTurn({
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
      return { ...baseResult, handled: true, replyText: res.replyText, toolCallCount: 0 };
    }
    if (k === 'codex_cli') {
      const res = await this.codexAdapter().runAgentTurn({
        systemInstruction: input.systemInstruction,
        userPrompt: input.userPrompt,
        cwd: input.cwd,
        modelId: target.modelId,
        mcpServers: input.mcpServer ? [input.mcpServer] : [],
        signal: input.signal,
        hasExternalSideEffects: input.hasExternalSideEffects,
        onTextDelta: input.onTextDelta,
      });
      return { ...baseResult, handled: true, replyText: res.replyText, toolCallCount: 0 };
    }
    if (k === 'openai_compatible' || (k === 'pi_cli' && normalizeLocalBaseUrl(target.baseUrl))) {
      const res = await this.createOpenAiTargetAdapter(target, timeoutMs).generateAgentToolLoop({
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
        ...baseResult,
        handled: !res.unsupportedFallback,
        unsupportedFallback: res.unsupportedFallback,
        replyText: res.replyText,
        toolCallCount: res.toolCallCount,
      };
    }
    if (isCliProviderKind(k)) {
      const res = await new GenericCliHarnessAdapter(k, this.getCliOptions(timeoutMs ? { execTimeoutMs: timeoutMs } : undefined)).runAgentTurn({
        systemInstruction: input.systemInstruction,
        userPrompt: input.userPrompt,
        cwd: input.cwd,
        modelId: target.modelId,
        signal: input.signal,
        onTextDelta: input.onTextDelta,
      });
      return { ...baseResult, handled: true, replyText: res.replyText, toolCallCount: 0 };
    }
    if (k === 'gemini_api' || k === 'vertex_adc') {
      const res = await this.geminiAdapter({ kind: k, apiKey: target.apiKey, baseUrl: target.baseUrl, ...target.extraConfig }).generateAgentToolLoop({
        modelId: target.modelId,
        systemInstruction: input.systemInstruction,
        userPrompt: input.userPrompt,
        tools: input.tools,
        maxSteps: input.maxSteps,
        signal: input.signal,
        onToolCall: input.onToolCall,
        onTextDelta: input.onTextDelta,
      });
      return { ...baseResult, handled: true, replyText: res.replyText, toolCallCount: res.toolCallCount };
    }
    throw new ModelNotConfiguredError(candidateSlots[0] ?? 'deep_reasoning', `Provider kind "${k}" does not support agent turns.`);
  }

  async embedTexts(texts: string[], opts?: { isQuery?: boolean; signal?: AbortSignal }): Promise<{ vectors: number[][]; modelId: string; embeddingSpaceId: string }> {
    if (opts?.signal?.aborted) throw makeAbortError('Embedding request cancelled by caller AbortSignal.', opts.signal);
    if ((await this.readSlotModes()).embedding === 'disabled') throw new ModelNotConfiguredError('embedding', 'Embedding slot is explicitly disabled.');
    if (opts?.signal?.aborted) throw makeAbortError('Embedding request cancelled by caller AbortSignal.', opts.signal);
    const target = await this.resolveSlotTarget('embedding');
    if (opts?.signal?.aborted) throw makeAbortError('Embedding request cancelled by caller AbortSignal.', opts.signal);
    if (!target || target.providerKind === 'local_deterministic') {
      if (target?.providerKind === 'local_deterministic' || this.enableLocalEmbeddingFallback) return embedTextsLocally(texts);
      throw new ModelNotConfiguredError('embedding');
    }
    const envEndpoint =
      target.providerKind === 'gemini_api' ? (this.envSource.GOOGLE_GEMINI_BASE_URL ?? process.env.GOOGLE_GEMINI_BASE_URL)
      : target.providerKind === 'vertex_adc' ? (this.envSource.GOOGLE_VERTEX_BASE_URL ?? process.env.GOOGLE_VERTEX_BASE_URL)
      : target.providerKind === 'openai_compatible' ? (this.envSource.OPENAI_BASE_URL ?? process.env.OPENAI_BASE_URL) : undefined;
    const project = target.providerKind === 'vertex_adc' ? (target.extraConfig.project || this.envSource.GOOGLE_CLOUD_PROJECT || this.envSource.GCLOUD_PROJECT)?.trim() : undefined;
    const location = target.providerKind === 'vertex_adc' ? (target.extraConfig.location || this.envSource.GOOGLE_CLOUD_LOCATION || 'us-central1').trim() : undefined;
    const embeddingSpaceId = sha256Hex(JSON.stringify([target.providerKind, target.providerId, target.baseUrl || envEndpoint?.trim(), project, location, target.modelId]));
    if (!texts.length) return { vectors: [], modelId: target.modelId, embeddingSpaceId };

    if (target.providerKind === 'gemini_api' || target.providerKind === 'vertex_adc') {
      return { vectors: await this.geminiAdapter({ kind: target.providerKind, apiKey: target.apiKey, baseUrl: target.baseUrl,
        ...target.extraConfig }).embedTexts(target.modelId, texts, opts), modelId: target.modelId, embeddingSpaceId };
    }
    if (target.providerKind === 'openai_compatible') {
      return { vectors: await this.openaiAdapter({ apiKey: target.apiKey, baseUrl: target.baseUrl, headers: target.extraConfig.headers }).embedTexts(target.modelId,
        texts, opts), modelId: target.modelId, embeddingSpaceId };
    }
    if (this.enableLocalEmbeddingFallback) {
      if (opts?.signal?.aborted) throw makeAbortError('Embedding request cancelled by caller AbortSignal.', opts.signal);
      return embedTextsLocally(texts);
    }
    throw new ModelNotConfiguredError('embedding', `Provider kind "${target.providerKind}" does not support embedding vectors.`);
  }
}

export function createModelRouter(options: CreateModelRouterOptions): ModelRouter {
  return new ModelRouter(options);
}
