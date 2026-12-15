import crypto from 'node:crypto';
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
import {
  acquireExclusiveFileLock,
  getCurrentProcessStartToken,
  inspectExclusiveLockState,
  isPidAlive,
  isProcessInstanceAlive,
} from '../fileLock';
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
  /** Internal deterministic lock hooks for concurrent contention regression tests */
  _lockTestHooks?: {
    onBeforeEvictDeadLock?: () => Promise<void> | void;
    onAfterDoorwayEnterSync?: () => void;
    onBeforeDoorwayExitSync?: () => void;
    onBeforeMirrorReleaseSync?: () => void;
    onBeforeTicketReleaseSync?: () => void;
  };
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

export function inspectPgdataLock(pgdataDir: string): PgdataLockInspection {
  try {
    const canonical = canonicalizePgdataPath(pgdataDir);
    const lockPath = getPgdataLockPath(canonical);

    if (ACTIVE_IN_PROCESS_PGDATA_LOCKS.has(canonical)) {
      const ext = inspectExclusiveLockState(
        lockPath,
        CORRUPT_PGDATA_LOCK_GRACE_MS,
      );
      return {
        locked: true,
        holderPid: process.pid,
        lockId: ext.lockId,
      };
    }

    return inspectExclusiveLockState(lockPath, CORRUPT_PGDATA_LOCK_GRACE_MS);
  } catch {
    return { locked: true, holderPid: null, lockId: null };
  }
}

export const PGDATA_STAGING_INIT_MARKER = '.fieldnotes-staging-init.json';
const PGDATA_STAGING_INIT_MARKER_MAGIC = 'fieldnotes-pgdata-staging-init';
const PGDATA_STAGING_INIT_MARKER_VERSION = 1;
const STAGING_SUFFIX_RE =
  /^(\d+)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export interface WritePgdataStagingInitMarkerParams {
  canonicalPgdataDir: string;
  pid: number;
  procStartToken?: string | null;
  stagingId: string;
}

export function writePgdataStagingInitMarker(
  stageDir: string,
  params: WritePgdataStagingInitMarkerParams,
): string {
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const targetCanonicalPathHash = crypto
    .createHash('sha256')
    .update(canonicalizePgdataPath(params.canonicalPgdataDir))
    .digest('hex');
  const markerPath = path.join(stageDir, PGDATA_STAGING_INIT_MARKER);
  const tmpPath = path.join(
    stageDir,
    `.${PGDATA_STAGING_INIT_MARKER}.tmp.${process.pid}.${crypto.randomUUID()}`,
  );
  const serialized = `${JSON.stringify({
    magic: PGDATA_STAGING_INIT_MARKER_MAGIC,
    version: PGDATA_STAGING_INIT_MARKER_VERSION,
    targetCanonicalPathHash,
    pid: params.pid,
    procStartToken: params.procStartToken ?? null,
    stagingId: params.stagingId,
    createdAt: Date.now(),
  })}\n`;

  let tmpCreated = false;
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    tmpCreated = true;
    try {
      fs.writeSync(fd, Buffer.from(serialized, 'utf8'));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, markerPath);
    tmpCreated = false;
    return markerPath;
  } finally {
    if (tmpCreated) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore temp file cleanup failure
      }
    }
  }
}

