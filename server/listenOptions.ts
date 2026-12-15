import os from 'node:os';
import path from 'node:path';

export interface ResolvedListenOptions {
  host: string;
  rawPort: string;
  port: number;
}

export function isCloudManagedContainer(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(
    env.K_SERVICE?.trim() ||
      env.CONTROL_PLANE_PORT?.trim() ||
      env.NGINX_PORT?.trim(),
  );
}

function readCliFlagValue(argv: readonly string[], flagNames: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    for (const flag of flagNames) {
      if (arg === flag) {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          return next.trim();
        }
      } else if (arg.startsWith(`${flag}=`)) {
        return arg.slice(flag.length + 1).trim();
      }
    }
  }
  return undefined;
}

export function resolveServerListenOptions(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = process.argv.slice(2),
): ResolvedListenOptions {
  const cliHost = readCliFlagValue(argv, ['--host', '-H']);
  const cliPort = readCliFlagValue(argv, ['--port', '-p']);

  // Default to strict loopback 127.0.0.1 locally; retain 0.0.0.0 in managed cloud reverse-proxy containers.
  const defaultHost = isCloudManagedContainer(env) ? '0.0.0.0' : '127.0.0.1';
  const host = cliHost || env.HOST?.trim() || defaultHost;

  const envFieldnotesPort = env.FIELDNOTES_PORT?.trim() || '';
  const envPort = env.PORT?.trim() || '';
  const envNginxPort = env.NGINX_PORT?.trim() || '';
  const envDefaultAppPort = env.DEFAULT_APP_PORT?.trim() || '';

  // Behind the container's reverse proxy (nginx listening on NGINX_PORT, e.g. 8080),
  // Cloud Run sets PORT=8080 for the outer proxy while expecting the app on DEFAULT_APP_PORT (3000).
  const portConflictsWithNginxProxy =
    Boolean(envPort) && Boolean(envNginxPort) && envPort === envNginxPort;

  const rawPort =
    cliPort ||
    envFieldnotesPort ||
    (portConflictsWithNginxProxy ? envDefaultAppPort || '3000' : envPort) ||
    envDefaultAppPort ||
    '3000';

  const parsedPort = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(parsedPort) || parsedPort > 65535) {
    throw new Error(
      `Invalid PORT="${String(rawPort)}". Expected integer 0..65535.`,
    );
  }

  return {
    host,
    rawPort,
    port: parsedPort,
  };
}

export interface OsUserDataDirParams {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  homedir?: string;
}

/**
 * Pure OS standard user data directory resolver shared by desktop Electron,
 * standalone CLI (`fieldnotes`), and MCP server (`fieldnotes-mcp`):
 * - macOS (`darwin`): `~/Library/Application Support/FieldNotes`
 * - Windows (`win32`): `%APPDATA%\FieldNotes` (fallback `~/AppData/Roaming/FieldNotes`)
 * - Linux (`linux`): `$XDG_DATA_HOME/fieldnotes` (fallback `~/.local/share/fieldnotes`)
 */
export function resolveOsUserDataDir(params: OsUserDataDirParams = {}): string {
  const platform = params.platform ?? process.platform;
  const env = params.env ?? process.env;

  if (platform === 'win32') {
    const appData = (env.APPDATA ?? env.AppData ?? '').trim();
    if (appData) {
      return path.win32.join(appData, 'FieldNotes');
    }
    const winHome =
      params.homedir?.trim() ||
      env.USERPROFILE?.trim() ||
      env.HOME?.trim() ||
      os.homedir();
    return path.win32.join(winHome, 'AppData', 'Roaming', 'FieldNotes');
  }

  const posixHome = params.homedir?.trim() || env.HOME?.trim() || os.homedir();
  if (platform === 'darwin') {
    return path.posix.join(posixHome, 'Library', 'Application Support', 'FieldNotes');
  }

  const xdgDataHome = (env.XDG_DATA_HOME ?? '').trim();
  if (xdgDataHome && path.posix.isAbsolute(xdgDataHome)) {
    return path.posix.join(xdgDataHome, 'fieldnotes');
  }
  return path.posix.join(posixHome, '.local', 'share', 'fieldnotes');
}

export function isTestSandboxEnvironment(
  env: Record<string, string | undefined> = process.env,
  execArgv: readonly string[] = process.execArgv,
  argv: readonly string[] = process.argv,
): boolean {
  if (
    env.NODE_TEST_CONTEXT?.trim() ||
    (env.NODE_ENV ?? '').trim() === 'test' ||
    (env.FIELDNOTES_TEST_SANDBOX ?? '').trim() === '1' ||
    env.PLAYWRIGHT_TEST?.trim() ||
    env.TEST_WORKER_INDEX?.trim()
  ) {
    return true;
  }

  for (const arg of [...execArgv, ...argv]) {
    if (!arg) continue;
    if (
      arg === '--test' ||
      arg.startsWith('--test=') ||
      arg.startsWith('--test-') ||
      /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(arg)
    ) {
      return true;
    }
  }
  return false;
}

export interface ResolveRuntimeDataDirOptions extends OsUserDataDirParams {
  tmpdir?: string;
  execArgv?: readonly string[];
  argv?: readonly string[];
  /** Allows pure-function unit tests to inspect non-test OS paths inside a test runner. */
  allowOsDataDirForTest?: boolean;
}

/**
 * Resolves FieldNotes runtime data directory with strict precedence:
 * 1. Explicit `FIELDNOTES_DATA_DIR` / `DATA_DIR`
 * 2. Cloud container tmpdir isolation (`K_SERVICE` / `CONTROL_PLANE_PORT` / `NGINX_PORT`)
 * 3. Test/E2E sandbox isolation (`os.tmpdir()/fieldnotes-test-sandbox-<pid>`)
 * 4. Standard OS user data directory (`resolveOsUserDataDir`)
 */
export function resolveDefaultRuntimeDataDir(
  _repoRoot?: string,
  env: Record<string, string | undefined> = process.env,
  options: ResolveRuntimeDataDirOptions = {},
): string {
  const explicit = env.FIELDNOTES_DATA_DIR?.trim() || env.DATA_DIR?.trim();
  if (explicit) {
    return options.platform === 'win32'
      ? path.win32.resolve(explicit)
      : path.resolve(explicit);
  }

  const tmpBase = options.tmpdir?.trim() || os.tmpdir();
  if (isCloudManagedContainer(env)) {
    return path.join(tmpBase, 'fieldnotes-runtime-data');
  }

  if (
    !options.allowOsDataDirForTest &&
    isTestSandboxEnvironment(env, options.execArgv, options.argv)
  ) {
    return path.join(tmpBase, `fieldnotes-test-sandbox-${process.pid}`);
  }

  return resolveOsUserDataDir({
    platform: options.platform,
    env,
    homedir: options.homedir,
  });
}

export function validateEarlyDatabaseUrl(rawDbUrl: string | undefined): void {
  const trimmed = (rawDbUrl ?? '').trim();
  if (!trimmed) return;

  if (!/^postgres(?:ql)?:\/\//i.test(trimmed)) {
    throw new Error(
      `Invalid DATABASE_URL scheme: expected "postgres://" or "postgresql://", received "${trimmed.slice(0, 48)}".`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Malformed DATABASE_URL connection string.');
  }
  if (!parsed.hostname) {
    throw new Error('Invalid DATABASE_URL: missing PostgreSQL hostname.');
  }
}
