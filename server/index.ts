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
import { resolveDefaultRuntimeDataDir, resolveServerListenOptions, validateEarlyDatabaseUrl } from './listenOptions';
import { resolveEffectivePgDataDir } from './orchestrator/orchShared';
import { resolvePackageRoot } from './runtimePaths';

async function main(): Promise<void> {
  let host: string;
  let parsedPort: number;
  try {
    const listen = resolveServerListenOptions(process.env, process.argv.slice(2));
    validateEarlyDatabaseUrl(process.env.DATABASE_URL);
    host = listen.host;
    parsedPort = listen.port;
  } catch (err) {
    process.stderr.write(`[fieldnotes-server] Startup failed: ${err instanceof Error ? err.message : formatSafePrimitive(err)}\n`);
    process.exit(1);
  }

  const packageRoot = resolvePackageRoot(import.meta.url, process.env);
  const explicit = process.env.FIELDNOTES_DATA_DIR?.trim() || process.env.DATA_DIR?.trim() || '';
  const baseDataDir = path.resolve(explicit || resolveDefaultRuntimeDataDir(packageRoot, process.env));
  const pgDataDir = resolveEffectivePgDataDir(baseDataDir, process.env, isPgliteVirtualUri, explicit.length > 0, path);
  const usesLocalPglite = !isPgliteVirtualUri(pgDataDir) && !(process.env.DATABASE_URL ?? '').trim();

  let readyApp: AppInstance | null = null;
  let activeServer: http.Server | null = null;
  let keepAliveTimer: NodeJS.Timeout | null = null;
  let shuttingDown = false;
  let pendingSignal: string | null = null;

  const shutdown = async (signal: string): Promise<void> => {
    if (!readyApp || !activeServer) {
      pendingSignal = signal;
      return;
    }
    if (shuttingDown) return;
    shuttingDown = true;
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    removeInstanceRecordIfOwned(readyApp.paths.baseDataDir, readyApp.instanceId);
    try {
      const closed = new Promise<void>((resolve) => {
        activeServer!.close(() => resolve());
        activeServer!.closeIdleConnections?.();
        activeServer!.closeAllConnections?.();
      });
      await readyApp.closeFrontend().catch(() => {});
      await closed;
    } catch { /* ignore */ }
    try { await readyApp.close(); } catch (err) {
      process.stderr.write(`[fieldnotes-server] Error closing database on ${signal}: ${err instanceof Error ? err.message : formatSafePrimitive(err)}\n`);
      process.exit(1);
    }
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  const bootServer = async () => {
    if (usesLocalPglite) {
      const existing = await discoverActiveInstance(baseDataDir);
      if (existing) throw new Error(`FieldNotes data directory "${baseDataDir}" is already active at ${existing.origin} (PID ${existing.record.pid}, role=${existing.record.role}). Refusing to open a second PGlite instance.`);
      const pgLock = inspectPgdataLock(pgDataDir);
      if (pgLock.locked) throw new Error(`FieldNotes PGlite database "${pgDataDir}" is locked by process PID ${pgLock.holderPid ?? 'unknown'}. Refusing to open a second PGlite instance.`);
    }
    const httpServer = http.createServer();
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
    const boundPort = (httpServer.address() as AddressInfo | null)?.port ?? parsedPort;
    if (isStrictLoopbackHost(host) || host === '0.0.0.0') {
      writeInstanceRecord(appInstance.paths.baseDataDir, {
        app: 'fieldnotes', instanceId: appInstance.instanceId, pid: process.pid, host: '127.0.0.1', port: boundPort,
        origin: `http://127.0.0.1:${boundPort}`, dataDirHash: appInstance.dataDirHash, role: 'server',
        frontendEnabled: appInstance.frontendEnabled, startedAt: new Date().toISOString(),
      });
    }
    return { httpServer, appInstance, boundPort };
  };

  const booted = usesLocalPglite ? await withStartupLock(baseDataDir, bootServer) : await bootServer();
  readyApp = booted.appInstance;
  activeServer = booted.httpServer;
  if (pendingSignal) {
    await shutdown(pendingSignal);
    return;
  }
  activeServer.ref?.();
  keepAliveTimer = setInterval(() => {}, 60_000);
  process.stdout.write(`[fieldnotes-server] Ready on http://${host}:${booted.boundPort} (mode=${readyApp.mode}, db=${readyApp.dbCtx.storageMode}, blobs=${readyApp.blobStorage.mode})\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`[fieldnotes-server] Startup failed: ${err instanceof Error ? `${err.name}: ${err.message}` : formatSafePrimitive(err)}\n`);
  process.exit(1);
});
