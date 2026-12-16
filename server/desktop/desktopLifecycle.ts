import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { createApp, type AppInstance } from '../app';
import { inspectPgdataLock, isPgliteVirtualUri } from '../db/client';
import {
  computeDataDirHash,
  discoverActiveInstance,
  removeInstanceRecordIfOwned,
  withStartupLock,
  writeInstanceRecord,
  type DiscoveredFieldnotesInstance,
} from '../instanceRegistry';
import { resolveDefaultRuntimeDataDir } from '../listenOptions';
import {
  derivePackagedElectronExecPath,
  ensurePackagedMcpLaunchers,
} from '../mcp/hostConfigs';
import { resolvePackageRoot } from '../runtimePaths';
import type { GoogleDriveSecretProtector } from '../googleDrive/desktopOAuth';

export class DesktopDataDirHeadlessBusyError extends Error {
  readonly code = 'EDATADIR_HEADLESS_BUSY';
  readonly baseDataDir: string;
  readonly holderPid: number | null;
  readonly holderOrigin: string | null;

  constructor(
    message: string,
    opts: {
      baseDataDir: string;
      holderPid: number | null;
      holderOrigin: string | null;
    },
  ) {
    super(message);
    this.name = 'DesktopDataDirHeadlessBusyError';
    this.baseDataDir = opts.baseDataDir;
    this.holderPid = opts.holderPid;
    this.holderOrigin = opts.holderOrigin;
  }
}

export interface DesktopBackendControllerOptions {
  baseDataDir?: string;
  preferredPort?: number;
  pollIntervalMs?: number;
  discoveryTimeoutMs?: number;
  failoverThreshold?: number;
  headlessTakeoverWaitMs?: number;
  headlessTakeoverPollMs?: number;
  onOriginChanged?: (newOrigin: string) => void;
  onBackendBusy?: (error: DesktopDataDirHeadlessBusyError) => void;
  onOAuthFocusMainWindow?: () => void;
  googleDriveSecretProtector?: GoogleDriveSecretProtector;
  env?: Record<string, string | undefined>;
  createAppFn?: typeof createApp;
  discoverFn?: typeof discoverActiveInstance;
  inspectPgdataLockFn?: typeof inspectPgdataLock;
  fetchFn?: typeof fetch;
}

export interface DesktopBackendController {
  readonly baseDataDir: string;
  getMode(): 'embedded' | 'reused';
  getOrigin(): string;
  getInstanceId(): string;
  isWaitingForHeadlessRelease(): boolean;
  /** Runs one health check tick immediately (exposed for deterministic failover tests). */
  checkExternalHealthNow(): Promise<void>;
  stop(): Promise<void>;
}

