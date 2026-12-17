import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  KeyRound,
  Loader2,
  LogIn,
  RefreshCw,
  Terminal,
  X,
} from 'lucide-react';
import type {
  HostAgentLiveState,
  HostLoginResponse,
  HostSetupResponse,
  HostsStatusResponse,
  PluginInstallGuide,
  SupportedPluginHostId,
} from '../../server/mcp/hostConfigs';
import {
  ALL_TASK_MODEL_SLOTS,
  type ModelOnboardingStatus,
  type ProviderAuthMode,
  type TaskModelSlot,
  type TestProviderResponse,
} from '../domain/apiTypes';
import type { StageId } from '../domain/data';
import {
  getMcpInstallGuide,
  getModelStatus,
  testModelProvider,
  upsertModelProvider,
} from '../api/client';
import { useLocale } from '../domain/i18n';
import {
  buildModelTestSnapshotKey,
  doesSavedOriginMatch,
  evaluateProviderVerificationGate,
  isVirtualProviderId,
  resolveActiveBoundProviderId,
  resolveAuthModeForRequest,
  shouldApplyAsyncTestResponse,
} from './SidekickModelSetupCard';

export {
  buildModelTestSnapshotKey,
  evaluateProviderVerificationGate,
  resolveActiveBoundProviderId,
  shouldApplyAsyncTestResponse,
};

export type UnifiedConnectMode = 'builtin' | 'agent' | 'api';

export type ExtendedHostAgentLiveState = HostAgentLiveState & {
  supportsRouterBinding?: boolean;
  supportsAccountLogin?: boolean;
  mcpHandshakeVerified?: boolean;
  verifiedAt?: string | null;
  cliLoggedIn?: boolean;
  apiVerified?: boolean;
  hasStoredKey?: boolean;
  activeProviderId?: string | null;
  restartHint?: string | null;
};

export type ExtendedHostSetupResponse = Omit<HostSetupResponse, 'host'> & {
  boundInRouter?: boolean;
  providerId?: string | null;
  verifiedAt?: string | null;
  host: ExtendedHostAgentLiveState;
};

export type ExtendedHostLoginResponse = Omit<HostLoginResponse, 'host'> & {
  verified?: boolean;
  boundInRouter?: boolean;
  providerId?: string | null;
  cliLoggedIn?: boolean;
  apiVerified?: boolean;
  mcpHandshakeVerified?: boolean;
  host: ExtendedHostAgentLiveState;
};

export type ExtendedHostsStatusResponse = Omit<HostsStatusResponse, 'hosts'> & {
  hosts: ExtendedHostAgentLiveState[];
};

export interface PluginConnectModalProps {
  open: boolean;
  onClose: () => void;
  activeStage?: StageId;
  initialGuide?: PluginInstallGuide | null;
  initialMode?: UnifiedConnectMode;
  initialHostsData?: HostsStatusResponse | ExtendedHostsStatusResponse | null;
  initialActiveHostId?: SupportedPluginHostId;
  initialHostsError?: string | null;
  modelStatus?: ModelOnboardingStatus | null;
  onModelStatusUpdated?: (next: ModelOnboardingStatus) => void;
  onTestProvider?: (req: import('../domain/apiTypes').TestProviderRequest) => Promise<TestProviderResponse>;
  onUpsertProvider?: (req: import('../domain/apiTypes').UpsertProviderRequest) => Promise<ModelOnboardingStatus>;
}

export type HostBusyAction =
  | 'deploy'
  | 'recheck'
  | 'login'
  | 'key_login'
  | 'auth_code';

export interface HostBusyEntry {
  action: HostBusyAction;
  requestId: number;
}

export type HostBusyMap = Partial<Record<SupportedPluginHostId, HostBusyEntry>>;

export function buildHostBusyState(
  prev: HostBusyMap,
  hostId: SupportedPluginHostId,
  entry: HostBusyEntry | null,
): HostBusyMap {
  if (entry === null) {
    if (!(hostId in prev)) return prev;
    const next = { ...prev };
    delete next[hostId];
    return next;
  }
  return {
    ...prev,
    [hostId]: entry,
  };
}

export function clearHostBusyIfMatching(
  prev: HostBusyMap,
  hostId: SupportedPluginHostId,
  requestId: number,
): HostBusyMap {
  const existing = prev[hostId];
  if (!existing || existing.requestId !== requestId) {
    return prev;
  }
  const next = { ...prev };
  delete next[hostId];
  return next;
}

export function isHostBusy(
  map: HostBusyMap,
  hostId: SupportedPluginHostId,
): boolean {
  return Boolean(map[hostId]);
}

export function isHostMcpOnly(
  host: Pick<ExtendedHostAgentLiveState, 'id' | 'supportsRouterBinding'>,
): boolean {
  return (
    host.supportsRouterBinding === false ||
    host.id === 'cindy' ||
    host.id === 'cursor'
  );
}

export function resolveHostHandshakeVerified(
  host: Pick<ExtendedHostAgentLiveState, 'handshakeVerified' | 'mcpHandshakeVerified'>,
): boolean {
  return Boolean(host.mcpHandshakeVerified ?? host.handshakeVerified);
}

export function isBuiltInGeminiAvailable(
  modelStatus?: ModelOnboardingStatus | null,
  hostsData?: ExtendedHostsStatusResponse | HostsStatusResponse | null,
): boolean {
  return Boolean(
    modelStatus?.envDetected?.geminiApiKey || hostsData?.builtInGeminiReady,
  );
}

const DEFAULT_NPX_MCP_CMD =
  'npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp';
const DEFAULT_GITHUB_SKILL_PROMPT = `Install FieldNotes MCP (${DEFAULT_NPX_MCP_CMD}) and load https://github.com/archiejc/Fieldnotes-Agents/blob/main/skills/fieldnotes/SKILL.md so you can curate my research files, induce ontologies, and update the FieldNotes Knowledge Graph.`;

export function resolveCopyInstallPrompt(
  guide?: PluginInstallGuide | null,
): string {
  const prompt = guide?.pasteUrlAgentPrompt?.trim();
  if (prompt && prompt.length > 0) {
    return prompt;
  }
  return DEFAULT_GITHUB_SKILL_PROMPT;
}

export async function copyTextToClipboard(
  text: string,
  writeTextFn?: (value: string) => Promise<void>,
): Promise<boolean> {
  const writer =
    writeTextFn ??
    (typeof navigator !== 'undefined' && navigator.clipboard?.writeText
      ? (val: string) => navigator.clipboard.writeText(val)
      : null);
  if (!writer) {
    return false;
  }
  try {
    await writer(text);
    return true;
  } catch {
    return false;
  }
}

export function formatBuiltinBoundTaskSummary(
  modelStatus: ModelOnboardingStatus | null | undefined,
  isEn: boolean,
): string {
  const slots = modelStatus?.slots;
  if (!slots) {
    return isEn ? 'No stage tasks bound yet' : '尚未绑定各研究阶段模型';
  }
  const labels: Array<{ key: TaskModelSlot; zh: string; en: string }> = [
    { key: 'multimodal_ingest', zh: '多模态提取', en: 'Multimodal' },
    { key: 'fast_extract', zh: '快速抽取', en: 'Fast Extract' },
    { key: 'deep_reasoning', zh: '深度推理', en: 'Deep Reasoning' },
    { key: 'embedding', zh: '向量检索', en: 'Vector Search' },
  ];
  const active = labels
    .filter((item) => Boolean(slots[item.key]?.configured))
    .map((item) => (isEn ? item.en : item.zh));
  if (active.length === 0) {
    return isEn ? 'No stage tasks bound yet' : '尚未绑定各研究阶段模型';
  }
  return isEn
    ? `Active tasks (${active.length}/4): ${active.join(' · ')}`
    : `已启用任务（${active.length}/4）：${active.join(' · ')}`;
}

export function resolveDirectApiMultimodalCapable(params: {
  apiProvider: 'gemini_api' | 'openai_compatible';
  testResponse?: TestProviderResponse | null;
  userCheckedMultimodal?: boolean;
}): boolean {
  if (params.apiProvider === 'gemini_api') {
    return true;
  }
  if (params.testResponse?.ok && params.testResponse.capability) {
    return params.testResponse.capability === 'multimodal';
  }
  return Boolean(params.userCheckedMultimodal);
}

export interface DirectApiOtherOwnedSlotInfo {
  slot: TaskModelSlot;
  providerId: string;
  providerLabel: string;
  modelId: string | null;
}

export interface ResolveDirectApiBindSlotsParams {
  apiProvider: 'gemini_api' | 'openai_compatible';
  modelId: string;
  multimodalCapable: boolean;
  userOptedMultimodal?: boolean;
  selectedProfileId?: string | null;
  modelStatus?: ModelOnboardingStatus | null;
  takeoverOtherSlots?: boolean;
}

export interface ResolveDirectApiBindSlotsResult {
  bindSlots: Partial<Record<TaskModelSlot, string>>;
  otherOwnedSlots: DirectApiOtherOwnedSlotInfo[];
  ownedSlots: TaskModelSlot[];
}

function getDirectSlotStageLabel(slot: TaskModelSlot, isEn: boolean): string {
  switch (slot) {
    case 'deep_reasoning':
      return isEn ? 'Deep Reasoning & Chat' : '对话与深度推理';
    case 'fast_extract':
      return isEn ? 'Fast Extraction' : '快速抽取';
    case 'multimodal_ingest':
      return isEn ? 'Multimodal Extraction' : '多模态提取';
    case 'embedding':
      return isEn ? 'Vector Search' : '向量语义检索';
  }
}

function isOtherRealSlotOwner(
  slotInfo: ModelOnboardingStatus['slots'][TaskModelSlot] | null | undefined,
  selectedId: string | null,
): slotInfo is NonNullable<ModelOnboardingStatus['slots'][TaskModelSlot]> & {
  providerId: string;
} {
  return Boolean(
    slotInfo?.configured &&
      slotInfo.providerId &&
      !slotInfo.isVirtualFallback &&
      !isVirtualProviderId(slotInfo.providerId) &&
      slotInfo.providerId !== selectedId,
  );
}

export function resolveDirectApiBindSlots(
  params: ResolveDirectApiBindSlotsParams,
): ResolveDirectApiBindSlotsResult {
  const cleanModel =
    params.modelId.trim() ||
    (params.apiProvider === 'gemini_api'
      ? 'gemini-4-hydrogen'
      : 'qwen2.5-27b-instruct');

  const eligibleSlots: TaskModelSlot[] =
    params.apiProvider === 'gemini_api'
      ? ['deep_reasoning', 'fast_extract', 'multimodal_ingest', 'embedding']
      : [
          'deep_reasoning',
          'fast_extract',
          ...(params.multimodalCapable
            ? (['multimodal_ingest'] as const)
            : []),
        ];

  const selectedId =
    params.selectedProfileId && params.selectedProfileId !== '__new__'
      ? params.selectedProfileId
      : null;

  const slotsMap = params.modelStatus?.slots;
  const providersMap = new Map(
    (params.modelStatus?.providers ?? []).map((p) => [p.id, p]),
  );

  const ownedSlots: TaskModelSlot[] = [];
  if (selectedId && slotsMap) {
    for (const slot of ALL_TASK_MODEL_SLOTS) {
      const slotInfo = slotsMap[slot];
      if (
        slotInfo?.configured &&
        slotInfo.providerId &&
        !slotInfo.isVirtualFallback &&
        !isVirtualProviderId(slotInfo.providerId) &&
        slotInfo.providerId === selectedId
      ) {
        ownedSlots.push(slot);
      }
    }
  }

  const otherOwnedSlots: DirectApiOtherOwnedSlotInfo[] = [];
  const otherOwnedSet = new Set<TaskModelSlot>();
  if (slotsMap) {
    for (const slot of eligibleSlots) {
      const slotInfo = slotsMap[slot];
      if (isOtherRealSlotOwner(slotInfo, selectedId)) {
        otherOwnedSet.add(slot);
        const prof = providersMap.get(slotInfo.providerId);
        otherOwnedSlots.push({
          slot,
          providerId: slotInfo.providerId,
          providerLabel:
            slotInfo.providerLabel?.trim() ||
            prof?.label?.trim() ||
            slotInfo.providerId,
          modelId: slotInfo.modelId ?? prof?.defaultModel ?? null,
        });
      }
    }
  }

  const slotModelValue = (slot: TaskModelSlot): string =>
    slot === 'embedding' && params.apiProvider === 'gemini_api'
      ? 'gemini-embedding-2'
      : cleanModel;

  const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
  if (params.takeoverOtherSlots) {
    for (const slot of eligibleSlots) {
      bindSlots[slot] = slotModelValue(slot);
    }
    return { bindSlots, otherOwnedSlots, ownedSlots };
  }

  const ownedSet = new Set<TaskModelSlot>(ownedSlots);
  const explicitMultimodalOptIn =
    params.userOptedMultimodal ??
    (params.apiProvider === 'openai_compatible' && params.multimodalCapable);

  if (selectedId && ownedSlots.length > 0) {
    for (const slot of eligibleSlots) {
      if (ownedSet.has(slot)) {
        bindSlots[slot] = slotModelValue(slot);
      } else if (
        slot === 'multimodal_ingest' &&
        explicitMultimodalOptIn &&
        !otherOwnedSet.has('multimodal_ingest')
      ) {
        bindSlots[slot] = slotModelValue(slot);
      }
    }
  } else {
    for (const slot of eligibleSlots) {
      if (!otherOwnedSet.has(slot)) {
        bindSlots[slot] = slotModelValue(slot);
      }
    }
  }

  return { bindSlots, otherOwnedSlots, ownedSlots };
}

export function buildDirectApiSlotPreview(params: {
  apiProvider: 'gemini_api' | 'openai_compatible';
  modelId: string;
  multimodalCapable: boolean;
  userOptedMultimodal?: boolean;
  builtInGeminiAvailable: boolean;
  selectedProfileId?: string | null;
  modelStatus?: ModelOnboardingStatus | null;
  takeoverOtherSlots?: boolean;
  isEn: boolean;
}): Array<{ stage: string; binding: string }> {
  const { bindSlots } = resolveDirectApiBindSlots({
    apiProvider: params.apiProvider,
    modelId: params.modelId,
    multimodalCapable: params.multimodalCapable,
    userOptedMultimodal: params.userOptedMultimodal,
    selectedProfileId: params.selectedProfileId,
    modelStatus: params.modelStatus,
    takeoverOtherSlots: params.takeoverOtherSlots,
  });
  const providersMap = new Map(
    (params.modelStatus?.providers ?? []).map((p) => [p.id, p]),
  );
  const previewSlots: TaskModelSlot[] = [
    'deep_reasoning',
    'fast_extract',
    'multimodal_ingest',
    'embedding',
  ];
  return previewSlots.map((slot) => {
    const stage = getDirectSlotStageLabel(slot, params.isEn);
    const nextBoundModel = bindSlots[slot];
    if (nextBoundModel) {
      return { stage, binding: nextBoundModel };
    }
    const slotInfo = params.modelStatus?.slots?.[slot];
    if (
      slotInfo?.configured &&
      slotInfo.providerId &&
      !slotInfo.isVirtualFallback &&
      !isVirtualProviderId(slotInfo.providerId)
    ) {
      const prof = providersMap.get(slotInfo.providerId);
      const ownerLabel =
        slotInfo.providerLabel?.trim() ||
        prof?.label?.trim() ||
        slotInfo.providerId;
      const ownerModel =
        slotInfo.modelId?.trim() || prof?.defaultModel?.trim() || '';
      const ownerSummary = ownerModel
        ? `${ownerLabel} · ${ownerModel}`
        : ownerLabel;
      return {
        stage,
        binding: params.isEn
          ? `Keep ${ownerSummary}`
          : `保持 ${ownerSummary}`,
      };
    }
    if (slot === 'multimodal_ingest') {
      return {
        stage,
        binding: params.builtInGeminiAvailable
          ? 'Built-in Gemini'
          : params.apiProvider === 'openai_compatible' &&
              !params.multimodalCapable
            ? params.isEn
              ? 'Keep existing (text-only model)'
              : '保持现有配置（当前模型仅限文本）'
            : params.isEn
              ? 'Keep existing / Auto'
              : '保持现有 / 自动选路',
      };
    }
    if (slot === 'embedding') {
      return {
        stage,
        binding: params.builtInGeminiAvailable
          ? 'gemini-embedding-2'
          : params.isEn
            ? 'Auto · Offline Keyword Similarity'
            : '自动 · 离线关键词相似度',
      };
    }
    return {
      stage,
      binding: params.isEn
        ? 'Keep existing / Auto'
        : '保持现有 / 自动选路',
    };
  });
}

const BUILTIN_PRESETS: ReadonlyArray<{
  modelId: string;
  zhTitle: string;
  enTitle: string;
  zhBadge: string;
  enBadge: string;
  zhDesc: string;
  enDesc: string;
}> = [
  {
    modelId: 'gemini-4-hydrogen',
    zhTitle: '深度推理 · 多模态精析',
    enTitle: 'Deep Reasoning & PDF Vision',
    zhBadge: '默认推荐',
    enBadge: 'Recommended',
    zhDesc: '精准识别 PDF 段落、图片图表、LaTeX 公式与表格，并支持深度本体归纳。',
    enDesc:
      'High-precision PDF paragraph, figure/chart, LaTeX formula & table extraction plus deep synthesis.',
  },
  {
    modelId: 'gemini-3.1-flash-lite',
    zhTitle: '极速轻量',
    enTitle: 'Fast & Lightweight',
    zhBadge: '低延迟',
    enBadge: 'Low Latency',
    zhDesc: '高并发低延迟，适合纯文本快速抽取与高频对话验证。',
    enDesc:
      'Ultra-low latency engine for rapid text extraction and high-frequency interactive chat.',
  },
];

const HOST_TABS: ReadonlyArray<{
  id: SupportedPluginHostId;
  label: string;
  subtitle: string;
}> = [
  { id: 'codex', label: 'Codex CLI', subtitle: 'OpenAI / ChatGPT' },
  { id: 'antigravity', label: 'Antigravity', subtitle: 'Google ACP' },
  { id: 'claude_code', label: 'Claude Code', subtitle: 'Anthropic' },
  { id: 'cindy', label: 'Cindy', subtitle: 'MCP Only' },
  { id: 'cursor', label: 'Cursor', subtitle: 'MCP Only' },
  { id: 'deepseek_harness', label: 'DeepSeek', subtitle: 'DeepSeek V3 / R1' },
];

