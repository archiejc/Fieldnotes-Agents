import fs from 'node:fs';
import path from 'node:path';

export interface MockCodexState {
  installed: boolean;
  loggedIn: boolean;
  authMode: 'chatgpt' | 'api_key' | 'agent_identity';
}

export interface MockCodexInvocation {
  timestamp: string;
  args: string[];
  subcommand: string;
  model: string | null;
  schemaPath: string | null;
  outputPath: string | null;
  promptSnippet: string;
}

export interface MockCodexHandle {
  readonly binDir: string;
  readonly codexBinaryPath: string;
  readonly codexHomeDir: string;
  readonly stateFilePath: string;
  getState(): MockCodexState;
  setState(patch: Partial<MockCodexState>): MockCodexState;
  getInvocations(): MockCodexInvocation[];
  clearInvocations(): void;
  buildPathEnv(basePath?: string): string;
}

export interface CreateMockCodexOptions {
  scratchDir: string;
  mockLlmOrigin: string;
  initialState?: Partial<MockCodexState>;
}

function renderCodexShimScript(
  stateFilePath: string,
  invocationsFilePath: string,
  mockLlmOrigin: string,
): string {
  return `#!/usr/bin/env node
const fs = require('node:fs');

const STATE_FILE = ${JSON.stringify(stateFilePath)};
const INVOCATIONS_FILE = ${JSON.stringify(invocationsFilePath)};
const MOCK_LLM_ORIGIN = ${JSON.stringify(mockLlmOrigin)};

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
  } catch {
    return { installed: true, loggedIn: true, authMode: 'chatgpt' };
  }
}

function recordInvocation(entry) {
  try {
    fs.appendFileSync(INVOCATIONS_FILE, JSON.stringify(entry) + '\\n', 'utf-8');
  } catch {
    // Ignore logging errors in ephemeral teardown
  }
}

async function readStdinText() {
  if (process.stdin.isTTY) {
    return '';
  }
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

async function main() {
  const args = process.argv.slice(2);
  const first = args[0] ?? '';

  if (first === '--version' || first === '-V' || first === 'version') {
    recordInvocation({
      timestamp: new Date().toISOString(),
      args,
      subcommand: 'version',
      model: null,
      schemaPath: null,
      outputPath: null,
      promptSnippet: '',
    });
    process.stdout.write('codex-cli 0.112.0-mock\\n');
    process.exit(0);
  }

  if ((first === 'login' || first === 'auth') && args[1] === 'status') {
    const state = readState();
    recordInvocation({
      timestamp: new Date().toISOString(),
      args,
      subcommand: 'login_status',
      model: null,
      schemaPath: null,
      outputPath: null,
      promptSnippet: '',
    });
    if (!state.loggedIn) {
      process.stderr.write('Not logged in. Run "codex login" to authenticate.\\n');
      process.exit(1);
    }
    if (state.authMode === 'api_key') {
      process.stdout.write('Logged in using an API key\\n');
    } else if (state.authMode === 'agent_identity') {
      process.stdout.write('Logged in using agent identity\\n');
    } else {
      process.stdout.write('Logged in using ChatGPT\\n');
    }
    process.exit(0);
  }

  if (first === 'exec') {
    const state = readState();
    if (!state.loggedIn) {
      process.stderr.write('Error: Not logged in to Codex CLI.\\n');
      process.exit(1);
    }

    let schemaPath = null;
    let outputPath = null;
    let model = null;
    let jsonEvents = false;
    const positional = [];

    for (let i = 1; i < args.length; i++) {
      const arg = args[i];
      if (arg === '--output-schema' && i + 1 < args.length) {
        schemaPath = args[++i];
      } else if (arg.startsWith('--output-schema=')) {
        schemaPath = arg.slice('--output-schema='.length);
      } else if ((arg === '-o' || arg === '--output-last-message') && i + 1 < args.length) {
        outputPath = args[++i];
      } else if (arg.startsWith('--output-last-message=')) {
        outputPath = arg.slice('--output-last-message='.length);
      } else if ((arg === '-m' || arg === '--model') && i + 1 < args.length) {
        model = args[++i];
      } else if (arg.startsWith('--model=')) {
        model = arg.slice('--model='.length);
      } else if ((arg === '-s' || arg === '--sandbox' || arg === '-C' || arg === '--cd' || arg === '-c' || arg === '--config') && i + 1 < args.length) {
        i += 1;
      } else if (arg === '--json' || arg === '--experimental-json') {
        jsonEvents = true;
      } else if (arg === '-') {
        positional.push('-');
      } else if (!arg.startsWith('-')) {
        positional.push(arg);
      }
    }

    const stdinPrompt = await readStdinText();
    const argPrompt = positional.filter((p) => p !== '-').join('\\n');
    const promptText = [argPrompt, stdinPrompt].filter(Boolean).join('\\n');

    let schema = null;
    if (schemaPath && fs.existsSync(schemaPath)) {
      try {
        schema = JSON.parse(fs.readFileSync(schemaPath, 'utf-8'));
      } catch (err) {
        process.stderr.write('Failed to parse --output-schema JSON: ' + String(err) + '\\n');
        process.exit(2);
      }
    }

    recordInvocation({
      timestamp: new Date().toISOString(),
      args,
      subcommand: 'exec',
      model,
      schemaPath,
      outputPath,
      promptSnippet: promptText.slice(-240),
    });

    const resp = await fetch(MOCK_LLM_ORIGIN + '/__mock/synthesize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schemaName: 'codex_exec',
        schema,
        promptText,
        model: model ?? 'codex-mock',
        source: 'codex_cli',
      }),
    });

    if (!resp.ok) {
      const errBody = await resp.text();
      process.stderr.write('Upstream Codex synthesis error (' + resp.status + '): ' + errBody + '\\n');
      process.exit(1);
    }

    const body = await resp.json();
    const jsonText = typeof body.jsonText === 'string' ? body.jsonText : JSON.stringify(body.data ?? {});

    if (outputPath) {
      fs.writeFileSync(outputPath, jsonText, 'utf-8');
    }

    if (jsonEvents) {
      process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th_mock_01' }) + '\\n');
      process.stdout.write(
        JSON.stringify({
          type: 'item.completed',
          item: { id: 'msg_mock_01', type: 'agent_message', text: jsonText },
        }) + '\\n',
      );
      process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
    } else {
      process.stdout.write(jsonText + '\\n');
    }
    process.exit(0);
  }

  process.stderr.write('Unsupported mock codex invocation: ' + args.join(' ') + '\\n');
  process.exit(2);
}

main().catch((err) => {
  process.stderr.write(String(err?.stack ?? err) + '\\n');
  process.exit(1);
});
`;
}

