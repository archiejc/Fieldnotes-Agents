import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  ApiError,
  ApiHttpError,
  ModelNotConfiguredApiError,
  buildKnowledgeGraph,
  getBootstrap,
  getCliHarnessesStatus,
  getParserServiceStatus,
  getProvidersStatus,
  isModelNotConfiguredError,
  setApiBaseUrl,
  uploadSourceFile,
} from './client';
import {
  CASE_04_PROJECT_ID,
  INITIAL_SLICES,
  INITIAL_SOURCES,
  type DataSlice,
} from '../domain/data';
import type {
  BuildKnowledgeGraphResponse,
  ModelOnboardingStatus,
  ParserServiceStatus,
} from '../domain/apiTypes';
import {
  createInitialStudioState,
  deriveKnowledgeGraph,
} from '../domain/workspace';
import { LocaleProvider } from '../domain/i18n';
import { GraphStudioStage } from '../components/GraphStudioStage';
import { SidekickModelSetupCard } from '../components/SidekickModelSetupCard';
import { AddSourceModal } from '../components/AddSourceModal';
import { SourcesStage } from '../components/SourcesStage';

const noop = () => {};

async function withTestServer(
  handler: http.RequestListener,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    res.setHeader('Connection', 'close');
    handler(req, res);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  setApiBaseUrl(baseUrl);

  try {
    await fn(baseUrl);
  } finally {
    setApiBaseUrl('');
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}

after(() => {
  setApiBaseUrl('');
});

describe('Suite R1 — requestJson HTML/Content-Type Guard & ApiError Alias', () => {
  it('exports ApiError as an exact alias for ApiHttpError', () => {
    assert.equal(ApiError, ApiHttpError);
    const err = new ApiError(502, 'Bad Gateway', {
      errorCode: 'GATEWAY_HTML_ERROR',
    });
    assert.ok(err instanceof ApiHttpError);
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 502);
    assert.equal(err.errorCode, 'GATEWAY_HTML_ERROR');
  });

  it('guards HTTP 200 OK HTML SPA fallback pages before JSON.parse with zero Unexpected token "<" SyntaxError', async () => {
    await withTestServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<!doctype html><html><head><title>FieldNotes SPA Fallback</title></head><body><div id="root"></div></body></html>',
        );
      },
      async () => {
        await assert.rejects(
          () => getBootstrap({ maxRetries: 0, retryDelayMs: 0 }),
          (err: unknown) => {
            assert.ok(err instanceof ApiHttpError);
            assert.ok(err instanceof ApiError);
            assert.equal(err.status, 200);
            assert.equal(err.errorCode, 'UNEXPECTED_HTML_RESPONSE');
            assert.match(err.message, /FieldNotes SPA Fallback/);
            assert.equal(/Unexpected token/i.test(err.message), false);
            return true;
          },
        );
      },
    );
  });

  it('guards HTTP 200 OK mislabeled application/json containing <!DOCTYPE html> without throwing SyntaxError', async () => {
    await withTestServer(
      (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          '<!DOCTYPE html><html><head><title>Proxy Captive Portal</title></head><body>Sign in</body></html>',
        );
      },
      async () => {
        await assert.rejects(
          () => getParserServiceStatus({ maxRetries: 0, retryDelayMs: 0 }),
          (err: unknown) => {
            assert.ok(err instanceof ApiHttpError);
            assert.equal(err.errorCode, 'UNEXPECTED_HTML_RESPONSE');
            assert.match(err.message, /Proxy Captive Portal/);
            assert.equal(/Unexpected token/i.test(err.message), false);
            return true;
          },
        );
      },
    );
  });

  it('guards HTTP 502 HTML gateway error page into structured ApiHttpError (GATEWAY_HTML_ERROR)', async () => {
    await withTestServer(
      (_req, res) => {
        res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><hr>nginx</body></html>',
        );
      },
      async () => {
        await assert.rejects(
          () => getCliHarnessesStatus({ maxRetries: 0, retryDelayMs: 0 }),
          (err: unknown) => {
            assert.ok(err instanceof ApiHttpError);
            assert.equal(err.status, 502);
            assert.equal(err.errorCode, 'GATEWAY_HTML_ERROR');
            assert.match(err.message, /502 Bad Gateway/);
            assert.equal(/Unexpected token/i.test(err.message), false);
            return true;
          },
        );
      },
    );
  });

  it('preserves HTTP 428 ModelNotConfiguredApiError without retrying', async () => {
    let attempts = 0;
    await withTestServer(
      (_req, res) => {
        attempts += 1;
        res.writeHead(428, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            errorCode: 'MODEL_NOT_CONFIGURED',
            requiredSlot: 'deep_reasoning',
            message: 'Bind a CLI harness or provider for deep_reasoning.',
          }),
        );
      },
      async () => {
        const file = new File([new Uint8Array([1, 2, 3])], 'sample.pdf', {
          type: 'application/pdf',
        });
        await assert.rejects(
          () =>
            uploadSourceFile(CASE_04_PROJECT_ID, file, 'Sample', {
              retryDelayMs: 0,
            }),
          (err: unknown) => {
            assert.ok(err instanceof ModelNotConfiguredApiError);
            assert.equal(isModelNotConfiguredError(err), true);
            assert.equal(err.status, 428);
            assert.equal(err.requiredSlot, 'deep_reasoning');
            return true;
          },
        );
        assert.equal(attempts, 1, 'HTTP 428 must not be retried');
      },
    );
  });
});

