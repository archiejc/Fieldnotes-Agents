import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { createApp } from '../../app';
import { createDatabase, schema } from '../../db/client';
import { createProjectsRouter } from '../../routes/projects';
import { LocalFsBlobStorage } from '../../storage/blobStorage';
import type { ManageableModelRouter } from '../../providers/modelRouter';
import { normalizeAuthPath, type AuthenticatedCloudUser, type CloudAuthRequest } from '../cloudAuth';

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
};

const FIREBASE_ENV: Record<string, string> = {
  FIELDNOTES_AUTH_MODE: 'firebase',
  FIELDNOTES_PUBLIC_URL: 'https://fieldnotes-ai.cloud.run',
};

async function createIsolatedApp(env: Record<string, string | undefined>) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-p0-auth-'));
  const instance = await createApp({
    inMemory: true,
    dataDir: tmpDir,
    enableFrontend: false,
    enableEnvFallback: false,
    enableCliAutoDetect: false,
    enableLocalEmbeddingFallback: false,
    seedOnBoot: false,
    env,
    cloudAuthVerifyTokenOverride: async (token) => FAKE_USERS[token] ?? null,
  });
  return {
    instance,
    async cleanup() {
      await instance.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('Cloud Auth Path Normalization & Bypass Regression (P0)', () => {
  it('normalizes duplicate slashes, trailing slashes, and casing while preserving ID case', () => {
    assert.deepEqual(normalizeAuthPath('/PROJECTS/MixedCase-1/WORKSPACE/'), {
      normalized: '/PROJECTS/MixedCase-1/WORKSPACE',
      lower: '/projects/mixedcase-1/workspace',
    });
    assert.deepEqual(normalizeAuthPath('//projects///MixedCase-1//visibility///'), {
      normalized: '/projects/MixedCase-1/visibility',
      lower: '/projects/mixedcase-1/visibility',
    });
    assert.deepEqual(normalizeAuthPath('///'), {
      normalized: '/',
      lower: '/',
    });
    assert.deepEqual(normalizeAuthPath(''), {
      normalized: '/',
      lower: '/',
    });
  });

  it('1-2. blocks non-owner B on normal, uppercase, mixed-case, trailing-slash, encoded, and double-slash project paths while allowing owner A', async () => {
    const { instance, cleanup } = await createIsolatedApp(FIREBASE_ENV);
    try {
      const { app, dbCtx } = instance;
      const createRes = await request(app)
        .post('/api/projects')
        .set('Authorization', 'Bearer tok-alice')
        .send({ title: 'Alice Secret Case' })
        .expect(201);
      const aliceProjId = createRes.body.project.id as string;

      // Also seed a mixed-case project ID to verify ID case is preserved for DB lookup
      const mixedProjId = 'MixedCase-Proj-01';
      await dbCtx.db.insert(schema.projects).values({
        id: mixedProjId,
        title: 'Alice MixedCase Secret',
        description: 'Top secret mixed case',
        caseDossierTitle: 'Alice MixedCase Secret',
        isCase04Seed: false,
        isActive: false,
        activeStage: 'sources',
        ontologyColdStart: true,
        schemaVersion: 1,
        uiStateJson: {},
        ownerUid: 'uid-alice',
        ownerEmail: 'alice@example.com',
        visibility: 'private',
      });

      const workspacePaths = [
        `/api/projects/${aliceProjId}/workspace`,
        `/api/PROJECTS/${aliceProjId}/workspace`,
        `/api/Projects/${aliceProjId}/workspace`,
        `/api/PROJECTS/${aliceProjId}/WORKSPACE/`,
        `/api//projects/${aliceProjId}/workspace`,
        `/api/projects/${mixedProjId}/workspace`,
        `/api/PROJECTS/${mixedProjId}/workspace`,
        `/api/Projects/${mixedProjId}/Workspace/`,
        `/api//projects/${mixedProjId}/workspace`,
        `/api/projects/%4dixedCase-Proj-01/workspace`,
        `/API/PROJECTS/${mixedProjId}/workspace`,
      ];

      for (const targetPath of workspacePaths) {
        await request(app)
          .get(targetPath)
          .set('Authorization', 'Bearer tok-bob')
          .expect(403);

        const ownerRes = await request(app)
          .get(targetPath)
          .set('Authorization', 'Bearer tok-alice')
          .expect(200);
        assert.ok(ownerRes.body.workspace);
      }

      // Internal double-slash must still be blocked for non-owner B
      await request(app)
        .get(`/api/projects//${aliceProjId}/workspace`)
        .set('Authorization', 'Bearer tok-bob')
        .expect(403);

      // Export route bypass variants
      for (const exportPath of [
        `/api/projects/${aliceProjId}/export`,
        `/api/PROJECTS/${aliceProjId}/EXPORT/`,
        `/api//projects/${mixedProjId}/export`,
      ]) {
        await request(app)
          .get(exportPath)
          .set('Authorization', 'Bearer tok-bob')
          .expect(403);

        await request(app)
          .get(exportPath)
          .set('Authorization', 'Bearer tok-alice')
          .expect(200);
      }

      // Malformed percent-encoding returns 400 (never 500)
      await request(app)
        .get('/api/projects/%E0%A4%A/workspace')
        .set('Authorization', 'Bearer tok-bob')
        .expect(400);
    } finally {
      await cleanup();
    }
  });

  it('3. blocks non-owner B from overwriting owner A project via /projects/import casing, trailing-slash, and double-slash variants', async () => {
    const { instance, cleanup } = await createIsolatedApp(FIREBASE_ENV);
    try {
      const { app, dbCtx } = instance;
      const createRes = await request(app)
        .post('/api/projects')
        .set('Authorization', 'Bearer tok-alice')
        .send({ title: 'Alice Intact Original', description: 'Must not be overwritten' })
        .expect(201);
      const aliceProjId = createRes.body.project.id as string;

      const exportRes = await request(app)
        .get(`/api/projects/${aliceProjId}/export`)
        .set('Authorization', 'Bearer tok-alice')
        .expect(200);
      const originalBundle = JSON.parse(exportRes.text) as Record<string, unknown>;
      const tamperedBundle = {
        ...originalBundle,
        project: {
          ...(originalBundle.project as Record<string, unknown>),
          title: 'EVIL OVERWRITE',
          description: 'Tampered by Bob',
        },
      };

      const importPaths = [
        '/api/projects/import',
        '/api/Projects/Import',
        '/api/PROJECTS/IMPORT/',
        '/api/projects/import/',
        '/api//projects/import',
        '/api//PROJECTS/Import/',
      ];

      for (const importPath of importPaths) {
        const res = await request(app)
          .post(importPath)
          .set('Authorization', 'Bearer tok-bob')
          .send({
            mode: 'overwrite_existing',
            targetProjectId: aliceProjId,
            bundle: tamperedBundle,
          })
          .expect(403);
        assert.equal(res.body.errorCode, 'PROJECT_ACCESS_DENIED');
      }

      // Verify Alice's project is completely intact
      const [row] = await dbCtx.db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, aliceProjId))
        .limit(1);
      assert.equal(row?.title, 'Alice Intact Original');
      assert.equal(row?.description, 'Must not be overwritten');
      assert.equal(row?.ownerUid, 'uid-alice');

      // Even if Alice shares the project as team, Bob still cannot overwrite it
      await request(app)
        .patch(`/api/projects/${aliceProjId}/visibility`)
        .set('Authorization', 'Bearer tok-alice')
        .send({ visibility: 'team' })
        .expect(200);

      await request(app)
        .post('/api/PROJECTS/IMPORT/')
        .set('Authorization', 'Bearer tok-bob')
        .send({
          mode: 'overwrite_existing',
          targetProjectId: aliceProjId,
          bundle: tamperedBundle,
        })
        .expect(403);

      // Owner Alice CAN overwrite her own project
      const aliceUpdatedBundle = {
        ...originalBundle,
        project: {
          ...(originalBundle.project as Record<string, unknown>),
          title: 'Alice Legit Update',
        },
      };
      await request(app)
        .post('/api/projects/import')
        .set('Authorization', 'Bearer tok-alice')
        .send({
          mode: 'overwrite_existing',
          targetProjectId: aliceProjId,
          bundle: aliceUpdatedBundle,
        })
        .expect(200);

      const [updatedRow] = await dbCtx.db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, aliceProjId))
        .limit(1);
      assert.equal(updatedRow?.title, 'Alice Legit Update');
    } finally {
      await cleanup();
    }
  });

  it('4. blocks non-owner B from changing visibility or deleting with trailing-slash, uppercase, and double-slash variants', async () => {
    const { instance, cleanup } = await createIsolatedApp(FIREBASE_ENV);
    try {
      const { app, dbCtx } = instance;
      const createRes = await request(app)
        .post('/api/projects')
        .set('Authorization', 'Bearer tok-alice')
        .send({ title: 'Alice Visibility Guard' })
        .expect(201);
      const aliceProjId = createRes.body.project.id as string;

      const visPaths = [
        `/api/projects/${aliceProjId}/visibility`,
        `/api/projects/${aliceProjId}/visibility/`,
        `/api/PROJECTS/${aliceProjId}/VISIBILITY/`,
        `/api//projects/${aliceProjId}/visibility/`,
      ];

      // On private project
      for (const visPath of visPaths) {
        await request(app)
          .patch(visPath)
          .set('Authorization', 'Bearer tok-bob')
          .send({ visibility: 'team' })
          .expect(403);
      }

      // Alice shares project as team via trailing-slash variant -> allowed
      await request(app)
        .patch(`/api/projects/${aliceProjId}/visibility/`)
        .set('Authorization', 'Bearer tok-alice')
        .send({ visibility: 'team' })
        .expect(200);

      // On team-shared project, Bob STILL cannot flip visibility or delete
      for (const visPath of visPaths) {
        await request(app)
          .patch(visPath)
          .set('Authorization', 'Bearer tok-bob')
          .send({ visibility: 'private' })
          .expect(403);
      }

      for (const delPath of [
        `/api/projects/${aliceProjId}`,
        `/api/projects/${aliceProjId}/`,
        `/api/PROJECTS/${aliceProjId}/`,
        `/api//projects/${aliceProjId}/`,
      ]) {
        await request(app)
          .delete(delPath)
          .set('Authorization', 'Bearer tok-bob')
          .expect(403);
      }

      const [stillThere] = await dbCtx.db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, aliceProjId))
        .limit(1);
      assert.ok(stillThere);
      assert.equal(stillThere.visibility, 'team');
    } finally {
      await cleanup();
    }
  });

  it('5. keeps local non-auth mode (FIELDNOTES_AUTH_MODE unset) fully functional', async () => {
    const { instance, cleanup } = await createIsolatedApp({});
    try {
      const { app } = instance;

      const healthRes = await request(app).get('/api/health').expect(200);
      assert.equal(healthRes.body.ok, true);

      const cfgRes = await request(app).get('/api/auth/config').expect(200);
      assert.equal(cfgRes.body.mode, 'local');
      assert.equal(cfgRes.body.firebaseConfig, null);
      assert.equal(cfgRes.body.user, null);

      const createRes = await request(app)
        .post('/api/projects')
        .send({ title: 'Local Research Project' })
        .expect(201);
      const projectId = createRes.body.project.id as string;

      const listRes = await request(app).get('/api/projects').expect(200);
      assert.equal(listRes.body.projects.length, 1);
      assert.equal(listRes.body.projects[0].id, projectId);

      await request(app).get(`/api/projects/${projectId}/workspace`).expect(200);
      await request(app)
        .patch(`/api/projects/${projectId}/visibility/`)
        .send({ visibility: 'team' })
        .expect(200);

      const exportRes = await request(app).get(`/api/projects/${projectId}/export`).expect(200);
      const bundle = JSON.parse(exportRes.text) as Record<string, unknown>;
      await request(app)
        .post('/api/projects/import')
        .send({
          mode: 'overwrite_existing',
          targetProjectId: projectId,
          bundle: {
            ...bundle,
            project: { ...(bundle.project as Record<string, unknown>), title: 'Local Updated' },
          },
        })
        .expect(200);

      await request(app).delete(`/api/projects/${projectId}`).expect(200);
    } finally {
      await cleanup();
    }
  });

  it('6. enforces second-line ownership guard inside projectsRouter even without cloudAuth middleware', async () => {
    const dbCtx = await createDatabase({ inMemory: true });
    try {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        const tok = String(req.headers['x-test-user'] ?? '');
        (req as CloudAuthRequest).cloudUser = FAKE_USERS[tok] ?? null;
        next();
      });
      const stubRouter = {
        isSlotConfigured: async () => false,
        getOnboardingStatus: async () => ({
          configured: false,
          slots: {},
          providers: [],
          envDetected: { geminiApiKey: false, openaiApiKey: false, vertexAdc: false },
        }),
      } as unknown as ManageableModelRouter;
      app.use(
        '/api',
        createProjectsRouter({
          dbCtx,
          blobStorage: new LocalFsBlobStorage(),
          modelRouter: stubRouter,
        }),
      );
      app.use((err: { statusCode?: number; code?: string; message?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(err.statusCode ?? 500).json({ errorCode: err.code ?? 'INTERNAL_SERVER_ERROR', message: err.message });
      });

      const createRes = await request(app)
        .post('/api/projects')
        .set('x-test-user', 'tok-alice')
        .send({ title: 'Defense In Depth' })
        .expect(201);
      const id = createRes.body.project.id as string;

      await request(app).get(`/api/PROJECTS/${id}/workspace`).set('x-test-user', 'tok-bob').expect(403);
      await request(app)
        .patch(`/api/PROJECTS/${id}/VISIBILITY/`)
        .set('x-test-user', 'tok-bob')
        .send({ visibility: 'team' })
        .expect(403);
      await request(app).delete(`/api/PROJECTS/${id}/`).set('x-test-user', 'tok-bob').expect(403);

      const exportRes = await request(app).get(`/api/projects/${id}/export`).set('x-test-user', 'tok-alice').expect(200);
      await request(app)
        .post('/api/PROJECTS/IMPORT/')
        .set('x-test-user', 'tok-bob')
        .send({ mode: 'overwrite_existing', targetProjectId: id, bundle: JSON.parse(exportRes.text) })
        .expect(403);
    } finally {
      await dbCtx.close();
    }
  });
});
