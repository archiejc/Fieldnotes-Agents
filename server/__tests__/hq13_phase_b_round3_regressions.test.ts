import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { sql } from 'drizzle-orm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parse as parseToml } from 'smol-toml';
import { createApp } from '../app';
import {
  createDatabase,
  getPgdataLockPath,
  inspectPgdataLock,
  PgdataLockError,
  writePgdataStagingInitMarker,
} from '../db/client';
import {
  getStartupLockPath,
  withStartupLock,
} from '../instanceRegistry';
import { upsertValidatedCodexTomlFile } from '../mcp/configFileParser';
import { buildPluginInstallGuide } from '../mcp/hostConfigs';
import {
  parseCodexTomlLaunchSpec,
  SUPPORTED_PLUGIN_HOSTS,
} from '../mcp/hostSetupService';
import { LocaleProvider } from '../../src/domain/i18n';
import type { ModelOnboardingStatus } from '../../src/domain/apiTypes';
import { SidekickModelSetupCard } from '../../src/components/SidekickModelSetupCard';

const execFileAsync = promisify(execFile);
const req = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '../..');
const TSX_CLI = req.resolve('tsx/cli', { paths: [REPO_ROOT] });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256FileSync(filePath: string): string {
  return crypto.createHash('sha256').update(fsSync.readFileSync(filePath)).digest('hex');
}

function computeIntervalOverlapMs(
  intervals: Array<{ start: number; end: number }>,
): number {
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  let maxOverlap = 0;
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = sorted[i - 1]!;
    const curr = sorted[i]!;
    if (curr.start < prev.end) {
      maxOverlap = Math.max(maxOverlap, prev.end - curr.start);
    }
  }
  return maxOverlap;
}

function buildMockModelStatusForRender(): ModelOnboardingStatus {
  return {
    configured: false,
    allSlotsConfigured: false,
    slots: {
      multimodal_ingest: {
        slot: 'multimodal_ingest',
        providerId: null,
        providerKind: null,
        providerLabel: null,
        modelId: null,
        configured: false,
      },
      fast_extract: {
        slot: 'fast_extract',
        providerId: 'prov-codex',
        providerKind: 'codex_cli',
        providerLabel: 'Local Codex CLI',
        modelId: 'default',
        configured: true,
      },
      deep_reasoning: {
        slot: 'deep_reasoning',
        providerId: 'prov-codex',
        providerKind: 'codex_cli',
        providerLabel: 'Local Codex CLI',
        modelId: 'default',
        configured: true,
      },
      embedding: {
        slot: 'embedding',
        providerId: null,
        providerKind: null,
        providerLabel: null,
        modelId: null,
        configured: false,
      },
    },
    providers: [],
    codexCli: {
      installed: true,
      loggedIn: true,
      authMode: 'chatgpt',
      statusText: 'Logged in',
      eligibleSlots: ['fast_extract', 'deep_reasoning'],
      loginHint: 'Run codex login in terminal.',
    },
    envDetected: {
      geminiApiKey: false,
      openaiApiKey: false,
      vertexAdc: false,
    },
    complianceNotice: {
      headline: 'Google Official Subscription & OAuth Compliance Notice',
      summary: 'Use official developer API credentials.',
      prohibitedChannelWarning: 'Clause 6 notice.',
      recommendedChannels: ['Google AI Studio API Key', 'Vertex AI ADC'],
    },
  };
}

