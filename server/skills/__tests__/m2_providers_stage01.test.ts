import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { computeSliceDistribution } from '../../../src/domain/distribution';
import type { SourceAnchorKind } from '../../../src/domain/data';
import { createDatabase } from '../../db/client';
import * as schema from '../../db/schema';
import {
  computeDeterministicTextEmbedding768,
  DETERMINISTIC_EMBEDDING_SPACE_ID,
  seedCase04,
} from '../../db/seedCase04';
import { createBlankProject } from '../../db/workspaceHydrator';
import * as modalityParserExports from '../../parsers/modalityParser';
import {
  DeterministicTextParser,
  GeminiNativeModalityParser,
  ModalityParserRegistry,
  computeAudioWaveformBars,
  createDefaultModalityParser,
  normalizeBBox0To100,
  type ModalityParserAdapter,
} from '../../parsers/modalityParser';
import {
  CodexCliProviderAdapter,
  getCodexCliStatus,
} from '../../providers/codexCliProvider';
import {
  decryptSecret,
  encryptSecret,
  maskApiKey,
  maskSecret,
} from '../../providers/crypto';
import { GeminiProviderAdapter } from '../../providers/geminiProvider';
import {
  InvalidSlotBindingError,
  createModelRouter,
} from '../../providers/modelRouter';
import { OpenAICompatibleProviderAdapter } from '../../providers/openaiCompatibleProvider';
import { LocalFsBlobStorage } from '../../storage/blobStorage';
import { curationScoperSkill } from '../curation-scoper/handler';
import * as curationScoperSchemas from '../curation-scoper/schema';
import {
  isModelOnboardingIntent,
  modelOnboardingSkill,
} from '../model-onboarding/handler';
import * as modelOnboardingSchemas from '../model-onboarding/schema';
import {
  createMultimodalSlicerSkill,
  multimodalSlicerSkill,
} from '../multimodal-slicer/handler';
import * as multimodalSlicerSchemas from '../multimodal-slicer/schema';
import {
  ModelNotConfiguredError,
  loadSkillMarkdown,
  normalizeEmbeddingTo768,
  zodToStrictJsonSchema,
  type ModelRouterInterface,
  type StructuredGenerateInput,
} from '../types';

const systemTemp = path.resolve(tmpdir());
// The Codex adapter redirects /tmp scratch paths. Keep the fixture under the
// test working directory when the default would bypass the configured path.
const scratchBase = /^\/(?:var\/)?tmp(?:\/|$)/.test(systemTemp)
  ? path.resolve('.agents')
  : systemTemp;
const SUITE_SCRATCH_ROOT = path.join(
  scratchBase,
  `m2_suite_${process.pid}_${crypto.randomBytes(4).toString('hex')}`,
);

function isolatedRouterDefaults(tag: string) {
  const binRoot = path.join(SUITE_SCRATCH_ROOT, `isolated_${tag}_bin`);
  return {
    codexPath: path.join(binRoot, 'missing-codex'),
    agyPath: path.join(binRoot, 'missing-agy'),
    piPath: path.join(binRoot, 'missing-pi'),
    claudePath: path.join(binRoot, 'missing-claude'),
    dshPath: path.join(binRoot, 'missing-dsh'),
    localFetchFn: (async () => {
      throw new Error('Isolated test local Kapitsa probe disabled');
    }) as typeof fetch,
  };
}

function isolatedRouterEnv(
  tag: string,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  return {
    HOME: path.join(SUITE_SCRATCH_ROOT, `isolated_${tag}_home`),
    KAPITSA_BASE_URL: '',
    LOCAL_DEPLOY_BASE_URL: '',
    FIELDNOTES_LOCAL_BASE_URL: '',
    FIELDNOTES_CLI_HARNESS: '',
    ...extra,
  };
}

function buildMinimalPdfBuffer(): Buffer {
  const pdfText = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >> endobj',
    '4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj',
    '5 0 obj << /Length 58 >> stream',
    'BT /F1 12 Tf 72 720 Td (East Alley Audit Lamp #07 1.8 lux) Tj ET',
    'endstream endobj',
    'xref',
    '0 6',
    '0000000000 65535 f ',
    'trailer << /Size 6 /Root 1 0 R >>',
    'startxref',
    '310',
    '%%EOF',
  ].join('\n');
  return Buffer.from(pdfText, 'utf8');
}

function buildAmplitudeBurstWavBuffer(): Buffer {
  // 3.0 seconds @ 8,000 Hz mono 16-bit signed PCM = 24,000 samples (48,000 data bytes)
  const sampleRate = 8000;
  const durationSec = 3;
  const numSamples = sampleRate * durationSec;
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);

  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // audioFormat = 1 (PCM)
  buf.writeUInt16LE(1, 22); // numChannels = 1
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byteRate
  buf.writeUInt16LE(2, 32); // blockAlign
  buf.writeUInt16LE(16, 34); // bitsPerSample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < numSamples; i++) {
    const sec = i / sampleRate;
    // 0.0-1.0s quiet (amp 600), 1.0-2.0s 440Hz burst (amp 28000), 2.0-3.0s quiet (amp 600)
    const amplitude = sec >= 1.0 && sec < 2.0 ? 28000 : 600;
    const sample = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    buf.writeInt16LE(sample, 44 + i * 2);
  }

  return buf;
}

function buildSyntheticId3Mp3Buffer(): Buffer {
  const id3Header = Buffer.from([
    0x49, 0x44, 0x33, // 'ID3'
    0x03, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x10, // syncsafe 16-byte tag body
  ]);
  const tagBody = Buffer.alloc(16, 0x00);
  const mp3Payload = Buffer.alloc(8192);
  mp3Payload[0] = 0xff;
  mp3Payload[1] = 0xfb;
  for (let i = 2; i < mp3Payload.byteLength; i++) {
    const windowIdx = Math.floor((i * 24) / mp3Payload.byteLength);
    const mod = windowIdx >= 8 && windowIdx <= 15 ? 210 : 25;
    mp3Payload[i] = (128 + Math.round(Math.sin(i * 0.37) * (mod / 2))) & 0xff;
  }
  return Buffer.concat([id3Header, tagBody, mp3Payload]);
}

function buildMinimalPngBuffer(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
}

function buildMinimalMp4Buffer(): Buffer {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write('ftyp', 4, 'ascii');
  ftyp.write('isom', 8, 'ascii');
  ftyp.writeUInt32BE(0x200, 12);
  ftyp.write('isommp42', 16, 'ascii');

  const moov = Buffer.alloc(16);
  moov.writeUInt32BE(16, 0);
  moov.write('moov', 4, 'ascii');
  return Buffer.concat([ftyp, moov]);
}

const RICH_MARKDOWN_NOTE = [
  '# East Alley Lux & Relay Walk-Through',
  '',
  'Field walkthrough conducted after dusk along the northern junction near Cabinet R-04 and Lamp #07.',
  '',
  'Resident Lin [21:05]: Every night after 21:00 the north corner under Lamp #07 drops into shadow and elderly walkers detour to the main road.',
  '',
  'Technician Zhao [21:18]: Relay R-04 inside the junction cabinet chatters loudly whenever humidity rises above 78%.',
  '',
  '| Location | Measured Lux | Status |',
  '| --- | --- | --- |',
  '| Lamp #07 North | 1.8 lux | Unlit |',
  '| South Entrance | 14.2 lux | Lit |',
  '',
  '$$E = \\frac{\\Phi \\cdot \\eta}{A}$$',
  '',
  '![Oxidized Relay R-04 Contact](crop://cabinet-r04-contact)',
  '',
  '[^1]: Handheld lux meter calibrated against municipal reference before 20:45.',
].join('\n');

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function startLocalHttpServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void | Promise<void>,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    try {
      const body = await readRequestBody(req);
      await handler(req, res, body);
    } catch (err) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: { message: String(err) } }));
    }
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function makeDirectionalBasisVector(axisIndex: number, secondaryAxis?: number): number[] {
  const raw = new Array<number>(768).fill(0);
  raw[axisIndex] = 1.0;
  if (secondaryAxis !== undefined) {
    raw[secondaryAxis] = 0.25;
  }
  return normalizeEmbeddingTo768(raw);
}

