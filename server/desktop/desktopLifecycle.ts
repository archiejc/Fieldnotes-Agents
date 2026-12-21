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
import { derivePackagedElectronExecPath, ensurePackagedMcpLaunchers } from '../mcp/hostConfigs';
import { resolveEffectivePgDataDir } from '../orchestrator/orchShared';
import { resolvePackageRoot } from '../runtimePaths';
import type { GoogleDriveSecretProtector } from '../googleDrive/desktopOAuth';

export class DesktopDataDirHeadlessBusyError extends Error {
  readonly code = 'EDATADIR_HEADLESS_BUSY';
  readonly baseDataDir: string;
  readonly holderPid: number | null;
  readonly holderOrigin: string | null;

  constructor(message: string, opts: { baseDataDir: string; holderPid: number | null; holderOrigin: string | null }) {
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
  checkExternalHealthNow(): Promise<void>;
  stop(options?: { propagateErrors?: boolean }): Promise<void>;
}

async function listenLoopback(httpServer: http.Server, preferredPort: number): Promise<number> {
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
  if (!addr || typeof addr.port !== 'number') throw new Error('Failed to bind local loopback port for FieldNotes Desktop.');
  return addr.port;
}

export async function createDesktopBackendController(options: DesktopBackendControllerOptions = {}): Promise<DesktopBackendController> {
  const env = options.env ?? process.env;
  const packageRoot = resolvePackageRoot(import.meta.url, env);
  const baseDataDir = path.resolve(options.baseDataDir?.trim() || resolveDefaultRuntimeDataDir(packageRoot, env));
  const pgDataDir = resolveEffectivePgDataDir(baseDataDir, env, isPgliteVirtualUri, true, path);
  const preferredPort = options.preferredPort ?? 3000;
  const pollIntervalMs = options.pollIntervalMs ?? 2_500;
  const discoveryTimeoutMs = options.discoveryTimeoutMs ?? 1_500;
  const failoverThreshold = Math.max(1, options.failoverThreshold ?? 2);
  const takeoverWaitMs = Math.max(0, options.headlessTakeoverWaitMs ?? 2_000);
  const takeoverPollMs = Math.max(10, options.headlessTakeoverPollMs ?? 100);
  const createAppImpl = options.createAppFn ?? createApp;
  const discoverImpl = options.discoverFn ?? discoverActiveInstance;
  const inspectLockImpl = options.inspectPgdataLockFn ?? inspectPgdataLock;
  const fetchImpl = options.fetchFn ?? fetch;
  const dataDirHash = computeDataDirHash(baseDataDir);

  if (env.FIELDNOTES_DESKTOP_PACKAGED?.trim() === '1' || /\.asar(?:\.unpacked)?(?:[/\\]|$)/i.test(packageRoot)) {
    const electronExec = env.FIELDNOTES_ELECTRON_EXEC_PATH?.trim() || derivePackagedElectronExecPath(packageRoot, process.platform, true) || process.execPath;
    const unpackedRoot = packageRoot.replace(/([^/\\]+\.asar)([/\\]|$)/i, '$1.unpacked$2');
    try {
      ensurePackagedMcpLaunchers({
        baseDataDir,
        electronExecPath: electronExec,
        mcpCliPath: path.join(unpackedRoot, 'dist-cli', 'fieldnotes-mcp.mjs'),
        appRoot: packageRoot,
        ppStructureUrl: env.FIELDNOTES_PP_STRUCTURE_URL?.trim() || null,
      });
    } catch { /* non-fatal in synthetic environments */ }
  }

  let mode: 'embedded' | 'reused' = 'embedded';
  let currentOrigin = '';
  let currentInstanceId = '';
  let embeddedHandle: {
    httpServer: http.Server;
    appInstance: AppInstance;
    instanceId: string;
    port: number;
    httpClosed?: boolean;
    frontendClosed?: boolean;
    instanceRemoved?: boolean;
  } | null = null;
  let pendingCloseAppInstance: AppInstance | null = null;
  let stopInFlight: Promise<void> | null = null;
  let reusedTarget: DiscoveredFieldnotesInstance | null = null;
  let waitingForHeadlessRelease = false;
  let healthTimer: NodeJS.Timeout | null = null;
  let monitorInFlight = false;
  let consecutiveFailures = 0;
  let stopped = false;

  const stopHealthMonitor = () => {
    if (healthTimer) {
      clearInterval(healthTimer);
      healthTimer = null;
    }
  };
  const startHealthMonitor = () => {
    stopHealthMonitor();
    if (pollIntervalMs <= 0) return;
    healthTimer = setInterval(() => { void checkExternalHealthNow(); }, pollIntervalMs);
    healthTimer.unref?.();
  };

  const stopEmbedded = async (propagateErrors: boolean) => {
    const active = embeddedHandle;
    if (active) {
      if (!active.instanceRemoved) {
        removeInstanceRecordIfOwned(baseDataDir, active.instanceId);
        active.instanceRemoved = true;
      }
      if (!active.httpClosed) {
        await new Promise<void>((resolve) => {
          active.httpServer.close(() => resolve());
          active.httpServer.closeIdleConnections?.();
          active.httpServer.closeAllConnections?.();
        }).catch(() => undefined);
        active.httpClosed = true;
      }
      if (!active.frontendClosed) {
        await active.appInstance.closeFrontend().catch(() => undefined);
        active.frontendClosed = true;
      }
      pendingCloseAppInstance = active.appInstance;
      embeddedHandle = null;
    }

    const appToClose = pendingCloseAppInstance;
    if (!appToClose) {
      return;
    }

    if (propagateErrors) {
      await appToClose.close();
      pendingCloseAppInstance = null;
    } else {
      await appToClose.close().catch(() => undefined);
      pendingCloseAppInstance = null;
    }
  };

  const bootEmbeddedLocked = async () => {
    const instanceId = crypto.randomUUID();
    const httpServer = http.createServer();
    const appInstance = await createAppImpl({
      httpServer,
      env,
      dataDir: baseDataDir,
      enableFrontend: true,
      desktopRuntime: true,
      mode: env.NODE_ENV === 'development' ? 'development' : 'production',
      seedOnBoot: true,
      instanceId,
      onOAuthFocusMainWindow: options.onOAuthFocusMainWindow,
      googleDriveSecretProtector: options.googleDriveSecretProtector,
    });
    httpServer.on('request', appInstance.app);
    let port: number;
    try { port = await listenLoopback(httpServer, preferredPort); } catch (err) {
      await appInstance.close().catch(() => undefined);
      throw err;
    }
    const origin = `http://127.0.0.1:${port}`;
    writeInstanceRecord(baseDataDir, {
      app: 'fieldnotes', instanceId, pid: process.pid, host: '127.0.0.1', port, origin, dataDirHash,
      role: 'desktop', frontendEnabled: true, startedAt: new Date().toISOString(),
    });
    embeddedHandle = { httpServer, appInstance, instanceId, port };
    reusedTarget = null;
    waitingForHeadlessRelease = false;
    mode = 'embedded';
    currentOrigin = origin;
    currentInstanceId = instanceId;
  };

  const probeReusedTarget = async (target: DiscoveredFieldnotesInstance): Promise<boolean> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), discoveryTimeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(target.healthUrl, { method: 'GET', redirect: 'error', signal: controller.signal });
      if (!res.ok) return false;
      const b = (await res.json()) as { ok?: unknown; app?: unknown; instanceId?: unknown; dataDirHash?: unknown } | null;
      return Boolean(b && b.ok === true && b.app === 'fieldnotes' && b.instanceId === target.record.instanceId && b.dataDirHash === dataDirHash);
    } catch { return false; } finally { clearTimeout(timer); }
  };

  const resolveOrBoot = async (phase: 'cold_start' | 'reconnect') => {
    const deadline = Date.now() + takeoverWaitMs;
    while (true) {
      if (stopped) return { originChanged: null, busyError: undefined };
      const discovered = await discoverImpl(baseDataDir, { timeoutMs: discoveryTimeoutMs, fetchFn: fetchImpl });
      if (discovered && discovered.record.frontendEnabled !== false) {
        const prev = currentOrigin;
        reusedTarget = discovered;
        waitingForHeadlessRelease = false;
        mode = 'reused';
        currentOrigin = discovered.origin;
        currentInstanceId = discovered.record.instanceId;
        consecutiveFailures = 0;
        startHealthMonitor();
        return { originChanged: phase === 'reconnect' && discovered.origin !== prev ? discovered.origin : null, busyError: undefined };
      }
      const pgLock = isPgliteVirtualUri(pgDataDir) ? { locked: false, holderPid: null, lockId: null } : inspectLockImpl(pgDataDir);
      if (!(discovered && discovered.record.frontendEnabled === false) && !pgLock.locked) {
        stopHealthMonitor();
        await bootEmbeddedLocked();
        return { originChanged: phase === 'reconnect' ? currentOrigin : null, busyError: undefined };
      }
      if (Date.now() >= deadline) {
        const holderPid = discovered?.record.pid ?? pgLock.holderPid ?? null;
        const busyError = new DesktopDataDirHeadlessBusyError(
          `Another FieldNotes headless process (PID ${holderPid ?? 'unknown'}) is currently holding "${baseDataDir}". Refusing to double-open PGlite.`,
          { baseDataDir, holderPid, holderOrigin: discovered?.origin ?? null },
        );
        if (phase === 'cold_start') throw busyError;
        reusedTarget = null;
        waitingForHeadlessRelease = true;
        mode = 'reused';
        startHealthMonitor();
        return { originChanged: null, busyError };
      }
      await new Promise((r) => setTimeout(r, Math.min(takeoverPollMs, Math.max(1, deadline - Date.now()))));
    }
  };

  const handleDisconnect = async () => {
    if (stopped || mode !== 'reused') return;
    const res = await withStartupLock(baseDataDir, () => resolveOrBoot('reconnect'));
    if (res.busyError && !stopped) options.onBackendBusy?.(res.busyError);
    if (res.originChanged && !stopped) options.onOriginChanged?.(res.originChanged);
  };

  const checkExternalHealthNow = async (): Promise<void> => {
    if (stopped || mode !== 'reused' || (!reusedTarget && !waitingForHeadlessRelease) || monitorInFlight) return;
    monitorInFlight = true;
    try {
      if (waitingForHeadlessRelease) {
        await handleDisconnect();
        return;
      }
      if (!reusedTarget) return;
      if (await probeReusedTarget(reusedTarget)) {
        consecutiveFailures = 0;
        return;
      }
      if (++consecutiveFailures >= failoverThreshold) await handleDisconnect();
    } finally { monitorInFlight = false; }
  };

  await withStartupLock(baseDataDir, () => resolveOrBoot('cold_start'));

  return {
    baseDataDir,
    getMode: () => mode,
    getOrigin: () => currentOrigin,
    getInstanceId: () => currentInstanceId,
    isWaitingForHeadlessRelease: () => waitingForHeadlessRelease,
    checkExternalHealthNow,
    async stop(stopOptions?: { propagateErrors?: boolean }) {
      const propagateErrors = Boolean(stopOptions?.propagateErrors);
      if (stopped && !pendingCloseAppInstance && !embeddedHandle) return;
      if (stopInFlight) return stopInFlight;
      waitingForHeadlessRelease = false;
      stopHealthMonitor();
      reusedTarget = null;
      stopInFlight = (async () => {
        try {
          await stopEmbedded(propagateErrors);
          stopped = true;
        } finally {
          stopInFlight = null;
        }
      })();
      return stopInFlight;
    },
  };
}
