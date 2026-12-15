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
  onAfterDoorwayEnterSync?: () => void;
  onBeforeDoorwayExitSync?: () => void;
  onBeforeMirrorReleaseSync?: () => void;
  onBeforeTicketReleaseSync?: () => void;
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

const DEFAULT_DOORWAY_FENCE_TIMEOUT_MS = 15_000;
const TICKET_FILE_RE = /^ticket-(\d{24})-(.+)\.json$/;
const ENTER_FILE_RE = /^enter-(.+)\.json$/;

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

export function getCurrentProcessStartToken(pid = process.pid): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform !== 'linux') return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParenIdx = raw.lastIndexOf(')');
    if (closeParenIdx === -1) return null;
    const afterComm = raw.slice(closeParenIdx + 1).trim();
    if (!afterComm) return null;
    const fields = afterComm.split(/\s+/);
    const startTime = fields[19];
    return typeof startTime === 'string' && startTime.length > 0
      ? startTime
      : null;
  } catch {
    return null;
  }
}

export function isProcessInstanceAlive(
  pid: number,
  expectedStartToken?: string | null,
): boolean {
  if (!isPidAlive(pid)) return false;
  if (
    typeof expectedStartToken === 'string' &&
    expectedStartToken.length > 0
  ) {
    const actual = getCurrentProcessStartToken(pid);
    if (actual !== null && actual !== expectedStartToken) {
      return false;
    }
  }
  return true;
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

function writeAtomicJsonSync(
  dirPath: string,
  targetFileName: string,
  payloadObj: Record<string, unknown>,
): { filePath: string; ino: number } {
  const finalPath = path.join(dirPath, targetFileName);
  const tmpPath = path.join(dirPath, `.tmp-${crypto.randomUUID()}`);
  const buf = Buffer.from(`${JSON.stringify(payloadObj)}\n`, 'utf8');
  let tmpCreated = false;

  try {
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    tmpCreated = true;
    try {
      let offset = 0;
      while (offset < buf.length) {
        offset += fs.writeSync(fd, buf, offset, buf.length - offset);
      }
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, finalPath);
    tmpCreated = false;
    return {
      filePath: finalPath,
      ino: fs.lstatSync(finalPath).ino,
    };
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

function safeUnlinkOwnFile(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw err;
    }
  }
}

function unlinkIfNonSymlinkFile(filePath: string): void {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return;
    }
    fs.unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw err;
    }
  }
}

type LockDirJsonReadResult =
  | { status: 'missing' }
  | { status: 'invalid_type' }
  | { status: 'corrupt' }
  | {
      status: 'parsed';
      pid: number;
      procStartToken: string | null;
      payload: Record<string, unknown>;
    };

function readLockDirJsonFile(filePath: string): LockDirJsonReadResult {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { status: 'missing' };
    }
    throw err;
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    return { status: 'invalid_type' };
  }

  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { status: 'missing' };
    }
    return { status: 'corrupt' };
  }

  if (!raw.trim()) {
    return { status: 'corrupt' };
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { status: 'corrupt' };
    }
    if (
      typeof parsed.pid !== 'number' ||
      !Number.isInteger(parsed.pid) ||
      parsed.pid <= 0
    ) {
      return { status: 'corrupt' };
    }
    const procStartToken =
      typeof parsed.procStartToken === 'string' &&
      parsed.procStartToken.length > 0
        ? parsed.procStartToken
        : null;
    return {
      status: 'parsed',
      pid: parsed.pid,
      procStartToken,
      payload: parsed,
    };
  } catch {
    return { status: 'corrupt' };
  }
}

interface LiveBakeryTicket {
  filePath: string;
  num: bigint;
  numStr: string;
  lockId: string;
  pid: number;
  procStartToken: string | null;
}

function compareBakeryTickets(
  a: Pick<LiveBakeryTicket, 'num' | 'lockId'>,
  b: Pick<LiveBakeryTicket, 'num' | 'lockId'>,
): number {
  if (a.num < b.num) return -1;
  if (a.num > b.num) return 1;
  return a.lockId.localeCompare(b.lockId);
}

