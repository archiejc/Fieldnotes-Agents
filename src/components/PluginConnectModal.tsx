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
import type {
  ModelOnboardingStatus,
  TestProviderResponse,
} from '../domain/apiTypes';
import type { StageId } from '../domain/data';
import {
  getModelStatus,
  testModelProvider,
  upsertModelProvider,
} from '../api/client';
import { useLocale } from '../domain/i18n';

export type UnifiedConnectMode = 'builtin' | 'agent' | 'api';

export interface PluginConnectModalProps {
  open: boolean;
  onClose: () => void;
  activeStage?: StageId;
  initialGuide?: PluginInstallGuide | null;
  initialMode?: UnifiedConnectMode;
  initialHostsData?: HostsStatusResponse | null;
  initialActiveHostId?: SupportedPluginHostId;
  modelStatus?: ModelOnboardingStatus | null;
  onModelStatusUpdated?: (next: ModelOnboardingStatus) => void;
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
  { id: 'cindy', label: 'Cindy', subtitle: 'Cindy Agent' },
  { id: 'cursor', label: 'Cursor', subtitle: 'Cursor Agent' },
  { id: 'deepseek_harness', label: 'DeepSeek', subtitle: 'DeepSeek V3 / R1' },
];

function buildFallbackHostsFromGuide(
  guide: PluginInstallGuide | null,
): HostAgentLiveState[] {
  const defaults: Array<{
    id: SupportedPluginHostId;
    name: string;
    shortName: string;
    accountProviderName: string;
    tagline: string;
    supportsAutoCliInstall: boolean;
    supportsBrowserLogin: boolean;
    supportsApiKeyLogin: boolean;
    apiKeyLabel: string;
    apiKeyPlaceholder: string;
    apiKeyPortalUrl: string | null;
    defaultModel: string;
    fallbackInstallCommand: string;
  }> = [
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      shortName: 'Codex CLI',
      accountProviderName: 'OpenAI / ChatGPT',
      tagline: '自动配置 Codex 工作区插件，并在当前页面登录你的 ChatGPT / OpenAI 账号',
      supportsAutoCliInstall: true,
      supportsBrowserLogin: true,
      supportsApiKeyLogin: true,
      apiKeyLabel: 'OpenAI API Key（可选免终端直连）',
      apiKeyPlaceholder: 'sk-proj-...',
      apiKeyPortalUrl: 'https://platform.openai.com/api-keys',
      defaultModel: 'default',
      fallbackInstallCommand: 'npm install -g @openai/codex && codex login',
    },
    {
      id: 'antigravity',
      name: 'Google Antigravity',
      shortName: 'Antigravity',
      accountProviderName: 'Google Antigravity',
      tagline: '一键写入 Antigravity MCP 与研究技能，支持内置 Gemini、API Key 或官方 ACP 直连',
      supportsAutoCliInstall: false,
      supportsBrowserLogin: true,
      supportsApiKeyLogin: true,
      apiKeyLabel: 'Google Gemini API Key（可选免客户端直连）',
      apiKeyPlaceholder: 'AIzaSy...',
      apiKeyPortalUrl: 'https://aistudio.google.com/apikey',
      defaultModel: 'gemini-4-hydrogen',
      fallbackInstallCommand: 'agy acp --login',
    },
    {
      id: 'claude_code',
      name: 'Claude Code',
      shortName: 'Claude Code',
      accountProviderName: 'Anthropic Claude',
      tagline: '一键部署项目级 MCP 与 /fieldnotes 技能，并在页面内登录 Claude 账号',
      supportsAutoCliInstall: true,
      supportsBrowserLogin: true,
      supportsApiKeyLogin: true,
      apiKeyLabel: 'Anthropic API Key（可选直接登录）',
      apiKeyPlaceholder: 'sk-ant-...',
      apiKeyPortalUrl: 'https://console.anthropic.com/settings/keys',
      defaultModel: 'claude-sonnet-4-20250514',
      fallbackInstallCommand:
        'npm install -g @anthropic-ai/claude-code && claude auth login',
    },
    {
      id: 'cindy',
      name: 'Cindy',
      shortName: 'Cindy',
      accountProviderName: 'Cindy Agent',
      tagline: '一键部署 Cindy MCP 与研究技能包，零命令行接入本地工作区',
      supportsAutoCliInstall: false,
      supportsBrowserLogin: false,
      supportsApiKeyLogin: false,
      apiKeyLabel: 'Cindy API Key',
      apiKeyPlaceholder: 'sk-...',
      apiKeyPortalUrl: null,
      defaultModel: 'host-agent-session',
      fallbackInstallCommand:
        'npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp',
    },
    {
      id: 'cursor',
      name: 'Cursor',
      shortName: 'Cursor',
      accountProviderName: 'Cursor Agent',
      tagline: '一键部署 Cursor MCP 与研究技能包，直接在编辑器中联动研究',
      supportsAutoCliInstall: false,
      supportsBrowserLogin: false,
      supportsApiKeyLogin: false,
      apiKeyLabel: 'Cursor API Key',
      apiKeyPlaceholder: 'sk-...',
      apiKeyPortalUrl: null,
      defaultModel: 'host-agent-session',
      fallbackInstallCommand:
        'npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp',
    },
    {
      id: 'deepseek_harness',
      name: 'DeepSeek',
      shortName: 'DeepSeek',
      accountProviderName: 'DeepSeek 开放平台',
      tagline: '一键部署 DeepSeek 插件并连接你的 DeepSeek 账号，无需命令行操作',
      supportsAutoCliInstall: false,
      supportsBrowserLogin: false,
      supportsApiKeyLogin: true,
      apiKeyLabel: 'DeepSeek 账号密钥 (API Key)',
      apiKeyPlaceholder: 'sk-...',
      apiKeyPortalUrl: 'https://platform.deepseek.com/api_keys',
      defaultModel: 'deepseek-chat',
      fallbackInstallCommand: 'npm run plugin:install -- --host=deepseek_harness',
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
      statusLabel: '自动准备中',
      detailMessage: d.tagline,
      fallbackLoginCommand: d.fallbackInstallCommand,
      configPath: g?.configPath ?? '',
      skillInstallPath: g?.skillInstallPath ?? '',
      loginSession: null,
      handshakeVerified: false,
      handshakeError: null,
    };
  });
}