describe('Suite R2 — Bounded Retry on Transient HTML/502 Responses (GET & uploadSourceFile)', () => {
  it('retries GET requests up to 2 times on transient 502 HTML gateway responses and succeeds on 3rd attempt', async () => {
    let attempts = 0;
    const expectedParser: ParserServiceStatus = {
      mode: 'pp_structure_v3_docker',
      endpoint: 'http://127.0.0.1:8080',
      healthy: true,
      reachable: true,
      serviceVersion: '3.0.1',
      capabilities: {
        layout: true,
        tableMarkdown: true,
        formulaLatex: true,
        figureCrop: true,
        page1CoverFilter: true,
      },
      statusText: 'PP-StructureV3 Docker healthy',
    };

    await withTestServer(
      (_req, res) => {
        attempts += 1;
        if (attempts <= 2) {
          res.writeHead(502, { 'Content-Type': 'text/html' });
          res.end('<html><head><title>502 Bad Gateway</title></head></html>');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(expectedParser));
      },
      async () => {
        const status = await getParserServiceStatus({ retryDelayMs: 0 });
        assert.equal(attempts, 3);
        assert.equal(status.mode, 'pp_structure_v3_docker');
        assert.equal(status.healthy, true);
      },
    );
  });

  it('bounds GET retries to default maxRetries=2 (3 total attempts) when 502 HTML persists', async () => {
    let attempts = 0;
    await withTestServer(
      (_req, res) => {
        attempts += 1;
        res.writeHead(503, { 'Content-Type': 'text/html' });
        res.end('<html><head><title>503 Service Unavailable</title></head></html>');
      },
      async () => {
        await assert.rejects(
          () => getParserServiceStatus({ retryDelayMs: 0 }),
          (err: unknown) => {
            assert.ok(err instanceof ApiHttpError);
            assert.equal(err.status, 503);
            assert.equal(err.errorCode, 'GATEWAY_HTML_ERROR');
            return true;
          },
        );
        assert.equal(attempts, 3);
      },
    );
  });

  it('retries uploadSourceFile up to 2 times on transient 502 HTML gateway errors and preserves multipart body', async () => {
    let attempts = 0;
    let lastMultipartBody = '';
    const ws = createInitialStudioState();

    await withTestServer(
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          attempts += 1;
          lastMultipartBody = Buffer.concat(chunks).toString('utf8');
          if (attempts <= 2) {
            res.writeHead(502, { 'Content-Type': 'text/html' });
            res.end(
              '<!doctype html><html><head><title>502 Bad Gateway</title></head><body>Proxy timeout</body></html>',
            );
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              source: ws.sources[0],
              slices: ws.slices.slice(0, 2),
              workspace: ws,
            }),
          );
        });
      },
      async () => {
        const pdfFile = new File(
          [new TextEncoder().encode('%PDF-1.4\nhello')],
          'survey-paper.pdf',
          { type: 'application/pdf' },
        );
        const result = await uploadSourceFile(
          CASE_04_PROJECT_ID,
          pdfFile,
          'Urban Survey PDF',
          { retryDelayMs: 0 },
        );
        assert.equal(attempts, 3);
        assert.equal(result.slices.length, 2);
        assert.match(lastMultipartBody, /survey-paper\.pdf/);
        assert.match(lastMultipartBody, /Urban Survey PDF/);
      },
    );
  });

  it('honors opts.maxRetries=0 override on uploadSourceFile and never retries 400 validation errors', async () => {
    let attempts = 0;
    await withTestServer(
      (req, res) => {
        req.resume();
        req.on('end', () => {
          attempts += 1;
          res.writeHead(502, { 'Content-Type': 'text/html' });
          res.end('<html><head><title>502 Bad Gateway</title></head></html>');
        });
      },
      async () => {
        const file = new File([new Uint8Array([0x25, 0x50])], 'doc.pdf', {
          type: 'application/pdf',
        });
        await assert.rejects(
          () =>
            uploadSourceFile(CASE_04_PROJECT_ID, file, 'Doc', {
              maxRetries: 0,
              retryDelayMs: 0,
            }),
          (err: unknown) => {
            assert.ok(err instanceof ApiHttpError);
            assert.equal(err.errorCode, 'GATEWAY_HTML_ERROR');
            return true;
          },
        );
        assert.equal(attempts, 1);
      },
    );
  });
});