export function inspectExclusiveLockState(
  lockPath: string,
  corruptGraceMs: number,
): { locked: boolean; holderPid: number | null; lockId: string | null } {
  const resolvedLockPath = path.resolve(lockPath);
  const lockDir = `${resolvedLockPath}.d`;

  try {
    const st = fs.lstatSync(resolvedLockPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { locked: true, holderPid: null, lockId: null };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      return { locked: true, holderPid: null, lockId: null };
    }
  }

  let dirExists = false;
  try {
    const dirSt = fs.lstatSync(lockDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return { locked: true, holderPid: null, lockId: null };
    }
    dirExists = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      return { locked: true, holderPid: null, lockId: null };
    }
  }

  if (dirExists) {
    try {
      const entries = fs.readdirSync(lockDir);
      const liveTickets: LiveBakeryTicket[] = [];
      const liveEnters: Array<{ claimId: string; pid: number }> = [];

      for (const entryName of entries) {
        const ticketMatch = TICKET_FILE_RE.exec(entryName);
        if (ticketMatch) {
          const filePath = path.join(lockDir, entryName);
          const entry = readLockDirJsonFile(filePath);
          if (entry.status !== 'parsed') {
            continue;
          }
          if (!isProcessInstanceAlive(entry.pid, entry.procStartToken)) {
            continue;
          }
          const ticketLockId =
            typeof entry.payload.lockId === 'string' &&
            entry.payload.lockId.trim()
              ? entry.payload.lockId.trim()
              : ticketMatch[2]!;
          liveTickets.push({
            filePath,
            num: BigInt(ticketMatch[1]!),
            numStr: ticketMatch[1]!,
            lockId: ticketLockId,
            pid: entry.pid,
            procStartToken: entry.procStartToken,
          });
          continue;
        }

        const enterMatch = ENTER_FILE_RE.exec(entryName);
        if (enterMatch) {
          const filePath = path.join(lockDir, entryName);
          const entry = readLockDirJsonFile(filePath);
          if (entry.status !== 'parsed') {
            continue;
          }
          if (!isProcessInstanceAlive(entry.pid, entry.procStartToken)) {
            continue;
          }
          const claimId =
            typeof entry.payload.claimId === 'string' &&
            entry.payload.claimId.trim()
              ? entry.payload.claimId.trim()
              : enterMatch[1]!;
          liveEnters.push({
            claimId,
            pid: entry.pid,
          });
        }
      }

      if (liveTickets.length > 0) {
        liveTickets.sort(compareBakeryTickets);
        return {
          locked: true,
          holderPid: liveTickets[0]!.pid,
          lockId: liveTickets[0]!.lockId,
        };
      }

      if (liveEnters.length > 0) {
        liveEnters.sort((a, b) => a.claimId.localeCompare(b.claimId));
        return {
          locked: true,
          holderPid: liveEnters[0]!.pid,
          lockId: liveEnters[0]!.claimId,
        };
      }
    } catch {
      return { locked: true, holderPid: null, lockId: null };
    }
  }

  let info: LockInspectionResult;
  try {
    info = inspectLockFile(resolvedLockPath);
  } catch {
    return { locked: true, holderPid: null, lockId: null };
  }

  if (info.state === 'missing') {
    return { locked: false, holderPid: null, lockId: null };
  }
  if (info.state === 'invalid') {
    return { locked: true, holderPid: null, lockId: null };
  }
  if (info.state === 'corrupt') {
    if (Date.now() - info.lstat.mtimeMs <= corruptGraceMs) {
      return { locked: true, holderPid: null, lockId: info.lockId };
    }
    return { locked: false, holderPid: null, lockId: null };
  }

  if (info.payload.managedBy === 'bakery-v2') {
    return { locked: false, holderPid: null, lockId: null };
  }

  const procStartToken =
    typeof info.payload.procStartToken === 'string'
      ? info.payload.procStartToken
      : null;
  if (isProcessInstanceAlive(info.pid, procStartToken)) {
    return { locked: true, holderPid: info.pid, lockId: info.lockId };
  }
  return { locked: false, holderPid: null, lockId: null };
}