function cleanupStaleInitStagingDirs(canonicalPgdataDir: string): void {
  const canonicalTarget = canonicalizePgdataPath(canonicalPgdataDir);
  const parentDir = path.dirname(canonicalTarget);
  const prefix = `.${path.basename(canonicalTarget)}.init.`;
  const expectedTargetHash = crypto
    .createHash('sha256')
    .update(canonicalTarget)
    .digest('hex');

  let entries: string[];
  try {
    entries = fs.readdirSync(parentDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return;
    }
    throw err;
  }

  for (const entry of entries) {
    if (!entry.startsWith(prefix)) {
      continue;
    }
    const suffix = entry.slice(prefix.length);
    const match = STAGING_SUFFIX_RE.exec(suffix);
    if (!match) {
      continue;
    }

    const dirPid = Number(match[1]);
    const dirStagingId = match[2]!;
    if (!Number.isSafeInteger(dirPid) || dirPid <= 0) {
      continue;
    }

    const candidatePath = path.join(parentDir, entry);
    let candidateStat: fs.Stats;
    try {
      candidateStat = fs.lstatSync(candidatePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        continue;
      }
      throw err;
    }
    if (candidateStat.isSymbolicLink() || !candidateStat.isDirectory()) {
      continue;
    }

    const markerPath = path.join(candidatePath, PGDATA_STAGING_INIT_MARKER);
    let markerStat: fs.Stats;
    try {
      markerStat = fs.lstatSync(markerPath);
    } catch {
      continue;
    }
    if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
      continue;
    }

    let parsed: Record<string, unknown> | null = null;
    try {
      const raw = fs.readFileSync(markerPath, 'utf8');
      const data = JSON.parse(raw) as unknown;
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        parsed = data as Record<string, unknown>;
      }
    } catch {
      continue;
    }

    if (
      !parsed ||
      parsed.magic !== PGDATA_STAGING_INIT_MARKER_MAGIC ||
      parsed.version !== PGDATA_STAGING_INIT_MARKER_VERSION ||
      parsed.targetCanonicalPathHash !== expectedTargetHash ||
      typeof parsed.pid !== 'number' ||
      parsed.pid !== dirPid ||
      typeof parsed.stagingId !== 'string' ||
      parsed.stagingId !== dirStagingId
    ) {
      continue;
    }

    const procStartToken =
      typeof parsed.procStartToken === 'string' ? parsed.procStartToken : null;
    if (
      parsed.pid === process.pid ||
      isProcessInstanceAlive(parsed.pid, procStartToken)
    ) {
      continue;
    }

    // All 4 conditions proven: propagate fs.rmSync errors (e.g. EACCES on 0o555)
    fs.rmSync(candidatePath, { recursive: true, force: true });
  }
}

interface PgdataLockHandle {
  canonicalPgdataDir: string;
  lockPath: string;
  releaseAsync: () => Promise<void>;
  releaseSync: () => void;
}

