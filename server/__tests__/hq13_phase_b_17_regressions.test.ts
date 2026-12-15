import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { sql } from 'drizzle-orm';
import { createApp } from '../app';
import {
  createDatabase,
  getPgdataLockPath,
  inspectPgdataLock,
  PgdataLockError,
  writePgdataStagingInitMarker,
} from '../db/client';
import {
  createDesktopBackendController,
  DesktopDataDirHeadlessBusyError,
} from '../desktop/desktopLifecycle';
import { evaluateDesktopNavigation } from '../desktop/navigationGuard';
import {
  clearExperienceSummaryCache,
  ingestExperienceEntry,
} from '../harness/experienceStore';
import {
  computeDataDirHash,
  discoverActiveInstance,
  getStartupLockPath,
  probeFieldnotesInstance,
  withStartupLock,
  writeInstanceRecord,
} from '../instanceRegistry';
import { buildPluginInstallGuide } from '../mcp/hostConfigs';
import { createHostSetupService } from '../mcp/hostSetupService';
import {
  createMcpFrameParser,
  encodeMcpFrame,
  type ParsedMcpFrame,
} from '../mcp/mcpStdioFraming';
import {
  resolveCliSpawnTarget,
  UnsafeWindowsBatchArgumentError,
  type CliResolverFsOps,
} from '../providers/cliExecutableResolver';
import { LocaleProvider } from '../../src/domain/i18n';
import { SidekickModelSetupCard } from '../../src/components/SidekickModelSetupCard';

const execFileAsync = promisify(execFile);
const req = createRequire(import.meta.url);
const yaml = req('js-yaml') as { load(src: string): unknown };
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

const ENV_SNAPSHOT_KEYS = [
  'FIELDNOTES_DATA_DIR',
  'DATA_DIR',
  'FIELDNOTES_PGDATA_DIR',
  'FIELDNOTES_EXPERIENCES_DIR',
  'FIELDNOTES_APP_ROOT',
  'FIELDNOTES_DESKTOP_PACKAGED',
  'FIELDNOTES_ELECTRON_EXEC_PATH',
  'FIELDNOTES_URL',
  'HOME',
] as const;

async function withRestoredEnv<T>(fn: () => Promise<T> | T): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const key of ENV_SNAPSHOT_KEYS) {
    prev.set(key, process.env[key]);
  }
  try {
    return await fn();
  } finally {
    for (const key of ENV_SNAPSHOT_KEYS) {
      const val = prev.get(key);
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
  }
}

async function chmodTreeWritable(targetRoot: string): Promise<void> {
  try {
    await fs.chmod(targetRoot, 0o755);
  } catch {
    return;
  }
  const walk = async (dir: string) => {
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await fs.chmod(fullPath, 0o755).catch(() => undefined);
        await walk(fullPath);
      } else {
        await fs.chmod(fullPath, 0o644).catch(() => undefined);
      }
    }
  };
  await walk(targetRoot);
}

async function chmodTreeReadOnly(targetRoot: string): Promise<void> {
  const dirs: string[] = [];
  const walk = async (dir: string) => {
    dirs.push(dir);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else {
        const st = await fs.stat(fullPath);
        const mode = (st.mode & 0o111) !== 0 ? 0o555 : 0o444;
        await fs.chmod(fullPath, mode);
      }
    }
  };
  await walk(targetRoot);
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    await fs.chmod(dirs[i]!, 0o555);
  }
}

async function stopChildSafely(
  child: ChildProcess | null,
  signal: NodeJS.Signals = 'SIGTERM',
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (!child) return { code: null, signal: null };
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return await new Promise((resolve) => {
    let settled = false;
    const done = (code: number | null, sig: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve({ code, signal: sig });
    };
    const killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      done(child.exitCode, child.signalCode);
    }, 3_500);
    killTimer.unref?.();
    child.once('exit', (code, sig) => done(code, sig));
    try {
      child.kill(signal);
    } catch {
      done(child.exitCode, child.signalCode);
    }
  });
}

async function waitForChildOutputMatch(
  child: ChildProcess,
  pattern: RegExp,
  timeoutMs = 15_000,
): Promise<{ match: RegExpExecArray; output: string }> {
  return await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${pattern.source}. Output:\n${buf}`));
    }, timeoutMs);
    timer.unref?.();

    const onChunk = (chunk: Buffer | string) => {
      buf += chunk.toString();
      const m = pattern.exec(buf);
      if (m) {
        cleanup();
        resolve({ match: m, output: buf });
      }
    };
    const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Child exited unexpectedly (code=${String(code)}, signal=${String(sig)}) before matching ${pattern.source}. Output:\n${buf}`,
        ),
      );
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onChunk);
      child.stderr?.off('data', onChunk);
      child.off('exit', onExit);
    };

    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.once('exit', onExit);
  });
}

async function runMcpStdioExchange(params: {
  command: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  requests: Array<Record<string, unknown>>;
  style?: 'content-length' | 'ndjson';
  timeoutMs?: number;
}): Promise<{
  exitCode: number | null;
  frames: ParsedMcpFrame[];
  rawStdout: string;
  stderr: string;
}> {
  const style = params.style ?? 'content-length';
  const child = spawn(params.command, params.args, {
    cwd: params.cwd ?? os.tmpdir(),
    env: params.env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stdout.on('data', (c: Buffer) => stdoutChunks.push(c));
  child.stderr.on('data', (c: Buffer) => stderrChunks.push(c));

  const timeoutTimer = setTimeout(() => {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }, params.timeoutMs ?? 20_000);
  timeoutTimer.unref?.();

  try {
    for (const rpc of params.requests) {
      child.stdin.write(encodeMcpFrame(rpc, style), 'utf8');
    }
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => resolve(code));
    });

    const rawBuffer = Buffer.concat(stdoutChunks);
    const frames: ParsedMcpFrame[] = [];
    const parseErrors: Error[] = [];
    const parser = createMcpFrameParser(
      (frame) => frames.push(frame),
      (err) => parseErrors.push(err),
    );
    parser.push(rawBuffer);
    parser.flush();
    assert.equal(
      parseErrors.length,
      0,
      `Expected pure JSON-RPC stdout, parse errors: ${parseErrors.map((e) => e.message).join('; ')}`,
    );

    return {
      exitCode,
      frames,
      rawStdout: rawBuffer.toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8'),
    };
  } finally {
    clearTimeout(timeoutTimer);
    await stopChildSafely(child);
  }
}

