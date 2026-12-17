import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import express from 'express';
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
  resolveEffectiveAuthMode,
  stripAuthHeaders,
} from '../providers/modelRouter';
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

      if (req.method === 'GET' && urlPath === '/v1/models') {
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

      if (req.method === 'POST' && urlPath === '/v1/chat/completions') {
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

      if (req.method === 'POST' && urlPath === '/v1/embeddings') {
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
      const moveRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-origin-a',
          kind: 'openai_compatible',
          label: 'Moved to B',
          baseUrl: serverB.baseUrl,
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
        assert.equal(r.headers['x-fieldnotes-client'], 'fn-v1');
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
      models: ['model-draft'],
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

      rawDb.transaction = async <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => {
        rawDb.transaction = origTx;
        const result = await origTx(cb);
        disableCommittedResolve();
        await allowDisableFinish;
        return result;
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
      assert.equal(afterRow?.extraConfigJson?.headers?.['X-Trace'], 'keep-non-auth');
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
});