function resolveEffectivePgDataDir(
  baseDataDir: string,
  envSource: Record<string, string | undefined>,
): string {
  const raw = envSource.FIELDNOTES_PGDATA_DIR?.trim() || '';
  if (!raw) return path.join(baseDataDir, 'pgdata');
  if (isPgliteVirtualUri(raw)) return raw;
  if (path.isAbsolute(raw)) return raw;
  return path.resolve(baseDataDir, raw);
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
      httpServer.off('error', reject);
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
  const pgDataDir = resolveEffectivePgDataDir(baseDataDir, envSource);
  const preferredPort = options.preferredPort ?? 3000;
  const pollIntervalMs = options.pollIntervalMs ?? 2_500;
  const discoveryTimeoutMs = options.discoveryTimeoutMs ?? 1_500;
  const failoverThreshold = Math.max(1, options.failoverThreshold ?? 2);
  const headlessTakeoverWaitMs = Math.max(
    0,
    options.headlessTakeoverWaitMs ?? 2_000,
  );
  const headlessTakeoverPollMs = Math.max(
    10,
    options.headlessTakeoverPollMs ?? 100,
  );
  const createAppImpl = options.createAppFn ?? createApp;
  const discoverImpl = options.discoverFn ?? discoverActiveInstance;
  const inspectLockImpl = options.inspectPgdataLockFn ?? inspectPgdataLock;
  const fetchImpl = options.fetchFn ?? fetch;
  const dataDirHash = computeDataDirHash(baseDataDir);

  if (
    envSource.FIELDNOTES_DESKTOP_PACKAGED?.trim() === '1' ||
    /\.asar(?:\.unpacked)?(?:[/\\]|$)/i.test(packageRoot)
  ) {
    const electronExec =
      envSource.FIELDNOTES_ELECTRON_EXEC_PATH?.trim() ||
      derivePackagedElectronExecPath(packageRoot, process.platform, true) ||
      process.execPath;
    const unpackedRoot = packageRoot.replace(
      /([^/\\]+\.asar)([/\\]|$)/i,
      '$1.unpacked$2',
    );
    try {
      ensurePackagedMcpLaunchers({
        baseDataDir,
        electronExecPath: electronExec,
        mcpCliPath: path.join(unpackedRoot, 'dist-cli', 'fieldnotes-mcp.mjs'),
        appRoot: packageRoot,
        ppStructureUrl: envSource.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
      });
    } catch {
      // Non-fatal in synthetic environments without writable launcher dirs
    }
  }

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
  let waitingForHeadlessRelease = false;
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
      onOAuthFocusMainWindow: options.onOAuthFocusMainWindow,
      googleDriveSecretProtector: options.googleDriveSecretProtector,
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
    waitingForHeadlessRelease = false;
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

  const startHealthMonitor = () => {
    stopHealthMonitor();
    if (pollIntervalMs <= 0) return;
    healthTimer = setInterval(() => {
      void checkExternalHealthNow();
    }, pollIntervalMs);
    healthTimer.unref?.();
  };

  const resolveOrBootWithHeadlessGuard = async (
    phase: 'cold_start' | 'reconnect',
  ): Promise<{
    outcome: 'reused' | 'embedded' | 'busy_waiting' | 'stopped';
    originChanged: string | null;
    busyError?: DesktopDataDirHeadlessBusyError;
  }> => {
    const deadline = Date.now() + headlessTakeoverWaitMs;

    while (true) {
      if (stopped) {
        return { outcome: 'stopped', originChanged: null };
      }

      const discovered = await discoverImpl(baseDataDir, {
        timeoutMs: discoveryTimeoutMs,
        fetchFn: fetchImpl,
      });
      if (discovered && discovered.record.frontendEnabled !== false) {
        const prevOrigin = currentOrigin;
        reusedTarget = discovered;
        waitingForHeadlessRelease = false;
        mode = 'reused';
        currentOrigin = discovered.origin;
        currentInstanceId = discovered.record.instanceId;
        consecutiveFailures = 0;
        startHealthMonitor();
        return {
          outcome: 'reused',
          originChanged:
            phase === 'reconnect' && discovered.origin !== prevOrigin
              ? discovered.origin
              : null,
        };
      }

      const pgLock = isPgliteVirtualUri(pgDataDir)
        ? { locked: false, holderPid: null, lockId: null }
        : inspectLockImpl(pgDataDir);
      const headlessActive =
        Boolean(discovered && discovered.record.frontendEnabled === false) ||
        pgLock.locked;

      if (!headlessActive) {
        stopHealthMonitor();
        await bootEmbeddedLocked();
        return {
          outcome: 'embedded',
          originChanged: phase === 'reconnect' ? currentOrigin : null,
        };
      }

      if (Date.now() >= deadline) {
        const holderPid = discovered?.record.pid ?? pgLock.holderPid ?? null;
        const holderOrigin = discovered?.origin ?? null;
        const busyError = new DesktopDataDirHeadlessBusyError(
          `Another FieldNotes headless process (PID ${holderPid ?? 'unknown'}) is currently holding "${baseDataDir}". Refusing to double-open PGlite.`,
          {
            baseDataDir,
            holderPid,
            holderOrigin,
          },
        );
        if (phase === 'cold_start') {
          throw busyError;
        }
        reusedTarget = null;
        waitingForHeadlessRelease = true;
        mode = 'reused';
        startHealthMonitor();
        return {
          outcome: 'busy_waiting',
          originChanged: null,
          busyError,
        };
      }

      const remaining = deadline - Date.now();
      await new Promise((r) =>
        setTimeout(r, Math.min(headlessTakeoverPollMs, Math.max(1, remaining))),
      );
    }
  };

  const handleExternalDisconnect = async () => {
    if (stopped || mode !== 'reused') return;
    let originChanged: string | null = null;
    let busyError: DesktopDataDirHeadlessBusyError | undefined;

    await withStartupLock(baseDataDir, async () => {
      const res = await resolveOrBootWithHeadlessGuard('reconnect');
      originChanged = res.originChanged;
      busyError = res.busyError;
    });

    if (busyError && !stopped) {
      options.onBackendBusy?.(busyError);
    }
    if (originChanged && !stopped) {
      options.onOriginChanged?.(originChanged);
    }
  };

  const checkExternalHealthNow = async (): Promise<void> => {
    if (
      stopped ||
      mode !== 'reused' ||
      (!reusedTarget && !waitingForHeadlessRelease) ||
      monitorInFlight
    ) {
      return;
    }
    monitorInFlight = true;
    try {
      if (waitingForHeadlessRelease) {
        await handleExternalDisconnect();
        return;
      }
      if (!reusedTarget) return;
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

  await withStartupLock(baseDataDir, async () => {
    await resolveOrBootWithHeadlessGuard('cold_start');
  });

  return {
    baseDataDir,
    getMode: () => mode,
    getOrigin: () => currentOrigin,
    getInstanceId: () => currentInstanceId,
    isWaitingForHeadlessRelease: () => waitingForHeadlessRelease,
    checkExternalHealthNow,
    async stop() {
      if (stopped) return;
      stopped = true;
      waitingForHeadlessRelease = false;
      stopHealthMonitor();
      reusedTarget = null;
      await stopEmbedded();
    },
  };
}
