import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { createApp } from '../../app';
import { createDatabase, schema } from '../../db/client';
import { createBlankProject, exportProjectBundle } from '../../db/workspaceHydrator';
import { GuestError, isGuestUid, type GuestEndReason, type GuestEndStatus, type GuestRuntime } from '../../guest/contract';
import { computeGuestIpHourBucket, isGuestRouteAllowed, normalizeApiPath } from '../../guest/guestPolicy';
import { createGuestSessionStore, recordGuestDeletedProject } from '../../guest/guestSessions';
import type { ManageableModelRouter } from '../../providers/modelRouter';
import { createProjectsRouter, HttpRequestError } from '../../routes/projects';
import { LocalFsBlobStorage } from '../../storage/blobStorage';
import {
  createCloudAuthRouterAndMiddleware,
  resolvePersonalMcpToken,
  type AuthenticatedCloudUser,
} from '../cloudAuth';

const FAKE_USERS: Record<string, AuthenticatedCloudUser> = {
  'tok-alice': {
    uid: 'uid-alice',
    email: 'alice@example.com',
    displayName: 'Alice',
    photoURL: null,
    emailVerified: true,
  },
  'tok-bob': {
    uid: 'uid-bob',
    email: 'bob@example.com',
    displayName: 'Bob',
    photoURL: null,
    emailVerified: true,
  },
  'tok-outsider': {
    uid: 'uid-outsider',
    email: 'outsider@other.example',
    displayName: 'Outsider',
    photoURL: null,
    emailVerified: true,
  },
  'tok-spoof-guest-uid': {
    uid: 'guest_00000000-0000-4000-8000-000000000001',
    email: 'spoof@example.com',
    displayName: 'Spoof',
    photoURL: null,
    emailVerified: true,
  },
};

const STUB_MODEL_ROUTER = {
  isSlotConfigured: async () => false,
  getOnboardingStatus: async () => ({
    configured: false,
    slots: {},
    providers: [],
    envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
  }),
} as unknown as ManageableModelRouter;

interface MockGuestRuntimeState {
  endCalls: Array<{ uid: string; reason: GuestEndReason }>;
  sweepCalls: Array<{ maxSessions: number; budgetMs: number }>;
  inContextUids: string[];
  failNextEnd: boolean;
  endStatus: GuestEndStatus;
}

async function buildTestApp(
  env: Record<string, string | undefined>,
  opts: { withMockRuntime?: boolean } = {},
) {
  const dbCtx = await createDatabase({ inMemory: true });
  const blobStorage = new LocalFsBlobStorage();
  const verifyCalls: string[] = [];
  let lastProvidersRefreshQuery: unknown = '__unset__';
  const runtimeState: MockGuestRuntimeState = {
    endCalls: [],
    sweepCalls: [],
    inContextUids: [],
    failNextEnd: false,
    endStatus: 'cleared',
  };

  const guestRuntime: GuestRuntime | undefined = opts.withMockRuntime
    ? {
        runInContext<T>(uid: string, fn: () => T): T {
          runtimeState.inContextUids.push(uid);
          return fn();
        },
        async end(uid: string, reason: GuestEndReason): Promise<GuestEndStatus> {
          runtimeState.endCalls.push({ uid, reason });
          if (runtimeState.failNextEnd) {
            runtimeState.failNextEnd = false;
            throw new Error('simulated purge failure');
          }
          await dbCtx.db.delete(schema.guestSessions).where(eq(schema.guestSessions.id, uid));
          return runtimeState.endStatus;
        },
        async sweep(sweepOpts) {
          runtimeState.sweepCalls.push(sweepOpts);
        },
      }
    : undefined;

  const app = express();
  app.use(express.json({ limit: '10mb' }));

  const api = express.Router();
  api.use(
    createCloudAuthRouterAndMiddleware({
      db: dbCtx.db,
      env,
      verifyTokenOverride: async (token) => {
        verifyCalls.push(token);
        return FAKE_USERS[token] ?? null;
      },
      ...(guestRuntime ? { guestRuntime } : {}),
    }),
  );
  api.use(
    createProjectsRouter({
      dbCtx,
      blobStorage,
      modelRouter: STUB_MODEL_ROUTER,
      env,
    }),
  );

  // Stub read-only & mutating endpoints to verify guest allowlist & query stripping
  api.get('/models/status', (_req, res) => res.json({ ok: true }));
  api.post('/models/reset', (_req, res) => res.json({ ok: true }));
  api.post('/models/test', (_req, res) => res.json({ ok: true }));
  api.put('/models/bindings', (_req, res) => res.json({ ok: true }));
  api.post('/models/providers', (_req, res) => res.json({ ok: true }));
  api.get('/providers/status', (req, res) => {
    lastProvidersRefreshQuery = req.query.refresh;
    res.json({ ok: true, refresh: req.query.refresh ?? null });
  });
  api.post('/providers', (_req, res) => res.json({ ok: true }));
  api.post('/providers/test', (_req, res) => res.json({ ok: true }));
  api.get('/parsers/status', (_req, res) => res.json({ ok: true }));
  api.post('/parsers/config', (_req, res) => res.json({ ok: true }));
  api.get('/drive/files', (_req, res) => res.json({ ok: true }));
  api.get('/google-drive/status', (_req, res) => res.json({ ok: true }));
  api.get('/mcp/hosts/claude', (_req, res) => res.json({ ok: true }));
  api.get('/future-unlisted', (_req, res) => res.json({ ok: true }));

  app.use('/api', api);
  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof GuestError || err instanceof HttpRequestError) {
      res.status(err.statusCode).json({ errorCode: err.code, code: err.code, message: err.message });
      return;
    }
    const msg = err instanceof Error ? err.message : 'Internal error';
    res.status(500).json({ errorCode: 'INTERNAL_ERROR', message: msg });
  });

  return {
    app,
    dbCtx,
    verifyCalls,
    runtimeState,
    getLastProvidersRefreshQuery: () => lastProvidersRefreshQuery,
    resetLastProvidersRefreshQuery: () => {
      lastProvidersRefreshQuery = '__unset__';
    },
  };
}

