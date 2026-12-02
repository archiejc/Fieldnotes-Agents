import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiClient, type OpaqueApiClient } from './apiClient';
import type { MockCodexHandle } from './mockCodexCli';
import type { MockLlmServerHandle } from './mockLlmServer';
import type { HealthResponse, ModelOnboardingStatus } from './wireTypes';

export const DEFAULT_SCRATCH_BASE =
  '/home/antigravity/.gemini/jetski/scratch/teamwork_tmp';

const SYSTEM_TEMP_PATTERN = /^\/(?:var\/)?t[m]p(?:\/|$)/;

const HELPER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HELPER_DIR, '..', '..', '..');
const TSX_BIN = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');

export function assertNonSystemScratchPath(candidatePath: string): string {
  const resolved = path.resolve(candidatePath);
  if (SYSTEM_TEMP_PATTERN.test(resolved)) {
    throw new Error(
      `Forbidden system temp directory detected ("${resolved}"). All scratch artifacts must stay under ${DEFAULT_SCRATCH_BASE}.`,
    );
  }
  return resolved;
}

export function resolveScratchRoot(): string {
  const candidates = [
    process.env.FIELDNOTES_E2E_SCRATCH_DIR,
    process.env.TMPDIR,
  ];
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (trimmed && path.isAbsolute(trimmed) && !SYSTEM_TEMP_PATTERN.test(trimmed)) {
      fs.mkdirSync(trimmed, { recursive: true, mode: 0o700 });
      return trimmed;
    }
  }
  const fallback = path.join(DEFAULT_SCRATCH_BASE, `e2e-run-${process.pid}`);
  fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
  return fallback;
}

