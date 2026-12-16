import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  AgentRail,
  formatActiveEngineSummary,
} from '../../../src/components/AgentRail';
import { PluginConnectModal } from '../../../src/components/PluginConnectModal';
import {
  createInitialStudioState,
  deriveKnowledgeGraph,
} from '../../../src/domain/workspace';
import { createApp } from '../../app';
import { buildPluginInstallGuide } from '../hostConfigs';
import {
  createHostSetupService,
  parseCliAuthOutput,
} from '../hostSetupService';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const MCP_CLI = path.join(REPO_ROOT, 'server', 'mcp', 'fieldnotesMcpCli.ts');

async function rpcCall(
  origin: string,
  method: string,
  params?: Record<string, unknown>,
  token?: string,
  id: number = 1,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${origin}/api/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

function parseToolResult(rpcBody: Record<string, unknown>): {
  isError: boolean;
  data: Record<string, unknown>;
} {
  const result = rpcBody.result as {
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  };
  return {
    isError: Boolean(result.isError),
    data: JSON.parse(result.content[0]!.text) as Record<string, unknown>,
  };
}

describe('Host-Agent MCP + Skill Plugin Mode (Codex, Antigravity, Claude Code, Cindy, Cursor, DeepSeek Harness)', () => {
  it('1. builds accurate MCP + SKILL.md configs for all 6 hosts & local PP-Structure default', () => {
    const guide = buildPluginInstallGuide({
      serverOrigin: 'http://127.0.0.1:3000/',
      repoRoot: REPO_ROOT,
      nodeExecPath: '/usr/bin/node',
    });

    assert.equal(guide.mcpEndpointUrl, 'http://127.0.0.1:3000/api/mcp');
    assert.equal(guide.ppStructureDefaultUrl, 'http://127.0.0.1:8080');
    assert.deepEqual(
      guide.hosts.map((h) => h.id),
      ['codex', 'antigravity', 'claude_code', 'cindy', 'cursor', 'deepseek_harness'],
    );

    const codex = guide.hosts.find((h) => h.id === 'codex')!;
    assert.equal(codex.configFormat, 'toml');
    assert.match(codex.configSnippet, /\[mcp_servers\.fieldnotes\]/);
    assert.match(codex.configSnippet, /FIELDNOTES_PP_STRUCTURE_URL/);

    const agy = guide.hosts.find((h) => h.id === 'antigravity')!;
    assert.equal(agy.configFormat, 'json');
    assert.doesNotThrow(() => JSON.parse(agy.configSnippet));

    const claude = guide.hosts.find((h) => h.id === 'claude_code')!;
    const claudeParsed = JSON.parse(claude.configSnippet) as {
      mcpServers: { fieldnotes: { type: string } };
    };
    assert.equal(claudeParsed.mcpServers.fieldnotes.type, 'stdio');

    const cindy = guide.hosts.find((h) => h.id === 'cindy')!;
    assert.equal(cindy.configFormat, 'json');
    assert.doesNotThrow(() => JSON.parse(cindy.configSnippet));

    const cursor = guide.hosts.find((h) => h.id === 'cursor')!;
    assert.equal(cursor.configFormat, 'json');
    assert.doesNotThrow(() => JSON.parse(cursor.configSnippet));

    const deepseek = guide.hosts.find((h) => h.id === 'deepseek_harness')!;
    const dsParsed = JSON.parse(deepseek.configSnippet) as {
      mcp_servers: { fieldnotes: { http_fallback_url: string } };
      skills: string[];
    };
    assert.equal(
      dsParsed.mcp_servers.fieldnotes.http_fallback_url,
      'http://127.0.0.1:3000/api/mcp',
    );
    assert.equal(dsParsed.skills.length, 1);
  });

  it('2. executes full zero-API-key Curate -> Ontology -> Graph -> Artifact -> Navigate workflow + SSE broadcast', async () => {
    const appInstance = await createApp({
      inMemory: true,
      dataDir: path.join(os.tmpdir(), `fn-mcp-1-${process.pid}`),
      enableEnvFallback: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });
    const server = http.createServer(appInstance.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // Install guide & SKILL.md HTTP endpoints
      const guideRes = await fetch(`${origin}/api/mcp/install-guide`);
      assert.equal(guideRes.status, 200);
      const guide = (await guideRes.json()) as { hosts: Array<{ id: string }> };
      assert.equal(guide.hosts.length, 6);

      const skillRes = await fetch(`${origin}/api/mcp/skill`);
      assert.equal(skillRes.status, 200);
      const skillMd = await skillRes.text();
      assert.match(skillMd, /fieldnotes_add_source_and_slices/);

      // MCP initialize + tools/list + resources/read
      const initRes = await rpcCall(origin, 'initialize');
      assert.equal(initRes.status, 200);
      assert.equal(
        (initRes.body.result as { serverInfo: { name: string } }).serverInfo.name,
        'fieldnotes-mcp',
      );

      const listRes = await rpcCall(origin, 'tools/list');
      const tools = (listRes.body.result as { tools: Array<{ name: string }> }).tools;
      assert.equal(tools.length, 11);

      const readSkillRes = await rpcCall(origin, 'resources/read', {
        uri: 'fieldnotes://skill/SKILL.md',
      });
      const contents = (
        readSkillRes.body.result as { contents: Array<{ text: string }> }
      ).contents;
      assert.match(contents[0]!.text, /DeepSeek Harness/);

      // Create blank project (zero API keys configured!)
      const createRes = await rpcCall(origin, 'tools/call', {
        name: 'fieldnotes_create_project',
        arguments: { title: 'Offline Grid Audit', description: 'Driven by host LLM' },
      });
      const created = parseToolResult(createRes.body);
      assert.equal(created.isError, false);
      const projectId = (created.data.project as { id: string }).id;

      // Subscribe to live SSE workspace events
      const receivedEvents: string[] = [];
      const sseAbort = new AbortController();
      const ssePromise = (async () => {
        const res = await fetch(`${origin}/api/projects/${projectId}/events`, {
          signal: sseAbort.signal,
        });
        const reader = res.body!.getReader();
        const dec = new TextDecoder();
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = dec.decode(value, { stream: true });
          for (const line of chunk.split('\n')) {
            if (line.startsWith('event: ')) {
              receivedEvents.push(line.slice(7).trim());
            }
          }
        }
      })().catch(() => undefined);

      // Give SSE a brief moment to connect
      await new Promise((r) => setTimeout(r, 120));

      // Curate-First gate: saving ontology on 0 slices MUST fail
      const gateRes = await rpcCall(origin, 'tools/call', {
        name: 'fieldnotes_save_ontology_lenses',
        arguments: {
          projectId,
          entityTypes: [{ name: 'Asset', color: 'teal' }],
          relationTypes: [
            {
              name: 'links',
              label: 'links to',
              fromTypeNameOrId: 'Asset',
              toTypeNameOrId: 'Asset',
            },
          ],
          lenses: [
            {
              slug: 'core',
              name: 'Core',
              shortLabel: 'Core',
              entityTypeNamesOrIds: ['Asset'],
              relationTypeNamesOrIds: ['links'],
            },
          ],
        },
      });
      assert.equal(parseToolResult(gateRes.body).isError, true);

      // Stage 01: add source & 2 slices (including local PP-Structure table anchor)
      const addRes = await rpcCall(origin, 'tools/call', {
        name: 'fieldnotes_add_source_and_slices',
        arguments: {
          projectId,
          title: 'Substation Inspection PDF',
          modality: 'document',
          themes: [{ slug: 'thermal', label: 'Thermal Anomaly', takeaway: 'Breaker heated' }],
          slices: [
            {
              locator: 'p.1 · Table 1',
              anchorKind: 'table',
              pageNo: 1,
              headline: 'Breaker B-12 reads 82C under load',
              summary: 'Local PP-Structure table shows Breaker B-12 exceeding 65C threshold.',
              markdownTable: '| Unit | Temp |\n| --- | --- |\n| B-12 | 82C |',
              signals: ['Breaker B-12', 'Thermal'],
              themeSlugs: ['thermal'],
            },
            {
              locator: 'p.2',
              headline: 'Routine log marks B-12 nominal',
              summary: 'Shift handover claimed all breakers stayed below 60C.',
              signals: ['Breaker B-12'],
              themeSlugs: ['thermal'],
            },
          ],
        },
      });
      const added = parseToolResult(addRes.body);
      assert.equal(added.isError, false);
      const sliceIds = added.data.sliceIds as string[];
      assert.equal(sliceIds.length, 2);

      // Scope slices via keyword then restore all
      const scopeRes = await rpcCall(origin, 'tools/call', {
        name: 'fieldnotes_scope_slices',
        arguments: { projectId, mode: 'keyword', keyword: '82C' },
      });
      assert.equal(parseToolResult(scopeRes.body).data.focusedSlices, 1);

      const restoreRes = await rpcCall(origin, 'tools/call', {
        name: 'fieldnotes_scope_slices',
        arguments: { projectId, mode: 'focus_all' },
      });
      assert.equal(parseToolResult(restoreRes.body).data.focusedSlices, 2);

      // Stage 02: save ontology with 2 lenses & switch lens
      const ontRes = await rpcCall(origin, 'tools/call', {
        name: 'fieldnotes_save_ontology_lenses',
        arguments: {
          projectId,
          entityTypes: [
            { name: 'Hardware', color: 'teal', description: 'Electrical equipment' },
            { name: 'Claim', color: 'amber', description: 'Logged inspection statement' },
          ],
          relationTypes: [
            {
              name: 'contradicts',
              label: 'contradicts',
              fromTypeNameOrId: 'Hardware',
              toTypeNameOrId: 'Claim',
            },
          ],
          lenses: [
            {
              slug: 'thermal-audit',
              name: 'Thermal Audit',
              shortLabel: 'Thermal',
              entityTypeNamesOrIds: ['Hardware', 'Claim'],
              relationTypeNamesOrIds: ['contradicts'],
            },
            {
              slug: 'claims-only',
              name: 'Claims Review',
              shortLabel: 'Claims',
              entityTypeNamesOrIds: ['Hardware', 'Claim'],
              relationTypeNamesOrIds: ['contradicts'],
            },
          ],
        },
      });
      assert.equal(parseToolResult(ontRes.body).isError, false);

      const switchRes = await rpcCall(origin, 'tools/call', {
        name: 'fieldnotes_switch_lens',
        arguments: { projectId, lensIdOrSlug: 'claims-only', stage: 'ontology' },
      });
      assert.equal(parseToolResult(switchRes.body).isError, false);

      // Stage 03: upsert knowledge graph nodes, mention & tension triple
      const kgRes = await rpcCall(origin, 'tools/call', {
        name: 'fieldnotes_upsert_knowledge_graph',
        arguments: {
          projectId,
          nodes: [
            { canonicalName: 'Breaker B-12', entityTypeIdOrName: 'Hardware', aliases: ['B-12'] },
            { canonicalName: 'Nominal Handover Log', entityTypeIdOrName: 'Claim' },
          ],
          mentions: [
            {
              nodeIdOrName: 'Breaker B-12',
              sliceId: sliceIds[0]!,
              excerpt: 'B-12 | 82C',
            },
          ],
          triples: [
            {
              fromNodeIdOrName: 'Breaker B-12',
              relationTypeIdOrName: 'contradicts',
              toNodeIdOrName: 'Nominal Handover Log',
              edgeNature: 'tension',
              evidenceNote: 'Table shows 82C vs handover claiming <60C.',
              sliceIds,
            },
          ],
        },
      });
      const kg = parseToolResult(kgRes.body);
      assert.equal(kg.isError, false);
      const nodeIds = kg.data.nodeIds as string[];
      const tripleIds = kg.data.tripleIds as string[];

      // Apply immutable human governance override
      const ovRes = await rpcCall(origin, 'tools/call', {
        name: 'fieldnotes_apply_graph_override',
        arguments: {
          projectId,
          overrideKind: 'rename_node',
          targetNodeId: nodeIds[0]!,
          newName: 'Main Breaker B-12',
          reason: 'Clarified label',
        },
      });
      assert.equal(parseToolResult(ovRes.body).isError, false);

      // Save versioned deliverable with verified citations
      const artRes = await rpcCall(origin, 'tools/call', {
        name: 'fieldnotes_save_artifact',
        arguments: {
          projectId,
          kind: 'contradictions',
          title: 'Substation B-12 Contradiction Brief',
          sections: [
            {
              heading: 'Thermal vs Handover Tension',
              takeaway: '82C reading contradicts nominal handover log.',
              body: 'Measured 82C directly contradicts the shift report.',
              citedNodeIds: [...nodeIds, 'FAKE-HALLUCINATED-ID'],
              citedEdgeIds: tripleIds,
            },
          ],
        },
      });
      const art = parseToolResult(artRes.body);
      assert.equal(art.isError, false);
      assert.equal(art.data.versionNo, 1);

      // Navigate viewer live
      const navRes = await rpcCall(origin, 'tools/call', {
        name: 'fieldnotes_navigate_viewer',
        arguments: {
          projectId,
          stage: 'studio',
          graphFilter: 'hypothesis',
          summary: 'Inspect tension on B-12',
        },
      });
      const nav = parseToolResult(navRes.body);
      assert.equal(nav.isError, false);
      assert.match(String(nav.data.viewerUrl), /stage=studio/);

      await new Promise((r) => setTimeout(r, 120));
      sseAbort.abort();
      await ssePromise;

      assert.ok(receivedEvents.includes('connected'));
      assert.ok(receivedEvents.includes('workspace_updated'));
      assert.ok(receivedEvents.includes('viewer_navigate'));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await appInstance.close();
    }
  });

  it('3. enforces timing-safe Bearer auth when FIELDNOTES_MCP_TOKEN is configured', async () => {
    const secret = 'test-mcp-bearer-token-256bit';
    const testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-mcp-auth-'));
    const appInstance = await createApp({
      inMemory: true,
      dataDir: testDataDir,
      enableEnvFallback: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
      env: { FIELDNOTES_MCP_TOKEN: secret },
    });
    const server = http.createServer(appInstance.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const noAuth = await rpcCall(origin, 'tools/list');
      assert.equal(noAuth.status, 401);

      const badAuth = await rpcCall(origin, 'tools/list', undefined, 'wrong-token');
      assert.equal(badAuth.status, 401);

      const goodAuth = await rpcCall(origin, 'tools/list', undefined, secret);
      assert.equal(goodAuth.status, 200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await appInstance.close();
      await fs.rm(testDataDir, { recursive: true, force: true });
    }
  });

  it('4. standalone stdio MCP CLI forwards initialize & tools/list cleanly to running viewer', async () => {
    const testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-mcp-stdio-'));
    const appInstance = await createApp({
      inMemory: true,
      dataDir: testDataDir,
      enableEnvFallback: false,
      seedOnBoot: true,
      enableFrontend: false,
      mode: 'api_only',
    });
    const server = http.createServer(appInstance.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        FIELDNOTES_URL: origin,
        FIELDNOTES_AUTO_START: 'false',
      };
      delete childEnv.NODE_OPTIONS;

      const child = spawn(process.execPath, [TSX_CLI, MCP_CLI], {
        cwd: REPO_ROOT,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const lines: string[] = [];
      let stdoutBuf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        let idx = stdoutBuf.indexOf('\n');
        while (idx >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line) lines.push(line);
          idx = stdoutBuf.indexOf('\n');
        }
      });

      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
      child.stdin.end();

      const exitCode = await new Promise<number | null>((resolve) =>
        child.once('exit', (code) => resolve(code)),
      );
      assert.equal(exitCode, 0);
      assert.equal(lines.length, 2);

      const first = JSON.parse(lines[0]!) as { id: number; result: { serverInfo: { name: string } } };
      assert.equal(first.id, 1);
      assert.equal(first.result.serverInfo.name, 'fieldnotes-mcp');

      const second = JSON.parse(lines[1]!) as { id: number; result: { tools: unknown[] } };
      assert.equal(second.id, 2);
      assert.equal(second.result.tools.length, 11);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await appInstance.close();
      await fs.rm(testDataDir, { recursive: true, force: true });
    }
  });

  it('5. renders PluginConnectModal with all 4 host tabs & local PP-Structure note', () => {
    const guide = buildPluginInstallGuide({
      serverOrigin: 'http://127.0.0.1:3000',
      repoRoot: REPO_ROOT,
    });
    const html = renderToStaticMarkup(
      React.createElement(PluginConnectModal, {
        open: true,
        onClose: () => {},
        initialGuide: guide,
      }),
    );

    assert.match(html, /data-testid="plugin-connect-modal"/);
    assert.match(html, /data-testid="plugin-host-tab-codex"/);
    assert.match(html, /data-testid="plugin-host-tab-antigravity"/);
    assert.match(html, /data-testid="plugin-host-tab-claude_code"/);
    assert.match(html, /data-testid="plugin-host-tab-cindy"/);
    assert.match(html, /data-testid="plugin-host-tab-cursor"/);
    assert.match(html, /data-testid="plugin-host-tab-deepseek_harness"/);
    assert.match(html, /data-testid="plugin-host-panel-codex"/);
    assert.doesNotMatch(html, /本机离线版面解析/);
    assert.doesNotMatch(html, /127\.0\.0\.1:8080/);
    // Terminal fallback box must NOT be visible on initial render before any failure
    assert.equal(/data-testid="terminal-fallback-/.test(html), false);

    // Direct API mode renders clean model setup without Codex/Antigravity CLI tabs
    const apiHtml = renderToStaticMarkup(
      React.createElement(PluginConnectModal, {
        open: true,
        onClose: () => {},
        initialGuide: guide,
        initialMode: 'api',
      }),
    );
    assert.match(apiHtml, /data-testid="direct-model-api-panel"/);
    assert.equal(/Codex CLI/i.test(apiHtml), false);
  });

  it('6. parses ANSI-wrapped CLI auth URLs, device codes, and code prompts cleanly', () => {
    const parsedCodex = parseCliAuthOutput(
      '\u001b[32mOpen this link in your browser:\u001b[0m https://auth.openai.com/activate?user_code=WXYZ-9876\nEnter verification code: WXYZ-9876',
    );
    assert.equal(
      parsedCodex.authUrl,
      'https://auth.openai.com/activate?user_code=WXYZ-9876',
    );
    assert.equal(parsedCodex.userCode, 'WXYZ-9876');

    const parsedClaude = parseCliAuthOutput(
      'Visit https://claude.ai/oauth/authorize?client_id=test to sign in, then paste authorization code below:',
    );
    assert.equal(
      parsedClaude.authUrl,
      'https://claude.ai/oauth/authorize?client_id=test',
    );
    assert.equal(parsedClaude.acceptsCodeInput, true);
  });

  it('7. deploys host plugin files in one click, surfaces fallbackRequired only on failed CLI install, and binds DeepSeek in-page login', async () => {
    const isolatedRoot = path.join(
      os.tmpdir(),
      `fieldnotes-test-host-setup-${Date.now()}`,
    );
    const fakeHome = path.join(isolatedRoot, 'home');
    const fakeData = path.join(isolatedRoot, 'data');
    const fakeScratch = path.join(isolatedRoot, 'scratch');

    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      dataDir: fakeData,
      scratchDir: fakeScratch,
    });
    const httpServer = http.createServer(appInstance.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    const verifiedRouterProxy: typeof appInstance.modelRouter = Object.assign(
      Object.create(Object.getPrototypeOf(appInstance.modelRouter)),
      appInstance.modelRouter,
      {
        async testProviderConnection(
          req: Parameters<typeof appInstance.modelRouter.testProviderConnection>[0],
        ) {
          if (
            req.kind === 'openai_compatible' &&
            req.apiKey === 'test-fixture-token-deepseek'
          ) {
            return {
              ok: true,
              latencyMs: 12,
              message: 'Verified mock DeepSeek endpoint',
            };
          }
          return {
            ok: false,
            latencyMs: 8,
            message: '401 Unauthorized: invalid fixture token',
            errorKind: 'auth_failed' as const,
          };
        },
      },
    );

    const service = createHostSetupService({
      repoRoot: REPO_ROOT,
      baseDataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
      modelRouter: verifiedRouterProxy,
      execRunner: async (bin, args) => {
        if (bin === 'npm' && args[0] === 'install') {
          return {
            ok: false,
            code: 1,
            stdout: '',
            stderr: 'Simulated offline registry error',
          };
        }
        return {
          ok: false,
          code: 1,
          errnoCode: 'ENOENT',
          stdout: '',
          stderr: 'not found',
        };
      },
    });

    try {
      // 1. One-click Codex plugin deploy succeeds without terminal commands
      const codexSetup = await service.setupHost(
        'codex',
        origin,
        { autoInstallCli: false, activateInRouter: false },
      );
      assert.equal(codexSetup.ok, true);
      assert.equal(codexSetup.fallbackRequired, false);
      assert.equal(codexSetup.host.pluginConfigured, true);
      assert.equal(codexSetup.host.boundInRouter, false);

      const codexToml = await fs.readFile(
        path.join(fakeHome, '.codex', 'config.toml'),
        'utf8',
      );
      assert.match(codexToml, /\[mcp_servers\.fieldnotes\]/);

      // 2. Auto-install failure cleanly sets fallbackRequired = true
      const failedAutoInstall = await service.setupHost(
        'codex',
        origin,
        { autoInstallCli: true, activateInRouter: false },
      );
      assert.equal(failedAutoInstall.ok, false);
      assert.equal(failedAutoInstall.fallbackRequired, true);
      assert.equal(failedAutoInstall.host.pluginConfigured, true);

      // 3. Invalid DeepSeek key fails verification cleanly and does NOT bind router
      const badDsLogin = await service.loginHost(
        'deepseek_harness',
        origin,
        {
          mode: 'api_key',
          apiKey: 'test-fixture-bad-token',
          modelId: 'deepseek-reasoner',
        },
      );
      assert.equal(badDsLogin.ok, false);
      assert.equal(badDsLogin.verified, false);
      assert.equal(badDsLogin.apiVerified, false);
      assert.equal(badDsLogin.boundInRouter, false);

      // 4. Verified DeepSeek login deploys MCP + Skill and binds provider in modelRouter
      const dsLogin = await service.loginHost(
        'deepseek_harness',
        origin,
        {
          mode: 'api_key',
          apiKey: 'test-fixture-token-deepseek',
          modelId: 'deepseek-reasoner',
        },
      );
      assert.equal(dsLogin.ok, true);
      assert.equal(dsLogin.verified, true);
      assert.equal(dsLogin.apiVerified, true);
      assert.equal(dsLogin.fallbackRequired, false);
      assert.equal(dsLogin.host.pluginConfigured, true);
      assert.equal(dsLogin.host.loggedIn, true);
      assert.equal(dsLogin.host.ready, true);
      assert.equal(dsLogin.host.boundInRouter, true);
      assert.equal(dsLogin.host.activeProviderId, 'prov-host-deepseek');
    } finally {
      service.closeAllSessions();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close();
      await fs.rm(isolatedRoot, { recursive: true, force: true });
    }
  });

  it('8. preserves server-side GEMINI_API_KEY when saving a keyless AI Studio built-in gemini_api profile', async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'AIzaSy-test-server-managed-key-12345';
    const testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-mcp-gemini-'));

    const appInstance = await createApp({
      inMemory: true,
      dataDir: testDataDir,
      enableFrontend: false,
      seedOnBoot: false,
    });

    try {
      const saved = await appInstance.modelRouter.upsertProviderProfile({
        id: 'prov-aistudio-builtin-gemini',
        kind: 'gemini_api',
        label: 'AI Studio Built-in Gemini',
        defaultModel: 'gemini-3.1-flash-lite',
        enabled: true,
        bindSlots: {
          multimodal_ingest: 'gemini-3.1-flash-lite',
          fast_extract: 'gemini-3.1-flash-lite',
          deep_reasoning: 'gemini-4-hydrogen',
          embedding: 'gemini-embedding-2',
        },
      });

      assert.equal(saved.configured, true);
      assert.equal(saved.allSlotsConfigured, true);
      assert.equal(saved.slots.fast_extract.configured, true);
      assert.equal(saved.slots.deep_reasoning.modelId, 'gemini-4-hydrogen');
      assert.equal(saved.slots.embedding.modelId, 'gemini-embedding-2');

      const resolvedKind = await appInstance.modelRouter.getSlotProviderKind('fast_extract');
      assert.equal(resolvedKind, 'gemini_api', 'fast_extract must resolve using server GEMINI_API_KEY');
      assert.equal(await appInstance.modelRouter.isSlotConfigured('fast_extract'), true);
      assert.equal(saved.slots.fast_extract.modelId, 'gemini-3.1-flash-lite');
    } finally {
      await appInstance.close();
      await fs.rm(testDataDir, { recursive: true, force: true });
      if (prevKey === undefined) {
        delete process.env.GEMINI_API_KEY;
      } else {
        process.env.GEMINI_API_KEY = prevKey;
      }
    }
  });

  it('9. supports one-click Antigravity setup without local agy CLI, parses Claude Code JSON auth status accurately, and switches active engine across all 4 hosts', async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'AIzaSy-test-antigravity-oneclick-key';

    const isolatedRoot = path.join(
      os.tmpdir(),
      `fieldnotes-test-all-hosts-${Date.now()}`,
    );
    const fakeHome = path.join(isolatedRoot, 'home');
    const fakeData = path.join(isolatedRoot, 'data');
    const fakeScratch = path.join(isolatedRoot, 'scratch');
    const fakeBinDir = path.join(isolatedRoot, 'bin');
    await fs.mkdir(fakeBinDir, { recursive: true });
    const fakeCodexBin = path.join(fakeBinDir, 'codex');
    const fakeClaudeBin = path.join(fakeBinDir, 'claude');
    await fs.writeFile(
      fakeCodexBin,
      [
        '#!/usr/bin/env sh',
        'if [ "$1" = "--version" ]; then echo "codex 0.1.0"; exit 0; fi',
        'if [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in using ChatGPT"; exit 0; fi',
        'exit 0',
      ].join('\n') + '\n',
      { encoding: 'utf8', mode: 0o755 },
    );
    await fs.writeFile(
      fakeClaudeBin,
      [
        '#!/usr/bin/env sh',
        'if [ "$1" = "--version" ]; then echo "2.1.337 (Claude Code)"; exit 0; fi',
        'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo \'{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","analyticsDisabled":false}\'; exit 0; fi',
        'exit 0',
      ].join('\n') + '\n',
      { encoding: 'utf8', mode: 0o755 },
    );

    const mcpJsonPath = path.join(REPO_ROOT, '.mcp.json');
    const prevMcpJson = await fs.readFile(mcpJsonPath, 'utf8').catch(() => null);

    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      codexPath: fakeCodexBin,
      claudePath: fakeClaudeBin,
    });
    const httpServer = http.createServer(appInstance.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    const verifiedRouterProxy: typeof appInstance.modelRouter = Object.assign(
      Object.create(Object.getPrototypeOf(appInstance.modelRouter)),
      appInstance.modelRouter,
      {
        async testProviderConnection(
          req: Parameters<typeof appInstance.modelRouter.testProviderConnection>[0],
        ) {
          if (
            req.kind === 'openai_compatible' &&
            req.apiKey === 'test-fixture-token-claude'
          ) {
            return {
              ok: true,
              latencyMs: 14,
              message: 'Verified mock Anthropic endpoint',
            };
          }
          return appInstance.modelRouter.testProviderConnection(req);
        },
      },
    );

    const service = createHostSetupService({
      repoRoot: REPO_ROOT,
      baseDataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
      env: {
        ...process.env,
        GEMINI_API_KEY: 'AIzaSy-test-antigravity-oneclick-key',
        FIELDNOTES_CODEX_PATH: fakeCodexBin,
        FIELDNOTES_CLAUDE_PATH: fakeClaudeBin,
      },
      modelRouter: verifiedRouterProxy,
      execRunner: async (bin, args) => {
        if (bin.includes('claude') && args[0] === '--version') {
          return {
            ok: true,
            code: 0,
            stdout: '2.1.337 (Claude Code)',
            stderr: '',
          };
        }
        if (bin.includes('claude') && args[0] === 'auth' && args[1] === 'status') {
          // Real Claude CLI JSON output includes `"analyticsDisabled": false` alongside `"loggedIn": true`
          return {
            ok: true,
            code: 0,
            stdout: JSON.stringify({
              loggedIn: true,
              authMethod: 'claude.ai',
              apiProvider: 'firstParty',
              analyticsDisabled: false,
            }),
            stderr: '',
          };
        }
        if (bin.includes('codex') && args[0] === 'login' && args[1] === 'status') {
          return {
            ok: true,
            code: 0,
            stdout: 'Logged in using ChatGPT',
            stderr: '',
          };
        }
        return {
          ok: false,
          code: 1,
          errnoCode: 'ENOENT',
          stdout: '',
          stderr: 'not found',
        };
      },
    });

    try {
      // 1. Antigravity one-click connect succeeds with zero terminal fallback when local `agy` is absent
      const agyOneClick = await service.loginHost(
        'antigravity',
        origin,
        { mode: 'device' },
      );
      assert.equal(agyOneClick.ok, true);
      assert.equal(agyOneClick.fallbackRequired, false);
      assert.equal(agyOneClick.host.pluginConfigured, true);
      assert.equal(agyOneClick.host.loggedIn, true);
      assert.equal(agyOneClick.host.ready, true);
      assert.equal(agyOneClick.host.boundInRouter, true);

      const agyMcpRaw = await fs.readFile(
        path.join(fakeHome, '.gemini', 'antigravity', 'mcp_config.json'),
        'utf8',
      );
      assert.match(agyMcpRaw, /"fieldnotes"/);

      // 2. Claude Code JSON `auth status` with `"analyticsDisabled": false` must report `loggedIn: true`
      //    and `activateInRouter: false` MUST NOT overwrite the active Antigravity engine
      const claudeSetup = await service.setupHost(
        'claude_code',
        origin,
        { autoInstallCli: false, activateInRouter: false },
      );
      assert.equal(claudeSetup.ok, true);
      assert.equal(claudeSetup.host.cliInstalled, true);
      assert.equal(claudeSetup.host.cliLoggedIn, true);
      assert.equal(claudeSetup.host.loggedIn, true);
      assert.equal(claudeSetup.host.ready, true);
      assert.equal(claudeSetup.host.boundInRouter, false);

      // 3. Claude Code API key login verifies key & binds normalized https://api.anthropic.com/v1
      const claudeKeyLogin = await service.loginHost(
        'claude_code',
        origin,
        {
          mode: 'api_key',
          apiKey: 'test-fixture-token-claude',
          modelId: 'claude-sonnet-4-20250514',
        },
      );
      assert.equal(claudeKeyLogin.ok, true);
      assert.equal(claudeKeyLogin.verified, true);
      assert.equal(claudeKeyLogin.apiVerified, true);
      assert.equal(claudeKeyLogin.host.boundInRouter, true);
      assert.equal(claudeKeyLogin.host.activeProviderId, 'prov-host-claude');

      // 4. Switching active engine to Codex CLI via `activateInRouter: true` updates router & unbinds previous host
      const codexActivate = await service.setupHost(
        'codex',
        origin,
        { autoInstallCli: false, activateInRouter: true },
      );
      assert.equal(codexActivate.ok, true);
      assert.equal(codexActivate.host.boundInRouter, true);
      assert.equal(codexActivate.host.activeProviderId, 'prov-host-codex');

      const allStatus = await service.getHostsStatus(origin);
      const codexHost = allStatus.hosts.find((h) => h.id === 'codex')!;
      const agyHost = allStatus.hosts.find((h) => h.id === 'antigravity')!;
      const claudeHost = allStatus.hosts.find((h) => h.id === 'claude_code')!;
      assert.equal(codexHost.boundInRouter, true);
      assert.equal(agyHost.ready, true);
      assert.equal(agyHost.boundInRouter, false);
      assert.equal(claudeHost.ready, true);
      assert.equal(claudeHost.boundInRouter, false);
    } finally {
      service.closeAllSessions();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close();
      await fs.rm(isolatedRoot, { recursive: true, force: true });
      if (prevMcpJson === null) {
        await fs.rm(mcpJsonPath, { force: true }).catch(() => undefined);
      } else {
        await fs.writeFile(mcpJsonPath, prevMcpJson, 'utf8');
      }
      if (prevKey === undefined) {
        delete process.env.GEMINI_API_KEY;
      } else {
        process.env.GEMINI_API_KEY = prevKey;
      }
    }
  });

  it('10. synchronizes Sidekick active model badge and PluginConnectModal active tab with modelStatus', async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'AIzaSy-test-sync-key';

    const appInstance = await createApp({
      inMemory: true,
      dataDir: path.join(os.tmpdir(), `fn-mcp-6-${process.pid}`),
      enableFrontend: false,
      seedOnBoot: false,
    });

    try {
      const studioState = createInitialStudioState();
      const graph = deriveKnowledgeGraph(studioState, true);

      // 1. Activate Antigravity engine -> Sidekick badge immediately reflects Antigravity · gemini-4-hydrogen
      const agyStatus = await appInstance.modelRouter.upsertProviderProfile({
        id: 'prov-host-agy-gemini',
        kind: 'gemini_api',
        label: 'Google Antigravity (Gemini)',
        defaultModel: 'gemini-4-hydrogen',
        enabled: true,
        bindSlots: {
          multimodal_ingest: 'gemini-3.1-flash-lite',
          fast_extract: 'gemini-3.1-flash-lite',
          deep_reasoning: 'gemini-4-hydrogen',
          embedding: 'gemini-embedding-2',
        },
      });

      const agySummary = formatActiveEngineSummary(agyStatus, 'zh');
      assert.equal(agySummary.shortLabel, 'Antigravity · gemini-4-hydrogen');

      const railAgyHtml = renderToStaticMarkup(
        React.createElement(AgentRail, {
          stage: 'sources',
          contextLabel: '01 线索整理',
          messages: studioState.agentMessages,
          graph,
          open: true,
          workingState: null,
          recentPageUpdate: null,
          modelStatus: agyStatus,
          modelSetupOpen: false,
          onOpenModelSetup: () => {},
          onToggleOpen: () => {},
          onSendMessage: () => {},
          onTriggerAction: () => {},
          onTraceGraphItem: () => {},
          onTriggerGapAction: () => {},
        }),
      );
      assert.match(railAgyHtml, /data-testid="sidekick-active-model-badge"/);
      assert.match(railAgyHtml, /Antigravity · gemini-4-hydrogen/);

      // Re-opening PluginConnectModal with Antigravity bound pre-selects Agent mode & Antigravity tab
      const modalAgyHtml = renderToStaticMarkup(
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: () => {},
          modelStatus: agyStatus,
        }),
      );
      assert.match(modalAgyHtml, /data-testid="plugin-host-panel-antigravity"/);

      // 2. Switch to DeepSeek -> Sidekick badge immediately reflects DeepSeek · deepseek-reasoner
      const dsStatus = await appInstance.modelRouter.upsertProviderProfile({
        id: 'prov-host-deepseek',
        kind: 'openai_compatible',
        label: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-test-ds-key',
        defaultModel: 'deepseek-reasoner',
        enabled: true,
        bindSlots: {
          fast_extract: 'deepseek-reasoner',
          deep_reasoning: 'deepseek-reasoner',
        },
      });
      const dsSummary = formatActiveEngineSummary(dsStatus, 'zh');
      assert.equal(dsSummary.shortLabel, 'DeepSeek · deepseek-reasoner');
    } finally {
      await appInstance.close();
      if (prevKey === undefined) {
        delete process.env.GEMINI_API_KEY;
      } else {
        process.env.GEMINI_API_KEY = prevKey;
      }
    }
  });
});