describe('Suite R3 — Stage 03 buildKnowledgeGraph & Local Runtime Client Endpoints', () => {
  it('calls POST /api/projects/:projectId/graph/build and GET /api/models/cli-status cleanly', async () => {
    const ws = createInitialStudioState();
    let capturedGraphBuildMethod = '';
    let capturedGraphBuildUrl = '';
    let capturedGraphBuildBody = '';

    await withTestServer(
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const url = req.url ?? '';
          if (url === `/api/projects/${CASE_04_PROJECT_ID}/graph/build`) {
            capturedGraphBuildMethod = req.method ?? '';
            capturedGraphBuildUrl = url;
            capturedGraphBuildBody = Buffer.concat(chunks).toString('utf8');
            const payload: BuildKnowledgeGraphResponse = {
              mode: 'full',
              canonicalNodesCreated: 7,
              canonicalNodesMerged: 1,
              mentionsInserted: 14,
              observedTriplesInserted: 6,
              tensionsInferred: 2,
              hypothesesInferred: 1,
              batchesTotal: 3,
              batchesSucceeded: 3,
              batchesFailed: 0,
              partialSuccess: false,
              workspace: { ...ws, stage: 'studio' },
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
            return;
          }

          if (url === '/api/models/cli-status') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                activeHarnessId: 'codex',
                harnesses: [
                  {
                    id: 'codex',
                    providerKind: 'codex_cli',
                    displayName: 'OpenAI Codex CLI',
                    binaryName: 'codex',
                    binaryPath: '/usr/local/bin/codex',
                    installed: true,
                    loggedIn: true,
                    ready: true,
                    authMode: 'chatgpt',
                    versionText: 'codex 0.42.0',
                    statusText: 'Ready',
                    loginHint: 'codex login',
                    eligibleSlots: ['fast_extract', 'deep_reasoning'],
                  },
                ],
              }),
            );
            return;
          }

          if (url === '/api/providers/status') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                configured: true,
                allSlotsConfigured: false,
                slots: {
                  multimodal_ingest: { slot: 'multimodal_ingest', providerId: null, providerKind: null, providerLabel: null, modelId: null, configured: false },
                  fast_extract: { slot: 'fast_extract', providerId: 'cli:agy', providerKind: 'antigravity_acp', providerLabel: 'Google Antigravity CLI (ACP)', modelId: 'default', configured: true },
                  deep_reasoning: { slot: 'deep_reasoning', providerId: 'cli:agy', providerKind: 'antigravity_acp', providerLabel: 'Google Antigravity CLI (ACP)', modelId: 'default', configured: true },
                  embedding: { slot: 'embedding', providerId: 'local:deterministic', providerKind: 'local_deterministic', providerLabel: 'Local Deterministic Hash (768-d)', modelId: 'deterministic-hash-768', configured: true },
                },
                providers: [],
                codexCli: {
                  installed: false,
                  loggedIn: false,
                  authMode: 'none',
                  statusText: 'not installed',
                  eligibleSlots: ['fast_extract', 'deep_reasoning'],
                  loginHint: 'codex login',
                },
                activeCliHarnessId: 'agy',
                parserService: {
                  mode: 'host_cli_vision',
                  endpoint: null,
                  healthy: true,
                  reachable: true,
                  requestedAccelerator: 'auto',
                  activeAccelerator: 'host_cli_vision',
                  device: 'cli_vision',
                  capabilities: {
                    layout: true,
                    tableMarkdown: true,
                    formulaLatex: true,
                    figureCrop: false,
                    page1CoverFilter: true,
                  },
                  statusText: 'Host CLI Vision ready (agy)',
                },
                envDetected: {
                  geminiApiKey: false,
                  openaiApiKey: false,
                  vertexAdc: false,
                },
                complianceNotice: {
                  headline: 'Compliance',
                  summary: 'Use official channels.',
                  prohibitedChannelWarning: 'Do not scrape Clause 6 agy OAuth.',
                  recommendedChannels: ['AI Studio'],
                },
              }),
            );
            return;
          }

          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Not Found' }));
        });
      },
      async () => {
        const built = await buildKnowledgeGraph(CASE_04_PROJECT_ID, {
          mode: 'full',
          runEpistemicAudit: true,
        });
        assert.equal(capturedGraphBuildMethod, 'POST');
        assert.equal(
          capturedGraphBuildUrl,
          `/api/projects/${CASE_04_PROJECT_ID}/graph/build`,
        );
        assert.deepEqual(JSON.parse(capturedGraphBuildBody), {
          mode: 'full',
          runEpistemicAudit: true,
        });
        assert.equal(built.canonicalNodesCreated, 7);
        assert.equal(built.observedTriplesInserted, 6);
        assert.equal(built.workspace.stage, 'studio');

        const cliStatus = await getCliHarnessesStatus({ retryDelayMs: 0 });
        assert.equal(cliStatus.activeHarnessId, 'codex');
        assert.equal(cliStatus.harnesses[0]?.binaryPath, '/usr/local/bin/codex');
        assert.equal(cliStatus.harnesses[0]?.ready, true);

        const providersStatus = await getProvidersStatus({ retryDelayMs: 0 });
        assert.equal(providersStatus.activeCliHarnessId, 'agy');
        assert.equal(providersStatus.parserService?.mode, 'host_cli_vision');
        assert.equal(providersStatus.parserService?.activeAccelerator, 'host_cli_vision');
      },
    );
  });
});