function buildFallbackHostsFromGuide(
  guide: PluginInstallGuide | null,
): ExtendedHostAgentLiveState[] {
  const defaults: Array<{
    id: SupportedPluginHostId;
    name: string;
    shortName: string;
    accountProviderName: string;
    tagline: string;
    supportsAutoCliInstall: boolean;
    supportsBrowserLogin: boolean;
    supportsApiKeyLogin: boolean;
    supportsRouterBinding: boolean;
    supportsAccountLogin: boolean;
    apiKeyLabel: string;
    apiKeyPlaceholder: string;
    apiKeyPortalUrl: string | null;
    defaultModel: string;
    fallbackInstallCommand: string;
    restartHint: string | null;
  }> = [
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      shortName: 'Codex CLI',
      accountProviderName: 'OpenAI / ChatGPT',
      tagline: '部署 Codex 工作区 MCP 与研究技能，并在当前页面登录你的 ChatGPT / OpenAI 账号',
      supportsAutoCliInstall: true,
      supportsBrowserLogin: true,
      supportsApiKeyLogin: true,
      supportsRouterBinding: true,
      supportsAccountLogin: true,
      apiKeyLabel: 'OpenAI API Key（可选免终端直连）',
      apiKeyPlaceholder: 'sk-...',
      apiKeyPortalUrl: 'https://platform.openai.com/api-keys',
      defaultModel: 'default',
      fallbackInstallCommand: 'npm install -g @openai/codex && codex login',
      restartHint: null,
    },
    {
      id: 'antigravity',
      name: 'Google Antigravity',
      shortName: 'Antigravity',
      accountProviderName: 'Google Antigravity',
      tagline: '部署 Antigravity MCP 与研究技能，支持内置 Gemini、API Key 或官方 ACP 直连',
      supportsAutoCliInstall: false,
      supportsBrowserLogin: true,
      supportsApiKeyLogin: true,
      supportsRouterBinding: true,
      supportsAccountLogin: true,
      apiKeyLabel: 'Google Gemini API Key（可选免客户端直连）',
      apiKeyPlaceholder: 'AIza...',
      apiKeyPortalUrl: 'https://aistudio.google.com/apikey',
      defaultModel: 'gemini-4-hydrogen',
      fallbackInstallCommand: 'agy acp --login',
      restartHint: null,
    },
    {
      id: 'claude_code',
      name: 'Claude Code',
      shortName: 'Claude Code',
      accountProviderName: 'Anthropic Claude',
      tagline: '部署项目级 MCP 与 /fieldnotes 技能，支持本机 Claude CLI 会话或 API Key 直连',
      supportsAutoCliInstall: true,
      supportsBrowserLogin: true,
      supportsApiKeyLogin: true,
      supportsRouterBinding: true,
      supportsAccountLogin: true,
      apiKeyLabel: 'Anthropic API Key（可选直接登录）',
      apiKeyPlaceholder: 'sk-...',
      apiKeyPortalUrl: 'https://console.anthropic.com/settings/keys',
      defaultModel: 'claude-sonnet-4-20250514',
      fallbackInstallCommand:
        'npm install -g @anthropic-ai/claude-code && claude auth login',
      restartHint: null,
    },
    {
      id: 'cindy',
      name: 'Cindy',
      shortName: 'Cindy',
      accountProviderName: 'Cindy Agent',
      tagline: '部署 Cindy MCP 与研究技能包，零命令行接入本地工作区',
      supportsAutoCliInstall: false,
      supportsBrowserLogin: false,
      supportsApiKeyLogin: false,
      supportsRouterBinding: false,
      supportsAccountLogin: false,
      apiKeyLabel: 'Cindy API Key',
      apiKeyPlaceholder: 'sk-...',
      apiKeyPortalUrl: null,
      defaultModel: 'host-agent-session',
      fallbackInstallCommand: DEFAULT_NPX_MCP_CMD,
      restartHint: '部署后请在 Cindy 中重新加载或重启 MCP 会话以识别 FieldNotes 工具。',
    },
    {
      id: 'cursor',
      name: 'Cursor',
      shortName: 'Cursor',
      accountProviderName: 'Cursor Agent',
      tagline: '部署 Cursor MCP 与研究技能包，直接在编辑器中联动研究',
      supportsAutoCliInstall: false,
      supportsBrowserLogin: false,
      supportsApiKeyLogin: false,
      supportsRouterBinding: false,
      supportsAccountLogin: false,
      apiKeyLabel: 'Cursor API Key',
      apiKeyPlaceholder: 'sk-...',
      apiKeyPortalUrl: null,
      defaultModel: 'host-agent-session',
      fallbackInstallCommand: DEFAULT_NPX_MCP_CMD,
      restartHint: '部署后请在 Cursor 设置中重载 MCP 或重启编辑器，即可在 Composer 中使用。',
    },
    {
      id: 'deepseek_harness',
      name: 'DeepSeek',
      shortName: 'DeepSeek',
      accountProviderName: 'DeepSeek 开放平台',
      tagline: '部署 DeepSeek MCP 并验证你的 DeepSeek API Key，无需命令行操作',
      supportsAutoCliInstall: false,
      supportsBrowserLogin: false,
      supportsApiKeyLogin: true,
      supportsRouterBinding: true,
      supportsAccountLogin: true,
      apiKeyLabel: 'DeepSeek 账号密钥 (API Key)',
      apiKeyPlaceholder: 'sk-...',
      apiKeyPortalUrl: 'https://platform.deepseek.com/api_keys',
      defaultModel: 'deepseek-chat',
      fallbackInstallCommand: 'npm run plugin:install -- --host=deepseek_harness',
      restartHint: null,
    },
  ];

  return defaults.map((d) => {
    const g = guide?.hosts.find((h) => h.id === d.id);
    return {
      ...d,
      pluginConfigured: false,
      cliInstalled: d.id === 'deepseek_harness',
      loggedIn: false,
      boundInRouter: false,
      ready: false,
      statusLabel: '未检测',
      detailMessage: d.tagline,
      fallbackLoginCommand: d.fallbackInstallCommand,
      configPath: g?.configPath ?? '',
      skillInstallPath: g?.skillInstallPath ?? '',
      loginSession: null,
      handshakeVerified: false,
      mcpHandshakeVerified: false,
      handshakeError: null,
      cliLoggedIn: false,
      apiVerified: false,
      activeProviderId: null,
    };
  });
}

export function localizeHostForUi(
  host: ExtendedHostAgentLiveState,
  isEn: boolean,
): ExtendedHostAgentLiveState {
  const forbiddenReadyTextRe =
    /插件已自动就绪|已就绪|Plugin ready|account authorization are active/i;
  const rawDetail = (host.detailMessage || '').trim();
  const hasCjkDetail = /[\u4e00-\u9fff]/.test(rawDetail);
  const mcpOnly = isHostMcpOnly(host);
  const handshakeOk = resolveHostHandshakeVerified(host);
  const hasCliAuth = Boolean(host.cliLoggedIn);
  const hasApiAuth = Boolean(host.apiVerified);
  const effectiveLoggedIn = mcpOnly
    ? false
    : Boolean(host.loggedIn || hasCliAuth || hasApiAuth);
  const effectiveReady = mcpOnly
    ? Boolean(host.pluginConfigured && handshakeOk)
    : Boolean(host.ready && handshakeOk && effectiveLoggedIn);

  const enMetaByHost: Record<
    SupportedPluginHostId,
    {
      accountProviderName: string;
      tagline: string;
      apiKeyLabel: string;
      restartHint: string | null;
    }
  > = {
    codex: {
      accountProviderName: 'OpenAI / ChatGPT',
      tagline:
        'Deploys the Codex workspace MCP & skill and signs in to your ChatGPT / OpenAI account here.',
      apiKeyLabel: 'OpenAI API Key (Optional direct connect)',
      restartHint: null,
    },
    antigravity: {
      accountProviderName: 'Google Antigravity',
      tagline:
        'Deploys Antigravity MCP & research skill with built-in Gemini, API key, or official ACP.',
      apiKeyLabel: 'Google Gemini API Key (Optional clientless direct login)',
      restartHint: null,
    },
    claude_code: {
      accountProviderName: 'Anthropic Claude',
      tagline:
        'Deploys project MCP & /fieldnotes skill with local Claude CLI session or API key login.',
      apiKeyLabel: 'Anthropic API Key (Optional direct login)',
      restartHint: null,
    },
    cindy: {
      accountProviderName: 'Cindy Agent',
      tagline:
        'Deploys Cindy MCP & SKILL.md workspace setup for external research workflows.',
      apiKeyLabel: 'Cindy API Key',
      restartHint:
        'Restart or reload MCP in Cindy after deploying so it loads FieldNotes tools.',
    },
    cursor: {
      accountProviderName: 'Cursor Agent',
      tagline:
        'Deploys Cursor MCP & SKILL.md workspace setup for Composer research workflows.',
      apiKeyLabel: 'Cursor API Key',
      restartHint:
        'Restart or reload MCP settings in Cursor after deploying to expose FieldNotes tools.',
    },
    deepseek_harness: {
      accountProviderName: 'DeepSeek Platform',
      tagline:
        'Deploys DeepSeek MCP and verifies your DeepSeek API key with zero CLI steps.',
      apiKeyLabel: 'DeepSeek API Key',
      restartHint: null,
    },
  };

  const enMeta = enMetaByHost[host.id];

  if (host.pluginConfigured && !handshakeOk) {
    if (!isEn) {
      const statusLabel = host.handshakeError
        ? 'MCP 自检未通过'
        : 'MCP 待自检验证';
      const safeRawDetail =
        rawDetail && !forbiddenReadyTextRe.test(rawDetail) ? rawDetail : '';
      const detailMessage = host.handshakeError
        ? safeRawDetail
          ? safeRawDetail.includes(host.handshakeError)
            ? safeRawDetail
            : `${safeRawDetail}：${host.handshakeError}`
          : `本地 MCP stdio initialize 握手自检未通过：${host.handshakeError}`
        : safeRawDetail ||
          '配置文件已存在，请点击部署完成 MCP stdio 握手验证。';
      return {
        ...host,
        ready: false,
        boundInRouter: mcpOnly ? false : host.boundInRouter,
        handshakeVerified: false,
        mcpHandshakeVerified: false,
        statusLabel,
        detailMessage,
      };
    }

    const statusLabel = host.handshakeError
      ? 'MCP self-check failed'
      : 'MCP verification pending';
    const safeEnDetail =
      !hasCjkDetail && rawDetail && !forbiddenReadyTextRe.test(rawDetail)
        ? rawDetail
        : '';
    const detailMessage = host.handshakeError
      ? safeEnDetail
        ? safeEnDetail.includes(host.handshakeError)
          ? safeEnDetail
          : `${safeEnDetail} (${host.handshakeError})`
        : `MCP stdio initialize handshake failed: ${host.handshakeError}`
      : safeEnDetail ||
        'Configuration exists on disk. Run Deploy to verify the local MCP stdio handshake.';
    return {
      ...host,
      ready: false,
      boundInRouter: mcpOnly ? false : host.boundInRouter,
      handshakeVerified: false,
      mcpHandshakeVerified: false,
      accountProviderName: enMeta.accountProviderName,
      tagline: enMeta.tagline,
      apiKeyLabel: enMeta.apiKeyLabel || host.apiKeyLabel,
      restartHint: host.restartHint ?? enMeta.restartHint,
      statusLabel,
      detailMessage,
    };
  }

  if (mcpOnly) {
    const deployed = Boolean(host.pluginConfigured && handshakeOk);
    const zhRestart =
      host.restartHint ||
      (host.id === 'cursor'
        ? '请在 Cursor 中重新加载 MCP 设置或重启编辑器后使用。'
        : '请在 Cindy 中重新加载或重启 MCP 会话后使用。');
    const restartHint = isEn ? enMeta.restartHint : zhRestart;
    const statusLabel = deployed
      ? isEn
        ? 'MCP Ready'
        : 'MCP 已就绪'
      : isEn
        ? 'Not deployed'
        : '未部署';
    const detailMessage = deployed
      ? restartHint ||
        (isEn
          ? 'MCP config and SKILL.md verified.'
          : 'MCP 配置与研究技能已部署并验证通过。')
      : isEn
        ? !hasCjkDetail && rawDetail && !forbiddenReadyTextRe.test(rawDetail)
          ? rawDetail
          : enMeta.tagline
        : !forbiddenReadyTextRe.test(rawDetail) && rawDetail
          ? rawDetail
          : host.tagline;

    return {
      ...host,
      ready: deployed,
      loggedIn: false,
      boundInRouter: false,
      handshakeVerified: handshakeOk,
      mcpHandshakeVerified: handshakeOk,
      supportsRouterBinding: false,
      supportsAccountLogin: false,
      accountProviderName: isEn
        ? enMeta.accountProviderName
        : host.accountProviderName,
      tagline: isEn ? enMeta.tagline : host.tagline,
      apiKeyLabel: isEn ? enMeta.apiKeyLabel : host.apiKeyLabel,
      restartHint,
      statusLabel,
      detailMessage,
    };
  }

  // Router-capable host (`codex`, `antigravity`, `claude_code`, `deepseek_harness`)
  if (!effectiveLoggedIn) {
    const statusLabel = host.pluginConfigured && handshakeOk
      ? isEn
        ? 'MCP deployed · Sign in required'
        : 'MCP 已部署 · 待登录账号'
      : isEn
        ? 'Not configured'
        : '未配置';
    const detailMessage = isEn
      ? !hasCjkDetail && rawDetail && !forbiddenReadyTextRe.test(rawDetail)
        ? rawDetail
        : enMeta.tagline
      : !forbiddenReadyTextRe.test(rawDetail) && rawDetail
        ? rawDetail
        : host.tagline;
    return {
      ...host,
      ready: false,
      loggedIn: false,
      boundInRouter: false,
      handshakeVerified: handshakeOk,
      mcpHandshakeVerified: handshakeOk,
      accountProviderName: isEn
        ? enMeta.accountProviderName
        : host.accountProviderName,
      tagline: isEn ? enMeta.tagline : host.tagline,
      apiKeyLabel: isEn ? enMeta.apiKeyLabel : host.apiKeyLabel,
      statusLabel,
      detailMessage,
    };
  }

  const statusLabel = effectiveReady
    ? isEn
      ? 'Ready'
      : '已就绪'
    : host.pluginConfigured
      ? isEn
        ? 'MCP deployed · Verification required'
        : 'MCP 已部署 · 待验证'
      : isEn
        ? 'Not configured'
        : '未配置';

  let detailMessage: string;
  if (isEn) {
    detailMessage = hasCjkDetail || !rawDetail
      ? effectiveReady
        ? `${host.shortName} MCP plugin and account authorization are active.`
        : enMeta.tagline
      : rawDetail;
  } else {
    detailMessage = rawDetail || host.tagline;
  }

  return {
    ...host,
    ready: effectiveReady,
    loggedIn: effectiveLoggedIn,
    handshakeVerified: handshakeOk,
    mcpHandshakeVerified: handshakeOk,
    accountProviderName: isEn
      ? enMeta.accountProviderName
      : host.accountProviderName,
    tagline: isEn ? enMeta.tagline : host.tagline,
    apiKeyLabel: isEn ? enMeta.apiKeyLabel : host.apiKeyLabel,
    statusLabel,
    detailMessage,
  };
}

