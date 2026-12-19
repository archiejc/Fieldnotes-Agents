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
  TestProviderErrorKind,
  TestProviderResponse,
} from '../../src/domain/apiTypes';
import { zodToStrictJsonSchema, type StructuredGenerateInput } from '../skills/types';
import {
  applyEnrichedPathToEnv,
  resolveCliBinaryPath,
  resolveCliSpawnTarget,
} from './cliExecutableResolver';
import {
  AntigravityAcpProviderAdapter,
  getAntigravityAcpStatus,
} from './antigravityAcpProvider';
import {
  CodexCliProviderAdapter,
  getCodexCliStatus,
} from './codexCliProvider';
import { extractJsonPayload } from './crypto';
import {
  DEFAULT_LOCAL_DEPLOY_BASE_URL,
  DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
  normalizeLocalBaseUrl,
  normalizeLocalTimeoutSec,
  normalizeOrigin,
  probeLocalDeployEndpoint,
  readLocalDeployAutoConfig,
  resolveAndProbeLocalDeploy,
  resolvePiAgentDir,
  scrubSecretFromMessage,
  type ResolvedLocalDeployProbe,
} from './localDeployConfig';
import { OpenAICompatibleProviderAdapter } from './openaiCompatibleProvider';

export const ALL_CLI_HARNESS_IDS: ReadonlyArray<CliHarnessId> = [
  'codex',
  'agy',
  'pi',
  'claude',
  'dsh',
];

export const CLI_PROVIDER_KINDS: ReadonlyArray<CliHarnessProviderKind> = [
  'codex_cli',
  'antigravity_acp',
  'pi_cli',
  'claude_cli',
  'dsh_cli',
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
  codex: 'codex_cli',
  agy: 'antigravity_acp',
  pi: 'pi_cli',
  claude: 'claude_cli',
  dsh: 'dsh_cli',
};