describe('Milestone M2 — Model Providers, Onboarding, Modality Parser & Stage 01 Skills (F07–F11)', () => {
  before(async () => {
    await fsp.mkdir(SUITE_SCRATCH_ROOT, { recursive: true, mode: 0o700 });
    await fsp.writeFile(
      path.join(SUITE_SCRATCH_ROOT, 'package.json'),
      '{"type":"commonjs"}\n',
      'utf8',
    );
    process.env.TMPDIR = SUITE_SCRATCH_ROOT;
  });

  after(async () => {
    await fsp.rm(SUITE_SCRATCH_ROOT, { recursive: true, force: true });
  });

  it('Test 1: crypto.ts AES-256-GCM round-trip, tamper rejection, 0o600 key file, FIELDNOTES_MASTER_KEY & zero-leak masking', async () => {
    const keyFilePath = path.join(SUITE_SCRATCH_ROOT, 'crypto_test', '.secret.key');
    const cleanEnv: Record<string, string | undefined> = {};

    const secret = 'AIzaSyTestSecretKey_Unicode_东巷_9876';
    const c1 = encryptSecret(secret, { secretKeyPath: keyFilePath, env: cleanEnv });
    const c2 = encryptSecret(secret, { secretKeyPath: keyFilePath, env: cleanEnv });

    assert.notEqual(c1, c2, 'Each encryption call must use a fresh random 12-byte IV');
    assert.match(c1, /^v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
    assert.ok(!c1.includes('AIzaSy'), 'Ciphertext envelope must never contain plaintext');

    assert.equal(decryptSecret(c1, { secretKeyPath: keyFilePath, env: cleanEnv }), secret);
    assert.equal(decryptSecret(c2, { secretKeyPath: keyFilePath, env: cleanEnv }), secret);

    const keyStat = fs.statSync(keyFilePath);
    assert.equal(keyStat.mode & 0o777, 0o600, 'Auto-created key file must enforce 0o600 permissions');

    // Flip 1 hex nibble in IV, authTag, ciphertext, and version prefix -> ALL must throw
    const [ver, ivHex, tagHex, cipherHex] = c1.split(':') as [string, string, string, string];
    const flipFirstHex = (hex: string): string =>
      `${hex[0] === 'a' ? 'b' : 'a'}${hex.slice(1)}`;

    assert.throws(() =>
      decryptSecret(`v2:${ivHex}:${tagHex}:${cipherHex}`, {
        secretKeyPath: keyFilePath,
        env: cleanEnv,
      }),
    );
    assert.throws(() =>
      decryptSecret(`${ver}:${flipFirstHex(ivHex)}:${tagHex}:${cipherHex}`, {
        secretKeyPath: keyFilePath,
        env: cleanEnv,
      }),
    );
    assert.throws(() =>
      decryptSecret(`${ver}:${ivHex}:${flipFirstHex(tagHex)}:${cipherHex}`, {
        secretKeyPath: keyFilePath,
        env: cleanEnv,
      }),
    );
    assert.throws(() =>
      decryptSecret(`${ver}:${ivHex}:${tagHex}:${flipFirstHex(cipherHex)}`, {
        secretKeyPath: keyFilePath,
        env: cleanEnv,
      }),
    );

    // FIELDNOTES_MASTER_KEY override precedence
    const envWithMaster = { FIELDNOTES_MASTER_KEY: 'custom-master-passphrase-alpha' };
    const envCipher = encryptSecret('sk-proj-env-override-4321', {
      secretKeyPath: keyFilePath,
      env: envWithMaster,
    });
    assert.equal(
      decryptSecret(envCipher, { secretKeyPath: keyFilePath, env: envWithMaster }),
      'sk-proj-env-override-4321',
    );
    assert.throws(
      () => decryptSecret(envCipher, { secretKeyPath: keyFilePath, env: cleanEnv }),
      /Unsupported state or unable to authenticate data/i,
    );

    // Zero-leak secret masking
    assert.equal(maskApiKey(null), null);
    assert.equal(maskApiKey('   '), null);
    assert.equal(maskSecret('abcd'), '••••••••');
    assert.equal(maskApiKey('123456'), '••••••56');
    assert.equal(maskApiKey('sk-live-9988776655a9f1'), '••••a9f1');
  });

  it('Test 2: geminiProvider.ts & modelRouter.ts live HTTP mock (@google/genai baseUrl, :generateContent, :batchEmbedContents, slot lifecycle)', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());

    const capturedRequests: Array<{ method: string; url: string; apiKeyHeader: string | undefined; body: unknown }> = [];

    const mockServer = await startLocalHttpServer((req, res, rawBody) => {
      const parsed = rawBody ? JSON.parse(rawBody) : null;
      capturedRequests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        apiKeyHeader: req.headers['x-goog-api-key'] as string | undefined,
        body: parsed,
      });

      res.setHeader('content-type', 'application/json');

      if (req.method === 'GET' && req.url?.startsWith('/v1beta/models')) {
        res.end(
          JSON.stringify({
            models: [
              { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
              { name: 'models/gemini-embedding-001', displayName: 'Gemini Embedding 001' },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url?.includes(':generateContent')) {
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: JSON.stringify({
                        headline: 'Lamp #07 Photometric Audit',
                        luxValue: 1.8,
                        note: null,
                      }),
                    },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
            modelVersion: 'gemini-2.5-flash',
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url?.includes(':batchEmbedContents')) {
        const reqList = (parsed as { requests?: Array<unknown> })?.requests ?? [];
        const embeddings = reqList.map((_, idx) => ({
          // Return 1536-d on first item and 384-d on second to verify 768-d truncation + zero-padding + L2 unit norm
          values:
            idx === 0
              ? Array.from({ length: 1536 }, (__, k) => (k === 0 ? 3 : k === 1 ? 4 : 0.01))
              : Array.from({ length: 384 }, (__, k) => (k === 2 ? 6 : k === 3 ? 8 : 0)),
        }));
        res.end(JSON.stringify({ embeddings }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: `Unhandled route ${req.url}` } }));
    });
    t.after(async () => mockServer.close());

    const secretKeyPath = path.join(SUITE_SCRATCH_ROOT, 'router_gemini', '.secret.key');
    const router = createModelRouter({
      db: dbCtx.db,
      secretKeyPath,
      ...isolatedRouterDefaults('router_gemini'),
      scratchDir: path.join(SUITE_SCRATCH_ROOT, 'router_gemini_scratch'),
      env: isolatedRouterEnv('router_gemini', { GEMINI_API_KEY: 'MY_GEMINI_API_KEY' }), // placeholder must be ignored!
    });

    const initialStatus = await router.getOnboardingStatus();
    assert.equal(initialStatus.configured, false);
    assert.equal(initialStatus.allSlotsConfigured, false);
    assert.equal(initialStatus.envDetected.geminiApiKey, false, 'Placeholder MY_GEMINI_API_KEY must be filtered out');

    await assert.rejects(
      () =>
        router.generateStructured({
          slot: 'multimodal_ingest',
          schemaName: 'probe',
          outputSchema: z.object({ ok: z.boolean() }),
          systemInstruction: 'sys',
          userPrompt: 'usr',
        }),
      (err: unknown) =>
        err instanceof ModelNotConfiguredError && err.slot === 'multimodal_ingest',
    );

    const plaintextKey = 'AIzaSyMockGeminiSecretKey_7f9a';
    const afterUpsert = await router.upsertProviderProfile({
      id: 'prov-gemini-local',
      kind: 'gemini_api',
      label: 'Local Mock Gemini',
      baseUrl: mockServer.baseUrl,
      apiKey: plaintextKey,
      defaultModel: 'gemini-2.5-flash',
      bindSlots: {
        multimodal_ingest: 'gemini-2.5-flash',
        fast_extract: 'gemini-2.5-flash',
        deep_reasoning: 'gemini-2.5-flash',
        embedding: 'gemini-embedding-001',
      },
    });

    assert.equal(afterUpsert.configured, true);
    assert.equal(afterUpsert.allSlotsConfigured, true);
    assert.equal(afterUpsert.providers[0]?.maskedApiKey, '••••7f9a');
    assert.ok(
      !JSON.stringify(afterUpsert).includes(plaintextKey),
      'Plaintext API key must NEVER appear in ModelOnboardingStatus',
    );

    // Partial update without apiKey must preserve encrypted secret
    const afterRename = await router.upsertProviderProfile({
      id: 'prov-gemini-local',
      kind: 'gemini_api',
      label: 'Local Mock Gemini Renamed',
    });
    assert.equal(afterRename.providers[0]?.hasApiKey, true);
    assert.equal(afterRename.providers[0]?.maskedApiKey, '••••7f9a');

    // Connectivity probe updates lastTestOk & lastTestedAt
    const connTest = await router.testProviderConnection({
      providerId: 'prov-gemini-local',
      kind: 'gemini_api',
    });
    assert.equal(connTest.ok, true);
    assert.ok(connTest.detectedModels?.includes('gemini-2.5-flash'));

    // Structured multimodal call with PDF attachment
    const AuditSchema = z.object({
      headline: z.string(),
      luxValue: z.number(),
      note: z.string().nullable(),
    });
    const genOut = await router.generateStructured({
      slot: 'multimodal_ingest',
      schemaName: 'audit_extract',
      outputSchema: AuditSchema,
      systemInstruction: 'Extract audit lux reading.',
      userPrompt: 'Parse PDF attachment.',
      attachments: [
        {
          buffer: buildMinimalPdfBuffer(),
          mimeType: 'application/pdf',
          filename: 'audit.pdf',
        },
      ],
    });
    assert.equal(genOut.data.headline, 'Lamp #07 Photometric Audit');
    assert.equal(genOut.data.luxValue, 1.8);
    assert.equal(genOut.providerId, 'prov-gemini-local');

    const genReq = capturedRequests.filter((r) => r.url.includes(':generateContent')).at(-1);
    assert.ok(genReq, 'Must hit :generateContent on custom baseUrl');
    assert.equal(genReq.apiKeyHeader, plaintextKey);
    const genBody = genReq.body as {
      contents: Array<{ parts: Array<{ inlineData?: { mimeType: string; data: string } }> }>;
      generationConfig: { responseMimeType: string; responseJsonSchema: Record<string, unknown> };
    };
    assert.equal(genBody.contents[0]?.parts[0]?.inlineData?.mimeType, 'application/pdf');
    assert.equal(genBody.generationConfig.responseMimeType, 'application/json');
    assert.equal('$schema' in genBody.generationConfig.responseJsonSchema, false);
    assert.equal(genBody.generationConfig.responseJsonSchema.additionalProperties, false);

    // Embeddings call (:batchEmbedContents) -> 768-d L2 normalization
    const docEmb = await router.embedTexts(['doc one', 'doc two'], { isQuery: false });
    assert.equal(docEmb.vectors.length, 2);
    for (const vec of docEmb.vectors) {
      assert.equal(vec.length, 768);
      const norm = Math.hypot(...vec);
      assert.ok(Math.abs(norm - 1.0) < 1e-6, `Expected L2 unit norm 1.0, got ${norm}`);
    }

    const queryEmb = await router.embedTexts(['relay oxidation query'], { isQuery: true });
    assert.equal(queryEmb.vectors[0]?.length, 768);
    const batchReq = capturedRequests.filter((r) => r.url.includes(':batchEmbedContents'));
    assert.equal(batchReq.length, 2);
    const firstBatchTask = (
      batchReq[0]?.body as { requests: Array<{ taskType: string }> }
    ).requests[0]?.taskType;
    const secondBatchTask = (
      batchReq[1]?.body as { requests: Array<{ taskType: string }> }
    ).requests[0]?.taskType;
    assert.equal(firstBatchTask, 'RETRIEVAL_DOCUMENT');
    assert.equal(secondBatchTask, 'RETRIEVAL_QUERY');

    // Unbinding a slot deletes row cleanly; deleting provider cascades all remaining bindings
    const afterUnbind = await router.updateSlotBindings({
      bindings: [{ slot: 'deep_reasoning', providerId: null, modelId: null }],
    });
    assert.equal(afterUnbind.slots.deep_reasoning.configured, false);
    assert.equal(afterUnbind.configured, false);

    const afterDelete = await router.deleteProviderProfile('prov-gemini-local');
    assert.equal(afterDelete.providers.length, 0);
    assert.equal(afterDelete.slots.multimodal_ingest.configured, false);
    assert.equal(afterDelete.slots.embedding.configured, true);
    assert.equal(afterDelete.slots.embedding.providerId, 'local:deterministic');
    assert.equal(afterDelete.slots.embedding.providerKind, 'local_deterministic');
  });

  it('Test 3: openaiCompatibleProvider.ts 3-tier structured JSON fallback, multimodal parts & float embeddings', async (t) => {
    let chatMode: 'tier1_ok' | 'tier2_ok' | 'tier3_fence_ok' | 'reject_binary_parts_once' = 'tier1_ok';
    let rejectDimensions = false;
    const chatWireLog: Array<Record<string, unknown>> = [];
    const embedWireLog: Array<Record<string, unknown>> = [];

    const mockOpenAI = await startLocalHttpServer((req, res, rawBody) => {
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      res.setHeader('content-type', 'application/json');

      if (req.method === 'GET' && req.url?.endsWith('/models')) {
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'qwen-vl-max', object: 'model', created: 1, owned_by: 'local' }],
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url?.endsWith('/chat/completions')) {
        chatWireLog.push(body);
        const rf = body.response_format as { type?: string; json_schema?: { name?: string } } | undefined;
        const messages = (body.messages as Array<{ role: string; content: unknown }>) ?? [];
        const userContent = messages.find((m) => m.role === 'user')?.content;

        if (
          chatMode === 'reject_binary_parts_once' &&
          Array.isArray(userContent) &&
          userContent.some((p: { type?: string }) => p.type === 'input_audio' || p.type === 'file')
        ) {
          res.statusCode = 400;
          res.end(
            JSON.stringify({
              error: { message: 'Unsupported content part: input_audio / file_data not supported on this VL gateway' },
            }),
          );
          return;
        }

        if (chatMode === 'tier2_ok' && rf?.type === 'json_schema') {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: 'json_schema response_format is not supported' } }));
          return;
        }

        if (chatMode === 'tier3_fence_ok' && (rf?.type === 'json_schema' || rf?.type === 'json_object')) {
          res.statusCode = rf.type === 'json_schema' ? 400 : 422;
          res.end(JSON.stringify({ error: { message: `${rf.type} is unsupported` } }));
          return;
        }

        const payloadObj = {
          verdict: `handled_in_${chatMode}`,
          tierFormat: rf?.type ?? 'plain',
        };
        const contentText =
          chatMode === 'tier3_fence_ok'
            ? `Here is the extracted result:\n\`\`\`json\n${JSON.stringify(payloadObj, null, 2)}\n\`\`\`\nDone.`
            : JSON.stringify(payloadObj);

        res.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            created: 1700000000,
            model: String(body.model ?? 'qwen-vl-max'),
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: contentText },
                finish_reason: 'stop',
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url?.endsWith('/embeddings')) {
        embedWireLog.push(body);
        if (rejectDimensions && 'dimensions' in body) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: 'dimensions parameter not supported by model' } }));
          return;
        }
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        res.end(
          JSON.stringify({
            object: 'list',
            model: String(body.model),
            data: inputs.map((_, idx) => ({
              object: 'embedding',
              index: idx,
              embedding:
                idx === 0
                  ? Array.from({ length: 1536 }, (__, j) => (j === 0 ? 5 : j === 1 ? 12 : 0))
                  : Array.from({ length: 384 }, (__, j) => (j === 4 ? 1 : 0)),
            })),
            usage: { prompt_tokens: 4, total_tokens: 4 },
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
    t.after(async () => mockOpenAI.close());

    const adapter = new OpenAICompatibleProviderAdapter({
      apiKey: 'sk-custom-openai-test',
      baseUrl: `${mockOpenAI.baseUrl}/v1`,
    });

    const OutSchema = z.object({
      verdict: z.string(),
      tierFormat: z.string(),
    });

    // Tier 1: strict json_schema (with special characters in schemaName sanitized)
    chatMode = 'tier1_ok';
    const r1 = await adapter.generateStructured('qwen-vl-max', {
      slot: 'fast_extract',
      schemaName: 'stage01.schema name!@#',
      outputSchema: OutSchema,
      systemInstruction: 'Extract verdict.',
      userPrompt: 'Check Tier 1.',
    });
    assert.equal(r1.tierFormat, 'json_schema');
    const tier1Rf = chatWireLog[0]?.response_format as {
      type: string;
      json_schema: { name: string; strict: boolean };
    };
    assert.match(tier1Rf.json_schema.name, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.equal(tier1Rf.json_schema.strict, true);

    // Tier 2: 400 on json_schema -> fallback to json_object with "JSON" in system prompt
    chatWireLog.length = 0;
    chatMode = 'tier2_ok';
    const r2 = await adapter.generateStructured('qwen-vl-max', {
      slot: 'fast_extract',
      schemaName: 'tier2_check',
      outputSchema: OutSchema,
      systemInstruction: 'Be concise.',
      userPrompt: 'Check Tier 2.',
    });
    assert.equal(chatWireLog.length, 2);
    assert.equal(r2.tierFormat, 'json_object');
    const tier2Sys = (chatWireLog[1]?.messages as Array<{ role: string; content: string }>)[0]?.content ?? '';
    assert.match(tier2Sys, /JSON/);

    // Tier 3: 400 + 422 -> fallback to plain completion + ```json fence extraction
    chatWireLog.length = 0;
    chatMode = 'tier3_fence_ok';
    const r3 = await adapter.generateStructured('qwen-vl-max', {
      slot: 'deep_reasoning',
      schemaName: 'tier3_check',
      outputSchema: OutSchema,
      systemInstruction: 'Analyze.',
      userPrompt: 'Check Tier 3.',
    });
    assert.equal(chatWireLog.length, 3);
    assert.equal(r3.tierFormat, 'plain');
    assert.equal(r3.verdict, 'handled_in_tier3_fence_ok');

    // Multimodal parts (image_url + input_audio + PDF file + video descriptor) & VL fallback
    chatWireLog.length = 0;
    chatMode = 'tier1_ok';
    await adapter.generateStructured('qwen-vl-max', {
      slot: 'multimodal_ingest',
      schemaName: 'mm_parts',
      outputSchema: OutSchema,
      systemInstruction: 'Inspect media.',
      userPrompt: 'Inspect all 4 attachments.',
      attachments: [
        { buffer: buildMinimalPngBuffer(), mimeType: 'image/png', filename: 'photo.png' },
        { buffer: buildAmplitudeBurstWavBuffer(), mimeType: 'audio/wav', filename: 'clip.wav' },
        { buffer: buildMinimalPdfBuffer(), mimeType: 'application/pdf', filename: 'doc.pdf' },
        { buffer: buildMinimalMp4Buffer(), mimeType: 'video/mp4', filename: 'walk.mp4' },
      ],
    });
    const sentParts = (
      (chatWireLog[0]?.messages as Array<{ role: string; content: Array<{ type: string }> }>).find(
        (m) => m.role === 'user',
      )?.content ?? []
    ).map((p) => p.type);
    assert.deepEqual(sentParts, ['image_url', 'input_audio', 'file', 'text', 'text']);

    // VL gateway rejecting input_audio/file -> automatically degrades binary non-image parts to text
    chatWireLog.length = 0;
    chatMode = 'reject_binary_parts_once';
    const rDegraded = await adapter.generateStructured('qwen-vl-max', {
      slot: 'multimodal_ingest',
      schemaName: 'mm_degrade',
      outputSchema: OutSchema,
      systemInstruction: 'Inspect media.',
      userPrompt: 'Fallback check.',
      attachments: [
        { buffer: buildMinimalPngBuffer(), mimeType: 'image/png', filename: 'photo.png' },
        { buffer: buildMinimalPdfBuffer(), mimeType: 'application/pdf', filename: 'doc.pdf' },
      ],
    });
    assert.equal(rDegraded.verdict, 'handled_in_reject_binary_parts_once');

    // Embeddings: explicit encoding_format: 'float' + dimensions fallback + 768-d unit normalization
    rejectDimensions = true;
    const embVectors = await adapter.embedTexts('text-embedding-3-small', [
      'first text',
      'second text',
    ]);
    assert.equal(embedWireLog.length, 2, 'Should retry without dimensions on 400');
    assert.equal(embedWireLog[0]?.encoding_format, 'float');
    assert.equal(embedWireLog[1]?.encoding_format, 'float');
    assert.equal('dimensions' in embedWireLog[1]!, false);
    assert.equal(embVectors.length, 2);
    assert.equal(embVectors[0]?.length, 768);
    assert.equal(embVectors[1]?.length, 768);
    assert.ok(Math.abs(Math.hypot(...embVectors[0]!) - 1.0) < 1e-6);

    const conn = await adapter.testConnection({ modelId: 'qwen-vl-max' });
    assert.equal(conn.ok, true);
  });

  it('Test 4: codexCliProvider.ts stubbed codex binary (`login status`, `exec --output-schema`, scratch cleanup & slot rejection)', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());

    const codexDir = path.join(SUITE_SCRATCH_ROOT, 'codex_stub');
    const codexScratch = path.join(codexDir, 'scratch');
    const fakeHome = path.join(codexDir, 'fake_home');
    await fsp.mkdir(codexDir, { recursive: true, mode: 0o700 });
    await fsp.mkdir(fakeHome, { recursive: true, mode: 0o700 });

    const stubPath = path.join(codexDir, 'codex');
    const stubScript = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === 'status') {
  if (process.env.MOCK_CODEX_LOGGED_OUT === '1') {
    process.stderr.write('Not logged in. Please run \`codex login\`\\n');
    process.exit(1);
  }
  process.stdout.write('Logged in using ChatGPT Plus subscription\\n');
  process.exit(0);
}
if (args[0] === 'exec') {
  const schemaIdx = args.indexOf('--output-schema');
  const outIdx = args.indexOf('-o');
  const modelIdx = args.indexOf('--model');
  const schemaPath = schemaIdx >= 0 ? args[schemaIdx + 1] : '';
  const outPath = outIdx >= 0 ? args[outIdx + 1] : '';
  const model = modelIdx >= 0 ? args[modelIdx + 1] : 'default';
  const schemaJson = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  let stdinData = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { stdinData += c; });
  process.stdin.on('end', () => {
    const result = {
      extractedCue: stdinData.includes('Relay R-04') ? 'Relay R-04' : 'Unknown',
      usedModel: model,
      schemaRequiredCount: Array.isArray(schemaJson.required) ? schemaJson.required.length : 0,
    };
    fs.writeFileSync(outPath, JSON.stringify(result), 'utf8');
    process.exit(0);
  });
  return;
}
process.exit(2);
`;
    await fsp.writeFile(stubPath, stubScript, { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(stubPath, 0o755);

    const loggedInStatus = await getCodexCliStatus({
      codexPath: stubPath,
      scratchDir: codexScratch,
      env: { ...process.env, HOME: fakeHome },
    });
    assert.equal(loggedInStatus.installed, true);
    assert.equal(loggedInStatus.loggedIn, true);
    assert.equal(loggedInStatus.authMode, 'chatgpt');
    assert.deepEqual(loggedInStatus.eligibleSlots, ['fast_extract', 'deep_reasoning']);

    const loggedOutStatus = await getCodexCliStatus({
      codexPath: stubPath,
      scratchDir: codexScratch,
      env: { ...process.env, HOME: fakeHome, MOCK_CODEX_LOGGED_OUT: '1' },
    });
    assert.equal(loggedOutStatus.installed, true);
    assert.equal(loggedOutStatus.loggedIn, false);
    assert.equal(loggedOutStatus.authMode, 'none');

    const codexAdapter = new CodexCliProviderAdapter({
      codexPath: stubPath,
      scratchDir: codexScratch,
      env: { ...process.env, HOME: fakeHome },
    });

    const CodexOutSchema = z.object({
      extractedCue: z.string(),
      usedModel: z.string(),
      schemaRequiredCount: z.number().int(),
    });

    const execResult = await codexAdapter.generateStructured('gpt-5-codex', {
      slot: 'deep_reasoning',
      schemaName: 'codex_probe',
      outputSchema: CodexOutSchema,
      systemInstruction: 'Extract primary hardware cue.',
      userPrompt: 'Technician noted Relay R-04 chattering.',
    });
    assert.equal(execResult.extractedCue, 'Relay R-04');
    assert.equal(execResult.usedModel, 'gpt-5-codex');
    assert.equal(execResult.schemaRequiredCount, 3);

    // Verify ephemeral schema & output files were cleaned up in `finally`
    const remainingFiles = await fsp.readdir(codexScratch);
    assert.equal(
      remainingFiles.length,
      0,
      `Expected 0 leftover scratch files after codex exec, found: ${remainingFiles.join(', ')}`,
    );

    // Rejects multimodal_ingest & attachments at adapter and router levels
    await assert.rejects(
      () =>
        codexAdapter.generateStructured('gpt-5-codex', {
          slot: 'multimodal_ingest',
          schemaName: 'bad_slot',
          outputSchema: CodexOutSchema,
          systemInstruction: 'sys',
          userPrompt: 'usr',
        }),
      /only supports text reasoning slots/i,
    );

    const router = createModelRouter({
      db: dbCtx.db,
      secretKeyPath: path.join(codexDir, '.secret.key'),
      ...isolatedRouterDefaults('codex_stub'),
      codexPath: stubPath,
      scratchDir: codexScratch,
      env: isolatedRouterEnv('codex_stub', { HOME: fakeHome }),
    });

    await assert.rejects(
      () =>
        router.upsertProviderProfile({
          id: 'prov-codex',
          kind: 'codex_cli',
          label: 'Local Codex Subscription',
          bindSlots: {
            multimodal_ingest: 'gpt-5-codex',
          },
        }),
      (err: unknown) => err instanceof InvalidSlotBindingError,
    );

    await router.upsertProviderProfile({
      id: 'prov-codex',
      kind: 'codex_cli',
      label: 'Local Codex Subscription',
      bindSlots: {
        fast_extract: 'gpt-5-codex',
        deep_reasoning: 'gpt-5-codex',
      },
    });

    await assert.rejects(
      () =>
        router.updateSlotBindings({
          bindings: [{ slot: 'embedding', providerId: 'prov-codex', modelId: 'gpt-5-codex' }],
        }),
      (err: unknown) => err instanceof InvalidSlotBindingError,
    );

    const routedOut = await router.generateStructured({
      slot: 'fast_extract',
      schemaName: 'routed_codex',
      outputSchema: CodexOutSchema,
      systemInstruction: 'Extract cue.',
      userPrompt: 'Relay R-04 oxidized.',
    });
    assert.equal(routedOut.data.extractedCue, 'Relay R-04');
    assert.equal(routedOut.providerId, 'prov-codex');
  });

  it('Test 5: Skill 0 (model-onboarding) SKILL.md, conversational triggers, Clause 6 agy compliance warning & redacted audit log', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());

    const { project } = await createBlankProject(dbCtx.db, { title: 'Onboarding Test Project' });
    const blobStorage = new LocalFsBlobStorage(path.join(SUITE_SCRATCH_ROOT, 'sk0_blobs'));

    const mockOpenAI = await startLocalHttpServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.endsWith('/models')) {
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-4o-mini', object: 'model' }] }));
        return;
      }
      res.end(
        JSON.stringify({
          id: 'cmpl-1',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        }),
      );
    });
    t.after(async () => mockOpenAI.close());

    const skillDoc = loadSkillMarkdown(modelOnboardingSkill.skillMdPath);
    assert.equal(skillDoc.frontmatter.name, 'model-onboarding');
    assert.equal(skillDoc.frontmatter.slot, 'none');

    // Conversational trigger detection
    assert.equal(isModelOnboardingIntent('帮我配置模型和接口'), true);
    assert.equal(isModelOnboardingIntent('切换接口到 OpenAI baseURL'), true);
    assert.equal(isModelOnboardingIntent('Open model setup card'), true);
    assert.equal(isModelOnboardingIntent('Google One AI Ultra 可以直接登录吗？'), true);
    assert.equal(isModelOnboardingIntent('只聚焦东巷夜间音频切片'), false);

    const router = createModelRouter({
      db: dbCtx.db,
      secretKeyPath: path.join(SUITE_SCRATCH_ROOT, 'sk0_keys', '.secret.key'),
      ...isolatedRouterDefaults('sk0'),
      scratchDir: path.join(SUITE_SCRATCH_ROOT, 'sk0_scratch'),
      env: isolatedRouterEnv('sk0'),
    });

    const ctx = {
      db: dbCtx.db,
      blobStorage,
      modelRouter: router,
      projectId: project.id,
    };

    // 1. Boot zero-model status check + Google Clause 6 compliance warning
    const bootRes = await modelOnboardingSkill.run(
      { action: 'status', prompt: '配置模型', persistMessage: true },
      ctx,
    );
    assert.equal(bootRes.ok, true);
    assert.equal(bootRes.status.configured, false);
    assert.equal(bootRes.assistantMessage.modelSetupCard, true);
    assert.match(bootRes.status.complianceNotice.prohibitedChannelWarning, /Clause 6/i);
    assert.match(bootRes.status.complianceNotice.prohibitedChannelWarning, /agy/i);
    assert.match(bootRes.assistantMessage.text, /agy/i);
    assert.match(bootRes.assistantMessage.text, /AI Studio/i);
    assert.match(bootRes.assistantMessage.text, /Vertex AI/i);
    assert.match(bootRes.assistantMessage.text, /Cloud Credits/i);
    assert.equal(bootRes.workspace?.agentMessages.some((m) => m.modelSetupCard === true), true);

    // 2. Upsert OpenAI-compatible provider with secret key
    const superSecretKey = 'sk-onboarding-top-secret-8899';
    const upsertRes = await modelOnboardingSkill.run(
      {
        action: 'upsert_provider',
        upsertProvider: {
          id: 'prov-sk0-openai',
          kind: 'openai_compatible',
          label: 'Custom Gateway',
          baseUrl: `${mockOpenAI.baseUrl}/v1`,
          apiKey: superSecretKey,
          defaultModel: 'gpt-4o-mini',
          bindSlots: {
            fast_extract: 'gpt-4o-mini',
            deep_reasoning: 'gpt-4o-mini',
          },
        },
      },
      ctx,
    );
    assert.equal(upsertRes.ok, true);
    assert.equal(upsertRes.status.configured, true);

    // 3. Invalid codex_cli binding to multimodal_ingest returns structured validationError
    await router.upsertProviderProfile({
      id: 'prov-sk0-codex',
      kind: 'codex_cli',
      label: 'Codex Local',
    });
    const badBindRes = await modelOnboardingSkill.run(
      {
        action: 'update_bindings',
        updateBindings: [
          { slot: 'multimodal_ingest', providerId: 'prov-sk0-codex', modelId: 'gpt-5-codex' },
        ],
      },
      ctx,
    );
    assert.equal(badBindRes.ok, false);
    assert.match(badBindRes.validationError ?? '', /multimodal_ingest/);

    // 4. Connectivity test via Skill 0
    const testConnRes = await modelOnboardingSkill.run(
      {
        action: 'test_provider',
        testProvider: {
          providerId: 'prov-sk0-openai',
          kind: 'openai_compatible',
          modelId: 'gpt-4o-mini',
        },
      },
      ctx,
    );
    assert.equal(testConnRes.ok, true);
    assert.equal(testConnRes.testResult?.ok, true);

    // 5. Verify agent_skill_runs never logged plaintext API key
    const runRows = await dbCtx.db
      .select()
      .from(schema.agentSkillRuns)
      .where(eq(schema.agentSkillRuns.skillName, 'model-onboarding'));
    assert.ok(runRows.length >= 4);
    assert.ok(
      !JSON.stringify(runRows).includes(superSecretKey),
      'agent_skill_runs must redact plaintext API keys',
    );
  });

  it('Test 6: ModalityParserAdapter (F09) across all 10 PP-Structure anchor kinds, real WAV burst waveform, 0..100 BBox clamping & plugin registry', async () => {
    // Verify BBox clamping directly
    const clamped = normalizeBBox0To100({ x: -18, y: 84, w: 145, h: 42 });
    assert.deepEqual(clamped, { x: 0, y: 84, w: 100, h: 16 });
    assert.ok(clamped.x + clamped.w <= 100 && clamped.y + clamped.h <= 100);

    // Verify real PCM WAV 24-bar RMS waveform + ID3 MP3 fallback
    const wavBuffer = buildAmplitudeBurstWavBuffer();
    const wavMetrics = computeAudioWaveformBars(wavBuffer, 24);
    assert.equal(wavMetrics.durationSec, 3);
    assert.equal(wavMetrics.waveformBars.length, 24);
    for (const bar of wavMetrics.waveformBars) {
      assert.ok(Number.isInteger(bar) && bar >= 10 && bar <= 100);
    }
    const quietBefore = wavMetrics.waveformBars.slice(0, 7);
    const burstMiddle = wavMetrics.waveformBars.slice(9, 15);
    const quietAfter = wavMetrics.waveformBars.slice(17, 24);
    assert.ok(Math.max(...quietBefore) <= 25, `Quiet intro bars should be <= 25, got ${quietBefore}`);
    assert.ok(Math.min(...burstMiddle) >= 85, `Burst middle bars should be >= 85, got ${burstMiddle}`);
    assert.ok(Math.max(...quietAfter) <= 25, `Quiet tail bars should be <= 25, got ${quietAfter}`);

    const mp3Metrics = computeAudioWaveformBars(buildSyntheticId3Mp3Buffer(), 24);
    assert.equal(mp3Metrics.waveformBars.length, 24);
    assert.ok(mp3Metrics.waveformBars.every((b) => Number.isInteger(b) && b >= 18 && b <= 96));

    // Mock ModelRouter exercising all 10 SourceAnchorKinds through GeminiNativeModalityParser
    const mockMultimodalRouter: ModelRouterInterface = {
      async isSlotConfigured(slot) {
        return slot === 'multimodal_ingest';
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts() {
        return { vectors: [], modelId: 'mock-embed' };
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        const mime = input.attachments?.[0]?.mimeType ?? '';
        let payload: unknown;

        if (mime === 'application/pdf') {
          payload = {
            summary: 'Municipal lighting audit with photometric table, formula, figure, and footnote.',
            meta: 'PDF Audit · 2 pages',
            dateRecorded: '2026-06-14',
            durationSec: null,
            anchors: [
              {
                anchorKind: 'paragraph',
                pageNo: 1,
                locator: 'Page 1 · Clause 1',
                startSec: null,
                endSec: null,
                bbox: { x: 8, y: 12, w: 84, h: 14 },
                speaker: null,
                rawText: 'Ticket #402 marked Lamp #07 closed at 14:10.',
                markdownTable: null,
                latex: null,
                figureCaption: null,
                footnoteMarker: null,
                acousticEvent: null,
                scene: null,
              },
              {
                anchorKind: 'speaker_turn',
                pageNo: 1,
                locator: 'Page 1 · Inspector Note',
                startSec: null,
                endSec: null,
                bbox: null,
                speaker: 'Inspector Chen',
                rawText: 'Daytime voltage tested nominal during dry weather.',
                markdownTable: null,
                latex: null,
                figureCaption: null,
                footnoteMarker: null,
                acousticEvent: null,
                scene: null,
              },
              {
                anchorKind: 'table',
                pageNo: 1,
                locator: 'Page 1 · Table 1',
                startSec: null,
                endSec: null,
                bbox: { x: 10, y: 30, w: 80, h: 25 },
                speaker: null,
                rawText: '| Pole | Lux |\n| --- | --- |\n| Lamp #07 | 1.8 |',
                markdownTable: '| Pole | Lux |\n| --- | --- |\n| Lamp #07 | 1.8 |',
                latex: null,
                figureCaption: null,
                footnoteMarker: null,
                acousticEvent: null,
                scene: null,
              },
              {
                anchorKind: 'formula',
                pageNo: 2,
                locator: 'Page 2 · Formula 1',
                startSec: null,
                endSec: null,
                bbox: null,
                speaker: null,
                rawText: 'E = Phi / A',
                markdownTable: null,
                latex: 'E = \\frac{\\Phi}{A}',
                figureCaption: null,
                footnoteMarker: null,
                acousticEvent: null,
                scene: null,
              },
              {
                anchorKind: 'figure',
                pageNo: 2,
                locator: 'Page 2 · Figure 1',
                startSec: null,
                endSec: null,
                bbox: { x: 15, y: 50, w: 70, h: 30 },
                speaker: null,
                rawText: 'Schematic of Cabinet R-04 feeder loop.',
                markdownTable: null,
                latex: null,
                figureCaption: 'Schematic of Cabinet R-04 feeder loop.',
                footnoteMarker: null,
                acousticEvent: null,
                scene: null,
              },
              {
                anchorKind: 'footnote',
                pageNo: 2,
                locator: 'Page 2 · Footnote 1',
                startSec: null,
                endSec: null,
                bbox: null,
                speaker: null,
                rawText: 'Night verification was deferred due to rain.',
                markdownTable: null,
                latex: null,
                figureCaption: null,
                footnoteMarker: '1',
                acousticEvent: null,
                scene: null,
              },
            ],
          };
        } else if (mime === 'audio/wav') {
          payload = {
            summary: 'Night walk recording with spoken narration and 120Hz relay buzz.',
            meta: 'WAV 8kHz · 00:03',
            dateRecorded: '2026-06-15',
            durationSec: null,
            anchors: [
              {
                anchorKind: 'audio_segment',
                pageNo: null,
                locator: '00:00–00:01',
                startSec: 0,
                endSec: 1,
                bbox: null,
                speaker: 'Researcher',
                rawText: 'Approaching Cabinet R-04 under dark Lamp #07.',
                markdownTable: null,
                latex: null,
                figureCaption: null,
                footnoteMarker: null,
                acousticEvent: null,
                scene: null,
              },
              {
                anchorKind: 'audio_event',
                pageNo: null,
                locator: '00:01–00:02',
                startSec: 1,
                endSec: 2,
                bbox: null,
                speaker: null,
                rawText: 'Sharp metallic 440Hz relay arcing buzz inside Cabinet R-04.',
                markdownTable: null,
                latex: null,
                figureCaption: null,
                footnoteMarker: null,
                acousticEvent: 'relay_chatter_burst',
                scene: null,
              },
            ],
          };
        } else if (mime === 'image/png') {
          payload = {
            summary: 'Night photo showing unlit Lamp #07 and oxidized Cabinet R-04.',
            meta: 'PNG · Night Photo',
            dateRecorded: '2026-06-15',
            durationSec: null,
            anchors: [
              {
                anchorKind: 'image_region',
                pageNo: null,
                locator: 'Lamp #07 Luminaire',
                startSec: null,
                endSec: null,
                bbox: { x: -10, y: 75, w: 130, h: 50 }, // intentionally out-of-bounds to verify clamping!
                speaker: null,
                rawText: 'Unlit LED luminaire head on Lamp #07 at 21:40.',
                markdownTable: null,
                latex: null,
                figureCaption: null,
                footnoteMarker: null,
                acousticEvent: null,
                scene: null,
              },
            ],
          };
        } else {
          payload = {
            summary: 'Pedestrian detour clip at East Alley north mouth.',
            meta: 'MP4 · 00:12',
            dateRecorded: '2026-06-15',
            durationSec: 12,
            anchors: [
              {
                anchorKind: 'video_keyframe',
                pageNo: null,
                locator: '00:04 · Detour Frame',
                startSec: 4,
                endSec: null,
                bbox: null,
                speaker: null,
                rawText: 'Pedestrians pause at shadow boundary and turn onto main road.',
                markdownTable: null,
                latex: null,
                figureCaption: null,
                footnoteMarker: null,
                acousticEvent: null,
                scene: 'pedestrian-detour',
              },
              {
                anchorKind: 'audio_segment',
                pageNo: null,
                locator: '00:05–00:09',
                startSec: 5,
                endSec: 9,
                bbox: null,
                speaker: null,
                rawText: 'The group changes course and walks toward the lit crossing.',
                markdownTable: null,
                latex: null,
                figureCaption: null,
                footnoteMarker: null,
                acousticEvent: null,
                scene: null,
              },
            ],
          };
        }

        return {
          data: input.outputSchema.parse(payload),
          providerId: 'mock-gemini',
          modelId: 'gemini-2.5-flash',
        };
      },
    };

    const geminiParser = new GeminiNativeModalityParser();
    const pdfParsed = await geminiParser.parse(
      {
        projectId: 'p1',
        sourceId: 'SRC-PDF',
        title: 'Audit Report',
        filename: 'audit.pdf',
        mimeType: 'application/pdf',
        buffer: buildMinimalPdfBuffer(),
      },
      { modelRouter: mockMultimodalRouter },
    );
    const wavParsed = await geminiParser.parse(
      {
        projectId: 'p1',
        sourceId: 'SRC-WAV',
        title: 'Night Audio',
        filename: 'walk.wav',
        mimeType: 'audio/wav',
        buffer: wavBuffer,
      },
      { modelRouter: mockMultimodalRouter },
    );
    const pngParsed = await geminiParser.parse(
      {
        projectId: 'p1',
        sourceId: 'SRC-PNG',
        title: 'Night Photo',
        filename: 'lamp07.png',
        mimeType: 'image/png',
        buffer: buildMinimalPngBuffer(),
      },
      { modelRouter: mockMultimodalRouter },
    );
    const mp4Parsed = await geminiParser.parse(
      {
        projectId: 'p1',
        sourceId: 'SRC-MP4',
        title: 'Detour Video',
        filename: 'detour.mp4',
        mimeType: 'video/mp4',
        buffer: buildMinimalMp4Buffer(),
      },
      { modelRouter: mockMultimodalRouter },
    );

    const observedKinds = new Set<SourceAnchorKind>([
      ...pdfParsed.anchors.map((a) => a.anchorKind),
      ...wavParsed.anchors.map((a) => a.anchorKind),
      ...pngParsed.anchors.map((a) => a.anchorKind),
      ...mp4Parsed.anchors.map((a) => a.anchorKind),
    ]);
    assert.equal(observedKinds.size, 10, 'All 10 PP-Structure anchor_kinds must be produced');
    assert.equal(wavParsed.waveform?.length, 24);
    assert.equal(wavParsed.durationSec, 3);
    assert.deepEqual(pngParsed.anchors[0]?.bboxJson, { x: 0, y: 75, w: 100, h: 25 });
    assert.ok(mp4Parsed.anchors.some((a) => a.anchorKind === 'video_keyframe'));
    assert.ok(mp4Parsed.anchors.some((a) => a.anchorKind === 'audio_segment'));

    // DeterministicTextParser on RICH_MARKDOWN_NOTE (zero LLM calls)
    const textParser = new DeterministicTextParser();
    const noteParsed = await textParser.parse({
      projectId: 'p1',
      sourceId: 'SRC-NOTE',
      title: 'Walkthrough Note',
      filename: 'note.md',
      mimeType: 'text/markdown',
      textContent: RICH_MARKDOWN_NOTE,
    });
    const noteKinds = new Set(noteParsed.anchors.map((a) => a.anchorKind));
    for (const expectedKind of [
      'paragraph',
      'speaker_turn',
      'table',
      'formula',
      'figure',
      'footnote',
    ] as const) {
      assert.ok(
        noteKinds.has(expectedKind),
        `DeterministicTextParser should emit "${expectedKind}" anchor`,
      );
    }

    // Custom PP-Structure plugin registration overrides built-in PDF parser
    const registry: ModalityParserRegistry = createDefaultModalityParser();
    const ppStructureStub: ModalityParserAdapter = {
      id: 'pp-structure-v3-pdf',
      canParse: (desc) => desc.hasBinaryBuffer && desc.mimeType === 'application/pdf',
      async parse(inp) {
        return {
          modality: 'document',
          mimeType: inp.mimeType,
          summary: 'Parsed via custom PP-Structure layout engine',
          meta: 'PP-Structure · 1 table',
          dateRecorded: '2026-06-20',
          durationSec: null,
          waveform: null,
          anchors: [
            {
              id: `${inp.sourceId}-pp-01`,
              anchorKind: 'table',
              pageNo: 1,
              locator: 'Page 1 · PP-Table 1',
              startSec: null,
              endSec: null,
              bboxJson: { x: 12, y: 20, w: 76, h: 40 },
              speaker: null,
              rawText: '| Col A | Col B |\n| --- | --- |\n| 1 | 2 |',
              structuredPayloadJson: { markdownTable: '| Col A | Col B |\n| --- | --- |\n| 1 | 2 |' },
              sortOrder: 0,
            },
          ],
          parserId: 'pp-structure-v3-pdf',
          providerId: null,
          modelId: null,
        };
      },
    };
    registry.register(ppStructureStub);

    const customPdfRes = await registry.parse(
      {
        projectId: 'p1',
        sourceId: 'SRC-PP',
        title: 'PP Test',
        filename: 'layout.pdf',
        mimeType: 'application/pdf',
        buffer: buildMinimalPdfBuffer(),
      },
      { modelRouter: mockMultimodalRouter },
    );
    assert.equal(customPdfRes.parserId, 'pp-structure-v3-pdf');
  });

  it('Test 7: Skill 1 (multimodal-slicer) ingests binary PDF/WAV/PNG/MP4 & Markdown notes cleanly under ZERO API keys (local parser + deterministic 768-d embeddings + Strict Curate-First 0-row proof)', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());

    const { project } = await createBlankProject(dbCtx.db, { title: 'Offline Guardrail Project' });
    const blobsDir = path.join(SUITE_SCRATCH_ROOT, 'sk1_offline_blobs');
    const blobStorage = new LocalFsBlobStorage(blobsDir);
    const unconfiguredRouter = createModelRouter({
      db: dbCtx.db,
      secretKeyPath: path.join(SUITE_SCRATCH_ROOT, 'sk1_offline_keys', '.secret.key'),
      ...isolatedRouterDefaults('sk1_offline'),
      scratchDir: path.join(SUITE_SCRATCH_ROOT, 'sk1_offline_scratch'),
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      env: isolatedRouterEnv('sk1_offline'),
    });

    const ctx = {
      db: dbCtx.db,
      blobStorage,
      modelRouter: unconfiguredRouter,
      projectId: project.id,
    };

    // Binary PDF, WAV, PNG, MP4 must ALL ingest cleanly with zero API keys via local parser + deterministic embeddings
    const binaryFixtures = [
      { filename: 'audit.pdf', mimeType: 'application/pdf', buf: buildMinimalPdfBuffer() },
      { filename: 'walk.wav', mimeType: 'audio/wav', buf: buildAmplitudeBurstWavBuffer() },
      { filename: 'photo.png', mimeType: 'image/png', buf: buildMinimalPngBuffer() },
      { filename: 'clip.mp4', mimeType: 'video/mp4', buf: buildMinimalMp4Buffer() },
    ];

    let createdThemesTotal = 0;
    for (const fix of binaryFixtures) {
      const binRes = await multimodalSlicerSkill.run(
        {
          title: fix.filename,
          filename: fix.filename,
          mimeType: fix.mimeType,
          fileBase64: fix.buf.toString('base64'),
        },
        ctx,
      );
      assert.equal(binRes.source.hasBlob, true);
      assert.ok(binRes.anchorCount >= 1, `${fix.filename} must produce >= 1 local anchor`);
      assert.ok(binRes.slices.length >= 1, `${fix.filename} must produce >= 1 slice`);
      assert.equal(binRes.embeddedSliceCount, binRes.slices.length);
      createdThemesTotal += binRes.createdThemes.length;
    }

    // Verify all 4 binary sources, anchors, slices, and blobs persisted with Strict Curate-First 0 Stage 02/03 rows
    const [
      persistedSources,
      persistedAnchors,
      persistedSlices,
      ets,
      rts,
      nodes,
      mentions,
      triples,
      lenses,
    ] = await Promise.all([
      dbCtx.db.select().from(schema.sources).where(eq(schema.sources.projectId, project.id)),
      dbCtx.db.select().from(schema.sourceAnchors).where(eq(schema.sourceAnchors.projectId, project.id)),
      dbCtx.db.select().from(schema.dataSlices).where(eq(schema.dataSlices.projectId, project.id)),
      dbCtx.db.select().from(schema.ontologyEntityTypes).where(eq(schema.ontologyEntityTypes.projectId, project.id)),
      dbCtx.db.select().from(schema.ontologyRelationTypes).where(eq(schema.ontologyRelationTypes.projectId, project.id)),
      dbCtx.db.select().from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, project.id)),
      dbCtx.db.select().from(schema.entityMentions).where(eq(schema.entityMentions.projectId, project.id)),
      dbCtx.db.select().from(schema.relationTriples).where(eq(schema.relationTriples.projectId, project.id)),
      dbCtx.db.select().from(schema.ontologyLenses).where(eq(schema.ontologyLenses.projectId, project.id)),
    ]);
    assert.equal(persistedSources.length, 4);
    assert.ok(persistedAnchors.length >= 4);
    assert.ok(persistedSlices.length >= 4);
    assert.equal(ets.length, 0);
    assert.equal(rts.length, 0);
    assert.equal(nodes.length, 0);
    assert.equal(mentions.length, 0);
    assert.equal(triples.length, 0);
    assert.equal(lenses.length, 0);
    const projBlobDir = path.join(blobsDir, project.id);
    assert.equal(fs.existsSync(projBlobDir), true, 'Blobs should be written on local binary upload');

    // Researcher Markdown note succeeds offline with 0 API keys & receives deterministic 768-d embeddings!
    const noteRes = await multimodalSlicerSkill.run(
      {
        title: 'East Alley Dusk Walkthrough',
        content: RICH_MARKDOWN_NOTE,
      },
      ctx,
    );

    assert.equal(noteRes.source.modality, 'document');
    assert.ok(noteRes.anchorCount >= 6);
    assert.ok(noteRes.slices.length >= 6);
    assert.equal(noteRes.embeddedSliceCount, noteRes.slices.length);
    createdThemesTotal += noteRes.createdThemes.length;
    assert.ok(createdThemesTotal >= 1);
    assert.ok((noteRes.workspace.projectThemes?.length ?? 0) >= 1);
    for (const sl of noteRes.slices) {
      assert.ok(sl.boundary.length > 20, 'Every slice must synthesize a non-empty epistemic boundary');
      assert.ok(sl.signals.length >= 1);
      assert.ok(sl.themes.length >= 1);
    }
  });

  it('Test 8: Skill 1 (multimodal-slicer) full PDF/WAV/PNG/MP4 ingestion, dynamic project_themes parity & STRICT CURATE-FIRST 0-row proof', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());

    const { project } = await createBlankProject(dbCtx.db, { title: 'Curate-First Multimodal Project' });
    const blobStorage = new LocalFsBlobStorage(path.join(SUITE_SCRATCH_ROOT, 'sk1_full_blobs'));

    const skillDoc = loadSkillMarkdown(multimodalSlicerSkill.skillMdPath);
    assert.equal(skillDoc.frontmatter.name, 'multimodal-slicer');
    assert.equal(skillDoc.frontmatter.slot, 'multimodal_ingest');

    const mockRouter: ModelRouterInterface = {
      async isSlotConfigured() {
        return true;
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts(texts) {
        return {
          modelId: 'gemini-embedding-001',
          vectors: texts.map((txt, idx) =>
            makeDirectionalBasisVector(txt.toLowerCase().includes('relay') ? 10 : 20 + idx, 1),
          ),
        };
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        assert.equal(input.slot, 'multimodal_ingest');
        if (input.schemaName === 'gemini_modality_parse') {
          const mime = input.attachments?.[0]?.mimeType ?? '';
          if (mime === 'application/pdf') {
            return {
              providerId: 'mock-gemini',
              modelId: 'gemini-2.5-flash',
              data: input.outputSchema.parse({
                summary: 'Daytime ticket closure audit for Lamp #07.',
                meta: 'PDF · 2 pages',
                dateRecorded: '2026-06-14',
                durationSec: null,
                anchors: [
                  {
                    anchorKind: 'table',
                    pageNo: 1,
                    locator: 'Page 1 · Table 1',
                    startSec: null,
                    endSec: null,
                    bbox: { x: 10, y: 25, w: 80, h: 30 },
                    speaker: null,
                    rawText: '| Ticket | Asset | Daytime Status |\n| --- | --- | --- |\n| #402 | Lamp #07 | Closed 14:10 |',
                    markdownTable: '| Ticket | Asset | Daytime Status |\n| --- | --- | --- |\n| #402 | Lamp #07 | Closed 14:10 |',
                    latex: null,
                    figureCaption: null,
                    footnoteMarker: null,
                    acousticEvent: null,
                    scene: null,
                  },
                ],
              }),
            };
          }
          if (mime === 'audio/wav') {
            return {
              providerId: 'mock-gemini',
              modelId: 'gemini-2.5-flash',
              data: input.outputSchema.parse({
                summary: 'Nighttime Cabinet R-04 relay chatter recording.',
                meta: 'WAV · 00:03',
                dateRecorded: '2026-06-15',
                durationSec: null,
                anchors: [
                  {
                    anchorKind: 'audio_event',
                    pageNo: null,
                    locator: '00:01–00:02',
                    startSec: 1,
                    endSec: 2,
                    bbox: null,
                    speaker: null,
                    rawText: 'Metallic 440Hz relay chatter inside Cabinet R-04.',
                    markdownTable: null,
                    latex: null,
                    figureCaption: null,
                    footnoteMarker: null,
                    acousticEvent: 'relay_arcing',
                    scene: null,
                  },
                ],
              }),
            };
          }
          if (mime === 'image/png') {
            return {
              providerId: 'mock-gemini',
              modelId: 'gemini-2.5-flash',
              data: input.outputSchema.parse({
                summary: 'Night photo of dark Lamp #07 and Cabinet R-04.',
                meta: 'PNG · Night Photo',
                dateRecorded: '2026-06-15',
                durationSec: null,
                anchors: [
                  {
                    anchorKind: 'image_region',
                    pageNo: null,
                    locator: 'Box #1 · Lamp #07 Head',
                    startSec: null,
                    endSec: null,
                    bbox: { x: 22, y: 14, w: 48, h: 36 },
                    speaker: null,
                    rawText: 'Lamp #07 completely dark at 21:45 despite closed daytime ticket.',
                    markdownTable: null,
                    latex: null,
                    figureCaption: null,
                    footnoteMarker: null,
                    acousticEvent: null,
                    scene: null,
                  },
                ],
              }),
            };
          }
          return {
            providerId: 'mock-gemini',
            modelId: 'gemini-2.5-flash',
            data: input.outputSchema.parse({
              summary: 'Video clip of residents detouring around dark East Alley mouth.',
              meta: 'MP4 · 00:10',
              dateRecorded: '2026-06-15',
              durationSec: 10,
              anchors: [
                {
                  anchorKind: 'video_keyframe',
                  pageNo: null,
                  locator: '00:03 · Detour Turn',
                  startSec: 3,
                  endSec: 4,
                  bbox: null,
                  speaker: null,
                  rawText: 'Two residents stop at unlit Lamp #07 cone and detour west.',
                  markdownTable: null,
                  latex: null,
                  figureCaption: null,
                  footnoteMarker: null,
                  acousticEvent: null,
                  scene: 'pedestrian-detour',
                },
                {
                  anchorKind: 'audio_segment',
                  pageNo: null,
                  locator: '00:04–00:08',
                  startSec: 4,
                  endSec: 8,
                  bbox: null,
                  speaker: null,
                  rawText: 'Two residents continue west after the turn.',
                  markdownTable: null,
                  latex: null,
                  figureCaption: null,
                  footnoteMarker: null,
                  acousticEvent: null,
                  scene: null,
                },
              ],
            }),
          };
        }

        // Slice synthesis (`multimodal_slice_synthesis`)
        const anchorMatch = /\[([^\]]+)\]\s+kind=([a-z_]+)/.exec(input.userPrompt);
        const anchorId = anchorMatch?.[1] ?? 'SRC-01-anc-01';
        const isRelay = input.userPrompt.includes('Cabinet R-04');
        return {
          providerId: 'mock-gemini',
          modelId: 'gemini-2.5-flash',
          data: input.outputSchema.parse({
            newThemes: [
              {
                slug: 'thermal-relay-fault',
                label: 'Thermal Relay Faults',
                takeaway: 'Cabinet R-04 relay contacts chatter and drop load after dusk cooling.',
                description: 'Hardware switching faults observed in humid night conditions.',
              },
              {
                slug: 'record-vs-night-reality',
                label: 'Record vs Night Reality',
                takeaway: 'Daytime closed maintenance tickets diverge from 21:00 darkness.',
                description: 'Cross-temporal discrepancy between daytime inspection logs and night illumination.',
              },
            ],
            slices: [
              {
                anchorId,
                method: 'Multimodal Grounded',
                headline: isRelay
                  ? 'Cabinet R-04 Relay Chatter Burst'
                  : 'Lamp #07 Night Darkness Observation',
                summary: 'Empirical Stage 01 observation grounded in multimodal anchor.',
                fields: [{ label: 'Asset', value: isRelay ? 'Cabinet R-04' : 'Lamp #07' }],
                signals: isRelay ? ['Relay R-04', 'Lamp #07'] : ['Lamp #07', 'Ticket #402'],
                themeSlugs: isRelay
                  ? ['thermal-relay-fault']
                  : ['record-vs-night-reality'],
                epistemicBoundary:
                  'Proves localized anomaly at the recorded timestamp, but cannot establish circuit-wide causation without cross-modal synthesis.',
                rawQuote: 'Lamp #07 / Cabinet R-04 field observation.',
                highlightSpan: 'Cabinet R-04',
              },
            ],
          }),
        };
      },
    };

    const slicer = createMultimodalSlicerSkill();
    const stepLabels: string[] = [];
    const ctx = {
      db: dbCtx.db,
      blobStorage,
      modelRouter: mockRouter,
      projectId: project.id,
      emitStep: (s: string) => stepLabels.push(s),
    };

    const pdfOut = await slicer.run(
      {
        title: 'Ticket 402 Audit',
        filename: 'ticket_402.pdf',
        mimeType: 'application/pdf',
        fileBase64: buildMinimalPdfBuffer().toString('base64'),
      },
      ctx,
    );
    const wavOut = await slicer.run(
      {
        title: 'Cabinet R-04 Audio',
        filename: 'cabinet_r04.wav',
        mimeType: 'audio/wav',
        fileBase64: buildAmplitudeBurstWavBuffer().toString('base64'),
      },
      ctx,
    );
    const pngOut = await slicer.run(
      {
        title: 'Lamp 07 Night Photo',
        filename: 'lamp_07.png',
        mimeType: 'image/png',
        fileBase64: buildMinimalPngBuffer().toString('base64'),
      },
      ctx,
    );
    const mp4Out = await slicer.run(
      {
        title: 'Alley Detour Clip',
        filename: 'alley_detour.mp4',
        mimeType: 'video/mp4',
        fileBase64: buildMinimalMp4Buffer().toString('base64'),
      },
      ctx,
    );

    assert.ok(stepLabels.length >= 4);
    assert.equal(pdfOut.source.hasBlob, true);

    // WAV waveform & audioRangeSec hydration
    assert.equal(wavOut.source.waveform?.length, 24);
    assert.deepEqual(wavOut.slices[0]?.audioRangeSec, [1, 2]);

    // PNG imageUrl === mediaUrl + regions + slice.regionId hydration
    assert.ok(pngOut.source.mediaUrl?.includes(`/api/projects/${project.id}/sources/`));
    assert.equal(pngOut.source.imageUrl, pngOut.source.mediaUrl);
    assert.equal(pngOut.source.regions?.length, 1);
    assert.equal(pngOut.slices[0]?.regionId, pngOut.source.regions?.[0]?.id);

    // MP4 dual anchors: both keyframes and segments hydrated + keyframeId & videoRangeSec
    assert.ok((mp4Out.source.keyframes?.length ?? 0) >= 1);
    assert.ok((mp4Out.source.segments?.length ?? 0) >= 1);
    assert.equal(mp4Out.slices[0]?.keyframeId, mp4Out.source.keyframes?.[0]?.id);
    assert.deepEqual(mp4Out.slices[0]?.videoRangeSec, [3, 4]);

    // Dynamic project_themes PK scoping & computeSliceDistribution parity
    const finalWorkspace = mp4Out.workspace;
    assert.equal(finalWorkspace.sources.length, 4);
    assert.equal(finalWorkspace.slices.length, 4);
    assert.equal(finalWorkspace.projectThemes?.length, 2);
    for (const th of finalWorkspace.projectThemes ?? []) {
      assert.equal(th.id, `${project.id}::theme::${th.slug}`);
      assert.ok(th.takeaway.length > 5);
    }

    const themeDist = computeSliceDistribution({
      sources: finalWorkspace.sources,
      slices: finalWorkspace.slices,
      sourceFilterId: null,
      modalityFilter: null,
      mode: 'themes',
      projectThemes: finalWorkspace.projectThemes,
    });
    assert.equal(themeDist.items.length, 2);
    assert.ok(themeDist.items.every((item) => item.totalCount >= 1));

    // Verify 768-d embeddings stored in DB
    const dbSlices = await dbCtx.db
      .select()
      .from(schema.dataSlices)
      .where(eq(schema.dataSlices.projectId, project.id));
    assert.equal(dbSlices.length, 4);
    for (const row of dbSlices) {
      assert.equal(row.embedding?.length, 768);
    }

    // STRICT CURATE-FIRST IRON PROOF: 0 rows in ALL Stage 02/03 Ontology, KG, Override & Artifact tables!
    const [
      entTypes,
      relTypes,
      lenses,
      memberships,
      nodes,
      mentions,
      triples,
      tripleSlices,
      overrides,
      artifacts,
    ] = await Promise.all([
      dbCtx.db.select().from(schema.ontologyEntityTypes).where(eq(schema.ontologyEntityTypes.projectId, project.id)),
      dbCtx.db.select().from(schema.ontologyRelationTypes).where(eq(schema.ontologyRelationTypes.projectId, project.id)),
      dbCtx.db.select().from(schema.ontologyLenses).where(eq(schema.ontologyLenses.projectId, project.id)),
      dbCtx.db.select().from(schema.lensTypeMemberships).where(eq(schema.lensTypeMemberships.projectId, project.id)),
      dbCtx.db.select().from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, project.id)),
      dbCtx.db.select().from(schema.entityMentions).where(eq(schema.entityMentions.projectId, project.id)),
      dbCtx.db.select().from(schema.relationTriples).where(eq(schema.relationTriples.projectId, project.id)),
      dbCtx.db.select().from(schema.tripleSlices).where(eq(schema.tripleSlices.projectId, project.id)),
      dbCtx.db.select().from(schema.userGraphOverrides).where(eq(schema.userGraphOverrides.projectId, project.id)),
      dbCtx.db.select().from(schema.artifacts).where(eq(schema.artifacts.projectId, project.id)),
    ]);

    assert.equal(entTypes.length, 0);
    assert.equal(relTypes.length, 0);
    assert.equal(lenses.length, 0);
    assert.equal(memberships.length, 0);
    assert.equal(nodes.length, 0);
    assert.equal(mentions.length, 0);
    assert.equal(triples.length, 0);
    assert.equal(tripleSlices.length, 0);
    assert.equal(overrides.length, 0);
    assert.equal(artifacts.length, 0);
    assert.equal(finalWorkspace.ontologyColdStart, true);
  });

  it('Test 9: Skill 2 (curation-scoper) hybrid pgvector <=> cosine similarity + multi-dimensional SQL scoping', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());

    const blobStorage = new LocalFsBlobStorage(path.join(SUITE_SCRATCH_ROOT, 'sk2_blobs'));
    const { projectId } = await seedCase04(dbCtx.db, { makeActive: true });

    const skillDoc = loadSkillMarkdown(curationScoperSkill.skillMdPath);
    assert.equal(skillDoc.frontmatter.name, 'curation-scoper');
    assert.equal(skillDoc.frontmatter.slot, 'fast_extract');

    // Assign crisp orthogonal 768-d vectors to specific Case #04 slices to prove genuine pgvector `<=>` ranking & filtering
    const relayVec = makeDirectionalBasisVector(0);
    const mobilityVec = makeDirectionalBasisVector(1);
    const orthogonalVec = makeDirectionalBasisVector(2);
    let embeddingSpaceId = 'test-gemini-embedding';

    await dbCtx.db
      .update(schema.dataSlices)
      .set({ embedding: orthogonalVec, embeddingSpaceId })
      .where(eq(schema.dataSlices.projectId, projectId));
    await dbCtx.db
      .update(schema.dataSlices)
      .set({ embedding: relayVec })
      .where(eq(schema.dataSlices.id, 'SLC-06')); // SRC-03 audio slice (Cabinet R-04 buzz)
    await dbCtx.db
      .update(schema.dataSlices)
      .set({ embedding: makeDirectionalBasisVector(0, 1) })
      .where(eq(schema.dataSlices.id, 'SLC-08')); // SRC-04 image slice
    await dbCtx.db
      .update(schema.dataSlices)
      .set({ embedding: mobilityVec })
      .where(eq(schema.dataSlices.id, 'SLC-10')); // SRC-05 video slice
    await dbCtx.db.update(schema.dataSlices)
      .set({ embedding: relayVec, embeddingSpaceId: 'old-provider-same-model' })
      .where(eq(schema.dataSlices.id, 'SLC-01'));
    await dbCtx.db.update(schema.dataSlices)
      .set({ embedding: relayVec, embeddingSpaceId: null })
      .where(eq(schema.dataSlices.id, 'SLC-02'));

    let nextCompiledPlan: Record<string, unknown> = {};
    const isQueryFlags: boolean[] = [];

    const scoperRouter: ModelRouterInterface = {
      async isSlotConfigured(slot) {
        return slot === 'fast_extract' || slot === 'embedding';
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts(_texts, opts) {
        isQueryFlags.push(Boolean(opts?.isQuery));
        return {
          modelId: 'gemini-embedding-001',
          vectors: [relayVec],
          embeddingSpaceId,
        };
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        return {
          providerId: 'mock-fast',
          modelId: 'gemini-2.5-flash',
          data: input.outputSchema.parse(nextCompiledPlan),
        };
      },
    };

    const ctx = {
      db: dbCtx.db,
      blobStorage,
      modelRouter: scoperRouter,
      projectId,
    };

    // 1. Pure semantic pgvector `<=>` threshold + topK ranking (`SLC-06` exact 1.0, `SLC-08` ~0.97, others 0.0)
    nextCompiledPlan = {
      mode: 'filter',
      modalities: null,
      sourceIds: null,
      excludeSourceIds: null,
      includeSourceIds: null,
      themeSlugs: null,
      signals: null,
      keywords: null,
      semanticQuery: 'oxidized relay chattering inside junction cabinet',
      minSimilarity: 0.85,
      topK: 2,
      rationale: 'Semantic cosine match for relay hardware faults.',
    };

    const semRes = await curationScoperSkill.run(
      { prompt: '聚焦继电器触点异响相关切片' },
      ctx,
    );
    assert.equal(isQueryFlags[0], true, 'curation-scoper must request query embeddings with isQuery: true');
    assert.equal(semRes.usedSemanticVector, true);
    assert.equal(semRes.zeroMatchSafeguard, false);
    assert.deepEqual(semRes.matchedSliceIds, ['SLC-06', 'SLC-08'], 'SLC-06 (sim=1.0) must rank ahead of SLC-08 (sim≈0.97)');
    assert.equal(semRes.focusedSliceCount, 2);

    const focusedInWs = semRes.workspace.slices.filter((s) => s.focused).map((s) => s.id).sort();
    assert.deepEqual(focusedInWs, ['SLC-06', 'SLC-08']);
    const includedSources = semRes.workspace.sources.filter((s) => s.included).map((s) => s.id).sort();
    assert.deepEqual(includedSources, ['SRC-03', 'SRC-04']);

    embeddingSpaceId = 'new-provider-same-model';
    const afterSwitch = await curationScoperSkill.run({ prompt: 'Scope to relay hardware' }, ctx);
    assert.equal(afterSwitch.usedSemanticVector, false);
    assert.equal(afterSwitch.zeroMatchSafeguard, true);
    assert.deepEqual(afterSwitch.workspace.slices.filter((s) => s.focused).map((s) => s.id).sort(), focusedInWs);

    const semanticQuery = 'oxidized relay chattering inside junction cabinet';
    await dbCtx.db.update(schema.dataSlices)
      .set({ embedding: relayVec, embeddingSpaceId })
      .where(eq(schema.dataSlices.id, 'SLC-08'));
    await dbCtx.db.update(schema.dataSlices)
      .set({
        embedding: computeDeterministicTextEmbedding768(semanticQuery),
        embeddingSpaceId: DETERMINISTIC_EMBEDDING_SPACE_ID,
      })
      .where(eq(schema.dataSlices.id, 'SLC-06'));
    nextCompiledPlan = { ...nextCompiledPlan, modalities: ['audio'], semanticQuery };
    const filteredSpace = await curationScoperSkill.run({ prompt: 'Find relay hardware in audio' }, ctx);
    assert.equal(filteredSpace.usedSemanticVector, true);
    assert.equal(filteredSpace.zeroMatchSafeguard, false);
    assert.deepEqual(filteredSpace.matchedSliceIds, ['SLC-06']);

    // 2. Multi-dimensional SQL filter: modalities + themeSlugs + sig-... signal slug + excludeSourceIds
    assert.equal(curationScoperSchemas.slugifySignalFilterId('#07 号路灯'), 'sig-07-号路灯');
    assert.equal(curationScoperSchemas.slugifySignalFilterId('东巷路口'), 'sig-东巷路口');
    assert.equal(curationScoperSchemas.slugifySignalFilterId('南街'), 'sig-南街');

    nextCompiledPlan = {
      mode: 'filter',
      modalities: ['document', 'image'],
      sourceIds: null,
      excludeSourceIds: ['SRC-02'],
      includeSourceIds: null,
      themeSlugs: ['contradiction'],
      signals: ['sig-07-号路灯'],
      keywords: ['#07 号路灯'],
      semanticQuery: null,
      minSimilarity: null,
      topK: null,
      rationale: 'Document & photo contradiction slices mentioning #07 号路灯 excluding SRC-02.',
    };

    const multiRes = await curationScoperSkill.run(
      { prompt: '筛选提及 #07 号路灯的文档和照片矛盾切片，排除访谈 SRC-02' },
      ctx,
    );
    assert.ok(multiRes.matchedSliceIds.length >= 1);
    for (const sl of multiRes.workspace.slices.filter((s) => s.focused)) {
      assert.notEqual(sl.sourceId, 'SRC-02');
      assert.ok(sl.themes.includes('contradiction'));
      assert.ok(sl.signals.some((sig) => sig.includes('#07 号路灯')));
    }
    assert.equal(
      multiRes.workspace.sources.find((s) => s.id === 'SRC-02')?.included,
      false,
    );
  });

  it('Test 10: Skill 2 (curation-scoper) 0-match safeguard, reset_all restoration & unconfigured fast_extract error', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());

    const blobStorage = new LocalFsBlobStorage(path.join(SUITE_SCRATCH_ROOT, 'sk2_safeguard_blobs'));
    const { projectId } = await seedCase04(dbCtx.db, { makeActive: true });

    let modeToReturn: 'impossible' | 'reset' = 'impossible';
    const router: ModelRouterInterface = {
      async isSlotConfigured(slot) {
        return slot === 'fast_extract'; // embedding intentionally false -> tests deterministic Case #04 hash fallback too!
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts() {
        throw new Error('embedding slot unconfigured');
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        const payload =
          modeToReturn === 'impossible'
            ? {
                mode: 'filter',
                modalities: ['audio'],
                sourceIds: ['SRC-03'],
                excludeSourceIds: null,
                includeSourceIds: null,
                themeSlugs: ['nonexistent-mars-colony-theme'],
                signals: ['Quantum Subspace Beacon 999'],
                keywords: ['zzz_impossible_keyword_xyz'],
                semanticQuery: 'mars rover telemetry',
                minSimilarity: 0.99,
                topK: 3,
                rationale: 'Impossible filter test.',
              }
            : {
                mode: 'reset_all',
                modalities: null,
                sourceIds: null,
                excludeSourceIds: null,
                includeSourceIds: null,
                themeSlugs: null,
                signals: null,
                keywords: null,
                semanticQuery: null,
                minSimilarity: null,
                topK: null,
                rationale: 'Reset all filters.',
              };
        return {
          providerId: 'mock-fast',
          modelId: 'gemini-2.5-flash',
          data: input.outputSchema.parse(payload),
        };
      },
    };

    const ctx = {
      db: dbCtx.db,
      blobStorage,
      modelRouter: router,
      projectId,
    };

    // First narrow to a known 3-slice scope via explicitFilters (SRC-03 has SLC-05, SLC-06, SLC-07)
    const narrowRes = await curationScoperSkill.run(
      {
        explicitFilters: {
          mode: 'filter',
          sourceIds: ['SRC-03'],
        },
      },
      ctx,
    );
    assert.equal(narrowRes.focusedSliceCount, 3);
    const priorFocusedIds = narrowRes.workspace.slices
      .filter((s) => s.focused)
      .map((s) => s.id)
      .sort();
    assert.deepEqual(priorFocusedIds, ['SLC-05', 'SLC-06', 'SLC-07']);

    // 1. Impossible filter -> 0-match safeguard preserves ['SLC-05', 'SLC-06', 'SLC-07'] untouched!
    modeToReturn = 'impossible';
    const zeroRes = await curationScoperSkill.run(
      { prompt: '查找火星基地量子信标切片' },
      ctx,
    );
    assert.equal(zeroRes.zeroMatchSafeguard, true);
    assert.deepEqual(zeroRes.matchedSliceIds, []);
    assert.equal(zeroRes.focusedSliceCount, 3);
    assert.deepEqual(
      zeroRes.workspace.slices
        .filter((s) => s.focused)
        .map((s) => s.id)
        .sort(),
      ['SLC-05', 'SLC-06', 'SLC-07'],
      '0-match safeguard MUST preserve prior focused slices',
    );
    assert.match(zeroRes.pageUpdate.summary, /preserved 3 focused slices/i);

    // 2. reset_all -> restores all 11 Case #04 slices and 5 active sources
    modeToReturn = 'reset';
    const resetRes = await curationScoperSkill.run(
      { prompt: '显示全部切片，清除筛选' },
      ctx,
    );
    assert.equal(resetRes.mode, 'reset_all');
    assert.equal(resetRes.focusedSliceCount, 11);
    assert.equal(resetRes.workspace.slices.every((s) => s.focused), true);
    assert.equal(resetRes.workspace.sources.every((s) => s.included), true);

    // 3. Unconfigured fast_extract without explicitFilters throws ModelNotConfiguredError('fast_extract')
    const emptyRouter = createModelRouter({
      db: dbCtx.db,
      secretKeyPath: path.join(SUITE_SCRATCH_ROOT, 'sk2_empty_keys', '.secret.key'),
      ...isolatedRouterDefaults('sk2_empty'),
      scratchDir: path.join(SUITE_SCRATCH_ROOT, 'sk2_empty_scratch'),
      env: isolatedRouterEnv('sk2_empty'),
    });
    await assert.rejects(
      () =>
        curationScoperSkill.run(
          { prompt: '只看音频切片' },
          {
            db: dbCtx.db,
            blobStorage,
            modelRouter: emptyRouter,
            projectId,
          },
        ),
      (err: unknown) =>
        err instanceof ModelNotConfiguredError && err.slot === 'fast_extract',
    );
  });

  it('Test 11: Round 2 Regression — Strict JSON Schema Audit (0 violations across all M2 Zod exports), OutputSchema deep-equality, Codex authMode/exit-1, Vertex prefixed embed batching & Router placeholder/pruning', async (t) => {
    // 1. Audit EVERY exported Zod schema across all M2 files with zodToStrictJsonSchema
    const moduleEntries: Array<[string, Record<string, unknown>]> = [
      ['modalityParser.ts', modalityParserExports as Record<string, unknown>],
      ['model-onboarding/schema.ts', modelOnboardingSchemas as Record<string, unknown>],
      ['multimodal-slicer/schema.ts', multimodalSlicerSchemas as Record<string, unknown>],
      ['curation-scoper/schema.ts', curationScoperSchemas as Record<string, unknown>],
    ];

    const violations: string[] = [];
    let checkedSchemas = 0;

    const inspectJsonSchemaNode = (node: unknown, pathLabel: string): void => {
      if (Array.isArray(node)) {
        node.forEach((item, idx) => inspectJsonSchemaNode(item, `${pathLabel}[${idx}]`));
        return;
      }
      if (!node || typeof node !== 'object') {
        return;
      }
      const obj = node as Record<string, unknown>;
      if ('$schema' in obj) {
        violations.push(`${pathLabel}: unexpected $schema property`);
      }

      const isObjectType =
        obj.type === 'object' ||
        (Array.isArray(obj.type) && obj.type.includes('object')) ||
        (obj.properties !== undefined && typeof obj.properties === 'object' && obj.properties !== null);

      if (isObjectType) {
        if (obj.additionalProperties !== false) {
          violations.push(
            `${pathLabel}: expected additionalProperties === false, got ${JSON.stringify(obj.additionalProperties)}`,
          );
        }
        const props =
          obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)
            ? (obj.properties as Record<string, unknown>)
            : {};
        const propKeys = Object.keys(props);
        const reqArr = Array.isArray(obj.required) ? (obj.required as string[]) : null;
        if (!reqArr) {
          violations.push(`${pathLabel}: missing required array on object schema`);
        } else {
          for (const k of propKeys) {
            if (!reqArr.includes(k)) {
              violations.push(`${pathLabel}: property "${k}" missing from required array`);
            }
          }
        }
      }

      for (const [k, v] of Object.entries(obj)) {
        if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
          for (const [propName, propVal] of Object.entries(v as Record<string, unknown>)) {
            inspectJsonSchemaNode(propVal, `${pathLabel}.properties.${propName}`);
          }
        } else {
          inspectJsonSchemaNode(v, `${pathLabel}.${k}`);
        }
      }
    };

    for (const [modName, modExports] of moduleEntries) {
      for (const [exportName, val] of Object.entries(modExports)) {
        if (val instanceof z.ZodType) {
          checkedSchemas += 1;
          const strictSchema = zodToStrictJsonSchema(val);
          inspectJsonSchemaNode(strictSchema, `${modName}::${exportName}`);
        }
      }
    }

    assert.ok(checkedSchemas >= 30, `Expected >= 30 exported M2 Zod schemas, checked ${checkedSchemas}`);
    assert.deepEqual(
      violations,
      [],
      `Expected 0 strict JSON Schema violations across M2, found:\n${violations.join('\n')}`,
    );

    // 2. Codex CLI realistic authMode classification & exit-1 rejection
    const codexDir = path.join(SUITE_SCRATCH_ROOT, 'r2_codex_modes');
    await fsp.mkdir(codexDir, { recursive: true, mode: 0o700 });
    const codexBin = path.join(codexDir, 'codex');
    const codexModeScript = `#!/usr/bin/env node