export function createWorkerScratchDir(
  prefix = 'worker',
  parentDir?: string,
): string {
  const base = parentDir ? assertNonSystemScratchPath(parentDir) : resolveScratchRoot();
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const dir = path.join(base, `${prefix}-${uniqueSuffix}`);
  assertNonSystemScratchPath(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  return dir;
}

export async function allocateFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      if (!address || typeof address === 'string') {
        srv.close(() => reject(new Error('Failed to allocate ephemeral TCP port')));
        return;
      }
      const { port } = address;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

export class ServerStartupError extends Error {
  constructor(
    message: string,
    public readonly exitCode: number | null,
    public readonly signal: NodeJS.Signals | null,
    public readonly stdout: string,
    public readonly stderr: string,
  ) {
    super(message);
    this.name = 'ServerStartupError';
  }
}

export interface SpawnServerOptions {
  /** Optional parent scratch directory; defaults to resolveScratchRoot() */
  scratchParentDir?: string;
  /** Optional explicit server scratch dir (reused across restarts) */
  serverScratchDir?: string;
  /** Override FIELDNOTES_PGDATA_DIR (e.g. 'memory://test-db') */
  pgdataDir?: string;
  /** Custom 64-hex-char 32-byte master key */
  masterKey?: string;
  /** Optional mockCodex handle or bin directory to prepend to PATH */
  mockCodex?: MockCodexHandle | null;
  codexBinDir?: string | null;
  /** When true, do not prepend mockCodex binDir so `codex` is absent on PATH */
  omitCodexFromPath?: boolean;
  /** 'development' (Vite middleware) or 'production' (static dist) */
  nodeEnv?: 'development' | 'production';
  /** Pre-bind all 4 model capability slots to this mockLlm right after boot */
  preconfigureMockLlm?: MockLlmServerHandle | null;
  /** Explicit environment overrides applied last */
  envOverrides?: Record<string, string | undefined>;
  /** Max startup wait time in ms (default 30_000) */
  startupTimeoutMs?: number;
}

export interface FailedStartupResult {
  exited: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface RunningServerHandle {
  readonly port: number;
  readonly origin: string;
  readonly api: OpaqueApiClient;
  readonly serverScratchDir: string;
  readonly dataDir: string;
  readonly pgdataDir: string;
  readonly blobsDir: string;
  readonly masterKey: string;
  readonly pid: number | undefined;
  getHealthSnapshot(): HealthResponse;
  getLogs(): { stdout: string; stderr: string };
  configureWithMockLlm(
    mockLlm: MockLlmServerHandle,
    opts?: { apiKey?: string; label?: string },
  ): Promise<ModelOnboardingStatus>;
  restart(envOverrides?: Record<string, string | undefined>): Promise<RunningServerHandle>;
  stop(): Promise<void>;
  dispose(): Promise<void>;
}

const SCRUBBED_CREDENTIAL_ENV: Record<string, string> = {
  DATABASE_URL: '',
  S3_BUCKET: '',
  S3_ENDPOINT: '',
  S3_REGION: '',
  S3_KEY_PREFIX: '',
  S3_FORCE_PATH_STYLE: '',
  S3_ACCESS_KEY_ID: '',
  S3_SECRET_ACCESS_KEY: '',
  S3_SESSION_TOKEN: '',
  GEMINI_API_KEY: '',
  GOOGLE_API_KEY: '',
  OPENAI_API_KEY: '',
  GOOGLE_APPLICATION_CREDENTIALS: '',
  GOOGLE_CLOUD_PROJECT: '',
  GOOGLE_CLOUD_LOCATION: '',
};

function buildIsolatedServerEnv(params: {
  port: number;
  dataDir: string;
  pgdataDir: string;
  blobsDir: string;
  runtimeScratchDir: string;
  codexHomeDir: string;
  masterKey: string;
  nodeEnv: string;
  codexBinDir: string | null;
  omitCodexFromPath: boolean;
  envOverrides?: Record<string, string | undefined>;
}): NodeJS.ProcessEnv {
  const basePath = process.env.PATH ?? '';
  const effectivePath =
    !params.omitCodexFromPath && params.codexBinDir
      ? `${params.codexBinDir}:${basePath}`
      : basePath;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...SCRUBBED_CREDENTIAL_ENV,
    NODE_ENV: params.nodeEnv,
    HOST: '127.0.0.1',
    PORT: String(params.port),
    DATA_DIR: params.dataDir,
    FIELDNOTES_DATA_DIR: params.dataDir,
    FIELDNOTES_PGDATA_DIR: params.pgdataDir,
    FIELDNOTES_BLOBS_DIR: params.blobsDir,
    FIELDNOTES_MASTER_KEY: params.masterKey,
    DISABLE_HMR: 'true',
    TMPDIR: params.runtimeScratchDir,
    CODEX_HOME: params.codexHomeDir,
    PLAYWRIGHT_BROWSERS_PATH:
      process.env.PLAYWRIGHT_BROWSERS_PATH || '/opt/ms-playwright',
    PATH: effectivePath,
  };

  if (params.envOverrides) {
    for (const [key, val] of Object.entries(params.envOverrides)) {
      if (val === undefined) {
        delete env[key];
      } else {
        env[key] = val;
      }
    }
  }
  return env;
}

async function terminateChildProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    setTimeout(() => {
      if (!settled) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited
        }
        setTimeout(finish, 250);
      }
    }, 5_000).unref();
  });
}

export async function configureServerWithMockLlm(
  api: OpaqueApiClient,
  mockLlm: MockLlmServerHandle,
  opts: { apiKey?: string; label?: string } = {},
): Promise<ModelOnboardingStatus> {
  const apiKey = opts.apiKey ?? 'sk-mock-fieldnotes-e2e-7f9a';
  const label = opts.label ?? 'Mock E2E OpenAI Provider';

  const afterUpsert = await api.upsertProvider({
    kind: 'openai_compatible',
    label,
    baseUrl: mockLlm.baseUrl,
    apiKey,
    defaultModel: 'mock-fast-v1',
    enabled: true,
    bindSlots: {
      multimodal_ingest: 'mock-multimodal-v1',
      fast_extract: 'mock-fast-v1',
      deep_reasoning: 'mock-deep-v1',
      embedding: 'mock-embed-768',
    },
  });

  if (afterUpsert.allSlotsConfigured) {
    return afterUpsert;
  }

  const provider =
    afterUpsert.providers.find((p) => p.label === label) ??
    afterUpsert.providers[afterUpsert.providers.length - 1];
  if (!provider) {
    throw new Error('Failed to locate newly created mock provider profile');
  }

  return api.updateBindings({
    bindings: [
      { slot: 'multimodal_ingest', providerId: provider.id, modelId: 'mock-multimodal-v1' },
      { slot: 'fast_extract', providerId: provider.id, modelId: 'mock-fast-v1' },
      { slot: 'deep_reasoning', providerId: provider.id, modelId: 'mock-deep-v1' },
      { slot: 'embedding', providerId: provider.id, modelId: 'mock-embed-768' },
    ],
  });
}

