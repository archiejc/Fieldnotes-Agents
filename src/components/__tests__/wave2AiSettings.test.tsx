import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import React, { act } from 'react';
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
  TestProviderRequest,
  TestProviderResponse,
  UpsertProviderRequest,
} from '../../domain/apiTypes';
import { LocaleProvider } from '../../domain/i18n';
import {
  SidekickModelSetupCard,
  buildInitialSlotDrafts,
  buildModelTestSnapshotKey,
  buildSaveProviderPayload,
  buildTestProviderPayload,
  buildUpdateBindingsPayload,
  computeProviderAffectedSlots,
  evaluateProviderVerificationGate,
  findMatchingSavedProvider,
  formatLocalDeployTestDiagnostic,
  formatThreeStageTestDiagnostics,
  isStaleRefreshedStatusResponse,
  isVirtualProviderId,
  normalizeProviderOrigin,
  providerStatusVersionOf,
  resolveActiveBoundProviderId,
  resolveAuthModeForRequest,
  shouldApplyAsyncTestResponse,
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

  it('7. F08 & F03 pure helpers: guards async test responses, model_mismatch diagnostics, and verification gates', () => {
    const snapAlpha = buildModelTestSnapshotKey({
      profileId: 'prov-1',
      kind: 'pi_cli',
      baseUrl: 'http://127.0.0.1:8000/v1',
      modelId: 'alpha',
      authMode: 'anonymous',
      apiKeyDraft: '',
      headers: { 'X-B': '2', 'X-A': '1' },
      timeoutSec: '60',
    });
    const snapAlphaReorderedHeaders = buildModelTestSnapshotKey({
      profileId: 'prov-1',
      kind: 'pi_cli',
      baseUrl: 'http://127.0.0.1:8000/v1',
      modelId: 'alpha',
      authMode: 'anonymous',
      apiKeyDraft: '',
      headers: { 'X-A': '1', 'X-B': '2' },
      timeoutSec: '60',
    });
    const snapBeta = buildModelTestSnapshotKey({
      profileId: 'prov-1',
      kind: 'pi_cli',
      baseUrl: 'http://127.0.0.1:8000/v1',
      modelId: 'beta',
      authMode: 'anonymous',
      apiKeyDraft: '',
      headers: { 'X-A': '1', 'X-B': '2' },
      timeoutSec: '60',
    });
    assert.equal(snapAlpha, snapAlphaReorderedHeaders);
    assert.notEqual(snapAlpha, snapBeta);

    assert.equal(
      shouldApplyAsyncTestResponse({
        requestId: 3,
        latestRequestId: 3,
        requestSnapshotKey: snapAlpha,
        currentSnapshotKey: snapAlpha,
      }),
      true,
    );
    assert.equal(
      shouldApplyAsyncTestResponse({
        requestId: 2,
        latestRequestId: 3,
        requestSnapshotKey: snapAlpha,
        currentSnapshotKey: snapAlpha,
      }),
      false,
    );
    assert.equal(
      shouldApplyAsyncTestResponse({
        requestId: 3,
        latestRequestId: 3,
        requestSnapshotKey: snapAlpha,
        currentSnapshotKey: snapBeta,
      }),
      false,
    );

    const mismatchEn = formatLocalDeployTestDiagnostic(
      {
        ok: false,
        latencyMs: 12,
        errorKind: 'model_mismatch',
        modelMismatch: true,
        requestedModel: 'alpha',
        effectiveModel: 'beta',
        message: '',
      },
      true,
    );
    assert.equal(mismatchEn.errorKind, 'model_mismatch');
    assert.match(mismatchEn.title, /Model Mismatch/i);
    assert.match(mismatchEn.detail, /alpha.*beta/);

    const mismatchZh = formatLocalDeployTestDiagnostic(
      {
        ok: true,
        latencyMs: 12,
        modelMismatch: true,
        requestedModel: 'alpha',
        effectiveModel: 'beta',
        message: '',
      },
      false,
    );
    assert.equal(mismatchZh.errorKind, 'model_mismatch');
    assert.match(mismatchZh.title, /模型不匹配/);

    // Gate rejects modelMismatch even if ok=true
    assert.equal(
      evaluateProviderVerificationGate({
        kind: 'openai_compatible',
        currentSnapshotKey: snapAlpha,
        testResult: {
          snapshotKey: snapAlpha,
          res: { ok: true, latencyMs: 5, modelMismatch: true, message: 'mismatch' },
        },
        savedProfile: null,
        baseUrl: 'https://api.example.test/v1',
        modelId: 'alpha',
      }),
      false,
    );

    // Gate NEVER allows Vertex ADC without ADC and without credentials JSON
    assert.equal(
      evaluateProviderVerificationGate({
        kind: 'vertex_adc',
        currentSnapshotKey: 'k-vertex',
        testResult: {
          snapshotKey: 'k-vertex',
          res: { ok: true, latencyMs: 5, message: 'ok' },
        },
        savedProfile: {
          id: 'prov-vertex',
          kind: 'vertex_adc',
          label: 'Vertex',
          baseUrl: null,
          defaultModel: 'gemini-3.1-flash-lite',
          hasApiKey: false,
          maskedApiKey: null,
          extraConfig: { project: 'gcp-1', location: 'us-central1' },
          enabled: true,
          eligibleSlots: ['deep_reasoning'],
          lastTestedAt: '2026-12-17T00:00:00.000Z',
          lastTestOk: true,
        },
        modelId: 'gemini-3.1-flash-lite',
        vertexProject: 'gcp-1',
        vertexLocation: 'us-central1',
        vertexCredentialsJson: '',
        envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
      }),
      false,
    );
  });

  it('8. F10 & F04 SSR: prioritizes active bound account in findMatchingSavedProvider, renders openai-profile-selector, and shows draft isolation notice', () => {
    const multiStatus = buildBaseStatus({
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
          providerId: 'acct-2',
          providerKind: 'openai_compatible',
          providerLabel: 'Account Two',
          modelId: 'gpt-4o-two',
          configured: true,
        },
        deep_reasoning: {
          slot: 'deep_reasoning',
          providerId: 'acct-2',
          providerKind: 'openai_compatible',
          providerLabel: 'Account Two',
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
          bindingMode: 'auto',
        },
      },
      providers: [
        {
          id: 'acct-1',
          kind: 'openai_compatible',
          label: 'Account One',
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
          label: 'Account Two',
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
            label: 'Account Two',
            baseUrl: 'https://api.draft.test/v1',
            defaultModel: 'draft-bad-model',
            hasApiKey: true,
            maskedApiKey: 'sk-...9999',
            hasCredentialsJson: false,
            lastTestError: 'HTTP 401 Unauthorized',
            savedAt: '2026-12-17T01:00:00.000Z',
          },
        },
      ],
    });

    const activeId = resolveActiveBoundProviderId(multiStatus, 'openai_compatible');
    assert.equal(activeId, 'acct-2');
    assert.equal(
      findMatchingSavedProvider(
        multiStatus.providers,
        'openai_compatible',
        'https://api.example-shared.test/v1',
        activeId,
      )?.id,
      'acct-2',
    );

    const html = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(SidekickModelSetupCard, {
          modelStatus: multiStatus,
          defaultChannel: 'openai_compatible',
        }),
      ),
    );
    assert.match(html, /data-testid="openai-profile-selector"/);
    assert.match(html, /<option value="acct-2" selected="">Account Two/);
    assert.match(html, /<option value="__new__">\+ New Profile<\/option>/);
    assert.match(html, /data-testid="unverified-draft-notice"/);
    assert.match(html, /https:\/\/api\.draft\.test\/v1/);
    assert.match(html, /Account Two · gpt-4o-two/);
    assert.match(html, /Has unverified draft/);
    // Unverified local-deploy & google buttons are disabled and expose Save as Unverified Draft
    assert.match(html, /data-testid="local-deploy-save-draft-btn"/);
    assert.match(html, /data-testid="save-google-draft-btn"/);
  });

  it('9. F08 + F03 + F04 interactive DOM: discards stale async Local Deploy test response after model edit, gates Save & Enable, and saves isolated draft', async () => {
    await withSetupDomEnvironment(async ({ container, typeInput, clickEl }) => {
      const testDeferred = makeDeferred<TestProviderResponse>();
      const testCalls: TestProviderRequest[] = [];
      const upsertCalls: UpsertProviderRequest[] = [];

      let currentStatus = buildBaseStatus({
        configured: true,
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
            providerId: 'prov-active-oai',
            providerKind: 'openai_compatible',
            providerLabel: 'Active Engine',
            modelId: 'gpt-4o',
            configured: true,
          },
          deep_reasoning: {
            slot: 'deep_reasoning',
            providerId: 'prov-active-oai',
            providerKind: 'openai_compatible',
            providerLabel: 'Active Engine',
            modelId: 'gpt-4o',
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
      });

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const root = createRoot(mountDiv as unknown as Element);

      const renderCard = () =>
        React.createElement(
          LocaleProvider,
          { locale: 'en', setLocale: noop },
          React.createElement(SidekickModelSetupCard, {
            modelStatus: currentStatus,
            onStatusUpdated: (next) => {
              currentStatus = next;
              root.render(renderCard());
            },
            onTestProvider: async (req) => {
              testCalls.push(req);
              if (req.modelId === 'alpha') {
                return testDeferred.promise;
              }
              return {
                ok: true,
                latencyMs: 18,
                serviceReachable: true,
                modelInCatalog: true,
                inferenceVerified: true,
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
          root.render(renderCard());
        });

        const localModelInput = mountDiv.querySelector(
          '[data-testid="local-deploy-model-input"]',
        ) as TestDomInputElement;
        const localTestBtn = mountDiv.querySelector(
          '[data-testid="engine-test-connection-btn"]',
        )!;
        const localSaveBtn = mountDiv.querySelector(
          '[data-testid="local-deploy-save-btn"]',
        )!;
        const localDraftBtn = mountDiv.querySelector(
          '[data-testid="local-deploy-save-draft-btn"]',
        )!;
        assert.ok(localModelInput);
        assert.ok(localTestBtn);
        assert.ok(localSaveBtn);
        assert.ok(localDraftBtn);
        assert.equal(localSaveBtn.disabled, true, 'Save & Enable must start disabled when unverified');

        // Start async test for model="alpha"
        await typeInput(localModelInput, 'alpha');
        await clickEl(localTestBtn);
        assert.equal(testCalls.length, 1);
        assert.equal(testCalls[0]!.modelId, 'alpha');

        // Edit model="beta" while "alpha" request is still in flight
        await typeInput(localModelInput, 'beta');

        // Resolve stale "alpha" test response -> MUST be discarded completely
        await act(async () => {
          testDeferred.resolve({
            ok: true,
            latencyMs: 11,
            serviceReachable: true,
            modelInCatalog: true,
            inferenceVerified: true,
            message: 'Connected alpha',
          });
        });

        assert.equal(
          mountDiv.querySelector('[data-testid="local-deploy-test-result"]'),
          null,
          'Stale alpha test badge MUST NOT appear under beta',
        );
        assert.equal(
          localSaveBtn.disabled,
          true,
          'Save & Enable MUST remain disabled after discarding stale response',
        );

        // Save unverified draft explicitly while beta is unverified
        await clickEl(localDraftBtn);
        assert.equal(upsertCalls.length, 1);
        assert.equal(upsertCalls[0]!.saveAsDraft, true);
        assert.equal(upsertCalls[0]!.enabled, false);
        assert.equal(upsertCalls[0]!.bindSlots, undefined);
        const draftNotice = mountDiv.querySelector(
          '[data-testid="unverified-draft-notice"]',
        );
        assert.ok(draftNotice, 'Draft notice must render after saving draft');
        assert.match(draftNotice.textContent, /OpenAI Deep · gpt-4o/);

        // Now test beta -> passes & unlocks Save & Enable
        await clickEl(localTestBtn);
        const betaBadge = mountDiv.querySelector(
          '[data-testid="local-deploy-test-result"]',
        );
        assert.ok(betaBadge);
        assert.match(betaBadge.textContent, /Connected beta/);
        assert.equal(localSaveBtn.disabled, false);

        // Editing model to gamma invalidates the passing beta badge & re-disables Save & Enable
        await typeInput(localModelInput, 'gamma');
        assert.equal(
          mountDiv.querySelector('[data-testid="local-deploy-test-result"]'),
          null,
        );
        assert.equal(localSaveBtn.disabled, true);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it('10. F10 + F08 interactive DOM: switches same-origin OpenAI accounts without clobbering siblings and supports + New Profile', async () => {
    await withSetupDomEnvironment(async ({ container, typeInput, selectOption, clickEl }) => {
      const testCalls: TestProviderRequest[] = [];
      const upsertCalls: UpsertProviderRequest[] = [];
      const slowOaiDeferred = makeDeferred<TestProviderResponse>();

      let currentStatus = buildBaseStatus({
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
            providerLabel: 'Account Two',
            modelId: 'gpt-4o-two',
            configured: true,
          },
          deep_reasoning: {
            slot: 'deep_reasoning',
            providerId: 'acct-2',
            providerKind: 'openai_compatible',
            providerLabel: 'Account Two',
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
            label: 'Account One',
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
            label: 'Account Two',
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
      });

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const root = createRoot(mountDiv as unknown as Element);

      const renderCard = () =>
        React.createElement(
          LocaleProvider,
          { locale: 'en', setLocale: noop },
          React.createElement(SidekickModelSetupCard, {
            modelStatus: currentStatus,
            defaultChannel: 'openai_compatible',
            onStatusUpdated: (next) => {
              currentStatus = next;
              root.render(renderCard());
            },
            onTestProvider: async (req) => {
              testCalls.push(req);
              if (req.modelId === 'slow-alpha') {
                return slowOaiDeferred.promise;
              }
              return {
                ok: true,
                latencyMs: 14,
                serviceReachable: true,
                modelInCatalog: true,
                inferenceVerified: true,
                message: `Verified ${req.modelId ?? ''}`,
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
          root.render(renderCard());
        });

        const selector = mountDiv.querySelector(
          '[data-testid="openai-profile-selector"]',
        ) as TestDomInputElement;
        const modelInput = mountDiv.querySelector(
          '[data-testid="openai-model-input"]',
        ) as TestDomInputElement;
        const testOaiBtn = mountDiv.querySelector(
          '[data-testid="test-openai-provider-btn"]',
        )!;
        const saveOaiBtn = mountDiv.querySelector(
          '[data-testid="save-openai-provider-btn"]',
        )!;
        assert.ok(selector);
        assert.equal(selector.value, 'acct-2');
        assert.equal(modelInput.value, 'gpt-4o-two');
        assert.equal(saveOaiBtn.disabled, false, 'Already verified acct-2 unchanged should be enabled');

        // Switch to sibling acct-1 (same origin, untested)
        await selectOption(selector, 'acct-1');
        assert.equal(modelInput.value, 'gpt-4o-one');
        assert.equal(saveOaiBtn.disabled, true, 'Untested acct-1 must require verification');

        // Trigger slow async test on slow-alpha, edit to fast-beta, verify stale response discarded
        await typeInput(modelInput, 'slow-alpha');
        await clickEl(testOaiBtn);
        assert.equal(testCalls[0]!.providerId, 'acct-1');
        await typeInput(modelInput, 'fast-beta');
        await act(async () => {
          slowOaiDeferred.resolve({
            ok: true,
            latencyMs: 10,
            serviceReachable: true,
            modelInCatalog: true,
            inferenceVerified: true,
            message: 'Stale alpha ok',
          });
        });
        assert.equal(
          mountDiv.querySelector('[data-testid="openai-test-result"]'),
          null,
        );
        assert.equal(saveOaiBtn.disabled, true);

        // Test fast-beta -> save targets ONLY acct-1
        await clickEl(testOaiBtn);
        assert.equal(saveOaiBtn.disabled, false);
        await clickEl(saveOaiBtn);
        assert.equal(upsertCalls.length, 1);
        assert.equal(upsertCalls[0]!.id, 'acct-1');
        assert.equal(upsertCalls[0]!.createNew, undefined);

        // Switch to + New Profile on same origin -> must NOT borrow acct-1/acct-2 providerId
        await selectOption(selector, '__new__');
        const baseUrlInput = mountDiv.querySelector(
          '[data-testid="openai-base-url-input"]',
        ) as TestDomInputElement;
        const keyInput = mountDiv.querySelector(
          '[data-testid="openai-api-key-input"]',
        ) as TestDomInputElement;
        await typeInput(baseUrlInput, 'https://api.example-shared.test/v1');
        await typeInput(keyInput, 'test-fixture-token-acct3');
        await typeInput(modelInput, 'gpt-4o-three');
        await clickEl(testOaiBtn);
        const latestTest = testCalls[testCalls.length - 1]!;
        assert.equal(latestTest.providerId, undefined);
        assert.equal(latestTest.authMode, 'replace');
        await clickEl(saveOaiBtn);
        const latestSave = upsertCalls[upsertCalls.length - 1]!;
        assert.equal(latestSave.id, undefined);
        assert.equal(latestSave.createNew, true);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it('11. R2-07 interactive DOM: discards late-resolving online refresh after newer offline/401 status or mutation and stops spinner', async () => {
    await withSetupDomEnvironment(async ({ container, clickEl }) => {
      const slowRefreshDeferred = makeDeferred<ModelOnboardingStatus>();
      const slowParserDeferred = makeDeferred<{
        mode: 'builtin_local';
        endpoint: null;
        healthy: true;
        reachable: true;
        capabilities: {
          layout: boolean;
          tableMarkdown: boolean;
          formulaLatex: boolean;
          figureCrop: boolean;
          page1CoverFilter: boolean;
        };
        statusText: string;
      }>();
      const secondRefreshDeferred = makeDeferred<ModelOnboardingStatus>();
      const statusUpdates: ModelOnboardingStatus[] = [];
      let refreshCount = 0;

      const offlineStatus = buildBaseStatus({
        configured: false,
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
          configured: false,
          sourceSlot: null,
          providerId: null,
          providerKind: null,
          serviceLabel: 'Not configured',
          modelId: null,
          lastVerifiedAt: null,
          lastTestOk: null,
        },
        localDeploy: {
          serviceName: 'Kapitsa',
          baseUrl: 'http://127.0.0.1:8000/v1',
          autoDetectedBaseUrl: null,
          isCustomBaseUrl: false,
          defaultModel: 'qwen-local',
          autoDetectedModel: null,
          availableModels: [],
          timeoutSec: 60,
          hasApiKey: true,
          maskedApiKey: '••••a1b2',
          reachable: false,
          healthy: false,
          probeKind: 'openai_models',
          configSource: 'override',
          statusText: 'HTTP 401 Unauthorized',
          probeState: 'offline',
          error: 'HTTP 401 Unauthorized',
        },
        probeDiagnostics: {
          checkedAt: '2026-12-17T18:00:00.000Z',
          stale: false,
          localDeployError: 'HTTP 401 Unauthorized',
        },
      });

      const staleOnlineStatus = buildBaseStatus({
        configured: true,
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
          configSource: 'override',
          statusText: 'Online',
          probeState: 'online',
        },
      });

      let currentStatus = buildBaseStatus();

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const root = createRoot(mountDiv as unknown as Element);

      const renderCard = () =>
        React.createElement(
          LocaleProvider,
          { locale: 'en', setLocale: noop },
          React.createElement(SidekickModelSetupCard, {
            modelStatus: currentStatus,
            onStatusUpdated: (next) => {
              statusUpdates.push(next);
              currentStatus = next;
              root.render(renderCard());
            },
            onRefreshModelStatus: async () => {
              refreshCount += 1;
              if (refreshCount === 1) {
                return slowRefreshDeferred.promise;
              }
              return secondRefreshDeferred.promise;
            },
            onCheckParserServiceStatus: async () => slowParserDeferred.promise,
            onResetConfig: async (req) => ({
              ...offlineStatus,
              resetMode: req.mode,
              clearedSlots: ['fast_extract', 'deep_reasoning'],
              clearedProviderIds: [],
            }),
          }),
        );

      try {
        await act(async () => {
          root.render(renderCard());
        });

        const refreshBtn = mountDiv.querySelector(
          '[data-testid="refresh-local-runtime-btn"]',
        )!;
        assert.ok(refreshBtn);

        // Start refresh #1 (slow, will resolve late with stale online state)
        await clickEl(refreshBtn);
        assert.equal(refreshBtn.disabled, true, 'Refresh spinner should be active while in flight');

        // Newer offline/401 status arrives via prop update while refresh #1 is still in flight
        await act(async () => {
          currentStatus = offlineStatus;
          root.render(renderCard());
        });
        assert.match(
          mountDiv.querySelector('[data-testid="local-deploy-service-subtitle"]')?.textContent ?? '',
          /Probe Error/,
        );
        assert.match(
          mountDiv.querySelector('[data-testid="active-conversation-engine-section"]')?.textContent ?? '',
          /Not configured/,
        );

        // Late-resolving online snapshot from refresh #1 MUST be discarded completely and spinner MUST stop
        await act(async () => {
          slowRefreshDeferred.resolve(staleOnlineStatus);
          slowParserDeferred.resolve({
            mode: 'builtin_local',
            endpoint: null,
            healthy: true,
            reachable: true,
            capabilities: {
              layout: true,
              tableMarkdown: true,
              formulaLatex: true,
              figureCrop: true,
              page1CoverFilter: true,
            },
            statusText: 'Built-in Local',
          });
        });

        assert.equal(
          statusUpdates.length,
          0,
          'Stale online refresh MUST NOT call onStatusUpdated after newer offline/401 state arrived',
        );
        assert.match(
          mountDiv.querySelector('[data-testid="local-deploy-service-subtitle"]')?.textContent ?? '',
          /Probe Error/,
          'UI must remain on newer offline/401 state rather than flipping back to Online',
        );
        assert.match(
          mountDiv.querySelector('[data-testid="active-conversation-engine-section"]')?.textContent ?? '',
          /Not configured/,
        );
        assert.equal(
          refreshBtn.disabled,
          false,
          'Refresh button spinner MUST stop even when stale response is discarded',
        );
        const spinnerSvg = refreshBtn.querySelector('svg');
        assert.equal(
          spinnerSvg?.classList.contains('animate-spin') ?? false,
          false,
          'Refresh icon spin class MUST clear when discarded',
        );

        // Also verify mutation (Reset Routing) while refresh #2 is in flight invalidates refresh #2
        await clickEl(refreshBtn);
        assert.equal(refreshBtn.disabled, true);
        const resetMenuBtn = mountDiv.querySelector(
          '[data-testid="engine-reset-defaults-btn"]',
        )!;
        await clickEl(resetMenuBtn);
        const routingResetBtn = mountDiv.querySelector(
          '[data-testid="reset-routing-only-btn"]',
        )!;
        await clickEl(routingResetBtn);
        assert.equal(statusUpdates.length, 1);

        await act(async () => {
          secondRefreshDeferred.resolve(staleOnlineStatus);
        });
        assert.equal(
          statusUpdates.length,
          1,
          'In-flight refresh started before mutation MUST be discarded',
        );
        assert.equal(refreshBtn.disabled, false);
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it('12. R3-06 unit: providerStatusVersionOf sums versions and isStaleRefreshedStatusResponse rejects older-version refresh payloads', () => {
    assert.equal(providerStatusVersionOf({ configVersion: 2, credentialVersion: 3 }), 5);
    assert.equal(providerStatusVersionOf({}), 0);

    const withCredentialVersion = (credentialVersion: number): ModelOnboardingStatus => {
      const base = buildBaseStatus();
      return {
        ...base,
        providers: base.providers.map((p) =>
          p.id === 'prov-oai-main'
            ? { ...p, configVersion: 1, credentialVersion }
            : p,
        ),
      };
    };

    const latestStatus = withCredentialVersion(4);
    assert.equal(
      isStaleRefreshedStatusResponse(withCredentialVersion(3), latestStatus),
      true,
      'a refresh payload older than the latest seen version is stale',
    );
    assert.equal(
      isStaleRefreshedStatusResponse(withCredentialVersion(4), latestStatus),
      false,
      'an equal-version refresh payload is not stale',
    );
    assert.equal(
      isStaleRefreshedStatusResponse(withCredentialVersion(6), latestStatus),
      false,
      'a newer refresh payload is not stale',
    );
    assert.equal(isStaleRefreshedStatusResponse(null, latestStatus), false);
    assert.equal(
      isStaleRefreshedStatusResponse(withCredentialVersion(3), null),
      false,
    );

    // A provider missing from the refresh payload (deleted upstream) must not
    // mark the response stale.
    const base = buildBaseStatus();
    const deletedProviderStatus: ModelOnboardingStatus = {
      ...base,
      providers: base.providers.filter((p) => p.id !== 'prov-oai-main'),
    };
    assert.equal(
      isStaleRefreshedStatusResponse(deletedProviderStatus, latestStatus),
      false,
      'a provider missing from the refresh payload must not mark the response stale',
    );
  });

  it('13. R3-06 interactive DOM: discards a refresh response carrying older provider versions than the latest seen status', async () => {
    await withSetupDomEnvironment(async ({ container, clickEl }) => {
      const refreshDeferred = makeDeferred<ModelOnboardingStatus>();
      const parserDeferred = makeDeferred<{
        mode: 'builtin_local';
        endpoint: null;
        healthy: true;
        reachable: true;
        capabilities: {
          layout: boolean;
          tableMarkdown: boolean;
          formulaLatex: boolean;
          figureCrop: boolean;
          page1CoverFilter: boolean;
        };
        statusText: string;
      }>();
      const statusUpdates: ModelOnboardingStatus[] = [];

      const base = buildBaseStatus();
      const latestStatus: ModelOnboardingStatus = {
        ...base,
        providers: base.providers.map((p) =>
          p.id === 'prov-oai-main'
            ? { ...p, configVersion: 1, credentialVersion: 4 }
            : p,
        ),
        localDeploy: {
          serviceName: 'Kapitsa',
          baseUrl: 'http://127.0.0.1:8000/v1',
          autoDetectedBaseUrl: null,
          isCustomBaseUrl: false,
          defaultModel: 'qwen-local',
          autoDetectedModel: null,
          availableModels: [],
          timeoutSec: 60,
          hasApiKey: true,
          maskedApiKey: 'a1b2',
          reachable: false,
          healthy: false,
          probeKind: 'openai_models',
          configSource: 'override',
          statusText: 'HTTP 401 Unauthorized',
          probeState: 'offline',
          error: 'HTTP 401 Unauthorized',
        },
        activeConversationEngine: {
          configured: false,
          sourceSlot: null,
          providerId: null,
          providerKind: null,
          serviceLabel: 'Not configured',
          modelId: null,
          lastVerifiedAt: null,
          lastTestOk: null,
        },
        probeDiagnostics: {
          checkedAt: '2026-12-17T18:00:00.000Z',
          stale: false,
          localDeployError: 'HTTP 401 Unauthorized',
        },
      };

      // A refresh response that claims online but carries the OLD credential
      // version (3) of prov-oai-main while the latest seen state is version 4.
      const staleOnlineRefresh: ModelOnboardingStatus = {
        ...buildBaseStatus(),
        providers: base.providers.map((p) =>
          p.id === 'prov-oai-main'
            ? { ...p, configVersion: 1, credentialVersion: 3 }
            : p,
        ),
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
          maskedApiKey: 'a1b2',
          reachable: true,
          healthy: true,
          probeKind: 'openai_models',
          configSource: 'override',
          statusText: 'Online',
          probeState: 'online',
        },
      };

      let currentStatus = latestStatus;

      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const root = createRoot(mountDiv as unknown as Element);

      const renderCard = () =>
        React.createElement(
          LocaleProvider,
          { locale: 'en', setLocale: noop },
          React.createElement(SidekickModelSetupCard, {
            modelStatus: currentStatus,
            onStatusUpdated: (next) => {
              statusUpdates.push(next);
              currentStatus = next;
              root.render(renderCard());
            },
            onRefreshModelStatus: async () => refreshDeferred.promise,
            onCheckParserServiceStatus: async () => parserDeferred.promise,
          }),
        );

      try {
        await act(async () => {
          root.render(renderCard());
        });

        const refreshBtn = mountDiv.querySelector(
          '[data-testid="refresh-local-runtime-btn"]',
        )!;
        assert.ok(refreshBtn);
        assert.match(
          mountDiv.querySelector('[data-testid="local-deploy-service-subtitle"]')?.textContent ?? '',
          /Probe Error/,
        );

        await clickEl(refreshBtn);
        assert.equal(
          refreshBtn.disabled,
          true,
          'Refresh spinner should be active while in flight',
        );

        // The refresh resolves with an older-version online payload: it must
        // never be written back over the newer latest state.
        await act(async () => {
          refreshDeferred.resolve(staleOnlineRefresh);
          parserDeferred.resolve({
            mode: 'builtin_local',
            endpoint: null,
            healthy: true,
            reachable: true,
            capabilities: {
              layout: true,
              tableMarkdown: true,
              formulaLatex: true,
              figureCrop: true,
              page1CoverFilter: true,
            },
            statusText: 'Built-in Local',
          });
        });

        assert.equal(
          statusUpdates.length,
          0,
          'a refresh response with older provider versions MUST NOT call onStatusUpdated',
        );
        assert.match(
          mountDiv.querySelector('[data-testid="local-deploy-service-subtitle"]')?.textContent ?? '',
          /Probe Error/,
          'UI must remain on the newer offline state rather than flipping back to Online',
        );
        assert.match(
          mountDiv.querySelector('[data-testid="active-conversation-engine-section"]')?.textContent ?? '',
          /Not configured/,
          'the stale online verdict must not surface as Passed',
        );
        assert.equal(
          refreshBtn.disabled,
          false,
          'Refresh button spinner MUST stop even when the stale response is discarded',
        );
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });

  it('14. R3-06 unit: a different instanceToken (same ID deleted + recreated, versions restart at 1/1) is never classified as stale', () => {
    const withProvider = (
      configVersion: number,
      credentialVersion: number,
      instanceToken?: string,
    ): ModelOnboardingStatus => {
      const base = buildBaseStatus();
      return {
        ...base,
        providers: base.providers.map((p) =>
          p.id === 'prov-oai-main'
            ? { ...p, configVersion, credentialVersion, ...(instanceToken ? { instanceToken } : {}) }
            : p,
        ),
      };
    };
    const latest = withProvider(2, 2, 'inst-old');
    assert.equal(
      isStaleRefreshedStatusResponse(withProvider(1, 1, 'inst-new'), latest),
      false,
      '1/1 of a rebuilt instance must be accepted over 2/2 of the deleted one',
    );
    assert.equal(
      isStaleRefreshedStatusResponse(withProvider(1, 1, 'inst-old'), latest),
      true,
      'the same instance with lower versions is still stale',
    );
    assert.equal(
      isStaleRefreshedStatusResponse(withProvider(1, 1, 'inst-new'), withProvider(2, 2)),
      false,
      'a token appearing where a legacy row had none is an instance change',
    );
  });

  it('15. R3-06 interactive DOM: a same-ID delete + recreate (2/2 -> 1/1, new instanceToken) is accepted on the FIRST refresh and flips the page to Not configured', async () => {
    await withSetupDomEnvironment(async ({ container, clickEl }) => {
      const statusUpdates: ModelOnboardingStatus[] = [];
      const base = buildBaseStatus();
      const onlineOld: ModelOnboardingStatus = {
        ...base,
        providers: base.providers.map((p) =>
          p.id === 'prov-oai-main'
            ? { ...p, configVersion: 2, credentialVersion: 2, instanceToken: 'inst-old' }
            : p,
        ),
      };
      const offlineRebuilt: ModelOnboardingStatus = {
        ...base,
        providers: base.providers.map((p) =>
          p.id === 'prov-oai-main'
            ? { ...p, configVersion: 1, credentialVersion: 1, instanceToken: 'inst-new' }
            : p,
        ),
        localDeploy: {
          serviceName: 'Kapitsa',
          baseUrl: 'http://127.0.0.1:8000/v1',
          autoDetectedBaseUrl: null,
          isCustomBaseUrl: false,
          defaultModel: 'qwen-local',
          autoDetectedModel: null,
          availableModels: [],
          timeoutSec: 60,
          hasApiKey: true,
          maskedApiKey: 'a1b2',
          reachable: false,
          healthy: false,
          probeKind: 'openai_models',
          configSource: 'override',
          statusText: 'HTTP 401 Unauthorized',
          probeState: 'offline',
          error: 'HTTP 401 Unauthorized',
        },
        activeConversationEngine: {
          configured: false,
          sourceSlot: null,
          providerId: null,
          providerKind: null,
          serviceLabel: 'Not configured',
          modelId: null,
          lastVerifiedAt: null,
          lastTestOk: null,
        },
        probeDiagnostics: {
          checkedAt: '2026-12-18T00:00:00.000Z',
          stale: false,
          localDeployError: 'HTTP 401 Unauthorized',
        },
      };

      let currentStatus = onlineOld;
      const { createRoot } = await import('react-dom/client');
      const mountDiv = container.ownerDocument.createElement('div');
      container.appendChild(mountDiv);
      const root = createRoot(mountDiv as unknown as Element);
      const renderCard = () =>
        React.createElement(
          LocaleProvider,
          { locale: 'en', setLocale: noop },
          React.createElement(SidekickModelSetupCard, {
            modelStatus: currentStatus,
            onStatusUpdated: (next) => {
              statusUpdates.push(next);
              currentStatus = next;
              root.render(renderCard());
            },
            onRefreshModelStatus: async () => offlineRebuilt,
            onCheckParserServiceStatus: async () => ({
              mode: 'builtin_local' as const,
              endpoint: null,
              healthy: true,
              reachable: true,
              capabilities: {
                layout: true,
                tableMarkdown: true,
                formulaLatex: true,
                figureCrop: true,
                page1CoverFilter: true,
              },
              statusText: 'Built-in Local',
            }),
          }),
        );

      try {
        await act(async () => {
          root.render(renderCard());
        });
        assert.match(
          mountDiv.querySelector('[data-testid="active-conversation-engine-section"]')?.textContent ?? '',
          /Passed/,
          'the page starts on the old instance showing Passed',
        );
        const refreshBtn = mountDiv.querySelector('[data-testid="refresh-local-runtime-btn"]')!;
        assert.ok(refreshBtn);

        await clickEl(refreshBtn);
        await act(async () => {
          await Promise.resolve();
        });

        assert.equal(
          statusUpdates.length,
          1,
          'the legitimate 1/1 refresh of the rebuilt instance must be accepted on the first click',
        );
        assert.match(
          mountDiv.querySelector('[data-testid="local-deploy-service-subtitle"]')?.textContent ?? '',
          /Probe Error/,
        );
        assert.match(
          mountDiv.querySelector('[data-testid="active-conversation-engine-section"]')?.textContent ?? '',
          /Not configured/,
          'the page must flip to Not configured instead of keeping Online / Passed',
        );
      } finally {
        await act(async () => {
          root.unmount();
        });
      }
    });
  });
});

// --- Lightweight Standards-Compliant DOM Harness for React 19 createRoot + act ---
class TestDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  target: unknown = null;
  currentTarget: unknown = null;
  key?: string;
  constructor(type: string, init?: { bubbles?: boolean; cancelable?: boolean; key?: string }) {
    this.type = type;
    this.bubbles = Boolean(init?.bubbles);
    this.cancelable = Boolean(init?.cancelable);
    this.key = init?.key;
  }
  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }
  stopPropagation() {}
  stopImmediatePropagation() {}
}

class TestDomNode {
  nodeType: number;
  childNodes: TestDomNode[] = [];
  parentNode: TestDomNode | null = null;
  ownerDocument: TestDomDocument;
  private listeners = new Map<string, Array<{ fn: (e: TestDomEvent) => void; capture: boolean }>>();

  constructor(nodeType: number, doc: TestDomDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = doc;
  }
  get nodeName(): string {
    return '#node';
  }
  get firstChild(): TestDomNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): TestDomNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): TestDomNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
  }
  get previousSibling(): TestDomNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.childNodes.indexOf(this);
    return idx > 0 ? (this.parentNode.childNodes[idx - 1] ?? null) : null;
  }
  get isConnected(): boolean {
    let cur: TestDomNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument.documentElement || cur === this.ownerDocument) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }
  contains(other: TestDomNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  appendChild(child: TestDomNode): TestDomNode {
    return this.insertBefore(child, null);
  }
  insertBefore(child: TestDomNode, ref: TestDomNode | null): TestDomNode {
    if (child.nodeType === 11) {
      for (const c of [...child.childNodes]) {
        this.insertBefore(c, ref);
      }
      return child;
    }
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    if (!ref) {
      this.childNodes.push(child);
    } else {
      const idx = this.childNodes.indexOf(ref);
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
    }
    return child;
  }
  removeChild(child: TestDomNode): TestDomNode {
    const idx = this.childNodes.indexOf(child);
    if (idx !== -1) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  addEventListener(type: string, fn: (e: TestDomEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: TestDomEvent) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts?.capture);
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((l) => l.fn !== fn || l.capture !== capture),
    );
  }
  dispatchEvent(ev: TestDomEvent): boolean {
    ev.target = this;
    const chain: TestDomNode[] = [];
    let cur: TestDomNode | null = this;
    while (cur) {
      chain.push(cur);
      cur = cur.parentNode;
    }
    if (this.ownerDocument && chain[chain.length - 1] !== this.ownerDocument) {
      chain.push(this.ownerDocument);
    }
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

class TestDomText extends TestDomNode {
  data: string;
  constructor(data: string, doc: TestDomDocument) {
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

class TestDomComment extends TestDomNode {
  data: string;
  constructor(data: string, doc: TestDomDocument) {
    super(8, doc);
    this.data = String(data);
  }
  override get nodeName(): string {
    return '#comment';
  }
}

function matchesSimpleSelector(el: TestDomElement, sel: string): boolean {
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

class TestDomElement extends TestDomNode {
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

  constructor(tag: string, doc: TestDomDocument) {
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
    if (k === 'class') {
      this.classes = new Set(String(v).split(/\s+/).filter(Boolean));
    }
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
    if (v !== '' && v != null) {
      this.appendChild(new TestDomText(String(v), this.ownerDocument));
    }
  }
  querySelectorAll(sel: string): TestDomElement[] {
    const out: TestDomElement[] = [];
    const walk = (n: TestDomNode) => {
      for (const c of n.childNodes) {
        if (c instanceof TestDomElement) {
          if (matchesSimpleSelector(c, sel)) out.push(c);
          walk(c);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): TestDomElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
  click() {
    this.dispatchEvent(new TestDomEvent('click', { bubbles: true, cancelable: true }));
  }
  scrollIntoView() {}
}

class TestDomInputElement extends TestDomElement {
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
  get options(): TestDomElement[] {
    return this.querySelectorAll('option');
  }
  get checked(): boolean {
    return this._checked;
  }
  set checked(v: boolean) {
    this._checked = Boolean(v);
  }
}

class TestDomIFrameElement extends TestDomElement {}

class TestDomDocument extends TestDomNode {
  documentElement: TestDomElement;
  body: TestDomElement;
  head: TestDomElement;
  activeElement: unknown = null;
  defaultView: unknown = null;
  HTMLIFrameElement = TestDomIFrameElement;
  oninput = null;

  constructor() {
    super(9, null as unknown as TestDomDocument);
    this.ownerDocument = this;
    this.documentElement = new TestDomElement('html', this);
    this.head = new TestDomElement('head', this);
    this.body = new TestDomElement('body', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.childNodes.push(this.documentElement);
  }
  override get nodeName(): string {
    return '#document';
  }
  createElement(tag: string): TestDomElement {
    const lower = tag.toLowerCase();
    return lower === 'input' ||
      lower === 'textarea' ||
      lower === 'select' ||
      lower === 'option'
      ? new TestDomInputElement(tag, this)
      : new TestDomElement(tag, this);
  }
  createElementNS(_ns: string, tag: string): TestDomElement {
    return new TestDomElement(tag, this);
  }
  createTextNode(t: string): TestDomText {
    return new TestDomText(t, this);
  }
  createComment(t: string): TestDomComment {
    return new TestDomComment(t, this);
  }
  createDocumentFragment(): TestDomNode {
    return new TestDomNode(11, this);
  }
  querySelector(sel: string): TestDomElement | null {
    return this.documentElement.querySelector(sel);
  }
  querySelectorAll(sel: string): TestDomElement[] {
    return this.documentElement.querySelectorAll(sel);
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

async function withSetupDomEnvironment(
  fn: (ctx: {
    container: TestDomElement;
    typeInput: (input: TestDomInputElement, val: string) => Promise<void>;
    selectOption: (selectEl: TestDomInputElement, val: string) => Promise<void>;
    clickEl: (el: TestDomElement) => Promise<void>;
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

  const doc = new TestDomDocument();
  const win: Record<string, unknown> = {
    document: doc,
    navigator: { userAgent: 'node-test' },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    requestAnimationFrame: (cb: (ts: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) =>
      globalThis.clearTimeout(id),
    HTMLElement: TestDomElement,
    HTMLInputElement: TestDomInputElement,
    HTMLIFrameElement: TestDomIFrameElement,
    HTMLSelectElement: TestDomInputElement,
    HTMLTextAreaElement: TestDomInputElement,
    Node: TestDomNode,
    Element: TestDomElement,
    Event: TestDomEvent,
  };
  doc.defaultView = win;
  Object.assign(g, {
    window: win,
    document: doc,
    HTMLElement: TestDomElement,
    HTMLInputElement: TestDomInputElement,
    HTMLIFrameElement: TestDomIFrameElement,
    HTMLSelectElement: TestDomInputElement,
    HTMLTextAreaElement: TestDomInputElement,
    Node: TestDomNode,
    Element: TestDomElement,
    Event: TestDomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  const container = doc.createElement('div');
  doc.body.appendChild(container);

  const findForm = (el: TestDomNode | null): TestDomElement | null => {
    let cur = el?.parentNode ?? null;
    while (cur) {
      if (cur instanceof TestDomElement && cur.tagName === 'FORM') return cur;
      cur = cur.parentNode;
    }
    return null;
  };

  const typeInput = async (input: TestDomInputElement, val: string) => {
    const setter = Object.getOwnPropertyDescriptor(TestDomInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, val);
      input.dispatchEvent(new TestDomEvent('input', { bubbles: true }));
    });
  };

  const selectOption = async (selectEl: TestDomInputElement, val: string) => {
    const setter = Object.getOwnPropertyDescriptor(TestDomInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(selectEl, val);
      selectEl.dispatchEvent(new TestDomEvent('change', { bubbles: true }));
    });
  };

  const clickEl = async (el: TestDomElement) => {
    assert.equal(el.disabled, false, 'Clicked control must not be disabled');
    await act(async () => {
      const ev = new TestDomEvent('click', { bubbles: true, cancelable: true });
      const notPrevented = el.dispatchEvent(ev);
      if (notPrevented && el.tagName === 'BUTTON' && el.getAttribute('type') === 'submit') {
        const form = findForm(el);
        form?.dispatchEvent(
          new TestDomEvent('submit', { bubbles: true, cancelable: true }),
        );
      }
    });
  };

  try {
    await fn({ container, typeInput, selectOption, clickEl });
  } finally {
    for (const k of keys) {
      const orig = prev.get(k);
      if (orig === undefined) {
        delete g[k];
      } else {
        g[k] = orig;
      }
    }
  }
}
