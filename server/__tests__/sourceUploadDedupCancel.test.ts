import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { and, eq } from 'drizzle-orm';
import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { createDatabase, schema, type AppDatabase, type DatabaseContext } from '../db/client';
import {
  DuplicateSourceError,
  SourceNotTrashedError,
  SourceRestoreAmbiguousError,
  SourceRestoreBatchMismatchError,
  SourceTargetConflictError,
  TrashEmptyError,
  computeBufferSha256,
  isBlobReferencedAnywhere,
  permanentlyDeleteSourceInDb,
  restoreSourceInDb,
  softDeleteSourceInDb,
} from '../db/sourceLifecycle';
import { createBlankProject, ProjectNotFoundError, SourceNotFoundError } from '../db/workspaceHydrator';
import { DeterministicTextParser, type ModalityParserAdapter } from '../parsers/modalityParser';
import { renderPdfPagesToPng } from '../parsers/pdfPageRenderer';
import { GeminiProviderAdapter } from '../providers/geminiProvider';
import { createModelRouter } from '../providers/modelRouter';
import { OpenAICompatibleProviderAdapter } from '../providers/openaiCompatibleProvider';
import { HttpRequestError } from '../routes/projects';
import { createSourcesRouter } from '../routes/sources';
import { createMultimodalSlicerSkill } from '../skills/multimodal-slicer/handler';
import { defaultSkillRegistry, type SkillRegistry } from '../skills/registry';
import type { ModelRouterInterface } from '../skills/types';
import { LocalFsBlobStorage, type BlobStorageAdapter } from '../storage/blobStorage';

const MINIMAL_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer << /Size 4 /Root 1 0 R >>\nstartxref\n190\n%%EOF\n',
  'ascii',
);

function makeValidPng(width: number, height: number, fillByte: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((1 + width * 3) * height, fillByte);
  for (let y = 0; y < height; y++) raw[y * (1 + width * 3)] = 0;
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const VALID_PNG_1X1 = makeValidPng(1, 1, 0xaa);

function makeVec768(seed: number): number[] {
  const vec = new Array<number>(768).fill(0);
  vec[seed % 768] = 0.8;
  vec[(seed + 7) % 768] = 0.6;
  return vec;
}

function makeMockRouter(overrides?: Partial<ModelRouterInterface>): ModelRouterInterface {
  return {
    async isSlotConfigured() {
      return false;
    },
    async getOnboardingStatus() {
      return {
        configured: false,
        needsOnboarding: true,
        providers: [],
        bindings: [],
        slots: [],
        envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
        complianceNotice: {
          headline: 'Test',
          summary: 'Test',
          prohibitedChannelWarning: 'Test',
          recommendedChannels: [],
        },
      } as never;
    },
    async generateStructured() {
      throw new Error('Mock generateStructured not configured');
    },
    async embedTexts(texts) {
      return {
        vectors: texts.map((_, i) => makeVec768(i + 1)),
        modelId: 'mock-embed',
        embeddingSpaceId: 'mock-space',
      };
    },
    ...overrides,
  };
}

function makeTestApp(deps: {
  db: AppDatabase;
  blobStorage: BlobStorageAdapter;
  modelRouter: ModelRouterInterface;
  skillRegistry?: SkillRegistry;
}) {
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use(
    '/api',
    createSourcesRouter({
      db: deps.db,
      blobStorage: deps.blobStorage,
      modelRouter: deps.modelRouter as never,
      skillRegistry: deps.skillRegistry,
    }),
  );
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    if (err instanceof HttpRequestError) {
      res.status(err.statusCode).json({ errorCode: err.code, code: err.code, message: err.message, error: err.message });
      return;
    }
    if (
      err instanceof ProjectNotFoundError ||
      err instanceof SourceNotFoundError ||
      err instanceof SourceNotTrashedError ||
      err instanceof SourceRestoreBatchMismatchError ||
      err instanceof SourceRestoreAmbiguousError ||
      err instanceof SourceTargetConflictError ||
      err instanceof TrashEmptyError ||
      err instanceof DuplicateSourceError
    ) {
      res.status(err.statusCode).json({ errorCode: err.code, code: err.code, message: err.message, error: err.message });
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ errorCode: 'INTERNAL_SERVER_ERROR', message: msg });
  });
  return app;
}

function buildMultipartBody(opts: {
  filename: string;
  contentType: string;
  content: Buffer;
  fields?: Record<string, string>;
}): { body: Buffer; boundary: string } {
  const boundary = `----fn-test-${Math.random().toString(36).slice(2)}`;
  const chunks: Buffer[] = [];
  for (const [k, v] of Object.entries(opts.fields ?? {})) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        'utf8',
      ),
    );
  }
  chunks.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${opts.filename}"\r\nContent-Type: ${opts.contentType}\r\n\r\n`,
      'utf8',
    ),
    opts.content,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  );
  return { body: Buffer.concat(chunks), boundary };
}

async function waitForProcessExit(pid: number, timeoutMs = 2_500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 30));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true;
      return false;
    }
  }
  return false;
}

async function blobExistsOnDisk(storage: LocalFsBlobStorage, projectId: string, blobKey: string): Promise<boolean> {
  try {
    await storage.readBlobBuffer(projectId, blobKey);
    return true;
  } catch {
    return false;
  }
}

