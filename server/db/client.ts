import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import pg from 'pg';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { drizzle as drizzleNodePg } from 'drizzle-orm/node-postgres';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import { BOOTSTRAP_SQL } from './bootstrapSql';
import { resolveDefaultRuntimeDataDir } from '../listenOptions';
import { preferUnpackedPath, resolvePackageRoot } from '../runtimePaths';

export type AppDatabase = PgDatabase<any, typeof schema>;

export interface DatabaseContext {
  db: AppDatabase;
  storageMode: 'pglite' | 'postgres';
  execRaw(sqlText: string): Promise<void>;
  close(): Promise<void>;
}

export interface CreateDatabaseOptions {
  /** Local PGlite directory. Default: resolved via resolveDefaultRuntimeDataDir() + '/pgdata' */
  dataDir?: string;
  /** Ephemeral in-memory PGlite ('memory://') for isolated unit/integration tests */
  inMemory?: boolean;
  /** PostgreSQL URL override; defaults to process.env.DATABASE_URL?.trim() when !inMemory */
  databaseUrl?: string;
  /** Optional injected pg.Pool (enables isomorphic Postgres wiring tests without live TCP server) */
  pool?: pg.Pool;
  /** Run idempotent BOOTSTRAP_SQL on initialization (default: true) */
  runBootstrap?: boolean;
}

interface PgliteWasmAssets {
  pgliteWasmModule: WebAssembly.Module;
  fsBundle: Blob;
}

interface PgliteMemoryTemplate extends PgliteWasmAssets {
  bootstrappedDataDir: File | Blob;
}

let wasmAssetsPromise: Promise<PgliteWasmAssets | null> | null = null;
let memoryTemplatePromise: Promise<PgliteMemoryTemplate | null> | null = null;

export function resolvePgliteDistAssetsPaths(
  resolvedEntryPath: string,
  existsSyncFn: (p: string) => boolean = fs.existsSync,
): { distDir: string; wasmPath: string; dataPath: string } {
  const rawDistDir = path.dirname(resolvedEntryPath);
  const distDir = preferUnpackedPath(rawDistDir, existsSyncFn);
  const wasmPath = preferUnpackedPath(path.join(distDir, 'pglite.wasm'), existsSyncFn);
  const dataPath = preferUnpackedPath(path.join(distDir, 'pglite.data'), existsSyncFn);
  return { distDir, wasmPath, dataPath };
}

async function getPgliteWasmAssets(): Promise<PgliteWasmAssets | null> {
  if (wasmAssetsPromise) {
    return wasmAssetsPromise;
  }
  const pending = (async (): Promise<PgliteWasmAssets | null> => {
    try {
      const req = createRequire(import.meta.url);
      const { wasmPath, dataPath } = resolvePgliteDistAssetsPaths(
        req.resolve('@electric-sql/pglite'),
      );
      const wasmBytes = await fs.promises.readFile(wasmPath);
      const dataRaw = await fs.promises.readFile(dataPath);
      const dataCopy = new Uint8Array(dataRaw.byteLength);
      dataCopy.set(dataRaw);
      const pgliteWasmModule = await WebAssembly.compile(wasmBytes);
      const fsBundle = new Blob([dataCopy]);
      return { pgliteWasmModule, fsBundle };
    } catch {
      wasmAssetsPromise = null;
      return null;
    }
  })();
  wasmAssetsPromise = pending;
  return pending;
}

async function getBootstrappedMemoryTemplate(): Promise<PgliteMemoryTemplate | null> {
  if (memoryTemplatePromise) {
    return memoryTemplatePromise;
  }
  const pending = (async (): Promise<PgliteMemoryTemplate | null> => {
    const assets = await getPgliteWasmAssets();
    if (!assets) {
      memoryTemplatePromise = null;
      return null;
    }
    let tmpl: PGlite | null = null;
    try {
      tmpl = await PGlite.create('memory://', {
        extensions: { vector },
        pgliteWasmModule: assets.pgliteWasmModule,
        fsBundle: assets.fsBundle,
        relaxedDurability: true,
      });
      await tmpl.exec(BOOTSTRAP_SQL);
      const bootstrappedDataDir = await tmpl.dumpDataDir('none');
      return {
        ...assets,
        bootstrappedDataDir,
      };
    } catch {
      memoryTemplatePromise = null;
      return null;
    } finally {
      if (tmpl && !tmpl.closed) {
        await tmpl.close().catch(() => undefined);
      }
    }
  })();
  memoryTemplatePromise = pending;
  return pending;
}

