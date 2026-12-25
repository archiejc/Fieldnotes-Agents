import crypto from 'node:crypto';
import type { Request } from 'express';

const ipSaltByUtcDay = new Map<string, string>();
const MAX_CACHED_SALT_DAYS = 7;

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

function getDailyIpSalt(utcDate: string): string {
  let salt = ipSaltByUtcDay.get(utcDate);
  if (!salt) {
    salt = crypto.randomBytes(32).toString('base64url');
    ipSaltByUtcDay.set(utcDate, salt);
    if (ipSaltByUtcDay.size > MAX_CACHED_SALT_DAYS) {
      const oldestKey = ipSaltByUtcDay.keys().next().value;
      if (oldestKey !== undefined && oldestKey !== utcDate) {
        ipSaltByUtcDay.delete(oldestKey);
      }
    }
  }
  return salt;
}

/**
 * Hashes a client IP with a per-day random salt keyed by UTC date (`YYYY-MM-DD`).
 */
export function hashClientIp(ip: string, now: Date = new Date()): string {
  const utcDate = now.toISOString().slice(0, 10);
  const salt = getDailyIpSalt(utcDate);
  return crypto.createHash('sha256').update(`${salt}:${utcDate}:${ip}`, 'utf8').digest('hex');
}
