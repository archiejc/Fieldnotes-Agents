import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import type {
  ImportProjectResponse,
  ProjectExportBundle,
} from '../../src/domain/apiTypes';
import { createApp, type AppInstance } from '../app';
import { schema } from '../db/client';
import { CASE_04_PROJECT_ID } from '../db/seedCase04';
import {
  createBlankProject,
  importProjectBundle,
  ProjectBundleValidationError,
  ProjectNotFoundError,
  recordUserGraphOverride,
  switchProjectLens,
} from '../db/workspaceHydrator';

async function startTestServer(appInstance: AppInstance): Promise<{
  origin: string;
  closeServer: () => Promise<void>;
}> {
  const server = http.createServer(appInstance.app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    closeServer: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

describe('Project Backup Export & Restore (B05)', () => {
  it('round-trips full project export -> create_new import with ID/FK remapping, blob scrubbing, governance overrides, artifacts lineage, and lens projection', async () => {
    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: true,
      mode: 'api_only',
    });
    const { origin, closeServer } = await startTestServer(appInstance);
    const db = appInstance.dbCtx.db;

    try {
      // Augment Case #04 with an uploaded blob-backed source, governance overrides, versioned child artifact, and linked agent message
      const blobSrcId = 'SRC-BLOB-01';
      const blobAncId = 'ANC-BLOB-01';
      const blobSliceId = 'SLC-BLOB-01';
      await db.insert(schema.sources).values([
        {
          id: blobSrcId,
          projectId: CASE_04_PROJECT_ID,
          title: 'Uploaded Field PDF',
          filename: 'uploaded-field.pdf',
          modality: 'document',
          mimeType: 'application/pdf',
          blobKey: 'blobs/uploaded-field.pdf',
          hasBlob: true,
          sizeBytes: 2048,
          mediaUrl: `/api/projects/${CASE_04_PROJECT_ID}/blobs/uploaded-field.pdf`,
          imageUrl: `/api/projects/${CASE_04_PROJECT_ID}/blobs/uploaded-preview.png`,
          included: true,
          isStagedPreset: false,
          sortOrder: 99,
        },
        {
          id: 'SRC-STATIC-01',
          projectId: CASE_04_PROJECT_ID,
          title: 'Bundled Static Relay Photo',
          filename: 'relay-static.jpg',
          modality: 'image',
          mimeType: 'image/jpeg',
          blobKey: null,
          hasBlob: false,
          mediaUrl: null,
          imageUrl: '/src/assets/images/east-alley-relay.jpg',
          included: true,
          isStagedPreset: false,
          sortOrder: 100,
        },
      ]);
      await db.insert(schema.sourceAnchors).values({
        id: blobAncId,
        projectId: CASE_04_PROJECT_ID,
        sourceId: blobSrcId,
        anchorKind: 'paragraph',
        pageNo: 2,
        locator: 'Page 2 · Para 1',
        rawText: 'Uploaded PDF inspection observation on relay thermal drift.',
        sortOrder: 99,
      });
      await db.insert(schema.dataSlices).values({
        id: blobSliceId,
        projectId: CASE_04_PROJECT_ID,
        sourceId: blobSrcId,
        anchorId: blobAncId,
        method: 'text_span',
        locator: 'Page 2 · Para 1',
        headline: 'Thermal drift noted on uploaded inspection PDF',
        summary: 'Uploaded PDF inspection observation on relay thermal drift.',
        fieldsJson: [{ label: 'Page', value: '2' }],
        signals: ['thermal_drift'],
        themeIds: ['hardware'],
        epistemicBoundary: 'Single uploaded PDF excerpt.',
        rawQuote: 'Uploaded PDF inspection observation on relay thermal drift.',
        focused: true,
        isStagedPreset: false,
        sortOrder: 99,
      });

      await recordUserGraphOverride(db, {
        projectId: CASE_04_PROJECT_ID,
        overrideKind: 'rename_node',
        targetNodeId: 'node-lamp-07',
        payload: { newName: 'Streetlight #07 (Renamed)' },
        reason: 'Standardize fixture label',
      });
      const addedEdgeOv = await recordUserGraphOverride(db, {
        projectId: CASE_04_PROJECT_ID,
        overrideKind: 'add_edge',
        fromNodeId: 'node-relay-r04',
        relationTypeId: 'RT-LOCATED',
        toNodeId: 'node-east-alley',
        payload: {
          edgeNature: 'observed',
          sliceIds: [blobSliceId],
          sourceIds: [blobSrcId],
          evidenceNote: 'Added from uploaded PDF',
        },
        reason: 'Direct location evidence',
      });
      const syntheticEdgeId = `REL-OV-${addedEdgeOv.id}`;

      await db.insert(schema.artifacts).values({
        id: 'ART-CASE04-V2',
        projectId: CASE_04_PROJECT_ID,
        kind: 'framework',
        versionNo: 2,
        parentArtifactId: 'ART-CASE04-V1',
        title: 'Audit Brief v2',
        subtitle: 'Updated with uploaded PDF',
        generatedAtVersion: 2,
        groundedNodeCount: 7,
        groundedEdgeCount: 7,
        sectionsJson: [
          {
            heading: 'Core Finding',
            takeaway: 'Relay fault explains outage',
            body: 'Grounded synthesis text.',
            citedNodeIds: ['node-lamp-07', 'node-relay-r04'],
            citedEdgeIds: ['REL-05', syntheticEdgeId],
          },
        ],
        evidenceGapsJson: [
          {
            id: 'gap-rev-1',
            label: 'Verify synthetic edge',
            detail: 'Inspect causal link',
            actionType: 'review_lead',
            payload: syntheticEdgeId,
          },
        ],
        markdownContent: '# Audit Brief v2\n',
        createdAt: new Date(Date.UTC(2026, 5, 22, 12, 0, 0)),
      });

      await db.insert(schema.agentMessages).values({
        id: 'MSG-BACKUP-02',
        projectId: CASE_04_PROJECT_ID,
        role: 'agent',
        timestamp: '14:20',
        stage: 'synthesis',
        text: 'Generated v2 brief with citation chips.',
        actionsJson: [
          {
            id: 'act-slc',
            label: 'Inspect PDF slice',
            actionType: 'inspect_slice',
            payload: blobSliceId,
          },
          {
            id: 'act-src',
            label: 'Inspect PDF source',
            actionType: 'inspect_source',
            payload: blobSrcId,
          },
          {
            id: 'act-edge',
            label: 'Approve lead',
            actionType: 'approve_lead',
            payload: syntheticEdgeId,
          },
        ],
        artifactId: 'ART-CASE04-V2',
        sortOrder: 10,
      });

      // 1. Export full bundle via REST GET /api/projects/:id/export
      const exportRes = await fetch(`${origin}/api/projects/${CASE_04_PROJECT_ID}/export`);
      assert.equal(exportRes.status, 200);
      const bundle = (await exportRes.json()) as ProjectExportBundle;
      assert.equal(bundle.formatVersion, 'fieldnotes-project-export-v1');
      assert.equal(bundle.sources.length, 7);
      assert.equal(bundle.slices.length, 12);
      assert.equal(bundle.artifacts.length, 2);
      assert.equal(bundle.agentMessages.length, 2);

      // 2. Import as a brand-new project via POST /api/projects/import
      const importRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bundle,
          mode: 'create_new',
          title: 'Restored Copy Alpha',
          activate: true,
        }),
      });
      assert.equal(importRes.status, 201);
      const imported = (await importRes.json()) as ImportProjectResponse;

      assert.equal(imported.summary.mode, 'create_new');
      assert.notEqual(imported.project.id, CASE_04_PROJECT_ID);
      assert.equal(imported.project.title, 'Restored Copy Alpha');
      assert.equal(imported.project.isActive, true);
      assert.equal(imported.project.isCase04Seed, false);
      assert.equal(imported.summary.sourceCount, 7);
      assert.equal(imported.summary.sliceCount, 12);
      assert.equal(imported.summary.nodeCount, 7);
      assert.equal(imported.summary.edgeCount, 7);
      assert.equal(imported.summary.artifactCount, 2);
      assert.equal(imported.summary.messageCount, 2);
      assert.equal(imported.summary.missingBlobSourceCount, 1);

      // Verify blob URLs scrubbed and hasBlob/blobKey cleared on restored uploaded source
      const restoredUploadedSrc = imported.workspace.sources.find(
        (s) => s.title === 'Uploaded Field PDF',
      );
      assert.ok(restoredUploadedSrc);
      assert.notEqual(restoredUploadedSrc.id, blobSrcId);
      assert.equal(Boolean(restoredUploadedSrc.hasBlob), false);
      assert.equal(restoredUploadedSrc.blobKey, undefined);
      assert.equal(restoredUploadedSrc.mediaUrl, undefined);
      assert.equal(restoredUploadedSrc.imageUrl, undefined);

      // Static non-blob /src/assets imageUrl from Case #04 preserved cleanly
      const restoredRelayPhoto = imported.workspace.sources.find((s) =>
        Boolean(s.imageUrl?.startsWith('/src/assets/')),
      );
      assert.ok(restoredRelayPhoto);

      // Verify renamed node, synthetic added edge, and remapped artifact lineage & citations
      assert.ok(
        imported.workspace.canonicalNodes?.some(
          (n) => n.canonicalName === 'Streetlight #07 (Renamed)',
        ),
      );
      const restoredSyntheticEdge = imported.workspace.relations.find((r) =>
        r.id.startsWith('REL-OV-'),
      );
      assert.ok(restoredSyntheticEdge);
      assert.notEqual(restoredSyntheticEdge.id, syntheticEdgeId);
      assert.equal(restoredSyntheticEdge.sliceIds.length, 1);

      const v1 = imported.workspace.artifactHistory?.find((a) => a.versionNo === 1);
      const v2 = imported.workspace.artifactHistory?.find((a) => a.versionNo === 2);
      assert.ok(v1?.id);
      assert.ok(v2?.id);
      assert.equal(v2.parentArtifactId, v1.id);
      assert.notEqual(v1.id, 'ART-CASE04-V1');
      assert.notEqual(v2.id, 'ART-CASE04-V2');

      const restoredNodeIds = new Set(imported.workspace.canonicalNodes?.map((n) => n.id));
      const restoredEdgeIds = new Set(imported.workspace.relations.map((r) => r.id));
      const restoredSliceIds = new Set(imported.workspace.slices.map((s) => s.id));
      const restoredSourceIds = new Set(imported.workspace.sources.map((s) => s.id));

      for (const nid of v2.sections[0]!.citedNodeIds) {
        assert.ok(restoredNodeIds.has(nid), `Expected remapped citedNodeId ${nid} in restored project`);
      }
      for (const eid of v2.sections[0]!.citedEdgeIds) {
        assert.ok(restoredEdgeIds.has(eid), `Expected remapped citedEdgeId ${eid} in restored project`);
      }
      assert.equal(v2.evidenceGaps[0]!.payload, restoredSyntheticEdge.id);

      const restoredMsg2 = imported.workspace.agentMessages.find((m) =>
        m.text.includes('v2 brief'),
      );
      assert.ok(restoredMsg2);
      assert.equal(restoredMsg2.artifactId, v2.id);
      const actSlice = restoredMsg2.actions?.find((a) => a.actionType === 'inspect_slice');
      const actSrc = restoredMsg2.actions?.find((a) => a.actionType === 'inspect_source');
      const actEdge = restoredMsg2.actions?.find((a) => a.actionType === 'approve_lead');
      assert.ok(actSlice && restoredSliceIds.has(actSlice.payload));
      assert.ok(actSrc && restoredSourceIds.has(actSrc.payload));
      assert.ok(actEdge && actEdge.payload === restoredSyntheticEdge.id);

      // Verify lens switching works on restored project (ontologyPool & memberships preserved)
      const switched = await switchProjectLens(db, imported.project.id, 'safety');
      assert.equal(switched.workspace.activeLens, 'safety');
      assert.ok(switched.workspace.entityTypes.length > 0);
      assert.ok(switched.workspace.relationTypes.length > 0);

      // Second create_new import of the same bundle succeeds with zero PK collision
      const secondImportRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bundle,
          mode: 'create_new',
          title: 'Restored Copy Beta',
          activate: false,
        }),
      });
      assert.equal(secondImportRes.status, 201);
      const secondImported = (await secondImportRes.json()) as ImportProjectResponse;
      assert.notEqual(secondImported.project.id, imported.project.id);
      assert.equal(secondImported.project.isActive, false);
    } finally {
      await closeServer();
      await appInstance.close();
    }
  });

  it('supports overwrite_existing mode (with collision remapping and missing targetProjectId 404/400), direct bundle POST, fallback anchor synthesis, and rejects plain non-backup JSON with 400 BAD_REQUEST', async () => {
    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: true,
      mode: 'api_only',
    });
    const { origin, closeServer } = await startTestServer(appInstance);
    const db = appInstance.dbCtx.db;

    try {
      // Export Case #04
      const exportRes = await fetch(`${origin}/api/projects/${CASE_04_PROJECT_ID}/export`);
      const bundle = (await exportRes.json()) as ProjectExportBundle;

      // Create a dirty target project to overwrite
      const blank = await createBlankProject(db, {
        title: 'Target Project To Overwrite',
        description: 'Old description',
      });
      const targetId = blank.project.id;
      await db.insert(schema.sources).values({
        id: 'DIRTY-SRC-1',
        projectId: targetId,
        title: 'Old Dirty Source',
        filename: 'dirty.txt',
        modality: 'document',
        sortOrder: 0,
      });

      // Overwrite existing target project while Case #04 still holds its original PKs in DB!
      const overwriteRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bundle,
          mode: 'overwrite_existing',
          targetProjectId: targetId,
          title: 'Overwritten Target Studio',
        }),
      });
      assert.equal(overwriteRes.status, 200);
      const overwritten = (await overwriteRes.json()) as ImportProjectResponse;
      assert.equal(overwritten.project.id, targetId);
      assert.equal(overwritten.project.title, 'Overwritten Target Studio');
      assert.equal(overwritten.summary.mode, 'overwrite_existing');
      assert.equal(overwritten.summary.sourceCount, 5);
      assert.equal(overwritten.summary.sliceCount, 11);
      assert.equal(
        overwritten.workspace.sources.some((s) => s.id === 'DIRTY-SRC-1'),
        false,
      );

      // Verify old dirty source was deleted from DB and Case #04 remained intact
      const remainingDirty = await db
        .select()
        .from(schema.sources)
        .where(eq(schema.sources.id, 'DIRTY-SRC-1'));
      assert.equal(remainingDirty.length, 0);

      // Direct bundle POST without { bundle } wrapper + empty sourceAnchors triggering fallback anchor synthesis
      const noAnchorBundle: ProjectExportBundle = {
        ...bundle,
        sourceAnchors: [],
      };
      const directRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(noAnchorBundle),
      });
      assert.equal(directRes.status, 201);
      const directImported = (await directRes.json()) as ImportProjectResponse;
      assert.equal(directImported.workspace.slices.length, 11);
      for (const sl of directImported.workspace.slices) {
        assert.ok(sl.anchorId);
      }

      // Error handling: plain non-backup JSON -> 400 BAD_REQUEST
      for (const badBody of [
        { hello: 'world' },
        { bundle: { arbitrary: 'json' } },
        { bundle: { formatVersion: 'fieldnotes-project-export-v1', project: { title: '' } } },
        { bundle: { ...bundle, formatVersion: 'v0-unknown' } },
        { bundle, mode: 'overwrite_existing' }, // missing targetProjectId -> 400
      ]) {
        const badRes = await fetch(`${origin}/api/projects/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(badBody),
        });
        assert.equal(badRes.status, 400);
        const errJson = (await badRes.json()) as { errorCode: string };
        assert.equal(errJson.errorCode, 'BAD_REQUEST');
      }

      // Non-existent targetProjectId -> 404 PROJECT_NOT_FOUND
      const notFoundRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bundle,
          mode: 'overwrite_existing',
          targetProjectId: 'proj-does-not-exist',
        }),
      });
      assert.equal(notFoundRes.status, 404);
      const nfJson = (await notFoundRes.json()) as { errorCode: string };
      assert.equal(nfJson.errorCode, 'PROJECT_NOT_FOUND');

      // Direct hydrator validation checks
      await assert.rejects(
        () => importProjectBundle(db, { plain: true }),
        ProjectBundleValidationError,
      );
      await assert.rejects(
        () =>
          importProjectBundle(db, bundle, {
            mode: 'overwrite_existing',
            targetProjectId: 'missing-id',
          }),
        ProjectNotFoundError,
      );
    } finally {
      await closeServer();
      await appInstance.close();
    }
  });
});
