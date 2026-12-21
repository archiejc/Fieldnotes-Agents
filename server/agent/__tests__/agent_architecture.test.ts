import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  ModelOnboardingStatus,
  SidekickSseEventName,
} from '../../../src/domain/apiTypes';
import { SidekickModelSetupCard } from '../../../src/components/SidekickModelSetupCard';
import { LocaleProvider } from '../../../src/domain/i18n';
import { createApp } from '../../app';
import { createDatabase } from '../../db/client';
import { CASE_04_PROJECT_ID, seedCase04IfEmpty } from '../../db/seedCase04';
import { startLoopbackMcpBridge } from '../../mcp/mcpLoopbackBridge';
import {
  AntigravityAcpProviderAdapter,
  getAntigravityAcpStatus,
} from '../../providers/antigravityAcpProvider';
import { createSkillRegistry } from '../../skills/registry';
import { createBlobStorage } from '../../storage/blobStorage';
import { createSkillToolDispatcher } from '../skillTools';

const SCRATCH_ROOT = path.join(
  os.tmpdir(),
  `fieldnotes-test-agy-${process.pid}`,
);

async function writeExecutableMock(
  filename: string,
  jsBody: string,
): Promise<string> {
  await fs.mkdir(SCRATCH_ROOT, { recursive: true, mode: 0o700 });
  const target = path.join(SCRATCH_ROOT, filename);
  const content = `#!/usr/bin/env node\n${jsBody}\n`;
  await fs.writeFile(target, content, { encoding: 'utf8', mode: 0o755 });
  return target;
}

/**
 * Full mock `agy` CLI implementing:
 *  - `agy --version`
 *  - `agy acp --help`
 *  - `agy acp` stdio JSON-RPC 2.0 ACP agent that actually spawns the MCP stdio server
 *    passed via `session/new` (`params.mcpServers[0]`), runs MCP `initialize` -> `tools/list` ->
 *    `tools/call` (`run_curation_scoper`), streams `session/update`, and returns `stopReason: "end_turn"`.
 */
