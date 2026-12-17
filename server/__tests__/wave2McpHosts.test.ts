import assert from 'node:assert/strict';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { eq } from 'drizzle-orm';
import { createApp } from '../app';
import * as dbSchema from '../db/schema';
import type {
  HostAgentLiveState,
  HostLoginResponse,
  HostSetupResponse,
  HostsStatusResponse,
  PluginInstallGuide,
} from '../mcp/hostConfigs';
import {
  probeExplicitFieldnotesUrl,
  startFieldnotesMcpStdio,
} from '../mcp/fieldnotesMcpRuntime';
import { createHostSetupService } from '../mcp/hostSetupService';
import {
  createMcpFrameParser,
  encodeMcpFrame,
  type ParsedMcpFrame,
} from '../mcp/mcpStdioFraming';
import type { HealthResponse } from '../../src/domain/apiTypes';
import { getAntigravityAcpStatus } from '../providers/antigravityAcpProvider';
import { detectCliHarness } from '../providers/cliHarnessRegistry';
import { resolvePackageRoot } from '../runtimePaths';

const REPO_ROOT = resolvePackageRoot(import.meta.url);

async function listTreeRelative(dir: string, prefix = ''): Promise<string[]> {
  if (!fsSync.existsSync(dir)) return [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    out.push(rel);
    if (entry.isDirectory()) {
      out.push(...(await listTreeRelative(path.join(dir, entry.name), rel)));
    }
  }
  return out.sort();
}

async function createExecutableStub(
  filePath: string,
  scriptBody: string,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `#!/usr/bin/env sh\n${scriptBody}\n`, {
    encoding: 'utf8',
    mode: 0o755,
  });
  await fs.chmod(filePath, 0o755);
}

