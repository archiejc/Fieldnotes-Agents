import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Request } from 'express';
import type { AppDatabase } from '../db/client';

const DAILY_SALT_BUCKET_PREFIX = 'daily-salt:';

function safeDecodeSegment(seg: string): string {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

/**
 * Normalizes an API path (relative to `/api` mount) for case-insensitive,
 * trailing-slash-insensitive, duplicate-slash-insensitive policy comparisons.
 */
export function normalizeApiPath(rawPath: string): string {
  const withoutQuery = (rawPath ?? '').split('?')[0] ?? '';
  const withLeading = withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`;
  let decoded = withLeading;
  try {
    decoded = decodeURIComponent(withLeading);
  } catch {
    decoded = withLeading.split('/').map(safeDecodeSegment).join('/');
  }
  const collapsed = decoded.replace(/\/{2,}/g, '/');
  const trimmed = collapsed.replace(/\/+$/, '');
  return (trimmed || '/').toLowerCase();
}

export interface ParsedProjectRoute {
  isProjectItem: boolean;
  projectId: string;
  subPathLower: string;
  isImport: boolean;
  isSeedCase04: boolean;
}

/**
 * Parses a `/projects/...` route while preserving the original case of the
 * `:projectId` segment for exact database lookups and normalizing all static
 * segments (including percent-encoded characters) to lowercase.
 */
export function parseProjectRoute(rawPath: string): ParsedProjectRoute {
  const withoutQuery = (rawPath ?? '').split('?')[0] ?? '';
  const segments = withoutQuery
    .split('/')
    .filter((s) => s.length > 0)
    .map(safeDecodeSegment);

  if (segments.length < 2 || segments[0]!.toLowerCase() !== 'projects') {
    return {
      isProjectItem: false,
      projectId: '',
      subPathLower: '',
      isImport: false,
      isSeedCase04: false,
    };
  }

  const seg1 = segments[1]!;
  const seg1Lower = seg1.toLowerCase();
  if (segments.length === 2 && seg1Lower === 'import') {
    return {
      isProjectItem: false,
      projectId: '',
      subPathLower: '',
      isImport: true,
      isSeedCase04: false,
    };
  }
  if (segments.length === 2 && seg1Lower === 'seed-case04') {
    return {
      isProjectItem: false,
      projectId: '',
      subPathLower: '',
      isImport: false,
      isSeedCase04: true,
    };
  }

  return {
    isProjectItem: true,
    projectId: seg1,
    subPathLower: segments
      .slice(2)
      .map((s) => s.toLowerCase())
      .join('/'),
    isImport: false,
    isSeedCase04: false,
  };
}

const EXACT_GUEST_ALLOWED: ReadonlyArray<readonly [string, string]> = [
  ['GET', '/bootstrap'],
  ['GET', '/projects'],
  ['POST', '/projects'],
  ['POST', '/projects/seed-case04'],
  ['POST', '/projects/import'],
  ['GET', '/models/status'],
  ['GET', '/providers/status'],
  ['GET', '/parsers/status'],
  ['GET', '/auth/me'],
  ['POST', '/auth/guest/end'],
];

const EXACT_GUEST_ALLOWED_SET = new Set(EXACT_GUEST_ALLOWED.map(([m, p]) => `${m} ${p}`));

/**
 * Default-deny guest allowlist (§B3). Future endpoints remain closed to guests
 * until explicitly added here.
 */
export function isGuestRouteAllowed(method: string, normalizedPath: string): boolean {
  const upperMethod = (method ?? '').trim().toUpperCase();
  const norm = normalizeApiPath(normalizedPath);

  if (EXACT_GUEST_ALLOWED_SET.has(`${upperMethod} ${norm}`)) {
    return true;
  }

  const projectMatch = /^\/projects\/([^/]+)(?:\/(.*))?$/.exec(norm);
  if (projectMatch) {
    const projectSeg = projectMatch[1] ?? '';
    const subPath = projectMatch[2] ?? '';
    if (
      !projectSeg ||
      projectSeg === '.' ||
      projectSeg === '..' ||
      projectSeg === 'import' ||
      projectSeg === 'seed-case04'
    ) {
      return false;
    }
    if (subPath === 'visibility' || subPath.startsWith('visibility/')) {
      return false;
    }
    if (subPath === 'workspace-dir' || subPath.startsWith('workspace-dir/')) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * Strips the `refresh` query param from `GET /providers/status` requests made
 * by guest sessions so guests cannot trigger active provider probing.
 */
export function stripGuestProviderStatusQuery(req: Request): void {
  if (req.query && typeof req.query === 'object' && 'refresh' in req.query) {
    delete (req.query as Record<string, unknown>).refresh;
  }
}

/**
 * Extracts the client IP for rate-limiting, taking the RIGHTMOST non-empty
 * entry in `X-Forwarded-For` so spoofed leftmost entries cannot bypass limits.
 */
export function extractClientIp(req: Request): string | null {
  const rawXff = req.headers['x-forwarded-for'];
  const xffStr = Array.isArray(rawXff) ? rawXff.join(',') : typeof rawXff === 'string' ? rawXff : '';
  if (xffStr) {
    const parts = xffStr
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (parts.length > 0) {
      return parts[parts.length - 1]!;
    }
  }
  const reqIp = typeof req.ip === 'string' ? req.ip.trim() : '';
  if (reqIp) return reqIp;
  const sockIp = typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress.trim() : '';
  return sockIp || null;
}

function generateRandomPositive63BitIntString(): string {
  const raw = crypto.randomBytes(8).readBigUInt64BE(0);
  // Keep strictly positive signed 64-bit BIGINT range [1, 2^62 - 1]
  const positive = (raw & 0x3fffffffffffffffn) | 1n;
  return positive.toString(10);
}

/**
 * Atomically initializes and retrieves the shared per-UTC-day IP salt stored in
 * `guest_usage_counters` (`daily-salt:YYYY-MM-DD`). All instances and restarts
 * share the exact same salt for a given UTC day with zero extra tables.
 */
export async function resolveSharedDailyIpSalt(
  db: AppDatabase,
  now: Date = new Date(),
): Promise<{ utcDate: string; salt: string }> {
  const utcDate = now.toISOString().slice(0, 10);
  const bucket = `${DAILY_SALT_BUCKET_PREFIX}${utcDate}`;
  const candidate = generateRandomPositive63BitIntString();
  await db.execute(sql`
    INSERT INTO guest_usage_counters (bucket, count, expires_at)
    VALUES (${bucket}, ${candidate}::bigint, NOW() + interval '48 hours')
    ON CONFLICT (bucket) DO NOTHING
  `);

  const res = await db.execute(sql`
    SELECT count
    FROM guest_usage_counters
    WHERE bucket = ${bucket}
    LIMIT 1
  `);
  const rows = Array.isArray(res)
    ? (res as Array<{ count?: string | number }>)
    : ((res as { rows?: Array<{ count?: string | number }> }).rows ?? []);
  const salt = rows[0]?.count !== undefined && rows[0]?.count !== null
    ? String(rows[0].count)
    : candidate;
  return { utcDate, salt };
}

/**
 * Hashes a client IP with the shared UTC-day salt.
 */
export function hashClientIpWithSalt(ip: string, utcDate: string, salt: string): string {
  return crypto.createHash('sha256').update(`${salt}:${utcDate}:${ip}`, 'utf8').digest('hex');
}

/**
 * Computes the shared hourly IP rate-limit bucket key using the Postgres-backed
 * daily salt so multiple instances and restarts share identical counters.
 */
export async function computeGuestIpHourBucket(
  db: AppDatabase,
  ip: string,
  now: Date = new Date(),
): Promise<string> {
  const { utcDate, salt } = await resolveSharedDailyIpSalt(db, now);
  const hourKey = now.toISOString().slice(0, 13);
  const ipHash = hashClientIpWithSalt(ip, utcDate, salt);
  return `guest_ip_hour:${hourKey}:${ipHash}`;
}
