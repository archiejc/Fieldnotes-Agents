import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CodexCliStatus,
  TaskModelSlot,
  TestProviderResponse,
} from '../../src/domain/apiTypes';
import { zodToStrictJsonSchema, type StructuredGenerateInput } from '../skills/types';
import { extractJsonPayload } from './crypto';

export const CODEX_ELIGIBLE_SLOTS: ReadonlyArray<TaskModelSlot> = [
  'fast_extract',
  'deep_reasoning',
];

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

function resolveCodexBinary(options?: CodexCliProviderOptions): string {
  const envSource = options?.env ?? process.env;
  return options?.codexPath?.trim() || envSource.FIELDNOTES_CODEX_PATH?.trim() || 'codex';
}

function resolveSafeScratchDir(options?: CodexCliProviderOptions): string {
  const envSource = options?.env ?? process.env;
  const candidate =
    options?.scratchDir?.trim() ||
    envSource.FIELDNOTES_SCRATCH_DIR?.trim() ||
    (envSource.TMPDIR?.trim() &&
    envSource.TMPDIR.trim() !== '/tmp' &&
    !envSource.TMPDIR.trim().startsWith('/tmp/')
      ? path.join(envSource.TMPDIR.trim(), 'codex_cli')
      : path.resolve(process.cwd(), '.fieldnotes-data/tmp/codex'));
  const resolved = path.resolve(candidate);
  if (resolved === '/tmp' || resolved.startsWith('/tmp/')) {
    return path.resolve(process.cwd(), '.fieldnotes-data/tmp/codex');
  }
  return resolved;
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
  const codexBin = resolveCodexBinary(options);
  const timeout = options?.statusTimeoutMs ?? 5_000;
  const scratchDir = resolveSafeScratchDir(options);
  const baseEnv = options?.env ?? process.env;
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: baseEnv.PATH || process.env.PATH,
    TMPDIR: scratchDir,
  };

  return new Promise<CodexCliStatus>((resolve) => {
    execFile(
      codexBin,
      ['login', 'status'],
      {
        timeout,
        env: childEnv,
        maxBuffer: 1024 * 512,
      },
      (err, stdout, stderr) => {
        const combined = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
        const errCode = (err as NodeJS.ErrnoException | null)?.code;

        if (err && (errCode === 'ENOENT' || errCode === 'EACCES')) {
          resolve({
            installed: false,
            loggedIn: false,
            authMode: 'none',
            statusText: `Codex CLI binary not found (${codexBin}).`,
            eligibleSlots: [...CODEX_ELIGIBLE_SLOTS],
            loginHint: DEFAULT_CODEX_LOGIN_HINT,
          });
          return;
        }

        if (err) {
          resolve({
            installed: true,
            loggedIn: false,
            authMode: 'none',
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
          statusText: combined || 'Logged in via local Codex CLI.',
          eligibleSlots: [...CODEX_ELIGIBLE_SLOTS],
          loginHint: DEFAULT_CODEX_LOGIN_HINT,
        });
      },
    );
  });
}

export class CodexCliProviderAdapter {
  private readonly options: CodexCliProviderOptions;

  constructor(options: CodexCliProviderOptions = {}) {
    this.options = options;
  }

  async getStatus(): Promise<CodexCliStatus> {
    return getCodexCliStatus(this.options);
  }

  async generateStructured<T>(modelId: string, input: StructuredGenerateInput<T>): Promise<T> {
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

    const codexBin = resolveCodexBinary(this.options);
    const scratchDir = resolveSafeScratchDir(this.options);
    await fs.mkdir(scratchDir, { recursive: true, mode: 0o700 });

    const runToken = crypto.randomUUID();
    const schemaPath = path.join(scratchDir, `codex-schema-${runToken}.json`);
    const outputPath = path.join(scratchDir, `codex-out-${runToken}.json`);

    const jsonSchema = zodToStrictJsonSchema(input.outputSchema);
    const cleanModel = modelId.trim();
    const execTimeoutMs = this.options.execTimeoutMs ?? 120_000;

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
        const baseExecEnv = this.options.env ?? process.env;
        const child = spawn(codexBin, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: {
            ...baseExecEnv,
            PATH: baseExecEnv.PATH || process.env.PATH,
            TMPDIR: scratchDir,
          },
        });

        let stdout = '';
        let stderr = '';
        let stdinError: Error | undefined;
        let settled = false;

        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            child.kill('SIGKILL');
            reject(new Error(`Codex CLI execution timed out after ${execTimeoutMs}ms.`));
          }
        }, execTimeoutMs);

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');

        child.stdout.on('data', (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.stdin.on('error', (err) => {
          // Codex may exit before reading the prompt. Wait for the exit status and stderr.
          stdinError = err;
        });

        child.on('error', (err) => {
          clearTimeout(timer);
          if (!settled) {
            settled = true;
            reject(
              new Error(`Failed to launch Codex CLI (${codexBin}): ${err.message}`),
            );
          }
        });

        child.on('close', (code) => {
          clearTimeout(timer);
          if (settled) return;
          settled = true;
          if (code !== 0) {
            reject(
              new Error(
                `Codex CLI exited with code ${code}: ${(stderr || stdout).trim().slice(0, 400)}`,
              ),
            );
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
      await Promise.all([
        fs.rm(schemaPath, { force: true }).catch(() => undefined),
        fs.rm(outputPath, { force: true }).catch(() => undefined),
      ]);
    }
  }

  async testConnection(opts?: { slot?: TaskModelSlot }): Promise<TestProviderResponse> {
    const started = Date.now();
    if (opts?.slot && !CODEX_ELIGIBLE_SLOTS.includes(opts.slot)) {
      return {
        ok: false,
        latencyMs: Math.max(1, Date.now() - started),
        message: `Codex CLI only supports text slots (${CODEX_ELIGIBLE_SLOTS.join(', ')}); slot "${opts.slot}" requires Gemini or an OpenAI-compatible multimodal/embedding endpoint.`,
      };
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
    if (!status.loggedIn) {
      return {
        ok: false,
        latencyMs,
        message: `${status.statusText} (${status.loginHint})`,
      };
    }

    return {
      ok: true,
      latencyMs,
      message: `Codex CLI ready (${status.authMode}): ${status.statusText}`,
      detectedModels: ['gpt-5-codex', 'o4-mini', 'gpt-4.1'],
    };
  }
}
