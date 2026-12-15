import 'dotenv/config';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, formatSafePrimitive, type AppInstance } from './app';
import {
  isStrictLoopbackHost,
  removeInstanceRecordIfOwned,
  writeInstanceRecord,
} from './instanceRegistry';
import {
  resolveServerListenOptions,
  validateEarlyDatabaseUrl,
} from './listenOptions';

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

  let readyApp: AppInstance | null = null;
  let startupError: unknown = null;

  const httpServer = http.createServer((req, res) => {
    if (readyApp) {
      readyApp.app(req, res);
      return;
    }
    void appReadyPromise.then(
      (instance) => {
        instance.app(req, res);
      },
      () => {
        if (!res.headersSent) {
          res.statusCode = 503;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(
            JSON.stringify({
              code: 'SERVER_STARTING_FAILED',
              message: 'Server failed during startup.',
            }),
          );
        }
      },
    );
  });

  // Disable Node's default 300s requestTimeout so long Stage 01 PDF ingest
  // and Stage 03 KG builds are never severed mid-flight; keep headersTimeout bounded.
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 120_000;

  // Bind the listening socket immediately (<100ms) so container readiness probes
  // connect right away while PGlite WASM and Vite warm up asynchronously.
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(parsedPort, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address() as AddressInfo | null;
  const boundPort = addr ? addr.port : parsedPort;

  const appReadyPromise = createApp({ httpServer }).then(
    (instance) => {
      readyApp = instance;
      if (isStrictLoopbackHost(host) || host === '0.0.0.0') {
        try {
          writeInstanceRecord(instance.paths.baseDataDir, {
            app: 'fieldnotes',
            instanceId: instance.instanceId,
            pid: process.pid,
            host: '127.0.0.1',
            port: boundPort,
            origin: `http://127.0.0.1:${boundPort}`,
            dataDirHash: instance.dataDirHash,
            role: 'server',
            frontendEnabled: instance.frontendEnabled,
            startedAt: new Date().toISOString(),
          });
        } catch {
          // Ignore best-effort instance registry write error
        }
      }
      return instance;
    },
    (err: unknown) => {
      startupError = err;
      throw err;
    },
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    const instance =
      readyApp ?? (await appReadyPromise.catch(() => null));

    if (instance) {
      removeInstanceRecordIfOwned(instance.paths.baseDataDir, instance.instanceId);
    }

    try {
      const serverClosed = new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
      });
      await instance?.closeFrontend().catch(() => {});
      await serverClosed;
    } catch {
      // Ignore httpServer close errors during shutdown
    }

    if (instance) {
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
    }

    process.exit(startupError ? 1 : 0);
  };

  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });

  let appInstance: AppInstance;
  try {
    appInstance = await appReadyPromise;
  } catch (err) {
    await new Promise<void>((resolve) => {
      httpServer.close(() => resolve());
      httpServer.closeIdleConnections?.();
    }).catch(() => {});
    throw err;
  }

  process.stdout.write(
    `[fieldnotes-server] Ready on http://${host}:${boundPort} (mode=${appInstance.mode}, db=${appInstance.dbCtx.storageMode}, blobs=${appInstance.blobStorage.mode})\n`,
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

