import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AntigravityAcpStatus,
  CliHarnessId,
  CliHarnessProviderKind,
  CliHarnessStatus,
  CodexCliStatus,
  TaskModelSlot,
  TestProviderResponse,
} from '../../src/domain/apiTypes';
import { zodToStrictJsonSchema, type StructuredGenerateInput } from '../skills/types';
import {
  AntigravityAcpProviderAdapter,
  getAntigravityAcpStatus,
} from './antigravityAcpProvider';
import {
  CodexCliProviderAdapter,
  getCodexCliStatus,
} from './codexCliProvider';
import { extractJsonPayload } from './crypto';

export const ALL_CLI_HARNESS_IDS: ReadonlyArray<CliHarnessId> = [
  'agy',
  'codex',
  'pi',
  'gemini',
  'claude',
];

export const CLI_PROVIDER_KINDS: ReadonlyArray<CliHarnessProviderKind> = [
  'antigravity_acp',
  'codex_cli',
  'pi_cli',
  'gemini_cli',
  'claude_cli',
];

export const CLI_ELIGIBLE_SLOTS: ReadonlyArray<TaskModelSlot> = [
  'fast_extract',
  'deep_reasoning',
];

export const DEFAULT_CLI_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_CLI_EXEC_TIMEOUT_MS = 180_000;
export const CLI_KILL_GRACE_MS = 1_500;
export const MAX_CLI_STDOUT_BYTES = 4 * 1024 * 1024; // 4 MB
export const MAX_CLI_STDERR_BYTES = 1 * 1024 * 1024; // 1 MB

const HARNESS_TO_PROVIDER_KIND: Record<CliHarnessId, CliHarnessProviderKind> = {
  agy: 'antigravity_acp',
  codex: 'codex_cli',
  pi: 'pi_cli',
  gemini: 'gemini_cli',
  claude: 'claude_cli',
};

const PROVIDER_KIND_TO_HARNESS: Record<CliHarnessProviderKind, CliHarnessId> = {
  antigravity_acp: 'agy',
  codex_cli: 'codex',
  pi_cli: 'pi',
  gemini_cli: 'gemini',
  claude_cli: 'claude',
};

const HARNESS_META: Record<
  CliHarnessId,
  {
    displayName: string;
    binaryName: string;
    loginHint: string;
    defaultModels: string[];
  }
> = {
  agy: {
    displayName: 'Google Antigravity CLI (ACP)',
    binaryName: 'agy',
    loginHint:
      'Install the official Google Antigravity CLI (`agy`) and run `agy acp --login` locally to connect via Agent Client Protocol without extracting OAuth tokens.',
    defaultModels: ['default', 'gemini-3.5-pro', 'gemini-3.5-flash'],
  },
  codex: {
    displayName: 'OpenAI Codex CLI',
    binaryName: 'codex',
    loginHint:
      'Run `codex login` in your local terminal to reuse your ChatGPT Plus/Pro subscription for text reasoning slots.',
    defaultModels: ['default', 'gpt-5-codex', 'o4-mini'],
  },
  pi: {
    displayName: 'Pi Coding Agent CLI',
    binaryName: 'pi',
    loginHint:
      'Install Pi CLI (`pi`) and authenticate locally in your terminal (`pi`).',
    defaultModels: ['default'],
  },
  gemini: {
    displayName: 'Google Gemini CLI',
    binaryName: 'gemini',
    loginHint:
      'Install official Google Gemini CLI (`gemini`) and sign in interactively in your local terminal.',
    defaultModels: ['default', 'gemini-2.5-pro', 'gemini-2.5-flash'],
  },
  claude: {
    displayName: 'Anthropic Claude Code CLI',
    binaryName: 'claude',
    loginHint:
      'Install Claude Code (`claude`) and run `claude auth login` in your local terminal.',
    defaultModels: ['default', 'sonnet', 'opus'],
  },
};

export function isCliProviderKind(kind: unknown): kind is CliHarnessProviderKind {
  return (
    typeof kind === 'string' &&
    (CLI_PROVIDER_KINDS as ReadonlyArray<string>).includes(kind)
  );
}

export function providerKindForHarnessId(id: CliHarnessId): CliHarnessProviderKind {
  return HARNESS_TO_PROVIDER_KIND[id];
}

export function harnessIdForProviderKind(kind: CliHarnessProviderKind): CliHarnessId {
  return PROVIDER_KIND_TO_HARNESS[kind];
}

export function normalizeHarnessId(
  raw: string | null | undefined,
): CliHarnessId | null {
  const cleaned = (raw ?? '').trim().toLowerCase();
  if (!cleaned) return null;
  if ((ALL_CLI_HARNESS_IDS as ReadonlyArray<string>).includes(cleaned)) {
    return cleaned as CliHarnessId;
  }
  if (isCliProviderKind(cleaned)) {
    return PROVIDER_KIND_TO_HARNESS[cleaned];
  }
  return null;
}

export interface CliHarnessOptions {
  agyPath?: string;
  codexPath?: string;
  piPath?: string;
  geminiCliPath?: string;
  claudePath?: string;
  scratchDir?: string;
  probeTimeoutMs?: number;
  execTimeoutMs?: number;
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

/**
 * Safely resolves an executable path by scanning `env.PATH` directories with
 * `fs.statSync(candidate).isFile()` + `fs.accessSync(candidate, fs.constants.X_OK)`.
 * NEVER invokes a shell or `which`.
 */
export function resolveExecutableInPath(
  binarySpec: string,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string | null {
  const trimmed = (binarySpec ?? '').trim();
  if (!trimmed) return null;

  if (trimmed.includes('/') || trimmed.includes(path.sep)) {
    const candidate = path.resolve(trimmed);
    try {
      const st = fsSync.statSync(candidate);
      if (st.isFile()) {
        fsSync.accessSync(candidate, fsSync.constants.X_OK);
        return candidate;
      }
    } catch {
      return null;
    }
    return null;
  }

  const rawPath = env !== undefined ? (env.PATH ?? '') : (process.env.PATH ?? '');
  if (!rawPath) return null;

  for (const rawDir of rawPath.split(path.delimiter)) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = path.join(dir, trimmed);
    try {
      const st = fsSync.statSync(candidate);
      if (st.isFile()) {
        fsSync.accessSync(candidate, fsSync.constants.X_OK);
        return candidate;
      }
    } catch {
      // continue scanning PATH directories
    }
  }

  return null;
}

export function buildIsolatedChildEnv(
  tempDir: string,
  baseEnv?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const source = baseEnv ?? process.env;
  const childEnv: NodeJS.ProcessEnv = {
    ...(source as NodeJS.ProcessEnv),
    PATH: source.PATH || process.env.PATH,
    TMPDIR: tempDir,
  };
  delete childEnv.NODE_OPTIONS;
  return childEnv;
}

function terminateChildGracefully(
  child: ReturnType<typeof spawn>,
  graceMs = CLI_KILL_GRACE_MS,
): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  const forceTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, graceMs);
  forceTimer.unref?.();
}

