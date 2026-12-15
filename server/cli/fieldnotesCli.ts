#!/usr/bin/env node
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../app';
import {
  discoverActiveInstance,
  isStrictLoopbackHost,
  removeInstanceRecordIfOwned,
  withStartupLock,
  writeInstanceRecord,
} from '../instanceRegistry';
import {
  resolveDefaultRuntimeDataDir,
  resolveServerListenOptions,
  validateEarlyDatabaseUrl,
} from '../listenOptions';
import { startFieldnotesMcpStdio } from '../mcp/fieldnotesMcpCli';
import { installStdoutLogGuard } from '../mcp/mcpStdioFraming';
import { resolvePackageAssetPath, resolvePackageRoot } from '../runtimePaths';

export type FieldnotesCliMode = 'serve' | 'mcp' | 'version' | 'help';

export function parseFieldnotesCliMode(argv: readonly string[]): FieldnotesCliMode {
  for (const arg of argv) {
    if (arg === 'mcp' || arg === '--mcp' || arg === '--stdio') {
      return 'mcp';
    }
    if (arg === '--version' || arg === '-v' || arg === 'version') {
      return 'version';
    }
    if (arg === '--help' || arg === '-h' || arg === 'help') {
      return 'help';
    }
  }
  return 'serve';
}

function readPackageVersion(): string {
  try {
    const pkgPath = resolvePackageAssetPath('package.json');
    const parsed = JSON.parse(fsSync.readFileSync(pkgPath, 'utf8')) as {
      version?: unknown;
    };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // fallback below
  }
  return '0.1.0';
}

function printHelp(version: string): void {
  process.stdout.write(
    [
      `FieldNotes v${version}`,
      '',
      'Usage:',
      '  fieldnotes [serve] [--port <port>] [--host <host>]   Start local production FieldNotes viewer',
      '  fieldnotes mcp                                       Run standalone MCP stdio server',
      '  fieldnotes --version                                 Show CLI version',
      '  fieldnotes --help                                    Show this help message',
      '',
    ].join('\n'),
  );
}

export async function runFieldnotesCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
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
    printHelp(version);
    return;
  }

  const listen = resolveServerListenOptions(process.env, argv);
  validateEarlyDatabaseUrl(process.env.DATABASE_URL);

  const packageRoot = resolvePackageRoot(import.meta.url, process.env);
  const baseDataDir = path.resolve(
    resolveDefaultRuntimeDataDir(packageRoot, process.env),
  );

  const alreadyRunning = await discoverActiveInstance(baseDataDir);
  if (alreadyRunning) {
    process.stdout.write(
      `[fieldnotes] Reusing active FieldNotes instance at ${alreadyRunning.origin} (data=${baseDataDir})\n`,
    );
    return;
  }

  await withStartupLock(baseDataDir, async () => {
    const raceWinner = await discoverActiveInstance(baseDataDir);
    if (raceWinner) {
      process.stdout.write(
        `[fieldnotes] Reusing active FieldNotes instance at ${raceWinner.origin} (data=${baseDataDir})\n`,
      );
      return;
    }

    const distIndexPath = resolvePackageAssetPath('dist', 'index.html');
    const mode =
      process.env.NODE_ENV?.trim() === 'development'
        ? 'development'
        : fsSync.existsSync(distIndexPath)
          ? 'production'
          : 'development';

    const httpServer = http.createServer();
    httpServer.requestTimeout = 0;
    httpServer.headersTimeout = 120_000;

    const appInstance = await createApp({
      httpServer,
      dataDir: baseDataDir,
      enableFrontend: true,
      mode,
      seedOnBoot: true,
      instanceId: crypto.randomUUID(),
    });
    httpServer.on('request', appInstance.app);

    const hasExplicitPort = Boolean(
      argv.some(
        (a) =>
          a === '--port' ||
          a === '-p' ||
          a.startsWith('--port=') ||
          a.startsWith('-p='),
      ) ||
        process.env.FIELDNOTES_PORT?.trim() ||
        process.env.PORT?.trim(),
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
        httpServer.off('error', onError);
        resolve();
      });
    }).catch(async (err) => {
      await appInstance.close().catch(() => undefined);
      throw err;
    });

    const addr = httpServer.address() as AddressInfo | null;
    const boundPort = addr?.port ?? listen.port;
    const origin = `http://${listen.host === '0.0.0.0' ? '127.0.0.1' : listen.host}:${boundPort}`;

    if (isStrictLoopbackHost(listen.host) || listen.host === '0.0.0.0') {
      writeInstanceRecord(baseDataDir, {
        app: 'fieldnotes',
        instanceId: appInstance.instanceId,
        pid: process.pid,
        host: '127.0.0.1',
        port: boundPort,
        origin,
        dataDirHash: appInstance.dataDirHash,
        role: 'cli',
        frontendEnabled: appInstance.frontendEnabled,
        startedAt: new Date().toISOString(),
      });
    }

    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      removeInstanceRecordIfOwned(
        appInstance.paths.baseDataDir,
        appInstance.instanceId,
      );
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

    process.stdout.write(
      `[fieldnotes] Ready on ${origin} (mode=${appInstance.mode}, db=${appInstance.dbCtx.storageMode})\n`,
    );

    await new Promise<void>(() => {
      // Keep CLI process alive until SIGINT / SIGTERM
    });
  });
}

function isExecutedDirectly(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    const realEntry = fsSync.realpathSync(path.resolve(argv1));
    const realSelf = fsSync.realpathSync(fileURLToPath(import.meta.url));
    if (realEntry === realSelf) return true;
    const base = path.basename(realEntry).toLowerCase();
    return base === 'fieldnotes.mjs' || base === 'fieldnotescli.ts';
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  runFieldnotesCli().catch((err) => {
    process.stderr.write(
      `[fieldnotes] Failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
