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
});

export async function resolvePersonalMcpToken(db: AppDatabase, rawToken: string): Promise<AuthenticatedCloudUser | null> {
  const trimmed = rawToken.trim();
  if (!trimmed) return null;
  const row = (await db.select().from(schema.userMcpTokens).where(and(eq(schema.userMcpTokens.tokenHash, hashMcpToken(trimmed)), isNull(schema.userMcpTokens.revokedAt))).limit(1))[0];
  if (!row) return null;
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
}

export function createCloudAuthRouterAndMiddleware(deps: CreateCloudAuthDeps): Router {
  const router = Router();
  const env = deps.env ?? process.env;
  const enabled = isCloudAuthEnabled(env);
  const firebaseConfig = enabled ? loadFirebaseWebConfig(env, deps.packageRoot) : null;
  const projectId = firebaseConfig?.projectId || env.GOOGLE_CLOUD_PROJECT?.trim() || env.GCLOUD_PROJECT?.trim() || undefined;
  let legacyClaimedForAdmin = false;

  async function verifyCredential(req: Request): Promise<AuthenticatedCloudUser | null> {
    const bearer = extractBearerToken(req);
    const cookieVal = parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]?.trim() || null;
    if (deps.verifyTokenOverride) {
      const candidate = bearer || cookieVal;
      return candidate ? deps.verifyTokenOverride(candidate) : null;
    }
    const adminAuth = getAdminAuth(getFirebaseAdminApp(projectId));
    const toUser = (d: { uid: string; email?: string; name?: string; picture?: string; email_verified?: boolean }): AuthenticatedCloudUser => ({
      uid: d.uid,
      email: d.email ?? null,
      displayName: typeof d.name === 'string' ? d.name : null,
      photoURL: typeof d.picture === 'string' ? d.picture : null,
      emailVerified: d.email_verified !== false,
    });
    if (bearer) {
      try { return toUser(await adminAuth.verifyIdToken(bearer)); } catch { return null; }
    }
    if (cookieVal) {
      try { return toUser(await adminAuth.verifySessionCookie(cookieVal, true)); } catch {
        try { return toUser(await adminAuth.verifyIdToken(cookieVal)); } catch { return null; }
      }
    }
    return null;
  }

  async function maybeClaimLegacyProjects(user: AuthenticatedCloudUser): Promise<void> {
    if (legacyClaimedForAdmin) return;
    const adminEmail = (env.FIELDNOTES_ADMIN_EMAIL ?? '').trim().toLowerCase();
    if (!adminEmail || !user.email || !user.emailVerified || user.email.trim().toLowerCase() !== adminEmail) return;
    legacyClaimedForAdmin = true;
    try {
      await deps.db.update(schema.projects).set({ ownerUid: user.uid, ownerEmail: user.email, visibility: 'private' }).where(isNull(schema.projects.ownerUid));
    } catch {
      legacyClaimedForAdmin = false;
    }
  }

  const writeCookie = (res: Response, req: Request, value: string, maxAgeSec: number): void => {
    const isSecure = req.secure || req.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() === 'https';
    res.setHeader('Set-Cookie', [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`, 'Path=/', `Max-Age=${maxAgeSec}`, 'HttpOnly', 'SameSite=Lax',
      ...(isSecure ? ['Secure'] : []),
    ].join('; '));
  };

  router.get('/auth/config', async (req: Request, res: Response) => {
    if (!enabled) {
      const payload: CloudAuthConfigResponse = { mode: 'local', firebaseConfig: null, user: null };
      res.status(200).json(payload);
      return;
    }
    const user = await verifyCredential(req);
    const allowedUser = user && isEmailAllowed(user.email, env) ? user : null;
    if (allowedUser) await maybeClaimLegacyProjects(allowedUser);
    res.status(200).json({ mode: 'firebase', firebaseConfig, user: allowedUser ? toUserDto(allowedUser) : null } satisfies CloudAuthConfigResponse);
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
    const user = await verifyCredential(req);
    if (!user) {
      res.status(401).json({ errorCode: 'INVALID_AUTH_TOKEN', message: 'Invalid or expired Firebase ID token.' });
      return;
    }
    if (!isEmailAllowed(user.email, env)) {
      res.status(403).json({ errorCode: 'EMAIL_NOT_ALLOWED', message: 'Your Google account is not authorized for this FieldNotes workspace.' });
      return;
    }
    await maybeClaimLegacyProjects(user);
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
    writeCookie(res, req, '', 0);
    res.status(200).json({ ok: true });
  });

  if (!enabled) return router;

  router.use(async (req: CloudAuthRequest, res: Response, next: NextFunction) => {
    const { normalized: normalizedPath, lower: normalizedPathLower } = normalizeAuthPath(req.path);
    if (PUBLIC_PATHS.has(normalizedPathLower)) return next();
    const user = await verifyCredential(req);
    if (!user) {
      res.status(401).json({ errorCode: 'AUTH_REQUIRED', code: 'AUTH_REQUIRED', message: 'Please sign in with Google to access this FieldNotes workspace.' });
      return;
    }
    if (!isEmailAllowed(user.email, env)) {
      res.status(403).json({ errorCode: 'EMAIL_NOT_ALLOWED', code: 'EMAIL_NOT_ALLOWED', message: 'Your Google account is not authorized for this FieldNotes workspace.' });
      return;
    }
    await maybeClaimLegacyProjects(user);
    req.cloudUser = user;

    const projMatch = PROJECT_PATH_RE.exec(normalizedPath);
    if (projMatch) {
      let rawSeg: string;
      try {
        rawSeg = decodeURIComponent(projMatch[1] ?? '');
      } catch {
        res.status(400).json({ errorCode: 'BAD_REQUEST', code: 'BAD_REQUEST', message: 'Malformed URL encoding.' });
        return;
      }
      const segLower = rawSeg.toLowerCase();
      const subPathLower = (projMatch[2] ?? '').toLowerCase();
      const isCollectionRoute = req.method === 'POST' && subPathLower === '' && (segLower === 'import' || segLower === 'seed-case04');
      if (rawSeg && !isCollectionRoute) {
        const ownerOnly = (req.method === 'DELETE' && subPathLower === '') || (req.method === 'PATCH' && subPathLower === 'visibility');
        const access = await canUserAccessProject(deps.db, rawSeg, user, ownerOnly ? 'owner_only' : 'read_write');
        if (access.found && !access.allowed) {
          res.status(403).json({
            errorCode: 'PROJECT_ACCESS_DENIED',
            code: 'PROJECT_ACCESS_DENIED',
            message: ownerOnly
              ? 'Only the project owner can delete this project or change its sharing visibility.'
              : 'You do not have permission to access this private project.',
          });
          return;
        }
      }
    }

    if (normalizedPathLower === '/projects/import' && req.method === 'POST' && req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
      const b = req.body as Record<string, unknown>;
      if (b.mode === 'overwrite_existing' && typeof b.targetProjectId === 'string' && b.targetProjectId.trim()) {
        const access = await canUserAccessProject(deps.db, b.targetProjectId.trim(), user, 'owner_only');
        if (access.found && !access.allowed) {
          res.status(403).json({ errorCode: 'PROJECT_ACCESS_DENIED', code: 'PROJECT_ACCESS_DENIED', message: 'Only the project owner can overwrite an existing project.' });
          return;
        }
      }
    }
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
