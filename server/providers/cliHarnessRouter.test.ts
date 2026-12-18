import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import express from 'express';
import { z } from 'zod';
import type {
  CliHarnessStatus,
  ModelOnboardingStatus,
  ParserServiceStatus,
  TestProviderResponse,
} from '../../src/domain/apiTypes';
import { createDatabase } from '../db/client';
import * as dbSchema from '../db/schema';
import { createModelsRouter } from '../routes/models';
import { ModelOnboardingStatusSchema } from '../skills/model-onboarding/schema';
import { ModelNotConfiguredError } from '../skills/types';
import {
  AntigravityAcpProviderAdapter,
  classifyAgyAuthProbeOutput,
  getAntigravityAcpStatus,
  shouldDrainStderrAfterRpcError,
} from './antigravityAcpProvider';
import {
  ALL_CLI_HARNESS_IDS,
  CLI_PROVIDER_KINDS,
  GenericCliHarnessAdapter,
  classifyClaudeAuthStatus,
  classifyCliAuthProbeOutput,
  detectAllCliHarnesses,
  detectCliHarness,
  isCliProviderKind,
  resolveExecutableInPath,
  runDshAcpTurn,
  runSafeCliCommand,
  selectPreferredReadyHarness,
} from './cliHarnessRegistry';
import { CodexCliProviderAdapter, getCodexCliStatus } from './codexCliProvider';
import {
  DEFAULT_GEMINI_TIMEOUT_MS,
  GeminiProviderAdapter,
} from './geminiProvider';
import {
  DEFAULT_LOCAL_DEPLOY_BASE_URL,
  DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
  probeLocalDeployEndpoint,
  readLocalDeployAutoConfig,
} from './localDeployConfig';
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

