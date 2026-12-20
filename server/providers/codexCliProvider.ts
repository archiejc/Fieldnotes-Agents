import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { CodexCliStatus, TaskModelSlot, TestProviderResponse } from '../../src/domain/apiTypes';
import { zodToStrictJsonSchema, type StructuredGenerateInput } from '../skills/types';
import { resolveCliBinaryPath } from './cliExecutableResolver';
import { classifyCliAuthProbeOutput } from './cliHarnessRegistry';
import { DEFAULT_CLI_EXEC_TIMEOUT_MS, DEFAULT_CLI_PROBE_TIMEOUT_MS, createIsolatedCliDir, runManagedCliExec } from './cliProcessUtils';
import { extractJsonPayload } from './crypto';
import { assertTextOnlyStructuredInput, buildTestResponse, classifyProviderErrorKind, initTestProbe, makeAbortError } from './providerShared';

export const CODEX_ELIGIBLE_SLOTS: ReadonlyArray<TaskModelSlot> = ['fast_extract', 'deep_reasoning'];
const KNOWN_CODEX_MODELS = ['gpt-5-codex', 'o4-mini', 'gpt-4.1'];
const DEFAULT_CODEX_LOGIN_HINT =
  'Run `codex login` in your local terminal to reuse your ChatGPT Plus/Pro subscription for text reasoning slots.';

export interface CodexCliProviderOptions {
  codexPath?: string;
  scratchDir?: string;
  statusTimeoutMs?: number;
  execTimeoutMs?: number;
  extraExecArgs?: string[];
  env?: NodeJS.ProcessEnv;
}

function resolveCodexBinarySpec(options?: CodexCliProviderOptions): string {
  return options?.codexPath?.trim() || (options?.env ?? process.env).FIELDNOTES_CODEX_PATH?.trim() || 'codex';
}

function classifyAuthMode(statusOutput: string, authModeHint?: string): CodexCliStatus['authMode'] {
  if (authModeHint === 'agent_identity' || authModeHint === 'api_key' || authModeHint === 'chatgpt') {
    return authModeHint;
  }
  const lower = statusOutput.toLowerCase();
  if (/\bagent[ _-]?identity\b|\bworkload\b/.test(lower)) return 'agent_identity';
  if (/\bapi[ _-]?key\b|\bsk-[a-z0-9_-]*/.test(lower)) return 'api_key';
  if (/\bchatgpt\b|\bplus\b|\bpro\b|\boauth\b|\bsubscription\b/.test(lower)) return 'chatgpt';
  return 'unknown';
}

