import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle, Check, CheckCircle2, Cpu, FileText, Loader2, Plug,
  RefreshCw, RotateCcw, ShieldAlert, SlidersHorizontal, Terminal, Trash2, X,
} from 'lucide-react';
import {
  ALL_TASK_MODEL_SLOTS,
  type ActiveConversationEngineDTO, type AntigravityAcpStatus, type CliHarnessId,
  type CliHarnessProviderKind, type CliHarnessStatus, type CodexCliStatus,
  type DeleteProviderResponse, type GoogleComplianceNotice, type ModelOnboardingStatus,
  type ModelResetMode, type ParserServiceStatus, type ProviderProfileDTO,
  type ResetModelsRequest, type ResetModelsResponse, type SlotBindingMode,
  type TaskModelSlot, type TestProviderErrorKind, type TestProviderRequest,
  type TestProviderResponse, type UpdateBindingsRequest, type UpsertProviderRequest,
} from '../domain/apiTypes';
import {
  clearModelProviderCredential, deleteModelProvider, getAntigravityAcpStatus,
  getCodexStatus, getModelStatus, getParserServiceStatus, resetModelConfig,
  testModelProvider, updateModelBindings, upsertModelProvider, type CliHarnessesStatusResponse,
} from '../api/client';
import {
  SIDEKICK_CLI_ORDER, getCliHarnessCompactLabel, getCliHarnessDisplayName,
  isSupportedSidekickCliId, useLocale,
} from '../domain/i18n';
import {
  CLS_BADGE_ERR, CLS_BADGE_NEUTRAL, CLS_BADGE_OK, CLS_BTN_ACCENT_OUTLINE,
  CLS_BTN_DRAFT, CLS_BTN_PRIMARY, CLS_BTN_SECONDARY, CLS_PANEL,
  CLS_RAIL_PANEL, DEFAULT_LOCAL_DEPLOY_BASE_URL,
  DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC, SaveActionButton, SlotCheckboxRow,
  TestResultBanner, ThreeStageBadges, UnverifiedDraftNotice,
  buildModelTestSnapshotKey, buildSaveProviderPayload, buildTestProviderPayload,
  doesSavedOriginMatch, evaluateProviderVerificationGate, findMatchingSavedProvider,
  formatThreeStageTestDiagnostics, isStaleRefreshedStatusResponse, isVirtualProviderId,
  normalizeProviderOrigin, providerStatusVersionOf, resolveActiveBoundProviderId,
  resolveAuthModeForRequest, shouldApplyAsyncTestResponse, validateVertexCredentialsJson,
  type AsyncTestResponseGuardInput, type ModelTestSnapshotParams,
  type ProviderVerificationGateParams, type ThreeStageDiagnostics,
  type VertexCredentialsValidationResult,
} from './setupSharedUi';

export {
  DEFAULT_LOCAL_DEPLOY_BASE_URL, DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
  buildModelTestSnapshotKey, buildSaveProviderPayload, buildTestProviderPayload,
  doesSavedOriginMatch, evaluateProviderVerificationGate, findMatchingSavedProvider,
  formatThreeStageTestDiagnostics, isStaleRefreshedStatusResponse, isVirtualProviderId,
  normalizeProviderOrigin, providerStatusVersionOf, resolveActiveBoundProviderId,
  resolveAuthModeForRequest, shouldApplyAsyncTestResponse, validateVertexCredentialsJson,
  type AsyncTestResponseGuardInput, type ModelTestSnapshotParams,
  type ProviderVerificationGateParams, type ThreeStageDiagnostics,
  type VertexCredentialsValidationResult,
};

const HARNESS_TO_PROVIDER_KIND: Record<CliHarnessId, CliHarnessProviderKind> = {
  codex: 'codex_cli', agy: 'antigravity_acp', pi: 'pi_cli', claude: 'claude_cli', dsh: 'dsh_cli',
};
const KIND_TO_HARNESS: Partial<Record<string, CliHarnessId>> = {
  codex_cli: 'codex', antigravity_acp: 'agy', pi_cli: 'pi', claude_cli: 'claude', dsh_cli: 'dsh',
};

export type SetupChannelTab = 'google' | 'codex_cli' | 'openai_compatible' | 'antigravity_acp' | 'local_deploy';
export type SetupFocusTarget = 'google-key' | 'openai-key' | 'local-url' | null;

export interface SlotDraftEntry {
  mode: SlotBindingMode;
  providerId: string;
  modelId: string;
}

const SLOT_META: Record<TaskModelSlot, { title: string; zhTitle: string; enTitle: string; description: string; enDescription: string; suggestedModel: string }> = {
  multimodal_ingest: {
    title: '多模态提取', zhTitle: '多模态提取', enTitle: 'Multimodal Extraction',
    description: '阶段 01 原生文档、音频、照片与视频摘录提取',
    enDescription: 'Stage 01 native document, audio, photo & video excerpt extraction',
    suggestedModel: 'gemini-3.1-flash-lite',
  },
  fast_extract: {
    title: '快速抽取', zhTitle: '快速抽取', enTitle: 'Fast Extraction',
    description: '混合范围筛选、基础实体抽取与图谱整理',
    enDescription: 'Hybrid scope filtering, entity extraction & graph curation',
    suggestedModel: 'gemini-3.1-flash-lite',
  },
  deep_reasoning: {
    title: '深度推理', zhTitle: '深度推理', enTitle: 'Deep Reasoning',
    description: '阶段 02 三视角本体归纳、张力识别与证据综合',
    enDescription: 'Stage 02 3-lens ontology induction, tensions & synthesis',
    suggestedModel: 'gemini-4-hydrogen',
  },
  embedding: {
    title: '向量嵌入 (768d)', zhTitle: '向量嵌入', enTitle: 'Vector Embedding (768d)',
    description: '跨模态共指消解与向量相似度检索',
    enDescription: 'Cross-modal coreference resolution & vector retrieval',
    suggestedModel: 'gemini-embedding-2',
  },
};

export function buildInitialSlotDrafts(
  status: ModelOnboardingStatus | null | undefined,
): Record<TaskModelSlot, SlotDraftEntry> {
  const map = {} as Record<TaskModelSlot, SlotDraftEntry>;
  for (const slot of ALL_TASK_MODEL_SLOTS) {
    const b = status?.slots?.[slot];
    if (b?.bindingMode === 'disabled') {
      map[slot] = { mode: 'disabled', providerId: '__disabled__', modelId: '' };
    } else if (
      !b?.providerId || b.bindingMode === 'auto' || b.isVirtualFallback ||
      isVirtualProviderId(b.providerId) || (slot === 'embedding' && b.providerKind === 'local_deterministic')
    ) {
      map[slot] = { mode: 'auto', providerId: slot === 'embedding' ? '__auto__' : '', modelId: '' };
    } else {
      map[slot] = { mode: 'explicit', providerId: b.providerId, modelId: b.modelId?.trim() || SLOT_META[slot].suggestedModel };
    }
  }
  return map;
}

export function buildUpdateBindingsPayload(slotDrafts: Record<TaskModelSlot, SlotDraftEntry>): UpdateBindingsRequest {
  return {
    bindings: ALL_TASK_MODEL_SLOTS.map((slot) => {
      const draft = slotDrafts[slot];
      if (!draft || draft.mode === 'auto' || draft.providerId === '__auto__' || !draft.providerId || isVirtualProviderId(draft.providerId)) {
        return { slot, mode: 'auto' as SlotBindingMode, providerId: null, modelId: null };
      }
      if (draft.mode === 'disabled' || draft.providerId === '__disabled__') {
        return { slot, mode: 'disabled' as SlotBindingMode, providerId: null, modelId: null };
      }
      return { slot, mode: 'explicit' as SlotBindingMode, providerId: draft.providerId, modelId: draft.modelId.trim() || null };
    }),
  };
}

export function computeProviderAffectedSlots(modelStatus: ModelOnboardingStatus | null | undefined, providerId: string): TaskModelSlot[] {
  if (!modelStatus?.slots) return [];
  return ALL_TASK_MODEL_SLOTS.filter((slot) => modelStatus.slots[slot]?.providerId === providerId);
}

const CLI_SUBTITLES: Record<string, [string, string]> = {
  codex: ['Uses your signed-in OpenAI / ChatGPT account', '连接本机已登录的 OpenAI / ChatGPT 账号'],
  agy: ['Connects to your local Google Antigravity assistant', '连接本机 Google Antigravity 桌面助手'],
  pi: ['Connects to a self-hosted local inference service (no API key required)', '直连本机或局域网自建推理服务（免密钥可用）'],
  claude: ['Uses your signed-in Anthropic Claude account', '连接本机已登录的 Anthropic Claude 账号'],
  dsh: ['Uses your configured local DeepSeek account', '连接本机已配置的 DeepSeek 账号'],
};

export function getCliHarnessHumanSubtitle(id: string, isEn: boolean): string {
  const pair = CLI_SUBTITLES[id];
  return pair ? (isEn ? pair[0] : pair[1]) : (isEn ? 'Local research assistant engine' : '本地研究助手引擎');
}

function formatSlotBindingSummary(
  binding: { configured?: boolean; providerKind?: string | null; providerLabel?: string | null; modelId?: string | null; bindingMode?: SlotBindingMode } | null | undefined,
  fallbackDesc: string,
  isEn: boolean,
): string {
  if (binding?.bindingMode === 'disabled') return isEn ? 'Disabled' : '已停用';
  if (binding?.providerKind === 'local_deterministic' || binding?.modelId === 'deterministic-hash-768') {
    return isEn ? 'Built-in local semantic index · Works offline' : '内置本地语义检索 · 离线可用';
  }
  if (!binding?.configured || !binding.providerLabel) return fallbackDesc;
  if (binding.modelId === 'default') return `${binding.providerLabel} · ${isEn ? 'Default model' : '默认模型'}`;
  return binding.modelId ? `${binding.providerLabel} · ${binding.modelId}` : binding.providerLabel;
}

export interface LocalDeployTestDiagnostic {
  title: string;
  detail: string;
  errorKind: TestProviderErrorKind | 'ok';
}

export function formatLocalDeployTestDiagnostic(
  res: TestProviderResponse,
  isEn: boolean,
  serviceName?: string | null,
): LocalDeployTestDiagnostic {
  if (res.ok && !res.modelMismatch) {
    const n = res.detectedModels?.length ?? 0;
    const svc = serviceName?.trim() || (isEn ? 'Local Service' : '本地服务');
    const title = isEn
      ? `${svc} · Connected · ${res.latencyMs}ms${n > 0 ? ` · ${n} model${n === 1 ? '' : 's'}` : ''}`
      : `${svc} · 已连通 · ${res.latencyMs}ms${n > 0 ? ` · 检测到 ${n} 个模型` : ''}`;
    return { title, detail: res.message, errorKind: 'ok' };
  }
  const kind: TestProviderErrorKind = res.modelMismatch ? 'model_mismatch' : (res.errorKind ?? 'unknown');
  const sec = res.timeoutSec ?? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC;
  const code = res.httpStatus ? `HTTP ${res.httpStatus}` : kind === 'auth_failed' ? 'HTTP 401/403' : 'HTTP 5xx';
  const reqM = res.requestedModel?.trim();
  const effM = res.effectiveModel?.trim();
  const table: Partial<Record<TestProviderErrorKind, [string, string, string, string]>> = {
    timeout: [
      `Network Timeout (no response after ${sec}s)`, `网络超时（超过 ${sec} 秒未响应）`,
      `Timed out waiting for the local inference server (not an authentication error). Check server load, model warm-up, or increase Timeout (s). ${res.message}`,
      `请求超过 ${sec} 秒未收到响应（并非鉴权失败）。请检查本地推理服务负载、网络延迟或适当调大超时时间。${res.message}`,
    ],
    network_unreachable: [
      'Network Unreachable (service offline or port refused)', '网络不通（本地推理服务未启动或端口不可达）',
      `Could not connect to the target host/port (e.g. ECONNREFUSED). Verify that Kapitsa or your local inference server is running. ${res.message}`,
      `无法连接到目标地址或端口（连接被拒/主机不可达），请检查 Kapitsa 或目标端口服务是否已启动。${res.message}`,
    ],
    auth_failed: [
      `Authentication Failed (${code})`, `鉴权失败（${code}）`,
      `The server rejected the current credentials (${code}). Check whether the optional API Key is correct or verify server auth settings.`,
      `服务端拒绝了当前凭据（${code}），请检查可选 API Key 是否正确或确认服务端鉴权配置。`,
    ],
    invalid_url: [
      'Invalid Base URL', 'Base URL 地址无效',
      'Please enter a valid http:// or https:// endpoint (for example, http://127.0.0.1:8000/v1).',
      '请输入有效的 http:// 或 https:// 地址（例如 http://127.0.0.1:8000/v1）。',
    ],
    endpoint_not_found: [
      'Endpoint Not Found (HTTP 404)', '接口路径未找到（HTTP 404）',
      'Both /models and /health returned 404. Verify the Base URL path (e.g. ending in /v1).',
      '/models 与 /health 均返回 404，请检查 Base URL 路径（例如是否需要 /v1 后缀）。',
    ],
    model_not_found: ['Model Not Found in Service Catalog', '目标模型不在服务目录中', res.message, res.message],
    model_mismatch: [
      'Model Mismatch (Requested vs Effective)', '模型不匹配（请求模型与实际生效模型不一致）',
      res.message || (reqM && effM ? `Requested model "${reqM}" did not match server response model "${effM}".` : res.message),
      res.message || (reqM && effM ? `请求模型“${reqM}”与服务端实际返回模型“${effM}”不一致。` : res.message),
    ],
    origin_mismatch: ['Origin Changed — Re-enter API Key if Required', '接口地址已变更 · 请按需重填密钥', res.message, res.message],
    server_error: [`Inference Server Error (${code})`, `本地推理服务内部异常（${code}）`, res.message, res.message],
  };
  const entry = table[kind];
  return entry
    ? { title: isEn ? entry[0] : entry[1], detail: isEn ? entry[2] : entry[3], errorKind: kind }
    : { title: isEn ? 'Connection Check Failed' : '连接检测失败', detail: res.message, errorKind: 'unknown' };
}

export interface SidekickModelSetupCardProps {
  modelStatus: ModelOnboardingStatus | null;
  requiredSlot?: TaskModelSlot | null;
  defaultChannel?: SetupChannelTab;
  initialChannel?: SetupChannelTab;
  focusTarget?: SetupFocusTarget;
  onStatusUpdated?: (nextStatus: ModelOnboardingStatus) => void;
  onCheckCodexStatus?: () => Promise<CodexCliStatus>;
  onCheckAntigravityStatus?: () => Promise<AntigravityAcpStatus>;
  onCheckCliHarnessesStatus?: () => Promise<CliHarnessesStatusResponse>;
  onCheckParserServiceStatus?: () => Promise<ParserServiceStatus>;
  onRefreshModelStatus?: (opts?: { refresh?: boolean }) => Promise<ModelOnboardingStatus>;
  onUpsertProvider?: (req: UpsertProviderRequest) => Promise<ModelOnboardingStatus>;
  onClearProviderCredential?: (providerId: string) => Promise<ModelOnboardingStatus>;
  onDeleteProvider?: (providerId: string) => Promise<DeleteProviderResponse>;
  onResetConfig?: (req: ResetModelsRequest) => Promise<ResetModelsResponse>;
  onUpdateBindings?: (req: UpdateBindingsRequest) => Promise<ModelOnboardingStatus>;
  onTestProvider?: (req: TestProviderRequest) => Promise<TestProviderResponse>;
  onOpenPluginConnect?: () => void;
  onOpenPlugins?: () => void;
  onClose?: () => void;
}