export function isPgliteVirtualUri(value: string | undefined): boolean {
  const v = (value ?? '').trim().toLowerCase();
  return (
    v === 'memory://' ||
    v.startsWith('memory://') ||
    v === 'idb://' ||
    v.startsWith('idb://')
  );
}

function normalizePgliteVirtualUri(value: string | undefined): string {
  const trimmed = (value ?? '').trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === 'memory://') {
    return 'memory://';
  }
  if (lower.startsWith('memory://')) {
    return `memory://${trimmed.slice('memory://'.length)}`;
  }
  if (lower === 'idb://') {
    return 'idb://';
  }
  if (lower.startsWith('idb://')) {
    return `idb://${trimmed.slice('idb://'.length)}`;
  }
  return 'memory://';
}

export class PgdataLockError extends Error {
  readonly code = 'EPGDATALOCKED' as const;
  readonly pgdataDir: string;
  readonly lockPath: string;
  readonly holderPid: number | null;

  constructor(
    message: string,
    details: { pgdataDir: string; lockPath: string; holderPid: number | null },
  ) {
    super(message);
    this.name = 'PgdataLockError';
    this.pgdataDir = details.pgdataDir;
    this.lockPath = details.lockPath;
    this.holderPid = details.holderPid;
  }
}

export interface PgdataLockInspection {
  locked: boolean;
  holderPid: number | null;
  lockId: string | null;
}

const ACTIVE_IN_PROCESS_PGDATA_LOCKS = new Set<string>();
const CORRUPT_PGDATA_LOCK_GRACE_MS = 10_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'EPERM';
  }
}

export function canonicalizePgdataPath(pgdataDir: string): string {
  const resolved = path.resolve(pgdataDir);
  const missingTail: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return missingTail.length > 0
        ? path.join(real, ...missingTail.reverse())
        : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      missingTail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Returns the exclusive lock file path placed as a sibling of `pgdata/`
 * (NEVER inside `pgdata/`, otherwise PGlite/PostgreSQL initdb fails on a non-empty directory).
 */
export function getPgdataLockPath(pgdataDir: string): string {
  const canonical = canonicalizePgdataPath(pgdataDir);
  return path.join(
    path.dirname(canonical),
    `.${path.basename(canonical)}.pgdata.lock`,
  );
}

function readPgdataLockMetadata(lockPath: string): {
  lockId: string | null;
  pid: number | null;
} {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    if (!raw.trim()) {
      return { lockId: null, pid: null };
    }
    const parsed = JSON.parse(raw) as { lockId?: unknown; pid?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') {
      return { lockId: null, pid: null };
    }
    const lockId =
      typeof parsed.lockId === 'string' && parsed.lockId.trim()
        ? parsed.lockId.trim()
        : null;
    const pid =
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
        ? parsed.pid
        : null;
    return { lockId, pid };
  } catch {
    return { lockId: null, pid: null };
  }
}

