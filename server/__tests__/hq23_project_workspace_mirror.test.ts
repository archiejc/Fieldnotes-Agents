import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { createApp, type AppInstance } from '../app';
import { BOOTSTRAP_SQL } from '../db/bootstrapSql';
import { createDatabase, schema } from '../db/client';
import { computeBufferSha256 } from '../db/sourceLifecycle';
import { createSkillRegistry } from '../skills/registry';
import { createMultimodalSlicerSkill } from '../skills/multimodal-slicer/handler';
import { groundedSynthesizerSkill } from '../skills/grounded-synthesizer/handler';
import { eq, sql } from 'drizzle-orm';
import { isProjectWorkspaceDirSupported, createProjectMirrorService, DESKTOP_CLIENT_HEADER, DESKTOP_TOKEN_HEADER } from '../storage/projectMirror';
import type { BlobStorageAdapter } from '../storage/blobStorage';
import type { ModalityParserAdapter } from '../parsers/modalityParser';

const CREATED_TMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(`/tmp/fn-hq23-agy-${prefix}-`);
  CREATED_TMP_DIRS.push(dir);
  return dir;
}

after(() => {
  for (const dir of CREATED_TMP_DIRS) {
    try {
      fs.chmodSync(dir, 0o755);
    } catch { /* ignore */ }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
});

function makeValidPng(r: number, g: number, b: number, a = 255): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.byteLength, 0);
    const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(typeAndData) >>> 0, 0);
    return Buffer.concat([len, typeAndData, crcBuf]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const rawScanline = Buffer.from([0, r, g, b, a]);
  const idat = deflateSync(rawScanline);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}
const VALID_PNG_1X1 = makeValidPng(0, 0, 0, 255);
const VALID_PNG_1X1_RED = makeValidPng(255, 0, 0, 255);

function makeFakeParser(): ModalityParserAdapter {
  return {
    id: 'fake-hq23-parser',
    canParse: () => true,
    async parse(input) {
      const text = input.buffer
        ? (input.mimeType.startsWith('text/') ? input.buffer.toString('utf8') : `Parsed content for ${input.filename}`)
        : (input.textContent ?? '');
      const modality = input.modality ?? (input.mimeType.startsWith('image/') ? 'image' : 'document');
      return {
        modality,
        mimeType: input.mimeType,
        meta: 'Parsed test source',
        summary: `Summary for ${input.title || input.filename}`,
        dateRecorded: input.dateRecorded ?? '2026-12-21',
        durationSec: null,
        waveform: null,
        parserId: 'fake-hq23-parser',
        providerId: 'mock-prov',
        modelId: 'mock-model',
        anchors: [
          {
            id: `${input.sourceId}-ANC-1`,
            anchorKind: modality === 'image' ? 'image_region' : 'paragraph',
            pageNo: modality === 'document' ? 1 : null,
            locator: modality === 'image' ? 'region-1' : 'p.1',
            startSec: null,
            endSec: null,
            bboxJson: modality === 'image' ? { x: 0, y: 0, w: 1, h: 1 } : null,
            speaker: null,
            rawText: text.slice(0, 2000) || 'Sample text',
            structuredPayloadJson: null,
            sortOrder: 0,
          },
        ],
      };
    },
  };
}

function makeTestSkillRegistry() {
  return createSkillRegistry({
    'multimodal-slicer': createMultimodalSlicerSkill({ parser: makeFakeParser() }),
    'grounded-synthesizer': groundedSynthesizerSkill,
  });
}

async function startTestServer(appInstance: AppInstance): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(appInstance.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind test server');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await appInstance.close();
    },
  };
}

async function configureMockDeepReasoning(appInstance: AppInstance) {
  const mr = appInstance.modelRouter as unknown as {
    isSlotConfigured: (slot: string) => Promise<boolean>;
    getSlotProviderKind?: (slot: string) => Promise<string | null>;
    getOnboardingStatus: () => Promise<unknown>;
    embedTexts: (texts: string[]) => Promise<{ vectors: number[][]; modelId: string; embeddingSpaceId: string }>;
    generateStructured: (input: { schemaName: string; userPrompt: string }) => Promise<{ data: unknown; providerId: string; modelId: string }>;
  };
  mr.isSlotConfigured = async () => true;
  mr.getSlotProviderKind = async () => 'openai_compatible';
  mr.embedTexts = async (texts) => ({
    vectors: texts.map((_, i) => {
      const vec = new Array<number>(768).fill(0);
      vec[i % 768] = 1;
      return vec;
    }),
    modelId: 'mock-embed',
    embeddingSpaceId: 'mock-embed-768',
  });
  mr.generateStructured = async (input) => {
    if (input.schemaName === 'slice_extraction' || input.schemaName === 'multimodal_slice_extraction') {
      return {
        data: {
          summary: 'Mock slice summary',
          slices: [],
        },
        providerId: 'mock-prov',
        modelId: 'mock-model',
      };
    }
    if (input.schemaName === 'deliverable_synthesis') {
      const isExpand = input.userPrompt.includes('Expand framework report');
      return {
        data: {
          title: 'Alley Lighting Synthesis Report',
          sections: [
            {
              heading: 'Key Findings',
              takeaway: 'Empirical evidence confirms night lighting gaps.',
              body: 'Field evidence collected in the east alley consistently documents visibility drops after dusk.',
              citedNodeIds: [],
              citedEdgeIds: [],
            },
            {
              heading: 'Operational Context',
              takeaway: 'Maintenance scheduling drives observed outages.',
              body: 'Work-order timelines indicate delayed lamp replacement relative to pedestrian safety complaints.',
              citedNodeIds: [],
              citedEdgeIds: [],
            },
            ...(isExpand
              ? [
                  {
                    heading: 'Recommended Interventions',
                    takeaway: 'Prioritize relay inspection and evening lux patrols.',
                    body: 'Targeted electrical inspection of junction cabinets coupled with dusk visibility checks addresses the root gap.',
                    citedNodeIds: [],
                    citedEdgeIds: [],
                  },
                ]
              : []),
          ],
          evidenceGaps: [],
          replyText: isExpand
            ? 'Synthesized updated Alley Lighting Synthesis Report (v2).'
            : 'Synthesized Alley Lighting Synthesis Report (v1).',
        },
        providerId: 'mock-prov',
        modelId: 'mock-model',
      };
    }
    return { data: {}, providerId: 'mock-prov', modelId: 'mock-model' };
  };
}

const DESKTOP_HEADERS: Record<string, string> = {
  [DESKTOP_CLIENT_HEADER]: '1',
};

function desktopJsonHeaders(token?: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    [DESKTOP_CLIENT_HEADER]: '1',
    ...(token ? { [DESKTOP_TOKEN_HEADER]: token } : {}),
  };
}

function desktopHeaders(token?: string): Record<string, string> {
  return {
    [DESKTOP_CLIENT_HEADER]: '1',
    ...(token ? { [DESKTOP_TOKEN_HEADER]: token } : {}),
  };
}