function localizeHostForUi(
  host: HostAgentLiveState,
  isEn: boolean,
): HostAgentLiveState {
  const forbiddenReadyTextRe = /插件已自动就绪|已就绪|Plugin ready/i;
  const rawDetail = (host.detailMessage || '').trim();
  const hasCjkDetail = /[\u4e00-\u9fff]/.test(rawDetail);

  if (!isEn) {
    if (host.pluginConfigured && !host.handshakeVerified) {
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
          '配置文件已存在，请重新执行一键部署完成 MCP stdio 握手验证。';
      return {
        ...host,
        ready: false,
        statusLabel,
        detailMessage,
      };
    }
    return host;
  }

  const enMetaByHost: Record<
    SupportedPluginHostId,
    {
      accountProviderName: string;
      tagline: string;
      apiKeyLabel: string;
    }
  > = {
    codex: {
      accountProviderName: 'OpenAI / ChatGPT',
      tagline:
        'Automatically configures the Codex workspace plugin and signs in to your ChatGPT / OpenAI account right here.',
      apiKeyLabel: 'OpenAI API Key (Optional direct connect)',
    },
    antigravity: {
      accountProviderName: 'Google Antigravity',
      tagline:
        'One-click Antigravity MCP & research skill setup with built-in Gemini, API key, or official ACP.',
      apiKeyLabel: 'Google Gemini API Key (Optional clientless direct login)',
    },
    claude_code: {
      accountProviderName: 'Anthropic Claude',
      tagline:
        'One-click project MCP & /fieldnotes skill setup with in-page Claude account sign-in.',
      apiKeyLabel: 'Anthropic API Key (Optional direct login)',
    },
    cindy: {
      accountProviderName: 'Cindy Agent',
      tagline:
        'One-click Cindy MCP & SKILL.md workspace setup with zero CLI steps.',
      apiKeyLabel: 'Cindy API Key',
    },
    cursor: {
      accountProviderName: 'Cursor Agent',
      tagline:
        'One-click Cursor MCP & SKILL.md workspace setup for composer research workflows.',
      apiKeyLabel: 'Cursor API Key',
    },
    deepseek_harness: {
      accountProviderName: 'DeepSeek Platform',
      tagline:
        'One-click DeepSeek plugin deployment and account connection with zero CLI steps.',
      apiKeyLabel: 'DeepSeek API Key',
    },
  };

  const enMeta = enMetaByHost[host.id];
  const statusLabel = host.ready
    ? 'Ready'
    : host.pluginConfigured && !host.handshakeVerified
      ? host.handshakeError
        ? 'MCP self-check failed'
        : 'MCP verification pending'
      : host.pluginConfigured
        ? 'Plugin ready · Sign in required'
        : 'Preparing';

  let detailMessage: string;
  if (host.pluginConfigured && !host.handshakeVerified) {
    const safeEnDetail =
      !hasCjkDetail && rawDetail && !forbiddenReadyTextRe.test(rawDetail)
        ? rawDetail
        : '';
    if (host.handshakeError) {
      detailMessage = safeEnDetail
        ? safeEnDetail.includes(host.handshakeError)
          ? safeEnDetail
          : `${safeEnDetail} (${host.handshakeError})`
        : `MCP stdio initialize handshake failed: ${host.handshakeError}`;
    } else {
      detailMessage =
        safeEnDetail ||
        'Configuration exists on disk. Run one-click setup again to verify the local MCP stdio handshake.';
    }
  } else {
    detailMessage = hasCjkDetail
      ? host.ready
        ? `${host.shortName} plugin and account authorization are active.`
        : enMeta.tagline
      : rawDetail || enMeta.tagline;
  }

  return {
    ...host,
    ready: host.pluginConfigured && !host.handshakeVerified ? false : host.ready,
    accountProviderName: enMeta.accountProviderName,
    tagline: enMeta.tagline,
    apiKeyLabel: enMeta.apiKeyLabel || host.apiKeyLabel,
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
  modelStatus = null,
  onModelStatusUpdated,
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
    if (slot.providerId === 'prov-host-claude') {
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
    hosts: HostsStatusResponse | null,
  ): UnifiedConnectMode => {
    if (explicitMode) return explicitMode;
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
    if (
      status?.envDetected?.geminiApiKey ||
      hosts?.builtInGeminiReady ||
      hosts?.runtimeEnvironment === 'cloud_aistudio'
    ) {
      return 'builtin';
    }
    return 'agent';
  };

  const [mode, setMode] = useState<UnifiedConnectMode>(() =>
    resolveDefaultMode(initialMode, modelStatus, initialHostsData ?? null),
  );
  const userPickedModeRef = useRef<boolean>(Boolean(initialMode));
  const [activeHostId, setActiveHostId] = useState<SupportedPluginHostId>(
    () =>
      initialActiveHostId ?? detectBoundHostFromStatus(modelStatus) ?? 'codex',
  );
  const [hostsData, setHostsData] = useState<HostsStatusResponse | null>(() =>
    initialHostsData ??
    (initialGuide
      ? {
          serverOrigin: initialGuide.serverOrigin,
          mcpEndpointUrl: initialGuide.mcpEndpointUrl,
          ppStructureUrl:
            initialGuide.ppStructureConfiguredUrl ??
            initialGuide.ppStructureDefaultUrl,
          ppStructureConfigured: Boolean(initialGuide.ppStructureConfiguredUrl),
          hosts: buildFallbackHostsFromGuide(initialGuide),
        }
      : null),
  );
  const [loadingHosts, setLoadingHosts] = useState<boolean>(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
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
  const [builtinTestRes, setBuiltinTestRes] =
    useState<TestProviderResponse | null>(null);

  // Track which host encountered an install/CLI failure so fallback terminal shows ONLY on failure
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

  // Layer 1: Direct Conversation Model API state (backend auto-routes skills & multimodal slots)
  const [apiProvider, setApiProvider] = useState<'gemini_api' | 'openai_compatible'>(
    'gemini_api',
  );
  const [directApiKey, setDirectApiKey] = useState<string>('');
  const [directBaseUrl, setDirectBaseUrl] = useState<string>(
    'https://api.openai.com/v1',
  );
  const [directModel, setDirectModel] = useState<string>(
    'gemini-4-hydrogen',
  );
  const [directTestRes, setDirectTestRes] =
    useState<TestProviderResponse | null>(null);

  const autoDeployedRef = useRef<Set<SupportedPluginHostId>>(new Set());

  useEffect(() => {
    if (!open) return;
    userPickedModeRef.current = Boolean(initialMode);
    const boundHost = detectBoundHostFromStatus(modelStatus);
    if (initialActiveHostId) {
      setActiveHostId(initialActiveHostId);
    } else if (boundHost) {
      setActiveHostId(boundHost);
    }
    setMode(resolveDefaultMode(initialMode, modelStatus, hostsData));
    setBuiltinTestRes(null);
    setBannerMessage(null);
  }, [initialActiveHostId, initialMode, open]);

  useEffect(() => {
    if (
      open &&
      !userPickedModeRef.current &&
      !detectBoundHostFromStatus(modelStatus) &&
      (modelStatus?.envDetected?.geminiApiKey ||
        hostsData?.builtInGeminiReady ||
        hostsData?.runtimeEnvironment === 'cloud_aistudio')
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
    }
  }, [
    open,
    modelStatus,
    hostsData?.builtInGeminiReady,
    hostsData?.runtimeEnvironment,
  ]);

  useEffect(() => {
    if (BUILTIN_PRESETS.some((p) => p.modelId === currentActiveGeminiModel)) {
      setBuiltinModel(currentActiveGeminiModel);
    }
  }, [currentActiveGeminiModel]);

  const refreshHostsStatusSilent = useCallback(async () => {
    try {
      const res = await fetch('/api/mcp/hosts/status');
      if (!res.ok) return;
      const data = (await res.json()) as HostsStatusResponse;
      setHostsData(data);
    } catch {
      // Ignore silent refresh error
    }
  }, []);

  const refreshModelStatusSilent = useCallback(async () => {
    try {
      const next = await getModelStatus();
      onModelStatusUpdated?.(next);
    } catch {
      // Ignore silent refresh error
    }
  }, [onModelStatusUpdated]);

  const upsertSingleHostInState = useCallback((updated: HostAgentLiveState) => {
    setHostsData((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        hosts: prev.hosts.map((h) => (h.id === updated.id ? updated : h)),
      };
    });
  }, []);

  // Load all 4 host statuses when modal opens
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadingHosts(true);
    void fetch('/api/mcp/hosts/status')
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as HostsStatusResponse;
      })
      .then((data) => {
        if (!cancelled) {
          setHostsData(data);
          setLoadingHosts(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoadingHosts(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const fallbackHosts = useMemo(
    () => buildFallbackHostsFromGuide(initialGuide),
    [initialGuide],
  );
  const hostsList = hostsData?.hosts ?? fallbackHosts;
  const rawActiveHost: HostAgentLiveState =
    hostsList.find((h) => h.id === activeHostId) ?? hostsList[0]!;
  const activeHost = useMemo(
    () => localizeHostForUi(rawActiveHost, isEn),
    [rawActiveHost, isEn],
  );

  // Reset per-tab transient inputs when switching host tabs
  useEffect(() => {
    setHostApiKeyDraft('');
    setAuthCodeDraft('');
    setShowKeyOption(false);
    setShowRelogin(false);
    setBannerMessage(null);
    setHostModelDraft(activeHost.defaultModel || 'deepseek-chat');
  }, [activeHostId, activeHost.defaultModel]);

  // Automatic one-click plugin configuration when user selects a host tab!
  useEffect(() => {
    if (!open || mode !== 'agent' || !hostsData) return;
    const current = hostsData.hosts.find((h) => h.id === activeHostId);
    if (!current || current.pluginConfigured) return;
    if (autoDeployedRef.current.has(activeHostId)) return;

    autoDeployedRef.current.add(activeHostId);
    let cancelled = false;
    setBusyAction(`auto-deploy-${activeHostId}`);

    void fetch(`/api/mcp/hosts/${activeHostId}/setup`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'FieldNotes-UI',
      },
      body: JSON.stringify({
        autoInstallCli: false,
        activateInRouter: false,
      }),
    })
      .then(async (res) => {
        const payload = (await res
          .json()
          .catch(() => null)) as HostSetupResponse | null;
        if (payload?.host) {
          return payload;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        throw new Error('Invalid host setup response');
      })
      .then((payload) => {
        if (cancelled) return;
        upsertSingleHostInState(payload.host);
        if (payload.host.boundInRouter) {
          void refreshModelStatusSilent();
        }
      })
      .catch(() => {
        // Ignore silent auto-deploy error
      })
      .finally(() => {
        if (!cancelled) {
          setBusyAction((prev) =>
            prev === `auto-deploy-${activeHostId}` ? null : prev,
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    open,
    mode,
    hostsData,
    activeHostId,
    upsertSingleHostInState,
    refreshModelStatusSilent,
  ]);

  // Live poll while an interactive browser/device login session is waiting for the user
  useEffect(() => {
    if (!open || mode !== 'agent' || !activeHost.loginSession?.active) return;
    const timer = window.setInterval(() => {
      void fetch(`/api/mcp/hosts/${activeHost.id}/status`)
        .then(async (res) => {
          if (!res.ok) return null;
          return (await res.json()) as { host: HostAgentLiveState };
        })
        .then((data) => {
          if (!data?.host) return;
          upsertSingleHostInState(data.host);
          if (data.host.loggedIn) {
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
    activeHost.id,
    activeHost.loginSession?.active,
    upsertSingleHostInState,
    refreshModelStatusSilent,
  ]);

  // Escape key closes modal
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

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard?.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1_800);
    } catch {
      setCopiedKey(null);
    }
  };

  // Primary One-Click Setup + Browser/OAuth Login handler
  const handleOneClickConnectAndLogin = async () => {
    const targetId = activeHost.id;
    setBusyAction(`connect-${targetId}`);
    setBannerMessage(null);

    try {
      // If CLI is not installed yet and supports auto-install, attempt automatic local install first!
      if (!activeHost.cliInstalled && activeHost.supportsAutoCliInstall) {
        const setupRes = await fetch(`/api/mcp/hosts/${targetId}/setup`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'FieldNotes-UI',
          },
          body: JSON.stringify({ autoInstallCli: true }),
        });
        const setupData = (await setupRes.json()) as HostSetupResponse;
        upsertSingleHostInState(setupData.host);

        if (setupData.fallbackRequired || !setupData.host.cliInstalled) {
          setFallbackRevealedByHost((prev) => ({ ...prev, [targetId]: true }));
          if (setupData.host.supportsApiKeyLogin) {
            setShowKeyOption(true);
          }
          setBannerMessage({
            tone: 'warning',
            text: setupData.message,
          });
          return;
        }
      }

      // Now trigger in-page browser / device-code login
      const loginRes = await fetch(`/api/mcp/hosts/${targetId}/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'FieldNotes-UI',
        },
        body: JSON.stringify({ mode: 'device' }),
      });
      const loginData = (await loginRes.json()) as HostLoginResponse;
      upsertSingleHostInState(loginData.host);

      if (loginData.fallbackRequired) {
        setFallbackRevealedByHost((prev) => ({ ...prev, [targetId]: true }));
        if (loginData.host.supportsApiKeyLogin) {
          setShowKeyOption(true);
        }
        setBannerMessage({
          tone: 'warning',
          text: loginData.message,
        });
      } else {
        setBannerMessage({
          tone: loginData.host.loggedIn ? 'success' : 'info',
          text: loginData.message,
        });
        if (loginData.host.loggedIn) {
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
              ? `Automatic connection issue: ${err.message}`
              : `自动连接遇到问题：${err.message}`
            : isEn
              ? 'Automatic connection incomplete — use the fallback command below.'
              : '自动连接未完成，请使用下方备用命令。',
      });
    } finally {
      setBusyAction(null);
    }
  };

  // In-page API Key login (DeepSeek primary, or Codex/Claude inline option)
  const handleHostKeyLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    const targetId = activeHost.id;
    setBusyAction(`key-login-${targetId}`);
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
      const data = (await res.json()) as HostLoginResponse;
      upsertSingleHostInState(data.host);
      setBannerMessage({
        tone: data.ok ? 'success' : 'warning',
        text: data.message,
      });
      if (data.ok) {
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
      setBusyAction(null);
    }
  };

  // Submit authorization code for interactive CLI prompts
  const handleSubmitAuthCode = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authCodeDraft.trim()) return;
    const targetId = activeHost.id;
    setBusyAction(`code-${targetId}`);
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
      const data = (await res.json()) as HostLoginResponse;
      upsertSingleHostInState(data.host);
      setBannerMessage({
        tone: data.ok ? 'success' : 'info',
        text: data.message,
      });
      if (data.ok) {
        setAuthCodeDraft('');
        await refreshModelStatusSilent();
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRecheckHost = async (activateEngine = false) => {
    const targetId = activeHost.id;
    setBusyAction(`recheck-${targetId}`);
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
          activateInRouter: activateEngine,
        }),
      });
      const data = (await res.json()) as HostSetupResponse;
      upsertSingleHostInState(data.host);
      if (data.host.ready) {
        setFallbackRevealedByHost((prev) => ({ ...prev, [targetId]: false }));
        setBannerMessage({
          tone: 'success',
          text: data.host.boundInRouter
            ? isEn
              ? `${data.host.shortName} is now the active AI engine!`
              : `已将 ${data.host.shortName} 设为当前引擎，Sidekick 已实时同步！`
            : isEn
              ? `${data.host.shortName} is ready!`
              : `${data.host.shortName} 已检测就绪！`,
        });
        await Promise.all([
          refreshModelStatusSilent(),
          refreshHostsStatusSilent(),
        ]);
      } else {
        const localized = localizeHostForUi(data.host, isEn);
        setBannerMessage({
          tone: 'info',
          text: localized.detailMessage,
        });
      }
    } finally {
      setBusyAction(null);
    }
  };

  // Built-in AI Studio Gemini Engine handlers (zero-config, server-side GEMINI_API_KEY)
  const handleTestBuiltinGemini = async () => {
    setBusyAction('test-builtin-gemini');
    setBuiltinTestRes(null);
    setBannerMessage(null);
    try {
      const res = await testModelProvider({
        kind: 'gemini_api',
        modelId: builtinModel,
      });
      setBuiltinTestRes(res);
    } catch (err) {
      setBuiltinTestRes({
        ok: false,
        latencyMs: 0,
        message:
          err instanceof Error
            ? err.message
            : isEn
              ? 'Built-in Gemini engine check failed.'
              : '内置 Gemini 引擎连通性检测失败。',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleApplyBuiltinGemini = async () => {
    setBusyAction('save-builtin-gemini');
    setBannerMessage(null);
    setBuiltinTestRes(null);
    try {
      const nextStatus = await upsertModelProvider({
        id: 'prov-aistudio-builtin-gemini',
        kind: 'gemini_api',
        label: 'AI Studio Built-in Gemini',
        defaultModel: builtinModel,
        enabled: true,
        bindSlots: {
          multimodal_ingest: builtinModel,
          fast_extract: builtinModel,
          deep_reasoning: builtinModel,
          embedding: 'gemini-embedding-2',
        },
      });
      onModelStatusUpdated?.(nextStatus);
      await refreshHostsStatusSilent();
      setBannerMessage({
        tone: 'success',
        text: isEn
          ? `AI Studio built-in engine switched to ${builtinModel} (PDF curation & Sidekick synced).`
          : `已切换 AI Studio 内置引擎为 ${builtinModel}，PDF 多模态整理与 Sidekick 已同步更新。`,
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
      setBusyAction(null);
    }
  };

  // Direct Model API handlers (Layer 1: user sets conversation model; backend auto-routes skill slots)
  const handleSwitchDirectProvider = (
    nextKind: 'gemini_api' | 'openai_compatible',
  ) => {
    setApiProvider(nextKind);
    setDirectTestRes(null);
    setBannerMessage(null);
    setDirectModel(
      nextKind === 'gemini_api' ? 'gemini-4-hydrogen' : 'qwen2.5-27b-instruct',
    );
  };

  const handleSaveDirectModel = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction('save-direct-api');
    setBannerMessage(null);
    setDirectTestRes(null);
    try {
      const cleanModel =
        directModel.trim() ||
        (apiProvider === 'gemini_api'
          ? 'gemini-4-hydrogen'
          : 'qwen2.5-27b-instruct');

      let nextStatus: ModelOnboardingStatus;
      if (apiProvider === 'gemini_api') {
        nextStatus = await upsertModelProvider({
          kind: 'gemini_api',
          label: 'Google Gemini API',
          apiKey:
            modelStatus?.envDetected?.geminiApiKey
              ? undefined
              : directApiKey.trim() || undefined,
          defaultModel: cleanModel,
          enabled: true,
          bindSlots: {
            multimodal_ingest: cleanModel,
            fast_extract: cleanModel,
            deep_reasoning: cleanModel,
            embedding: 'gemini-embedding-2',
          },
        });
      } else {
        const isVisionCapable =
          /vl|vision|gpt-4o|gpt-4\.1|claude-3|gemini|pixtral|qvq|omni/i.test(
            cleanModel,
          );
        if (!isVisionCapable && builtInGeminiAvailable) {
          // Text-only conversation model (e.g. Qwen 27B / DeepSeek): auto-delegate PDF vision & embeddings to built-in Gemini
          await upsertModelProvider({
            id: 'prov-aistudio-builtin-gemini',
            kind: 'gemini_api',
            label: 'AI Studio Built-in Gemini',
            defaultModel: 'gemini-4-hydrogen',
            enabled: true,
            bindSlots: {
              multimodal_ingest: 'gemini-4-hydrogen',
              embedding: 'gemini-embedding-2',
            },
          });
          nextStatus = await upsertModelProvider({
            kind: 'openai_compatible',
            label: 'Custom OpenAI / Qwen API',
            baseUrl: directBaseUrl.trim() || 'https://api.openai.com/v1',
            apiKey: directApiKey.trim() || undefined,
            defaultModel: cleanModel,
            enabled: true,
            bindSlots: {
              fast_extract: cleanModel,
              deep_reasoning: cleanModel,
            },
          });
        } else {
          if (builtInGeminiAvailable) {
            await upsertModelProvider({
              id: 'prov-aistudio-builtin-gemini',
              kind: 'gemini_api',
              label: 'AI Studio Built-in Gemini',
              defaultModel: 'gemini-4-hydrogen',
              enabled: true,
              bindSlots: {
                embedding: 'gemini-embedding-2',
              },
            });
          }
          nextStatus = await upsertModelProvider({
            kind: 'openai_compatible',
            label: 'Custom OpenAI / Qwen API',
            baseUrl: directBaseUrl.trim() || 'https://api.openai.com/v1',
            apiKey: directApiKey.trim() || undefined,
            defaultModel: cleanModel,
            enabled: true,
            bindSlots: {
              multimodal_ingest: cleanModel,
              fast_extract: cleanModel,
              deep_reasoning: cleanModel,
            },
          });
        }
      }

      onModelStatusUpdated?.(nextStatus);
      await refreshHostsStatusSilent();
      setDirectApiKey('');
      setBannerMessage({
        tone: 'success',
        text: isEn
          ? `Conversation engine ${cleanModel} saved — Sidekick and stage skills synced automatically.`
          : `对话引擎 ${cleanModel} 已启用，Sidekick 与各阶段 Skill 调度已由后端自动同步。`,
      });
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
      setBusyAction(null);
    }
  };

  const handleTestDirectModel = async () => {
    setBusyAction('test-direct-api');
    setDirectTestRes(null);
    try {
      const cleanModel =
        directModel.trim() ||
        (apiProvider === 'gemini_api' ? 'gemini-3.1-flash-lite' : 'gpt-4o');
      const res = await testModelProvider(
        apiProvider === 'gemini_api'
          ? {
              kind: 'gemini_api',
              apiKey:
                modelStatus?.envDetected?.geminiApiKey
                  ? undefined
                  : directApiKey.trim() || undefined,
              modelId: cleanModel,
            }
          : {
              kind: 'openai_compatible',
              baseUrl: directBaseUrl.trim() || 'https://api.openai.com/v1',
              apiKey: directApiKey.trim() || undefined,
              modelId: cleanModel,
            },
      );
      setDirectTestRes(res);
    } catch (err) {
      setDirectTestRes({
        ok: false,
        latencyMs: 0,
        message:
          err instanceof Error
            ? err.message
            : isEn
              ? 'Connection test failed.'
              : '连接测试失败。',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const isCloudAiStudio = hostsData?.runtimeEnvironment === 'cloud_aistudio';
  const builtInGeminiAvailable = Boolean(
    modelStatus?.envDetected?.geminiApiKey || hostsData?.builtInGeminiReady,
  );
  const isFallbackVisible = Boolean(fallbackRevealedByHost[activeHost.id]);
  const showLoginForm = !activeHost.ready || showRelogin;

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
                ? 'Configure only your interactive Sidekick engine below. Stage-specific research skills and multimodal parsers are dispatched automatically by the backend.'
                : '只需配置与 Sidekick 对话的交互引擎；01 / 02 / 03 各阶段调用哪项研究 Skill 与多模态解析均由后端自动识别完成。'}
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

        {/* LAYER 1: Interactive Conversation Layer (Only layer user configures) */}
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

        {/* MODE 0: Zero-Config AI Studio Built-in Gemini Engine */}
        {mode === 'builtin' && (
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
                <span className="text-[var(--ink-secondary)]" aria-hidden="true">
                  ·
                </span>
                <span
                  data-testid="builtin-gemini-status"
                  className={`text-[12px] font-medium inline-flex items-center gap-1 ${
                    builtInGeminiAvailable
                      ? 'text-[var(--success-text)]'
                      : 'text-[var(--ink-secondary)]'
                  }`}
                >
                  {builtInGeminiAvailable ? (
                    <>
                      <CheckCircle2
                        className="w-3.5 h-3.5 shrink-0"
                        aria-hidden="true"
                      />
                      <span>
                        {isEn
                          ? 'Active · Zero-config ready'
                          : '已就绪 · 开箱即用'}
                      </span>
                    </>
                  ) : (
                    <span>
                      {isEn
                        ? 'Not detected in this host'
                        : '当前环境未注入内置密钥'}
                    </span>
                  )}
                </span>
              </div>
              <p className="text-[12.5px] text-[var(--ink-secondary)] leading-relaxed">
                {builtInGeminiAvailable
                  ? isEn
                    ? 'Powered directly by the AI Studio server-side Gemini SDK. Real PDF/audio/image/video extraction, 3-lens ontology induction, knowledge graph extraction, and autonomous Sidekick tools work immediately without installing any CLI.'
                    : '直接由 AI Studio 服务端 Gemini SDK 驱动。支持真实 PDF / 音视频 / 图片多模态摘录提取、三视角本体归纳、知识图谱抽取与自主 Sidekick 工具调用，无需安装本机 CLI 或手动填写 API Key。'
                  : isEn
                    ? 'No server-side GEMINI_API_KEY was detected. Switch to One-Click Agent or Model API to connect your own model.'
                    : '未检测到服务端 GEMINI_API_KEY，请切换到「Agent 一键接入」或「基础模型 API」连接你的模型。'}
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
                      setBuiltinModel(preset.modelId);
                      setBuiltinTestRes(null);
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
              <span>
                {isEn
                  ? 'Backend workflow dispatch: Auto-routed across Stages 01–04'
                  : '后端调度：01–04 全阶段自动识别完成'}
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                data-testid="test-builtin-gemini-btn"
                disabled={busyAction !== null || !builtInGeminiAvailable}
                onClick={() => void handleTestBuiltinGemini()}
                className="min-h-[36px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed whitespace-nowrap transition-colors"
              >
                {busyAction === 'test-builtin-gemini' && (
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
                disabled={busyAction !== null || !builtInGeminiAvailable}
                onClick={() => void handleApplyBuiltinGemini()}
                className="min-h-[36px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors"
              >
                {busyAction === 'save-builtin-gemini' ? (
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

            {builtinTestRes && (
              <p
                role="status"
                data-testid="builtin-gemini-test-result"
                className={`text-[12px] ${
                  builtinTestRes.ok ? 'text-[var(--success-text)]' : 'text-[var(--danger-text)]'
                }`}
              >
                {builtinTestRes.ok
                  ? isEn
                    ? `Engine live (${builtinTestRes.latencyMs}ms) · ${builtinTestRes.message}`
                    : `引擎连通正常 (${builtinTestRes.latencyMs}ms) · ${builtinTestRes.message}`
                  : builtinTestRes.message}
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
                  ? 'Built-in Gemini is already running in AI Studio. Local CLI agents (Codex / Antigravity / Claude Code) are only needed for local machines; DeepSeek can be connected directly with an API key below.'
                  : '当前云端 AI Studio 已直接启用内置 Gemini 引擎，可直接开展真实研究；外部本地 CLI（Codex / Antigravity / Claude Code）仅在本地部署时使用，DeepSeek 可在下方直接输入账号密钥连接。'}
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
                      ? 'Three ways to start without terminal setup'
                      : '新手零命令行三条开箱路线'}
                  </p>
                  <p className="text-[12px] text-[var(--ink-secondary)]">
                    {isEn
                      ? 'Browse the preloaded research project right away, or choose the connection path that fits your workspace.'
                      : '无需先配置环境即可浏览预置研究示例，也可以直接选择最顺手的连接方式。'}
                  </p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <button
                    type="button"
                    data-testid="onboarding-path-local-model"
                    onClick={() => {
                      userPickedModeRef.current = true;
                      setMode('api');
                      setApiProvider('openai_compatible');
                      setDirectBaseUrl('http://127.0.0.1:11434/v1');
                      setDirectModel('qwen2.5:14b');
                      setDirectApiKey('');
                      setDirectTestRes(null);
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
                  <div className="rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-left space-y-0.5">
                    <p className="text-[12px] font-semibold text-[var(--ink)]">
                      {isEn
                        ? 'Sign in with a local research assistant'
                        : '登录本地研究助手'}
                    </p>
                    <p className="text-[11.5px] text-[var(--ink-secondary)] leading-snug">
                      {isEn
                        ? 'Select Codex, Claude Code, Antigravity, Cindy, Cursor, or DeepSeek below.'
                        : '在下方选择 Codex、Claude Code、Antigravity、Cindy、Cursor 或 DeepSeek 一键接入。'}
                    </p>
                  </div>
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
                  {initialGuide?.npxMcpCommand ??
                    'npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp'}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  data-testid="copy-npx-mcp-btn"
                  onClick={() =>
                    void handleCopy(
                      'npx-mcp',
                      initialGuide?.npxMcpCommand ??
                        'npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp',
                    )
                  }
                  className="min-h-[30px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  {copiedKey === 'npx-mcp' ? (
                    <>
                      <Check className="w-3 h-3 text-[var(--success-text)]" aria-hidden="true" />
                      <span>{isEn ? 'Copied' : '已复制'}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3 text-[var(--ink-secondary)]" aria-hidden="true" />
                      <span>{isEn ? 'Copy MCP Command' : '复制 MCP 命令'}</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  data-testid="copy-github-skill-btn"
                  onClick={() =>
                    void handleCopy(
                      'github-skill',
                      initialGuide?.pasteUrlAgentPrompt ??
                        'https://github.com/archiejc/Fieldnotes-Agents',
                    )
                  }
                  className="min-h-[30px] px-2.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[11.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  {copiedKey === 'github-skill' ? (
                    <>
                      <Check className="w-3 h-3 text-[var(--success-text)]" aria-hidden="true" />
                      <span>{isEn ? 'Copied' : '已复制'}</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3 text-[var(--ink-secondary)]" aria-hidden="true" />
                      <span>{isEn ? 'Copy GitHub Prompt' : '复制直装指令'}</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* 6 Selectable Agent Host Buttons */}
            <div
              role="tablist"
              aria-label={isEn ? 'Supported agent clients' : '支持的 Agent 客户端'}
              className="grid grid-cols-2 sm:grid-cols-3 gap-2"
            >
              {HOST_TABS.map((tab) => {
                const selected = activeHostId === tab.id;
                const hostItem = hostsList.find((h) => h.id === tab.id);
                const isReady = Boolean(
                  hostItem?.ready && hostItem?.handshakeVerified !== false,
                );
                const isBound = Boolean(isReady && hostItem?.boundInRouter);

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
                      {isBound ? (
                        <CheckCircle2
                          className="w-3.5 h-3.5 text-[var(--success-text)] shrink-0"
                          aria-label={isEn ? 'Active engine' : '当前引擎'}
                        />
                      ) : isReady ? (
                        <Check
                          className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0"
                          aria-label={isEn ? 'Ready' : '已就绪'}
                        />
                      ) : null}
                    </div>
                    <p
                      className={`text-[11px] truncate mt-0.5 ${
                        isBound
                          ? 'text-[var(--success-text)] font-medium'
                          : 'text-[var(--ink-secondary)]'
                      }`}
                    >
                      {isBound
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

            {/* Active Host One-Click Workspace & Login Panel */}
            <div
              data-testid={`plugin-host-panel-${activeHost.id}`}
              className="pt-3 border-t border-[var(--border)] space-y-4"
            >
              {/* Status Summary Line (Clean unboxed metadata) */}
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-[15px] font-semibold text-[var(--ink)]">
                      {activeHost.name}
                    </h3>
                    <span className="text-[var(--ink-secondary)]" aria-hidden="true">
                      ·
                    </span>
                    <span
                      className={`text-[12px] font-medium inline-flex items-center gap-1 ${
                        activeHost.ready
                          ? 'text-[var(--success-text)]'
                          : activeHost.pluginConfigured &&
                              !activeHost.handshakeVerified
                            ? activeHost.handshakeError
                              ? 'text-[var(--danger-text)]'
                              : 'text-[var(--tension-text)]'
                            : 'text-[var(--ink-body)]'
                      }`}
                    >
                      {busyAction === `auto-deploy-${activeHost.id}` ||
                      loadingHosts ? (
                        <>
                          <Loader2
                            className="w-3.5 h-3.5 animate-spin"
                            aria-hidden="true"
                          />
                          <span>
                            {isEn
                              ? 'Auto-configuring workspace plugin…'
                              : '正在自动配置工作区插件…'}
                          </span>
                        </>
                      ) : activeHost.ready ? (
                        <>
                          <CheckCircle2
                            className="w-3.5 h-3.5 shrink-0"
                            aria-hidden="true"
                          />
                          <span>{activeHost.statusLabel}</span>
                        </>
                      ) : activeHost.pluginConfigured &&
                        !activeHost.handshakeVerified ? (
                        <>
                          <AlertCircle
                            className="w-3.5 h-3.5 shrink-0"
                            aria-hidden="true"
                          />
                          <span>
                            {activeHost.handshakeError
                              ? isEn
                                ? 'MCP self-check failed'
                                : 'MCP 自检未通过'
                              : isEn
                                ? 'MCP verification pending'
                                : 'MCP 待自检验证'}
                          </span>
                        </>
                      ) : activeHost.pluginConfigured &&
                        activeHost.handshakeVerified ? (
                        <>
                          <Check
                            className="w-3.5 h-3.5 text-[var(--accent-text)] shrink-0"
                            aria-hidden="true"
                          />
                          <span>
                            {isEn
                              ? 'Plugin ready · Sign in required'
                              : '插件已自动就绪 · 待登录账号'}
                          </span>
                        </>
                      ) : (
                        <span>{activeHost.statusLabel}</span>
                      )}
                    </span>
                  </div>
                  <p className="text-[12.5px] text-[var(--ink-secondary)] leading-relaxed">
                    {activeHost.detailMessage}
                  </p>
                </div>

                {activeHost.ready && !showRelogin && (
                  <div className="flex items-center gap-2 shrink-0">
                    {!activeHost.boundInRouter && (
                      <button
                        type="button"
                        data-testid={`activate-host-${activeHost.id}`}
                        disabled={busyAction !== null}
                        onClick={() => void handleRecheckHost(true)}
                        className="min-h-[30px] px-3 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors"
                      >
                        {busyAction === `recheck-${activeHost.id}` && (
                          <Loader2
                            className="w-3.5 h-3.5 animate-spin"
                            aria-hidden="true"
                          />
                        )}
                        <span>
                          {isEn ? 'Set as active engine' : '设为当前引擎'}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowRelogin(true)}
                      className="min-h-[30px] px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12px] font-medium text-[var(--ink)] cursor-pointer shrink-0 whitespace-nowrap transition-colors"
                    >
                      {isEn ? 'Switch Account' : '切换账号'}
                    </button>
                  </div>
                )}
              </div>

              {/* In-Page Account Login Section */}
              {showLoginForm && (
                <div className="space-y-3.5">
                  {!activeHost.supportsBrowserLogin &&
                    !activeHost.supportsApiKeyLogin && (
                      <div className="flex flex-wrap items-center gap-2.5">
                        <button
                          type="button"
                          data-testid={`one-click-login-${activeHost.id}`}
                          disabled={busyAction !== null}
                          onClick={() => void handleOneClickConnectAndLogin()}
                          className="min-h-[38px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[13px] font-semibold inline-flex items-center gap-2 cursor-pointer whitespace-nowrap transition-colors"
                        >
                          {busyAction === `connect-${activeHost.id}` ? (
                            <Loader2
                              className="w-4 h-4 animate-spin"
                              aria-hidden="true"
                            />
                          ) : !activeHost.handshakeVerified ? (
                            <RefreshCw className="w-4 h-4" aria-hidden="true" />
                          ) : (
                            <Check className="w-4 h-4" aria-hidden="true" />
                          )}
                          <span>
                            {isEn
                              ? `One-Click Setup ${activeHost.shortName} MCP + Skill`
                              : `一键部署 ${activeHost.shortName} MCP 与技能`}
                          </span>
                        </button>
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() => void handleRecheckHost(false)}
                          className="min-h-[38px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors"
                        >
                          <RefreshCw
                            className={`w-3.5 h-3.5 ${
                              busyAction === `recheck-${activeHost.id}`
                                ? 'animate-spin'
                                : ''
                            }`}
                            aria-hidden="true"
                          />
                          <span>{isEn ? 'Refresh Status' : '刷新状态'}</span>
                        </button>
                      </div>
                    )}

                  {/* Browser / OAuth / One-Click Login for Codex, Antigravity, Claude Code */}
                  {activeHost.supportsBrowserLogin && (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <button
                          type="button"
                          data-testid={`one-click-login-${activeHost.id}`}
                          disabled={busyAction !== null}
                          onClick={() => void handleOneClickConnectAndLogin()}
                          className="min-h-[38px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[13px] font-semibold inline-flex items-center gap-2 cursor-pointer whitespace-nowrap transition-colors"
                        >
                          {busyAction === `connect-${activeHost.id}` ? (
                            <Loader2
                              className="w-4 h-4 animate-spin"
                              aria-hidden="true"
                            />
                          ) : (
                            <LogIn className="w-4 h-4" aria-hidden="true" />
                          )}
                          <span>
                            {activeHost.cliInstalled
                              ? isEn
                                ? `Sign in with ${activeHost.accountProviderName}`
                                : `在页面内登录 ${activeHost.accountProviderName} 账号`
                              : activeHost.id === 'antigravity' &&
                                  builtInGeminiAvailable
                                ? isEn
                                  ? 'One-Click Setup & Enable Antigravity'
                                  : '一键部署并启用 Antigravity'
                                : activeHost.supportsAutoCliInstall
                                  ? isEn
                                    ? `One-Click Setup & Sign in to ${activeHost.shortName}`
                                    : `一键自动部署并登录 ${activeHost.shortName}`
                                  : isEn
                                    ? `One-Click Connect ${activeHost.shortName}`
                                    : `一键部署并连接 ${activeHost.shortName}`}
                          </span>
                        </button>

                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() => void handleRecheckHost(false)}
                          className="min-h-[38px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors"
                        >
                          <RefreshCw
                            className={`w-3.5 h-3.5 ${
                              busyAction === `recheck-${activeHost.id}`
                                ? 'animate-spin'
                                : ''
                            }`}
                            aria-hidden="true"
                          />
                          <span>{isEn ? 'Refresh Status' : '刷新状态'}</span>
                        </button>

                        {activeHost.supportsApiKeyLogin && (
                          <button
                            type="button"
                            onClick={() => setShowKeyOption((prev) => !prev)}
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

                      {/* Live OAuth / Device Verification Box right inside this modal */}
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
                                      : '正在自动等待授权完成…'}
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
                                      activeHost.loginSession!.userCode!,
                                    )
                                  }
                                  className="text-[12px] font-medium text-[var(--accent-text)] inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                                >
                                  {copiedKey === 'device-code' ? (
                                    <>
                                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                                      <span>{isEn ? 'Copied' : '已复制'}</span>
                                    </>
                                  ) : (
                                    <>
                                      <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                                      <span>
                                        {isEn ? 'Copy Code' : '复制验证码'}
                                      </span>
                                    </>
                                  )}
                                </button>
                              </div>
                            )}

                            {activeHost.loginSession.authUrl && (
                              <div>
                                <a
                                  href={activeHost.loginSession.authUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="min-h-[36px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] text-[12.5px] font-semibold inline-flex items-center gap-1.5 whitespace-nowrap transition-colors"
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

                            {activeHost.loginSession.acceptsCodeInput && (
                              <form
                                onSubmit={(e) => void handleSubmitAuthCode(e)}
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
                                  aria-label={isEn ? 'Authorization code' : '授权码'}
                                  className="flex-1 min-w-0 h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12.5px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
                                />
                                <button
                                  type="submit"
                                  disabled={
                                    !authCodeDraft.trim() || busyAction !== null
                                  }
                                  className="min-h-[36px] px-3.5 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12px] font-semibold cursor-pointer whitespace-nowrap transition-colors"
                                >
                                  {isEn ? 'Verify Code' : '确认授权码'}
                                </button>
                              </form>
                            )}
                          </div>
                        )}
                    </div>
                  )}

                  {/* Inline Account Token / API Key Login (Primary for DeepSeek; Optional toggle for Codex & Claude Code) */}
                  {activeHost.supportsApiKeyLogin &&
                    (!activeHost.supportsBrowserLogin || showKeyOption) && (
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
                                    {isEn ? 'Get API Key' : '前往登录获取密钥'}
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
                              className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12.5px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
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
                                className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-2.5 text-[12px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
                              />
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-2.5">
                          <button
                            type="submit"
                            data-testid={`host-key-submit-${activeHost.id}`}
                            disabled={busyAction !== null}
                            className="min-h-[36px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors"
                          >
                            {busyAction === `key-login-${activeHost.id}` ? (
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
                                ? `Connect & Enable ${activeHost.shortName}`
                                : `连接并启用 ${activeHost.shortName}`}
                            </span>
                          </button>
                        </div>
                      </form>
                    )}
                </div>
              )}

              {/* Conditional Terminal Fallback Section — ONLY rendered when auto-install or CLI launch fails! */}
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
                          <Check className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>{isEn ? 'Copied' : '已复制'}</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>{isEn ? 'Copy Command' : '复制命令'}</span>
                        </>
                      )}
                    </button>
                  </div>

                  <pre className="rounded-[8px] bg-[var(--subtle)] border border-[var(--border)] px-3 py-2 text-[11.5px] font-mono text-[var(--ink)] overflow-x-auto fn-scroll">
                    {activeHost.fallbackInstallCommand}
                  </pre>

                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => void handleRecheckHost(true)}
                      className="text-[12px] font-medium text-[var(--accent-text)] hover:underline cursor-pointer"
                    >
                      {isEn
                        ? 'Installed in terminal — Recheck status →'
                        : '我已在终端完成安装，重新检测 →'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* MODE 2: Clean Direct Model API Setup (Zero CLI mentions, zero 4-slot routing clutter) */}
        {mode === 'api' && (
          <form
            onSubmit={(e) => void handleSaveDirectModel(e)}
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
                          setDirectBaseUrl('http://127.0.0.1:11434/v1');
                          setDirectModel('qwen2.5:14b');
                          setDirectApiKey('');
                          setDirectTestRes(null);
                        }}
                        className="px-2 py-0.5 rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] hover:bg-[var(--surface)] text-[11px] font-medium text-[var(--ink-body)] cursor-pointer transition-colors"
                      >
                        Ollama
                      </button>
                      <button
                        type="button"
                        data-testid="preset-endpoint-lmstudio"
                        onClick={() => {
                          setDirectBaseUrl('http://127.0.0.1:1234/v1');
                          setDirectModel('qwen2.5-14b-instruct');
                          setDirectApiKey('');
                          setDirectTestRes(null);
                        }}
                        className="px-2 py-0.5 rounded-[6px] border border-[var(--border)] bg-[var(--rail-bg)] hover:bg-[var(--surface)] text-[11px] font-medium text-[var(--ink-body)] cursor-pointer transition-colors"
                      >
                        LM Studio
                      </button>
                      <button
                        type="button"
                        data-testid="preset-endpoint-openai"
                        onClick={() => {
                          setDirectBaseUrl('https://api.openai.com/v1');
                          setDirectModel('gpt-4o');
                          setDirectTestRes(null);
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
                    onChange={(e) => setDirectBaseUrl(e.target.value)}
                    placeholder="https://api.openai.com/v1"
                    className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
                  />
                </div>
              )}

              {apiProvider === 'gemini_api' && builtInGeminiAvailable ? (
                <div className="flex flex-col justify-center">
                  <span className="block text-[12px] font-medium text-[var(--ink-body)] mb-1">
                    {isEn ? 'Credentials' : '鉴权状态'}
                  </span>
                  <div className="h-9 rounded-[6px] border border-[var(--success-border)] bg-[var(--success-tint)] px-3 flex items-center gap-1.5 text-[12px] text-[var(--success-text)] font-medium">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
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
                    onChange={(e) => setDirectApiKey(e.target.value)}
                    placeholder={
                      apiProvider === 'gemini_api' ? 'AIzaSy...' : 'sk-...'
                    }
                    className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12.5px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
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
                  onChange={(e) => setDirectModel(e.target.value)}
                  placeholder={
                    apiProvider === 'gemini_api'
                      ? 'gemini-4-hydrogen'
                      : 'qwen2.5-27b-instruct / deepseek-chat / gpt-4o'
                  }
                  className="w-full h-9 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[12px] text-[var(--ink)] focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>

            <p className="text-[11.5px] text-[var(--ink-secondary)] leading-relaxed">
              {isEn
                ? 'Only this conversation model needs to be set. Document/multimodal extraction, vector search, and stage workflows are automatically routed by the backend.'
                : '只需填写此对话模型；文档图文公式摘录提取、向量检索及各阶段任务均由后端自动匹配调度。'}
            </p>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleTestDirectModel()}
                className="min-h-[36px] px-3.5 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer disabled:bg-[var(--disabled-bg)] disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed whitespace-nowrap transition-colors"
              >
                {busyAction === 'test-direct-api' && (
                  <Loader2
                    className="w-3.5 h-3.5 animate-spin"
                    aria-hidden="true"
                  />
                )}
                <span>{isEn ? 'Test Connection' : '测试连通性'}</span>
              </button>

              <button
                type="submit"
                data-testid="save-direct-model-btn"
                disabled={busyAction !== null}
                className="min-h-[36px] px-4 rounded-[6px] bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--accent-ink)] disabled:bg-[var(--disabled-bg)] disabled:border disabled:border-[var(--disabled-border)] disabled:text-[var(--disabled-ink)] disabled:opacity-100 disabled:cursor-not-allowed text-[12.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors"
              >
                {busyAction === 'save-direct-api' ? (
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

            {directTestRes && (
              <p
                role="status"
                className={`text-[12px] ${
                  directTestRes.ok ? 'text-[var(--success-text)]' : 'text-[var(--danger-text)]'
                }`}
              >
                {directTestRes.ok
                  ? isEn
                    ? `Connected (${directTestRes.latencyMs}ms) · ${directTestRes.message}`
                    : `连接正常 (${directTestRes.latencyMs}ms) · ${directTestRes.message}`
                  : directTestRes.message}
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
                  enTask: 'Auto-extracts text, figures, tables & formulas; scopes excerpts via chat',
                },
                {
                  stage: 'ontology' as StageId,
                  step: '02',
                  zhName: '本体框架',
                  enName: 'Ontology',
                  zhScope: '透镜归纳 · 概念模型',
                  enScope: 'Lens induction · Schema design',
                  zhTask: '从聚焦摘录归纳三组研究透镜，演化实体与关系结构',
                  enTask: 'Induces 3 analytical lenses and evolves custom entity & relation types',
                },
                {
                  stage: 'studio' as StageId,
                  step: '03',
                  zhName: '知识图谱',
                  enName: 'Knowledge Graph',
                  zhScope: '图谱构建 · 冲突审计 · 关系梳理',
                  enScope: 'Graph building · Conflict audit · Curation',
                  zhTask: '抽取实体关系网络、审计跨资料冲突张力并整理节点关系',
                  enTask: 'Extracts grounded graph, audits tensions & organizes entities/relations',
                },
                {
                  stage: 'synthesis' as StageId,
                  step: '04',
                  zhName: '综合成果',
                  enName: 'Synthesis',
                  zhScope: '可溯源综述写作',
                  enScope: 'Grounded report synthesis',
                  zhTask: '基于图谱与研究摘录生成可逐句溯源的研究框架与报告',
                  enTask: 'Drafts traceable research frameworks and reports grounded in graph & excerpts',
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
                        isCurrent ? 'text-[var(--accent-text)]' : 'text-[var(--ink)]'
                      }`}
                    >
                      {isEn ? row.enName : row.zhName}
                    </span>
                    {isCurrent && (
                      <>
                        <span className="text-[var(--ink-secondary)]" aria-hidden="true">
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
                  ? 'border-[var(--border)] bg-[var(--subtle)] text-[var(--tension-text)]'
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

        {/* Quiet Single-Line Service Metadata (Zero-Pill Discipline) */}
        <div className="pt-3 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--ink-secondary)]">
          {isCloudAiStudio && !hostsData?.ppStructureConfigured ? (
            <>
              <span>
                {isEn
                  ? 'Built-in Document Layout & Multimodal Engine'
                  : '内置文档版面解析与多模态引擎'}
              </span>
              <span>
                {isEn ? 'Cloud ready · Live canvas sync' : '云端开箱即用 · 实时画面同步'}
              </span>
            </>
          ) : (
            <>
              <span>
                {isEn
                  ? 'Local Document Layout Parser Service'
                  : '本机文档版面解析服务'}
              </span>
              <span>
                {isEn
                  ? 'Local offline layout parser · Live canvas sync'
                  : '本机离线版面解析 · 实时画面自动同步'}
              </span>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