function resolveCanonicalPathEvenIfDeleted(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tailSegments: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const canonicalBase = fsSync.realpathSync(current);
      return tailSegments.length > 0
        ? path.join(canonicalBase, ...[...tailSegments].reverse())
        : canonicalBase;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return tailSegments.length > 0
          ? path.join(current, ...[...tailSegments].reverse())
          : current;
      }
      tailSegments.push(path.basename(current));
      current = parent;
    }
  }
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

    // Place unreadable canary trap files at raw OAuth/session paths to prove we NEVER read their contents
    for (const rel of [
      path.join('.codex', 'auth.json'),
      path.join('.dsh', '.credentials.yaml'),
      '.claude.json',
      path.join('.pi', 'agent', 'auth.json'),
    ]) {
      const full = path.join(fakeHomeDir, rel);
      await fs.mkdir(path.dirname(full), { recursive: true, mode: 0o700 });
      await fs.writeFile(full, '{"token":"FORBIDDEN_RAW_OAUTH_SECRET"}', { mode: 0o000 });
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

    // 4. Mock `dsh` (DeepSeek Harness: --version, --help, --profile headless [--json] -, --profile acp)
    await fs.writeFile(
      path.join(fakeBinDir, 'dsh'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliAuditLogPath)}, JSON.stringify({
  bin: 'dsh',
  args,
  cwd: process.cwd(),
  hasNodeOptions: Object.prototype.hasOwnProperty.call(process.env, 'NODE_OPTIONS'),
}) + '\\n');
if (args[0] === '--version') {
  console.log('0.2.1-rc.2');
  process.exit(0);
}
if (args[0] === '--help') {
  if (process.env.MOCK_DSH_UNAUTH === '1') {
    console.error('Authentication required: not logged in');
    process.exit(1);
  }
  console.log('Usage: dsh --profile acp | dsh --profile headless [--json] [task...]');
  process.exit(0);
}
const profIdx = args.indexOf('--profile');
const profile = profIdx >= 0 ? args[profIdx + 1] : '';
if (profile === 'acp') {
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
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'dsh-acp-1' } }) + '\\n');
      } else if (msg.method === 'session/prompt') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DSH ACP ' } } },
        }) + '\\n');
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { text: 'DSH ACP reply (default)', stopReason: 'end_turn' },
        }) + '\\n');
      }
    }
  });
  return;
}
if (profile === 'headless') {
  const mIdx = args.indexOf('--model');
  if (mIdx >= 0 && args[mIdx + 1] === 'unsupported-dsh-model') {
    console.error('Error: model not found: unsupported-dsh-model');
    process.exit(1);
  }
  const usedModel = mIdx >= 0 ? args[mIdx + 1] : 'default';
  let stdinText = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { stdinText += c; });
  process.stdin.on('end', () => {
    if (stdinText.includes('Return ONLY a single valid JSON object')) {
      const jsonBody = JSON.stringify({ harness: 'dsh', ok: true, usedModel });
      if (args.includes('--json')) {
        console.log(JSON.stringify({ type: 'assistant', text: jsonBody }));
      } else {
        console.log(jsonBody);
      }
    } else {
      console.log('DeepSeek Harness agent reply (' + usedModel + ')');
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
      console.log('Local Deploy CLI agent reply (' + usedModel + ')');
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
      path.join('.dsh', '.credentials.yaml'),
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
    assert.deepEqual(
      harnesses.map((h) => h.id),
      ['codex', 'agy', 'pi', 'claude', 'dsh'],
      'CLI harnesses must strictly match the 5-item order with zero gemini',
    );
    for (const id of ALL_CLI_HARNESS_IDS) {
      const entry = harnesses.find((h) => h.id === id);
      assert.ok(entry, `missing status for harness ${id}`);
      assert.equal(entry.installed, true, `${id} should be installed`);
      assert.equal(entry.loggedIn, true, `${id} should be logged in`);
      assert.equal(entry.ready, true, `${id} should be ready`);
      assert.equal(entry.binaryPath, path.join(fakeBinDir, id));
      assert.deepEqual(entry.eligibleSlots, ['fast_extract', 'deep_reasoning']);
    }

    // Default preference picks first ready in ALL_CLI_HARNESS_IDS ('codex'), override picks requested harness
    assert.equal(selectPreferredReadyHarness(harnesses)?.id, 'codex');
    assert.equal(selectPreferredReadyHarness(harnesses, 'claude')?.id, 'claude');
    assert.equal(selectPreferredReadyHarness(harnesses, 'dsh_cli')?.id, 'dsh');
    assert.equal(selectPreferredReadyHarness(harnesses, 'pi')?.id, 'pi');
    // Legacy FIELDNOTES_CLI_HARNESS=gemini silently downgrades to first ready harness without crashing
    assert.equal(selectPreferredReadyHarness(harnesses, 'gemini')?.id, 'codex');

    // Verify `claude --help` fallback when `claude auth status` subcommand is unavailable, plus unauthenticated states
    const fallbackHarnesses = await detectAllCliHarnesses({
      env: {
        ...testEnv,
        MOCK_CLAUDE_NO_AUTH_CMD: '1',
        MOCK_AGY_UNAUTH: '1',
        MOCK_CODEX_UNAUTH: '1',
        MOCK_DSH_UNAUTH: '1',
      },
    });
    assert.equal(fallbackHarnesses.find((h) => h.id === 'claude')?.ready, true);
    assert.equal(fallbackHarnesses.find((h) => h.id === 'agy')?.ready, false);
    assert.equal(fallbackHarnesses.find((h) => h.id === 'codex')?.ready, false);
    assert.equal(fallbackHarnesses.find((h) => h.id === 'dsh')?.ready, false);
    assert.equal(
      selectPreferredReadyHarness(fallbackHarnesses, 'agy')?.id,
      'pi',
      'when preferred agy is unauthenticated, falls back to first ready harness',
    );

    // Execute GenericCliHarnessAdapter across claude, dsh, and pi (including unsupported --model retry!)
    const OutSchema = z.object({
      harness: z.string(),
      ok: z.boolean(),
      usedModel: z.string(),
    });

    for (const [id, badModel] of [
      ['claude', 'unsupported-claude-model'],
      ['dsh', 'unsupported-dsh-model'],
      ['pi', 'unsupported-pi-model'],
    ] as const) {
      const adapter = new GenericCliHarnessAdapter(id, {
        env: testEnv,
        ...(id === 'pi' ? { piPath: path.join(fakeBinDir, 'pi') } : {}),
      });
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
        `${id} should automatically retry without --model when model is unsupported`,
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

    // Verify `dsh --profile acp` JSON-RPC stdio turn directly
    const dshAcpDeltas: string[] = [];
    const dshAcpRes = await runDshAcpTurn(
      {
        systemInstruction: 'You are Sidekick.',
        userPrompt: 'Hello over ACP.',
        onTextDelta: (d) => dshAcpDeltas.push(d),
      },
      { env: testEnv },
    );
    assert.equal(dshAcpRes.sessionId, 'dsh-acp-1');
    assert.match(dshAcpRes.replyText, /DSH ACP reply/i);
    assert.ok(dshAcpDeltas.join('').includes('DSH ACP'));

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
        const realActual = resolveCanonicalPathEvenIfDeleted(entry.cwd);
        const realTmp = fsSync.realpathSync(os.tmpdir());
        assert.ok(
          realActual === realTmp || realActual.startsWith(realTmp + path.sep),
          `CLI cwd (${entry.cwd} -> ${realActual}) must be isolated inside os.tmpdir() (${realTmp})`,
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
      assert.deepEqual(
        cliStatusBody.harnesses.map((h) => h.id),
        ['codex', 'agy', 'pi', 'claude', 'dsh'],
      );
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

      // 4e. Explicit DB provider upsert + test + runAgentTurn for dsh_cli (DeepSeek Harness) and local_deterministic via REST routes
      const upsertDshCliRes = await fetch(`${origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-dsh-cli',
          kind: 'dsh_cli',
          label: 'DeepSeek Harness',
          bindSlots: {
            fast_extract: 'default',
            deep_reasoning: 'default',
          },
        }),
      });
      assert.equal(upsertDshCliRes.status, 200);
      const afterDshCli = (await upsertDshCliRes.json()) as ModelOnboardingStatus;
      assert.equal(afterDshCli.activeCliHarnessId, 'dsh');
      assert.equal(afterDshCli.slots.deep_reasoning.providerKind, 'dsh_cli');

      // Verify legacy `gemini_cli` kind is rejected on POST /api/models/providers
      const rejectGeminiRes = await fetch(`${origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'gemini_cli',
          label: 'Removed Gemini CLI',
        }),
      });
      assert.equal(rejectGeminiRes.status, 400);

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

      const testDshCliRes = await fetch(`${origin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-dsh-cli',
          kind: 'dsh_cli',
          slot: 'deep_reasoning',
        }),
      });
      assert.equal(testDshCliRes.status, 200);
      const testDshCliBody = (await testDshCliRes.json()) as { ok: boolean };
      assert.equal(testDshCliBody.ok, true);

      const agentTurnRes = await router.runAgentTurn({
        systemInstruction: 'You are FieldNotes Sidekick.',
        userPrompt: 'Summarize workspace.',
        cwd: suiteRoot,
        tools: [],
        onToolCall: async () => ({}),
      });
      assert.equal(agentTurnRes.handled, true);
      assert.equal(agentTurnRes.providerKind, 'dsh_cli');
      assert.match(agentTurnRes.replyText, /DeepSeek Harness agent reply/i);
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

  it('8. Local Deploy defaults to http://127.0.0.1:8000/v1 & 60s timeout, auto-reads ~/.pi/agent config, connects with empty API Key (zero Authorization header) across /v1/models 200, Kapitsa 18012 404->/health 200, and real inference, and redacts optional keys', async () => {
    assert.equal(DEFAULT_LOCAL_DEPLOY_BASE_URL, 'http://127.0.0.1:8000/v1');
    assert.equal(DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC, 60);

    // 8a. Auto-reads ~/.pi/agent/{settings,models}.json without leaking any apiKey stored there
    const piHome = path.join(suiteRoot, 'pi-config-home');
    const piAgentDir = path.join(piHome, '.pi', 'agent');
    await fs.mkdir(piAgentDir, { recursive: true });
    await fs.writeFile(
      path.join(piAgentDir, 'settings.json'),
      JSON.stringify({
        defaultProvider: 'mtplx',
        defaultModel: 'inkling-2-mini:nvfp4',
      }),
      'utf8',
    );
    await fs.writeFile(
      path.join(piAgentDir, 'models.json'),
      JSON.stringify({
        providers: {
          mtplx: {
            baseUrl: 'http://127.0.0.1:18012/v1',
            apiKey: 'SUPER_SECRET_PI_FILE_KEY_DO_NOT_LEAK',
            models: [{ id: 'inkling-2-mini:nvfp4' }, { id: 'qwen3-coder:30b' }],
          },
        },
      }),
      'utf8',
    );

    const autoCfg = readLocalDeployAutoConfig({ HOME: piHome });
    assert.equal(autoCfg.found, true);
    assert.equal(autoCfg.serviceName, 'Kapitsa');
    assert.equal(autoCfg.baseUrl, 'http://127.0.0.1:18012/v1');
    assert.equal(autoCfg.defaultModel, 'inkling-2-mini:nvfp4');
    assert.deepEqual(autoCfg.configuredModels, ['inkling-2-mini:nvfp4', 'qwen3-coder:30b']);
    assert.equal(JSON.stringify(autoCfg).includes('SUPER_SECRET_PI_FILE_KEY_DO_NOT_LEAK'), false);

    // 8b. Mock fetch simulating BOTH Kapitsa :8000 (/v1/models -> 200) AND Kapitsa :18012 (/v1/models -> 404, /health -> 200)
    const seenProbeAuthHeaders: Array<{ url: string; auth: string | null }> = [];
    const mockLocalFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenProbeAuthHeaders.push({ url, auth: headers.get('authorization') });

      if (url === 'http://127.0.0.1:8000/v1/models') {
        return new Response(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'kapitsa-8000-model' }, { id: 'inkling-2-mini:nvfp4' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:18012/v1/models') {
        return new Response('Not Found', { status: 404 });
      }
      if (url === 'http://127.0.0.1:18012/health') {
        return new Response(JSON.stringify({ status: 'ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return fetch(input, init);
    };

    // Direct probe of default 8000/v1 with EMPTY apiKey -> 200 OK & NO Authorization header sent
    const probe8000 = await probeLocalDeployEndpoint({
      baseUrl: DEFAULT_LOCAL_DEPLOY_BASE_URL,
      apiKey: '',
      fetchFn: mockLocalFetch,
    });
    assert.equal(probe8000.ok, true);
    assert.equal(probe8000.probeKind, 'openai_models');
    assert.deepEqual(probe8000.detectedModels, ['kapitsa-8000-model', 'inkling-2-mini:nvfp4']);

    // Direct probe of Kapitsa 18012/v1 (/models 404 -> /health 200 fallback) with EMPTY apiKey -> online!
    const probe18012 = await probeLocalDeployEndpoint({
      baseUrl: 'http://127.0.0.1:18012/v1',
      apiKey: undefined,
      configuredModels: autoCfg.configuredModels,
      fetchFn: mockLocalFetch,
    });
    assert.equal(probe18012.ok, true);
    assert.equal(probe18012.healthy, true);
    assert.equal(probe18012.probeKind, 'health_endpoint');
    assert.deepEqual(probe18012.detectedModels, ['inkling-2-mini:nvfp4', 'qwen3-coder:30b']);

    // Confirm ZERO Authorization headers were sent for any empty-key probe
    assert.ok(seenProbeAuthHeaders.length >= 3);
    for (const h of seenProbeAuthHeaders) {
      assert.equal(h.auth, null, `Empty API key must NOT send Authorization header to ${h.url}`);
    }

    // 8c. Real HTTP mock OpenAI-compatible server verifying empty API key across save, test, AND generateStructured
    const seenServerAuthHeaders: Array<string | undefined> = [];
    const mockLocalHttp = http.createServer((req, res) => {
      seenServerAuthHeaders.push(req.headers.authorization);
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'kapitsa-local-llm' }] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-local-1',
              object: 'chat.completion',
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: JSON.stringify({ status: 'ok', source: 'local-empty-key' }),
                  },
                  finish_reason: 'stop',
                },
              ],
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise<void>((resolve) => mockLocalHttp.listen(0, '127.0.0.1', resolve));
    const localHttpBaseUrl = `http://127.0.0.1:${(mockLocalHttp.address() as AddressInfo).port}/v1`;

    const dbCtx = await createDatabase({ inMemory: true });
    const router = createModelRouter({
      db: dbCtx.db,
      secretKeyPath: path.join(suiteRoot, 'local-deploy-8', '.secret.key'),
      env: { HOME: piHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      localFetchFn: mockLocalFetch,
    });
    const app = express();
    app.use(express.json());
    app.use('/api', createModelsRouter({ modelRouter: router }));
    const apiServer = http.createServer(app);
    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    const apiOrigin = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}`;

    try {
      // Initial status defaults to http://127.0.0.1:8000/v1 and timeoutSec=60
      const initStatusRes = await fetch(`${apiOrigin}/api/providers/status`);
      assert.equal(initStatusRes.status, 200);
      const initStatus = (await initStatusRes.json()) as ModelOnboardingStatus;
      assert.equal(initStatus.localDeploy?.baseUrl, 'http://127.0.0.1:8000/v1');
      assert.equal(initStatus.localDeploy?.timeoutSec, 60);
      assert.equal(initStatus.localDeploy?.healthy, true);
      assert.equal(initStatus.localDeploy?.hasApiKey, false);

      // Save Local Deploy pointing to live mock HTTP server with EMPTY apiKey ("")
      const saveEmptyKeyRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-local-deploy',
          kind: 'pi_cli',
          label: '本地部署',
          baseUrl: localHttpBaseUrl,
          apiKey: '',
          defaultModel: 'kapitsa-local-llm',
          timeoutSec: 60,
          bindSlots: {
            fast_extract: 'kapitsa-local-llm',
            deep_reasoning: 'kapitsa-local-llm',
          },
        }),
      });
      assert.equal(saveEmptyKeyRes.status, 200);
      const savedStatus = (await saveEmptyKeyRes.json()) as ModelOnboardingStatus;
      assert.equal(savedStatus.localDeploy?.hasApiKey, false);
      assert.equal(savedStatus.localDeploy?.timeoutSec, 60);

      // Test Connection via REST with real fetch (use a second router without mockLocalFetch so it hits mockLocalHttp)
      const liveRouter = createModelRouter({
        db: dbCtx.db,
        secretKeyPath: path.join(suiteRoot, 'local-deploy-8', '.secret.key'),
        env: { HOME: piHome, PATH: '' },
        enableEnvFallback: false,
        enableCliAutoDetect: false,
      });
      const testEmptyRes = await liveRouter.testProviderConnection({
        kind: 'pi_cli',
        baseUrl: localHttpBaseUrl,
        apiKey: '',
        timeoutSec: 60,
      });
      assert.equal(testEmptyRes.ok, true);
      assert.deepEqual(testEmptyRes.detectedModels, ['kapitsa-local-llm']);

      // Real structured inference call with empty API key -> succeeds AND sends ZERO Authorization header
      const inferRes = await liveRouter.generateStructured({
        slot: 'fast_extract',
        schemaName: 'LocalEmptyKeyProbe',
        systemInstruction: 'Return JSON.',
        userPrompt: 'Ping.',
        outputSchema: z.object({ status: z.string(), source: z.string() }),
      });
      assert.equal(inferRes.data.status, 'ok');
      assert.equal(inferRes.data.source, 'local-empty-key');
      assert.ok(seenServerAuthHeaders.length >= 2);
      for (const auth of seenServerAuthHeaders) {
        assert.equal(
          auth,
          undefined,
          `Empty API key must NEVER send an Authorization header (received: ${String(auth)})`,
        );
      }

      // Optional API Key: save -> redacted in status (never plaintext) -> clear with apiKey: null
      const secretKey = 'sk-local-optional-99887766';
      const saveWithKeyRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-local-deploy',
          kind: 'pi_cli',
          label: '本地部署',
          baseUrl: localHttpBaseUrl,
          apiKey: secretKey,
          defaultModel: 'kapitsa-local-llm',
        }),
      });
      assert.equal(saveWithKeyRes.status, 200);
      const rawKeyStatusText = await saveWithKeyRes.text();
      assert.equal(
        rawKeyStatusText.includes(secretKey),
        false,
        'Plaintext optional API key must NEVER be echoed in API responses',
      );
      const withKeyStatus = JSON.parse(rawKeyStatusText) as ModelOnboardingStatus;
      assert.equal(withKeyStatus.localDeploy?.hasApiKey, true);
      assert.ok(withKeyStatus.localDeploy?.maskedApiKey);

      const clearKeyRes = await fetch(`${apiOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-local-deploy',
          kind: 'pi_cli',
          label: '本地部署',
          baseUrl: localHttpBaseUrl,
          apiKey: null,
        }),
      });
      assert.equal(clearKeyRes.status, 200);
      const clearedStatus = (await clearKeyRes.json()) as ModelOnboardingStatus;
      assert.equal(clearedStatus.localDeploy?.hasApiKey, false);
      assert.equal(clearedStatus.localDeploy?.maskedApiKey, null);
    } finally {
      apiServer.closeAllConnections?.();
      mockLocalHttp.closeAllConnections?.();
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
      await new Promise<void>((resolve) => mockLocalHttp.close(() => resolve()));
      await dbCtx.close();
    }
  });

  it('9. Test Connection strictly classifies timeout (not auth_failed), network_unreachable, auth_failed (401/403 with zero key echo), invalid_url, endpoint_not_found, and server_error', async () => {
    // 9a. Timeout -> errorKind === 'timeout' (strictly NOT 'auth_failed')
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const onAbort = () => {
          const abortErr = new Error('The operation was aborted due to timeout');
          abortErr.name = 'AbortError';
          reject(abortErr);
        };
        if (init?.signal?.aborted) {
          onAbort();
          return;
        }
        init?.signal?.addEventListener('abort', onAbort, { once: true });
      });

    const timeoutProbe = await probeLocalDeployEndpoint({
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKey: '',
      timeoutMs: 120,
      fetchFn: hangingFetch,
    });
    assert.equal(timeoutProbe.ok, false);
    assert.equal(timeoutProbe.errorKind, 'timeout');
    assert.notEqual(timeoutProbe.errorKind, 'auth_failed');
    assert.match(timeoutProbe.statusText, /timeout/i);

    // 9b. Network unreachable (ECONNREFUSED against guaranteed closed local port)
    const closedServer = http.createServer();
    await new Promise<void>((resolve) => closedServer.listen(0, '127.0.0.1', resolve));
    const closedPort = (closedServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closedServer.close(() => resolve()));

    const unreachableProbe = await probeLocalDeployEndpoint({
      baseUrl: `http://127.0.0.1:${closedPort}/v1`,
      apiKey: '',
      timeoutMs: 2_000,
    });
    assert.equal(unreachableProbe.ok, false);
    assert.equal(unreachableProbe.errorKind, 'network_unreachable');
    assert.match(unreachableProbe.statusText, /network unreachable|ECONNREFUSED/i);

    // 9c. Auth failed (HTTP 401 and 403) with ZERO secret leakage
    const leakedCandidateKey = 'sk-wrong-secret-key-424242';
    for (const statusCode of [401, 403] as const) {
      const authProbe = await probeLocalDeployEndpoint({
        baseUrl: 'http://127.0.0.1:8000/v1',
        apiKey: leakedCandidateKey,
        fetchFn: async () =>
          new Response(`Unauthorized for Bearer ${leakedCandidateKey}`, { status: statusCode }),
      });
      assert.equal(authProbe.ok, false);
      assert.equal(authProbe.errorKind, 'auth_failed');
      assert.equal(authProbe.httpStatus, statusCode);
      assert.equal(
        authProbe.statusText.includes(leakedCandidateKey),
        false,
        'Auth error message must NEVER echo the entered API key',
      );
    }

    // 9d. Invalid URL
    const invalidUrlProbe = await probeLocalDeployEndpoint({
      baseUrl: 'not-a-valid-url',
      apiKey: '',
    });
    assert.equal(invalidUrlProbe.ok, false);
    assert.equal(invalidUrlProbe.errorKind, 'invalid_url');

    // 9e. Endpoint not found (both /models and /health -> 404)
    const notFoundProbe = await probeLocalDeployEndpoint({
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKey: '',
      fetchFn: async () => new Response('Not Found', { status: 404 }),
    });
    assert.equal(notFoundProbe.ok, false);
    assert.equal(notFoundProbe.errorKind, 'endpoint_not_found');

    // 9f. Server error (HTTP 500)
    const serverErrProbe = await probeLocalDeployEndpoint({
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKey: '',
      fetchFn: async () => new Response('Internal Server Error', { status: 500 }),
    });
    assert.equal(serverErrProbe.ok, false);
    assert.equal(serverErrProbe.errorKind, 'server_error');
    assert.equal(serverErrProbe.httpStatus, 500);
  });

  it('10. persists custom Local Deploy timeout (120s) to server disk across simulated server restart and silently downgrades legacy gemini_cli DB rows', async () => {
    const persistDir = path.join(suiteRoot, 'restart-persist-pgdata');
    const persistSecretPath = path.join(suiteRoot, 'restart-persist-keys', '.secret.key');
    const isolatedHome = path.join(suiteRoot, 'restart-empty-home');
    await fs.mkdir(isolatedHome, { recursive: true });

    const mockOnline8000: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'http://127.0.0.1:8000/v1/models') {
        return new Response(
          JSON.stringify({ data: [{ id: 'kapitsa-persisted-model' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'http://127.0.0.1:8000/v1/chat/completions') {
        return new Response(
          JSON.stringify({
            id: 'chatcmpl-restart-test',
            object: 'chat.completion',
            model: 'kapitsa-persisted-model',
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: 'OK' },
                finish_reason: 'stop',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    };

    // --- Boot #1: Save custom timeoutSec=120 to disk + insert a legacy removed `gemini_cli` row ---
    const db1 = await createDatabase({ dataDir: persistDir, inMemory: false });
    const router1 = createModelRouter({
      db: db1.db,
      secretKeyPath: persistSecretPath,
      env: { HOME: isolatedHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      localFetchFn: mockOnline8000,
    });
    const app1 = express();
    app1.use(express.json());
    app1.use('/api', createModelsRouter({ modelRouter: router1 }));
    const srv1 = http.createServer(app1);
    await new Promise<void>((resolve) => srv1.listen(0, '127.0.0.1', resolve));
    const origin1 = `http://127.0.0.1:${(srv1.address() as AddressInfo).port}`;

    try {
      // Save custom timeout = 120s via REST API
      const saveRes = await fetch(`${origin1}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'prov-local-restart-test',
          kind: 'pi_cli',
          label: '本地部署',
          baseUrl: 'http://127.0.0.1:8000/v1',
          apiKey: '',
          defaultModel: 'kapitsa-persisted-model',
          timeoutSec: 120,
          bindSlots: {
            fast_extract: 'kapitsa-persisted-model',
            deep_reasoning: 'kapitsa-persisted-model',
          },
        }),
      });
      assert.equal(saveRes.status, 200);
      const saved1 = (await saveRes.json()) as ModelOnboardingStatus;
      assert.equal(saved1.localDeploy?.timeoutSec, 120);

      // Inject a legacy `gemini_cli` DB row directly to simulate an older saved database
      const now = new Date();
      await db1.db.insert(dbSchema.providerProfiles).values({
        id: 'prov-legacy-gemini-cli',
        kind: 'gemini_cli' as unknown as typeof dbSchema.providerProfiles.$inferInsert.kind,
        label: 'Legacy Gemini CLI',
        enabled: true,
        extraConfigJson: {},
        createdAt: now,
        updatedAt: now,
      });
    } finally {
      srv1.closeAllConnections?.();
      await new Promise<void>((resolve) => srv1.close(() => resolve()));
      await db1.close();
    }

    // --- Boot #2 (Simulated Server Restart): brand-new DB + ModelRouter against SAME disk pgDataDir ---
    const db2 = await createDatabase({ dataDir: persistDir, inMemory: false });
    const router2 = createModelRouter({
      db: db2.db,
      secretKeyPath: persistSecretPath,
      env: { HOME: isolatedHome, PATH: '' },
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      localFetchFn: mockOnline8000,
    });
    const app2 = express();
    app2.use(express.json());
    app2.use('/api', createModelsRouter({ modelRouter: router2 }));
    const srv2 = http.createServer(app2);
    await new Promise<void>((resolve) => srv2.listen(0, '127.0.0.1', resolve));
    const origin2 = `http://127.0.0.1:${(srv2.address() as AddressInfo).port}`;

    try {
      const statusAfterRestartRes = await fetch(`${origin2}/api/providers/status`);
      assert.equal(statusAfterRestartRes.status, 200);
      const statusAfterRestart = (await statusAfterRestartRes.json()) as ModelOnboardingStatus;

      // Custom timeout (120s) MUST survive server restart from disk!
      assert.equal(
        statusAfterRestart.localDeploy?.timeoutSec,
        120,
        'Saved timeoutSec=120 must persist on server disk and reload after restart',
      );
      const reloadedLocalProvider = statusAfterRestart.providers.find(
        (p) => p.id === 'prov-local-restart-test',
      );
      assert.ok(reloadedLocalProvider);
      assert.equal(reloadedLocalProvider.timeoutSec, 120);
      assert.equal(reloadedLocalProvider.extraConfig.timeoutSec, 120);

      // Legacy `gemini_cli` DB row MUST be silently hidden without crashing
      assert.equal(
        statusAfterRestart.providers.some((p) => (p.kind as string) === 'gemini_cli'),
        false,
        'Legacy persisted gemini_cli profile must be silently hidden on read',
      );
      assert.equal(
        statusAfterRestart.cliHarnesses?.some((h) => (h.id as string) === 'gemini'),
        false,
        'cliHarnesses must never contain gemini',
      );

      // POST /api/models/test referencing saved providerId WITHOUT explicit timeoutSec must inherit 120s!
      const testAfterRestartRes = await fetch(`${origin2}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: 'prov-local-restart-test',
          kind: 'pi_cli',
        }),
      });
      assert.equal(testAfterRestartRes.status, 200);
      const testAfterRestart = (await testAfterRestartRes.json()) as TestProviderResponse;
      assert.equal(testAfterRestart.ok, true);
      assert.equal(
        testAfterRestart.timeoutSec,
        120,
        'Test Connection after restart must honor the disk-persisted 120s timeout',
      );
    } finally {
      srv2.closeAllConnections?.();
      await new Promise<void>((resolve) => srv2.close(() => resolve()));
      await db2.close();
    }
  });

  it('10. canonicalizes deleted isolated CLI cwd under symlinked TMPDIR (macOS /var/folders -> /private/var/folders parity)', async () => {
    const realBackingTmp = path.join(suiteRoot, 'real-backing-tmp');
    const symlinkTmp = path.join(suiteRoot, 'symlink-var-folders');
    const pwdProbeBin = path.join(fakeBinDir, 'pwd-probe');
    await fs.mkdir(realBackingTmp, { recursive: true, mode: 0o700 });
    fsSync.symlinkSync(realBackingTmp, symlinkTmp, 'dir');
    await fs.writeFile(
      pwdProbeBin,
      '#!/usr/bin/env node\nconsole.log(process.cwd());\n',
      { mode: 0o755 },
    );

    const prevTmpdir = process.env.TMPDIR;
    const prevTmp = process.env.TMP;
    const prevTemp = process.env.TEMP;
    try {
      process.env.TMPDIR = symlinkTmp;
      process.env.TMP = symlinkTmp;
      process.env.TEMP = symlinkTmp;

      const activeTmp = os.tmpdir();
      assert.equal(activeTmp, symlinkTmp);
      const realTmp = fsSync.realpathSync(activeTmp);
      assert.equal(realTmp, fsSync.realpathSync(realBackingTmp));

      const probeRes = await runSafeCliCommand({
        executablePath: pwdProbeBin,
        args: [],
        timeoutMs: 5_000,
      });
      assert.equal(probeRes.ok, true);
      const reportedCwd = probeRes.stdout.trim();
      assert.ok(reportedCwd.length > 0);
      assert.equal(fsSync.existsSync(reportedCwd), false);

      const realActual = resolveCanonicalPathEvenIfDeleted(reportedCwd);
      assert.ok(
        realActual === realTmp || realActual.startsWith(realTmp + path.sep),
        `Canonical deleted cwd (${reportedCwd} -> ${realActual}) must reside within ${realTmp}`,
      );
    } finally {
      if (prevTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmpdir;
      if (prevTmp === undefined) delete process.env.TMP;
      else process.env.TMP = prevTmp;
      if (prevTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = prevTemp;
    }
  });

  it('11. F09: enforces positive auth signal across classifyCliAuthProbeOutput, classifyClaudeAuthStatus, probeClaudeCli, and getCodexCliStatus', async () => {
    // 11a. Pure classifier edge cases
    assert.deepEqual(classifyCliAuthProbeOutput('', '', true), {
      loggedIn: false,
      isUsageOrHelp: false,
      explicitlyLoggedOut: false,
    });
    assert.deepEqual(classifyCliAuthProbeOutput('   \n\t  ', '  ', true), {
      loggedIn: false,
      isUsageOrHelp: false,
      explicitlyLoggedOut: false,
    });
    assert.equal(
      classifyCliAuthProbeOutput('Logged in using ChatGPT', '', false).loggedIn,
      false,
    );
    assert.equal(
      classifyCliAuthProbeOutput('{"loggedIn":true}', '', false).loggedIn,
      false,
    );

    // Usage / Help / CLI argument errors must NEVER produce loggedIn: true
    for (const helpOutput of [
      'Usage: codex [OPTIONS] [COMMAND]',
      'Usage: claude [options] [prompt]\n\nOptions:\n  -h, --help  Show help',
      'Commands:\n  login  Sign in\nOptions:\n  --help',
      'error: unknown command "auth"',
      'error: unrecognized arguments: status',
      'error: invalid option --status',
      'error: unknown option --json',
    ]) {
      const cls = classifyCliAuthProbeOutput(helpOutput, '', true);
      assert.equal(cls.loggedIn, false, `Expected loggedIn=false for: ${helpOutput}`);
      assert.equal(cls.isUsageOrHelp, true, `Expected isUsageOrHelp=true for: ${helpOutput}`);
    }

    // Generic exit-0 noise must yield loggedIn: false
    for (const noise of [
      'claude 2.1.0',
      'codex status ok',
      'Ready to assist.',
      '{"status":"ok"}',
      '{"loggedIn":"true"}',
    ]) {
      assert.equal(
        classifyCliAuthProbeOutput(noise, '', true).loggedIn,
        false,
        `Generic noise must yield loggedIn=false: ${noise}`,
      );
    }

    // Negative JSON & negative text
    for (const neg of [
      '{"loggedIn":false}',
      '{"authenticated":false}',
      '{"signedIn":false}',
      '{"signed_in":false}',
      'Status: "loggedIn": false',
      'Status: "authenticated": false',
      'Not logged in',
      'You are logged out',
      'Unauthenticated session',
      'Not authenticated',
      'Please log in first',
      'Login required to continue',
      'Session expired; run login',
      'No active session found',
    ]) {
      const cls = classifyCliAuthProbeOutput(neg, '', true);
      assert.equal(cls.loggedIn, false, `Negative case must yield loggedIn=false: ${neg}`);
      assert.equal(cls.explicitlyLoggedOut, true, `Expected explicitlyLoggedOut=true: ${neg}`);
    }

    // Valid positive JSON & positive allowlist banners
    for (const pos of [
      '{"loggedIn":true,"authMethod":"claude.ai","analyticsDisabled":false}',
      '{"authenticated":true}',
      '{"signedIn":true}',
      '{"signed_in":true}',
      'Logged in using ChatGPT',
      'Authenticated as researcher@example.com',
      'Authenticated\nSession active',
      'Signed in via OAuth',
      'Active session: researcher',
      'Auth: ok',
      'Authentication: valid',
      'Account: team-research',
      'Email: researcher@example.com',
    ]) {
      assert.equal(
        classifyCliAuthProbeOutput(pos, '', true).loggedIn,
        true,
        `Valid positive signal must yield loggedIn=true: ${pos}`,
      );
    }

    // 11b. classifyClaudeAuthStatus handles both loggedIn & authenticated booleans
    assert.deepEqual(classifyClaudeAuthStatus('{"loggedIn":true,"authMethod":"claude.ai"}'), {
      parsedJson: true,
      loggedIn: true,
      authMode: 'claude.ai',
    });
    assert.deepEqual(classifyClaudeAuthStatus('{"authenticated":true}'), {
      parsedJson: true,
      loggedIn: true,
      authMode: 'claude_oauth',
    });
    assert.deepEqual(classifyClaudeAuthStatus('{"authenticated":false}'), {
      parsedJson: true,
      loggedIn: false,
      authMode: 'none',
    });
    assert.deepEqual(classifyClaudeAuthStatus('{"loggedIn":false}'), {
      parsedJson: true,
      loggedIn: false,
      authMode: 'none',
    });

    // 11c. Subprocess integration across Claude & Codex covering all F09 cases
    const f09Root = path.join(suiteRoot, 'f09-probes');
    const f09BinDir = path.join(f09Root, 'bin');
    const f09HomeWithClaudeCfg = path.join(f09Root, 'home-with-claude-cfg');
    const f09EmptyHome = path.join(f09Root, 'empty-home');
    await fs.mkdir(f09BinDir, { recursive: true });
    await fs.mkdir(f09HomeWithClaudeCfg, { recursive: true });
    await fs.mkdir(f09EmptyHome, { recursive: true });
    await fs.writeFile(
      path.join(f09HomeWithClaudeCfg, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'researcher@example.com' } }),
      'utf8',
    );

    const f09Claude = path.join(f09BinDir, 'claude');
    const f09Codex = path.join(f09BinDir, 'codex');

    await fs.writeFile(
      f09Claude,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const mode = process.env.F09_CASE || '';
if (args[0] === '--version') {
  console.log('2.2.0 (Claude Code)');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  if (mode === 'usage_exit_0') { console.log('Usage: claude [options]\\n\\nOptions:\\n  -h, --help'); process.exit(0); }
  if (mode === 'empty_exit_0') { process.stdout.write('   \\n'); process.exit(0); }
  if (mode === 'json_logged_in_false') { console.log(JSON.stringify({ loggedIn: false })); process.exit(0); }
  if (mode === 'json_authenticated_false') { console.log(JSON.stringify({ authenticated: false })); process.exit(0); }
  if (mode === 'noise_exit_0') { console.log('Claude Code CLI initialized'); process.exit(0); }
  if (mode === 'unknown_cmd_exit_1') { console.error('error: unknown command "auth"'); process.exit(1); }
  if (mode === 'valid_json_logged_in') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0); }
  if (mode === 'valid_json_authenticated') { console.log(JSON.stringify({ authenticated: true })); process.exit(0); }
  if (mode === 'valid_banner') { console.log('Authenticated as researcher@example.com'); process.exit(0); }
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    await fs.writeFile(
      f09Codex,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const mode = process.env.F09_CASE || '';
if (args[0] === 'login' && args[1] === 'status') {
  if (mode === 'usage_exit_0') { console.log('Usage: codex [OPTIONS]'); process.exit(0); }
  if (mode === 'empty_exit_0') { process.stdout.write('  \\n'); process.exit(0); }
  if (mode === 'json_logged_in_false') { console.log(JSON.stringify({ loggedIn: false })); process.exit(0); }
  if (mode === 'json_authenticated_false') { console.log(JSON.stringify({ authenticated: false })); process.exit(0); }
  if (mode === 'noise_exit_0') { console.log('codex 0.5.0 status check'); process.exit(0); }
  if (mode === 'valid_json_logged_in') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
  if (mode === 'valid_banner') { console.log('Logged in using ChatGPT'); process.exit(0); }
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    for (const negCase of [
      'usage_exit_0',
      'empty_exit_0',
      'json_logged_in_false',
      'json_authenticated_false',
      'noise_exit_0',
    ]) {
      const claudeStatus = await detectCliHarness('claude', {
        claudePath: f09Claude,
        env: { HOME: f09HomeWithClaudeCfg, F09_CASE: negCase },
      });
      assert.equal(claudeStatus.installed, true);
      assert.equal(claudeStatus.loggedIn, false, `Claude ${negCase} must yield loggedIn=false`);
      assert.equal(claudeStatus.ready, false, `Claude ${negCase} must yield ready=false`);

      const codexDirect = await getCodexCliStatus({
        codexPath: f09Codex,
        scratchDir: path.join(f09Root, 'scratch'),
        env: { ...process.env, HOME: f09EmptyHome, F09_CASE: negCase },
      });
      assert.equal(codexDirect.installed, true);
      assert.equal(codexDirect.loggedIn, false, `Codex ${negCase} must yield loggedIn=false`);

      const codexHarness = await detectCliHarness('codex', {
        codexPath: f09Codex,
        scratchDir: path.join(f09Root, 'scratch'),
        env: { ...process.env, HOME: f09EmptyHome, F09_CASE: negCase },
      });
      assert.equal(codexHarness.loggedIn, false);
      assert.equal(codexHarness.ready, false);
    }

    // Older Claude CLI exiting non-zero with `unknown command "auth"`:
    // checks real ~/.claude credentials / ANTHROPIC_API_KEY
    const olderWithCfg = await detectCliHarness('claude', {
      claudePath: f09Claude,
      env: { HOME: f09HomeWithClaudeCfg, F09_CASE: 'unknown_cmd_exit_1' },
    });
    assert.equal(olderWithCfg.loggedIn, true);
    assert.equal(olderWithCfg.ready, true);

    const olderWithoutCfg = await detectCliHarness('claude', {
      claudePath: f09Claude,
      env: { HOME: f09EmptyHome, F09_CASE: 'unknown_cmd_exit_1' },
    });
    assert.equal(olderWithoutCfg.loggedIn, false);
    assert.equal(olderWithoutCfg.ready, false);

    // Valid positive Claude & Codex cases
    for (const posCase of ['valid_json_logged_in', 'valid_json_authenticated', 'valid_banner']) {
      const claudePos = await detectCliHarness('claude', {
        claudePath: f09Claude,
        env: { HOME: f09EmptyHome, F09_CASE: posCase },
      });
      assert.equal(claudePos.loggedIn, true, `Claude ${posCase} must yield loggedIn=true`);
      assert.equal(claudePos.ready, true, `Claude ${posCase} must yield ready=true`);
    }

    for (const posCase of ['valid_json_logged_in', 'valid_banner']) {
      const codexPos = await getCodexCliStatus({
        codexPath: f09Codex,
        scratchDir: path.join(f09Root, 'scratch'),
        env: { ...process.env, HOME: f09EmptyHome, F09_CASE: posCase },
      });
      assert.equal(codexPos.loggedIn, true, `Codex ${posCase} must yield loggedIn=true`);

      const codexHarnessPos = await detectCliHarness('codex', {
        codexPath: f09Codex,
        scratchDir: path.join(f09Root, 'scratch'),
        env: { ...process.env, HOME: f09EmptyHome, F09_CASE: posCase },
      });
      assert.equal(codexHarnessPos.loggedIn, true);
      assert.equal(codexHarnessPos.ready, true);
    }
  });

  it('12. R2-08: separates agy ACP discovery from positive login evidence, enforces strict auth classification, and prevents false auto-routing', async () => {
    // 12a. Pure classifier edge cases for classifyAgyAuthProbeOutput
    assert.deepEqual(classifyAgyAuthProbeOutput('', '', true), {
      loggedIn: false,
      isUsageOrHelp: false,
      explicitlyLoggedOut: false,
    });
    assert.equal(classifyAgyAuthProbeOutput('--help', '', true).loggedIn, false);
    assert.equal(classifyAgyAuthProbeOutput('agy 2.2.0 ready', '', true).loggedIn, false);
    assert.equal(classifyAgyAuthProbeOutput('{}', '', true).loggedIn, false);
    assert.equal(classifyAgyAuthProbeOutput('{"loggedIn":true}', '', false).loggedIn, false);
    assert.equal(
      classifyAgyAuthProbeOutput('{"loggedIn":true}', 'Usage: agy acp', true).loggedIn,
      false,
    );
    assert.deepEqual(
      classifyAgyAuthProbeOutput('\u001b[32m{"loggedIn":false}\u001b[0m', '', true),
      {
        loggedIn: false,
        isUsageOrHelp: false,
        explicitlyLoggedOut: true,
      },
    );
    assert.deepEqual(
      classifyAgyAuthProbeOutput('{"authenticated":false}', '', true),
      {
        loggedIn: false,
        isUsageOrHelp: false,
        explicitlyLoggedOut: true,
      },
    );
    assert.deepEqual(
      classifyAgyAuthProbeOutput('{"signedIn":false}', '', true),
      {
        loggedIn: false,
        isUsageOrHelp: false,
        explicitlyLoggedOut: true,
      },
    );
    assert.deepEqual(
      classifyAgyAuthProbeOutput('{"signed_in":false}', '', true),
      {
        loggedIn: false,
        isUsageOrHelp: false,
        explicitlyLoggedOut: true,
      },
    );
    assert.deepEqual(
      classifyAgyAuthProbeOutput('Usage: agy acp [--login]', '', true),
      {
        loggedIn: false,
        isUsageOrHelp: true,
        explicitlyLoggedOut: false,
      },
    );
    assert.equal(
      classifyAgyAuthProbeOutput('Options:\n  -h, --help', '', true).isUsageOrHelp,
      true,
    );
    assert.equal(
      classifyAgyAuthProbeOutput('Commands:\n  acp  Run ACP', '', true).isUsageOrHelp,
      true,
    );
    assert.equal(
      classifyAgyAuthProbeOutput('error: unknown command "acp"', '', true).isUsageOrHelp,
      true,
    );
    assert.equal(
      classifyAgyAuthProbeOutput('error: unrecognized option', '', true).isUsageOrHelp,
      true,
    );
    assert.equal(
      classifyAgyAuthProbeOutput('error: invalid option --bad', '', true).isUsageOrHelp,
      true,
    );
    assert.equal(
      classifyAgyAuthProbeOutput('Status: "loggedIn": false', '', true).explicitlyLoggedOut,
      true,
    );
    assert.equal(
      classifyAgyAuthProbeOutput('Status: "authenticated": false', '', true).explicitlyLoggedOut,
      true,
    );
    assert.equal(
      classifyAgyAuthProbeOutput('Not logged in', '', true).explicitlyLoggedOut,
      true,
    );
    assert.equal(
      classifyAgyAuthProbeOutput('Authenticated as researcher@example.com', '', true).loggedIn,
      true,
    );
    assert.deepEqual(
      classifyAgyAuthProbeOutput(
        '\u001b[32m{"loggedIn":true,"authMethod":"acp_oauth"}\u001b[0m',
        '',
        true,
      ),
      {
        loggedIn: true,
        authModeHint: 'acp_oauth',
        isUsageOrHelp: false,
        explicitlyLoggedOut: false,
      },
    );
    for (const positiveLine of [
      'Logged in via Google',
      'Authenticated\nSession active',
      'Signed in as researcher',
      'Active session: agy-user',
      'Auth: ok',
      'Account: research-org',
      'Email: researcher@example.com',
    ]) {
      assert.equal(
        classifyAgyAuthProbeOutput(positiveLine, '', true).loggedIn,
        true,
        `Expected positive auth signal for: ${positiveLine}`,
      );
    }

    // 12b. selectPreferredReadyHarness requires installed && loggedIn && ready
    const syntheticUnauthAgy: CliHarnessStatus = {
      id: 'agy',
      providerKind: 'antigravity_acp',
      displayName: 'Antigravity',
      binaryName: 'agy',
      binaryPath: '/tmp/fake-agy',
      installed: true,
      loggedIn: false,
      ready: true,
      authMode: 'none',
      statusText: 'stale ready flag',
      loginHint: 'agy acp --login',
      eligibleSlots: ['fast_extract', 'deep_reasoning'],
    };
    assert.equal(selectPreferredReadyHarness([syntheticUnauthAgy], 'agy'), null);

    // 12c. Deterministic stub-binary agy tests across all 4 negative exit-0 outputs + positive auth
    const r208Root = path.join(suiteRoot, 'r208-agy-probe');
    const r208BinDir = path.join(r208Root, 'bin');
    const r208Home = path.join(r208Root, 'home');
    const r208Scratch = path.join(r208Root, 'scratch');
    await fs.mkdir(r208BinDir, { recursive: true });
    await fs.mkdir(r208Home, { recursive: true });

    const r208AgyBin = path.join(r208BinDir, 'agy');
    await fs.writeFile(
      r208AgyBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const mode = process.env.R208_AGY_MODE || '';

if (args[0] === '--version') {
  console.log('agy 2.4.0-r208');
  process.exit(0);
}

if (args[0] === 'acp' && args[1] === '--help') {
  if (mode === 'help_flag_exit_0') { console.log('--help'); process.exit(0); }
  if (mode === 'usage_exit_0') { console.log('Usage: agy acp [--login]'); process.exit(0); }
  if (mode === 'empty_exit_0') { process.exit(0); }
  if (mode === 'json_logged_in_false_exit_0') { console.log('{"loggedIn":false}'); process.exit(0); }
  console.log('Usage: agy acp [--login]');
  process.exit(0);
}

if (args[0] === 'auth' && args[1] === 'status') {
  if (mode === 'help_flag_exit_0') { console.log('--help'); process.exit(0); }
  if (mode === 'usage_exit_0') { console.log('Usage: agy auth status'); process.exit(0); }
  if (mode === 'empty_exit_0') { process.exit(0); }
  if (mode === 'json_logged_in_false_exit_0' || mode === 'auth_status_false_with_acp_ok') {
    console.log('{"loggedIn":false}');
    process.exit(0);
  }
  if (mode === 'auth_status_json_true') {
    console.log('{"loggedIn":true}');
    process.exit(0);
  }
  if (mode === 'auth_status_banner') {
    console.log('Authenticated as researcher@example.com');
    process.exit(0);
  }
  if (mode === 'acp_handshake_ready' || mode === 'acp_init_unauth') {
    console.error('error: unknown command "auth"');
    process.exit(2);
  }
  process.exit(0);
}

if (args[0] === 'acp') {
  if (
    mode === 'help_flag_exit_0' ||
    mode === 'usage_exit_0' ||
    mode === 'empty_exit_0' ||
    mode === 'json_logged_in_false_exit_0'
  ) {
    if (mode === 'help_flag_exit_0') console.log('--help');
    if (mode === 'usage_exit_0') console.log('Usage: agy acp');
    if (mode === 'json_logged_in_false_exit_0') console.log('{"loggedIn":false}');
    process.exit(0);
  }
  if (
    mode === 'auth_status_false_with_acp_ok' ||
    mode === 'acp_handshake_ready' ||
    mode === 'acp_init_unauth'
  ) {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      let nl = buf.indexOf('\\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf('\\n');
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          const result =
            mode === 'acp_init_unauth'
              ? { protocolVersion: 1, authenticated: false, requiresAuth: true }
              : { protocolVersion: 1 };
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
        } else if (msg.method === 'session/new') {
          process.stdout.write(
            JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'r208-sess-1' } }) + '\\n',
          );
        }
      }
    });
    return;
  }
  process.exit(0);
}

process.exit(0);
`,
      { mode: 0o755 },
    );

    const nodeDir = path.dirname(process.execPath);
    const missingBin = (name: string) => path.join(r208Root, 'missing-bins', name);

    // Hermetic local-deploy probe: a real Kapitsa service may be running on
    // 127.0.0.1:8000 on the host; force the probe offline so the CLI
    // auto-routing assertions below do not depend on host services.
    const offlineLocalFetch: typeof fetch = async () => {
      throw new Error('local deploy probe disabled for hermetic test');
    };

    for (const negMode of [
      'help_flag_exit_0',
      'usage_exit_0',
      'empty_exit_0',
      'json_logged_in_false_exit_0',
      'auth_status_false_with_acp_ok',
      'acp_init_unauth',
    ] as const) {
      const testEnv: NodeJS.ProcessEnv = {
        PATH: `${r208BinDir}${path.delimiter}${nodeDir}`,
        HOME: r208Home,
        R208_AGY_MODE: negMode,
      };

      const agyStatus = await getAntigravityAcpStatus({
        agyPath: r208AgyBin,
        scratchDir: r208Scratch,
        statusTimeoutMs: 1_500,
        env: testEnv,
      });
      assert.equal(agyStatus.installed, true, `${negMode}: installed`);
      assert.equal(agyStatus.acpSupported, true, `${negMode}: acpSupported`);
      assert.equal(agyStatus.loggedIn, false, `${negMode}: loggedIn=false`);
      assert.equal(agyStatus.authMode, 'none', `${negMode}: authMode=none`);

      const harness = await detectCliHarness('agy', {
        agyPath: r208AgyBin,
        scratchDir: r208Scratch,
        probeTimeoutMs: 1_500,
        env: testEnv,
      });
      assert.equal(harness.installed, true, `${negMode}: harness installed`);
      assert.equal(harness.loggedIn, false, `${negMode}: harness loggedIn=false`);
      assert.equal(harness.ready, false, `${negMode}: harness ready=false`);
      assert.equal(harness.authMode, 'none', `${negMode}: harness authMode=none`);

      const dbCtx = await createDatabase({ inMemory: true });
      try {
        const router = createModelRouter({
          db: dbCtx.db,
          secretKeyPath: path.join(r208Root, `key-${negMode}`, '.secret.key'),
          agyPath: r208AgyBin,
          codexPath: missingBin('codex'),
          piPath: missingBin('pi'),
          claudePath: missingBin('claude'),
          dshPath: missingBin('dsh'),
          scratchDir: r208Scratch,
          enableEnvFallback: false,
          enableCliAutoDetect: true,
          localFetchFn: offlineLocalFetch,
          env: testEnv,
        });

        const onboarding = await router.getOnboardingStatus({ refresh: true });
        assert.equal(onboarding.configured, false, `${negMode}: onboarding.configured=false`);
        assert.equal(onboarding.activeCliHarnessId ?? null, null, `${negMode}: no active CLI`);
        assert.notEqual(onboarding.slots.fast_extract.providerId, 'cli:agy');
        assert.notEqual(onboarding.slots.deep_reasoning.providerId, 'cli:agy');
        assert.equal(onboarding.slots.fast_extract.configured, false);
        assert.equal(onboarding.slots.deep_reasoning.configured, false);

        const fastHealth = await router.getFastHealthConfiguredSummary();
        assert.equal(fastHealth.modelConfigured, false, `${negMode}: modelConfigured=false`);
        assert.equal(fastHealth.fastConfigured, false);
        assert.equal(fastHealth.deepConfigured, false);
      } finally {
        await dbCtx.close();
      }
    }

    for (const posMode of [
      'auth_status_json_true',
      'auth_status_banner',
      'acp_handshake_ready',
    ] as const) {
      const testEnv: NodeJS.ProcessEnv = {
        PATH: `${r208BinDir}${path.delimiter}${nodeDir}`,
        HOME: r208Home,
        R208_AGY_MODE: posMode,
      };

      const agyStatus = await getAntigravityAcpStatus({
        agyPath: r208AgyBin,
        scratchDir: r208Scratch,
        statusTimeoutMs: 1_500,
        env: testEnv,
      });
      assert.equal(agyStatus.installed, true, `${posMode}: installed`);
      assert.equal(agyStatus.acpSupported, true, `${posMode}: acpSupported`);
      assert.equal(agyStatus.loggedIn, true, `${posMode}: loggedIn=true`);
      assert.notEqual(agyStatus.authMode, 'none', `${posMode}: authMode !== none`);

      const harness = await detectCliHarness('agy', {
        agyPath: r208AgyBin,
        scratchDir: r208Scratch,
        probeTimeoutMs: 1_500,
        env: testEnv,
      });
      assert.equal(harness.installed, true, `${posMode}: harness installed`);
      assert.equal(harness.loggedIn, true, `${posMode}: harness loggedIn=true`);
      assert.equal(harness.ready, true, `${posMode}: harness ready=true`);

      const dbCtx = await createDatabase({ inMemory: true });
      try {
        const router = createModelRouter({
          db: dbCtx.db,
          secretKeyPath: path.join(r208Root, `key-${posMode}`, '.secret.key'),
          agyPath: r208AgyBin,
          codexPath: missingBin('codex'),
          piPath: missingBin('pi'),
          claudePath: missingBin('claude'),
          dshPath: missingBin('dsh'),
          scratchDir: r208Scratch,
          enableEnvFallback: false,
          enableCliAutoDetect: true,
          localFetchFn: offlineLocalFetch,
          env: testEnv,
        });

        const onboarding = await router.getOnboardingStatus({ refresh: true });
        assert.equal(onboarding.configured, true, `${posMode}: onboarding.configured=true`);
        assert.equal(onboarding.activeCliHarnessId, 'agy');
        assert.equal(onboarding.slots.fast_extract.providerId, 'cli:agy');
        assert.equal(onboarding.slots.deep_reasoning.providerId, 'cli:agy');

        const fastHealth = await router.getFastHealthConfiguredSummary();
        assert.equal(fastHealth.modelConfigured, true, `${posMode}: modelConfigured=true`);
      } finally {
        await dbCtx.close();
      }
    }
  });

  it('13. R3-07: agy login parsing rejects negative/empty-account exit-0 text and requires explicit affirmative evidence', async () => {
    // 13a. Pure classifier: negative and empty-account semantics win over positive-looking substrings
    const r307NegativeTexts = [
      'Not signed in',
      'Logged in: no',
      'Account: none',
      'Signed in: no',
      'Not currently logged in',
    ] as const;
    for (const negText of r307NegativeTexts) {
      const cls = classifyAgyAuthProbeOutput(negText, '', true);
      assert.equal(cls.loggedIn, false, `${negText}: loggedIn=false`);
      assert.equal(cls.explicitlyLoggedOut, true, `${negText}: explicitlyLoggedOut=true`);
    }
    // Audit control: explicit "Authenticated: false" stays offline
    assert.equal(classifyAgyAuthProbeOutput('Authenticated: false', '', true).loggedIn, false);
    assert.equal(
      classifyAgyAuthProbeOutput('Authenticated: false', '', true).explicitlyLoggedOut,
      true,
    );
    // Additional negated-value and empty-account variants
    for (const negText of [
      'Account: null',
      'Account: n/a',
      'Account: -',
      'logged in = no',
      'Signed in: none',
      'not currently signed in',
      'Signed out',
    ]) {
      assert.equal(classifyAgyAuthProbeOutput(negText, '', true).loggedIn, false, `${negText}: loggedIn=false`);
    }
    // Unknown exit-0 noise without affirmative credentials must NOT default to logged in
    assert.equal(classifyAgyAuthProbeOutput('Everything looks fine', '', true).loggedIn, false);
    // Explicit affirmative evidence (JSON + text) still classifies as logged in
    for (const posText of [
      '{"loggedIn":true}',
      '{"authenticated":true}',
      'Signed in as researcher@example.com',
      'Email: researcher@example.com',
      'Account: research-org',
      'Logged in via Google',
    ]) {
      assert.equal(
        classifyAgyAuthProbeOutput(posText, '', true).loggedIn,
        true,
        `Expected positive auth signal for: ${posText}`,
      );
    }

    // 13b. Stub-binary reproduction: "agy acp --help" prints usage, "agy auth status"
    // returns each negative text with exit 0; empty DB must never auto-select cli:agy.
    const r307Root = path.join(suiteRoot, 'r307-agy-probe');
    const r307BinDir = path.join(r307Root, 'bin');
    const r307Home = path.join(r307Root, 'home');
    const r307Scratch = path.join(r307Root, 'scratch');
    await fs.mkdir(r307BinDir, { recursive: true });
    await fs.mkdir(r307Home, { recursive: true });

    const r307AgyBin = path.join(r307BinDir, 'agy');
    await fs.writeFile(
      r307AgyBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
const mode = process.env.R307_AGY_MODE || '';

if (args[0] === '--version') {
  console.log('agy 2.5.0-r307');
  process.exit(0);
}

if (args[0] === 'acp' && args[1] === '--help') {
  console.log('Usage: agy acp');
  process.exit(0);
}

if (args[0] === 'auth' && args[1] === 'status') {
  if (mode === 'not_signed_in') { console.log('Not signed in'); process.exit(0); }
  if (mode === 'logged_in_colon_no') { console.log('Logged in: no'); process.exit(0); }
  if (mode === 'account_none') { console.log('Account: none'); process.exit(0); }
  if (mode === 'signed_in_colon_no') { console.log('Signed in: no'); process.exit(0); }
  if (mode === 'not_currently_logged_in') { console.log('Not currently logged in'); process.exit(0); }
  if (mode === 'authenticated_false_control') { console.log('Authenticated: false'); process.exit(0); }
  if (mode === 'auth_status_json_true') { console.log('{"loggedIn":true}'); process.exit(0); }
  if (mode === 'auth_status_signed_in_as') { console.log('Signed in as researcher@example.com'); process.exit(0); }
  process.exit(0);
}

if (args[0] === 'acp') {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
      } else if (msg.method === 'session/new') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'r307-sess-1' } }) + '\\n');
      }
    }
  });
  return;
}

process.exit(0);
`,
      { mode: 0o755 },
    );

    const nodeDir = path.dirname(process.execPath);
    const missingBin = (name: string) => path.join(r307Root, 'missing-bins', name);

    // Hermetic local-deploy probe: a real Kapitsa service may be running on
    // 127.0.0.1:8000 on the host; force the probe offline so the CLI
    // auto-routing assertions below do not depend on host services.
    const offlineLocalFetch: typeof fetch = async () => {
      throw new Error('local deploy probe disabled for hermetic test');
    };

    for (const negMode of [
      'not_signed_in',
      'logged_in_colon_no',
      'account_none',
      'signed_in_colon_no',
      'not_currently_logged_in',
      'authenticated_false_control',
    ] as const) {
      const testEnv: NodeJS.ProcessEnv = {
        PATH: `${r307BinDir}${path.delimiter}${nodeDir}`,
        HOME: r307Home,
        R307_AGY_MODE: negMode,
      };

      const agyStatus = await getAntigravityAcpStatus({
        agyPath: r307AgyBin,
        scratchDir: r307Scratch,
        statusTimeoutMs: 1_500,
        env: testEnv,
      });
      assert.equal(agyStatus.installed, true, `${negMode}: installed`);
      assert.equal(agyStatus.acpSupported, true, `${negMode}: acpSupported`);
      assert.equal(agyStatus.loggedIn, false, `${negMode}: loggedIn=false`);
      assert.equal(agyStatus.authMode, 'none', `${negMode}: authMode=none`);

      const harness = await detectCliHarness('agy', {
        agyPath: r307AgyBin,
        scratchDir: r307Scratch,
        probeTimeoutMs: 1_500,
        env: testEnv,
      });
      assert.equal(harness.installed, true, `${negMode}: harness installed`);
      assert.equal(harness.loggedIn, false, `${negMode}: harness loggedIn=false`);
      assert.equal(harness.ready, false, `${negMode}: harness ready=false`);
      assert.equal(harness.authMode, 'none', `${negMode}: harness authMode=none`);

      const dbCtx = await createDatabase({ inMemory: true });
      try {
        const router = createModelRouter({
          db: dbCtx.db,
          secretKeyPath: path.join(r307Root, `key-${negMode}`, '.secret.key'),
          agyPath: r307AgyBin,
          codexPath: missingBin('codex'),
          piPath: missingBin('pi'),
          claudePath: missingBin('claude'),
          dshPath: missingBin('dsh'),
          scratchDir: r307Scratch,
          enableEnvFallback: false,
          enableCliAutoDetect: true,
          localFetchFn: offlineLocalFetch,
          env: testEnv,
        });

        const onboarding = await router.getOnboardingStatus({ refresh: true });
        assert.equal(onboarding.configured, false, `${negMode}: onboarding.configured=false`);
        assert.equal(onboarding.activeCliHarnessId ?? null, null, `${negMode}: no active CLI`);
        assert.notEqual(onboarding.slots.fast_extract.providerId, 'cli:agy');
        assert.notEqual(onboarding.slots.deep_reasoning.providerId, 'cli:agy');
        assert.equal(onboarding.slots.fast_extract.configured, false);
        assert.equal(onboarding.slots.deep_reasoning.configured, false);

        const fastHealth = await router.getFastHealthConfiguredSummary();
        assert.equal(fastHealth.modelConfigured, false, `${negMode}: modelConfigured=false`);
        assert.equal(fastHealth.fastConfigured, false);
        assert.equal(fastHealth.deepConfigured, false);
      } finally {
        await dbCtx.close();
      }
    }

    // 13c. Explicit affirmative evidence still auto-routes cli:agy (regression guard)
    for (const posMode of ['auth_status_json_true', 'auth_status_signed_in_as'] as const) {
      const testEnv: NodeJS.ProcessEnv = {
        PATH: `${r307BinDir}${path.delimiter}${nodeDir}`,
        HOME: r307Home,
        R307_AGY_MODE: posMode,
      };

      const agyStatus = await getAntigravityAcpStatus({
        agyPath: r307AgyBin,
        scratchDir: r307Scratch,
        statusTimeoutMs: 1_500,
        env: testEnv,
      });
      assert.equal(agyStatus.installed, true, `${posMode}: installed`);
      assert.equal(agyStatus.acpSupported, true, `${posMode}: acpSupported`);
      assert.equal(agyStatus.loggedIn, true, `${posMode}: loggedIn=true`);
      assert.notEqual(agyStatus.authMode, 'none', `${posMode}: authMode !== none`);

      const harness = await detectCliHarness('agy', {
        agyPath: r307AgyBin,
        scratchDir: r307Scratch,
        probeTimeoutMs: 1_500,
        env: testEnv,
      });
      assert.equal(harness.installed, true, `${posMode}: harness installed`);
      assert.equal(harness.loggedIn, true, `${posMode}: harness loggedIn=true`);
      assert.equal(harness.ready, true, `${posMode}: harness ready=true`);

      const dbCtx = await createDatabase({ inMemory: true });
      try {
        const router = createModelRouter({
          db: dbCtx.db,
          secretKeyPath: path.join(r307Root, `key-${posMode}`, '.secret.key'),
          agyPath: r307AgyBin,
          codexPath: missingBin('codex'),
          piPath: missingBin('pi'),
          claudePath: missingBin('claude'),
          dshPath: missingBin('dsh'),
          scratchDir: r307Scratch,
          enableEnvFallback: false,
          enableCliAutoDetect: true,
          localFetchFn: offlineLocalFetch,
          env: testEnv,
        });

        const onboarding = await router.getOnboardingStatus({ refresh: true });
        assert.equal(onboarding.configured, true, `${posMode}: onboarding.configured=true`);
        assert.equal(onboarding.activeCliHarnessId, 'agy');
        assert.equal(onboarding.slots.fast_extract.providerId, 'cli:agy');
        assert.equal(onboarding.slots.deep_reasoning.providerId, 'cli:agy');

        const fastHealth = await router.getFastHealthConfiguredSummary();
        assert.equal(fastHealth.modelConfigured, true, `${posMode}: modelConfigured=true`);
      } finally {
        await dbCtx.close();
      }
    }
  });

  it('14. R3-07 R1: strict negation-first / strict-affirmative agy login parsing rejects 8 extended negative and empty-account texts', async () => {
    const r1NegativeTexts = [
      'No longer logged in',
      'Not currently authenticated as user',
      'Active session: false',
      'Logged in: 0',
      'Signed in: 0',
      'Logged in: null',
      'Account: ""',
      'Account: (none)',
    ] as const;
    const r1ExtraNegativeTexts = [
      "Account: ''",
      'Account:',
      'Email: ""',
      'Authenticated: 0',
      'Authenticated: unknown',
      'Active session: (none)',
      'Active session: null',
      'Signed in: unauthenticated',
      'logged in = 0',
      'Session: false',
      'Not yet signed in',
    ];

    // 14a. Pure classifier
    for (const negText of [...r1NegativeTexts, ...r1ExtraNegativeTexts]) {
      const cls = classifyAgyAuthProbeOutput(negText, '', true);
      assert.equal(cls.loggedIn, false, `${negText}: loggedIn=false`);
      assert.equal(cls.explicitlyLoggedOut, true, `${negText}: explicitlyLoggedOut=true`);
    }
    // A negative line wins over affirmative-looking lines in the same output
    assert.equal(
      classifyAgyAuthProbeOutput('Authenticated\nSession active\nAccount: (none)', '', true).loggedIn,
      false,
    );
    // Unrecognised exit-0 text never defaults to logged in
    for (const noise of ['Everything looks fine', 'agy 2.5.0 ready', 'Account status: pending']) {
      assert.equal(classifyAgyAuthProbeOutput(noise, '', true).loggedIn, false, `${noise}: not logged in`);
    }
    // Existing affirmative evidence stays accepted
    for (const posText of [
      '{"loggedIn":true}',
      '{"authenticated":true}',
      'Authenticated\nSession active',
      'Active session: agy-user',
      'Signed in as researcher',
      'Signed in as researcher@example.com',
      'Logged in via Google',
      'Authenticated as researcher@example.com',
      'Auth: ok',
      'Account: research-org',
      'Email: researcher@example.com',
      'Logged in: yes',
      'Signed in: true',
      'Authenticated: true',
      'Active session: true',
    ]) {
      assert.equal(
        classifyAgyAuthProbeOutput(posText, '', true).loggedIn,
        true,
        `Expected positive auth signal for: ${posText}`,
      );
    }

    // 14b. Stub binary end-to-end: "agy acp --help" prints usage, "agy auth status"
    // prints R1_AGY_TEXT verbatim with exit 0.
    const r1Root = path.join(suiteRoot, 'r307-r1-agy-probe');
    const r1BinDir = path.join(r1Root, 'bin');
    const r1Home = path.join(r1Root, 'home');
    const r1Scratch = path.join(r1Root, 'scratch');
    await fs.mkdir(r1BinDir, { recursive: true });
    await fs.mkdir(r1Home, { recursive: true });

    const r1AgyBin = path.join(r1BinDir, 'agy');
    await fs.writeFile(
      r1AgyBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 2.5.1-r307r1'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') { console.log('Usage: agy acp'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  console.log(process.env.R1_AGY_TEXT || '');
  process.exit(0);
}
if (args[0] === 'acp') {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
      } else if (msg.method === 'session/new') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'r1-sess-1' } }) + '\\n');
      }
    }
  });
  return;
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const nodeDir = path.dirname(process.execPath);
    const missingBin = (name: string) => path.join(r1Root, 'missing-bins', name);
    const offlineLocalFetch: typeof fetch = async () => {
      throw new Error('local deploy probe disabled for hermetic test');
    };

    for (const [idx, negText] of r1NegativeTexts.entries()) {
      const testEnv: NodeJS.ProcessEnv = {
        PATH: `${r1BinDir}${path.delimiter}${nodeDir}`,
        HOME: r1Home,
        R1_AGY_TEXT: negText,
      };

      const agyStatus = await getAntigravityAcpStatus({
        agyPath: r1AgyBin,
        scratchDir: r1Scratch,
        statusTimeoutMs: 1_500,
        env: testEnv,
      });
      assert.equal(agyStatus.installed, true, `${negText}: installed`);
      assert.equal(agyStatus.acpSupported, true, `${negText}: acpSupported`);
      assert.equal(agyStatus.loggedIn, false, `${negText}: loggedIn=false`);
      assert.equal(agyStatus.authMode, 'none', `${negText}: authMode=none`);

      const harness = await detectCliHarness('agy', {
        agyPath: r1AgyBin,
        scratchDir: r1Scratch,
        probeTimeoutMs: 1_500,
        env: testEnv,
      });
      assert.equal(harness.installed, true, `${negText}: harness installed`);
      assert.equal(harness.loggedIn, false, `${negText}: harness loggedIn=false`);
      assert.equal(harness.ready, false, `${negText}: harness ready=false`);

      const dbCtx = await createDatabase({ inMemory: true });
      try {
        const router = createModelRouter({
          db: dbCtx.db,
          secretKeyPath: path.join(r1Root, `key-${idx}`, '.secret.key'),
          agyPath: r1AgyBin,
          codexPath: missingBin('codex'),
          piPath: missingBin('pi'),
          claudePath: missingBin('claude'),
          dshPath: missingBin('dsh'),
          scratchDir: r1Scratch,
          enableEnvFallback: false,
          enableCliAutoDetect: true,
          localFetchFn: offlineLocalFetch,
          env: testEnv,
        });

        const onboarding = await router.getOnboardingStatus({ refresh: true });
        assert.equal(onboarding.configured, false, `${negText}: onboarding.configured=false`);
        assert.equal(onboarding.activeCliHarnessId ?? null, null, `${negText}: no active CLI`);
        assert.notEqual(onboarding.slots.fast_extract.providerId, 'cli:agy');
        assert.notEqual(onboarding.slots.deep_reasoning.providerId, 'cli:agy');

        const fastHealth = await router.getFastHealthConfiguredSummary();
        assert.equal(fastHealth.modelConfigured, false, `${negText}: modelConfigured=false`);
        assert.equal(fastHealth.fastConfigured, false);
        assert.equal(fastHealth.deepConfigured, false);
      } finally {
        await dbCtx.close();
      }
    }

    // 14c. Affirmative regression guard through the stub: still auto-routes cli:agy
    for (const [idx, posText] of [
      'Authenticated\nSession active',
      'Active session: agy-user',
      'Signed in as researcher',
      '{"loggedIn":true}',
    ].entries()) {
      const testEnv: NodeJS.ProcessEnv = {
        PATH: `${r1BinDir}${path.delimiter}${nodeDir}`,
        HOME: r1Home,
        R1_AGY_TEXT: posText,
      };
      const harness = await detectCliHarness('agy', {
        agyPath: r1AgyBin,
        scratchDir: r1Scratch,
        probeTimeoutMs: 1_500,
        env: testEnv,
      });
      assert.equal(harness.loggedIn, true, `${posText}: harness loggedIn=true`);
      assert.equal(harness.ready, true, `${posText}: harness ready=true`);

      const dbCtx = await createDatabase({ inMemory: true });
      try {
        const router = createModelRouter({
          db: dbCtx.db,
          secretKeyPath: path.join(r1Root, `key-pos-${idx}`, '.secret.key'),
          agyPath: r1AgyBin,
          codexPath: missingBin('codex'),
          piPath: missingBin('pi'),
          claudePath: missingBin('claude'),
          dshPath: missingBin('dsh'),
          scratchDir: r1Scratch,
          enableEnvFallback: false,
          enableCliAutoDetect: true,
          localFetchFn: offlineLocalFetch,
          env: testEnv,
        });
        const onboarding = await router.getOnboardingStatus({ refresh: true });
        assert.equal(onboarding.configured, true, `${posText}: onboarding.configured=true`);
        assert.equal(onboarding.activeCliHarnessId, 'agy');
        assert.equal(onboarding.slots.fast_extract.providerId, 'cli:agy');
        const fastHealth = await router.getFastHealthConfiguredSummary();
        assert.equal(fastHealth.modelConfigured, true, `${posText}: modelConfigured=true`);
      } finally {
        await dbCtx.close();
      }
    }
  });

  it('15. hq#17: agy ACP session probe uses a decoupled 12s budget, passes --include-default-customizations=false with fallback, and reports timeouts fail-closed', async () => {
    const root = path.join(suiteRoot, 'hq17-agy-probe');
    const binDir = path.join(root, 'bin');
    const home = path.join(root, 'home');
    const scratch = path.join(root, 'scratch');
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(home, { recursive: true });

    const agyBin = path.join(binDir, 'agy');
    await fs.writeFile(
      agyBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 1.6.0-hq17'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') {
  console.log('Usage: agy acp [--login]');
  if (process.env.HQ17_HELP_FLAG === '1') console.log('  --include-default-customizations <bool>  Load default plugins');
  process.exit(0);
}
if (args[0] === 'auth') {
  console.error('Error: unexpected argument "auth"');
  process.exit(2);
}
if (args[0] === 'acp') {
  if (process.env.HQ17_ARGS_LOG) fs.appendFileSync(process.env.HQ17_ARGS_LOG, 'ARGS:' + args.slice(1).join(' ') + '\\n');
  if (process.env.HQ17_REJECT_FLAG === '1' && args.some((a) => a.startsWith('--include-default-customizations'))) {
    console.error('error: unexpected argument "--include-default-customizations=false"');
    process.exit(2);
  }
  const sessionDelay = Number(process.env.HQ17_SESSION_DELAY_MS || '0');
  const hang = process.env.HQ17_HANG_SESSION === '1';
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
      } else if (msg.method === 'session/new') {
        if (hang) continue;
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'hq17-sess-1' } }) + '\\n');
        }, sessionDelay);
      }
    }
  });
  return;
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const nodeDir = path.dirname(process.execPath);
    const missingBin = (name: string) => path.join(root, 'missing-bins', name);
    const offlineLocalFetch: typeof fetch = async () => {
      throw new Error('local deploy probe disabled for hermetic test');
    };
    const mkEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => ({
      PATH: `${binDir}${path.delimiter}${nodeDir}`,
      HOME: home,
      ...extra,
    });
    const readArgsLog = async (file: string): Promise<string[]> =>
      (await fs.readFile(file, 'utf8').catch(() => ''))
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

    // Scenario 1: no `auth` subcommand + session/new slower than the legacy 2s cap
    {
      const env = mkEnv({ HQ17_SESSION_DELAY_MS: '2300' });
      const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
      assert.equal(status.loggedIn, true, 'slow session/new within default budget => loggedIn');
      assert.notEqual(status.authMode, 'none');

      const harness = await detectCliHarness('agy', { agyPath: agyBin, scratchDir: scratch, env });
      assert.equal(harness.loggedIn, true);
      assert.equal(harness.ready, true);

      const dbCtx = await createDatabase({ inMemory: true });
      try {
        const router = createModelRouter({
          db: dbCtx.db,
          secretKeyPath: path.join(root, 'key-1', '.secret.key'),
          agyPath: agyBin,
          codexPath: missingBin('codex'),
          piPath: missingBin('pi'),
          claudePath: missingBin('claude'),
          dshPath: missingBin('dsh'),
          scratchDir: scratch,
          enableEnvFallback: false,
          enableCliAutoDetect: true,
          localFetchFn: offlineLocalFetch,
          env,
        });
        const onboarding = await router.getOnboardingStatus({ refresh: true });
        assert.equal(onboarding.configured, true);
        assert.equal(onboarding.activeCliHarnessId, 'agy');
      } finally {
        await dbCtx.close();
      }
    }

    // Scenario 2a: help advertises the flag => probe passes =false
    {
      const argsLog = path.join(root, 'args-2a.log');
      const env = mkEnv({ HQ17_HELP_FLAG: '1', HQ17_ARGS_LOG: argsLog });
      const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
      assert.equal(status.loggedIn, true);
      const lines = await readArgsLog(argsLog);
      assert.deepEqual(lines, ['ARGS:--include-default-customizations=false']);
    }

    // Scenario 2b: agy rejects the flag before initialize => retry once without it
    {
      const argsLog = path.join(root, 'args-2b.log');
      const env = mkEnv({
        HQ17_HELP_FLAG: '1',
        HQ17_REJECT_FLAG: '1',
        HQ17_ARGS_LOG: argsLog,
      });
      const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
      assert.equal(status.loggedIn, true, 'fallback without flag succeeds');
      const lines = await readArgsLog(argsLog);
      assert.deepEqual(lines, ['ARGS:--include-default-customizations=false', 'ARGS:']);
    }

    // Scenario 2c: help does not advertise the flag => never appended
    {
      const argsLog = path.join(root, 'args-2c.log');
      const env = mkEnv({ HQ17_ARGS_LOG: argsLog });
      const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
      assert.equal(status.loggedIn, true);
      assert.deepEqual(await readArgsLog(argsLog), ['ARGS:']);
    }

    // Scenario 2d: caller-supplied customization flag is respected (not duplicated)
    {
      const argsLog = path.join(root, 'args-2d.log');
      const env = mkEnv({ HQ17_HELP_FLAG: '1', HQ17_ARGS_LOG: argsLog });
      const status = await getAntigravityAcpStatus({
        agyPath: agyBin,
        scratchDir: scratch,
        env,
        extraAcpArgs: ['--include-default-customizations=true'],
      });
      assert.equal(status.loggedIn, true);
      assert.deepEqual(await readArgsLog(argsLog), ['ARGS:--include-default-customizations=true']);
    }

    // Scenario 3: explicit short statusTimeoutMs + hanging session/new => fail-closed timeout
    {
      const env = mkEnv({ HQ17_HANG_SESSION: '1' });
      const status = await getAntigravityAcpStatus({
        agyPath: agyBin,
        scratchDir: scratch,
        statusTimeoutMs: 400,
        env,
      });
      assert.equal(status.installed, true);
      assert.equal(status.loggedIn, false);
      assert.equal(status.authMode, 'none');
      assert.match(status.statusText, /timed out after 400ms/);

      const harness = await detectCliHarness('agy', {
        agyPath: agyBin,
        scratchDir: scratch,
        probeTimeoutMs: 400,
        env,
      });
      assert.equal(harness.loggedIn, false);
      assert.equal(harness.ready, false);
    }

    // Scenario 3b: a non-timeout failure keeps the original statusText (no timeout wording)
    {
      const env = mkEnv({});
      const status = await getAntigravityAcpStatus({
        agyPath: path.join(root, 'missing-bins', 'agy-not-here'),
        scratchDir: scratch,
        env,
      });
      assert.equal(status.loggedIn, false);
      assert.doesNotMatch(status.statusText, /timed out/);
    }
  });

  it('16. hq#17 R1: strict probe budget, structured error fallback, local-only timeout flag, exact option match, and bounded process-group cleanup', async () => {
    const root = path.join(suiteRoot, 'hq17r1-agy-probe');
    const binDir = path.join(root, 'bin');
    const home = path.join(root, 'home');
    const scratch = path.join(root, 'scratch');
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(home, { recursive: true });

    const agyBin = path.join(binDir, 'agy');
    await fs.writeFile(
      agyBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const mode = process.env.HQ17R_MODE || '';
if (args[0] === '--version') { console.log('agy 1.6.0-hq17r1'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') {
  console.log('Usage: agy acp [--login]');
  if (process.env.HQ17R_HELP_LINE) console.log(process.env.HQ17R_HELP_LINE);
  process.exit(0);
}
if (args[0] === 'auth') { console.error('Error: unexpected argument "auth"'); process.exit(2); }
if (args[0] === 'acp') {
  if (process.env.HQ17R_ARGS_LOG) fs.appendFileSync(process.env.HQ17R_ARGS_LOG, 'ARGS:' + args.slice(1).join(' ') + '\\n');
  const hasFlag = args.some((a) => a.startsWith('--include-default-customizations'));
  if (mode === 'descendant' && hasFlag) {
    const c = spawn('/bin/sleep', ['3'], { stdio: ['ignore', 'inherit', 'inherit'] });
    fs.writeFileSync(process.env.HQ17R_PID_FILE, String(c.pid));
    setTimeout(() => process.exit(2), 20);
    return;
  }
  const sessionDelay = Number(process.env.HQ17R_SESSION_DELAY_MS || '0');
  let buf = '';
  const send = (obj, cb) => process.stdout.write(JSON.stringify(obj) + '\\n', cb);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        if (mode === 'rpc_32602' && hasFlag) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unsupported option --include-default-customizations=false' } }, () => process.exit(2));
          continue;
        }
        if (mode === 'auth_32001') {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'not authenticated: upstream exited unexpectedly' } });
          continue;
        }
        if (mode === 'text_timed_out') {
          console.error('request timed out after 20ms');
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'upstream request timed out after 20ms' } });
          continue;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'hq17r1-sess' } }), sessionDelay);
      }
    }
  });
  return;
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const nodeDir = path.dirname(process.execPath);
    const mkEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => ({
      PATH: `${binDir}${path.delimiter}${nodeDir}`,
      HOME: home,
      ...extra,
    });
    const readArgsLog = async (file: string): Promise<string[]> =>
      (await fs.readFile(file, 'utf8').catch(() => ''))
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    const FLAG_HELP = '  --include-default-customizations <bool>  Load default plugins';
    const FLAG = 'ARGS:--include-default-customizations=false';

    // (1) explicit tiny positive budget is honoured as-is (no 100ms floor) and reported verbatim.
    // POSIX uses a pure /bin/sh stub (no Node cold start, so --version / acp --help / auth
    // finish in a few ms even on slow CI): session/new answers after 70ms, which is below the
    // legacy 100ms floor yet above the 35ms budget. Windows keeps the Node stub.
    {
      let tinyAgy = agyBin;
      let env = mkEnv({ HQ17R_SESSION_DELAY_MS: '55' });
      let tinyBudgetMs = 20;
      if (process.platform !== 'win32') {
        const shBinDir = path.join(root, 'bin-sh');
        await fs.mkdir(shBinDir, { recursive: true });
        tinyAgy = path.join(shBinDir, 'agy');
        await fs.writeFile(
          tinyAgy,
          `#!/bin/sh
case "$1" in
  --version) echo "agy 1.6.0-hq17r-sh"; exit 0 ;;
  auth) echo 'Error: unexpected argument "auth"' >&2; exit 2 ;;
  acp)
    if [ "$2" = "--help" ]; then echo "Usage: agy acp [--login]"; exit 0; fi
    while IFS= read -r line; do
      id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9][0-9]*\\).*/\\1/p')
      case "$line" in
        *'"method":"initialize"'*)
          printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1}}\\n' "$id" ;;
        *'"method":"session/new"'*)
          ( sleep 0.07; printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"hq17r-sh"}}\\n' "$id" ) & ;;
      esac
    done
    exit 0 ;;
