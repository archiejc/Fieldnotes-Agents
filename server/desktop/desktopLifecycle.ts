import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createApp, type AppInstance } from '../app';
import {
  computeDataDirHash,
  discoverActiveInstance,
  removeInstanceRecordIfOwned,
  withStartupLock,
  writeInstanceRecord,
  type DiscoveredFieldnotesInstance,
} from '../instanceRegistry';
import { resolveDefaultRuntimeDataDir } from '../listenOptions';
import { resolvePackageRoot } from '../runtimePaths';

export interface DesktopBackendControllerOptions {
  baseDataDir?: string;
  preferredPort?: number;
  pollIntervalMs?: number;
  discoveryTimeoutMs?: number;
  failoverThreshold?: number;
  onOriginChanged?: (newOrigin: string) => void;
  env?: Record<string, string | undefined>;
  createAppFn?: typeof createApp;
  discoverFn?: typeof discoverActiveInstance;
  fetchFn?: typeof fetch;
}

export interface DesktopBackendController {
  readonly baseDataDir: string;
  getMode(): 'embedded' | 'reused';
  getOrigin(): string;
  getInstanceId(): string;
  /** Runs one health check tick immediately (exposed for deterministic failover tests). */
  checkExternalHealthNow(): Promise<void>;
  stop(): Promise<void>;
}

async function listenLoopback(
  httpServer: http.Server,
  preferredPort: number,
): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    const onInitialError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && preferredPort !== 0) {
        httpServer.once('error', reject);
        httpServer.listen(0, '127.0.0.1', () => {
          httpServer.off('error', reject);
          resolve();
        });
        return;
      }
      reject(err);
    };
    httpServer.once('error', onInitialError);
    httpServer.listen(preferredPort, '127.0.0.1', () => {
      httpServer.off('error', onInitialError);
      resolve();
    });
  });

  const addr = httpServer.address() as AddressInfo | null;
  if (!addr || typeof addr.port !== 'number') {
    throw new Error('Failed to bind local loopback port for FieldNotes Desktop.');
  }
  return addr.port;
}