export async function spawnFieldnotesServer(
  opts: SpawnServerOptions = {},
): Promise<RunningServerHandle> {
  const serverEntrypoint = path.join(REPO_ROOT, 'server', 'index.ts');
  if (!fs.existsSync(serverEntrypoint)) {
    throw new Error(
      `server/index.ts does not exist yet at ${serverEntrypoint} (expected once Milestone M5 lands).`,
    );
  }

  const serverScratchDir = opts.serverScratchDir
    ? assertNonSystemScratchPath(opts.serverScratchDir)
    : createWorkerScratchDir('fn-srv', opts.scratchParentDir);

  const dataDir = path.join(serverScratchDir, 'fieldnotes-data');
  const defaultPgdataDir = path.join(dataDir, 'pgdata');
  const pgdataDir = opts.pgdataDir ?? defaultPgdataDir;
  const blobsDir = path.join(dataDir, 'blobs');
  const runtimeScratchDir = path.join(serverScratchDir, 'proc-scratch');
  const codexHomeDir =
    opts.mockCodex?.codexHomeDir ?? path.join(serverScratchDir, 'codex-home');

  for (const d of [serverScratchDir, dataDir, blobsDir, runtimeScratchDir, codexHomeDir]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  if (!/^(?:memory|idb):\/\//i.test(pgdataDir)) {
    fs.mkdirSync(pgdataDir, { recursive: true, mode: 0o700 });
  }

  const masterKey =
    opts.masterKey ??
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const codexBinDir = opts.codexBinDir ?? opts.mockCodex?.binDir ?? null;
  const omitCodexFromPath = opts.omitCodexFromPath ?? false;
  const nodeEnv = opts.nodeEnv ?? 'development';
  const startupTimeoutMs = opts.startupTimeoutMs ?? 30_000;

  let currentPort = 0;
  let currentOrigin = '';
  let currentApi: OpaqueApiClient = createApiClient('http://127.0.0.1:1');
  let currentChild: ChildProcess | null = null;
  let latestHealth: HealthResponse = {
    ok: false,
    storageMode: 'pglite',
    blobMode: 'local',
    activeProjectId: '',
    modelConfigured: false,
  };
  let stdoutLog = '';
  let stderrLog = '';
  let persistedOverrides: Record<string, string | undefined> = {
    ...opts.envOverrides,
  };

  const bootProcess = async (
    extraEnvOverrides?: Record<string, string | undefined>,
  ): Promise<void> => {
    if (extraEnvOverrides) {
      persistedOverrides = { ...persistedOverrides, ...extraEnvOverrides };
    }
    currentPort = await allocateFreePort();
    currentOrigin = `http://127.0.0.1:${currentPort}`;
    currentApi = createApiClient(currentOrigin);
    stdoutLog = '';
    stderrLog = '';

    const childEnv = buildIsolatedServerEnv({
      port: currentPort,
      dataDir,
      pgdataDir,
      blobsDir,
      runtimeScratchDir,
      codexHomeDir,
      masterKey,
      nodeEnv,
      codexBinDir,
      omitCodexFromPath,
      envOverrides: persistedOverrides,
    });

    const child = spawn(TSX_BIN, [serverEntrypoint], {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    currentChild = child;

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutLog = (stdoutLog + chunk.toString('utf-8')).slice(-24_000);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrLog = (stderrLog + chunk.toString('utf-8')).slice(-24_000);
    });

    let prematureExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    const onPrematureExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
    ): void => {
      prematureExit = { code, signal };
    };
    child.once('exit', onPrematureExit);

    const deadline = Date.now() + startupTimeoutMs;
    try {
      while (Date.now() < deadline) {
        if (prematureExit !== null) {
          const exitSnapshot = prematureExit as {
            code: number | null;
            signal: NodeJS.Signals | null;
          };
          throw new ServerStartupError(
            `Fieldnotes server exited prematurely before /api/health ready (code=${exitSnapshot.code}, signal=${exitSnapshot.signal}).\nSTDERR:\n${stderrLog}\nSTDOUT:\n${stdoutLog}`,
            exitSnapshot.code,
            exitSnapshot.signal,
            stdoutLog,
            stderrLog,
          );
        }

        try {
          const health = await currentApi.getHealth();
          if (health && health.ok === true) {
            latestHealth = health;
            return;
          }
        } catch {
          // Server still initializing PGlite / Express / Vite
        }

        await new Promise((r) => setTimeout(r, 120));
      }

      await terminateChildProcess(child);
      throw new ServerStartupError(
        `Timed out after ${startupTimeoutMs}ms waiting for ${currentOrigin}/api/health.\nSTDERR:\n${stderrLog}\nSTDOUT:\n${stdoutLog}`,
        child.exitCode,
        child.signalCode,
        stdoutLog,
        stderrLog,
      );
    } finally {
      child.removeListener('exit', onPrematureExit);
    }
  };

  await bootProcess();

  if (opts.preconfigureMockLlm) {
    await configureServerWithMockLlm(currentApi, opts.preconfigureMockLlm);
    latestHealth = await currentApi.getHealth();
  }

  const handle: RunningServerHandle = {
    get port() {
      return currentPort;
    },
    get origin() {
      return currentOrigin;
    },
    get api() {
      return currentApi;
    },
    serverScratchDir,
    dataDir,
    pgdataDir,
    blobsDir,
    masterKey,
    get pid() {
      return currentChild?.pid;
    },
    getHealthSnapshot() {
      return latestHealth;
    },
    getLogs() {
      return { stdout: stdoutLog, stderr: stderrLog };
    },
    async configureWithMockLlm(mockLlm, cfgOpts) {
      const status = await configureServerWithMockLlm(currentApi, mockLlm, cfgOpts);
      latestHealth = await currentApi.getHealth();
      return status;
    },
    async restart(envOverrides) {
      await terminateChildProcess(currentChild);
      currentChild = null;
      await bootProcess(envOverrides);
      return handle;
    },
    async stop() {
      await terminateChildProcess(currentChild);
      currentChild = null;
    },
    async dispose() {
      await terminateChildProcess(currentChild);
      currentChild = null;
      fs.rmSync(serverScratchDir, { recursive: true, force: true });
    },
  };

  return handle;
}

/**
 * Helper for Tier 2 negative startup tests (e.g. invalid DATABASE_URL fail-fast verification).
 */
export async function spawnServerExpectingFailure(
  opts: SpawnServerOptions & { timeoutMs?: number } = {},
): Promise<FailedStartupResult> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  try {
    const srv = await spawnFieldnotesServer({
      ...opts,
      startupTimeoutMs: timeoutMs,
    });
    const logs = srv.getLogs();
    await srv.dispose();
    return {
      exited: false,
      exitCode: null,
      signal: null,
      stdout: logs.stdout,
      stderr: logs.stderr,
    };
  } catch (err: unknown) {
    if (err instanceof ServerStartupError) {
      return {
        exited: err.exitCode !== null || err.signal !== null,
        exitCode: err.exitCode,
        signal: err.signal,
        stdout: err.stdout,
        stderr: err.stderr,
      };
    }
    throw err;
  }
}