describe('source upload dedup, cancellation, and lifecycle routes', () => {
  let tmpRoot = '';
  let prevHome: string | undefined;
  let prevTmp: string | undefined;
  let prevDataDir: string | undefined;
  let prevPgDir: string | undefined;
  let dbCtx!: DatabaseContext;
  let db!: AppDatabase;
  let blobStorage!: LocalFsBlobStorage;
  let server!: http.Server;
  let baseUrl = '';

  before(async () => {
    tmpRoot = await fs.mkdtemp('/tmp/fn-hq22-upload-');
    prevHome = process.env.HOME;
    prevTmp = process.env.TMPDIR;
    prevDataDir = process.env.FIELDNOTES_DATA_DIR;
    prevPgDir = process.env.FIELDNOTES_PGDATA_DIR;

    process.env.HOME = path.join(tmpRoot, 'home');
    process.env.TMPDIR = path.join(tmpRoot, 'tmp');
    process.env.FIELDNOTES_DATA_DIR = path.join(tmpRoot, 'data');
    process.env.FIELDNOTES_PGDATA_DIR = path.join(tmpRoot, 'pgdata');
    await fs.mkdir(process.env.HOME, { recursive: true });
    await fs.mkdir(process.env.TMPDIR, { recursive: true });

    dbCtx = await createDatabase({
      dataDir: process.env.FIELDNOTES_PGDATA_DIR,
    });
    db = dbCtx.db;
    blobStorage = new LocalFsBlobStorage(path.join(tmpRoot, 'blobs'));
  });

  after(async () => {
    if (server?.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await dbCtx?.close().catch(() => undefined);
    if (prevHome !== undefined) process.env.HOME = prevHome;
    else delete process.env.HOME;
    if (prevTmp !== undefined) process.env.TMPDIR = prevTmp;
    else delete process.env.TMPDIR;
    if (prevDataDir !== undefined) process.env.FIELDNOTES_DATA_DIR = prevDataDir;
    else delete process.env.FIELDNOTES_DATA_DIR;
    if (prevPgDir !== undefined) process.env.FIELDNOTES_PGDATA_DIR = prevPgDir;
    else delete process.env.FIELDNOTES_PGDATA_DIR;
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  it('1. AbortSignal kills pdfPageRenderer subprocess promptly and throws AbortError', async () => {
    const fakeBinDir = path.join(tmpRoot, 'fake-bin');
    const pidFile = path.join(tmpRoot, 'pdftoppm.pid');
    await fs.mkdir(fakeBinDir, { recursive: true });
    const fakeScript = path.join(fakeBinDir, 'pdftoppm');
    await fs.writeFile(
      fakeScript,
      `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`,
      { mode: 0o755 },
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 180);
    const started = Date.now();
    try {
      await assert.rejects(
        () =>
          renderPdfPagesToPng(MINIMAL_PDF_BYTES, {
            forceBackend: 'pdftoppm',
            env: { PATH: fakeBinDir },
            timeoutMs: 20_000,
            signal: controller.signal,
          }),
        (err: unknown) => err instanceof Error && err.name === 'AbortError',
      );
    } finally {
      clearTimeout(timer);
    }
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 4_000, `Expected prompt abort (<4s), took ${elapsed}ms`);

    const rawPid = await fs.readFile(pidFile, 'utf8').catch(() => '');
    const pid = Number.parseInt(rawPid.trim(), 10);
    if (Number.isInteger(pid) && pid > 0) {
      const exited = await waitForProcessExit(pid, 3_000);
      assert.equal(exited, true, `Expected fake pdftoppm subprocess PID ${pid} to exit after abort`);
    }
  });

  it('2. AbortSignal stops generateStructured and embedTexts across slicer, modelRouter, gemini, and openai adapters', async () => {
    const proj = await createBlankProject(db, { title: 'Abort Provider Project' });
    const projectId = proj.project.id;

    // 2a. multimodal-slicer MUST re-throw AbortError from generateStructured (never fallback!)
    const llmAbort = new AbortController();
    let llmCalls = 0;
    const abortingLlmRouter = makeMockRouter({
      async isSlotConfigured(slot) {
        return slot === 'fast_extract';
      },
      async generateStructured(input) {
        llmCalls += 1;
        assert.ok(input.signal, 'Expected signal forwarded to generateStructured');
        llmAbort.abort();
        const err = new Error('aborted during synthesis');
        err.name = 'AbortError';
        throw err;
      },
    });
    const slicer = createMultimodalSlicerSkill({ parser: new DeterministicTextParser() });
    await assert.rejects(
      () =>
        slicer.run(
          { title: 'Abort Note', content: 'This paragraph should never be committed.', persistMessage: false },
          { db, blobStorage, modelRouter: abortingLlmRouter, projectId, signal: llmAbort.signal },
        ),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    assert.equal(llmCalls, 1);
    const rowsAfterLlmAbort = await db.select().from(schema.sources).where(eq(schema.sources.projectId, projectId));
    assert.equal(rowsAfterLlmAbort.length, 0);

    // 2b. multimodal-slicer MUST re-throw AbortError from embedTexts (never swallow!)
    const embAbort = new AbortController();
    let embCalls = 0;
    const abortingEmbRouter = makeMockRouter({
      async isSlotConfigured(slot) {
        return slot === 'embedding';
      },
      async embedTexts(_texts, opts) {
        embCalls += 1;
        assert.ok(opts?.signal, 'Expected signal forwarded to embedTexts');
        embAbort.abort();
        const err = new Error('aborted during embedding');
        err.name = 'AbortError';
        throw err;
      },
    });
    await assert.rejects(
      () =>
        slicer.run(
          { title: 'Abort Embed Note', content: 'Embedding cancellation test content.', persistMessage: false },
          { db, blobStorage, modelRouter: abortingEmbRouter, projectId, signal: embAbort.signal },
        ),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    assert.equal(embCalls, 1);
    assert.equal((await db.select().from(schema.sources).where(eq(schema.sources.projectId, projectId))).length, 0);

    // 2c. ModelRouter, GeminiProviderAdapter, and OpenAICompatibleProviderAdapter reject pre-aborted signals immediately
    const preAborted = new AbortController();
    preAborted.abort();
    const router = createModelRouter({ db, enableEnvFallback: false, enableCliAutoDetect: false });
    await assert.rejects(
      () => router.embedTexts(['hello'], { isQuery: false, signal: preAborted.signal }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    const gemini = new GeminiProviderAdapter({ kind: 'gemini_api', apiKey: 'test-key-unused' });
    await assert.rejects(
      () => gemini.embedTexts('gemini-embedding-001', ['hello'], { signal: preAborted.signal }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    const oai = new OpenAICompatibleProviderAdapter({ baseUrl: 'http://127.0.0.1:1/v1', anonymous: true });
    await assert.rejects(
      () =>
        oai.generateStructured('gpt-4o-mini', {
          slot: 'fast_extract',
          schemaName: 'test',
          outputSchema: z.object({ ok: z.boolean() }),
          systemInstruction: 'sys',
          userPrompt: 'usr',
          signal: preAborted.signal,
        }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    await assert.rejects(
      () => oai.embedTexts('text-embedding-3-small', ['hello'], { signal: preAborted.signal }),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
  });

  it('3. Write-blob abort window cleans up newlyWrittenBlobKey and preserves prior sources', async () => {
    const proj = await createBlankProject(db, { title: 'Blob Abort Window' });
    const projectId = proj.project.id;
    const slicer = createMultimodalSlicerSkill({ parser: new DeterministicTextParser() });

    const baseline = await slicer.run(
      { title: 'Baseline Note', content: 'Must stay untouched.', persistMessage: false },
      { db, blobStorage, modelRouter: makeMockRouter(), projectId },
    );

    const abortController = new AbortController();
    const writtenKeys: string[] = [];
    const deletedKeys: string[] = [];
    const abortingStorage: BlobStorageAdapter = {
      mode: 'local',
      async putBlob(input) {
        const res = await blobStorage.putBlob(input);
        writtenKeys.push(res.blobKey);
        abortController.abort(); // abort RIGHT after putBlob returns!
        return res;
      },
      readBlobBuffer: (pid, bk) => blobStorage.readBlobBuffer(pid, bk),
      getBlobStreamUrl: (pid, bk) => blobStorage.getBlobStreamUrl(pid, bk),
      deleteProjectBlobs: (pid) => blobStorage.deleteProjectBlobs(pid),
      async deleteBlob(pid, bk) {
        deletedKeys.push(bk);
        await blobStorage.deleteBlob(pid, bk);
      },
    };

    const imgParser: ModalityParserAdapter = {
      id: 'stub-image-parser',
      canParse: () => true,
      async parse(input) {
        return {
          modality: 'image',
          mimeType: input.mimeType,
          summary: 'stub image',
          meta: 'IMAGE · stub',
          dateRecorded: '2026-12-21',
          durationSec: null,
          waveform: null,
          parserId: 'stub-image-parser',
          providerId: null,
          modelId: null,
          anchors: [
            {
              id: `${input.sourceId}-anc-01`,
              anchorKind: 'image_region',
              pageNo: null,
              locator: 'Box #1 · Full Frame',
              startSec: null,
              endSec: null,
              bboxJson: { x: 0, y: 0, w: 100, h: 100 },
              speaker: null,
              rawText: 'Stub image observation.',
              structuredPayloadJson: null,
              sortOrder: 0,
            },
          ],
        };
      },
    };

    const imgSlicer = createMultimodalSlicerSkill({ parser: imgParser });
    await assert.rejects(
      () =>
        imgSlicer.run(
          {
            title: 'Cancelled Photo',
            filename: 'cancelled.png',
            mimeType: 'image/png',
            fileBase64: VALID_PNG_1X1.toString('base64'),
            persistMessage: false,
          },
          { db, blobStorage: abortingStorage, modelRouter: makeMockRouter(), projectId, signal: abortController.signal },
        ),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );

    assert.equal(writtenKeys.length, 1);
    assert.deepEqual(deletedKeys, writtenKeys);
    assert.equal(await blobExistsOnDisk(blobStorage, projectId, writtenKeys[0]!), false);
    const remainingSources = await db.select().from(schema.sources).where(eq(schema.sources.projectId, projectId));
    assert.deepEqual(remainingSources.map((s) => s.id), [baseline.source.id]);
  });

  it('4. End-of-transaction abort check rolls back all DB writes and cleans up newlyWrittenBlobKey', async () => {
    const proj = await createBlankProject(db, { title: 'Tx End Abort' });
    const projectId = proj.project.id;
    const baseline = await createMultimodalSlicerSkill({ parser: new DeterministicTextParser() }).run(
      { title: 'Existing Safe Source', content: 'Survives tx abort.', persistMessage: false },
      { db, blobStorage, modelRouter: makeMockRouter(), projectId },
    );

    const txAbort = new AbortController();
    const writtenKeys: string[] = [];
    const deletedKeys: string[] = [];
    const trackingStorage: BlobStorageAdapter = {
      mode: 'local',
      async putBlob(input) {
        const res = await blobStorage.putBlob(input);
        writtenKeys.push(res.blobKey);
        return res;
      },
      readBlobBuffer: (pid, bk) => blobStorage.readBlobBuffer(pid, bk),
      getBlobStreamUrl: (pid, bk) => blobStorage.getBlobStreamUrl(pid, bk),
      deleteProjectBlobs: (pid) => blobStorage.deleteProjectBlobs(pid),
      async deleteBlob(pid, bk) {
        deletedKeys.push(bk);
        await blobStorage.deleteBlob(pid, bk);
      },
    };

    // Wrap db.transaction to fire abort right when skill_runs is inserted (just before commit check).
    const wrappedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async (cb: Parameters<AppDatabase['transaction']>[0]) =>
            target.transaction(async (tx) => {
              const wrappedTx = new Proxy(tx, {
                get(txTarget, txProp, txReceiver) {
                  if (txProp === 'insert') {
                    return (tbl: unknown) => {
                      if (tbl === schema.agentSkillRuns) txAbort.abort();
                      return (txTarget.insert as (t: unknown) => unknown)(tbl);
                    };
                  }
                  return Reflect.get(txTarget, txProp, txReceiver);
                },
              });
              return cb(wrappedTx as never);
            });
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const imgParser: ModalityParserAdapter = {
      id: 'stub-img-2',
      canParse: () => true,
      async parse(input) {
        return {
          modality: 'image',
          mimeType: input.mimeType,
          summary: 'stub',
          meta: 'IMAGE · stub',
          dateRecorded: '2026-12-21',
          durationSec: null,
          waveform: null,
          parserId: 'stub-img-2',
          providerId: null,
          modelId: null,
          anchors: [
            {
              id: `${input.sourceId}-anc-01`,
              anchorKind: 'image_region',
              pageNo: null,
              locator: 'Box #1 · Full Frame',
              startSec: null,
              endSec: null,
              bboxJson: { x: 0, y: 0, w: 100, h: 100 },
              speaker: null,
              rawText: 'Should be rolled back before commit.',
              structuredPayloadJson: null,
              sortOrder: 0,
            },
          ],
        };
      },
    };

    await assert.rejects(
      () =>
        createMultimodalSlicerSkill({ parser: imgParser }).run(
          {
            title: 'Late Abort Photo',
            filename: 'late-abort.png',
            mimeType: 'image/png',
            fileBase64: VALID_PNG_1X1.toString('base64'),
            persistMessage: false,
          },
          { db: wrappedDb, blobStorage: trackingStorage, modelRouter: makeMockRouter(), projectId, signal: txAbort.signal },
        ),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );

    assert.equal(writtenKeys.length, 1);
    assert.deepEqual(deletedKeys, writtenKeys);
    assert.equal(await blobExistsOnDisk(blobStorage, projectId, writtenKeys[0]!), false);
    const remainingSources = await db.select().from(schema.sources).where(eq(schema.sources.projectId, projectId));
    assert.deepEqual(remainingSources.map((s) => s.id), [baseline.source.id]);
    const remainingSlices = await db.select().from(schema.dataSlices).where(eq(schema.dataSlices.projectId, projectId));
    assert.equal(remainingSlices.length, baseline.slices.length);
  });

  it('5. Concurrent duplicate check inside lock & replace failure preserves old source & keep_both allows duplicate', async () => {
    const proj = await createBlankProject(db, { title: 'Dedup & Replace Safety' });
    const projectId = proj.project.id;
    const sharedText = 'Identical field note bytes for lock-verified dedup test.';
    const sharedBuf = Buffer.from(sharedText, 'utf8');
    const sha = computeBufferSha256(sharedBuf);
    const slicer = createMultimodalSlicerSkill({ parser: new DeterministicTextParser() });

    const first = await slicer.run(
      { title: 'Original Note', filename: 'note.md', content: sharedText, contentSha256: sha, persistMessage: false },
      { db, blobStorage, modelRouter: makeMockRouter(), projectId },
    );

    // Concurrent duplicate upload with default 'reject' MUST fail with DuplicateSourceError inside tx lock.
    await assert.rejects(
      () =>
        slicer.run(
          { title: 'Dup Note', filename: 'note-copy.md', content: sharedText, contentSha256: sha, duplicatePolicy: 'reject', persistMessage: false },
          { db, blobStorage, modelRouter: makeMockRouter(), projectId },
        ),
      (err: unknown) => err instanceof DuplicateSourceError && err.contentSha256 === sha && err.existingSource.id === first.source.id,
    );

    // keep_both creates a distinct second active source with the same content_sha256.
    const second = await slicer.run(
      { title: 'Second Copy', filename: 'note-copy2.md', content: sharedText, contentSha256: sha, duplicatePolicy: 'keep_both', persistMessage: false },
      { db, blobStorage, modelRouter: makeMockRouter(), projectId },
    );
    assert.notEqual(second.source.id, first.source.id);

    // Replace failure (失败保旧): failing/cancelling during synthesis leaves original source, anchors, and slices 100% intact.
    const replaceAbort = new AbortController();
    const failingRouter = makeMockRouter({
      async isSlotConfigured(slot) {
        return slot === 'fast_extract';
      },
      async generateStructured() {
        const err = new Error('transient boom');
        err.name = 'AbortError';
        replaceAbort.abort(err);
        throw err;
      },
    });
    const prevSlices = await db.select().from(schema.dataSlices).where(and(eq(schema.dataSlices.projectId, projectId), eq(schema.dataSlices.sourceId, first.source.id)));
    await assert.rejects(
      () =>
        slicer.run(
          {
            sourceId: first.source.id,
            title: 'Should Not Overwrite',
            filename: 'note.md',
            content: 'Updated replacement bytes that fail midway.',
            duplicatePolicy: 'replace',
            persistMessage: false,
          },
          { db, blobStorage, modelRouter: failingRouter, projectId, signal: replaceAbort.signal },
        ),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    );
    const [afterFailSource] = await db.select().from(schema.sources).where(and(eq(schema.sources.projectId, projectId), eq(schema.sources.id, first.source.id)));
    assert.equal(afterFailSource?.title, 'Original Note');
    assert.equal(afterFailSource?.contentSha256, sha);
    const afterFailSlices = await db.select().from(schema.dataSlices).where(and(eq(schema.dataSlices.projectId, projectId), eq(schema.dataSlices.sourceId, first.source.id)));
    assert.deepEqual(afterFailSlices.map((s) => s.id), prevSlices.map((s) => s.id));
  });

  it('6. HTTP upload abort, trash/delete/restore routes, 409 dedup, keep_both/replace, and rebind-blob sha256 + cross-project ref safety', async () => {
    const p1 = (await createBlankProject(db, { title: 'HTTP Lifecycle P1' })).project.id;
    const p2 = (await createBlankProject(db, { title: 'HTTP Lifecycle P2' })).project.id;

    let enteredSlowSkill!: () => void;
    const slowSkillEntered = new Promise<void>((resolve) => {
      enteredSlowSkill = resolve;
    });
    let markAbortObserved!: () => void;
    const abortObservedPromise = new Promise<void>((resolve) => {
      markAbortObserved = resolve;
    });
    let observedSignalAborted = false;
    let slowMode = false;

    const customRegistry: SkillRegistry = {
      ...defaultSkillRegistry,
      getSkill(name: string) {
        if (name === 'multimodal-slicer' && slowMode) {
          return {
            ...defaultSkillRegistry.getSkill('multimodal-slicer'),
            async run(_input: unknown, ctx: { signal?: AbortSignal }) {
              enteredSlowSkill();
              await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(resolve, 10_000);
                ctx.signal?.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    observedSignalAborted = true;
                    markAbortObserved();
                    const err = new Error('HTTP aborted');
                    err.name = 'AbortError';
                    reject(err);
                  },
                  { once: true },
                );
              });
              throw new Error('Should have been aborted');
            },
          } as never;
        }
        return defaultSkillRegistry.getSkill(name as never);
      },
    } as SkillRegistry;

    const app = makeTestApp({
      db,
      blobStorage,
      modelRouter: makeMockRouter(),
      skillRegistry: customRegistry,
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    // 6a. Upload file -> 200 OK
    const uploadA = buildMultipartBody({
      filename: 'field.md',
      contentType: 'text/markdown',
      content: Buffer.from('# Field Log\nRelay hum observed near Sector B.', 'utf8'),
      fields: { title: 'Field Log Alpha' },
    });
    const res1 = await fetch(`${baseUrl}/api/projects/${p1}/sources/upload`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${uploadA.boundary}` },
      body: new Uint8Array(uploadA.body),
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as { source: { id: string; title: string } };
    const srcId = body1.source.id;

    // 6b. Duplicate upload -> 409 DUPLICATE_SOURCE
    const resDup = await fetch(`${baseUrl}/api/projects/${p1}/sources/upload`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${uploadA.boundary}` },
      body: new Uint8Array(uploadA.body),
    });
    assert.equal(resDup.status, 409);
    const dupJson = (await resDup.json()) as { errorCode: string; existingSourceId: string; contentSha256: string };
    assert.equal(dupJson.errorCode, 'DUPLICATE_SOURCE');
    assert.equal(dupJson.existingSourceId, srcId);
    assert.equal(dupJson.contentSha256, computeBufferSha256(Buffer.from('# Field Log\nRelay hum observed near Sector B.', 'utf8')));

    // 6c. Invalid duplicatePolicy -> 400 BAD_REQUEST
    const badPolicy = buildMultipartBody({
      filename: 'field.md',
      contentType: 'text/markdown',
      content: Buffer.from('# Field Log\nRelay hum observed near Sector B.', 'utf8'),
      fields: { duplicatePolicy: 'explode' },
    });
    const resBad = await fetch(`${baseUrl}/api/projects/${p1}/sources/upload`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${badPolicy.boundary}` },
      body: new Uint8Array(badPolicy.body),
    });
    assert.equal(resBad.status, 400);

    // 6d. keep_both -> 200 creates second source; replace -> 200 replaces existing source
    const keepBoth = buildMultipartBody({
      filename: 'field-copy.md',
      contentType: 'text/markdown',
      content: Buffer.from('# Field Log\nRelay hum observed near Sector B.', 'utf8'),
      fields: { title: 'Field Log Copy', duplicatePolicy: 'keep_both' },
    });
    const resKeep = await fetch(`${baseUrl}/api/projects/${p1}/sources/upload`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${keepBoth.boundary}` },
      body: new Uint8Array(keepBoth.body),
    });
    assert.equal(resKeep.status, 200);
    const keepJson = (await resKeep.json()) as { source: { id: string } };
    assert.notEqual(keepJson.source.id, srcId);

    // 6e. Trash routes registered BEFORE /:sourceId
    const resTrashEmpty = await fetch(`${baseUrl}/api/projects/${p1}/sources/trash`);
    assert.equal(resTrashEmpty.status, 200);
    assert.deepEqual(((await resTrashEmpty.json()) as { sources: unknown[] }).sources, []);

    // Soft-delete srcId
    const resSoftDel = await fetch(`${baseUrl}/api/projects/${p1}/sources/${srcId}`, { method: 'DELETE' });
    assert.equal(resSoftDel.status, 200);
    const softJson = (await resSoftDel.json()) as { mode: string; sourceId: string; deletedAt?: string };
    assert.equal(softJson.mode, 'soft');
    assert.equal(softJson.sourceId, srcId);
    assert.ok(softJson.deletedAt);

    // Active route guard returns 404 on trashed source
    assert.equal((await fetch(`${baseUrl}/api/projects/${p1}/sources/${srcId}/media`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/api/projects/${p1}/sources/${srcId}/reslice`, { method: 'POST' })).status, 404);

    // GET /trash lists srcId
    const resTrashList = await fetch(`${baseUrl}/api/projects/${p1}/sources/trash`);
    assert.equal(resTrashList.status, 200);
    assert.deepEqual(
      ((await resTrashList.json()) as { sources: Array<{ id: string }> }).sources.map((s) => s.id),
      [srcId],
    );

    // Restore explicit ID works, and restoring already-active source returns 409 SOURCE_NOT_TRASHED
    const resRestore = await fetch(`${baseUrl}/api/projects/${p1}/sources/${srcId}/restore`, { method: 'POST' });
    assert.equal(resRestore.status, 200);
    const resRestoreAgain = await fetch(`${baseUrl}/api/projects/${p1}/sources/${srcId}/restore`, { method: 'POST' });
    assert.equal(resRestoreAgain.status, 409);
    assert.equal(((await resRestoreAgain.json()) as { errorCode: string }).errorCode, 'SOURCE_NOT_TRASHED');
    assert.equal((await fetch(`${baseUrl}/api/projects/${p1}/sources/SRC-NOPE/restore`, { method: 'POST' })).status, 404);

    // 6f. rebind-blob updates content_sha256 AND respects cross-project (trashed) blob references
    const sharedBlob = await blobStorage.putBlob({
      projectId: p1,
      filename: 'shared.png',
      mimeType: 'image/png',
      buffer: VALID_PNG_1X1,
    });
    const imgP1 = 'SRC-IMG-P1';
    const imgP2 = 'SRC-IMG-P2';
    await db.insert(schema.sources).values([
      {
        id: imgP1,
        projectId: p1,
        title: 'Shared Photo P1',
        filename: 'shared.png',
        modality: 'image',
        mimeType: 'image/png',
        blobKey: sharedBlob.blobKey,
        hasBlob: true,
        sizeBytes: sharedBlob.sizeBytes,
        contentSha256: null,
        deletedAt: null,
      },
      {
        id: imgP2,
        projectId: p2,
        title: 'Shared Photo P2 Trashed',
        filename: 'shared.png',
        modality: 'image',
        mimeType: 'image/png',
        blobKey: sharedBlob.blobKey,
        hasBlob: true,
        sizeBytes: sharedBlob.sizeBytes,
        contentSha256: null,
        deletedAt: new Date(),
      },
    ]);
    assert.equal(await isBlobReferencedAnywhere(db, sharedBlob.blobKey), true);

    const newPng = makeValidPng(2, 2, 0x33);
    const rebindMp = buildMultipartBody({
      filename: 'replacement.png',
      contentType: 'image/png',
      content: newPng,
    });
    const resRebind = await fetch(`${baseUrl}/api/projects/${p1}/sources/${imgP1}/rebind-blob`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${rebindMp.boundary}` },
      body: new Uint8Array(rebindMp.body),
    });
    assert.equal(resRebind.status, 200);
    const [reboundRow] = await db.select().from(schema.sources).where(and(eq(schema.sources.projectId, p1), eq(schema.sources.id, imgP1)));
    assert.equal(reboundRow?.contentSha256, computeBufferSha256(newPng));
    // Old shared blob MUST still exist because P2 has a trashed source referencing it!
    assert.equal(await blobExistsOnDisk(blobStorage, p1, sharedBlob.blobKey), true);

    // 6g. Soft-delete + DELETE /trash empties trash cleanly
    await fetch(`${baseUrl}/api/projects/${p1}/sources/${keepJson.source.id}`, { method: 'DELETE' });
    const resEmpty = await fetch(`${baseUrl}/api/projects/${p1}/sources/trash`, { method: 'DELETE' });
    assert.equal(resEmpty.status, 200);
    const emptyJson = (await resEmpty.json()) as { deletedCount: number; deletedSourceIds: string[] };
    assert.equal(emptyJson.deletedCount, 1);
    assert.deepEqual(emptyJson.deletedSourceIds, [keepJson.source.id]);

    // 6h. Premature HTTP client disconnect triggers Upload AbortController
    slowMode = true;
    const slowUpload = buildMultipartBody({
      filename: 'slow.md',
      contentType: 'text/markdown',
      content: Buffer.from('# Slow Upload\nWill be aborted mid-flight.', 'utf8'),
    });
    const req = http.request(
      `${baseUrl}/api/projects/${p1}/sources/upload`,
      {
        method: 'POST',
        headers: {
          'Content-Type': `multipart/form-data; boundary=${slowUpload.boundary}`,
          'Content-Length': String(slowUpload.body.byteLength),
        },
      },
      (res) => {
        res.resume();
      },
    );
    req.on('error', () => undefined);
    req.write(slowUpload.body);
    req.end();
    await slowSkillEntered;
    req.destroy();
    await Promise.race([
      abortObservedPromise,
      new Promise<void>((r) => setTimeout(r, 2_000)),
    ]);
    assert.equal(observedSignalAborted, true, 'Expected client disconnect to abort upload AbortSignal');
    slowMode = false;
  });

  it('7. POST /api/projects/:projectId/sources/check-duplicate supports new & legacy backfill, ignores trash, validates sha256, handles abort, and preserves 409 on upload', async () => {
    const pCheck = (await createBlankProject(db, { title: 'Check Duplicate Route' })).project.id;

    let readBlobStarted!: () => void;
    const readBlobStartedPromise = new Promise<void>((resolve) => {
      readBlobStarted = resolve;
    });
    let releaseReadBlob!: () => void;
    let delayReadBlob = false;
    let unhandledServerError: unknown = null;

    const delayedStorage: BlobStorageAdapter = {
      mode: 'local',
      putBlob: (input) => blobStorage.putBlob(input),
      getBlobStreamUrl: (pid, bk) => blobStorage.getBlobStreamUrl(pid, bk),
      deleteProjectBlobs: (pid) => blobStorage.deleteProjectBlobs(pid),
      deleteBlob: (pid, bk) => blobStorage.deleteBlob(pid, bk),
      async readBlobBuffer(pid, bk) {
        if (delayReadBlob) {
          readBlobStarted();
          await new Promise<void>((resolve) => {
            releaseReadBlob = resolve;
            setTimeout(resolve, 1_500);
          });
        }
        return blobStorage.readBlobBuffer(pid, bk);
      },
    };

    const checkApp = express();
    checkApp.use(express.json({ limit: '4mb' }));
    checkApp.use(
      '/api',
      createSourcesRouter({
        db,
        blobStorage: delayedStorage,
        modelRouter: makeMockRouter() as never,
      }),
    );
    checkApp.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof HttpRequestError) {
        res.status(err.statusCode).json({ errorCode: err.code, code: err.code, message: err.message, error: err.message });
        return;
      }
      if (err instanceof ProjectNotFoundError || err instanceof SourceNotFoundError) {
        res.status(err.statusCode).json({ errorCode: err.code, code: err.code, message: err.message, error: err.message });
        return;
      }
      unhandledServerError = err;
      if (!res.headersSent) {
        res.status(500).json({ errorCode: 'INTERNAL_SERVER_ERROR', message: err instanceof Error ? err.message : String(err) });
      }
    });

    const checkServer = http.createServer(checkApp);
    await new Promise<void>((resolve) => checkServer.listen(0, '127.0.0.1', () => resolve()));
    const checkBase = `http://127.0.0.1:${(checkServer.address() as { port: number }).port}`;

    try {
      // 7a. Invalid sha256 -> 400 BAD_REQUEST
      for (const badBody of [{}, { contentSha256: '' }, { contentSha256: 'abc123' }, { contentSha256: 'z'.repeat(64) }, { contentSha256: 123 }]) {
        const resInvalid = await fetch(`${checkBase}/api/projects/${pCheck}/sources/check-duplicate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(badBody),
        });
        assert.equal(resInvalid.status, 400, `Expected 400 for body ${JSON.stringify(badBody)}`);
        assert.equal(((await resInvalid.json()) as { errorCode: string }).errorCode, 'BAD_REQUEST');
      }

      // 7b. Non-duplicate hash -> 200 { duplicate: false, existingSource: null } (normalized lowercase)
      const absentSha = 'a'.repeat(64);
      const resMiss = await fetch(`${checkBase}/api/projects/${pCheck}/sources/check-duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentSha256: absentSha.toUpperCase() }),
      });
      assert.equal(resMiss.status, 200);
      assert.deepEqual(await resMiss.json(), {
        duplicate: false,
        contentSha256: absentSha,
        existingSource: null,
      });

      // 7c. Upload a new source -> check-duplicate returns 200 { duplicate: true, existingSource }
      const docBytes = Buffer.from('# Precheck Doc\nUnique bytes for check-duplicate route.', 'utf8');
      const docSha = computeBufferSha256(docBytes);
      const docMp = buildMultipartBody({
        filename: 'precheck.md',
        contentType: 'text/markdown',
        content: docBytes,
        fields: { title: 'Precheck Doc' },
      });
      const resUp = await fetch(`${checkBase}/api/projects/${pCheck}/sources/upload`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${docMp.boundary}` },
        body: new Uint8Array(docMp.body),
      });
      assert.equal(resUp.status, 200);
      const upJson = (await resUp.json()) as { source: { id: string; title: string; filename: string; modality: string }; slices: unknown[] };

      const resHit = await fetch(`${checkBase}/api/projects/${pCheck}/sources/check-duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentSha256: docSha.toUpperCase() }),
      });
      assert.equal(resHit.status, 200);
      assert.deepEqual(await resHit.json(), {
        duplicate: true,
        contentSha256: docSha,
        existingSource: {
          id: upJson.source.id,
          title: upJson.source.title,
          filename: upJson.source.filename,
          modality: upJson.source.modality,
          sliceCount: upJson.slices.length,
        },
      });

      // 7d. POST /sources/upload without duplicatePolicy STILL returns HTTP 409 DUPLICATE_SOURCE
      const resUploadDup = await fetch(`${checkBase}/api/projects/${pCheck}/sources/upload`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${docMp.boundary}` },
        body: new Uint8Array(docMp.body),
      });
      assert.equal(resUploadDup.status, 409);
      const upDupJson = (await resUploadDup.json()) as { errorCode: string; existingSourceId: string; contentSha256: string };
      assert.equal(upDupJson.errorCode, 'DUPLICATE_SOURCE');
      assert.equal(upDupJson.existingSourceId, upJson.source.id);
      assert.equal(upDupJson.contentSha256, docSha);

      // 7e. Soft-deleted source does NOT match as duplicate
      const resDel = await fetch(`${checkBase}/api/projects/${pCheck}/sources/${upJson.source.id}`, { method: 'DELETE' });
      assert.equal(resDel.status, 200);
      const resAfterTrash = await fetch(`${checkBase}/api/projects/${pCheck}/sources/check-duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentSha256: docSha }),
      });
      assert.equal(resAfterTrash.status, 200);
      assert.deepEqual(await resAfterTrash.json(), {
        duplicate: false,
        contentSha256: docSha,
        existingSource: null,
      });

      // 7f. Legacy source (content_sha256 IS NULL with stored blob) matches AND backfills content_sha256
      const legacyPng = makeValidPng(3, 3, 0x77);
      const legacySha = computeBufferSha256(legacyPng);
      const legacyBlob = await blobStorage.putBlob({
        projectId: pCheck,
        filename: 'legacy.png',
        mimeType: 'image/png',
        buffer: legacyPng,
      });
      const legacySourceId = 'SRC-LEGACY-NULL-SHA';
      await db.insert(schema.sources).values({
        id: legacySourceId,
        projectId: pCheck,
        title: 'Legacy Photo',
        filename: 'legacy.png',
        modality: 'image',
        mimeType: 'image/png',
        blobKey: legacyBlob.blobKey,
        hasBlob: true,
        sizeBytes: legacyBlob.sizeBytes,
        contentSha256: null,
        deletedAt: null,
      });

      const resLegacy = await fetch(`${checkBase}/api/projects/${pCheck}/sources/check-duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentSha256: legacySha }),
      });
      assert.equal(resLegacy.status, 200);
      assert.deepEqual(await resLegacy.json(), {
        duplicate: true,
        contentSha256: legacySha,
        existingSource: {
          id: legacySourceId,
          title: 'Legacy Photo',
          filename: 'legacy.png',
          modality: 'image',
          sliceCount: 0,
        },
      });
      const [backfilled] = await db.select().from(schema.sources).where(and(eq(schema.sources.projectId, pCheck), eq(schema.sources.id, legacySourceId)));
      assert.equal(backfilled?.contentSha256, legacySha);

      // 7g. Aborted client request during check-duplicate cleans up cleanly without 500
      const legacyAbortPng = makeValidPng(4, 4, 0x55);
      const legacyAbortBlob = await blobStorage.putBlob({
        projectId: pCheck,
        filename: 'legacy-abort.png',
        mimeType: 'image/png',
        buffer: legacyAbortPng,
      });
      await db.insert(schema.sources).values({
        id: 'SRC-LEGACY-ABORT',
        projectId: pCheck,
        title: 'Legacy Abort Photo',
        filename: 'legacy-abort.png',
        modality: 'image',
        mimeType: 'image/png',
        blobKey: legacyAbortBlob.blobKey,
        hasBlob: true,
        sizeBytes: legacyAbortBlob.sizeBytes,
        contentSha256: null,
        deletedAt: null,
      });

      delayReadBlob = true;
      const payload = JSON.stringify({ contentSha256: 'b'.repeat(64) });
      const abortReq = http.request(
        `${checkBase}/api/projects/${pCheck}/sources/check-duplicate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        },
        (res) => res.resume(),
      );
      abortReq.on('error', () => undefined);
      abortReq.write(payload);
      abortReq.end();
      await readBlobStartedPromise;
      abortReq.destroy();
      await new Promise<void>((r) => setTimeout(r, 80));
      delayReadBlob = false;
      releaseReadBlob?.();
      await new Promise<void>((r) => setTimeout(r, 80));
      assert.equal(unhandledServerError, null, 'Expected zero 500 errors on aborted check-duplicate');

      // Server remains healthy afterward
      const resPostAbort = await fetch(`${checkBase}/api/projects/${pCheck}/sources/check-duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contentSha256: legacySha }),
      });
      assert.equal(resPostAbort.status, 200);
      assert.equal(((await resPostAbort.json()) as { duplicate: boolean }).duplicate, true);
    } finally {
      await new Promise<void>((resolve) => checkServer.close(() => resolve()));
    }
  });

  it('8. Finding ③: concurrent replace/reslice conflicts throw SourceTargetConflictError (409), roll back, clean up new blob, and preserve live/trashed target', async () => {
    const pConc = (await createBlankProject(db, { title: 'Concurrent Replace Safety' })).project.id;

    // Helper parser that runs a hook mid-parse to simulate concurrent mutation.
    const makeHookedImageParser = (onParse: () => Promise<void>): ModalityParserAdapter => ({
      id: 'hooked-img-parser',
      canParse: () => true,
      async parse(input) {
        await onParse();
        return {
          modality: 'image',
          mimeType: input.mimeType,
          summary: 'hooked parsed summary',
          meta: 'IMAGE · hooked',
          dateRecorded: '2026-12-21',
          durationSec: null,
          waveform: null,
          parserId: 'hooked-img-parser',
          providerId: null,
          modelId: null,
          anchors: [
            {
              id: `${input.sourceId}-anc-01`,
              anchorKind: 'image_region',
              pageNo: null,
              locator: 'Box #1 · Full Frame',
              startSec: null,
              endSec: null,
              bboxJson: { x: 0, y: 0, w: 100, h: 100 },
              speaker: null,
              rawText: 'Stale parsed observation.',
              structuredPayloadJson: null,
              sortOrder: 0,
            },
          ],
        };
      },
    });

    const baseSlicer = createMultimodalSlicerSkill({ parser: new DeterministicTextParser() });

    // 8a. Concurrent replace SHA/updatedAt change -> throws SOURCE_MODIFIED_CONCURRENTLY, cleans up new blob, leaves newer version intact
    const initial = await baseSlicer.run(
      { title: 'V1 Doc', filename: 'v1.md', content: 'Version 1 text', persistMessage: false },
      { db, blobStorage, modelRouter: makeMockRouter(), projectId: pConc },
    );
    const newerSha = computeBufferSha256(Buffer.from('Version 2 newer text', 'utf8'));
    const writtenOnAbort: string[] = [];
    const deletedOnAbort: string[] = [];
    const trackingStorage: BlobStorageAdapter = {
      mode: 'local',
      async putBlob(input) {
        const res = await blobStorage.putBlob(input);
        writtenOnAbort.push(res.blobKey);
        return res;
      },
      readBlobBuffer: (pid, bk) => blobStorage.readBlobBuffer(pid, bk),
      getBlobStreamUrl: (pid, bk) => blobStorage.getBlobStreamUrl(pid, bk),
      deleteProjectBlobs: (pid) => blobStorage.deleteProjectBlobs(pid),
      async deleteBlob(pid, bk) {
        deletedOnAbort.push(bk);
        await blobStorage.deleteBlob(pid, bk);
      },
    };

    const staleReplaceSlicer = createMultimodalSlicerSkill({
      parser: makeHookedImageParser(async () => {
        await db.update(schema.sources)
          .set({ title: 'V2 Doc Newer', contentSha256: newerSha, updatedAt: new Date(Date.now() + 5_000) })
          .where(and(eq(schema.sources.projectId, pConc), eq(schema.sources.id, initial.source.id)));
      }),
    });

    await assert.rejects(
      () =>
        staleReplaceSlicer.run(
          {
            sourceId: initial.source.id,
            title: 'Stale Replace Attempt',
            filename: 'stale.png',
            mimeType: 'image/png',
            fileBase64: VALID_PNG_1X1.toString('base64'),
            duplicatePolicy: 'replace',
            persistMessage: false,
          },
          { db, blobStorage: trackingStorage, modelRouter: makeMockRouter(), projectId: pConc },
        ),
      (err: unknown) => err instanceof SourceTargetConflictError && err.code === 'SOURCE_MODIFIED_CONCURRENTLY' && err.statusCode === 409,
    );
    assert.equal(writtenOnAbort.length, 1);
    assert.deepEqual(deletedOnAbort, writtenOnAbort);
    assert.equal(await blobExistsOnDisk(blobStorage, pConc, writtenOnAbort[0]!), false);
    const [keptNewer] = await db.select().from(schema.sources).where(eq(schema.sources.id, initial.source.id));
    assert.equal(keptNewer?.title, 'V2 Doc Newer');
    assert.equal(keptNewer?.contentSha256, newerSha);

    // 8b. Concurrent soft-delete during reslice -> throws SOURCE_DELETED_CONCURRENTLY, preserves original slices upon restore
    const targetForSoft = await baseSlicer.run(
      { title: 'Original Before SoftDel', filename: 'orig.md', content: 'Original slice body to preserve.', persistMessage: false },
      { db, blobStorage, modelRouter: makeMockRouter(), projectId: pConc },
    );
    const origSliceIds = targetForSoft.slices.map((s) => s.id);
    const softDelDuringResliceSlicer = createMultimodalSlicerSkill({
      parser: makeHookedImageParser(async () => {
        await softDeleteSourceInDb(db, pConc, targetForSoft.source.id);
      }),
    });
    await assert.rejects(
      () =>
        softDelDuringResliceSlicer.run(
          {
            sourceId: targetForSoft.source.id,
            title: 'Overwriting Reslice',
            filename: 'orig.png',
            mimeType: 'image/png',
            fileBase64: VALID_PNG_1X1.toString('base64'),
            persistMessage: false,
          },
          { db, blobStorage, modelRouter: makeMockRouter(), projectId: pConc },
        ),
      (err: unknown) => err instanceof SourceTargetConflictError && err.code === 'SOURCE_DELETED_CONCURRENTLY' && err.statusCode === 409,
    );
    const restoredAfterConflict = await restoreSourceInDb(db, pConc, targetForSoft.source.id);
    assert.equal(restoredAfterConflict.title, 'Original Before SoftDel');
    assert.deepEqual(
      restoredAfterConflict.workspace.slices.filter((s) => s.sourceId === targetForSoft.source.id).map((s) => s.id),
      origSliceIds,
    );

    // 8c. Concurrent permanent delete during replace -> throws SOURCE_DELETED_CONCURRENTLY and NEVER re-inserts the row
    const targetForPerm = await baseSlicer.run(
      { title: 'Will Be Purged', filename: 'purge.md', content: 'Gone forever.', persistMessage: false },
      { db, blobStorage, modelRouter: makeMockRouter(), projectId: pConc },
    );
    const permDelDuringReplaceSlicer = createMultimodalSlicerSkill({
      parser: makeHookedImageParser(async () => {
        await permanentlyDeleteSourceInDb(db, blobStorage, pConc, targetForPerm.source.id);
      }),
    });
    await assert.rejects(
      () =>
        permDelDuringReplaceSlicer.run(
          {
            sourceId: targetForPerm.source.id,
            title: 'Zombie Reinsert',
            filename: 'purge.png',
            mimeType: 'image/png',
            fileBase64: VALID_PNG_1X1.toString('base64'),
            duplicatePolicy: 'replace',
            persistMessage: false,
          },
          { db, blobStorage, modelRouter: makeMockRouter(), projectId: pConc },
        ),
      (err: unknown) => err instanceof SourceTargetConflictError && err.code === 'SOURCE_DELETED_CONCURRENTLY',
    );
    const [ghost] = await db.select().from(schema.sources).where(eq(schema.sources.id, targetForPerm.source.id));
    assert.equal(ghost, undefined, 'Permanently deleted target must NEVER be re-inserted');

    // 8d. /rebind-blob atomicity: rebindSourceBlobInDb persists contentSha256 in the same tx, and on failure cleans up new blob without touching live blob
    const origBlob = await blobStorage.putBlob({ projectId: pConc, filename: 'live.png', mimeType: 'image/png', buffer: VALID_PNG_1X1 });
    const rebindSrcId = 'SRC-REBIND-ATOMIC';
    await db.insert(schema.sources).values({
      id: rebindSrcId,
      projectId: pConc,
      title: 'Atomic Rebind Target',
      filename: 'live.png',
      modality: 'image',
      mimeType: 'image/png',
      blobKey: origBlob.blobKey,
      hasBlob: true,
      sizeBytes: origBlob.sizeBytes,
      contentSha256: computeBufferSha256(VALID_PNG_1X1),
      deletedAt: null,
    });
    const newRebindPng = makeValidPng(2, 2, 0x44);
    const newRebindSha = computeBufferSha256(newRebindPng);
    const badRebindMp = buildMultipartBody({ filename: 'bad.png', contentType: 'image/png', content: newRebindPng });
    const rebindDeletedKeys: string[] = [];
    const rebindWrittenKeys: string[] = [];
    const failTxDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async () => {
            throw new Error('simulated tx failure before commit');
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const rebindStorage: BlobStorageAdapter = {
      mode: 'local',
      async putBlob(input) {
        const res = await blobStorage.putBlob(input);
        rebindWrittenKeys.push(res.blobKey);
        return res;
      },
      readBlobBuffer: (pid, bk) => blobStorage.readBlobBuffer(pid, bk),
      getBlobStreamUrl: (pid, bk) => blobStorage.getBlobStreamUrl(pid, bk),
      deleteProjectBlobs: (pid) => blobStorage.deleteProjectBlobs(pid),
      async deleteBlob(pid, bk) {
        rebindDeletedKeys.push(bk);
        await blobStorage.deleteBlob(pid, bk);
      },
    };
    const rebindApp = makeTestApp({ db: failTxDb, blobStorage: rebindStorage, modelRouter: makeMockRouter() });
    const rebindServer = http.createServer(rebindApp);
    await new Promise<void>((resolve) => rebindServer.listen(0, '127.0.0.1', () => resolve()));
    const rebindBase = `http://127.0.0.1:${(rebindServer.address() as { port: number }).port}`;
    try {
      const failRes = await fetch(`${rebindBase}/api/projects/${pConc}/sources/${rebindSrcId}/rebind-blob`, {
        method: 'POST',
        headers: { 'Content-Type': `multipart/form-data; boundary=${badRebindMp.boundary}` },
        body: new Uint8Array(badRebindMp.body),
      });
      assert.equal(failRes.status, 500);
      assert.equal(rebindWrittenKeys.length, 1);
      assert.deepEqual(rebindDeletedKeys, rebindWrittenKeys);
      assert.equal(await blobExistsOnDisk(blobStorage, pConc, rebindWrittenKeys[0]!), false);
      assert.equal(await blobExistsOnDisk(blobStorage, pConc, origBlob.blobKey), true);
      const [stillOrig] = await db.select().from(schema.sources).where(eq(schema.sources.id, rebindSrcId));
      assert.equal(stillOrig?.blobKey, origBlob.blobKey);
      assert.notEqual(stillOrig?.contentSha256, newRebindSha);
    } finally {
      await new Promise<void>((resolve) => rebindServer.close(() => resolve()));
    }
  });

  it('9. Finding ④: monotonic non-reused SRC-* IDs + HTTP restore batch guard (409 RESTORE_BATCH_MISMATCH)', async () => {
    const pMono = (await createBlankProject(db, { title: 'Monotonic SRC IDs' })).project.id;
    const slicer = createMultimodalSlicerSkill({ parser: new DeterministicTextParser() });

    const first = await slicer.run(
      { title: 'First Monotonic', filename: 'first.md', content: 'First upload bytes.', persistMessage: false },
      { db, blobStorage, modelRouter: makeMockRouter(), projectId: pMono },
    );
    assert.match(first.source.id, /^SRC-\d+$/);
    const firstNum = Number.parseInt(first.source.id.slice(4), 10);

    // Permanently delete first source
    await permanentlyDeleteSourceInDb(db, blobStorage, pMono, first.source.id);

    // Upload a brand new source -> MUST allocate a strictly higher ID (never reuse first.source.id!)
    const second = await slicer.run(
      { title: 'Second Monotonic', filename: 'second.md', content: 'Second upload bytes.', persistMessage: false },
      { db, blobStorage, modelRouter: makeMockRouter(), projectId: pMono },
    );
    assert.notEqual(second.source.id, first.source.id);
    const secondNum = Number.parseInt(second.source.id.slice(4), 10);
    assert.ok(secondNum > firstNum, `Expected ${second.source.id} > ${first.source.id}`);

    // HTTP POST /:sourceId/restore with stale expectedDeletedAt -> 409 RESTORE_BATCH_MISMATCH
    const monoApp = makeTestApp({ db, blobStorage, modelRouter: makeMockRouter() });
    const monoServer = http.createServer(monoApp);
    await new Promise<void>((resolve) => monoServer.listen(0, '127.0.0.1', () => resolve()));
    const monoBase = `http://127.0.0.1:${(monoServer.address() as { port: number }).port}`;
    try {
      const del1Res = await fetch(`${monoBase}/api/projects/${pMono}/sources/${second.source.id}`, { method: 'DELETE' });
      assert.equal(del1Res.status, 200);
      const staleDeletedAt = ((await del1Res.json()) as { deletedAt: string }).deletedAt;

      // Restore and re-delete with a newer timestamp
      assert.equal((await fetch(`${monoBase}/api/projects/${pMono}/sources/${second.source.id}/restore`, { method: 'POST' })).status, 200);
      await new Promise((r) => setTimeout(r, 15));
      const del2Res = await fetch(`${monoBase}/api/projects/${pMono}/sources/${second.source.id}`, { method: 'DELETE' });
      assert.equal(del2Res.status, 200);
      const currentDeletedAt = ((await del2Res.json()) as { deletedAt: string }).deletedAt;
      assert.notEqual(staleDeletedAt, currentDeletedAt);

      // Stale token MUST return 409 RESTORE_BATCH_MISMATCH and NOT restore
      const staleRestoreRes = await fetch(`${monoBase}/api/projects/${pMono}/sources/${second.source.id}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedDeletedAt: staleDeletedAt }),
      });
      assert.equal(staleRestoreRes.status, 409);
      assert.equal(((await staleRestoreRes.json()) as { errorCode: string }).errorCode, 'RESTORE_BATCH_MISMATCH');

      // Current token succeeds
      const okRestoreRes = await fetch(`${monoBase}/api/projects/${pMono}/sources/${second.source.id}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedDeletedAt: currentDeletedAt }),
      });
      assert.equal(okRestoreRes.status, 200);
    } finally {
      await new Promise<void>((resolve) => monoServer.close(() => resolve()));
    }
  });

  it('10. Barrier-synchronized real HTTP concurrent duplicate uploads return [200, 409] with single active source and intact winning blob', async () => {
    const pRace = (await createBlankProject(db, { title: 'Concurrent HTTP Dup Barrier' })).project.id;

    let entered = 0;
    const seenDraftSourceIds: string[] = [];
    let release!: () => void;
    let rejectGate!: (err: Error) => void;
    const gate = new Promise<void>((resolve, reject) => {
      release = resolve;
      rejectGate = reject;
    });
    const barrierTimer = setTimeout(() => {
      rejectGate(new Error(`2-party parse barrier timed out (entered=${entered})`));
    }, 5_000);

    const barrierParser: ModalityParserAdapter = {
      id: 'barrier-dup-image-parser',
      canParse: () => true,
      async parse(input) {
        seenDraftSourceIds.push(input.sourceId);
        entered += 1;
        if (entered === 2) {
          clearTimeout(barrierTimer);
          release();
        }
        await gate;
        return {
          modality: 'image',
          mimeType: input.mimeType,
          summary: 'Concurrent duplicate barrier photo',
          meta: 'IMAGE · barrier',
          dateRecorded: '2026-12-21',
          durationSec: null,
          waveform: null,
          parserId: 'barrier-dup-image-parser',
          providerId: null,
          modelId: null,
          anchors: [
            {
              id: `${input.sourceId}-anc-01`,
              anchorKind: 'image_region',
              pageNo: null,
              locator: 'Box #1 · Full Frame',
              startSec: null,
              endSec: null,
              bboxJson: { x: 0, y: 0, w: 100, h: 100 },
              speaker: null,
              rawText: 'Concurrent duplicate test image.',
              structuredPayloadJson: null,
              sortOrder: 0,
            },
          ],
        };
      },
    };

    const barrierSlicer = createMultimodalSlicerSkill({ parser: barrierParser });
    const barrierRegistry: SkillRegistry = {
      ...defaultSkillRegistry,
      getSkill(name: string) {
        if (name === 'multimodal-slicer') return barrierSlicer as never;
        return defaultSkillRegistry.getSkill(name as never);
      },
    } as SkillRegistry;

    const raceApp = makeTestApp({
      db,
      blobStorage,
      modelRouter: makeMockRouter(),
      skillRegistry: barrierRegistry,
    });
    const raceServer = http.createServer(raceApp);
    await new Promise<void>((resolve) => raceServer.listen(0, '127.0.0.1', () => resolve()));
    const raceBase = `http://127.0.0.1:${(raceServer.address() as { port: number }).port}`;

    try {
      const mp = buildMultipartBody({
        filename: 'concurrent-dup.png',
        contentType: 'image/png',
        content: VALID_PNG_1X1,
        fields: { title: 'Concurrent Barrier Photo' },
      });

      const sendUpload = () =>
        fetch(`${raceBase}/api/projects/${pRace}/sources/upload`, {
          method: 'POST',
          headers: { 'Content-Type': `multipart/form-data; boundary=${mp.boundary}` },
          body: new Uint8Array(mp.body),
        });

      const [resA, resB] = await Promise.all([sendUpload(), sendUpload()]);
      const statuses = [resA.status, resB.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409]);

      // Confirm both requests reached the barrier with the exact same pre-tx draft SRC-* ID.
      assert.equal(seenDraftSourceIds.length, 2);
      assert.equal(seenDraftSourceIds[0], seenDraftSourceIds[1]);

      const winRes = resA.status === 200 ? resA : resB;
      const loseRes = resA.status === 409 ? resA : resB;

      const winJson = (await winRes.json()) as { source: { id: string; blobKey?: string | null } };
      const loseJson = (await loseRes.json()) as {
        code: string;
        errorCode: string;
        existingSource: { id: string };
        existingSourceId: string;
      };

      assert.equal(loseJson.code, 'DUPLICATE_SOURCE');
      assert.equal(loseJson.errorCode, 'DUPLICATE_SOURCE');
      assert.equal(loseJson.existingSource.id, winJson.source.id);
      assert.equal(loseJson.existingSourceId, winJson.source.id);

      const activeSources = await db
        .select()
        .from(schema.sources)
        .where(eq(schema.sources.projectId, pRace));
      const nonDeleted = activeSources.filter((s) => s.deletedAt === null);
      assert.equal(nonDeleted.length, 1);
      assert.equal(activeSources.length, 1);
      assert.equal(nonDeleted[0]?.id, winJson.source.id);

      const winBlobKey = nonDeleted[0]?.blobKey;
      assert.ok(winBlobKey, 'Expected winning source to persist a blobKey');
      const storedBlob = await blobStorage.readBlobBuffer(pRace, winBlobKey);
      assert.deepEqual(storedBlob.buffer, VALID_PNG_1X1);
    } finally {
      clearTimeout(barrierTimer);
      await new Promise<void>((resolve) => raceServer.close(() => resolve()));
    }
  });
});