describe('hq13 Phase B 17-Defect Regression Suite (#1-#17)', () => {
  let sharedBuildRoot = '';
  let sharedDistCliDir = '';

  before(async () => {
    sharedBuildRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-phaseb-cli-'));
    sharedDistCliDir = path.join(sharedBuildRoot, 'dist-cli');
    await fs.symlink(
      path.join(REPO_ROOT, 'node_modules'),
      path.join(sharedBuildRoot, 'node_modules'),
    );
    await fs.copyFile(
      path.join(REPO_ROOT, 'package.json'),
      path.join(sharedBuildRoot, 'package.json'),
    );
    await fs.mkdir(path.join(sharedBuildRoot, 'dist'), { recursive: true });
    await fs.writeFile(
      path.join(sharedBuildRoot, 'dist', 'index.html'),
      '<!doctype html><html><body>FieldNotes</body></html>\n',
      'utf8',
    );
    await fs.symlink(
      path.join(REPO_ROOT, 'skills'),
      path.join(sharedBuildRoot, 'skills'),
    );
    await fs.symlink(
      path.join(REPO_ROOT, '.agents'),
      path.join(sharedBuildRoot, '.agents'),
    );
    await fs.mkdir(path.join(sharedBuildRoot, 'server'), { recursive: true });
    await fs.symlink(
      path.join(REPO_ROOT, 'server', 'skills'),
      path.join(sharedBuildRoot, 'server', 'skills'),
    );

    const buildCliMod = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'scripts', 'build-cli.mjs')).href
    )) as { buildCliArtifacts(opts?: { outDir?: string }): Promise<string[]> };
    await buildCliMod.buildCliArtifacts({ outDir: sharedDistCliDir });
  });

  after(async () => {
    if (sharedBuildRoot) {
      await fs.rm(sharedBuildRoot, { recursive: true, force: true });
    }
  });

  it('#1 [P0] prevents dual-opening PGlite across same-process, cross-process, MCP unreachable loopback re-discovery, and server/index.ts', async () => {
    const workRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r1-pgdata-'));
    const dataDir = path.join(workRoot, 'data');
    const pgdataDir = path.join(dataDir, 'pgdata');
    const expectedLockPath = getPgdataLockPath(pgdataDir);

    // Sibling lock path must reside outside pgdata/ so PGlite initdb never sees a dirty pgdata dir
    assert.equal(path.dirname(expectedLockPath), path.resolve(dataDir));
    assert.notEqual(path.dirname(expectedLockPath), path.resolve(pgdataDir));

    const db1 = await createDatabase({ dataDir: pgdataDir, inMemory: false });
    let liveChild: ChildProcess | null = null;
    try {
      await db1.db.execute(
        sql`INSERT INTO projects (id, title, case_dossier_title) VALUES ('proj_round3_persist', 'Persist Across Restart', 'Persist Dossier')`,
      );
      const lockInfo = inspectPgdataLock(pgdataDir);
      assert.equal(lockInfo.locked, true);
      assert.equal(lockInfo.holderPid, process.pid);

      // Same-process second createDatabase on same pgdata MUST throw EPGDATALOCKED
      await assert.rejects(
        () => createDatabase({ dataDir: pgdataDir, inMemory: false }),
        (err: unknown) =>
          err instanceof PgdataLockError && err.code === 'EPGDATALOCKED',
      );

      // Cross-process second createDatabase on same pgdata MUST also fail closed with EPGDATALOCKED
      const probeScript = [
        `import { createDatabase } from ${JSON.stringify(
          pathToFileURL(path.join(REPO_ROOT, 'server', 'db', 'client.ts')).href,
        )};`,
        `void (async () => {`,
        `  try {`,
        `    const db = await createDatabase({ dataDir: ${JSON.stringify(pgdataDir)}, inMemory: false });`,
        `    await db.close();`,
        `    process.stdout.write('UNEXPECTED_SUCCESS');`,
        `    process.exit(0);`,
        `  } catch (err: any) {`,
        `    process.stdout.write(String(err?.code || 'NO_CODE'));`,
        `    process.exit(err?.code === 'EPGDATALOCKED' ? 42 : 1);`,
        `  }`,
        `})();`,
      ].join('\n');
      const probeScriptPath = path.join(workRoot, 'cross-proc-lock.ts');
      await fs.writeFile(probeScriptPath, probeScript, 'utf8');
      const tsxCli = req.resolve('tsx/cli', { paths: [REPO_ROOT] });

      await assert.rejects(
        () =>
          execFileAsync(process.execPath, [tsxCli, probeScriptPath], {
            cwd: REPO_ROOT,
            env: { ...process.env },
          }),
        (err: unknown) => {
          const execErr = err as { code?: number; stdout?: string };
          return execErr.code === 42 && execErr.stdout === 'EPGDATALOCKED';
        },
      );
    } finally {
      await db1.close();
    }

    // Lock must be released strictly after close() finishes
    assert.equal(inspectPgdataLock(pgdataDir).locked, false);

    // Scenario 2: Reopen the exact same pgdata directory cleanly and verify committed row survives
    const dbReopened = await createDatabase({
      dataDir: pgdataDir,
      inMemory: false,
    });
    try {
      const persisted = await dbReopened.db.execute(
        sql`SELECT id, title FROM projects WHERE id = 'proj_round3_persist'`,
      );
      const persistedRows = persisted.rows as Array<{
        id: string;
        title: string;
      }>;
      assert.equal(persistedRows.length, 1);
      assert.equal(persistedRows[0]?.title, 'Persist Across Restart');
    } finally {
      await dbReopened.close();
    }

    // Scenario 3: Seed dead-PID lock + leftover partial init staging dir before liveApp reopens the exact same pgdata
    const staleStagingUuid = '00000000-0000-4000-8000-000000000002';
    const staleStagingDir = path.join(
      dataDir,
      `.pgdata.init.2147483647.${staleStagingUuid}`,
    );
    await fs.mkdir(staleStagingDir, { recursive: true });
    writePgdataStagingInitMarker(staleStagingDir, {
      canonicalPgdataDir: pgdataDir,
      pid: 2147483647,
      procStartToken: null,
      stagingId: staleStagingUuid,
    });
    await fs.writeFile(path.join(staleStagingDir, 'PG_VERSION'), '17\n', 'utf8');
    await fs.writeFile(
      expectedLockPath,
      `${JSON.stringify({ lockId: 'dead-before-reopen', pid: 2147483647, createdAt: Date.now() })}\n`,
      'utf8',
    );

    // Now start a healthy FieldNotes instance on random port reusing dataDir/pgdata and register instance.json
    const liveDataDir = dataDir;
    const liveApp = await createApp({
      dataDir: liveDataDir,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
    });
    assert.equal(
      path.resolve(liveApp.paths.pgDataDir),
      path.resolve(pgdataDir),
    );
    await assert.rejects(() => fs.access(staleStagingDir));
    const persistedAfterTakeover = await liveApp.dbCtx.db.execute(
      sql`SELECT id, title FROM projects WHERE id = 'proj_round3_persist'`,
    );
    const takeoverRows = persistedAfterTakeover.rows as Array<{
      id: string;
      title: string;
    }>;
    assert.equal(takeoverRows.length, 1);
    assert.equal(takeoverRows[0]?.title, 'Persist Across Restart');
    const httpServer = http.createServer(liveApp.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const port = (httpServer.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    writeInstanceRecord(liveDataDir, {
      app: 'fieldnotes',
      instanceId: liveApp.instanceId,
      pid: process.pid,
      host: '127.0.0.1',
      port,
      origin,
      dataDirHash: liveApp.dataDirHash,
      role: 'desktop',
      frontendEnabled: true,
      startedAt: new Date().toISOString(),
    });
    const prevRecordRaw = await fs.readFile(
      path.join(liveDataDir, 'instance.json'),
      'utf8',
    );

    try {
      // Unreachable loopback FIELDNOTES_URL must re-discover active liveDataDir instance instead of double-opening PGlite
      const mcpResult = await runMcpStdioExchange({
        command: process.execPath,
        args: [path.join(sharedDistCliDir, 'fieldnotes-mcp.mjs')],
        cwd: sharedBuildRoot,
        env: {
          ...process.env,
          FIELDNOTES_APP_ROOT: sharedBuildRoot,
          FIELDNOTES_DATA_DIR: liveDataDir,
          FIELDNOTES_URL: 'http://127.0.0.1:58569',
        },
        requests: [
          { jsonrpc: '2.0', id: 1, method: 'initialize' },
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        ],
      });
      assert.equal(mcpResult.exitCode, 0);
      assert.equal(mcpResult.frames.length, 2);
      assert.equal(
        ((mcpResult.frames[1]!.payload as { result: { tools: unknown[] } }).result
          .tools.length),
        11,
      );
      assert.equal(
        await fs.readFile(path.join(liveDataDir, 'instance.json'), 'utf8'),
        prevRecordRaw,
        'MCP re-discovery must never clobber live instance.json',
      );

      // Launching server/index.ts against locked liveDataDir must fail closed without touching instance.json
      const tsxCli = req.resolve('tsx/cli', { paths: [REPO_ROOT] });
      liveChild = spawn(
        process.execPath,
        [tsxCli, path.join(REPO_ROOT, 'server', 'index.ts'), '--port=0'],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            FIELDNOTES_DATA_DIR: liveDataDir,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const exitStatus = await new Promise<{
        code: number | null;
        stderr: string;
      }>((resolve) => {
        let stderr = '';
        liveChild!.stderr?.on('data', (c: Buffer) => {
          stderr += c.toString();
        });
        liveChild!.once('exit', (code) => resolve({ code, stderr }));
      });
      assert.notEqual(exitStatus.code, 0);
      assert.match(exitStatus.stderr, /locked|busy|already active/i);
      assert.equal(
        await fs.readFile(path.join(liveDataDir, 'instance.json'), 'utf8'),
        prevRecordRaw,
      );
    } finally {
      await stopChildSafely(liveChild);
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await liveApp.close();
      await fs.rm(workRoot, { recursive: true, force: true });
    }
  });

  it('#2 [P0] ensures clean single-line shebangs, passes node --check on all dist-cli/*.mjs, and keeps fieldnotes serve alive across stdin EOF', async () => {
    const execEntries = [
      'fieldnotes.mjs',
      'fieldnotes-mcp.mjs',
      'fieldnotes-mcp-server.mjs',
    ];
    for (const file of execEntries) {
      const fullPath = path.join(sharedDistCliDir, file);
      const lines = (await fs.readFile(fullPath, 'utf8')).split('\n');
      assert.equal(lines[0], '#!/usr/bin/env node', `${file} missing line-1 shebang`);
      for (let i = 1; i < lines.length; i += 1) {
        assert.equal(
          lines[i]!.startsWith('#!'),
          false,
          `${file} contains duplicate shebang at line ${i + 1}`,
        );
      }
      execFileSync(process.execPath, ['--check', fullPath], { stdio: 'pipe' });
    }

    const libBundlePath = path.join(sharedDistCliDir, 'desktop-runtime.mjs');
    const libLines = (await fs.readFile(libBundlePath, 'utf8')).split('\n');
    for (let i = 0; i < libLines.length; i += 1) {
      assert.equal(
        libLines[i]!.startsWith('#!'),
        false,
        `desktop-runtime.mjs has unexpected shebang at line ${i + 1}`,
      );
    }
    execFileSync(process.execPath, ['--check', libBundlePath], { stdio: 'pipe' });

    const fieldnotesBin = path.join(sharedDistCliDir, 'fieldnotes.mjs');
    const verRes = await execFileAsync(process.execPath, [fieldnotesBin, '--version'], {
      cwd: sharedBuildRoot,
      env: { ...process.env, FIELDNOTES_APP_ROOT: sharedBuildRoot },
    });
    assert.match(verRes.stdout.trim(), /^\d+\.\d+\.\d+/);

    const helpRes = await execFileAsync(process.execPath, [fieldnotesBin, '--help'], {
      cwd: sharedBuildRoot,
      env: { ...process.env, FIELDNOTES_APP_ROOT: sharedBuildRoot },
    });
    assert.match(helpRes.stdout, /fieldnotes \[serve\]/);

    // Spawn `fieldnotes serve --port 0`, immediately close stdin (EOF), wait >600ms, verify alive & HTTP 200
    const serveDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r2-serve-'));
    const serveChild = spawn(
      process.execPath,
      [fieldnotesBin, 'serve', '--port', '0'],
      {
        cwd: sharedBuildRoot,
        env: {
          ...process.env,
          FIELDNOTES_APP_ROOT: sharedBuildRoot,
          FIELDNOTES_DATA_DIR: serveDataDir,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    try {
      const ready = await waitForChildOutputMatch(
        serveChild,
        /Ready on (http:\/\/127\.0\.0\.1:\d+)/,
      );
      const serveOrigin = ready.match[1]!;

      // Immediately close stdin EOF and assert server stays resident for >650ms
      serveChild.stdin?.end();
      await new Promise((r) => setTimeout(r, 700));
      assert.equal(
        serveChild.exitCode,
        null,
        'fieldnotes serve exited prematurely on stdin EOF',
      );
      const healthRes = await fetch(`${serveOrigin}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as { ok?: boolean; app?: string };
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.app, 'fieldnotes');

      // `fieldnotes mcp` handshake test reusing the live serveDataDir instance before shutting it down
      const mcpRes = await runMcpStdioExchange({
        command: process.execPath,
        args: [fieldnotesBin, 'mcp'],
        cwd: sharedBuildRoot,
        env: {
          ...process.env,
          DISABLE_HMR: 'true',
          FIELDNOTES_APP_ROOT: sharedBuildRoot,
          FIELDNOTES_DATA_DIR: serveDataDir,
        },
        requests: [{ jsonrpc: '2.0', id: 1, method: 'initialize' }],
      });
      assert.equal(mcpRes.exitCode, 0);
      assert.equal(mcpRes.frames.length, 1);
      assert.equal(
        ((mcpRes.frames[0]!.payload as { result: { serverInfo: { name: string } } })
          .result.serverInfo.name),
        'fieldnotes-mcp',
      );

      const stopRes = await stopChildSafely(serveChild, 'SIGTERM');
      assert.equal(stopRes.code, 0);
    } finally {
      await stopChildSafely(serveChild);
      await fs.rm(serveDataDir, { recursive: true, force: true });
    }
  });

  it('#3 [P0] validates ci.yml/release.yml YAML structure and planDesktopBuild matrix across signing/empty-secret combinations', async () => {
    const ciRaw = await fs.readFile(
      path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'),
      'utf8',
    );
    const releaseRaw = await fs.readFile(
      path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'),
      'utf8',
    );
    const ciDoc = yaml.load(ciRaw) as {
      jobs: Record<string, { steps?: Array<{ run?: string; shell?: string }> }>;
    };
    const releaseDoc = yaml.load(releaseRaw) as {
      jobs: Record<
        string,
        {
          strategy?: { matrix?: { include?: Array<Record<string, string>> } };
          steps?: Array<{ run?: string; shell?: string }>;
        }
      >;
    };

    assert.ok(ciDoc.jobs && Object.keys(ciDoc.jobs).length > 0);
    assert.ok(releaseDoc.jobs?.['desktop-build']);
    assert.equal(releaseRaw.includes('PowerShell'), false);
    assert.equal(releaseRaw.includes('$args'), false);

    // Check bash syntax of any non-Windows shell step
    for (const job of [
      ...Object.values(ciDoc.jobs),
      ...Object.values(releaseDoc.jobs),
    ]) {
      for (const step of job.steps ?? []) {
        if (!step.run) continue;
        // Strip GitHub `${{ ... }}` expressions cleanly for syntax checking
        const sanitized = step.run.replace(/\$\{\{[^}]+\}\}/g, 'placeholder_val');
        if (!step.shell || step.shell === 'bash' || step.shell === 'sh') {
          execFileSync('bash', ['-n'], { input: sanitized, stdio: 'pipe' });
        }
      }
    }

    const ciBuildMod = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'scripts', 'ci-build-desktop.mjs')).href
    )) as {
      planDesktopBuild(input: {
        platform: 'mac' | 'win';
        arch: 'arm64' | 'x64';
        env: Record<string, string | undefined>;
      }): {
        args: string[];
        env: Record<string, string | undefined>;
        unsigned: boolean;
        notarized: boolean;
        excludedCanvasArch: string | null;
      };
    };

    // macOS arm64 + empty secrets -> unsigned + CSC_IDENTITY_AUTO_DISCOVERY=false + identity=null
    const macUnsigned = ciBuildMod.planDesktopBuild({
      platform: 'mac',
      arch: 'arm64',
      env: {
        CSC_LINK: '   ',
        CSC_KEY_PASSWORD: '',
        APPLE_ID: 'user@example.com',
        APPLE_APP_SPECIFIC_PASSWORD: '',
        APPLE_TEAM_ID: '',
      },
    });
    assert.equal(macUnsigned.unsigned, true);
    assert.equal(macUnsigned.notarized, false);
    assert.equal(macUnsigned.env.CSC_IDENTITY_AUTO_DISCOVERY, 'false');
    assert.equal(macUnsigned.env.CSC_LINK, undefined);
    assert.equal(macUnsigned.env.APPLE_ID, undefined);
    assert.ok(macUnsigned.args.includes('-c.mac.identity=null'));
    assert.ok(macUnsigned.args.includes('--arm64'));

    // macOS x64 + signing cert without notarization creds -> signed only
    const macSignedOnly = ciBuildMod.planDesktopBuild({
      platform: 'mac',
      arch: 'x64',
      env: {
        CSC_LINK: 'base64-cert',
        CSC_KEY_PASSWORD: 'secret',
        APPLE_ID: '',
        APPLE_APP_SPECIFIC_PASSWORD: '',
        APPLE_TEAM_ID: '',
      },
    });
    assert.equal(macSignedOnly.unsigned, false);
    assert.equal(macSignedOnly.notarized, false);
    assert.equal(macSignedOnly.env.CSC_LINK, 'base64-cert');
    assert.equal(macSignedOnly.env.APPLE_ID, undefined);
    assert.equal(macSignedOnly.args.includes('-c.mac.identity=null'), false);

    // macOS x64 + full signing & notarization
    const macNotarized = ciBuildMod.planDesktopBuild({
      platform: 'mac',
      arch: 'x64',
      env: {
        CSC_LINK: 'base64-cert',
        CSC_KEY_PASSWORD: 'secret',
        APPLE_ID: 'dev@example.com',
        APPLE_APP_SPECIFIC_PASSWORD: 'app-pw',
        APPLE_TEAM_ID: 'TEAM123',
      },
    });
    assert.equal(macNotarized.unsigned, false);
    assert.equal(macNotarized.notarized, true);
    assert.equal(macNotarized.env.APPLE_TEAM_ID, 'TEAM123');

    // Windows x64 + empty WIN_CSC_LINK -> unsigned
    const winUnsigned = ciBuildMod.planDesktopBuild({
      platform: 'win',
      arch: 'x64',
      env: { WIN_CSC_LINK: '', WIN_CSC_KEY_PASSWORD: '' },
    });
    assert.equal(winUnsigned.unsigned, true);
    assert.equal(winUnsigned.env.CSC_IDENTITY_AUTO_DISCOVERY, 'false');
    assert.equal(winUnsigned.env.CSC_LINK, undefined);
    assert.deepEqual(winUnsigned.args, ['--win', 'nsis', '--x64', '--publish', 'never']);

    // Windows x64 + signed -> maps WIN_CSC_* into CSC_*
    const winSigned = ciBuildMod.planDesktopBuild({
      platform: 'win',
      arch: 'x64',
      env: { WIN_CSC_LINK: 'win-cert', WIN_CSC_KEY_PASSWORD: 'win-pw' },
    });
    assert.equal(winSigned.unsigned, false);
    assert.equal(winSigned.env.CSC_LINK, 'win-cert');
    assert.equal(winSigned.env.CSC_KEY_PASSWORD, 'win-pw');
  });

  it('#4 [P1] enforces dedicated arm64 + x64 macOS DMGs (zero universal claims), arch-tagged artifactName, and cross-arch native canvas exclusion', async () => {
    const ebConfig = yaml.load(
      await fs.readFile(path.join(REPO_ROOT, 'electron-builder.yml'), 'utf8'),
    ) as {
      artifactName?: string;
      mac?: { target?: Array<{ target: string; arch: string[] }> };
    };
    const releaseDoc = yaml.load(
      await fs.readFile(
        path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'),
        'utf8',
      ),
    ) as {
      jobs: {
        'desktop-build': {
          strategy: {
            matrix: {
              include: Array<{
                platform: string;
                arch: string;
                artifact_name: string;
              }>;
            };
          };
        };
      };
    };
    const releaseText = await fs.readFile(
      path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'),
      'utf8',
    );
    const readmeText = await fs.readFile(
      path.join(REPO_ROOT, 'README.md'),
      'utf8',
    );

    assert.ok(ebConfig.artifactName?.includes('${arch}'));
    assert.deepEqual(ebConfig.mac?.target?.[0]?.arch, ['arm64', 'x64']);
    assert.equal(/\buniversal\b/i.test(JSON.stringify(ebConfig.mac)), false);
    assert.equal(/Universal/i.test(releaseText), false);
    assert.equal(/Universal/i.test(readmeText), false);
    assert.match(readmeText, /arm64.*dmg/i);
    assert.match(readmeText, /x64.*dmg/i);

    const matrix = releaseDoc.jobs['desktop-build'].strategy.matrix.include;
    assert.equal(matrix.length, 3);
    assert.deepEqual(
      matrix.map((m) => `${m.platform}-${m.arch}`),
      ['mac-arm64', 'mac-x64', 'win-x64'],
    );

    const ciBuildMod = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'scripts', 'ci-build-desktop.mjs')).href
    )) as {
      planDesktopBuild(input: {
        platform: 'mac' | 'win';
        arch: 'arm64' | 'x64';
        env: Record<string, string | undefined>;
      }): { args: string[]; excludedCanvasArch: string | null };
      buildMergedElectronBuilderConfig(input: {
        platform: 'mac' | 'win';
        arch: 'arm64' | 'x64';
        unsigned?: boolean;
      }): { files: string[] };
    };
    const armPlan = ciBuildMod.planDesktopBuild({
      platform: 'mac',
      arch: 'arm64',
      env: {},
    });
    assert.equal(armPlan.excludedCanvasArch, 'x64');
    assert.equal(
      armPlan.args.some((arg) => arg.startsWith('-c.files')),
      false,
    );
    const mergedArmConfig = ciBuildMod.buildMergedElectronBuilderConfig({
      platform: 'mac',
      arch: 'arm64',
      unsigned: true,
    });
    assert.ok(mergedArmConfig.files.includes('dist/**/*'));
    assert.ok(mergedArmConfig.files.includes('!src/**'));
    assert.ok(mergedArmConfig.files.includes('!tests/**'));
    assert.ok(
      mergedArmConfig.files.includes(
        '!node_modules/@napi-rs/canvas-darwin-x64/**',
      ),
    );
  });

  it('#5 [P1] configures zero-system-Node Electron MCP commands & launchers on packaged bundles and verifies stdio initialize self-check in hostSetupService', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r5-packaged-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeData = path.join(tmpRoot, 'data');
    const fakeScratch = path.join(tmpRoot, 'scratch');
    const appDir = path.join(tmpRoot, 'FieldNotes.app', 'Contents');
    const macOsDir = path.join(appDir, 'MacOS');
    const resourcesDir = path.join(appDir, 'Resources');
    const asarDir = path.join(resourcesDir, 'app.asar');
    const unpackedDir = path.join(resourcesDir, 'app.asar.unpacked');
    const electronWrapper = path.join(macOsDir, 'FieldNotes');

    await fs.mkdir(macOsDir, { recursive: true });
    await fs.mkdir(asarDir, { recursive: true });
    await fs.mkdir(path.join(unpackedDir, 'dist-cli'), { recursive: true });
    await fs.mkdir(path.join(unpackedDir, 'skills', 'fieldnotes'), {
      recursive: true,
    });
    await fs.mkdir(path.join(unpackedDir, 'dist'), { recursive: true });
    await fs.writeFile(
      electronWrapper,
      `#!/bin/sh\nexec "${process.execPath}" "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
    await fs.chmod(electronWrapper, 0o755);
    await fs.copyFile(
      path.join(REPO_ROOT, 'package.json'),
      path.join(unpackedDir, 'package.json'),
    );
    await fs.copyFile(
      path.join(REPO_ROOT, 'skills', 'fieldnotes', 'SKILL.md'),
      path.join(unpackedDir, 'skills', 'fieldnotes', 'SKILL.md'),
    );
    await fs.writeFile(
      path.join(unpackedDir, 'dist', 'index.html'),
      '<!doctype html><html></html>\n',
      'utf8',
    );
    await fs.copyFile(
      path.join(sharedDistCliDir, 'fieldnotes-mcp.mjs'),
      path.join(unpackedDir, 'dist-cli', 'fieldnotes-mcp.mjs'),
    );
    await fs.chmod(
      path.join(unpackedDir, 'dist-cli', 'fieldnotes-mcp.mjs'),
      0o755,
    );
    await fs.symlink(
      path.join(REPO_ROOT, 'node_modules'),
      path.join(unpackedDir, 'node_modules'),
    );
    await fs.mkdir(path.join(unpackedDir, 'server'), { recursive: true });
    await fs.symlink(
      path.join(REPO_ROOT, 'server', 'skills'),
      path.join(unpackedDir, 'server', 'skills'),
    );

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

    try {
      const guide = buildPluginInstallGuide({
        serverOrigin: origin,
        repoRoot: asarDir,
        electronExecPath: electronWrapper,
        baseDataDir: fakeData,
        homeDir: fakeHome,
        isPackaged: true,
      });

      assert.equal(guide.stdioCommand.command, electronWrapper);
      assert.equal(
        guide.stdioCommand.args[0],
        path.join(unpackedDir, 'dist-cli', 'fieldnotes-mcp.mjs'),
      );
      assert.equal(guide.stdioCommand.args[0]!.includes('app.asar/'), false);
      assert.equal(guide.stdioCommand.env.ELECTRON_RUN_AS_NODE, '1');
      assert.equal(guide.stdioCommand.env.FIELDNOTES_URL, undefined);
      assert.ok(guide.launcherPaths);
      assert.equal(fsSync.existsSync(guide.launcherPaths.posix), true);
      assert.equal(fsSync.existsSync(guide.launcherPaths.windows), true);

      // Windows packaged shape verification
      const winGuide = buildPluginInstallGuide({
        serverOrigin: origin,
        repoRoot: 'C:\\Program Files\\FieldNotes\\resources\\app.asar',
        platform: 'win32',
        baseDataDir: 'C:\\Users\\Alice\\AppData\\Roaming\\FieldNotes',
        homeDir: 'C:\\Users\\Alice',
        isPackaged: true,
      });
      assert.equal(
        winGuide.stdioCommand.command,
        'C:\\Program Files\\FieldNotes\\FieldNotes.exe',
      );
      assert.equal(
        winGuide.stdioCommand.args[0],
        'C:\\Program Files\\FieldNotes\\resources\\app.asar.unpacked\\dist-cli\\fieldnotes-mcp.mjs',
      );
      assert.equal(winGuide.stdioCommand.env.ELECTRON_RUN_AS_NODE, '1');

      // setupHost with empty PATH (zero system `node`) must succeed using bundled Electron launcher
      const svc = createHostSetupService({
        repoRoot: asarDir,
        baseDataDir: fakeData,
        scratchDir: fakeScratch,
        homeDir: fakeHome,
        electronExecPath: electronWrapper,
        env: { PATH: '', FIELDNOTES_DESKTOP_PACKAGED: '1' },
      });
      try {
        const res = await svc.setupHost('cursor', origin);
        assert.equal(res.ok, true);
        assert.equal(res.handshakeVerified, true);
        assert.equal(res.restartRequired, true);
        assert.match(res.message, /握手自检通过/);
        assert.match(res.message, /重启|restart host/i);

        // Launcher script itself succeeds under cwd=/tmp and PATH=''
        const launcherExchange = await runMcpStdioExchange({
          command: guide.launcherPaths.posix,
          args: [],
          cwd: os.tmpdir(),
          env: {
            PATH: '',
            FIELDNOTES_URL: origin,
          },
          requests: [
            { jsonrpc: '2.0', id: 1, method: 'initialize' },
            { jsonrpc: '2.0', id: 2, method: 'tools/list' },
          ],
        });
        assert.equal(launcherExchange.exitCode, 0);
        assert.equal(launcherExchange.frames.length, 2);
      } finally {
        svc.closeAllSessions();
      }

      // Failing MCP binary must fail closed in setupHost and return HTTP 502 on route (never 200 connected)
      const brokenSvc = createHostSetupService({
        repoRoot: asarDir,
        baseDataDir: fakeData,
        scratchDir: fakeScratch,
        homeDir: fakeHome,
        electronExecPath: path.join(tmpRoot, 'does-not-exist-electron'),
        env: { PATH: '', FIELDNOTES_DESKTOP_PACKAGED: '1' },
      });
      const failRes = await brokenSvc.setupHost('cindy', origin);
      assert.equal(failRes.ok, false);
      assert.equal(failRes.handshakeVerified, false);
      assert.equal(failRes.host.ready, false);

      const brokenApp = await createApp({
        inMemory: true,
        dataDir: fakeData,
        scratchDir: fakeScratch,
        enableFrontend: false,
        seedOnBoot: false,
        env: {
          PATH: '',
          FIELDNOTES_APP_ROOT: unpackedDir,
          FIELDNOTES_DESKTOP_PACKAGED: '1',
          FIELDNOTES_ELECTRON_EXEC_PATH: path.join(tmpRoot, 'does-not-exist-electron'),
        },
      });
      const brokenServer = http.createServer(brokenApp.app);
      await new Promise<void>((r) => brokenServer.listen(0, '127.0.0.1', r));
      const brokenOrigin = `http://127.0.0.1:${(brokenServer.address() as AddressInfo).port}`;
      try {
        const httpRes = await fetch(`${brokenOrigin}/api/mcp/hosts/cursor/setup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        assert.equal(httpRes.status, 502);
        const body = (await httpRes.json()) as {
          ok: boolean;
          handshakeVerified: boolean;
        };
        assert.equal(body.ok, false);
        assert.equal(body.handshakeVerified, false);
      } finally {
        await new Promise<void>((resolve) => {
          brokenServer.close(() => resolve());
          brokenServer.closeAllConnections?.();
        });
        await brokenApp.close();
      }
    } finally {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('#6 [P1] installs Claude Code config into writable ~/.claude.json & ~/.claude/skills when app directory is chmod a-w read-only', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r6-ro-'));
    const roPkgDir = path.join(tmpRoot, 'ro-app');
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeData = path.join(tmpRoot, 'data');
    const fakeScratch = path.join(tmpRoot, 'scratch');
    await fs.mkdir(path.join(roPkgDir, 'skills', 'fieldnotes'), {
      recursive: true,
    });
    await fs.mkdir(path.join(roPkgDir, 'dist-cli'), { recursive: true });
    await fs.mkdir(path.join(roPkgDir, 'dist'), { recursive: true });
    await fs.mkdir(fakeHome, { recursive: true });
    await fs.copyFile(
      path.join(REPO_ROOT, 'package.json'),
      path.join(roPkgDir, 'package.json'),
    );
    await fs.copyFile(
      path.join(REPO_ROOT, 'skills', 'fieldnotes', 'SKILL.md'),
      path.join(roPkgDir, 'skills', 'fieldnotes', 'SKILL.md'),
    );
    await fs.copyFile(
      path.join(sharedDistCliDir, 'fieldnotes-mcp.mjs'),
      path.join(roPkgDir, 'dist-cli', 'fieldnotes-mcp.mjs'),
    );
    await fs.writeFile(
      path.join(roPkgDir, 'dist', 'index.html'),
      '<!doctype html><html></html>\n',
      'utf8',
    );
    await fs.symlink(
      path.join(REPO_ROOT, 'node_modules'),
      path.join(roPkgDir, 'node_modules'),
    );
    await fs.mkdir(path.join(roPkgDir, 'server'), { recursive: true });
    await fs.symlink(
      path.join(REPO_ROOT, 'server', 'skills'),
      path.join(roPkgDir, 'server', 'skills'),
    );

    const nodeBinCopy = path.join(roPkgDir, 'node');
    await fs.copyFile(process.execPath, nodeBinCopy);
    await fs.chmod(nodeBinCopy, 0o755);

    // Simulate strictly read-only installation mount (.dmg / Program Files / chmod -R a-w)
    await chmodTreeReadOnly(roPkgDir);

    const appInstance = await createApp({
      inMemory: true,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      enableFrontend: false,
      seedOnBoot: false,
      homeDir: fakeHome,
      env: {
        HOME: fakeHome,
        FIELDNOTES_APP_ROOT: roPkgDir,
        FIELDNOTES_DESKTOP_PACKAGED: '1',
        FIELDNOTES_ELECTRON_EXEC_PATH: process.execPath,
      },
    });
    const server = http.createServer(appInstance.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // First install
      const firstRes = await fetch(`${origin}/api/mcp/hosts/claude_code/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(firstRes.status, 200);
      const firstJson = (await firstRes.json()) as {
        ok: boolean;
        handshakeVerified: boolean;
        host: { pluginConfigured: boolean; configPath: string };
      };
      assert.equal(firstJson.ok, true);
      assert.equal(firstJson.handshakeVerified, true);
      assert.equal(firstJson.host.pluginConfigured, true);
      assert.equal(firstJson.host.configPath, '~/.claude.json');

      // Reinstall idempotently
      const secondRes = await fetch(`${origin}/api/mcp/hosts/claude_code/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(secondRes.status, 200);

      // Status read returns 200 + configured
      const statusRes = await fetch(`${origin}/api/mcp/hosts/status`);
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as {
        hosts: Array<{ id: string; pluginConfigured: boolean }>;
      };
      assert.equal(
        statusJson.hosts.find((h) => h.id === 'claude_code')?.pluginConfigured,
        true,
      );

      // Verify actual disk targets in fakeHome
      const claudeCfg = JSON.parse(
        await fs.readFile(path.join(fakeHome, '.claude.json'), 'utf8'),
      ) as { mcpServers?: { fieldnotes?: { command: string } } };
      assert.ok(claudeCfg.mcpServers?.fieldnotes?.command);
      const skillText = await fs.readFile(
        path.join(fakeHome, '.claude', 'skills', 'fieldnotes', 'SKILL.md'),
        'utf8',
      );
      assert.match(skillText, /fieldnotes_list_projects/);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      await appInstance.close();
      await chmodTreeWritable(roPkgDir);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('#7 [P1] never breaks live-PID aged startup.lock (>30s), immediately reclaims dead-PID locks, releases startup.lock after fieldnotes serve binds, and prevents concurrent startup races', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r7-lock-'));
    const dataDir = path.join(tmpRoot, 'lock-dir');
    const lockPath = getStartupLockPath(dataDir);
    await fs.mkdir(dataDir, { recursive: true });

    // 1. Live-PID lock older than 30s must NEVER be broken
    const agedLivePayload = JSON.stringify({
      pid: process.pid,
      createdAt: new Date(Date.now() - 40_000).toISOString(),
    });
    await fs.writeFile(lockPath, agedLivePayload, 'utf8');
    const oldTime = new Date(Date.now() - 40_000);
    await fs.utimes(lockPath, oldTime, oldTime);

    await assert.rejects(
      () =>
        withStartupLock(dataDir, async () => 'should-not-run', {
          waitTimeoutMs: 250,
          staleMs: 1_000,
        }),
      /Timed out waiting for FieldNotes startup lock/,
    );
    assert.equal(fsSync.existsSync(lockPath), true);
    await fs.rm(lockPath, { force: true });

    // 2. Dead-PID lock must be reclaimed immediately even with huge staleMs
    await fs.writeFile(
      lockPath,
      JSON.stringify({
        pid: 2147483646,
        createdAt: new Date().toISOString(),
      }),
      'utf8',
    );
    const ran = await withStartupLock(dataDir, async () => 'reclaimed', {
      staleMs: 60_000,
      waitTimeoutMs: 500,
    });
    assert.equal(ran, 'reclaimed');
    assert.equal(fsSync.existsSync(lockPath), false);

    // 3. `fieldnotes serve` must release startup.lock after writing instance.json + 3 concurrent processes must not double-open
    const raceDataDir = path.join(tmpRoot, 'race-data');
    const fieldnotesBin = path.join(sharedDistCliDir, 'fieldnotes.mjs');
    const children: ChildProcess[] = [];

    try {
      for (let i = 0; i < 3; i += 1) {
        children.push(
          spawn(process.execPath, [fieldnotesBin, 'serve', '--port', '0'], {
            cwd: sharedBuildRoot,
            env: {
              ...process.env,
              FIELDNOTES_APP_ROOT: sharedBuildRoot,
              FIELDNOTES_DATA_DIR: raceDataDir,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          }),
        );
      }

      const logs: string[] = ['', '', ''];
      const exits: Array<number | null> = [null, null, null];
      children.forEach((child, idx) => {
        child.stdout?.on('data', (c: Buffer) => {
          logs[idx] += c.toString();
        });
        child.stderr?.on('data', (c: Buffer) => {
          logs[idx] += c.toString();
        });
        child.once('exit', (code) => {
          exits[idx] = code;
        });
      });

      // Wait until at least one stays running and reports Ready while the peers either reuse or exit cleanly
      const deadline = Date.now() + 20_000;
      let ownerIdx = -1;
      while (Date.now() < deadline) {
        ownerIdx = logs.findIndex((l) => /Ready on http:\/\/127\.0\.0\.1:\d+/.test(l));
        const peersHandled =
          ownerIdx >= 0 &&
          exits.every((code, idx) => idx === ownerIdx || code === 0);
        if (peersHandled) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      assert.ok(ownerIdx >= 0, `No winner became ready. Logs:\n${logs.join('\n---\n')}`);
      assert.equal(exits[ownerIdx], null, 'Winner server must stay alive');
      assert.equal(
        fsSync.existsSync(getStartupLockPath(raceDataDir)),
        false,
        'startup.lock must be released immediately after boot completes',
      );
      for (let i = 0; i < 3; i += 1) {
        if (i !== ownerIdx) {
          assert.equal(exits[i], 0, `Peer #${i} exited with ${String(exits[i])}: ${logs[i]}`);
          assert.match(logs[i]!, /Reusing active FieldNotes instance/);
        }
      }
    } finally {
      await Promise.all(children.map((c) => stopChildSafely(c)));
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('#8 [P1] rejects symlink instance.json, rejects dead-PID hijacked ports, verifies FieldNotes /api/health identity, and enforces redirect=error', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r8-security-'));
    const serversToClose: http.Server[] = [];

    const listenCustom = async (
      handler: http.RequestListener,
    ): Promise<{ server: http.Server; origin: string }> => {
      const s = http.createServer(handler);
      serversToClose.push(s);
      await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
      const port = (s.address() as AddressInfo).port;
      return { server: s, origin: `http://127.0.0.1:${port}` };
    };

    try {
      // 1. Symlink instance.json must be rejected by lstat
      const symDir = path.join(tmpRoot, 'sym-dir');
      await fs.mkdir(symDir, { recursive: true });
      const targetJson = path.join(tmpRoot, 'real-instance.json');
      await fs.writeFile(
        targetJson,
        JSON.stringify({
          app: 'fieldnotes',
          instanceId: 'sym-1',
          pid: process.pid,
          host: '127.0.0.1',
          port: 3000,
          origin: 'http://127.0.0.1:3000',
          dataDirHash: computeDataDirHash(symDir),
          role: 'desktop',
          frontendEnabled: true,
          startedAt: new Date().toISOString(),
        }),
      );
      await fs.symlink(targetJson, path.join(symDir, 'instance.json'));
      assert.equal(await discoverActiveInstance(symDir), null);

      // 2. Dead PID 2147483647 even if port responds 200 OK must be rejected before probing
      const hijacked = await listenCustom((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            app: 'fieldnotes',
            instanceId: 'dead-1',
            dataDirHash: computeDataDirHash(path.join(tmpRoot, 'dead-dir')),
          }),
        );
      });
      const deadDir = path.join(tmpRoot, 'dead-dir');
      writeInstanceRecord(deadDir, {
        app: 'fieldnotes',
        instanceId: 'dead-1',
        pid: 2147483647,
        host: '127.0.0.1',
        port: Number(new URL(hijacked.origin).port),
        origin: hijacked.origin,
        dataDirHash: computeDataDirHash(deadDir),
        role: 'desktop',
        frontendEnabled: true,
        startedAt: new Date().toISOString(),
      });
      assert.equal(await discoverActiveInstance(deadDir), null);
      assert.equal(
        fsSync.existsSync(path.join(deadDir, 'instance.json')),
        false,
        'Stale dead-PID instance.json should be cleaned up',
      );

      // 3. Unrelated HTTP 200 service { status: "ok" } fails identity probe and MCP rejects without forwarding
      const fakeWeb = await listenCustom((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
      });
      const fakeProbe = await probeFieldnotesInstance(fakeWeb.origin);
      assert.equal(fakeProbe.ok, false);

      const nonFnMcp = await runMcpStdioExchange({
        command: process.execPath,
        args: [path.join(sharedDistCliDir, 'fieldnotes-mcp.mjs')],
        cwd: sharedBuildRoot,
        env: {
          ...process.env,
          FIELDNOTES_APP_ROOT: sharedBuildRoot,
          FIELDNOTES_URL: fakeWeb.origin,
          FIELDNOTES_AUTO_START: 'false',
        },
        requests: [{ jsonrpc: '2.0', id: 1, method: 'initialize' }],
      });
      assert.equal(nonFnMcp.exitCode, 1);
      const errFrame = nonFnMcp.frames[0]?.payload as { error?: { message: string } };
      assert.match(errFrame?.error?.message ?? '', /not reachable|verification|FieldNotes/i);

      // 4. Redirect 302 on /api/health and /api/mcp rejected via redirect: 'error'
      const redirector = await listenCustom((req, res) => {
        if (req.url?.startsWith('/api/health')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              app: 'fieldnotes',
              instanceId: 'redir-id',
              dataDirHash: 'hash',
            }),
          );
          return;
        }
        res.writeHead(302, { Location: 'https://example.org/evil' });
        res.end();
      });
      const healthRedirector = await listenCustom((_req, res) => {
        res.writeHead(302, { Location: fakeWeb.origin });
        res.end();
      });
      assert.equal((await probeFieldnotesInstance(healthRedirector.origin)).ok, false);

      const mcpRedirectRes = await runMcpStdioExchange({
        command: process.execPath,
        args: [path.join(sharedDistCliDir, 'fieldnotes-mcp.mjs')],
        cwd: sharedBuildRoot,
        env: {
          ...process.env,
          FIELDNOTES_APP_ROOT: sharedBuildRoot,
          FIELDNOTES_URL: redirector.origin,
          FIELDNOTES_AUTO_START: 'false',
        },
        requests: [{ jsonrpc: '2.0', id: 1, method: 'initialize' }],
      });
      assert.equal(
        Boolean((mcpRedirectRes.frames[0]?.payload as { error?: unknown })?.error),
        true,
      );
    } finally {
      await Promise.all(
        serversToClose.map(
          (s) =>
            new Promise<void>((resolve) => {
              s.close(() => resolve());
              s.closeAllConnections?.();
            }),
        ),
      );
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('#9 [P1] prevents both cold-start and disconnect failover in desktopLifecycle from double-opening PGlite held by a headless instance', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r9-headless-'));
    const dataDir = path.join(tmpRoot, 'data');
    await fs.mkdir(dataDir, { recursive: true });
    const dataDirHash = computeDataDirHash(dataDir);

    let createAppCalls = 0;
    const mockCreateApp = (async () => {
      createAppCalls += 1;
      return createApp({
        inMemory: true,
        dataDir,
        enableFrontend: true,
        seedOnBoot: false,
        mode: 'production',
      });
    }) as unknown as typeof createApp;

    const headlessRecord = {
      app: 'fieldnotes' as const,
      instanceId: 'headless-1',
      pid: process.pid,
      host: '127.0.0.1' as const,
      port: 49111,
      origin: 'http://127.0.0.1:49111',
      dataDirHash,
      role: 'server' as const,
      frontendEnabled: false,
      startedAt: new Date().toISOString(),
    };

    try {
      // Case A: Cold start while headless backend holds database -> throws EDATADIR_HEADLESS_BUSY, 0 createApp calls
      await assert.rejects(
        () =>
          createDesktopBackendController({
            baseDataDir: dataDir,
            preferredPort: 0,
            pollIntervalMs: 0,
            headlessTakeoverWaitMs: 60,
            headlessTakeoverPollMs: 20,
            createAppFn: mockCreateApp,
            discoverFn: async () => ({
              record: headlessRecord,
              origin: headlessRecord.origin,
              mcpUrl: `${headlessRecord.origin}/api/mcp`,
              healthUrl: `${headlessRecord.origin}/api/health`,
            }),
            inspectPgdataLockFn: () => ({
              locked: true,
              holderPid: process.pid,
              lockId: 'lock-1',
            }),
          }),
        (err: unknown) =>
          err instanceof DesktopDataDirHeadlessBusyError &&
          err.code === 'EDATADIR_HEADLESS_BUSY',
      );
      assert.equal(createAppCalls, 0);

      // Case B: Reused frontend-enabled server drops while pgdata lock is still held by a headless peer ->
      // waits in controlled state (0 createApp calls), then cleanly boots ONCE after lock releases
      let phase: 'initial_reused' | 'headless_locked' | 'released' = 'initial_reused';
      let healthCheckHealthy = true;
      const busyEvents: DesktopDataDirHeadlessBusyError[] = [];
      const originsChanged: string[] = [];

      const ctrl = await createDesktopBackendController({
        baseDataDir: dataDir,
        preferredPort: 0,
        pollIntervalMs: 0,
        failoverThreshold: 1,
        headlessTakeoverWaitMs: 60,
        headlessTakeoverPollMs: 20,
        createAppFn: mockCreateApp,
        onBackendBusy: (err) => busyEvents.push(err),
        onOriginChanged: (orig) => originsChanged.push(orig),
        discoverFn: async () => {
          if (phase === 'initial_reused') {
            return {
              record: { ...headlessRecord, instanceId: 'front-1', frontendEnabled: true },
              origin: headlessRecord.origin,
              mcpUrl: `${headlessRecord.origin}/api/mcp`,
              healthUrl: `${headlessRecord.origin}/api/health`,
            };
          }
          if (phase === 'headless_locked') {
            return {
              record: headlessRecord,
              origin: headlessRecord.origin,
              mcpUrl: `${headlessRecord.origin}/api/mcp`,
              healthUrl: `${headlessRecord.origin}/api/health`,
            };
          }
          return null;
        },
        inspectPgdataLockFn: () =>
          phase === 'headless_locked'
            ? { locked: true, holderPid: process.pid, lockId: 'lock-2' }
            : { locked: false, holderPid: null, lockId: null },
        fetchFn: (async () => {
          if (!healthCheckHealthy) {
            throw new Error('ECONNREFUSED');
          }
          return new Response(
            JSON.stringify({
              ok: true,
              app: 'fieldnotes',
              instanceId: 'front-1',
              dataDirHash,
            }),
            { status: 200 },
          );
        }) as typeof fetch,
      });

      try {
        assert.equal(ctrl.getMode(), 'reused');
        phase = 'headless_locked';
        healthCheckHealthy = false;
        await ctrl.checkExternalHealthNow();

        // Still waiting cleanly; never called createApp to double-open!
        assert.equal(createAppCalls, 0);
        assert.equal(ctrl.isWaitingForHeadlessRelease(), true);
        assert.equal(busyEvents.length, 1);

        // Once headless releases lock, next check tick cleanly takes over once
        phase = 'released';
        await ctrl.checkExternalHealthNow();
        assert.equal(createAppCalls, 1);
        assert.equal(ctrl.isWaitingForHeadlessRelease(), false);
        assert.equal(ctrl.getMode(), 'embedded');
        assert.equal(originsChanged.length, 1);
      } finally {
        await ctrl.stop();
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('#10 [P1] unwraps official Windows npm 11 NODE_EXE/NPM_CLI_JS .cmd shims directly to node.exe without UnsafeWindowsBatchArgumentError', () => {
    const npmCmdContent = [
      ':: Created by npm, please don\'t edit manually.',
      '@ECHO OFF',
      'SETLOCAL',
      'SET "NODE_EXE=%~dp0\\node.exe"',
      'IF NOT EXIST "%NODE_EXE%" (',
      '  SET "NODE_EXE=node"',
      ')',
      'SET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"',
      'FOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_CLI_JS%" prefix -g\') DO (',
      '  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"',
      ')',
      'IF EXIST "%NPM_PREFIX_NPM_CLI_JS%" (',
      '  SET "NPM_CLI_JS=%NPM_PREFIX_NPM_CLI_JS%"',
      ')',
      '"%NODE_EXE%" "%NPM_CLI_JS%" %*',
      '',
    ].join('\r\n');

    const files = new Map<string, string>([
      ['C:\\Program Files\\nodejs\\node.exe', 'MZ'],
      ['C:\\Program Files\\nodejs\\npm.cmd', npmCmdContent],
      ['C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js', 'console.log(1);'],
      ['C:\\Tools\\unknown.cmd', '@echo off\r\necho custom %*\r\n'],
    ]);
    const fsOps: CliResolverFsOps = {
      statSync: (p) => ({
        isFile: () => files.has(p),
        isDirectory: () => false,
      }),
      accessSync: () => undefined,
      readdirSync: () => [],
      readFileSync: (p) => files.get(p) ?? '',
    };

    const target = resolveCliSpawnTarget(
      'npm',
      [
        'install',
        '--prefix',
        'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm',
        '@anthropic-ai/claude-code',
      ],
      {
        platform: 'win32',
        env: { Path: 'C:\\Program Files\\nodejs' },
        fsOps,
      },
    );

    assert.ok(target);
    assert.equal(target.shimKind, 'win32_node_cmd_shim');
    assert.equal(target.shell, false);
    assert.equal(target.command, 'C:\\Program Files\\nodejs\\node.exe');
    assert.equal(
      target.args[0],
      'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
    );
    assert.equal(
      target.args[3],
      'C:\\Users\\Alice Smith\\AppData\\Roaming\\npm',
    );
    assert.equal(target.args[4], '@anthropic-ai/claude-code');

    assert.throws(
      () =>
        resolveCliSpawnTarget('unknown', ['a&b'], {
          platform: 'win32',
          env: { Path: 'C:\\Tools' },
          fsOps,
        }),
      UnsafeWindowsBatchArgumentError,
    );
  });

  it('#11 [P1] losslessly merges JSONC configs (comments, trailing commas, URLs in strings) and aborts without touching corrupt JSON or TOML files', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r11-config-'));
    const fakeHome = path.join(tmpRoot, 'home');
    const fakeData = path.join(tmpRoot, 'data');
    const fakeScratch = path.join(tmpRoot, 'scratch');

    const appInstance = await createApp({
      inMemory: true,
      dataDir: fakeData,
      scratchDir: fakeScratch,
      enableFrontend: false,
      seedOnBoot: false,
    });
    const server = http.createServer(appInstance.app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // 1. Seed valid JSONC ~/.cursor/mcp.json containing comments, URL inside string, trailing comma, and existing server
      const cursorDir = path.join(fakeHome, '.cursor');
      const cursorMcpPath = path.join(cursorDir, 'mcp.json');
      await fs.mkdir(cursorDir, { recursive: true });
      await fs.writeFile(
        cursorMcpPath,
        [
          '{',
          '  // user single-line comment',
          '  /* multi-line',
          '     block comment */',
          '  "mcpServers": {',
          '    "existing_tool": {',
          '      "command": "node",',
          '      "env": { "API_URL": "http://127.0.0.1:8080/*keep*/" },',
          '    },',
          '  },',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );

      const svc = createHostSetupService({
        repoRoot: REPO_ROOT,
        baseDataDir: fakeData,
        scratchDir: fakeScratch,
        homeDir: fakeHome,
      });
      try {
        const cursorRes = await svc.setupHost('cursor', origin);
        assert.equal(cursorRes.ok, true);
        const mergedCursor = JSON.parse(
          await fs.readFile(cursorMcpPath, 'utf8'),
        ) as {
          mcpServers: Record<string, { env?: Record<string, string> }>;
        };
        assert.equal(
          mergedCursor.mcpServers.existing_tool?.env?.API_URL,
          'http://127.0.0.1:8080/*keep*/',
        );
        assert.ok(mergedCursor.mcpServers.fieldnotes);

        // 2. Also verify install-plugin CLI preserves JSONC comments/trailing commas in existing ~/.claude.json
        const claudePath = path.join(fakeHome, '.claude.json');
        await fs.writeFile(
          claudePath,
          '{\n  // keep\n  "mcpServers": { "other": { "command": "npx", }, },\n}\n',
          'utf8',
        );
        const installMod = (await import(
          pathToFileURL(path.join(REPO_ROOT, 'scripts', 'install-plugin.ts')).href
        )) as { runInstallPluginCli(argv?: string[]): Promise<void> };
        await withRestoredEnv(async () => {
          process.env.HOME = fakeHome;
          process.env.FIELDNOTES_DATA_DIR = fakeData;
          await installMod.runInstallPluginCli([
            '--host=claude_code',
            `--url=${origin}`,
          ]);
        });
        const mergedClaude = JSON.parse(
          await fs.readFile(claudePath, 'utf8'),
        ) as { mcpServers: Record<string, unknown> };
        assert.ok(mergedClaude.mcpServers.other);
        assert.ok(mergedClaude.mcpServers.fieldnotes);

        // 3. Corrupt JSON file must reject without altering original bytes
        const corruptJsonBytes = Buffer.from('{ "mcpServers": broken ', 'utf8');
        await fs.writeFile(cursorMcpPath, corruptJsonBytes);
        await assert.rejects(() => svc.setupHost('cursor', origin));
        assert.deepEqual(await fs.readFile(cursorMcpPath), corruptJsonBytes);

        // 4. Corrupt Codex config.toml must reject without altering original bytes
        const codexDir = path.join(fakeHome, '.codex');
        const codexTomlPath = path.join(codexDir, 'config.toml');
        await fs.mkdir(codexDir, { recursive: true });
        const corruptTomlBytes = Buffer.from('[mcp_servers.unclosed\nkey = "ok"\n', 'utf8');
        await fs.writeFile(codexTomlPath, corruptTomlBytes);
        await assert.rejects(() => svc.setupHost('codex', origin));
        assert.deepEqual(await fs.readFile(codexTomlPath), corruptTomlBytes);
      } finally {
        svc.closeAllSessions();
      }
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      await appInstance.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('#12 [P2] blocks same-origin blob: URLs via protocol-first check and wires global web-contents-created guards in electron/main.cjs', async () => {
    const allowedOrigin = 'http://127.0.0.1:3000';
    const securityPolicy = req(
      path.join(REPO_ROOT, 'electron', 'securityPolicy.cjs'),
    ) as {
      evaluateDesktopNavigation(
        target: string,
        allowed: string,
      ): { action: string };
    };

    for (const checkFn of [
      evaluateDesktopNavigation,
      securityPolicy.evaluateDesktopNavigation,
    ]) {
      assert.equal(
        checkFn('blob:http://127.0.0.1:3000/550e8400-e29b-41d4-a716-446655440000', allowedOrigin)
          .action,
        'deny',
      );
      assert.equal(checkFn('file:///etc/passwd', allowedOrigin).action, 'deny');
      assert.equal(checkFn('javascript:alert(1)', allowedOrigin).action, 'deny');
      assert.equal(checkFn('data:text/html,hi', allowedOrigin).action, 'deny');
      assert.equal(
        checkFn('http://127.0.0.1:3000/?project=test', allowedOrigin).action,
        'allow',
      );
      assert.equal(
        checkFn('https://example.org/docs', allowedOrigin).action,
        'open_external',
      );
    }

    const mainCjsSrc = await fs.readFile(
      path.join(REPO_ROOT, 'electron', 'main.cjs'),
      'utf8',
    );
    assert.match(mainCjsSrc, /app\.on\(\s*['"]web-contents-created['"]/);
    assert.match(mainCjsSrc, /attachWebContentsNavigationGuards/);
    assert.match(mainCjsSrc, /['"]will-navigate['"]/);
    assert.match(mainCjsSrc, /['"]will-redirect['"]/);
    assert.match(mainCjsSrc, /['"]will-attach-webview['"]/);
    assert.match(mainCjsSrc, /setWindowOpenHandler/);
    assert.match(mainCjsSrc, /overrideBrowserWindowOptions/);
  });

  it('#13 [P2] enforces strict controlled node_modules / node_modules\\.bin boundaries when unwrapping Windows .cmd shims', () => {
    const files = new Map<string, string>([
      [
        'C:\\npm-global\\good.cmd',
        '@node "%dp0%\\node_modules\\pkg\\cli.js" %*\r\n',
      ],
      ['C:\\npm-global\\node_modules\\pkg\\cli.js', 'ok'],
      [
        'C:\\repo\\node_modules\\.bin\\local.cmd',
        '"%_prog%" "%~dp0\\..\\pkg\\cli.js" %*\r\n',
      ],
      ['C:\\repo\\node_modules\\pkg\\cli.js', 'ok'],
      [
        'C:\\repo\\node_modules\\.bin\\pnpm-bin.cmd',
        '"%_prog%" "%~dp0\\..\\.pnpm\\pkg@1.0.0\\node_modules\\pkg\\cli.js" %*\r\n',
      ],
      [
        'C:\\repo\\node_modules\\.pnpm\\pkg@1.0.0\\node_modules\\pkg\\cli.js',
        'ok',
      ],
      [
        'C:\\tools\\escape.cmd',
        '"%dp0%\\node.exe" "%~dp0\\..\\other\\node_modules\\a.js" %*\r\n',
      ],
      ['C:\\other\\node_modules\\a.js', 'evil'],
      [
        'C:\\repo\\node_modules\\.bin\\escape-bin.cmd',
        '"%_prog%" "%~dp0\\..\\..\\other\\node_modules\\a.js" %*\r\n',
      ],
    ]);
    const fsOps: CliResolverFsOps = {
      statSync: (p) => ({
        isFile: () => files.has(p),
        isDirectory: () => false,
      }),
      accessSync: () => undefined,
      readdirSync: () => [],
      readFileSync: (p) => files.get(p) ?? '',
    };

    const goodGlobal = resolveCliSpawnTarget('C:\\npm-global\\good.cmd', ['--v'], {
      platform: 'win32',
      fsOps,
      nodeExecPath: 'node.exe',
    });
    assert.equal(goodGlobal?.shimKind, 'win32_node_cmd_shim');
    assert.equal(goodGlobal?.args[0], 'C:\\npm-global\\node_modules\\pkg\\cli.js');

    const goodLocalBin = resolveCliSpawnTarget(
      'C:\\repo\\node_modules\\.bin\\local.cmd',
      ['--v'],
      { platform: 'win32', fsOps, nodeExecPath: 'node.exe' },
    );
    assert.equal(goodLocalBin?.shimKind, 'win32_node_cmd_shim');
    assert.equal(goodLocalBin?.args[0], 'C:\\repo\\node_modules\\pkg\\cli.js');

    const goodPnpmBin = resolveCliSpawnTarget(
      'C:\\repo\\node_modules\\.bin\\pnpm-bin.cmd',
      ['--v'],
      { platform: 'win32', fsOps, nodeExecPath: 'node.exe' },
    );
    assert.equal(goodPnpmBin?.shimKind, 'win32_node_cmd_shim');
    assert.equal(
      goodPnpmBin?.args[0],
      'C:\\repo\\node_modules\\.pnpm\\pkg@1.0.0\\node_modules\\pkg\\cli.js',
    );

    const rejectedToolsEscape = resolveCliSpawnTarget(
      'C:\\tools\\escape.cmd',
      ['--safe'],
      { platform: 'win32', fsOps, nodeExecPath: 'node.exe' },
    );
    assert.notEqual(rejectedToolsEscape?.shimKind, 'win32_node_cmd_shim');

    const rejectedBinEscape = resolveCliSpawnTarget(
      'C:\\repo\\node_modules\\.bin\\escape-bin.cmd',
      ['--safe'],
      { platform: 'win32', fsOps, nodeExecPath: 'node.exe' },
    );
    assert.notEqual(rejectedBinEscape?.shimKind, 'win32_node_cmd_shim');
  });

  it('#14 [P2] keeps at most 1 filled #1A4BE0 primary CTA in SidekickModelSetupCard and removes Chinese "4 个槽位"/"槽位" copy', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        LocaleProvider,
        { locale: 'zh', setLocale: () => {} },
        React.createElement(SidekickModelSetupCard, {
          modelStatus: null,
          onStatusUpdated: () => {},
        }),
      ),
    );

    const primaryBlueBtns = html.match(/bg-\[#1A4BE0\][^"]*cursor-pointer/g) ?? [];
    assert.ok(
      primaryBlueBtns.length <= 1,
      `Expected <= 1 filled #1A4BE0 button, found ${primaryBlueBtns.length}`,
    );
    assert.equal(html.includes('4 个槽位'), false);
    assert.equal(html.includes('槽位'), false);
  });

  it('#15 [P2] scopes .github/workflows/ci.yml on.push.branches and on.pull_request.branches to [main] only', async () => {
    const ciDoc = yaml.load(
      await fs.readFile(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'),
    ) as {
      on?: {
        push?: { branches?: string[] };
        pull_request?: { branches?: string[] };
      };
    };
    assert.deepEqual(ciDoc.on?.push?.branches, ['main']);
    assert.deepEqual(ciDoc.on?.pull_request?.branches, ['main']);
  });

  it('#16 [P2] runs scripts/run-mcp.mjs cleanly via public tsx/cli export when dist-cli/ is absent', async () => {
    const srcCopy = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r16-src-'));
    const dataDir = path.join(srcCopy, 'data');
    const appInstance = await createApp({
      inMemory: true,
      dataDir,
      enableFrontend: false,
      seedOnBoot: false,
    });
    const httpServer = http.createServer(appInstance.app);
    await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    try {
      await fs.symlink(
        path.join(REPO_ROOT, 'node_modules'),
        path.join(srcCopy, 'node_modules'),
      );
      await fs.symlink(
        path.join(REPO_ROOT, 'server'),
        path.join(srcCopy, 'server'),
      );
      await fs.mkdir(path.join(srcCopy, 'scripts'), { recursive: true });
      await fs.copyFile(
        path.join(REPO_ROOT, 'scripts', 'run-mcp.mjs'),
        path.join(srcCopy, 'scripts', 'run-mcp.mjs'),
      );
      await fs.symlink(
        path.join(REPO_ROOT, 'skills'),
        path.join(srcCopy, 'skills'),
      );
      await fs.symlink(
        path.join(REPO_ROOT, '.agents'),
        path.join(srcCopy, '.agents'),
      );
      await fs.copyFile(
        path.join(REPO_ROOT, 'package.json'),
        path.join(srcCopy, 'package.json'),
      );
      await fs.mkdir(path.join(srcCopy, 'dist'), { recursive: true });
      await fs.writeFile(
        path.join(srcCopy, 'dist', 'index.html'),
        '<!doctype html><html></html>\n',
        'utf8',
      );
      assert.equal(fsSync.existsSync(path.join(srcCopy, 'dist-cli')), false);

      const res = await runMcpStdioExchange({
        command: process.execPath,
        args: [path.join(srcCopy, 'scripts', 'run-mcp.mjs')],
        cwd: srcCopy,
        env: {
          ...process.env,
          FIELDNOTES_APP_ROOT: srcCopy,
          FIELDNOTES_DATA_DIR: dataDir,
          FIELDNOTES_URL: origin,
          DISABLE_HMR: 'true',
        },
        requests: [
          { jsonrpc: '2.0', id: 1, method: 'initialize' },
          { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        ],
        timeoutMs: 25_000,
      });
      assert.equal(res.exitCode, 0, `stderr: ${res.stderr}`);
      assert.equal(res.frames.length, 2);
      assert.equal(
        ((res.frames[1]!.payload as { result: { tools: unknown[] } }).result
          .tools.length),
        11,
      );
    } finally {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      await appInstance.close();
      await fs.rm(srcCopy, { recursive: true, force: true });
    }
  });

  it('#17 [P2] redirects default experience store to writable <userDataDir>/experiences when packaged .agents root is read-only', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r17-xp-'));
    const roPkgRoot = path.join(tmpRoot, 'ro-package');
    const writableDataDir = path.join(tmpRoot, 'user-data');
    const srcAgents = path.join(REPO_ROOT, '.agents');
    const destAgents = path.join(roPkgRoot, '.agents');

    await fs.mkdir(destAgents, { recursive: true });
    await fs.cp(
      path.join(srcAgents, 'experiences'),
      path.join(destAgents, 'experiences'),
      { recursive: true },
    );
    await fs.cp(path.join(srcAgents, 'rules'), path.join(destAgents, 'rules'), {
      recursive: true,
    });
    await fs.copyFile(
      path.join(REPO_ROOT, 'package.json'),
      path.join(roPkgRoot, 'package.json'),
    );

    await chmodTreeReadOnly(roPkgRoot);

    try {
      await withRestoredEnv(async () => {
        delete process.env.FIELDNOTES_EXPERIENCES_DIR;
        process.env.FIELDNOTES_APP_ROOT = roPkgRoot;
        process.env.FIELDNOTES_DESKTOP_PACKAGED = '1';
        process.env.FIELDNOTES_DATA_DIR = writableDataDir;

        clearExperienceSummaryCache();

        const first = ingestExperienceEntry({
          domainSlug: 'ro-seed-check',
          domainTitle: 'Readonly Fallback Domain',
          entry: {
            id: 'ro-entry-1',
            domainSlug: 'ro-seed-check',
            cue: 'readonly-fallback-cue',
            lesson:
              'Redirect default experience mutations to userDataDir when package mount is read-only instead of mutating application resources.',
            evidence:
              'Compared against read-only package baseline which fails with EACCES, writing via userDataDir prevented errors and eliminated crashes.',
            attribution: 'clean_win',
          },
        });
        assert.equal(first.ok, true, first.errors.join('; '));
        assert.equal(
          first.summary?.experiencesDir,
          path.join(writableDataDir, 'experiences'),
        );

        const second = ingestExperienceEntry({
          domainSlug: 'ro-seed-check',
          domainTitle: 'Readonly Fallback Domain',
          entry: {
            id: 'ro-entry-2',
            domainSlug: 'ro-seed-check',
            cue: 'readonly-second-write',
            lesson:
              'Normalize file modes to 0o644 during initial seed copy so repeated INDEX updates remain writable.',
            evidence:
              'Compared against 0o444 copy baseline which blocked secondary writes, explicit 0o644 mode reduced permission failures to zero.',
            attribution: 'verified_gain',
          },
        });
        assert.equal(second.ok, true, second.errors.join('; '));
        assert.equal(
          second.summary?.entriesByDomain['ro-seed-check']?.length,
          2,
        );
      });
    } finally {
      clearExperienceSummaryCache();
      await chmodTreeWritable(roPkgRoot);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