export async function createDesktopBackendController(
  options: DesktopBackendControllerOptions = {},
): Promise<DesktopBackendController> {
  const envSource = options.env ?? process.env;
  const packageRoot = resolvePackageRoot(import.meta.url, envSource);
  const baseDataDir = path.resolve(
    options.baseDataDir?.trim() ||
      resolveDefaultRuntimeDataDir(packageRoot, envSource),
  );
  const preferredPort = options.preferredPort ?? 3000;
  const pollIntervalMs = options.pollIntervalMs ?? 2_500;
  const discoveryTimeoutMs = options.discoveryTimeoutMs ?? 1_500;
  const failoverThreshold = Math.max(1, options.failoverThreshold ?? 2);
  const createAppImpl = options.createAppFn ?? createApp;
  const discoverImpl = options.discoverFn ?? discoverActiveInstance;
  const fetchImpl = options.fetchFn ?? fetch;
  const dataDirHash = computeDataDirHash(baseDataDir);

  let mode: 'embedded' | 'reused' = 'embedded';
  let currentOrigin = '';
  let currentInstanceId = '';
  let embeddedHandle: {
    httpServer: http.Server;
    appInstance: AppInstance;
    instanceId: string;
    port: number;
  } | null = null;
  let reusedTarget: DiscoveredFieldnotesInstance | null = null;
  let healthTimer: NodeJS.Timeout | null = null;
  let monitorInFlight = false;
  let consecutiveFailures = 0;
  let stopped = false;

  const stopEmbedded = async () => {
    const active = embeddedHandle;
    embeddedHandle = null;
    if (!active) return;
    removeInstanceRecordIfOwned(baseDataDir, active.instanceId);
    await new Promise<void>((resolve) => {
      active.httpServer.close(() => resolve());
      active.httpServer.closeIdleConnections?.();
      active.httpServer.closeAllConnections?.();
    }).catch(() => undefined);
    await active.appInstance.closeFrontend().catch(() => undefined);
    await active.appInstance.close().catch(() => undefined);
  };

  const bootEmbeddedLocked = async () => {
    const instanceId = crypto.randomUUID();
    const httpServer = http.createServer();
    const appInstance = await createAppImpl({
      httpServer,
      env: envSource,
      dataDir: baseDataDir,
      enableFrontend: true,
      mode: envSource.NODE_ENV === 'development' ? 'development' : 'production',
      seedOnBoot: true,
      instanceId,
    });
    httpServer.on('request', appInstance.app);

    let port: number;
    try {
      port = await listenLoopback(httpServer, preferredPort);
    } catch (err) {
      await appInstance.close().catch(() => undefined);
      throw err;
    }

    const origin = `http://127.0.0.1:${port}`;
    writeInstanceRecord(baseDataDir, {
      app: 'fieldnotes',
      instanceId,
      pid: process.pid,
      host: '127.0.0.1',
      port,
      origin,
      dataDirHash,
      role: 'desktop',
      frontendEnabled: true,
      startedAt: new Date().toISOString(),
    });

    embeddedHandle = { httpServer, appInstance, instanceId, port };
    reusedTarget = null;
    mode = 'embedded';
    currentOrigin = origin;
    currentInstanceId = instanceId;
  };

  const probeReusedTarget = async (
    target: DiscoveredFieldnotesInstance,
  ): Promise<boolean> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), discoveryTimeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(target.healthUrl, {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
      });
      if (!res.ok) return false;
      const body = (await res.json()) as {
        ok?: unknown;
        app?: unknown;
        instanceId?: unknown;
        dataDirHash?: unknown;
      } | null;
      return Boolean(
        body &&
          body.ok === true &&
          body.app === 'fieldnotes' &&
          body.instanceId === target.record.instanceId &&
          body.dataDirHash === dataDirHash,
      );
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  const stopHealthMonitor = () => {
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
  };

  const handleExternalDisconnect = async () => {
    if (stopped || mode !== 'reused') return;
    let nextOrigin: string | null = null;

    await withStartupLock(baseDataDir, async () => {
      if (stopped) return;
      const rediscovered = await discoverImpl(baseDataDir, {
        timeoutMs: discoveryTimeoutMs,
        fetchFn: fetchImpl,
      });
      if (rediscovered && rediscovered.record.frontendEnabled) {
        reusedTarget = rediscovered;
        mode = 'reused';
        currentInstanceId = rediscovered.record.instanceId;
        consecutiveFailures = 0;
        if (rediscovered.origin !== currentOrigin) {
          currentOrigin = rediscovered.origin;
          nextOrigin = currentOrigin;
        }
        return;
      }

      stopHealthMonitor();
      await bootEmbeddedLocked();
      nextOrigin = currentOrigin;
    });

    if (nextOrigin && !stopped) {
      options.onOriginChanged?.(nextOrigin);
    }
  };

  const checkExternalHealthNow = async (): Promise<void> => {
    if (stopped || mode !== 'reused' || !reusedTarget || monitorInFlight) {
      return;
    }
    monitorInFlight = true;
    try {
      const healthy = await probeReusedTarget(reusedTarget);
      if (healthy) {
        consecutiveFailures = 0;
        return;
      }
      consecutiveFailures += 1;
      if (consecutiveFailures >= failoverThreshold) {
        await handleExternalDisconnect();
      }
    } finally {
      monitorInFlight = false;
    }
  };

  const startHealthMonitor = () => {
    stopHealthMonitor();
    if (pollIntervalMs <= 0) return;
    healthTimer = setInterval(() => {
      void checkExternalHealthNow();
    }, pollIntervalMs);
    healthTimer.unref?.();
  };

  await withStartupLock(baseDataDir, async () => {
    const discovered = await discoverImpl(baseDataDir, {
      timeoutMs: discoveryTimeoutMs,
      fetchFn: fetchImpl,
    });
    if (discovered) {
      if (!discovered.record.frontendEnabled) {
        throw new Error(
          `Another FieldNotes server (PID ${discovered.record.pid}) is using ${baseDataDir} with frontend disabled.`,
        );
      }
      reusedTarget = discovered;
      mode = 'reused';
      currentOrigin = discovered.origin;
      currentInstanceId = discovered.record.instanceId;
      startHealthMonitor();
      return;
    }

    await bootEmbeddedLocked();
  });

  return {
    baseDataDir,
    getMode: () => mode,
    getOrigin: () => currentOrigin,
    getInstanceId: () => currentInstanceId,
    checkExternalHealthNow,
    async stop() {
      if (stopped) return;
      stopped = true;
      stopHealthMonitor();
      reusedTarget = null;
      await stopEmbedded();
    },
  };
}
