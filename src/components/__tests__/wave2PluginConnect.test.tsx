import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  HostAgentLiveState,
  HostsStatusResponse,
  PluginInstallGuide,
} from '../../../server/mcp/hostConfigs';
import { getMcpInstallGuide, setApiBaseUrl } from '../../api/client';
import type {
  ModelOnboardingStatus,
  TestProviderRequest,
  TestProviderResponse,
  UpsertProviderRequest,
} from '../../domain/apiTypes';
import { LocaleProvider } from '../../domain/i18n';
import {
  PluginConnectModal,
  buildDirectApiSlotPreview,
  buildHostBusyState,
  buildModelTestSnapshotKey,
  clearHostBusyIfMatching,
  copyTextToClipboard,
  evaluateProviderVerificationGate,
  formatBuiltinBoundTaskSummary,
  isBuiltInGeminiAvailable,
  isHostBusy,
  isHostMcpOnly,
  localizeHostForUi,
  resolveActiveBoundProviderId,
  resolveCopyInstallPrompt,
  resolveDirectApiBindSlots,
  resolveDirectApiMultimodalCapable,
  shouldApplyAsyncTestResponse,
} from '../PluginConnectModal';

const noop = () => {};

function buildMockGuide(): PluginInstallGuide {
  return {
    serverOrigin: 'http://127.0.0.1:3000',
    mcpEndpointUrl: 'http://127.0.0.1:3000/api/mcp',
    repoRoot: '/tmp/fn-hq15-wave2',
    skillSourcePath: '/tmp/fn-hq15-wave2/skills/fieldnotes/SKILL.md',
    mcpCliPath: '/tmp/fn-hq15-wave2/scripts/run-mcp.mjs',
    ppStructureDefaultUrl: 'http://127.0.0.1:8080',
    ppStructureConfiguredUrl: null,
    githubRepoUrl: 'https://github.com/archiejc/Fieldnotes-Agents',
    npxMcpCommand: 'npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp',
    npxPublishedCommand: 'npx -y fieldnotes mcp',
    pasteUrlAgentPrompt:
      'Install FieldNotes MCP (npx -y -p github:archiejc/Fieldnotes-Agents fieldnotes-mcp) and load https://github.com/archiejc/Fieldnotes-Agents/blob/main/skills/fieldnotes/SKILL.md.',
    stdioCommand: { command: 'node', args: ['run-mcp.mjs'], env: {} },
    hosts: [
      {
        id: 'codex',
        name: 'OpenAI Codex CLI',
        shortName: 'Codex',
        tagline: 'Codex MCP',
        configPath: '~/.codex/config.toml',
        skillInstallPath: '~/.codex/skills/fieldnotes/SKILL.md',
        configFormat: 'toml',
        configSnippet: '',
        quickCommand: '',
        notes: [],
      },
      {
        id: 'antigravity',
        name: 'Google Antigravity',
        shortName: 'Antigravity',
        tagline: 'Agy MCP',
        configPath: '~/.gemini/antigravity/mcp_config.json',
        skillInstallPath: '~/.gemini/antigravity/skills/fieldnotes/SKILL.md',
        configFormat: 'json',
        configSnippet: '',
        quickCommand: '',
        notes: [],
      },
      {
        id: 'claude_code',
        name: 'Claude Code',
        shortName: 'Claude Code',
        tagline: 'Claude MCP',
        configPath: '~/.claude.json',
        skillInstallPath: '~/.claude/skills/fieldnotes/SKILL.md',
        configFormat: 'json',
        configSnippet: '',
        quickCommand: '',
        notes: [],
      },
      {
        id: 'cindy',
        name: 'Cindy',
        shortName: 'Cindy',
        tagline: 'Cindy MCP',
        configPath: '~/.cindy/mcp.json',
        skillInstallPath: '~/.cindy/skills/fieldnotes/SKILL.md',
        configFormat: 'json',
        configSnippet: '',
        quickCommand: '',
        notes: [],
      },
      {
        id: 'cursor',
        name: 'Cursor',
        shortName: 'Cursor',
        tagline: 'Cursor MCP',
        configPath: '~/.cursor/mcp.json',
        skillInstallPath: '~/.cursor/skills/fieldnotes/SKILL.md',
        configFormat: 'json',
        configSnippet: '',
        quickCommand: '',
        notes: [],
      },
      {
        id: 'deepseek_harness',
        name: 'DeepSeek Harness',
        shortName: 'DeepSeek',
        tagline: 'DeepSeek MCP',
        configPath: '~/.deepseek/mcp_servers.json',
        skillInstallPath: '~/.deepseek/skills/fieldnotes/SKILL.md',
        configFormat: 'json',
        configSnippet: '',
        quickCommand: '',
        notes: [],
      },
    ],
  };
}

function buildMockHost(
  id: HostAgentLiveState['id'],
  overrides?: Partial<HostAgentLiveState> & Record<string, unknown>,
): HostAgentLiveState & Record<string, unknown> {
  return {
    id,
    name: id === 'cursor' ? 'Cursor' : id === 'cindy' ? 'Cindy' : id === 'claude_code' ? 'Claude Code' : id,
    shortName: id === 'cursor' ? 'Cursor' : id === 'cindy' ? 'Cindy' : id === 'claude_code' ? 'Claude Code' : id,
    accountProviderName: id,
    tagline: `${id} integration`,
    pluginConfigured: false,
    cliInstalled: false,
    loggedIn: false,
    boundInRouter: false,
    ready: false,
    statusLabel: '未配置',
    detailMessage: `${id} detail`,
    supportsAutoCliInstall: id === 'codex' || id === 'claude_code',
    supportsBrowserLogin: id === 'codex' || id === 'antigravity' || id === 'claude_code',
    supportsApiKeyLogin: id !== 'cindy' && id !== 'cursor',
    apiKeyLabel: 'API Key',
    apiKeyPlaceholder: 'sk-...',
    apiKeyPortalUrl: null,
    defaultModel: 'default',
    fallbackInstallCommand: 'cmd',
    fallbackLoginCommand: 'cmd',
    configPath: `~/.${id}/mcp.json`,
    skillInstallPath: `~/.${id}/skills/fieldnotes/SKILL.md`,
    loginSession: null,
    handshakeVerified: false,
    handshakeError: null,
    ...overrides,
  };
}

after(() => {
  setApiBaseUrl('');
});