export function inspectPgdataLock(pgdataDir: string): PgdataLockInspection {
  const canonical = canonicalizePgdataPath(pgdataDir);
  const lockPath = getPgdataLockPath(canonical);

  if (ACTIVE_IN_PROCESS_PGDATA_LOCKS.has(canonical)) {
    const meta = readPgdataLockMetadata(lockPath);
    return {
      locked: true,
      holderPid: process.pid,
      lockId: meta.lockId,
    };
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { locked: false, holderPid: null, lockId: null };
    }
    return { locked: true, holderPid: null, lockId: null };
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { locked: true, holderPid: null, lockId: null };
  }

  const meta = readPgdataLockMetadata(lockPath);
  if (meta.pid !== null) {
    if (meta.pid === process.pid || isProcessAlive(meta.pid)) {
      return {
        locked: true,
        holderPid: meta.pid,
        lockId: meta.lockId,
      };
    }
    return { locked: false, holderPid: null, lockId: null };
  }

  const ageMs = Date.now() - lstat.mtimeMs;
  if (ageMs <= CORRUPT_PGDATA_LOCK_GRACE_MS) {
    return { locked: true, holderPid: null, lockId: meta.lockId };
  }

  return { locked: false, holderPid: null, lockId: null };
}

async function readPgdataLockWithBriefRetry(lockPath: string): Promise<{
  missing: boolean;
  symlinkOrInvalid: boolean;
  lstat: fs.Stats | null;
  lockId: string | null;
  pid: number | null;
}> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(lockPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        return {
          missing: true,
          symlinkOrInvalid: false,
          lstat: null,
          lockId: null,
          pid: null,
        };
      }
      return {
        missing: false,
        symlinkOrInvalid: true,
        lstat: null,
        lockId: null,
        pid: null,
      };
    }

    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return {
        missing: false,
        symlinkOrInvalid: true,
        lstat,
        lockId: null,
        pid: null,
      };
    }

    const raw = (() => {
      try {
        return fs.readFileSync(lockPath, 'utf8');
      } catch {
        return '';
      }
    })();

    if (raw.trim()) {
      const meta = readPgdataLockMetadata(lockPath);
      return {
        missing: false,
        symlinkOrInvalid: false,
        lstat,
        lockId: meta.lockId,
        pid: meta.pid,
      };
    }

    if (attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, 40));
    } else {
      return {
        missing: false,
        symlinkOrInvalid: false,
        lstat,
        lockId: null,
        pid: null,
      };
    }
  }

  return {
    missing: false,
    symlinkOrInvalid: true,
    lstat: null,
    lockId: null,
    pid: null,
  };
}