async function createLocalHarness(opts?: {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  pgDataDir?: string;
  inMemory?: boolean;
  blobStorage?: BlobStorageAdapter;
  desktopRuntime?: boolean;
  desktopToken?: string;
  enableWorkspaceDirMirror?: boolean;
}) {
  const dataDir = makeTempDir('data');
  const blobsDir = path.join(dataDir, 'blobs');
  const homeDir = opts?.homeDir ?? makeTempDir('home');
  const appInstance = await createApp({
    dataDir,
    blobsDir,
    pgDataDir: opts?.pgDataDir,
    inMemory: opts?.inMemory ?? true,
    homeDir,
    enableFrontend: false,
    enableEnvFallback: false,
    enableCliAutoDetect: false,
    seedOnBoot: false,
    masterKey: 'hq23-test-master-key',
    skillRegistry: makeTestSkillRegistry(),
    blobStorage: opts?.blobStorage,
    desktopRuntime: opts?.desktopRuntime ?? true,
    desktopToken: opts?.desktopToken,
    enableWorkspaceDirMirror: opts?.enableWorkspaceDirMirror,
    env: {
      FIELDNOTES_AUTH_MODE: 'local',
      ...(opts?.env ?? {}),
    },
  });
  await configureMockDeepReasoning(appInstance);
  const srv = await startTestServer(appInstance);
  return { appInstance, dataDir, blobsDir, homeDir, baseUrl: srv.baseUrl, close: srv.close };
}

function makeFakeS3BlobAdapter(): BlobStorageAdapter {
  const map = new Map<string, { buffer: Buffer; mimeType: string }>();
  return {
    mode: 's3',
    async putBlob(input) {
      const key = `${input.projectId}-${Date.now()}-${input.filename}`;
      map.set(`${input.projectId}/${key}`, { buffer: input.buffer, mimeType: input.mimeType });
      return { blobKey: key, sizeBytes: input.buffer.byteLength };
    },
    async getBlobStreamUrl() {
      return { kind: 'redirect_url', presignedUrl: 'https://example.invalid/blob' };
    },
    async readBlobBuffer(projectId, blobKey) {
      const found = map.get(`${projectId}/${blobKey}`);
      if (!found) throw new Error('missing');
      return found;
    },
    async deleteProjectBlobs() {},
  };
}

async function uploadMultipartFile(
  baseUrl: string,
  endpoint: string,
  filename: string,
  mimeType: string,
  bytes: Buffer,
  fields?: Record<string, string>,
  extraHeaders?: Record<string, string>,
): Promise<Response> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), filename);
  if (fields) {
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
  }
  return fetch(`${baseUrl}${endpoint}`, { method: 'POST', body: form, headers: extraHeaders });
}

