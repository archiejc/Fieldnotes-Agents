import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { getApps, initializeApp, type App as FirebaseAdminApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth } from 'firebase-admin/auth';
import type {
  CloudAuthConfigResponse,
  CloudAuthUserDTO,
  CreateUserMcpTokenResponse,
  FirebaseWebConfigDTO,
  ListUserMcpTokensResponse,
  ProjectVisibility,
  UserMcpTokenDTO,
} from '../../src/domain/apiTypes';
import { schema, type AppDatabase } from '../db/client';
import {
  GUEST_TOKEN_PREFIX,
  GuestError,
  hasGuestUidPrefix,
  readGuestLimitsConfig,
  type GuestIdentity,
  type GuestRuntime,
  type GuestSessionStore,
} from '../guest/contract';
import {
  extractClientIp,
  isGuestRouteAllowed,
  normalizeApiPath,
  stripGuestProviderStatusQuery,
} from '../guest/guestPolicy';
import {
  createGuestSessionStore,
  findGuestSessionIdByTokenHash,
  hashGuestToken,
} from '../guest/guestSessions';

export interface AuthenticatedCloudUser extends CloudAuthUserDTO {
  emailVerified: boolean;
}

export interface CloudAuthRequest extends Request {
  cloudUser?: AuthenticatedCloudUser | null;
}

const SESSION_COOKIE_NAME = 'fn_session';
const SESSION_MAX_AGE_MS = 5 * 24 * 60 * 60 * 1000;
const PUBLIC_PATHS = new Set(['/health', '/auth/config', '/auth/session', '/auth/logout', '/mcp/skill', '/mcp']);
const PROJECT_PATH_RE = /^\/projects\/([^/]+)(?:\/(.*))?$/i;

export function normalizeAuthPath(rawPath: string): { normalized: string; lower: string } {
  const collapsed = (rawPath || '/').replace(/\/{2,}/g, '/');
  const withLeadingSlash = collapsed.startsWith('/') ? collapsed : `/${collapsed}`;
  const normalized = withLeadingSlash.length > 1 ? withLeadingSlash.replace(/\/+$/, '') : '/';
  return { normalized, lower: normalized.toLowerCase() };
}

const GUEST_NO_STORE_GUARDED = Symbol('fieldnotes.guestNoStoreGuarded');

function ensureNoStoreDirective(value: unknown): string {
  const parts = Array.isArray(value)
    ? value.map((v) => String(v).trim()).filter(Boolean)
    : typeof value === 'string' && value.trim()
      ? [value.trim()]
      : [];
  const joined = parts.join(', ');
  if (!joined) return 'no-store';
  return /\bno-store\b/i.test(joined) ? joined : `no-store, ${joined}`;
}

/**
 * Enforces `Cache-Control: no-store` and `Pragma: no-cache` on a response and
 * guards downstream `setHeader` / `writeHead` calls so streaming or caching
 * handlers (e.g. Sidekick SSE, 304 conditional reads) can never drop `no-store` (P1-4).
 */