describe('Wave 2 MCP Hosts & Discovery (W2-03, W2-04, W2-05, W2-06)', () => {
  it('W2-05 [B11]: GET /api/mcp/hosts/status, /:hostId/status, and /install-guide are 100% read-only with zero disk or DB mutations, and setupHost(activateInRouter=false) never binds router', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-w2-ro-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeData = path.join(tmpRoot, 'data');
    const fakeScratch = path.join(tmpRoot, 'scratch');
    const fakeBin = path.join(tmpRoot, 'bin');
    const fakeAppRoot = path.join(tmpRoot, 'packaged-app');
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(fakeData, { recursive: true });
    await fs.mkdir(path.join(fakeAppRoot, 'dist-cli'), { recursive: true });
    await fs.mkdir(path.join(fakeAppRoot, 'skills', 'fieldnotes'), {
      recursive: true,
    });
    await fs.mkdir(path.join(fakeAppRoot, 'server'), { recursive: true });
    await fs.copyFile(
      path.join(REPO_ROOT, 'package.json'),
      path.join(fakeAppRoot, 'package.json'),
    );
    await fs.copyFile(
      path.join(REPO_ROOT, 'skills', 'fieldnotes', 'SKILL.md'),
      path.join(fakeAppRoot, 'skills', 'fieldnotes', 'SKILL.md'),
    );
    await fs.symlink(
      path.join(REPO_ROOT, 'node_modules'),
      path.join(fakeAppRoot, 'node_modules'),
    );
    await fs.symlink(
      path.join(REPO_ROOT, 'server', 'skills'),
      path.join(fakeAppRoot, 'server', 'skills'),
    );
    const buildCliMod = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'scripts', 'build-cli.mjs')).href
    )) as { buildCliArtifacts(opts?: { outDir?: string }): Promise<string[]> };
    await buildCliMod.buildCliArtifacts({
      outDir: path.join(fakeAppRoot, 'dist-cli'),
    });

    const fakeClaudeBin = path.join(fakeBin, 'claude');
    await createExecutableStub(
      fakeClaudeBin,
      [
        'if [ "$1" = "--version" ]; then echo "2.1.0 (Claude Code)"; exit 0; fi',
        'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo \'{"loggedIn":true,"authMethod":"claude.ai"}\'; exit 0; fi',
        'exit 0',
      ].join('\n'),
    );

    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
      claudePath: fakeClaudeBin,
      env: {
        HOME: fakeHome,
        FIELDNOTES_DATA_DIR: fakeData,
        FIELDNOTES_CLAUDE_PATH: fakeClaudeBin,
        FIELDNOTES_APP_ROOT: fakeAppRoot,
        FIELDNOTES_DESKTOP_PACKAGED: '1',
        FIELDNOTES_ELECTRON_EXEC_PATH: process.execPath,
      },
    });
    const httpServer = http.createServer(appInstance.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    t.after(async () => {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close().catch(() => undefined);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    // 1. Call all GET inspection endpoints
    const allStatusRes = await fetch(`${origin}/api/mcp/hosts/status`);
    assert.equal(allStatusRes.status, 200);
    const allStatus = (await allStatusRes.json()) as HostsStatusResponse;
    assert.equal(allStatus.hosts.length, 6);

    for (const host of allStatus.hosts) {
      const singleRes = await fetch(`${origin}/api/mcp/hosts/${host.id}/status`);
      assert.equal(singleRes.status, 200);
      const singleBody = (await singleRes.json()) as { host: HostAgentLiveState };
      assert.equal(singleBody.host.pluginConfigured, false);
      assert.equal(singleBody.host.boundInRouter, false);
      assert.equal(singleBody.host.mcpHandshakeVerified, false);
      assert.equal(singleBody.host.verifiedAt ?? null, null);
      assert.equal(singleBody.host.restartHint ?? null, null);
    }

    const guideRes = await fetch(`${origin}/api/mcp/install-guide`);
    assert.equal(guideRes.status, 200);
    const guide = (await guideRes.json()) as PluginInstallGuide;
    assert.ok(guide.pasteUrlAgentPrompt.length > 0);

    // 2. Assert ZERO home config files, ZERO launchers, ZERO ledgers, ZERO scratch/DB rows created
    assert.deepEqual(await listTreeRelative(fakeHome), []);
    assert.equal(
      fsSync.existsSync(path.join(fakeData, 'mcp-launchers')),
      false,
      'GET must not create mcp-launchers',
    );
    assert.equal(
      fsSync.existsSync(path.join(fakeData, 'mcp-host-handshakes.json')),
      false,
      'GET must not create mcp-host-handshakes.json',
    );
    assert.equal(
      fsSync.existsSync(path.join(fakeData, 'mcp-host-api-auth.json')),
      false,
      'GET must not create mcp-host-api-auth.json',
    );

    const modelStatusBefore = await appInstance.modelRouter.getOnboardingStatus();
    assert.equal(modelStatusBefore.providers.length, 0);
    assert.equal(modelStatusBefore.configured, false);

    // 3. setupHost with activateInRouter: false MUST NOT silently bind even when CLI is logged in & modelStatus is unconfigured!
    const setupNoBindRes = await fetch(
      `${origin}/api/mcp/hosts/claude_code/setup`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          autoInstallCli: false,
          activateInRouter: false,
        }),
      },
    );
    assert.equal(setupNoBindRes.status, 200);
    const setupNoBind = (await setupNoBindRes.json()) as HostSetupResponse;
    assert.equal(setupNoBind.ok, true);
    assert.equal(setupNoBind.boundInRouter, false);
    assert.equal(setupNoBind.providerId ?? null, null);
    assert.equal(setupNoBind.host.cliLoggedIn, true);
    assert.equal(setupNoBind.host.boundInRouter, false);

    const modelStatusAfterSetup =
      await appInstance.modelRouter.getOnboardingStatus();
    assert.equal(modelStatusAfterSetup.providers.length, 0);
    assert.equal(modelStatusAfterSetup.slots.fast_extract.providerId, null);
    assert.equal(modelStatusAfterSetup.slots.deep_reasoning.providerId, null);
  });

  it('W2-05 [A01-A04]: marks cindy and cursor as MCP-only, never binds router or sets loggedIn=true, and exposes verifiedAt/mcpHandshakeVerified/restartHint without "Account auth active"', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-w2-mcponly-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeData = path.join(tmpRoot, 'data');
    const fakeScratch = path.join(tmpRoot, 'scratch');
    await fs.mkdir(fakeHome, { recursive: true });

    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
      env: {
        HOME: fakeHome,
        FIELDNOTES_DATA_DIR: fakeData,
      },
    });
    const httpServer = http.createServer(appInstance.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    t.after(async () => {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close().catch(() => undefined);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    // Seed an active OpenAI-compatible router engine that MUST NOT be overwritten by Cindy/Cursor setup
    await appInstance.modelRouter.upsertProviderProfile({
      id: 'prov-existing-openai',
      kind: 'openai_compatible',
      label: 'Existing Working Engine',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'test-fixture-token-existing',
      defaultModel: 'gpt-4o-mini',
      enabled: true,
      bindSlots: {
        fast_extract: 'gpt-4o-mini',
        deep_reasoning: 'gpt-4o-mini',
      },
    });

    const statusRes = await fetch(`${origin}/api/mcp/hosts/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = (await statusRes.json()) as HostsStatusResponse;

    for (const host of statusBody.hosts) {
      if (host.id === 'cindy' || host.id === 'cursor') {
        assert.equal(host.supportsRouterBinding, false);
        assert.equal(host.supportsAccountLogin, false);
      } else {
        assert.equal(host.supportsRouterBinding, true);
        assert.equal(host.supportsAccountLogin, true);
      }
      assert.equal(
        /Account auth active/i.test(`${host.statusLabel} ${host.detailMessage}`),
        false,
      );
    }

    for (const mcpOnlyHost of ['cindy', 'cursor'] as const) {
      const setupRes = await fetch(
        `${origin}/api/mcp/hosts/${mcpOnlyHost}/setup`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            autoInstallCli: false,
            activateInRouter: true,
          }),
        },
      );
      assert.equal(setupRes.status, 200);
      const setupBody = (await setupRes.json()) as HostSetupResponse;
      assert.equal(setupBody.ok, true);
      assert.equal(setupBody.handshakeVerified, true);
      assert.equal(setupBody.boundInRouter, false);
      assert.equal(setupBody.providerId ?? null, null);
      assert.ok(setupBody.verifiedAt);
      assert.equal(setupBody.host.supportsRouterBinding, false);
      assert.equal(setupBody.host.supportsAccountLogin, false);
      assert.equal(setupBody.host.loggedIn, false);
      assert.equal(setupBody.host.cliLoggedIn, false);
      assert.equal(setupBody.host.apiVerified, false);
      assert.equal(setupBody.host.boundInRouter, false);
      assert.equal(setupBody.host.activeProviderId ?? null, null);
      assert.equal(setupBody.host.mcpHandshakeVerified, true);
      assert.equal(setupBody.host.verifiedAt, setupBody.verifiedAt);
      assert.ok(setupBody.host.restartHint && setupBody.host.restartHint.length > 5);
      assert.equal(
        /Account auth active|当前引擎/i.test(
          `${setupBody.host.statusLabel} ${setupBody.host.detailMessage}`,
        ),
        false,
      );

      // Even calling loginHost on cindy/cursor must never touch router or claim loggedIn=true
      const loginRes = await fetch(
        `${origin}/api/mcp/hosts/${mcpOnlyHost}/login`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'device' }),
        },
      );
      assert.equal(loginRes.status, 200);
      const loginBody = (await loginRes.json()) as HostLoginResponse;
      assert.equal(loginBody.boundInRouter, false);
      assert.equal(loginBody.providerId ?? null, null);
      assert.equal(loginBody.host.loggedIn, false);
    }

    // Active router bindings remained strictly intact
    const modelAfter = await appInstance.modelRouter.getOnboardingStatus();
    assert.equal(modelAfter.slots.fast_extract.providerId, 'prov-existing-openai');
    assert.equal(modelAfter.slots.deep_reasoning.providerId, 'prov-existing-openai');
  });

  it('W2-05 [B23]: claude_code CLI-only activation creates/reuses prov-host-claude-cli (kind=claude_cli), binds fast_extract + deep_reasoning, and reads back boundInRouter=true', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-w2-claude-cli-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeData = path.join(tmpRoot, 'data');
    const fakeScratch = path.join(tmpRoot, 'scratch');
    const fakeBin = path.join(tmpRoot, 'bin');
    await fs.mkdir(fakeHome, { recursive: true });

    const fakeClaudeBin = path.join(fakeBin, 'claude');
    await createExecutableStub(
      fakeClaudeBin,
      [
        'if [ "$1" = "--version" ]; then echo "2.2.0 (Claude Code)"; exit 0; fi',
        'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo \'{"loggedIn":true,"authMethod":"claude.ai"}\'; exit 0; fi',
        'exit 0',
      ].join('\n'),
    );

    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
      claudePath: fakeClaudeBin,
      env: {
        HOME: fakeHome,
        FIELDNOTES_DATA_DIR: fakeData,
        FIELDNOTES_CLAUDE_PATH: fakeClaudeBin,
      },
    });
    const httpServer = http.createServer(appInstance.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    t.after(async () => {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close().catch(() => undefined);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    const activateRes = await fetch(
      `${origin}/api/mcp/hosts/claude_code/setup`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoInstallCli: false, activateInRouter: true }),
      },
    );
    assert.equal(activateRes.status, 200);
    const activateBody = (await activateRes.json()) as HostSetupResponse;
    assert.equal(activateBody.ok, true);
    assert.equal(activateBody.boundInRouter, true);
    assert.equal(activateBody.providerId, 'prov-host-claude-cli');
    assert.equal(activateBody.host.boundInRouter, true);
    assert.equal(activateBody.host.activeProviderId, 'prov-host-claude-cli');
    assert.equal(activateBody.host.cliLoggedIn, true);
    assert.equal(activateBody.host.apiVerified, false);

    // Re-running activation reuses prov-host-claude-cli without creating duplicate rows
    const secondRes = await fetch(
      `${origin}/api/mcp/hosts/claude_code/login`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'device' }),
      },
    );
    assert.equal(secondRes.status, 200);
    const secondBody = (await secondRes.json()) as HostLoginResponse;
    assert.equal(secondBody.ok, true);
    assert.equal(secondBody.verified, true);
    assert.equal(secondBody.boundInRouter, true);
    assert.equal(secondBody.providerId, 'prov-host-claude-cli');

    const modelStatus = await appInstance.modelRouter.getOnboardingStatus();
    const claudeCliProviders = modelStatus.providers.filter(
      (p) => p.kind === 'claude_cli',
    );
    assert.equal(claudeCliProviders.length, 1);
    assert.equal(claudeCliProviders[0]!.id, 'prov-host-claude-cli');
    assert.equal(modelStatus.slots.fast_extract.providerId, 'prov-host-claude-cli');
    assert.equal(modelStatus.slots.fast_extract.configured, true);
    assert.equal(modelStatus.slots.deep_reasoning.providerId, 'prov-host-claude-cli');
    assert.equal(modelStatus.slots.deep_reasoning.configured, true);
  });

  it('W2-05 [B22]: exact providerId / (kind, normalizedOrigin) matching prevents older CLI or unrelated URL profiles from masking new API key logins', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-w2-b22-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeData = path.join(tmpRoot, 'data');
    const fakeScratch = path.join(tmpRoot, 'scratch');
    const fakeBin = path.join(tmpRoot, 'bin');
    await fs.mkdir(fakeHome, { recursive: true });

    const fakeClaudeBin = path.join(fakeBin, 'claude');
    await createExecutableStub(
      fakeClaudeBin,
      [
        'if [ "$1" = "--version" ]; then echo "2.2.0 (Claude Code)"; exit 0; fi',
        'if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo \'{"loggedIn":true,"authMethod":"claude.ai"}\'; exit 0; fi',
        'exit 0',
      ].join('\n'),
    );

    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
      claudePath: fakeClaudeBin,
      env: {
        HOME: fakeHome,
        FIELDNOTES_DATA_DIR: fakeData,
        FIELDNOTES_CLAUDE_PATH: fakeClaudeBin,
      },
    });
    const httpServer = http.createServer(appInstance.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    // Proxy modelRouter to verify synthetic tokens cleanly without real external network calls
    const mockRouter: typeof appInstance.modelRouter = Object.assign(
      Object.create(Object.getPrototypeOf(appInstance.modelRouter)),
      appInstance.modelRouter,
      {
        async testProviderConnection(
          req: Parameters<typeof appInstance.modelRouter.testProviderConnection>[0],
        ) {
          if (
            req.apiKey === 'test-fixture-token-deepseek' ||
            req.apiKey === 'test-fixture-token-claude'
          ) {
            return {
              ok: true,
              latencyMs: 10,
              message: 'Verified fixture credential',
            };
          }
          return {
            ok: false,
            latencyMs: 5,
            message: '401 Unauthorized',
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
      modelRouter: mockRouter,
      env: {
        HOME: fakeHome,
        FIELDNOTES_DATA_DIR: fakeData,
        FIELDNOTES_CLAUDE_PATH: fakeClaudeBin,
      },
    });

    t.after(async () => {
      service.closeAllSessions();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close().catch(() => undefined);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    // Seed older CLI profiles & unrelated URL profile whose query string mentions deepseek.com / anthropic
    await appInstance.modelRouter.upsertProviderProfile({
      id: 'prov-host-claude-cli',
      kind: 'claude_cli',
      label: 'Claude Code CLI',
      defaultModel: 'default',
      enabled: true,
    });
    await appInstance.modelRouter.upsertProviderProfile({
      id: 'prov-host-dsh-cli',
      kind: 'dsh_cli',
      label: 'DeepSeek Harness',
      defaultModel: 'default',
      enabled: true,
    });
    await appInstance.modelRouter.upsertProviderProfile({
      id: 'prov-unrelated-query',
      kind: 'openai_compatible',
      label: 'My OpenAI DeepSeek Anthropic Proxy',
      baseUrl: 'https://unrelated.example.invalid/v1?ref=deepseek.com&openai.com',
      apiKey: 'test-fixture-token-unrelated',
      defaultModel: 'custom-model',
      enabled: true,
    });

    // Before DeepSeek login: unrelated query-string profile MUST NOT falsely mark deepseek_harness loggedIn
    const preStatus = await service.getHostsStatus(origin);
    const preDs = preStatus.hosts.find((h) => h.id === 'deepseek_harness')!;
    assert.equal(preDs.loggedIn, false);
    assert.equal(preDs.apiVerified, false);

    // 1. Login DeepSeek via API key -> older dsh_cli / DeepSeek Harness label MUST NOT mask prov-host-deepseek
    const dsLogin = await service.loginHost('deepseek_harness', origin, {
      mode: 'api_key',
      apiKey: 'test-fixture-token-deepseek',
      modelId: 'deepseek-chat',
    });
    assert.equal(dsLogin.ok, true);
    assert.equal(dsLogin.verified, true);
    assert.equal(dsLogin.providerId, 'prov-host-deepseek');
    assert.equal(dsLogin.apiVerified, true);
    assert.equal(dsLogin.host.boundInRouter, true);
    assert.equal(dsLogin.host.activeProviderId, 'prov-host-deepseek');
    assert.equal(dsLogin.host.apiVerified, true);

    // 2. Login Claude Code via API key -> older prov-host-claude-cli MUST NOT mask prov-host-claude
    const claudeApiLogin = await service.loginHost('claude_code', origin, {
      mode: 'api_key',
      apiKey: 'test-fixture-token-claude',
      modelId: 'claude-sonnet-4-20250514',
    });
    assert.equal(claudeApiLogin.ok, true);
    assert.equal(claudeApiLogin.verified, true);
    assert.equal(claudeApiLogin.providerId, 'prov-host-claude');
    assert.equal(claudeApiLogin.apiVerified, true);
    assert.equal(claudeApiLogin.host.boundInRouter, true);
    assert.equal(claudeApiLogin.host.activeProviderId, 'prov-host-claude');
    assert.equal(claudeApiLogin.host.cliLoggedIn, true);
    assert.equal(claudeApiLogin.host.apiVerified, true);
  });

  it('W2-03 [B10]: rejects invalid API keys BEFORE saving/binding across deepseek_harness, claude_code, antigravity, and codex, preserving active working bindings', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-w2-b10-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeData = path.join(tmpRoot, 'data');
    const fakeScratch = path.join(tmpRoot, 'scratch');
    const fakeBin = path.join(tmpRoot, 'bin');
    await fs.mkdir(fakeHome, { recursive: true });

    const codexLoginMarker = path.join(tmpRoot, 'codex-with-api-key-called');
    const fakeCodexBin = path.join(fakeBin, 'codex');
    await createExecutableStub(
      fakeCodexBin,
      [
        'if [ "$1" = "login" ] && [ "$2" = "--with-api-key" ]; then touch "' +
          codexLoginMarker +
          '"; exit 0; fi',
        'if [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "not logged in"; exit 1; fi',
        'exit 0',
      ].join('\n'),
    );

    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
      codexPath: fakeCodexBin,
      env: {
        HOME: fakeHome,
        FIELDNOTES_DATA_DIR: fakeData,
        FIELDNOTES_CODEX_PATH: fakeCodexBin,
      },
    });
    const httpServer = http.createServer(appInstance.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    t.after(async () => {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close().catch(() => undefined);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    // Seed active working bindings that MUST remain untouched after failed logins
    await appInstance.modelRouter.upsertProviderProfile({
      id: 'prov-working-primary',
      kind: 'openai_compatible',
      label: 'Working Primary Engine',
      baseUrl: 'https://working.example.invalid/v1',
      apiKey: 'test-fixture-token-working',
      defaultModel: 'working-model-v1',
      enabled: true,
      bindSlots: {
        fast_extract: 'working-model-v1',
        deep_reasoning: 'working-model-v1',
      },
    });

    const recordedTestCalls: Array<{
      kind?: string;
      baseUrl?: string | null;
      apiKey?: string | null;
      authMode?: string;
      exactModelRequired?: boolean;
      modelId?: string | null;
    }> = [];
    appInstance.modelRouter.testProviderConnection = async (req) => {
      recordedTestCalls.push({
        kind: req.kind,
        baseUrl: req.baseUrl,
        apiKey: req.apiKey,
        authMode: req.authMode,
        exactModelRequired: req.exactModelRequired,
        modelId: req.modelId,
      });
      return {
        ok: false,
        latencyMs: 9,
        message: '401 Unauthorized: Invalid API key provided',
        errorKind: 'auth_failed',
      };
    };

    for (const hostId of [
      'deepseek_harness',
      'claude_code',
      'antigravity',
      'codex',
    ] as const) {
      const loginRes = await fetch(`${origin}/api/mcp/hosts/${hostId}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'api_key',
          apiKey: 'test-fixture-invalid-credential',
          modelId:
            hostId === 'antigravity'
              ? 'gemini-3.1-flash-lite'
              : hostId === 'deepseek_harness'
                ? 'deepseek-chat'
                : hostId === 'claude_code'
                  ? 'claude-sonnet-4-20250514'
                  : 'gpt-4o',
        }),
      });

      assert.equal(
        loginRes.status,
        401,
        `Expected 401 HTTP status on unauthorized ${hostId} login`,
      );
      const body = (await loginRes.json()) as HostLoginResponse;
      assert.equal(body.ok, false);
      assert.equal(body.verified, false);
      assert.equal(body.boundInRouter, false);
      assert.equal(body.apiVerified, false);
      assert.equal(body.providerId ?? null, null);
      assert.equal(typeof body.mcpHandshakeVerified, 'boolean');
      assert.ok(body.message.length > 0);
    }

    assert.equal(
      recordedTestCalls.length,
      4,
      'All 4 hosts must call modelRouter.testProviderConnection BEFORE saving or returning',
    );
    for (const call of recordedTestCalls) {
      assert.equal(call.authMode, 'replace');
      assert.equal(call.exactModelRequired, true);
      assert.equal(call.apiKey, 'test-fixture-invalid-credential');
    }
    assert.equal(
      fsSync.existsSync(codexLoginMarker),
      false,
      'codex login --with-api-key must NEVER run when API verification fails',
    );

    // Existing working bindings and provider list MUST be 100% preserved!
    const afterStatus = await appInstance.modelRouter.getOnboardingStatus();
    assert.equal(afterStatus.providers.length, 1);
    assert.equal(afterStatus.providers[0]!.id, 'prov-working-primary');
    assert.equal(afterStatus.slots.fast_extract.providerId, 'prov-working-primary');
    assert.equal(afterStatus.slots.deep_reasoning.providerId, 'prov-working-primary');
  });

  it('W2-04 & W2-06 [B06, B27]: GET /api/mcp/install-guide returns real pasteUrlAgentPrompt, and stdio MCP initialize / tools/list / list_projects finish rapidly without stalling', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-w2-fast-mcp-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeData = path.join(tmpRoot, 'data');
    const fakeScratch = path.join(tmpRoot, 'scratch');
    await fs.mkdir(fakeHome, { recursive: true });

    // Simulated slow local deploy /models server (> 2.2s delay)
    const slowLocalModelsServer = http.createServer((_req, res) => {
      const timer = setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'qwen-local-slow' }] }));
      }, 2_400);
      timer.unref();
    });
    await new Promise<void>((r) => slowLocalModelsServer.listen(0, '127.0.0.1', r));
    const slowLocalUrl = `http://127.0.0.1:${(slowLocalModelsServer.address() as AddressInfo).port}/v1`;

    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
      env: {
        HOME: fakeHome,
        FIELDNOTES_DATA_DIR: fakeData,
        FIELDNOTES_LOCAL_DEPLOY_URL: slowLocalUrl,
      },
    });

    // Track /api/health calls on a wrapper server to verify caching + <50ms discovery handling
    let healthCallCount = 0;
    const fastBridgeServer = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        healthCallCount += 1;
      }
      appInstance.app(req, res);
    });
    await new Promise<void>((r) => fastBridgeServer.listen(0, '127.0.0.1', r));
    const port = (fastBridgeServer.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    const localhostOrigin = `http://localhost:${port}`;

    t.after(async () => {
      await new Promise<void>((resolve) => {
        fastBridgeServer.close(() => resolve());
        fastBridgeServer.closeAllConnections?.();
      });
      await new Promise<void>((resolve) => {
        slowLocalModelsServer.close(() => resolve());
        slowLocalModelsServer.closeAllConnections?.();
      });
      await appInstance.close().catch(() => undefined);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    // W2-06 [B27]: Verify GET /api/mcp/install-guide returns complete pasteUrlAgentPrompt (NOT bare repo URL)
    const guideRes = await fetch(`${origin}/api/mcp/install-guide`);
    assert.equal(guideRes.status, 200);
    const guide = (await guideRes.json()) as PluginInstallGuide;
    assert.notEqual(
      guide.pasteUrlAgentPrompt.trim(),
      'https://github.com/archiejc/Fieldnotes-Agents',
    );
    assert.match(guide.pasteUrlAgentPrompt, /fieldnotes-mcp/i);
    assert.match(guide.pasteUrlAgentPrompt, /SKILL\.md/);

    // W2-04 [B06]: Verify probeExplicitFieldnotesUrl handles localhost / 127.0.0.1 fast without sequential timeout stall
    const probeStarted = Date.now();
    const probed = await probeExplicitFieldnotesUrl(localhostOrigin, {
      timeoutMs: 800,
    });
    const probeElapsed = Date.now() - probeStarted;
    assert.equal(probed.ok, true);
    assert.equal(probed.mcpUrl.endsWith('/api/mcp'), true);
    assert.ok(
      probeElapsed < 1_000,
      `Expected probeExplicitFieldnotesUrl < 1000ms, took ${probeElapsed}ms`,
    );

    // Run full MCP stdio exchange: initialize -> notifications/initialized -> tools/list -> fieldnotes_list_projects
    healthCallCount = 0;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const frames: ParsedMcpFrame[] = [];
    const parser = createMcpFrameParser((f) => frames.push(f));
    stdout.on('data', (chunk: Buffer) => parser.push(chunk));

    const runtimePromise = startFieldnotesMcpStdio({
      stdin,
      stdout,
      exitOnEnd: false,
      autoStart: false,
      env: {
        ...process.env,
        HOME: fakeHome,
        FIELDNOTES_DATA_DIR: fakeData,
        FIELDNOTES_URL: origin,
        FIELDNOTES_AUTO_START: 'false',
      },
    });

    const rpcStarted = Date.now();
    stdin.write(
      encodeMcpFrame(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            clientInfo: { name: 'wave2-test', version: '1.0.0' },
          },
        },
        'ndjson',
      ),
    );
    stdin.write(
      encodeMcpFrame(
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        'ndjson',
      ),
    );
    stdin.write(
      encodeMcpFrame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, 'ndjson'),
    );
    stdin.write(
      encodeMcpFrame(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'fieldnotes_list_projects', arguments: {} },
        },
        'ndjson',
      ),
    );
    stdin.end();

    await runtimePromise;
    parser.flush();
    const rpcElapsed = Date.now() - rpcStarted;

    assert.equal(frames.length, 3);
    assert.equal((frames[0]!.payload as { id: number }).id, 1);
    assert.equal((frames[1]!.payload as { id: number }).id, 2);
    assert.equal((frames[2]!.payload as { id: number }).id, 3);
    assert.equal(
      healthCallCount,
      1,
      'Subsequent MCP calls must reuse verified external MCP URL instead of re-probing /api/health',
    );
    assert.ok(
      rpcElapsed < 1_500,
      `MCP initialize + tools/list + list_projects must not stall on 2.4s local /models (took ${rpcElapsed}ms)`,
    );
  });

  it('W2-05 [F09]: hostSetupService CLI probes require positive auth signals across Codex, Claude Code, and Antigravity', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-w2-f09-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeData = path.join(tmpRoot, 'data');
    const fakeScratch = path.join(tmpRoot, 'scratch');
    const fakeBin = path.join(tmpRoot, 'bin');
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(fakeBin, { recursive: true });

    const fakeCodexBin = path.join(fakeBin, 'codex');
    const fakeClaudeBin = path.join(fakeBin, 'claude');
    const fakeAgyBin = path.join(fakeBin, 'agy');
    await createExecutableStub(fakeCodexBin, 'exit 0');
    await createExecutableStub(fakeClaudeBin, 'exit 0');
    await createExecutableStub(fakeAgyBin, 'exit 0');

    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
    });
    const httpServer = http.createServer(appInstance.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    let probeMode:
      | 'usage_exit_0'
      | 'empty_exit_0'
      | 'json_logged_in_false'
      | 'json_authenticated_false'
      | 'noise_exit_0'
      | 'valid_auth' = 'usage_exit_0';

    const service = createHostSetupService({
      repoRoot: REPO_ROOT,
      baseDataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
      modelRouter: appInstance.modelRouter,
      verifyMcpHandshake: false,
      env: {
        HOME: fakeHome,
        FIELDNOTES_DATA_DIR: fakeData,
        FIELDNOTES_CODEX_PATH: fakeCodexBin,
        FIELDNOTES_CLAUDE_PATH: fakeClaudeBin,
        FIELDNOTES_AGY_PATH: fakeAgyBin,
      },
      execRunner: async (bin, args) => {
        if (args[0] === '--version') {
          return { ok: true, code: 0, stdout: '2.2.0', stderr: '' };
        }
        const isCodex = bin.includes('codex') && args[0] === 'login' && args[1] === 'status';
        const isClaude = bin.includes('claude') && args[0] === 'auth' && args[1] === 'status';
        const isAgy = bin.includes('agy') && args[0] === 'acp' && args[1] === '--help';
        if (!isCodex && !isClaude && !isAgy) {
          return { ok: false, code: 1, stdout: '', stderr: 'unexpected args' };
        }
        if (probeMode === 'usage_exit_0') {
          return {
            ok: true,
            code: 0,
            stdout: isCodex
              ? 'Usage: codex [OPTIONS] <COMMAND>'
              : isClaude
                ? 'Usage: claude [options]\n\nOptions:\n  -h, --help'
                : 'Usage: agy acp [--login]',
            stderr: '',
          };
        }
        if (probeMode === 'empty_exit_0') {
          return { ok: true, code: 0, stdout: '   \n  ', stderr: '' };
        }
        if (probeMode === 'json_logged_in_false') {
          return { ok: true, code: 0, stdout: '{"loggedIn":false}', stderr: '' };
        }
        if (probeMode === 'json_authenticated_false') {
          return { ok: true, code: 0, stdout: '{"authenticated":false}', stderr: '' };
        }
        if (probeMode === 'noise_exit_0') {
          return {
            ok: true,
            code: 0,
            stdout: isClaude ? 'claude cli 2.2.0 ok' : 'cli status check complete',
            stderr: '',
          };
        }
        return {
          ok: true,
          code: 0,
          stdout: isCodex
            ? 'Logged in using ChatGPT'
            : isClaude
              ? '{"loggedIn":true,"authMethod":"claude.ai","analyticsDisabled":false}'
              : 'Authenticated as researcher@example.com',
          stderr: '',
        };
      },
    });

    t.after(async () => {
      service.closeAllSessions();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close().catch(() => undefined);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    // Deploy plugin configs first (without router activation) so `ready` strictly reflects auth state
    for (const hostId of ['codex', 'claude_code', 'antigravity'] as const) {
      const setupRes = await service.setupHost(hostId, origin, {
        autoInstallCli: false,
        activateInRouter: false,
      });
      assert.equal(setupRes.ok, true);
      assert.equal(setupRes.host.pluginConfigured, true);
      assert.equal(setupRes.host.handshakeVerified, true);
    }

    for (const negMode of [
      'usage_exit_0',
      'empty_exit_0',
      'json_logged_in_false',
      'json_authenticated_false',
      'noise_exit_0',
    ] as const) {
      probeMode = negMode;
      const status = await service.getHostsStatus(origin);
      for (const hostId of ['codex', 'claude_code', 'antigravity'] as const) {
        const host = status.hosts.find((h) => h.id === hostId)!;
        assert.equal(host.cliInstalled, true, `${hostId} (${negMode}) installed`);
        assert.equal(host.cliLoggedIn, false, `${hostId} (${negMode}) cliLoggedIn=false`);
        assert.equal(host.loggedIn, false, `${hostId} (${negMode}) loggedIn=false`);
        assert.equal(host.ready, false, `${hostId} (${negMode}) ready=false`);
      }
    }

    probeMode = 'valid_auth';
    const validStatus = await service.getHostsStatus(origin);
    for (const hostId of ['codex', 'claude_code', 'antigravity'] as const) {
      const host = validStatus.hosts.find((h) => h.id === hostId)!;
      assert.equal(host.cliInstalled, true, `${hostId} valid installed`);
      assert.equal(host.cliLoggedIn, true, `${hostId} valid cliLoggedIn=true`);
      assert.equal(host.loggedIn, true, `${hostId} valid loggedIn=true`);
      assert.equal(host.ready, true, `${hostId} valid ready=true`);
    }
  });

  it('W2-05 [F10]: tracks exact bound providerId across same-origin accounts (unit-first -> unit-later) and separates hasStoredKey from apiVerified', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-w2-f10-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeData = path.join(tmpRoot, 'data');
    const fakeScratch = path.join(tmpRoot, 'scratch');
    await fs.mkdir(fakeHome, { recursive: true });

    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
      env: {
        HOME: fakeHome,
        FIELDNOTES_DATA_DIR: fakeData,
        PATH: '',
      },
    });
    const httpServer = http.createServer(appInstance.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    t.after(async () => {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close().catch(() => undefined);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    // Deploy host configs so pluginConfigured & handshakeVerified are true (only auth/verification gates `ready`)
    for (const hostId of ['codex', 'claude_code', 'deepseek_harness', 'antigravity'] as const) {
      const setupRes = await fetch(`${origin}/api/mcp/hosts/${hostId}/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ autoInstallCli: false, activateInRouter: false }),
      });
      assert.equal(setupRes.status, 200);
      const setupBody = (await setupRes.json()) as HostSetupResponse;
      assert.equal(setupBody.ok, true);
      assert.equal(setupBody.host.pluginConfigured, true);
      assert.equal(setupBody.host.handshakeVerified, true);
    }

    // 1. Unverified stored key rows MUST set hasStoredKey=true, apiVerified=false, loggedIn=false, ready=false
    await appInstance.modelRouter.upsertProviderProfile({
      id: 'prov-host-codex-key',
      kind: 'openai_compatible',
      label: 'Unverified Codex Key',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'test-fixture-token-codex-unverified',
      defaultModel: 'gpt-4o',
      enabled: true,
    });
    await appInstance.modelRouter.upsertProviderProfile({
      id: 'prov-host-claude',
      kind: 'openai_compatible',
      label: 'Unverified Claude Key',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'test-fixture-token-claude-unverified',
      defaultModel: 'claude-sonnet-4-20250514',
      enabled: true,
    });
    await appInstance.modelRouter.upsertProviderProfile({
      id: 'prov-host-deepseek',
      kind: 'openai_compatible',
      label: 'Unverified DeepSeek Key',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'test-fixture-token-ds-unverified',
      defaultModel: 'deepseek-chat',
      enabled: true,
    });
    await appInstance.modelRouter.upsertProviderProfile({
      id: 'prov-host-agy-gemini',
      kind: 'gemini_api',
      label: 'Unverified Gemini Key',
      apiKey: 'test-fixture-token-agy-unverified',
      defaultModel: 'gemini-4-hydrogen',
      enabled: true,
    });

    const unverifiedStatus = (await (
      await fetch(`${origin}/api/mcp/hosts/status`)
    ).json()) as HostsStatusResponse;

    for (const hostId of ['codex', 'claude_code', 'deepseek_harness', 'antigravity'] as const) {
      const host = unverifiedStatus.hosts.find((h) => h.id === hostId)!;
      assert.equal(host.hasStoredKey, true, `${hostId} must expose hasStoredKey=true`);
      assert.equal(host.apiVerified, false, `${hostId} must keep apiVerified=false for unverified key`);
      assert.equal(host.loggedIn, false, `${hostId} must NOT mark unverified key as loggedIn=true`);
      assert.equal(host.ready, false, `${hostId} must NOT mark unverified key as ready=true`);
      assert.equal(host.matchedProfiles?.length, 1);
      assert.equal(host.matchedProfiles?.[0]?.hasApiKey, true);
      assert.equal(host.matchedProfiles?.[0]?.apiVerified, false);
      assert.equal(host.matchedProfiles?.[0]?.active, false);
      assert.equal(host.accounts?.length, 1);
    }

    // 2. Two verified same-origin accounts (unit-first, unit-later) on Codex -> switch to unit-later
    await appInstance.modelRouter.deleteProviderProfile('prov-host-codex-key');
    await appInstance.modelRouter.upsertProviderProfile({
      id: 'unit-first',
      kind: 'openai_compatible',
      label: 'OpenAI Unit First',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'test-fixture-token-unit-first',
      defaultModel: 'gpt-4o-mini',
      enabled: true,
      createNew: true,
    });
    await appInstance.modelRouter.upsertProviderProfile({
      id: 'unit-later',
      kind: 'openai_compatible',
      label: 'OpenAI Unit Later',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'test-fixture-token-unit-later',
      defaultModel: 'gpt-4o',
      enabled: true,
      createNew: true,
    });

    const verifiedNow = new Date();
    for (const id of ['unit-first', 'unit-later']) {
      await appInstance.dbCtx.db
        .update(dbSchema.providerProfiles)
        .set({ lastTestOk: true, lastTestedAt: verifiedNow })
        .where(eq(dbSchema.providerProfiles.id, id));
    }

    // Bind unit-first first
    await appInstance.modelRouter.updateSlotBindings({
      bindings: [
        { slot: 'fast_extract', providerId: 'unit-first', modelId: 'gpt-4o-mini' },
        { slot: 'deep_reasoning', providerId: 'unit-first', modelId: 'gpt-4o-mini' },
      ],
    });

    const firstBoundRes = (await (
      await fetch(`${origin}/api/mcp/hosts/status`)
    ).json()) as HostsStatusResponse;
    const codexFirst = firstBoundRes.hosts.find((h) => h.id === 'codex')!;
    assert.equal(codexFirst.activeProviderId, 'unit-first');
    assert.equal(codexFirst.boundInRouter, true);
    assert.equal(codexFirst.hasStoredKey, true);
    assert.equal(codexFirst.apiVerified, true);
    assert.equal(codexFirst.loggedIn, true);
    assert.equal(codexFirst.ready, true);
    assert.equal(codexFirst.defaultModel, 'gpt-4o-mini');
    assert.deepEqual(
      codexFirst.accounts?.map((a) => ({ id: a.id, active: a.active, apiVerified: a.apiVerified })),
      [
        { id: 'unit-first', active: true, apiVerified: true },
        { id: 'unit-later', active: false, apiVerified: true },
      ],
    );
    assert.deepEqual(codexFirst.matchedProfiles, codexFirst.accounts);

    // Switch router binding to unit-later (same origin!)
    await appInstance.modelRouter.updateSlotBindings({
      bindings: [
        { slot: 'fast_extract', providerId: 'unit-later', modelId: 'gpt-4o' },
        { slot: 'deep_reasoning', providerId: 'unit-later', modelId: 'gpt-4o' },
      ],
    });

    const laterBoundRes = (await (
      await fetch(`${origin}/api/mcp/hosts/status`)
    ).json()) as HostsStatusResponse;
    const codexLater = laterBoundRes.hosts.find((h) => h.id === 'codex')!;
    assert.equal(codexLater.activeProviderId, 'unit-later');
    assert.equal(codexLater.boundInRouter, true);
    assert.equal(codexLater.hasStoredKey, true);
    assert.equal(codexLater.apiVerified, true);
    assert.equal(codexLater.loggedIn, true);
    assert.equal(codexLater.ready, true);
    assert.equal(codexLater.defaultModel, 'gpt-4o');
    assert.deepEqual(
      codexLater.accounts?.map((a) => ({ id: a.id, active: a.active, apiVerified: a.apiVerified })),
      [
        { id: 'unit-first', active: false, apiVerified: true },
        { id: 'unit-later', active: true, apiVerified: true },
      ],
    );
    assert.deepEqual(codexLater.matchedProfiles, codexLater.accounts);
    assert.equal(codexLater.accounts?.filter((a) => a.active).length, 1);
    assert.equal(codexLater.matchedProfiles?.filter((m) => m.active).length, 1);

    // 3. If unit-later becomes unverified (lastTestOk=null) while active, host must report apiVerified=false & loggedIn=false
    await appInstance.dbCtx.db
      .update(dbSchema.providerProfiles)
      .set({ lastTestOk: null, lastTestedAt: null })
      .where(eq(dbSchema.providerProfiles.id, 'unit-later'));
    // Force router cache refresh via harmless updateSlotBindings
    await appInstance.modelRouter.updateSlotBindings({
      bindings: [
        { slot: 'fast_extract', providerId: 'unit-later', modelId: 'gpt-4o' },
        { slot: 'deep_reasoning', providerId: 'unit-later', modelId: 'gpt-4o' },
      ],
    });

    const unverifiedLaterRes = (await (
      await fetch(`${origin}/api/mcp/hosts/status`)
    ).json()) as HostsStatusResponse;
    const codexUnverifiedLater = unverifiedLaterRes.hosts.find((h) => h.id === 'codex')!;
    assert.equal(codexUnverifiedLater.activeProviderId, 'unit-later');
    assert.equal(codexUnverifiedLater.boundInRouter, true);
    assert.equal(codexUnverifiedLater.hasStoredKey, true);
    assert.equal(codexUnverifiedLater.apiVerified, false);
    assert.equal(codexUnverifiedLater.loggedIn, false);
    assert.equal(codexUnverifiedLater.ready, false);
  });

  it('W2-05 [R2-08]: stub-binary agy negative exit-0 outputs keep loggedIn=false, ready=false, and modelConfigured=false while positive agy auth status accepts login', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-w2-r208-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeData = path.join(tmpRoot, 'data');
    const fakeScratch = path.join(tmpRoot, 'scratch');
    const fakeBin = path.join(tmpRoot, 'bin');
    const missingDir = path.join(tmpRoot, 'missing-bins');
    const modeFile = path.join(tmpRoot, 'agy-mode.txt');
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.mkdir(fakeData, { recursive: true });
    await fs.mkdir(fakeBin, { recursive: true });
    await fs.writeFile(modeFile, 'help_flag_exit_0', 'utf8');

    const stubAgyBin = path.join(fakeBin, 'agy');
    await fs.writeFile(
      stubAgyBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = fs.readFileSync(process.env.R208_MODE_FILE, 'utf8').trim();
if (args[0] === '--version') {
  console.log('agy 2.4.0-stub');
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
  if (mode === 'json_logged_in_false_exit_0') { console.log('{"loggedIn":false}'); process.exit(0); }
  if (mode === 'auth_status_json_true') { console.log('{"loggedIn":true}'); process.exit(0); }
  if (mode === 'auth_status_banner') { console.log('Authenticated as researcher@example.com'); process.exit(0); }
  process.exit(0);
}
if (args[0] === 'acp') {
  if (mode === 'help_flag_exit_0') console.log('--help');
  if (mode === 'usage_exit_0') console.log('Usage: agy acp');
  if (mode === 'json_logged_in_false_exit_0') console.log('{"loggedIn":false}');
  process.exit(0);
}
process.exit(0);
`,
      { encoding: 'utf8', mode: 0o755 },
    );

    const nodeDir = path.dirname(process.execPath);
    const probeEnv: NodeJS.ProcessEnv = {
      PATH: `${fakeBin}${path.delimiter}${nodeDir}`,
      HOME: fakeHome,
      FIELDNOTES_DATA_DIR: fakeData,
      R208_MODE_FILE: modeFile,
    };

    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: true,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
      agyPath: stubAgyBin,
      codexPath: path.join(missingDir, 'codex'),
      piPath: path.join(missingDir, 'pi'),
      claudePath: path.join(missingDir, 'claude'),
      dshPath: path.join(missingDir, 'dsh'),
      env: probeEnv,
    });
    const httpServer = http.createServer(appInstance.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    t.after(async () => {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close().catch(() => undefined);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    for (const negMode of [
      'help_flag_exit_0',
      'usage_exit_0',
      'empty_exit_0',
      'json_logged_in_false_exit_0',
    ] as const) {
      await fs.writeFile(modeFile, negMode, 'utf8');

      const agyStatus = await getAntigravityAcpStatus({
        agyPath: stubAgyBin,
        scratchDir: fakeScratch,
        statusTimeoutMs: 1_500,
        env: probeEnv,
      });
      assert.equal(agyStatus.installed, true, `${negMode}: installed=true`);
      assert.equal(agyStatus.acpSupported, true, `${negMode}: acpSupported=true`);
      assert.equal(agyStatus.loggedIn, false, `${negMode}: loggedIn=false`);
      assert.equal(agyStatus.authMode, 'none', `${negMode}: authMode=none`);

      const harness = await detectCliHarness('agy', {
        agyPath: stubAgyBin,
        scratchDir: fakeScratch,
        probeTimeoutMs: 1_500,
        env: probeEnv,
      });
      assert.equal(harness.installed, true, `${negMode}: harness installed=true`);
      assert.equal(harness.loggedIn, false, `${negMode}: harness loggedIn=false`);
      assert.equal(harness.ready, false, `${negMode}: harness ready=false`);

      const onboarding = await appInstance.modelRouter.getOnboardingStatus({ refresh: true });
      assert.equal(onboarding.configured, false, `${negMode}: onboarding.configured=false`);
      assert.notEqual(onboarding.slots.fast_extract.providerId, 'cli:agy');
      assert.notEqual(onboarding.slots.deep_reasoning.providerId, 'cli:agy');
      assert.equal(onboarding.slots.fast_extract.configured, false);
      assert.equal(onboarding.slots.deep_reasoning.configured, false);

      const fastSummary = await appInstance.modelRouter.getFastHealthConfiguredSummary();
      assert.equal(fastSummary.modelConfigured, false, `${negMode}: fastSummary.modelConfigured=false`);

      const healthRes = await fetch(`${origin}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as HealthResponse;
      assert.equal(healthBody.modelConfigured, false, `${negMode}: /api/health modelConfigured=false`);
    }

    for (const posMode of ['auth_status_json_true', 'auth_status_banner'] as const) {
      await fs.writeFile(modeFile, posMode, 'utf8');

      const agyStatus = await getAntigravityAcpStatus({
        agyPath: stubAgyBin,
        scratchDir: fakeScratch,
        statusTimeoutMs: 1_500,
        env: probeEnv,
      });
      assert.equal(agyStatus.installed, true, `${posMode}: installed=true`);
      assert.equal(agyStatus.acpSupported, true, `${posMode}: acpSupported=true`);
      assert.equal(agyStatus.loggedIn, true, `${posMode}: loggedIn=true`);

      const harness = await detectCliHarness('agy', {
        agyPath: stubAgyBin,
        scratchDir: fakeScratch,
        probeTimeoutMs: 1_500,
        env: probeEnv,
      });
      assert.equal(harness.loggedIn, true, `${posMode}: harness loggedIn=true`);
      assert.equal(harness.ready, true, `${posMode}: harness ready=true`);

      const onboarding = await appInstance.modelRouter.getOnboardingStatus({ refresh: true });
      assert.equal(onboarding.configured, true, `${posMode}: onboarding.configured=true`);
      assert.equal(onboarding.slots.fast_extract.providerId, 'cli:agy');
      assert.equal(onboarding.slots.deep_reasoning.providerId, 'cli:agy');

      const fastSummary = await appInstance.modelRouter.getFastHealthConfiguredSummary();
      assert.equal(fastSummary.modelConfigured, true, `${posMode}: modelConfigured=true`);
    }
  });
});