const MOCK_AGY_READY_BODY = `
const { spawn } = require('node:child_process');
const readline = require('node:readline');

const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('antigravity-cli 1.9.0-test');
  process.exit(0);
}
if (args[0] === 'acp' && args[1] === '--help') {
  console.log('agy acp - Start Agent Client Protocol stdio runtime (authenticated: user@example.com)');
  process.exit(0);
}
if (args[0] !== 'acp') {
  console.error('Unknown subcommand:', args.join(' '));
  process.exit(2);
}

let sessionCounter = 0;
const sessions = new Map();

function sendRpc(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function sendUpdate(sessionId, update) {
  sendRpc({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  });
}

function callMcpStdio(mcpSpec, promptText) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env };
    delete childEnv.NODE_OPTIONS;
    for (const pair of mcpSpec.env || []) {
      childEnv[pair.name] = pair.value;
    }
    const child = spawn(mcpSpec.command, mcpSpec.args || [], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    let seq = 1;
    let settled = false;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      rl.close();
      try { child.kill(); } catch {}
      if (err) reject(err);
      else resolve(val);
    };

    const request = (method, params) =>
      new Promise((res, rej) => {
        const id = seq++;
        pending.set(id, { res, rej });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
      });

    rl.on('line', (line) => {
      const t = line.trim();
      if (!t) return;
      try {
        const msg = JSON.parse(t);
        if (msg.id != null && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) p.rej(new Error(msg.error.message || 'MCP error'));
          else p.res(msg.result);
        }
      } catch {}
    });

    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (!settled) finish(new Error('MCP child closed before responding (exit ' + code + ')'));
    });

    (async () => {
      try {
        await request('initialize', {
          protocolVersion: '2024-11-05',
          clientInfo: { name: 'mock-agy', version: '1.0.0' },
          capabilities: {},
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\\n');
        const listRes = await request('tools/list', {});
        const toolNames = (listRes.tools || []).map((t) => t.name);
        if (promptText && /schema/i.test(promptText)) {
          finish(null, { toolNames, toolCallRes: null });
          return;
        }
        const toolCallRes = await request('tools/call', {
          name: 'run_curation_scoper',
          arguments: {
            mode: 'nl_query',
            instruction: 'Focus slices mentioning Relay R-04 or Lamp #07',
          },
        });
        finish(null, { toolNames, toolCallRes });
      } catch (err) {
        finish(err);
      }
    })();
  });
}

const rlIn = readline.createInterface({ input: process.stdin });
rlIn.on('line', async (line) => {
  const t = line.trim();
  if (!t) return;
  let req;
  try { req = JSON.parse(t); } catch { return; }

  if (req.method === 'initialize') {
    sendRpc({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'mock-antigravity-acp', version: '1.9.0-test' },
        agentCapabilities: { loadSession: false },
      },
    });
    return;
  }

  if (req.method === 'session/new') {
    const sid = 'sess-' + (++sessionCounter);
    sessions.set(sid, {
      mcpServers: (req.params && req.params.mcpServers) || [],
    });
    sendRpc({
      jsonrpc: '2.0',
      id: req.id,
      result: { sessionId: sid },
    });
    return;
  }

  if (req.method === 'session/prompt') {
    const sid = (req.params && req.params.sessionId) || 'sess-1';
    const sess = sessions.get(sid) || { mcpServers: [] };
    const blocks = (req.params && req.params.prompt) || [];
    const userText = blocks.map((b) => b.text || '').join('\\n');

    if (userText.includes('ACP connectivity probe')) {
      sendUpdate(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '{"ok":true}' },
      });
      sendRpc({
        jsonrpc: '2.0',
        id: req.id,
        result: { stopReason: 'end_turn' },
      });
      return;
    }

    sendUpdate(sid, {
      sessionUpdate: 'plan',
      entries: [
        { content: 'Inspect FieldNotes skills via MCP bridge', status: 'in_progress' },
        { content: 'Scope R-04 & Lamp #07 evidence slices', status: 'pending' },
      ],
    });

    if (sess.mcpServers.length > 0) {
      sendUpdate(sid, {
        sessionUpdate: 'tool_call',
        toolName: 'run_curation_scoper',
        title: 'Running FieldNotes MCP tool run_curation_scoper',
        status: 'in_progress',
      });
      const mcpOutcome = await callMcpStdio(sess.mcpServers[0], userText);
      sendUpdate(sid, {
        sessionUpdate: 'tool_call_update',
        toolName: 'run_curation_scoper',
        status: 'completed',
      });
      const toolJson = mcpOutcome.toolCallRes && mcpOutcome.toolCallRes.content && mcpOutcome.toolCallRes.content[0]
        ? JSON.parse(mcpOutcome.toolCallRes.content[0].text)
        : null;
      const focused = toolJson && typeof toolJson.focusedSliceCount === 'number' ? toolJson.focusedSliceCount : 0;
      const reply = 'Antigravity ACP inspected ' + mcpOutcome.toolNames.length + ' MCP skills and executed run_curation_scoper (' + focused + ' focused slices active).';
      sendUpdate(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: reply },
      });
    } else {
      sendUpdate(sid, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '{"ok":true,"status":"ready"}' },
      });
    }

    sendRpc({
      jsonrpc: '2.0',
      id: req.id,
      result: { stopReason: 'end_turn' },
    });
  }
});
`;

async function collectSseEvents(
  url: string,
  body: unknown,
): Promise<{
  status: number;
  events: Array<{ event: SidekickSseEventName; data: Record<string, unknown> }>;
}> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const events: Array<{ event: SidekickSseEventName; data: Record<string, unknown> }> = [];
  for (const chunk of text.split('\n\n')) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    let eventName: SidekickSseEventName | null = null;
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim() as SidekickSseEventName;
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (eventName && dataLines.length > 0) {
      events.push({
        event: eventName,
        data: JSON.parse(dataLines.join('\n')) as Record<string, unknown>,
      });
    }
  }
  return { status: res.status, events };
}

