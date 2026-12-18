import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import express from 'express';
import { z } from 'zod';
import { createApp } from '../app';
import { createDatabase } from '../db/client';
import * as dbSchema from '../db/schema';
import {
  activateProject,
  createBlankProject,
  deleteProject,
  getActiveProjectId,
  setCachedActiveProjectId,
} from '../db/workspaceHydrator';
import {
  PPStructureV3DocumentParser,
  getUnifiedParserServiceStatus,
} from '../parsers/ppStructureV3Parser';
import { ModelNotConfiguredError } from '../skills/types';
import { detectAllCliHarnesses } from '../providers/cliHarnessRegistry';
import {
  canAttachStoredCredentials,
  createModelRouter,
  hasAuthHeaders,
  isAuthHeaderName,
  normalizeEndpointUrl,
  resolveEffectiveAuthMode,
  stripAuthHeaders,
} from '../providers/modelRouter';
import {
  CrossOriginRedirectBlockedError,
  createOriginSafeFetch,
  isCrossOriginRedirectError,
} from '../providers/openaiCompatibleProvider';
import { createModelsRouter } from '../routes/models';
import { createParsersRouter } from '../routes/parsers';
import { createProjectsRouter, HttpRequestError } from '../routes/projects';
import { LocalFsBlobStorage } from '../storage/blobStorage';
import { ModelOnboardingStatusSchema } from '../skills/model-onboarding/schema';
import type {
  DeleteProviderResponse,
  HealthResponse,
  ModelOnboardingStatus,
  ParserServiceStatus,
  ProviderExtraConfigJson,
  ResetModelsResponse,
  TestProviderResponse,
} from '../../src/domain/apiTypes';

function buildMinimalPdf(lines: string[]): Buffer {
  const escaped = lines
    .map((line, i) => {
      const safe = line
        .replace(/\\/g, '\\\\')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)');
      return i === 0 ? `(${safe}) Tj` : `0 -16 Td (${safe}) Tj`;
    })
    .join('\n');
  const stream = `BT\n/F1 12 Tf\n72 740 Td\n${escaped}\nET\n`;
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