const DEFAULT_COMPLIANCE_ZH: GoogleComplianceNotice = {
  headline: 'Google 官方接口说明',
  summary: '请使用官方 Gemini 开发者或企业接口驱动分析任务。',
  prohibitedChannelWarning: '个人版 Google One AI Pro / AI Ultra 使用封闭的 `agy` OAuth 流程；第三方包裹调用违反 Clause 6 服务条款，存在账号封禁风险。',
  recommendedChannels: ['Google AI Studio API Key', 'Vertex AI ADC', 'Google Cloud Credits'],
};
const DEFAULT_COMPLIANCE_EN: GoogleComplianceNotice = {
  headline: 'Google Official Endpoint Notes',
  summary: 'Use official Gemini developer or enterprise endpoints for analysis tasks.',
  prohibitedChannelWarning: 'Consumer Google One AI Pro / AI Ultra uses a closed `agy` OAuth flow; third-party wrapping violates Clause 6 Terms of Service and risks account suspension.',
  recommendedChannels: ['Google AI Studio API Key', 'Vertex AI ADC', 'Google Cloud Credits'],
};
const DEFAULT_CODEX_STATUS: CodexCliStatus = {
  installed: false, loggedIn: false, authMode: 'unknown',
  statusText: '点击“检测本机 Codex 登录”检查本机 `codex login status` 状态。',
  eligibleSlots: ['fast_extract', 'deep_reasoning'],
  loginHint: '请在终端运行 `codex login` 完成 ChatGPT Plus/Pro 账号登录。',
};
const DEFAULT_AGY_STATUS: AntigravityAcpStatus = {
  installed: false, acpSupported: false, loggedIn: false, authMode: 'none',
  statusText: '点击“检测本机 ACP”检查本机 `agy acp` 会话状态。',
  eligibleSlots: ['fast_extract', 'deep_reasoning'],
  loginHint: '请在终端运行 `agy acp --login` 或登录本机 Antigravity CLI。',
};
const DEFAULT_CLI_HARNESSES: ReadonlyArray<CliHarnessStatus> = [
  { id: 'codex', providerKind: 'codex_cli', displayName: 'Codex', binaryName: 'codex', binaryPath: null, installed: false, loggedIn: false, ready: false, authMode: 'none', statusText: 'Not checked', loginHint: 'Run `codex login`', eligibleSlots: ['fast_extract', 'deep_reasoning'] },
  { id: 'agy', providerKind: 'antigravity_acp', displayName: 'Antigravity', binaryName: 'agy', binaryPath: null, installed: false, loggedIn: false, ready: false, authMode: 'none', statusText: 'Not checked', loginHint: 'Run `agy acp --login`', eligibleSlots: ['fast_extract', 'deep_reasoning'] },
  { id: 'pi', providerKind: 'pi_cli', displayName: 'Local Deploy', binaryName: '', binaryPath: null, installed: false, loggedIn: false, ready: false, authMode: 'none', statusText: 'Not checked', loginHint: 'Configure Base URL (e.g. http://127.0.0.1:8000/v1); API Key is optional.', eligibleSlots: ['fast_extract', 'deep_reasoning'] },
  { id: 'claude', providerKind: 'claude_cli', displayName: 'Claude Code', binaryName: 'claude', binaryPath: null, installed: false, loggedIn: false, ready: false, authMode: 'none', statusText: 'Not checked', loginHint: 'Run `claude auth login`', eligibleSlots: ['fast_extract', 'deep_reasoning'] },
  { id: 'dsh', providerKind: 'dsh_cli', displayName: 'DeepSeek Harness', binaryName: 'dsh', binaryPath: null, installed: false, loggedIn: false, ready: false, authMode: 'none', statusText: 'Not checked', loginHint: 'Sign in with DeepSeek Harness (~/.dsh)', eligibleSlots: ['fast_extract', 'deep_reasoning'] },
];
const LOCAL_URL_PRESETS = [
  { label: 'Kapitsa :8000', url: 'http://127.0.0.1:8000/v1' },
  { label: 'Kapitsa :18012', url: 'http://127.0.0.1:18012/v1' },
  { label: 'Ollama :11434', url: 'http://127.0.0.1:11434/v1' },
  { label: 'LM Studio :1234', url: 'http://127.0.0.1:1234/v1' },
] as const;

function isProviderEligibleForSlot(provider: { kind: string; eligibleSlots?: ReadonlyArray<TaskModelSlot> }, slot: TaskModelSlot): boolean {
  if (KIND_TO_HARNESS[provider.kind] && (slot === 'multimodal_ingest' || slot === 'embedding')) return false;
  if (provider.kind === 'local_deterministic' && slot !== 'embedding') return false;
  return Array.isArray(provider.eligibleSlots) && provider.eligibleSlots.length > 0 ? provider.eligibleSlots.includes(slot) : true;
}

function resolveSelectedCliHarnessId(status: ModelOnboardingStatus | null | undefined): CliHarnessId | null {
  if (status?.activeCliHarnessId && isSupportedSidekickCliId(status.activeCliHarnessId)) return status.activeCliHarnessId;
  const boundKind = status?.slots?.deep_reasoning?.providerKind ?? status?.slots?.fast_extract?.providerKind ?? null;
  return (boundKind && KIND_TO_HARNESS[boundKind]) || null;
}