/** Probes official local `codex login status` without reading `~/.codex/auth.json`. */
export async function getCodexCliStatus(options?: CodexCliProviderOptions): Promise<CodexCliStatus> {
  const codexSpec = resolveCodexBinarySpec(options);
  const resolvedBin = resolveCliBinaryPath(codexSpec, { env: options?.env });
  const base = { eligibleSlots: [...CODEX_ELIGIBLE_SLOTS], loginHint: DEFAULT_CODEX_LOGIN_HINT };
  if (!resolvedBin) {
    return { ...base, installed: false, loggedIn: false, authMode: 'none', binaryPath: null, statusText: `Codex CLI binary not found (${codexSpec}).` };
  }

  const turnDir = await createIsolatedCliDir('fieldnotes-codex-', options?.scratchDir, 'turn-');
  try {
    const res = await runManagedCliExec({
      executablePath: resolvedBin,
      args: ['login', 'status'],
      cwd: turnDir,
      timeoutMs: options?.statusTimeoutMs ?? DEFAULT_CLI_PROBE_TIMEOUT_MS,
      env: options?.env,
    });
    if (res.errnoCode === 'ENOENT' || res.errnoCode === 'EACCES') {
      return { ...base, installed: false, loggedIn: false, authMode: 'none', binaryPath: null, statusText: `Codex CLI binary not found (${codexSpec}).` };
    }
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    const probeClass = classifyCliAuthProbeOutput(res.stdout, res.stderr, res.ok);
    if (!probeClass.loggedIn) {
      return {
        ...base,
        installed: true,
        loggedIn: false,
        authMode: 'none',
        binaryPath: resolvedBin,
        statusText: combined || 'Codex CLI installed, but no active login session found.',
      };
    }
    return {
      ...base,
      installed: true,
      loggedIn: true,
      authMode: classifyAuthMode(combined, probeClass.authModeHint),
      binaryPath: resolvedBin,
      statusText: combined || 'Logged in via local Codex CLI.',
    };
  } finally {
    await fs.rm(turnDir, { recursive: true, force: true }).catch(() => undefined);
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

export function isControlledLocalFieldnotesMcpOnly(mcpServers?: CodexAgentMcpServerConfig[]): boolean {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) return false;
  return mcpServers.every((srv) => {
    if (!srv || srv.name !== 'fieldnotes') return false;
    const token = srv.env?.FIELDNOTES_MCP_TOKEN?.trim() ?? '';
    const rawUrl = srv.env?.FIELDNOTES_MCP_URL?.trim() ?? '';
    if (!token || !rawUrl) return false;
    try {
      const parsed = new URL(rawUrl);
      return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && parsed.pathname === '/mcp';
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

function buildCodexMcpConfigArgs(mcpServers?: CodexAgentMcpServerConfig[]): string[] {
  if (!mcpServers?.length) return [];
  const args: string[] = [];
  for (const srv of mcpServers) {
    const cleanName = srv.name.replace(/[^A-Za-z0-9_-]/g, '_');
    args.push('-c', `mcp_servers.${cleanName}.command=${JSON.stringify(srv.command)}`);
    args.push('-c', `mcp_servers.${cleanName}.args=[${srv.args.map((i) => JSON.stringify(i)).join(',')}]`);
    if (srv.env && Object.keys(srv.env).length > 0) {
      const pairs = Object.entries(srv.env).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(',');
      args.push('-c', `mcp_servers.${cleanName}.env={${pairs}}`);
    }
  }
  return args;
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
    return !clean || /^(?:default|auto|codex-default)$/i.test(clean) ? '' : clean;
  }

  private isUnsupportedCodexModelError(message: string): boolean {
    return /not supported when using codex with a chatgpt account|model metadata for .* not found|\bunsupported model\b|model .* not found/i.test(message);
  }

  private isUnsupportedReasoningEffortError(message: string): boolean {
    return /model_reasoning_effort|reasoning[_\s-]*effort.*(?:unsupported|invalid|unknown|unrecognized|not\s+supported|not\s+allowed|expected)|(?:unsupported|invalid|unknown|unrecognized|unexpected)\s+(?:config|override|value|option|flag|argument).*(?:reasoning|effort|-c\b)/i.test(message);
  }

  private hasReasoningEffortConfigArg(args?: ReadonlyArray<string>): boolean {
    return Boolean(args?.some((arg) => /\bmodel_reasoning_effort\s*=/i.test(arg)));
  }

  private resolveReasoningEffort(kind: 'fast_extract' | 'deep_reasoning' | 'agent'): string {
    if (this.hasReasoningEffortConfigArg(this.options.extraExecArgs)) return '';
    const env = this.options.env ?? process.env;
    const raw =
      kind === 'fast_extract'
        ? env.FIELDNOTES_CODEX_FAST_REASONING_EFFORT?.trim() || 'low'
        : kind === 'deep_reasoning'
          ? env.FIELDNOTES_CODEX_DEEP_REASONING_EFFORT?.trim() || 'medium'
          : env.FIELDNOTES_CODEX_AGENT_REASONING_EFFORT?.trim() || 'medium';
    return !raw || /^(?:none|off|inherit|default)$/i.test(raw) ? '' : raw.replace(/[\r\n"']/g, '').trim();
  }

  private extractCodexErrorDetail(stderr: string, stdout: string, turnFailureMessage?: string): string {
    if (turnFailureMessage?.trim()) return turnFailureMessage.trim().slice(0, 600);
    const combined = `${stderr}\n${stdout}`.trim();
    const errorLines = [...new Set(combined.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^ERROR:/i.test(l)))];
    return (errorLines.length > 0 ? errorLines.join(' | ') : combined.slice(-600)).slice(0, 600);
  }

  private resolveBin(): string {
    const spec = resolveCodexBinarySpec(this.options);
    return resolveCliBinaryPath(spec, { env: this.options.env }) ?? spec;
  }

  private async runWithRetry<T>(params: {
    initialModel: string;
    initialEffort: string;
    signal?: AbortSignal;
    exactModelRequired?: boolean;
    invoke: (model: string, effort: string) => Promise<T>;
  }): Promise<{ value: T; effectiveModel: string; downgraded: boolean }> {
    let activeModel = params.initialModel;
    let activeEffort = params.initialEffort;
    while (true) {
      try {
        const value = await params.invoke(activeModel, activeEffort);
        return { value, effectiveModel: activeModel || 'default', downgraded: Boolean(params.initialModel && !activeModel) };
      } catch (err) {
        if (params.signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (activeEffort && this.isUnsupportedReasoningEffortError(msg)) {
          activeEffort = '';
          continue;
        }
        if (!params.exactModelRequired && activeModel && this.isUnsupportedCodexModelError(msg)) {
          activeModel = '';
          continue;
        }
        throw err;
      }
    }
  }

  private assertNotAbortedOrFailed(
    res: Awaited<ReturnType<typeof runManagedCliExec>>,
    opts: {
      label: string;
      abortMessage: string;
      timeoutMs: number;
      codexBin: string;
      turnFailureMessage?: string;
      extraErrorProps?: Record<string, unknown>;
    },
  ): void {
    const wrap = (msg: string) => Object.assign(new Error(msg), opts.extraErrorProps);
    if (res.aborted) throw makeAbortError(opts.abortMessage);
    if (res.timedOut) throw wrap(`${opts.label} timed out after ${opts.timeoutMs}ms.`);
    if (res.errnoCode) throw wrap(`Failed to launch Codex CLI (${opts.codexBin}): ${res.stderr}`);
    if (res.code !== 0) {
      throw wrap(`${opts.label.replace(' execution', '')} exited with code ${res.code}: ${this.extractCodexErrorDetail(res.stderr, res.stdout, opts.turnFailureMessage)}`);
    }
    if (res.stdinError) throw wrap(`Failed to send prompt to Codex CLI: ${res.stdinError.message}`);
  }

  async runAgentTurn(input: CodexAgentTurnInput): Promise<CodexAgentTurnResult> {
    const initialModel = this.normalizeRequestedModel(input.modelId);
    let activeModel = initialModel;
    let activeEffort = this.resolveReasoningEffort('agent');
    const controlledLocal = isControlledLocalFieldnotesMcpOnly(input.mcpServers);
    let includeDisableApps = controlledLocal;
    let includeApprovalNever = controlledLocal;

    while (true) {
      try {
        const res = await this.runAgentTurnOnce(input, activeModel, activeEffort, { includeDisableApps, includeApprovalNever });
        return { ...res, effectiveModel: activeModel || 'default', downgraded: Boolean(initialModel && !activeModel) };
      } catch (err) {
        if (input.signal?.aborted || (err as { name?: string } | null)?.name === 'AbortError') throw err;
        const meta = err as { canRetryBeforeSessionStart?: boolean; allowConfigFallback?: boolean; enteredExecutionPhase?: boolean };
        if (
          meta.canRetryBeforeSessionStart === false ||
          meta.allowConfigFallback === false ||
          Boolean(meta.enteredExecutionPhase) ||
          Boolean(input.hasExternalSideEffects?.())
        ) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (
          /(?:unknown\s+(?:config\s+)?(?:field|key)|unrecognized\s+(?:option|argument|key)|unexpected\s+argument|invalid\s+(?:config|configuration|toml|value)|failed\s+to\s+parse|unsupported\s+(?:config|option|flag))|\b(?:features\.apps|approval_policy)\b/i.test(msg)
        ) {
          let degraded = false;
          if (/\bfeatures\.apps\b/i.test(msg) && includeDisableApps) {
            includeDisableApps = false;
            degraded = true;
          }
          if (/\bapproval_policy\b/i.test(msg) && includeApprovalNever) {
            includeApprovalNever = false;
            degraded = true;
          }
          if (degraded) continue;
        }
        if (this.isUnsupportedReasoningEffortError(msg)) {
          if (!activeEffort) throw err;
          activeEffort = '';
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

  private async withCodexTurnDir<T>(
    abortMessage: string,
    signal: AbortSignal | undefined,
    fn: (ctx: { codexBin: string; turnDir: string; token: string }) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) throw makeAbortError(abortMessage);
    const codexBin = this.resolveBin();
    const turnDir = await createIsolatedCliDir('fieldnotes-codex-', this.options.scratchDir, 'turn-');
    try {
      return await fn({ codexBin, turnDir, token: crypto.randomUUID() });
    } finally {
      await fs.rm(turnDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async runAgentTurnOnce(
    input: CodexAgentTurnInput,
    cleanModel: string,
    reasoningEffort: string,
    nonInteractive: { includeDisableApps: boolean; includeApprovalNever: boolean },
  ): Promise<CodexAgentTurnResult> {
    return this.withCodexTurnDir('Codex CLI agent turn aborted.', input.signal, async ({ codexBin, turnDir, token }) => {
      const outputPath = path.join(turnDir, `codex-agent-out-${token}.txt`);
      const timeoutMs = this.options.execTimeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;
      const fullPrompt = [input.systemInstruction.trim(), input.userPrompt.trim()].filter(Boolean).join('\n\n---\n\n');
      const args: string[] = [
        'exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '--json',
        ...(cleanModel ? ['--model', cleanModel] : []),
        ...(reasoningEffort ? ['-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`] : []),
        '-C', input.cwd || turnDir,
        ...(nonInteractive.includeDisableApps ? ['-c', 'features.apps=false'] : []),
        ...(nonInteractive.includeApprovalNever ? ['-c', 'approval_policy="never"'] : []),
        ...buildCodexMcpConfigArgs(input.mcpServers),
        ...(this.options.extraExecArgs ?? []),
        '-o', outputPath, '-',
      ];

      let lastAgentMessage = '';
      let turnFailureMessage = '';
      let usedJsonEvents = false;
      let enteredExecutionPhase = false;
      let allowConfigFallback = true;
      let canRetryBeforeSessionStart = true;

      const onStdoutLine = (rawLine: string) => {
        if (!rawLine.startsWith('{')) return;
        try {
          const evt = JSON.parse(rawLine) as {
            type?: string;
            message?: string;
            error?: { message?: string };
            item?: { type?: string; text?: string };
            delta?: string;
          };
          usedJsonEvents = true;
          if (evt && typeof evt === 'object' && !Array.isArray(evt)) {
            const hasType = typeof evt.type === 'string' && evt.type.trim().length > 0;
            if (hasType || evt.delta || evt.item || evt.error || (typeof evt.message === 'string' && evt.message.trim())) {
              canRetryBeforeSessionStart = false;
              allowConfigFallback = false;
            }
            if ((hasType && (evt.type === 'turn.started' || evt.type === 'turn.completed' || evt.type!.startsWith('item.'))) || evt.delta || evt.item) {
              enteredExecutionPhase = true;
            }
            if (evt.type === 'item.completed' && evt.item?.type === 'agent_message' && typeof evt.item.text === 'string') {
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
          }
        } catch {
          // non-JSON line
        }
      };

      const res = await runManagedCliExec({
        executablePath: codexBin, args, cwd: turnDir, stdinText: fullPrompt,
        timeoutMs, signal: input.signal, env: this.options.env, onStdoutLine,
      });
      const extraErrorProps = { enteredExecutionPhase, allowConfigFallback, canRetryBeforeSessionStart };
      this.assertNotAbortedOrFailed(res, {
        label: 'Codex CLI agent turn', abortMessage: 'Codex CLI agent turn aborted.',
        timeoutMs, codexBin, turnFailureMessage, extraErrorProps,
      });
      if (turnFailureMessage && !lastAgentMessage.trim()) {
        throw Object.assign(new Error(`Codex CLI turn failed: ${turnFailureMessage}`), extraErrorProps);
      }
      const fileOutput = await fs.readFile(outputPath, 'utf8').catch(() => '');
      return { replyText: fileOutput.trim() || lastAgentMessage.trim() || res.stdout.trim(), usedJsonEvents };
    });
  }

  async runVisionExec(input: CodexVisionExecInput): Promise<{ replyText: string }> {
    if (!input.imagePaths?.length) throw new Error('Codex CLI runVisionExec requires at least one image path.');
    const timeoutMs = input.timeoutMs ?? this.options.execTimeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;
    const { value } = await this.runWithRetry({
      initialModel: this.normalizeRequestedModel(input.modelId),
      initialEffort: this.hasReasoningEffortConfigArg(this.options.extraExecArgs) ? '' : 'low',
      signal: input.signal,
      invoke: (cleanModel, effort) =>
        this.withCodexTurnDir('Codex CLI vision execution aborted.', input.signal, async ({ codexBin, turnDir, token }) => {
          const outputPath = path.join(turnDir, `codex-vision-out-${token}.txt`);
          const fullPrompt = [input.systemInstruction.trim(), input.userPrompt.trim()].filter(Boolean).join('\n\n---\n\n');
          const args = [
            'exec', ...input.imagePaths.flatMap((p) => ['-i', p]),
            ...(cleanModel ? ['--model', cleanModel] : []),
            ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
            '--output-last-message', outputPath, '--skip-git-repo-check',
            ...(this.options.extraExecArgs ?? []), '-',
          ];
          const res = await runManagedCliExec({ executablePath: codexBin, args, cwd: turnDir, stdinText: fullPrompt, timeoutMs, signal: input.signal, env: this.options.env });
          this.assertNotAbortedOrFailed(res, { label: 'Codex CLI vision execution', abortMessage: 'Codex CLI vision execution aborted.', timeoutMs, codexBin });
          const fileOutput = await fs.readFile(outputPath, 'utf8').catch(() => '');
          return { replyText: fileOutput.trim() || res.stdout.trim() };
        }),
    });
    return value;
  }

  async generateStructured<T>(
    modelId: string,
    input: StructuredGenerateInput<T> & { signal?: AbortSignal },
    opts?: { signal?: AbortSignal },
  ): Promise<T> {
    const runtimeSlot = assertTextOnlyStructuredInput('Codex CLI', CODEX_ELIGIBLE_SLOTS, input);
    const signal = opts?.signal ?? input.signal;
    const timeoutMs = this.options.execTimeoutMs ?? DEFAULT_CLI_EXEC_TIMEOUT_MS;
    const jsonSchema = zodToStrictJsonSchema(input.outputSchema);
    const { value } = await this.runWithRetry({
      initialModel: this.normalizeRequestedModel(modelId),
      initialEffort: this.resolveReasoningEffort(runtimeSlot === 'fast_extract' ? 'fast_extract' : 'deep_reasoning'),
      signal,
      invoke: (cleanModel, effort) =>
        this.withCodexTurnDir('Codex CLI execution aborted.', signal, async ({ codexBin, turnDir, token }) => {
          const schemaPath = path.join(turnDir, `codex-schema-${token}.json`);
          const outputPath = path.join(turnDir, `codex-out-${token}.json`);
          const fullPrompt = [
            input.systemInstruction.trim(),
            input.userPrompt.trim(),
            `Return ONLY valid JSON matching the provided output schema (${input.schemaName}).`,
          ].filter(Boolean).join('\n\n');
          const args = [
            'exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only',
            ...(cleanModel ? ['--model', cleanModel] : []),
            ...(effort ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
            ...(this.options.extraExecArgs ?? []),
            '--output-schema', schemaPath, '-o', outputPath, '-',
          ];
          await fs.writeFile(schemaPath, JSON.stringify(jsonSchema, null, 2), { encoding: 'utf8', mode: 0o600 });
          const res = await runManagedCliExec({ executablePath: codexBin, args, cwd: turnDir, stdinText: fullPrompt, timeoutMs, signal, env: this.options.env });
          this.assertNotAbortedOrFailed(res, { label: 'Codex CLI execution', abortMessage: 'Codex CLI execution aborted.', timeoutMs, codexBin });
          const fileOutput = await fs.readFile(outputPath, 'utf8').catch(() => res.stdout);
          return input.outputSchema.parse(extractJsonPayload(fileOutput.trim() || res.stdout));
        }),
    });
    return value;
  }

  async testConnection(opts?: { slot?: TaskModelSlot; modelId?: string | null; exactModelRequired?: boolean }): Promise<TestProviderResponse> {
    const base = initTestProbe(opts?.modelId, 'cli_text', KNOWN_CODEX_MODELS);
    const { requestedModel } = base;

    if (opts?.slot && !CODEX_ELIGIBLE_SLOTS.includes(opts.slot)) {
      return buildTestResponse({
        ...base,
        ok: false,
        message: `Codex CLI only supports text slots (${CODEX_ELIGIBLE_SLOTS.join(', ')}); slot "${opts.slot}" requires Gemini or an OpenAI-compatible multimodal/embedding endpoint.`,
        errorKind: 'unknown',
        serviceReachable: false,
        effectiveModel: null,
      });
    }

    const status = await this.getStatus();
    if (!status.installed) {
      return buildTestResponse({
        ...base,
        ok: false,
        message: status.statusText,
        errorKind: 'network_unreachable',
        serviceReachable: false,
        effectiveModel: null,
        catalogModels: [],
        detectedModels: [],
      });
    }
    if (!status.loggedIn) {
      return buildTestResponse({
        ...base,
        ok: false,
        message: `${status.statusText} (${status.loginHint})`,
        error: status.statusText,
        errorKind: 'cli_not_logged_in',
        serviceReachable: true,
        effectiveModel: null,
      });
    }

    try {
      const turnRes = await this.runAgentTurn({
        modelId: requestedModel ?? undefined,
        exactModelRequired: opts?.exactModelRequired,
        systemInstruction: 'Connectivity probe.',
        userPrompt: 'Reply with OK',
      });
      const effectiveModel = turnRes.effectiveModel || 'default';
      return buildTestResponse({
        ...base,
        ok: true,
        message: `Codex CLI ready (${status.authMode}, ${effectiveModel}): ${status.statusText}`,
        inferenceVerified: true,
        effectiveModel,
        downgradeReason: turnRes.downgraded && requestedModel ? `Requested model "${requestedModel}" was unsupported; fell back to Codex default.` : null,
      });
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      const errorKind = classifyProviderErrorKind(rawMessage, { isUnsupportedModel: this.isUnsupportedCodexModelError(rawMessage), authPattern: /not logged in|unauthenticated|auth/i });
      return buildTestResponse({
        ...base,
        ok: false,
        message: `Codex CLI verification failed: ${rawMessage}`,
        error: rawMessage,
        errorKind,
        serviceReachable: true,
        modelInCatalog: errorKind === 'model_not_found' ? false : null,
        effectiveModel: null,
        downgradeReason: null,
      });
    }
  }
}
