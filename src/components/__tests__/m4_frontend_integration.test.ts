import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  CASE_04_PROJECT_ID,
  CASE_04_THEMES,
  CASE_DOSSIER_TITLE,
  INITIAL_SLICES,
  INITIAL_SOURCES,
  type AgentMessage,
  type DataSlice,
  type GeneratedArtifact,
  type OntologyLensConfig,
  type ProjectSource,
  type ProjectThemeItem,
} from '../../domain/data';
import type {
  ModelOnboardingStatus,
  ProjectSummary,
  SidekickSseEvent,
} from '../../domain/apiTypes';
import { computeSliceDistribution } from '../../domain/distribution';
import {
  createInitialStudioState,
  deriveKnowledgeGraph,
} from '../../domain/workspace';

import {
  ApiHttpError,
  ModelNotConfiguredApiError,
  activateProject,
  createProject,
  deleteProject,
  downloadArtifactMarkdown,
  fetchArtifactMarkdown,
  getBootstrap,
  getCodexStatus,
  getModelStatus,
  isModelNotConfiguredError,
  parseSseStream,
  patchCuration,
  setApiBaseUrl,
  streamSidekick,
  switchOntologyLens,
  testModelProvider,
  updateModelBindings,
  uploadSourceFile,
  upsertModelProvider,
} from '../../api/client';
import {
  clampSegmentTime,
  computeSegmentProgressPct,
  createMediaSegmentController,
  resolveSliceSegmentRange,
  resolveSourceMediaUrl,
  type MediaElementLike,
} from '../../hooks/useMediaSegmentPlayer';
import { TopNav } from '../TopNav';
import { SidekickModelSetupCard } from '../SidekickModelSetupCard';
import { AddSourceModal, inferModalityFromFile } from '../AddSourceModal';
import {
  SliceDistributionChart,
  getThemeAccentDotClass,
} from '../SliceDistributionChart';
import { SourcesStage } from '../SourcesStage';
import { OntologyStage } from '../OntologyStage';
import {
  GraphStudioStage,
  edgeNatureTag,
  isTensionOrHypothesis,
  resolveEdgeNature,
  resolveGraphNodeCoords,
} from '../GraphStudioStage';
import { AgentRail } from '../AgentRail';
import { PluginConnectModal } from '../PluginConnectModal';
import { LocaleProvider } from '../../domain/i18n';
import {
  localizeProjectsForLocale,
  localizeStudioStateForLocale,
  toCanonicalCase04SignalId,
} from '../../domain/case04En';
import App, {
  computeMonotonicSeq,
  mintUniqueMessageId,
} from '../../App';

const noop = () => {};

function buildMockModelStatus(
  overrides?: Partial<ModelOnboardingStatus>,
): ModelOnboardingStatus {
  return {
    configured: false,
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
        providerId: 'prov-codex',
        providerKind: 'codex_cli',
        providerLabel: 'Local Codex CLI',
        modelId: 'gpt-5-codex',
        configured: true,
      },
      deep_reasoning: {
        slot: 'deep_reasoning',
        providerId: 'prov-codex',
        providerKind: 'codex_cli',
        providerLabel: 'Local Codex CLI',
        modelId: 'gpt-5-codex',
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
        id: 'prov-gemini',
        kind: 'gemini_api',
        label: 'Google AI Studio',
        baseUrl: null,
        hasApiKey: true,
        maskedApiKey: '••••9a1f',
        defaultModel: 'gemini-2.5-flash',
        extraConfig: {},
        enabled: true,
        eligibleSlots: [
          'multimodal_ingest',
          'fast_extract',
          'deep_reasoning',
          'embedding',
        ],
        lastTestedAt: null,
        lastTestOk: true,
      },
      {
        id: 'prov-codex',
        kind: 'codex_cli',
        label: 'Local Codex CLI',
        baseUrl: null,
        hasApiKey: false,
        maskedApiKey: null,
        defaultModel: 'gpt-5-codex',
        extraConfig: {},
        enabled: true,
        eligibleSlots: ['fast_extract', 'deep_reasoning'],
        lastTestedAt: null,
        lastTestOk: true,
      },
    ],
    codexCli: {
      installed: true,
      loggedIn: true,
      authMode: 'chatgpt',
      statusText: 'Logged in using ChatGPT Plus subscription',
      eligibleSlots: ['fast_extract', 'deep_reasoning'],
      loginHint: 'Run `codex login` in terminal.',
    },
    envDetected: {
      geminiApiKey: false,
      openaiApiKey: false,
      vertexAdc: false,
    },
    complianceNotice: {
      headline: 'Google Official Subscription & OAuth Compliance Notice',
      summary: 'Use official developer API credentials.',
      prohibitedChannelWarning:
        'Personal consumer Google One AI Pro / AI Ultra subscriptions migrated to closed `agy` OAuth; third-party wrapping violates Clause 6 (account suspension risk / 防封号提示).',
      recommendedChannels: [
        'Google AI Studio API Key',
        'Vertex AI ADC',
        'Google Cloud Credits',
      ],
    },
    ...overrides,
  };
}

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

// ============================================================================
// Suite 1: src/api/client.ts SSE Parser, Multi-Chunk UTF-8 Splits & REST / 428
// ============================================================================
describe('Suite 1 — src/api/client.ts SSE Parser & REST Client', () => {
  it('1.1 reconstructs multi-byte CJK UTF-8 characters split mid-codepoint across raw chunks', async () => {
    const cjkDelta = '从聚焦切片归纳研究透镜 · 东巷 #07 继电器异响';
    const rawFrame =
      `event: token_delta\r\n` +
      `data: ${JSON.stringify({ delta: cjkDelta })}\r\n\r\n`;
    const fullBytes = new TextEncoder().encode(rawFrame);

    // Locate the first 3-byte UTF-8 sequence (0xE4 0xBB 0x8E = '从') and split inside it
    const cjkStart = fullBytes.findIndex((b) => b === 0xe4);
    assert.ok(cjkStart > 0, 'Expected 0xE4 lead byte in encoded SSE frame');

    const chunk1 = fullBytes.subarray(0, cjkStart + 1); // ends right after 0xE4!
    const chunk2 = fullBytes.subarray(cjkStart + 1, cjkStart + 5); // mid-codepoint continuation
    const chunk3 = fullBytes.subarray(cjkStart + 5);
    const finalFrame = `event: message_final\ndata: ${JSON.stringify({
      message: { id: 'MSG-SSE-UTF8', role: 'agent', timestamp: '22:55', text: cjkDelta },
      workspace: createInitialStudioState(),
    })}\n\n`;

    const deltas: string[] = [];

    await withTestServer(
      (_req, res) => {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.write(Buffer.from(chunk1));
        setTimeout(() => {
          res.write(Buffer.from(chunk2));
          setTimeout(() => {
            res.end(Buffer.concat([chunk3, Buffer.from(finalFrame)]));
          }, 5);
        }, 5);
      },
      async () => {
        await streamSidekick(
          CASE_04_PROJECT_ID,
          { prompt: '归纳透镜', stage: 'ontology' },
          {
            onTokenDelta: (p) => deltas.push(p.delta),
          },
        );
      },
    );

    assert.equal(deltas.join(''), cjkDelta);
    assert.ok(!deltas.join('').includes('\uFFFD'), 'Zero replacement chars');
  });

  it('1.2 handles CRLF split across chunk boundaries (pendingCR), comments, BOM, and multi-line data', async () => {
    const encoder = new TextEncoder();
    const comments: string[] = [];
    const deltas: string[] = [];

    // Chunk 1 ends on `\r` right after `event: token_delta`; Chunk 2 starts with `\n`!
    const rawParts = [
      '\uFEFF: heartbeat 1\r\nevent: token_delta\r',
      '\ndata: {"delta":\r\n',
      'data: "multi-line ok"}\r',
      '\n\r',
      '\n: keep-alive\n\nevent: token_delta\ndata: {"delta":"-tail"}',
    ];

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of rawParts) {
          controller.enqueue(encoder.encode(part));
        }
        controller.close();
      },
    });

    await parseSseStream(stream, {
      onComment: (c) => comments.push(c),
      onTokenDelta: (d) => deltas.push(d.delta),
    });

    assert.deepEqual(comments, ['heartbeat 1', 'keep-alive']);
    assert.deepEqual(deltas, ['multi-line ok', '-tail']);
  });

  it('1.3 dispatches all 7 typed SSE events in order and supports AbortController cancellation', async () => {
    const ws = createInitialStudioState();
    const finalMsg: AgentMessage = {
      id: 'MSG-SSE-1',
      role: 'agent',
      timestamp: '22:55',
      text: 'Completed 3-lens induction.',
    };

    const receivedEvents: SidekickSseEvent['event'][] = [];

    await withTestServer(
      (req, res) => {
        if (req.url?.includes('abort-test')) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(
            `event: step_plan\ndata: ${JSON.stringify({ steps: ['Step 1'], skillChain: ['curation-scoper'] })}\n\n`,
          );
          // Keep open until client aborts
          req.on('close', () => res.end());
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const frames: Array<[string, unknown]> = [
          [
            'step_plan',
            {
              steps: ['Induce lenses', 'Extract shared KG'],
              skillChain: ['ontology-architect', 'kg-extractor-resolver'],
            },
          ],
          [
            'step_progress',
            {
              activeStepIdx: 1,
              stepLabel: 'Extract shared KG',
              skill: 'kg-extractor-resolver',
            },
          ],
          ['token_delta', { delta: 'Synthesizing...' }],
          ['state_patch', { workspace: ws }],
          [
            'page_update',
            { stage: 'ontology', summary: 'Induced 3 candidate lenses' },
          ],
          ['message_final', { message: finalMsg, workspace: ws }],
          ['error', { code: 'WARN_TEST', message: 'Non-fatal check' }],
        ];
        for (const [ev, payload] of frames) {
          res.write(`event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`);
        }
        res.end();
      },
      async () => {
        await streamSidekick(
          CASE_04_PROJECT_ID,
          {
            prompt: 'Induce lenses',
            stage: 'ontology',
            explicitAction: { kind: 'induce_lenses' },
          },
          {
            onEvent: (evt) => receivedEvents.push(evt.event),
          },
        );

        assert.deepEqual(receivedEvents, [
          'step_plan',
          'step_progress',
          'token_delta',
          'state_patch',
          'page_update',
          'message_final',
          'error',
        ]);

        // Test AbortController mid-stream cancellation
        const abortCtrl = new AbortController();
        await assert.rejects(
          () =>
            streamSidekick(
              'abort-test',
              { prompt: 'Slow task', stage: 'sources' },
              {
                onStepPlan: () => {
                  abortCtrl.abort();
                },
              },
              abortCtrl.signal,
            ),
          (err: unknown) => (err as { name?: string })?.name === 'AbortError',
        );
      },
    );
  });

  it('reports a missing or interrupted Sidekick event stream as an error', async () => {
    const request = { prompt: 'Draft a brief', stage: 'studio' } as const;
    const events: string[] = [];
    await withTestServer(
      (req, res) => {
        if (req.url?.includes('no-stream')) {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end('event: token_delta\ndata: {"delta":"Drafting..."}\n\n');
      },
      async () => {
        await assert.rejects(
          streamSidekick('no-stream', request, {}),
          /returned no event stream/,
        );
        await assert.rejects(
          streamSidekick('interrupted', request, {
            onTokenDelta: ({ delta }) => events.push(delta),
          }),
          /interrupted before the final response/,
        );
      },
    );
    assert.deepEqual(events, ['Drafting...']);
  });

  it('1.4 handles multipart upload HTTP 428 ModelNotConfiguredApiError and core REST endpoints', async () => {
    const mockStatus = buildMockModelStatus();
    const ws = createInitialStudioState();
    let capturedContentType = '';
    let capturedMultipartBody = '';

    await withTestServer(
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const bodyStr = Buffer.concat(chunks).toString('utf8');
          const url = req.url ?? '';

          if (url.endsWith('/sources/upload') && req.method === 'POST') {
            capturedContentType = String(req.headers['content-type'] ?? '');
            capturedMultipartBody = bodyStr;
            res.writeHead(428, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                errorCode: 'MODEL_NOT_CONFIGURED',
                requiredSlot: 'multimodal_ingest',
                message: 'Bind multimodal_ingest before uploading audio.',
                modelStatus: mockStatus,
              }),
            );
            return;
          }

          if (url === '/api/bootstrap' && req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                projects: [],
                activeProjectId: CASE_04_PROJECT_ID,
                workspace: ws,
                modelStatus: mockStatus,
              }),
            );
            return;
          }

          if (url === '/api/projects' && req.method === 'POST') {
            const parsed = JSON.parse(bodyStr) as { title: string };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                project: {
                  id: 'proj-new',
                  title: parsed.title,
                  description: '',
                  caseDossierTitle: parsed.title,
                  isCase04Seed: false,
                  isActive: true,
                  activeStage: 'sources',
                  sourceCount: 0,
                  sliceCount: 0,
                  nodeCount: 0,
                  edgeCount: 0,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                },
                workspace: { ...ws, projectId: 'proj-new', isCase04Seed: false },
              }),
            );
            return;
          }

          if (url.endsWith('/activate') && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({ activeProjectId: 'proj-new', workspace: ws }),
            );
            return;
          }

          if (url.startsWith('/api/projects/') && req.method === 'DELETE') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                activeProjectId: CASE_04_PROJECT_ID,
                workspace: ws,
              }),
            );
            return;
          }

          if (url.endsWith('/curation') && req.method === 'PATCH') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ workspace: ws }));
            return;
          }

          if (url.endsWith('/ontology/lens') && req.method === 'POST') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ workspace: ws, elapsedMs: 3 }));
            return;
          }

          if (url === '/api/models/status') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(mockStatus));
            return;
          }

          if (url === '/api/models/codex-status') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(mockStatus.codexCli));
            return;
          }

          if (
            url === '/api/models/providers' ||
            url === '/api/models/bindings'
          ) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ...mockStatus, configured: true }));
            return;
          }

          if (url === '/api/models/test') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                latencyMs: 42,
                message: '200 OK',
                detectedModels: ['gpt-4o'],
              }),
            );
            return;
          }

          if (url.endsWith('/artifacts/ART-1/markdown')) {
            res.writeHead(200, { 'Content-Type': 'text/markdown' });
            res.end('# Server Traced Deliverable\n');
            return;
          }

          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Not Found' }));
        });
      },
      async () => {
        const file = new File(
          [new Uint8Array([0x49, 0x44, 0x33])],
          'patrol.mp3',
          { type: 'audio/mpeg' },
        );

        await assert.rejects(
          () => uploadSourceFile(CASE_04_PROJECT_ID, file, 'Patrol Clip'),
          (err: unknown) => {
            assert.ok(err instanceof ApiHttpError);
            assert.ok(err instanceof ModelNotConfiguredApiError);
            assert.equal(isModelNotConfiguredError(err), true);
            assert.equal(err.status, 428);
            assert.equal(err.requiredSlot, 'multimodal_ingest');
            assert.equal(err.modelStatus?.codexCli.loggedIn, true);
            return true;
          },
        );
        assert.match(capturedContentType, /^multipart\/form-data;\s*boundary=/i);
        assert.match(capturedMultipartBody, /patrol\.mp3/);
        assert.match(capturedMultipartBody, /Patrol Clip/);

        const boot = await getBootstrap();
        assert.equal(boot.activeProjectId, CASE_04_PROJECT_ID);

        const created = await createProject({ title: 'Hospital Triage Study' });
        assert.equal(created.project.id, 'proj-new');

        const activated = await activateProject('proj-new');
        assert.equal(activated.activeProjectId, 'proj-new');

        const deleted = await deleteProject('proj-new');
        assert.equal(deleted.ok, true);

        const patched = await patchCuration(CASE_04_PROJECT_ID, {
          themeFilter: 'contradiction',
        });
        assert.equal(patched.workspace.slices.length, 11);

        const switched = await switchOntologyLens(
          CASE_04_PROJECT_ID,
          'safety',
        );
        assert.equal(switched.elapsedMs, 3);

        const status = await getModelStatus();
        assert.equal(status.configured, false);

        const codex = await getCodexStatus();
        assert.equal(codex.authMode, 'chatgpt');

        const upserted = await upsertModelProvider({
          kind: 'gemini_api',
          label: 'AI Studio',
          apiKey: 'test',
        });
        assert.equal(upserted.configured, true);

        const rebound = await updateModelBindings({
          bindings: [
            {
              slot: 'fast_extract',
              providerId: 'prov-gemini',
              modelId: 'gemini-2.5-flash',
            },
          ],
        });
        assert.equal(rebound.configured, true);

        const tested = await testModelProvider({
          kind: 'openai_compatible',
          baseUrl: 'https://api.openai.com/v1',
          modelId: 'gpt-4o',
        });
        assert.equal(tested.ok, true);
        assert.equal(tested.latencyMs, 42);

        const serverMd = await fetchArtifactMarkdown(
          CASE_04_PROJECT_ID,
          'ART-1',
        );
        assert.equal(serverMd, '# Server Traced Deliverable\n');

        const fallbackMd = await downloadArtifactMarkdown(
          CASE_04_PROJECT_ID,
          'MISSING-ID',
          '# Client Fallback\n',
        );
        assert.equal(fallbackMd, '# Client Fallback\n');
      },
    );
  });
});

