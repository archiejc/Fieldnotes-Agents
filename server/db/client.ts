import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import pg from 'pg';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { drizzle as drizzleNodePg } from 'drizzle-orm/node-postgres';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import { BOOTSTRAP_SQL } from './bootstrapSql';
import { acquireExclusiveFileLock, getCurrentProcessStartToken, inspectExclusiveLockState, isProcessInstanceAlive } from '../fileLock';
import { resolveDefaultRuntimeDataDir } from '../listenOptions';
import { preferUnpackedPath, resolvePackageRoot } from '../runtimePaths';

interface AppQueryResult<TRow> { readonly rows: TRow[] }
export interface AppQueryResultHKT extends PgQueryResultHKT {
  readonly type: AppQueryResult<this['row']>;
}
export type AppDatabase = PgDatabase<AppQueryResultHKT, typeof schema>;
export interface DatabaseContext { db: AppDatabase; storageMode: 'pglite' | 'postgres'; execRaw(sqlText: string): Promise<void>; close(): Promise<void> }
type LockTestHooks = {
  onBeforeEvictDeadLock?: () => Promise<void> | void;
  onAfterDoorwayEnterSync?: () => void;
  onBeforeDoorwayExitSync?: () => void;
  onBeforeMirrorReleaseSync?: () => void;
  onBeforeTicketReleaseSync?: () => void;
};
export interface CreateDatabaseOptions {
  dataDir?: string; inMemory?: boolean; databaseUrl?: string; pool?: pg.Pool; runBootstrap?: boolean; _lockTestHooks?: LockTestHooks;
}
interface PgliteWasmAssets { pgliteWasmModule: WebAssembly.Module; fsBundle: Blob }
interface PgliteMemoryTemplate extends PgliteWasmAssets { bootstrappedDataDir: File | Blob }

let wasmAssetsPromise: Promise<PgliteWasmAssets | null> | null = null;
let memoryTemplatePromise: Promise<PgliteMemoryTemplate | null> | null = null;
const sha256Hex = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;

export function resolvePgliteDistAssetsPaths(resolvedEntryPath: string, existsSyncFn: (p: string) => boolean = fs.existsSync) {
  const distDir = preferUnpackedPath(path.dirname(resolvedEntryPath), existsSyncFn);
  return {
    distDir,
    wasmPath: preferUnpackedPath(path.join(distDir, 'pglite.wasm'), existsSyncFn),
    dataPath: preferUnpackedPath(path.join(distDir, 'pglite.data'), existsSyncFn),
  };
}

function getPgliteWasmAssets(): Promise<PgliteWasmAssets | null> {
  if (wasmAssetsPromise) return wasmAssetsPromise;
  const pending = (async (): Promise<PgliteWasmAssets | null> => {
    try {
      const req = createRequire(import.meta.url);
      const { wasmPath, dataPath } = resolvePgliteDistAssetsPaths(req.resolve('@electric-sql/pglite'));
      const [wasmBytes, dataRaw] = await Promise.all([fs.promises.readFile(wasmPath), fs.promises.readFile(dataPath)]);
      const dataCopy = new Uint8Array(dataRaw.byteLength);
      dataCopy.set(dataRaw);
      return { pgliteWasmModule: await WebAssembly.compile(wasmBytes), fsBundle: new Blob([dataCopy]) };
    } catch {
      wasmAssetsPromise = null;
      return null;
    }
  })();
  return (wasmAssetsPromise = pending);
}