const mode = process.env.CODEX_TEST_MODE || 'chatgpt';
if (mode === 'sk_proj') {
  process.stdout.write('Logged in using an API key - sk-proj-***9f1a\\n');
  process.exit(0);
}
if (mode === 'workload_provider') {
  process.stdout.write('Logged in using Agent Identity (workload provider)\\n');
  process.exit(0);
}
if (mode === 'expired_exit_1') {
  process.stderr.write('Error: previously authenticated session expired; re-login required\\n');
  process.exit(1);
}
process.stdout.write('Logged in using ChatGPT Pro subscription\\n');
process.exit(0);
`;
    await fsp.writeFile(codexBin, codexModeScript, { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(codexBin, 0o755);

    const skProjStatus = await getCodexCliStatus({
      codexPath: codexBin,
      scratchDir: path.join(codexDir, 'scratch'),
      env: { ...process.env, CODEX_TEST_MODE: 'sk_proj' },
    });
    assert.equal(skProjStatus.loggedIn, true);
    assert.equal(skProjStatus.authMode, 'api_key');

    const workloadStatus = await getCodexCliStatus({
      codexPath: codexBin,
      scratchDir: path.join(codexDir, 'scratch'),
      env: { ...process.env, CODEX_TEST_MODE: 'workload_provider' },
    });
    assert.equal(workloadStatus.loggedIn, true);
    assert.equal(workloadStatus.authMode, 'agent_identity');

    const expiredExit1Status = await getCodexCliStatus({
      codexPath: codexBin,
      scratchDir: path.join(codexDir, 'scratch'),
      env: { ...process.env, CODEX_TEST_MODE: 'expired_exit_1' },
    });
    assert.equal(expiredExit1Status.loggedIn, false);
    assert.equal(expiredExit1Status.authMode, 'none');

    // 3. Vertex ADC prefixed modelId ('models/gemini-embedding-001' & 'publishers/google/models/gemini-embedding-001') multi-item batching
    const vertexPredictUrls: string[] = [];
    const vertexServer = await startLocalHttpServer((req, res, rawBody) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.includes('/token')) {
        res.end(
          JSON.stringify({
            access_token: 'mock-vertex-oauth-token',
            token_type: 'Bearer',
            expires_in: 3600,
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url?.includes(':predict')) {
        vertexPredictUrls.push(req.url);
        const body = JSON.parse(rawBody) as { instances?: Array<unknown> };
        const instances = body.instances ?? [];
        res.end(
          JSON.stringify({
            predictions: instances.map((_, idx) => ({
              embeddings: {
                values: Array.from({ length: 768 }, (__, k) => (k === idx ? 1 : 0)),
              },
            })),
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: `Unhandled Vertex route: ${req.url}` } }));
    });
    t.after(async () => vertexServer.close());

    const vertexAdapter = new GeminiProviderAdapter({
      kind: 'vertex_adc',
      baseUrl: vertexServer.baseUrl,
      project: 'fieldnotes-vertex-test',
      location: 'us-central1',
      credentialsJson: JSON.stringify({
        type: 'external_account_authorized_user',
        audience: '//iam.googleapis.com/locations/global/workforcePools/test-pool/providers/test-provider',
        client_id: 'mock-client-id',
        client_secret: 'mock-client-secret',
        refresh_token: 'mock-refresh-token',
        token_url: `${vertexServer.baseUrl}/token`,
      }),
    });

    const vBatch1 = await vertexAdapter.embedTexts('models/gemini-embedding-001', [
      'alpha',
      'beta',
      'gamma',
    ]);
    assert.equal(vBatch1.length, 3);
    assert.equal(vertexPredictUrls.length, 1, 'models/gemini-embedding-001 must batch via :predict in 1 call');

    const vBatch2 = await vertexAdapter.embedTexts(
      'publishers/google/models/gemini-embedding-001',
      ['delta', 'epsilon'],
    );
    assert.equal(vBatch2.length, 2);
    assert.equal(vertexPredictUrls.length, 2);

    // 4. ModelRouter MY_GEMINI_API_KEY + real GOOGLE_API_KEY fallback, placeholder rejection, kind-change pruning & Skill 0 outputSchema.parse
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());
    const { projectId: case04Id } = await seedCase04(dbCtx.db, { makeActive: true });
    const blobStorage = new LocalFsBlobStorage(path.join(SUITE_SCRATCH_ROOT, 'r2_sk0_blobs'));

    const router = createModelRouter({
      db: dbCtx.db,
      secretKeyPath: path.join(SUITE_SCRATCH_ROOT, 'r2_router_keys', '.secret.key'),
      ...isolatedRouterDefaults('r2_router'),
      codexPath: codexBin,
      scratchDir: path.join(codexDir, 'scratch'),
      env: isolatedRouterEnv('r2_router', {
        GEMINI_API_KEY: 'MY_GEMINI_API_KEY',
        GOOGLE_API_KEY: 'AIzaSyRealFallbackGoogleKey_9012',
      }),
    });

    const fallbackStatus = await router.getOnboardingStatus();
    assert.equal(
      fallbackStatus.envDetected.geminiApiKey,
      true,
      'Real GOOGLE_API_KEY must be detected even when GEMINI_API_KEY is placeholder MY_GEMINI_API_KEY',
    );
    assert.equal(fallbackStatus.slots.fast_extract.configured, true);
    assert.equal(await router.isSlotConfigured('multimodal_ingest'), true);

    await assert.rejects(
      () =>
        router.upsertProviderProfile({
          id: 'prov-placeholder',
          kind: 'gemini_api',
          label: 'Bad Placeholder Key',
          apiKey: 'MY_GEMINI_API_KEY',
        }),
      (err: unknown) => err instanceof InvalidSlotBindingError,
    );

    await assert.rejects(
      () =>
        router.testProviderConnection({
          kind: 'gemini_api',
          apiKey: 'YOUR_API_KEY',
        }),
      (err: unknown) => err instanceof InvalidSlotBindingError,
    );

    // Upsert openai_compatible bound to all 4 slots, then update kind -> codex_cli and verify incompatible slots are pruned
    await router.upsertProviderProfile({
      id: 'prov-morph',
      kind: 'openai_compatible',
      label: 'Morphing Provider',
      baseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-real-morph-key-1234',
      bindSlots: {
        multimodal_ingest: 'gpt-4o',
        fast_extract: 'gpt-4o-mini',
        deep_reasoning: 'gpt-4o',
        embedding: 'text-embedding-3-small',
      },
    });
    const morphedStatus = await router.upsertProviderProfile({
      id: 'prov-morph',
      kind: 'codex_cli',
      label: 'Morphed to Codex CLI',
    });
    assert.equal(morphedStatus.slots.multimodal_ingest.configured, false);
    assert.equal(morphedStatus.slots.multimodal_ingest.providerId, null);
    assert.equal(morphedStatus.slots.embedding.configured, true);
    assert.equal(morphedStatus.slots.embedding.providerId, 'local:deterministic');
    assert.equal(morphedStatus.slots.embedding.providerKind, 'local_deterministic');
    assert.equal(morphedStatus.slots.fast_extract.providerId, 'prov-morph');
    assert.equal(morphedStatus.slots.deep_reasoning.providerId, 'prov-morph');

    // Skill 0 accepts both strict headers array AND legacy plain object headers, and passes outputSchema.parse deepEqual!
    const sk0Out1 = await modelOnboardingSkill.run(
      {
        action: 'upsert_provider',
        upsertProvider: {
          id: 'prov-headers-arr',
          kind: 'openai_compatible',
          label: 'Headers Array Gateway',
          baseUrl: 'http://127.0.0.1:9/v1',
          apiKey: 'sk-headers-valid-key-7788',
          extraConfig: {
            headers: [{ name: 'X-Tenant-Id', value: 'east-alley' }],
          },
        },
      },
      { db: dbCtx.db, blobStorage, modelRouter: router, projectId: case04Id },
    );
    assert.equal(sk0Out1.ok, true);
    assert.deepEqual(modelOnboardingSkill.outputSchema.parse(sk0Out1), sk0Out1);

    const sk0OutLegacyHeaders = await modelOnboardingSkill.run(
      {
        action: 'upsert_provider',
        stage: 'graph' as unknown as 'studio',
        upsertProvider: {
          id: 'prov-headers-obj',
          kind: 'openai_compatible',
          label: 'Headers Object Gateway',
          baseUrl: 'http://127.0.0.1:9/v1',
          apiKey: 'sk-headers-obj-key-7789',
          extraConfig: {
            headers: { 'X-Custom-Header': 'legacy-map' } as unknown as Array<{
              name: string;
              value: string;
            }>,
          },
        },
      },
      { db: dbCtx.db, blobStorage, modelRouter: router, projectId: case04Id },
    );
    assert.equal(sk0OutLegacyHeaders.ok, true);
    assert.deepEqual(
      modelOnboardingSkill.outputSchema.parse(sk0OutLegacyHeaders),
      sk0OutLegacyHeaders,
    );

    // Verify ParserServiceStatusSchema supports all 6 parser accelerator modes + channels telemetry,
    // and AnchorStructuredPayloadSchema preserves accelerator & fallback trace fields.
    const allModes = [
      'pp_structure_v3_docker',
      'pp_structure_v3_gpu',
      'pp_structure_v3_remote',
      'local_vlm_openai',
      'host_cli_vision',
      'builtin_local',
    ] as const;
    for (const mode of allModes) {
      const parsedStatus = modelOnboardingSchemas.ParserServiceStatusSchema.parse({
        mode,
        endpoint: mode === 'builtin_local' ? null : 'http://127.0.0.1:8080/layout-parsing',
        healthy: mode !== 'builtin_local',
        reachable: mode !== 'builtin_local',
        serviceVersion: '3.1.0-docker',
        capabilities: {
          layout: true,
          tableMarkdown: true,
          formulaLatex: true,
          figureCrop: mode !== 'builtin_local',
          page1CoverFilter: true,
        },
        statusText: `Mode ${mode}`,
        requestedAccelerator: 'auto',
        activeAccelerator:
          mode === 'pp_structure_v3_gpu'
            ? 'pp_structure_gpu'
            : mode === 'pp_structure_v3_remote'
              ? 'pp_structure_remote'
              : mode === 'local_vlm_openai'
                ? 'local_vlm'
                : mode === 'host_cli_vision'
                  ? 'host_cli_vision'
                  : mode === 'pp_structure_v3_docker'
                    ? 'pp_structure_cpu'
                    : 'builtin',
        device:
          mode === 'pp_structure_v3_gpu' || mode === 'pp_structure_v3_remote'
            ? 'gpu'
            : mode === 'local_vlm_openai'
              ? 'vlm'
              : mode === 'host_cli_vision'
                ? 'cli_vision'
                : mode === 'pp_structure_v3_docker'
                  ? 'cpu'
                  : 'builtin',
        gpuAvailable: mode === 'pp_structure_v3_gpu' || mode === 'pp_structure_v3_remote',
        gpuName: mode === 'pp_structure_v3_gpu' ? 'NVIDIA RTX 4090' : null,
        recommendedBatchSize: mode === 'pp_structure_v3_gpu' ? 8 : 2,
        maxConcurrency: mode === 'pp_structure_v3_gpu' ? 2 : 1,
        authRequired: mode === 'pp_structure_v3_remote',
        channels: {
          ppStructure: {
            configured: true,
            healthy: true,
            reachable: true,
            endpoint: 'http://127.0.0.1:8080/layout-parsing',
            isRemote: mode === 'pp_structure_v3_remote',
            device: mode === 'pp_structure_v3_gpu' ? 'gpu' : 'cpu',
            gpuAvailable: mode === 'pp_structure_v3_gpu',
            gpuName: mode === 'pp_structure_v3_gpu' ? 'NVIDIA RTX 4090' : null,
            recommendedBatchSize: 8,
            maxConcurrency: 2,
            authRequired: mode === 'pp_structure_v3_remote',
            statusText: 'ready',
          },
          localVlm: {
            configured: false,
            healthy: false,
            reachable: false,
            endpoint: null,
            model: null,
            availableModels: [],
            statusText: 'not configured',
          },
          hostCliVision: {
            ready: true,
            selectedHarness: 'agy',
            protocol: 'acp_image_block',
            rasterizerBackend: 'pdftoppm',
            availableHarnesses: ['agy', 'codex', 'pi', 'dsh'],
            statusText: 'ready',
          },
          builtin: {
            ready: true,
            statusText: 'always ready',
          },
        },
      });
      assert.equal(parsedStatus.mode, mode);
    }

    const parsedPayload = modelOnboardingSchemas.AnchorStructuredPayloadSchema.parse({
      parserProvenance: 'pp_structure_v3_docker',
      parserMode: 'pp_structure_cpu',
      accelerator: 'pp_structure_cpu',
      elapsedMs: 142,
      fallbackUsed: true,
      fallbackReason: 'local_vlm timed out',
      attemptedChain: ['local_vlm', 'pp_structure_cpu'],
    });
    assert.equal(parsedPayload.fallbackUsed, true);
    assert.deepEqual(parsedPayload.attemptedChain, ['local_vlm', 'pp_structure_cpu']);
  });

  it('Test 12: Round 2 Regression — Multi-Project Global PK Isolation (Case #04 + projA + projB), Cross-Project sourceId Guard, Fresh fileBase64 Re-Slicing Blob Update, Orphan Blob Cleanup & Filter Pill Reset', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());

    const blobsRoot = path.join(SUITE_SCRATCH_ROOT, 'r2_multiproj_blobs');
    const blobStorage = new LocalFsBlobStorage(blobsRoot);

    const { projectId: case04Id } = await seedCase04(dbCtx.db, { makeActive: true });
    const { project: projA } = await createBlankProject(dbCtx.db, { title: 'Project Alpha' });
    const { project: projB } = await createBlankProject(dbCtx.db, { title: 'Project Beta' });

    let llmCalls = 0;
    const mockRouter: ModelRouterInterface = {
      async isSlotConfigured() {
        return true;
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts(texts) {
        return {
          modelId: 'gemini-embedding-001',
          vectors: texts.map((_, i) => makeDirectionalBasisVector((i % 16) + 1)),
        };
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        llmCalls += 1;
        if (input.schemaName === 'gemini_modality_parse') {
          return {
            providerId: 'synthetic-provider',
            modelId: 'gemini-2.5-flash',
            data: input.outputSchema.parse({
              summary: 'Parsed binary field evidence.',
              meta: 'Multimodal · 1 anchor',
              dateRecorded: '2026-06-22',
              durationSec: 3,
              anchors: [
                {
                  anchorKind: 'audio_segment',
                  pageNo: null,
                  locator: '00:00–00:03',
                  startSec: 0,
                  endSec: 3,
                  bbox: null,
                  speaker: 'Observer',
                  rawText: 'Night glare and relay buzz recorded at junction.',
                  markdownTable: null,
                  latex: null,
                  figureCaption: null,
                  footnoteMarker: null,
                  acousticEvent: null,
                  scene: null,
                },
              ],
            }),
          };
        }
        const anchorMatch = /\[([^\]]+)\]\s+kind=/.exec(input.userPrompt);
        const anchorId = anchorMatch?.[1] ?? 'fallback-anc';
        return {
          providerId: 'synthetic-provider',
          modelId: 'gemini-2.5-flash',
          data: input.outputSchema.parse({
            newThemes: [
              {
                slug: 'night-glare',
                label: 'Night Glare',
                takeaway: 'Corridor glare contrast across projects.',
                description: 'Shared theme slug tested across multiple projects in one DB.',
              },
            ],
            slices: [
              {
                anchorId,
                method: 'Native Multimodal',
                headline: 'Night Glare Slice',
                summary: 'Grounded Stage 01 observation.',
                fields: [{ label: 'Cue', value: 'Night Glare' }],
                signals: ['Night Glare', 'Relay R-04'],
                themeSlugs: ['night-glare'],
                epistemicBoundary:
                  'Confirms local acoustic/glare observation, but requires cross-corridor comparison.',
                rawQuote: 'Night glare and relay buzz recorded at junction.',
                highlightSpan: 'relay buzz',
              },
            ],
          }),
        };
      },
    };

    // 1. Cross-project sourceId collision ('SRC-01' belongs to Case #04) MUST throw BEFORE putBlob or LLM calls!
    const callsBefore = llmCalls;
    await assert.rejects(
      () =>
        multimodalSlicerSkill.run(
          {
            sourceId: 'SRC-01',
            title: 'Colliding Source ID',
            filename: 'collide.pdf',
            mimeType: 'application/pdf',
            fileBase64: buildMinimalPdfBuffer().toString('base64'),
          },
          { db: dbCtx.db, blobStorage, modelRouter: mockRouter, projectId: projA.id },
        ),
      /already exists in another project/i,
    );
    assert.equal(llmCalls, callsBefore, 'Cross-project sourceId guard must reject before LLM calls');
    assert.equal(
      fs.existsSync(path.join(blobsRoot, projA.id)),
      false,
      'Cross-project sourceId guard must reject before writing any blob',
    );

    // 2. Seed stale curation filter pills in projA, then ingest auto-ID sources across Case #04, projA, and projB
    await dbCtx.db
      .update(schema.projects)
      .set({
        uiStateJson: {
          sourceFilterId: 'SRC-STALE',
          curateModalityFilter: 'image',
          curateSignalFilterId: 'sig-stale',
          activeSliceTheme: 'hardware',
          activeThemeSlug: 'hardware',
        },
      })
      .where(eq(schema.projects.id, projA.id));

    const outCase04 = await multimodalSlicerSkill.run(
      { title: 'Case 04 Extra Field Note', content: 'Lamp #07 remained dark at 23:10.' },
      { db: dbCtx.db, blobStorage, modelRouter: mockRouter, projectId: case04Id },
    );
    const outProjA1 = await multimodalSlicerSkill.run(
      {
        title: 'Alpha Audio 1',
        filename: 'alpha1.wav',
        mimeType: 'audio/wav',
        fileBase64: buildAmplitudeBurstWavBuffer().toString('base64'),
      },
      { db: dbCtx.db, blobStorage, modelRouter: mockRouter, projectId: projA.id },
    );
    const outProjB1 = await multimodalSlicerSkill.run(
      {
        title: 'Beta Audio 1',
        filename: 'beta1.wav',
        mimeType: 'audio/wav',
        fileBase64: buildAmplitudeBurstWavBuffer().toString('base64'),
      },
      { db: dbCtx.db, blobStorage, modelRouter: mockRouter, projectId: projB.id },
    );

    // Also test explicit distinct sourceIds + custom parser plugin returning static anchor IDs across projA and projB
    const staticAnchorRegistry = createDefaultModalityParser();
    staticAnchorRegistry.register({
      id: 'static-anchor-test-plugin',
      canParse: (d) => !d.hasBinaryBuffer,
      async parse(inp) {
        return {
          modality: 'document',
          mimeType: 'text/plain',
          summary: 'Static anchor plugin test',
          meta: 'Plugin · 1 anchor',
          dateRecorded: '2026-06-22',
          durationSec: null,
          waveform: null,
          anchors: [
            {
              id: 'STATIC-ANC-01', // intentionally identical across projects to test global anchorId deduplication!
              anchorKind: 'paragraph',
              pageNo: 1,
              locator: 'Page 1 · Static 1',
              startSec: null,
              endSec: null,
              bboxJson: null,
              speaker: null,
              rawText: inp.textContent ?? 'Static anchor content',
              structuredPayloadJson: null,
              sortOrder: 0,
            },
          ],
          parserId: 'static-anchor-test-plugin',
          providerId: null,
          modelId: null,
        };
      },
    });
    const customSlicer = createMultimodalSlicerSkill({ parser: staticAnchorRegistry });

    const outProjA2 = await customSlicer.run(
      { sourceId: 'SRC-PROJA-CUSTOM', title: 'Alpha Custom', content: 'Alpha text' },
      { db: dbCtx.db, blobStorage, modelRouter: mockRouter, projectId: projA.id },
    );
    const outProjB2 = await customSlicer.run(
      { sourceId: 'SRC-PROJB-CUSTOM', title: 'Beta Custom', content: 'Beta text' },
      { db: dbCtx.db, blobStorage, modelRouter: mockRouter, projectId: projB.id },
    );

    assert.notEqual(outCase04.source.id, outProjA1.source.id);
    assert.notEqual(outProjA1.source.id, outProjB1.source.id);
    assert.notEqual(outProjA1.slices[0]?.id, outProjB1.slices[0]?.id);
    assert.notEqual(outProjA2.slices[0]?.id, outProjB2.slices[0]?.id);
    assert.notEqual(outProjA2.slices[0]?.anchorId, outProjB2.slices[0]?.anchorId);

    // Verify stale curation filter pills were reset on ingestion AND outputSchema.parse deep-equals real output!
    assert.equal(outProjA1.workspace.sourceFilterId, null);
    assert.equal(outProjA1.workspace.curateModalityFilter, null);
    assert.equal(outProjA1.workspace.curateSignalFilterId, null);
    assert.equal(outProjA1.workspace.activeSliceTheme, 'all');
    assert.equal(outProjA1.workspace.activeThemeSlug, 'all');
    assert.deepEqual(multimodalSlicerSkill.outputSchema.parse(outCase04), outCase04);
    assert.deepEqual(multimodalSlicerSkill.outputSchema.parse(outProjA1), outProjA1);
    assert.deepEqual(multimodalSlicerSkill.outputSchema.parse(outProjB1), outProjB1);

    // 3. Re-slicing existing sourceId with fresh fileBase64 MUST replace stored blob and leave 0 stale blob orphans!
    const smallWav = Buffer.alloc(844);
    buildAmplitudeBurstWavBuffer().copy(smallWav, 0, 0, 44);
    smallWav.writeUInt32LE(800, 40);
    smallWav.writeUInt32LE(836, 4);

    const { project: projReslice } = await createBlankProject(dbCtx.db, { title: 'Reslice Project' });
    const firstSliceOut = await multimodalSlicerSkill.run(
      {
        sourceId: 'SRC-RESLICE-WAV',
        title: 'Reslice Audio v1',
        filename: 'reslice.wav',
        mimeType: 'audio/wav',
        fileBase64: smallWav.toString('base64'),
      },
      { db: dbCtx.db, blobStorage, modelRouter: mockRouter, projectId: projReslice.id },
    );
    const firstBlobKey = firstSliceOut.source.blobKey!;
    assert.ok(firstBlobKey);
    const firstStored = await blobStorage.readBlobBuffer(projReslice.id, firstBlobKey);
    assert.equal(firstStored.buffer.byteLength, 844);

    const fullWav = buildAmplitudeBurstWavBuffer(); // 48,044 bytes
    const secondSliceOut = await multimodalSlicerSkill.run(
      {
        sourceId: 'SRC-RESLICE-WAV',
        title: 'Reslice Audio v2',
        filename: 'reslice_v2.wav',
        mimeType: 'audio/wav',
        fileBase64: fullWav.toString('base64'),
      },
      { db: dbCtx.db, blobStorage, modelRouter: mockRouter, projectId: projReslice.id },
    );
    const secondBlobKey = secondSliceOut.source.blobKey!;
    assert.notEqual(secondBlobKey, firstBlobKey, 'Fresh fileBase64 re-slice must write a new blobKey');
    const secondStored = await blobStorage.readBlobBuffer(projReslice.id, secondBlobKey);
    assert.equal(
      secondStored.buffer.byteLength,
      fullWav.byteLength,
      'Stored blob must reflect updated 48044-byte WAV buffer, not stale 844-byte file',
    );

    const resliceDirFiles = await fsp.readdir(path.join(blobsRoot, projReslice.id));
    const nonMetaFiles = resliceDirFiles.filter((f) => !f.endsWith('.meta.json'));
    assert.equal(nonMetaFiles.length, 1, 'Superseded old blob must be cleaned up with 0 local orphans');

    // 4. Orphan blob cleanup when db.transaction throws after putBlob
    const { project: projTxFail } = await createBlankProject(dbCtx.db, { title: 'Tx Fail Cleanup' });
    const sabotagingRegistry = createDefaultModalityParser();
    sabotagingRegistry.register({
      id: 'sabotage-after-parse',
      canParse: (d) => d.hasBinaryBuffer,
      async parse(inp, pCtx) {
        const res = await new GeminiNativeModalityParser().parse(inp, pCtx);
        // Delete project row before step 8 transaction so FK insert into sources fails inside db.transaction!
        await dbCtx.db.delete(schema.projects).where(eq(schema.projects.id, projTxFail.id));
        return res;
      },
    });
    const sabotagedSlicer = createMultimodalSlicerSkill({ parser: sabotagingRegistry });
    await assert.rejects(() =>
      sabotagedSlicer.run(
        {
          title: 'Will Fail In Tx',
          filename: 'txfail.wav',
          mimeType: 'audio/wav',
          fileBase64: smallWav.toString('base64'),
        },
        { db: dbCtx.db, blobStorage, modelRouter: mockRouter, projectId: projTxFail.id },
      ),
    );
    const txFailBlobDir = path.join(blobsRoot, projTxFail.id);
    if (fs.existsSync(txFailBlobDir)) {
      const leftover = await fsp.readdir(txFailBlobDir);
      assert.equal(leftover.length, 0, 'Newly written blob must be cleaned up if db.transaction throws');
    }
  });

  it('Test 13: Round 2 Regression — ModalityParser (NaN/Infinity barCount, anti-phase JUNK stereo WAV, empty $$$$ formula) & Curation-Scoper (includeSourceIds sync, zero-vector guard, filter pill reconciliation & outputSchema.parse)', async (t) => {
    // 1. computeAudioWaveformBars non-finite barCount guard
    const monoWav = buildAmplitudeBurstWavBuffer();
    assert.equal(computeAudioWaveformBars(monoWav, Number.NaN).waveformBars.length, 24);
    assert.equal(computeAudioWaveformBars(monoWav, Number.POSITIVE_INFINITY).waveformBars.length, 24);
    assert.equal(computeAudioWaveformBars(monoWav, Number.NEGATIVE_INFINITY).waveformBars.length, 24);
    assert.equal(computeAudioWaveformBars(monoWav, 0).waveformBars.length, 4);
    assert.equal(computeAudioWaveformBars(monoWav, 9999).waveformBars.length, 256);

    // 2. Anti-phase 16-bit stereo WAV with odd-length JUNK chunk (size=5, padded=6)
    const sampleRate = 8000;
    const durationSec = 3;
    const totalFrames = sampleRate * durationSec;
    const numChannels = 2;
    const frameBytes = numChannels * 2;
    const dataBytes = totalFrames * frameBytes;
    // Header: 12 ('RIFF'+size+'WAVE') + 14 ('JUNK'+5+6 padded bytes) + 24 ('fmt '+16) + 8 ('data'+size) = 58 bytes
    const stereoAntiPhaseWav = Buffer.alloc(58 + dataBytes);
    stereoAntiPhaseWav.write('RIFF', 0, 'ascii');
    stereoAntiPhaseWav.writeUInt32LE(50 + dataBytes, 4);
    stereoAntiPhaseWav.write('WAVE', 8, 'ascii');
    stereoAntiPhaseWav.write('JUNK', 12, 'ascii');
    stereoAntiPhaseWav.writeUInt32LE(5, 16); // odd chunk size 5 -> padded to 6 bytes (offset 20..25)
    stereoAntiPhaseWav.write('fmt ', 26, 'ascii');
    stereoAntiPhaseWav.writeUInt32LE(16, 30);
    stereoAntiPhaseWav.writeUInt16LE(1, 34); // PCM
    stereoAntiPhaseWav.writeUInt16LE(2, 36); // Stereo (2 channels)
    stereoAntiPhaseWav.writeUInt32LE(sampleRate, 38);
    stereoAntiPhaseWav.writeUInt32LE(sampleRate * frameBytes, 42);
    stereoAntiPhaseWav.writeUInt16LE(frameBytes, 46);
    stereoAntiPhaseWav.writeUInt16LE(16, 48);
    stereoAntiPhaseWav.write('data', 50, 'ascii');
    stereoAntiPhaseWav.writeUInt32LE(dataBytes, 54);

    for (let f = 0; f < totalFrames; f++) {
      const sec = f / sampleRate;
      const amp = sec >= 1.0 && sec < 2.0 ? 28000 : 500;
      const val = Math.round(amp * Math.sin((2 * Math.PI * 440 * f) / sampleRate));
      const pos = 58 + f * frameBytes;
      stereoAntiPhaseWav.writeInt16LE(val, pos); // Left = +val
      stereoAntiPhaseWav.writeInt16LE(-val, pos + 2); // Right = -val (phase-inverted!)
    }

    const antiPhaseMetrics = computeAudioWaveformBars(stereoAntiPhaseWav, 24);
    assert.equal(antiPhaseMetrics.durationSec, 3);
    const antiQuiet = antiPhaseMetrics.waveformBars.slice(0, 7);
    const antiBurst = antiPhaseMetrics.waveformBars.slice(9, 15);
    assert.ok(
      Math.max(...antiQuiet) <= 25,
      `Expected quiet intro <= 25 on anti-phase stereo WAV, got ${antiQuiet}`,
    );
    assert.ok(
      Math.min(...antiBurst) >= 85,
      `Expected burst >= 85 on anti-phase stereo WAV (must not cancel to 15!), got ${antiBurst}`,
    );

    // 3. DeterministicTextParser empty `$$$$` formula block must NOT swallow subsequent lines
    const textParser = new DeterministicTextParser();
    const emptyDollarDoc = [
      '# Field Math Check',
      '',
      '$$$$',
      '',
      '$$   $$',
      '',
      '$$P = V \\cdot I$$',
      '',
      'Resident Lin [21:05]: Should STILL be parsed as speaker_turn after empty $$$$!',
      '',
      '| Lamp | State |',
      '| --- | --- |',
      '| #07 | Dark |',
    ].join('\n');

    const parsedDollar = await textParser.parse({
      projectId: 'p-dollar',
      sourceId: 'SRC-DOLLAR',
      title: 'Dollar Test',
      filename: 'dollar.md',
      mimeType: 'text/markdown',
      textContent: emptyDollarDoc,
    });
    assert.deepEqual(
      parsedDollar.anchors.map((a) => a.anchorKind),
      ['formula', 'speaker_turn', 'table'],
    );
    assert.equal(parsedDollar.anchors[0]?.structuredPayloadJson?.latex, 'P = V \\cdot I');
    assert.equal(parsedDollar.anchors[1]?.speaker, 'Resident Lin');

    // 4. curation-scoper: zero-vector guard, includeSourceIds standalone & union sync, and sourceFilterId vs curateModalityFilter
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());
    const blobStorage = new LocalFsBlobStorage(path.join(SUITE_SCRATCH_ROOT, 'r2_scoper_blobs'));
    const { projectId } = await seedCase04(dbCtx.db, { makeActive: true });

    let embedSlotActive = false;
    const zeroVecRouter: ModelRouterInterface = {
      async isSlotConfigured(slot) {
        if (slot === 'embedding') return embedSlotActive;
        return slot === 'fast_extract';
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts() {
        return {
          modelId: 'zero-embed-test',
          vectors: [new Array<number>(768).fill(0)],
        };
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        return {
          providerId: 'mock-fast',
          modelId: 'gemini-2.5-flash',
          data: input.outputSchema.parse({
            mode: 'filter',
            modalities: ['audio'],
            sourceIds: ['SRC-03'],
            excludeSourceIds: null,
            includeSourceIds: null,
            themeSlugs: null,
            signals: null,
            keywords: null,
            semanticQuery: '??', // 2-char punctuation -> all-zero vector in deterministic-hash-768!
            minSimilarity: null,
            topK: null,
            rationale: 'Audio SRC-03 with zero-vector semanticQuery.',
          }),
        };
      },
    };

    const scoperCtx = {
      db: dbCtx.db,
      blobStorage,
      modelRouter: zeroVecRouter,
      projectId,
    };

    // 4a. Zero-vector guard (both deterministic-hash-768 and embedding slot) + sourceFilterId clears curateModalityFilter
    const bothSrcAndModRes = await curationScoperSkill.run(
      { prompt: '只看 SRC-03 音频' },
      scoperCtx,
    );
    assert.equal(bothSrcAndModRes.usedSemanticVector, false, 'All-zero deterministic query vector must be ignored');
    assert.equal(bothSrcAndModRes.workspace.sourceFilterId, 'SRC-03');
    assert.equal(
      bothSrcAndModRes.workspace.curateModalityFilter,
      null,
      'curateModalityFilter must be null whenever sourceFilterId is non-null',
    );
    assert.deepEqual(curationScoperSkill.outputSchema.parse(bothSrcAndModRes), bothSrcAndModRes);

    embedSlotActive = true;
    const embedZeroVecRes = await curationScoperSkill.run(
      { prompt: '只看 SRC-03 音频' },
      scoperCtx,
    );
    assert.equal(embedZeroVecRes.usedSemanticVector, false, 'All-zero provider query vector must be ignored');
    embedSlotActive = false;

    // 4b. Standalone includeSourceIds: ['SRC-02'] focuses ONLY SRC-02 slices
    const includeOnlyRes = await curationScoperSkill.run(
      {
        explicitFilters: {
          mode: 'filter',
          includeSourceIds: ['SRC-02'],
        },
      },
      scoperCtx,
    );
    const includeOnlySources = includeOnlyRes.workspace.sources
      .filter((s) => s.included)
      .map((s) => s.id);
    assert.deepEqual(includeOnlySources, ['SRC-02']);
    assert.equal(
      includeOnlyRes.workspace.slices.every((sl) => sl.focused === (sl.sourceId === 'SRC-02')),
      true,
    );
    assert.equal(includeOnlyRes.workspace.sourceFilterId, 'SRC-02');
    assert.equal(includeOnlyRes.workspace.curateModalityFilter, null);

    // 4c. Combined modalities: ['audio'] + includeSourceIds: ['SRC-01'] unions SRC-01 slices & keeps sources/slices synced
    const unionIncludeRes = await curationScoperSkill.run(
      {
        explicitFilters: {
          mode: 'filter',
          modalities: ['audio'],
          includeSourceIds: ['SRC-01'],
        },
      },
      scoperCtx,
    );
    const unionIncludedSources = unionIncludeRes.workspace.sources
      .filter((s) => s.included)
      .map((s) => s.id)
      .sort();
    assert.deepEqual(unionIncludedSources, ['SRC-01', 'SRC-03']);
    for (const src of unionIncludeRes.workspace.sources) {
      const srcSlices = unionIncludeRes.workspace.slices.filter((sl) => sl.sourceId === src.id);
      assert.equal(
        src.included,
        srcSlices.some((sl) => sl.focused),
        `Source ${src.id} included flag must match syncSourcesWithSlices invariant`,
      );
    }
    assert.deepEqual(curationScoperSkill.outputSchema.parse(unionIncludeRes), unionIncludeRes);
  });

  it('Test 14: Round 3 Regression — Concurrent Promise.all Slicer (6-way auto-ID + 4-way explicit-sourceId), Modality-Changing PNG->PDF Re-Slice, Inline test_provider extraConfig.headers & Multi-Source sourceFilterId Guard', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(async () => dbCtx.close());

    const blobsRoot = path.join(SUITE_SCRATCH_ROOT, 'r3_conc_blobs');
    const blobStorage = new LocalFsBlobStorage(blobsRoot);

    const { projectId: case04Id } = await seedCase04(dbCtx.db, { makeActive: true });
    const { project: projA } = await createBlankProject(dbCtx.db, { title: 'Concurrent Project A' });
    const { project: projB } = await createBlankProject(dbCtx.db, { title: 'Concurrent Project B' });

    const sleep = (ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms));

    const concurrentRouter: ModelRouterInterface = {
      async isSlotConfigured() {
        return true;
      },
      async getOnboardingStatus() {
        throw new Error('not needed');
      },
      async embedTexts(texts) {
        // Deliberate async suspension so concurrent Promise.all runs overlap outside tx
        await sleep(15);
        return {
          modelId: 'gemini-embedding-001',
          vectors: texts.map((_, idx) => makeDirectionalBasisVector((idx % 24) + 1, 0)),
        };
      },
      async generateStructured<T>(input: StructuredGenerateInput<T>) {
        // Deliberate async suspension so all Promise.all callers snapshot identical pre-tx DB state
        await sleep(20);
        if (input.schemaName === 'gemini_modality_parse') {
          const mime = input.attachments?.[0]?.mimeType ?? '';
          if (mime === 'image/png') {
            return {
              providerId: 'mock-conc-gemini',
              modelId: 'gemini-2.5-flash',
              data: input.outputSchema.parse({
                summary: 'Night photo with luminaire bounding box.',
                meta: 'PNG · Night Photo',
                dateRecorded: '2026-06-25',
                durationSec: null,
                anchors: [
                  {
                    anchorKind: 'image_region',
                    pageNo: null,
                    locator: 'Box #1 · Lamp #07',
                    startSec: null,
                    endSec: null,
                    bbox: { x: 18, y: 20, w: 45, h: 35 },
                    speaker: null,
                    rawText: 'Dark Lamp #07 luminaire cone above junction.',
                    markdownTable: null,
                    latex: null,
                    figureCaption: null,
                    footnoteMarker: null,
                    acousticEvent: null,
                    scene: null,
                  },
                ],
              }),
            };
          }
          if (mime === 'video/mp4') {
            return {
              providerId: 'mock-conc-gemini',
              modelId: 'gemini-2.5-flash',
              data: input.outputSchema.parse({
                summary: 'Night detour video clip.',
                meta: 'MP4 · 00:10',
                dateRecorded: '2026-06-25',
                durationSec: 10,
                anchors: [
                  {
                    anchorKind: 'video_keyframe',
                    pageNo: null,
                    locator: '00:04 · Detour Turn',
                    startSec: 4,
                    endSec: null,
                    bbox: null,
                    speaker: null,
                    rawText: 'Pedestrian turns away from dark alley entrance.',
                    markdownTable: null,
                    latex: null,
                    figureCaption: null,
                    footnoteMarker: null,
                    acousticEvent: null,
                    scene: 'pedestrian-detour',
                  },
                ],
              }),
            };
          }
          if (mime === 'audio/wav') {
            return {
              providerId: 'mock-conc-gemini',
              modelId: 'gemini-2.5-flash',
              data: input.outputSchema.parse({
                summary: 'Relay buzz audio clip.',
                meta: 'WAV · 00:03',
                dateRecorded: '2026-06-25',
                durationSec: 3,
                anchors: [
                  {
                    anchorKind: 'audio_event',
                    pageNo: null,
                    locator: '00:01–00:02',
                    startSec: 1,
                    endSec: 2,
                    bbox: null,
                    speaker: null,
                    rawText: 'Cabinet R-04 relay chatter burst.',
                    markdownTable: null,
                    latex: null,
                    figureCaption: null,
                    footnoteMarker: null,
                    acousticEvent: 'relay_chatter',
                    scene: null,
                  },
                ],
              }),
            };
          }
          return {
            providerId: 'mock-conc-gemini',
            modelId: 'gemini-2.5-flash',
            data: input.outputSchema.parse({
              summary: 'PDF audit document with clause and table.',
              meta: 'PDF · 2 pages',
              dateRecorded: '2026-06-25',
              durationSec: null,
              anchors: [
                {
                  anchorKind: 'paragraph',
                  pageNo: 1,
                  locator: 'Page 1 · Clause 1',
                  startSec: null,
                  endSec: null,
                  bbox: null,
                  speaker: null,
                  rawText: 'Ticket #402 daytime closure note for Lamp #07.',
                  markdownTable: null,
                  latex: null,
                  figureCaption: null,
                  footnoteMarker: null,
                  acousticEvent: null,
                  scene: null,
                },
                {
                  anchorKind: 'table',
                  pageNo: 2,
                  locator: 'Page 2 · Table 1',
                  startSec: null,
                  endSec: null,
                  bbox: { x: 10, y: 20, w: 80, h: 30 },
                  speaker: null,
                  rawText: '| Pole | Lux |\n| --- | --- |\n| Lamp #07 | 1.8 |',
                  markdownTable: '| Pole | Lux |\n| --- | --- |\n| Lamp #07 | 1.8 |',
                  latex: null,
                  figureCaption: null,
                  footnoteMarker: null,
                  acousticEvent: null,
                  scene: null,
                },
              ],
            }),
          };
        }

        const anchorIds = Array.from(input.userPrompt.matchAll(/\[([^\]]+)\]\s+kind=/g)).map(
          (m) => m[1]!,
        );
        const effectiveAnchors = anchorIds.length > 0 ? anchorIds : ['fallback-anc-01'];
        return {
          providerId: 'mock-conc-gemini',
          modelId: 'gemini-2.5-flash',
          data: input.outputSchema.parse({
            newThemes: [
              {
                slug: 'concurrent-grid-evidence',
                label: 'Concurrent Grid Evidence',
                takeaway: 'Concurrent multimodal evidence clustered without PK race.',
                description: 'Shared Stage 01 theme across concurrent Promise.all ingestions.',
              },
            ],
            slices: effectiveAnchors.map((ancId, idx) => ({
              anchorId: ancId,
              method: 'Concurrent Multimodal',
              headline: `Concurrent Slice ${idx + 1}`,
              summary: 'Grounded Stage 01 observation from concurrent ingestion.',
              fields: [{ label: 'Index', value: String(idx + 1) }],
              signals: ['Lamp #07', 'Relay R-04'],
              themeSlugs: ['concurrent-grid-evidence'],
              epistemicBoundary:
                'Documents local multimodal observation, requiring cross-source triangulation.',
              rawQuote: 'Lamp #07 / Cabinet R-04 concurrent evidence.',
              highlightSpan: 'Lamp #07',
            })),
          }),
        };
      },
    };

    const ctxCase04 = {
      db: dbCtx.db,
      blobStorage,
      modelRouter: concurrentRouter,
      projectId: case04Id,
    };
    const ctxProjA = {
      db: dbCtx.db,
      blobStorage,
      modelRouter: concurrentRouter,
      projectId: projA.id,
    };
    const ctxProjB = {
      db: dbCtx.db,
      blobStorage,
      modelRouter: concurrentRouter,
      projectId: projB.id,
    };

    // 1A. 6-way concurrent Promise.all auto-ID uploads (binary PNG/WAV/MP4/PDF + Markdown notes across Case #04, projA x3, projB x2)
    const autoResults = await Promise.all([
      multimodalSlicerSkill.run(
        {
          title: 'Case04 Concurrent Note',
          content: 'Night walk note: Lamp #07 unlit at 22:15.\n\nResident Lin [22:16]: Detouring west.',
          persistMessage: true,
        },
        ctxCase04,
      ),
      multimodalSlicerSkill.run(
        {
          title: 'ProjA Concurrent PNG',
          filename: 'proja_photo.png',
          mimeType: 'image/png',
          fileBase64: buildMinimalPngBuffer().toString('base64'),
          persistMessage: true,
        },
        ctxProjA,
      ),
      multimodalSlicerSkill.run(
        {
          title: 'ProjA Concurrent MP4',
          filename: 'proja_clip.mp4',
          mimeType: 'video/mp4',
          fileBase64: buildMinimalMp4Buffer().toString('base64'),
          persistMessage: true,
        },
        ctxProjA,
      ),
      multimodalSlicerSkill.run(
        {
          title: 'ProjA Concurrent Note',
          content: '# ProjA Field Note\n\nCabinet R-04 relay buzzed loudly at 21:40.',
          persistMessage: true,
        },
        ctxProjA,
      ),
      multimodalSlicerSkill.run(
        {
          title: 'ProjB Concurrent WAV',
          filename: 'projb_audio.wav',
          mimeType: 'audio/wav',
          fileBase64: buildAmplitudeBurstWavBuffer().toString('base64'),
          persistMessage: true,
        },
        ctxProjB,
      ),
      multimodalSlicerSkill.run(
        {
          title: 'ProjB Concurrent PDF',
          filename: 'projb_audit.pdf',
          mimeType: 'application/pdf',
          fileBase64: buildMinimalPdfBuffer().toString('base64'),
          persistMessage: true,
        },
        ctxProjB,
      ),
    ]);

    assert.equal(autoResults.length, 6);
    const autoSourceIds = new Set(autoResults.map((r) => r.source.id));
    assert.equal(autoSourceIds.size, 6, 'All 6 concurrent auto-allocated source IDs must be unique');

    const autoSliceIds = autoResults.flatMap((r) => r.slices.map((s) => s.id));
    assert.equal(
      new Set(autoSliceIds).size,
      autoSliceIds.length,
      'All concurrent auto-allocated slice IDs must be globally unique',
    );

    for (const out of autoResults) {
      assert.deepEqual(multimodalSlicerSkill.outputSchema.parse(out), out);
      assert.equal(out.assistantMessage.actions?.[0]?.payload, out.source.id);
      if (out.source.hasBlob) {
        assert.ok(
          out.source.mediaUrl?.endsWith(`/sources/${encodeURIComponent(out.source.id)}/media`),
          `Expected mediaUrl to use committed sourceId ${out.source.id}, got ${out.source.mediaUrl}`,
        );
      }
      if (out.source.modality === 'image') {
        assert.equal(out.source.imageUrl, out.source.mediaUrl);
        assert.equal(out.slices[0]?.regionId, out.source.regions?.[0]?.id);
      }
      if (out.source.modality === 'video') {
        assert.equal(out.slices[0]?.keyframeId, out.source.keyframes?.[0]?.id);
      }
    }

    // 1B. 4-way concurrent Promise.all explicit-sourceId uploads racing on SLC-XX slice IDs & static anchor IDs
    const explicitResults = await Promise.all([
      multimodalSlicerSkill.run(
        {
          sourceId: 'SRC-CONC-EXP-A1',
          title: 'Explicit A1 PDF',
          filename: 'exp_a1.pdf',
          mimeType: 'application/pdf',
          fileBase64: buildMinimalPdfBuffer().toString('base64'),
        },
        ctxProjA,
      ),
      multimodalSlicerSkill.run(
        {
          sourceId: 'SRC-CONC-EXP-A2',
          title: 'Explicit A2 Note',
          content: 'Explicit A2 paragraph one.\n\nExplicit A2 paragraph two.',
        },
        ctxProjA,
      ),
      multimodalSlicerSkill.run(
        {
          sourceId: 'SRC-CONC-EXP-B1',
          title: 'Explicit B1 WAV',
          filename: 'exp_b1.wav',
          mimeType: 'audio/wav',
          fileBase64: buildAmplitudeBurstWavBuffer().toString('base64'),
        },
        ctxProjB,
      ),
      multimodalSlicerSkill.run(
        {
          sourceId: 'SRC-CONC-EXP-B2',
          title: 'Explicit B2 Note',
          content: 'Explicit B2 paragraph one.\n\nExplicit B2 paragraph two.',
        },
        ctxProjB,
      ),
    ]);

    const explicitSliceIds = explicitResults.flatMap((r) => r.slices.map((s) => s.id));
    assert.equal(
      new Set(explicitSliceIds).size,
      explicitSliceIds.length,
      'All 4-way concurrent explicit-sourceId slice IDs must be globally unique',
    );
    for (const out of explicitResults) {
      assert.deepEqual(multimodalSlicerSkill.outputSchema.parse(out), out);
    }

    // Verify global DB primary key & per-project sort_order integrity after 10 concurrent runs
    const [allDbSources, allDbAnchors, allDbSlices] = await Promise.all([
      dbCtx.db.select().from(schema.sources),
      dbCtx.db.select().from(schema.sourceAnchors),
      dbCtx.db.select().from(schema.dataSlices),
    ]);
    assert.equal(new Set(allDbSources.map((s) => s.id)).size, allDbSources.length);
    assert.equal(new Set(allDbAnchors.map((a) => a.id)).size, allDbAnchors.length);
    assert.equal(new Set(allDbSlices.map((s) => s.id)).size, allDbSlices.length);

    const projASources = allDbSources.filter((s) => s.projectId === projA.id);
    assert.equal(
      new Set(projASources.map((s) => s.sortOrder)).size,
      projASources.length,
      'Concurrent same-project sources must receive distinct sortOrder values',
    );
    const projASlices = allDbSlices.filter((s) => s.projectId === projA.id);
    assert.equal(
      new Set(projASlices.map((s) => s.sortOrder)).size,
      projASlices.length,
      'Concurrent same-project slices must receive distinct sortOrder values',
    );

    // 2. Modality-changing re-slice: PNG image -> PDF document (both implicit via mimeType/filename AND explicit modality: 'document')
    const initialPngMorph = await multimodalSlicerSkill.run(
      {
        sourceId: 'SRC-MORPH-TEST',
        title: 'Initial Night Photo',
        filename: 'lamp07_initial.png',
        mimeType: 'image/png',
        fileBase64: buildMinimalPngBuffer().toString('base64'),
      },
      ctxProjA,
    );
    assert.equal(initialPngMorph.source.modality, 'image');
    assert.ok(initialPngMorph.source.imageUrl);
    assert.equal(initialPngMorph.source.regions?.length, 1);

    // 2a. Re-slice PNG -> PDF WITHOUT explicit input.modality
    const reslicedPdfImplicit = await multimodalSlicerSkill.run(
      {
        sourceId: 'SRC-MORPH-TEST',
        title: 'Replaced With Municipal PDF Audit',
        filename: 'municipal_audit.pdf',
        mimeType: 'application/pdf',
        fileBase64: buildMinimalPdfBuffer().toString('base64'),
      },
      ctxProjA,
    );
    assert.equal(reslicedPdfImplicit.source.modality, 'document');
    assert.equal(reslicedPdfImplicit.source.imageUrl, undefined);
    assert.equal(reslicedPdfImplicit.source.regions, undefined);
    assert.ok((reslicedPdfImplicit.source.segments?.length ?? 0) >= 2);
    assert.deepEqual(
      multimodalSlicerSkill.outputSchema.parse(reslicedPdfImplicit),
      reslicedPdfImplicit,
    );

    // 2b. Re-slice PNG -> explicit modality: 'document'
    const initialPngExplicit = await multimodalSlicerSkill.run(
      {
        sourceId: 'SRC-MORPH-EXPLICIT',
        title: 'Second Night Photo',
        filename: 'lamp07_second.png',
        mimeType: 'image/png',
        fileBase64: buildMinimalPngBuffer().toString('base64'),
      },
      ctxProjA,
    );
    assert.equal(initialPngExplicit.source.modality, 'image');
    assert.ok(initialPngExplicit.source.imageUrl);

    const reslicedPdfExplicit = await multimodalSlicerSkill.run(
      {
        sourceId: 'SRC-MORPH-EXPLICIT',
        title: 'Explicit Modality Document Re-Slice',
        modality: 'document',
        fileBase64: buildMinimalPdfBuffer().toString('base64'),
      },
      ctxProjA,
    );
    assert.equal(reslicedPdfExplicit.source.modality, 'document');
    assert.equal(reslicedPdfExplicit.source.imageUrl, undefined);
    assert.equal(reslicedPdfExplicit.source.regions, undefined);
    assert.ok((reslicedPdfExplicit.source.segments?.length ?? 0) >= 2);
    assert.deepEqual(
      multimodalSlicerSkill.outputSchema.parse(reslicedPdfExplicit),
      reslicedPdfExplicit,
    );

    // 3. modelOnboardingSkill test_provider with inline extraConfig.headers (both strict array and plain object)
    const receivedGatewayHeaders: Array<string | undefined> = [];
    const headerProtectedGateway = await startLocalHttpServer((req, res) => {
      const gwToken = req.headers['x-gateway-token'] as string | undefined;
      receivedGatewayHeaders.push(gwToken);
      res.setHeader('content-type', 'application/json');
      if (gwToken !== 'gw-secret-r3-token') {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: { message: 'Missing x-gateway-token header' } }));
        return;
      }
      if (req.url?.endsWith('/models')) {
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'gpt-4o-mini', object: 'model' }],
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          id: 'cmpl-gw-ok',
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' },
          ],
        }),
      );
    });
    t.after(async () => headerProtectedGateway.close());

    const onboardRouter = createModelRouter({
      db: dbCtx.db,
      secretKeyPath: path.join(SUITE_SCRATCH_ROOT, 'r3_onboard_keys', '.secret.key'),
      ...isolatedRouterDefaults('r3_onboard'),
      scratchDir: path.join(SUITE_SCRATCH_ROOT, 'r3_onboard_scratch'),
      env: isolatedRouterEnv('r3_onboard'),
    });
    const onboardCtx = {
      db: dbCtx.db,
      blobStorage,
      modelRouter: onboardRouter,
      projectId: case04Id,
    };

    // Without header -> 403 failure
    const missingHeaderProbe = await modelOnboardingSkill.run(
      {
        action: 'test_provider',
        testProvider: {
          kind: 'openai_compatible',
          baseUrl: `${headerProtectedGateway.baseUrl}/v1`,
          apiKey: 'sk-gateway-probe-key-1122',
          modelId: 'gpt-4o-mini',
        },
      },
      onboardCtx,
    );
    assert.equal(missingHeaderProbe.ok, false);
    assert.equal(missingHeaderProbe.testResult?.ok, false);
    assert.equal(receivedGatewayHeaders.at(-1), undefined);

    // With strict [{ name, value }] array in extraConfig.headers -> 200 OK
    receivedGatewayHeaders.length = 0;
    const arrayHeaderProbe = await modelOnboardingSkill.run(
      {
        action: 'test_provider',
        testProvider: {
          kind: 'openai_compatible',
          baseUrl: `${headerProtectedGateway.baseUrl}/v1`,
          apiKey: 'sk-gateway-probe-key-1122',
          modelId: 'gpt-4o-mini',
          extraConfig: {
            headers: [{ name: 'x-gateway-token', value: 'gw-secret-r3-token' }],
          },
        },
      },
      onboardCtx,
    );
    assert.equal(arrayHeaderProbe.ok, true);
    assert.equal(arrayHeaderProbe.testResult?.ok, true);
    assert.ok(receivedGatewayHeaders.every((h) => h === 'gw-secret-r3-token'));
    assert.deepEqual(modelOnboardingSkill.outputSchema.parse(arrayHeaderProbe), arrayHeaderProbe);

    // With plain object { 'x-gateway-token': '...' } in extraConfig.headers -> 200 OK
    receivedGatewayHeaders.length = 0;
    const objectHeaderProbe = await modelOnboardingSkill.run(
      {
        action: 'test_provider',
        testProvider: {
          kind: 'openai_compatible',
          baseUrl: `${headerProtectedGateway.baseUrl}/v1`,
          apiKey: 'sk-gateway-probe-key-1122',
          modelId: 'gpt-4o-mini',
          extraConfig: {
            headers: { 'x-gateway-token': 'gw-secret-r3-token' } as unknown as Array<{
              name: string;
              value: string;
            }>,
          },
        },
      },
      onboardCtx,
    );
    assert.equal(objectHeaderProbe.ok, true);
    assert.equal(objectHeaderProbe.testResult?.ok, true);
    assert.ok(receivedGatewayHeaders.every((h) => h === 'gw-secret-r3-token'));
    assert.deepEqual(modelOnboardingSkill.outputSchema.parse(objectHeaderProbe), objectHeaderProbe);

    const onboardSkillRuns = await dbCtx.db
      .select()
      .from(schema.agentSkillRuns)
      .where(eq(schema.agentSkillRuns.skillName, 'model-onboarding'));
    assert.ok(
      !JSON.stringify(onboardSkillRuns).includes('gw-secret-r3-token'),
      'Custom header secret tokens must not leak into agent_skill_runs',
    );

    // 4. curationScoperSkill sourceFilterId pill guard: multi-source (sourceIds + includeSourceIds) -> null vs single source -> 'SRC-03'
    const multiSourceScopeOut = await curationScoperSkill.run(
      {
        explicitFilters: {
          mode: 'filter',
          sourceIds: ['SRC-03'],
          includeSourceIds: ['SRC-01'],
        },
      },
      ctxCase04,
    );
    const multiIncludedIds = multiSourceScopeOut.workspace.sources
      .filter((s) => s.included)
      .map((s) => s.id)
      .sort();
    assert.deepEqual(multiIncludedIds, ['SRC-01', 'SRC-03']);
    assert.equal(
      multiSourceScopeOut.workspace.sourceFilterId,
      null,
      'sourceFilterId pill must be null when 2 sources (SRC-01 + SRC-03) are included',
    );
    assert.deepEqual(
      curationScoperSkill.outputSchema.parse(multiSourceScopeOut),
      multiSourceScopeOut,
    );

    const singleSourceScopeOut = await curationScoperSkill.run(
      {
        explicitFilters: {
          mode: 'filter',
          sourceIds: ['SRC-03'],
        },
      },
      ctxCase04,
    );
    const singleIncludedIds = singleSourceScopeOut.workspace.sources
      .filter((s) => s.included)
      .map((s) => s.id);
    assert.deepEqual(singleIncludedIds, ['SRC-03']);
    assert.equal(singleSourceScopeOut.workspace.sourceFilterId, 'SRC-03');
    assert.deepEqual(
      curationScoperSkill.outputSchema.parse(singleSourceScopeOut),
      singleSourceScopeOut,
    );
  });

  it('returns the Codex CLI failure when the process exits before reading its prompt', async () => {
    const codexPath = path.join(SUITE_SCRATCH_ROOT, 'codex-early-exit');
    const scratchDir = path.join(SUITE_SCRATCH_ROOT, 'codex-early-exit-scratch');
    await fsp.writeFile(codexPath, '#!/bin/sh\nprintf "Unavailable model" >&2\nexit 2\n', {
      mode: 0o700,
    });
    const adapter = new CodexCliProviderAdapter({ codexPath, scratchDir });

    await assert.rejects(
      adapter.generateStructured('unavailable-model', {
        slot: 'deep_reasoning',
        schemaName: 'result',
        outputSchema: z.object({ text: z.string() }),
        systemInstruction: 'Summarize field notes.',
        userPrompt: 'A field observation. '.repeat(20_000),
      }),
      /Codex CLI exited with code 2: Unavailable model/,
    );
    assert.deepEqual(await fsp.readdir(scratchDir), []);
  });

  it('allows the SDK to discover Vertex ADC without a local credential file', async (t) => {
    const dbCtx = await createDatabase({ inMemory: true });
    t.after(() => dbCtx.close());
    const env = {
      GOOGLE_CLOUD_PROJECT: 'fixture-project',
      CLOUDSDK_CONFIG: path.join(SUITE_SCRATCH_ROOT, 'no-gcloud-credentials'),
    };
    const adapter = new GeminiProviderAdapter({ kind: 'vertex_adc', env });

    // Constructing the client must leave the SDK free to discover workload identity at request time.
    assert.doesNotThrow(() => adapter['createClient']());
    const noCredentials = createModelRouter({
      db: dbCtx.db,
      ...isolatedRouterDefaults('vertex_adc_none'),
      env: isolatedRouterEnv('vertex_adc_none', env),
    });
    assert.equal(await noCredentials.isSlotConfigured('deep_reasoning'), false);

    const optedIn = createModelRouter({
      db: dbCtx.db,
      ...isolatedRouterDefaults('vertex_adc_opt'),
      env: isolatedRouterEnv('vertex_adc_opt', {
        ...env,
        GOOGLE_GENAI_USE_VERTEXAI: 'true',
      }),
    });
    assert.equal(await optedIn.isSlotConfigured('deep_reasoning'), true);
    assert.equal((await optedIn.embedTexts([])).modelId, 'gemini-embedding-001');
  });
});