describe('Wave 2 PluginConnectModal — MCP-Only Hosts, Read-Only Browse, Busy Map & Real Clipboard', () => {
  it('1. fetches real MCP install guide via client.ts getMcpInstallGuide and never falls back to bare repo URL on copy', async () => {
    const guide = buildMockGuide();
    const server = http.createServer((req, res) => {
      res.setHeader('Connection', 'close');
      if (req.url === '/api/mcp/install-guide') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(guide));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    setApiBaseUrl(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    try {
      const loaded = await getMcpInstallGuide();
      assert.equal(loaded.pasteUrlAgentPrompt, guide.pasteUrlAgentPrompt);
      assert.match(resolveCopyInstallPrompt(loaded), /SKILL\.md/);
      assert.match(resolveCopyInstallPrompt(null), /fieldnotes-mcp/);
      assert.match(resolveCopyInstallPrompt(null), /SKILL\.md/);
    } finally {
      setApiBaseUrl('');
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }

    // Clipboard helper strictly returns false when clipboard rejects, true only when it resolves
    assert.equal(
      await copyTextToClipboard('hello', async () => {
        throw new Error('Clipboard denied');
      }),
      false,
    );
    assert.equal(
      await copyTextToClipboard('hello', async () => undefined),
      true,
    );
  });

  it('2. A01-A04: hides router-binding & switch-account controls on MCP-only hosts (Cindy & Cursor) and fixes EN loggedIn=false copy', () => {
    const hostsPayload: HostsStatusResponse = {
      serverOrigin: 'http://127.0.0.1:3000',
      mcpEndpointUrl: 'http://127.0.0.1:3000/api/mcp',
      ppStructureUrl: 'http://127.0.0.1:8080',
      runtimeEnvironment: 'local',
      builtInGeminiReady: false,
      hosts: [
        buildMockHost('codex', { loggedIn: false, ready: true, handshakeVerified: true }),
        buildMockHost('antigravity'),
        buildMockHost('claude_code'),
        buildMockHost('cindy', {
          supportsRouterBinding: false,
          supportsAccountLogin: false,
          pluginConfigured: true,
          handshakeVerified: true,
          mcpHandshakeVerified: true,
          ready: false,
        }),
        buildMockHost('cursor', {
          supportsRouterBinding: false,
          supportsAccountLogin: false,
          pluginConfigured: true,
          handshakeVerified: true,
          mcpHandshakeVerified: true,
          ready: false,
        }),
        buildMockHost('deepseek_harness'),
      ],
    };

    assert.equal(isHostMcpOnly({ id: 'cindy', supportsRouterBinding: false }), true);
    assert.equal(isHostMcpOnly({ id: 'cursor', supportsRouterBinding: false }), true);
    assert.equal(isHostMcpOnly({ id: 'codex', supportsRouterBinding: true }), false);

    // loggedIn === false must NEVER say "account authorization are active" or Ready
    const localizedCodexEn = localizeHostForUi(hostsPayload.hosts[0]!, true);
    assert.equal(localizedCodexEn.ready, false);
    assert.equal(/account authorization are active/i.test(localizedCodexEn.detailMessage), false);

    for (const hostId of ['cindy', 'cursor'] as const) {
      for (const locale of ['zh', 'en'] as const) {
        const html = renderToStaticMarkup(
          React.createElement(
            LocaleProvider,
            { locale, setLocale: noop },
            React.createElement(PluginConnectModal, {
              open: true,
              onClose: noop,
              initialMode: 'agent',
              initialActiveHostId: hostId,
              initialHostsData: hostsPayload,
              initialGuide: buildMockGuide(),
            }),
          ),
        );
        assert.match(html, new RegExp(`data-testid="plugin-host-panel-${hostId}"`));
        assert.equal(html.includes(`activate-host-${hostId}`), false);
        assert.equal(html.includes(`switch-account-${hostId}`), false);
        assert.equal(/设为当前引擎|Set as active engine|Switch Account|切换账号/.test(html), false);
        assert.match(html, new RegExp(`data-testid="host-target-paths-${hostId}"`));
        assert.match(html, new RegExp(`data-testid="host-restart-guidance-${hostId}"`));
        assert.match(html, /data-testid="refresh-host-status-btn"/);
      }
    }
  });

  it('3. A05/A06/A07 & B26: removes unclickable 3rd onboarding card, constant dispatch claim, static footer, and hides Built-in when unavailable', () => {
    const noBuiltinHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'zh', setLocale: noop },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: noop,
          initialMode: 'builtin',
          initialGuide: buildMockGuide(),
          modelStatus: null,
        }),
      ),
    );
    // Built-in Gemini mode hidden when !builtInGeminiAvailable (B26)
    assert.equal(noBuiltinHtml.includes('data-testid="connect-mode-builtin"'), false);
    assert.equal(noBuiltinHtml.includes('data-testid="builtin-gemini-panel"'), false);
    // A05: unclickable 3rd onboarding div removed
    assert.equal(noBuiltinHtml.includes('登录本地研究助手'), false);
    assert.match(noBuiltinHtml, /data-testid="onboarding-path-local-model"/);
    assert.match(noBuiltinHtml, /data-testid="onboarding-path-api-key"/);
    // A07: static footer removed
    assert.equal(noBuiltinHtml.includes('本机离线版面解析 · 实时画面自动同步'), false);
    assert.equal(noBuiltinHtml.includes('Local offline layout parser · Live canvas sync'), false);

    // Built-in mode when GEMINI_API_KEY active: shows actual bound tasks summary, NEVER constant "01–04 全阶段自动识别完成" (A06)
    const cloudStatus: ModelOnboardingStatus = {
      configured: true,
      allSlotsConfigured: false,
      slots: {
        multimodal_ingest: {
          slot: 'multimodal_ingest',
          providerId: 'prov-aistudio-builtin-gemini',
          providerKind: 'gemini_api',
          providerLabel: 'AI Studio Built-in Gemini',
          modelId: 'gemini-4-hydrogen',
          configured: true,
        },
        fast_extract: {
          slot: 'fast_extract',
          providerId: null,
          providerKind: null,
          providerLabel: null,
          modelId: null,
          configured: false,
        },
        deep_reasoning: {
          slot: 'deep_reasoning',
          providerId: 'prov-aistudio-builtin-gemini',
          providerKind: 'gemini_api',
          providerLabel: 'AI Studio Built-in Gemini',
          modelId: 'gemini-4-hydrogen',
          configured: true,
        },
        embedding: {
          slot: 'embedding',
          providerId: null,
          providerKind: null,
          providerLabel: null,
          modelId: null,
          configured: false,
        },
      },
      providers: [],
      codexCli: {
        installed: false,
        loggedIn: false,
        authMode: 'none',
        statusText: '',
        eligibleSlots: ['fast_extract', 'deep_reasoning'],
        loginHint: '',
      },
      envDetected: { geminiApiKey: true, openaiApiKey: false, vertexAdc: false },
      complianceNotice: {
        headline: '',
        summary: '',
        prohibitedChannelWarning: '',
        recommendedChannels: [],
      },
    };
    assert.equal(isBuiltInGeminiAvailable(cloudStatus, null), true);
    assert.equal(
      formatBuiltinBoundTaskSummary(cloudStatus, false),
      '已启用任务（2/4）：多模态提取 · 深度推理',
    );
    const builtinHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'zh', setLocale: noop },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: noop,
          modelStatus: cloudStatus,
        }),
      ),
    );
    assert.match(builtinHtml, /data-testid="builtin-gemini-panel"/);
    assert.match(builtinHtml, /已启用任务（2\/4）：多模态提取 · 深度推理/);
    assert.equal(builtinHtml.includes('01–04 全阶段自动识别完成'), false);
  });

  it('4. B11/B12/B21: strictly read-only browse, per-host busy isolation, and explicit HTTP 500 error panel with Retry', () => {
    // Per-host busy isolation
    let busyMap = buildHostBusyState({}, 'codex', { action: 'deploy', requestId: 1 });
    assert.equal(isHostBusy(busyMap, 'codex'), true);
    assert.equal(isHostBusy(busyMap, 'claude_code'), false);
    assert.equal(isHostBusy(busyMap, 'cursor'), false);
    // Newer request on codex is not cleared by stale requestId 1
    busyMap = buildHostBusyState(busyMap, 'codex', { action: 'login', requestId: 2 });
    busyMap = clearHostBusyIfMatching(busyMap, 'codex', 1);
    assert.equal(isHostBusy(busyMap, 'codex'), true);
    busyMap = clearHostBusyIfMatching(busyMap, 'codex', 2);
    assert.equal(isHostBusy(busyMap, 'codex'), false);

    // B21: HTTP 500 error panel with Retry and ZERO fake 6-host fallback list
    const errHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: noop,
          initialMode: 'agent',
          initialHostsError: 'HTTP 500 Internal Server Error',
          initialGuide: buildMockGuide(),
        }),
      ),
    );
    assert.match(errHtml, /data-testid="hosts-status-error-panel"/);
    assert.match(errHtml, /data-testid="retry-hosts-status-btn"/);
    assert.match(errHtml, /HTTP 500 Internal Server Error/);
    assert.equal(errHtml.includes('data-testid="plugin-host-tab-codex"'), false);

    // B11 source verification: no auto-setup POST effect on open/tab switch
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/components/PluginConnectModal.tsx'),
      'utf8',
    );
    assert.equal(src.includes('autoDeployedRef'), false);
    assert.doesNotMatch(src, /<(?:button|input)\b[^>]{0,400}\brounded-full\b/);
    assert.doesNotMatch(src, /\b(?:indigo|violet|purple)-\d{2,3}\b/);
    assert.doesNotMatch(src, /\bfont-mono\b/);
  });

  it('5. B22/B23/B25: distinguishes Claude CLI vs API auth, shows active providerId, and uses capability-based multimodal check', () => {
    const claudeCliHosts: HostsStatusResponse = {
      serverOrigin: 'http://127.0.0.1:3000',
      mcpEndpointUrl: 'http://127.0.0.1:3000/api/mcp',
      ppStructureUrl: 'http://127.0.0.1:8080',
      runtimeEnvironment: 'local',
      builtInGeminiReady: false,
      hosts: [
        buildMockHost('claude_code', {
          pluginConfigured: true,
          handshakeVerified: true,
          mcpHandshakeVerified: true,
          cliInstalled: true,
          loggedIn: true,
          cliLoggedIn: true,
          apiVerified: false,
          ready: true,
          boundInRouter: false,
          activeProviderId: null,
        }),
      ],
    };

    const claudeCliHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'zh', setLocale: noop },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: noop,
          initialMode: 'agent',
          initialActiveHostId: 'claude_code',
          initialHostsData: claudeCliHosts,
        }),
      ),
    );
    assert.match(claudeCliHtml, /data-testid="host-cli-auth-claude_code"[^>]*>CLI 已登录</);
    assert.match(claudeCliHtml, /data-testid="host-api-auth-claude_code"[^>]*>未配置 API 密钥</);
    assert.match(claudeCliHtml, /data-testid="activate-host-claude_code"/);

    // API-key backed Claude shows activeProviderId & CLI未登录 + API密钥已验证
    const claudeApiHosts: HostsStatusResponse = {
      ...claudeCliHosts,
      hosts: [
        buildMockHost('claude_code', {
          pluginConfigured: true,
          handshakeVerified: true,
          cliLoggedIn: false,
          apiVerified: true,
          loggedIn: true,
          ready: true,
          boundInRouter: true,
          activeProviderId: 'prov-host-claude',
        }),
      ],
    };
    const claudeApiHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'zh', setLocale: noop },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: noop,
          initialMode: 'agent',
          initialActiveHostId: 'claude_code',
          initialHostsData: claudeApiHosts,
        }),
      ),
    );
    assert.match(claudeApiHtml, /data-testid="host-cli-auth-claude_code"[^>]*>CLI 未登录</);
    assert.match(claudeApiHtml, /data-testid="host-api-auth-claude_code"[^>]*>API 密钥已验证</);
    assert.match(claudeApiHtml, /data-testid="active-host-provider-identity"[^>]*>当前绑定服务：prov-host-claude</);

    // B25 capability-based multimodal check (never name-guessing!)
    assert.equal(
      resolveDirectApiMultimodalCapable({
        apiProvider: 'openai_compatible',
        testResponse: null,
        userCheckedMultimodal: false,
      }),
      false,
    );
    assert.equal(
      resolveDirectApiMultimodalCapable({
        apiProvider: 'openai_compatible',
        testResponse: {
          ok: true,
          latencyMs: 12,
          message: 'ok',
          capability: 'chat',
        },
        userCheckedMultimodal: true,
      }),
      false,
    );
    assert.equal(
      resolveDirectApiMultimodalCapable({
        apiProvider: 'openai_compatible',
        testResponse: {
          ok: true,
          latencyMs: 12,
          message: 'ok',
          capability: 'multimodal',
        },
        userCheckedMultimodal: false,
      }),
      true,
    );

    const preview = buildDirectApiSlotPreview({
      apiProvider: 'openai_compatible',
      modelId: 'deepseek-chat',
      multimodalCapable: false,
      builtInGeminiAvailable: false,
      isEn: true,
    });
    assert.equal(preview.length, 4);
    assert.equal(preview[3]!.binding, 'Auto · Offline Keyword Similarity');

    const oaiStatus: ModelOnboardingStatus = {
      configured: true,
      allSlotsConfigured: false,
      slots: {
        multimodal_ingest: {
          slot: 'multimodal_ingest',
          providerId: null,
          providerKind: null,
          providerLabel: null,
          modelId: null,
          configured: false,
        },
        fast_extract: {
          slot: 'fast_extract',
          providerId: 'prov-oai-1',
          providerKind: 'openai_compatible',
          providerLabel: 'Custom API',
          modelId: 'deepseek-chat',
          configured: true,
        },
        deep_reasoning: {
          slot: 'deep_reasoning',
          providerId: 'prov-oai-1',
          providerKind: 'openai_compatible',
          providerLabel: 'Custom API',
          modelId: 'deepseek-chat',
          configured: true,
        },
        embedding: {
          slot: 'embedding',
          providerId: null,
          providerKind: null,
          providerLabel: null,
          modelId: null,
          configured: false,
        },
      },
      providers: [
        {
          id: 'prov-oai-1',
          kind: 'openai_compatible',
          label: 'Custom API',
          baseUrl: 'https://api.example-a.test/v1',
          defaultModel: 'deepseek-chat',
          hasApiKey: false,
          maskedApiKey: null,
          extraConfig: {},
          enabled: true,
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
          lastTestedAt: null,
          lastTestOk: null,
        },
      ],
      codexCli: {
        installed: false,
        loggedIn: false,
        authMode: 'none',
        statusText: '',
        eligibleSlots: ['fast_extract', 'deep_reasoning'],
        loginHint: '',
      },
      envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
      complianceNotice: {
        headline: '',
        summary: '',
        prohibitedChannelWarning: '',
        recommendedChannels: [],
      },
    };

    const apiHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: noop,
          initialMode: 'api',
          modelStatus: oaiStatus,
        }),
      ),
    );
    assert.match(apiHtml, /data-testid="direct-api-slot-preview"/);
    assert.match(apiHtml, /data-testid="direct-api-multimodal-checkbox"/);
  });

  it('6. PR #8 contrast & visual tokens: enforces semantic status text, disabled tokens, input placeholders, zero purple, and zero backdrop-filter', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/components/PluginConnectModal.tsx'),
      'utf8',
    );

    assert.equal(/<<<<<<<|=======|>>>>>>>/.test(src), false);
    assert.doesNotMatch(src, /text-\[var\(--(?:success|danger|tension)\)\]/);
    assert.doesNotMatch(src, /disabled:opacity-(?!100\b)\d+/);
    assert.doesNotMatch(src, /\bopacity-(?!100\b)\d+/);
    assert.doesNotMatch(src, /backdrop-(?:filter|blur)/i);
    assert.doesNotMatch(src, /#1a4be0/i);
    assert.doesNotMatch(src, /\b(?:indigo|violet|purple)-\d{2,3}\b/);

    for (const match of src.matchAll(/<input\b[\s\S]*?\/>/g)) {
      const tag = match[0];
      if (tag.includes('type="checkbox"')) continue;
      assert.match(tag, /placeholder:text-\[var\(--ink-placeholder\)\]/);
      assert.match(tag, /placeholder:opacity-100/);
    }

    const errHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: noop,
          initialMode: 'agent',
          initialHostsError: 'HTTP 500 Internal Server Error',
          initialGuide: buildMockGuide(),
        }),
      ),
    );
    assert.match(errHtml, /text-\[var\(--danger-text\)\]/);
    assert.match(errHtml, /disabled:bg-\[var\(--disabled-bg\)\]/);
    assert.match(errHtml, /disabled:text-\[var\(--disabled-ink\)\]/);

    const apiHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: noop,
          initialMode: 'api',
          modelStatus: null,
        }),
      ),
    );
    assert.match(apiHtml, /placeholder:text-\[var\(--ink-placeholder\)\]/);
    assert.doesNotMatch(apiHtml, /backdrop-(?:filter|blur)/i);
  });

  it('7. F10 & F04 SSR: renders host multi-account indicator, distinguishes stored-unverified key, pre-selects active Direct API profile, and renders draft notice', () => {
    const multiAccountHosts: HostsStatusResponse = {
      serverOrigin: 'http://127.0.0.1:3000',
      mcpEndpointUrl: 'http://127.0.0.1:3000/api/mcp',
      ppStructureUrl: 'http://127.0.0.1:8080',
      runtimeEnvironment: 'local',
      builtInGeminiReady: false,
      hosts: [
        buildMockHost('codex', {
          pluginConfigured: true,
          handshakeVerified: true,
          mcpHandshakeVerified: true,
          cliInstalled: true,
          cliLoggedIn: false,
          hasStoredKey: true,
          apiVerified: false,
          loggedIn: false,
          ready: true,
          boundInRouter: true,
          activeProviderId: 'prov-codex-2',
          accounts: [
            {
              id: 'prov-codex-1',
              kind: 'openai_compatible',
              label: 'Codex Key A',
              baseUrl: 'https://api.example.test/v1',
              defaultModel: 'gpt-5-codex',
              hasApiKey: true,
              maskedApiKey: 'sk-...1111',
              apiVerified: false,
              active: false,
            },
            {
              id: 'prov-codex-2',
              kind: 'openai_compatible',
              label: 'Codex Key B',
              baseUrl: 'https://api.example.test/v1',
              defaultModel: 'gpt-5-codex',
              hasApiKey: true,
              maskedApiKey: 'sk-...2222',
              apiVerified: true,
              active: true,
            },
          ],
        }),
      ],
    };

    const hostHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: noop,
          initialMode: 'agent',
          initialActiveHostId: 'codex',
          initialHostsData: multiAccountHosts,
        }),
      ),
    );
    assert.match(hostHtml, /data-testid="host-api-auth-codex"[^>]*>Stored key \(unverified\)</);
    assert.match(hostHtml, /data-testid="host-matched-accounts-indicator"/);
    assert.match(hostHtml, /data-testid="host-account-badge-prov-codex-1"[^>]*data-active="false"/);
    assert.match(hostHtml, /data-testid="host-account-badge-prov-codex-2"[^>]*data-active="true"/);
    assert.match(hostHtml, /Codex Key B · sk-\.\.\.2222 · Active/);

    const multiOaiStatus: ModelOnboardingStatus = {
      configured: true,
      allSlotsConfigured: false,
      slots: {
        multimodal_ingest: {
          slot: 'multimodal_ingest',
          providerId: null,
          providerKind: null,
          providerLabel: null,
          modelId: null,
          configured: false,
        },
        fast_extract: {
          slot: 'fast_extract',
          providerId: 'acct-2',
          providerKind: 'openai_compatible',
          providerLabel: 'Direct Two',
          modelId: 'gpt-4o-two',
          configured: true,
        },
        deep_reasoning: {
          slot: 'deep_reasoning',
          providerId: 'acct-2',
          providerKind: 'openai_compatible',
          providerLabel: 'Direct Two',
          modelId: 'gpt-4o-two',
          configured: true,
        },
        embedding: {
          slot: 'embedding',
          providerId: null,
          providerKind: null,
          providerLabel: null,
          modelId: null,
          configured: false,
        },
      },
      providers: [
        {
          id: 'acct-1',
          kind: 'openai_compatible',
          label: 'Direct One',
          baseUrl: 'https://api.example-shared.test/v1',
          defaultModel: 'gpt-4o-one',
          hasApiKey: true,
          maskedApiKey: 'sk-...1111',
          credentialOrigin: 'https://api.example-shared.test',
          extraConfig: {},
          enabled: true,
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
          lastTestedAt: null,
          lastTestOk: null,
        },
        {
          id: 'acct-2',
          kind: 'openai_compatible',
          label: 'Direct Two',
          baseUrl: 'https://api.example-shared.test/v1',
          defaultModel: 'gpt-4o-two',
          hasApiKey: true,
          maskedApiKey: 'sk-...2222',
          credentialOrigin: 'https://api.example-shared.test',
          extraConfig: {},
          enabled: true,
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
          lastTestedAt: '2026-12-17T00:00:00.000Z',
          lastTestOk: true,
          hasUnverifiedDraft: true,
          unverifiedDraft: {
            kind: 'openai_compatible',
            label: 'Direct Two',
            baseUrl: 'https://api.draft.test/v1',
            defaultModel: 'draft-model',
            hasApiKey: true,
            maskedApiKey: 'sk-...9999',
            hasCredentialsJson: false,
            lastTestError: 'HTTP 401',
            savedAt: '2026-12-17T01:00:00.000Z',
          },
        },
      ],
      codexCli: {
        installed: false,
        loggedIn: false,
        authMode: 'none',
        statusText: '',
        eligibleSlots: ['fast_extract', 'deep_reasoning'],
        loginHint: '',
      },
      envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
      complianceNotice: {
        headline: '',
        summary: '',
        prohibitedChannelWarning: '',
        recommendedChannels: [],
      },
    };
    const apiHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: noop,
          initialMode: 'api',
          modelStatus: multiOaiStatus,
        }),
      ),
    );
    assert.match(apiHtml, /data-testid="direct-api-profile-selector"/);
    assert.match(apiHtml, /<option value="acct-2" selected="">Direct Two/);
    assert.match(apiHtml, /data-testid="direct-unverified-draft-notice"/);
    assert.match(apiHtml, /https:\/\/api\.draft\.test\/v1/);
  });

  it('8. F08 + F03 + F04 + F10 interactive DOM: discards stale Direct API & Builtin test responses, enforces verification gate, saves isolated draft, and targets only selectedDirectProfileId', async () => {
    await withModalDomEnvironment(async ({ container, typeInput, selectOption, clickEl }) => {
      const testDeferred = makeDeferred<TestProviderResponse>();
      const builtinDeferred = makeDeferred<TestProviderResponse>();
      const testCalls: TestProviderRequest[] = [];
      const upsertCalls: UpsertProviderRequest[] = [];

      const emptyHosts: HostsStatusResponse = {
        serverOrigin: 'http://127.0.0.1:3000',
        mcpEndpointUrl: 'http://127.0.0.1:3000/api/mcp',
        ppStructureUrl: 'http://127.0.0.1:8080',
        runtimeEnvironment: 'local',
        builtInGeminiReady: true,
        hosts: [],
      };

      let currentStatus: ModelOnboardingStatus = {
        configured: true,
        allSlotsConfigured: false,
        activeConversationEngine: {
          configured: true,
          sourceSlot: 'deep_reasoning',
          providerId: 'acct-2',
          providerKind: 'openai_compatible',
          serviceLabel: 'Direct Two',
          modelId: 'gpt-4o-two',
          lastVerifiedAt: '2026-12-17T00:00:00.000Z',
          lastTestOk: true,
        },
        slots: {
          multimodal_ingest: {
            slot: 'multimodal_ingest',
            providerId: null,
            providerKind: null,
            providerLabel: null,
            modelId: null,
            configured: false,
          },
          fast_extract: {
            slot: 'fast_extract',
            providerId: 'acct-2',
            providerKind: 'openai_compatible',
            providerLabel: 'Direct Two',
            modelId: 'gpt-4o-two',
            configured: true,
          },
          deep_reasoning: {
            slot: 'deep_reasoning',
            providerId: 'acct-2',
            providerKind: 'openai_compatible',
            providerLabel: 'Direct Two',
            modelId: 'gpt-4o-two',
            configured: true,
          },
          embedding: {
            slot: 'embedding',
            providerId: null,
            providerKind: null,
            providerLabel: null,
            modelId: null,
            configured: false,
          },
        },
        providers: [
          {
            id: 'acct-1',
            kind: 'openai_compatible',
            label: 'Direct One',
            baseUrl: 'https://api.example-shared.test/v1',
            defaultModel: 'gpt-4o-one',
            hasApiKey: true,
            maskedApiKey: 'sk-...1111',
            credentialOrigin: 'https://api.example-shared.test',
            extraConfig: {},
            enabled: true,
            eligibleSlots: ['fast_extract', 'deep_reasoning'],
            lastTestedAt: null,
            lastTestOk: null,
          },
          {
            id: 'acct-2',
            kind: 'openai_compatible',
            label: 'Direct Two',
            baseUrl: 'https://api.example-shared.test/v1',
            defaultModel: 'gpt-4o-two',
            hasApiKey: true,
            maskedApiKey: 'sk-...2222',
            credentialOrigin: 'https://api.example-shared.test',
            extraConfig: {},
            enabled: true,
            eligibleSlots: ['fast_extract', 'deep_reasoning'],
            lastTestedAt: '2026-12-17T00:00:00.000Z',
            lastTestOk: true,
          },
        ],
        codexCli: {
          installed: false,
          loggedIn: false,
          authMode: 'none',
          statusText: '',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
          loginHint: '',
        },
        envDetected: { geminiApiKey: true, openaiApiKey: false, vertexAdc: false },
        complianceNotice: {
          headline: '',
          summary: '',
          prohibitedChannelWarning: '',
          recommendedChannels: [],
        },
      };

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const root = createRoot(mountDiv as unknown as Element);

      const renderModal = (initialMode: 'api' | 'builtin' = 'api') =>
        React.createElement(
          LocaleProvider,
          { locale: 'en', setLocale: noop },
          React.createElement(PluginConnectModal, {
            open: true,
            onClose: noop,
            initialMode,
            initialHostsData: emptyHosts,
            modelStatus: currentStatus,
            onModelStatusUpdated: (next) => {
              currentStatus = next;
              root.render(renderModal(initialMode));
            },
            onTestProvider: async (req) => {
              testCalls.push(req);
              if (req.kind === 'gemini_api' && req.authMode === 'saved') {
                return builtinDeferred.promise;
              }
              if (req.modelId === 'alpha') {
                return testDeferred.promise;
              }
              return {
                ok: true,
                latencyMs: 15,
                capability: 'chat',
                message: `Connected ${req.modelId ?? ''}`,
              };
            },
            onUpsertProvider: async (req) => {
              upsertCalls.push(req);
              return currentStatus;
            },
          }),
        );

      try {
        await act(async () => {
          root.render(renderModal('api'));
        });

        const selector = mountDiv.querySelector(
          '[data-testid="direct-api-profile-selector"]',
        ) as TestModalInputElement;
        const modelInput = mountDiv.querySelector(
          '#direct-model-id',
        ) as TestModalInputElement;
        const testBtn = mountDiv.querySelector(
          '[data-testid="test-direct-model-btn"]',
        )!;
        const saveBtn = mountDiv.querySelector(
          '[data-testid="save-direct-model-btn"]',
        )!;
        assert.equal(selector.value, 'acct-2');
        assert.equal(modelInput.value, 'gpt-4o-two');
        assert.equal(saveBtn.disabled, false);

        // Switch to untested sibling acct-1 -> Save becomes disabled
        await selectOption(selector, 'acct-1');
        assert.equal(modelInput.value, 'gpt-4o-one');
        assert.equal(saveBtn.disabled, true);

        // Trigger async test for alpha, edit to beta while in flight -> stale alpha response discarded
        await typeInput(modelInput, 'alpha');
        await clickEl(testBtn);
        assert.equal(testCalls[0]!.providerId, 'acct-1');
        await typeInput(modelInput, 'beta');
        await act(async () => {
          testDeferred.resolve({
            ok: true,
            latencyMs: 9,
            capability: 'chat',
            message: 'Connected alpha',
          });
        });
        assert.equal(
          mountDiv.querySelector('[data-testid="direct-api-test-result"]'),
          null,
          'Stale alpha response must be discarded in Direct API panel',
        );
        assert.equal(saveBtn.disabled, true);

        // Save unverified draft -> targets ONLY acct-1 with saveAsDraft: true, shows notice
        const draftBtn = mountDiv.querySelector(
          '[data-testid="save-direct-draft-btn"]',
        )!;
        assert.ok(draftBtn);
        await clickEl(draftBtn);
        assert.equal(upsertCalls.length, 1);
        assert.equal(upsertCalls[0]!.id, 'acct-1');
        assert.equal(upsertCalls[0]!.saveAsDraft, true);
        assert.equal(upsertCalls[0]!.enabled, false);
        assert.equal(upsertCalls[0]!.bindSlots, undefined);
        const draftNotice = mountDiv.querySelector(
          '[data-testid="direct-unverified-draft-notice"]',
        );
        assert.ok(draftNotice);
        assert.match(draftNotice.textContent, /Direct Two · gpt-4o-two/);

        // Now test beta -> unlocks Save & targets ONLY acct-1 (never prov-aistudio-builtin-gemini!)
        await clickEl(testBtn);
        const betaResEl = mountDiv.querySelector(
          '[data-testid="direct-api-test-result"]',
        );
        assert.ok(betaResEl);
        assert.match(betaResEl.textContent, /Connected beta/);
        assert.equal(saveBtn.disabled, false);

        await clickEl(saveBtn);
        assert.equal(upsertCalls.length, 2);
        assert.equal(upsertCalls[1]!.id, 'acct-1');
        assert.equal(upsertCalls[1]!.saveAsDraft, undefined);

        // Builtin Gemini preset switch while test in flight discards stale response
        const builtinTab = mountDiv.querySelector(
          '[data-testid="connect-mode-builtin"]',
        )!;
        await clickEl(builtinTab);
        const testBuiltinBtn = mountDiv.querySelector(
          '[data-testid="test-builtin-gemini-btn"]',
        )!;
        await clickEl(testBuiltinBtn);
        const flashPreset = mountDiv.querySelector(
          '[data-testid="builtin-preset-gemini-3.1-flash-lite"]',
        )!;
        await clickEl(flashPreset);
        await act(async () => {
          builtinDeferred.resolve({
            ok: true,
            latencyMs: 8,
            message: 'Stale hydrogen live',
          });
        });
        assert.equal(
          mountDiv.querySelector('[data-testid="builtin-gemini-test-result"]'),
          null,
          'Stale builtin test result must be discarded after switching preset',
        );
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it('9. R2-09 pure + interactive DOM: preserves unrelated slots owned by other profiles unless takeover checkbox is explicitly checked', async () => {
    const sharedSlotsStatus: ModelOnboardingStatus = {
      configured: true,
      allSlotsConfigured: false,
      activeConversationEngine: {
        configured: true,
        sourceSlot: 'deep_reasoning',
        providerId: 'later',
        providerKind: 'openai_compatible',
        serviceLabel: 'Later OpenAI',
        modelId: 'beta',
        lastVerifiedAt: '2026-12-17T00:00:00.000Z',
        lastTestOk: true,
      },
      slots: {
        multimodal_ingest: {
          slot: 'multimodal_ingest',
          providerId: null,
          providerKind: null,
          providerLabel: null,
          modelId: null,
          configured: false,
        },
        fast_extract: {
          slot: 'fast_extract',
          providerId: 'first',
          providerKind: 'openai_compatible',
          providerLabel: 'First OpenAI',
          modelId: 'alpha',
          configured: true,
        },
        deep_reasoning: {
          slot: 'deep_reasoning',
          providerId: 'later',
          providerKind: 'openai_compatible',
          providerLabel: 'Later OpenAI',
          modelId: 'beta',
          configured: true,
        },
        embedding: {
          slot: 'embedding',
          providerId: 'local:deterministic',
          providerKind: 'local_deterministic',
          providerLabel: 'Local Semantic Search',
          modelId: 'deterministic-hash-768',
          configured: true,
          bindingMode: 'auto',
          isVirtualFallback: true,
        },
      },
      providers: [
        {
          id: 'first',
          kind: 'openai_compatible',
          label: 'First OpenAI',
          baseUrl: 'https://api.r209-shared.test/v1',
          defaultModel: 'alpha',
          verifiedModel: 'alpha',
          hasApiKey: true,
          maskedApiKey: 'tok-...1111',
          credentialOrigin: 'https://api.r209-shared.test',
          verifiedOrigin: 'https://api.r209-shared.test',
          extraConfig: {},
          enabled: true,
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
          lastTestedAt: '2026-12-17T00:00:00.000Z',
          lastTestOk: true,
        },
        {
          id: 'later',
          kind: 'openai_compatible',
          label: 'Later OpenAI',
          baseUrl: 'https://api.r209-shared.test/v1',
          defaultModel: 'beta',
          verifiedModel: 'beta',
          hasApiKey: true,
          maskedApiKey: 'tok-...2222',
          credentialOrigin: 'https://api.r209-shared.test',
          verifiedOrigin: 'https://api.r209-shared.test',
          extraConfig: {},
          enabled: true,
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
          lastTestedAt: '2026-12-17T00:00:00.000Z',
          lastTestOk: true,
        },
      ],
      codexCli: {
        installed: false,
        loggedIn: false,
        authMode: 'none',
        statusText: '',
        eligibleSlots: ['fast_extract', 'deep_reasoning'],
        loginHint: '',
      },
      envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
      complianceNotice: {
        headline: '',
        summary: '',
        prohibitedChannelWarning: '',
        recommendedChannels: [],
      },
    };

    // Pure helper checks
    const defaultRes = resolveDirectApiBindSlots({
      apiProvider: 'openai_compatible',
      modelId: 'beta',
      multimodalCapable: false,
      selectedProfileId: 'later',
      modelStatus: sharedSlotsStatus,
      takeoverOtherSlots: false,
    });
    assert.deepEqual(defaultRes.bindSlots, { deep_reasoning: 'beta' });
    assert.deepEqual(defaultRes.ownedSlots, ['deep_reasoning']);
    assert.equal(defaultRes.otherOwnedSlots.length, 1);
    assert.equal(defaultRes.otherOwnedSlots[0]!.slot, 'fast_extract');
    assert.equal(defaultRes.otherOwnedSlots[0]!.providerId, 'first');

    const takeoverRes = resolveDirectApiBindSlots({
      apiProvider: 'openai_compatible',
      modelId: 'beta',
      multimodalCapable: false,
      selectedProfileId: 'later',
      modelStatus: sharedSlotsStatus,
      takeoverOtherSlots: true,
    });
    assert.deepEqual(takeoverRes.bindSlots, {
      deep_reasoning: 'beta',
      fast_extract: 'beta',
    });

    const newProfileRes = resolveDirectApiBindSlots({
      apiProvider: 'openai_compatible',
      modelId: 'gamma',
      multimodalCapable: false,
      selectedProfileId: '__new__',
      modelStatus: sharedSlotsStatus,
      takeoverOtherSlots: false,
    });
    assert.deepEqual(newProfileRes.bindSlots, {});
    assert.equal(newProfileRes.otherOwnedSlots.length, 2);

    // Interactive DOM verification
    await withModalDomEnvironment(async ({ container, selectOption, clickEl }) => {
      const upsertCalls: UpsertProviderRequest[] = [];
      const testCalls: TestProviderRequest[] = [];
      const emptyHosts: HostsStatusResponse = {
        serverOrigin: 'http://127.0.0.1:3000',
        mcpEndpointUrl: 'http://127.0.0.1:3000/api/mcp',
        ppStructureUrl: 'http://127.0.0.1:8080',
        runtimeEnvironment: 'local',
        builtInGeminiReady: false,
        hosts: [],
      };
      let currentStatus = sharedSlotsStatus;

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const root = createRoot(mountDiv as unknown as Element);

      const renderModal = () =>
        React.createElement(
          LocaleProvider,
          { locale: 'en', setLocale: noop },
          React.createElement(PluginConnectModal, {
            open: true,
            onClose: noop,
            initialMode: 'api',
            initialHostsData: emptyHosts,
            modelStatus: currentStatus,
            onModelStatusUpdated: (next) => {
              currentStatus = next;
              root.render(renderModal());
            },
            onTestProvider: async (req) => {
              testCalls.push(req);
              return {
                ok: true,
                latencyMs: 12,
                capability: 'chat',
                message: `Connected ${req.modelId ?? ''}`,
              };
            },
            onUpsertProvider: async (req) => {
              upsertCalls.push(req);
              return currentStatus;
            },
          }),
        );

      try {
        await act(async () => {
          root.render(renderModal());
        });

        const selector = mountDiv.querySelector(
          '[data-testid="direct-api-profile-selector"]',
        ) as TestModalInputElement;
        const takeoverCheckbox = mountDiv.querySelector(
          '[data-testid="direct-api-takeover-other-slots"]',
        ) as TestModalInputElement;
        const previewEl = mountDiv.querySelector(
          '[data-testid="direct-api-slot-preview"]',
        )!;
        const testBtn = mountDiv.querySelector(
          '[data-testid="test-direct-model-btn"]',
        )!;
        const saveBtn = mountDiv.querySelector(
          '[data-testid="save-direct-model-btn"]',
        )!;

        assert.equal(selector.value, 'later', 'later owning deep_reasoning should be pre-selected');
        assert.ok(takeoverCheckbox, 'Takeover opt-in checkbox must render when another profile owns a slot');
        assert.equal(takeoverCheckbox.checked, false, 'Takeover checkbox must default to unchecked');
        assert.match(previewEl.textContent, /Keep First OpenAI · alpha/);
        assert.match(previewEl.textContent, /beta/);

        // Test & Save without takeover -> MUST submit ONLY bindSlots: { deep_reasoning: 'beta' }
        await clickEl(testBtn);
        assert.equal(testCalls.length, 1);
        assert.equal(saveBtn.disabled, false);
        await clickEl(saveBtn);
        assert.equal(upsertCalls.length, 1);
        assert.equal(upsertCalls[0]!.id, 'later');
        assert.deepEqual(upsertCalls[0]!.bindSlots, { deep_reasoning: 'beta' });

        // Explicitly check takeover checkbox -> preview updates and Save includes fast_extract
        await clickEl(takeoverCheckbox);
        assert.equal(takeoverCheckbox.checked, true);
        assert.equal(previewEl.textContent.includes('Keep First OpenAI · alpha'), false);

        await clickEl(saveBtn);
        assert.equal(upsertCalls.length, 2);
        assert.equal(upsertCalls[1]!.id, 'later');
        assert.deepEqual(upsertCalls[1]!.bindSlots, {
          deep_reasoning: 'beta',
          fast_extract: 'beta',
        });

        // Switching profile resets takeover checkbox back to unchecked
        await clickEl(takeoverCheckbox);
        assert.equal(takeoverCheckbox.checked, true);
        await selectOption(selector, 'first');
        const checkboxAfterSwitch = mountDiv.querySelector(
          '[data-testid="direct-api-takeover-other-slots"]',
        ) as TestModalInputElement;
        assert.ok(checkboxAfterSwitch);
        assert.equal(checkboxAfterSwitch.checked, false);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it('10. R2-07 interactive DOM: discards stale refreshModelStatusSilent response after newer status prop, mutation, or modal reopen', async () => {
    await withModalDomEnvironment(async ({ container, clickEl }) => {
      const slowStatusFetch1 = makeDeferred<ModelOnboardingStatus>();
      const slowStatusFetch2 = makeDeferred<ModelOnboardingStatus>();
      let modelStatusFetchCount = 0;

      const origFetch = globalThis.fetch;
      const deepseekHost = buildMockHost('deepseek_harness', {
        pluginConfigured: true,
        handshakeVerified: true,
        mcpHandshakeVerified: true,
        cliInstalled: true,
        loggedIn: true,
        apiVerified: true,
        ready: true,
        boundInRouter: true,
        activeProviderId: 'prov-host-deepseek',
      });
      const initialHosts: HostsStatusResponse = {
        serverOrigin: 'http://127.0.0.1:3000',
        mcpEndpointUrl: 'http://127.0.0.1:3000/api/mcp',
        ppStructureUrl: 'http://127.0.0.1:8080',
        runtimeEnvironment: 'local',
        builtInGeminiReady: true,
        hosts: [deepseekHost],
      };

      const staleOnlineStatus: ModelOnboardingStatus = {
        configured: true,
        allSlotsConfigured: false,
        slots: {
          multimodal_ingest: {
            slot: 'multimodal_ingest',
            providerId: null,
            providerKind: null,
            providerLabel: null,
            modelId: null,
            configured: false,
          },
          fast_extract: {
            slot: 'fast_extract',
            providerId: 'prov-host-deepseek',
            providerKind: 'openai_compatible',
            providerLabel: 'DeepSeek',
            modelId: 'deepseek-chat',
            configured: true,
          },
          deep_reasoning: {
            slot: 'deep_reasoning',
            providerId: 'prov-host-deepseek',
            providerKind: 'openai_compatible',
            providerLabel: 'DeepSeek',
            modelId: 'deepseek-chat',
            configured: true,
          },
          embedding: {
            slot: 'embedding',
            providerId: null,
            providerKind: null,
            providerLabel: null,
            modelId: null,
            configured: false,
          },
        },
        providers: [],
        codexCli: {
          installed: false,
          loggedIn: false,
          authMode: 'none',
          statusText: '',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
          loginHint: '',
        },
        envDetected: { geminiApiKey: true, openaiApiKey: false, vertexAdc: false },
        complianceNotice: {
          headline: '',
          summary: '',
          prohibitedChannelWarning: '',
          recommendedChannels: [],
        },
      };

      const newerOfflineStatus: ModelOnboardingStatus = {
        ...staleOnlineStatus,
        configured: false,
        slots: {
          ...staleOnlineStatus.slots,
          fast_extract: {
            slot: 'fast_extract',
            providerId: null,
            providerKind: null,
            providerLabel: null,
            modelId: null,
            configured: false,
          },
          deep_reasoning: {
            slot: 'deep_reasoning',
            providerId: null,
            providerKind: null,
            providerLabel: null,
            modelId: null,
            configured: false,
          },
        },
      };

      const updatedStatuses: ModelOnboardingStatus[] = [];
      let currentStatus: ModelOnboardingStatus = staleOnlineStatus;
      let isOpen = true;

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/api/models/status')) {
          modelStatusFetchCount += 1;
          const payload =
            modelStatusFetchCount === 1
              ? await slowStatusFetch1.promise
              : await slowStatusFetch2.promise;
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/api/mcp/hosts/deepseek_harness/status')) {
          return new Response(JSON.stringify({ host: deepseekHost }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify(initialHosts), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const root = createRoot(mountDiv as unknown as Element);

      const renderModal = () =>
        React.createElement(
          LocaleProvider,
          { locale: 'en', setLocale: noop },
          React.createElement(PluginConnectModal, {
            open: isOpen,
            onClose: noop,
            initialMode: 'agent',
            initialActiveHostId: 'deepseek_harness',
            initialHostsData: initialHosts,
            initialGuide: buildMockGuide(),
            modelStatus: currentStatus,
            onModelStatusUpdated: (next) => {
              updatedStatuses.push(next);
              currentStatus = next;
              root.render(renderModal());
            },
          }),
        );

      try {
        await act(async () => {
          root.render(renderModal());
        });

        const refreshBtn = mountDiv.querySelector(
          '[data-testid="refresh-host-status-btn"]',
        )!;
        assert.ok(refreshBtn);

        // Trigger background refreshModelStatusSilent #1 via Refresh Status click
        await clickEl(refreshBtn);
        assert.equal(modelStatusFetchCount, 1);

        // Newer offline status arrives via prop while silent refresh #1 is in flight
        await act(async () => {
          currentStatus = newerOfflineStatus;
          root.render(renderModal());
        });

        // Late-resolving staleOnlineStatus from refresh #1 MUST be discarded
        await act(async () => {
          slowStatusFetch1.resolve(staleOnlineStatus);
        });
        assert.equal(
          updatedStatuses.length,
          0,
          'Stale refreshModelStatusSilent must NOT overwrite newer modelStatus prop',
        );

        // Trigger refresh #2, then close & reopen modal before it resolves -> epoch/seq must discard it
        await clickEl(refreshBtn);
        assert.equal(modelStatusFetchCount, 2);
        await act(async () => {
          isOpen = false;
          root.render(renderModal());
        });
        await act(async () => {
          isOpen = true;
          root.render(renderModal());
        });
        await act(async () => {
          slowStatusFetch2.resolve(staleOnlineStatus);
        });
        assert.equal(
          updatedStatuses.length,
          0,
          'Stale refreshModelStatusSilent must NOT apply across modal close/reopen',
        );
      } finally {
        globalThis.fetch = origFetch;
        await act(async () => {
          root.unmount();
        });
      }
    });
  });
});

// --- Lightweight DOM Harness for PluginConnectModal Interactive React 19 Tests ---
class TestModalEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  target: unknown = null;
  currentTarget: unknown = null;
  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean }) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
    this.cancelable = Boolean(init?.cancelable);
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() {}
  stopImmediatePropagation() {}
}

class TestModalNode {
  nodeType: number;
  childNodes: TestModalNode[] = [];
  parentNode: TestModalNode | null = null;
  ownerDocument: TestModalDocument;
  private listeners = new Map<string, Array<{ fn: (e: TestModalEvent) => void; capture: boolean }>>();

  constructor(nodeType: number, doc: TestModalDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = doc;
  }
  get nodeName(): string {
    return '#node';
  }
  get firstChild(): TestModalNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): TestModalNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): TestModalNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): TestModalNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get isConnected(): boolean {
    let cur: TestModalNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  contains(other: TestModalNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild(child: TestModalNode): TestModalNode {
    return this.insertBefore(child, null);
  }
  insertBefore(child: TestModalNode, ref: TestModalNode | null): TestModalNode {
    if (child.nodeType === 11) {
      for (const c of [...child.childNodes]) this.insertBefore(c, ref);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!ref) this.childNodes.push(child);
    else {
      const idx = this.childNodes.indexOf(ref);
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
    }
    return child;
  }
  removeChild(child: TestModalNode): TestModalNode {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  addEventListener(type: string, fn: (e: TestModalEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: TestModalEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(type, list.filter((l) => l.fn !== fn || l.capture !== capture));
  }
  dispatchEvent(ev: TestModalEvent): boolean {
    ev.target = this;
    const chain: TestModalNode[] = [];
    let cur: TestModalNode | null = this;
    while (cur) {
      chain.push(cur);
      cur = cur.parentNode;
    }
    if (this.ownerDocument && chain[chain.length - 1] !== this.ownerDocument) chain.push(this.ownerDocument);
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      ev.currentTarget = chain[i];
      for (const l of [...(chain[i]!.listeners.get(ev.type) ?? [])]) {
        if (l.capture) l.fn.call(chain[i], ev);
      }
    }
    if (ev.bubbles) {
      for (let i = 0; i < chain.length; i += 1) {
        ev.currentTarget = chain[i];
        for (const l of [...(chain[i]!.listeners.get(ev.type) ?? [])]) {
          if (!l.capture) l.fn.call(chain[i], ev);
        }
      }
    } else {
      ev.currentTarget = this;
      for (const l of [...(this.listeners.get(ev.type) ?? [])]) {
        if (!l.capture) l.fn.call(this, ev);
      }
    }
    return !ev.defaultPrevented;
  }
}

class TestModalText extends TestModalNode {
  data: string;
  constructor(data: string, doc: TestModalDocument) {
    super(3, doc);
    this.data = String(data);
  }
  override get nodeName(): string {
    return '#text';
  }
  get nodeValue(): string {
    return this.data;
  }
  set nodeValue(v: string) {
    this.data = String(v);
  }
  get textContent(): string {
    return this.data;
  }
  set textContent(v: string) {
    this.data = String(v);
  }
}

class TestModalComment extends TestModalNode {
  data: string;
  constructor(data: string, doc: TestModalDocument) {
    super(8, doc);
    this.data = String(data);
  }
  override get nodeName(): string {
    return '#comment';
  }
}

function matchesModalSelector(el: TestModalElement, sel: string): boolean {
  let rem = sel.trim();
  let tagReq: string | null = null;
  const tagMatch = /^[a-zA-Z0-9_-]+/.exec(rem);
  if (tagMatch) {
    tagReq = tagMatch[0].toLowerCase();
    rem = rem.slice(tagMatch[0].length);
  }
  if (tagReq && el.tagName.toLowerCase() !== tagReq) return false;
  while (rem.length > 0) {
    if (rem.startsWith('#')) {
      const m = /^#([^\s\[#.]+)/.exec(rem);
      if (!m || el.getAttribute('id') !== m[1]) return false;
      rem = rem.slice(m[0].length);
    } else if (rem.startsWith('[')) {
      const m = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]/.exec(rem);
      if (!m || el.getAttribute(m[1]!) !== m[2]) return false;
      rem = rem.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

class TestModalElement extends TestModalNode {
  tagName: string;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  attrs = new Map<string, string>();
  style: Record<string, string> = {};
  disabled = false;
  inert = false;
  selected = false;
  type = '';
  name = '';
  _value = '';
  _checked = false;
  private classes = new Set<string>();
  classList = {
    add: (...tokens: string[]) => {
      for (const t of tokens) this.classes.add(t);
    },
    remove: (...tokens: string[]) => {
      for (const t of tokens) this.classes.delete(t);
    },
    toggle: (token: string, force?: boolean) => {
      const next = force !== undefined ? Boolean(force) : !this.classes.has(token);
      if (next) this.classes.add(token);
      else this.classes.delete(token);
      return next;
    },
    contains: (token: string) => this.classes.has(token),
  };

  constructor(tag: string, doc: TestModalDocument) {
    super(1, doc);
    this.tagName = tag.toUpperCase();
  }
  override get nodeName(): string {
    return this.tagName;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
    if (k === 'disabled') this.disabled = true;
    if (k === 'inert') this.inert = true;
    if (k === 'type') this.type = String(v);
    if (k === 'name') this.name = String(v);
    if (k === 'value') this._value = String(v);
    if (k === 'class') this.classes = new Set(String(v).split(/\s+/).filter(Boolean));
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
    if (k === 'disabled') this.disabled = false;
    if (k === 'inert') this.inert = false;
    if (k === 'class') this.classes.clear();
  }
  getAttribute(k: string): string | null {
    if (k === 'disabled') return this.disabled ? '' : null;
    if (k === 'inert') return this.inert ? '' : null;
    if (k === 'type' && this.type) return this.type;
    if (k === 'name' && this.name) return this.name;
    return this.attrs.get(k) ?? null;
  }
  hasAttribute(k: string): boolean {
    return this.getAttribute(k) !== null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => (c as { textContent?: string }).textContent ?? '').join('');
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v !== '' && v != null) this.appendChild(new TestModalText(String(v), this.ownerDocument));
  }
  querySelectorAll(sel: string): TestModalElement[] {
    const out: TestModalElement[] = [];
    const walk = (n: TestModalNode) => {
      for (const c of n.childNodes) {
        if (c instanceof TestModalElement) {
          if (matchesModalSelector(c, sel)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): TestModalElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  click() {
    this.dispatchEvent(new TestModalEvent('click', { bubbles: true, cancelable: true }));
  }
}

class TestModalInputElement extends TestModalElement {
  get value(): string {
    if (this.tagName === 'SELECT') {
      const selectedOpt = this.querySelectorAll('option').find((o) => o.selected);
      if (selectedOpt) {
        return selectedOpt.getAttribute('value') ?? selectedOpt._value ?? selectedOpt.textContent;
      }
    }
    return this._value;
  }
  set value(v: string) {
    this._value = String(v ?? '');
    if (this.tagName === 'SELECT') {
      for (const opt of this.querySelectorAll('option')) {
        opt.selected = (opt.getAttribute('value') ?? opt._value) === this._value;
      }
    }
  }
  get options(): TestModalElement[] {
    return this.querySelectorAll('option');
  }
  get checked(): boolean {
    return this._checked;
  }
  set checked(v: boolean) {
    this._checked = Boolean(v);
  }
}

class TestModalIFrameElement extends TestModalElement {}

class TestModalDocument extends TestModalNode {
  documentElement: TestModalElement;
  body: TestModalElement;
  head: TestModalElement;
  activeElement: unknown = null;
  defaultView: unknown = null;
  HTMLIFrameElement = TestModalIFrameElement;
  oninput = null;

  constructor() {
    super(9, null as unknown as TestModalDocument);
    this.ownerDocument = this;
    this.documentElement = new TestModalElement('html', this);
    this.head = new TestModalElement('head', this);
    this.body = new TestModalElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.childNodes.push(this.documentElement);
  }
  override get nodeName(): string {
    return '#document';
  }
  createElement(tag: string): TestModalElement {
    const lower = tag.toLowerCase();
    return lower === 'input' ||
      lower === 'textarea' ||
      lower === 'select' ||
      lower === 'option'
      ? new TestModalInputElement(tag, this)
      : new TestModalElement(tag, this);
  }
  createElementNS(_ns: string, tag: string): TestModalElement {
    return new TestModalElement(tag, this);
  }
  createTextNode(t: string): TestModalText {
    return new TestModalText(t, this);
  }
  createComment(t: string): TestModalComment {
    return new TestModalComment(t, this);
  }
  createDocumentFragment(): TestModalNode {
    return new TestModalNode(11, this);
  }
}

function makeDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withModalDomEnvironment(
  fn: (ctx: {
    container: TestModalElement;
    typeInput: (input: TestModalInputElement, val: string) => Promise<void>;
    selectOption: (selectEl: TestModalInputElement, val: string) => Promise<void>;
    clickEl: (el: TestModalElement) => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  const prev = new Map<string, unknown>();
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLIFrameElement',
    'HTMLSelectElement',
    'HTMLTextAreaElement',
    'Node',
    'Element',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ];
  for (const k of keys) {
    prev.set(k, Object.prototype.hasOwnProperty.call(g, k) ? g[k] : undefined);
  }

  const doc = new TestModalDocument();
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { userAgent: 'node-test' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    HTMLElement: TestModalElement,
    HTMLInputElement: TestModalInputElement,
    HTMLIFrameElement: TestModalIFrameElement,
    HTMLSelectElement: TestModalInputElement,
    HTMLTextAreaElement: TestModalInputElement,
    Node: TestModalNode,
    Element: TestModalElement,
    Event: TestModalEvent,
  };
  doc.defaultView = win;
  Object.assign(g, {
    window: win,
    document: doc,
    HTMLElement: TestModalElement,
    HTMLInputElement: TestModalInputElement,
    HTMLIFrameElement: TestModalIFrameElement,
    HTMLSelectElement: TestModalInputElement,
    HTMLTextAreaElement: TestModalInputElement,
    Node: TestModalNode,
    Element: TestModalElement,
    Event: TestModalEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = doc.createElement('div');
  doc.body.appendChild(container);

  const findForm = (el: TestModalNode | null): TestModalElement | null => {
    let cur = el?.parentNode ?? null;
    while (cur) {
      if (cur instanceof TestModalElement && cur.tagName === 'FORM') return cur;
      cur = cur.parentNode;
    }
    return null;
  };

  const typeInput = async (input: TestModalInputElement, val: string) => {
    const setter = Object.getOwnPropertyDescriptor(TestModalInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, val);
      input.dispatchEvent(new TestModalEvent('input', { bubbles: true }));
    });
  };

  const selectOption = async (selectEl: TestModalInputElement, val: string) => {
    const setter = Object.getOwnPropertyDescriptor(TestModalInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(selectEl, val);
      selectEl.dispatchEvent(new TestModalEvent('change', { bubbles: true }));
    });
  };

  const clickEl = async (el: TestModalElement) => {
    assert.equal(el.disabled, false, 'Clicked control must not be disabled');
    await act(async () => {
      if (el instanceof TestModalInputElement && el.type === 'checkbox') {
        const setter = Object.getOwnPropertyDescriptor(TestModalInputElement.prototype, 'checked')!.set!;
        const prevChecked = el.checked;
        setter.call(el, !prevChecked);
        const ev = new TestModalEvent('click', { bubbles: true, cancelable: true });
        const notPrevented = el.dispatchEvent(ev);
        if (!notPrevented) {
          setter.call(el, prevChecked);
        }
        return;
      }
      const ev = new TestModalEvent('click', { bubbles: true, cancelable: true });
      const notPrevented = el.dispatchEvent(ev);
      if (notPrevented && el.tagName === 'BUTTON' && el.getAttribute('type') === 'submit') {
        const form = findForm(el);
        form?.dispatchEvent(new TestModalEvent('submit', { bubbles: true, cancelable: true }));
      }
    });
  };

  try {
    await fn({ container, typeInput, selectOption, clickEl });
  } finally {
    for (const k of keys) {
      const orig = prev.get(k);
      if (orig === undefined) delete g[k];
      else g[k] = orig;
    }
  }
}
