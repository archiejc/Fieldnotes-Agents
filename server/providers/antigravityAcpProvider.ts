import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AntigravityAcpStatus,
  TaskModelSlot,
  TestProviderResponse,
} from '../../src/domain/apiTypes';
import { resolveDefaultRuntimeDataDir } from '../listenOptions';
import { zodToStrictJsonSchema, type StructuredGenerateInput } from '../skills/types';
import { extractJsonPayload } from './crypto';

export const ANTIGRAVITY_ELIGIBLE_SLOTS: ReadonlyArray<TaskModelSlot> = [
  'fast_extract',
  'deep_reasoning',
];

export interface AntigravityAcpProviderOptions {
  agyPath?: string;
  scratchDir?: string;
  statusTimeoutMs?: number;
  execTimeoutMs?: number;
  extraAcpArgs?: string[];
  env?: NodeJS.ProcessEnv;
}

export interface AcpMcpServerLaunchSpec {
  name: string;
  command: string;
  args: string[];
  env?: Array<{ name: string; value: string }>;
}

export interface AcpAgentTurnInput {
  systemInstruction: string;
  userPrompt: string;
  cwd: string;
  modelId?: string;
  mcpServers?: AcpMcpServerLaunchSpec[];
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  onToolUpdate?: (info: {
    toolName: string;
    status: string;
    title?: string;
  }) => void;
  onPlanUpdate?: (steps: string[]) => void;
}

export interface AcpAgentTurnResult {
  replyText: string;
  stopReason: string;
  sessionId: string;
}

const DEFAULT_AGY_LOGIN_HINT =
  'Install the official Google Antigravity CLI (`agy`) and run `agy acp --login` locally to connect via Agent Client Protocol without extracting OAuth tokens.';

function resolveAgyBinary(options?: AntigravityAcpProviderOptions): string {
  const envSource = options?.env ?? process.env;
  return (
    options?.agyPath?.trim() ||
    envSource.FIELDNOTES_AGY_PATH?.trim() ||
    'agy'
  );
}

function resolveSafeScratchDir(options?: AntigravityAcpProviderOptions): string {
  const envSource = options?.env ?? process.env;
  const defaultBaseDir = resolveDefaultRuntimeDataDir(process.cwd(), envSource);
  const defaultScratchDir = path.join(defaultBaseDir, 'tmp', 'agy');
  const candidate =
    options?.scratchDir?.trim() ||
    envSource.FIELDNOTES_SCRATCH_DIR?.trim() ||
    (envSource.TMPDIR?.trim() &&
    envSource.TMPDIR.trim() !== '/tmp' &&
    !envSource.TMPDIR.trim().startsWith('/tmp/')
      ? path.join(envSource.TMPDIR.trim(), 'antigravity_acp')
      : defaultScratchDir);
  const resolved = path.resolve(candidate);
  if (
    (resolved === '/tmp' || resolved.startsWith('/tmp/')) &&
    !defaultScratchDir.startsWith('/tmp/')
  ) {
    return defaultScratchDir;
  }
  return resolved;
}

function buildSafeChildEnv(
  scratchDir: string,
  baseEnv?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const source = baseEnv ?? process.env;
  const childEnv: NodeJS.ProcessEnv = {
    ...source,
    PATH: source.PATH || process.env.PATH,
    TMPDIR: scratchDir,
  };
  delete childEnv.NODE_OPTIONS;
  return childEnv;
}

function execFileAsync(
  bin: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
): Promise<{
  ok: boolean;
  code: number | null;
  errnoCode?: string;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        timeout: timeoutMs,
        env,
        maxBuffer: 1024 * 512,
      },
      (err, stdout, stderr) => {
        const errObj = err as (NodeJS.ErrnoException & { status?: number }) | null;
        resolve({
          ok: !err,
          code: err ? (typeof errObj?.code === 'number' ? errObj.code : 1) : 0,
          errnoCode: typeof errObj?.code === 'string' ? errObj.code : undefined,
          stdout: (stdout ?? '').trim(),
          stderr: (stderr ?? '').trim(),
        });
      },
    );
  });
}

function extractTextContentBlock(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const obj = raw as Record<string, unknown>;
  if (obj.type === 'text' && typeof obj.text === 'string') {
    return obj.text;
  }
  if (typeof obj.text === 'string') {
    return obj.text;
  }
  if (obj.content && typeof obj.content === 'object') {
    return extractTextContentBlock(obj.content);
  }
  return '';
}

function isAuthErrorText(text: string): boolean {
  return /not logged in|logged out|unauthenticated|no active|please log\s*in|agy acp --login|authentication required|oauth.*missing/i.test(
    text,
  );
}

/**
 * Probes official local Google Antigravity CLI (`agy --version` & `agy acp --help`)
 * without EVER reading or touching raw consumer Antigravity OAuth token files.
 */