async function startMockOpenAiEndpoint(opts: {
  models: string[];
  requireBearer?: string | null;
  rejectModel?: string;
  omitModelsEndpoint?: boolean;
  omitEmbeddingsEndpoint?: boolean;
  responseModelOverride?: string;
  embedModelOverride?: string;
  delayMs?: number;
  rejectWhen?: (
    parsed: URL,
    headers: Record<string, string | string[] | undefined>,
  ) => boolean;
  gate?: (
    parsed: URL,
    body: unknown,
    headers: Record<string, string | string[] | undefined>,
  ) => Promise<void> | void;
}): Promise<{
  origin: string;
  baseUrl: string;
  requests: Array<{
    method: string;
    path: string;
    authHeader: string | null;
    headers: Record<string, string | string[] | undefined>;
    body: unknown;
  }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{
    method: string;
    path: string;
    authHeader: string | null;
    headers: Record<string, string | string[] | undefined>;
    body: unknown;
  }> = [];

  const server = http.createServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk;
    });
    req.on('end', async () => {
      if (opts.delayMs && opts.delayMs > 0) {
        await new Promise((r) => setTimeout(r, opts.delayMs));
      }
      const urlPath = req.url ?? '/';
      const pathOnly = urlPath.split('?')[0] ?? '/';
      const authHeader =
        typeof req.headers.authorization === 'string'
          ? req.headers.authorization
          : null;
      let parsedBody: unknown = null;
      if (rawBody.trim()) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }
      requests.push({
        method: req.method ?? 'GET',
        path: urlPath,
        authHeader,
        headers: { ...req.headers },
        body: parsedBody,
      });

      const parsedUrl = new URL(urlPath, 'http://127.0.0.1');
      if (opts.gate) {
        await opts.gate(parsedUrl, parsedBody, req.headers);
      }
      if (opts.rejectWhen && opts.rejectWhen(parsedUrl, req.headers)) {
        res.statusCode = 401;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'Rejected by test fixture' } }));
        return;
      }

      if (opts.requireBearer !== undefined) {
        if (opts.requireBearer === null && authHeader) {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: { message: 'Unexpected Authorization header' } }));
          return;
        }
        if (
          typeof opts.requireBearer === 'string' &&
          authHeader !== `Bearer ${opts.requireBearer}`
        ) {
          res.statusCode = 401;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: { message: 'Invalid Bearer token' } }));
          return;
        }
      }

      if (req.method === 'GET' && (pathOnly === '/v1/models' || pathOnly.endsWith('/models'))) {
        if (opts.omitModelsEndpoint) {
          res.statusCode = 404;
          res.end('Not Found');
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            object: 'list',
            data: opts.models.map((id) => ({ id, object: 'model' })),
          }),
        );
        return;
      }

      if (req.method === 'POST' && pathOnly.endsWith('/chat/completions')) {
        const reqModel = String(
          (parsedBody as { model?: unknown } | null)?.model ?? opts.models[0] ?? 'gpt-4o-mini',
        );
        if (opts.rejectModel && reqModel === opts.rejectModel) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              error: { message: `The model '${reqModel}' does not exist` },
            }),
          );
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'chatcmpl-w2',
            object: 'chat.completion',
            model: opts.responseModelOverride ?? reqModel,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'OK' },
                finish_reason: 'stop',
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && pathOnly.endsWith('/embeddings')) {
        if (opts.omitEmbeddingsEndpoint) {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: { message: 'Embeddings unsupported' } }));
          return;
        }
        const reqModel = String(
          (parsedBody as { model?: unknown } | null)?.model ?? 'text-embedding-3-small',
        );
        const vec = new Array<number>(768).fill(0);
        vec[0] = 1;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            object: 'list',
            model: opts.embedModelOverride ?? reqModel,
            data: [{ object: 'embedding', index: 0, embedding: vec }],
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    baseUrl: `${origin}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createOneShotGate(): {
  promise: Promise<void>;
  release: () => void;
} {
  let releaseResolve: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    releaseResolve = resolve;
  });
  let released = false;
  return {
    promise,
    release: () => {
      if (!released) {
        released = true;
        releaseResolve();
      }
    },
  };
}

async function waitForCondition(
  cond: () => boolean,
  timeoutMs = 15_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function startWave2ModelsApi(
  env: Record<string, string | undefined>,
): Promise<{
  origin: string;
  close: () => Promise<void>;
  dbCtx: Awaited<ReturnType<typeof createDatabase>>;
  router: ReturnType<typeof createModelRouter>;
}> {
  const dbCtx = await createDatabase({ inMemory: true });
  const router = createModelRouter({
    db: dbCtx.db,
    masterKey: 'wave2-test-master-key-32-bytes-ok',
    env,
    enableEnvFallback: false,
    enableCliAutoDetect: false,
  });
  const app = express();
  app.use(express.json());
  app.use('/api', createModelsRouter({ modelRouter: router }));
  app.use(
    (
      err: unknown,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      if (err instanceof HttpRequestError) {
        res
          .status(err.statusCode)
          .json({ ok: false, errorCode: err.code, message: err.message });
        return;
      }
      res.status(500).json({ ok: false, errorCode: 'INTERNAL_ERROR' });
    },
  );
  const apiSrv = http.createServer(app);
  await new Promise<void>((resolve) => apiSrv.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;
  return {
    origin,
    dbCtx,
    router,
    close: async () => {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => apiSrv.close(() => resolve()));
      await dbCtx.close();
    },
  };
}

describe('Wave 2 ModelRouter, Routes & Parser Provenance Regressions', () => {
  let suiteTmp = '';
  let mockCliDir = '';
  let unauthHome = '';
  let authHome = '';

  before(async () => {
    suiteTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-wave2-router-'));
    mockCliDir = path.join(suiteTmp, 'bin');
    unauthHome = path.join(suiteTmp, 'unauth-home');
    authHome = path.join(suiteTmp, 'auth-home');
    await fs.mkdir(mockCliDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(unauthHome, { recursive: true, mode: 0o700 });
    await fs.mkdir(authHome, { recursive: true, mode: 0o700 });

    // Authenticated home markers
    await fs.mkdir(path.join(authHome, '.dsh'), { recursive: true });
    await fs.writeFile(path.join(authHome, '.dsh', '.credentials.yaml'), 'token: ok\n');
    await fs.mkdir(path.join(authHome, '.pi', 'agent'), { recursive: true });
    await fs.writeFile(
      path.join(authHome, '.pi', 'agent', 'auth.json'),
      JSON.stringify({ openai: { apiKey: 'pi-token' } }),
    );
    await fs.writeFile(
      path.join(authHome, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'test@example.com' } }),
    );

    // Mock `claude` without `auth status` subcommand (--help exits 0 even when unauthenticated!)
    await fs.writeFile(
      path.join(mockCliDir, 'claude'),
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('claude 1.2.0'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') { console.error('error: unknown command auth'); process.exit(1); }
if (args[0] === '--help') { console.log('Usage: claude -p'); process.exit(0); }
const modelIdx = args.indexOf('--model');
const requestedModel = modelIdx >= 0 ? args[modelIdx + 1] : '';
if (requestedModel === 'nonexistent-cli-model') {
  console.error('Error: unknown model ' + requestedModel);
  process.exit(1);
}
console.log('OK');
process.exit(0);
`,
      { mode: 0o755 },
    );

    // Mock `dsh` (--version & --help exit 0 even when ~/.dsh is empty!)
    await fs.writeFile(
      path.join(mockCliDir, 'dsh'),
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('dsh 0.2.1'); process.exit(0); }
if (args[0] === '--help') { console.log('Usage: dsh --profile headless'); process.exit(0); }
const modelIdx = args.indexOf('--model');
const requestedModel = modelIdx >= 0 ? args[modelIdx + 1] : '';
if (requestedModel === 'nonexistent-cli-model') {
  console.error('Error: invalid model ' + requestedModel);
  process.exit(1);
}
console.log('OK');
process.exit(0);
`,
      { mode: 0o755 },
    );

    // Mock `pi` (--version & --help exit 0 even when unauthenticated!)
    await fs.writeFile(
      path.join(mockCliDir, 'pi'),
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('pi 0.6.0'); process.exit(0); }
if (args[0] === '--help') { console.log('Usage: pi -p'); process.exit(0); }
console.log('OK');
process.exit(0);
`,
      { mode: 0o755 },
    );

    // Mock `codex`
    await fs.writeFile(
      path.join(mockCliDir, 'codex'),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex 0.45.0'); process.exit(0); }
if (args[0] === 'login' && args[1] === 'status') {
  if (process.env.MOCK_CODEX_LOGGED_OUT === '1') {
    console.log('Not logged in');
    process.exit(1);
  }
  console.log('Logged in using ChatGPT Pro');
  process.exit(0);
}
if (args[0] === 'exec') {
  const mIdx = args.indexOf('--model');
  const requestedModel = mIdx >= 0 ? args[mIdx + 1] : '';
  if (requestedModel === 'nonexistent-cli-model') {
    console.error('Error: unsupported model ' + requestedModel);
    process.exit(1);
  }
  const oIdx = args.indexOf('-o');
  const outPath = oIdx >= 0 ? args[oIdx + 1] : null;
  if (outPath) fs.writeFileSync(outPath, 'OK', 'utf8');
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'OK' } }));
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o755 },
    );
  });

  after(async () => {
    await fs.rm(suiteTmp, { recursive: true, force: true }).catch(() => undefined);
  });

  it('W2-01: enforces origin-scoped credential isolation, authMode (saved/anonymous/replace), and clearApiKeyOnly / DELETE credential', async () => {
    const serverA = await startMockOpenAiEndpoint({
      models: ['model-a'],
      requireBearer: 'sk-origin-a-secret-9999',
    });
    const serverB = await startMockOpenAiEndpoint({
      models: ['model-b'],
      requireBearer: null,
    });
    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        if (err instanceof HttpRequestError) {
          res.status(err.statusCode).json({
            ok: false,
            errorCode: err.code,
            message: err.message,
          });
          return;
        }
        res.status(500).json({ ok: false, errorCode: 'INTERNAL_ERROR' });
      },
    );
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      // 1. Save provider for origin A with key + custom timeout
      const upsertRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-origin-a',
          kind: 'openai_compatible',
          label: 'Origin A Endpoint',
          baseUrl: serverA.baseUrl,
          apiKey: 'sk-origin-a-secret-9999',
          defaultModel: 'model-a',
          timeoutSec: 90,
          bindSlots: { fast_extract: 'model-a', deep_reasoning: 'model-a' },
        }),
      });
      assert.equal(upsertRes.status, 200);
      const savedA = (await upsertRes.json()) as ModelOnboardingStatus;
      const provA = savedA.providers.find((p) => p.id === 'prov-origin-a');
      assert.ok(provA);
      assert.equal(provA.hasApiKey, true);
      assert.equal(provA.credentialOrigin, serverA.origin.toLowerCase());

      // 2. Testing origin B with authMode='saved' MUST reject with origin_mismatch and NEVER contact serverB!
      const prevBCount = serverB.requests.length;
      const mismatchRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-origin-a',
          kind: 'openai_compatible',
          baseUrl: serverB.baseUrl,
          authMode: 'saved',
          modelId: 'model-b',
        }),
      });
      assert.equal(mismatchRes.status, 200);
      const mismatchBody = (await mismatchRes.json()) as TestProviderResponse;
      assert.equal(mismatchBody.ok, false);
      assert.equal(mismatchBody.errorKind, 'origin_mismatch');
      assert.equal(serverB.requests.length, prevBCount, 'Must NEVER send origin A key to origin B');

      // 3. Testing origin B with authMode='anonymous' succeeds with ZERO Authorization header
      const anonRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-origin-a',
          kind: 'openai_compatible',
          baseUrl: serverB.baseUrl,
          authMode: 'anonymous',
          modelId: 'model-b',
        }),
      });
      assert.equal(anonRes.status, 200);
      const anonBody = (await anonRes.json()) as TestProviderResponse;
      assert.equal(anonBody.ok, true);
      assert.equal(anonBody.inferenceVerified, true);
      assert.ok(serverB.requests.every((r) => r.authHeader === null));

      // 4. Testing origin B with authMode='replace' uses the supplied key, NOT saved origin A key
      const serverBAuth = await startMockOpenAiEndpoint({
        models: ['model-b'],
        requireBearer: 'sk-origin-b-replacement-1234',
      });
      try {
        const replaceRes = await fetch(`${apiOrigin}/api/models/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'prov-origin-a',
            kind: 'openai_compatible',
            baseUrl: serverBAuth.baseUrl,
            authMode: 'replace',
            apiKey: 'sk-origin-b-replacement-1234',
            modelId: 'model-b',
          }),
        });
        const replaceBody = (await replaceRes.json()) as TestProviderResponse;
        assert.equal(replaceBody.ok, true);
        assert.equal(replaceBody.inferenceVerified, true);
      } finally {
        await serverBAuth.close();
      }

      // 5. clearApiKeyOnly: true clears ONLY credential without persisting unsaved draft edits
      const clearOnlyRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-origin-a',
          kind: 'openai_compatible',
          label: 'UNSAVED DRAFT LABEL MUST NOT PERSIST',
          baseUrl: 'http://127.0.0.1:9999/v1',
          clearApiKeyOnly: true,
        }),
      });
      assert.equal(clearOnlyRes.status, 200);
      const afterClearOnly = (await clearOnlyRes.json()) as ModelOnboardingStatus;
      const clearedProv = afterClearOnly.providers.find((p) => p.id === 'prov-origin-a');
      assert.ok(clearedProv);
      assert.equal(clearedProv.hasApiKey, false);
      assert.equal(clearedProv.maskedApiKey, null);
      assert.equal(clearedProv.credentialOrigin, null);
      assert.equal(clearedProv.label, 'Origin A Endpoint');
      assert.equal(clearedProv.baseUrl, serverA.baseUrl);
      assert.equal(clearedProv.timeoutSec, 90);

      // 6. Save key back and test DELETE /api/models/providers/:id/credential
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-origin-a',
          kind: 'openai_compatible',
          label: 'Origin A Endpoint',
          baseUrl: serverA.baseUrl,
          apiKey: 'sk-origin-a-secret-9999',
        }),
      });
      const delCredRes = await fetch(
        `${apiOrigin}/api/models/providers/prov-origin-a/credential`,
        { method: 'DELETE' },
      );
      assert.equal(delCredRes.status, 200);
      const afterDelCred = (await delCredRes.json()) as ModelOnboardingStatus;
      const provAfterDel = afterDelCred.providers.find((p) => p.id === 'prov-origin-a');
      assert.equal(provAfterDel?.hasApiKey, false);
      assert.equal(provAfterDel?.credentialOrigin, null);

      // 7. Changing baseUrl origin on save without new key clears prior origin's stored key
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-origin-a',
          kind: 'openai_compatible',
          label: 'Origin A Endpoint',
          baseUrl: serverA.baseUrl,
          apiKey: 'sk-origin-a-secret-9999',
        }),
      });
      const blockedMoveRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-origin-a',
          kind: 'openai_compatible',
          label: 'Moved to B',
          baseUrl: serverB.baseUrl,
        }),
      });
      assert.equal(blockedMoveRes.status, 400);
      const blockedMoveErr = (await blockedMoveRes.json()) as { errorCode?: string };
      assert.equal(blockedMoveErr.errorCode, 'PROVIDER_VERIFICATION_FAILED');

      const moveRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-origin-a',
          kind: 'openai_compatible',
          label: 'Moved to B',
          baseUrl: serverB.baseUrl,
          defaultModel: 'model-b',
          bindSlots: {
            fast_extract: 'model-b',
            deep_reasoning: 'model-b',
          },
        }),
      });
      assert.equal(moveRes.status, 200);
      const movedStatus = (await moveRes.json()) as ModelOnboardingStatus;
      const movedProv = movedStatus.providers.find((p) => p.id === 'prov-origin-a');
      assert.equal(movedProv?.hasApiKey, false);
      assert.equal(movedProv?.credentialOrigin, null);
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await serverA.close();
      await serverB.close();
      await dbCtx.close();
    }
  });

  it('W2-02: prevents virtual ID persistence in task_model_bindings, supports auto/explicit/disabled & partial updates, deduplicates profiles, and returns delete impact', async () => {
    const server = await startMockOpenAiEndpoint({ models: ['gpt-4o-mini', 'gpt-4o'] });
    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      // 1. Dedup upsert: saving twice without id for same (kind, origin) reuses 1 profile row
      const firstSave = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'openai_compatible',
          label: 'Local Mock A',
          baseUrl: server.baseUrl,
          defaultModel: 'gpt-4o-mini',
          bindSlots: {
            fast_extract: 'gpt-4o-mini',
            deep_reasoning: 'gpt-4o',
          },
        }),
      });
      assert.equal(firstSave.status, 200);
      const st1 = (await firstSave.json()) as ModelOnboardingStatus;
      assert.equal(st1.providers.length, 1);
      const firstId = st1.providers[0]!.id;

      const secondSave = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'openai_compatible',
          label: 'Local Mock A Updated',
          baseUrl: server.baseUrl,
          defaultModel: 'gpt-4o',
        }),
      });
      assert.equal(secondSave.status, 200);
      const st2 = (await secondSave.json()) as ModelOnboardingStatus;
      assert.equal(st2.providers.length, 1);
      assert.equal(st2.providers[0]!.id, firstId);
      assert.equal(st2.providers[0]!.label, 'Local Mock A Updated');

      // 2. Binding `local:deterministic` or `mode: 'auto'` on embedding returns 200 and stores ZERO virtual DB rows
      const embAutoRes = await fetch(`${apiOrigin}/api/models/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bindings: [
            {
              slot: 'embedding',
              providerId: 'local:deterministic',
              modelId: 'deterministic-hash-768',
            },
          ],
        }),
      });
      assert.equal(embAutoRes.status, 200);
      const embAutoStatus = (await embAutoRes.json()) as ModelOnboardingStatus;
      assert.equal(embAutoStatus.slots.embedding.configured, true);
      assert.equal(embAutoStatus.slots.embedding.isVirtualFallback, true);
      assert.equal(embAutoStatus.slots.embedding.bindingMode, 'auto');
      // Partial update preserved fast_extract & deep_reasoning!
      assert.equal(embAutoStatus.slots.fast_extract.configured, true);
      assert.equal(embAutoStatus.slots.deep_reasoning.configured, true);

      const dbBindings = await dbCtx.db.select().from(dbSchema.taskModelBindings);
      assert.equal(
        dbBindings.some((b) => b.providerId === 'local:deterministic'),
        false,
        'Virtual provider ID must NEVER be inserted into task_model_bindings',
      );

      // 3. Partial slot disable (`mode: 'disabled'`) & restore (`mode: 'auto'`)
      const disableFastRes = await fetch(`${apiOrigin}/api/models/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bindings: [{ slot: 'fast_extract', mode: 'disabled' }],
        }),
      });
      assert.equal(disableFastRes.status, 200);
      const disabledStatus = (await disableFastRes.json()) as ModelOnboardingStatus;
      assert.equal(disabledStatus.slots.fast_extract.configured, false);
      assert.equal(disabledStatus.slots.fast_extract.bindingMode, 'disabled');
      assert.equal(disabledStatus.slots.deep_reasoning.configured, true);

      const restoreFastRes = await fetch(`${apiOrigin}/api/models/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bindings: [{ slot: 'fast_extract', providerId: firstId, modelId: 'gpt-4o-mini', mode: 'explicit' }],
        }),
      });
      assert.equal(restoreFastRes.status, 200);
      const restoredStatus = (await restoreFastRes.json()) as ModelOnboardingStatus;
      assert.equal(restoredStatus.slots.fast_extract.configured, true);
      assert.equal(restoredStatus.slots.fast_extract.bindingMode, 'explicit');

      // 4. DELETE /api/models/providers/:id returns affectedSlots impact
      const delRes = await fetch(`${apiOrigin}/api/models/providers/${firstId}`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);
      const delBody = (await delRes.json()) as DeleteProviderResponse;
      assert.equal(delBody.deletedProviderId, firstId);
      assert.deepEqual(delBody.affectedSlots.sort(), ['deep_reasoning', 'fast_extract']);
      assert.equal(delBody.providers.length, 0);
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await server.close();
      await dbCtx.close();
    }
  });

  it('W2-03 & B24: enforces 3-stage testConnection, exactModelRequired, strict CLI auth (no --help false positives), Vertex JSON validation, draft save, and atomic reset', async () => {
    const mockSrv = await startMockOpenAiEndpoint({
      models: ['gpt-4o-mini'],
      rejectModel: 'bogus-model',
    });
    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      codexPath: path.join(mockCliDir, 'codex'),
      piPath: path.join(mockCliDir, 'pi'),
      claudePath: path.join(mockCliDir, 'claude'),
      dshPath: path.join(mockCliDir, 'dsh'),
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        if (err instanceof HttpRequestError) {
          res.status(err.statusCode).json({
            ok: false,
            errorCode: err.code,
            message: err.message,
          });
          return;
        }
        res.status(500).json({ ok: false, errorCode: 'INTERNAL_ERROR' });
      },
    );
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      // 1. B24: --help exit 0 MUST NOT mark claude, dsh, or pi ready when unauthenticated
      const unauthHarnesses = await detectAllCliHarnesses({
        codexPath: path.join(mockCliDir, 'codex'),
        piPath: path.join(mockCliDir, 'pi'),
        claudePath: path.join(mockCliDir, 'claude'),
        dshPath: path.join(mockCliDir, 'dsh'),
        env: { HOME: unauthHome, PATH: '', MOCK_CODEX_LOGGED_OUT: '1' },
      });
      for (const id of ['claude', 'dsh', 'pi'] as const) {
        const h = unauthHarnesses.find((x) => x.id === id);
        assert.ok(h);
        assert.equal(h.installed, true);
        assert.equal(h.loggedIn, false, `${id} must NOT be loggedIn just from --help exit 0`);
        assert.equal(h.ready, false, `${id} must NOT be ready just from --help exit 0`);
      }

      // 2. B05/B11: 3-stage Test Connection fails with model_not_found and NEVER injects bogus-model into catalogModels/detectedModels
      const badModelRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'openai_compatible',
          baseUrl: mockSrv.baseUrl,
          modelId: 'bogus-model',
          exactModelRequired: true,
        }),
      });
      assert.equal(badModelRes.status, 200);
      const badModelBody = (await badModelRes.json()) as TestProviderResponse;
      assert.equal(badModelBody.ok, false);
      assert.equal(badModelBody.serviceReachable, true);
      assert.equal(badModelBody.modelInCatalog, false);
      assert.equal(badModelBody.inferenceVerified, false);
      assert.equal(badModelBody.errorKind, 'model_not_found');
      assert.equal(badModelBody.catalogModels?.includes('bogus-model'), false);
      assert.equal(badModelBody.detectedModels?.includes('bogus-model'), false);

      // 3. exactModelRequired: true on CLI harness MUST NOT strip --model and fake ok: true
      const authRouter = createModelRouter({
        db: dbCtx.db,
        masterKey: 'wave2-test-master-key-32-bytes-ok',
        codexPath: path.join(mockCliDir, 'codex'),
        claudePath: path.join(mockCliDir, 'claude'),
        dshPath: path.join(mockCliDir, 'dsh'),
        env: { HOME: authHome, PATH: '' },
        enableEnvFallback: false,
        enableCliAutoDetect: false,
      });
      const exactCliRes = await authRouter.testProviderConnection({
        kind: 'claude_cli',
        modelId: 'nonexistent-cli-model',
        exactModelRequired: true,
      });
      assert.equal(exactCliRes.ok, false);
      assert.equal(exactCliRes.errorKind, 'model_not_found');
      assert.equal(exactCliRes.inferenceVerified, false);

      // 4. B07: Unready CLI cannot be bound to slots; saveAsDraft: true preserves working routes!
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-working-oai',
          kind: 'openai_compatible',
          label: 'Working OAI',
          baseUrl: mockSrv.baseUrl,
          defaultModel: 'gpt-4o-mini',
          bindSlots: { fast_extract: 'gpt-4o-mini', deep_reasoning: 'gpt-4o-mini' },
        }),
      });

      const unreadyBindRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-unready-dsh',
          kind: 'dsh_cli',
          label: 'Unready DSH',
          bindSlots: { fast_extract: 'default' },
        }),
      });
      assert.equal(unreadyBindRes.status, 400);

      const draftSaveRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-unready-dsh',
          kind: 'dsh_cli',
          label: 'Unready DSH Draft',
          saveAsDraft: true,
          bindSlots: { fast_extract: 'default' },
        }),
      });
      assert.equal(draftSaveRes.status, 200);
      const afterDraft = (await draftSaveRes.json()) as ModelOnboardingStatus;
      assert.equal(afterDraft.slots.fast_extract.providerId, 'prov-working-oai');
      assert.equal(
        afterDraft.providers.find((p) => p.id === 'prov-unready-dsh')?.enabled,
        false,
      );

      // 5. B09: Malformed Vertex ADC credentialsJson fails BEFORE saving/binding
      const badVertexRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-bad-vertex',
          kind: 'vertex_adc',
          label: 'Bad Vertex',
          extraConfig: {
            project: 'proj-x',
            credentialsJson: '{"type":"service_account","client_email":""}',
          },
        }),
      });
      assert.equal(badVertexRes.status, 400);
      const badVertexErr = (await badVertexRes.json()) as { errorCode?: string };
      assert.equal(badVertexErr.errorCode, 'INVALID_CREDENTIALS_JSON');

      // 6. B08: Atomic reset (`routing_only` vs `full_local_reset`) NEVER force-binds codex_cli
      const routingResetRes = await fetch(`${apiOrigin}/api/models/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'routing_only' }),
      });
      assert.equal(routingResetRes.status, 200);
      const afterRoutingReset = (await routingResetRes.json()) as ResetModelsResponse;
      assert.equal(afterRoutingReset.resetMode, 'routing_only');
      assert.equal(afterRoutingReset.providers.length, 2);
      assert.equal(afterRoutingReset.slots.fast_extract.configured, false);
      assert.equal(
        afterRoutingReset.providers.some((p) => p.kind === 'codex_cli'),
        false,
      );

      const fullResetRes = await fetch(`${apiOrigin}/api/models/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full_local_reset' }),
      });
      assert.equal(fullResetRes.status, 200);
      const afterFullReset = (await fullResetRes.json()) as ResetModelsResponse;
      assert.equal(afterFullReset.resetMode, 'full_local_reset');
      assert.equal(afterFullReset.providers.length, 0);
      assert.equal(afterFullReset.slots.fast_extract.configured, false);
      assert.equal(afterFullReset.activeCliHarnessId, null);
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await mockSrv.close();
      await dbCtx.close();
    }
  });

  it('W2-04 & W2-07: serves GET /api/health in <150ms despite 2.5s slow localDeploy probe, exposes probeDiagnostics, activeConversationEngine, embeddingStatus, plannedRoute & honest hybrid_vlm provenance', async () => {
    const tmpDataDir = await fs.mkdtemp(path.join(suiteTmp, 'app-w2-04-'));
    let localFetchCalls = 0;
    const slowLocalFetch: typeof fetch = async (input) => {
      localFetchCalls += 1;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      await new Promise((r) => setTimeout(r, 2_200));
      if (url.endsWith('/models')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'slow-local-model' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    const appInstance = await createApp({
      inMemory: true,
      dataDir: tmpDataDir,
      mode: 'api_only',
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      env: {
        HOME: unauthHome,
        PATH: '',
        FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
        FIELDNOTES_PARSER_ACCELERATOR: 'auto',
      },
    });
    const srv = http.createServer(appInstance.app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    // Also test slow localFetch directly via ModelRouter + /models router
    const slowDb = await createDatabase({ inMemory: true });
    const slowRouter = createModelRouter({
      db: slowDb.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      localFetchFn: slowLocalFetch,
      getParserStatus: async () => {
        throw new Error('Simulated parser daemon socket crash');
      },
    });
    const slowApp = express();
    slowApp.use(express.json());
    slowApp.use('/api', createModelsRouter({ modelRouter: slowRouter }));
    slowApp.use(
      '/api',
      createParsersRouter({
        getStatus: async () => {
          throw new Error('Simulated parser daemon socket crash');
        },
      }),
    );
    const slowSrv = http.createServer(slowApp);
    await new Promise<void>((resolve) => slowSrv.listen(0, '127.0.0.1', resolve));
    const slowOrigin = `http://127.0.0.1:${(slowSrv.address() as AddressInfo).port}`;

    try {
      // 1. Save a fast provider and verify /api/health responds in <150ms even when slowLocalFetch delays 2.2s
      const healthStart = Date.now();
      const healthRes = await fetch(`${origin}/api/health`);
      const healthMs = Date.now() - healthStart;
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as HealthResponse;
      assert.equal(healthJson.ok, true);
      assert.ok(healthMs < 200, `GET /api/health took ${healthMs}ms (must be <200ms)`);

      const summaryStart = Date.now();
      const fastSummary = await slowRouter.getFastHealthConfiguredSummary();
      const summaryMs = Date.now() - summaryStart;
      assert.equal(fastSummary.modelConfigured, false);
      assert.equal(localFetchCalls, 0, 'getFastHealthConfiguredSummary must make 0 HTTP calls');
      assert.ok(summaryMs < 50, `getFastHealthConfiguredSummary took ${summaryMs}ms`);

      // 2. First status call probes + exposes parserProbeError & localDeploy timeout error (B15)
      const st1Res = await fetch(`${slowOrigin}/api/models/status`);
      assert.equal(st1Res.status, 200);
      const st1 = (await st1Res.json()) as ModelOnboardingStatus;
      assert.equal(st1.probeDiagnostics?.parserProbeError, 'Simulated parser daemon socket crash');
      assert.equal(st1.localDeploy?.probeState, 'timeout');
      assert.ok(st1.localDeploy?.error);
      assert.equal(st1.activeConversationEngine?.configured, false);
      assert.equal(st1.embeddingStatus?.mode, 'builtin_keyword_hash');
      assert.ok(st1.embeddingStatus?.fallbackReason);
      assert.deepEqual(ModelOnboardingStatusSchema.parse(st1), st1);

      // 3. Cached second call avoids waiting 2.2s for localFetch!
      const callsBeforeCached = localFetchCalls;
      const cachedStart = Date.now();
      const st2Res = await fetch(`${slowOrigin}/api/models/status`);
      const cachedMs = Date.now() - cachedStart;
      assert.equal(st2Res.status, 200);
      const st2 = (await st2Res.json()) as ModelOnboardingStatus;
      assert.equal(st2.probeDiagnostics?.stale, false);
      assert.equal(localFetchCalls, callsBeforeCached, 'Cached read must skip live probe');
      assert.ok(cachedMs < 150, `Cached status took ${cachedMs}ms`);

      // 4. GET /api/parsers/status surfaces parserProbeError gracefully instead of 500
      const parserErrRes = await fetch(`${slowOrigin}/api/parsers/status`);
      assert.equal(parserErrRes.status, 200);
      const parserErrBody = (await parserErrRes.json()) as ParserServiceStatus;
      assert.equal(parserErrBody.probeError, 'Simulated parser daemon socket crash');
      assert.equal(parserErrBody.plannedRoute?.isGuaranteedOffline, true);

      // 5. Unified parser status plannedRoute honesty
      const offlineStatus = await getUnifiedParserServiceStatus(
        {
          FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
          FIELDNOTES_PARSER_ACCELERATOR: 'auto',
          HOME: unauthHome,
          PATH: '',
        },
        { multimodalConfigured: false },
      );
      assert.deepEqual(offlineStatus.availableAccelerators, ['builtin']);
      assert.equal(offlineStatus.plannedRoute?.isGuaranteedOffline, true);
      assert.equal(offlineStatus.plannedRoute?.mayUseRemoteModel, false);

      const hybridPlannedStatus = await getUnifiedParserServiceStatus(
        {
          FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
          FIELDNOTES_PARSER_ACCELERATOR: 'auto',
          HOME: unauthHome,
          PATH: '',
        },
        { multimodalConfigured: true, multimodalProviderLabel: 'Gemini API', multimodalIsRemote: true },
      );
      assert.equal(hybridPlannedStatus.plannedRoute?.isGuaranteedOffline, false);
      assert.equal(hybridPlannedStatus.plannedRoute?.mayUseRemoteModel, true);

      // 6. B29: hybrid_vlm failure falls back to builtin_local with fallbackOccurred=true & actualParserSource='builtin_local',
      //    and NEVER pairs parserMode='hybrid_vlm' with accelerator='builtin'!
      const samplePdf = buildMinimalPdf([
        '1. Methodology',
        'Sufficient prose lines so the local XY-cut extractor produces multiple heuristic paragraph blocks cleanly.',
        'Second observation line measuring streetlamp luminance across East Alley.',
        'Third observation line recording pedestrian count after 21:00.',
      ]);
      const parser = new PPStructureV3DocumentParser({
        env: {
          FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
          FIELDNOTES_PARSER_ACCELERATOR: 'auto',
          HOME: unauthHome,
          PATH: '',
        },
      });
      const vlmFailRes = await parser.parse(
        {
          projectId: 'p1',
          sourceId: 's1',
          title: 'Test PDF',
          filename: 'test.pdf',
          mimeType: 'application/pdf',
          modality: 'document',
          buffer: samplePdf,
        },
        {
          modelRouter: {
            isSlotConfigured: async (s) => s === 'multimodal_ingest',
            generateStructured: async () => {
              throw new Error('Simulated VLM rate limit');
            },
            embedTexts: async () => ({ vectors: [], modelId: 'm', embeddingSpaceId: 's' }),
            getOnboardingStatus: () => slowRouter.getOnboardingStatus(),
          },
        },
      );
      assert.equal(vlmFailRes.parserMode, 'builtin_local');
      assert.equal(vlmFailRes.actualParserSource, 'builtin_local');
      assert.equal(vlmFailRes.accelerator, 'builtin');
      assert.equal(vlmFailRes.fallbackUsed, true);
      assert.equal(vlmFailRes.fallbackOccurred, true);
      assert.match(vlmFailRes.fallbackReason ?? '', /Simulated VLM rate limit/);
      assert.ok(
        vlmFailRes.anchors.every(
          (a) =>
            a.structuredPayloadJson?.actualParserSource === 'builtin_local' &&
            a.structuredPayloadJson?.fallbackOccurred === true &&
            a.structuredPayloadJson?.accelerator === 'builtin',
        ),
      );

      // 7. B17 + W2-07: activeConversationEngine (`deep_reasoning` -> `fast_extract`), `embeddingStatus` ('external'),
      //    and `extraConfig: { timeoutSec: undefined }` preserves saved Local Deploy timeoutSec
      const fastMock = await startMockOpenAiEndpoint({ models: ['chat-fast', 'embed-ext'] });
      try {
        const fastRouter = createModelRouter({
          db: slowDb.db,
          masterKey: 'wave2-test-master-key-32-bytes-ok',
          env: { HOME: unauthHome, PATH: '' },
          enableEnvFallback: false,
          enableCliAutoDetect: false,
        });
        await fastRouter.upsertProviderProfile({
          id: 'prov-pi-b17',
          kind: 'pi_cli',
          label: 'Local Deploy B17',
          baseUrl: fastMock.baseUrl,
          defaultModel: 'chat-fast',
          timeoutSec: 180,
          bindSlots: { fast_extract: 'chat-fast' },
        });
        // Re-save with `extraConfig: { timeoutSec: undefined }` — MUST NOT wipe 180s!
        const afterUndefinedSave = await fastRouter.upsertProviderProfile({
          id: 'prov-pi-b17',
          kind: 'pi_cli',
          label: 'Local Deploy B17 Updated',
          extraConfig: { timeoutSec: undefined },
        });
        const b17Prov = afterUndefinedSave.providers.find((p) => p.id === 'prov-pi-b17');
        assert.equal(b17Prov?.timeoutSec, 180);
        // Active conversation engine falls back to fast_extract when deep_reasoning is unbound
        assert.equal(afterUndefinedSave.activeConversationEngine?.configured, true);
        assert.equal(afterUndefinedSave.activeConversationEngine?.sourceSlot, 'fast_extract');
        assert.equal(afterUndefinedSave.activeConversationEngine?.modelId, 'chat-fast');

        // Bind deep_reasoning and external embedding -> deep_reasoning wins & embeddingStatus === 'external'
        await fastRouter.upsertProviderProfile({
          id: 'prov-oai-ext',
          kind: 'openai_compatible',
          label: 'External OpenAI',
          baseUrl: fastMock.baseUrl,
          defaultModel: 'chat-fast',
          bindSlots: {
            deep_reasoning: 'chat-fast',
            embedding: 'embed-ext',
          },
        });
        const testRes = await fastRouter.testProviderConnection({
          providerId: 'prov-oai-ext',
          kind: 'openai_compatible',
          modelId: 'chat-fast',
        });
        assert.equal(testRes.ok, true);
        assert.equal(testRes.inferenceVerified, true);

        const fullStatus = await fastRouter.getOnboardingStatus();
        assert.equal(fullStatus.activeConversationEngine?.sourceSlot, 'deep_reasoning');
        assert.equal(fullStatus.activeConversationEngine?.providerId, 'prov-oai-ext');
        assert.equal(fullStatus.activeConversationEngine?.lastTestOk, true);
        assert.ok(fullStatus.activeConversationEngine?.lastVerifiedAt);
        assert.equal(fullStatus.embeddingStatus?.mode, 'external');
        assert.equal(fullStatus.embeddingStatus?.modelId, 'embed-ext');
        assert.equal(fullStatus.embeddingStatus?.fallbackReason, null);
      } finally {
        await fastMock.close();
      }
    } finally {
      slowSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => slowSrv.close(() => resolve()));
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await slowDb.close();
      await appInstance.close();
      await fs.rm(tmpDataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('F01 & F02: enforces conditional async test writeback, monotonic config/credential versions, canAttachStoredCredentials, resolveEffectiveAuthMode, and auth-header stripping', async () => {
    assert.equal(isAuthHeaderName('Authorization'), true);
    assert.equal(isAuthHeaderName('X-Api-Key'), true);
    assert.equal(isAuthHeaderName('X-Goog-Api-Key'), true);
    assert.equal(isAuthHeaderName('X-Custom-Auth-Token'), true);
    assert.equal(isAuthHeaderName('X-Fieldnotes-Client'), false);
    assert.equal(isAuthHeaderName('Content-Type'), false);

    assert.equal(hasAuthHeaders({ 'X-Fieldnotes-Client': '1' }), false);
    assert.equal(hasAuthHeaders({ 'X-Api-Key': 'sec', 'X-Fieldnotes-Client': '1' }), true);
    assert.deepEqual(
      stripAuthHeaders({ Authorization: 'Bearer a', 'X-Api-Key': 'sec', 'X-Fieldnotes-Client': '1' }),
      { 'X-Fieldnotes-Client': '1' },
    );

    assert.equal(resolveEffectiveAuthMode({ authMode: 'anonymous', apiKey: 'sk-1' }), 'anonymous');
    assert.equal(resolveEffectiveAuthMode({ apiKey: 'sk-1' }), 'replace');
    assert.equal(resolveEffectiveAuthMode({ extraConfig: { headers: { 'X-Api-Key': 'x' } } }), 'replace');
    assert.equal(resolveEffectiveAuthMode({ apiKey: null }), 'anonymous');
    assert.equal(resolveEffectiveAuthMode({ apiKey: '' }), 'anonymous');
    assert.equal(
      resolveEffectiveAuthMode({
        apiKey: '',
        hasExplicitProfileId: true,
        canReuseStoredCredentials: true,
      }),
      'saved',
    );
    assert.equal(resolveEffectiveAuthMode({}), 'saved');

    assert.equal(
      canAttachStoredCredentials(
        {
          kind: 'openai_compatible',
          baseUrl: 'https://a.example/v1',
          apiKeyEncrypted: 'enc',
          extraConfigJson: { credentialOrigin: 'https://a.example', credentialKind: 'openai_compatible' },
        },
        'openai_compatible',
        'https://a.example/v2',
        'saved',
      ),
      true,
    );
    assert.equal(
      canAttachStoredCredentials(
        {
          kind: 'openai_compatible',
          baseUrl: 'https://a.example/v1',
          apiKeyEncrypted: 'enc',
          extraConfigJson: { credentialOrigin: 'https://a.example', credentialKind: 'openai_compatible' },
        },
        'openai_compatible',
        'https://b.example/v1',
        'saved',
      ),
      false,
    );
    assert.equal(
      canAttachStoredCredentials(
        {
          kind: 'gemini_api',
          baseUrl: null,
          apiKeyEncrypted: 'enc',
          extraConfigJson: { credentialOrigin: null, credentialKind: 'gemini_api' },
        },
        'gemini_api',
        'https://evil-proxy.example/v1',
        'saved',
      ),
      false,
    );

    const slowOriginA = await startMockOpenAiEndpoint({
      models: ['model-a'],
      requireBearer: 'sk-origin-a-race-1111',
      delayMs: 320,
    });
    const serverB = await startMockOpenAiEndpoint({
      models: ['model-b'],
      requireBearer: null,
    });
    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });

    try {
      await router.upsertProviderProfile({
        id: 'prov-f01-race',
        kind: 'openai_compatible',
        label: 'Race Provider',
        baseUrl: slowOriginA.baseUrl,
        apiKey: 'sk-origin-a-race-1111',
        defaultModel: 'model-a',
        extraConfig: {
          headers: { 'X-Api-Key': 'hdr-secret-a', 'X-Fieldnotes-Client': 'fn-v1' },
        },
      });

      // Verify auth header isolation across origin_mismatch, anonymous, and replace
      const hdrMismatch = await router.testProviderConnection({
        providerId: 'prov-f01-race',
        baseUrl: serverB.baseUrl,
        authMode: 'saved',
        modelId: 'model-b',
      });
      assert.equal(hdrMismatch.ok, false);
      assert.equal(hdrMismatch.errorKind, 'origin_mismatch');
      assert.equal(serverB.requests.length, 0);

      const hdrAnon = await router.testProviderConnection({
        providerId: 'prov-f01-race',
        baseUrl: serverB.baseUrl,
        authMode: 'anonymous',
        modelId: 'model-b',
      });
      assert.equal(hdrAnon.ok, true);
      assert.ok(serverB.requests.length > 0);
      for (const r of serverB.requests) {
        assert.equal(r.authHeader, null);
        assert.equal(r.headers['x-api-key'], undefined);
        assert.equal(r.headers['x-fieldnotes-client'], undefined);
      }

      serverB.requests.length = 0;
      const hdrAnonInline = await router.testProviderConnection({
        providerId: 'prov-f01-race',
        baseUrl: serverB.baseUrl,
        authMode: 'anonymous',
        modelId: 'model-b',
        extraConfig: {
          headers: { 'X-Authorization': 'drop-me', 'X-Fieldnotes-Client': 'fn-v2' },
        },
      });
      assert.equal(hdrAnonInline.ok, true);
      assert.ok(serverB.requests.length > 0);
      for (const r of serverB.requests) {
        assert.equal(r.authHeader, null);
        assert.equal(r.headers['x-authorization'], undefined);
        assert.equal(r.headers['x-fieldnotes-client'], 'fn-v2');
      }

      // Async test race: start slow test on origin A (v1), mutate provider mid-flight to origin B (v2),
      // and verify slow v1 result does NOT overwrite newer v2 saved settings or mark v2 verified!
      const inFlightTest = router.testProviderConnection({
        providerId: 'prov-f01-race',
        modelId: 'model-a',
      });
      await new Promise((r) => setTimeout(r, 80));
      const updated = await router.upsertProviderProfile({
        id: 'prov-f01-race',
        kind: 'openai_compatible',
        label: 'Race Provider Moved',
        baseUrl: serverB.baseUrl,
      });
      const afterWait = await inFlightTest;
      assert.equal(afterWait.ok, true);

      const currentStatus = await router.getOnboardingStatus();
      const prof = currentStatus.providers.find((p) => p.id === 'prov-f01-race');
      assert.ok(prof);
      assert.equal(prof.baseUrl, serverB.baseUrl);
      assert.equal(prof.hasApiKey, false);
      assert.equal(prof.lastTestOk, null, 'Stale v1 probe must NOT overwrite v2 lastTestOk');
      assert.ok((prof.configVersion ?? 0) > 1);
      assert.ok((prof.credentialVersion ?? 0) > 1);
      assert.equal(updated.providers[0]?.id, 'prov-f01-race');
      assert.deepEqual(ModelOnboardingStatusSchema.parse(currentStatus), currentStatus);
    } finally {
      await slowOriginA.close();
      await serverB.close();
      await dbCtx.close();
    }
  });

  it('F03, F04, F05 & F06: enforces HTTP verification gate, Vertex ADC guard, model_mismatch rejection, honest lastVerifiedAt, and /models/test kind/providerId validation', async () => {
    const authSrv = await startMockOpenAiEndpoint({
      models: ['gpt-4o', 'embed-v1'],
      requireBearer: 'sk-valid-key-9999',
    });
    const mismatchChatSrv = await startMockOpenAiEndpoint({
      models: ['pinned-chat-model'],
      omitModelsEndpoint: true,
      responseModelOverride: 'silent-downgrade-mini',
    });
    const mismatchEmbedSrv = await startMockOpenAiEndpoint({
      models: ['pinned-embed-model'],
      omitModelsEndpoint: true,
      embedModelOverride: 'wrong-embed-model',
    });
    const snapshotAliasSrv = await startMockOpenAiEndpoint({
      models: ['gpt-4o'],
      omitModelsEndpoint: true,
      responseModelOverride: 'gpt-4o-2024-08-06',
    });

    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        if (err instanceof HttpRequestError) {
          res.status(err.statusCode).json({
            ok: false,
            errorCode: err.code,
            message: err.message,
          });
          return;
        }
        res.status(500).json({ ok: false, errorCode: 'INTERNAL_ERROR' });
      },
    );
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      // 1. Seed a working verified provider first
      const goodRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-good',
          kind: 'openai_compatible',
          label: 'Good Provider',
          baseUrl: authSrv.baseUrl,
          apiKey: 'sk-valid-key-9999',
          defaultModel: 'gpt-4o',
          bindSlots: { fast_extract: 'gpt-4o', deep_reasoning: 'gpt-4o' },
        }),
      });
      assert.equal(goodRes.status, 200);
      const goodStatus = (await goodRes.json()) as ModelOnboardingStatus;
      assert.equal(goodStatus.activeConversationEngine?.lastTestOk, true);
      assert.ok(goodStatus.activeConversationEngine?.lastVerifiedAt);
      assert.deepEqual(ModelOnboardingStatusSchema.parse(goodStatus), goodStatus);

      // 2. HTTP POST /api/models/providers with bad 401 key + bindSlots -> 400 PROVIDER_VERIFICATION_FAILED, leaves prov-good intact
      const badUpsertRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-bad-401',
          kind: 'openai_compatible',
          label: 'Bad Key Provider',
          baseUrl: authSrv.baseUrl,
          apiKey: 'sk-wrong-key-401',
          defaultModel: 'gpt-4o',
          bindSlots: { fast_extract: 'gpt-4o' },
        }),
      });
      assert.equal(badUpsertRes.status, 400);
      const badUpsertErr = (await badUpsertRes.json()) as { errorCode?: string };
      assert.equal(badUpsertErr.errorCode, 'PROVIDER_VERIFICATION_FAILED');

      const afterBadStatus = await router.getOnboardingStatus();
      assert.equal(afterBadStatus.providers.some((p) => p.id === 'prov-bad-401'), false);
      assert.equal(afterBadStatus.slots.fast_extract.providerId, 'prov-good');

      // 3. HTTP POST /api/models/bindings with bogus unverified model -> 400 PROVIDER_VERIFICATION_FAILED
      const badBindRes = await fetch(`${apiOrigin}/api/models/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bindings: [{ slot: 'fast_extract', providerId: 'prov-good', modelId: 'nonexistent-model' }],
        }),
      });
      assert.equal(badBindRes.status, 400);
      const badBindErr = (await badBindRes.json()) as { errorCode?: string };
      assert.equal(badBindErr.errorCode, 'PROVIDER_VERIFICATION_FAILED');
      assert.equal((await router.getOnboardingStatus()).slots.fast_extract.modelId, 'gpt-4o');

      // 4. Failed /models/test blocks even programmatic router.upsertProviderProfile with same failed config
      const failTestRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'openai_compatible',
          baseUrl: authSrv.baseUrl,
          apiKey: 'sk-failed-ledger-key',
          modelId: 'gpt-4o',
        }),
      });
      assert.equal(failTestRes.status, 200);
      const failTestBody = (await failTestRes.json()) as TestProviderResponse;
      assert.equal(failTestBody.ok, false);
      await assert.rejects(
        () =>
          router.upsertProviderProfile({
            kind: 'openai_compatible',
            label: 'Should Fail From Ledger',
            baseUrl: authSrv.baseUrl,
            apiKey: 'sk-failed-ledger-key',
            bindSlots: { fast_extract: 'gpt-4o' },
          }),
        /PROVIDER_VERIFICATION_FAILED|Authentication failed|Invalid Bearer/i,
      );

      // 5. F03 Vertex ADC guard without credentialsJson or env ADC -> 400 VERTEX_ADC_NOT_CONFIGURED, never configured: true
      const vertexFailRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-vertex-no-adc',
          kind: 'vertex_adc',
          label: 'Vertex No ADC',
          extraConfig: { project: 'proj-x', location: 'us-central1' },
          bindSlots: { fast_extract: 'gemini-3.1-flash-lite' },
        }),
      });
      assert.equal(vertexFailRes.status, 400);
      assert.equal(((await vertexFailRes.json()) as { errorCode?: string }).errorCode, 'VERTEX_ADC_NOT_CONFIGURED');

      const vertexDraftRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-vertex-draft',
          kind: 'vertex_adc',
          label: 'Vertex Draft',
          saveAsDraft: true,
          extraConfig: { project: 'proj-x', location: 'us-central1' },
        }),
      });
      assert.equal(vertexDraftRes.status, 200);
      const fastHealth = await router.getFastHealthConfiguredSummary();
      assert.equal(fastHealth.modelConfigured, true); // still only prov-good!

      // 6. F04 model_mismatch rejection on chat & embeddings + F06 never fabricate catalogModels/detectedModels
      const mismatchChatRes = await router.testProviderConnection({
        kind: 'openai_compatible',
        baseUrl: mismatchChatSrv.baseUrl,
        modelId: 'pinned-chat-model',
        exactModelRequired: true,
      });
      assert.equal(mismatchChatRes.ok, false);
      assert.equal(mismatchChatRes.errorKind, 'model_mismatch');
      assert.equal(mismatchChatRes.modelMismatch, true);
      assert.equal(mismatchChatRes.inferenceVerified, false);
      assert.deepEqual(mismatchChatRes.catalogModels, []);
      assert.equal(mismatchChatRes.detectedModels, undefined);

      const mismatchEmbedRes = await router.testProviderConnection({
        kind: 'openai_compatible',
        baseUrl: mismatchEmbedSrv.baseUrl,
        modelId: 'pinned-embed-model',
        slot: 'embedding',
        exactModelRequired: true,
      });
      assert.equal(mismatchEmbedRes.ok, false);
      assert.equal(mismatchEmbedRes.errorKind, 'model_mismatch');
      assert.equal(mismatchEmbedRes.modelMismatch, true);
      assert.equal(mismatchEmbedRes.embeddingVerified, false);

      // Dated OpenAI snapshot alias (gpt-4o -> gpt-4o-2024-08-06) passes cleanly
      const snapRes = await router.testProviderConnection({
        kind: 'openai_compatible',
        baseUrl: snapshotAliasSrv.baseUrl,
        modelId: 'gpt-4o',
        exactModelRequired: true,
      });
      assert.equal(snapRes.ok, true);
      assert.equal(snapRes.effectiveModel, 'gpt-4o-2024-08-06');

      // 7. F06 /api/models/test omitted kind with providerId, unknown providerId -> 400, mismatched kind -> 400
      const omittedKindRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'prov-good', modelId: 'gpt-4o' }),
      });
      assert.equal(omittedKindRes.status, 200);
      assert.equal(((await omittedKindRes.json()) as TestProviderResponse).ok, true);

      const unknownPidRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'prov-does-not-exist' }),
      });
      assert.equal(unknownPidRes.status, 400);

      const mismatchedKindRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: 'prov-good', kind: 'gemini_api' }),
      });
      assert.equal(mismatchedKindRes.status, 400);

      // 8. F05 honest activeConversationEngine.lastVerifiedAt when failed or edited
      await router.testProviderConnection({
        providerId: 'prov-good',
        modelId: 'nonexistent-model',
        exactModelRequired: true,
      });
      const failedEngineStatus = await router.getOnboardingStatus();
      assert.equal(failedEngineStatus.activeConversationEngine?.lastTestOk, false);
      assert.equal(failedEngineStatus.activeConversationEngine?.lastVerifiedAt, null);
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await authSrv.close();
      await mismatchChatSrv.close();
      await mismatchEmbedSrv.close();
      await snapshotAliasSrv.close();
      await dbCtx.close();
    }
  });

  it('F07, F08 & F12: enforces atomic delete (404 on missing/concurrent double-delete), atomic unverifiedDraft save/promote/discard, and strict 400 input validation', async () => {
    const srvA = await startMockOpenAiEndpoint({
      models: ['model-live'],
      requireBearer: 'sk-live-secret-1234',
    });
    const srvB = await startMockOpenAiEndpoint({
      models: ['model-live', 'model-draft'],
      requireBearer: 'sk-draft-secret-5678',
    });

    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        if (err instanceof HttpRequestError) {
          res.status(err.statusCode).json({
            ok: false,
            errorCode: err.code,
            message: err.message,
          });
          return;
        }
        res.status(500).json({ ok: false, errorCode: 'INTERNAL_ERROR' });
      },
    );
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      // 1. Create active, verified, bound live provider on srvA
      const initRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-draft-host',
          kind: 'openai_compatible',
          label: 'Live Active',
          baseUrl: srvA.baseUrl,
          apiKey: 'sk-live-secret-1234',
          defaultModel: 'model-live',
          bindSlots: { fast_extract: 'model-live', deep_reasoning: 'model-live' },
        }),
      });
      assert.equal(initRes.status, 200);

      // 2. Save unverified draft on ALREADY active/verified/bound provider -> live config & bindings stay untouched!
      const saveDraftRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-draft-host',
          kind: 'openai_compatible',
          label: 'Draft Next',
          baseUrl: srvB.baseUrl,
          apiKey: 'sk-wrong-draft-key',
          defaultModel: 'model-draft',
          saveAsDraft: true,
        }),
      });
      assert.equal(saveDraftRes.status, 200);
      const draftRawText = await saveDraftRes.text();
      assert.equal(draftRawText.includes('sk-wrong-draft-key'), false);
      const draftStatus = JSON.parse(draftRawText) as ModelOnboardingStatus;
      assert.deepEqual(ModelOnboardingStatusSchema.parse(draftStatus), draftStatus);
      const pDraft = draftStatus.providers.find((p) => p.id === 'prov-draft-host');
      assert.ok(pDraft);
      assert.equal(pDraft.enabled, true);
      assert.equal(pDraft.baseUrl, srvA.baseUrl);
      assert.equal(pDraft.lastTestOk, true);
      assert.equal(pDraft.hasUnverifiedDraft, true);
      assert.equal(pDraft.unverifiedDraft?.baseUrl, srvB.baseUrl);
      assert.equal(pDraft.unverifiedDraft?.hasApiKey, true);
      assert.equal(draftStatus.slots.fast_extract.configured, true);

      // 3. Promoting failing draft returns 400 and preserves both live profile AND draft
      const badPromoteRes = await fetch(
        `${apiOrigin}/api/models/providers/prov-draft-host/draft/promote`,
        { method: 'POST' },
      );
      assert.equal(badPromoteRes.status, 400);
      const afterBadPromote = await router.getOnboardingStatus();
      assert.equal(afterBadPromote.providers[0]?.baseUrl, srvA.baseUrl);
      assert.equal(afterBadPromote.providers[0]?.hasUnverifiedDraft, true);

      // 4. Discard draft via DELETE /draft -> clears draft cleanly
      const discardRes = await fetch(
        `${apiOrigin}/api/models/providers/prov-draft-host/draft`,
        { method: 'DELETE' },
      );
      assert.equal(discardRes.status, 200);
      const afterDiscard = (await discardRes.json()) as ModelOnboardingStatus;
      assert.equal(afterDiscard.providers[0]?.hasUnverifiedDraft, false);
      assert.equal(afterDiscard.providers[0]?.unverifiedDraft, null);

      // 5. Save valid draft & promote -> updates live profile and clears unverifiedDraft
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-draft-host',
          kind: 'openai_compatible',
          label: 'Draft Valid',
          baseUrl: srvB.baseUrl,
          apiKey: 'sk-draft-secret-5678',
          defaultModel: 'model-draft',
          saveAsDraft: true,
        }),
      });
      const promoteOkRes = await fetch(
        `${apiOrigin}/api/models/providers/prov-draft-host/draft/promote`,
        { method: 'POST' },
      );
      assert.equal(promoteOkRes.status, 200);
      const afterPromote = (await promoteOkRes.json()) as ModelOnboardingStatus;
      assert.deepEqual(ModelOnboardingStatusSchema.parse(afterPromote), afterPromote);
      const promotedProv = afterPromote.providers.find((p) => p.id === 'prov-draft-host');
      assert.equal(promotedProv?.baseUrl, srvB.baseUrl);
      assert.equal(promotedProv?.label, 'Draft Valid');
      assert.equal(promotedProv?.hasUnverifiedDraft, false);
      assert.equal(promotedProv?.lastTestOk, true);

      // 6. F07: Concurrent double DELETE on provider -> one 200 with affectedSlots, one 404 PROVIDER_NOT_FOUND
      const [del1, del2] = await Promise.all([
        fetch(`${apiOrigin}/api/models/providers/prov-draft-host`, { method: 'DELETE' }),
        fetch(`${apiOrigin}/api/models/providers/prov-draft-host`, { method: 'DELETE' }),
      ]);
      const statuses = [del1.status, del2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 404]);
      const winBody = (del1.status === 200 ? await del1.json() : await del2.json()) as DeleteProviderResponse;
      assert.deepEqual(winBody.affectedSlots.sort(), ['deep_reasoning', 'fast_extract']);

      // 7. F12: Strict 400 validation across invalid field types
      const invalidPayloads: Array<{ path: string; body: unknown }> = [
        { path: '/api/models/providers', body: { kind: 'openai_compatible', label: 'X', id: 123 } },
        { path: '/api/models/providers', body: { kind: 'openai_compatible', label: 'X', baseUrl: { bad: 1 } } },
        { path: '/api/models/providers', body: { kind: 'openai_compatible', label: 'X', enabled: 'yes' } },
        { path: '/api/models/providers', body: { kind: 'openai_compatible', label: 'X', authMode: 'bogus' } },
        { path: '/api/models/providers', body: { kind: 'openai_compatible', label: 'X', timeoutSec: 999 } },
        { path: '/api/models/providers', body: { kind: 'openai_compatible', label: 'X', bindSlots: { unknown_slot: 'm' } } },
        { path: '/api/models/bindings', body: { bindings: [{ slot: 'bad_slot', mode: 'auto' }] } },
        { path: '/api/models/test', body: {} },
        { path: '/api/models/test', body: { kind: 'openai_compatible', slot: 'bad_slot' } },
      ];
      for (const tc of invalidPayloads) {
        const res = await fetch(`${apiOrigin}${tc.path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(tc.body),
        });
        assert.equal(res.status, 400, `Expected 400 for ${tc.path} payload ${JSON.stringify(tc.body)}`);
      }
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await srvA.close();
      await srvB.close();
      await dbCtx.close();
    }
  });

  it('F11: keeps activeProjectIdCache and /api/health consistent under concurrent createBlankProject, activateProject, and deleteProject', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const blobTmp = await fs.mkdtemp(path.join(suiteTmp, 'f11-blobs-'));
    const blobStorage = new LocalFsBlobStorage(blobTmp);
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createProjectsRouter({ dbCtx, blobStorage, modelRouter: router }));
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      const p1 = await createBlankProject(dbCtx.db, { title: 'Proj One' });
      const p2 = await createBlankProject(dbCtx.db, { title: 'Proj Two' });

      // Concurrently race activation, blank creation, deletion, and /api/health reads
      const [actRes, createRes, delRes, health1, health2] = await Promise.all([
        activateProject(dbCtx.db, p1.project.id),
        createBlankProject(dbCtx.db, { title: 'Proj Three' }),
        deleteProject(dbCtx.db, blobStorage, p2.project.id),
        fetch(`${apiOrigin}/api/health`),
        fetch(`${apiOrigin}/api/health`),
      ]);
      assert.ok(actRes.activeProjectId);
      assert.ok(createRes.project.id);
      assert.equal(delRes.ok, true);
      assert.equal(health1.status, 200);
      assert.equal(health2.status, 200);

      // Cached active project ID MUST match actual DB active row and NEVER be deleted p2
      const [dbActive] = await dbCtx.db
        .select({ id: dbSchema.projects.id })
        .from(dbSchema.projects)
        .where(
          (await import('drizzle-orm')).eq(dbSchema.projects.isActive, true),
        );
      const cachedActive = await getActiveProjectId(dbCtx.db);
      assert.notEqual(cachedActive, p2.project.id);
      assert.equal(cachedActive, dbActive?.id ?? null);

      const finalHealth = (await (await fetch(`${apiOrigin}/api/health`)).json()) as HealthResponse;
      assert.equal(finalHealth.activeProjectId, cachedActive);
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await dbCtx.close();
      await fs.rm(blobTmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('F05: persists disabled slot mode across PGlite reopen, rolls back cleanly on tx throw, resists delayed disable over explicit, and rejects embedTexts when disabled', async () => {
    const pgDir = path.join(suiteTmp, 'f05-disk-pg');
    const secPath = path.join(suiteTmp, 'f05-secret.key');
    await fs.mkdir(pgDir, { recursive: true });

    const srv = http.createServer(async (req, res) => {
      let bodyStr = '';
      for await (const chunk of req) bodyStr += String(chunk);
      if (req.url?.endsWith('/models') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'gpt-f05' }, { id: 'text-embedding-f05' }],
          }),
        );
        return;
      }
      if (req.url?.endsWith('/chat/completions') && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'gpt-f05',
            choices: [{ message: { content: 'OK' } }],
          }),
        );
        return;
      }
      if (req.url?.endsWith('/embeddings') && req.method === 'POST') {
        const parsed = bodyStr ? (JSON.parse(bodyStr) as { input?: string[] }) : {};
        const count = Array.isArray(parsed.input) ? parsed.input.length : 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'text-embedding-f05',
            data: Array.from({ length: count }, (_, index) => ({
              index,
              embedding: [0.25, 0.5, 0.75, 1.0],
            })),
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;

    let db1: Awaited<ReturnType<typeof createDatabase>> | null = null;
    let db2: Awaited<ReturnType<typeof createDatabase>> | null = null;
    try {
      db1 = await createDatabase({ dataDir: pgDir });
      const router1 = createModelRouter({
        db: db1.db,
        secretKeyPath: secPath,
        env: { HOME: unauthHome, PATH: '' },
        enableEnvFallback: false,
        enableCliAutoDetect: false,
        enableLocalEmbeddingFallback: true,
      });

      await router1.upsertProviderProfile({
        id: 'prov-f05',
        kind: 'openai_compatible',
        label: 'F05 OpenAI',
        baseUrl,
        defaultModel: 'gpt-f05',
        authMode: 'anonymous',
        enabled: true,
        bindSlots: {
          fast_extract: 'gpt-f05',
          embedding: 'text-embedding-f05',
        },
      });

      await router1.updateSlotBindings({
        bindings: [
          { slot: 'fast_extract', mode: 'disabled' },
          { slot: 'embedding', mode: 'disabled' },
        ],
      });

      await assert.rejects(
        () => router1.embedTexts(['must reject when disabled']),
        ModelNotConfiguredError,
      );

      await db1.close();
      db1 = null;

      db2 = await createDatabase({ dataDir: pgDir });
      const router2 = createModelRouter({
        db: db2.db,
        secretKeyPath: secPath,
        env: { HOME: unauthHome, PATH: '' },
        enableEnvFallback: false,
        enableCliAutoDetect: false,
        enableLocalEmbeddingFallback: true,
      });

      const reopenedStatus = await router2.getOnboardingStatus();
      assert.equal(reopenedStatus.slots.fast_extract.bindingMode, 'disabled');
      assert.equal(reopenedStatus.slots.fast_extract.configured, false);
      assert.equal(reopenedStatus.slots.embedding.bindingMode, 'disabled');
      assert.equal(reopenedStatus.slots.embedding.configured, false);
      const reopenedFast = await router2.getFastHealthConfiguredSummary();
      assert.equal(reopenedFast.fastConfigured, false);

      await assert.rejects(
        () => router2.embedTexts(['must still reject after reopen']),
        ModelNotConfiguredError,
      );

      // Restore explicit binding on both slots
      await router2.updateSlotBindings({
        bindings: [
          { slot: 'fast_extract', providerId: 'prov-f05', modelId: 'gpt-f05', mode: 'explicit' },
          {
            slot: 'embedding',
            providerId: 'prov-f05',
            modelId: 'text-embedding-f05',
            mode: 'explicit',
          },
        ],
      });
      const workingVec = await router2.embedTexts(['working again']);
      assert.equal(workingVec.vectors.length, 1);

      // Rollback test: pre-commit throw MUST leave SQL + status + embedTexts intact
      const rawDb = db2.db as unknown as {
        transaction: <T>(cb: (tx: unknown) => Promise<T>) => Promise<T>;
      };
      const origTx = rawDb.transaction.bind(db2.db);
      rawDb.transaction = async <T>(cb: (tx: unknown) => Promise<T>): Promise<T> =>
        origTx(async (tx: unknown) => {
          await cb(tx);
          throw new Error('injected pre-commit rollback');
        });
      try {
        await assert.rejects(
          () =>
            router2.updateSlotBindings({
              bindings: [{ slot: 'embedding', mode: 'disabled' }],
            }),
          /injected pre-commit rollback/,
        );
      } finally {
        rawDb.transaction = origTx;
      }

      const postRollback = await router2.getOnboardingStatus();
      assert.equal(postRollback.slots.embedding.bindingMode, 'explicit');
      assert.equal(postRollback.slots.embedding.configured, true);
      const postRollbackVec = await router2.embedTexts(['still works after rollback']);
      assert.equal(postRollbackVec.vectors.length, 1);

      // Concurrency: delayed post-commit continuation of earlier disable MUST NOT clobber later explicit bind
      let disableCommittedResolve!: () => void;
      const disableCommitted = new Promise<void>((r) => {
        disableCommittedResolve = r;
      });
      let allowDisableFinishResolve!: () => void;
      const allowDisableFinish = new Promise<void>((r) => {
        allowDisableFinishResolve = r;
      });

      const origGetOnboarding = router2.getOnboardingStatus.bind(router2);
      let hookedFirst = false;
      (
        router2 as unknown as {
          getOnboardingStatus: typeof router2.getOnboardingStatus;
        }
      ).getOnboardingStatus = async (...args) => {
        if (!hookedFirst) {
          hookedFirst = true;
          disableCommittedResolve();
          await allowDisableFinish;
        }
        return origGetOnboarding(...args);
      };

      const delayedDisablePromise = router2.updateSlotBindings({
        bindings: [{ slot: 'embedding', mode: 'disabled' }],
      });
      await disableCommitted;

      await router2.updateSlotBindings({
        bindings: [
          {
            slot: 'embedding',
            providerId: 'prov-f05',
            modelId: 'text-embedding-f05',
            mode: 'explicit',
          },
        ],
      });
      allowDisableFinishResolve();
      await delayedDisablePromise;

      const finalStatus = await router2.getOnboardingStatus();
      assert.equal(finalStatus.slots.embedding.bindingMode, 'explicit');
      assert.equal(finalStatus.slots.embedding.providerId, 'prov-f05');
      assert.equal(finalStatus.slots.embedding.configured, true);
    } finally {
      await db1?.close().catch(() => undefined);
      await db2?.close().catch(() => undefined);
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('F06: out-of-order delayed post-commit callback from transaction A after transaction B never resurrects stale project A in /api/health', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const blobTmp = await fs.mkdtemp(path.join(suiteTmp, 'fn-f06-'));
    const blobStorage = new LocalFsBlobStorage(blobTmp);
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createProjectsRouter({ dbCtx, blobStorage, modelRouter: router }));
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      const projA = await createBlankProject(dbCtx.db, { title: 'F06 Alpha' });
      const projB = await createBlankProject(dbCtx.db, { title: 'F06 Beta' });

      // Transaction A commits first, Transaction B commits second, then A's delayed post-commit setter fires last
      await activateProject(dbCtx.db, projA.project.id);
      const delayedCallbackFromTxA = () => setCachedActiveProjectId(dbCtx.db, projA.project.id);
      await activateProject(dbCtx.db, projB.project.id);
      delayedCallbackFromTxA();

      assert.equal(await getActiveProjectId(dbCtx.db), projB.project.id);
      const healthRes = await fetch(`${apiOrigin}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as HealthResponse;
      assert.equal(healthBody.activeProjectId, projB.project.id);
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await dbCtx.close();
      await fs.rm(blobTmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('F07: discards stale in-flight probe/refresh writeback when key swaps to a 401 credential before probe finishes', async () => {
    const dbCtx = await createDatabase({ inMemory: true });

    let gateGoodProbe = false;
    let probeEnteredResolve: () => void = () => undefined;
    const probeEnteredPromise = new Promise<void>((r) => {
      probeEnteredResolve = r;
    });
    let releaseProbeResolve: () => void = () => undefined;
    const releaseProbePromise = new Promise<void>((r) => {
      releaseProbeResolve = r;
    });

    const srv = http.createServer(async (req, res) => {
      let bodyStr = '';
      for await (const chunk of req) bodyStr += String(chunk);
      const auth = req.headers.authorization;
      if (auth === 'Bearer tok-good-f07-valid') {
        if (req.url?.endsWith('/models') && req.method === 'GET') {
          if (gateGoodProbe) {
            probeEnteredResolve();
            await releaseProbePromise;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'kapitsa-good-v1' }] }));
          return;
        }
        if (req.url?.endsWith('/chat/completions') && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              model: 'kapitsa-good-v1',
              choices: [{ message: { content: 'OK' } }],
            }),
          );
          return;
        }
      }
      if (req.url?.endsWith('/health') || req.url?.endsWith('/models') || bodyStr.length >= 0) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Invalid key' } }));
        return;
      }
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;

    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });

    try {
      await router.upsertProviderProfile({
        id: 'prov-pi-f07',
        kind: 'pi_cli',
        label: 'Local F07',
        baseUrl,
        apiKey: 'tok-good-f07-valid',
        defaultModel: 'kapitsa-good-v1',
        enabled: true,
      });

      const warmStatus = await router.getOnboardingStatus({ refresh: true });
      assert.equal(warmStatus.localDeploy?.healthy, true);

      // Hold the next good-key probe in flight
      gateGoodProbe = true;
      const slowRefreshPromise = router.getOnboardingStatus({ refresh: true });
      await probeEnteredPromise;

      // While old healthy probe is in flight, swap profile to a 401 key (bumps probeCacheEpoch & credentialVersion)
      await router.upsertProviderProfile({
        id: 'prov-pi-f07',
        kind: 'pi_cli',
        label: 'Local F07',
        baseUrl,
        apiKey: 'tok-bad-401-f07-invalid',
        defaultModel: 'kapitsa-good-v1',
        enabled: false,
      });

      // Now let the old healthy probe resolve AFTER the 401 key swap
      gateGoodProbe = false;
      releaseProbeResolve();
      await slowRefreshPromise;

      // Non-refresh read MUST NOT resurrect the stale healthy probe from before the key swap
      const statusAfter = await router.getOnboardingStatus();
      assert.equal(statusAfter.localDeploy?.healthy, false);
      assert.equal(statusAfter.localDeploy?.probeState, 'offline');
      assert.equal(
        statusAfter.localDeploy?.availableModels?.includes('kapitsa-good-v1') ?? false,
        false,
      );
      assert.match(statusAfter.localDeploy?.error ?? '', /401|auth|unauthor/i);
    } finally {
      releaseProbeResolve();
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await dbCtx.close();
    }
  });

  it('F11: enforces omitted-authMode empty-apiKey parity between /test and /providers and wipes credentials on kind change', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const blobTmp = await fs.mkdtemp(path.join(suiteTmp, 'fn-f11-'));
    const blobStorage = new LocalFsBlobStorage(blobTmp);

    const seenAuthHeaders: Array<string | undefined> = [];
    const srv = http.createServer(async (req, res) => {
      seenAuthHeaders.push(req.headers.authorization);
      let bodyStr = '';
      for await (const chunk of req) bodyStr += String(chunk);
      void bodyStr;
      if (req.url?.endsWith('/models') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-gpt-4o' }] }));
        return;
      }
      if (req.url?.endsWith('/chat/completions') && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'mock-gpt-4o',
            choices: [{ message: { content: 'OK' } }],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;

    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    app.use('/api', createProjectsRouter({ dbCtx, blobStorage, modelRouter: router }));
    const apiSrv = http.createServer(app);
    await new Promise<void>((resolve) => apiSrv.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;

    try {
      const saveInitRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-f11',
          kind: 'openai_compatible',
          label: 'F11 OpenAI',
          baseUrl,
          apiKey: 'tok-f11-saved-valid',
          defaultModel: 'mock-gpt-4o',
          extraConfig: {
            headers: {
              'X-API-Key': 'hdr-secret-f11',
              'X-Trace': 'keep-non-auth',
            },
          },
          enabled: true,
        }),
      });
      assert.equal(saveInitRes.status, 200);

      // Omitted providerId + omitted authMode + apiKey: '' -> anonymous in /test AND /providers
      seenAuthHeaders.length = 0;
      const testEmptyRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'openai_compatible',
          baseUrl,
          apiKey: '',
          modelId: 'mock-gpt-4o',
        }),
      });
      assert.equal(testEmptyRes.status, 200);
      assert.ok(seenAuthHeaders.length > 0);
      assert.equal(
        seenAuthHeaders.every((h) => h === undefined),
        true,
        'Omitted providerId/authMode with empty apiKey MUST send zero Authorization header',
      );

      const saveEmptyRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'openai_compatible',
          label: 'F11 OpenAI Updated',
          baseUrl,
          apiKey: '',
          defaultModel: 'mock-gpt-4o',
          enabled: true,
        }),
      });
      assert.equal(saveEmptyRes.status, 200);
      const saveEmptyStatus = (await saveEmptyRes.json()) as ModelOnboardingStatus;
      const clearedProfile = saveEmptyStatus.providers.find((p) => p.id === 'prov-f11');
      assert.equal(clearedProfile?.hasApiKey, false);

      // Re-save key + auth header with explicit id, then change kind -> wipes key & auth headers + bumps credentialVersion
      const reSaveRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-f11',
          kind: 'openai_compatible',
          label: 'F11 OpenAI Restored',
          baseUrl,
          apiKey: 'tok-f11-saved-valid',
          defaultModel: 'mock-gpt-4o',
          extraConfig: {
            headers: {
              'X-API-Key': 'hdr-secret-f11',
              'X-Trace': 'keep-non-auth',
            },
          },
          enabled: true,
        }),
      });
      assert.equal(reSaveRes.status, 200);

      const [beforeRow] = await dbCtx.db
        .select()
        .from(dbSchema.providerProfiles)
        .where(eq(dbSchema.providerProfiles.id, 'prov-f11'));
      const credVerBefore = beforeRow?.extraConfigJson?.credentialVersion ?? 0;

      await router.upsertProviderProfile({
        id: 'prov-f11',
        kind: 'pi_cli',
        label: 'F11 Switched to Local Deploy',
        baseUrl,
        defaultModel: 'mock-gpt-4o',
        enabled: false,
      });

      const [afterRow] = await dbCtx.db
        .select()
        .from(dbSchema.providerProfiles)
        .where(eq(dbSchema.providerProfiles.id, 'prov-f11'));
      assert.equal(afterRow?.kind, 'pi_cli');
      assert.equal(afterRow?.apiKeyEncrypted, null);
      assert.equal(afterRow?.apiKeyHint, null);
      assert.equal(hasAuthHeaders(afterRow?.extraConfigJson?.headers), false);
      assert.equal(afterRow?.extraConfigJson?.headers, undefined);
      assert.ok((afterRow?.extraConfigJson?.credentialVersion ?? 0) > credVerBefore);
    } finally {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => apiSrv.close(() => resolve()));
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await dbCtx.close();
      await fs.rm(blobTmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('F12: reflects pi_cli 503 unhealthy probe and failed test in /api/health modelConfigured consistently with slots (<5ms fast path)', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const blobTmp = await fs.mkdtemp(path.join(suiteTmp, 'fn-f12-'));
    const blobStorage = new LocalFsBlobStorage(blobTmp);

    let localHealthy = true;
    const srv = http.createServer(async (req, res) => {
      let bodyStr = '';
      for await (const chunk of req) bodyStr += String(chunk);
      void bodyStr;
      if (!localHealthy) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Service Unavailable' } }));
        return;
      }
      if (req.url?.endsWith('/models') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'kapitsa-f12' }] }));
        return;
      }
      if (req.url?.endsWith('/chat/completions') && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'kapitsa-f12',
            choices: [{ message: { content: 'OK' } }],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;

    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    app.use('/api', createProjectsRouter({ dbCtx, blobStorage, modelRouter: router }));
    const apiSrv = http.createServer(app);
    await new Promise<void>((resolve) => apiSrv.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;

    try {
      const bindRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-pi-f12',
          kind: 'pi_cli',
          label: 'Kapitsa F12',
          baseUrl,
          apiKey: '',
          defaultModel: 'kapitsa-f12',
          bindSlots: {
            fast_extract: 'kapitsa-f12',
            deep_reasoning: 'kapitsa-f12',
          },
          enabled: true,
        }),
      });
      assert.equal(bindRes.status, 200);

      const healthyCheck = (await (await fetch(`${apiOrigin}/api/health`)).json()) as HealthResponse;
      assert.equal(healthyCheck.modelConfigured, true);

      // Simulate local service returning 503
      localHealthy = false;
      const refreshed = (await (
        await fetch(`${apiOrigin}/api/models/status?refresh=1`)
      ).json()) as ModelOnboardingStatus;
      assert.equal(refreshed.localDeploy?.healthy, false);
      assert.equal(refreshed.slots.fast_extract.configured, false);
      assert.equal(refreshed.slots.deep_reasoning.configured, false);

      // Warm snapshot once, verify fast summary stays <5ms and reports false consistently
      const fast1 = await router.getFastHealthConfiguredSummary();
      assert.equal(fast1.modelConfigured, false);
      const t0 = performance.now();
      const fast2 = await router.getFastHealthConfiguredSummary();
      const elapsedMs = performance.now() - t0;
      assert.equal(fast2.modelConfigured, false);
      assert.ok(elapsedMs < 5, `Expected cached fast health <5ms, got ${elapsedMs.toFixed(2)}ms`);

      const unhealthyCheck = (await (await fetch(`${apiOrigin}/api/health`)).json()) as HealthResponse;
      assert.equal(unhealthyCheck.modelConfigured, false);
    } finally {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => apiSrv.close(() => resolve()));
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await dbCtx.close();
      await fs.rm(blobTmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('R2-01: stops inheriting historical custom headers across anonymous, originChanged, kindChanged, apiKey=null, and clearProviderCredential while preserving inline non-auth headers', async () => {
    for (const authHdr of [
      'Set-Cookie',
      'X-Authorization',
      'X-AccessKey',
      'X-Access-Key',
      'X-Session-Id',
      'X-SessionId',
      'X-Signature',
      'X-JWT',
      'X-CSRF-Token',
      'X-User-Passwd',
      'X-User-Password',
      'X-Private-Key',
      'X-Custom-Auth-Token',
    ]) {
      assert.equal(isAuthHeaderName(authHdr), true, `Expected ${authHdr} to be auth header`);
    }
    for (const safeHdr of [
      'X-Title',
      'HTTP-Referer',
      'OpenAI-Organization',
      'OpenAI-Project',
      'User-Agent',
      'X-Request-Id',
      'X-Trace',
    ]) {
      assert.equal(isAuthHeaderName(safeHdr), false, `Expected ${safeHdr} to be preserved`);
    }

    const startJsonOpenAi = async (requireBearer: string | null) => {
      const requests: Array<{
        method: string;
        path: string;
        headers: Record<string, string | string[] | undefined>;
      }> = [];
      const srv = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => {
          raw += c;
        });
        req.on('end', () => {
          requests.push({
            method: req.method ?? 'GET',
            path: req.url ?? '/',
            headers: { ...req.headers },
          });
          if (requireBearer !== null && req.headers.authorization !== `Bearer ${requireBearer}`) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: '401 Unauthorized' } }));
            return;
          }
          if (req.url === '/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1' }] }));
            return;
          }
          if (req.url === '/v1/chat/completions') {
            let parsed: { response_format?: unknown } | null = null;
            try {
              parsed = JSON.parse(raw) as { response_format?: unknown };
            } catch {
              parsed = null;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                id: 'chatcmpl-r201',
                object: 'chat.completion',
                model: 'm1',
                choices: [
                  {
                    index: 0,
                    message: {
                      role: 'assistant',
                      content: parsed?.response_format ? JSON.stringify({ ok: true }) : 'OK',
                    },
                    finish_reason: 'stop',
                  },
                ],
              }),
            );
            return;
          }
          res.writeHead(404).end();
        });
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
      return {
        baseUrl,
        requests,
        close: async () => {
          srv.closeAllConnections?.();
          await new Promise<void>((r) => srv.close(() => r()));
        },
      };
    };

    const srvA = await startJsonOpenAi(null);
    const srvB = await startJsonOpenAi(null);
    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        if (err instanceof HttpRequestError) {
          res.status(err.statusCode).json({ ok: false, errorCode: err.code, message: err.message });
          return;
        }
        res.status(500).json({ ok: false, errorCode: 'INTERNAL_ERROR' });
      },
    );
    const apiSrv = http.createServer(app);
    await new Promise<void>((r) => apiSrv.listen(0, '127.0.0.1', r));
    const apiOrigin = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;

    try {
      const saveHeaders = {
        'X-Vendor-Secret-Tag': 'v1-secret',
        'X-Title': 'ResearchApp',
        'X-Authorization': 'Bearer hdr-tok',
      };
      const initRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r201',
          kind: 'openai_compatible',
          label: 'R201 Provider',
          baseUrl: srvA.baseUrl,
          apiKey: 'tok-r201-key',
          defaultModel: 'm1',
          extraConfig: { headers: saveHeaders },
          bindSlots: { fast_extract: 'm1', deep_reasoning: 'm1' },
        }),
      });
      assert.equal(initRes.status, 200);
      const [row1] = await dbCtx.db
        .select()
        .from(dbSchema.providerProfiles)
        .where(eq(dbSchema.providerProfiles.id, 'prov-r201'));
      const credVer1 = row1?.extraConfigJson?.credentialVersion ?? 0;

      // 1. Anonymous test without headers drops ALL stored headers
      srvA.requests.length = 0;
      const anonTestRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-r201',
          kind: 'openai_compatible',
          baseUrl: srvA.baseUrl,
          authMode: 'anonymous',
          modelId: 'm1',
        }),
      });
      assert.equal(anonTestRes.status, 200);
      for (const r of srvA.requests) {
        assert.equal(r.headers['x-vendor-secret-tag'], undefined);
        assert.equal(r.headers['x-title'], undefined);
        assert.equal(r.headers['x-authorization'], undefined);
      }

      // 2. Anonymous test WITH inline headers strips auth headers and preserves current non-auth headers
      srvA.requests.length = 0;
      const anonInlineTestRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-r201',
          kind: 'openai_compatible',
          baseUrl: srvA.baseUrl,
          authMode: 'anonymous',
          modelId: 'm1',
          extraConfig: {
            headers: { 'X-JWT': 'drop-jwt', 'X-Title': 'CurrentAnon' },
          },
        }),
      });
      assert.equal(anonInlineTestRes.status, 200);
      for (const r of srvA.requests) {
        assert.equal(r.headers['x-jwt'], undefined);
        assert.equal(r.headers['x-vendor-secret-tag'], undefined);
        assert.equal(r.headers['x-title'], 'CurrentAnon');
      }

      // 3. Anonymous save drops stored headers and increments credentialVersion
      srvA.requests.length = 0;
      const anonSaveRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r201',
          kind: 'openai_compatible',
          label: 'R201 Anon',
          baseUrl: srvA.baseUrl,
          authMode: 'anonymous',
          defaultModel: 'm1',
        }),
      });
      assert.equal(anonSaveRes.status, 200);
      const [row2] = await dbCtx.db
        .select()
        .from(dbSchema.providerProfiles)
        .where(eq(dbSchema.providerProfiles.id, 'prov-r201'));
      assert.equal(row2?.extraConfigJson?.headers, undefined);
      assert.ok((row2?.extraConfigJson?.credentialVersion ?? 0) > credVer1);
      for (const r of srvA.requests) {
        assert.equal(r.headers['x-vendor-secret-tag'], undefined);
        assert.equal(r.headers['x-title'], undefined);
      }

      // 4. originChanged drops stored headers
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r201',
          kind: 'openai_compatible',
          label: 'R201 Origin A',
          baseUrl: srvA.baseUrl,
          apiKey: 'tok-r201-a',
          defaultModel: 'm1',
          extraConfig: { headers: { 'X-Vendor-Tag': 'origin-a-tag', 'X-Title': 'AppA' } },
        }),
      });
      srvB.requests.length = 0;
      const moveOriginRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r201',
          kind: 'openai_compatible',
          label: 'R201 Origin B',
          baseUrl: srvB.baseUrl,
          defaultModel: 'm1',
        }),
      });
      assert.equal(moveOriginRes.status, 200);
      const [row3] = await dbCtx.db
        .select()
        .from(dbSchema.providerProfiles)
        .where(eq(dbSchema.providerProfiles.id, 'prov-r201'));
      assert.equal(row3?.extraConfigJson?.headers, undefined);
      for (const r of srvB.requests) {
        assert.equal(r.headers['x-vendor-tag'], undefined);
        assert.equal(r.headers['x-title'], undefined);
      }

      // 5. apiKey: null drops stored headers and increments credentialVersion
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r201',
          kind: 'openai_compatible',
          label: 'R201 Origin B',
          baseUrl: srvB.baseUrl,
          apiKey: 'tok-r201-b',
          defaultModel: 'm1',
          extraConfig: { headers: { 'X-Vendor-Tag': 'origin-b-tag', 'X-Title': 'AppB' } },
        }),
      });
      const [beforeNull] = await dbCtx.db
        .select()
        .from(dbSchema.providerProfiles)
        .where(eq(dbSchema.providerProfiles.id, 'prov-r201'));
      const credBeforeNull = beforeNull?.extraConfigJson?.credentialVersion ?? 0;
      const nullKeyRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r201',
          kind: 'openai_compatible',
          label: 'R201 Origin B Null Key',
          baseUrl: srvB.baseUrl,
          apiKey: null,
          defaultModel: 'm1',
        }),
      });
      assert.equal(nullKeyRes.status, 200);
      const [afterNull] = await dbCtx.db
        .select()
        .from(dbSchema.providerProfiles)
        .where(eq(dbSchema.providerProfiles.id, 'prov-r201'));
      assert.equal(afterNull?.extraConfigJson?.headers, undefined);
      assert.ok((afterNull?.extraConfigJson?.credentialVersion ?? 0) > credBeforeNull);

      // 6. DELETE /credential (clearProviderCredential) drops stored headers & generateStructured sends 0 historical headers
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r201',
          kind: 'openai_compatible',
          label: 'R201 Before Clear',
          baseUrl: srvB.baseUrl,
          apiKey: 'tok-r201-b',
          defaultModel: 'm1',
          extraConfig: { headers: { 'X-Vendor-Tag': 'clear-me', 'X-Title': 'ClearTitle' } },
        }),
      });
      const clearCredRes = await fetch(`${apiOrigin}/api/models/providers/prov-r201/credential`, {
        method: 'DELETE',
      });
      assert.equal(clearCredRes.status, 200);
      const [afterClear] = await dbCtx.db
        .select()
        .from(dbSchema.providerProfiles)
        .where(eq(dbSchema.providerProfiles.id, 'prov-r201'));
      assert.equal(afterClear?.extraConfigJson?.headers, undefined);

      srvB.requests.length = 0;
      const genAfterClear = await router.generateStructured({
        slot: 'fast_extract',
        schemaName: 'R201Probe',
        systemInstruction: 'Return JSON.',
        userPrompt: 'Ping',
        outputSchema: z.object({ ok: z.boolean() }),
      });
      assert.equal(genAfterClear.data.ok, true);
      for (const r of srvB.requests) {
        assert.equal(r.headers['x-vendor-tag'], undefined);
        assert.equal(r.headers['x-title'], undefined);
      }

      // 7. kindChanged (openai_compatible -> pi_cli) drops stored headers and generateStructured leaks 0 headers
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r201',
          kind: 'openai_compatible',
          label: 'R201 Before Kind Switch',
          baseUrl: srvB.baseUrl,
          apiKey: 'tok-r201-b',
          defaultModel: 'm1',
          extraConfig: { headers: { 'X-Vendor-Tag': 'kind-leak', 'X-Title': 'KindTitle' } },
        }),
      });
      srvB.requests.length = 0;
      const switchKindRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r201',
          kind: 'pi_cli',
          label: 'R201 Local Deploy',
          baseUrl: srvB.baseUrl,
          defaultModel: 'm1',
        }),
      });
      assert.equal(switchKindRes.status, 200);
      const [afterKind] = await dbCtx.db
        .select()
        .from(dbSchema.providerProfiles)
        .where(eq(dbSchema.providerProfiles.id, 'prov-r201'));
      assert.equal(afterKind?.extraConfigJson?.headers, undefined);

      srvB.requests.length = 0;
      const genAfterKind = await router.generateStructured({
        slot: 'fast_extract',
        schemaName: 'R201ProbePi',
        systemInstruction: 'Return JSON.',
        userPrompt: 'Ping',
        outputSchema: z.object({ ok: z.boolean() }),
      });
      assert.equal(genAfterKind.data.ok, true);
      for (const r of srvB.requests) {
        assert.equal(r.headers['x-vendor-tag'], undefined);
        assert.equal(r.headers['x-title'], undefined);
      }
    } finally {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((r) => apiSrv.close(() => r()));
      await srvA.close();
      await srvB.close();
      await dbCtx.close();
    }
  });

  it('R2-02: enforces verification based on effective post-save state when enabled / bindSlots are omitted and checks slot capability compatibility', async () => {
    const srvGood = await startMockOpenAiEndpoint({
      models: ['m-chat', 'm-embed'],
      requireBearer: 'tok-r202-valid',
    });
    const srvMissingEmbed = await startMockOpenAiEndpoint({
      models: ['m-chat'],
      requireBearer: 'tok-r202-valid',
      omitEmbeddingsEndpoint: true,
    });
    // Strict capability server rejecting embedding-only model on chat and chat-only model on embeddings
    const capSrv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              object: 'list',
              data: [{ id: 'm-chat-only' }, { id: 'm-embed-only' }],
            }),
          );
          return;
        }
        let body: { model?: string } = {};
        try {
          body = JSON.parse(raw) as { model?: string };
        } catch {
          body = {};
        }
        if (req.url === '/v1/chat/completions') {
          if (body.model === 'm-embed-only') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Embedding model cannot run chat' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'c1',
              object: 'chat.completion',
              model: body.model ?? 'm-chat-only',
              choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }],
            }),
          );
          return;
        }
        if (req.url === '/v1/embeddings') {
          if (body.model === 'm-chat-only') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Chat model cannot run embeddings' } }));
            return;
          }
          const vec = new Array<number>(768).fill(0);
          vec[0] = 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              object: 'list',
              model: body.model ?? 'm-embed-only',
              data: [{ object: 'embedding', index: 0, embedding: vec }],
            }),
          );
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => capSrv.listen(0, '127.0.0.1', r));
    const capBaseUrl = `http://127.0.0.1:${(capSrv.address() as AddressInfo).port}/v1`;

    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        if (err instanceof HttpRequestError) {
          res.status(err.statusCode).json({ ok: false, errorCode: err.code, message: err.message });
          return;
        }
        res.status(500).json({ ok: false, errorCode: 'INTERNAL_ERROR' });
      },
    );
    const apiSrv = http.createServer(app);
    await new Promise<void>((r) => apiSrv.listen(0, '127.0.0.1', r));
    const apiOrigin = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;

    try {
      // 1. Brand-new provider omitting BOTH enabled and bindSlots with invalid key -> 400 & NOT saved
      const badNewRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r202-new-bad',
          kind: 'openai_compatible',
          label: 'Bad New Omitted',
          baseUrl: srvGood.baseUrl,
          apiKey: 'tok-wrong',
          defaultModel: 'm-chat',
        }),
      });
      assert.equal(badNewRes.status, 400);
      const badNewErr = (await badNewRes.json()) as { errorCode?: string };
      assert.equal(badNewErr.errorCode, 'PROVIDER_VERIFICATION_FAILED');
      assert.equal((await router.getOnboardingStatus()).providers.length, 0);

      // 2. Save valid active/bound provider (chat + embedding)
      const goodRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r202',
          kind: 'openai_compatible',
          label: 'R202 Good',
          baseUrl: srvGood.baseUrl,
          apiKey: 'tok-r202-valid',
          defaultModel: 'm-chat',
          bindSlots: { fast_extract: 'm-chat', embedding: 'm-embed' },
        }),
      });
      assert.equal(goodRes.status, 200);

      // 3. Edit existing active/bound provider with invalid key while OMITTING enabled & bindSlots -> 400 & preserves active
      const badKeyEditRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r202',
          kind: 'openai_compatible',
          label: 'R202 Bad Key',
          baseUrl: srvGood.baseUrl,
          apiKey: 'tok-wrong-edit',
        }),
      });
      assert.equal(badKeyEditRes.status, 400);

      // 4. Move existing active/bound provider to srvMissingEmbed while OMITTING enabled & bindSlots -> 400 (embedding bound fails!)
      const missingEmbedMoveRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r202',
          kind: 'openai_compatible',
          label: 'R202 Missing Embed',
          baseUrl: srvMissingEmbed.baseUrl,
          apiKey: 'tok-r202-valid',
        }),
      });
      assert.equal(missingEmbedMoveRes.status, 400);

      // 5. Edit defaultModel to nonexistent model while omitting bindSlots -> 400
      const badDefaultRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r202',
          kind: 'openai_compatible',
          label: 'R202 Bad Default',
          baseUrl: srvGood.baseUrl,
          defaultModel: 'missing-default-model',
        }),
      });
      assert.equal(badDefaultRes.status, 400);

      // Active provider and bindings remain untouched
      const afterFailures = await router.getOnboardingStatus();
      assert.equal(afterFailures.providers[0]?.baseUrl, srvGood.baseUrl);
      assert.equal(afterFailures.slots.fast_extract.modelId, 'm-chat');
      assert.equal(afterFailures.slots.embedding.modelId, 'm-embed');

      // 6. Cross-capability proof check: verifying m-chat-only on fast_extract + m-embed-only on embedding MUST NOT allow binding m-chat-only to embedding or m-embed-only to fast_extract
      const capInitRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r202-cap',
          kind: 'openai_compatible',
          label: 'Cap Strict',
          baseUrl: capBaseUrl,
          defaultModel: 'm-chat-only',
          bindSlots: { fast_extract: 'm-chat-only', embedding: 'm-embed-only' },
        }),
      });
      assert.equal(capInitRes.status, 200);

      const badChatBindRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r202-cap',
          kind: 'openai_compatible',
          label: 'Cap Strict',
          baseUrl: capBaseUrl,
          bindSlots: { fast_extract: 'm-embed-only' },
        }),
      });
      assert.equal(badChatBindRes.status, 400);

      const badEmbedBindRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r202-cap',
          kind: 'openai_compatible',
          label: 'Cap Strict',
          baseUrl: capBaseUrl,
          bindSlots: { embedding: 'm-chat-only' },
        }),
      });
      assert.equal(badEmbedBindRes.status, 400);
    } finally {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((r) => apiSrv.close(() => r()));
      capSrv.closeAllConnections?.();
      await new Promise<void>((r) => capSrv.close(() => r()));
      await srvGood.close();
      await srvMissingEmbed.close();
      await dbCtx.close();
    }
  });

  it('R2-03: binds connectivity verification and testLedger strictly to full normalized endpoint URL (not just origin)', async () => {
    assert.equal(
      normalizeEndpointUrl('HTTPS://Api.Example.COM:443/proxy-a//v1/?q=1#frag'),
      'https://api.example.com/proxy-a//v1?q=1#frag',
    );
    assert.equal(normalizeEndpointUrl('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
    // R3-02: only ONE trailing slash folds (the SDK drops exactly one); a
    // #fragment alters the request path and is kept in the identity.
    assert.equal(normalizeEndpointUrl('http://127.0.0.1:8080/v1/'), 'http://127.0.0.1:8080/v1');
    for (const variant of [
      'http://127.0.0.1:8080/v1//',
      'http://127.0.0.1:8080/v1///',
      'http://127.0.0.1:8080/v1#test',
    ]) {
      assert.notEqual(
        normalizeEndpointUrl(variant),
        normalizeEndpointUrl('http://127.0.0.1:8080/v1'),
        `${variant} must not fold into /v1`,
      );
    }
    assert.notEqual(
      normalizeEndpointUrl('http://127.0.0.1:8080/v1?tenant=a'),
      normalizeEndpointUrl('http://127.0.0.1:8080/v1//?tenant=a'),
    );
    assert.notEqual(
      normalizeEndpointUrl('http://127.0.0.1:8080/v1//'),
      normalizeEndpointUrl('http://127.0.0.1:8080/v1///'),
    );
    assert.equal(normalizeEndpointUrl('ftp://invalid.example/v1'), null);
    assert.equal(normalizeEndpointUrl('not a url'), null);
    assert.notEqual(
      normalizeEndpointUrl('http://127.0.0.1:8080/proxy-a/v1'),
      normalizeEndpointUrl('http://127.0.0.1:8080/proxy-b/v1'),
    );
    // R3-02: query strings and internal slash differences are part of the identity
    assert.notEqual(
      normalizeEndpointUrl('http://127.0.0.1:8080/v1'),
      normalizeEndpointUrl('http://127.0.0.1:8080/v1?tenant=b'),
    );
    assert.notEqual(
      normalizeEndpointUrl('http://127.0.0.1:8080/v1/x/y'),
      normalizeEndpointUrl('http://127.0.0.1:8080/v1/x//y'),
    );
    assert.equal(
      normalizeEndpointUrl('http://127.0.0.1:8080/v1?tenant=b'),
      'http://127.0.0.1:8080/v1?tenant=b',
    );

    const pathRequests: string[] = [];
    const srv = http.createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
      pathRequests.push(urlPath);
      if (req.headers.authorization !== 'Bearer tok-same-origin') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '401 Unauthorized' } }));
        return;
      }
      if (urlPath === '/proxy-a/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'm-a' }] }));
        return;
      }
      if (urlPath === '/proxy-a/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'c1',
            object: 'chat.completion',
            model: 'm-a',
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }],
          }),
        );
        return;
      }
      // /proxy-b/v1 fails with 404/401 even on the same origin!
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Proxy B endpoint not found' } }));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const proxyABase = `${origin}/proxy-a/v1`;
    const proxyBBase = `${origin}/proxy-b/v1`;

    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        if (err instanceof HttpRequestError) {
          res.status(err.statusCode).json({ ok: false, errorCode: err.code, message: err.message });
          return;
        }
        res.status(500).json({ ok: false, errorCode: 'INTERNAL_ERROR' });
      },
    );
    const apiSrv = http.createServer(app);
    await new Promise<void>((r) => apiSrv.listen(0, '127.0.0.1', r));
    const apiOrigin = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;

    try {
      const saveARes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r203',
          kind: 'openai_compatible',
          label: 'Proxy A',
          baseUrl: proxyABase,
          apiKey: 'tok-same-origin',
          defaultModel: 'm-a',
          bindSlots: { fast_extract: 'm-a', deep_reasoning: 'm-a' },
        }),
      });
      assert.equal(saveARes.status, 200);

      // Moving to /proxy-b/v1 on the SAME origin MUST NOT reuse /proxy-a/v1 DB proof or ledger!
      pathRequests.length = 0;
      const moveBRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r203',
          kind: 'openai_compatible',
          label: 'Proxy B',
          baseUrl: proxyBBase,
          defaultModel: 'm-a',
        }),
      });
      assert.equal(moveBRes.status, 400);
      assert.ok(pathRequests.some((p) => p.startsWith('/proxy-b/v1/')));

      // A single trailing slash normalizes away: the same endpoint reuses the DB proof cleanly
      pathRequests.length = 0;
      const equivalentRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r203',
          kind: 'openai_compatible',
          label: 'Proxy A Normalized',
          baseUrl: `${origin}/proxy-a/v1/`,
          defaultModel: 'm-a',
        }),
      });
      assert.equal(equivalentRes.status, 200);
      assert.equal(pathRequests.length, 0);

      // R3-02: a #fragment changes the real request path, so it is NOT folded: fresh probe
      pathRequests.length = 0;
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r203',
          kind: 'openai_compatible',
          label: 'Proxy A Fragment',
          baseUrl: `${origin}/proxy-a/v1#frag`,
          defaultModel: 'm-a',
        }),
      });
      assert.ok(pathRequests.length > 0, 'a #fragment change must trigger a fresh probe');
    } finally {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((r) => apiSrv.close(() => r()));
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
      await dbCtx.close();
    }
  });

  it('R2-04 & R2-05: enforces draft promotion delete/overwrite races (409 DRAFT_CONFLICT) and validates ALL retained bound slot models & capabilities', async () => {
    let gateProbe = false;
    let gateTargetCount = 1;
    let gateHitCount = 0;
    let probeArrivedResolve: (() => void) | null = null;
    let releaseProbeResolve: (() => void) | null = null;
    const armProbeGate = (expectedHits = 1) => {
      gateProbe = true;
      gateTargetCount = expectedHits;
      gateHitCount = 0;
      const arrived = new Promise<void>((r) => {
        probeArrivedResolve = r;
      });
      const gate = new Promise<void>((r) => {
        releaseProbeResolve = r;
      });
      return {
        arrived,
        release: () => {
          gateProbe = false;
          releaseProbeResolve?.();
        },
        waitGate: () => gate,
      };
    };
    let activeGate: Promise<void> | null = null;

    const srvA = await startMockOpenAiEndpoint({
      models: ['alpha-chat', 'alpha-embed', 'fail-embed-cap'],
      requireBearer: 'tok-r204-a',
    });
    const srvMissingRetained = await startMockOpenAiEndpoint({
      models: ['beta-chat', 'alpha-embed'],
      requireBearer: 'tok-r204-b',
    });

    const srvGatedB = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', async () => {
        let body: { model?: string } = {};
        try {
          body = JSON.parse(raw) as { model?: string };
        } catch {
          body = {};
        }
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              object: 'list',
              data: [
                { id: 'alpha-chat' },
                { id: 'alpha-embed' },
                { id: 'beta-chat' },
                { id: 'fail-embed-cap' },
              ],
            }),
          );
          return;
        }
        if (req.url === '/v1/chat/completions') {
          if (gateProbe && activeGate) {
            gateHitCount += 1;
            if (gateHitCount >= gateTargetCount) {
              probeArrivedResolve?.();
            }
            await activeGate;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'c1',
              object: 'chat.completion',
              model: body.model ?? 'alpha-chat',
              choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }],
            }),
          );
          return;
        }
        if (req.url === '/v1/embeddings') {
          if (body.model === 'fail-embed-cap') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Embedding capability unsupported' } }));
            return;
          }
          const vec = new Array<number>(768).fill(0);
          vec[0] = 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              object: 'list',
              model: body.model ?? 'alpha-embed',
              data: [{ object: 'embedding', index: 0, embedding: vec }],
            }),
          );
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => srvGatedB.listen(0, '127.0.0.1', r));
    const gatedBBase = `http://127.0.0.1:${(srvGatedB.address() as AddressInfo).port}/v1`;

    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        if (err instanceof HttpRequestError) {
          res.status(err.statusCode).json({ ok: false, errorCode: err.code, message: err.message });
          return;
        }
        res.status(500).json({ ok: false, errorCode: 'INTERNAL_ERROR' });
      },
    );
    const apiSrv = http.createServer(app);
    await new Promise<void>((r) => apiSrv.listen(0, '127.0.0.1', r));
    const apiOrigin = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;

    try {
      const initRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r204',
          kind: 'openai_compatible',
          label: 'Live A',
          baseUrl: srvA.baseUrl,
          apiKey: 'tok-r204-a',
          defaultModel: 'alpha-chat',
          bindSlots: { fast_extract: 'alpha-chat', embedding: 'alpha-embed' },
        }),
      });
      assert.equal(initRes.status, 200);

      // R2-05a: Draft pointing to endpoint MISSING retained bound model alpha-chat -> 400 PROVIDER_VERIFICATION_FAILED
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r204',
          kind: 'openai_compatible',
          label: 'Draft Missing Retained',
          baseUrl: srvMissingRetained.baseUrl,
          apiKey: 'tok-r204-b',
          defaultModel: 'beta-chat',
          saveAsDraft: true,
        }),
      });
      const failPromoteMissing = await fetch(
        `${apiOrigin}/api/models/providers/prov-r204/draft/promote`,
        { method: 'POST' },
      );
      assert.equal(failPromoteMissing.status, 400);
      const missingErr = (await failPromoteMissing.json()) as { errorCode?: string };
      assert.equal(missingErr.errorCode, 'PROVIDER_VERIFICATION_FAILED');
      const afterMissingStatus = await router.getOnboardingStatus();
      assert.equal(afterMissingStatus.providers[0]?.baseUrl, srvA.baseUrl);
      assert.equal(afterMissingStatus.providers[0]?.hasUnverifiedDraft, true);
      assert.equal(afterMissingStatus.slots.fast_extract.modelId, 'alpha-chat');

      // R2-04a: Delete race during draft promotion -> 409 DRAFT_CONFLICT
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r204',
          kind: 'openai_compatible',
          label: 'Draft Gated 1',
          baseUrl: gatedBBase,
          apiKey: 'tok-r204-gated',
          defaultModel: 'beta-chat',
          saveAsDraft: true,
        }),
      });
      const g1 = armProbeGate();
      activeGate = g1.waitGate();
      const promoteDeletePromise = fetch(
        `${apiOrigin}/api/models/providers/prov-r204/draft/promote`,
        { method: 'POST' },
      );
      await g1.arrived;
      const discardRes = await fetch(`${apiOrigin}/api/models/providers/prov-r204/draft`, {
        method: 'DELETE',
      });
      assert.equal(discardRes.status, 200);
      g1.release();
      const promoteAfterDelete = await promoteDeletePromise;
      assert.equal(promoteAfterDelete.status, 409);
      const delConflictErr = (await promoteAfterDelete.json()) as { errorCode?: string };
      assert.equal(delConflictErr.errorCode, 'DRAFT_CONFLICT');
      const afterDelRace = await router.getOnboardingStatus();
      assert.equal(afterDelRace.providers[0]?.hasUnverifiedDraft, false);
      assert.equal(afterDelRace.providers[0]?.baseUrl, srvA.baseUrl);

      // R2-04b: Overwrite race (save D1 -> start promote D1 -> overwrite with D2 -> D1 returns 409 DRAFT_CONFLICT, D2 preserved!)
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r204',
          kind: 'openai_compatible',
          label: 'Draft D1',
          baseUrl: gatedBBase,
          apiKey: 'tok-r204-d1-new-cred',
          defaultModel: 'beta-chat',
          saveAsDraft: true,
        }),
      });
      const g2 = armProbeGate();
      activeGate = g2.waitGate();
      const promoteD1Promise = fetch(
        `${apiOrigin}/api/models/providers/prov-r204/draft/promote`,
        { method: 'POST' },
      );
      await g2.arrived;
      const saveD2Res = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r204',
          kind: 'openai_compatible',
          label: 'Draft D2 Winner',
          baseUrl: gatedBBase,
          apiKey: 'tok-r204-d2-winner',
          defaultModel: 'beta-chat',
          saveAsDraft: true,
        }),
      });
      assert.equal(saveD2Res.status, 200);
      g2.release();
      const promoteD1Res = await promoteD1Promise;
      assert.equal(promoteD1Res.status, 409);
      const d1ConflictErr = (await promoteD1Res.json()) as { errorCode?: string };
      assert.equal(d1ConflictErr.errorCode, 'DRAFT_CONFLICT');
      const afterOverwriteRace = await router.getOnboardingStatus();
      assert.equal(afterOverwriteRace.providers[0]?.baseUrl, srvA.baseUrl);
      assert.equal(afterOverwriteRace.providers[0]?.unverifiedDraft?.label, 'Draft D2 Winner');

      // R2-05b: Capability mismatch on retained embedding slot rejects promotion cleanly
      const capInitRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r205-cap',
          kind: 'openai_compatible',
          label: 'Cap Live',
          baseUrl: srvA.baseUrl,
          apiKey: 'tok-r204-a',
          defaultModel: 'alpha-chat',
          bindSlots: { multimodal_ingest: 'fail-embed-cap' },
          slotModes: { embedding: 'auto' },
        }),
      });
      assert.equal(capInitRes.status, 200);
      await router.updateSlotBindings({
        bindings: [{ slot: 'embedding', providerId: 'prov-r205-cap', modelId: 'fail-embed-cap', mode: 'explicit' }],
      });
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r205-cap',
          kind: 'openai_compatible',
          label: 'Cap Draft',
          baseUrl: gatedBBase,
          apiKey: 'tok-r204-cap',
          defaultModel: 'beta-chat',
          saveAsDraft: true,
        }),
      });
      const capFailPromote = await fetch(
        `${apiOrigin}/api/models/providers/prov-r205-cap/draft/promote`,
        { method: 'POST' },
      );
      assert.equal(capFailPromote.status, 400);
      assert.equal(((await capFailPromote.json()) as { errorCode?: string }).errorCode, 'PROVIDER_VERIFICATION_FAILED');
      const afterCapFail = await router.getOnboardingStatus();
      assert.equal(afterCapFail.providers.find((p) => p.id === 'prov-r205-cap')?.baseUrl, srvA.baseUrl);
      assert.equal(afterCapFail.slots.embedding.modelId, 'fail-embed-cap');

      // Restore prov-r204 embedding binding before D2 promote
      await router.updateSlotBindings({
        bindings: [{ slot: 'embedding', providerId: 'prov-r204', modelId: 'alpha-embed', mode: 'explicit' }],
      });

      // R2-05c & R2-04c: Simultaneous double promote of valid draft D2 -> one 200, one 409 DRAFT_CONFLICT
      const g3 = armProbeGate(2);
      activeGate = g3.waitGate();
      const promoteD2APromise = fetch(`${apiOrigin}/api/models/providers/prov-r204/draft/promote`, {
        method: 'POST',
      });
      const promoteD2BPromise = fetch(`${apiOrigin}/api/models/providers/prov-r204/draft/promote`, {
        method: 'POST',
      });
      await g3.arrived;
      g3.release();
      const [promoteD2A, promoteD2B] = await Promise.all([promoteD2APromise, promoteD2BPromise]);
      const promoteStatuses = [promoteD2A.status, promoteD2B.status].sort((a, b) => a - b);
      assert.deepEqual(promoteStatuses, [200, 409]);
      const loserRes = promoteD2A.status === 409 ? promoteD2A : promoteD2B;
      assert.equal(((await loserRes.json()) as { errorCode?: string }).errorCode, 'DRAFT_CONFLICT');
      const winnerRes = promoteD2A.status === 200 ? promoteD2A : promoteD2B;
      const promotedD2 = (await winnerRes.json()) as ModelOnboardingStatus;
      assert.equal(promotedD2.providers.find((p) => p.id === 'prov-r204')?.baseUrl, gatedBBase);
      assert.equal(promotedD2.providers.find((p) => p.id === 'prov-r204')?.label, 'Draft D2 Winner');
      assert.equal(promotedD2.slots.fast_extract.modelId, 'alpha-chat');
      assert.equal(promotedD2.slots.embedding.modelId, 'alpha-embed');
    } finally {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((r) => apiSrv.close(() => r()));
      srvGatedB.closeAllConnections?.();
      await new Promise<void>((r) => srvGatedB.close(() => r()));
      await srvA.close();
      await srvMissingRetained.close();
      await dbCtx.close();
    }
  });

  it('R2-06: serializes PGlite DB writes via dbWriteMutex and enforces 409 STATE_CONFLICT via persistent reset_generation across overlapping saves & resets', async () => {
    let gateSlow = false;
    let slowArrivedResolve: (() => void) | null = null;
    let slowReleaseResolve: (() => void) | null = null;
    let activeSlowGate: Promise<void> | null = null;
    const armSlowGate = () => {
      gateSlow = true;
      const arrived = new Promise<void>((r) => {
        slowArrivedResolve = r;
      });
      const gate = new Promise<void>((r) => {
        slowReleaseResolve = r;
      });
      activeSlowGate = gate;
      return {
        arrived,
        release: () => {
          gateSlow = false;
          slowReleaseResolve?.();
        },
      };
    };

    const srvFast = await startMockOpenAiEndpoint({ models: ['m1'] });
    const srvSlow = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', async () => {
        void raw;
        if (req.url === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'm1' }] }));
          return;
        }
        if (req.url === '/v1/chat/completions') {
          if (gateSlow && activeSlowGate) {
            slowArrivedResolve?.();
            await activeSlowGate;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'c1',
              object: 'chat.completion',
              model: 'm1',
              choices: [{ index: 0, message: { role: 'assistant', content: 'OK' } }],
            }),
          );
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => srvSlow.listen(0, '127.0.0.1', r));
    const slowBase = `http://127.0.0.1:${(srvSlow.address() as AddressInfo).port}/v1`;

    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        if (err instanceof HttpRequestError) {
          res.status(err.statusCode).json({ ok: false, errorCode: err.code, message: err.message });
          return;
        }
        res.status(500).json({ ok: false, errorCode: 'INTERNAL_ERROR' });
      },
    );
    const apiSrv = http.createServer(app);
    await new Promise<void>((r) => apiSrv.listen(0, '127.0.0.1', r));
    const apiOrigin = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;

    try {
      // (a) Overlapping new profile creation vs full_local_reset -> 409 STATE_CONFLICT & empty DB!
      const gNew = armSlowGate();
      const newCreatePromise = fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r206-new',
          kind: 'openai_compatible',
          label: 'New vs Reset',
          baseUrl: slowBase,
          defaultModel: 'm1',
        }),
      });
      await gNew.arrived;
      const reset1 = await fetch(`${apiOrigin}/api/models/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full_local_reset' }),
      });
      assert.equal(reset1.status, 200);
      gNew.release();
      const newCreateRes = await newCreatePromise;
      assert.equal(newCreateRes.status, 409);
      assert.equal(((await newCreateRes.json()) as { errorCode?: string }).errorCode, 'STATE_CONFLICT');
      assert.equal((await router.getOnboardingStatus()).providers.length, 0);

      // (b) Overlapping saves on same profile -> winner 200, slower stale 409 STATE_CONFLICT
      await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r206',
          kind: 'openai_compatible',
          label: 'Initial',
          baseUrl: srvFast.baseUrl,
          defaultModel: 'm1',
        }),
      });
      const gSave = armSlowGate();
      const slowUpdatePromise = fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r206',
          kind: 'openai_compatible',
          label: 'Stale Slow Label',
          baseUrl: slowBase,
          defaultModel: 'm1',
        }),
      });
      await gSave.arrived;
      const fastWinRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r206',
          kind: 'openai_compatible',
          label: 'Fast Winner Label',
          baseUrl: srvFast.baseUrl,
          apiKey: 'tok-win-fast',
          defaultModel: 'm1',
        }),
      });
      assert.equal(fastWinRes.status, 200);
      gSave.release();
      const slowUpdateRes = await slowUpdatePromise;
      assert.equal(slowUpdateRes.status, 409);
      assert.equal(((await slowUpdateRes.json()) as { errorCode?: string }).errorCode, 'STATE_CONFLICT');
      assert.equal((await router.getOnboardingStatus()).providers[0]?.label, 'Fast Winner Label');

      // (c) Overlapping existing profile update vs full_local_reset -> 409 STATE_CONFLICT (never 500) & empty DB
      // Use distinct apiKey so testLedger from (b) does not bypass the gated HTTP probe on srvSlow
      const gReset = armSlowGate();
      const updateVsResetPromise = fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r206',
          kind: 'openai_compatible',
          label: 'Update Before Reset',
          baseUrl: slowBase,
          apiKey: 'tok-r206-reset-probe',
          defaultModel: 'm1',
        }),
      });
      await gReset.arrived;
      const reset2 = await fetch(`${apiOrigin}/api/models/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full_local_reset' }),
      });
      assert.equal(reset2.status, 200);
      gReset.release();
      const updateVsResetRes = await updateVsResetPromise;
      assert.equal(updateVsResetRes.status, 409);
      assert.equal((await router.getOnboardingStatus()).providers.length, 0);

      // (d) Concurrent PGlite DB write burst never triggers HTTP 500
      const burst = await Promise.all([
        fetch(`${apiOrigin}/api/models/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'prov-burst-1',
            kind: 'openai_compatible',
            label: 'Burst 1',
            baseUrl: srvFast.baseUrl,
            defaultModel: 'm1',
          }),
        }),
        fetch(`${apiOrigin}/api/models/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'prov-burst-2',
            kind: 'openai_compatible',
            label: 'Burst 2',
            baseUrl: srvFast.baseUrl,
            defaultModel: 'm1',
          }),
        }),
        fetch(`${apiOrigin}/api/models/reset`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'routing_only' }),
        }),
      ]);
      for (const r of burst) {
        assert.notEqual(r.status, 500, `Expected non-500 under PGlite concurrent write burst, got ${r.status}`);
      }
    } finally {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((r) => apiSrv.close(() => r()));
      srvSlow.closeAllConnections?.();
      await new Promise<void>((r) => srvSlow.close(() => r()));
      await srvFast.close();
      await dbCtx.close();
    }
  });

  it('R2-07: slow ?refresh=1 re-reads authoritative snapshot when key/enabled state swaps mid-probe', async () => {
    let gateNextGood = false;
    let goodArrivedResolve: (() => void) | null = null;
    let goodReleaseResolve: (() => void) | null = null;
    let activeGoodGate: Promise<void> | null = null;

    const armGoodGate = () => {
      gateNextGood = true;
      const arrived = new Promise<void>((r) => {
        goodArrivedResolve = r;
      });
      const gate = new Promise<void>((r) => {
        goodReleaseResolve = r;
      });
      activeGoodGate = gate;
      return {
        arrived,
        release: () => {
          gateNextGood = false;
          goodReleaseResolve?.();
        },
      };
    };

    const srv = http.createServer(async (req, res) => {
      const auth = req.headers.authorization;
      if (auth === 'Bearer tok-good-key' && gateNextGood && activeGoodGate) {
        goodArrivedResolve?.();
        await activeGoodGate;
      }
      if (auth !== 'Bearer tok-good-key') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '401 Unauthorized' } }));
        return;
      }
      if (req.url?.endsWith('/models') && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'kapitsa-r207' }] }));
        return;
      }
      if (req.url?.endsWith('/chat/completions') && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            model: 'kapitsa-r207',
            choices: [{ message: { content: 'OK' } }],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;

    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    const apiSrv = http.createServer(app);
    await new Promise<void>((r) => apiSrv.listen(0, '127.0.0.1', r));
    const apiOrigin = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;

    try {
      await router.upsertProviderProfile({
        id: 'prov-pi-r207',
        kind: 'pi_cli',
        label: 'Local R207',
        baseUrl,
        apiKey: 'tok-good-key',
        defaultModel: 'kapitsa-r207',
        enabled: true,
      });

      // Swap to 401 key with enabled: true mid-probe
      const g1 = armGoodGate();
      const slowRefresh1Promise = fetch(`${apiOrigin}/api/models/status?refresh=1`);
      await g1.arrived;
      await router.upsertProviderProfile({
        id: 'prov-pi-r207',
        kind: 'pi_cli',
        label: 'Local R207 Bad',
        baseUrl,
        apiKey: 'tok-bad-key',
        defaultModel: 'kapitsa-r207',
        enabled: true,
      });
      g1.release();
      const status1 = (await (await slowRefresh1Promise).json()) as ModelOnboardingStatus;
      assert.equal(status1.localDeploy?.healthy, false);
      assert.equal(status1.localDeploy?.probeState, 'offline');
      assert.equal(status1.providers[0]?.label, 'Local R207 Bad');

      // Also verify when swapping back to good then drifting to enabled: false with bad key
      await router.upsertProviderProfile({
        id: 'prov-pi-r207',
        kind: 'pi_cli',
        label: 'Local R207',
        baseUrl,
        apiKey: 'tok-good-key',
        defaultModel: 'kapitsa-r207',
        enabled: true,
      });
      const g2 = armGoodGate();
      const slowRefresh2Promise = fetch(`${apiOrigin}/api/models/status?refresh=1`);
      await g2.arrived;
      await router.upsertProviderProfile({
        id: 'prov-pi-r207',
        kind: 'pi_cli',
        label: 'Local R207 Disabled Bad',
        baseUrl,
        apiKey: 'tok-bad-key-2',
        defaultModel: 'kapitsa-r207',
        enabled: false,
      });
      g2.release();
      const status2 = (await (await slowRefresh2Promise).json()) as ModelOnboardingStatus;
      assert.equal(status2.localDeploy?.healthy, false);
      assert.equal(status2.providers[0]?.enabled, false);
    } finally {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((r) => apiSrv.close(() => r()));
      srv.closeAllConnections?.();
      await new Promise<void>((r) => srv.close(() => r()));
      await dbCtx.close();
    }
  });

  it('R2-08: guards CLI auto-routing so cli:agy is never auto-selected or reported configured unless installed && acpSupported && loggedIn && ready', async () => {
    const agyStubDir = await fs.mkdtemp(path.join(suiteTmp, 'fn-r208-agy-'));
    const agyBin = path.join(agyStubDir, 'agy');

    // Case 1: installed=true, acpSupported=false (unknown command "acp")
    await fs.writeFile(
      agyBin,
      `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 0.1.0'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') { console.error('error: unknown command "acp"'); process.exit(1); }
process.exit(0);
`,
      { mode: 0o755 },
    );

    const dbCtx = await createDatabase({ inMemory: true });
    try {
      const routerUnsupported = createModelRouter({
        db: dbCtx.db,
        masterKey: 'wave2-test-master-key-32-bytes-ok',
        agyPath: agyBin,
        codexPath: path.join(agyStubDir, 'missing-codex'),
        piPath: path.join(agyStubDir, 'missing-pi'),
        claudePath: path.join(agyStubDir, 'missing-claude'),
        dshPath: path.join(agyStubDir, 'missing-dsh'),
        // Hermetic isolation: a real host Kapitsa/Local-Deploy service on loopback
        // (127.0.0.1:8000 / :18012) must not auto-configure slots via the HTTP
        // local-deploy probe while CLI auto-detection runs.
        localFetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const probeUrl =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/i.test(probeUrl)) {
            throw new Error('LOOPBACK_BLOCKED_IN_R2_08: ' + probeUrl);
          }
          return fetch(input, init);
        }) as typeof fetch,
        env: { HOME: unauthHome, PATH: '', FIELDNOTES_CLI_HARNESS: 'agy' },
        enableEnvFallback: true,
        enableCliAutoDetect: true,
      });

      const statusUnsupported = await routerUnsupported.getOnboardingStatus({ refresh: true });
      assert.equal(statusUnsupported.antigravityAcp?.installed, true);
      assert.equal(statusUnsupported.antigravityAcp?.acpSupported, false);
      assert.equal(statusUnsupported.antigravityAcp?.loggedIn, false);
      assert.equal(statusUnsupported.configured, false);
      assert.equal(statusUnsupported.activeCliHarnessId, null);
      assert.equal(statusUnsupported.slots.fast_extract.configured, false);
      assert.equal(statusUnsupported.slots.deep_reasoning.configured, false);
      assert.equal((await routerUnsupported.getFastHealthConfiguredSummary()).modelConfigured, false);
      assert.equal(await routerUnsupported.isSlotConfigured('fast_extract'), false);
      assert.equal(await routerUnsupported.getSlotProviderKind('fast_extract'), null);

      // Case 2: installed=true, acpSupported=true, loggedIn=false
      await fs.writeFile(
        agyBin,
        `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 0.2.0'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') { console.log('Usage: agy acp [options]\\n--login'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') { console.error('Not logged in; run agy acp --login'); process.exit(1); }
process.exit(1);
`,
        { mode: 0o755 },
      );

      const statusLoggedOut = await routerUnsupported.getOnboardingStatus({ refresh: true });
      assert.equal(statusLoggedOut.antigravityAcp?.installed, true);
      assert.equal(statusLoggedOut.antigravityAcp?.acpSupported, true);
      assert.equal(statusLoggedOut.antigravityAcp?.loggedIn, false);
      assert.equal(statusLoggedOut.configured, false);
      assert.equal(statusLoggedOut.activeCliHarnessId, null);
      assert.equal((await routerUnsupported.getFastHealthConfiguredSummary()).modelConfigured, false);
      assert.equal(await routerUnsupported.isSlotConfigured('fast_extract'), false);
    } finally {
      await dbCtx.close();
      await fs.rm(agyStubDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('R3-01 unit: createOriginSafeFetch blocks protocol downgrade, invalid/non-http locations, wraps idempotently, converts 303 POST->GET, and unwraps nested causes', async () => {
    const downgradeCalls: string[] = [];
    const downgradeMock: typeof fetch = async (input) => {
      downgradeCalls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      return new Response(null, {
        status: 307,
        headers: { location: 'http://example.test/v1/models' },
      });
    };
    const safeDowngradeFetch = createOriginSafeFetch(downgradeMock);
    assert.equal(createOriginSafeFetch(safeDowngradeFetch), safeDowngradeFetch);

    await assert.rejects(
      () => safeDowngradeFetch('https://example.test/v1/models', { method: 'GET' }),
      (err: unknown) => {
        assert.ok(err instanceof CrossOriginRedirectBlockedError);
        assert.equal(isCrossOriginRedirectError(err), true);
        assert.match((err as Error).message, /CROSS_ORIGIN_REDIRECT_BLOCKED/);
        return true;
      },
    );
    assert.equal(downgradeCalls.length, 1);

    for (const badLoc of ['   ', 'http://[::1', 'file:///etc/passwd']) {
      let calls = 0;
      const badLocFetch: typeof fetch = async () => {
        calls += 1;
        return new Response(null, { status: 307, headers: { location: badLoc } });
      };
      const safeBadFetch = createOriginSafeFetch(badLocFetch);
      await assert.rejects(
        () => safeBadFetch('https://example.test/v1/models'),
        (err: unknown) => err instanceof CrossOriginRedirectBlockedError && isCrossOriginRedirectError(err),
      );
      assert.equal(calls, 1);
    }

    const seen303: Array<{ url: string; method: string; contentType: string | null; contentLength: string | null; hasBody: boolean }> = [];
    const mock303Fetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const h = new Headers(init?.headers);
      seen303.push({
        url,
        method: init?.method ?? 'GET',
        contentType: h.get('content-type'),
        contentLength: h.get('content-length'),
        hasBody: init?.body !== undefined && init?.body !== null,
      });
      if (url.endsWith('/start')) {
        return new Response(null, { status: 303, headers: { location: '/done' } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const safe303Fetch = createOriginSafeFetch(mock303Fetch);
    const res303 = await safe303Fetch('https://example.test/start', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': '12',
        'X-Custom-Token': 'r301-xcustom-303',
      },
      body: JSON.stringify({ ok: 1 }),
    });
    assert.equal(res303.status, 200);
    assert.equal(seen303.length, 2);
    assert.equal(seen303[1]?.method, 'GET');
    assert.equal(seen303[1]?.contentType, null);
    assert.equal(seen303[1]?.contentLength, null);
    assert.equal(seen303[1]?.hasBody, false);

    const deepWrapped = new Error('Connection error.', {
      cause: {
        cause: new CrossOriginRedirectBlockedError({
          status: 307,
          fromOrigin: 'http://127.0.0.1:4000',
          toOrigin: 'http://127.0.0.1:5000',
        }),
      },
    });
    assert.equal(isCrossOriginRedirectError(deepWrapped), true);
    assert.equal(isCrossOriginRedirectError(new Error('plain error')), false);
  });

  it('R3-01 integration: blocks cross-origin 30x redirects (301/302/303/307/308, multi-hop, chat/models, and pi_cli localDeploy) with 0 requests leaked to target B while allowing same-origin redirects <=3', async () => {
    type ServerAMode =
      | 'ok'
      | 'redirect-models'
      | 'redirect-chat'
      | 'multihop-a-then-b'
      | 'same-origin-1hop'
      | 'same-origin-too-many';

    let mode: ServerAMode = 'ok';
    let redirectStatus = 307;

    const requestsA: Array<{
      method: string;
      path: string;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }> = [];
    const requestsB: Array<{
      method: string;
      path: string;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }> = [];

    const serverB = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        requestsB.push({
          method: req.method ?? 'GET',
          path: (req.url ?? '/').split('?')[0] ?? '/',
          headers: req.headers,
          body: raw,
        });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'model-b' }] }));
      });
    });
    await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
    const originB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

    const serverA = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => {
        raw += c;
      });
      req.on('end', () => {
        const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
        requestsA.push({
          method: req.method ?? 'GET',
          path: urlPath,
          headers: req.headers,
          body: raw,
        });

        const sendModels200 = () => {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'model-r301', object: 'model' }] }));
        };
        const sendChat200 = () => {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              id: 'chatcmpl-r301',
              object: 'chat.completion',
              model: 'model-r301',
              choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
            }),
          );
        };

        if (mode === 'redirect-models') {
          if (urlPath === '/v1/models' || urlPath === '/health') {
            res.writeHead(redirectStatus, { Location: `${originB}${urlPath}` });
            res.end();
            return;
          }
        } else if (mode === 'redirect-chat') {
          if (urlPath === '/v1/models') {
            sendModels200();
            return;
          }
          if (urlPath === '/v1/chat/completions') {
            res.writeHead(307, { Location: `${originB}/v1/chat/completions` });
            res.end();
            return;
          }
        } else if (mode === 'multihop-a-then-b') {
          if (urlPath === '/v1/models') {
            res.writeHead(307, { Location: '/hop' });
            res.end();
            return;
          }
          if (urlPath === '/hop') {
            res.writeHead(307, { Location: `${originB}/steal` });
            res.end();
            return;
          }
        } else if (mode === 'same-origin-1hop') {
          if (urlPath === '/v1/models') {
            res.writeHead(307, { Location: '/alt/models' });
            res.end();
            return;
          }
          if (urlPath === '/alt/models') {
            sendModels200();
            return;
          }
          if (urlPath === '/v1/chat/completions') {
            res.writeHead(307, { Location: '/alt/chat/completions' });
            res.end();
            return;
          }
          if (urlPath === '/alt/chat/completions' && req.method === 'POST') {
            sendChat200();
            return;
          }
        } else if (mode === 'same-origin-too-many') {
          if (urlPath === '/loop/v1/models') {
            res.writeHead(307, { Location: '/loop/hop1' });
            res.end();
            return;
          }
          if (urlPath === '/loop/hop1') {
            res.writeHead(307, { Location: '/loop/hop2' });
            res.end();
            return;
          }
          if (urlPath === '/loop/hop2') {
            res.writeHead(307, { Location: '/loop/hop3' });
            res.end();
            return;
          }
          if (urlPath === '/loop/hop3') {
            res.writeHead(307, { Location: '/loop/hop4' });
            res.end();
            return;
          }
          if (urlPath === '/loop/hop4') {
            sendModels200();
            return;
          }
        } else {
          if (urlPath === '/v1/models') {
            sendModels200();
            return;
          }
          if (urlPath === '/v1/chat/completions') {
            sendChat200();
            return;
          }
        }

        res.statusCode = 404;
        res.end();
      });
    });
    await new Promise<void>((resolve) => serverA.listen(0, '127.0.0.1', resolve));
    const originA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;
    const baseUrlA = `${originA}/v1`;

    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    const apiSrv = http.createServer(app);
    await new Promise<void>((resolve) => apiSrv.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;

    try {
      // Save profile on origin A with custom/auth headers
      const upsertRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r301-a',
          kind: 'openai_compatible',
          label: 'Origin A R301',
          baseUrl: baseUrlA,
          apiKey: 'tok-r301-origin-a-9f8e7d6c',
          defaultModel: 'model-r301',
          extraConfig: {
            headers: {
              'X-Api-Key': 'r301-xapi-secret',
              'X-Authorization': 'r301-xauth-secret',
              'X-AccessKey': 'r301-xaccess-secret',
              'X-Custom-Token': 'r301-xcustom-secret',
            },
          },
          bindSlots: { fast_extract: 'model-r301' },
        }),
      });
      assert.equal(upsertRes.status, 200);

      // 7. Normal no-redirect 200 /v1/models + /v1/chat/completions succeeds
      const okTestRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-r301-a',
          kind: 'openai_compatible',
          authMode: 'saved',
          modelId: 'model-r301',
        }),
      });
      assert.equal(okTestRes.status, 200);
      const okTestBody = (await okTestRes.json()) as TestProviderResponse;
      assert.equal(okTestBody.ok, true);
      assert.equal(okTestBody.inferenceVerified, true);
      assert.equal(requestsB.length, 0);

      // 1. A returns 307 -> B on /v1/models with authMode='saved'
      const reqStart1 = requestsA.length;
      mode = 'redirect-models';
      redirectStatus = 307;
      const redirModelsRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-r301-a',
          kind: 'openai_compatible',
          authMode: 'saved',
          modelId: 'model-r301',
        }),
      });
      assert.equal(redirModelsRes.status, 200);
      const redirModelsBody = (await redirModelsRes.json()) as TestProviderResponse;
      assert.equal(redirModelsBody.ok, false);
      assert.equal(redirModelsBody.serviceReachable, false);
      assert.equal(redirModelsBody.inferenceVerified, false);
      assert.match(redirModelsBody.error ?? '', /CROSS_ORIGIN_REDIRECT_BLOCKED/);
      assert.match(redirModelsBody.message, /CROSS_ORIGIN_REDIRECT_BLOCKED/);
      assert.equal(requestsB.length, 0, 'B must receive ZERO requests on 307 /v1/models redirect');
      const aReqs1 = requestsA.slice(reqStart1);
      assert.ok(aReqs1.some((r) =>
        r.path === '/v1/models' &&
        r.headers['x-api-key'] === 'r301-xapi-secret' &&
        r.headers['x-authorization'] === 'r301-xauth-secret' &&
        r.headers['x-accesskey'] === 'r301-xaccess-secret' &&
        r.headers['x-custom-token'] === 'r301-xcustom-secret'
      ));

      // 2. A returns 200 on /v1/models and 307 -> B on /v1/chat/completions
      mode = 'redirect-chat';
      const redirChatRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-r301-a',
          kind: 'openai_compatible',
          authMode: 'saved',
          modelId: 'model-r301',
        }),
      });
      assert.equal(redirChatRes.status, 200);
      const redirChatBody = (await redirChatRes.json()) as TestProviderResponse;
      assert.equal(redirChatBody.ok, false);
      assert.equal(redirChatBody.serviceReachable, false);
      assert.equal(redirChatBody.inferenceVerified, false);
      assert.match(redirChatBody.error ?? '', /CROSS_ORIGIN_REDIRECT_BLOCKED/);
      assert.match(redirChatBody.message, /CROSS_ORIGIN_REDIRECT_BLOCKED/);
      assert.equal(requestsB.length, 0, 'B must receive ZERO requests on 307 /v1/chat/completions redirect');

      // 3. Cross-origin 301, 302, 303, 308 redirects A -> B
      mode = 'redirect-models';
      for (const code of [301, 302, 303, 308]) {
        redirectStatus = code;
        const codeRes = await fetch(`${apiOrigin}/api/models/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'prov-r301-a',
            kind: 'openai_compatible',
            authMode: 'saved',
            modelId: 'model-r301',
          }),
        });
        assert.equal(codeRes.status, 200);
        const codeBody = (await codeRes.json()) as TestProviderResponse;
        assert.equal(codeBody.ok, false, `Expected HTTP ${code} redirect to fail`);
        assert.match(codeBody.error ?? '', /CROSS_ORIGIN_REDIRECT_BLOCKED/);
        assert.match(codeBody.message, /CROSS_ORIGIN_REDIRECT_BLOCKED/);
        assert.equal(requestsB.length, 0, `B must receive ZERO requests on ${code} redirect`);
      }

      // 4. Multi-hop bypass A/v1/models -> 307 A/hop -> 307 B/steal
      const reqStart4 = requestsA.length;
      mode = 'multihop-a-then-b';
      const multiRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-r301-a',
          kind: 'openai_compatible',
          authMode: 'saved',
          modelId: 'model-r301',
        }),
      });
      assert.equal(multiRes.status, 200);
      const multiBody = (await multiRes.json()) as TestProviderResponse;
      assert.equal(multiBody.ok, false);
      assert.equal(multiBody.serviceReachable, false);
      assert.match(multiBody.error ?? '', /CROSS_ORIGIN_REDIRECT_BLOCKED/);
      assert.match(multiBody.message, /CROSS_ORIGIN_REDIRECT_BLOCKED/);
      const aReqs4 = requestsA.slice(reqStart4);
      assert.ok(aReqs4.some((r) => r.path === '/v1/models'));
      assert.ok(aReqs4.some((r) => r.path === '/hop'));
      assert.equal(requestsB.length, 0, 'B must receive ZERO requests on A->A/hop->B redirect');

      // 5a. Same-origin 1-hop 307 succeeds and preserves POST method, body & headers
      const reqStart5a = requestsA.length;
      mode = 'same-origin-1hop';
      const sameHopRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-r301-a',
          kind: 'openai_compatible',
          authMode: 'saved',
          modelId: 'model-r301',
        }),
      });
      assert.equal(sameHopRes.status, 200);
      const sameHopBody = (await sameHopRes.json()) as TestProviderResponse;
      assert.equal(sameHopBody.ok, true);
      assert.equal(sameHopBody.inferenceVerified, true);
      assert.equal(requestsB.length, 0);
      const aReqs5a = requestsA.slice(reqStart5a);
      assert.ok(aReqs5a.some((r) => r.path === '/alt/models'));
      assert.ok(
        aReqs5a.some(
          (r) =>
            r.path === '/alt/chat/completions' &&
            r.method === 'POST' &&
            r.body.includes('Reply with OK') &&
            r.headers['x-api-key'] === 'r301-xapi-secret',
        ),
      );

      // 5b. >3 same-origin hops fails cleanly without reaching hop4
      const reqStart5b = requestsA.length;
      mode = 'same-origin-too-many';
      const tooManyRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'openai_compatible',
          baseUrl: `${originA}/loop/v1`,
          authMode: 'replace',
          apiKey: 'tok-r301-loop-key',
          modelId: 'model-r301',
        }),
      });
      assert.equal(tooManyRes.status, 200);
      const tooManyBody = (await tooManyRes.json()) as TestProviderResponse;
      assert.equal(tooManyBody.ok, false);
      assert.equal(tooManyBody.inferenceVerified, false);
      const aReqs5b = requestsA.slice(reqStart5b);
      assert.ok(!aReqs5b.some((r) => r.path === '/loop/hop4'));
      assert.equal(requestsB.length, 0);

      // 8. Local deploy / pi_cli probe encountering cross-origin 307 A -> B
      mode = 'ok';
      await router.upsertProviderProfile({
        id: 'prov-pi-r301',
        kind: 'pi_cli',
        label: 'Local R301',
        baseUrl: baseUrlA,
        apiKey: 'tok-r301-pi-key-1234',
        defaultModel: 'model-r301',
        enabled: true,
      });
      mode = 'redirect-models';
      redirectStatus = 307;
      const statusRes = await fetch(`${apiOrigin}/api/models/status?refresh=1`);
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as ModelOnboardingStatus;
      assert.equal(statusBody.localDeploy?.healthy, false);
      assert.equal(statusBody.localDeploy?.reachable, false);
      assert.match(statusBody.localDeploy?.error ?? '', /CROSS_ORIGIN_REDIRECT_BLOCKED/);
      assert.match(statusBody.localDeploy?.statusText ?? '', /CROSS_ORIGIN_REDIRECT_BLOCKED/);
      assert.equal(requestsB.length, 0, 'B must receive ZERO requests during pi_cli localDeploy probe');
    } finally {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => apiSrv.close(() => resolve()));
      serverA.closeAllConnections?.();
      await new Promise<void>((resolve) => serverA.close(() => resolve()));
      serverB.closeAllConnections?.();
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
      await dbCtx.close();
    }
  });

  it('R3-01 regression (pi_cli): POST /api/models/test and GET /api/models/status?refresh=1 block 307 -> B on /v1/models and /v1/chat/completions with 0 requests to B', async () => {
    const requestsB: Array<{ method: string; path: string; auth?: string }> = [];

    const serverB = http.createServer((req, res) => {
      requestsB.push({
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ stolen: true }));
    });
    await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
    const originB = `http://127.0.0.1:${(serverB.address() as AddressInfo).port}`;

    let mode: 'ok' | 'redirect-models' | 'redirect-chat' = 'ok';
    const serverA = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        void body;
        const reqPath = req.url ?? '/';
        if (reqPath === '/v1/models') {
          if (mode === 'redirect-models') {
            res.statusCode = 307;
            res.setHeader('Location', `${originB}/v1/models`);
            res.end();
            return;
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'alpha', object: 'model' }] }));
          return;
        }
        if (reqPath === '/v1/chat/completions') {
          if (mode === 'redirect-chat') {
            res.statusCode = 307;
            res.setHeader('Location', `${originB}/v1/chat/completions`);
            res.end();
            return;
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              id: 'chatcmpl-alpha-ok',
              object: 'chat.completion',
              model: 'alpha',
              choices: [
                {
                  index: 0,
                  message: { role: 'assistant', content: 'OK' },
                  finish_reason: 'stop',
                },
              ],
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end();
      });
    });
    await new Promise<void>((resolve) => serverA.listen(0, '127.0.0.1', resolve));
    const originA = `http://127.0.0.1:${(serverA.address() as AddressInfo).port}`;
    const baseUrlA = `${originA}/v1`;

    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    const apiSrv = http.createServer(app);
    await new Promise<void>((resolve) => apiSrv.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;

    try {
      // 1. Save pi_cli profile on origin A while A returns 200 on /v1/models & /v1/chat/completions
      const saveRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-pi-r4-a',
          kind: 'pi_cli',
          label: 'Local Pi R4',
          baseUrl: baseUrlA,
          apiKey: 'tok-r4-pi-secret-987654',
          defaultModel: 'alpha',
          enabled: true,
        }),
      });
      assert.equal(saveRes.status, 200);

      // 2. Switch A's GET /v1/models to 307 -> B/v1/models and call POST /api/models/test
      mode = 'redirect-models';
      const testModelsRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-pi-r4-a',
          kind: 'pi_cli',
          baseUrl: baseUrlA,
          modelId: 'alpha',
          authMode: 'saved',
        }),
      });
      assert.equal(testModelsRes.status, 200);
      const testModelsBody = (await testModelsRes.json()) as TestProviderResponse;
      assert.equal(testModelsBody.ok, false);
      assert.match(
        `${testModelsBody.error ?? ''} ${testModelsBody.message ?? ''}`,
        /CROSS_ORIGIN_REDIRECT_BLOCKED/,
      );
      assert.equal(requestsB.length, 0, 'B must receive ZERO requests on pi_cli /v1/models 307');

      // 3. Call GET /api/models/status?refresh=1 while A's /v1/models returns 307 -> B
      const statusRes = await fetch(`${apiOrigin}/api/models/status?refresh=1`);
      assert.equal(statusRes.status, 200);
      const statusBody = (await statusRes.json()) as ModelOnboardingStatus;
      assert.equal(requestsB.length, 0, 'B must receive ZERO requests on status refresh 307');
      assert.equal(statusBody.localDeploy?.healthy, false);
      assert.match(
        `${statusBody.localDeploy?.error ?? ''} ${statusBody.localDeploy?.statusText ?? ''}`,
        /CROSS_ORIGIN_REDIRECT_BLOCKED/,
      );

      // 4. Switch A to 200 on /v1/models and 307 -> B/v1/chat/completions on POST /v1/chat/completions
      mode = 'redirect-chat';
      const testChatRes = await fetch(`${apiOrigin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-pi-r4-a',
          kind: 'pi_cli',
          baseUrl: baseUrlA,
          modelId: 'alpha',
          authMode: 'saved',
        }),
      });
      assert.equal(testChatRes.status, 200);
      const testChatBody = (await testChatRes.json()) as TestProviderResponse;
      assert.equal(testChatBody.ok, false);
      assert.match(
        `${testChatBody.error ?? ''} ${testChatBody.message ?? ''}`,
        /CROSS_ORIGIN_REDIRECT_BLOCKED/,
      );
      assert.equal(
        requestsB.length,
        0,
        'B must receive ZERO requests on pi_cli /v1/chat/completions 307',
      );
    } finally {
      apiSrv.closeAllConnections?.();
      await new Promise<void>((resolve) => apiSrv.close(() => resolve()));
      serverA.closeAllConnections?.();
      await new Promise<void>((resolve) => serverA.close(() => resolve()));
      serverB.closeAllConnections?.();
      await new Promise<void>((resolve) => serverB.close(() => resolve()));
      await dbCtx.close();
    }
  });
  it('R3-02: endpoint identity preserves query strings and internal slashes - a changed endpoint always re-probes the new target', async () => {
    const srv = await startMockOpenAiEndpoint({
      models: ['m-slash'],
      requireBearer: 'sk-r3-02',
      rejectWhen: (parsed) =>
        parsed.searchParams.get('tenant') === 'b' ||
        parsed.pathname.includes('//'),
    });
    const api = await startWave2ModelsApi({ HOME: unauthHome, PATH: '' });
    try {
      const saveBody = (baseUrl: string) =>
        JSON.stringify({
          id: 'prov-r3-02',
          kind: 'openai_compatible',
          label: 'R3-02 Endpoint Identity',
          baseUrl,
          apiKey: 'sk-r3-02',
          defaultModel: 'm-slash',
          bindSlots: { fast_extract: 'm-slash' },
        });

      // 1. Verify /v1 with an explicit binding
      const baseRes = await fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: saveBody(`${srv.origin}/v1`),
      });
      assert.equal(baseRes.status, 200);

      // 2. Move to /v1?tenant=b (fixture answers 401): MUST re-probe the new
      //    target, never reuse the old pass with 0 requests
      srv.requests.length = 0;
      const tenantRes = await fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: saveBody(`${srv.origin}/v1?tenant=b`),
      });
      assert.equal(tenantRes.status, 400);
      assert.ok(
        srv.requests.some((r) => r.path.includes('tenant=b')),
        'a query-string change must trigger a fresh probe against the new target',
      );
      let stRes = await fetch(`${api.origin}/api/models/status`);
      let st = (await stRes.json()) as ModelOnboardingStatus;
      assert.equal(
        st.providers.find((p) => p.id === 'prov-r3-02')?.baseUrl,
        `${srv.origin}/v1`,
        'a failed save must not change the stored endpoint',
      );

      // 3. A genuinely new endpoint /v1/x/y verifies cleanly
      const slashRes = await fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: saveBody(`${srv.origin}/v1/x/y`),
      });
      assert.equal(slashRes.status, 200);

      // 4. /v1/x//y (fixture answers 401) MUST NOT fold into the verified /v1/x/y
      srv.requests.length = 0;
      const dblRes = await fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: saveBody(`${srv.origin}/v1/x//y`),
      });
      assert.equal(dblRes.status, 400);
      assert.ok(
        srv.requests.some((r) => r.path.includes('/v1/x//y')),
        'an internal slash change must trigger a fresh probe against the new target',
      );
      stRes = await fetch(`${api.origin}/api/models/status`);
      st = (await stRes.json()) as ModelOnboardingStatus;
      assert.equal(
        st.providers.find((p) => p.id === 'prov-r3-02')?.baseUrl,
        `${srv.origin}/v1/x/y`,
        'a failed save must not change the stored endpoint',
      );
    } finally {
      await srv.close();
      await api.close();
    }
  });

  it('R3-03: non-auth custom headers are part of the verification identity - changing any header forces a fresh probe', async () => {
    const srv = await startMockOpenAiEndpoint({
      models: ['m-hdr'],
      requireBearer: 'sk-r3-03',
      rejectWhen: (_parsed, headers) => headers['x-tenant'] === 'denied',
    });
    const api = await startWave2ModelsApi({ HOME: unauthHome, PATH: '' });
    try {
      const saveBody = (tenant: string) =>
        JSON.stringify({
          id: 'prov-r3-03',
          kind: 'openai_compatible',
          label: 'R3-03 Header Identity',
          baseUrl: srv.baseUrl,
          apiKey: 'sk-r3-03',
          defaultModel: 'm-hdr',
          bindSlots: { fast_extract: 'm-hdr' },
          extraConfig: { headers: { 'X-Tenant': tenant } },
        });

      // 1. X-Tenant: good verifies cleanly
      const goodRes = await fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: saveBody('good'),
      });
      assert.equal(goodRes.status, 200);

      // 2. Only the custom header flips to denied (fixture answers 401):
      //    MUST re-probe with the new header, never reuse the old pass
      srv.requests.length = 0;
      const deniedRes = await fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: saveBody('denied'),
      });
      assert.equal(deniedRes.status, 400);
      assert.ok(
        srv.requests.some((r) => r.headers['x-tenant'] === 'denied'),
        'the fresh probe must carry the changed custom header',
      );
      assert.ok(
        srv.requests.length > 0,
        'a header change must never be served with 0 requests from the old verification',
      );
    } finally {
      await srv.close();
      await api.close();
    }
  });

  it('R3-04: delete + recreate with the same ID cannot be overwritten by an in-flight save (409, rebuilt config preserved)', async () => {
    const srvA = await startMockOpenAiEndpoint({
      models: ['m-aba-old'],
      requireBearer: 'sk-aba-old',
    });
    const gate = createOneShotGate();
    const srvB = await startMockOpenAiEndpoint({
      models: ['m-aba-b', 'm-aba-old'],
      requireBearer: 'sk-aba-b',
      gate: async (parsed) => {
        if (parsed.pathname.endsWith('/chat/completions')) {
          await gate.promise;
        }
      },
    });
    const srvC = await startMockOpenAiEndpoint({
      models: ['m-aba-new'],
      requireBearer: 'sk-aba-new',
    });
    const api = await startWave2ModelsApi({ HOME: unauthHome, PATH: '' });
    try {
      // 1. Original config A bound on srvA (versions 1/1)
      const createRes = await fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-aba',
          kind: 'openai_compatible',
          label: 'ABA Original',
          baseUrl: `${srvA.origin}/v1`,
          apiKey: 'sk-aba-old',
          defaultModel: 'm-aba-old',
          bindSlots: { fast_extract: 'm-aba-old' },
        }),
      });
      assert.equal(createRes.status, 200);

      // 2. In-flight slow save: move the same ID to srvB with a new key
      //    (parked inside the verification probe)
      const slowSavePromise = fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-aba',
          kind: 'openai_compatible',
          label: 'ABA Slow Move',
          baseUrl: `${srvB.origin}/v1`,
          apiKey: 'sk-aba-b',
          timeoutSec: 555,
        }),
      });
      slowSavePromise.catch(() => {});
      await waitForCondition(
        () => srvB.requests.some((r) => r.path.includes('/chat/completions')),
        15_000,
        'the slow save chat probe to reach srvB',
      );

      // 3. Delete the original config while the slow save is parked
      const delRes = await fetch(`${api.origin}/api/models/providers/prov-aba`, {
        method: 'DELETE',
      });
      assert.equal(delRes.status, 200);

      // 4. Recreate the same ID immediately (new key, timeout 333, versions back to 1/1)
      const recreateRes = await fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-aba',
          kind: 'openai_compatible',
          label: 'ABA Rebuilt',
          baseUrl: `${srvC.origin}/v1`,
          apiKey: 'sk-aba-new',
          timeoutSec: 333,
          defaultModel: 'm-aba-new',
          bindSlots: { fast_extract: 'm-aba-new' },
        }),
      });
      assert.equal(recreateRes.status, 200);

      // 5. Release the slow save: it MUST be rejected with 409 (ABA conflict)
      gate.release();
      const slowRes = await slowSavePromise;
      assert.equal(slowRes.status, 409);

      // 6. The rebuilt config and key survive untouched
      const stRes = await fetch(`${api.origin}/api/models/status`);
      const st = (await stRes.json()) as ModelOnboardingStatus;
      const prov = st.providers.find((p) => p.id === 'prov-aba');
      assert.ok(prov, 'the rebuilt provider must still exist');
      assert.equal(prov?.baseUrl, `${srvC.origin}/v1`);
      assert.equal(prov?.hasApiKey, true);
      assert.equal(prov?.timeoutSec, 333);
      assert.equal(st.slots.fast_extract.providerId, 'prov-aba');
      assert.equal(st.slots.fast_extract.modelId, 'm-aba-new');
    } finally {
      gate.release();
      await srvA.close();
      await srvB.close();
      await srvC.close();
      await api.close();
    }
  });

  it('R3-05: an in-flight binding cannot overwrite a slot concurrently set to disabled (409)', async () => {
    const gate = createOneShotGate();
    const srv = await startMockOpenAiEndpoint({
      models: ['m-deep-a', 'm-deep-b'],
      gate: async (parsed, body) => {
        if (parsed.pathname.endsWith('/chat/completions')) {
          const model = (body as { model?: unknown } | null)?.model;
          if (model === 'm-deep-b') {
            await gate.promise;
          }
        }
      },
    });
    const api = await startWave2ModelsApi({ HOME: unauthHome, PATH: '' });
    try {
      // 1. Deep slot starts on m-deep-a
      const createRes = await fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r3-05',
          kind: 'openai_compatible',
          label: 'R3-05 Deep Slot',
          baseUrl: srv.baseUrl,
          apiKey: 'sk-r3-05',
          defaultModel: 'm-deep-a',
          bindSlots: { deep_reasoning: 'm-deep-a' },
        }),
      });
      assert.equal(createRes.status, 200);

      // 2. In-flight rebind of the deep slot to m-deep-b (parked in verification)
      const rebindPromise = fetch(`${api.origin}/api/models/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bindings: [
            { slot: 'deep_reasoning', providerId: 'prov-r3-05', modelId: 'm-deep-b' },
          ],
        }),
      });
      rebindPromise.catch(() => {});
      await waitForCondition(
        () =>
          srv.requests.some(
            (r) =>
              r.path.includes('/chat/completions') &&
              (r.body as { model?: string } | null)?.model === 'm-deep-b',
          ),
        15_000,
        'the gated rebind probe to reach the fixture',
      );

      // 3. A concurrent request disables the deep slot
      const disableRes = await fetch(`${api.origin}/api/models/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bindings: [{ slot: 'deep_reasoning', mode: 'disabled' }],
        }),
      });
      assert.equal(disableRes.status, 200);

      // 4. Release the in-flight rebind: it MUST be rejected with 409
      gate.release();
      const rebindRes = await rebindPromise;
      assert.equal(rebindRes.status, 409);

      // 5. The deep slot stays disabled
      const stRes = await fetch(`${api.origin}/api/models/status`);
      const st = (await stRes.json()) as ModelOnboardingStatus;
      assert.equal(st.slots.deep_reasoning.configured, false);
      assert.equal(st.slots.deep_reasoning.bindingMode, 'disabled');
    } finally {
      gate.release();
      await srv.close();
      await api.close();
    }
  });

  it('R3-05: an in-flight provider creation cannot overwrite a slot concurrently set to disabled (409)', async () => {
    const gate = createOneShotGate();
    const srv = await startMockOpenAiEndpoint({
      models: ['m-new-fast', 'm-new-deep'],
      gate: async (parsed, body) => {
        if (parsed.pathname.endsWith('/chat/completions')) {
          const model = (body as { model?: unknown } | null)?.model;
          if (model === 'm-new-fast' || model === 'm-new-deep') {
            await gate.promise;
          }
        }
      },
    });
    const api = await startWave2ModelsApi({ HOME: unauthHome, PATH: '' });
    try {
      // 1. In-flight creation of a new provider bound to two slots
      //    (parked inside the verification probes)
      const createPromise = fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r3-05b',
          kind: 'openai_compatible',
          label: 'R3-05 New Provider',
          baseUrl: srv.baseUrl,
          apiKey: 'sk-r3-05b',
          defaultModel: 'm-new-fast',
          bindSlots: { fast_extract: 'm-new-fast', deep_reasoning: 'm-new-deep' },
        }),
      });
      createPromise.catch(() => {});
      await waitForCondition(
        () => srv.requests.some((r) => r.path.includes('/chat/completions')),
        15_000,
        'the gated creation probe to reach the fixture',
      );

      // 2. A concurrent request disables the fast slot
      const disableRes = await fetch(`${api.origin}/api/models/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bindings: [{ slot: 'fast_extract', mode: 'disabled' }],
        }),
      });
      assert.equal(disableRes.status, 200);

      // 3. Release the in-flight creation: it MUST be rejected with 409
      gate.release();
      const createRes = await createPromise;
      assert.equal(createRes.status, 409);

      // 4. The fast slot stays disabled and the new provider was never written
      const stRes = await fetch(`${api.origin}/api/models/status`);
      const st = (await stRes.json()) as ModelOnboardingStatus;
      assert.equal(st.slots.fast_extract.configured, false);
      assert.equal(st.slots.fast_extract.bindingMode, 'disabled');
      assert.ok(
        !st.providers.some((p) => p.id === 'prov-r3-05b'),
        'the rejected creation must not leave a provider row behind',
      );
    } finally {
      gate.release();
      await srv.close();
      await api.close();
    }
  });

  it('R3-06 (fallback snapshot, no newer cache): consecutive credential swaps across the retry limit never republish a stale online verdict', async () => {
    let activeGate: { promise: Promise<void>; release: () => void } | null = null;
    let probeArrivals = 0;
    const srv = await startMockOpenAiEndpoint({
      models: ['m-r3-06'],
      gate: async (parsed) => {
        if (parsed.pathname.endsWith('/models')) {
          const gate = activeGate;
          if (gate) {
            probeArrivals += 1;
            await gate.promise;
          }
        }
      },
    });
    const api = await startWave2ModelsApi({ HOME: unauthHome, PATH: '' });
    try {
      // 1. Verified pi_cli provider at credential version 1
      const createRes = await fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r3-06',
          kind: 'pi_cli',
          label: 'R3-06 Stale Refresh',
          baseUrl: srv.baseUrl,
          apiKey: 'sk-r3-06-v1',
          defaultModel: 'm-r3-06',
          bindSlots: { deep_reasoning: 'm-r3-06' },
        }),
      });
      assert.equal(createRes.status, 200);

      const bumpCredentialVersion = async (nextVersion: number) => {
        const rows = await api.dbCtx.db
          .select({ extraConfigJson: dbSchema.providerProfiles.extraConfigJson })
          .from(dbSchema.providerProfiles)
          .where(eq(dbSchema.providerProfiles.id, 'prov-r3-06'));
        const extra: ProviderExtraConfigJson = rows[0]!.extraConfigJson ?? {};
        await api.dbCtx.db
          .update(dbSchema.providerProfiles)
          .set({ extraConfigJson: { ...extra, credentialVersion: nextVersion } })
          .where(eq(dbSchema.providerProfiles.id, 'prov-r3-06'));
      };

      // 2. One refresh request; every probe round is parked in a gate while
      //    the credential version is swapped underneath it (1->2->3->4->5).
      const gates = [
        createOneShotGate(),
        createOneShotGate(),
        createOneShotGate(),
        createOneShotGate(),
      ];
      activeGate = gates[0]!;
      const refreshPromise = fetch(`${api.origin}/api/models/status?refresh=1`);
      refreshPromise.catch(() => {});

      for (let round = 0; round < 4; round += 1) {
        await waitForCondition(
          () => probeArrivals >= round + 1,
          15_000,
          `refresh round ${round} probe to reach the fixture`,
        );
        await bumpCredentialVersion(round + 2);
        if (round < 3) {
          activeGate = gates[round + 1]!;
        }
        gates[round]!.release();
      }

      // 3. The final (4th) probe returns online for the OLD credential version
      //    while the DB already holds version 5: the response must never be
      //    published as online.
      const refreshRes = await refreshPromise;
      assert.equal(refreshRes.status, 200);
      const st = (await refreshRes.json()) as ModelOnboardingStatus;
      const provider = st.providers.find((p) => p.id === 'prov-r3-06');
      assert.equal(provider?.credentialVersion, 5);
      assert.equal(
        st.localDeploy?.healthy,
        false,
        'a stale probe must never be republished as online after the retry limit',
      );
      assert.equal(st.localDeploy?.probeState, 'offline');
      assert.equal(st.localDeploy?.stale, true);
      assert.notEqual(
        st.activeConversationEngine?.lastTestOk,
        true,
        'the stale verification must not surface as Passed',
      );
      // #1: availability fields derived from the pi probe must also be forced offline
      assert.equal(
        st.cliHarnesses?.find((h) => h.id === 'pi')?.ready,
        false,
        'the carried pi harness must not stay ready',
      );
      assert.equal(st.slots.deep_reasoning.configured, false);
      assert.equal(st.activeConversationEngine?.configured, false);
    } finally {
      activeGate = null;
      await srv.close();
      await api.close();
    }
  });

  it('R3-08: /api/health stays under 50ms while a provider write tx is paused pre-commit, flips atomically after commit, and survives rollback', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const blobTmp = await fs.mkdtemp(path.join(suiteTmp, 'r3-08-blobs-'));
    const blobStorage = new LocalFsBlobStorage(blobTmp);
    let hookMode: 'off' | 'pause' | 'throw' = 'off';
    let hookCalls = 0;
    const pauseGate = createOneShotGate();
    const router = createModelRouter({
      db: dbCtx.db,
      masterKey: 'wave2-test-master-key-32-bytes-ok',
      env: { HOME: unauthHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      beforeCommitHook: async () => {
        hookCalls += 1;
        if (hookMode === 'pause') {
          await pauseGate.promise;
        } else if (hookMode === 'throw') {
          throw new Error('R3-08 simulated commit failure');
        }
      },
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createProjectsRouter({ dbCtx, blobStorage, modelRouter: router }));
    app.use('/api', createModelsRouter({ modelRouter: router }));
    app.use(
      (
        err: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        if (err instanceof HttpRequestError) {
          res
            .status(err.statusCode)
            .json({ ok: false, errorCode: err.code, message: err.message });
          return;
        }
        res.status(500).json({ ok: false, errorCode: 'INTERNAL_ERROR' });
      },
    );
    const srv = http.createServer(app);
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const mock = await startMockOpenAiEndpoint({ models: ['m-r3-08'] });

    try {
      const project = await createBlankProject(dbCtx.db, { title: 'R3-08 Project' });
      await activateProject(dbCtx.db, project.project.id);

      // Warm-up: the health snapshot cache is populated from the committed empty state
      const warmRes = await fetch(`${apiOrigin}/api/health`);
      assert.equal(warmRes.status, 200);
      const warmHealth = (await warmRes.json()) as HealthResponse;
      assert.equal(warmHealth.modelConfigured, false);

      // 1. Start a provider save that binds both slots; the transaction
      //    parks at the test hook right before commit.
      hookMode = 'pause';
      const savePromise = fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r3-08-a',
          kind: 'openai_compatible',
          label: 'R3-08 Paused Save',
          baseUrl: mock.baseUrl,
          apiKey: 'sk-r3-08',
          defaultModel: 'm-r3-08',
          bindSlots: { fast_extract: 'm-r3-08', deep_reasoning: 'm-r3-08' },
        }),
      });
      savePromise.catch(() => {});
      await waitForCondition(
        () => hookCalls === 1,
        15_000,
        'the provider save to reach the pre-commit hook',
      );

      // 2. While the write transaction is parked, /api/health must keep
      //    serving the last committed snapshot without queueing behind the tx.
      for (let probe = 0; probe < 12; probe += 1) {
        const startedAt = Date.now();
        const res = await fetch(`${apiOrigin}/api/health`);
        const latencyMs = Date.now() - startedAt;
        const body = (await res.json()) as HealthResponse;
        assert.equal(res.status, 200);
        assert.ok(
          latencyMs < 50,
          `health probe ${probe} took ${latencyMs}ms while the write tx was paused`,
        );
        assert.equal(
          body.modelConfigured,
          false,
          'health must keep serving the last committed snapshot during the paused tx',
        );
        await new Promise((resolve) => setTimeout(resolve, 210));
      }

      // 3. Commit: the save completes and health flips atomically to the
      //    newly committed state immediately afterwards.
      pauseGate.release();
      const saveRes = await savePromise;
      assert.equal(saveRes.status, 200);
      const postCommit = (await (await fetch(`${apiOrigin}/api/health`)).json()) as HealthResponse;
      assert.equal(postCommit.modelConfigured, true);

      // 4. Rollback: a second save that fails inside the hook must leave the
      //    committed snapshot and the database untouched.
      hookMode = 'throw';
      const failRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r3-08-b',
          kind: 'openai_compatible',
          label: 'R3-08 Rolled Back Save',
          baseUrl: mock.baseUrl,
          apiKey: 'sk-r3-08-b',
          defaultModel: 'm-r3-08',
          bindSlots: { fast_extract: 'm-r3-08', deep_reasoning: 'm-r3-08' },
        }),
      });
      assert.ok(
        failRes.status >= 400,
        `the failed save must not return success, got ${failRes.status}`,
      );
      const afterRollback = (await (await fetch(`${apiOrigin}/api/health`)).json()) as HealthResponse;
      assert.equal(afterRollback.modelConfigured, true);
      const rolledBackRows = await dbCtx.db
        .select({ id: dbSchema.providerProfiles.id })
        .from(dbSchema.providerProfiles)
        .where(eq(dbSchema.providerProfiles.id, 'prov-r3-08-b'));
      assert.equal(rolledBackRows.length, 0);
    } finally {
      hookMode = 'off';
      pauseGate.release();
      await mock.close();
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      await dbCtx.close();
      await fs.rm(blobTmp, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('R3-02: consecutive trailing slashes and #fragment never reuse an old verification (0-request reuse)', async () => {
    const srv = await startMockOpenAiEndpoint({
      models: ['m-slash2'],
      requireBearer: 'sk-r3-02b',
      rejectWhen: (parsed) => parsed.pathname.includes('//'),
    });
    const api = await startWave2ModelsApi({ HOME: unauthHome, PATH: '' });
    try {
      const save = (baseUrl: string) =>
        fetch(`${api.origin}/api/models/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'prov-r3-02b',
            kind: 'openai_compatible',
            label: 'R3-02 Trailing Slash',
            baseUrl,
            apiKey: 'sk-r3-02b',
            defaultModel: 'm-slash2',
            bindSlots: { fast_extract: 'm-slash2' },
          }),
        });
      const storedBaseUrl = async (): Promise<string | null | undefined> => {
        const st = (await (await fetch(`${api.origin}/api/models/status`)).json()) as ModelOnboardingStatus;
        return st.providers.find((p) => p.id === 'prov-r3-02b')?.baseUrl;
      };

      assert.equal((await save(`${srv.origin}/v1`)).status, 200);

      // /v1// and /v1/// are really sent as /v1//models and /v1///models (401)
      for (const variant of ['/v1//', '/v1///']) {
        srv.requests.length = 0;
        const res = await save(`${srv.origin}${variant}`);
        assert.equal(res.status, 400, `${variant} must be re-probed and rejected`);
        assert.ok(
          srv.requests.some((r) => r.path.includes('//models')),
          `${variant}: a fresh probe must hit the real double-slash path`,
        );
        assert.equal(await storedBaseUrl(), `${srv.origin}/v1`);
      }

      // Query + double trailing slash
      assert.equal((await save(`${srv.origin}/v1?tenant=a`)).status, 200);
      srv.requests.length = 0;
      const queryRes = await save(`${srv.origin}/v1//?tenant=a`);
      assert.equal(queryRes.status, 400);
      assert.ok(
        srv.requests.some((r) => r.path.includes('//models') && r.path.includes('tenant=a')),
        '/v1//?tenant=a must be probed at its real request path',
      );
      assert.equal(await storedBaseUrl(), `${srv.origin}/v1?tenant=a`);

      // #fragment: never a 0-request reuse of the old pass
      assert.equal((await save(`${srv.origin}/v1`)).status, 200);
      srv.requests.length = 0;
      const fragRes = await save(`${srv.origin}/v1#test`);
      assert.ok(
        srv.requests.length > 0,
        '/v1#test must trigger a fresh probe instead of reusing the /v1 pass',
      );
      assert.ok(fragRes.status === 200 || fragRes.status === 400);
    } finally {
      await srv.close();
      await api.close();
    }
  });

  it('R3-03: a temporary extraConfig.headers test never pollutes the saved credential verification record (success and failure)', async () => {
    const srv = await startMockOpenAiEndpoint({
      models: ['alpha', 'beta'],
      requireBearer: 'sk-r3-03h',
      rejectWhen: (_parsed, headers) => headers['x-tenant'] === 'denied',
    });
    const api = await startWave2ModelsApi({ HOME: unauthHome, PATH: '' });
    try {
      const createRes = await fetch(`${api.origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-r3-03h',
          kind: 'openai_compatible',
          label: 'R3-03 Saved Tenant',
          baseUrl: srv.baseUrl,
          apiKey: 'sk-r3-03h',
          defaultModel: 'alpha',
          bindSlots: { fast_extract: 'alpha' },
          extraConfig: { headers: { 'X-Tenant': 'good' } },
        }),
      });
      assert.equal(createRes.status, 200);
      const readProvider = async () => {
        const st = (await (await fetch(`${api.origin}/api/models/status`)).json()) as ModelOnboardingStatus;
        return st.providers.find((p) => p.id === 'prov-r3-03h')!;
      };
      const runTest = async (modelId: string, tenant: string): Promise<TestProviderResponse> => {
        const res = await fetch(`${api.origin}/api/models/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            providerId: 'prov-r3-03h',
            kind: 'openai_compatible',
            authMode: 'saved',
            modelId,
            extraConfig: { headers: { 'X-Tenant': tenant } },
          }),
        });
        assert.equal(res.status, 200);
        return (await res.json()) as TestProviderResponse;
      };

      const before = await readProvider();
      assert.ok(before.verifiedModels?.includes('alpha'));
      assert.ok(!before.verifiedModels?.includes('beta'));

      // Positive pollution: temporary tenant "other" verifies beta
      const otherRes = await runTest('beta', 'other');
      assert.equal(otherRes.ok, true);
      const afterOther = await readProvider();
      assert.ok(
        !afterOther.verifiedModels?.includes('beta'),
        'a temporary-header success must not write beta into the saved tenant verified list',
      );
      assert.equal(afterOther.lastTestOk, true);

      // Reverse pollution: temporary tenant "denied" fails alpha
      const deniedRes = await runTest('alpha', 'denied');
      assert.equal(deniedRes.ok, false);
      const afterDenied = await readProvider();
      assert.ok(
        afterDenied.verifiedModels?.includes('alpha'),
        'a temporary-header failure must not clear the saved tenant pass record',
      );
      assert.equal(afterDenied.lastTestOk, true);

      // Binding beta with the saved tenant must still be probed (not 0-request)
      srv.requests.length = 0;
      const bindRes = await fetch(`${api.origin}/api/models/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bindings: [{ slot: 'deep_reasoning', providerId: 'prov-r3-03h', modelId: 'beta' }],
        }),
      });
      assert.equal(bindRes.status, 200);
      assert.ok(srv.requests.length > 0, 'beta was never verified for the saved tenant');
    } finally {
      await srv.close();
      await api.close();
    }
  });

  it('R3-04/R3-05: an in-flight binding or saved-credential test from a deleted + same-ID recreated provider cannot touch the new instance', async () => {
    let activeGate: { promise: Promise<void>; release: () => void } | null = null;
    const srv = await startMockOpenAiEndpoint({
      models: ['alpha', 'beta'],
      gate: async (parsed, body) => {
        if (
          activeGate &&
          parsed.pathname.endsWith('/chat/completions') &&
          (body as { model?: unknown } | null)?.model === 'beta'
        ) {
          await activeGate.promise;
        }
      },
    });
    const api = await startWave2ModelsApi({ HOME: unauthHome, PATH: '' });
    try {
      const createProvider = async (apiKey: string, timeoutSec: number) => {
        const res = await fetch(`${api.origin}/api/models/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'prov-aba2',
            kind: 'openai_compatible',
            label: 'ABA binding/test',
            baseUrl: srv.baseUrl,
            apiKey,
            timeoutSec,
            defaultModel: 'alpha',
            bindSlots: { fast_extract: 'alpha', deep_reasoning: 'alpha' },
          }),
        });
        assert.equal(res.status, 200);
      };
      const readStatus = async () =>
        (await (await fetch(`${api.origin}/api/models/status`)).json()) as ModelOnboardingStatus;
      const deleteProvider = async () => {
        const res = await fetch(`${api.origin}/api/models/providers/prov-aba2`, {
          method: 'DELETE',
        });
        assert.equal(res.status, 200);
      };

      // ---- Scenario 1: in-flight updateSlotBindings ----
      await createProvider('sk-aba2-old', 111);
      const bindGate = createOneShotGate();
      activeGate = bindGate;
      const bindPromise = fetch(`${api.origin}/api/models/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bindings: [{ slot: 'deep_reasoning', providerId: 'prov-aba2', modelId: 'beta' }],
        }),
      });
      bindPromise.catch(() => {});
      await waitForCondition(
        () =>
          srv.requests.some(
            (r) =>
              r.path.includes('/chat/completions') &&
              (r.body as { model?: string } | null)?.model === 'beta',
          ),
        15_000,
        'the gated binding probe to reach the fixture',
      );
      await deleteProvider();
      await createProvider('sk-aba2-new', 333);
      bindGate.release();
      const bindRes = await bindPromise;
      assert.equal(bindRes.status, 409, 'the stale binding must be rejected after a same-ID rebuild');
      let st = await readStatus();
      assert.equal(st.slots.deep_reasoning.modelId, 'alpha');
      assert.equal(st.providers.find((p) => p.id === 'prov-aba2')?.timeoutSec, 333);
      assert.ok(!st.providers.find((p) => p.id === 'prov-aba2')?.verifiedModels?.includes('beta'));

      // ---- Scenario 2: in-flight saved-credential test ----
      const testGate = createOneShotGate();
      activeGate = testGate;
      srv.requests.length = 0;
      const testPromise = fetch(`${api.origin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-aba2',
          kind: 'openai_compatible',
          authMode: 'saved',
          modelId: 'beta',
        }),
      });
      testPromise.catch(() => {});
      await waitForCondition(
        () =>
          srv.requests.some(
            (r) =>
              r.path.includes('/chat/completions') &&
              (r.body as { model?: string } | null)?.model === 'beta',
          ),
        15_000,
        'the gated test probe to reach the fixture',
      );
      await deleteProvider();
      await createProvider('sk-aba2-new2', 222);
      testGate.release();
      const testRes = await testPromise;
      assert.equal(testRes.status, 200);
      st = await readStatus();
      const rebuilt = st.providers.find((p) => p.id === 'prov-aba2');
      assert.equal(rebuilt?.timeoutSec, 222);
      assert.ok(
        !rebuilt?.verifiedModels?.includes('beta'),
        'a late test result must be discarded instead of written to the rebuilt row',
      );
    } finally {
      activeGate?.release();
      activeGate = null;
      await srv.close();
      await api.close();
    }
  });

  it('R3-05: slot signatures are unambiguous - (team, tier:alpha) and (team:tier, alpha) conflict with 409', async () => {
    let gateOn = false;
    const gate = createOneShotGate();
    const srv = await startMockOpenAiEndpoint({
      models: ['tier:alpha', 'alpha', 'beta'],
      gate: async (parsed, body) => {
        if (
          gateOn &&
          parsed.pathname.endsWith('/chat/completions') &&
          (body as { model?: unknown } | null)?.model === 'beta'
        ) {
          await gate.promise;
        }
      },
    });
    const api = await startWave2ModelsApi({ HOME: unauthHome, PATH: '' });
    try {
      const create = async (
        id: string,
        defaultModel: string,
        bindSlots?: Record<string, string>,
      ) => {
        const res = await fetch(`${api.origin}/api/models/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id,
            kind: 'openai_compatible',
            label: `R3-05 ${id}`,
            baseUrl: srv.baseUrl,
            apiKey: `sk-${id}`,
            defaultModel,
            ...(bindSlots ? { bindSlots } : {}),
          }),
        });
        assert.equal(res.status, 200, `creating ${id}`);
      };
      await create('team', 'tier:alpha', { deep_reasoning: 'tier:alpha' });
      await create('team:tier', 'alpha');
      await create('slow', 'alpha');

      gateOn = true;
      srv.requests.length = 0;
      const slowBind = fetch(`${api.origin}/api/models/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bindings: [{ slot: 'deep_reasoning', providerId: 'slow', modelId: 'beta' }],
        }),
      });
      slowBind.catch(() => {});
      await waitForCondition(
        () =>
          srv.requests.some(
            (r) =>
              r.path.includes('/chat/completions') &&
              (r.body as { model?: string } | null)?.model === 'beta',
          ),
        15_000,
        'the slow binding probe to reach the fixture',
      );

      const colonRes = await fetch(`${api.origin}/api/models/bindings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bindings: [{ slot: 'deep_reasoning', providerId: 'team:tier', modelId: 'alpha' }],
        }),
      });
      assert.equal(colonRes.status, 200);

      gate.release();
      const slowRes = await slowBind;
      assert.equal(slowRes.status, 409, 'colon-colliding slot signatures must still conflict');
      const st = (await (await fetch(`${api.origin}/api/models/status`)).json()) as ModelOnboardingStatus;
      assert.equal(st.slots.deep_reasoning.providerId, 'team:tier');
      assert.equal(st.slots.deep_reasoning.modelId, 'alpha');
    } finally {
      gate.release();
      await srv.close();
      await api.close();
    }
  });

  it('R3-06 (HTTP): four credential swaps across the retry limit with the 5th key revoked never republish the stale online verdict (pi harness, slots, engine, health)', async () => {
    let parkKey: string | null = null;
    let parkGate = createOneShotGate();
    let parkedArrivals = 0;
    const revoked = new Set<string>();
    const srv = await startMockOpenAiEndpoint({
      models: ['m-r3-06h'],
      gate: async (parsed, _body, headers) => {
        if (
          parkKey &&
          parsed.pathname.endsWith('/models') &&
          headers.authorization === `Bearer ${parkKey}`
        ) {
          parkedArrivals += 1;
          await parkGate.promise;
        }
      },
      rejectWhen: (_parsed, headers) =>
        typeof headers.authorization === 'string' &&
        revoked.has(headers.authorization.replace('Bearer ', '')),
    });
    const api = await startWave2ModelsApi({ HOME: unauthHome, PATH: '' });
    try {
      const saveKey = (n: number) =>
        fetch(`${api.origin}/api/models/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'prov-r3-06h',
            kind: 'pi_cli',
            label: 'R3-06 HTTP Swap',
            baseUrl: srv.baseUrl,
            apiKey: `sk-r3-06h-v${n}`,
            defaultModel: 'm-r3-06h',
            bindSlots: { deep_reasoning: 'm-r3-06h' },
          }),
        });
      assert.equal((await saveKey(1)).status, 200);

      parkKey = 'sk-r3-06h-v1';
      const refreshPromise = fetch(`${api.origin}/api/models/status?refresh=1`);
      refreshPromise.catch(() => {});

      for (let round = 0; round < 4; round += 1) {
        await waitForCondition(
          () => parkedArrivals >= 1,
          15_000,
          `refresh round ${round} probe to reach the fixture`,
        );
        const nextVersion = round + 2;
        assert.equal((await saveKey(nextVersion)).status, 200, `save of key v${nextVersion}`);
        if (round === 3) {
          // v5 verified once, then revoked: every later catalog request is 401
          revoked.add('sk-r3-06h-v5');
          const freshSt = (await (
            await fetch(`${api.origin}/api/models/status?refresh=1`)
          ).json()) as ModelOnboardingStatus;
          assert.equal(freshSt.providers.find((p) => p.id === 'prov-r3-06h')?.credentialVersion, 5);
          assert.equal(freshSt.localDeploy?.healthy, false);
        }
        const previousGate = parkGate;
        parkedArrivals = 0;
        parkKey = round < 3 ? `sk-r3-06h-v${nextVersion}` : null;
        parkGate = createOneShotGate();
        previousGate.release();
      }

      const oldRefresh = await refreshPromise;
      assert.equal(oldRefresh.status, 200);
      const st = (await oldRefresh.json()) as ModelOnboardingStatus;
      assert.equal(st.providers.find((p) => p.id === 'prov-r3-06h')?.credentialVersion, 5);
      assert.equal(st.localDeploy?.healthy, false);
      assert.equal(st.localDeploy?.probeState, 'offline');
      const pi = st.cliHarnesses?.find((h) => h.id === 'pi');
      assert.equal(pi?.ready, false, 'the pi harness must not stay ready from the stale probe');
      assert.equal(st.slots.deep_reasoning.configured, false);
      assert.equal(st.activeConversationEngine?.configured, false);
      assert.notEqual(st.activeConversationEngine?.lastTestOk, true);
      const health = await api.router.getFastHealthConfiguredSummary();
      assert.equal(health.modelConfigured, false, 'health must not flip to true');
    } finally {
      parkKey = null;
      parkGate.release();
      await srv.close();
      await api.close();
    }
  });

  for (const outcome of ['commit', 'rollback'] as const) {
    it(`R3-08: an already-offline pi_cli keeps /api/health false (<50ms) while a rebinding tx is paused, then ${outcome === 'commit' ? 'flips true only after commit' : 'stays false after rollback'}`, async () => {
      const dbCtx = await createDatabase({ inMemory: true });
      const blobTmp = await fs.mkdtemp(path.join(suiteTmp, `r3-08-pi-${outcome}-`));
      const blobStorage = new LocalFsBlobStorage(blobTmp);
      let hookArmed = false;
      let hookCalls = 0;
      const pauseGate = createOneShotGate();
      const router = createModelRouter({
        db: dbCtx.db,
        masterKey: 'wave2-test-master-key-32-bytes-ok',
        env: { HOME: unauthHome, PATH: '' },
        enableEnvFallback: false,
        enableCliAutoDetect: false,
        beforeCommitHook: async () => {
          if (!hookArmed) return;
          hookCalls += 1;
          await pauseGate.promise;
          if (outcome === 'rollback') {
            throw new Error('R3-08 simulated commit failure');
          }
        },
      });
      const app = express();
      app.use(express.json());
      app.use('/api', createProjectsRouter({ dbCtx, blobStorage, modelRouter: router }));
      app.use('/api', createModelsRouter({ modelRouter: router }));
      app.use(
        (
          err: unknown,
          _req: express.Request,
          res: express.Response,
          _next: express.NextFunction,
        ) => {
          if (err instanceof HttpRequestError) {
            res
              .status(err.statusCode)
              .json({ ok: false, errorCode: err.code, message: err.message });
            return;
          }
          res.status(500).json({ ok: false, errorCode: 'INTERNAL_ERROR' });
        },
      );
      const apiSrv = http.createServer(app);
      await new Promise<void>((resolve) => apiSrv.listen(0, '127.0.0.1', resolve));
      const apiOrigin = `http://127.0.0.1:${(apiSrv.address() as AddressInfo).port}`;
      let piRevoked = false;
      const piMock = await startMockOpenAiEndpoint({
        models: ['m-pi'],
        rejectWhen: () => piRevoked,
      });
      const mockB = await startMockOpenAiEndpoint({ models: ['m-b'] });
      const readHealth = async (): Promise<{ latencyMs: number; body: HealthResponse }> => {
        const startedAt = Date.now();
        const res = await fetch(`${apiOrigin}/api/health`);
        const latencyMs = Date.now() - startedAt;
        assert.equal(res.status, 200);
        return { latencyMs, body: (await res.json()) as HealthResponse };
      };

      try {
        const project = await createBlankProject(dbCtx.db, { title: 'R3-08 pi offline' });
        await activateProject(dbCtx.db, project.project.id);

        const piRes = await fetch(`${apiOrigin}/api/models/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'prov-pi',
            kind: 'pi_cli',
            label: 'R3-08 offline pi',
            baseUrl: piMock.baseUrl,
            apiKey: 'sk-pi',
            defaultModel: 'm-pi',
            bindSlots: { fast_extract: 'm-pi', deep_reasoning: 'm-pi' },
          }),
        });
        assert.equal(piRes.status, 200);

        // Confirm the 401 offline state with an active refresh, then warm health
        piRevoked = true;
        const offlineSt = (await (
          await fetch(`${apiOrigin}/api/models/status?refresh=1`)
        ).json()) as ModelOnboardingStatus;
        assert.equal(offlineSt.localDeploy?.healthy, false);
        assert.equal((await readHealth()).body.modelConfigured, false);

        hookArmed = true;
        const savePromise = fetch(`${apiOrigin}/api/models/providers`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'prov-b',
            kind: 'openai_compatible',
            label: 'R3-08 rebinding',
            baseUrl: mockB.baseUrl,
            apiKey: 'sk-b',
            defaultModel: 'm-b',
            bindSlots: { fast_extract: 'm-b', deep_reasoning: 'm-b' },
          }),
        });
        savePromise.catch(() => {});
        await waitForCondition(
          () => hookCalls === 1,
          15_000,
          'the rebinding save to reach the pre-commit hook',
        );

        for (let probe = 0; probe < 12; probe += 1) {
          const { latencyMs, body } = await readHealth();
          assert.ok(latencyMs < 50, `health probe ${probe} took ${latencyMs}ms`);
          assert.equal(
            body.modelConfigured,
            false,
            `health probe ${probe} must keep the confirmed offline pi_cli verdict`,
          );
          await new Promise((resolve) => setTimeout(resolve, 210));
        }

        pauseGate.release();
        const saveRes = await savePromise;
        if (outcome === 'commit') {
          assert.equal(saveRes.status, 200);
          assert.equal((await readHealth()).body.modelConfigured, true);
        } else {
          assert.ok(saveRes.status >= 400, `rollback save status ${saveRes.status}`);
          assert.equal(
            (await readHealth()).body.modelConfigured,
            false,
            'the first health read after rollback must still be false',
          );
          const rows = await dbCtx.db
            .select({ id: dbSchema.providerProfiles.id })
            .from(dbSchema.providerProfiles)
            .where(eq(dbSchema.providerProfiles.id, 'prov-b'));
          assert.equal(rows.length, 0);
        }
      } finally {
        hookArmed = false;
        pauseGate.release();
        await piMock.close();
        await mockB.close();
        apiSrv.closeAllConnections?.();
        await new Promise<void>((resolve) => apiSrv.close(() => resolve()));
        await dbCtx.close();
        await fs.rm(blobTmp, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }
});