describe('True Agent Architecture (Antigravity ACP, Loopback MCP, Multi-Turn Tools)', () => {
  let mockAgyReadyPath = '';
  let mockAgyAuthMissingPath = '';
  let mockAgyOldPath = '';

  before(async () => {
    mockAgyReadyPath = await writeExecutableMock('mock-agy-ready.cjs', MOCK_AGY_READY_BODY);
    mockAgyAuthMissingPath = await writeExecutableMock(
      'mock-agy-unauth.cjs',
      `
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('antigravity-cli 1.9.0-test');
  process.exit(0);
}
if (args[0] === 'acp' && args[1] === '--help') {
  console.error('Not logged in: run \`agy acp --login\` to authenticate.');
  process.exit(1);
}
process.exit(1);
`,
    );
    mockAgyOldPath = await writeExecutableMock(
      'mock-agy-old.cjs',
      `
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('antigravity-cli 0.8.1');
  process.exit(0);
}
console.error('Unknown command: acp');
process.exit(2);
`,
    );
  });

  after(async () => {
    await fs.rm(SCRATCH_ROOT, { recursive: true, force: true }).catch(() => undefined);
  });

  it('1. probes getAntigravityAcpStatus cleanly across missing, outdated, unauthenticated, and ACP-ready binaries', async () => {
    const missing = await getAntigravityAcpStatus({
      agyPath: path.join(SCRATCH_ROOT, 'does-not-exist-agy'),
      scratchDir: path.join(SCRATCH_ROOT, 'probe-scratch'),
    });
    assert.equal(missing.installed, false);
    assert.equal(missing.acpSupported, false);
    assert.equal(missing.loggedIn, false);

    const oldCli = await getAntigravityAcpStatus({
      agyPath: mockAgyOldPath,
      scratchDir: path.join(SCRATCH_ROOT, 'probe-scratch'),
    });
    assert.equal(oldCli.installed, true);
    assert.equal(oldCli.acpSupported, false);
    assert.equal(oldCli.loggedIn, false);

    const unauth = await getAntigravityAcpStatus({
      agyPath: mockAgyAuthMissingPath,
      scratchDir: path.join(SCRATCH_ROOT, 'probe-scratch'),
    });
    assert.equal(unauth.installed, true);
    assert.equal(unauth.acpSupported, true);
    assert.equal(unauth.loggedIn, false);

    const ready = await getAntigravityAcpStatus({
      agyPath: mockAgyReadyPath,
      scratchDir: path.join(SCRATCH_ROOT, 'probe-scratch'),
    });
    assert.equal(ready.installed, true);
    assert.equal(ready.acpSupported, true);
    assert.equal(ready.loggedIn, true);
    assert.match(ready.versionText ?? '', /1\.9\.0-test/);
    assert.deepEqual(ready.eligibleSlots, ['fast_extract', 'deep_reasoning']);
  });

  it('2. executes Antigravity ACP handshake + real MCP stdio -> loopback HTTP Skill execution & verifies bearer security', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    try {
      await seedCase04IfEmpty(dbCtx.db);
      const blobStorage = createBlobStorage({
        blobsDir: path.join(SCRATCH_ROOT, 'blobs'),
      });
      const skillRegistry = createSkillRegistry();

      const observedSteps: string[] = [];
      let observedPatchSlices = 0;

      const dispatcher = createSkillToolDispatcher({
        db: dbCtx.db,
        blobStorage,
        modelRouter: {
          isSlotConfigured: async () => true,
          getOnboardingStatus: async () => {
            throw new Error('unused');
          },
          generateStructured: async (input) => ({
            slot: input.slot,
            providerId: 'mock-test',
            modelId: 'mock-model',
            data: input.outputSchema.parse({
              mode: 'filter',
              modalities: null,
              sourceIds: null,
              excludeSourceIds: null,
              includeSourceIds: null,
              themeSlugs: null,
              signals: null,
              keywords: ['R-04', 'Lamp #07'],
              semanticQuery: null,
              minSimilarity: null,
              topK: null,
              rationale: 'Scoped slices matching R-04 / Lamp #07.',
            }),
          }),
          embedTexts: async () => ({ vectors: [], modelId: 'mock-embed' }),
        },
        skillRegistry,
        projectId: CASE_04_PROJECT_ID,
        callbacks: {
          onStepProgress: (label) => observedSteps.push(label),
          onStatePatch: (ws) => {
            observedPatchSlices = ws.slices.filter((sl) => sl.focused).length;
          },
        },
      });

      const bridge = await startLoopbackMcpBridge(dispatcher);
      try {
        // Security check: unauthenticated or forged bearer tokens MUST return 401
        const noAuthRes = await fetch(bridge.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        assert.equal(noAuthRes.status, 401);

        const wrongAuthRes = await fetch(bridge.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer forged-token',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        assert.equal(wrongAuthRes.status, 401);

        const adapter = new AntigravityAcpProviderAdapter({
          agyPath: mockAgyReadyPath,
          // Nested agent scratch paths can be longer than a Unix socket address.
          scratchDir: path.join(SCRATCH_ROOT, 'acp-scratch', 'nested-workspace-'.repeat(5)),
        });

        const testRes = await adapter.testConnection();
        assert.equal(testRes.ok, true);

        const deltas: string[] = [];
        const planUpdates: string[][] = [];
        const toolUpdates: string[] = [];

        const turnRes = await adapter.runAgentTurn({
          systemInstruction: 'FieldNotes Agent system prompt',
          userPrompt: 'Focus slices mentioning Relay R-04 or Lamp #07',
          cwd: process.cwd(),
          mcpServers: [
            {
              name: 'fieldnotes',
              command: bridge.stdioCommand.command,
              args: bridge.stdioCommand.args,
              env: Object.entries(bridge.stdioCommand.env).map(([name, value]) => ({
                name,
                value,
              })),
            },
          ],
          onTextDelta: (d) => deltas.push(d),
          onPlanUpdate: (steps) => planUpdates.push(steps),
          onToolUpdate: (info) => toolUpdates.push(`${info.toolName}:${info.status}`),
        });

        assert.equal(turnRes.stopReason, 'end_turn');
        assert.equal(bridge.mcpCallCount(), 1);
        assert.match(turnRes.replyText, /Antigravity ACP inspected 15 MCP skills/);
        assert.equal(deltas.join(''), turnRes.replyText);
        assert.ok(planUpdates.length >= 1);
        assert.ok(toolUpdates.some((u) => u.startsWith('run_curation_scoper:')));
        assert.ok(observedSteps.length >= 1);
        assert.ok(observedPatchSlices > 0);
      } finally {
        await bridge.close();
      }
    } finally {
      await dbCtx.close();
    }
  });

  it('3. enforces antigravity_acp slot guardrails & serves /api/models/agy-status and /api/models/test', async () => {
    const appInstance = await createApp({
      inMemory: true,
      dataDir: path.join(SCRATCH_ROOT, 'app-3'),
      agyPath: mockAgyReadyPath,
      enableEnvFallback: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });

    const server = http.createServer(appInstance.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;

    try {
      const agyStatusRes = await fetch(`${origin}/api/models/agy-status`);
      assert.equal(agyStatusRes.status, 200);
      const agyStatus = (await agyStatusRes.json()) as {
        installed: boolean;
        acpSupported: boolean;
        loggedIn: boolean;
      };
      assert.equal(agyStatus.installed, true);
      assert.equal(agyStatus.acpSupported, true);
      assert.equal(agyStatus.loggedIn, true);

      const testAgyRes = await fetch(`${origin}/api/models/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'antigravity_acp', modelId: 'gemini-3.5-pro' }),
      });
      assert.equal(testAgyRes.status, 200);
      const testPayload = (await testAgyRes.json()) as { ok: boolean; message: string };
      assert.equal(testPayload.ok, true);

      // Invalid binding on embedding MUST fail with 400 INVALID_SLOT_BINDING
      const badBindRes = await fetch(`${origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'antigravity_acp',
          label: 'Antigravity CLI',
          defaultModel: 'gemini-3.5-pro',
          bindSlots: {
            embedding: 'gemini-3.5-pro',
          },
        }),
      });
      assert.equal(badBindRes.status, 400);
      const badBody = (await badBindRes.json()) as { code: string };
      assert.equal(badBody.code, 'INVALID_SLOT_BINDING');

      // Valid binding to fast_extract & deep_reasoning succeeds
      const goodBindRes = await fetch(`${origin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'antigravity_acp',
          label: 'Local Antigravity CLI (ACP)',
          defaultModel: 'gemini-3.5-pro',
          bindSlots: {
            fast_extract: 'gemini-3.5-pro',
            deep_reasoning: 'gemini-3.5-pro',
          },
        }),
      });
      assert.equal(goodBindRes.status, 200);
      const status = (await goodBindRes.json()) as ModelOnboardingStatus;
      assert.equal(status.configured, true);
      assert.equal(status.slots.deep_reasoning.providerKind, 'antigravity_acp');
      assert.equal(status.slots.fast_extract.providerKind, 'antigravity_acp');

      // SSE turn with Antigravity ACP executes MCP tool run_curation_scoper end-to-end
      const sse = await collectSseEvents(
        `${origin}/api/projects/${CASE_04_PROJECT_ID}/sidekick/stream`,
        {
          stage: 'sources',
          prompt: '请检查当前素材并筛选出和 R-04 继电器或 Lamp #07 相关的切片',
        },
      );
      assert.equal(sse.status, 200);
      const stepPlan = sse.events.find((e) => e.event === 'step_plan');
      assert.ok(stepPlan);
      assert.ok(
        Array.isArray(stepPlan.data.skillChain) &&
          stepPlan.data.skillChain.includes('antigravity-acp'),
      );
      const finalEvent = sse.events.find((e) => e.event === 'message_final');
      assert.ok(finalEvent);
      const msg = finalEvent.data.message as { text: string };
      // Non-delete curation turns intentionally gate off `delete_source` (15 total -> 14 exposed MCP skills).
      assert.match(msg.text, /Antigravity ACP inspected 14 MCP skills/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await appInstance.close();
    }
  });

  it('4. executes multi-turn OpenAI native tool_calls loop (inspect_workspace -> run_curation_scoper -> list_curated_slices)', async () => {
    let callTurn = 0;
    const seenToolResults: string[] = [];

    const toolCallingOpenAiServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const payload = (rawBody.trim() ? JSON.parse(rawBody) : {}) as {
        tools?: Array<{ function?: { name?: string } }>;
        response_format?: { type?: string };
        messages?: Array<{ role: string; content?: string }>;
      };

      const urlPath = (req.url ?? '').split('?')[0];
      if (req.method === 'GET' && urlPath?.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'gpt-4o', object: 'model' }],
          }),
        );
        return;
      }

      if (urlPath?.endsWith('/chat/completions')) {
        // Lightweight connectivity probe from F03 server-side verification gate
        if (
          !payload.response_format &&
          !payload.tools &&
          (payload as { max_tokens?: number }).max_tokens === 8
        ) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-probe',
              object: 'chat.completion',
              model: String((payload as { model?: string }).model ?? 'gpt-4o'),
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

        // Sub-skill structured generation call inside run_curation_scoper
        if (payload.response_format) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: JSON.stringify({
                      mode: 'filter',
                      modalities: null,
                      sourceIds: null,
                      excludeSourceIds: null,
                      includeSourceIds: null,
                      themeSlugs: null,
                      signals: null,
                      keywords: ['Lamp #07'],
                      semanticQuery: null,
                      minSimilarity: null,
                      topK: null,
                      rationale: 'Focused slices mentioning Lamp #07.',
                    }),
                  },
                },
              ],
            }),
          );
          return;
        }

        callTurn += 1;
        const hasTools = Array.isArray(payload.tools) && payload.tools.length >= 10;
        assert.equal(hasTools, true);

        const toolMsgs = (payload.messages ?? []).filter((m) => m.role === 'tool');
        if (toolMsgs.length > 0) {
          seenToolResults.push(String(toolMsgs[toolMsgs.length - 1]?.content ?? ''));
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (callTurn === 1) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc-1',
                        type: 'function',
                        function: {
                          name: 'inspect_workspace',
                          arguments: '{}',
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }
        if (callTurn === 2) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc-2',
                        type: 'function',
                        function: {
                          name: 'run_curation_scoper',
                          arguments: JSON.stringify({
                            mode: 'nl_query',
                            instruction: 'Filter to slices mentioning Lamp #07 voltage drop',
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }
        if (callTurn === 3) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'tc-3',
                        type: 'function',
                        function: {
                          name: 'list_curated_slices',
                          arguments: JSON.stringify({
                            onlyFocused: true,
                            limit: 5,
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }

        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content:
                    'Multi-turn tool chaining finished: inspected workspace, filtered Lamp #07 slices, and verified focused slice excerpts.',
                },
              },
            ],
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      toolCallingOpenAiServer.listen(0, '127.0.0.1', resolve),
    );
    const mockOpenAiPort = (toolCallingOpenAiServer.address() as AddressInfo).port;
    const mockOpenAiBaseUrl = `http://127.0.0.1:${mockOpenAiPort}/v1`;

    const appInstance = await createApp({
      inMemory: true,
      dataDir: path.join(SCRATCH_ROOT, 'app-4'),
      enableEnvFallback: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });
    const appServer = http.createServer(appInstance.app);
    await new Promise<void>((resolve) => appServer.listen(0, '127.0.0.1', resolve));
    const appOrigin = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;

    try {
      const bindRes = await fetch(`${appOrigin}/api/models/providers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'openai_compatible',
          label: 'Tool-Calling OpenAI Mock',
          baseUrl: mockOpenAiBaseUrl,
          apiKey: 'sk-test-tool-loop',
          defaultModel: 'gpt-4o',
          bindSlots: {
            fast_extract: 'gpt-4o',
            deep_reasoning: 'gpt-4o',
          },
        }),
      });
      assert.equal(bindRes.status, 200);

      // Co-Investigator / open-ended discussion triggers autonomous tool loop
      const sse = await collectSseEvents(
        `${appOrigin}/api/projects/${CASE_04_PROJECT_ID}/sidekick/stream`,
        {
          stage: 'sources',
          prompt: '帮我讨论一下接下来研究方案，并看看当前有哪些聚焦切片',
        },
      );
      assert.equal(sse.status, 200);
      assert.equal(callTurn, 4);
      assert.equal(seenToolResults.length, 3);
      assert.ok(seenToolResults.some((r) => r.includes('sliceStats')));
      assert.ok(seenToolResults.some((r) => r.includes('focusedSliceCount')));

      const finalEvent = sse.events.find((e) => e.event === 'message_final');
      assert.ok(finalEvent);
      const msg = finalEvent.data.message as { text: string };
      assert.match(msg.text, /Multi-turn tool chaining finished/);
    } finally {
      await new Promise<void>((resolve) => appServer.close(() => resolve()));
      await new Promise<void>((resolve) =>
        toolCallingOpenAiServer.close(() => resolve()),
      );
      await appInstance.close();
    }
  });

  it('5. renders Channel 4 Antigravity CLI (ACP) tab, status pill, and slot guardrails in SidekickModelSetupCard', () => {
    const setupProps = {
      defaultChannel: 'antigravity_acp' as const,
      modelStatus: {
        configured: true,
        allSlotsConfigured: false,
        providers: [
          {
            id: 'prov-agy',
            kind: 'antigravity_acp' as const,
            label: 'Local Antigravity CLI (ACP)',
            baseUrl: null,
            defaultModel: 'gemini-3.5-pro',
            hasApiKey: false,
            maskedApiKey: null,
            extraConfig: {},
            enabled: true,
            eligibleSlots: ['fast_extract', 'deep_reasoning'] as Array<'fast_extract' | 'deep_reasoning'>,
            lastTestedAt: null,
            lastTestOk: null,
          },
        ],
        slots: {
          multimodal_ingest: { slot: 'multimodal_ingest' as const, configured: false, providerId: null, providerKind: null, providerLabel: null, modelId: null },
          fast_extract: { slot: 'fast_extract' as const, configured: true, providerId: 'prov-agy', providerKind: 'antigravity_acp' as const, providerLabel: 'Local Antigravity CLI (ACP)', modelId: 'gemini-3.5-pro' },
          deep_reasoning: { slot: 'deep_reasoning' as const, configured: true, providerId: 'prov-agy', providerKind: 'antigravity_acp' as const, providerLabel: 'Local Antigravity CLI (ACP)', modelId: 'gemini-3.5-pro' },
          embedding: { slot: 'embedding' as const, configured: false, providerId: null, providerKind: null, providerLabel: null, modelId: null },
        },
        codexCli: {
          installed: false,
          loggedIn: false,
          authMode: 'unknown' as const,
          statusText: 'not installed',
          eligibleSlots: ['fast_extract', 'deep_reasoning'] as Array<'fast_extract' | 'deep_reasoning'>,
          loginHint: 'Run `codex login` in your terminal.',
        },
        antigravityAcp: {
          installed: true,
          acpSupported: true,
          loggedIn: true,
          authMode: 'acp_oauth' as const,
          versionText: 'antigravity-cli 1.9.0',
          statusText: 'Official Antigravity CLI (`agy acp`) is installed and ready.',
          eligibleSlots: ['fast_extract', 'deep_reasoning'] as Array<'fast_extract' | 'deep_reasoning'>,
          loginHint: 'Run `agy acp --login` locally.',
        },
        envDetected: {
          geminiApiKey: false,
          vertexAdc: false,
          openaiApiKey: false,
        },
        complianceNotice: {
          headline: 'Compliance',
          summary: 'Use official channels',
          prohibitedChannelWarning: 'Avoid raw agy OAuth token wrapping under Clause 6.',
          recommendedChannels: ['Google AI Studio API Key'],
        },
      },
    };

    // Default zh-CN locale rendering
    const zhHtml = renderToStaticMarkup(
      React.createElement(SidekickModelSetupCard, setupProps),
    );
    assert.match(zhHtml, /data-testid="setup-channel-tab-antigravity_acp"/);
    assert.match(zhHtml, /data-testid="channel-panel-antigravity_acp"/);
    assert.match(zhHtml, /ACP 已就绪/);
    assert.match(zhHtml, /data-testid="check-agy-status-btn"/);
    assert.match(zhHtml, /data-testid="test-agy-provider-btn"/);
    assert.match(zhHtml, /data-testid="save-agy-provider-btn"/);
    assert.equal(/<input[^>]*id="fn-agy-slot-multimodal"[^>]*disabled/.test(zhHtml), true);
    assert.equal(/<input[^>]*id="fn-agy-slot-embedding"[^>]*disabled/.test(zhHtml), true);
    assert.match(
      zhHtml,
      /<option value="prov-agy" disabled="">Local Antigravity CLI \(ACP\)（不可用 · 仅限文本）<\/option>/,
    );

    // Explicit English locale rendering
    const enHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en' },
        React.createElement(SidekickModelSetupCard, setupProps),
      ),
    );
    assert.match(enHtml, /data-testid="setup-channel-tab-antigravity_acp"/);
    assert.match(enHtml, /data-testid="channel-panel-antigravity_acp"/);
    assert.match(enHtml, /ACP Ready/);
    assert.match(enHtml, /data-testid="check-agy-status-btn"/);
    assert.match(enHtml, /data-testid="test-agy-provider-btn"/);
    assert.match(enHtml, /data-testid="save-agy-provider-btn"/);
    assert.equal(/<input[^>]*id="fn-agy-slot-multimodal"[^>]*disabled/.test(enHtml), true);
    assert.equal(/<input[^>]*id="fn-agy-slot-embedding"[^>]*disabled/.test(enHtml), true);
    assert.match(
      enHtml,
      /<option value="prov-agy" disabled="">Local Antigravity CLI \(ACP\) \(Unavailable · Text only\)<\/option>/,
    );
  });
});