export async function getAntigravityAcpStatus(
  options?: AntigravityAcpProviderOptions,
): Promise<AntigravityAcpStatus> {
  const agyBin = resolveAgyBinary(options);
  const timeout = options?.statusTimeoutMs ?? 5_000;
  const scratchDir = resolveSafeScratchDir(options);
  await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
  const childEnv = buildSafeChildEnv(scratchDir, options?.env);

  const versionProbe = await execFileAsync(agyBin, ['--version'], timeout, childEnv);
  if (versionProbe.errnoCode === 'ENOENT' || versionProbe.errnoCode === 'EACCES') {
    return {
      installed: false,
      loggedIn: false,
      authMode: 'none',
      acpSupported: false,
      statusText: `Antigravity CLI binary not found (${agyBin}).`,
      eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_AGY_LOGIN_HINT,
    };
  }

  const versionText = (versionProbe.stdout || versionProbe.stderr).split('\n')[0]?.trim();
  const acpProbe = await execFileAsync(agyBin, ['acp', '--help'], timeout, childEnv);
  const combinedHelp = `${acpProbe.stdout}\n${acpProbe.stderr}`.trim();

  if (!acpProbe.ok && /unknown command|unrecognized|not found|invalid/i.test(combinedHelp)) {
    return {
      installed: true,
      loggedIn: false,
      authMode: 'none',
      acpSupported: false,
      statusText:
        combinedHelp ||
        'Antigravity CLI is installed, but `agy acp` is unavailable in this version.',
      eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_AGY_LOGIN_HINT,
      ...(versionText ? { versionText } : {}),
    };
  }

  if (isAuthErrorText(combinedHelp) || (!acpProbe.ok && combinedHelp.length > 0)) {
    return {
      installed: true,
      loggedIn: false,
      authMode: 'none',
      acpSupported: true,
      statusText:
        combinedHelp ||
        'Antigravity CLI (`agy acp`) is installed, but no active ACP session login was detected.',
      eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
      loginHint: DEFAULT_AGY_LOGIN_HINT,
      ...(versionText ? { versionText } : {}),
    };
  }

  return {
    installed: true,
    loggedIn: true,
    authMode: /oauth|--login/i.test(combinedHelp) ? 'acp_oauth' : 'antigravity_cli',
    acpSupported: true,
    statusText: versionText
      ? `Antigravity ACP ready (${versionText}).`
      : 'Antigravity CLI (`agy acp`) ready.',
    eligibleSlots: [...ANTIGRAVITY_ELIGIBLE_SLOTS],
    loginHint: DEFAULT_AGY_LOGIN_HINT,
    ...(versionText ? { versionText } : {}),
  };
}

interface PendingRpcRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Stdio JSON-RPC 2.0 client speaking Agent Client Protocol (`agy acp`).
 */
class AcpStdioSession {
  private readonly child: ReturnType<typeof spawn>;
  private readonly pending = new Map<number, PendingRpcRequest>();
  private nextId = 1;
  private stdoutBuffer = '';
  private stderrText = '';
  private closed = false;
  private readonly onNotification?: (method: string, params: Record<string, unknown>) => void;

  constructor(
    agyBin: string,
    extraArgs: string[],
    scratchDir: string,
    env: NodeJS.ProcessEnv,
    onNotification?: (method: string, params: Record<string, unknown>) => void,
  ) {
    this.onNotification = onNotification;
    this.child = spawn(agyBin, ['acp', ...extraArgs], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env,
    });

    this.child.stdout?.setEncoding('utf8');
    this.child.stderr?.setEncoding('utf8');

    this.child.stdout?.on('data', (chunk: string) => {
      this.stdoutBuffer += chunk;
      let newlineIdx = this.stdoutBuffer.indexOf('\n');
      while (newlineIdx >= 0) {
        const rawLine = this.stdoutBuffer.slice(0, newlineIdx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
        if (rawLine) {
          this.handleLine(rawLine);
        }
        newlineIdx = this.stdoutBuffer.indexOf('\n');
      }
    });

    this.child.stderr?.on('data', (chunk: string) => {
      this.stderrText += chunk;
    });

    this.child.on('error', (err) => {
      this.rejectAll(
        new Error(`Failed to launch Antigravity ACP (${agyBin} acp): ${err.message}`),
      );
    });

    this.child.on('close', (code) => {
      this.closed = true;
      if (this.pending.size > 0) {
        this.rejectAll(
          new Error(
            `Antigravity ACP process exited unexpectedly (code ${String(code)}): ${this.stderrText
              .trim()
              .slice(0, 400)}`,
          ),
        );
      }
    });
  }

  private rejectAll(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  private handleLine(rawLine: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawLine) as Record<string, unknown>;
    } catch {
      return;
    }