export function enforceGuestNoStoreHeaders(res: Response): void {
  const marked = res as Response & { [GUEST_NO_STORE_GUARDED]?: boolean };
  if (marked[GUEST_NO_STORE_GUARDED]) {
    if (!/\bno-store\b/i.test(String(res.getHeader('Cache-Control') ?? ''))) {
      res.setHeader('Cache-Control', ensureNoStoreDirective(res.getHeader('Cache-Control')));
    }
    return;
  }
  marked[GUEST_NO_STORE_GUARDED] = true;

  const origSetHeader = res.setHeader.bind(res);
  res.setHeader = ((name: string, value: number | string | readonly string[]) => {
    if (typeof name === 'string' && name.toLowerCase() === 'cache-control') {
      return origSetHeader(name, ensureNoStoreDirective(value));
    }
    return origSetHeader(name, value);
  }) as typeof res.setHeader;

  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = ((statusCode: number, ...args: unknown[]) => {
    const lastIdx = args.length - 1;
    if (lastIdx >= 0) {
      const maybeHeaders = args[lastIdx];
      if (maybeHeaders && typeof maybeHeaders === 'object' && !Array.isArray(maybeHeaders)) {
        const hdrObj = { ...(maybeHeaders as Record<string, unknown>) };
        const existingKey = Object.keys(hdrObj).find((k) => k.toLowerCase() === 'cache-control');
        if (existingKey) {
          hdrObj[existingKey] = ensureNoStoreDirective(hdrObj[existingKey]);
        } else {
          hdrObj['Cache-Control'] = ensureNoStoreDirective(res.getHeader('Cache-Control'));
        }
        const hasPragma = Object.keys(hdrObj).some((k) => k.toLowerCase() === 'pragma');
        if (!hasPragma && !res.getHeader('Pragma')) {
          hdrObj['Pragma'] = 'no-cache';
        }
        args[lastIdx] = hdrObj;
      } else if (!/\bno-store\b/i.test(String(res.getHeader('Cache-Control') ?? ''))) {
        origSetHeader('Cache-Control', ensureNoStoreDirective(res.getHeader('Cache-Control')));
      }
    } else if (!/\bno-store\b/i.test(String(res.getHeader('Cache-Control') ?? ''))) {
      origSetHeader('Cache-Control', ensureNoStoreDirective(res.getHeader('Cache-Control')));
    }
    if (!res.getHeader('Pragma')) {
      origSetHeader('Pragma', 'no-cache');
    }
    return (origWriteHead as (...a: unknown[]) => Response)(statusCode, ...args);
  }) as typeof res.writeHead;

  origSetHeader('Cache-Control', ensureNoStoreDirective(res.getHeader('Cache-Control')));
  origSetHeader('Pragma', 'no-cache');
}

const setNoStoreHeaders = (res: Response): void => {
  enforceGuestNoStoreHeaders(res);
};

export const isCloudAuthEnabled = (env: Record<string, string | undefined> = process.env): boolean =>
  (env.FIELDNOTES_AUTH_MODE ?? '').trim().toLowerCase() === 'firebase';

function parseFirebaseConfigJson(raw: string): FirebaseWebConfigDTO | null {
  try {
    const p = JSON.parse(raw) as Record<string, unknown>;
    if (typeof p.apiKey === 'string' && typeof p.authDomain === 'string' && typeof p.projectId === 'string' && typeof p.appId === 'string') {
      return { apiKey: p.apiKey, authDomain: p.authDomain, projectId: p.projectId, appId: p.appId };
    }
  } catch { /* fall through */ }
  return null;
}

export function loadFirebaseWebConfig(
  env: Record<string, string | undefined> = process.env,
  packageRoot?: string,
): FirebaseWebConfigDTO | null {
  const inline = (env.FIELDNOTES_FIREBASE_WEB_CONFIG ?? '').trim();
  if (inline) {
    const parsed = parseFirebaseConfigJson(inline);
    if (parsed) return parsed;
  }
  const candidates = [
    ...(packageRoot ? [path.join(packageRoot, 'firebase-applet-config.json')] : []),
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ];
  for (const fp of candidates) {
    if (!fs.existsSync(fp)) continue;
    try {
      const parsed = parseFirebaseConfigJson(fs.readFileSync(fp, 'utf8'));
      if (parsed) return parsed;
    } catch { /* next */ }
  }
  return null;
}

const getFirebaseAdminApp = (projectId?: string): FirebaseAdminApp =>
  getApps()[0] ?? initializeApp(projectId ? { projectId } : undefined);

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try { out[key] = decodeURIComponent(val); } catch { out[key] = val; }
  }
  return out;
}

const extractBearerToken = (req: Request): string | null =>
  /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? '').trim())?.[1]?.trim() || null;

function isEmailAllowed(email: string | null, env: Record<string, string | undefined>): boolean {
  const raw = (env.FIELDNOTES_ALLOWED_EMAILS ?? '').trim();
  if (!raw) return true;
  if (!email) return false;
  const allowed = raw.split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
  return allowed.length === 0 || allowed.includes(email.trim().toLowerCase());
}

function resolvePublicOrigin(req: Request, env: Record<string, string | undefined>): string {
  const configured = env.FIELDNOTES_PUBLIC_URL?.trim() || env.APP_URL?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  const proto = req.get('x-forwarded-proto')?.split(',')[0]?.trim() || req.protocol || 'http';
  return `${proto}://${req.get('host')?.trim() || '127.0.0.1:3000'}`;
}

export const hashMcpToken = (rawToken: string): string =>
  crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');

