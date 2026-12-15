import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface FileLockPayload {
  lockId: string;
  pid: number;
  createdAt: number | string;
  [key: string]: unknown;
}

export type LockInspectionResult =
  | { state: 'missing' }
  | { state: 'invalid'; lstat: fs.Stats }
  | {
      state: 'corrupt';
      lstat: fs.Stats;
      ino: number;
      lockId: string | null;
      pid: null;
    }
  | {
      state: 'valid';
      lstat: fs.Stats;
      ino: number;
      lockId: string | null;
      pid: number;
      payload: Record<string, unknown>;
    };

export interface ExclusiveFileLockHandle {
  lockPath: string;
  lockId: string;
  ino: number;
  release(): Promise<void>;
  releaseSync(): void;
}

export interface AcquireExclusiveFileLockOptions {
  lockId?: string;
  payload?: Record<string, unknown>;
  corruptGraceMs: number;
  waitTimeoutMs?: number;
  pollMs?: number;
  mutexTimeoutMs?: number;
  onBeforeEvictDeadLock?: () => Promise<void> | void;
}

export type AcquireExclusiveFileLockResult =
  | {
      acquired: true;
      handle: ExclusiveFileLockHandle;
    }
  | {
      acquired: false;
      reason: 'live_holder' | 'corrupt_unexpired' | 'invalid_lock' | 'timeout';
      holderPid: number | null;
    };

const DEAD_MUTEX_COOLDOWN_MS = 200;
const CORRUPT_MUTEX_GRACE_MS = 2_000;
const DEAD_RECLAIM_GUARD_COOLDOWN_MS = 500;
const DEFAULT_MUTEX_TIMEOUT_MS = 15_000;
const DEFAULT_MUTEX_POLL_MS = 10;

const ACTIVE_IN_PROCESS_MUTEXES = new Set<string>();
const SLEEP_INT32 = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  const clamped = Math.max(1, Math.min(50, Math.trunc(ms)));
  Atomics.wait(SLEEP_INT32, 0, 0, clamped);
}

function sleepAsyncMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)));
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === 'EPERM';
  }
}

export function inspectLockFile(lockPath: string): LockInspectionResult {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { state: 'missing' };
    }
    throw err;
  }

  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { state: 'invalid', lstat };
  }

  let raw = '';
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { state: 'missing' };
    }
    return { state: 'corrupt', lstat, ino: lstat.ino, lockId: null, pid: null };
  }

  if (!raw.trim()) {
    return { state: 'corrupt', lstat, ino: lstat.ino, lockId: null, pid: null };
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { state: 'corrupt', lstat, ino: lstat.ino, lockId: null, pid: null };
    }
    const lockId =
      typeof parsed.lockId === 'string' && parsed.lockId.trim()
        ? parsed.lockId.trim()
        : null;
    const pid =
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
        ? parsed.pid
        : null;
    if (pid === null) {
      return { state: 'corrupt', lstat, ino: lstat.ino, lockId, pid: null };
    }
    return {
      state: 'valid',
      lstat,
      ino: lstat.ino,
      lockId,
      pid,
      payload: parsed,
    };
  } catch {
    return { state: 'corrupt', lstat, ino: lstat.ino, lockId: null, pid: null };
  }
}

/**
 * Publishes a lock file with zero 0-byte window by writing + fsyncing the full JSON
 * payload to a sibling temporary file first, then atomically hard-linking it to `destPath`.
 * Falls back to `openSync('wx')` only when hard links are unsupported by the filesystem.
 */
