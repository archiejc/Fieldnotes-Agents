import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { z } from 'zod';
import type {
  CliHarnessStatus,
  ModelOnboardingStatus,
  ParserServiceStatus,
} from '../../src/domain/apiTypes';
import { createDatabase } from '../db/client';
import { createModelsRouter } from '../routes/models';
import { ModelOnboardingStatusSchema } from '../skills/model-onboarding/schema';
import { ModelNotConfiguredError } from '../skills/types';
import { AntigravityAcpProviderAdapter } from './antigravityAcpProvider';
import {
  ALL_CLI_HARNESS_IDS,
  CLI_PROVIDER_KINDS,
  GenericCliHarnessAdapter,
  detectAllCliHarnesses,
  isCliProviderKind,
  resolveExecutableInPath,
  runSafeCliCommand,
  selectPreferredReadyHarness,
} from './cliHarnessRegistry';
import { CodexCliProviderAdapter } from './codexCliProvider';
import {
  DEFAULT_GEMINI_TIMEOUT_MS,
  GeminiProviderAdapter,
} from './geminiProvider';
import {
  LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID,
  LOCAL_DETERMINISTIC_EMBEDDING_SPACE_ID,
  computeLocalDeterministicEmbedding768,
  embedTextsLocally,
} from './localEmbedding';
import { createModelRouter } from './modelRouter';

