import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Cpu,
  FileText,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  SlidersHorizontal,
  Terminal,
  X,
} from 'lucide-react';
import {
  ALL_TASK_MODEL_SLOTS,
  type AntigravityAcpStatus,
  type CliHarnessId,
  type CliHarnessProviderKind,
  type CliHarnessStatus,
  type CodexCliStatus,
  type GoogleComplianceNotice,
  type ModelOnboardingStatus,
  type ParserServiceStatus,
  type TaskModelSlot,
  type TestProviderErrorKind,
  type TestProviderRequest,
  type TestProviderResponse,
  type UpdateBindingsRequest,
  type UpsertProviderRequest,
} from '../domain/apiTypes';
import {
  getAntigravityAcpStatus,
  getCliHarnessesStatus,
  getCodexStatus,
  getParserServiceStatus,
  testModelProvider,
  updateModelBindings,
  upsertModelProvider,
  type CliHarnessesStatusResponse,
} from '../api/client';
import {
  SIDEKICK_CLI_ORDER,
  getCliHarnessCompactLabel,
  getCliHarnessDisplayName,
  isSupportedSidekickCliId,
  useLocale,
} from '../domain/i18n';

const HARNESS_TO_PROVIDER_KIND: Record<CliHarnessId, CliHarnessProviderKind> = {
  codex: 'codex_cli',
  agy: 'antigravity_acp',
  pi: 'pi_cli',
  claude: 'claude_cli',
  dsh: 'dsh_cli',
};

export type SetupChannelTab =
  | 'google'
  | 'codex_cli'
  | 'openai_compatible'
  | 'antigravity_acp'
  | 'local_deploy';

export const DEFAULT_LOCAL_DEPLOY_BASE_URL = 'http://127.0.0.1:8000/v1';
export const DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC = 60;

export function getCliHarnessHumanSubtitle(id: string, isEn: boolean): string {
  switch (id) {
    case 'codex':
      return isEn
        ? 'Uses your signed-in OpenAI / ChatGPT account'
        : '连接本机已登录的 OpenAI / ChatGPT 账号';
    case 'agy':
      return isEn
        ? 'Connects to your local Google Antigravity assistant'
        : '连接本机 Google Antigravity 桌面助手';
    case 'pi':
      return isEn
        ? 'Connects to a self-hosted local inference service (no API key required)'
        : '直连本机或局域网自建推理服务（免密钥可用）';
    case 'claude':
      return isEn
        ? 'Uses your signed-in Anthropic Claude account'
        : '连接本机已登录的 Anthropic Claude 账号';
    case 'dsh':
      return isEn
        ? 'Uses your configured local DeepSeek account'
        : '连接本机已配置的 DeepSeek 账号';
    default:
      return isEn ? 'Local research assistant engine' : '本地研究助手引擎';
  }
}

function formatSlotBindingSummary(
  binding:
    | {
        configured?: boolean;
        providerKind?: string | null;
        providerLabel?: string | null;
        modelId?: string | null;
      }
    | null
    | undefined,
  fallbackDesc: string,
  isEn: boolean,
): string {
  if (!binding?.configured || !binding.providerLabel) {
    return fallbackDesc;
  }
  if (
    binding.providerKind === 'local_deterministic' ||
    binding.modelId === 'deterministic-hash-768'
  ) {
    return isEn
      ? 'Built-in local semantic index · Works offline'
      : '内置本地语义检索 · 离线可用';
  }
  if (binding.modelId === 'default') {
    return `${binding.providerLabel} · ${isEn ? 'Default model' : '默认模型'}`;
  }
  return binding.modelId
    ? `${binding.providerLabel} · ${binding.modelId}`
    : binding.providerLabel;
}

export interface LocalDeployTestDiagnostic {
  title: string;
  detail: string;
  errorKind: TestProviderErrorKind | 'ok';
}

/**
 * Formats Local Deploy connectivity test outcomes into explicit, user-readable
 * diagnostics distinguishing network timeout, network unreachable, auth failure (401/403),
 * invalid URL, endpoint not found (404), and server error (5xx).
 */
export function formatLocalDeployTestDiagnostic(
  res: TestProviderResponse,
  isEn: boolean,
  serviceName?: string | null,
): LocalDeployTestDiagnostic {
  if (res.ok) {
    const modelsCount = res.detectedModels?.length ?? 0;
    const svc = serviceName?.trim() || (isEn ? 'Local Service' : '本地服务');
    const title = isEn
      ? `${svc} · Connected · ${res.latencyMs}ms${modelsCount > 0 ? ` · ${modelsCount} model${modelsCount === 1 ? '' : 's'}` : ''}`
      : `${svc} · 已连通 · ${res.latencyMs}ms${modelsCount > 0 ? ` · 检测到 ${modelsCount} 个模型` : ''}`;
    return {
      title,
      detail: res.message,
      errorKind: 'ok',
    };
  }

  const kind: TestProviderErrorKind = res.errorKind ?? 'unknown';
  switch (kind) {
    case 'timeout': {
      const sec = res.timeoutSec ?? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC;
      return {
        title: isEn
          ? `Network Timeout (no response after ${sec}s)`
          : `网络超时（超过 ${sec} 秒未响应）`,
        detail: isEn
          ? `Timed out waiting for the local inference server (not an authentication error). Check server load, model warm-up, or increase Timeout (s). ${res.message}`
          : `请求超过 ${sec} 秒未收到响应（并非鉴权失败）。请检查本地推理服务负载、网络延迟或适当调大超时时间。${res.message}`,
        errorKind: 'timeout',
      };
    }
    case 'network_unreachable':
      return {
        title: isEn
          ? 'Network Unreachable (service offline or port refused)'
          : '网络不通（本地推理服务未启动或端口不可达）',
        detail: isEn
          ? `Could not connect to the target host/port (e.g. ECONNREFUSED). Verify that Kapitsa or your local inference server is running. ${res.message}`
          : `无法连接到目标地址或端口（连接被拒/主机不可达），请检查 Kapitsa 或目标端口服务是否已启动。${res.message}`,
        errorKind: 'network_unreachable',
      };
    case 'auth_failed': {
      const codeLabel = res.httpStatus ? `HTTP ${res.httpStatus}` : 'HTTP 401/403';
      return {
        title: isEn
          ? `Authentication Failed (${codeLabel})`
          : `鉴权失败（${codeLabel}）`,
        detail: isEn
          ? `The server rejected the current credentials (${codeLabel}). Check whether the optional API Key is correct or verify server auth settings.`
          : `服务端拒绝了当前凭据（${codeLabel}），请检查可选 API Key 是否正确或确认服务端鉴权配置。`,
        errorKind: 'auth_failed',
      };
    }
    case 'invalid_url':
      return {
        title: isEn ? 'Invalid Base URL' : 'Base URL 地址无效',
        detail: isEn
          ? 'Please enter a valid http:// or https:// endpoint (for example, http://127.0.0.1:8000/v1).'
          : '请输入有效的 http:// 或 https:// 地址（例如 http://127.0.0.1:8000/v1）。',
        errorKind: 'invalid_url',
      };
    case 'endpoint_not_found':
      return {
        title: isEn
          ? 'Endpoint Not Found (HTTP 404)'
          : '接口路径未找到（HTTP 404）',
        detail: isEn
          ? 'Both /models and /health returned 404. Verify the Base URL path (e.g. ending in /v1).'
          : '/models 与 /health 均返回 404，请检查 Base URL 路径（例如是否需要 /v1 后缀）。',
        errorKind: 'endpoint_not_found',
      };
    case 'server_error': {
      const codeLabel = res.httpStatus ? `HTTP ${res.httpStatus}` : 'HTTP 5xx';
      return {
        title: isEn
          ? `Inference Server Error (${codeLabel})`
          : `本地推理服务内部异常（${codeLabel}）`,
        detail: res.message,
        errorKind: 'server_error',
      };
    }
    default:
      return {
        title: isEn ? 'Connection Check Failed' : '连接检测失败',
        detail: res.message,
        errorKind: 'unknown',
      };
  }
}

export interface SidekickModelSetupCardProps {
  modelStatus: ModelOnboardingStatus | null;
  requiredSlot?: TaskModelSlot | null;
  defaultChannel?: SetupChannelTab;
  onStatusUpdated?: (nextStatus: ModelOnboardingStatus) => void;
  onCheckCodexStatus?: () => Promise<CodexCliStatus>;
  onCheckAntigravityStatus?: () => Promise<AntigravityAcpStatus>;
  onCheckCliHarnessesStatus?: () => Promise<CliHarnessesStatusResponse>;
  onCheckParserServiceStatus?: () => Promise<ParserServiceStatus>;
  onUpsertProvider?: (req: UpsertProviderRequest) => Promise<ModelOnboardingStatus>;
  onUpdateBindings?: (req: UpdateBindingsRequest) => Promise<ModelOnboardingStatus>;
  onTestProvider?: (req: TestProviderRequest) => Promise<TestProviderResponse>;
  onOpenPluginConnect?: () => void;
  onOpenPlugins?: () => void;
  onClose?: () => void;
}

const SLOT_META: Record<
  TaskModelSlot,
  {
    title: string;
    zhTitle: string;
    enTitle: string;
    description: string;
    enDescription: string;
    suggestedModel: string;
  }
> = {
  multimodal_ingest: {
    title: '多模态提取',
    zhTitle: '多模态提取',
    enTitle: 'Multimodal Extraction',
    description: '阶段 01 原生文档、音频、照片与视频摘录提取',
    enDescription: 'Stage 01 native document, audio, photo & video excerpt extraction',
    suggestedModel: 'gemini-3.1-flash-lite',
  },
  fast_extract: {
    title: '快速抽取',
    zhTitle: '快速抽取',
    enTitle: 'Fast Extraction',
    description: '混合范围筛选、基础实体抽取与图谱整理',
    enDescription: 'Hybrid scope filtering, entity extraction & graph curation',
    suggestedModel: 'gemini-3.1-flash-lite',
  },
  deep_reasoning: {
    title: '深度推理',
    zhTitle: '深度推理',
    enTitle: 'Deep Reasoning',
    description: '阶段 02 三视角本体归纳、张力识别与证据综合',
    enDescription: 'Stage 02 3-lens ontology induction, tensions & synthesis',
    suggestedModel: 'gemini-4-hydrogen',
  },
  embedding: {
    title: '向量嵌入 (768d)',
    zhTitle: '向量嵌入',
    enTitle: 'Vector Embedding (768d)',
    description: '跨模态共指消解与向量相似度检索',
    enDescription: 'Cross-modal coreference resolution & vector retrieval',
    suggestedModel: 'gemini-embedding-2',
  },
};

const DEFAULT_COMPLIANCE_NOTICE: GoogleComplianceNotice = {
  headline: 'Google 官方订阅与 OAuth 合规说明',
  summary: '请使用官方 Gemini 开发者或企业接口驱动阶段 01–03 分析任务。',
  prohibitedChannelWarning:
    '个人版 Google One AI Pro / AI Ultra 订阅已迁移至封闭的 `agy` OAuth 流程。严禁第三方包裹或提取个人版 `agy` OAuth 凭据，以免违反 Clause 6 服务条款导致账号封禁。',
  recommendedChannels: [
    'Google AI Studio API Key（免费或按量付费）',
    'Vertex AI ADC（gcloud auth application-default login）',
    'Google Cloud Credits 抵扣额度',
  ],
};

const DEFAULT_COMPLIANCE_NOTICE_EN: GoogleComplianceNotice = {
  headline: 'Google Official Subscription & OAuth Compliance',
  summary:
    'Use official Gemini developer or enterprise endpoints to run Stage 01–03 analysis tasks.',
  prohibitedChannelWarning:
    'Consumer Google One AI Pro / AI Ultra subscriptions use a closed `agy` OAuth flow. Third-party wrapping or scraping of personal `agy` OAuth tokens violates Clause 6 Terms of Service and risks account suspension.',
  recommendedChannels: [
    'Google AI Studio API Key (Free or Pay-as-you-go)',
    'Vertex AI ADC (gcloud auth application-default login)',
    'Google Cloud Credits',
  ],
};

const DEFAULT_CODEX_STATUS: CodexCliStatus = {
  installed: false,
  loggedIn: false,
  authMode: 'unknown',
  statusText: '点击“检测本机 Codex 登录”检查本机 `codex login status` 状态。',
  eligibleSlots: ['fast_extract', 'deep_reasoning'],
  loginHint: '请在终端运行 `codex login` 完成 ChatGPT Plus/Pro 账号登录。',
};

const DEFAULT_AGY_STATUS: AntigravityAcpStatus = {
  installed: false,
  acpSupported: false,
  loggedIn: false,
  authMode: 'none',
  statusText: '点击“检测本机 ACP”检查本机 `agy acp` 会话状态。',
  eligibleSlots: ['fast_extract', 'deep_reasoning'],
  loginHint: '请在终端运行 `agy acp --login` 或登录本机 Antigravity CLI。',
};

