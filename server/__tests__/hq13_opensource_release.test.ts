import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createApp } from '../app';
import { parseFieldnotesCliMode } from '../cli/fieldnotesCli';
import { resolvePgliteDistAssetsPaths } from '../db/client';
import { createDesktopBackendController } from '../desktop/desktopLifecycle';
import {
  buildSecureWebPreferences,
  evaluateDesktopNavigation,
} from '../desktop/navigationGuard';
import { runHarnessBudgetGate } from '../harness/harnessBudgetGate';
import {
  computeDataDirHash,
  discoverActiveInstance,
  isStrictLoopbackHost,
  readInstanceRecord,
  withStartupLock,
  writeInstanceRecord,
} from '../instanceRegistry';
import { buildPluginInstallGuide } from '../mcp/hostConfigs';
import { createHostSetupService } from '../mcp/hostSetupService';
import {
  createMcpFrameParser,
  encodeMcpFrame,
  installStdoutLogGuard,
  type ParsedMcpFrame,
} from '../mcp/mcpStdioFraming';
import {
  UnsafeWindowsBatchArgumentError,
  applyEnrichedPathToEnv,
  resetLoginShellPathCacheForTesting,
  resolveCliBinaryPath,
  resolveCliSpawnTarget,
  resolveEnrichedPathDirs,
} from '../providers/cliExecutableResolver';
import {
  preferUnpackedPath,
  resolvePackageAssetPathFrom,
  resolvePackageRoot,
  resolveSkillMarkdownPath,
  toAsarUnpackedPath,
} from '../runtimePaths';
import { PluginConnectModal } from '../../src/components/PluginConnectModal';
import { SidekickModelSetupCard } from '../../src/components/SidekickModelSetupCard';
import { LocaleProvider } from '../../src/domain/i18n';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolvePackageRoot(import.meta.url);
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const MCP_CLI = path.join(REPO_ROOT, 'server', 'mcp', 'fieldnotesMcpCli.ts');

async function seedCleanHarnessFixtureRoot(rootDir: string): Promise<void> {
  await fs.mkdir(path.join(rootDir, '.agents', 'rules'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'skills', 'fieldnotes'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'plugins', 'fieldnotes-skill'), { recursive: true });
  await fs.mkdir(path.join(rootDir, '.claude', 'skills', 'fieldnotes'), { recursive: true });

  await fs.writeFile(
    path.join(rootDir, '.agents', 'rules', 'clean.md'),
    '# Clean Rule\n',
    'utf8',
  );

  const validSkill = [
    '---',
    'name: fieldnotes',
    'description: Local research companion skill',
    'stage: all',
    'triggers:',
    '  - fieldnotes',
    '---',
    '',
    '# FieldNotes Skill',
    '',
  ].join('\n');

  await fs.writeFile(
    path.join(rootDir, 'skills', 'fieldnotes', 'SKILL.md'),
    validSkill,
    'utf8',
  );
  await fs.writeFile(
    path.join(rootDir, 'plugins', 'fieldnotes-skill', 'SKILL.md'),
    validSkill,
    'utf8',
  );
  await fs.writeFile(
    path.join(rootDir, '.claude', 'skills', 'fieldnotes', 'SKILL.md'),
    validSkill,
    'utf8',
  );
}