    // Server -> Client JSON-RPC notification (e.g. session/update)
    if (typeof parsed.method === 'string' && parsed.id === undefined) {
      const params =
        parsed.params && typeof parsed.params === 'object'
          ? (parsed.params as Record<string, unknown>)
          : {};
      this.onNotification?.(parsed.method, params);
      return;
    }

    // Server -> Client JSON-RPC request (acknowledge capability requests cleanly if any)
    if (typeof parsed.method === 'string' && parsed.id !== undefined) {
      this.respondToServerRequest(parsed.id, parsed.method);
      return;
    }

    // Response to our request
    if (typeof parsed.id === 'number') {
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(parsed.id);

      if (parsed.error && typeof parsed.error === 'object') {
        const errObj = parsed.error as { message?: string; code?: number };
        entry.reject(
          new Error(
            `ACP RPC error${errObj.code !== undefined ? ` (${errObj.code})` : ''}: ${
              errObj.message || 'Unknown error'
            }`,
          ),
        );
        return;
      }
      entry.resolve(parsed.result);
    }
  }

  private respondToServerRequest(id: unknown, method: string): void {
    // FieldNotes executes all mutating actions via FieldNotes MCP tools;
    // reject arbitrary FS/terminal callbacks cleanly with JSON-RPC method_not_found or permission denied.
    const msg =
      method === 'session/request_permission'
        ? {
            jsonrpc: '2.0',
            id,
            result: { outcome: { outcome: 'cancelled' } },
          }
        : {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32601,
              message: `ACP client capability "${method}" is not enabled; use attached MCP tools.`,
            },
          };
    this.child.stdin?.write(`${JSON.stringify(msg)}\n`, 'utf8');
  }

  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error('Antigravity ACP stdio session is already closed.'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          entry.reject(new Error('Antigravity ACP turn aborted.'));
        }
        this.close();
      };

      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          entry.reject(new Error(`Antigravity ACP "${method}" timed out after ${timeoutMs}ms.`));
        }
      }, timeoutMs);

      if (signal) {
        if (signal.aborted) {
          clearTimeout(timer);
          reject(new Error('Antigravity ACP turn aborted.'));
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

      this.child.stdin?.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
        'utf8',
      );
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.child.stdin?.end();
    } catch {
      // ignore
    }
    const killTimer = setTimeout(() => {
      if (!this.child.killed) {
        try {
          this.child.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }, 150);
    killTimer.unref?.();
    const forceKillTimer = setTimeout(() => {
      if (!this.child.killed) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 1000);
    forceKillTimer.unref?.();
  }
}

export class AntigravityAcpProviderAdapter {
  private readonly options: AntigravityAcpProviderOptions;

  constructor(options: AntigravityAcpProviderOptions = {}) {
    this.options = options;
  }

  async getStatus(): Promise<AntigravityAcpStatus> {
    return getAntigravityAcpStatus(this.options);
  }

  async runAgentTurn(input: AcpAgentTurnInput): Promise<AcpAgentTurnResult> {
    const agyBin = resolveAgyBinary(this.options);
    const scratchDir = resolveSafeScratchDir(this.options);
    await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 });
    const childEnv = buildSafeChildEnv(scratchDir, this.options.env);
    const timeoutMs = this.options.execTimeoutMs ?? 120_000;

    let accumulatedText = '';

    const session = new AcpStdioSession(
      agyBin,
      this.options.extraAcpArgs ?? [],
      scratchDir,
      childEnv,
      (method, params) => {
        if (method !== 'session/update') return;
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

        if (kind === 'agent_message_chunk' || kind === 'message_chunk' || kind === 'text_delta') {
          const text = extractTextContentBlock(update.content ?? update);
          if (text) {
            accumulatedText += text;
            input.onTextDelta?.(text);
          }
          return;
        }

        if (kind === 'tool_call' || kind === 'tool_call_update') {
          const toolName =
            typeof update.toolName === 'string' && update.toolName
              ? update.toolName
              : typeof update.title === 'string' && update.title
                ? update.title
                : typeof update.toolCallId === 'string'
                  ? update.toolCallId
                  : 'fieldnotes_tool';
          const status =
            typeof update.status === 'string' ? update.status : 'running';
          input.onToolUpdate?.({
            toolName,
            status,
            title: typeof update.title === 'string' ? update.title : undefined,
          });
          return;
        }

        if (kind === 'plan' && Array.isArray(update.entries)) {
          const steps = update.entries
            .map((e) =>
              e && typeof e === 'object' && typeof (e as { content?: unknown }).content === 'string'
                ? ((e as { content: string }).content)
                : '',
            )
            .filter(Boolean);
          if (steps.length > 0) {
            input.onPlanUpdate?.(steps);
          }
        }
      },
    );

    try {
      await session.request(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: {
            name: 'fieldnotes-studio',
            version: '1.0.0',
          },
          clientCapabilities: {},
        },
        15_000,
        input.signal,
      );

      const newSessionRes = (await session.request(
        'session/new',
        {
          cwd: input.cwd,
          mcpServers: input.mcpServers ?? [],
          ...(input.modelId?.trim() ? { model: input.modelId.trim() } : {}),
        },
        20_000,
        input.signal,
      )) as Record<string, unknown> | undefined;

      const sessionId =
        typeof newSessionRes?.sessionId === 'string'
          ? newSessionRes.sessionId
          : 'acp-session-1';

      const composedPrompt = [
        input.systemInstruction.trim(),
        input.userPrompt.trim(),
      ]
        .filter(Boolean)
        .join('\n\n---\n\n');

      const promptRes = (await session.request(
        'session/prompt',
        {
          sessionId,
          prompt: [{ type: 'text', text: composedPrompt }],
        },
        timeoutMs,
        input.signal,
      )) as Record<string, unknown> | undefined;

      const resultText =
        typeof promptRes?.text === 'string' && promptRes.text.trim()
          ? promptRes.text
          : extractTextContentBlock(promptRes?.message) || accumulatedText;

      return {
        replyText: resultText.trim() || accumulatedText.trim(),
        stopReason:
          typeof promptRes?.stopReason === 'string' ? promptRes.stopReason : 'end_turn',
        sessionId,
      };
    } finally {
      session.close();
    }
  }

  async generateStructured<T>(
    modelId: string,
    input: StructuredGenerateInput<T>,
  ): Promise<T> {
    const runtimeSlot = input.slot as TaskModelSlot;
    if (!ANTIGRAVITY_ELIGIBLE_SLOTS.includes(runtimeSlot)) {
      throw new Error(
        `Antigravity ACP provider only supports text reasoning slots (${ANTIGRAVITY_ELIGIBLE_SLOTS.join(', ')}); cannot execute slot "${runtimeSlot}".`,
      );
    }

    if (input.attachments && input.attachments.length > 0) {
      throw new Error(
        'Antigravity ACP provider only supports text prompts and cannot ingest binary multimodal attachments.',
      );
    }

    const jsonSchema = zodToStrictJsonSchema(input.outputSchema);
    const turnRes = await this.runAgentTurn({
      cwd: process.cwd(),
      modelId: modelId.trim() || undefined,
      systemInstruction: input.systemInstruction.trim(),
      userPrompt: [
        input.userPrompt.trim(),
        `Return ONLY a single valid JSON object matching schema "${input.schemaName}":`,
        JSON.stringify(jsonSchema),
      ]
        .filter(Boolean)
        .join('\n\n'),
      mcpServers: [],
    });

    const parsedJson = extractJsonPayload(turnRes.replyText);
    return input.outputSchema.parse(parsedJson);
  }

  async testConnection(opts?: {
    slot?: TaskModelSlot;
    verifyHandshake?: boolean;
  }): Promise<TestProviderResponse> {
    const started = Date.now();
    if (opts?.slot && !ANTIGRAVITY_ELIGIBLE_SLOTS.includes(opts.slot)) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: `Antigravity ACP only supports text slots (${ANTIGRAVITY_ELIGIBLE_SLOTS.join(', ')}); slot "${opts.slot}" requires Gemini or an OpenAI-compatible multimodal/embedding endpoint.`,
      };
    }

    const status = await this.getStatus();
    if (!status.installed) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: status.statusText,
      };
    }
    if (!status.acpSupported) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: status.statusText,
      };
    }
    if (!status.loggedIn) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: `${status.statusText} (${status.loginHint})`,
      };
    }

    if (opts?.verifyHandshake) {
      const agyBin = resolveAgyBinary(this.options);
      const scratchDir = resolveSafeScratchDir(this.options);
      await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 });
      const childEnv = buildSafeChildEnv(scratchDir, this.options.env);
      const session = new AcpStdioSession(
        agyBin,
        this.options.extraAcpArgs ?? [],
        scratchDir,
        childEnv,
      );
      try {
        await session.request(
          'initialize',
          {
            protocolVersion: 1,
            clientInfo: { name: 'fieldnotes-probe', version: '1.0.0' },
            clientCapabilities: {},
          },
          5_000,
        );
      } catch (err) {
        return {
          ok: false,
          latencyMs: Math.max(1, Date.now() - started),
          message: `Antigravity ACP initialize handshake failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        };
      } finally {
        session.close();
      }
    }

    const latencyMs = Math.max(1, Date.now() - started);
    return {
      ok: true,
      latencyMs,
      message: `Antigravity ACP ready (${status.authMode}): ${status.statusText}`,
      detectedModels: ['gemini-3.5-pro', 'gemini-3.5-flash', 'claude-sonnet-4'],
    };
  }
}