const DEFAULT_CLI_HARNESSES: ReadonlyArray<CliHarnessStatus> = [
  {
    id: 'codex',
    providerKind: 'codex_cli',
    displayName: 'Codex',
    binaryName: 'codex',
    binaryPath: null,
    installed: false,
    loggedIn: false,
    ready: false,
    authMode: 'none',
    statusText: 'Not checked',
    loginHint: 'Run `codex login`',
    eligibleSlots: ['fast_extract', 'deep_reasoning'],
  },
  {
    id: 'agy',
    providerKind: 'antigravity_acp',
    displayName: 'Antigravity',
    binaryName: 'agy',
    binaryPath: null,
    installed: false,
    loggedIn: false,
    ready: false,
    authMode: 'none',
    statusText: 'Not checked',
    loginHint: 'Run `agy acp --login`',
    eligibleSlots: ['fast_extract', 'deep_reasoning'],
  },
  {
    id: 'pi',
    providerKind: 'pi_cli',
    displayName: 'Local Deploy',
    binaryName: '',
    binaryPath: null,
    installed: false,
    loggedIn: false,
    ready: false,
    authMode: 'none',
    statusText: 'Not checked',
    loginHint: 'Configure Base URL (e.g. http://127.0.0.1:8000/v1); API Key is optional.',
    eligibleSlots: ['fast_extract', 'deep_reasoning'],
  },
  {
    id: 'claude',
    providerKind: 'claude_cli',
    displayName: 'Claude Code',
    binaryName: 'claude',
    binaryPath: null,
    installed: false,
    loggedIn: false,
    ready: false,
    authMode: 'none',
    statusText: 'Not checked',
    loginHint: 'Run `claude auth login`',
    eligibleSlots: ['fast_extract', 'deep_reasoning'],
  },
  {
    id: 'dsh',
    providerKind: 'dsh_cli',
    displayName: 'DeepSeek Harness',
    binaryName: 'dsh',
    binaryPath: null,
    installed: false,
    loggedIn: false,
    ready: false,
    authMode: 'none',
    statusText: 'Not checked',
    loginHint: 'Sign in with DeepSeek Harness (~/.dsh)',
    eligibleSlots: ['fast_extract', 'deep_reasoning'],
  },
];

function isProviderEligibleForSlot(
  provider: { kind: string; eligibleSlots?: ReadonlyArray<TaskModelSlot> },
  slot: TaskModelSlot,
): boolean {
  if (
    (provider.kind === 'codex_cli' ||
      provider.kind === 'antigravity_acp' ||
      provider.kind === 'pi_cli' ||
      provider.kind === 'claude_cli' ||
      provider.kind === 'dsh_cli') &&
    (slot === 'multimodal_ingest' || slot === 'embedding')
  ) {
    return false;
  }
  if (provider.kind === 'local_deterministic' && slot !== 'embedding') {
    return false;
  }
  if (Array.isArray(provider.eligibleSlots) && provider.eligibleSlots.length > 0) {
    return provider.eligibleSlots.includes(slot);
  }
  return true;
}

function resolveSelectedCliHarnessId(
  status: ModelOnboardingStatus | null | undefined,
): CliHarnessId | null {
  if (status?.activeCliHarnessId && isSupportedSidekickCliId(status.activeCliHarnessId)) {
    return status.activeCliHarnessId;
  }
  const boundKind =
    status?.slots?.deep_reasoning?.providerKind ??
    status?.slots?.fast_extract?.providerKind ??
    null;
  if (boundKind === 'codex_cli') return 'codex';
  if (boundKind === 'antigravity_acp') return 'agy';
  if (boundKind === 'pi_cli') return 'pi';
  if (boundKind === 'claude_cli') return 'claude';
  if (boundKind === 'dsh_cli') return 'dsh';
  return null;
}