describe('hq#13 Open-Source Desktop + Zero-tsx MCP + Cross-Platform Release Verification', () => {
  it('WP-A1: resolves package root across source, 1-level dist-cli, unpacked ASAR, all 8 skills, and PGlite WASM assets', async () => {
    const simulatedBundleUrl = pathToFileURL(
      path.join(REPO_ROOT, 'dist-cli', 'fieldnotes-mcp.mjs'),
    ).href;
    assert.equal(resolvePackageRoot(simulatedBundleUrl, {}), REPO_ROOT);

    const tmpFakePkg = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-pkg-root-'));
    try {
      await fs.writeFile(
        path.join(tmpFakePkg, 'package.json'),
        JSON.stringify({ name: 'fieldnotes', version: '0.1.0' }),
        'utf8',
      );
      await fs.mkdir(path.join(tmpFakePkg, 'dist-cli'), { recursive: true });
      await fs.mkdir(path.join(tmpFakePkg, 'app.asar.unpacked', 'skills', 'fieldnotes'), {
        recursive: true,
      });
      await fs.writeFile(
        path.join(tmpFakePkg, 'app.asar.unpacked', 'skills', 'fieldnotes', 'SKILL.md'),
        '# Unpacked',
        'utf8',
      );

      assert.equal(
        resolvePackageRoot(
          pathToFileURL(path.join(tmpFakePkg, 'dist-cli', 'fieldnotes.mjs')).href,
          {},
        ),
        tmpFakePkg,
      );

      // Explicit FIELDNOTES_APP_ROOT override
      assert.equal(
        resolvePackageRoot(undefined, { FIELDNOTES_APP_ROOT: REPO_ROOT }),
        REPO_ROOT,
      );

      // ASAR -> app.asar.unpacked resolution
      const asarFile = '/opt/FieldNotes/resources/app.asar/dist/index.html';
      const unpackedExpected = '/opt/FieldNotes/resources/app.asar.unpacked/dist/index.html';
      assert.equal(toAsarUnpackedPath(asarFile), unpackedExpected);
      assert.equal(
        preferUnpackedPath(asarFile, (p) => p === unpackedExpected),
        unpackedExpected,
      );
      assert.equal(
        preferUnpackedPath(asarFile, () => false),
        asarFile,
      );

      // Simulate resolved package root inside app.asar
      const simulatedAsarRoot = path.join(tmpFakePkg, 'app.asar');
      const assetFromAsar = resolvePackageAssetPathFrom(
        { root: simulatedAsarRoot },
        'skills',
        'fieldnotes',
        'SKILL.md',
      );
      assert.equal(
        assetFromAsar,
        path.join(tmpFakePkg, 'app.asar.unpacked', 'skills', 'fieldnotes', 'SKILL.md'),
      );

      // PGlite WASM & data unpacked rewrite
      const fakePgliteAsarEntry =
        '/Applications/FieldNotes.app/Contents/Resources/app.asar/node_modules/@electric-sql/pglite/dist/index.js';
      const unpackedPgliteDist =
        '/Applications/FieldNotes.app/Contents/Resources/app.asar.unpacked/node_modules/@electric-sql/pglite/dist';
      const resolvedPglite = resolvePgliteDistAssetsPaths(
        fakePgliteAsarEntry,
        (p) =>
          p === unpackedPgliteDist ||
          p === `${unpackedPgliteDist}/pglite.wasm` ||
          p === `${unpackedPgliteDist}/pglite.data`,
      );
      assert.equal(resolvedPglite.wasmPath, `${unpackedPgliteDist}/pglite.wasm`);
      assert.equal(resolvedPglite.dataPath, `${unpackedPgliteDist}/pglite.data`);

      // All 8 skill SKILL.md paths resolve even when local bundled `./SKILL.md` is absent
      const skillNames = [
        'model-onboarding',
        'curation-scoper',
        'multimodal-slicer',
        'ontology-architect',
        'kg-extractor-resolver',
        'epistemic-auditor',
        'graph-curator',
        'grounded-synthesizer',
      ];
      for (const name of skillNames) {
        const mdPath = resolveSkillMarkdownPath(
          name,
          pathToFileURL(path.join(REPO_ROOT, 'dist-cli', 'fieldnotes-mcp.mjs')).href,
        );
        assert.ok(mdPath.endsWith(path.join('server', 'skills', name, 'SKILL.md')));
        const stat = await fs.stat(mdPath);
        assert.equal(stat.isFile(), true);
      }
    } finally {
      await fs.rm(tmpFakePkg, { recursive: true, force: true });
    }
  });

  it('WP-A2: instanceRegistry enforces 0o600, anti-SSRF loopback, hash matching, and stale startup.lock recovery', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-inst-reg-'));
    try {
      const hash = computeDataDirHash(tmpDir);
      assert.equal(hash.length, 16);
      assert.equal(isStrictLoopbackHost('127.0.0.1'), true);
      assert.equal(isStrictLoopbackHost('localhost'), true);
      assert.equal(isStrictLoopbackHost('169.254.169.254'), false);
      assert.equal(isStrictLoopbackHost('evil.example.com'), false);

      writeInstanceRecord(tmpDir, {
        app: 'fieldnotes',
        instanceId: 'inst-1',
        pid: process.pid,
        host: '127.0.0.1',
        port: 43120,
        origin: 'http://127.0.0.1:43120',
        dataDirHash: hash,
        role: 'desktop',
        frontendEnabled: true,
        startedAt: new Date().toISOString(),
      });

      const stat = await fs.stat(path.join(tmpDir, 'instance.json'));
      assert.equal(stat.mode & 0o777, 0o600);
      assert.equal(readInstanceRecord(tmpDir)?.port, 43120);

      // Anti-SSRF: tamper host to cloud metadata IP -> rejected as null
      await fs.writeFile(
        path.join(tmpDir, 'instance.json'),
        JSON.stringify({
          app: 'fieldnotes',
          instanceId: 'inst-evil',
          pid: process.pid,
          host: '169.254.169.254',
          port: 80,
          dataDirHash: hash,
        }),
        'utf8',
      );
      assert.equal(readInstanceRecord(tmpDir), null);
      assert.equal(await discoverActiveInstance(tmpDir), null);

      // Stale lock created by dead PID recovers cleanly
      await fs.writeFile(
        path.join(tmpDir, 'startup.lock'),
        JSON.stringify({
          lockId: 'dead-lock',
          pid: 9999999,
          createdAt: new Date(Date.now() - 60_000).toISOString(),
        }),
        { encoding: 'utf8', mode: 0o600 },
      );
      const lockResult = await withStartupLock(tmpDir, async () => 'acquired');
      assert.equal(lockResult, 'acquired');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('WP-A3 Scene 1 & Scene 2: live disk PGlite instance discovery by MCP CLI & Desktop reuse + failover', async () => {
    const scene1Dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-scene1-'));
    const scene2Dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-scene2-'));

    // Scene 1: Desktop controller opens dynamic port on disk PGlite -> spawned fieldnotesMcpCli connects without FIELDNOTES_URL
    const desktopCtrl = await createDesktopBackendController({
      baseDataDir: scene1Dir,
      preferredPort: 0,
      pollIntervalMs: 60_000,
    });
    try {
      assert.equal(desktopCtrl.getMode(), 'embedded');
      assert.match(desktopCtrl.getOrigin(), /^http:\/\/127\.0\.0\.1:\d+$/);

      const healthRes = await fetch(`${desktopCtrl.getOrigin()}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as {
        ok: boolean;
        app: string;
        instanceId: string;
        dataDirHash: string;
      };
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.app, 'fieldnotes');
      assert.equal(healthBody.instanceId, desktopCtrl.getInstanceId());
      assert.equal(healthBody.dataDirHash, computeDataDirHash(scene1Dir));

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        FIELDNOTES_DATA_DIR: scene1Dir,
        FIELDNOTES_AUTO_START: 'false',
      };
      delete childEnv.FIELDNOTES_URL;
      delete childEnv.NODE_OPTIONS;

      const child = spawn(process.execPath, [TSX_CLI, MCP_CLI], {
        cwd: REPO_ROOT,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      try {
        const stdoutChunks: Buffer[] = [];
        child.stdout.on('data', (c: Buffer) => stdoutChunks.push(c));

        const msg1 = encodeMcpFrame(
          { jsonrpc: '2.0', id: 1, method: 'initialize' },
          'content-length',
        );
        const msg2 = encodeMcpFrame(
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
          'content-length',
        );
        child.stdin.write(msg1);
        child.stdin.write(msg2);
        child.stdin.end();

        const exitCode = await new Promise<number | null>((resolve) =>
          child.once('exit', (code) => resolve(code)),
        );
        assert.equal(exitCode, 0);

        const frames: ParsedMcpFrame[] = [];
        const parser = createMcpFrameParser((f) => frames.push(f));
        parser.push(Buffer.concat(stdoutChunks));
        parser.flush();
        assert.equal(frames.length, 2);
        assert.equal(frames[0]!.framing, 'content-length');
        assert.equal((frames[1]!.payload as { id: number }).id, 2);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
        }
      }
    } finally {
      await desktopCtrl.stop();
      await fs.rm(scene1Dir, { recursive: true, force: true });
    }

    // Scene 2: External `mcp` role server owns scene2Dir -> Desktop reuses it, then cleanly fails over when external exits
    const extInstanceId = 'ext-mcp-owner-scene2';
    const extServer = http.createServer();
    let extApp: Awaited<ReturnType<typeof createApp>> | null = null;
    let extClosed = false;
    let desktopFailoverCtrl: Awaited<
      ReturnType<typeof createDesktopBackendController>
    > | null = null;

    const closeExtServer = async () => {
      if (extClosed) return;
      extClosed = true;
      await new Promise<void>((resolve) => {
        extServer.close(() => resolve());
        extServer.closeIdleConnections?.();
        extServer.closeAllConnections?.();
      }).catch(() => undefined);
      await extApp?.close().catch(() => undefined);
    };

    try {
      extApp = await createApp({
        httpServer: extServer,
        dataDir: scene2Dir,
        enableFrontend: true,
        mode: 'production',
        seedOnBoot: false,
        instanceId: extInstanceId,
      });
      extServer.on('request', extApp.app);
      await new Promise<void>((resolve) => extServer.listen(0, '127.0.0.1', resolve));
      const extPort = (extServer.address() as AddressInfo).port;
      const extOrigin = `http://127.0.0.1:${extPort}`;

      writeInstanceRecord(scene2Dir, {
        app: 'fieldnotes',
        instanceId: extInstanceId,
        pid: process.pid,
        host: '127.0.0.1',
        port: extPort,
        origin: extOrigin,
        dataDirHash: computeDataDirHash(scene2Dir),
        role: 'mcp',
        frontendEnabled: true,
        startedAt: new Date().toISOString(),
      });

      const originsChanged: string[] = [];
      desktopFailoverCtrl = await createDesktopBackendController({
        baseDataDir: scene2Dir,
        preferredPort: 0,
        pollIntervalMs: 60_000,
        failoverThreshold: 1,
        onOriginChanged: (nextOrigin) => originsChanged.push(nextOrigin),
      });

      assert.equal(desktopFailoverCtrl.getMode(), 'reused');
      assert.equal(desktopFailoverCtrl.getOrigin(), extOrigin);

      // Shut down external MCP server -> release PGlite lock cleanly before failover boots embedded server
      await closeExtServer();

      await desktopFailoverCtrl.checkExternalHealthNow();
      assert.equal(desktopFailoverCtrl.getMode(), 'embedded');
      assert.equal(originsChanged.length, 1);
      assert.notEqual(desktopFailoverCtrl.getOrigin(), extOrigin);

      const postFailoverHealth = await fetch(
        `${desktopFailoverCtrl.getOrigin()}/api/health`,
      );
      assert.equal(postFailoverHealth.status, 200);
    } finally {
      await desktopFailoverCtrl?.stop().catch(() => undefined);
      await closeExtServer();
      await fs.rm(scene2Dir, { recursive: true, force: true });
    }
  });

  it('WP-A4: enforces Electron BrowserWindow webPreferences and navigation / openExternal security policy', () => {
    const prefs = buildSecureWebPreferences('/tmp/preload.cjs');
    assert.deepEqual(prefs, {
      preload: '/tmp/preload.cjs',
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    });

    const allowedOrigin = 'http://127.0.0.1:43120';
    assert.equal(
      evaluateDesktopNavigation('http://127.0.0.1:43120/?project=case-04', allowedOrigin)
        .action,
      'allow',
    );
    assert.equal(
      evaluateDesktopNavigation('https://platform.openai.com/api-keys', allowedOrigin)
        .action,
      'open_external',
    );
    assert.equal(
      evaluateDesktopNavigation('http://example.org/docs', allowedOrigin).action,
      'open_external',
    );

    const dangerousUrls = [
      'blob:http://127.0.0.1:43120/test-uuid',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'custom-proto://open',
      'http://127.0.0.1:43120/\r\nevil',
      '',
    ];
    for (const badUrl of dangerousUrls) {
      assert.equal(
        evaluateDesktopNavigation(badUrl, allowedOrigin).action,
        'deny',
        `Expected dangerous URL to be denied: ${badUrl}`,
      );
    }
  });

  it('WP-B1: enriches macOS/Windows GUI PATH, prioritizes .EXE > .CMD, unwraps npm .cmd shims, and blocks & executes metacharacters safely with shell=false', async () => {
    resetLoginShellPathCacheForTesting();

    // macOS GUI PATH + latest semver nvm + bounded login shell cache
    const fakeMacDirs = new Set([
      '/Users/alice/.nvm/versions/node/v20.11.0/bin',
      '/Users/alice/.nvm/versions/node/v22.14.0/bin',
    ]);
    let loginShellProbeCount = 0;
    const macDirs = resolveEnrichedPathDirs({
      platform: 'darwin',
      homedir: '/Users/alice',
      env: { PATH: '/usr/bin:/bin' },
      loginShellPathResolver: () => {
        loginShellProbeCount += 1;
        return ['/opt/custom-shell-bin/bin'];
      },
      fsOps: {
        statSync: (p) => ({
          isFile: () => false,
          isDirectory: () => fakeMacDirs.has(p),
        }),
        accessSync: () => undefined,
        readdirSync: (p) =>
          p === '/Users/alice/.nvm/versions/node'
            ? ['v20.11.0', 'v22.14.0']
            : [],
        readFileSync: () => '',
      },
    });
    assert.equal(loginShellProbeCount, 1);
    assert.ok(macDirs.includes('/Users/alice/.local/bin'));
    assert.ok(macDirs.includes('/opt/homebrew/bin'));
    assert.ok(macDirs.includes('/Users/alice/.nvm/versions/node/v22.14.0/bin'));
    assert.ok(macDirs.includes('/opt/custom-shell-bin/bin'));

    // Explicit PATH: '' must still remain isolated
    assert.deepEqual(
      resolveEnrichedPathDirs({
        platform: 'darwin',
        env: { PATH: '' },
      }),
      [],
    );
    assert.equal(
      applyEnrichedPathToEnv({ PATH: '' }, { platform: 'darwin' }).PATH,
      '',
    );

    // Windows PATHEXT ordering (.EXE > .CMD) and case-insensitive `Path`
    const winMockFiles = new Map<string, string>([
      ['C:\\Users\\alice\\AppData\\Roaming\\npm\\codex.cmd', '@node "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n'],
      ['C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js', 'console.log(1);'],
      ['C:\\Tools\\tool.exe', 'MZ'],
      ['C:\\Tools\\tool.cmd', '@echo hi'],
      ['C:\\Tools\\batchonly.bat', '@echo unsafe'],
      ['C:\\Tools\\traversal.cmd', '%~dp0\\node.exe "%~dp0\\..\\..\\evil.js" %*'],
      ['C:\\evil.js', 'bad'],
    ]);
    const winFs = {
      statSync: (p: string) => ({
        isFile: () => winMockFiles.has(p),
        isDirectory: () => false,
      }),
      accessSync: () => undefined,
      readdirSync: () => [],
      readFileSync: (p: string) => winMockFiles.get(p) ?? '',
    };

    const resolvedExeOverCmd = resolveCliBinaryPath('tool', {
      platform: 'win32',
      env: { Path: 'C:\\Tools', PATHEXT: '.CMD;.EXE;.BAT' },
      fsOps: winFs,
    });
    assert.equal(resolvedExeOverCmd, 'C:\\Tools\\tool.exe');

    const exeTarget = resolveCliSpawnTarget('tool', ['--help', 'hello & world'], {
      platform: 'win32',
      env: { Path: 'C:\\Tools' },
      fsOps: winFs,
    });
    assert.equal(exeTarget?.shimKind, 'direct_executable');
    assert.equal(exeTarget?.shell, false);
    assert.equal(exeTarget?.command, 'C:\\Tools\\tool.exe');

    // Unquoted `%~dp0\node.exe` vs path-traversal rejection outside node_modules
    const traversalTarget = resolveCliSpawnTarget(
      'C:\\Tools\\traversal.cmd',
      ['--safe'],
      {
        platform: 'win32',
        env: { Path: 'C:\\Tools' },
        fsOps: winFs,
      },
    );
    // Because traversal.cmd failed node_modules confinement, it drops to strict batch validation
    assert.equal(traversalTarget?.shimKind, 'win32_safe_batch');

    // Anti-injection check #1: Non-Node .cmd/.bat MUST throw UnsafeWindowsBatchArgumentError for EVERY metacharacter
    const injectionPayloads = [
      'a&b',
      'a|b',
      'a;b',
      'a>b',
      'a<b',
      'a^b',
      '%PATH%',
      '!VAR!',
      '"quoted"',
      'line1\rline2',
      'line1\nline2',
      'null\0byte',
      'all&|;><^%!"\r\n\0bad',
    ];
    for (const payload of injectionPayloads) {
      assert.throws(
        () =>
          resolveCliSpawnTarget('batchonly', [payload], {
            platform: 'win32',
            env: { Path: 'C:\\Tools' },
            fsOps: winFs,
          }),
        UnsafeWindowsBatchArgumentError,
        `Expected non-Node .bat to reject payload ${JSON.stringify(payload)}`,
      );
    }

    // Anti-injection check #2: Real filesystem npm .cmd Node shim executes real node with shell=false & verbatim argv
    const tmpWinRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-win-shim-'));
    try {
      const binDir = path.join(tmpWinRoot, 'npm-bin');
      const pkgBinDir = path.join(binDir, 'node_modules', 'demo-cli', 'bin');
      const sentinelPath = path.join(tmpWinRoot, 'PWNED_SENTINEL.txt');
      await fs.mkdir(pkgBinDir, { recursive: true });

      const entryJsPath = path.join(pkgBinDir, 'cli.mjs');
      await fs.writeFile(
        entryJsPath,
        'process.stdout.write(JSON.stringify(process.argv.slice(2)));\n',
        'utf8',
      );
      const shimCmdPath = path.join(binDir, 'demo-cli.cmd');
      await fs.writeFile(
        shimCmdPath,
        '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\node_modules\\demo-cli\\bin\\cli.mjs" %*\r\n',
        'utf8',
      );

      const liveInjectionArgs = [
        `safe & touch ${sentinelPath}`,
        `| touch ${sentinelPath}`,
        `; touch ${sentinelPath}`,
        `> ${sentinelPath}`,
        `< /dev/null`,
        `^echo ^hi`,
        `%TEMP%`,
        `!COMSPEC!`,
        `"escaped"`,
        'multi\r\nline',
      ];

      const spawnSpec = resolveCliSpawnTarget('demo-cli', liveInjectionArgs, {
        platform: 'win32',
        env: { PATH: binDir },
        nodeExecPath: process.execPath,
      });
      assert.ok(spawnSpec);
      assert.equal(spawnSpec.shimKind, 'win32_node_cmd_shim');
      assert.equal(spawnSpec.shell, false);
      assert.equal(spawnSpec.command, process.execPath);

      const { stdout } = await execFileAsync(spawnSpec.command, spawnSpec.args, {
        shell: false,
        env: process.env,
      });
      assert.deepEqual(JSON.parse(stdout), liveInjectionArgs);
      await assert.rejects(() => fs.stat(sentinelPath));
    } finally {
      await fs.rm(tmpWinRoot, { recursive: true, force: true });
    }
  });

  it('WP-B2: SidekickModelSetupCard and PluginConnectModal render accessible zero-CLI 3-path beginner onboarding', () => {
    const setupHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: () => {} },
        React.createElement(SidekickModelSetupCard, {
          modelStatus: null,
          onStatusUpdated: () => {},
        }),
      ),
    );
    assert.match(setupHtml, /data-testid="zero-cli-quickstart-guide"/);
    assert.match(setupHtml, /Ollama/);
    assert.equal(setupHtml.includes('font-mono'), false);

    const guide = buildPluginInstallGuide({
      serverOrigin: 'http://127.0.0.1:3000',
      repoRoot: REPO_ROOT,
    });
    const agentHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: () => {} },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: () => {},
          initialGuide: guide,
          initialMode: 'agent',
        }),
      ),
    );
    assert.match(agentHtml, /data-testid="plugin-zero-cli-onboarding"/);
    assert.match(agentHtml, /data-testid="plugin-github-mcp-quickstart"/);
    assert.match(agentHtml, /data-testid="plugin-host-tab-cindy"/);
    assert.match(agentHtml, /data-testid="plugin-host-tab-cursor"/);

    const apiHtml = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'en', setLocale: () => {} },
        React.createElement(PluginConnectModal, {
          open: true,
          onClose: () => {},
          initialGuide: guide,
          initialMode: 'api',
        }),
      ),
    );
    assert.equal(/Codex CLI/i.test(apiHtml), false);
    assert.match(apiHtml, /direct-model-api-panel/);
  });

  it('WP-C: enforces byte-exact split multi-byte UTF-8 Content-Length & NDJSON framing and pure stdout guard', async () => {
    const stderrChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    let stdoutLeak = '';
    (process.stdout as unknown as { write: (c: unknown) => boolean }).write = (
      chunk: unknown,
    ) => {
      stdoutLeak += String(chunk);
      return true;
    };

    const restoreGuard = installStdoutLogGuard({
      write: (chunk: string) => stderrChunks.push(chunk),
    });
    try {
      console.log('startup message %d', 1);
      console.info('info check');
      console.warn('warn check');
      console.debug('debug check');
    } finally {
      restoreGuard();
      (process.stdout as unknown as { write: typeof process.stdout.write }).write =
        origWrite;
    }

    assert.equal(stdoutLeak, '');
    assert.equal(stderrChunks.length, 4);
    assert.match(stderrChunks[0]!, /startup message 1/);

    // Byte-exact UTF-8 chunk split across CJK characters
    const frames: ParsedMcpFrame[] = [];
    const errors: Error[] = [];
    const parser = createMcpFrameParser(
      (f) => frames.push(f),
      (err) => errors.push(err),
    );

    const payload1 = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { title: '田野笔记·知识图谱·多模态证据链' },
    };
    const payload2 = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
    const payload3 = {
      jsonrpc: '2.0',
      id: 3,
      method: 'ping',
      note: '中文换行帧',
    };

    const framed1 = Buffer.from(encodeMcpFrame(payload1, 'content-length'), 'utf8');
    // Verify Content-Length uses byte length, NOT JS UTF-16 string length
    const json1ByteLen = Buffer.byteLength(JSON.stringify(payload1), 'utf8');
    assert.ok(json1ByteLen > JSON.stringify(payload1).length);
    assert.ok(framed1.toString('ascii').startsWith(`Content-Length: ${json1ByteLen}\r\n\r\n`));

    // Also test LF-only header terminator tolerance (\n\n)
    const json2 = JSON.stringify(payload2);
    const framed2LfOnly = Buffer.from(
      `Content-Length: ${Buffer.byteLength(json2, 'utf8')}\n\n${json2}`,
      'utf8',
    );
    const framed3Ndjson = Buffer.from(encodeMcpFrame(payload3, 'ndjson'), 'utf8');

    const streamBytes = Buffer.concat([framed1, framed2LfOnly, framed3Ndjson]);
    // Feed in tiny 3-byte slices to deliberately split both header tokens and CJK UTF-8 sequences!
    for (let offset = 0; offset < streamBytes.length; offset += 3) {
      parser.push(streamBytes.subarray(offset, offset + 3));
    }
    parser.flush();

    assert.equal(errors.length, 0);
    assert.equal(frames.length, 3);
    assert.equal(frames[0]!.framing, 'content-length');
    assert.deepEqual(frames[0]!.payload, payload1);
    assert.equal(frames[1]!.framing, 'content-length');
    assert.deepEqual(frames[1]!.payload, payload2);
    assert.equal(frames[2]!.framing, 'ndjson');
    assert.deepEqual(frames[2]!.payload, payload3);

    // CLI mode parsing
    assert.equal(parseFieldnotesCliMode([]), 'serve');
    assert.equal(parseFieldnotesCliMode(['mcp']), 'mcp');
    assert.equal(parseFieldnotesCliMode(['--stdio']), 'mcp');
    assert.equal(parseFieldnotesCliMode(['--version']), 'version');
    assert.equal(parseFieldnotesCliMode(['--help']), 'help');

    // Host setup cindy/cursor one-click deploy check + win32 guide escaping check
    const winGuide = buildPluginInstallGuide({
      serverOrigin: 'http://127.0.0.1:3000',
      repoRoot: 'C:\\Users\\researcher\\FieldNotes',
      nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
    });
    const winCodex = winGuide.hosts.find((h) => h.id === 'codex')!;
    assert.match(
      winCodex.configSnippet,
      /C:\\\\Program Files\\\\nodejs\\\\node\.exe/,
    );
    for (const host of winGuide.hosts.filter((h) => h.configFormat === 'json')) {
      assert.doesNotThrow(() => JSON.parse(host.configSnippet));
    }

    const tmpSetupRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-6host-setup-'));
    const fakeHome = path.join(tmpSetupRoot, 'home');
    const fakeData = path.join(tmpSetupRoot, 'data');
    const fakeScratch = path.join(tmpSetupRoot, 'scratch');
    const appInstance = await createApp({
      inMemory: true,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      enableFrontend: false,
      seedOnBoot: false,
    });
    const httpServer = http.createServer(appInstance.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    const svc = createHostSetupService({
      repoRoot: REPO_ROOT,
      baseDataDir: fakeData,
      scratchDir: fakeScratch,
      homeDir: fakeHome,
    });
    try {
      const cindySetup = await svc.setupHost('cindy', origin);
      assert.equal(cindySetup.ok, true);
      assert.equal(cindySetup.host.ready, true);
      const cursorSetup = await svc.setupHost('cursor', origin);
      assert.equal(cursorSetup.ok, true);
      assert.equal(cursorSetup.host.ready, true);
    } finally {
      svc.closeAllSessions();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close();
      await fs.rm(tmpSetupRoot, { recursive: true, force: true });
    }
  });

  it('WP-D: harnessBudgetGate detects SKILL.md byte drift, unexempted Google API keys, and legacy dead container paths', async () => {
    const mockRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-gate-hygiene-'));
    try {
      await seedCleanHarnessFixtureRoot(mockRepo);

      // 1. Clean baseline passes
      const cleanReport = await runHarnessBudgetGate({ repoRoot: mockRepo });
      assert.equal(cleanReport.ok, true, JSON.stringify(cleanReport.findings));

      // 2. 1-byte drift in mirror plugins/fieldnotes-skill/SKILL.md fails
      await fs.writeFile(
        path.join(mockRepo, 'plugins', 'fieldnotes-skill', 'SKILL.md'),
        (await fs.readFile(path.join(mockRepo, 'skills', 'fieldnotes', 'SKILL.md'), 'utf8')) +
          '\n',
        'utf8',
      );
      const driftReport = await runHarnessBudgetGate({ repoRoot: mockRepo });
      assert.equal(driftReport.ok, false);
      assert.ok(
        driftReport.findings.some((f) => f.category === 'skill_contract'),
      );

      // Restore sync
      await fs.copyFile(
        path.join(mockRepo, 'skills', 'fieldnotes', 'SKILL.md'),
        path.join(mockRepo, 'plugins', 'fieldnotes-skill', 'SKILL.md'),
      );

      // 3. Previously exempted firebase-applet-config.json with real-shaped AIzaSy key now fails (zero exemption!)
      const secretKey = ['AI', 'zaSyD1234567890abcdefghijklmnopqrstuv'].join('');
      await fs.writeFile(
        path.join(mockRepo, 'firebase-applet-config.json'),
        JSON.stringify({ apiKey: secretKey, projectId: 'demo' }),
        'utf8',
      );
      const secretReport = await runHarnessBudgetGate({ repoRoot: mockRepo });
      assert.equal(secretReport.ok, false);
      assert.ok(
        secretReport.findings.some(
          (f) => f.category === 'secret_leak' && f.file === 'firebase-applet-config.json',
        ),
      );
      await fs.rm(path.join(mockRepo, 'firebase-applet-config.json'));

      // 4. Legacy dead container path fails
      const deadPath = ['', 'app', 'applet', 'server.ts'].join('/');
      await fs.writeFile(
        path.join(mockRepo, 'dead-config.json'),
        JSON.stringify({ args: [deadPath] }),
        'utf8',
      );
      const deadPathReport = await runHarnessBudgetGate({ repoRoot: mockRepo });
      assert.equal(deadPathReport.ok, false);
      assert.ok(
        deadPathReport.findings.some(
          (f) => f.category === 'defect_pattern' && f.file === 'dead-config.json',
        ),
      );
    } finally {
      await fs.rm(mockRepo, { recursive: true, force: true });
    }
  });
});

// Touch createRequire so bundler trees stay statically verifiable
void createRequire;