describe('hq13 Phase B Round-3 Regression Suite (B2-01..B2-06 + 2 Cleanups)', () => {
  it('B2-01(a): deterministic dead-lock eviction barrier blocks concurrent contender from deleting winner live lock', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r3-b201-barrier-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    const pgdataDir = path.join(tmpRoot, 'data', 'pgdata');
    const bootstrapDb = await createDatabase({ dataDir: pgdataDir, inMemory: false });
    await bootstrapDb.close();

    const lockPath = getPgdataLockPath(pgdataDir);
    await fs.writeFile(
      lockPath,
      `${JSON.stringify({ lockId: 'expired', pid: 2147483647, createdAt: Date.now() - 60_000 })}\n`,
      'utf8',
    );

    let signalBarrierReached: (() => void) | null = null;
    const barrierReached = new Promise<void>((resolve) => {
      signalBarrierReached = resolve;
    });

    const winnerPromise = createDatabase({
      dataDir: pgdataDir,
      inMemory: false,
      _lockTestHooks: {
        onBeforeEvictDeadLock: async () => {
          signalBarrierReached?.();
          await sleep(250);
        },
      },
    });

    await barrierReached;
    const [loser2, loser3] = await Promise.allSettled([
      createDatabase({ dataDir: pgdataDir, inMemory: false }),
      createDatabase({ dataDir: pgdataDir, inMemory: false }),
    ]);

    const winnerDb = await winnerPromise;
    try {
      const inspection = inspectPgdataLock(pgdataDir);
      assert.equal(inspection.locked, true);
      assert.equal(inspection.holderPid, process.pid);
      assert.equal(loser2.status, 'rejected');
      assert.equal(loser3.status, 'rejected');
      assert.ok(
        loser2.reason instanceof PgdataLockError &&
          loser2.reason.code === 'EPGDATALOCKED',
      );
      assert.ok(
        loser3.reason instanceof PgdataLockError &&
          loser3.reason.code === 'EPGDATALOCKED',
      );
    } finally {
      await winnerDb.close();
    }
    assert.equal(inspectPgdataLock(pgdataDir).locked, false);
  });

  it('B2-01(b): 2-subprocess and 3-subprocess races against dead-PID pgdata lock yield strictly 1 winner and 0ms overlap', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r3-b201-subproc-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    const pgdataDir = path.join(tmpRoot, 'data', 'pgdata');
    const seedDb = await createDatabase({ dataDir: pgdataDir, inMemory: false });
    await seedDb.close();

    await fs.symlink(
      path.join(REPO_ROOT, 'node_modules'),
      path.join(tmpRoot, 'node_modules'),
    );

    const childRunnerPath = path.join(tmpRoot, 'race-child.mts');
    await fs.writeFile(
      childRunnerPath,
      [
        `import fsSync from 'node:fs';`,
        `import { sql } from 'drizzle-orm';`,
        `import { createDatabase, PgdataLockError } from ${JSON.stringify(
          pathToFileURL(path.join(REPO_ROOT, 'server', 'db', 'client.ts')).href,
        )};`,
        `const pgdataDir = process.argv[2]!;`,
        `const gateFile = process.argv[3]!;`,
        `while (!fsSync.existsSync(gateFile)) {`,
        `  await new Promise((r) => setTimeout(r, 2));`,
        `}`,
        `try {`,
        `  const dbCtx = await createDatabase({ dataDir: pgdataDir, inMemory: false });`,
        `  const acquiredAt = Date.now();`,
        `  const res = await dbCtx.db.execute(sql\`SELECT count(*)::int AS cnt FROM projects\`);`,
        `  await new Promise((r) => setTimeout(r, 350));`,
        `  const releasingAt = Date.now();`,
        `  await dbCtx.close();`,
        `  process.stdout.write(JSON.stringify({ status: 'winner', acquiredAt, releasingAt, count: (res.rows[0] as any)?.cnt ?? 0 }));`,
        `  process.exit(0);`,
        `} catch (err) {`,
        `  if (err instanceof PgdataLockError && err.code === 'EPGDATALOCKED') {`,
        `    process.stdout.write(JSON.stringify({ status: 'blocked', code: err.code }));`,
        `    process.exit(42);`,
        `  }`,
        `  console.error(err);`,
        `  process.exit(9);`,
        `}`,
      ].join('\n'),
      'utf8',
    );

    const lockPath = getPgdataLockPath(pgdataDir);

    for (const workerCount of [2, 3]) {
      await fs.writeFile(
        lockPath,
        `${JSON.stringify({ lockId: 'expired', pid: 2147483647, createdAt: Date.now() - 120_000 })}\n`,
        'utf8',
      );
      const gateFile = path.join(tmpRoot, `gate-${workerCount}`);
      const workers = Array.from({ length: workerCount }, () =>
        execFileAsync(process.execPath, ['--import', 'tsx', childRunnerPath, pgdataDir, gateFile], {
          cwd: REPO_ROOT,
          env: { ...process.env },
        }).then(
          (res) => ({ code: 0, stdout: res.stdout, stderr: res.stderr }),
          (err: unknown) => {
            const e = err as { code?: number; stdout?: string; stderr?: string };
            return {
              code: typeof e.code === 'number' ? e.code : -1,
              stdout: e.stdout ?? '',
              stderr: e.stderr ?? '',
            };
          },
        ),
      );

      await sleep(80);
      await fs.writeFile(gateFile, 'go\n', 'utf8');
      const results = await Promise.all(workers);

      const winners = results.filter((r) => r.code === 0);
      const blocked = results.filter((r) => r.code === 42);
      assert.equal(
        winners.length,
        1,
        `Expected strictly 1 winner among ${workerCount} contenders; got ${JSON.stringify(results)}`,
      );
      assert.equal(
        blocked.length,
        workerCount - 1,
        `Expected strictly ${workerCount - 1} EPGDATALOCKED rejections; got ${JSON.stringify(results)}`,
      );
      const winPayload = JSON.parse(winners[0]!.stdout) as {
        status: string;
        acquiredAt: number;
        releasingAt: number;
      };
      assert.equal(winPayload.status, 'winner');
      assert.ok(winPayload.releasingAt - winPayload.acquiredAt >= 300);
      assert.equal(inspectPgdataLock(pgdataDir).locked, false);
    }
  });

  it('B2-01(c): 3 concurrent contenders reclaiming dead-PID startup.lock serialize critical sections with 0ms overlap', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r3-b201-startup-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    const baseDataDir = path.join(tmpRoot, 'app-data');
    await fs.mkdir(baseDataDir, { recursive: true });
    const startupLockPath = getStartupLockPath(baseDataDir);
    await fs.writeFile(
      startupLockPath,
      `${JSON.stringify({ lockId: 'expired', pid: 2147483647, createdAt: Date.now() - 120_000 })}\n`,
      'utf8',
    );

    const intervals = await Promise.all(
      [0, 1, 2].map((idx) =>
        withStartupLock(
          baseDataDir,
          async () => {
            const start = Date.now();
            await sleep(80);
            const end = Date.now();
            return { idx, start, end };
          },
          {
            staleMs: 60_000,
            waitTimeoutMs: 10_000,
            pollMs: 10,
            ...(idx === 0
              ? {
                  onBeforeEvictDeadLock: async () => {
                    await sleep(120);
                  },
                }
              : {}),
          },
        ),
      ),
    );

    assert.equal(intervals.length, 3);
    assert.equal(
      computeIntervalOverlapMs(intervals),
      0,
      `Expected 0ms overlap across serialized startup.lock critical sections: ${JSON.stringify(intervals)}`,
    );
    assert.equal(fsSync.existsSync(startupLockPath), false);
  });

  it('B2-02: cold-init SIGKILL at staging PG_VERSION, fixed 30ms/100ms, and final PG_VERSION always recovers cleanly without wiping user data', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r3-b202-sigkill-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    await fs.symlink(
      path.join(REPO_ROOT, 'node_modules'),
      path.join(tmpRoot, 'node_modules'),
    );
    const initChildScript = path.join(tmpRoot, 'cold-init-child.mts');
    await fs.writeFile(
      initChildScript,
      [
        `import { createDatabase } from ${JSON.stringify(
          pathToFileURL(path.join(REPO_ROOT, 'server', 'db', 'client.ts')).href,
        )};`,
        `const pgdataDir = process.argv[2]!;`,
        `const db = await createDatabase({ dataDir: pgdataDir, inMemory: false });`,
        `await new Promise((r) => setTimeout(r, 100));`,
        `await db.close();`,
      ].join('\n'),
      'utf8',
    );

    const runKilledColdInit = async (
      name: string,
      mode:
        | { kind: 'staging_pg_version' }
        | { kind: 'fixed_delay'; delayMs: number }
        | { kind: 'final_pg_version' },
    ) => {
      const parentDir = path.join(tmpRoot, name, 'data');
      const pgdataDir = path.join(parentDir, 'pgdata');
      await fs.mkdir(parentDir, { recursive: true });

      const child: ChildProcess = spawn(
        process.execPath,
        ['--import', 'tsx', initChildScript, pgdataDir],
        {
          cwd: REPO_ROOT,
          env: { ...process.env },
          stdio: ['ignore', 'ignore', 'pipe'],
        },
      );
      let stderrBuf = '';
      child.stderr?.on('data', (c: Buffer | string) => {
        stderrBuf += c.toString();
      });

      let killed = false;
      const exitPromise = new Promise<{ code: number | null; signal: string | null }>(
        (resolve) => {
          child.once('exit', (code, signal) => resolve({ code, signal }));
        },
      );

      if (mode.kind === 'fixed_delay') {
        await sleep(mode.delayMs);
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          killed = true;
        }
      } else {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
          let hit = false;
          if (mode.kind === 'staging_pg_version') {
            try {
              const entries = fsSync.readdirSync(parentDir);
              for (const entry of entries) {
                if (
                  entry.startsWith('.pgdata.init.') &&
                  fsSync.existsSync(path.join(parentDir, entry, 'PG_VERSION'))
                ) {
                  hit = true;
                  break;
                }
              }
            } catch {
              // ignore transient poll error
            }
          } else if (fsSync.existsSync(path.join(pgdataDir, 'PG_VERSION'))) {
            hit = true;
          }

          if (hit) {
            child.kill('SIGKILL');
            killed = true;
            break;
          }
          await new Promise<void>((r) => setImmediate(r));
        }
      }

      const exitOutcome = await exitPromise;
      if (mode.kind === 'staging_pg_version') {
        assert.equal(
          killed,
          true,
          `Expected SIGKILL during staging PG_VERSION write (exit=${JSON.stringify(exitOutcome)}, stderr=${stderrBuf})`,
        );
        assert.equal(exitOutcome.signal, 'SIGKILL');
        // Final pgdata dir MUST NOT exist because SIGKILL happened in sibling staging dir
        assert.equal(
          fsSync.existsSync(pgdataDir),
          false,
          'Final pgdata directory must not exist when cold init is killed before renameSync',
        );
      } else if (mode.kind === 'final_pg_version') {
        assert.equal(
          killed,
          true,
          `Expected SIGKILL at final PG_VERSION appearance (exit=${JSON.stringify(exitOutcome)}, stderr=${stderrBuf})`,
        );
      }

      // Parent immediately recovers on the exact same pgdataDir
      const recovered = await createDatabase({ dataDir: pgdataDir, inMemory: false });
      try {
        await recovered.db.execute(
          sql`INSERT INTO projects (id, title, case_dossier_title) VALUES ('proj_recovered', 'Recovered Study', 'Dossier')`,
        );
      } finally {
        await recovered.close();
      }

      // Residual staging dirs must be completely cleaned up
      const leftovers = (await fs.readdir(parentDir)).filter((entry) =>
        entry.startsWith('.pgdata.init.'),
      );
      assert.deepEqual(leftovers, []);

      // Verify data committed after recovery persists across clean reopen
      const reopened = await createDatabase({ dataDir: pgdataDir, inMemory: false });
      try {
        const res = await reopened.db.execute(
          sql`SELECT title FROM projects WHERE id = 'proj_recovered'`,
        );
        assert.equal((res.rows[0] as { title?: string } | undefined)?.title, 'Recovered Study');
      } finally {
        await reopened.close();
      }
    };

    await runKilledColdInit('case-staging-pgversion', { kind: 'staging_pg_version' });
    await runKilledColdInit('case-fixed-30ms', { kind: 'fixed_delay', delayMs: 30 });
    await runKilledColdInit('case-fixed-100ms', { kind: 'fixed_delay', delayMs: 100 });
    await runKilledColdInit('case-final-pgversion', { kind: 'final_pg_version' });

    // Pre-existing initialized database with committed rows MUST never be reset
    const userPgdata = path.join(tmpRoot, 'existing-user', 'pgdata');
    const dbInit = await createDatabase({ dataDir: userPgdata, inMemory: false });
    await dbInit.db.execute(
      sql`INSERT INTO projects (id, title, case_dossier_title) VALUES ('proj_precious', 'Precious User Data', 'User Dossier')`,
    );
    await dbInit.close();

    const dbReopened = await createDatabase({ dataDir: userPgdata, inMemory: false });
    try {
      const check = await dbReopened.db.execute(
        sql`SELECT title FROM projects WHERE id = 'proj_precious'`,
      );
      assert.equal((check.rows[0] as { title?: string } | undefined)?.title, 'Precious User Data');
    } finally {
      await dbReopened.close();
    }
  });

  it('B2-03: smol-toml validation + lexical table slicing preserves [[plugins]], [projects."/p/[abc]"], multiline arrays and refuses corrupt TOML', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r3-b203-toml-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    const configPath = path.join(tmpRoot, 'config.toml');
    const initialToml = [
      '# Top comment preserved',
      'model = "gpt-5.4"',
      '',
      '[mcp_servers.fieldnotes]',
      'command = "old-node"',
      'args = [',
      '  "--old-arg",',
      ']',
      '',
      '[mcp_servers.fieldnotes.env]',
      'LEGACY_FLAG = "true"',
      '',
      '[[plugins]]',
      'name = "keep-alpha"',
      '',
      '[[plugins]]',
      'name = "keep-beta"',
      '',
      '[projects."/p/[abc]"]',
      'path = "/tmp/work/[nested]"',
      'args = [',
      '  "a",',
      '  "b",',
      ']',
      '',
    ].join('\n');
    await fs.writeFile(configPath, initialToml, 'utf8');

    const newSnippet = [
      '[mcp_servers.fieldnotes]',
      'command = "/usr/local/bin/node"',
      'args = ["/app/dist-cli/fieldnotes-mcp.mjs"]',
      'startup_timeout_sec = 30',
      '',
      '[mcp_servers.fieldnotes.env]',
      'FIELDNOTES_URL = "http://127.0.0.1:8787"',
      '',
    ].join('\n');

    await upsertValidatedCodexTomlFile(configPath, newSnippet);
    const updatedRaw = await fs.readFile(configPath, 'utf8');
    assert.ok(updatedRaw.includes('# Top comment preserved'));
    assert.ok(updatedRaw.includes('[projects."/p/[abc]"]'));
    assert.ok(!updatedRaw.includes('LEGACY_FLAG'));

    const parsedUpdated = parseToml(updatedRaw) as {
      model?: string;
      plugins?: Array<{ name: string }>;
      projects?: Record<string, { path?: string; args?: string[] }>;
      mcp_servers?: {
        fieldnotes?: {
          command?: string;
          args?: string[];
          env?: Record<string, string>;
        };
      };
    };
    const normalized = JSON.parse(JSON.stringify(parsedUpdated)) as typeof parsedUpdated;
    assert.equal(normalized.model, 'gpt-5.4');
    assert.deepStrictEqual(normalized.plugins, [
      { name: 'keep-alpha' },
      { name: 'keep-beta' },
    ]);
    assert.deepStrictEqual(normalized.projects?.['/p/[abc]'], {
      path: '/tmp/work/[nested]',
      args: ['a', 'b'],
    });
    assert.equal(normalized.mcp_servers?.fieldnotes?.command, '/usr/local/bin/node');
    assert.deepStrictEqual(normalized.mcp_servers?.fieldnotes?.args, [
      '/app/dist-cli/fieldnotes-mcp.mjs',
    ]);
    assert.equal(
      normalized.mcp_servers?.fieldnotes?.env?.FIELDNOTES_URL,
      'http://127.0.0.1:8787',
    );

    // Corrupt TOML files MUST reject and leave disk bytes untouched
    for (const [idx, malformed] of [
      'a =\n',
      'model = "ok" BAD\n',
      'broken = { a = 1\n',
    ].entries()) {
      const badPath = path.join(tmpRoot, `malformed-${idx}.toml`);
      await fs.writeFile(badPath, malformed, 'utf8');
      const beforeHash = sha256FileSync(badPath);
      await assert.rejects(() => upsertValidatedCodexTomlFile(badPath, newSnippet));
      assert.equal(sha256FileSync(badPath), beforeHash);
    }
  });

  it('B2-04: 502 handshake failure persists across GET /status and server restart, auto-invalidates on tamper, and keeps cursor/cindy loggedIn decoupled', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r3-b204-status-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    const dataDir = path.join(tmpRoot, 'data');
    const homeDir = path.join(tmpRoot, 'home');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(homeDir, { recursive: true });
    const missingBin = path.join(tmpRoot, 'missing-bin', 'nonexistent-electron');

    const startIsolatedApp = async (execOverride: string) => {
      const appInstance = await createApp({
        dataDir,
        homeDir,
        inMemory: true,
        seedOnBoot: false,
        enableFrontend: false,
        mode: 'api_only',
        env: {
          ...process.env,
          HOME: homeDir,
          FIELDNOTES_DATA_DIR: dataDir,
          FIELDNOTES_ELECTRON_EXEC_PATH: execOverride,
        },
      });
      const server = http.createServer(appInstance.app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      return {
        appInstance,
        origin: `http://127.0.0.1:${port}`,
        close: async () => {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections?.();
          });
          await appInstance.close();
        },
      };
    };

    // Phase 1: Broken binary -> setup returns 502 for ALL 6 hosts and immediate GET /status stays unready/unverified
    const phase1 = await startIsolatedApp(missingBin);
    try {
      for (const hostId of SUPPORTED_PLUGIN_HOSTS) {
        const setupRes = await fetch(`${phase1.origin}/api/mcp/hosts/${hostId}/setup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        assert.equal(
          setupRes.status,
          502,
          `Expected 502 on broken binary for host ${hostId}`,
        );
        const setupJson = (await setupRes.json()) as {
          ok: boolean;
          handshakeVerified: boolean;
          host: {
            pluginConfigured: boolean;
            handshakeVerified: boolean;
            loggedIn: boolean;
            ready: boolean;
          };
        };
        assert.equal(setupJson.ok, false);
        assert.equal(setupJson.handshakeVerified, false);
        assert.equal(setupJson.host.handshakeVerified, false);
        assert.equal(setupJson.host.ready, false);

        const statusRes = await fetch(
          `${phase1.origin}/api/mcp/hosts/${hostId}/status`,
        );
        assert.equal(statusRes.status, 200);
        const statusJson = (await statusRes.json()) as {
          host: {
            pluginConfigured: boolean;
            handshakeVerified: boolean;
            loggedIn: boolean;
            ready: boolean;
          };
        };
        assert.equal(statusJson.host.pluginConfigured, true);
        assert.equal(statusJson.host.handshakeVerified, false);
        assert.equal(statusJson.host.ready, false);
        if (hostId === 'cursor' || hostId === 'cindy') {
          assert.equal(
            statusJson.host.loggedIn,
            false,
            `${hostId} loggedIn must not alias pluginConfigured`,
          );
        }
      }
    } finally {
      await phase1.close();
    }

    // Phase 2: Simulate full process restart -> persisted ledger keeps all 6 unverified/unready
    const phase2 = await startIsolatedApp(missingBin);
    try {
      for (const hostId of SUPPORTED_PLUGIN_HOSTS) {
        const statusRes = await fetch(
          `${phase2.origin}/api/mcp/hosts/${hostId}/status`,
        );
        assert.equal(statusRes.status, 200);
        const statusJson = (await statusRes.json()) as {
          host: {
            pluginConfigured: boolean;
            handshakeVerified: boolean;
            loggedIn: boolean;
            ready: boolean;
            handshakeError: string | null;
          };
        };
        assert.equal(statusJson.host.pluginConfigured, true);
        assert.equal(
          statusJson.host.handshakeVerified,
          false,
          `${hostId} remained unverified across restart`,
        );
        assert.equal(statusJson.host.ready, false);
        assert.ok(statusJson.host.handshakeError);
        if (hostId === 'cursor' || hostId === 'cindy') {
          assert.equal(statusJson.host.loggedIn, false);
        }
      }
    } finally {
      await phase2.close();
    }

    // Phase 3: Valid binary -> setup returns 200 & GET /status turns green, then tampering invalidates fingerprint
    const phase3 = await startIsolatedApp(process.execPath);
    try {
      for (const hostId of SUPPORTED_PLUGIN_HOSTS) {
        const okRes = await fetch(`${phase3.origin}/api/mcp/hosts/${hostId}/setup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        assert.equal(okRes.status, 200, `Expected 200 on valid binary for ${hostId}`);
        const okJson = (await okRes.json()) as {
          ok: boolean;
          handshakeVerified: boolean;
          host: {
            handshakeVerified: boolean;
            loggedIn: boolean;
            ready: boolean;
          };
        };
        assert.equal(okJson.ok, true);
        assert.equal(okJson.handshakeVerified, true);
        assert.equal(okJson.host.handshakeVerified, true);
        if (hostId === 'cursor' || hostId === 'cindy') {
          assert.equal(okJson.host.ready, true);
          assert.equal(
            okJson.host.loggedIn,
            false,
            `${hostId} ready=true must NOT force loggedIn=true`,
          );
        }
      }

      // Check GET /status reads verified state
      const cursorStatusBefore = (await (
        await fetch(`${phase3.origin}/api/mcp/hosts/cursor/status`)
      ).json()) as {
        host: { handshakeVerified: boolean; ready: boolean; loggedIn: boolean };
      };
      assert.equal(cursorStatusBefore.host.handshakeVerified, true);
      assert.equal(cursorStatusBefore.host.ready, true);
      assert.equal(cursorStatusBefore.host.loggedIn, false);

      // Tamper Cursor config command on disk -> fingerprint mismatch invalidates handshakeVerified
      const cursorConfigFile = path.join(homeDir, '.cursor', 'mcp.json');
      const parsedCursor = JSON.parse(await fs.readFile(cursorConfigFile, 'utf8')) as {
        mcpServers: { fieldnotes: { command: string } };
      };
      parsedCursor.mcpServers.fieldnotes.command = '/bin/echo';
      await fs.writeFile(cursorConfigFile, `${JSON.stringify(parsedCursor, null, 2)}\n`, 'utf8');

      const cursorStatusAfterTamper = (await (
        await fetch(`${phase3.origin}/api/mcp/hosts/cursor/status`)
      ).json()) as {
        host: { handshakeVerified: boolean; ready: boolean; loggedIn: boolean };
      };
      assert.equal(cursorStatusAfterTamper.host.handshakeVerified, false);
      assert.equal(cursorStatusAfterTamper.host.ready, false);
      assert.equal(cursorStatusAfterTamper.host.loggedIn, false);
    } finally {
      await phase3.close();
    }
  });

  it('B2-05: Windows Codex TOML backslash paths including \\n, \\r, \\t and CJK + trailing spaces round-trip byte-identically via smol-toml', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r3-b205-win-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    const winNodeExec = 'C:\\Program Files\\nodejs\\node.exe';
    const winBaseData = 'C:\\Users\\tom\\AppData\\Roaming\\FieldNotes';
    const winRepoRoot = 'C:\\new_dir\\raw_dir\\tab_dir\\尾随空格与中文路径 ';

    const guide = buildPluginInstallGuide({
      platform: 'win32',
      serverOrigin: 'http://127.0.0.1:8787',
      repoRoot: winRepoRoot,
      nodeExecPath: winNodeExec,
      baseDataDir: winBaseData,
      homeDir: 'C:\\Users\\tom',
      isPackaged: false,
    });
    const codexSpec = guide.hosts.find((h) => h.id === 'codex')!;
    assert.ok(codexSpec);

    const tomlPath = path.join(tmpRoot, 'win-codex.toml');
    await upsertValidatedCodexTomlFile(tomlPath, codexSpec.configSnippet);
    const decoded = parseCodexTomlLaunchSpec(await fs.readFile(tomlPath, 'utf8'));
    assert.ok(decoded);
    assert.equal(decoded.command, winNodeExec);
    assert.equal(
      decoded.args[0],
      path.win32.join(winRepoRoot, 'scripts', 'run-mcp.mjs'),
    );
    assert.equal(decoded.env.FIELDNOTES_DATA_DIR, winBaseData);
    assert.ok(!decoded.args[0]!.includes('\n'));
    assert.ok(!decoded.args[0]!.includes('\r'));
    assert.ok(!decoded.args[0]!.includes('\t'));
  });

  it('B2-06: merged electron-builder config drops -c.files and produces ASAR with zero tests/services/src/__tests__/vite/tailwindcss entries', async (t) => {
    const ciBuildMod = (await import(
      pathToFileURL(path.join(REPO_ROOT, 'scripts', 'ci-build-desktop.mjs')).href
    )) as {
      planDesktopBuild(input: {
        platform: 'mac' | 'win';
        arch: 'arm64' | 'x64';
        env?: Record<string, string | undefined>;
      }): { args: string[]; excludedCanvasArch: string | null };
      buildMergedElectronBuilderConfig(input: {
        baseConfigPath?: string;
        platform: 'mac' | 'win' | 'linux';
        arch: 'arm64' | 'x64';
        unsigned?: boolean;
      }): { files: string[]; directories?: Record<string, string> };
      writeMergedElectronBuilderConfig(input: {
        baseConfigPath?: string;
        platform: 'mac' | 'win' | 'linux';
        arch: 'arm64' | 'x64';
        unsigned?: boolean;
        outDir?: string;
      }): { configPath: string; config: { files: string[]; directories?: Record<string, string> } };
      listAsarEntries(asarFilePath: string): string[];
    };

    for (const arch of ['arm64', 'x64'] as const) {
      const macPlan = ciBuildMod.planDesktopBuild({
        platform: 'mac',
        arch,
        env: {},
      });
      assert.equal(
        macPlan.args.some((arg) => arg.startsWith('-c.files')),
        false,
      );
      const mergedMac = ciBuildMod.buildMergedElectronBuilderConfig({
        platform: 'mac',
        arch,
        unsigned: true,
      });
      const expectedExclude = `!node_modules/@napi-rs/canvas-darwin-${
        arch === 'arm64' ? 'x64' : 'arm64'
      }/**`;
      assert.ok(mergedMac.files.includes('dist/**/*'));
      assert.ok(mergedMac.files.includes('dist-cli/**/*'));
      assert.ok(mergedMac.files.includes('!tests/**'));
      assert.ok(mergedMac.files.includes('!services/**'));
      assert.ok(mergedMac.files.includes(expectedExclude));
    }

    // Build real ASAR in isolated temp workspace so REPO_ROOT remains spotless
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r3-b206-asar-'));
    const projDir = path.join(tmpRoot, 'proj');
    const outDir = path.join(tmpRoot, 'release-out');
    let mergedConfigPath = '';
    t.after(async () => {
      if (mergedConfigPath) {
        await fs.rm(mergedConfigPath, { force: true }).catch(() => undefined);
      }
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    const rootPkg = JSON.parse(
      await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'),
    ) as {
      name: string;
      version: string;
      description?: string;
      license?: string;
      author?: unknown;
      main?: string;
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };

    await fs.mkdir(projDir, { recursive: true });
    await fs.mkdir(path.join(projDir, 'dist'), { recursive: true });
    await fs.mkdir(path.join(projDir, 'dist-cli'), { recursive: true });
    await fs.writeFile(
      path.join(projDir, 'dist', 'index.html'),
      '<!doctype html><html></html>\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(projDir, 'dist-cli', 'fieldnotes-mcp.mjs'),
      '#!/usr/bin/env node\nconsole.log("ok");\n',
      'utf8',
    );

    for (const dirName of ['electron', 'skills', 'plugins', '.agents', '.claude']) {
      if (fsSync.existsSync(path.join(REPO_ROOT, dirName))) {
        await fs.cp(path.join(REPO_ROOT, dirName), path.join(projDir, dirName), {
          recursive: true,
        });
      }
    }
    await fs.mkdir(path.join(projDir, 'scripts'), { recursive: true });
    for (const scriptFile of ['run-mcp.mjs', 'prepare-build.mjs']) {
      if (fsSync.existsSync(path.join(REPO_ROOT, 'scripts', scriptFile))) {
        await fs.copyFile(
          path.join(REPO_ROOT, 'scripts', scriptFile),
          path.join(projDir, 'scripts', scriptFile),
        );
      }
    }
    await fs.mkdir(path.join(projDir, 'server', 'skills', 'demo'), { recursive: true });
    await fs.writeFile(
      path.join(projDir, 'server', 'skills', 'demo', 'SKILL.md'),
      '# Demo\n',
      'utf8',
    );

    // Populate all forbidden directories & excluded dev/bundler packages adversarially
    await fs.mkdir(path.join(projDir, 'tests'), { recursive: true });
    await fs.writeFile(
      path.join(projDir, 'tests', 'leak.spec.ts'),
      'export const leak = true;\n',
      'utf8',
    );
    await fs.mkdir(path.join(projDir, 'services', 'pp-structure'), { recursive: true });
    await fs.writeFile(
      path.join(projDir, 'services', 'pp-structure', 'app.py'),
      'print("ok")\n',
      'utf8',
    );
    await fs.mkdir(path.join(projDir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(projDir, 'src', 'App.tsx'),
      'export default function App() { return null; }\n',
      'utf8',
    );
    await fs.mkdir(path.join(projDir, 'server', '__tests__'), { recursive: true });
    await fs.writeFile(
      path.join(projDir, 'server', '__tests__', 'should_exclude.test.ts'),
      'export const x = 1;\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(projDir, 'server', 'index.ts'),
      'export const tsSource = true;\n',
      'utf8',
    );

    const nmDir = path.join(projDir, 'node_modules');
    await fs.mkdir(path.join(nmDir, 'vite'), { recursive: true });
    await fs.writeFile(
      path.join(nmDir, 'vite', 'package.json'),
      JSON.stringify({ name: 'vite', version: '8.3.0', main: 'index.js' }),
      'utf8',
    );
    await fs.writeFile(
      path.join(nmDir, 'vite', 'index.js'),
      'module.exports = {};\n',
      'utf8',
    );
    await fs.mkdir(path.join(nmDir, '@tailwindcss', 'vite'), { recursive: true });
    await fs.writeFile(
      path.join(nmDir, '@tailwindcss', 'vite', 'package.json'),
      JSON.stringify({ name: '@tailwindcss/vite', version: '4.3.3', main: 'index.js' }),
      'utf8',
    );
    await fs.writeFile(
      path.join(nmDir, '@tailwindcss', 'vite', 'index.js'),
      'module.exports = {};\n',
      'utf8',
    );
    await fs.symlink(
      path.join(REPO_ROOT, 'node_modules', 'smol-toml'),
      path.join(nmDir, 'smol-toml'),
    );
    await fs.symlink(
      path.join(REPO_ROOT, 'node_modules', 'electron'),
      path.join(nmDir, 'electron'),
    );

    await fs.writeFile(
      path.join(projDir, 'package.json'),
      JSON.stringify(
        {
          name: rootPkg.name,
          version: rootPkg.version,
          description: rootPkg.description,
          license: rootPkg.license,
          author: rootPkg.author,
          main: rootPkg.main,
          dependencies: {
            'smol-toml': rootPkg.dependencies['smol-toml'],
            vite: '8.3.0',
            '@tailwindcss/vite': '4.3.3',
          },
          devDependencies: {
            electron: rootPkg.devDependencies.electron,
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    if (fsSync.existsSync(path.join(REPO_ROOT, 'LICENSE'))) {
      await fs.copyFile(path.join(REPO_ROOT, 'LICENSE'), path.join(projDir, 'LICENSE'));
    }

    const { configPath, config } = ciBuildMod.writeMergedElectronBuilderConfig({
      baseConfigPath: path.join(REPO_ROOT, 'electron-builder.yml'),
      platform: 'linux',
      arch: process.arch === 'arm64' ? 'arm64' : 'x64',
      unsigned: true,
      outDir: tmpRoot,
    });
    mergedConfigPath = configPath;
    config.directories = {
      ...(config.directories ?? {}),
      app: '.',
      output: outDir,
    };
    await fs.writeFile(mergedConfigPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

    const ebCli = req.resolve('electron-builder/cli.js', { paths: [REPO_ROOT] });
    await execFileAsync(
      process.execPath,
      [ebCli, '--linux', '--dir', '--config', mergedConfigPath],
      {
        cwd: projDir,
        env: {
          ...process.env,
          CSC_IDENTITY_AUTO_DISCOVERY: 'false',
        },
        maxBuffer: 10 * 1024 * 1024,
      },
    );

    const outEntries = await fs.readdir(outDir);
    const unpackedName = outEntries.find((d) => d.endsWith('-unpacked'));
    assert.ok(unpackedName, `Expected *-unpacked folder in ${outDir}`);
    const asarPath = path.join(outDir, unpackedName, 'resources', 'app.asar');
    assert.equal(fsSync.existsSync(asarPath), true);

    const asarEntries = ciBuildMod.listAsarEntries(asarPath);
    assert.ok(asarEntries.length > 0);
    assert.ok(asarEntries.includes('package.json'));
    assert.ok(asarEntries.includes('dist/index.html'));
    assert.ok(asarEntries.includes('skills/fieldnotes/SKILL.md'));
    assert.ok(asarEntries.includes('node_modules/smol-toml/package.json'));

    for (const forbiddenPrefix of [
      'tests/',
      'services/',
      'src/',
      'server/__tests__/',
      'node_modules/vite/',
      'node_modules/@tailwindcss/',
    ]) {
      const hits = asarEntries.filter((entry) => entry.startsWith(forbiddenPrefix));
      assert.equal(
        hits.length,
        0,
        `Forbidden prefix ${forbiddenPrefix} leaked into app.asar: ${hits.slice(0, 5).join(', ')}`,
      );
    }
  });

  it('Cleanups: unified pgdata 3-stage continuity & SidekickModelSetupCard human-facing stage copy (EN/ZH)', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r3-cleanups-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    const dataDir = path.join(tmpRoot, 'data');
    const pgdataDir = path.join(dataDir, 'pgdata');

    // Stage 1: Cold boot + write project
    const db1 = await createDatabase({ dataDir: pgdataDir, inMemory: false });
    await db1.db.execute(
      sql`INSERT INTO projects (id, title, case_dossier_title) VALUES ('proj_cleanup_one', 'Cleanup Persisted Project', 'Dossier')`,
    );
    await db1.close();

    // Stage 2: Clean reopen + read back
    const db2 = await createDatabase({ dataDir: pgdataDir, inMemory: false });
    try {
      const r2 = await db2.db.execute(
        sql`SELECT title FROM projects WHERE id = 'proj_cleanup_one'`,
      );
      assert.equal((r2.rows[0] as { title?: string } | undefined)?.title, 'Cleanup Persisted Project');
    } finally {
      await db2.close();
    }

    // Stage 3: Seed dead-PID lock + stale init staging dir + reopen
    const orphanStagingUuid = '00000000-0000-4000-8000-000000000003';
    const orphanStagingDir = path.join(
      dataDir,
      `.pgdata.init.2147483647.${orphanStagingUuid}`,
    );
    await fs.mkdir(orphanStagingDir, {
      recursive: true,
    });
    writePgdataStagingInitMarker(orphanStagingDir, {
      canonicalPgdataDir: pgdataDir,
      pid: 2147483647,
      procStartToken: null,
      stagingId: orphanStagingUuid,
    });
    await fs.writeFile(
      getPgdataLockPath(pgdataDir),
      `${JSON.stringify({ lockId: 'dead-lock', pid: 2147483647, createdAt: Date.now() - 10_000 })}\n`,
      'utf8',
    );
    const db3 = await createDatabase({ dataDir: pgdataDir, inMemory: false });
    try {
      const r3 = await db3.db.execute(
        sql`SELECT title FROM projects WHERE id = 'proj_cleanup_one'`,
      );
      assert.equal((r3.rows[0] as { title?: string } | undefined)?.title, 'Cleanup Persisted Project');
      assert.equal(
        fsSync.existsSync(orphanStagingDir),
        false,
      );
    } finally {
      await db3.close();
    }

    // Cleanup 2: SidekickModelSetupCard EN & ZH rendered visible text must never expose "4-Slot" / "Slot" / "槽位"
    const noop = () => {};
    for (const locale of ['en', 'zh'] as const) {
      const html = renderToStaticMarkup(
        React.createElement(
          LocaleProvider,
          { locale, setLocale: noop },
          React.createElement(SidekickModelSetupCard, {
            modelStatus: buildMockModelStatusForRender(),
            requiredSlot: 'multimodal_ingest',
          }),
        ),
      );
      const visibleText = html
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      assert.equal(/4-slot/i.test(visibleText), false, `Found 4-Slot in ${locale} copy`);
      assert.equal(/\bslots?\b/i.test(visibleText), false, `Found slot jargon in ${locale} copy: ${visibleText}`);
      assert.equal(/4\s*个槽位/.test(visibleText), false, `Found 4 个槽位 in ${locale} copy`);
      assert.equal(/槽位/.test(visibleText), false, `Found 槽位 in ${locale} copy`);
    }
  });
});