const toUserDto = (u: AuthenticatedCloudUser): CloudAuthUserDTO => ({
  uid: u.uid,
  email: u.email,
  displayName: u.displayName,
  photoURL: u.photoURL,
  ...(u.isGuest ? { isGuest: true } : {}),
});

export async function resolvePersonalMcpToken(db: AppDatabase, rawToken: string): Promise<AuthenticatedCloudUser | null> {
  const trimmed = rawToken.trim();
  if (!trimmed || trimmed.startsWith(GUEST_TOKEN_PREFIX)) return null;
  const row = (await db.select().from(schema.userMcpTokens).where(and(eq(schema.userMcpTokens.tokenHash, hashMcpToken(trimmed)), isNull(schema.userMcpTokens.revokedAt))).limit(1))[0];
  if (!row || hasGuestUidPrefix(row.userUid)) return null;
  await db.update(schema.userMcpTokens).set({ lastUsedAt: new Date() }).where(eq(schema.userMcpTokens.id, row.id)).catch(() => {});
  return { uid: row.userUid, email: row.userEmail ?? null, displayName: null, photoURL: null, emailVerified: true };
}

export async function canUserAccessProject(
  db: AppDatabase,
  projectId: string,
  user: { uid: string },
  mode: 'read_write' | 'owner_only' = 'read_write',
): Promise<{ found: boolean; allowed: boolean; ownerUid: string | null; visibility: ProjectVisibility }> {
  const row = (await db.select({ id: schema.projects.id, ownerUid: schema.projects.ownerUid, visibility: schema.projects.visibility }).from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1))[0];
  if (!row) return { found: false, allowed: false, ownerUid: null, visibility: 'private' };
  const vis: ProjectVisibility = row.visibility === 'team' ? 'team' : 'private';
  const isOwner = Boolean(row.ownerUid && row.ownerUid === user.uid);
  if (hasGuestUidPrefix(user.uid)) {
    return { found: true, allowed: isOwner, ownerUid: row.ownerUid ?? null, visibility: vis };
  }
  return { found: true, allowed: mode === 'owner_only' ? isOwner : isOwner || vis === 'team', ownerUid: row.ownerUid ?? null, visibility: vis };
}

export async function resolveAdminUidByEmail(db: AppDatabase, adminEmail: string | undefined): Promise<string | null> {
  const norm = (adminEmail ?? '').trim().toLowerCase();
  if (!norm) return null;
  for (const r of await db.select({ uid: schema.projects.ownerUid, email: schema.projects.ownerEmail }).from(schema.projects)) {
    if (r.uid && r.email?.trim().toLowerCase() === norm) return r.uid;
  }
  for (const r of await db.select({ uid: schema.userMcpTokens.userUid, email: schema.userMcpTokens.userEmail }).from(schema.userMcpTokens)) {
    if (r.uid && r.email?.trim().toLowerCase() === norm) return r.uid;
  }
  return null;
}

export interface CreateCloudAuthDeps {
  db: AppDatabase;
  env?: Record<string, string | undefined>;
  packageRoot?: string;
  verifyTokenOverride?: (token: string) => Promise<AuthenticatedCloudUser | null>;
  guestStore?: GuestSessionStore;
  guestRuntime?: GuestRuntime;
}

type VerifiedCredentialResult =
  | { kind: 'none' }
  | { kind: 'guest'; user: AuthenticatedCloudUser; expiresAt: Date; source: 'bearer' | 'cookie' }
  | { kind: 'guest_ended'; source: 'bearer' | 'cookie' }
  | { kind: 'firebase'; user: AuthenticatedCloudUser; source: 'bearer' | 'cookie' }
  | { kind: 'invalid'; source: 'bearer' | 'cookie' };

const guestIdentityToUser = (identity: GuestIdentity): AuthenticatedCloudUser => ({
  uid: identity.uid,
  email: null,
  displayName: null,
  photoURL: null,
  emailVerified: false,
  isGuest: true,
});

