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
const SESSION_MAX_AGE_MS = 5 * 24 * 60 * 60 * 1000; // 5 days

export function isCloudAuthEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (env.FIELDNOTES_AUTH_MODE ?? '').trim().toLowerCase() === 'firebase';
}

export function loadFirebaseWebConfig(
  env: Record<string, string | undefined> = process.env,
  packageRoot?: string,
): FirebaseWebConfigDTO | null {
  const inlineRaw = (env.FIELDNOTES_FIREBASE_WEB_CONFIG ?? '').trim();
  if (inlineRaw) {
    try {
      const parsed = JSON.parse(inlineRaw) as Record<string, unknown>;
      if (
        typeof parsed.apiKey === 'string' &&
        typeof parsed.authDomain === 'string' &&
        typeof parsed.projectId === 'string' &&
        typeof parsed.appId === 'string'
      ) {
        return {
          apiKey: parsed.apiKey,
          authDomain: parsed.authDomain,
          projectId: parsed.projectId,
          appId: parsed.appId,
        };
      }
    } catch {
      // Fall through to file lookup
    }
  }

  const candidatePaths = [
    ...(packageRoot ? [path.join(packageRoot, 'firebase-applet-config.json')] : []),
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
  ];
  for (const filePath of candidatePaths) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
      if (
        typeof parsed.apiKey === 'string' &&
        typeof parsed.authDomain === 'string' &&
        typeof parsed.projectId === 'string' &&
        typeof parsed.appId === 'string'
      ) {
        return {
          apiKey: parsed.apiKey,
          authDomain: parsed.authDomain,
          projectId: parsed.projectId,
          appId: parsed.appId,
        };
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function getOrInitFirebaseAdminApp(projectId?: string): FirebaseAdminApp {
  const existing = getApps();
  if (existing.length > 0) {
    return existing[0]!;
  }
  return initializeApp(projectId ? { projectId } : undefined);
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function extractBearerToken(req: Request): string | null {
  const authHeader = String(req.headers.authorization ?? '').trim();
  const match = /^Bearer\s+(.+)$/i.exec(authHeader);
  return match && match[1] ? match[1].trim() : null;
}

function isEmailAllowed(
  email: string | null,
  env: Record<string, string | undefined>,
): boolean {
  const rawList = (env.FIELDNOTES_ALLOWED_EMAILS ?? '').trim();
  if (!rawList) return true;
  if (!email) return false;
  const normalized = email.trim().toLowerCase();
  const allowed = rawList
    .split(/[\s,;]+/)
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (allowed.length === 0) return true;
  return allowed.includes(normalized);
}

function resolvePublicOrigin(
  req: Request,
  env: Record<string, string | undefined>,
): string {
  const configured = env.FIELDNOTES_PUBLIC_URL?.trim() || env.APP_URL?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  const host = req.get('host')?.trim() || '127.0.0.1:3000';
  const proto = req.get('x-forwarded-proto')?.split(',')[0]?.trim() || req.protocol || 'http';
  return `${proto}://${host}`;
}

export function hashMcpToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export async function resolvePersonalMcpToken(
  db: AppDatabase,
  rawToken: string,
): Promise<AuthenticatedCloudUser | null> {
  const trimmed = rawToken.trim();
  if (!trimmed) return null;
  const tokenHash = hashMcpToken(trimmed);
  const rows = await db
    .select()
    .from(schema.userMcpTokens)
    .where(
      and(
        eq(schema.userMcpTokens.tokenHash, tokenHash),
        isNull(schema.userMcpTokens.revokedAt),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) return null;

  await db
    .update(schema.userMcpTokens)
    .set({ lastUsedAt: new Date() })
    .where(eq(schema.userMcpTokens.id, row.id))
    .catch(() => {});

  return {
    uid: row.userUid,
    email: row.userEmail ?? null,
    displayName: null,
    photoURL: null,
    emailVerified: true,
  };
}

export async function canUserAccessProject(
  db: AppDatabase,
  projectId: string,
  user: { uid: string },
  mode: 'read_write' | 'owner_only' = 'read_write',
): Promise<{ found: boolean; allowed: boolean; ownerUid: string | null; visibility: ProjectVisibility }> {
  const rows = await db
    .select({
      id: schema.projects.id,
      ownerUid: schema.projects.ownerUid,
      visibility: schema.projects.visibility,
    })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId))
    .limit(1);

  const row = rows[0];
  if (!row) {
    return { found: false, allowed: false, ownerUid: null, visibility: 'private' };
  }

  const vis: ProjectVisibility = row.visibility === 'team' ? 'team' : 'private';
  const isOwner = Boolean(row.ownerUid && row.ownerUid === user.uid);
  const allowed = mode === 'owner_only' ? isOwner : isOwner || vis === 'team';
  return { found: true, allowed, ownerUid: row.ownerUid ?? null, visibility: vis };
}

export async function resolveAdminUidByEmail(
  db: AppDatabase,
  adminEmail: string | undefined,
): Promise<string | null> {
  const normalized = (adminEmail ?? '').trim().toLowerCase();
  if (!normalized) return null;
  const rows = await db
    .select({ ownerUid: schema.projects.ownerUid, ownerEmail: schema.projects.ownerEmail })
    .from(schema.projects);
  for (const row of rows) {
    if (row.ownerUid && row.ownerEmail && row.ownerEmail.trim().toLowerCase() === normalized) {
      return row.ownerUid;
    }
  }
  const tokenRows = await db
    .select({ userUid: schema.userMcpTokens.userUid, userEmail: schema.userMcpTokens.userEmail })
    .from(schema.userMcpTokens);
  for (const row of tokenRows) {
    if (row.userUid && row.userEmail && row.userEmail.trim().toLowerCase() === normalized) {
      return row.userUid;
    }
  }
  return null;
}

export interface CreateCloudAuthDeps {
  db: AppDatabase;
  env?: Record<string, string | undefined>;
  packageRoot?: string;
  /** Optional verifier override for deterministic unit tests without network calls. */
  verifyTokenOverride?: (token: string) => Promise<AuthenticatedCloudUser | null>;
}

export function createCloudAuthRouterAndMiddleware(deps: CreateCloudAuthDeps): Router {
  const router = Router();
  const env = deps.env ?? process.env;
  const enabled = isCloudAuthEnabled(env);
  const firebaseConfig = enabled ? loadFirebaseWebConfig(env, deps.packageRoot) : null;
  const projectId =
    firebaseConfig?.projectId ||
    env.GOOGLE_CLOUD_PROJECT?.trim() ||
    env.GCLOUD_PROJECT?.trim() ||
    undefined;

  let legacyClaimedForAdmin = false;

  async function verifyCredential(req: Request): Promise<AuthenticatedCloudUser | null> {
    const bearer = extractBearerToken(req);
    const cookies = parseCookies(req.headers.cookie);
    const cookieVal = cookies[SESSION_COOKIE_NAME]?.trim() || null;

    if (deps.verifyTokenOverride) {
      const candidate = bearer || cookieVal;
      if (!candidate) return null;
      return deps.verifyTokenOverride(candidate);
    }

    const adminAuth = getAdminAuth(getOrInitFirebaseAdminApp(projectId));

    const toUser = (decoded: {
      uid: string;
      email?: string;
      name?: string;
      picture?: string;
      email_verified?: boolean;
    }): AuthenticatedCloudUser => ({
      uid: decoded.uid,
      email: decoded.email ?? null,
      displayName: typeof decoded.name === 'string' ? decoded.name : null,
      photoURL: typeof decoded.picture === 'string' ? decoded.picture : null,
      emailVerified: decoded.email_verified !== false,
    });

    if (bearer) {
      try {
        const decoded = await adminAuth.verifyIdToken(bearer);
        return toUser(decoded);
      } catch {
        return null;
      }
    }

    if (cookieVal) {
      try {
        const decoded = await adminAuth.verifySessionCookie(cookieVal, true);
        return toUser(decoded);
      } catch {
        // Fallback: cookie may hold an ID token if createSessionCookie was unavailable
        try {
          const decoded = await adminAuth.verifyIdToken(cookieVal);
          return toUser(decoded);
        } catch {
          return null;
        }
      }
    }

    return null;
  }

  async function maybeClaimLegacyProjects(user: AuthenticatedCloudUser): Promise<void> {
    if (legacyClaimedForAdmin) return;
    const adminEmail = (env.FIELDNOTES_ADMIN_EMAIL ?? '').trim().toLowerCase();
    if (!adminEmail || !user.email || !user.emailVerified) return;
    if (user.email.trim().toLowerCase() !== adminEmail) return;

    legacyClaimedForAdmin = true;
    try {
      await deps.db
        .update(schema.projects)
        .set({
          ownerUid: user.uid,
          ownerEmail: user.email,
          visibility: 'private',
        })
        .where(isNull(schema.projects.ownerUid));
    } catch {
      legacyClaimedForAdmin = false;
    }
  }

  function setSessionCookie(res: Response, value: string, req: Request): void {
    const isSecure =
      req.secure ||
      req.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() === 'https';
    const maxAgeSec = Math.floor(SESSION_MAX_AGE_MS / 1000);
    const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
      'Path=/',
      `Max-Age=${maxAgeSec}`,
      'HttpOnly',
      'SameSite=Lax',
      ...(isSecure ? ['Secure'] : []),
    ];
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  function clearSessionCookie(res: Response, req: Request): void {
    const isSecure =
      req.secure ||
      req.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() === 'https';
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      'Path=/',
      'Max-Age=0',
      'HttpOnly',
      'SameSite=Lax',
      ...(isSecure ? ['Secure'] : []),
    ];
    res.setHeader('Set-Cookie', parts.join('; '));
  }

  // Public auth config discovery endpoint (always mounted so frontend knows local vs firebase mode)
  router.get('/auth/config', async (req: Request, res: Response) => {
    if (!enabled) {
      const payload: CloudAuthConfigResponse = {
        mode: 'local',
        firebaseConfig: null,
        user: null,
      };
      res.status(200).json(payload);
      return;
    }
    const user = await verifyCredential(req);
    if (user && isEmailAllowed(user.email, env)) {
      await maybeClaimLegacyProjects(user);
    }
    const allowedUser = user && isEmailAllowed(user.email, env) ? user : null;
    const payload: CloudAuthConfigResponse = {
      mode: 'firebase',
      firebaseConfig,
      user: allowedUser
        ? {
            uid: allowedUser.uid,
            email: allowedUser.email,
            displayName: allowedUser.displayName,
            photoURL: allowedUser.photoURL,
          }
        : null,
    };
    res.status(200).json(payload);
  });

  // Exchange Firebase ID token for HttpOnly session cookie (enables authenticated <a>/<img>/<audio>/SSE)
  router.post('/auth/session', async (req: Request, res: Response) => {
    if (!enabled) {
      res.status(200).json({ ok: true, mode: 'local', user: null });
      return;
    }
    const idToken = extractBearerToken(req);
    if (!idToken) {
      res.status(401).json({
        errorCode: 'AUTH_REQUIRED',
        message: 'Missing Authorization Bearer Firebase ID token.',
      });
      return;
    }
    const user = await verifyCredential(req);
    if (!user) {
      res.status(401).json({
        errorCode: 'INVALID_AUTH_TOKEN',
        message: 'Invalid or expired Firebase ID token.',
      });
      return;
    }
    if (!isEmailAllowed(user.email, env)) {
      res.status(403).json({
        errorCode: 'EMAIL_NOT_ALLOWED',
        message: 'Your Google account is not authorized for this FieldNotes workspace.',
      });
      return;
    }

    await maybeClaimLegacyProjects(user);

    let cookieValue = idToken;
    if (!deps.verifyTokenOverride) {
      try {
        const adminAuth = getAdminAuth(getOrInitFirebaseAdminApp(projectId));
        cookieValue = await adminAuth.createSessionCookie(idToken, {
          expiresIn: SESSION_MAX_AGE_MS,
        });
      } catch {
        // Fallback to storing ID token in HttpOnly cookie if session cookie minting fails
        cookieValue = idToken;
      }
    }

    setSessionCookie(res, cookieValue, req);
    res.status(200).json({
      ok: true,
      user: {
        uid: user.uid,
        email: user.email,
        displayName: user.displayName,
        photoURL: user.photoURL,
      },
    });
  });

  router.post('/auth/logout', (req: Request, res: Response) => {
    clearSessionCookie(res, req);
    res.status(200).json({ ok: true });
  });

  // If local/desktop mode, return immediately — zero auth overhead, 100% local-first!
  if (!enabled) {
    return router;
  }

  // Global authentication & project authorization middleware (Cloud Run firebase mode only)
  router.use(async (req: CloudAuthRequest, res: Response, next: NextFunction) => {
    const reqPath = req.path;

    // Public endpoints exempt from Firebase browser auth
    if (
      reqPath === '/health' ||
      reqPath === '/auth/config' ||
      reqPath === '/auth/session' ||
      reqPath === '/auth/logout' ||
      reqPath === '/mcp/skill' ||
      reqPath === '/mcp'
    ) {
      next();
      return;
    }

    const user = await verifyCredential(req);
    if (!user) {
      res.status(401).json({
        errorCode: 'AUTH_REQUIRED',
        code: 'AUTH_REQUIRED',
        message: 'Please sign in with Google to access this FieldNotes workspace.',
      });
      return;
    }

    if (!isEmailAllowed(user.email, env)) {
      res.status(403).json({
        errorCode: 'EMAIL_NOT_ALLOWED',
        code: 'EMAIL_NOT_ALLOWED',
        message: 'Your Google account is not authorized for this FieldNotes workspace.',
      });
      return;
    }

    await maybeClaimLegacyProjects(user);
    req.cloudUser = user;

    // Enforce per-project access control for any /projects/:projectId(...) route
    const projMatch = /^\/projects\/([^/]+)(?:\/(.*))?$/.exec(reqPath);
    if (projMatch) {
      const rawSeg = decodeURIComponent(projMatch[1] ?? '');
      const subPath = projMatch[2] ?? '';
      if (rawSeg && rawSeg !== 'import' && rawSeg !== 'seed-case04') {
        const isOwnerOnlyAction =
          (req.method === 'DELETE' && subPath === '') ||
          (req.method === 'PATCH' && subPath === 'visibility');
        const access = await canUserAccessProject(
          deps.db,
          rawSeg,
          user,
          isOwnerOnlyAction ? 'owner_only' : 'read_write',
        );
        if (access.found && !access.allowed) {
          res.status(403).json({
            errorCode: 'PROJECT_ACCESS_DENIED',
            code: 'PROJECT_ACCESS_DENIED',
            message: isOwnerOnlyAction
              ? 'Only the project owner can delete this project or change its sharing visibility.'
              : 'You do not have permission to access this private project.',
          });
          return;
        }
      }
    }

    // Enforce owner check on overwrite_existing import
    if (reqPath === '/projects/import' && req.method === 'POST' && req.body && typeof req.body === 'object') {
      const bodyObj = req.body as Record<string, unknown>;
      if (bodyObj.mode === 'overwrite_existing' && typeof bodyObj.targetProjectId === 'string' && bodyObj.targetProjectId.trim()) {
        const access = await canUserAccessProject(
          deps.db,
          bodyObj.targetProjectId.trim(),
          user,
          'owner_only',
        );
        if (access.found && !access.allowed) {
          res.status(403).json({
            errorCode: 'PROJECT_ACCESS_DENIED',
            code: 'PROJECT_ACCESS_DENIED',
            message: 'Only the project owner can overwrite an existing project.',
          });
          return;
        }
      }
    }

    next();
  });

  // Authenticated user info & personal MCP token management
  router.get('/auth/me', (req: CloudAuthRequest, res: Response) => {
    const user = req.cloudUser;
    res.status(200).json({
      user: user
        ? {
            uid: user.uid,
            email: user.email,
            displayName: user.displayName,
            photoURL: user.photoURL,
          }
        : null,
    });
  });

  router.get('/auth/mcp-tokens', async (req: CloudAuthRequest, res: Response, next: NextFunction) => {
    try {
      const user = req.cloudUser!;
      const rows = await deps.db
        .select()
        .from(schema.userMcpTokens)
        .where(
          and(
            eq(schema.userMcpTokens.userUid, user.uid),
            isNull(schema.userMcpTokens.revokedAt),
          ),
        )
        .orderBy(desc(schema.userMcpTokens.createdAt));

      const origin = resolvePublicOrigin(req, env);
      const tokens: UserMcpTokenDTO[] = rows.map((r) => ({
        id: r.id,
        label: r.label,
        tokenPrefix: r.tokenPrefix,
        createdAt: r.createdAt.toISOString(),
        lastUsedAt: r.lastUsedAt ? r.lastUsedAt.toISOString() : null,
      }));
      const payload: ListUserMcpTokensResponse = {
        tokens,
        mcpEndpointUrl: `${origin}/api/mcp`,
        skillUrl: `${origin}/api/mcp/skill`,
      };
      res.status(200).json(payload);
    } catch (err) {
      next(err);
    }
  });

  router.post('/auth/mcp-tokens', async (req: CloudAuthRequest, res: Response, next: NextFunction) => {
    try {
      const user = req.cloudUser!;
      const bodyObj =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const rawLabel = typeof bodyObj.label === 'string' ? bodyObj.label.trim() : '';
      const label = rawLabel.slice(0, 80) || 'Personal Agent Token';

      const id = `mcptok_${crypto.randomBytes(8).toString('hex')}`;
      const rawToken = `fn_u_${crypto.randomBytes(28).toString('base64url')}`;
      const tokenHash = hashMcpToken(rawToken);
      const tokenPrefix = `${rawToken.slice(0, 12)}…`;
      const now = new Date();

      await deps.db.insert(schema.userMcpTokens).values({
        id,
        userUid: user.uid,
        userEmail: user.email,
        label,
        tokenHash,
        tokenPrefix,
        createdAt: now,
        lastUsedAt: null,
        revokedAt: null,
      });

      const origin = resolvePublicOrigin(req, env);
      const payload: CreateUserMcpTokenResponse = {
        tokenRecord: {
          id,
          label,
          tokenPrefix,
          createdAt: now.toISOString(),
          lastUsedAt: null,
        },
        token: rawToken,
        mcpEndpointUrl: `${origin}/api/mcp`,
        skillUrl: `${origin}/api/mcp/skill`,
      };
      res.status(201).json(payload);
    } catch (err) {
      next(err);
    }
  });

  router.delete(
    '/auth/mcp-tokens/:tokenId',
    async (req: CloudAuthRequest, res: Response, next: NextFunction) => {
      try {
        const user = req.cloudUser!;
        const tokenId = String(req.params.tokenId ?? '').trim();
        await deps.db
          .update(schema.userMcpTokens)
          .set({ revokedAt: new Date() })
          .where(
            and(
              eq(schema.userMcpTokens.id, tokenId),
              eq(schema.userMcpTokens.userUid, user.uid),
              isNull(schema.userMcpTokens.revokedAt),
            ),
          );
        res.status(200).json({ ok: true, id: tokenId });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
