import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, Check, CheckCircle2, Copy, ExternalLink, KeyRound,
  Loader2, LogIn, RefreshCw, Terminal, X,
} from 'lucide-react';
import type {
  HostAgentLiveState, HostLoginResponse, HostSetupResponse,
  HostsStatusResponse, PluginInstallGuide, SupportedPluginHostId,
} from '../../server/mcp/hostConfigs';
import {
  ALL_TASK_MODEL_SLOTS, type ModelOnboardingStatus,
  type TaskModelSlot, type TestProviderRequest, type TestProviderResponse,
  type UpsertProviderRequest,
} from '../domain/apiTypes';
import type { StageId } from '../domain/data';
import { getMcpInstallGuide, getModelStatus, testModelProvider, upsertModelProvider } from '../api/client';
import { useLocale } from '../domain/i18n';
import {
  CLS_BADGE_ERR, CLS_BADGE_NEUTRAL, CLS_BADGE_OK, CLS_BTN_DRAFT,
  CLS_BTN_PRIMARY, CLS_BTN_SECONDARY, DEFAULT_NPX_MCP_CMD, UnverifiedDraftNotice,
  buildModelTestSnapshotKey, buildSaveProviderPayload, buildTestProviderPayload,
  doesSavedOriginMatch, evaluateProviderVerificationGate,
  isVirtualProviderId, resolveActiveBoundProviderId, resolveAuthModeForRequest,
  shouldApplyAsyncTestResponse,
} from './setupSharedUi';

export { buildModelTestSnapshotKey, evaluateProviderVerificationGate, resolveActiveBoundProviderId, shouldApplyAsyncTestResponse };

export type UnifiedConnectMode = 'builtin' | 'agent' | 'api';
export type ExtendedHostAgentLiveState = HostAgentLiveState & {
  supportsRouterBinding?: boolean; supportsAccountLogin?: boolean; mcpHandshakeVerified?: boolean;
  verifiedAt?: string | null; cliLoggedIn?: boolean; apiVerified?: boolean;
  hasStoredKey?: boolean; activeProviderId?: string | null; restartHint?: string | null;
};
export type ExtendedHostSetupResponse = Omit<HostSetupResponse, 'host'> & {
  boundInRouter?: boolean; providerId?: string | null; verifiedAt?: string | null; host: ExtendedHostAgentLiveState;
};
export type ExtendedHostLoginResponse = Omit<HostLoginResponse, 'host'> & {
  verified?: boolean; boundInRouter?: boolean; providerId?: string | null;
  cliLoggedIn?: boolean; apiVerified?: boolean; mcpHandshakeVerified?: boolean; host: ExtendedHostAgentLiveState;
};
export type ExtendedHostsStatusResponse = Omit<HostsStatusResponse, 'hosts'> & { hosts: ExtendedHostAgentLiveState[] };

export interface PluginConnectModalProps {
  open: boolean; onClose: () => void; activeStage?: StageId;
  initialGuide?: PluginInstallGuide | null; initialMode?: UnifiedConnectMode;
  initialHostsData?: HostsStatusResponse | ExtendedHostsStatusResponse | null;
  initialActiveHostId?: SupportedPluginHostId; initialHostsError?: string | null;
  modelStatus?: ModelOnboardingStatus | null;
  onModelStatusUpdated?: (next: ModelOnboardingStatus) => void;
  onTestProvider?: (req: TestProviderRequest) => Promise<TestProviderResponse>;
  onUpsertProvider?: (req: UpsertProviderRequest) => Promise<ModelOnboardingStatus>;
}

export type HostBusyAction = 'deploy' | 'recheck' | 'login' | 'key_login' | 'auth_code';
export interface HostBusyEntry { action: HostBusyAction; requestId: number; }
export type HostBusyMap = Partial<Record<SupportedPluginHostId, HostBusyEntry>>;

export function buildHostBusyState(prev: HostBusyMap, hostId: SupportedPluginHostId, entry: HostBusyEntry | null): HostBusyMap {
  if (entry === null) {
    if (!(hostId in prev)) return prev;
    const next = { ...prev }; delete next[hostId]; return next;
  }
  return { ...prev, [hostId]: entry };
}

export function clearHostBusyIfMatching(prev: HostBusyMap, hostId: SupportedPluginHostId, requestId: number): HostBusyMap {
  if (prev[hostId]?.requestId !== requestId) return prev;
  const next = { ...prev }; delete next[hostId]; return next;
}

export const isHostBusy = (map: HostBusyMap, hostId: SupportedPluginHostId): boolean => Boolean(map[hostId]);
export const isHostMcpOnly = (host: Pick<ExtendedHostAgentLiveState, 'id' | 'supportsRouterBinding'>): boolean =>
  host.supportsRouterBinding === false || host.id === 'cindy' || host.id === 'cursor';
export const resolveHostHandshakeVerified = (host: Pick<ExtendedHostAgentLiveState, 'handshakeVerified' | 'mcpHandshakeVerified'>): boolean =>
  Boolean(host.mcpHandshakeVerified ?? host.handshakeVerified);
export const isBuiltInGeminiAvailable = (
  modelStatus?: ModelOnboardingStatus | null,
  hostsData?: ExtendedHostsStatusResponse | HostsStatusResponse | null,
): boolean => Boolean(modelStatus?.envDetected?.geminiApiKey || hostsData?.builtInGeminiReady);

const DEFAULT_GITHUB_SKILL_PROMPT = `Install FieldNotes MCP (${DEFAULT_NPX_MCP_CMD}) and load https://github.com/archiejc/Fieldnotes-Agents/blob/main/skills/fieldnotes/SKILL.md so you can curate my research files, induce ontologies, and update the FieldNotes Knowledge Graph.`;
export const resolveCopyInstallPrompt = (guide?: PluginInstallGuide | null): string =>
  guide?.pasteUrlAgentPrompt?.trim() || DEFAULT_GITHUB_SKILL_PROMPT;

export async function copyTextToClipboard(text: string, writeTextFn?: (value: string) => Promise<void>): Promise<boolean> {
  const writer = writeTextFn ?? (typeof navigator !== 'undefined' && navigator.clipboard?.writeText ? (v: string) => navigator.clipboard.writeText(v) : null);
  if (!writer) return false;
  try { await writer(text); return true; } catch { return false; }
}

const SLOT_LABELS: ReadonlyArray<{ key: TaskModelSlot; zh: string; en: string; stageZh: string; stageEn: string }> = [
  { key: 'multimodal_ingest', zh: '多模态提取', en: 'Multimodal', stageZh: '多模态提取', stageEn: 'Multimodal Extraction' },
  { key: 'fast_extract', zh: '快速抽取', en: 'Fast Extract', stageZh: '快速抽取', stageEn: 'Fast Extraction' },
  { key: 'deep_reasoning', zh: '深度推理', en: 'Deep Reasoning', stageZh: '对话与深度推理', stageEn: 'Deep Reasoning & Chat' },
  { key: 'embedding', zh: '向量检索', en: 'Vector Search', stageZh: '向量语义检索', stageEn: 'Vector Search' },
];

const getDirectSlotStageLabel = (slot: TaskModelSlot, isEn: boolean) => {
  const hit = SLOT_LABELS.find((s) => s.key === slot)!;
  return isEn ? hit.stageEn : hit.stageZh;
};

export function formatBuiltinBoundTaskSummary(
  modelStatus: ModelOnboardingStatus | null | undefined,
  isEn: boolean,
): string {
  const slots = modelStatus?.slots;
  const active = slots
    ? SLOT_LABELS.filter((item) => Boolean(slots[item.key]?.configured)).map((item) =>
        isEn ? item.en : item.zh,
      )
    : [];
  if (!active.length) return isEn ? 'No stage tasks bound yet' : '尚未绑定各研究阶段模型';
  return isEn
    ? `Active tasks (${active.length}/4): ${active.join(' · ')}`
    : `已启用任务（${active.length}/4）：${active.join(' · ')}`;
}