function getBootstrappedMemoryTemplate(): Promise<PgliteMemoryTemplate | null> {
  if (memoryTemplatePromise) return memoryTemplatePromise;
  const pending = (async (): Promise<PgliteMemoryTemplate | null> => {
    const assets = await getPgliteWasmAssets();
    if (!assets) {
      memoryTemplatePromise = null;
      return null;
    }
    let tmpl: PGlite | null = null;
    try {
      tmpl = await PGlite.create('memory://', {
        extensions: { vector }, pgliteWasmModule: assets.pgliteWasmModule, fsBundle: assets.fsBundle, relaxedDurability: true,
      });
      await tmpl.exec(BOOTSTRAP_SQL);
      return { ...assets, bootstrappedDataDir: await tmpl.dumpDataDir('none') };
    } catch {
      memoryTemplatePromise = null;
      return null;
    } finally {
      if (tmpl && !tmpl.closed) await tmpl.close().catch(() => undefined);
    }
  })();
  return (memoryTemplatePromise = pending);
}

const openPglite = (uri: string, assets: PgliteWasmAssets | null, extra: Record<string, unknown> = {}) =>
  PGlite.create(uri, { extensions: { vector }, ...(assets ? { pgliteWasmModule: assets.pgliteWasmModule, fsBundle: assets.fsBundle } : {}), ...extra });

export const isPgliteVirtualUri = (v: string | undefined): boolean => {
  const s = (v ?? '').trim().toLowerCase();
  return s === 'memory://' || s.startsWith('memory://') || s === 'idb://' || s.startsWith('idb://');
};
const normalizePgliteVirtualUri = (v: string | undefined): string => {
  const t = (v ?? '').trim();
  const l = t.toLowerCase();
  if (l.startsWith('memory://')) return `memory://${t.slice(9)}`;
  if (l.startsWith('idb://')) return `idb://${t.slice(6)}`;
  return 'memory://';
};

export class PgdataLockError extends Error {
  readonly code = 'EPGDATALOCKED' as const;
  readonly pgdataDir: string;
  readonly lockPath: string;
  readonly holderPid: number | null;
  constructor(message: string, details: { pgdataDir: string; lockPath: string; holderPid: number | null }) {
    super(message);
    this.name = 'PgdataLockError';
    this.pgdataDir = details.pgdataDir;
    this.lockPath = details.lockPath;
    this.holderPid = details.holderPid;
  }
}
export interface PgdataLockInspection { locked: boolean; holderPid: number | null; lockId: string | null }
const ACTIVE_LOCKS = new Set<string>();
const CORRUPT_GRACE_MS = 10_000;

export function canonicalizePgdataPath(pgdataDir: string): string {
  const resolved = path.resolve(pgdataDir);
  const tail: string[] = [];
  let cursor = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/** Sibling lock path outside `pgdata/` so PGlite/Postgres initdb sees an empty directory. */
export const getPgdataLockPath = (pgdataDir: string): string => {
  const c = canonicalizePgdataPath(pgdataDir);
  return path.join(path.dirname(c), `.${path.basename(c)}.pgdata.lock`);
};

export function inspectPgdataLock(pgdataDir: string): PgdataLockInspection {
  try {
    const canonical = canonicalizePgdataPath(pgdataDir);
    const ext = inspectExclusiveLockState(getPgdataLockPath(canonical), CORRUPT_GRACE_MS);
    return ACTIVE_LOCKS.has(canonical) ? { locked: true, holderPid: process.pid, lockId: ext.lockId } : ext;
  } catch {
    return { locked: true, holderPid: null, lockId: null };
  }
}

export const PGDATA_STAGING_INIT_MARKER = '.fieldnotes-staging-init.json';
const MARKER_MAGIC = 'fieldnotes-pgdata-staging-init';
const STAGING_SUFFIX_RE = /^(\d+)\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
export interface WritePgdataStagingInitMarkerParams {
  canonicalPgdataDir: string; pid: number; procStartToken?: string | null; stagingId: string;
}

export function writePgdataStagingInitMarker(stageDir: string, params: WritePgdataStagingInitMarkerParams): string {
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const markerPath = path.join(stageDir, PGDATA_STAGING_INIT_MARKER);
  const tmpPath = path.join(stageDir, `.${PGDATA_STAGING_INIT_MARKER}.tmp.${process.pid}.${crypto.randomUUID()}`);
  const body = Buffer.from(`${JSON.stringify({
    magic: MARKER_MAGIC, version: 1, targetCanonicalPathHash: sha256Hex(canonicalizePgdataPath(params.canonicalPgdataDir)),
    pid: params.pid, procStartToken: params.procStartToken ?? null, stagingId: params.stagingId, createdAt: Date.now(),
  })}\n`, 'utf8');
  let created = false;
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    created = true;
    try {
      fs.writeSync(fd, body);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, markerPath);
    created = false;
    return markerPath;
  } finally {
    if (created) {
      try {
        fs.unlinkSync(tmpPath);
      } catch { /* ignore */ }
    }
  }
}