function formatVerifiedTimestamp(iso: string | null | undefined, isEn: boolean): string {
  if (!iso) return isEn ? 'Not verified yet' : '尚未验证';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(isEn ? 'en-US' : 'zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function pickInitialOaiProfileId(list: ReadonlyArray<ProviderProfileDTO>, preferredId: string | null): string {
  return preferredId && list.some((p) => p.id === preferredId) ? preferredId : (list[0]?.id ?? '__new__');
}

function buildOaiSlotsForProfile(status: ModelOnboardingStatus | null | undefined, profileId?: string | null): Record<TaskModelSlot, boolean> {
  if (profileId && status?.slots) {
    const bound: Record<TaskModelSlot, boolean> = {
      multimodal_ingest: status.slots.multimodal_ingest?.providerId === profileId && Boolean(status.slots.multimodal_ingest?.configured),
      fast_extract: status.slots.fast_extract?.providerId === profileId && Boolean(status.slots.fast_extract?.configured),
      deep_reasoning: status.slots.deep_reasoning?.providerId === profileId && Boolean(status.slots.deep_reasoning?.configured),
      embedding: status.slots.embedding?.providerId === profileId && Boolean(status.slots.embedding?.configured),
    };
    if (bound.multimodal_ingest || bound.fast_extract || bound.deep_reasoning || bound.embedding) return bound;
  }
  return { multimodal_ingest: false, fast_extract: true, deep_reasoning: true, embedding: false };
}

export function SidekickModelSetupCard({
  modelStatus, requiredSlot = null, defaultChannel = 'google', initialChannel, focusTarget = null,
  onStatusUpdated, onCheckCodexStatus, onCheckAntigravityStatus, onCheckCliHarnessesStatus,
  onCheckParserServiceStatus, onRefreshModelStatus, onUpsertProvider, onClearProviderCredential,
  onDeleteProvider, onResetConfig, onUpdateBindings, onTestProvider, onOpenPluginConnect,
  onOpenPlugins, onClose,
}: SidekickModelSetupCardProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';
  const providers = (modelStatus?.providers ?? []).filter((p) => (p.kind as string) !== 'gemini_cli');
  const oaiProviders = providers.filter((p) => p.kind === 'openai_compatible');
  const activeBoundOaiProviderId = resolveActiveBoundProviderId(modelStatus, 'openai_compatible');
  const activeBoundGoogleProviderId = resolveActiveBoundProviderId(modelStatus, 'gemini_api');
  const activeBoundVertexProviderId = resolveActiveBoundProviderId(modelStatus, 'vertex_adc');
  const savedGoogleProvider = findMatchingSavedProvider(providers, 'gemini_api', undefined, activeBoundGoogleProviderId);
  const savedVertexProvider = findMatchingSavedProvider(providers, 'vertex_adc', undefined, activeBoundVertexProviderId);
  const savedLocalProvider = providers.find((p) => p.kind === 'pi_cli');

  const initOaiId = pickInitialOaiProfileId(oaiProviders, activeBoundOaiProviderId);
  const initOaiProf = initOaiId === '__new__' ? null : (oaiProviders.find((p) => p.id === initOaiId) ?? null);
  const slotModel = (slot: 'fast_extract' | 'deep_reasoning' | 'embedding', kind: 'gemini_api' | 'vertex_adc', fallback: string) =>
    modelStatus?.slots?.[slot]?.providerKind === kind && modelStatus.slots[slot]?.modelId ? modelStatus.slots[slot]!.modelId! : fallback;

  const [activeChannel, setActiveChannel] = useState<SetupChannelTab>(initialChannel ?? defaultChannel);
  const [googleMode, setGoogleMode] = useState<'gemini_api' | 'vertex_adc'>('gemini_api');
  const googleKeyInputRef = useRef<HTMLInputElement | null>(null);
  const openaiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const localUrlInputRef = useRef<HTMLInputElement | null>(null);
  const [pendingFocusTarget, setPendingFocusTarget] = useState<SetupFocusTarget>(focusTarget);

  useEffect(() => { if (initialChannel) setActiveChannel(initialChannel); }, [initialChannel]);
  useEffect(() => { if (focusTarget) setPendingFocusTarget(focusTarget); }, [focusTarget]);

  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [geminiChatModel, setGeminiChatModel] = useState(() => slotModel('fast_extract', 'gemini_api', savedGoogleProvider?.defaultModel || 'gemini-3.1-flash-lite'));
  const [geminiDeepModel, setGeminiDeepModel] = useState(() => slotModel('deep_reasoning', 'gemini_api', 'gemini-4-hydrogen'));
  const [geminiEmbedModel, setGeminiEmbedModel] = useState(() => slotModel('embedding', 'gemini_api', 'gemini-embedding-2'));

  const [vertexProject, setVertexProject] = useState(() => savedVertexProvider?.extraConfig?.project ?? '');
  const [vertexLocation, setVertexLocation] = useState(() => savedVertexProvider?.extraConfig?.location ?? 'us-central1');
  const [vertexCredentialsJson, setVertexCredentialsJson] = useState('');
  const [vertexChatModel, setVertexChatModel] = useState(() => slotModel('fast_extract', 'vertex_adc', savedVertexProvider?.defaultModel || 'gemini-3.1-flash-lite'));
  const [vertexDeepModel, setVertexDeepModel] = useState(() => slotModel('deep_reasoning', 'vertex_adc', 'gemini-4-hydrogen'));
  const [vertexEmbedModel, setVertexEmbedModel] = useState(() => slotModel('embedding', 'vertex_adc', 'gemini-embedding-2'));
  const googleFormTouchedRef = useRef(false);

  const [codexStatus, setCodexStatus] = useState<CodexCliStatus>(modelStatus?.codexCli ?? DEFAULT_CODEX_STATUS);
  const [checkingCodex, setCheckingCodex] = useState(false);
  const [codexModel, setCodexModel] = useState('default');
  const [codexBindFast, setCodexBindFast] = useState(true);
  const [codexBindDeep, setCodexBindDeep] = useState(true);

  const [agyStatus, setAgyStatus] = useState<AntigravityAcpStatus>(modelStatus?.antigravityAcp ?? DEFAULT_AGY_STATUS);
  const [checkingAgy, setCheckingAgy] = useState(false);
  const [agyModel, setAgyModel] = useState('gemini-4-hydrogen');
  const [agyBindFast, setAgyBindFast] = useState(true);
  const [agyBindDeep, setAgyBindDeep] = useState(true);

  const [selectedOaiProfileId, setSelectedOaiProfileId] = useState(initOaiId);
  const [oaiLabel, setOaiLabel] = useState(() => initOaiProf?.label || (isEn ? 'OpenAI-Compatible API' : 'OpenAI 兼容接口'));
  const [oaiBaseUrl, setOaiBaseUrl] = useState(() => initOaiProf?.baseUrl || 'https://api.openai.com/v1');
  const [oaiApiKey, setOaiApiKey] = useState('');
  const [oaiModel, setOaiModel] = useState(() => initOaiProf?.defaultModel || 'gpt-4o');
  const [oaiEmbedModel, setOaiEmbedModel] = useState(() => {
    const emb = modelStatus?.slots?.embedding;
    return initOaiProf && emb?.providerId === initOaiProf.id && emb.modelId ? emb.modelId : 'text-embedding-3-small';
  });
  const [oaiSlots, setOaiSlots] = useState<Record<TaskModelSlot, boolean>>(() => buildOaiSlotsForProfile(modelStatus, initOaiProf?.id));
  const oaiFormTouchedRef = useRef(false);

  const [slotDrafts, setSlotDrafts] = useState<Record<TaskModelSlot, SlotDraftEntry>>(() => buildInitialSlotDrafts(modelStatus));
  const normalizeHarnesses = (incoming?: ReadonlyArray<CliHarnessStatus>): CliHarnessStatus[] => {
    const byId = new Map((incoming ?? []).filter((h) => isSupportedSidekickCliId(h.id)).map((h) => [h.id, h]));
    return SIDEKICK_CLI_ORDER.map((id) => {
      const base = byId.get(id) ?? DEFAULT_CLI_HARNESSES.find((d) => d.id === id) ?? DEFAULT_CLI_HARNESSES[0]!;
      return { ...base, displayName: getCliHarnessDisplayName(id, locale), binaryName: id === 'pi' ? '' : base.binaryName };
    });
  };
  const [cliHarnesses, setCliHarnesses] = useState<ReadonlyArray<CliHarnessStatus>>(() => normalizeHarnesses(modelStatus?.cliHarnesses));
  const [activeCliHarnessId, setActiveCliHarnessId] = useState<CliHarnessId | null>(() => resolveSelectedCliHarnessId(modelStatus));
  const [parserStatus, setParserStatus] = useState<ParserServiceStatus | null>(modelStatus?.parserService ?? null);
  const [checkingRuntime, setCheckingRuntime] = useState(false);

  const [localBaseUrl, setLocalBaseUrl] = useState(() => savedLocalProvider?.baseUrl || modelStatus?.localDeploy?.baseUrl || DEFAULT_LOCAL_DEPLOY_BASE_URL);
  const [localApiKey, setLocalApiKey] = useState('');
  const [localTimeoutSec, setLocalTimeoutSec] = useState(() =>
    String(modelStatus?.localDeploy?.timeoutSec ?? savedLocalProvider?.timeoutSec ?? savedLocalProvider?.extraConfig?.timeoutSec ?? DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC),
  );
  const [localModel, setLocalModel] = useState(() => savedLocalProvider?.defaultModel || modelStatus?.localDeploy?.defaultModel || modelStatus?.localDeploy?.availableModels?.[0] || '');
  const [localTestResult, setLocalTestResult] = useState<{ res: TestProviderResponse; snapshotKey: string } | null>(null);
  const [localDetectedModels, setLocalDetectedModels] = useState<string[]>(() => modelStatus?.localDeploy?.availableModels ?? []);
  const localDraftDirtyRef = useRef(false);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const busyActionRef = useRef<string | null>(null);
  const updateBusyAction = (next: string | null) => { busyActionRef.current = next; setBusyAction(next); };
  const [testResult, setTestResult] = useState<{ channel: SetupChannelTab; res: TestProviderResponse; snapshotKey: string } | null>(null);
  const localTestReqIdRef = useRef(0);
  const channelTestReqIdRef = useRef(0);
  const currentLocalSnapshotRef = useRef('');
  const currentChannelSnapshotRef = useRef('');
  const statusFetchSeqRef = useRef(0);
  const refreshRunIdRef = useRef(0);
  const prevModelStatusRef = useRef(modelStatus);
  const latestModelStatusRef = useRef(modelStatus);

  const [savedDraftBannerTarget, setSavedDraftBannerTarget] = useState<'local' | 'google' | 'openai' | null>(null);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const [resetConfirmation, setResetConfirmation] = useState<string | null>(null);
  const [resetMenuOpen, setResetMenuOpen] = useState(false);
  const [confirmDeleteProviderId, setConfirmDeleteProviderId] = useState<string | null>(null);

  useEffect(() => {
    if (prevModelStatusRef.current !== modelStatus) {
      prevModelStatusRef.current = modelStatus;
      latestModelStatusRef.current = modelStatus;
      statusFetchSeqRef.current += 1;
    }
  }, [modelStatus]);

  useEffect(() => {
    if (!pendingFocusTarget) return;
    const focusFn = () => {
      const targetEl =
        pendingFocusTarget === 'google-key' && activeChannel === 'google' ? googleKeyInputRef.current
          : pendingFocusTarget === 'openai-key' && activeChannel === 'openai_compatible' ? openaiKeyInputRef.current
            : pendingFocusTarget === 'local-url' ? localUrlInputRef.current : null;
      if (targetEl) {
        targetEl.focus();
        targetEl.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
        setPendingFocusTarget(null);
      }
    };
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      const rafId = window.requestAnimationFrame(focusFn);
      return () => window.cancelAnimationFrame(rafId);
    }
    const timer = setTimeout(focusFn, 0);
    return () => clearTimeout(timer);
  }, [pendingFocusTarget, activeChannel, googleMode]);

  useEffect(() => {
    if (modelStatus?.codexCli) setCodexStatus(modelStatus.codexCli);
    if (modelStatus?.antigravityAcp) setAgyStatus(modelStatus.antigravityAcp);
    if (modelStatus?.cliHarnesses?.length) setCliHarnesses(normalizeHarnesses(modelStatus.cliHarnesses));
    if (modelStatus) setActiveCliHarnessId(resolveSelectedCliHarnessId(modelStatus));
    if (modelStatus?.parserService !== undefined) setParserStatus(modelStatus.parserService ?? null);

    if (!localDraftDirtyRef.current) {
      const nextLocal = (modelStatus?.providers ?? []).find((p) => p.kind === 'pi_cli');
      const nextBase = nextLocal?.baseUrl || modelStatus?.localDeploy?.baseUrl;
      if (nextBase) setLocalBaseUrl(nextBase);
      const nextTimeout = modelStatus?.localDeploy?.timeoutSec ?? nextLocal?.timeoutSec ?? nextLocal?.extraConfig?.timeoutSec;
      if (typeof nextTimeout === 'number' && Number.isFinite(nextTimeout)) setLocalTimeoutSec(String(nextTimeout));
      const nextModel = nextLocal?.defaultModel || modelStatus?.localDeploy?.defaultModel || modelStatus?.localDeploy?.availableModels?.[0];
      if (nextModel) setLocalModel(nextModel);
    }
    if (modelStatus?.localDeploy?.availableModels) setLocalDetectedModels(modelStatus.localDeploy.availableModels);

    const nextProviders = (modelStatus?.providers ?? []).filter((p) => (p.kind as string) !== 'gemini_cli');
    const nextOais = nextProviders.filter((p) => p.kind === 'openai_compatible');
    const nextActiveOaiId = resolveActiveBoundProviderId(modelStatus, 'openai_compatible');
    const missingOai = selectedOaiProfileId !== '__new__' && !nextOais.some((p) => p.id === selectedOaiProfileId);
    if (missingOai || (!oaiFormTouchedRef.current && selectedOaiProfileId === '__new__' && nextOais.length > 0)) {
      const nextId = pickInitialOaiProfileId(nextOais, nextActiveOaiId);
      setSelectedOaiProfileId(nextId);
      const nextProf = nextId === '__new__' ? null : (nextOais.find((p) => p.id === nextId) ?? null);
      if (nextProf) {
        setOaiLabel(nextProf.label);
        setOaiBaseUrl(nextProf.baseUrl || 'https://api.openai.com/v1');
        setOaiModel(nextProf.defaultModel || 'gpt-4o');
        setOaiSlots(buildOaiSlotsForProfile(modelStatus, nextProf.id));
      }
    }

    if (!googleFormTouchedRef.current) {
      const fast = modelStatus?.slots?.fast_extract;
      const deep = modelStatus?.slots?.deep_reasoning;
      if (fast?.providerKind === 'gemini_api' && fast.modelId) setGeminiChatModel(fast.modelId);
      if (deep?.providerKind === 'gemini_api' && deep.modelId) setGeminiDeepModel(deep.modelId);
      if (fast?.providerKind === 'vertex_adc' && fast.modelId) setVertexChatModel(fast.modelId);
      if (deep?.providerKind === 'vertex_adc' && deep.modelId) setVertexDeepModel(deep.modelId);
      const nextVertex = findMatchingSavedProvider(nextProviders, 'vertex_adc', undefined, resolveActiveBoundProviderId(modelStatus, 'vertex_adc'));
      if (nextVertex?.extraConfig?.project !== undefined) setVertexProject(nextVertex.extraConfig.project ?? '');
      if (nextVertex?.extraConfig?.location !== undefined) setVertexLocation(nextVertex.extraConfig.location ?? 'us-central1');
    }
    setSlotDrafts(buildInitialSlotDrafts(modelStatus));
  }, [modelStatus, locale, selectedOaiProfileId]);

  const rawCompliance = modelStatus?.complianceNotice ?? DEFAULT_COMPLIANCE_ZH;
  const compliance = isEn && /[\u4e00-\u9fff]/.test(rawCompliance.headline) ? DEFAULT_COMPLIANCE_EN : rawCompliance;
  const localDeployStatus = modelStatus?.localDeploy ?? null;
  const localSavedKeyOriginMatches = Boolean(savedLocalProvider?.hasApiKey && doesSavedOriginMatch(savedLocalProvider, localBaseUrl));
  const localHasApiKey = Boolean(
    localSavedKeyOriginMatches || (localDeployStatus?.hasApiKey && normalizeProviderOrigin(localDeployStatus.baseUrl) === normalizeProviderOrigin(localBaseUrl)),
  );
  const localHasAnySavedKey = Boolean(savedLocalProvider?.hasApiKey || localDeployStatus?.hasApiKey);
  const selectedOaiProfile = selectedOaiProfileId === '__new__' ? null : (oaiProviders.find((p) => p.id === selectedOaiProfileId) ?? null);
  const oaiSavedKeyOriginMatches = Boolean(selectedOaiProfile?.hasApiKey && doesSavedOriginMatch(selectedOaiProfile, oaiBaseUrl));

  const currentLocalSnapshotKey = buildModelTestSnapshotKey({
    profileId: savedLocalProvider?.id ?? null, kind: 'pi_cli', baseUrl: localBaseUrl, modelId: localModel,
    authMode: resolveAuthModeForRequest({ kind: 'pi_cli', draftApiKey: localApiKey, baseUrl: localBaseUrl, savedProvider: savedLocalProvider }),
    apiKeyDraft: localApiKey, hasSavedApiKey: localSavedKeyOriginMatches,
    savedCredentialVersion: savedLocalProvider?.credentialVersion ?? 0, timeoutSec: localTimeoutSec,
  });
  currentLocalSnapshotRef.current = currentLocalSnapshotKey;

  const currentGoogleSnapshotKey = googleMode === 'gemini_api'
    ? buildModelTestSnapshotKey({
        profileId: savedGoogleProvider?.id ?? null, kind: 'gemini_api', googleMode: 'gemini_api', baseUrl: '',
        modelId: geminiChatModel.trim() || 'gemini-3.1-flash-lite', deepModel: geminiDeepModel.trim() || 'gemini-4-hydrogen',
        embedModel: geminiEmbedModel.trim() || 'gemini-embedding-2',
        authMode: resolveAuthModeForRequest({ kind: 'gemini_api', draftApiKey: geminiApiKey, savedProvider: savedGoogleProvider, envKeyDetected: modelStatus?.envDetected?.geminiApiKey }),
        apiKeyDraft: geminiApiKey, hasSavedApiKey: Boolean(savedGoogleProvider?.hasApiKey),
        savedCredentialVersion: savedGoogleProvider?.credentialVersion ?? 0, envKeyDetected: Boolean(modelStatus?.envDetected?.geminiApiKey),
      })
    : buildModelTestSnapshotKey({
        profileId: savedVertexProvider?.id ?? null, kind: 'vertex_adc', googleMode: 'vertex_adc', baseUrl: '',
        modelId: vertexChatModel.trim() || 'gemini-3.1-flash-lite', deepModel: vertexDeepModel.trim() || 'gemini-4-hydrogen',
        embedModel: vertexEmbedModel.trim() || 'gemini-embedding-2',
        authMode: vertexCredentialsJson.trim() ? 'replace' : (savedVertexProvider?.extraConfig?.hasCredentialsJson || modelStatus?.envDetected?.vertexAdc ? 'saved' : 'anonymous'),
        savedCredentialVersion: savedVertexProvider?.credentialVersion ?? 0,
        vertexProject, vertexLocation: vertexLocation.trim() || 'us-central1', vertexCredentialsJson,
        hasSavedCredentialsJson: Boolean(savedVertexProvider?.extraConfig?.hasCredentialsJson),
        envKeyDetected: Boolean(modelStatus?.envDetected?.vertexAdc),
      });

  const currentOaiSnapshotKey = buildModelTestSnapshotKey({
    profileId: selectedOaiProfileId === '__new__' ? '__new__' : (selectedOaiProfile?.id ?? null),
    kind: 'openai_compatible', baseUrl: oaiBaseUrl, modelId: oaiModel, embedModel: oaiEmbedModel,
    authMode: resolveAuthModeForRequest({ kind: 'openai_compatible', draftApiKey: oaiApiKey, baseUrl: oaiBaseUrl, savedProvider: selectedOaiProfile }),
    apiKeyDraft: oaiApiKey, hasSavedApiKey: oaiSavedKeyOriginMatches, savedCredentialVersion: selectedOaiProfile?.credentialVersion ?? 0,
  });
  const existingAgyProvider = providers.find((p) => p.kind === 'antigravity_acp');
  const currentAgySnapshotKey = buildModelTestSnapshotKey({ profileId: existingAgyProvider?.id ?? null, kind: 'antigravity_acp', modelId: agyModel.trim() || 'gemini-4-hydrogen' });
  currentChannelSnapshotRef.current =
    activeChannel === 'google' ? currentGoogleSnapshotKey
      : activeChannel === 'openai_compatible' ? currentOaiSnapshotKey
        : activeChannel === 'antigravity_acp' ? currentAgySnapshotKey : currentLocalSnapshotKey;

  const channelTestPair = (ch: SetupChannelTab) =>
    testResult?.channel === ch ? { res: testResult.res, snapshotKey: testResult.snapshotKey } : null;

  const localVerified = evaluateProviderVerificationGate({
    kind: 'pi_cli', currentSnapshotKey: currentLocalSnapshotKey, testResult: localTestResult,
    savedProfile: savedLocalProvider ?? null, baseUrl: localBaseUrl, modelId: localModel,
    draftApiKey: localApiKey, timeoutSec: localTimeoutSec, envDetected: modelStatus?.envDetected,
  });
  const googleVerified = googleMode === 'gemini_api'
    ? evaluateProviderVerificationGate({
        kind: 'gemini_api', currentSnapshotKey: currentGoogleSnapshotKey, testResult: channelTestPair('google'),
        savedProfile: savedGoogleProvider, baseUrl: '', modelId: geminiChatModel, deepModel: geminiDeepModel,
        embedModel: geminiEmbedModel, draftApiKey: geminiApiKey, envDetected: modelStatus?.envDetected, modelStatusSlots: modelStatus?.slots,
      })
    : evaluateProviderVerificationGate({
        kind: 'vertex_adc', currentSnapshotKey: currentGoogleSnapshotKey, testResult: channelTestPair('google'),
        savedProfile: savedVertexProvider, modelId: vertexChatModel, deepModel: vertexDeepModel, embedModel: vertexEmbedModel,
        vertexProject, vertexLocation, vertexCredentialsJson, envDetected: modelStatus?.envDetected, modelStatusSlots: modelStatus?.slots,
      });
  const oaiVerified = evaluateProviderVerificationGate({
    kind: 'openai_compatible', currentSnapshotKey: currentOaiSnapshotKey, testResult: channelTestPair('openai_compatible'),
    savedProfile: selectedOaiProfile, createNew: selectedOaiProfileId === '__new__', baseUrl: oaiBaseUrl, modelId: oaiModel,
    ...(oaiSlots.embedding ? { embedModel: oaiEmbedModel } : {}), draftApiKey: oaiApiKey, envDetected: modelStatus?.envDetected, modelStatusSlots: modelStatus?.slots,
  });

  const parseTimeoutSec = () => {
    const num = Number(localTimeoutSec.trim());
    return Number.isFinite(num) ? Math.min(600, Math.max(5, Math.round(num))) : DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC;
  };
  const invalidateLocalTest = () => {
    localTestReqIdRef.current += 1;
    setLocalTestResult(null);
    if (busyActionRef.current === 'test-local-deploy') updateBusyAction(null);
  };
  const invalidateChannelTest = () => {
    channelTestReqIdRef.current += 1;
    setTestResult(null);
    if (busyActionRef.current === 'test-google' || busyActionRef.current === 'test-oai' || busyActionRef.current === 'test-agy') updateBusyAction(null);
  };

  const handleLocalBaseUrlChange = (nextUrl: string) => {
    localDraftDirtyRef.current = true;
    invalidateLocalTest();
    setLocalBaseUrl(nextUrl);
    setLocalApiKey('');
  };
  const handleOaiBaseUrlChange = (nextUrl: string) => {
    oaiFormTouchedRef.current = true;
    invalidateChannelTest();
    setOaiBaseUrl(nextUrl);
    setOaiApiKey('');
  };
  const handleSwitchChannel = (nextChannel: SetupChannelTab) => {
    invalidateChannelTest();
    setActiveChannel(nextChannel);
    setGeminiApiKey('');
    setOaiApiKey('');
    setFeedbackError(null);
    setFeedbackSuccess(null);
  };
  const handleSelectOaiProfile = (nextId: string) => {
    oaiFormTouchedRef.current = true;
    invalidateChannelTest();
    setOaiApiKey('');
    setFeedbackError(null);
    setFeedbackSuccess(null);
    if (savedDraftBannerTarget === 'openai') setSavedDraftBannerTarget(null);
    if (nextId === '__new__') {
      setSelectedOaiProfileId('__new__');
      setOaiLabel(isEn ? 'OpenAI-Compatible API' : 'OpenAI 兼容接口');
      setOaiBaseUrl('https://api.openai.com/v1');
      setOaiModel('gpt-4o');
      setOaiEmbedModel('text-embedding-3-small');
      setOaiSlots({ multimodal_ingest: false, fast_extract: true, deep_reasoning: true, embedding: false });
      return;
    }
    const chosen = oaiProviders.find((p) => p.id === nextId);
    if (!chosen) return;
    setSelectedOaiProfileId(chosen.id);
    setOaiLabel(chosen.label);
    setOaiBaseUrl(chosen.baseUrl || 'https://api.openai.com/v1');
    setOaiModel(chosen.defaultModel || 'gpt-4o');
    const emb = modelStatus?.slots?.embedding;
    setOaiEmbedModel(emb?.providerId === chosen.id && emb.modelId ? emb.modelId : 'text-embedding-3-small');
    setOaiSlots(buildOaiSlotsForProfile(modelStatus, chosen.id));
  };

  const runUpsert = async (req: UpsertProviderRequest, tag: string, isDraft = false): Promise<ModelOnboardingStatus | null> => {
    statusFetchSeqRef.current += 1;
    updateBusyAction(tag);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    setResetConfirmation(null);
    try {
      const next = await (onUpsertProvider ?? upsertModelProvider)(req);
      statusFetchSeqRef.current += 1;
      onStatusUpdated?.(next);
      setFeedbackSuccess(isDraft
        ? (isEn ? `Saved "${req.label}" as an unverified draft without changing active routing.` : `已将“${req.label}”保存为未验证草稿，现有生效路由保持不变。`)
        : (isEn ? `Saved "${req.label}" and updated model bindings across research stages.` : `已保存“${req.label}”并更新各研究环节模型绑定。`));
      return next;
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : isEn ? 'Failed to save model configuration.' : '保存模型配置失败。');
      return null;
    } finally {
      updateBusyAction(null);
    }
  };

  const runTest = async (channel: SetupChannelTab, req: TestProviderRequest, tag: string, snapshotKey: string) => {
    if (busyActionRef.current !== null) return;
    currentChannelSnapshotRef.current = snapshotKey;
    const reqId = ++channelTestReqIdRef.current;
    updateBusyAction(tag);
    setFeedbackError(null);
    setTestResult(null);
    const guard = () => shouldApplyAsyncTestResponse({
      requestId: reqId, latestRequestId: channelTestReqIdRef.current,
      requestSnapshotKey: snapshotKey, currentSnapshotKey: currentChannelSnapshotRef.current,
    });
    try {
      const res = await (onTestProvider ?? testModelProvider)(req);
      if (guard()) setTestResult({ channel, res, snapshotKey });
    } catch (err) {
      if (guard()) {
        setTestResult({
          channel, snapshotKey,
          res: { ok: false, latencyMs: 0, serviceReachable: false, inferenceVerified: false, message: err instanceof Error ? err.message : isEn ? 'Connection check failed.' : '连通性检测失败。' },
        });
      }
    } finally {
      if (reqId === channelTestReqIdRef.current && busyActionRef.current === tag) updateBusyAction(null);
    }
  };

  const handleTestLocalDeploy = async () => {
    if (busyActionRef.current !== null) return;
    const timeoutSec = parseTimeoutSec();
    const timeoutStr = String(timeoutSec);
    setLocalTimeoutSec(timeoutStr);
    const buildSnap = (modelId: string) => buildModelTestSnapshotKey({
      profileId: savedLocalProvider?.id ?? null, kind: 'pi_cli', baseUrl: localBaseUrl, modelId,
      authMode: resolveAuthModeForRequest({ kind: 'pi_cli', draftApiKey: localApiKey, baseUrl: localBaseUrl, savedProvider: savedLocalProvider }),
      apiKeyDraft: localApiKey, hasSavedApiKey: localSavedKeyOriginMatches,
      savedCredentialVersion: savedLocalProvider?.credentialVersion ?? 0, timeoutSec: timeoutStr,
    });
    const snapshotKey = buildSnap(localModel);
    currentLocalSnapshotRef.current = snapshotKey;
    const reqId = ++localTestReqIdRef.current;
    updateBusyAction('test-local-deploy');
    setFeedbackError(null);
    setFeedbackSuccess(null);
    setLocalTestResult(null);
    const guard = () => shouldApplyAsyncTestResponse({
      requestId: reqId, latestRequestId: localTestReqIdRef.current,
      requestSnapshotKey: snapshotKey, currentSnapshotKey: currentLocalSnapshotRef.current,
    });
    try {
      const res = await (onTestProvider ?? testModelProvider)(buildTestProviderPayload({
        kind: 'pi_cli', baseUrl: localBaseUrl.trim(), draftApiKey: localApiKey,
        modelId: localModel.trim() || undefined, timeoutSec, exactModelRequired: Boolean(localModel.trim()),
        savedProvider: savedLocalProvider,
      }));
      if (!guard()) return;
      let appliedKey = snapshotKey;
      if (res.ok && res.detectedModels?.length) {
        setLocalDetectedModels(res.detectedModels);
        if (!localModel.trim() && res.detectedModels[0]) {
          setLocalModel(res.detectedModels[0]);
          appliedKey = buildSnap(res.detectedModels[0]);
          currentLocalSnapshotRef.current = appliedKey;
        }
      }
      setLocalTestResult({ res, snapshotKey: appliedKey });
    } catch (err) {
      if (!guard()) return;
      setLocalTestResult({
        snapshotKey,
        res: { ok: false, latencyMs: 1, errorKind: 'network_unreachable', serviceReachable: false, inferenceVerified: false, message: err instanceof Error ? err.message : isEn ? 'Local deployment connectivity test failed.' : '本地部署连接测试失败。' },
      });
    } finally {
      if (reqId === localTestReqIdRef.current && busyActionRef.current === 'test-local-deploy') updateBusyAction(null);
    }
  };

  const handleSaveLocalDeploy = async (e?: React.FormEvent, asDraft = false) => {
    e?.preventDefault();
    if (!asDraft && !localVerified) {
      setFeedbackError(isEn ? 'Please pass a connection test for the current configuration before enabling, or save as an unverified draft.' : '请先对当前配置测试连通性通过后再启用，或保存为未验证草稿。');
      return;
    }
    const timeoutSec = parseTimeoutSec();
    setLocalTimeoutSec(String(timeoutSec));
    const cleanModel = localModel.trim() || localDetectedModels[0] || localDeployStatus?.defaultModel || 'default';
    const next = await runUpsert(buildSaveProviderPayload({
      id: savedLocalProvider?.id, kind: 'pi_cli', label: isEn ? 'Local Deploy' : '本地部署',
      baseUrl: localBaseUrl.trim() || DEFAULT_LOCAL_DEPLOY_BASE_URL, draftApiKey: localApiKey,
      defaultModel: cleanModel, timeoutSec, extraConfig: { timeoutSec }, enabled: !asDraft, saveAsDraft: asDraft,
      bindSlots: asDraft ? undefined : { fast_extract: cleanModel, deep_reasoning: cleanModel },
      savedProvider: savedLocalProvider,
    }), asDraft ? 'save-local-draft' : 'save-local-deploy', asDraft);
    if (next) {
      if (asDraft) setSavedDraftBannerTarget('local');
      else { localDraftDirtyRef.current = false; if (savedDraftBannerTarget === 'local') setSavedDraftBannerTarget(null); }
      setLocalApiKey('');
    }
  };

  const handleClearProviderCredential = async (providerId: string, clearTarget: 'local' | 'google' | 'openai') => {
    if (busyActionRef.current !== null) return;
    statusFetchSeqRef.current += 1;
    updateBusyAction(`clear-key-${providerId}`);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const next = await (onClearProviderCredential ?? clearModelProviderCredential)(providerId);
      statusFetchSeqRef.current += 1;
      onStatusUpdated?.(next);
      if (clearTarget === 'local') { invalidateLocalTest(); setLocalApiKey(''); }
      else { invalidateChannelTest(); if (clearTarget === 'google') setGeminiApiKey(''); else setOaiApiKey(''); }
      setFeedbackSuccess(isEn ? 'Saved API key cleared. Unsaved form edits were preserved.' : '已清空已保存的 API 密钥，表单内未保存的编辑内容已保留。');
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : isEn ? 'Failed to clear API key.' : '清空密钥失败。');
    } finally {
      updateBusyAction(null);
    }
  };

  const handleSwitchCliHarness = async (harnessId: CliHarnessId) => {
    if (busyActionRef.current !== null) return;
    statusFetchSeqRef.current += 1;
    updateBusyAction(`switch-cli-${harnessId}`);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    setResetConfirmation(null);
    try {
      const kind = HARNESS_TO_PROVIDER_KIND[harnessId];
      const existing = (modelStatus?.providers ?? []).find((p) => p.kind === kind);
      const timeoutSec = parseTimeoutSec();
      const chosenModel = existing?.defaultModel || (
        harnessId === 'pi' ? (localModel.trim() || localDetectedModels[0] || localDeployStatus?.defaultModel || 'default')
          : harnessId === 'agy' ? (agyModel.trim() || 'gemini-4-hydrogen') : 'default'
      );
      const displayName = getCliHarnessDisplayName(harnessId, locale);
      const next = await (onUpsertProvider ?? upsertModelProvider)({
        ...(existing?.id ? { id: existing.id } : {}), kind, label: displayName,
        ...(harnessId === 'pi' ? { baseUrl: localBaseUrl.trim() || existing?.baseUrl || DEFAULT_LOCAL_DEPLOY_BASE_URL, timeoutSec, extraConfig: { timeoutSec } } : {}),
        defaultModel: chosenModel, enabled: true, bindSlots: { fast_extract: chosenModel, deep_reasoning: chosenModel },
      });
      statusFetchSeqRef.current += 1;
      setActiveCliHarnessId(harnessId);
      if (next) onStatusUpdated?.(next);
      setFeedbackSuccess(isEn ? `Switched active engine to ${displayName}.` : `已将默认引擎切换为 ${displayName}。`);
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : isEn ? 'Failed to switch active engine.' : '切换默认引擎失败。');
    } finally {
      updateBusyAction(null);
    }
  };

  const handleConfirmReset = async (mode: ModelResetMode) => {
    if (busyActionRef.current !== null) return;
    statusFetchSeqRef.current += 1;
    updateBusyAction(`reset-${mode}`);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    setResetConfirmation(null);
    try {
      const res = await (onResetConfig ?? resetModelConfig)({ mode });
      setResetMenuOpen(false);
      invalidateLocalTest();
      invalidateChannelTest();
      setSavedDraftBannerTarget(null);
      setGeminiApiKey('');
      setOaiApiKey('');
      setLocalApiKey('');
      setVertexCredentialsJson('');
      if (mode === 'full_local_reset') {
        localDraftDirtyRef.current = false;
        googleFormTouchedRef.current = false;
        oaiFormTouchedRef.current = false;
        setLocalBaseUrl(DEFAULT_LOCAL_DEPLOY_BASE_URL);
        setLocalTimeoutSec(String(DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC));
        setLocalModel('');
        setSelectedOaiProfileId('__new__');
      }
      statusFetchSeqRef.current += 1;
      onStatusUpdated?.(res);
      setResetConfirmation(mode === 'routing_only'
        ? (isEn ? 'Routing reset: manual stage bindings cleared and restored to automatic selection (saved endpoints and keys kept).' : '已仅恢复自动选路：手动研究环节绑定已清空，已保存的服务与密钥保留。')
        : (isEn ? 'Full local reset complete: local saved configurations, keys, and routing bindings cleared.' : '已清空本地配置与密钥：所有本地保存的服务、密钥与绑定已清除。'));
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : isEn ? 'Failed to reset model configuration.' : '重置模型配置失败。');
    } finally {
      updateBusyAction(null);
    }
  };

  const handleConfirmDeleteProvider = async (providerId: string) => {
    if (busyActionRef.current !== null) return;
    statusFetchSeqRef.current += 1;
    updateBusyAction(`delete-${providerId}`);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const res = await (onDeleteProvider ?? deleteModelProvider)(providerId);
      setConfirmDeleteProviderId(null);
      statusFetchSeqRef.current += 1;
      onStatusUpdated?.(res);
      const affected = (res.affectedSlots ?? []).map((s) => (isEn ? SLOT_META[s].enTitle : SLOT_META[s].zhTitle)).join('、');
      setFeedbackSuccess(affected
        ? (isEn ? `Deleted provider. Reset stages: ${affected}.` : `已删除该服务配置，以下环节已自动回退：${affected}。`)
        : (isEn ? 'Deleted provider configuration.' : '已删除该服务配置。'));
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : isEn ? 'Failed to delete provider.' : '删除服务配置失败。');
    } finally {
      updateBusyAction(null);
    }
  };

  const handleCheckCli = async (which: 'codex' | 'agy') => {
    const setBusy = which === 'codex' ? setCheckingCodex : setCheckingAgy;
    setBusy(true);
    setFeedbackError(null);
    try {
      if (which === 'codex') setCodexStatus(await (onCheckCodexStatus ?? getCodexStatus)());
      else setAgyStatus(await (onCheckAntigravityStatus ?? getAntigravityAcpStatus)());
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : isEn
        ? `Unable to inspect local ${which === 'codex' ? 'Codex CLI' : 'Antigravity CLI ACP'} status.`
        : `无法检测本机 ${which === 'codex' ? 'Codex CLI' : 'Antigravity CLI ACP'} 状态。`);
    } finally {
      setBusy(false);
    }
  };

  const handleRefreshLocalRuntime = async () => {
    const reqSeq = ++statusFetchSeqRef.current;
    const runId = ++refreshRunIdRef.current;
    setCheckingRuntime(true);
    setFeedbackError(null);
    try {
      const [statusRes, cliRes, parserRes] = await Promise.allSettled([
        (onRefreshModelStatus ?? getModelStatus)({ refresh: true }),
        onCheckCliHarnessesStatus ? onCheckCliHarnessesStatus() : Promise.resolve(null),
        (onCheckParserServiceStatus ?? getParserServiceStatus)(),
      ]);
      if (reqSeq !== statusFetchSeqRef.current) return;
      const errs: string[] = [];
      let refreshedParserService: ModelOnboardingStatus['parserService'] | undefined;
      if (statusRes.status === 'fulfilled' && statusRes.value) {
        const nextStatus = statusRes.value;
        if (isStaleRefreshedStatusResponse(nextStatus, latestModelStatusRef.current)) return;
        refreshedParserService = nextStatus.parserService;
        onStatusUpdated?.(nextStatus);
        if (nextStatus.cliHarnesses?.length) setCliHarnesses(normalizeHarnesses(nextStatus.cliHarnesses));
        setActiveCliHarnessId(resolveSelectedCliHarnessId(nextStatus));
        if (nextStatus.parserService) setParserStatus(nextStatus.parserService);
        const diag = nextStatus.probeDiagnostics;
        if (diag?.localDeployError) errs.push(diag.localDeployError);
        if (diag?.parserProbeError) errs.push(diag.parserProbeError);
        if (diag?.cliProbeErrors) errs.push(...Object.values(diag.cliProbeErrors).filter((m): m is string => Boolean(m)));
      } else if (statusRes.status === 'rejected') {
        errs.push(statusRes.reason instanceof Error ? statusRes.reason.message : isEn ? 'Model status refresh failed.' : '模型状态刷新失败。');
      }
      if (cliRes.status === 'fulfilled' && cliRes.value) {
        if (cliRes.value.harnesses.length > 0) setCliHarnesses(normalizeHarnesses(cliRes.value.harnesses));
        setActiveCliHarnessId(cliRes.value.activeHarnessId && isSupportedSidekickCliId(cliRes.value.activeHarnessId) ? cliRes.value.activeHarnessId : null);
      } else if (cliRes.status === 'rejected') {
        errs.push(cliRes.reason instanceof Error ? cliRes.reason.message : isEn ? 'CLI harness check failed.' : 'CLI 检测失败。');
      }
      if (parserRes.status === 'fulfilled' && parserRes.value) {
        if (!refreshedParserService) setParserStatus(parserRes.value);
        if (parserRes.value.probeError) errs.push(parserRes.value.probeError);
      } else if (parserRes.status === 'rejected') {
        errs.push(parserRes.reason instanceof Error ? parserRes.reason.message : isEn ? 'Parser service check failed.' : '解析服务检测失败。');
      }
      if (errs.length > 0) setFeedbackError(errs.join(' · '));
    } finally {
      if (runId === refreshRunIdRef.current) setCheckingRuntime(false);
    }
  };

  const handleSaveSlotBindings = async () => {
    statusFetchSeqRef.current += 1;
    updateBusyAction('save-bindings');
    setFeedbackError(null);
    setFeedbackSuccess(null);
    try {
      const next = await (onUpdateBindings ?? updateModelBindings)(buildUpdateBindingsPayload(slotDrafts));
      statusFetchSeqRef.current += 1;
      onStatusUpdated?.(next);
      setFeedbackSuccess(isEn ? 'Updated model bindings across all research stages.' : '已更新全部研究环节的模型绑定。');
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : isEn ? 'Failed to update research stage bindings.' : '更新研究环节绑定失败。');
    } finally {
      updateBusyAction(null);
    }
  };

  const handleTestGoogle = () => {
    if (googleMode === 'gemini_api') {
      void runTest('google', buildTestProviderPayload({
        kind: 'gemini_api', draftApiKey: geminiApiKey, modelId: geminiChatModel.trim() || 'gemini-3.1-flash-lite',
        exactModelRequired: true, savedProvider: savedGoogleProvider, envKeyDetected: modelStatus?.envDetected?.geminiApiKey,
      }), 'test-google', currentGoogleSnapshotKey);
      return;
    }
    const validation = validateVertexCredentialsJson(vertexCredentialsJson);
    if (!validation.valid) {
      channelTestReqIdRef.current += 1;
      setTestResult({
        channel: 'google', snapshotKey: currentGoogleSnapshotKey,
        res: { ok: false, latencyMs: 0, errorKind: 'invalid_credentials_json', serviceReachable: false, inferenceVerified: false, message: isEn ? validation.errorEn! : validation.errorZh! },
      });
      return;
    }
    void runTest('google', buildTestProviderPayload({
      kind: 'vertex_adc', modelId: vertexChatModel.trim() || 'gemini-3.1-flash-lite', exactModelRequired: true,
      extraConfig: { project: vertexProject.trim() || undefined, location: vertexLocation.trim() || 'us-central1', credentialsJson: vertexCredentialsJson.trim() || undefined },
      savedProvider: savedVertexProvider,
    }), 'test-google', currentGoogleSnapshotKey);
  };

  const handleSaveGoogle = async (e?: React.FormEvent, asDraft = false) => {
    e?.preventDefault();
    if (!asDraft && !googleVerified) {
      setFeedbackError(isEn ? 'Please pass a Gemini connection test for the current configuration before enabling, or save as an unverified draft.' : '请先对当前配置测试连通性通过后再启用，或保存为未验证草稿。');
      return;
    }
    const isGem = googleMode === 'gemini_api';
    if (!isGem && !asDraft) {
      const v = validateVertexCredentialsJson(vertexCredentialsJson);
      if (!v.valid) { setFeedbackError(isEn ? v.errorEn! : v.errorZh!); return; }
    }
    const chatM = (isGem ? geminiChatModel : vertexChatModel).trim() || 'gemini-3.1-flash-lite';
    const deepM = (isGem ? geminiDeepModel : vertexDeepModel).trim() || 'gemini-4-hydrogen';
    const embM = (isGem ? geminiEmbedModel : vertexEmbedModel).trim() || 'gemini-embedding-2';
    const next = await runUpsert(buildSaveProviderPayload({
      id: isGem ? savedGoogleProvider?.id : savedVertexProvider?.id,
      kind: isGem ? 'gemini_api' : 'vertex_adc',
      label: isGem ? 'Google AI Studio (Gemini API)' : 'Google Cloud Vertex AI (ADC)',
      draftApiKey: isGem ? geminiApiKey : undefined,
      defaultModel: chatM,
      extraConfig: isGem ? undefined : { project: vertexProject.trim() || undefined, location: vertexLocation.trim() || 'us-central1', credentialsJson: vertexCredentialsJson.trim() || undefined },
      enabled: !asDraft, saveAsDraft: asDraft,
      bindSlots: asDraft ? undefined : { multimodal_ingest: chatM, fast_extract: chatM, deep_reasoning: deepM, embedding: embM },
      savedProvider: isGem ? savedGoogleProvider : savedVertexProvider,
      envKeyDetected: isGem ? modelStatus?.envDetected?.geminiApiKey : undefined,
    }), isGem ? 'save-google' : 'save-vertex', asDraft);
    if (next) {
      if (isGem) setGeminiApiKey('');
      else if (!asDraft) setVertexCredentialsJson('');
      if (asDraft) setSavedDraftBannerTarget('google');
      else if (savedDraftBannerTarget === 'google') setSavedDraftBannerTarget(null);
    }
  };

  const handleSaveCliProvider = (e: React.FormEvent, which: 'codex' | 'agy') => {
    e.preventDefault();
    const isCodex = which === 'codex';
    const cleanModel = (isCodex ? codexModel : agyModel).trim() || (isCodex ? 'default' : 'gemini-4-hydrogen');
    const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
    if (isCodex ? codexBindFast : agyBindFast) bindSlots.fast_extract = cleanModel;
    if (isCodex ? codexBindDeep : agyBindDeep) bindSlots.deep_reasoning = cleanModel;
    const kind = isCodex ? 'codex_cli' : 'antigravity_acp';
    const existing = (modelStatus?.providers ?? []).find((p) => p.kind === kind);
    void runUpsert({
      ...(existing?.id ? { id: existing.id } : {}), kind,
      label: isCodex ? 'Local OpenAI Codex CLI' : 'Local Antigravity CLI (ACP)',
      defaultModel: cleanModel, enabled: true, bindSlots,
    }, isCodex ? 'save-codex' : 'save-agy');
  };

  const handleSaveOpenAi = async (e?: React.FormEvent, asDraft = false) => {
    e?.preventDefault();
    if (!asDraft && !oaiVerified) {
      setFeedbackError(isEn ? 'Please pass a connection test for the current configuration before binding, or save as an unverified draft.' : '请先对当前配置测试连通性通过后再保存并绑定，或保存为未验证草稿。');
      return;
    }
    const chatModel = oaiModel.trim() || 'gpt-4o';
    const embedModel = oaiEmbedModel.trim() || 'text-embedding-3-small';
    const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
    for (const s of ALL_TASK_MODEL_SLOTS) if (oaiSlots[s]) bindSlots[s] = s === 'embedding' ? embedModel : chatModel;
    const creatingNew = selectedOaiProfileId === '__new__';
    const prevIds = new Set(oaiProviders.map((p) => p.id));
    const next = await runUpsert(buildSaveProviderPayload({
      id: creatingNew ? undefined : selectedOaiProfile?.id, kind: 'openai_compatible',
      label: oaiLabel.trim() || 'OpenAI-Compatible API', baseUrl: oaiBaseUrl.trim() || 'https://api.openai.com/v1',
      draftApiKey: oaiApiKey, defaultModel: chatModel, enabled: !asDraft, saveAsDraft: asDraft, createNew: creatingNew,
      bindSlots: asDraft ? undefined : bindSlots, savedProvider: creatingNew ? null : selectedOaiProfile,
    }), asDraft ? 'save-oai-draft' : 'save-oai', asDraft);
    if (next) {
      setOaiApiKey('');
      if (asDraft) setSavedDraftBannerTarget('openai');
      else if (savedDraftBannerTarget === 'openai') setSavedDraftBannerTarget(null);
      if (creatingNew) {
        const created = (next.providers ?? []).find((p) => p.kind === 'openai_compatible' && !prevIds.has(p.id));
        if (created) setSelectedOaiProfileId(created.id);
      }
    }
  };

  const activeEngine: ActiveConversationEngineDTO | null =
    modelStatus?.activeConversationEngine ??
    (() => {
      const slot = modelStatus?.slots?.deep_reasoning?.configured ? modelStatus.slots.deep_reasoning : modelStatus?.slots?.fast_extract?.configured ? modelStatus.slots.fast_extract : null;
      if (!slot) return null;
      const prof = (modelStatus?.providers ?? []).find((p) => p.id === slot.providerId);
      return {
        configured: Boolean(modelStatus?.configured),
        sourceSlot: (slot.slot === 'deep_reasoning' || slot.slot === 'fast_extract' ? slot.slot : null) as 'deep_reasoning' | 'fast_extract' | null,
        providerId: slot.providerId, providerKind: slot.providerKind,
        serviceLabel: slot.providerLabel ?? prof?.label ?? (isEn ? 'AI Engine' : 'AI 引擎'),
        modelId: slot.modelId, lastVerifiedAt: prof?.lastTestedAt ?? null, lastTestOk: prof?.lastTestOk ?? null,
      };
    })();
  const activeEngineLabel = activeEngine?.configured
    ? `${activeEngine.serviceLabel}${activeEngine.modelId ? ` · ${activeEngine.modelId}` : ''}`
    : (isEn ? 'existing active configuration' : '当前已生效配置');
  const embeddingDisplayText = modelStatus?.embeddingStatus?.mode === 'external'
    ? `${modelStatus.embeddingStatus.providerLabel} · ${modelStatus.embeddingStatus.modelId}`
    : (isEn ? 'Auto · Offline Keyword Similarity' : '自动 · 离线关键词相似度');

  const clearKeyButton = (providerId: string, target: 'local' | 'google' | 'openai', testId: string, badgeEl?: React.ReactNode) => (
    <div className="inline-flex items-center gap-1.5 shrink-0">
      {badgeEl ?? <span className="text-[10px] text-[var(--success-text)] font-medium whitespace-nowrap">{isEn ? 'Saved' : '已安全保存'}</span>}
      <button
        type="button"
        data-testid={testId}
        disabled={busyAction !== null}
        onClick={() => void handleClearProviderCredential(providerId, target)}
        className="text-[10px] text-[var(--danger-text)] hover:underline cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed whitespace-nowrap"
      >
        {isEn ? 'Clear' : '清空密钥'}
      </button>
    </div>
  );

  const renderParserSection = () => {
    const activeAcc = parserStatus?.activeAccelerator;
    const isHealthyAcc = Boolean(parserStatus?.healthy && ['pp_structure_v3_docker', 'pp_structure_v3_gpu', 'pp_structure_v3_remote', 'local_vlm_openai', 'host_cli_vision'].includes(parserStatus.mode));
    const activeLabel =
      isHealthyAcc && (activeAcc === 'pp_structure_gpu' || parserStatus?.mode === 'pp_structure_v3_gpu' || (parserStatus?.mode === 'pp_structure_v3_docker' && parserStatus?.device === 'gpu')) ? 'PP-StructureV3 GPU'
        : isHealthyAcc && (activeAcc === 'pp_structure_remote' || parserStatus?.mode === 'pp_structure_v3_remote') ? 'PP-StructureV3 Remote'
          : isHealthyAcc && (activeAcc === 'local_vlm' || parserStatus?.mode === 'local_vlm_openai') ? (isEn ? 'Local VLM' : '本机视觉模型')
            : isHealthyAcc && (activeAcc === 'host_cli_vision' || parserStatus?.mode === 'host_cli_vision') ? (isEn ? 'Host CLI Vision' : '本机助手视觉')
              : parserStatus?.mode === 'pp_structure_v3_docker' && parserStatus.healthy ? 'PP-StructureV3 Docker'
                : (isEn ? 'Built-in Local' : '内置本地解析');
    const hwParts = [
      parserStatus?.gpuName || (parserStatus?.device === 'gpu' ? 'GPU' : ''),
      isHealthyAcc && parserStatus?.recommendedBatchSize
        ? `batch ${parserStatus.recommendedBatchSize}${parserStatus.maxConcurrency && parserStatus.maxConcurrency > 1 ? `×${parserStatus.maxConcurrency}` : ''}`
        : '',
    ].filter(Boolean);
    const ch = parserStatus?.channels;
    const channelItems = ch ? [
      ch.ppStructure && { id: 'pp-structure', ok: ch.ppStructure.healthy, warn: ch.ppStructure.reachable, title: ch.ppStructure.statusText, label: ch.ppStructure.isRemote ? 'PP-Structure Remote' : ch.ppStructure.device === 'gpu' ? 'PP-Structure GPU' : 'PP-Structure Docker' },
      ch.localVlm && { id: 'local-vlm', ok: ch.localVlm.healthy, warn: ch.localVlm.configured, title: ch.localVlm.statusText, label: ch.localVlm.healthy && ch.localVlm.model ? `Local VLM (${ch.localVlm.model})` : 'Local VLM' },
      ch.hostCliVision && { id: 'host-cli-vision', ok: ch.hostCliVision.ready, warn: false, title: ch.hostCliVision.statusText, label: ch.hostCliVision.ready && ch.hostCliVision.selectedHarness ? `CLI Vision (${getCliHarnessCompactLabel(ch.hostCliVision.selectedHarness, locale)})` : 'CLI Vision' },
      ch.builtin && { id: 'builtin', ok: false, warn: false, alwaysGreenDot: true, title: ch.builtin.statusText, label: isEn ? 'Built-in Fallback' : '内置保底' },
    ].filter(Boolean) as Array<{ id: string; ok: boolean; warn: boolean; alwaysGreenDot?: boolean; title?: string; label: string }> : [];

    return (
      <>
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <div data-testid="local-parser-status-badge" className="inline-flex flex-wrap items-center gap-1.5 px-2.5 py-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] text-[11px]">
            <FileText className="w-3 h-3 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
            <span className="font-medium text-[var(--ink)]">{isEn ? 'Local Document Parser:' : '本地文档解析：'}</span>
            <span className={`font-semibold ${isHealthyAcc ? 'text-[var(--success-text)]' : 'text-[var(--ink-body)]'}`}>{activeLabel}</span>
            {hwParts.length > 0 && <span data-testid="local-parser-hardware-pill" className="text-[10px] text-[var(--ink-secondary)] tabular-nums">({hwParts.join(' · ')})</span>}
          </div>
          <div data-testid="local-embedding-fallback-badge" className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] text-[11px]">
            <Cpu className="w-3 h-3 text-[var(--success-text)] shrink-0" aria-hidden="true" />
            <span className="font-medium text-[var(--ink)]">{isEn ? 'Local Semantic Search' : '本地语义向量检索'}</span>
            <span className="text-[10.5px] text-[var(--ink-secondary)]">
              {modelStatus?.localEmbeddingFallback?.enabled !== false ? (isEn ? 'Built-in · Works offline' : '内置免配置 · 离线可用') : (isEn ? 'Disabled' : '已停用')}
            </span>
          </div>
        </div>
        {parserStatus?.probeError && <p className="text-[10.5px] text-[var(--danger-text)]">{parserStatus.probeError}</p>}
        {channelItems.length > 0 && (
          <div data-testid="parser-acceleration-channels" className="flex flex-wrap items-center gap-1.5 pt-1 text-[10.5px]">
            <span className="text-[var(--ink-secondary)] font-medium">{isEn ? 'Acceleration Channels:' : '加速通道：'}</span>
            {channelItems.map((item) => (
              <span key={item.id} data-testid={`parser-channel-${item.id}`} title={item.title} className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] ${item.ok ? CLS_BADGE_OK : CLS_BADGE_NEUTRAL}`}>
                <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full ${item.ok || item.alwaysGreenDot ? 'bg-[var(--success)]' : item.warn ? 'bg-[var(--tension)]' : 'bg-[var(--ink-faint)]'}`} />
                <span>{item.label}</span>
              </span>
            ))}
          </div>
        )}
      </>
    );
  };

  const renderCliPanel = (which: 'codex' | 'agy') => {
    const isCodex = which === 'codex';
    const channel: SetupChannelTab = isCodex ? 'codex_cli' : 'antigravity_acp';
    const status = isCodex ? codexStatus : agyStatus;
    const checking = isCodex ? checkingCodex : checkingAgy;
    const bindFast = isCodex ? codexBindFast : agyBindFast;
    const bindDeep = isCodex ? codexBindDeep : agyBindDeep;
    const modelVal = isCodex ? codexModel : agyModel;
    const ready = isCodex ? codexStatus.loggedIn : (agyStatus.loggedIn && agyStatus.acpSupported);
    const pill = isCodex
      ? codexStatus.loggedIn ? (isEn ? `Signed in (${codexStatus.authMode})` : `已登录（${codexStatus.authMode}）`)
        : codexStatus.installed ? (isEn ? 'Not signed in' : '未登录') : (isEn ? 'CLI not detected' : '未检测到 CLI')
      : agyStatus.loggedIn && agyStatus.acpSupported ? (isEn ? 'ACP Ready' : 'ACP 已就绪')
        : agyStatus.acpSupported ? (isEn ? 'ACP Installed · Verify Login' : '已安装 ACP · 待验证登录')
          : agyStatus.installed ? (isEn ? 'Upgrade `agy` for ACP' : '请升级 `agy` 以支持 ACP') : (isEn ? 'CLI not detected' : '未检测到 CLI');

    return (
      <form
        onSubmit={(e) => handleSaveCliProvider(e, which)}
        data-testid={isCodex ? 'channel-panel-codex' : 'channel-panel-antigravity_acp'}
        aria-hidden={activeChannel !== channel}
        className={activeChannel === channel ? 'space-y-3' : 'hidden'}
      >
        <div className={CLS_RAIL_PANEL}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Terminal className="w-4 h-4 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
              <span className="text-[12px] font-semibold text-[var(--ink)]">
                {isCodex
                  ? (isEn ? 'Local Official Codex CLI Session (`codex login`)' : '本机官方 Codex CLI 会话（`codex login`）')
                  : (isEn ? 'Local Official Antigravity CLI ACP (`agy acp` + MCP)' : '本机官方 Antigravity CLI ACP（`agy acp` + MCP）')}
              </span>
              <span className={`px-2 py-0.5 rounded-[5px] text-[10.5px] font-semibold ${ready ? CLS_BADGE_OK : 'bg-[var(--subtle)] text-[var(--ink-secondary)]'}`}>{pill}</span>
            </div>
            <button type="button" data-testid={`check-${which}-status-btn`} disabled={checking} onClick={() => void handleCheckCli(which)} className={CLS_BTN_ACCENT_OUTLINE}>
              <RefreshCw className={`w-3 h-3 ${checking ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span>{isCodex ? (isEn ? 'Check Local Codex Login' : '检测本机 Codex 登录') : (isEn ? 'Check Local ACP' : '检测本机 ACP')}</span>
            </button>
          </div>
          <p className="text-[11.5px] text-[var(--ink-body)]">
            {isEn && /[\u4e00-\u9fff]/.test(status.statusText)
              ? (isCodex ? 'Click "Check Local Codex Login" to inspect `codex login status`.' : 'Click "Check Local ACP" to inspect local `agy acp` session status.')
              : status.statusText}
            {!isCodex && agyStatus.versionText ? ` (${agyStatus.versionText})` : ''}
          </p>
          {!isCodex && (
            <p className="text-[11px] text-[var(--ink-secondary)] leading-relaxed">
              {isEn
                ? <>Invokes FieldNotes skills through native <code>agy acp</code> and loopback MCP without reading or wrapping raw OAuth tokens.</>
                : <>通过官方原生 <code>agy acp</code> 协议与本地回环 MCP 桥接调用 FieldNotes 技能，不读取也不封装任何原始 OAuth 凭据。</>}
            </p>
          )}
          {status.loginHint && (
            <p className="text-[11px] text-[var(--ink-secondary)]">
              {isEn && /[\u4e00-\u9fff]/.test(status.loginHint)
                ? (isCodex ? 'Run `codex login` in terminal to sign in with ChatGPT Plus/Pro.' : 'Run `agy acp --login` in terminal or sign in to local Antigravity CLI.')
                : status.loginHint}
            </p>
          )}
        </div>

        <div className="space-y-1.5 text-[11.5px]">
          <span className="block font-semibold text-[var(--ink)]">{isEn ? 'Eligible Research Stages:' : '适用研究环节：'}</span>
          <SlotCheckboxRow
            id={`fn-${which}-slot-fast`} slot="fast_extract" checked={bindFast}
            title={isEn ? SLOT_META.fast_extract.enTitle : SLOT_META.fast_extract.zhTitle}
            description={isCodex
              ? (isEn ? '— Eligible for text scope filtering, entity extraction & graph curation.' : '— 适用于文本范围筛选、基础实体抽取与图谱整理。')
              : (isEn ? '— Eligible for MCP scope filtering, entity extraction & graph curation.' : '— 适用于经 MCP 执行自主范围筛选、实体抽取与图谱整理。')}
            onChange={(v) => (isCodex ? setCodexBindFast(v) : setAgyBindFast(v))}
          />
          <SlotCheckboxRow
            id={`fn-${which}-slot-deep`} slot="deep_reasoning" checked={bindDeep}
            title={isEn ? SLOT_META.deep_reasoning.enTitle : SLOT_META.deep_reasoning.zhTitle}
            description={isCodex
              ? (isEn ? '— Eligible for Stage 02 3-lens ontology induction, tensions & synthesis.' : '— 适用于阶段 02 三视角本体归纳、张力识别与证据综合。')
              : (isEn ? '— Primary ACP agent across Stage 01–03 research tasks & MCP skill orchestration.' : '— 作为跨三阶段研究任务与 MCP 技能编排的主力 ACP 智能体。')}
            onChange={(v) => (isCodex ? setCodexBindDeep(v) : setAgyBindDeep(v))}
          />
          <SlotCheckboxRow
            id={`fn-${which}-slot-multimodal`} slot="multimodal_ingest" checked={false} disabled
            testId={`${which}-disabled-multimodal_ingest`}
            title={`${isEn ? SLOT_META.multimodal_ingest.enTitle : SLOT_META.multimodal_ingest.zhTitle} — ${isEn ? 'Unavailable' : '不可用'}`}
            description={isCodex
              ? (isEn ? '(Codex CLI is text-only; bind Gemini or an OpenAI-compatible vision/audio model for Stage 01 extraction)' : '（Codex CLI 仅支持文本推理，阶段 01 多模态提取请绑定 Gemini 或 OpenAI 兼容视觉/音频模型）')
              : (isEn ? '(Bind Gemini or an OpenAI-compatible vision/audio model for Stage 01 multimodal extraction)' : '（阶段 01 原始多模态提取请绑定 Gemini 或 OpenAI 兼容视觉/音频模型）')}
          />
          <SlotCheckboxRow
            id={`fn-${which}-slot-embedding`} slot="embedding" checked={false} disabled
            testId={`${which}-disabled-embedding`}
            title={`${isEn ? SLOT_META.embedding.enTitle : SLOT_META.embedding.zhTitle} — ${isEn ? 'Unavailable' : '不可用'}`}
            description={isCodex
              ? (isEn ? '(Codex CLI does not expose a 768d vector embedding endpoint)' : '（Codex CLI 不提供 768d 向量嵌入接口）')
              : (isEn ? '(ACP CLI does not expose a 768d vector embedding endpoint)' : '（ACP CLI 不提供 768d 向量嵌入接口）')}
          />
        </div>

        <div className="flex flex-wrap items-end justify-between gap-2.5">
          <div className="flex-1 min-w-[180px]">
            <label htmlFor={`fn-${which}-model`} className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1">
              {isCodex ? (isEn ? 'Codex Model ID' : 'Codex 模型 ID') : (isEn ? 'Antigravity Model ID' : 'Antigravity 模型标识')}
            </label>
            <input
              id={`fn-${which}-model`} type="text" value={modelVal}
              onChange={(e) => { if (!isCodex) invalidateChannelTest(); (isCodex ? setCodexModel : setAgyModel)(e.target.value); }}
              placeholder={isCodex ? 'gpt-5-codex' : 'gemini-4-hydrogen'}
              className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!isCodex && (
              <button
                type="button" data-testid="test-agy-provider-btn" disabled={busyAction !== null}
                onClick={() => void runTest('antigravity_acp', { kind: 'antigravity_acp', modelId: agyModel.trim() || 'gemini-4-hydrogen', exactModelRequired: true }, 'test-agy', currentAgySnapshotKey)}
                className={CLS_BTN_SECONDARY}
              >
                {busyAction === 'test-agy' && <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />}
                <span>{isEn ? 'Test ACP Handshake' : '测试 ACP 握手'}</span>
              </button>
            )}
            <SaveActionButton
              testId={`save-${which}-provider-btn`} variant="secondary"
              disabled={busyAction !== null || (!bindFast && !bindDeep)}
              loading={busyAction === `save-${which}`}
              label={isCodex
                ? (isEn ? 'Bind Codex CLI to Text Research Stages' : '绑定 Codex CLI 到文本研究环节')
                : (isEn ? 'Bind Antigravity ACP' : '绑定 Antigravity ACP')}
            />
          </div>
        </div>

        {!isCodex && testResult?.channel === 'antigravity_acp' && testResult.snapshotKey === currentAgySnapshotKey && (
          <TestResultBanner res={testResult.res} testId="agy-test-result" prefix="agy" isEn={isEn} />
        )}
      </form>
    );
  };

  return (
    <div data-testid="sidekick-model-setup-card" className="rounded-[8px] p-4 sm:p-5 space-y-4 bg-[var(--surface)] text-[var(--ink)]">
      {/* Header Row */}
      <div className="flex flex-wrap items-start justify-between gap-2 pb-2.5 border-b border-[var(--border-subtle)]">
        <div className="space-y-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="inline-flex items-center gap-1.5">
              <SlidersHorizontal className="w-3.5 h-3.5 text-[var(--ink)] shrink-0" aria-hidden="true" />
              <span className="text-[13px] font-semibold text-[var(--ink)]">{isEn ? 'AI Engine & Model Setup' : 'AI 引擎与模型设置'}</span>
            </span>
            <span className="text-[11.5px] text-[var(--ink-secondary)]">
              · {modelStatus?.allSlotsConfigured || modelStatus?.configured ? (isEn ? 'Model active' : '模型已生效') : (isEn ? 'Ready for setup' : '待连接对话模型')}
            </span>
            {requiredSlot && (
              <span data-testid="required-slot-pill" className="px-2 py-0.5 rounded-[5px] border border-[var(--border)] bg-[var(--subtle)] text-[var(--tension-text)] text-[11px] font-semibold inline-flex items-center gap-1">
                <AlertTriangle className="w-3 h-3 shrink-0" aria-hidden="true" />
                <span>{isEn ? `Required research stage: ${SLOT_META[requiredSlot].enTitle} (${requiredSlot})` : `需配置研究环节：${SLOT_META[requiredSlot].zhTitle} (${requiredSlot})`}</span>
              </span>
            )}
          </div>
          <p data-testid="setup-card-concise-subtitle" className="text-[11.5px] text-[var(--ink-secondary)] leading-snug">
            {isEn ? 'Choose your conversation model, and optionally assign other services for documents and retrieval.' : '选择对话模型，按需为文档和检索指定其他服务。'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button type="button" data-testid="engine-reset-defaults-btn" disabled={busyAction !== null} onClick={() => setResetMenuOpen((v) => !v)} className={CLS_BTN_SECONDARY}>
            {busyAction?.startsWith('reset-') ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : <RotateCcw className="w-3 h-3" aria-hidden="true" />}
            <span>{isEn ? 'Reset Defaults' : '恢复默认'}</span>
          </button>
          {(onOpenPlugins || onOpenPluginConnect) && (
            <button type="button" data-testid="open-plugin-connect-link" onClick={() => (onOpenPlugins ?? onOpenPluginConnect)?.()} className={CLS_BTN_ACCENT_OUTLINE}>
              <span>{isEn ? 'MCP / Plugins' : 'MCP / 插件'}</span>
            </button>
          )}
          {onClose && (
            <button type="button" data-testid="engine-settings-close-btn" onClick={onClose} aria-label={isEn ? 'Close model setup card' : '关闭模型设置卡片'} className={CLS_BTN_SECONDARY}>
              <span>{isEn ? 'Close' : '关闭'}</span>
              <X className="w-3 h-3" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {resetMenuOpen && (
        <div data-testid="reset-options-panel" className={CLS_RAIL_PANEL}>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12px] font-semibold text-[var(--ink)]">{isEn ? 'Choose reset scope' : '选择重置范围'}</span>
            <button type="button" onClick={() => setResetMenuOpen(false)} className="text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink)] cursor-pointer">{isEn ? 'Cancel' : '取消'}</button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <button type="button" data-testid="reset-routing-only-btn" disabled={busyAction !== null} onClick={() => void handleConfirmReset('routing_only')} className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-3 py-2 text-left space-y-0.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed">
              <span className="block text-[11.5px] font-semibold text-[var(--ink)]">{isEn ? 'Reset Routing Only' : '仅恢复自动选路'}</span>
              <span className="block text-[10.5px] text-[var(--ink-secondary)]">{isEn ? 'Clear manual stage bindings while keeping saved services and keys.' : '清除手动任务绑定，保留已保存的模型服务与密钥。'}</span>
            </button>
            <button type="button" data-testid="reset-full-local-btn" disabled={busyAction !== null} onClick={() => void handleConfirmReset('full_local_reset')} className="rounded-[6px] border border-[var(--danger-border)] bg-[var(--danger-tint)] hover:border-[var(--danger)] px-3 py-2 text-left space-y-0.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed">
              <span className="block text-[11.5px] font-semibold text-[var(--danger-text)]">{isEn ? 'Clear Local Config & Keys' : '清空本地配置与密钥'}</span>
              <span className="block text-[10.5px] text-[var(--ink-body)]">{isEn ? 'Delete all saved local profiles, API keys, and routing bindings.' : '移除所有本地保存的服务配置、API 密钥与绑定规则。'}</span>
            </button>
          </div>
        </div>
      )}

      {resetConfirmation && (
        <div role="status" data-testid="engine-reset-confirmation" className={`rounded-[8px] px-3 py-2 text-[11.5px] font-medium flex items-center gap-1.5 ${CLS_BADGE_OK}`}>
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{resetConfirmation}</span>
        </div>
      )}

      {/* Section 1: Active Conversation Engine */}
      <section data-testid="active-conversation-engine-section" className={CLS_RAIL_PANEL}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11.5px] font-semibold text-[var(--ink)]">{isEn ? 'Current Conversation Engine' : '当前对话引擎'}</span>
              {activeEngine?.configured
                ? <span className="text-[11.5px] font-medium text-[var(--ink-body)] tabular-nums">{activeEngine.serviceLabel}{activeEngine.modelId ? ` · ${activeEngine.modelId}` : ''}</span>
                : <span className="text-[11.5px] text-[var(--ink-secondary)]">{isEn ? 'Not configured' : '未连接'}</span>}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--ink-secondary)] tabular-nums">
              <span>
                {isEn ? 'Verification: ' : '上次验证：'}
                {activeEngine?.lastTestOk === true ? `${isEn ? 'Passed' : '已通过'} (${formatVerifiedTimestamp(activeEngine.lastVerifiedAt, isEn)})`
                  : activeEngine?.lastTestOk === false ? (isEn ? 'Last check failed' : '上次验证失败')
                    : formatVerifiedTimestamp(activeEngine?.lastVerifiedAt, isEn)}
              </span>
              <span aria-hidden="true">·</span>
              <span>{isEn ? 'Retrieval: ' : '向量检索：'}{embeddingDisplayText}</span>
            </div>
            {activeEngine?.requestedModel && activeEngine?.effectiveModel && activeEngine.requestedModel !== activeEngine.effectiveModel && (
              <p className="text-[10.5px] text-[var(--tension-text)]">
                {isEn ? `Requested ${activeEngine.requestedModel} -> Effective ${activeEngine.effectiveModel}` : `请求模型 ${activeEngine.requestedModel} -> 实际生效 ${activeEngine.effectiveModel}`}
                {activeEngine.downgradeReason ? ` (${activeEngine.downgradeReason})` : ''}
              </p>
            )}
          </div>
          <button type="button" onClick={() => handleSwitchChannel('google')} className={CLS_BTN_SECONDARY}>
            {isEn ? 'Switch Engine' : '切换引擎'}
          </button>
        </div>
      </section>

      {!modelStatus?.configured && !cliHarnesses.some((h) => (h.ready && h.loggedIn && !h.probeError) || (h.id === 'pi' && Boolean(localDeployStatus?.healthy))) && (
        <div data-testid="zero-cli-quickstart-guide" className={CLS_RAIL_PANEL}>
          <div className="space-y-0.5">
            <p className="text-[12px] font-semibold text-[var(--ink)]">{isEn ? 'Three Ways to Activate Your Research Assistant' : '三种开箱即用方式 · 无需终端也可开始研究'}</p>
            <p className="text-[11px] text-[var(--ink-secondary)] leading-snug">{isEn ? 'You can explore the built-in sample project right away, or choose any path below when you are ready to analyze your own files.' : '示例项目无需配置即可直接浏览；准备分析自己的研究资料时，可任选下方一种方式接入。'}</p>
          </div>
          <div className="grid grid-cols-1 gap-2">
            {([
              { id: 'local', t: isEn ? 'Connect Local Service' : '连接本机模型服务', d: isEn ? 'Use Ollama, LM Studio, or another local service with no API key required.' : '直连 Ollama、LM Studio 或本地推理端点，免密钥可用。', onClick: () => setPendingFocusTarget('local-url') },
              {
                id: 'apikey', t: isEn ? 'Enter Model API Key' : '填入模型密钥', d: isEn ? 'Paste a Gemini or OpenAI-compatible key to enable all analysis stages.' : '填入 Gemini 或 OpenAI 兼容服务密钥，立即开启整理与推理。',
                onClick: () => {
                  setFeedbackError(null); setFeedbackSuccess(null);
                  if (modelStatus?.envDetected?.geminiApiKey) { setActiveChannel('openai_compatible'); setPendingFocusTarget('openai-key'); }
                  else { setActiveChannel('google'); setGoogleMode('gemini_api'); setPendingFocusTarget('google-key'); }
                },
              },
              {
                id: 'cli', t: isEn ? 'Sign In to Local Assistant' : '登录本地研究助手', d: isEn ? 'Reuse your Codex, Claude Code, Antigravity, or DeepSeek account on this device.' : '连接本机已登录的 Codex、Claude Code、Antigravity 或 DeepSeek 账号。',
                onClick: () => {
                  if (onOpenPlugins || onOpenPluginConnect) { (onOpenPlugins ?? onOpenPluginConnect)?.(); return; }
                  document.querySelector('[data-testid="host-cli-harnesses-panel"]')?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
                },
              },
            ] as const).map((card) => (
              <button key={card.id} type="button" data-testid={`quickstart-path-${card.id}`} onClick={card.onClick} className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-2.5 py-2 text-left space-y-0.5 cursor-pointer transition-colors">
                <span className="block text-[11.5px] font-semibold text-[var(--ink)]">{card.t}</span>
                <span className="block text-[10.5px] text-[var(--ink-secondary)] leading-snug">{card.d}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* CLI Harnesses & Local Parser Panel */}
      <div data-testid="host-cli-harnesses-panel" className={CLS_RAIL_PANEL}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Terminal className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
            <span className="text-[12px] font-semibold text-[var(--ink)]">{isEn ? 'Terminal CLI Harnesses & Local Runtime' : '本机 CLI 助手与本地解析运行环境'}</span>
          </div>
          <button type="button" data-testid="refresh-local-runtime-btn" disabled={checkingRuntime} onClick={() => void handleRefreshLocalRuntime()} className={CLS_BTN_ACCENT_OUTLINE}>
            <RefreshCw className={`w-3 h-3 ${checkingRuntime ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>{isEn ? 'Refresh' : '刷新检测'}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 gap-1.5">
          {cliHarnesses.map((h) => {
            const isActive = activeCliHarnessId === h.id;
            const isLocal = h.id === 'pi';
            const ready = isLocal
              ? Boolean((h.ready || localDeployStatus?.healthy) && !localDeployStatus?.error && !h.probeError)
              : Boolean(h.ready && h.loggedIn && !h.probeError);
            const hasErr = Boolean(h.probeError || (isLocal && localDeployStatus?.error));
            const pillText = hasErr ? (isEn ? 'Check Failed' : '检测失败')
              : ready ? (isEn ? 'Ready' : '已就绪')
                : h.loggedIn ? (isEn ? 'Logged in' : '已登录')
                  : h.installed ? (isEn ? 'Installed · Not signed in' : '已安装 · 未登录')
                    : isLocal ? (isEn ? 'HTTP Service' : 'HTTP 服务') : (isEn ? 'Not installed' : '未安装');
            return (
              <div key={h.id} data-testid={`cli-harness-row-${h.id}`} className={`rounded-[6px] border px-2.5 py-1.5 space-y-0.5 min-w-0 ${isActive ? 'border-[var(--accent)] bg-[var(--accent-tint)]' : 'border-[var(--border)] bg-[var(--surface)]'}`}>
                <div className="flex items-center justify-between gap-1.5 min-w-0">
                  <span className="text-[11.5px] font-semibold text-[var(--ink)] truncate">{h.displayName}</span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {isActive ? (
                      <span className="px-1.5 py-0.5 rounded-[4px] border border-[var(--accent-border)] bg-[var(--accent-tint)] text-[var(--accent-text)] text-[10px] font-semibold">{isEn ? 'Active' : '当前'}</span>
                    ) : (
                      <button type="button" data-testid={`switch-cli-harness-${h.id}`} disabled={busyAction !== null} onClick={() => void handleSwitchCliHarness(h.id)} className="px-2 py-0.5 rounded-[4px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[10px] font-medium text-[var(--ink-body)] cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed">
                        {busyAction === `switch-cli-${h.id}` ? (isEn ? 'Switching…' : '切换中…') : (isEn ? 'Use' : '切换')}
                      </button>
                    )}
                    <span className={`px-1.5 py-0.5 rounded-[4px] text-[10px] font-semibold ${hasErr ? CLS_BADGE_ERR : ready ? CLS_BADGE_OK : h.installed ? 'bg-[var(--subtle)] border border-[var(--border)] text-[var(--tension-text)]' : 'bg-[var(--subtle)] text-[var(--ink-secondary)]'}`}>{pillText}</span>
                  </div>
                </div>
                <p className="text-[10.5px] text-[var(--ink-secondary)] truncate">{getCliHarnessHumanSubtitle(h.id, isEn)}</p>
                {hasErr && <p className="text-[10.5px] text-[var(--danger-text)] break-words">{h.probeError || localDeployStatus?.error}</p>}
                {h.requestedModel && h.effectiveModel && h.requestedModel !== h.effectiveModel && (
                  <p className="text-[10px] text-[var(--tension-text)]">
                    {isEn ? `Requested ${h.requestedModel} -> Effective ${h.effectiveModel}` : `请求模型 ${h.requestedModel} -> 实际生效 ${h.effectiveModel}`}
                    {h.downgradeReason ? ` (${h.downgradeReason})` : ''}
                  </p>
                )}
              </div>
            );
          })}
        </div>
        {renderParserSection()}
      </div>

      {/* Dedicated HTTP Local Deploy Panel */}
      <form onSubmit={(e) => void handleSaveLocalDeploy(e, false)} data-testid="local-deploy-config-panel" className={CLS_PANEL}>
        <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <Cpu className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
              <span className="text-[12px] font-semibold text-[var(--ink)]">{isEn ? 'Local HTTP Inference · Local Deploy' : '本机 HTTP 推理服务 · 本地部署'}</span>
              <span data-testid="local-deploy-service-subtitle" className="text-[11px] text-[var(--ink-secondary)] truncate">
                · {localDeployStatus?.serviceName || 'Kapitsa'} · {localDeployStatus?.error ? (isEn ? 'Probe Error' : '探测异常') : localDeployStatus?.healthy ? (isEn ? 'Online' : '在线') : localDeployStatus?.probeState === 'timeout' ? (isEn ? 'Timeout' : '响应超时') : (isEn ? 'Offline / Ready to test' : '待检测')}
              </span>
            </div>
            <p className="text-[10.5px] text-[var(--ink-secondary)] mt-0.5">
              {isEn ? 'Connect local OpenAI-compatible HTTP endpoints (Kapitsa, vLLM-MLX, Ollama, LM Studio) — no terminal CLI binary required.' : '直连本机 OpenAI 兼容 HTTP 推理端口（Kapitsa / vLLM-MLX / Ollama / LM Studio），无需终端 CLI，API Key 可留空。'}
            </p>
            {(localDeployStatus?.error || modelStatus?.probeDiagnostics?.localDeployError) && (
              <p data-testid="local-deploy-probe-error" className="text-[10.5px] text-[var(--danger-text)] mt-0.5 break-words">
                {localDeployStatus?.error || modelStatus?.probeDiagnostics?.localDeployError}
              </p>
            )}
          </div>
          {localDeployStatus?.autoDetectedBaseUrl && localDeployStatus.autoDetectedBaseUrl !== localBaseUrl.trim() && (
            <button
              type="button" data-testid="local-deploy-use-detected-btn"
              onClick={() => {
                invalidateLocalTest();
                if (localDeployStatus.autoDetectedBaseUrl) handleLocalBaseUrlChange(localDeployStatus.autoDetectedBaseUrl);
                if (localDeployStatus.autoDetectedModel) setLocalModel(localDeployStatus.autoDetectedModel);
              }}
              className="h-6 px-2 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[10.5px] font-medium text-[var(--accent-text)] cursor-pointer shrink-0"
            >
              {isEn ? `Use detected (${localDeployStatus.autoDetectedBaseUrl})` : '填入本机检测地址'}
            </button>
          )}
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="fn-local-deploy-base-url" className="text-[11px] font-medium text-[var(--ink)]">Base URL</label>
            <button type="button" data-testid="local-deploy-reset-url-btn" onClick={() => handleLocalBaseUrlChange(DEFAULT_LOCAL_DEPLOY_BASE_URL)} className="text-[10.5px] text-[var(--accent-text)] hover:underline cursor-pointer">
              {isEn ? 'Default URL' : '默认地址'}
            </button>
          </div>
          <input ref={localUrlInputRef} id="fn-local-deploy-base-url" data-testid="local-deploy-base-url-input" type="text" value={localBaseUrl} placeholder={DEFAULT_LOCAL_DEPLOY_BASE_URL} onChange={(e) => handleLocalBaseUrlChange(e.target.value)} className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]" />
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            {LOCAL_URL_PRESETS.map((p) => (
              <button key={p.url} type="button" onClick={() => handleLocalBaseUrlChange(p.url)} className={`h-5 px-1.5 rounded-[4px] border text-[10px] tabular-nums cursor-pointer ${localBaseUrl.trim() === p.url ? 'border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold' : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]'}`}>
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-2 min-w-0">
          <div className="space-y-1 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-1.5 min-w-0">
              <label htmlFor="fn-local-deploy-api-key" className="text-[11px] font-medium text-[var(--ink)] whitespace-nowrap">{isEn ? 'API Key (Optional)' : 'API Key（可选）'}</label>
              {localHasAnySavedKey && savedLocalProvider?.id && clearKeyButton(
                savedLocalProvider.id, 'local', 'local-deploy-clear-key-btn',
                <span data-testid="local-deploy-key-saved-badge" className={`text-[10px] font-medium whitespace-nowrap ${localHasApiKey ? 'text-[var(--success-text)]' : 'text-[var(--ink-secondary)]'}`}>
                  {localHasApiKey ? (isEn ? 'Saved' : '已安全保存') : (isEn ? 'Saved on prior URL (not sent)' : '旧地址已存密钥（当前不发送）')}
                </span>,
              )}
            </div>
            <input
              id="fn-local-deploy-api-key" data-testid="local-deploy-api-key-input" type="password" autoComplete="off" value={localApiKey}
              placeholder={localHasApiKey ? (isEn ? 'Saved for this origin (leave blank to keep, or enter new key)' : '已安全保存（留空保持不变，或输入新密钥）') : (isEn ? 'Leave blank to connect without a key (optional)' : '留空即可直接连接（可选）')}
              onChange={(e) => { localDraftDirtyRef.current = true; invalidateLocalTest(); setLocalApiKey(e.target.value); }}
              className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 min-w-0">
            <label htmlFor="fn-local-deploy-timeout" className="text-[11px] font-medium text-[var(--ink)] whitespace-nowrap">{isEn ? 'Timeout (s)' : '超时时间（秒）'}</label>
            <div className="inline-flex items-center gap-1.5 shrink-0">
              <input id="fn-local-deploy-timeout" data-testid="local-deploy-timeout-input" type="number" min={5} max={600} step={1} value={localTimeoutSec} onChange={(e) => { localDraftDirtyRef.current = true; invalidateLocalTest(); setLocalTimeoutSec(e.target.value); }} className="w-24 h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 tabular-nums focus:outline-none focus:border-[var(--accent)]" />
              <span className="text-[10.5px] text-[var(--ink-secondary)] whitespace-nowrap">{isEn ? 'sec (5–600)' : '秒（5–600）'}</span>
            </div>
          </div>
        </div>

        <div className="space-y-1">
          <label htmlFor="fn-local-deploy-model" className="text-[11px] font-medium text-[var(--ink)] block">{isEn ? 'Model (Optional / Auto-detected)' : '模型（可选 / 自动检测）'}</label>
          <input
            id="fn-local-deploy-model" data-testid="local-deploy-model-input" type="text" value={localModel}
            placeholder={localDetectedModels[0] || localDeployStatus?.defaultModel || (isEn ? 'Auto-detect or enter model ID' : '留空自动选用检测到的首个模型')}
            onChange={(e) => { localDraftDirtyRef.current = true; invalidateLocalTest(); setLocalModel(e.target.value); }}
            className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]"
          />
          {localDetectedModels.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              {localDetectedModels.slice(0, 6).map((m) => (
                <button key={m} type="button" onClick={() => { localDraftDirtyRef.current = true; invalidateLocalTest(); setLocalModel(m); }} className={`h-5 px-1.5 rounded-[4px] border text-[10px] tabular-nums cursor-pointer ${localModel.trim() === m ? 'border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold' : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)] hover:text-[var(--ink)]'}`}>{m}</button>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <button type="button" data-testid="engine-test-connection-btn" disabled={busyAction !== null} onClick={() => void handleTestLocalDeploy()} className={CLS_BTN_SECONDARY}>
            {busyAction === 'test-local-deploy' ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />}
            <span>{busyAction === 'test-local-deploy' ? (isEn ? 'Testing…' : '测试中…') : (isEn ? 'Test Connection' : '测试连接')}</span>
          </button>
          <div className="flex flex-wrap items-center gap-1.5">
            {!localVerified && (
              <button type="button" data-testid="local-deploy-save-draft-btn" disabled={busyAction !== null} onClick={() => void handleSaveLocalDeploy(undefined, true)} className={CLS_BTN_DRAFT}>
                {isEn ? 'Save as Unverified Draft' : '保存为未验证草稿'}
              </button>
            )}
            <SaveActionButton testId="local-deploy-save-btn" disabled={busyAction !== null || !localVerified} loading={busyAction === 'save-local-deploy'} label={isEn ? 'Save & Enable' : '保存并启用'} />
          </div>
        </div>

        <UnverifiedDraftNotice profile={savedLocalProvider} showForce={savedDraftBannerTarget === 'local'} activeEngineLabel={activeEngineLabel} isEn={isEn} />
        {localTestResult && localTestResult.snapshotKey === currentLocalSnapshotKey && (() => {
          const d = formatLocalDeployTestDiagnostic(localTestResult.res, isEn, localDeployStatus?.serviceName);
          return <TestResultBanner res={localTestResult.res} testId="local-deploy-test-result" prefix="local-deploy" isEn={isEn} title={d.title} detail={d.detail} errorKind={d.errorKind} />;
        })()}
      </form>

      {/* Section 2: Models by Task Disclosure */}
      <details open={Boolean(requiredSlot)} data-testid="advanced-model-routing-disclosure" className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2">
        <summary className="cursor-pointer select-none text-[11.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] flex items-center justify-between gap-2">
          <span>{isEn ? 'Models by Task' : '按任务选模型'}</span>
          <span className="text-[10.5px] tabular-nums text-[var(--ink-secondary)]">{isEn ? '4 tasks' : '4 项任务'}</span>
        </summary>
        <div className="space-y-3 pt-2.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {ALL_TASK_MODEL_SLOTS.map((slot) => {
              const meta = SLOT_META[slot];
              const binding = modelStatus?.slots?.[slot];
              const draft = slotDrafts[slot];
              return (
                <div key={slot} data-testid={`model-slot-${slot}`} className={`rounded-[6px] border p-2.5 space-y-1.5 bg-[var(--surface)] ${requiredSlot === slot ? 'border-[var(--tension)] ring-1 ring-[var(--tension)]/25' : 'border-[var(--border)]'}`}>
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="inline-flex items-center gap-1.5 min-w-0">
                      <span aria-hidden="true" className={`w-2 h-2 rounded-full shrink-0 ${binding?.configured ? 'bg-[var(--success)]' : 'bg-[var(--tension)]'}`} />
                      <span className="text-[12px] font-semibold text-[var(--ink)] truncate">{isEn ? meta.enTitle : meta.title}</span>
                    </span>
                    <span className="text-[10.5px] text-[var(--ink-secondary)] shrink-0">{binding?.configured ? (isEn ? 'Configured' : '已配置') : (isEn ? 'Optional' : '可选')}</span>
                  </div>
                  <p className="text-[11px] text-[var(--ink-secondary)] leading-snug">{formatSlotBindingSummary(binding, isEn ? meta.enDescription : meta.description, isEn)}</p>
                  {(providers.length > 0 || slot === 'embedding') && (
                    <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                      <select
                        id={`fn-slot-provider-${slot}`} data-testid={`slot-provider-select-${slot}`}
                        aria-label={isEn ? `${meta.enTitle} provider` : `${meta.zhTitle} 模型接口`} value={draft.providerId}
                        onChange={(e) => {
                          const pid = e.target.value;
                          const mode: SlotBindingMode = pid === '__disabled__' ? 'disabled' : (pid === '__auto__' || !pid ? 'auto' : 'explicit');
                          setSlotDrafts((prev) => ({ ...prev, [slot]: { mode, providerId: pid, modelId: mode === 'explicit' ? (prev[slot].modelId || meta.suggestedModel) : '' } }));
                        }}
                        className="h-7 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] min-w-0"
                      >
                        <option value={slot === 'embedding' ? '__auto__' : ''}>
                          {slot === 'embedding' ? (isEn ? 'Auto · Offline Keyword Similarity' : '自动 · 离线关键词相似度') : (isEn ? 'Auto routing' : '自动选路')}
                        </option>
                        <option value="__disabled__">{isEn ? 'Disabled (Unbound)' : '停用（不绑定）'}</option>
                        {providers.map((p) => {
                          const ok = isProviderEligibleForSlot(p, slot);
                          return <option key={p.id} value={p.id} disabled={!ok}>{ok ? p.label : (isEn ? `${p.label} (Unavailable · Text only)` : `${p.label}（不可用 · 仅限文本）`)}</option>;
                        })}
                      </select>
                      <input
                        id={`fn-slot-model-${slot}`} type="text"
                        aria-label={isEn ? `${meta.enTitle} model ID` : `${meta.zhTitle} 模型 ID`}
                        disabled={draft.mode !== 'explicit'} value={draft.mode === 'explicit' ? draft.modelId : ''}
                        placeholder={draft.mode === 'explicit' ? meta.suggestedModel : (isEn ? 'Automatic' : '自动')}
                        onChange={(e) => setSlotDrafts((prev) => ({ ...prev, [slot]: { ...prev[slot], modelId: e.target.value } }))}
                        className="h-7 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed focus:outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="flex justify-end">
            <SaveActionButton type="button" variant="secondary" testId="save-slot-bindings-btn" disabled={busyAction !== null} loading={busyAction === 'save-bindings'} onClick={() => void handleSaveSlotBindings()} label={isEn ? 'Save Task Bindings' : '保存研究环节绑定'} />
          </div>

          {providers.length > 0 && (
            <div data-testid="saved-providers-list" className="pt-2 border-t border-[var(--border)] space-y-1.5">
              <span className="block text-[11px] font-semibold text-[var(--ink-secondary)]">{isEn ? 'Saved Services' : '已保存的模型服务'}</span>
              {providers.map((p) => {
                const affected = computeProviderAffectedSlots(modelStatus, p.id);
                const confirming = confirmDeleteProviderId === p.id;
                return (
                  <div key={p.id} data-testid={`saved-provider-row-${p.id}`} className="rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 space-y-1.5 text-[11px]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-[var(--ink)] truncate">{p.label}</span>
                          {p.hasApiKey && p.maskedApiKey && <span className="text-[10px] text-[var(--ink-secondary)] tabular-nums">{p.maskedApiKey}</span>}
                          {p.lastTestOk === true && <span className="text-[10px] text-[var(--success-text)]">{isEn ? 'Verified' : '已验证'}</span>}
                          {p.enabled === false && <span className="text-[10px] text-[var(--tension-text)]">{isEn ? 'Draft' : '草稿'}</span>}
                          {p.hasUnverifiedDraft && <span className="text-[10px] text-[var(--tension-text)]">{isEn ? 'Has unverified draft' : '含未验证草稿'}</span>}
                        </div>
                        {p.baseUrl && <p className="text-[10px] text-[var(--ink-secondary)] truncate tabular-nums">{p.baseUrl}</p>}
                      </div>
                      <button type="button" data-testid={`delete-provider-btn-${p.id}`} disabled={busyAction !== null} onClick={() => setConfirmDeleteProviderId(confirming ? null : p.id)} className="px-2 py-1 rounded-[6px] border border-[var(--border)] hover:border-[var(--danger)] text-[10.5px] text-[var(--danger-text)] inline-flex items-center gap-1 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed">
                        <Trash2 className="w-3 h-3" aria-hidden="true" />
                        <span>{isEn ? 'Delete' : '删除'}</span>
                      </button>
                    </div>
                    {confirming && (
                      <div data-testid={`delete-provider-confirm-${p.id}`} className="rounded-[5px] border border-[var(--danger-border)] bg-[var(--danger-tint)] p-2 space-y-1.5">
                        <p className="text-[10.5px] text-[var(--ink-body)]">
                          {affected.length > 0
                            ? (isEn ? `Deleting this service will unbind: ${affected.map((s) => SLOT_META[s].enTitle).join(', ')}.` : `删除后将清除以下任务的绑定：${affected.map((s) => SLOT_META[s].zhTitle).join('、')}。`)
                            : (isEn ? 'No active tasks currently use this service.' : '当前无活跃任务绑定此服务。')}
                        </p>
                        <div className="flex items-center gap-2">
                          <button type="button" data-testid={`confirm-delete-provider-${p.id}`} disabled={busyAction !== null} onClick={() => void handleConfirmDeleteProvider(p.id)} className="px-2.5 py-1 rounded-[6px] bg-[var(--danger)] text-[var(--accent-ink)] text-[10.5px] font-semibold cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed">
                            {isEn ? 'Confirm Delete' : '确认删除'}
                          </button>
                          <button type="button" onClick={() => setConfirmDeleteProviderId(null)} className="px-2 py-1 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] text-[10.5px] text-[var(--ink-secondary)] cursor-pointer">{isEn ? 'Cancel' : '取消'}</button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </details>

      {/* Model API Channels */}
      <div className="space-y-3 pt-2 border-t border-[var(--border)]">
        <div role="tablist" aria-label={isEn ? 'Model API channels' : '模型接口通道'} className="inline-flex flex-wrap items-center gap-1 p-1 rounded-[8px] bg-[var(--subtle)] border border-[var(--border)]">
          {([
            { id: 'google', label: 'Google Gemini', legacy: false },
            { id: 'openai_compatible', label: isEn ? 'OpenAI-Compatible' : 'OpenAI 兼容接口', legacy: false },
            { id: 'codex_cli', label: 'OpenAI Codex CLI', legacy: true },
            { id: 'antigravity_acp', label: 'Antigravity CLI (ACP)', legacy: true },
          ] as const).map((tab) => {
            const hide = tab.legacy && activeChannel !== 'codex_cli' && activeChannel !== 'antigravity_acp';
            return (
              <button
                key={tab.id} type="button" role="tab" aria-selected={activeChannel === tab.id}
                aria-hidden={hide || undefined} tabIndex={hide ? -1 : 0}
                data-testid={`setup-channel-tab-${tab.id}`} onClick={() => handleSwitchChannel(tab.id)}
                className={hide ? 'hidden' : `min-h-[28px] px-3 rounded-[6px] text-[12px] cursor-pointer ${activeChannel === tab.id ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs' : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'}`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Google Channel */}
        <form onSubmit={(e) => void handleSaveGoogle(e, false)} data-testid="channel-panel-google" aria-hidden={activeChannel !== 'google'} className={activeChannel === 'google' ? 'space-y-3' : 'hidden'}>
          <details className="text-[11.5px] text-[var(--ink-secondary)]">
            <summary className="cursor-pointer select-none hover:text-[var(--ink)]">{isEn ? 'Official Endpoint Notes (AI Studio Key / Vertex AI ADC)' : '官方接口说明（AI Studio Key / Vertex AI ADC）'}</summary>
            <div role="note" data-testid="google-agy-compliance-warning" className="mt-2 rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-2.5 space-y-1 text-[11px]">
              <div className="flex items-center gap-1.5 font-semibold text-[var(--ink)]">
                <ShieldAlert className="w-3.5 h-3.5 shrink-0 text-[var(--tension-text)]" aria-hidden="true" />
                <span>{compliance.headline}</span>
              </div>
              <p className="text-[var(--ink-body)] leading-relaxed">{compliance.prohibitedChannelWarning}</p>
              {(!/clause\s*6/i.test(compliance.prohibitedChannelWarning) || !/\bagy\b/i.test(compliance.prohibitedChannelWarning)) && (
                <p className="text-[var(--ink-body)] leading-relaxed">
                  {isEn
                    ? <>Consumer Google One AI Pro / AI Ultra uses a closed <code>agy</code> OAuth flow; third-party wrapping violates Clause 6 Terms of Service (risk of account suspension).</>
                    : <>个人版 Google One AI Pro / AI Ultra 使用封闭的 <code>agy</code> OAuth 流程；第三方包裹调用违反 Clause 6 服务条款（存在账号封禁风险）。</>}
                </p>
              )}
              <p className="text-[10.5px] text-[var(--ink-secondary)]">{isEn ? 'Compliant channels: ' : '合规接入方式：'}{compliance.recommendedChannels.join(' · ')}</p>
            </div>
          </details>

          <div className="inline-flex items-center gap-1 p-0.5 rounded-[6px] border border-[var(--border)] bg-[var(--subtle)] text-[11.5px]">
            {([['gemini_api', 'AI Studio API Key', 'google-mode-gemini-btn'], ['vertex_adc', 'Vertex AI ADC / Cloud Credits', 'google-mode-vertex-btn']] as const).map(([m, label, tid]) => (
              <button key={m} type="button" data-testid={tid} onClick={() => { invalidateChannelTest(); setGoogleMode(m); setFeedbackError(null); }} className={`px-2.5 py-1 rounded-[5px] cursor-pointer ${googleMode === m ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs' : 'text-[var(--ink-secondary)] hover:text-[var(--ink)]'}`}>{label}</button>
            ))}
          </div>

          {googleMode === 'gemini_api' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="sm:col-span-2">
                {modelStatus?.envDetected?.geminiApiKey ? (
                  <div data-testid="env-gemini-detected-banner" className={`h-8 rounded-[6px] px-2.5 flex items-center gap-1.5 text-[11.5px] font-medium ${CLS_BADGE_OK}`}>
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{isEn ? 'Google AI Studio server key is active automatically (no key entry needed)' : 'Google AI Studio 服务端密钥已自动启用（无需手动填写 API Key）'}</span>
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <label htmlFor="fn-google-api-key" className="block text-[11px] font-medium text-[var(--ink-secondary)]">
                        Google AI Studio API Key <span className="font-normal text-[var(--ink-faint)]">{isEn ? '(Optional · No API Key Required with Host CLI + Local Docker Parser)' : '（可选 · 本机 CLI + 本地 Docker 解析器无需付费 API Key）'}</span>
                      </label>
                      {savedGoogleProvider?.hasApiKey && clearKeyButton(savedGoogleProvider.id, 'google', 'google-clear-key-btn')}
                    </div>
                    <input ref={googleKeyInputRef} id="fn-google-api-key" data-testid="google-api-key-input" type="password" value={geminiApiKey} onChange={(e) => { googleFormTouchedRef.current = true; invalidateChannelTest(); setGeminiApiKey(e.target.value); }} placeholder="AIza..." className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
                  </>
                )}
              </div>
              <div>
                <label htmlFor="fn-google-chat-model" className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1">{isEn ? 'Multimodal & Fast Extraction Model' : '多模态与快速抽取模型'}</label>
                <input id="fn-google-chat-model" type="text" value={geminiChatModel} onChange={(e) => { googleFormTouchedRef.current = true; invalidateChannelTest(); setGeminiChatModel(e.target.value); }} className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
              </div>
              <div>
                <label htmlFor="fn-google-deep-model" className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1">{isEn ? 'Deep Reasoning & Embedding Models' : '深度推理与向量模型'}</label>
                <div className="grid grid-cols-2 gap-1.5">
                  <input id="fn-google-deep-model" type="text" value={geminiDeepModel} onChange={(e) => { googleFormTouchedRef.current = true; invalidateChannelTest(); setGeminiDeepModel(e.target.value); }} aria-label={isEn ? 'Gemini deep reasoning model' : 'Gemini 深度推理模型'} className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]" />
                  <input id="fn-google-embed-model" type="text" value={geminiEmbedModel} onChange={(e) => { googleFormTouchedRef.current = true; invalidateChannelTest(); setGeminiEmbedModel(e.target.value); }} aria-label={isEn ? 'Gemini vector embedding model' : 'Gemini 向量嵌入模型'} className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]" />
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label htmlFor="fn-vertex-project" className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1">{isEn ? 'GCP Project ID ' : 'GCP 项目 ID '}{modelStatus?.envDetected?.vertexAdc ? (isEn ? '(Local ADC detected)' : '（已检测到本机 ADC）') : ''}</label>
                <input id="fn-vertex-project" data-testid="vertex-project-input" type="text" value={vertexProject} onChange={(e) => { googleFormTouchedRef.current = true; invalidateChannelTest(); setVertexProject(e.target.value); }} placeholder="my-research-gcp-project" className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
              </div>
              <div>
                <label htmlFor="fn-vertex-location" className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1">{isEn ? 'Vertex Region' : 'Vertex 区域'}</label>
                <input id="fn-vertex-location" data-testid="vertex-location-input" type="text" value={vertexLocation} onChange={(e) => { googleFormTouchedRef.current = true; invalidateChannelTest(); setVertexLocation(e.target.value); }} placeholder="us-central1" className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
              </div>
              <div>
                <label htmlFor="fn-vertex-chat-model" className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1">{isEn ? 'Vertex Multimodal & Fast Model' : 'Vertex 多模态与快速模型'}</label>
                <input id="fn-vertex-chat-model" data-testid="vertex-chat-model-input" type="text" value={vertexChatModel} onChange={(e) => { googleFormTouchedRef.current = true; invalidateChannelTest(); setVertexChatModel(e.target.value); }} className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
              </div>
              <div>
                <label htmlFor="fn-vertex-deep-model" className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1">{isEn ? 'Vertex Deep Reasoning & Embedding' : 'Vertex 深度推理与向量模型'}</label>
                <div className="grid grid-cols-2 gap-1.5">
                  <input id="fn-vertex-deep-model" data-testid="vertex-deep-model-input" type="text" value={vertexDeepModel} onChange={(e) => { googleFormTouchedRef.current = true; invalidateChannelTest(); setVertexDeepModel(e.target.value); }} aria-label={isEn ? 'Vertex deep reasoning model' : 'Vertex 深度推理模型'} className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]" />
                  <input id="fn-vertex-embed-model" data-testid="vertex-embed-model-input" type="text" value={vertexEmbedModel} onChange={(e) => { googleFormTouchedRef.current = true; invalidateChannelTest(); setVertexEmbedModel(e.target.value); }} aria-label={isEn ? 'Vertex embedding model' : 'Vertex 向量模型'} className="h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 min-w-0 focus:outline-none focus:border-[var(--accent)]" />
                </div>
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="fn-vertex-sa" className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1">{isEn ? 'Optional Service Account JSON (Leave blank to use `gcloud auth application-default login`)' : '可选服务账号 JSON（留空则直接使用 `gcloud auth application-default login`）'}</label>
                <textarea id="fn-vertex-sa" data-testid="vertex-credentials-json-input" rows={2} value={vertexCredentialsJson} onChange={(e) => { googleFormTouchedRef.current = true; invalidateChannelTest(); setVertexCredentialsJson(e.target.value); }} placeholder='{"type":"service_account", ...}' className="w-full rounded-[6px] border border-[var(--border)] bg-[var(--surface)] p-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 resize-none focus:outline-none focus:border-[var(--accent)]" />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button type="button" data-testid="test-google-provider-btn" disabled={busyAction !== null} onClick={handleTestGoogle} className={CLS_BTN_SECONDARY}>
              {busyAction === 'test-google' && <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />}
              <span>{isEn ? 'Test Gemini Connection' : '测试 Gemini 连通性'}</span>
            </button>
            <div className="flex flex-wrap items-center gap-1.5">
              {!googleVerified && (
                <button type="button" data-testid="save-google-draft-btn" disabled={busyAction !== null} onClick={() => void handleSaveGoogle(undefined, true)} className={CLS_BTN_DRAFT}>
                  {isEn ? 'Save as Unverified Draft' : '保存为未验证草稿'}
                </button>
              )}
              <SaveActionButton testId="save-google-provider-btn" variant="secondary" disabled={busyAction !== null || !googleVerified} loading={busyAction === 'save-google' || busyAction === 'save-vertex'} label={isEn ? 'Save & Bind All Research Stages' : '保存并绑定全部研究环节'} />
            </div>
          </div>

          <UnverifiedDraftNotice profile={googleMode === 'gemini_api' ? savedGoogleProvider : savedVertexProvider} showForce={savedDraftBannerTarget === 'google'} activeEngineLabel={activeEngineLabel} isEn={isEn} />
          {testResult?.channel === 'google' && testResult.snapshotKey === currentGoogleSnapshotKey && (
            <TestResultBanner res={testResult.res} testId="google-test-result" prefix="google" isEn={isEn} />
          )}
        </form>

        {renderCliPanel('codex')}

        {/* OpenAI-Compatible Channel */}
        <form onSubmit={(e) => void handleSaveOpenAi(e, false)} data-testid="channel-panel-openai" aria-hidden={activeChannel !== 'openai_compatible'} className={activeChannel === 'openai_compatible' ? 'space-y-3' : 'hidden'}>
          <div className="space-y-1">
            <label htmlFor="fn-oai-profile-selector" className="block text-[11px] font-medium text-[var(--ink-secondary)]">{isEn ? 'Account / Profile' : '服务配置 / 账号'}</label>
            <select id="fn-oai-profile-selector" data-testid="openai-profile-selector" value={selectedOaiProfileId} onChange={(e) => handleSelectOaiProfile(e.target.value)} className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]">
              {oaiProviders.map((p) => {
                const active = p.id === activeBoundOaiProviderId || computeProviderAffectedSlots(modelStatus, p.id).length > 0;
                const meta = [active ? (isEn ? 'Active' : '当前生效') : null, p.maskedApiKey || null, p.defaultModel || null].filter(Boolean).join(' · ');
                return <option key={p.id} value={p.id}>{p.label}{meta ? ` (${meta})` : ''}</option>;
              })}
              <option value="__new__">{isEn ? '+ New Profile' : '+ 新建配置'}</option>
            </select>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label htmlFor="fn-oai-label" className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1">{isEn ? 'Provider Label' : '接口名称'}</label>
              <input id="fn-oai-label" type="text" value={oaiLabel} onChange={(e) => { oaiFormTouchedRef.current = true; setOaiLabel(e.target.value); }} placeholder={isEn ? 'OpenAI / DeepSeek / Local endpoint' : 'OpenAI / DeepSeek / 本地兼容服务'} className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
            </div>
            <div>
              <label htmlFor="fn-oai-base-url" className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1">{isEn ? 'OpenAI-Compatible Base URL' : 'OpenAI 兼容 Base URL'}</label>
              <input id="fn-oai-base-url" data-testid="openai-base-url-input" type="url" value={oaiBaseUrl} onChange={(e) => handleOaiBaseUrlChange(e.target.value)} placeholder="https://api.openai.com/v1" className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
            </div>
            <div>
              <div className="flex items-center justify-between gap-2 mb-1">
                <label htmlFor="fn-oai-api-key" className="block text-[11px] font-medium text-[var(--ink-secondary)]">
                  API Key {modelStatus?.envDetected?.openaiApiKey ? (isEn ? '(Env detected · Optional)' : '（已检测到环境变量 · 可选）') : (isEn ? '(Optional for local endpoints)' : '（本地端点可留空）')}
                </label>
                {oaiSavedKeyOriginMatches && selectedOaiProfile?.id && clearKeyButton(selectedOaiProfile.id, 'openai', 'openai-clear-key-btn')}
              </div>
              <input ref={openaiKeyInputRef} id="fn-oai-api-key" data-testid="openai-api-key-input" type="password" value={oaiApiKey} onChange={(e) => { oaiFormTouchedRef.current = true; invalidateChannelTest(); setOaiApiKey(e.target.value); }} placeholder={oaiSavedKeyOriginMatches ? (isEn ? 'Saved for this origin (leave blank to keep)' : '已安全保存（留空保持不变）') : 'sk-...'} className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label htmlFor="fn-oai-model" className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1">{isEn ? 'Chat Model' : '对话模型'}</label>
                <input id="fn-oai-model" data-testid="openai-model-input" type="text" value={oaiModel} onChange={(e) => { oaiFormTouchedRef.current = true; invalidateChannelTest(); setOaiModel(e.target.value); }} placeholder="gpt-4o / deepseek-chat" className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
              </div>
              <div>
                <label htmlFor="fn-oai-embed-model" className="block text-[11px] font-medium text-[var(--ink-secondary)] mb-1">{isEn ? 'Embedding Model' : '向量模型'}</label>
                <input id="fn-oai-embed-model" type="text" value={oaiEmbedModel} onChange={(e) => { oaiFormTouchedRef.current = true; invalidateChannelTest(); setOaiEmbedModel(e.target.value); }} placeholder="text-embedding-3-small" className="w-full h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2 text-[11px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
              </div>
            </div>
          </div>

          <div className="space-y-1 text-[11px]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-[var(--ink-secondary)]">{isEn ? 'Assign to tasks:' : '勾选要绑定的任务：'}</span>
              {ALL_TASK_MODEL_SLOTS.map((slot) => (
                <label key={slot} htmlFor={`fn-oai-bind-${slot}`} className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[5px] border cursor-pointer ${oaiSlots[slot] ? 'border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--ink)]' : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]'}`}>
                  <input id={`fn-oai-bind-${slot}`} type="checkbox" checked={oaiSlots[slot]} onChange={(e) => setOaiSlots((prev) => ({ ...prev, [slot]: e.target.checked }))} />
                  <span>{isEn ? SLOT_META[slot].enTitle : SLOT_META[slot].zhTitle}</span>
                </label>
              ))}
            </div>
            <p className="text-[10.5px] text-[var(--ink-secondary)]">{isEn ? 'Unchecked tasks keep their existing active routing or automatic fallback.' : '未勾选的任务将继续沿用现有已生效服务或自动选路，不会被清空。'}</p>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button" data-testid="test-openai-provider-btn" disabled={busyAction !== null}
              onClick={() => void runTest('openai_compatible', buildTestProviderPayload({
                kind: 'openai_compatible', baseUrl: oaiBaseUrl.trim() || 'https://api.openai.com/v1',
                draftApiKey: oaiApiKey, modelId: oaiModel.trim() || 'gpt-4o', exactModelRequired: true,
                savedProvider: selectedOaiProfileId === '__new__' ? null : selectedOaiProfile,
              }), 'test-oai', currentOaiSnapshotKey)}
              className={CLS_BTN_SECONDARY}
            >
              {busyAction === 'test-oai' && <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />}
              <span>{isEn ? 'Test Connection' : '测试连通性'}</span>
            </button>
            <div className="flex flex-wrap items-center gap-1.5">
              {!oaiVerified && (
                <button type="button" data-testid="save-openai-draft-btn" disabled={busyAction !== null} onClick={() => void handleSaveOpenAi(undefined, true)} className={CLS_BTN_DRAFT}>
                  {isEn ? 'Save as Unverified Draft' : '保存为未验证草稿'}
                </button>
              )}
              <SaveActionButton testId="save-openai-provider-btn" variant="secondary" disabled={busyAction !== null || !oaiVerified} loading={busyAction === 'save-oai'} label={isEn ? 'Save & Bind Provider' : '保存并绑定接口'} />
            </div>
          </div>

          <UnverifiedDraftNotice profile={selectedOaiProfile} showForce={savedDraftBannerTarget === 'openai'} activeEngineLabel={activeEngineLabel} isEn={isEn} />
          {testResult?.channel === 'openai_compatible' && testResult.snapshotKey === currentOaiSnapshotKey && (
            <div role="status" data-testid="openai-test-result" className={`rounded-[6px] px-3 py-2 text-[11.5px] space-y-1.5 ${testResult.res.ok && !testResult.res.modelMismatch ? CLS_BADGE_OK : CLS_BADGE_ERR}`}>
              <span>
                {testResult.res.ok && !testResult.res.modelMismatch
                  ? (isEn ? `Connected · ${testResult.res.latencyMs}ms — ${testResult.res.message}` : `已连通 · ${testResult.res.latencyMs}ms — ${testResult.res.message}`)
                  : testResult.res.message}
              </span>
              <ThreeStageBadges res={testResult.res} testIdPrefix="openai" isEn={isEn} />
              {testResult.res.detectedModels && testResult.res.detectedModels.length > 0 && (
                <div className="flex flex-wrap gap-1 pt-0.5">
                  {testResult.res.detectedModels.slice(0, 6).map((m) => (
                    <button key={m} type="button" onClick={() => { oaiFormTouchedRef.current = true; invalidateChannelTest(); setOaiModel(m); }} className="px-2 py-0.5 rounded-[4px] bg-[var(--surface)] border border-[var(--border)] text-[10.5px] tabular-nums text-[var(--ink)] cursor-pointer hover:border-[var(--accent)] hover:text-[var(--accent-text)]">{m}</button>
                  ))}
                </div>
              )}
            </div>
          )}
        </form>

        {renderCliPanel('agy')}
      </div>

      {(onOpenPlugins || onOpenPluginConnect) && (
        <section data-testid="external-apps-mcp-section" className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <p className="text-[11.5px] font-semibold text-[var(--ink)]">{isEn ? 'External Apps (MCP)' : '外部应用集成（MCP）'}</p>
            <p className="text-[10.5px] text-[var(--ink-secondary)]">{isEn ? 'Connect Codex, Claude Code, Antigravity, Cindy, Cursor, or DeepSeek via MCP.' : '将研究工作区与 Codex、Claude Code、Antigravity、Cindy、Cursor 或 DeepSeek 通过 MCP 联动。'}</p>
          </div>
          <button type="button" data-testid="external-apps-mcp-open-btn" onClick={() => (onOpenPlugins ?? onOpenPluginConnect)?.()} className={CLS_BTN_ACCENT_OUTLINE}>
            <Plug className="w-3 h-3" aria-hidden="true" />
            <span>{isEn ? 'Configure MCP' : '配置外部应用'}</span>
          </button>
        </section>
      )}

      {feedbackError && (
        <p role="alert" data-testid="setup-feedback-error" className={`rounded-[8px] px-3 py-2 text-[11.5px] ${CLS_BADGE_ERR}`}>{feedbackError}</p>
      )}
      {feedbackSuccess && (
        <div role="status" data-testid="setup-feedback-success" className={`rounded-[8px] px-3 py-2 text-[11.5px] flex items-center gap-1.5 ${CLS_BADGE_OK}`}>
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{feedbackSuccess}</span>
        </div>
      )}
    </div>
  );
}