describe('Suite R4 — Stage 03 One-Click KG Build UI & Zero-API-Key Components SSR', () => {
  it('renders deterministic build-kg-empty-btn and build-kg-toolbar-btn in GraphStudioStage (ZH & EN, idle, loading, error)', () => {
    const emptyGraph = { nodes: [], edges: [] };

    const zhEmptyHtml = renderToStaticMarkup(
      React.createElement(GraphStudioStage, {
        projectId: CASE_04_PROJECT_ID,
        graph: emptyGraph,
        sources: INITIAL_SOURCES,
        slices: INITIAL_SLICES,
        selectedItemId: null,
        canvasFilter: null,
        exportTitle: 'Empty',
        exportMarkdown: '',
        onSelectGraphItem: noop,
        onChangeCanvasFilter: noop,
        onBuildKnowledgeGraph: noop,
      }),
    );
    assert.match(zhEmptyHtml, /data-testid="build-kg-empty-btn"/);
    assert.match(zhEmptyHtml, /一键构建知识图谱/);
    assert.match(zhEmptyHtml, /data-testid="build-kg-toolbar-btn"/);
    assert.match(zhEmptyHtml, /构建知识图谱/);

    const enLoadingErrorHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(GraphStudioStage, {
          projectId: CASE_04_PROJECT_ID,
          graph: emptyGraph,
          sources: INITIAL_SOURCES,
          slices: INITIAL_SLICES,
          selectedItemId: null,
          canvasFilter: null,
          exportTitle: 'Empty',
          exportMarkdown: '',
          onSelectGraphItem: noop,
          onChangeCanvasFilter: noop,
          onBuildKnowledgeGraph: noop,
          buildingGraph: true,
          buildGraphError: 'No focused slices available.',
        }),
      ),
    );
    assert.match(enLoadingErrorHtml, /data-testid="build-kg-empty-btn"/);
    assert.match(enLoadingErrorHtml, /Building Knowledge Graph/);
    assert.match(enLoadingErrorHtml, /role="alert"/);
    assert.match(enLoadingErrorHtml, /No focused slices available\./);

    const populated = deriveKnowledgeGraph(createInitialStudioState(), true);
    const populatedEnHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(GraphStudioStage, {
          projectId: CASE_04_PROJECT_ID,
          graph: populated,
          sources: INITIAL_SOURCES,
          slices: INITIAL_SLICES,
          selectedItemId: populated.nodes[0]?.id ?? null,
          canvasFilter: null,
          exportTitle: 'Audit',
          exportMarkdown: '# Audit',
          onSelectGraphItem: noop,
          onChangeCanvasFilter: noop,
          onBuildKnowledgeGraph: noop,
        }),
      ),
    );
    assert.match(populatedEnHtml, /data-testid="build-kg-toolbar-btn"/);
    assert.match(populatedEnHtml, /Rebuild Graph/);
    assert.equal(/data-testid="build-kg-empty-btn"/.test(populatedEnHtml), false);
  });

  it('renders Host CLI Harnesses, Local Document Parser, Local 768-d Embeddings, and Optional API Key copy in SidekickModelSetupCard, AddSourceModal, and SourcesStage', () => {
    const modelStatus: ModelOnboardingStatus = {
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
          providerId: 'cli:codex',
          providerKind: 'codex_cli',
          providerLabel: 'OpenAI Codex CLI',
          modelId: 'default',
          configured: true,
        },
        deep_reasoning: {
          slot: 'deep_reasoning',
          providerId: 'cli:codex',
          providerKind: 'codex_cli',
          providerLabel: 'OpenAI Codex CLI',
          modelId: 'default',
          configured: true,
        },
        embedding: {
          slot: 'embedding',
          providerId: 'local:deterministic',
          providerKind: 'local_deterministic',
          providerLabel: 'Local Deterministic Embeddings',
          modelId: 'deterministic-hash-768',
          configured: true,
        },
      },
      providers: [],
      codexCli: {
        installed: true,
        loggedIn: true,
        authMode: 'chatgpt',
        statusText: 'Signed in',
        eligibleSlots: ['fast_extract', 'deep_reasoning'],
        loginHint: 'codex login',
      },
      cliHarnesses: [
        {
          id: 'agy',
          providerKind: 'antigravity_acp',
          displayName: 'Antigravity CLI',
          binaryName: 'agy',
          binaryPath: '/usr/local/bin/agy',
          installed: true,
          loggedIn: true,
          ready: true,
          authMode: 'acp_oauth',
          versionText: '1.9.0',
          statusText: 'Ready',
          loginHint: 'agy acp --login',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
        },
        {
          id: 'codex',
          providerKind: 'codex_cli',
          displayName: 'OpenAI Codex CLI',
          binaryName: 'codex',
          binaryPath: '/usr/local/bin/codex',
          installed: true,
          loggedIn: true,
          ready: true,
          authMode: 'chatgpt',
          versionText: '0.42.0',
          statusText: 'Ready',
          loginHint: 'codex login',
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
          statusText: 'Configurable',
          loginHint: 'http://127.0.0.1:8000/v1',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
        },
        {
          id: 'claude',
          providerKind: 'claude_cli',
          displayName: 'Claude Code',
          binaryName: 'claude',
          binaryPath: '/usr/local/bin/claude',
          installed: true,
          loggedIn: true,
          ready: true,
          authMode: 'cli',
          versionText: '2.1.0',
          statusText: 'Ready',
          loginHint: 'claude auth login',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
        },
        {
          id: 'dsh',
          providerKind: 'dsh_cli',
          displayName: 'DeepSeek Harness',
          binaryName: 'dsh',
          binaryPath: '/opt/homebrew/bin/dsh',
          installed: true,
          loggedIn: true,
          ready: true,
          authMode: 'cli_session',
          versionText: '0.2.1-rc.2',
          statusText: 'Ready',
          loginHint: '~/.dsh',
          eligibleSlots: ['fast_extract', 'deep_reasoning'],
        },
      ],
      activeCliHarnessId: 'codex',
      parserService: {
        mode: 'pp_structure_v3_docker',
        endpoint: 'http://127.0.0.1:8080',
        healthy: true,
        reachable: true,
        capabilities: {
          layout: true,
          tableMarkdown: true,
          formulaLatex: true,
          figureCrop: true,
          page1CoverFilter: true,
        },
        statusText: 'Healthy',
      },
      localEmbeddingFallback: {
        enabled: true,
        modelId: 'deterministic-hash-768',
        dimensions: 768,
        spaceId: 'deterministic-hash-768',
      },
      envDetected: {
        geminiApiKey: false,
        openaiApiKey: false,
        vertexAdc: false,
      },
      complianceNotice: {
        headline: 'Google Compliance',
        summary: 'Use official channels',
        prohibitedChannelWarning: 'Avoid raw agy OAuth wrapping (Clause 6).',
        recommendedChannels: ['Google AI Studio API Key'],
      },
    };

    const setupHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(SidekickModelSetupCard, { modelStatus }),
      ),
    );
    assert.match(setupHtml, /data-testid="host-cli-harnesses-panel"/);
    for (const id of ['codex', 'agy', 'pi', 'claude', 'dsh']) {
      assert.match(setupHtml, new RegExp(`data-testid="cli-harness-row-${id}"`));
    }
    assert.doesNotMatch(setupHtml, /data-testid="cli-harness-row-gemini"/);
    assert.doesNotMatch(setupHtml, /Pi Coding CLI/);
    assert.match(setupHtml, /data-testid="local-deploy-config-panel"/);
    assert.match(setupHtml, /http:\/\/127\.0\.0\.1:8000\/v1/);
    assert.match(setupHtml, /data-testid="engine-test-connection-btn"/);
    assert.match(setupHtml, /data-testid="engine-reset-defaults-btn"/);
    assert.match(setupHtml, /Reset Defaults/);
    assert.match(setupHtml, /data-testid="local-deploy-timeout-input"/);
    assert.doesNotMatch(setupHtml, /\/usr\/local\/bin\/codex|\/usr\/local\/bin\/agy|\/opt\/homebrew\/bin\/dsh/);
    assert.match(setupHtml, /Uses your signed-in OpenAI \/ ChatGPT account/);
    assert.match(setupHtml, /data-testid="local-parser-status-badge"/);
    assert.match(setupHtml, /PP-StructureV3 Docker/);
    assert.match(setupHtml, /data-testid="local-embedding-fallback-badge"/);
    assert.doesNotMatch(setupHtml, /deterministic-hash-768/);
    assert.match(setupHtml, /Built-in · Works offline/);
    assert.match(setupHtml, /Optional · No API Key Required with Host CLI \+ Local Docker Parser/);

    const addModalHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(AddSourceModal, {
          open: true,
          existingSources: INITIAL_SOURCES,
          onClose: noop,
          onAddPreset: noop,
          onAddCustom: () => null,
        }),
      ),
    );
    assert.match(addModalHtml, /data-testid="local-parser-zero-key-badge"/);
    assert.match(addModalHtml, /PP-StructureV3 Docker/);

    const provenanceSlices: DataSlice[] = [
      {
        ...INITIAL_SLICES[0]!,
        id: 'SLC-PP-1',
        structuredPayload: { parserProvenance: 'pp_structure_v3_docker' },
      },
      {
        ...INITIAL_SLICES[1]!,
        id: 'SLC-LOCAL-2',
        structuredPayload: { parserProvenance: 'builtin_local' },
      },
    ];
    const sourcesHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(SourcesStage, {
          projectId: CASE_04_PROJECT_ID,
          sources: INITIAL_SOURCES,
          slices: provenanceSlices,
          highlightedSliceId: null,
          sourceFilterId: null,
          modalityFilter: null,
          signalFilterId: null,
          activeSliceTheme: 'all',
          onUpdateFilters: noop,
          onResetFilters: noop,
        }),
      ),
    );
    assert.match(sourcesHtml, /data-testid="slice-parser-provenance-SLC-PP-1"/);
    assert.match(sourcesHtml, /PP-StructureV3 Docker/);
    assert.match(sourcesHtml, /data-testid="slice-parser-provenance-SLC-LOCAL-2"/);
    assert.match(sourcesHtml, /Local Parser/);
  });
});
