import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { createApp } from '../app';
import { schema } from '../db/client';
import { exportProjectBundle, hydrateWorkspaceState, importProjectBundle } from '../db/workspaceHydrator';
import { CASE_04_PROJECT_ID } from '../../src/domain/data';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('PATCH /api/projects/:projectId/graph/layout & backup compatibility', () => {
  it('persists userLayoutX/Y/layoutPinned without touching projects.updated_at, honors onlyIfUnset & resetAll, and survives export/import + legacy backup import', async () => {
    const tmpDir = makeTempDir('fn-graph-layout-');
    const server = await createApp({ dataDir: tmpDir, enableFrontend: false });
    try {
      // Seed Case 04 project
      const seedRes = await request(server.app).post('/api/projects/seed-case04').expect(200);
      assert.equal(seedRes.body.project.id, CASE_04_PROJECT_ID);

      const [beforeProject] = await server.dbCtx.db
        .select({ updatedAt: schema.projects.updatedAt })
        .from(schema.projects)
        .where(eq(schema.projects.id, CASE_04_PROJECT_ID));
      assert.ok(beforeProject);

      // Small delay so any accidental updated_at = NOW() would be detectable
      await new Promise((r) => setTimeout(r, 25));

      // 1. Save custom layout for two nodes (one pinned, one unpinned)
      const saveRes = await request(server.app)
        .patch(`/api/projects/${CASE_04_PROJECT_ID}/graph/layout`)
        .send({
          nodes: [
            { nodeId: 'node-lin', userLayoutX: 612.4, userLayoutY: 288.6, layoutPinned: true },
            { nodeId: 'node-east-alley', userLayoutX: 980, userLayoutY: 540, layoutPinned: false },
          ],
        })
        .expect(200);
      assert.deepEqual(saveRes.body, { ok: true, updatedCount: 2 });

      // Verify projects.updated_at was NOT modified
      const [afterProject] = await server.dbCtx.db
        .select({ updatedAt: schema.projects.updatedAt })
        .from(schema.projects)
        .where(eq(schema.projects.id, CASE_04_PROJECT_ID));
      assert.equal(
        afterProject!.updatedAt.toISOString(),
        beforeProject!.updatedAt.toISOString(),
        'PATCH /graph/layout must NOT modify projects.updated_at',
      );

      // Verify hydration returns saved userLayoutX/Y and layoutPinned
      const ws = await hydrateWorkspaceState(server.dbCtx.db, CASE_04_PROJECT_ID);
      const lin = ws.canonicalNodes!.find((n) => n.id === 'node-lin')!;
      const alley = ws.canonicalNodes!.find((n) => n.id === 'node-east-alley')!;
      const lamp = ws.canonicalNodes!.find((n) => n.id === 'node-lamp-07')!;
      assert.equal(lin.userLayoutX, 612.4);
      assert.equal(lin.userLayoutY, 288.6);
      assert.equal(lin.layoutPinned, true);
      assert.equal(alley.userLayoutX, 980);
      assert.equal(alley.userLayoutY, 540);
      assert.equal(alley.layoutPinned, false);
      assert.equal(lamp.userLayoutX, undefined);

      // 2. onlyIfUnset: true must fill node-lamp-07 but NEVER overwrite node-lin
      const incRes = await request(server.app)
        .patch(`/api/projects/${CASE_04_PROJECT_ID}/graph/layout`)
        .send({
          onlyIfUnset: true,
          nodes: [
            { nodeId: 'node-lin', userLayoutX: 1, userLayoutY: 1, layoutPinned: false },
            { nodeId: 'node-lamp-07', userLayoutX: 1040.5, userLayoutY: 120.5 },
          ],
        })
        .expect(200);
      assert.deepEqual(incRes.body, { ok: true, updatedCount: 1 });

      const wsAfterInc = await hydrateWorkspaceState(server.dbCtx.db, CASE_04_PROJECT_ID);
      assert.equal(wsAfterInc.canonicalNodes!.find((n) => n.id === 'node-lin')!.userLayoutX, 612.4);
      assert.equal(wsAfterInc.canonicalNodes!.find((n) => n.id === 'node-lamp-07')!.userLayoutX, 1040.5);

      // 3. Export & Import preserves userLayoutX/Y/layoutPinned
      const exported = await exportProjectBundle(server.dbCtx.db, CASE_04_PROJECT_ID);
      const expLin = exported.knowledgeGraph.canonicalNodes.find((n) => n.id === 'node-lin')!;
      assert.equal(expLin.userLayoutX, 612.4);
      assert.equal(expLin.layoutPinned, true);

      const importedNew = await importProjectBundle(server.dbCtx.db, exported, { mode: 'create_new', title: 'Layout Roundtrip Copy' });
      const impLin = importedNew.workspace.canonicalNodes!.find((n) => n.canonicalName === lin.canonicalName)!;
      assert.equal(impLin.userLayoutX, 612.4);
      assert.equal(impLin.userLayoutY, 288.6);
      assert.equal(impLin.layoutPinned, true);

      // 4. Legacy backup bundle WITHOUT userLayoutX/Y/layoutPinned imports cleanly
      const legacyBundle = JSON.parse(JSON.stringify(exported));
      for (const n of legacyBundle.knowledgeGraph.canonicalNodes) {
        delete n.userLayoutX;
        delete n.userLayoutY;
        delete n.layoutPinned;
      }
      const importedLegacy = await importProjectBundle(server.dbCtx.db, legacyBundle, { mode: 'create_new', title: 'Legacy Backup Copy' });
      assert.ok(importedLegacy.workspace.canonicalNodes!.length >= 7);
      assert.equal(importedLegacy.workspace.canonicalNodes![0]!.userLayoutX, undefined);

      // 5. resetAll clears userLayoutX/Y/layoutPinned for all nodes in the project
      const resetRes = await request(server.app)
        .patch(`/api/projects/${CASE_04_PROJECT_ID}/graph/layout`)
        .send({ resetAll: true })
        .expect(200);
      assert.equal(resetRes.body.ok, true);
      assert.ok(resetRes.body.updatedCount >= 7);

      const wsAfterReset = await hydrateWorkspaceState(server.dbCtx.db, CASE_04_PROJECT_ID);
      for (const n of wsAfterReset.canonicalNodes!) {
        assert.equal(n.userLayoutX, undefined);
        assert.equal(n.userLayoutY, undefined);
        assert.equal(n.layoutPinned, undefined);
      }
    } finally {
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces cloudAuth project access control on PATCH /api/projects/:projectId/graph/layout', async () => {
    const tmpDir = makeTempDir('fn-graph-layout-auth-');
    const server = await createApp({
      dataDir: tmpDir,
      enableFrontend: false,
      env: {
        ...process.env,
        FIELDNOTES_AUTH_MODE: 'firebase',
      },
      cloudAuthVerifyTokenOverride: async (token: string) => {
        if (token === 'owner-tok') return { uid: 'uid-owner', email: 'owner@example.com', displayName: 'Owner', photoURL: null, emailVerified: true };
        if (token === 'other-tok') return { uid: 'uid-other', email: 'other@example.com', displayName: 'Other', photoURL: null, emailVerified: true };
        return null;
      },
    });
    try {
      const created = await request(server.app)
        .post('/api/projects')
        .set('Authorization', 'Bearer owner-tok')
        .send({ title: 'Private Owner Project' })
        .expect(201);
      const pid = created.body.project.id as string;

      // Unauthenticated -> 401
      await request(server.app)
        .patch(`/api/projects/${pid}/graph/layout`)
        .send({ resetAll: true })
        .expect(401);

      // Different user on private project -> 403
      await request(server.app)
        .patch(`/api/projects/${pid}/graph/layout`)
        .set('Authorization', 'Bearer other-tok')
        .send({ resetAll: true })
        .expect(403);

      // Owner -> 200
      await request(server.app)
        .patch(`/api/projects/${pid}/graph/layout`)
        .set('Authorization', 'Bearer owner-tok')
        .send({ resetAll: true })
        .expect(200);
    } finally {
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('[P0 A & P0 B] supports atomic { resetAll: true, nodes: [...] } in one PATCH and ignores stale out-of-order clientSeq writes', async () => {
    const tmpDir = makeTempDir('fn-graph-layout-seq-');
    const server = await createApp({ dataDir: tmpDir, enableFrontend: false });
    try {
      await request(server.app).post('/api/projects/seed-case04').expect(200);

      // Seed initial custom positions on 3 nodes
      await request(server.app)
        .patch(`/api/projects/${CASE_04_PROJECT_ID}/graph/layout`)
        .send({
          clientSessionId: 'sess-alpha',
          clientSeq: 1,
          nodes: [
            { nodeId: 'node-lin', userLayoutX: 111, userLayoutY: 222, layoutPinned: true },
            { nodeId: 'node-east-alley', userLayoutX: 333, userLayoutY: 444, layoutPinned: false },
            { nodeId: 'node-lamp-07', userLayoutX: 555, userLayoutY: 666, layoutPinned: true },
          ],
        })
        .expect(200);

      // P0 A: Atomic { resetAll: true, nodes: [...] } clears untouched node-lamp-07 while writing node-lin & node-east-alley in 1 transaction
      const atomicRes = await request(server.app)
        .patch(`/api/projects/${CASE_04_PROJECT_ID}/graph/layout`)
        .send({
          clientSessionId: 'sess-alpha',
          clientSeq: 2,
          resetAll: true,
          nodes: [
            { nodeId: 'node-lin', userLayoutX: 700.5, userLayoutY: 310.5, layoutPinned: true },
            { nodeId: 'node-east-alley', userLayoutX: 820, userLayoutY: 410, layoutPinned: null },
          ],
        })
        .expect(200);
      assert.equal(atomicRes.body.ok, true);
      assert.ok(atomicRes.body.updatedCount >= 2);

      const wsAfterAtomic = await hydrateWorkspaceState(server.dbCtx.db, CASE_04_PROJECT_ID);
      assert.equal(wsAfterAtomic.canonicalNodes!.find((n) => n.id === 'node-lin')!.userLayoutX, 700.5);
      assert.equal(wsAfterAtomic.canonicalNodes!.find((n) => n.id === 'node-lin')!.layoutPinned, true);
      assert.equal(wsAfterAtomic.canonicalNodes!.find((n) => n.id === 'node-east-alley')!.userLayoutX, 820);
      assert.equal(wsAfterAtomic.canonicalNodes!.find((n) => n.id === 'node-lamp-07')!.userLayoutX, undefined, 'resetAll portion must clear nodes omitted from post-reset payload');

      // P0 B: Simulate keepalive clientSeq=4 arriving BEFORE a slow delayed clientSeq=3 for the same clientSessionId
      const newerRes = await request(server.app)
        .patch(`/api/projects/${CASE_04_PROJECT_ID}/graph/layout`)
        .send({
          clientSessionId: 'sess-alpha',
          clientSeq: 4,
          nodes: [{ nodeId: 'node-lin', userLayoutX: 496.1, userLayoutY: 543.5 }],
        })
        .expect(200);
      assert.deepEqual(newerRes.body, { ok: true, updatedCount: 1 });

      // Delayed older request clientSeq=3 arrives late -> MUST be ignored without overwriting DB!
      const staleRes = await request(server.app)
        .patch(`/api/projects/${CASE_04_PROJECT_ID}/graph/layout`)
        .send({
          clientSessionId: 'sess-alpha',
          clientSeq: 3,
          nodes: [{ nodeId: 'node-lin', userLayoutX: 590.7, userLayoutY: 564.1 }],
        })
        .expect(200);
      assert.deepEqual(staleRes.body, { ok: true, updatedCount: 0, staleIgnored: true });

      const wsAfterStale = await hydrateWorkspaceState(server.dbCtx.db, CASE_04_PROJECT_ID);
      const finalLin = wsAfterStale.canonicalNodes!.find((n) => n.id === 'node-lin')!;
      assert.equal(finalLin.userLayoutX, 496.1, 'Stale late clientSeq=3 MUST NOT overwrite newer clientSeq=4');
      assert.equal(finalLin.userLayoutY, 543.5);
      assert.equal(finalLin.layoutPinned, true, 'Existing layoutPinned must remain intact');

      // Different clientSessionId starts its own sequence cleanly (e.g., after page reload)
      const newSessRes = await request(server.app)
        .patch(`/api/projects/${CASE_04_PROJECT_ID}/graph/layout`)
        .send({
          clientSessionId: 'sess-beta',
          clientSeq: 1,
          nodes: [{ nodeId: 'node-lin', userLayoutX: 510, userLayoutY: 520 }],
        })
        .expect(200);
      assert.deepEqual(newSessRes.body, { ok: true, updatedCount: 1 });
    } finally {
      await server.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
