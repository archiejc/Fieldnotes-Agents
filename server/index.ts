import 'dotenv/config';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createApp, formatSafePrimitive, type AppInstance } from './app';
import { inspectPgdataLock, isPgliteVirtualUri } from './db/client';
import {
  discoverActiveInstance,
  isStrictLoopbackHost,
  removeInstanceRecordIfOwned,
  withStartupLock,
  writeInstanceRecord,
} from './instanceRegistry';
import {
  resolveDefaultRuntimeDataDir,
  resolveServerListenOptions,
  validateEarlyDatabaseUrl,
} from './listenOptions';
import { resolvePackageRoot } from './runtimePaths';

function resolveServerPaths(env: Record<string, string | undefined>): {
  baseDataDir: string;
  pgDataDir: string;
  usesLocalDiskPglite: boolean;
} {
  const packageRoot = resolvePackageRoot(import.meta.url, env);
  const explicitDataDirRaw =
    env.FIELDNOTES_DATA_DIR?.trim() || env.DATA_DIR?.trim() || '';
  const hasExplicitDataDir = explicitDataDirRaw.length > 0;
  const baseDataDir = path.resolve(
    hasExplicitDataDir
      ? explicitDataDirRaw
      : resolveDefaultRuntimeDataDir(packageRoot, env),
  );

  const rawPgDataDir = env.FIELDNOTES_PGDATA_DIR?.trim() || '';
  let pgDataDir: string;
  if (rawPgDataDir && isPgliteVirtualUri(rawPgDataDir)) {
    pgDataDir = rawPgDataDir;
  } else if (rawPgDataDir) {
    if (path.isAbsolute(rawPgDataDir)) {
      pgDataDir = rawPgDataDir;
    } else if (hasExplicitDataDir) {
      pgDataDir = path.resolve(baseDataDir, rawPgDataDir);
    } else {
      pgDataDir = path.resolve(rawPgDataDir);
    }
  } else {
    pgDataDir = path.join(baseDataDir, 'pgdata');
  }

  const trimmedDbUrl = (env.DATABASE_URL ?? '').trim();
  const usesLocalDiskPglite =
    !isPgliteVirtualUri(pgDataDir) && trimmedDbUrl.length === 0;

  return { baseDataDir, pgDataDir, usesLocalDiskPglite };
}

async function main(): Promise<void> {
  let host: string;
  let parsedPort: number;
  try {
    const listen = resolveServerListenOptions(process.env, process.argv.slice(2));
    validateEarlyDatabaseUrl(process.env.DATABASE_URL);
    host = listen.host;
    parsedPort = listen.port;
  } catch (err) {
    process.stderr.write(
      `[fieldnotes-server] Startup failed: ${err instanceof Error ? err.message : formatSafePrimitive(err)}\n`,
    );
    process.exit(1);
  }

  const { baseDataDir, pgDataDir, usesLocalDiskPglite } = resolveServerPaths(
    process.env,
  );

  let readyApp: AppInstance | null = null;
  let activeHttpServer: http.Server | null = null;
  let keepAliveTimer: NodeJS.Timeout | null = null;
  let shuttingDown = false;
  let pendingShutdownSignal: string | null = null;

  const shutdown = async (signal: string): Promise<void> => {
    if (!readyApp || !activeHttpServer) {
      pendingShutdownSignal = signal;
      return;
    }
    if (shuttingDown) return;
    shuttingDown = true;

    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }

    const instance = readyApp;
    const server = activeHttpServer;
    removeInstanceRecordIfOwned(instance.paths.baseDataDir, instance.instanceId);

    try {
      const serverClosed = new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
      await instance.closeFrontend().catch(() => {});
      await serverClosed;
    } catch {
      // Ignore httpServer close errors during shutdown
    }

    try {
      await instance.close();
    } catch (err) {
      process.stderr.write(
        `[fieldnotes-server] Error closing database on ${signal}: ${
          err instanceof Error ? err.message : formatSafePrimitive(err)
        }\n`,
      );
      process.exit(1);
    }

    process.exit(0);
  };

  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });

  const bootServer = async (): Promise<{
    httpServer: http.Server;
    appInstance: AppInstance;
    boundPort: number;
  }> => {
    if (usesLocalDiskPglite) {
      const existing = await discoverActiveInstance(baseDataDir);
      if (existing) {
        throw new Error(
          `FieldNotes data directory "${baseDataDir}" is already active at ${existing.origin} (PID ${existing.record.pid}, role=${existing.record.role}). Refusing to open a second PGlite instance.`,
        );
      }
      const pgLock = inspectPgdataLock(pgDataDir);
      if (pgLock.locked) {
        throw new Error(
          `FieldNotes PGlite database "${pgDataDir}" is locked by process PID ${pgLock.holderPid ?? 'unknown'}. Refusing to open a second PGlite instance.`,
        );
      }
    }

    const httpServer = http.createServer();
    // Disable Node's default 300s requestTimeout so long Stage 01 PDF ingest
    // and Stage 03 KG builds are never severed mid-flight; keep headersTimeout bounded.
    httpServer.requestTimeout = 0;
    httpServer.headersTimeout = 120_000;

    const appInstance = await createApp({ httpServer });
    httpServer.on('request', appInstance.app);

    try {
      await new Promise<void>((resolve, reject) => {
        httpServer.once('error', reject);
        httpServer.listen(parsedPort, host, () => {
          httpServer.off('error', reject);
          resolve();
        });
      });
    } catch (err) {
      await appInstance.close().catch(() => {});
      throw err;
    }

    const addr = httpServer.address() as AddressInfo | null;
    const boundPort = addr ? addr.port : parsedPort;

    if (isStrictLoopbackHost(host) || host === '0.0.0.0') {
      writeInstanceRecord(appInstance.paths.baseDataDir, {
        app: 'fieldnotes',
        instanceId: appInstance.instanceId,
        pid: process.pid,
        host: '127.0.0.1',
        port: boundPort,
        origin: `http://127.0.0.1:${boundPort}`,
        dataDirHash: appInstance.dataDirHash,
        role: 'server',
        frontendEnabled: appInstance.frontendEnabled,
        startedAt: new Date().toISOString(),
      });
    }

    return { httpServer, appInstance, boundPort };
  };

  const booted = usesLocalDiskPglite
    ? await withStartupLock(baseDataDir, bootServer)
    : await bootServer();

  readyApp = booted.appInstance;
  activeHttpServer = booted.httpServer;

  if (pendingShutdownSignal) {
    await shutdown(pendingShutdownSignal);
    return;
  }

  activeHttpServer.ref?.();
  keepAliveTimer = setInterval(() => {
    // Keep server resident until SIGINT/SIGTERM
  }, 60_000);

  process.stdout.write(
    `[fieldnotes-server] Ready on http://${host}:${booted.boundPort} (mode=${readyApp.mode}, db=${readyApp.dbCtx.storageMode}, blobs=${readyApp.blobStorage.mode})\n`,
  );
}

main().catch((err: unknown) => {
  const message =
    err instanceof Error
      ? `${err.name}: ${err.message}`
      : formatSafePrimitive(err);
  process.stderr.write(`[fieldnotes-server] Startup failed: ${message}\n`);
  process.exit(1);
});