export function createMockCodexCli(opts: CreateMockCodexOptions): MockCodexHandle {
  const codexRoot = path.join(opts.scratchDir, 'mock-codex');
  const binDir = path.join(codexRoot, 'bin');
  const codexHomeDir = path.join(codexRoot, 'home');
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(codexHomeDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(codexRoot, 'package.json'),
    JSON.stringify({ private: true, type: 'commonjs' }),
    { mode: 0o600 },
  );

  const codexBinaryPath = path.join(binDir, 'codex');
  const disabledBinaryPath = path.join(binDir, '.codex-uninstalled-shim');
  const stateFilePath = path.join(codexRoot, 'codex-state.json');
  const invocationsFilePath = path.join(codexRoot, 'codex-invocations.jsonl');

  let state: MockCodexState = {
    installed: true,
    loggedIn: true,
    authMode: 'chatgpt',
    ...opts.initialState,
  };

  const scriptSource = renderCodexShimScript(
    stateFilePath,
    invocationsFilePath,
    opts.mockLlmOrigin,
  );

  const syncStateToDisk = (): void => {
    fs.writeFileSync(stateFilePath, JSON.stringify(state, null, 2), { mode: 0o600 });
    if (state.installed) {
      if (!fs.existsSync(codexBinaryPath)) {
        if (fs.existsSync(disabledBinaryPath)) {
          fs.renameSync(disabledBinaryPath, codexBinaryPath);
        } else {
          fs.writeFileSync(codexBinaryPath, scriptSource, { mode: 0o755 });
        }
      }
      fs.chmodSync(codexBinaryPath, 0o755);
    } else {
      if (fs.existsSync(codexBinaryPath)) {
        fs.renameSync(codexBinaryPath, disabledBinaryPath);
      }
    }
  };

  fs.writeFileSync(codexBinaryPath, scriptSource, { mode: 0o755 });
  fs.writeFileSync(invocationsFilePath, '', { mode: 0o600 });
  syncStateToDisk();

  return {
    binDir,
    codexBinaryPath,
    codexHomeDir,
    stateFilePath,
    getState(): MockCodexState {
      return { ...state };
    },
    setState(patch: Partial<MockCodexState>): MockCodexState {
      state = { ...state, ...patch };
      syncStateToDisk();
      return { ...state };
    },
    getInvocations(): MockCodexInvocation[] {
      if (!fs.existsSync(invocationsFilePath)) return [];
      const raw = fs.readFileSync(invocationsFilePath, 'utf-8').trim();
      if (!raw) return [];
      return raw
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as MockCodexInvocation);
    },
    clearInvocations(): void {
      fs.writeFileSync(invocationsFilePath, '', { mode: 0o600 });
    },
    buildPathEnv(basePath = process.env.PATH ?? ''): string {
      return basePath ? `${binDir}:${basePath}` : binDir;
    },
  };
}