export function publishLockFileAtomic(
  destPath: string,
  payloadObj: Record<string, unknown>,
): { ok: true; ino: number } | { ok: false; reason: 'exists' } {
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(destPath)}.tmp.${process.pid}.${crypto.randomUUID()}`,
  );
  const serialized = `${JSON.stringify(payloadObj)}\n`;
  let tmpCreated = false;

  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    tmpCreated = true;
    let tmpIno = 0;
    try {
      fs.writeSync(fd, Buffer.from(serialized, 'utf8'));
      fs.fsyncSync(fd);
      tmpIno = fs.fstatSync(fd).ino;
    } finally {
      fs.closeSync(fd);
    }

    try {
      fs.linkSync(tmpPath, destPath);
      return { ok: true, ino: tmpIno };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'EEXIST') {
        return { ok: false, reason: 'exists' };
      }
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOSYS') {
        let wxFd: number | null = null;
        try {
          wxFd = fs.openSync(destPath, 'wx', 0o600);
          fs.writeSync(wxFd, Buffer.from(serialized, 'utf8'));
          fs.fsyncSync(wxFd);
          const wxIno = fs.fstatSync(wxFd).ino;
          return { ok: true, ino: wxIno };
        } catch (wxErr) {
          if ((wxErr as NodeJS.ErrnoException | null)?.code === 'EEXIST') {
            return { ok: false, reason: 'exists' };
          }
          throw wxErr;
        } finally {
          if (wxFd !== null) {
            try {
              fs.closeSync(wxFd);
            } catch {
              // ignore close failure
            }
          }
        }
      }
      throw err;
    }
  } finally {
    if (tmpCreated) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

function unlinkIfOwnedByInodeAndId(
  filePath: string,
  expectedIno: number,
  expectedLockId: string,
): boolean {
  try {
    const current = inspectLockFile(filePath);
    if (current.state !== 'valid') {
      return false;
    }
    if (current.ino !== expectedIno) {
      return false;
    }
    if (current.lockId !== expectedLockId) {
      return false;
    }
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function verifyLinkMatchesInode(filePath: string, expectedIno: number): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile() && st.ino === expectedIno;
  } catch {
    return false;
  }
}

function tryReclaimStaleAcquireMutex(
  acquireMutexPath: string,
  observed: LockInspectionResult,
): boolean {
  if (observed.state === 'missing' || observed.state === 'invalid') {
    return false;
  }

  if (observed.state === 'valid') {
    if (observed.pid === process.pid || isPidAlive(observed.pid)) {
      return false;
    }
    if (Date.now() - observed.lstat.mtimeMs < DEAD_MUTEX_COOLDOWN_MS) {
      return false;
    }
  } else {
    if (Date.now() - observed.lstat.mtimeMs < CORRUPT_MUTEX_GRACE_MS) {
      return false;
    }
  }

  const reclaimGuardPath = `${acquireMutexPath}.reclaim`;
  const reclaimId = crypto.randomUUID();

  try {
    const existingReclaimStat = fs.lstatSync(reclaimGuardPath);
    if (existingReclaimStat.isSymbolicLink() || !existingReclaimStat.isFile()) {
      return false;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      return false;
    }
  }

  const guardClaim = publishLockFileAtomic(reclaimGuardPath, {
    lockId: reclaimId,
    pid: process.pid,
    createdAt: Date.now(),
  });

  if (!guardClaim.ok) {
    // Another contender is actively reclaiming; check only if that reclaimer died past cooldown
    const reclaimInfo = inspectLockFile(reclaimGuardPath);
    if (reclaimInfo.state === 'valid') {
      if (
        reclaimInfo.pid !== process.pid &&
        !isPidAlive(reclaimInfo.pid) &&
        Date.now() - reclaimInfo.lstat.mtimeMs >= DEAD_RECLAIM_GUARD_COOLDOWN_MS
      ) {
        try {
          const recheck = inspectLockFile(reclaimGuardPath);
          if (
            recheck.state === 'valid' &&
            recheck.ino === reclaimInfo.ino &&
            !isPidAlive(recheck.pid)
          ) {
            fs.unlinkSync(reclaimGuardPath);
          }
        } catch {
          // ignore race
        }
      }
    } else if (
      reclaimInfo.state === 'corrupt' &&
      Date.now() - reclaimInfo.lstat.mtimeMs >= CORRUPT_MUTEX_GRACE_MS
    ) {
      try {
        const recheck = inspectLockFile(reclaimGuardPath);
        if (recheck.state === 'corrupt' && recheck.ino === reclaimInfo.ino) {
          fs.unlinkSync(reclaimGuardPath);
        }
      } catch {
        // ignore race
      }
    }
    return false;
  }

  try {
    if (!verifyLinkMatchesInode(reclaimGuardPath, guardClaim.ino)) {
      return false;
    }
    const recheckMutex = inspectLockFile(acquireMutexPath);
    if (observed.state === 'valid') {
      if (
        recheckMutex.state === 'valid' &&
        recheckMutex.ino === observed.ino &&
        recheckMutex.pid === observed.pid &&
        recheckMutex.lockId === observed.lockId &&
        !isPidAlive(recheckMutex.pid) &&
        Date.now() - recheckMutex.lstat.mtimeMs >= DEAD_MUTEX_COOLDOWN_MS
      ) {
        fs.unlinkSync(acquireMutexPath);
        return true;
      }
      return false;
    }

    if (
      recheckMutex.state === 'corrupt' &&
      recheckMutex.ino === observed.ino &&
      Date.now() - recheckMutex.lstat.mtimeMs >= CORRUPT_MUTEX_GRACE_MS
    ) {
      fs.unlinkSync(acquireMutexPath);
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    unlinkIfOwnedByInodeAndId(reclaimGuardPath, guardClaim.ino, reclaimId);
  }
}

function tryAcquireMutexStep(
  acquireMutexPath: string,
  mutexId: string,
): { acquired: true; ino: number } | { acquired: false; retryNow: boolean } {
  if (ACTIVE_IN_PROCESS_MUTEXES.has(acquireMutexPath)) {
    return { acquired: false, retryNow: false };
  }

  try {
    const pre = fs.lstatSync(acquireMutexPath);
    if (pre.isSymbolicLink() || !pre.isFile()) {
      throw new Error(
        `Refusing file lock because mutex "${acquireMutexPath}" is a symbolic link or invalid file.`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const published = publishLockFileAtomic(acquireMutexPath, {
    lockId: mutexId,
    pid: process.pid,
    createdAt: Date.now(),
  });

  if (published.ok) {
    if (verifyLinkMatchesInode(acquireMutexPath, published.ino)) {
      ACTIVE_IN_PROCESS_MUTEXES.add(acquireMutexPath);
      return { acquired: true, ino: published.ino };
    }
    return { acquired: false, retryNow: true };
  }

  const observed = inspectLockFile(acquireMutexPath);
  if (observed.state === 'missing') {
    return { acquired: false, retryNow: true };
  }
  if (observed.state === 'invalid') {
    throw new Error(
      `Refusing file lock because mutex "${acquireMutexPath}" is a symbolic link or invalid file.`,
    );
  }
  if (tryReclaimStaleAcquireMutex(acquireMutexPath, observed)) {
    return { acquired: false, retryNow: true };
  }
  return { acquired: false, retryNow: false };
}

/**
 * Serializes lock inspection, dead-lock eviction, new-lock creation, and release
 * across concurrent processes and in-process async tasks using a short-lived
 * atomic hard-link mutex `${targetLockPath}.acquire.mutex`.
 */
export async function withAcquireMutex<T>(
  targetLockPath: string,
  fn: () => Promise<T> | T,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): Promise<T> {
  const acquireMutexPath = `${path.resolve(targetLockPath)}.acquire.mutex`;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_MUTEX_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? DEFAULT_MUTEX_POLL_MS;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const mutexId = crypto.randomUUID();
    const step = tryAcquireMutexStep(acquireMutexPath, mutexId);
    if (step.acquired) {
      try {
        return await fn();
      } finally {
        ACTIVE_IN_PROCESS_MUTEXES.delete(acquireMutexPath);
        unlinkIfOwnedByInodeAndId(acquireMutexPath, step.ino, mutexId);
      }
    }

    if (step.retryNow) {
      continue;
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for acquire mutex (${acquireMutexPath}).`,
      );
    }
    await sleepAsyncMs(pollMs);
  }
}