export async function acquireExclusiveFileLock(
  targetLockPath: string,
  opts: AcquireExclusiveFileLockOptions,
): Promise<AcquireExclusiveFileLockResult> {
  const resolvedLockPath = path.resolve(targetLockPath);
  const lockDir = `${resolvedLockPath}.d`;

  // Symlink & directory guard on target mirror path before touching lockDir
  try {
    const st = fs.lstatSync(resolvedLockPath);
    if (st.isSymbolicLink() || st.isDirectory() || !st.isFile()) {
      return { acquired: false, reason: 'invalid_lock', holderPid: null };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw err;
    }
  }

  // Ensure lockDir is neither a symlink nor a non-directory file
  try {
    const preDirSt = fs.lstatSync(lockDir);
    if (preDirSt.isSymbolicLink() || !preDirSt.isDirectory()) {
      return { acquired: false, reason: 'invalid_lock', holderPid: null };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      throw err;
    }
  }

  fs.mkdirSync(path.dirname(resolvedLockPath), { recursive: true });
  try {
    fs.mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') {
      throw err;
    }
  }

  const dirSt = fs.lstatSync(lockDir);
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    return { acquired: false, reason: 'invalid_lock', holderPid: null };
  }

  const claimId = `${process.pid}-${crypto.randomUUID()}`;
  const myStartToken = getCurrentProcessStartToken();
  const enterFileName = `enter-${claimId}.json`;
  const enterPath = path.join(lockDir, enterFileName);
  let ticketFileName = '';
  let ticketPath = '';
  let num24 = '';

  // Synchronous Lamport Doorway (Phases 1-3, zero awaits)
  try {
    // Phase 1: Announce doorway entry
    writeAtomicJsonSync(lockDir, enterFileName, {
      claimId,
      pid: process.pid,
      procStartToken: myStartToken,
      createdAt: Date.now(),
    });
    opts.onAfterDoorwayEnterSync?.();

    // Phase 2: Choose strictly monotonic ticket number
    let maxNum = 0n;
    for (const entryName of fs.readdirSync(lockDir)) {
      const m = TICKET_FILE_RE.exec(entryName);
      if (m) {
        const parsedNum = BigInt(m[1]!);
        if (parsedNum > maxNum) {
          maxNum = parsedNum;
        }
      }
    }
    const baseNum = BigInt(Math.max(0, Date.now())) * 1_000_000n;
    const myNum = maxNum >= baseNum ? maxNum + 1n : baseNum;
    num24 = myNum.toString().padStart(24, '0');
    ticketFileName = `ticket-${num24}-${claimId}.json`;
    ticketPath = path.join(lockDir, ticketFileName);

    writeAtomicJsonSync(lockDir, ticketFileName, {
      ...(opts.payload ?? {}),
      lockId: claimId,
      num: num24,
      pid: process.pid,
      procStartToken: myStartToken,
      createdAt: Date.now(),
      managedBy: 'bakery-v2',
    });
    opts.onBeforeDoorwayExitSync?.();

    // Phase 3: Exit doorway
    safeUnlinkOwnFile(enterPath);
  } catch (err) {
    try {
      safeUnlinkOwnFile(enterPath);
    } catch {
      // ignore cleanup failure
    }
    if (ticketPath) {
      try {
        safeUnlinkOwnFile(ticketPath);
      } catch {
        // ignore cleanup failure
      }
    }
    throw err;
  }

  // Phases 4a-4b: Async doorway fence, precedence arbitration, and sole-owner mirror publication
  try {
    // Phase 4a: Mandatory async doorway fence (even when waitTimeoutMs === 0)
    const snapshotEnters = fs
      .readdirSync(lockDir)
      .filter(
        (name) =>
          ENTER_FILE_RE.test(name) && name !== enterFileName,
      );
    const fenceDeadline =
      Date.now() +
      Math.max(opts.mutexTimeoutMs ?? DEFAULT_DOORWAY_FENCE_TIMEOUT_MS, DEFAULT_DOORWAY_FENCE_TIMEOUT_MS);

    for (const otherEnterName of snapshotEnters) {
      const otherEnterPath = path.join(lockDir, otherEnterName);
      while (true) {
        const entry = readLockDirJsonFile(otherEnterPath);
        if (
          entry.status === 'missing' ||
          entry.status === 'invalid_type' ||
          entry.status === 'corrupt' ||
          !isProcessInstanceAlive(entry.pid, entry.procStartToken)
        ) {
          break;
        }
        if (Date.now() >= fenceDeadline) {
          safeUnlinkOwnFile(ticketPath);
          return {
            acquired: false,
            reason: 'timeout',
            holderPid: entry.pid,
          };
        }
        await sleepAsyncMs(2);
      }
    }

    // Phase 4b: Precedence arbitration & sole-owner mirror publication
    const waitTimeoutMs = Math.max(0, opts.waitTimeoutMs ?? 0);
    const pollMs = Math.max(2, opts.pollMs ?? 15);
    const deadline = Date.now() + waitTimeoutMs;

    while (true) {
      // 1. Verify target mirror path is not symlink/directory
      try {
        const lockSt = fs.lstatSync(resolvedLockPath);
        if (lockSt.isSymbolicLink() || lockSt.isDirectory() || !lockSt.isFile()) {
          safeUnlinkOwnFile(ticketPath);
          return { acquired: false, reason: 'invalid_lock', holderPid: null };
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
          throw err;
        }
      }

      // 2. Scan lockDir for live/dead tickets and dead enters
      const loopDirSt = fs.lstatSync(lockDir);
      if (loopDirSt.isSymbolicLink() || !loopDirSt.isDirectory()) {
        safeUnlinkOwnFile(ticketPath);
        return { acquired: false, reason: 'invalid_lock', holderPid: null };
      }

      const liveTickets: LiveBakeryTicket[] = [];
      const deadTicketPaths: string[] = [];
      const deadEnterPaths: string[] = [];

      for (const entryName of fs.readdirSync(lockDir)) {
        const ticketMatch = TICKET_FILE_RE.exec(entryName);
        if (ticketMatch) {
          const filePath = path.join(lockDir, entryName);
          const entry = readLockDirJsonFile(filePath);
          if (entry.status === 'missing' || entry.status === 'invalid_type') {
            continue;
          }
          if (
            entry.status === 'corrupt' ||
            !isProcessInstanceAlive(entry.pid, entry.procStartToken)
          ) {
            deadTicketPaths.push(filePath);
            continue;
          }
          const ticketLockId =
            typeof entry.payload.lockId === 'string' &&
            entry.payload.lockId.trim()
              ? entry.payload.lockId.trim()
              : ticketMatch[2]!;
          liveTickets.push({
            filePath,
            num: BigInt(ticketMatch[1]!),
            numStr: ticketMatch[1]!,
            lockId: ticketLockId,
            pid: entry.pid,
            procStartToken: entry.procStartToken,
          });
          continue;
        }

        if (ENTER_FILE_RE.test(entryName)) {
          const filePath = path.join(lockDir, entryName);
          const entry = readLockDirJsonFile(filePath);
          if (entry.status === 'missing' || entry.status === 'invalid_type') {
            continue;
          }
          if (
            entry.status === 'corrupt' ||
            !isProcessInstanceAlive(entry.pid, entry.procStartToken)
          ) {
            deadEnterPaths.push(filePath);
          }
        }
      }

      // 3. Sort liveTickets ascending & verify own ticket is present
      liveTickets.sort(compareBakeryTickets);
      if (!liveTickets.some((t) => t.lockId === claimId)) {
        throw new Error(
          `Own Bakery lock ticket disappeared during arbitration (${ticketPath}).`,
        );
      }

      // 4. Yield if another live contender holds precedence
      if (liveTickets[0]!.lockId !== claimId) {
        if (waitTimeoutMs === 0) {
          safeUnlinkOwnFile(ticketPath);
          return {
            acquired: false,
            reason: 'live_holder',
            holderPid: liveTickets[0]!.pid,
          };
        }
        if (Date.now() >= deadline) {
          safeUnlinkOwnFile(ticketPath);
          return {
            acquired: false,
            reason: 'timeout',
            holderPid: liveTickets[0]!.pid,
          };
        }
        await sleepAsyncMs(pollMs);
        continue;
      }

      // 5. Sole Bakery leader: inspect mirror path & legacy artifacts
      const leg = inspectLockFile(resolvedLockPath);
      if (leg.state === 'invalid') {
        safeUnlinkOwnFile(ticketPath);
        return { acquired: false, reason: 'invalid_lock', holderPid: null };
      }

      if (
        leg.state === 'corrupt' &&
        Date.now() - leg.lstat.mtimeMs <= opts.corruptGraceMs
      ) {
        if (waitTimeoutMs === 0 || Date.now() >= deadline) {
          safeUnlinkOwnFile(ticketPath);
          return {
            acquired: false,
            reason: waitTimeoutMs === 0 ? 'corrupt_unexpired' : 'timeout',
            holderPid: null,
          };
        }
        await sleepAsyncMs(pollMs);
        continue;
      }

      if (
        leg.state === 'valid' &&
        leg.payload.managedBy !== 'bakery-v2' &&
        isProcessInstanceAlive(
          leg.pid,
          typeof leg.payload.procStartToken === 'string'
            ? leg.payload.procStartToken
            : null,
        )
      ) {
        if (waitTimeoutMs === 0 || Date.now() >= deadline) {
          safeUnlinkOwnFile(ticketPath);
          return {
            acquired: false,
            reason: waitTimeoutMs === 0 ? 'live_holder' : 'timeout',
            holderPid: leg.pid,
          };
        }
        await sleepAsyncMs(pollMs);
        continue;
      }

      const legacyMutexFiles: string[] = [];
      for (const legacyPath of [
        `${resolvedLockPath}.acquire.mutex`,
        `${resolvedLockPath}.acquire.mutex.reclaim`,
      ]) {
        try {
          const legacySt = fs.lstatSync(legacyPath);
          if (!legacySt.isSymbolicLink() && legacySt.isFile()) {
            legacyMutexFiles.push(legacyPath);
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
            throw err;
          }
        }
      }

      const hasDeadArtifacts =
        deadTicketPaths.length > 0 ||
        deadEnterPaths.length > 0 ||
        leg.state === 'valid' ||
        leg.state === 'corrupt' ||
        legacyMutexFiles.length > 0;

      if (hasDeadArtifacts) {
        await opts.onBeforeEvictDeadLock?.();
      }

      for (const p of deadTicketPaths) {
        unlinkIfNonSymlinkFile(p);
      }
      for (const p of deadEnterPaths) {
        unlinkIfNonSymlinkFile(p);
      }
      for (const p of legacyMutexFiles) {
        unlinkIfNonSymlinkFile(p);
      }

      // Re-verify resolvedLockPath is not symlink/directory before atomic mirror write
      try {
        const preMirrorSt = fs.lstatSync(resolvedLockPath);
        if (
          preMirrorSt.isSymbolicLink() ||
          preMirrorSt.isDirectory() ||
          !preMirrorSt.isFile()
        ) {
          safeUnlinkOwnFile(ticketPath);
          return { acquired: false, reason: 'invalid_lock', holderPid: null };
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
          throw err;
        }
      }

      const mirror = writeAtomicJsonSync(
        path.dirname(resolvedLockPath),
        path.basename(resolvedLockPath),
        {
          ...(opts.payload ?? {}),
          lockId: claimId,
          num: num24,
          pid: process.pid,
          procStartToken: myStartToken,
          createdAt: Date.now(),
          managedBy: 'bakery-v2',
        },
      );
      const mirrorIno = mirror.ino;

      let released = false;
      const releaseSync = (): void => {
        if (released) return;
        released = true;
        try {
          opts.onBeforeMirrorReleaseSync?.();
        } finally {
          try {
            const cur = inspectLockFile(resolvedLockPath);
            if (
              cur.state === 'valid' &&
              cur.ino === mirrorIno &&
              cur.lockId === claimId
            ) {
              safeUnlinkOwnFile(resolvedLockPath);
            }
          } finally {
            try {
              opts.onBeforeTicketReleaseSync?.();
            } finally {
              safeUnlinkOwnFile(ticketPath);
            }
          }
        }
      };

      const handle: ExclusiveFileLockHandle = {
        lockPath: resolvedLockPath,
        lockId: claimId,
        ino: mirrorIno,
        async release(): Promise<void> {
          releaseSync();
        },
        releaseSync,
      };

      return { acquired: true, handle };
    }
  } catch (err) {
    try {
      safeUnlinkOwnFile(ticketPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