export interface SafeCliExecInput {
  executablePath: string;
  args: string[];
  stdinText?: string;
  timeoutMs?: number;
  killGraceMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
}

export interface SafeCliExecResult {
  ok: boolean;
  code: number | null;
  signalCode: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  errnoCode?: string;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

/**
 * Executes a resolved CLI binary via `spawn(..., { shell: false })` inside an isolated
 * `os.tmpdir()` directory (`fieldnotes-cli-*`), stripping `NODE_OPTIONS`, capping stdout/stderr,
 * enforcing `SIGTERM -> grace -> SIGKILL` on timeout or `AbortSignal`, and cleaning up in `finally`.
 */
export async function runSafeCliCommand(
  input: SafeCliExecInput,
): Promise<SafeCliExecResult> {
  if (input.signal?.aborted) {
    return {
      ok: false,
      code: null,
      signalCode: null,
      timedOut: false,
      aborted: true,
      stdout: '',
      stderr: 'CLI execution aborted before launch.',
      stdoutTruncated: false,
      stderrTruncated: false,
    };
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldnotes-cli-'));
  const childEnv = buildIsolatedChildEnv(tempDir, input.env);
  const timeoutMs = input.timeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;
  const graceMs = input.killGraceMs ?? CLI_KILL_GRACE_MS;
  const maxStdout = input.maxStdoutBytes ?? MAX_CLI_STDOUT_BYTES;
  const maxStderr = input.maxStderrBytes ?? MAX_CLI_STDERR_BYTES;

  try {
    return await new Promise<SafeCliExecResult>((resolve) => {
      const child = spawn(input.executablePath, input.args, {
        cwd: tempDir,
        env: childEnv,
        shell: false,
        stdio: [input.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });

      const stdoutChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stdoutTruncated = false;

      const stderrHeadChunks: Buffer[] = [];
      let stderrHeadBytes = 0;
      let stderrTailBuf = Buffer.alloc(0);
      let stderrTruncated = false;
      const halfStderr = Math.max(1024, Math.floor(maxStderr / 2));

      let timedOut = false;
      let aborted = false;
      let settled = false;
      let postKillTimer: NodeJS.Timeout | undefined;

      const buildStderrString = (): string => {
        const head = Buffer.concat(stderrHeadChunks).toString('utf8');
        if (!stderrTruncated) {
          return head;
        }
        return `${head}\n...[truncated]...\n${stderrTailBuf.toString('utf8')}`;
      };

      const finish = (
        code: number | null,
        signalCode: NodeJS.Signals | null,
        errnoCode?: string,
        extraErrText?: string,
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (postKillTimer) clearTimeout(postKillTimer);
        input.signal?.removeEventListener('abort', onAbort);

        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const rawStderr = buildStderrString();
        const stderr = extraErrText
          ? [rawStderr, extraErrText].filter(Boolean).join('\n')
          : rawStderr;

        resolve({
          ok: !timedOut && !aborted && !errnoCode && code === 0,
          code,
          signalCode,
          timedOut,
          aborted,
          ...(errnoCode ? { errnoCode } : {}),
          stdout,
          stderr,
          stdoutTruncated,
          stderrTruncated,
        });
      };

      const armPostKillFallback = () => {
        if (postKillTimer) return;
        postKillTimer = setTimeout(() => {
          finish(null, 'SIGKILL');
        }, graceMs + 350);
        postKillTimer.unref?.();
      };

      const onAbort = () => {
        aborted = true;
        clearTimeout(timer);
        terminateChildGracefully(child, graceMs);
        armPostKillFallback();
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildGracefully(child, graceMs);
        armPostKillFallback();
      }, timeoutMs);

      if (input.signal) {
        if (input.signal.aborted) {
          onAbort();
        } else {
          input.signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdoutBytes < maxStdout) {
          const remaining = maxStdout - stdoutBytes;
          if (chunk.byteLength <= remaining) {
            stdoutChunks.push(chunk);
            stdoutBytes += chunk.byteLength;
          } else {
            stdoutChunks.push(chunk.subarray(0, remaining));
            stdoutBytes = maxStdout;
            stdoutTruncated = true;
          }
        } else {
          stdoutTruncated = true;
        }
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (!stderrTruncated && stderrHeadBytes + chunk.byteLength <= maxStderr) {
          stderrHeadChunks.push(chunk);
          stderrHeadBytes += chunk.byteLength;
          return;
        }

        if (!stderrTruncated) {
          stderrTruncated = true;
          const headCombined = Buffer.concat([...stderrHeadChunks, chunk]);
          stderrHeadChunks.length = 0;
          const headPart = headCombined.subarray(0, halfStderr);
          stderrHeadChunks.push(headPart);
          stderrHeadBytes = headPart.byteLength;
          const rest = headCombined.subarray(headPart.byteLength);
          stderrTailBuf =
            rest.byteLength > halfStderr
              ? Buffer.from(rest.subarray(rest.byteLength - halfStderr))
              : Buffer.from(rest);
          return;
        }

        const mergedTail = Buffer.concat([stderrTailBuf, chunk]);
        stderrTailBuf =
          mergedTail.byteLength > halfStderr
            ? Buffer.from(mergedTail.subarray(mergedTail.byteLength - halfStderr))
            : mergedTail;
      });

      child.stdin?.on('error', () => {
        // Ignore EPIPE when child exits before consuming full stdin; exit status handles errors.
      });

      child.on('error', (err: NodeJS.ErrnoException) => {
        finish(
          1,
          null,
          typeof err.code === 'string' ? err.code : 'SPAWN_ERROR',
          err.message,
        );
      });

      child.on('close', (code, sig) => {
        finish(code, sig);
      });

      if (input.stdinText !== undefined && child.stdin) {
        child.stdin.end(input.stdinText, 'utf8');
      }
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

const EXPLICIT_UNAUTHENTICATED_RE =
  /\b(?:not logged in|logged out|unauthenticated|not authenticated|authentication required|please log\s*in|login required|session expired|no active (?:login|session|account)|missing api key|api key required)\b/i;

function resolveBinarySpecForHarness(
  id: CliHarnessId,
  options?: CliHarnessOptions,
): string {
  const envSource = options?.env ?? process.env;
  switch (id) {
    case 'agy':
      return options?.agyPath?.trim() || envSource.FIELDNOTES_AGY_PATH?.trim() || 'agy';
    case 'codex':
      return options?.codexPath?.trim() || envSource.FIELDNOTES_CODEX_PATH?.trim() || 'codex';
    case 'pi':
      return options?.piPath?.trim() || envSource.FIELDNOTES_PI_PATH?.trim() || 'pi';
    case 'gemini':
      return (
        options?.geminiCliPath?.trim() ||
        envSource.FIELDNOTES_GEMINI_CLI_PATH?.trim() ||
        'gemini'
      );
    case 'claude':
      return options?.claudePath?.trim() || envSource.FIELDNOTES_CLAUDE_PATH?.trim() || 'claude';
  }
}

function toAgyHarnessStatus(
  agyStatus: AntigravityAcpStatus,
  options?: CliHarnessOptions,
): CliHarnessStatus {
  const meta = HARNESS_META.agy;
  const binaryPath =
    agyStatus.binaryPath !== undefined
      ? agyStatus.binaryPath
      : agyStatus.installed
        ? resolveExecutableInPath(resolveBinarySpecForHarness('agy', options), options?.env)
        : null;
  const ready = Boolean(
    agyStatus.installed && agyStatus.acpSupported && agyStatus.loggedIn,
  );
  return {
    id: 'agy',
    providerKind: 'antigravity_acp',
    displayName: meta.displayName,
    binaryName: meta.binaryName,
    binaryPath: binaryPath ?? null,
    installed: agyStatus.installed,
    loggedIn: agyStatus.loggedIn,
    ready,
    authMode: agyStatus.authMode ?? 'none',
    ...(agyStatus.versionText ? { versionText: agyStatus.versionText } : {}),
    statusText: agyStatus.statusText,
    loginHint: agyStatus.loginHint || meta.loginHint,
    eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
  };
}

function toCodexHarnessStatus(
  codexStatus: CodexCliStatus,
  options?: CliHarnessOptions,
): CliHarnessStatus {
  const meta = HARNESS_META.codex;
  const binaryPath =
    codexStatus.binaryPath !== undefined
      ? codexStatus.binaryPath
      : codexStatus.installed
        ? resolveExecutableInPath(resolveBinarySpecForHarness('codex', options), options?.env)
        : null;
  const ready = Boolean(codexStatus.installed && codexStatus.loggedIn);
  return {
    id: 'codex',
    providerKind: 'codex_cli',
    displayName: meta.displayName,
    binaryName: meta.binaryName,
    binaryPath: binaryPath ?? null,
    installed: codexStatus.installed,
    loggedIn: codexStatus.loggedIn,
    ready,
    authMode: codexStatus.authMode,
    ...(codexStatus.versionText ? { versionText: codexStatus.versionText } : {}),
    statusText: codexStatus.statusText,
    loginHint: codexStatus.loginHint || meta.loginHint,
    eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
  };
}

function classifyClaudeAuthStatus(text: string): {
  parsedJson: boolean;
  loggedIn?: boolean;
  authMode?: string;
} {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof obj.loggedIn === 'boolean') {
        const method =
          typeof obj.authMethod === 'string' && obj.authMethod.trim()
            ? obj.authMethod.trim()
            : obj.loggedIn
              ? 'claude_oauth'
              : 'none';
        return {
          parsedJson: true,
          loggedIn: obj.loggedIn,
          authMode: method,
        };
      }
    } catch {
      // fall through to text classification
    }
  }
  return { parsedJson: false };
}

async function probeClaudeCli(options?: CliHarnessOptions): Promise<CliHarnessStatus> {
  const meta = HARNESS_META.claude;
  const binSpec = resolveBinarySpecForHarness('claude', options);
  const binaryPath = resolveExecutableInPath(binSpec, options?.env);
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_CLI_PROBE_TIMEOUT_MS;

  if (!binaryPath) {
    return {
      id: 'claude',
      providerKind: 'claude_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath: null,
      installed: false,
      loggedIn: false,
      ready: false,
      authMode: 'none',
      statusText: `Claude CLI binary not found (${binSpec}).`,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    };
  }

  const versionProbe = await runSafeCliCommand({
    executablePath: binaryPath,
    args: ['--version'],
    timeoutMs: probeTimeoutMs,
    killGraceMs: options?.killGraceMs,
    env: options?.env,
  });

  if (versionProbe.errnoCode === 'ENOENT' || versionProbe.errnoCode === 'EACCES') {
    return {
      id: 'claude',
      providerKind: 'claude_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath: null,
      installed: false,
      loggedIn: false,
      ready: false,
      authMode: 'none',
      statusText: `Claude CLI binary not executable (${binSpec}).`,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    };
  }

  const versionText = `${versionProbe.stdout}\n${versionProbe.stderr}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);

  const authProbe = await runSafeCliCommand({
    executablePath: binaryPath,
    args: ['auth', 'status'],
    timeoutMs: probeTimeoutMs,
    killGraceMs: options?.killGraceMs,
    env: options?.env,
  });
  const authCombined = `${authProbe.stdout}\n${authProbe.stderr}`.trim();

  const jsonAuth = classifyClaudeAuthStatus(authProbe.stdout.trim() || authCombined);
  if (jsonAuth.parsedJson && typeof jsonAuth.loggedIn === 'boolean') {
    return {
      id: 'claude',
      providerKind: 'claude_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath,
      installed: true,
      loggedIn: jsonAuth.loggedIn,
      ready: jsonAuth.loggedIn,
      authMode: jsonAuth.loggedIn ? (jsonAuth.authMode ?? 'claude_oauth') : 'none',
      ...(versionText ? { versionText } : {}),
      statusText: jsonAuth.loggedIn
        ? `Claude Code CLI ready (${versionText ?? jsonAuth.authMode ?? 'authenticated'}).`
        : 'Claude Code CLI installed, but no active login session was detected.',
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    };
  }

  if (
    EXPLICIT_UNAUTHENTICATED_RE.test(authCombined) ||
    /"loggedIn"\s*:\s*false/i.test(authCombined)
  ) {
    return {
      id: 'claude',
      providerKind: 'claude_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath,
      installed: true,
      loggedIn: false,
      ready: false,
      authMode: 'none',
      ...(versionText ? { versionText } : {}),
      statusText:
        authCombined || 'Claude Code CLI installed, but not logged in.',
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    };
  }

  if (authProbe.ok) {
    const mode = /api[ _-]?key/i.test(authCombined)
      ? 'api_key'
      : /oauth|claude\.ai|subscription|max|pro/i.test(authCombined)
        ? 'claude_oauth'
        : 'claude_cli';
    return {
      id: 'claude',
      providerKind: 'claude_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath,
      installed: true,
      loggedIn: true,
      ready: true,
      authMode: mode,
      ...(versionText ? { versionText } : {}),
      statusText: versionText
        ? `Claude Code CLI ready (${versionText}).`
        : authCombined || 'Claude Code CLI ready.',
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    };
  }

  // Fallback to `claude --help` when `claude auth status` subcommand is unsupported
  if (/unknown command|unrecognized|invalid|unknown option|usage:/i.test(authCombined)) {
    const helpProbe = await runSafeCliCommand({
      executablePath: binaryPath,
      args: ['--help'],
      timeoutMs: probeTimeoutMs,
      killGraceMs: options?.killGraceMs,
      env: options?.env,
    });
    const helpCombined = `${helpProbe.stdout}\n${helpProbe.stderr}`.trim();
    const unauth = !helpProbe.ok || EXPLICIT_UNAUTHENTICATED_RE.test(helpCombined);
    return {
      id: 'claude',
      providerKind: 'claude_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath,
      installed: true,
      loggedIn: !unauth,
      ready: !unauth,
      authMode: unauth ? 'none' : 'claude_cli',
      ...(versionText ? { versionText } : {}),
      statusText: unauth
        ? helpCombined || 'Claude Code CLI installed, but not authenticated.'
        : versionText
          ? `Claude Code CLI ready (${versionText}).`
          : 'Claude Code CLI ready.',
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    };
  }

  return {
    id: 'claude',
    providerKind: 'claude_cli',
    displayName: meta.displayName,
    binaryName: meta.binaryName,
    binaryPath,
    installed: true,
    loggedIn: false,
    ready: false,
    authMode: 'none',
    ...(versionText ? { versionText } : {}),
    statusText:
      authCombined || 'Claude Code CLI installed, but no active login session found.',
    loginHint: meta.loginHint,
    eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
  };
}

async function probeVersionAndHelpCli(
  id: 'gemini' | 'pi',
  options?: CliHarnessOptions,
): Promise<CliHarnessStatus> {
  const meta = HARNESS_META[id];
  const providerKind = HARNESS_TO_PROVIDER_KIND[id];
  const binSpec = resolveBinarySpecForHarness(id, options);
  const binaryPath = resolveExecutableInPath(binSpec, options?.env);
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_CLI_PROBE_TIMEOUT_MS;

  if (!binaryPath) {
    return {
      id,
      providerKind,
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath: null,
      installed: false,
      loggedIn: false,
      ready: false,
      authMode: 'none',
      statusText: `${meta.displayName} binary not found (${binSpec}).`,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    };
  }

  const versionProbe = await runSafeCliCommand({
    executablePath: binaryPath,
    args: ['--version'],
    timeoutMs: probeTimeoutMs,
    killGraceMs: options?.killGraceMs,
    env: options?.env,
  });

  if (versionProbe.errnoCode === 'ENOENT' || versionProbe.errnoCode === 'EACCES') {
    return {
      id,
      providerKind,
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath: null,
      installed: false,
      loggedIn: false,
      ready: false,
      authMode: 'none',
      statusText: `${meta.displayName} binary not executable (${binSpec}).`,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    };
  }

  const versionText = `${versionProbe.stdout}\n${versionProbe.stderr}`
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);

  const helpProbe = await runSafeCliCommand({
    executablePath: binaryPath,
    args: ['--help'],
    timeoutMs: probeTimeoutMs,
    killGraceMs: options?.killGraceMs,
    env: options?.env,
  });

  const combined = `${versionProbe.stdout}\n${versionProbe.stderr}\n${helpProbe.stdout}\n${helpProbe.stderr}`.trim();
  const failedBoth = !versionProbe.ok && !helpProbe.ok;
  const explicitlyUnauthenticated =
    failedBoth ||
    (!helpProbe.ok && combined.length > 0) ||
    EXPLICIT_UNAUTHENTICATED_RE.test(combined);

  if (explicitlyUnauthenticated) {
    return {
      id,
      providerKind,
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath,
      installed: true,
      loggedIn: false,
      ready: false,
      authMode: 'none',
      ...(versionText ? { versionText } : {}),
      statusText:
        `${helpProbe.stdout}\n${helpProbe.stderr}`.trim() ||
        `${meta.displayName} installed, but not authenticated.`,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    };
  }

  return {
    id,
    providerKind,
    displayName: meta.displayName,
    binaryName: meta.binaryName,
    binaryPath,
    installed: true,
    loggedIn: true,
    ready: true,
    authMode: providerKind,
    ...(versionText ? { versionText } : {}),
    statusText: versionText
      ? `${meta.displayName} ready (${versionText}).`
      : `${meta.displayName} ready.`,
    loginHint: meta.loginHint,
    eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
  };
}

export async function detectCliHarness(
  id: CliHarnessId,
  options?: CliHarnessOptions & {
    precomputedAgyStatus?: AntigravityAcpStatus;
    precomputedCodexStatus?: CodexCliStatus;
  },
): Promise<CliHarnessStatus> {
  switch (id) {
    case 'agy': {
      const agyStatus =
        options?.precomputedAgyStatus ??
        (await getAntigravityAcpStatus({
          agyPath: options?.agyPath,
          scratchDir: options?.scratchDir,
          statusTimeoutMs: options?.probeTimeoutMs,
          env: options?.env as NodeJS.ProcessEnv | undefined,
        }));
      return toAgyHarnessStatus(agyStatus, options);
    }
    case 'codex': {
      const codexStatus =
        options?.precomputedCodexStatus ??
        (await getCodexCliStatus({
          codexPath: options?.codexPath,
          scratchDir: options?.scratchDir,
          statusTimeoutMs: options?.probeTimeoutMs,
          env: options?.env as NodeJS.ProcessEnv | undefined,
        }));
      return toCodexHarnessStatus(codexStatus, options);
    }
    case 'pi':
      return probeVersionAndHelpCli('pi', options);
    case 'gemini':
      return probeVersionAndHelpCli('gemini', options);
    case 'claude':
      return probeClaudeCli(options);
  }
}

/**
 * Probes all 5 supported local CLI harnesses concurrently via safe `shell: false`
 * subprocess checks without ever reading raw OAuth credential files.
 */
export async function detectAllCliHarnesses(
  options?: CliHarnessOptions & {
    precomputedAgyStatus?: AntigravityAcpStatus;
    precomputedCodexStatus?: CodexCliStatus;
  },
): Promise<CliHarnessStatus[]> {
  return Promise.all(
    ALL_CLI_HARNESS_IDS.map((id) => detectCliHarness(id, options)),
  );
}

/**
 * Selects the preferred ready CLI harness, honoring optional `preferred`
 * (e.g. `FIELDNOTES_CLI_HARNESS` accepting `'claude'` or `'claude_cli'`),
 * and falling back to the first ready harness in `ALL_CLI_HARNESS_IDS` order.
 */
export function selectPreferredReadyHarness(
  harnesses: ReadonlyArray<CliHarnessStatus>,
  preferred?: string | null,
): CliHarnessStatus | null {
  const readyList = harnesses.filter((h) => h.ready);
  if (readyList.length === 0) {
    return null;
  }

  const normalizedPref = normalizeHarnessId(preferred);
  if (normalizedPref) {
    const exact = readyList.find((h) => h.id === normalizedPref);
    if (exact) {
      return exact;
    }
  }

  for (const id of ALL_CLI_HARNESS_IDS) {
    const match = readyList.find((h) => h.id === id);
    if (match) {
      return match;
    }
  }

  return readyList[0] ?? null;
}

export interface GenericCliAgentTurnInput {
  systemInstruction: string;
  userPrompt: string;
  modelId?: string;
  cwd?: string;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface GenericCliAgentTurnResult {
  replyText: string;
}

function normalizeCliRequestedModel(modelId?: string | null): string {
  const clean = (modelId ?? '').trim();
  if (!clean) return '';
  if (/^(?:default|auto|(?:agy|codex|pi|gemini|claude)-default)$/i.test(clean)) {
    return '';
  }
  return clean;
}

function isUnsupportedModelFailure(detail: string): boolean {
  return /model|unknown option|unrecognized|not supported|not found|invalid|unavailable/i.test(
    detail,
  );
}

/**
 * Unified adapter capable of executing structured JSON generation, autonomous agent turns,
 * and connectivity probes against `claude` (`claude_cli`), `gemini` (`gemini_cli`),
 * `pi` (`pi_cli`), as well as `agy` (`antigravity_acp`) and `codex` (`codex_cli`).
 */
export class GenericCliHarnessAdapter {
  public readonly harnessId: CliHarnessId;
  public readonly providerKind: CliHarnessProviderKind;
  private readonly options: CliHarnessOptions;

  constructor(
    harnessOrOptions:
      | CliHarnessId
      | CliHarnessProviderKind
      | (CliHarnessOptions & { harness: CliHarnessId | CliHarnessProviderKind }),
    maybeOptions?: CliHarnessOptions,
  ) {
    if (typeof harnessOrOptions === 'object' && harnessOrOptions !== null) {
      const { harness, ...rest } = harnessOrOptions;
      const resolved = normalizeHarnessId(harness);
      if (!resolved) {
        throw new Error(`Unsupported CLI harness identifier "${String(harness)}".`);
      }
      this.harnessId = resolved;
      this.providerKind = HARNESS_TO_PROVIDER_KIND[resolved];
      this.options = rest;
      return;
    }

    const resolved = normalizeHarnessId(harnessOrOptions);
    if (!resolved) {
      throw new Error(`Unsupported CLI harness identifier "${String(harnessOrOptions)}".`);
    }
    this.harnessId = resolved;
    this.providerKind = HARNESS_TO_PROVIDER_KIND[resolved];
    this.options = maybeOptions ?? {};
  }

  async getStatus(): Promise<CliHarnessStatus> {
    return detectCliHarness(this.harnessId, this.options);
  }

  private buildExecutionArgs(cleanModel: string, omitOutputFormat = false): string[] {
    switch (this.harnessId) {
      case 'claude':
        return [
          '-p',
          ...(omitOutputFormat ? [] : ['--output-format', 'text']),
          ...(cleanModel ? ['--model', cleanModel] : []),
        ];
      case 'gemini':
        return [
          '-p',
          '',
          ...(omitOutputFormat ? [] : ['--output-format', 'text']),
          ...(cleanModel ? ['-m', cleanModel] : []),
        ];
      case 'pi':
        return [
          '-p',
          ...(cleanModel ? ['--model', cleanModel] : []),
        ];
      default:
        return [];
    }
  }

  private async executePromptSubprocess(
    modelId: string | undefined,
    fullPrompt: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) {
      const abortErr = new Error(`${HARNESS_META[this.harnessId].displayName} execution aborted.`);
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const binSpec = resolveBinarySpecForHarness(this.harnessId, this.options);
    const binaryPath = resolveExecutableInPath(binSpec, this.options.env);
    if (!binaryPath) {
      throw new Error(
        `${HARNESS_META[this.harnessId].displayName} binary not found (${binSpec}).`,
      );
    }

    const cleanModel = normalizeCliRequestedModel(modelId);
    const timeoutMs = this.options.execTimeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;

    const invokeOnce = async (modelArg: string, omitOutputFormat = false) => {
      const args = this.buildExecutionArgs(modelArg, omitOutputFormat);
      const res = await runSafeCliCommand({
        executablePath: binaryPath,
        args,
        stdinText: fullPrompt,
        timeoutMs,
        killGraceMs: this.options.killGraceMs,
        signal,
        env: this.options.env,
      });

      if (res.aborted || signal?.aborted) {
        const abortErr = new Error(
          `${HARNESS_META[this.harnessId].displayName} execution aborted.`,
        );
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      if (res.timedOut) {
        throw new Error(
          `${HARNESS_META[this.harnessId].displayName} execution timed out after ${timeoutMs}ms.`,
        );
      }

      if (!res.ok) {
        const detail = `${res.stderr}\n${res.stdout}`.trim().slice(-600);
        throw new Error(
          `${HARNESS_META[this.harnessId].displayName} exited with code ${String(res.code)}: ${detail}`,
        );
      }

      return res.stdout.trim();
    };

    try {
      return await invokeOnce(cleanModel, false);
    } catch (err) {
      if (signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);

      if (cleanModel && isUnsupportedModelFailure(msg)) {
        return invokeOnce('', false);
      }

      if (
        (this.harnessId === 'gemini' || this.harnessId === 'claude') &&
        /output-format|unknown option/i.test(msg)
      ) {
        return invokeOnce('', true);
      }

      throw err;
    }
  }

  async runAgentTurn(
    input: GenericCliAgentTurnInput,
  ): Promise<GenericCliAgentTurnResult> {
    if (this.harnessId === 'agy') {
      const adapter = new AntigravityAcpProviderAdapter({
        agyPath: this.options.agyPath,
        scratchDir: this.options.scratchDir,
        execTimeoutMs: this.options.execTimeoutMs,
        env: this.options.env as NodeJS.ProcessEnv | undefined,
      });
      const res = await adapter.runAgentTurn({
        systemInstruction: input.systemInstruction,
        userPrompt: input.userPrompt,
        cwd: input.cwd,
        modelId: input.modelId,
        signal: input.signal,
        onTextDelta: input.onTextDelta,
      });
      return { replyText: res.replyText };
    }

    if (this.harnessId === 'codex') {
      const adapter = new CodexCliProviderAdapter({
        codexPath: this.options.codexPath,
        scratchDir: this.options.scratchDir,
        execTimeoutMs: this.options.execTimeoutMs,
        env: this.options.env as NodeJS.ProcessEnv | undefined,
      });
      const res = await adapter.runAgentTurn({
        systemInstruction: input.systemInstruction,
        userPrompt: input.userPrompt,
        cwd: input.cwd,
        modelId: input.modelId,
        signal: input.signal,
        onTextDelta: input.onTextDelta,
      });
      return { replyText: res.replyText };
    }

    const fullPrompt = [input.systemInstruction.trim(), input.userPrompt.trim()]
      .filter(Boolean)
      .join('\n\n---\n\n');

    const replyText = await this.executePromptSubprocess(
      input.modelId,
      fullPrompt,
      input.signal,
    );

    if (replyText) {
      input.onTextDelta?.(replyText);
    }

    return { replyText };
  }

  async generateStructured<T>(
    modelId: string,
    input: StructuredGenerateInput<T> & { signal?: AbortSignal },
    opts?: { signal?: AbortSignal },
  ): Promise<T> {
    const runtimeSlot = input.slot as TaskModelSlot;
    const meta = HARNESS_META[this.harnessId];
    if (!CLI_ELIGIBLE_SLOTS.includes(runtimeSlot)) {
      throw new Error(
        `${meta.displayName} provider only supports text reasoning slots (${CLI_ELIGIBLE_SLOTS.join(', ')}); cannot execute slot "${runtimeSlot}".`,
      );
    }

    if (input.attachments && input.attachments.length > 0) {
      throw new Error(
        `${meta.displayName} provider only supports text prompts and cannot ingest binary multimodal attachments.`,
      );
    }

    const signal = opts?.signal ?? input.signal;

    if (this.harnessId === 'agy') {
      const adapter = new AntigravityAcpProviderAdapter({
        agyPath: this.options.agyPath,
        scratchDir: this.options.scratchDir,
        execTimeoutMs: this.options.execTimeoutMs,
        env: this.options.env as NodeJS.ProcessEnv | undefined,
      });
      return adapter.generateStructured(modelId, input, { signal });
    }

    if (this.harnessId === 'codex') {
      const adapter = new CodexCliProviderAdapter({
        codexPath: this.options.codexPath,
        scratchDir: this.options.scratchDir,
        execTimeoutMs: this.options.execTimeoutMs,
        env: this.options.env as NodeJS.ProcessEnv | undefined,
      });
      return adapter.generateStructured(modelId, input, { signal });
    }

    const jsonSchema = zodToStrictJsonSchema(input.outputSchema);
    const fullPrompt = [
      input.systemInstruction.trim(),
      input.userPrompt.trim(),
      `Return ONLY a single valid JSON object matching schema "${input.schemaName}" (do not include commentary outside the JSON):`,
      JSON.stringify(jsonSchema),
    ]
      .filter(Boolean)
      .join('\n\n');

    const rawOutput = await this.executePromptSubprocess(modelId, fullPrompt, signal);
    const parsedJson = extractJsonPayload(rawOutput);
    return input.outputSchema.parse(parsedJson);
  }

  async testConnection(opts?: {
    modelId?: string | null;
    slot?: TaskModelSlot;
  }): Promise<TestProviderResponse> {
    const started = Date.now();
    const meta = HARNESS_META[this.harnessId];

    if (opts?.slot && !CLI_ELIGIBLE_SLOTS.includes(opts.slot)) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: `${meta.displayName} only supports text slots (${CLI_ELIGIBLE_SLOTS.join(', ')}); slot "${opts.slot}" requires Gemini, an OpenAI-compatible endpoint, or local deterministic embedding.`,
      };
    }

    if (this.harnessId === 'agy') {
      const adapter = new AntigravityAcpProviderAdapter({
        agyPath: this.options.agyPath,
        scratchDir: this.options.scratchDir,
        statusTimeoutMs: this.options.probeTimeoutMs,
        env: this.options.env as NodeJS.ProcessEnv | undefined,
      });
      return adapter.testConnection({ slot: opts?.slot });
    }

    if (this.harnessId === 'codex') {
      const adapter = new CodexCliProviderAdapter({
        codexPath: this.options.codexPath,
        scratchDir: this.options.scratchDir,
        statusTimeoutMs: this.options.probeTimeoutMs,
        env: this.options.env as NodeJS.ProcessEnv | undefined,
      });
      return adapter.testConnection({ slot: opts?.slot });
    }

    const status = await this.getStatus();
    const latencyMs = Math.max(1, Date.now() - started);

    if (!status.installed) {
      return {
        ok: false,
        latencyMs,
        message: status.statusText,
      };
    }

    if (!status.ready) {
      return {
        ok: false,
        latencyMs,
        message: `${status.statusText} (${status.loginHint})`,
      };
    }

    return {
      ok: true,
      latencyMs,
      message: `${meta.displayName} ready (${status.authMode}): ${status.statusText}`,
      detectedModels: [...meta.defaultModels],
    };
  }
}

// --- Channel C: Vision CLI Harness Extensions (additive; text-only slot guardrails preserved) ---

export type VisionCliProtocol =
  | 'acp_image'
  | 'codex_exec_image'
  | 'pi_at_file'
  | 'claude_cli';

export const VISION_CLI_HARNESS_PRIORITY: ReadonlyArray<CliHarnessId> = [
  'agy',
  'codex',
  'gemini',
  'pi',
  'claude',
];

const HARNESS_VISION_PROTOCOL: Record<CliHarnessId, VisionCliProtocol> = {
  agy: 'acp_image',
  codex: 'codex_exec_image',
  gemini: 'acp_image',
  pi: 'pi_at_file',
  claude: 'claude_cli',
};

export interface VisionCliHarnessInfo {
  id: CliHarnessId;
  providerKind: CliHarnessProviderKind;
  displayName: string;
  binaryPath: string | null;
  installed: boolean;
  loggedIn: boolean;
  ready: boolean;
  protocol: VisionCliProtocol;
  statusText: string;
}

export async function detectVisionCliHarnesses(
  options?: CliHarnessOptions & {
    precomputedAgyStatus?: AntigravityAcpStatus;
    precomputedCodexStatus?: CodexCliStatus;
  },
): Promise<VisionCliHarnessInfo[]> {
  const all = await detectAllCliHarnesses(options);
  const byId = new Map<CliHarnessId, CliHarnessStatus>(all.map((h) => [h.id, h]));

  const out: VisionCliHarnessInfo[] = [];
  for (const id of VISION_CLI_HARNESS_PRIORITY) {
    const status = byId.get(id);
    if (!status) continue;
    out.push({
      id: status.id,
      providerKind: status.providerKind,
      displayName: status.displayName,
      binaryPath: status.binaryPath,
      installed: status.installed,
      loggedIn: status.loggedIn,
      ready: status.ready,
      protocol: HARNESS_VISION_PROTOCOL[status.id],
      statusText: status.statusText,
    });
  }
  return out;
}

export interface GeminiAcpVisionImage {
  data: string;
  mimeType: string;
}

export interface GeminiAcpVisionTurnInput {
  systemInstruction: string;
  userPrompt: string;
  images: ReadonlyArray<GeminiAcpVisionImage>;
  modelId?: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface GeminiAcpVisionTurnResult {
  replyText: string;
  stopReason: string;
  sessionId: string;
}

function extractAcpTextBlock(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const obj = raw as Record<string, unknown>;
  if (obj.type === 'text' && typeof obj.text === 'string') {
    return obj.text;
  }
  if (typeof obj.text === 'string') {
    return obj.text;
  }
  if (obj.content && typeof obj.content === 'object') {
    return extractAcpTextBlock(obj.content);
  }
  return '';
}

/**
 * Runs a single multimodal vision turn over official `gemini --acp` JSON-RPC stdio,
 * checking `promptCapabilities.image`, sending `{ type: 'image', data, mimeType }`
 * content blocks in `session/prompt`, and cleaning up isolated temp state in `finally`.
 */
export async function runGeminiAcpVisionTurn(
  input: GeminiAcpVisionTurnInput,
  options?: CliHarnessOptions,
): Promise<GeminiAcpVisionTurnResult> {
  if (!input.images || input.images.length === 0) {
    throw new Error('Gemini ACP vision turn requires at least one image.');
  }
  if (input.signal?.aborted) {
    const abortErr = new Error('Gemini ACP vision turn aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const binSpec = resolveBinarySpecForHarness('gemini', options);
  const binaryPath = resolveExecutableInPath(binSpec, options?.env);
  if (!binaryPath) {
    throw new Error(`Google Gemini CLI binary not found (${binSpec}).`);
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldnotes-gemini-acp-'));
  const childEnv = buildIsolatedChildEnv(tempDir, options?.env);
  const timeoutMs =
    input.timeoutMs ?? options?.execTimeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;
  const graceMs = options?.killGraceMs ?? CLI_KILL_GRACE_MS;

  const child = spawn(binaryPath, ['--acp'], {
    cwd: tempDir,
    env: childEnv,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  type PendingEntry = {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
  };
  const pending = new Map<number, PendingEntry>();
  let nextId = 1;
  let stdoutBuf = '';
  let stderrText = '';
  let closed = false;
  let accumulatedText = '';
  let accumulatedBytes = 0;

  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdin?.on('error', () => undefined);

  const rejectAll = (err: Error) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      pending.delete(id);
    }
  };

  const closeSession = (immediate = false) => {
    if (closed && !immediate) return;
    closed = true;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    if (immediate) {
      terminateChildGracefully(child, graceMs);
      return;
    }
    const t = setTimeout(() => {
      terminateChildGracefully(child, graceMs);
    }, 150);
    t.unref?.();
  };

  child.stdout?.on('data', (chunk: string) => {
    if (Buffer.byteLength(stdoutBuf, 'utf8') + Buffer.byteLength(chunk, 'utf8') <= MAX_CLI_STDOUT_BYTES) {
      stdoutBuf += chunk;
    }
    let nl = stdoutBuf.indexOf('\n');
    while (nl >= 0) {
      const rawLine = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      nl = stdoutBuf.indexOf('\n');
      if (!rawLine) continue;

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawLine) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (typeof parsed.method === 'string' && parsed.id === undefined) {
        if (parsed.method === 'session/update' && parsed.params && typeof parsed.params === 'object') {
          const params = parsed.params as Record<string, unknown>;
          const update =
            params.update && typeof params.update === 'object'
              ? (params.update as Record<string, unknown>)
              : params;
          const kind =
            typeof update.sessionUpdate === 'string'
              ? update.sessionUpdate
              : typeof update.type === 'string'
                ? update.type
                : '';
          if (
            kind === 'agent_message_chunk' ||
            kind === 'message_chunk' ||
            kind === 'text_delta'
          ) {
            const text = extractAcpTextBlock(update.content ?? update);
            if (text) {
              const bytes = Buffer.byteLength(text, 'utf8');
              if (accumulatedBytes < MAX_CLI_STDOUT_BYTES) {
                const rem = MAX_CLI_STDOUT_BYTES - accumulatedBytes;
                const slice = bytes > rem ? text.slice(0, rem) : text;
                accumulatedText += slice;
                accumulatedBytes += Buffer.byteLength(slice, 'utf8');
              }
              input.onTextDelta?.(text);
            }
          }
        }
        continue;
      }

      if (typeof parsed.method === 'string' && parsed.id !== undefined) {
        const reply =
          parsed.method === 'session/request_permission'
            ? { jsonrpc: '2.0', id: parsed.id, result: { outcome: { outcome: 'cancelled' } } }
            : {
                jsonrpc: '2.0',
                id: parsed.id,
                error: { code: -32601, message: `Unsupported client method "${parsed.method}"` },
              };
        child.stdin?.write(`${JSON.stringify(reply)}\n`, 'utf8');
        continue;
      }

      if (typeof parsed.id === 'number') {
        const entry = pending.get(parsed.id);
        if (!entry) continue;
        clearTimeout(entry.timer);
        pending.delete(parsed.id);
        if (parsed.error && typeof parsed.error === 'object') {
          const errObj = parsed.error as { message?: string; code?: number };
          entry.reject(
            new Error(
              `Gemini ACP RPC error${errObj.code !== undefined ? ` (${errObj.code})` : ''}: ${
                errObj.message || 'Unknown error'
              }`,
            ),
          );
        } else {
          entry.resolve(parsed.result);
        }
      }
    }
  });

  child.stderr?.on('data', (chunk: string) => {
    if (Buffer.byteLength(stderrText, 'utf8') < MAX_CLI_STDERR_BYTES) {
      stderrText += chunk;
    }
  });

  const exitPromise = new Promise<void>((resolveExit) => {
    child.on('error', (err) => {
      rejectAll(new Error(`Failed to launch Gemini ACP (${binaryPath} --acp): ${err.message}`));
      resolveExit();
    });
    child.on('close', (code) => {
      closed = true;
      if (pending.size > 0) {
        rejectAll(
          new Error(
            `Gemini ACP exited unexpectedly (code ${String(code)}): ${stderrText.trim().slice(0, 400)}`,
          ),
        );
      }
      resolveExit();
    });
  });

  const rpcRequest = (
    method: string,
    params: Record<string, unknown>,
    reqTimeoutMs: number,
  ): Promise<unknown> => {
    if (closed) {
      return Promise.reject(new Error('Gemini ACP stdio session is already closed.'));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const makeAbortErr = () => {
        const err = new Error('Gemini ACP vision turn aborted.');
        err.name = 'AbortError';
        return err;
      };

      const onAbort = () => {
        const entry = pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          pending.delete(id);
          entry.reject(makeAbortErr());
        }
        closeSession(true);
      };

      const timer = setTimeout(() => {
        input.signal?.removeEventListener('abort', onAbort);
        const entry = pending.get(id);
        if (entry) {
          pending.delete(id);
          entry.reject(new Error(`Gemini ACP "${method}" timed out after ${reqTimeoutMs}ms.`));
        }
        closeSession(true);
      }, reqTimeoutMs);

      if (input.signal) {
        if (input.signal.aborted) {
          clearTimeout(timer);
          closeSession(true);
          reject(makeAbortErr());
          return;
        }
        input.signal.addEventListener('abort', onAbort, { once: true });
      }

      pending.set(id, {
        resolve: (val) => {
          input.signal?.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          input.signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });

      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
        'utf8',
      );
    });
  };

  try {
    const initRes = (await rpcRequest(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'fieldnotes-studio', version: '1.0.0' },
        clientCapabilities: {},
      },
      Math.min(15_000, timeoutMs),
    )) as Record<string, unknown> | undefined;

    const agentCaps =
      initRes?.agentCapabilities && typeof initRes.agentCapabilities === 'object'
        ? (initRes.agentCapabilities as Record<string, unknown>)
        : undefined;
    const promptCaps =
      agentCaps?.promptCapabilities && typeof agentCaps.promptCapabilities === 'object'
        ? (agentCaps.promptCapabilities as Record<string, unknown>)
        : initRes?.promptCapabilities && typeof initRes.promptCapabilities === 'object'
          ? (initRes.promptCapabilities as Record<string, unknown>)
          : undefined;

    if (promptCaps?.image === false) {
      throw new Error(
        'Gemini CLI ACP server reported promptCapabilities.image = false; image vision prompts are unsupported.',
      );
    }

    const cleanModel = normalizeCliRequestedModel(input.modelId);
    const newSessionRes = (await rpcRequest(
      'session/new',
      {
        cwd: input.cwd || tempDir,
        mcpServers: [],
        ...(cleanModel ? { model: cleanModel } : {}),
      },
      Math.min(20_000, timeoutMs),
    )) as Record<string, unknown> | undefined;

    const sessionId =
      typeof newSessionRes?.sessionId === 'string'
        ? newSessionRes.sessionId
        : 'gemini-acp-session-1';

    const composedPrompt = [
      input.systemInstruction.trim(),
      input.userPrompt.trim(),
    ]
      .filter(Boolean)
      .join('\n\n---\n\n');

    const promptRes = (await rpcRequest(
      'session/prompt',
      {
        sessionId,
        prompt: [
          { type: 'text', text: composedPrompt },
          ...input.images.map((img) => ({
            type: 'image',
            data: img.data,
            mimeType: img.mimeType,
          })),
        ],
      },
      timeoutMs,
    )) as Record<string, unknown> | undefined;

    const resultText =
      typeof promptRes?.text === 'string' && promptRes.text.trim()
        ? promptRes.text
        : extractAcpTextBlock(promptRes?.message) || accumulatedText;

    return {
      replyText: resultText.trim() || accumulatedText.trim(),
      stopReason:
        typeof promptRes?.stopReason === 'string' ? promptRes.stopReason : 'end_turn',
      sessionId,
    };
  } finally {
    closeSession(false);
    await Promise.race([
      exitPromise,
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, graceMs + 350);
        t.unref?.();
      }),
    ]);
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface PiVisionTurnInput {
  systemInstruction: string;
  userPrompt: string;
  imagePaths: string[];
  modelId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Runs a vision turn via Pi CLI:
 * `pi -p --no-session --no-tools @<imagePath>... <prompt>`
 * using `shell: false`, stripped `NODE_OPTIONS`, and isolated temp cwd cleaned in `finally`.
 */
export async function runPiVisionTurn(
  input: PiVisionTurnInput,
  options?: CliHarnessOptions,
): Promise<{ replyText: string }> {
  if (!input.imagePaths || input.imagePaths.length === 0) {
    throw new Error('Pi CLI vision turn requires at least one image path.');
  }
  if (input.signal?.aborted) {
    const abortErr = new Error('Pi CLI vision turn aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const binSpec = resolveBinarySpecForHarness('pi', options);
  const binaryPath = resolveExecutableInPath(binSpec, options?.env);
  if (!binaryPath) {
    throw new Error(`Pi Coding Agent CLI binary not found (${binSpec}).`);
  }

  const cleanModel = normalizeCliRequestedModel(input.modelId);
  const timeoutMs =
    input.timeoutMs ?? options?.execTimeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;
  const composedPrompt = [
    input.systemInstruction.trim(),
    input.userPrompt.trim(),
  ]
    .filter(Boolean)
    .join('\n\n---\n\n');

  const invokeOnce = async (modelArg: string): Promise<string> => {
    const args: string[] = [
      '-p',
      '--no-session',
      '--no-tools',
      ...(modelArg ? ['--model', modelArg] : []),
      ...input.imagePaths.map((p) => `@${p}`),
      composedPrompt,
    ];
    const res = await runSafeCliCommand({
      executablePath: binaryPath,
      args,
      timeoutMs,
      killGraceMs: options?.killGraceMs,
      signal: input.signal,
      env: options?.env,
    });

    if (res.aborted || input.signal?.aborted) {
      const abortErr = new Error('Pi CLI vision turn aborted.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (res.timedOut) {
      throw new Error(`Pi CLI vision turn timed out after ${timeoutMs}ms.`);
    }
    if (!res.ok) {
      const detail = `${res.stderr}\n${res.stdout}`.trim().slice(-600);
      throw new Error(`Pi CLI vision exited with code ${String(res.code)}: ${detail}`);
    }
    return res.stdout.trim();
  };

  try {
    return { replyText: await invokeOnce(cleanModel) };
  } catch (err) {
    if (input.signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (cleanModel && isUnsupportedModelFailure(msg)) {
      return { replyText: await invokeOnce('') };
    }
    throw err;
  }
}

export interface ClaudeVisionTurnInput {
  systemInstruction: string;
  userPrompt: string;
  imagePaths: string[];
  modelId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Runs a vision turn via Claude Code CLI (`claude -p --output-format text`),
 * referencing attached temporary image path(s) cleanly over stdin with `shell: false`.
 */
export async function runClaudeVisionTurn(
  input: ClaudeVisionTurnInput,
  options?: CliHarnessOptions,
): Promise<{ replyText: string }> {
  if (!input.imagePaths || input.imagePaths.length === 0) {
    throw new Error('Claude CLI vision turn requires at least one image path.');
  }
  if (input.signal?.aborted) {
    const abortErr = new Error('Claude CLI vision turn aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const binSpec = resolveBinarySpecForHarness('claude', options);
  const binaryPath = resolveExecutableInPath(binSpec, options?.env);
  if (!binaryPath) {
    throw new Error(`Anthropic Claude Code CLI binary not found (${binSpec}).`);
  }

  const cleanModel = normalizeCliRequestedModel(input.modelId);
  const timeoutMs =
    input.timeoutMs ?? options?.execTimeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;
  const imageRefLines = input.imagePaths.map((p, idx) => `${idx + 1}. ${p}`).join('\n');
  const fullPrompt = [
    input.systemInstruction.trim(),
    `Inspect the following attached local page PNG image file(s):\n${imageRefLines}`,
    input.userPrompt.trim(),
  ]
    .filter(Boolean)
    .join('\n\n---\n\n');

  const invokeOnce = async (modelArg: string, omitOutputFormat = false): Promise<string> => {
    const args: string[] = [
      '-p',
      ...(omitOutputFormat ? [] : ['--output-format', 'text']),
      ...(modelArg ? ['--model', modelArg] : []),
    ];
    const res = await runSafeCliCommand({
      executablePath: binaryPath,
      args,
      stdinText: fullPrompt,
      timeoutMs,
      killGraceMs: options?.killGraceMs,
      signal: input.signal,
      env: options?.env,
    });

    if (res.aborted || input.signal?.aborted) {
      const abortErr = new Error('Claude CLI vision turn aborted.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (res.timedOut) {
      throw new Error(`Claude CLI vision turn timed out after ${timeoutMs}ms.`);
    }
    if (!res.ok) {
      const detail = `${res.stderr}\n${res.stdout}`.trim().slice(-600);
      throw new Error(`Claude CLI vision exited with code ${String(res.code)}: ${detail}`);
    }
    return res.stdout.trim();
  };

  try {
    return { replyText: await invokeOnce(cleanModel, false) };
  } catch (err) {
    if (input.signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (cleanModel && isUnsupportedModelFailure(msg)) {
      return { replyText: await invokeOnce('', false) };
    }
    if (/output-format|unknown option/i.test(msg)) {
      return { replyText: await invokeOnce('', true) };
    }
    throw err;
  }
}