function cleanupStaleInitStagingDirs(canonicalPgdataDir: string): void {
  const canonicalTarget = canonicalizePgdataPath(canonicalPgdataDir);
  const parentDir = path.dirname(canonicalTarget);
  const prefix = `.${path.basename(canonicalTarget)}.init.`;
  const expectedHash = sha256Hex(canonicalTarget);
  let entries: string[];
  try {
    entries = fs.readdirSync(parentDir);
  } catch (e) {
    if (errCode(e) === 'ENOENT') return;
    throw e;
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const match = STAGING_SUFFIX_RE.exec(entry.slice(prefix.length));
    const dirPid = match ? Number(match[1]) : 0;
    if (!match || !Number.isSafeInteger(dirPid) || dirPid <= 0) continue;
    const candidate = path.join(parentDir, entry);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(candidate);
    } catch (e) {
      if (errCode(e) === 'ENOENT') continue;
      throw e;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    const markerPath = path.join(candidate, PGDATA_STAGING_INIT_MARKER);
    let parsed: Record<string, unknown> | null = null;
    try {
      const mst = fs.lstatSync(markerPath);
      if (mst.isSymbolicLink() || !mst.isFile()) continue;
      const d = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      if (d && typeof d === 'object' && !Array.isArray(d)) parsed = d as Record<string, unknown>;
    } catch {
      continue;
    }
    if (
      !parsed || parsed.magic !== MARKER_MAGIC || parsed.version !== 1 ||
      parsed.targetCanonicalPathHash !== expectedHash || parsed.pid !== dirPid || parsed.stagingId !== match[2]
    ) continue;
    const token = typeof parsed.procStartToken === 'string' ? parsed.procStartToken : null;
    if (dirPid === process.pid || isProcessInstanceAlive(dirPid, token)) continue;
    fs.rmSync(candidate, { recursive: true, force: true });
  }
}

interface PgdataLockHandle { canonicalPgdataDir: string; lockPath: string; releaseAsync: () => Promise<void>; releaseSync: () => void }