// ============================================================================
// Suite 2: TopNav.tsx Project Capsule & Zero Settings Gear Invariant (F17)
// ============================================================================
describe('Suite 2 — TopNav.tsx Project Capsule & Zero Settings Gear Invariant', () => {
  const case04Summary: ProjectSummary = {
    id: CASE_04_PROJECT_ID,
    title: CASE_DOSSIER_TITLE,
    description: 'Seed project',
    caseDossierTitle: CASE_DOSSIER_TITLE,
    isCase04Seed: true,
    isActive: true,
    activeStage: 'sources',
    sourceCount: 5,
    sliceCount: 11,
    nodeCount: 7,
    edgeCount: 6,
    createdAt: '2026-06-18T00:00:00Z',
    updatedAt: '2026-06-18T00:00:00Z',
  };

  const secondSummary: ProjectSummary = {
    ...case04Summary,
    id: 'proj-metro-night',
    title: 'Metro Exit Wayfinding Study',
    isCase04Seed: false,
    isActive: false,
    sourceCount: 2,
    sliceCount: 6,
  };

  it('2.1 renders project switcher capsule, project list, create input, JSON export, conditional delete, and ZERO settings icons', () => {
    const htmlMulti = renderToStaticMarkup(
      React.createElement(TopNav, {
        stage: 'sources',
        onSelectStage: noop,
        onOpenAddSource: noop,
        projects: [case04Summary, secondSummary],
        activeProjectId: case04Summary.id,
        defaultProjectMenuOpen: true,
        onDeleteProject: noop,
      }),
    );

    assert.match(htmlMulti, /FieldNotes/);
    assert.match(htmlMulti, /data-testid="project-switcher-trigger"/);
    assert.match(htmlMulti, /data-testid="project-switcher-menu"/);
    assert.match(htmlMulti, /东巷夜间出行与照明审计/);
    assert.doesNotMatch(htmlMulti, /案例\s*#04/);
    assert.match(htmlMulti, /Metro Exit Wayfinding Study/);
    assert.match(htmlMulti, /data-testid="new-project-input"/);
    assert.match(htmlMulti, /data-testid="project-export-btn"/);
    assert.match(htmlMulti, /data-testid="project-delete-proj-metro-night"/);

    // 4-stage navigation preserved (01 线索整理 .. 04 综合成果)
    assert.match(htmlMulti, /线索整理/);
    assert.match(htmlMulti, /本体框架/);
    assert.match(htmlMulti, /知识图谱/);
    assert.match(htmlMulti, /综合成果/);

    // R3 INVARIANT: Standalone icon-only ⚙ settings button + 6px status dot (no text pill, no 5-dot bar)
    assert.match(htmlMulti, /data-testid="topnav-settings-btn"/);
    assert.match(htmlMulti, /data-testid="topnav-settings-status-dot"/);
    assert.match(
      htmlMulti,
      /data-testid="topnav-settings-status-dot"[^>]*style="background-color:#16A34A"[^>]*title="AI 设置 · AI 引擎 · 已就绪"/,
    );
    assert.equal(/topnav-plugin-connect-btn|dock-cli-switch-|sidekick-cli-harness-switcher/.test(htmlMulti), false);

    // Disconnected status dot renders #9AA1AE with engine & status title/aria-label
    const disconnectedNavHtml = renderToStaticMarkup(
      React.createElement(TopNav, {
        stage: 'sources',
        onSelectStage: noop,
        onOpenAddSource: noop,
        modelConfigured: false,
        modelStatus: {
          configured: false,
          allSlotsConfigured: false,
          activeCliHarnessId: 'codex',
          cliHarnesses: [
            {
              id: 'codex',
              providerKind: 'codex_cli',
              displayName: 'Codex',
              binaryName: 'codex',
              binaryPath: '/usr/local/bin/codex',
              installed: true,
              loggedIn: false,
              ready: false,
              authMode: 'none',
              statusText: '未登录',
              loginHint: '',
              eligibleSlots: ['fast_extract', 'deep_reasoning'],
            },
          ],
          slots: {} as never,
          providers: [],
          codexCli: {
            installed: true,
            loggedIn: false,
            authMode: 'none',
            statusText: '未登录',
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
        },
        projects: [case04Summary],
        activeProjectId: case04Summary.id,
      }),
    );
    assert.match(
      disconnectedNavHtml,
      /data-testid="topnav-settings-btn"[^>]*aria-label="AI 设置 · Codex · 未连接"[^>]*title="AI 设置 · Codex · 未连接"/,
    );
    assert.match(
      disconnectedNavHtml,
      /data-testid="topnav-settings-status-dot"[^>]*style="background-color:#9AA1AE"/,
    );

    // Single-project state still allows deleting the last project and exposes return-to-hub entries
    const htmlSingle = renderToStaticMarkup(
      React.createElement(TopNav, {
        stage: 'ontology',
        onSelectStage: noop,
        onOpenAddSource: noop,
        projects: [case04Summary],
        activeProjectId: case04Summary.id,
        defaultProjectMenuOpen: true,
        onDeleteProject: noop,
        onReturnToHub: noop,
      }),
    );
    assert.match(htmlSingle, /data-testid="project-delete-case-04-east-alley"/);
    assert.match(htmlSingle, /data-testid="topnav-return-hub-btn"/);
    assert.match(htmlSingle, /data-testid="project-menu-return-hub-btn"/);
  });
});

// ============================================================================
// Suite 3: SidekickModelSetupCard.tsx Compliance & 4-Slot Guardrails (F21)
// ============================================================================
describe('Suite 3 — SidekickModelSetupCard.tsx Compliance & 4-Slot Guardrails', () => {
  it('3.1 renders all 4 slots, Google Clause 6 agy OAuth warning, Codex CLI slot restrictions, and OpenAI baseURL tester', () => {
    const html = renderToStaticMarkup(
      React.createElement(SidekickModelSetupCard, {
        modelStatus: buildMockModelStatus(),
        requiredSlot: 'multimodal_ingest',
      }),
    );

    // All 4 task capability slots
    for (const slot of [
      'multimodal_ingest',
      'fast_extract',
      'deep_reasoning',
      'embedding',
    ]) {
      assert.match(html, new RegExp(`data-testid="model-slot-${slot}"`));
    }
    assert.match(html, /需配置研究环节：.*multimodal_ingest/);

    // Channel 1: Google Clause 6 `agy` OAuth compliance warning + compliant paths
    assert.match(html, /data-testid="google-agy-compliance-warning"/);
    assert.match(html, /agy/);
    assert.match(html, /Clause 6/i);
    assert.match(html, /account suspension|封禁|封号/i);
    assert.match(html, /Google AI Studio API Key/);
    assert.match(html, /Vertex AI ADC/);
    assert.match(html, /Google Cloud Credits/);

    // Channel 2: Codex CLI selectable ONLY on fast_extract & deep_reasoning, disabled on multimodal_ingest & embedding
    assert.equal(
      /<input[^>]*id="fn-codex-slot-fast"[^>]*disabled/.test(html),
      false,
    );
    assert.equal(
      /<input[^>]*id="fn-codex-slot-deep"[^>]*disabled/.test(html),
      false,
    );
    assert.equal(
      /<input[^>]*id="fn-codex-slot-multimodal"[^>]*disabled/.test(html),
      true,
    );
    assert.equal(
      /<input[^>]*id="fn-codex-slot-embedding"[^>]*disabled/.test(html),
      true,
    );

    // Also verify codex_cli <option> is disabled inside multimodal_ingest & embedding <select>
    assert.match(
      html,
      /<option value="prov-codex" disabled="">Local Codex CLI（不可用 · 仅限文本）<\/option>/,
    );

    // Channel 3: OpenAI-Compatible baseURL + Test Connection button
    assert.match(html, /data-testid="openai-base-url-input"/);
    assert.match(html, /data-testid="test-openai-provider-btn"/);
  });
});

// ============================================================================
// Suite 4: AddSourceModal.tsx Drag-and-Drop Upload, Presets & Slicing Banner
// ============================================================================
describe('Suite 4 — AddSourceModal.tsx Multimodal Upload & Preset Gating', () => {
  it('4.1 infers modalities accurately, gates Case #04 presets by isCase04Seed, and renders Curate-First slicing progress', () => {
    assert.equal(
      inferModalityFromFile({ name: 'audit.pdf', type: 'application/pdf' }),
      'document',
    );
    assert.equal(
      inferModalityFromFile({ name: 'memo.mp3', type: 'audio/mpeg' }),
      'audio',
    );
    assert.equal(
      inferModalityFromFile({ name: 'site.webp', type: 'image/webp' }),
      'image',
    );
    assert.equal(
      inferModalityFromFile({ name: 'walk.mp4', type: 'video/mp4' }),
      'video',
    );
    assert.equal(
      inferModalityFromFile({ name: 'script.exe', type: 'application/octet-stream' }),
      null,
    );

    const htmlCase04 = renderToStaticMarkup(
      React.createElement(AddSourceModal, {
        open: true,
        existingSources: INITIAL_SOURCES,
        isCase04Seed: true,
        defaultUploading: true,
        onClose: noop,
        onAddPreset: noop,
        onAddCustom: () => null,
      }),
    );

    assert.match(htmlCase04, /data-testid="add-source-tab-upload"/);
    assert.match(htmlCase04, /data-testid="add-source-tab-custom"/);
    assert.match(htmlCase04, /data-testid="add-source-tab-presets"/);
    assert.match(
      htmlCase04,
      /accept="\.pdf,\.mp3,\.wav,\.m4a,\.ogg,\.jpg,\.jpeg,\.png,\.webp,\.mp4,\.mov,\.webm,\.txt,\.md"/,
    );
    assert.match(htmlCase04, /data-testid="stage01-slicing-progress"/);
    assert.match(htmlCase04, /先整理后建构/);

    const htmlCustomProj = renderToStaticMarkup(
      React.createElement(AddSourceModal, {
        open: true,
        existingSources: [],
        isCase04Seed: false,
        onClose: noop,
        onAddPreset: noop,
        onAddCustom: () => null,
      }),
    );

    assert.match(htmlCustomProj, /data-testid="add-source-tab-upload"/);
    assert.equal(/data-testid="add-source-tab-presets"/.test(htmlCustomProj), false);
  });
});

// ============================================================================
// Suite 5: SliceDistributionChart.tsx & SourcesStage.tsx Dynamic Themes & Media
// ============================================================================
describe('Suite 5 — SliceDistributionChart & SourcesStage Dynamic Themes & Anchors', () => {
  it('5.1 preserves 100% Case #04 theme labels and takeaway subtitles', () => {
    const sigDist = computeSliceDistribution({
      sources: INITIAL_SOURCES,
      slices: INITIAL_SLICES,
      sourceFilterId: null,
      mode: 'signals',
    });
    const themeDist = computeSliceDistribution({
      sources: INITIAL_SOURCES,
      slices: INITIAL_SLICES,
      sourceFilterId: null,
      mode: 'themes',
      projectThemes: CASE_04_THEMES,
    });

    const html = renderToStaticMarkup(
      React.createElement(SliceDistributionChart, {
        signalDistribution: sigDist,
        themeDistribution: themeDist,
        selectedSignalId: null,
        activeViewTheme: 'all',
        projectThemes: CASE_04_THEMES,
        onSelectSignalCluster: noop,
        onSelectThemeCluster: noop,
      }),
    );

    assert.match(html, /报修与熄灯矛盾/);
    assert.match(html, /工单 #WO-612 记录 6 月 12 日已修复结单；6 月 16–18 日现场实测仍持续漆黑。/);
    assert.match(html, /夜间绕行轨迹/);
    assert.match(html, /居民在 21:00 后主动避开东巷路口，人流明显外溢至南街商铺溢光段。/);
    assert.match(html, /继电器与硬件状态/);
    assert.match(html, /R-04 光控继电器仅间歇咔嗒作响却未吸合；日间维修未执行夜间通电复检。/);
  });

  it('5.2 renders custom projectThemes, structured markdownTable/latex anchors, uploaded audio/photo mediaUrl, and blobless fallback', () => {
    const customThemes: ProjectThemeItem[] = [
      {
        id: 'th-thermal',
        slug: 'thermal-drift',
        label: 'Thermal Drift',
        takeaway: 'Transformer overheating after 22:00 peak load',
        description: 'Thermal overload slices',
        origin: 'agent',
      },
    ];

    const uploadedAudioSource: ProjectSource = {
      id: 'SRC-UP-AUD',
      title: 'Substation Hum Clip',
      filename: 'hum.wav',
      modality: 'audio',
      included: true,
      meta: 'WAV · 00:20',
      summary: 'Uploaded audio with real blob',
      dateRecorded: 'June 20, 2026',
      hasBlob: true,
    };

    const uploadedDocSource: ProjectSource = {
      id: 'SRC-UP-DOC',
      title: 'Load Audit PDF',
      filename: 'audit.pdf',
      modality: 'document',
      included: true,
      meta: 'PDF · 1 page',
      summary: 'Table and formula slice',
      dateRecorded: 'June 20, 2026',
    };

    const customSlices: DataSlice[] = [
      {
        id: 'SLC-TABLE-1',
        sourceId: 'SRC-UP-DOC',
        anchorId: 'ANC-1',
        anchorKind: 'table',
        method: 'Gemini Native PDF',
        locator: 'Page 1 · Table 1',
        headline: 'Substation Thermal Load Table',
        summary: 'Load spike after 22:00',
        fields: [],
        signals: ['22:00 Spike'],
        themes: ['thermal-drift'],
        boundary: 'Shows load current; does not isolate relay wear.',
        structuredPayload: {
          markdownTable: '| Hour | Load (A) |\n| --- | --- |\n| 22:00 | 48.5 |',
          latex: 'P_{loss} = I^2 R_{contact}',
        },
        focused: true,
      },
      {
        id: 'SLC-AUD-UP',
        sourceId: 'SRC-UP-AUD',
        anchorId: 'ANC-2',
        anchorKind: 'audio_segment',
        method: 'ASR + Event',
        locator: '00:05–00:18',
        headline: 'Audible Coil Buzz',
        summary: 'Buzzing contactor',
        fields: [],
        signals: ['22:00 Spike'],
        themes: ['thermal-drift'],
        boundary: 'Confirms acoustic buzz on-site.',
        audioRangeSec: [5, 18],
        focused: true,
      },
    ];

    const dotA = getThemeAccentDotClass('thermal-drift');
    const dotB = getThemeAccentDotClass('thermal-drift');
    assert.equal(dotA, dotB);

    const htmlUploaded = renderToStaticMarkup(
      React.createElement(SourcesStage, {
        projectId: 'proj-grid-2',
        sources: [uploadedDocSource, uploadedAudioSource],
        slices: customSlices,
        highlightedSliceId: 'SLC-TABLE-1',
        sourceFilterId: null,
        modalityFilter: null,
        signalFilterId: null,
        activeSliceTheme: 'all',
        activeThemeSlug: 'thermal-drift',
        projectThemes: customThemes,
        onUpdateFilters: noop,
        onResetFilters: noop,
      }),
    );

    assert.match(htmlUploaded, /Thermal Drift/);
    assert.match(htmlUploaded, /Transformer overheating after 22:00 peak load/);
    assert.match(htmlUploaded, /aria-pressed="true"/);
    assert.match(htmlUploaded, /data-testid="slice-table-SLC-TABLE-1"/);
    assert.match(htmlUploaded, /<table/);
    assert.match(htmlUploaded, /48\.5/);
    assert.match(htmlUploaded, /data-testid="slice-formula-SLC-TABLE-1"/);
    assert.match(htmlUploaded, /P_\{loss\} = I\^2 R_\{contact\}/);
    assert.match(
      htmlUploaded,
      /src="\/api\/projects\/proj-grid-2\/sources\/SRC-UP-AUD\/media"/,
    );

    // Blobless Case #04 SRC-03 must NOT render <audio> tag (uses fallback mode)
    const htmlCase04 = renderToStaticMarkup(
      React.createElement(SourcesStage, {
        projectId: CASE_04_PROJECT_ID,
        sources: INITIAL_SOURCES,
        slices: INITIAL_SLICES,
        highlightedSliceId: 'SLC-06',
        sourceFilterId: null,
        modalityFilter: null,
        signalFilterId: null,
        activeSliceTheme: 'all',
        onUpdateFilters: noop,
        onResetFilters: noop,
      }),
    );
    assert.equal(/<audio\b/.test(htmlCase04), false);
  });
});

// ============================================================================
// Suite 6: OntologyStage.tsx Cold-Start Card, Curate-First Gate & Dynamic Lenses
// ============================================================================
describe('Suite 6 — OntologyStage.tsx Cold-Start Card & Dynamic Lenses (F19)', () => {
  const emptyGraph = { nodes: [], edges: [] };

  it('6.1 enables primary induction CTA when focusedSliceCount > 0', () => {
    const html = renderToStaticMarkup(
      React.createElement(OntologyStage, {
        coldStart: true,
        activeLens: 'custom',
        activeLensId: null,
        lenses: [],
        isCase04Seed: false,
        activeSliceTheme: 'all',
        focusedSliceCount: 8,
        totalSliceCount: 10,
        sources: [],
        slices: [],
        entityTypes: [],
        relationTypes: [],
        previewGraph: emptyGraph,
        onApplyLens: noop,
        onInduceLenses: noop,
      }),
    );

    assert.match(html, /已就绪 8 \/ 10 条聚焦摘录/);
    assert.match(html, /从聚焦摘录归纳研究透镜/);
    assert.equal(
      /<button[^>]*data-testid="induce-lenses-btn"[^>]*\sdisabled(?:=""|\s|>)/.test(
        html,
      ),
      false,
    );
    assert.match(html, /待归纳透镜/);
  });

  it('6.2 disables induction CTA and renders Curate-First guardrail when focusedSliceCount === 0', () => {
    const html = renderToStaticMarkup(
      React.createElement(OntologyStage, {
        coldStart: true,
        activeLens: 'custom',
        activeLensId: null,
        lenses: [],
        isCase04Seed: false,
        activeSliceTheme: 'all',
        focusedSliceCount: 0,
        totalSliceCount: 0,
        sources: [],
        slices: [],
        entityTypes: [],
        relationTypes: [],
        previewGraph: emptyGraph,
        onApplyLens: noop,
        onInduceLenses: noop,
        onGotoCurate: noop,
      }),
    );

    assert.match(html, /当前 0 条聚焦摘录/);
    assert.equal(
      /<button[^>]*data-testid="induce-lenses-btn"[^>]*\sdisabled(?:=""|\s|>)/.test(
        html,
      ),
      true,
    );
    assert.match(html, /data-testid="curate-first-hint"/);
    assert.match(html, /data-testid="goto-curate-btn"/);
  });

  it('6.3 resolves dynamic non-preset workspace.lenses via activeLensId when activeLens === "custom"', () => {
    const customLenses: OntologyLensConfig[] = [
      {
        id: 'lens-alpha',
        slug: 'lens-alpha',
        name: 'Embodied Mobility Lens',
        shortLabel: 'Embodied Mobility',
        tagline: 'Tracks lived pedestrian detours and sensory cues.',
        description: 'Tracks lived pedestrian detours and sensory cues.',
        origin: 'agent',
        entityTypes: [
          {
            id: 'ET-1',
            name: 'Commuter',
            color: 'lapis',
            description: 'Nighttime walker',
            examples: 'Lin',
            origin: 'agent',
          },
        ],
        relationTypes: [],
      },
      {
        id: 'lens-beta',
        slug: 'lens-beta',
        name: 'Grid Accountability Lens',
        shortLabel: 'Grid Accountability',
        tagline: 'Isolates procedural sign-off blindspots.',
        description: 'Isolates procedural sign-off blindspots.',
        origin: 'agent',
        entityTypes: [
          {
            id: 'ET-2',
            name: 'Audit Ticket',
            color: 'amber',
            description: 'Work order',
            examples: '#WO-612',
            origin: 'agent',
          },
        ],
        relationTypes: [],
      },
      {
        id: 'lens-gamma',
        slug: 'lens-gamma',
        name: 'Acoustic Diagnostics Lens',
        shortLabel: 'Acoustic Diagnostics',
        tagline: 'Focuses on mechanical sound signatures.',
        description: 'Focuses on mechanical sound signatures.',
        origin: 'agent',
        entityTypes: [],
        relationTypes: [],
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(OntologyStage, {
        coldStart: false,
        activeLens: 'custom',
        activeLensId: 'lens-beta',
        lenses: customLenses,
        isCase04Seed: false,
        activeSliceTheme: 'all',
        focusedSliceCount: 6,
        totalSliceCount: 6,
        sources: [],
        slices: [],
        entityTypes: customLenses[1]!.entityTypes,
        relationTypes: [],
        previewGraph: emptyGraph,
        onApplyLens: noop,
      }),
    );

    assert.match(html, /Embodied Mobility/);
    assert.match(html, /Grid Accountability/);
    assert.match(html, /Acoustic Diagnostics/);
    assert.match(html, /Isolates procedural sign-off blindspots\./);
    assert.match(
      html,
      /<button[^>]*aria-pressed="true"[^>]*>Grid Accountability<\/button>/,
    );
  });
});

// ============================================================================
// Suite 7: GraphStudioStage.tsx Server Coords, Epistemic Edges & Zero Approval
// ============================================================================
describe('Suite 7 — GraphStudioStage.tsx Server Coordinates, Epistemic Edges & Zero Approval Clutter (F20)', () => {
  it('7.1 resolves 3-tier node coordinates (server layoutX/Y -> FIXED_COORDS -> non-overlapping bounded grid)', () => {
    const coords = resolveGraphNodeCoords([
      { id: 'n-server', layoutX: 260, layoutY: 190 },
      { id: 'n-oob', layoutX: -500, layoutY: 9999 },
      { id: 'node-lamp-07', layoutX: Number.NaN, layoutY: undefined },
      ...Array.from({ length: 8 }, (_, idx) => ({ id: `n-grid-${idx}` })),
    ]);

    assert.deepEqual(coords.get('n-server'), { x: 260, y: 190 });
    assert.deepEqual(coords.get('n-oob'), { x: 104, y: 454 });
    assert.deepEqual(coords.get('node-lamp-07'), { x: 470, y: 265 });

    const serverPositions = [
      { id: 'left', layoutX: 90, layoutY: 142.25 },
      { id: 'left-inner', layoutX: 280, layoutY: 142.25 },
      { id: 'right-inner', layoutX: 660, layoutY: 142.25 },
      { id: 'right', layoutX: 850, layoutY: 142.25 },
    ];
    const rendered = resolveGraphNodeCoords(serverPositions);
    for (const { id, layoutX, layoutY } of serverPositions) {
      assert.deepEqual(rendered.get(id), { x: layoutX, y: layoutY });
    }

    const gridPoints: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < 8; i++) {
      const pt = coords.get(`n-grid-${i}`);
      assert.ok(pt);
      assert.ok(pt.x >= 104 && pt.x <= 836, `x=${pt.x} within [104, 836]`);
      assert.ok(pt.y >= 46 && pt.y <= 454, `y=${pt.y} within [46, 454]`);
      gridPoints.push(pt);
    }

    // Verify all 8 grid nodes have distinct coordinates
    const uniqueKeys = new Set(gridPoints.map((p) => `${p.x},${p.y}`));
    assert.equal(uniqueKeys.size, 8);
  });

  it('7.2 styles observed/confirmed edges solid vs tension/hypothesis edges amber dashed and renders node aliases', () => {
    // Explicit edgeNature: 'observed' overrides relationName 'CONTRADICTS'
    assert.equal(
      resolveEdgeNature({
        status: 'verified',
        relationName: 'CONTRADICTS',
        trustTier: 'routine',
        edgeNature: 'observed',
      }),
      'observed',
    );
    assert.equal(
      resolveEdgeNature({
        status: 'suggested',
        relationName: 'CAUSES',
        trustTier: 'high_stakes',
        edgeNature: 'confirmed',
      }),
      'observed',
    );
    assert.equal(
      isTensionOrHypothesis({
        status: 'verified',
        relationName: 'LINKED_TO',
        trustTier: 'routine',
        edgeNature: 'hypothesis',
      }),
      true,
    );
    assert.equal(
      edgeNatureTag({
        status: 'verified',
        relationName: 'LINKED_TO',
        trustTier: 'routine',
        edgeNature: 'tension',
      }),
      'Tension',
    );

    const baseState = createInitialStudioState();
    const graph = deriveKnowledgeGraph(baseState, true);

    // Override REL-05 (CONTRADICTS) to observed and REL-01 to hypothesis to prove edgeNature priority
    const customGraph = {
      nodes: graph.nodes.map((n) =>
        n.id === 'node-lamp-07'
          ? {
              ...n,
              layoutX: 312,
              layoutY: 224,
              aliases: ['Pole #07', 'Luminaire #07'],
            }
          : n,
      ),
      edges: graph.edges.map((e) => {
        if (e.id === 'REL-05') return { ...e, edgeNature: 'observed' as const };
        if (e.id === 'REL-01') return { ...e, edgeNature: 'hypothesis' as const };
        return e;
      }),
    };

    const collapsedHtml = renderToStaticMarkup(
      React.createElement(GraphStudioStage, {
        projectId: CASE_04_PROJECT_ID,
        graph: customGraph,
        sources: baseState.sources,
        slices: baseState.slices,
        selectedItemId: 'node-lamp-07',
        canvasFilter: null,
        exportTitle: 'Audit',
        exportMarkdown: '# Audit',
        onSelectGraphItem: noop,
        onChangeCanvasFilter: noop,
      }),
    );
    assert.equal(
      collapsedHtml.includes('data-testid="graph-floating-rolodex"'),
      false,
      'Direct Stage 03 entry must start collapsed without graph-floating-rolodex',
    );
    assert.match(collapsedHtml, /data-testid="graph-entity-search-input"/);

    const html = renderToStaticMarkup(
      React.createElement(GraphStudioStage, {
        projectId: CASE_04_PROJECT_ID,
        graph: customGraph,
        sources: baseState.sources,
        slices: baseState.slices,
        selectedItemId: 'node-lamp-07',
        initialRolodexOpen: true,
        canvasFilter: null,
        exportTitle: 'Audit',
        exportMarkdown: '# Audit',
        onSelectGraphItem: noop,
        onChangeCanvasFilter: noop,
      }),
    );

    // Server layoutX/layoutY applied to node-lamp-07 with tightened circle+label hitbox (narrowed from legacy 186x62 to prevent neighbor occlusion)
    assert.match(
      html,
      /data-node-id="node-lamp-07" data-layout-x="312" data-layout-y="224"/,
    );
    assert.match(html, /data-node-hitbox="true"/);
    assert.match(html, /data-part="dot" cx="312" cy="224"/);

    // Aliases rendered inside Floating Rolodex
    assert.match(html, /data-testid="graph-floating-rolodex"/);
    assert.match(html, /别名：Pole #07、Luminaire #07/);

    // REL-05 promoted to observed -> NO stroke-dasharray inside its <g> group
    const rel05Match = html.match(
      /<g data-edge-id="REL-05" data-edge-nature="observed"[\s\S]*?<\/g>/,
    );
    assert.ok(rel05Match);
    assert.equal(/stroke-dasharray/.test(rel05Match[0]), false);

    // REL-01 marked hypothesis -> has stroke-dasharray="5 4" and stroke-[#B45309]
    const rel01Match = html.match(
      /<g data-edge-id="REL-01" data-edge-nature="hypothesis"[\s\S]*?<\/g>/,
    );
    assert.ok(rel01Match);
    assert.match(rel01Match[0], /stroke-dasharray="5 4"/);
    assert.match(rel01Match[0], /stroke-\[#B45309\]/);
  });

  it('7.3 enforces ZERO approval/accept/reject/verify/dismiss buttons anywhere in GraphStudioStage', () => {
    const baseState = createInitialStudioState();
    const graph = deriveKnowledgeGraph(baseState, true);

    for (const selectedItemId of ['REL-05', 'node-lamp-07']) {
      const html = renderToStaticMarkup(
        React.createElement(GraphStudioStage, {
          projectId: CASE_04_PROJECT_ID,
          graph,
          sources: baseState.sources,
          slices: baseState.slices,
          selectedItemId,
          canvasFilter: null,
          exportTitle: 'Audit',
          exportMarkdown: '# Audit',
          onSelectGraphItem: noop,
          onChangeCanvasFilter: noop,
        }),
      );

      const buttonLabels = [
        ...Array.from(
          html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/gi),
          (m) => m[1].replace(/<[^>]+>/g, ' ').trim(),
        ),
        ...Array.from(html.matchAll(/aria-label="([^"]*)"/gi), (m) => m[1]),
      ];

      for (const label of buttonLabels) {
        assert.equal(
          /\b(approve|accept|reject|verify|dismiss|promote)\b|采信|批准|驳回|拒绝/i.test(
            label,
          ),
          false,
          `Forbidden approval clutter found on GraphStudioStage control: "${label}"`,
        );
      }
    }
  });
});

// ============================================================================
// Suite 8: AgentRail.tsx & App.tsx Single-Instance Setup, SSE & Deliverables
// ============================================================================
describe('Suite 8 — AgentRail.tsx & App.tsx Inline Setup, SSE Progress & Versioned Deliverables (F21)', () => {
  it('8.1 renders at most ONE SidekickModelSetupCard instance, live SSE working state, and v1/v2 deliverable switcher', () => {
    const baseState = createInitialStudioState();
    const graph = deriveKnowledgeGraph(baseState, true);

    const v1Artifact: GeneratedArtifact = {
      id: 'ART-FW-V1',
      kind: 'framework',
      versionNo: 1,
      title: 'East Alley Framework',
      subtitle: 'v1 initial draft',
      generatedAtVersion: 1,
      groundedNodeCount: 7,
      groundedEdgeCount: 4,
      sections: [
        {
          heading: '1. Daytime Sign-Off Blindspot',
          takeaway: 'Ticket closed without dusk check',
          body: 'Detailed prose v1.',
          citedEdgeIds: ['REL-02'],
          citedNodeIds: ['node-lamp-07'],
        },
      ],
      evidenceGaps: [],
    };

    const v2Artifact: GeneratedArtifact = {
      ...v1Artifact,
      id: 'ART-FW-V2',
      versionNo: 2,
      parentArtifactId: 'ART-FW-V1',
      title: 'East Alley Framework (Hardware Focus)',
      subtitle: 'v2 refined draft',
    };

    const messages: AgentMessage[] = [
      {
        id: 'MSG-SETUP-OLD',
        role: 'agent',
        timestamp: '22:01',
        text: 'Initial model onboarding.',
        modelSetupCard: true,
      },
      {
        id: 'MSG-SETUP-NEW',
        role: 'agent',
        timestamp: '22:05',
        text: 'Updated model configuration card.',
        modelSetupCard: true,
      },
      {
        id: 'MSG-ART',
        role: 'agent',
        timestamp: '22:10',
        text: 'Synthesized v2 framework.',
        artifact: v2Artifact,
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(AgentRail, {
        projectId: CASE_04_PROJECT_ID,
        stage: 'studio',
        contextLabel: '03 Graph · 7 entities',
        messages,
        graph,
        open: true,
        modelSetupOpen: true,
        modelStatus: buildMockModelStatus(),
        artifactHistory: [v1Artifact, v2Artifact],
        workingState: {
          prompt: 'Run epistemic audit on R-04',
          steps: ['Load subgraph', 'Infer cross-source tensions'],
          activeStepIdx: 1,
          activeSkill: 'epistemic-auditor',
          streamingText: 'Found conflict between #WO-612 and June 18 audio…',
          pageUpdate: { stage: 'studio', summary: 'Added 1 hypothesis edge' },
        },
        recentPageUpdate: null,
        onToggleOpen: noop,
        onSendMessage: noop,
        onTriggerAction: noop,
        onTraceGraphItem: noop,
        onTriggerGapAction: noop,
        onRewriteArtifactSection: noop,
        onExportProjectJson: noop,
      }),
    );

    // Strictly ONE SidekickModelSetupCard in DOM despite 2 modelSetupCard messages
    const setupMatches = html.match(
      /data-testid="sidekick-model-setup-card"/g,
    );
    assert.equal(setupMatches?.length, 1);

    // Live SSE progress, active skill badge, and token_delta streaming text
    assert.match(html, /epistemic-auditor/);
    assert.match(html, /Found conflict between #WO-612 and June 18 audio/);
    assert.match(html, /已更新 · Added 1 hypothesis edge/);

    // Versioned deliverable v1/v2 selector + server Markdown link + section Rewrite
    assert.match(html, /data-testid="deliverable-version-v1"/);
    assert.match(html, /data-testid="deliverable-version-v2"/);
    assert.match(
      html,
      /href="\/api\/projects\/case-04-east-alley\/artifacts\/ART-FW-V2\/markdown"/,
    );
    assert.match(html, /data-testid="rewrite-section-btn-0"/);

    // Full <App /> SSR render succeeds with zero window/document crashes
    const appHtml = renderToStaticMarkup(React.createElement(App));
    assert.match(appHtml, /FieldNotes/);
    assert.match(appHtml, /研究工作区/);
  });
});

// ============================================================================
// Suite 9: useMediaSegmentPlayer.ts HTTP 206 Range Bounds & Blobless Fallback
// ============================================================================
describe('Suite 9 — useMediaSegmentPlayer.ts Range Segment Bounds & Fallback (F18 / F20)', () => {
  function createMockMediaElement() {
    const listeners = new Map<string, Set<() => void>>();
    let playCalls = 0;
    let pauseCalls = 0;

    const el: MediaElementLike & {
      playCalls: () => number;
      pauseCalls: () => number;
      listenerCount: () => number;
      emit: (type: string) => void;
    } = {
      src: '',
      currentTime: 0,
      paused: true,
      readyState: 4,
      play() {
        playCalls += 1;
        this.paused = false;
      },
      pause() {
        pauseCalls += 1;
        this.paused = true;
      },
      addEventListener(type, fn) {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      playCalls: () => playCalls,
      pauseCalls: () => pauseCalls,
      listenerCount: () => {
        let total = 0;
        for (const set of listeners.values()) total += set.size;
        return total;
      },
      emit(type: string) {
        for (const fn of Array.from(listeners.get(type) ?? [])) {
          fn();
        }
      },
    };
    return el;
  }

  it('9.1 resolves media URLs and enforces [startSec, endSec] seek, auto-pause, and listener cleanup on Range streams', () => {
    const seedAudio = INITIAL_SOURCES.find((s) => s.id === 'SRC-03')!;
    const seedVideo = INITIAL_SOURCES.find((s) => s.id === 'SRC-05')!;
    assert.equal(resolveSourceMediaUrl(seedAudio, CASE_04_PROJECT_ID), null);
    assert.equal(resolveSourceMediaUrl(seedVideo, CASE_04_PROJECT_ID), null);

    const uploadedSource: ProjectSource = {
      ...seedAudio,
      id: 'SRC-BLOB-1',
      hasBlob: true,
    };
    assert.equal(
      resolveSourceMediaUrl(uploadedSource, 'proj-1'),
      '/api/projects/proj-1/sources/SRC-BLOB-1/media',
    );

    const slice = INITIAL_SLICES.find((sl) => sl.id === 'SLC-06')!; // [15, 29]
    assert.deepEqual(resolveSliceSegmentRange(slice), [15, 29]);
    assert.equal(clampSegmentTime(4, 15, 29), 15);
    assert.equal(clampSegmentTime(99, 15, 29), 29);
    assert.equal(computeSegmentProgressPct(22, 15, 29), 50);

    const ctrl = createMediaSegmentController({ projectId: 'proj-1' });
    const mockEl = createMockMediaElement();
    ctrl.registerMediaElement(slice.id, mockEl);

    ctrl.toggleSlice(slice, uploadedSource);
    assert.equal(ctrl.getState().mode, 'native');
    assert.equal(ctrl.getState().isPlaying, true);
    assert.equal(mockEl.src, '/api/projects/proj-1/sources/SRC-BLOB-1/media');
    assert.equal(mockEl.currentTime, 15);
    assert.equal(mockEl.playCalls(), 1);
    assert.equal(mockEl.listenerCount(), 4);

    // Cold metadata seek check
    mockEl.currentTime = 0;
    mockEl.emit('loadedmetadata');
    assert.equal(mockEl.currentTime, 15);

    // Manual seek clamping
    ctrl.seek(4);
    assert.equal(ctrl.getState().currentTime, 15);
    ctrl.seek(22);
    assert.equal(ctrl.getState().currentTime, 22);
    assert.equal(ctrl.getState().progressPct, 50);
    ctrl.seek(99);
    assert.equal(ctrl.getState().currentTime, 29);

    // Mid-segment timeupdate
    mockEl.currentTime = 20;
    mockEl.emit('timeupdate');
    assert.equal(ctrl.getState().currentTime, 20);
    assert.equal(ctrl.getState().isPlaying, true);

    // Reaching endSec auto-pauses and detaches listeners
    mockEl.currentTime = 29.1;
    mockEl.emit('timeupdate');
    assert.equal(mockEl.pauseCalls(), 1);
    assert.equal(mockEl.currentTime, 29);
    assert.equal(ctrl.getState().currentTime, 29);
    assert.equal(ctrl.getState().isPlaying, false);
    assert.equal(mockEl.listenerCount(), 0);

    ctrl.dispose();
    assert.equal(mockEl.listenerCount(), 0);
  });

  it('9.2 falls back cleanly for blobless seed sources and degrades gracefully on runtime media element error', () => {
    let pulseCount = 0;
    let intervalCreated = 0;
    let intervalCleared = 0;

    const ctrl = createMediaSegmentController({
      projectId: CASE_04_PROJECT_ID,
      triggerFallbackPulse: () => {
        pulseCount += 1;
      },
      setIntervalFn: () => {
        intervalCreated += 1;
        return 123 as unknown as ReturnType<typeof globalThis.setInterval>;
      },
      clearIntervalFn: () => {
        intervalCleared += 1;
      },
    });

    const seedAudio = INITIAL_SOURCES.find((s) => s.id === 'SRC-03')!;
    const slice = INITIAL_SLICES.find((sl) => sl.id === 'SLC-06')!; // [15, 29]

    ctrl.toggleSlice(slice, seedAudio);
    assert.equal(ctrl.getState().mode, 'fallback');
    assert.equal(ctrl.getState().currentTime, 15);
    assert.equal(pulseCount, 1);
    assert.equal(intervalCreated, 1);

    ctrl.tickFallback(5);
    assert.equal(ctrl.getState().currentTime, 20);
    assert.equal(ctrl.getState().isPlaying, true);

    ctrl.tickFallback(10);
    assert.equal(ctrl.getState().currentTime, 29);
    assert.equal(ctrl.getState().isPlaying, false);
    assert.equal(intervalCleared, 1);

    // Runtime media error on native element transitions to fallback
    const brokenBlobSource: ProjectSource = {
      ...seedAudio,
      id: 'SRC-BROKEN',
      hasBlob: true,
    };
    const brokenEl = createMockMediaElement();
    ctrl.registerMediaElement(slice.id, brokenEl);
    ctrl.playSlice(slice, brokenBlobSource);
    assert.equal(ctrl.getState().mode, 'native');

    brokenEl.emit('error');
    assert.equal(ctrl.getState().mode, 'fallback');
    assert.ok(ctrl.getState().failedSourceIds.includes('SRC-BROKEN'));

    ctrl.destroy();
  });
});

// ============================================================================
// Suite 10: Round 2 Adversarial Edge-Case Regressions (HIGH-1..3, MEDIUM-1..4, LOW-1..2)
// ============================================================================
describe('Suite 10 — Round 2 Adversarial Edge-Case Regressions', () => {
  function createAsyncMockMediaElement(playImpl?: () => Promise<void> | void) {
    const listeners = new Map<string, Set<() => void>>();
    let playCalls = 0;
    let pauseCalls = 0;

    const el: MediaElementLike & {
      playCalls: () => number;
      pauseCalls: () => number;
      listenerCount: () => number;
      emit: (type: string) => void;
    } = {
      src: '',
      currentTime: 0,
      paused: true,
      readyState: 4,
      play() {
        playCalls += 1;
        this.paused = false;
        return playImpl ? playImpl() : undefined;
      },
      pause() {
        pauseCalls += 1;
        this.paused = true;
      },
      addEventListener(type, fn) {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      playCalls: () => playCalls,
      pauseCalls: () => pauseCalls,
      listenerCount: () => {
        let total = 0;
        for (const set of listeners.values()) total += set.size;
        return total;
      },
      emit(type: string) {
        for (const fn of Array.from(listeners.get(type) ?? [])) {
          fn();
        }
      },
    };
    return el;
  }

  function makeDummyIntervalRegistry() {
    const activeHandles = new Set<ReturnType<typeof globalThis.setInterval>>();
    const setIntervalFn = (): ReturnType<typeof globalThis.setInterval> => {
      const handle = globalThis.setInterval(noop, 60_000);
      globalThis.clearInterval(handle);
      activeHandles.add(handle);
      return handle;
    };
    const clearIntervalFn = (
      handle: ReturnType<typeof globalThis.setInterval>,
    ): void => {
      activeHandles.delete(handle);
    };
    return { activeHandles, setIntervalFn, clearIntervalFn };
  }

  function createDeferredVoid(): {
    promise: Promise<void>;
    reject: (reason?: unknown) => void;
  } {
    let rejectFn: (reason?: unknown) => void = noop;
    const promise = new Promise<void>((_resolve, reject) => {
      rejectFn = reject;
    });
    return {
      promise,
      reject: (reason?: unknown) => rejectFn(reason),
    };
  }

  it('10.1 [HIGH-1] isolates active native/fallback playback from unrelated cross-source errors and stale async play() rejections', async () => {
    const baseAudio = INITIAL_SOURCES.find((s) => s.id === 'SRC-03')!;
    const baseSlice = INITIAL_SLICES.find((sl) => sl.id === 'SLC-06')!;

    const srcA: ProjectSource = { ...baseAudio, id: 'SRC-A', hasBlob: true };
    const srcB: ProjectSource = { ...baseAudio, id: 'SRC-B', hasBlob: true };
    const slcA: DataSlice = {
      ...baseSlice,
      id: 'SLC-A',
      sourceId: 'SRC-A',
      audioRangeSec: [10, 25],
    };
    const slcB: DataSlice = {
      ...baseSlice,
      id: 'SLC-B',
      sourceId: 'SRC-B',
      audioRangeSec: [0, 12],
    };

    const timers = makeDummyIntervalRegistry();
    const ctrl = createMediaSegmentController({
      projectId: 'proj-r2',
      triggerFallbackPulse: noop,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
    });

    // (a) Active native playback on SRC-A must NOT pause or detach when SRC-B errors
    const elA = createAsyncMockMediaElement();
    ctrl.registerMediaElement(slcA.id, elA);
    ctrl.playSlice(slcA, srcA);
    assert.equal(ctrl.getState().mode, 'native');
    assert.equal(ctrl.getState().isPlaying, true);
    assert.equal(elA.paused, false);
    assert.equal(elA.listenerCount(), 4);

    ctrl.markSourceError('SRC-B', slcB, srcB);
    assert.ok(ctrl.getState().failedSourceIds.includes('SRC-B'));
    assert.equal(ctrl.getState().activeSliceId, 'SLC-A');
    assert.equal(ctrl.getState().activeSourceId, 'SRC-A');
    assert.equal(ctrl.getState().mode, 'native');
    assert.equal(ctrl.getState().isPlaying, true);
    assert.equal(elA.paused, false);
    assert.equal(elA.pauseCalls(), 0);
    assert.equal(elA.listenerCount(), 4);

    elA.currentTime = 16;
    elA.emit('timeupdate');
    assert.equal(ctrl.getState().currentTime, 16);

    // (b) Active fallback interval on blobless SRC-03 must NOT clear when SRC-C errors
    ctrl.playSlice(baseSlice, baseAudio); // SRC-03 blobless -> fallback [15, 29]
    assert.equal(ctrl.getState().mode, 'fallback');
    assert.equal(ctrl.getState().isPlaying, true);
    assert.equal(timers.activeHandles.size, 1);

    const srcC: ProjectSource = { ...baseAudio, id: 'SRC-C', hasBlob: true };
    const slcC: DataSlice = { ...baseSlice, id: 'SLC-C', sourceId: 'SRC-C' };
    ctrl.markSourceError('SRC-C', slcC, srcC);
    assert.ok(ctrl.getState().failedSourceIds.includes('SRC-C'));
    assert.equal(timers.activeHandles.size, 1);
    assert.equal(ctrl.getState().activeSliceId, baseSlice.id);
    assert.equal(ctrl.getState().isPlaying, true);
    ctrl.tickFallback(3);
    assert.equal(ctrl.getState().currentTime, 18);

    // (c) Stale async play() rejection from SRC-D after switching to SRC-A must NOT kill SRC-A
    const deferredPlayD = createDeferredVoid();
    const srcD: ProjectSource = { ...baseAudio, id: 'SRC-D', hasBlob: true };
    const slcD: DataSlice = {
      ...baseSlice,
      id: 'SLC-D',
      sourceId: 'SRC-D',
      audioRangeSec: [2, 9],
    };
    const elD = createAsyncMockMediaElement(() => deferredPlayD.promise);
    ctrl.registerMediaElement(slcD.id, elD);

    ctrl.playSlice(slcD, srcD);
    assert.equal(ctrl.getState().activeSliceId, 'SLC-D');

    // Immediately switch back to SRC-A before elD.play() rejects
    ctrl.playSlice(slcA, srcA);
    assert.equal(ctrl.getState().activeSliceId, 'SLC-A');
    assert.equal(elA.paused, false);
    assert.equal(elA.listenerCount(), 4);

    const mediaErr = Object.assign(new Error('Unsupported media'), {
      name: 'NotSupportedError',
    });
    deferredPlayD.reject(mediaErr);
    await Promise.resolve();
    await Promise.resolve();

    assert.ok(ctrl.getState().failedSourceIds.includes('SRC-D'));
    assert.equal(ctrl.getState().activeSliceId, 'SLC-A');
    assert.equal(ctrl.getState().activeSourceId, 'SRC-A');
    assert.equal(ctrl.getState().mode, 'native');
    assert.equal(ctrl.getState().isPlaying, true);
    assert.equal(elA.paused, false);
    assert.equal(elA.listenerCount(), 4);

    ctrl.dispose();
  });

  it('10.2 [HIGH-2] preserves activeSliceId, [startSec, endSec], and currentTime when a sibling slice on the same source errors', () => {
    const baseAudio = INITIAL_SOURCES.find((s) => s.id === 'SRC-03')!;
    const baseSlice = INITIAL_SLICES.find((sl) => sl.id === 'SLC-06')!;

    const src08: ProjectSource = { ...baseAudio, id: 'SRC-08', hasBlob: true };
    const slc1: DataSlice = {
      ...baseSlice,
      id: 'SLC-1',
      sourceId: 'SRC-08',
      audioRangeSec: [0, 10],
    };
    const slc2: DataSlice = {
      ...baseSlice,
      id: 'SLC-2',
      sourceId: 'SRC-08',
      audioRangeSec: [30, 45],
    };

    const timers = makeDummyIntervalRegistry();
    const ctrl = createMediaSegmentController({
      projectId: 'proj-r2',
      triggerFallbackPulse: noop,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
    });

    const el2 = createAsyncMockMediaElement();
    ctrl.registerMediaElement(slc2.id, el2);
    ctrl.playSlice(slc2, src08);
    ctrl.seek(35);
    assert.equal(ctrl.getState().activeSliceId, 'SLC-2');
    assert.equal(ctrl.getState().currentTime, 35);

    // Sibling card SLC-1 ([0, 10]) on same source SRC-08 fires onError
    ctrl.markSourceError('SRC-08', slc1, src08);

    assert.equal(ctrl.getState().mode, 'fallback');
    assert.equal(ctrl.getState().isPlaying, true);
    assert.equal(ctrl.getState().activeSliceId, 'SLC-2');
    assert.equal(ctrl.getState().startSec, 30);
    assert.equal(ctrl.getState().endSec, 45);
    assert.equal(ctrl.getState().currentTime, 35);
    assert.equal(timers.activeHandles.size, 1);

    ctrl.dispose();
  });

  it('10.3 [HIGH-3] guards resolveGraphNodeCoords against Object.prototype keys (constructor, toString, valueOf)', () => {
    const protoIds = [
      'constructor',
      'toString',
      'valueOf',
      'hasOwnProperty',
      'isPrototypeOf',
    ];
    const coords = resolveGraphNodeCoords(
      protoIds.map((id) => ({ id, layoutX: undefined, layoutY: undefined })),
    );

    for (const id of protoIds) {
      const pt = coords.get(id);
      assert.ok(pt, `Expected coordinates for "${id}"`);
      assert.equal(Number.isFinite(pt.x), true, `Expected finite x for "${id}"`);
      assert.equal(Number.isFinite(pt.y), true, `Expected finite y for "${id}"`);
      assert.ok(pt.x >= 104 && pt.x <= 836, `x=${pt.x} within [104, 836]`);
      assert.ok(pt.y >= 46 && pt.y <= 454, `y=${pt.y} within [46, 454]`);
    }

    const baseState = createInitialStudioState();
    const protoNode = {
      ...deriveKnowledgeGraph(baseState, true).nodes[0]!,
      id: 'constructor',
      name: 'Constructor Node',
      layoutX: undefined,
      layoutY: undefined,
    };
    const html = renderToStaticMarkup(
      React.createElement(GraphStudioStage, {
        projectId: CASE_04_PROJECT_ID,
        graph: { nodes: [protoNode], edges: [] },
        sources: baseState.sources,
        slices: baseState.slices,
        selectedItemId: null,
        canvasFilter: null,
        exportTitle: 'Proto Check',
        exportMarkdown: '# Proto',
        onSelectGraphItem: noop,
        onChangeCanvasFilter: noop,
      }),
    );
    assert.equal(/NaN/.test(html), false);
    assert.match(html, /data-node-id="constructor"/);
  });

  it('10.4 [MEDIUM-1] ensures computeSegmentProgressPct always returns finite numbers in [0, 100]', () => {
    const cases: Array<[number, number, number]> = [
      [Number.NaN, 10, 20],
      [15, Number.NaN, 20],
      [15, 10, Number.NaN],
      [Number.POSITIVE_INFINITY, 10, Number.POSITIVE_INFINITY],
      [Number.NEGATIVE_INFINITY, 10, 20],
      [15, Number.NEGATIVE_INFINITY, 20],
      [15, 10, Number.POSITIVE_INFINITY],
      [0, -Number.MAX_VALUE, Number.MAX_VALUE],
      [15, 20, 10],
      [10, 10, 10],
    ];

    for (const [cur, start, end] of cases) {
      const pct = computeSegmentProgressPct(cur, start, end);
      assert.equal(
        Number.isFinite(pct),
        true,
        `Expected finite pct for (${cur}, ${start}, ${end}), got ${pct}`,
      );
      assert.ok(pct >= 0 && pct <= 100, `pct=${pct} within [0, 100]`);
    }
  });

  it('10.5 [MEDIUM-2 & MEDIUM-3] preserves cold seek() before loadedmetadata and silences post-dispose async play() rejections & sync AbortError', async () => {
    const baseAudio = INITIAL_SOURCES.find((s) => s.id === 'SRC-03')!;
    const baseSlice = INITIAL_SLICES.find((sl) => sl.id === 'SLC-06')!;
    const srcCold: ProjectSource = {
      ...baseAudio,
      id: 'SRC-COLD',
      hasBlob: true,
    };
    const slcCold: DataSlice = {
      ...baseSlice,
      id: 'SLC-COLD',
      sourceId: 'SRC-COLD',
      audioRangeSec: [10, 25],
    };

    // Cold element throws on currentTime assignment until metadata is ready (readyState > 0)
    let coldReadyState = 0;
    let internalTime = 0;
    const coldListeners = new Map<string, Set<() => void>>();
    const coldEl: MediaElementLike & { emit: (type: string) => void } = {
      src: '',
      get currentTime() {
        return internalTime;
      },
      set currentTime(v: number) {
        if (coldReadyState === 0) {
          throw new Error('InvalidStateError: metadata not loaded');
        }
        internalTime = v;
      },
      get readyState() {
        return coldReadyState;
      },
      play() {},
      pause() {},
      addEventListener(type, fn) {
        const set = coldListeners.get(type) ?? new Set();
        set.add(fn);
        coldListeners.set(type, set);
      },
      removeEventListener(type, fn) {
        coldListeners.get(type)?.delete(fn);
      },
      emit(type: string) {
        for (const fn of Array.from(coldListeners.get(type) ?? [])) {
          fn();
        }
      },
    };

    const ctrlCold = createMediaSegmentController({ projectId: 'proj-r2' });
    ctrlCold.registerMediaElement(slcCold.id, coldEl);
    ctrlCold.playSlice(slcCold, srcCold);
    ctrlCold.seek(18);
    assert.equal(ctrlCold.getState().currentTime, 18);

    coldReadyState = 1;
    internalTime = 0;
    coldEl.emit('loadedmetadata');
    assert.equal(coldEl.currentTime, 18);
    assert.equal(ctrlCold.getState().currentTime, 18);
    ctrlCold.dispose();

    // Post-dispose async play() rejection must emit 0 times and leave failedSourceIds empty
    let postDisposeEmissions = 0;
    let isAfterDispose = false;
    const deferredDispPlay = createDeferredVoid();

    const srcDisp: ProjectSource = {
      ...baseAudio,
      id: 'SRC-DISP',
      hasBlob: true,
    };
    const slcDisp: DataSlice = {
      ...baseSlice,
      id: 'SLC-DISP',
      sourceId: 'SRC-DISP',
      audioRangeSec: [5, 15],
    };

    const ctrlDisp = createMediaSegmentController({
      projectId: 'proj-r2',
      onStateChange: () => {
        if (isAfterDispose) postDisposeEmissions += 1;
      },
    });
    ctrlDisp.subscribe(() => {
      if (isAfterDispose) postDisposeEmissions += 1;
    });

    const elDisp = createAsyncMockMediaElement(() => deferredDispPlay.promise);
    ctrlDisp.registerMediaElement(slcDisp.id, elDisp);
    ctrlDisp.playSlice(slcDisp, srcDisp);

    ctrlDisp.dispose();
    isAfterDispose = true;

    deferredDispPlay.reject(
      Object.assign(new Error('Decode failed'), { name: 'NotSupportedError' }),
    );
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(postDisposeEmissions, 0);
    assert.deepEqual(ctrlDisp.getState().failedSourceIds, []);

    // Synchronous AbortError in play() must be ignored cleanly
    const ctrlSyncAbort = createMediaSegmentController({ projectId: 'proj-r2' });
    const elSyncAbort = createAsyncMockMediaElement(() => {
      throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
    });
    ctrlSyncAbort.registerMediaElement(slcDisp.id, elSyncAbort);
    ctrlSyncAbort.playSlice(slcDisp, srcDisp);
    assert.equal(ctrlSyncAbort.getState().mode, 'native');
    assert.deepEqual(ctrlSyncAbort.getState().failedSourceIds, []);
    ctrlSyncAbort.dispose();
  });

  it('10.6 [MEDIUM-4, LOW-1, LOW-2] handles distinct lens id vs slug, escaped GFM pipes \\|, and theme.id activeViewTheme', () => {
    // [MEDIUM-4] OntologyStage distinct id and slug
    const distinctLenses: OntologyLensConfig[] = [
      {
        id: 'dynamic-lens-1',
        slug: 'slug-lens-1',
        name: 'Spatial Ecology',
        shortLabel: 'Spatial Ecology',
        tagline: 'Maps corridor luminance gradients.',
        description: 'Maps corridor luminance gradients.',
        origin: 'agent',
        entityTypes: [
          {
            id: 'ET-SP-1',
            name: 'Corridor',
            color: 'teal',
            description: 'Alley segment',
            examples: 'East Alley',
            origin: 'agent',
          },
        ],
        relationTypes: [],
      },
      {
        id: 'dynamic-lens-2',
        slug: 'slug-lens-2',
        name: 'Maintenance Governance',
        shortLabel: 'Governance',
        tagline: 'Audits ticket closure vs dusk verification.',
        description: 'Audits ticket closure vs dusk verification.',
        origin: 'agent',
        entityTypes: [
          {
            id: 'ET-MG-1',
            name: 'WorkOrder',
            color: 'amber',
            description: 'Ticket',
            examples: '#WO-612',
            origin: 'agent',
          },
        ],
        relationTypes: [],
      },
    ];

    const ontologyByIdHtml = renderToStaticMarkup(
      React.createElement(OntologyStage, {
        coldStart: false,
        activeLens: 'custom',
        activeLensId: 'dynamic-lens-2',
        lenses: distinctLenses,
        isCase04Seed: false,
        activeSliceTheme: 'all',
        focusedSliceCount: 5,
        totalSliceCount: 5,
        sources: [],
        slices: [],
        entityTypes: distinctLenses[1]!.entityTypes,
        relationTypes: [],
        previewGraph: { nodes: [], edges: [] },
        onApplyLens: noop,
      }),
    );

    assert.match(
      ontologyByIdHtml,
      /<button[^>]*aria-pressed="true"[^>]*>Governance<\/button>/,
    );
    assert.match(
      ontologyByIdHtml,
      /Audits ticket closure vs dusk verification\./,
    );
    assert.equal(/>Custom<\/span>/.test(ontologyByIdHtml), false);

    // [LOW-1] Escaped pipes \| in SourcesStage renderMarkdownTablePayload
    // [LOW-2] activeViewTheme / activeThemeSlug passed as ProjectThemeItem.id ('theme-uuid-99')
    const distinctThemes: ProjectThemeItem[] = [
      {
        id: 'theme-uuid-99',
        slug: 'harmonic-norm',
        label: 'Harmonic Norm',
        takeaway: 'Impedance norm bounds across relay phases',
        description: 'Harmonic norm slices',
        origin: 'agent',
      },
    ];

    const docSource: ProjectSource = {
      id: 'SRC-PIPE-DOC',
      title: 'Harmonic Spec',
      filename: 'spec.pdf',
      modality: 'document',
      included: true,
      meta: 'PDF · 1 page',
      summary: 'Contains escaped pipes',
      dateRecorded: 'June 21, 2026',
    };

    const escapedPipeSlice: DataSlice = {
      id: 'SLC-PIPE-1',
      sourceId: 'SRC-PIPE-DOC',
      anchorId: 'ANC-PIPE-1',
      anchorKind: 'table',
      method: 'Gemini Native PDF',
      locator: 'Page 1 · Table 2',
      headline: 'Escaped Pipe Matrix',
      summary: 'Tests escaped pipe cell splitting',
      fields: [],
      signals: ['Norm Bound'],
      themes: ['harmonic-norm'],
      boundary: 'Analytical formula table.',
      structuredPayload: {
        markdownTable:
          '| Pair | Norm |\n| --- | --- |\n| a \\| b | norm \\|x\\| = 1 |',
      },
      focused: true,
    };

    const sourcesHtml = renderToStaticMarkup(
      React.createElement(SourcesStage, {
        projectId: 'proj-r2',
        sources: [docSource],
        slices: [escapedPipeSlice],
        highlightedSliceId: 'SLC-PIPE-1',
        sourceFilterId: null,
        modalityFilter: null,
        signalFilterId: null,
        activeSliceTheme: 'all',
        activeThemeSlug: 'theme-uuid-99',
        projectThemes: distinctThemes,
        onUpdateFilters: noop,
        onResetFilters: noop,
      }),
    );

    const tdCells = Array.from(
      sourcesHtml.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g),
      (m) => m[1],
    );
    assert.deepEqual(tdCells, ['a | b', 'norm |x| = 1']);
    assert.match(
      sourcesHtml,
      /<button[^>]*aria-pressed="true"[^>]*aria-label="按主题“Harmonic Norm”筛选：/,
    );

    // Direct SliceDistributionChart render with activeViewTheme = theme.id ('theme-uuid-99')
    const sigDist = computeSliceDistribution({
      sources: [docSource],
      slices: [escapedPipeSlice],
      sourceFilterId: null,
      mode: 'signals',
    });
    const themeDist = computeSliceDistribution({
      sources: [docSource],
      slices: [escapedPipeSlice],
      sourceFilterId: null,
      mode: 'themes',
      projectThemes: distinctThemes,
    });
    const chartHtml = renderToStaticMarkup(
      React.createElement(SliceDistributionChart, {
        signalDistribution: sigDist,
        themeDistribution: themeDist,
        selectedSignalId: null,
        activeViewTheme: 'theme-uuid-99',
        projectThemes: distinctThemes,
        onSelectSignalCluster: noop,
        onSelectThemeCluster: noop,
      }),
    );
    assert.match(
      chartHtml,
      /<button[^>]*aria-pressed="true"[^>]*aria-label="按主题“Harmonic Norm”筛选：/,
    );
  });
});

// ============================================================================
// Suite 11: Round 3 Precision Remediations (R2-C1-HIGH-1..2, MEDIUM-1, LOW-1 & R2-C2-HIGH-1..2, MEDIUM-1, LOW-1)
// ============================================================================
describe('Suite 11 — Round 3 Precision Remediations', () => {
  function createAsyncMockEl(playImpl?: () => Promise<void> | void) {
    const listeners = new Map<string, Set<() => void>>();
    let pauseCount = 0;

    const el: MediaElementLike & {
      pauseCount: () => number;
      listenerCount: () => number;
      emit: (type: string) => void;
    } = {
      src: '',
      currentTime: 0,
      paused: true,
      readyState: 4,
      play() {
        this.paused = false;
        return playImpl ? playImpl() : undefined;
      },
      pause() {
        pauseCount += 1;
        this.paused = true;
      },
      addEventListener(type, fn) {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      pauseCount: () => pauseCount,
      listenerCount: () => {
        let total = 0;
        for (const set of listeners.values()) total += set.size;
        return total;
      },
      emit(type: string) {
        for (const fn of Array.from(listeners.get(type) ?? [])) {
          fn();
        }
      },
    };
    return el;
  }

  function makeDummyTimers() {
    const active = new Set<ReturnType<typeof globalThis.setInterval>>();
    const setIntervalFn = (): ReturnType<typeof globalThis.setInterval> => {
      const h = globalThis.setInterval(noop, 60_000);
      globalThis.clearInterval(h);
      active.add(h);
      return h;
    };
    const clearIntervalFn = (
      h: ReturnType<typeof globalThis.setInterval>,
    ): void => {
      active.delete(h);
    };
    return { active, setIntervalFn, clearIntervalFn };
  }

  function makeDeferred(): {
    promise: Promise<void>;
    resolve: () => void;
    reject: (reason?: unknown) => void;
  } {
    let resFn: () => void = noop;
    let rejFn: (reason?: unknown) => void = noop;
    const promise = new Promise<void>((res, rej) => {
      resFn = res;
      rejFn = rej;
    });
    return { promise, resolve: () => resFn(), reject: (r) => rejFn(r) };
  }

  it('11.1 [R2-C1-HIGH-2] enforces monotonic MSG-* sequence & single-DOM-instance SidekickModelSetupCard even under duplicate message IDs', () => {
    // Hydrated workspace with seq: 1 but existing MSG-01 and MSG-2
    assert.equal(
      computeMonotonicSeq(0, 1, [{ id: 'MSG-01' }, { id: 'MSG-2' }]),
      2,
    );
    assert.equal(
      computeMonotonicSeq(9, 1, [{ id: 'MSG-01' }, { id: 'MSG-4' }]),
      9,
    );
    assert.equal(
      computeMonotonicSeq(Number.NaN, undefined, [{ id: 'MSG-12' }]),
      12,
    );

    const hydratedState = {
      seq: 1,
      agentMessages: [
        {
          id: 'MSG-01',
          role: 'agent' as const,
          timestamp: '10:00',
          text: 'Welcome',
        },
        {
          id: 'MSG-2',
          role: 'agent' as const,
          timestamp: '10:01',
          text: 'Configure models',
          modelSetupCard: true,
        },
        {
          id: 'MSG-3',
          role: 'user' as const,
          timestamp: '10:02',
          text: 'Retry',
        },
      ],
    };
    const minted1 = mintUniqueMessageId(hydratedState);
    assert.equal(minted1.id, 'MSG-4');
    assert.equal(minted1.nextSeq, 4);

    // Colliding IDs passed directly to AgentRail must STILL mount strictly 1 setup card
    const baseState = createInitialStudioState();
    const graph = deriveKnowledgeGraph(baseState, true);
    const collidingMessages: AgentMessage[] = [
      {
        id: 'MSG-2',
        role: 'agent',
        timestamp: '10:01',
        text: 'First setup prompt',
        modelSetupCard: true,
      },
      {
        id: 'MSG-2',
        role: 'agent',
        timestamp: '10:02',
        text: 'Second setup prompt with colliding ID',
        modelSetupCard: true,
      },
    ];

    const railOpenHtml = renderToStaticMarkup(
      React.createElement(AgentRail, {
        projectId: CASE_04_PROJECT_ID,
        stage: 'sources',
        contextLabel: '01 Curate · 11 slices',
        messages: collidingMessages,
        graph,
        open: true,
        workingState: null,
        recentPageUpdate: null,
        modelStatus: buildMockModelStatus(),
        modelSetupOpen: true,
        setupRequiredSlot: 'multimodal_ingest',
        onToggleOpen: noop,
        onSendMessage: noop,
        onTriggerAction: noop,
        onTraceGraphItem: noop,
        onTriggerGapAction: noop,
      }),
    );

    const cardMatches = railOpenHtml.match(
      /data-testid="sidekick-model-setup-card"/g,
    );
    assert.equal(
      cardMatches?.length ?? 0,
      1,
      'Must render strictly 1 SidekickModelSetupCard even when two setup messages share id="MSG-2"',
    );
    assert.match(railOpenHtml, /模型设置/);
    assert.match(railOpenHtml, /需配置研究环节：.*multimodal_ingest/);

    const railClosedHtml = renderToStaticMarkup(
      React.createElement(AgentRail, {
        projectId: CASE_04_PROJECT_ID,
        stage: 'sources',
        contextLabel: '01 Curate · 11 slices',
        messages: collidingMessages,
        graph,
        open: true,
        workingState: null,
        recentPageUpdate: null,
        modelStatus: buildMockModelStatus(),
        modelSetupOpen: false,
        onToggleOpen: noop,
        onSendMessage: noop,
        onTriggerAction: noop,
        onTraceGraphItem: noop,
        onTriggerGapAction: noop,
      }),
    );
    assert.equal(
      /data-testid="sidekick-model-setup-card"/.test(railClosedHtml),
      false,
    );
  });

  it('11.2 [R2-C1-MEDIUM-1] treats plain-text, empty, and JSON HTTP 428 as ModelNotConfiguredApiError across uploadSourceFile and streamSidekick', async () => {
    let responseMode: 'plain' | 'empty' | 'json-slot' = 'plain';

    await withTestServer(
      (req, res) => {
        req.resume();
        req.on('end', () => {
          if (responseMode === 'plain') {
            res.writeHead(428, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('Precondition Required: bind model slot first.');
            return;
          }
          if (responseMode === 'empty') {
            res.writeHead(428, { 'Content-Type': 'text/plain; charset=utf-8' });
            res.end('');
            return;
          }
          res.writeHead(428, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              errorCode: 'MODEL_NOT_CONFIGURED',
              requiredSlot: 'fast_extract',
              message: 'Fast extract slot unconfigured.',
            }),
          );
        });
      },
      async () => {
        const file = new File([new Uint8Array([1, 2, 3])], 'clip.mp3', {
          type: 'audio/mpeg',
        });

        // (a) Plain-text 428 on uploadSourceFile
        responseMode = 'plain';
        await assert.rejects(
          () => uploadSourceFile(CASE_04_PROJECT_ID, file),
          (err: unknown) => {
            assert.equal(isModelNotConfiguredError(err), true);
            assert.ok(err instanceof ModelNotConfiguredApiError);
            assert.equal(err.status, 428);
            assert.equal(err.requiredSlot, 'multimodal_ingest');
            assert.equal(
              err.message,
              'Precondition Required: bind model slot first.',
            );
            assert.equal(err.modelStatus, undefined);
            return true;
          },
        );

        // (b) Plain-text 428 on streamSidekick emits onboardingRequired=true and throws ModelNotConfiguredApiError
        const emittedErrors: Array<{
          code: string;
          message: string;
          onboardingRequired?: boolean;
        }> = [];
        await assert.rejects(
          () =>
            streamSidekick(
              CASE_04_PROJECT_ID,
              { prompt: 'Induce lenses', stage: 'ontology' },
              {
                onError: (e) => emittedErrors.push(e),
              },
            ),
          (err: unknown) => {
            assert.equal(isModelNotConfiguredError(err), true);
            assert.ok(err instanceof ModelNotConfiguredApiError);
            assert.equal(err.requiredSlot, 'deep_reasoning');
            assert.equal(err.modelStatus, undefined);
            return true;
          },
        );
        assert.equal(emittedErrors.length, 1);
        assert.equal(emittedErrors[0]?.code, 'MODEL_NOT_CONFIGURED');
        assert.equal(emittedErrors[0]?.onboardingRequired, true);

        // (c) Empty-body 428 on streamSidekick
        responseMode = 'empty';
        await assert.rejects(
          () =>
            streamSidekick(
              CASE_04_PROJECT_ID,
              { prompt: 'Synthesize', stage: 'studio' },
              {},
            ),
          (err: unknown) => {
            assert.ok(err instanceof ModelNotConfiguredApiError);
            assert.equal(err.requiredSlot, 'deep_reasoning');
            assert.equal(
              err.message,
              'Model provider is not configured for this task slot.',
            );
            return true;
          },
        );

        // (d) JSON 428 without modelStatus preserves custom requiredSlot='fast_extract'
        responseMode = 'json-slot';
        await assert.rejects(
          () =>
            streamSidekick(
              CASE_04_PROJECT_ID,
              { prompt: 'Scope slices', stage: 'sources' },
              {},
            ),
          (err: unknown) => {
            assert.ok(err instanceof ModelNotConfiguredApiError);
            assert.equal(err.requiredSlot, 'fast_extract');
            assert.equal(err.modelStatus, undefined);
            return true;
          },
        );
      },
    );
  });

  it('11.3 [R2-C1-LOW-1] guarantees both "agy" and "Clause 6" in SidekickModelSetupCard compliance callout even when server notice omits one term', () => {
    const baseStatus = buildMockModelStatus();

    const agyOnlyHtml = renderToStaticMarkup(
      React.createElement(SidekickModelSetupCard, {
        modelStatus: {
          ...baseStatus,
          complianceNotice: {
            ...baseStatus.complianceNotice,
            prohibitedChannelWarning:
              'Personal Google One AI Ultra migrated to closed `agy` OAuth.',
          },
        },
      }),
    );
    assert.match(agyOnlyHtml, /\bagy\b/i);
    assert.match(agyOnlyHtml, /Clause\s*6/i);

    const clause6OnlyHtml = renderToStaticMarkup(
      React.createElement(SidekickModelSetupCard, {
        modelStatus: {
          ...baseStatus,
          complianceNotice: {
            ...baseStatus.complianceNotice,
            prohibitedChannelWarning:
              'Third-party consumer OAuth wrapping violates Clause 6.',
          },
        },
      }),
    );
    assert.match(clause6OnlyHtml, /\bagy\b/i);
    assert.match(clause6OnlyHtml, /Clause\s*6/i);

    const wordBoundaryHtml = renderToStaticMarkup(
      React.createElement(SidekickModelSetupCard, {
        modelStatus: {
          ...baseStatus,
          complianceNotice: {
            ...baseStatus.complianceNotice,
            prohibitedChannelWarning:
              'Lagy token wrapping violates Clause 6 policy.',
          },
        },
      }),
    );
    assert.match(wordBoundaryHtml, /<code>agy<\/code>/);
    assert.match(wordBoundaryHtml, /Clause\s*6/i);
  });

  it('11.4 [R2-C2-HIGH-1] transitions active or paused sibling slice on same source cleanly on stale async play() rejection & passes 7,500-step invariant fuzz', async () => {
    const baseAudio = INITIAL_SOURCES.find((s) => s.id === 'SRC-03')!;
    const baseSlice = INITIAL_SLICES.find((sl) => sl.id === 'SLC-06')!;

    const srcSame: ProjectSource = {
      ...baseAudio,
      id: 'SRC-SAME',
      hasBlob: true,
    };
    const slc1: DataSlice = {
      ...baseSlice,
      id: 'SLC-1',
      sourceId: 'SRC-SAME',
      audioRangeSec: [0, 12],
    };
    const slc2: DataSlice = {
      ...baseSlice,
      id: 'SLC-2',
      sourceId: 'SRC-SAME',
      audioRangeSec: [20, 36],
    };

    // Part A: Active sibling switch SLC-1 -> SLC-2 before SLC-1 play() rejects
    const timersA = makeDummyTimers();
    const ctrlA = createMediaSegmentController({
      projectId: 'proj-r3',
      triggerFallbackPulse: noop,
      setIntervalFn: timersA.setIntervalFn,
      clearIntervalFn: timersA.clearIntervalFn,
    });

    const def1 = makeDeferred();
    const def2 = makeDeferred();
    const el1 = createAsyncMockEl(() => def1.promise);
    const el2 = createAsyncMockEl(() => def2.promise);
    ctrlA.registerMediaElement(slc1.id, el1);
    ctrlA.registerMediaElement(slc2.id, el2);

    ctrlA.playSlice(slc1, srcSame);
    ctrlA.playSlice(slc2, srcSame);
    ctrlA.seek(26);
    assert.equal(ctrlA.getState().activeSliceId, 'SLC-2');
    assert.equal(ctrlA.getState().mode, 'native');

    def1.reject(
      Object.assign(new Error('Unsupported'), { name: 'NotSupportedError' }),
    );
    await Promise.resolve();
    await Promise.resolve();

    assert.ok(ctrlA.getState().failedSourceIds.includes('SRC-SAME'));
    assert.equal(ctrlA.getState().activeSliceId, 'SLC-2');
    assert.equal(ctrlA.getState().activeSourceId, 'SRC-SAME');
    assert.equal(ctrlA.getState().mode, 'fallback');
    assert.equal(ctrlA.getState().mediaUrl, null);
    assert.equal(ctrlA.getState().isPlaying, true);
    assert.equal(ctrlA.getState().currentTime, 26);
    assert.equal(el2.paused, true);
    assert.equal(timersA.active.size, 1);

    // Simulate React unmounting <audio> for SLC-2 because getSliceMediaUrl now returns null
    ctrlA.registerMediaElement(slc2.id, null);
    assert.equal(ctrlA.getState().isPlaying, true);
    assert.equal(ctrlA.getState().mode, 'fallback');
    assert.equal(timersA.active.size, 1);
    ctrlA.tickFallback(2);
    assert.equal(ctrlA.getState().currentTime, 28);
    def2.resolve();
    ctrlA.dispose();

    // Part B: Paused on sibling slice (seekSlice) when stale play() rejects
    const timersB = makeDummyTimers();
    const ctrlB = createMediaSegmentController({
      projectId: 'proj-r3',
      triggerFallbackPulse: noop,
      setIntervalFn: timersB.setIntervalFn,
      clearIntervalFn: timersB.clearIntervalFn,
    });
    const defB1 = makeDeferred();
    const elB1 = createAsyncMockEl(() => defB1.promise);
    const elB2 = createAsyncMockEl();
    ctrlB.registerMediaElement(slc1.id, elB1);
    ctrlB.registerMediaElement(slc2.id, elB2);

    ctrlB.playSlice(slc1, srcSame);
    ctrlB.seekSlice(slc2, srcSame, 25);
    assert.equal(ctrlB.getState().isPlaying, false);
    assert.equal(ctrlB.getState().mode, 'native');

    defB1.reject(
      Object.assign(new Error('Decode error'), { name: 'NotSupportedError' }),
    );
    await Promise.resolve();
    await Promise.resolve();

    assert.ok(ctrlB.getState().failedSourceIds.includes('SRC-SAME'));
    assert.equal(ctrlB.getState().activeSliceId, 'SLC-2');
    assert.equal(ctrlB.getState().isPlaying, false);
    assert.equal(ctrlB.getState().mode, 'fallback');
    assert.equal(ctrlB.getState().mediaUrl, null);
    assert.equal(timersB.active.size, 0);
    ctrlB.dispose();

    // Part C: Deterministic 250 x 30 = 7,500-step multi-source multi-element invariant fuzzer
    let seed = 0x5eed_c0de;
    const rand = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };

    for (let seqIdx = 0; seqIdx < 250; seqIdx += 1) {
      const fzTimers = makeDummyTimers();
      const ctrl = createMediaSegmentController({
        projectId: 'proj-fuzz',
        triggerFallbackPulse: noop,
        setIntervalFn: fzTimers.setIntervalFn,
        clearIntervalFn: fzTimers.clearIntervalFn,
      });

      const sources: ProjectSource[] = [
        { ...baseAudio, id: 'SRC-F1', hasBlob: true },
        { ...baseAudio, id: 'SRC-F2', hasBlob: true },
        { ...baseAudio, id: 'SRC-F3', hasBlob: false },
      ];
      const slices: DataSlice[] = [
        { ...baseSlice, id: 'SLC-1A', sourceId: 'SRC-F1', audioRangeSec: [0, 10] },
        { ...baseSlice, id: 'SLC-1B', sourceId: 'SRC-F1', audioRangeSec: [12, 22] },
        { ...baseSlice, id: 'SLC-2A', sourceId: 'SRC-F2', audioRangeSec: [5, 15] },
        { ...baseSlice, id: 'SLC-2B', sourceId: 'SRC-F2', audioRangeSec: [20, 20] },
        { ...baseSlice, id: 'SLC-3A', sourceId: 'SRC-F3', audioRangeSec: [2, 8] },
      ];

      const pendingPlays: Array<ReturnType<typeof makeDeferred>> = [];
      const elements = new Map<string, ReturnType<typeof createAsyncMockEl>>();
      const mountSlice = (slcId: string) => {
        const el = createAsyncMockEl(() => {
          const d = makeDeferred();
          pendingPlays.push(d);
          return d.promise;
        });
        elements.set(slcId, el);
        ctrl.registerMediaElement(slcId, el);
      };
      for (const sl of slices) {
        mountSlice(sl.id);
      }

      for (let step = 0; step < 30; step += 1) {
        const op = rand(9);
        const sl = slices[rand(slices.length)]!;
        const src = sources.find((s) => s.id === sl.sourceId)!;

        if (op === 0) {
          ctrl.playSlice(sl, src);
        } else if (op === 1) {
          ctrl.toggleSlice(sl, src);
        } else if (op === 2) {
          ctrl.pause();
        } else if (op === 3) {
          ctrl.stop();
        } else if (op === 4) {
          ctrl.seekSlice(sl, src, rand(30));
        } else if (op === 5 && pendingPlays.length > 0) {
          const d = pendingPlays.shift()!;
          d.reject(
            Object.assign(new Error('Fail'), { name: 'NotSupportedError' }),
          );
          await Promise.resolve();
        } else if (op === 6) {
          elements.get(sl.id)?.emit('error');
        } else if (op === 7) {
          if (elements.has(sl.id)) {
            elements.delete(sl.id);
            ctrl.registerMediaElement(sl.id, null);
          } else {
            mountSlice(sl.id);
          }
        } else {
          ctrl.tickFallback(1);
        }

        const st = ctrl.getState();
        if (st.activeSourceId && st.failedSourceIds.includes(st.activeSourceId)) {
          assert.notEqual(
            st.mode,
            'native',
            `seq=${seqIdx} step=${step}: failed activeSourceId must never have mode=native`,
          );
          assert.equal(
            st.mediaUrl,
            null,
            `seq=${seqIdx} step=${step}: failed activeSourceId must have mediaUrl=null`,
          );
        }
        if (!st.isPlaying) {
          assert.equal(
            fzTimers.active.size,
            0,
            `seq=${seqIdx} step=${step}: paused/idle controller must have 0 timers`,
          );
        }
        if (st.isPlaying && st.mode === 'fallback') {
          assert.equal(
            fzTimers.active.size,
            1,
            `seq=${seqIdx} step=${step}: playing fallback must have 1 timer`,
          );
        }
      }

      ctrl.dispose();
      while (pendingPlays.length > 0) {
        pendingPlays.shift()!.reject(new Error('Post-dispose'));
      }
      await Promise.resolve();
      assert.equal(fzTimers.active.size, 0);
    }
  });

  it('11.5 [R2-C2-HIGH-2 & MEDIUM-1] auto-pauses when active native media element unmounts and prevents orphan audio leak on same-slice replay', () => {
    const baseAudio = INITIAL_SOURCES.find((s) => s.id === 'SRC-03')!;
    const baseSlice = INITIAL_SLICES.find((sl) => sl.id === 'SLC-06')!;
    const blobSource: ProjectSource = {
      ...baseAudio,
      id: 'SRC-UNMOUNT',
      hasBlob: true,
    };
    const bloblessSource: ProjectSource = {
      ...baseAudio,
      id: 'SRC-UNMOUNT',
      hasBlob: false,
      mediaUrl: null,
    };
    const slc: DataSlice = {
      ...baseSlice,
      id: 'SLC-UNMOUNT',
      sourceId: 'SRC-UNMOUNT',
      audioRangeSec: [10, 25],
    };

    const timers = makeDummyTimers();
    const ctrl = createMediaSegmentController({
      projectId: 'proj-r3',
      triggerFallbackPulse: noop,
      setIntervalFn: timers.setIntervalFn,
      clearIntervalFn: timers.clearIntervalFn,
    });

    // (a) Unmounting active native <audio> while playing sets isPlaying=false
    const elA = createAsyncMockEl();
    ctrl.registerMediaElement(slc.id, elA);
    ctrl.playSlice(slc, blobSource);
    ctrl.seek(16);
    assert.equal(ctrl.getState().isPlaying, true);
    assert.equal(ctrl.getState().mode, 'native');
    assert.equal(elA.paused, false);

    ctrl.registerMediaElement(slc.id, null);
    assert.equal(elA.paused, true);
    assert.equal(elA.listenerCount(), 0);
    assert.equal(ctrl.getState().isPlaying, false);
    assert.equal(ctrl.getState().currentTime, 16);
    assert.equal(timers.active.size, 0);

    // (b) Re-calling playSlice on same active slice when switching to fallback or swapped element pauses prior element
    const el1 = createAsyncMockEl();
    ctrl.registerMediaElement(slc.id, el1);
    ctrl.playSlice(slc, blobSource);
    assert.equal(el1.paused, false);
    assert.equal(ctrl.getState().mode, 'native');

    // Replay same slice with blobless source -> switches to fallback AND pauses el1
    ctrl.playSlice(slc, bloblessSource);
    assert.equal(ctrl.getState().mode, 'fallback');
    assert.equal(ctrl.getState().isPlaying, true);
    assert.equal(
      el1.paused,
      true,
      'Prior native element el1 must be paused when same slice switches to fallback',
    );
    assert.equal(el1.listenerCount(), 0);

    ctrl.dispose();
  });

  it('11.6 [R2-C2-LOW-1] renders valid <img> tags in SourcesStage and GraphStudioStage when source.id collides with Object.prototype keys', () => {
    const protoImgSource: ProjectSource = {
      id: 'constructor',
      title: 'Constructor Night Photo',
      filename: 'constructor.jpg',
      modality: 'image',
      included: true,
      meta: 'JPG · 1200x800',
      summary: 'Prototype key image source',
      dateRecorded: 'June 22, 2026',
      imageUrl: '/assets/east-alley-lamp07.jpg',
    };
    const protoImgSlice: DataSlice = {
      id: 'SLC-PROTO-IMG',
      sourceId: 'constructor',
      anchorId: 'ANC-PROTO-IMG',
      anchorKind: 'image_region',
      method: 'Gemini Native Vision',
      locator: 'Region #1',
      headline: 'Constructor Photo Slice',
      summary: 'Verifies <img> renders under src.id="constructor"',
      fields: [],
      signals: ['Glare'],
      themes: ['hardware'],
      boundary: 'Visual luminance boundary.',
      focused: true,
    };

    const protoVidSource: ProjectSource = {
      id: 'toString',
      title: 'toString Poster Video',
      filename: 'tostring.mp4',
      modality: 'video',
      included: true,
      meta: 'MP4 · 00:30',
      summary: 'Blobless video with poster image',
      dateRecorded: 'June 22, 2026',
      imageUrl: '/assets/east-alley-video-poster.jpg',
      hasBlob: false,
      mediaUrl: null,
    };
    const protoVidSlice: DataSlice = {
      id: 'SLC-PROTO-VID',
      sourceId: 'toString',
      anchorId: 'ANC-PROTO-VID',
      anchorKind: 'video_keyframe',
      method: 'Gemini Native Video',
      locator: '00:05 - 00:12',
      headline: 'toString Video Slice',
      summary: 'Verifies poster <img> renders under src.id="toString"',
      fields: [],
      signals: ['Detour'],
      themes: ['mobility'],
      boundary: 'Corridor frame.',
      videoRangeSec: [5, 12],
      focused: true,
    };

    const sourcesImgHtml = renderToStaticMarkup(
      React.createElement(SourcesStage, {
        projectId: CASE_04_PROJECT_ID,
        sources: [protoImgSource],
        slices: [protoImgSlice],
        highlightedSliceId: 'SLC-PROTO-IMG',
        sourceFilterId: null,
        modalityFilter: null,
        signalFilterId: null,
        activeSliceTheme: 'all',
        onUpdateFilters: noop,
        onResetFilters: noop,
      }),
    );
    assert.match(sourcesImgHtml, /<img[^>]+src="\/assets\/east-alley-lamp07\.jpg"/);

    const sourcesVidHtml = renderToStaticMarkup(
      React.createElement(SourcesStage, {
        projectId: CASE_04_PROJECT_ID,
        sources: [protoVidSource],
        slices: [protoVidSlice],
        highlightedSliceId: 'SLC-PROTO-VID',
        sourceFilterId: null,
        modalityFilter: null,
        signalFilterId: null,
        activeSliceTheme: 'all',
        onUpdateFilters: noop,
        onResetFilters: noop,
      }),
    );
    assert.match(
      sourcesVidHtml,
      /<img[^>]+src="\/assets\/east-alley-video-poster\.jpg"/,
    );

    const baseGraph = deriveKnowledgeGraph(createInitialStudioState(), true);
    const protoGraphNode = {
      ...baseGraph.nodes[0]!,
      id: 'ENT-PROTO-1',
      sourceIds: ['constructor'],
      sliceIds: ['SLC-PROTO-IMG'],
    };
    const graphHtml = renderToStaticMarkup(
      React.createElement(GraphStudioStage, {
        projectId: CASE_04_PROJECT_ID,
        graph: { nodes: [protoGraphNode], edges: [] },
        sources: [protoImgSource],
        slices: [protoImgSlice],
        selectedItemId: 'ENT-PROTO-1',
        initialRolodexOpen: true,
        canvasFilter: null,
        exportTitle: 'Proto Dossier',
        exportMarkdown: '# Proto Dossier',
        onSelectGraphItem: noop,
        onChangeCanvasFilter: noop,
      }),
    );
    assert.match(graphHtml, /<img[^>]+src="\/assets\/east-alley-lamp07\.jpg"/);
  });
});

// ============================================================================
// Suite 16: Bilingual (zh / en) Switcher & Stage 01 线索整理 Localization
// ============================================================================
describe('Suite 16 — Bilingual (zh / en) Switcher & Stage 01 线索整理 Localization', () => {
  it('16.1 renders 线索整理 in Chinese default and Data Curation / Ontology / Knowledge Graph in English while preserving hard UI invariants', () => {
    const initial = createInitialStudioState();
    const case04Project: ProjectSummary = {
      id: CASE_04_PROJECT_ID,
      title: CASE_DOSSIER_TITLE,
      description: 'Seed project',
      caseDossierTitle: CASE_DOSSIER_TITLE,
      isCase04Seed: true,
      isActive: true,
      activeStage: 'sources',
      sourceCount: initial.sources.length,
      sliceCount: initial.slices.length,
      nodeCount: 7,
      edgeCount: 6,
      createdAt: '2026-06-18T00:00:00Z',
      updatedAt: '2026-06-18T00:00:00Z',
    };

    // Default Chinese (`zh`) TopNav & SourcesStage
    const zhNavHtml = renderToStaticMarkup(
      React.createElement(TopNav, {
        stage: 'sources',
        onSelectStage: noop,
        onOpenAddSource: noop,
        onOpenPluginConnect: noop,
        projects: [case04Project],
        activeProjectId: CASE_04_PROJECT_ID,
      }),
    );
    assert.match(zhNavHtml, /data-testid="language-toggle-btn"/);
    assert.match(zhNavHtml, /线索整理/);
    assert.equal(/切片整理/.test(zhNavHtml), false);

    // English (`en`) TopNav, SourcesStage, OntologyStage, GraphStudioStage, PluginConnectModal, SidekickModelSetupCard
    const enProjects = localizeProjectsForLocale([case04Project], 'en');
    const enState = localizeStudioStateForLocale(initial, 'en');
    const enGraph = deriveKnowledgeGraph(enState, true);

    const enNavHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(TopNav, {
          stage: 'sources',
          onSelectStage: noop,
          onOpenAddSource: noop,
          onOpenPluginConnect: noop,
          projects: enProjects,
          activeProjectId: CASE_04_PROJECT_ID,
          defaultProjectMenuOpen: true,
        }),
      ),
    );
    assert.match(enNavHtml, /Data Curation/);
    assert.match(enNavHtml, /Ontology/);
    assert.match(enNavHtml, /Knowledge Graph/);
    assert.match(enNavHtml, /Synthesis/);
    assert.match(enNavHtml, /Add source/);
    assert.match(enNavHtml, /data-testid="topnav-settings-btn"/);
    assert.match(enNavHtml, /data-testid="topnav-settings-status-dot"/);
    assert.match(enNavHtml, /AI Settings ·/);
    assert.equal(enNavHtml.includes('topnav-plugin-connect-btn'), false);
    assert.match(
      enNavHtml,
      /East Alley Nighttime Mobility &amp; Lighting Audit/,
    );
    assert.doesNotMatch(enNavHtml, /Case\s*#04/);

    const enSourcesHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(SourcesStage, {
          projectId: CASE_04_PROJECT_ID,
          sources: enState.sources,
          slices: enState.slices,
          projectThemes: enState.projectThemes,
          highlightedSliceId: enState.highlightedSliceId,
          sourceFilterId: null,
          modalityFilter: null,
          signalFilterId: null,
          activeSliceTheme: 'all',
          onUpdateFilters: noop,
          onResetFilters: noop,
        }),
      ),
    );
    assert.match(enSourcesHtml, /Data Curation/);
    assert.match(enSourcesHtml, /Themes/);
    assert.match(enSourcesHtml, /High-Frequency Cues/);
    assert.match(enSourcesHtml, /Streetlamp #07/);

    const enOntologyHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(OntologyStage, {
          coldStart: false,
          activeLens: 'balanced',
          isCase04Seed: true,
          activeSliceTheme: 'all',
          projectThemes: enState.projectThemes,
          focusedSliceCount: enState.slices.filter((s) => s.focused).length,
          totalSliceCount: enState.slices.length,
          sources: enState.sources,
          slices: enState.slices,
          entityTypes: enState.entityTypes,
          relationTypes: enState.relationTypes,
          previewGraph: enGraph,
          onApplyLens: noop,
          onGotoCurate: noop,
        }),
      ),
    );
    assert.match(enOntologyHtml, /Ontology/);
    assert.match(enOntologyHtml, /Entities/);
    assert.match(enOntologyHtml, /Relations/);
    assert.match(enOntologyHtml, /East Alley Corner/);

    const enOntologyColdHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(OntologyStage, {
          coldStart: true,
          activeLens: 'balanced',
          isCase04Seed: false,
          activeSliceTheme: 'all',
          focusedSliceCount: 0,
          totalSliceCount: 0,
          sources: [],
          slices: [],
          entityTypes: [],
          relationTypes: [],
          previewGraph: { nodes: [], edges: [] },
          onApplyLens: noop,
          onGotoCurate: noop,
        }),
      ),
    );
    assert.match(enOntologyColdHtml, /01 Data Curation/);

    const enGraphHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(GraphStudioStage, {
          projectId: CASE_04_PROJECT_ID,
          graph: enGraph,
          sources: enState.sources,
          slices: enState.slices,
          selectedItemId: enGraph.nodes[0]?.id ?? null,
          canvasFilter: null,
          exportTitle: enState.generatedArtifact?.title ?? 'Case #04 Dossier',
          exportMarkdown: '# Export',
          onSelectGraphItem: noop,
          onChangeCanvasFilter: noop,
        }),
      ),
    );
    assert.match(enGraphHtml, /Knowledge Graph/);
    assert.match(enGraphHtml, /Copy MD/);
    const buttonTags = enGraphHtml.match(/<button\b[^>]*>[\s\S]*?<\/button>/gi) ?? [];
    for (const btn of buttonTags) {
      assert.equal(
        /\b(approve|accept|reject|verify|dismiss|promote)\b|采信|批准|驳回|拒绝/i.test(
          btn,
        ),
        false,
      );
    }

    const enModalHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: noop,
        }),
      ),
    );
    assert.match(enModalHtml, /AI Engine &amp; Agent Setup/);
    assert.match(enModalHtml, /One-Click Agent/);
    assert.match(enModalHtml, /Model API/);

    const enSetupCardHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: noop },
        React.createElement(SidekickModelSetupCard, {
          modelStatus: buildMockModelStatus(),
          requiredSlot: 'multimodal_ingest',
        }),
      ),
    );
    assert.match(enSetupCardHtml, /Model Setup/);
    assert.match(enSetupCardHtml, /Required research stage:.*multimodal_ingest/);
    assert.match(enSetupCardHtml, /Clause 6/);
    assert.match(enSetupCardHtml, /account suspension/i);
  });

  it('16.2 projects Case #04 seed data into English non-mutatingly while preserving user edits and custom workspaces', () => {
    const base = createInitialStudioState();
    const userEdited: typeof base = {
      ...base,
      slices: base.slices.map((sl, idx) =>
        idx === 0 ? { ...sl, headline: 'User Custom Note on Lamp 07' } : sl,
      ),
      sources: base.sources.map((src, idx) =>
        idx === 0 ? { ...slOrSrcTitle(src), title: 'Custom Uploaded Survey PDF' } : src,
      ),
    };

    function slOrSrcTitle<T>(item: T): T {
      return item;
    }

    const projected = localizeStudioStateForLocale(userEdited, 'en');
    // Unmodified base remains Chinese
    assert.match(base.projectTitle ?? '', /东巷/);
    // User-edited items are preserved verbatim
    assert.equal(projected.slices[0]!.headline, 'User Custom Note on Lamp 07');
    assert.equal(projected.sources[0]!.title, 'Custom Uploaded Survey PDF');
    // Unmodified seed items are translated to English
    assert.notEqual(projected.slices[1]!.headline, base.slices[1]!.headline);
    assert.equal(
      projected.projectTitle,
      'Case #04 · East Alley Nighttime Mobility & Lighting Audit',
    );

    // Custom non-seed project is untouched
    const customWorkspace = {
      ...base,
      projectId: 'proj-custom-user',
      projectTitle: '胡同便民商业调研',
      isCase04Seed: false,
    };
    const projectedCustom = localizeStudioStateForLocale(customWorkspace, 'en');
    assert.equal(projectedCustom.projectTitle, '胡同便民商业调研');

    // Canonical signal round-trip (both slugified IDs and raw labels)
    assert.equal(toCanonicalCase04SignalId('Streetlamp #07'), '#07 号路灯');
    assert.equal(toCanonicalCase04SignalId('sig-streetlamp-07'), 'sig-07-号路灯');
    assert.equal(toCanonicalCase04SignalId('Work Order #WO-612'), '工单 #WO-612');
  });

  it('16.3 opens PluginConnectModal directly on AI Studio Built-in Gemini mode with zero API key input when server GEMINI_API_KEY is active', () => {
    const cloudStatus = buildMockModelStatus({
      configured: true,
      allSlotsConfigured: true,
      envDetected: {
        geminiApiKey: true,
        openaiApiKey: false,
        vertexAdc: false,
      },
    });

    const zhHtml = renderToStaticMarkup(
      React.createElement(PluginConnectModal, {
        open: true,
        onClose: noop,
        modelStatus: cloudStatus,
      }),
    );
    assert.match(zhHtml, /data-testid="builtin-gemini-panel"/);
    assert.match(zhHtml, /AI Studio 内置 Gemini 引擎/);
    assert.match(zhHtml, /已就绪 · 开箱即用/);
    assert.match(zhHtml, /gemini-3\.1-flash-lite/);
    assert.match(zhHtml, /gemini-4-hydrogen/);
    assert.match(zhHtml, /多模态摘录提取/);
    assert.doesNotMatch(
      zhHtml,
      /multimodal-slicer|ontology-architect|127\.0\.0\.1:8080/,
    );
    assert.equal(/type="password"/.test(zhHtml), false);

    // Direct API tab under AI Studio Gemini also hides password input
    const apiHtml = renderToStaticMarkup(
      React.createElement(PluginConnectModal, {
        open: true,
        onClose: noop,
        initialMode: 'api',
        modelStatus: cloudStatus,
      }),
    );
    assert.match(apiHtml, /data-testid="direct-model-api-panel"/);
    assert.match(apiHtml, /已由 AI Studio 服务端自动托管/);
    assert.equal(/type="password"/.test(apiHtml), false);
  });

  it('16.4 renders PluginConnectModal two-layer hierarchy (interactive chat + auto skill routing) and SourcesStage extracted data-type tabs', () => {
    const cloudStatus = buildMockModelStatus({
      configured: true,
      allSlotsConfigured: true,
      envDetected: {
        geminiApiKey: true,
        openaiApiKey: false,
        vertexAdc: false,
      },
    });

    const modalHtml = renderToStaticMarkup(
      React.createElement(PluginConnectModal, {
        open: true,
        onClose: noop,
        initialMode: 'api',
        activeStage: 'sources',
        modelStatus: cloudStatus,
      }),
    );
    assert.match(modalHtml, /data-testid="ai-layer-interactive-chat"/);
    assert.match(modalHtml, /data-testid="ai-layer-auto-skill-routing"/);
    assert.match(modalHtml, /01\. 交互对话层/);
    assert.match(modalHtml, /02\. Skill 内容自动调度层/);
    assert.equal(
      /data-testid="pdf-multimodal-model-section"/.test(modalHtml),
      false,
      'Manual PDF multimodal model picker must be removed from user-facing interactive chat setup',
    );

    const pdfSource: ProjectSource = {
      ...createInitialStudioState().sources[0]!,
      id: 'SRC-PAPER-1',
      title: 'Urban Morphology GNN Paper.pdf',
      filename: 'Urban Morphology GNN Paper.pdf',
      modality: 'document',
      meta: '13p PDF',
      dateRecorded: '2026-04-01',
      summary: 'Academic PDF with text, figures, tables, and equations.',
      included: true,
    };

    const baseSlice = createInitialStudioState().slices[0]!;
    const pdfSlices: DataSlice[] = [
      {
        ...baseSlice,
        id: 'SL-TEXT-1',
        sourceId: 'SRC-PAPER-1',
        anchorKind: 'paragraph',
        pageNo: 1,
        headline: 'Hierarchical regionalization of urban morphology across metropolitan blocks',
      },
      {
        ...baseSlice,
        id: 'SL-IMG-1',
        sourceId: 'SRC-PAPER-1',
        anchorKind: 'figure',
        pageNo: 2,
        bbox: { x: 10, y: 18, w: 80, h: 32 },
        headline: 'Fig. 1. Overview of the relation-aware heterogeneous GNN framework.',
      },
      {
        ...baseSlice,
        id: 'SL-TAB-1',
        sourceId: 'SRC-PAPER-1',
        anchorKind: 'table',
        pageNo: 4,
        headline: 'Table 1: Morphological indicator definitions across spatial scales.',
      },
      {
        ...baseSlice,
        id: 'SL-EQ-1',
        sourceId: 'SRC-PAPER-1',
        anchorKind: 'formula',
        pageNo: 5,
        headline: 'Page 5 · Formula (2) · NDVI = (NIR - R) / (NIR + R)',
      },
    ];

    const sourcesHtml = renderToStaticMarkup(
      React.createElement(SourcesStage, {
        projectId: 'proj-paper-test',
        sources: [pdfSource],
        slices: pdfSlices,
        highlightedSliceId: null,
        sourceFilterId: null,
        modalityFilter: null,
        contentCategoryFilter: null,
        signalFilterId: null,
        activeSliceTheme: 'all',
        activeThemeSlug: 'all',
        onUpdateFilters: noop,
        onResetFilters: noop,
      }),
    );

    assert.match(sourcesHtml, /data-testid="slice-content-category-track"/);
    assert.match(sourcesHtml, /data-testid="slice-category-tab-all"/);
    assert.match(sourcesHtml, /data-testid="slice-category-tab-text"/);
    assert.match(sourcesHtml, /data-testid="slice-category-tab-image"/);
    assert.match(sourcesHtml, /data-testid="slice-category-tab-table"/);
    assert.match(sourcesHtml, /data-testid="slice-category-tab-formula"/);
  });
});