function getSetCookie(res: request.Response): string {
  const raw = res.headers['set-cookie'];
  if (!raw) return '';
  return Array.isArray(raw) ? raw.join('; ') : String(raw);
}

describe('Guest Sessions, Auth, Path Normalization & Isolation (Slice A)', () => {
  it('T1: blocks uppercase, trailing-slash, and percent-encoded path bypasses while preserving mixed-case project IDs', async () => {
    const { app, dbCtx } = await buildTestApp({ FIELDNOTES_AUTH_MODE: 'firebase' });
    try {
      const mixedId = 'Proj-MixedCase-Alpha';
      await createBlankProject(dbCtx.db, {
        id: mixedId,
        title: 'Alice Mixed Case Private',
        ownerUid: 'uid-alice',
        ownerEmail: 'alice@example.com',
        visibility: 'private',
      });
      const bundle = await exportProjectBundle(dbCtx.db, mixedId);

      // Owner can still access mixed-case project ID normally and uppercase path
      await request(app)
        .get(`/api/PROJECTS/${mixedId}/workspace`)
        .set('Authorization', 'Bearer tok-alice')
        .expect(200);

      // Bob cannot bypass read/write/delete/visibility/import checks with case, trailing slashes, or percent encoding
      await request(app)
        .get(`/api/PROJECTS/${mixedId}/workspace`)
        .set('Authorization', 'Bearer tok-bob')
        .expect(403);

      await request(app)
        .delete(`/api/PROJECTS/${mixedId}/`)
        .set('Authorization', 'Bearer tok-bob')
        .expect(403);

      await request(app)
        .post('/api/Projects/Import/')
        .set('Authorization', 'Bearer tok-bob')
        .send({ mode: 'overwrite_existing', targetProjectId: mixedId, bundle })
        .expect(403);

      // Even on a team project, Bob cannot change visibility via trailing slash, uppercase, or encoded char
      await request(app)
        .patch(`/api/projects/${mixedId}/visibility`)
        .set('Authorization', 'Bearer tok-alice')
        .send({ visibility: 'team' })
        .expect(200);

      await request(app)
        .patch(`/api/projects/${mixedId}/visibility/`)
        .set('Authorization', 'Bearer tok-bob')
        .send({ visibility: 'private' })
        .expect(403);

      await request(app)
        .patch(`/api/PROJECTS/${mixedId}/VISIBILITY/`)
        .set('Authorization', 'Bearer tok-bob')
        .send({ visibility: 'private' })
        .expect(403);

      await request(app)
        .patch(`/api/projects/${mixedId}/%76isibility`)
        .set('Authorization', 'Bearer tok-bob')
        .send({ visibility: 'private' })
        .expect(403);
    } finally {
      await dbCtx.close();
    }
  });

  it('T2: keeps guest endpoints disabled in local mode and preserves local /api/health', async () => {
    const { app, dbCtx } = await buildTestApp({});
    try {
      const created = await createBlankProject(dbCtx.db, { title: 'Local Project' });

      const cfg = await request(app).get('/api/auth/config').expect(200);
      assert.equal(cfg.body.mode, 'local');
      assert.equal(cfg.body.firebaseConfig, null);
      assert.equal(cfg.body.user, null);
      assert.equal(cfg.body.guestEntryEnabled, false);
      assert.equal(cfg.body.guest, null);

      const start = await request(app).post('/api/auth/guest').expect(404);
      assert.equal(start.body.errorCode, 'GUEST_DISABLED');

      const end = await request(app).post('/api/auth/guest/end').expect(404);
      assert.equal(end.body.errorCode, 'GUEST_DISABLED');

      const health = await request(app).get('/api/health').expect(200);
      assert.equal(health.body.activeProjectId, created.project.id);
    } finally {
      await dbCtx.close();
    }
  });

  it('T3 + P2 + Item21#4: creates hashed session-cookie guest sessions, hides activeProjectId in cloud /health, and sets no-store on all guest /api responses', async () => {
    const { app, dbCtx, runtimeState } = await buildTestApp(
      { FIELDNOTES_AUTH_MODE: 'firebase', FIELDNOTES_GUEST_IDLE_MINUTES: '90' },
      { withMockRuntime: true },
    );
    try {
      // Seed a project to verify cloud /api/health does NOT leak activeProjectId
      await createBlankProject(dbCtx.db, {
        title: 'Secret Title',
        ownerUid: 'uid-alice',
        ownerEmail: 'alice@example.com',
      });
      const health = await request(app).get('/api/health').expect(200);
      assert.equal(health.body.activeProjectId, null);

      // Sending Authorization header to POST /auth/guest returns 400
      await request(app)
        .post('/api/auth/guest')
        .set('Authorization', 'Bearer tok-alice')
        .expect(400);

      const start = await request(app).post('/api/auth/guest').expect(201);
      assert.equal(start.headers['cache-control'], 'no-store');
      assert.equal(start.headers.pragma, 'no-cache');
      const token = start.body.token as string;
      const uid = start.body.user.uid as string;
      assert.ok(token.startsWith('fng_'));
      assert.ok(isGuestUid(uid));
      assert.equal(start.body.user.isGuest, true);
      assert.equal(start.body.user.email, null);
      assert.equal(start.body.guest.idleTimeoutSec, 90 * 60);
      assert.ok(runtimeState.sweepCalls.length >= 1);

      // Session cookie must NOT contain Max-Age
      const setCookie = getSetCookie(start);
      assert.match(setCookie, /fn_session=fng_/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Lax/i);
      assert.match(setCookie, /Path=\//i);
      assert.doesNotMatch(setCookie, /Max-Age/i);

      // DB holds SHA-256 hash only
      const rows = await dbCtx.db.select().from(schema.guestSessions);
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.id, uid);
      assert.notEqual(rows[0]!.tokenHash, token);
      assert.equal(rows[0]!.tokenHash.length, 64);

      // /auth/config: cookie-only returns user: null; Bearer returns guest user + no-store
      const cfgCookieOnly = await request(app)
        .get('/api/auth/config')
        .set('Cookie', `fn_session=${encodeURIComponent(token)}`)
        .expect(200);
      assert.equal(cfgCookieOnly.body.guestEntryEnabled, true);
      assert.equal(cfgCookieOnly.body.user, null);
      assert.equal(cfgCookieOnly.body.guest, null);

      const cfgBearer = await request(app)
        .get('/api/auth/config')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      assert.equal(cfgBearer.headers['cache-control'], 'no-store');
      assert.equal(cfgBearer.body.user.uid, uid);
      assert.equal(cfgBearer.body.user.isGuest, true);
      assert.equal(cfgBearer.body.guest.idleTimeoutSec, 90 * 60);

      // Every authenticated guest response has Cache-Control: no-store
      const meRes = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      assert.equal(meRes.headers['cache-control'], 'no-store');
      assert.equal(meRes.headers.pragma, 'no-cache');
      assert.equal(meRes.body.user.isGuest, true);
      assert.ok(runtimeState.inContextUids.includes(uid));

      const deniedRes = await request(app)
        .post('/api/models/reset')
        .set('Authorization', `Bearer ${token}`)
        .expect(403);
      assert.equal(deniedRes.headers['cache-control'], 'no-store');
      assert.equal(deniedRes.body.errorCode, 'GUEST_NOT_ALLOWED');
    } finally {
      await dbCtx.close();
    }
  });

  it('T3 disabled flag: returns 404 GUEST_DISABLED and guestEntryEnabled: false in cloud mode', async () => {
    const { app, dbCtx } = await buildTestApp({
      FIELDNOTES_AUTH_MODE: 'firebase',
      FIELDNOTES_GUEST_ACCESS: 'disabled',
    });
    try {
      const cfg = await request(app).get('/api/auth/config').expect(200);
      assert.equal(cfg.body.mode, 'firebase');
      assert.equal(cfg.body.guestEntryEnabled, false);

      const start = await request(app).post('/api/auth/guest').expect(404);
      assert.equal(start.body.errorCode, 'GUEST_DISABLED');
    } finally {
      await dbCtx.close();
    }
  });

  it('T4: allows guests when FIELDNOTES_ALLOWED_EMAILS is set while still blocking unauthorized Google accounts', async () => {
    const { app, dbCtx } = await buildTestApp({
      FIELDNOTES_AUTH_MODE: 'firebase',
      FIELDNOTES_ALLOWED_EMAILS: 'alice@example.com',
    });
    try {
      const guestStart = await request(app).post('/api/auth/guest').expect(201);
      await request(app)
        .get('/api/projects')
        .set('Authorization', `Bearer ${guestStart.body.token}`)
        .expect(200);

      await request(app)
        .get('/api/projects')
        .set('Authorization', 'Bearer tok-alice')
        .expect(200);

      const outsider = await request(app)
        .get('/api/projects')
        .set('Authorization', 'Bearer tok-outsider')
        .expect(403);
      assert.equal(outsider.body.errorCode, 'EMAIL_NOT_ALLOWED');
    } finally {
      await dbCtx.close();
    }
  });

  it('T6: enforces strict guest vs Firebase mutual exclusion and Bearer precedence', async () => {
    const { app, dbCtx, verifyCalls } = await buildTestApp({ FIELDNOTES_AUTH_MODE: 'firebase' });
    try {
      const start = await request(app).post('/api/auth/guest').expect(201);
      const guestToken = start.body.token as string;
      const guestUid = start.body.user.uid as string;

      // Guest Bearer must NEVER touch verifyTokenOverride / Firebase
      verifyCalls.length = 0;
      const meGuest = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(200);
      assert.equal(meGuest.body.user.uid, guestUid);
      assert.equal(verifyCalls.length, 0);

      // Guest Bearer beats valid Firebase cookie
      const guestWins = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${guestToken}`)
        .set('Cookie', 'fn_session=tok-alice')
        .expect(200);
      assert.equal(guestWins.body.user.uid, guestUid);
      assert.equal(verifyCalls.length, 0);

      // Invalid Firebase Bearer does NOT fall back to valid guest cookie
      await request(app)
        .get('/api/auth/me')
        .set('Authorization', 'Bearer tok-invalid')
        .set('Cookie', `fn_session=${encodeURIComponent(guestToken)}`)
        .expect(401);

      // Ended/invalid guest Bearer does NOT fall back to valid Firebase cookie
      const ended = await request(app)
        .get('/api/auth/me')
        .set('Authorization', 'Bearer fng_nonexistent_token')
        .set('Cookie', 'fn_session=tok-alice')
        .expect(401);
      assert.equal(ended.headers['cache-control'], 'no-store');
      assert.equal(ended.body.errorCode, 'GUEST_SESSION_ENDED');

      // Cookie-only guest token works on normal protected API routes
      const cookieOnlyProjects = await request(app)
        .get('/api/projects')
        .set('Cookie', `fn_session=${encodeURIComponent(guestToken)}`)
        .expect(200);
      assert.deepEqual(cookieOnlyProjects.body.projects, []);

      // Firebase token claiming a `guest_` uid is rejected
      await request(app)
        .get('/api/auth/me')
        .set('Authorization', 'Bearer tok-spoof-guest-uid')
        .expect(401);

      // Guest token cannot be exchanged at POST /auth/session and never reaches verifyTokenOverride
      verifyCalls.length = 0;
      const exchange = await request(app)
        .post('/api/auth/session')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(401);
      assert.equal(exchange.body.errorCode, 'INVALID_AUTH_TOKEN');
      assert.equal(verifyCalls.length, 0);

      // Guest token cannot resolve as a personal MCP token
      assert.equal(await resolvePersonalMcpToken(dbCtx.db, guestToken), null);
    } finally {
      await dbCtx.close();
    }
  });

  it('T7 + T8: hides team/other projects from guests, redacts ownerEmail, enforces default-deny allowlist, and strips providers refresh query', async () => {
    const { app, dbCtx, getLastProvidersRefreshQuery, resetLastProvidersRefreshQuery } = await buildTestApp({
      FIELDNOTES_AUTH_MODE: 'firebase',
    });
    try {
      const alicePriv = await createBlankProject(dbCtx.db, {
        title: 'Alice Private',
        ownerUid: 'uid-alice',
        ownerEmail: 'alice@example.com',
        visibility: 'private',
      });
      const aliceTeam = await createBlankProject(dbCtx.db, {
        title: 'Alice Team Shared',
        ownerUid: 'uid-alice',
        ownerEmail: 'alice@example.com',
        visibility: 'team',
      });

      const start = await request(app).post('/api/auth/guest').expect(201);
      const guestToken = start.body.token as string;
      const auth = `Bearer ${guestToken}`;

      // List returns empty (neither private nor team project)
      const list = await request(app).get('/api/projects').set('Authorization', auth).expect(200);
      assert.equal(list.body.projects.length, 0);

      // Direct access to private and team projects is 403
      await request(app).get(`/api/projects/${alicePriv.project.id}/workspace`).set('Authorization', auth).expect(403);
      await request(app).get(`/api/projects/${aliceTeam.project.id}/workspace`).set('Authorization', auth).expect(403);

      // Allowed read-only endpoints + refresh stripping on /providers/status
      await request(app).get('/api/bootstrap').set('Authorization', auth).expect(200);
      await request(app).get('/api/models/status').set('Authorization', auth).expect(200);
      await request(app).get('/api/parsers/status').set('Authorization', auth).expect(200);
      resetLastProvidersRefreshQuery();
      const provRes = await request(app)
        .get('/api/providers/status?refresh=1')
        .set('Authorization', auth)
        .expect(200);
      assert.equal(provRes.body.refresh, null);
      assert.equal(getLastProvidersRefreshQuery(), undefined);

      // Denied endpoints -> 403 GUEST_NOT_ALLOWED
      const deniedChecks: Array<[string, string]> = [
        ['post', '/api/models/reset'],
        ['post', '/api/models/test'],
        ['put', '/api/models/bindings'],
        ['post', '/api/models/providers'],
        ['post', '/api/providers'],
        ['post', '/api/providers/test'],
        ['post', '/api/parsers/config'],
        ['get', '/api/drive/files'],
        ['get', '/api/google-drive/status'],
        ['get', '/api/mcp/hosts/claude'],
        ['get', '/api/auth/mcp-tokens'],
        ['post', '/api/auth/mcp-tokens'],
        ['delete', '/api/auth/mcp-tokens/tok-1'],
        ['patch', `/api/projects/${aliceTeam.project.id}/visibility`],
        ['patch', `/api/projects/${aliceTeam.project.id}/workspace-dir`],
        ['post', `/api/projects/${aliceTeam.project.id}/workspace-dir/sync`],
        ['post', `/api/projects/${aliceTeam.project.id}/workspace-dir/scan-import`],
        ['get', '/api/projects/import'],
        ['delete', '/api/projects/seed-case04'],
        ['get', '/api/future-unlisted'],
      ];
      for (const [method, url] of deniedChecks) {
        const res = await (request(app) as unknown as Record<string, (u: string) => request.Test>)[method]!(url)
          .set('Authorization', auth)
          .expect(403);
        assert.equal(res.body.errorCode, 'GUEST_NOT_ALLOWED', `${method.toUpperCase()} ${url}`);
      }

      // Direct unit checks for normalizeApiPath and isGuestRouteAllowed
      assert.equal(normalizeApiPath('/'), '/');
      assert.equal(normalizeApiPath('/PROJECTS/Foo//Bar/'), '/projects/foo/bar');
      assert.equal(isGuestRouteAllowed('GET', '/projects/abc/workspace'), true);
      assert.equal(isGuestRouteAllowed('PATCH', '/PROJECTS/abc/Visibility/'), false);
      assert.equal(isGuestRouteAllowed('POST', '/projects/abc/workspace-dir/sync'), false);
      assert.equal(isGuestRouteAllowed('POST', '/projects/import/'), true);
      assert.equal(isGuestRouteAllowed('GET', '/projects/import/'), false);
    } finally {
      await dbCtx.close();
    }
  });

  it('T9: uses random project IDs for guests, enforces project limit, records deleted IDs, and never flips other users isActive', async () => {
    const { app, dbCtx } = await buildTestApp({
      FIELDNOTES_AUTH_MODE: 'firebase',
      FIELDNOTES_GUEST_PROJECTS: '2',
    });
    try {
      const aliceProj = await createBlankProject(dbCtx.db, {
        title: 'Alice Active Project',
        ownerUid: 'uid-alice',
        ownerEmail: 'alice@example.com',
        visibility: 'private',
      });
      const aliceBundle = await exportProjectBundle(dbCtx.db, aliceProj.project.id);

      const start = await request(app).post('/api/auth/guest').expect(201);
      const guestToken = start.body.token as string;
      const guestUid = start.body.user.uid as string;
      const auth = `Bearer ${guestToken}`;

      // Guest create uses random proj_<hex> ID (not title slug)
      const g1 = await request(app)
        .post('/api/projects')
        .set('Authorization', auth)
        .send({ title: 'My Very Secret Research Title', visibility: 'team' })
        .expect(201);
      assert.match(g1.body.project.id, /^proj_[0-9a-f]{16}$/);
      assert.equal(g1.body.project.visibility, 'private');
      assert.equal(g1.body.project.ownerEmail, null);

      // Guest import uses random proj_<hex> ID and does NOT clear Alice's isActive
      const g2 = await request(app)
        .post('/api/projects/import')
        .set('Authorization', auth)
        .send({ mode: 'create_new', title: 'Imported Secret', bundle: aliceBundle })
        .expect(201);
      assert.match(g2.body.project.id, /^proj_[0-9a-f]{16}$/);
      assert.equal(g2.body.project.visibility, 'private');
      assert.equal(g2.body.project.ownerEmail, null);

      const [aliceAfterImport] = await dbCtx.db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, aliceProj.project.id));
      assert.equal(aliceAfterImport!.isActive, true);

      // Exceeding maxProjectsPerSession returns 429 GUEST_LIMIT_REACHED
      const overLimit = await request(app)
        .post('/api/projects')
        .set('Authorization', auth)
        .send({ title: 'Third Project' })
        .expect(429);
      assert.equal(overLimit.body.errorCode, 'GUEST_LIMIT_REACHED');

      // Deleting guest project records deleted_project_ids and leaves Alice untouched
      await request(app).delete(`/api/projects/${g2.body.project.id}`).set('Authorization', auth).expect(200);
      await recordGuestDeletedProject(dbCtx.db, guestUid, g2.body.project.id); // duplicate should not repeat
      const [sess] = await dbCtx.db.select().from(schema.guestSessions).where(eq(schema.guestSessions.id, guestUid));
      assert.deepEqual(sess!.deletedProjectIds, [g2.body.project.id]);

      // Alice's project remains active
      const [aliceAfterDel] = await dbCtx.db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, aliceProj.project.id));
      assert.equal(aliceAfterDel!.isActive, true);

      // Deleting g1 leaves guest with zero active projects (and NEVER activates Alice's project!)
      const delLast = await request(app).delete(`/api/projects/${g1.body.project.id}`).set('Authorization', auth).expect(200);
      assert.equal(delLast.body.activeProjectId, null);
    } finally {
      await dbCtx.close();
    }
  });

  it('T18: uses rightmost X-Forwarded-For IP for per-IP rate limiting and enforces maxActiveSessions', async () => {
    const { app, dbCtx } = await buildTestApp({
      FIELDNOTES_AUTH_MODE: 'firebase',
      FIELDNOTES_GUEST_PER_IP_HOUR: '2',
      FIELDNOTES_GUEST_MAX_ACTIVE: '3',
    });
    try {
      await request(app)
        .post('/api/auth/guest')
        .set('X-Forwarded-For', '1.1.1.1, 203.0.113.9')
        .expect(201);
      await request(app)
        .post('/api/auth/guest')
        .set('X-Forwarded-For', '2.2.2.2, 203.0.113.9')
        .expect(201);
      const rateLimited = await request(app)
        .post('/api/auth/guest')
        .set('X-Forwarded-For', '3.3.3.3, 203.0.113.9')
        .expect(429);
      assert.equal(rateLimited.body.errorCode, 'GUEST_RATE_LIMITED');

      // Different rightmost IP can create 3rd session, hitting maxActiveSessions=3
      await request(app)
        .post('/api/auth/guest')
        .set('X-Forwarded-For', '198.51.100.4')
        .expect(201);
      const atCap = await request(app)
        .post('/api/auth/guest')
        .set('X-Forwarded-For', '198.51.100.5')
        .expect(503);
      assert.equal(atCap.body.errorCode, 'GUEST_AT_CAPACITY');
    } finally {
      await dbCtx.close();
    }
  });

  it('POST /auth/guest/end & POST /auth/session endGuestToken + T21 safety checks', async () => {
    const { app, dbCtx, runtimeState } = await buildTestApp(
      { FIELDNOTES_AUTH_MODE: 'firebase' },
      { withMockRuntime: true },
    );
    try {
      // T21: invalid guest uid rejected
      await assert.rejects(() => recordGuestDeletedProject(dbCtx.db, 'uid-alice', 'proj-1'));
      await assert.rejects(() => recordGuestDeletedProject(dbCtx.db, 'guest_not-a-uuid', 'proj-1'));

      const start = await request(app).post('/api/auth/guest').expect(201);
      const guestToken = start.body.token as string;
      const guestUid = start.body.user.uid as string;

      // Cookie-only /auth/guest/end must be rejected with 401
      await request(app)
        .post('/api/auth/guest/end')
        .set('Cookie', `fn_session=${encodeURIComponent(guestToken)}`)
        .expect(401);

      // Runtime failure returns 503 GUEST_END_FAILED and MUST NOT clear cookie
      runtimeState.failNextEnd = true;
      const failedEnd = await request(app)
        .post('/api/auth/guest/end')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(503);
      assert.equal(failedEnd.body.errorCode, 'GUEST_END_FAILED');
      assert.equal(failedEnd.headers['cache-control'], 'no-store');
      assert.equal(getSetCookie(failedEnd), '');

      // Retry succeeds and clears cookie
      const okEnd = await request(app)
        .post('/api/auth/guest/end')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(200);
      assert.deepEqual(okEnd.body, { ok: true, status: 'cleared' });
      assert.match(getSetCookie(okEnd), /Max-Age=0/);
      assert.equal(runtimeState.endCalls.at(-1)?.uid, guestUid);
      assert.equal(runtimeState.endCalls.at(-1)?.reason, 'exit');

      // Repeat call is idempotent 200
      const repeatEnd = await request(app)
        .post('/api/auth/guest/end')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(200);
      assert.deepEqual(repeatEnd.body, { ok: true, status: 'cleared' });

      // Old token on protected route returns 401 GUEST_SESSION_ENDED
      const afterEnd = await request(app)
        .get('/api/projects')
        .set('Authorization', `Bearer ${guestToken}`)
        .expect(401);
      assert.equal(afterEnd.body.errorCode, 'GUEST_SESSION_ENDED');
      assert.equal(afterEnd.headers['cache-control'], 'no-store');

      // Switching to Google via POST /auth/session with endGuestToken & cookie ends guest once
      const start2 = await request(app).post('/api/auth/guest').expect(201);
      const guestToken2 = start2.body.token as string;
      const guestUid2 = start2.body.user.uid as string;
      const prevEndCount = runtimeState.endCalls.length;
      const sessionRes = await request(app)
        .post('/api/auth/session')
        .set('Authorization', 'Bearer tok-alice')
        .set('Cookie', `fn_session=${encodeURIComponent(guestToken2)}`)
        .send({ endGuestToken: guestToken2 })
        .expect(200);
      assert.equal(sessionRes.body.ok, true);
      assert.equal(sessionRes.body.user.uid, 'uid-alice');
      assert.equal(runtimeState.endCalls.length, prevEndCount + 1);
      assert.deepEqual(runtimeState.endCalls.at(-1), { uid: guestUid2, reason: 'switched_to_google' });
      assert.match(getSetCookie(sessionRes), /fn_session=tok-alice/);
    } finally {
      await dbCtx.close();
    }
  });

  it('P2-5: rejects POST /api/auth/guest when Authorization header is present even if empty', async () => {
    const { app, dbCtx } = await buildTestApp({ FIELDNOTES_AUTH_MODE: 'firebase' });
    try {
      const emptyHdr = await request(app)
        .post('/api/auth/guest')
        .set('Authorization', '')
        .expect(400);
      assert.equal(emptyHdr.body.errorCode, 'BAD_REQUEST');

      const whitespaceHdr = await request(app)
        .post('/api/auth/guest')
        .set('Authorization', '   ')
        .expect(400);
      assert.equal(whitespaceHdr.body.errorCode, 'BAD_REQUEST');

      const bearerHdr = await request(app)
        .post('/api/auth/guest')
        .set('Authorization', 'Bearer tok-alice')
        .expect(400);
      assert.equal(bearerHdr.body.errorCode, 'BAD_REQUEST');
    } finally {
      await dbCtx.close();
    }
  });

  it('P1-7: two independent stores share the exact same Postgres UTC-day salt and 10/hr IP counter', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    try {
      const env = { FIELDNOTES_AUTH_MODE: 'firebase', FIELDNOTES_GUEST_PER_IP_HOUR: '10' };
      const storeA = createGuestSessionStore({ db: dbCtx.db, env });
      const storeB = createGuestSessionStore({ db: dbCtx.db, env });

      const fixedInstant = new Date('2026-12-25T10:15:00.000Z');
      const bucketA = await computeGuestIpHourBucket(dbCtx.db, '198.51.100.42', fixedInstant);
      const bucketB = await computeGuestIpHourBucket(dbCtx.db, '198.51.100.42', fixedInstant);
      assert.equal(bucketA, bucketB);

      // 5 creates through storeA + 5 through storeB = 10 allowed; 11th rejected across instances
      for (let i = 0; i < 5; i++) {
        await storeA.create('203.0.113.77');
      }
      for (let i = 0; i < 5; i++) {
        await storeB.create('203.0.113.77');
      }
      await assert.rejects(
        () => storeA.create('203.0.113.77'),
        (err: unknown) => err instanceof GuestError && err.statusCode === 429 && err.code === 'GUEST_RATE_LIMITED',
      );
      await assert.rejects(
        () => storeB.create('203.0.113.77'),
        (err: unknown) => err instanceof GuestError && err.statusCode === 429 && err.code === 'GUEST_RATE_LIMITED',
      );
    } finally {
      await dbCtx.close();
    }
  });

  it('P1-4 & P1-8: enforces Cache-Control no-store on cookie/Bearer config, Sidekick SSE, 304 reads, and charges plain-text + binary uploads once', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-guest-p14-p18-'));
    const instance = await createApp({
      inMemory: true,
      dataDir: tmpDir,
      enableFrontend: false,
      seedOnBoot: false,
      enableEnvFallback: false,
      enableCliAutoDetect: false,
      env: {
        PATH: '',
        FIELDNOTES_AUTH_MODE: 'firebase',
        FIELDNOTES_FIREBASE_WEB_CONFIG: JSON.stringify({
          apiKey: 'fake',
          authDomain: 'fake.firebaseapp.com',
          projectId: 'fake',
          appId: '1:0:web:0',
        }),
        FIELDNOTES_PARSER_ACCELERATOR: 'builtin',
        FIELDNOTES_PP_STRUCTURE_URL: 'disabled',
        FIELDNOTES_HOST_CLI_VISION: 'off',
      },
      cloudAuthVerifyTokenOverride: async (tok) => FAKE_USERS[tok] ?? null,
    });
    try {
      const { app, dbCtx } = instance;
      const start = await request(app).post('/api/auth/guest').expect(201);
      const token = start.body.token as string;
      const uid = start.body.user.uid as string;

      // P1-4: BOTH cookie-only AND Bearer /api/auth/config must include no-store
      const cfgCookie = await request(app)
        .get('/api/auth/config')
        .set('Cookie', `fn_session=${encodeURIComponent(token)}`)
        .expect(200);
      assert.equal(cfgCookie.body.user, null);
      assert.match(String(cfgCookie.headers['cache-control'] ?? ''), /\bno-store\b/i);

      const cfgBearer = await request(app)
        .get('/api/auth/config')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      assert.equal(cfgBearer.body.user?.uid, uid);
      assert.match(String(cfgBearer.headers['cache-control'] ?? ''), /\bno-store\b/i);

      // P1-4: Conditional 304 read on /api/projects still carries no-store
      const listFirst = await request(app)
        .get('/api/projects')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      assert.match(String(listFirst.headers['cache-control'] ?? ''), /\bno-store\b/i);
      const etag = listFirst.headers.etag;
      if (etag) {
        const list304 = await request(app)
          .get('/api/projects')
          .set('Authorization', `Bearer ${token}`)
          .set('If-None-Match', etag)
          .expect(304);
        assert.match(String(list304.headers['cache-control'] ?? ''), /\bno-store\b/i);
      }

      // Create guest project
      const projRes = await request(app)
        .post('/api/projects')
        .set('Authorization', `Bearer ${token}`)
        .send({ title: 'Upload Accounting & SSE Test' })
        .expect(201);
      const projectId = projRes.body.project.id as string;

      // P1-4: Sidekick SSE stream includes no-store alongside no-cache, no-transform
      const sseRes = await request(app)
        .post(`/api/projects/${projectId}/sidekick/stream`)
        .set('Authorization', `Bearer ${token}`)
        .send({ prompt: 'Summarize', stage: 'sources' })
        .expect(200);
      assert.match(String(sseRes.headers['content-type'] ?? ''), /text\/event-stream/i);
      assert.match(String(sseRes.headers['cache-control'] ?? ''), /\bno-store\b/i);
      assert.match(String(sseRes.headers['cache-control'] ?? ''), /\bno-cache\b/i);

      // P1-8: Plain-text upload (33 bytes) MUST increment upload_bytes by 33
      const txtPayload = Buffer.from('Field note plain text 33 bytes!!!', 'utf8');
      assert.equal(txtPayload.byteLength, 33);
      await request(app)
        .post(`/api/projects/${projectId}/sources/upload`)
        .set('Authorization', `Bearer ${token}`)
        .attach('file', txtPayload, { filename: 'memo.txt', contentType: 'text/plain' })
        .expect(200);
      const [afterTxt] = await dbCtx.db
        .select({ uploadBytes: schema.guestSessions.uploadBytes })
        .from(schema.guestSessions)
        .where(eq(schema.guestSessions.id, uid));
      assert.equal(Number(afterTxt?.uploadBytes ?? 0), 33);

      // P1-8: Binary PDF upload MUST be charged ONCE (not double-charged by putBlob)
      const miniPdf = Buffer.from(
        '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>\nendobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n190\n%%EOF\n',
        'latin1',
      );
      await request(app)
        .post(`/api/projects/${projectId}/sources/upload`)
        .set('Authorization', `Bearer ${token}`)
        .attach('file', miniPdf, { filename: 'sample.pdf', contentType: 'application/pdf' })
        .expect(200);
      const [afterPdf] = await dbCtx.db
        .select({ uploadBytes: schema.guestSessions.uploadBytes })
        .from(schema.guestSessions)
        .where(eq(schema.guestSessions.id, uid));
      assert.equal(
        Number(afterPdf?.uploadBytes ?? 0),
        33 + miniPdf.byteLength,
        'Binary PDF upload must be charged exactly once (no double charge)',
      );

      // P1-8: At 100 MB ceiling, even a 32-byte plain-text upload MUST return 429 GUEST_LIMIT_REACHED
      await dbCtx.db
        .update(schema.guestSessions)
        .set({ uploadBytes: 100 * 1024 * 1024 })
        .where(eq(schema.guestSessions.id, uid));
      const blockedTxt = await request(app)
        .post(`/api/projects/${projectId}/sources/upload`)
        .set('Authorization', `Bearer ${token}`)
        .attach('file', Buffer.from('32 bytes of plain text blocked!!', 'utf8'), {
          filename: 'blocked.txt',
          contentType: 'text/plain',
        })
        .expect(429);
      assert.equal(blockedTxt.body.errorCode, 'GUEST_LIMIT_REACHED');
    } finally {
      await instance.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