function cosineSim(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

describe('Workstream A: Host CLI Harness Auto-Detection, Zero-API-Key Routing, Local Embeddings & Gemini Hardening', () => {
  let suiteRoot = '';
  let fakeBinDir = '';
  let fakeHomeDir = '';
  let cliAuditLogPath = '';

  before(async () => {
    suiteRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-cli-harness-suite-'));
    fakeBinDir = path.join(suiteRoot, 'bin');
    fakeHomeDir = path.join(suiteRoot, 'fake-home');
    cliAuditLogPath = path.join(suiteRoot, 'cli-audit.jsonl');
    await fs.mkdir(fakeBinDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(fakeHomeDir, { recursive: true, mode: 0o700 });

    // Place unreadable canary trap files at raw OAuth paths to prove we NEVER read them
    for (const rel of [
      path.join('.codex', 'auth.json'),
      path.join('.gemini', 'oauth_creds.json'),
      '.claude.json',
    ]) {
      const full = path.join(fakeHomeDir, rel);
      await fs.mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
      await fs.writeFile(full, 'FORBIDDEN_RAW_OAUTH_SECRET', { mode: 0o000 });
    }

    // 1. Mock `agy` (Antigravity ACP)
    await fs.writeFile(
      path.join(fakeBinDir, 'agy'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliAuditLogPath)}, JSON.stringify({
  bin: 'agy',
  args,
  cwd: process.cwd(),
  hasNodeOptions: Object.prototype.hasOwnProperty.call(process.env, 'NODE_OPTIONS'),
}) + '\\n');
if (args[0] === '--version') {
  console.log('agy 2.1.0-mock');
  process.exit(0);
}
if (args[0] === 'acp' && args[1] === '--help') {
  if (process.env.MOCK_AGY_UNAUTH === '1') {
    console.error('Error: not logged in. Please run agy acp --login');
    process.exit(1);
  }
  console.log('Usage: agy acp [--login]');
  process.exit(0);
}
if (args[0] === 'acp') {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let idx = buf.indexOf('\\n');
    while (idx >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      idx = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
      } else if (msg.method === 'session/new') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-sess-1' } }) + '\\n');
      } else if (msg.method === 'session/prompt') {
        if (process.env.MOCK_AGY_HANG === '1') {
          return;
        }
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            text: JSON.stringify({ harness: 'agy', ok: true }),
            stopReason: 'end_turn',
          },
        }) + '\\n');
      }
    }
  });
  return;
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    // 2. Mock `codex`
    await fs.writeFile(
      path.join(fakeBinDir, 'codex'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliAuditLogPath)}, JSON.stringify({
  bin: 'codex',
  args,
  cwd: process.cwd(),
  hasNodeOptions: Object.prototype.hasOwnProperty.call(process.env, 'NODE_OPTIONS'),
}) + '\\n');
if (args[0] === 'login' && args[1] === 'status') {
  if (process.env.MOCK_CODEX_UNAUTH === '1') {
    console.log('Not logged in');
    process.exit(1);
  }
  console.log('Logged in using ChatGPT Pro');
  process.exit(0);
}
if (args[0] === 'exec') {
  if (process.env.MOCK_CODEX_HANG === '1') {
    process.on('SIGTERM', () => {
      fs.appendFileSync(${JSON.stringify(cliAuditLogPath)}, JSON.stringify({ bin: 'codex', signal: 'SIGTERM' }) + '\\n');
    });
    setInterval(() => {}, 1000);
    return;
  }
  const outIdx = args.indexOf('-o');
  const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
  let prompt = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { prompt += c; });
  process.stdin.on('end', () => {
    const payload = JSON.stringify({ harness: 'codex', ok: true, echoLen: prompt.length });
    if (outPath) fs.writeFileSync(outPath, payload, 'utf8');
    console.log(payload);
    process.exit(0);
  });
  return;
}
process.exit(2);
`,
      { mode: 0o755 },
    );

    // 3. Mock `claude`
    await fs.writeFile(
      path.join(fakeBinDir, 'claude'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliAuditLogPath)}, JSON.stringify({
  bin: 'claude',
  args,
  cwd: process.cwd(),
  hasNodeOptions: Object.prototype.hasOwnProperty.call(process.env, 'NODE_OPTIONS'),
}) + '\\n');
if (args[0] === '--version') {
  console.log('1.0.58 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  if (process.env.MOCK_CLAUDE_NO_AUTH_CMD === '1') {
    console.error('error: unknown command "auth"');
    process.exit(1);
  }
  if (process.env.MOCK_CLAUDE_UNAUTH === '1') {
    console.log(JSON.stringify({ loggedIn: false, authMethod: 'none' }));
    process.exit(1);
  }
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
  process.exit(0);
}
if (args[0] === '--help') {
  if (process.env.MOCK_CLAUDE_UNAUTH === '1') {
    console.error('Error: Not logged in. Please log in first.');
    process.exit(1);
  }
  console.log('Usage: claude [options] [prompt]');
  process.exit(0);
}
if (args.includes('-p')) {
  const mIdx = args.indexOf('--model');
  if (mIdx >= 0 && args[mIdx + 1] === 'unsupported-claude-model') {
    console.error('Error: model unsupported-claude-model is not supported for this account');
    process.exit(1);
  }
  const usedModel = mIdx >= 0 ? args[mIdx + 1] : 'default';
  let stdinText = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { stdinText += c; });
  process.stdin.on('end', () => {
    if (stdinText.includes('Return ONLY a single valid JSON object')) {
      console.log(JSON.stringify({ harness: 'claude', ok: true, usedModel }));
    } else {
      console.log('Claude agent reply (' + usedModel + ')');
    }
    process.exit(0);
  });
  return;
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    // 4. Mock `gemini`
    await fs.writeFile(
      path.join(fakeBinDir, 'gemini'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliAuditLogPath)}, JSON.stringify({
  bin: 'gemini',
  args,
  cwd: process.cwd(),
  hasNodeOptions: Object.prototype.hasOwnProperty.call(process.env, 'NODE_OPTIONS'),
}) + '\\n');
if (args[0] === '--version') {
  console.log('0.8.2');
  process.exit(0);
}
if (args[0] === '--help') {
  if (process.env.MOCK_GEMINI_UNAUTH === '1') {
    console.error('Authentication required: not logged in');
    process.exit(1);
  }
  console.log('Usage: gemini [-p prompt] [-m model]');
  process.exit(0);
}
if (args.includes('-p')) {
  const mIdx = args.indexOf('-m');
  if (mIdx >= 0 && args[mIdx + 1] === 'unsupported-gemini-cli-model') {
    console.error('Error: model not found: unsupported-gemini-cli-model');
    process.exit(1);
  }
  const usedModel = mIdx >= 0 ? args[mIdx + 1] : 'default';
  let stdinText = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { stdinText += c; });
  process.stdin.on('end', () => {
    if (stdinText.includes('Return ONLY a single valid JSON object')) {
      console.log('Here is the JSON:\\n\`\`\`json\\n' + JSON.stringify({ harness: 'gemini', ok: true, usedModel }) + '\\n\`\`\`');
    } else {
      console.log('Gemini CLI agent reply (' + usedModel + ')');
    }
    process.exit(0);
  });
  return;
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    // 5. Mock `pi`
    await fs.writeFile(
      path.join(fakeBinDir, 'pi'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliAuditLogPath)}, JSON.stringify({
  bin: 'pi',
  args,
  cwd: process.cwd(),
  hasNodeOptions: Object.prototype.hasOwnProperty.call(process.env, 'NODE_OPTIONS'),
}) + '\\n');
if (args[0] === '--version') {
  console.log('pi 0.4.1');
  process.exit(0);
}
if (args[0] === '--help') {
  if (process.env.MOCK_PI_UNAUTH === '1') {
    console.error('Error: unauthenticated session');
    process.exit(1);
  }
  console.log('Usage: pi -p [--model <id>]');
  process.exit(0);
}
if (args.includes('-p')) {
  const mIdx = args.indexOf('--model');
  if (mIdx >= 0 && args[mIdx + 1] === 'unsupported-pi-model') {
    console.error('Unknown model: unsupported-pi-model');
    process.exit(1);
  }
  const usedModel = mIdx >= 0 ? args[mIdx + 1] : 'default';
  let stdinText = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { stdinText += c; });
  process.stdin.on('end', () => {
    if (stdinText.includes('Return ONLY a single valid JSON object')) {
      console.log(JSON.stringify({ harness: 'pi', ok: true, usedModel }));
    } else {
      console.log('Pi CLI agent reply (' + usedModel + ')');
    }
    process.exit(0);
  });
  return;
}
process.exit(0);
`,
      { mode: 0o755 },
    );
  });

  after(async () => {
    // Restore permissions on canary files so recursive cleanup succeeds cleanly
    for (const rel of [
      path.join('.codex', 'auth.json'),
      path.join('.gemini', 'oauth_creds.json'),
      '.claude.json',
    ]) {
      await fs.chmod(path.join(fakeHomeDir, rel), 0o600).catch(() => undefined);
    }
    await fs.rm(suiteRoot, { recursive: true, force: true }).catch(() => undefined);
  });

  it('1. computes deterministic 768-d L2-normalized local embeddings with coherent similarity & zero API keys', () => {
    assert.equal(LOCAL_DETERMINISTIC_EMBEDDING_MODEL_ID, 'deterministic-hash-768');
    assert.equal(LOCAL_DETERMINISTIC_EMBEDDING_SPACE_ID, 'deterministic-hash-768');
    assert.equal(ALL_CLI_HARNESS_IDS.length, 5);
    assert.equal(CLI_PROVIDER_KINDS.length, 5);
    assert.equal(isCliProviderKind('claude_cli'), true);
    assert.equal(isCliProviderKind('local_deterministic'), false);

    const v1 = computeLocalDeterministicEmbedding768(
      'Relay R-04 oxidized contact caused Lamp #07 flicker in East Alley',
    );
    const v1Repeat = computeLocalDeterministicEmbedding768(
      'Relay R-04 oxidized contact caused Lamp #07 flicker in East Alley',
    );
    const vSimilar = computeLocalDeterministicEmbedding768(
      'East Alley Lamp #07 intermittent flicker traced to Relay R-04 oxidation',
    );
    const vUnrelated = computeLocalDeterministicEmbedding768(
      'Quarterly macroeconomics bond yield treasury auction report',
    );

    assert.equal(v1.length, 768);
    assert.deepEqual(v1, v1Repeat, 'embedding must be strictly deterministic');
    const l2Norm = Math.hypot(...v1);
    assert.ok(Math.abs(l2Norm - 1) < 1e-6, `expected unit L2 norm, got ${l2Norm}`);

    const simRelated = cosineSim(v1, vSimilar);
    const simUnrelated = cosineSim(v1, vUnrelated);
    assert.ok(
      simRelated > simUnrelated + 0.25,
      `related similarity (${simRelated}) should exceed unrelated (${simUnrelated})`,
    );

    const emptyVec = computeLocalDeterministicEmbedding768('   ');
    assert.equal(emptyVec.length, 768);
    assert.ok(emptyVec.every((x) => x === 0));

    const batch = embedTextsLocally(['东巷路灯闪烁记录', 'East Alley field observation']);
    assert.equal(batch.modelId, 'deterministic-hash-768');
    assert.equal(batch.embeddingSpaceId, 'deterministic-hash-768');
    assert.equal(batch.vectors.length, 2);
    assert.equal(batch.vectors[0]?.length, 768);
    assert.ok(Math.abs(Math.hypot(...batch.vectors[0]!) - 1) < 1e-6);
  });

  it('2. detects all 5 host CLI harnesses safely via PATH scan, strips NODE_OPTIONS, cleans isolated temp cwd, and honors FIELDNOTES_CLI_HARNESS', async () => {
    // Verify directory with X_OK is NOT mistaken for an executable file
    const dirWithExecBit = path.join(suiteRoot, 'dir-collision');
    await fs.mkdir(path.join(dirWithExecBit, 'phantom'), { recursive: true, mode: 0o755 });
    assert.equal(resolveExecutableInPath('phantom', { PATH: dirWithExecBit }), null);
    assert.equal(
      resolveExecutableInPath('claude', { PATH: fakeBinDir }),
      path.join(fakeBinDir, 'claude'),
    );

    const testEnv: NodeJS.ProcessEnv = {
      PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
      HOME: fakeHomeDir,
      NODE_OPTIONS: '--max-old-space-size=4096',
    };

    const harnesses = await detectAllCliHarnesses({ env: testEnv });
    assert.equal(harnesses.length, 5);
    for (const id of ALL_CLI_HARNESS_IDS) {
      const entry = harnesses.find((h) => h.id === id);
      assert.ok(entry, `missing status for harness ${id}`);
      assert.equal(entry.installed, true, `${id} should be installed`);
      assert.equal(entry.loggedIn, true, `${id} should be logged in`);
      assert.equal(entry.ready, true, `${id} should be ready`);
      assert.equal(entry.binaryPath, path.join(fakeBinDir, id));
      assert.deepEqual(entry.eligibleSlots, ['fast_extract', 'deep_reasoning']);
    }

    // Default preference picks first ready in ALL_CLI_HARNESS_IDS ('agy'), override picks requested harness
    assert.equal(selectPreferredReadyHarness(harnesses)?.id, 'agy');
    assert.equal(selectPreferredReadyHarness(harnesses, 'claude')?.id, 'claude');
    assert.equal(selectPreferredReadyHarness(harnesses, 'gemini_cli')?.id, 'gemini');
    assert.equal(selectPreferredReadyHarness(harnesses, 'pi')?.id, 'pi');

    // Verify `claude --help` fallback when `claude auth status` subcommand is unavailable, plus unauthenticated states
    const fallbackHarnesses = await detectAllCliHarnesses({
      env: {
        ...testEnv,
        MOCK_CLAUDE_NO_AUTH_CMD: '1',
        MOCK_AGY_UNAUTH: '1',
        MOCK_CODEX_UNAUTH: '1',
        MOCK_GEMINI_UNAUTH: '1',
      },
    });
    assert.equal(fallbackHarnesses.find((h) => h.id === 'claude')?.ready, true);
    assert.equal(fallbackHarnesses.find((h) => h.id === 'agy')?.ready, false);
    assert.equal(fallbackHarnesses.find((h) => h.id === 'codex')?.ready, false);
    assert.equal(fallbackHarnesses.find((h) => h.id === 'gemini')?.ready, false);
    assert.equal(
      selectPreferredReadyHarness(fallbackHarnesses, 'agy')?.id,
      'pi',
      'when preferred agy is unauthenticated, falls back to first ready harness',
    );

    // Execute GenericCliHarnessAdapter across claude, gemini, and pi (including unsupported --model/-m retry!)
    const OutSchema = z.object({
      harness: z.string(),
      ok: z.boolean(),
      usedModel: z.string(),
    });

    for (const [id, badModel] of [
      ['claude', 'unsupported-claude-model'],
      ['gemini', 'unsupported-gemini-cli-model'],
      ['pi', 'unsupported-pi-model'],
    ] as const) {
      const adapter = new GenericCliHarnessAdapter(id, { env: testEnv });
      const conn = await adapter.testConnection({ slot: 'fast_extract' });
      assert.equal(conn.ok, true);

      const badSlotConn = await adapter.testConnection({ slot: 'embedding' });
      assert.equal(badSlotConn.ok, false);

      const structured = await adapter.generateStructured(badModel, {
        slot: 'fast_extract',
        schemaName: 'HarnessProbe',
        systemInstruction: 'Return JSON.',
        userPrompt: 'Probe harness.',
        outputSchema: OutSchema,
      });
      assert.equal(structured.harness, id);
      assert.equal(structured.ok, true);
      assert.equal(
        structured.usedModel,
        'default',
        `${id} should automatically retry without --model/-m when model is unsupported`,
      );

      const deltas: string[] = [];
      const turn = await adapter.runAgentTurn({
        modelId: 'default',
        systemInstruction: 'You are Sidekick.',
        userPrompt: 'Hello.',
        onTextDelta: (d) => deltas.push(d),
      });
      assert.match(turn.replyText, /reply \(default\)/i);
      assert.equal(deltas.join(''), turn.replyText);
    }

    // Inspect audit log to verify NODE_OPTIONS was stripped on EVERY subprocess call and temp cwds were deleted
    const auditEntries = (await fs.readFile(cliAuditLogPath, 'utf8'))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { bin: string; cwd?: string; hasNodeOptions?: boolean; args?: string[] });

    assert.ok(auditEntries.length >= 10);
    for (const entry of auditEntries) {
      if (typeof entry.hasNodeOptions === 'boolean') {
        assert.equal(
          entry.hasNodeOptions,
          false,
          `NODE_OPTIONS must be stripped for ${entry.bin}`,
        );
      }
      if (entry.cwd) {
        assert.ok(
          entry.cwd.startsWith(os.tmpdir()),
          `CLI cwd (${entry.cwd}) must be isolated inside os.tmpdir()`,
        );
        assert.equal(
          fsSync.existsSync(entry.cwd),
          false,
          `Isolated temp dir (${entry.cwd}) must be removed in finally`,
        );
      }
    }
  });

  it('3. enforces SIGTERM -> grace -> SIGKILL and AbortSignal across runSafeCliCommand, CodexCliProviderAdapter, and AntigravityAcpProviderAdapter', async () => {
    // Stubborn script that traps & ignores SIGTERM, proving SIGKILL terminates it after graceMs
    const sigLogPath = path.join(suiteRoot, 'sigterm-grace.log');
    const stubbornBin = path.join(fakeBinDir, 'stubborn-cli');
    await fs.writeFile(
      stubbornBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
process.on('SIGTERM', () => {
  fs.appendFileSync(${JSON.stringify(sigLogPath)}, 'GOT_SIGTERM\\n');
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    const timedOutRes = await runSafeCliCommand({
      executablePath: stubbornBin,
      args: [],
      timeoutMs: 500,
      killGraceMs: 250,
    });
    assert.equal(timedOutRes.ok, false);
    assert.equal(timedOutRes.timedOut, true);
    const sigLog = await fs.readFile(sigLogPath, 'utf8');
    assert.match(sigLog, /GOT_SIGTERM/, 'must send SIGTERM before escalating to SIGKILL');

    // AbortSignal cancellation on CodexCliProviderAdapter.generateStructured
    const codexAbortCtrl = new AbortController();
    const codexAdapter = new CodexCliProviderAdapter({
      codexPath: path.join(fakeBinDir, 'codex'),
      env: {
        PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
        MOCK_CODEX_HANG: '1',
      },
    });
    setTimeout(() => codexAbortCtrl.abort(), 120);
    await assert.rejects(
      () =>
        codexAdapter.generateStructured(
          'default',
          {
            slot: 'fast_extract',
            schemaName: 'AbortProbe',
            systemInstruction: 'sys',
            userPrompt: 'usr',
            outputSchema: z.object({ ok: z.boolean() }),
          },
          { signal: codexAbortCtrl.signal },
        ),
      /aborted/i,
    );

    // AbortSignal cancellation on AntigravityAcpProviderAdapter.generateStructured
    const agyAbortCtrl = new AbortController();
    const agyAdapter = new AntigravityAcpProviderAdapter({
      agyPath: path.join(fakeBinDir, 'agy'),
      env: {
        PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
        MOCK_AGY_HANG: '1',
      },
    });
    setTimeout(() => agyAbortCtrl.abort(), 120);
    await assert.rejects(
      () =>
        agyAdapter.generateStructured(
          'default',
          {
            slot: 'deep_reasoning',
            schemaName: 'AgyAbortProbe',
            systemInstruction: 'sys',
            userPrompt: 'usr',
            outputSchema: z.object({ ok: z.boolean() }),
          },
          { signal: agyAbortCtrl.signal },
        ),
      /aborted/i,
    );
  });

  it('4. supports zero-API-key boot in ModelRouter & /models routes: auto-binds preferred CLI, falls back text-only multimodal_ingest to fast_extract, embeds locally, and serves /models/cli-status', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    const mockParserStatus: ParserServiceStatus = {
      mode: 'pp_structure_v3_docker',
      endpoint: 'http://127.0.0.1:8080',
      healthy: true,
      reachable: true,
      serviceVersion: '3.2.2',
      capabilities: {
        layout: true,
        tableMarkdown: true,
        formulaLatex: true,
        figureCrop: true,
        page1CoverFilter: true,
      },
      statusText: 'PP-StructureV3 local Docker service healthy.',
    };

    const router = createModelRouter({
      db: dbCtx.db,
      secretKeyPath: path.join(suiteRoot, 'zero-key-router', '.secret.key'),
      env: {
        PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
        HOME: fakeHomeDir,
        FIELDNOTES_CLI_HARNESS: 'claude',
      },
      getParserStatus: async () => mockParserStatus,
    });

    const app = express();
    app.use(express.json());
    app.use(
      '/api',
      createModelsRouter({
        modelRouter: router,
        getParserStatus: async () => mockParserStatus,
      }),
    );
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // 4a. Zero-API-key onboarding status & Zod strict schema validation
      const statusRes = await fetch(`${origin}/api/models/status`);
      assert.equal(statusRes.status, 200);
      const status = (await statusRes.json()) as ModelOnboardingStatus;

      assert.equal(status.configured, true, 'core text slots should auto-configure via Claude CLI');
      assert.equal(
        status.allSlotsConfigured,
        false,
        'allSlotsConfigured remains false while no cloud VLM is bound to multimodal_ingest',
      );
      assert.equal(status.activeCliHarnessId, 'claude');
      assert.equal(status.slots.fast_extract.configured, true);
      assert.equal(status.slots.fast_extract.providerId, 'cli:claude');
      assert.equal(status.slots.fast_extract.providerKind, 'claude_cli');
      assert.equal(status.slots.fast_extract.modelId, 'default');
      assert.equal(status.slots.deep_reasoning.configured, true);
      assert.equal(status.slots.deep_reasoning.providerId, 'cli:claude');
      assert.equal(status.slots.multimodal_ingest.configured, false);
      assert.equal(status.slots.embedding.configured, true);
      assert.equal(status.slots.embedding.providerKind, 'local_deterministic');
      assert.equal(status.slots.embedding.modelId, 'deterministic-hash-768');
      assert.deepEqual(status.parserService, mockParserStatus);
      assert.deepEqual(status.localEmbeddingFallback, {
        enabled: true,
        modelId: 'deterministic-hash-768',
        dimensions: 768,
        spaceId: 'deterministic-hash-768',
      });
      assert.deepEqual(ModelOnboardingStatusSchema.parse(status), status);

      // 4b. GET /api/models/cli-status
      const cliStatusRes = await fetch(`${origin}/api/models/cli-status`);
      assert.equal(cliStatusRes.status, 200);
      const cliStatusBody = (await cliStatusRes.json()) as {
        harnesses: CliHarnessStatus[];
        activeHarnessId: string | null;
      };
      assert.equal(cliStatusBody.harnesses.length, 5);
      assert.equal(cliStatusBody.activeHarnessId, 'claude');

      // 4c. Text-only multimodal_ingest call seamlessly falls back to fast_extract (Claude CLI)!
      const textOnlyIngest = await router.generateStructured({
        slot: 'multimodal_ingest',
        schemaName: 'SliceEnrichment',
        systemInstruction: 'Synthesize text slices.',
        userPrompt: 'Table 1: Precision 94.2%',
        outputSchema: z.object({
          harness: z.string(),
          ok: z.boolean(),
          usedModel: z.string(),
        }),
      });
      assert.equal(textOnlyIngest.providerId, 'cli:claude');
      assert.equal(textOnlyIngest.data.harness, 'claude');

      // Binary attachment on multimodal_ingest still rejects cleanly with ModelNotConfiguredError('multimodal_ingest')
      await assert.rejects(
        () =>
          router.generateStructured({
            slot: 'multimodal_ingest',
            schemaName: 'BinaryVlmCall',
            systemInstruction: 'Inspect image.',
            userPrompt: 'Describe pixels.',
            attachments: [{ buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]), mimeType: 'image/png' }],
            outputSchema: z.object({ ok: z.boolean() }),
          }),
        (err: unknown) =>
          err instanceof ModelNotConfiguredError && err.slot === 'multimodal_ingest',
      );

      // 4d. Zero-API-key embedTexts falls back to local deterministic 768-d vectors
      const emb = await router.embedTexts(['slice alpha', 'slice beta']);
      assert.equal(emb.modelId, 'deterministic-hash-768');
      assert.equal(emb.embeddingSpaceId, 'deterministic-hash-768');
      assert.equal(emb.vectors.length, 2);
      assert.equal(emb.vectors[0]?.length, 768);

      // 4e. Explicit DB provider upsert + test + runAgentTurn for gemini_cli and local_deterministic via REST routes
      const upsertGeminiCliRes = await fetch(`${origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-gemini-cli',
          kind: 'gemini_cli',
          label: 'Local Gemini CLI',
          bindSlots: {
            fast_extract: 'default',
            deep_reasoning: 'default',
          },
        }),
      });
      assert.equal(upsertGeminiCliRes.status, 200);
      const afterGeminiCli = (await upsertGeminiCliRes.json()) as ModelOnboardingStatus;
      assert.equal(afterGeminiCli.activeCliHarnessId, 'gemini');
      assert.equal(afterGeminiCli.slots.deep_reasoning.providerKind, 'gemini_cli');

      const upsertLocalEmbRes = await fetch(`${origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-local-emb',
          kind: 'local_deterministic',
          label: 'Built-in Local Hash Embedding',
          bindSlots: {
            embedding: 'deterministic-hash-768',
          },
        }),
      });
      assert.equal(upsertLocalEmbRes.status, 200);

      const testGeminiCliRes = await fetch(`${origin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-gemini-cli',
          kind: 'gemini_cli',
          slot: 'deep_reasoning',
        }),
      });
      assert.equal(testGeminiCliRes.status, 200);
      const testGeminiCliBody = (await testGeminiCliRes.json()) as { ok: boolean };
      assert.equal(testGeminiCliBody.ok, true);

      const agentTurnRes = await router.runAgentTurn({
        systemInstruction: 'You are FieldNotes Sidekick.',
        userPrompt: 'Summarize workspace.',
        cwd: suiteRoot,
        tools: [],
        onToolCall: async () => ({}),
      });
      assert.equal(agentTurnRes.handled, true);
      assert.equal(agentTurnRes.providerKind, 'gemini_cli');
      assert.match(agentTurnRes.replyText, /Gemini CLI agent reply/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await dbCtx.close();
    }
  });

  it('5. hardens GeminiProviderAdapter: >=180s default timeout, zero reverse-fallback from flash-lite to flagship, downward flagship fallback, and immediate caller AbortSignal cancellation', async () => {
    // 5a. Timeout resolution defaults to 180_000ms and respects env overrides
    const defaultAdapter = new GeminiProviderAdapter({
      kind: 'gemini_api',
      apiKey: 'AIzaSy-timeout-check-key',
      env: {},
    });
    assert.equal(DEFAULT_GEMINI_TIMEOUT_MS, 180_000);
    assert.equal(defaultAdapter.resolveTimeoutMs(), 180_000);

    const envOverrideAdapter = new GeminiProviderAdapter({
      kind: 'gemini_api',
      apiKey: 'AIzaSy-timeout-check-key',
      env: { FIELDNOTES_GEMINI_TIMEOUT_MS: '240000' },
    });
    assert.equal(envOverrideAdapter.resolveTimeoutMs(), 240_000);

    // 5b. Lightweight model (gemini-3.1-flash-lite) transient 503 retries same model once (NEVER routes onto gemini-4-hydrogen!)
    //     Flagship model (gemini-4-hydrogen) transient 503 falls back downward to gemini-3.1-flash-lite!
    const seenModels: string[] = [];
    let flashLiteAttempt = 0;

    const server = http.createServer((req, res) => {
      const url = req.url ?? '';
      const modelMatch = /models\/([^:?/]+)/.exec(url);
      const model = modelMatch?.[1] ?? url;
      seenModels.push(model);

      res.setHeader('Content-Type', 'application/json');

      if (model === 'gemini-3.1-flash-lite' && flashLiteAttempt === 0) {
        flashLiteAttempt += 1;
        res.statusCode = 503;
        res.end(
          JSON.stringify({
            error: {
              code: 503,
              status: 'UNAVAILABLE',
              message: 'The model is currently experiencing high demand.',
            },
          }),
        );
        return;
      }

      if (model === 'gemini-4-hydrogen') {
        res.statusCode = 504;
        res.end(
          JSON.stringify({
            error: {
              code: 504,
              status: 'DEADLINE_EXCEEDED',
              message: 'This operation was aborted due to upstream deadline.',
            },
          }),
        );
        return;
      }

      if (model === 'gemini-slow-abort') {
        // Delay response so caller AbortSignal fires mid-flight
        setTimeout(() => {
          res.statusCode = 200;
          res.end(
            JSON.stringify({
              candidates: [{ content: { role: 'model', parts: [{ text: '{"ok":true}' }] } }],
            }),
          );
        }, 1_500);
        return;
      }

      res.statusCode = 200;
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: JSON.stringify({ usedModel: model }) }],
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
        apiKey: 'AIzaSy-fallback-hardening-key',
        baseUrl,
      });

      // Lightweight transient 503 -> retries gemini-3.1-flash-lite once, ZERO calls to gemini-4-hydrogen
      const liteRes = await adapter.generateStructured('gemini-3.1-flash-lite', {
        slot: 'fast_extract',
        schemaName: 'LiteRetry',
        systemInstruction: 'Return JSON.',
        userPrompt: 'Test lightweight retry.',
        outputSchema: z.object({ usedModel: z.string() }),
      });
      assert.equal(liteRes.usedModel, 'gemini-3.1-flash-lite');
      assert.deepEqual(seenModels, ['gemini-3.1-flash-lite', 'gemini-3.1-flash-lite']);
      assert.equal(
        seenModels.includes('gemini-4-hydrogen'),
        false,
        'lightweight model must NEVER reverse-fallback onto flagship gemini-4-hydrogen',
      );

      // Flagship transient 504 / abort -> falls back downward to gemini-3.1-flash-lite
      seenModels.length = 0;
      const flagshipRes = await adapter.generateStructured('gemini-4-hydrogen', {
        slot: 'deep_reasoning',
        schemaName: 'FlagshipDownwardFallback',
        systemInstruction: 'Return JSON.',
        userPrompt: 'Test flagship downward fallback.',
        outputSchema: z.object({ usedModel: z.string() }),
      });
      assert.equal(flagshipRes.usedModel, 'gemini-3.1-flash-lite');
      assert.deepEqual(seenModels, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);

      // Caller AbortSignal cancellation -> rethrows immediately without fallback to gemini-3.1-flash-lite!
      seenModels.length = 0;
      const callerAbort = new AbortController();
      setTimeout(() => callerAbort.abort(), 80);
      await assert.rejects(
        () =>
          adapter.generateStructured(
            'gemini-slow-abort',
            {
              slot: 'deep_reasoning',
              schemaName: 'CallerAbortProbe',
              systemInstruction: 'Return JSON.',
              userPrompt: 'Cancel me.',
              outputSchema: z.object({ ok: z.boolean() }),
            },
            { signal: callerAbort.signal },
          ),
      );
      assert.deepEqual(
        seenModels,
        ['gemini-slow-abort'],
        'caller AbortSignal must rethrow immediately with zero fallback attempts',
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('6. negotiates agy acp model/thought_level via session/set_model & session/set_config_option, passes --include-default-customizations=false with fallback, and stays compatible with minimal mock ACP', async () => {
    const richAgyLogPath = path.join(suiteRoot, 'rich-agy-calls.jsonl');
    const richAgyBin = path.join(fakeBinDir, 'agy-rich');

    await fs.writeFile(
      richAgyBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const logPath = ${JSON.stringify(richAgyLogPath)};
if (args[0] === '--version') {
  console.log('agy 1.5.26');
  process.exit(0);
}
if (args[0] === 'acp' && args[1] === '--help') {
  console.log('Usage: agy acp [--include-default-customizations=false]');
  process.exit(0);
}
if (args[0] !== 'acp') process.exit(2);

if (process.env.MOCK_AGY_REJECT_CUSTOM_FLAG === '1' && args.includes('--include-default-customizations=false')) {
  fs.appendFileSync(logPath, JSON.stringify({ event: 'rejected_flag', args }) + '\\n');
  console.error('error: unknown option --include-default-customizations=false');
  process.exit(2);
}

const sessionState = {
  args,
  selectedModel: 'gemini-4-neon-high',
  thoughtLevel: process.env.MOCK_AGY_INIT_THOUGHT || 'high',
  methodsCalled: [],
};

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx = buf.indexOf('\\n');
  while (idx >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    idx = buf.indexOf('\\n');
    if (!line) continue;
    const msg = JSON.parse(line);
    sessionState.methodsCalled.push(msg.method);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
    } else if (msg.method === 'session/new') {
      const modelsPayload =
        process.env.MOCK_AGY_NO_FLASH === '1'
          ? [
              { modelId: 'gemini-4-neon-high', name: 'Neon High' },
              { modelId: 'gemini-4-neon-low', name: 'Neon Low' },
              { modelId: 'gemini-4-carbon-low', name: 'Carbon Low' },
            ]
          : [
              { modelId: 'gemini-4-neon-high', name: 'Neon High' },
              { modelId: 'gemini-4-neon-low', name: 'Neon Low' },
              { modelId: 'gemini-4-carbon-low', name: 'Carbon Low' },
              { modelId: 'gemini-3.5-flash-low', name: 'Flash Low' },
            ];
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'rich-sess-1',
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: modelsPayload,
            },
            configOptions: [
              { id: 'model', currentValue: 'gemini-4-neon-high', options: modelsPayload.map((m) => ({ value: m.modelId })) },
              {
                id: 'thought_level',
                currentValue: sessionState.thoughtLevel,
                options: [
                  { value: 'low' },
                  { value: 'medium' },
                  { value: 'high' },
                  { value: 'xhigh' },
                ],
              },
            ],
          },
        }) + '\\n',
      );
    } else if (msg.method === 'session/set_model') {
      sessionState.selectedModel = msg.params.modelId;
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    } else if (msg.method === 'session/set_config_option') {
      if (msg.params.configId === 'thought_level') {
        sessionState.thoughtLevel = msg.params.value;
      }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    } else if (msg.method === 'session/prompt') {
      fs.appendFileSync(logPath, JSON.stringify({ event: 'prompt', ...sessionState }) + '\\n');
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            text: JSON.stringify({
              selectedModel: sessionState.selectedModel,
              thoughtLevel: sessionState.thoughtLevel,
              methodsCalled: sessionState.methodsCalled,
              hasNoCustomFlag: args.includes('--include-default-customizations=false'),
            }),
            stopReason: 'end_turn',
          },
        }) + '\\n',
      );
    }
  }
});
`,
      { mode: 0o755 },
    );

    const AgyProbeSchema = z.object({
      selectedModel: z.string(),
      thoughtLevel: z.string(),
      methodsCalled: z.array(z.string()),
      hasNoCustomFlag: z.boolean(),
    });

    // 6a. fast_extract selects flash-low (highest priority), sets thought_level="low", and passes --include-default-customizations=false
    const richAdapter = new AntigravityAcpProviderAdapter({ agyPath: richAgyBin });
    const fastFlash = await richAdapter.generateStructured('default', {
      slot: 'fast_extract',
      schemaName: 'AgyFastFlash',
      systemInstruction: 'sys',
      userPrompt: 'usr',
      outputSchema: AgyProbeSchema,
    });
    assert.equal(fastFlash.selectedModel, 'gemini-3.5-flash-low');
    assert.equal(fastFlash.thoughtLevel, 'low');
    assert.equal(fastFlash.hasNoCustomFlag, true);
    assert.ok(fastFlash.methodsCalled.includes('session/set_model'));
    assert.ok(fastFlash.methodsCalled.includes('session/set_config_option'));

    // 6b. fast_extract without flash/lite falls back to carbon-low
    const noFlashAdapter = new AntigravityAcpProviderAdapter({
      agyPath: richAgyBin,
      env: { ...process.env, MOCK_AGY_NO_FLASH: '1' },
    });
    const fastCarbon = await noFlashAdapter.generateStructured('default', {
      slot: 'fast_extract',
      schemaName: 'AgyFastCarbon',
      systemInstruction: 'sys',
      userPrompt: 'usr',
      outputSchema: AgyProbeSchema,
    });
    assert.equal(fastCarbon.selectedModel, 'gemini-4-carbon-low');
    assert.equal(fastCarbon.thoughtLevel, 'low');

    // 6c. Explicit model prefix match (`gemini-4-neon` -> `gemini-4-neon-low`) + env override (`FIELDNOTES_AGY_FAST_MODEL`)
    const explicitPrefix = await richAdapter.generateStructured('gemini-4-neon', {
      slot: 'fast_extract',
      schemaName: 'AgyExplicitPrefix',
      systemInstruction: 'sys',
      userPrompt: 'usr',
      outputSchema: AgyProbeSchema,
    });
    assert.equal(explicitPrefix.selectedModel, 'gemini-4-neon-low');

    const envOverrideAdapter = new AntigravityAcpProviderAdapter({
      agyPath: richAgyBin,
      env: { ...process.env, FIELDNOTES_AGY_FAST_MODEL: 'gemini-4-carbon-low' },
    });
    const envModelRes = await envOverrideAdapter.generateStructured('default', {
      slot: 'fast_extract',
      schemaName: 'AgyEnvOverride',
      systemInstruction: 'sys',
      userPrompt: 'usr',
      outputSchema: AgyProbeSchema,
    });
    assert.equal(envModelRes.selectedModel, 'gemini-4-carbon-low');

    // 6d. deep_reasoning downgrades xhigh -> medium when no explicit model is pinned
    const deepAdapter = new AntigravityAcpProviderAdapter({
      agyPath: richAgyBin,
      env: { ...process.env, MOCK_AGY_INIT_THOUGHT: 'xhigh' },
    });
    const deepRes = await deepAdapter.generateStructured('default', {
      slot: 'deep_reasoning',
      schemaName: 'AgyDeepThought',
      systemInstruction: 'sys',
      userPrompt: 'usr',
      outputSchema: AgyProbeSchema,
    });
    assert.equal(deepRes.selectedModel, 'gemini-4-neon-high');
    assert.equal(deepRes.thoughtLevel, 'medium');

    // 6e. Older agy rejecting `--include-default-customizations=false` before initialize retries once without that flag
    const fallbackFlagAdapter = new AntigravityAcpProviderAdapter({
      agyPath: richAgyBin,
      env: { ...process.env, MOCK_AGY_REJECT_CUSTOM_FLAG: '1' },
    });
    const fallbackRes = await fallbackFlagAdapter.generateStructured('default', {
      slot: 'fast_extract',
      schemaName: 'AgyFlagFallback',
      systemInstruction: 'sys',
      userPrompt: 'usr',
      outputSchema: AgyProbeSchema,
    });
    assert.equal(fallbackRes.hasNoCustomFlag, false);
    assert.equal(fallbackRes.selectedModel, 'gemini-3.5-flash-low');

    // 6f. Minimal mock agy returning only `{ sessionId }` continues to work without hanging or sending set_model/set_config_option
    const minimalAdapter = new AntigravityAcpProviderAdapter({
      agyPath: path.join(fakeBinDir, 'agy'),
      env: { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ''}` },
    });
    const minimalRes = await minimalAdapter.generateStructured('default', {
      slot: 'fast_extract',
      schemaName: 'AgyMinimalCompat',
      systemInstruction: 'sys',
      userPrompt: 'usr',
      outputSchema: z.object({ harness: z.string(), ok: z.boolean() }),
    });
    assert.equal(minimalRes.harness, 'agy');
    assert.equal(minimalRes.ok, true);
  });

  it('7. passes low/medium model_reasoning_effort to codex exec, honors env/extraExecArgs overrides, and falls back if rejected', async () => {
    const codexProbeBin = path.join(fakeBinDir, 'codex-reasoning-probe');
    const codexLogPath = path.join(suiteRoot, 'codex-reasoning-probe.jsonl');

    await fs.writeFile(
      codexProbeBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(codexLogPath)}, JSON.stringify(args) + '\\n');
if (args[0] !== 'exec') process.exit(2);

const hasEffortArg = args.some((a) => /model_reasoning_effort=/.test(a));
if (process.env.MOCK_CODEX_REJECT_EFFORT === '1' && hasEffortArg) {
  console.error('ERROR: unsupported config override model_reasoning_effort');
  process.exit(1);
}

const outIdx = args.indexOf('-o');
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
const isJsonEvents = args.includes('--json');

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  if (isJsonEvents) {
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ args }) } }));
    process.exit(0);
  }
  const payload = JSON.stringify({ args });
  if (outPath) fs.writeFileSync(outPath, payload, 'utf8');
  console.log(payload);
  process.exit(0);
});
`,
      { mode: 0o755 },
    );

    const ArgsSchema = z.object({ args: z.array(z.string()) });

    // 7a. fast_extract -> model_reasoning_effort="low"; deep_reasoning -> "medium"; runAgentTurn -> "medium"
    const defaultCodex = new CodexCliProviderAdapter({ codexPath: codexProbeBin });
    const fastOut = await defaultCodex.generateStructured('default', {
      slot: 'fast_extract',
      schemaName: 'CodexFast',
      systemInstruction: 'sys',
      userPrompt: 'usr',
      outputSchema: ArgsSchema,
    });
    assert.ok(fastOut.args.includes('-c'));
    assert.ok(fastOut.args.includes('model_reasoning_effort="low"'));

    const deepOut = await defaultCodex.generateStructured('default', {
      slot: 'deep_reasoning',
      schemaName: 'CodexDeep',
      systemInstruction: 'sys',
      userPrompt: 'usr',
      outputSchema: ArgsSchema,
    });
    assert.ok(deepOut.args.includes('model_reasoning_effort="medium"'));

    const agentOut = await defaultCodex.runAgentTurn({
      systemInstruction: 'sys',
      userPrompt: 'usr',
    });
    const agentParsed = JSON.parse(agentOut.replyText) as { args: string[] };
    assert.ok(agentParsed.args.includes('model_reasoning_effort="medium"'));

    // 7b. Env overrides & explicit extraExecArgs non-duplication
    const envCodex = new CodexCliProviderAdapter({
      codexPath: codexProbeBin,
      env: {
        FIELDNOTES_CODEX_FAST_REASONING_EFFORT: 'minimal',
        FIELDNOTES_CODEX_DEEP_REASONING_EFFORT: 'high',
        FIELDNOTES_CODEX_AGENT_REASONING_EFFORT: 'low',
      },
    });
    const envFast = await envCodex.generateStructured('default', {
      slot: 'fast_extract',
      schemaName: 'CodexEnvFast',
      systemInstruction: 'sys',
      userPrompt: 'usr',
      outputSchema: ArgsSchema,
    });
    assert.ok(envFast.args.includes('model_reasoning_effort="minimal"'));

    const extraArgCodex = new CodexCliProviderAdapter({
      codexPath: codexProbeBin,
      extraExecArgs: ['-c', 'model_reasoning_effort="high"'],
    });
    const extraOut = await extraArgCodex.generateStructured('default', {
      slot: 'fast_extract',
      schemaName: 'CodexExtraNoDup',
      systemInstruction: 'sys',
      userPrompt: 'usr',
      outputSchema: ArgsSchema,
    });
    assert.equal(
      extraOut.args.filter((a) => /model_reasoning_effort=/.test(a)).length,
      1,
      'Must not duplicate model_reasoning_effort when already configured in extraExecArgs',
    );
    assert.ok(extraOut.args.includes('model_reasoning_effort="high"'));

    // 7c. Rejected model_reasoning_effort falls back cleanly once without the override
    const rejectAdapter = new CodexCliProviderAdapter({
      codexPath: codexProbeBin,
      env: { MOCK_CODEX_REJECT_EFFORT: '1' },
    });
    const recoveredStruct = await rejectAdapter.generateStructured('default', {
      slot: 'fast_extract',
      schemaName: 'CodexRejectEffortStruct',
      systemInstruction: 'sys',
      userPrompt: 'usr',
      outputSchema: ArgsSchema,
    });
    assert.equal(
      recoveredStruct.args.some((a) => /model_reasoning_effort=/.test(a)),
      false,
    );

    const recoveredAgent = await rejectAdapter.runAgentTurn({
      systemInstruction: 'sys',
      userPrompt: 'usr',
    });
    const recoveredAgentParsed = JSON.parse(recoveredAgent.replyText) as { args: string[] };
    assert.equal(
      recoveredAgentParsed.args.some((a) => /model_reasoning_effort=/.test(a)),
      false,
    );
  });
});