export function createCloudAuthRouterAndMiddleware(deps: CreateCloudAuthDeps): Router {
  const router = Router();
  const env = deps.env ?? process.env;
  const enabled = isCloudAuthEnabled(env);
  const firebaseConfig = enabled ? loadFirebaseWebConfig(env, deps.packageRoot) : null;
  const projectId = firebaseConfig?.projectId || env.GOOGLE_CLOUD_PROJECT?.trim() || env.GCLOUD_PROJECT?.trim() || undefined;
  const guestStore = deps.guestStore ?? createGuestSessionStore({ db: deps.db, env });
  let legacyClaimedForAdmin = false;

  const triggerSweepBestEffort = (): void => {
    if (!deps.guestRuntime) return;
    void deps.guestRuntime.sweep({ maxSessions: 2, budgetMs: 1500 }).catch(() => {});
  };

  async function verifyFirebaseToken(token: string, isBearer: boolean): Promise<AuthenticatedCloudUser | null> {
    if (token.startsWith(GUEST_TOKEN_PREFIX)) return null;
    if (deps.verifyTokenOverride) {
      const u = await deps.verifyTokenOverride(token);
      if (!u || hasGuestUidPrefix(u.uid)) return null;
      return u;
    }
    const adminAuth = getAdminAuth(getFirebaseAdminApp(projectId));
    const toUser = (d: { uid: string; email?: string; name?: string; picture?: string; email_verified?: boolean }): AuthenticatedCloudUser => ({
      uid: d.uid,
      email: d.email ?? null,
      displayName: typeof d.name === 'string' ? d.name : null,
      photoURL: typeof d.picture === 'string' ? d.picture : null,
      emailVerified: d.email_verified !== false,
    });
    if (isBearer) {
      try {
        const u = toUser(await adminAuth.verifyIdToken(token));
        return hasGuestUidPrefix(u.uid) ? null : u;
      } catch { return null; }
    }
    try {
      const u = toUser(await adminAuth.verifySessionCookie(token, true));
      return hasGuestUidPrefix(u.uid) ? null : u;
    } catch {
      try {
        const u = toUser(await adminAuth.verifyIdToken(token));
        return hasGuestUidPrefix(u.uid) ? null : u;
      } catch { return null; }
    }
  }

  async function verifyCredential(req: Request): Promise<VerifiedCredentialResult> {
    const bearer = extractBearerToken(req);
    const cookieVal = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]?.trim() || null;

    // Strict precedence: if Authorization Bearer is present, NEVER fall back to cookie.
    if (bearer) {
      if (bearer.startsWith(GUEST_TOKEN_PREFIX)) {
        const identity = await guestStore.resolve(bearer);
        return identity
          ? { kind: 'guest', user: guestIdentityToUser(identity), expiresAt: identity.expiresAt, source: 'bearer' }
          : { kind: 'guest_ended', source: 'bearer' };
      }
      const user = await verifyFirebaseToken(bearer, true);
      return user ? { kind: 'firebase', user, source: 'bearer' } : { kind: 'invalid', source: 'bearer' };
    }

    if (cookieVal) {
      if (cookieVal.startsWith(GUEST_TOKEN_PREFIX)) {
        const identity = await guestStore.resolve(cookieVal);
        return identity
          ? { kind: 'guest', user: guestIdentityToUser(identity), expiresAt: identity.expiresAt, source: 'cookie' }
          : { kind: 'guest_ended', source: 'cookie' };
      }
      const user = await verifyFirebaseToken(cookieVal, false);
      return user ? { kind: 'firebase', user, source: 'cookie' } : { kind: 'invalid', source: 'cookie' };
    }

    return { kind: 'none' };
  }

  async function maybeClaimLegacyProjects(user: AuthenticatedCloudUser): Promise<void> {
    if (legacyClaimedForAdmin || user.isGuest || hasGuestUidPrefix(user.uid)) return;
    const adminEmail = (env.FIELDNOTES_ADMIN_EMAIL ?? '').trim().toLowerCase();
    if (!adminEmail || !user.email || !user.emailVerified || user.email.trim().toLowerCase() !== adminEmail) return;
    legacyClaimedForAdmin = true;
    try {
      await deps.db.update(schema.projects).set({ ownerUid: user.uid, ownerEmail: user.email, visibility: 'private' }).where(isNull(schema.projects.ownerUid));
    } catch {
      legacyClaimedForAdmin = false;
    }
  }

  const writeCookie = (res: Response, req: Request, value: string, maxAgeSec: number | null): void => {
    const isSecure = req.secure || req.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() === 'https';
    res.setHeader('Set-Cookie', [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
      'Path=/',
      ...(maxAgeSec !== null ? [`Max-Age=${maxAgeSec}`] : []),
      'HttpOnly',
      'SameSite=Lax',
      ...(isSecure ? ['Secure'] : []),
    ].join('; '));
  };

  const clearSessionCookie = (res: Response, req: Request): void => {
    writeCookie(res, req, '', 0);
  };

  const endGuestSessionByUid = async (guestUid: string, reason: 'exit' | 'switched_to_google'): Promise<'cleared' | 'finishing'> => {
    if (deps.guestRuntime) {
      return deps.guestRuntime.end(guestUid, reason);
    }
    await deps.db.delete(schema.guestSessions).where(eq(schema.guestSessions.id, guestUid));
    return 'cleared';
  };

  router.get('/auth/config', async (req: Request, res: Response) => {
    if (!enabled) {
      const payload: CloudAuthConfigResponse = {
        mode: 'local',
        firebaseConfig: null,
        user: null,
        guestEntryEnabled: false,
        guest: null,
      };
      res.status(200).json(payload);
      return;
    }
    triggerSweepBestEffort();
    const guestConfig = readGuestLimitsConfig(env);
    const bearer = extractBearerToken(req);
    const cookieVal = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]?.trim() || null;
    if (bearer?.startsWith(GUEST_TOKEN_PREFIX) || (!bearer && cookieVal?.startsWith(GUEST_TOKEN_PREFIX))) {
      setNoStoreHeaders(res);
    }
    const cred = await verifyCredential(req);
    if (cred.kind === 'guest') {
      setNoStoreHeaders(res);
      if (cred.source === 'bearer') {
        res.status(200).json({
          mode: 'firebase',
          firebaseConfig,
          user: toUserDto(cred.user),
          guestEntryEnabled: guestConfig.enabled,
          guest: { expiresAt: cred.expiresAt.toISOString(), idleTimeoutSec: guestConfig.idleMinutes * 60 },
        } satisfies CloudAuthConfigResponse);
        return;
      }
      // Cookie-only guest requests must NOT hydrate user on /auth/config (§F2),
      // while still enforcing Cache-Control: no-store (P1-4).
      res.status(200).json({
        mode: 'firebase',
        firebaseConfig,
        user: null,
        guestEntryEnabled: guestConfig.enabled,
        guest: null,
      } satisfies CloudAuthConfigResponse);
      return;
    }
    if (cred.kind === 'firebase' && isEmailAllowed(cred.user.email, env)) {
      await maybeClaimLegacyProjects(cred.user);
      res.status(200).json({
        mode: 'firebase',
        firebaseConfig,
        user: toUserDto(cred.user),
        guestEntryEnabled: guestConfig.enabled,
        guest: null,
      } satisfies CloudAuthConfigResponse);
      return;
    }
    res.status(200).json({
      mode: 'firebase',
      firebaseConfig,
      user: null,
      guestEntryEnabled: guestConfig.enabled,
      guest: null,
    } satisfies CloudAuthConfigResponse);
  });

  router.post('/auth/guest', async (req: Request, res: Response, next: NextFunction) => {
    setNoStoreHeaders(res);
    if (!enabled) {
      res.status(404).json({ errorCode: 'GUEST_DISABLED', code: 'GUEST_DISABLED', message: 'Guest access is only available in cloud mode.' });
      return;
    }
    if (req.headers.authorization !== undefined) {
      res.status(400).json({ errorCode: 'BAD_REQUEST', code: 'BAD_REQUEST', message: 'Do not send an Authorization header when starting a guest visit.' });
      return;
    }
    triggerSweepBestEffort();
    try {
      const guestConfig = readGuestLimitsConfig(env);
      const { token, identity } = await guestStore.create(extractClientIp(req));
      writeCookie(res, req, token, null);
      res.status(201).json({
        token,
        user: toUserDto(guestIdentityToUser(identity)),
        guest: { expiresAt: identity.expiresAt.toISOString(), idleTimeoutSec: guestConfig.idleMinutes * 60 },
      });
    } catch (err) {
      if (err instanceof GuestError) {
        res.status(err.statusCode).json({ errorCode: err.code, code: err.code, message: err.message });
        return;
      }
      next(err);
    }
  });

  router.post('/auth/guest/end', async (req: Request, res: Response, next: NextFunction) => {
    setNoStoreHeaders(res);
    if (!enabled) {
      res.status(404).json({ errorCode: 'GUEST_DISABLED', code: 'GUEST_DISABLED', message: 'Guest access is only available in cloud mode.' });
      return;
    }
    const bearer = extractBearerToken(req);
    if (!bearer || !bearer.startsWith(GUEST_TOKEN_PREFIX)) {
      res.status(401).json({ errorCode: 'AUTH_REQUIRED', code: 'AUTH_REQUIRED', message: 'Guest Bearer token is required to end a guest visit.' });
      return;
    }
    try {
      const guestUid = await findGuestSessionIdByTokenHash(deps.db, hashGuestToken(bearer));
      if (!guestUid) {
        clearSessionCookie(res, req);
        res.status(200).json({ ok: true, status: 'cleared' });
        return;
      }
      let status: 'cleared' | 'finishing';
      try {
        status = await endGuestSessionByUid(guestUid, 'exit');
      } catch {
        // Only promise content is still retained if we can positively verify the session
        // is still active and unrevoked; otherwise report unconfirmed so UI never offers
        // Return to workspace for a deleted/revoked visit (P2-3).
        const stillUsable = Boolean(await guestStore.resolve(bearer).catch(() => null));
        if (stillUsable) {
          res.status(503).json({
            errorCode: 'GUEST_END_FAILED',
            code: 'GUEST_END_FAILED',
            message: 'Not cleared yet. Your work is still here. Please try again.',
          });
        } else {
          res.status(503).json({
            errorCode: 'GUEST_END_UNCONFIRMED',
            code: 'GUEST_END_UNCONFIRMED',
            message: 'Could not confirm whether your work was cleared. Please try again.',
          });
        }
        return;
      }
      clearSessionCookie(res, req);
      res.status(200).json({ ok: true, status });
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/session', async (req: Request, res: Response) => {
    if (!enabled) {
      res.status(200).json({ ok: true, mode: 'local', user: null });
      return;
    }
    const idToken = extractBearerToken(req);
    if (!idToken) {
      res.status(401).json({ errorCode: 'AUTH_REQUIRED', message: 'Missing Authorization Bearer Firebase ID token.' });
      return;
    }
    if (idToken.startsWith(GUEST_TOKEN_PREFIX)) {
      res.status(401).json({ errorCode: 'INVALID_AUTH_TOKEN', message: 'Guest tokens cannot be exchanged for a Google session.' });
      return;
    }
    const user = await verifyFirebaseToken(idToken, true);
    if (!user) {
      res.status(401).json({ errorCode: 'INVALID_AUTH_TOKEN', message: 'Invalid or expired Firebase ID token.' });
      return;
    }
    if (!isEmailAllowed(user.email, env)) {
      res.status(403).json({ errorCode: 'EMAIL_NOT_ALLOWED', message: 'Your Google account is not authorized for this FieldNotes workspace.' });
      return;
    }
    await maybeClaimLegacyProjects(user);

    // End any guest sessions associated with body.endGuestToken or existing guest fn_session cookie.
    const guestTokensToEnd = new Set<string>();
    const bodyToken = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>).endGuestToken : undefined;
    if (typeof bodyToken === 'string' && bodyToken.trim().startsWith(GUEST_TOKEN_PREFIX)) {
      guestTokensToEnd.add(bodyToken.trim());
    }
    const existingCookie = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]?.trim() || '';
    if (existingCookie.startsWith(GUEST_TOKEN_PREFIX)) {
      guestTokensToEnd.add(existingCookie);
    }
    if (guestTokensToEnd.size > 0) {
      const guestUids = new Set<string>();
      for (const tok of guestTokensToEnd) {
        const gid = await findGuestSessionIdByTokenHash(deps.db, hashGuestToken(tok));
        if (gid) guestUids.add(gid);
      }
      for (const gid of guestUids) {
        try {
          await endGuestSessionByUid(gid, 'switched_to_google');
        } catch {
          await deps.db.update(schema.guestSessions).set({ revokedAt: new Date() }).where(eq(schema.guestSessions.id, gid)).catch(() => {});
        }
      }
    }

    let cookieValue = idToken;
    if (!deps.verifyTokenOverride) {
      try {
        cookieValue = await getAdminAuth(getFirebaseAdminApp(projectId)).createSessionCookie(idToken, { expiresIn: SESSION_MAX_AGE_MS });
      } catch { cookieValue = idToken; }
    }
    writeCookie(res, req, cookieValue, Math.floor(SESSION_MAX_AGE_MS / 1000));
    res.status(200).json({ ok: true, user: toUserDto(user) });
  });

  router.post('/auth/logout', (req: Request, res: Response) => {
    clearSessionCookie(res, req);
    res.status(200).json({ ok: true });
  });

  if (!enabled) return router;

  router.use(async (req: CloudAuthRequest, res: Response, next: NextFunction) => {
    const { normalized: normalizedPath, lower: normalizedPathLower } = normalizeAuthPath(req.path);
    const normalizedDecodedLower = normalizeApiPath(req.path);
    if (PUBLIC_PATHS.has(normalizedPathLower) || PUBLIC_PATHS.has(normalizedDecodedLower)) return next();

    const cred = await verifyCredential(req);
    if (cred.kind === 'guest_ended') {
      setNoStoreHeaders(res);
      res.status(401).json({
        errorCode: 'GUEST_SESSION_ENDED',
        code: 'GUEST_SESSION_ENDED',
        message: 'This guest visit has ended and its content was cleared.',
      });
      return;
    }
    if (cred.kind === 'none' || cred.kind === 'invalid') {
      res.status(401).json({
        errorCode: 'AUTH_REQUIRED',
        code: 'AUTH_REQUIRED',
        message: 'Please sign in with Google to access this FieldNotes workspace.',
      });
      return;
    }

    const checkProjectAndImportAccess = async (
      actor: AuthenticatedCloudUser,
    ): Promise<boolean> => {
      const upperMethod = req.method.toUpperCase();
      const projMatch = PROJECT_PATH_RE.exec(normalizedPath);
      if (projMatch) {
        let rawSeg: string;
        let decodedSubPath: string;
        try {
          rawSeg = decodeURIComponent(projMatch[1] ?? '');
          decodedSubPath = decodeURIComponent(projMatch[2] ?? '');
        } catch {
          res.status(400).json({ errorCode: 'BAD_REQUEST', code: 'BAD_REQUEST', message: 'Malformed URL encoding.' });
          return false;
        }
        const segLower = rawSeg.toLowerCase();
        const subPathLower = decodedSubPath.replace(/^\/+|\/+$/g, '').toLowerCase();
        const isCollectionRoute =
          upperMethod === 'POST' && subPathLower === '' && (segLower === 'import' || segLower === 'seed-case04');
        if (rawSeg && !isCollectionRoute) {
          const ownerOnly =
            (upperMethod === 'DELETE' && subPathLower === '') ||
            (upperMethod === 'PATCH' && subPathLower === 'visibility');
          const access = await canUserAccessProject(deps.db, rawSeg, actor, ownerOnly ? 'owner_only' : 'read_write');
          if (access.found && !access.allowed) {
            res.status(403).json({
              errorCode: 'PROJECT_ACCESS_DENIED',
              code: 'PROJECT_ACCESS_DENIED',
              message: ownerOnly
                ? 'Only the project owner can delete this project or change its sharing visibility.'
                : 'You do not have permission to access this private project.',
            });
            return false;
          }
        }
      }

      if (
        (normalizedPathLower === '/projects/import' || normalizedDecodedLower === '/projects/import') &&
        upperMethod === 'POST' &&
        req.body &&
        typeof req.body === 'object' &&
        !Array.isArray(req.body)
      ) {
        const b = req.body as Record<string, unknown>;
        if (b.mode === 'overwrite_existing' && typeof b.targetProjectId === 'string' && b.targetProjectId.trim()) {
          const access = await canUserAccessProject(deps.db, b.targetProjectId.trim(), actor, 'owner_only');
          if (access.found && !access.allowed) {
            res.status(403).json({
              errorCode: 'PROJECT_ACCESS_DENIED',
              code: 'PROJECT_ACCESS_DENIED',
              message: 'Only the project owner can overwrite an existing project.',
            });
            return false;
          }
        }
      }
      return true;
    };

    if (cred.kind === 'guest') {
      setNoStoreHeaders(res);
      if (!isGuestRouteAllowed(req.method, normalizedDecodedLower)) {
        res.status(403).json({
          errorCode: 'GUEST_NOT_ALLOWED',
          code: 'GUEST_NOT_ALLOWED',
          message: 'This action is not available during a guest visit. Sign in with Google to continue.',
        });
        return;
      }
      if (req.method.toUpperCase() === 'GET' && normalizedDecodedLower === '/providers/status') {
        stripGuestProviderStatusQuery(req);
      }
      req.cloudUser = cred.user;

      if (!(await checkProjectAndImportAccess(cred.user))) return;

      void guestStore.touch(cred.user.uid).catch(() => {});
      if (deps.guestRuntime) {
        deps.guestRuntime.runInContext(cred.user.uid, () => next());
      } else {
        next();
      }
      return;
    }

    const user = cred.user;
    if (!isEmailAllowed(user.email, env)) {
      res.status(403).json({ errorCode: 'EMAIL_NOT_ALLOWED', code: 'EMAIL_NOT_ALLOWED', message: 'Your Google account is not authorized for this FieldNotes workspace.' });
      return;
    }
    await maybeClaimLegacyProjects(user);
    req.cloudUser = user;

    if (!(await checkProjectAndImportAccess(user))) return;
    next();
  });

  router.get('/auth/me', (req: CloudAuthRequest, res: Response) => {
    res.status(200).json({ user: req.cloudUser ? toUserDto(req.cloudUser) : null });
  });

  router.get('/auth/mcp-tokens', async (req: CloudAuthRequest, res: Response, next: NextFunction) => {
    try {
      const rows = await deps.db.select().from(schema.userMcpTokens)
        .where(and(eq(schema.userMcpTokens.userUid, req.cloudUser!.uid), isNull(schema.userMcpTokens.revokedAt)))
        .orderBy(desc(schema.userMcpTokens.createdAt));
      const origin = resolvePublicOrigin(req, env);
      const tokens: UserMcpTokenDTO[] = rows.map((r) => ({ id: r.id, label: r.label, tokenPrefix: r.tokenPrefix, createdAt: r.createdAt.toISOString(), lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null }));
      res.status(200).json({ tokens, mcpEndpointUrl: `${origin}/api/mcp`, skillUrl: `${origin}/api/mcp/skill` } satisfies ListUserMcpTokensResponse);
    } catch (err) { next(err); }
  });

  router.post('/auth/mcp-tokens', async (req: CloudAuthRequest, res: Response, next: NextFunction) => {
    try {
      const user = req.cloudUser!;
      const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
      const label = (typeof b.label === 'string' ? b.label.trim() : '').slice(0, 80) || 'Personal Agent Token';
      const id = `mcptok_${crypto.randomBytes(8).toString('hex')}`;
      const rawToken = `fn_u_${crypto.randomBytes(28).toString('base64url')}`;
      const tokenPrefix = `${rawToken.slice(0, 12)}…`;
      const now = new Date();
      await deps.db.insert(schema.userMcpTokens).values({ id, userUid: user.uid, userEmail: user.email, label, tokenHash: hashMcpToken(rawToken), tokenPrefix, createdAt: now, lastUsedAt: null, revokedAt: null });
      const origin = resolvePublicOrigin(req, env);
      res.status(201).json({
        tokenRecord: { id, label, tokenPrefix, createdAt: now.toISOString(), lastUsedAt: null },
        token: rawToken,
        mcpEndpointUrl: `${origin}/api/mcp`,
        skillUrl: `${origin}/api/mcp/skill`,
      } satisfies CreateUserMcpTokenResponse);
    } catch (err) { next(err); }
  });

  router.delete('/auth/mcp-tokens/:tokenId', async (req: CloudAuthRequest, res: Response, next: NextFunction) => {
    try {
      const tokenId = String(req.params.tokenId ?? '').trim();
      await deps.db.update(schema.userMcpTokens).set({ revokedAt: new Date() })
        .where(and(eq(schema.userMcpTokens.id, tokenId), eq(schema.userMcpTokens.userUid, req.cloudUser!.uid), isNull(schema.userMcpTokens.revokedAt)));
      res.status(200).json({ ok: true, id: tokenId });
    } catch (err) { next(err); }
  });

  return router;
}