function generateLockId(): string {
  return `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function acquirePgdataExclusiveLock(
  resolvedDir: string,
): Promise<{ canonicalPgdataDir: string; lockPath: string; release: () => void }> {
  fs.mkdirSync(resolvedDir, { recursive: true });
  const canonicalPgdataDir = fs.realpathSync(resolvedDir);
  const lockPath = getPgdataLockPath(canonicalPgdataDir);

  if (ACTIVE_IN_PROCESS_PGDATA_LOCKS.has(canonicalPgdataDir)) {
    throw new PgdataLockError(
      `PGlite directory "${canonicalPgdataDir}" is already open in this process.`,
      { pgdataDir: canonicalPgdataDir, lockPath, holderPid: process.pid },
    );
  }

  // Reserve in-process synchronously before any await so concurrent createDatabase() calls cannot race.
  ACTIVE_IN_PROCESS_PGDATA_LOCKS.add(canonicalPgdataDir);

  let lockFd: number | null = null;
  let released = false;
  const lockId = generateLockId();

  const cleanupDiskLock = (): void => {
    if (lockFd !== null) {
      try {
        fs.closeSync(lockFd);
      } catch {
        // ignore close failure
      }
      lockFd = null;
    }
    try {
      const st = fs.lstatSync(lockPath);
      if (!st.isSymbolicLink() && st.isFile()) {
        const meta = readPgdataLockMetadata(lockPath);
        if (meta.lockId === lockId) {
          fs.unlinkSync(lockPath);
        }
      }
    } catch {
      // ignore already removed
    }
  };

  const onProcessExit = (): void => {
    if (released) return;
    released = true;
    cleanupDiskLock();
    ACTIVE_IN_PROCESS_PGDATA_LOCKS.delete(canonicalPgdataDir);
  };

  const release = (): void => {
    if (released) return;
    released = true;
    process.off('exit', onProcessExit);
    cleanupDiskLock();
    ACTIVE_IN_PROCESS_PGDATA_LOCKS.delete(canonicalPgdataDir);
  };

  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const preStat = fs.lstatSync(lockPath);
        if (preStat.isSymbolicLink() || !preStat.isFile()) {
          throw new PgdataLockError(
            `Refusing to open PGlite because lock path "${lockPath}" is a symlink or invalid file.`,
            { pgdataDir: canonicalPgdataDir, lockPath, holderPid: null },
          );
        }
      } catch (err) {
        if (err instanceof PgdataLockError) {
          throw err;
        }
        if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
          throw new PgdataLockError(
            `Failed to inspect PGlite lock "${lockPath}": ${err instanceof Error ? err.message : String(err)}`,
            { pgdataDir: canonicalPgdataDir, lockPath, holderPid: null },
          );
        }
      }

      try {
        lockFd = fs.openSync(lockPath, 'wx', 0o600);
        const payload = `${JSON.stringify({
          lockId,
          pid: process.pid,
          pgdata: canonicalPgdataDir,
          startedAt: new Date().toISOString(),
        })}\n`;
        fs.writeSync(lockFd, Buffer.from(payload, 'utf8'));
        fs.fsyncSync(lockFd);
        process.on('exit', onProcessExit);
        return { canonicalPgdataDir, lockPath, release };
      } catch (err) {
        if (lockFd !== null) {
          try {
            fs.closeSync(lockFd);
          } catch {
            // ignore
          }
          lockFd = null;
        }

        const code = (err as NodeJS.ErrnoException | null)?.code;
        if (code !== 'EEXIST') {
          throw err;
        }

        const info = await readPgdataLockWithBriefRetry(lockPath);
        if (info.missing && attempt === 0) {
          continue;
        }
        if (info.symlinkOrInvalid || !info.lstat) {
          throw new PgdataLockError(
            `Refusing to open PGlite because lock "${lockPath}" is invalid or a symbolic link.`,
            { pgdataDir: canonicalPgdataDir, lockPath, holderPid: null },
          );
        }

        if (
          info.pid !== null &&
          (info.pid === process.pid || isProcessAlive(info.pid))
        ) {
          throw new PgdataLockError(
            `PGlite directory "${canonicalPgdataDir}" is locked by active process PID ${info.pid}.`,
            { pgdataDir: canonicalPgdataDir, lockPath, holderPid: info.pid },
          );
        }

        const isDeadPid = info.pid !== null && !isProcessAlive(info.pid);
        const isExpiredCorrupt =
          info.pid === null &&
          Date.now() - info.lstat.mtimeMs > CORRUPT_PGDATA_LOCK_GRACE_MS;

        if ((isDeadPid || isExpiredCorrupt) && attempt === 0) {
          try {
            const recheck = fs.lstatSync(lockPath);
            if (
              !recheck.isSymbolicLink() &&
              recheck.isFile() &&
              recheck.ino === info.lstat.ino
            ) {
              fs.unlinkSync(lockPath);
              continue;
            }
          } catch {
            // fall through to locked error if race occurred
          }
        }

        throw new PgdataLockError(
          `PGlite directory "${canonicalPgdataDir}" is currently locked (${lockPath}).`,
          { pgdataDir: canonicalPgdataDir, lockPath, holderPid: info.pid },
        );
      }
    }

    throw new PgdataLockError(
      `PGlite directory "${canonicalPgdataDir}" is currently locked (${lockPath}).`,
      { pgdataDir: canonicalPgdataDir, lockPath, holderPid: null },
    );
  } catch (err) {
    release();
    throw err;
  }
}

export async function createDatabase(opts: CreateDatabaseOptions = {}): Promise<DatabaseContext> {
  const runBootstrap = opts.runBootstrap ?? true;
  const explicitVirtualUri = isPgliteVirtualUri(opts.dataDir);
  const envVirtualUri =
    opts.dataDir === undefined &&
    !opts.databaseUrl &&
    !opts.pool &&
    isPgliteVirtualUri(process.env.FIELDNOTES_PGDATA_DIR);
  const useVirtualPglite = Boolean(opts.inMemory || explicitVirtualUri || envVirtualUri);

  const envDbUrl = useVirtualPglite
    ? undefined
    : (opts.databaseUrl ?? process.env.DATABASE_URL)?.trim();

  if (!useVirtualPglite && (opts.pool || envDbUrl)) {
    const ownsPool = !opts.pool;
    const pool =
      opts.pool ??
      new pg.Pool({
        connectionString: envDbUrl,
        max: 10,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
      });

    let closed = false;
    const execRaw = async (sqlText: string): Promise<void> => {
      await pool.query(sqlText);
    };
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      if (ownsPool) {
        await pool.end();
      }
    };

    try {
      if (runBootstrap) {
        await execRaw(BOOTSTRAP_SQL);
      }
      const db: AppDatabase = drizzleNodePg(pool, { schema });
      return { db, storageMode: 'postgres', execRaw, close };
    } catch (err) {
      await close().catch(() => undefined);
      throw err;
    }
  }

  // Default Local-First Mode: @electric-sql/pglite@0.6.1 + @electric-sql/pglite-pgvector@0.1.1
  let targetUri = 'memory://';
  let pgdataLock: { release: () => void } | null = null;

  if (useVirtualPglite) {
    targetUri = opts.inMemory
      ? 'memory://'
      : normalizePgliteVirtualUri(opts.dataDir ?? process.env.FIELDNOTES_PGDATA_DIR);
  } else {
    const rawDiskDir =
      opts.dataDir?.trim() ||
      process.env.FIELDNOTES_PGDATA_DIR?.trim() ||
      path.join(
        resolveDefaultRuntimeDataDir(
          resolvePackageRoot(import.meta.url),
          process.env,
        ),
        'pgdata',
      );
    const resolvedDir = path.resolve(rawDiskDir);
    const lockHandle = await acquirePgdataExclusiveLock(resolvedDir);
    pgdataLock = lockHandle;
    targetUri = lockHandle.canonicalPgdataDir;
  }

  let pglite: PGlite | null = null;
  let closed = false;
  const releaseLock = (): void => {
    if (pgdataLock) {
      pgdataLock.release();
      pgdataLock = null;
    }
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      if (pglite && !pglite.closed) {
        await pglite.close();
      }
    } finally {
      releaseLock();
    }
  };

  try {
    const isVirtualMemoryTarget =
      useVirtualPglite && targetUri.toLowerCase().startsWith('memory://');
    const isEmptyDiskPgdata =
      !useVirtualPglite &&
      (() => {
        try {
          return fs.readdirSync(targetUri).length === 0;
        } catch {
          return false;
        }
      })();
    const template =
      (isVirtualMemoryTarget || isEmptyDiskPgdata) && runBootstrap
        ? await getBootstrappedMemoryTemplate()
        : null;
    const wasmAssets = template ? null : await getPgliteWasmAssets();

    pglite = template
      ? await PGlite.create(targetUri, {
          extensions: { vector },
          pgliteWasmModule: template.pgliteWasmModule,
          fsBundle: template.fsBundle,
          loadDataDir: template.bootstrappedDataDir,
          ...(isVirtualMemoryTarget ? { relaxedDurability: true } : {}),
        })
      : await PGlite.create(targetUri, {
          extensions: { vector },
          ...(wasmAssets
            ? {
                pgliteWasmModule: wasmAssets.pgliteWasmModule,
                fsBundle: wasmAssets.fsBundle,
              }
            : {}),
        });

    const execRaw = async (sqlText: string): Promise<void> => {
      await pglite!.exec(sqlText);
    };

    if (runBootstrap && !template) {
      await execRaw(BOOTSTRAP_SQL);
    }
    const db: AppDatabase = drizzlePglite(pglite, { schema });
    return { db, storageMode: 'pglite', execRaw, close };
  } catch (err) {
    await close().catch(() => {
      releaseLock();
    });
    throw err;
  }
}

export { schema };
