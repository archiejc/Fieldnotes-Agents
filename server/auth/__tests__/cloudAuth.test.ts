import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import express from 'express';
import request from 'supertest';
import { createDatabase, schema } from '../../db/client';
import { createBlankProject } from '../../db/workspaceHydrator';
import { createWorkspaceEventBus } from '../../events/workspaceBus';
import { createProjectsRouter } from '../../routes/projects';
import { createMcpRouter } from '../../routes/mcp';
import { LocalFsBlobStorage } from '../../storage/blobStorage';
import {
  createCloudAuthRouterAndMiddleware,
  type AuthenticatedCloudUser,
} from '../cloudAuth';
import type { ManageableModelRouter } from '../../providers/modelRouter';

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
  'tok-admin': {
    uid: 'uid-admin',
    email: 'admin@example.com',
    displayName: 'Admin',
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

async function buildTestApp(env: Record<string, string | undefined>) {
  const dbCtx = await createDatabase({ inMemory: true });
  const blobStorage = new LocalFsBlobStorage();
  const eventBus = createWorkspaceEventBus();
  const app = express();
  app.use(express.json());

  const api = express.Router();
  api.use(
    createCloudAuthRouterAndMiddleware({
      db: dbCtx.db,
      env,
      verifyTokenOverride: async (token) => FAKE_USERS[token] ?? null,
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
  api.use(
    createMcpRouter({
      db: dbCtx.db,
      eventBus,
      env,
    }),
  );
  app.use('/api', api);

  return { app, dbCtx };
}

describe('Cloud Auth Multi-Tenant Isolation & Personal MCP Tokens', () => {
  it('1. stays 100% inert in default local/desktop mode (FIELDNOTES_AUTH_MODE unset)', async () => {
    const { app, dbCtx } = await buildTestApp({});
    try {
      const cfgRes = await request(app).get('/api/auth/config').expect(200);
      assert.equal(cfgRes.body.mode, 'local');
      assert.equal(cfgRes.body.firebaseConfig, null);

      const projRes = await request(app).get('/api/projects').expect(200);
      assert.ok(Array.isArray(projRes.body.projects));
    } finally {
      await dbCtx.close();
    }
  });

  it('2. enforces private-by-default isolation, team sharing, admin legacy claim, and per-user MCP tokens in firebase mode', async () => {
    const { app, dbCtx } = await buildTestApp({
      FIELDNOTES_AUTH_MODE: 'firebase',
      FIELDNOTES_ADMIN_EMAIL: 'admin@example.com',
      FIELDNOTES_PUBLIC_URL: 'https://fieldnotes-ai.cloud.run',
    });
    try {
      // Seed a legacy unowned project before admin logs in
      const legacy = await createBlankProject(dbCtx.db, { title: 'Legacy Cloud Project' });

      // Unauthenticated browser call is rejected with 401
      await request(app).get('/api/projects').expect(401);

      // Bob cannot see legacy unowned project
      const bobInitial = await request(app)
        .get('/api/projects')
        .set('Authorization', 'Bearer tok-bob')
        .expect(200);
      assert.equal(bobInitial.body.projects.length, 0);

      // Admin logs in -> claims legacy project as private to admin
      const adminList = await request(app)
        .get('/api/projects')
        .set('Authorization', 'Bearer tok-admin')
        .expect(200);
      assert.equal(adminList.body.projects.length, 1);
      assert.equal(adminList.body.projects[0].id, legacy.project.id);
      assert.equal(adminList.body.projects[0].visibility, 'private');
      assert.equal(adminList.body.projects[0].ownerUid, 'uid-admin');

      // Alice creates a private project
      const aliceCreate = await request(app)
        .post('/api/projects')
        .set('Authorization', 'Bearer tok-alice')
        .send({ title: 'Alice Private Research' })
        .expect(201);
      const aliceProjId = aliceCreate.body.project.id as string;
      assert.equal(aliceCreate.body.project.visibility, 'private');
      assert.equal(aliceCreate.body.project.ownerUid, 'uid-alice');

      // Bob cannot see, open, or delete Alice's private project
      const bobList1 = await request(app)
        .get('/api/projects')
        .set('Authorization', 'Bearer tok-bob')
        .expect(200);
      assert.equal(bobList1.body.projects.length, 0);

      await request(app)
        .get(`/api/projects/${aliceProjId}/workspace`)
        .set('Authorization', 'Bearer tok-bob')
        .expect(403);

      await request(app)
        .delete(`/api/projects/${aliceProjId}`)
        .set('Authorization', 'Bearer tok-bob')
        .expect(403);

      // Alice generates a personal MCP token and Bob generates his own
      const aliceTokRes = await request(app)
        .post('/api/auth/mcp-tokens')
        .set('Authorization', 'Bearer tok-alice')
        .send({ label: 'Alice Agent' })
        .expect(201);
      const aliceMcpToken = aliceTokRes.body.token as string;
      assert.ok(aliceMcpToken.startsWith('fn_u_'));

      const bobTokRes = await request(app)
        .post('/api/auth/mcp-tokens')
        .set('Authorization', 'Bearer tok-bob')
        .send({ label: 'Bob Agent' })
        .expect(201);
      const bobMcpToken = bobTokRes.body.token as string;

      // Alice's agent sees her private project via /api/mcp
      const aliceMcpList = await request(app)
        .post('/api/mcp')
        .set('Authorization', `Bearer ${aliceMcpToken}`)
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'fieldnotes_list_projects', arguments: {} },
        })
        .expect(200);
      const aliceMcpPayload = JSON.parse(aliceMcpList.body.result.content[0].text);
      assert.equal(aliceMcpPayload.projects.length, 1);
      assert.equal(aliceMcpPayload.projects[0].id, aliceProjId);

      // Bob's agent CANNOT see or read Alice's private project via /api/mcp
      const bobMcpGet = await request(app)
        .post('/api/mcp')
        .set('Authorization', `Bearer ${bobMcpToken}`)
        .send({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'fieldnotes_get_workspace', arguments: { projectId: aliceProjId } },
        })
        .expect(200);
      assert.equal(bobMcpGet.body.result.isError, true);

      // Alice shares her project with the team -> Bob can now read it, but STILL cannot delete or change visibility
      await request(app)
        .patch(`/api/projects/${aliceProjId}/visibility`)
        .set('Authorization', 'Bearer tok-alice')
        .send({ visibility: 'team' })
        .expect(200);

      await request(app)
        .get(`/api/projects/${aliceProjId}/workspace`)
        .set('Authorization', 'Bearer tok-bob')
        .expect(200);

      await request(app)
        .delete(`/api/projects/${aliceProjId}`)
        .set('Authorization', 'Bearer tok-bob')
        .expect(403);

      await request(app)
        .patch(`/api/projects/${aliceProjId}/visibility`)
        .set('Authorization', 'Bearer tok-bob')
        .send({ visibility: 'private' })
        .expect(403);

      // Revoking Bob's personal MCP token immediately blocks his agent
      await request(app)
        .delete(`/api/auth/mcp-tokens/${bobTokRes.body.tokenRecord.id}`)
        .set('Authorization', 'Bearer tok-bob')
        .expect(200);

      await request(app)
        .post('/api/mcp')
        .set('Authorization', `Bearer ${bobMcpToken}`)
        .send({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
        .expect(401);

      // Verify schema table holds hash only, not raw token
      const tokenRows = await dbCtx.db.select().from(schema.userMcpTokens);
      assert.ok(tokenRows.every((r) => r.tokenHash !== aliceMcpToken && r.tokenHash !== bobMcpToken));
    } finally {
      await dbCtx.close();
    }
  });
});