/**
 * Synchronous variant of `withAcquireMutex` for `process.on('exit')` cleanup.
 */
export function withAcquireMutexSync<T>(
  targetLockPath: string,
  fn: () => T,
  opts: { timeoutMs?: number; pollMs?: number } = {},
): T {
  const acquireMutexPath = `${path.resolve(targetLockPath)}.acquire.mutex`;
  // During synchronous process shutdown, if the current thread already holds this
  // in-process mutex, run directly without spinning on our own single-threaded lock.
  if (ACTIVE_IN_PROCESS_MUTEXES.has(acquireMutexPath)) {
    return fn();
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_MUTEX_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? DEFAULT_MUTEX_POLL_MS;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const mutexId = crypto.randomUUID();
    const step = tryAcquireMutexStep(acquireMutexPath, mutexId);
    if (step.acquired) {
      try {
        return fn();
      } finally {
        ACTIVE_IN_PROCESS_MUTEXES.delete(acquireMutexPath);
        unlinkIfOwnedByInodeAndId(acquireMutexPath, step.ino, mutexId);
      }
    }

    if (step.retryNow) {
      continue;
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for acquire mutex (${acquireMutexPath}).`,
      );
    }
    sleepSyncMs(pollMs);
  }
}

export async function acquireExclusiveFileLock(
  targetLockPath: string,
  opts: AcquireExclusiveFileLockOptions,
): Promise<AcquireExclusiveFileLockResult> {
  const resolvedLockPath = path.resolve(targetLockPath);
  const waitTimeoutMs = Math.max(0, opts.waitTimeoutMs ?? 0);
  const pollMs = Math.max(5, opts.pollMs ?? 50);
  const mutexTimeoutMs = opts.mutexTimeoutMs ?? DEFAULT_MUTEX_TIMEOUT_MS;
  const lockId = opts.lockId?.trim() || crypto.randomUUID();
  const deadline = Date.now() + waitTimeoutMs;

  const tryAcquireOnceInMutex = async (): Promise<
    | { status: 'acquired'; handle: ExclusiveFileLockHandle }
    | {
        status: 'busy';
        reason: 'live_holder' | 'corrupt_unexpired' | 'invalid_lock';
        holderPid: number | null;
      }
  > => {
    return await withAcquireMutex(
      resolvedLockPath,
      async () => {
        const current = inspectLockFile(resolvedLockPath);
        if (current.state === 'invalid') {
          return {
            status: 'busy',
            reason: 'invalid_lock',
            holderPid: null,
          };
        }

        if (current.state === 'valid') {
          if (current.pid === process.pid || isPidAlive(current.pid)) {
            return {
              status: 'busy',
              reason: 'live_holder',
              holderPid: current.pid,
            };
          }

          await opts.onBeforeEvictDeadLock?.();

          const recheck = inspectLockFile(resolvedLockPath);
          if (recheck.state === 'invalid') {
            return {
              status: 'busy',
              reason: 'invalid_lock',
              holderPid: null,
            };
          }
          if (
            recheck.state === 'valid' &&
            recheck.ino === current.ino &&
            recheck.lockId === current.lockId &&
            !isPidAlive(recheck.pid)
          ) {
            fs.unlinkSync(resolvedLockPath);
          } else if (recheck.state !== 'missing') {
            return {
              status: 'busy',
              reason: 'live_holder',
              holderPid: recheck.pid,
            };
          }
        } else if (current.state === 'corrupt') {
          if (Date.now() - current.lstat.mtimeMs <= opts.corruptGraceMs) {
            return {
              status: 'busy',
              reason: 'corrupt_unexpired',
              holderPid: null,
            };
          }

          await opts.onBeforeEvictDeadLock?.();

          const recheck = inspectLockFile(resolvedLockPath);
          if (
            recheck.state === 'corrupt' &&
            recheck.ino === current.ino
          ) {
            fs.unlinkSync(resolvedLockPath);
          } else if (recheck.state !== 'missing') {
            return {
              status: 'busy',
              reason:
                recheck.state === 'valid' ? 'live_holder' : 'invalid_lock',
              holderPid: recheck.state === 'valid' ? recheck.pid : null,
            };
          }
        }

        const published = publishLockFileAtomic(resolvedLockPath, {
          ...(opts.payload ?? {}),
          lockId,
          pid: process.pid,
          createdAt: Date.now(),
        });

        if (!published.ok || !verifyLinkMatchesInode(resolvedLockPath, published.ino)) {
          const post = inspectLockFile(resolvedLockPath);
          return {
            status: 'busy',
            reason:
              post.state === 'invalid'
                ? 'invalid_lock'
                : post.state === 'corrupt'
                  ? 'corrupt_unexpired'
                  : 'live_holder',
            holderPid: post.state === 'valid' ? post.pid : null,
          };
        }

        let released = false;
        const handle: ExclusiveFileLockHandle = {
          lockPath: resolvedLockPath,
          lockId,
          ino: published.ino,
          async release(): Promise<void> {
            if (released) return;
            released = true;
            await withAcquireMutex(
              resolvedLockPath,
              () => {
                unlinkIfOwnedByInodeAndId(resolvedLockPath, published.ino, lockId);
              },
              { timeoutMs: mutexTimeoutMs },
            ).catch(() => {
              unlinkIfOwnedByInodeAndId(resolvedLockPath, published.ino, lockId);
            });
          },
          releaseSync(): void {
            if (released) return;
            released = true;
            try {
              withAcquireMutexSync(
                resolvedLockPath,
                () => {
                  unlinkIfOwnedByInodeAndId(resolvedLockPath, published.ino, lockId);
                },
                { timeoutMs: mutexTimeoutMs },
              );
            } catch {
              unlinkIfOwnedByInodeAndId(resolvedLockPath, published.ino, lockId);
            }
          },
        };

        return { status: 'acquired', handle };
      },
      { timeoutMs: mutexTimeoutMs },
    );
  };

  while (true) {
    const attempt = await tryAcquireOnceInMutex();
    if (attempt.status === 'acquired') {
      return { acquired: true, handle: attempt.handle };
    }
    if (attempt.reason === 'invalid_lock') {
      return {
        acquired: false,
        reason: 'invalid_lock',
        holderPid: null,
      };
    }
    if (waitTimeoutMs === 0) {
      return {
        acquired: false,
        reason: attempt.reason,
        holderPid: attempt.holderPid,
      };
    }
    if (Date.now() >= deadline) {
      return {
        acquired: false,
        reason: 'timeout',
        holderPid: attempt.holderPid,
      };
    }
    await sleepAsyncMs(pollMs);
  }
}
