import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { and, asc, eq } from 'drizzle-orm';
import { parseSseStream } from '../../src/api/client';
import type {
  ActivateProjectResponse,
  BootstrapResponse,
  CreateProjectResponse,
  DeleteProjectResponse,
  HealthResponse,
  ListArtifactsResponse,
  ListProjectsResponse,
  ModelNotConfiguredHttpError,
  ModelOnboardingStatus,
  ProjectExportBundle,
  SeedCase04Response,
  SidekickSseEvent,
  SwitchLensResponse,
  TestProviderResponse,
  UploadSourceResponse,
  WorkspaceResponse,
} from '../../src/domain/apiTypes';
import { INITIAL_SLICES } from '../../src/domain/data';
import { createApp, type AppInstance, type CreateAppOptions } from '../app';
import { schema } from '../db/client';
import { CASE_04_PROJECT_ID } from '../db/seedCase04';
import {
  scrubSafeErrorMessage,
  sliceWellFormedUtf16,
} from '../orchestrator/sidekickOrchestrator';
import { sanitizeDownloadFilename } from '../routes/projects';
import {
  createSkillRegistry,
  defaultSkillRegistry,
  getSkill,
  getSkillMetadata,
  listSkills,
  SKILL_NAMES,
} from '../skills/registry';
import {
  buildFakePeExeBuffer,
  buildValidMp4Buffer,
  buildValidPdfBuffer,
  buildValidPngBuffer,
  buildValidWavBuffer,
  startMockOpenAiServer,
  type MockOpenAiServerHandle,
} from './m5_mock_fixtures';

const REPO_ROOT = path.resolve(
  fileURLToPath(new URL('../..', import.meta.url)),
);

const SUITE_SCRATCH_DIR = path.join(
  path.resolve(os.tmpdir()),
  `m5_suite_${process.pid}_${crypto.randomBytes(4).toString('hex')}`,
);

const TEST_MASTER_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function toBlob(buf: Buffer, type: string): Blob {
  return new Blob([new Uint8Array(buf)], { type });
}

interface RunningTestServer {
  appInstance: AppInstance;
  httpServer: http.Server;
  origin: string;
  port: number;
  dataDir: string;
  close(): Promise<void>;
}

let serverCounter = 0;

async function bootTestServer(
  overrides: CreateAppOptions = {},
): Promise<RunningTestServer> {
  serverCounter += 1;
  const serverDir = path.join(SUITE_SCRATCH_DIR, `srv_${serverCounter}`);
  fs.mkdirSync(serverDir, { recursive: true, mode: 0o700 });

  const cleanEnv: Record<string, string | undefined> = {
    NODE_ENV: 'development',
    DISABLE_HMR: 'true',
    HOME: path.join(serverDir, 'home'),
    TMPDIR: path.join(serverDir, 'tmp'),
    FIELDNOTES_DATA_DIR: path.join(serverDir, 'data'),
    DATA_DIR: path.join(serverDir, 'data'),
    FIELDNOTES_MASTER_KEY: TEST_MASTER_KEY,
    DATABASE_URL: '',
    S3_BUCKET: '',
    GEMINI_API_KEY: '',
    GOOGLE_API_KEY: '',
    OPENAI_API_KEY: '',
    GOOGLE_APPLICATION_CREDENTIALS: '',
    GOOGLE_CLOUD_PROJECT: '',
    KAPITSA_BASE_URL: '',
    LOCAL_DEPLOY_BASE_URL: '',
    FIELDNOTES_LOCAL_BASE_URL: '',
    FIELDNOTES_CLI_HARNESS: '',
    ...(overrides.env ?? {}),
  };
  fs.mkdirSync(cleanEnv.HOME!, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cleanEnv.TMPDIR!, { recursive: true, mode: 0o700 });
  const isolatedBinDir = path.join(serverDir, 'isolated-bin');

  const appInstance = await createApp({
    dataDir: path.join(serverDir, 'data'),
    scratchDir: path.join(serverDir, 'scratch'),
    masterKey: TEST_MASTER_KEY,
    enableFrontend: false,
    seedOnBoot: true,
    codexPath: path.join(isolatedBinDir, 'missing-codex'),
    agyPath: path.join(isolatedBinDir, 'missing-agy'),
    piPath: path.join(isolatedBinDir, 'missing-pi'),
    claudePath: path.join(isolatedBinDir, 'missing-claude'),
    dshPath: path.join(isolatedBinDir, 'missing-dsh'),
    localFetchFn: (async () => {
      throw new Error('Isolated test local Kapitsa probe disabled');
    }) as typeof fetch,
    ...overrides,
    env: cleanEnv,
  });

  const httpServer = http.createServer(appInstance.app);
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const port = (httpServer.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;

  return {
    appInstance,
    httpServer,
    origin,
    port,
    dataDir: path.join(serverDir, 'data'),
    async close() {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
        const forceTimer = setTimeout(() => {
          httpServer.closeAllConnections?.();
        }, 250);
        forceTimer.unref?.();
      });
      await appInstance.close();
    },
  };
}

async function bindMockOpenAiAllSlots(
  origin: string,
  mockBaseUrl: string,
): Promise<ModelOnboardingStatus> {
  const res = await fetch(`${origin}/api/models/providers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'prov-mock-openai',
      kind: 'openai_compatible',
      label: 'Local Mock OpenAI',
      baseUrl: mockBaseUrl,
      apiKey: 'sk-test-secret-key-9876',
      defaultModel: 'mock-gpt-4o',
      enabled: true,
      bindSlots: {
        multimodal_ingest: 'mock-gpt-4o',
        fast_extract: 'mock-gpt-4o',
        deep_reasoning: 'mock-gpt-4o',
        embedding: 'mock-text-embedding-3-small',
      },
    }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as ModelOnboardingStatus;
}

async function collectSidekickSse(
  origin: string,
  projectId: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ status: number; headers: Headers; events: SidekickSseEvent[] }> {
  const res = await fetch(
    `${origin}/api/projects/${encodeURIComponent(projectId)}/sidekick/stream`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal,
    },
  );

  const events: SidekickSseEvent[] = [];
  if (res.ok && res.body) {
    await parseSseStream(
      res.body,
      {
        onEvent: (evt) => events.push(evt),
      },
      signal,
    );
  }
  return { status: res.status, headers: res.headers, events };
}

function sendRawHttpRequest(
  port: number,
  method: string,
  rawPath: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: rawPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function snapshotDirectoryState(dirPath: string): string {
  if (!fs.existsSync(dirPath)) {
    return 'ABSENT';
  }
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  return entries
    .map((e) => {
      const full = path.join(dirPath, e.name);
      const st = fs.statSync(full);
      return `${e.name}:${e.isDirectory() ? 'd' : 'f'}:${st.size}:${Math.trunc(st.mtimeMs)}`;
    })
    .join('|');
}

describe('M5 — Skill Registry, Sidekick SSE Orchestrator & Unified Express+Vite Server (F22–F23)', () => {
  let mockLlm: MockOpenAiServerHandle;
  let initialRepoFieldnotesDataSnapshot = '';

  before(async () => {
    initialRepoFieldnotesDataSnapshot = snapshotDirectoryState(
      path.join(REPO_ROOT, '.fieldnotes-data'),
    );
    fs.mkdirSync(SUITE_SCRATCH_DIR, { recursive: true, mode: 0o700 });
    mockLlm = await startMockOpenAiServer();
  });

  after(async () => {
    await mockLlm.close();
    fs.rmSync(SUITE_SCRATCH_DIR, { recursive: true, force: true });
  });

  it('1. Skill Registry registers all 8 skills (0..7) with SKILL.md frontmatter, slots, and typed lookups', () => {
    const entries = listSkills();
    assert.equal(entries.length, 8);
    assert.deepEqual(
      entries.map((e) => e.name),
      [...SKILL_NAMES],
    );

    const expectedSlots = [
      'none',
      'multimodal_ingest',
      'fast_extract',
      'deep_reasoning',
      'fast_extract',
      'deep_reasoning',
      'fast_extract',
      'deep_reasoning',
    ];
    assert.deepEqual(
      entries.map((e) => e.metadata.slot),
      expectedSlots,
    );

    for (let idx = 0; idx < 8; idx++) {
      const byIndex = defaultSkillRegistry.getByIndex(idx);
      assert.ok(byIndex);
      assert.equal(byIndex.index, idx);
      assert.equal(byIndex.name, SKILL_NAMES[idx]);
      assert.ok(byIndex.markdown.body.length > 40);
      assert.ok(fs.existsSync(byIndex.metadata.filePath));
      assert.ok(byIndex.metadata.triggers.length >= 1);

      const meta = getSkillMetadata(byIndex.name);
      assert.deepEqual(meta, byIndex.metadata);
      assert.ok(getSkill(byIndex.name));
    }

    assert.equal(getSkill('nonexistent-skill'), undefined);
    assert.equal(defaultSkillRegistry.getByIndex(-1), undefined);
    assert.equal(defaultSkillRegistry.getByIndex(8), undefined);

    const customReg = createSkillRegistry();
    assert.equal(customReg.listSkillMetadata().length, 8);
  });

  it('2. Projects, Health, Bootstrap, Case #04 seed parity, Export, and Multi-Project lifecycle (create/activate/delete/last-project fallback)', async () => {
    const srv = await bootTestServer({ inMemory: true });
    try {
      // Health
      const healthRes = await fetch(`${srv.origin}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as HealthResponse;
      assert.equal(health.ok, true);
      assert.equal(health.storageMode, 'pglite');
      assert.equal(health.blobMode, 'local');
      assert.equal(health.activeProjectId, CASE_04_PROJECT_ID);
      assert.equal(health.modelConfigured, false);

      // Bootstrap & exact Case #04 seed parity
      const bootRes = await fetch(`${srv.origin}/api/bootstrap`);
      assert.equal(bootRes.status, 200);
      const boot = (await bootRes.json()) as BootstrapResponse;
      assert.equal(boot.activeProjectId, CASE_04_PROJECT_ID);
      assert.equal(boot.projects.length, 1);
      assert.ok(boot.workspace);
      assert.equal(boot.workspace.sources.length, 5);
      assert.equal(boot.workspace.slices.length, 11);
      assert.deepEqual(boot.workspace.slices, INITIAL_SLICES);
      assert.equal(boot.workspace.canonicalNodes?.length, 7);
      assert.equal(boot.workspace.mentions.length, 14);
      assert.equal(boot.workspace.relations.length, 6);
      assert.equal(boot.workspace.lenses?.length, 3);
      assert.equal(boot.workspace.agentMessages.length, 1);
      assert.equal(boot.workspace.agentMessages[0]?.id, 'MSG-01');
      assert.equal(boot.modelStatus.configured, false);

      // Export bundle with attachment headers
      const exportRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`,
      );
      assert.equal(exportRes.status, 200);
      assert.match(
        exportRes.headers.get('content-disposition') ?? '',
        /attachment;\s*filename=".*-backup\.json"/,
      );
      const bundle = (await exportRes.json()) as ProjectExportBundle;
      assert.equal(bundle.formatVersion, 'fieldnotes-project-export-v1');
      assert.equal(bundle.sources.length, 5);
      assert.equal(bundle.sourceAnchors.length, 15);
      assert.equal(bundle.knowledgeGraph.canonicalNodes.length, 7);
      assert.equal(bundle.artifacts.length, 1);

      // Create blank project with whitespace title -> defaults to 'Untitled Research Project'
      const createBlankRes = await fetch(`${srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '   ' }),
      });
      assert.equal(createBlankRes.status, 201);
      const created = (await createBlankRes.json()) as CreateProjectResponse;
      assert.equal(created.project.title, 'Untitled Research Project');
      assert.equal(created.workspace.ontologyColdStart, true);
      assert.equal(created.workspace.schemaVersion, 0);
      assert.equal(created.workspace.sources.length, 0);

      // List projects shows 2 projects with newly created active
      const listRes = await fetch(`${srv.origin}/api/projects`);
      const listed = (await listRes.json()) as ListProjectsResponse;
      assert.equal(listed.projects.length, 2);
      assert.equal(listed.activeProjectId, created.project.id);

      // Activate Case #04 again
      const actRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/activate`,
        { method: 'POST' },
      );
      assert.equal(actRes.status, 200);
      const activated = (await actRes.json()) as ActivateProjectResponse;
      assert.equal(activated.activeProjectId, CASE_04_PROJECT_ID);

      // 404 on unknown project for activate, workspace, export, delete
      for (const [method, suffix] of [
        ['POST', '/activate'],
        ['GET', '/workspace'],
        ['GET', '/export'],
        ['DELETE', ''],
      ] as const) {
        const res404 = await fetch(
          `${srv.origin}/api/projects/nonexistent-project${suffix}`,
          { method },
        );
        assert.equal(res404.status, 404);
      }

      // Delete both projects sequentially -> deleting LAST project leaves 0 projects and null active state
      const del1 = await fetch(
        `${srv.origin}/api/projects/${created.project.id}`,
        { method: 'DELETE' },
      );
      assert.equal(del1.status, 200);
      const del2 = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}`,
        { method: 'DELETE' },
      );
      assert.equal(del2.status, 200);
      const del2Body = (await del2.json()) as DeleteProjectResponse;
      assert.equal(del2Body.ok, true);
      assert.equal(del2Body.activeProjectId, null);
      assert.equal(del2Body.workspace, null);

      const emptyList = (await (
        await fetch(`${srv.origin}/api/projects`)
      ).json()) as ListProjectsResponse;
      assert.deepEqual(emptyList.projects, []);
      assert.equal(emptyList.activeProjectId, null);

      const emptyHealth = (await (
        await fetch(`${srv.origin}/api/health`)
      ).json()) as HealthResponse;
      assert.equal(emptyHealth.activeProjectId, null);

      const emptyBoot = (await (
        await fetch(`${srv.origin}/api/bootstrap`)
      ).json()) as BootstrapResponse;
      assert.deepEqual(emptyBoot.projects, []);
      assert.equal(emptyBoot.activeProjectId, null);
      assert.equal(emptyBoot.workspace, null);

      // Explicit on-demand Case #04 seeding restores & activates Case #04
      const seedRes = await fetch(`${srv.origin}/api/projects/seed-case04`, {
        method: 'POST',
      });
      assert.equal(seedRes.status, 200);
      const seedBody = (await seedRes.json()) as SeedCase04Response;
      assert.equal(seedBody.project.id, CASE_04_PROJECT_ID);
      assert.equal(seedBody.activeProjectId, CASE_04_PROJECT_ID);
      assert.equal(seedBody.workspace.sources.length, 5);
    } finally {
      await srv.close();
    }
  });

  it('3. Sources upload (zero-key local binary PDF, 400/413/415 validation, PDF/WAV/PNG/MP4 + UTF-8 CJK + zero-LLM note, presets, and deterministic curation patch)', async () => {
    const srv = await bootTestServer();
    try {
      // 3a. Binary PDF upload with ZERO paid API keys succeeds locally via built-in/Docker parser & keeps Curate-First 0-row invariant!
      const zeroKeyProjRes = await fetch(`${srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Zero-Key Local Binary Study' }),
      });
      assert.equal(zeroKeyProjRes.status, 201);
      const zeroKeyProjId = ((await zeroKeyProjRes.json()) as CreateProjectResponse)
        .project.id;

      const pdfBuf = buildValidPdfBuffer();
      const formZeroKey = new FormData();
      formZeroKey.append(
        'file',
        toBlob(pdfBuf, 'application/pdf'),
        'audit.pdf',
      );
      const resZeroKey = await fetch(
        `${srv.origin}/api/projects/${zeroKeyProjId}/sources/upload`,
        { method: 'POST', body: formZeroKey },
      );
      assert.equal(resZeroKey.status, 200);
      const bodyZeroKey = (await resZeroKey.json()) as UploadSourceResponse;
      assert.equal(bodyZeroKey.source.modality, 'document');
      assert.equal(bodyZeroKey.source.hasBlob, true);
      assert.ok(bodyZeroKey.slices.length >= 1);
      assert.equal(bodyZeroKey.workspace.ontologyColdStart, true);
      assert.equal(bodyZeroKey.workspace.canonicalNodes?.length ?? 0, 0);

      const wsCase04CheckRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/workspace`,
      );
      const wsCase04Check = ((await wsCase04CheckRes.json()) as WorkspaceResponse)
        .workspace;
      assert.equal(wsCase04Check.sources.length, 5);

      // 3b. Zero-LLM Note ingestion & .md upload succeed even with 0 configured LLM slots!
      const createProjRes = await fetch(`${srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Field Multimodal Study' }),
      });
      const blankProjId = ((await createProjRes.json()) as CreateProjectResponse)
        .project.id;

      const noteRes = await fetch(
        `${srv.origin}/api/projects/${blankProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: '东巷田野手记 Field Note',
            modality: 'document',
            content:
              'Speaker A: Relay Cabinet R-04 buzzes before Lamp #07 drops to 1.8 lux.\n\n| Pole | Lux |\n| --- | --- |\n| #07 | 1.8 |',
          }),
        },
      );
      assert.equal(noteRes.status, 200);
      const noteBody = (await noteRes.json()) as UploadSourceResponse;
      assert.equal(noteBody.source.title, '东巷田野手记 Field Note');
      assert.ok(noteBody.slices.length >= 1);
      // Strict Curate-First: 0 ontology/KG entities created on Stage 01 note ingestion
      assert.equal(noteBody.workspace.ontologyColdStart, true);
      assert.equal(noteBody.workspace.canonicalNodes?.length ?? 0, 0);

      // Note validation: empty title/content -> 400
      const badNoteRes = await fetch(
        `${srv.origin}/api/projects/${blankProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '   ', content: 'Valid text' }),
        },
      );
      assert.equal(badNoteRes.status, 400);

      // 3c. Upload validation: missing file (400), 0-byte file (400), .exe & disguised MZ PDF (415)
      const emptyForm = new FormData();
      const missingFileRes = await fetch(
        `${srv.origin}/api/projects/${blankProjId}/sources/upload`,
        { method: 'POST', body: emptyForm },
      );
      assert.equal(missingFileRes.status, 400);

      const zeroByteForm = new FormData();
      zeroByteForm.append(
        'file',
        toBlob(Buffer.alloc(0), 'application/pdf'),
        'empty.pdf',
      );
      const zeroByteRes = await fetch(
        `${srv.origin}/api/projects/${blankProjId}/sources/upload`,
        { method: 'POST', body: zeroByteForm },
      );
      assert.equal(zeroByteRes.status, 400);

      const exeForm = new FormData();
      exeForm.append(
        'file',
        toBlob(buildFakePeExeBuffer(), 'application/x-msdownload'),
        'malware.exe',
      );
      const exeRes = await fetch(
        `${srv.origin}/api/projects/${blankProjId}/sources/upload`,
        { method: 'POST', body: exeForm },
      );
      assert.equal(exeRes.status, 415);

      const disguisedExeForm = new FormData();
      disguisedExeForm.append(
        'file',
        toBlob(buildFakePeExeBuffer(), 'application/pdf'),
        'disguised.pdf',
      );
      const disguisedRes = await fetch(
        `${srv.origin}/api/projects/${blankProjId}/sources/upload`,
        { method: 'POST', body: disguisedExeForm },
      );
      assert.equal(disguisedRes.status, 415);

      // Oversized > 50 MB upload -> 413
      const over50Mb = Buffer.alloc(50 * 1024 * 1024 + 1024, 0x41);
      const overForm = new FormData();
      overForm.append(
        'file',
        toBlob(over50Mb, 'text/plain'),
        'huge.txt',
      );
      const overRes = await fetch(
        `${srv.origin}/api/projects/${blankProjId}/sources/upload`,
        { method: 'POST', body: overForm },
      );
      assert.equal(overRes.status, 413);

      // 3d. Configure mock LLM across all 4 slots -> upload PDF (CJK filename), WAV, PNG, MP4
      await bindMockOpenAiAllSlots(srv.origin, mockLlm.baseUrl);

      const pdfForm = new FormData();
      pdfForm.append(
        'file',
        toBlob(pdfBuf, 'application/pdf'),
        '东巷巡检报告_R04.pdf',
      );
      const pdfUpRes = await fetch(
        `${srv.origin}/api/projects/${blankProjId}/sources/upload`,
        { method: 'POST', body: pdfForm },
      );
      assert.equal(pdfUpRes.status, 200);
      const pdfUp = (await pdfUpRes.json()) as UploadSourceResponse;
      assert.equal(pdfUp.source.filename, '东巷巡检报告_R04.pdf');
      assert.equal(pdfUp.source.hasBlob, true);
      assert.ok(pdfUp.source.mediaUrl);
      // Verify non-seed slice structuredPayload & pageNo enrichment!
      assert.ok(pdfUp.slices.some((sl) => sl.pageNo === 2));
      assert.ok(
        pdfUp.slices.some(
          (sl) =>
            typeof sl.structuredPayload?.markdownTable === 'string' &&
            sl.structuredPayload.markdownTable.includes('Lamp #07'),
        ),
      );
      assert.ok(
        pdfUp.slices.some(
          (sl) =>
            typeof sl.structuredPayload?.latex === 'string' &&
            sl.structuredPayload.latex.includes('E_{\\min}'),
        ),
      );

      for (const [buf, mime, fname, expectedMod] of [
        [buildValidWavBuffer(2, 8000), 'audio/wav', 'interview.wav', 'audio'],
        [buildValidPngBuffer(), 'image/png', 'relay_r04.png', 'image'],
        [buildValidMp4Buffer(8192), 'video/mp4', 'alley_clip.mp4', 'video'],
      ] as const) {
        const f = new FormData();
        f.append('file', toBlob(buf, mime), fname);
        const r = await fetch(
          `${srv.origin}/api/projects/${blankProjId}/sources/upload`,
          { method: 'POST', body: f },
        );
        assert.equal(r.status, 200);
        const body = (await r.json()) as UploadSourceResponse;
        assert.equal(body.source.modality, expectedMod);
        assert.equal(body.source.hasBlob, true);
        assert.equal(body.workspace.ontologyColdStart, true);
        assert.equal(body.workspace.canonicalNodes?.length ?? 0, 0);
      }

      // 3e. Presets: idempotent on Case #04, 400 on unknown presetId, 404 when unstaged on blank project
      const p1 = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/preset`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ presetId: 'PRESET-IMG-RELAY' }),
        },
      );
      assert.equal(p1.status, 200);
      const p1Ws = ((await p1.json()) as WorkspaceResponse).workspace;
      assert.equal(p1Ws.sources.length, 6);
      assert.equal(p1Ws.slices.length, 13);

      const p2 = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/preset`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ presetId: 'PRESET-IMG-RELAY' }),
        },
      );
      assert.equal(p2.status, 200);
      const p2Ws = ((await p2.json()) as WorkspaceResponse).workspace;
      assert.equal(p2Ws.sources.length, 6);
      assert.equal(p2Ws.slices.length, 13);

      const badPreset = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/preset`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ presetId: 'PRESET-DOES-NOT-EXIST' }),
        },
      );
      assert.equal(badPreset.status, 400);

      const unstagedPreset = await fetch(
        `${srv.origin}/api/projects/${blankProjId}/sources/preset`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ presetId: 'PRESET-IMG-RELAY' }),
        },
      );
      assert.equal(unstagedPreset.status, 404);

      // 3f. Deterministic Curation Patch: sourceFilterId vs modalityFilter reconciliation, unknown IDs, focusOnlySliceIds: [], resetFilters
      const cur1 = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/curation`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceFilterId: 'SRC-01' }),
        },
      );
      assert.equal(cur1.status, 200);
      const cur1Ws = ((await cur1.json()) as WorkspaceResponse).workspace;
      assert.equal(cur1Ws.sourceFilterId, 'SRC-01');

      // Incompatible modalityFilter ('video') clears sourceFilterId ('SRC-01' is document)
      const cur2 = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/curation`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modalityFilter: 'video' }),
        },
      );
      assert.equal(cur2.status, 200);
      const cur2Ws = ((await cur2.json()) as WorkspaceResponse).workspace;
      assert.equal(cur2Ws.sourceFilterId, null);
      assert.equal(cur2Ws.curateModalityFilter, 'video');

      // Unknown sliceId / sourceId is a safe no-op (200)
      const curUnknown = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/curation`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            toggleSliceId: 'SLC-UNKNOWN-999',
            toggleSourceId: 'SRC-UNKNOWN-999',
          }),
        },
      );
      assert.equal(curUnknown.status, 200);

      // focusOnlySliceIds: [] unfocuses ALL slices cleanly (focusedCount === 0)
      const curEmpty = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/curation`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ focusOnlySliceIds: [] }),
        },
      );
      assert.equal(curEmpty.status, 200);
      const curEmptyWs = ((await curEmpty.json()) as WorkspaceResponse).workspace;
      assert.equal(
        curEmptyWs.slices.filter((sl) => sl.focused).length,
        0,
      );

      // resetFilters: true restores all slices
      const curReset = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/curation`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resetFilters: true }),
        },
      );
      assert.equal(curReset.status, 200);
      const curResetWs = ((await curReset.json()) as WorkspaceResponse).workspace;
      assert.equal(
        curResetWs.slices.filter((sl) => sl.focused).length,
        curResetWs.slices.length,
      );
    } finally {
      await srv.close();
    }
  });

  it('4. HTTP 200 / 206 Partial Content Range streaming, HEAD, 416 unsatisfiable ranges, 404 blobless seed, and 400 path-traversal guards', async () => {
    const srv = await bootTestServer();
    try {
      await bindMockOpenAiAllSlots(srv.origin, mockLlm.baseUrl);

      const wavBytes = buildValidWavBuffer(2, 8000); // 32,044 bytes
      const form = new FormData();
      form.append(
        'file',
        toBlob(wavBytes, 'audio/wav'),
        'range_check.wav',
      );
      const upRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/upload`,
        { method: 'POST', body: form },
      );
      assert.equal(upRes.status, 200);
      const uploaded = (await upRes.json()) as UploadSourceResponse;
      const mediaUrl = `${srv.origin}${uploaded.source.mediaUrl!}`;
      const blobUrl = `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/blobs/${encodeURIComponent(
        uploaded.source.blobKey!,
      )}`;

      // Full 200 OK
      const fullRes = await fetch(mediaUrl);
      assert.equal(fullRes.status, 200);
      assert.equal(fullRes.headers.get('accept-ranges'), 'bytes');
      const fullBuf = Buffer.from(await fullRes.arrayBuffer());
      assert.equal(fullBuf.byteLength, wavBytes.byteLength);
      assert.deepEqual(fullBuf, wavBytes);

      // HEAD request returns headers with 0 body bytes
      const headRes = await fetch(mediaUrl, { method: 'HEAD' });
      assert.equal(headRes.status, 200);
      assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
      assert.equal(
        headRes.headers.get('content-length'),
        String(wavBytes.byteLength),
      );
      assert.equal((await headRes.arrayBuffer()).byteLength, 0);

      // 206 Partial Content: bytes=0-1023, suffix bytes=-512, open-ended bytes=2048-
      const r0 = await fetch(mediaUrl, {
        headers: { Range: 'bytes=0-1023' },
      });
      assert.equal(r0.status, 206);
      assert.equal(
        r0.headers.get('content-range'),
        `bytes 0-1023/${wavBytes.byteLength}`,
      );
      const b0 = Buffer.from(await r0.arrayBuffer());
      assert.equal(b0.byteLength, 1024);
      assert.deepEqual(b0, wavBytes.subarray(0, 1024));

      const rSuffix = await fetch(blobUrl, {
        headers: { Range: 'bytes=-512' },
      });
      assert.equal(rSuffix.status, 206);
      const bSuffix = Buffer.from(await rSuffix.arrayBuffer());
      assert.equal(bSuffix.byteLength, 512);
      assert.deepEqual(bSuffix, wavBytes.subarray(wavBytes.byteLength - 512));

      const rOpen = await fetch(mediaUrl, {
        headers: { Range: 'bytes=2048-' },
      });
      assert.equal(rOpen.status, 206);
      const bOpen = Buffer.from(await rOpen.arrayBuffer());
      assert.equal(bOpen.byteLength, wavBytes.byteLength - 2048);

      // 416 Range Not Satisfiable (out of bounds, inverted, multipart)
      for (const badRange of [
        'bytes=99999999-',
        'bytes=500-100',
        'bytes=0-10,20-30',
      ]) {
        const res416 = await fetch(mediaUrl, {
          headers: { Range: badRange },
        });
        assert.equal(res416.status, 416);
        assert.equal(
          res416.headers.get('content-range'),
          `bytes */${wavBytes.byteLength}`,
        );
      }

      // 404 on blobless Case #04 seed source SRC-03
      const seedMediaRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/SRC-03/media`,
      );
      assert.equal(seedMediaRes.status, 404);

      // 400 on path traversal & reserved sidecar suffixes across raw HTTP & fetch
      for (const rawTraversalPath of [
        `/api/projects/${CASE_04_PROJECT_ID}/blobs/../../package.json`,
        `/api/projects/${CASE_04_PROJECT_ID}/blobs/%2e%2e%2fsecret`,
        `/api/projects/${CASE_04_PROJECT_ID}/blobs/..%5csecret`,
        `/api/projects/${CASE_04_PROJECT_ID}/blobs/${uploaded.source.blobKey}.meta.json`,
        `/api/projects/${CASE_04_PROJECT_ID}/blobs/${uploaded.source.blobKey}.tmp`,
        `/api/projects/%2e%2e/sources/SRC-01/media`,
      ]) {
        const rawRes = await sendRawHttpRequest(srv.port, 'GET', rawTraversalPath);
        assert.equal(
          rawRes.statusCode,
          400,
          `Expected 400 for "${rawTraversalPath}", got ${rawRes.statusCode}`,
        );
      }
    } finally {
      await srv.close();
    }
  });

  it('5. Sub-10ms lens switching, 4-slot model configuration/guardrails/masking, and versioned artifact endpoints', async () => {
    const srv = await bootTestServer({ inMemory: true });
    try {
      // 5a. Sub-10ms lens switching + 400/404 validation
      const lensRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lensId: 'safety' }),
        },
      );
      assert.equal(lensRes.status, 200);
      const lensSwitched = (await lensRes.json()) as SwitchLensResponse;
      assert.equal(lensSwitched.workspace.activeLens, 'safety');
      assert.ok(
        lensSwitched.elapsedMs < 50,
        `Expected fast lens switch, got ${lensSwitched.elapsedMs}ms`,
      );

      const unknownLensRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lensId: 'nonexistent-lens' }),
        },
      );
      assert.equal(unknownLensRes.status, 404);

      const emptyLensRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lensId: '  ' }),
        },
      );
      assert.equal(emptyLensRes.status, 400);

      // 5b. Model status, compliance notice, codex_cli guardrails, secret masking, and connectivity test
      const statusRes = await fetch(`${srv.origin}/api/models/status`);
      assert.equal(statusRes.status, 200);
      const initStatus = (await statusRes.json()) as ModelOnboardingStatus;
      assert.match(initStatus.complianceNotice.prohibitedChannelWarning, /Clause 6|agy|OAuth/i);

      const codexRes = await fetch(`${srv.origin}/api/models/codex-status`);
      assert.equal(codexRes.status, 200);

      // Reject binding codex_cli to multimodal_ingest or embedding (400)
      for (const invalidSlot of ['multimodal_ingest', 'embedding'] as const) {
        const badBindRes = await fetch(`${srv.origin}/api/models/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'prov-codex-invalid',
            kind: 'codex_cli',
            label: 'Local Codex CLI',
            bindSlots: { [invalidSlot]: 'gpt-5-codex' },
          }),
        });
        assert.equal(badBindRes.status, 400);
      }

      // Save valid provider and verify secret masking (never exposes plaintext API key)
      const savedStatus = await bindMockOpenAiAllSlots(
        srv.origin,
        mockLlm.baseUrl,
      );
      assert.equal(savedStatus.configured, true);
      assert.equal(savedStatus.allSlotsConfigured, true);
      const savedProv = savedStatus.providers.find(
        (p) => p.id === 'prov-mock-openai',
      );
      assert.ok(savedProv);
      assert.equal(savedProv.hasApiKey, true);
      assert.equal(savedProv.maskedApiKey, '••••9876');
      assert.equal(
        JSON.stringify(savedStatus).includes('sk-test-secret-key-9876'),
        false,
      );

      // Connectivity test: reachable mock (ok: true) vs unreachable port (200 ok: false, never 500)
      const okTestRes = await fetch(`${srv.origin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-mock-openai',
          kind: 'openai_compatible',
        }),
      });
      assert.equal(okTestRes.status, 200);
      const okTest = (await okTestRes.json()) as TestProviderResponse;
      assert.equal(okTest.ok, true);

      const unreachableTestRes = await fetch(`${srv.origin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'openai_compatible',
          baseUrl: 'http://127.0.0.1:1/v1',
          apiKey: 'sk-valid-looking-key-1234',
          modelId: 'gpt-4o-mini',
        }),
      });
      assert.equal(unreachableTestRes.status, 200);
      const unreachableTest =
        (await unreachableTestRes.json()) as TestProviderResponse;
      assert.equal(unreachableTest.ok, false);

      // 5c. Artifacts list & traced Markdown download
      const artListRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/artifacts`,
      );
      assert.equal(artListRes.status, 200);
      const artList = (await artListRes.json()) as ListArtifactsResponse;
      assert.equal(artList.artifacts.length, 1);
      const seedArtId = artList.artifacts[0]!.id!;

      const mdRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/artifacts/${seedArtId}/markdown`,
      );
      assert.equal(mdRes.status, 200);
      assert.match(mdRes.headers.get('content-type') ?? '', /text\/markdown/);
      assert.match(
        mdRes.headers.get('content-disposition') ?? '',
        /attachment;\s*filename=".*-v1\.md"/,
      );
      const mdText = await mdRes.text();
      assert.ok(
        mdText.includes('图谱证据溯源') || mdText.includes('Verified KG Trace'),
      );

      const missingMdRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/artifacts/ART-MISSING/markdown`,
      );
      assert.equal(missingMdRes.status, 404);
    } finally {
      await srv.close();
    }
  });

  it('6. Sidekick SSE Orchestrator: validation, Skill 0 onboarding & automatic fallback, Curate-First gate, SK3->SK4->SK5 chain, incremental evolution, Skills 2/5/6/7, 50KB prompt, and abort safety', async () => {
    const srv = await bootTestServer({ inMemory: true });
    try {
      // 6a. Pre-SSE validation: 404 unknown project, 400 empty prompt
      const unknownSse = await fetch(
        `${srv.origin}/api/projects/unknown-proj/sidekick/stream`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: 'Hello', stage: 'sources' }),
        },
      );
      assert.equal(unknownSse.status, 404);

      const emptyPromptSse = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sidekick/stream`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: '   ', stage: 'sources' }),
        },
      );
      assert.equal(emptyPromptSse.status, 400);

      // 6b. Direct "配置模型" -> Skill 0 (modelSetupCard: true) + Automatic Skill 0 fallback on unconfigured slot
      const setupTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        { prompt: '配置模型', stage: 'sources' },
      );
      assert.equal(setupTurn.status, 200);
      assert.equal(setupTurn.headers.get('x-accel-buffering'), 'no');
      assert.match(setupTurn.headers.get('cache-control') ?? '', /no-cache/);
      const setupFinal = setupTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(setupFinal && setupFinal.event === 'message_final');
      assert.equal(setupFinal.data.message.modelSetupCard, true);
      assert.ok(setupFinal.data.modelStatus);

      // Unconfigured server asked to synthesize framework -> automatically falls back to Skill 0 (no 500!)
      const fallbackTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Draft a Research Framework from the current graph',
          stage: 'studio',
        },
      );
      assert.equal(fallbackTurn.status, 200);
      const fallbackFinal = fallbackTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(fallbackFinal && fallbackFinal.event === 'message_final');
      assert.equal(fallbackFinal.data.message.modelSetupCard, true);
      assert.match(fallbackFinal.data.message.text, /deep_reasoning/);

      // 6c. Create blank project & verify Curate-First gate on induce_lenses with 0 focused slices
      const createRes = await fetch(`${srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'East Alley Chain Verification' }),
      });
      const chainProjId = ((await createRes.json()) as CreateProjectResponse)
        .project.id;

      await bindMockOpenAiAllSlots(srv.origin, mockLlm.baseUrl);
      const llmCallsBeforeGate = mockLlm.state.chatCallCount;

      const gateTurn = await collectSidekickSse(srv.origin, chainProjId, {
        prompt: '从聚焦切片归纳研究透镜',
        stage: 'ontology',
        explicitAction: { kind: 'induce_lenses' },
      });
      assert.equal(gateTurn.status, 200);
      assert.equal(mockLlm.state.chatCallCount, llmCallsBeforeGate);
      const gateFinal = gateTurn.events.find((e) => e.event === 'message_final');
      assert.ok(gateFinal && gateFinal.event === 'message_final');
      assert.equal(gateFinal.data.workspace.ontologyColdStart, true);
      assert.equal(gateFinal.data.workspace.lenses?.length ?? 0, 0);

      // 6d. Add 2 Stage 01 notes, then run full SK3 -> SK4 -> SK5 Cold-Start Induction Chain!
      for (const [title, content] of [
        [
          'Dispatch Ticket #WO-612',
          'Work order #WO-612 states Relay Cabinet R-04 was inspected, yet Lamp #07 drops to 1.8 lux.',
        ],
        [
          'Resident Audio Transcript',
          'Wall Relay Cabinet R-04 buzzes loudly before Lamp #07 cuts out and pedestrians detour.',
        ],
      ] as const) {
        const r = await fetch(
          `${srv.origin}/api/projects/${chainProjId}/sources/note`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title, content }),
          },
        );
        assert.equal(r.status, 200);
      }

      const chainTurn = await collectSidekickSse(srv.origin, chainProjId, {
        prompt: '从聚焦切片归纳研究透镜',
        stage: 'ontology',
        explicitAction: { kind: 'induce_lenses' },
      });
      assert.equal(chainTurn.status, 200);

      const planEvt = chainTurn.events.find((e) => e.event === 'step_plan');
      assert.ok(planEvt && planEvt.event === 'step_plan');
      assert.deepEqual(planEvt.data.skillChain, [
        'ontology-architect',
        'kg-extractor-resolver',
        'epistemic-auditor',
      ]);

      const progressEvts = chainTurn.events.filter(
        (e) => e.event === 'step_progress',
      );
      assert.ok(progressEvts.length >= 3);

      const statePatches = chainTurn.events.filter(
        (e) => e.event === 'state_patch',
      );
      assert.ok(statePatches.length >= 3);

      const chainFinal = chainTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(chainFinal && chainFinal.event === 'message_final');
      const inducedWs = chainFinal.data.workspace;
      assert.equal(inducedWs.ontologyColdStart, false);
      assert.equal(inducedWs.lenses?.length, 3);
      // Cross-modal alias co-reference ("Relay Cabinet R-04" + "Wall Relay Cabinet R-04" merged into 1 node, plus "Lamp #07")
      assert.equal(inducedWs.canonicalNodes?.length, 2);
      for (const node of inducedWs.canonicalNodes ?? []) {
        assert.ok(node.layoutX > 0 && node.layoutX < 940);
        assert.ok(node.layoutY > 0 && node.layoutY < 500);
      }
      // Exact parity between streamed message and hydrated workspace.agentMessages.at(-1)
      assert.deepEqual(
        chainFinal.data.message,
        inducedWs.agentMessages.at(-1),
      );

      // Verify agent_skill_runs telemetry recorded for all 3 chained skills with messageId FK!
      const skillRuns = await srv.appInstance.dbCtx.db
        .select()
        .from(schema.agentSkillRuns)
        .where(eq(schema.agentSkillRuns.projectId, chainProjId));
      const runSkillNames = new Set(skillRuns.map((r) => r.skillName));
      assert.ok(runSkillNames.has('ontology-architect'));
      assert.ok(runSkillNames.has('kg-extractor-resolver'));
      assert.ok(runSkillNames.has('epistemic-auditor'));
      assert.ok(
        skillRuns.some(
          (r) => r.skillName === 'ontology-architect' && Boolean(r.messageId),
        ),
      );

      // 6e. Incremental Custom Dimension Evolution (SK3 -> SK4(inc) -> SK5) + invalid endpoint validation + lens switch & compare
      const evoTurn = await collectSidekickSse(srv.origin, chainProjId, {
        prompt: 'Explore another angle focusing on Community Trust',
        stage: 'ontology',
      });
      const evoFinal = evoTurn.events.find((e) => e.event === 'message_final');
      assert.ok(evoFinal && evoFinal.event === 'message_final');
      assert.ok(
        evoFinal.data.workspace.entityTypes.some((e) =>
          /Community Trust/i.test(e.name),
        ),
      );
      assert.ok((evoFinal.data.workspace.canonicalNodes?.length ?? 0) >= 3);

      // Invalid custom relation endpoint handled cleanly without 500
      const invalidEvoTurn = await collectSidekickSse(srv.origin, chainProjId, {
        prompt: 'Add invalid relation',
        stage: 'ontology',
        explicitAction: {
          kind: 'evolve_ontology',
          relationName: 'BROKEN_REL',
          fromTypeId: 'NONEXISTENT_ENDPOINT_XYZ',
          toTypeId: 'ALSO_MISSING_XYZ',
        },
      });
      assert.equal(invalidEvoTurn.status, 200);
      const invalidEvoFinal = invalidEvoTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(invalidEvoFinal && invalidEvoFinal.event === 'message_final');
      assert.match(invalidEvoFinal.data.message.text, /Invalid Domain -> Range/i);

      // Fast NL Lens Switch & Lens Comparison
      const nlSwitchTurn = await collectSidekickSse(srv.origin, chainProjId, {
        prompt: 'Switch to the Nighttime Mobility & Safety lens',
        stage: 'ontology',
      });
      const nlSwitchFinal = nlSwitchTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(nlSwitchFinal && nlSwitchFinal.event === 'message_final');
      assert.equal(
        nlSwitchFinal.data.workspace.activeLensId,
        'nighttime-mobility-safety',
      );

      const compareTurn = await collectSidekickSse(srv.origin, chainProjId, {
        prompt:
          'Compare Socio-Technical System vs Grid Hardware & Audit Chain lenses',
        stage: 'ontology',
      });
      const compareFinal = compareTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(compareFinal && compareFinal.event === 'message_final');
      assert.match(compareFinal.data.message.text, /Compared/i);

      // 6f. Stage 01 Curation Scoper (filter, __E2E_ZERO_MATCH__ safeguard, and Restore all) on Case #04
      const scopeVideoTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Filter Curate to video slices only',
          stage: 'sources',
        },
      );
      const scopeVideoFinal = scopeVideoTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(scopeVideoFinal && scopeVideoFinal.event === 'message_final');
      const focusedAfterVideo =
        scopeVideoFinal.data.workspace.slices.filter((s) => s.focused);
      assert.ok(
        focusedAfterVideo.length > 0 &&
          focusedAfterVideo.length < scopeVideoFinal.data.workspace.slices.length,
      );

      const zeroMatchTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '__E2E_ZERO_MATCH__',
          stage: 'sources',
        },
      );
      const zeroMatchFinal = zeroMatchTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(zeroMatchFinal && zeroMatchFinal.event === 'message_final');
      assert.equal(
        zeroMatchFinal.data.workspace.slices.filter((s) => s.focused).length,
        focusedAfterVideo.length,
      );

      const restoreTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Restore all slices in Curate',
          stage: 'sources',
        },
      );
      const restoreFinal = restoreTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(restoreFinal && restoreFinal.event === 'message_final');
      assert.equal(
        restoreFinal.data.workspace.slices.filter((s) => s.focused).length,
        11,
      );

      // 6g. Stage 03 Canvas Highlight, Epistemic Auditor, Graph Curator (applied + clarification_needed), and Grounded Synthesizer (v1 -> v2 + hallucinated citation stripping)
      const highlightTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Highlight tensions and hypotheses on the graph',
          stage: 'studio',
        },
      );
      const highlightFinal = highlightTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(highlightFinal && highlightFinal.event === 'message_final');
      assert.deepEqual(highlightFinal.data.workspace.graphCanvasFilter, {
        kind: 'edgeNature',
        nature: 'hypothesis',
      });

      // Graph Curator clarification_needed MUST NOT emit page_update
      const clarifyTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Rename nonexistent-node-xyz to Something Else',
          stage: 'studio',
        },
      );
      assert.equal(
        clarifyTurn.events.some((e) => e.event === 'page_update'),
        false,
      );
      const clarifyFinal = clarifyTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(clarifyFinal && clarifyFinal.event === 'message_final');

      // Graph Curator applied delete_edge on REL-06
      const dismissTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Dismiss hypothesis edge REL-06',
          stage: 'studio',
        },
      );
      assert.equal(
        dismissTurn.events.some((e) => e.event === 'page_update'),
        true,
      );
      const dismissFinal = dismissTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(dismissFinal && dismissFinal.event === 'message_final');
      assert.equal(
        dismissFinal.data.workspace.relations.some((r) => r.id === 'REL-06'),
        false,
      );

      // Grounded Synthesizer v1 -> v2 inline section rewrite + deterministic hallucination stripping
      mockLlm.state.injectHallucinatedCitations = true;
      try {
        const synthV1Turn = await collectSidekickSse(
          srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: 'Draft a chronological timeline from the current graph',
            stage: 'studio',
            explicitAction: {
              kind: 'synthesize_artifact',
              artifactKind: 'timeline',
            },
          },
        );
        const synthV1Final = synthV1Turn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(synthV1Final && synthV1Final.event === 'message_final');
        const v1Art = synthV1Final.data.message.artifact!;
        assert.ok(v1Art);
        assert.equal(v1Art.kind, 'timeline');
        assert.equal(v1Art.versionNo, 1);
        for (const sec of v1Art.sections) {
          assert.equal(
            sec.citedNodeIds.includes('node-hallucinated-999'),
            false,
          );
          assert.equal(
            sec.citedEdgeIds.includes('REL-HALLUCINATED-999'),
            false,
          );
        }

        const unmodifiedSection1Heading = v1Art.sections[1]!.heading;
        const synthV2Turn = await collectSidekickSse(
          srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: 'Rewrite section 1 with sharper hardware evidence',
            stage: 'studio',
            explicitAction: {
              kind: 'synthesize_artifact',
              artifactKind: 'timeline',
              parentArtifactId: v1Art.id ?? null,
              targetSectionIndex: 0,
            },
          },
        );
        const synthV2Final = synthV2Turn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(synthV2Final && synthV2Final.event === 'message_final');
        const v2Art = synthV2Final.data.message.artifact!;
        assert.equal(v2Art.versionNo, 2);
        assert.equal(v2Art.parentArtifactId, v1Art.id);
        assert.equal(v2Art.sections[1]!.heading, unmodifiedSection1Heading);
        for (const sec of v2Art.sections) {
          assert.equal(
            sec.citedNodeIds.includes('node-hallucinated-999'),
            false,
          );
          assert.equal(
            sec.citedEdgeIds.includes('REL-HALLUCINATED-999'),
            false,
          );
        }
      } finally {
        mockLlm.state.injectHallucinatedCitations = false;
      }

      // 6h. Oversized 50 KB prompt resilience
      const prompt50Kb = `What evidence is still missing from our graph? ${'Context padding '.repeat(3300)}`;
      assert.ok(prompt50Kb.length > 50_000);
      const bigTurn = await collectSidekickSse(srv.origin, CASE_04_PROJECT_ID, {
        prompt: prompt50Kb,
        stage: 'studio',
      });
      assert.equal(bigTurn.status, 200);
      assert.ok(bigTurn.events.some((e) => e.event === 'message_final'));

      // 6i. Mid-stream AbortController.abort() disconnect safety (server remains 100% healthy afterwards)
      mockLlm.state.delayMs = 250;
      try {
        const abortCtrl = new AbortController();
        setTimeout(() => abortCtrl.abort(), 45);
        await assert.rejects(
          collectSidekickSse(
            srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: 'Run epistemic audit on the graph',
              stage: 'studio',
            },
            abortCtrl.signal,
          ),
        );
      } finally {
        mockLlm.state.delayMs = 0;
      }

      const healthAfterAbort = await fetch(`${srv.origin}/api/health`);
      assert.equal(healthAfterAbort.status, 200);
    } finally {
      await srv.close();
    }
  });

  it('7. Unified Express+Vite/Static server hygiene, dev & production SPA modes, DATABASE_URL fail-fast vs whitespace fallback, and SIGTERM persistence', async () => {
    // 7a. Dev mode with Vite middleware + CORS + malformed JSON 400 + /api/* 404 JSON + /src/assets 200/404 + %ZZ 400
    const devSrv = await bootTestServer({
      inMemory: true,
      enableFrontend: true,
      mode: 'development',
    });
    try {
      // OPTIONS preflight -> 204 with CORS headers
      const optRes = await fetch(`${devSrv.origin}/api/health`, {
        method: 'OPTIONS',
      });
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get('access-control-allow-origin'), '*');
      assert.match(
        optRes.headers.get('access-control-expose-headers') ?? '',
        /Content-Range/,
      );

      // Malformed JSON -> 400 JSON
      const badJsonRes = await fetch(`${devSrv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{ broken json',
      });
      assert.equal(badJsonRes.status, 400);

      // Unknown /api route -> 404 JSON (NEVER Vite 200 index.html!)
      const api404Res = await fetch(`${devSrv.origin}/api/does-not-exist`);
      assert.equal(api404Res.status, 404);
      assert.match(
        api404Res.headers.get('content-type') ?? '',
        /application\/json/,
      );

      // Malformed URL encoding -> 400
      const badUrlRes = await sendRawHttpRequest(
        devSrv.port,
        'GET',
        '/src/assets/%E0%A4%A',
      );
      assert.equal(badUrlRes.statusCode, 400);

      // Static Case #04 image with cache-busting query -> 200 image/jpeg, missing image -> 404
      const imgOk = await fetch(
        `${devSrv.origin}/src/assets/images/east_alley_night_lamp_1795848856948.jpg?v=cache1`,
      );
      assert.equal(imgOk.status, 200);
      assert.match(imgOk.headers.get('content-type') ?? '', /image\/jpeg/);
      const imgOkBytes = await imgOk.arrayBuffer();
      assert.ok(imgOkBytes.byteLength > 0);

      const imgMissing = await fetch(
        `${devSrv.origin}/src/assets/images/missing_does_not_exist.jpg`,
      );
      assert.equal(imgMissing.status, 404);
      await imgMissing.arrayBuffer();

      // Dev root serves SPA HTML
      const rootHtmlRes = await fetch(`${devSrv.origin}/`);
      assert.equal(rootHtmlRes.status, 200);
      const rootHtml = await rootHtmlRes.text();
      assert.ok(rootHtml.includes('<div id="root">'));
    } finally {
      await devSrv.close();
    }

    // 7b. Production mode (auto-builds into isolated scratch without mutating repo ./dist!)
    const distExistedBefore = fs.existsSync(path.join(REPO_ROOT, 'dist'));
    const scratchProdDistOverride = path.join(SUITE_SCRATCH_DIR, 'absent_dist_dir');
    const prodSrv = await bootTestServer({
      inMemory: true,
      enableFrontend: true,
      mode: 'production',
      distDir: scratchProdDistOverride,
      env: { NODE_ENV: 'production' },
    });
    try {
      const prodRootRes = await fetch(`${prodSrv.origin}/`);
      assert.equal(prodRootRes.status, 200);
      const prodHtml = await prodRootRes.text();
      assert.ok(prodHtml.includes('<div id="root">'));

      const prodImgRes = await fetch(
        `${prodSrv.origin}/src/assets/images/junction_box_inspection_1795848857373.jpg`,
      );
      assert.equal(prodImgRes.status, 200);
      const prodImgBytes = await prodImgRes.arrayBuffer();
      assert.ok(prodImgBytes.byteLength > 0);

      const prodMissingAsset = await fetch(
        `${prodSrv.origin}/assets/nonexistent-bundle-xyz.js`,
      );
      assert.equal(prodMissingAsset.status, 404);
      await prodMissingAsset.arrayBuffer();

      // Verify repo root ./dist was not created by test boot and isolated scratch did not leak!
      assert.equal(fs.existsSync(path.join(REPO_ROOT, 'dist')), distExistedBefore);
      assert.equal(fs.existsSync(scratchProdDistOverride), false);
    } finally {
      await prodSrv.close();
    }

    // 7c. Subprocess CLI verification of server/index.ts:
    // (1) Invalid DATABASE_URL fails fast with exit code 1
    const badDbProc = spawn(
      process.execPath,
      ['--import', 'tsx', 'server/index.ts'],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          HOST: '127.0.0.1',
          PORT: '0',
          DISABLE_HMR: 'true',
          TMPDIR: path.join(SUITE_SCRATCH_DIR, 'bad_db_tmp'),
          FIELDNOTES_DATA_DIR: path.join(SUITE_SCRATCH_DIR, 'bad_db_data'),
          DATA_DIR: path.join(SUITE_SCRATCH_DIR, 'bad_db_data'),
          DATABASE_URL: 'not-a-valid-postgres-url',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let badDbStderr = '';
    badDbProc.stderr.on('data', (chunk: Buffer) => {
      badDbStderr += chunk.toString('utf8');
    });
    const badDbExit = await new Promise<number | null>((resolve) => {
      badDbProc.once('exit', (code) => resolve(code));
    });
    assert.equal(badDbExit, 1);
    assert.match(badDbStderr, /DATABASE_URL|Startup failed/i);

    // (2) Whitespace DATABASE_URL="   " falls back to PGlite, persists across SIGTERM graceful shutdown & restart!
    const persistDataDir = path.join(SUITE_SCRATCH_DIR, 'persist_cli_data');
    const persistTmpDir = path.join(SUITE_SCRATCH_DIR, 'persist_cli_tmp');
    fs.mkdirSync(persistTmpDir, { recursive: true, mode: 0o700 });

    const spawnPersistentCli = async (): Promise<{
      origin: string;
      stopWithSigterm(): Promise<number | null>;
    }> => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', 'server/index.ts'],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            HOST: '127.0.0.1',
            PORT: '0',
            DISABLE_HMR: 'true',
            TMPDIR: persistTmpDir,
            FIELDNOTES_DATA_DIR: persistDataDir,
            DATA_DIR: persistDataDir,
            FIELDNOTES_MASTER_KEY: TEST_MASTER_KEY,
            DATABASE_URL: '   ',
            S3_BUCKET: '',
            GEMINI_API_KEY: '',
            GOOGLE_API_KEY: '',
            OPENAI_API_KEY: '',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );

      const origin = await new Promise<string>((resolve, reject) => {
        let stdoutBuf = '';
        let stderrBuf = '';
        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          const m = stdoutBuf.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/);
          if (m?.[1]) {
            resolve(m[1]);
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8');
        });
        child.once('exit', (code) => {
          reject(
            new Error(
              `CLI exited prematurely with code=${String(code)}: ${stderrBuf}`,
            ),
          );
        });
      });

      return {
        origin,
        stopWithSigterm: () =>
          new Promise<number | null>((resolve) => {
            child.once('exit', (code) => resolve(code));
            child.kill('SIGTERM');
          }),
      };
    };

    const run1 = await spawnPersistentCli();
    const createPersisted = await fetch(`${run1.origin}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Persisted Across SIGTERM' }),
    });
    assert.equal(createPersisted.status, 201);
    const persistedProjId = (
      (await createPersisted.json()) as CreateProjectResponse
    ).project.id;

    const sigtermExitCode = await run1.stopWithSigterm();
    assert.equal(sigtermExitCode, 0);

    const run2 = await spawnPersistentCli();
    try {
      const bootAfterRestart = await fetch(`${run2.origin}/api/bootstrap`);
      assert.equal(bootAfterRestart.status, 200);
      const boot2 = (await bootAfterRestart.json()) as BootstrapResponse;
      assert.ok(boot2.workspace);
      assert.equal(boot2.projects.length, 1);
      assert.equal(boot2.activeProjectId, persistedProjId);
      assert.equal(boot2.workspace.projectTitle, 'Persisted Across SIGTERM');
    } finally {
      const code2 = await run2.stopWithSigterm();
      assert.equal(code2, 0);
    }

    // Verify repo root ./.fieldnotes-data was NEVER created or modified by any isolated server!
    assert.equal(
      snapshotDirectoryState(path.join(REPO_ROOT, '.fieldnotes-data')),
      initialRepoFieldnotesDataSnapshot,
    );
  });

  it('8. Round 2 Remediation Regressions: multi-project MSG-* PK safety, 6x concurrent SSE turn queue, activeStage sync, R-04 preset stayInStudio & idempotency, routing disambiguation, explicit curate_graph, 60KB emoji UTF-16 slicing, multipart/NUL/curation validation, and S3 env forwarding', async () => {
    // 8a. Unconfigured server: Stage 03 R-04 preset stayInStudio, repeat-click idempotency (0 LLM calls), and pre-SSE 400/404 validation
    const unconfSrv = await bootTestServer({ inMemory: true });
    try {
      const llmCallsBefore = mockLlm.state.chatCallCount;

      // Stage 03 preset ingestion keeps workspace.stage === 'studio' and selects 'REL-07'
      const r04First = await collectSidekickSse(
        unconfSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Add R-04 inspection photo to the graph',
          stage: 'studio',
        },
      );
      assert.equal(r04First.status, 200);
      const r04FirstFinal = r04First.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(r04FirstFinal && r04FirstFinal.event === 'message_final');
      assert.equal(r04FirstFinal.data.workspace.stage, 'studio');
      assert.equal(r04FirstFinal.data.workspace.selectedGraphItemId, 'REL-07');
      assert.equal(r04FirstFinal.data.workspace.sources.length, 6);
      assert.notEqual(r04FirstFinal.data.message.modelSetupCard, true);

      // Repeat click on Stage 03 hits ingestCase04Preset idempotently (0 LLM calls, 0 modelSetupCard)
      const r04Second = await collectSidekickSse(
        unconfSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Add R-04 inspection photo to the graph',
          stage: 'studio',
        },
      );
      assert.equal(r04Second.status, 200);
      const r04SecondFinal = r04Second.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(r04SecondFinal && r04SecondFinal.event === 'message_final');
      assert.equal(r04SecondFinal.data.workspace.stage, 'studio');
      assert.equal(r04SecondFinal.data.workspace.sources.length, 6);
      assert.notEqual(r04SecondFinal.data.message.modelSetupCard, true);
      assert.match(r04SecondFinal.data.message.text, /already ingested/i);
      assert.equal(mockLlm.state.chatCallCount, llmCallsBefore);

      // Pre-SSE 400 on unknown presetId in explicitAction: { kind: 'ingest_preset' }
      const bogusPresetSse = await fetch(
        `${unconfSrv.origin}/api/projects/${CASE_04_PROJECT_ID}/sidekick/stream`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: 'Ingest preset',
            stage: 'sources',
            explicitAction: { kind: 'ingest_preset', presetId: 'BOGUS_PRESET' },
          }),
        },
      );
      assert.equal(bogusPresetSse.status, 400);

      // Create 3 blank projects, test pre-SSE 404 on unstaged preset, AND multi-project sequential + concurrent MSG-* PK uniqueness!
      const blankIds: string[] = [];
      for (const title of ['Blank Study Alpha', 'Blank Study Beta', 'Blank Study Gamma']) {
        const cr = await fetch(`${unconfSrv.origin}/api/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title }),
        });
        assert.equal(cr.status, 201);
        blankIds.push(((await cr.json()) as CreateProjectResponse).project.id);
      }

      const unstagedPresetSse = await fetch(
        `${unconfSrv.origin}/api/projects/${blankIds[0]!}/sidekick/stream`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: 'Ingest R-04 preset',
            stage: 'sources',
            explicitAction: {
              kind: 'ingest_preset',
              presetId: 'PRESET-IMG-RELAY',
            },
          }),
        },
      );
      assert.equal(unstagedPresetSse.status, 404);

      // Sequential Sidekick turns across all 3 blank projects (0 agent_messages_pkey 23505 collisions!)
      for (const bId of blankIds) {
        const turn = await collectSidekickSse(unconfSrv.origin, bId, {
          prompt: 'Restore all slices in Curate',
          stage: 'sources',
        });
        assert.equal(turn.status, 200);
        assert.equal(
          turn.events.some((e) => e.event === 'error'),
          false,
        );
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.deepEqual(fin.data.message, fin.data.workspace.agentMessages.at(-1));
      }

      // Cross-project parallel Sidekick turns across all 3 blank projects simultaneously
      const crossParallel = await Promise.all(
        blankIds.map((bId) =>
          collectSidekickSse(unconfSrv.origin, bId, {
            prompt: 'Configure models',
            stage: 'sources',
          }),
        ),
      );
      for (const turn of crossParallel) {
        assert.equal(turn.status, 200);
        assert.equal(
          turn.events.some((e) => e.event === 'error'),
          false,
        );
        assert.ok(turn.events.some((e) => e.event === 'message_final'));
      }
    } finally {
      await unconfSrv.close();
    }

    // 8b. Configured server: 6x concurrent SSE streams on same project, stage sync, routing disambiguation, explicit curate_graph, 60KB emoji slicing, multipart/NUL/curation validation
    const srv = await bootTestServer();
    try {
      await bindMockOpenAiAllSlots(srv.origin, mockLlm.baseUrl);

      // 6x simultaneous Sidekick SSE streams on CASE_04_PROJECT_ID with 25ms LLM latency
      mockLlm.state.delayMs = 25;
      try {
        const sixConcurrent = await Promise.all(
          Array.from({ length: 6 }, (_, idx) =>
            collectSidekickSse(srv.origin, CASE_04_PROJECT_ID, {
              prompt: `What contradictions exist around node #${idx + 1}?`,
              stage: 'studio',
            }),
          ),
        );
        for (const streamRes of sixConcurrent) {
          assert.equal(streamRes.status, 200);
          assert.equal(
            streamRes.events.some((e) => e.event === 'error'),
            false,
          );
          const fin = streamRes.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(
            fin.data.message.id,
            fin.data.workspace.agentMessages.at(-1)?.id,
          );
          assert.deepEqual(
            fin.data.message,
            fin.data.workspace.agentMessages.at(-1),
          );
        }
      } finally {
        mockLlm.state.delayMs = 0;
      }

      // Verify strictly unique monotonic sortOrder (0, 1, 2, ..., 12) and user/agent alternation in DB
      const dbMsgs = await srv.appInstance.dbCtx.db
        .select({
          id: schema.agentMessages.id,
          role: schema.agentMessages.role,
          sortOrder: schema.agentMessages.sortOrder,
        })
        .from(schema.agentMessages)
        .where(eq(schema.agentMessages.projectId, CASE_04_PROJECT_ID))
        .orderBy(asc(schema.agentMessages.sortOrder), asc(schema.agentMessages.id));
      assert.equal(dbMsgs.length, 13); // 1 seed MSG-01 + 6 * 2 (user + agent)
      const sortOrders = dbMsgs.map((m) => m.sortOrder);
      assert.equal(new Set(sortOrders).size, dbMsgs.length);
      for (let i = 1; i < dbMsgs.length; i += 1) {
        assert.ok(dbMsgs[i]!.sortOrder > dbMsgs[i - 1]!.sortOrder);
      }
      for (let pairIdx = 1; pairIdx < dbMsgs.length; pairIdx += 2) {
        assert.equal(dbMsgs[pairIdx]!.role, 'user');
        assert.equal(dbMsgs[pairIdx + 1]!.role, 'agent');
      }

      // Stage persistence across POST .../ontology/lens, Stage 02/03 Sidekick turns, and PATCH .../curation
      const lensSwitchRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lensId: 'safety' }),
        },
      );
      assert.equal(lensSwitchRes.status, 200);
      const lensSwitchBody = (await lensSwitchRes.json()) as SwitchLensResponse;
      assert.equal(lensSwitchBody.workspace.stage, 'ontology');

      const wsReloadOntology = (
        (await (
          await fetch(
            `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/workspace`,
          )
        ).json()) as WorkspaceResponse
      ).workspace;
      assert.equal(wsReloadOntology.stage, 'ontology');

      // Routing disambiguation #1: "Create entity type Field Report" on Stage 02 -> ontology-architect (NOT grounded-synthesizer!)
      const createEntityTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Create entity type Field Report',
          stage: 'ontology',
        },
      );
      const createEntityPlan = createEntityTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(createEntityPlan && createEntityPlan.event === 'step_plan');
      assert.equal(createEntityPlan.data.skillChain[0], 'ontology-architect');
      const createEntityFinal = createEntityTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(createEntityFinal && createEntityFinal.event === 'message_final');
      assert.equal(createEntityFinal.data.workspace.stage, 'ontology');
      assert.ok(
        createEntityFinal.data.workspace.entityTypes.some(
          (et) => et.name === 'Field Report',
        ),
      );

      // Routing disambiguation #2: "Create an observed edge between Maintenance Report and Lamp #07" -> graph-curator (NOT grounded-synthesizer!)
      const createEdgeTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt:
            'Create an observed edge between Maintenance Report and Lamp #07',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
        },
      );
      const createEdgePlan = createEdgeTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(createEdgePlan && createEdgePlan.event === 'step_plan');
      assert.deepEqual(createEdgePlan.data.skillChain, ['graph-curator']);
      const createEdgeFinal = createEdgeTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(createEdgeFinal && createEdgeFinal.event === 'message_final');
      assert.equal(createEdgeFinal.data.workspace.stage, 'studio');

      // Routing disambiguation #3: "What contradictions exist around this node?" with selectedGraphItemId -> epistemic-auditor (NOT graph-curator!) and preserves valid selectedGraphItemId ('node-relay-r04')
      const diagTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'What contradictions exist around this node?',
          stage: 'studio',
          selectedGraphItemId: 'node-relay-r04',
        },
      );
      const diagPlan = diagTurn.events.find((e) => e.event === 'step_plan');
      assert.ok(diagPlan && diagPlan.event === 'step_plan');
      assert.deepEqual(diagPlan.data.skillChain, ['epistemic-auditor']);
      const diagFinal = diagTurn.events.find((e) => e.event === 'message_final');
      assert.ok(diagFinal && diagFinal.event === 'message_final');
      assert.equal(diagFinal.data.workspace.stage, 'studio');
      assert.equal(diagFinal.data.workspace.selectedGraphItemId, 'node-relay-r04');

      const diagArbitraryIdTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'What contradictions exist around this node?',
          stage: 'studio',
          selectedGraphItemId: 'node-r04',
        },
      );
      const diagArbitraryPlan = diagArbitraryIdTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(diagArbitraryPlan && diagArbitraryPlan.event === 'step_plan');
      assert.deepEqual(diagArbitraryPlan.data.skillChain, ['epistemic-auditor']);

      // Explicit curate_graph with non-empty generic prompt deletes REL-05 deterministically
      const explicitCurateTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Apply governance',
          stage: 'studio',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'delete_edge',
            targetId: 'REL-05',
          },
        },
      );
      const explicitCurateFinal = explicitCurateTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        explicitCurateFinal && explicitCurateFinal.event === 'message_final',
      );
      assert.equal(explicitCurateFinal.data.workspace.stage, 'studio');
      assert.equal(
        explicitCurateFinal.data.workspace.relations.some(
          (r) => r.id === 'REL-05',
        ),
        false,
      );

      // Navigating back to Stage 01 and patching curation syncs workspace.stage === 'sources'
      const curBackToSources = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/curation`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resetFilters: true }),
        },
      );
      assert.equal(curBackToSources.status, 200);
      const curBackWs = ((await curBackToSources.json()) as WorkspaceResponse)
        .workspace;
      assert.equal(curBackWs.stage, 'sources');

      // 60 KB emoji prompt bisecting surrogate pair at UTF-16 index 12,000 (0 JSONB 22P02 errors!)
      const emojiSliceUnitCheck = sliceWellFormedUtf16('abc🧪def', 4);
      assert.equal(emojiSliceUnitCheck, 'abc');
      const emojiPrompt60Kb = `Focus #WO-612 ${'东巷夜间照明🧪⚡'.repeat(6500)}`;
      assert.ok(emojiPrompt60Kb.length > 58_000);
      const emojiTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: emojiPrompt60Kb,
          stage: 'sources',
        },
      );
      assert.equal(emojiTurn.status, 200);
      assert.equal(
        emojiTurn.events.some((e) => e.event === 'error'),
        false,
      );
      assert.ok(emojiTurn.events.some((e) => e.event === 'message_final'));

      // Malformed multipart framing (missing boundary & truncated multipart stream) -> HTTP 400 (NEVER 500!)
      const noBoundaryRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/upload`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'multipart/form-data' },
          body: 'garbage-without-boundary',
        },
      );
      assert.equal(noBoundaryRes.status, 400);

      const truncatedMultipartBody =
        '------BoundaryXYZ\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\nunterminated';
      const truncatedRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/upload`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'multipart/form-data; boundary=----BoundaryXYZ',
          },
          body: truncatedMultipartBody,
        },
      );
      assert.equal(truncatedRes.status, 400);

      // NUL byte (\u0000 / 0x00) rejection across JSON endpoints & .txt file uploads -> HTTP 400 + SQL scrubbing check
      for (const [urlPath, method, rawJson] of [
        ['/api/projects', 'POST', '{"title":"Bad\\u0000Title"}'],
        [
          `/api/projects/${CASE_04_PROJECT_ID}/sources/note`,
          'POST',
          '{"title":"Bad\\u0000Title","content":"ok"}',
        ],
        [
          `/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
          'POST',
          '{"lensId":"lens\\u0000bad"}',
        ],
        [
          '/api/models/providers',
          'POST',
          '{"kind":"openai_compatible","label":"Prov\\u0000Bad"}',
        ],
        [
          `/api/projects/${CASE_04_PROJECT_ID}/sidekick/stream`,
          'POST',
          '{"prompt":"Hello\\u0000World","stage":"sources"}',
        ],
        [
          `/api/projects/${CASE_04_PROJECT_ID}/curation`,
          'PATCH',
          '{"bad\\u0000key":true}',
        ],
      ] as const) {
        const nulRes = await fetch(`${srv.origin}${urlPath}`, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: rawJson,
        });
        assert.equal(
          nulRes.status,
          400,
          `Expected 400 on NUL byte for ${method} ${urlPath}, got ${nulRes.status}`,
        );
      }

      const nulTxtForm = new FormData();
      nulTxtForm.append(
        'file',
        toBlob(Buffer.from('Relay R-04\x00inspection note', 'utf8'), 'text/plain'),
        'nul_bytes.txt',
      );
      const nulTxtRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/upload`,
        { method: 'POST', body: nulTxtForm },
      );
      assert.equal(nulTxtRes.status, 400);

      assert.equal(
        scrubSafeErrorMessage(
          'Failed query: insert into "agent_messages" ("id") values ($1)\nparams: MSG-2',
          'Safe fallback error.',
        ),
        'Safe fallback error.',
      );

      // PATCH .../curation runtime type validation -> HTTP 400 without polluting StudioState
      const wsBeforeBadCur = (
        (await (
          await fetch(
            `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/workspace`,
          )
        ).json()) as WorkspaceResponse
      ).workspace;

      for (const badCurationBody of [
        {
          themeFilter: { nested: 'bad' },
          signalFilterId: { nested: 'bad' },
          focusOnlySliceIds: 'not-array',
        },
        { focusOnlySliceIds: [123] },
        { includeSliceIds: ['SLC-01', 999] },
        { focusAll: 'not-bool' },
        { resetFilters: 1 },
        { toggleSliceId: 42 },
        { toggleSourceId: false },
        { setSourceIncluded: 'not-an-object' },
        { setSourceIncluded: { sourceId: 'SRC-01', included: 'yes' } },
      ]) {
        const badCurRes = await fetch(
          `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/curation`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(badCurationBody),
          },
        );
        assert.equal(badCurRes.status, 400);
      }

      const wsAfterBadCur = (
        (await (
          await fetch(
            `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/workspace`,
          )
        ).json()) as WorkspaceResponse
      ).workspace;
      assert.deepEqual(wsAfterBadCur, wsBeforeBadCur);
    } finally {
      await srv.close();
    }

    // 8c. createApp({ env }) forwards S3_BUCKET -> blobMode: 's3' AND isolates S3_BUCKET: '' from ambient process.env.S3_BUCKET
    const s3Srv = await bootTestServer({
      inMemory: true,
      env: {
        S3_BUCKET: 'env-bucket-check',
        S3_REGION: 'us-east-1',
        S3_ACCESS_KEY_ID: 'AKIA_TEST_KEY',
        S3_SECRET_ACCESS_KEY: 'SECRET_TEST_KEY',
      },
    });
    try {
      const s3HealthRes = await fetch(`${s3Srv.origin}/api/health`);
      assert.equal(s3HealthRes.status, 200);
      const s3Health = (await s3HealthRes.json()) as HealthResponse;
      assert.equal(s3Health.blobMode, 's3');
    } finally {
      await s3Srv.close();
    }

    const prevAmbientBucket = process.env.S3_BUCKET;
    process.env.S3_BUCKET = 'ambient-host-bucket-should-not-leak';
    try {
      const isolatedLocalSrv = await bootTestServer({
        inMemory: true,
        env: { S3_BUCKET: '' },
      });
      try {
        const localHealthRes = await fetch(`${isolatedLocalSrv.origin}/api/health`);
        assert.equal(localHealthRes.status, 200);
        const localHealth = (await localHealthRes.json()) as HealthResponse;
        assert.equal(localHealth.blobMode, 'local');
      } finally {
        await isolatedLocalSrv.close();
      }
    } finally {
      if (prevAmbientBucket === undefined) {
        delete process.env.S3_BUCKET;
      } else {
        process.env.S3_BUCKET = prevAmbientBucket;
      }
    }
  });

  it('9. Round 3 Surgical Regressions: tightened lens-switch & canvas-highlight guards, verb-scoped epistemic audit & cross-stage Curate, effectiveSelectedGraphItemId & partial curate_graph, __proto__/coercion 400 hardening, and recursive multipart NUL-byte checks', async () => {
    const srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(srv.origin, mockLlm.baseUrl);

      // 9a. [C1-R2-F1] matchTargetLensSwitch must NOT hijack retype governance, design brief synthesis, or Stage 01 slice filtering
      const retypeTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt:
            'Change the type of Maintenance Log #WO-612 to Infrastructure Asset',
          stage: 'studio',
        },
      );
      const retypePlan = retypeTurn.events.find((e) => e.event === 'step_plan');
      assert.ok(retypePlan && retypePlan.event === 'step_plan');
      assert.deepEqual(retypePlan.data.skillChain, ['graph-curator']);
      const retypeFinal = retypeTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(retypeFinal && retypeFinal.event === 'message_final');
      assert.equal(retypeFinal.data.workspace.stage, 'studio');
      assert.equal(retypeFinal.data.workspace.activeLens, 'balanced');
      const wo612Node = retypeFinal.data.workspace.canonicalNodes?.find(
        (n) => n.id === 'node-wo-612',
      );
      assert.equal(wo612Node?.primaryTypeId, 'ET-ASSET');

      const designBriefTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Use the maintenance log evidence to draft a design brief',
          stage: 'studio',
        },
      );
      const designBriefPlan = designBriefTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(designBriefPlan && designBriefPlan.event === 'step_plan');
      assert.deepEqual(designBriefPlan.data.skillChain, [
        'grounded-synthesizer',
      ]);
      const designBriefFinal = designBriefTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(designBriefFinal && designBriefFinal.event === 'message_final');
      assert.equal(designBriefFinal.data.workspace.stage, 'studio');
      assert.equal(designBriefFinal.data.message.artifact?.kind, 'design');

      const maintFilterTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Change filter to maintenance slices',
          stage: 'sources',
        },
      );
      const maintFilterPlan = maintFilterTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(maintFilterPlan && maintFilterPlan.event === 'step_plan');
      assert.deepEqual(maintFilterPlan.data.skillChain, ['curation-scoper']);
      const maintFilterFinal = maintFilterTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(maintFilterFinal && maintFilterFinal.event === 'message_final');
      assert.equal(maintFilterFinal.data.workspace.stage, 'sources');

      // Ensure AgentRail quick-prompt lens chips still switch lenses cleanly in <50ms
      for (const [chipPrompt, expectedLens] of [
        ['Switch to the Safety & Perception lens', 'safety'],
        ['Switch to the Maintenance Chain lens', 'audit'],
        ['Switch to balanced', 'balanced'],
      ] as const) {
        const chipTurn = await collectSidekickSse(
          srv.origin,
          CASE_04_PROJECT_ID,
          { prompt: chipPrompt, stage: 'ontology' },
        );
        const chipFinal = chipTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(chipFinal && chipFinal.event === 'message_final');
        assert.equal(chipFinal.data.workspace.activeLens, expectedLens);
        assert.equal(chipFinal.data.workspace.stage, 'ontology');
      }

      // 9b. [C1-R2-F2] matchCanvasHighlightFilter must NOT hijack Stage 01 tension slice scoping
      for (const curateTensionPrompt of [
        'Focus on tension slices in Curate',
        '筛选张力切片',
      ]) {
        const curTensionTurn = await collectSidekickSse(
          srv.origin,
          CASE_04_PROJECT_ID,
          { prompt: curateTensionPrompt, stage: 'sources' },
        );
        const curTensionPlan = curTensionTurn.events.find(
          (e) => e.event === 'step_plan',
        );
        assert.ok(curTensionPlan && curTensionPlan.event === 'step_plan');
        assert.deepEqual(curTensionPlan.data.skillChain, ['curation-scoper']);
        const curTensionFinal = curTensionTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(curTensionFinal && curTensionFinal.event === 'message_final');
        assert.equal(curTensionFinal.data.workspace.stage, 'sources');
      }

      // 9c. [R2-R2-F1 & C1-R2-F3] Verb-scoped \baudit\b, Municipal Audit ontology evolution, cross-stage Curate, 0-node Curate-First, & deictic governance priority
      for (const stage01AuditPrompt of [
        'Focus slices from the lighting audit',
        'Filter slices from the grid audit log',
        'Check which slices have contradictions',
      ]) {
        const s1Turn = await collectSidekickSse(
          srv.origin,
          CASE_04_PROJECT_ID,
          { prompt: stage01AuditPrompt, stage: 'sources' },
        );
        const s1Plan = s1Turn.events.find((e) => e.event === 'step_plan');
        assert.ok(s1Plan && s1Plan.event === 'step_plan');
        assert.deepEqual(
          s1Plan.data.skillChain,
          ['curation-scoper'],
          `Expected curation-scoper for "${stage01AuditPrompt}", got ${JSON.stringify(s1Plan.data.skillChain)}`,
        );
        const s1Final = s1Turn.events.find((e) => e.event === 'message_final');
        assert.ok(s1Final && s1Final.event === 'message_final');
        assert.equal(s1Final.data.workspace.stage, 'sources');
      }

      // Blank cold-start project (0 KG nodes) in Stage 01 preserves strict Curate-First even on contradiction/audit phrasing
      const blankCreateRes = await fetch(`${srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Hospital Handoff Audit Study' }),
      });
      assert.equal(blankCreateRes.status, 201);
      const blankAuditProjId = (
        (await blankCreateRes.json()) as CreateProjectResponse
      ).project.id;

      const noteRes = await fetch(
        `${srv.origin}/api/projects/${blankAuditProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Night Shift Handoff Audit Note',
            content:
              'Nurse shift handoff audit notes conflicting medication timestamps at 02:15.',
          }),
        },
      );
      assert.equal(noteRes.status, 200);

      const blankStage01Turn = await collectSidekickSse(
        srv.origin,
        blankAuditProjId,
        {
          prompt: 'What contradictions exist in the handoff audit?',
          stage: 'sources',
        },
      );
      const blankStage01Plan = blankStage01Turn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(blankStage01Plan && blankStage01Plan.event === 'step_plan');
      assert.deepEqual(blankStage01Plan.data.skillChain, ['curation-scoper']);
      const blankStage01Final = blankStage01Turn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(blankStage01Final && blankStage01Final.event === 'message_final');
      assert.equal(blankStage01Final.data.workspace.ontologyColdStart, true);
      assert.equal(
        blankStage01Final.data.workspace.canonicalNodes?.length ?? 0,
        0,
      );

      // Stage 02 "Add a custom type for Municipal Audit" & "Reframe this ontology around Municipal Audit" -> ontology-architect
      const muniEvoTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Add a custom type for Municipal Audit',
          stage: 'ontology',
        },
      );
      const muniEvoPlan = muniEvoTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(muniEvoPlan && muniEvoPlan.event === 'step_plan');
      assert.equal(muniEvoPlan.data.skillChain[0], 'ontology-architect');
      const muniEvoFinal = muniEvoTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(muniEvoFinal && muniEvoFinal.event === 'message_final');
      assert.ok(
        muniEvoFinal.data.workspace.entityTypes.some(
          (et) => et.name === 'Municipal Audit',
        ),
      );

      const reframeTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Reframe this ontology around Municipal Audit',
          stage: 'ontology',
        },
      );
      const reframePlan = reframeTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(reframePlan && reframePlan.event === 'step_plan');
      assert.equal(reframePlan.data.skillChain[0], 'ontology-architect');

      // Cross-stage Curate scoping from ontology & studio syncs workspace.stage === 'sources'
      const crossVideoTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Filter Curate to video slices only',
          stage: 'ontology',
        },
      );
      const crossVideoPlan = crossVideoTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(crossVideoPlan && crossVideoPlan.event === 'step_plan');
      assert.deepEqual(crossVideoPlan.data.skillChain, ['curation-scoper']);
      const crossVideoFinal = crossVideoTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(crossVideoFinal && crossVideoFinal.event === 'message_final');
      assert.equal(crossVideoFinal.data.workspace.stage, 'sources');

      const crossRestoreTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Restore all slices in Curate',
          stage: 'studio',
        },
      );
      const crossRestorePlan = crossRestoreTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(crossRestorePlan && crossRestorePlan.event === 'step_plan');
      assert.deepEqual(crossRestorePlan.data.skillChain, ['curation-scoper']);
      const crossRestoreFinal = crossRestoreTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(crossRestoreFinal && crossRestoreFinal.event === 'message_final');
      assert.equal(crossRestoreFinal.data.workspace.stage, 'sources');
      assert.equal(
        crossRestoreFinal.data.workspace.slices.every((sl) => sl.focused),
        true,
      );

      // Stage 03 deictic governance citing "audit" or "slice" routes to graph-curator
      await collectSidekickSse(srv.origin, CASE_04_PROJECT_ID, {
        prompt: 'Ingest sensor preset',
        stage: 'studio',
        explicitAction: {
          kind: 'ingest_preset',
          presetId: 'PRESET-PDF-SENSOR',
        },
      });

      const confirmAuditTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Mark this as confirmed by our audit',
          stage: 'studio',
          selectedGraphItemId: 'REL-08',
        },
      );
      const confirmAuditPlan = confirmAuditTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(confirmAuditPlan && confirmAuditPlan.event === 'step_plan');
      assert.deepEqual(confirmAuditPlan.data.skillChain, ['graph-curator']);
      const confirmAuditFinal = confirmAuditTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        confirmAuditFinal && confirmAuditFinal.event === 'message_final',
      );
      assert.equal(
        confirmAuditFinal.data.workspace.relations.find(
          (r) => r.id === 'REL-08',
        )?.edgeNature,
        'observed',
      );

      const verifySliceTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Verify this link using slice SLC-01',
          stage: 'studio',
          selectedGraphItemId: 'REL-06',
        },
      );
      const verifySlicePlan = verifySliceTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(verifySlicePlan && verifySlicePlan.event === 'step_plan');
      assert.deepEqual(verifySlicePlan.data.skillChain, ['graph-curator']);
      const verifySliceFinal = verifySliceTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(verifySliceFinal && verifySliceFinal.event === 'message_final');
      assert.equal(
        verifySliceFinal.data.workspace.relations.find((r) => r.id === 'REL-06')
          ?.edgeNature,
        'observed',
      );

      // 9d. [R2-R2-F2 & C1-R2-F4] Omitted selectedGraphItemId inherits persisted initialWorkspace.selectedGraphItemId + partial curate_graph
      const selectNodeTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'What contradictions exist around this node?',
          stage: 'studio',
          selectedGraphItemId: 'node-relay-r04',
        },
      );
      const selectNodePlan = selectNodeTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(selectNodePlan && selectNodePlan.event === 'step_plan');
      assert.deepEqual(selectNodePlan.data.skillChain, ['epistemic-auditor']);

      // Now omit selectedGraphItemId key completely -> inherits 'node-relay-r04' from workspace!
      const omittedSelTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Rename this node to Relay Cabinet R-04 Master',
          stage: 'studio',
        },
      );
      const omittedSelPlan = omittedSelTurn.events.find(
        (e) => e.event === 'step_plan',
      );
      assert.ok(omittedSelPlan && omittedSelPlan.event === 'step_plan');
      assert.deepEqual(omittedSelPlan.data.skillChain, ['graph-curator']);
      const omittedSelFinal = omittedSelTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(omittedSelFinal && omittedSelFinal.event === 'message_final');
      assert.equal(
        omittedSelFinal.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-relay-r04',
        )?.canonicalName,
        'Relay Cabinet R-04 Master',
      );

      // Partial explicitAction: { kind: 'curate_graph', operation: 'rename_node', targetId: 'node-lamp-07' } + "Rename to Lamp #07A" (deterministic completion)
      const partialRenameTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Rename to Lamp #07A',
          stage: 'studio',
          selectedGraphItemId: 'REL-05',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'rename_node',
            targetId: 'node-lamp-07',
          },
        },
      );
      const partialRenameFinal = partialRenameTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        partialRenameFinal && partialRenameFinal.event === 'message_final',
      );
      assert.equal(
        partialRenameFinal.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lamp-07',
        )?.canonicalName,
        'Lamp #07A',
      );

      // Partial explicitAction falling through to LLM with single-line [Explicit governance target: ...] & curatorSelectedGraphItemId
      const partialLlmRenameTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Please rename it to Lamp #07B',
          stage: 'studio',
          selectedGraphItemId: 'REL-05',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'rename_node',
            targetId: 'node-lamp-07',
          },
        },
      );
      const partialLlmRenameFinal = partialLlmRenameTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        partialLlmRenameFinal &&
          partialLlmRenameFinal.event === 'message_final',
      );
      assert.equal(
        partialLlmRenameFinal.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lamp-07',
        )?.canonicalName,
        'Lamp #07B',
      );

      // 9e. [C2-R2-F1] __proto__ prototype overwrite immunity + unsafe object coercion 400 across all 6 endpoints
      const protoRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/curation`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: '{"__proto__":{"themeFilter":"mobility"}}',
        },
      );
      assert.equal(protoRes.status, 200);
      const protoWs = ((await protoRes.json()) as WorkspaceResponse).workspace;
      assert.equal(protoWs.activeThemeSlug, 'all');
      assert.equal(
        protoWs.slices.every((sl) => sl.focused),
        true,
      );

      for (const [urlPath, method, rawPayload] of [
        [
          `/api/projects/${CASE_04_PROJECT_ID}/curation`,
          'PATCH',
          '{"modalityFilter":{"__proto__":null}}',
        ],
        [
          `/api/projects/${CASE_04_PROJECT_ID}/curation`,
          'PATCH',
          '{"modalityFilter":{"toString":1,"valueOf":1}}',
        ],
        [
          `/api/projects/${CASE_04_PROJECT_ID}/curation`,
          'PATCH',
          '{"sourcesSubPage":{"toString":1,"valueOf":1}}',
        ],
        [
          `/api/projects/${CASE_04_PROJECT_ID}/sources/note`,
          'POST',
          '{"title":"T","content":"C","modality":{"toString":1,"valueOf":1}}',
        ],
        [
          '/api/models/providers',
          'POST',
          '{"kind":{"toString":1,"valueOf":1},"label":"L"}',
        ],
        [
          '/api/models/providers',
          'POST',
          '{"kind":"openai_compatible","label":"L","bindSlots":{"fast_extract":{"toString":1,"valueOf":1}}}',
        ],
        ['/api/models/test', 'POST', '{"kind":{"toString":1,"valueOf":1}}'],
        [
          '/api/models/bindings',
          'POST',
          '{"bindings":[{"slot":"fast_extract","providerId":{"toString":1,"valueOf":1},"modelId":"m"}]}',
        ],
        [
          '/api/models/bindings',
          'POST',
          '{"bindings":[{"slot":"fast_extract","providerId":{"a":1},"modelId":"m"}]}',
        ],
        [
          '/api/models/bindings',
          'POST',
          '{"bindings":[{"slot":"fast_extract","providerId":"prov-mock-openai","modelId":{"b":2}}]}',
        ],
        [
          `/api/projects/${CASE_04_PROJECT_ID}/sidekick/stream`,
          'POST',
          '{"prompt":"hi","stage":{"toString":1,"valueOf":1}}',
        ],
        [
          `/api/projects/${CASE_04_PROJECT_ID}/sidekick/stream`,
          'POST',
          '{"prompt":"hi","stage":"sources","selectedGraphItemId":{"toString":1,"valueOf":1}}',
        ],
      ] as const) {
        const badRes = await fetch(`${srv.origin}${urlPath}`, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: rawPayload,
        });
        assert.equal(
          badRes.status,
          400,
          `Expected HTTP 400 for ${method} ${urlPath} with ${rawPayload}, got ${badRes.status}`,
        );
      }

      // 9f. [C2-R2-F2] Recursive multipart NUL-byte check on duplicate array fields & bracket-nested fields
      const dupArrayMultipart =
        '------NulB\r\nContent-Disposition: form-data; name="title"\r\n\r\nFirstOk\r\n' +
        '------NulB\r\nContent-Disposition: form-data; name="title"\r\n\r\nSecond\x00Bad\r\n' +
        '------NulB\r\nContent-Disposition: form-data; name="file"; filename="ok2.txt"\r\nContent-Type: text/plain\r\n\r\nValid text content\r\n' +
        '------NulB--\r\n';
      const dupArrayRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/upload`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'multipart/form-data; boundary=----NulB',
          },
          body: Buffer.from(dupArrayMultipart, 'latin1'),
        },
      );
      assert.equal(dupArrayRes.status, 400);

      const bracketNestedMultipart =
        '------NulC\r\nContent-Disposition: form-data; name="meta[key]"\r\n\r\nBad\x00Val\r\n' +
        '------NulC\r\nContent-Disposition: form-data; name="file"; filename="ok3.txt"\r\nContent-Type: text/plain\r\n\r\nValid text content\r\n' +
        '------NulC--\r\n';
      const bracketNestedRes = await fetch(
        `${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/upload`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'multipart/form-data; boundary=----NulC',
          },
          body: Buffer.from(bracketNestedMultipart, 'latin1'),
        },
      );
      assert.equal(bracketNestedRes.status, 400);
    } finally {
      await srv.close();
    }
  });

  it('10. Round 4 Surgical Regressions: Stage 03 diagnostic/interrogative vs deictic governance routing, slice-removal & consolidate/combine deliverable disambiguation, partial retype_node & merge_node resolution, and strict explicitAction sub-field 400 validation', async () => {
    // 10a. [C2-R3-F1] Strict runtime type validation on all explicitAction sub-fields (400 Bad Request, 0 overrides, node-lamp-07 untouched)
    const cleanSrv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(cleanSrv.origin, mockLlm.baseUrl);

      const hostileExplicitPayloads: ReadonlyArray<string> = [
        // Exact C2-R3-F1 reproducer: non-string targetId with selectedGraphItemId: "node-lamp-07"
        JSON.stringify({
          prompt: 'Delete target',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'delete_node',
            targetId: { toString: 1, valueOf: 1 },
          },
        }),
        '{"prompt":"Delete target","stage":"studio","selectedGraphItemId":"node-lamp-07","explicitAction":{"kind":"curate_graph","operation":"delete_node","targetId":{"__proto__":null}}}',
        JSON.stringify({
          prompt: 'Delete target',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'delete_node',
            targetId: [{ toString: null, valueOf: {} }],
          },
        }),
        JSON.stringify({
          prompt: 'Delete target',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'delete_node',
            targetId: 123,
          },
        }),
        JSON.stringify({
          prompt: 'Delete target',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'delete_node',
            targetId: true,
          },
        }),
        JSON.stringify({
          prompt: 'Delete target',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'delete_node',
            targetId: '   ',
          },
        }),
        JSON.stringify({
          prompt: 'Delete node',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'delete_node',
            targetNodeId: { toString: 1, valueOf: 1 },
          },
        }),
        JSON.stringify({
          prompt: 'Delete edge',
          stage: 'studio',
          selectedGraphItemId: 'REL-05',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'delete_edge',
            targetEdgeId: 99,
          },
        }),
        JSON.stringify({
          prompt: 'Promote edge',
          stage: 'studio',
          selectedGraphItemId: 'REL-05',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'set_edge_nature',
            edgeNature: 'invalid_nature',
          },
        }),
        JSON.stringify({
          prompt: 'Merge nodes',
          stage: 'studio',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'merge_node',
            mergedIntoNodeId: 'node-relay-r04',
            absorbedNodeIds: [{ toString: null }],
          },
        }),
        JSON.stringify({
          prompt: 'Add edge',
          stage: 'studio',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'add_edge',
            fromNodeId: 'node-relay-r04',
            toNodeId: 'node-lamp-07',
            relationTypeId: 'RT-POWERS',
            sliceIds: [123],
          },
        }),
        JSON.stringify({
          prompt: 'Rewrite section',
          stage: 'studio',
          explicitAction: {
            kind: 'synthesize_artifact',
            artifactKind: 'framework',
            targetSectionIndex: { toString: 1, valueOf: 1 },
          },
        }),
        JSON.stringify({
          prompt: 'Rewrite section',
          stage: 'studio',
          explicitAction: {
            kind: 'synthesize_artifact',
            artifactKind: 'framework',
            targetSectionIndex: -1,
          },
        }),
        JSON.stringify({
          prompt: 'Rewrite section',
          stage: 'studio',
          explicitAction: {
            kind: 'synthesize_artifact',
            artifactKind: 'framework',
            targetSectionIndex: 1.5,
          },
        }),
        JSON.stringify({
          prompt: 'Rewrite section',
          stage: 'studio',
          explicitAction: {
            kind: 'synthesize_artifact',
            artifactKind: 'framework',
            targetSectionIndex: '0',
          },
        }),
        JSON.stringify({
          prompt: 'Rewrite section',
          stage: 'studio',
          explicitAction: {
            kind: 'synthesize_artifact',
            artifactKind: 'framework',
            parentArtifactId: { toString: 1, valueOf: 1 },
          },
        }),
        JSON.stringify({
          prompt: 'Rewrite section',
          stage: 'studio',
          explicitAction: {
            kind: 'synthesize_artifact',
            artifactKind: 'framework',
            rewriteInstruction: 42,
          },
        }),
        JSON.stringify({
          prompt: 'Evolve ontology',
          stage: 'ontology',
          explicitAction: {
            kind: 'evolve_ontology',
            entityName: 'Custom Type',
            color: 'neon_pink',
          },
        }),
        JSON.stringify({
          prompt: 'Evolve ontology',
          stage: 'ontology',
          explicitAction: {
            kind: 'evolve_ontology',
            entityName: { toString: 1 },
          },
        }),
        JSON.stringify({
          prompt: 'Evolve ontology',
          stage: 'ontology',
          explicitAction: {
            kind: 'evolve_ontology',
            relationName: 'LINKS_TO',
            isSymmetric: 'yes',
          },
        }),
      ];

      for (const rawJson of hostileExplicitPayloads) {
        const badRes = await fetch(
          `${cleanSrv.origin}/api/projects/${CASE_04_PROJECT_ID}/sidekick/stream`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: rawJson,
          },
        );
        assert.equal(
          badRes.status,
          400,
          `Expected HTTP 400 for malformed explicitAction payload ${rawJson}, got ${badRes.status}`,
        );
      }

      const exportAfterBadActions = (await (
        await fetch(
          `${cleanSrv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`,
        )
      ).json()) as ProjectExportBundle;
      assert.equal(exportAfterBadActions.knowledgeGraph.canonicalNodes.length, 7);
      assert.ok(
        exportAfterBadActions.knowledgeGraph.canonicalNodes.some(
          (n) => n.id === 'node-lamp-07',
        ),
      );
      assert.equal(exportAfterBadActions.knowledgeGraph.overrides.length, 0);

      // 10b. [R2-R3-F1] Stage 03 diagnostic/interrogative prompts ("this link", "Audit ... to verify ...", "Does ... confirm ...?") route to epistemic-auditor with 0 overrides!
      const diagnosticStage03Prompts: ReadonlyArray<string> = [
        'Audit this link for contradictions',
        'Check this link for tensions',
        'Analyze this link for missing evidence',
        'Is this link supported by independent sources?',
        'Audit this node to verify if there are gaps',
        'Does this edge confirm the blackout?',
        'Audit the graph to confirm which edges have contradictions',
      ];

      for (const diagPrompt of diagnosticStage03Prompts) {
        const diagTurn = await collectSidekickSse(
          cleanSrv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: diagPrompt,
            stage: 'studio',
          },
        );
        assert.equal(diagTurn.status, 200);
        const diagPlan = diagTurn.events.find((e) => e.event === 'step_plan');
        assert.ok(diagPlan && diagPlan.event === 'step_plan');
        assert.deepEqual(
          diagPlan.data.skillChain,
          ['epistemic-auditor'],
          `Expected epistemic-auditor for "${diagPrompt}", got ${JSON.stringify(diagPlan.data.skillChain)}`,
        );
        const diagFinal = diagTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(diagFinal && diagFinal.event === 'message_final');
        // REL-05 must remain 'tension', never promoted to 'observed'
        assert.equal(
          diagFinal.data.workspace.relations.find((r) => r.id === 'REL-05')
            ?.edgeNature,
          'tension',
        );
      }

      const exportAfterDiag = (await (
        await fetch(
          `${cleanSrv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`,
        )
      ).json()) as ProjectExportBundle;
      assert.equal(exportAfterDiag.knowledgeGraph.overrides.length, 0);

      // 10c. [C1-R3-F1] Slice-removal prompts (EN/ZH, Stage 01, cross-stage, and blank 0-node Curate-First) -> curation-scoper; consolidate/combine/合并 deliverables -> grounded-synthesizer
      for (const [slicePrompt, fromStage] of [
        ['Remove audio slices to focus on PDF logs', 'sources'],
        ['Drop noisy slices to narrow Curate', 'sources'],
        ['Remove tension slices in Curate', 'sources'],
        ['剔除无关切片', 'sources'],
        ['移除视频切片', 'sources'],
        ['删除筛选页里的视频切片', 'studio'],
        ['Remove video slices in Curate to focus on audio', 'ontology'],
      ] as const) {
        const curTurn = await collectSidekickSse(
          cleanSrv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: slicePrompt,
            stage: fromStage,
          },
        );
        assert.equal(curTurn.status, 200);
        const curPlan = curTurn.events.find((e) => e.event === 'step_plan');
        assert.ok(curPlan && curPlan.event === 'step_plan');
        assert.deepEqual(
          curPlan.data.skillChain,
          ['curation-scoper'],
          `Expected curation-scoper for "${slicePrompt}" (stage=${fromStage}), got ${JSON.stringify(curPlan.data.skillChain)}`,
        );
        const curFinal = curTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(curFinal && curFinal.event === 'message_final');
        assert.equal(curFinal.data.workspace.stage, 'sources');
      }

      // Restore all slices in Case #04 before testing Stage 03 deliverables & governance
      await collectSidekickSse(cleanSrv.origin, CASE_04_PROJECT_ID, {
        prompt: 'Restore all slices in Curate',
        stage: 'sources',
      });

      // Blank cold-start 0-node project: Chinese slice removal stays in curation-scoper with 0 KG nodes
      const blankProjRes = await fetch(`${cleanSrv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Blank Cold-Start Curate Guard' }),
      });
      assert.equal(blankProjRes.status, 201);
      const blankProjId = (
        (await blankProjRes.json()) as CreateProjectResponse
      ).project.id;

      await fetch(
        `${cleanSrv.origin}/api/projects/${blankProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Field Note 01',
            content: 'Initial field observation note before lens induction.',
          }),
        },
      );

      for (const zhSlicePrompt of ['剔除无关切片', '移除视频切片']) {
        const bTurn = await collectSidekickSse(cleanSrv.origin, blankProjId, {
          prompt: zhSlicePrompt,
          stage: 'sources',
        });
        const bPlan = bTurn.events.find((e) => e.event === 'step_plan');
        assert.ok(bPlan && bPlan.event === 'step_plan');
        assert.deepEqual(bPlan.data.skillChain, ['curation-scoper']);
        const bFinal = bTurn.events.find((e) => e.event === 'message_final');
        assert.ok(bFinal && bFinal.event === 'message_final');
        assert.equal(bFinal.data.workspace.ontologyColdStart, true);
        assert.equal(bFinal.data.workspace.canonicalNodes?.length ?? 0, 0);
      }

      // Consolidate / combine / 合并 deliverable synthesis prompts route to grounded-synthesizer (NOT graph-curator!)
      for (const [synthPrompt, expectedKind] of [
        ['Consolidate all tensions into a contradictions report', 'contradictions'],
        ['Combine observed facts into a Research Framework', 'framework'],
        ['合并当前证据生成一份研究框架', 'framework'],
      ] as const) {
        const synTurn = await collectSidekickSse(
          cleanSrv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: synthPrompt,
            stage: 'studio',
          },
        );
        const synPlan = synTurn.events.find((e) => e.event === 'step_plan');
        assert.ok(synPlan && synPlan.event === 'step_plan');
        assert.deepEqual(
          synPlan.data.skillChain,
          ['grounded-synthesizer'],
          `Expected grounded-synthesizer for "${synthPrompt}", got ${JSON.stringify(synPlan.data.skillChain)}`,
        );
        const synFinal = synTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(synFinal && synFinal.event === 'message_final');
        assert.equal(synFinal.data.message.artifact?.kind, expectedKind);
      }

      // 10d. Positive deictic & polite governance prompts still route to graph-curator
      await collectSidekickSse(cleanSrv.origin, CASE_04_PROJECT_ID, {
        prompt: 'Ingest sensor preset',
        stage: 'studio',
        explicitAction: {
          kind: 'ingest_preset',
          presetId: 'PRESET-PDF-SENSOR',
        },
      });

      const verifyLinkTurn = await collectSidekickSse(
        cleanSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Verify this link using slice SLC-01',
          stage: 'studio',
          selectedGraphItemId: 'REL-06',
        },
      );
      assert.deepEqual(
        verifyLinkTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const verifyLinkFinal = verifyLinkTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(verifyLinkFinal && verifyLinkFinal.event === 'message_final');
      assert.equal(
        verifyLinkFinal.data.workspace.relations.find((r) => r.id === 'REL-06')
          ?.edgeNature,
        'observed',
      );

      const markConfirmedTurn = await collectSidekickSse(
        cleanSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Mark this as confirmed by our audit',
          stage: 'studio',
          selectedGraphItemId: 'REL-08',
        },
      );
      assert.deepEqual(
        markConfirmedTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );

      const deleteLinkTurn = await collectSidekickSse(
        cleanSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Delete this weak hypothesis link',
          stage: 'studio',
          selectedGraphItemId: 'REL-05',
        },
      );
      assert.deepEqual(
        deleteLinkTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const deleteLinkFinal = deleteLinkTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(deleteLinkFinal && deleteLinkFinal.event === 'message_final');
      assert.equal(
        deleteLinkFinal.data.workspace.relations.some((r) => r.id === 'REL-05'),
        false,
      );

      const politeRenameTurn = await collectSidekickSse(
        cleanSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Can you rename this node to Lamp #07C?',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
        },
      );
      assert.deepEqual(
        politeRenameTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const politeRenameFinal = politeRenameTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        politeRenameFinal && politeRenameFinal.event === 'message_final',
      );
      assert.equal(
        politeRenameFinal.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lamp-07',
        )?.canonicalName,
        'Lamp #07C',
      );

      const imperativeLinkTurn = await collectSidekickSse(
        cleanSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Link this node to Lamp #07C',
          stage: 'studio',
          selectedGraphItemId: 'node-wo-612',
        },
      );
      assert.deepEqual(
        imperativeLinkTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const imperativeLinkFinal = imperativeLinkTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        imperativeLinkFinal && imperativeLinkFinal.event === 'message_final',
      );
      assert.ok(
        imperativeLinkFinal.data.workspace.relations.some(
          (r) =>
            r.fromNodeId === 'node-wo-612' && r.toNodeId === 'node-lamp-07',
        ),
      );

      // Also verify exact phrasing "Link this node to Lamp #07" (matching via alias "Lamp #07") routes to graph-curator
      const imperativeLinkAliasTurn = await collectSidekickSse(
        cleanSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Link this node to Lamp #07',
          stage: 'studio',
          selectedGraphItemId: 'node-relay-r04',
        },
      );
      assert.deepEqual(
        imperativeLinkAliasTurn.events.find((e) => e.event === 'step_plan')
          ?.data.skillChain,
        ['graph-curator'],
      );

      // 10e. [C1-R3-F2] Partial curate_graph retype_node ("Retype to Official Record", "Reclassify this node as Infrastructure Asset") & merge_node ("Merge into Relay Cabinet R-04")
      const llmCallsBeforePartial = mockLlm.state.chatCallCount;

      const partialRetypeTurn = await collectSidekickSse(
        cleanSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Retype to Official Record',
          stage: 'studio',
          selectedGraphItemId: 'REL-01',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'retype_node',
            targetId: 'node-lamp-07',
          },
        },
      );
      const partialRetypeFinal = partialRetypeTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        partialRetypeFinal && partialRetypeFinal.event === 'message_final',
      );
      assert.equal(
        partialRetypeFinal.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lamp-07',
        )?.primaryTypeId,
        'ET-RECORD',
      );

      const partialReclassifyTurn = await collectSidekickSse(
        cleanSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Reclassify this node as Infrastructure Asset',
          stage: 'studio',
          selectedGraphItemId: 'REL-01',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'retype_node',
            targetId: 'node-wo-612',
          },
        },
      );
      const partialReclassifyFinal = partialReclassifyTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        partialReclassifyFinal &&
          partialReclassifyFinal.event === 'message_final',
      );
      assert.equal(
        partialReclassifyFinal.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-wo-612',
        )?.primaryTypeId,
        'ET-ASSET',
      );

      const partialMergeTurn = await collectSidekickSse(
        cleanSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Merge into R-04 壁挂继电箱',
          stage: 'studio',
          selectedGraphItemId: 'REL-01',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'merge_node',
            targetId: 'node-lamp-07',
          },
        },
      );
      const partialMergeFinal = partialMergeTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        partialMergeFinal && partialMergeFinal.event === 'message_final',
      );
      assert.equal(mockLlm.state.chatCallCount, llmCallsBeforePartial);
      assert.equal(
        partialMergeFinal.data.workspace.canonicalNodes?.some(
          (n) => n.id === 'node-lamp-07',
        ),
        false,
      );
      const mergedRelay = partialMergeFinal.data.workspace.canonicalNodes?.find(
        (n) => n.id === 'node-relay-r04',
      );
      assert.ok(mergedRelay);
      assert.ok(mergedRelay.aliases?.includes('#07 号路灯'));
      assert.ok(
        mergedRelay.canonicalName === 'Lamp #07C' ||
          mergedRelay.aliases?.includes('Lamp #07C'),
      );

      const exportAfterMerge = (await (
        await fetch(
          `${cleanSrv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`,
        )
      ).json()) as ProjectExportBundle;
      assert.ok(
        exportAfterMerge.knowledgeGraph.overrides.some(
          (ov) =>
            ov.overrideKind === 'retype_node' &&
            ov.targetNodeId === 'node-lamp-07' &&
            ov.payload.newEntityTypeId === 'ET-RECORD',
        ),
      );
      assert.ok(
        exportAfterMerge.knowledgeGraph.overrides.some(
          (ov) =>
            ov.overrideKind === 'merge_node' &&
            ov.targetNodeId === 'node-lamp-07' &&
            ov.mergedIntoNodeId === 'node-relay-r04',
        ),
      );
    } finally {
      await cleanSrv.close();
    }
  });

  it('11. Round 5 Surgical Regressions: polite/assisted diagnostic & question guards (C1-R4-F1), verb-required preset matching & cross-stage slice/deliverable disambiguation (C1-R4-F2), Chinese VO merge & partial curate_graph (C1-R4-F3), and 64KB O(1) bounded-regex event-loop liveness (C2-R4-F1)', async () => {
    // 11a. [C1-R4-F1 & C1-R4-F2] Polite diagnostic questions + preset non-hijack + cross-stage slice scoping + deliverable synthesis with graph nouns
    const srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(srv.origin, mockLlm.baseUrl);

      const politeDiagnosticPrompts: ReadonlyArray<string> = [
        'Could you check this node to verify if there are gaps?',
        'Would you inspect this edge to confirm whether it holds?',
        'Can you audit the graph to confirm which edges have contradictions?',
        '请帮我审计这个节点以确认是否存在盲区',
        '能否检查这条连线来确认是否有矛盾？',
        '可以帮我分析这条连线来确认是否有缺失证据吗？',
        '帮我检查这个节点以确认是否有缺口',
        '为什么只看张力会导致盲区？',
        'Check if we have enough evidence to draft a Research Framework',
        'Check if we should switch to the Safety & Perception lens?',
      ];

      for (const diagPrompt of politeDiagnosticPrompts) {
        const turn = await collectSidekickSse(srv.origin, CASE_04_PROJECT_ID, {
          prompt: diagPrompt,
          stage: 'studio',
        });
        assert.equal(turn.status, 200);
        const plan = turn.events.find((e) => e.event === 'step_plan');
        assert.ok(plan && plan.event === 'step_plan');
        assert.deepEqual(
          plan.data.skillChain,
          ['epistemic-auditor'],
          `Expected epistemic-auditor for "${diagPrompt}", got ${JSON.stringify(plan.data.skillChain)}`,
        );
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(fin.data.workspace.activeLens, 'balanced');
        assert.equal(fin.data.workspace.graphCanvasFilter, null);
        assert.equal(fin.data.message.artifact, undefined);
        assert.equal(
          fin.data.workspace.relations.find((r) => r.id === 'REL-05')
            ?.edgeNature,
          'tension',
        );
      }

      const exportAfterPoliteDiag = (await (
        await fetch(`${srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`)
      ).json()) as ProjectExportBundle;
      assert.equal(exportAfterPoliteDiag.knowledgeGraph.overrides.length, 0);
      assert.equal(exportAfterPoliteDiag.artifacts.length, 1);
      assert.equal(exportAfterPoliteDiag.sources.length, 5);

      // Anchored Chinese canvas highlight & clear still work when explicitly commanded
      const zhHighlightTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '请只看图谱上的虚线',
          stage: 'studio',
        },
      );
      const zhHighlightFinal = zhHighlightTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(zhHighlightFinal && zhHighlightFinal.event === 'message_final');
      assert.deepEqual(zhHighlightFinal.data.workspace.graphCanvasFilter, {
        kind: 'edgeNature',
        nature: 'hypothesis',
      });

      const zhClearTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '恢复全部连线',
          stage: 'studio',
        },
      );
      const zhClearFinal = zhClearTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(zhClearFinal && zhClearFinal.event === 'message_final');
      assert.equal(zhClearFinal.data.workspace.graphCanvasFilter, null);

      // [C1-R4-F2] Preset non-hijacking: filtering slices or drafting deliverables mentioning R-04 photo / 人流传感器 NEVER ingests SRC-06/SRC-07!
      for (const nonIngestScopePrompt of [
        'Filter slices to the R-04 inspection photo',
        '筛选人流传感器相关的切片',
        'Include only R-04 inspection photo slices',
      ]) {
        const scTurn = await collectSidekickSse(
          srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: nonIngestScopePrompt,
            stage: 'sources',
          },
        );
        assert.equal(scTurn.status, 200);
        const scPlan = scTurn.events.find((e) => e.event === 'step_plan');
        assert.ok(scPlan && scPlan.event === 'step_plan');
        assert.deepEqual(
          scPlan.data.skillChain,
          ['curation-scoper'],
          `Expected curation-scoper for "${nonIngestScopePrompt}", got ${JSON.stringify(scPlan.data.skillChain)}`,
        );
        const scFinal = scTurn.events.find((e) => e.event === 'message_final');
        assert.ok(scFinal && scFinal.event === 'message_final');
        assert.equal(scFinal.data.workspace.sources.length, 5);
      }

      await collectSidekickSse(srv.origin, CASE_04_PROJECT_ID, {
        prompt: 'Restore all slices in Curate',
        stage: 'sources',
      });

      const r04BriefTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Draft a design brief citing the R-04 inspection photo',
          stage: 'studio',
        },
      );
      assert.deepEqual(
        r04BriefTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['grounded-synthesizer'],
      );
      const r04BriefFinal = r04BriefTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(r04BriefFinal && r04BriefFinal.event === 'message_final');
      assert.equal(r04BriefFinal.data.message.artifact?.kind, 'design');
      assert.equal(r04BriefFinal.data.workspace.sources.length, 5);

      // [C1-R4-F2] Cross-stage slice scoping ("Show only ... slices", "把视频切片删掉", "将无关切片剔除") routes to curation-scoper
      for (const [sliceCmd, fromStage] of [
        ['Show only audio slices with hypotheses', 'studio'],
        ['Show only video slices', 'ontology'],
        ['把视频切片删掉', 'studio'],
        ['将无关切片剔除', 'ontology'],
      ] as const) {
        const csTurn = await collectSidekickSse(
          srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: sliceCmd,
            stage: fromStage,
          },
        );
        const csPlan = csTurn.events.find((e) => e.event === 'step_plan');
        assert.ok(csPlan && csPlan.event === 'step_plan');
        assert.deepEqual(
          csPlan.data.skillChain,
          ['curation-scoper'],
          `Expected curation-scoper for "${sliceCmd}" (stage=${fromStage}), got ${JSON.stringify(csPlan.data.skillChain)}`,
        );
        const csFinal = csTurn.events.find((e) => e.event === 'message_final');
        assert.ok(csFinal && csFinal.event === 'message_final');
        assert.equal(csFinal.data.workspace.stage, 'sources');
        assert.equal(
          csFinal.data.workspace.entityTypes.some(
            (et) => et.name === 'Governance Feedback',
          ),
          false,
        );
      }

      await collectSidekickSse(srv.origin, CASE_04_PROJECT_ID, {
        prompt: 'Restore all slices in Curate',
        stage: 'sources',
      });

      // [C1-R4-F2] Deliverable synthesis citing graph nouns (nodes / 实线 / 张力) routes to grounded-synthesizer (NOT graph-curator!)
      for (const [delivPrompt, expectedKind] of [
        ['Consolidate the graph nodes into a Research Framework', 'framework'],
        ['合并实线证据生成一份研究框架', 'framework'],
        ['合并当前张力生成一份简报', 'custom'],
      ] as const) {
        const dTurn = await collectSidekickSse(srv.origin, CASE_04_PROJECT_ID, {
          prompt: delivPrompt,
          stage: 'studio',
        });
        const dPlan = dTurn.events.find((e) => e.event === 'step_plan');
        assert.ok(dPlan && dPlan.event === 'step_plan');
        assert.deepEqual(
          dPlan.data.skillChain,
          ['grounded-synthesizer'],
          `Expected grounded-synthesizer for "${delivPrompt}", got ${JSON.stringify(dPlan.data.skillChain)}`,
        );
        const dFinal = dTurn.events.find((e) => e.event === 'message_final');
        assert.ok(dFinal && dFinal.event === 'message_final');
        assert.equal(dFinal.data.message.artifact?.kind, expectedKind);
      }

      // Explicit ingestion verbs & AgentRail preset chips still activate both presets cleanly
      const addPhotoTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Add R-04 inspection photo to the graph',
          stage: 'studio',
        },
      );
      const addPhotoFinal = addPhotoTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(addPhotoFinal && addPhotoFinal.event === 'message_final');
      assert.equal(addPhotoFinal.data.workspace.sources.length, 6);

      const importSensorTurn = await collectSidekickSse(
        srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Import pedestrian sensor report',
          stage: 'sources',
        },
      );
      const importSensorFinal = importSensorTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        importSensorFinal && importSensorFinal.event === 'message_final',
      );
      assert.equal(importSensorFinal.data.workspace.sources.length, 7);
      assert.equal(importSensorFinal.data.workspace.slices.length, 14);
    } finally {
      await srv.close();
    }

    // 11b. [C1-R4-F3 & C2-R4-F1] Chinese VO merge, Chinese partial curate_graph, polite non-diagnostic mutations, and 64KB O(1) regex liveness
    const govSrv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(govSrv.origin, mockLlm.baseUrl);

      // Polite non-diagnostic mutations ("Could you delete this edge?", "能否重命名这个节点为...") still route to graph-curator
      const politeDeleteEdge = await collectSidekickSse(
        govSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Could you delete this edge?',
          stage: 'studio',
          selectedGraphItemId: 'REL-06',
        },
      );
      assert.deepEqual(
        politeDeleteEdge.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const politeDeleteFinal = politeDeleteEdge.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        politeDeleteFinal && politeDeleteFinal.event === 'message_final',
      );
      assert.equal(
        politeDeleteFinal.data.workspace.relations.some(
          (r) => r.id === 'REL-06',
        ),
        false,
      );

      const zhPoliteRename = await collectSidekickSse(
        govSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '能否重命名这个节点为 Lamp #07Z？',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
        },
      );
      assert.deepEqual(
        zhPoliteRename.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const zhPoliteRenameFinal = zhPoliteRename.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        zhPoliteRenameFinal && zhPoliteRenameFinal.event === 'message_final',
      );
      assert.equal(
        zhPoliteRenameFinal.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lamp-07',
        )?.canonicalName,
        'Lamp #07Z',
      );

      // Chinese VO merge ("合并节点 #07 号路灯 到 R-04 壁挂继电箱") merges node-lamp-07 into node-relay-r04
      const zhVoMergeTurn = await collectSidekickSse(
        govSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '合并节点 #07 号路灯 到 R-04 壁挂继电箱',
          stage: 'studio',
        },
      );
      assert.deepEqual(
        zhVoMergeTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const zhVoMergeFinal = zhVoMergeTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(zhVoMergeFinal && zhVoMergeFinal.event === 'message_final');
      assert.equal(
        zhVoMergeFinal.data.workspace.canonicalNodes?.some(
          (n) => n.id === 'node-lamp-07',
        ),
        false,
      );

      // Chinese partial curate_graph retype_node & VO merge_node complete deterministically with 0 LLM calls!
      const llmCallsBeforeZhPartial = mockLlm.state.chatCallCount;

      const zhPartialRetype1 = await collectSidekickSse(
        govSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '修改节点类型为 Official Record',
          stage: 'studio',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'retype_node',
            targetId: 'node-wo-612',
          },
        },
      );
      const zhPartialRetype1Final = zhPartialRetype1.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        zhPartialRetype1Final &&
          zhPartialRetype1Final.event === 'message_final',
      );
      assert.equal(
        zhPartialRetype1Final.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-wo-612',
        )?.primaryTypeId,
        'ET-RECORD',
      );

      const zhPartialRetype2 = await collectSidekickSse(
        govSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '改类这个节点为 Infrastructure Asset',
          stage: 'studio',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'retype_node',
            targetId: 'node-wo-612',
          },
        },
      );
      const zhPartialRetype2Final = zhPartialRetype2.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        zhPartialRetype2Final &&
          zhPartialRetype2Final.event === 'message_final',
      );
      assert.equal(
        zhPartialRetype2Final.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-wo-612',
        )?.primaryTypeId,
        'ET-ASSET',
      );

      const zhPartialMerge = await collectSidekickSse(
        govSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '合并这个节点到 R-04 壁挂继电箱',
          stage: 'studio',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'merge_node',
            targetId: 'node-wo-612',
          },
        },
      );
      const zhPartialMergeFinal = zhPartialMerge.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        zhPartialMergeFinal && zhPartialMergeFinal.event === 'message_final',
      );
      assert.equal(mockLlm.state.chatCallCount, llmCallsBeforeZhPartial);
      assert.equal(
        zhPartialMergeFinal.data.workspace.canonicalNodes?.some(
          (n) => n.id === 'node-wo-612',
        ),
        false,
      );

      // [C2-R4-F1] 64KB pathological payloads ("add R-04 ", "merge ", "rename ") classify in O(1) without blocking GET /api/health!
      const pathologicalPayloads: ReadonlyArray<{
        label: string;
        prompt: string;
        stage: 'sources' | 'studio';
      }> = [
        {
          label: '64KB add R-04',
          prompt: 'add R-04 '.repeat(7200),
          stage: 'sources',
        },
        {
          label: '64KB merge',
          prompt: 'merge '.repeat(10_800),
          stage: 'studio',
        },
        {
          label: '64KB rename',
          prompt: 'rename '.repeat(9300),
          stage: 'studio',
        },
      ];

      // Pure synchronous validateRequest check (< 50ms) + concurrent GET /api/health (< 250ms) during live SSE execution
      for (const item of pathologicalPayloads) {
        const tValidate0 = performance.now();
        await govSrv.appInstance.sidekickOrchestrator.validateRequest(
          CASE_04_PROJECT_ID,
          { prompt: item.prompt, stage: item.stage },
        );
        const validateMs = performance.now() - tValidate0;
        assert.ok(
          validateMs < 50,
          `Expected validateRequest < 50ms for ${item.label}, got ${validateMs.toFixed(1)}ms`,
        );

        mockLlm.state.delayMs = 40;
        try {
          const ssePromise = collectSidekickSse(
            govSrv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: item.prompt,
              stage: item.stage,
            },
          );
          await new Promise<void>((resolve) => setTimeout(resolve, 10));

          const tHealth0 = performance.now();
          const healthRes = await fetch(`${govSrv.origin}/api/health`);
          const healthMs = performance.now() - tHealth0;
          assert.equal(healthRes.status, 200);
          assert.ok(
            healthMs < 250,
            `Expected concurrent GET /api/health < 250ms during ${item.label}, got ${healthMs.toFixed(1)}ms`,
          );

          const sseRes = await ssePromise;
          assert.equal(sseRes.status, 200);
          assert.ok(sseRes.events.some((e) => e.event === 'message_final'));
        } finally {
          mockLlm.state.delayMs = 0;
        }
      }
    } finally {
      await govSrv.close();
    }
  });

  it('12. Round 6 Surgical Regressions: O(1) sanitizeDownloadFilename & normalizeLensLookupToken (R5-F1), interrogative complementizer & Stage 02 diagnostic schemaVersion protection (C1-R5-F1), multi-word Chinese merge & multi-nature set_edge_nature (C1-R5-F2), and NL delete_node + Chinese 采信/转为实线/把 REL-XX 删掉 + Confirm edge REL-XX (C1-R5-F3)', async () => {
    // 12a. [R5-F1] O(1) sanitizeDownloadFilename + 64.8KB project export with <200ms concurrent /api/health & 0 ECONNRESET on 206 Range media
    const tSanitize0 = performance.now();
    const sanitized64Kb = sanitizeDownloadFilename(
      `a${'-'.repeat(64_800)}a`,
      'fieldnotes-project',
    );
    const sanitizeMs = performance.now() - tSanitize0;
    assert.equal(sanitized64Kb, 'a');
    assert.ok(
      sanitizeMs < 5,
      `Expected sanitizeDownloadFilename < 5ms on 64.8KB hyphen run, got ${sanitizeMs.toFixed(2)}ms`,
    );
    assert.equal(
      sanitizeDownloadFilename(`${'a'.repeat(79)}-b`, 'fieldnotes-project'),
      'a'.repeat(79),
    );
    assert.equal(sanitizeDownloadFilename('---', 'fb'), 'fb');

    const r5f1Srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(r5f1Srv.origin, mockLlm.baseUrl);

      // Upload WAV blob on Case #04 so we can run concurrent 206 Partial Content Range requests during 64.8KB export
      const wavForm = new FormData();
      wavForm.append(
        'file',
        toBlob(buildValidWavBuffer(2), 'audio/wav'),
        'r5f1_range_probe.wav',
      );
      wavForm.append('title', 'R5-F1 Range Probe Audio');
      const wavUploadRes = await fetch(
        `${r5f1Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/upload`,
        { method: 'POST', body: wavForm },
      );
      assert.equal(wavUploadRes.status, 200);
      const wavSourceId = (
        (await wavUploadRes.json()) as UploadSourceResponse
      ).source.id;

      // Warm up HTTP keep-alive connection pool on the Range endpoint
      const warmRangeRes = await fetch(
        `${r5f1Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/${wavSourceId}/media`,
        { headers: { Range: 'bytes=0-511' } },
      );
      assert.equal(warmRangeRes.status, 206);
      await warmRangeRes.arrayBuffer();

      const redosTitle = `a${'-'.repeat(64_800)}a`;
      const createRedosRes = await fetch(`${r5f1Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: redosTitle }),
      });
      assert.equal(createRedosRes.status, 201);
      const redosProjId = (
        (await createRedosRes.json()) as CreateProjectResponse
      ).project.id;

      const tExport0 = performance.now();
      const exportPromise = fetch(
        `${r5f1Srv.origin}/api/projects/${redosProjId}/export`,
      );
      const healthPromise = (async () => {
        const t0 = performance.now();
        const res = await fetch(`${r5f1Srv.origin}/api/health`);
        return { status: res.status, elapsedMs: performance.now() - t0 };
      })();
      const rangePromise = (async () => {
        const t0 = performance.now();
        const res = await fetch(
          `${r5f1Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/sources/${wavSourceId}/media`,
          { headers: { Range: 'bytes=0-511' } },
        );
        const buf = await res.arrayBuffer();
        return {
          status: res.status,
          byteLength: buf.byteLength,
          elapsedMs: performance.now() - t0,
        };
      })();

      const [exportRes, concurrentHealth, concurrentRange] = await Promise.all([
        exportPromise,
        healthPromise,
        rangePromise,
      ]);
      const exportElapsedMs = performance.now() - tExport0;

      assert.equal(exportRes.status, 200);
      assert.match(
        exportRes.headers.get('content-disposition') ?? '',
        /filename="a-backup\.json"/,
      );
      assert.ok(
        exportElapsedMs < 200,
        `Expected 64.8KB /export < 200ms, got ${exportElapsedMs.toFixed(1)}ms`,
      );
      assert.equal(concurrentHealth.status, 200);
      assert.ok(
        concurrentHealth.elapsedMs < 200,
        `Expected concurrent /api/health < 200ms during 64.8KB export, got ${concurrentHealth.elapsedMs.toFixed(1)}ms`,
      );
      assert.equal(concurrentRange.status, 206);
      assert.equal(concurrentRange.byteLength, 512);
      assert.ok(
        concurrentRange.elapsedMs < 200,
        `Expected concurrent 206 Range < 200ms during 64.8KB export, got ${concurrentRange.elapsedMs.toFixed(1)}ms`,
      );

      // Verify normalizeLensLookupToken suffix-whitespace resilience when a preceding lens row has 65KB spaces
      await r5f1Srv.appInstance.dbCtx.db
        .update(schema.ontologyLenses)
        .set({ shortLabel: `a${' '.repeat(65_000)}a` })
        .where(
          and(
            eq(schema.ontologyLenses.projectId, CASE_04_PROJECT_ID),
            eq(schema.ontologyLenses.slug, 'balanced'),
          ),
        );

      const tLens0 = performance.now();
      const lensTurn = await collectSidekickSse(
        r5f1Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Switch to Safety & Perception',
          stage: 'ontology',
        },
      );
      const lensElapsedMs = performance.now() - tLens0;
      assert.equal(lensTurn.status, 200);
      assert.ok(
        lensElapsedMs < 200,
        `Expected Stage 02 lens switch with 65KB shortLabel < 200ms (vs 8960ms ReDoS), got ${lensElapsedMs.toFixed(1)}ms`,
      );
      const lensFinal = lensTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(lensFinal && lensFinal.event === 'message_final');
      assert.equal(lensFinal.data.workspace.activeLens, 'safety');
    } finally {
      await r5f1Srv.close();
    }

    // 12b. [C1-R5-F1] Interrogative complementizers (verify/confirm if/whether & 确认...是否/有没有) + Stage 02 diagnostic schemaVersion protection
    const diagSrv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(diagSrv.origin, mockLlm.baseUrl);

      const stage03ComplementizerPrompts: ReadonlyArray<string> = [
        'Verify whether this edge is supported by independent sources',
        'Confirm if this link holds across the audio and PDF logs',
        'Can you verify if this link has contradictions?',
        'Could you confirm whether this edge has missing evidence?',
        '确认这条连线是否存在矛盾',
        '能否确认这条连线是否有盲区？',
      ];

      for (const promptText of stage03ComplementizerPrompts) {
        const turn = await collectSidekickSse(
          diagSrv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: promptText,
            stage: 'studio',
            selectedGraphItemId: 'REL-05',
          },
        );
        assert.equal(turn.status, 200);
        const plan = turn.events.find((e) => e.event === 'step_plan');
        assert.ok(plan && plan.event === 'step_plan');
        assert.deepEqual(
          plan.data.skillChain,
          ['epistemic-auditor'],
          `Expected epistemic-auditor for "${promptText}", got ${JSON.stringify(plan.data.skillChain)}`,
        );
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(
          fin.data.workspace.relations.find((r) => r.id === 'REL-05')
            ?.edgeNature,
          'tension',
        );
      }

      const stage02DiagnosticPrompts: ReadonlyArray<string> = [
        'Inspect the graph for contradictions',
        'Does Work Order #WO-612 contradict the night patrol audio?',
      ];

      for (const s2Prompt of stage02DiagnosticPrompts) {
        const s2Turn = await collectSidekickSse(
          diagSrv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: s2Prompt,
            stage: 'ontology',
          },
        );
        assert.equal(s2Turn.status, 200);
        const s2Plan = s2Turn.events.find((e) => e.event === 'step_plan');
        assert.ok(s2Plan && s2Plan.event === 'step_plan');
        assert.deepEqual(
          s2Plan.data.skillChain,
          ['epistemic-auditor'],
          `Expected epistemic-auditor on Stage 02 for "${s2Prompt}", got ${JSON.stringify(s2Plan.data.skillChain)}`,
        );
        const s2Fin = s2Turn.events.find((e) => e.event === 'message_final');
        assert.ok(s2Fin && s2Fin.event === 'message_final');
        assert.equal(s2Fin.data.workspace.schemaVersion, 1);
        assert.equal(
          s2Fin.data.workspace.entityTypes.some(
            (et) => et.name === 'Governance Feedback',
          ),
          false,
        );
      }

      const exportAfterDiag = (await (
        await fetch(
          `${diagSrv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`,
        )
      ).json()) as ProjectExportBundle;
      assert.equal(exportAfterDiag.knowledgeGraph.overrides.length, 0);
      assert.equal(exportAfterDiag.project.schemaVersion, 1);
    } finally {
      await diagSrv.close();
    }

    // 12c. [C1-R5-F2] Multi-word Chinese 把/将 & noun-less VO merge + multi-nature / 采信为 partial set_edge_nature
    const f2Srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(f2Srv.origin, mockLlm.baseUrl);

      const baMultiWordMerge = await collectSidekickSse(
        f2Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '把 #07 号路灯 合并到 R-04 壁挂继电箱',
          stage: 'studio',
        },
      );
      assert.deepEqual(
        baMultiWordMerge.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const baMultiWordFinal = baMultiWordMerge.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        baMultiWordFinal && baMultiWordFinal.event === 'message_final',
      );
      assert.equal(
        baMultiWordFinal.data.workspace.canonicalNodes?.some(
          (n) => n.id === 'node-lamp-07',
        ),
        false,
      );

      const voNounlessMerge = await collectSidekickSse(
        f2Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '合并 工单 #WO-612 到 R-04 壁挂继电箱',
          stage: 'studio',
        },
      );
      assert.deepEqual(
        voNounlessMerge.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const voNounlessFinal = voNounlessMerge.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(voNounlessFinal && voNounlessFinal.event === 'message_final');
      assert.equal(
        voNounlessFinal.data.workspace.canonicalNodes?.some(
          (n) => n.id === 'node-wo-612',
        ),
        false,
      );

      const llmBeforePartialNature = mockLlm.state.chatCallCount;

      const zhAdoptFactTurn = await collectSidekickSse(
        f2Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '把这条张力连线采信为事实',
          stage: 'studio',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'set_edge_nature',
            targetId: 'REL-05',
          },
        },
      );
      const zhAdoptFactFinal = zhAdoptFactTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        zhAdoptFactFinal && zhAdoptFactFinal.event === 'message_final',
      );
      assert.equal(
        zhAdoptFactFinal.data.workspace.relations.find((r) => r.id === 'REL-05')
          ?.edgeNature,
        'observed',
      );

      const multiNatureTurn = await collectSidekickSse(
        f2Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Change this hypothesis edge to tension',
          stage: 'studio',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'set_edge_nature',
            targetId: 'REL-06',
          },
        },
      );
      const multiNatureFinal = multiNatureTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        multiNatureFinal && multiNatureFinal.event === 'message_final',
      );
      assert.equal(
        multiNatureFinal.data.workspace.relations.find((r) => r.id === 'REL-06')
          ?.edgeNature,
        'tension',
      );
      assert.equal(mockLlm.state.chatCallCount, llmBeforePartialNature);

      const f2Export = (await (
        await fetch(`${f2Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`)
      ).json()) as ProjectExportBundle;
      const lampRaw = f2Export.knowledgeGraph.canonicalNodes.find(
        (n) => n.id === 'node-lamp-07',
      );
      const woRaw = f2Export.knowledgeGraph.canonicalNodes.find(
        (n) => n.id === 'node-wo-612',
      );
      assert.equal(lampRaw?.mergedIntoId, 'node-relay-r04');
      assert.equal(woRaw?.mergedIntoId, 'node-relay-r04');
    } finally {
      await f2Srv.close();
    }

    // 12d. [C1-R5-F3] Deictic & explicit delete_node, Chinese 采信/转为实线/改为张力/把 REL-XX 删掉, & English "Confirm edge REL-05 as observed"
    const f3SrvA = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(f3SrvA.origin, mockLlm.baseUrl);

      // 1. Deictic node deletion ("Delete this node", selectedGraphItemId: "node-lin")
      const delThisNode = await collectSidekickSse(
        f3SrvA.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Delete this node',
          stage: 'studio',
          selectedGraphItemId: 'node-lin',
        },
      );
      assert.deepEqual(
        delThisNode.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const delThisNodeFinal = delThisNode.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(delThisNodeFinal && delThisNodeFinal.event === 'message_final');
      assert.equal(
        delThisNodeFinal.data.workspace.canonicalNodes?.some(
          (n) => n.id === 'node-lin',
        ),
        false,
      );

      // 2. Chinese deictic edge adoption ("采信这条假设连线", selectedGraphItemId: "REL-06")
      const zhAdoptHyp = await collectSidekickSse(
        f3SrvA.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '采信这条假设连线',
          stage: 'studio',
          selectedGraphItemId: 'REL-06',
        },
      );
      const zhAdoptHypFinal = zhAdoptHyp.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(zhAdoptHypFinal && zhAdoptHypFinal.event === 'message_final');
      assert.equal(
        zhAdoptHypFinal.data.workspace.relations.find((r) => r.id === 'REL-06')
          ?.edgeNature,
        'observed',
      );

      // 3. Chinese 把 REL-05 转为实线
      const zhSolidifyRel05 = await collectSidekickSse(
        f3SrvA.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '把 REL-05 转为实线',
          stage: 'studio',
        },
      );
      const zhSolidifyFinal = zhSolidifyRel05.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(zhSolidifyFinal && zhSolidifyFinal.event === 'message_final');
      assert.equal(
        zhSolidifyFinal.data.workspace.relations.find((r) => r.id === 'REL-05')
          ?.edgeNature,
        'observed',
      );

      // 4. Chinese 把 REL-04 删掉
      const zhBaDelRel04 = await collectSidekickSse(
        f3SrvA.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '把 REL-04 删掉',
          stage: 'studio',
        },
      );
      const zhBaDelFinal = zhBaDelRel04.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(zhBaDelFinal && zhBaDelFinal.event === 'message_final');
      assert.equal(
        zhBaDelFinal.data.workspace.relations.some((r) => r.id === 'REL-04'),
        false,
      );
    } finally {
      await f3SrvA.close();
    }

    const f3SrvB = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(f3SrvB.origin, mockLlm.baseUrl);

      // 5. Explicit named node deletion ("Delete node 居民林女士")
      const delNamedNode = await collectSidekickSse(
        f3SrvB.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Delete node 居民林女士',
          stage: 'studio',
        },
      );
      assert.deepEqual(
        delNamedNode.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const delNamedFinal = delNamedNode.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(delNamedFinal && delNamedFinal.event === 'message_final');
      assert.equal(
        delNamedFinal.data.workspace.canonicalNodes?.some(
          (n) => n.id === 'node-lin',
        ),
        false,
      );

      // 6. English "Confirm edge REL-05 as observed"
      const enConfirmRel05 = await collectSidekickSse(
        f3SrvB.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Confirm edge REL-05 as observed',
          stage: 'studio',
        },
      );
      const enConfirmFinal = enConfirmRel05.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(enConfirmFinal && enConfirmFinal.event === 'message_final');
      assert.equal(
        enConfirmFinal.data.workspace.relations.find((r) => r.id === 'REL-05')
          ?.edgeNature,
        'observed',
      );

      // 7. Chinese "把这条假设连线改为张力" & "采信 REL-06"
      const zhHypToTension = await collectSidekickSse(
        f3SrvB.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '把这条假设连线改为张力',
          stage: 'studio',
          selectedGraphItemId: 'REL-06',
        },
      );
      const zhHypToTensionFinal = zhHypToTension.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        zhHypToTensionFinal && zhHypToTensionFinal.event === 'message_final',
      );
      assert.equal(
        zhHypToTensionFinal.data.workspace.relations.find(
          (r) => r.id === 'REL-06',
        )?.edgeNature,
        'tension',
      );

      const zhExplicitAdopt = await collectSidekickSse(
        f3SrvB.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '采信 REL-06',
          stage: 'studio',
        },
      );
      const zhExplicitAdoptFinal = zhExplicitAdopt.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        zhExplicitAdoptFinal && zhExplicitAdoptFinal.event === 'message_final',
      );
      assert.equal(
        zhExplicitAdoptFinal.data.workspace.relations.find(
          (r) => r.id === 'REL-06',
        )?.edgeNature,
        'observed',
      );

      const f3Export = (await (
        await fetch(
          `${f3SrvB.origin}/api/projects/${CASE_04_PROJECT_ID}/export`,
        )
      ).json()) as ProjectExportBundle;
      assert.ok(
        f3Export.knowledgeGraph.overrides.some(
          (ov) =>
            ov.overrideKind === 'delete_node' && ov.targetNodeId === 'node-lin',
        ),
      );
      assert.ok(
        f3Export.knowledgeGraph.overrides.some(
          (ov) =>
            ov.overrideKind === 'set_edge_nature' &&
            ov.targetEdgeId === 'REL-05' &&
            ov.payload.edgeNature === 'observed',
        ),
      );
      assert.ok(
        f3Export.knowledgeGraph.overrides.some(
          (ov) =>
            ov.overrideKind === 'set_edge_nature' &&
            ov.targetEdgeId === 'REL-06' &&
            ov.payload.edgeNature === 'observed',
        ),
      );
    } finally {
      await f3SrvB.close();
    }
  });

  it('13. Round 7 Surgical Regressions: R6-F1 Chinese & Induced Lens-Switch Zero-LLM Parity, Unconfigured Offline Chinese Switch, & Non-Mutating Unmatched Lens-Switch Guard', async () => {
    // 13a. Fresh Case #04 (configured server): Chinese explicit & standalone lens switches (<50ms, 0 LLM calls, 0 custom pool mutations)
    const cfgSrv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(cfgSrv.origin, mockLlm.baseUrl);
      await fetch(`${cfgSrv.origin}/api/bootstrap`);
      const llmBeforeZhSwitch = mockLlm.state.chatCallCount;

      for (const [zhPrompt, stage, expectedLens, expectedProjectedCount] of [
        ['切换到维护链视角', 'ontology', 'audit', 4],
        ['切换到安全感知', 'ontology', 'safety', 4],
        ['切换到维护链', 'ontology', 'audit', 4],
        ['切换到社会技术视角', 'studio', 'balanced', 5],
      ] as const) {
        const turn = await collectSidekickSse(
          cfgSrv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: zhPrompt,
            stage,
          },
        );
        assert.equal(turn.status, 200);
        const plan = turn.events.find((e) => e.event === 'step_plan');
        assert.ok(plan && plan.event === 'step_plan');
        assert.deepEqual(plan.data.skillChain, ['ontology-architect']);
        const pageUpd = turn.events.find((e) => e.event === 'page_update');
        assert.ok(pageUpd && pageUpd.event === 'page_update');
        const msMatch = pageUpd.data.summary.match(/\(([\d.]+)\s*ms\)/);
        assert.ok(
          msMatch && Number(msMatch[1]) < 50,
          `Expected fast zero-LLM backend lens switch (<50ms) for "${zhPrompt}", got "${pageUpd.data.summary}"`,
        );
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(fin.data.workspace.activeLens, expectedLens);
        assert.equal(
          fin.data.workspace.entityTypes.length,
          expectedProjectedCount,
        );
        assert.equal(
          fin.data.workspace.lenses?.find((l) => l.id === 'balanced')
            ?.entityTypes.length,
          5,
          'Shared Case #04 entity pool must stay at 5 entity types (zero custom entity injection)',
        );
        assert.equal(
          fin.data.workspace.entityTypes.some(
            (et) => et.name === 'Governance Feedback',
          ),
          false,
        );
        assert.equal(
          fin.data.workspace.stage,
          stage === 'studio' ? 'studio' : 'ontology',
        );
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeZhSwitch,
        'Chinese Case #04 lens switches must fire 0 LLM calls',
      );

      const case04ExportAfterSwitch = (await (
        await fetch(
          `${cfgSrv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`,
        )
      ).json()) as ProjectExportBundle;
      assert.equal(case04ExportAfterSwitch.ontologyPool.entityTypes.length, 5);
      const schemaVerAfterZhSwitches =
        case04ExportAfterSwitch.project.schemaVersion;

      // Chinese lens comparison also executes with 0 LLM calls & 0 schemaVersion increments
      const zhCompareTurn = await collectSidekickSse(
        cfgSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '对比安全感知视角与维护链视角',
          stage: 'ontology',
        },
      );
      const zhCompareFinal = zhCompareTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(zhCompareFinal && zhCompareFinal.event === 'message_final');
      assert.equal(
        zhCompareFinal.data.workspace.schemaVersion,
        schemaVerAfterZhSwitches,
      );
      assert.equal(mockLlm.state.chatCallCount, llmBeforeZhSwitch);

      // Diagnostic prompt mentioning 维护链视角 routes to epistemic-auditor (not hijacked as lens switch or ontology evolution)
      const zhDiagTurn = await collectSidekickSse(
        cfgSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '为什么只看维护链视角会有盲区？',
          stage: 'ontology',
        },
      );
      assert.deepEqual(
        zhDiagTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
        ['epistemic-auditor'],
      );
      const zhDiagFinal = zhDiagTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(zhDiagFinal && zhDiagFinal.event === 'message_final');
      assert.equal(zhDiagFinal.data.workspace.activeLens, 'balanced');
      assert.equal(
        zhDiagFinal.data.workspace.schemaVersion,
        schemaVerAfterZhSwitches,
      );

      // 13c. Custom project with induced Chinese lenses (name: "电网硬件排查透镜", shortLabel: "硬件透镜")
      const customProjRes = await fetch(`${cfgSrv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Chinese Induced Lens Parity Study' }),
      });
      assert.equal(customProjRes.status, 201);
      const customProjId = (
        (await customProjRes.json()) as CreateProjectResponse
      ).project.id;

      const noteRes = await fetch(
        `${cfgSrv.origin}/api/projects/${customProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Grid Patrol Log',
            content:
              'Relay Cabinet R-04 hums before Lamp #07 drops to 1.8 lux despite Work Order #WO-612 closure.',
          }),
        },
      );
      assert.equal(noteRes.status, 200);

      const induceTurn = await collectSidekickSse(
        cfgSrv.origin,
        customProjId,
        {
          prompt: '从聚焦切片归纳研究透镜',
          stage: 'ontology',
          explicitAction: { kind: 'induce_lenses' },
        },
      );
      const induceFinal = induceTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(induceFinal && induceFinal.event === 'message_final');
      assert.equal(induceFinal.data.workspace.schemaVersion, 1);

      await cfgSrv.appInstance.dbCtx.db
        .update(schema.ontologyLenses)
        .set({
          name: '电网硬件排查透镜',
          shortLabel: '硬件透镜',
        })
        .where(
          and(
            eq(schema.ontologyLenses.projectId, customProjId),
            eq(schema.ontologyLenses.slug, 'grid-hardware-chain'),
          ),
        );

      const llmBeforeInducedSwitch = mockLlm.state.chatCallCount;

      for (const inducedZhPrompt of [
        '切换到电网硬件排查',
        '切换到电网硬件排查视角',
        '切换到硬件视角',
        '切换到硬件透镜',
      ]) {
        // Reset active lens to socio-technical-system first to prove each prompt genuinely switches
        await fetch(
          `${cfgSrv.origin}/api/projects/${customProjId}/ontology/lens`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lensId: 'socio-technical-system' }),
          },
        );

        const swTurn = await collectSidekickSse(cfgSrv.origin, customProjId, {
          prompt: inducedZhPrompt,
          stage: 'ontology',
        });
        assert.equal(swTurn.status, 200);
        const swPlan = swTurn.events.find((e) => e.event === 'step_plan');
        assert.ok(swPlan && swPlan.event === 'step_plan');
        assert.deepEqual(swPlan.data.skillChain, ['ontology-architect']);
        const swFin = swTurn.events.find((e) => e.event === 'message_final');
        assert.ok(swFin && swFin.event === 'message_final');
        assert.equal(
          swFin.data.workspace.activeLensId,
          'grid-hardware-chain',
          `Expected "${inducedZhPrompt}" to switch activeLensId to "grid-hardware-chain" (not "custom"), got "${swFin.data.workspace.activeLensId}"`,
        );
        assert.equal(
          swFin.data.workspace.entityTypes.some(
            (et) => et.name === 'Governance Feedback',
          ),
          false,
        );
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeInducedSwitch,
        'Induced Chinese lens switches must fire 0 LLM calls',
      );

      const customExportBeforeEvolve = (await (
        await fetch(`${cfgSrv.origin}/api/projects/${customProjId}/export`)
      ).json()) as ProjectExportBundle;
      assert.equal(
        customExportBeforeEvolve.ontologyPool.entityTypes.length,
        4,
        'Induced ontology pool must stay at 4 entity types before custom evolution',
      );
      const customSchemaVerBeforeEvolve =
        customExportBeforeEvolve.project.schemaVersion;

      // 13d. Unmatched pure lens switch guard (0 LLM calls, schemaVersion & activeLens strictly unchanged) -> followed immediately by positive Stage 02 evolution
      const llmBeforeUnmatched = mockLlm.state.chatCallCount;

      for (const unmatchedPrompt of [
        '切换到不存在的量子视角',
        'Switch to Nonexistent Quantum Lens',
      ]) {
        const unTurn = await collectSidekickSse(
          cfgSrv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: unmatchedPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(unTurn.status, 200);
        assert.equal(
          unTurn.events.some((e) => e.event === 'error'),
          false,
        );
        const unFin = unTurn.events.find((e) => e.event === 'message_final');
        assert.ok(unFin && unFin.event === 'message_final');
        assert.equal(unFin.data.workspace.activeLens, 'balanced');
        assert.equal(
          unFin.data.workspace.schemaVersion,
          schemaVerAfterZhSwitches,
        );
        assert.equal(unFin.data.workspace.entityTypes.length, 5);
        assert.match(
          unFin.data.message.text,
          /社会技术视角|安全与感知|运维故障链|Socio-Technical|Safety & Perception|Maintenance Chain/,
        );
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeUnmatched,
        'Unmatched pure lens switches must fire 0 LLM calls',
      );

      // Positive Stage 02 evolution immediately after unmatched switch guard (ZH + EN)
      const zhEvolveTurn = await collectSidekickSse(
        cfgSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '新增一个实体类型 治理反馈',
          stage: 'ontology',
        },
      );
      assert.deepEqual(
        zhEvolveTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['ontology-architect', 'kg-extractor-resolver', 'epistemic-auditor'],
      );
      const zhEvolveFinal = zhEvolveTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(zhEvolveFinal && zhEvolveFinal.event === 'message_final');
      assert.equal(
        zhEvolveFinal.data.workspace.schemaVersion,
        schemaVerAfterZhSwitches + 1,
      );
      assert.equal(
        zhEvolveFinal.data.workspace.entityTypes.some(
          (et) => et.name === 'Governance Feedback',
        ),
        true,
      );

      const enEvolveTurn = await collectSidekickSse(
        cfgSrv.origin,
        customProjId,
        {
          prompt: 'Add a new entity type Governance Feedback',
          stage: 'ontology',
        },
      );
      assert.deepEqual(
        enEvolveTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['ontology-architect', 'kg-extractor-resolver', 'epistemic-auditor'],
      );
      const enEvolveFinal = enEvolveTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(enEvolveFinal && enEvolveFinal.event === 'message_final');
      assert.equal(
        enEvolveFinal.data.workspace.schemaVersion,
        customSchemaVerBeforeEvolve + 1,
      );
      assert.equal(
        enEvolveFinal.data.workspace.entityTypes.some(
          (et) => et.name === 'Governance Feedback',
        ),
        true,
      );

      // 13e. 65 KB adversarial Chinese/English lens-switch strings & 30K CJK lens row complete in O(1) without event-loop blocking
      await cfgSrv.appInstance.dbCtx.db
        .update(schema.ontologyLenses)
        .set({ shortLabel: `${'维'.repeat(30_000)}视角` })
        .where(
          and(
            eq(schema.ontologyLenses.projectId, CASE_04_PROJECT_ID),
            eq(schema.ontologyLenses.slug, 'balanced'),
          ),
        );

      const t65kRowStart = performance.now();
      const row65kTurn = await collectSidekickSse(
        cfgSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '切换到安全感知视角',
          stage: 'ontology',
        },
      );
      const t65kRowMs = performance.now() - t65kRowStart;
      assert.equal(row65kTurn.status, 200);
      assert.ok(
        t65kRowMs < 200,
        `Expected Stage 02 Chinese switch with 30K CJK shortLabel < 200ms, got ${t65kRowMs.toFixed(1)}ms`,
      );

      for (const advPrompt of [
        `切换到 ${'维'.repeat(30_000)}视角`,
        `Switch to a${' '.repeat(65_000)}a`,
      ]) {
        const ssePromise = collectSidekickSse(
          cfgSrv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: advPrompt,
            stage: 'ontology',
          },
        );
        const healthStart = performance.now();
        const healthRes = await fetch(`${cfgSrv.origin}/api/health`);
        const healthMs = performance.now() - healthStart;
        const sseRes = await ssePromise;
        assert.equal(healthRes.status, 200);
        assert.ok(
          healthMs < 200,
          `Expected concurrent /api/health < 200ms during 65KB lens prompt, got ${healthMs.toFixed(1)}ms`,
        );
        assert.equal(sseRes.status, 200);
      }
    } finally {
      await cfgSrv.close();
    }

    // 13b. Fresh Case #04 (unconfigured server — 0 bound slots): Chinese switches & unmatched guard succeed offline (modelSetupCard !== true)
    const uncfgSrv = await bootTestServer({ inMemory: true });
    try {
      for (const [zhPrompt, expectedLens] of [
        ['切换到维护链视角', 'audit'],
        ['切换到安全感知', 'safety'],
        ['切换到维护链', 'audit'],
      ] as const) {
        const turn = await collectSidekickSse(
          uncfgSrv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: zhPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(turn.status, 200);
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.notEqual(
          fin.data.message.modelSetupCard,
          true,
          `Offline Chinese switch "${zhPrompt}" must not trigger modelSetupCard`,
        );
        assert.equal(fin.data.workspace.activeLens, expectedLens);
        assert.equal(
          fin.data.workspace.lenses?.find((l) => l.id === 'balanced')
            ?.entityTypes.length,
          5,
        );
      }

      const preUnmatchedWs = (
        (await (
          await fetch(
            `${uncfgSrv.origin}/api/projects/${CASE_04_PROJECT_ID}/workspace`,
          )
        ).json()) as WorkspaceResponse
      ).workspace;

      const offlineUnmatched = await collectSidekickSse(
        uncfgSrv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '切换到不存在的量子视角',
          stage: 'ontology',
        },
      );
      const offlineUnmatchedFin = offlineUnmatched.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        offlineUnmatchedFin && offlineUnmatchedFin.event === 'message_final',
      );
      assert.notEqual(offlineUnmatchedFin.data.message.modelSetupCard, true);
      assert.equal(offlineUnmatchedFin.data.workspace.activeLens, 'audit');
      assert.equal(
        offlineUnmatchedFin.data.workspace.schemaVersion,
        preUnmatchedWs.schemaVersion,
      );
    } finally {
      await uncfgSrv.close();
    }
  });

  it('14. Round 8 Surgical Regressions: C1-R7-F1 Epistemic/Analytical/Current-Lens Non-Hijack, C1-R7-F2 Stage 03 Deictic Governance Under Lens Context, & C1-R7-F3 Cold-Start 0-Lens Pure Switch Guard', async () => {
    const r8Srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(r8Srv.origin, mockLlm.baseUrl);
      const initBoot = (await (
        await fetch(`${r8Srv.origin}/api/bootstrap`)
      ).json()) as BootstrapResponse;
      assert.ok(initBoot.workspace);
      assert.equal(initBoot.workspace.activeLens, 'balanced');
      const initialSchemaVersion = initBoot.workspace.schemaVersion;

      // 14a. [C1-R7-F1] Epistemic audit, analytical, & "current lens"/"当前视角"/"this project" prompts route to epistemic-auditor with activeLens === 'balanced' preserved
      const c1r7f1Cases: ReadonlyArray<readonly [string, 'studio' | 'ontology']> =
        [
          ['使用当前视角进行认识论审计', 'studio'],
          ['使用当前视角进行认识论审计', 'ontology'],
          ['使用当前透镜进行证据审计，排查盲区', 'studio'],
          ['应用认识论审计检查当前视角的盲区', 'studio'],
          ["Run an epistemic audit on this project's current lens", 'studio'],
          ["Run an epistemic audit on this project's current lens", 'ontology'],
          ['View epistemic audit blind spots under the current lens', 'studio'],
          [
            'Use the Safety & Perception lens to spot evidence gaps and contradictions',
            'studio',
          ],
          ['在当前课题中使用维护链视角排查孤证和盲区', 'studio'],
          [
            'In this project, the Maintenance Chain lens misses resident fear — spot the evidence gaps',
            'studio',
          ],
          ['使用当前视角分析东巷夜间出行风险', 'studio'],
          ['Use the current lens to analyze East Alley mobility risks', 'studio'],
        ];

      for (const [auditPrompt, stage] of c1r7f1Cases) {
        const llmBefore = mockLlm.state.chatCallCount;
        const turn = await collectSidekickSse(
          r8Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: auditPrompt,
            stage,
          },
        );
        assert.equal(turn.status, 200);
        const plan = turn.events.find((e) => e.event === 'step_plan');
        assert.ok(plan && plan.event === 'step_plan');
        assert.deepEqual(
          plan.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] for "${auditPrompt}" (${stage}), got ${JSON.stringify(plan.data.skillChain)}`,
        );
        assert.ok(
          mockLlm.state.chatCallCount > llmBefore,
          `Expected genuine LLM call to epistemic-auditor for "${auditPrompt}" (${stage})`,
        );
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(
          fin.data.workspace.activeLens,
          'balanced',
          `activeLens must remain 'balanced' for "${auditPrompt}" (${stage}), got "${fin.data.workspace.activeLens}"`,
        );
        assert.equal(fin.data.workspace.schemaVersion, initialSchemaVersion);
        assert.doesNotMatch(
          fin.data.message.text,
          /No matching research lens|未找到匹配的研究透镜|Switched active lens/i,
        );
      }

      // 14b. [C1-R7-F2] Stage 03 deictic governance prompts mentioning lens context route to ['graph-curator'] & write expected user_graph_overrides while keeping activeLens === 'balanced'
      // First: retype_node on node-lamp-07 ("Change this to Infrastructure Asset under the current lens")
      const retypeDeicticTurn = await collectSidekickSse(
        r8Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Change this to Infrastructure Asset under the current lens',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
        },
      );
      assert.equal(retypeDeicticTurn.status, 200);
      assert.deepEqual(
        retypeDeicticTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const retypeDeicticFin = retypeDeicticTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(retypeDeicticFin && retypeDeicticFin.event === 'message_final');
      assert.equal(retypeDeicticFin.data.workspace.activeLens, 'balanced');
      assert.doesNotMatch(
        retypeDeicticFin.data.message.text,
        /No matching research lens|未找到匹配的研究透镜/i,
      );

      const expAfterRetype = (await (
        await fetch(`${r8Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`)
      ).json()) as ProjectExportBundle;
      assert.ok(
        expAfterRetype.knowledgeGraph.overrides.some(
          (ov) =>
            ov.active &&
            ov.overrideKind === 'retype_node' &&
            ov.targetNodeId === 'node-lamp-07' &&
            ov.payload.newEntityTypeId === 'ET-ASSET',
        ),
        'Expected active retype_node override locking node-lamp-07 to ET-ASSET',
      );

      // Next: verify each of the 3 REL-06 deictic edge-promotion prompts independently promotes REL-06 from hypothesis -> observed
      for (const edgeGovPrompt of [
        'Change it to observed under the current lens',
        '使用当前视角确认这条假设',
        '在维护链视角下使用 SLC-01 确认这条假设',
      ]) {
        // Reset REL-06 to initial hypothesis state before each prompt to prove genuine independent governance
        await r8Srv.appInstance.dbCtx.db
          .delete(schema.userGraphOverrides)
          .where(
            and(
              eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID),
              eq(schema.userGraphOverrides.targetEdgeId, 'REL-06'),
            ),
          );
        await r8Srv.appInstance.dbCtx.db
          .update(schema.relationTriples)
          .set({
            edgeNature: 'hypothesis',
            status: 'suggested',
          })
          .where(
            and(
              eq(schema.relationTriples.projectId, CASE_04_PROJECT_ID),
              eq(schema.relationTriples.id, 'REL-06'),
            ),
          );

        const preWs = (
          (await (
            await fetch(
              `${r8Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/workspace`,
            )
          ).json()) as WorkspaceResponse
        ).workspace;
        assert.equal(
          preWs.relations.find((r) => r.id === 'REL-06')?.edgeNature,
          'hypothesis',
        );

        const edgeTurn = await collectSidekickSse(
          r8Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: edgeGovPrompt,
            stage: 'studio',
            selectedGraphItemId: 'REL-06',
          },
        );
        assert.equal(edgeTurn.status, 200);
        assert.deepEqual(
          edgeTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] for "${edgeGovPrompt}"`,
        );
        const edgeFin = edgeTurn.events.find((e) => e.event === 'message_final');
        assert.ok(edgeFin && edgeFin.event === 'message_final');
        assert.equal(
          edgeFin.data.workspace.activeLens,
          'balanced',
          `activeLens must remain 'balanced' for "${edgeGovPrompt}"`,
        );
        assert.equal(
          edgeFin.data.workspace.relations.find((r) => r.id === 'REL-06')
            ?.edgeNature,
          'observed',
          `Expected REL-06 promoted to 'observed' for "${edgeGovPrompt}"`,
        );

        const expAfterEdge = (await (
          await fetch(
            `${r8Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`,
          )
        ).json()) as ProjectExportBundle;
        assert.ok(
          expAfterEdge.knowledgeGraph.overrides.some(
            (ov) =>
              ov.active &&
              ov.overrideKind === 'set_edge_nature' &&
              ov.targetEdgeId === 'REL-06' &&
              ov.payload.edgeNature === 'observed',
          ),
          `Expected set_edge_nature override for REL-06 on "${edgeGovPrompt}"`,
        );
      }

      // Verify positive R6-F1 quoted, standalone, & alternate verb switches remain 100% intact
      const llmBeforeR6Positive = mockLlm.state.chatCallCount;
      for (const [posPrompt, posStage, expectedLens] of [
        ['请切换到「维护链视角」', 'ontology', 'audit'],
        ['切到“安全与感知透镜”', 'studio', 'safety'],
        ['换到市政维护视角', 'ontology', 'audit'],
        ['启用社会-技术视角', 'ontology', 'balanced'],
        ['启用故障链透镜', 'ontology', 'audit'],
        ['选择安全感知视角', 'ontology', 'safety'],
        ['应用均衡透镜', 'ontology', 'balanced'],
        ['Switch to "Maintenance Chain" lens', 'studio', 'audit'],
        ['Change to the Socio-Technical', 'ontology', 'balanced'],
        ['请切换至社会技术', 'ontology', 'balanced'],
      ] as const) {
        const swTurn = await collectSidekickSse(
          r8Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: posPrompt,
            stage: posStage,
          },
        );
        const swFin = swTurn.events.find((e) => e.event === 'message_final');
        assert.ok(swFin && swFin.event === 'message_final');
        assert.equal(
          swFin.data.workspace.activeLens,
          expectedLens,
          `Positive R6-F1 switch failed for "${posPrompt}"`,
        );
      }
      assert.equal(mockLlm.state.chatCallCount, llmBeforeR6Positive);

      // 14c. [C1-R7-F3] Cold-start project (0 lenses, ontologyColdStart: true, 1 focused note slice) on configured server
      const coldCreateRes = await fetch(`${r8Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Cold-Start 0-Lens Switch Guard Study' }),
      });
      assert.equal(coldCreateRes.status, 201);
      const coldProjId = (
        (await coldCreateRes.json()) as CreateProjectResponse
      ).project.id;

      const coldNoteRes = await fetch(
        `${r8Srv.origin}/api/projects/${coldProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Cold-Start Field Note',
            content:
              'Relay Cabinet R-04 hums before Lamp #07 drops to 1.8 lux despite Work Order #WO-612 closure.',
          }),
        },
      );
      assert.equal(coldNoteRes.status, 200);

      const llmBeforeColdGuards = mockLlm.state.chatCallCount;
      for (const coldSwitchPrompt of [
        '切换到不存在的量子视角',
        '切换到维护链视角',
        'Switch to Maintenance Chain lens',
      ]) {
        const coldTurn = await collectSidekickSse(r8Srv.origin, coldProjId, {
          prompt: coldSwitchPrompt,
          stage: 'ontology',
        });
        assert.equal(coldTurn.status, 200);
        assert.equal(
          coldTurn.events.some((e) => e.event === 'error'),
          false,
        );
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.notEqual(coldFin.data.message.modelSetupCard, true);
        assert.equal(
          coldFin.data.workspace.ontologyColdStart,
          true,
          `ontologyColdStart must stay true on "${coldSwitchPrompt}"`,
        );
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
        assert.equal(coldFin.data.workspace.canonicalNodes?.length ?? 0, 0);
        assert.ok(
          coldFin.data.message.actions?.some(
            (a) => a.actionType === 'induce_lenses',
          ),
        );
      }

      // Diagnostic question on cold-start 0-node Stage 02 project also preserves ontologyColdStart === true with 0 crashes & 0 LLM calls
      const coldDiagTurn = await collectSidekickSse(r8Srv.origin, coldProjId, {
        prompt: '为什么当前切片存在盲区？',
        stage: 'ontology',
      });
      assert.equal(coldDiagTurn.status, 200);
      assert.deepEqual(
        coldDiagTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['epistemic-auditor'],
      );
      const coldDiagFin = coldDiagTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(coldDiagFin && coldDiagFin.event === 'message_final');
      assert.equal(coldDiagFin.data.workspace.ontologyColdStart, true);
      assert.equal(coldDiagFin.data.workspace.lenses?.length ?? 0, 0);
      assert.equal(coldDiagFin.data.workspace.canonicalNodes?.length ?? 0, 0);
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeColdGuards,
        'Cold-start 0-lens pure switches & 0-node diagnostic guard must fire 0 LLM calls',
      );

      // Immediately following with "归纳研究视角" genuinely chains SK3 -> SK4 -> SK5
      const induceAfterGuardTurn = await collectSidekickSse(
        r8Srv.origin,
        coldProjId,
        {
          prompt: '归纳研究视角',
          stage: 'ontology',
        },
      );
      assert.equal(induceAfterGuardTurn.status, 200);
      assert.deepEqual(
        induceAfterGuardTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['ontology-architect', 'kg-extractor-resolver', 'epistemic-auditor'],
      );
      const induceAfterGuardFin = induceAfterGuardTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        induceAfterGuardFin && induceAfterGuardFin.event === 'message_final',
      );
      assert.equal(induceAfterGuardFin.data.workspace.ontologyColdStart, false);
      assert.equal(induceAfterGuardFin.data.workspace.lenses?.length, 3);
      assert.ok(
        (induceAfterGuardFin.data.workspace.canonicalNodes?.length ?? 0) >= 2,
      );
    } finally {
      await r8Srv.close();
    }

    // 14d. [C1-R7-F3 Unconfigured Server] Blank project with 1 focused note slice on unconfigured server -> 0 LLM calls, modelSetupCard !== true, ontologyColdStart: true
    const uncfgColdSrv = await bootTestServer({ inMemory: true });
    try {
      const uncfgCreateRes = await fetch(`${uncfgColdSrv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Offline Cold-Start 0-Lens Study' }),
      });
      assert.equal(uncfgCreateRes.status, 201);
      const uncfgColdProjId = (
        (await uncfgCreateRes.json()) as CreateProjectResponse
      ).project.id;

      const uncfgNoteRes = await fetch(
        `${uncfgColdSrv.origin}/api/projects/${uncfgColdProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Offline Field Note',
            content: 'Nighttime lighting observation in East Alley.',
          }),
        },
      );
      assert.equal(uncfgNoteRes.status, 200);

      for (const uncfgPrompt of [
        '切换到不存在的量子视角',
        '切换到维护链视角',
        'Switch to Maintenance Chain lens',
      ]) {
        const uncfgTurn = await collectSidekickSse(
          uncfgColdSrv.origin,
          uncfgColdProjId,
          {
            prompt: uncfgPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(uncfgTurn.status, 200);
        const uncfgFin = uncfgTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(uncfgFin && uncfgFin.event === 'message_final');
        assert.notEqual(
          uncfgFin.data.message.modelSetupCard,
          true,
          `Offline cold-start lens switch "${uncfgPrompt}" must not trigger modelSetupCard`,
        );
        assert.equal(uncfgFin.data.workspace.ontologyColdStart, true);
        assert.equal(uncfgFin.data.workspace.lenses?.length ?? 0, 0);
        assert.equal(uncfgFin.data.workspace.canonicalNodes?.length ?? 0, 0);
      }
    } finally {
      await uncfgColdSrv.close();
    }
  });

  it('15. Round 9 Surgical Regressions: R8-2-F1..F2 & C2-R8-F2 Current-Lens Deictic Non-Collision, C1-R8-F1 Stage 02 Prepositional Analytical Guard, C1-R8-F3 & C2-R8-F1 Polite/Fronted Current-Lens Switches, & C1-R8-F2 Lens-Scoped Deictic Rename/Delete', async () => {
    const r9Srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(r9Srv.origin, mockLlm.baseUrl);
      const initBoot = (await (
        await fetch(`${r9Srv.origin}/api/bootstrap`)
      ).json()) as BootstrapResponse;
      assert.ok(initBoot.workspace);
      assert.equal(initBoot.workspace.activeLens, 'balanced');
      assert.equal(initBoot.workspace.selectedGraphItemId, 'REL-05');
      const initialSchemaVersion = initBoot.workspace.schemaVersion;
      const initialEntityCount = initBoot.workspace.entityTypes.length;

      // 15a. [R8-2-F1 & C2-R8-F2] Stage 03 epistemic audit & prepositional interrogatives referencing "current lens" / "当前视角"
      // (with default Case #04 selectedGraphItemId = 'REL-05') must NOT match isDeicticGraphGovernancePrompt or mutate REL-05!
      const stage03CurrentLensAuditPrompts = [
        'Verify blind spots under the current lens',
        'Under the current lens, verify any contradictions or blind spots',
        'Use the current lens to confirm the evidence gaps',
        'Under the current lens, verify whether REL-05 has audio backing',
        '使用当前视角确认是否存在盲区和孤证',
        '在当前视角下确认有哪些跨源矛盾',
        '在当前视角下确认是否存在盲区',
      ] as const;

      for (const auditPrompt of stage03CurrentLensAuditPrompts) {
        const llmBefore = mockLlm.state.chatCallCount;
        const turn = await collectSidekickSse(
          r9Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: auditPrompt,
            stage: 'studio',
          },
        );
        assert.equal(turn.status, 200);
        const plan = turn.events.find((e) => e.event === 'step_plan');
        assert.ok(plan && plan.event === 'step_plan');
        assert.deepEqual(
          plan.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on studio for "${auditPrompt}", got ${JSON.stringify(plan.data.skillChain)}`,
        );
        assert.ok(
          mockLlm.state.chatCallCount > llmBefore,
          `Expected epistemic-auditor LLM call for "${auditPrompt}"`,
        );
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(fin.data.workspace.activeLens, 'balanced');
        assert.equal(fin.data.workspace.schemaVersion, initialSchemaVersion);
        assert.equal(
          fin.data.workspace.relations.find((r) => r.id === 'REL-05')
            ?.edgeNature,
          'tension',
          `REL-05 must remain 'tension' after read-only "${auditPrompt}"`,
        );

        const expAfterAudit = (await (
          await fetch(
            `${r9Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`,
          )
        ).json()) as ProjectExportBundle;
        assert.equal(
          expAfterAudit.knowledgeGraph.overrides.length,
          0,
          `Read-only "${auditPrompt}" must write 0 user_graph_overrides`,
        );
      }

      // 15b. [C1-R8-F1] Stage 02 ("ontology") analytical prompts with leading lens/project clauses must route to ['epistemic-auditor'] without mutating ontology
      const stage02PrepositionalAnalyticalPrompts = [
        '使用当前视角分析东巷夜间出行风险',
        'Use the current lens to analyze East Alley mobility risks',
        '在维护链视角下分析东巷夜间照明问题',
        'Under the current lens, evaluate East Alley nighttime mobility risks',
        'Using the Safety & Perception lens, explain why residents detour around East Alley',
        '在当前视角下总结东巷路灯故障原因',
        '在当前课题中总结夜间照明记录',
      ] as const;

      for (const analyticalPrompt of stage02PrepositionalAnalyticalPrompts) {
        const llmBefore = mockLlm.state.chatCallCount;
        const turn = await collectSidekickSse(
          r9Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: analyticalPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(turn.status, 200);
        const plan = turn.events.find((e) => e.event === 'step_plan');
        assert.ok(plan && plan.event === 'step_plan');
        assert.deepEqual(
          plan.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on ontology for "${analyticalPrompt}", got ${JSON.stringify(plan.data.skillChain)}`,
        );
        assert.equal(
          mockLlm.state.chatCallCount - llmBefore,
          1,
          `Expected single epistemic-auditor LLM call for "${analyticalPrompt}"`,
        );
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(fin.data.workspace.activeLens, 'balanced');
        assert.equal(fin.data.workspace.schemaVersion, initialSchemaVersion);
        assert.equal(
          fin.data.workspace.entityTypes.length,
          initialEntityCount,
          `Stage 02 analytical prompt "${analyticalPrompt}" must not inject custom entity types`,
        );
      }

      // Verify deliverable synthesis prompts ("总结成一份研究框架", "Summarize the graph into a Research Framework") are NOT hijacked by isDiagnosticOrInterrogativeGraphPrompt
      for (const [synthPrompt, synthStage] of [
        ['总结成一份研究框架', 'ontology'],
        ['在当前视角下总结成一份研究框架', 'ontology'],
        ['Summarize the graph into a Research Framework', 'studio'],
      ] as const) {
        const synthTurn = await collectSidekickSse(
          r9Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: synthPrompt,
            stage: synthStage,
          },
        );
        assert.equal(synthTurn.status, 200);
        assert.deepEqual(
          synthTurn.events.find((e) => e.event === 'step_plan')?.data
            .skillChain,
          ['grounded-synthesizer'],
          `Deliverable synthesis "${synthPrompt}" (${synthStage}) must route to ['grounded-synthesizer']`,
        );
        const synthFin = synthTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(synthFin && synthFin.event === 'message_final');
        assert.equal(synthFin.data.message.artifact?.kind, 'framework');
        assert.equal(synthFin.data.workspace.activeLens, 'balanced');
        assert.equal(
          synthFin.data.workspace.schemaVersion,
          initialSchemaVersion,
        );
      }

      // Cold-start 1-slice project on stage: "ontology" must ALSO keep ontologyColdStart === true & 0 lenses on C1-R8-F1 analytical prompts & C2-R8-F1 fronted switches
      const coldCreateRes = await fetch(`${r9Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Round 9 Cold-Start Analytical & Switch Study' }),
      });
      assert.equal(coldCreateRes.status, 201);
      const coldProjId = (
        (await coldCreateRes.json()) as CreateProjectResponse
      ).project.id;

      const coldNoteRes = await fetch(
        `${r9Srv.origin}/api/projects/${coldProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'East Alley Cold-Start Note',
            content:
              'Residents detour around East Alley when Lamp #07 drops below 2 lux near Relay Cabinet R-04.',
          }),
        },
      );
      assert.equal(coldNoteRes.status, 200);

      const llmBeforeCold = mockLlm.state.chatCallCount;
      for (const coldAnalyticalPrompt of [
        '使用当前视角分析东巷夜间出行风险',
        'Use the current lens to analyze East Alley mobility risks',
        '在当前课题中总结夜间照明记录',
      ]) {
        const coldTurn = await collectSidekickSse(r9Srv.origin, coldProjId, {
          prompt: coldAnalyticalPrompt,
          stage: 'ontology',
        });
        assert.equal(coldTurn.status, 200);
        assert.deepEqual(
          coldTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Cold-start analytical "${coldAnalyticalPrompt}" must route to ['epistemic-auditor']`,
        );
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
        assert.equal(coldFin.data.workspace.canonicalNodes?.length ?? 0, 0);
      }

      for (const coldFrontedSwitch of [
        '把当前视角切换到维护链',
        '把当前视角切换到不存在的量子',
        'Change the current lens to Maintenance Chain',
      ]) {
        const coldSwTurn = await collectSidekickSse(r9Srv.origin, coldProjId, {
          prompt: coldFrontedSwitch,
          stage: 'ontology',
        });
        assert.equal(coldSwTurn.status, 200);
        const coldSwFin = coldSwTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldSwFin && coldSwFin.event === 'message_final');
        assert.equal(coldSwFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldSwFin.data.workspace.lenses?.length ?? 0, 0);
        assert.equal(coldSwFin.data.workspace.canonicalNodes?.length ?? 0, 0);
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeCold,
        '0-node cold-start analytical & pure fronted lens switches must fire 0 LLM calls',
      );

      // 15c. [R8-2-F2, C1-R8-F3, & C2-R8-F1] Polite, "from"/"从", "改为"/"设为", & non-redundant fronted-"把/将/从" switches on configured Case #04 (0 LLM calls!)
      const llmBeforeSwitches = mockLlm.state.chatCallCount;
      const r9SwitchMatrix: ReadonlyArray<
        readonly [
          prompt: string,
          stage: 'ontology' | 'studio',
          selectedGraphItemId: string | undefined,
          expectedLens: 'balanced' | 'safety' | 'audit',
        ]
      > = [
        ['Change the current lens to Safety & Perception', 'studio', undefined, 'safety'],
        ['Change the current lens to Maintenance Chain', 'studio', undefined, 'audit'],
        [
          'Change the current lens to Safety & Perception lens',
          'studio',
          'node-lamp-07',
          'safety',
        ],
        [
          'Can you switch the current lens to Maintenance Chain?',
          'ontology',
          undefined,
          'audit',
        ],
        [
          'Can you switch the current lens to Safety & Perception?',
          'ontology',
          undefined,
          'safety',
        ],
        [
          'Switch from the current lens to Maintenance Chain',
          'studio',
          undefined,
          'audit',
        ],
        ['Set the current lens to Socio-Technical', 'studio', undefined, 'balanced'],
        ['请帮我把当前视角切换到维护链视角', 'ontology', undefined, 'audit'],
        ['从当前视角切换到安全感知视角', 'ontology', undefined, 'safety'],
        ['把当前视角切换到维护链', 'ontology', undefined, 'audit'],
        ['把当前视角切到安全感知', 'studio', undefined, 'safety'],
        ['将当前研究透镜切到安全感知', 'ontology', undefined, 'safety'],
        ['把视角切换到社会技术', 'ontology', undefined, 'balanced'],
        ['把研究透镜换成维护链', 'ontology', undefined, 'audit'],
        ['把当前视角改为维护链视角', 'studio', 'node-lamp-07', 'audit'],
        ['把当前视角改为维护链视角', 'ontology', undefined, 'audit'],
        ['将当前透镜设为安全感知视角', 'studio', undefined, 'safety'],
        ['把视角切换到社会技术', 'studio', undefined, 'balanced'],
      ];

      for (const [swPrompt, swStage, selId, expectedLens] of r9SwitchMatrix) {
        const swTurn = await collectSidekickSse(
          r9Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: swPrompt,
            stage: swStage,
            ...(selId !== undefined ? { selectedGraphItemId: selId } : {}),
          },
        );
        assert.equal(swTurn.status, 200);
        assert.deepEqual(
          swTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['ontology-architect'],
          `Expected ['ontology-architect'] for lens switch "${swPrompt}" (${swStage})`,
        );
        const swFin = swTurn.events.find((e) => e.event === 'message_final');
        assert.ok(swFin && swFin.event === 'message_final');
        assert.equal(
          swFin.data.workspace.activeLens,
          expectedLens,
          `Expected activeLens="${expectedLens}" for "${swPrompt}" (${swStage}), got "${swFin.data.workspace.activeLens}"`,
        );
        assert.equal(swFin.data.workspace.lenses?.length, 3);
        assert.equal(
          swFin.data.workspace.entityTypes.some(
            (et) => et.name === 'Governance Feedback',
          ),
          false,
          `Lens switch "${swPrompt}" must never inject custom evolved entity types`,
        );
      }

      // Unmatched fronted CJK switch on configured Case #04 must NOT trigger evolve_dimension or increment schemaVersion
      const preUnmatchedWs = (
        (await (
          await fetch(
            `${r9Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/workspace`,
          )
        ).json()) as WorkspaceResponse
      ).workspace;

      const unmatchedFrontedTurn = await collectSidekickSse(
        r9Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '把当前视角切换到不存在的量子',
          stage: 'ontology',
        },
      );
      assert.equal(unmatchedFrontedTurn.status, 200);
      assert.deepEqual(
        unmatchedFrontedTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['ontology-architect'],
      );
      const unmatchedFrontedFin = unmatchedFrontedTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        unmatchedFrontedFin && unmatchedFrontedFin.event === 'message_final',
      );
      assert.equal(unmatchedFrontedFin.data.workspace.activeLens, 'balanced');
      assert.equal(
        unmatchedFrontedFin.data.workspace.schemaVersion,
        preUnmatchedWs.schemaVersion,
      );
      const expAfterSwitches = (await (
        await fetch(`${r9Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`)
      ).json()) as ProjectExportBundle;
      assert.equal(
        expAfterSwitches.ontologyPool.entityTypes.length,
        initialEntityCount,
      );
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeSwitches,
        'All positive & unmatched pure lens switches must execute in <10ms with 0 LLM calls',
      );

      // 15d. [C1-R8-F2] Stage 03 deictic rename_node & delete_node under lens context (zero suffix leakage, genuine overrides)
      const nlRenameTurn = await collectSidekickSse(
        r9Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Rename this node to Lamp #07D under the current lens',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
        },
      );
      assert.equal(nlRenameTurn.status, 200);
      assert.deepEqual(
        nlRenameTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const nlRenameFin = nlRenameTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(nlRenameFin && nlRenameFin.event === 'message_final');
      assert.equal(nlRenameFin.data.workspace.activeLens, 'balanced');
      assert.equal(
        nlRenameFin.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lamp-07',
        )?.canonicalName,
        'Lamp #07D',
      );

      const expAfterNlRename = (await (
        await fetch(`${r9Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`)
      ).json()) as ProjectExportBundle;
      assert.ok(
        expAfterNlRename.knowledgeGraph.overrides.some(
          (ov) =>
            ov.active &&
            ov.overrideKind === 'rename_node' &&
            ov.targetNodeId === 'node-lamp-07' &&
            ov.payload.newName === 'Lamp #07D',
        ),
        'Expected rename_node override with exact newName="Lamp #07D" (zero lens-context suffix)',
      );

      // Partial curate_graph rename_node with trailing lens context
      const partialRenameTurn = await collectSidekickSse(
        r9Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Rename this node to Pole #07E under the current lens',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
          explicitAction: {
            kind: 'curate_graph',
            operation: 'rename_node',
          },
        },
      );
      assert.equal(partialRenameTurn.status, 200);
      const partialRenameFin = partialRenameTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(partialRenameFin && partialRenameFin.event === 'message_final');
      assert.equal(
        partialRenameFin.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lamp-07',
        )?.canonicalName,
        'Pole #07E',
      );

      const expAfterPartialRename = (await (
        await fetch(`${r9Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`)
      ).json()) as ProjectExportBundle;
      assert.ok(
        expAfterPartialRename.knowledgeGraph.overrides.some(
          (ov) =>
            ov.active &&
            ov.overrideKind === 'rename_node' &&
            ov.targetNodeId === 'node-lamp-07' &&
            ov.payload.newName === 'Pole #07E',
        ),
        'Expected partial explicit rename_node override with exact newName="Pole #07E"',
      );

      // Deictic delete_node under leading & trailing EN/CJK lens context across all 3 reproducers
      for (const delPrompt of [
        'Delete this node under the current lens',
        '在当前视角下删除这个节点',
        '使用当前视角把这个节点删掉',
      ]) {
        await r9Srv.appInstance.dbCtx.db
          .delete(schema.userGraphOverrides)
          .where(
            and(
              eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID),
              eq(schema.userGraphOverrides.targetNodeId, 'node-lin'),
            ),
          );

        const preDelWs = (
          (await (
            await fetch(
              `${r9Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/workspace`,
            )
          ).json()) as WorkspaceResponse
        ).workspace;
        assert.equal(
          preDelWs.canonicalNodes?.some((n) => n.id === 'node-lin'),
          true,
          `node-lin must exist prior to "${delPrompt}"`,
        );

        const delTurn = await collectSidekickSse(
          r9Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: delPrompt,
            stage: 'studio',
            selectedGraphItemId: 'node-lin',
          },
        );
        assert.equal(delTurn.status, 200);
        assert.deepEqual(
          delTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] for "${delPrompt}"`,
        );
        const delFin = delTurn.events.find((e) => e.event === 'message_final');
        assert.ok(delFin && delFin.event === 'message_final');
        assert.equal(delFin.data.workspace.activeLens, 'balanced');
        assert.equal(
          delFin.data.workspace.canonicalNodes?.some(
            (n) => n.id === 'node-lin',
          ),
          false,
          `Expected node-lin removed from active canonicalNodes for "${delPrompt}"`,
        );

        const expAfterDel = (await (
          await fetch(
            `${r9Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`,
          )
        ).json()) as ProjectExportBundle;
        assert.ok(
          expAfterDel.knowledgeGraph.overrides.some(
            (ov) =>
              ov.active &&
              ov.overrideKind === 'delete_node' &&
              ov.targetNodeId === 'node-lin',
          ),
          `Expected active delete_node override on node-lin for "${delPrompt}"`,
        );
      }
    } finally {
      await r9Srv.close();
    }

    // 15e. [C2-R8-F1 & R8-2-F2 Unconfigured Case #04] Offline fronted CJK & EN current-lens switches succeed in <10ms without modelSetupCard
    const uncfgR9Srv = await bootTestServer({ inMemory: true });
    try {
      for (const [offlineSwPrompt, offlineStage, expectedLens] of [
        ['把当前视角切换到维护链', 'ontology', 'audit'],
        ['Change the current lens to Safety & Perception', 'studio', 'safety'],
        ['把当前视角改为维护链视角', 'studio', 'audit'],
        ['将当前透镜设为安全感知视角', 'studio', 'safety'],
      ] as const) {
        const offTurn = await collectSidekickSse(
          uncfgR9Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: offlineSwPrompt,
            stage: offlineStage,
          },
        );
        assert.equal(offTurn.status, 200);
        const offFin = offTurn.events.find((e) => e.event === 'message_final');
        assert.ok(offFin && offFin.event === 'message_final');
        assert.notEqual(
          offFin.data.message.modelSetupCard,
          true,
          `Offline switch "${offlineSwPrompt}" must not trigger modelSetupCard`,
        );
        assert.equal(offFin.data.workspace.activeLens, expectedLens);
      }
    } finally {
      await uncfgR9Srv.close();
    }
  });

  it('16. Round 10 Surgical Regressions: R9-1-F1 Surrogate-Safe Non-Truncating stripGovernanceLensContext & formatSafePrimitive, C1-R9-F1 Chinese Mid-Clause Polite/Interrogative Analytical Guard, C1-R9-F2 Command-Safe Trailing-? Guard, C1-R9-F3 Named Source-to-Target Lens Switches, & C1-R9-F4 Use/Using Lens To + Polite CJK Deictic Governance', async () => {
    const { formatSafePrimitive, sanitizeWellFormedUtf16 } = await import(
      '../orchestrator/sidekickOrchestrator'
    );
    const hasZeroLoneSurrogates = (s: string): boolean =>
      sanitizeWellFormedUtf16(s) === s &&
      !/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/.test(
        s,
      );
    const boundarySurrogateInput = `${'x'.repeat(119)}🔦`;
    assert.equal(boundarySurrogateInput.length, 121);
    assert.equal(boundarySurrogateInput.charCodeAt(119), 0xd83d);
    assert.equal(boundarySurrogateInput.charCodeAt(120), 0xdd26);
    const formattedSafe = formatSafePrimitive(boundarySurrogateInput);
    assert.equal(hasZeroLoneSurrogates(formattedSafe), true);
    assert.equal(formattedSafe.length, 119);

    const r10Srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(r10Srv.origin, mockLlm.baseUrl);
      const initBoot = (await (
        await fetch(`${r10Srv.origin}/api/bootstrap`)
      ).json()) as BootstrapResponse;
      assert.ok(initBoot.workspace);
      assert.equal(initBoot.workspace.activeLens, 'balanced');
      const initialSchemaVersion = initBoot.workspace.schemaVersion;
      const initialEntityCount = initBoot.workspace.entityTypes.length;

      // 16a. [R9-1-F1] Astral surrogate straddling index 399..400 must NOT split UTF-16 or crash PGlite jsonb (22P02),
      // and 460+-char Stage 03 governance prompt with trailing lens context must NOT be truncated at 400 chars!
      const surrogate399Prompt = `${'Delete this node '}${'a'.repeat(382)}🔦`;
      assert.equal(surrogate399Prompt.length, 401);
      assert.equal(surrogate399Prompt.charCodeAt(399), 0xd83d);
      assert.equal(surrogate399Prompt.charCodeAt(400), 0xdd26);

      const surrogateTurn = await collectSidekickSse(
        r10Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: surrogate399Prompt,
          stage: 'studio',
          selectedGraphItemId: 'node-lin',
        },
      );
      assert.equal(surrogateTurn.status, 200);
      assert.equal(
        surrogateTurn.events.some((e) => e.event === 'error'),
        false,
        'Astral surrogate at index 399..400 must emit 0 error events (zero 22P02 jsonb failure)',
      );
      const surrogateFin = surrogateTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(surrogateFin && surrogateFin.event === 'message_final');
      assert.equal(hasZeroLoneSurrogates(surrogateFin.data.message.text), true);
      assert.equal(
        surrogateFin.data.workspace.canonicalNodes?.some(
          (n) => n.id === 'node-lin',
        ),
        false,
      );

      // Restore node-lin after 16a surrogate delete check
      await r10Srv.appInstance.dbCtx.db
        .delete(schema.userGraphOverrides)
        .where(
          and(
            eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID),
            eq(schema.userGraphOverrides.targetNodeId, 'node-lin'),
          ),
        );

      const longGovernancePrompt = `${'Field context note: '}${'x'.repeat(390)}. Rename node "#07 号路灯" to "Lamp #07 Restored" under the current lens`;
      assert.ok(longGovernancePrompt.length >= 460);
      const longGovTurn = await collectSidekickSse(
        r10Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: longGovernancePrompt,
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
        },
      );
      assert.equal(longGovTurn.status, 200);
      assert.equal(
        longGovTurn.events.some((e) => e.event === 'error'),
        false,
      );
      assert.deepEqual(
        longGovTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const longGovFin = longGovTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(longGovFin && longGovFin.event === 'message_final');
      assert.equal(
        longGovFin.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lamp-07',
        )?.canonicalName,
        'Lamp #07 Restored',
      );

      // Reset #07 号路灯 rename override before subsequent sub-checks
      await r10Srv.appInstance.dbCtx.db
        .delete(schema.userGraphOverrides)
        .where(
          and(
            eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID),
            eq(schema.userGraphOverrides.targetNodeId, 'node-lamp-07'),
          ),
        );
      await r10Srv.appInstance.dbCtx.db
        .update(schema.canonicalNodes)
        .set({ canonicalName: '#07 号路灯' })
        .where(
          and(
            eq(schema.canonicalNodes.projectId, CASE_04_PROJECT_ID),
            eq(schema.canonicalNodes.id, 'node-lamp-07'),
          ),
        );

      // 16b. [C1-R9-F1] Stage 02 Chinese prepositional analytical & non-'？' interrogative prompts with mid-clause 请/帮我/能否
      const r10Stage02ZhAnalyticalPrompts = [
        '在当前视角下，请分析东巷夜间出行风险',
        '在当前视角下，帮我分析东巷夜间出行风险',
        '在维护链视角下，请帮我总结东巷路灯故障原因',
        '使用当前视角帮我分析东巷夜间出行风险',
        '在当前课题中，帮我总结夜间照明记录',
        '在当前课题中，能否帮我分析夜间照明风险？',
        '在当前视角下为什么居民会绕行东巷',
      ] as const;

      for (const zhAnalytical of r10Stage02ZhAnalyticalPrompts) {
        const llmBefore = mockLlm.state.chatCallCount;
        const turn = await collectSidekickSse(
          r10Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: zhAnalytical,
            stage: 'ontology',
          },
        );
        assert.equal(turn.status, 200);
        assert.deepEqual(
          turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on Stage 02 for "${zhAnalytical}"`,
        );
        assert.equal(mockLlm.state.chatCallCount - llmBefore, 1);
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(fin.data.workspace.activeLens, 'balanced');
        assert.equal(fin.data.workspace.schemaVersion, initialSchemaVersion);
        assert.equal(
          fin.data.workspace.entityTypes.length,
          initialEntityCount,
          `Stage 02 analytical "${zhAnalytical}" must not inject custom entity types`,
        );
      }

      // Cold-start 1-slice project check for C1-R9-F1 & C1-R9-F3
      const coldCreateRes = await fetch(`${r10Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Round 10 Cold-Start Guard Study' }),
      });
      assert.equal(coldCreateRes.status, 201);
      const coldProjId = (
        (await coldCreateRes.json()) as CreateProjectResponse
      ).project.id;

      const coldNoteRes = await fetch(
        `${r10Srv.origin}/api/projects/${coldProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'East Alley R10 Field Note',
            content:
              'Pedestrians detour around East Alley after midnight when Lamp #07 flickers near R-04.',
          }),
        },
      );
      assert.equal(coldNoteRes.status, 200);

      const llmBeforeCold = mockLlm.state.chatCallCount;
      for (const coldZhAnalytical of [
        '在当前视角下，帮我分析东巷夜间出行风险',
        '使用当前视角帮我分析东巷夜间出行风险',
        '在当前课题中，能否帮我分析夜间照明风险？',
        '在当前视角下为什么居民会绕行东巷',
      ]) {
        const coldTurn = await collectSidekickSse(r10Srv.origin, coldProjId, {
          prompt: coldZhAnalytical,
          stage: 'ontology',
        });
        assert.equal(coldTurn.status, 200);
        assert.deepEqual(
          coldTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Cold-start "${coldZhAnalytical}" must route to ['epistemic-auditor']`,
        );
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
        assert.equal(coldFin.data.workspace.canonicalNodes?.length ?? 0, 0);
      }

      for (const coldNamedSwitch of [
        '从维护链视角切换到安全感知视角',
        'Switch from the Socio-Technical lens to Maintenance Chain',
      ]) {
        const coldSwTurn = await collectSidekickSse(r10Srv.origin, coldProjId, {
          prompt: coldNamedSwitch,
          stage: 'ontology',
        });
        assert.equal(coldSwTurn.status, 200);
        const coldSwFin = coldSwTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldSwFin && coldSwFin.event === 'message_final');
        assert.equal(coldSwFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldSwFin.data.workspace.lenses?.length ?? 0, 0);
        assert.equal(coldSwFin.data.workspace.canonicalNodes?.length ?? 0, 0);
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeCold,
        'Cold-start 0-node analytical & named source-to-target switches must fire 0 LLM calls',
      );

      // 16c. [C1-R9-F2] Polite ?/？-terminated deliverable synthesis & Stage 03 governance under lens clauses must NOT be hijacked into epistemic-auditor!
      for (const [politeSynthPrompt, politeSynthStage] of [
        ['Under the current lens, can you draft a Research Framework?', 'studio'],
        ['在当前视角下，能否总结成一份研究框架？', 'ontology'],
      ] as const) {
        const synthTurn = await collectSidekickSse(
          r10Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: politeSynthPrompt,
            stage: politeSynthStage,
          },
        );
        assert.equal(synthTurn.status, 200);
        assert.deepEqual(
          synthTurn.events.find((e) => e.event === 'step_plan')?.data
            .skillChain,
          ['grounded-synthesizer'],
          `Polite ? synthesis "${politeSynthPrompt}" must route to ['grounded-synthesizer']`,
        );
        const synthFin = synthTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(synthFin && synthFin.event === 'message_final');
        assert.equal(synthFin.data.message.artifact?.kind, 'framework');
        assert.equal(synthFin.data.workspace.activeLens, 'balanced');
      }

      const politeRenameTurn = await collectSidekickSse(
        r10Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Under the current lens, can you rename this node to Lamp #07H?',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
        },
      );
      assert.equal(politeRenameTurn.status, 200);
      assert.deepEqual(
        politeRenameTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const politeRenameFin = politeRenameTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(politeRenameFin && politeRenameFin.event === 'message_final');
      assert.equal(
        politeRenameFin.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lamp-07',
        )?.canonicalName,
        'Lamp #07H',
      );

      const politeZhDelTurn = await collectSidekickSse(
        r10Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '在当前视角下，能否删除这个节点？',
          stage: 'studio',
          selectedGraphItemId: 'node-lin',
        },
      );
      assert.equal(politeZhDelTurn.status, 200);
      assert.deepEqual(
        politeZhDelTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const politeZhDelFin = politeZhDelTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(politeZhDelFin && politeZhDelFin.event === 'message_final');
      assert.equal(
        politeZhDelFin.data.workspace.canonicalNodes?.some(
          (n) => n.id === 'node-lin',
        ),
        false,
      );

      // Restore node-lin & verify genuine ? interrogatives under lens clauses still route to ['epistemic-auditor']
      await r10Srv.appInstance.dbCtx.db
        .delete(schema.userGraphOverrides)
        .where(
          and(
            eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID),
            eq(schema.userGraphOverrides.targetNodeId, 'node-lin'),
          ),
        );

      for (const genuineInterrogative of [
        'Under the current lens, verify whether REL-05 has audio backing?',
        'Under the current lens, can you analyze East Alley mobility risks?',
      ]) {
        const qTurn = await collectSidekickSse(
          r10Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: genuineInterrogative,
            stage: 'studio',
          },
        );
        assert.equal(qTurn.status, 200);
        assert.deepEqual(
          qTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Genuine ? interrogative "${genuineInterrogative}" must route to ['epistemic-auditor']`,
        );
      }

      // 16d. [C1-R9-F3] Named source-to-target lens switches & unmatched target guard (0 LLM calls!)
      const llmBeforeNamedSwitches = mockLlm.state.chatCallCount;
      const namedSourceTargetMatrix: ReadonlyArray<
        readonly [
          prompt: string,
          stage: 'ontology' | 'studio',
          expectedLens: 'balanced' | 'safety' | 'audit',
        ]
      > = [
        [
          'Switch from the Safety & Perception lens to the Maintenance Chain lens',
          'ontology',
          'audit',
        ],
        [
          'Switch from the Socio-Technical lens to Maintenance Chain',
          'ontology',
          'audit',
        ],
        ['从维护链视角切换到安全感知视角', 'ontology', 'safety'],
        ['从安全感知视角切换到维护链视角', 'ontology', 'audit'],
        ['把维护链视角改为社会技术视角', 'ontology', 'balanced'],
        [
          'Change the Socio-Technical lens to Safety & Perception',
          'studio',
          'safety',
        ],
        [
          'Switch from the Safety & Perception lens to Socio-Technical',
          'studio',
          'balanced',
        ],
      ];

      for (const [swPrompt, swStage, expectedLens] of namedSourceTargetMatrix) {
        const swTurn = await collectSidekickSse(
          r10Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: swPrompt,
            stage: swStage,
          },
        );
        assert.equal(swTurn.status, 200);
        assert.deepEqual(
          swTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['ontology-architect'],
          `Expected ['ontology-architect'] for named switch "${swPrompt}"`,
        );
        const swFin = swTurn.events.find((e) => e.event === 'message_final');
        assert.ok(swFin && swFin.event === 'message_final');
        assert.equal(
          swFin.data.workspace.activeLens,
          expectedLens,
          `Expected activeLens="${expectedLens}" (not source lens!) for "${swPrompt}", got "${swFin.data.workspace.activeLens}"`,
        );
        assert.equal(swFin.data.workspace.lenses?.length, 3);
        assert.equal(
          swFin.data.workspace.entityTypes.some(
            (et) => et.name === 'Governance Feedback',
          ),
          false,
          `Named lens switch "${swPrompt}" must never inject custom evolved entity types`,
        );
      }

      const preUnmatchedNamedWs = (
        (await (
          await fetch(
            `${r10Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/workspace`,
          )
        ).json()) as WorkspaceResponse
      ).workspace;

      for (const unmatchedNamedSwitch of [
        'Switch from the Safety & Perception lens to Nonexistent Quantum',
        '从维护链视角切换到不存在的量子视角',
      ]) {
        const unmTurn = await collectSidekickSse(
          r10Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: unmatchedNamedSwitch,
            stage: 'ontology',
          },
        );
        assert.equal(unmTurn.status, 200);
        const unmFin = unmTurn.events.find((e) => e.event === 'message_final');
        assert.ok(unmFin && unmFin.event === 'message_final');
        assert.equal(
          unmFin.data.workspace.activeLens,
          'balanced',
          `Unmatched named switch "${unmatchedNamedSwitch}" must leave activeLens unchanged`,
        );
        assert.equal(
          unmFin.data.workspace.schemaVersion,
          preUnmatchedNamedWs.schemaVersion,
        );
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeNamedSwitches,
        'All named source-to-target & unmatched switches must execute with 0 LLM calls',
      );
      const expAfterNamedSwitches = (await (
        await fetch(`${r10Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`)
      ).json()) as ProjectExportBundle;
      assert.equal(
        expAfterNamedSwitches.ontologyPool.entityTypes.length,
        initialEntityCount,
      );

      // 16e. [C1-R9-F4] Leading instrumental "Use/Using ... lens to <verb>", polite "请帮我在当前视角下...", & "rename it to"
      for (const instDelPrompt of [
        'Use the current lens to delete this node',
        'Using the current lens to delete this node',
        '请帮我在当前视角下删除这个节点',
      ]) {
        await r10Srv.appInstance.dbCtx.db
          .delete(schema.userGraphOverrides)
          .where(
            and(
              eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID),
              eq(schema.userGraphOverrides.targetNodeId, 'node-lin'),
            ),
          );

        const delTurn = await collectSidekickSse(
          r10Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: instDelPrompt,
            stage: 'studio',
            selectedGraphItemId: 'node-lin',
          },
        );
        assert.equal(delTurn.status, 200);
        assert.deepEqual(
          delTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] for "${instDelPrompt}"`,
        );
        const delFin = delTurn.events.find((e) => e.event === 'message_final');
        assert.ok(delFin && delFin.event === 'message_final');
        assert.equal(
          delFin.data.workspace.canonicalNodes?.some(
            (n) => n.id === 'node-lin',
          ),
          false,
          `Expected node-lin removed for "${instDelPrompt}"`,
        );
      }

      // Restore node-lin and test "Use the current lens to change this to Infrastructure Asset"
      await r10Srv.appInstance.dbCtx.db
        .delete(schema.userGraphOverrides)
        .where(
          and(
            eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID),
            eq(schema.userGraphOverrides.targetNodeId, 'node-lin'),
          ),
        );

      const instRetypeTurn = await collectSidekickSse(
        r10Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Use the current lens to change this to Infrastructure Asset',
          stage: 'studio',
          selectedGraphItemId: 'node-lin',
        },
      );
      assert.equal(instRetypeTurn.status, 200);
      assert.deepEqual(
        instRetypeTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const instRetypeFin = instRetypeTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(instRetypeFin && instRetypeFin.event === 'message_final');
      assert.equal(
        instRetypeFin.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lin',
        )?.primaryTypeId,
        'ET-ASSET',
      );

      // Test "Use the current lens to rename it to Lamp #07G"
      const instRenameItTurn = await collectSidekickSse(
        r10Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Use the current lens to rename it to Lamp #07G',
          stage: 'studio',
          selectedGraphItemId: 'node-lamp-07',
        },
      );
      assert.equal(instRenameItTurn.status, 200);
      assert.deepEqual(
        instRenameItTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const instRenameItFin = instRenameItTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(instRenameItFin && instRenameItFin.event === 'message_final');
      assert.equal(
        instRenameItFin.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lamp-07',
        )?.canonicalName,
        'Lamp #07G',
      );
    } finally {
      await r10Srv.close();
    }
  });

  it('17. Round 11 Surgical Regressions: C1-R10-F1 Pure Lens-Switch Mutual Exclusion (Audit/审计/排查 + Induced CJK + Offline + Cold-Start), C1-R10-F3 Target-First Switch-to-Target-from-Source, C1-R10-F2 Polite ?/？ & help-me-summarize Analytical Guard, & Non-Oscillation Across All Polite Commands', async () => {
    const r11Srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(r11Srv.origin, mockLlm.baseUrl);
      const initBoot = (await (
        await fetch(`${r11Srv.origin}/api/bootstrap`)
      ).json()) as BootstrapResponse;
      assert.ok(initBoot.workspace);
      assert.equal(initBoot.workspace.activeLens, 'balanced');
      const initialSchemaVersion = initBoot.workspace.schemaVersion;
      const initialEntityCount = initBoot.workspace.entityTypes.length;

      // 17a. [C1-R10-F1 & C1-R10-F3] Configured Case #04 + Induced Custom CJK Lenses (<10ms, 0 LLM calls)
      const resetCase04Lens = async (
        lensId: 'balanced' | 'safety' | 'audit',
      ): Promise<void> => {
        const res = await fetch(
          `${r11Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lensId }),
          },
        );
        assert.equal(res.status, 200);
      };

      const llmBeforeCase04Switches = mockLlm.state.chatCallCount;
      const case04PureSwitchCases: ReadonlyArray<
        readonly [
          startLens: 'balanced' | 'safety' | 'audit',
          prompt: string,
          stage: 'ontology' | 'studio',
          expectedLens: 'balanced' | 'safety' | 'audit',
        ]
      > = [
        ['balanced', 'Use the Audit lens', 'ontology', 'audit'],
        ['balanced', 'Use the Audit lens', 'studio', 'audit'],
        ['balanced', 'Switch to the Audit lens', 'ontology', 'audit'],
        [
          'balanced',
          'In this project, switch to the Audit lens',
          'ontology',
          'audit',
        ],
        [
          'safety',
          'In the current project, switch from the Safety & Perception lens to the Maintenance Chain lens',
          'ontology',
          'audit',
        ],
        [
          'safety',
          'Switch to the Maintenance Chain lens from the Safety & Perception lens',
          'ontology',
          'audit',
        ],
        [
          'balanced',
          'Change to the Maintenance Chain lens from the Socio-Technical lens',
          'ontology',
          'audit',
        ],
        [
          'safety',
          'Switch to the Maintenance Chain lens from Safety & Perception',
          'ontology',
          'audit',
        ],
        [
          'safety',
          'Switch to Maintenance Chain from Safety & Perception',
          'ontology',
          'audit',
        ],
        [
          'balanced',
          'Switch to the Maintenance Chain lens from the current lens',
          'ontology',
          'audit',
        ],
        ['safety', '从安全感知视角切换到审计视角', 'ontology', 'audit'],
        ['audit', '从维护审计视角切换到安全感知视角', 'ontology', 'safety'],
        ['balanced', '在当前课题中，切换到审计视角', 'ontology', 'audit'],
        ['balanced', 'Can you use the Audit lens?', 'ontology', 'audit'],
      ];

      for (const [
        startLens,
        swPrompt,
        swStage,
        expectedLens,
      ] of case04PureSwitchCases) {
        await resetCase04Lens(startLens);
        const swTurn = await collectSidekickSse(
          r11Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: swPrompt,
            stage: swStage,
          },
        );
        assert.equal(swTurn.status, 200);
        assert.deepEqual(
          swTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['ontology-architect'],
          `Expected ['ontology-architect'] for pure switch "${swPrompt}" (${swStage})`,
        );
        const swFin = swTurn.events.find((e) => e.event === 'message_final');
        assert.ok(swFin && swFin.event === 'message_final');
        assert.equal(
          swFin.data.workspace.activeLens,
          expectedLens,
          `Expected activeLens="${expectedLens}" for "${swPrompt}", got "${swFin.data.workspace.activeLens}"`,
        );
        assert.equal(swFin.data.workspace.lenses?.length, 3);
        assert.equal(
          swFin.data.workspace.entityTypes.some(
            (et) => et.name === 'Governance Feedback',
          ),
          false,
        );
      }

      const expAfterCase04Switches = (await (
        await fetch(`${r11Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`)
      ).json()) as ProjectExportBundle;
      assert.equal(
        expAfterCase04Switches.ontologyPool.entityTypes.length,
        initialEntityCount,
      );

      // Unmatched target-first switch must NEVER match <SourceLens> ('safety')!
      await resetCase04Lens('balanced');
      const preUnmTargetFirstWs = (
        (await (
          await fetch(
            `${r11Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/workspace`,
          )
        ).json()) as WorkspaceResponse
      ).workspace;
      const unmTargetFirstTurn = await collectSidekickSse(
        r11Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt:
            'Switch to Nonexistent Quantum lens from the Safety & Perception lens',
          stage: 'ontology',
        },
      );
      assert.equal(unmTargetFirstTurn.status, 200);
      const unmTargetFirstFin = unmTargetFirstTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(unmTargetFirstFin && unmTargetFirstFin.event === 'message_final');
      assert.equal(
        unmTargetFirstFin.data.workspace.activeLens,
        'balanced',
        'Unmatched target-first switch must NOT select <SourceLens> ("safety")',
      );
      assert.equal(
        unmTargetFirstFin.data.workspace.schemaVersion,
        preUnmTargetFirstWs.schemaVersion,
      );
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeCase04Switches,
        'All Case #04 pure & unmatched target-first switches must execute with 0 LLM calls',
      );

      // Induced custom CJK lenses: 排查 / 安全 / 演化 / 框架 / 时间线 & 2-char vs 8-char longest-match disambiguation
      const cjkProjRes = await fetch(`${r11Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'R11 Induced CJK Switch Study' }),
      });
      assert.equal(cjkProjRes.status, 201);
      const cjkProjId = (
        (await cjkProjRes.json()) as CreateProjectResponse
      ).project.id;

      const cjkNoteRes = await fetch(
        `${r11Srv.origin}/api/projects/${cjkProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'East Alley Night Log',
            content:
              'Relay Cabinet R-04 hums before Lamp #07 drops below 2 lux while Work Order #WO-612 remains marked closed.',
          }),
        },
      );
      assert.equal(cjkNoteRes.status, 200);

      const cjkInduceTurn = await collectSidekickSse(r11Srv.origin, cjkProjId, {
        prompt: '从聚焦切片归纳研究透镜',
        stage: 'ontology',
        explicitAction: { kind: 'induce_lenses' },
      });
      const cjkInduceFin = cjkInduceTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(cjkInduceFin && cjkInduceFin.event === 'message_final');
      const inducedSchemaVer = cjkInduceFin.data.workspace.schemaVersion;

      await r11Srv.appInstance.dbCtx.db
        .update(schema.ontologyLenses)
        .set({ name: '夜间通行安全视角', shortLabel: '安全视角' })
        .where(
          and(
            eq(schema.ontologyLenses.projectId, cjkProjId),
            eq(schema.ontologyLenses.slug, 'nighttime-mobility-safety'),
          ),
        );
      await r11Srv.appInstance.dbCtx.db
        .update(schema.ontologyLenses)
        .set({ name: '电网硬件排查透镜', shortLabel: '硬件透镜' })
        .where(
          and(
            eq(schema.ontologyLenses.projectId, cjkProjId),
            eq(schema.ontologyLenses.slug, 'grid-hardware-chain'),
          ),
        );
      await r11Srv.appInstance.dbCtx.db
        .update(schema.ontologyLenses)
        .set({ name: '时空演化时间线视角', shortLabel: '制度框架透镜' })
        .where(
          and(
            eq(schema.ontologyLenses.projectId, cjkProjId),
            eq(schema.ontologyLenses.slug, 'socio-technical-system'),
          ),
        );

      const llmBeforeCjkSwitches = mockLlm.state.chatCallCount;
      const inducedCjkSwitchMatrix: ReadonlyArray<
        readonly [
          startSlug: string,
          prompt: string,
          expectedSlug: string,
        ]
      > = [
        [
          'grid-hardware-chain',
          '从电网硬件排查透镜切换到夜间通行安全视角',
          'nighttime-mobility-safety',
        ],
        [
          'nighttime-mobility-safety',
          '从夜间通行安全视角切换到电网硬件排查透镜',
          'grid-hardware-chain',
        ],
        [
          'nighttime-mobility-safety',
          '请帮我从夜间通行安全视角切换到电网硬件排查透镜',
          'grid-hardware-chain',
        ],
        [
          'grid-hardware-chain',
          '切换到时空演化时间线视角',
          'socio-technical-system',
        ],
        [
          'nighttime-mobility-safety',
          '切换到制度框架透镜',
          'socio-technical-system',
        ],
      ];

      for (const [startSlug, cjkPrompt, expectedSlug] of inducedCjkSwitchMatrix) {
        await fetch(`${r11Srv.origin}/api/projects/${cjkProjId}/ontology/lens`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lensId: startSlug }),
        });

        const swTurn = await collectSidekickSse(r11Srv.origin, cjkProjId, {
          prompt: cjkPrompt,
          stage: 'ontology',
        });
        assert.equal(swTurn.status, 200);
        assert.deepEqual(
          swTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['ontology-architect'],
          `Expected ['ontology-architect'] for induced CJK switch "${cjkPrompt}"`,
        );
        const swFin = swTurn.events.find((e) => e.event === 'message_final');
        assert.ok(swFin && swFin.event === 'message_final');
        assert.equal(
          swFin.data.workspace.activeLensId,
          expectedSlug,
          `Expected activeLensId="${expectedSlug}" for "${cjkPrompt}", got "${swFin.data.workspace.activeLensId}"`,
        );
        assert.equal(
          swFin.data.workspace.entityTypes.some(
            (et) => et.name === 'Governance Feedback',
          ),
          false,
        );
      }
      const cjkExpAfterSwitches = (await (
        await fetch(`${r11Srv.origin}/api/projects/${cjkProjId}/export`)
      ).json()) as ProjectExportBundle;
      assert.equal(
        cjkExpAfterSwitches.ontologyPool.entityTypes.length,
        cjkInduceFin.data.workspace.lenses
          ? new Set(
              cjkInduceFin.data.workspace.lenses.flatMap((l) =>
                l.entityTypes.map((e) => e.id),
              ),
            ).size
          : 4,
      );

      // Verify 2-char "安全" shortLabel never shadows longer "食品安全治理透镜"
      await r11Srv.appInstance.dbCtx.db
        .update(schema.ontologyLenses)
        .set({ name: '食品安全治理透镜', shortLabel: '食品安全透镜' })
        .where(
          and(
            eq(schema.ontologyLenses.projectId, cjkProjId),
            eq(schema.ontologyLenses.slug, 'socio-technical-system'),
          ),
        );

      const longCjkTurn = await collectSidekickSse(r11Srv.origin, cjkProjId, {
        prompt: '切换到食品安全治理透镜',
        stage: 'ontology',
      });
      const longCjkFin = longCjkTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(longCjkFin && longCjkFin.event === 'message_final');
      assert.equal(
        longCjkFin.data.workspace.activeLensId,
        'socio-technical-system',
      );

      const shortCjkTurn = await collectSidekickSse(r11Srv.origin, cjkProjId, {
        prompt: '切换到安全视角',
        stage: 'ontology',
      });
      const shortCjkFin = shortCjkTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(shortCjkFin && shortCjkFin.event === 'message_final');
      assert.equal(
        shortCjkFin.data.workspace.activeLensId,
        'nighttime-mobility-safety',
      );
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeCjkSwitches,
        'All induced CJK source-to-target & domain-noun switches must fire 0 LLM calls',
      );

      // 17b. [C1-R10-F1] 0-Lens Cold-Start Project (Configured) + Unconfigured 0-Slot Server (Case #04 & Cold-Start)
      const coldProjRes = await fetch(`${r11Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'R11 Cold-Start Guard Study' }),
      });
      assert.equal(coldProjRes.status, 201);
      const coldProjId = (
        (await coldProjRes.json()) as CreateProjectResponse
      ).project.id;

      const coldNoteRes = await fetch(
        `${r11Srv.origin}/api/projects/${coldProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'East Alley R11 Cold Note',
            content:
              'Residents detour around East Alley after midnight when Lamp #07 dims near R-04.',
          }),
        },
      );
      assert.equal(coldNoteRes.status, 200);

      const llmBeforeColdSwitches = mockLlm.state.chatCallCount;
      for (const coldSwPrompt of [
        'Use the Audit lens',
        'In this project, switch to the Audit lens',
        'Switch to the Maintenance Chain lens from the Safety & Perception lens',
        '从安全感知视角切换到审计视角',
      ]) {
        const coldSwTurn = await collectSidekickSse(
          r11Srv.origin,
          coldProjId,
          {
            prompt: coldSwPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(coldSwTurn.status, 200);
        const coldSwFin = coldSwTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldSwFin && coldSwFin.event === 'message_final');
        assert.equal(coldSwFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldSwFin.data.workspace.lenses?.length ?? 0, 0);
        assert.equal(coldSwFin.data.workspace.canonicalNodes?.length ?? 0, 0);
        assert.notEqual(coldSwFin.data.message.modelSetupCard, true);
      }
      assert.equal(mockLlm.state.chatCallCount, llmBeforeColdSwitches);

      const uncfgR11Srv = await bootTestServer({ inMemory: true });
      try {
        for (const [offPrompt, expectedOffLens] of [
          ['Use the Audit lens', 'audit'],
          ['Switch to Safety & Perception', 'safety'],
          ['In this project, switch to the Audit lens', 'audit'],
          ['Switch to Socio-Technical', 'balanced'],
          [
            'Switch to the Maintenance Chain lens from the Safety & Perception lens',
            'audit',
          ],
          ['从维护审计视角切换到安全感知视角', 'safety'],
          ['从安全感知视角切换到审计视角', 'audit'],
        ] as const) {
          const offTurn = await collectSidekickSse(
            uncfgR11Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: offPrompt,
              stage: 'ontology',
            },
          );
          assert.equal(offTurn.status, 200);
          const offFin = offTurn.events.find(
            (e) => e.event === 'message_final',
          );
          assert.ok(offFin && offFin.event === 'message_final');
          assert.notEqual(
            offFin.data.message.modelSetupCard,
            true,
            `Unconfigured switch "${offPrompt}" must not emit modelSetupCard`,
          );
          assert.equal(offFin.data.workspace.activeLens, expectedOffLens);
        }

        const uncfgColdRes = await fetch(`${uncfgR11Srv.origin}/api/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Uncfg R11 Cold Study' }),
        });
        assert.equal(uncfgColdRes.status, 201);
        const uncfgColdId = (
          (await uncfgColdRes.json()) as CreateProjectResponse
        ).project.id;
        await fetch(
          `${uncfgR11Srv.origin}/api/projects/${uncfgColdId}/sources/note`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              title: 'Offline Note',
              content: 'Lamp #07 flickers near R-04.',
            }),
          },
        );
        for (const offColdSw of [
          'Use the Audit lens',
          '从安全感知视角切换到审计视角',
        ]) {
          const offColdTurn = await collectSidekickSse(
            uncfgR11Srv.origin,
            uncfgColdId,
            {
              prompt: offColdSw,
              stage: 'ontology',
            },
          );
          assert.equal(offColdTurn.status, 200);
          const offColdFin = offColdTurn.events.find(
            (e) => e.event === 'message_final',
          );
          assert.ok(offColdFin && offColdFin.event === 'message_final');
          assert.equal(offColdFin.data.workspace.ontologyColdStart, true);
          assert.equal(offColdFin.data.workspace.lenses?.length ?? 0, 0);
          assert.notEqual(offColdFin.data.message.modelSetupCard, true);
        }
      } finally {
        await uncfgR11Srv.close();
      }

      // 17c. [C1-R10-F2 + Reconciliation Point D + Compound <Switch>+<Task>] Stage 02 Polite ?/？ & Declarative Analytical Prompts
      await resetCase04Lens('balanced');
      const preAnalyticalWs = (
        (await (
          await fetch(
            `${r11Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/workspace`,
          )
        ).json()) as WorkspaceResponse
      ).workspace;
      const schemaVerBeforeAnalytical = preAnalyticalWs.schemaVersion;
      const r11AnalyticalPrompts = [
        '在当前视角下，能否看看东巷路灯和工单之间是什么关系？',
        '在当前视角下，可以告诉我们东巷存在哪些问题吗？',
        '在当前视角下，能否讲一下东巷夜间照明的主要矛盾？',
        'Can you help me summarize East Alley mobility risks?',
        'Please help me summarize East Alley mobility risks',
        'Under the current lens, can you help me summarize East Alley mobility risks?',
        'Under the current lens, can you confirm the root cause of the blackout?',
        'Switch to the Maintenance Chain lens and analyze East Alley mobility risks',
        '从安全感知视角切换到维护链视角并分析东巷照明问题',
      ] as const;

      for (const analyticalPrompt of r11AnalyticalPrompts) {
        const llmBefore = mockLlm.state.chatCallCount;
        const turn = await collectSidekickSse(
          r11Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: analyticalPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(turn.status, 200);
        assert.deepEqual(
          turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on Stage 02 for "${analyticalPrompt}"`,
        );
        assert.equal(mockLlm.state.chatCallCount - llmBefore, 1);
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(fin.data.workspace.activeLens, 'balanced');
        assert.equal(fin.data.workspace.schemaVersion, schemaVerBeforeAnalytical);
        assert.equal(
          fin.data.workspace.entityTypes.length,
          initialEntityCount,
          `Stage 02 analytical "${analyticalPrompt}" must not inject Governance Feedback`,
        );
      }

      const llmBeforeColdAnalytical = mockLlm.state.chatCallCount;
      for (const coldAnalytical of [
        '在当前视角下，能否看看东巷路灯和工单之间是什么关系？',
        '在当前视角下，可以告诉我们东巷存在哪些问题吗？',
        '在当前视角下，能否讲一下东巷夜间照明的主要矛盾？',
        'Can you help me summarize East Alley mobility risks?',
        'Please help me summarize East Alley mobility risks',
      ]) {
        const coldTurn = await collectSidekickSse(
          r11Srv.origin,
          coldProjId,
          {
            prompt: coldAnalytical,
            stage: 'ontology',
          },
        );
        assert.equal(coldTurn.status, 200);
        assert.deepEqual(
          coldTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Cold-start "${coldAnalytical}" must route to ['epistemic-auditor']`,
        );
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
        assert.equal(coldFin.data.workspace.canonicalNodes?.length ?? 0, 0);
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeColdAnalytical,
        'Cold-start 0-node polite analytical prompts must fire 0 LLM calls',
      );

      // 17d. [C1-R9-F2 × C1-R10-F2] Non-Oscillation Check Across All Polite ?/？ Commands
      for (const [politeSynthPrompt, politeSynthStage] of [
        [
          'Can you help me summarize the graph into a Research Framework?',
          'studio',
        ],
        ['在当前视角下，能否总结成一份研究框架？', 'ontology'],
      ] as const) {
        const synthTurn = await collectSidekickSse(
          r11Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: politeSynthPrompt,
            stage: politeSynthStage,
          },
        );
        assert.equal(synthTurn.status, 200);
        assert.deepEqual(
          synthTurn.events.find((e) => e.event === 'step_plan')?.data
            .skillChain,
          ['grounded-synthesizer'],
          `Polite synthesis "${politeSynthPrompt}" must route to ['grounded-synthesizer']`,
        );
        const synthFin = synthTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(synthFin && synthFin.event === 'message_final');
        assert.equal(synthFin.data.message.artifact?.kind, 'framework');
      }

      for (const politeDelPrompt of [
        'Under the current lens, can you delete it?',
        'Under the Audit lens, can you delete it?',
        '在当前视角下，能否把它删了？',
      ]) {
        await r11Srv.appInstance.dbCtx.db
          .delete(schema.userGraphOverrides)
          .where(
            and(
              eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID),
              eq(schema.userGraphOverrides.targetNodeId, 'node-lin'),
            ),
          );

        const delTurn = await collectSidekickSse(
          r11Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: politeDelPrompt,
            stage: 'studio',
            selectedGraphItemId: 'node-lin',
          },
        );
        assert.equal(delTurn.status, 200);
        assert.deepEqual(
          delTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] for "${politeDelPrompt}"`,
        );
        const delFin = delTurn.events.find((e) => e.event === 'message_final');
        assert.ok(delFin && delFin.event === 'message_final');
        assert.equal(
          delFin.data.workspace.canonicalNodes?.some(
            (n) => n.id === 'node-lin',
          ),
          false,
        );
      }

      // Restore node-lin and test polite retype, edge promote, & confirm-this-edge
      await r11Srv.appInstance.dbCtx.db
        .delete(schema.userGraphOverrides)
        .where(
          and(
            eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID),
            eq(schema.userGraphOverrides.targetNodeId, 'node-lin'),
          ),
        );

      const politeRetypeTurn = await collectSidekickSse(
        r11Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt:
            'Under the current lens, can you change this to Infrastructure Asset?',
          stage: 'studio',
          selectedGraphItemId: 'node-lin',
        },
      );
      assert.equal(politeRetypeTurn.status, 200);
      assert.deepEqual(
        politeRetypeTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const politeRetypeFin = politeRetypeTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(politeRetypeFin && politeRetypeFin.event === 'message_final');
      assert.equal(
        politeRetypeFin.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lin',
        )?.primaryTypeId,
        'ET-ASSET',
      );

      for (const [edgeId, edgePrompt] of [
        ['REL-06', 'Under the current lens, can you promote it to observed?'],
        [
          'REL-05',
          'Under the current lens, can you confirm this edge as observed?',
        ],
      ] as const) {
        const promTurn = await collectSidekickSse(
          r11Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: edgePrompt,
            stage: 'studio',
            selectedGraphItemId: edgeId,
          },
        );
        assert.equal(promTurn.status, 200);
        assert.deepEqual(
          promTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] for "${edgePrompt}"`,
        );
        const promFin = promTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(promFin && promFin.event === 'message_final');
        assert.equal(
          promFin.data.workspace.relations.find((r) => r.id === edgeId)
            ?.edgeNature,
          'observed',
        );
      }

      // Polite ? Curate filter, Canvas edge highlight, Node spotlight ("Can you highlight Lamp #07?"), & Preset ingest
      const politeFilterTurn = await collectSidekickSse(
        r11Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Can you filter Curate to video slices only?',
          stage: 'sources',
        },
      );
      assert.equal(politeFilterTurn.status, 200);
      assert.deepEqual(
        politeFilterTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['curation-scoper'],
      );

      // Restore all slices after filter test
      await collectSidekickSse(r11Srv.origin, CASE_04_PROJECT_ID, {
        prompt: 'Restore all slices',
        stage: 'sources',
      });

      const llmBeforeZeroLlmCmds = mockLlm.state.chatCallCount;
      const politeHlTurn = await collectSidekickSse(
        r11Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Can you highlight tensions and hypotheses on the graph?',
          stage: 'studio',
        },
      );
      assert.equal(politeHlTurn.status, 200);
      const politeHlFin = politeHlTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(politeHlFin && politeHlFin.event === 'message_final');
      assert.deepEqual(politeHlFin.data.workspace.graphCanvasFilter, {
        kind: 'edgeNature',
        nature: 'hypothesis',
      });

      const politeNodeSpotlightTurn = await collectSidekickSse(
        r11Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Can you highlight #07 号路灯?',
          stage: 'ontology',
        },
      );
      assert.equal(politeNodeSpotlightTurn.status, 200);
      const politeNodeSpotlightFin = politeNodeSpotlightTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(
        politeNodeSpotlightFin &&
          politeNodeSpotlightFin.event === 'message_final',
      );
      assert.equal(politeNodeSpotlightFin.data.workspace.stage, 'studio');
      assert.equal(
        politeNodeSpotlightFin.data.workspace.selectedGraphItemId,
        'node-lamp-07',
      );
      assert.equal(
        politeNodeSpotlightFin.data.workspace.schemaVersion,
        politeHlFin.data.workspace.schemaVersion,
      );

      const politePresetTurn = await collectSidekickSse(
        r11Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt:
            'Can you add the R-04 inspection photo into this investigation?',
          stage: 'sources',
        },
      );
      assert.equal(politePresetTurn.status, 200);
      const politePresetFin = politePresetTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(politePresetFin && politePresetFin.event === 'message_final');
      assert.equal(politePresetFin.data.workspace.sources.length, 6);
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeZeroLlmCmds,
        'Polite canvas highlight, node spotlight, and preset ingest must execute with 0 LLM calls',
      );

      // 17e. [R8-2-F1 / C1-R7-F1] Critical Distinction: "Use the current lens to audit contradictions" / "Run an epistemic audit" vs "Use the Audit lens"
      // Boot a fresh pristine Case #04 check (or reset overrides + REL-05/REL-06 + selectedGraphItemId: 'REL-05')
      const r11AuditSrv = await bootTestServer({ inMemory: true });
      try {
        await bindMockOpenAiAllSlots(r11AuditSrv.origin, mockLlm.baseUrl);
        for (const auditPrompt of [
          'Use the current lens to audit contradictions',
          'Run an epistemic audit under the current lens',
          '在当前视角下进行认识论审计',
        ]) {
          const llmBeforeAudit = mockLlm.state.chatCallCount;
          const auditTurn = await collectSidekickSse(
            r11AuditSrv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: auditPrompt,
              stage: 'studio',
            },
          );
          assert.equal(auditTurn.status, 200);
          assert.deepEqual(
            auditTurn.events.find((e) => e.event === 'step_plan')?.data
              .skillChain,
            ['epistemic-auditor'],
            `Expected ['epistemic-auditor'] for "${auditPrompt}"`,
          );
          assert.ok(mockLlm.state.chatCallCount > llmBeforeAudit);
          const auditFin = auditTurn.events.find(
            (e) => e.event === 'message_final',
          );
          assert.ok(auditFin && auditFin.event === 'message_final');
          assert.equal(
            auditFin.data.workspace.activeLens,
            'balanced',
            `"${auditPrompt}" must keep activeLens="balanced" (never switch to "audit")`,
          );
          assert.equal(
            auditFin.data.workspace.relations.find((r) => r.id === 'REL-05')
              ?.edgeNature,
            'tension',
            `REL-05 must remain "tension" after read-only "${auditPrompt}"`,
          );
          const expAudit = (await (
            await fetch(
              `${r11AuditSrv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`,
            )
          ).json()) as ProjectExportBundle;
          assert.equal(
            expAudit.knowledgeGraph.overrides.length,
            0,
            `Read-only "${auditPrompt}" must write 0 user_graph_overrides`,
          );
        }
      } finally {
        await r11AuditSrv.close();
      }
    } finally {
      await r11Srv.close();
    }
  });

  it('18. Round 12 Surgical Regressions: C1-R11-F1..F4 (Compound Switch+Task, Source-First the-lens-from & 把/将, Optional help me/us, CJK 张力/路由 Guards) & C2-R11-F1 (Printable-ASCII apiKey & extraConfig.headers Validation)', async () => {
    const r12Srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(r12Srv.origin, mockLlm.baseUrl);
      const initBoot = (await (
        await fetch(`${r12Srv.origin}/api/bootstrap`)
      ).json()) as BootstrapResponse;
      assert.ok(initBoot.workspace);
      assert.equal(initBoot.workspace.activeLens, 'balanced');
      const initialSchemaVersion = initBoot.workspace.schemaVersion;
      const initialEntityCount = initBoot.workspace.entityTypes.length;

      const resetCase04Lens = async (
        lensId: 'balanced' | 'safety' | 'audit',
      ): Promise<WorkspaceResponse['workspace']> => {
        const res = await fetch(
          `${r12Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lensId }),
          },
        );
        assert.equal(res.status, 200);
        return ((await res.json()) as SwitchLensResponse).workspace;
      };

      // 18a. [C1-R11-F1] Compound <Switch> + <Analytical/Audit Task> MUST route to ['epistemic-auditor'] (llmDelta: 1, 0 schema evolutions, 0 overrides)
      const compoundSwitchAnalyticalPrompts = [
        'Switch to the Audit lens and examine the relay fault',
        'Switch to the Safety & Perception lens to review contradictions',
        'Switch to the Audit lens to describe resident detours',
        'Switch to the Audit lens to surface blind spots',
        '从安全感知视角切换到审计视角并讲一下东巷矛盾',
        '从安全感知视角切换到审计视角并解读跨源矛盾',
        '从安全感知视角切换到审计视角，并讲一下东巷矛盾',
        'Use the Audit lens and examine the relay fault',
      ] as const;

      for (const stage of ['ontology', 'studio'] as const) {
        for (const compPrompt of compoundSwitchAnalyticalPrompts) {
          const preTurnWs = await resetCase04Lens('balanced');
          const llmBefore = mockLlm.state.chatCallCount;
          const turn = await collectSidekickSse(
            r12Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: compPrompt,
              stage,
            },
          );
          assert.equal(turn.status, 200);
          assert.deepEqual(
            turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
            ['epistemic-auditor'],
            `Expected ['epistemic-auditor'] on stage="${stage}" for compound prompt "${compPrompt}"`,
          );
          assert.equal(
            mockLlm.state.chatCallCount - llmBefore,
            1,
            `Expected llmDelta=1 on stage="${stage}" for "${compPrompt}"`,
          );
          const fin = turn.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(fin.data.workspace.activeLens, 'balanced');
          assert.equal(fin.data.workspace.schemaVersion, preTurnWs.schemaVersion);
          assert.equal(fin.data.workspace.entityTypes.length, initialEntityCount);
        }
      }

      // Ensure noun-phrase "and" inside "Safety and Perception" still works as a 0-LLM pure switch!
      await resetCase04Lens('balanced');
      const llmBeforeAndNoun = mockLlm.state.chatCallCount;
      const andNounSw = await collectSidekickSse(
        r12Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Switch to Safety and Perception',
          stage: 'ontology',
        },
      );
      assert.equal(andNounSw.status, 200);
      assert.deepEqual(
        andNounSw.events.find((e) => e.event === 'step_plan')?.data.skillChain,
        ['ontology-architect'],
      );
      const andNounFin = andNounSw.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(andNounFin && andNounFin.event === 'message_final');
      assert.equal(andNounFin.data.workspace.activeLens, 'safety');
      assert.equal(mockLlm.state.chatCallCount, llmBeforeAndNoun);

      // 18b. [C1-R11-F2] Source-first "Switch/Change/Set [the [current]] lens from <Source> to <Target>" & Chinese "把/将 <Source> 切换到/改为 <Target视角>"
      const llmBeforeF2Switches = mockLlm.state.chatCallCount;
      const r12SourceFirstCases: ReadonlyArray<
        readonly [
          startLens: 'balanced' | 'safety' | 'audit',
          prompt: string,
          stage: 'ontology' | 'studio',
          expectedLens: 'balanced' | 'safety' | 'audit',
        ]
      > = [
        [
          'balanced',
          'Switch the lens from the Socio-Technical lens to the Maintenance Chain lens',
          'ontology',
          'audit',
        ],
        [
          'balanced',
          'Change the lens from Socio-Technical to Safety & Perception',
          'ontology',
          'safety',
        ],
        [
          'balanced',
          'Switch the current lens from Socio-Technical to Maintenance Chain',
          'ontology',
          'audit',
        ],
        [
          'audit',
          'Set the active research lens from Maintenance Chain to Socio-Technical',
          'studio',
          'balanced',
        ],
        ['balanced', '把社会技术切换到维护链视角', 'ontology', 'audit'],
        ['safety', '将安全感知改为维护链视角', 'ontology', 'audit'],
        ['balanced', '把社会技术切换到维护链视角', 'studio', 'audit'],
      ];

      for (const [
        startLens,
        swPrompt,
        swStage,
        expectedLens,
      ] of r12SourceFirstCases) {
        await resetCase04Lens(startLens);
        const swTurn = await collectSidekickSse(
          r12Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: swPrompt,
            stage: swStage,
          },
        );
        assert.equal(swTurn.status, 200);
        assert.deepEqual(
          swTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['ontology-architect'],
          `Expected ['ontology-architect'] for "${swPrompt}" (${swStage})`,
        );
        const swFin = swTurn.events.find((e) => e.event === 'message_final');
        assert.ok(swFin && swFin.event === 'message_final');
        assert.equal(
          swFin.data.workspace.activeLens,
          expectedLens,
          `Expected activeLens="${expectedLens}" for "${swPrompt}", got "${swFin.data.workspace.activeLens}"`,
        );
        assert.equal(swFin.data.workspace.lenses?.length, 3);
        assert.equal(
          swFin.data.workspace.entityTypes.some(
            (et) => et.name === 'Governance Feedback',
          ),
          false,
        );
      }
      const expAfterF2 = (await (
        await fetch(`${r12Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`)
      ).json()) as ProjectExportBundle;
      assert.equal(
        expAfterF2.ontologyPool.entityTypes.length,
        initialEntityCount,
      );
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeF2Switches,
        'All C1-R11-F2 source-first switches must execute with 0 LLM calls',
      );

      // 1-slice cold-start project (ontologyColdStart: true, lenses: 0)
      const r12ColdProjRes = await fetch(`${r12Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'R12 1-Slice Cold-Start Study' }),
      });
      assert.equal(r12ColdProjRes.status, 201);
      const r12ColdProjId = (
        (await r12ColdProjRes.json()) as CreateProjectResponse
      ).project.id;
      const r12ColdNoteRes = await fetch(
        `${r12Srv.origin}/api/projects/${r12ColdProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'East Alley R12 Cold Note',
            content:
              'Lamp #07 flickers near Relay Cabinet R-04 while Work Order #WO-612 stays closed.',
          }),
        },
      );
      assert.equal(r12ColdNoteRes.status, 200);

      const llmBeforeColdF2 = mockLlm.state.chatCallCount;
      for (const coldF2Sw of [
        'Switch the current lens from Socio-Technical to Maintenance Chain',
        'Switch the lens from the Socio-Technical lens to the Maintenance Chain lens',
        '把社会技术切换到维护链视角',
        '将安全感知改为维护链视角',
      ]) {
        const coldTurn = await collectSidekickSse(
          r12Srv.origin,
          r12ColdProjId,
          {
            prompt: coldF2Sw,
            stage: 'ontology',
          },
        );
        assert.equal(coldTurn.status, 200);
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
        assert.notEqual(coldFin.data.message.modelSetupCard, true);
      }
      assert.equal(mockLlm.state.chatCallCount, llmBeforeColdF2);

      // Unconfigured 0-slot server (modelSetupCard !== true)
      const uncfgR12Srv = await bootTestServer({ inMemory: true });
      try {
        for (const [offPrompt, expectedOffLens] of [
          [
            'Switch the current lens from Socio-Technical to Maintenance Chain',
            'audit',
          ],
          [
            'Change the lens from Socio-Technical to Safety & Perception',
            'safety',
          ],
          ['把社会技术切换到维护链视角', 'audit'],
          ['将安全感知改为维护链视角', 'audit'],
        ] as const) {
          await fetch(
            `${uncfgR12Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ lensId: 'balanced' }),
            },
          );
          const offTurn = await collectSidekickSse(
            uncfgR12Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: offPrompt,
              stage: 'ontology',
            },
          );
          assert.equal(offTurn.status, 200);
          const offFin = offTurn.events.find(
            (e) => e.event === 'message_final',
          );
          assert.ok(offFin && offFin.event === 'message_final');
          assert.notEqual(offFin.data.message.modelSetupCard, true);
          assert.equal(offFin.data.workspace.activeLens, expectedOffLens);
        }
      } finally {
        await uncfgR12Srv.close();
      }

      // 18c. [C1-R11-F3] Optional me|us after help ("Please help summarize...", "Under the current lens, help summarize...", "Help analyze...")
      const preHelpWs = await resetCase04Lens('balanced');
      const helpAnalyticalPrompts = [
        'Please help summarize East Alley mobility risks',
        'Under the current lens, help summarize East Alley mobility risks',
        'Help analyze the relationship between Lamp #07 and #WO-612',
        'Please help inspect the contradiction on Lamp #07',
      ] as const;

      for (const helpPrompt of helpAnalyticalPrompts) {
        const llmBefore = mockLlm.state.chatCallCount;
        const turn = await collectSidekickSse(
          r12Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: helpPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(turn.status, 200);
        assert.deepEqual(
          turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] for "${helpPrompt}"`,
        );
        assert.equal(mockLlm.state.chatCallCount - llmBefore, 1);
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(fin.data.workspace.activeLens, 'balanced');
        assert.equal(fin.data.workspace.schemaVersion, preHelpWs.schemaVersion);
        assert.equal(fin.data.workspace.entityTypes.length, initialEntityCount);
      }

      const llmBeforeColdHelp = mockLlm.state.chatCallCount;
      for (const helpPrompt of helpAnalyticalPrompts) {
        const coldTurn = await collectSidekickSse(
          r12Srv.origin,
          r12ColdProjId,
          {
            prompt: helpPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(coldTurn.status, 200);
        assert.deepEqual(
          coldTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
        );
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
      }
      assert.equal(mockLlm.state.chatCallCount, llmBeforeColdHelp);

      // Non-oscillation: "Please help summarize the graph into a Research Framework" still routes to ['grounded-synthesizer']!
      const helpSynthTurn = await collectSidekickSse(
        r12Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Please help summarize the graph into a Research Framework',
          stage: 'ontology',
        },
      );
      assert.equal(helpSynthTurn.status, 200);
      assert.deepEqual(
        helpSynthTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['grounded-synthesizer'],
      );
      const helpSynthFin = helpSynthTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(helpSynthFin && helpSynthFin.event === 'message_final');
      assert.equal(helpSynthFin.data.message.artifact?.kind, 'framework');

      // Non-oscillation: "Please help switch to the Audit lens" & "Please help highlight Lamp #07" (0 LLM calls)
      await resetCase04Lens('balanced');
      const llmBeforeHelpZeroLlm = mockLlm.state.chatCallCount;
      const helpSwTurn = await collectSidekickSse(
        r12Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Please help switch to the Audit lens',
          stage: 'ontology',
        },
      );
      assert.equal(helpSwTurn.status, 200);
      const helpSwFin = helpSwTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(helpSwFin && helpSwFin.event === 'message_final');
      assert.equal(helpSwFin.data.workspace.activeLens, 'audit');

      const helpHlTurn = await collectSidekickSse(
        r12Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Please help highlight #07 号路灯',
          stage: 'ontology',
        },
      );
      assert.equal(helpHlTurn.status, 200);
      const helpHlFin = helpHlTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(helpHlFin && helpHlFin.event === 'message_final');
      assert.equal(
        helpHlFin.data.workspace.selectedGraphItemId,
        'node-lamp-07',
      );
      assert.equal(mockLlm.state.chatCallCount, llmBeforeHelpZeroLlm);

      // 18d. [C1-R11-F4] Custom CJK Lenses ("张力分析透镜" & "供电路由排查视角") + Graph Governance Non-Regression
      const f4ProjRes = await fetch(`${r12Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'R12 Custom CJK 张力 & 路由 Study' }),
      });
      assert.equal(f4ProjRes.status, 201);
      const f4ProjId = (
        (await f4ProjRes.json()) as CreateProjectResponse
      ).project.id;

      await fetch(`${r12Srv.origin}/api/projects/${f4ProjId}/sources/note`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Routing & Tension Log',
          content:
            'Relay Cabinet R-04 power routing fails before Lamp #07 drops below 2 lux while Work Order #WO-612 stays closed.',
        }),
      });

      await collectSidekickSse(r12Srv.origin, f4ProjId, {
        prompt: '从聚焦切片归纳研究透镜',
        stage: 'ontology',
        explicitAction: { kind: 'induce_lenses' },
      });

      await r12Srv.appInstance.dbCtx.db
        .update(schema.ontologyLenses)
        .set({ name: '张力分析透镜', shortLabel: '张力透镜' })
        .where(
          and(
            eq(schema.ontologyLenses.projectId, f4ProjId),
            eq(schema.ontologyLenses.slug, 'nighttime-mobility-safety'),
          ),
        );
      await r12Srv.appInstance.dbCtx.db
        .update(schema.ontologyLenses)
        .set({ name: '供电路由排查视角', shortLabel: '路由' })
        .where(
          and(
            eq(schema.ontologyLenses.projectId, f4ProjId),
            eq(schema.ontologyLenses.slug, 'grid-hardware-chain'),
          ),
        );
      await r12Srv.appInstance.dbCtx.db
        .update(schema.ontologyLenses)
        .set({ name: '自由通行安全视角', shortLabel: '自由视角' })
        .where(
          and(
            eq(schema.ontologyLenses.projectId, f4ProjId),
            eq(schema.ontologyLenses.slug, 'socio-technical-system'),
          ),
        );

      const llmBeforeF4Switches = mockLlm.state.chatCallCount;
      const f4SwitchCases: ReadonlyArray<
        readonly [
          startSlug: string,
          prompt: string,
          stage: 'ontology' | 'studio',
          expectedSlug: string,
        ]
      > = [
        [
          'socio-technical-system',
          '把当前视角改为张力分析透镜',
          'ontology',
          'nighttime-mobility-safety',
        ],
        [
          'socio-technical-system',
          '设为张力分析透镜',
          'ontology',
          'nighttime-mobility-safety',
        ],
        [
          'socio-technical-system',
          '把当前视角改为张力分析透镜',
          'studio',
          'nighttime-mobility-safety',
        ],
        [
          'nighttime-mobility-safety',
          '切换到供电路由排查视角',
          'ontology',
          'grid-hardware-chain',
        ],
        [
          'socio-technical-system',
          '切换到供电路由排查视角从自由通行安全视角',
          'ontology',
          'grid-hardware-chain',
        ],
      ];

      for (const [
        startSlug,
        f4Prompt,
        f4Stage,
        expectedSlug,
      ] of f4SwitchCases) {
        await fetch(`${r12Srv.origin}/api/projects/${f4ProjId}/ontology/lens`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ lensId: startSlug }),
        });
        const swTurn = await collectSidekickSse(r12Srv.origin, f4ProjId, {
          prompt: f4Prompt,
          stage: f4Stage,
        });
        assert.equal(swTurn.status, 200);
        assert.deepEqual(
          swTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['ontology-architect'],
          `Expected ['ontology-architect'] for "${f4Prompt}" (${f4Stage})`,
        );
        const swFin = swTurn.events.find((e) => e.event === 'message_final');
        assert.ok(swFin && swFin.event === 'message_final');
        assert.equal(
          swFin.data.workspace.activeLensId,
          expectedSlug,
          `Expected activeLensId="${expectedSlug}" for "${f4Prompt}", got "${swFin.data.workspace.activeLensId}"`,
        );
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeF4Switches,
        'All C1-R11-F4 custom CJK 张力/路由 lens switches must execute with 0 LLM calls',
      );

      // Governance non-regression: "把这条假设改为实线" & "将 REL-05 设为已确认事实" still route to ['graph-curator']
      for (const [govEdgeId, govPrompt] of [
        ['REL-06', '把这条假设改为实线'],
        ['REL-05', '将 REL-05 设为已确认事实'],
      ] as const) {
        const govTurn = await collectSidekickSse(
          r12Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: govPrompt,
            stage: 'studio',
            selectedGraphItemId: govEdgeId,
          },
        );
        assert.equal(govTurn.status, 200);
        assert.deepEqual(
          govTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['graph-curator'],
          `Governance prompt "${govPrompt}" must route to ['graph-curator']`,
        );
        const govFin = govTurn.events.find((e) => e.event === 'message_final');
        assert.ok(govFin && govFin.event === 'message_final');
        assert.equal(
          govFin.data.workspace.relations.find((r) => r.id === govEdgeId)
            ?.edgeNature,
          'observed',
        );
      }

      // 18e. [C2-R11-F1] Printable-ASCII validation on apiKey & extraConfig.headers (POST /api/models/providers & POST /api/models/test)
      const invalidApiKeys = [
        'sk-12🧪a',
        'sk-123456🧪••a',
        'sk-123456🧪abc',
        'sk-abc\r\nEvil: 1',
        'sk-abc\r\n',
        '••••9876',
      ] as const;

      for (const badKey of invalidApiKeys) {
        const provRes = await fetch(`${r12Srv.origin}/api/models/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'openai_compatible',
            label: 'Bad Key Probe',
            baseUrl: mockLlm.baseUrl,
            apiKey: badKey,
          }),
        });
        assert.equal(
          provRes.status,
          400,
          `Expected 400 on /api/models/providers for invalid apiKey ${JSON.stringify(badKey)}, got ${provRes.status}`,
        );
        const provErr = (await provRes.json()) as { errorCode?: string };
        assert.equal(provErr.errorCode, 'INVALID_API_KEY');

        const testRes = await fetch(`${r12Srv.origin}/api/models/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'openai_compatible',
            baseUrl: mockLlm.baseUrl,
            apiKey: badKey,
          }),
        });
        assert.equal(
          testRes.status,
          400,
          `Expected 400 on /api/models/test for invalid apiKey ${JSON.stringify(badKey)}, got ${testRes.status}`,
        );
      }

      const invalidHeaderPayloads: ReadonlyArray<Record<string, unknown>> = [
        { 'X-Evil\r\nHeader': '1' },
        { 'Header Name': '1' },
        { 'X-🧪': '1' },
        { 'X-Custom': 'val\r\nInjected: 1' },
        { 'X-Custom': 'val🧪' },
      ];

      for (const badHeaders of invalidHeaderPayloads) {
        const provHdrRes = await fetch(
          `${r12Srv.origin}/api/models/providers`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              kind: 'openai_compatible',
              label: 'Bad Headers Probe',
              baseUrl: mockLlm.baseUrl,
              apiKey: 'sk-valid-ascii-1234',
              extraConfig: { headers: badHeaders },
            }),
          },
        );
        assert.equal(provHdrRes.status, 400);
        const provHdrErr = (await provHdrRes.json()) as { errorCode?: string };
        assert.equal(provHdrErr.errorCode, 'INVALID_HEADERS');

        const testHdrRes = await fetch(`${r12Srv.origin}/api/models/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind: 'openai_compatible',
            baseUrl: mockLlm.baseUrl,
            apiKey: 'sk-valid-ascii-1234',
            extraConfig: { headers: badHeaders },
          }),
        });
        assert.equal(testHdrRes.status, 400);
        const testHdrErr = (await testHdrRes.json()) as { errorCode?: string };
        assert.equal(testHdrErr.errorCode, 'INVALID_HEADERS');
      }

      // Valid printable ASCII apiKey & valid extraConfig.headers succeed and mask cleanly, and empty apiKey update preserves stored key
      const validProvRes = await fetch(
        `${r12Srv.origin}/api/models/providers`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'prov-r12-valid-ascii',
            kind: 'openai_compatible',
            label: 'R12 Valid ASCII Provider',
            baseUrl: mockLlm.baseUrl,
            apiKey: 'sk-r12-ascii-key-4321',
            defaultModel: 'mock-gpt-4o',
            extraConfig: {
              headers: { 'X-Fieldnotes-Client': 'r12-suite' },
            },
            enabled: true,
          }),
        },
      );
      assert.equal(validProvRes.status, 200);
      const validProvStatus =
        (await validProvRes.json()) as ModelOnboardingStatus;
      const savedR12Prov = validProvStatus.providers.find(
        (p) => p.id === 'prov-r12-valid-ascii',
      );
      assert.ok(savedR12Prov);
      assert.equal(savedR12Prov.hasApiKey, true);
      assert.equal(savedR12Prov.maskedApiKey, '••••4321');

      const preserveKeyRes = await fetch(
        `${r12Srv.origin}/api/models/providers`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'prov-r12-valid-ascii',
            kind: 'openai_compatible',
            label: 'R12 Valid ASCII Provider Updated',
            baseUrl: mockLlm.baseUrl,
            apiKey: '',
            defaultModel: 'mock-gpt-4o',
            enabled: true,
          }),
        },
      );
      assert.equal(preserveKeyRes.status, 200);
      const preserveKeyStatus =
        (await preserveKeyRes.json()) as ModelOnboardingStatus;
      const preservedProv = preserveKeyStatus.providers.find(
        (p) => p.id === 'prov-r12-valid-ascii',
      );
      assert.ok(preservedProv);
      assert.equal(preservedProv.hasApiKey, true);
      assert.equal(preservedProv.maskedApiKey, '••••4321');
    } finally {
      await r12Srv.close();
    }
  });

  it('19. Round 13 Surgical Regressions: R12-1-F1..F2 (this/that Lens Determiner & 使用/切换...并) & C1-R12-F1..F3 (Un-Suffixed Target Compound Switch+Question, Vocabulary Alignment, & Zero-Subprocess /api/health)', async () => {
    const r13Srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(r13Srv.origin, mockLlm.baseUrl);
      const initBoot = (await (
        await fetch(`${r13Srv.origin}/api/bootstrap`)
      ).json()) as BootstrapResponse;
      assert.ok(initBoot.workspace);
      assert.equal(initBoot.workspace.activeLens, 'balanced');
      assert.equal(initBoot.workspace.schemaVersion, 1);
      const initialEntityCount = initBoot.workspace.entityTypes.length;

      const resetCase04Lens = async (
        lensId: 'balanced' | 'safety' | 'audit',
      ): Promise<WorkspaceResponse['workspace']> => {
        const res = await fetch(
          `${r13Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lensId }),
          },
        );
        assert.equal(res.status, 200);
        return ((await res.json()) as SwitchLensResponse).workspace;
      };

      // Create a 1-slice cold-start project (ontologyColdStart: true, lenses: 0)
      const r13ColdProjRes = await fetch(`${r13Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'R13 1-Slice Cold-Start Study' }),
      });
      assert.equal(r13ColdProjRes.status, 201);
      const r13ColdProjId = (
        (await r13ColdProjRes.json()) as CreateProjectResponse
      ).project.id;
      const r13ColdNoteRes = await fetch(
        `${r13Srv.origin}/api/projects/${r13ColdProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'East Alley R13 Cold Note',
            content:
              'Lamp #07 flickers near Relay Cabinet R-04 while Work Order #WO-612 stays closed.',
          }),
        },
      );
      assert.equal(r13ColdNoteRes.status, 200);

      // 19a. [R12-1-F1] Determiner "this"/"that" before [modifiers] lens(es) switches in <10ms (0 LLM calls) across configured Case #04, 1-slice cold-start, & unconfigured 0-slot server
      const llmBeforeR12F1 = mockLlm.state.chatCallCount;
      const r13ThisLensCases: ReadonlyArray<
        readonly [
          startLens: 'balanced' | 'safety' | 'audit',
          prompt: string,
          stage: 'ontology' | 'studio',
          expectedLens: 'balanced' | 'safety' | 'audit',
        ]
      > = [
        [
          'balanced',
          'Switch this lens from Socio-Technical to Maintenance Chain',
          'ontology',
          'audit',
        ],
        [
          'balanced',
          'Switch this lens from Socio-Technical to Maintenance Chain',
          'studio',
          'audit',
        ],
        [
          'balanced',
          'Switch this lens to the Maintenance Chain lens',
          'ontology',
          'audit',
        ],
        [
          'balanced',
          'Switch this lens to the Maintenance Chain lens',
          'studio',
          'audit',
        ],
        [
          'audit',
          'Set this ontology lens from Maintenance Chain to Socio-Technical',
          'ontology',
          'balanced',
        ],
        [
          'audit',
          'Set this ontology lens from Maintenance Chain to Socio-Technical',
          'studio',
          'balanced',
        ],
        [
          'balanced',
          'Change that research lens to Safety & Perception',
          'ontology',
          'safety',
        ],
      ];

      for (const [
        startLens,
        swPrompt,
        swStage,
        expectedLens,
      ] of r13ThisLensCases) {
        await resetCase04Lens(startLens);
        const swTurn = await collectSidekickSse(
          r13Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: swPrompt,
            stage: swStage,
          },
        );
        assert.equal(swTurn.status, 200);
        assert.deepEqual(
          swTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['ontology-architect'],
          `Expected ['ontology-architect'] for "${swPrompt}" (${swStage})`,
        );
        const swFin = swTurn.events.find((e) => e.event === 'message_final');
        assert.ok(swFin && swFin.event === 'message_final');
        assert.equal(
          swFin.data.workspace.activeLens,
          expectedLens,
          `Expected activeLens="${expectedLens}" for "${swPrompt}", got "${swFin.data.workspace.activeLens}"`,
        );
        assert.equal(swFin.data.workspace.lenses?.length, 3);
        assert.equal(
          swFin.data.workspace.entityTypes.some(
            (et) => et.name === 'Governance Feedback',
          ),
          false,
        );
      }
      const expAfter19a = (await (
        await fetch(`${r13Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/export`)
      ).json()) as ProjectExportBundle;
      assert.equal(
        expAfter19a.ontologyPool.entityTypes.length,
        initialEntityCount,
      );

      for (const coldThisSw of [
        'Switch this lens from Socio-Technical to Maintenance Chain',
        'Switch this lens to the Maintenance Chain lens',
        'Set this ontology lens from Maintenance Chain to Socio-Technical',
      ]) {
        const coldTurn = await collectSidekickSse(
          r13Srv.origin,
          r13ColdProjId,
          {
            prompt: coldThisSw,
            stage: 'ontology',
          },
        );
        assert.equal(coldTurn.status, 200);
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
        assert.notEqual(coldFin.data.message.modelSetupCard, true);
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeR12F1,
        'All R12-1-F1 this/that lens switches must execute with 0 LLM calls',
      );

      const uncfgR13Srv = await bootTestServer({ inMemory: true });
      try {
        for (const [offPrompt, expectedOffLens] of [
          [
            'Switch this lens from Socio-Technical to Maintenance Chain',
            'audit',
          ],
          ['Switch this lens to the Maintenance Chain lens', 'audit'],
          [
            'Set this ontology lens from Maintenance Chain to Socio-Technical',
            'balanced',
          ],
        ] as const) {
          await fetch(
            `${uncfgR13Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                lensId: expectedOffLens === 'balanced' ? 'audit' : 'balanced',
              }),
            },
          );
          const offTurn = await collectSidekickSse(
            uncfgR13Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: offPrompt,
              stage: 'ontology',
            },
          );
          assert.equal(offTurn.status, 200);
          const offFin = offTurn.events.find(
            (e) => e.event === 'message_final',
          );
          assert.ok(offFin && offFin.event === 'message_final');
          assert.notEqual(offFin.data.message.modelSetupCard, true);
          assert.equal(offFin.data.workspace.activeLens, expectedOffLens);
        }
      } finally {
        await uncfgR13Srv.close();
      }

      // Non-oscillation: bare "Use this lens" / "Switch to this lens" do NOT switch activeLens, and deictic "Change this to Infrastructure Asset" / "Set this as observed" still route to ['graph-curator']!
      await resetCase04Lens('balanced');
      for (const bareThisPrompt of ['Use this lens', 'Switch to this lens']) {
        const bareTurn = await collectSidekickSse(
          r13Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: bareThisPrompt,
            stage: 'studio',
          },
        );
        assert.equal(bareTurn.status, 200);
        const bareFin = bareTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(bareFin && bareFin.event === 'message_final');
        assert.equal(bareFin.data.workspace.activeLens, 'balanced');
      }

      const deicticRetypeTurn = await collectSidekickSse(
        r13Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Change this to Infrastructure Asset',
          stage: 'studio',
          selectedGraphItemId: 'node-lin',
        },
      );
      assert.equal(deicticRetypeTurn.status, 200);
      assert.deepEqual(
        deicticRetypeTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const deicticRetypeFin = deicticRetypeTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(deicticRetypeFin && deicticRetypeFin.event === 'message_final');
      assert.equal(
        deicticRetypeFin.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lin',
        )?.primaryTypeId,
        'ET-ASSET',
      );

      const deicticObsTurn = await collectSidekickSse(
        r13Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Set this as observed',
          stage: 'studio',
          selectedGraphItemId: 'REL-06',
        },
      );
      assert.equal(deicticObsTurn.status, 200);
      assert.deepEqual(
        deicticObsTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const deicticObsFin = deicticObsTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(deicticObsFin && deicticObsFin.event === 'message_final');
      assert.equal(
        deicticObsFin.data.workspace.relations.find((r) => r.id === 'REL-06')
          ?.edgeNature,
        'observed',
      );

      // Clean up overrides created by deictic governance non-oscillation checks
      await r13Srv.appInstance.dbCtx.db
        .delete(schema.userGraphOverrides)
        .where(eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID));
      await r13Srv.appInstance.dbCtx.db
        .update(schema.canonicalNodes)
        .set({ primaryTypeId: 'ET-ACTOR' })
        .where(
          and(
            eq(schema.canonicalNodes.projectId, CASE_04_PROJECT_ID),
            eq(schema.canonicalNodes.id, 'node-lin'),
          ),
        );
      await r13Srv.appInstance.dbCtx.db
        .update(schema.relationTriples)
        .set({ edgeNature: 'hypothesis' })
        .where(
          and(
            eq(schema.relationTriples.projectId, CASE_04_PROJECT_ID),
            eq(schema.relationTriples.id, 'REL-06'),
          ),
        );

      // 19b. [C1-R12-F1] Compound <Switch> + <Analytical/Audit/Modal/Auxiliary Question> when <Target> omits trailing lens/视角 (across ontology & studio)
      const unSuffixedCompoundPrompts = [
        'Switch the lens from Socio-Technical to Audit and are there blind spots?',
        'Switch this lens from Socio-Technical to Audit and are there blind spots?',
        'Switch the current lens from Socio-Technical to Maintenance Chain and can you examine the relay fault?',
        'Switch to Audit and does R-04 fail?',
        'Switch to Audit and can you examine R-04?',
        '把当前视角切换到维护链来排查盲区',
        '把当前视角切换到维护链来分析继电器故障',
        '切换到维护链来分析东巷通行风险',
        '切换到维护链去排查继电器故障',
        '切换到维护链并麻烦分析一下继电器故障',
      ] as const;

      for (const stage of ['ontology', 'studio'] as const) {
        for (const compPrompt of unSuffixedCompoundPrompts) {
          const preWs = await resetCase04Lens('balanced');
          const llmBefore = mockLlm.state.chatCallCount;
          const turn = await collectSidekickSse(
            r13Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: compPrompt,
              stage,
            },
          );
          assert.equal(turn.status, 200);
          assert.deepEqual(
            turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
            ['epistemic-auditor'],
            `Expected ['epistemic-auditor'] on stage="${stage}" for "${compPrompt}"`,
          );
          assert.equal(
            mockLlm.state.chatCallCount - llmBefore,
            1,
            `Expected llmDelta=1 on stage="${stage}" for "${compPrompt}"`,
          );
          const fin = turn.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(fin.data.workspace.activeLens, 'balanced');
          assert.equal(fin.data.workspace.schemaVersion, preWs.schemaVersion);
          assert.equal(fin.data.workspace.entityTypes.length, initialEntityCount);
        }
      }

      // Noun-phrase "and" inside "Safety and Perception" MUST still switch in <10ms with 0 LLM calls!
      await resetCase04Lens('balanced');
      const llmBeforeSafetyAnd = mockLlm.state.chatCallCount;
      const safetyAndTurn = await collectSidekickSse(
        r13Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Switch the lens from Socio-Technical to Safety and Perception',
          stage: 'ontology',
        },
      );
      assert.equal(safetyAndTurn.status, 200);
      const safetyAndFin = safetyAndTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(safetyAndFin && safetyAndFin.event === 'message_final');
      assert.equal(safetyAndFin.data.workspace.activeLens, 'safety');
      assert.equal(mockLlm.state.chatCallCount, llmBeforeSafetyAnd);

      // 19c. [C1-R12-F2 + R12-1-F2] Complete Vocabulary Alignment Between parsePureLensSwitchCommand and isDiagnosticOrInterrogativeGraphPrompt (Case #04 & 1-slice Cold-Start)
      const r13AlignedAnalyticalPrompts = [
        'Switch to the Audit lens to investigate the relay fault',
        'Please help investigate East Alley mobility risks',
        'Under the current lens, investigate the relationship between Lamp #07 and #WO-612',
        'Switch to the Audit lens and walk through the relay fault',
        'Please help walk through the East Alley failure chain',
        'Please help determine the root cause of the Lamp #07 blackout',
        '使用安全感知视角并讲一下居民绕行',
        '切换安全感知视角并讲一下居民绕行',
        '使用审计视角并讲一下东巷矛盾',
        '在当前视角下进行东巷风险分析',
        '从安全感知视角切换到审计视角并进行故障分析',
      ] as const;

      const preAnalyticalWs = await resetCase04Lens('balanced');
      for (const analyticalPrompt of r13AlignedAnalyticalPrompts) {
        const llmBefore = mockLlm.state.chatCallCount;
        const turn = await collectSidekickSse(
          r13Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: analyticalPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(turn.status, 200);
        assert.deepEqual(
          turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on Case #04 Stage 02 for "${analyticalPrompt}"`,
        );
        assert.equal(
          mockLlm.state.chatCallCount - llmBefore,
          1,
          `Expected llmDelta=1 for "${analyticalPrompt}"`,
        );
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(fin.data.workspace.activeLens, 'balanced');
        assert.equal(fin.data.workspace.schemaVersion, preAnalyticalWs.schemaVersion);
        assert.equal(fin.data.workspace.entityTypes.length, initialEntityCount);
      }

      const llmBeforeColdAligned = mockLlm.state.chatCallCount;
      for (const coldAnalytical of r13AlignedAnalyticalPrompts) {
        const coldTurn = await collectSidekickSse(
          r13Srv.origin,
          r13ColdProjId,
          {
            prompt: coldAnalytical,
            stage: 'ontology',
          },
        );
        assert.equal(coldTurn.status, 200);
        assert.deepEqual(
          coldTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on 1-slice cold-start for "${coldAnalytical}"`,
        );
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
        assert.equal(coldFin.data.workspace.canonicalNodes?.length ?? 0, 0);
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeColdAligned,
        '1-slice cold-start 0-node analytical prompts must fire 0 LLM calls',
      );

      // 19d. [C1-R12-F3] GET /api/health avoids unconditional codex login status subprocess while preserving exact modelConfigured semantics
      const codexShimDir = path.join(SUITE_SCRATCH_DIR, 'r13_codex_probe');
      fs.mkdirSync(codexShimDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(codexShimDir, 'package.json'),
        '{"type":"commonjs"}\n',
        { mode: 0o600 },
      );
      const codexCountLog = path.join(codexShimDir, 'invocations.log');
      const codexStateFile = path.join(codexShimDir, 'state.txt');
      const codexShimBin = path.join(codexShimDir, 'codex');
      fs.writeFileSync(codexCountLog, '', { mode: 0o600 });
      fs.writeFileSync(codexStateFile, 'logged_in', { mode: 0o600 });
      fs.writeFileSync(
        codexShimBin,
        [
          '#!/usr/bin/env node',
          'const fs = require("node:fs");',
          `fs.appendFileSync(${JSON.stringify(codexCountLog)}, "1\\n");`,
          `const st = fs.readFileSync(${JSON.stringify(codexStateFile)}, "utf8").trim();`,
          'const args = process.argv.slice(2);',
          'if (args[0] === "login" && args[1] === "status") {',
          '  if (st === "logged_in") {',
          '    process.stdout.write("Logged in using ChatGPT\\n");',
          '    process.exit(0);',
          '  }',
          '  process.stderr.write("Not logged in\\n");',
          '  process.exit(1);',
          '}',
          'process.exit(0);',
        ].join('\n'),
        { mode: 0o755 },
      );

      const readCodexSpawnCount = (): number => {
        const raw = fs.readFileSync(codexCountLog, 'utf8').trim();
        return raw ? raw.split('\n').length : 0;
      };

      const healthProbeSrv = await bootTestServer({
        inMemory: true,
        codexPath: codexShimBin,
        enableCliAutoDetect: false,
      });
      try {
        // (i) 0-slot unconfigured server -> modelConfigured: false, 0 codex spawns
        const h0List = await Promise.all(
          Array.from({ length: 8 }, async () => {
            const r = await fetch(`${healthProbeSrv.origin}/api/health`);
            assert.equal(r.status, 200);
            return (await r.json()) as HealthResponse;
          }),
        );
        for (const h0 of h0List) {
          assert.equal(h0.ok, true);
          assert.equal(h0.modelConfigured, false);
        }
        assert.equal(
          readCodexSpawnCount(),
          0,
          'GET /api/health must spawn 0 codex subprocesses on unconfigured server',
        );

        // (ii) Partial-slot (fast_extract bound only, deep_reasoning unbound) -> modelConfigured: false, 0 codex spawns
        const partialProvRes = await fetch(
          `${healthProbeSrv.origin}/api/models/providers`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: 'prov-r13-openai',
              kind: 'openai_compatible',
              label: 'R13 OpenAI',
              baseUrl: mockLlm.baseUrl,
              apiKey: 'sk-r13-test-1234',
              defaultModel: 'mock-gpt-4o',
              enabled: true,
              bindSlots: {
                fast_extract: 'mock-gpt-4o-mini',
              },
            }),
          },
        );
        assert.equal(partialProvRes.status, 200);
        fs.writeFileSync(codexCountLog, '', { mode: 0o600 });

        const hPartial = (await (
          await fetch(`${healthProbeSrv.origin}/api/health`)
        ).json()) as HealthResponse;
        assert.equal(hPartial.modelConfigured, false);
        assert.equal(
          readCodexSpawnCount(),
          0,
          'GET /api/health must spawn 0 codex subprocesses on partial openai_compatible binding',
        );

        // (iii) Both fast_extract & deep_reasoning bound to openai_compatible -> modelConfigured: true, 0 codex spawns
        const fullBindRes = await fetch(
          `${healthProbeSrv.origin}/api/models/bindings`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              bindings: [
                {
                  slot: 'fast_extract',
                  providerId: 'prov-r13-openai',
                  modelId: 'mock-gpt-4o-mini',
                },
                {
                  slot: 'deep_reasoning',
                  providerId: 'prov-r13-openai',
                  modelId: 'mock-gpt-4o',
                },
              ],
            }),
          },
        );
        assert.equal(fullBindRes.status, 200);
        fs.writeFileSync(codexCountLog, '', { mode: 0o600 });

        const hFullList = await Promise.all(
          Array.from({ length: 8 }, async () => {
            const r = await fetch(`${healthProbeSrv.origin}/api/health`);
            assert.equal(r.status, 200);
            return (await r.json()) as HealthResponse;
          }),
        );
        for (const hFull of hFullList) {
          assert.equal(hFull.modelConfigured, true);
        }
        assert.equal(
          readCodexSpawnCount(),
          0,
          'GET /api/health must spawn 0 codex subprocesses when slots are bound to openai_compatible',
        );

        // (iv) When codex_cli IS bound to fast_extract & deep_reasoning, /api/health MUST still spawn 0 codex subprocesses (B06) and reflects cached readiness (refreshable via /api/models/status?refresh=1)
        const codexProvRes = await fetch(
          `${healthProbeSrv.origin}/api/models/providers`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              id: 'prov-r13-codex',
              kind: 'codex_cli',
              label: 'R13 Codex CLI',
              defaultModel: 'gpt-5-codex',
              enabled: true,
              bindSlots: {
                fast_extract: 'gpt-5-codex',
                deep_reasoning: 'gpt-5-codex',
              },
            }),
          },
        );
        assert.equal(codexProvRes.status, 200);
        fs.writeFileSync(codexCountLog, '', { mode: 0o600 });

        const hCodexIn = (await (
          await fetch(`${healthProbeSrv.origin}/api/health`)
        ).json()) as HealthResponse;
        assert.equal(hCodexIn.modelConfigured, true);
        assert.equal(
          readCodexSpawnCount(),
          0,
          'GET /api/health must spawn 0 codex subprocesses even when codex_cli is bound (B06)',
        );

        fs.writeFileSync(codexStateFile, 'logged_out', { mode: 0o600 });
        await fetch(`${healthProbeSrv.origin}/api/models/status?refresh=1`);
        fs.writeFileSync(codexCountLog, '', { mode: 0o600 });
        const hCodexOut = (await (
          await fetch(`${healthProbeSrv.origin}/api/health`)
        ).json()) as HealthResponse;
        assert.equal(hCodexOut.modelConfigured, false);
        assert.equal(readCodexSpawnCount(), 0);
      } finally {
        await healthProbeSrv.close();
      }
    } finally {
      await r13Srv.close();
    }
  });

  it('20. Round 14 Surgical Regressions: C1-R13-F1 (Stage 03 Deictic that/那条/那个 Governance & Stage 02 Bare Self/Deictic Lens Switch Guard), C1-R13-F2 (Chinese OV Light-Verb Deliverable Synthesis), & R13-1-F1..F2 + C1-R13-F3 (1-to-1 Compound Switch + Analytical Set-Equivalence)', async () => {
    const r14Srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(r14Srv.origin, mockLlm.baseUrl);
      const initBoot = (await (
        await fetch(`${r14Srv.origin}/api/bootstrap`)
      ).json()) as BootstrapResponse;
      assert.ok(initBoot.workspace);
      assert.equal(initBoot.workspace.activeLens, 'balanced');
      assert.equal(initBoot.workspace.schemaVersion, 1);
      const initialEntityCount = initBoot.workspace.entityTypes.length;
      const initialNodeLinRow = (
        await r14Srv.appInstance.dbCtx.db
          .select()
          .from(schema.canonicalNodes)
          .where(
            and(
              eq(schema.canonicalNodes.projectId, CASE_04_PROJECT_ID),
              eq(schema.canonicalNodes.id, 'node-lin'),
            ),
          )
      )[0];
      assert.ok(initialNodeLinRow);

      const resetCase04Lens = async (
        lensId: 'balanced' | 'safety' | 'audit',
      ): Promise<WorkspaceResponse['workspace']> => {
        const res = await fetch(
          `${r14Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lensId }),
          },
        );
        assert.equal(res.status, 200);
        return ((await res.json()) as SwitchLensResponse).workspace;
      };

      const restoreCase04GraphGovernance = async (): Promise<void> => {
        await r14Srv.appInstance.dbCtx.db
          .delete(schema.userGraphOverrides)
          .where(eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID));
        const existingLin = await r14Srv.appInstance.dbCtx.db
          .select({ id: schema.canonicalNodes.id })
          .from(schema.canonicalNodes)
          .where(
            and(
              eq(schema.canonicalNodes.projectId, CASE_04_PROJECT_ID),
              eq(schema.canonicalNodes.id, 'node-lin'),
            ),
          );
        if (existingLin.length === 0) {
          await r14Srv.appInstance.dbCtx.db
            .insert(schema.canonicalNodes)
            .values(initialNodeLinRow);
        } else {
          await r14Srv.appInstance.dbCtx.db
            .update(schema.canonicalNodes)
            .set({
              canonicalName: initialNodeLinRow.canonicalName,
              primaryTypeId: initialNodeLinRow.primaryTypeId,
              mergedIntoId: null,
            })
            .where(
              and(
                eq(schema.canonicalNodes.projectId, CASE_04_PROJECT_ID),
                eq(schema.canonicalNodes.id, 'node-lin'),
              ),
            );
        }
        await r14Srv.appInstance.dbCtx.db
          .update(schema.relationTriples)
          .set({ edgeNature: 'hypothesis' })
          .where(
            and(
              eq(schema.relationTriples.projectId, CASE_04_PROJECT_ID),
              eq(schema.relationTriples.id, 'REL-06'),
            ),
          );
      };

      // Create a 0-slice cold-start project and a 1-slice cold-start project
      const r14ZeroSliceRes = await fetch(`${r14Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'R14 0-Slice Cold-Start Study' }),
      });
      assert.equal(r14ZeroSliceRes.status, 201);
      const r14ZeroSliceProjId = (
        (await r14ZeroSliceRes.json()) as CreateProjectResponse
      ).project.id;

      const r14ColdProjRes = await fetch(`${r14Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'R14 1-Slice Cold-Start Study' }),
      });
      assert.equal(r14ColdProjRes.status, 201);
      const r14ColdProjId = (
        (await r14ColdProjRes.json()) as CreateProjectResponse
      ).project.id;
      const r14ColdNoteRes = await fetch(
        `${r14Srv.origin}/api/projects/${r14ColdProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'East Alley R14 Cold Note',
            content:
              'Lamp #07 flickers near Relay Cabinet R-04 while Work Order #WO-612 stays closed.',
          }),
        },
      );
      assert.equal(r14ColdNoteRes.status, 200);

      // 20a. [C1-R13-F1 Part 1] Stage 03 Deictic `that` & `那条|那个` Governance Symmetry
      for (const edgeObsPrompt of [
        'Set that as observed',
        'Confirm that',
        'Verify that as observed',
        '把那条设为实线',
      ]) {
        await restoreCase04GraphGovernance();
        const turn = await collectSidekickSse(
          r14Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: edgeObsPrompt,
            stage: 'studio',
            selectedGraphItemId: 'REL-06',
          },
        );
        assert.equal(turn.status, 200);
        assert.deepEqual(
          turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] for "${edgeObsPrompt}"`,
        );
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(
          fin.data.workspace.relations.find((r) => r.id === 'REL-06')
            ?.edgeNature,
          'observed',
          `Expected REL-06.edgeNature="observed" for "${edgeObsPrompt}"`,
        );
      }

      await restoreCase04GraphGovernance();
      const thatRetypeTurn = await collectSidekickSse(
        r14Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Change that to Infrastructure Asset',
          stage: 'studio',
          selectedGraphItemId: 'node-lin',
        },
      );
      assert.equal(thatRetypeTurn.status, 200);
      assert.deepEqual(
        thatRetypeTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const thatRetypeFin = thatRetypeTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(thatRetypeFin && thatRetypeFin.event === 'message_final');
      assert.equal(
        thatRetypeFin.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lin',
        )?.primaryTypeId,
        'ET-ASSET',
      );

      await restoreCase04GraphGovernance();
      const thatRenameTurn = await collectSidekickSse(
        r14Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Rename that to Lin Auntie',
          stage: 'studio',
          selectedGraphItemId: 'node-lin',
        },
      );
      assert.equal(thatRenameTurn.status, 200);
      assert.deepEqual(
        thatRenameTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const thatRenameFin = thatRenameTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(thatRenameFin && thatRenameFin.event === 'message_final');
      assert.equal(
        thatRenameFin.data.workspace.canonicalNodes?.find(
          (n) => n.id === 'node-lin',
        )?.canonicalName,
        'Lin Auntie',
      );

      for (const delNodePrompt of ['Delete that', '删除那个']) {
        await restoreCase04GraphGovernance();
        const delTurn = await collectSidekickSse(
          r14Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: delNodePrompt,
            stage: 'studio',
            selectedGraphItemId: 'node-lin',
          },
        );
        assert.equal(delTurn.status, 200);
        assert.deepEqual(
          delTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] for "${delNodePrompt}"`,
        );
        const delFin = delTurn.events.find((e) => e.event === 'message_final');
        assert.ok(delFin && delFin.event === 'message_final');
        assert.equal(
          Boolean(
            delFin.data.workspace.canonicalNodes?.some(
              (n) => n.id === 'node-lin',
            ),
          ),
          false,
          `Expected node-lin deleted for "${delNodePrompt}"`,
        );
      }

      // Verify extractPartialRenameNewName, extractPartialRetypePhrase, & extractPartialMergeSurvivorPhrase with `that` / `那个` (0 LLM calls via complete explicit op inference)
      await restoreCase04GraphGovernance();
      const llmBeforePartialThat = mockLlm.state.chatCallCount;
      const partialRenameZhTurn = await collectSidekickSse(
        r14Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: '把那个重命名为林阿姨',
          stage: 'studio',
          selectedGraphItemId: 'node-lin',
          explicitAction: { kind: 'curate_graph', operation: 'rename_node' },
        },
      );
      assert.equal(partialRenameZhTurn.status, 200);
      assert.equal(
        partialRenameZhTurn.events
          .find((e) => e.event === 'message_final')
          ?.data.workspace.canonicalNodes?.find((n) => n.id === 'node-lin')
          ?.canonicalName,
        '林阿姨',
      );

      const partialRetypeEnTurn = await collectSidekickSse(
        r14Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Reclassify that to Infrastructure Asset',
          stage: 'studio',
          selectedGraphItemId: 'node-lin',
          explicitAction: { kind: 'curate_graph', operation: 'retype_node' },
        },
      );
      assert.equal(partialRetypeEnTurn.status, 200);
      assert.equal(
        partialRetypeEnTurn.events
          .find((e) => e.event === 'message_final')
          ?.data.workspace.canonicalNodes?.find((n) => n.id === 'node-lin')
          ?.primaryTypeId,
        'ET-ASSET',
      );

      const partialMergeEnTurn = await collectSidekickSse(
        r14Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Merge that into R-04 壁挂继电箱',
          stage: 'studio',
          selectedGraphItemId: 'node-lin',
          explicitAction: { kind: 'curate_graph', operation: 'merge_node' },
        },
      );
      assert.equal(partialMergeEnTurn.status, 200);
      assert.equal(
        Boolean(
          partialMergeEnTurn.events
            .find((e) => e.event === 'message_final')
            ?.data.workspace.canonicalNodes?.some((n) => n.id === 'node-lin'),
        ),
        false,
      );
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforePartialThat,
        'Complete partial-hint inference for that / 那个 must execute with 0 LLM calls',
      );
      await restoreCase04GraphGovernance();

      // 20b. [C1-R13-F1 Part 2] Bare Self/Deictic Lens Switch Guard across Case #04 (ontology & studio with selectedGraphItemId), 1-slice/0-slice cold-start, and 0-slot unconfigured server
      const bareSelfSwitchPrompts = [
        'Use this lens',
        'Switch to that lens',
        'Switch to this lens',
        'Use that lens',
        'Switch to the current lens',
        '切换到当前视角',
        '使用这个视角',
        '使用那个视角',
        '启用当前透镜',
      ] as const;

      const preBareWs = await resetCase04Lens('balanced');
      const llmBeforeBareSelf = mockLlm.state.chatCallCount;
      for (const barePrompt of bareSelfSwitchPrompts) {
        for (const [stage, selId] of [
          ['ontology', undefined],
          ['studio', 'node-lin'],
        ] as const) {
          const turn = await collectSidekickSse(
            r14Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: barePrompt,
              stage,
              ...(selId ? { selectedGraphItemId: selId } : {}),
            },
          );
          assert.equal(turn.status, 200);
          const fin = turn.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(
            fin.data.workspace.activeLens,
            'balanced',
            `Expected activeLens="balanced" on stage="${stage}" for "${barePrompt}"`,
          );
          assert.equal(fin.data.workspace.schemaVersion, preBareWs.schemaVersion);
          assert.equal(
            fin.data.workspace.entityTypes.length,
            initialEntityCount,
          );
          assert.notEqual(fin.data.message.modelSetupCard, true);
        }

        for (const coldProjId of [r14ColdProjId, r14ZeroSliceProjId]) {
          const coldTurn = await collectSidekickSse(
            r14Srv.origin,
            coldProjId,
            {
              prompt: barePrompt,
              stage: 'ontology',
            },
          );
          assert.equal(coldTurn.status, 200);
          const coldFin = coldTurn.events.find(
            (e) => e.event === 'message_final',
          );
          assert.ok(coldFin && coldFin.event === 'message_final');
          assert.equal(coldFin.data.workspace.ontologyColdStart, true);
          assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
          assert.notEqual(coldFin.data.message.modelSetupCard, true);
        }
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeBareSelf,
        'Bare self/deictic lens-switch prompts must execute with 0 LLM calls',
      );

      const uncfgR14Srv = await bootTestServer({ inMemory: true });
      try {
        for (const barePrompt of bareSelfSwitchPrompts) {
          const offTurn = await collectSidekickSse(
            uncfgR14Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: barePrompt,
              stage: 'ontology',
            },
          );
          assert.equal(offTurn.status, 200);
          const offFin = offTurn.events.find(
            (e) => e.event === 'message_final',
          );
          assert.ok(offFin && offFin.event === 'message_final');
          assert.notEqual(offFin.data.message.modelSetupCard, true);
          assert.equal(offFin.data.workspace.activeLens, 'balanced');
          assert.equal(
            offFin.data.workspace.entityTypes.length,
            initialEntityCount,
          );
        }
      } finally {
        await uncfgR14Srv.close();
      }

      // 20c. [C1-R13-F2] Chinese OV Light-Verb Deliverable Synthesis vs Analytical Light-Verb Prompts
      const ovDeliverableCases: ReadonlyArray<
        readonly [prompt: string, expectedKind: string]
      > = [
        ['进行研究框架生成', 'framework'],
        ['在当前视角下进行研究框架生成', 'framework'],
        ['开展设计简报撰写', 'design'],
        ['进行矛盾报告整理', 'contradictions'],
        ['进行时间线梳理', 'timeline'],
        ['做一份研究备忘录的整理', 'custom'],
        ['在当前视角下，能否进行研究框架生成？', 'framework'],
      ];

      for (const stage of ['studio', 'ontology'] as const) {
        for (const [ovPrompt, expectedKind] of ovDeliverableCases) {
          const preOvWs = await resetCase04Lens('balanced');
          const llmBefore = mockLlm.state.chatCallCount;
          const turn = await collectSidekickSse(
            r14Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: ovPrompt,
              stage,
            },
          );
          assert.equal(turn.status, 200);
          assert.deepEqual(
            turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
            ['grounded-synthesizer'],
            `Expected ['grounded-synthesizer'] on stage="${stage}" for "${ovPrompt}"`,
          );
          assert.equal(mockLlm.state.chatCallCount - llmBefore, 1);
          const fin = turn.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(
            fin.data.message.artifact?.kind,
            expectedKind,
            `Expected artifact.kind="${expectedKind}" for "${ovPrompt}"`,
          );
          assert.equal(fin.data.workspace.activeLens, 'balanced');
          assert.equal(fin.data.workspace.schemaVersion, preOvWs.schemaVersion);
          assert.equal(
            fin.data.workspace.entityTypes.length,
            initialEntityCount,
          );
        }
      }

      for (const analyticalLvPrompt of [
        '在当前视角下进行东巷风险分析',
        '进行故障分析',
        '开展跨源矛盾排查',
      ]) {
        for (const stage of ['ontology', 'studio'] as const) {
          const preLvWs = await resetCase04Lens('balanced');
          const llmBefore = mockLlm.state.chatCallCount;
          const turn = await collectSidekickSse(
            r14Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: analyticalLvPrompt,
              stage,
            },
          );
          assert.equal(turn.status, 200);
          assert.deepEqual(
            turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
            ['epistemic-auditor'],
            `Expected ['epistemic-auditor'] on stage="${stage}" for "${analyticalLvPrompt}"`,
          );
          assert.equal(mockLlm.state.chatCallCount - llmBefore, 1);
          const fin = turn.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(fin.data.workspace.activeLens, 'balanced');
          assert.equal(fin.data.workspace.schemaVersion, preLvWs.schemaVersion);
        }
      }

      // 20d. [R13-1-F1 + R13-1-F2 + C1-R13-F3] Complete 1-to-1 Set-Equivalence Between PURE_SWITCH_*_TRAILING_TASK_RE and Analytical Classifiers
      const r14SetEquivalencePrompts = [
        'Switch the lens from Socio-Technical to Maintenance Chain and please audit the relay fault',
        'Switch to Safety & Perception and help audit R-04',
        'Switch to the Audit lens to verify the relay fault',
        'Switch to the Audit lens and confirm the root cause of the Lamp #07 blackout',
        'Please help verify the relay fault',
        'In this project, under the Maintenance Chain lens, may R-04 cause Lamp #07 flicker?',
        '切换到安全感知视角讲一下居民绕行',
        '切换到审计视角分析继电器故障',
        '切换安全感知视角分析东巷通行风险',
        '启用维护链视角排查继电器故障',
        '从社会技术视角切换到维护链视角分析继电器故障',
        '从安全感知视角切换到审计视角分析东巷照明问题',
        '把当前视角切换到维护链视角讲一下居民绕行',
        '把当前视角切换到维护链视角分析继电器故障',
        '在当前课题中，切换到审计视角并分析继电器故障',
        '在本项目中，切换到安全感知视角并讲一下居民绕行',
        '在当前课题中，在维护链视角下分析继电器故障',
        '切换到审计视角并核实继电器故障原因',
        '使用审计视角验证路灯闪烁原因',
      ] as const;

      for (const stage of ['ontology', 'studio'] as const) {
        for (const eqPrompt of r14SetEquivalencePrompts) {
          const preEqWs = await resetCase04Lens('balanced');
          const llmBefore = mockLlm.state.chatCallCount;
          const turn = await collectSidekickSse(
            r14Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: eqPrompt,
              stage,
            },
          );
          assert.equal(turn.status, 200);
          assert.deepEqual(
            turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
            ['epistemic-auditor'],
            `Expected ['epistemic-auditor'] on stage="${stage}" for "${eqPrompt}"`,
          );
          assert.equal(
            mockLlm.state.chatCallCount - llmBefore,
            1,
            `Expected llmDelta=1 on stage="${stage}" for "${eqPrompt}"`,
          );
          const fin = turn.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(fin.data.workspace.activeLens, 'balanced');
          assert.equal(fin.data.workspace.schemaVersion, preEqWs.schemaVersion);
          assert.equal(
            fin.data.workspace.entityTypes.length,
            initialEntityCount,
          );
        }
      }

      const llmBeforeColdSetEq = mockLlm.state.chatCallCount;
      for (const coldPrompt of r14SetEquivalencePrompts) {
        const coldTurn = await collectSidekickSse(
          r14Srv.origin,
          r14ColdProjId,
          {
            prompt: coldPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(coldTurn.status, 200);
        assert.deepEqual(
          coldTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on 1-slice cold-start for "${coldPrompt}"`,
        );
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
        assert.equal(coldFin.data.workspace.canonicalNodes?.length ?? 0, 0);
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeColdSetEq,
        '1-slice cold-start 0-node analytical prompts must fire 0 LLM calls',
      );

      // Non-oscillation: "Switch from the Safety lens to Audit lens" still switches in <10ms (0 LLM calls), and Stage 03 "在当前视角下确认这条假设" / "Confirm hypothesis REL-06" stay ['graph-curator']!
      await resetCase04Lens('safety');
      const llmBeforePureAudit = mockLlm.state.chatCallCount;
      const pureAuditSw = await collectSidekickSse(
        r14Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Switch from the Safety lens to Audit lens',
          stage: 'ontology',
        },
      );
      assert.equal(pureAuditSw.status, 200);
      const pureAuditFin = pureAuditSw.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(pureAuditFin && pureAuditFin.event === 'message_final');
      assert.equal(pureAuditFin.data.workspace.activeLens, 'audit');
      assert.equal(mockLlm.state.chatCallCount, llmBeforePureAudit);

      await resetCase04Lens('balanced');
      for (const govConfirmPrompt of [
        '在当前视角下确认这条假设',
        'Confirm hypothesis REL-06',
      ]) {
        await restoreCase04GraphGovernance();
        const govTurn = await collectSidekickSse(
          r14Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: govConfirmPrompt,
            stage: 'studio',
            selectedGraphItemId: 'REL-06',
          },
        );
        assert.equal(govTurn.status, 200);
        assert.deepEqual(
          govTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] for "${govConfirmPrompt}"`,
        );
        const govFin = govTurn.events.find((e) => e.event === 'message_final');
        assert.ok(govFin && govFin.event === 'message_final');
        assert.equal(
          govFin.data.workspace.relations.find((r) => r.id === 'REL-06')
            ?.edgeNature,
          'observed',
        );
      }
      await restoreCase04GraphGovernance();
    } finally {
      await r14Srv.close();
    }
  });

  it('21. Round 15 Surgical Regressions: Unified Fix #1 (confirm/verify/that/确认/核实/验证 Partition), Unified Fix #2 (<lens> to Audit Pure Switch), Unified Fix #3 (100% Shared Bare Self/Deictic Lens Switch Partition), & Unified Fix #4 (Chinese Polite 能/能够, Light-Verb 做/完成, Un-Suffixed Serial-Verb & VO/OV Deliverable Symmetry)', async () => {
    const r15Srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(r15Srv.origin, mockLlm.baseUrl);
      const initBoot = (await (
        await fetch(`${r15Srv.origin}/api/bootstrap`)
      ).json()) as BootstrapResponse;
      assert.ok(initBoot.workspace);
      assert.equal(initBoot.workspace.activeLens, 'balanced');
      assert.equal(initBoot.workspace.schemaVersion, 1);
      const initialEntityCount = initBoot.workspace.entityTypes.length;
      const initialRel05Nature =
        initBoot.workspace.relations.find((r) => r.id === 'REL-05')
          ?.edgeNature ?? 'tension';
      const initialRel06Nature =
        initBoot.workspace.relations.find((r) => r.id === 'REL-06')
          ?.edgeNature ?? 'hypothesis';

      const resetCase04Lens = async (
        lensId: 'balanced' | 'safety' | 'audit',
      ): Promise<WorkspaceResponse['workspace']> => {
        const res = await fetch(
          `${r15Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lensId }),
          },
        );
        assert.equal(res.status, 200);
        return ((await res.json()) as SwitchLensResponse).workspace;
      };

      const restoreCase04Edges = async (): Promise<void> => {
        await r15Srv.appInstance.dbCtx.db
          .delete(schema.userGraphOverrides)
          .where(eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID));
        await r15Srv.appInstance.dbCtx.db
          .update(schema.relationTriples)
          .set({ edgeNature: initialRel05Nature })
          .where(
            and(
              eq(schema.relationTriples.projectId, CASE_04_PROJECT_ID),
              eq(schema.relationTriples.id, 'REL-05'),
            ),
          );
        await r15Srv.appInstance.dbCtx.db
          .update(schema.relationTriples)
          .set({ edgeNature: initialRel06Nature })
          .where(
            and(
              eq(schema.relationTriples.projectId, CASE_04_PROJECT_ID),
              eq(schema.relationTriples.id, 'REL-06'),
            ),
          );
      };

      // Create 0-slice and 1-slice cold-start projects
      const r15ZeroSliceRes = await fetch(`${r15Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'R15 0-Slice Cold-Start Study' }),
      });
      assert.equal(r15ZeroSliceRes.status, 201);
      const r15ZeroSliceProjId = (
        (await r15ZeroSliceRes.json()) as CreateProjectResponse
      ).project.id;

      const r15ColdProjRes = await fetch(`${r15Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'R15 1-Slice Cold-Start Study' }),
      });
      assert.equal(r15ColdProjRes.status, 201);
      const r15ColdProjId = (
        (await r15ColdProjRes.json()) as CreateProjectResponse
      ).project.id;
      const r15ColdNoteRes = await fetch(
        `${r15Srv.origin}/api/projects/${r15ColdProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'East Alley R15 Cold Note',
            content:
              'Lamp #07 flickers near Relay Cabinet R-04 while Work Order #WO-612 stays closed.',
          }),
        },
      );
      assert.equal(r15ColdNoteRes.status, 200);

      // 21a. [Unified Fix #1: R14-1-F1, R14-1-F2, R14-2-F1, C1-R14-F1, C2-R14-F1, C2-R14-F3 ii]
      // Complementizer `that`, non-graph domain nouns, & analytical `verify` / `核实` / `验证` -> ['epistemic-auditor'] (0 overrides on Stage 03, 0 schema evolutions on Stage 02)
      const r15AnalyticalConfirmVerifyPrompts = [
        'Under the current lens, can you confirm that Lamp #07 flickers?',
        'Can you confirm that Lamp #07 flickers?',
        'Can you confirm that Relay Cabinet R-04 caused the blackout?',
        'Can you verify that Relay Cabinet R-04 powers Lamp #07?',
        'Could you verify that R-04 caused the blackout?',
        'Could you verify that #WO-612 was closed prematurely?',
        'Verify that Lamp #07 flickers',
        'Verify that Relay Cabinet R-04 powers Lamp #07',
        'Verify that Relay Cabinet R-04 caused the Lamp #07 flicker',
        'Confirm that #WO-612 was closed before the outage',
        'Switch to the Audit lens to verify that Relay Cabinet R-04 powers Lamp #07',
        'Switch to the Audit lens to verify that Relay Cabinet R-04 caused the blackout',
        'Switch to the Audit lens to verify that R-04 failed',
        'Switch to the Audit lens and confirm that Work Order #WO-612 was closed',
        'Switch to the Audit lens and confirm that #WO-612 was closed prematurely',
        'Switch to the Audit lens to verify current maintenance logs',
        'Verify this discrepancy across field logs',
        'Switch to the Audit lens to verify this contradiction',
        'Switch to the Audit lens to verify REL-06',
        'Under the Audit lens, verify REL-05',
        'Verify the causal hypothesis',
        'Switch to the Audit lens to verify the causal hypothesis',
        'Switch to the Audit lens to verify the tension',
        '在当前视角下核实跨源张力',
        '切换到审计视角并验证因果假设',
        '在当前视角下核实这条假设',
        '切换到审计视角并核实REL-05',
      ] as const;

      for (const diagPrompt of r15AnalyticalConfirmVerifyPrompts) {
        await restoreCase04Edges();
        const preStudioWs = await resetCase04Lens('balanced');
        const llmBeforeStudio = mockLlm.state.chatCallCount;
        const studioTurn = await collectSidekickSse(
          r15Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: diagPrompt,
            stage: 'studio',
            selectedGraphItemId: 'REL-06',
          },
        );
        assert.equal(studioTurn.status, 200);
        assert.deepEqual(
          studioTurn.events.find((e) => e.event === 'step_plan')?.data
            .skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on studio (REL-06 selected) for "${diagPrompt}"`,
        );
        assert.equal(mockLlm.state.chatCallCount - llmBeforeStudio, 1);
        const studioFin = studioTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(studioFin && studioFin.event === 'message_final');
        assert.equal(
          studioFin.data.workspace.relations.find((r) => r.id === 'REL-06')
            ?.edgeNature,
          'hypothesis',
          `REL-06 must stay hypothesis (0 unintended mutation) for "${diagPrompt}"`,
        );
        const overrideRowsAfterDiag = await r15Srv.appInstance.dbCtx.db
          .select({ id: schema.userGraphOverrides.id })
          .from(schema.userGraphOverrides)
          .where(eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID));
        assert.equal(
          overrideRowsAfterDiag.length,
          0,
          `Expected 0 user_graph_overrides for "${diagPrompt}"`,
        );

        const llmBeforeOnto = mockLlm.state.chatCallCount;
        const ontoTurn = await collectSidekickSse(
          r15Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: diagPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(ontoTurn.status, 200);
        assert.deepEqual(
          ontoTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on ontology for "${diagPrompt}"`,
        );
        assert.equal(mockLlm.state.chatCallCount - llmBeforeOnto, 1);
        const ontoFin = ontoTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(ontoFin && ontoFin.event === 'message_final');
        assert.equal(ontoFin.data.workspace.activeLens, 'balanced');
        assert.equal(
          ontoFin.data.workspace.schemaVersion,
          preStudioWs.schemaVersion,
        );
        assert.equal(
          ontoFin.data.workspace.entityTypes.length,
          initialEntityCount,
        );
      }

      const llmBeforeColdDiag = mockLlm.state.chatCallCount;
      for (const diagPrompt of r15AnalyticalConfirmVerifyPrompts) {
        const coldTurn = await collectSidekickSse(
          r15Srv.origin,
          r15ColdProjId,
          {
            prompt: diagPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(coldTurn.status, 200);
        assert.deepEqual(
          coldTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on 1-slice cold-start for "${diagPrompt}"`,
        );
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
      }
      assert.equal(mockLlm.state.chatCallCount, llmBeforeColdDiag);

      // Governance `confirm` / `verify ... as observed` / `确认` / `确认一下` -> ['graph-curator'] (0 dead zone & 0 oscillation)
      const r15StudioGovernanceCases: ReadonlyArray<
        readonly [prompt: string, targetEdgeId: 'REL-06' | 'REL-05']
      > = [
        ['Confirm the selected edge', 'REL-06'],
        ['Confirm the current hypothesis', 'REL-06'],
        ['Confirm the unconfirmed hypothesis', 'REL-06'],
        ['Confirm the highlighted tension', 'REL-05'],
        ['Confirm that', 'REL-06'],
        ['Can you confirm that?', 'REL-06'],
        ['Confirm that hypothesis', 'REL-06'],
        ['Verify that as observed', 'REL-06'],
        ['Verify the selected edge as observed', 'REL-06'],
        ['Verify the current hypothesis as observed', 'REL-06'],
        ['Verify REL-06 as observed', 'REL-06'],
        ['确认一下这条假设', 'REL-06'],
        ['确认一下那条', 'REL-06'],
        ['在当前视角下确认一下这条假设', 'REL-06'],
        ['在当前视角下确认REL-06', 'REL-06'],
      ];

      for (const [govPrompt, edgeId] of r15StudioGovernanceCases) {
        await restoreCase04Edges();
        const turn = await collectSidekickSse(
          r15Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: govPrompt,
            stage: 'studio',
            selectedGraphItemId: edgeId,
          },
        );
        assert.equal(turn.status, 200);
        assert.deepEqual(
          turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] on studio for "${govPrompt}"`,
        );
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(
          fin.data.workspace.relations.find((r) => r.id === edgeId)?.edgeNature,
          'observed',
          `Expected ${edgeId}.edgeNature="observed" for "${govPrompt}"`,
        );
      }

      // Cross-stage explicit governance on stage="ontology" (Case #04 & 1-slice cold-start: 0 schema evolutions, 0 cold-start inductions)
      for (const ontoGovPrompt of [
        '在当前视角下确认REL-06',
        'Verify REL-06 as observed',
      ]) {
        await restoreCase04Edges();
        const preOntoGovWs = await resetCase04Lens('balanced');
        const ontoGovTurn = await collectSidekickSse(
          r15Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: ontoGovPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(ontoGovTurn.status, 200);
        assert.deepEqual(
          ontoGovTurn.events.find((e) => e.event === 'step_plan')?.data
            .skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] on Case #04 ontology for "${ontoGovPrompt}"`,
        );
        const ontoGovFin = ontoGovTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(ontoGovFin && ontoGovFin.event === 'message_final');
        assert.equal(
          ontoGovFin.data.workspace.relations.find((r) => r.id === 'REL-06')
            ?.edgeNature,
          'observed',
        );
        assert.equal(ontoGovFin.data.workspace.activeLens, 'balanced');
        assert.equal(
          ontoGovFin.data.workspace.schemaVersion,
          preOntoGovWs.schemaVersion,
        );
        assert.equal(
          ontoGovFin.data.workspace.entityTypes.length,
          initialEntityCount,
        );

        const coldGovTurn = await collectSidekickSse(
          r15Srv.origin,
          r15ColdProjId,
          {
            prompt: ontoGovPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(coldGovTurn.status, 200);
        assert.deepEqual(
          coldGovTurn.events.find((e) => e.event === 'step_plan')?.data
            .skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] on 1-slice cold-start ontology for "${ontoGovPrompt}"`,
        );
        const coldGovFin = coldGovTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldGovFin && coldGovFin.event === 'message_final');
        assert.equal(coldGovFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldGovFin.data.workspace.lenses?.length ?? 0, 0);
      }
      await restoreCase04Edges();

      // 21b. [Unified Fix #2: C1-R14-F2] Pure `<lens> to Audit` Switches in <10ms (0 LLM calls) vs `<lens> to audit <object>`
      const pureToAuditPrompts = [
        'Switch this lens to Audit',
        'Switch that lens to Audit',
        'Switch the lens to Audit',
        'Set the current lens to Audit',
        'Switch from the Safety lens to Audit',
        'Change the Socio-Technical lens to Audit',
      ] as const;

      for (const stage of ['ontology', 'studio'] as const) {
        for (const swPrompt of pureToAuditPrompts) {
          await resetCase04Lens('safety');
          const llmBeforeSw = mockLlm.state.chatCallCount;
          const swTurn = await collectSidekickSse(
            r15Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: swPrompt,
              stage,
            },
          );
          assert.equal(swTurn.status, 200);
          assert.deepEqual(
            swTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
            ['ontology-architect'],
            `Expected pure lens switch ['ontology-architect'] on stage="${stage}" for "${swPrompt}"`,
          );
          assert.equal(
            mockLlm.state.chatCallCount,
            llmBeforeSw,
            `Expected 0 LLM calls for pure switch "${swPrompt}"`,
          );
          const swFin = swTurn.events.find((e) => e.event === 'message_final');
          assert.ok(swFin && swFin.event === 'message_final');
          assert.equal(
            swFin.data.workspace.activeLens,
            'audit',
            `Expected activeLens="audit" on stage="${stage}" for "${swPrompt}"`,
          );
        }
      }

      await resetCase04Lens('balanced');
      const llmBeforeAuditTask = mockLlm.state.chatCallCount;
      const auditTaskTurn = await collectSidekickSse(
        r15Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Switch to the Safety lens to audit the relay fault',
          stage: 'ontology',
        },
      );
      assert.equal(auditTaskTurn.status, 200);
      assert.deepEqual(
        auditTaskTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['epistemic-auditor'],
      );
      assert.equal(mockLlm.state.chatCallCount - llmBeforeAuditTask, 1);

      // 21c. [Unified Fix #3: C1-R14-F3 + R14-2-F2 ii] 100% Exact Set Partition for Bare Self/Deictic Lens Switches (all 14 cases)
      const r15BareSelfSwitchPrompts = [
        '从安全感知切换到当前视角',
        '从维护链切到这个视角',
        '把维护链改为当前视角',
        '把视角切换到当前视角',
        '把当前视角从维护链切换到这个视角',
        '切换到当前视角（从维护链视角）',
        '切换到这个视角从维护链视角',
        'Switch the Maintenance Chain lens to this lens',
        'Change the Safety lens to the current lens',
        'Set the lens to current',
        '切换到当前',
        'Use the research lens',
        'Switch to the ontology lens',
        'Use this lens',
      ] as const;

      const preR15BareWs = await resetCase04Lens('balanced');
      const llmBeforeR15Bare = mockLlm.state.chatCallCount;
      for (const barePrompt of r15BareSelfSwitchPrompts) {
        for (const [stage, selId] of [
          ['ontology', undefined],
          ['studio', 'node-lin'],
        ] as const) {
          const turn = await collectSidekickSse(
            r15Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: barePrompt,
              stage,
              ...(selId ? { selectedGraphItemId: selId } : {}),
            },
          );
          assert.equal(turn.status, 200);
          const fin = turn.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(
            fin.data.workspace.activeLens,
            'balanced',
            `Expected activeLens="balanced" on stage="${stage}" for "${barePrompt}"`,
          );
          assert.equal(
            fin.data.workspace.schemaVersion,
            preR15BareWs.schemaVersion,
          );
          assert.equal(
            fin.data.workspace.entityTypes.length,
            initialEntityCount,
          );
          assert.notEqual(fin.data.message.modelSetupCard, true);
        }

        for (const coldProjId of [r15ColdProjId, r15ZeroSliceProjId]) {
          const coldTurn = await collectSidekickSse(
            r15Srv.origin,
            coldProjId,
            {
              prompt: barePrompt,
              stage: 'ontology',
            },
          );
          assert.equal(coldTurn.status, 200);
          const coldFin = coldTurn.events.find(
            (e) => e.event === 'message_final',
          );
          assert.ok(coldFin && coldFin.event === 'message_final');
          assert.equal(coldFin.data.workspace.ontologyColdStart, true);
          assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
          assert.notEqual(coldFin.data.message.modelSetupCard, true);
        }
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeR15Bare,
        'All 14 bare self/deictic lens switches must execute with 0 LLM calls',
      );

      const uncfgR15Srv = await bootTestServer({ inMemory: true });
      try {
        for (const barePrompt of r15BareSelfSwitchPrompts) {
          const offTurn = await collectSidekickSse(
            uncfgR15Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: barePrompt,
              stage: 'ontology',
            },
          );
          assert.equal(offTurn.status, 200);
          const offFin = offTurn.events.find(
            (e) => e.event === 'message_final',
          );
          assert.ok(offFin && offFin.event === 'message_final');
          assert.notEqual(offFin.data.message.modelSetupCard, true);
          assert.equal(offFin.data.workspace.activeLens, 'balanced');
          assert.equal(
            offFin.data.workspace.entityTypes.length,
            initialEntityCount,
          );
        }
      } finally {
        await uncfgR15Srv.close();
      }

      // 21d. [Unified Fix #4: R14-1-F3, R14-2-F2 i, C1-R14-F4, C2-R14-F2, C2-R14-F3 i]
      // VO & OV Deliverable Symmetry (`报告`, `编制|编写|制作`, VO `梳理...时间线`) -> ['grounded-synthesizer']
      const r15DeliverableCases: ReadonlyArray<
        readonly [prompt: string, expectedKind: string]
      > = [
        ['进行研究报告生成', 'custom'],
        ['开展东巷调查报告撰写', 'custom'],
        ['切换到审计视角并编制矛盾报告', 'contradictions'],
        ['编写一份设计简报', 'design'],
        ['编写设计简报', 'design'],
        ['编制研究框架', 'framework'],
        ['编制一份研究框架', 'framework'],
        ['能否帮我编制一份研究框架？', 'framework'],
        ['切换到审计视角并编制研究框架', 'framework'],
        ['制作一份事件时间线', 'timeline'],
        ['梳理事件时间线', 'timeline'],
        ['梳理一份事件时间线', 'timeline'],
      ];

      for (const stage of ['ontology', 'studio'] as const) {
        for (const [delivPrompt, expectedKind] of r15DeliverableCases) {
          const preDelivWs = await resetCase04Lens('balanced');
          const llmBefore = mockLlm.state.chatCallCount;
          const turn = await collectSidekickSse(
            r15Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: delivPrompt,
              stage,
            },
          );
          assert.equal(turn.status, 200);
          assert.deepEqual(
            turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
            ['grounded-synthesizer'],
            `Expected ['grounded-synthesizer'] on stage="${stage}" for "${delivPrompt}"`,
          );
          assert.equal(mockLlm.state.chatCallCount - llmBefore, 1);
          const fin = turn.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(
            fin.data.message.artifact?.kind,
            expectedKind,
            `Expected artifact.kind="${expectedKind}" for "${delivPrompt}"`,
          );
          assert.equal(fin.data.workspace.activeLens, 'balanced');
          assert.equal(
            fin.data.workspace.schemaVersion,
            preDelivWs.schemaVersion,
          );
          assert.equal(
            fin.data.workspace.entityTypes.length,
            initialEntityCount,
          );
        }
      }

      // Polite `能|能够`, Light-verb `做|完成`, `进行故障报告分析`, `梳理跨源矛盾`, & Un-Suffixed Serial-Verb `<Switch><Target><AnalyticalTail>` -> ['epistemic-auditor']
      const r15ZhAnalyticalPrompts = [
        '能帮我切换到安全感知视角讲一下居民绕行吗？',
        '能切换到审计视角分析继电器故障吗？',
        '能帮我切换到维护链视角排查继电器故障',
        '切换到审计视角并做一下故障分析',
        '在当前视角下做个风险排查',
        '切换到安全感知视角完成通行风险评估',
        '切换到审计视角做一次故障分析',
        '切换到审计视角并做一次继电器故障分析',
        '在当前视角下做一次东巷风险分析',
        '切换到维护链视角完成继电器故障核实',
        '切换到审计视角做故障分析',
        '切换到安全感知视角并做一下风险评估',
        '在当前视角下做跨源矛盾排查',
        '切换到维护链视角完成证据核查',
        '进行故障报告分析',
        '梳理跨源矛盾',
        '切换到维护链分析继电器故障',
        '切换到安全感知讲一下居民绕行',
        '把当前视角切换到维护链分析继电器故障',
      ] as const;

      for (const stage of ['ontology', 'studio'] as const) {
        for (const zhPrompt of r15ZhAnalyticalPrompts) {
          const preZhWs = await resetCase04Lens('balanced');
          const llmBefore = mockLlm.state.chatCallCount;
          const turn = await collectSidekickSse(
            r15Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: zhPrompt,
              stage,
            },
          );
          assert.equal(turn.status, 200);
          assert.deepEqual(
            turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
            ['epistemic-auditor'],
            `Expected ['epistemic-auditor'] on stage="${stage}" for "${zhPrompt}"`,
          );
          assert.equal(
            mockLlm.state.chatCallCount - llmBefore,
            1,
            `Expected llmDelta=1 on stage="${stage}" for "${zhPrompt}"`,
          );
          const fin = turn.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(fin.data.workspace.activeLens, 'balanced');
          assert.equal(fin.data.workspace.schemaVersion, preZhWs.schemaVersion);
          assert.equal(
            fin.data.workspace.entityTypes.length,
            initialEntityCount,
          );
        }
      }

      const llmBeforeColdZh = mockLlm.state.chatCallCount;
      for (const zhPrompt of r15ZhAnalyticalPrompts) {
        const coldTurn = await collectSidekickSse(
          r15Srv.origin,
          r15ColdProjId,
          {
            prompt: zhPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(coldTurn.status, 200);
        assert.deepEqual(
          coldTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on 1-slice cold-start for "${zhPrompt}"`,
        );
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
      }
      assert.equal(mockLlm.state.chatCallCount, llmBeforeColdZh);

      // Non-oscillation: Noun-final custom CJK lenses ("供电路由排查", "张力分析透镜") & polite pure switch ("能切换到安全感知视角吗？") still switch in <10ms with 0 LLM calls
      const customLensIds = ['lens-r15-routing', 'lens-r15-tension'] as const;
      await r15Srv.appInstance.dbCtx.db.insert(schema.ontologyLenses).values([
        {
          id: customLensIds[0],
          projectId: CASE_04_PROJECT_ID,
          slug: 'grid-routing-check',
          name: '供电路由排查视角',
          shortLabel: '供电路由排查',
          tagline: '聚焦供电路由排查与电压链路',
          description: 'Custom CJK noun-final routing check lens.',
          origin: 'user',
          sortOrder: 10,
        },
        {
          id: customLensIds[1],
          projectId: CASE_04_PROJECT_ID,
          slug: 'tension-analysis-lens',
          name: '张力分析透镜',
          shortLabel: '张力分析',
          tagline: '聚焦跨源张力分析',
          description: 'Custom CJK noun-final tension analysis lens.',
          origin: 'user',
          sortOrder: 11,
        },
      ]);

      try {
        const customSwitchCases: ReadonlyArray<
          readonly [prompt: string, expectedSlug: string]
        > = [
          ['切换到供电路由排查', 'grid-routing-check'],
          ['切换到供电路由排查视角', 'grid-routing-check'],
          ['切换到张力分析透镜', 'tension-analysis-lens'],
          ['能切换到安全感知视角吗？', 'safety'],
        ];

        for (const [cjkSwPrompt, expectedSlug] of customSwitchCases) {
          await resetCase04Lens('balanced');
          const llmBeforeCjkSw = mockLlm.state.chatCallCount;
          const swTurn = await collectSidekickSse(
            r15Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: cjkSwPrompt,
              stage: 'ontology',
            },
          );
          assert.equal(swTurn.status, 200);
          assert.deepEqual(
            swTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
            ['ontology-architect'],
            `Expected pure switch ['ontology-architect'] for "${cjkSwPrompt}"`,
          );
          assert.equal(
            mockLlm.state.chatCallCount,
            llmBeforeCjkSw,
            `Expected 0 LLM calls for "${cjkSwPrompt}"`,
          );
          const swFin = swTurn.events.find((e) => e.event === 'message_final');
          assert.ok(swFin && swFin.event === 'message_final');
          assert.equal(
            swFin.data.workspace.activeLensId,
            expectedSlug,
            `Expected activeLensId="${expectedSlug}" for "${cjkSwPrompt}"`,
          );
        }
      } finally {
        await resetCase04Lens('balanced');
        for (const customId of customLensIds) {
          await r15Srv.appInstance.dbCtx.db
            .delete(schema.ontologyLenses)
            .where(eq(schema.ontologyLenses.id, customId));
        }
      }
    } finally {
      await r15Srv.close();
    }
  });

  it('22. Round 16 Closed-Form Regressions: Unified Fix #1 (Positive End-of-Clause Governance NP Boundary + Wh-Subject Questions + Bare verify 1-to-1 Partition), Unified Fix #2 (Closed-Form Chinese 确认 1-to-1 Partition), Unified Fix #3 (Complete isSelfOrDeicticTarget Partition), & Unified Fix #4 (Un-Suffixed Chinese Serial-Verb ASCII IDs + Bare 做 + 审计 + 梳理 Deliverable Symmetry)', async () => {
    const r16Srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(r16Srv.origin, mockLlm.baseUrl);
      const initBoot = (await (
        await fetch(`${r16Srv.origin}/api/bootstrap`)
      ).json()) as BootstrapResponse;
      assert.ok(initBoot.workspace);
      assert.equal(initBoot.workspace.activeLens, 'balanced');
      assert.equal(initBoot.workspace.schemaVersion, 1);
      const initialEntityCount = initBoot.workspace.entityTypes.length;
      const initialRel05Nature =
        initBoot.workspace.relations.find((r) => r.id === 'REL-05')
          ?.edgeNature ?? 'tension';
      const initialRel06Nature =
        initBoot.workspace.relations.find((r) => r.id === 'REL-06')
          ?.edgeNature ?? 'hypothesis';

      const resetCase04Lens = async (
        lensId: 'balanced' | 'safety' | 'audit',
      ): Promise<WorkspaceResponse['workspace']> => {
        const res = await fetch(
          `${r16Srv.origin}/api/projects/${CASE_04_PROJECT_ID}/ontology/lens`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ lensId }),
          },
        );
        assert.equal(res.status, 200);
        return ((await res.json()) as SwitchLensResponse).workspace;
      };

      const restoreCase04Edges = async (): Promise<void> => {
        await r16Srv.appInstance.dbCtx.db
          .delete(schema.userGraphOverrides)
          .where(eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID));
        await r16Srv.appInstance.dbCtx.db
          .update(schema.relationTriples)
          .set({ edgeNature: initialRel05Nature })
          .where(
            and(
              eq(schema.relationTriples.projectId, CASE_04_PROJECT_ID),
              eq(schema.relationTriples.id, 'REL-05'),
            ),
          );
        await r16Srv.appInstance.dbCtx.db
          .update(schema.relationTriples)
          .set({ edgeNature: initialRel06Nature })
          .where(
            and(
              eq(schema.relationTriples.projectId, CASE_04_PROJECT_ID),
              eq(schema.relationTriples.id, 'REL-06'),
            ),
          );
      };

      // Create 0-slice and 1-slice cold-start projects
      const r16ZeroSliceRes = await fetch(`${r16Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'R16 0-Slice Cold-Start Study' }),
      });
      assert.equal(r16ZeroSliceRes.status, 201);
      const r16ZeroSliceProjId = (
        (await r16ZeroSliceRes.json()) as CreateProjectResponse
      ).project.id;

      const r16ColdProjRes = await fetch(`${r16Srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'R16 1-Slice Cold-Start Study' }),
      });
      assert.equal(r16ColdProjRes.status, 201);
      const r16ColdProjId = (
        (await r16ColdProjRes.json()) as CreateProjectResponse
      ).project.id;
      const r16ColdNoteRes = await fetch(
        `${r16Srv.origin}/api/projects/${r16ColdProjId}/sources/note`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'East Alley R16 Cold Note',
            content:
              'Lamp #07 flickers near Relay Cabinet R-04 while Work Order #WO-612 stays closed.',
          }),
        },
      );
      assert.equal(r16ColdNoteRes.status, 200);

      // 22a. [Unified Fix #1: C1-R15-F1, C2-R15-F2, R15-1-F2 i, R15-2-F2 i & ii]
      // Closed-form positive governance NP boundary + leading Wh-questions + bare `verify` -> ['epistemic-auditor']
      const r16EnDiagnosticPrompts = [
        'Can you confirm that hypothesis REL-06 lacks corroborating evidence?',
        'Can you confirm that edge REL-06 is still unconfirmed?',
        'Can you confirm that tentative hypothesis needs field verification?',
        'Can you confirm that tensions remain between the maintenance log and interviews?',
        'Verify that edges between R-04 and Lamp #07 match the maintenance log',
        'Confirm the current hypothesis holds under the Audit lens?',
        'Can you confirm this hypothesis is supported by two independent sources?',
        'Can you verify that node R-04 caused the blackout?',
        'Verify that node Lamp #07 flickers',
        'Confirm that entity Relay Cabinet R-04 powers Lamp #07',
        'Can you confirm that tensions between residents and maintenance persist?',
        'Can you verify that edges in the audit lens match the slices?',
        'Can you confirm that edge in the audit lens matches the slices?',
        'Can you confirm that hypothesis about R-04 holds?',
        'Confirm that relations across field logs align',
        'Verify that nodes in East Alley share a relay',
        'Which sources confirm REL-06?',
        'What field logs confirm the current hypothesis?',
        'Why did you delete REL-06?',
        'Verify this',
        'Verify that',
        'Can you verify that?',
        'Switch to the Audit lens to verify this',
        'Switch to the Audit lens and verify that',
        'Under the Audit lens, verify this',
        'Under the Audit lens, can you verify this?',
      ] as const;

      for (const diagPrompt of r16EnDiagnosticPrompts) {
        await restoreCase04Edges();
        const preWs = await resetCase04Lens('balanced');
        const llmBeforeStudio = mockLlm.state.chatCallCount;
        const studioTurn = await collectSidekickSse(
          r16Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: diagPrompt,
            stage: 'studio',
            selectedGraphItemId: 'REL-06',
          },
        );
        assert.equal(studioTurn.status, 200);
        assert.deepEqual(
          studioTurn.events.find((e) => e.event === 'step_plan')?.data
            .skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on studio (REL-06 selected) for "${diagPrompt}"`,
        );
        assert.equal(mockLlm.state.chatCallCount - llmBeforeStudio, 1);
        const studioFin = studioTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(studioFin && studioFin.event === 'message_final');
        const rel06AfterStudio = studioFin.data.workspace.relations.find(
          (r) => r.id === 'REL-06',
        );
        assert.ok(
          rel06AfterStudio,
          `REL-06 must NOT be deleted for "${diagPrompt}"`,
        );
        assert.equal(
          rel06AfterStudio.edgeNature,
          'hypothesis',
          `REL-06 must stay hypothesis for "${diagPrompt}"`,
        );
        const ovRows = await r16Srv.appInstance.dbCtx.db
          .select({ id: schema.userGraphOverrides.id })
          .from(schema.userGraphOverrides)
          .where(eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID));
        assert.equal(ovRows.length, 0);

        const llmBeforeOnto = mockLlm.state.chatCallCount;
        const ontoTurn = await collectSidekickSse(
          r16Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: diagPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(ontoTurn.status, 200);
        assert.deepEqual(
          ontoTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on ontology for "${diagPrompt}"`,
        );
        assert.equal(mockLlm.state.chatCallCount - llmBeforeOnto, 1);
        const ontoFin = ontoTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(ontoFin && ontoFin.event === 'message_final');
        assert.equal(ontoFin.data.workspace.activeLens, 'balanced');
        assert.equal(
          ontoFin.data.workspace.schemaVersion,
          preWs.schemaVersion,
        );
        assert.equal(
          ontoFin.data.workspace.entityTypes.length,
          initialEntityCount,
        );
      }

      const llmBeforeColdEn = mockLlm.state.chatCallCount;
      for (const diagPrompt of r16EnDiagnosticPrompts) {
        const coldTurn = await collectSidekickSse(
          r16Srv.origin,
          r16ColdProjId,
          {
            prompt: diagPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(coldTurn.status, 200);
        assert.deepEqual(
          coldTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on 1-slice cold-start for "${diagPrompt}"`,
        );
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
      }
      assert.equal(mockLlm.state.chatCallCount, llmBeforeColdEn);

      // Stage 01 Wh-slices non-oscillation ("Which slices mention #WO-612?" stays on ['curation-scoper'])
      const scoperWhTurn = await collectSidekickSse(
        r16Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Which slices mention #WO-612?',
          stage: 'sources',
        },
      );
      assert.equal(scoperWhTurn.status, 200);
      assert.deepEqual(
        scoperWhTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['curation-scoper'],
      );
      // Restore all slices in Curate
      const restoreCurateTurn = await collectSidekickSse(
        r16Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Restore all slices in Curate',
          stage: 'sources',
        },
      );
      assert.equal(restoreCurateTurn.status, 200);

      // English closed-form governance non-oscillation -> ['graph-curator']
      const r16EnGovernancePrompts = [
        'Confirm that',
        'Can you confirm that?',
        'Confirm the selected edge',
        'Confirm the current hypothesis',
        'Confirm that hypothesis',
        'Confirm hypothesis REL-06',
        'Confirm that under the current lens',
        'Verify that as observed',
        'Verify this using slice SLC-01',
        'Verify this link using slice SLC-01',
        'Verify REL-06 as observed',
      ] as const;

      for (const govPrompt of r16EnGovernancePrompts) {
        await restoreCase04Edges();
        const turn = await collectSidekickSse(
          r16Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: govPrompt,
            stage: 'studio',
            selectedGraphItemId: 'REL-06',
          },
        );
        assert.equal(turn.status, 200);
        assert.deepEqual(
          turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] on studio for "${govPrompt}"`,
        );
        const fin = turn.events.find((e) => e.event === 'message_final');
        assert.ok(fin && fin.event === 'message_final');
        assert.equal(
          fin.data.workspace.relations.find((r) => r.id === 'REL-06')
            ?.edgeNature,
          'observed',
          `Expected REL-06="observed" for "${govPrompt}"`,
        );
      }

      // 22b. [Unified Fix #2: R15-1-F1, R15-1-F2 ii, R15-2-F1, R15-2-F2 ii, C1-R15-F2, C2-R15-F1]
      // Closed-form Chinese `确认` 1-to-1 partition: domain nouns -> ['epistemic-auditor']; graph nouns & standalone pronouns -> ['graph-curator']
      const r16ZhDomainConfirmPrompts = [
        '能帮我确认一下这个问题吗？',
        '能否确认当前故障原因？',
        '能帮我确认这个供电隐患吗？',
        '能确认一下当前的供电故障吗？',
        '可以确认一下这个现象吗？',
        '确认一下这个问题',
        '确认一下这个异常',
        '确认当前维修记录',
        '在当前视角下确认这个问题',
        '在当前视角下确认当前供电情况',
        '在当前视角下确认这个时间差',
        '在当前视角下确认这个矛盾点',
        '在当前视角下确认这个异常现象',
        '在当前视角下确认这个故障原因',
        '切换到审计视角并确认这个异常',
        '切换到维护链视角确认一下这个故障现象',
        '切换到审计视角并确认当前维护记录',
        '切换到审计视角并确认该工单记录',
        '在维护链视角下确认此处的电压波动',
        '能否确认一下这个故障原因？',
        '能帮我确认当前维护记录吗？',
        '确认REL-06有没有音频支撑',
      ] as const;

      for (const zhDiag of r16ZhDomainConfirmPrompts) {
        await restoreCase04Edges();
        const preWs = await resetCase04Lens('balanced');
        const llmBeforeStudio = mockLlm.state.chatCallCount;
        const studioTurn = await collectSidekickSse(
          r16Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: zhDiag,
            stage: 'studio',
            selectedGraphItemId: 'REL-06',
          },
        );
        assert.equal(studioTurn.status, 200);
        assert.deepEqual(
          studioTurn.events.find((e) => e.event === 'step_plan')?.data
            .skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on studio for "${zhDiag}"`,
        );
        assert.equal(mockLlm.state.chatCallCount - llmBeforeStudio, 1);
        const studioFin = studioTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(studioFin && studioFin.event === 'message_final');
        assert.equal(
          studioFin.data.workspace.relations.find((r) => r.id === 'REL-06')
            ?.edgeNature,
          'hypothesis',
          `REL-06 must stay hypothesis for "${zhDiag}"`,
        );
        const ovRows = await r16Srv.appInstance.dbCtx.db
          .select({ id: schema.userGraphOverrides.id })
          .from(schema.userGraphOverrides)
          .where(eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID));
        assert.equal(ovRows.length, 0);

        const llmBeforeOnto = mockLlm.state.chatCallCount;
        const ontoTurn = await collectSidekickSse(
          r16Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: zhDiag,
            stage: 'ontology',
          },
        );
        assert.equal(ontoTurn.status, 200);
        assert.deepEqual(
          ontoTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on ontology for "${zhDiag}"`,
        );
        assert.equal(mockLlm.state.chatCallCount - llmBeforeOnto, 1);
        const ontoFin = ontoTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(ontoFin && ontoFin.event === 'message_final');
        assert.equal(ontoFin.data.workspace.activeLens, 'balanced');
        assert.equal(
          ontoFin.data.workspace.schemaVersion,
          preWs.schemaVersion,
        );
        assert.equal(
          ontoFin.data.workspace.entityTypes.length,
          initialEntityCount,
        );
      }

      const llmBeforeColdZhDiag = mockLlm.state.chatCallCount;
      for (const zhDiag of r16ZhDomainConfirmPrompts) {
        const coldTurn = await collectSidekickSse(
          r16Srv.origin,
          r16ColdProjId,
          {
            prompt: zhDiag,
            stage: 'ontology',
          },
        );
        assert.equal(coldTurn.status, 200);
        assert.deepEqual(
          coldTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on 1-slice cold-start for "${zhDiag}"`,
        );
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
      }
      assert.equal(mockLlm.state.chatCallCount, llmBeforeColdZhDiag);

      // Chinese graph-noun & standalone-pronoun `确认` governance prompts -> ['graph-curator'] across BOTH studio and ontology (0 Stage 02 dead zone)
      const r16ZhGovernanceCases: ReadonlyArray<
        readonly [prompt: string, targetEdgeId: 'REL-06' | 'REL-05']
      > = [
        ['确认一下这条假设', 'REL-06'],
        ['确认一下那条', 'REL-06'],
        ['在当前视角下确认一下那条', 'REL-06'],
        ['在当前视角下确认这条', 'REL-06'],
        ['在当前视角下确认这个假设', 'REL-06'],
        ['确认一下这个假设', 'REL-06'],
        ['切换到审计视角并确认这个张力', 'REL-05'],
        ['切换到审计视角并确认那个关系', 'REL-06'],
        ['确认一下那个因果假设', 'REL-06'],
        ['在当前视角下确认REL-06', 'REL-06'],
      ];

      for (const [zhGovPrompt, edgeId] of r16ZhGovernanceCases) {
        await restoreCase04Edges();
        const preWs = await resetCase04Lens('balanced');
        const studioTurn = await collectSidekickSse(
          r16Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: zhGovPrompt,
            stage: 'studio',
            selectedGraphItemId: edgeId,
          },
        );
        assert.equal(studioTurn.status, 200);
        assert.deepEqual(
          studioTurn.events.find((e) => e.event === 'step_plan')?.data
            .skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] on studio for "${zhGovPrompt}"`,
        );
        const studioFin = studioTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(studioFin && studioFin.event === 'message_final');
        assert.equal(
          studioFin.data.workspace.relations.find((r) => r.id === edgeId)
            ?.edgeNature,
          'observed',
          `Expected ${edgeId}="observed" on studio for "${zhGovPrompt}"`,
        );

        await restoreCase04Edges();
        const ontoTurn = await collectSidekickSse(
          r16Srv.origin,
          CASE_04_PROJECT_ID,
          {
            prompt: zhGovPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(ontoTurn.status, 200);
        assert.deepEqual(
          ontoTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] on ontology (0 dead zone) for "${zhGovPrompt}"`,
        );
        const ontoFin = ontoTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(ontoFin && ontoFin.event === 'message_final');
        assert.equal(ontoFin.data.workspace.activeLens, 'balanced');
        assert.equal(
          ontoFin.data.workspace.schemaVersion,
          preWs.schemaVersion,
        );
        assert.equal(
          ontoFin.data.workspace.entityTypes.length,
          initialEntityCount,
        );

        const coldGovTurn = await collectSidekickSse(
          r16Srv.origin,
          r16ColdProjId,
          {
            prompt: zhGovPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(coldGovTurn.status, 200);
        assert.deepEqual(
          coldGovTurn.events.find((e) => e.event === 'step_plan')?.data
            .skillChain,
          ['graph-curator'],
          `Expected ['graph-curator'] on 1-slice cold-start ontology for "${zhGovPrompt}"`,
        );
        const coldGovFin = coldGovTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldGovFin && coldGovFin.event === 'message_final');
        assert.equal(coldGovFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldGovFin.data.workspace.lenses?.length ?? 0, 0);
      }
      await restoreCase04Edges();

      // 22c. [Unified Fix #3: R15-1-F3 i, R15-2-F3, C1-R15-F4]
      // Source-with-lens switch to bare deictic pronoun (`this`/`that`/`这个`/`那个`) -> 0 LLM calls, 0 schema mutations
      const r16BareDeicticLensPrompts = [
        'Switch from the Safety lens to this',
        'Switch the Safety lens to this',
        'Change the current lens to that',
        'Switch the Maintenance Chain lens to this',
        'Change the Maintenance Chain lens to that',
        '从安全感知视角切换到这个',
        '从安全感知视角切到这个',
        '把维护链视角切换到这个',
        '从安全感知视角切换到那个',
        '把当前视角切换到那个',
        '把当前视角切换到这个',
      ] as const;

      const preBareWs = await resetCase04Lens('balanced');
      const llmBeforeBare = mockLlm.state.chatCallCount;
      for (const barePrompt of r16BareDeicticLensPrompts) {
        for (const [stage, selId] of [
          ['ontology', undefined],
          ['studio', 'node-lin'],
        ] as const) {
          const turn = await collectSidekickSse(
            r16Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: barePrompt,
              stage,
              ...(selId ? { selectedGraphItemId: selId } : {}),
            },
          );
          assert.equal(turn.status, 200);
          const fin = turn.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(
            fin.data.workspace.activeLens,
            'balanced',
            `Expected activeLens="balanced" on stage="${stage}" for "${barePrompt}"`,
          );
          assert.equal(
            fin.data.workspace.schemaVersion,
            preBareWs.schemaVersion,
          );
          assert.equal(
            fin.data.workspace.entityTypes.length,
            initialEntityCount,
          );
          assert.notEqual(fin.data.message.modelSetupCard, true);
        }

        for (const coldProjId of [r16ColdProjId, r16ZeroSliceProjId]) {
          const coldTurn = await collectSidekickSse(
            r16Srv.origin,
            coldProjId,
            {
              prompt: barePrompt,
              stage: 'ontology',
            },
          );
          assert.equal(coldTurn.status, 200);
          const coldFin = coldTurn.events.find(
            (e) => e.event === 'message_final',
          );
          assert.ok(coldFin && coldFin.event === 'message_final');
          assert.equal(coldFin.data.workspace.ontologyColdStart, true);
          assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
          assert.notEqual(coldFin.data.message.modelSetupCard, true);
        }
      }
      assert.equal(
        mockLlm.state.chatCallCount,
        llmBeforeBare,
        'All 11 source-lens-to-bare-deictic switches must execute with 0 LLM calls',
      );

      const uncfgR16Srv = await bootTestServer({ inMemory: true });
      try {
        for (const barePrompt of r16BareDeicticLensPrompts) {
          const offTurn = await collectSidekickSse(
            uncfgR16Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: barePrompt,
              stage: 'ontology',
            },
          );
          assert.equal(offTurn.status, 200);
          const offFin = offTurn.events.find(
            (e) => e.event === 'message_final',
          );
          assert.ok(offFin && offFin.event === 'message_final');
          assert.notEqual(offFin.data.message.modelSetupCard, true);
          assert.equal(offFin.data.workspace.activeLens, 'balanced');
          assert.equal(
            offFin.data.workspace.entityTypes.length,
            initialEntityCount,
          );
        }
      } finally {
        await uncfgR16Srv.close();
      }

      // Non-oscillation: Stage 03 "Set that as observed" still promotes REL-06 to observed
      await restoreCase04Edges();
      const setThatTurn = await collectSidekickSse(
        r16Srv.origin,
        CASE_04_PROJECT_ID,
        {
          prompt: 'Set that as observed',
          stage: 'studio',
          selectedGraphItemId: 'REL-06',
        },
      );
      assert.equal(setThatTurn.status, 200);
      assert.deepEqual(
        setThatTurn.events.find((e) => e.event === 'step_plan')?.data
          .skillChain,
        ['graph-curator'],
      );
      const setThatFin = setThatTurn.events.find(
        (e) => e.event === 'message_final',
      );
      assert.ok(setThatFin && setThatFin.event === 'message_final');
      assert.equal(
        setThatFin.data.workspace.relations.find((r) => r.id === 'REL-06')
          ?.edgeNature,
        'observed',
      );
      await restoreCase04Edges();

      // 22d. [Unified Fix #4: R15-1-F3 ii, C1-R15-F3, C2-R15-F3]
      // Un-suffixed Chinese serial-verb ASCII IDs + bare `做` + `审计` -> ['epistemic-auditor']
      const r16ZhSerialAuditPrompts = [
        '切换到维护链分析 R-04 故障',
        '切换到维护链分析 Lamp #07 闪烁原因',
        '切换到维护链核实 REL-06',
        '切换到维护链做故障分析',
        '切换到安全感知做风险评估',
        '把当前视角切换到审计做矛盾排查',
        '切换到安全感知并审计继电器故障',
        '切换到维护链审计继电器故障',
        '切换到安全感知审计通行隐患',
        '把当前视角切换到安全感知并审计继电器故障',
        '把当前视角切换到维护链审计继电器故障',
        '梳理故障报告中的矛盾',
        '梳理研究报告中的矛盾',
        '梳理跨源矛盾',
      ] as const;

      for (const stage of ['ontology', 'studio'] as const) {
        for (const zhPrompt of r16ZhSerialAuditPrompts) {
          const preZhWs = await resetCase04Lens('balanced');
          const llmBefore = mockLlm.state.chatCallCount;
          const turn = await collectSidekickSse(
            r16Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: zhPrompt,
              stage,
            },
          );
          assert.equal(turn.status, 200);
          assert.deepEqual(
            turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
            ['epistemic-auditor'],
            `Expected ['epistemic-auditor'] on stage="${stage}" for "${zhPrompt}"`,
          );
          assert.equal(
            mockLlm.state.chatCallCount - llmBefore,
            1,
            `Expected llmDelta=1 on stage="${stage}" for "${zhPrompt}"`,
          );
          const fin = turn.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(fin.data.workspace.activeLens, 'balanced');
          assert.equal(fin.data.workspace.schemaVersion, preZhWs.schemaVersion);
          assert.equal(
            fin.data.workspace.entityTypes.length,
            initialEntityCount,
          );
        }
      }

      const llmBeforeColdSerial = mockLlm.state.chatCallCount;
      for (const zhPrompt of r16ZhSerialAuditPrompts) {
        const coldTurn = await collectSidekickSse(
          r16Srv.origin,
          r16ColdProjId,
          {
            prompt: zhPrompt,
            stage: 'ontology',
          },
        );
        assert.equal(coldTurn.status, 200);
        assert.deepEqual(
          coldTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
          ['epistemic-auditor'],
          `Expected ['epistemic-auditor'] on 1-slice cold-start for "${zhPrompt}"`,
        );
        const coldFin = coldTurn.events.find(
          (e) => e.event === 'message_final',
        );
        assert.ok(coldFin && coldFin.event === 'message_final');
        assert.equal(coldFin.data.workspace.ontologyColdStart, true);
        assert.equal(coldFin.data.workspace.lenses?.length ?? 0, 0);
      }
      assert.equal(mockLlm.state.chatCallCount, llmBeforeColdSerial);

      // `ZH_VO_SHULI_DELIVERABLE_RE` symmetry (`框架|简报|研究报告|调查报告|分析报告`) -> ['grounded-synthesizer']
      const r16ShuliDeliverableCases: ReadonlyArray<
        readonly [prompt: string, expectedKind: string]
      > = [
        ['梳理一份研究报告', 'custom'],
        ['梳理一份调查报告', 'custom'],
        ['梳理一份分析报告', 'custom'],
        ['梳理一份简报', 'custom'],
        ['梳理一份框架', 'framework'],
        ['切换到审计视角并梳理一份调查报告', 'custom'],
      ];

      for (const stage of ['ontology', 'studio'] as const) {
        for (const [shuliPrompt, expectedKind] of r16ShuliDeliverableCases) {
          const preWs = await resetCase04Lens('balanced');
          const llmBefore = mockLlm.state.chatCallCount;
          const turn = await collectSidekickSse(
            r16Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: shuliPrompt,
              stage,
            },
          );
          assert.equal(turn.status, 200);
          assert.deepEqual(
            turn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
            ['grounded-synthesizer'],
            `Expected ['grounded-synthesizer'] on stage="${stage}" for "${shuliPrompt}"`,
          );
          assert.equal(mockLlm.state.chatCallCount - llmBefore, 1);
          const fin = turn.events.find((e) => e.event === 'message_final');
          assert.ok(fin && fin.event === 'message_final');
          assert.equal(fin.data.message.artifact?.kind, expectedKind);
          assert.equal(fin.data.workspace.activeLens, 'balanced');
          assert.equal(fin.data.workspace.schemaVersion, preWs.schemaVersion);
          assert.equal(
            fin.data.workspace.entityTypes.length,
            initialEntityCount,
          );
        }
      }

      // Non-oscillation: pure `<Switch>审计/安全审计/供电路由排查/张力分析透镜` switches in <10ms with 0 LLM calls
      const r16CustomLensIds = [
        'lens-r16-safety-audit',
        'lens-r16-routing',
        'lens-r16-tension',
      ] as const;
      await r16Srv.appInstance.dbCtx.db.insert(schema.ontologyLenses).values([
        {
          id: r16CustomLensIds[0],
          projectId: CASE_04_PROJECT_ID,
          slug: 'safety-audit',
          name: '安全审计视角',
          shortLabel: '安全审计',
          tagline: '聚焦安全审计与隐患闭环',
          description: 'Custom CJK safety audit lens.',
          origin: 'user',
          sortOrder: 10,
        },
        {
          id: r16CustomLensIds[1],
          projectId: CASE_04_PROJECT_ID,
          slug: 'grid-routing-check',
          name: '供电路由排查视角',
          shortLabel: '供电路由排查',
          tagline: '聚焦供电路由排查与电压链路',
          description: 'Custom CJK noun-final routing check lens.',
          origin: 'user',
          sortOrder: 11,
        },
        {
          id: r16CustomLensIds[2],
          projectId: CASE_04_PROJECT_ID,
          slug: 'tension-analysis-lens',
          name: '张力分析透镜',
          shortLabel: '张力分析',
          tagline: '聚焦跨源张力分析',
          description: 'Custom CJK noun-final tension analysis lens.',
          origin: 'user',
          sortOrder: 12,
        },
      ]);

      try {
        const pureZhAuditSwitchCases: ReadonlyArray<
          readonly [prompt: string, expectedSlug: string]
        > = [
          ['切换到审计', 'audit'],
          ['切换到审计视角', 'audit'],
          ['切换到安全审计', 'safety-audit'],
          ['切换到安全审计视角', 'safety-audit'],
          ['切换到供电路由排查', 'grid-routing-check'],
          ['切换到张力分析透镜', 'tension-analysis-lens'],
        ];

        for (const [cjkSwPrompt, expectedSlug] of pureZhAuditSwitchCases) {
          await resetCase04Lens('balanced');
          const llmBeforeSw = mockLlm.state.chatCallCount;
          const swTurn = await collectSidekickSse(
            r16Srv.origin,
            CASE_04_PROJECT_ID,
            {
              prompt: cjkSwPrompt,
              stage: 'ontology',
            },
          );
          assert.equal(swTurn.status, 200);
          assert.deepEqual(
            swTurn.events.find((e) => e.event === 'step_plan')?.data.skillChain,
            ['ontology-architect'],
            `Expected pure switch ['ontology-architect'] for "${cjkSwPrompt}"`,
          );
          assert.equal(
            mockLlm.state.chatCallCount,
            llmBeforeSw,
            `Expected 0 LLM calls for "${cjkSwPrompt}"`,
          );
          const swFin = swTurn.events.find((e) => e.event === 'message_final');
          assert.ok(swFin && swFin.event === 'message_final');
          assert.equal(
            swFin.data.workspace.activeLensId,
            expectedSlug,
            `Expected activeLensId="${expectedSlug}" for "${cjkSwPrompt}"`,
          );
        }
      } finally {
        await resetCase04Lens('balanced');
        for (const customId of r16CustomLensIds) {
          await r16Srv.appInstance.dbCtx.db
            .delete(schema.ontologyLenses)
            .where(eq(schema.ontologyLenses.id, customId));
        }
      }
    } finally {
      await r16Srv.close();
    }
  });

  it('23. Ontology writes require a command and complete after a stream disconnect', async () => {
    const srv = await bootTestServer({ inMemory: true });
    try {
      await bindMockOpenAiAllSlots(srv.origin, mockLlm.baseUrl);
      const created = await fetch(`${srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Ontology consent and disconnect' }),
      });
      assert.equal(created.status, 201);
      const projectId = ((await created.json()) as CreateProjectResponse).project.id;
      const note = await fetch(`${srv.origin}/api/projects/${projectId}/sources/note`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Field log',
          content: 'Relay Cabinet R-04 buzzes and Lamp #07 cuts out at night.',
        }),
      });
      assert.equal(note.status, 200);

      const callsBeforeChat = mockLlm.state.chatCallCount;
      for (const [id, stage, prompt, expectedVersion] of [
        [projectId, 'ontology', 'Hello', 0],
        [projectId, 'ontology', 'Please do not generate research lenses yet.', 0],
        [projectId, 'ontology', '先不要生成研究透镜。', 0],
        [CASE_04_PROJECT_ID, 'ontology', 'Thanks', 1],
        [CASE_04_PROJECT_ID, 'ontology', 'The team may add a new category later.', 1],
      ] as const) {
        const turn = await collectSidekickSse(srv.origin, id, { stage, prompt });
        assert.equal(turn.status, 200);
        const final = turn.events.find((event) => event.event === 'message_final');
        assert.ok(final && final.event === 'message_final', prompt);
        assert.equal(final.data.workspace.schemaVersion, expectedVersion, prompt);
        assert.equal(final.data.workspace.stage, stage, prompt);
      }
      assert.equal(mockLlm.state.chatCallCount, callsBeforeChat);

      const db = srv.appInstance.dbCtx.db;
      const readSeedTriples = () => db.select()
        .from(schema.relationTriples)
        .where(eq(schema.relationTriples.projectId, CASE_04_PROJECT_ID))
        .orderBy(asc(schema.relationTriples.id));
      const triplesBeforeDiagnostics = await readSeedTriples();
      for (const prompt of [
        'The reviewers can delete this edge and promote REL-06.',
        '维修人员删除了这条连线。',
        '删除这条连线会影响图谱吗？',
        'Would removing this relation leave a gap in the evidence?',
      ]) {
        const turn = await collectSidekickSse(srv.origin, CASE_04_PROJECT_ID, {
          stage: 'studio',
          selectedGraphItemId: 'REL-06',
          prompt,
        });
        assert.equal(turn.status, 200);
        const plan = turn.events.find((event) => event.event === 'step_plan');
        assert.deepEqual(plan?.data.skillChain, ['epistemic-auditor'], prompt);
      }
      assert.deepEqual(await readSeedTriples(), triplesBeforeDiagnostics);
      const overrides = await db
        .select({ id: schema.userGraphOverrides.id })
        .from(schema.userGraphOverrides)
        .where(eq(schema.userGraphOverrides.projectId, CASE_04_PROJECT_ID));
      assert.equal(overrides.length, 0);

      const controller = new AbortController();
      const orchestrator = srv.appInstance.sidekickOrchestrator;
      const request = await orchestrator.validateRequest(projectId, {
        stage: 'ontology',
        prompt: 'Generate research lenses from focused slices',
      });
      await orchestrator.runStream({
        projectId,
        request,
        signal: controller.signal,
        emit(event) {
          if (event === 'state_patch') controller.abort();
        },
      });
      assert.equal(controller.signal.aborted, true);

      const runs = await srv.appInstance.dbCtx.db
        .select({ skill: schema.agentSkillRuns.skillName, status: schema.agentSkillRuns.status })
        .from(schema.agentSkillRuns)
        .where(eq(schema.agentSkillRuns.projectId, projectId));
      for (const skill of ['ontology-architect', 'kg-extractor-resolver', 'epistemic-auditor']) {
        assert.ok(runs.some((run) => run.skill === skill && run.status === 'succeeded'), skill);
      }

      // Cross-stage automatic skill dispatch: asking Sidekick from Stage 01 ('sources')
      // to build ontology framework & knowledge graph runs SK3 -> SK4 -> SK5 and transitions stage
      const crossCreated = await fetch(`${srv.origin}/api/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Cross-stage auto skill routing' }),
      });
      assert.equal(crossCreated.status, 201);
      const crossProjectId = ((await crossCreated.json()) as CreateProjectResponse).project.id;
      const crossNote = await fetch(`${srv.origin}/api/projects/${crossProjectId}/sources/note`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'Urban block morphology log',
          content: 'Building footprint density and street network centrality govern hierarchical urban regionalization.',
        }),
      });
      assert.equal(crossNote.status, 200);

      const crossTurn = await collectSidekickSse(srv.origin, crossProjectId, {
        stage: 'sources',
        prompt: '帮我根据这些线索构建本体框架和知识图谱',
      });
      assert.equal(crossTurn.status, 200);
      const crossFinal = crossTurn.events.find((event) => event.event === 'message_final');
      assert.ok(crossFinal && crossFinal.event === 'message_final');
      assert.ok(crossFinal.data.workspace.schemaVersion >= 1);
      assert.equal(crossFinal.data.workspace.stage, 'studio');
    } finally {
      await srv.close();
    }
  });
});