export function SidekickModelSetupCard({
  modelStatus,
  requiredSlot = null,
  defaultChannel = 'google',
  onStatusUpdated,
  onCheckCodexStatus,
  onCheckAntigravityStatus,
  onCheckCliHarnessesStatus,
  onCheckParserServiceStatus,
  onUpsertProvider,
  onUpdateBindings,
  onTestProvider,
  onOpenPluginConnect,
  onOpenPlugins,
  onClose,
}: SidekickModelSetupCardProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const [activeChannel, setActiveChannel] = useState<SetupChannelTab>(defaultChannel);
  const [googleMode, setGoogleMode] = useState<'gemini_api' | 'vertex_adc'>('gemini_api');

  // Google AI Studio & Vertex ADC form state
  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [geminiChatModel, setGeminiChatModel] = useState('gemini-3.1-flash-lite');
  const [geminiDeepModel, setGeminiDeepModel] = useState('gemini-4-hydrogen');
  const [geminiEmbedModel, setGeminiEmbedModel] = useState('gemini-embedding-2');
  const [vertexProject, setVertexProject] = useState('');
  const [vertexLocation, setVertexLocation] = useState('us-central1');
  const [vertexCredentialsJson, setVertexCredentialsJson] = useState('');

  // Codex CLI state
  const [codexStatus, setCodexStatus] = useState<CodexCliStatus>(
    modelStatus?.codexCli ?? DEFAULT_CODEX_STATUS,
  );
  const [checkingCodex, setCheckingCodex] = useState(false);
  const [codexModel, setCodexModel] = useState('default');
  const [codexBindFast, setCodexBindFast] = useState(true);
  const [codexBindDeep, setCodexBindDeep] = useState(true);

  // Antigravity CLI ACP state
  const [agyStatus, setAgyStatus] = useState<AntigravityAcpStatus>(
    modelStatus?.antigravityAcp ?? DEFAULT_AGY_STATUS,
  );
  const [checkingAgy, setCheckingAgy] = useState(false);
  const [agyModel, setAgyModel] = useState('gemini-4-hydrogen');
  const [agyBindFast, setAgyBindFast] = useState(true);
  const [agyBindDeep, setAgyBindDeep] = useState(true);

  // OpenAI-Compatible form state
  const [oaiLabel, setOaiLabel] = useState(() =>
    isEn ? 'OpenAI-Compatible API' : 'OpenAI 兼容接口',
  );
  const [oaiBaseUrl, setOaiBaseUrl] = useState('https://api.openai.com/v1');
  const [oaiApiKey, setOaiApiKey] = useState('');
  const [oaiModel, setOaiModel] = useState('gpt-4o');
  const [oaiEmbedModel, setOaiEmbedModel] = useState('text-embedding-3-small');
  const [oaiSlots, setOaiSlots] = useState<Record<TaskModelSlot, boolean>>({
    multimodal_ingest: false,
    fast_extract: true,
    deep_reasoning: true,
    embedding: false,
  });

  // 4-slot manual binding matrix state
  const buildInitialSlotDrafts = (status: ModelOnboardingStatus | null) => {
    const map = {} as Record<
      TaskModelSlot,
      { providerId: string; modelId: string }
    >;
    for (const slot of ALL_TASK_MODEL_SLOTS) {
      const b = status?.slots?.[slot];
      const rawModelId = b?.modelId;
      const cleanModelId =
        !rawModelId ||
        b?.providerKind === 'local_deterministic' ||
        rawModelId === 'deterministic-hash-768'
          ? SLOT_META[slot].suggestedModel
          : rawModelId;
      map[slot] = {
        providerId: b?.providerId ?? '',
        modelId: cleanModelId,
      };
    }
    return map;
  };

  const [slotDrafts, setSlotDrafts] = useState(() =>
    buildInitialSlotDrafts(modelStatus),
  );

  const normalizeDisplayedCliHarnesses = (
    incoming?: ReadonlyArray<CliHarnessStatus>,
  ): CliHarnessStatus[] => {
    const byId = new Map<string, CliHarnessStatus>();
    for (const h of incoming ?? []) {
      if (isSupportedSidekickCliId(h.id)) {
        byId.set(h.id, h);
      }
    }
    return SIDEKICK_CLI_ORDER.map((id) => {
      const found = byId.get(id);
      const fallback = DEFAULT_CLI_HARNESSES.find((d) => d.id === id) ?? DEFAULT_CLI_HARNESSES[0];
      const base = found ?? fallback;
      return {
        ...base,
        displayName: getCliHarnessDisplayName(id, locale),
        binaryName: id === 'pi' ? '' : base.binaryName,
      };
    });
  };

  // Host CLI harnesses & local parser runtime state
  const [cliHarnesses, setCliHarnesses] = useState<ReadonlyArray<CliHarnessStatus>>(
    () => normalizeDisplayedCliHarnesses(modelStatus?.cliHarnesses),
  );
  const [activeCliHarnessId, setActiveCliHarnessId] = useState<CliHarnessId | null>(() =>
    resolveSelectedCliHarnessId(modelStatus),
  );
  const [parserStatus, setParserStatus] = useState<ParserServiceStatus | null>(
    modelStatus?.parserService ?? null,
  );
  const [checkingRuntime, setCheckingRuntime] = useState(false);

  // Local Deploy (`pi_cli` + local OpenAI-compatible inference server, Kapitsa-first) state
  const savedLocalProvider = (modelStatus?.providers ?? []).find(
    (p) => p.kind === 'pi_cli',
  );
  const [localBaseUrl, setLocalBaseUrl] = useState<string>(
    () =>
      savedLocalProvider?.baseUrl ||
      modelStatus?.localDeploy?.baseUrl ||
      DEFAULT_LOCAL_DEPLOY_BASE_URL,
  );
  const [localApiKey, setLocalApiKey] = useState<string>('');
  const [localTimeoutSec, setLocalTimeoutSec] = useState<string>(() =>
    String(
      modelStatus?.localDeploy?.timeoutSec ??
        savedLocalProvider?.timeoutSec ??
        savedLocalProvider?.extraConfig?.timeoutSec ??
        DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
    ),
  );
  const [localModel, setLocalModel] = useState<string>(
    () =>
      savedLocalProvider?.defaultModel ||
      modelStatus?.localDeploy?.defaultModel ||
      modelStatus?.localDeploy?.availableModels?.[0] ||
      '',
  );
  const [localTestResult, setLocalTestResult] = useState<TestProviderResponse | null>(
    null,
  );
  const [localDetectedModels, setLocalDetectedModels] = useState<string[]>(
    () => modelStatus?.localDeploy?.availableModels ?? [],
  );

  // Feedback / async state
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    channel: SetupChannelTab;
    res: TestProviderResponse;
  } | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [resetConfirmation, setResetConfirmation] = useState<string | null>(null);

  useEffect(() => {
    if (modelStatus?.codexCli) {
      setCodexStatus(modelStatus.codexCli);
    }
    if (modelStatus?.antigravityAcp) {
      setAgyStatus(modelStatus.antigravityAcp);
    }
    if (modelStatus?.cliHarnesses && modelStatus.cliHarnesses.length > 0) {
      setCliHarnesses(normalizeDisplayedCliHarnesses(modelStatus.cliHarnesses));
    }
    if (modelStatus) {
      setActiveCliHarnessId(resolveSelectedCliHarnessId(modelStatus));
    }
    if (modelStatus?.parserService !== undefined) {
      setParserStatus(modelStatus.parserService ?? null);
    }
    const nextLocalProvider = (modelStatus?.providers ?? []).find(
      (p) => p.kind === 'pi_cli',
    );
    const nextLocalBase =
      nextLocalProvider?.baseUrl || modelStatus?.localDeploy?.baseUrl;
    if (nextLocalBase) {
      setLocalBaseUrl(nextLocalBase);
    }
    const nextLocalTimeout =
      modelStatus?.localDeploy?.timeoutSec ??
      nextLocalProvider?.timeoutSec ??
      nextLocalProvider?.extraConfig?.timeoutSec;
    if (typeof nextLocalTimeout === 'number' && Number.isFinite(nextLocalTimeout)) {
      setLocalTimeoutSec(String(nextLocalTimeout));
    }
    const nextLocalModel =
      nextLocalProvider?.defaultModel ||
      modelStatus?.localDeploy?.defaultModel ||
      modelStatus?.localDeploy?.availableModels?.[0];
    if (nextLocalModel) {
      setLocalModel(nextLocalModel);
    }
    if (modelStatus?.localDeploy?.availableModels) {
      setLocalDetectedModels(modelStatus.localDeploy.availableModels);
    }
    const fastSlot = modelStatus?.slots?.fast_extract;
    const deepSlot = modelStatus?.slots?.deep_reasoning;
    if (fastSlot?.providerKind === 'gemini_api' && fastSlot.modelId) {
      setGeminiChatModel(fastSlot.modelId);
    }
    if (deepSlot?.providerKind === 'gemini_api' && deepSlot.modelId) {
      setGeminiDeepModel(deepSlot.modelId);
    }
    setSlotDrafts(buildInitialSlotDrafts(modelStatus));
  }, [modelStatus, locale]);

  const rawCompliance =
    modelStatus?.complianceNotice ?? DEFAULT_COMPLIANCE_NOTICE;
  const compliance =
    isEn && /[\u4e00-\u9fff]/.test(rawCompliance.headline)
      ? DEFAULT_COMPLIANCE_NOTICE_EN
      : rawCompliance;
  const providers = (modelStatus?.providers ?? []).filter(
    (p) => (p.kind as string) !== 'gemini_cli',
  );
  const localDeployStatus = modelStatus?.localDeploy ?? null;
  const localHasApiKey = Boolean(
    localDeployStatus?.hasApiKey || savedLocalProvider?.hasApiKey,
  );
  const localEmbeddingFallback = modelStatus?.localEmbeddingFallback;
  const localEmbeddingEnabled = localEmbeddingFallback?.enabled !== false;

  const parseLocalTimeoutSecInput = (): number => {
    const num = Number(localTimeoutSec.trim());
    if (!Number.isFinite(num)) return DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC;
    return Math.min(600, Math.max(5, Math.round(num)));
  };

  const handleTestLocalDeploy = async () => {
    if (busyAction !== null) return;
    setBusyAction('test-local-deploy');
    setFeedbackError(null);
    setFeedbackSuccess(null);
    setLocalTestResult(null);
    const timeoutSec = parseLocalTimeoutSecInput();
    setLocalTimeoutSec(String(timeoutSec));
    try {
      const fn = onTestProvider ?? ((r: TestProviderRequest) => testModelProvider(r));
      const res = await fn({
        kind: 'pi_cli',
        baseUrl: localBaseUrl.trim(),
        // Pass empty string explicitly when blank so empty-key connectivity is tested directly
        apiKey: localApiKey.trim(),
        modelId: localModel.trim() || undefined,
        timeoutSec,
      });
      setLocalTestResult(res);
      if (res.ok && res.detectedModels && res.detectedModels.length > 0) {
        setLocalDetectedModels(res.detectedModels);
        if (!localModel.trim()) {
          setLocalModel(res.detectedModels[0] ?? '');
        }
      }
    } catch (err) {
      setLocalTestResult({
        ok: false,
        latencyMs: 1,
        errorKind: 'network_unreachable',
        message:
          err instanceof Error
            ? err.message
            : isEn
              ? 'Local deployment connectivity test failed.'
              : '本地部署连接测试失败。',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveLocalDeploy = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanBase = localBaseUrl.trim() || DEFAULT_LOCAL_DEPLOY_BASE_URL;
    const timeoutSec = parseLocalTimeoutSecInput();
    setLocalTimeoutSec(String(timeoutSec));
    const cleanModel =
      localModel.trim() ||
      localDetectedModels[0] ||
      localDeployStatus?.defaultModel ||
      'default';
    await runUpsert(
      {
        ...(savedLocalProvider?.id ? { id: savedLocalProvider.id } : {}),
        kind: 'pi_cli',
        label: isEn ? 'Local Deploy' : '本地部署',
        baseUrl: cleanBase,
        ...(localApiKey.trim().length > 0 ? { apiKey: localApiKey.trim() } : {}),
        defaultModel: cleanModel,
        timeoutSec,
        extraConfig: { timeoutSec },
        enabled: true,
        bindSlots: {
          fast_extract: cleanModel,
          deep_reasoning: cleanModel,
        },
      },
      'save-local-deploy',
    );
    // Security invariant: never retain entered plaintext API key in form state after save
    setLocalApiKey('');
  };

  const handleClearLocalApiKey = async () => {
    if (!savedLocalProvider?.id || busyAction !== null) return;
    const timeoutSec = parseLocalTimeoutSecInput();
    await runUpsert(
      {
        id: savedLocalProvider.id,
        kind: 'pi_cli',
        label: isEn ? 'Local Deploy' : '本地部署',
        baseUrl: localBaseUrl.trim() || DEFAULT_LOCAL_DEPLOY_BASE_URL,
        apiKey: null,
        defaultModel:
          localModel.trim() ||
          savedLocalProvider.defaultModel ||
          localDeployStatus?.defaultModel ||
          'default',
        timeoutSec,
        extraConfig: { timeoutSec },
        enabled: true,
      },
      'clear-local-api-key',
    );
    setLocalApiKey('');
  };

  const runUpsert = async (req: UpsertProviderRequest, tag: string) => {
    setBusyAction(tag);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    setResetConfirmation(null);
    try {
      const fn = onUpsertProvider ?? ((r: UpsertProviderRequest) => upsertModelProvider(r));
      const nextStatus = await fn(req);
      onStatusUpdated?.(nextStatus);
      setFeedbackSuccess(
        isEn
          ? `Saved "${req.label}" and updated model bindings across all research stages.`
          : `已保存“${req.label}”并更新各研究环节模型绑定。`,
      );
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to save model configuration.'
            : '保存模型配置失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchCliHarness = async (harnessId: CliHarnessId) => {
    if (busyAction !== null) return;
    setBusyAction(`switch-cli-${harnessId}`);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    setResetConfirmation(null);
    try {
      const kind = HARNESS_TO_PROVIDER_KIND[harnessId];
      const existing = (modelStatus?.providers ?? []).find((p) => p.kind === kind);
      const timeoutSec = parseLocalTimeoutSecInput();
      const chosenModel =
        existing?.defaultModel ||
        (harnessId === 'pi'
          ? localModel.trim() || localDetectedModels[0] || localDeployStatus?.defaultModel || 'default'
          : harnessId === 'agy'
            ? agyModel.trim() || 'gemini-4-hydrogen'
            : 'default');
      const fn = onUpsertProvider ?? ((r: UpsertProviderRequest) => upsertModelProvider(r));
      const nextStatus = await fn({
        ...(existing?.id ? { id: existing.id } : {}),
        kind,
        label: getCliHarnessDisplayName(harnessId, locale),
        ...(harnessId === 'pi'
          ? {
              baseUrl:
                localBaseUrl.trim() || existing?.baseUrl || DEFAULT_LOCAL_DEPLOY_BASE_URL,
              timeoutSec,
              extraConfig: { timeoutSec },
            }
          : {}),
        defaultModel: chosenModel,
        enabled: true,
        bindSlots: {
          fast_extract: chosenModel,
          deep_reasoning: chosenModel,
        },
      });
      setActiveCliHarnessId(harnessId);
      if (nextStatus) {
        onStatusUpdated?.(nextStatus);
      }
      const displayName = getCliHarnessDisplayName(harnessId, locale);
      setFeedbackSuccess(
        isEn
          ? `Switched active engine to ${displayName}.`
          : `已将默认引擎切换为 ${displayName}。`,
      );
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to switch active engine.'
            : '切换默认引擎失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleResetDefaults = async () => {
    if (busyAction !== null) return;
    setBusyAction('reset-defaults');
    setFeedbackError(null);
    setFeedbackSuccess(null);
    setResetConfirmation(null);
    try {
      const fn = onUpsertProvider ?? ((r: UpsertProviderRequest) => upsertModelProvider(r));
      const existingPi = (modelStatus?.providers ?? []).find((p) => p.kind === 'pi_cli');
      const existingCodex = (modelStatus?.providers ?? []).find((p) => p.kind === 'codex_cli');
      // 1) Reset Local Deploy (`pi_cli`) first (clears stored API key & restores default URL/timeout)
      const afterPiStatus = await fn({
        ...(existingPi?.id ? { id: existingPi.id } : {}),
        kind: 'pi_cli',
        label: isEn ? 'Local Deploy' : '本地部署',
        baseUrl: DEFAULT_LOCAL_DEPLOY_BASE_URL,
        apiKey: null,
        defaultModel: 'default',
        timeoutSec: DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
        extraConfig: { timeoutSec: DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC },
        enabled: true,
      });
      // 2) Reset active default engine to Codex CLI so it binds fast_extract & deep_reasoning
      const codexId =
        (afterPiStatus?.providers ?? []).find((p) => p.kind === 'codex_cli')?.id ??
        existingCodex?.id;
      const latestStatus = await fn({
        ...(codexId ? { id: codexId } : {}),
        kind: 'codex_cli',
        label: getCliHarnessDisplayName('codex', locale),
        defaultModel: 'default',
        enabled: true,
        bindSlots: {
          fast_extract: 'default',
          deep_reasoning: 'default',
        },
      });
      setLocalBaseUrl(DEFAULT_LOCAL_DEPLOY_BASE_URL);
      setLocalApiKey('');
      setLocalTimeoutSec(String(DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC));
      setLocalModel('default');
      setLocalTestResult(null);
      setCodexModel('default');
      setActiveCliHarnessId('codex');
      if (latestStatus) {
        onStatusUpdated?.(latestStatus);
      } else if (afterPiStatus) {
        onStatusUpdated?.(afterPiStatus);
      }
      setResetConfirmation(
        isEn
          ? 'Defaults restored: active engine set to Codex, Local Deploy reset to http://127.0.0.1:8000/v1 (timeout 60s).'
          : '已恢复默认设置：默认引擎已设为 Codex，本地部署已重置为 http://127.0.0.1:8000/v1（超时 60 秒）。',
      );
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to restore default settings.'
            : '恢复默认设置失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const runTest = async (
    channel: SetupChannelTab,
    req: TestProviderRequest,
    tag: string,
  ) => {
    setBusyAction(tag);
    setFeedbackError(null);
    setTestResult(null);
    try {
      const fn = onTestProvider ?? ((r: TestProviderRequest) => testModelProvider(r));
      const res = await fn(req);
      setTestResult({ channel, res });
    } catch (err) {
      setTestResult({
        channel,
        res: {
          ok: false,
          latencyMs: 0,
          message:
            err instanceof Error
              ? err.message
              : isEn
                ? 'Connection check failed.'
                : '连通性检测失败。',
        },
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleCheckCodex = async () => {
    setCheckingCodex(true);
    setFeedbackError(null);
    try {
      const fn = onCheckCodexStatus ?? (() => getCodexStatus());
      const status = await fn();
      setCodexStatus(status);
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Unable to inspect local Codex CLI status.'
            : '无法检测本机 Codex CLI 状态。',
      );
    } finally {
      setCheckingCodex(false);
    }
  };

  const handleCheckAgy = async () => {
    setCheckingAgy(true);
    setFeedbackError(null);
    try {
      const fn = onCheckAntigravityStatus ?? (() => getAntigravityAcpStatus());
      const status = await fn();
      setAgyStatus(status);
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Unable to inspect local Antigravity CLI ACP status.'
            : '无法检测本机 Antigravity CLI ACP 状态。',
      );
    } finally {
      setCheckingAgy(false);
    }
  };

  const handleRefreshLocalRuntime = async () => {
    setCheckingRuntime(true);
    setFeedbackError(null);
    try {
      const checkCli =
        onCheckCliHarnessesStatus ?? (() => getCliHarnessesStatus());
      const checkParser =
        onCheckParserServiceStatus ?? (() => getParserServiceStatus());
      const [cliRes, parserRes] = await Promise.allSettled([
        checkCli(),
        checkParser(),
      ]);
      if (cliRes.status === 'fulfilled') {
        if (cliRes.value.harnesses.length > 0) {
          setCliHarnesses(normalizeDisplayedCliHarnesses(cliRes.value.harnesses));
        }
        setActiveCliHarnessId(
          cliRes.value.activeHarnessId &&
            isSupportedSidekickCliId(cliRes.value.activeHarnessId)
            ? cliRes.value.activeHarnessId
            : null,
        );
      }
      if (parserRes.status === 'fulfilled') {
        setParserStatus(parserRes.value);
      }
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Unable to inspect local CLI and parser status.'
            : '无法检测本机 CLI 与本地解析服务状态。',
      );
    } finally {
      setCheckingRuntime(false);
    }
  };

  const handleSaveSlotBindings = async () => {
    setBusyAction('save-bindings');
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const bindings = ALL_TASK_MODEL_SLOTS.map((slot) => {
        const draft = slotDrafts[slot];
        return {
          slot,
          providerId: draft.providerId ? draft.providerId : null,
          modelId: draft.providerId && draft.modelId.trim() ? draft.modelId.trim() : null,
        };
      });
      const fn =
        onUpdateBindings ?? ((r: UpdateBindingsRequest) => updateModelBindings(r));
      const nextStatus = await fn({ bindings });
      onStatusUpdated?.(nextStatus);
      setFeedbackSuccess(
        isEn
          ? 'Updated model bindings across all research stages.'
          : '已更新全部研究环节的模型绑定。',
      );
    } catch (err) {
      setFeedbackError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to update research stage bindings.'
            : '更新研究环节绑定失败。',
      );
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveGoogle = (e: React.FormEvent) => {
    e.preventDefault();
    if (googleMode === 'gemini_api') {
      void runUpsert(
        {
          kind: 'gemini_api',
          label: 'Google AI Studio (Gemini API)',
          apiKey:
            modelStatus?.envDetected?.geminiApiKey
              ? undefined
              : geminiApiKey.trim() || undefined,
          defaultModel: geminiChatModel.trim() || 'gemini-3.1-flash-lite',
          enabled: true,
          bindSlots: {
            multimodal_ingest: geminiChatModel.trim() || 'gemini-3.1-flash-lite',
            fast_extract: geminiChatModel.trim() || 'gemini-3.1-flash-lite',
            deep_reasoning: geminiDeepModel.trim() || 'gemini-4-hydrogen',
            embedding: geminiEmbedModel.trim() || 'gemini-embedding-2',
          },
        },
        'save-google',
      );
    } else {
      void runUpsert(
        {
          kind: 'vertex_adc',
          label: 'Google Cloud Vertex AI (ADC)',
          defaultModel: geminiChatModel.trim() || 'gemini-3.1-flash-lite',
          extraConfig: {
            project: vertexProject.trim() || undefined,
            location: vertexLocation.trim() || 'us-central1',
            credentialsJson: vertexCredentialsJson.trim() || undefined,
          },
          enabled: true,
          bindSlots: {
            multimodal_ingest: geminiChatModel.trim() || 'gemini-3.1-flash-lite',
            fast_extract: geminiChatModel.trim() || 'gemini-3.1-flash-lite',
            deep_reasoning: geminiDeepModel.trim() || 'gemini-4-hydrogen',
            embedding: geminiEmbedModel.trim() || 'gemini-embedding-2',
          },
        },
        'save-vertex',
      );
    }
  };

  const handleSaveCodex = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanModel = codexModel.trim() || 'default';
    const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
    if (codexBindFast) bindSlots.fast_extract = cleanModel;
    if (codexBindDeep) bindSlots.deep_reasoning = cleanModel;
    void runUpsert(
      {
        kind: 'codex_cli',
        label: 'Local OpenAI Codex CLI',
        defaultModel: cleanModel,
        enabled: true,
        bindSlots,
      },
      'save-codex',
    );
  };

  const handleSaveAgy = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanModel = agyModel.trim() || 'gemini-4-hydrogen';
    const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
    if (agyBindFast) bindSlots.fast_extract = cleanModel;
    if (agyBindDeep) bindSlots.deep_reasoning = cleanModel;
    void runUpsert(
      {
        kind: 'antigravity_acp',
        label: 'Local Antigravity CLI (ACP)',
        defaultModel: cleanModel,
        enabled: true,
        bindSlots,
      },
      'save-agy',
    );
  };

  const handleSaveOpenAi = (e: React.FormEvent) => {
    e.preventDefault();
    const chatModel = oaiModel.trim() || 'gpt-4o';
    const embedModel = oaiEmbedModel.trim() || 'text-embedding-3-small';
    const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
    if (oaiSlots.multimodal_ingest) bindSlots.multimodal_ingest = chatModel;
    if (oaiSlots.fast_extract) bindSlots.fast_extract = chatModel;
    if (oaiSlots.deep_reasoning) bindSlots.deep_reasoning = chatModel;
    if (oaiSlots.embedding) bindSlots.embedding = embedModel;
    void runUpsert(
      {
        kind: 'openai_compatible',
        label: oaiLabel.trim() || 'OpenAI-Compatible API',
        baseUrl: oaiBaseUrl.trim() || 'https://api.openai.com/v1',
        apiKey: oaiApiKey.trim() || undefined,
        defaultModel: chatModel,
        enabled: true,
        bindSlots,
      },
      'save-oai',
    );
  };

  return (
    <div
      data-testid="sidekick-model-setup-card"
      className="rounded-[8px] p-4 sm:p-5 space-y-4 bg-[var(--surface)] text-[var(--ink)]"
    >
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[var(--border-subtle)]">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="inline-flex items-center gap-1.5">
            <SlidersHorizontal className="w-3.5 h-3.5 text-[var(--ink)] shrink-0" aria-hidden="true" />
            <span className="text-[13px] font-semibold text-[var(--ink)]">
              {isEn ? 'AI Engine & Model Setup' : 'AI 引擎与模型设置'}
            </span>
          </span>
          <span className="text-[11.5px] text-[var(--ink-secondary)]">
            ·{' '}
            {modelStatus?.allSlotsConfigured || modelStatus?.configured
              ? isEn
                ? 'Model active'
                : '模型已生效'
              : isEn
                ? 'Host CLI + Local Parser ready · Paid API keys optional'
                : '本机 CLI + 本地解析开箱即用 · 付费 API Key 可选'}
          </span>

          {requiredSlot && (
            <span
              data-testid="required-slot-pill"
              className="px-2 py-0.5 rounded-[5px] border border-[var(--border)] bg-[var(--subtle)] text-[var(--tension-text)] text-[11px] font-semibold inline-flex items-center gap-1"
            >
              <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
              <span>
                {isEn
                  ? `Required research stage: ${SLOT_META[requiredSlot].enTitle} (${requiredSlot})`
                  : `需配置研究环节：${SLOT_META[requiredSlot].zhTitle} (${requiredSlot})`}
              </span>
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="engine-reset-defaults-btn"
            disabled={busyAction !== null}
            onClick={() => void handleResetDefaults()}
            className="min-h-[28px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-body)] inline-flex items-center gap-1 cursor-pointer whitespace-nowrap disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
          >
            {busyAction === 'reset-defaults' ? (
              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
            ) : (
              <RotateCcw className="w-3 h-3" aria-hidden="true" />
            )}
            <span>{isEn ? 'Reset Defaults' : '恢复默认'}</span>
          </button>
          {(onOpenPlugins || onOpenPluginConnect) && (
            <button
              type="button"
              data-testid="open-plugin-connect-link"
              onClick={() => (onOpenPlugins ?? onOpenPluginConnect)?.()}
              className="min-h-[28px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--accent-text)] hover:underline inline-flex items-center gap-1 cursor-pointer whitespace-nowrap transition-colors"
            >
              <span>{isEn ? 'MCP / Plugins' : 'MCP / 插件'}</span>
            </button>
          )}
          {onClose && (
            <button
              type="button"
              data-testid="engine-settings-close-btn"
              onClick={onClose}
              aria-label={isEn ? 'Close model setup card' : '关闭模型设置卡片'}
              className="min-h-[28px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <span>{isEn ? 'Close' : '关闭'}</span>
              <X className="w-3 h-3" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {resetConfirmation && (
        <div
          role="status"
          data-testid="engine-reset-confirmation"
          className="rounded-[8px] border border-[var(--success-border)] bg-[var(--success-tint)] px-3 py-2 text-[11.5px] font-medium text-[var(--success-text)] flex items-center gap-1.5"
        >
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{resetConfirmation}</span>
        </div>
      )}

      {!modelStatus?.configured &&
        !cliHarnesses.some(
          (h) => h.ready || h.loggedIn || (h.id === 'pi' && Boolean(localDeployStatus?.healthy)),
        ) && (
          <div
            data-testid="zero-cli-quickstart-guide"
            className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2.5"
          >
            <div className="space-y-0.5">
              <p className="text-[12px] font-semibold text-[var(--ink)]">
                {isEn
                  ? 'Three Ways to Activate Your Research Assistant'
                  : '三种开箱即用方式 · 无需终端也可开始研究'}
              </p>
              <p className="text-[11px] text-[var(--ink-secondary)] leading-snug">
                {isEn
                  ? 'You can explore the built-in sample project right away, or choose any path below when you are ready to analyze your own files.'
                  : '示例项目无需配置即可直接浏览；准备分析自己的研究资料时，可任选下方一种方式接入。'}
              </p>
            </div>
            <div className="grid grid-cols-1 gap-2">
              <button
                type="button"
                data-testid="quickstart-path-local"
                onClick={() => {
                  const el = document.getElementById('fn-local-deploy-base-url');
                  el?.focus();
                }}
                className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-2.5 py-2 text-left space-y-0.5 cursor-pointer transition-colors"
              >
                <span className="block text-[11.5px] font-semibold text-[var(--ink)]">
                  {isEn ? 'Connect Local Service' : '连接本机模型服务'}
                </span>
                <span className="block text-[10.5px] text-[var(--ink-secondary)] leading-snug">
                  {isEn
                    ? 'Use Ollama, LM Studio, or another local service with no API key required.'
                    : '直连 Ollama、LM Studio 或本地推理端点，免密钥可用。'}
                </span>
              </button>

              <button
                type="button"
                data-testid="quickstart-path-apikey"
                onClick={() => {
                  setActiveChannel('google');
                  setFeedbackError(null);
                  setFeedbackSuccess(null);
                  const el = document.getElementById('fn-google-api-key');
                  el?.focus();
                }}
                className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-2.5 py-2 text-left space-y-0.5 cursor-pointer transition-colors"
              >
                <span className="block text-[11.5px] font-semibold text-[var(--ink)]">
                  {isEn ? 'Enter Model API Key' : '填入模型密钥'}
                </span>
                <span className="block text-[10.5px] text-[var(--ink-secondary)] leading-snug">
                  {isEn
                    ? 'Paste a Gemini or OpenAI-compatible key to enable all analysis stages.'
                    : '填入 Gemini 或 OpenAI 兼容服务密钥，立即开启整理与推理。'}
                </span>
              </button>

              <button
                type="button"
                data-testid="quickstart-path-cli"
                onClick={() => {
                  if (onOpenPlugins || onOpenPluginConnect) {
                    (onOpenPlugins ?? onOpenPluginConnect)?.();
                    return;
                  }
                  const el = document.querySelector('[data-testid="host-cli-harnesses-panel"]');
                  if (el && 'scrollIntoView' in el) {
                    (el as HTMLElement).scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                  }
                }}
                className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-2.5 py-2 text-left space-y-0.5 cursor-pointer transition-colors"
              >
                <span className="block text-[11.5px] font-semibold text-[var(--ink)]">
                  {isEn ? 'Sign In to Local Assistant' : '登录本地研究助手'}
                </span>
                <span className="block text-[10.5px] text-[var(--ink-secondary)] leading-snug">
                  {isEn
                    ? 'Reuse your Codex, Claude Code, Antigravity, or DeepSeek account on this device.'
                    : '连接本机已登录的 Codex、Claude Code、Antigravity 或 DeepSeek 账号。'}
                </span>
              </button>
            </div>
          </div>
        )}

      {/* Zero-API-Key Local Runtime Panel: Host CLI Harnesses + Local Document Parser + Local 768-d Embeddings */}
      <div
        data-testid="host-cli-harnesses-panel"
        className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2.5 min-w-0"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Terminal className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
            <span className="text-[12px] font-semibold text-[var(--ink)]">
              {isEn
                ? 'Host CLI Harnesses (Codex · Antigravity · Local Deploy · Claude Code · DeepSeek Harness)'
                : '本机 CLI 代理（Codex · Antigravity · 本地部署 · Claude Code · DeepSeek Harness）'}
            </span>
          </div>
          <button
            type="button"
            data-testid="refresh-local-runtime-btn"
            disabled={checkingRuntime}
            onClick={() => void handleRefreshLocalRuntime()}
            className="min-h-[26px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
          >
            <RefreshCw
              className={`w-3 h-3 ${checkingRuntime ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>{isEn ? 'Refresh' : '刷新检测'}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 gap-1.5">
          {cliHarnesses.map((harness) => {
            const isActive = activeCliHarnessId === harness.id;
            const isLocalDeploy = harness.id === 'pi';
            const effectiveReady =
              harness.ready ||
              (isLocalDeploy && Boolean(localDeployStatus?.healthy));
            const statusPillText = effectiveReady
              ? isEn
                ? 'Ready'
                : '已就绪'
              : harness.loggedIn
                ? isEn
                  ? 'Logged in'
                  : '已登录'
                : harness.installed
                  ? isEn
                    ? 'Installed'
                    : '已安装'
                  : isLocalDeploy
                    ? isEn
                      ? 'Configurable'
                      : '可配置'
                    : isEn
                      ? 'Not installed'
                      : '未安装';
            const localSubline = getCliHarnessHumanSubtitle(harness.id, isEn);
            return (
              <div
                key={harness.id}
                data-testid={`cli-harness-row-${harness.id}`}
                className={`rounded-[6px] border px-2.5 py-1.5 space-y-0.5 min-w-0 transition-colors ${
                  isActive
                    ? 'border-[var(--accent)] bg-[var(--accent-tint)]'
                    : 'border-[var(--border)] bg-[var(--surface)]'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5 min-w-0">
                  <span className="text-[11.5px] font-semibold text-[var(--ink)] truncate">
                    {harness.displayName}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {isActive ? (
                      <span className="px-1.5 py-0.5 rounded-[4px] border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)] text-[10px] font-semibold">
                        {isEn ? 'Active' : '当前'}
                      </span>
                    ) : (
                      <button
                        type="button"
                        data-testid={`switch-cli-harness-${harness.id}`}
                        disabled={busyAction !== null}
                        onClick={() => void handleSwitchCliHarness(harness.id)}
                        className="px-2 py-0.5 rounded-[4px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[10px] font-medium text-[var(--ink-body)] cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
                      >
                        {busyAction === `switch-cli-${harness.id}`
                          ? isEn
                            ? 'Switching…'
                            : '切换中…'
                          : isEn
                            ? 'Use'
                            : '切换'}
                      </button>
                    )}
                    <span
                      className={`px-1.5 py-0.5 rounded-[4px] text-[10px] font-semibold ${
                        effectiveReady || harness.loggedIn
                          ? 'bg-[var(--success-tint)] border border-[var(--success-border)] text-[var(--success-text)]'
                          : harness.installed
                            ? 'bg-[var(--subtle)] border border-[var(--border)] text-[var(--tension-text)]'
                            : 'bg-[var(--subtle)] text-[var(--ink-secondary)]'
                      }`}
                    >
                      {statusPillText}
                    </span>
                  </div>
                </div>
                {localSubline && (
                  <p className="text-[10.5px] text-[var(--ink-secondary)] truncate">
                    {localSubline}
                  </p>
                )}
              </div>
            );
          })}
        </div>

        {(() => {
          const activeAcc = parserStatus?.activeAccelerator;
          const isHealthyAccelerator = Boolean(
            parserStatus?.healthy &&
              (parserStatus.mode === 'pp_structure_v3_docker' ||
                parserStatus.mode === 'pp_structure_v3_gpu' ||
                parserStatus.mode === 'pp_structure_v3_remote' ||
                parserStatus.mode === 'local_vlm_openai' ||
                parserStatus.mode === 'host_cli_vision'),
          );

          let activeParserLabel: string;
          if (
            isHealthyAccelerator &&
            (activeAcc === 'pp_structure_gpu' ||
              parserStatus?.mode === 'pp_structure_v3_gpu' ||
              (parserStatus?.mode === 'pp_structure_v3_docker' &&
                parserStatus?.device === 'gpu'))
          ) {
            activeParserLabel = 'PP-StructureV3 GPU';
          } else if (
            isHealthyAccelerator &&
            (activeAcc === 'pp_structure_remote' ||
              parserStatus?.mode === 'pp_structure_v3_remote')
          ) {
            activeParserLabel = 'PP-StructureV3 Remote';
          } else if (
            isHealthyAccelerator &&
            (activeAcc === 'local_vlm' ||
              parserStatus?.mode === 'local_vlm_openai')
          ) {
            activeParserLabel = isEn
              ? 'Local VLM'
              : '本机视觉模型';
          } else if (
            isHealthyAccelerator &&
            (activeAcc === 'host_cli_vision' ||
              parserStatus?.mode === 'host_cli_vision')
          ) {
            activeParserLabel = isEn
              ? 'Host CLI Vision'
              : '本机助手视觉';
          } else if (
            parserStatus?.mode === 'pp_structure_v3_docker' &&
            parserStatus.healthy
          ) {
            activeParserLabel = 'PP-StructureV3 Docker';
          } else {
            activeParserLabel = isEn
              ? 'Built-in Local'
              : '内置本地解析';
          }

          const hwDetailParts: string[] = [];
          if (parserStatus?.gpuName) {
            hwDetailParts.push(parserStatus.gpuName);
          } else if (parserStatus?.device === 'gpu') {
            hwDetailParts.push('GPU');
          }
          if (isHealthyAccelerator && parserStatus?.recommendedBatchSize) {
            const concSuffix =
              parserStatus.maxConcurrency && parserStatus.maxConcurrency > 1
                ? `×${parserStatus.maxConcurrency}`
                : '';
            hwDetailParts.push(
              `batch ${parserStatus.recommendedBatchSize}${concSuffix}`,
            );
          }
          const hwDetail = hwDetailParts.join(' · ');
          const channels = parserStatus?.channels;

          return (
            <>
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <div
                  data-testid="local-parser-status-badge"
                  className="inline-flex flex-wrap items-center gap-1.5 px-2.5 py-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] text-[11px]"
                >
                  <FileText
                    className="w-3 h-3 text-[var(--accent-text)] shrink-0"
                    aria-hidden="true"
                  />
                  <span className="font-medium text-[var(--ink)]">
                    {isEn ? 'Local Document Parser:' : '本地文档解析：'}
                  </span>
                  <span
                    className={`font-semibold ${
                      isHealthyAccelerator
                        ? 'text-[var(--success-text)]'
                        : 'text-[var(--ink-body)]'
                    }`}
                  >
                    {activeParserLabel}
                  </span>
                  {hwDetail && (
                    <span
                      data-testid="local-parser-hardware-pill"
                      className="text-[10px] text-[var(--ink-secondary)] tabular-nums"
                    >
                      ({hwDetail})
                    </span>
                  )}
                </div>

                <div
                  data-testid="local-embedding-fallback-badge"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] text-[11px]"
                >
                  <Cpu
                    className="w-3 h-3 text-[var(--success-text)] shrink-0"
                    aria-hidden="true"
                  />
                  <span className="font-medium text-[var(--ink)]">
                    {isEn
                      ? 'Local Semantic Search'
                      : '本地语义向量检索'}
                  </span>
                  <span className="text-[10.5px] text-[var(--ink-secondary)]">
                    {localEmbeddingEnabled
                      ? isEn
                        ? 'Built-in · Works offline'
                        : '内置免配置 · 离线可用'
                      : isEn
                        ? 'Disabled'
                        : '已停用'}
                  </span>
                </div>
              </div>

              {channels && (
                <div
                  data-testid="parser-acceleration-channels"
                  className="flex flex-wrap items-center gap-1.5 pt-1 text-[10.5px]"
                >
                  <span className="text-[var(--ink-secondary)] font-medium">
                    {isEn ? 'Acceleration Channels:' : '加速通道：'}
                  </span>

                  {channels.ppStructure && (
                    <span
                      data-testid="parser-channel-pp-structure"
                      title={channels.ppStructure.statusText}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] border ${
                        channels.ppStructure.healthy
                          ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                          : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`w-1.5 h-1.5 rounded-full ${
                          channels.ppStructure.healthy
                            ? 'bg-[var(--success)]'
                            : channels.ppStructure.reachable
                              ? 'bg-[var(--tension)]'
                              : 'bg-[var(--ink-faint)]'
                        }`}
                      />
                      <span>
                        {channels.ppStructure.isRemote
                          ? 'PP-Structure Remote'
                          : channels.ppStructure.device === 'gpu'
                            ? 'PP-Structure GPU'
                            : 'PP-Structure Docker'}
                      </span>
                    </span>
                  )}

                  {channels.localVlm && (
                    <span
                      data-testid="parser-channel-local-vlm"
                      title={channels.localVlm.statusText}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] border ${
                        channels.localVlm.healthy
                          ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                          : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`w-1.5 h-1.5 rounded-full ${
                          channels.localVlm.healthy
                            ? 'bg-[var(--success)]'
                            : channels.localVlm.configured
                              ? 'bg-[var(--tension)]'
                              : 'bg-[var(--ink-faint)]'
                        }`}
                      />
                      <span>
                        {channels.localVlm.healthy && channels.localVlm.model
                          ? `Local VLM (${channels.localVlm.model})`
                          : 'Local VLM'}
                      </span>
                    </span>
                  )}

                  {channels.hostCliVision && (
                    <span
                      data-testid="parser-channel-host-cli-vision"
                      title={channels.hostCliVision.statusText}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] border ${
                        channels.hostCliVision.ready
                          ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                          : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`w-1.5 h-1.5 rounded-full ${
                          channels.hostCliVision.ready
                            ? 'bg-[var(--success)]'
                            : 'bg-[var(--ink-faint)]'
                        }`}
                      />
                      <span>
                        {channels.hostCliVision.ready &&
                        channels.hostCliVision.selectedHarness
                          ? `CLI Vision (${getCliHarnessCompactLabel(channels.hostCliVision.selectedHarness, locale)})`
                          : 'CLI Vision'}
                      </span>
                    </span>
                  )}

                  {channels.builtin && (
                    <span
                      data-testid="parser-channel-builtin"
                      title={channels.builtin.statusText}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]"
                    >
                      <span
                        aria-hidden="true"
                        className="w-1.5 h-1.5 rounded-full bg-[var(--success)]"
                      />
                      <span>{isEn ? 'Built-in Fallback' : '内置保底'}</span>
                    </span>
                  )}
                </div>
              )}
            </>
          );
        })()}
      </div>

      {/* Dedicated Local Deploy Panel (Kapitsa-first default http://127.0.0.1:8000/v1, optional API Key, persistent Timeout 60s, live Test Connection) */}
      <form
        onSubmit={(e) => void handleSaveLocalDeploy(e)}
        data-testid="local-deploy-config-panel"
        className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2.5 min-w-0"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
              <span className="text-[12px] font-semibold text-[var(--ink)]">
                {isEn ? 'Local Deploy' : '本地部署'}
              </span>
              <span
                data-testid="local-deploy-service-subtitle"
                className="text-[11px] text-[var(--ink-secondary)] truncate"
              >
                · {localDeployStatus?.serviceName || 'Kapitsa'} ·{' '}
                {localDeployStatus?.healthy
                  ? isEn
                    ? 'Online'
                    : '在线'
                  : isEn
                    ? 'Offline / Ready to test'
                    : '待检测'}
              </span>
            </div>
            <p className="text-[10.5px] text-[var(--ink-secondary)] mt-0.5">
              {isEn
                ? 'Connect local OpenAI-compatible inference endpoints (Kapitsa, vLLM-MLX, Ollama, LM Studio). API Key can be left blank.'
                : '直连本地 OpenAI 兼容推理服务（Kapitsa / vLLM-MLX / Ollama / LM Studio）；API Key 可留空直接连通。'}
            </p>
          </div>
          {localDeployStatus?.autoDetectedBaseUrl &&
            localDeployStatus.autoDetectedBaseUrl !== localBaseUrl.trim() && (
              <button
                type="button"
                data-testid="local-deploy-use-detected-btn"
                onClick={() => {
                  if (localDeployStatus.autoDetectedBaseUrl) {
                    setLocalBaseUrl(localDeployStatus.autoDetectedBaseUrl);
                  }
                  if (localDeployStatus.autoDetectedModel) {
                    setLocalModel(localDeployStatus.autoDetectedModel);
                  }
                }}
                className="h-6 px-2 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[10.5px] font-medium text-[var(--accent-text)] cursor-pointer shrink-0 transition-colors"
              >
                {isEn
                  ? `Use detected (${localDeployStatus.autoDetectedBaseUrl})`
                  : `填入本机检测地址`}
              </button>
            )}
        </div>

        {/* Base URL + Presets */}
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="fn-local-deploy-base-url"
              className="text-[11px] font-medium text-[var(--ink)]"
            >
              Base URL
            </label>
            <button
              type="button"
              data-testid="local-deploy-reset-url-btn"
              onClick={() => setLocalBaseUrl(DEFAULT_LOCAL_DEPLOY_BASE_URL)}
              className="text-[10.5px] text-[var(--accent-text)] hover:underline cursor-pointer"
            >
              {isEn ? 'Default URL' : '默认地址'}
            </button>
          </div>
          <input
            id="fn-local-deploy-base-url"
            data-testid="local-deploy-base-url-input"
            type="text"
            value={localBaseUrl}
            placeholder={DEFAULT_LOCAL_DEPLOY_BASE_URL}
            onChange={(e) => setLocalBaseUrl(e.target.value)}
            className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
          />
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            {(
              [
                { label: 'Kapitsa :8000', url: 'http://127.0.0.1:8000/v1' },
                { label: 'Kapitsa :18012', url: 'http://127.0.0.1:18012/v1' },
                { label: 'Ollama :11434', url: 'http://127.0.0.1:11434/v1' },
                { label: 'LM Studio :1234', url: 'http://127.0.0.1:1234/v1' },
              ] as const
            ).map((preset) => (
              <button
                key={preset.url}
                type="button"
                onClick={() => setLocalBaseUrl(preset.url)}
                className={`h-5 px-1.5 rounded-[4px] border text-[10px] tabular-nums cursor-pointer transition-colors ${
                  localBaseUrl.trim() === preset.url
                    ? 'border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                    : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]'
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        {/* API Key (Optional) + Timeout (s) — stacked cleanly for 1024px narrow Sidekick Dock */}
        <div className="space-y-2 min-w-0">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
              <label
                htmlFor="fn-local-deploy-api-key"
                className="text-[11px] font-medium text-[var(--ink)] whitespace-nowrap"
              >
                {isEn ? 'API Key (Optional)' : 'API Key（可选）'}
              </label>
              {localHasApiKey && (
                <div className="inline-flex items-center gap-1.5 shrink-0">
                  <span
                    data-testid="local-deploy-key-saved-badge"
                    className="text-[10px] font-medium text-[var(--success-text)] whitespace-nowrap"
                  >
                    {isEn ? 'Saved' : '已安全保存'}
                  </span>
                  <button
                    type="button"
                    data-testid="local-deploy-clear-key-btn"
                    disabled={busyAction !== null}
                    onClick={() => void handleClearLocalApiKey()}
                    className="text-[10px] text-[var(--danger-text)] hover:underline cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    {isEn ? 'Clear' : '清空密钥'}
                  </button>
                </div>
              )}
            </div>
            <input
              id="fn-local-deploy-api-key"
              data-testid="local-deploy-api-key-input"
              type="password"
              autoComplete="off"
              value={localApiKey}
              placeholder={
                localHasApiKey
                  ? isEn
                    ? 'Saved (leave blank to keep, or enter new key)'
                    : '已安全保存（留空保持不变，或输入新密钥）'
                  : isEn
                    ? 'Leave blank to connect without a key (optional)'
                    : '留空即可直接连接（可选）'
              }
              onChange={(e) => setLocalApiKey(e.target.value)}
              className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
            <label
              htmlFor="fn-local-deploy-timeout"
              className="text-[11px] font-medium text-[var(--ink)] whitespace-nowrap"
            >
              {isEn ? 'Timeout (s)' : '超时时间（秒）'}
            </label>
            <div className="inline-flex items-center gap-1.5 shrink-0">
              <input
                id="fn-local-deploy-timeout"
                data-testid="local-deploy-timeout-input"
                type="number"
                min={5}
                max={600}
                step={1}
                value={localTimeoutSec}
                onChange={(e) => setLocalTimeoutSec(e.target.value)}
                className="w-24 h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] tabular-nums focus:outline-none focus:border-[var(--accent)]"
              />
              <span className="text-[10.5px] text-[var(--ink-secondary)] whitespace-nowrap">
                {isEn ? 'sec (5–600)' : '秒（5–600）'}
              </span>
            </div>
          </div>
        </div>

        {/* Default Model + Detected Models */}
        <div className="space-y-1">
          <label
            htmlFor="fn-local-deploy-model"
            className="text-[11px] font-medium text-[var(--ink)] block"
          >
            {isEn ? 'Model (Optional / Auto-detected)' : '模型（可选 / 自动检测）'}
          </label>
          <input
            id="fn-local-deploy-model"
            data-testid="local-deploy-model-input"
            type="text"
            value={localModel}
            placeholder={
              localDetectedModels[0] ||
              localDeployStatus?.defaultModel ||
              (isEn ? 'Auto-detect or enter model ID' : '留空自动选用检测到的首个模型')
            }
            onChange={(e) => setLocalModel(e.target.value)}
            className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
          />
          {localDetectedModels.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              {localDetectedModels.slice(0, 6).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setLocalModel(m)}
                  className={`h-5 px-1.5 rounded-[4px] border text-[10px] tabular-nums cursor-pointer transition-colors ${
                    localModel.trim() === m
                      ? 'border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                      : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]'
                  }`}
                >
                  {m}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Action Row: Test Connection + Save & Enable */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <button
            type="button"
            data-testid="engine-test-connection-btn"
            disabled={busyAction !== null}
            onClick={() => void handleTestLocalDeploy()}
            className="h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-semibold text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
          >
            {busyAction === 'test-local-deploy' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>
              {busyAction === 'test-local-deploy'
                ? isEn
                  ? 'Testing…'
                  : '测试中…'
                : isEn
                  ? 'Test Connection'
                  : '测试连接'}
            </span>
          </button>

          <button
            type="submit"
            data-testid="local-deploy-save-btn"
            disabled={busyAction !== null}
            className="h-8 px-3.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            {busyAction === 'save-local-deploy' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Check className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{isEn ? 'Save & Enable' : '保存并启用'}</span>
          </button>
        </div>

        {/* Immediate Live Probe Result Banner */}
        {localTestResult &&
          (() => {
            const diag = formatLocalDeployTestDiagnostic(
              localTestResult,
              isEn,
              localDeployStatus?.serviceName,
            );
            return (
              <div
                role="status"
                data-testid="local-deploy-test-result"
                data-error-kind={diag.errorKind}
                className={`rounded-[6px] border px-2.5 py-2 text-[11px] space-y-0.5 ${
                  localTestResult.ok
                    ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                    : 'border-[var(--danger-border)] bg-[var(--danger-tint)] text-[var(--danger-text)]'
                }`}
              >
                <div className="flex items-center gap-1.5 font-semibold">
                  {localTestResult.ok ? (
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  )}
                  <span>{diag.title}</span>
                </div>
                <p className="text-[10.5px] text-[var(--ink-body)] break-words">
                  {diag.detail}
                </p>
              </div>
            );
          })()}
      </form>

      {/* Section A: Collapsible Advanced 4-Slot Model Routing (keeps DOM mounted for SSR/accessibility) */}
      <details
        open={Boolean(requiredSlot)}
        data-testid="advanced-model-routing-disclosure"
        className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2"
      >
        <summary className="cursor-pointer select-none text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] flex items-center justify-between gap-2">
          <span>
            {isEn
              ? 'Advanced · Task Model Routing by Research Stage (Optional)'
              : '高级设置 · 按研究环节拆分模型路由（可选）'}
          </span>
          <span className="text-[10.5px] tabular-nums text-[var(--ink-secondary)]">
            {isEn ? '4 stages' : '4 个研究环节'}
          </span>
        </summary>
        <div className="space-y-2 pt-2.5">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {ALL_TASK_MODEL_SLOTS.map((slot) => {
            const meta = SLOT_META[slot];
            const binding = modelStatus?.slots?.[slot];
            const isConfigured = Boolean(binding?.configured);
            const isHighlighted = requiredSlot === slot;
            const draft = slotDrafts[slot];
            const slotTitle = isEn ? meta.enTitle : meta.title;
            const slotDesc = isEn ? meta.enDescription : meta.description;

            return (
              <div
                key={slot}
                data-testid={`model-slot-${slot}`}
                className={`rounded-[6px] border p-2.5 space-y-1.5 bg-[var(--surface)] ${
                  isHighlighted
                    ? 'border-[var(--tension)] ring-1 ring-[var(--tension)]/25'
                    : 'border-[var(--border)]'
                }`}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="inline-flex items-center gap-1.5 min-w-0">
                    <span
                      aria-hidden="true"
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        isConfigured ? 'bg-[var(--success)]' : 'bg-[var(--tension)]'
                      }`}
                    />
                    <span className="text-[12px] font-semibold text-[var(--ink)] truncate">
                      {slotTitle}
                    </span>
                  </span>
                  <span className="text-[10.5px] text-[var(--ink-secondary)] shrink-0">
                    {isConfigured
                      ? isEn
                        ? 'Configured'
                        : '已配置'
                      : isEn
                        ? 'Optional'
                        : '可选'}
                  </span>
                </div>

                <p className="text-[11px] text-[var(--ink-secondary)] leading-snug">
                  {formatSlotBindingSummary(binding, slotDesc, isEn)}
                </p>

                {providers.length > 0 && (
                  <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                    <select
                      id={`fn-slot-provider-${slot}`}
                      aria-label={
                        isEn
                          ? `${meta.enTitle} provider`
                          : `${meta.zhTitle} 模型接口`
                      }
                      value={draft.providerId}
                      onChange={(e) =>
                        setSlotDrafts((prev) => ({
                          ...prev,
                          [slot]: { ...prev[slot], providerId: e.target.value },
                        }))
                      }
                      className="h-7 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] min-w-0"
                    >
                      <option value="">{isEn ? 'Unbound' : '未绑定'}</option>
                      {providers.map((p) => {
                        const eligible = isProviderEligibleForSlot(p, slot);
                        return (
                          <option key={p.id} value={p.id} disabled={!eligible}>
                            {eligible
                              ? p.label
                              : isEn
                                ? `${p.label} (Unavailable · Text only)`
                                : `${p.label}（不可用 · 仅限文本）`}
                          </option>
                        );
                      })}
                    </select>
                    <input
                      id={`fn-slot-model-${slot}`}
                      type="text"
                      aria-label={
                        isEn
                          ? `${meta.enTitle} model ID`
                          : `${meta.zhTitle} 模型 ID`
                      }
                      value={draft.modelId}
                      placeholder={meta.suggestedModel}
                      onChange={(e) =>
                        setSlotDrafts((prev) => ({
                          ...prev,
                          [slot]: { ...prev[slot], modelId: e.target.value },
                        }))
                      }
                      className="h-7 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {providers.length > 0 && (
          <div className="flex justify-end">
            <button
              type="button"
              data-testid="save-slot-bindings-btn"
              disabled={busyAction !== null}
              onClick={handleSaveSlotBindings}
              className="min-h-[28px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-semibold text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
            >
              {busyAction === 'save-bindings' ? (
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3 h-3" aria-hidden="true" />
              )}
              <span>{isEn ? 'Save Stage Bindings' : '保存研究环节绑定'}</span>
            </button>
          </div>
        )}
        </div>
      </details>

      {/* Section B: Pure API Model Channels (CLI agent channels moved to unified AI Connect modal; kept hidden unless explicitly selected) */}
      <div className="space-y-3 pt-2 border-t border-[var(--border)]">
        <div
          role="tablist"
          aria-label={isEn ? 'Model API channels' : '模型接口通道'}
          className="inline-flex flex-wrap items-center gap-1 p-1 rounded-[8px] bg-[var(--subtle)] border border-[var(--border)]"
        >
          {(
            [
              { id: 'google', label: 'Google Gemini', legacyCli: false },
              {
                id: 'openai_compatible',
                label: isEn ? 'OpenAI-Compatible' : 'OpenAI 兼容接口',
                legacyCli: false,
              },
              { id: 'codex_cli', label: 'OpenAI Codex CLI', legacyCli: true },
              { id: 'antigravity_acp', label: 'Antigravity CLI (ACP)', legacyCli: true },
            ] as const
          ).map((tab) => {
            const active = activeChannel === tab.id;
            const hideCliTab =
              tab.legacyCli &&
              activeChannel !== 'codex_cli' &&
              activeChannel !== 'antigravity_acp';
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                aria-hidden={hideCliTab || undefined}
                tabIndex={hideCliTab ? -1 : 0}
                data-testid={`setup-channel-tab-${tab.id}`}
                onClick={() => {
                  setActiveChannel(tab.id);
                  setFeedbackError(null);
                  setFeedbackSuccess(null);
                }}
                className={
                  hideCliTab
                    ? 'hidden'
                    : `min-h-[28px] px-3 rounded-[6px] text-[12px] transition-colors cursor-pointer ${
                        active
                          ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs'
                          : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
                      }`
                }
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Channel 1: Google Official (gemini_api + vertex_adc) */}
        <form
          onSubmit={handleSaveGoogle}
          data-testid="channel-panel-google"
          aria-hidden={activeChannel !== 'google'}
          className={activeChannel === 'google' ? 'space-y-3' : 'hidden'}
        >
          <details className="text-[11.5px] text-[var(--ink-secondary)]">
            <summary className="cursor-pointer select-none hover:text-[var(--ink)]">
              {isEn
                ? 'Official Endpoint Notes (AI Studio Key / Vertex AI ADC)'
                : '官方接口说明（AI Studio Key / Vertex AI ADC）'}
            </summary>
            <div
              role="note"
              data-testid="google-agy-compliance-warning"
              className="mt-2 rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-1.5 text-[11.5px]"
            >
              <div className="flex items-center gap-1.5 font-semibold text-[var(--ink)]">
                <ShieldAlert className="w-3.5 h-3.5 shrink-0 text-[var(--tension-text)]" aria-hidden="true" />
                <span>{compliance.headline}</span>
              </div>
              <p className="text-[var(--ink-body)] leading-relaxed">
                {compliance.prohibitedChannelWarning}
              </p>
              {(!/clause\s*6/i.test(compliance.prohibitedChannelWarning) ||
                !/\bagy\b/i.test(compliance.prohibitedChannelWarning)) && (
                <p className="text-[var(--ink-body)] leading-relaxed">
                  {isEn ? (
                    <>
                      Consumer Google One AI Pro / AI Ultra uses a closed{' '}
                      <code>agy</code> OAuth flow; third-party wrapping violates
                      Clause 6 Terms of Service (risk of account suspension).
                    </>
                  ) : (
                    <>
                      个人版 Google One AI Pro / AI Ultra 已迁移至封闭的{' '}
                      <code>agy</code> OAuth 流程；第三方包裹调用违反 Clause 6 服务条款（存在账号封禁风险）。
                    </>
                  )}
                </p>
              )}
              <p className="pt-0.5 text-[11px] text-[var(--ink-secondary)]">
                {isEn ? 'Compliant channels: ' : '合规接入方式：'}
                {compliance.recommendedChannels.join(' · ')}
              </p>
            </div>
          </details>

          <div className="inline-flex items-center gap-1 p-0.5 rounded-[6px] border border-[var(--border)] bg-[var(--subtle)] text-[11.5px]">
            <button
              type="button"
              onClick={() => setGoogleMode('gemini_api')}
              className={`px-2.5 py-1 rounded-[5px] cursor-pointer transition-colors ${
                googleMode === 'gemini_api'
                  ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink)]'
              }`}
            >
              AI Studio API Key
            </button>
            <button
              type="button"
              onClick={() => setGoogleMode('vertex_adc')}
              className={`px-2.5 py-1 rounded-[5px] cursor-pointer transition-colors ${
                googleMode === 'vertex_adc'
                  ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink)]'
              }`}
            >
              Vertex AI ADC / Cloud Credits
            </button>
          </div>

          {googleMode === 'gemini_api' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="sm:col-span-2">
                {modelStatus?.envDetected?.geminiApiKey ? (
                  <div className="h-8 rounded-[6px] border border-[var(--success-border)] bg-[var(--success-tint)] px-2.5 flex items-center gap-1.5 text-[11.5px] text-[var(--success-text)] font-medium">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      {isEn
                        ? 'Google AI Studio server key is active automatically (no key entry needed)'
                        : 'Google AI Studio 服务端密钥已自动启用（无需手动填写 API Key）'}
                    </span>
                  </div>
                ) : (
                  <>
                    <label
                      htmlFor="fn-google-api-key"
                      className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                    >
                      Google AI Studio API Key{' '}
                      <span className="font-normal text-[var(--ink-faint)]">
                        {isEn
                          ? '(Optional · No API Key Required with Host CLI + Local Docker Parser)'
                          : '（可选 · 本机 CLI + 本地 Docker 解析器无需付费 API Key）'}
                      </span>
                    </label>
                    <input
                      id="fn-google-api-key"
                      type="password"
                      value={geminiApiKey}
                      onChange={(e) => setGeminiApiKey(e.target.value)}
                      placeholder="AIzaSy..."
                      className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                    />
                  </>
                )}
              </div>
              <div>
                <label
                  htmlFor="fn-google-chat-model"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn
                    ? 'Multimodal & Fast Extraction Model'
                    : '多模态与快速抽取模型'}
                </label>
                <input
                  id="fn-google-chat-model"
                  type="text"
                  value={geminiChatModel}
                  onChange={(e) => setGeminiChatModel(e.target.value)}
                  className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label
                  htmlFor="fn-google-deep-model"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn
                    ? 'Deep Reasoning & Embedding Models'
                    : '深度推理与向量模型'}
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  <input
                    id="fn-google-deep-model"
                    type="text"
                    value={geminiDeepModel}
                    onChange={(e) => setGeminiDeepModel(e.target.value)}
                    aria-label={
                      isEn
                        ? 'Gemini deep reasoning model'
                        : 'Gemini 深度推理模型'
                    }
                    className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
                  />
                  <input
                    id="fn-google-embed-model"
                    type="text"
                    value={geminiEmbedModel}
                    onChange={(e) => setGeminiEmbedModel(e.target.value)}
                    aria-label={
                      isEn
                        ? 'Gemini vector embedding model'
                        : 'Gemini 向量嵌入模型'
                    }
                    className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label
                  htmlFor="fn-vertex-project"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn ? 'GCP Project ID ' : 'GCP 项目 ID '}
                  {modelStatus?.envDetected?.vertexAdc
                    ? isEn
                      ? '(Local ADC detected)'
                      : '（已检测到本机 ADC）'
                    : ''}
                </label>
                <input
                  id="fn-vertex-project"
                  type="text"
                  value={vertexProject}
                  onChange={(e) => setVertexProject(e.target.value)}
                  placeholder="my-research-gcp-project"
                  className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label
                  htmlFor="fn-vertex-location"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn ? 'Vertex Region' : 'Vertex 区域'}
                </label>
                <input
                  id="fn-vertex-location"
                  type="text"
                  value={vertexLocation}
                  onChange={(e) => setVertexLocation(e.target.value)}
                  placeholder="us-central1"
                  className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div className="sm:col-span-2">
                <label
                  htmlFor="fn-vertex-sa"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn
                    ? 'Optional Service Account JSON (Leave blank to use `gcloud auth application-default login`)'
                    : '可选服务账号 JSON（留空则直接使用 `gcloud auth application-default login`）'}
                </label>
                <textarea
                  id="fn-vertex-sa"
                  rows={2}
                  value={vertexCredentialsJson}
                  onChange={(e) => setVertexCredentialsJson(e.target.value)}
                  placeholder='{"type":"service_account", ...}'
                  className="w-full rounded-[6px] border border-[var(--border)] bg-[var(--surface)] p-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 resize-none focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              data-testid="test-google-provider-btn"
              disabled={busyAction !== null}
              onClick={() =>
                void runTest(
                  'google',
                  googleMode === 'gemini_api'
                    ? {
                        kind: 'gemini_api',
                        apiKey:
                          modelStatus?.envDetected?.geminiApiKey
                            ? undefined
                            : geminiApiKey.trim() || undefined,
                        modelId:
                          geminiChatModel.trim() || 'gemini-3.1-flash-lite',
                      }
                    : {
                        kind: 'vertex_adc',
                        modelId:
                          geminiChatModel.trim() || 'gemini-3.1-flash-lite',
                        extraConfig: {
                          project: vertexProject.trim() || undefined,
                          location: vertexLocation.trim() || 'us-central1',
                          credentialsJson:
                            vertexCredentialsJson.trim() || undefined,
                        },
                      },
                  'test-google',
                )
              }
              className="min-h-[30px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
            >
              {busyAction === 'test-google' && (
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              )}
              <span>
                {isEn ? 'Test Gemini Connection' : '测试 Gemini 连通性'}
              </span>
            </button>

            <button
              type="submit"
              data-testid="save-google-provider-btn"
              disabled={busyAction !== null}
              className="min-h-[30px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              {busyAction === 'save-google' || busyAction === 'save-vertex' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>
                {isEn ? 'Save & Bind All Research Stages' : '保存并绑定全部研究环节'}
              </span>
            </button>
          </div>

          {testResult?.channel === 'google' && (
            <div
              role="status"
              className={`rounded-[6px] border px-3 py-2 text-[11.5px] flex items-center justify-between gap-2 ${
                testResult.res.ok
                  ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                  : 'border-[var(--danger-border)] bg-[var(--danger-tint)] text-[var(--danger-text)]'
              }`}
            >
              <span>{testResult.res.message}</span>
              {testResult.res.latencyMs > 0 && (
                <span className="tabular-nums shrink-0">
                  {testResult.res.latencyMs}ms
                </span>
              )}
            </div>
          )}
        </form>

        {/* Channel 2: Local Official OpenAI Codex CLI (Text-Only Slot Guardrails) */}
        <form
          onSubmit={handleSaveCodex}
          data-testid="channel-panel-codex"
          aria-hidden={activeChannel !== 'codex_cli'}
          className={activeChannel === 'codex_cli' ? 'space-y-3' : 'hidden'}
        >
          <div className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Terminal className="w-4 h-4 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
                <span className="text-[12px] font-semibold text-[var(--ink)]">
                  {isEn
                    ? 'Local Official Codex CLI Session (`codex login`)'
                    : '本机官方 Codex CLI 会话（`codex login`）'}
                </span>
                <span
                  className={`px-2 py-0.5 rounded-[5px] text-[10.5px] font-semibold ${
                    codexStatus.loggedIn
                      ? 'border border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                      : 'bg-[var(--subtle)] text-[var(--ink-secondary)]'
                  }`}
                >
                  {codexStatus.loggedIn
                    ? isEn
                      ? `Signed in (${codexStatus.authMode})`
                      : `已登录（${codexStatus.authMode}）`
                    : codexStatus.installed
                      ? isEn
                        ? 'Not signed in'
                        : '未登录'
                      : isEn
                        ? 'CLI not detected'
                        : '未检测到 CLI'}
                </span>
              </div>

              <button
                type="button"
                data-testid="check-codex-status-btn"
                disabled={checkingCodex}
                onClick={() => void handleCheckCodex()}
                className="min-h-[28px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
              >
                <RefreshCw
                  className={`w-3 h-3 ${checkingCodex ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>
                  {isEn ? 'Check Local Codex Login' : '检测本机 Codex 登录'}
                </span>
              </button>
            </div>

            <p className="text-[11.5px] text-[var(--ink-body)]">
              {isEn && /[\u4e00-\u9fff]/.test(codexStatus.statusText)
                ? 'Click "Check Local Codex Login" to inspect `codex login status`.'
                : codexStatus.statusText}
            </p>
            {codexStatus.loginHint && (
              <p className="text-[11px] text-[var(--ink-secondary)]">
                {isEn && /[\u4e00-\u9fff]/.test(codexStatus.loginHint)
                  ? 'Run `codex login` in terminal to sign in with ChatGPT Plus/Pro.'
                  : codexStatus.loginHint}
              </p>
            )}
          </div>

          <div className="space-y-1.5 text-[11.5px]">
            <span className="block font-semibold text-[var(--ink)]">
              {isEn
                ? 'Eligible Research Stages (`codex_cli`):'
                : '适用研究环节（`codex_cli`）：'}
            </span>

            <label
              htmlFor="fn-codex-slot-fast"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 cursor-pointer"
            >
              <input
                id="fn-codex-slot-fast"
                type="checkbox"
                data-slot="fast_extract"
                checked={codexBindFast}
                onChange={(e) => setCodexBindFast(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong className="font-semibold text-[var(--ink)]">
                  fast_extract
                </strong>{' '}
                {isEn
                  ? '— Eligible for text scope filtering, entity extraction & graph curation.'
                  : '— 适用于文本范围筛选、基础实体抽取与图谱整理。'}
              </span>
            </label>

            <label
              htmlFor="fn-codex-slot-deep"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 cursor-pointer"
            >
              <input
                id="fn-codex-slot-deep"
                type="checkbox"
                data-slot="deep_reasoning"
                checked={codexBindDeep}
                onChange={(e) => setCodexBindDeep(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong className="font-semibold text-[var(--ink)]">
                  deep_reasoning
                </strong>{' '}
                {isEn
                  ? '— Eligible for Stage 02 3-lens ontology induction, tensions & synthesis.'
                  : '— 适用于阶段 02 三视角本体归纳、张力识别与证据综合。'}
              </span>
            </label>

            <label
              htmlFor="fn-codex-slot-multimodal"
              data-testid="codex-disabled-multimodal_ingest"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--disabled-bg)] text-[var(--disabled-ink)] px-3 py-2 cursor-not-allowed"
            >
              <input
                id="fn-codex-slot-multimodal"
                type="checkbox"
                disabled
                checked={false}
                aria-disabled="true"
                data-slot="multimodal_ingest"
                readOnly
                className="mt-0.5"
              />
              <span className="text-[var(--ink-secondary)]">
                <strong className="font-semibold text-[var(--ink)]">
                  {isEn
                    ? 'multimodal_ingest — Unavailable'
                    : 'multimodal_ingest — 不可用'}
                </strong>{' '}
                {isEn
                  ? '(Codex CLI is text-only; bind Gemini or an OpenAI-compatible vision/audio model for Stage 01 extraction)'
                  : '（Codex CLI 仅支持文本推理，阶段 01 多模态提取请绑定 Gemini 或 OpenAI 兼容视觉/音频模型）'}
              </span>
            </label>

            <label
              htmlFor="fn-codex-slot-embedding"
              data-testid="codex-disabled-embedding"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--disabled-bg)] text-[var(--disabled-ink)] px-3 py-2 cursor-not-allowed"
            >
              <input
                id="fn-codex-slot-embedding"
                type="checkbox"
                disabled
                checked={false}
                aria-disabled="true"
                data-slot="embedding"
                readOnly
                className="mt-0.5"
              />
              <span className="text-[var(--ink-secondary)]">
                <strong className="font-semibold text-[var(--ink)]">
                  {isEn ? 'embedding — Unavailable' : 'embedding — 不可用'}
                </strong>{' '}
                {isEn
                  ? '(Codex CLI does not expose a 768d vector embedding endpoint)'
                  : '（Codex CLI 不提供 768d 向量嵌入接口）'}
              </span>
            </label>
          </div>

          <div className="flex flex-wrap items-end justify-between gap-2.5">
            <div className="flex-1 min-w-[180px]">
              <label
                htmlFor="fn-codex-model"
                className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
              >
                {isEn ? 'Codex Model ID' : 'Codex 模型 ID'}
              </label>
              <input
                id="fn-codex-model"
                type="text"
                value={codexModel}
                onChange={(e) => setCodexModel(e.target.value)}
                placeholder="gpt-5-codex"
                className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
              />
            </div>

            <button
              type="submit"
              data-testid="save-codex-provider-btn"
              disabled={busyAction !== null || (!codexBindFast && !codexBindDeep)}
              className="min-h-[32px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              {busyAction === 'save-codex' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>
                {isEn
                  ? 'Bind Codex CLI to Text Research Stages'
                  : '绑定 Codex CLI 到文本研究环节'}
              </span>
            </button>
          </div>
        </form>

        {/* Channel 3: Universal OpenAI-Compatible API (`baseURL` + `apiKey` + `model` + Tester) */}
        <form
          onSubmit={handleSaveOpenAi}
          data-testid="channel-panel-openai"
          aria-hidden={activeChannel !== 'openai_compatible'}
          className={activeChannel === 'openai_compatible' ? 'space-y-3' : 'hidden'}
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label
                htmlFor="fn-oai-label"
                className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
              >
                {isEn ? 'Provider Label' : '接口名称'}
              </label>
              <input
                id="fn-oai-label"
                type="text"
                value={oaiLabel}
                onChange={(e) => setOaiLabel(e.target.value)}
                placeholder={
                  isEn
                    ? 'OpenAI / DeepSeek / Local endpoint'
                    : 'OpenAI / DeepSeek / 本地兼容服务'
                }
                className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
              />
            </div>

            <div>
              <label
                htmlFor="fn-oai-base-url"
                className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
              >
                {isEn ? 'OpenAI-Compatible Base URL' : 'OpenAI 兼容 Base URL'}
              </label>
              <input
                id="fn-oai-base-url"
                data-testid="openai-base-url-input"
                type="url"
                value={oaiBaseUrl}
                onChange={(e) => setOaiBaseUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
              />
            </div>

            <div>
              <label
                htmlFor="fn-oai-api-key"
                className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
              >
                API Key{' '}
                {modelStatus?.envDetected?.openaiApiKey
                  ? isEn
                    ? '(OPENAI_API_KEY detected in env · Optional)'
                    : '（已检测到环境变量 OPENAI_API_KEY · 可选）'
                  : isEn
                    ? '(Optional · No API Key Required with Host CLI + Local Docker Parser)'
                    : '（可选 · 本机 CLI + 本地 Docker 解析器无需付费 API Key）'}
              </label>
              <input
                id="fn-oai-api-key"
                data-testid="openai-api-key-input"
                type="password"
                value={oaiApiKey}
                onChange={(e) => setOaiApiKey(e.target.value)}
                placeholder="sk-..."
                className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
              />
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label
                  htmlFor="fn-oai-model"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn ? 'Chat Model' : '对话模型'}
                </label>
                <input
                  id="fn-oai-model"
                  data-testid="openai-model-input"
                  type="text"
                  value={oaiModel}
                  onChange={(e) => setOaiModel(e.target.value)}
                  placeholder="gpt-4o / deepseek-chat"
                  className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                />
              </div>

              <div>
                <label
                  htmlFor="fn-oai-embed-model"
                  className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
                >
                  {isEn ? 'Embedding Model' : '向量模型'}
                </label>
                <input
                  id="fn-oai-embed-model"
                  type="text"
                  value={oaiEmbedModel}
                  onChange={(e) => setOaiEmbedModel(e.target.value)}
                  placeholder="text-embedding-3-small"
                  className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className="font-medium text-[var(--ink-secondary)]">
              {isEn ? 'Bind research stages:' : '绑定研究环节：'}
            </span>
            {ALL_TASK_MODEL_SLOTS.map((slot) => (
              <label
                key={slot}
                htmlFor={`fn-oai-bind-${slot}`}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] cursor-pointer"
              >
                <input
                  id={`fn-oai-bind-${slot}`}
                  type="checkbox"
                  checked={oaiSlots[slot]}
                  onChange={(e) =>
                    setOaiSlots((prev) => ({
                      ...prev,
                      [slot]: e.target.checked,
                    }))
                  }
                />
                <span className="text-[var(--ink)]">
                  {isEn ? SLOT_META[slot].enTitle : SLOT_META[slot].zhTitle}
                </span>
              </label>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              data-testid="test-openai-provider-btn"
              disabled={busyAction !== null}
              onClick={() =>
                void runTest(
                  'openai_compatible',
                  {
                    kind: 'openai_compatible',
                    baseUrl: oaiBaseUrl.trim() || 'https://api.openai.com/v1',
                    apiKey: oaiApiKey.trim() || undefined,
                    modelId: oaiModel.trim() || 'gpt-4o',
                  },
                  'test-oai',
                )
              }
              className="min-h-[30px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
            >
              {busyAction === 'test-oai' && (
                <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
              )}
              <span>{isEn ? 'Test Connection' : '测试连通性'}</span>
            </button>

            <button
              type="submit"
              data-testid="save-openai-provider-btn"
              disabled={busyAction !== null}
              className="min-h-[30px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              {busyAction === 'save-oai' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>{isEn ? 'Save & Bind Provider' : '保存并绑定接口'}</span>
            </button>
          </div>

          {testResult?.channel === 'openai_compatible' && (
            <div
              role="status"
              data-testid="openai-test-result"
              className={`rounded-[6px] border px-3 py-2 text-[11.5px] space-y-1.5 ${
                testResult.res.ok
                  ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                  : 'border-[var(--danger-border)] bg-[var(--danger-tint)] text-[var(--danger-text)]'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span>
                  {testResult.res.ok
                    ? isEn
                      ? `Connected · ${testResult.res.latencyMs}ms — ${testResult.res.message}`
                      : `已连通 · ${testResult.res.latencyMs}ms — ${testResult.res.message}`
                    : testResult.res.message}
                </span>
              </div>
              {testResult.res.detectedModels &&
                testResult.res.detectedModels.length > 0 && (
                  <div className="flex flex-wrap gap-1 pt-0.5">
                    {testResult.res.detectedModels.slice(0, 6).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setOaiModel(m)}
                        className="px-2 py-0.5 rounded-[4px] bg-[var(--surface)] border border-[var(--border)] text-[10.5px] tabular-nums text-[var(--ink)] cursor-pointer hover:border-[var(--accent)] hover:text-[var(--accent-text)] transition-colors"
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                )}
            </div>
          )}
        </form>

        {/* Channel 4: Official Local Antigravity CLI ACP (`agy acp` + FieldNotes Loopback MCP) */}
        <form
          onSubmit={handleSaveAgy}
          data-testid="channel-panel-antigravity_acp"
          aria-hidden={activeChannel !== 'antigravity_acp'}
          className={activeChannel === 'antigravity_acp' ? 'space-y-3' : 'hidden'}
        >
          <div className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <Terminal className="w-4 h-4 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
                <span className="text-[12px] font-semibold text-[var(--ink)]">
                  {isEn
                    ? 'Local Official Antigravity CLI ACP (`agy acp` + MCP)'
                    : '本机官方 Antigravity CLI ACP（`agy acp` + MCP）'}
                </span>
                <span
                  className={`px-2 py-0.5 rounded-[5px] text-[10.5px] font-semibold ${
                    agyStatus.loggedIn && agyStatus.acpSupported
                      ? 'border border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                      : 'bg-[var(--subtle)] text-[var(--ink-secondary)]'
                  }`}
                >
                  {agyStatus.loggedIn && agyStatus.acpSupported
                    ? isEn
                      ? 'ACP Ready'
                      : 'ACP 已就绪'
                    : agyStatus.acpSupported
                      ? isEn
                        ? 'ACP Installed · Verify Login'
                        : '已安装 ACP · 待验证登录'
                      : agyStatus.installed
                        ? isEn
                          ? 'Upgrade `agy` for ACP'
                          : '请升级 `agy` 以支持 ACP'
                        : isEn
                          ? 'CLI not detected'
                          : '未检测到 CLI'}
                </span>
              </div>

              <button
                type="button"
                data-testid="check-agy-status-btn"
                disabled={checkingAgy}
                onClick={() => void handleCheckAgy()}
                className="min-h-[28px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
              >
                <RefreshCw
                  className={`w-3 h-3 ${checkingAgy ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{isEn ? 'Check Local ACP' : '检测本机 ACP'}</span>
              </button>
            </div>

            <p className="text-[11.5px] text-[var(--ink-body)]">
              {isEn && /[\u4e00-\u9fff]/.test(agyStatus.statusText)
                ? 'Click "Check Local ACP" to inspect local `agy acp` session status.'
                : agyStatus.statusText}
              {agyStatus.versionText ? ` (${agyStatus.versionText})` : ''}
            </p>
            <p className="text-[11px] text-[var(--ink-secondary)] leading-relaxed">
              {isEn ? (
                <>
                  Invokes FieldNotes skills through native <code>agy acp</code>{' '}
                  and loopback MCP without reading or wrapping raw OAuth tokens.
                </>
              ) : (
                <>
                  通过官方原生 <code>agy acp</code> 协议与本地回环 MCP 桥接调用 FieldNotes 技能，不读取也不封装任何原始 OAuth 凭据。
                </>
              )}
            </p>
            {agyStatus.loginHint && (
              <p className="text-[11px] text-[var(--ink-secondary)]">
                {isEn && /[\u4e00-\u9fff]/.test(agyStatus.loginHint)
                  ? 'Run `agy acp --login` in terminal or sign in to local Antigravity CLI.'
                  : agyStatus.loginHint}
              </p>
            )}
          </div>

          <div className="space-y-1.5 text-[11.5px]">
            <span className="block font-semibold text-[var(--ink)]">
              {isEn
                ? 'Eligible Research Stages (`antigravity_acp`):'
                : '适用研究环节（`antigravity_acp`）：'}
            </span>

            <label
              htmlFor="fn-agy-slot-fast"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 cursor-pointer"
            >
              <input
                id="fn-agy-slot-fast"
                type="checkbox"
                data-slot="fast_extract"
                checked={agyBindFast}
                onChange={(e) => setAgyBindFast(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong className="font-semibold text-[var(--ink)]">
                  fast_extract
                </strong>{' '}
                {isEn
                  ? '— Eligible for MCP scope filtering, entity extraction & graph curation.'
                  : '— 适用于经 MCP 执行自主范围筛选、实体抽取与图谱整理。'}
              </span>
            </label>

            <label
              htmlFor="fn-agy-slot-deep"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 cursor-pointer"
            >
              <input
                id="fn-agy-slot-deep"
                type="checkbox"
                data-slot="deep_reasoning"
                checked={agyBindDeep}
                onChange={(e) => setAgyBindDeep(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                <strong className="font-semibold text-[var(--ink)]">
                  deep_reasoning
                </strong>{' '}
                {isEn
                  ? '— Primary ACP agent across Stage 01–03 research tasks & MCP skill orchestration.'
                  : '— 作为跨三阶段研究任务与 MCP 技能编排的主力 ACP 智能体。'}
              </span>
            </label>

            <label
              htmlFor="fn-agy-slot-multimodal"
              data-testid="agy-disabled-multimodal_ingest"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--disabled-bg)] text-[var(--disabled-ink)] px-3 py-2 cursor-not-allowed"
            >
              <input
                id="fn-agy-slot-multimodal"
                type="checkbox"
                disabled
                checked={false}
                aria-disabled="true"
                data-slot="multimodal_ingest"
                readOnly
                className="mt-0.5"
              />
              <span className="text-[var(--ink-secondary)]">
                <strong className="font-semibold text-[var(--ink)]">
                  {isEn
                    ? 'multimodal_ingest — Unavailable'
                    : 'multimodal_ingest — 不可用'}
                </strong>{' '}
                {isEn
                  ? '(Bind Gemini or an OpenAI-compatible vision/audio model for Stage 01 multimodal extraction)'
                  : '（阶段 01 原始多模态提取请绑定 Gemini 或 OpenAI 兼容视觉/音频模型）'}
              </span>
            </label>

            <label
              htmlFor="fn-agy-slot-embedding"
              data-testid="agy-disabled-embedding"
              className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--disabled-bg)] text-[var(--disabled-ink)] px-3 py-2 cursor-not-allowed"
            >
              <input
                id="fn-agy-slot-embedding"
                type="checkbox"
                disabled
                checked={false}
                aria-disabled="true"
                data-slot="embedding"
                readOnly
                className="mt-0.5"
              />
              <span className="text-[var(--ink-secondary)]">
                <strong className="font-semibold text-[var(--ink)]">
                  {isEn ? 'embedding — Unavailable' : 'embedding — 不可用'}
                </strong>{' '}
                {isEn
                  ? '(ACP CLI does not expose a 768d vector embedding endpoint)'
                  : '（ACP CLI 不提供 768d 向量嵌入接口）'}
              </span>
            </label>
          </div>

          <div className="flex flex-wrap items-end justify-between gap-2.5">
            <div className="flex-1 min-w-[180px]">
              <label
                htmlFor="fn-agy-model"
                className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1"
              >
                {isEn ? 'Antigravity Model ID' : 'Antigravity 模型标识'}
              </label>
              <input
                id="fn-agy-model"
                type="text"
                value={agyModel}
                onChange={(e) => setAgyModel(e.target.value)}
                placeholder="gemini-3.5-pro"
                className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="test-agy-provider-btn"
                disabled={busyAction !== null}
                onClick={() =>
                  void runTest(
                    'antigravity_acp',
                    {
                      kind: 'antigravity_acp',
                      modelId: agyModel.trim() || 'gemini-3.5-pro',
                    },
                    'test-agy',
                  )
                }
                className="min-h-[30px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed transition-colors"
              >
                {busyAction === 'test-agy' && (
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                )}
                <span>{isEn ? 'Test ACP Handshake' : '测试 ACP 握手'}</span>
              </button>

              <button
                type="submit"
                data-testid="save-agy-provider-btn"
                disabled={busyAction !== null || (!agyBindFast && !agyBindDeep)}
                className="min-h-[30px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
              >
                {busyAction === 'save-agy' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>
                  {isEn ? 'Bind Antigravity ACP' : '绑定 Antigravity ACP'}
                </span>
              </button>
            </div>
          </div>

          {testResult?.channel === 'antigravity_acp' && (
            <div
              role="status"
              data-testid="agy-test-result"
              className={`rounded-[6px] border px-3 py-2 text-[11.5px] flex items-center justify-between gap-2 ${
                testResult.res.ok
                  ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                  : 'border-[var(--danger-border)] bg-[var(--danger-tint)] text-[var(--danger-text)]'
              }`}
            >
              <span>{testResult.res.message}</span>
              {testResult.res.latencyMs > 0 && (
                <span className="tabular-nums shrink-0">
                  {testResult.res.latencyMs}ms
                </span>
              )}
            </div>
          )}
        </form>
      </div>

      {/* Feedback Banner */}
      {feedbackError && (
        <p
          role="alert"
          className="rounded-[8px] border border-[var(--danger-border)] bg-[var(--danger-tint)] px-3 py-2 text-[11.5px] text-[var(--danger-text)]"
        >
          {feedbackError}
        </p>
      )}
      {feedbackSuccess && (
        <div
          role="status"
          className="rounded-[8px] border border-[var(--success-border)] bg-[var(--success-tint)] px-3 py-2 text-[11.5px] text-[var(--success-text)] flex items-center gap-1.5"
        >
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{feedbackSuccess}</span>
        </div>
      )}
    </div>
  );
}
