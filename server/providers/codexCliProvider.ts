import {
  spawn,
  type ChildProcess,
  type ChildProcessByStdio,
} from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type {
  CodexCliStatus,
  TaskModelSlot,
  TestProviderResponse,
} from '../../src/domain/apiTypes';
import { zodToStrictJsonSchema, type StructuredGenerateInput } from '../skills/types';
import {
  applyEnrichedPathToEnv,
  resolveCliBinaryPath,
  resolveCliSpawnTarget,
} from './cliExecutableResolver';
import { extractJsonPayload } from './crypto';

export const CODEX_ELIGIBLE_SLOTS: ReadonlyArray<TaskModelSlot> = [
  'fast_extract',
  'deep_reasoning',
];

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_EXEC_TIMEOUT_MS = 180_000;
const KILL_GRACE_MS = 1_500;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024; // 4 MB
const MAX_STDERR_BYTES = 1 * 1024 * 1024; // 1 MB

export interface CodexCliProviderOptions {
  codexPath?: string;
  scratchDir?: string;
  statusTimeoutMs?: number;
  execTimeoutMs?: number;
  extraExecArgs?: string[];
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_CODEX_LOGIN_HINT =
  'Run `codex login` in your local terminal to reuse your ChatGPT Plus/Pro subscription for text reasoning slots.';

function resolveCodexBinarySpec(options?: CodexCliProviderOptions): string {
  const envSource = options?.env ?? process.env;
  return options?.codexPath?.trim() || envSource.FIELDNOTES_CODEX_PATH?.trim() || 'codex';
}

function resolveExecutablePath(
  binarySpec: string,
  env?: NodeJS.ProcessEnv,
): string | null {
  return resolveCliBinaryPath(binarySpec, { env });
}

async function createIsolatedTurnDir(
  options?: CodexCliProviderOptions,
): Promise<string> {
  const explicitScratch = options?.scratchDir?.trim();
  if (explicitScratch) {
    const baseDir = path.resolve(explicitScratch);
    await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
    return fs.mkdtemp(path.join(baseDir, 'turn-'));
  }
  return fs.mkdtemp(path.join(os.tmpdir(), 'fieldnotes-codex-'));
}

function buildSafeChildEnv(
  tempDir: string,
  baseEnv?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const source = baseEnv ?? process.env;
  const rawBasePath = source.PATH !== undefined ? source.PATH : process.env.PATH;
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

function spawnResolvedCli(
  binOrSpec: string,
  args: string[],
  cwd: string,
  childEnv: NodeJS.ProcessEnv,
  stdio: ['pipe', 'pipe', 'pipe'],
): ChildProcessByStdio<Writable, Readable, Readable>;
function spawnResolvedCli(
  binOrSpec: string,
  args: string[],
  cwd: string,
  childEnv: NodeJS.ProcessEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
): ChildProcessByStdio<null, Readable, Readable>;
function spawnResolvedCli(
  binOrSpec: string,
  args: string[],
  cwd: string,
  childEnv: NodeJS.ProcessEnv,
  stdio: ['ignore' | 'pipe', 'pipe', 'pipe'],
): ChildProcess {
  const target = resolveCliSpawnTarget(binOrSpec, args, { env: childEnv });
  const command = target ? target.command : binOrSpec;
  const finalArgs = target ? target.args : args;
  const mergedEnv = target?.extraEnv
    ? { ...childEnv, ...target.extraEnv }
    : childEnv;
  return spawn(command, finalArgs, {
    cwd,
    env: mergedEnv,
    shell: false,
    stdio: stdio as ['pipe', 'pipe', 'pipe'],
  });
}

function terminateChildWithGrace(
  child: ReturnType<typeof spawn>,
  graceMs = KILL_GRACE_MS,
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

function appendCappedStderr(current: string, chunk: string): string {
  const next = current + chunk;
  if (Buffer.byteLength(next, 'utf8') <= MAX_STDERR_BYTES) {
    return next;
  }
  const halfChars = Math.floor(MAX_STDERR_BYTES / 4);
  return `${next.slice(0, halfChars)}\n...[truncated]...\n${next.slice(-halfChars)}`;
}

function appendCappedStdout(
  current: string,
  currentBytes: number,
  chunk: string,
): { text: string; bytes: number } {
  if (currentBytes >= MAX_STDOUT_BYTES) {
    return { text: current, bytes: currentBytes };
  }
  const chunkBytes = Buffer.byteLength(chunk, 'utf8');
  if (currentBytes + chunkBytes <= MAX_STDOUT_BYTES) {
    return { text: current + chunk, bytes: currentBytes + chunkBytes };
  }
  const remaining = MAX_STDOUT_BYTES - currentBytes;
  const slice = Buffer.from(chunk, 'utf8').subarray(0, remaining).toString('utf8');
  return { text: current + slice, bytes: MAX_STDOUT_BYTES };
}

function classifyAuthMode(statusOutput: string): CodexCliStatus['authMode'] {
  const lower = statusOutput.toLowerCase();
  if (/\bagent[ _-]?identity\b|\bworkload\b/.test(lower)) {
    return 'agent_identity';
  }
  if (/\bapi[ _-]?key\b|\bsk-[a-z0-9_-]*/.test(lower)) {
    return 'api_key';
  }
  if (/\bchatgpt\b|\bplus\b|\bpro\b|\boauth\b|\bsubscription\b/.test(lower)) {
    return 'chatgpt';
  }
  return 'unknown';
}

/**
 * Probes official local `codex login status` without EVER reading or touching `~/.codex/auth.json`.
 */
export async function getCodexCliStatus(
  options?: CodexCliProviderOptions,
): Promise<CodexCliStatus> {
  const codexSpec = resolveCodexBinarySpec(options);
  const resolvedBin = resolveExecutablePath(codexSpec, options?.env);
  if (!resolvedBin) {
    return {
      installed: false,
      loggedIn: false,
      authMode: 'none',
      binaryPath: null,
      statusText: `Codex CLI binary not found (${codexSpec}).`,
      eligibleSlots: [...CODEX_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_CODEX_LOGIN_HINT,
    };
  }

  const timeout = options?.statusTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const tempDir = await createIsolatedTurnDir(options);
  const childEnv = buildSafeChildEnv(tempDir, options?.env);

  try {
    return await new Promise<CodexCliStatus>((resolve) => {
      const child = spawnResolvedCli(
        resolvedBin,
        ['login', 'status'],
        tempDir,
        childEnv,
        ['ignore', 'pipe', 'pipe'],
      );

      let stdout = '';
      let stdoutBytes = 0;
      let stderr = '';
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildWithGrace(child, KILL_GRACE_MS);
      }, timeout);

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');

      child.stdout?.on('data', (chunk: string) => {
        const next = appendCappedStdout(stdout, stdoutBytes, chunk);
        stdout = next.text;
        stdoutBytes = next.bytes;
      });

      child.stderr?.on('data', (chunk: string) => {
        stderr = appendCappedStderr(stderr, chunk);
      });

      child.on('error', (err: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;

        if (err.code === 'ENOENT' || err.code === 'EACCES') {
          resolve({
            installed: false,
            loggedIn: false,
            authMode: 'none',
            binaryPath: null,
            statusText: `Codex CLI binary not found (${codexSpec}).`,
            eligibleSlots: [...CODEX_ELIGIBLE_SLOTS],
            loginHint: DEFAULT_CODEX_LOGIN_HINT,
          });
          return;
        }

        resolve({
          installed: true,
          loggedIn: false,
          authMode: 'none',
          binaryPath: resolvedBin,
          statusText: err.message || 'Codex CLI installed, but no active login session found.',
          eligibleSlots: [...CODEX_ELIGIBLE_SLOTS],
          loginHint: DEFAULT_CODEX_LOGIN_HINT,
        });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        if (settled) return;
        settled = true;

        const combined = `${stdout}\n${stderr}`.trim();

        if (timedOut || code !== 0) {
          resolve({
            installed: true,
            loggedIn: false,
            authMode: 'none',
            binaryPath: resolvedBin,
            statusText: combined || 'Codex CLI installed, but no active login session found.',
            eligibleSlots: [...CODEX_ELIGIBLE_SLOTS],
            loginHint: DEFAULT_CODEX_LOGIN_HINT,
          });
          return;
        }

        const lower = combined.toLowerCase();
        const explicitlyLoggedOut =
          /not logged in|logged out|unauthenticated|no active|not authenticated|please log in|run `codex login`|session expired/.test(
            lower,
          );

        if (explicitlyLoggedOut) {
          resolve({
            installed: true,
            loggedIn: false,
            authMode: 'none',
            binaryPath: resolvedBin,
            statusText: combined || 'Codex CLI installed, but no active login session found.',
            eligibleSlots: [...CODEX_ELIGIBLE_SLOTS],
            loginHint: DEFAULT_CODEX_LOGIN_HINT,
          });
          return;
        }

        resolve({
          installed: true,
          loggedIn: true,
          authMode: classifyAuthMode(combined),
          binaryPath: resolvedBin,
          statusText: combined || 'Logged in via local Codex CLI.',
          eligibleSlots: [...CODEX_ELIGIBLE_SLOTS],
          loginHint: DEFAULT_CODEX_LOGIN_HINT,
        });
      });
    });
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface CodexAgentMcpServerConfig {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface CodexAgentTurnInput {
  systemInstruction: string;
  userPrompt: string;
  modelId?: string;
  exactModelRequired?: boolean;
  cwd?: string;
  mcpServers?: CodexAgentMcpServerConfig[];
  signal?: AbortSignal;
  hasExternalSideEffects?: () => boolean;
  onTextDelta?: (delta: string) => void;
  onItemCompleted?: (text: string) => void;
}

export function isControlledLocalFieldnotesMcpOnly(
  mcpServers?: CodexAgentMcpServerConfig[],
): boolean {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) {
    return false;
  }
  return mcpServers.every((srv) => {
    if (!srv || srv.name !== 'fieldnotes') {
      return false;
    }
    const token = srv.env?.FIELDNOTES_MCP_TOKEN?.trim() ?? '';
    const rawUrl = srv.env?.FIELDNOTES_MCP_URL?.trim() ?? '';
    if (!token || !rawUrl) {
      return false;
    }
    try {
      const parsed = new URL(rawUrl);
      return (
        parsed.protocol === 'http:' &&
        parsed.hostname === '127.0.0.1' &&
        parsed.pathname === '/mcp'
      );
    } catch {
      return false;
    }
  });
}

export interface CodexAgentTurnResult {
  replyText: string;
  usedJsonEvents: boolean;
  effectiveModel?: string;
  downgraded?: boolean;
}

export interface CodexVisionExecInput {
  systemInstruction: string;
  userPrompt: string;
  imagePaths: string[];
  modelId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function encodeTomlStringArray(items: string[]): string {
  return `[${items.map((item) => JSON.stringify(item)).join(',')}]`;
}

function buildCodexMcpConfigArgs(mcpServers?: CodexAgentMcpServerConfig[]): string[] {
  if (!mcpServers || mcpServers.length === 0) return [];
  const args: string[] = [];
  for (const srv of mcpServers) {
    const cleanName = srv.name.replace(/[^A-Za-z0-9_-]/g, '_');
    args.push('-c', `mcp_servers.${cleanName}.command=${JSON.stringify(srv.command)}`);
    args.push('-c', `mcp_servers.${cleanName}.args=${encodeTomlStringArray(srv.args)}`);
    if (srv.env && Object.keys(srv.env).length > 0) {
      const pairs = Object.entries(srv.env)
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join(',');
      args.push('-c', `mcp_servers.${cleanName}.env={${pairs}}`);
    }
  }
  return args;
}

function makeAbortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export class CodexCliProviderAdapter {
  private readonly options: CodexCliProviderOptions;

  constructor(options: CodexCliProviderOptions = {}) {
    this.options = options;
  }

  async getStatus(): Promise<CodexCliStatus> {
    return getCodexCliStatus(this.options);
  }

  private normalizeRequestedModel(modelId?: string): string {
    const clean = (modelId ?? '').trim();
    if (!clean) return '';
    if (/^(?:default|auto|codex-default)$/i.test(clean)) {
      return '';
    }
    return clean;
  }

  private isUnsupportedCodexModelError(message: string): boolean {
    return /not supported when using codex with a chatgpt account|model metadata for .* not found|\bunsupported model\b|model .* not found/i.test(
      message,
    );
  }

  private hasReasoningEffortConfigArg(args?: ReadonlyArray<string>): boolean {
    if (!args || args.length === 0) return false;
    return args.some((arg) => /\bmodel_reasoning_effort\s*=/i.test(arg));
  }

  private resolveReasoningEffort(
    kind: 'fast_extract' | 'deep_reasoning' | 'agent',
  ): string {
    if (this.hasReasoningEffortConfigArg(this.options.extraExecArgs)) {
      return '';
    }
    const envSource = this.options.env ?? process.env;
    const raw =
      kind === 'fast_extract'
        ? envSource.FIELDNOTES_CODEX_FAST_REASONING_EFFORT?.trim() || 'low'
        : kind === 'deep_reasoning'
          ? envSource.FIELDNOTES_CODEX_DEEP_REASONING_EFFORT?.trim() || 'medium'
          : envSource.FIELDNOTES_CODEX_AGENT_REASONING_EFFORT?.trim() || 'medium';
    if (!raw || /^(?:none|off|inherit|default)$/i.test(raw)) {
      return '';
    }
    return raw.replace(/[\r\n"']/g, '').trim();
  }

  private isUnsupportedReasoningEffortError(message: string): boolean {
    return /model_reasoning_effort|reasoning[_\s-]*effort.*(?:unsupported|invalid|unknown|unrecognized|not\s+supported|not\s+allowed|expected)|(?:unsupported|invalid|unknown|unrecognized|unexpected)\s+(?:config|override|value|option|flag|argument).*(?:reasoning|effort|-c\b)/i.test(
      message,
    );
  }

  private extractCodexErrorDetail(
    stderr: string,
    stdout: string,
    turnFailureMessage?: string,
  ): string {
    if (turnFailureMessage?.trim()) {
      return turnFailureMessage.trim().slice(0, 600);
    }
    const combined = `${stderr}\n${stdout}`.trim();
    const errorLines = Array.from(
      new Set(
        combined
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => /^ERROR:/i.test(line)),
      ),
    );
    if (errorLines.length > 0) {
      return errorLines.join(' | ').slice(0, 600);
    }
    return combined.slice(-600);
  }

  async runAgentTurn(input: CodexAgentTurnInput): Promise<CodexAgentTurnResult> {
    const initialModel = this.normalizeRequestedModel(input.modelId);
    let activeModel = initialModel;
    let activeReasoningEffort = this.resolveReasoningEffort('agent');
    const controlledLocalFieldnotes = isControlledLocalFieldnotesMcpOnly(input.mcpServers);
    let includeDisableApps = controlledLocalFieldnotes;
    let includeApprovalNever = controlledLocalFieldnotes;
    while (true) {
      try {
        const res = await this.runAgentTurnOnce(
          input,
          activeModel,
          activeReasoningEffort,
          { includeDisableApps, includeApprovalNever },
        );
        return {
          ...res,
          effectiveModel: activeModel || 'default',
          downgraded: Boolean(initialModel && !activeModel),
        };
      } catch (err) {
        if (input.signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') {
          throw err;
        }
        const canRetryBeforeSessionStart =
          (err as { canRetryBeforeSessionStart?: boolean } | null)?.canRetryBeforeSessionStart !==
            false &&
          (err as { allowConfigFallback?: boolean } | null)?.allowConfigFallback !== false &&
          !Boolean((err as { enteredExecutionPhase?: boolean } | null)?.enteredExecutionPhase) &&
          !Boolean(input.hasExternalSideEffects?.());
        if (!canRetryBeforeSessionStart) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        const isConfigParseFailure =
          /(?:unknown\s+(?:config\s+)?(?:field|key)|unrecognized\s+(?:option|argument|key)|unexpected\s+argument|invalid\s+(?:config|configuration|toml|value)|failed\s+to\s+parse|unsupported\s+(?:config|option|flag))/i.test(
            msg,
          ) || /\b(?:features\.apps|approval_policy)\b/i.test(msg);
        if (isConfigParseFailure) {
          let degraded = false;
          if (/\bfeatures\.apps\b/i.test(msg) && includeDisableApps) {
            includeDisableApps = false;
            degraded = true;
          }
          if (/\bapproval_policy\b/i.test(msg) && includeApprovalNever) {
            includeApprovalNever = false;
            degraded = true;
          }
          if (degraded) {
            continue;
          }
        }
        if (this.isUnsupportedReasoningEffortError(msg)) {
          if (!activeReasoningEffort) {
            throw err;
          }
          activeReasoningEffort = '';
          continue;
        }
        if (!input.exactModelRequired && activeModel && this.isUnsupportedCodexModelError(msg)) {
          activeModel = '';
          continue;
        }
        throw err;
      }
    }
  }

  private async runAgentTurnOnce(
    input: CodexAgentTurnInput,
    cleanModel: string,
    reasoningEffort = '',
    nonInteractiveOverrides: { includeDisableApps: boolean; includeApprovalNever: boolean } = {
      includeDisableApps: false,
      includeApprovalNever: false,
    },
  ): Promise<CodexAgentTurnResult> {
    if (input.signal?.aborted) {
      throw makeAbortError('Codex CLI agent turn aborted.');
    }

    const codexSpec = resolveCodexBinarySpec(this.options);
    const codexBin = resolveExecutablePath(codexSpec, this.options.env) ?? codexSpec;
    const turnDir = await createIsolatedTurnDir(this.options);

    const runToken = crypto.randomUUID();
    const outputPath = path.join(turnDir, `codex-agent-out-${runToken}.txt`);
    const execTimeoutMs = this.options.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;

    const fullPrompt = [input.systemInstruction.trim(), input.userPrompt.trim()]
      .filter(Boolean)
      .join('\n\n---\n\n');

    const effectiveCwd = input.cwd || turnDir;
    const mcpConfigArgs = buildCodexMcpConfigArgs(input.mcpServers);
    const nonInteractiveMcpArgs: string[] = [];
    if (nonInteractiveOverrides.includeDisableApps) {
      nonInteractiveMcpArgs.push('-c', 'features.apps=false');
    }
    if (nonInteractiveOverrides.includeApprovalNever) {
      nonInteractiveMcpArgs.push('-c', 'approval_policy="never"');
    }
    const args: string[] = [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '--sandbox',
      'read-only',
      '--json',
      ...(cleanModel ? ['--model', cleanModel] : []),
      ...(reasoningEffort
        ? ['-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`]
        : []),
      '-C',
      effectiveCwd,
      ...nonInteractiveMcpArgs,
      ...mcpConfigArgs,
      ...(this.options.extraExecArgs ?? []),
      '-o',
      outputPath,
      '-',
    ];

    try {
      let stdoutAccum = '';
      let stdoutBytes = 0;
      let lastAgentMessage = '';
      let turnFailureMessage = '';
      let usedJsonEvents = false;
      let enteredExecutionPhase = false;
      let allowConfigFallback = true;
      let canRetryBeforeSessionStart = true;

      await new Promise<void>((resolve, reject) => {
        const execChildEnv = buildSafeChildEnv(turnDir, this.options.env);
        const child = spawnResolvedCli(
          codexBin,
          args,
          turnDir,
          execChildEnv,
          ['pipe', 'pipe', 'pipe'],
        );

        let lineBuf = '';
        let stderr = '';
        let stdinError: Error | undefined;
        let settled = false;
        let pendingOutcome: (() => void) | null = null;

        const waitChildCloseOrFallback = (finish: () => void) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            finish();
            return;
          }
          pendingOutcome = finish;
          const postKillSafety = setTimeout(() => {
            if (pendingOutcome) {
              const fn = pendingOutcome;
              pendingOutcome = null;
              fn();
            }
          }, KILL_GRACE_MS + 350);
          postKillSafety.unref?.();
        };

        const onAbort = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            terminateChildWithGrace(child, KILL_GRACE_MS);
            waitChildCloseOrFallback(() =>
              reject(makeAbortError('Codex CLI agent turn aborted.')),
            );
          }
        };

        const timer = setTimeout(() => {
          input.signal?.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            terminateChildWithGrace(child, KILL_GRACE_MS);
            waitChildCloseOrFallback(() =>
              reject(
                Object.assign(
                  new Error(`Codex CLI agent turn timed out after ${execTimeoutMs}ms.`),
                  { enteredExecutionPhase, allowConfigFallback, canRetryBeforeSessionStart },
                ),
              ),
            );
          }
        }, execTimeoutMs);

        if (input.signal) {
          if (input.signal.aborted) {
            clearTimeout(timer);
            settled = true;
            terminateChildWithGrace(child, KILL_GRACE_MS);
            waitChildCloseOrFallback(() =>
              reject(makeAbortError('Codex CLI agent turn aborted.')),
            );
            return;
          }
          input.signal.addEventListener('abort', onAbort, { once: true });
        }

        const processJsonEventLine = (rawLine: string): void => {
          if (!rawLine || !rawLine.startsWith('{')) return;
          try {
            const evt = JSON.parse(rawLine) as {
              type?: string;
              message?: string;
              error?: { message?: string };
              item?: { type?: string; text?: string; message?: string };
              delta?: string;
            };
            usedJsonEvents = true;
            if (
              evt &&
              typeof evt === 'object' &&
              !Array.isArray(evt) &&
              ((typeof evt.type === 'string' && evt.type.trim().length > 0) ||
                Boolean(evt.delta) ||
                Boolean(evt.item) ||
                Boolean(evt.error) ||
                (typeof evt.message === 'string' && evt.message.trim().length > 0))
            ) {
              canRetryBeforeSessionStart = false;
              allowConfigFallback = false;
            }
            if (
              (typeof evt.type === 'string' &&
                (evt.type === 'turn.started' ||
                  evt.type === 'turn.completed' ||
                  evt.type.startsWith('item.'))) ||
              Boolean(evt.delta) ||
              Boolean(evt.item)
            ) {
              enteredExecutionPhase = true;
            }
            if (
              evt.type === 'item.completed' &&
              evt.item?.type === 'agent_message' &&
              typeof evt.item.text === 'string'
            ) {
              lastAgentMessage = evt.item.text;
              input.onItemCompleted?.(evt.item.text);
              input.onTextDelta?.(evt.item.text);
            } else if (evt.type === 'turn.failed' && typeof evt.error?.message === 'string') {
              turnFailureMessage = evt.error.message;
            } else if (evt.type === 'error' && typeof evt.message === 'string') {
              turnFailureMessage = evt.message;
            } else if (typeof evt.delta === 'string' && evt.delta) {
              input.onTextDelta?.(evt.delta);
            }
          } catch {
            // non-JSON line
          }
        };

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');

        child.stdout.on('data', (chunk: string) => {
          const next = appendCappedStdout(stdoutAccum, stdoutBytes, chunk);
          stdoutAccum = next.text;
          stdoutBytes = next.bytes;

          if (Buffer.byteLength(lineBuf, 'utf8') + Buffer.byteLength(chunk, 'utf8') <= MAX_STDOUT_BYTES) {
            lineBuf += chunk;
          }
          let nl = lineBuf.indexOf('\n');
          while (nl >= 0) {
            const rawLine = lineBuf.slice(0, nl).trim();
            lineBuf = lineBuf.slice(nl + 1);
            nl = lineBuf.indexOf('\n');
            processJsonEventLine(rawLine);
          }
        });

        child.stderr.on('data', (chunk: string) => {
          stderr = appendCappedStderr(stderr, chunk);
        });

        child.stdin.on('error', (err) => {
          stdinError = err;
        });

        child.on('error', (err) => {
          input.signal?.removeEventListener('abort', onAbort);
          clearTimeout(timer);
          if (pendingOutcome) {
            const fn = pendingOutcome;
            pendingOutcome = null;
            fn();
            return;
          }
          if (!settled) {
            settled = true;
            reject(
              Object.assign(
                new Error(`Failed to launch Codex CLI (${codexBin}): ${err.message}`),
                { enteredExecutionPhase, allowConfigFallback, canRetryBeforeSessionStart },
              ),
            );
          }
        });

        child.on('close', (code) => {
          if (lineBuf.trim()) {
            processJsonEventLine(lineBuf.trim());
            lineBuf = '';
          }
          input.signal?.removeEventListener('abort', onAbort);
          clearTimeout(timer);
          if (pendingOutcome) {
            const fn = pendingOutcome;
            pendingOutcome = null;
            fn();
            return;
          }
          if (settled) return;
          settled = true;
          if (code !== 0) {
            const detail = this.extractCodexErrorDetail(
              stderr,
              stdoutAccum,
              turnFailureMessage,
            );
            reject(
              Object.assign(
                new Error(`Codex CLI exited with code ${code}: ${detail}`),
                { enteredExecutionPhase, allowConfigFallback, canRetryBeforeSessionStart },
              ),
            );
            return;
          }
          if (turnFailureMessage && !lastAgentMessage.trim()) {
            reject(
              Object.assign(
                new Error(`Codex CLI turn failed: ${turnFailureMessage}`),
                { enteredExecutionPhase, allowConfigFallback, canRetryBeforeSessionStart },
              ),
            );
            return;
          }
          if (stdinError) {
            reject(
              Object.assign(
                new Error(`Failed to send prompt to Codex CLI: ${stdinError.message}`),
                { enteredExecutionPhase, allowConfigFallback, canRetryBeforeSessionStart },
              ),
            );
            return;
          }
          resolve();
        });

        child.stdin.end(fullPrompt, 'utf8');
      });

      let fileOutput = '';
      try {
        fileOutput = await fs.readFile(outputPath, 'utf8');
      } catch {
        fileOutput = '';
      }

      const replyText =
        fileOutput.trim() || lastAgentMessage.trim() || stdoutAccum.trim();

      return {
        replyText,
        usedJsonEvents,
      };
    } finally {
      await fs.rm(turnDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async runVisionExec(input: CodexVisionExecInput): Promise<{ replyText: string }> {
    if (!input.imagePaths || input.imagePaths.length === 0) {
      throw new Error('Codex CLI runVisionExec requires at least one image path.');
    }
    let activeModel = this.normalizeRequestedModel(input.modelId);
    let activeReasoningEffort = this.hasReasoningEffortConfigArg(this.options.extraExecArgs)
      ? ''
      : 'low';

    while (true) {
      try {
        return await this.runVisionExecOnce(input, activeModel, activeReasoningEffort);
      } catch (err) {
        if (input.signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (activeReasoningEffort && this.isUnsupportedReasoningEffortError(msg)) {
          activeReasoningEffort = '';
          continue;
        }
        if (activeModel && this.isUnsupportedCodexModelError(msg)) {
          activeModel = '';
          continue;
        }
        throw err;
      }
    }
  }

  private async runVisionExecOnce(
    input: CodexVisionExecInput,
    cleanModel: string,
    reasoningEffort = 'low',
  ): Promise<{ replyText: string }> {
    if (input.signal?.aborted) {
      throw makeAbortError('Codex CLI vision execution aborted.');
    }

    const codexSpec = resolveCodexBinarySpec(this.options);
    const codexBin = resolveExecutablePath(codexSpec, this.options.env) ?? codexSpec;
    const turnDir = await createIsolatedTurnDir(this.options);

    const runToken = crypto.randomUUID();
    const outputPath = path.join(turnDir, `codex-vision-out-${runToken}.txt`);
    const execTimeoutMs =
      input.timeoutMs ?? this.options.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;

    const fullPrompt = [input.systemInstruction.trim(), input.userPrompt.trim()]
      .filter(Boolean)
      .join('\n\n---\n\n');

    const imageArgs: string[] = [];
    for (const imgPath of input.imagePaths) {
      imageArgs.push('-i', imgPath);
    }

    const args: string[] = [
      'exec',
      ...imageArgs,
      ...(cleanModel ? ['--model', cleanModel] : []),
      ...(reasoningEffort
        ? ['-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`]
        : []),
      '--output-last-message',
      outputPath,
      '--skip-git-repo-check',
      ...(this.options.extraExecArgs ?? []),
      '-',
    ];

    try {
      const stdoutText = await new Promise<string>((resolve, reject) => {
        const execChildEnv = buildSafeChildEnv(turnDir, this.options.env);
        const child = spawnResolvedCli(
          codexBin,
          args,
          turnDir,
          execChildEnv,
          ['pipe', 'pipe', 'pipe'],
        );

        let stdout = '';
        let stdoutBytes = 0;
        let stderr = '';
        let stdinError: Error | undefined;
        let settled = false;
        let pendingOutcome: (() => void) | null = null;

        const waitChildCloseOrFallback = (finish: () => void) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            finish();
            return;
          }
          pendingOutcome = finish;
          const postKillSafety = setTimeout(() => {
            if (pendingOutcome) {
              const fn = pendingOutcome;
              pendingOutcome = null;
              fn();
            }
          }, KILL_GRACE_MS + 350);
          postKillSafety.unref?.();
        };

        const onAbort = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            terminateChildWithGrace(child, KILL_GRACE_MS);
            waitChildCloseOrFallback(() =>
              reject(makeAbortError('Codex CLI vision execution aborted.')),
            );
          }
        };

        const timer = setTimeout(() => {
          input.signal?.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            terminateChildWithGrace(child, KILL_GRACE_MS);
            waitChildCloseOrFallback(() =>
              reject(
                new Error(`Codex CLI vision execution timed out after ${execTimeoutMs}ms.`),
              ),
            );
          }
        }, execTimeoutMs);

        if (input.signal) {
          if (input.signal.aborted) {
            clearTimeout(timer);
            settled = true;
            terminateChildWithGrace(child, KILL_GRACE_MS);
            waitChildCloseOrFallback(() =>
              reject(makeAbortError('Codex CLI vision execution aborted.')),
            );
            return;
          }
          input.signal.addEventListener('abort', onAbort, { once: true });
        }

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');

        child.stdout.on('data', (chunk: string) => {
          const next = appendCappedStdout(stdout, stdoutBytes, chunk);
          stdout = next.text;
          stdoutBytes = next.bytes;
        });
        child.stderr.on('data', (chunk: string) => {
          stderr = appendCappedStderr(stderr, chunk);
        });
        child.stdin.on('error', (err) => {
          stdinError = err;
        });

        child.on('error', (err) => {
          input.signal?.removeEventListener('abort', onAbort);
          clearTimeout(timer);
          if (pendingOutcome) {
            const fn = pendingOutcome;
            pendingOutcome = null;
            fn();
            return;
          }
          if (!settled) {
            settled = true;
            reject(new Error(`Failed to launch Codex CLI (${codexBin}): ${err.message}`));
          }
        });

        child.on('close', (code) => {
          input.signal?.removeEventListener('abort', onAbort);
          clearTimeout(timer);
          if (pendingOutcome) {
            const fn = pendingOutcome;
            pendingOutcome = null;
            fn();
            return;
          }
          if (settled) return;
          settled = true;
          if (code !== 0) {
            const detail = this.extractCodexErrorDetail(stderr, stdout);
            reject(new Error(`Codex CLI vision exited with code ${code}: ${detail}`));
            return;
          }
          if (stdinError) {
            reject(new Error(`Failed to send vision prompt to Codex CLI: ${stdinError.message}`));
            return;
          }
          resolve(stdout);
        });

        child.stdin.end(fullPrompt, 'utf8');
      });

      let fileOutput = '';
      try {
        fileOutput = await fs.readFile(outputPath, 'utf8');
      } catch {
        fileOutput = '';
      }

      const replyText = fileOutput.trim() || stdoutText.trim();
      return { replyText };
    } finally {
      await fs.rm(turnDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async generateStructured<T>(
    modelId: string,
    input: StructuredGenerateInput<T> & { signal?: AbortSignal },
    opts?: { signal?: AbortSignal },
  ): Promise<T> {
    const runtimeSlot = input.slot as TaskModelSlot;
    if (!CODEX_ELIGIBLE_SLOTS.includes(runtimeSlot)) {
      throw new Error(
        `Codex CLI provider only supports text reasoning slots (${CODEX_ELIGIBLE_SLOTS.join(', ')}); cannot execute slot "${runtimeSlot}".`,
      );
    }

    if (input.attachments && input.attachments.length > 0) {
      throw new Error(
        'Codex CLI provider only supports text prompts and cannot ingest binary multimodal attachments.',
      );
    }

    const signal = opts?.signal ?? input.signal;
    let activeModel = this.normalizeRequestedModel(modelId);
    let activeReasoningEffort = this.resolveReasoningEffort(
      runtimeSlot === 'fast_extract' ? 'fast_extract' : 'deep_reasoning',
    );
    while (true) {
      try {
        return await this.generateStructuredOnce(
          activeModel,
          input,
          signal,
          activeReasoningEffort,
        );
      } catch (err) {
        if (signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (activeReasoningEffort && this.isUnsupportedReasoningEffortError(msg)) {
          activeReasoningEffort = '';
          continue;
        }
        if (activeModel && this.isUnsupportedCodexModelError(msg)) {
          activeModel = '';
          continue;
        }
        throw err;
      }
    }
  }

  private async generateStructuredOnce<T>(
    cleanModel: string,
    input: StructuredGenerateInput<T>,
    signal?: AbortSignal,
    reasoningEffort = '',
  ): Promise<T> {
    if (signal?.aborted) {
      throw makeAbortError('Codex CLI execution aborted.');
    }

    const codexSpec = resolveCodexBinarySpec(this.options);
    const codexBin = resolveExecutablePath(codexSpec, this.options.env) ?? codexSpec;
    const turnDir = await createIsolatedTurnDir(this.options);

    const runToken = crypto.randomUUID();
    const schemaPath = path.join(turnDir, `codex-schema-${runToken}.json`);
    const outputPath = path.join(turnDir, `codex-out-${runToken}.json`);

    const jsonSchema = zodToStrictJsonSchema(input.outputSchema);
    const execTimeoutMs = this.options.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;

    const fullPrompt = [
      input.systemInstruction.trim(),
      input.userPrompt.trim(),
      `Return ONLY valid JSON matching the provided output schema (${input.schemaName}).`,
    ]
      .filter(Boolean)
      .join('\n\n');

    const args: string[] = [
      'exec',
      '--skip-git-repo-check',
      '--ephemeral',
      '--sandbox',
      'read-only',
      ...(cleanModel ? ['--model', cleanModel] : []),
      ...(reasoningEffort
        ? ['-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`]
        : []),
      ...(this.options.extraExecArgs ?? []),
      '--output-schema',
      schemaPath,
      '-o',
      outputPath,
      '-',
    ];

    try {
      await fs.writeFile(schemaPath, JSON.stringify(jsonSchema, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });

      const stdoutText = await new Promise<string>((resolve, reject) => {
        const execChildEnv = buildSafeChildEnv(turnDir, this.options.env);
        const child = spawnResolvedCli(
          codexBin,
          args,
          turnDir,
          execChildEnv,
          ['pipe', 'pipe', 'pipe'],
        );

        let stdout = '';
        let stdoutBytes = 0;
        let stderr = '';
        let stdinError: Error | undefined;
        let settled = false;
        let pendingOutcome: (() => void) | null = null;

        const waitChildCloseOrFallback = (finish: () => void) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            finish();
            return;
          }
          pendingOutcome = finish;
          const postKillSafety = setTimeout(() => {
            if (pendingOutcome) {
              const fn = pendingOutcome;
              pendingOutcome = null;
              fn();
            }
          }, KILL_GRACE_MS + 350);
          postKillSafety.unref?.();
        };

        const onAbort = () => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            terminateChildWithGrace(child, KILL_GRACE_MS);
            waitChildCloseOrFallback(() =>
              reject(makeAbortError('Codex CLI execution aborted.')),
            );
          }
        };

        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          if (!settled) {
            settled = true;
            terminateChildWithGrace(child, KILL_GRACE_MS);
            waitChildCloseOrFallback(() =>
              reject(new Error(`Codex CLI execution timed out after ${execTimeoutMs}ms.`)),
            );
          }
        }, execTimeoutMs);

        if (signal) {
          if (signal.aborted) {
            clearTimeout(timer);
            settled = true;
            terminateChildWithGrace(child, KILL_GRACE_MS);
            waitChildCloseOrFallback(() =>
              reject(makeAbortError('Codex CLI execution aborted.')),
            );
            return;
          }
          signal.addEventListener('abort', onAbort, { once: true });
        }

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');

        child.stdout.on('data', (chunk: string) => {
          const next = appendCappedStdout(stdout, stdoutBytes, chunk);
          stdout = next.text;
          stdoutBytes = next.bytes;
        });
        child.stderr.on('data', (chunk: string) => {
          stderr = appendCappedStderr(stderr, chunk);
        });
        child.stdin.on('error', (err) => {
          // Codex may exit before reading the prompt. Wait for the exit status and stderr.
          stdinError = err;
        });

        child.on('error', (err) => {
          signal?.removeEventListener('abort', onAbort);
          clearTimeout(timer);
          if (pendingOutcome) {
            const fn = pendingOutcome;
            pendingOutcome = null;
            fn();
            return;
          }
          if (!settled) {
            settled = true;
            reject(
              new Error(`Failed to launch Codex CLI (${codexBin}): ${err.message}`),
            );
          }
        });

        child.on('close', (code) => {
          signal?.removeEventListener('abort', onAbort);
          clearTimeout(timer);
          if (pendingOutcome) {
            const fn = pendingOutcome;
            pendingOutcome = null;
            fn();
            return;
          }
          if (settled) return;
          settled = true;
          if (code !== 0) {
            const detail = this.extractCodexErrorDetail(stderr, stdout);
            reject(new Error(`Codex CLI exited with code ${code}: ${detail}`));
            return;
          }
          if (stdinError) {
            reject(new Error(`Failed to send the prompt to Codex CLI: ${stdinError.message}`));
            return;
          }
          resolve(stdout);
        });

        child.stdin.end(fullPrompt, 'utf8');
      });

      let rawOutput = '';
      try {
        rawOutput = await fs.readFile(outputPath, 'utf8');
      } catch {
        rawOutput = stdoutText;
      }

      if (!rawOutput.trim()) {
        rawOutput = stdoutText;
      }

      const parsedJson = extractJsonPayload(rawOutput);
      return input.outputSchema.parse(parsedJson);
    } finally {
      await fs.rm(turnDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async testConnection(opts?: {
    slot?: TaskModelSlot;
    modelId?: string | null;
    exactModelRequired?: boolean;
  }): Promise<TestProviderResponse> {
    const started = Date.now();
    const checkedAt = new Date().toISOString();
    const requestedModel = opts?.modelId?.trim() || null;
    const capability: TestProviderResponse['capability'] = 'cli_text';
    const knownModels = ['gpt-5-codex', 'o4-mini', 'gpt-4.1'];

    if (opts?.slot && !CODEX_ELIGIBLE_SLOTS.includes(opts.slot)) {
      const msg = `Codex CLI only supports text slots (${CODEX_ELIGIBLE_SLOTS.join(', ')}); slot "${opts.slot}" requires Gemini or an OpenAI-compatible multimodal/embedding endpoint.`;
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
        capability,
        checkedAt,
        requestedModel,
        effectiveModel: null,
        catalogModels: knownModels,
        detectedModels: knownModels,
      };
    }

    const status = await this.getStatus();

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
        capability,
        checkedAt,
        requestedModel,
        effectiveModel: null,
        catalogModels: [],
        detectedModels: [],
      };
    }
    if (!status.loggedIn) {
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
        capability,
        checkedAt,
        requestedModel,
        effectiveModel: null,
        catalogModels: knownModels,
        detectedModels: knownModels,
      };
    }

    try {
      const turnRes = await this.runAgentTurn({
        modelId: requestedModel ?? undefined,
        exactModelRequired: opts?.exactModelRequired,
        systemInstruction: 'Connectivity probe.',
        userPrompt: 'Reply with OK',
      });
      const effectiveModel = turnRes.effectiveModel || 'default';
      const downgradeReason =
        turnRes.downgraded && requestedModel
          ? `Requested model "${requestedModel}" was unsupported; fell back to Codex default.`
          : null;
      const latencyMs = Math.max(1, Date.now() - started);
      return {
        ok: true,
        latencyMs,
        message: `Codex CLI ready (${status.authMode}, ${effectiveModel}): ${status.statusText}`,
        serviceReachable: true,
        modelInCatalog: null,
        inferenceVerified: true,
        embeddingVerified: false,
        capability,
        checkedAt,
        requestedModel,
        effectiveModel,
        downgradeReason,
        error: null,
        catalogModels: knownModels,
        detectedModels: knownModels,
      };
    } catch (err) {
      const latencyMs = Math.max(1, Date.now() - started);
      const rawMessage = err instanceof Error ? err.message : String(err);
      const errorKind = this.isUnsupportedCodexModelError(rawMessage)
        ? 'model_not_found'
        : /timed?\s*out/i.test(rawMessage)
          ? 'timeout'
          : /not logged in|unauthenticated|auth/i.test(rawMessage)
            ? 'cli_not_logged_in'
            : 'inference_failed';
      return {
        ok: false,
        latencyMs,
        message: `Codex CLI verification failed: ${rawMessage}`,
        error: rawMessage,
        errorKind,
        serviceReachable: true,
        modelInCatalog: errorKind === 'model_not_found' ? false : null,
        inferenceVerified: false,
        embeddingVerified: false,
        capability,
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