describe('hq23: Project Workspace Dir Mirror (Scheme B)', () => {
  it('1. schema + bootstrap idempotency adds projects.workspace_dir on fresh and legacy DBs', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    try {
      const colCheck = await dbCtx.db.execute(sql`
        SELECT column_name, data_type
        FROM information_schema.columns
        WHERE table_name = 'projects' AND column_name = 'workspace_dir'
      `);
      assert.equal(colCheck.rows.length, 1);

      // Simulate legacy DB missing workspace_dir column and re-run BOOTSTRAP_SQL twice
      await dbCtx.execRaw(`ALTER TABLE projects DROP COLUMN IF EXISTS workspace_dir;`);
      await dbCtx.execRaw(BOOTSTRAP_SQL);
      await dbCtx.execRaw(BOOTSTRAP_SQL);

      const afterCheck = await dbCtx.db.execute(sql`
        SELECT column_name FROM information_schema.columns
        WHERE table_name = 'projects' AND column_name = 'workspace_dir'
      `);
      assert.equal(afterCheck.rows.length, 1);
    } finally {
      await dbCtx.close();
    }
  });

  it('2. capability gate blocks local Web requests, CloudAuth, managed containers, S3, and omits paths; export never leaks workspaceDir', async () => {
    // Unit matrix
    assert.equal(isProjectWorkspaceDirSupported({ storageMode: 'pglite', blobMode: 'local', env: {} }), false);
    assert.equal(isProjectWorkspaceDirSupported({ storageMode: 'pglite', blobMode: 'local', env: {}, desktopRuntime: true }), true);
    assert.equal(isProjectWorkspaceDirSupported({ storageMode: 'pglite', blobMode: 'local', env: { FIELDNOTES_DESKTOP_RUNTIME: '1' } }), true);
    assert.equal(isProjectWorkspaceDirSupported({ storageMode: 'postgres', blobMode: 'local', env: { FIELDNOTES_DESKTOP_RUNTIME: '1' }, desktopRuntime: true }), false);
    assert.equal(isProjectWorkspaceDirSupported({ storageMode: 'pglite', blobMode: 's3', env: { FIELDNOTES_DESKTOP_RUNTIME: '1' }, desktopRuntime: true }), false);
    assert.equal(isProjectWorkspaceDirSupported({ storageMode: 'pglite', blobMode: 'local', env: { FIELDNOTES_AUTH_MODE: 'firebase', FIELDNOTES_DESKTOP_RUNTIME: '1' }, desktopRuntime: true }), false);
    assert.equal(isProjectWorkspaceDirSupported({ storageMode: 'pglite', blobMode: 'local', env: { K_SERVICE: 'svc', FIELDNOTES_DESKTOP_RUNTIME: '1' }, desktopRuntime: true }), false);
    assert.equal(isProjectWorkspaceDirSupported({ storageMode: 'pglite', blobMode: 'local', env: { CONTROL_PLANE_PORT: '9000', FIELDNOTES_DESKTOP_RUNTIME: '1' }, desktopRuntime: true }), false);
    assert.equal(isProjectWorkspaceDirSupported({ storageMode: 'pglite', blobMode: 'local', env: { NGINX_PORT: '8080', FIELDNOTES_DESKTOP_RUNTIME: '1' }, desktopRuntime: true }), false);
    assert.equal(isProjectWorkspaceDirSupported({ storageMode: 'pglite', blobMode: 'local', env: { FIELDNOTES_WORKSPACE_DIR_DISABLED: '1', FIELDNOTES_DESKTOP_RUNTIME: '1' }, desktopRuntime: true }), false);
    assert.equal(isProjectWorkspaceDirSupported({ storageMode: 'pglite', blobMode: 'local', env: { FIELDNOTES_DESKTOP_RUNTIME: '1' }, desktopRuntime: true, explicitDisable: true }), false);

    // HTTP matrix for plain local Web mode (non-desktop), CloudAuth, K_SERVICE, S3
    const cases: Array<{ label: string; opts: Parameters<typeof createLocalHarness>[0]; sendSpoofDesktopHeader?: boolean }> = [
      { label: 'local-web-default', opts: { desktopRuntime: false }, sendSpoofDesktopHeader: true },
      { label: 'cloud-auth', opts: { env: { FIELDNOTES_AUTH_MODE: 'firebase' }, desktopRuntime: true }, sendSpoofDesktopHeader: true },
      { label: 'k-service', opts: { env: { K_SERVICE: 'fn-cloud-run' }, desktopRuntime: true }, sendSpoofDesktopHeader: true },
      { label: 's3-blob', opts: { blobStorage: makeFakeS3BlobAdapter(), desktopRuntime: true }, sendSpoofDesktopHeader: true },
    ];

    for (const tc of cases) {
      const h = await createLocalHarness(tc.opts);
      const wsDir = makeTempDir(`ws-blocked-${tc.label}`);
      const reqHeaders = tc.sendSpoofDesktopHeader ? DESKTOP_HEADERS : {};
      const jsonHeaders = { 'Content-Type': 'application/json', ...reqHeaders };
      try {
        // Seed a project directly with workspace_dir to ensure responses STRICTLY omit it
        const projId = `proj-hidden-${tc.label}`;
        await h.appInstance.dbCtx.db.insert(schema.projects).values({
          id: projId,
          title: 'Secret Path Project',
          description: '',
          caseDossierTitle: 'Secret Path Project',
          isActive: true,
          workspaceDir: wsDir,
          uiStateJson: { workspaceDirLastSyncedAt: '2026-01-01T00:00:00.000Z' },
        });

        // Health endpoint
        const health = await (await fetch(`${h.baseUrl}/api/health`, { headers: reqHeaders })).json() as Record<string, unknown>;
        assert.equal(health.workspaceDirSupported, false, `${tc.label}: health.workspaceDirSupported`);

        if (tc.label !== 'cloud-auth') {
          const projs = await (await fetch(`${h.baseUrl}/api/projects`, { headers: reqHeaders })).json() as { projects: Array<Record<string, unknown>> };
          assert.equal(projs.projects.length, 1);
          assert.equal('workspaceDir' in projs.projects[0]!, false, `${tc.label}: /projects omits workspaceDir`);
          assert.equal('workspaceDirStatus' in projs.projects[0]!, false, `${tc.label}: /projects omits workspaceDirStatus`);

          const boot = await (await fetch(`${h.baseUrl}/api/bootstrap`, { headers: reqHeaders })).json() as {
            projects: Array<Record<string, unknown>>;
            workspace: Record<string, unknown>;
          };
          assert.equal('workspaceDir' in boot.projects[0]!, false, `${tc.label}: /bootstrap project omits workspaceDir`);
          assert.equal('workspaceDir' in boot.workspace, false, `${tc.label}: /bootstrap workspace omits workspaceDir`);

          const ws = await (await fetch(`${h.baseUrl}/api/projects/${projId}/workspace`, { headers: reqHeaders })).json() as { workspace: Record<string, unknown> };
          assert.equal('workspaceDir' in ws.workspace, false, `${tc.label}: /workspace omits workspaceDir`);

          const createRes = await fetch(`${h.baseUrl}/api/projects`, {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ title: 'Should Fail', workspaceDir: wsDir }),
          });
          assert.equal(createRes.status, 403, `${tc.label}: POST /projects with workspaceDir -> 403`);
          const createJson = await createRes.json() as { errorCode?: string };
          assert.equal(createJson.errorCode, 'WORKSPACE_DIR_UNAVAILABLE');

          const patchRes = await fetch(`${h.baseUrl}/api/projects/${projId}/workspace-dir`, {
            method: 'PATCH',
            headers: jsonHeaders,
            body: JSON.stringify({ workspaceDir: wsDir }),
          });
          assert.equal(patchRes.status, 403);
          assert.equal((await patchRes.json() as { errorCode?: string }).errorCode, 'WORKSPACE_DIR_UNAVAILABLE');

          const syncRes = await fetch(`${h.baseUrl}/api/projects/${projId}/workspace-dir/sync`, { method: 'POST', headers: reqHeaders });
          assert.equal(syncRes.status, 403);
          assert.equal((await syncRes.json() as { errorCode?: string }).errorCode, 'WORKSPACE_DIR_UNAVAILABLE');

          const scanRes = await fetch(`${h.baseUrl}/api/projects/${projId}/workspace-dir/scan-import`, {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ mode: 'preview' }),
          });
          assert.equal(scanRes.status, 403);
          assert.equal((await scanRes.json() as { errorCode?: string }).errorCode, 'WORKSPACE_DIR_UNAVAILABLE');
        }
      } finally {
        await h.close();
      }
    }

    // Even when server runs in Desktop runtime with a desktopToken, ordinary Web requests (no header or wrong token) get ZERO path exposure & 403!
    const secretToken = 'hq23-secret-desktop-token';
    const desktopSrv = await createLocalHarness({ desktopRuntime: true, desktopToken: secretToken });
    const desktopWs = makeTempDir('ws-desktop-token');
    try {
      const createOk = await fetch(`${desktopSrv.baseUrl}/api/projects`, {
        method: 'POST',
        headers: desktopJsonHeaders(secretToken),
        body: JSON.stringify({ title: 'Desktop Bound Project', workspaceDir: desktopWs }),
      });
      assert.equal(createOk.status, 201);
      const { project: boundProj } = await createOk.json() as { project: { id: string; workspaceDir?: string } };
      assert.equal(boundProj.workspaceDir, fs.realpathSync(desktopWs));

      // Ordinary Web request (no desktop header) AND spoofed header without valid token
      const webHeadersList: Array<Record<string, string>> = [
        {},
        { [DESKTOP_CLIENT_HEADER]: '1' },
        { [DESKTOP_CLIENT_HEADER]: '1', [DESKTOP_TOKEN_HEADER]: 'wrong-token' },
      ];
      for (const webHeaders of webHeadersList) {
        const webHealth = await (await fetch(`${desktopSrv.baseUrl}/api/health`, { headers: webHeaders })).json() as Record<string, unknown>;
        assert.equal(webHealth.workspaceDirSupported, false);

        const webProjs = await (await fetch(`${desktopSrv.baseUrl}/api/projects`, { headers: webHeaders })).json() as { projects: Array<Record<string, unknown>> };
        assert.equal('workspaceDir' in webProjs.projects[0]!, false);
        assert.equal('workspaceDirStatus' in webProjs.projects[0]!, false);

        const webBoot = await (await fetch(`${desktopSrv.baseUrl}/api/bootstrap`, { headers: webHeaders })).json() as {
          projects: Array<Record<string, unknown>>;
          workspace: Record<string, unknown>;
        };
        assert.equal('workspaceDir' in webBoot.projects[0]!, false);
        assert.equal('workspaceDir' in webBoot.workspace, false);

        const webWs = await (await fetch(`${desktopSrv.baseUrl}/api/projects/${boundProj.id}/workspace`, { headers: webHeaders })).json() as { workspace: Record<string, unknown> };
        assert.equal('workspaceDir' in webWs.workspace, false);

        const webBind = await fetch(`${desktopSrv.baseUrl}/api/projects/${boundProj.id}/workspace-dir`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', ...webHeaders },
          body: JSON.stringify({ workspaceDir: null }),
        });
        assert.equal(webBind.status, 403);
        assert.equal((await webBind.json() as { errorCode?: string }).errorCode, 'WORKSPACE_DIR_UNAVAILABLE');

        const webSync = await fetch(`${desktopSrv.baseUrl}/api/projects/${boundProj.id}/workspace-dir/sync`, { method: 'POST', headers: webHeaders });
        assert.equal(webSync.status, 403);

        const webScan = await fetch(`${desktopSrv.baseUrl}/api/projects/${boundProj.id}/workspace-dir/scan-import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...webHeaders },
          body: JSON.stringify({ mode: 'preview' }),
        });
        assert.equal(webScan.status, 403);
      }

      // Export never includes workspaceDir even for authorized desktop requests
      const exportText = await (await fetch(`${desktopSrv.baseUrl}/api/projects/${boundProj.id}/export`, { headers: desktopHeaders(secretToken) })).text();
      const exportJson = JSON.parse(exportText) as { project: Record<string, unknown> };
      assert.equal('workspaceDir' in exportJson.project, false);
      assert.equal(exportText.includes(fs.realpathSync(desktopWs)), false);
      assert.equal(exportText.includes('workspaceDirLastSyncedAt'), false);
    } finally {
      await desktopSrv.close();
    }
  });

  it('3. path security validation rejects root, home, internal app data overlap, symlinks, relative, NUL, file, missing, unwritable', async () => {
    const baseDataParent = makeTempDir('parent-of-data');
    const dataDir = path.join(baseDataParent, 'app-data');
    const pgDataDir = path.join(dataDir, 'pgdata');
    const blobsDir = path.join(dataDir, 'blobs');
    fs.mkdirSync(pgDataDir, { recursive: true });
    fs.mkdirSync(blobsDir, { recursive: true });
    const descendantOfData = path.join(dataDir, 'nested-folder');
    fs.mkdirSync(descendantOfData, { recursive: true });

    const homeDir = makeTempDir('home-root');
    const linkToData = path.join(makeTempDir('sym-container'), 'to-data');
    fs.symlinkSync(dataDir, linkToData);
    const linkToHome = path.join(makeTempDir('sym-home'), 'to-home');
    fs.symlinkSync(homeDir, linkToHome);
    const linkToRoot = path.join(makeTempDir('sym-root'), 'to-root');
    fs.symlinkSync('/', linkToRoot);

    const regularFile = path.join(makeTempDir('file-container'), 'not-a-dir.txt');
    fs.writeFileSync(regularFile, 'hello');

    const readOnlyDir = makeTempDir('readonly');
    fs.chmodSync(readOnlyDir, 0o555);

    const appInstance = await createApp({
      dataDir,
      pgDataDir,
      blobsDir,
      homeDir,
      inMemory: false,
      desktopRuntime: true,
      enableFrontend: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      seedOnBoot: false,
      masterKey: 'hq23-sec-key',
      skillRegistry: makeTestSkillRegistry(),
      env: { FIELDNOTES_AUTH_MODE: 'local' },
    });
    const srv = await startTestServer(appInstance);
    try {
      const badPaths: Array<{ label: string; value: string }> = [
        { label: 'filesystem root', value: '/' },
        { label: 'home root', value: homeDir },
        { label: 'baseDataDir', value: dataDir },
        { label: 'pgDataDir', value: pgDataDir },
        { label: 'blobsDir', value: blobsDir },
        { label: 'ancestor of baseDataDir', value: baseDataParent },
        { label: 'descendant of baseDataDir', value: descendantOfData },
        { label: 'symlink to baseDataDir', value: linkToData },
        { label: 'symlink to home root', value: linkToHome },
        { label: 'symlink to root', value: linkToRoot },
        { label: 'relative path', value: 'relative/folder' },
        { label: 'nul byte', value: `${makeTempDir('nul-ok')}\0evil` },
        { label: 'missing path', value: `/tmp/fn-hq23-agy-nonexistent-${crypto.randomBytes(6).toString('hex')}` },
        { label: 'regular file', value: regularFile },
        { label: 'read-only dir', value: readOnlyDir },
      ];

      for (const bad of badPaths) {
        const res = await fetch(`${srv.baseUrl}/api/projects`, {
          method: 'POST',
          headers: desktopJsonHeaders(),
          body: JSON.stringify({ title: `Bad ${bad.label}`, workspaceDir: bad.value }),
        });
        assert.equal(res.status, 400, `Expected 400 for ${bad.label}, got ${res.status}`);
        const body = await res.json() as { errorCode?: string; message?: string };
        const allowedCodes = bad.label === 'nul byte'
          ? ['INVALID_WORKSPACE_DIR', 'FORBIDDEN_WORKSPACE_DIR', 'BAD_REQUEST']
          : ['INVALID_WORKSPACE_DIR', 'FORBIDDEN_WORKSPACE_DIR'];
        assert.ok(
          allowedCodes.includes(body.errorCode ?? ''),
          `${bad.label}: unexpected code ${body.errorCode}`,
        );
        assert.ok(typeof body.message === 'string' && body.message.length > 5, `${bad.label}: message must be human-readable`);
      }

      // Also verify direct validator rejects NUL byte with INVALID_WORKSPACE_DIR
      const directMirror = createProjectMirrorService({
        db: appInstance.dbCtx.db,
        blobStorage: appInstance.blobStorage,
        baseDataDir: dataDir,
        pgDataDir,
        blobsDir,
        homeDir,
        enabled: true,
      });
      assert.throws(
        () => directMirror.validateWorkspaceDirPath(`${makeTempDir('nul-direct')}\0evil`),
        (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'INVALID_WORKSPACE_DIR',
      );
    } finally {
      try { fs.chmodSync(readOnlyDir, 0o755); } catch { /* ignore */ }
      await srv.close();
    }
  });

  it('4. auto-mirror lifecycle: create, upload binary+note, collision, rebind-blob, soft-delete, restore, synthesize artifact', async () => {
    const h = await createLocalHarness();
    const wsDir = makeTempDir('ws-lifecycle');
    try {
      // Create project with workspaceDir
      const health = await (await fetch(`${h.baseUrl}/api/health`, { headers: desktopHeaders() })).json() as { workspaceDirSupported?: boolean };
      assert.equal(health.workspaceDirSupported, true);

      const createRes = await fetch(`${h.baseUrl}/api/projects`, {
        method: 'POST',
        headers: desktopJsonHeaders(),
        body: JSON.stringify({ title: 'Mirror Lifecycle Study', workspaceDir: wsDir }),
      });
      assert.equal(createRes.status, 201);
      const created = await createRes.json() as {
        project: { id: string; workspaceDir: string; workspaceDirStatus: { state: string; lastSyncedAt: string } };
      };
      const projectId = created.project.id;
      assert.equal(created.project.workspaceDirStatus.state, 'connected');
      assert.ok(created.project.workspaceDirStatus.lastSyncedAt);

      const realWs = fs.realpathSync(wsDir);
      assert.equal(fs.existsSync(path.join(realWs, 'sources')), true);
      assert.equal(fs.existsSync(path.join(realWs, 'artifacts')), true);
      assert.equal(fs.existsSync(path.join(realWs, 'fieldnotes-project.json')), true);
      assert.equal(fs.existsSync(path.join(realWs, '.fieldnotes-mirror.json')), true);

      const initialMeta = JSON.parse(fs.readFileSync(path.join(realWs, 'fieldnotes-project.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(initialMeta.formatVersion, 'fieldnotes-project-mirror-v1');
      assert.equal(JSON.stringify(initialMeta).includes('base64'), false);

      // Upload binary PNG source
      const imgRes = await uploadMultipartFile(
        h.baseUrl,
        `/api/projects/${projectId}/sources/upload`,
        'alley-photo.png',
        'image/png',
        VALID_PNG_1X1,
        { title: 'Alley Photo' },
      );
      assert.equal(imgRes.status, 200);
      const imgJson = await imgRes.json() as { source: { id: string } };
      assert.deepEqual(fs.readFileSync(path.join(realWs, 'sources', 'alley-photo.png')), VALID_PNG_1X1);

      const storage = h.appInstance.blobStorage;
      const read = storage.readBlobBuffer;
      try {
        storage.readBlobBuffer = async () => { throw new Error('temporarily offline'); };
        for (let i = 0; i < 2; i++) {
          const sync = await fetch(h.baseUrl + '/api/projects/' + projectId + '/workspace-dir/sync', {
            method: 'POST', headers: desktopHeaders(),
          });
          assert.equal(sync.status, 200);
          assert.equal((await sync.json() as {removedStaleCount: number}).removedStaleCount, 0);
          assert.deepEqual(fs.readFileSync(path.join(realWs, 'sources', 'alley-photo.png')), VALID_PNG_1X1);
          const manifest = JSON.parse(fs.readFileSync(path.join(realWs, '.fieldnotes-mirror.json'), 'utf8'));
          assert.ok(manifest.entries.some((e: {entityId: string}) => e.entityId === imgJson.source.id));
        }
      } finally {
        storage.readBlobBuffer = read;
      }

      // Upload note source (no blobKey -> .md)
      const noteRes = await fetch(`${h.baseUrl}/api/projects/${projectId}/sources/note`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Field Note Alpha', content: 'Lamp #07 flickers every evening after 19:00.' }),
      });
      assert.equal(noteRes.status, 200);
      const noteJson = await noteRes.json() as { source: { id: string } };
      const noteFiles = fs.readdirSync(path.join(realWs, 'sources')).filter((f) => f.endsWith('.md'));
      assert.equal(noteFiles.length, 1);
      assert.ok(fs.readFileSync(path.join(realWs, 'sources', noteFiles[0]!), 'utf8').includes('Lamp #07 flickers'));

      // Filename collision with different bytes -> (2) suffix
      const txt1 = await uploadMultipartFile(
        h.baseUrl,
        `/api/projects/${projectId}/sources/upload`,
        'log.txt',
        'text/plain',
        Buffer.from('First log entry content'),
        { title: 'Log One' },
      );
      assert.equal(txt1.status, 200);
      const txt2 = await uploadMultipartFile(
        h.baseUrl,
        `/api/projects/${projectId}/sources/upload`,
        'log.txt',
        'text/plain',
        Buffer.from('Second DIFFERENT log entry content'),
        { title: 'Log Two' },
      );
      assert.equal(txt2.status, 200);
      const srcFiles = fs.readdirSync(path.join(realWs, 'sources'));
      assert.ok(srcFiles.includes('log.txt'));
      assert.ok(srcFiles.includes('log (2).txt'));

      // Rebind-blob updates mirrored file bytes and filename
      const rebindRes = await uploadMultipartFile(
        h.baseUrl,
        `/api/projects/${projectId}/sources/${imgJson.source.id}/rebind-blob`,
        'alley-photo-updated.png',
        'image/png',
        VALID_PNG_1X1_RED,
      );
      assert.equal(rebindRes.status, 200);
      assert.equal(fs.existsSync(path.join(realWs, 'sources', 'alley-photo-updated.png')), true);
      assert.deepEqual(fs.readFileSync(path.join(realWs, 'sources', 'alley-photo-updated.png')), VALID_PNG_1X1_RED);
      assert.equal(fs.existsSync(path.join(realWs, 'sources', 'alley-photo.png')), false);

      // Soft-delete removes unedited mirrored file; Restore brings it back
      const delRes = await fetch(`${h.baseUrl}/api/projects/${projectId}/sources/${noteJson.source.id}`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      assert.equal(fs.readdirSync(path.join(realWs, 'sources')).filter((f) => f.endsWith('.md')).length, 0);

      const restoreRes = await fetch(`${h.baseUrl}/api/projects/${projectId}/sources/${noteJson.source.id}/restore`, { method: 'POST' });
      assert.equal(restoreRes.status, 200);
      assert.equal(fs.readdirSync(path.join(realWs, 'sources')).filter((f) => f.endsWith('.md')).length, 1);

      // Synthesize artifact via grounded-synthesizer (real mirror service) -> artifacts/<safe-title>-v1.md and -v2.md
      const realMirror = createProjectMirrorService({
        db: h.appInstance.dbCtx.db,
        blobStorage: h.appInstance.blobStorage,
        baseDataDir: h.dataDir,
        pgDataDir: 'memory://',
        blobsDir: h.blobsDir,
        homeDir: h.homeDir,
        masterKey: 'hq23-test-master-key',
        enabled: true,
      });
      const synthOut = await groundedSynthesizerSkill.run(
        { artifactKind: 'framework', prompt: 'Draft framework report' },
        {
          db: h.appInstance.dbCtx.db,
          blobStorage: h.appInstance.blobStorage,
          modelRouter: h.appInstance.modelRouter,
          projectId,
          projectMirror: realMirror,
        },
      );
      assert.equal(synthOut.mutated, true);
      const artFilesV1 = fs.readdirSync(path.join(realWs, 'artifacts'));
      assert.ok(artFilesV1.some((f) => f.endsWith('-v1.md')), `Expected -v1.md artifact, got: ${artFilesV1.join(', ')}`);

      // Second synthesis update -> artifacts/<safe-title>-v2.md
      const synthOutV2 = await groundedSynthesizerSkill.run(
        { artifactKind: 'framework', prompt: 'Expand framework report with more detail' },
        {
          db: h.appInstance.dbCtx.db,
          blobStorage: h.appInstance.blobStorage,
          modelRouter: h.appInstance.modelRouter,
          projectId,
          projectMirror: realMirror,
        },
      );
      assert.equal(synthOutV2.mutated, true);
      const artFilesV2 = fs.readdirSync(path.join(realWs, 'artifacts'));
      assert.ok(artFilesV2.some((f) => f.endsWith('-v2.md')), `Expected -v2.md artifact, got: ${artFilesV2.join(', ')}`);

      const finalMeta = JSON.parse(fs.readFileSync(path.join(realWs, 'fieldnotes-project.json'), 'utf8')) as {
        sources: unknown[];
        artifacts: unknown[];
      };
      assert.equal(finalMeta.sources.length, 4);
      assert.equal(finalMeta.artifacts.length, 2);
      assert.equal(JSON.stringify(finalMeta).includes('data:image/'), false);
    } finally {
      await h.close();
    }
  });

  it('preserves existing snapshot and manifest files when binding a folder', async () => {
    const h = await createLocalHarness();
    try {
      for (const name of ['fieldnotes-project.json', '.fieldnotes-mirror.json', 'sources', 'artifacts']) {
        const workspaceDir = makeTempDir('reserved');
        const file = path.join(workspaceDir, name);
        fs.writeFileSync(file, 'user content');
        const response = await fetch(h.baseUrl + '/api/projects', {
          method: 'POST', headers: desktopJsonHeaders(),
          body: JSON.stringify({ title: 'Collision', workspaceDir }),
        });
        assert.equal(response.status, 409);
        assert.equal(fs.readFileSync(file, 'utf8'), 'user content');
      }
    } finally {
      await h.close();
    }
  });

  it('5. anti-forgery & user file protection: pre-existing files/dirs, edits, forged manifest, unbind, rebind, delete project', async () => {
    const h = await createLocalHarness();
    const wsDirA = makeTempDir('ws-protect-a');
    const wsDirB = makeTempDir('ws-protect-b');
    const outsideFile = path.join(makeTempDir('outside'), 'outside.txt');
    fs.writeFileSync(outsideFile, 'DO NOT DELETE OUTSIDE');

    try {
      const sourcesDir = path.join(wsDirA, 'sources');
      fs.mkdirSync(sourcesDir, { recursive: true });
      // Pre-existing user file & same-name directory
      fs.writeFileSync(path.join(sourcesDir, 'notes.txt'), 'USER ORIGINAL NOTES');
      fs.mkdirSync(path.join(sourcesDir, 'folder-collision.txt'));
      // Unmanaged binary file with exact same bytes as an upcoming binary upload
      fs.writeFileSync(path.join(sourcesDir, 'exact.png'), VALID_PNG_1X1);

      const createRes = await fetch(`${h.baseUrl}/api/projects`, {
        method: 'POST',
        headers: desktopJsonHeaders(),
        body: JSON.stringify({ title: 'Protection Study', workspaceDir: wsDirA }),
      });
      assert.equal(createRes.status, 201);
      const { project } = await createRes.json() as { project: { id: string } };
      const projectId = project.id;

      // Collide with pre-existing file (text source renders clean Markdown without touching user file)
      const up1 = await uploadMultipartFile(h.baseUrl, `/api/projects/${projectId}/sources/upload`, 'notes.txt', 'text/plain', Buffer.from('MIRRORED NOTES'));
      assert.equal(up1.status, 200);
      const up1Json = await up1.json() as { source: { id: string } };
      assert.equal(fs.readFileSync(path.join(sourcesDir, 'notes.txt'), 'utf8'), 'USER ORIGINAL NOTES');
      assert.ok(fs.readFileSync(path.join(sourcesDir, 'notes (2).txt'), 'utf8').includes('MIRRORED NOTES'));

      // Collide with pre-existing directory of same name
      const upDir = await uploadMultipartFile(h.baseUrl, `/api/projects/${projectId}/sources/upload`, 'folder-collision.txt', 'text/plain', Buffer.from('MIRRORED AGAINST DIR'));
      assert.equal(upDir.status, 200);
      assert.equal(fs.statSync(path.join(sourcesDir, 'folder-collision.txt')).isDirectory(), true);
      assert.ok(fs.readFileSync(path.join(sourcesDir, 'folder-collision (2).txt'), 'utf8').includes('MIRRORED AGAINST DIR'));

      // Unmanaged binary file with identical SHA-256 -> untouched, no (2) duplicate, NOT in deletable manifest
      const upExact = await uploadMultipartFile(h.baseUrl, `/api/projects/${projectId}/sources/upload`, 'exact.png', 'image/png', VALID_PNG_1X1);
      assert.equal(upExact.status, 200);
      const upExactJson = await upExact.json() as { source: { id: string } };
      assert.equal(fs.existsSync(path.join(sourcesDir, 'exact (2).png')), false);

      // Delete exact.png source -> unmanaged user file must STILL exist!
      await fetch(`${h.baseUrl}/api/projects/${projectId}/sources/${upExactJson.source.id}`, { method: 'DELETE' });
      assert.deepEqual(fs.readFileSync(path.join(sourcesDir, 'exact.png')), VALID_PNG_1X1);

      // User edits mirrored file -> soft-delete must NOT delete it, sync must NOT overwrite it!
      fs.writeFileSync(path.join(sourcesDir, 'notes (2).txt'), 'USER EDITED THIS FILE');
      await fetch(`${h.baseUrl}/api/projects/${projectId}/sources/${up1Json.source.id}`, { method: 'DELETE' });
      assert.equal(fs.readFileSync(path.join(sourcesDir, 'notes (2).txt'), 'utf8'), 'USER EDITED THIS FILE');

      await fetch(`${h.baseUrl}/api/projects/${projectId}/workspace-dir/sync`, { method: 'POST', headers: desktopHeaders() });
      assert.equal(fs.readFileSync(path.join(sourcesDir, 'notes (2).txt'), 'utf8'), 'USER EDITED THIS FILE');

      // Forged .fieldnotes-mirror.json pointing to user file and ../outside.txt
      const manifestPath = path.join(wsDirA, '.fieldnotes-mirror.json');
      const forged = {
        formatVersion: 1,
        projectId,
        lastSyncedAt: new Date().toISOString(),
        entries: [
          {
            kind: 'source',
            entityId: 'SRC-FAKE-1',
            relPath: 'sources/notes.txt',
            sha256: computeBufferSha256('USER ORIGINAL NOTES'),
            sizeBytes: 19,
            writtenAt: new Date().toISOString(),
          },
          {
            kind: 'source',
            entityId: 'SRC-FAKE-2',
            relPath: '../outside.txt',
            sha256: computeBufferSha256('DO NOT DELETE OUTSIDE'),
            sizeBytes: 21,
            writtenAt: new Date().toISOString(),
          },
        ],
        signature: 'deadbeef'.repeat(8),
      };
      fs.writeFileSync(manifestPath, JSON.stringify(forged, null, 2));
      await fetch(`${h.baseUrl}/api/projects/${projectId}/workspace-dir/sync`, { method: 'POST', headers: desktopHeaders() });
      assert.equal(fs.readFileSync(path.join(sourcesDir, 'notes.txt'), 'utf8'), 'USER ORIGINAL NOTES');
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'DO NOT DELETE OUTSIDE');

      // Rebind to wsDirB -> NEVER delete anything in wsDirA
      const rebindRes = await fetch(`${h.baseUrl}/api/projects/${projectId}/workspace-dir`, {
        method: 'PATCH',
        headers: desktopJsonHeaders(),
        body: JSON.stringify({ workspaceDir: wsDirB }),
      });
      assert.equal(rebindRes.status, 200);
      assert.equal(fs.existsSync(path.join(sourcesDir, 'notes.txt')), true);
      assert.equal(fs.existsSync(path.join(sourcesDir, 'notes (2).txt')), true);
      assert.equal(fs.existsSync(path.join(wsDirB, 'fieldnotes-project.json')), true);

      // Unbind -> NEVER delete anything in wsDirB
      const unbindRes = await fetch(`${h.baseUrl}/api/projects/${projectId}/workspace-dir`, {
        method: 'PATCH',
        headers: desktopJsonHeaders(),
        body: JSON.stringify({ workspaceDir: null }),
      });
      assert.equal(unbindRes.status, 200);
      const unbindJson = await unbindRes.json() as { workspaceDir: string | null; workspaceDirStatus: { state: string } };
      assert.equal(unbindJson.workspaceDir, null);
      assert.equal(unbindJson.workspaceDirStatus.state, 'unbound');
      assert.equal(fs.existsSync(path.join(wsDirB, 'fieldnotes-project.json')), true);

      // Rebind and delete project -> NEVER delete wsDirB or files inside it
      await fetch(`${h.baseUrl}/api/projects/${projectId}/workspace-dir`, {
        method: 'PATCH',
        headers: desktopJsonHeaders(),
        body: JSON.stringify({ workspaceDir: wsDirB }),
      });
      const delProj = await fetch(`${h.baseUrl}/api/projects/${projectId}`, { method: 'DELETE', headers: desktopHeaders() });
      assert.equal(delProj.status, 200);
      assert.equal(fs.existsSync(path.join(wsDirB, 'fieldnotes-project.json')), true);
    } finally {
      await h.close();
    }
  });

  it('6. disconnection resilience: missing bound dir still allows status, upload, soft-delete, restore, sync returns 409', async () => {
    const h = await createLocalHarness();
    const wsDir = makeTempDir('ws-disconnect');
    try {
      const createRes = await fetch(`${h.baseUrl}/api/projects`, {
        method: 'POST',
        headers: desktopJsonHeaders(),
        body: JSON.stringify({ title: 'Disconnected Study', workspaceDir: wsDir }),
      });
      const { project } = await createRes.json() as { project: { id: string } };
      const projectId = project.id;

      // Remove bound directory externally
      fs.rmSync(wsDir, { recursive: true, force: true });

      const listJson = await (await fetch(`${h.baseUrl}/api/projects`, { headers: desktopHeaders() })).json() as {
        projects: Array<{ id: string; workspaceDirStatus: { state: string; accessible: boolean } }>;
      };
      const projSummary = listJson.projects.find((p) => p.id === projectId)!;
      assert.equal(projSummary.workspaceDirStatus.state, 'missing');
      assert.equal(projSummary.workspaceDirStatus.accessible, false);

      const wsJson = await (await fetch(`${h.baseUrl}/api/projects/${projectId}/workspace`, { headers: desktopHeaders() })).json() as {
        workspace: { workspaceDirStatus: { state: string } };
      };
      assert.equal(wsJson.workspace.workspaceDirStatus.state, 'missing');

      // Core DB operations MUST still succeed!
      const up = await uploadMultipartFile(h.baseUrl, `/api/projects/${projectId}/sources/upload`, 'offline.txt', 'text/plain', Buffer.from('Still works offline'));
      assert.equal(up.status, 200);
      const { source } = await up.json() as { source: { id: string } };

      const del = await fetch(`${h.baseUrl}/api/projects/${projectId}/sources/${source.id}`, { method: 'DELETE' });
      assert.equal(del.status, 200);

      const rest = await fetch(`${h.baseUrl}/api/projects/${projectId}/sources/${source.id}/restore`, { method: 'POST' });
      assert.equal(rest.status, 200);

      // Manual sync reports 409 disconnected
      const sync = await fetch(`${h.baseUrl}/api/projects/${projectId}/workspace-dir/sync`, { method: 'POST', headers: desktopHeaders() });
      assert.equal(sync.status, 409);
      assert.equal((await sync.json() as { errorCode?: string }).errorCode, 'WORKSPACE_DIR_DISCONNECTED');
    } finally {
      await h.close();
    }
  });

  it('7. /scan-import preview & import excludes self-mirrors/artifacts, deduplicates renamed copies via SHA-256, ignores escaping symlinks', async () => {
    const h = await createLocalHarness();
    const wsDir = makeTempDir('ws-scan');
    const outsideDir = makeTempDir('ws-outside');
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP SECRET OUTSIDE');

    try {
      const createRes = await fetch(`${h.baseUrl}/api/projects`, {
        method: 'POST',
        headers: desktopJsonHeaders(),
        body: JSON.stringify({ title: 'Scan Study', workspaceDir: wsDir }),
      });
      const { project } = await createRes.json() as { project: { id: string } };
      const projectId = project.id;

      // Upload existing source (auto-mirrored to sources/base.txt)
      const baseBytes = Buffer.from('Existing base evidence document content.');
      const up = await uploadMultipartFile(h.baseUrl, `/api/projects/${projectId}/sources/upload`, 'base.txt', 'text/plain', baseBytes);
      assert.equal(up.status, 200);

      // Add a managed artifact to DB & sync so it's excluded from scan
      await h.appInstance.dbCtx.db.insert(schema.artifacts).values({
        id: 'ART-SCAN-1',
        projectId,
        kind: 'framework',
        versionNo: 1,
        title: 'Generated Brief',
        subtitle: 'v1',
        generatedAtVersion: 1,
        groundedNodeCount: 0,
        groundedEdgeCount: 0,
        sectionsJson: [],
        evidenceGapsJson: [],
        markdownContent: '# Generated Brief\n\nArtifact body.\n',
      });
      await fetch(`${h.baseUrl}/api/projects/${projectId}/workspace-dir/sync`, { method: 'POST', headers: desktopHeaders() });

      // Drop new files (including .csv and .md), renamed duplicate, empty file, unsupported file, and escaping symlink
      fs.writeFileSync(path.join(wsDir, 'new-field-note.md'), '# New Field Note\n\nFresh observation.');
      fs.writeFileSync(path.join(wsDir, 'measurements.csv'), 'lamp,lux\n07,1.2\n');
      fs.writeFileSync(path.join(wsDir, 'base-renamed-copy.txt'), baseBytes);
      fs.writeFileSync(path.join(wsDir, 'empty.txt'), '');
      fs.writeFileSync(path.join(wsDir, 'archive.zip'), Buffer.from('PK\x03\x04fakezip'));
      fs.symlinkSync(outsideSecret, path.join(wsDir, 'escape-link.txt'));

      // Preview scan
      const prevRes = await fetch(`${h.baseUrl}/api/projects/${projectId}/workspace-dir/scan-import`, {
        method: 'POST',
        headers: desktopJsonHeaders(),
        body: JSON.stringify({ mode: 'preview' }),
      });
      assert.equal(prevRes.status, 200);
      const prev = await prevRes.json() as {
        mode: string;
        counts: { newCount: number; duplicateCount: number; skippedCount: number; excludedSelfMirrorCount: number };
        candidates: Array<{ relativePath: string; status: string; existingSource?: { id: string } }>;
      };
      assert.equal(prev.mode, 'preview');
      assert.equal(prev.counts.excludedSelfMirrorCount, 2); // base.txt + Generated Brief-v1.md
      assert.equal(prev.counts.newCount, 2); // new-field-note.md + measurements.csv
      assert.equal(prev.counts.duplicateCount, 1);
      assert.equal(prev.counts.skippedCount, 2); // empty.txt + archive.zip

      const byPath = new Map(prev.candidates.map((c) => [c.relativePath, c]));
      assert.equal(byPath.has('escape-link.txt'), false);
      assert.equal(byPath.get('new-field-note.md')?.status, 'new');
      assert.equal(byPath.get('measurements.csv')?.status, 'new');
      assert.equal(byPath.get('base-renamed-copy.txt')?.status, 'duplicate');
      assert.ok(byPath.get('base-renamed-copy.txt')?.existingSource?.id);
      assert.equal(byPath.get('empty.txt')?.status, 'empty');
      assert.equal(byPath.get('archive.zip')?.status, 'unsupported');

      // Import selected path
      const badRel = await fetch(`${h.baseUrl}/api/projects/${projectId}/workspace-dir/scan-import`, {
        method: 'POST',
        headers: desktopJsonHeaders(),
        body: JSON.stringify({ mode: 'import', relativePaths: ['../outside.txt'] }),
      });
      assert.equal(badRel.status, 400);

      const impRes = await fetch(`${h.baseUrl}/api/projects/${projectId}/workspace-dir/scan-import`, {
        method: 'POST',
        headers: desktopJsonHeaders(),
        body: JSON.stringify({ mode: 'import', relativePaths: ['new-field-note.md'] }),
      });
      assert.equal(impRes.status, 200);
      const imp = await impRes.json() as {
        mode: string;
        imported: Array<{ relativePath: string; sourceId: string }>;
        workspace: { sources: Array<{ id: string }> };
      };
      assert.equal(imp.mode, 'import');
      assert.equal(imp.imported.length, 1);
      assert.equal(imp.imported[0]!.relativePath, 'new-field-note.md');
      assert.equal(imp.workspace.sources.length, 2);

      // Subsequent preview shows 1 new candidate (measurements.csv) and 2 duplicates (base-renamed-copy + new-field-note)
      const prev2 = await (await fetch(`${h.baseUrl}/api/projects/${projectId}/workspace-dir/scan-import`, {
        method: 'POST',
        headers: desktopJsonHeaders(),
        body: JSON.stringify({ mode: 'preview' }),
      })).json() as { counts: { newCount: number; duplicateCount: number } };
      assert.equal(prev2.counts.newCount, 1);
      assert.equal(prev2.counts.duplicateCount, 2);
    } finally {
      await h.close();
    }
  });

  it('8. /api/mcp fieldnotes_save_artifact auto-mirrors artifacts/<safe-title>-vN.md and stays resilient when disconnected', async () => {
    const h = await createLocalHarness();
    const wsDir = makeTempDir('ws-mcp-artifact');
    try {
      const createRes = await fetch(`${h.baseUrl}/api/projects`, {
        method: 'POST',
        headers: desktopJsonHeaders(),
        body: JSON.stringify({ title: 'MCP Artifact Mirror Study', workspaceDir: wsDir }),
      });
      assert.equal(createRes.status, 201);
      const { project } = await createRes.json() as { project: { id: string } };
      const projectId = project.id;
      const realWs = fs.realpathSync(wsDir);

      // v1 via POST /api/mcp fieldnotes_save_artifact
      const mcpRes1 = await fetch(`${h.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'fieldnotes_save_artifact',
            arguments: {
              projectId,
              kind: 'framework',
              title: 'MCP Night Audit / Brief',
              subtitle: 'First version',
              sections: [
                {
                  heading: 'Empirical Findings',
                  takeaway: 'East alley exhibits recurring dark intervals.',
                  body: 'Measured lux values drop below safety thresholds after 19:00.',
                },
              ],
            },
          },
        }),
      });
      assert.equal(mcpRes1.status, 200);
      const mcpJson1 = await mcpRes1.json() as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      assert.equal(mcpJson1.result?.isError, false);

      const artFiles1 = fs.readdirSync(path.join(realWs, 'artifacts'));
      const v1File = artFiles1.find((f) => f.endsWith('-v1.md'));
      assert.ok(v1File, `Expected -v1.md mirrored from MCP fieldnotes_save_artifact, got: ${artFiles1.join(', ')}`);
      const v1Text = fs.readFileSync(path.join(realWs, 'artifacts', v1File!), 'utf8');
      assert.ok(v1Text.includes('MCP Night Audit / Brief'));
      assert.ok(v1Text.includes('Measured lux values drop below safety thresholds'));

      // v2 via POST /api/mcp fieldnotes_save_artifact
      const mcpRes2 = await fetch(`${h.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'fieldnotes_save_artifact',
            arguments: {
              projectId,
              kind: 'framework',
              title: 'MCP Night Audit / Brief',
              subtitle: 'Second version',
              sections: [
                {
                  heading: 'Updated Findings',
                  takeaway: 'Relay R04 oxidation confirmed.',
                  body: 'Field inspection ties voltage drop to relay R04.',
                },
              ],
            },
          },
        }),
      });
      assert.equal(mcpRes2.status, 200);
      const artFiles2 = fs.readdirSync(path.join(realWs, 'artifacts'));
      assert.ok(artFiles2.some((f) => f.endsWith('-v2.md')), `Expected -v2.md, got: ${artFiles2.join(', ')}`);

      const meta = JSON.parse(fs.readFileSync(path.join(realWs, 'fieldnotes-project.json'), 'utf8')) as {
        artifacts: Array<{ versionNo: number; mirrorPath: string }>;
      };
      assert.equal(meta.artifacts.length, 2);

      // Disconnect folder -> MCP fieldnotes_save_artifact must STILL succeed cleanly!
      fs.rmSync(wsDir, { recursive: true, force: true });
      const mcpRes3 = await fetch(`${h.baseUrl}/api/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'fieldnotes_save_artifact',
            arguments: {
              projectId,
              kind: 'framework',
              title: 'MCP Night Audit / Brief',
              sections: [
                {
                  heading: 'Offline Resilience',
                  takeaway: 'Save succeeds even when folder is missing.',
                  body: 'Core DB artifact persistence never fails on disconnected mirror.',
                },
              ],
            },
          },
        }),
      });
      assert.equal(mcpRes3.status, 200);
      const mcpJson3 = await mcpRes3.json() as { result?: { isError?: boolean } };
      assert.equal(mcpJson3.result?.isError, false);
    } finally {
      await h.close();
    }
  });
});
