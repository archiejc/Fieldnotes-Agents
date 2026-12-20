import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  acquireExclusiveFileLock,
  isPidAlive as isFileLockPidAlive,
} from './fileLock';

export type FieldnotesInstanceRole = 'desktop' | 'server' | 'cli' | 'mcp';

export interface FieldnotesInstanceRecord {
  app: 'fieldnotes';
  instanceId: string;
  pid: number;
  host: '127.0.0.1';
  port: number;
  origin: string;
  dataDirHash: string;
  role: FieldnotesInstanceRole;
  frontendEnabled: boolean;
  startedAt: string;
}

export interface DiscoveredFieldnotesInstance {
  record: FieldnotesInstanceRecord;
  origin: string;
  mcpUrl: string;
  healthUrl: string;
}

const INSTANCE_FILENAME = 'instance.json';
const STARTUP_LOCK_FILENAME = 'startup.lock';
const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 45_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 1_500;
const VALID_ROLES = new Set<string>(['desktop', 'server', 'cli', 'mcp']);
const LOOPBACK_HOSTS = new Set<string>(['127.0.0.1', 'localhost', '::1', '[::1]']);

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const missingTail: string[] = [];
  let cursor = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync(cursor);
      return missingTail.length > 0 ? path.join(real, ...missingTail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      missingTail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function computeDataDirHash(baseDataDir: string): string {
  return crypto
    .createHash('sha256')
    .update(canonicalizePath(baseDataDir), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

export function isStrictLoopbackHost(rawHost: unknown): boolean {
  return typeof rawHost === 'string' && LOOPBACK_HOSTS.has(rawHost.trim().toLowerCase());
}

export function isPidAlive(pid: number): boolean {
  return isFileLockPidAlive(pid);
}

export const getInstanceRecordPath = (baseDataDir: string): string =>
  path.join(path.resolve(baseDataDir), INSTANCE_FILENAME);

export const getStartupLockPath = (baseDataDir: string): string =>
  path.join(path.resolve(baseDataDir), STARTUP_LOCK_FILENAME);

const isRegularFile = (filePath: string): boolean => {
  const st = fs.lstatSync(filePath);
  return !st.isSymbolicLink() && st.isFile();
};
function writeJsonAtomic0600(targetPath: string, payload: unknown, tmpPath: string): void {
  let created = false;
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    created = true;
    try {
      fs.writeSync(fd, Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8'));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, targetPath);
    fs.chmodSync(targetPath, 0o600);
    created = false;
  } finally {
    if (created) { try { fs.unlinkSync(tmpPath); } catch { /* ignore */ } }
  }
}

export function readInstanceRecord(baseDataDir: string): FieldnotesInstanceRecord | null {
  try {
    const recordPath = getInstanceRecordPath(baseDataDir);
    if (!isRegularFile(recordPath)) return null;
    const p = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as Partial<FieldnotesInstanceRecord> | null;
  if (!p || typeof p !== 'object' || p.app !== 'fieldnotes' || typeof p.instanceId !== 'string' || !p.instanceId.trim() || typeof p.pid !== 'number' || !Number.isInteger(p.pid) || p.pid <= 0 || !isStrictLoopbackHost(p.host) || typeof p.port !== 'number' || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535 || typeof p.dataDirHash !== 'string' || !p.dataDirHash.trim()) return null;
    const role: FieldnotesInstanceRole =
      typeof p.role === 'string' && VALID_ROLES.has(p.role)
        ? (p.role as FieldnotesInstanceRole)
        : 'server';
    return {
      app: 'fieldnotes',
      instanceId: p.instanceId,
      pid: p.pid,
      host: '127.0.0.1',
      port: p.port,
      origin: `http://127.0.0.1:${p.port}`,
      dataDirHash: p.dataDirHash,
      role,
      frontendEnabled: p.frontendEnabled !== false,
      startedAt: typeof p.startedAt === 'string' && p.startedAt ? p.startedAt : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

export function writeInstanceRecord(baseDataDir: string, record: FieldnotesInstanceRecord): void {
  const resolvedDir = path.resolve(baseDataDir);
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const targetPath = getInstanceRecordPath(resolvedDir);
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink() || st.isDirectory()) {
      throw new Error(`Refusing to overwrite non-regular file at ${targetPath}.`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw err;
  }

  writeJsonAtomic0600(targetPath, { ...record, app: 'fieldnotes', host: '127.0.0.1', origin: `http://127.0.0.1:${record.port}` }, path.join(resolvedDir, `.instance.${process.pid}.${crypto.randomUUID()}.tmp`));
}

export function removeInstanceRecordIfOwned(baseDataDir: string, instanceId: string): boolean {
  const existing = readInstanceRecord(baseDataDir);
  if (!existing || existing.instanceId !== instanceId) return false;
  try {
    const targetPath = getInstanceRecordPath(baseDataDir);
    if (!isRegularFile(targetPath)) return false;
    fs.unlinkSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

type StartupLockHooks = {
  onBeforeEvictDeadLock?: () => Promise<void> | void;
  onAfterDoorwayEnterSync?: () => void;
  onBeforeDoorwayExitSync?: () => void;
  onBeforeMirrorReleaseSync?: () => void;
  onBeforeTicketReleaseSync?: () => void;
};

export async function withStartupLock<T>(
  baseDataDir: string,
  fn: () => Promise<T>,
  opts: StartupLockHooks & {
    staleMs?: number;
    timeoutMs?: number;
    waitTimeoutMs?: number;
    pollMs?: number;
    _lockTestHooks?: StartupLockHooks;
  } = {},
): Promise<T> {
  const resolvedDir = path.resolve(baseDataDir);
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const lockPath = getStartupLockPath(resolvedDir);
  const hooks = opts._lockTestHooks;
  const acquired = await acquireExclusiveFileLock(lockPath, {
    corruptGraceMs: opts.staleMs ?? DEFAULT_STALE_LOCK_MS,
    waitTimeoutMs: Math.max(0, opts.waitTimeoutMs ?? opts.timeoutMs ?? DEFAULT_LOCK_WAIT_TIMEOUT_MS),
    pollMs: opts.pollMs ?? 50,
    onBeforeEvictDeadLock: opts.onBeforeEvictDeadLock ?? hooks?.onBeforeEvictDeadLock,
    onAfterDoorwayEnterSync: opts.onAfterDoorwayEnterSync ?? hooks?.onAfterDoorwayEnterSync,
    onBeforeDoorwayExitSync: opts.onBeforeDoorwayExitSync ?? hooks?.onBeforeDoorwayExitSync,
    onBeforeMirrorReleaseSync: opts.onBeforeMirrorReleaseSync ?? hooks?.onBeforeMirrorReleaseSync,
    onBeforeTicketReleaseSync: opts.onBeforeTicketReleaseSync ?? hooks?.onBeforeTicketReleaseSync,
  });

  if (!acquired.acquired) {
    throw new Error(
      acquired.reason === 'invalid_lock'
        ? `Refusing FieldNotes startup lock because "${lockPath}" is a symbolic link or invalid file.`
        : `Timed out waiting for FieldNotes startup lock (${lockPath}).`,
    );
  }
  try {
    return await fn();
  } finally {
    await acquired.handle.release();
  }
}

export interface ProbeInstanceOptions {
  expectedDataDirHash?: string;
  expectedInstanceId?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface ProbeFieldnotesInstanceResult {
  ok: boolean;
  origin: string;
  healthUrl: string;
  instanceId?: string;
  dataDirHash?: string | null;
  frontendEnabled?: boolean;
  reason?: string;
}

export async function probeFieldnotesInstance(
  baseUrl: string,
  opts: ProbeInstanceOptions = {},
): Promise<ProbeFieldnotesInstanceResult> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return { ok: false, origin: '', healthUrl: '', reason: 'Malformed base URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, origin: '', healthUrl: '', reason: `Unsupported protocol "${parsed.protocol}".` };
  }
  const origin = parsed.origin;
  const healthUrl = `${origin}/api/health`;
  const fail = (reason: string): ProbeFieldnotesInstanceResult => ({ ok: false, origin, healthUrl, reason });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS);
  timer.unref?.();

  try {
    const res = await (opts.fetchFn ?? fetch)(healthUrl, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) return fail(`Health endpoint returned HTTP ${res.status}.`);
    const health = (await res.json()) as Record<string, unknown> | null;
    if (
      !health ||
      typeof health !== 'object' ||
      health.ok !== true ||
      health.app !== 'fieldnotes' ||
      typeof health.instanceId !== 'string' ||
      !health.instanceId.trim()
    ) {
      return fail('Target endpoint did not pass FieldNotes identity verification.');
    }
    if (opts.expectedInstanceId !== undefined && health.instanceId !== opts.expectedInstanceId) {
      return fail('Target instanceId does not match expected instance.');
    }
    const returnedHash =
      typeof health.dataDirHash === 'string' && health.dataDirHash.trim()
        ? health.dataDirHash.trim()
        : null;
    if (opts.expectedDataDirHash !== undefined && returnedHash !== opts.expectedDataDirHash) {
      return fail('Target dataDirHash does not match expected data directory.');
    }
    return {
      ok: true,
      origin,
      healthUrl,
      instanceId: health.instanceId.trim(),
      dataDirHash: returnedHash,
      frontendEnabled: typeof health.frontendEnabled === 'boolean' ? health.frontendEnabled : true,
    };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
  }
}

export interface DiscoverInstanceOptions {
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export async function discoverActiveInstance(
  baseDataDir: string,
  opts: DiscoverInstanceOptions = {},
): Promise<DiscoveredFieldnotesInstance | null> {
  const record = readInstanceRecord(baseDataDir);
  if (!record) return null;
  const expectedHash = computeDataDirHash(baseDataDir);
  if (record.dataDirHash !== expectedHash || !isStrictLoopbackHost(record.host)) return null;
  if (!isPidAlive(record.pid)) {
    removeInstanceRecordIfOwned(baseDataDir, record.instanceId);
    return null;
  }
  const origin = `http://127.0.0.1:${record.port}`;
  const probe = await probeFieldnotesInstance(origin, {
    expectedDataDirHash: expectedHash,
    expectedInstanceId: record.instanceId,
    timeoutMs: opts.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
    fetchFn: opts.fetchFn,
  });
  if (!probe.ok) {
    if (!isPidAlive(record.pid)) removeInstanceRecordIfOwned(baseDataDir, record.instanceId);
    return null;
  }
  return {
    record: {
      ...record,
      frontendEnabled:
        typeof probe.frontendEnabled === 'boolean' ? probe.frontendEnabled : record.frontendEnabled,
    },
    origin,
    mcpUrl: `${origin}/api/mcp`,
    healthUrl: probe.healthUrl,
  };
}