const PROVIDER_KIND_TO_HARNESS: Record<CliHarnessProviderKind, CliHarnessId> = {
  codex_cli: 'codex',
  antigravity_acp: 'agy',
  pi_cli: 'pi',
  claude_cli: 'claude',
  dsh_cli: 'dsh',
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
  codex: {
    displayName: 'Codex',
    binaryName: 'codex',
    loginHint:
      'Run `codex login` in your local terminal to reuse your ChatGPT Plus/Pro subscription for text reasoning slots.',
    defaultModels: ['default', 'gpt-5-codex', 'o4-mini'],
  },
  agy: {
    displayName: 'Antigravity',
    binaryName: 'agy',
    loginHint:
      'Install the official Google Antigravity CLI (`agy`) and run `agy acp --login` locally to connect via Agent Client Protocol without extracting OAuth tokens.',
    defaultModels: ['default', 'gemini-3.5-pro', 'gemini-3.5-flash'],
  },
  pi: {
    displayName: 'Local Deploy',
    binaryName: 'local',
    loginHint:
      'Configure a local OpenAI-compatible inference Base URL (Kapitsa :18012 / vLLM-MLX :8000 / Ollama :11434 / LM Studio :1234). API Key is optional.',
    defaultModels: ['default'],
  },
  claude: {
    displayName: 'Claude Code',
    binaryName: 'claude',
    loginHint:
      'Install Claude Code (`claude`) and run `claude auth login` in your local terminal.',
    defaultModels: ['default', 'sonnet', 'opus'],
  },
  dsh: {
    displayName: 'DeepSeek Harness',
    binaryName: 'dsh',
    loginHint:
      'Install DeepSeek Harness (`dsh`) and sign in locally (~/.dsh) to reuse your host session with zero extra paid API keys.',
    defaultModels: ['default', 'deepseek-chat', 'deepseek-reasoner'],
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
  if (cleaned === 'local' || cleaned === 'local_deploy') {
    return 'pi';
  }
  if (cleaned === 'deepseek_harness' || cleaned === 'deepseek-harness') {
    return 'dsh';
  }
  return null;
}

export interface CliHarnessOptions {
  codexPath?: string;
  agyPath?: string;
  piPath?: string;
  claudePath?: string;
  dshPath?: string;
  localBaseUrl?: string | null;
  localApiKey?: string | null;
  localFetchFn?: typeof fetch;
  precomputedLocalDeploy?: ResolvedLocalDeployProbe;
  scratchDir?: string;
  probeTimeoutMs?: number;
  execTimeoutMs?: number;
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
}

/**
 * Safely resolves an executable path by scanning `env.PATH` (plus GUI installation
 * directories) with Windows `PATHEXT` awareness and `X_OK` checks. NEVER invokes a shell.
 */
export function resolveExecutableInPath(
  binarySpec: string,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): string | null {
  return resolveCliBinaryPath(binarySpec, { env });
}

export function buildIsolatedChildEnv(
  tempDir: string,
  baseEnv?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const source = baseEnv ?? process.env;
  const rawBasePath =
    source.PATH !== undefined
      ? source.PATH
      : source.Path !== undefined
        ? source.Path
        : process.env.PATH;
  const envWithPath =
    rawBasePath !== undefined ? { ...source, PATH: rawBasePath } : source;
  const enriched = applyEnrichedPathToEnv(envWithPath);
  const childEnv: NodeJS.ProcessEnv = {
    ...enriched,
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

  const spawnTarget = resolveCliSpawnTarget(input.executablePath, input.args, {
    env: input.env,
  }) ?? {
    command: input.executablePath,
    args: input.args,
    shell: false as const,
    resolvedBinaryPath: input.executablePath,
    shimKind: 'direct_executable' as const,
  };

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldnotes-cli-'));
  const childEnv: NodeJS.ProcessEnv = {
    ...buildIsolatedChildEnv(tempDir, input.env),
    ...(spawnTarget.extraEnv ?? {}),
  };
  const timeoutMs = input.timeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;
  const graceMs = input.killGraceMs ?? CLI_KILL_GRACE_MS;
  const maxStdout = input.maxStdoutBytes ?? MAX_CLI_STDOUT_BYTES;
  const maxStderr = input.maxStderrBytes ?? MAX_CLI_STDERR_BYTES;

  try {
    return await new Promise<SafeCliExecResult>((resolve) => {
      const child = spawn(spawnTarget.command, spawnTarget.args, {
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
  /\b(?:not\s+logged\s+in|logged\s+out|unauthenticated|not\s+authenticated|authentication\s+required|please\s+log\s*in|login\s+required|session\s+expired|no\s+active|missing\s+api\s+key|api\s+key\s+required)\b/i;

const JSON_FALSE_AUTH_TEXT_RE =
  /"(?:loggedIn|logged_in|authenticated|signedIn|signed_in)"\s*:\s*false\b/i;

const USAGE_LINE_RE = /(?:^|\n)\s*usage\s*:/i;
const CLI_ARG_ERROR_RE =
  /\b(?:unknown\s+command|unrecognized|invalid\s+option|unknown\s+option)\b/i;
const HELP_SECTION_RE = /(?:^|\n)\s*(?:options|commands)\s*:/i;

const POSITIVE_AUTH_ALLOWLIST: ReadonlyArray<RegExp> = [
  /\blogged\s+in\b/i,
  /\bauthenticated\s+(?:as|via|with|using)\b/i,
  /^authenticated\b/im,
  /\bsigned\s+in\b/i,
  /\bactive\s+(?:session|account|login)\b/i,
  /\bauth(?:entication)?\s*:\s*(?:ok|active|valid|authenticated|logged[_ ]?in)\b/i,
  /\baccount\s*:\s*\S+/i,
  /\bemail\s*:\s*\S+@\S+/i,
];

// eslint-disable-next-line no-control-regex
const PROBE_ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07]*\x07/g;

export interface CliAuthProbeClassification {
  loggedIn: boolean;
  authModeHint?: string;
  isUsageOrHelp: boolean;
  explicitlyLoggedOut: boolean;
}

function stripProbeAnsi(raw: string): string {
  return raw.replace(PROBE_ANSI_RE, '').replace(/\r\n?/g, '\n');
}

function inferAuthModeHintFromText(text: string): string | undefined {
  if (/\bagent[ _-]?identity\b|\bworkload\b/i.test(text)) {
    return 'agent_identity';
  }
  if (/\bapi[ _-]?key\b|\bsk-[a-z0-9_-]*/i.test(text)) {
    return 'api_key';
  }
  if (/\bchatgpt\b|\bplus\b|\bpro\b/i.test(text)) {
    return 'chatgpt';
  }
  if (/\boauth\b|\bclaude\.ai\b|\bsubscription\b|\bmax\b/i.test(text)) {
    return 'oauth';
  }
  return undefined;
}

function isUsageOrHelpOutput(text: string): boolean {
  if (!text) return false;
  return (
    USAGE_LINE_RE.test(text) ||
    CLI_ARG_ERROR_RE.test(text) ||
    HELP_SECTION_RE.test(text)
  );
}

/**
 * Pure classifier for CLI authentication probes (`claude auth status`, `codex login status`,
 * `agy acp --help`, etc.). Enforces strict positive-auth signals and rejects blank output,
 * `--help`/`Usage:` text, negative JSON booleans, and generic exit-0 noise.
 */
export function classifyCliAuthProbeOutput(
  stdout: string,
  stderr: string,
  exitOk: boolean,
): CliAuthProbeClassification {
  const cleanStdout = stripProbeAnsi(stdout ?? '').trim();
  const cleanStderr = stripProbeAnsi(stderr ?? '').trim();
  const combined = [cleanStdout, cleanStderr].filter(Boolean).join('\n').trim();

  const jsonCandidate = cleanStdout.startsWith('{')
    ? cleanStdout
    : !cleanStdout && cleanStderr.startsWith('{')
      ? cleanStderr
      : '';

  if (jsonCandidate) {
    try {
      const parsed = JSON.parse(jsonCandidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const hasExplicitFalse =
          rec.loggedIn === false ||
          rec.authenticated === false ||
          rec.signedIn === false ||
          rec.signed_in === false;
        const hasExplicitTrue =
          rec.loggedIn === true ||
          rec.authenticated === true ||
          rec.signedIn === true ||
          rec.signed_in === true;
        const methodRaw =
          typeof rec.authMethod === 'string' && rec.authMethod.trim()
            ? rec.authMethod.trim()
            : typeof rec.auth_method === 'string' && rec.auth_method.trim()
              ? rec.auth_method.trim()
              : typeof rec.authMode === 'string' && rec.authMode.trim()
                ? rec.authMode.trim()
                : typeof rec.auth_mode === 'string' && rec.auth_mode.trim()
                  ? rec.auth_mode.trim()
                  : undefined;

        const stderrUsageOrHelp = isUsageOrHelpOutput(cleanStderr);
        const explicitlyLoggedOut =
          hasExplicitFalse || EXPLICIT_UNAUTHENTICATED_RE.test(combined);

        if (
          !exitOk ||
          stderrUsageOrHelp ||
          explicitlyLoggedOut ||
          !hasExplicitTrue
        ) {
          return {
            loggedIn: false,
            ...(methodRaw ? { authModeHint: methodRaw } : {}),
            isUsageOrHelp: stderrUsageOrHelp,
            explicitlyLoggedOut,
          };
        }

        return {
          loggedIn: true,
          ...(methodRaw ? { authModeHint: methodRaw } : {}),
          isUsageOrHelp: false,
          explicitlyLoggedOut: false,
        };
      }
    } catch {
      // Malformed JSON: fall through to text rules.
    }
  }

  const isUsageOrHelp = isUsageOrHelpOutput(combined);
  const explicitlyLoggedOut =
    JSON_FALSE_AUTH_TEXT_RE.test(combined) ||
    EXPLICIT_UNAUTHENTICATED_RE.test(combined);

  if (!exitOk || !combined) {
    return {
      loggedIn: false,
      isUsageOrHelp,
      explicitlyLoggedOut,
    };
  }

  if (isUsageOrHelp) {
    return {
      loggedIn: false,
      isUsageOrHelp: true,
      explicitlyLoggedOut,
    };
  }

  if (explicitlyLoggedOut) {
    return {
      loggedIn: false,
      isUsageOrHelp: false,
      explicitlyLoggedOut: true,
    };
  }

  const hasPositiveSignal = POSITIVE_AUTH_ALLOWLIST.some((re) =>
    re.test(combined),
  );
  if (!hasPositiveSignal) {
    return {
      loggedIn: false,
      isUsageOrHelp: false,
      explicitlyLoggedOut: false,
    };
  }

  const authModeHint = inferAuthModeHintFromText(combined);
  return {
    loggedIn: true,
    ...(authModeHint ? { authModeHint } : {}),
    isUsageOrHelp: false,
    explicitlyLoggedOut: false,
  };
}

function resolveBinarySpecForHarness(
  id: CliHarnessId,
  options?: CliHarnessOptions,
): string {
  const envSource = options?.env ?? process.env;
  switch (id) {
    case 'codex':
      return options?.codexPath?.trim() || envSource.FIELDNOTES_CODEX_PATH?.trim() || 'codex';
    case 'agy':
      return options?.agyPath?.trim() || envSource.FIELDNOTES_AGY_PATH?.trim() || 'agy';
    case 'pi':
      return options?.piPath?.trim() || envSource.FIELDNOTES_PI_PATH?.trim() || 'pi';
    case 'claude':
      return options?.claudePath?.trim() || envSource.FIELDNOTES_CLAUDE_PATH?.trim() || 'claude';
    case 'dsh':
      return options?.dshPath?.trim() || envSource.FIELDNOTES_DSH_PATH?.trim() || 'dsh';
  }
}

function toAgyHarnessStatus(
  agyStatus: AntigravityAcpStatus,
  options?: CliHarnessOptions,
): CliHarnessStatus {
  const meta = HARNESS_META.agy;
  const checkedAt = new Date().toISOString();
  const binaryPath =
    agyStatus.binaryPath !== undefined
      ? agyStatus.binaryPath
      : agyStatus.installed
        ? resolveExecutableInPath(resolveBinarySpecForHarness('agy', options), options?.env)
        : null;
  const loggedIn = Boolean(
    agyStatus.installed &&
      agyStatus.acpSupported &&
      agyStatus.loggedIn &&
      (agyStatus.authMode ?? 'none') !== 'none',
  );
  const ready = loggedIn;
  return {
    id: 'agy',
    providerKind: 'antigravity_acp',
    displayName: meta.displayName,
    binaryName: meta.binaryName,
    binaryPath: binaryPath ?? null,
    installed: agyStatus.installed,
    loggedIn,
    ready,
    authMode: loggedIn ? (agyStatus.authMode ?? 'none') : 'none',
    ...(agyStatus.versionText ? { versionText: agyStatus.versionText } : {}),
    statusText: agyStatus.statusText,
    loginHint: agyStatus.loginHint || meta.loginHint,
    eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    checkedAt,
    probeError: agyStatus.installed && !ready ? agyStatus.statusText : null,
  };
}

function toCodexHarnessStatus(
  codexStatus: CodexCliStatus,
  options?: CliHarnessOptions,
): CliHarnessStatus {
  const meta = HARNESS_META.codex;
  const checkedAt = new Date().toISOString();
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
    checkedAt,
    probeError: codexStatus.installed && !ready ? codexStatus.statusText : null,
  };
}

function hasNonEmptyCredentialPayload(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') {
    return typeof obj === 'string' && obj.trim().length > 0;
  }
  if (Array.isArray(obj)) {
    return obj.some((item) => hasNonEmptyCredentialPayload(item));
  }
  for (const val of Object.values(obj as Record<string, unknown>)) {
    if (typeof val === 'string' && val.trim().length > 0) return true;
    if (val && typeof val === 'object' && hasNonEmptyCredentialPayload(val)) return true;
  }
  return false;
}

function inspectAuthFileNonEmpty(filePath: string): boolean {
  let st: fsSync.Stats;
  try {
    st = fsSync.statSync(filePath);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size === 0) {
    return false;
  }
  try {
    const raw = fsSync.readFileSync(filePath, 'utf8').trim();
    if (!raw) return false;
    if (filePath.endsWith('.json')) {
      const parsed = JSON.parse(raw) as unknown;
      return hasNonEmptyCredentialPayload(parsed);
    }
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // Unreadable canary/secret file (e.g. mode 0o000): statSync already proved size > 0 without reading contents
    if (code === 'EACCES' || code === 'EPERM') {
      return true;
    }
    return false;
  }
}

function detectClaudeConfigPresence(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): { hasAuth: boolean; authMode: string } {
  const source = env ?? process.env;
  if (source.ANTHROPIC_API_KEY?.trim()) {
    return { hasAuth: true, authMode: 'api_key' };
  }
  const homeDir = source.HOME?.trim() || os.homedir();
  const candidates = [
    path.join(homeDir, '.claude.json'),
    path.join(homeDir, '.claude', '.credentials.json'),
    path.join(homeDir, '.claude', 'credentials.json'),
  ];
  for (const candidate of candidates) {
    if (inspectAuthFileNonEmpty(candidate)) {
      return { hasAuth: true, authMode: 'claude_oauth' };
    }
  }
  return { hasAuth: false, authMode: 'none' };
}

function detectPiAuthPresence(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): { hasAuth: boolean; authMode: string } {
  const source = env ?? process.env;
  if (
    source.PI_API_KEY?.trim() ||
    source.OPENAI_API_KEY?.trim() ||
    source.ANTHROPIC_API_KEY?.trim()
  ) {
    return { hasAuth: true, authMode: 'api_key' };
  }
  const piAgentDir = resolvePiAgentDir(source);
  const homeDir = source.HOME?.trim() || os.homedir();
  const authCandidates = [
    path.join(piAgentDir, 'auth.json'),
    path.join(piAgentDir, 'oauth.json'),
    path.join(piAgentDir, 'credentials.json'),
    path.join(homeDir, '.pi', 'auth.json'),
  ];
  for (const candidate of authCandidates) {
    if (inspectAuthFileNonEmpty(candidate)) {
      return { hasAuth: true, authMode: 'pi_cli' };
    }
  }
  // Check models.json only if a provider has a non-empty apiKey
  const modelsPath = path.join(piAgentDir, 'models.json');
  try {
    const st = fsSync.statSync(modelsPath);
    if (st.isFile() && st.size > 2) {
      const parsed = JSON.parse(fsSync.readFileSync(modelsPath, 'utf8')) as {
        providers?: Record<string, { apiKey?: unknown }>;
      };
      const providers = parsed?.providers;
      if (providers && typeof providers === 'object') {
        for (const p of Object.values(providers)) {
          if (typeof p?.apiKey === 'string' && p.apiKey.trim().length > 0) {
            return { hasAuth: true, authMode: 'pi_cli' };
          }
        }
      }
    }
  } catch {
    // ignore
  }
  return { hasAuth: false, authMode: 'none' };
}

export function classifyClaudeAuthStatus(text: string): {
  parsedJson: boolean;
  loggedIn?: boolean;
  authMode?: string;
} {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        const hasExplicitFalse =
          obj.loggedIn === false ||
          obj.authenticated === false ||
          obj.signedIn === false ||
          obj.signed_in === false;
        const hasExplicitTrue =
          obj.loggedIn === true ||
          obj.authenticated === true ||
          obj.signedIn === true ||
          obj.signed_in === true;
        const loggedIn = hasExplicitFalse ? false : hasExplicitTrue;
        const methodRaw =
          typeof obj.authMethod === 'string' && obj.authMethod.trim()
            ? obj.authMethod.trim()
            : typeof obj.auth_method === 'string' && obj.auth_method.trim()
              ? obj.auth_method.trim()
              : typeof obj.authMode === 'string' && obj.authMode.trim()
                ? obj.authMode.trim()
                : typeof obj.auth_mode === 'string' && obj.auth_mode.trim()
                  ? obj.auth_mode.trim()
                  : '';
        return {
          parsedJson: true,
          loggedIn,
          authMode: loggedIn ? methodRaw || 'claude_oauth' : 'none',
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
  const checkedAt = new Date().toISOString();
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
      checkedAt,
      probeError: null,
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
    const msg = `Claude CLI binary not executable (${binSpec}).`;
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
      statusText: msg,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
      checkedAt,
      probeError: msg,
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
  const probeClass = classifyCliAuthProbeOutput(
    authProbe.stdout,
    authProbe.stderr,
    authProbe.ok,
  );

  // Evaluate Usage:/help, blank stdout, negative JSON, and explicit logged-out banners BEFORE any positive branch.
  if (jsonAuth.parsedJson && jsonAuth.loggedIn === false) {
    const statusText = 'Claude Code CLI installed, but no active login session was detected.';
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
      statusText,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
      checkedAt,
      probeError: statusText,
    };
  }

  if (probeClass.explicitlyLoggedOut) {
    const statusText =
      authCombined || 'Claude Code CLI installed, but not logged in.';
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
      statusText,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
      checkedAt,
      probeError: statusText,
    };
  }

  // NEVER let `Usage:` exit 0 become `loggedIn: true` or fall through to local file presence!
  if (authProbe.ok && probeClass.isUsageOrHelp) {
    const statusText =
      'Claude Code CLI installed, but auth status returned help output instead of an active session.';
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
      statusText,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
      checkedAt,
      probeError: statusText,
    };
  }

  // Older Claude CLIs exiting non-zero without `auth` subcommand: check real local credential/env config ONLY.
  if (!authProbe.ok && CLI_ARG_ERROR_RE.test(authCombined)) {
    const cfg = detectClaudeConfigPresence(options?.env);
    const statusText = cfg.hasAuth
      ? versionText
        ? `Claude Code CLI ready (${versionText}).`
        : 'Claude Code CLI ready.'
      : 'Claude Code CLI installed, but no active login session or credentials were detected.';
    return {
      id: 'claude',
      providerKind: 'claude_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath,
      installed: true,
      loggedIn: cfg.hasAuth,
      ready: cfg.hasAuth,
      authMode: cfg.authMode,
      ...(versionText ? { versionText } : {}),
      statusText,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
      checkedAt,
      probeError: cfg.hasAuth ? null : statusText,
    };
  }

  if (probeClass.loggedIn) {
    const mode =
      jsonAuth.parsedJson && jsonAuth.authMode && jsonAuth.authMode !== 'none'
        ? jsonAuth.authMode
        : probeClass.authModeHint === 'api_key' || /api[ _-]?key/i.test(authCombined)
          ? 'api_key'
          : /oauth|claude\.ai|subscription|max|pro/i.test(authCombined)
            ? 'claude_oauth'
            : probeClass.authModeHint ?? 'claude_cli';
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
      checkedAt,
      probeError: null,
    };
  }

  const fallbackErr =
    authCombined || 'Claude Code CLI installed, but no active login session found.';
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
    statusText: fallbackErr,
    loginHint: meta.loginHint,
    eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    checkedAt,
    probeError: fallbackErr,
  };
}

/**
 * Detects whether host `~/.dsh` config / login state exists via `statSync` + non-empty check.
 * SECURITY INVARIANT: NEVER opens, reads, parses, or logs unreadable `0o000` secret files.
 */
export function detectDshConfigPresence(
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): { dshDirExists: boolean; hasLoginState: boolean; dshDir: string } {
  const source = env ?? process.env;
  const homeDir = source.HOME?.trim() || os.homedir();
  const dshDir = source.DSH_HOME?.trim()
    ? path.resolve(source.DSH_HOME.trim())
    : path.join(homeDir, '.dsh');

  if (source.DEEPSEEK_API_KEY?.trim()) {
    return { dshDirExists: true, hasLoginState: true, dshDir };
  }

  try {
    const dirStat = fsSync.statSync(dshDir);
    if (!dirStat.isDirectory()) {
      return { dshDirExists: false, hasLoginState: false, dshDir };
    }
  } catch {
    return { dshDirExists: false, hasLoginState: false, dshDir };
  }

  let hasLoginState = false;
  const fileIndicators = [
    '.credentials.yaml',
    '.credentials.yml',
    'credentials.yaml',
    'credentials.json',
    'config.yaml',
    'config.yml',
    'config.json',
  ];

  for (const name of fileIndicators) {
    if (inspectAuthFileNonEmpty(path.join(dshDir, name))) {
      hasLoginState = true;
      break;
    }
  }

  if (!hasLoginState) {
    for (const dirName of ['profiles', 'llm-deepseek']) {
      try {
        const subDir = path.join(dshDir, dirName);
        if (fsSync.statSync(subDir).isDirectory()) {
          const entries = fsSync.readdirSync(subDir);
          if (entries.some((e) => !e.startsWith('.DS_Store') && inspectAuthFileNonEmpty(path.join(subDir, e)))) {
            hasLoginState = true;
            break;
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return { dshDirExists: true, hasLoginState, dshDir };
}

/**
 * hq#18 R5 P1: the REAL `pi` CLI login probe, shared by the local-deploy
 * CLI-only fallback AND the vision-capability projection of the healthy-HTTP
 * short-circuit. Runs `pi --version`, rejects ANY non-zero exit code AND the
 * explicit unauthenticated / session-expired negation wording (whether the
 * process exits 0 or 1), and combines that verdict with the local credential
 * presence. Existing credentials can NEVER override a failed process or an
 * explicit negation - the same evidence the execution-time re-probe uses.
 */
interface PiCliLoginProbeEvidence {
  /** binary launched at all (not ENOENT / EACCES) */
  executableOk: boolean;
  errnoCode?: string;
  /** `--version` failed OR printed explicit unauthenticated/session-expired wording */
  explicitlyUnauthenticated: boolean;
  versionCombined: string;
  hasAuth: boolean;
  authMode: string;
}

async function probePiCliLoginEvidence(
  binaryPath: string,
  options?: CliHarnessOptions,
): Promise<PiCliLoginProbeEvidence> {
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_CLI_PROBE_TIMEOUT_MS;
  const versionProbe = await runSafeCliCommand({
    executablePath: binaryPath,
    args: ['--version'],
    timeoutMs: probeTimeoutMs,
    killGraceMs: options?.killGraceMs,
    env: options?.env,
  });
  const executableOk =
    versionProbe.errnoCode !== 'ENOENT' && versionProbe.errnoCode !== 'EACCES';
  const versionCombined = `${versionProbe.stdout}\n${versionProbe.stderr}`.trim();
  const piAuth = detectPiAuthPresence(options?.env);
  return {
    executableOk,
    ...(versionProbe.errnoCode ? { errnoCode: versionProbe.errnoCode } : {}),
    explicitlyUnauthenticated:
      !versionProbe.ok || EXPLICIT_UNAUTHENTICATED_RE.test(versionCombined),
    versionCombined,
    hasAuth: piAuth.hasAuth,
    authMode: piAuth.authMode,
  };
}

/**
 * hq#18 R5 P1: INTERNAL per-status record (never part of the public
 * `CliHarnessStatus` / `ModelOnboardingStatus` DTOs) of the SAME-ROUND real CLI
 * probe verdict for `pi` statuses that short-circuited through the healthy-HTTP
 * branch. `true` = the `pi` executable really is vision capable; `false` = the
 * process failed, the session is explicitly expired/unauthenticated, or no
 * credentials exist. Absent entry = no live probe was run for this status.
 */
const piHttpModeVisionVerdict = new WeakMap<CliHarnessStatus, boolean>();

async function probeLocalDeployCli(
  options?: CliHarnessOptions,
): Promise<CliHarnessStatus> {
  const meta = HARNESS_META.pi;
  const checkedAt = new Date().toISOString();
  const binSpec = resolveBinarySpecForHarness('pi', options);
  const binaryPath = resolveExecutableInPath(binSpec, options?.env);
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_CLI_PROBE_TIMEOUT_MS;

  const autoConfig = readLocalDeployAutoConfig(options?.env);
  const explicitBaseUrl = normalizeLocalBaseUrl(options?.localBaseUrl);
  const shouldProbeHttp = Boolean(explicitBaseUrl || autoConfig.baseUrl || options?.localFetchFn);

  let httpProbe: Awaited<ReturnType<typeof resolveAndProbeLocalDeploy>> | null =
    options?.precomputedLocalDeploy ?? null;
  if (!httpProbe && shouldProbeHttp) {
    httpProbe = await resolveAndProbeLocalDeploy({
      env: options?.env,
      overrideBaseUrl: explicitBaseUrl,
      apiKey: options?.localApiKey,
      timeoutMs: Math.min(probeTimeoutMs, 1_500),
      fetchFn: options?.localFetchFn,
    });
  }

  // If live local OpenAI-compatible or Kapitsa /health endpoint is healthy, report ready immediately
  if (httpProbe?.healthy) {
    const svcLabel = httpProbe.serviceName || 'Local Service';
    const status: CliHarnessStatus = {
      id: 'pi',
      providerKind: 'pi_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath,
      installed: true,
      loggedIn: true,
      ready: true,
      authMode:
        httpProbe.probeKind === 'health_endpoint' ? 'local_health' : 'local_openai',
      statusText: `${svcLabel} ready (${httpProbe.baseUrl}).`,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
      baseUrl: httpProbe.baseUrl,
      availableModels: httpProbe.availableModels,
      hasApiKey: Boolean(options?.localApiKey?.trim()),
      checkedAt,
      probeError: null,
    };
    // hq#18 R5 P1: the healthy HTTP verdict proves TEXT inference only. When a
    // `pi` executable exists, run the SAME real CLI probe (`--version` exit code
    // + explicit unauthenticated / session-expired negation + local credentials)
    // that the execution path uses, in THIS SAME round (zero extra HTTP probes),
    // and record its verdict for the vision projection. A non-empty auth.json
    // can never override a failed process or an explicit "Session expired. Please
    // log in" negation - the status endpoint and the PDF receiver then agree.
    if (binaryPath) {
      const evidence = await probePiCliLoginEvidence(binaryPath, options);
      piHttpModeVisionVerdict.set(
        status,
        evidence.executableOk &&
          !evidence.explicitlyUnauthenticated &&
          evidence.hasAuth,
      );
    }
    return status;
  }

  // Otherwise check if underlying local CLI binary is installed & has real auth/credentials (CLI-only fallback)
  if (!binaryPath) {
    const effectiveBase =
      httpProbe?.baseUrl ?? autoConfig.baseUrl ?? DEFAULT_LOCAL_DEPLOY_BASE_URL;
    const statusText =
      httpProbe?.statusText ||
      `Local deployment service not reachable (${effectiveBase}).`;
    return {
      id: 'pi',
      providerKind: 'pi_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath: null,
      installed: Boolean(explicitBaseUrl || autoConfig.found),
      loggedIn: false,
      ready: false,
      authMode: 'none',
      statusText,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
      baseUrl: effectiveBase,
      availableModels: httpProbe?.availableModels ?? autoConfig.configuredModels,
      hasApiKey: Boolean(options?.localApiKey?.trim()),
      checkedAt,
      probeError: httpProbe?.error ?? null,
    };
  }

  // hq#18 R5 P1: the shared REAL CLI login probe (exit code + explicit
  // unauthenticated/session-expired negation + local credentials).
  const evidence = await probePiCliLoginEvidence(binaryPath, options);

  if (evidence.errnoCode === 'ENOENT' || evidence.errnoCode === 'EACCES') {
    const msg = 'Local deployment CLI binary not executable.';
    return {
      id: 'pi',
      providerKind: 'pi_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath: null,
      installed: false,
      loggedIn: false,
      ready: false,
      authMode: 'none',
      statusText: msg,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
      baseUrl: httpProbe?.baseUrl ?? autoConfig.baseUrl,
      availableModels: httpProbe?.availableModels ?? autoConfig.configuredModels,
      checkedAt,
      probeError: msg,
    };
  }

  const versionText = evidence.versionCombined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean);

  if (evidence.explicitlyUnauthenticated || !evidence.hasAuth) {
    const statusText =
      httpProbe?.error ||
      (evidence.explicitlyUnauthenticated && evidence.versionCombined
        ? evidence.versionCombined
        : null) ||
      'Local deployment runtime installed, but neither a live HTTP endpoint nor ~/.pi/agent auth credentials were detected.';
    return {
      id: 'pi',
      providerKind: 'pi_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath,
      installed: true,
      loggedIn: false,
      ready: false,
      authMode: 'none',
      ...(versionText ? { versionText } : {}),
      statusText,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
      baseUrl: httpProbe?.baseUrl ?? autoConfig.baseUrl,
      availableModels: httpProbe?.availableModels ?? autoConfig.configuredModels,
      checkedAt,
      probeError: httpProbe?.error ?? statusText,
    };
  }

  return {
    id: 'pi',
    providerKind: 'pi_cli',
    displayName: meta.displayName,
    binaryName: meta.binaryName,
    binaryPath,
    installed: true,
    loggedIn: true,
    ready: true,
    authMode: evidence.authMode,
    ...(versionText ? { versionText } : {}),
    statusText: autoConfig.serviceName
      ? `${autoConfig.serviceName} local runtime ready.`
      : 'Local deployment runtime ready.',
    loginHint: meta.loginHint,
    eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    baseUrl: httpProbe?.baseUrl ?? autoConfig.baseUrl,
    availableModels: httpProbe?.availableModels ?? autoConfig.configuredModels,
    checkedAt,
    probeError: null,
  };
}

async function probeDshCli(
  options?: CliHarnessOptions,
): Promise<CliHarnessStatus> {
  const meta = HARNESS_META.dsh;
  const checkedAt = new Date().toISOString();
  const binSpec = resolveBinarySpecForHarness('dsh', options);
  const binaryPath = resolveExecutableInPath(binSpec, options?.env);
  const probeTimeoutMs = options?.probeTimeoutMs ?? DEFAULT_CLI_PROBE_TIMEOUT_MS;
  const dshConfig = detectDshConfigPresence(options?.env);

  if (!binaryPath) {
    return {
      id: 'dsh',
      providerKind: 'dsh_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath: null,
      installed: false,
      loggedIn: false,
      ready: false,
      authMode: 'none',
      statusText: `DeepSeek Harness binary not found (${binSpec}).`,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
      checkedAt,
      probeError: null,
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
    const msg = `DeepSeek Harness binary not executable (${binSpec}).`;
    return {
      id: 'dsh',
      providerKind: 'dsh_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath: null,
      installed: false,
      loggedIn: false,
      ready: false,
      authMode: 'none',
      statusText: msg,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
      checkedAt,
      probeError: msg,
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
    const statusText =
      `${helpProbe.stdout}\n${helpProbe.stderr}`.trim() ||
      'DeepSeek Harness installed, but no active login session detected.';
    return {
      id: 'dsh',
      providerKind: 'dsh_cli',
      displayName: meta.displayName,
      binaryName: meta.binaryName,
      binaryPath,
      installed: true,
      loggedIn: false,
      ready: false,
      authMode: 'none',
      ...(versionText ? { versionText } : {}),
      statusText,
      loginHint: meta.loginHint,
      eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
      checkedAt,
      probeError: statusText,
    };
  }

  // NEVER classify `--help` exit 0 alone as `loggedIn: true` or `ready: true`;
  // require real ~/.dsh login/config state or DEEPSEEK_API_KEY.
  const loggedIn = dshConfig.hasLoginState;
  const statusText = loggedIn
    ? versionText
      ? `DeepSeek Harness ready (${versionText} · ~/.dsh session detected).`
      : 'DeepSeek Harness ready (~/.dsh session detected).'
    : 'DeepSeek Harness installed, but no ~/.dsh login session or API key was detected.';
  return {
    id: 'dsh',
    providerKind: 'dsh_cli',
    displayName: meta.displayName,
    binaryName: meta.binaryName,
    binaryPath,
    installed: true,
    loggedIn,
    ready: loggedIn,
    authMode: loggedIn ? 'dsh_session' : 'none',
    ...(versionText ? { versionText } : {}),
    statusText,
    loginHint: meta.loginHint,
    eligibleSlots: [...CLI_ELIGIBLE_SLOTS],
    checkedAt,
    probeError: loggedIn ? null : statusText,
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
    case 'pi':
      return probeLocalDeployCli(options);
    case 'claude':
      return probeClaudeCli(options);
    case 'dsh':
      return probeDshCli(options);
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
  const readyList = harnesses.filter((h) => h.installed && h.loggedIn && h.ready);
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
  if (/^(?:default|auto|(?:agy|codex|pi|claude|dsh|local)-default)$/i.test(clean)) {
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
 * Extracts final assistant text from `dsh --profile headless` stdout, supporting
 * both plain final text and `--json` NDJSON event streams seamlessly.
 */
export function parseDshHeadlessOutput(rawStdout: string): string {
  const trimmed = (rawStdout ?? '').trim();
  if (!trimmed) return '';

  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return '';

  // Single JSON object or plain text that is NOT an NDJSON event stream -> return verbatim
  const parsedEvents: Array<Record<string, unknown>> = [];
  let looksLikeEventStream = false;
  for (const line of lines) {
    if (!line.startsWith('{') || !line.endsWith('}')) {
      return trimmed;
    }
    try {
      const obj = JSON.parse(line) as unknown;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        return trimmed;
      }
      const rec = obj as Record<string, unknown>;
      if (
        typeof rec.type === 'string' ||
        typeof rec.event === 'string' ||
        typeof rec.role === 'string'
      ) {
        looksLikeEventStream = true;
      }
      parsedEvents.push(rec);
    } catch {
      return trimmed;
    }
  }

  if (!looksLikeEventStream || parsedEvents.length === 0) {
    return trimmed;
  }

  let finalText = '';
  const deltas: string[] = [];
  for (const ev of parsedEvents) {
    const kind = String(ev.type ?? ev.event ?? '').toLowerCase();
    const textCandidate =
      typeof ev.text === 'string'
        ? ev.text
        : typeof ev.delta === 'string'
          ? ev.delta
          : typeof ev.content === 'string'
            ? ev.content
            : typeof ev.output === 'string'
              ? ev.output
              : typeof ev.result === 'string'
                ? ev.result
                : ev.message &&
                    typeof ev.message === 'object' &&
                    typeof (ev.message as Record<string, unknown>).content === 'string'
                  ? ((ev.message as Record<string, unknown>).content as string)
                  : '';
    if (!textCandidate) continue;
    if (
      kind.includes('final') ||
      kind.includes('result') ||
      kind.includes('done') ||
      kind.includes('complete') ||
      kind === 'assistant_message' ||
      ev.role === 'assistant'
    ) {
      finalText = textCandidate;
    } else if (kind.includes('delta') || kind.includes('chunk') || kind.includes('text')) {
      deltas.push(textCandidate);
    }
  }

  return (finalText || deltas.join('') || trimmed).trim();
}

/**
 * Unified adapter capable of executing structured JSON generation, autonomous agent turns,
 * and connectivity probes against `codex` (`codex_cli`), `agy` (`antigravity_acp`),
 * Local Deploy (`pi_cli`), `claude` (`claude_cli`), and `dsh` (`dsh_cli`).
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
      case 'pi':
        return [
          '-p',
          ...(cleanModel ? ['--model', cleanModel] : []),
        ];
      case 'dsh':
        return [
          '--profile',
          'headless',
          ...(cleanModel ? ['--model', cleanModel] : []),
          '-',
        ];
      default:
        return [];
    }
  }

  private async executePromptSubprocessDetailed(
    modelId: string | undefined,
    fullPrompt: string,
    signal?: AbortSignal,
    exactModelRequired = false,
  ): Promise<{
    text: string;
    requestedModel: string | null;
    effectiveModel: string;
    downgraded: boolean;
    downgradeReason: string | null;
  }> {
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

    const requestedRaw = modelId?.trim() || null;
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

      return this.harnessId === 'dsh'
        ? parseDshHeadlessOutput(res.stdout)
        : res.stdout.trim();
    };

    try {
      const text = await invokeOnce(cleanModel, false);
      return {
        text,
        requestedModel: requestedRaw,
        effectiveModel: cleanModel || 'default',
        downgraded: false,
        downgradeReason: null,
      };
    } catch (err) {
      if (signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);

      if (cleanModel && isUnsupportedModelFailure(msg)) {
        if (exactModelRequired) {
          throw Object.assign(
            new Error(
              `Requested model "${cleanModel}" is unsupported by ${HARNESS_META[this.harnessId].displayName}: ${msg}`,
            ),
            { code: 'MODEL_NOT_FOUND' },
          );
        }
        const text = await invokeOnce('', false);
        return {
          text,
          requestedModel: requestedRaw,
          effectiveModel: 'default',
          downgraded: true,
          downgradeReason: `Requested model "${cleanModel}" is unsupported; fell back to ${HARNESS_META[this.harnessId].displayName} default.`,
        };
      }

      if (
        this.harnessId === 'claude' &&
        /output-format|unknown option/i.test(msg)
      ) {
        const text = await invokeOnce(cleanModel, true);
        return {
          text,
          requestedModel: requestedRaw,
          effectiveModel: cleanModel || 'default',
          downgraded: false,
          downgradeReason: null,
        };
      }

      throw err;
    }
  }

  private async executePromptSubprocess(
    modelId: string | undefined,
    fullPrompt: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const detailed = await this.executePromptSubprocessDetailed(
      modelId,
      fullPrompt,
      signal,
      false,
    );
    return detailed.text;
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
    baseUrl?: string | null;
    apiKey?: string | null;
    timeoutSec?: number | null;
    timeoutMs?: number | null;
    exactModelRequired?: boolean;
  }): Promise<TestProviderResponse> {
    const started = Date.now();
    const checkedAt = new Date().toISOString();
    const meta = HARNESS_META[this.harnessId];
    const requestedModel = opts?.modelId?.trim() || null;

    if (opts?.slot && !CLI_ELIGIBLE_SLOTS.includes(opts.slot)) {
      const msg = `${meta.displayName} only supports text slots (${CLI_ELIGIBLE_SLOTS.join(', ')}); slot "${opts.slot}" requires Gemini, an OpenAI-compatible endpoint, or local deterministic embedding.`;
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: msg,
        error: msg,
        errorKind: 'unknown',
        serviceReachable: false,
        modelInCatalog: null,
        inferenceVerified: false,
        embeddingVerified: false,
        capability: 'cli_text',
        checkedAt,
        requestedModel,
        effectiveModel: null,
        catalogModels: [...meta.defaultModels],
        detectedModels: [...meta.defaultModels],
      };
    }

    if (this.harnessId === 'agy') {
      const adapter = new AntigravityAcpProviderAdapter({
        agyPath: this.options.agyPath,
        scratchDir: this.options.scratchDir,
        statusTimeoutMs: this.options.probeTimeoutMs,
        env: this.options.env as NodeJS.ProcessEnv | undefined,
      });
      return adapter.testConnection({
        slot: opts?.slot,
        modelId: opts?.modelId,
        exactModelRequired: opts?.exactModelRequired,
      });
    }

    if (this.harnessId === 'codex') {
      const adapter = new CodexCliProviderAdapter({
        codexPath: this.options.codexPath,
        scratchDir: this.options.scratchDir,
        statusTimeoutMs: this.options.probeTimeoutMs,
        env: this.options.env as NodeJS.ProcessEnv | undefined,
      });
      return adapter.testConnection({
        slot: opts?.slot,
        modelId: opts?.modelId,
        exactModelRequired: opts?.exactModelRequired,
      });
    }

    if (this.harnessId === 'pi') {
      const rawRequestedBase =
        typeof opts?.baseUrl === 'string'
          ? opts.baseUrl.trim()
          : typeof this.options.localBaseUrl === 'string'
            ? this.options.localBaseUrl.trim()
            : '';

      if (rawRequestedBase && !normalizeOrigin(rawRequestedBase)) {
        const msg =
          'Invalid Base URL (expected http:// or https://, e.g. http://127.0.0.1:8000/v1).';
        return {
          ok: false,
          latencyMs: Math.max(1, Date.now() - started),
          errorKind: 'invalid_url',
          error: msg,
          message: msg,
          serviceReachable: false,
          modelInCatalog: null,
          inferenceVerified: false,
          embeddingVerified: false,
          capability: opts?.slot === 'embedding' ? 'embedding' : 'chat',
          checkedAt,
          requestedModel,
          effectiveModel: null,
          catalogModels: [],
          detectedModels: [],
        };
      }

      const explicitBase = normalizeLocalBaseUrl(rawRequestedBase || null);
      const autoConfig = readLocalDeployAutoConfig(this.options.env);
      const effectiveTimeoutSec = normalizeLocalTimeoutSec(
        opts?.timeoutSec,
        DEFAULT_LOCAL_DEPLOY_TIMEOUT_SEC,
      );
      const effectiveTimeoutMs =
        typeof opts?.timeoutMs === 'number' && opts.timeoutMs > 0
          ? opts.timeoutMs
          : opts?.timeoutSec !== undefined && opts?.timeoutSec !== null
            ? effectiveTimeoutSec * 1000
            : (this.options.probeTimeoutMs ?? effectiveTimeoutSec * 1000);
      const effectiveApiKey =
        opts?.apiKey !== undefined ? opts.apiKey : this.options.localApiKey;

      const targetUrl =
        explicitBase ??
        autoConfig.baseUrl ??
        (this.options.piPath ? null : DEFAULT_LOCAL_DEPLOY_BASE_URL);

      if (targetUrl) {
        const probe = await probeLocalDeployEndpoint({
          baseUrl: targetUrl,
          apiKey: effectiveApiKey,
          configuredModels:
            targetUrl === autoConfig.baseUrl ? autoConfig.configuredModels : [],
          timeoutMs: effectiveTimeoutMs,
          fetchFn: this.options.localFetchFn,
        });
        if (!probe.ok) {
          if (explicitBase || !this.options.piPath) {
            return {
              ok: false,
              latencyMs: probe.latencyMs,
              message: probe.statusText,
              error: probe.statusText,
              errorKind: probe.errorKind ?? 'network_unreachable',
              serviceReachable: probe.reachable,
              modelInCatalog: null,
              inferenceVerified: false,
              embeddingVerified: false,
              capability: opts?.slot === 'embedding' ? 'embedding' : 'chat',
              checkedAt,
              requestedModel,
              effectiveModel: null,
              catalogModels: probe.detectedModels,
              ...(probe.httpStatus !== undefined ? { httpStatus: probe.httpStatus } : {}),
              timeoutSec: probe.timeoutSec ?? effectiveTimeoutSec,
              ...(probe.detectedModels.length > 0
                ? { detectedModels: probe.detectedModels }
                : {}),
            };
          }
        } else {
          // Stage 3: Execute minimal inference/embedding against the local OpenAI endpoint —
          // NEVER mark ok: true or inferenceVerified: true solely from /models or /health!
          const targetInferenceModel =
            (requestedModel && requestedModel !== 'default' ? requestedModel : null) ||
            probe.detectedModels[0] ||
            autoConfig.defaultModel ||
            meta.defaultModels[0] ||
            'default';
          const openaiAdapter = new OpenAICompatibleProviderAdapter({
            baseUrl: targetUrl,
            apiKey: effectiveApiKey,
            timeoutMs: effectiveTimeoutMs,
            fetchFn: this.options.localFetchFn,
          });
          const inferenceRes = await openaiAdapter.testConnection({
            modelId: targetInferenceModel,
            slot: opts?.slot,
            exactModelRequired: opts?.exactModelRequired,
          });
          const mergedCatalog = Array.from(
            new Set([
              ...(inferenceRes.catalogModels ?? []),
              ...probe.detectedModels,
            ]),
          ).slice(0, 20);
          return {
            ...inferenceRes,
            requestedModel,
            timeoutSec: effectiveTimeoutSec,
            catalogModels: mergedCatalog,
            ...(mergedCatalog.length > 0 ? { detectedModels: mergedCatalog } : {}),
          };
        }
      } else if (this.options.localFetchFn) {
        const resolved = await resolveAndProbeLocalDeploy({
          env: this.options.env,
          apiKey: effectiveApiKey,
          timeoutMs: effectiveTimeoutMs,
          fetchFn: this.options.localFetchFn,
        });
        if (resolved.healthy && resolved.baseUrl) {
          const targetInferenceModel =
            (requestedModel && requestedModel !== 'default' ? requestedModel : null) ||
            resolved.availableModels[0] ||
            resolved.defaultModel ||
            'default';
          const openaiAdapter = new OpenAICompatibleProviderAdapter({
            baseUrl: resolved.baseUrl,
            apiKey: effectiveApiKey,
            timeoutMs: effectiveTimeoutMs,
            fetchFn: this.options.localFetchFn,
          });
          const inferenceRes = await openaiAdapter.testConnection({
            modelId: targetInferenceModel,
            slot: opts?.slot,
            exactModelRequired: opts?.exactModelRequired,
          });
          const mergedCatalog = Array.from(
            new Set([
              ...(inferenceRes.catalogModels ?? []),
              ...resolved.availableModels,
            ]),
          ).slice(0, 20);
          return {
            ...inferenceRes,
            requestedModel,
            timeoutSec: effectiveTimeoutSec,
            catalogModels: mergedCatalog,
            ...(mergedCatalog.length > 0 ? { detectedModels: mergedCatalog } : {}),
          };
        }
      }
    }

    const status = await this.getStatus();
    const knownModels =
      status.availableModels && status.availableModels.length > 0
        ? [...status.availableModels]
        : [...meta.defaultModels];

    if (!status.installed) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: status.statusText,
        error: status.statusText,
        errorKind: 'network_unreachable',
        serviceReachable: false,
        modelInCatalog: null,
        inferenceVerified: false,
        embeddingVerified: false,
        capability: 'cli_text',
        checkedAt,
        requestedModel,
        effectiveModel: null,
        catalogModels: [],
        detectedModels: [],
      };
    }

    if (!status.ready) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: `${status.statusText} (${status.loginHint})`,
        error: status.statusText,
        errorKind: 'cli_not_logged_in',
        serviceReachable: true,
        modelInCatalog: null,
        inferenceVerified: false,
        embeddingVerified: false,
        capability: 'cli_text',
        checkedAt,
        requestedModel,
        effectiveModel: null,
        catalogModels: knownModels,
        detectedModels: knownModels,
      };
    }

    try {
      const execOut = await this.executePromptSubprocessDetailed(
        requestedModel ?? undefined,
        'Connectivity probe. Reply with OK.',
        undefined,
        Boolean(opts?.exactModelRequired),
      );
      const latencyMs = Math.max(1, Date.now() - started);
      return {
        ok: true,
        latencyMs,
        message: `${meta.displayName} ready (${status.authMode}, ${execOut.effectiveModel}): ${status.statusText}`,
        serviceReachable: true,
        modelInCatalog: null,
        inferenceVerified: true,
        embeddingVerified: false,
        capability: 'cli_text',
        checkedAt,
        requestedModel,
        effectiveModel: execOut.effectiveModel,
        downgradeReason: execOut.downgradeReason,
        error: null,
        catalogModels: knownModels,
        detectedModels: knownModels,
      };
    } catch (err) {
      const latencyMs = Math.max(1, Date.now() - started);
      const rawMessage = scrubSecretFromMessage(
        err instanceof Error ? err.message : String(err),
        opts?.apiKey,
      );
      const code = (err as { code?: string } | null)?.code;
      const errorKind: TestProviderErrorKind =
        code === 'MODEL_NOT_FOUND' || isUnsupportedModelFailure(rawMessage)
          ? 'model_not_found'
          : /timed?\s*out/i.test(rawMessage)
            ? 'timeout'
            : EXPLICIT_UNAUTHENTICATED_RE.test(rawMessage)
              ? 'cli_not_logged_in'
              : 'inference_failed';
      return {
        ok: false,
        latencyMs,
        message: `${meta.displayName} verification failed: ${rawMessage}`,
        error: rawMessage,
        errorKind,
        serviceReachable: true,
        modelInCatalog: errorKind === 'model_not_found' ? false : null,
        inferenceVerified: false,
        embeddingVerified: false,
        capability: 'cli_text',
        checkedAt,
        requestedModel,
        effectiveModel: null,
        downgradeReason: null,
        catalogModels: knownModels,
        detectedModels: knownModels,
      };
    }
  }
}

// --- Channel C: Vision CLI Harness Extensions (additive; text-only slot guardrails preserved) ---

export type VisionCliProtocol =
  | 'acp_image'
  | 'codex_exec_image'
  | 'pi_at_file'
  | 'claude_cli'
  | 'dsh_headless';

export const VISION_CLI_HARNESS_PRIORITY: ReadonlyArray<CliHarnessId> = [
  'agy',
  'codex',
  'pi',
  'claude',
  'dsh',
];

const HARNESS_VISION_PROTOCOL: Record<CliHarnessId, VisionCliProtocol> = {
  codex: 'codex_exec_image',
  agy: 'acp_image',
  pi: 'pi_at_file',
  claude: 'claude_cli',
  dsh: 'dsh_headless',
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
  return visionHarnessesFromStatuses(all, options?.env);
}

/**
 * hq#18 R3 P1-4 + R4 P1-1: decides whether a `pi` harness entry can receive images
 * via the `pi` executable (`pi -p @image`). The executable must exist AND a REAL
 * CLI credential check must have verified the login.
 *
 * A healthy HTTP endpoint (`authMode: local_openai` / `local_health`) proves TEXT
 * inference only - the HTTP branch of the local-deploy probe returns before the
 * version/login checks. R3 therefore rejected every HTTP-mode `pi` entry, which
 * wrongly hid a genuinely LOGGED-IN `pi` binary (the runtime re-probe inside
 * `parsePdfWithHostCliVision` still found its credentials and handed it the
 * images). R4 now decides this capability independently of the stored authMode: for the
 * HTTP short-circuit the SAME evidence the execution-time re-probe uses is
 * checked directly - an existing executable plus `detectPiAuthPresence`
 * credentials (`~/.pi/agent/auth.json` / `models.json` / provider API keys). No
 * binary -> not vision capable; binary without a real CLI login -> not vision
 * capable (text/HTTP capability is unaffected).
 *
 * R5 P1 tightens the HTTP short-circuit further: the local-deploy probe now
 * runs the SAME real CLI login probe (`--version` exit code + explicit
 * unauthenticated / session-expired negation + credentials) in the SAME round
 * and records its verdict per status (internal WeakMap - never a public DTO
 * field). That recorded verdict wins over the credentials-only check, so a
 * non-empty `auth.json` can NEVER make a session-expired / failing `pi`
 * binary vision-ready while the health HTTP endpoint stays healthy.
 */
function piHasCliImageCapability(
  status: CliHarnessStatus,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): boolean {
  if (!status.binaryPath) return false;
  const authMode = (status.authMode ?? '').trim().toLowerCase();
  if (authMode !== 'local_openai' && authMode !== 'local_health') return true;
  // HTTP short-circuit: prefer the SAME-ROUND real CLI probe verdict recorded by
  // the local-deploy probe (process failure or explicit negation always wins over
  // existing credentials). Fall back to the credentials-only check only when no
  // live probe verdict exists for this status object.
  const recordedVerdict = piHttpModeVisionVerdict.get(status);
  if (recordedVerdict !== undefined) return recordedVerdict;
  return detectPiAuthPresence(env).hasAuth;
}

/**
 * Projects already-probed CLI harness statuses (e.g. the model router's same-round
 * probe result) onto the vision harness list WITHOUT probing anything again.
 */
export function visionHarnessesFromStatuses(
  all: ReadonlyArray<CliHarnessStatus>,
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): VisionCliHarnessInfo[] {
  const byId = new Map<CliHarnessId, CliHarnessStatus>(all.map((h) => [h.id, h]));

  const out: VisionCliHarnessInfo[] = [];
  for (const id of VISION_CLI_HARNESS_PRIORITY) {
    const status = byId.get(id);
    if (!status) continue;
    // Vision needs the executable (`pi -p @image`) AND real CLI login evidence: a Pi
    // entry that is only an HTTP local-model endpoint (no binary, or an unverified
    // `local_openai` / `local_health` auth mode) can run text but can never receive
    // images, so it must not count as a ready vision harness.
    const visionCapable = status.id !== 'pi' || piHasCliImageCapability(status, env);
    out.push({
      id: status.id,
      providerKind: status.providerKind,
      displayName: status.displayName,
      binaryPath: status.binaryPath,
      installed: status.installed && visionCapable,
      loggedIn: status.loggedIn,
      ready: status.ready && visionCapable,
      protocol: HARNESS_VISION_PROTOCOL[status.id],
      statusText: visionCapable
        ? status.statusText
        : status.binaryPath
          ? 'Pi CLI executable failed the real CLI login probe (process failure, expired session, or no verified `pi` CLI login): it cannot receive images (vision needs a logged-in `pi` executable).'
          : 'Pi CLI binary not found: the configured local model is HTTP-only and cannot receive images (vision needs the `pi` executable).',
    });
  }
  return out;
}

export interface DshAcpTurnInput {
  systemInstruction: string;
  userPrompt: string;
  modelId?: string;
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface DshAcpTurnResult {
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
 * Runs a single turn over `dsh --profile acp` JSON-RPC stdio (standard Agent Client Protocol),
 * reusing the host `~/.dsh` login session with zero extra paid API keys and cleaning up temp state in `finally`.
 */
export async function runDshAcpTurn(
  input: DshAcpTurnInput,
  options?: CliHarnessOptions,
): Promise<DshAcpTurnResult> {
  if (input.signal?.aborted) {
    const abortErr = new Error('DeepSeek Harness ACP turn aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const binSpec = resolveBinarySpecForHarness('dsh', options);
  const binaryPath = resolveExecutableInPath(binSpec, options?.env);
  if (!binaryPath) {
    throw new Error(`DeepSeek Harness binary not found (${binSpec}).`);
  }

  const spawnTarget = resolveCliSpawnTarget(binaryPath, ['--profile', 'acp'], {
    env: options?.env,
  }) ?? {
    command: binaryPath,
    args: ['--profile', 'acp'],
    shell: false as const,
  };

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldnotes-dsh-acp-'));
  const childEnv: NodeJS.ProcessEnv = {
    ...buildIsolatedChildEnv(tempDir, options?.env),
    ...(spawnTarget && 'extraEnv' in spawnTarget && spawnTarget.extraEnv ? spawnTarget.extraEnv : {}),
  };
  const timeoutMs =
    input.timeoutMs ?? options?.execTimeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;
  const graceMs = options?.killGraceMs ?? CLI_KILL_GRACE_MS;

  const child = spawn(spawnTarget.command, spawnTarget.args, {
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
    if (
      Buffer.byteLength(stdoutBuf, 'utf8') + Buffer.byteLength(chunk, 'utf8') <=
      MAX_CLI_STDOUT_BYTES
    ) {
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
        if (
          parsed.method === 'session/update' &&
          parsed.params &&
          typeof parsed.params === 'object'
        ) {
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
            ? {
                jsonrpc: '2.0',
                id: parsed.id,
                result: { outcome: { outcome: 'cancelled' } },
              }
            : {
                jsonrpc: '2.0',
                id: parsed.id,
                error: {
                  code: -32601,
                  message: `Unsupported client method "${parsed.method}"`,
                },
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
              `DeepSeek Harness ACP RPC error${errObj.code !== undefined ? ` (${errObj.code})` : ''}: ${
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
      rejectAll(
        new Error(
          `Failed to launch DeepSeek Harness ACP (${binaryPath} --profile acp): ${err.message}`,
        ),
      );
      resolveExit();
    });
    child.on('close', (code) => {
      closed = true;
      if (pending.size > 0) {
        rejectAll(
          new Error(
            `DeepSeek Harness ACP exited unexpectedly (code ${String(code)}): ${stderrText.trim().slice(0, 400)}`,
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
      return Promise.reject(
        new Error('DeepSeek Harness ACP stdio session is already closed.'),
      );
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const makeAbortErr = () => {
        const err = new Error('DeepSeek Harness ACP turn aborted.');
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
          entry.reject(
            new Error(
              `DeepSeek Harness ACP "${method}" timed out after ${reqTimeoutMs}ms.`,
            ),
          );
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
    await rpcRequest(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'fieldnotes-studio', version: '1.0.0' },
        clientCapabilities: {},
      },
      Math.min(15_000, timeoutMs),
    );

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
        : 'dsh-acp-session-1';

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
        prompt: [{ type: 'text', text: composedPrompt }],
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

export interface DshVisionTurnInput {
  systemInstruction: string;
  userPrompt: string;
  imagePaths: string[];
  modelId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Runs a vision turn via DeepSeek Harness headless CLI (`dsh --profile headless -`),
 * referencing attached temporary image path(s) over stdin with `shell: false`.
 */
export async function runDshVisionTurn(
  input: DshVisionTurnInput,
  options?: CliHarnessOptions,
): Promise<{ replyText: string }> {
  if (!input.imagePaths || input.imagePaths.length === 0) {
    throw new Error('DeepSeek Harness vision turn requires at least one image path.');
  }
  if (input.signal?.aborted) {
    const abortErr = new Error('DeepSeek Harness vision turn aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  const binSpec = resolveBinarySpecForHarness('dsh', options);
  const binaryPath = resolveExecutableInPath(binSpec, options?.env);
  if (!binaryPath) {
    throw new Error(`DeepSeek Harness binary not found (${binSpec}).`);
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

  const invokeOnce = async (modelArg: string): Promise<string> => {
    const args: string[] = [
      '--profile',
      'headless',
      ...(modelArg ? ['--model', modelArg] : []),
      '-',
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
      const abortErr = new Error('DeepSeek Harness vision turn aborted.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (res.timedOut) {
      throw new Error(`DeepSeek Harness vision turn timed out after ${timeoutMs}ms.`);
    }
    if (!res.ok) {
      const detail = `${res.stderr}\n${res.stdout}`.trim().slice(-600);
      throw new Error(
        `DeepSeek Harness vision exited with code ${String(res.code)}: ${detail}`,
      );
    }
    return parseDshHeadlessOutput(res.stdout);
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

