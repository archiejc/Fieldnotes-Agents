import crypto from 'node:crypto';
import fsSync from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { AppInstance } from '../app';
import { inspectPgdataLock, isPgliteVirtualUri } from '../db/client';
import {
  discoverActiveInstance,
  isStrictLoopbackHost,
  removeInstanceRecordIfOwned,
  withStartupLock,
  writeInstanceRecord,
} from '../instanceRegistry';
import { resolveDefaultRuntimeDataDir, resolveServerListenOptions, validateEarlyDatabaseUrl } from '../listenOptions';
import { startFieldnotesMcpStdio } from '../mcp/fieldnotesMcpRuntime';
import { installStdoutLogGuard } from '../mcp/mcpStdioFraming';
import { resolveEffectivePgDataDir } from '../orchestrator/orchShared';
import { resolvePackageAssetPath, resolvePackageRoot } from '../runtimePaths';

export type FieldnotesCliMode = 'serve' | 'mcp' | 'version' | 'help';

export function parseFieldnotesCliMode(argv: readonly string[]): FieldnotesCliMode {
  for (const arg of argv) {
    if (arg === 'mcp' || arg === '--mcp' || arg === '--stdio') return 'mcp';
    if (arg === '--version' || arg === '-v' || arg === 'version') return 'version';
    if (arg === '--help' || arg === '-h' || arg === 'help') return 'help';
  }
  return 'serve';
}

function readPackageVersion(): string {
  try {
    const parsed = JSON.parse(fsSync.readFileSync(resolvePackageAssetPath('package.json'), 'utf8')) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
  } catch { /* fallback */ }
  return '0.1.3';
}

export async function runFieldnotesCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const cliMode = parseFieldnotesCliMode(argv);
  if (cliMode === 'mcp') {
    installStdoutLogGuard(process.stderr);
    await startFieldnotesMcpStdio();
    return;
  }
  const version = readPackageVersion();
  if (cliMode === 'version') {
    process.stdout.write(`${version}\n`);
    return;
  }
  if (cliMode === 'help') {
    process.stdout.write([
      `FieldNotes v${version}`, '', 'Usage:',
      '  fieldnotes [serve] [--port <port>] [--host <host>]   Start local production FieldNotes viewer',
      '  fieldnotes mcp                                       Run standalone MCP stdio server',
      '  fieldnotes --version                                 Show CLI version',
      '  fieldnotes --help                                    Show this help message', '',
    ].join('\n'));
    return;
  }

  const listen = resolveServerListenOptions(process.env, argv);
  validateEarlyDatabaseUrl(process.env.DATABASE_URL);
  const packageRoot = resolvePackageRoot(import.meta.url, process.env);
  const baseDataDir = path.resolve(resolveDefaultRuntimeDataDir(packageRoot, process.env));
  const hasExplicit = Boolean(process.env.FIELDNOTES_DATA_DIR?.trim() || process.env.DATA_DIR?.trim());
  const pgDataDir = resolveEffectivePgDataDir(baseDataDir, process.env, isPgliteVirtualUri, hasExplicit, path);
  const usesLocalPglite = !isPgliteVirtualUri(pgDataDir) && !(process.env.DATABASE_URL ?? '').trim();

  const existing = await discoverActiveInstance(baseDataDir);
  if (existing) {
    process.stdout.write(`[fieldnotes] Reusing active FieldNotes instance at ${existing.origin} (data=${baseDataDir})\n`);
    return;
  }

  type BootResult = { reusedOrigin: string } | { reusedOrigin: null; httpServer: http.Server; appInstance: AppInstance; origin: string };
  const boot = await withStartupLock<BootResult>(baseDataDir, async () => {
    const raceWinner = await discoverActiveInstance(baseDataDir);
    if (raceWinner) return { reusedOrigin: raceWinner.origin };
    if (usesLocalPglite) {
      const pgLock = inspectPgdataLock(pgDataDir);
      if (pgLock.locked) throw new Error(`FieldNotes PGlite database "${pgDataDir}" is locked by process PID ${pgLock.holderPid ?? 'unknown'}. Refusing to double-open PGlite.`);
    }
    const mode = process.env.NODE_ENV?.trim() === 'development' ? 'development' : fsSync.existsSync(resolvePackageAssetPath('dist', 'index.html')) ? 'production' : 'development';
    const httpServer = http.createServer();
    httpServer.requestTimeout = 0;
    httpServer.headersTimeout = 120_000;
    const { createApp } = await import('../app');
    const appInstance = await createApp({ httpServer, dataDir: baseDataDir, enableFrontend: true, mode, seedOnBoot: true, instanceId: crypto.randomUUID() });
    httpServer.on('request', appInstance.app);

    const hasExplicitPort = Boolean(
      argv.some((a) => a === '--port' || a === '-p' || a.startsWith('--port=') || a.startsWith('-p=')) ||
        process.env.FIELDNOTES_PORT?.trim() || process.env.PORT?.trim(),
    );
    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (!hasExplicitPort && err.code === 'EADDRINUSE') {
          httpServer.once('error', reject);
          httpServer.listen(0, listen.host, () => {
            httpServer.off('error', reject);
            resolve();
          });
          return;
        }
        reject(err);
      };
      httpServer.once('error', onError);
      httpServer.listen(listen.port, listen.host, () => {
        httpServer.off('error', reject);
        resolve();
      });
    }).catch(async (err) => {
      await appInstance.close().catch(() => undefined);
      throw err;
    });

    const boundPort = (httpServer.address() as AddressInfo | null)?.port ?? listen.port;
    const origin = `http://${listen.host === '0.0.0.0' ? '127.0.0.1' : listen.host}:${boundPort}`;
    if (isStrictLoopbackHost(listen.host) || listen.host === '0.0.0.0') {
      writeInstanceRecord(baseDataDir, {
        app: 'fieldnotes', instanceId: appInstance.instanceId, pid: process.pid, host: '127.0.0.1', port: boundPort, origin,
        dataDirHash: appInstance.dataDirHash, role: 'cli', frontendEnabled: appInstance.frontendEnabled, startedAt: new Date().toISOString(),
      });
    }
    return { reusedOrigin: null, httpServer, appInstance, origin };
  });

  if (boot.reusedOrigin !== null) {
    process.stdout.write(`[fieldnotes] Reusing active FieldNotes instance at ${boot.reusedOrigin} (data=${baseDataDir})\n`);
    return;
  }

  const { httpServer, appInstance, origin } = boot;
  httpServer.ref?.();
  let keepAliveTimer: NodeJS.Timeout | null = setInterval(() => {}, 60_000);
  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
    removeInstanceRecordIfOwned(appInstance.paths.baseDataDir, appInstance.instanceId);
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeIdleConnections?.();
      httpServer.closeAllConnections?.();
    }).catch(() => undefined);
    await appInstance.closeFrontend().catch(() => undefined);
    await appInstance.close().catch(() => undefined);
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
  process.stdout.write(`[fieldnotes] Ready on ${origin} (mode=${appInstance.mode}, db=${appInstance.dbCtx.storageMode})\n`);
  await new Promise<void>(() => {});
}