async function acquirePgdataExclusiveLock(
  resolvedDir: string,
  lockTestHooks?: CreateDatabaseOptions['_lockTestHooks'],
): Promise<PgdataLockHandle> {
  const parentInputDir = path.dirname(resolvedDir);
  fs.mkdirSync(parentInputDir, { recursive: true });
  const realParentDir = fs.realpathSync(parentInputDir);
  const baseName = path.basename(resolvedDir);
  const candidateCanonical = path.join(realParentDir, baseName);

  let canonicalPgdataDir = candidateCanonical;
  try {
    const st = fs.lstatSync(resolvedDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new PgdataLockError(
        `Refusing to open PGlite because pgdata path "${resolvedDir}" is a symbolic link or not a directory.`,
        {
          pgdataDir: candidateCanonical,
          lockPath: getPgdataLockPath(candidateCanonical),
          holderPid: null,
        },
      );
    }
    canonicalPgdataDir = fs.realpathSync(resolvedDir);
  } catch (err) {
    if (err instanceof PgdataLockError) {
      throw err;
    }
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const lockPath = getPgdataLockPath(canonicalPgdataDir);

  if (ACTIVE_IN_PROCESS_PGDATA_LOCKS.has(canonicalPgdataDir)) {
    throw new PgdataLockError(
      `PGlite directory "${canonicalPgdataDir}" is already open in this process.`,
      { pgdataDir: canonicalPgdataDir, lockPath, holderPid: process.pid },
    );
  }

  let released = false;
  let diskHandle:
    | {
        release(): Promise<void>;
        releaseSync(): void;
      }
    | null = null;

  const onProcessExit = (): void => {
    if (released) return;
    released = true;
    try {
      diskHandle?.releaseSync();
    } finally {
      ACTIVE_IN_PROCESS_PGDATA_LOCKS.delete(canonicalPgdataDir);
    }
  };

  const releaseSync = (): void => {
    if (released) return;
    released = true;
    try {
      process.off('exit', onProcessExit);
      diskHandle?.releaseSync();
    } finally {
      ACTIVE_IN_PROCESS_PGDATA_LOCKS.delete(canonicalPgdataDir);
    }
  };

  const releaseAsync = async (): Promise<void> => {
    if (released) return;
    released = true;
    try {
      process.off('exit', onProcessExit);
      if (diskHandle) {
        try {
          await diskHandle.release();
        } catch {
          diskHandle.releaseSync();
        }
      }
    } finally {
      ACTIVE_IN_PROCESS_PGDATA_LOCKS.delete(canonicalPgdataDir);
    }
  };

  // Reserve in-process synchronously before any await so concurrent createDatabase() calls cannot race.
  ACTIVE_IN_PROCESS_PGDATA_LOCKS.add(canonicalPgdataDir);

  try {
    const acquired = await acquireExclusiveFileLock(lockPath, {
      corruptGraceMs: CORRUPT_PGDATA_LOCK_GRACE_MS,
      waitTimeoutMs: 0,
      payload: {
        pgdata: canonicalPgdataDir,
        startedAt: new Date().toISOString(),
      },
      onBeforeEvictDeadLock: lockTestHooks?.onBeforeEvictDeadLock,
      onAfterDoorwayEnterSync: lockTestHooks?.onAfterDoorwayEnterSync,
      onBeforeDoorwayExitSync: lockTestHooks?.onBeforeDoorwayExitSync,
      onBeforeMirrorReleaseSync: lockTestHooks?.onBeforeMirrorReleaseSync,
      onBeforeTicketReleaseSync: lockTestHooks?.onBeforeTicketReleaseSync,
    });

    if (!acquired.acquired) {
      if (acquired.reason === 'invalid_lock') {
        throw new PgdataLockError(
          `Refusing to open PGlite because lock "${lockPath}" is invalid or a symbolic link.`,
          { pgdataDir: canonicalPgdataDir, lockPath, holderPid: null },
        );
      }
      if (acquired.reason === 'live_holder' && acquired.holderPid !== null) {
        throw new PgdataLockError(
          `PGlite directory "${canonicalPgdataDir}" is locked by active process PID ${acquired.holderPid}.`,
          {
            pgdataDir: canonicalPgdataDir,
            lockPath,
            holderPid: acquired.holderPid,
          },
        );
      }
      throw new PgdataLockError(
        `PGlite directory "${canonicalPgdataDir}" is currently locked (${lockPath}).`,
        { pgdataDir: canonicalPgdataDir, lockPath, holderPid: acquired.holderPid },
      );
    }

    diskHandle = acquired.handle;
    process.on('exit', onProcessExit);
    return { canonicalPgdataDir, lockPath, releaseAsync, releaseSync };
  } catch (err) {
    releaseSync();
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
  let pgdataLock: PgdataLockHandle | null = null;
  let pglite: PGlite | null = null;
  let closed = false;

  const releaseLockAsync = async (): Promise<void> => {
    if (pgdataLock) {
      const handle = pgdataLock;
      pgdataLock = null;
      await handle.releaseAsync();
    }
  };
  const releaseLockSync = (): void => {
    if (pgdataLock) {
      const handle = pgdataLock;
      pgdataLock = null;
      handle.releaseSync();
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
      await releaseLockAsync();
    }
  };

  try {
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
      const lockHandle = await acquirePgdataExclusiveLock(
        resolvedDir,
        opts._lockTestHooks,
      );
      pgdataLock = lockHandle;
      targetUri = lockHandle.canonicalPgdataDir;
      cleanupStaleInitStagingDirs(targetUri);
    }

    const isVirtualMemoryTarget =
      useVirtualPglite && targetUri.toLowerCase().startsWith('memory://');

    if (isVirtualMemoryTarget) {
      const template = runBootstrap ? await getBootstrappedMemoryTemplate() : null;
      const wasmAssets = template ? null : await getPgliteWasmAssets();

      pglite = template
        ? await PGlite.create(targetUri, {
            extensions: { vector },
            pgliteWasmModule: template.pgliteWasmModule,
            fsBundle: template.fsBundle,
            loadDataDir: template.bootstrappedDataDir,
            relaxedDurability: true,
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
    }

    if (useVirtualPglite) {
      const wasmAssets = await getPgliteWasmAssets();
      pglite = await PGlite.create(targetUri, {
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
      if (runBootstrap) {
        await execRaw(BOOTSTRAP_SQL);
      }
      const db: AppDatabase = drizzlePglite(pglite, { schema });
      return { db, storageMode: 'pglite', execRaw, close };
    }

    // Local disk PGlite: determine whether targetUri is brand-new/empty vs an existing initialized database.
    let needsAtomicInit = false;
    let targetExistsEmpty = false;
    try {
      const targetStat = fs.lstatSync(targetUri);
      if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
        throw new Error(`Invalid PGlite directory "${targetUri}".`);
      }
      if (fs.readdirSync(targetUri).length === 0) {
        needsAtomicInit = true;
        targetExistsEmpty = true;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
        needsAtomicInit = true;
        targetExistsEmpty = false;
      } else {
        throw err;
      }
    }

    if (needsAtomicInit) {
      const parentDir = path.dirname(targetUri);
      const baseName = path.basename(targetUri);
      const stagingId = crypto.randomUUID();
      const stageDir = path.join(
        parentDir,
        `.${baseName}.init.${process.pid}.${stagingId}`,
      );
      fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });

      let stagePglite: PGlite | null = null;
      const stageTemplate = runBootstrap
        ? await getBootstrappedMemoryTemplate()
        : null;
      const stageWasmAssets = stageTemplate
        ? null
        : await getPgliteWasmAssets();

      try {
        if (stageTemplate) {
          writePgdataStagingInitMarker(stageDir, {
            canonicalPgdataDir: targetUri,
            pid: process.pid,
            procStartToken: getCurrentProcessStartToken(),
            stagingId,
          });
          stagePglite = await PGlite.create(stageDir, {
            extensions: { vector },
            pgliteWasmModule: stageTemplate.pgliteWasmModule,
            fsBundle: stageTemplate.fsBundle,
            loadDataDir: stageTemplate.bootstrappedDataDir,
          });
        } else {
          stagePglite = await PGlite.create(stageDir, {
            extensions: { vector },
            ...(stageWasmAssets
              ? {
                  pgliteWasmModule: stageWasmAssets.pgliteWasmModule,
                  fsBundle: stageWasmAssets.fsBundle,
                }
              : {}),
          });
          writePgdataStagingInitMarker(stageDir, {
            canonicalPgdataDir: targetUri,
            pid: process.pid,
            procStartToken: getCurrentProcessStartToken(),
            stagingId,
          });
        }

        if (runBootstrap && !stageTemplate) {
          await stagePglite.exec(BOOTSTRAP_SQL);
        }

        await stagePglite.query('SELECT 1 AS ok');
        if (runBootstrap) {
          const checkRes = await stagePglite.query<{ rel: string | null }>(
            "SELECT to_regclass('public.projects') AS rel",
          );
          if (!checkRes.rows[0]?.rel) {
            throw new Error(
              'PGlite staging initialization failed to materialize public.projects.',
            );
          }
        }

        // Flush clean Postgres shutdown checkpoint into stageDir before atomic renameSync.
        await stagePglite.close();
        stagePglite = null;

        if (
          !fs.existsSync(path.join(stageDir, 'PG_VERSION')) ||
          !fs.existsSync(path.join(stageDir, 'global', 'pg_control'))
        ) {
          throw new Error(
            'PGlite staging directory missing PG_VERSION or global/pg_control after close().',
          );
        }

        if (targetExistsEmpty) {
          fs.rmdirSync(targetUri);
        }
        fs.rmSync(path.join(stageDir, PGDATA_STAGING_INIT_MARKER), {
          force: true,
        });
        fs.renameSync(stageDir, targetUri);
      } catch (err) {
        if (stagePglite && !stagePglite.closed) {
          await stagePglite.close().catch(() => undefined);
        }
        fs.rmSync(stageDir, { recursive: true, force: true });
        throw err;
      }

      const runtimeWasmAssets =
        stageTemplate ?? stageWasmAssets ?? (await getPgliteWasmAssets());
      pglite = await PGlite.create(targetUri, {
        extensions: { vector },
        ...(runtimeWasmAssets
          ? {
              pgliteWasmModule: runtimeWasmAssets.pgliteWasmModule,
              fsBundle: runtimeWasmAssets.fsBundle,
            }
          : {}),
      });

      const execRaw = async (sqlText: string): Promise<void> => {
        await pglite!.exec(sqlText);
      };
      const db: AppDatabase = drizzlePglite(pglite, { schema });
      return { db, storageMode: 'pglite', execRaw, close };
    }

    // Existing initialized pgdata directory: open in place without disturbing existing data.
    const wasmAssets = await getPgliteWasmAssets();
    pglite = await PGlite.create(targetUri, {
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

    if (runBootstrap) {
      await execRaw(BOOTSTRAP_SQL);
    }
    const db: AppDatabase = drizzlePglite(pglite, { schema });
    return { db, storageMode: 'pglite', execRaw, close };
  } catch (err) {
    await close().catch(() => {});
    releaseLockSync();
    throw err;
  }
}

export { schema };
