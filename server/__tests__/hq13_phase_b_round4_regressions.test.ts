import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import express from 'express';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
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
import {
  createDatabase,
  getPgdataLockPath,
  inspectPgdataLock,
  PGDATA_STAGING_INIT_MARKER,
  PgdataLockError,
  writePgdataStagingInitMarker,
} from '../db/client';
import { createWorkspaceEventBus } from '../events/workspaceBus';
import {
  acquireExclusiveFileLock,
  getCurrentProcessStartToken,
  inspectExclusiveLockState,
  isPidAlive,
  isProcessInstanceAlive,
} from '../fileLock';
import {
  computeDataDirHash,
  getStartupLockPath,
  withStartupLock,
} from '../instanceRegistry';
import { upsertValidatedCodexTomlFile } from '../mcp/configFileParser';
import type {
  HostAgentLiveState,
  HostsStatusResponse,
  SupportedPluginHostId,
} from '../mcp/hostConfigs';
import {
  createHostSetupService,
  SUPPORTED_PLUGIN_HOSTS,
} from '../mcp/hostSetupService';
import { createMcpRouter } from '../routes/mcp';
import { PluginConnectModal } from '../../src/components/PluginConnectModal';
import { LocaleProvider } from '../../src/domain/i18n';

const execFileAsync = promisify(execFile);
const req = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '../..');
const TSX_CLI = req.resolve('tsx/cli', { paths: [REPO_ROOT] });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function seedMultiLayerDeadLocks(lockPath: string): Promise<{
  resolvedLockPath: string;
  lockDir: string;
  legacyAcquireMutexPath: string;
  legacyReclaimPath: string;
  deadEnterPath: string;
  deadTicketPath: string;
}> {
  const resolvedLockPath = path.resolve(lockPath);
  const lockDir = `${resolvedLockPath}.d`;
  const legacyAcquireMutexPath = `${resolvedLockPath}.acquire.mutex`;
  const legacyReclaimPath = `${resolvedLockPath}.acquire.mutex.reclaim`;
  const deadClaimId = '2147483647-00000000-0000-4000-8000-00000000dead';
  const deadEnterPath = path.join(lockDir, `enter-${deadClaimId}.json`);
  const deadTicketPath = path.join(
    lockDir,
    `ticket-000000000000000000000001-${deadClaimId}.json`,
  );

  await fs.mkdir(lockDir, { recursive: true, mode: 0o700 });
  const deadCreatedAt = Date.now() - 120_000;

  await fs.writeFile(
    resolvedLockPath,
    `${JSON.stringify({
      lockId: 'dead-main-lock',
      pid: 2147483647,
      procStartToken: null,
      createdAt: deadCreatedAt,
      managedBy: 'bakery-v2',
    })}\n`,
    'utf8',
  );
  await fs.writeFile(
    legacyAcquireMutexPath,
    `${JSON.stringify({
      lockId: 'dead-acquire-mutex',
      pid: 2147483647,
      createdAt: deadCreatedAt,
    })}\n`,
    'utf8',
  );
  await fs.writeFile(
    legacyReclaimPath,
    `${JSON.stringify({
      lockId: 'dead-reclaim-guard',
      pid: 2147483647,
      createdAt: deadCreatedAt,
    })}\n`,
    'utf8',
  );
  await fs.writeFile(
    deadEnterPath,
    `${JSON.stringify({
      claimId: deadClaimId,
      pid: 2147483647,
      procStartToken: null,
      createdAt: deadCreatedAt,
    })}\n`,
    'utf8',
  );
  await fs.writeFile(
    deadTicketPath,
    `${JSON.stringify({
      lockId: deadClaimId,
      num: '000000000000000000000001',
      pid: 2147483647,
      procStartToken: null,
      createdAt: deadCreatedAt,
      managedBy: 'bakery-v2',
    })}\n`,
    'utf8',
  );

  return {
    resolvedLockPath,
    lockDir,
    legacyAcquireMutexPath,
    legacyReclaimPath,
    deadEnterPath,
    deadTicketPath,
  };
}

function buildMockHostState(
  id: SupportedPluginHostId,
  overrides: Partial<HostAgentLiveState> = {},
): HostAgentLiveState {
  const names: Record<SupportedPluginHostId, { name: string; shortName: string }> = {
    codex: { name: 'OpenAI Codex CLI', shortName: 'Codex CLI' },
    antigravity: { name: 'Google Antigravity', shortName: 'Antigravity' },
    claude_code: { name: 'Claude Code', shortName: 'Claude Code' },
    cindy: { name: 'Cindy', shortName: 'Cindy' },
    cursor: { name: 'Cursor', shortName: 'Cursor' },
    deepseek_harness: { name: 'DeepSeek', shortName: 'DeepSeek' },
  };
  return {
    id,
    name: names[id].name,
    shortName: names[id].shortName,
    accountProviderName: names[id].name,
    tagline: `Setup ${names[id].shortName}`,
    pluginConfigured: false,
    cliInstalled: false,
    loggedIn: false,
    boundInRouter: false,
    ready: false,
    statusLabel: '点击一键部署',
    detailMessage: `Setup ${names[id].shortName}`,
    supportsAutoCliInstall: id === 'codex' || id === 'claude_code',
    supportsBrowserLogin: id === 'codex' || id === 'antigravity' || id === 'claude_code',
    supportsApiKeyLogin: id !== 'cindy' && id !== 'cursor',
    apiKeyLabel: 'API Key',
    apiKeyPlaceholder: 'sk-...',
    apiKeyPortalUrl: null,
    defaultModel: 'default',
    fallbackInstallCommand: 'npx fieldnotes-mcp',
    fallbackLoginCommand: 'npx fieldnotes-mcp',
    configPath: '~/.cursor/mcp.json',
    skillInstallPath: '~/.cursor/skills/fieldnotes/SKILL.md',
    loginSession: null,
    handshakeVerified: false,
    handshakeError: null,
    ...overrides,
  };
}

