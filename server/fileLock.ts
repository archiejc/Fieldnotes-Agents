import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface FileLockPayload { lockId: string; pid: number; createdAt: number | string; [key: string]: unknown }
export type LockInspectionResult =
  | { state: 'missing' }
  | { state: 'invalid'; lstat: fs.Stats }
  | { state: 'corrupt'; lstat: fs.Stats; ino: number; lockId: string | null; pid: null }
  | { state: 'valid'; lstat: fs.Stats; ino: number; lockId: string | null; pid: number; payload: Record<string, unknown> };
export interface ExclusiveFileLockHandle { lockPath: string; lockId: string; ino: number; release(): Promise<void>; releaseSync(): void }
export interface AcquireExclusiveFileLockOptions {
  lockId?: string;
  payload?: Record<string, unknown>;
  corruptGraceMs: number;
  waitTimeoutMs?: number;
  pollMs?: number;
  mutexTimeoutMs?: number;
  onBeforeEvictDeadLock?: () => Promise<void> | void;
  onAfterDoorwayEnterSync?: () => void;
  onBeforeDoorwayExitSync?: () => void;
  onBeforeMirrorReleaseSync?: () => void;
  onBeforeTicketReleaseSync?: () => void;
}
export type AcquireExclusiveFileLockResult =
  | { acquired: true; handle: ExclusiveFileLockHandle }
  | { acquired: false; reason: 'live_holder' | 'corrupt_unexpired' | 'invalid_lock' | 'timeout'; holderPid: number | null };

const DOORWAY_FENCE_TIMEOUT_MS = 15_000;
const TICKET_RE = /^ticket-(\d{24})-(.+)\.json$/;
const ENTER_RE = /^enter-(.+)\.json$/;
const errCode = (e: unknown): string | undefined => (e as NodeJS.ErrnoException | null)?.code;
const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, Math.max(1, ms)));
const trimOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const tryUnlink = (p: string): void => { try { fs.unlinkSync(p); } catch { /* ignore */ } };

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errCode(e) === 'EPERM';
  }
}

export function getCurrentProcessStartToken(pid = process.pid): string | null {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform !== 'linux') return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const idx = raw.lastIndexOf(')');
    return idx === -1 ? null : strOrNull(raw.slice(idx + 1).trim().split(/\s+/)[19]);
  } catch { return null; }
}

export function isProcessInstanceAlive(pid: number, expectedStartToken?: string | null): boolean {
  if (!isPidAlive(pid)) return false;
  if (typeof expectedStartToken === 'string' && expectedStartToken.length > 0) {
    const actual = getCurrentProcessStartToken(pid);
    if (actual !== null && actual !== expectedStartToken) return false;
  }
  return true;
}

function lstatOrMissing(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (e) {
    if (errCode(e) === 'ENOENT') return null;
    throw e;
  }
}
const isInvalidType = (p: string, kind: 'file' | 'dir'): boolean => {
  const st = lstatOrMissing(p);
  return Boolean(st && (st.isSymbolicLink() || (kind === 'file' ? st.isDirectory() || !st.isFile() : !st.isDirectory())));
};
const writeFullSync = (fd: number, buf: Buffer): void => {
  for (let off = 0; off < buf.length; ) off += fs.writeSync(fd, buf, off, buf.length - off);
};
const safeUnlink = (p: string, onlyRegular = false): void => {
  try {
    if (onlyRegular) {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || !st.isFile()) return;
    }
    fs.unlinkSync(p);
  } catch (e) { if (errCode(e) !== 'ENOENT') throw e; }
};

export function inspectLockFile(lockPath: string): LockInspectionResult {
  const lstat = lstatOrMissing(lockPath);
  if (!lstat) return { state: 'missing' };
  if (lstat.isSymbolicLink() || !lstat.isFile()) return { state: 'invalid', lstat };
  const corrupt = (lockId: string | null = null): LockInspectionResult => ({ state: 'corrupt', lstat, ino: lstat.ino, lockId, pid: null });
  let raw = '';
  try { raw = fs.readFileSync(lockPath, 'utf8'); } catch (e) { return errCode(e) === 'ENOENT' ? { state: 'missing' } : corrupt(); }
  if (!raw.trim()) return corrupt();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return corrupt();
    const lockId = trimOrNull(parsed.lockId);
    const pid = typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
    return pid === null ? corrupt(lockId) : { state: 'valid', lstat, ino: lstat.ino, lockId, pid, payload: parsed };
  } catch { return corrupt(); }
}