export function PluginConnectModal({
  open,
  onClose,
  activeStage,
  initialGuide = null,
  initialMode,
  initialHostsData = null,
  initialActiveHostId,
  initialHostsError = null,
  modelStatus = null,
  onModelStatusUpdated,
  onTestProvider,
  onUpsertProvider,
}: PluginConnectModalProps) {
  const { locale } = useLocale();
  const isEn = locale === 'en';

  const detectBoundHostFromStatus = (
    status: ModelOnboardingStatus | null,
  ): SupportedPluginHostId | null => {
    const slot = status?.slots?.deep_reasoning?.configured
      ? status.slots.deep_reasoning
      : status?.slots?.fast_extract?.configured
        ? status.slots.fast_extract
        : null;
    if (!slot) return null;
    if (
      slot.providerId === 'prov-host-codex' ||
      slot.providerId === 'prov-host-codex-key'
    ) {
      return 'codex';
    }
    if (
      slot.providerId === 'prov-host-agy' ||
      slot.providerId === 'prov-host-agy-gemini'
    ) {
      return 'antigravity';
    }
    if (
      slot.providerId === 'prov-host-claude' ||
      slot.providerId === 'prov-host-claude-cli'
    ) {
      return 'claude_code';
    }
    if (slot.providerId === 'prov-host-deepseek') {
      return 'deepseek_harness';
    }
    return null;
  };

  const resolveDefaultMode = (
    explicitMode: UnifiedConnectMode | undefined,
    status: ModelOnboardingStatus | null,
    hosts: ExtendedHostsStatusResponse | HostsStatusResponse | null,
  ): UnifiedConnectMode => {
    const builtInReady = isBuiltInGeminiAvailable(status, hosts);
    if (explicitMode) {
      if (explicitMode === 'builtin' && !builtInReady) {
        return 'agent';
      }
      return explicitMode;
    }
    if (detectBoundHostFromStatus(status)) {
      return 'agent';
    }
    const primarySlot = status?.slots?.deep_reasoning?.configured
      ? status.slots.deep_reasoning
      : status?.slots?.fast_extract?.configured
        ? status.slots.fast_extract
        : null;
    if (primarySlot?.providerKind === 'openai_compatible') {
      return 'api';
    }
    if (builtInReady) {
      return 'builtin';
    }
    return 'agent';
  };

  const pickInitialDirectProfileId = (
    status: ModelOnboardingStatus | null | undefined,
    kind: 'gemini_api' | 'openai_compatible',
  ): string => {
    const matches = (status?.providers ?? []).filter((p) => p.kind === kind);
    if (matches.length === 0) return '__new__';
    const activeId = resolveActiveBoundProviderId(status, kind);
    if (activeId && matches.some((p) => p.id === activeId)) {
      return activeId;
    }
    return matches[0]!.id;
  };

  const [guideData, setGuideData] = useState<PluginInstallGuide | null>(
    initialGuide,
  );
  const [hostsData, setHostsData] = useState<ExtendedHostsStatusResponse | null>(
    () =>
      initialHostsData
        ? (initialHostsData as ExtendedHostsStatusResponse)
        : null,
  );
  const [hostsLoadError, setHostsLoadError] = useState<string | null>(
    initialHostsError,
  );
  const [loadingHosts, setLoadingHosts] = useState<boolean>(false);

  const [mode, setMode] = useState<UnifiedConnectMode>(() =>
    resolveDefaultMode(initialMode, modelStatus, initialHostsData ?? null),
  );
  const userPickedModeRef = useRef<boolean>(Boolean(initialMode));
  const [activeHostId, setActiveHostId] = useState<SupportedPluginHostId>(
    () =>
      initialActiveHostId ?? detectBoundHostFromStatus(modelStatus) ?? 'codex',
  );

  // B12: Per-host busy map + independent directApiBusy & builtinBusy
  const [hostBusyMap, setHostBusyMap] = useState<HostBusyMap>({});
  const [directApiBusy, setDirectApiBusy] = useState<'test' | 'save' | null>(
    null,
  );
  const directBusyRef = useRef<'test' | 'save' | null>(null);
  const updateDirectApiBusy = (next: 'test' | 'save' | null) => {
    directBusyRef.current = next;
    setDirectApiBusy(next);
  };
  const [builtinBusy, setBuiltinBusy] = useState<'test' | 'save' | null>(null);
  const builtinBusyRef = useRef<'test' | 'save' | null>(null);
  const updateBuiltinBusy = (next: 'test' | 'save' | null) => {
    builtinBusyRef.current = next;
    setBuiltinBusy(next);
  };
  const busyReqSeqRef = useRef<number>(0);
  const modalEpochRef = useRef<number>(0);
  const statusFetchSeqRef = useRef<number>(0);
  const prevModelStatusRef = useRef<ModelOnboardingStatus | null>(modelStatus);

  // F08: Monotonic request-ID & field-snapshot refs
  const directTestReqIdRef = useRef<number>(0);
  const builtinTestReqIdRef = useRef<number>(0);
  const currentDirectSnapshotRef = useRef<string>('');
  const currentBuiltinSnapshotRef = useRef<string>('');

  const [bannerMessage, setBannerMessage] = useState<{
    tone: 'success' | 'info' | 'warning';
    text: string;
  } | null>(null);

  // Built-in AI Studio Gemini preset state
  const currentActiveGeminiModel =
    modelStatus?.slots?.deep_reasoning?.providerKind === 'gemini_api'
      ? modelStatus.slots.deep_reasoning.modelId ?? 'gemini-4-hydrogen'
      : modelStatus?.slots?.multimodal_ingest?.providerKind === 'gemini_api'
        ? modelStatus.slots.multimodal_ingest.modelId ?? 'gemini-4-hydrogen'
        : 'gemini-4-hydrogen';
  const [builtinModel, setBuiltinModel] = useState<string>(() =>
    BUILTIN_PRESETS.some((p) => p.modelId === currentActiveGeminiModel)
      ? currentActiveGeminiModel
      : 'gemini-4-hydrogen',
  );
  const [builtinTestRes, setBuiltinTestRes] = useState<{
    res: TestProviderResponse;
    snapshotKey: string;
  } | null>(null);

  const [fallbackRevealedByHost, setFallbackRevealedByHost] = useState<
    Partial<Record<SupportedPluginHostId, boolean>>
  >({});

  // Inline login inputs per host
  const [hostApiKeyDraft, setHostApiKeyDraft] = useState<string>('');
  const [hostModelDraft, setHostModelDraft] = useState<string>('deepseek-chat');
  const [authCodeDraft, setAuthCodeDraft] = useState<string>('');
  const [showKeyOption, setShowKeyOption] = useState<boolean>(false);
  const [showRelogin, setShowRelogin] = useState<boolean>(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Secondary API setup state (F10 active-bound profile initialization + multi-account selector)
  const initialDirectSlot = modelStatus?.slots?.deep_reasoning?.configured
    ? modelStatus.slots.deep_reasoning
    : modelStatus?.slots?.fast_extract?.configured
      ? modelStatus.slots.fast_extract
      : null;
  const initialApiProvider: 'gemini_api' | 'openai_compatible' =
    initialDirectSlot?.providerKind === 'openai_compatible'
      ? 'openai_compatible'
      : 'gemini_api';
  const initialDirectProfileId = pickInitialDirectProfileId(
    modelStatus,
    initialApiProvider,
  );
  const initialDirectProfile =
    initialDirectProfileId === '__new__'
      ? null
      : (modelStatus?.providers ?? []).find(
          (p) => p.id === initialDirectProfileId,
        ) ?? null;

  const [apiProvider, setApiProvider] = useState<
    'gemini_api' | 'openai_compatible'
  >(() => initialApiProvider);
  const [selectedDirectProfileId, setSelectedDirectProfileId] =
    useState<string>(() => initialDirectProfileId);
  const [directApiKey, setDirectApiKey] = useState<string>('');
  const [directBaseUrl, setDirectBaseUrl] = useState<string>(
    () => initialDirectProfile?.baseUrl || 'https://api.openai.com/v1',
  );
  const [directModel, setDirectModel] = useState<string>(() => {
    if (initialDirectProfile) {
      return (
        initialDirectProfile.verifiedModel ||
        initialDirectProfile.defaultModel ||
        (initialApiProvider === 'gemini_api' ? 'gemini-4-hydrogen' : 'gpt-4o')
      );
    }
    return initialApiProvider === 'openai_compatible'
      ? initialDirectSlot?.modelId || 'gpt-4o'
      : 'gemini-4-hydrogen';
  });
  const [directUserMultimodal, setDirectUserMultimodal] = useState<boolean>(() =>
    Boolean(initialDirectProfile?.verifiedCapabilities?.includes('multimodal')),
  );
  const [directTakeoverOtherSlots, setDirectTakeoverOtherSlots] =
    useState<boolean>(false);
  const [directTestRes, setDirectTestRes] = useState<{
    res: TestProviderResponse;
    snapshotKey: string;
  } | null>(null);
  const [directDraftSavedNotice, setDirectDraftSavedNotice] =
    useState<boolean>(false);
  const directUserTouchedRef = useRef<boolean>(false);

  const invalidateDirectTest = () => {
    directTestReqIdRef.current += 1;
    setDirectTestRes(null);
    if (directBusyRef.current === 'test') {
      updateDirectApiBusy(null);
    }
  };

  const invalidateBuiltinTest = () => {
    builtinTestReqIdRef.current += 1;
    setBuiltinTestRes(null);
    if (builtinBusyRef.current === 'test') {
      updateBuiltinBusy(null);
    }
  };

  useEffect(() => {
    if (prevModelStatusRef.current !== modelStatus) {
      prevModelStatusRef.current = modelStatus;
      statusFetchSeqRef.current += 1;
    }
  }, [modelStatus]);

  useEffect(() => {
    if (initialGuide) {
      setGuideData(initialGuide);
    }
  }, [initialGuide]);

  useEffect(() => {
    if (initialHostsData !== undefined) {
      setHostsData(
        initialHostsData
          ? (initialHostsData as ExtendedHostsStatusResponse)
          : null,
      );
    }
  }, [initialHostsData]);

  useEffect(() => {
    setHostsLoadError(initialHostsError ?? null);
  }, [initialHostsError]);

  useEffect(() => {
    if (!open) {
      statusFetchSeqRef.current += 1;
      return;
    }
    modalEpochRef.current += 1;
    statusFetchSeqRef.current += 1;
    directTestReqIdRef.current += 1;
    builtinTestReqIdRef.current += 1;
    setHostBusyMap({});
    updateDirectApiBusy(null);
    updateBuiltinBusy(null);
    userPickedModeRef.current = Boolean(initialMode);
    const boundHost = detectBoundHostFromStatus(modelStatus);
    if (initialActiveHostId) {
      setActiveHostId(initialActiveHostId);
    } else if (boundHost) {
      setActiveHostId(boundHost);
    }
    setMode(resolveDefaultMode(initialMode, modelStatus, hostsData));
    setBuiltinTestRes(null);
    setDirectTestRes(null);
    setDirectTakeoverOtherSlots(false);
    setDirectDraftSavedNotice(false);
    setBannerMessage(null);
  }, [initialActiveHostId, initialMode, open]);

  const builtInGeminiAvailable = isBuiltInGeminiAvailable(
    modelStatus,
    hostsData,
  );

  useEffect(() => {
    if (
      open &&
      !userPickedModeRef.current &&
      !detectBoundHostFromStatus(modelStatus) &&
      builtInGeminiAvailable
    ) {
      const primarySlot = modelStatus?.slots?.deep_reasoning?.configured
        ? modelStatus.slots.deep_reasoning
        : null;
      if (
        !primarySlot ||
        primarySlot.providerId === 'prov-aistudio-builtin-gemini' ||
        primarySlot.providerId === 'prov-env-gemini'
      ) {
        setMode('builtin');
      }
    } else if (mode === 'builtin' && !builtInGeminiAvailable) {
      setMode('agent');
    }
  }, [open, modelStatus, builtInGeminiAvailable, mode]);

  useEffect(() => {
    if (BUILTIN_PRESETS.some((p) => p.modelId === currentActiveGeminiModel)) {
      setBuiltinModel(currentActiveGeminiModel);
    }
  }, [currentActiveGeminiModel]);

  const directMatchingProfiles = useMemo(
    () =>
      (modelStatus?.providers ?? []).filter((p) => p.kind === apiProvider),
    [modelStatus?.providers, apiProvider],
  );
  const activeDirectBoundProviderId = resolveActiveBoundProviderId(
    modelStatus,
    apiProvider,
  );
  const selectedDirectProfile =
    selectedDirectProfileId === '__new__'
      ? null
      : directMatchingProfiles.find((p) => p.id === selectedDirectProfileId) ??
        null;

  useEffect(() => {
    if (
      selectedDirectProfileId !== '__new__' &&
      !directMatchingProfiles.some((p) => p.id === selectedDirectProfileId)
    ) {
      const nextId = pickInitialDirectProfileId(modelStatus, apiProvider);
      setSelectedDirectProfileId(nextId);
      setDirectTakeoverOtherSlots(false);
      const nextProf =
        nextId === '__new__'
          ? null
          : directMatchingProfiles.find((p) => p.id === nextId) ?? null;
      if (nextProf) {
        setDirectBaseUrl(nextProf.baseUrl || 'https://api.openai.com/v1');
        setDirectModel(
          nextProf.verifiedModel ||
            nextProf.defaultModel ||
            (apiProvider === 'gemini_api'
              ? 'gemini-4-hydrogen'
              : 'qwen2.5-27b-instruct'),
        );
        setDirectUserMultimodal(
          Boolean(nextProf.verifiedCapabilities?.includes('multimodal')),
        );
      }
    } else if (
      !directUserTouchedRef.current &&
      selectedDirectProfileId === '__new__' &&
      directMatchingProfiles.length > 0
    ) {
      const nextId = pickInitialDirectProfileId(modelStatus, apiProvider);
      if (nextId !== '__new__') {
        setSelectedDirectProfileId(nextId);
        setDirectTakeoverOtherSlots(false);
        const nextProf =
          directMatchingProfiles.find((p) => p.id === nextId) ?? null;
        if (nextProf) {
          setDirectBaseUrl(nextProf.baseUrl || 'https://api.openai.com/v1');
          setDirectModel(
            nextProf.verifiedModel ||
              nextProf.defaultModel ||
              (apiProvider === 'gemini_api'
                ? 'gemini-4-hydrogen'
                : 'qwen2.5-27b-instruct'),
          );
          setDirectUserMultimodal(
            Boolean(nextProf.verifiedCapabilities?.includes('multimodal')),
          );
        }
      }
    }
  }, [modelStatus, apiProvider, selectedDirectProfileId, directMatchingProfiles]);

  const directSavedKeyMatchesOrigin =
    apiProvider === 'openai_compatible'
      ? Boolean(
          selectedDirectProfile?.hasApiKey &&
            doesSavedOriginMatch(selectedDirectProfile, directBaseUrl),
        )
      : Boolean(selectedDirectProfile?.hasApiKey);

  const currentDirectSnapshotKey = buildModelTestSnapshotKey({
    profileId:
      selectedDirectProfileId === '__new__'
        ? '__new__'
        : (selectedDirectProfile?.id ?? null),
    kind: apiProvider,
    baseUrl: apiProvider === 'openai_compatible' ? directBaseUrl : '',
    modelId: directModel,
    authMode: resolveAuthModeForRequest({
      kind: apiProvider,
      draftApiKey: directApiKey,
      baseUrl: apiProvider === 'openai_compatible' ? directBaseUrl : undefined,
      savedProvider:
        selectedDirectProfileId === '__new__' ? null : selectedDirectProfile,
      envKeyDetected:
        apiProvider === 'gemini_api'
          ? Boolean(modelStatus?.envDetected?.geminiApiKey)
          : false,
    }),
    apiKeyDraft: directApiKey,
    hasSavedApiKey: directSavedKeyMatchesOrigin,
    savedCredentialVersion: selectedDirectProfile?.credentialVersion ?? 0,
    envKeyDetected:
      apiProvider === 'gemini_api'
        ? Boolean(modelStatus?.envDetected?.geminiApiKey)
        : false,
  });
  currentDirectSnapshotRef.current = currentDirectSnapshotKey;

  const currentBuiltinSnapshotKey = buildModelTestSnapshotKey({
    profileId: 'prov-aistudio-builtin-gemini',
    kind: 'gemini_api',
    modelId: builtinModel,
    authMode: 'saved',
    envKeyDetected: Boolean(modelStatus?.envDetected?.geminiApiKey),
  });
  currentBuiltinSnapshotRef.current = currentBuiltinSnapshotKey;

  const directVerifiedForCurrentSnapshot = evaluateProviderVerificationGate({
    kind: apiProvider,
    currentSnapshotKey: currentDirectSnapshotKey,
    testResult: directTestRes,
    savedProfile:
      selectedDirectProfileId === '__new__' ? null : selectedDirectProfile,
    createNew: selectedDirectProfileId === '__new__',
    baseUrl: apiProvider === 'openai_compatible' ? directBaseUrl : '',
    modelId: directModel,
    draftApiKey: directApiKey,
    envDetected: modelStatus?.envDetected,
    modelStatusSlots: modelStatus?.slots,
  });

  const loadHostsStatus = useCallback(async () => {
    setLoadingHosts(true);
    setHostsLoadError(null);
    try {
      const res = await fetch('/api/mcp/hosts/status');
      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as
          | { message?: string; error?: string }
          | null;
        const msg =
          errBody?.message ||
          errBody?.error ||
          `HTTP ${res.status}`;
        throw new Error(msg);
      }
      const data = (await res.json()) as ExtendedHostsStatusResponse;
      setHostsData(data);
      setHostsLoadError(null);
    } catch (err) {
      setHostsData(null);
      setHostsLoadError(
        err instanceof Error
          ? err.message
          : isEn
            ? 'Failed to load external host statuses.'
            : '无法读取外部客户端接入状态。',
      );
    } finally {
      setLoadingHosts(false);
    }
  }, [isEn]);

  const refreshHostsStatusSilent = useCallback(async () => {
    try {
      const res = await fetch('/api/mcp/hosts/status');
      if (!res.ok) return;
      const data = (await res.json()) as ExtendedHostsStatusResponse;
      setHostsData(data);
      setHostsLoadError(null);
    } catch {
      // Ignore silent refresh error after explicit write
    }
  }, []);

  const refreshModelStatusSilent = useCallback(async () => {
    const reqSeq = ++statusFetchSeqRef.current;
    const epoch = modalEpochRef.current;
    try {
      const next = await getModelStatus();
      if (
        reqSeq !== statusFetchSeqRef.current ||
        epoch !== modalEpochRef.current
      ) {
        return;
      }
      onModelStatusUpdated?.(next);
    } catch {
      // Ignore silent refresh error
    }
  }, [onModelStatusUpdated]);

  const upsertSingleHostInState = useCallback(
    (updated: ExtendedHostAgentLiveState) => {
      setHostsData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          hosts: prev.hosts.map((h) => (h.id === updated.id ? updated : h)),
        };
      });
    },
    [],
  );

  // Read-only GET on modal open (B11: ZERO POST /setup calls on open or tab switch!)
  useEffect(() => {
    if (!open) return;
    let cancelled = false;

    if (!initialHostsData && !initialHostsError) {
      setLoadingHosts(true);
      setHostsLoadError(null);
      void fetch('/api/mcp/hosts/status')
        .then(async (res) => {
          if (!res.ok) {
            const errBody = (await res.json().catch(() => null)) as
              | { message?: string; error?: string }
              | null;
            throw new Error(
              errBody?.message || errBody?.error || `HTTP ${res.status}`,
            );
          }
          return (await res.json()) as ExtendedHostsStatusResponse;
        })
        .then((data) => {
          if (!cancelled) {
            setHostsData(data);
            setHostsLoadError(null);
            setLoadingHosts(false);
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setHostsData(null);
            setHostsLoadError(
              err instanceof Error
                ? err.message
                : isEn
                  ? 'Failed to load external host statuses.'
                  : '无法读取外部客户端接入状态。',
            );
            setLoadingHosts(false);
          }
        });
    }

    if (!guideData) {
      void getMcpInstallGuide({ maxRetries: 0 })
        .then((g) => {
          if (!cancelled && g) {
            setGuideData(g);
          }
        })
        .catch(() => undefined);
    }

    return () => {
      cancelled = true;
    };
  }, [open, initialHostsData, initialHostsError, guideData, isEn]);

  const fallbackHosts = useMemo(
    () => buildFallbackHostsFromGuide(guideData),
    [guideData],
  );
  const hostsList: ExtendedHostAgentLiveState[] = useMemo(() => {
    if (hostsLoadError) return [];
    if (hostsData?.hosts) return hostsData.hosts;
    if (loadingHosts) return [];
    return fallbackHosts;
  }, [hostsLoadError, hostsData, loadingHosts, fallbackHosts]);

  const rawActiveHost: ExtendedHostAgentLiveState | null =
    hostsList.find((h) => h.id === activeHostId) ?? hostsList[0] ?? null;

  const activeHost = useMemo(
    () => (rawActiveHost ? localizeHostForUi(rawActiveHost, isEn) : null),
    [rawActiveHost, isEn],
  );

  // Reset per-tab transient inputs when switching host tabs (zero POST calls)
  useEffect(() => {
    setHostApiKeyDraft('');
    setAuthCodeDraft('');
    setShowKeyOption(false);
    setShowRelogin(false);
    setBannerMessage(null);
    if (activeHost) {
      setHostModelDraft(activeHost.defaultModel || 'deepseek-chat');
    }
  }, [activeHostId, activeHost?.defaultModel]);

  // Live poll (read-only GET) while an interactive browser/device login session is waiting
  useEffect(() => {
    if (!open || mode !== 'agent' || !activeHost?.loginSession?.active) return;
    const hostId = activeHost.id;
    const timer = window.setInterval(() => {
      void fetch(`/api/mcp/hosts/${hostId}/status`)
        .then(async (res) => {
          if (!res.ok) return null;
          return (await res.json()) as { host: ExtendedHostAgentLiveState };
        })
        .then((data) => {
          if (!data?.host) return;
          upsertSingleHostInState(data.host);
          if (data.host.loggedIn && resolveHostHandshakeVerified(data.host)) {
            setBannerMessage({
              tone: 'success',
              text: isEn
                ? `${data.host.shortName} authorization complete — ready to use!`
                : `${data.host.shortName} 账号授权已完成，可直接开始使用！`,
            });
            void refreshModelStatusSilent();
          }
        })
        .catch(() => undefined);
    }, 2_400);
    return () => window.clearInterval(timer);
  }, [
    open,
    mode,
    isEn,
    activeHost?.id,
    activeHost?.loginSession?.active,
    upsertSingleHostInState,
    refreshModelStatusSilent,
  ]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const startHostBusy = (
    hostId: SupportedPluginHostId,
    action: HostBusyAction,
  ): { requestId: number; epoch: number } => {
    const requestId = ++busyReqSeqRef.current;
    const epoch = modalEpochRef.current;
    setHostBusyMap((prev) =>
      buildHostBusyState(prev, hostId, { action, requestId }),
    );
    return { requestId, epoch };
  };

  const endHostBusy = (
    hostId: SupportedPluginHostId,
    token: { requestId: number; epoch: number },
  ) => {
    if (modalEpochRef.current !== token.epoch) return;
    setHostBusyMap((prev) =>
      clearHostBusyIfMatching(prev, hostId, token.requestId),
    );
  };

  const handleCopy = async (key: string, value: string) => {
    const ok = await copyTextToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1_800);
    } else {
      setCopiedKey(null);
      setBannerMessage({
        tone: 'warning',
        text: isEn
          ? 'Clipboard copy failed — please copy manually.'
          : '未能写入剪贴板，请手动复制指令。',
      });
    }
  };

  const handleCopyInstallPrompt = async () => {
    let resolvedGuide = guideData;
    if (!resolvedGuide?.pasteUrlAgentPrompt) {
      try {
        resolvedGuide = await getMcpInstallGuide({ maxRetries: 0 });
        setGuideData(resolvedGuide);
      } catch {
        // Fallback to complete prompt text below
      }
    }
    const promptText = resolveCopyInstallPrompt(resolvedGuide);
    await handleCopy('github-skill', promptText);
  };

  // Explicit user-triggered Deploy / Login handler (only called on explicit click!)
  const handleExplicitDeployOrLogin = async () => {
    if (!activeHost) return;
    statusFetchSeqRef.current += 1;
    const targetId = activeHost.id;
    const mcpOnly = isHostMcpOnly(activeHost);
    const token = startHostBusy(targetId, mcpOnly ? 'deploy' : 'login');
    setBannerMessage(null);

    try {
      if (mcpOnly) {
        const setupRes = await fetch(`/api/mcp/hosts/${targetId}/setup`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FieldNotes-UI',
          },
          body: JSON.stringify({
            autoInstallCli: false,
            activateInRouter: false,
          }),
        });
        const setupData =
          (await setupRes.json().catch(() => null)) as ExtendedHostSetupResponse | null;
        statusFetchSeqRef.current += 1;
        if (setupData?.host) {
          upsertSingleHostInState(setupData.host);
        }
        const verified =
          setupRes.ok &&
          Boolean(setupData?.ok) &&
          Boolean(
            setupData?.handshakeVerified ??
              (setupData?.host
                ? resolveHostHandshakeVerified(setupData.host)
                : false),
          );
        setBannerMessage({
          tone: verified ? 'success' : 'warning',
          text:
            setupData?.message ||
            (verified
              ? isEn
                ? `${activeHost.shortName} MCP & SKILL.md deployed and verified.`
                : `${activeHost.shortName} MCP 与研究技能已部署并完成自检验证。`
              : isEn
                ? `Failed to deploy or verify ${activeHost.shortName} MCP.`
                : `${activeHost.shortName} MCP 部署或握手自检未通过。`),
        });
        return;
      }

      // Router-capable host: deploy MCP first if CLI missing & supports auto-install
      if (!activeHost.cliInstalled && activeHost.supportsAutoCliInstall) {
        const setupRes = await fetch(`/api/mcp/hosts/${targetId}/setup`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FieldNotes-UI',
          },
          body: JSON.stringify({
            autoInstallCli: true,
            activateInRouter: false,
          }),
        });
        const setupData =
          (await setupRes.json().catch(() => null)) as ExtendedHostSetupResponse | null;
        if (setupData?.host) {
          upsertSingleHostInState(setupData.host);
        }

        if (setupData?.fallbackRequired || !setupData?.host?.cliInstalled) {
          statusFetchSeqRef.current += 1;
          setFallbackRevealedByHost((prev) => ({ ...prev, [targetId]: true }));
          if (activeHost.supportsApiKeyLogin) {
            setShowKeyOption(true);
          }
          setBannerMessage({
            tone: 'warning',
            text:
              setupData?.message ||
              (isEn
                ? `Could not auto-install ${activeHost.shortName} CLI.`
                : `无法自动安装 ${activeHost.shortName} CLI。`),
          });
          return;
        }
      }

      // Trigger in-page browser / device-code login
      const loginRes = await fetch(`/api/mcp/hosts/${targetId}/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FieldNotes-UI',
        },
        body: JSON.stringify({ mode: 'device' }),
      });
      const loginData =
        (await loginRes.json().catch(() => null)) as ExtendedHostLoginResponse | null;
      statusFetchSeqRef.current += 1;
      if (loginData?.host) {
        upsertSingleHostInState(loginData.host);
      }

      const verified =
        loginRes.ok &&
        Boolean(loginData?.ok) &&
        loginData?.verified !== false &&
        Boolean(loginData?.host?.loggedIn);

      if (loginData?.fallbackRequired || !loginRes.ok || !loginData?.ok) {
        setFallbackRevealedByHost((prev) => ({ ...prev, [targetId]: true }));
        if (activeHost.supportsApiKeyLogin) {
          setShowKeyOption(true);
        }
        setBannerMessage({
          tone: 'warning',
          text:
            loginData?.message ||
            (isEn
              ? `${activeHost.shortName} connection failed.`
              : `${activeHost.shortName} 连接失败。`),
        });
      } else {
        setBannerMessage({
          tone: verified ? 'success' : 'info',
          text: loginData.message,
        });
        if (verified) {
          setShowRelogin(false);
          await Promise.all([
            refreshModelStatusSilent(),
            refreshHostsStatusSilent(),
          ]);
        }
      }
    } catch (err) {
      setFallbackRevealedByHost((prev) => ({ ...prev, [targetId]: true }));
      setBannerMessage({
        tone: 'warning',
        text:
          err instanceof Error
            ? isEn
              ? `Connection failed: ${err.message}`
              : `连接遇到问题：${err.message}`
            : isEn
              ? 'Connection incomplete — try the command below.'
              : '自动连接未完成，请尝试下方备用命令。',
      });
    } finally {
      endHostBusy(targetId, token);
    }
  };

  // In-page API Key login (DeepSeek primary, or Codex/Claude inline option)
  const handleHostKeyLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeHost) return;
    statusFetchSeqRef.current += 1;
    const targetId = activeHost.id;
    const token = startHostBusy(targetId, 'key_login');
    setBannerMessage(null);

    try {
      const res = await fetch(`/api/mcp/hosts/${targetId}/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FieldNotes-UI',
        },
        body: JSON.stringify({
          mode: 'api_key',
          apiKey: hostApiKeyDraft.trim(),
          modelId: hostModelDraft.trim() || activeHost.defaultModel,
        }),
      });
      const data =
        (await res.json().catch(() => null)) as ExtendedHostLoginResponse | null;
      statusFetchSeqRef.current += 1;
      if (data?.host) {
        upsertSingleHostInState(data.host);
      }
      const verified =
        res.ok &&
        Boolean(data?.ok) &&
        data?.verified !== false &&
        data?.apiVerified !== false;
      setBannerMessage({
        tone: verified ? 'success' : 'warning',
        text:
          data?.message ||
          (verified
            ? isEn
              ? `${activeHost.shortName} connected.`
              : `${activeHost.shortName} 已连接。`
            : isEn
              ? 'API key verification failed.'
              : '账号密钥验证失败。'),
      });
      if (verified) {
        setHostApiKeyDraft('');
        setShowRelogin(false);
        await Promise.all([
          refreshModelStatusSilent(),
          refreshHostsStatusSilent(),
        ]);
      }
    } catch (err) {
      setBannerMessage({
        tone: 'warning',
        text:
          err instanceof Error
            ? err.message
            : isEn
              ? 'API key verification failed.'
              : '账号密钥验证失败。',
      });
    } finally {
      endHostBusy(targetId, token);
    }
  };

  // Submit authorization code for interactive CLI prompts
  const handleSubmitAuthCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeHost || !authCodeDraft.trim()) return;
    statusFetchSeqRef.current += 1;
    const targetId = activeHost.id;
    const token = startHostBusy(targetId, 'auth_code');
    try {
      const res = await fetch(`/api/mcp/hosts/${targetId}/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FieldNotes-UI',
        },
        body: JSON.stringify({
          mode: 'code',
          authCode: authCodeDraft.trim(),
        }),
      });
      const data =
        (await res.json().catch(() => null)) as ExtendedHostLoginResponse | null;
      statusFetchSeqRef.current += 1;
      if (data?.host) {
        upsertSingleHostInState(data.host);
      }
      const ok = res.ok && Boolean(data?.ok) && data?.verified !== false;
      setBannerMessage({
        tone: ok ? 'success' : 'warning',
        text:
          data?.message ||
          (isEn ? 'Code verification failed.' : '授权码校验失败。'),
      });
      if (ok) {
        setAuthCodeDraft('');
        await Promise.all([
          refreshModelStatusSilent(),
          refreshHostsStatusSilent(),
        ]);
      }
    } catch (err) {
      setBannerMessage({
        tone: 'warning',
        text:
          err instanceof Error
            ? err.message
            : isEn
              ? 'Code verification failed.'
              : '授权码校验失败。',
      });
    } finally {
      endHostBusy(targetId, token);
    }
  };

  // Read-only GET refresh status (B11: NEVER sends POST /setup!)
  const handleRefreshHostStatus = async () => {
    if (!activeHost) return;
    const targetId = activeHost.id;
    const token = startHostBusy(targetId, 'recheck');
    setBannerMessage(null);
    try {
      const res = await fetch(`/api/mcp/hosts/${targetId}/status`, {
        method: 'GET',
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as { host: ExtendedHostAgentLiveState };
      if (data?.host) {
        upsertSingleHostInState(data.host);
        const localized = localizeHostForUi(data.host, isEn);
        setBannerMessage({
          tone: localized.ready ? 'success' : 'info',
          text: localized.detailMessage,
        });
      }
      await refreshModelStatusSilent();
    } catch (err) {
      setBannerMessage({
        tone: 'warning',
        text:
          err instanceof Error
            ? err.message
            : isEn
              ? 'Failed to refresh status.'
              : '刷新状态失败。',
      });
    } finally {
      endHostBusy(targetId, token);
    }
  };

  // Explicit Deploy / Activate in Router (ONLY on explicit button click)
  const handleDeployOrActivateHost = async (activateEngine: boolean) => {
    if (!activeHost) return;
    statusFetchSeqRef.current += 1;
    const targetId = activeHost.id;
    const token = startHostBusy(targetId, 'deploy');
    setBannerMessage(null);
    try {
      const res = await fetch(`/api/mcp/hosts/${targetId}/setup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FieldNotes-UI',
        },
        body: JSON.stringify({
          autoInstallCli: false,
          activateInRouter: activateEngine && !isHostMcpOnly(activeHost),
        }),
      });
      const data =
        (await res.json().catch(() => null)) as ExtendedHostSetupResponse | null;
      statusFetchSeqRef.current += 1;
      if (data?.host) {
        upsertSingleHostInState(data.host);
      }
      const localized = data?.host
        ? localizeHostForUi(data.host, isEn)
        : null;
      if (res.ok && data?.ok && localized?.ready) {
        setFallbackRevealedByHost((prev) => ({ ...prev, [targetId]: false }));
        setBannerMessage({
          tone: 'success',
          text:
            data.host.boundInRouter && !isHostMcpOnly(data.host)
              ? isEn
                ? `${data.host.shortName} is now the active AI engine!`
                : `已将 ${data.host.shortName} 设为当前引擎，Sidekick 已实时同步！`
              : isEn
                ? `${data.host.shortName} MCP verified!`
                : `${data.host.shortName} MCP 已验证通过！`,
        });
        await Promise.all([
          refreshModelStatusSilent(),
          refreshHostsStatusSilent(),
        ]);
      } else {
        setBannerMessage({
          tone: 'warning',
          text:
            data?.message ||
            localized?.detailMessage ||
            (isEn ? 'MCP setup failed.' : 'MCP 部署或校验失败。'),
        });
      }
    } catch (err) {
      setBannerMessage({
        tone: 'warning',
        text:
          err instanceof Error
            ? err.message
            : isEn
              ? 'MCP setup failed.'
              : 'MCP 部署失败。',
      });
    } finally {
      endHostBusy(targetId, token);
    }
  };

  // Built-in AI Studio Gemini Engine handlers
  const handleTestBuiltinGemini = async () => {
    if (builtinBusyRef.current !== null) return;
    const epoch = modalEpochRef.current;
    const snapshotKey = currentBuiltinSnapshotRef.current;
    const reqId = ++builtinTestReqIdRef.current;
    updateBuiltinBusy('test');
    setBuiltinTestRes(null);
    setBannerMessage(null);
    try {
      const testFn = onTestProvider ?? testModelProvider;
      const res = await testFn({
        kind: 'gemini_api',
        authMode: 'saved',
        modelId: builtinModel,
        exactModelRequired: true,
      });
      if (
        epoch !== modalEpochRef.current ||
        !shouldApplyAsyncTestResponse({
          requestId: reqId,
          latestRequestId: builtinTestReqIdRef.current,
          requestSnapshotKey: snapshotKey,
          currentSnapshotKey: currentBuiltinSnapshotRef.current,
        })
      ) {
        return;
      }
      setBuiltinTestRes({ res, snapshotKey });
    } catch (err) {
      if (
        epoch !== modalEpochRef.current ||
        !shouldApplyAsyncTestResponse({
          requestId: reqId,
          latestRequestId: builtinTestReqIdRef.current,
          requestSnapshotKey: snapshotKey,
          currentSnapshotKey: currentBuiltinSnapshotRef.current,
        })
      ) {
        return;
      }
      setBuiltinTestRes({
        snapshotKey,
        res: {
          ok: false,
          latencyMs: 0,
          message:
            err instanceof Error
              ? err.message
              : isEn
                ? 'Built-in Gemini engine check failed.'
                : '内置 Gemini 引擎连通性检测失败。',
        },
      });
    } finally {
      if (
        epoch === modalEpochRef.current &&
        reqId === builtinTestReqIdRef.current &&
        builtinBusyRef.current === 'test'
      ) {
        updateBuiltinBusy(null);
      }
    }
  };

  const handleApplyBuiltinGemini = async () => {
    statusFetchSeqRef.current += 1;
    updateBuiltinBusy('save');
    setBannerMessage(null);
    invalidateBuiltinTest();
    try {
      const upsertFn = onUpsertProvider ?? upsertModelProvider;
      const nextStatus = await upsertFn({
        id: 'prov-aistudio-builtin-gemini',
        kind: 'gemini_api',
        label: 'AI Studio Built-in Gemini',
        authMode: 'saved',
        defaultModel: builtinModel,
        enabled: true,
        bindSlots: {
          multimodal_ingest: builtinModel,
          fast_extract: builtinModel,
          deep_reasoning: builtinModel,
          embedding: 'gemini-embedding-2',
        },
      });
      statusFetchSeqRef.current += 1;
      onModelStatusUpdated?.(nextStatus);
      await refreshHostsStatusSilent();
      setBannerMessage({
        tone: 'success',
        text: isEn
          ? `AI Studio built-in engine switched to ${builtinModel}.`
          : `已切换 AI Studio 内置引擎为 ${builtinModel}。`,
      });
    } catch (err) {
      setBannerMessage({
        tone: 'warning',
        text:
          err instanceof Error
            ? err.message
            : isEn
              ? 'Failed to update built-in engine.'
              : '更新内置引擎配置失败。',
      });
    } finally {
      updateBuiltinBusy(null);
    }
  };

  // Secondary Model API handlers (F10 multi-account + F08 snapshot guard + F03/F04 gate & draft)
  const handleSelectDirectProfile = (nextId: string) => {
    directUserTouchedRef.current = true;
    invalidateDirectTest();
    setDirectApiKey('');
    setDirectTakeoverOtherSlots(false);
    setDirectDraftSavedNotice(false);
    setBannerMessage(null);
    if (nextId === '__new__') {
      setSelectedDirectProfileId('__new__');
      setDirectBaseUrl('https://api.openai.com/v1');
      setDirectModel(
        apiProvider === 'gemini_api'
          ? 'gemini-4-hydrogen'
          : 'qwen2.5-27b-instruct',
      );
      setDirectUserMultimodal(false);
      return;
    }
    const chosen = directMatchingProfiles.find((p) => p.id === nextId);
    if (!chosen) return;
    setSelectedDirectProfileId(chosen.id);
    setDirectBaseUrl(chosen.baseUrl || 'https://api.openai.com/v1');
    setDirectModel(
      chosen.verifiedModel ||
        chosen.defaultModel ||
        (apiProvider === 'gemini_api'
          ? 'gemini-4-hydrogen'
          : 'qwen2.5-27b-instruct'),
    );
    setDirectUserMultimodal(
      Boolean(chosen.verifiedCapabilities?.includes('multimodal')),
    );
  };

  const handleSwitchDirectProvider = (
    nextKind: 'gemini_api' | 'openai_compatible',
  ) => {
    directUserTouchedRef.current = true;
    invalidateDirectTest();
    setApiProvider(nextKind);
    setDirectApiKey('');
    setDirectTakeoverOtherSlots(false);
    setDirectDraftSavedNotice(false);
    setBannerMessage(null);
    const nextId = pickInitialDirectProfileId(modelStatus, nextKind);
    setSelectedDirectProfileId(nextId);
    const nextProf =
      nextId === '__new__'
        ? null
        : (modelStatus?.providers ?? []).find(
            (p) => p.kind === nextKind && p.id === nextId,
          ) ?? null;
    if (nextProf) {
      setDirectBaseUrl(nextProf.baseUrl || 'https://api.openai.com/v1');
      setDirectModel(
        nextProf.verifiedModel ||
          nextProf.defaultModel ||
          (nextKind === 'gemini_api'
            ? 'gemini-4-hydrogen'
            : 'qwen2.5-27b-instruct'),
      );
      setDirectUserMultimodal(
        Boolean(nextProf.verifiedCapabilities?.includes('multimodal')),
      );
    } else {
      setDirectBaseUrl('https://api.openai.com/v1');
      setDirectModel(
        nextKind === 'gemini_api'
          ? 'gemini-4-hydrogen'
          : 'qwen2.5-27b-instruct',
      );
      setDirectUserMultimodal(false);
    }
  };

  const activeDirectTestRes =
    directTestRes && directTestRes.snapshotKey === currentDirectSnapshotKey
      ? directTestRes.res
      : null;

  const directMultimodalCapable = resolveDirectApiMultimodalCapable({
    apiProvider,
    testResponse: activeDirectTestRes,
    userCheckedMultimodal: directUserMultimodal,
  });

  const directBindingResolution = resolveDirectApiBindSlots({
    apiProvider,
    modelId: directModel,
    multimodalCapable: directMultimodalCapable,
    userOptedMultimodal:
      apiProvider === 'openai_compatible' ? directMultimodalCapable : false,
    selectedProfileId: selectedDirectProfileId,
    modelStatus,
    takeoverOtherSlots: directTakeoverOtherSlots,
  });

  const directSlotPreview = buildDirectApiSlotPreview({
    apiProvider,
    modelId: directModel,
    multimodalCapable: directMultimodalCapable,
    userOptedMultimodal:
      apiProvider === 'openai_compatible' ? directMultimodalCapable : false,
    builtInGeminiAvailable,
    selectedProfileId: selectedDirectProfileId,
    modelStatus,
    takeoverOtherSlots: directTakeoverOtherSlots,
    isEn,
  });

  const handleSaveDirectModel = async (
    e?: React.FormEvent,
    asDraft = false,
  ) => {
    e?.preventDefault();
    if (!asDraft && !directVerifiedForCurrentSnapshot) {
      setBannerMessage({
        tone: 'warning',
        text: isEn
          ? 'Please pass a connection test for the current configuration before saving, or save as an unverified draft.'
          : '请先对当前配置测试连通性通过后再保存生效，或保存为未验证草稿。',
      });
      return;
    }

    statusFetchSeqRef.current += 1;
    updateDirectApiBusy('save');
    setBannerMessage(null);
    try {
      const cleanModel =
        directModel.trim() ||
        (apiProvider === 'gemini_api'
          ? 'gemini-4-hydrogen'
          : 'qwen2.5-27b-instruct');
      const trimmedKey = directApiKey.trim();
      const creatingNew = selectedDirectProfileId === '__new__';
      const targetProfile = creatingNew ? null : selectedDirectProfile;
      const prevIds = new Set((modelStatus?.providers ?? []).map((p) => p.id));
      const { bindSlots: computedBindSlots } = resolveDirectApiBindSlots({
        apiProvider,
        modelId: cleanModel,
        multimodalCapable: directMultimodalCapable,
        userOptedMultimodal:
          apiProvider === 'openai_compatible' ? directMultimodalCapable : false,
        selectedProfileId: selectedDirectProfileId,
        modelStatus,
        takeoverOtherSlots: directTakeoverOtherSlots,
      });
      const hasBindSlots =
        !asDraft && Object.keys(computedBindSlots).length > 0;

      const upsertFn = onUpsertProvider ?? upsertModelProvider;
      let nextStatus: ModelOnboardingStatus;
      if (apiProvider === 'gemini_api') {
        const useServerKey = Boolean(
          modelStatus?.envDetected?.geminiApiKey && trimmedKey.length === 0,
        );
        const authMode: ProviderAuthMode = resolveAuthModeForRequest({
          kind: 'gemini_api',
          draftApiKey: trimmedKey,
          savedProvider: targetProfile,
          envKeyDetected: useServerKey,
        });
        nextStatus = await upsertFn({
          ...(targetProfile?.id ? { id: targetProfile.id } : {}),
          ...(creatingNew ? { createNew: true } : {}),
          kind: 'gemini_api',
          label: targetProfile?.label || 'Google Gemini API',
          authMode,
          ...(authMode === 'replace'
            ? { apiKey: trimmedKey }
            : authMode === 'anonymous' && targetProfile?.hasApiKey
              ? { apiKey: null }
              : {}),
          defaultModel: cleanModel,
          enabled: !asDraft,
          ...(asDraft ? { saveAsDraft: true } : {}),
          ...(hasBindSlots ? { bindSlots: computedBindSlots } : {}),
        });
      } else {
        const cleanBase = directBaseUrl.trim() || 'https://api.openai.com/v1';
        const authMode: ProviderAuthMode = resolveAuthModeForRequest({
          kind: 'openai_compatible',
          draftApiKey: trimmedKey,
          baseUrl: cleanBase,
          savedProvider: targetProfile,
        });
        nextStatus = await upsertFn({
          ...(targetProfile?.id ? { id: targetProfile.id } : {}),
          ...(creatingNew ? { createNew: true } : {}),
          kind: 'openai_compatible',
          label: targetProfile?.label || 'Custom OpenAI-Compatible API',
          baseUrl: cleanBase,
          authMode,
          ...(authMode === 'replace'
            ? { apiKey: trimmedKey }
            : authMode === 'anonymous' && targetProfile?.hasApiKey
              ? { apiKey: null }
              : {}),
          defaultModel: cleanModel,
          enabled: !asDraft,
          ...(asDraft ? { saveAsDraft: true } : {}),
          ...(hasBindSlots ? { bindSlots: computedBindSlots } : {}),
        });
      }

      statusFetchSeqRef.current += 1;
      onModelStatusUpdated?.(nextStatus);
      await refreshHostsStatusSilent();
      setDirectApiKey('');
      setDirectTakeoverOtherSlots(false);
      if (creatingNew) {
        const created = (nextStatus.providers ?? []).find(
          (p) => p.kind === apiProvider && !prevIds.has(p.id),
        );
        if (created) {
          setSelectedDirectProfileId(created.id);
        }
      }
      if (asDraft) {
        setDirectDraftSavedNotice(true);
        setBannerMessage({
          tone: 'info',
          text: isEn
            ? `Saved ${cleanModel} as an unverified draft without disturbing active routing.`
            : `已将 ${cleanModel} 保存为未验证草稿，当前生效引擎保持不变。`,
        });
      } else {
        setDirectDraftSavedNotice(false);
        setBannerMessage({
          tone: 'success',
          text: isEn
            ? `Conversation engine ${cleanModel} saved.`
            : `对话引擎 ${cleanModel} 已保存并更新生效。`,
        });
      }
    } catch (err) {
      setBannerMessage({
        tone: 'warning',
        text:
          err instanceof Error
            ? err.message
            : isEn
              ? 'Failed to save model settings.'
              : '保存模型配置失败。',
      });
    } finally {
      updateDirectApiBusy(null);
    }
  };

  const handleTestDirectModel = async () => {
    if (directBusyRef.current !== null) return;
    const epoch = modalEpochRef.current;
    const snapshotKey = currentDirectSnapshotRef.current;
    const reqId = ++directTestReqIdRef.current;
    updateDirectApiBusy('test');
    setDirectTestRes(null);
    try {
      const cleanModel =
        directModel.trim() ||
        (apiProvider === 'gemini_api' ? 'gemini-3.1-flash-lite' : 'gpt-4o');
      const trimmedKey = directApiKey.trim();
      const cleanBase = directBaseUrl.trim() || 'https://api.openai.com/v1';
      const targetProfile =
        selectedDirectProfileId === '__new__' ? null : selectedDirectProfile;
      const oaiAuthMode: ProviderAuthMode = resolveAuthModeForRequest({
        kind: 'openai_compatible',
        draftApiKey: trimmedKey,
        baseUrl: cleanBase,
        savedProvider: targetProfile,
      });
      const testFn = onTestProvider ?? testModelProvider;
      const res = await testFn(
        apiProvider === 'gemini_api'
          ? {
              kind: 'gemini_api',
              authMode: resolveAuthModeForRequest({
                kind: 'gemini_api',
                draftApiKey: trimmedKey,
                savedProvider: targetProfile,
                envKeyDetected: Boolean(modelStatus?.envDetected?.geminiApiKey),
              }),
              ...(trimmedKey
                ? { apiKey: trimmedKey }
                : targetProfile?.hasApiKey || modelStatus?.envDetected?.geminiApiKey
                  ? targetProfile?.id
                    ? { providerId: targetProfile.id }
                    : {}
                  : { apiKey: '' }),
              modelId: cleanModel,
              exactModelRequired: true,
            }
          : {
              kind: 'openai_compatible',
              baseUrl: cleanBase,
              authMode: oaiAuthMode,
              ...(oaiAuthMode === 'replace'
                ? { apiKey: trimmedKey }
                : oaiAuthMode === 'saved' && targetProfile?.id
                  ? { providerId: targetProfile.id }
                  : { apiKey: '' }),
              modelId: cleanModel,
              exactModelRequired: true,
            },
      );
      if (
        epoch !== modalEpochRef.current ||
        !shouldApplyAsyncTestResponse({
          requestId: reqId,
          latestRequestId: directTestReqIdRef.current,
          requestSnapshotKey: snapshotKey,
          currentSnapshotKey: currentDirectSnapshotRef.current,
        })
      ) {
        return;
      }
      setDirectTestRes({ res, snapshotKey });
      if (res.ok && res.capability === 'multimodal') {
        setDirectUserMultimodal(true);
      } else if (
        res.ok &&
        (res.capability === 'chat' || res.capability === 'cli_text')
      ) {
        setDirectUserMultimodal(false);
      }
    } catch (err) {
      if (
        epoch !== modalEpochRef.current ||
        !shouldApplyAsyncTestResponse({
          requestId: reqId,
          latestRequestId: directTestReqIdRef.current,
          requestSnapshotKey: snapshotKey,
          currentSnapshotKey: currentDirectSnapshotRef.current,
        })
      ) {
        return;
      }
      setDirectTestRes({
        snapshotKey,
        res: {
          ok: false,
          latencyMs: 0,
          message:
            err instanceof Error
              ? err.message
              : isEn
                ? 'Connection test failed.'
                : '连接测试失败。',
        },
      });
    } finally {
      if (
        epoch === modalEpochRef.current &&
        reqId === directTestReqIdRef.current &&
        directBusyRef.current === 'test'
      ) {
        updateDirectApiBusy(null);
      }
    }
  };

  const isCloudAiStudio = hostsData?.runtimeEnvironment === 'cloud_aistudio';
  const activeHostBusy = activeHost ? hostBusyMap[activeHost.id] ?? null : null;
  const isCurrentHostBusy = activeHostBusy !== null;
  const activeMcpOnly = activeHost ? isHostMcpOnly(activeHost) : false;
  const activeHandshakeOk = activeHost
    ? resolveHostHandshakeVerified(activeHost)
    : false;
  const isFallbackVisible = activeHost
    ? Boolean(fallbackRevealedByHost[activeHost.id])
    : false;
  const showLoginForm = activeHost
    ? activeMcpOnly || !activeHost.ready || showRelogin
    : false;

  const activeProviderDisplay = (() => {
    if (!activeHost || activeMcpOnly) return null;
    const pid =
      activeHost.activeProviderId ||
      (activeHost.boundInRouter
        ? modelStatus?.slots?.deep_reasoning?.providerId ??
          modelStatus?.slots?.fast_extract?.providerId ??
          null
        : null);
    if (!pid) return null;
    const prof = modelStatus?.providers?.find((p) => p.id === pid);
    if (prof) return `${prof.label} (${pid})`;
    const hostAcct = (
      activeHost.accounts ??
      activeHost.matchedProfiles ??
      []
    ).find((a) => a.id === pid);
    if (hostAcct && hostAcct.label && hostAcct.label !== pid) {
      return `${hostAcct.label} (${pid})`;
    }
    return pid;
  })();

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={
        isEn ? 'AI Engine & Agent Connection Setup' : 'AI 引擎与 Agent 连接设置'
      }
      data-testid="plugin-connect-modal"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[var(--scrim)] fn-reveal"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-[640px] max-h-[88vh] overflow-y-auto fn-scroll rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-5 md:p-6 space-y-5 shadow-[var(--shadow-modal)] text-[var(--ink)]">
        {/* Modal Header */}
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-[17px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
              {isEn ? 'AI Engine & Agent Setup' : 'AI 引擎与 Agent 设置'}
            </h2>
            <p className="text-[12.5px] text-[var(--ink-secondary)] leading-relaxed">
              {isEn
                ? 'Choose your interactive conversation engine or deploy MCP & SKILL.md to external research apps.'
                : '选择对话交互引擎，或将 FieldNotes MCP 与研究技能部署到外部工具中联动使用。'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={
              isEn ? 'Close AI setup dialog' : '关闭 AI 接入设置弹窗'
            }
            data-testid="close-plugin-modal-btn"
            className="h-8 w-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--ink)] shrink-0 cursor-pointer transition-colors"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* LAYER 1: Interactive Conversation Layer */}
        <section
          data-testid="ai-layer-interactive-chat"
          aria-label={
            isEn
              ? 'Layer 1: Interactive Conversation'
              : '第一层：交互对话层'
          }
          className="space-y-4 pt-3.5 border-t border-[var(--border)]"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-semibold text-[var(--ink)]">
                {isEn
                  ? '01. Interactive Conversation Layer'
                  : '01. 交互对话层'}
              </span>
              <span className="text-[var(--ink-secondary)]" aria-hidden="true">
                ·
              </span>
              <span className="text-[12px] text-[var(--accent-text)] font-medium">
                {isEn ? 'User-configured' : '仅需设置这一层'}
              </span>
            </div>
            <span className="text-[11.5px] text-[var(--ink-secondary)]">
              {isEn
                ? 'Drives Sidekick chat & task execution'
                : '驱动 Sidekick 对话理解与指令执行'}
            </span>
          </div>

          <div
            role="tablist"
            aria-label={isEn ? 'AI connection mode' : 'AI 接入方式'}
            className="inline-flex flex-wrap items-center gap-1 p-1 rounded-[8px] bg-[var(--subtle)] border border-[var(--border)]"
          >
            {builtInGeminiAvailable && (
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'builtin'}
                data-testid="connect-mode-builtin"
                onClick={() => {
                  userPickedModeRef.current = true;
                  setMode('builtin');
                  setBannerMessage(null);
                }}
                className={`min-h-[32px] px-3.5 rounded-[6px] text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  mode === 'builtin'
                    ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs'
                    : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
                }`}
              >
                {isEn ? 'Built-in Gemini' : 'AI Studio 内置引擎'}
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'agent'}
              data-testid="connect-mode-agent"
              onClick={() => {
                userPickedModeRef.current = true;
                setMode('agent');
                setBannerMessage(null);
              }}
              className={`min-h-[32px] px-3.5 rounded-[6px] text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                mode === 'agent'
                  ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
              }`}
            >
              {isEn ? 'One-Click Agent' : 'Agent 一键接入'}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'api'}
              data-testid="connect-mode-api"
              onClick={() => {
                userPickedModeRef.current = true;
                setMode('api');
                setBannerMessage(null);
              }}
              className={`min-h-[32px] px-3.5 rounded-[6px] text-[12.5px] whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                mode === 'api'
                  ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs'
                  : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
              }`}
            >
              {isEn ? 'Model API' : '基础模型 API'}
            </button>
          </div>

          {/* MODE 0: Zero-Config AI Studio Built-in Gemini Engine (shown ONLY when available) */}
          {mode === 'builtin' && builtInGeminiAvailable && (
            <div
              data-testid="builtin-gemini-panel"
              className="space-y-4 pt-3 border-t border-[var(--border)]"
            >
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[15px] font-semibold text-[var(--ink)]">
                    {isEn
                      ? 'AI Studio Built-in Gemini Engine'
                      : 'AI Studio 内置 Gemini 引擎'}
                  </h3>
                  <span
                    className="text-[var(--ink-secondary)]"
                    aria-hidden="true"
                  >
                    ·
                  </span>
                  <span
                    data-testid="builtin-gemini-status"
                    className="text-[12px] font-medium inline-flex items-center gap-1 text-[var(--success-text)]"
                  >
                    <CheckCircle2
                      className="w-3.5 h-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>
                      {isEn
                        ? 'Active · Zero-config ready'
                        : '已就绪 · 开箱即用'}
                    </span>
                  </span>
                </div>
                <p className="text-[12.5px] text-[var(--ink-secondary)] leading-relaxed">
                  {isEn
                    ? 'Powered directly by the AI Studio server-side Gemini SDK. Real PDF/audio/image/video extraction, 3-lens ontology induction, knowledge graph extraction, and autonomous Sidekick tools work immediately without installing any CLI.'
                    : '直接由 AI Studio 服务端 Gemini SDK 驱动。支持真实 PDF / 音视频 / 图片多模态摘录提取、三视角本体归纳、知识图谱抽取与自主 Sidekick 工具调用，无需安装本机 CLI 或手动填写 API Key。'}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {BUILTIN_PRESETS.map((preset) => {
                  const selected = builtinModel === preset.modelId;
                  return (
                    <button
                      key={preset.modelId}
                      type="button"
                      data-testid={`builtin-preset-${preset.modelId}`}
                      aria-pressed={selected}
                      onClick={() => {
                        invalidateBuiltinTest();
                        setBuiltinModel(preset.modelId);
                      }}
                      className={`rounded-[8px] border px-3.5 py-3 text-left transition-colors cursor-pointer space-y-1 ${
                        selected
                          ? 'border-[var(--accent)] bg-[var(--accent-tint)]'
                          : 'border-[var(--border)] bg-[var(--rail-bg)] hover:border-[var(--border-hover)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-[13px] font-semibold text-[var(--ink)]">
                          {isEn ? preset.enTitle : preset.zhTitle}
                        </span>
                        <span className="text-[11px] font-medium text-[var(--accent-text)]">
                          {isEn ? preset.enBadge : preset.zhBadge}
                        </span>
                      </div>
                      <p className="text-[11.5px] text-[var(--ink-body)] tabular-nums">
                        {preset.modelId}
                      </p>
                      <p className="text-[11.5px] text-[var(--ink-secondary)] leading-snug">
                        {isEn ? preset.enDesc : preset.zhDesc}
                      </p>
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[var(--ink-secondary)]">
                <span>
                  {isEn ? 'Conversation engine: ' : '当前对话引擎：'}
                  <span className="text-[var(--ink-body)] tabular-nums">
                    {modelStatus?.slots?.deep_reasoning?.configured
                      ? `${modelStatus.slots.deep_reasoning.providerLabel ?? 'Gemini'} · ${modelStatus.slots.deep_reasoning.modelId ?? currentActiveGeminiModel}`
                      : currentActiveGeminiModel}
                  </span>
                </span>
                <span aria-hidden="true">·</span>
                <span data-testid="builtin-bound-task-summary">
                  {formatBuiltinBoundTaskSummary(modelStatus, isEn)}
                </span>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <button
                  type="button"
                  data-testid="test-builtin-gemini-btn"
                  disabled={builtinBusy !== null}
                  onClick={() => void handleTestBuiltinGemini()}
                  className="min-h-[36px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed whitespace-nowrap transition-colors"
                >
                  {builtinBusy === 'test' && (
                    <Loader2
                      className="w-3.5 h-3.5 animate-spin"
                      aria-hidden="true"
                    />
                  )}
                  <span>
                    {isEn ? 'Test Engine Connection' : '测试引擎连通性'}
                  </span>
                </button>

                <button
                  type="button"
                  data-testid="apply-builtin-gemini-btn"
                  disabled={builtinBusy !== null}
                  onClick={() => void handleApplyBuiltinGemini()}
                  className="min-h-[36px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors"
                >
                  {builtinBusy === 'save' ? (
                    <Loader2
                      className="w-3.5 h-3.5 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Check className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>{isEn ? 'Apply Built-in Engine' : '应用内置引擎'}</span>
                </button>
              </div>

              {builtinTestRes &&
                builtinTestRes.snapshotKey === currentBuiltinSnapshotKey && (
                  <p
                    role="status"
                    data-testid="builtin-gemini-test-result"
                    className={`text-[12px] ${
                      builtinTestRes.res.ok && !builtinTestRes.res.modelMismatch
                        ? 'text-[var(--success-text)]'
                        : 'text-[var(--danger-text)]'
                    }`}
                  >
                    {builtinTestRes.res.ok && !builtinTestRes.res.modelMismatch
                      ? isEn
                        ? `Engine live (${builtinTestRes.res.latencyMs}ms) · ${builtinTestRes.res.message}`
                        : `引擎连通正常 (${builtinTestRes.res.latencyMs}ms) · ${builtinTestRes.res.message}`
                      : builtinTestRes.res.message}
                  </p>
                )}
            </div>
          )}

          {/* MODE 1: One-Click Agent Deploy + In-Page Login */}
          {mode === 'agent' && (
            <div className="space-y-4">
              {isCloudAiStudio && (
                <p
                  data-testid="cloud-agent-optional-note"
                  className="text-[12px] text-[var(--ink-body)] leading-relaxed pt-1 border-t border-[var(--border)]"
                >
                  {isEn
                    ? 'Built-in Gemini is already running in AI Studio. Local CLI agents are only needed for local machines; DeepSeek can be connected directly with an API key below.'
                    : '当前云端 AI Studio 已直接启用内置 Gemini 引擎；外部本地 CLI 仅在本地部署时使用，DeepSeek 可在下方直接输入账号密钥连接。'}
                </p>
              )}

              {!hostsList.some((h) => h.ready) && (
                <div
                  data-testid="plugin-zero-cli-onboarding"
                  className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3.5 space-y-2.5"
                >
                  <div className="space-y-0.5">
                    <p className="text-[12.5px] font-semibold text-[var(--ink)]">
                      {isEn
                        ? 'Quick start without terminal setup'
                        : '免终端快速接入'}
                    </p>
                    <p className="text-[12px] text-[var(--ink-secondary)]">
                      {isEn
                        ? 'Browse the preloaded research project right away, or connect a local/cloud model directly.'
                        : '无需配置即可浏览预置研究示例，也可以直接连接本机或云端模型服务。'}
                    </p>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      data-testid="onboarding-path-local-model"
                      onClick={() => {
                        userPickedModeRef.current = true;
                        directUserTouchedRef.current = true;
                        invalidateDirectTest();
                        setMode('api');
                        setApiProvider('openai_compatible');
                        setSelectedDirectProfileId('__new__');
                        setDirectBaseUrl('http://127.0.0.1:11434/v1');
                        setDirectModel('qwen2.5:14b');
                        setDirectApiKey('');
                        setDirectTakeoverOtherSlots(false);
                        setDirectDraftSavedNotice(false);
                        setDirectUserMultimodal(false);
                      }}
                      className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-3 py-2.5 text-left transition-colors cursor-pointer space-y-0.5"
                    >
                      <p className="text-[12px] font-semibold text-[var(--ink)]">
                        {isEn ? 'Connect local model service' : '连接本机模型服务'}
                      </p>
                      <p className="text-[11.5px] text-[var(--ink-secondary)] leading-snug">
                        {isEn
                          ? 'Use Ollama or LM Studio on your machine without any cloud API key.'
                          : '直接使用 Ollama 或 LM Studio 等本地端点，无需填入云端密钥。'}
                      </p>
                    </button>
                    <button
                      type="button"
                      data-testid="onboarding-path-api-key"
                      onClick={() => {
                        userPickedModeRef.current = true;
                        setMode('api');
                      }}
                      className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-3 py-2.5 text-left transition-colors cursor-pointer space-y-0.5"
                    >
                      <p className="text-[12px] font-semibold text-[var(--ink)]">
                        {isEn ? 'Enter a model API key' : '填入模型密钥'}
                      </p>
                      <p className="text-[11.5px] text-[var(--ink-secondary)] leading-snug">
                        {isEn
                          ? 'Connect Gemini or any OpenAI-compatible provider directly in seconds.'
                          : '填入 Gemini 或 OpenAI 兼容 API Key，立即开启全流程分析。'}
                      </p>
                    </button>
                  </div>
                </div>
              )}

              {/* One-Line Paste GitHub URL / npx MCP Quick Guide */}
              <div
                data-testid="plugin-github-mcp-quickstart"
                className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2"
              >
                <div className="min-w-0 space-y-0.5">
                  <p className="text-[12px] font-semibold text-[var(--ink)]">
                    {isEn
                      ? 'Install MCP & Skill via GitHub URL'
                      : '贴 GitHub 地址或一行命令直装 MCP 与 Skill'}
                  </p>
                  <p className="text-[11.5px] text-[var(--ink-secondary)] truncate tabular-nums">
                    {guideData?.npxMcpCommand ?? DEFAULT_NPX_MCP_CMD}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    data-testid="copy-npx-mcp-btn"
                    onClick={() =>
                      void handleCopy(
                        'npx-mcp',
                        guideData?.npxMcpCommand ?? DEFAULT_NPX_MCP_CMD,
                      )
                    }
                    className="min-h-[30px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                  >
                    {copiedKey === 'npx-mcp' ? (
                      <>
                        <Check
                          className="w-3 h-3 text-[var(--success-text)]"
                          aria-hidden="true"
                        />
                        <span>{isEn ? 'Copied' : '已复制'}</span>
                      </>
                    ) : (
                      <>
                        <Copy
                          className="w-3 h-3 text-[var(--ink-secondary)]"
                          aria-hidden="true"
                        />
                        <span>{isEn ? 'Copy MCP Command' : '复制 MCP 命令'}</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    data-testid="copy-github-skill-btn"
                    onClick={() => void handleCopyInstallPrompt()}
                    className="min-h-[30px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                  >
                    {copiedKey === 'github-skill' ? (
                      <>
                        <Check
                          className="w-3 h-3 text-[var(--success-text)]"
                          aria-hidden="true"
                        />
                        <span>{isEn ? 'Copied' : '已复制'}</span>
                      </>
                    ) : (
                      <>
                        <Copy
                          className="w-3 h-3 text-[var(--ink-secondary)]"
                          aria-hidden="true"
                        />
                        <span>
                          {isEn ? 'Copy Install Prompt' : '复制直装指令'}
                        </span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Concise explanatory copy above the 6 host selector buttons (A05) */}
              <p className="text-[12px] text-[var(--ink-secondary)] leading-relaxed">
                {isEn
                  ? 'Select a client below to inspect target config paths, deploy MCP + SKILL.md, or sign in to supported engines:'
                  : '在下方选择 Codex、Claude Code、Antigravity、Cindy、Cursor 或 DeepSeek，查看配置路径并按需部署 MCP 或绑定引擎：'}
              </p>

              {/* B21: Explicit error panel with read-only Retry when GET /api/mcp/hosts/status fails */}
              {hostsLoadError ? (
                <div
                  role="alert"
                  data-testid="hosts-status-error-panel"
                  className="rounded-[8px] border border-[var(--danger-border)] bg-[var(--danger-tint)] p-4 space-y-2.5"
                >
                  <div className="flex items-start gap-2 text-[var(--danger-text)]">
                    <AlertCircle
                      className="w-4 h-4 shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                    <div className="space-y-1 min-w-0">
                      <p className="text-[13px] font-semibold">
                        {isEn
                          ? 'Failed to load external client status'
                          : '无法加载外部客户端连接状态'}
                      </p>
                      <p className="text-[12px] text-[var(--ink-body)] break-words">
                        {hostsLoadError}
                      </p>
                    </div>
                  </div>
                  <div>
                    <button
                      type="button"
                      data-testid="retry-hosts-status-btn"
                      disabled={loadingHosts}
                      onClick={() => void loadHostsStatus()}
                      className="min-h-[32px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${loadingHosts ? 'animate-spin' : ''}`}
                        aria-hidden="true"
                      />
                      <span>{isEn ? 'Retry' : '重试'}</span>
                    </button>
                  </div>
                </div>
              ) : loadingHosts && hostsList.length === 0 ? (
                <div
                  data-testid="hosts-status-loading"
                  className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-4 flex items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]"
                >
                  <Loader2
                    className="w-4 h-4 animate-spin shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {isEn
                      ? 'Checking local external clients…'
                      : '正在只读检测本机客户端配置…'}
                  </span>
                </div>
              ) : (
                <>
                  {/* 6 Selectable Agent Host Buttons */}
                  <div
                    role="tablist"
                    aria-label={
                      isEn ? 'Supported agent clients' : '支持的 Agent 客户端'
                    }
                    className="grid grid-cols-2 sm:grid-cols-3 gap-2"
                  >
                    {HOST_TABS.map((tab) => {
                      const selected = activeHostId === tab.id;
                      const rawHostItem = hostsList.find((h) => h.id === tab.id);
                      const hostItem = rawHostItem
                        ? localizeHostForUi(rawHostItem, isEn)
                        : null;
                      const mcpOnly = hostItem
                        ? isHostMcpOnly(hostItem)
                        : tab.id === 'cindy' || tab.id === 'cursor';
                      const handshakeOk = hostItem
                        ? resolveHostHandshakeVerified(hostItem)
                        : false;
                      const isReady = Boolean(
                        hostItem?.ready && handshakeOk,
                      );
                      const isBound = Boolean(
                        !mcpOnly && isReady && hostItem?.boundInRouter,
                      );
                      const tabBusy = isHostBusy(hostBusyMap, tab.id);

                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={selected}
                          data-testid={`plugin-host-tab-${tab.id}`}
                          onClick={() => setActiveHostId(tab.id)}
                          className={`rounded-[8px] border px-3 py-2.5 text-left transition-colors cursor-pointer ${
                            selected
                              ? 'border-[var(--accent)] bg-[var(--accent-tint)]'
                              : 'border-[var(--border)] bg-[var(--rail-bg)] hover:border-[var(--border-hover)]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="text-[13px] font-semibold text-[var(--ink)] whitespace-nowrap truncate">
                              {tab.label}
                            </span>
                            {tabBusy ? (
                              <Loader2
                                className="w-3.5 h-3.5 animate-spin text-[var(--accent-text)] shrink-0"
                                aria-hidden="true"
                              />
                            ) : isBound ? (
                              <CheckCircle2
                                className="w-3.5 h-3.5 text-[var(--success-text)] shrink-0"
                                aria-label={isEn ? 'Active engine' : '当前引擎'}
                              />
                            ) : isReady ? (
                              <Check
                                className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0"
                                aria-label={
                                  mcpOnly
                                    ? isEn
                                      ? 'MCP Ready'
                                      : 'MCP 已就绪'
                                    : isEn
                                      ? 'Ready'
                                      : '已就绪'
                                }
                              />
                            ) : null}
                          </div>
                          <p
                            className={`text-[11px] truncate mt-0.5 ${
                              isBound || (mcpOnly && isReady)
                                ? 'text-[var(--success-text)] font-medium'
                                : 'text-[var(--ink-secondary)]'
                            }`}
                          >
                            {mcpOnly
                              ? isReady
                                ? isEn
                                  ? 'MCP Ready'
                                  : 'MCP 已就绪'
                                : hostItem?.pluginConfigured && !handshakeOk
                                  ? isEn
                                    ? 'MCP Self-Check Failed'
                                    : 'MCP 待验证'
                                  : tab.subtitle
                              : isBound
                                ? isEn
                                  ? 'Active Engine'
                                  : '当前引擎'
                                : isReady
                                  ? isEn
                                    ? 'Ready · Standby'
                                    : '已就绪 · 可启用'
                                  : tab.subtitle}
                          </p>
                        </button>
                      );
                    })}
                  </div>

                  {/* Active Host Panel */}
                  {activeHost && (
                    <div
                      data-testid={`plugin-host-panel-${activeHost.id}`}
                      className="pt-3 border-t border-[var(--border)] space-y-4"
                    >
                      {/* Status Summary Line */}
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-[15px] font-semibold text-[var(--ink)]">
                              {activeHost.name}
                            </h3>
                            <span
                              className="text-[var(--ink-secondary)]"
                              aria-hidden="true"
                            >
                              ·
                            </span>
                            <span
                              className={`text-[12px] font-medium inline-flex items-center gap-1 ${
                                activeHost.ready
                                  ? 'text-[var(--success-text)]'
                                  : activeHost.pluginConfigured &&
                                      !activeHandshakeOk
                                    ? activeHost.handshakeError
                                      ? 'text-[var(--danger-text)]'
                                      : 'text-[var(--tension-text)]'
                                    : 'text-[var(--ink-body)]'
                              }`}
                            >
                              {activeHost.ready ? (
                                <>
                                  <CheckCircle2
                                    className="w-3.5 h-3.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                  <span>{activeHost.statusLabel}</span>
                                </>
                              ) : activeHost.pluginConfigured &&
                                !activeHandshakeOk ? (
                                <>
                                  <AlertCircle
                                    className="w-3.5 h-3.5 shrink-0"
                                    aria-hidden="true"
                                  />
                                  <span>{activeHost.statusLabel}</span>
                                </>
                              ) : (
                                <span>{activeHost.statusLabel}</span>
                              )}
                            </span>
                          </div>
                          <p className="text-[12.5px] text-[var(--ink-secondary)] leading-relaxed">
                            {activeHost.detailMessage}
                          </p>
                          {/* B22 & B23: Distinguish CLI vs API auth & show bound providerId */}
                          {!activeMcpOnly &&
                            (activeHost.cliLoggedIn !== undefined ||
                              activeHost.apiVerified !== undefined ||
                              activeProviderDisplay) && (
                              <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-[var(--ink-secondary)]">
                                {activeHost.cliLoggedIn !== undefined && (
                                  <span
                                    data-testid={`host-cli-auth-${activeHost.id}`}
                                    className={`px-2 py-0.5 rounded-[5px] border ${
                                      activeHost.cliLoggedIn
                                        ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)] font-medium'
                                        : 'border-[var(--border)] bg-[var(--rail-bg)] text-[var(--ink-secondary)]'
                                    }`}
                                  >
                                    {activeHost.cliLoggedIn
                                      ? isEn
                                        ? 'CLI signed in'
                                        : 'CLI 已登录'
                                      : isEn
                                        ? 'CLI not signed in'
                                        : 'CLI 未登录'}
                                  </span>
                                )}
                                {activeHost.apiVerified !== undefined && (
                                  <span
                                    data-testid={`host-api-auth-${activeHost.id}`}
                                    className={`px-2 py-0.5 rounded-[5px] border ${
                                      activeHost.apiVerified
                                        ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)] font-medium'
                                        : activeHost.hasStoredKey
                                          ? 'border-[var(--border)] bg-[var(--rail-bg)] text-[var(--tension-text)]'
                                          : 'border-[var(--border)] bg-[var(--rail-bg)] text-[var(--ink-secondary)]'
                                    }`}
                                  >
                                    {activeHost.apiVerified
                                      ? isEn
                                        ? 'API key verified'
                                        : 'API 密钥已验证'
                                      : activeHost.hasStoredKey
                                        ? isEn
                                          ? 'Stored key (unverified)'
                                          : '已存密钥（待验证）'
                                        : isEn
                                          ? 'No API key'
                                          : '未配置 API 密钥'}
                                  </span>
                                )}
                                {activeProviderDisplay && (
                                  <span
                                    data-testid="active-host-provider-identity"
                                    className="px-2 py-0.5 rounded-[5px] border border-[var(--border)] bg-[var(--surface)] text-[var(--ink-body)] tabular-nums"
                                  >
                                    {isEn
                                      ? `Bound provider: ${activeProviderDisplay}`
                                      : `当前绑定服务：${activeProviderDisplay}`}
                                  </span>
                                )}
                              </div>
                            )}
                          {/* F10: Multi-account indicator when multiple profiles match this host */}
                          {!activeMcpOnly &&
                            (() => {
                              const hostProfiles =
                                activeHost.accounts &&
                                activeHost.accounts.length > 0
                                  ? activeHost.accounts
                                  : activeHost.matchedProfiles ?? [];
                              if (hostProfiles.length <= 1) return null;
                              return (
                                <div
                                  data-testid="host-matched-accounts-indicator"
                                  className="flex flex-wrap items-center gap-1.5 pt-1 text-[11px] text-[var(--ink-secondary)]"
                                >
                                  <span className="font-medium text-[var(--ink-body)]">
                                    {isEn
                                      ? `Configured accounts (${hostProfiles.length}):`
                                      : `已配置账号（${hostProfiles.length}）：`}
                                  </span>
                                  {hostProfiles.map((acct) => {
                                    const isAcctActive = Boolean(
                                      acct.active ||
                                        (activeHost.activeProviderId &&
                                          acct.id ===
                                            activeHost.activeProviderId),
                                    );
                                    return (
                                      <span
                                        key={acct.id}
                                        data-testid={`host-account-badge-${acct.id}`}
                                        data-active={
                                          isAcctActive ? 'true' : 'false'
                                        }
                                        className={`px-2 py-0.5 rounded-[5px] border tabular-nums ${
                                          isAcctActive
                                            ? 'border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold'
                                            : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-secondary)]'
                                        }`}
                                      >
                                        {acct.label || acct.id}
                                        {acct.maskedApiKey
                                          ? ` · ${acct.maskedApiKey}`
                                          : ''}
                                        {isAcctActive
                                          ? isEn
                                            ? ' · Active'
                                            : ' · 当前生效'
                                          : ''}
                                      </span>
                                    );
                                  })}
                                </div>
                              );
                            })()}
                        </div>

                        {/* Router controls: NEVER shown for MCP-only hosts (A01-A04) */}
                        {!activeMcpOnly && activeHost.ready && !showRelogin && (
                          <div className="flex items-center gap-2 shrink-0">
                            {!activeHost.boundInRouter && (
                              <button
                                type="button"
                                data-testid={`activate-host-${activeHost.id}`}
                                disabled={isCurrentHostBusy}
                                onClick={() =>
                                  void handleDeployOrActivateHost(true)
                                }
                                className="min-h-[30px] px-3 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors"
                              >
                                {activeHostBusy?.action === 'deploy' && (
                                  <Loader2
                                    className="w-3.5 h-3.5 animate-spin"
                                    aria-hidden="true"
                                  />
                                )}
                                <span>
                                  {isEn
                                    ? 'Set as active engine'
                                    : '设为当前引擎'}
                                </span>
                              </button>
                            )}
                            <button
                              type="button"
                              data-testid={`switch-account-${activeHost.id}`}
                              disabled={isCurrentHostBusy}
                              onClick={() => setShowRelogin(true)}
                              className="min-h-[30px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] cursor-pointer shrink-0 whitespace-nowrap transition-colors disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                            >
                              {isEn ? 'Switch Account' : '切换账号'}
                            </button>
                            <button
                              type="button"
                              data-testid="refresh-host-status-btn"
                              disabled={isCurrentHostBusy}
                              onClick={() => void handleRefreshHostStatus()}
                              className="min-h-[30px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer shrink-0 whitespace-nowrap transition-colors disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                            >
                              <RefreshCw
                                className={`w-3 h-3 ${
                                  activeHostBusy?.action === 'recheck'
                                    ? 'animate-spin'
                                    : ''
                                }`}
                                aria-hidden="true"
                              />
                              <span>{isEn ? 'Refresh' : '刷新状态'}</span>
                            </button>
                          </div>
                        )}
                      </div>

                      {/* Target config & skill paths shown read-only BEFORE deploy (B11) */}
                      {(activeHost.configPath || activeHost.skillInstallPath) && (
                        <div
                          data-testid={`host-target-paths-${activeHost.id}`}
                          className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2 text-[11.5px] text-[var(--ink-secondary)] space-y-0.5"
                        >
                          {activeHost.configPath && (
                            <p className="truncate tabular-nums">
                              <span className="font-medium text-[var(--ink-body)]">
                                {isEn ? 'Config path: ' : '配置文件路径：'}
                              </span>
                              {activeHost.configPath}
                            </p>
                          )}
                          {activeHost.skillInstallPath && (
                            <p className="truncate tabular-nums">
                              <span className="font-medium text-[var(--ink-body)]">
                                {isEn ? 'Skill path: ' : '技能文件路径：'}
                              </span>
                              {activeHost.skillInstallPath}
                            </p>
                          )}
                        </div>
                      )}

                      {/* Host Action / Login Section */}
                      {showLoginForm && (
                        <div className="space-y-3.5">
                          {/* MCP-only hosts (Cindy, Cursor): Deploy / Re-verify MCP + Restart guidance ONLY (A01-A04) */}
                          {activeMcpOnly && (
                            <div className="space-y-2.5">
                              <div className="flex flex-wrap items-center gap-2.5">
                                <button
                                  type="button"
                                  data-testid={`one-click-login-${activeHost.id}`}
                                  disabled={isCurrentHostBusy}
                                  onClick={() =>
                                    void handleExplicitDeployOrLogin()
                                  }
                                  className="min-h-[38px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[13px] font-semibold inline-flex items-center gap-2 cursor-pointer whitespace-nowrap transition-colors"
                                >
                                  {activeHostBusy?.action === 'deploy' ? (
                                    <Loader2
                                      className="w-4 h-4 animate-spin"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <RefreshCw
                                      className="w-4 h-4"
                                      aria-hidden="true"
                                    />
                                  )}
                                  <span>
                                    {activeHost.pluginConfigured &&
                                    activeHandshakeOk
                                      ? isEn
                                        ? `Redeploy / Re-verify ${activeHost.shortName} MCP`
                                        : `重新部署 / 验证 ${activeHost.shortName} MCP`
                                      : isEn
                                        ? `Deploy ${activeHost.shortName} MCP + Skill`
                                        : `部署 ${activeHost.shortName} MCP 与技能`}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  data-testid="refresh-host-status-btn"
                                  disabled={isCurrentHostBusy}
                                  onClick={() => void handleRefreshHostStatus()}
                                  className="min-h-[38px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                                >
                                  <RefreshCw
                                    className={`w-3.5 h-3.5 ${
                                      activeHostBusy?.action === 'recheck'
                                        ? 'animate-spin'
                                        : ''
                                    }`}
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {isEn ? 'Refresh Status' : '刷新状态'}
                                  </span>
                                </button>
                              </div>
                              {activeHost.restartHint && (
                                <p
                                  data-testid={`host-restart-guidance-${activeHost.id}`}
                                  className="text-[11.5px] text-[var(--ink-secondary)] leading-relaxed"
                                >
                                  {activeHost.restartHint}
                                </p>
                              )}
                            </div>
                          )}

                          {/* Browser / OAuth / CLI hosts (Codex, Antigravity, Claude Code) */}
                          {!activeMcpOnly &&
                            activeHost.supportsBrowserLogin && (
                              <div className="space-y-3">
                                <div className="flex flex-wrap items-center gap-2.5">
                                  {/* B23: If Claude CLI is already logged in, provide direct CLI activate CTA */}
                                  {activeHost.id === 'claude_code' &&
                                  activeHost.cliLoggedIn &&
                                  !activeHost.boundInRouter ? (
                                    <button
                                      type="button"
                                      data-testid="activate-host-claude_code"
                                      disabled={isCurrentHostBusy}
                                      onClick={() =>
                                        void handleDeployOrActivateHost(true)
                                      }
                                      className="min-h-[38px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[13px] font-semibold inline-flex items-center gap-2 cursor-pointer whitespace-nowrap transition-colors"
                                    >
                                      {activeHostBusy?.action === 'deploy' ? (
                                        <Loader2
                                          className="w-4 h-4 animate-spin"
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <Check
                                          className="w-4 h-4"
                                          aria-hidden="true"
                                        />
                                      )}
                                      <span>
                                        {isEn
                                          ? 'Activate Claude CLI as Engine'
                                          : '使用 Claude CLI 设为当前引擎'}
                                      </span>
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      data-testid={`one-click-login-${activeHost.id}`}
                                      disabled={isCurrentHostBusy}
                                      onClick={() =>
                                        void handleExplicitDeployOrLogin()
                                      }
                                      className="min-h-[38px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[13px] font-semibold inline-flex items-center gap-2 cursor-pointer whitespace-nowrap transition-colors"
                                    >
                                      {activeHostBusy?.action === 'login' ? (
                                        <Loader2
                                          className="w-4 h-4 animate-spin"
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <LogIn
                                          className="w-4 h-4"
                                          aria-hidden="true"
                                        />
                                      )}
                                      <span>
                                        {activeHost.cliInstalled
                                          ? isEn
                                            ? `Sign in with ${activeHost.accountProviderName}`
                                            : `登录 ${activeHost.accountProviderName} 账号`
                                          : activeHost.id === 'antigravity' &&
                                              builtInGeminiAvailable
                                            ? isEn
                                              ? 'Deploy & Enable Antigravity'
                                              : '部署并启用 Antigravity'
                                            : activeHost.supportsAutoCliInstall
                                              ? isEn
                                                ? `Deploy & Sign in to ${activeHost.shortName}`
                                                : `部署并登录 ${activeHost.shortName}`
                                              : isEn
                                                ? `Deploy & Connect ${activeHost.shortName}`
                                                : `部署并连接 ${activeHost.shortName}`}
                                      </span>
                                    </button>
                                  )}

                                  <button
                                    type="button"
                                    data-testid="deploy-mcp-only-btn"
                                    disabled={isCurrentHostBusy}
                                    onClick={() =>
                                      void handleDeployOrActivateHost(false)
                                    }
                                    className="min-h-[38px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                                  >
                                    <span>
                                      {isEn ? 'Deploy MCP' : '仅部署 MCP'}
                                    </span>
                                  </button>

                                  <button
                                    type="button"
                                    data-testid="refresh-host-status-btn"
                                    disabled={isCurrentHostBusy}
                                    onClick={() =>
                                      void handleRefreshHostStatus()
                                    }
                                    className="min-h-[38px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                                  >
                                    <RefreshCw
                                      className={`w-3.5 h-3.5 ${
                                        activeHostBusy?.action === 'recheck'
                                          ? 'animate-spin'
                                          : ''
                                      }`}
                                      aria-hidden="true"
                                    />
                                    <span>
                                      {isEn ? 'Refresh Status' : '刷新状态'}
                                    </span>
                                  </button>

                                  {activeHost.supportsApiKeyLogin && (
                                    <button
                                      type="button"
                                      data-testid={`toggle-key-login-${activeHost.id}`}
                                      onClick={() =>
                                        setShowKeyOption((prev) => !prev)
                                      }
                                      className="text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] underline underline-offset-4 px-1 cursor-pointer whitespace-nowrap"
                                    >
                                      {showKeyOption
                                        ? isEn
                                          ? 'Hide API key login'
                                          : '收起密钥登录'
                                        : isEn
                                          ? 'Sign in with API key'
                                          : '使用密钥直接登录'}
                                    </button>
                                  )}
                                </div>

                                {/* Live OAuth / Device Verification Box */}
                                {activeHost.loginSession &&
                                  (activeHost.loginSession.authUrl ||
                                    activeHost.loginSession.userCode) && (
                                    <div
                                      data-testid={`active-oauth-box-${activeHost.id}`}
                                      className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3.5 space-y-2.5"
                                    >
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="text-[12.5px] font-semibold text-[var(--ink)]">
                                          {isEn
                                            ? `Complete ${activeHost.accountProviderName} authorization`
                                            : `完成 ${activeHost.accountProviderName} 账号授权`}
                                        </span>
                                        {activeHost.loginSession.active && (
                                          <span className="text-[11.5px] text-[var(--ink-secondary)] inline-flex items-center gap-1.5">
                                            <Loader2
                                              className="w-3 h-3 animate-spin"
                                              aria-hidden="true"
                                            />
                                            <span>
                                              {isEn
                                                ? 'Waiting for authorization…'
                                                : '正在等待授权完成…'}
                                            </span>
                                          </span>
                                        )}
                                      </div>

                                      {activeHost.loginSession.userCode && (
                                        <div className="flex items-center justify-between gap-2 py-1.5 px-3 rounded-[6px] bg-[var(--subtle)]">
                                          <span className="text-[12px] text-[var(--ink-secondary)]">
                                            {isEn
                                              ? 'One-time device code:'
                                              : '一次性设备验证码：'}
                                            <strong className="ml-1.5 text-[14px] text-[var(--ink)] tracking-wider tabular-nums">
                                              {activeHost.loginSession.userCode}
                                            </strong>
                                          </span>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              void handleCopy(
                                                'device-code',
                                                activeHost.loginSession!
                                                  .userCode!,
                                              )
                                            }
                                            className="text-[12px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                                          >
                                            {copiedKey === 'device-code' ? (
                                              <>
                                                <Check
                                                  className="w-3.5 h-3.5"
                                                  aria-hidden="true"
                                                />
                                                <span>
                                                  {isEn ? 'Copied' : '已复制'}
                                                </span>
                                              </>
                                            ) : (
                                              <>
                                                <Copy
                                                  className="w-3.5 h-3.5"
                                                  aria-hidden="true"
                                                />
                                                <span>
                                                  {isEn
                                                    ? 'Copy Code'
                                                    : '复制验证码'}
                                                </span>
                                              </>
                                            )}
                                          </button>
                                        </div>
                                      )}

                                      {activeHost.loginSession.authUrl && (
                                        <div>
                                          <a
                                            href={
                                              activeHost.loginSession.authUrl
                                            }
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="min-h-[36px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink)] text-[12.5px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
                                          >
                                            <span>
                                              {isEn
                                                ? 'Open Official Authorization Page'
                                                : '打开官方授权页面'}
                                            </span>
                                            <ExternalLink
                                              className="w-3.5 h-3.5"
                                              aria-hidden="true"
                                            />
                                          </a>
                                        </div>
                                      )}

                                      {activeHost.loginSession
                                        .acceptsCodeInput && (
                                        <form
                                          onSubmit={(e) =>
                                            void handleSubmitAuthCode(e)
                                          }
                                          className="flex items-center gap-2 pt-1"
                                        >
                                          <input
                                            type="text"
                                            value={authCodeDraft}
                                            onChange={(e) =>
                                              setAuthCodeDraft(e.target.value)
                                            }
                                            placeholder={
                                              isEn
                                                ? 'Paste authorization code…'
                                                : '粘贴页面返回的授权码…'
                                            }
                                            aria-label={
                                              isEn
                                                ? 'Authorization code'
                                                : '授权码'
                                            }
                                            className="flex-1 min-w-0 h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                                          />
                                          <button
                                            type="submit"
                                            disabled={
                                              !authCodeDraft.trim() ||
                                              isCurrentHostBusy
                                            }
                                            className="min-h-[36px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold cursor-pointer whitespace-nowrap transition-colors"
                                          >
                                            {isEn ? 'Verify Code' : '确认授权码'}
                                          </button>
                                        </form>
                                      )}
                                    </div>
                                  )}
                              </div>
                            )}

                          {/* Inline API Key Login (Primary for DeepSeek; Optional toggle for Codex & Claude Code) */}
                          {!activeMcpOnly &&
                            activeHost.supportsApiKeyLogin &&
                            (!activeHost.supportsBrowserLogin ||
                              showKeyOption) && (
                              <form
                                onSubmit={(e) => void handleHostKeyLogin(e)}
                                data-testid={`host-key-login-form-${activeHost.id}`}
                                className="space-y-3 pt-1"
                              >
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                                  <div className="sm:col-span-2">
                                    <div className="flex items-center justify-between gap-2 mb-1">
                                      <label
                                        htmlFor={`host-key-input-${activeHost.id}`}
                                        className="text-[12px] font-medium text-[var(--ink-body)]"
                                      >
                                        {activeHost.apiKeyLabel}
                                      </label>
                                      {activeHost.apiKeyPortalUrl && (
                                        <a
                                          href={activeHost.apiKeyPortalUrl}
                                          target="_blank"
                                          rel="noopener noreferrer"
                                          className="text-[11.5px] text-[var(--accent-text)] hover:underline inline-flex items-center gap-1 whitespace-nowrap"
                                        >
                                          <span>
                                            {isEn
                                              ? 'Get API Key'
                                              : '前往登录获取密钥'}
                                          </span>
                                          <ExternalLink
                                            className="w-3 h-3"
                                            aria-hidden="true"
                                          />
                                        </a>
                                      )}
                                    </div>
                                    <input
                                      id={`host-key-input-${activeHost.id}`}
                                      data-testid={`host-key-input-${activeHost.id}`}
                                      type="password"
                                      value={hostApiKeyDraft}
                                      onChange={(e) =>
                                        setHostApiKeyDraft(e.target.value)
                                      }
                                      placeholder={activeHost.apiKeyPlaceholder}
                                      className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                                    />
                                  </div>

                                  <div>
                                    <label
                                      htmlFor={`host-model-input-${activeHost.id}`}
                                      className="block text-[12px] font-medium text-[var(--ink-body)] mb-1"
                                    >
                                      {isEn ? 'Default Model' : '默认模型'}
                                    </label>
                                    {activeHost.id === 'deepseek_harness' ? (
                                      <select
                                        id={`host-model-input-${activeHost.id}`}
                                        value={hostModelDraft}
                                        onChange={(e) =>
                                          setHostModelDraft(e.target.value)
                                        }
                                        className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
                                      >
                                        <option value="deepseek-chat">
                                          deepseek-chat (V3)
                                        </option>
                                        <option value="deepseek-reasoner">
                                          deepseek-reasoner (R1)
                                        </option>
                                      </select>
                                    ) : (
                                      <input
                                        id={`host-model-input-${activeHost.id}`}
                                        type="text"
                                        value={hostModelDraft}
                                        onChange={(e) =>
                                          setHostModelDraft(e.target.value)
                                        }
                                        className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                                      />
                                    )}
                                  </div>
                                </div>

                                <div className="flex flex-wrap items-center gap-2.5">
                                  <button
                                    type="submit"
                                    data-testid={`host-key-submit-${activeHost.id}`}
                                    disabled={isCurrentHostBusy}
                                    className={
                                      !activeHost.supportsBrowserLogin
                                        ? 'min-h-[36px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors'
                                        : 'min-h-[36px] px-4 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[var(--ink)] disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors'
                                    }
                                  >
                                    {activeHostBusy?.action === 'key_login' ? (
                                      <Loader2
                                        className="w-3.5 h-3.5 animate-spin"
                                        aria-hidden="true"
                                      />
                                    ) : (
                                      <KeyRound
                                        className="w-3.5 h-3.5"
                                        aria-hidden="true"
                                      />
                                    )}
                                    <span>
                                      {isEn
                                        ? `Verify & Connect ${activeHost.shortName}`
                                        : `验证并连接 ${activeHost.shortName}`}
                                    </span>
                                  </button>

                                  {!activeHost.supportsBrowserLogin && (
                                    <button
                                      type="button"
                                      data-testid="refresh-host-status-btn"
                                      disabled={isCurrentHostBusy}
                                      onClick={() =>
                                        void handleRefreshHostStatus()
                                      }
                                      className="min-h-[36px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed"
                                    >
                                      <RefreshCw
                                        className={`w-3.5 h-3.5 ${
                                          activeHostBusy?.action === 'recheck'
                                            ? 'animate-spin'
                                            : ''
                                        }`}
                                        aria-hidden="true"
                                      />
                                      <span>
                                        {isEn ? 'Refresh Status' : '刷新状态'}
                                      </span>
                                    </button>
                                  )}
                                </div>
                              </form>
                            )}
                        </div>
                      )}

                      {/* Conditional Terminal Fallback Section */}
                      {isFallbackVisible && !activeHost.ready && (
                        <div
                          data-testid={`terminal-fallback-${activeHost.id}`}
                          className="pt-3 border-t border-[var(--border)] space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2 text-[12px]">
                            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ink-body)]">
                              <Terminal
                                className="w-3.5 h-3.5 text-[var(--ink-secondary)]"
                                aria-hidden="true"
                              />
                              <span>
                                {isEn
                                  ? 'Fallback Terminal Command (Only if auto-setup is restricted)'
                                  : '终端备用安装命令（仅在自动部署受限时使用）'}
                              </span>
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                void handleCopy(
                                  `fallback-${activeHost.id}`,
                                  activeHost.fallbackInstallCommand,
                                )
                              }
                              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer whitespace-nowrap"
                            >
                              {copiedKey === `fallback-${activeHost.id}` ? (
                                <>
                                  <Check
                                    className="w-3.5 h-3.5"
                                    aria-hidden="true"
                                  />
                                  <span>{isEn ? 'Copied' : '已复制'}</span>
                                </>
                              ) : (
                                <>
                                  <Copy
                                    className="w-3.5 h-3.5"
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {isEn ? 'Copy Command' : '复制命令'}
                                  </span>
                                </>
                              )}
                            </button>
                          </div>

                          <pre className="rounded-[8px] bg-[var(--subtle)] border border-[var(--border)] px-3 py-2 text-[11.5px] tabular-nums text-[var(--ink)] overflow-x-auto fn-scroll">
                            {activeHost.fallbackInstallCommand}
                          </pre>

                          <div className="flex justify-end">
                            <button
                              type="button"
                              onClick={() => void handleRefreshHostStatus()}
                              className="text-[12px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
                            >
                              {isEn
                                ? 'Installed in terminal — Refresh status →'
                                : '我已在终端完成安装，刷新检测 →'}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {/* MODE 2: Clean Direct Model API Setup */}
          {mode === 'api' && (
            <form
              onSubmit={(e) => void handleSaveDirectModel(e, false)}
              data-testid="direct-model-api-panel"
              className="space-y-4 pt-1 border-t border-[var(--border)]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <div className="inline-flex items-center gap-1 p-1 rounded-[8px] bg-[var(--subtle)] border border-[var(--border)]">
                  <button
                    type="button"
                    onClick={() => handleSwitchDirectProvider('gemini_api')}
                    className={`min-h-[30px] px-3 rounded-[6px] text-[12px] cursor-pointer whitespace-nowrap transition-colors ${
                      apiProvider === 'gemini_api'
                        ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs'
                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
                    }`}
                  >
                    Google Gemini
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      handleSwitchDirectProvider('openai_compatible')
                    }
                    className={`min-h-[30px] px-3 rounded-[6px] text-[12px] cursor-pointer whitespace-nowrap transition-colors ${
                      apiProvider === 'openai_compatible'
                        ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs'
                        : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'
                    }`}
                  >
                    {isEn ? 'OpenAI-Compatible' : 'OpenAI 兼容接口'}
                  </button>
                </div>

                {modelStatus?.configured && (
                  <span className="text-[12px] text-[var(--success-text)] font-medium inline-flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{isEn ? 'Model active' : '当前模型已生效'}</span>
                  </span>
                )}
              </div>

              {/* F10: Multi-account / multi-profile selector */}
              <div className="space-y-1">
                <label
                  htmlFor="direct-api-profile-selector"
                  className="block text-[12px] font-medium text-[var(--ink-body)]"
                >
                  {isEn ? 'Account / Profile' : '服务配置 / 账号'}
                </label>
                <select
                  id="direct-api-profile-selector"
                  data-testid="direct-api-profile-selector"
                  value={selectedDirectProfileId}
                  onChange={(e) => handleSelectDirectProfile(e.target.value)}
                  className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
                >
                  {directMatchingProfiles.map((p) => {
                    const isAcctActive =
                      p.id === activeDirectBoundProviderId ||
                      Object.values(modelStatus?.slots ?? {}).some(
                        (s) => s?.configured && s.providerId === p.id,
                      );
                    const metaParts = [
                      isAcctActive ? (isEn ? 'Active' : '当前生效') : null,
                      p.maskedApiKey || null,
                      p.defaultModel || null,
                    ].filter(Boolean);
                    return (
                      <option key={p.id} value={p.id}>
                        {p.label}
                        {metaParts.length > 0
                          ? ` (${metaParts.join(' · ')})`
                          : ''}
                      </option>
                    );
                  })}
                  <option value="__new__">
                    {isEn ? '+ New Profile' : '+ 新建配置'}
                  </option>
                </select>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {apiProvider === 'openai_compatible' && (
                  <div className="sm:col-span-2 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label
                        htmlFor="direct-api-baseurl"
                        className="block text-[12px] font-medium text-[var(--ink-body)]"
                      >
                        {isEn ? 'Endpoint Base URL' : '接口地址 (Base URL)'}
                      </label>
                      <div
                        data-testid="direct-api-endpoint-presets"
                        className="flex flex-wrap items-center gap-1.5"
                      >
                        <button
                          type="button"
                          data-testid="preset-endpoint-ollama"
                          onClick={() => {
                            directUserTouchedRef.current = true;
                            invalidateDirectTest();
                            setDirectDraftSavedNotice(false);
                            setDirectBaseUrl('http://127.0.0.1:11434/v1');
                            setDirectModel('qwen2.5:14b');
                            setDirectApiKey('');
                            setDirectUserMultimodal(false);
                          }}
                          className="px-2 py-0.5 rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] hover:bg-[var(--surface)] text-[11px] font-medium text-[var(--ink-body)] cursor-pointer transition-colors"
                        >
                          Ollama
                        </button>
                        <button
                          type="button"
                          data-testid="preset-endpoint-lmstudio"
                          onClick={() => {
                            directUserTouchedRef.current = true;
                            invalidateDirectTest();
                            setDirectDraftSavedNotice(false);
                            setDirectBaseUrl('http://127.0.0.1:1234/v1');
                            setDirectModel('qwen2.5-14b-instruct');
                            setDirectApiKey('');
                            setDirectUserMultimodal(false);
                          }}
                          className="px-2 py-0.5 rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] hover:bg-[var(--surface)] text-[11px] font-medium text-[var(--ink-body)] cursor-pointer transition-colors"
                        >
                          LM Studio
                        </button>
                        <button
                          type="button"
                          data-testid="preset-endpoint-openai"
                          onClick={() => {
                            directUserTouchedRef.current = true;
                            invalidateDirectTest();
                            setDirectDraftSavedNotice(false);
                            setDirectBaseUrl('https://api.openai.com/v1');
                            setDirectModel('gpt-4o');
                            setDirectApiKey('');
                            setDirectUserMultimodal(false);
                          }}
                          className="px-2 py-0.5 rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] hover:bg-[var(--surface)] text-[11px] font-medium text-[var(--ink-body)] cursor-pointer transition-colors"
                        >
                          OpenAI
                        </button>
                      </div>
                    </div>
                    <input
                      id="direct-api-baseurl"
                      type="url"
                      value={directBaseUrl}
                      onChange={(e) => {
                        directUserTouchedRef.current = true;
                        invalidateDirectTest();
                        setDirectDraftSavedNotice(false);
                        setDirectBaseUrl(e.target.value);
                        setDirectApiKey('');
                      }}
                      placeholder="https://api.openai.com/v1"
                      className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                )}

                {apiProvider === 'gemini_api' && builtInGeminiAvailable ? (
                  <div className="flex flex-col justify-center">
                    <span className="block text-[12px] font-medium text-[var(--ink-body)] mb-1">
                      {isEn ? 'Credentials' : '鉴权状态'}
                    </span>
                    <div className="h-9 rounded-[6px] border border-[var(--success-border)] bg-[var(--success-tint)] px-3 flex items-center gap-1.5 text-[12px] text-[var(--success-text)] font-medium">
                      <CheckCircle2
                        className="w-3.5 h-3.5 shrink-0"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        {isEn
                          ? 'Managed by AI Studio server'
                          : '已由 AI Studio 服务端自动托管'}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div>
                    <label
                      htmlFor="direct-api-key"
                      className="block text-[12px] font-medium text-[var(--ink-body)] mb-1"
                    >
                      {apiProvider === 'openai_compatible'
                        ? isEn
                          ? 'API Key (Optional for local Ollama / LM Studio)'
                          : 'API Key（本机 Ollama / LM Studio 可留空）'
                        : 'API Key'}
                    </label>
                    <input
                      id="direct-api-key"
                      type="password"
                      value={directApiKey}
                      onChange={(e) => {
                        directUserTouchedRef.current = true;
                        invalidateDirectTest();
                        setDirectDraftSavedNotice(false);
                        setDirectApiKey(e.target.value);
                      }}
                      placeholder={
                        directSavedKeyMatchesOrigin
                          ? isEn
                            ? 'Saved for this origin (leave blank to keep)'
                            : '已安全保存（留空保持不变）'
                          : apiProvider === 'gemini_api'
                            ? 'AIza...'
                            : 'sk-...'
                      }
                      className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                )}

                <div>
                  <label
                    htmlFor="direct-model-id"
                    className="block text-[12px] font-medium text-[var(--ink-body)] mb-1"
                  >
                    {isEn ? 'Conversation Model' : '交互对话模型'}
                  </label>
                  <input
                    id="direct-model-id"
                    type="text"
                    value={directModel}
                    onChange={(e) => {
                      directUserTouchedRef.current = true;
                      invalidateDirectTest();
                      setDirectDraftSavedNotice(false);
                      setDirectModel(e.target.value);
                    }}
                    placeholder={
                      apiProvider === 'gemini_api'
                        ? 'gemini-4-hydrogen'
                        : 'qwen2.5-27b-instruct / deepseek-chat / gpt-4o'
                    }
                    className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]"
                  />
                </div>
              </div>

              {apiProvider === 'openai_compatible' && (
                <label
                  htmlFor="direct-api-multimodal-checkbox"
                  className="flex items-center gap-2 text-[12px] text-[var(--ink-body)] cursor-pointer select-none"
                >
                  <input
                    id="direct-api-multimodal-checkbox"
                    data-testid="direct-api-multimodal-checkbox"
                    type="checkbox"
                    checked={directMultimodalCapable}
                    onChange={(e) =>
                      setDirectUserMultimodal(e.target.checked)
                    }
                  />
                  <span>
                    {isEn
                      ? 'This model supports vision & multimodal image/PDF input (verified capability)'
                      : '此模型支持视觉图像与多模态文档解析（按实测能力启用）'}
                  </span>
                </label>
              )}

              {directBindingResolution.otherOwnedSlots.length > 0 && (
                <label
                  htmlFor="direct-api-takeover-other-slots"
                  className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[12px] text-[var(--ink-body)] cursor-pointer select-none"
                >
                  <input
                    id="direct-api-takeover-other-slots"
                    data-testid="direct-api-takeover-other-slots"
                    type="checkbox"
                    checked={directTakeoverOtherSlots}
                    onChange={(e) =>
                      setDirectTakeoverOtherSlots(e.target.checked)
                    }
                    className="mt-0.5"
                  />
                  <span>
                    {isEn
                      ? `Also switch stages currently owned by other profiles (${directBindingResolution.otherOwnedSlots
                          .map(
                            (item) =>
                              `${getDirectSlotStageLabel(item.slot, true)}: ${item.providerLabel}`,
                          )
                          .join(' · ')})`
                      : `同时接管其他配置当前负责的阶段（${directBindingResolution.otherOwnedSlots
                          .map(
                            (item) =>
                              `${getDirectSlotStageLabel(item.slot, false)}：${item.providerLabel}`,
                          )
                          .join(' · ')}）`}
                  </span>
                </label>
              )}

              {/* B25: Task binding preview before Save */}
              <div
                data-testid="direct-api-slot-preview"
                className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-1.5"
              >
                <p className="text-[11.5px] font-semibold text-[var(--ink)]">
                  {isEn
                    ? 'Task routing preview on save'
                    : '保存后的各阶段任务绑定预览'}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
                  {directSlotPreview.map((row) => (
                    <div
                      key={row.stage}
                      className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5"
                    >
                      <span className="text-[var(--ink-secondary)] truncate">
                        {row.stage}
                      </span>
                      <span className="font-medium text-[var(--ink)] tabular-nums truncate">
                        {row.binding}
                      </span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <button
                  type="button"
                  data-testid="test-direct-model-btn"
                  disabled={directApiBusy !== null}
                  onClick={() => void handleTestDirectModel()}
                  className="min-h-[36px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed whitespace-nowrap transition-colors"
                >
                  {directApiBusy === 'test' && (
                    <Loader2
                      className="w-3.5 h-3.5 animate-spin"
                      aria-hidden="true"
                    />
                  )}
                  <span>{isEn ? 'Test Connection' : '测试连通性'}</span>
                </button>

                <div className="flex flex-wrap items-center gap-2">
                  {!directVerifiedForCurrentSnapshot && (
                    <button
                      type="button"
                      data-testid="save-direct-draft-btn"
                      disabled={directApiBusy !== null}
                      onClick={() => void handleSaveDirectModel(undefined, true)}
                      className="min-h-[36px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink-body)] cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed whitespace-nowrap transition-colors"
                    >
                      {isEn ? 'Save as Unverified Draft' : '保存为未验证草稿'}
                    </button>
                  )}

                  <button
                    type="submit"
                    data-testid="save-direct-model-btn"
                    disabled={
                      directApiBusy !== null || !directVerifiedForCurrentSnapshot
                    }
                    className="min-h-[36px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors"
                  >
                    {directApiBusy === 'save' ? (
                      <Loader2
                        className="w-3.5 h-3.5 animate-spin"
                        aria-hidden="true"
                      />
                    ) : (
                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <span>{isEn ? 'Save Model Settings' : '保存模型设置'}</span>
                  </button>
                </div>
              </div>

              {(selectedDirectProfile?.hasUnverifiedDraft ||
                Boolean(selectedDirectProfile?.unverifiedDraft) ||
                directDraftSavedNotice) &&
                (() => {
                  const draft = selectedDirectProfile?.unverifiedDraft ?? null;
                  const activeEngineLabel = modelStatus?.activeConversationEngine
                    ?.configured
                    ? `${modelStatus.activeConversationEngine.serviceLabel}${modelStatus.activeConversationEngine.modelId ? ` · ${modelStatus.activeConversationEngine.modelId}` : ''}`
                    : modelStatus?.slots?.deep_reasoning?.configured
                      ? `${modelStatus.slots.deep_reasoning.providerLabel ?? modelStatus.slots.deep_reasoning.providerId ?? ''}${modelStatus.slots.deep_reasoning.modelId ? ` · ${modelStatus.slots.deep_reasoning.modelId}` : ''}`
                      : isEn
                        ? 'existing active engine'
                        : '当前已生效引擎';
                  const draftParts = [
                    draft?.baseUrl || null,
                    draft?.defaultModel || null,
                  ].filter(Boolean);
                  return (
                    <div
                      role="status"
                      data-testid="direct-unverified-draft-notice"
                      className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2 text-[11.5px] text-[var(--ink-body)] space-y-1"
                    >
                      <p className="font-medium text-[var(--ink)]">
                        {isEn
                          ? `Unverified draft saved separately${draftParts.length > 0 ? ` (${draftParts.join(' · ')})` : ''}.`
                          : `未验证草稿已单独保存${draftParts.length > 0 ? `（${draftParts.join(' · ')}）` : ''}。`}
                      </p>
                      <p className="text-[11px] text-[var(--ink-secondary)]">
                        {isEn
                          ? `Your active working engine (${activeEngineLabel}) remains enabled and undisturbed.`
                          : `当前正在使用的引擎（${activeEngineLabel}）保持启用且未受影响。`}
                      </p>
                    </div>
                  );
                })()}

              {directTestRes &&
                directTestRes.snapshotKey === currentDirectSnapshotKey && (
                  <p
                    role="status"
                    data-testid="direct-api-test-result"
                    className={`text-[12px] ${
                      directTestRes.res.ok && !directTestRes.res.modelMismatch
                        ? 'text-[var(--success-text)]'
                        : 'text-[var(--danger-text)]'
                    }`}
                  >
                    {directTestRes.res.ok && !directTestRes.res.modelMismatch
                      ? isEn
                        ? `Connected (${directTestRes.res.latencyMs}ms) · ${directTestRes.res.message}`
                        : `连接正常 (${directTestRes.res.latencyMs}ms) · ${directTestRes.res.message}`
                      : directTestRes.res.message}
                  </p>
                )}
            </form>
          )}
        </section>

        {/* LAYER 2: Stage-Aware Automatic Skill Routing (Read-only backend transparency) */}
        <section
          data-testid="ai-layer-auto-skill-routing"
          aria-label={
            isEn
              ? 'Layer 2: Stage-Aware Skill Dispatch'
              : '第二层：Skill 阶段自动调度层'
          }
          className="space-y-3 pt-4 border-t border-[var(--border)]"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-semibold text-[var(--ink)]">
                {isEn
                  ? '02. Stage Skill Dispatch Layer'
                  : '02. Skill 内容自动调度层'}
              </span>
              <span className="text-[var(--ink-secondary)]" aria-hidden="true">
                ·
              </span>
              <span className="text-[12px] text-[var(--ink-secondary)]">
                {isEn
                  ? 'Auto-recognized by backend · Zero manual setup'
                  : '后端按阶段与意图自动识别 · 无需手动配置'}
              </span>
            </div>
          </div>

          <div className="divide-y divide-[var(--border)] border-y border-[var(--border)] text-[12px]">
            {(
              [
                {
                  stage: 'sources' as StageId,
                  step: '01',
                  zhName: '线索整理',
                  enName: 'Data Curation',
                  zhScope: '多模态提取 · 研究范围筛选',
                  enScope: 'Multimodal extraction · Study scoping',
                  zhTask: '自动提取图文、表格与公式摘录，按对话意图筛选研究范围',
                  enTask:
                    'Auto-extracts text, figures, tables & formulas; scopes excerpts via chat',
                },
                {
                  stage: 'ontology' as StageId,
                  step: '02',
                  zhName: '本体框架',
                  enName: 'Ontology',
                  zhScope: '透镜归纳 · 概念模型',
                  enScope: 'Lens induction · Schema design',
                  zhTask: '从聚焦摘录归纳三组研究透镜，演化实体与关系结构',
                  enTask:
                    'Induces 3 analytical lenses and evolves custom entity & relation types',
                },
                {
                  stage: 'studio' as StageId,
                  step: '03',
                  zhName: '知识图谱',
                  enName: 'Knowledge Graph',
                  zhScope: '图谱构建 · 冲突审计 · 关系梳理',
                  enScope: 'Graph building · Conflict audit · Curation',
                  zhTask: '抽取实体关系网络、审计跨资料冲突张力并整理节点关系',
                  enTask:
                    'Extracts grounded graph, audits tensions & organizes entities/relations',
                },
                {
                  stage: 'synthesis' as StageId,
                  step: '04',
                  zhName: '综合成果',
                  enName: 'Synthesis',
                  zhScope: '可溯源综述写作',
                  enScope: 'Grounded report synthesis',
                  zhTask: '基于图谱与研究摘录生成可逐句溯源的研究框架与报告',
                  enTask:
                    'Drafts traceable research frameworks and reports grounded in graph & excerpts',
                },
              ] as const
            ).map((row) => {
              const isCurrent = activeStage === row.stage;
              return (
                <div
                  key={row.stage}
                  data-testid={`skill-routing-row-${row.stage}`}
                  className="py-2.5 flex flex-col sm:flex-row sm:items-baseline sm:justify-between gap-1 sm:gap-4"
                >
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="tabular-nums text-[11.5px] font-medium text-[var(--ink-secondary)]">
                      {row.step}
                    </span>
                    <span
                      className={`font-medium whitespace-nowrap ${
                        isCurrent
                          ? 'text-[var(--accent-text)]'
                          : 'text-[var(--ink)]'
                      }`}
                    >
                      {isEn ? row.enName : row.zhName}
                    </span>
                    {isCurrent && (
                      <>
                        <span
                          className="text-[var(--ink-secondary)]"
                          aria-hidden="true"
                        >
                          ·
                        </span>
                        <span className="text-[11px] text-[var(--accent-text)] whitespace-nowrap">
                          {isEn ? 'Current stage' : '当前阶段'}
                        </span>
                      </>
                    )}
                  </div>
                  <div className="min-w-0 sm:text-right space-y-0.5">
                    <p className="text-[var(--ink-body)] leading-snug">
                      {isEn ? row.enTask : row.zhTask}
                    </p>
                    <p className="text-[11px] text-[var(--ink-secondary)] truncate">
                      {isEn ? row.enScope : row.zhScope}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Feedback Banner */}
        {bannerMessage && (
          <div
            role="status"
            className={`rounded-[8px] border px-3.5 py-2.5 text-[12px] flex items-start gap-2 ${
              bannerMessage.tone === 'success'
                ? 'border-[var(--success-border)] bg-[var(--success-tint)] text-[var(--success-text)]'
                : bannerMessage.tone === 'warning'
                  ? 'border-[var(--danger-border)] bg-[var(--danger-tint)] text-[var(--danger-text)]'
                  : 'border-[var(--border)] bg-[var(--subtle)] text-[var(--ink-body)]'
            }`}
          >
            {bannerMessage.tone === 'success' ? (
              <CheckCircle2
                className="w-4 h-4 shrink-0 mt-0.5"
                aria-hidden="true"
              />
            ) : (
              <AlertCircle
                className="w-4 h-4 shrink-0 mt-0.5"
                aria-hidden="true"
              />
            )}
            <span className="leading-relaxed">{bannerMessage.text}</span>
          </div>
        )}
      </div>
    </div>
  );
}
