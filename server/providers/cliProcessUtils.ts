import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyEnrichedPathToEnv, resolveCliSpawnTarget } from './cliExecutableResolver';

export const DEFAULT_CLI_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_CLI_EXEC_TIMEOUT_MS = 180_000;
export const CLI_KILL_GRACE_MS = 1_500;
export const MAX_CLI_STDOUT_BYTES = 4 * 1024 * 1024;
export const MAX_CLI_STDERR_BYTES = 1 * 1024 * 1024;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07]*\x07/g;
const USAGE_LINE_RE = /(?:^|\n)\s*usage\s*:/i;
const CLI_ARG_ERROR_RE = /\b(?:unknown\s+command|unrecognized|invalid\s+option|unknown\s+option)\b/i;
const HELP_SECTION_RE = /(?:^|\n)\s*(?:options|commands)\s*:/i;

export function stripProbeAnsi(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, '').replace(/\r\n?/g, '\n');
}

export function isCliUsageOrHelpOutput(text: string): boolean {
  return Boolean(
    text && (USAGE_LINE_RE.test(text) || CLI_ARG_ERROR_RE.test(text) || HELP_SECTION_RE.test(text)),
  );
}

export function isCliArgError(text: string): boolean {
  return CLI_ARG_ERROR_RE.test(text);
}

export interface ParsedJsonAuthSignal {
  parsed: boolean;
  hasExplicitFalse: boolean;
  hasExplicitTrue: boolean;
  authModeHint?: string;
}

export function parseJsonAuthObject(raw: string): ParsedJsonAuthSignal {
  const empty: ParsedJsonAuthSignal = {
    parsed: false,
    hasExplicitFalse: false,
    hasExplicitTrue: false,
  };
  if (!raw.startsWith('{')) return empty;
  try {
    const obj = JSON.parse(raw) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return empty;
    const rec = obj as Record<string, unknown>;
    const flags = [rec.loggedIn, rec.logged_in, rec.authenticated, rec.signedIn, rec.signed_in];
    const methodCandidates = [rec.authMethod, rec.auth_method, rec.authMode, rec.auth_mode];
    const authModeHint = methodCandidates.find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    )?.trim();
    return {
      parsed: true,
      hasExplicitFalse: flags.some((f) => f === false),
      hasExplicitTrue: flags.some((f) => f === true),
      ...(authModeHint ? { authModeHint } : {}),
    };
  } catch {
    return empty;
  }
}

export function extractAcpTextBlock(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const obj = raw as Record<string, unknown>;
  if (typeof obj.text === 'string') return obj.text;
  return obj.content && typeof obj.content === 'object' ? extractAcpTextBlock(obj.content) : '';
}

export function createAcpTextAccumulator(onTextDelta?: (delta: string) => void) {
  let text = '';
  let bytes = 0;
  return {
    getText: () => text,
    handleUpdate(method: string, params: Record<string, unknown>, onOther?: (kind: string, update: Record<string, unknown>) => void) {
      if (method !== 'session/update') return;
      const update = params.update && typeof params.update === 'object' ? (params.update as Record<string, unknown>) : params;
      const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : typeof update.type === 'string' ? update.type : '';
      if (kind === 'agent_message_chunk' || kind === 'message_chunk' || kind === 'text_delta') {
        const chunk = extractAcpTextBlock(update.content ?? update);
        if (!chunk) return;
        if (bytes < MAX_CLI_STDOUT_BYTES) {
          const rem = MAX_CLI_STDOUT_BYTES - bytes;
          const slice = Buffer.byteLength(chunk, 'utf8') > rem ? chunk.slice(0, rem) : chunk;
          text += slice;
          bytes += Buffer.byteLength(slice, 'utf8');
        }
        onTextDelta?.(chunk);
        return;
      }
      onOther?.(kind, update);
    },
  };
}

