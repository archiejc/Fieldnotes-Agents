import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import express from 'express';
import request from 'supertest';
import { createDatabase, schema } from '../../db/client';
import { createBlankProject, ingestCase04Preset } from '../../db/workspaceHydrator';
import { localizeStudioStateForLocale } from '../../../src/domain/case04En';
import { resolveInitialSmallGraphCoords } from '../../../src/domain/graphArrange';
import { createWorkspaceEventBus } from '../../events/workspaceBus';
import { createOntologyAndGraphRouter } from '../../routes/ontologyAndGraph';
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
    createOntologyAndGraphRouter({
      db: dbCtx.db,
      blobStorage,
      modelRouter: STUB_MODEL_ROUTER,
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

  it('3. seeds isolated private Case #04 sample copies per user with full EN/ZH, preset, and delete support', async () => {
    const { app, dbCtx } = await buildTestApp({
      FIELDNOTES_AUTH_MODE: 'firebase',
      FIELDNOTES_ADMIN_EMAIL: 'admin@example.com',
      FIELDNOTES_PUBLIC_URL: 'https://fieldnotes-ai.cloud.run',
    });
    try {
      // Alice seeds first -> gets canonical case-04-east-alley
      const aliceSeed = await request(app)
        .post('/api/projects/seed-case04')
        .set('Authorization', 'Bearer tok-alice')
        .expect(200);
      assert.equal(aliceSeed.body.seeded, true);
      assert.equal(aliceSeed.body.activeProjectId, 'case-04-east-alley');
      assert.equal(aliceSeed.body.project.ownerUid, 'uid-alice');
      assert.equal(aliceSeed.body.project.visibility, 'private');
      assert.equal(aliceSeed.body.project.isCase04Seed, true);

      // Bob seeds second -> gets distinct private copy case-04-east-alley-2 (no 500!)
      const bobSeed = await request(app)
        .post('/api/projects/seed-case04')
        .set('Authorization', 'Bearer tok-bob')
        .expect(200);
      const bobProjectId = bobSeed.body.activeProjectId as string;
      assert.equal(bobSeed.body.seeded, true);
      assert.equal(bobProjectId, 'case-04-east-alley-2');
      assert.equal(bobSeed.body.project.ownerUid, 'uid-bob');
      assert.equal(bobSeed.body.project.visibility, 'private');
      assert.equal(bobSeed.body.project.isCase04Seed, true);
      assert.equal(bobSeed.body.workspace.sources.length, 5);
      assert.equal(bobSeed.body.workspace.slices.length, 11);
      assert.equal(bobSeed.body.workspace.canonicalNodes.length, 7);
      assert.equal(bobSeed.body.workspace.relations.length, 6);
      assert.ok(bobSeed.body.workspace.generatedArtifact);

      // Concurrent / repeated seed by Bob is idempotent and returns his same project
      const [bobRepeat1, bobRepeat2] = await Promise.all([
        request(app).post('/api/projects/seed-case04').set('Authorization', 'Bearer tok-bob').expect(200),
        request(app).post('/api/projects/seed-case04').set('Authorization', 'Bearer tok-bob').expect(200),
      ]);
      assert.equal(bobRepeat1.body.seeded, false);
      assert.equal(bobRepeat1.body.activeProjectId, bobProjectId);
      assert.equal(bobRepeat2.body.seeded, false);
      assert.equal(bobRepeat2.body.activeProjectId, bobProjectId);

      // Strict per-user isolation
      const bobProjects = await request(app).get('/api/projects').set('Authorization', 'Bearer tok-bob').expect(200);
      assert.deepEqual(bobProjects.body.projects.map((p: { id: string }) => p.id), [bobProjectId]);
      await request(app).get('/api/projects/case-04-east-alley/workspace').set('Authorization', 'Bearer tok-bob').expect(403);

      const aliceProjects = await request(app).get('/api/projects').set('Authorization', 'Bearer tok-alice').expect(200);
      assert.deepEqual(aliceProjects.body.projects.map((p: { id: string }) => p.id), ['case-04-east-alley']);
      await request(app).get(`/api/projects/${bobProjectId}/workspace`).set('Authorization', 'Bearer tok-alice').expect(403);

      // Third user (Admin) gets case-04-east-alley-3
      const adminSeed = await request(app)
        .post('/api/projects/seed-case04')
        .set('Authorization', 'Bearer tok-admin')
        .expect(200);
      assert.equal(adminSeed.body.seeded, true);
      assert.equal(adminSeed.body.activeProjectId, 'case-04-east-alley-3');

      // English localization works on Bob's scoped copy
      const bobEn = localizeStudioStateForLocale(bobSeed.body.workspace, 'en');
      assert.equal(bobEn.sources[0].shortTitle, 'Municipal Repair Log');
      assert.notEqual(bobEn.slices[0].headline, bobSeed.body.workspace.slices[0].headline);
      assert.notEqual(bobEn.canonicalNodes![0].canonicalName, bobSeed.body.workspace.canonicalNodes[0].canonicalName);
      assert.notEqual(bobEn.relations[0].evidenceNote, bobSeed.body.workspace.relations[0].evidenceNote);
      assert.notEqual(bobEn.generatedArtifact!.title, bobSeed.body.workspace.generatedArtifact.title);
      assert.match(bobEn.agentMessages[0].text, /Hi, I’m Sidekick/);
      assert.ok(bobEn.sources[0].segments?.[0]?.text.includes('Work Order #WO-612'));

      // Preset ingestion on Bob's copy does not affect Alice's copy
      const presetRes = await ingestCase04Preset(dbCtx.db, bobProjectId, 'PRESET-IMG-RELAY', { stayOnStage: false });
      assert.equal(presetRes.alreadyIngested, false);
      assert.equal(presetRes.workspace.sources.length, 6);
      const aliceWs = await request(app).get('/api/projects/case-04-east-alley/workspace').set('Authorization', 'Bearer tok-alice').expect(200);
      assert.equal(aliceWs.body.workspace.sources.length, 5);

      // Scoped Case #04 nodes support graph layout persistence + FIXED_COORDS fallback + multi-tenant isolation
      const bobScopedNodeId = bobSeed.body.workspace.canonicalNodes[0].id as string;
      const fallbackCoords = resolveInitialSmallGraphCoords([{ id: bobScopedNodeId }]);
      assert.ok(fallbackCoords.has(bobScopedNodeId));
      await request(app)
        .patch(`/api/projects/${bobProjectId}/graph/layout`)
        .set('Authorization', 'Bearer tok-alice')
        .send({ nodes: [{ nodeId: bobScopedNodeId, userLayoutX: 320, userLayoutY: 210, layoutPinned: true }] })
        .expect(403);
      const bobLayoutRes = await request(app)
        .patch(`/api/projects/${bobProjectId}/graph/layout`)
        .set('Authorization', 'Bearer tok-bob')
        .send({ nodes: [{ nodeId: bobScopedNodeId, userLayoutX: 320, userLayoutY: 210, layoutPinned: true }] })
        .expect(200);
      assert.equal(bobLayoutRes.body.updatedCount, 1);
      const bobAfterLayout = await request(app)
        .get(`/api/projects/${bobProjectId}/workspace`)
        .set('Authorization', 'Bearer tok-bob')
        .expect(200);
      const updatedNode = (bobAfterLayout.body.workspace.canonicalNodes as Array<{ id: string; userLayoutX?: number; userLayoutY?: number; layoutPinned?: boolean }>)
        .find((n) => n.id === bobScopedNodeId);
      assert.equal(updatedNode?.userLayoutX, 320);
      assert.equal(updatedNode?.userLayoutY, 210);
      assert.equal(updatedNode?.layoutPinned, true);

      // Deleting Bob's copy leaves Alice intact and allows Bob to re-seed cleanly
      await request(app).delete(`/api/projects/${bobProjectId}`).set('Authorization', 'Bearer tok-bob').expect(200);
      const aliceAfter = await request(app).get('/api/projects/case-04-east-alley/workspace').set('Authorization', 'Bearer tok-alice').expect(200);
      assert.equal(aliceAfter.body.workspace.sources.length, 5);

      const bobReseed = await request(app).post('/api/projects/seed-case04').set('Authorization', 'Bearer tok-bob').expect(200);
      assert.equal(bobReseed.body.seeded, true);
      assert.equal(bobReseed.body.activeProjectId, 'case-04-east-alley-2');
      assert.equal(bobReseed.body.workspace.sources.length, 5);
    } finally {
      await dbCtx.close();
    }
  });
});

