import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  clearModelProviderCredential,
  deleteModelProvider,
  getModelStatus,
  getProvidersStatus,
  resetModelConfig,
  setApiBaseUrl,
} from '../../api/client';
import type {
  DeleteProviderResponse,
  ModelOnboardingStatus,
  ResetModelsResponse,
} from '../../domain/apiTypes';
import { LocaleProvider } from '../../domain/i18n';
import {
  SidekickModelSetupCard,
  buildInitialSlotDrafts,
  buildSaveProviderPayload,
  buildTestProviderPayload,
  buildUpdateBindingsPayload,
  computeProviderAffectedSlots,
  findMatchingSavedProvider,
  formatThreeStageTestDiagnostics,
  isVirtualProviderId,
  normalizeProviderOrigin,
  resolveAuthModeForRequest,
  validateVertexCredentialsJson,
} from '../SidekickModelSetupCard';

const noop = () => {};

function buildBaseStatus(
  overrides?: Partial<ModelOnboardingStatus>,
): ModelOnboardingStatus {
  return {
    configured: true,
    allSlotsConfigured: false,
    activeCliHarnessId: null,
    slots: {
      multimodal_ingest: {
        slot: 'multimodal_ingest',
        providerId: null,
        providerKind: null,
        providerLabel: null,
        modelId: null,
        configured: false,
        bindingMode: 'auto',
      },
      fast_extract: {
        slot: 'fast_extract',
        providerId: 'prov-local-8000',
        providerKind: 'pi_cli',
        providerLabel: 'Local Deploy',
        modelId: 'qwen-local',
        configured: true,
        bindingMode: 'explicit',
      },
      deep_reasoning: {
        slot: 'deep_reasoning',
        providerId: 'prov-oai-main',
        providerKind: 'openai_compatible',
        providerLabel: 'OpenAI Deep',
        modelId: 'gpt-4o',
        configured: true,
        bindingMode: 'explicit',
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
    activeConversationEngine: {
      configured: true,
      sourceSlot: 'deep_reasoning',
      providerId: 'prov-oai-main',
      providerKind: 'openai_compatible',
      serviceLabel: 'OpenAI Deep',
      modelId: 'gpt-4o',
      lastVerifiedAt: '2026-12-16T10:30:00.000Z',
      lastTestOk: true,
    },
    embeddingStatus: {
      mode: 'builtin_keyword_hash',
      providerId: 'local:deterministic',
      providerLabel: 'Offline Keyword Similarity',
      modelId: 'builtin-keyword-similarity',
      spaceId: 'deterministic-hash-768',
      dimensions: 768,
      fallbackReason: 'No external embedding provider bound',
    },
    providers: [
      {
        id: 'prov-local-8000',
        kind: 'pi_cli',
        label: 'Local Deploy',
        baseUrl: 'http://127.0.0.1:8000/v1',
        credentialOrigin: 'http://127.0.0.1:8000',
        defaultModel: 'qwen-local',
        timeoutSec: 60,
        hasApiKey: true,
        maskedApiKey: '••••a1b2',
        extraConfig: { timeoutSec: 60 },
        enabled: true,
        eligibleSlots: ['fast_extract', 'deep_reasoning'],
        lastTestedAt: '2026-12-16T10:00:00.000Z',
        lastTestOk: true,
      },
      {
        id: 'prov-oai-main',
        kind: 'openai_compatible',
        label: 'OpenAI Deep',
        baseUrl: 'https://api.example-a.test/v1',
        credentialOrigin: 'https://api.example-a.test',
        defaultModel: 'gpt-4o',
        hasApiKey: true,
        maskedApiKey: '••••c3d4',
        extraConfig: {},
        enabled: true,
        eligibleSlots: ['multimodal_ingest', 'fast_extract', 'deep_reasoning', 'embedding'],
        lastTestedAt: '2026-12-16T10:30:00.000Z',
        lastTestOk: true,
      },
    ],
    codexCli: {
      installed: false,
      loggedIn: false,
      authMode: 'none',
      statusText: 'Not installed',
      eligibleSlots: ['fast_extract', 'deep_reasoning'],
      loginHint: 'Run codex login',
    },
    envDetected: {
      geminiApiKey: false,
      openaiApiKey: false,
      vertexAdc: false,
    },
    complianceNotice: {
      headline: 'Google Official Endpoint Notes',
      summary: 'Use official endpoints',
      prohibitedChannelWarning: 'Consumer agy OAuth wrapping violates Clause 6.',
      recommendedChannels: [
        'Google AI Studio API Key',
        'Vertex AI ADC',
        'Google Cloud Credits',
      ],
    },
    ...overrides,
  };
}

async function withMockServer(
  handler: http.RequestListener,
  fn: () => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    res.setHeader('Connection', 'close');
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  setApiBaseUrl(`http://127.0.0.1:${addr.port}`);
  try {
    await fn();
  } finally {
    setApiBaseUrl('');
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

after(() => {
  setApiBaseUrl('');
});

describe('Wave 2 AI Settings — Client API, Origin Isolation, Builtin Auto & Validation', () => {
  it('1. client.ts Wave 2 methods hit exact endpoints, methods, query params, and payloads', async () => {
    const requests: Array<{ method?: string; url?: string; body?: string }> = [];
    const baseStatus = buildBaseStatus();

    await withMockServer(
      (req, res) => {
        let raw = '';
        req.on('data', (chunk) => {
          raw += String(chunk);
        });
        req.on('end', () => {
          requests.push({ method: req.method, url: req.url, body: raw });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (req.url === '/api/models/providers/prov-local-8000' && req.method === 'DELETE') {
            const payload: DeleteProviderResponse = {
              ...baseStatus,
              deletedProviderId: 'prov-local-8000',
              affectedSlots: ['fast_extract'],
            };
            res.end(JSON.stringify(payload));
            return;
          }
          if (req.url === '/api/models/reset' && req.method === 'POST') {
            const parsed = JSON.parse(raw) as { mode: 'routing_only' | 'full_local_reset' };
            const payload: ResetModelsResponse = {
              ...baseStatus,
              resetMode: parsed.mode,
              clearedSlots: ['fast_extract', 'deep_reasoning'],
              clearedProviderIds: parsed.mode === 'full_local_reset' ? ['prov-local-8000'] : [],
            };
            res.end(JSON.stringify(payload));
            return;
          }
          res.end(JSON.stringify(baseStatus));
        });
      },
      async () => {
        const afterClear = await clearModelProviderCredential('prov-local-8000');
        assert.equal(afterClear.configured, true);

        const afterDelete = await deleteModelProvider('prov-local-8000');
        assert.equal(afterDelete.deletedProviderId, 'prov-local-8000');
        assert.deepEqual(afterDelete.affectedSlots, ['fast_extract']);

        const afterReset = await resetModelConfig({ mode: 'routing_only' });
        assert.equal(afterReset.resetMode, 'routing_only');
        assert.deepEqual(afterReset.clearedSlots, ['fast_extract', 'deep_reasoning']);

        await getModelStatus();
        await getModelStatus({ refresh: true });
        await getProvidersStatus({ refresh: true });
      },
    );

    assert.deepEqual(
      requests.map((r) => `${r.method} ${r.url}`),
      [
        'DELETE /api/models/providers/prov-local-8000/credential',
        'DELETE /api/models/providers/prov-local-8000',
        'POST /api/models/reset',
        'GET /api/models/status',
        'GET /api/models/status?refresh=1',
        'GET /api/providers/status?refresh=1',
      ],
    );
    assert.deepEqual(JSON.parse(requests[2]!.body!), { mode: 'routing_only' });
  });

  it('2. B02/B03/B04/B19: isolates credentials by normalized origin and matches providers strictly by (kind, origin)', () => {
    assert.equal(
      normalizeProviderOrigin('http://127.0.0.1:8000/v1/chat/completions'),
      'http://127.0.0.1:8000',
    );
    assert.equal(normalizeProviderOrigin('not-a-url'), null);

    const status = buildBaseStatus();
    const localProv = status.providers[0]!;
    const oaiProv = status.providers[1]!;

    // Same origin + empty draft key -> authMode 'saved', keeps providerId, omits apiKey
    assert.equal(
      resolveAuthModeForRequest({
        kind: 'pi_cli',
        draftApiKey: '',
        baseUrl: 'http://127.0.0.1:8000/v1',
        savedProvider: localProv,
      }),
      'saved',
    );
    const sameOriginTest = buildTestProviderPayload({
      kind: 'pi_cli',
      baseUrl: 'http://127.0.0.1:8000/v1',
      draftApiKey: '',
      modelId: 'qwen-local',
      savedProvider: localProv,
    });
    assert.equal(sameOriginTest.authMode, 'saved');
    assert.equal(sameOriginTest.providerId, 'prov-local-8000');
    assert.equal('apiKey' in sameOriginTest, false);

    // Different origin + empty draft key -> authMode 'anonymous', apiKey '', NO stale providerId!
    const diffOriginTest = buildTestProviderPayload({
      kind: 'pi_cli',
      baseUrl: 'http://127.0.0.1:18012/v1',
      draftApiKey: '',
      modelId: 'qwen-local',
      savedProvider: localProv,
    });
    assert.equal(diffOriginTest.authMode, 'anonymous');
    assert.equal(diffOriginTest.apiKey, '');
    assert.equal(diffOriginTest.providerId, undefined);

    // Different origin save without new key -> clears inherited key (apiKey: null, authMode: 'anonymous')
    const diffOriginSave = buildSaveProviderPayload({
      kind: 'pi_cli',
      label: 'Local Deploy',
      baseUrl: 'http://127.0.0.1:18012/v1',
      draftApiKey: '',
      defaultModel: 'qwen-local',
      savedProvider: localProv,
    });
    assert.equal(diffOriginSave.authMode, 'anonymous');
    assert.equal(diffOriginSave.apiKey, null);

    // New key entered -> authMode 'replace' with exact trimmed token
    const replaceTest = buildTestProviderPayload({
      kind: 'openai_compatible',
      baseUrl: 'https://api.example-b.test/v1',
      draftApiKey: '  test-fixture-token-b  ',
      modelId: 'gpt-4o',
      savedProvider: oaiProv,
    });
    assert.equal(replaceTest.authMode, 'replace');
    assert.equal(replaceTest.apiKey, 'test-fixture-token-b');

    // OpenAI-compatible dedup lookup strictly scopes to matching origin
    assert.equal(
      findMatchingSavedProvider(status.providers, 'openai_compatible', 'https://api.example-a.test/v2')?.id,
      'prov-oai-main',
    );
    assert.equal(
      findMatchingSavedProvider(status.providers, 'openai_compatible', 'https://api.example-b.test/v1'),
      null,
    );
  });

  it('3. B01/B18/B19: maps virtual fallback IDs to mode=auto, sends non-400 auto payload for embedding, and computes affected tasks', () => {
    assert.equal(isVirtualProviderId('local:deterministic'), true);
    assert.equal(isVirtualProviderId('env:gemini'), true);
    assert.equal(isVirtualProviderId('cli:codex'), true);
    assert.equal(isVirtualProviderId('builtin:hash'), true);
    assert.equal(isVirtualProviderId('prov-oai-main'), false);

    const status = buildBaseStatus({
      slots: {
        ...buildBaseStatus().slots,
        multimodal_ingest: {
          slot: 'multimodal_ingest',
          providerId: 'env:gemini',
          providerKind: 'gemini_api',
          providerLabel: 'Env Gemini',
          modelId: 'gemini-3.1-flash-lite',
          configured: true,
          bindingMode: 'auto',
          isVirtualFallback: true,
        },
      },
    });

    const drafts = buildInitialSlotDrafts(status);
    assert.equal(drafts.embedding.mode, 'auto');
    assert.equal(drafts.embedding.providerId, '__auto__');
    assert.equal(drafts.multimodal_ingest.mode, 'auto');
    assert.equal(drafts.multimodal_ingest.providerId, '');
    assert.equal(drafts.deep_reasoning.mode, 'explicit');
    assert.equal(drafts.deep_reasoning.providerId, 'prov-oai-main');

    const payload = buildUpdateBindingsPayload({
      ...drafts,
      fast_extract: { mode: 'disabled', providerId: '__disabled__', modelId: '' },
    });
    const embBinding = payload.bindings.find((b) => b.slot === 'embedding')!;
    assert.deepEqual(embBinding, {
      slot: 'embedding',
      mode: 'auto',
      providerId: null,
      modelId: null,
    });
    const fastBinding = payload.bindings.find((b) => b.slot === 'fast_extract')!;
    assert.deepEqual(fastBinding, {
      slot: 'fast_extract',
      mode: 'disabled',
      providerId: null,
      modelId: null,
    });

    assert.deepEqual(computeProviderAffectedSlots(status, 'prov-oai-main'), ['deep_reasoning']);
    assert.deepEqual(computeProviderAffectedSlots(status, 'prov-local-8000'), ['fast_extract']);
  });

  it('4. B09/B05: validates Vertex service account JSON cleanly and extracts 3-stage diagnostics', () => {
    assert.equal(validateVertexCredentialsJson('').valid, true);
    assert.equal(validateVertexCredentialsJson('{invalid json').valid, false);
    assert.equal(validateVertexCredentialsJson('[]').valid, false);
    assert.equal(
      validateVertexCredentialsJson(JSON.stringify({ type: 'service_account', client_email: 'a@b.iam' })).valid,
      false,
    );
    assert.equal(
      validateVertexCredentialsJson(
        JSON.stringify({
          type: 'service_account',
          client_email: 'worker@example.iam.gserviceaccount.com',
          private_key: 'dummy-fixture-credential-body',
        }),
      ).valid,
      true,
    );
    assert.equal(
      validateVertexCredentialsJson(
        JSON.stringify({
          type: 'authorized_user',
          client_id: 'client-1',
          refresh_token: 'fixture-refresh-token',
        }),
      ).valid,
      true,
    );
    assert.equal(
      validateVertexCredentialsJson(
        JSON.stringify({
          type: 'external_account',
          audience: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/k',
        }),
      ).valid,
      true,
    );

    const stages = formatThreeStageTestDiagnostics({
      ok: false,
      latencyMs: 32,
      serviceReachable: true,
      modelInCatalog: false,
      inferenceVerified: false,
      errorKind: 'model_not_found',
      message: 'Model missing',
    });
    assert.equal(stages.reachable, true);
    assert.equal(stages.inCatalog, false);
    assert.equal(stages.verified, false);
    assert.equal(stages.hasAnyStageInfo, true);
  });

  it('5. B13/B15/B16/B24/B26/B28/B30: renders truthful bilingual IA, hides raw slot jargon, surfaces CLI errors/downgrades & keeps guardrails', () => {
    const richStatus = buildBaseStatus({
      cliHarnesses: [
        {
          id: 'codex',
          providerKind: 'codex_cli',
          displayName: 'Codex',
          binaryName: 'codex',
          binaryPath: '/usr/local/bin/codex',
          installed: true,
          loggedIn: true,
          ready: false,
          authMode: 'chatgpt',
          statusText: 'Probe error',
          loginHint: 'codex login',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
          probeError: 'Codex ping failed with exit 1',
          requestedModel: 'gpt-5-codex',
          effectiveModel: 'gpt-5-mini',
          downgradeReason: 'Fallback to available model',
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
          statusText: 'Not installed',
          loginHint: 'agy acp --login',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
        },
        {
          id: 'pi',
          providerKind: 'pi_cli',
          displayName: 'Local Deploy',
          binaryName: '',
          binaryPath: null,
          installed: true,
          loggedIn: true,
          ready: true,
          authMode: 'none',
          statusText: 'Online',
          loginHint: 'http://127.0.0.1:8000/v1',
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
          statusText: 'Not installed',
          loginHint: 'claude auth login',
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
          statusText: 'Not installed',
          loginHint: '~/.dsh',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
        },
      ],
      localDeploy: {
        serviceName: 'Kapitsa',
        baseUrl: 'http://127.0.0.1:8000/v1',
        autoDetectedBaseUrl: null,
        isCustomBaseUrl: false,
        defaultModel: 'qwen-local',
        autoDetectedModel: null,
        availableModels: ['qwen-local'],
        timeoutSec: 60,
        hasApiKey: true,
        maskedApiKey: '••••a1b2',
        reachable: true,
        healthy: true,
        probeKind: 'openai_models',
        configSource: 'kapitsa_default',
        statusText: 'Online',
      },
    });

    for (const locale of ['zh', 'en'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(
          LocaleProvider,
          { locale, setLocale: noop },
          React.createElement(SidekickModelSetupCard, {
            modelStatus: richStatus,
            onOpenPluginConnect: noop,
          }),
        ),
      );

      // Concise 1-line subtitle + 3 IA sections
      assert.match(html, /data-testid="setup-card-concise-subtitle"/);
      assert.match(html, /data-testid="active-conversation-engine-section"/);
      assert.match(html, /data-testid="advanced-model-routing-disclosure"/);
      assert.match(html, /data-testid="external-apps-mcp-section"/);
      assert.ok(
        html.includes(
          locale === 'en'
            ? 'Choose your conversation model, and optionally assign other services for documents and retrieval.'
            : '选择对话模型，按需为文档和检索指定其他服务。',
        ),
      );

      // Section 1 prioritizes deep_reasoning (OpenAI Deep · gpt-4o) + Auto Offline Keyword Similarity
      assert.match(html, /OpenAI Deep/);
      assert.match(html, /gpt-4o/);
      assert.ok(
        html.includes(
          locale === 'en'
            ? 'Auto · Offline Keyword Similarity'
            : '自动 · 离线关键词相似度',
        ),
      );

      // B04 Clear key button present for saved Local Deploy key
      assert.match(html, /data-testid="local-deploy-clear-key-btn"/);
      // B19 Saved providers list with delete controls
      assert.match(html, /data-testid="delete-provider-btn-prov-oai-main"/);
      // B26 Hidden env Gemini banner when envDetected.geminiApiKey === false
      assert.equal(html.includes('data-testid="env-gemini-detected-banner"'), false);

      // B24 CLI error surfaced + requestedModel -> effectiveModel downgrade shown
      assert.match(html, /Codex ping failed with exit 1/);
      assert.match(html, /gpt-5-codex -&gt; .*gpt-5-mini/);
      assert.match(html, /Fallback to available model/);

      // Visible text must not expose raw snake_case slot names, local:deterministic, deterministic-hash-768, or slot/槽位 jargon
      const visibleText = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
      assert.equal(/\b(?:multimodal_ingest|fast_extract|deep_reasoning)\b/.test(visibleText), false);
      assert.equal(/local:deterministic|deterministic-hash-768/.test(visibleText), false);
      assert.equal(/\bslots?\b/i.test(visibleText), false);
      assert.equal(/槽位/.test(visibleText), false);
      assert.equal(html.includes('font-mono'), false);
    }

    // Source-level guardrail check on SidekickModelSetupCard.tsx
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/components/SidekickModelSetupCard.tsx'),
      'utf8',
    );
    assert.doesNotMatch(src, /<(?:button|input)\b[^>]{0,400}\brounded-full\b/);
    assert.doesNotMatch(src, /\b(?:indigo|violet|purple)-\d{2,3}\b/);
    assert.doesNotMatch(src, /\bfont-mono\b/);
  });

  it('6. PR #8 contrast & visual tokens: enforces semantic status text, disabled tokens, input placeholders, zero purple, and zero backdrop-filter', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'src/components/SidekickModelSetupCard.tsx'),
      'utf8',
    );

    assert.equal(/<<<<<<<|=======|>>>>>>>/.test(src), false);
    assert.doesNotMatch(src, /text-\[var\(--(?:success|danger|tension)\)\]/);
    assert.doesNotMatch(src, /disabled:opacity-(?!100\b)\d+/);
    assert.doesNotMatch(src, /\bopacity-(?!100\b)\d+/);
    assert.doesNotMatch(src, /backdrop-(?:filter|blur)/i);
    assert.doesNotMatch(src, /#1a4be0/i);
    assert.doesNotMatch(src, /\b(?:indigo|violet|purple)-\d{2,3}\b/);

    for (const match of src.matchAll(/<(?:input|textarea)\b[\s\S]*?\/>/g)) {
      const tag = match[0];
      if (tag.includes('type="checkbox"')) continue;
      assert.match(tag, /placeholder:text-\[var\(--ink-placeholder\)\]/);
      assert.match(tag, /placeholder:opacity-100/);
    }

    const richStatus = buildBaseStatus({
      activeCliHarnessId: 'codex',
      cliHarnesses: [
        {
          id: 'codex',
          providerKind: 'codex_cli',
          displayName: 'Codex',
          binaryName: 'codex',
          binaryPath: '/usr/local/bin/codex',
          installed: true,
          loggedIn: true,
          ready: false,
          authMode: 'chatgpt',
          statusText: 'Probe error',
          loginHint: 'codex login',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
          probeError: 'Probe failed',
          requestedModel: 'gpt-5-codex',
          effectiveModel: 'gpt-5-mini',
        },
      ],
    });
    const html = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(SidekickModelSetupCard, {
          modelStatus: richStatus,
          requiredSlot: 'deep_reasoning',
          onOpenPluginConnect: noop,
        }),
      ),
    );
    assert.match(html, /text-\[var\(--tension-text\)\]/);
    assert.match(html, /text-\[var\(--danger-text\)\]/);
    assert.match(html, /disabled:bg-\[var\(--disabled-bg\)\]/);
    assert.match(html, /disabled:text-\[var\(--disabled-ink\)\]/);
    assert.match(html, /placeholder:text-\[var\(--ink-placeholder\)\]/);
    assert.doesNotMatch(html, /backdrop-(?:filter|blur)/i);
  });
});