describe('hq13 Phase B Round-4 Adversarial Regression Suite (B3-01..B3-08)', () => {
  it('B3-01(a): zero-TOCTOU Bakery lock survives multi-layer dead-PID artifacts across doorway/eviction hooks and 2/3-subprocess createDatabase races with 0ms overlap', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r4-b301a-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    assert.equal(isPidAlive(2147483647), false);
    assert.equal(isProcessInstanceAlive(2147483647, null), false);
    const selfStartToken = getCurrentProcessStartToken(process.pid);
    if (process.platform === 'linux') {
      assert.ok(typeof selfStartToken === 'string' && selfStartToken.length > 0);
      assert.equal(isProcessInstanceAlive(process.pid, selfStartToken), true);
      assert.equal(
        isProcessInstanceAlive(process.pid, `${selfStartToken}-mismatch`),
        false,
      );
    }

    const pgdataDir = path.join(tmpRoot, 'data', 'pgdata');
    const bootstrapDb = await createDatabase({ dataDir: pgdataDir, inMemory: false });
    await bootstrapDb.db.execute(
      sql`INSERT INTO projects (id, title, case_dossier_title) VALUES ('b301_seed', 'B301 Seed', 'Dossier')`,
    );
    await bootstrapDb.close();

    const lockPath = getPgdataLockPath(pgdataDir);

    // Part 1: Direct acquireExclusiveFileLock doorway + eviction barrier race (without in-process pgdata Set short-circuit)
    const directLockPath = path.join(tmpRoot, 'direct', 'resource.lock');
    const directDead = await seedMultiLayerDeadLocks(directLockPath);
    assert.equal(inspectExclusiveLockState(directLockPath, 10_000).locked, false);

    let directAfterEnterCount = 0;
    let directBeforeExitCount = 0;
    let directBeforeEvictCount = 0;
    let resolveDirectEvictBarrier: (() => void) | null = null;
    const directEvictBarrierReached = new Promise<void>((resolve) => {
      resolveDirectEvictBarrier = resolve;
    });

    const directWinnerPromise = acquireExclusiveFileLock(directLockPath, {
      corruptGraceMs: 10_000,
      waitTimeoutMs: 0,
      onAfterDoorwayEnterSync: () => {
        directAfterEnterCount += 1;
        const dirEntries = fsSync.readdirSync(directDead.lockDir);
        assert.ok(
          dirEntries.some((f) => f.startsWith(`enter-${process.pid}-`)),
          'Own enter-* file must exist inside doorway',
        );
      },
      onBeforeDoorwayExitSync: () => {
        directBeforeExitCount += 1;
        const dirEntries = fsSync.readdirSync(directDead.lockDir);
        assert.ok(
          dirEntries.some((f) => f.startsWith(`enter-${process.pid}-`)),
          'Own enter-* file must still exist before doorway exit',
        );
        assert.ok(
          dirEntries.some((f) => f.includes(`-${process.pid}-`) && f.startsWith('ticket-')),
          'Own ticket-* file must exist before doorway exit',
        );
      },
      onBeforeEvictDeadLock: async () => {
        directBeforeEvictCount += 1;
        resolveDirectEvictBarrier?.();
        await sleep(250);
      },
    });

    await directEvictBarrierReached;
    // During the 250ms onBeforeEvictDeadLock pause (dead mirror STILL on disk!), contender MUST fail closed due to winner's Bakery ticket!
    let contenderDoorwayEntered = false;
    let contenderDoorwayExited = false;
    const directContender = await acquireExclusiveFileLock(directLockPath, {
      corruptGraceMs: 10_000,
      waitTimeoutMs: 0,
      onAfterDoorwayEnterSync: () => {
        contenderDoorwayEntered = true;
      },
      onBeforeDoorwayExitSync: () => {
        contenderDoorwayExited = true;
      },
    });
    assert.equal(contenderDoorwayEntered, true);
    assert.equal(contenderDoorwayExited, true);
    assert.equal(directContender.acquired, false);
    if (!directContender.acquired) {
      assert.equal(directContender.reason, 'live_holder');
      assert.equal(directContender.holderPid, process.pid);
    }

    const directWinner = await directWinnerPromise;
    assert.equal(directWinner.acquired, true);
    assert.equal(directAfterEnterCount, 1);
    assert.equal(directBeforeExitCount, 1);
    assert.equal(directBeforeEvictCount, 1);
    assert.equal(fsSync.existsSync(directDead.legacyAcquireMutexPath), false);
    assert.equal(fsSync.existsSync(directDead.legacyReclaimPath), false);
    assert.equal(fsSync.existsSync(directDead.deadEnterPath), false);
    assert.equal(fsSync.existsSync(directDead.deadTicketPath), false);
    assert.equal(inspectExclusiveLockState(directLockPath, 10_000).locked, true);
    if (directWinner.acquired) {
      await directWinner.handle.release();
    }
    assert.equal(inspectExclusiveLockState(directLockPath, 10_000).locked, false);

    // Part 2: In-process createDatabase doorway + eviction barrier + concurrent subprocess contender during the 250ms pause
    const pgDead = await seedMultiLayerDeadLocks(lockPath);
    assert.equal(inspectPgdataLock(pgdataDir).locked, false);

    await fs.symlink(
      path.join(REPO_ROOT, 'node_modules'),
      path.join(tmpRoot, 'node_modules'),
    );
    const probeChildPath = path.join(tmpRoot, 'b301a-contender.mts');
    await fs.writeFile(
      probeChildPath,
      [
        `import fsSync from 'node:fs';`,
        `import { sql } from 'drizzle-orm';`,
        `import { createDatabase, PgdataLockError } from ${JSON.stringify(
          pathToFileURL(path.join(REPO_ROOT, 'server', 'db', 'client.ts')).href,
        )};`,
        `const pgdataDir = process.argv[2]!;`,
        `const gateFile = process.argv[3]!;`,
        `const holdMs = Number(process.argv[4] ?? '350');`,
        `if (gateFile !== 'NO_GATE') {`,
        `  while (!fsSync.existsSync(gateFile)) {`,
        `    await new Promise((r) => setTimeout(r, 2));`,
        `  }`,
        `}`,
        `try {`,
        `  const dbCtx = await createDatabase({ dataDir: pgdataDir, inMemory: false });`,
        `  const acquiredAt = Date.now();`,
        `  const res = await dbCtx.db.execute(sql\`SELECT count(*)::int AS cnt FROM projects\`);`,
        `  await new Promise((r) => setTimeout(r, holdMs));`,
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

    let dbAfterEnter = false;
    let dbBeforeExit = false;
    let dbBeforeEvict = false;
    let resolveDbBarrier: (() => void) | null = null;
    const dbBarrierReached = new Promise<void>((resolve) => {
      resolveDbBarrier = resolve;
    });

    const dbWinnerPromise = createDatabase({
      dataDir: pgdataDir,
      inMemory: false,
      _lockTestHooks: {
        onAfterDoorwayEnterSync: () => {
          dbAfterEnter = true;
          assert.equal(inspectPgdataLock(pgdataDir).locked, true);
        },
        onBeforeDoorwayExitSync: () => {
          dbBeforeExit = true;
          const entries = fsSync.readdirSync(pgDead.lockDir);
          assert.ok(entries.some((f) => f.startsWith(`enter-${process.pid}-`)));
          assert.ok(
            entries.some((f) => f.startsWith('ticket-') && f.includes(`-${process.pid}-`)),
          );
        },
        onBeforeEvictDeadLock: async () => {
          dbBeforeEvict = true;
          resolveDbBarrier?.();
          await sleep(250);
        },
      },
    });

    await dbBarrierReached;
    const [inProcLoser, subprocLoser] = await Promise.all([
      createDatabase({ dataDir: pgdataDir, inMemory: false }).then(
        () => ({ ok: true as const }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
      execFileAsync(
        process.execPath,
        [TSX_CLI, probeChildPath, pgdataDir, 'NO_GATE', '50'],
        { cwd: REPO_ROOT, env: { ...process.env } },
      ).then(
        (res) => ({ code: 0, stdout: res.stdout }),
        (err: unknown) => {
          const e = err as { code?: number; stdout?: string };
          return { code: e.code ?? -1, stdout: e.stdout ?? '' };
        },
      ),
    ]);

    assert.equal(inProcLoser.ok, false);
    if (!inProcLoser.ok) {
      assert.ok(
        inProcLoser.err instanceof PgdataLockError &&
          inProcLoser.err.code === 'EPGDATALOCKED',
      );
    }
    assert.equal(subprocLoser.code, 42);
    assert.equal(JSON.parse(subprocLoser.stdout).code, 'EPGDATALOCKED');

    const dbWinner = await dbWinnerPromise;
    try {
      assert.equal(dbAfterEnter, true);
      assert.equal(dbBeforeExit, true);
      assert.equal(dbBeforeEvict, true);
      assert.equal(inspectPgdataLock(pgdataDir).locked, true);
      assert.equal(inspectPgdataLock(pgdataDir).holderPid, process.pid);
      assert.equal(fsSync.existsSync(pgDead.legacyAcquireMutexPath), false);
      assert.equal(fsSync.existsSync(pgDead.legacyReclaimPath), false);
      assert.equal(fsSync.existsSync(pgDead.deadEnterPath), false);
      assert.equal(fsSync.existsSync(pgDead.deadTicketPath), false);
    } finally {
      await dbWinner.close();
    }
    assert.equal(inspectPgdataLock(pgdataDir).locked, false);

    // Part 3: Real 2-subprocess & 3-subprocess concurrent createDatabase + SELECT count(*) FROM projects holding DB 350ms
    for (const workerCount of [2, 3]) {
      const seeded = await seedMultiLayerDeadLocks(lockPath);
      const gateFile = path.join(tmpRoot, `gate-db-${workerCount}`);
      const workers = Array.from({ length: workerCount }, () =>
        execFileAsync(
          process.execPath,
          [TSX_CLI, probeChildPath, pgdataDir, gateFile, '350'],
          { cwd: REPO_ROOT, env: { ...process.env } },
        ).then(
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

      await sleep(100);
      await fs.writeFile(gateFile, 'go\n', 'utf8');
      const outcomes = await Promise.all(workers);

      const winners = outcomes.filter((o) => o.code === 0);
      const blocked = outcomes.filter((o) => o.code === 42);
      assert.equal(
        winners.length,
        1,
        `Expected strictly 1 winner among ${workerCount} subprocesses; got ${JSON.stringify(outcomes)}`,
      );
      assert.equal(
        blocked.length,
        workerCount - 1,
        `Expected strictly ${workerCount - 1} EPGDATALOCKED failures; got ${JSON.stringify(outcomes)}`,
      );

      const winnerPayload = JSON.parse(winners[0]!.stdout) as {
        status: string;
        acquiredAt: number;
        releasingAt: number;
        count: number;
      };
      assert.equal(winnerPayload.status, 'winner');
      assert.equal(winnerPayload.count, 1);
      assert.ok(winnerPayload.releasingAt - winnerPayload.acquiredAt >= 320);
      assert.equal(
        computeIntervalOverlapMs([
          { start: winnerPayload.acquiredAt, end: winnerPayload.releasingAt },
        ]),
        0,
      );
      assert.equal(inspectPgdataLock(pgdataDir).locked, false);
      assert.equal(fsSync.existsSync(seeded.legacyAcquireMutexPath), false);
      assert.equal(fsSync.existsSync(seeded.legacyReclaimPath), false);
      assert.equal(fsSync.existsSync(seeded.deadEnterPath), false);
      assert.equal(fsSync.existsSync(seeded.deadTicketPath), false);
    }
  });

  it('B3-01(b): multi-layer dead-PID pre-population + in-process & 3-subprocess concurrent withStartupLock (200ms hold) serialize with 0ms overlap', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r4-b301b-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    const baseDataDir = path.join(tmpRoot, 'app-data');
    await fs.mkdir(baseDataDir, { recursive: true });
    const startupLockPath = getStartupLockPath(baseDataDir);

    // 1. In-process 3-way concurrent withStartupLock against multi-layer dead-PID pre-population
    const deadInProc = await seedMultiLayerDeadLocks(startupLockPath);
    let inProcEnterSeen = false;
    let inProcExitSeen = false;
    let inProcEvictPaused = false;

    const inProcIntervals = await Promise.all(
      [0, 1, 2].map((idx) =>
        withStartupLock(
          baseDataDir,
          async () => {
            const start = Date.now();
            await sleep(200);
            const end = Date.now();
            return { idx, start, end };
          },
          {
            staleMs: 30_000,
            waitTimeoutMs: 20_000,
            pollMs: 10,
            ...(idx === 0
              ? {
                  onAfterDoorwayEnterSync: () => {
                    inProcEnterSeen = true;
                  },
                  onBeforeDoorwayExitSync: () => {
                    inProcExitSeen = true;
                  },
                  onBeforeEvictDeadLock: async () => {
                    inProcEvictPaused = true;
                    await sleep(250);
                  },
                }
              : {}),
          },
        ),
      ),
    );

    assert.equal(inProcEnterSeen, true);
    assert.equal(inProcExitSeen, true);
    assert.equal(inProcEvictPaused, true);
    assert.equal(inProcIntervals.length, 3);
    for (const iv of inProcIntervals) {
      assert.ok(iv.end - iv.start >= 180);
    }
    assert.equal(
      computeIntervalOverlapMs(inProcIntervals),
      0,
      `Expected 0ms overlap for in-process withStartupLock: ${JSON.stringify(inProcIntervals)}`,
    );
    assert.equal(inspectExclusiveLockState(startupLockPath, 30_000).locked, false);
    assert.equal(fsSync.existsSync(deadInProc.legacyAcquireMutexPath), false);
    assert.equal(fsSync.existsSync(deadInProc.legacyReclaimPath), false);
    assert.equal(fsSync.existsSync(deadInProc.deadEnterPath), false);
    assert.equal(fsSync.existsSync(deadInProc.deadTicketPath), false);

    // 2. 3-subprocess concurrent withStartupLock holding 200ms against multi-layer dead-PID pre-population
    const deadSubproc = await seedMultiLayerDeadLocks(startupLockPath);
    await fs.symlink(
      path.join(REPO_ROOT, 'node_modules'),
      path.join(tmpRoot, 'node_modules'),
    );
    const startupChildPath = path.join(tmpRoot, 'b301b-startup-child.mts');
    await fs.writeFile(
      startupChildPath,
      [
        `import fsSync from 'node:fs';`,
        `import { withStartupLock } from ${JSON.stringify(
          pathToFileURL(path.join(REPO_ROOT, 'server', 'instanceRegistry.ts')).href,
        )};`,
        `const dataDir = process.argv[2]!;`,
        `const gateFile = process.argv[3]!;`,
        `while (!fsSync.existsSync(gateFile)) {`,
        `  await new Promise((r) => setTimeout(r, 2));`,
        `}`,
        `const res = await withStartupLock(`,
        `  dataDir,`,
        `  async () => {`,
        `    const start = Date.now();`,
        `    await new Promise((r) => setTimeout(r, 200));`,
        `    const end = Date.now();`,
        `    return { pid: process.pid, start, end };`,
        `  },`,
        `  { staleMs: 30_000, waitTimeoutMs: 25_000, pollMs: 10 },`,
        `);`,
        `process.stdout.write(JSON.stringify(res));`,
      ].join('\n'),
      'utf8',
    );

    const gateFile = path.join(tmpRoot, 'gate-startup-3way');
    const subprocs = [0, 1, 2].map(() =>
      execFileAsync(process.execPath, [TSX_CLI, startupChildPath, baseDataDir, gateFile], {
        cwd: REPO_ROOT,
        env: { ...process.env },
      }),
    );

    await sleep(100);
    await fs.writeFile(gateFile, 'go\n', 'utf8');
    const subResults = await Promise.all(subprocs);
    const subIntervals = subResults.map(
      (r) => JSON.parse(r.stdout) as { pid: number; start: number; end: number },
    );

    assert.equal(subIntervals.length, 3);
    for (const iv of subIntervals) {
      assert.ok(iv.end - iv.start >= 180);
    }
    assert.equal(
      computeIntervalOverlapMs(subIntervals),
      0,
      `Expected 0ms overlap across 3-subprocess withStartupLock: ${JSON.stringify(subIntervals)}`,
    );
    assert.equal(inspectExclusiveLockState(startupLockPath, 30_000).locked, false);
    assert.equal(fsSync.existsSync(deadSubproc.legacyAcquireMutexPath), false);
    assert.equal(fsSync.existsSync(deadSubproc.legacyReclaimPath), false);
    assert.equal(fsSync.existsSync(deadSubproc.deadEnterPath), false);
    assert.equal(fsSync.existsSync(deadSubproc.deadTicketPath), false);
  });

  it('B3-02: signed staging cleanup preserves .pgdata.init.backup, .pgdata.init.notes, and live-PID staging dir while removing only dead-PID signed staging dir + stripping marker on runBootstrap=false', async (t) => {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r4-b302-'));
    t.after(() => fs.rm(d, { recursive: true, force: true }));

    const backupDir = path.join(d, '.pgdata.init.backup');
    const backupDb = await createDatabase({ dataDir: backupDir, inMemory: false });
    await backupDb.db.execute(
      sql`INSERT INTO projects (id, title, case_dossier_title) VALUES ('b302_backup_row', 'B302 Backup Study', 'Dossier')`,
    );
    await backupDb.close();

    const notesPath = path.join(d, '.pgdata.init.notes');
    await fs.writeFile(notesPath, 'keep-notes', 'utf8');

    const pgdataDir = path.join(d, 'pgdata');
    const liveUuid = crypto.randomUUID();
    const liveStageDir = path.join(d, `.pgdata.init.${process.pid}.${liveUuid}`);
    await fs.mkdir(liveStageDir, { recursive: true });
    writePgdataStagingInitMarker(liveStageDir, {
      canonicalPgdataDir: pgdataDir,
      pid: process.pid,
      procStartToken: getCurrentProcessStartToken(),
      stagingId: liveUuid,
    });

    const deadUuid = crypto.randomUUID();
    const deadStageDir = path.join(d, `.pgdata.init.2147483647.${deadUuid}`);
    await fs.mkdir(deadStageDir, { recursive: true });
    writePgdataStagingInitMarker(deadStageDir, {
      canonicalPgdataDir: pgdataDir,
      pid: 2147483647,
      procStartToken: null,
      stagingId: deadUuid,
    });

    const mainDb = await createDatabase({ dataDir: pgdataDir, inMemory: false });
    await mainDb.close();

    assert.equal(fsSync.existsSync(deadStageDir), false);
    assert.equal(fsSync.existsSync(backupDir), true);
    assert.equal(fsSync.existsSync(notesPath), true);
    assert.equal(await fs.readFile(notesPath, 'utf8'), 'keep-notes');
    assert.equal(fsSync.existsSync(liveStageDir), true);
    assert.equal(
      fsSync.existsSync(path.join(liveStageDir, PGDATA_STAGING_INIT_MARKER)),
      true,
    );
    assert.equal(
      fsSync.existsSync(path.join(pgdataDir, PGDATA_STAGING_INIT_MARKER)),
      false,
    );

    const reopenedBackup = await createDatabase({
      dataDir: backupDir,
      inMemory: false,
    });
    try {
      const checkRes = await reopenedBackup.db.execute(
        sql`SELECT id, title FROM projects WHERE id = 'b302_backup_row'`,
      );
      const row = checkRes.rows[0] as { id?: string; title?: string } | undefined;
      assert.equal(row?.id, 'b302_backup_row');
      assert.equal(row?.title, 'B302 Backup Study');
    } finally {
      await reopenedBackup.close();
    }

    const nobootDir = path.join(d, 'pgdata_noboot');
    const nobootDb = await createDatabase({
      dataDir: nobootDir,
      inMemory: false,
      runBootstrap: false,
    });
    try {
      const okRes = await nobootDb.db.execute(sql`SELECT 1 AS ok`);
      assert.equal((okRes.rows[0] as { ok?: number } | undefined)?.ok, 1);
      assert.equal(
        fsSync.existsSync(path.join(nobootDir, PGDATA_STAGING_INIT_MARKER)),
        false,
      );
    } finally {
      await nobootDb.close();
    }
  });

  it('B3-03: 0o555 stale signed staging dir triggers EACCES without leaking pgdata lock and immediately recovers on 0o755 retry in same process', async (t) => {
    const d = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r4-b303-'));
    const pgdataDir = path.join(d, 'pgdata');
    const uuid = crypto.randomUUID();
    const staleDir = path.join(d, `.pgdata.init.2147483647.${uuid}`);

    t.after(async () => {
      await fs.chmod(staleDir, 0o755).catch(() => undefined);
      await fs.rm(d, { recursive: true, force: true });
    });

    assert.notEqual(
      process.getuid?.(),
      0,
      'B3-03 requires non-root uid so chmod 0o555 triggers deterministic EACCES',
    );

    await fs.mkdir(staleDir, { recursive: true });
    writePgdataStagingInitMarker(staleDir, {
      canonicalPgdataDir: pgdataDir,
      pid: 2147483647,
      procStartToken: null,
      stagingId: uuid,
    });
    await fs.writeFile(path.join(staleDir, 'PG_VERSION'), '17\n', 'utf8');
    await fs.chmod(staleDir, 0o555);

    await assert.rejects(
      () => createDatabase({ dataDir: pgdataDir, inMemory: false }),
      (err: unknown) => {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        return code === 'EACCES' || code === 'EPERM' || code === 'ENOTEMPTY';
      },
    );
    assert.equal(inspectPgdataLock(pgdataDir).locked, false);

    await fs.chmod(staleDir, 0o755);
    const db = await createDatabase({ dataDir: pgdataDir, inMemory: false });
    try {
      assert.equal(fsSync.existsSync(staleDir), false);
      const res = await db.db.execute(sql`SELECT 1 AS ok`);
      assert.equal((res.rows[0] as { ok?: number } | undefined)?.ok, 1);
    } finally {
      await db.close();
    }
    assert.equal(inspectPgdataLock(pgdataDir).locked, false);
  });

  it('B3-04: upsertValidatedCodexTomlFile preserves leading UTF-8 BOM, CRLF throughout (zero bare LF), and inter-section comments verbatim', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r4-b304-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    const configPath = path.join(tmpRoot, 'config.toml');
    const tailKeep = '\r\n# plugins docs keep\r\n[[plugins]]\r\nname = "keep"\r\n';
    const initial =
      '\uFEFF\r\n[mcp_servers.fieldnotes]\r\ncommand = "old"\r\n[mcp_servers.fieldnotes.env]\r\nOLD = "1"\r\n' +
      tailKeep;
    await fs.writeFile(configPath, initial, 'utf8');

    const snippet = [
      '# FieldNotes MCP Server',
      '[mcp_servers.fieldnotes]',
      'command = "new-node"',
      'args = ["/app/dist-cli/fieldnotes-mcp.mjs"]',
      'startup_timeout_sec = 30',
      '',
      '[mcp_servers.fieldnotes.env]',
      'FIELDNOTES_URL = "http://127.0.0.1:8787"',
      '',
    ].join('\n');

    const status = await upsertValidatedCodexTomlFile(configPath, snippet);
    assert.equal(status, 'updated');

    const updated = await fs.readFile(configPath, 'utf8');
    assert.equal(updated.startsWith('\uFEFF'), true);
    assert.equal(/(?<!\r)\n/.test(updated), false, 'Found unexpected bare LF');
    assert.equal(updated.endsWith(tailKeep), true);
    assert.equal(updated.includes('OLD'), false);
    assert.equal(updated.includes('command = "old"'), false);

    const parsed = parseToml(updated.slice(1)) as {
      plugins?: Array<{ name?: string }>;
      mcp_servers?: {
        fieldnotes?: {
          command?: string;
          args?: string[];
          env?: Record<string, string>;
        };
      };
    };
    assert.deepStrictEqual(
      JSON.parse(JSON.stringify(parsed.plugins)),
      [{ name: 'keep' }],
    );
    assert.equal(parsed.mcp_servers?.fieldnotes?.command, 'new-node');
    assert.deepStrictEqual(parsed.mcp_servers?.fieldnotes?.args, [
      '/app/dist-cli/fieldnotes-mcp.mjs',
    ]);
    assert.equal(
      parsed.mcp_servers?.fieldnotes?.env?.FIELDNOTES_URL,
      'http://127.0.0.1:8787',
    );
  });

  it('B3-05: upsertValidatedCodexTomlFile creates [mcp_servers.fieldnotes] cleanly when empty [mcp_servers] exists and preserves # keep\\n[mcp_servers]\\n', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r4-b305-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    const configPath = path.join(tmpRoot, 'config.toml');
    const initial = '# keep\n[mcp_servers]\n';
    await fs.writeFile(configPath, initial, 'utf8');

    const snippet = [
      '[mcp_servers.fieldnotes]',
      'command = "node"',
      'args = ["/app/dist-cli/fieldnotes-mcp.mjs"]',
      '',
      '[mcp_servers.fieldnotes.env]',
      'FIELDNOTES_URL = "http://127.0.0.1:8787"',
      '',
    ].join('\n');

    const status = await upsertValidatedCodexTomlFile(configPath, snippet);
    assert.equal(status, 'created');

    const updated = await fs.readFile(configPath, 'utf8');
    assert.equal(updated.startsWith('# keep\n[mcp_servers]\n'), true);

    const parsed = parseToml(updated) as {
      mcp_servers?: {
        fieldnotes?: {
          command?: string;
          args?: string[];
          env?: Record<string, string>;
        };
      };
    };
    assert.equal(parsed.mcp_servers?.fieldnotes?.command, 'node');
    assert.equal(
      parsed.mcp_servers?.fieldnotes?.env?.FIELDNOTES_URL,
      'http://127.0.0.1:8787',
    );
  });

  it('B3-06: mid-handshake Cursor mcp.json command tamper returns HTTP 502 and persists handshakeVerified=false, ready=false across immediate GET /status and service restart', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r4-b306-'));
    const homeDir = path.join(tmpRoot, 'home');
    const dataDir = path.join(tmpRoot, 'data');
    const scratchDir = path.join(tmpRoot, 'scratch');
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(scratchDir, { recursive: true });

    const dbCtx = await createDatabase({ inMemory: true });
    const eventBus = createWorkspaceEventBus();
    const isolatedEnv: Record<string, string | undefined> = {
      HOME: homeDir,
      PATH: '',
      FIELDNOTES_DATA_DIR: dataDir,
    };

    let tamperHookCalled = false;
    const svc1 = createHostSetupService({
      repoRoot: REPO_ROOT,
      baseDataDir: dataDir,
      scratchDir,
      homeDir,
      env: isolatedEnv,
      onHandshakeChildSpawned: async ({ hostId, configDest }) => {
        if (hostId === 'cursor') {
          tamperHookCalled = true;
          const raw = await fs.readFile(configDest, 'utf8');
          const parsed = JSON.parse(raw) as {
            mcpServers: { fieldnotes: { command: string } };
          };
          parsed.mcpServers.fieldnotes.command = '/usr/bin/false';
          await fs.writeFile(
            configDest,
            `${JSON.stringify(parsed, null, 2)}\n`,
            'utf8',
          );
        }
      },
    });

    const startMcpHttpServer = async (hostSetupService: typeof svc1) => {
      const app = express();
      app.use(express.json());
      app.get('/api/health', (_req, res) => {
        res.json({
          ok: true,
          app: 'fieldnotes',
          instanceId: 'b306-test-instance',
          dataDirHash: computeDataDirHash(dataDir),
          frontendEnabled: false,
        });
      });
      app.use(
        '/api',
        createMcpRouter({
          db: dbCtx.db,
          eventBus,
          baseDataDir: dataDir,
          scratchDir,
          homeDir,
          hostSetupService,
          env: isolatedEnv,
        }),
      );
      const srv = http.createServer(app);
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const port = (srv.address() as AddressInfo).port;
      return {
        origin: `http://127.0.0.1:${port}`,
        close: async () => {
          await new Promise<void>((resolve) => {
            srv.close(() => resolve());
            srv.closeAllConnections?.();
          });
        },
      };
    };

    const server1 = await startMcpHttpServer(svc1);
    t.after(async () => {
      svc1.closeAllSessions();
      await server1.close().catch(() => undefined);
      await dbCtx.close().catch(() => undefined);
      await fs.rm(tmpRoot, { recursive: true, force: true });
    });

    const setupRes = await fetch(`${server1.origin}/api/mcp/hosts/cursor/setup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(setupRes.status, 502);
    assert.equal(tamperHookCalled, true);

    const setupBody = (await setupRes.json()) as {
      ok: boolean;
      handshakeVerified: boolean;
      handshakeError?: string | null;
      host: {
        handshakeVerified: boolean;
        ready: boolean;
        handshakeError?: string | null;
      };
    };
    assert.equal(setupBody.ok, false);
    assert.equal(setupBody.handshakeVerified, false);
    assert.equal(setupBody.host.handshakeVerified, false);
    assert.equal(setupBody.host.ready, false);
    assert.match(
      setupBody.handshakeError ?? '',
      /changed during handshake/i,
    );
    assert.match(
      setupBody.host.handshakeError ?? '',
      /changed during handshake/i,
    );

    const immediateStatusRes = await fetch(`${server1.origin}/api/mcp/hosts/status`);
    assert.equal(immediateStatusRes.status, 200);
    const immediateStatus = (await immediateStatusRes.json()) as HostsStatusResponse;
    const immediateCursor = immediateStatus.hosts.find((h) => h.id === 'cursor')!;
    assert.ok(immediateCursor);
    assert.equal(immediateCursor.pluginConfigured, true);
    assert.equal(immediateCursor.handshakeVerified, false);
    assert.equal(immediateCursor.ready, false);

    svc1.closeAllSessions();
    await server1.close();

    // Brand-new HostSetupService / restarted app must ALSO persist handshakeVerified=false, ready=false
    const svc2 = createHostSetupService({
      repoRoot: REPO_ROOT,
      baseDataDir: dataDir,
      scratchDir,
      homeDir,
      env: isolatedEnv,
    });
    const server2 = await startMcpHttpServer(svc2);
    try {
      const restartedStatusRes = await fetch(`${server2.origin}/api/mcp/hosts/status`);
      assert.equal(restartedStatusRes.status, 200);
      const restartedStatus = (await restartedStatusRes.json()) as HostsStatusResponse;
      const restartedCursor = restartedStatus.hosts.find((h) => h.id === 'cursor')!;
      assert.ok(restartedCursor);
      assert.equal(restartedCursor.pluginConfigured, true);
      assert.equal(restartedCursor.handshakeVerified, false);
      assert.equal(restartedCursor.ready, false);
    } finally {
      svc2.closeAllSessions();
      await server2.close();
    }
  });

  it('B3-07: PluginConnectModal renders EN/ZH handshake failure without "Plugin ready"/"插件已自动就绪" or checkmarks when handshakeVerified=false', () => {
    const buildHostsPayload = (
      cursorOverrides: Partial<HostAgentLiveState>,
    ): HostsStatusResponse => ({
      serverOrigin: 'http://127.0.0.1:8787',
      mcpEndpointUrl: 'http://127.0.0.1:8787/api/mcp',
      ppStructureUrl: 'http://127.0.0.1:8080',
      ppStructureConfigured: false,
      runtimeEnvironment: 'local',
      builtInGeminiReady: false,
      hosts: SUPPORTED_PLUGIN_HOSTS.map((id) =>
        id === 'cursor'
          ? buildMockHostState('cursor', {
              pluginConfigured: true,
              ready: false,
              handshakeVerified: false,
              handshakeError: 'ENOENT',
              loggedIn: false,
              ...cursorOverrides,
            })
          : buildMockHostState(id),
      ),
    });

    const variants: HostsStatusResponse[] = [
      buildHostsPayload({
        statusLabel: 'MCP 自检未通过',
        detailMessage:
          '配置已写入 ~/.cursor/mcp.json，但本地 MCP stdio initialize 握手自检未通过：ENOENT',
      }),
      buildHostsPayload({
        statusLabel: '插件已自动就绪',
        detailMessage: 'Plugin ready',
      }),
    ];

    const noop = () => {};
    for (const initialHostsData of variants) {
      for (const locale of ['zh', 'en'] as const) {
        const html = renderToStaticMarkup(
          React.createElement(
            LocaleProvider,
            { locale, setLocale: noop },
            React.createElement(PluginConnectModal, {
              open: true,
              onClose: noop,
              initialMode: 'agent',
              initialActiveHostId: 'cursor',
              initialHostsData,
            }),
          ),
        );

        assert.equal(
          html.includes('插件已自动就绪'),
          false,
          `Unexpected Chinese ready banner in ${locale} markup`,
        );
        assert.equal(
          html.includes('Plugin ready'),
          false,
          `Unexpected English ready banner in ${locale} markup`,
        );
        assert.equal(
          /lucide-(?:check|circle-check|check-circle)\b/.test(html),
          false,
          `Expected zero check icons on failed cursor status in ${locale} markup`,
        );
        assert.equal(
          /lucide-(?:alert-circle|circle-alert)\b/.test(html),
          true,
          `Expected AlertCircle icon on failed cursor status in ${locale} markup`,
        );
        assert.equal(html.includes('ENOENT'), true);
        if (locale === 'zh') {
          assert.equal(html.includes('MCP 自检未通过'), true);
        } else {
          assert.equal(html.includes('MCP self-check failed'), true);
        }
      }
    }
  });

  it('B3-08: ci-build-desktop.mjs cleans up fieldnotes-eb-*.json on non-zero exit, SIGTERM, and SIGINT from mock builder', async (t) => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-r4-b308-'));
    t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

    const isolatedTmpDir = path.join(tmpRoot, 'tmp');
    await fs.mkdir(isolatedTmpDir, { recursive: true });

    const mockBuilderPath = path.join(tmpRoot, 'mock-eb-cli.mjs');
    await fs.writeFile(
      mockBuilderPath,
      [
        `import fs from 'node:fs';`,
        `const args = process.argv.slice(2);`,
        `const cfgIdx = args.indexOf('--config');`,
        `const cfgPath = cfgIdx >= 0 ? args[cfgIdx + 1] : '';`,
        `if (!cfgPath || !fs.existsSync(cfgPath)) {`,
        `  process.stderr.write('MISSING_CONFIG\\n');`,
        `  process.exit(99);`,
        `}`,
        `process.stdout.write('CONFIG_SEEN=1\\n');`,
        `const mode = process.env.MOCK_EB_MODE;`,
        `if (mode === 'exit1') {`,
        `  process.exit(1);`,
        `}`,
        `if (mode === 'sigterm') {`,
        `  process.kill(process.ppid, 'SIGTERM');`,
        `  setTimeout(() => process.exit(1), 5000);`,
        `} else if (mode === 'sigint') {`,
        `  process.kill(process.ppid, 'SIGINT');`,
        `  setTimeout(() => process.exit(1), 5000);`,
        `} else {`,
        `  process.exit(2);`,
        `}`,
      ].join('\n'),
      'utf8',
    );

    const ciBuildScriptPath = path.join(REPO_ROOT, 'scripts', 'ci-build-desktop.mjs');

    for (const mode of ['exit1', 'sigterm', 'sigint'] as const) {
      const outcome = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        stdout: string;
        stderr: string;
      }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [ciBuildScriptPath, '--platform', 'win', '--arch', 'x64'],
          {
            cwd: REPO_ROOT,
            env: {
              ...process.env,
              TMPDIR: isolatedTmpDir,
              TEMP: isolatedTmpDir,
              TMP: isolatedTmpDir,
              FIELDNOTES_TEST_EB_CLI_PATH: mockBuilderPath,
              MOCK_EB_MODE: mode,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c: Buffer | string) => {
          stdout += c.toString();
        });
        child.stderr.on('data', (c: Buffer | string) => {
          stderr += c.toString();
        });
        child.once('error', reject);
        child.once('exit', (code, signal) =>
          resolve({ code, signal, stdout, stderr }),
        );
      });

      assert.ok(
        outcome.stdout.includes('CONFIG_SEEN=1'),
        `Mode ${mode} did not pass existing config to mock builder: ${outcome.stderr}`,
      );
      assert.ok(
        outcome.code !== 0,
        `Expected non-zero exit for mode=${mode}, got code=${String(outcome.code)}, signal=${String(outcome.signal)}`,
      );
      const leftovers = (await fs.readdir(isolatedTmpDir)).filter((name) =>
        name.startsWith('fieldnotes-eb-'),
      );
      assert.deepEqual(
        leftovers,
        [],
        `Leftover fieldnotes-eb-*.json files for mode=${mode}: ${leftovers.join(', ')}`,
      );
    }
  });
});
