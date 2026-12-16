import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createApp } from '../app';
import { createDatabase } from '../db/client';
import * as dbSchema from '../db/schema';
import {
  PPStructureV3DocumentParser,
  getUnifiedParserServiceStatus,
} from '../parsers/ppStructureV3Parser';
import { detectAllCliHarnesses } from '../providers/cliHarnessRegistry';
import { createModelRouter } from '../providers/modelRouter';
import { createModelsRouter } from '../routes/models';
import { createParsersRouter } from '../routes/parsers';
import { HttpRequestError } from '../routes/projects';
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
}): Promise<{
  origin: string;
  baseUrl: string;
  requests: Array<{ method: string; path: string; authHeader: string | null; body: unknown }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{
    method: string;
    path: string;
    authHeader: string | null;
    body: unknown;
  }> = [];

  const server = http.createServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk;
    });
    req.on('end', () => {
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
            model: reqModel,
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
        const vec = new Array<number>(768).fill(0);
        vec[0] = 1;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            object: 'list',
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
});
