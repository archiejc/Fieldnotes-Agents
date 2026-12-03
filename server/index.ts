import 'dotenv/config';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp, formatSafePrimitive } from './app';

async function main(): Promise<void> {
  const host = process.env.HOST?.trim() || '0.0.0.0';
  const rawPort = process.env.PORT?.trim() || '3000';
  const parsedPort = Number(rawPort);

  if (!/^\d+$/.test(rawPort) || !Number.isInteger(parsedPort) || parsedPort > 65535) {
    process.stderr.write(
      `[fieldnotes-server] Invalid PORT="${String(rawPort)}". Expected integer 0..65535.\n`,
    );
    process.exit(1);
  }

  const httpServer = http.createServer();
  const appInstance = await createApp({ httpServer });
  httpServer.on('request', appInstance.app);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    try {
      const serverClosed = new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
      });
      await appInstance.closeFrontend().catch(() => {});
      await serverClosed;
    } catch {
      // Ignore httpServer close errors during shutdown
    }

    try {
      await appInstance.close();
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
