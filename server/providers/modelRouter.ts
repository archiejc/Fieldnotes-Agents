import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { and, asc, eq, inArray } from 'drizzle-orm';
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
  type ResetModelsRequest,
  type ResetModelsResponse,
  type SlotBindingMode,
  type TaskModelBindingDTO,
  type TaskModelSlot,
  type TestProviderRequest,
  type TestProviderResponse,
  type UpdateBindingsRequest,
  type UpsertProviderRequest,
} from '../../src/domain/apiTypes';
import type { AppDatabase } from '../db/client';
import * as schema from '../db/schema';
import {
  computePlannedParserRoute,
} from '../parsers/ppStructureV3Parser';
import {
  EMBEDDING_DIMENSIONS,
  ModelNotConfiguredError,
  type ModelRouterInterface,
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
import { OpenAICompatibleProviderAdapter } from './openaiCompatibleProvider';

export { normalizeOrigin };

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
   * Optional probe callback reporting local `PP-StructureV3` Docker / built-in parser status.
   */
  getParserStatus?: () => Promise<ParserServiceStatus>;
}

export type TestProviderConnectionInput = TestProviderRequest & {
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
  getOnboardingStatus(opts?: { refresh?: boolean }): Promise<ModelOnboardingStatus>;
  upsertProviderProfile(req: UpsertProviderRequest): Promise<ModelOnboardingStatus>;
  updateSlotBindings(req: UpdateBindingsRequest): Promise<ModelOnboardingStatus>;
  deleteProviderProfile(providerId: string): Promise<ModelOnboardingStatus>;
  deleteProviderProfileWithImpact(providerId: string): Promise<DeleteProviderResponse>;
  clearProviderCredential(providerId: string): Promise<ModelOnboardingStatus>;
  resetModels(req: ResetModelsRequest): Promise<ResetModelsResponse>;
  testProviderConnection(req: TestProviderConnectionInput): Promise<TestProviderResponse>;
  getCodexCliStatus(): Promise<CodexCliStatus>;
  getAntigravityAcpStatus(): Promise<AntigravityAcpStatus>;
  getCliHarnessesStatus(opts?: { refresh?: boolean }): Promise<CliHarnessStatus[]>;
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
    if (slot === 'deep_reasoning' || slot === 'multimodal_ingest') return 'gemini-4-hydrogen';
    return 'gemini-3.1-flash-lite';
  }
  if (slot === 'embedding') return 'gemini-embedding-2';
  if (slot === 'deep_reasoning' || slot === 'multimodal_ingest') return 'gemini-4-hydrogen';
  return 'gemini-3.1-flash-lite';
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
  private readonly getParserStatus?: () => Promise<ParserServiceStatus>;
  private readonly disabledSlots = new Set<TaskModelSlot>();

  private static readonly PROBE_CACHE_TTL_MS = 15_000;
  private cachedProbeState: {
    key: string;
    checkedAtMs: number;
    checkedAt: string;
    codexCli: CodexCliStatus;
    antigravityAcp: AntigravityAcpStatus;
    localProbe: ResolvedLocalDeployProbe;
    cliHarnesses: CliHarnessStatus[];
    parserService?: ParserServiceStatus;
    parserProbeError?: string | null;
  } | null = null;
  private inflightProbeRefresh: Promise<void> | null = null;
  private cachedHealthDbSnapshot: {
    providerRows: Array<typeof schema.providerProfiles.$inferSelect>;
    bindingRows: Array<typeof schema.taskModelBindings.$inferSelect>;
  } | null = null;
  private healthDbSnapshotEpoch = 0;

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
    this.localFetchFn = options.localFetchFn;
    this.scratchDir = options.scratchDir;
    this.enableEnvFallback = options.enableEnvFallback ?? true;
    this.enableCliAutoDetect = options.enableCliAutoDetect ?? this.enableEnvFallback;
    this.enableLocalEmbeddingFallback = options.enableLocalEmbeddingFallback ?? true;
    this.getParserStatus = options.getParserStatus;
  }

  private invalidateHealthDbSnapshot(): void {
    this.healthDbSnapshotEpoch += 1;
    this.cachedHealthDbSnapshot = null;
  }

  private invalidateProbeCaches(): void {
    this.cachedProbeState = null;
  }

  private getCliOptions(overrides?: Partial<CliHarnessOptions>): CliHarnessOptions {
    return {
      agyPath: this.agyPath,
      codexPath: this.codexPath,
      piPath: this.piPath,
      claudePath: this.claudePath,
      dshPath: this.dshPath,
      localFetchFn: this.localFetchFn,
      scratchDir: this.scratchDir,
      env: this.envSource,
      ...(overrides ?? {}),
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

  private resolveStoredCredentialOrigin(
    row: typeof schema.providerProfiles.$inferSelect,
  ): string | null {
    const extra: ProviderExtraConfigJson =
      row.extraConfigJson && typeof row.extraConfigJson === 'object'
        ? row.extraConfigJson
        : {};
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
    const extra: ProviderExtraConfigJson =
      row.extraConfigJson && typeof row.extraConfigJson === 'object'
        ? row.extraConfigJson
        : {};
    const timeoutSec =
      extra.timeoutSec !== undefined
        ? normalizeLocalTimeoutSec(extra.timeoutSec)
        : row.kind === 'pi_cli'
          ? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC
          : undefined;
    const inferredOrigin = row.apiKeyEncrypted
      ? this.resolveStoredCredentialOrigin(row)
      : (extra.credentialOrigin ?? null);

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
      lastTestError: extra.lastTestError ?? null,
      ...(Array.isArray(extra.verifiedModels)
        ? { verifiedModels: extra.verifiedModels }
        : {}),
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

  private async resolveSlotTarget(slot: TaskModelSlot): Promise<ResolvedSlotTarget | null> {
    if (this.disabledSlots.has(slot)) {
      return null;
    }

    const [bindingRows, providerRows] = await Promise.all([
      this.db
        .select()
        .from(schema.taskModelBindings)
        .where(eq(schema.taskModelBindings.slot, slot)),
      this.db.select().from(schema.providerProfiles),
    ]);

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

        const rawExtra: ProviderExtraConfigJson =
          provider.extraConfigJson && typeof provider.extraConfigJson === 'object'
            ? provider.extraConfigJson
            : {};

        let storedApiKey = provider.apiKeyEncrypted
          ? decryptSecret(provider.apiKeyEncrypted, this.cryptoOptions)
          : null;
        if (storedApiKey && rawExtra.credentialOrigin !== undefined) {
          const currentOrigin = normalizeOrigin(provider.baseUrl);
          if (rawExtra.credentialOrigin !== currentOrigin) {
            // Origin isolation defense-in-depth: never send a key belonging to a different origin
            storedApiKey = null;
          }
        }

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
          const harnessStatus = await detectCliHarness(
            'pi',
            this.getCliOptions({
              localBaseUrl: effectiveLocalBaseUrl,
              localApiKey: storedApiKey,
            }),
          );
          if (!harnessStatus.ready) {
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
            apiKey: storedApiKey,
            extraConfig: {
              headers: rawExtra.headers,
              timeoutSec: timeoutSec ?? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
            },
          };
        } else if (isCliProviderKind(provider.kind)) {
          const harnessStatus = await detectCliHarness(
            harnessIdForProviderKind(provider.kind),
            this.getCliOptions(),
          );
          if (!harnessStatus.ready) {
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

        const credentialsJson = rawExtra.credentialsJsonEncrypted
          ? decryptSecret(rawExtra.credentialsJsonEncrypted, this.cryptoOptions)
          : undefined;

        if (provider.kind === 'vertex_adc' && credentialsJson) {
          const validation = validateVertexCredentialsJson(credentialsJson);
          if (!validation.ok) {
            return null;
          }
        }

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
            headers: rawExtra.headers,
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
        const preferred = selectPreferredReadyHarness(
          harnesses,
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
    if (this.cachedHealthDbSnapshot) {
      ({ providerRows, bindingRows } = this.cachedHealthDbSnapshot);
    } else {
      const readEpoch = this.healthDbSnapshotEpoch;
      [providerRows, bindingRows] = await Promise.all([
        this.db.select().from(schema.providerProfiles),
        this.db.select().from(schema.taskModelBindings),
      ]);
      if (this.healthDbSnapshotEpoch === readEpoch) {
        this.cachedHealthDbSnapshot = { providerRows, bindingRows };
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
    const cachedHarnessByKind = cachedHarnesses
      ? new Map(cachedHarnesses.map((h) => [h.providerKind, h]))
      : null;

    const isCoreSlotFastConfigured = (slot: 'fast_extract' | 'deep_reasoning'): boolean => {
      if (this.disabledSlots.has(slot)) {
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
          const extra = provider.extraConfigJson;
          if (extra?.credentialsJsonEncrypted) {
            try {
              const raw = decryptSecret(extra.credentialsJsonEncrypted, this.cryptoOptions);
              return validateVertexCredentialsJson(raw).ok;
            } catch {
              return false;
            }
          }
          return true;
        }
        if (provider.kind === 'pi_cli') {
          if (normalizeLocalBaseUrl(provider.baseUrl)) {
            return true;
          }
          const cached = cachedHarnessByKind?.get('pi_cli');
          return cached ? cached.ready : true;
        }
        if (isCliProviderKind(provider.kind)) {
          const cached = cachedHarnessByKind?.get(provider.kind);
          return cached ? cached.ready : true;
        }
        return true;
      }

      if (!hasEnabledDbProviders && !hasAnyExplicitBindings) {
        if (this.resolveEnvFallbackTarget(slot)) {
          return true;
        }
        if (this.enableCliAutoDetect && cachedHarnesses) {
          return Boolean(
            selectPreferredReadyHarness(
              cachedHarnesses,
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
    return getCodexCliStatus({
      codexPath: this.codexPath,
      scratchDir: this.scratchDir,
      env: this.envSource as NodeJS.ProcessEnv,
    });
  }

  async getAntigravityAcpStatus(): Promise<AntigravityAcpStatus> {
    return getAntigravityAcpStatus({
      agyPath: this.agyPath,
      scratchDir: this.scratchDir,
      env: this.envSource as NodeJS.ProcessEnv,
    });
  }

  async getCliHarnessesStatus(opts?: { refresh?: boolean }): Promise<CliHarnessStatus[]> {
    if (!opts?.refresh && this.cachedProbeState) {
      const age = Date.now() - this.cachedProbeState.checkedAtMs;
      if (age <= ModelRouter.PROBE_CACHE_TTL_MS) {
        return this.cachedProbeState.cliHarnesses;
      }
    }
    return detectAllCliHarnesses(this.getCliOptions());
  }

  async getSlotProviderKind(slot: TaskModelSlot): Promise<ProviderKind | null> {
    const target = await this.resolveSlotTarget(slot);
    return target?.providerKind ?? null;
  }

  private async runLiveProbes(params: {
    cacheKey: string;
    savedLocalRow: typeof schema.providerProfiles.$inferSelect | undefined;
    savedLocalBaseUrl: string | null;
    savedLocalApiKey: string | null;
    savedLocalTimeoutSec: number;
  }): Promise<NonNullable<ModelRouter['cachedProbeState']>> {
    const {
      cacheKey,
      savedLocalRow,
      savedLocalBaseUrl,
      savedLocalApiKey,
      savedLocalTimeoutSec,
    } = params;
    const autoConfig = readLocalDeployAutoConfig(this.envSource);
    const checkedAt = new Date().toISOString();

    const [codexCli, antigravityAcp, parserOutcome, localProbeResult] = await Promise.all([
      this.getCodexCliStatus(),
      this.getAntigravityAcpStatus(),
      (async (): Promise<{
        parserService?: ParserServiceStatus;
        parserProbeError?: string | null;
      }> => {
        if (!this.getParserStatus) return {};
        try {
          const ps = await this.getParserStatus();
          return {
            parserService: ps,
            parserProbeError: ps.probeError ?? null,
          };
        } catch (err) {
          const msg = scrubSecretFromMessage(
            err instanceof Error ? err.message : String(err),
          );
          return { parserProbeError: msg };
        }
      })(),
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
            fetchFn: this.localFetchFn,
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

    const entry: NonNullable<ModelRouter['cachedProbeState']> = {
      key: cacheKey,
      checkedAtMs: Date.now(),
      checkedAt: localProbeResult.checkedAt || checkedAt,
      codexCli,
      antigravityAcp,
      localProbe: localProbeResult,
      cliHarnesses,
      ...(parserOutcome.parserService
        ? { parserService: parserOutcome.parserService }
        : {}),
      ...(parserOutcome.parserProbeError !== undefined
        ? { parserProbeError: parserOutcome.parserProbeError }
        : {}),
    };
    this.cachedProbeState = entry;
    return entry;
  }

  private triggerBackgroundProbeRefresh(params: {
    cacheKey: string;
    savedLocalRow: typeof schema.providerProfiles.$inferSelect | undefined;
    savedLocalBaseUrl: string | null;
    savedLocalApiKey: string | null;
    savedLocalTimeoutSec: number;
  }): void {
    if (this.inflightProbeRefresh) return;
    this.inflightProbeRefresh = this.runLiveProbes(params)
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.inflightProbeRefresh = null;
      });
  }

  async getOnboardingStatus(opts?: { refresh?: boolean }): Promise<ModelOnboardingStatus> {
    const [providerRows, bindingRows] = await Promise.all([
      this.db
        .select()
        .from(schema.providerProfiles)
        .orderBy(
          asc(schema.providerProfiles.createdAt),
          asc(schema.providerProfiles.id),
        ),
      this.db.select().from(schema.taskModelBindings),
    ]);

    // Silently hide legacy removed `gemini_cli` profiles on read without crashing
    const activeProviderRows = providerRows.filter(
      (row) => !isLegacyRemovedProviderKind(row.kind),
    );
    const savedLocalRow = activeProviderRows.find((row) => row.kind === 'pi_cli');
    const savedLocalExtra: ProviderExtraConfigJson =
      savedLocalRow?.extraConfigJson && typeof savedLocalRow.extraConfigJson === 'object'
        ? savedLocalRow.extraConfigJson
        : {};
    const savedLocalTimeoutSec = normalizeLocalTimeoutSec(
      savedLocalExtra.timeoutSec,
      DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
    );
    const savedLocalApiKey = savedLocalRow?.apiKeyEncrypted
      ? decryptSecret(savedLocalRow.apiKeyEncrypted, this.cryptoOptions)
      : null;
    const savedLocalBaseUrl = savedLocalRow?.baseUrl?.trim() || null;

    const cacheKey = JSON.stringify([
      savedLocalRow?.id ?? null,
      savedLocalBaseUrl,
      Boolean(savedLocalRow?.apiKeyEncrypted),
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
    };

    let probeState: NonNullable<ModelRouter['cachedProbeState']>;
    let isStale = false;
    const cached = this.cachedProbeState;

    if (!opts?.refresh && cached && cached.key === cacheKey) {
      const ageMs = Date.now() - cached.checkedAtMs;
      probeState = cached;
      if (ageMs > ModelRouter.PROBE_CACHE_TTL_MS) {
        isStale = true;
        this.triggerBackgroundProbeRefresh(probeParams);
      }
    } else {
      probeState = await this.runLiveProbes(probeParams);
      isStale = false;
    }

    const {
      codexCli,
      antigravityAcp,
      localProbe,
      cliHarnesses,
      parserService: rawParserService,
      parserProbeError,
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

    const preferredReadyHarness = selectPreferredReadyHarness(
      cliHarnesses,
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
      if (this.disabledSlots.has(slot)) {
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
          const extra = provider.extraConfigJson;
          if (extra?.credentialsJsonEncrypted) {
            try {
              const raw = decryptSecret(extra.credentialsJsonEncrypted, this.cryptoOptions);
              hasRequiredCreds = validateVertexCredentialsJson(raw).ok;
            } catch {
              hasRequiredCreds = false;
            }
          }
        } else if (provider?.kind === 'codex_cli') {
          hasRequiredCreds = codexCli.installed && codexCli.loggedIn;
        } else if (provider?.kind === 'antigravity_acp') {
          hasRequiredCreds =
            antigravityAcp.installed &&
            antigravityAcp.acpSupported &&
            antigravityAcp.loggedIn;
        } else if (provider && isCliProviderKind(provider.kind)) {
          hasRequiredCreds = Boolean(harnessByKind.get(provider.kind)?.ready);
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

    // W2-07: Active Conversation Engine (strictly deep_reasoning -> fast_extract)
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
      activeConversationEngine = {
        configured: true,
        sourceSlot: convSourceSlot,
        providerId: convBinding.providerId,
        providerKind: convBinding.providerKind,
        serviceLabel,
        modelId: convBinding.modelId,
        lastVerifiedAt: savedRow?.lastTestedAt
          ? savedRow.lastTestedAt.toISOString()
          : (harness?.checkedAt ?? null),
        lastTestOk:
          savedRow?.lastTestOk ?? (harness?.ready ? true : null),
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

    // W2-07: Enrich parserService.plannedRoute with multimodal_ingest slot state when unified status is present
    let parserService = rawParserService;
    if (
      parserService &&
      (parserService.channels !== undefined || parserService.plannedRoute !== undefined)
    ) {
      const mmSlot = slots.multimodal_ingest;
      const mmProvider =
        mmSlot.providerId && !isVirtualProviderId(mmSlot.providerId)
          ? providerMap.get(mmSlot.providerId)
          : undefined;
      const mmEndpoint = mmProvider?.baseUrl?.trim() || null;
      const mmIsLocal = mmEndpoint
        ? /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(mmEndpoint)
        : false;
      parserService = {
        ...parserService,
        plannedRoute: computePlannedParserRoute(parserService, {
          configured: mmSlot.configured,
          providerLabel: mmSlot.providerLabel,
          isRemote: mmSlot.configured ? !mmIsLocal : false,
        }),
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

    const prevExtra: ProviderExtraConfigJson =
      existing.extraConfigJson && typeof existing.extraConfigJson === 'object'
        ? { ...existing.extraConfigJson }
        : {};
    prevExtra.credentialOrigin = null;

    this.invalidateHealthDbSnapshot();
    try {
      await this.db
        .update(schema.providerProfiles)
        .set({
          apiKeyEncrypted: null,
          apiKeyHint: null,
          extraConfigJson: prevExtra,
          updatedAt: new Date(),
        })
        .where(eq(schema.providerProfiles.id, cleanId));
    } finally {
      this.invalidateHealthDbSnapshot();
    }

    this.invalidateProbeCaches();
    return this.getOnboardingStatus();
  }

  private async findDedupCandidate(
    kind: ProviderKind,
    baseUrl: string | null | undefined,
  ): Promise<typeof schema.providerProfiles.$inferSelect | undefined> {
    const rows = await this.db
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

  async upsertProviderProfile(req: UpsertProviderRequest): Promise<ModelOnboardingStatus> {
    // 1. Resolve existing profile (explicit ID or dedup unless createNew: true)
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

    const prevExtra: ProviderExtraConfigJson =
      existing?.extraConfigJson && typeof existing.extraConfigJson === 'object'
        ? { ...existing.extraConfigJson }
        : {};

    // W2-04 B17: preserve detected HTTP Local Deploy metadata when activating pi_cli without explicit overrides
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
        prevExtra.credentialsJsonEncrypted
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

    const hasRequestedSlotBindings = Boolean(
      !req.saveAsDraft &&
        req.bindSlots &&
        Object.values(req.bindSlots).some(
          (v) => typeof v === 'string' && v.trim().length > 0,
        ),
    );
    if (hasRequestedSlotBindings) {
      await this.verifyCliProviderReadyForBinding(req.kind, baseUrl, cleanLabel);
    }

    // W2-01 B02/B03/B04: Origin-scoped credential isolation & authMode
    const prevOrigin = existing ? this.resolveStoredCredentialOrigin(existing) : null;
    const nextOrigin = normalizeOrigin(baseUrl);
    const originChanged = Boolean(existing && prevOrigin !== nextOrigin);
    const isUrlBasedProvider =
      req.kind === 'openai_compatible' ||
      req.kind === 'pi_cli' ||
      (req.kind === 'gemini_api' && Boolean(nextOrigin));

    const authMode = req.authMode;
    const hasNewApiKey =
      typeof req.apiKey === 'string' && req.apiKey.trim().length > 0;

    let apiKeyEncrypted = existing?.apiKeyEncrypted ?? null;
    let apiKeyHint = existing?.apiKeyHint ?? null;
    let nextCredentialOrigin: string | null | undefined = prevExtra.credentialOrigin;

    if (hasNewApiKey && authMode !== 'anonymous') {
      const trimmedKey = req.apiKey!.trim();
      if (!isRealEnvApiKey(trimmedKey)) {
        throw new InvalidSlotBindingError(
          `API key "${trimmedKey}" is a placeholder value. Provide a valid API key instead.`,
        );
      }
      apiKeyEncrypted = encryptSecret(trimmedKey, this.cryptoOptions);
      apiKeyHint = maskApiKey(trimmedKey);
      nextCredentialOrigin = isUrlBasedProvider ? nextOrigin : null;
    } else if (
      req.apiKey === null ||
      authMode === 'anonymous' ||
      authMode === 'replace'
    ) {
      apiKeyEncrypted = null;
      apiKeyHint = null;
      nextCredentialOrigin = null;
    } else if (originChanged) {
      // Base URL origin changed without supplying a replacement key -> clear old origin's key!
      apiKeyEncrypted = null;
      apiKeyHint = null;
      nextCredentialOrigin = null;
    } else if (apiKeyEncrypted && isUrlBasedProvider && nextCredentialOrigin === undefined) {
      nextCredentialOrigin = nextOrigin;
    }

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

    // Undefined-safe merge so `{ timeoutSec: undefined }` never wipes out saved extraConfig fields
    const nextExtra: ProviderExtraConfigJson = { ...prevExtra };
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
    if (req.extraConfig?.headers !== undefined) {
      nextExtra.headers = req.extraConfig.headers;
    }
    if (resolvedTimeoutSec !== undefined) {
      nextExtra.timeoutSec = resolvedTimeoutSec;
    }
    if (nextCredentialOrigin !== undefined) {
      nextExtra.credentialOrigin = nextCredentialOrigin;
    }
    if (validCredentialsToEncrypt) {
      nextExtra.credentialsJsonEncrypted = encryptSecret(
        validCredentialsToEncrypt,
        this.cryptoOptions,
      );
    } else if (vertexValidationFailedMsg) {
      delete nextExtra.credentialsJsonEncrypted;
      nextExtra.lastTestError = vertexValidationFailedMsg;
    }

    const enabled = req.saveAsDraft
      ? false
      : req.enabled !== undefined
        ? req.enabled
        : (existing?.enabled ?? true);
    const now = new Date();

    const allowedSlots = eligibleSlotsForProviderKind(req.kind);
    const disallowedSlots = ALL_TASK_MODEL_SLOTS.filter((s) => !allowedSlots.includes(s));

    this.invalidateHealthDbSnapshot();
    try {
      await this.db.transaction(async (tx) => {
        if (existing) {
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
              enabled,
              ...(vertexValidationFailedMsg
                ? { lastTestOk: false, lastTestedAt: now }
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
          await tx.insert(schema.providerProfiles).values({
            id: providerId,
            kind: req.kind,
            label: cleanLabel,
            baseUrl,
            apiKeyEncrypted,
            apiKeyHint,
            defaultModel,
            extraConfigJson: nextExtra,
            enabled,
            ...(vertexValidationFailedMsg
              ? { lastTestOk: false, lastTestedAt: now }
              : {}),
            createdAt: now,
            updatedAt: now,
          });
        }

        if (req.bindSlots && !req.saveAsDraft) {
          for (const [rawSlot, rawModel] of Object.entries(req.bindSlots)) {
            const slot = rawSlot as TaskModelSlot;
            const cleanModel = typeof rawModel === 'string' ? rawModel.trim() : '';
            if (!cleanModel) continue;
            this.disabledSlots.delete(slot);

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
              if (mode === 'disabled') {
                this.disabledSlots.add(slot);
              } else {
                this.disabledSlots.delete(slot);
              }
            }
          }
        }
      });
    } finally {
      this.invalidateHealthDbSnapshot();
    }

    this.invalidateProbeCaches();
    return this.getOnboardingStatus();
  }

  async updateSlotBindings(req: UpdateBindingsRequest): Promise<ModelOnboardingStatus> {
    const providerRows = await this.db.select().from(schema.providerProfiles);
    const providerMap = new Map(providerRows.map((p) => [p.id, p]));

    const toDelete: TaskModelSlot[] = [];
    const toUpsert: Array<{ slot: TaskModelSlot; providerId: string; modelId: string }> = [];
    const nextDisabled = new Set<TaskModelSlot>();
    const nextEnabled = new Set<TaskModelSlot>();

    for (const entry of req.bindings ?? []) {
      if (!ALL_TASK_MODEL_SLOTS.includes(entry.slot)) {
        throw new InvalidSlotBindingError(`Unknown task model slot "${String(entry.slot)}".`);
      }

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
          nextEnabled.delete(entry.slot);
        } else {
          nextEnabled.add(entry.slot);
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

      assertSlotCompatibleWithKind(entry.slot, provider.kind, provider.label);

      if (provider.kind === 'vertex_adc' && provider.extraConfigJson?.credentialsJsonEncrypted) {
        const decryptedCreds = decryptSecret(
          provider.extraConfigJson.credentialsJsonEncrypted,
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

      await this.verifyCliProviderReadyForBinding(
        provider.kind,
        provider.baseUrl ?? null,
        provider.label,
      );

      nextEnabled.add(entry.slot);
      nextDisabled.delete(entry.slot);
      toUpsert.push({
        slot: entry.slot,
        providerId: cleanProviderId,
        modelId: cleanModelId,
      });
    }

    const now = new Date();
    this.invalidateHealthDbSnapshot();
    try {
      await this.db.transaction(async (tx) => {
        for (const slot of toDelete) {
          await tx
            .delete(schema.taskModelBindings)
            .where(eq(schema.taskModelBindings.slot, slot));
        }

        for (const item of toUpsert) {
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
      this.invalidateHealthDbSnapshot();
    }

    for (const s of nextEnabled) this.disabledSlots.delete(s);
    for (const s of nextDisabled) this.disabledSlots.add(s);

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
    this.invalidateHealthDbSnapshot();
    try {
      await this.db.transaction(async (tx) => {
        const boundRows = await tx
          .select({ slot: schema.taskModelBindings.slot })
          .from(schema.taskModelBindings)
          .where(eq(schema.taskModelBindings.providerId, cleanId));
        affectedSlots = boundRows.map((r) => r.slot);

        await tx
          .delete(schema.taskModelBindings)
          .where(eq(schema.taskModelBindings.providerId, cleanId));
        await tx
          .delete(schema.providerProfiles)
          .where(eq(schema.providerProfiles.id, cleanId));
      });
    } finally {
      this.invalidateHealthDbSnapshot();
    }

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

    this.invalidateHealthDbSnapshot();
    try {
      await this.db.transaction(async (tx) => {
        const bindingRows = await tx
          .select({ slot: schema.taskModelBindings.slot })
          .from(schema.taskModelBindings);
        clearedSlots = bindingRows.map((r) => r.slot);
        await tx.delete(schema.taskModelBindings);

        if (mode === 'full_local_reset') {
          const providerRows = await tx
            .select({ id: schema.providerProfiles.id })
            .from(schema.providerProfiles);
          clearedProviderIds = providerRows.map((r) => r.id);
          await tx.delete(schema.providerProfiles);
        }
      });
    } finally {
      this.invalidateHealthDbSnapshot();
    }

    this.disabledSlots.clear();
    this.invalidateProbeCaches();
    const status = await this.getOnboardingStatus({ refresh: true });
    return {
      ...status,
      resetMode: mode,
      clearedSlots,
      clearedProviderIds,
    };
  }

  async testProviderConnection(req: TestProviderConnectionInput): Promise<TestProviderResponse> {
    const started = Date.now();
    const checkedAt = new Date().toISOString();

    let stored: typeof schema.providerProfiles.$inferSelect | undefined;
    if (req.providerId?.trim()) {
      const storedRows = await this.db
        .select()
        .from(schema.providerProfiles)
        .where(eq(schema.providerProfiles.id, req.providerId.trim()));
      stored = storedRows[0];
    } else if (req.authMode === 'saved' && req.kind) {
      stored = await this.findDedupCandidate(req.kind, req.baseUrl);
    }

    const kind = req.kind ?? stored?.kind;
    if (!kind) {
      const msg = 'Provider kind is required for connectivity testing.';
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

    const effectiveBaseUrl =
      req.baseUrl !== undefined
        ? req.baseUrl?.trim() || null
        : (stored?.baseUrl ?? null);

    const effectiveAuthMode: ProviderAuthMode =
      req.authMode ??
      (explicitApiKey
        ? 'replace'
        : req.apiKey === '' || req.apiKey === null
          ? 'anonymous'
          : stored
            ? 'saved'
            : 'anonymous');

    const storedExtra: ProviderExtraConfigJson =
      stored?.extraConfigJson && typeof stored.extraConfigJson === 'object'
        ? stored.extraConfigJson
        : {};

    const requestedModel = req.modelId?.trim() || null;
    const modelId = requestedModel || stored?.defaultModel || null;
    const exactModelRequired =
      req.exactModelRequired ??
      Boolean(
        requestedModel &&
          requestedModel !== 'default' &&
          requestedModel.toLowerCase() !== 'auto',
      );

    // W2-01 Origin mismatch guard: NEVER send stored key to a different origin!
    const targetOrigin = normalizeOrigin(effectiveBaseUrl);
    const storedOrigin = stored ? this.resolveStoredCredentialOrigin(stored) : null;
    if (
      effectiveAuthMode === 'saved' &&
      stored?.apiKeyEncrypted &&
      req.baseUrl !== undefined &&
      storedOrigin !== targetOrigin
    ) {
      const mismatchMsg = `Target origin (${targetOrigin ?? 'none'}) does not match saved credential origin (${storedOrigin ?? 'none'}). Provide a new API key or switch to anonymous mode.`;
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
      if (stored?.apiKeyEncrypted) {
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
    const effectiveTimeoutMs = effectiveTimeoutSec * 1000;

    const apiKeyForLocalTest =
      effectiveAuthMode === 'anonymous' ? '' : resolvedApiKey;
    const baseUrlForLocalTest =
      req.baseUrl !== undefined ? req.baseUrl : (stored?.baseUrl ?? null);

    const credentialsJson =
      typeof req.extraConfig?.credentialsJson === 'string' &&
      req.extraConfig.credentialsJson.trim().length > 0
        ? req.extraConfig.credentialsJson.trim()
        : effectiveAuthMode === 'saved' && storedExtra.credentialsJsonEncrypted
          ? decryptSecret(storedExtra.credentialsJsonEncrypted, this.cryptoOptions)
          : undefined;

    const rawInlineHeaders = req.extraConfig?.headers;
    let inlineHeaders: Record<string, string> | undefined;
    if (
      rawInlineHeaders &&
      typeof rawInlineHeaders === 'object' &&
      !Array.isArray(rawInlineHeaders)
    ) {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(rawInlineHeaders)) {
        const trimmedKey = k.trim();
        if (trimmedKey && v !== undefined && v !== null) {
          cleaned[trimmedKey] = String(v);
        }
      }
      if (Object.keys(cleaned).length > 0) {
        inlineHeaders = cleaned;
      }
    }
    const effectiveHeaders = inlineHeaders
      ? { ...(storedExtra.headers ?? {}), ...inlineHeaders }
      : storedExtra.headers;

    let result: TestProviderResponse;

    if (kind === 'gemini_api' || kind === 'vertex_adc') {
      const adapter = new GeminiProviderAdapter({
        kind,
        apiKey: resolvedApiKey,
        baseUrl: effectiveBaseUrl,
        project: req.extraConfig?.project ?? storedExtra.project,
        location: req.extraConfig?.location ?? storedExtra.location,
        credentialsJson,
        headers: effectiveHeaders,
        env: this.envSource,
      });
      result = await adapter.testConnection({
        modelId,
        slot: req.slot,
        exactModelRequired,
      });
    } else if (kind === 'openai_compatible') {
      const adapter = new OpenAICompatibleProviderAdapter({
        apiKey: resolvedApiKey,
        baseUrl: effectiveBaseUrl,
        headers: effectiveHeaders,
        timeoutMs: effectiveTimeoutMs,
      });
      result = await adapter.testConnection({
        modelId,
        slot: req.slot,
        exactModelRequired,
      });
    } else if (kind === 'antigravity_acp') {
      const adapter = new AntigravityAcpProviderAdapter({
        agyPath: this.agyPath,
        scratchDir: this.scratchDir,
        env: this.envSource as NodeJS.ProcessEnv,
      });
      result = await adapter.testConnection({
        slot: req.slot,
        modelId,
        exactModelRequired,
      });
    } else if (kind === 'codex_cli') {
      const adapter = new CodexCliProviderAdapter({
        codexPath: this.codexPath,
        scratchDir: this.scratchDir,
        env: this.envSource as NodeJS.ProcessEnv,
      });
      result = await adapter.testConnection({
        slot: req.slot,
        modelId,
        exactModelRequired,
      });
    } else if (kind === 'pi_cli') {
      const adapter = new GenericCliHarnessAdapter(
        'pi_cli',
        this.getCliOptions({
          localBaseUrl: baseUrlForLocalTest,
          localApiKey: apiKeyForLocalTest,
        }),
      );
      result = await adapter.testConnection({
        modelId,
        slot: req.slot,
        baseUrl: baseUrlForLocalTest,
        apiKey: apiKeyForLocalTest,
        timeoutSec: effectiveTimeoutSec,
        exactModelRequired,
      });
    } else if (isCliProviderKind(kind)) {
      const adapter = new GenericCliHarnessAdapter(kind, this.getCliOptions());
      result = await adapter.testConnection({
        modelId,
        slot: req.slot,
        exactModelRequired,
      });
    } else {
      const probe = embedTextsLocally(['connectivity check']);
      const ok =
        probe.vectors.length === 1 && probe.vectors[0]?.length === EMBEDDING_DIMENSIONS;
      result = {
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
        requestedModel,
        effectiveModel: ok ? LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID : null,
        downgradeReason: null,
        error: ok ? null : 'Local deterministic embedding probe failed.',
        catalogModels: [LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID],
        detectedModels: [LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID],
      };
    }

    if (stored) {
      const nextExtra: ProviderExtraConfigJson = { ...storedExtra };
      nextExtra.lastTestError = result.ok
        ? null
        : (result.error ?? result.message ?? 'Connection check failed');
      const existingVerified = Array.isArray(storedExtra.verifiedModels)
        ? [...storedExtra.verifiedModels]
        : [];
      if (result.ok && result.effectiveModel) {
        if (!existingVerified.includes(result.effectiveModel)) {
          existingVerified.push(result.effectiveModel);
        }
        nextExtra.verifiedModels = existingVerified.slice(-20);
      } else if (!result.ok && result.requestedModel) {
        nextExtra.verifiedModels = existingVerified.filter(
          (m) => m !== result.requestedModel,
        );
      }
      this.invalidateHealthDbSnapshot();
      try {
        await this.db
          .update(schema.providerProfiles)
          .set({
            lastTestedAt: new Date(),
            lastTestOk: result.ok,
            extraConfigJson: nextExtra,
            updatedAt: new Date(),
          })
          .where(eq(schema.providerProfiles.id, stored.id));
      } finally {
        this.invalidateHealthDbSnapshot();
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