async function acquirePgdataExclusiveLock(resolvedDir: string, lockTestHooks?: LockTestHooks): Promise<PgdataLockHandle> {
  fs.mkdirSync(path.dirname(resolvedDir), { recursive: true });
  const candidate = path.join(fs.realpathSync(path.dirname(resolvedDir)), path.basename(resolvedDir));
  let canonical = candidate;
  try {
    const st = fs.lstatSync(resolvedDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new PgdataLockError(
        `Refusing to open PGlite because pgdata path "${resolvedDir}" is a symbolic link or not a directory.`,
        { pgdataDir: candidate, lockPath: getPgdataLockPath(candidate), holderPid: null },
      );
    }
    canonical = fs.realpathSync(resolvedDir);
  } catch (e) {
    if (e instanceof PgdataLockError || errCode(e) !== 'ENOENT') throw e;
  }

  const lockPath = getPgdataLockPath(canonical);
  if (ACTIVE_LOCKS.has(canonical)) {
    throw new PgdataLockError(`PGlite directory "${canonical}" is already open in this process.`, { pgdataDir: canonical, lockPath, holderPid: process.pid });
  }
  let released = false;
  let diskHandle: { release(): Promise<void>; releaseSync(): void } | null = null;
  const finish = (asyncMode: boolean): Promise<void> | void => {
    if (released) return;
    released = true;
    process.off('exit', onExit);
    if (asyncMode && diskHandle) {
      return diskHandle.release().catch(() => diskHandle?.releaseSync()).finally(() => {
        ACTIVE_LOCKS.delete(canonical);
      });
    }
    try {
      diskHandle?.releaseSync();
    } finally {
      ACTIVE_LOCKS.delete(canonical);
    }
  };
  const onExit = () => finish(false);
  const releaseSync = () => finish(false);
  const releaseAsync = async () => { await finish(true); };

  ACTIVE_LOCKS.add(canonical);
  try {
    const acq = await acquireExclusiveFileLock(lockPath, {
      corruptGraceMs: CORRUPT_GRACE_MS, waitTimeoutMs: 0,
      payload: { pgdata: canonical, startedAt: new Date().toISOString() }, ...lockTestHooks,
    });
    if (!acq.acquired) {
      const msg = acq.reason === 'invalid_lock'
        ? `Refusing to open PGlite because lock "${lockPath}" is invalid or a symbolic link.`
        : acq.reason === 'live_holder' && acq.holderPid !== null
          ? `PGlite directory "${canonical}" is locked by active process PID ${acq.holderPid}.`
          : `PGlite directory "${canonical}" is currently locked (${lockPath}).`;
      throw new PgdataLockError(msg, { pgdataDir: canonical, lockPath, holderPid: acq.reason === 'invalid_lock' ? null : acq.holderPid });
    }
    diskHandle = acq.handle;
    process.on('exit', onExit);
    return { canonicalPgdataDir: canonical, lockPath, releaseAsync, releaseSync };
  } catch (e) {
    releaseSync();
    throw e;
  }
}