esac
exit 0
`,
          { mode: 0o755 },
        );
        env = { PATH: `${shBinDir}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: home };
        tinyBudgetMs = 35;
      }
      const status = await getAntigravityAcpStatus({
        agyPath: tinyAgy,
        scratchDir: scratch,
        statusTimeoutMs: tinyBudgetMs,
        env,
      });
      assert.equal(status.loggedIn, false);
      assert.equal(status.authMode, 'none');
      assert.match(status.statusText, new RegExp(`timed out after ${tinyBudgetMs}ms`));
    }

    // (2) invalid budgets fail closed deterministically, without any handshake
    for (const bad of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const argsLog = path.join(root, `args-bad-${String(bad)}.log`);
      const env = mkEnv({ HQ17R_ARGS_LOG: argsLog });
      const status = await getAntigravityAcpStatus({
        agyPath: agyBin,
        scratchDir: scratch,
        statusTimeoutMs: bad,
        env,
      });
      assert.equal(status.loggedIn, false, `${String(bad)}: loggedIn=false`);
      assert.equal(status.authMode, 'none', `${String(bad)}: authMode=none`);
      assert.doesNotMatch(status.statusText, /NaNms|-3ms|Infinity/);
      assert.deepEqual(await readArgsLog(argsLog), [], `${String(bad)}: no handshake`);
      const harness = await detectCliHarness('agy', {
        agyPath: agyBin,
        scratchDir: scratch,
        probeTimeoutMs: bad,
        env,
      });
      assert.equal(harness.ready, false, `${String(bad)}: harness ready=false`);
    }

    // (3) JSON-RPC -32602 option rejection then exit 2 => one fallback without the flag
    {
      const argsLog = path.join(root, 'args-32602.log');
      const env = mkEnv({
        HQ17R_MODE: 'rpc_32602',
        HQ17R_HELP_LINE: FLAG_HELP,
        HQ17R_ARGS_LOG: argsLog,
      });
      const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
      assert.equal(status.loggedIn, true);
      assert.deepEqual(await readArgsLog(argsLog), [FLAG, 'ARGS:']);
    }

    // (4) explicit auth rejection (-32001) never retries and stays fail-closed
    {
      const argsLog = path.join(root, 'args-32001.log');
      const env = mkEnv({
        HQ17R_MODE: 'auth_32001',
        HQ17R_HELP_LINE: FLAG_HELP,
        HQ17R_ARGS_LOG: argsLog,
      });
      const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
      assert.equal(status.loggedIn, false);
      assert.equal(status.authMode, 'none');
      assert.deepEqual(await readArgsLog(argsLog), [FLAG], 'exactly one handshake');
      const harness = await detectCliHarness('agy', { agyPath: agyBin, scratchDir: scratch, env });
      assert.equal(harness.loggedIn, false);
      assert.equal(harness.ready, false);
    }

    // (5) remote/stderr text containing "timed out after" is not a local timeout
    {
      const argsLog = path.join(root, 'args-text-timeout.log');
      const env = mkEnv({
        HQ17R_MODE: 'text_timed_out',
        HQ17R_HELP_LINE: FLAG_HELP,
        HQ17R_ARGS_LOG: argsLog,
      });
      const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
      assert.equal(status.loggedIn, false);
      assert.doesNotMatch(status.statusText, /timed out/i);
      assert.deepEqual(await readArgsLog(argsLog), [FLAG], 'generic rpc failure is not retried');
    }

    // (6) a longer option name must not enable the flag
    {
      const argsLog = path.join(root, 'args-file-option.log');
      const env = mkEnv({
        HQ17R_HELP_LINE: '  --include-default-customizations-file FILE  Customizations file',
        HQ17R_ARGS_LOG: argsLog,
      });
      const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
      assert.equal(status.loggedIn, true);
      assert.deepEqual(await readArgsLog(argsLog), ['ARGS:']);
    }

    // (7) early-exit child leaving a stdio-holding descendant: bounded recovery + reaped group
    if (process.platform !== 'win32') {
      const argsLog = path.join(root, 'args-descendant.log');
      const pidFile = path.join(root, 'descendant.pid');
      const env = mkEnv({
        HQ17R_MODE: 'descendant',
        HQ17R_HELP_LINE: FLAG_HELP,
        HQ17R_ARGS_LOG: argsLog,
        HQ17R_PID_FILE: pidFile,
      });
      const started = Date.now();
      const status = await getAntigravityAcpStatus({
        agyPath: agyBin,
        scratchDir: scratch,
        statusTimeoutMs: 800,
        env,
      });
      const elapsedMs = Date.now() - started;
      assert.equal(status.loggedIn, true, 'fallback succeeds despite lingering descendant');
      assert.ok(elapsedMs < 2_500, `bounded probe duration, got ${elapsedMs}ms`);
      assert.deepEqual(await readArgsLog(argsLog), [FLAG, 'ARGS:']);

      const descendantPid = Number((await fs.readFile(pidFile, 'utf8')).trim());
      assert.ok(descendantPid > 1, 'descendant pid recorded');
      const isAlive = (): boolean => {
        try {
          process.kill(descendantPid, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 20 && isAlive(); i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(isAlive(), false, 'lingering descendant was reaped');
    }
  });

  it('17. hq#17 R1: a sole in-flight agy session probe keeps the event loop alive until it settles', async () => {
    const root = path.join(suiteRoot, 'hq17r1-solo-probe');
    const binDir = path.join(root, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    const agyBin = path.join(binDir, 'agy');
    await fs.writeFile(
      agyBin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 1.6.0-solo'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') { console.log('Usage: agy acp'); process.exit(0); }
if (args[0] === 'auth') { console.error('Error: unexpected argument "auth"'); process.exit(2); }
if (args[0] === 'acp') {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      const result = msg.method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 'solo-sess' };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    }
  });
  return;
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const providerModule = path.resolve('server/providers/antigravityAcpProvider.ts');
    const script = `import { getAntigravityAcpStatus } from ${JSON.stringify(providerModule)};
getAntigravityAcpStatus({ agyPath: ${JSON.stringify(agyBin)}, scratchDir: ${JSON.stringify(path.join(root, 'scratch'))} }).then((r) => {
  console.log('SOLO_RESULT:' + JSON.stringify({ loggedIn: r.loggedIn }));
});`;
    const { execFile } = await import('node:child_process');
    const out = await new Promise<{ stdout: string; code: number | null }>((resolve) => {
      execFile(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '-e', script],
        {
          cwd: path.resolve('.'),
          env: { ...process.env, PATH: `${binDir}${path.delimiter}${path.dirname(process.execPath)}` },
          timeout: 30_000,
        },
        (err, stdout) => {
          resolve({ stdout, code: err ? ((err as { code?: number }).code ?? 1) : 0 });
        },
      );
    });
    assert.match(out.stdout, /SOLO_RESULT:\{"loggedIn":true\}/, `solo probe must settle (exit ${String(out.code)})`);
  });

  it('18. hq#17 R2: raw-text auth rejection wins over fallback, rpc_error retries only on the exact option, and no spawn after the budget is spent', async () => {
    const root = path.join(suiteRoot, 'hq17r2-agy-probe');
    const binDir = path.join(root, 'bin');
    const home = path.join(root, 'home');
    const scratch = path.join(root, 'scratch');
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(home, { recursive: true });

    const agyBin = path.join(binDir, 'agy');
    await fs.writeFile(
      agyBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = process.env.HQ17R2_MODE || '';
if (args[0] === '--version') { console.log('agy 1.6.0-hq17r2'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') {
  console.log('Usage: agy acp [--login]');
  console.log('  --include-default-customizations <bool>  Load default plugins');
  process.exit(0);
}
if (args[0] === 'auth') { console.error('Error: unexpected argument "auth"'); process.exit(2); }
if (args[0] === 'acp') {
  if (process.env.HQ17R2_ARGS_LOG) fs.appendFileSync(process.env.HQ17R2_ARGS_LOG, 'ARGS:' + args.slice(1).join(' ') + '\\n');
  const hasFlag = args.some((a) => a.startsWith('--include-default-customizations'));
  if (mode === 'stderr_text' && hasFlag) {
    process.stderr.write(process.env.HQ17R2_TEXT + '\\n', () => process.exit(2));
    return;
  }
  let buf = '';
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        if (mode === 'rpc_text' && hasFlag) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: process.env.HQ17R2_TEXT } });
          continue;
        }
        if (mode === 'rpc_protocol' && hasFlag) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'invalid params: protocolVersion must be a string' } });
          continue;
        }
        if (mode === 'rpc_dry_run' && hasFlag) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'unknown option --dry-run' } });
          continue;
        }
        if (mode === 'rpc_file_option' && hasFlag) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unsupported option --include-default-customizations-file' } });
          continue;
        }
        if (mode === 'rpc_exact_option' && hasFlag) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unsupported option --include-default-customizations=false' } });
          continue;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'hq17r2-sess' } });
      }
    }
  });
  return;
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const nodeDir = path.dirname(process.execPath);
    const mkEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => ({
      PATH: `${binDir}${path.delimiter}${nodeDir}`,
      HOME: home,
      ...extra,
    });
    const readArgsLog = async (file: string): Promise<string[]> =>
      (await fs.readFile(file, 'utf8').catch(() => ''))
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
    const FLAG = 'ARGS:--include-default-customizations=false';

    // (1) explicit auth-denial text as the FIRST line of raw stderr / RPC message
    //     must beat the option-rejection fallback (line-anchored negations survive prefixes)
    const negativeFirstLines = ['Account: none', 'Logged in: no', 'Signed in: no', 'Account: ""'];
    let runIdx = 0;
    for (const mode of ['stderr_text', 'rpc_text'] as const) {
      for (const firstLine of negativeFirstLines) {
        runIdx += 1;
        const argsLog = path.join(root, `args-auth-${runIdx}.log`);
        const text =
          mode === 'rpc_text'
            ? `${firstLine}\nunsupported option --include-default-customizations=false`
            : `${firstLine}\nerror: unexpected argument '--include-default-customizations=false'`;
        const env = mkEnv({ HQ17R2_MODE: mode, HQ17R2_TEXT: text, HQ17R2_ARGS_LOG: argsLog });
        const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
        assert.equal(status.loggedIn, false, `${mode}/${firstLine}: loggedIn=false`);
        assert.equal(status.authMode, 'none');
        assert.deepEqual(await readArgsLog(argsLog), [FLAG], `${mode}/${firstLine}: no retry`);
        const harness = await detectCliHarness('agy', { agyPath: agyBin, scratchDir: scratch, env });
        assert.equal(harness.ready, false, `${mode}/${firstLine}: ready=false`);
      }
    }

    // (2) rpc_error from a live child retries ONLY on an explicit rejection of the exact option
    for (const noRetryMode of ['rpc_protocol', 'rpc_dry_run', 'rpc_file_option'] as const) {
      const argsLog = path.join(root, `args-${noRetryMode}.log`);
      const env = mkEnv({ HQ17R2_MODE: noRetryMode, HQ17R2_ARGS_LOG: argsLog });
      const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
      assert.equal(status.loggedIn, false, `${noRetryMode}: loggedIn=false`);
      assert.deepEqual(await readArgsLog(argsLog), [FLAG], `${noRetryMode}: no retry`);
    }
    {
      const argsLog = path.join(root, 'args-rpc-exact.log');
      const env = mkEnv({ HQ17R2_MODE: 'rpc_exact_option', HQ17R2_ARGS_LOG: argsLog });
      const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
      assert.equal(status.loggedIn, true, 'exact option rejection still falls back once');
      assert.deepEqual(await readArgsLog(argsLog), [FLAG, 'ARGS:']);
    }

    // (3) slow spawn-target resolution must exhaust the budget before spawn(), never after
    {
      const argsLog = path.join(root, 'args-slow-resolve.log');
      const env = mkEnv({ HQ17R2_ARGS_LOG: argsLog });
      const realStatSync = fsSync.statSync;
      let slowStats = 0;
      const statMock = mock.method(
        fsSync,
        'statSync',
        ((...statArgs: Parameters<typeof fsSync.statSync>) => {
          if (String(statArgs[0]) === agyBin) {
            slowStats += 1;
            const until = Date.now() + 165;
            while (Date.now() < until) {
              // synchronous stall emulating a slow filesystem during target resolution
            }
          }
          return realStatSync.apply(fsSync, statArgs as never);
        }) as typeof fsSync.statSync,
      );
      try {
        const status = await getAntigravityAcpStatus({
          agyPath: agyBin,
          scratchDir: scratch,
          statusTimeoutMs: 100,
          env,
        });
        assert.ok(slowStats > 0, 'stall was exercised');
        assert.equal(status.loggedIn, false);
        assert.equal(status.authMode, 'none');
        assert.match(status.statusText, /timed out after 100ms/);
        assert.deepEqual(await readArgsLog(argsLog), [], 'no ACP session process was spawned');
      } finally {
        statMock.mock.restore();
      }
    }
  });

  it('19. hq#17 R3: dual-stream auth denial blocks fallback, usage/suggestion clauses never trigger it, and all explicit option rejections do', async () => {
    const root = path.join(suiteRoot, 'hq17r3-agy-probe');
    const binDir = path.join(root, 'bin');
    const home = path.join(root, 'home');
    const scratch = path.join(root, 'scratch');
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(home, { recursive: true });

    const agyBin = path.join(binDir, 'agy');
    await fs.writeFile(
      agyBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 1.6.0-hq17r3'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') {
  console.log('Usage: agy acp [--login]');
  console.log('  --include-default-customizations <bool>  Load default plugins');
  process.exit(0);
}
if (args[0] === 'auth') { console.error('Error: unexpected argument "auth"'); process.exit(2); }
if (args[0] === 'acp') {
  fs.appendFileSync(process.env.HQ17R3_ARGS_LOG, 'ARGS:' + args.slice(1).join(' ') + '\\n');
  const hasFlag = args.some((a) => a.startsWith('--include-default-customizations'));
  if (hasFlag && process.env.HQ17R3_STDERR) process.stderr.write(process.env.HQ17R3_STDERR + '\\n');
  let buf = '';
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        if (hasFlag && process.env.HQ17R3_RPC_MSG) {
          setTimeout(() => send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: Number(process.env.HQ17R3_RPC_CODE), message: process.env.HQ17R3_RPC_MSG },
          }), 60);
          continue;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'hq17r3-sess' } });
      }
    }
  });
  return;
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const nodeDir = path.dirname(process.execPath);
    const FLAG = 'ARGS:--include-default-customizations=false';
    const OPT_REJECT = 'unsupported option --include-default-customizations=false';
    let idx = 0;
    const run = async (opts: {
      code: number;
      msg: string;
      stderr?: string;
    }): Promise<{ loggedIn: boolean; ready: boolean; lines: string[] }> => {
      idx += 1;
      const argsLog = path.join(root, `args-${idx}.log`);
      const env: NodeJS.ProcessEnv = {
        PATH: `${binDir}${path.delimiter}${nodeDir}`,
        HOME: home,
        HQ17R3_ARGS_LOG: argsLog,
        HQ17R3_RPC_CODE: String(opts.code),
        HQ17R3_RPC_MSG: opts.msg,
        ...(opts.stderr ? { HQ17R3_STDERR: opts.stderr } : {}),
      };
      const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
      // Read the handshake log before the harness probe adds its own handshake.
      const lines: string[] = (await fs.readFile(argsLog, 'utf8').catch(() => ''))
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const harness = await detectCliHarness('agy', { agyPath: agyBin, scratchDir: scratch, env });
      return { loggedIn: status.loggedIn, ready: harness.ready, lines };
    };

    // (1) auth denial on stderr + a clean option-rejection RPC from a live child: never retry
    for (const denial of ['Account: none', 'Logged in: no', 'Signed in: no', 'Not signed in']) {
      const r = await run({ code: -32602, msg: OPT_REJECT, stderr: denial });
      assert.equal(r.loggedIn, false, `${denial}: loggedIn=false`);
      assert.equal(r.ready, false, `${denial}: ready=false`);
      assert.deepEqual(r.lines, [FLAG], `${denial}: single flagged handshake, no retry`);
    }

    // (2) usage / help / suggestion clauses must not be mistaken for the rejected option
    for (const noRetry of [
      { code: -32000, msg: 'unknown option --dry-run\nUsage: agy acp [--include-default-customizations]' },
      { code: -32602, msg: 'invalid protocolVersion\nUsage: agy acp [--include-default-customizations]' },
      { code: -32000, msg: 'unknown option --dry-run; try --include-default-customizations' },
      { code: -32000, msg: 'unknown option --dry-run, did you mean --include-default-customizations?' },
    ]) {
      const r = await run(noRetry);
      assert.equal(r.loggedIn, false, `${noRetry.msg}: loggedIn=false`);
      assert.deepEqual(r.lines, [FLAG], `${noRetry.msg}: single handshake`);
    }

    // (3) explicit rejection wordings (Go / British / passive) fall back exactly once
    for (const retry of [
      { code: -32000, msg: 'flag provided but not defined: --include-default-customizations' },
      { code: -32000, msg: 'unrecognised option: --include-default-customizations' },
      { code: -32000, msg: 'option --include-default-customizations is not accepted' },
      { code: -32602, msg: OPT_REJECT },
    ]) {
      const r = await run(retry);
      assert.equal(r.loggedIn, true, `${retry.msg}: falls back and logs in`);
      assert.deepEqual(r.lines, [FLAG, 'ARGS:'], `${retry.msg}: exactly one retry`);
    }
  });

  it('20. hq#17 R4: trailing stderr after an RPC error is drained, option-list headings keep their context, and quoted options are rejected explicitly', async () => {
    const root = path.join(suiteRoot, 'hq17r4-agy-probe');
    const binDir = path.join(root, 'bin');
    const home = path.join(root, 'home');
    const scratch = path.join(root, 'scratch');
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(home, { recursive: true });

    const agyBin = path.join(binDir, 'agy');
    await fs.writeFile(
      agyBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 1.6.0-hq17r4'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') {
  console.log('Usage: agy acp [--login]');
  console.log('  --include-default-customizations <bool>  Load default plugins');
  process.exit(0);
}
if (args[0] === 'auth') { console.error('Error: unexpected argument "auth"'); process.exit(2); }
if (args[0] === 'acp') {
  fs.appendFileSync(process.env.HQ17R4_ARGS_LOG, 'ARGS:' + args.slice(1).join(' ') + '\\n');
  const hasFlag = args.some((a) => a.startsWith('--include-default-customizations'));
  let buf = '';
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        if (hasFlag && process.env.HQ17R4_RPC_MSG) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: Number(process.env.HQ17R4_RPC_CODE), message: process.env.HQ17R4_RPC_MSG },
          });
          // stderr lands AFTER the RPC reply
          if (process.env.HQ17R4_LATE_STDERR) {
            setTimeout(() => process.stderr.write(process.env.HQ17R4_LATE_STDERR + '\\n'), 15);
          }
          continue;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'hq17r4-sess' } });
      }
    }
  });
  return;
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const nodeDir = path.dirname(process.execPath);
    const FLAG = 'ARGS:--include-default-customizations=false';
    let idx = 0;
    const run = async (opts: {
      code: number;
      msg: string;
      lateStderr?: string;
    }): Promise<{ loggedIn: boolean; ready: boolean; lines: string[] }> => {
      idx += 1;
      const argsLog = path.join(root, `args-${idx}.log`);
      const env: NodeJS.ProcessEnv = {
        PATH: `${binDir}${path.delimiter}${nodeDir}`,
        HOME: home,
        HQ17R4_ARGS_LOG: argsLog,
        HQ17R4_RPC_CODE: String(opts.code),
        HQ17R4_RPC_MSG: opts.msg,
        ...(opts.lateStderr ? { HQ17R4_LATE_STDERR: opts.lateStderr } : {}),
      };
      const status = await getAntigravityAcpStatus({ agyPath: agyBin, scratchDir: scratch, env });
      const lines: string[] = (await fs.readFile(argsLog, 'utf8').catch(() => ''))
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const harness = await detectCliHarness('agy', { agyPath: agyBin, scratchDir: scratch, env });
      return { loggedIn: status.loggedIn, ready: harness.ready, lines };
    };

    // (1) RPC error first, denial on stderr right after it => never retried
    for (const denial of ['Account: none', 'Logged in: no', 'Signed in: no', 'Not signed in']) {
      const r = await run({
        code: -32602,
        msg: 'unsupported option --include-default-customizations=false',
        lateStderr: denial,
      });
      assert.equal(r.loggedIn, false, `${denial}: loggedIn=false`);
      assert.equal(r.ready, false, `${denial}: ready=false`);
      assert.deepEqual(r.lines, [FLAG], `${denial}: single handshake`);
    }

    // (2) option-list headings keep their context (no comma splitting, no bare -32602)
    for (const msg of [
      'invalid protocolVersion\nSupported options: --include-default-customizations',
      'invalid protocolVersion\nOptions: --foo, --include-default-customizations',
      'invalid protocolVersion\nOptions: --include-default-customizations, --foo',
      'invalid protocolVersion\nAvailable flags:\n  --include-default-customizations  Load default plugins',
    ]) {
      const r = await run({ code: -32602, msg });
      assert.equal(r.loggedIn, false, `${msg}: loggedIn=false`);
      assert.deepEqual(r.lines, [FLAG], `${msg}: no retry`);
    }
    {
      const r = await run({ code: -32602, msg: '--include-default-customizations' });
      assert.equal(r.loggedIn, false, 'bare -32602 naming the option is not an explicit rejection');
      assert.deepEqual(r.lines, [FLAG]);
    }

    // (3) quoted / backticked option names are explicit rejections
    for (const msg of [
      "option '--include-default-customizations' is not supported",
      'option "--include-default-customizations=false" is not accepted',
      '`--include-default-customizations` is unknown',
    ]) {
      const r = await run({ code: -32000, msg });
      assert.equal(r.loggedIn, true, `${msg}: falls back and logs in`);
      assert.deepEqual(r.lines, [FLAG, 'ARGS:'], `${msg}: exactly one retry`);
    }
  });

  it('21. hq#17 R5: option rejection needs an adjacent subject/object, inline help tails are trimmed, and explicit auth rejections skip the stderr drain', async () => {
    const root = path.join(suiteRoot, 'hq17r5-agy-probe');
    const binDir = path.join(root, 'bin');
    const home = path.join(root, 'home');
    const scratch = path.join(root, 'scratch');
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(home, { recursive: true });

    const agyBin = path.join(binDir, 'agy');
    await fs.writeFile(
      agyBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 1.6.0-hq17r5'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') {
  console.log('Usage: agy acp [--login]');
  console.log('  --include-default-customizations <bool>  Load default plugins');
  process.exit(0);
}
if (args[0] === 'auth') { console.error('Error: unexpected argument "auth"'); process.exit(2); }
if (args[0] === 'acp') {
  fs.appendFileSync(process.env.HQ17R5_ARGS_LOG, 'ARGS:' + args.slice(1).join(' ') + '\\n');
  const hasFlag = args.some((a) => a.startsWith('--include-default-customizations'));
  let buf = '';
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl = buf.indexOf('\\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        if (hasFlag && process.env.HQ17R5_RPC_MSG) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: Number(process.env.HQ17R5_RPC_CODE), message: process.env.HQ17R5_RPC_MSG },
          });
          continue;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
      } else if (msg.method === 'session/new') {
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'hq17r5-sess' } });
      }
    }
  });
  // stay alive with stderr open until killed
  setInterval(() => undefined, 1000);
  return;
}
process.exit(0);
`,
      { mode: 0o755 },
    );

    const nodeDir = path.dirname(process.execPath);
    const FLAG = 'ARGS:--include-default-customizations=false';
    let idx = 0;
    const run = async (opts: {
      code: number;
      msg: string;
      statusTimeoutMs?: number;
    }): Promise<{ loggedIn: boolean; authMode: string; statusText: string; lines: string[] }> => {
      idx += 1;
      const argsLog = path.join(root, `args-${idx}.log`);
      const env: NodeJS.ProcessEnv = {
        PATH: `${binDir}${path.delimiter}${nodeDir}`,
        HOME: home,
        HQ17R5_ARGS_LOG: argsLog,
        HQ17R5_RPC_CODE: String(opts.code),
        HQ17R5_RPC_MSG: opts.msg,
      };
      const status = await getAntigravityAcpStatus({
        agyPath: agyBin,
        scratchDir: scratch,
        ...(opts.statusTimeoutMs !== undefined ? { statusTimeoutMs: opts.statusTimeoutMs } : {}),
        env,
      });
      const lines: string[] = (await fs.readFile(argsLog, 'utf8').catch(() => ''))
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      return {
        loggedIn: status.loggedIn,
        authMode: status.authMode,
        statusText: status.statusText,
        lines,
      };
    };

    // (1) comma suggestions and inline command echoes are not rejections of the option
    for (const msg of [
      'invalid protocolVersion, try --include-default-customizations=false',
      'invalid protocolVersion (running agy acp --include-default-customizations=false)',
      'invalid protocolVersion, see --include-default-customizations is unknown',
    ]) {
      const r = await run({ code: -32000, msg });
      assert.equal(r.loggedIn, false, `${msg}: loggedIn=false`);
      assert.deepEqual(r.lines, [FLAG], `${msg}: single handshake`);
    }

    // (2) an inline trailing help list is cut off; the error sentence before it still counts
    {
      const r = await run({
        code: -32000,
        msg: 'unsupported option --include-default-customizations=false. Supported options: --login',
      });
      assert.equal(r.loggedIn, true, 'leading error sentence is kept');
      assert.deepEqual(r.lines, [FLAG, 'ARGS:']);
    }

    // (2b) a hint/suggestion only drops its own clause, never a real rejection beside it
    for (const msg of [
      'Hint: see agy acp --help; unsupported option --include-default-customizations=false',
      'Hint: see agy acp --help\nunsupported option --include-default-customizations=false',
    ]) {
      const r = await run({ code: -32000, msg });
      assert.equal(r.loggedIn, true, `${msg}: real rejection clause still falls back`);
      assert.deepEqual(r.lines, [FLAG, 'ARGS:'], `${msg}: exactly one retry`);
    }
    for (const msg of [
      'Hint: try --include-default-customizations=false',
      'Hint: see --include-default-customizations',
    ]) {
      const r = await run({ code: -32000, msg });
      assert.equal(r.loggedIn, false, `${msg}: pure hint is not a rejection`);
      assert.deepEqual(r.lines, [FLAG], `${msg}: single handshake`);
    }

    // (3) explicit auth rejection with stderr left open: final auth failure, never a timeout
    {
      const r = await run({ code: -32001, msg: 'Not signed in', statusTimeoutMs: 400 });
      assert.equal(r.loggedIn, false);
      assert.equal(r.authMode, 'none');
      assert.doesNotMatch(r.statusText, /timed out/i);
      assert.deepEqual(r.lines, [FLAG], 'single handshake');
    }

    // (3b) drain decision: candidates only
    const baseFailure = { kind: 'rpc_error' as const, rpcCode: -32602, message: 'x' };
    assert.equal(
      shouldDrainStderrAfterRpcError(
        { ...baseFailure, rawRpcMessage: 'unsupported option --include-default-customizations=false' },
        true,
      ),
      true,
    );
    assert.equal(
      shouldDrainStderrAfterRpcError(
        { ...baseFailure, rawRpcMessage: 'unsupported option --include-default-customizations=false' },
        false,
      ),
      false,
      'no drain when the flag was not auto-attached',
    );
    assert.equal(
      shouldDrainStderrAfterRpcError(
        { kind: 'rpc_error', rpcCode: -32001, message: 'x', rawRpcMessage: 'Not signed in' },
        true,
      ),
      false,
      'explicit auth rejection skips the drain',
    );
    assert.equal(
      shouldDrainStderrAfterRpcError(
        {
          kind: 'rpc_error',
          rpcCode: -32602,
          message: 'x',
          rawRpcMessage: 'unsupported option --include-default-customizations=false',
          rawStderr: 'Account: none',
        },
        true,
      ),
      false,
      'stderr-side auth denial already known',
    );
    assert.equal(
      shouldDrainStderrAfterRpcError(
        { ...baseFailure, rawRpcMessage: 'invalid protocolVersion' },
        true,
      ),
      false,
      'unrelated rpc error is not a fallback candidate',
    );
    assert.equal(
      shouldDrainStderrAfterRpcError(
        { kind: 'process_exit', message: 'x', rawStderr: 'boom' },
        true,
      ),
      false,
      'process exits are already fully drained',
    );
  });
});