/** Publishes a lock file without a 0-byte window via temp write + fsync + hard-link (wx fallback). */
export function publishLockFileAtomic(
  destPath: string,
  payloadObj: Record<string, unknown>,
): { ok: true; ino: number } | { ok: false; reason: 'exists' } {
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(destPath)}.tmp.${process.pid}.${crypto.randomUUID()}`);
  const buf = Buffer.from(`${JSON.stringify(payloadObj)}\n`, 'utf8');
  let tmpCreated = false;
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    tmpCreated = true;
    let tmpIno = 0;
    try {
      writeFullSync(fd, buf);
      fs.fsyncSync(fd);
      tmpIno = fs.fstatSync(fd).ino;
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(tmpPath, destPath);
      return { ok: true, ino: tmpIno };
    } catch (e) {
      const code = errCode(e);
      if (code === 'EEXIST') return { ok: false, reason: 'exists' };
      if (code !== 'EXDEV' && code !== 'EPERM' && code !== 'ENOSYS') throw e;
      let wxFd: number | null = null;
      try {
        wxFd = fs.openSync(destPath, 'wx', 0o600);
        writeFullSync(wxFd, buf);
        fs.fsyncSync(wxFd);
        return { ok: true, ino: fs.fstatSync(wxFd).ino };
      } catch (wxErr) {
        if (errCode(wxErr) === 'EEXIST') return { ok: false, reason: 'exists' };
        throw wxErr;
      } finally { if (wxFd !== null) { try { fs.closeSync(wxFd); } catch { /* ignore */ } } }
    }
  } finally { if (tmpCreated) tryUnlink(tmpPath); }
}

function writeAtomicJsonSync(dir: string, fileName: string, payloadObj: Record<string, unknown>): { filePath: string; ino: number } {
  const finalPath = path.join(dir, fileName);
  const tmpPath = path.join(dir, `.tmp-${crypto.randomUUID()}`);
  const buf = Buffer.from(`${JSON.stringify(payloadObj)}\n`, 'utf8');
  let created = false;
  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    created = true;
    try {
      writeFullSync(fd, buf);
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, finalPath);
    created = false;
    return { filePath: finalPath, ino: fs.lstatSync(finalPath).ino };
  } finally { if (created) tryUnlink(tmpPath); }
}

interface LiveTicket { filePath: string; num: bigint; numStr: string; lockId: string; pid: number; procStartToken: string | null }
const cmpTicket = (a: LiveTicket, b: LiveTicket) => (a.num < b.num ? -1 : a.num > b.num ? 1 : a.lockId.localeCompare(b.lockId));

function scanBakeryLockDir(lockDir: string) {
  const liveTickets: LiveTicket[] = [];
  const liveEnters: Array<{ claimId: string; pid: number }> = [];
  const deadTicketPaths: string[] = [];
  const deadEnterPaths: string[] = [];
  for (const name of fs.readdirSync(lockDir)) {
    const tm = TICKET_RE.exec(name);
    const em = tm ? null : ENTER_RE.exec(name);
    if (!tm && !em) continue;
    const filePath = path.join(lockDir, name);
    const info = inspectLockFile(filePath);
    if (info.state === 'missing' || info.state === 'invalid') continue;
    const tok = info.state === 'valid' ? strOrNull(info.payload.procStartToken) : null;
    if (info.state === 'corrupt' || !isProcessInstanceAlive(info.pid, tok)) {
      (tm ? deadTicketPaths : deadEnterPaths).push(filePath);
    } else if (tm) {
      liveTickets.push({ filePath, num: BigInt(tm[1]!), numStr: tm[1]!, lockId: info.lockId ?? tm[2]!, pid: info.pid, procStartToken: tok });
    } else {
      liveEnters.push({ claimId: trimOrNull(info.payload.claimId) ?? em![1]!, pid: info.pid });
    }
  }
  liveTickets.sort(cmpTicket);
  liveEnters.sort((a, b) => a.claimId.localeCompare(b.claimId));
  return { liveTickets, liveEnters, deadTicketPaths, deadEnterPaths };
}

export function inspectExclusiveLockState(
  lockPath: string,
  corruptGraceMs: number,
): { locked: boolean; holderPid: number | null; lockId: string | null } {
  const resolved = path.resolve(lockPath);
  const lockDir = `${resolved}.d`;
  try {
    if (isInvalidType(resolved, 'file')) return { locked: true, holderPid: null, lockId: null };
    const dirSt = lstatOrMissing(lockDir);
    if (dirSt) {
      if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return { locked: true, holderPid: null, lockId: null };
      const { liveTickets, liveEnters } = scanBakeryLockDir(lockDir);
      if (liveTickets.length) return { locked: true, holderPid: liveTickets[0]!.pid, lockId: liveTickets[0]!.lockId };
      if (liveEnters.length) return { locked: true, holderPid: liveEnters[0]!.pid, lockId: liveEnters[0]!.claimId };
    }
    const info = inspectLockFile(resolved);
    if (info.state === 'missing') return { locked: false, holderPid: null, lockId: null };
    if (info.state === 'invalid') return { locked: true, holderPid: null, lockId: null };
    if (info.state === 'corrupt') {
      return Date.now() - info.lstat.mtimeMs <= corruptGraceMs
        ? { locked: true, holderPid: null, lockId: info.lockId }
        : { locked: false, holderPid: null, lockId: null };
    }
    if (info.payload.managedBy === 'bakery-v2') return { locked: false, holderPid: null, lockId: null };
    return isProcessInstanceAlive(info.pid, strOrNull(info.payload.procStartToken))
      ? { locked: true, holderPid: info.pid, lockId: info.lockId }
      : { locked: false, holderPid: null, lockId: null };
  } catch { return { locked: true, holderPid: null, lockId: null }; }
}

export async function acquireExclusiveFileLock(
  targetLockPath: string,
  opts: AcquireExclusiveFileLockOptions,
): Promise<AcquireExclusiveFileLockResult> {
  const resolved = path.resolve(targetLockPath);
  const lockDir = `${resolved}.d`;
  const fail = (reason: 'live_holder' | 'corrupt_unexpired' | 'invalid_lock' | 'timeout', holderPid: number | null): AcquireExclusiveFileLockResult =>
    ({ acquired: false, reason, holderPid });
  if (isInvalidType(resolved, 'file') || isInvalidType(lockDir, 'dir')) return fail('invalid_lock', null);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  try { fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 }); } catch (e) { if (errCode(e) !== 'EEXIST') throw e; }
  if (isInvalidType(lockDir, 'dir')) return fail('invalid_lock', null);

  const claimId = `${process.pid}-${crypto.randomUUID()}`;
  const myToken = getCurrentProcessStartToken();
  const enterName = `enter-${claimId}.json`;
  const enterPath = path.join(lockDir, enterName);
  let ticketPath = '';
  let num24 = '';

  // Synchronous Lamport Doorway (Phases 1-3, zero awaits)
  try {
    writeAtomicJsonSync(lockDir, enterName, { claimId, pid: process.pid, procStartToken: myToken, createdAt: Date.now() });
    opts.onAfterDoorwayEnterSync?.();
    let maxNum = 0n;
    for (const name of fs.readdirSync(lockDir)) {
      const m = TICKET_RE.exec(name);
      if (m && BigInt(m[1]!) > maxNum) maxNum = BigInt(m[1]!);
    }
    const baseNum = BigInt(Math.max(0, Date.now())) * 1_000_000n;
    num24 = (maxNum >= baseNum ? maxNum + 1n : baseNum).toString().padStart(24, '0');
    ticketPath = path.join(lockDir, `ticket-${num24}-${claimId}.json`);
    writeAtomicJsonSync(lockDir, `ticket-${num24}-${claimId}.json`, {
      ...(opts.payload ?? {}), lockId: claimId, num: num24, pid: process.pid, procStartToken: myToken, createdAt: Date.now(), managedBy: 'bakery-v2',
    });
    opts.onBeforeDoorwayExitSync?.();
    safeUnlink(enterPath);
  } catch (err) {
    tryUnlink(enterPath);
    if (ticketPath) tryUnlink(ticketPath);
    throw err;
  }

  const abortWith = (reason: 'live_holder' | 'corrupt_unexpired' | 'invalid_lock' | 'timeout', holderPid: number | null) => {
    safeUnlink(ticketPath);
    return fail(reason, holderPid);
  };
  try {
    const otherEnters = fs.readdirSync(lockDir).filter((n) => ENTER_RE.test(n) && n !== enterName);
    const fenceDeadline = Date.now() + Math.max(opts.mutexTimeoutMs ?? DOORWAY_FENCE_TIMEOUT_MS, DOORWAY_FENCE_TIMEOUT_MS);
    for (const name of otherEnters) {
      const p = path.join(lockDir, name);
      for (;;) {
        const info = inspectLockFile(p);
        if (info.state !== 'valid' || !isProcessInstanceAlive(info.pid, strOrNull(info.payload.procStartToken))) break;
        if (Date.now() >= fenceDeadline) return abortWith('timeout', info.pid);
        await sleepMs(2);
      }
    }

    const waitTimeoutMs = Math.max(0, opts.waitTimeoutMs ?? 0);
    const pollMs = Math.max(2, opts.pollMs ?? 15);
    const deadline = Date.now() + waitTimeoutMs;
    for (;;) {
      if (isInvalidType(resolved, 'file') || isInvalidType(lockDir, 'dir')) return abortWith('invalid_lock', null);
      const { liveTickets, deadTicketPaths, deadEnterPaths } = scanBakeryLockDir(lockDir);
      if (!liveTickets.some((t) => t.lockId === claimId)) {
        throw new Error(`Own Bakery lock ticket disappeared during arbitration (${ticketPath}).`);
      }
      if (liveTickets[0]!.lockId !== claimId) {
        if (waitTimeoutMs === 0) return abortWith('live_holder', liveTickets[0]!.pid);
        if (Date.now() >= deadline) return abortWith('timeout', liveTickets[0]!.pid);
        await sleepMs(pollMs);
        continue;
      }

      const leg = inspectLockFile(resolved);
      if (leg.state === 'invalid') return abortWith('invalid_lock', null);
      if (leg.state === 'corrupt' && Date.now() - leg.lstat.mtimeMs <= opts.corruptGraceMs) {
        if (waitTimeoutMs === 0 || Date.now() >= deadline) return abortWith(waitTimeoutMs === 0 ? 'corrupt_unexpired' : 'timeout', null);
        await sleepMs(pollMs);
        continue;
      }
      if (leg.state === 'valid' && leg.payload.managedBy !== 'bakery-v2' && isProcessInstanceAlive(leg.pid, strOrNull(leg.payload.procStartToken))) {
        if (waitTimeoutMs === 0 || Date.now() >= deadline) return abortWith(waitTimeoutMs === 0 ? 'live_holder' : 'timeout', leg.pid);
        await sleepMs(pollMs);
        continue;
      }

      const legacyMutex = [`${resolved}.acquire.mutex`, `${resolved}.acquire.mutex.reclaim`].filter((p) => {
        const st = lstatOrMissing(p);
        return Boolean(st && !st.isSymbolicLink() && st.isFile());
      });
      if (deadTicketPaths.length || deadEnterPaths.length || leg.state === 'valid' || leg.state === 'corrupt' || legacyMutex.length) {
        await opts.onBeforeEvictDeadLock?.();
      }
      for (const p of [...deadTicketPaths, ...deadEnterPaths, ...legacyMutex]) safeUnlink(p, true);

      if (isInvalidType(resolved, 'file')) return abortWith('invalid_lock', null);
      const mirror = writeAtomicJsonSync(path.dirname(resolved), path.basename(resolved), {
        ...(opts.payload ?? {}), lockId: claimId, num: num24, pid: process.pid, procStartToken: myToken, createdAt: Date.now(), managedBy: 'bakery-v2',
      });
      let released = false;
      const releaseSync = (): void => {
        if (released) return;
        released = true;
        try { opts.onBeforeMirrorReleaseSync?.(); } finally {
          try {
            const cur = inspectLockFile(resolved);
            if (cur.state === 'valid' && cur.ino === mirror.ino && cur.lockId === claimId) safeUnlink(resolved);
          } finally {
            try { opts.onBeforeTicketReleaseSync?.(); } finally { safeUnlink(ticketPath); }
          }
        }
      };
      return { acquired: true, handle: { lockPath: resolved, lockId: claimId, ino: mirror.ino, async release() { releaseSync(); }, releaseSync } };
    }
  } catch (err) {
    tryUnlink(ticketPath);
    throw err;
  }
}
