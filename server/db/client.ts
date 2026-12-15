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
    fs.mkdirSync(resolvedDir, { recursive: true });
    targetUri = resolvedDir;
  }

  const isVirtualMemoryTarget =
    useVirtualPglite && targetUri.toLowerCase().startsWith('memory://');
  const template =
    isVirtualMemoryTarget && runBootstrap
      ? await getBootstrappedMemoryTemplate()
      : null;
  const wasmAssets = template ? null : await getPgliteWasmAssets();

  const pglite = template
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
  let closed = false;

  const execRaw = async (sqlText: string): Promise<void> => {
    await pglite.exec(sqlText);
  };
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (!pglite.closed) {
      await pglite.close();
    }
  };

  try {
    if (runBootstrap && !template) {
      await execRaw(BOOTSTRAP_SQL);
    }
    const db: AppDatabase = drizzlePglite(pglite, { schema });
    return { db, storageMode: 'pglite', execRaw, close };
  } catch (err) {
    await close().catch(() => undefined);
    throw err;
  }
}

export { schema };
