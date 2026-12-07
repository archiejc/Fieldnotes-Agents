import os from 'node:os';
import path from 'node:path';

export interface ResolvedListenOptions {
  host: string;
  rawPort: string;
  port: number;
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

  const host = cliHost || env.HOST?.trim() || '0.0.0.0';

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

/**
 * In cloud preview containers (AI Studio / Cloud Run behind NGINX_PORT / CONTROL_PLANE_PORT),
 * keep PGlite cluster files and WAL segments in OS tmpdir outside the synced source workspace
 * so continuous binary DB writes never stall workspace file-watcher synchronization.
 */
export function resolveDefaultRuntimeDataDir(
  repoRoot: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const isCloudManagedContainer = Boolean(
    env.K_SERVICE?.trim() ||
      env.CONTROL_PLANE_PORT?.trim() ||
      env.NGINX_PORT?.trim(),
  );
  if (isCloudManagedContainer) {
    return path.join(os.tmpdir(), 'fieldnotes-runtime-data');
  }
  return path.join(repoRoot, '.fieldnotes-data');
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