export async function createIsolatedCliDir(
  prefix: string,
  scratchDir?: string,
  subPrefix = prefix,
): Promise<string> {
  const explicit = scratchDir?.trim();
  if (explicit) {
    const baseDir = path.resolve(explicit);
    await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
    return fs.mkdtemp(path.join(baseDir, subPrefix));
  }
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export function buildIsolatedChildEnv(
  tempDir: string,
  baseEnv?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const source = baseEnv ?? process.env;
  const rawPath = source.PATH !== undefined ? source.PATH : source.Path !== undefined ? source.Path : process.env.PATH;
  const enriched = applyEnrichedPathToEnv(rawPath !== undefined ? { ...source, PATH: rawPath } : source);
  const childEnv: NodeJS.ProcessEnv = { ...enriched, TMPDIR: tempDir };
  delete childEnv.NODE_OPTIONS;
  return childEnv;
}

export function signalChild(child: ChildProcess, signal: NodeJS.Signals, killGroup: boolean): void {
  if (killGroup && process.platform !== 'win32' && typeof child.pid === 'number') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to direct child below.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

export function processGroupAlive(child: ChildProcess): boolean {
  if (typeof child.pid !== 'number') return false;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function terminateChildWithGrace(
  child: ChildProcess,
  graceMs = CLI_KILL_GRACE_MS,
  killGroup = false,
): void {
  const directAlive = child.exitCode === null && child.signalCode === null;
  if (!directAlive && !(killGroup && processGroupAlive(child))) return;
  signalChild(child, 'SIGTERM', killGroup);
  const forceTimer = setTimeout(() => {
    const stillAlive = killGroup
      ? processGroupAlive(child)
      : child.exitCode === null && child.signalCode === null;
    if (stillAlive) signalChild(child, 'SIGKILL', killGroup);
  }, graceMs);
  forceTimer.unref?.();
}

export function appendCappedStderrText(
  current: string,
  chunk: string,
  maxBytes = MAX_CLI_STDERR_BYTES,
): string {
  const next = current + chunk;
  if (Buffer.byteLength(next, 'utf8') <= maxBytes) return next;
  const halfChars = Math.floor(maxBytes / 4);
  return `${next.slice(0, halfChars)}\n...[truncated]...\n${next.slice(-halfChars)}`;
}

export function spawnResolvedCli(
  binOrSpec: string,
  args: string[],
  cwd: string,
  childEnv: NodeJS.ProcessEnv,
  stdio: ['ignore' | 'pipe', 'pipe', 'pipe'],
  extra?: { detached?: boolean },
): ChildProcess {
  const target = resolveCliSpawnTarget(binOrSpec, args, { env: childEnv });
  return spawn(target ? target.command : binOrSpec, target ? target.args : args, {
    cwd,
    env: target?.extraEnv ? { ...childEnv, ...target.extraEnv } : childEnv,
    shell: false,
    stdio: stdio as ['pipe', 'pipe', 'pipe'],
    ...(extra?.detached ? { detached: true } : {}),
  });
}

export function parseAuthProbeInput(stdout: string, stderr: string) {
  const cleanStdout = stripProbeAnsi(stdout ?? '').trim();
  const cleanStderr = stripProbeAnsi(stderr ?? '').trim();
  const combined = [cleanStdout, cleanStderr].filter(Boolean).join('\n').trim();
  const jsonCandidate = cleanStdout.startsWith('{') ? cleanStdout : !cleanStdout && cleanStderr.startsWith('{') ? cleanStderr : '';
  return { cleanStdout, cleanStderr, combined, jsonSignal: jsonCandidate ? parseJsonAuthObject(jsonCandidate) : null };
}

export interface ManagedCliExecInput {
  executablePath: string;
  args: string[];
  cwd?: string;
  stdinText?: string;
  timeoutMs?: number;
  killGraceMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  onStdoutLine?: (line: string) => void;
  /** Keep head+tail stderr bytes via Buffer slicing when truncated. */
  tempPrefix?: string;
}

export interface ManagedCliExecResult {
  ok: boolean;
  code: number | null;
  signalCode: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  errnoCode?: string;
  stdinError?: Error;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

function createStderrHeadTail(maxBytes: number) {
  const half = Math.max(1024, Math.floor(maxBytes / 2));
  const headChunks: Buffer[] = [];
  let headBytes = 0;
  let tailBuf = Buffer.alloc(0);
  let truncated = false;
  return {
    push(chunk: Buffer) {
      if (!truncated && headBytes + chunk.byteLength <= maxBytes) {
        headChunks.push(chunk);
        headBytes += chunk.byteLength;
        return;
      }
      if (!truncated) {
        truncated = true;
        const combined = Buffer.concat([...headChunks, chunk]);
        headChunks.length = 0;
        const headPart = combined.subarray(0, half);
        headChunks.push(headPart);
        headBytes = headPart.byteLength;
        const rest = combined.subarray(headPart.byteLength);
        tailBuf = Buffer.from(rest.byteLength > half ? rest.subarray(rest.byteLength - half) : rest);
        return;
      }
      const merged = Buffer.concat([tailBuf, chunk]);
      tailBuf = merged.byteLength > half ? Buffer.from(merged.subarray(merged.byteLength - half)) : merged;
    },
    isTruncated: () => truncated,
    toString: () => {
      const head = Buffer.concat(headChunks).toString('utf8');
      return truncated ? `${head}\n...[truncated]...\n${tailBuf.toString('utf8')}` : head;
    },
  };
}

export async function runManagedCliExec(
  input: ManagedCliExecInput,
): Promise<ManagedCliExecResult> {
  if (input.signal?.aborted) {
    return { ok: false, code: null, signalCode: null, timedOut: false, aborted: true, stdout: '', stderr: 'CLI execution aborted before launch.', stdoutTruncated: false, stderrTruncated: false };
  }

  const ownsTempDir = !input.cwd;
  const cwd = input.cwd ?? (await fs.mkdtemp(path.join(os.tmpdir(), input.tempPrefix ?? 'fieldnotes-cli-')));
  const childEnv = buildIsolatedChildEnv(cwd, input.env);
  const timeoutMs = input.timeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;
  const graceMs = input.killGraceMs ?? CLI_KILL_GRACE_MS;
  const maxStdout = input.maxStdoutBytes ?? MAX_CLI_STDOUT_BYTES;
  const stderrCap = createStderrHeadTail(input.maxStderrBytes ?? MAX_CLI_STDERR_BYTES);

  try {
    return await new Promise<ManagedCliExecResult>((resolve) => {
      const child = spawnResolvedCli(input.executablePath, input.args, cwd, childEnv, [input.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']);
      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stdoutTruncated = false;
      let lineBuf = '';
      let timedOut = false;
      let aborted = false;
      let settled = false;
      let stdinError: Error | undefined;
      let postKillTimer: NodeJS.Timeout | undefined;

      const finish = (code: number | null, signalCode: NodeJS.Signals | null, errnoCode?: string, extraErrText?: string) => {
        if (settled) return;
        settled = true;
        if (input.onStdoutLine && lineBuf.trim()) {
          input.onStdoutLine(lineBuf.trim());
          lineBuf = '';
        }
        clearTimeout(timer);
        if (postKillTimer) clearTimeout(postKillTimer);
        input.signal?.removeEventListener('abort', onAbort);
        const rawStderr = stderrCap.toString();
        resolve({
          ok: !timedOut && !aborted && !errnoCode && code === 0,
          code, signalCode, timedOut, aborted,
          ...(errnoCode ? { errnoCode } : {}),
          ...(stdinError ? { stdinError } : {}),
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: extraErrText ? [rawStderr, extraErrText].filter(Boolean).join('\n') : rawStderr,
          stdoutTruncated, stderrTruncated: stderrCap.isTruncated(),
        });
      };

      const armKill = () => {
        if (!postKillTimer) {
          postKillTimer = setTimeout(() => finish(null, 'SIGKILL'), graceMs + 350);
          postKillTimer.unref?.();
        }
      };
      const onAbort = () => {
        aborted = true;
        clearTimeout(timer);
        terminateChildWithGrace(child, graceMs);
        armKill();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildWithGrace(child, graceMs);
        armKill();
      }, timeoutMs);
      if (input.signal) {
        if (input.signal.aborted) onAbort();
        else input.signal.addEventListener('abort', onAbort, { once: true });
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutBytes < maxStdout) {
          const rem = maxStdout - stdoutBytes;
          stdoutChunks.push(chunk.byteLength <= rem ? chunk : chunk.subarray(0, rem));
          stdoutBytes += Math.min(chunk.byteLength, rem);
          if (chunk.byteLength > rem) stdoutTruncated = true;
        } else stdoutTruncated = true;
        if (input.onStdoutLine) {
          if (Buffer.byteLength(lineBuf, 'utf8') + chunk.byteLength <= maxStdout) lineBuf += chunk.toString('utf8');
          let nl = lineBuf.indexOf('\n');
          while (nl >= 0) {
            const rawLine = lineBuf.slice(0, nl).trim();
            lineBuf = lineBuf.slice(nl + 1);
            nl = lineBuf.indexOf('\n');
            input.onStdoutLine(rawLine);
          }
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => stderrCap.push(chunk));
      child.stdin?.on('error', (err) => { stdinError = err; });
      child.on('error', (err: NodeJS.ErrnoException) => finish(1, null, typeof err.code === 'string' ? err.code : 'SPAWN_ERROR', err.message));
      child.on('close', (code, sig) => finish(code, sig));
      if (input.stdinText !== undefined && child.stdin) child.stdin.end(input.stdinText, 'utf8');
    });
  } finally {
    if (ownsTempDir) await fs.rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}

export type AcpSessionErrorKind =
  | 'timeout'
  | 'process_exit'
  | 'spawn_error'
  | 'rpc_error'
  | 'aborted';

export class AcpSessionError extends Error {
  readonly kind: AcpSessionErrorKind;
  readonly rpcCode?: number;
  readonly exitCode?: number | null;
  readonly rawStderr?: string;
  readonly rawRpcMessage?: string;

  constructor(
    kind: AcpSessionErrorKind,
    message: string,
    extra?: { rpcCode?: number; exitCode?: number | null; rawStderr?: string; rawRpcMessage?: string },
  ) {
    super(message);
    this.name = 'AcpSessionError';
    this.kind = kind;
    Object.assign(this, extra);
  }
}

export interface AcpStdioSessionOptions {
  label?: string;
  probe?: boolean;
  deadlineMs?: number;
  killGraceMs?: number;
  exitDrainMs?: number;
}

export class AcpStdioSession {
  private readonly child: ReturnType<typeof spawn>;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly exitPromise: Promise<void>;
  private nextId = 1;
  private stdoutBuffer = '';
  private stderrText = '';
  private closed = false;
  private readonly onNotification?: (method: string, params: Record<string, unknown>) => void;
  private readonly probeMode: boolean;
  private readonly detachedGroup: boolean;
  private readonly killGraceMs: number;
  private readonly deadlineMs?: number;
  private readonly label: string;
  private readonly exitDrainMs: number;

  constructor(
    bin: string,
    args: string[],
    sessionTempDir: string,
    env: NodeJS.ProcessEnv,
    onNotification?: (method: string, params: Record<string, unknown>) => void,
    sessionOptions?: AcpStdioSessionOptions,
  ) {
    this.onNotification = onNotification;
    this.label = sessionOptions?.label ?? 'Antigravity ACP';
    this.probeMode = sessionOptions?.probe === true;
    this.detachedGroup = this.probeMode && process.platform !== 'win32';
    this.killGraceMs = sessionOptions?.killGraceMs ?? CLI_KILL_GRACE_MS;
    this.exitDrainMs = sessionOptions?.exitDrainMs ?? 40;
    if (sessionOptions?.deadlineMs !== undefined) {
      this.deadlineMs = sessionOptions.deadlineMs;
    }
    if (this.deadlineMs !== undefined && Date.now() >= this.deadlineMs) {
      throw new AcpSessionError('timeout', `${this.label} session probe deadline elapsed before spawn.`);
    }
    this.child = spawnResolvedCli(bin, args, sessionTempDir, env, ['pipe', 'pipe', 'pipe'], {
      detached: this.detachedGroup,
    });
    if (this.detachedGroup) this.child.unref();

    this.child.stdout?.setEncoding('utf8');
    this.child.stderr?.setEncoding('utf8');
    this.child.stdin?.on('error', () => undefined);

    this.child.stdout?.on('data', (chunk: string) => {
      const curBytes = Buffer.byteLength(this.stdoutBuffer, 'utf8');
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      if (curBytes + chunkBytes <= MAX_CLI_STDOUT_BYTES) {
        this.stdoutBuffer += chunk;
      } else {
        const allowed = Math.max(0, MAX_CLI_STDOUT_BYTES - curBytes);
        if (allowed > 0) this.stdoutBuffer += chunk.slice(0, allowed);
      }
      let nl = this.stdoutBuffer.indexOf('\n');
      while (nl >= 0) {
        const rawLine = this.stdoutBuffer.slice(0, nl).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(nl + 1);
        if (rawLine) this.handleLine(rawLine);
        nl = this.stdoutBuffer.indexOf('\n');
      }
    });

    this.child.stderr?.on('data', (chunk: string) => {
      this.stderrText = appendCappedStderrText(this.stderrText, chunk);
    });

    const fail = (kind: string) =>
      this.rejectAll(new AcpSessionError('spawn_error', `${kind}`, { rawStderr: this.stderrText }));
    this.exitPromise = new Promise<void>((resolveExit) => {
      this.child.on('error', (err) => {
        this.closed = true;
        fail(`Failed to launch ${this.label} (${bin}): ${err.message}`);
        resolveExit();
      });
      this.child.on('exit', (code) => {
        if (!this.probeMode) return;
        const remaining = this.deadlineMs !== undefined ? this.deadlineMs - Date.now() : this.exitDrainMs;
        const drainTimer = setTimeout(() => {
          if (this.closed) return;
          this.closed = true;
          this.rejectAll(this.buildProcessExitError(code));
          this.destroyStdio();
          this.reapProcessTree();
        }, Math.max(0, Math.min(this.exitDrainMs, remaining)));
        drainTimer.unref?.();
      });
      this.child.on('close', (code) => {
        this.closed = true;
        if (this.pending.size > 0) this.rejectAll(this.buildProcessExitError(code));
        if (this.detachedGroup) this.reapProcessTree();
        resolveExit();
      });
    });
  }

  async drainStderr(maxMs: number): Promise<void> {
    if (maxMs <= 0 || this.closed) return;
    const stderr = this.child.stderr;
    if (!stderr || stderr.readableEnded || stderr.destroyed) return;
    try { this.child.stdin?.end(); } catch { /* ignore */ }
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        stderr.off('end', finish);
        stderr.off('close', finish);
        this.child.off('close', finish);
        resolve();
      };
      const timer = setTimeout(finish, maxMs);
      stderr.once('end', finish);
      stderr.once('close', finish);
      this.child.once('close', finish);
    });
  }

  getStderrText(): string { return this.stderrText; }

  private buildProcessExitError(code: number | null): AcpSessionError {
    return new AcpSessionError(
      'process_exit',
      `${this.label} process exited unexpectedly (code ${String(code)}): ${this.stderrText.trim().slice(0, 400)}`,
      { exitCode: code, rawStderr: this.stderrText },
    );
  }

  private failPending(id: number, err: Error, closeNow: boolean): void {
    const entry = this.pending.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(err);
    }
    if (closeNow) this.close(true);
  }

  private destroyStdio(): void {
    for (const s of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      try { s?.destroy(); } catch { /* ignore */ }
    }
  }

  private reapProcessTree(): void { terminateChildWithGrace(this.child, this.killGraceMs, this.detachedGroup); }
  private rejectAll(err: Error): void { for (const id of [...this.pending.keys()]) this.failPending(id, err, false); }

  private handleLine(rawLine: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof parsed.method === 'string' && parsed.id === undefined) {
      const params = parsed.params && typeof parsed.params === 'object' ? (parsed.params as Record<string, unknown>) : {};
      this.onNotification?.(parsed.method, params);
      return;
    }
    if (typeof parsed.method === 'string' && parsed.id !== undefined) {
      const msg = parsed.method === 'session/request_permission'
        ? { jsonrpc: '2.0', id: parsed.id, result: { outcome: { outcome: 'cancelled' } } }
        : { jsonrpc: '2.0', id: parsed.id, error: { code: -32601, message: `ACP client capability "${parsed.method}" is not enabled; use attached MCP tools.` } };
      this.child.stdin?.write(`${JSON.stringify(msg)}\n`, 'utf8');
      return;
    }
    if (typeof parsed.id === 'number') {
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(parsed.id);
      if (parsed.error && typeof parsed.error === 'object') {
        const errObj = parsed.error as { message?: string; code?: number };
        entry.reject(new AcpSessionError(
          'rpc_error',
          `${this.label} RPC error${errObj.code !== undefined ? ` (${errObj.code})` : ''}: ${errObj.message || 'Unknown error'}`,
          {
            ...(typeof errObj.code === 'number' ? { rpcCode: errObj.code } : {}),
            rawRpcMessage: typeof errObj.message === 'string' ? errObj.message : '',
            rawStderr: this.stderrText,
          },
        ));
        return;
      }
      entry.resolve(parsed.result);
    }
  }

  request(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal, closeOnTimeout = true): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new AcpSessionError('process_exit', `${this.label} stdio session is already closed.`, { rawStderr: this.stderrText }));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const makeAbort = () => Object.assign(new AcpSessionError('aborted', `${this.label} turn aborted.`, { rawStderr: this.stderrText }), { name: 'AbortError' });
      const onAbort = () => this.failPending(id, makeAbort(), true);
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        this.failPending(id, new AcpSessionError('timeout', `${this.label} "${method}" timed out after ${timeoutMs}ms.`, { rawStderr: this.stderrText }), closeOnTimeout);
      }, timeoutMs);
      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          this.close(true);
          reject(makeAbort());
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, 'utf8');
    });
  }

  close(immediateSignal = false): void {
    if (this.closed && !immediateSignal && !this.detachedGroup) return;
    this.closed = true;
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    if (immediateSignal || this.probeMode) {
      this.reapProcessTree();
      if (this.probeMode) this.destroyStdio();
      return;
    }
    const termTimer = setTimeout(() => terminateChildWithGrace(this.child, this.killGraceMs), 150);
    termTimer.unref?.();
  }

  async closeAndWait(): Promise<void> {
    this.close(false);
    const boundMs = this.probeMode ? this.killGraceMs + 100 : this.killGraceMs + 350;
    await Promise.race([
      this.exitPromise,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, boundMs);
        // Probe sessions unref the child; keep this timer ref'd so the event loop stays alive.
        if (!this.probeMode) t.unref?.();
      }),
    ]);
    if (this.probeMode) this.destroyStdio();
  }
}
