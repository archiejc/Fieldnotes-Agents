import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { createApp } from '../app';
import { CodexCliProviderAdapter } from './codexCliProvider';
import { GeminiProviderAdapter } from './geminiProvider';

describe('PDF multi-slice embedding & Agent/Codex connection regressions', () => {
  it('1. embeds multi-slice batches via Content[] and recovers via per-item fallback when endpoint returns 1 vector', async () => {
    const seenPaths: string[] = [];
    const seenRequestCounts: number[] = [];
    let simulateCollapsedBatch = false;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const url = req.url ?? '';
        seenPaths.push(url);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          requests?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          content?: { parts?: Array<{ text?: string }> };
        };

        res.setHeader('Content-Type', 'application/json');
        if (url.includes(':batchEmbedContents')) {
          const count = body.requests?.length ?? 0;
          seenRequestCounts.push(count);
          if (simulateCollapsedBatch) {
            res.end(JSON.stringify({ embeddings: [{ values: [0.5, 0.5, 0.5] }] }));
            return;
          }
          const embeddings = Array.from({ length: count }, (_, idx) => ({
            values: [idx + 1, 0.25, 0.75],
          }));
          res.end(JSON.stringify({ embeddings }));
          return;
        }

        // Single-item :embedContent
        seenRequestCounts.push(1);
        res.end(JSON.stringify({ embedding: { values: [0.2, 0.4, 0.8] } }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const adapter = new GeminiProviderAdapter({
        kind: 'gemini_api',
        apiKey: 'AIzaSy-test-embed-key-12345',
        baseUrl,
      });

      // Normal multi-slice batch: SDK must send 3 separate batch requests (not collapse string[] into 1)
      const normalVectors = await adapter.embedTexts(
        'gemini-embedding-2',
        ['Slice 1 headline', 'Slice 2 table', 'Slice 3 quote'],
      );
      assert.equal(normalVectors.length, 3);
      assert.equal(normalVectors[0]!.length, 768);
      assert.equal(seenRequestCounts[0], 3, 'batchEmbedContents must receive 3 separate Content items');

      // Collapsed batch simulation: adapter must gracefully fall back to per-item embeddings
      simulateCollapsedBatch = true;
      const fallbackVectors = await adapter.embedTexts(
        'gemini-embedding-2',
        ['Page 1', 'Page 2', 'Page 3'],
      );
      assert.equal(fallbackVectors.length, 3);
      assert.equal(fallbackVectors[2]!.length, 768);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('2. falls back from paid-only gemini-4-neon FreeTier 429 (limit: 0) directly to gemini-3.1-flash-lite', async () => {
    const requestedUrls: string[] = [];

    const server = http.createServer((req, res) => {
      const url = req.url ?? '';
      requestedUrls.push(url);
      if (url.includes('gemini-4-neon')) {
        res.statusCode = 429;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              message:
                'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: gemini-4-neon',
            },
          }),
        );
        return;
      }

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: 'Grounded sidekick answer via flash-lite' }],
              },
            },
          ],
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const adapter = new GeminiProviderAdapter({
        kind: 'gemini_api',
        apiKey: 'AIzaSy-test-fallback-key-12345',
        baseUrl,
      });

      const result = await adapter.generateAgentToolLoop({
        modelId: 'gemini-4-neon',
        systemInstruction: 'Be concise.',
        userPrompt: 'Summarize the case.',
        tools: [],
      });

      assert.equal(result.replyText, 'Grounded sidekick answer via flash-lite');
      assert.ok(
        requestedUrls.some((u) => u.includes('gemini-4-neon')),
        'initial call should attempt requested model',
      );
      assert.ok(
        requestedUrls.some((u) => u.includes('gemini-3.1-flash-lite')),
        'should fall back directly to gemini-3.1-flash-lite on FreeTier limit: 0 429',
      );
      assert.equal(
        requestedUrls.some((u) => u.includes('gemini-4-hydrogen')),
        false,
        'must NEVER route onto gemini-4-hydrogen',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('3. retries unsupported ChatGPT model at startup (0 JSONL events) without --model and blocks replay after JSONL thread.started + turn.failed (exit 0)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-codex-retry-'));
    const fakeCodexPath = path.join(tmpDir, 'codex');
    const logPath = path.join(tmpDir, 'invocations.log');
    const postEventLogPath = path.join(tmpDir, 'post-event-invocations.log');
    const fakePostEventCodexPath = path.join(tmpDir, 'codex-post-event');

    const startupRetryScript = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
