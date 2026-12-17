import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  HostAgentLiveState,
  HostsStatusResponse,
  PluginInstallGuide,
} from '../../../server/mcp/hostConfigs';
import { getMcpInstallGuide, setApiBaseUrl } from '../../api/client';
import type { ModelOnboardingStatus } from '../../domain/apiTypes';
import { LocaleProvider } from '../../domain/i18n';
import {
  PluginConnectModal,
  buildDirectApiSlotPreview,
  buildHostBusyState,
  clearHostBusyIfMatching,
  copyTextToClipboard,
  formatBuiltinBoundTaskSummary,
  isBuiltInGeminiAvailable,
  isHostBusy,
  isHostMcpOnly,
  localizeHostForUi,
  resolveCopyInstallPrompt,
  resolveDirectApiMultimodalCapable,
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
});
