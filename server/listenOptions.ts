import os from 'node:os';
import path from 'node:path';

export interface ResolvedListenOptions {
  host: string;
  rawPort: string;
  port: number;
}

export const isCloudManagedContainer = (env: Record<string, string | undefined> = process.env): boolean =>
  Boolean(env.K_SERVICE?.trim() || env.CONTROL_PLANE_PORT?.trim() || env.NGINX_PORT?.trim());

function readCliFlagValue(argv: readonly string[], flags: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) continue;
    for (const flag of flags) {
      if (arg === flag && argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('-')) return argv[i + 1]!.trim();
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1).trim();
    }
  }
  return undefined;
}

export function resolveServerListenOptions(
  env: Record<string, string | undefined> = process.env,
  argv: readonly string[] = process.argv.slice(2),
): ResolvedListenOptions {
  const host = readCliFlagValue(argv, ['--host', '-H']) || env.HOST?.trim() || (isCloudManagedContainer(env) ? '0.0.0.0' : '127.0.0.1');
  const envPort = env.PORT?.trim() || '';
  const envNginxPort = env.NGINX_PORT?.trim() || '';
  const envDefaultAppPort = env.DEFAULT_APP_PORT?.trim() || '';
  const conflicts = Boolean(envPort) && Boolean(envNginxPort) && envPort === envNginxPort;
  const rawPort =
    readCliFlagValue(argv, ['--port', '-p']) ||
    env.FIELDNOTES_PORT?.trim() ||
    (conflicts ? envDefaultAppPort || '3000' : envPort) ||
    envDefaultAppPort ||
    '3000';
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port > 65535) {
    throw new Error(`Invalid PORT="${String(rawPort)}". Expected integer 0..65535.`);
  }
  return { host, rawPort, port };
}

export interface OsUserDataDirParams {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  homedir?: string;
}

export function resolveOsUserDataDir(params: OsUserDataDirParams = {}): string {
  const platform = params.platform ?? process.platform;
  const env = params.env ?? process.env;
  if (platform === 'win32') {
    const appData = (env.APPDATA ?? env.AppData ?? '').trim();
    if (appData) return path.win32.join(appData, 'FieldNotes');
    return path.win32.join(params.homedir?.trim() || env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir(), 'AppData', 'Roaming', 'FieldNotes');
  }
  const home = params.homedir?.trim() || env.HOME?.trim() || os.homedir();
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support', 'FieldNotes');
  const xdg = (env.XDG_DATA_HOME ?? '').trim();
  return xdg && path.posix.isAbsolute(xdg) ? path.posix.join(xdg, 'fieldnotes') : path.posix.join(home, '.local', 'share', 'fieldnotes');
}

export function isTestSandboxEnvironment(
  env: Record<string, string | undefined> = process.env,
  execArgv: readonly string[] = process.execArgv,
  argv: readonly string[] = process.argv,
): boolean {
  if (env.NODE_TEST_CONTEXT?.trim() || (env.NODE_ENV ?? '').trim() === 'test' || (env.FIELDNOTES_TEST_SANDBOX ?? '').trim() === '1' || env.PLAYWRIGHT_TEST?.trim() || env.TEST_WORKER_INDEX?.trim()) {
    return true;
  }
  return [...execArgv, ...argv].some((a) => Boolean(a) && (a === '--test' || a.startsWith('--test=') || a.startsWith('--test-') || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(a)));
}

export interface ResolveRuntimeDataDirOptions extends OsUserDataDirParams {
  tmpdir?: string;
  execArgv?: readonly string[];
  argv?: readonly string[];
  allowOsDataDirForTest?: boolean;
}

export function resolveDefaultRuntimeDataDir(
  _repoRoot?: string,
  env: Record<string, string | undefined> = process.env,
  options: ResolveRuntimeDataDirOptions = {},
): string {
  const explicit = env.FIELDNOTES_DATA_DIR?.trim() || env.DATA_DIR?.trim();
  if (explicit) return options.platform === 'win32' ? path.win32.resolve(explicit) : path.resolve(explicit);
  const tmpBase = options.tmpdir?.trim() || os.tmpdir();
  if (isCloudManagedContainer(env)) return path.join(tmpBase, 'fieldnotes-runtime-data');
  if (!options.allowOsDataDirForTest && isTestSandboxEnvironment(env, options.execArgv, options.argv)) {
    return path.join(tmpBase, `fieldnotes-test-sandbox-${process.pid}`);
  }
  return resolveOsUserDataDir({ platform: options.platform, env, homedir: options.homedir });
}

export function validateEarlyDatabaseUrl(rawDbUrl: string | undefined): void {
  const trimmed = (rawDbUrl ?? '').trim();
  if (!trimmed) return;
  if (!/^postgres(?:ql)?:\/\//i.test(trimmed)) {
    throw new Error(`Invalid DATABASE_URL scheme: expected "postgres://" or "postgresql://", received "${trimmed.slice(0, 48)}".`);
  }
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { throw new Error('Malformed DATABASE_URL connection string.'); }
  if (!parsed.hostname) throw new Error('Invalid DATABASE_URL: missing PostgreSQL hostname.');
}