const modelIdx = args.indexOf('--model');
if (modelIdx !== -1 && args[modelIdx + 1] === 'gpt-5-codex') {
  console.error("ERROR: The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account.");
  process.exit(1);
}
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't2' }));
console.log(JSON.stringify({
  type: 'item.completed',
  item: { id: 'item_0', type: 'agent_message', text: 'Codex succeeded on default account model' },
}));
process.exit(0);
`;
    const postEventScript = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(postEventLogPath)}, JSON.stringify(args) + '\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 't1' }));
console.log(JSON.stringify({
  type: 'turn.failed',
  error: { message: "The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account." },
}));
process.exit(0);
`;
    await fs.writeFile(fakeCodexPath, startupRetryScript, { mode: 0o755 });
    await fs.writeFile(fakePostEventCodexPath, postEventScript, { mode: 0o755 });

    try {
      const startupAdapter = new CodexCliProviderAdapter({
        codexPath: fakeCodexPath,
        scratchDir: path.join(tmpDir, 'scratch'),
      });

      const result = await startupAdapter.runAgentTurn({
        modelId: 'gpt-5-codex',
        systemInstruction: 'You are a field researcher.',
        userPrompt: 'Say ok.',
      });

      assert.equal(result.replyText, 'Codex succeeded on default account model');
      const invocations = (await fs.readFile(logPath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string[]);
      assert.equal(invocations.length, 2, 'should retry once without --model on startup rejection');
      assert.ok(invocations[0]!.includes('--model'));
      assert.equal(invocations[1]!.includes('--model'), false);

      const postEventAdapter = new CodexCliProviderAdapter({
        codexPath: fakePostEventCodexPath,
        scratchDir: path.join(tmpDir, 'scratch-post'),
      });
      await assert.rejects(
        () =>
          postEventAdapter.runAgentTurn({
            modelId: 'gpt-5-codex',
            systemInstruction: 'You are a field researcher.',
            userPrompt: 'Say ok.',
          }),
        /not supported when using Codex with a ChatGPT account/i,
      );
      const postEventInvocations = (await fs.readFile(postEventLogPath, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean);
      assert.equal(
        postEventInvocations.length,
        1,
        'must NOT spawn a second process after receiving JSONL thread.started + turn.failed',
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('4. discovers Codex CLI auto-installed inside dataDir/cli-bin/node_modules/.bin via createApp', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-cli-path-'));
    const dataDir = path.join(tmpDir, 'data');
    const scratchDir = path.join(tmpDir, 'scratch');
    const localBinDir = path.join(dataDir, 'cli-bin', 'node_modules', '.bin');
    await fs.mkdir(localBinDir, { recursive: true });

    const fakeCodex = path.join(localBinDir, 'codex');
    await fs.writeFile(
      fakeCodex,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const appInstance = await createApp({
      inMemory: true,
      dataDir,
      scratchDir,
      enableFrontend: false,
      seedOnBoot: false,
    });

    try {
      const status = await appInstance.modelRouter.getCodexCliStatus();
      assert.equal(status.installed, true);
      assert.equal(status.loggedIn, true);
      assert.equal(status.authMode, 'chatgpt');
    } finally {
      await appInstance.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('5. extracts Codex ERROR tail past verbose stderr warnings in generateStructured and retries without --model', async () => {
    const { z } = await import('zod');
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-codex-struct-'));
    const fakeCodexPath = path.join(tmpDir, 'codex');

    const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const modelIdx = args.indexOf('--model');
const outIdx = args.indexOf('-o');
const outPath = outIdx !== -1 ? args[outIdx + 1] : null;
if (modelIdx !== -1 && args[modelIdx + 1] === 'gpt-5-codex') {
  console.error('(node:1980) [UNDICI-EHPA] Warning: ' + 'x'.repeat(900));
  console.error("ERROR: The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account.");
  process.exit(1);
}
if (outPath) {
  fs.writeFileSync(outPath, JSON.stringify({ summary: 'Recovered structured output' }));
}
process.exit(0);
`;
    await fs.writeFile(fakeCodexPath, script, { mode: 0o755 });

    try {
      const adapter = new CodexCliProviderAdapter({
        codexPath: fakeCodexPath,
        scratchDir: path.join(tmpDir, 'scratch'),
      });

      const out = await adapter.generateStructured('gpt-5-codex', {
        slot: 'fast_extract',
        schemaName: 'TestSummary',
        systemInstruction: 'Summarize.',
        userPrompt: 'Hello.',
        outputSchema: z.object({ summary: z.string() }),
      });

      assert.equal(out.summary, 'Recovered structured output');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('6. recognizes gemini-helium and sends HIGH thinkingLevel for chat/deep_reasoning and MEDIUM for multimodal_ingest', async () => {
    const capturedBodies: Array<{ url: string; body: Record<string, any> }> = [];

    const server = http.createServer((req, res) => {
      const url = req.url ?? '';
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const body = raw ? (JSON.parse(raw) as Record<string, any>) : {};
        capturedBodies.push({ url, body });
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        const replyText = body.generationConfig?.responseMimeType === 'application/json'
          ? '{"ok":true}'
          : 'Helium answer';
        res.end(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: replyText }],
                },
              },
            ],
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const adapter = new GeminiProviderAdapter({
        kind: 'gemini_api',
        apiKey: 'AIzaSy-test-helium-key-12345',
        baseUrl,
        env: {},
      });

      const chatRes = await adapter.generateAgentToolLoop({
        modelId: 'gemini-helium',
        systemInstruction: 'Answer concisely.',
        userPrompt: 'Hi.',
        tools: [],
      });
      assert.equal(chatRes.replyText, 'Helium answer');

      await adapter.generateStructured('gemini-helium', {
        slot: 'deep_reasoning',
        schemaName: 'OkSchema',
        systemInstruction: 'Return JSON.',
        userPrompt: 'Check.',
        outputSchema: z.object({ ok: z.boolean() }),
      });

      await adapter.generateStructured('gemini-helium', {
        slot: 'multimodal_ingest',
        schemaName: 'OkSchema',
        systemInstruction: 'Return JSON.',
        userPrompt: 'Parse PDF.',
        outputSchema: z.object({ ok: z.boolean() }),
      });

      assert.equal(capturedBodies.length, 3);
      assert.ok(capturedBodies.every((c) => c.url.includes('gemini-helium')));
      assert.equal(
        capturedBodies[0]!.body.generationConfig?.thinkingConfig?.thinkingLevel,
        'HIGH',
      );
      assert.equal(
        capturedBodies[1]!.body.generationConfig?.thinkingConfig?.thinkingLevel,
        'HIGH',
      );
      assert.equal(
        capturedBodies[2]!.body.generationConfig?.thinkingConfig?.thinkingLevel,
        'MEDIUM',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