export function resolveDirectApiMultimodalCapable(params: {
  apiProvider: 'gemini_api' | 'openai_compatible';
  testResponse?: TestProviderResponse | null;
  userCheckedMultimodal?: boolean;
}): boolean {
  if (params.apiProvider === 'gemini_api') return true;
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

function isRealSlotProvider(
  slotInfo: ModelOnboardingStatus['slots'][TaskModelSlot] | null | undefined,
): slotInfo is NonNullable<ModelOnboardingStatus['slots'][TaskModelSlot]> & { providerId: string } {
  return Boolean(
    slotInfo?.configured &&
      slotInfo.providerId &&
      !slotInfo.isVirtualFallback &&
      !isVirtualProviderId(slotInfo.providerId),
  );
}

export function resolveDirectApiBindSlots(
  params: ResolveDirectApiBindSlotsParams,
): ResolveDirectApiBindSlotsResult {
  const cleanModel =
    params.modelId.trim() ||
    (params.apiProvider === 'gemini_api' ? 'gemini-4-hydrogen' : 'qwen2.5-27b-instruct');
  const eligibleSlots: TaskModelSlot[] =
    params.apiProvider === 'gemini_api'
      ? ['deep_reasoning', 'fast_extract', 'multimodal_ingest', 'embedding']
      : ['deep_reasoning', 'fast_extract', ...(params.multimodalCapable ? (['multimodal_ingest'] as const) : [])];
  const selectedId =
    params.selectedProfileId && params.selectedProfileId !== '__new__' ? params.selectedProfileId : null;
  const slotsMap = params.modelStatus?.slots;
  const providersMap = new Map((params.modelStatus?.providers ?? []).map((p) => [p.id, p]));

  const ownedSlots: TaskModelSlot[] = [];
  if (selectedId && slotsMap) {
    for (const slot of ALL_TASK_MODEL_SLOTS) {
      const info = slotsMap[slot];
      if (isRealSlotProvider(info) && info.providerId === selectedId) ownedSlots.push(slot);
    }
  }
  const otherOwnedSlots: DirectApiOtherOwnedSlotInfo[] = [];
  const otherOwnedSet = new Set<TaskModelSlot>();
  if (slotsMap) {
    for (const slot of eligibleSlots) {
      const info = slotsMap[slot];
      if (isRealSlotProvider(info) && info.providerId !== selectedId) {
        otherOwnedSet.add(slot);
        const prof = providersMap.get(info.providerId);
        otherOwnedSlots.push({
          slot,
          providerId: info.providerId,
          providerLabel: info.providerLabel?.trim() || prof?.label?.trim() || info.providerId,
          modelId: info.modelId ?? prof?.defaultModel ?? null,
        });
      }
    }
  }
  const slotModel = (slot: TaskModelSlot) =>
    slot === 'embedding' && params.apiProvider === 'gemini_api' ? 'gemini-embedding-2' : cleanModel;

  const bindSlots: Partial<Record<TaskModelSlot, string>> = {};
  if (params.takeoverOtherSlots) {
    for (const slot of eligibleSlots) bindSlots[slot] = slotModel(slot);
    return { bindSlots, otherOwnedSlots, ownedSlots };
  }
  const ownedSet = new Set<TaskModelSlot>(ownedSlots);
  const optMulti =
    params.userOptedMultimodal ?? (params.apiProvider === 'openai_compatible' && params.multimodalCapable);
  for (const slot of eligibleSlots) {
    if (selectedId && ownedSlots.length > 0) {
      if (ownedSet.has(slot) || (slot === 'multimodal_ingest' && optMulti && !otherOwnedSet.has(slot))) {
        bindSlots[slot] = slotModel(slot);
      }
    } else if (!otherOwnedSet.has(slot)) {
      bindSlots[slot] = slotModel(slot);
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
  const { bindSlots } = resolveDirectApiBindSlots(params);
  const providersMap = new Map((params.modelStatus?.providers ?? []).map((p) => [p.id, p]));
  return (['deep_reasoning', 'fast_extract', 'multimodal_ingest', 'embedding'] as TaskModelSlot[]).map((slot) => {
    const stage = getDirectSlotStageLabel(slot, params.isEn);
    if (bindSlots[slot]) return { stage, binding: bindSlots[slot]! };
    const info = params.modelStatus?.slots?.[slot];
    if (isRealSlotProvider(info)) {
      const prof = providersMap.get(info.providerId);
      const label = info.providerLabel?.trim() || prof?.label?.trim() || info.providerId;
      const model = info.modelId?.trim() || prof?.defaultModel?.trim() || '';
      const summary = model ? `${label} · ${model}` : label;
      return { stage, binding: params.isEn ? `Keep ${summary}` : `保持 ${summary}` };
    }
    if (slot === 'multimodal_ingest') {
      if (params.builtInGeminiAvailable) return { stage, binding: 'Built-in Gemini' };
      if (params.apiProvider === 'openai_compatible' && !params.multimodalCapable) {
        return {
          stage,
          binding: params.isEn ? 'Keep existing (text-only model)' : '保持现有配置（当前模型仅限文本）',
        };
      }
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
    return { stage, binding: params.isEn ? 'Keep existing / Auto' : '保持现有 / 自动选路' };
  });
}

const BUILTIN_PRESETS = [
  {
    modelId: 'gemini-4-hydrogen',
    zhTitle: '深度推理 · 多模态精析',
    enTitle: 'Deep Reasoning & PDF Vision',
    zhBadge: '默认推荐',
    enBadge: 'Recommended',
    zhDesc: '精准识别 PDF 段落、图片图表、LaTeX 公式与表格，并支持深度本体归纳。',
    enDesc: 'High-precision PDF paragraph, figure/chart, LaTeX formula & table extraction plus deep synthesis.',
  },
  {
    modelId: 'gemini-3.1-flash-lite',
    zhTitle: '极速轻量',
    enTitle: 'Fast & Lightweight',
    zhBadge: '低延迟',
    enBadge: 'Low Latency',
    zhDesc: '高并发低延迟，适合纯文本快速抽取与高频对话验证。',
    enDesc: 'Ultra-low latency engine for rapid text extraction and high-frequency interactive chat.',
  },
] as const;

interface HostMetaSpec {
  id: SupportedPluginHostId;
  name: string;
  shortName: string;
  tabSubtitle: string;
  accountProviderName: string;
  enAccountProviderName: string;
  tagline: string;
  enTagline: string;
  supportsAutoCliInstall: boolean;
  supportsBrowserLogin: boolean;
  supportsApiKeyLogin: boolean;
  supportsRouterBinding: boolean;
  supportsAccountLogin: boolean;
  apiKeyLabel: string;
  enApiKeyLabel: string;
  apiKeyPlaceholder: string;
  apiKeyPortalUrl: string | null;
  defaultModel: string;
  fallbackInstallCommand: string;
  restartHint: string | null;
  enRestartHint: string | null;
}

const HOST_SPECS: ReadonlyArray<HostMetaSpec> = [
  ['codex', 'OpenAI Codex CLI', 'Codex CLI', 'OpenAI / ChatGPT', 'OpenAI / ChatGPT', 'OpenAI / ChatGPT',
    '部署 Codex 工作区 MCP 与研究技能，并在当前页面登录你的 ChatGPT / OpenAI 账号',
    'Deploys the Codex workspace MCP & skill and signs in to your ChatGPT / OpenAI account here.',
    1, 1, 1, 1, 1, 'OpenAI API Key（可选免终端直连）', 'OpenAI API Key (Optional direct connect)', 'sk-...',
    'https://platform.openai.com/api-keys', 'default', 'npm install -g @openai/codex && codex login', null, null],
  ['antigravity', 'Google Antigravity', 'Antigravity', 'Google ACP', 'Google Antigravity', 'Google Antigravity',
    '部署 Antigravity MCP 与研究技能，支持内置 Gemini、API Key 或官方 ACP 直连',
    'Deploys Antigravity MCP & research skill with built-in Gemini, API key, or official ACP.',
    0, 1, 1, 1, 1, 'Google Gemini API Key（可选免客户端直连）', 'Google Gemini API Key (Optional clientless direct login)', 'AIza...',
    'https://aistudio.google.com/apikey', 'gemini-4-hydrogen', 'agy acp --login', null, null],
  ['claude_code', 'Claude Code', 'Claude Code', 'Anthropic', 'Anthropic Claude', 'Anthropic Claude',
    '部署项目级 MCP 与 /fieldnotes 技能，支持本机 Claude CLI 会话或 API Key 直连',
    'Deploys project MCP & /fieldnotes skill with local Claude CLI session or API key login.',
    1, 1, 1, 1, 1, 'Anthropic API Key（可选直接登录）', 'Anthropic API Key (Optional direct login)', 'sk-...',
    'https://console.anthropic.com/settings/keys', 'claude-sonnet-4-20250514',
    'npm install -g @anthropic-ai/claude-code && claude auth login', null, null],
  ['cindy', 'Cindy', 'Cindy', 'MCP Only', 'Cindy Agent', 'Cindy Agent',
    '部署 Cindy MCP 与研究技能包，零命令行接入本地工作区',
    'Deploys Cindy MCP & SKILL.md workspace setup for external research workflows.',
    0, 0, 0, 0, 0, 'Cindy API Key', 'Cindy API Key', 'sk-...', null, 'host-agent-session', DEFAULT_NPX_MCP_CMD,
    '部署后请在 Cindy 中重新加载或重启 MCP 会话以识别 FieldNotes 工具。',
    'Restart or reload MCP in Cindy after deploying so it loads FieldNotes tools.'],
  ['cursor', 'Cursor', 'Cursor', 'MCP Only', 'Cursor Agent', 'Cursor Agent',
    '部署 Cursor MCP 与研究技能包，直接在编辑器中联动研究',
    'Deploys Cursor MCP & SKILL.md workspace setup for Composer research workflows.',
    0, 0, 0, 0, 0, 'Cursor API Key', 'Cursor API Key', 'sk-...', null, 'host-agent-session', DEFAULT_NPX_MCP_CMD,
    '部署后请在 Cursor 设置中重载 MCP 或重启编辑器，即可在 Composer 中使用。',
    'Restart or reload MCP settings in Cursor after deploying to expose FieldNotes tools.'],
  ['deepseek_harness', 'DeepSeek', 'DeepSeek', 'DeepSeek V3 / R1', 'DeepSeek 开放平台', 'DeepSeek Platform',
    '部署 DeepSeek MCP 并验证你的 DeepSeek API Key，无需命令行操作',
    'Deploys DeepSeek MCP and verifies your DeepSeek API key with zero CLI steps.',
    0, 0, 1, 1, 1, 'DeepSeek 账号密钥 (API Key)', 'DeepSeek API Key', 'sk-...',
    'https://platform.deepseek.com/api_keys', 'deepseek-chat', 'npm run plugin:install -- --host=deepseek_harness', null, null],
].map((r) => ({
  id: r[0] as SupportedPluginHostId, name: r[1] as string, shortName: r[2] as string, tabSubtitle: r[3] as string,
  accountProviderName: r[4] as string, enAccountProviderName: r[5] as string, tagline: r[6] as string, enTagline: r[7] as string,
  supportsAutoCliInstall: Boolean(r[8]), supportsBrowserLogin: Boolean(r[9]), supportsApiKeyLogin: Boolean(r[10]),
  supportsRouterBinding: Boolean(r[11]), supportsAccountLogin: Boolean(r[12]),
  apiKeyLabel: r[13] as string, enApiKeyLabel: r[14] as string, apiKeyPlaceholder: r[15] as string,
  apiKeyPortalUrl: r[16] as string | null, defaultModel: r[17] as string,
  fallbackInstallCommand: r[18] as string, restartHint: r[19] as string | null, enRestartHint: r[20] as string | null,
}));

const HOST_SPEC_BY_ID = new Map(HOST_SPECS.map((h) => [h.id, h]));

const PROVIDER_TO_HOST: Record<string, SupportedPluginHostId> = {
  'prov-host-codex': 'codex',
  'prov-host-codex-key': 'codex',
  'prov-host-agy': 'antigravity',
  'prov-host-agy-gemini': 'antigravity',
  'prov-host-claude': 'claude_code',
  'prov-host-claude-cli': 'claude_code',
  'prov-host-deepseek': 'deepseek_harness',
};

const SKILL_ROUTING_ROWS: ReadonlyArray<{
  stage: StageId; step: string; zhName: string; enName: string;
  zhScope: string; enScope: string; zhTask: string; enTask: string;
}> = [
  {
    stage: 'sources', step: '01', zhName: '线索整理', enName: 'Data Curation',
    zhScope: '多模态提取 · 研究范围筛选', enScope: 'Multimodal extraction · Study scoping',
    zhTask: '自动提取图文、表格与公式摘录，按对话意图筛选研究范围',
    enTask: 'Auto-extracts text, figures, tables & formulas; scopes excerpts via chat',
  },
  {
    stage: 'ontology', step: '02', zhName: '本体框架', enName: 'Ontology',
    zhScope: '透镜归纳 · 概念模型', enScope: 'Lens induction · Schema design',
    zhTask: '从聚焦摘录归纳三组研究透镜，演化实体与关系结构',
    enTask: 'Induces 3 analytical lenses and evolves custom entity & relation types',
  },
  {
    stage: 'studio', step: '03', zhName: '知识图谱', enName: 'Knowledge Graph',
    zhScope: '图谱构建 · 冲突审计 · 关系梳理', enScope: 'Graph building · Conflict audit · Curation',
    zhTask: '抽取实体关系网络、审计跨资料冲突张力并整理节点关系',
    enTask: 'Extracts grounded graph, audits tensions & organizes entities/relations',
  },
  {
    stage: 'synthesis', step: '04', zhName: '综合成果', enName: 'Synthesis',
    zhScope: '可溯源综述写作', enScope: 'Grounded report synthesis',
    zhTask: '基于图谱与研究摘录生成可逐句溯源的研究框架与报告',
    enTask: 'Drafts traceable research frameworks and reports grounded in graph & excerpts',
  },
];

function buildFallbackHostsFromGuide(guide: PluginInstallGuide | null): ExtendedHostAgentLiveState[] {
  return HOST_SPECS.map((d) => {
    const g = guide?.hosts.find((h) => h.id === d.id);
    return {
      id: d.id, name: d.name, shortName: d.shortName, accountProviderName: d.accountProviderName,
      tagline: d.tagline, supportsAutoCliInstall: d.supportsAutoCliInstall,
      supportsBrowserLogin: d.supportsBrowserLogin, supportsApiKeyLogin: d.supportsApiKeyLogin,
      supportsRouterBinding: d.supportsRouterBinding, supportsAccountLogin: d.supportsAccountLogin,
      apiKeyLabel: d.apiKeyLabel, apiKeyPlaceholder: d.apiKeyPlaceholder,
      apiKeyPortalUrl: d.apiKeyPortalUrl, defaultModel: d.defaultModel,
      fallbackInstallCommand: d.fallbackInstallCommand, restartHint: d.restartHint,
      pluginConfigured: false, cliInstalled: d.id === 'deepseek_harness',
      loggedIn: false, boundInRouter: false, ready: false, statusLabel: '未检测',
      detailMessage: d.tagline, fallbackLoginCommand: d.fallbackInstallCommand,
      configPath: g?.configPath ?? '', skillInstallPath: g?.skillInstallPath ?? '',
      loginSession: null, handshakeVerified: false, mcpHandshakeVerified: false,
      handshakeError: null, cliLoggedIn: false, apiVerified: false, activeProviderId: null,
    };
  });
}

const FORBIDDEN_READY_RE = /插件已自动就绪|已就绪|Plugin ready|account authorization are active/i;

export function localizeHostForUi(host: ExtendedHostAgentLiveState, isEn: boolean): ExtendedHostAgentLiveState {
  const rawDetail = (host.detailMessage || '').trim();
  const hasCjk = /[\u4e00-\u9fff]/.test(rawDetail);
  const mcpOnly = isHostMcpOnly(host);
  const handshakeOk = resolveHostHandshakeVerified(host);
  const loggedIn = !mcpOnly && Boolean(host.loggedIn || host.cliLoggedIn || host.apiVerified);
  const ready = mcpOnly ? Boolean(host.pluginConfigured && handshakeOk) : Boolean(host.ready && handshakeOk && loggedIn);
  const spec = HOST_SPEC_BY_ID.get(host.id)!;
  const meta = isEn ? { accountProviderName: spec.enAccountProviderName, tagline: spec.enTagline, apiKeyLabel: spec.enApiKeyLabel || host.apiKeyLabel } : {};
  const safe = (!isEn || !hasCjk) && rawDetail && !FORBIDDEN_READY_RE.test(rawDetail) ? rawDetail : '';

  if (host.pluginConfigured && !handshakeOk) {
    const err = host.handshakeError;
    return {
      ...host, ...meta, ready: false, boundInRouter: mcpOnly ? false : host.boundInRouter, handshakeVerified: false, mcpHandshakeVerified: false,
      restartHint: isEn ? (host.restartHint ?? spec.enRestartHint) : host.restartHint,
      statusLabel: isEn ? (err ? 'MCP self-check failed' : 'MCP verification pending') : (err ? 'MCP 自检未通过' : 'MCP 待自检验证'),
      detailMessage: err
        ? (safe ? (safe.includes(err) ? safe : `${safe}${isEn ? ` (${err})` : `：${err}`}`) : (isEn ? `MCP stdio initialize handshake failed: ${err}` : `本地 MCP stdio initialize 握手自检未通过：${err}`))
        : (safe || (isEn ? 'Configuration exists on disk. Run Deploy to verify the local MCP stdio handshake.' : '配置文件已存在，请点击部署完成 MCP stdio 握手验证。')),
    };
  }
  if (mcpOnly) {
    const hint = isEn ? spec.enRestartHint : (host.restartHint || spec.restartHint);
    return {
      ...host, ...meta, ready, loggedIn: false, boundInRouter: false, handshakeVerified: handshakeOk, mcpHandshakeVerified: handshakeOk,
      supportsRouterBinding: false, supportsAccountLogin: false, restartHint: hint,
      statusLabel: ready ? (isEn ? 'MCP Ready' : 'MCP 已就绪') : (isEn ? 'Not deployed' : '未部署'),
      detailMessage: ready ? (hint || (isEn ? 'MCP config and SKILL.md verified.' : 'MCP 配置与研究技能已部署并验证通过。')) : (safe || (isEn ? spec.enTagline : host.tagline)),
    };
  }
  if (!loggedIn) {
    return {
      ...host, ...meta, ready: false, loggedIn: false, boundInRouter: false, handshakeVerified: handshakeOk, mcpHandshakeVerified: handshakeOk,
      statusLabel: host.pluginConfigured && handshakeOk ? (isEn ? 'MCP deployed · Sign in required' : 'MCP 已部署 · 待登录账号') : (isEn ? 'Not configured' : '未配置'),
      detailMessage: safe || (isEn ? spec.enTagline : host.tagline),
    };
  }
  return {
    ...host, ...meta, ready, loggedIn, handshakeVerified: handshakeOk, mcpHandshakeVerified: handshakeOk,
    statusLabel: ready ? (isEn ? 'Ready' : '已就绪') : host.pluginConfigured ? (isEn ? 'MCP deployed · Verification required' : 'MCP 已部署 · 待验证') : (isEn ? 'Not configured' : '未配置'),
    detailMessage: isEn ? (hasCjk || !rawDetail ? (ready ? `${host.shortName} MCP plugin and account authorization are active.` : spec.enTagline) : rawDetail) : (rawDetail || host.tagline),
  };
}

function getPrimarySlot(status: ModelOnboardingStatus | null | undefined) {
  return status?.slots?.deep_reasoning?.configured
    ? status.slots.deep_reasoning
    : status?.slots?.fast_extract?.configured
      ? status.slots.fast_extract
      : null;
}

function detectBoundHostFromStatus(status: ModelOnboardingStatus | null): SupportedPluginHostId | null {
  const pid = getPrimarySlot(status)?.providerId;
  return pid ? (PROVIDER_TO_HOST[pid] ?? null) : null;
}

function resolveDefaultMode(
  explicitMode: UnifiedConnectMode | undefined,
  status: ModelOnboardingStatus | null,
  hosts: ExtendedHostsStatusResponse | HostsStatusResponse | null,
): UnifiedConnectMode {
  const builtInReady = isBuiltInGeminiAvailable(status, hosts);
  if (explicitMode) return explicitMode === 'builtin' && !builtInReady ? 'agent' : explicitMode;
  if (detectBoundHostFromStatus(status)) return 'agent';
  if (getPrimarySlot(status)?.providerKind === 'openai_compatible') return 'api';
  return builtInReady ? 'builtin' : 'agent';
}

function pickInitialDirectProfileId(
  status: ModelOnboardingStatus | null | undefined,
  kind: 'gemini_api' | 'openai_compatible',
): string {
  const matches = (status?.providers ?? []).filter((p) => p.kind === kind);
  if (!matches.length) return '__new__';
  const activeId = resolveActiveBoundProviderId(status, kind);
  return activeId && matches.some((p) => p.id === activeId) ? activeId : matches[0]!.id;
}

const DEFAULT_MODEL_FOR = (kind: 'gemini_api' | 'openai_compatible') =>
  kind === 'gemini_api' ? 'gemini-4-hydrogen' : 'qwen2.5-27b-instruct';

const POST_HEADERS = { 'Content-Type': 'application/json', 'X-Requested-With': 'FieldNotes-UI' };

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

  const [guideData, setGuideData] = useState<PluginInstallGuide | null>(initialGuide);
  const [hostsData, setHostsData] = useState<ExtendedHostsStatusResponse | null>(
    () => (initialHostsData as ExtendedHostsStatusResponse | null) ?? null,
  );
  const [hostsLoadError, setHostsLoadError] = useState<string | null>(initialHostsError);
  const [loadingHosts, setLoadingHosts] = useState(false);

  const [mode, setMode] = useState<UnifiedConnectMode>(() =>
    resolveDefaultMode(initialMode, modelStatus, initialHostsData ?? null),
  );
  const userPickedModeRef = useRef(Boolean(initialMode));
  const [activeHostId, setActiveHostId] = useState<SupportedPluginHostId>(
    () => initialActiveHostId ?? detectBoundHostFromStatus(modelStatus) ?? 'codex',
  );

  const [hostBusyMap, setHostBusyMap] = useState<HostBusyMap>({});
  const [directApiBusy, setDirectApiBusy] = useState<'test' | 'save' | null>(null);
  const directBusyRef = useRef<'test' | 'save' | null>(null);
  const setDirectBusy = (next: 'test' | 'save' | null) => {
    directBusyRef.current = next;
    setDirectApiBusy(next);
  };
  const [builtinBusy, setBuiltinBusy] = useState<'test' | 'save' | null>(null);
  const builtinBusyRef = useRef<'test' | 'save' | null>(null);
  const setBuiltinBusyState = (next: 'test' | 'save' | null) => {
    builtinBusyRef.current = next;
    setBuiltinBusy(next);
  };

  const busyReqSeqRef = useRef(0);
  const modalEpochRef = useRef(0);
  const statusFetchSeqRef = useRef(0);
  const prevModelStatusRef = useRef(modelStatus);
  const directTestReqIdRef = useRef(0);
  const builtinTestReqIdRef = useRef(0);
  const currentDirectSnapshotRef = useRef('');
  const currentBuiltinSnapshotRef = useRef('');

  const [bannerMessage, setBannerMessage] = useState<{ tone: 'success' | 'info' | 'warning'; text: string } | null>(null);

  const currentActiveGeminiModel =
    modelStatus?.slots?.deep_reasoning?.providerKind === 'gemini_api'
      ? (modelStatus.slots.deep_reasoning.modelId ?? 'gemini-4-hydrogen')
      : modelStatus?.slots?.multimodal_ingest?.providerKind === 'gemini_api'
        ? (modelStatus.slots.multimodal_ingest.modelId ?? 'gemini-4-hydrogen')
        : 'gemini-4-hydrogen';
  const [builtinModel, setBuiltinModel] = useState(() =>
    BUILTIN_PRESETS.some((p) => p.modelId === currentActiveGeminiModel) ? currentActiveGeminiModel : 'gemini-4-hydrogen',
  );
  const [builtinTestRes, setBuiltinTestRes] = useState<{ res: TestProviderResponse; snapshotKey: string } | null>(null);
  const [fallbackRevealedByHost, setFallbackRevealedByHost] = useState<Partial<Record<SupportedPluginHostId, boolean>>>({});
  const [hostApiKeyDraft, setHostApiKeyDraft] = useState('');
  const [hostModelDraft, setHostModelDraft] = useState('deepseek-chat');
  const [authCodeDraft, setAuthCodeDraft] = useState('');
  const [showKeyOption, setShowKeyOption] = useState(false);
  const [showRelogin, setShowRelogin] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const initSlot = getPrimarySlot(modelStatus);
  const initApiProvider: 'gemini_api' | 'openai_compatible' =
    initSlot?.providerKind === 'openai_compatible' ? 'openai_compatible' : 'gemini_api';
  const initDirectProfileId = pickInitialDirectProfileId(modelStatus, initApiProvider);
  const initDirectProfile =
    initDirectProfileId === '__new__' ? null : ((modelStatus?.providers ?? []).find((p) => p.id === initDirectProfileId) ?? null);

  const [apiProvider, setApiProvider] = useState<'gemini_api' | 'openai_compatible'>(initApiProvider);
  const [selectedDirectProfileId, setSelectedDirectProfileId] = useState(initDirectProfileId);
  const [directApiKey, setDirectApiKey] = useState('');
  const [directBaseUrl, setDirectBaseUrl] = useState(() => initDirectProfile?.baseUrl || 'https://api.openai.com/v1');
  const [directModel, setDirectModel] = useState(() =>
    initDirectProfile
      ? initDirectProfile.verifiedModel || initDirectProfile.defaultModel || (initApiProvider === 'gemini_api' ? 'gemini-4-hydrogen' : 'gpt-4o')
      : initApiProvider === 'openai_compatible' ? initSlot?.modelId || 'gpt-4o' : 'gemini-4-hydrogen',
  );
  const [directUserMultimodal, setDirectUserMultimodal] = useState(() =>
    Boolean(initDirectProfile?.verifiedCapabilities?.includes('multimodal')),
  );
  const [directTakeoverOtherSlots, setDirectTakeoverOtherSlots] = useState(false);
  const [directTestRes, setDirectTestRes] = useState<{ res: TestProviderResponse; snapshotKey: string } | null>(null);
  const [directDraftSavedNotice, setDirectDraftSavedNotice] = useState(false);
  const directUserTouchedRef = useRef(false);

  const invalidateDirectTest = () => {
    directTestReqIdRef.current += 1;
    setDirectTestRes(null);
    if (directBusyRef.current === 'test') setDirectBusy(null);
  };
  const invalidateBuiltinTest = () => {
    builtinTestReqIdRef.current += 1;
    setBuiltinTestRes(null);
    if (builtinBusyRef.current === 'test') setBuiltinBusyState(null);
  };

  useEffect(() => {
    if (prevModelStatusRef.current !== modelStatus) {
      prevModelStatusRef.current = modelStatus;
      statusFetchSeqRef.current += 1;
    }
  }, [modelStatus]);
  useEffect(() => { if (initialGuide) setGuideData(initialGuide); }, [initialGuide]);
  useEffect(() => {
    if (initialHostsData !== undefined) setHostsData((initialHostsData as ExtendedHostsStatusResponse | null) ?? null);
  }, [initialHostsData]);
  useEffect(() => { setHostsLoadError(initialHostsError ?? null); }, [initialHostsError]);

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
    setDirectBusy(null);
    setBuiltinBusyState(null);
    userPickedModeRef.current = Boolean(initialMode);
    const boundHost = detectBoundHostFromStatus(modelStatus);
    if (initialActiveHostId) setActiveHostId(initialActiveHostId);
    else if (boundHost) setActiveHostId(boundHost);
    setMode(resolveDefaultMode(initialMode, modelStatus, hostsData));
    setBuiltinTestRes(null);
    setDirectTestRes(null);
    setDirectTakeoverOtherSlots(false);
    setDirectDraftSavedNotice(false);
    setBannerMessage(null);
  }, [initialActiveHostId, initialMode, open]);

  const builtInGeminiAvailable = isBuiltInGeminiAvailable(modelStatus, hostsData);

  useEffect(() => {
    if (open && !userPickedModeRef.current && !detectBoundHostFromStatus(modelStatus) && builtInGeminiAvailable) {
      const pid = modelStatus?.slots?.deep_reasoning?.configured ? modelStatus.slots.deep_reasoning.providerId : null;
      if (!pid || pid === 'prov-aistudio-builtin-gemini' || pid === 'prov-env-gemini') setMode('builtin');
    } else if (mode === 'builtin' && !builtInGeminiAvailable) {
      setMode('agent');
    }
  }, [open, modelStatus, builtInGeminiAvailable, mode]);

  useEffect(() => {
    if (BUILTIN_PRESETS.some((p) => p.modelId === currentActiveGeminiModel)) setBuiltinModel(currentActiveGeminiModel);
  }, [currentActiveGeminiModel]);

  const directMatchingProfiles = useMemo(
    () => (modelStatus?.providers ?? []).filter((p) => p.kind === apiProvider),
    [modelStatus?.providers, apiProvider],
  );
  const activeDirectBoundProviderId = resolveActiveBoundProviderId(modelStatus, apiProvider);
  const selectedDirectProfile =
    selectedDirectProfileId === '__new__' ? null : (directMatchingProfiles.find((p) => p.id === selectedDirectProfileId) ?? null);

  const applyDirectProfileFields = (prof: typeof selectedDirectProfile, kind: 'gemini_api' | 'openai_compatible') => {
    if (!prof) return;
    setDirectBaseUrl(prof.baseUrl || 'https://api.openai.com/v1');
    setDirectModel(prof.verifiedModel || prof.defaultModel || DEFAULT_MODEL_FOR(kind));
    setDirectUserMultimodal(Boolean(prof.verifiedCapabilities?.includes('multimodal')));
  };

  useEffect(() => {
    const missing = selectedDirectProfileId !== '__new__' && !directMatchingProfiles.some((p) => p.id === selectedDirectProfileId);
    const shouldHydrate = !directUserTouchedRef.current && selectedDirectProfileId === '__new__' && directMatchingProfiles.length > 0;
    if (!missing && !shouldHydrate) return;
    const nextId = pickInitialDirectProfileId(modelStatus, apiProvider);
    if (!missing && nextId === '__new__') return;
    setSelectedDirectProfileId(nextId);
    setDirectTakeoverOtherSlots(false);
    applyDirectProfileFields(nextId === '__new__' ? null : (directMatchingProfiles.find((p) => p.id === nextId) ?? null), apiProvider);
  }, [modelStatus, apiProvider, selectedDirectProfileId, directMatchingProfiles]);

  const directSavedKeyMatchesOrigin =
    apiProvider === 'openai_compatible'
      ? Boolean(selectedDirectProfile?.hasApiKey && doesSavedOriginMatch(selectedDirectProfile, directBaseUrl))
      : Boolean(selectedDirectProfile?.hasApiKey);

  const currentDirectSnapshotKey = buildModelTestSnapshotKey({
    profileId: selectedDirectProfileId === '__new__' ? '__new__' : (selectedDirectProfile?.id ?? null),
    kind: apiProvider,
    baseUrl: apiProvider === 'openai_compatible' ? directBaseUrl : '',
    modelId: directModel,
    authMode: resolveAuthModeForRequest({
      kind: apiProvider,
      draftApiKey: directApiKey,
      baseUrl: apiProvider === 'openai_compatible' ? directBaseUrl : undefined,
      savedProvider: selectedDirectProfileId === '__new__' ? null : selectedDirectProfile,
      envKeyDetected: apiProvider === 'gemini_api' ? Boolean(modelStatus?.envDetected?.geminiApiKey) : false,
    }),
    apiKeyDraft: directApiKey,
    hasSavedApiKey: directSavedKeyMatchesOrigin,
    savedCredentialVersion: selectedDirectProfile?.credentialVersion ?? 0,
    envKeyDetected: apiProvider === 'gemini_api' ? Boolean(modelStatus?.envDetected?.geminiApiKey) : false,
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
    savedProfile: selectedDirectProfileId === '__new__' ? null : selectedDirectProfile,
    createNew: selectedDirectProfileId === '__new__',
    baseUrl: apiProvider === 'openai_compatible' ? directBaseUrl : '',
    modelId: directModel,
    draftApiKey: directApiKey,
    envDetected: modelStatus?.envDetected,
    modelStatusSlots: modelStatus?.slots,
  });

  const fetchHostsStatusJson = useCallback(async (strict: boolean) => {
    const res = await fetch('/api/mcp/hosts/status');
    if (!res.ok) {
      if (!strict) return null;
      const errBody = (await res.json().catch(() => null)) as { message?: string; error?: string } | null;
      throw new Error(errBody?.message || errBody?.error || `HTTP ${res.status}`);
    }
    return (await res.json()) as ExtendedHostsStatusResponse;
  }, []);

  const loadHostsStatus = useCallback(async () => {
    setLoadingHosts(true);
    setHostsLoadError(null);
    try {
      const data = await fetchHostsStatusJson(true);
      setHostsData(data);
      setHostsLoadError(null);
    } catch (err) {
      setHostsData(null);
      setHostsLoadError(err instanceof Error ? err.message : isEn ? 'Failed to load external host statuses.' : '无法读取外部客户端接入状态。');
    } finally {
      setLoadingHosts(false);
    }
  }, [fetchHostsStatusJson, isEn]);

  const refreshHostsStatusSilent = useCallback(async () => {
    try {
      const data = await fetchHostsStatusJson(false);
      if (data) {
        setHostsData(data);
        setHostsLoadError(null);
      }
    } catch { /* silent */ }
  }, [fetchHostsStatusJson]);

  const refreshModelStatusSilent = useCallback(async () => {
    const reqSeq = ++statusFetchSeqRef.current;
    const epoch = modalEpochRef.current;
    try {
      const next = await getModelStatus();
      if (reqSeq === statusFetchSeqRef.current && epoch === modalEpochRef.current) onModelStatusUpdated?.(next);
    } catch { /* silent */ }
  }, [onModelStatusUpdated]);

  const upsertSingleHostInState = useCallback((updated: ExtendedHostAgentLiveState) => {
    setHostsData((prev) => (prev ? { ...prev, hosts: prev.hosts.map((h) => (h.id === updated.id ? updated : h)) } : prev));
  }, []);

  // Read-only GET on modal open (zero POST /setup calls on open or tab switch)
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    if (!initialHostsData && !initialHostsError) {
      setLoadingHosts(true);
      setHostsLoadError(null);
      void fetchHostsStatusJson(true)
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
            setHostsLoadError(err instanceof Error ? err.message : isEn ? 'Failed to load external host statuses.' : '无法读取外部客户端接入状态。');
            setLoadingHosts(false);
          }
        });
    }
    if (!guideData) {
      void getMcpInstallGuide({ maxRetries: 0 })
        .then((g) => { if (!cancelled && g) setGuideData(g); })
        .catch(() => undefined);
    }
    return () => { cancelled = true; };
  }, [open, initialHostsData, initialHostsError, guideData, isEn, fetchHostsStatusJson]);

  const fallbackHosts = useMemo(() => buildFallbackHostsFromGuide(guideData), [guideData]);
  const hostsList = useMemo(
    () => (hostsLoadError ? [] : hostsData?.hosts ?? (loadingHosts ? [] : fallbackHosts)),
    [hostsLoadError, hostsData, loadingHosts, fallbackHosts],
  );
  const rawActiveHost = hostsList.find((h) => h.id === activeHostId) ?? hostsList[0] ?? null;
  const activeHost = useMemo(() => (rawActiveHost ? localizeHostForUi(rawActiveHost, isEn) : null), [rawActiveHost, isEn]);

  useEffect(() => {
    setHostApiKeyDraft('');
    setAuthCodeDraft('');
    setShowKeyOption(false);
    setShowRelogin(false);
    setBannerMessage(null);
    if (activeHost) setHostModelDraft(activeHost.defaultModel || 'deepseek-chat');
  }, [activeHostId, activeHost?.defaultModel]);

  useEffect(() => {
    if (!open || mode !== 'agent' || !activeHost?.loginSession?.active) return;
    const hostId = activeHost.id;
    const timer = window.setInterval(() => {
      void fetch(`/api/mcp/hosts/${hostId}/status`)
        .then(async (res) => (res.ok ? ((await res.json()) as { host: ExtendedHostAgentLiveState }) : null))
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
  }, [open, mode, isEn, activeHost?.id, activeHost?.loginSession?.active, upsertSingleHostInState, refreshModelStatusSilent]);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const startHostBusy = (hostId: SupportedPluginHostId, action: HostBusyAction) => {
    const requestId = ++busyReqSeqRef.current;
    const epoch = modalEpochRef.current;
    setHostBusyMap((prev) => buildHostBusyState(prev, hostId, { action, requestId }));
    return { requestId, epoch };
  };
  const endHostBusy = (hostId: SupportedPluginHostId, token: { requestId: number; epoch: number }) => {
    if (modalEpochRef.current === token.epoch) {
      setHostBusyMap((prev) => clearHostBusyIfMatching(prev, hostId, token.requestId));
    }
  };
  const postHostJson = async <T extends { host?: ExtendedHostAgentLiveState }>(
    url: string,
    body: Record<string, unknown>,
  ) => {
    const res = await fetch(url, { method: 'POST', headers: POST_HEADERS, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => null)) as T | null;
    if (data?.host) upsertSingleHostInState(data.host);
    return { res, data };
  };

  const handleCopy = async (key: string, value: string) => {
    const ok = await copyTextToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1_800);
    } else {
      setCopiedKey(null);
      setBannerMessage({
        tone: 'warning',
        text: isEn ? 'Clipboard copy failed — please copy manually.' : '未能写入剪贴板，请手动复制指令。',
      });
    }
  };

  const handleCopyInstallPrompt = async () => {
    let resolvedGuide = guideData;
    if (!resolvedGuide?.pasteUrlAgentPrompt) {
      try {
        resolvedGuide = await getMcpInstallGuide({ maxRetries: 0 });
        setGuideData(resolvedGuide);
      } catch { /* fallback */ }
    }
    await handleCopy('github-skill', resolveCopyInstallPrompt(resolvedGuide));
  };

  const handleExplicitDeployOrLogin = async () => {
    if (!activeHost) return;
    statusFetchSeqRef.current += 1;
    const targetId = activeHost.id;
    const mcpOnly = isHostMcpOnly(activeHost);
    const token = startHostBusy(targetId, mcpOnly ? 'deploy' : 'login');
    setBannerMessage(null);
    try {
      if (mcpOnly) {
        const { res, data } = await postHostJson<ExtendedHostSetupResponse>(
          `/api/mcp/hosts/${targetId}/setup`,
          { autoInstallCli: false, activateInRouter: false },
        );
        statusFetchSeqRef.current += 1;
        const verified = res.ok && Boolean(data?.ok) && Boolean(data?.handshakeVerified ?? (data?.host ? resolveHostHandshakeVerified(data.host) : false));
        setBannerMessage({
          tone: verified ? 'success' : 'warning',
          text: data?.message || (verified
            ? (isEn ? `${activeHost.shortName} MCP & SKILL.md deployed and verified.` : `${activeHost.shortName} MCP 与研究技能已部署并完成自检验证。`)
            : (isEn ? `Failed to deploy or verify ${activeHost.shortName} MCP.` : `${activeHost.shortName} MCP 部署或握手自检未通过。`)),
        });
        return;
      }
      if (!activeHost.cliInstalled && activeHost.supportsAutoCliInstall) {
        const { data: setupData } = await postHostJson<ExtendedHostSetupResponse>(
          `/api/mcp/hosts/${targetId}/setup`,
          { autoInstallCli: true, activateInRouter: false },
        );
        if (setupData?.fallbackRequired || !setupData?.host?.cliInstalled) {
          statusFetchSeqRef.current += 1;
          setFallbackRevealedByHost((prev) => ({ ...prev, [targetId]: true }));
          if (activeHost.supportsApiKeyLogin) setShowKeyOption(true);
          setBannerMessage({
            tone: 'warning',
            text: setupData?.message || (isEn ? `Could not auto-install ${activeHost.shortName} CLI.` : `无法自动安装 ${activeHost.shortName} CLI。`),
          });
          return;
        }
      }
      const { res, data } = await postHostJson<ExtendedHostLoginResponse>(
        `/api/mcp/hosts/${targetId}/login`,
        { mode: 'device' },
      );
      statusFetchSeqRef.current += 1;
      const verified = res.ok && Boolean(data?.ok) && data?.verified !== false && Boolean(data?.host?.loggedIn);
      if (data?.fallbackRequired || !res.ok || !data?.ok) {
        setFallbackRevealedByHost((prev) => ({ ...prev, [targetId]: true }));
        if (activeHost.supportsApiKeyLogin) setShowKeyOption(true);
        setBannerMessage({
          tone: 'warning',
          text: data?.message || (isEn ? `${activeHost.shortName} connection failed.` : `${activeHost.shortName} 连接失败。`),
        });
      } else {
        setBannerMessage({ tone: verified ? 'success' : 'info', text: data.message });
        if (verified) {
          setShowRelogin(false);
          await Promise.all([refreshModelStatusSilent(), refreshHostsStatusSilent()]);
        }
      }
    } catch (err) {
      setFallbackRevealedByHost((prev) => ({ ...prev, [targetId]: true }));
      setBannerMessage({
        tone: 'warning',
        text: err instanceof Error
          ? (isEn ? `Connection failed: ${err.message}` : `连接遇到问题：${err.message}`)
          : (isEn ? 'Connection incomplete — try the command below.' : '自动连接未完成，请尝试下方备用命令。'),
      });
    } finally {
      endHostBusy(targetId, token);
    }
  };

  const handleHostLoginAction = async (
    action: 'key_login' | 'auth_code',
    body: Record<string, unknown>,
    failFallback: string,
    onSuccess: () => void,
  ) => {
    if (!activeHost) return;
    statusFetchSeqRef.current += 1;
    const targetId = activeHost.id;
    const token = startHostBusy(targetId, action);
    if (action === 'key_login') setBannerMessage(null);
    try {
      const { res, data } = await postHostJson<ExtendedHostLoginResponse>(`/api/mcp/hosts/${targetId}/login`, body);
      statusFetchSeqRef.current += 1;
      const ok = res.ok && Boolean(data?.ok) && data?.verified !== false && (action !== 'key_login' || data?.apiVerified !== false);
      setBannerMessage({
        tone: ok ? 'success' : 'warning',
        text: data?.message || (ok && action === 'key_login' ? (isEn ? `${activeHost.shortName} connected.` : `${activeHost.shortName} 已连接。`) : failFallback),
      });
      if (ok) {
        onSuccess();
        await Promise.all([refreshModelStatusSilent(), refreshHostsStatusSilent()]);
      }
    } catch (err) {
      setBannerMessage({ tone: 'warning', text: err instanceof Error ? err.message : failFallback });
    } finally {
      endHostBusy(targetId, token);
    }
  };

  const handleRefreshHostStatus = async () => {
    if (!activeHost) return;
    const targetId = activeHost.id;
    const token = startHostBusy(targetId, 'recheck');
    setBannerMessage(null);
    try {
      const res = await fetch(`/api/mcp/hosts/${targetId}/status`, { method: 'GET' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { host: ExtendedHostAgentLiveState };
      if (data?.host) {
        upsertSingleHostInState(data.host);
        const loc = localizeHostForUi(data.host, isEn);
        setBannerMessage({ tone: loc.ready ? 'success' : 'info', text: loc.detailMessage });
      }
      await refreshModelStatusSilent();
    } catch (err) {
      setBannerMessage({ tone: 'warning', text: err instanceof Error ? err.message : isEn ? 'Failed to refresh status.' : '刷新状态失败。' });
    } finally {
      endHostBusy(targetId, token);
    }
  };

  const handleDeployOrActivateHost = async (activateEngine: boolean) => {
    if (!activeHost) return;
    statusFetchSeqRef.current += 1;
    const targetId = activeHost.id;
    const token = startHostBusy(targetId, 'deploy');
    setBannerMessage(null);
    try {
      const { res, data } = await postHostJson<ExtendedHostSetupResponse>(
        `/api/mcp/hosts/${targetId}/setup`,
        { autoInstallCli: false, activateInRouter: activateEngine && !isHostMcpOnly(activeHost) },
      );
      statusFetchSeqRef.current += 1;
      const loc = data?.host ? localizeHostForUi(data.host, isEn) : null;
      if (res.ok && data?.ok && loc?.ready) {
        setFallbackRevealedByHost((prev) => ({ ...prev, [targetId]: false }));
        setBannerMessage({
          tone: 'success',
          text: data.host.boundInRouter && !isHostMcpOnly(data.host)
            ? (isEn ? `${data.host.shortName} is now the active AI engine!` : `已将 ${data.host.shortName} 设为当前引擎，Sidekick 已实时同步！`)
            : (isEn ? `${data.host.shortName} MCP verified!` : `${data.host.shortName} MCP 已验证通过！`),
        });
        await Promise.all([refreshModelStatusSilent(), refreshHostsStatusSilent()]);
      } else {
        setBannerMessage({
          tone: 'warning',
          text: data?.message || loc?.detailMessage || (isEn ? 'MCP setup failed.' : 'MCP 部署或校验失败。'),
        });
      }
    } catch (err) {
      setBannerMessage({ tone: 'warning', text: err instanceof Error ? err.message : isEn ? 'MCP setup failed.' : 'MCP 部署失败。' });
    } finally {
      endHostBusy(targetId, token);
    }
  };

  const runGuardedTest = async (
    kind: 'builtin' | 'direct',
    req: TestProviderRequest,
    fallbackMsg: string,
    onPass?: (res: TestProviderResponse) => void,
  ) => {
    const busyRef = kind === 'builtin' ? builtinBusyRef : directBusyRef;
    const reqIdRef = kind === 'builtin' ? builtinTestReqIdRef : directTestReqIdRef;
    const snapRef = kind === 'builtin' ? currentBuiltinSnapshotRef : currentDirectSnapshotRef;
    const setBusy = kind === 'builtin' ? setBuiltinBusyState : setDirectBusy;
    const setRes = kind === 'builtin' ? setBuiltinTestRes : setDirectTestRes;
    if (busyRef.current !== null) return;
    const epoch = modalEpochRef.current;
    const snapshotKey = snapRef.current;
    const reqId = ++reqIdRef.current;
    setBusy('test');
    setRes(null);
    if (kind === 'builtin') setBannerMessage(null);
    const shouldApply = () =>
      epoch === modalEpochRef.current &&
      shouldApplyAsyncTestResponse({ requestId: reqId, latestRequestId: reqIdRef.current, requestSnapshotKey: snapshotKey, currentSnapshotKey: snapRef.current });
    try {
      const res = await (onTestProvider ?? testModelProvider)(req);
      if (!shouldApply()) return;
      setRes({ res, snapshotKey });
      onPass?.(res);
    } catch (err) {
      if (!shouldApply()) return;
      setRes({ snapshotKey, res: { ok: false, latencyMs: 0, message: err instanceof Error ? err.message : fallbackMsg } });
    } finally {
      if (epoch === modalEpochRef.current && reqId === reqIdRef.current && busyRef.current === 'test') setBusy(null);
    }
  };

  const handleTestBuiltinGemini = () =>
    runGuardedTest(
      'builtin',
      { kind: 'gemini_api', authMode: 'saved', modelId: builtinModel, exactModelRequired: true },
      isEn ? 'Built-in Gemini engine check failed.' : '内置 Gemini 引擎连通性检测失败。',
    );

  const handleApplyBuiltinGemini = async () => {
    statusFetchSeqRef.current += 1;
    setBuiltinBusyState('save');
    setBannerMessage(null);
    invalidateBuiltinTest();
    try {
      const next = await (onUpsertProvider ?? upsertModelProvider)({
        id: 'prov-aistudio-builtin-gemini', kind: 'gemini_api', label: 'AI Studio Built-in Gemini',
        authMode: 'saved', defaultModel: builtinModel, enabled: true,
        bindSlots: { multimodal_ingest: builtinModel, fast_extract: builtinModel, deep_reasoning: builtinModel, embedding: 'gemini-embedding-2' },
      });
      statusFetchSeqRef.current += 1;
      onModelStatusUpdated?.(next);
      await refreshHostsStatusSilent();
      setBannerMessage({
        tone: 'success',
        text: isEn ? `AI Studio built-in engine switched to ${builtinModel}.` : `已切换 AI Studio 内置引擎为 ${builtinModel}。`,
      });
    } catch (err) {
      setBannerMessage({ tone: 'warning', text: err instanceof Error ? err.message : isEn ? 'Failed to update built-in engine.' : '更新内置引擎配置失败。' });
    } finally {
      setBuiltinBusyState(null);
    }
  };

  const resetDirectFormTransient = () => {
    directUserTouchedRef.current = true;
    invalidateDirectTest();
    setDirectApiKey('');
    setDirectTakeoverOtherSlots(false);
    setDirectDraftSavedNotice(false);
    setBannerMessage(null);
  };

  const handleSelectDirectProfile = (nextId: string) => {
    resetDirectFormTransient();
    if (nextId === '__new__') {
      setSelectedDirectProfileId('__new__');
      setDirectBaseUrl('https://api.openai.com/v1');
      setDirectModel(DEFAULT_MODEL_FOR(apiProvider));
      setDirectUserMultimodal(false);
      return;
    }
    const chosen = directMatchingProfiles.find((p) => p.id === nextId);
    if (!chosen) return;
    setSelectedDirectProfileId(chosen.id);
    applyDirectProfileFields(chosen, apiProvider);
  };

  const handleSwitchDirectProvider = (nextKind: 'gemini_api' | 'openai_compatible') => {
    resetDirectFormTransient();
    setApiProvider(nextKind);
    const nextId = pickInitialDirectProfileId(modelStatus, nextKind);
    setSelectedDirectProfileId(nextId);
    const nextProf = nextId === '__new__' ? null : ((modelStatus?.providers ?? []).find((p) => p.kind === nextKind && p.id === nextId) ?? null);
    if (nextProf) applyDirectProfileFields(nextProf, nextKind);
    else {
      setDirectBaseUrl('https://api.openai.com/v1');
      setDirectModel(DEFAULT_MODEL_FOR(nextKind));
      setDirectUserMultimodal(false);
    }
  };

  const activeDirectTestRes = directTestRes && directTestRes.snapshotKey === currentDirectSnapshotKey ? directTestRes.res : null;
  const directMultimodalCapable = resolveDirectApiMultimodalCapable({
    apiProvider, testResponse: activeDirectTestRes, userCheckedMultimodal: directUserMultimodal,
  });
  const directBindParams = {
    apiProvider, modelId: directModel, multimodalCapable: directMultimodalCapable,
    userOptedMultimodal: apiProvider === 'openai_compatible' ? directMultimodalCapable : false,
    selectedProfileId: selectedDirectProfileId, modelStatus, takeoverOtherSlots: directTakeoverOtherSlots,
  };
  const directBindingResolution = resolveDirectApiBindSlots(directBindParams);
  const directSlotPreview = buildDirectApiSlotPreview({ ...directBindParams, builtInGeminiAvailable, isEn });

  const handleSaveDirectModel = async (e?: React.FormEvent, asDraft = false) => {
    e?.preventDefault();
    if (!asDraft && !directVerifiedForCurrentSnapshot) {
      setBannerMessage({ tone: 'warning', text: isEn ? 'Please pass a connection test for the current configuration before saving, or save as an unverified draft.' : '请先对当前配置测试连通性通过后再保存生效，或保存为未验证草稿。' });
      return;
    }
    statusFetchSeqRef.current += 1;
    setDirectBusy('save');
    setBannerMessage(null);
    try {
      const cleanModel = directModel.trim() || DEFAULT_MODEL_FOR(apiProvider);
      const creatingNew = selectedDirectProfileId === '__new__';
      const targetProfile = creatingNew ? null : selectedDirectProfile;
      const prevIds = new Set((modelStatus?.providers ?? []).map((p) => p.id));
      const { bindSlots } = resolveDirectApiBindSlots({ ...directBindParams, modelId: cleanModel });
      const payload = buildSaveProviderPayload({
        id: targetProfile?.id, createNew: creatingNew, kind: apiProvider,
        label: targetProfile?.label || (apiProvider === 'gemini_api' ? 'Google Gemini API' : 'Custom OpenAI-Compatible API'),
        baseUrl: apiProvider === 'openai_compatible' ? (directBaseUrl.trim() || 'https://api.openai.com/v1') : undefined,
        draftApiKey: directApiKey, defaultModel: cleanModel, enabled: !asDraft, saveAsDraft: asDraft,
        bindSlots: !asDraft && Object.keys(bindSlots).length > 0 ? bindSlots : undefined,
        savedProvider: targetProfile,
        envKeyDetected: apiProvider === 'gemini_api' && Boolean(modelStatus?.envDetected?.geminiApiKey && !directApiKey.trim()),
      });
      const nextStatus = await (onUpsertProvider ?? upsertModelProvider)(payload);
      statusFetchSeqRef.current += 1;
      onModelStatusUpdated?.(nextStatus);
      await refreshHostsStatusSilent();
      setDirectApiKey('');
      setDirectTakeoverOtherSlots(false);
      if (creatingNew) {
        const created = (nextStatus.providers ?? []).find((p) => p.kind === apiProvider && !prevIds.has(p.id));
        if (created) setSelectedDirectProfileId(created.id);
      }
      setDirectDraftSavedNotice(asDraft);
      setBannerMessage(asDraft
        ? { tone: 'info', text: isEn ? `Saved ${cleanModel} as an unverified draft without disturbing active routing.` : `已将 ${cleanModel} 保存为未验证草稿，当前生效引擎保持不变。` }
        : { tone: 'success', text: isEn ? `Conversation engine ${cleanModel} saved.` : `对话引擎 ${cleanModel} 已保存并更新生效。` });
    } catch (err) {
      setBannerMessage({ tone: 'warning', text: err instanceof Error ? err.message : isEn ? 'Failed to save model settings.' : '保存模型配置失败。' });
    } finally {
      setDirectBusy(null);
    }
  };

  const handleTestDirectModel = () =>
    runGuardedTest(
      'direct',
      buildTestProviderPayload({
        kind: apiProvider,
        baseUrl: apiProvider === 'openai_compatible' ? (directBaseUrl.trim() || 'https://api.openai.com/v1') : undefined,
        draftApiKey: directApiKey,
        modelId: directModel.trim() || (apiProvider === 'gemini_api' ? 'gemini-3.1-flash-lite' : 'gpt-4o'),
        exactModelRequired: true,
        savedProvider: selectedDirectProfileId === '__new__' ? null : selectedDirectProfile,
        envKeyDetected: apiProvider === 'gemini_api' ? Boolean(modelStatus?.envDetected?.geminiApiKey) : false,
      }),
      isEn ? 'Connection test failed.' : '连接测试失败。',
      (res) => {
        if (res.ok && res.capability === 'multimodal') setDirectUserMultimodal(true);
        else if (res.ok && (res.capability === 'chat' || res.capability === 'cli_text')) setDirectUserMultimodal(false);
      },
    );

  const applyEndpointPreset = (url: string, model: string) => {
    directUserTouchedRef.current = true;
    invalidateDirectTest();
    setDirectDraftSavedNotice(false);
    setDirectBaseUrl(url);
    setDirectModel(model);
    setDirectApiKey('');
    setDirectUserMultimodal(false);
  };

  const isCloudAiStudio = hostsData?.runtimeEnvironment === 'cloud_aistudio';
  const activeHostBusy = activeHost ? (hostBusyMap[activeHost.id] ?? null) : null;
  const isCurrentHostBusy = activeHostBusy !== null;
  const activeMcpOnly = activeHost ? isHostMcpOnly(activeHost) : false;
  const activeHandshakeOk = activeHost ? resolveHostHandshakeVerified(activeHost) : false;
  const isFallbackVisible = activeHost ? Boolean(fallbackRevealedByHost[activeHost.id]) : false;
  const showLoginForm = activeHost ? activeMcpOnly || !activeHost.ready || showRelogin : false;

  const activeProviderDisplay = (() => {
    if (!activeHost || activeMcpOnly) return null;
    const pid =
      activeHost.activeProviderId ||
      (activeHost.boundInRouter
        ? (modelStatus?.slots?.deep_reasoning?.providerId ?? modelStatus?.slots?.fast_extract?.providerId ?? null)
        : null);
    if (!pid) return null;
    const prof = modelStatus?.providers?.find((p) => p.id === pid);
    if (prof) return `${prof.label} (${pid})`;
    const acct = (activeHost.accounts ?? activeHost.matchedProfiles ?? []).find((a) => a.id === pid);
    return acct && acct.label && acct.label !== pid ? `${acct.label} (${pid})` : pid;
  })();

  const activeEngineLabel = modelStatus?.activeConversationEngine?.configured
    ? `${modelStatus.activeConversationEngine.serviceLabel}${modelStatus.activeConversationEngine.modelId ? ` · ${modelStatus.activeConversationEngine.modelId}` : ''}`
    : modelStatus?.slots?.deep_reasoning?.configured
      ? `${modelStatus.slots.deep_reasoning.providerLabel ?? modelStatus.slots.deep_reasoning.providerId ?? ''}${modelStatus.slots.deep_reasoning.modelId ? ` · ${modelStatus.slots.deep_reasoning.modelId}` : ''}`
      : isEn ? 'existing active engine' : '当前已生效引擎';

  const modeTabs: Array<{ id: UnifiedConnectMode; label: string; testId: string; show: boolean }> = [
    { id: 'builtin', label: isEn ? 'Built-in Gemini' : 'AI Studio 内置引擎', testId: 'connect-mode-builtin', show: builtInGeminiAvailable },
    { id: 'agent', label: isEn ? 'One-Click Agent' : 'Agent 一键接入', testId: 'connect-mode-agent', show: true },
    { id: 'api', label: isEn ? 'Model API' : '基础模型 API', testId: 'connect-mode-api', show: true },
  ];

  const refreshStatusBtn = (disabled: boolean) => (
    <button
      type="button"
      data-testid="refresh-host-status-btn"
      disabled={disabled}
      onClick={() => void handleRefreshHostStatus()}
      className={CLS_BTN_SECONDARY}
    >
      <RefreshCw className={`w-3.5 h-3.5 ${activeHostBusy?.action === 'recheck' ? 'animate-spin' : ''}`} aria-hidden="true" />
      <span>{isEn ? 'Refresh Status' : '刷新状态'}</span>
    </button>
  );

  const t = (en: string, zh: string) => (isEn ? en : zh);
  const inputCls = 'h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]';

  return (
    <div
      role="dialog" aria-modal="true" aria-label={t('Connect AI & Agent', '连接 AI 与插件')}
      data-testid="plugin-connect-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="w-full max-w-[780px] max-h-[88vh] overflow-y-auto rounded-[10px] border border-[var(--border)] bg-[var(--surface)] shadow-xl p-5 space-y-5">
        <div className="flex items-start justify-between gap-3 pb-3 border-b border-[var(--border)]">
          <div className="space-y-1 min-w-0">
            <h2 className="text-[17px] font-semibold text-[var(--ink)]">{t('AI Engine & Agent Setup', 'AI 引擎与 Agent 设置')}</h2>
            <p className="text-[12px] text-[var(--ink-secondary)]">
              {t('Choose a built-in engine, connect an external MCP client, or bring your own API key.', '可直接使用内置引擎、接入外部 MCP 客户端（Codex / Claude Code / Antigravity / Cindy / Cursor / DeepSeek），或填入模型接口密钥。')}
            </p>
          </div>
          <button type="button" data-testid="close-plugin-modal-btn" aria-label={t('Close', '关闭')} onClick={onClose} className="w-8 h-8 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] inline-flex items-center justify-center text-[var(--ink-secondary)] cursor-pointer shrink-0">
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <section data-testid="ai-layer-interactive-chat" className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13.5px] font-semibold text-[var(--ink)]">{t('01. Interactive Conversation Layer', '01. 交互对话层')}</span>
            <span className="text-[var(--ink-secondary)]" aria-hidden="true">·</span>
            <span className="text-[12px] text-[var(--ink-secondary)]">{t('Read-only status check on open', '打开与切换仅执行只读检测')}</span>
          </div>

          <div role="tablist" className="flex flex-wrap items-center gap-1.5">
            {modeTabs.filter((m) => m.show).map((tab) => (
              <button
                key={tab.id} type="button" role="tab" data-testid={tab.testId} aria-selected={mode === tab.id}
                onClick={() => { userPickedModeRef.current = true; setMode(tab.id); setBannerMessage(null); }}
                className={`min-h-[34px] px-3 rounded-[6px] border text-[12px] cursor-pointer whitespace-nowrap transition-colors ${mode === tab.id ? 'border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold' : 'border-[var(--border)] bg-[var(--surface)] text-[var(--ink-body)] hover:bg-[var(--subtle)] font-medium'}`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {bannerMessage && (
            <div role="status" className={`rounded-[6px] px-3 py-2 text-[12px] flex items-center gap-2 ${bannerMessage.tone === 'success' ? CLS_BADGE_OK : bannerMessage.tone === 'warning' ? CLS_BADGE_ERR : CLS_BADGE_NEUTRAL}`}>
              {bannerMessage.tone === 'success' ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" /> : <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
              <span className="break-words">{bannerMessage.text}</span>
            </div>
          )}

          {mode === 'builtin' && builtInGeminiAvailable && (
            <div data-testid="builtin-gemini-panel" className="space-y-4 pt-3 border-t border-[var(--border)]">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[15px] font-semibold text-[var(--ink)]">{t('AI Studio Built-in Gemini Engine', 'AI Studio 内置 Gemini 引擎')}</h3>
                  <span className="text-[var(--ink-secondary)]" aria-hidden="true">·</span>
                  <span data-testid="builtin-gemini-status" className="text-[12px] font-medium inline-flex items-center gap-1 text-[var(--success-text)]">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('Active · Zero-config ready', '已就绪 · 开箱即用')}</span>
                  </span>
                </div>
                <p className="text-[12.5px] text-[var(--ink-secondary)] leading-relaxed">
                  {t('Powered directly by the AI Studio server-side Gemini SDK. Real PDF/audio/image/video extraction, 3-lens ontology induction, knowledge graph extraction, and autonomous Sidekick tools work immediately without installing any CLI.', '直接由 AI Studio 服务端 Gemini SDK 驱动。支持真实 PDF / 音视频 / 图片多模态摘录提取、三视角本体归纳、知识图谱抽取与自主 Sidekick 工具调用，无需安装本机 CLI 或手动填写 API Key。')}
                </p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {BUILTIN_PRESETS.map((preset) => (
                  <button
                    key={preset.modelId} type="button" data-testid={`builtin-preset-${preset.modelId}`} aria-pressed={builtinModel === preset.modelId}
                    onClick={() => { invalidateBuiltinTest(); setBuiltinModel(preset.modelId); }}
                    className={`rounded-[8px] border px-3.5 py-3 text-left transition-colors cursor-pointer space-y-1 ${builtinModel === preset.modelId ? 'border-[var(--accent)] bg-[var(--accent-tint)]' : 'border-[var(--border)] bg-[var(--rail-bg)] hover:border-[var(--border-hover)]'}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[13px] font-semibold text-[var(--ink)]">{isEn ? preset.enTitle : preset.zhTitle}</span>
                      <span className="text-[11px] font-medium text-[var(--accent-text)]">{isEn ? preset.enBadge : preset.zhBadge}</span>
                    </div>
                    <p className="text-[11.5px] text-[var(--ink-body)] tabular-nums">{preset.modelId}</p>
                    <p className="text-[11.5px] text-[var(--ink-secondary)] leading-snug">{isEn ? preset.enDesc : preset.zhDesc}</p>
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[var(--ink-secondary)]">
                <span>
                  {t('Conversation engine: ', '当前对话引擎：')}
                  <span className="text-[var(--ink-body)] tabular-nums">
                    {modelStatus?.slots?.deep_reasoning?.configured ? `${modelStatus.slots.deep_reasoning.providerLabel ?? 'Gemini'} · ${modelStatus.slots.deep_reasoning.modelId ?? currentActiveGeminiModel}` : currentActiveGeminiModel}
                  </span>
                </span>
                <span aria-hidden="true">·</span>
                <span data-testid="builtin-bound-task-summary">{formatBuiltinBoundTaskSummary(modelStatus, isEn)}</span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <button type="button" data-testid="test-builtin-gemini-btn" disabled={builtinBusy !== null} onClick={() => void handleTestBuiltinGemini()} className={CLS_BTN_SECONDARY}>
                  {builtinBusy === 'test' && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
                  <span>{t('Test Engine Connection', '测试引擎连通性')}</span>
                </button>
                <button type="button" data-testid="apply-builtin-gemini-btn" disabled={builtinBusy !== null} onClick={() => void handleApplyBuiltinGemini()} className={CLS_BTN_PRIMARY}>
                  {builtinBusy === 'save' ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Check className="w-3.5 h-3.5" aria-hidden="true" />}
                  <span>{t('Apply Built-in Engine', '应用内置引擎')}</span>
                </button>
              </div>
              {builtinTestRes && builtinTestRes.snapshotKey === currentBuiltinSnapshotKey && (
                <p role="status" data-testid="builtin-gemini-test-result" className={`text-[12px] ${builtinTestRes.res.ok && !builtinTestRes.res.modelMismatch ? 'text-[var(--success-text)]' : 'text-[var(--danger-text)]'}`}>
                  {builtinTestRes.res.ok && !builtinTestRes.res.modelMismatch ? t(`Engine live (${builtinTestRes.res.latencyMs}ms) · ${builtinTestRes.res.message}`, `引擎连通正常 (${builtinTestRes.res.latencyMs}ms) · ${builtinTestRes.res.message}`) : builtinTestRes.res.message}
                </p>
              )}
            </div>
          )}

          {mode === 'agent' && (
            <div className="space-y-4">
              {isCloudAiStudio && (
                <p data-testid="cloud-agent-optional-note" className="text-[12px] text-[var(--ink-body)] leading-relaxed pt-1 border-t border-[var(--border)]">
                  {t('Built-in Gemini is already running in AI Studio. Local CLI agents are only needed for local machines; DeepSeek can be connected directly with an API key below.', '当前云端 AI Studio 已直接启用内置 Gemini 引擎；外部本地 CLI 仅在本地部署时使用，DeepSeek 可在下方直接输入账号密钥连接。')}
                </p>
              )}
              {!hostsList.some((h) => h.ready) && (
                <div data-testid="plugin-zero-cli-onboarding" className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3.5 space-y-2.5">
                  <div className="space-y-0.5">
                    <p className="text-[12.5px] font-semibold text-[var(--ink)]">{t('Quick start without terminal setup', '免终端快速接入')}</p>
                    <p className="text-[12px] text-[var(--ink-secondary)]">{t('Browse the preloaded research project right away, or connect a local/cloud model directly.', '无需配置即可浏览预置研究示例，也可以直接连接本机或云端模型服务。')}</p>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button" data-testid="onboarding-path-local-model"
                      onClick={() => { userPickedModeRef.current = true; setMode('api'); setApiProvider('openai_compatible'); setSelectedDirectProfileId('__new__'); applyEndpointPreset('http://127.0.0.1:11434/v1', 'qwen2.5:14b'); }}
                      className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-3 py-2.5 text-left cursor-pointer space-y-0.5"
                    >
                      <p className="text-[12px] font-semibold text-[var(--ink)]">{t('Connect local model service', '连接本机模型服务')}</p>
                      <p className="text-[11.5px] text-[var(--ink-secondary)] leading-snug">{t('Use Ollama or LM Studio on your machine without any cloud API key.', '直接使用 Ollama 或 LM Studio 等本地端点，无需填入云端密钥。')}</p>
                    </button>
                    <button
                      type="button" data-testid="onboarding-path-api-key"
                      onClick={() => { userPickedModeRef.current = true; setMode('api'); }}
                      className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--accent)] px-3 py-2.5 text-left cursor-pointer space-y-0.5"
                    >
                      <p className="text-[12px] font-semibold text-[var(--ink)]">{t('Enter a model API key', '填入模型密钥')}</p>
                      <p className="text-[11.5px] text-[var(--ink-secondary)] leading-snug">{t('Connect Gemini or any OpenAI-compatible provider directly in seconds.', '填入 Gemini 或 OpenAI 兼容 API Key，立即开启全流程分析。')}</p>
                    </button>
                  </div>
                </div>
              )}

              <div data-testid="plugin-github-mcp-quickstart" className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <p className="text-[12px] font-semibold text-[var(--ink)]">{t('Install MCP & Skill via GitHub URL', '贴 GitHub 地址或一行命令直装 MCP 与 Skill')}</p>
                  <p className="text-[11.5px] text-[var(--ink-secondary)] truncate tabular-nums">{guideData?.npxMcpCommand ?? DEFAULT_NPX_MCP_CMD}</p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button type="button" data-testid="copy-npx-mcp-btn" onClick={() => void handleCopy('npx-mcp', guideData?.npxMcpCommand ?? DEFAULT_NPX_MCP_CMD)} className={CLS_BTN_SECONDARY}>
                    {copiedKey === 'npx-mcp' ? <Check className="w-3 h-3 text-[var(--success-text)]" aria-hidden="true" /> : <Copy className="w-3 h-3 text-[var(--ink-secondary)]" aria-hidden="true" />}
                    <span>{copiedKey === 'npx-mcp' ? t('Copied', '已复制') : t('Copy MCP Command', '复制 MCP 命令')}</span>
                  </button>
                  <button type="button" data-testid="copy-github-skill-btn" onClick={() => void handleCopyInstallPrompt()} className={CLS_BTN_SECONDARY}>
                    {copiedKey === 'github-skill' ? <Check className="w-3 h-3 text-[var(--success-text)]" aria-hidden="true" /> : <Copy className="w-3 h-3 text-[var(--ink-secondary)]" aria-hidden="true" />}
                    <span>{copiedKey === 'github-skill' ? t('Copied', '已复制') : t('Copy Install Prompt', '复制直装指令')}</span>
                  </button>
                </div>
              </div>

              <p className="text-[12px] text-[var(--ink-secondary)] leading-relaxed">
                {t('Select a client below to inspect target config paths, deploy MCP + SKILL.md, or sign in to supported engines:', '在下方选择 Codex、Claude Code、Antigravity、Cindy、Cursor 或 DeepSeek，查看配置路径并按需部署 MCP 或绑定引擎：')}
              </p>

              {hostsLoadError ? (
                <div role="alert" data-testid="hosts-status-error-panel" className={`rounded-[8px] p-4 flex flex-wrap items-center justify-between gap-3 ${CLS_BADGE_ERR}`}>
                  <div className="space-y-0.5 min-w-0">
                    <p className="text-[12.5px] font-semibold">{t('Failed to load external host statuses', '无法加载外部客户端状态')}</p>
                    <p className="text-[12px] break-words">{hostsLoadError}</p>
                  </div>
                  <button type="button" data-testid="retry-hosts-status-btn" onClick={() => void loadHostsStatus()} className={CLS_BTN_SECONDARY}>
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{t('Retry', '重试加载')}</span>
                  </button>
                </div>
              ) : loadingHosts && !hostsData ? (
                <div data-testid="hosts-status-loading" className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] px-4 py-6 flex items-center justify-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  <span>{t('Checking external host configurations…', '正在只读检测外部客户端配置状态…')}</span>
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                    {HOST_SPECS.map((tab) => {
                      const rawItem = hostsList.find((h) => h.id === tab.id);
                      const item = rawItem ? localizeHostForUi(rawItem, isEn) : null;
                      const selected = activeHostId === tab.id;
                      const busy = isHostBusy(hostBusyMap, tab.id);
                      return (
                        <button
                          key={tab.id} type="button" data-testid={`plugin-host-tab-${tab.id}`} aria-pressed={selected}
                          onClick={() => setActiveHostId(tab.id)}
                          className={`rounded-[8px] border px-3 py-2 text-left transition-colors cursor-pointer space-y-0.5 ${selected ? 'border-[var(--accent)] bg-[var(--accent-tint)]' : 'border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-hover)]'}`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span className="text-[12.5px] font-semibold text-[var(--ink)] truncate">{tab.shortName}</span>
                            {busy ? <Loader2 className="w-3 h-3 animate-spin text-[var(--accent-text)] shrink-0" aria-hidden="true" /> : item?.ready ? <CheckCircle2 className="w-3.5 h-3.5 text-[var(--success-text)] shrink-0" aria-hidden="true" /> : null}
                          </div>
                          <p className="text-[10.5px] text-[var(--ink-secondary)] truncate">{tab.tabSubtitle}</p>
                        </button>
                      );
                    })}
                  </div>

                  {activeHost && (
                    <div data-testid={`plugin-host-panel-${activeHost.id}`} className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] p-4 space-y-3.5">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-[14.5px] font-semibold text-[var(--ink)]">{activeHost.name}</h3>
                            <span className={`px-2 py-0.5 rounded-[5px] text-[11px] font-semibold inline-flex items-center gap-1 ${activeHost.ready ? CLS_BADGE_OK : activeHost.pluginConfigured && !activeHandshakeOk ? CLS_BADGE_ERR : CLS_BADGE_NEUTRAL}`}>
                              {activeHost.ready ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" /> : activeHost.pluginConfigured && !activeHandshakeOk ? <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" /> : null}
                              <span>{activeHost.statusLabel}</span>
                            </span>
                          </div>
                          <p className="text-[12px] text-[var(--ink-secondary)] leading-relaxed">{activeHost.detailMessage}</p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {activeHost.ready && !activeMcpOnly && !activeHost.boundInRouter && (
                            <button type="button" data-testid={`activate-host-${activeHost.id}`} disabled={isCurrentHostBusy} onClick={() => void handleDeployOrActivateHost(true)} className={CLS_BTN_PRIMARY}>
                              {activeHostBusy?.action === 'deploy' && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
                              <span>{t('Set Active Engine', '设为当前引擎')}</span>
                            </button>
                          )}
                          {activeHost.ready && !activeMcpOnly && (
                            <button type="button" data-testid={`switch-account-${activeHost.id}`} onClick={() => setShowRelogin((v) => !v)} className={CLS_BTN_SECONDARY}>
                              {t('Switch Account', '切换账号')}
                            </button>
                          )}
                          {refreshStatusBtn(isCurrentHostBusy)}
                        </div>
                      </div>

                      {!activeMcpOnly && (
                        <div className="flex flex-wrap items-center gap-2 text-[11px]">
                          <span data-testid={`host-cli-auth-${activeHost.id}`} className={`px-2 py-0.5 rounded-[5px] font-medium ${activeHost.cliLoggedIn ? CLS_BADGE_OK : CLS_BADGE_NEUTRAL}`}>
                            {activeHost.cliLoggedIn ? t('CLI signed in', 'CLI 已登录') : t('CLI not signed in', 'CLI 未登录')}
                          </span>
                          <span data-testid={`host-api-auth-${activeHost.id}`} className={`px-2 py-0.5 rounded-[5px] font-medium ${activeHost.apiVerified ? CLS_BADGE_OK : CLS_BADGE_NEUTRAL}`}>
                            {activeHost.apiVerified ? t('API key verified', 'API 密钥已验证') : activeHost.hasStoredKey ? t('Stored key (unverified)', '已存密钥（待验证）') : t('No API key', '未配置 API 密钥')}
                          </span>
                          {activeProviderDisplay && (
                            <span data-testid="active-host-provider-identity" className="text-[var(--ink-secondary)]">
                              {t(`Active provider: ${activeProviderDisplay}`, `当前绑定服务：${activeProviderDisplay}`)}
                            </span>
                          )}
                        </div>
                      )}

                      {!activeMcpOnly && (activeHost.accounts ?? activeHost.matchedProfiles ?? []).length > 0 && (
                        <div data-testid="host-matched-accounts-indicator" className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          <span className="text-[var(--ink-secondary)]">{t('Matched profiles:', '已匹配账号：')}</span>
                          {(activeHost.accounts ?? activeHost.matchedProfiles ?? []).map((acct) => {
                            const isActive = Boolean(acct.active || (activeHost.activeProviderId && acct.id === activeHost.activeProviderId));
                            return (
                              <span key={acct.id} data-testid={`host-account-badge-${acct.id}`} data-active={isActive ? 'true' : 'false'} className={`px-2 py-0.5 rounded-[5px] border tabular-nums ${isActive ? 'border-[var(--accent)] bg-[var(--accent-tint)] text-[var(--accent-text)] font-semibold' : CLS_BADGE_NEUTRAL}`}>
                                {acct.label || acct.id}{acct.maskedApiKey ? ` · ${acct.maskedApiKey}` : ''}{isActive ? t(' · Active', ' · 当前生效') : ''}
                              </span>
                            );
                          })}
                        </div>
                      )}

                      <div data-testid={`host-target-paths-${activeHost.id}`} className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] px-3 py-2 text-[11px] text-[var(--ink-secondary)] space-y-0.5">
                        <p className="truncate"><strong className="text-[var(--ink)]">{t('Config: ', '配置路径：')}</strong>{activeHost.configPath || t('Managed automatically', '自动定位')}</p>
                        <p className="truncate"><strong className="text-[var(--ink)]">{t('Skill: ', '技能路径：')}</strong>{activeHost.skillInstallPath || t('Managed automatically', '自动定位')}</p>
                      </div>

                      {activeHost.restartHint && activeHandshakeOk && (
                        <p data-testid={`host-restart-guidance-${activeHost.id}`} className="text-[11.5px] text-[var(--ink-secondary)]">{activeHost.restartHint}</p>
                      )}

                      {showLoginForm && (
                        <div className="space-y-3 pt-1">
                          <div className="flex flex-wrap items-center gap-2">
                            {activeMcpOnly ? (
                              <button type="button" data-testid="deploy-mcp-only-btn" disabled={isCurrentHostBusy} onClick={() => void handleExplicitDeployOrLogin()} className={CLS_BTN_PRIMARY}>
                                {activeHostBusy?.action === 'deploy' ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Terminal className="w-3.5 h-3.5" aria-hidden="true" />}
                                <span>{activeHost.pluginConfigured && activeHandshakeOk ? t('Redeploy & Verify MCP', '重新部署并验证 MCP') : t('Deploy MCP & Verify', '部署并验证 MCP')}</span>
                              </button>
                            ) : activeHost.supportsBrowserLogin ? (
                              <button type="button" data-testid={`one-click-login-${activeHost.id}`} disabled={isCurrentHostBusy} onClick={() => void handleExplicitDeployOrLogin()} className={CLS_BTN_PRIMARY}>
                                {activeHostBusy?.action === 'login' ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <LogIn className="w-3.5 h-3.5" aria-hidden="true" />}
                                <span>{t(`Connect ${activeHost.shortName}`, `一键连接 ${activeHost.shortName}`)}</span>
                              </button>
                            ) : null}
                            {!activeMcpOnly && activeHost.supportsApiKeyLogin && activeHost.id !== 'deepseek_harness' && (
                              <button type="button" data-testid={`toggle-key-login-${activeHost.id}`} onClick={() => setShowKeyOption((v) => !v)} className={CLS_BTN_SECONDARY}>
                                <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>{showKeyOption ? t('Hide API Key Form', '收起密钥输入') : t('Use API Key Instead', '使用密钥直接登录')}</span>
                              </button>
                            )}
                          </div>

                          {activeHost.loginSession && (activeHost.loginSession.authUrl || activeHost.loginSession.userCode) && (
                            <div data-testid={`active-oauth-box-${activeHost.id}`} className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3.5 space-y-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-[12.5px] font-semibold text-[var(--ink)]">{t(`Complete ${activeHost.accountProviderName} authorization`, `完成 ${activeHost.accountProviderName} 账号授权`)}</span>
                                {activeHost.loginSession.active && (
                                  <span className="text-[11.5px] text-[var(--ink-secondary)] inline-flex items-center gap-1.5">
                                    <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                                    <span>{t('Waiting for authorization…', '正在等待授权完成…')}</span>
                                  </span>
                                )}
                              </div>
                              {activeHost.loginSession.userCode && (
                                <div className="flex items-center justify-between gap-2 py-1.5 px-3 rounded-[6px] bg-[var(--subtle)]">
                                  <span className="text-[12px] text-[var(--ink-secondary)]">
                                    {t('One-time device code:', '一次性设备验证码：')}
                                    <strong className="ml-1.5 text-[14px] text-[var(--ink)] tracking-wider tabular-nums">{activeHost.loginSession.userCode}</strong>
                                  </span>
                                  <button type="button" onClick={() => void handleCopy('device-code', activeHost.loginSession!.userCode!)} className="text-[12px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1 cursor-pointer whitespace-nowrap">
                                    {copiedKey === 'device-code' ? <Check className="w-3.5 h-3.5" aria-hidden="true" /> : <Copy className="w-3.5 h-3.5" aria-hidden="true" />}
                                    <span>{copiedKey === 'device-code' ? t('Copied', '已复制') : t('Copy Code', '复制验证码')}</span>
                                  </button>
                                </div>
                              )}
                              {activeHost.loginSession.authUrl && (
                                <a href={activeHost.loginSession.authUrl} target="_blank" rel="noopener noreferrer" className={CLS_BTN_SECONDARY}>
                                  <span>{t('Open Official Authorization Page', '打开官方授权页面')}</span>
                                  <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
                                </a>
                              )}
                              {activeHost.loginSession.acceptsCodeInput && (
                                <form onSubmit={(e) => { e.preventDefault(); if (authCodeDraft.trim()) void handleHostLoginAction('auth_code', { mode: 'code', authCode: authCodeDraft.trim() }, t('Code verification failed.', '授权码校验失败。'), () => setAuthCodeDraft('')); }} className="flex items-center gap-2 pt-1">
                                  <input type="text" value={authCodeDraft} onChange={(e) => setAuthCodeDraft(e.target.value)} placeholder={t('Paste authorization code…', '粘贴页面返回的授权码…')} aria-label={t('Authorization code', '授权码')} className="flex-1 min-w-0 h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
                                  <button type="submit" disabled={!authCodeDraft.trim() || isCurrentHostBusy} className={CLS_BTN_SECONDARY}>{t('Verify Code', '确认授权码')}</button>
                                </form>
                              )}
                            </div>
                          )}

                          {!activeMcpOnly && activeHost.supportsApiKeyLogin && (activeHost.id === 'deepseek_harness' || showKeyOption) && (
                            <form
                              data-testid={`host-key-login-form-${activeHost.id}`}
                              onSubmit={(e) => { e.preventDefault(); void handleHostLoginAction('key_login', { mode: 'api_key', apiKey: hostApiKeyDraft.trim(), modelId: hostModelDraft.trim() || activeHost.defaultModel }, t('API key verification failed.', '账号密钥验证失败。'), () => { setHostApiKeyDraft(''); setShowRelogin(false); }); }}
                              className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3.5 space-y-2.5"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <label htmlFor={`host-key-input-${activeHost.id}`} className="text-[12px] font-medium text-[var(--ink)]">{activeHost.apiKeyLabel}</label>
                                {activeHost.apiKeyPortalUrl && (
                                  <a href={activeHost.apiKeyPortalUrl} target="_blank" rel="noopener noreferrer" className="text-[11px] text-[var(--accent-text)] hover:underline inline-flex items-center gap-1">
                                    <span>{t('Get API Key', '获取密钥')}</span>
                                    <ExternalLink className="w-3 h-3" aria-hidden="true" />
                                  </a>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                <input id={`host-key-input-${activeHost.id}`} data-testid={`host-key-input-${activeHost.id}`} type="password" value={hostApiKeyDraft} onChange={(e) => setHostApiKeyDraft(e.target.value)} placeholder={activeHost.apiKeyPlaceholder} className="flex-1 min-w-[200px] h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
                                <button type="submit" data-testid={`host-key-submit-${activeHost.id}`} disabled={!hostApiKeyDraft.trim() || isCurrentHostBusy} className={CLS_BTN_PRIMARY}>
                                  {activeHostBusy?.action === 'key_login' && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
                                  <span>{t('Verify & Connect', '验证并连接')}</span>
                                </button>
                              </div>
                            </form>
                          )}
                        </div>
                      )}

                      {isFallbackVisible && (
                        <div data-testid={`terminal-fallback-${activeHost.id}`} className="rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-1.5 text-[11.5px]">
                          <p className="font-medium text-[var(--ink)]">{t('Manual terminal fallback command:', '备用终端安装 / 登录命令：')}</p>
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[var(--ink-body)] truncate tabular-nums">{activeHost.fallbackLoginCommand || activeHost.fallbackInstallCommand}</span>
                            <button type="button" onClick={() => void handleCopy(`fb-${activeHost.id}`, activeHost.fallbackLoginCommand || activeHost.fallbackInstallCommand)} className={CLS_BTN_SECONDARY}>
                              {copiedKey === `fb-${activeHost.id}` ? <Check className="w-3 h-3" aria-hidden="true" /> : <Copy className="w-3 h-3" aria-hidden="true" />}
                              <span>{copiedKey === `fb-${activeHost.id}` ? t('Copied', '已复制') : t('Copy', '复制')}</span>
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

          {mode === 'api' && (
            <form onSubmit={(e) => void handleSaveDirectModel(e, false)} data-testid="direct-model-api-panel" className="space-y-4 pt-1 border-t border-[var(--border)]">
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                <div className="inline-flex items-center gap-1 p-1 rounded-[8px] bg-[var(--subtle)] border border-[var(--border)]">
                  {(['gemini_api', 'openai_compatible'] as const).map((kind) => (
                    <button key={kind} type="button" onClick={() => handleSwitchDirectProvider(kind)} className={`min-h-[30px] px-3 rounded-[6px] text-[12px] cursor-pointer whitespace-nowrap ${apiProvider === kind ? 'bg-[var(--surface)] text-[var(--ink)] font-semibold shadow-xs' : 'text-[var(--ink-secondary)] hover:text-[var(--ink)] font-medium'}`}>
                      {kind === 'gemini_api' ? 'Google Gemini' : t('OpenAI-Compatible', 'OpenAI 兼容接口')}
                    </button>
                  ))}
                </div>
                {modelStatus?.configured && (
                  <span className="text-[12px] text-[var(--success-text)] font-medium inline-flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>{t('Model active', '当前模型已生效')}</span>
                  </span>
                )}
              </div>

              <div className="space-y-1">
                <label htmlFor="direct-api-profile-selector" className="block text-[12px] font-medium text-[var(--ink-body)]">{t('Account / Profile', '服务配置 / 账号')}</label>
                <select id="direct-api-profile-selector" data-testid="direct-api-profile-selector" value={selectedDirectProfileId} onChange={(e) => handleSelectDirectProfile(e.target.value)} className={`w-full ${inputCls}`}>
                  {directMatchingProfiles.map((p) => {
                    const active = p.id === activeDirectBoundProviderId || Object.values(modelStatus?.slots ?? {}).some((s) => s?.configured && s.providerId === p.id);
                    const meta = [active ? t('Active', '当前生效') : null, p.maskedApiKey || null, p.defaultModel || null].filter(Boolean).join(' · ');
                    return <option key={p.id} value={p.id}>{p.label}{meta ? ` (${meta})` : ''}</option>;
                  })}
                  <option value="__new__">{t('+ New Profile', '+ 新建配置')}</option>
                </select>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {apiProvider === 'openai_compatible' && (
                  <div className="sm:col-span-2 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label htmlFor="direct-api-baseurl" className="block text-[12px] font-medium text-[var(--ink-body)]">{t('Endpoint Base URL', '接口地址 (Base URL)')}</label>
                      <div data-testid="direct-api-endpoint-presets" className="flex flex-wrap items-center gap-1.5">
                        {([['ollama', 'Ollama', 'http://127.0.0.1:11434/v1', 'qwen2.5:14b'], ['lmstudio', 'LM Studio', 'http://127.0.0.1:1234/v1', 'qwen2.5-14b-instruct'], ['openai', 'OpenAI', 'https://api.openai.com/v1', 'gpt-4o']] as const).map(([id, label, url, model]) => (
                          <button key={id} type="button" data-testid={`preset-endpoint-${id}`} onClick={() => applyEndpointPreset(url, model)} className="px-2 py-0.5 rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] hover:bg-[var(--surface)] text-[11px] font-medium text-[var(--ink-body)] cursor-pointer">{label}</button>
                        ))}
                      </div>
                    </div>
                    <input id="direct-api-baseurl" type="url" value={directBaseUrl} onChange={(e) => { directUserTouchedRef.current = true; invalidateDirectTest(); setDirectDraftSavedNotice(false); setDirectBaseUrl(e.target.value); setDirectApiKey(''); }} placeholder="https://api.openai.com/v1" className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
                  </div>
                )}

                {apiProvider === 'gemini_api' && builtInGeminiAvailable ? (
                  <div className="flex flex-col justify-center">
                    <span className="block text-[12px] font-medium text-[var(--ink-body)] mb-1">{t('Credentials', '鉴权状态')}</span>
                    <div className={`h-9 rounded-[6px] px-3 flex items-center gap-1.5 text-[12px] font-medium ${CLS_BADGE_OK}`}>
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate">{t('Managed by AI Studio server', '已由 AI Studio 服务端自动托管')}</span>
                    </div>
                  </div>
                ) : (
                  <div>
                    <label htmlFor="direct-api-key" className="block text-[12px] font-medium text-[var(--ink-body)] mb-1">
                      {apiProvider === 'openai_compatible' ? t('API Key (Optional for local Ollama / LM Studio)', 'API Key（本机 Ollama / LM Studio 可留空）') : 'API Key'}
                    </label>
                    <input id="direct-api-key" type="password" value={directApiKey} onChange={(e) => { directUserTouchedRef.current = true; invalidateDirectTest(); setDirectDraftSavedNotice(false); setDirectApiKey(e.target.value); }} placeholder={directSavedKeyMatchesOrigin ? t('Saved for this origin (leave blank to keep)', '已安全保存（留空保持不变）') : apiProvider === 'gemini_api' ? 'AIza...' : 'sk-...'} className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12.5px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
                  </div>
                )}

                <div>
                  <label htmlFor="direct-model-id" className="block text-[12px] font-medium text-[var(--ink-body)] mb-1">{t('Conversation Model', '交互对话模型')}</label>
                  <input id="direct-model-id" type="text" value={directModel} onChange={(e) => { directUserTouchedRef.current = true; invalidateDirectTest(); setDirectDraftSavedNotice(false); setDirectModel(e.target.value); }} placeholder={apiProvider === 'gemini_api' ? 'gemini-4-hydrogen' : 'qwen2.5-27b-instruct / deepseek-chat / gpt-4o'} className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12px] text-[var(--ink)] placeholder:text-[var(--ink-placeholder)] placeholder:opacity-100 focus:outline-none focus:border-[var(--accent)]" />
                </div>
              </div>

              {apiProvider === 'openai_compatible' && (
                <label htmlFor="direct-api-multimodal-checkbox" className="flex items-center gap-2 text-[12px] text-[var(--ink-body)] cursor-pointer select-none">
                  <input id="direct-api-multimodal-checkbox" data-testid="direct-api-multimodal-checkbox" type="checkbox" checked={directMultimodalCapable} onChange={(e) => setDirectUserMultimodal(e.target.checked)} />
                  <span>{t('This model supports vision & multimodal image/PDF input (verified capability)', '此模型支持视觉图像与多模态文档解析（按实测能力启用）')}</span>
                </label>
              )}

              {directBindingResolution.otherOwnedSlots.length > 0 && (
                <label htmlFor="direct-api-takeover-other-slots" className="flex items-start gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[12px] text-[var(--ink-body)] cursor-pointer select-none">
                  <input id="direct-api-takeover-other-slots" data-testid="direct-api-takeover-other-slots" type="checkbox" checked={directTakeoverOtherSlots} onChange={(e) => setDirectTakeoverOtherSlots(e.target.checked)} className="mt-0.5" />
                  <span>
                    {t(
                      `Also switch stages currently owned by other profiles (${directBindingResolution.otherOwnedSlots.map((i) => `${getDirectSlotStageLabel(i.slot, true)}: ${i.providerLabel}`).join(' · ')})`,
                      `同时接管其他配置当前负责的阶段（${directBindingResolution.otherOwnedSlots.map((i) => `${getDirectSlotStageLabel(i.slot, false)}：${i.providerLabel}`).join(' · ')}）`,
                    )}
                  </span>
                </label>
              )}

              <div data-testid="direct-api-slot-preview" className="rounded-[8px] border border-[var(--border)] bg-[var(--rail-bg)] p-3 space-y-1.5">
                <p className="text-[11.5px] font-semibold text-[var(--ink)]">{t('Task routing preview on save', '保存后的各阶段任务绑定预览')}</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-[11px]">
                  {directSlotPreview.map((row) => (
                    <div key={row.stage} className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5">
                      <span className="text-[var(--ink-secondary)] truncate">{row.stage}</span>
                      <span className="font-medium text-[var(--ink)] tabular-nums truncate">{row.binding}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <button type="button" data-testid="test-direct-model-btn" disabled={directApiBusy !== null} onClick={() => void handleTestDirectModel()} className={CLS_BTN_SECONDARY}>
                  {directApiBusy === 'test' && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
                  <span>{t('Test Connection', '测试连通性')}</span>
                </button>
                <div className="flex flex-wrap items-center gap-2">
                  {!directVerifiedForCurrentSnapshot && (
                    <button type="button" data-testid="save-direct-draft-btn" disabled={directApiBusy !== null} onClick={() => void handleSaveDirectModel(undefined, true)} className={CLS_BTN_DRAFT}>
                      {t('Save as Unverified Draft', '保存为未验证草稿')}
                    </button>
                  )}
                  <button type="submit" data-testid="save-direct-model-btn" disabled={directApiBusy !== null || !directVerifiedForCurrentSnapshot} className={CLS_BTN_PRIMARY}>
                    {directApiBusy === 'save' ? <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" /> : <Check className="w-3.5 h-3.5" aria-hidden="true" />}
                    <span>{t('Save Model Settings', '保存模型设置')}</span>
                  </button>
                </div>
              </div>

              <UnverifiedDraftNotice testId="direct-unverified-draft-notice" profile={selectedDirectProfile} showForce={directDraftSavedNotice} activeEngineLabel={activeEngineLabel} isEn={isEn} />

              {directTestRes && directTestRes.snapshotKey === currentDirectSnapshotKey && (
                <p role="status" data-testid="direct-api-test-result" className={`text-[12px] ${directTestRes.res.ok && !directTestRes.res.modelMismatch ? 'text-[var(--success-text)]' : 'text-[var(--danger-text)]'}`}>
                  {directTestRes.res.ok && !directTestRes.res.modelMismatch ? t(`Connected (${directTestRes.res.latencyMs}ms) · ${directTestRes.res.message}`, `连接正常 (${directTestRes.res.latencyMs}ms) · ${directTestRes.res.message}`) : directTestRes.res.message}
                </p>
              )}
            </form>
          )}
        </section>

        <section data-testid="ai-layer-auto-skill-routing" aria-label={t('Layer 2: Stage-Aware Skill Dispatch', '第二层：Skill 阶段自动调度层')} className="space-y-3 pt-4 border-t border-[var(--border)]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13.5px] font-semibold text-[var(--ink)]">{t('02. Stage Skill Dispatch Layer', '02. Skill 内容自动调度层')}</span>
            <span className="text-[var(--ink-secondary)]" aria-hidden="true">·</span>
            <span className="text-[12px] text-[var(--ink-secondary)]">{t('Auto-recognized by backend · Zero manual setup', '后端按阶段与意图自动识别 · 无需手动配置')}</span>
          </div>
          <div className="divide-y divide-[var(--border)] border-y border-[var(--border)] text-[12px]">
            {SKILL_ROUTING_ROWS.map((row) => {
              const isCurrent = activeStage === row.stage;
              return (
                <div key={row.stage} data-testid={`skill-routing-row-${row.stage}`} className="py-2.5 flex flex-col sm:flex-row sm:items-baseline sm:justify-between gap-1 sm:gap-4">
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="tabular-nums text-[11.5px] font-medium text-[var(--ink-secondary)]">{row.step}</span>
                    <span className={`font-medium whitespace-nowrap ${isCurrent ? 'text-[var(--accent-text)]' : 'text-[var(--ink)]'}`}>{isEn ? row.enName : row.zhName}</span>
                    {isCurrent && (
                      <>
                        <span className="text-[var(--ink-secondary)]" aria-hidden="true">·</span>
                        <span className="text-[11px] text-[var(--accent-text)] whitespace-nowrap">{t('Current stage', '当前阶段')}</span>
                      </>
                    )}
                  </div>
                  <div className="min-w-0 sm:text-right space-y-0.5">
                    <p className="text-[var(--ink-body)] leading-snug">{isEn ? row.enTask : row.zhTask}</p>
                    <p className="text-[11px] text-[var(--ink-secondary)] truncate">{isEn ? row.enScope : row.zhScope}</p>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