export async function createDatabase(opts: CreateDatabaseOptions = {}): Promise<DatabaseContext> {
  const runBootstrap = opts.runBootstrap ?? true;
  const useVirtual = Boolean(
    opts.inMemory || isPgliteVirtualUri(opts.dataDir) ||
      (opts.dataDir === undefined && !opts.databaseUrl && !opts.pool && isPgliteVirtualUri(process.env.FIELDNOTES_PGDATA_DIR)),
  );
  const envDbUrl = useVirtual ? undefined : (opts.databaseUrl ?? process.env.DATABASE_URL)?.trim();
  if (!useVirtual && (opts.pool || envDbUrl)) {
    const ownsPool = !opts.pool;
    const pool = opts.pool ?? new pg.Pool({ connectionString: envDbUrl, max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 });
    let closed = false;
    const execRaw = async (s: string) => { await pool.query(s); };
    const close = async () => {
      if (closed) return;
      closed = true;
      if (ownsPool) await pool.end();
    };
    try {
      if (runBootstrap) await execRaw(BOOTSTRAP_SQL);
      return { db: drizzleNodePg(pool, { schema }) as AppDatabase, storageMode: 'postgres', execRaw, close };
    } catch (e) {
      await close().catch(() => undefined);
      throw e;
    }
  }

  let pgdataLock: PgdataLockHandle | null = null;
  let pglite: PGlite | null = null;
  let closed = false;
  const releaseSync = () => {
    if (!pgdataLock) return;
    const h = pgdataLock;
    pgdataLock = null;
    h.releaseSync();
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      if (pglite && !pglite.closed) await pglite.close();
    } finally {
      if (pgdataLock) {
        const h = pgdataLock;
        pgdataLock = null;
        await h.releaseAsync();
      }
    }
  };
  const wrap = async (inst: PGlite, shouldBoot: boolean): Promise<DatabaseContext> => {
    pglite = inst;
    const execRaw = async (s: string) => { await pglite!.exec(s); };
    if (shouldBoot) await execRaw(BOOTSTRAP_SQL);
    return { db: drizzlePglite(pglite, { schema }) as AppDatabase, storageMode: 'pglite', execRaw, close };
  };

  try {
    let targetUri = 'memory://';
    if (useVirtual) {
      targetUri = opts.inMemory ? 'memory://' : normalizePgliteVirtualUri(opts.dataDir ?? process.env.FIELDNOTES_PGDATA_DIR);
    } else {
      const defaultDir = path.join(resolveDefaultRuntimeDataDir(resolvePackageRoot(import.meta.url), process.env), 'pgdata');
      const rawDir = opts.dataDir?.trim() || process.env.FIELDNOTES_PGDATA_DIR?.trim() || defaultDir;
      pgdataLock = await acquirePgdataExclusiveLock(path.resolve(rawDir), opts._lockTestHooks);
      targetUri = pgdataLock.canonicalPgdataDir;
      cleanupStaleInitStagingDirs(targetUri);
    }
    if (useVirtual) {
      const tmpl = targetUri.toLowerCase().startsWith('memory://') && runBootstrap ? await getBootstrappedMemoryTemplate() : null;
      const assets = tmpl ?? (await getPgliteWasmAssets());
      const extra = tmpl ? { loadDataDir: tmpl.bootstrappedDataDir, relaxedDurability: true } : {};
      return await wrap(await openPglite(targetUri, assets, extra), runBootstrap && !tmpl);
    }

    let needsInit = false;
    let targetExistsEmpty = false;
    try {
      const st = fs.lstatSync(targetUri);
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Invalid PGlite directory "${targetUri}".`);
      if (fs.readdirSync(targetUri).length === 0) {
        needsInit = true;
        targetExistsEmpty = true;
      }
    } catch (e) {
      if (errCode(e) !== 'ENOENT') throw e;
      needsInit = true;
    }

    if (needsInit) {
      const stagingId = crypto.randomUUID();
      const stageDir = path.join(path.dirname(targetUri), `.${path.basename(targetUri)}.init.${process.pid}.${stagingId}`);
      fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      let stageDb: PGlite | null = null;
      const tmpl = runBootstrap ? await getBootstrappedMemoryTemplate() : null;
      const assets = tmpl ?? (await getPgliteWasmAssets());
      const writeMarker = () => writePgdataStagingInitMarker(stageDir, {
        canonicalPgdataDir: targetUri, pid: process.pid, procStartToken: getCurrentProcessStartToken(), stagingId,
      });
      try {
        if (tmpl) {
          writeMarker();
          stageDb = await openPglite(stageDir, tmpl, { loadDataDir: tmpl.bootstrappedDataDir });
        } else {
          stageDb = await openPglite(stageDir, assets);
          writeMarker();
        }
        if (runBootstrap && !tmpl) await stageDb.exec(BOOTSTRAP_SQL);
        await stageDb.query('SELECT 1 AS ok');
        const reg = await stageDb.query<{ rel: string | null }>("SELECT to_regclass('public.projects') AS rel");
        if (runBootstrap && !reg.rows[0]?.rel) {
          throw new Error('PGlite staging initialization failed to materialize public.projects.');
        }
        await stageDb.close();
        stageDb = null;
        if (!fs.existsSync(path.join(stageDir, 'PG_VERSION')) || !fs.existsSync(path.join(stageDir, 'global', 'pg_control'))) {
          throw new Error('PGlite staging directory missing PG_VERSION or global/pg_control after close().');
        }
        if (targetExistsEmpty) fs.rmdirSync(targetUri);
        fs.rmSync(path.join(stageDir, PGDATA_STAGING_INIT_MARKER), { force: true });
        fs.renameSync(stageDir, targetUri);
      } catch (e) {
        if (stageDb && !stageDb.closed) await stageDb.close().catch(() => undefined);
        fs.rmSync(stageDir, { recursive: true, force: true });
        throw e;
      }
      return await wrap(await openPglite(targetUri, assets ?? (await getPgliteWasmAssets())), false);
    }
    return await wrap(await openPglite(targetUri, await getPgliteWasmAssets()), runBootstrap);
  } catch (e) {
    await close().catch(() => undefined);
    releaseSync();
    throw e;
  }
}

export { schema };
