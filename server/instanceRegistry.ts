import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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
const DEFAULT_LOCK_WAIT_TIMEOUT_MS = 15_000;
const DEFAULT_HEALTH_TIMEOUT_MS = 1_500;

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const missingTail: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return missingTail.length > 0
        ? path.join(real, ...missingTail.reverse())
        : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      missingTail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function computeDataDirHash(baseDataDir: string): string {
  const canonical = canonicalizePath(baseDataDir);
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}

export function isStrictLoopbackHost(rawHost: unknown): boolean {
  if (typeof rawHost !== 'string') return false;
  const normalized = rawHost.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === '[::1]'
  );
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'EPERM';
  }
}

export function getInstanceRecordPath(baseDataDir: string): string {
  return path.join(path.resolve(baseDataDir), INSTANCE_FILENAME);
}

export function readInstanceRecord(baseDataDir: string): FieldnotesInstanceRecord | null {
  const recordPath = getInstanceRecordPath(baseDataDir);
  try {
    const raw = fs.readFileSync(recordPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<FieldnotesInstanceRecord> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.app !== 'fieldnotes') return null;
    if (typeof parsed.instanceId !== 'string' || !parsed.instanceId.trim()) return null;
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    if (!isStrictLoopbackHost(parsed.host)) return null;
    if (
      typeof parsed.port !== 'number' ||
      !Number.isInteger(parsed.port) ||
      parsed.port < 1 ||
      parsed.port > 65535
    ) {
      return null;
    }
    if (typeof parsed.dataDirHash !== 'string' || !parsed.dataDirHash.trim()) return null;
    const port = parsed.port;
    const role: FieldnotesInstanceRole =
      parsed.role === 'desktop' ||
      parsed.role === 'server' ||
      parsed.role === 'cli' ||
      parsed.role === 'mcp'
        ? parsed.role
        : 'server';
    return {
      app: 'fieldnotes',
      instanceId: parsed.instanceId,
      pid: parsed.pid,
      host: '127.0.0.1',
      port,
      origin: `http://127.0.0.1:${port}`,
      dataDirHash: parsed.dataDirHash,
      role,
      frontendEnabled: parsed.frontendEnabled !== false,
      startedAt:
        typeof parsed.startedAt === 'string' && parsed.startedAt
          ? parsed.startedAt
          : new Date(0).toISOString(),
    };
  } catch {
    return null;
  }
}

export function writeInstanceRecord(
  baseDataDir: string,
  record: FieldnotesInstanceRecord,
): void {
  const resolvedDir = path.resolve(baseDataDir);
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  const targetPath = getInstanceRecordPath(resolvedDir);
  const tmpPath = path.join(
    resolvedDir,
    `.instance.${process.pid}.${crypto.randomUUID()}.tmp`,
  );

  const normalized: FieldnotesInstanceRecord = {
    ...record,
    app: 'fieldnotes',
    host: '127.0.0.1',
    origin: `http://127.0.0.1:${record.port}`,
  };

  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, targetPath);
    fs.chmodSync(targetPath, 0o600);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function removeInstanceRecordIfOwned(
  baseDataDir: string,
  instanceId: string,
): boolean {
  const targetPath = getInstanceRecordPath(baseDataDir);
  const existing = readInstanceRecord(baseDataDir);
  if (!existing || existing.instanceId !== instanceId) {
    return false;
  }
  try {
    fs.unlinkSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function tryCleanupStaleLock(lockPath: string, staleMs: number): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return false;
  }

  let parsed: { lockId?: unknown; pid?: unknown; createdAt?: unknown } | null = null;
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    if (raw.trim()) {
      parsed = JSON.parse(raw) as { lockId?: unknown; pid?: unknown; createdAt?: unknown };
    }
  } catch {
    parsed = null;
  }

  const ageMs = Date.now() - stat.mtimeMs;
  if (!parsed || typeof parsed.pid !== 'number') {
    // Allow brief grace for a concurrent holder between openSync('wx') and writeFileSync
    if (ageMs > 500) {
      try {
        fs.unlinkSync(lockPath);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  const deadPid = !isPidAlive(parsed.pid);
  const createdAgeMs =
    typeof parsed.createdAt === 'number' ? Date.now() - parsed.createdAt : ageMs;
  const expired = createdAgeMs > staleMs && ageMs > 500;

  if (deadPid || expired) {
    try {
      const currentRaw = fs.readFileSync(lockPath, 'utf8');
      const current = JSON.parse(currentRaw) as { lockId?: unknown } | null;
      if (current?.lockId === parsed.lockId) {
        fs.unlinkSync(lockPath);
        return true;
      }
    } catch {
      // ignore race
    }
  }
  return false;
}

export async function withStartupLock<T>(
  baseDataDir: string,
  fn: () => Promise<T>,
  opts: { staleMs?: number; timeoutMs?: number; pollMs?: number } = {},
): Promise<T> {
  const resolvedDir = path.resolve(baseDataDir);
  fs.mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });

  const lockPath = path.join(resolvedDir, STARTUP_LOCK_FILENAME);
  const lockId = crypto.randomUUID();
  const staleMs = opts.staleMs ?? DEFAULT_STALE_LOCK_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LOCK_WAIT_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 50;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        const payload = JSON.stringify({
          lockId,
          pid: process.pid,
          createdAt: Date.now(),
        });
        fs.writeFileSync(fd, `${payload}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }
      if (tryCleanupStaleLock(lockPath, staleMs)) {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for FieldNotes startup lock (${lockPath}).`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const raw = fs.readFileSync(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as { lockId?: unknown } | null;
      if (parsed?.lockId === lockId) {
        fs.unlinkSync(lockPath);
      }
    } catch {
      // ignore if already removed
    }
  }
}

export interface DiscoverInstanceOptions {
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

/**
 * Discovers an existing healthy FieldNotes instance sharing `baseDataDir`.
 * Strictly enforces loopback-only probing (anti-SSRF) and verifies `app`,
 * `instanceId`, and `dataDirHash` against `/api/health`.
 */
export async function discoverActiveInstance(
  baseDataDir: string,
  opts: DiscoverInstanceOptions = {},
): Promise<DiscoveredFieldnotesInstance | null> {
  const record = readInstanceRecord(baseDataDir);
  if (!record) return null;

  const expectedHash = computeDataDirHash(baseDataDir);
  if (record.dataDirHash !== expectedHash) {
    return null;
  }
  if (!isStrictLoopbackHost(record.host)) {
    return null;
  }

  // Always construct target URL strictly from validated integer port on 127.0.0.1
  const origin = `http://127.0.0.1:${record.port}`;
  const healthUrl = `${origin}/api/health`;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
  const fetchFn = opts.fetchFn ?? fetch;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(healthUrl, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) {
      if (!isPidAlive(record.pid)) {
        removeInstanceRecordIfOwned(baseDataDir, record.instanceId);
      }
      return null;
    }

    const health = (await res.json()) as {
      ok?: unknown;
      app?: unknown;
      instanceId?: unknown;
      dataDirHash?: unknown;
      frontendEnabled?: unknown;
    } | null;

    if (
      !health ||
      health.ok !== true ||
      health.app !== 'fieldnotes' ||
      health.instanceId !== record.instanceId ||
      health.dataDirHash !== expectedHash
    ) {
      return null;
    }

    return {
      record: {
        ...record,
        frontendEnabled:
          typeof health.frontendEnabled === 'boolean'
            ? health.frontendEnabled
            : record.frontendEnabled,
      },
      origin,
      mcpUrl: `${origin}/api/mcp`,
      healthUrl,
    };
  } catch {
    if (!isPidAlive(record.pid)) {
      removeInstanceRecordIfOwned(baseDataDir, record.instanceId);
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}
