import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { eq, sql } from 'drizzle-orm';
import {
  MAX_PROJECT_BACKUP_BYTES,
  MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
  PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
  type ImportProjectResponse,
  type MissingBlobSourceInfo,
  type ProjectExportBundle,
  type RebindSourceBlobResponse,
} from '../../src/domain/apiTypes';
import { createApp, type AppInstance } from '../app';
import { schema, type DatabaseContext } from '../db/client';
import { CASE_04_PROJECT_ID } from '../db/seedCase04';
import {
  classifySourceMediaFamily,
  classifyUploadedMediaFamily,
  createBlankProject,
  hydrateWorkspaceState,
  importProjectBundle,
  IncompatibleMediaTypeError,
  ProjectBundleValidationError,
  ProjectNotFoundError,
  rebindSourceBlobInDb,
  recordUserGraphOverride,
  switchProjectLens,
} from '../db/workspaceHydrator';
import { BlobNotFoundError } from '../storage/blobStorage';

const BACKUP_16_TABLES = [
  'projects',
  'sources',
  'source_anchors',
  'project_themes',
  'data_slices',
  'ontology_entity_types',
  'ontology_relation_types',
  'ontology_lenses',
  'lens_type_memberships',
  'canonical_nodes',
  'entity_mentions',
  'relation_triples',
  'triple_slices',
  'user_graph_overrides',
  'artifacts',
  'agent_messages',
] as const;

function canonicalizeDbValue(val: unknown): unknown {
  if (val instanceof Date) {
    return val.toISOString();
  }
  if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
    return Buffer.from(val).toString('hex');
  }
  if (Array.isArray(val)) {
    return val.map(canonicalizeDbValue);
  }
  if (val !== null && typeof val === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      sorted[key] = canonicalizeDbValue((val as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return val;
}

async function compute16TableDbSha256(dbCtx: DatabaseContext): Promise<string> {
  const snapshot: Record<string, string[]> = {};
  for (const tableName of BACKUP_16_TABLES) {
    const res = await dbCtx.db.execute(sql.raw(`SELECT * FROM "${tableName}"`));
    const rows = (res.rows as Array<Record<string, unknown>>).map((row) =>
      JSON.stringify(canonicalizeDbValue(row)),
    );
    rows.sort();
    snapshot[tableName] = rows;
  }
  return crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

function cloneBundle(bundle: ProjectExportBundle): Record<string, any> {
  return JSON.parse(JSON.stringify(bundle)) as Record<string, any>;
}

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

describe('Project Backup Export & Restore (B05 / R2-01..R2-04)', () => {
  it('round-trips full project export -> create_new import with ID/FK remapping, blob scrubbing, missingOriginalBlob persistence, governance overrides, artifacts lineage, and lens projection', async () => {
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
      const rawExportText = await exportRes.text();
      assert.equal(rawExportText.includes('\n  "formatVersion"'), false);
      const bundle = JSON.parse(rawExportText) as ProjectExportBundle;
      assert.equal(bundle.formatVersion, 'fieldnotes-project-export-v1');
      assert.equal('workspace' in bundle, false);
      assert.equal('workspaceSnapshot' in bundle, false);
      assert.equal(bundle.sources.length, 7);
      assert.equal(bundle.slices.length, 12);
      assert.equal(bundle.artifacts.length, 2);
      assert.equal(bundle.agentMessages.length, 2);
      for (const src of bundle.sources) {
        assert.equal(Object.hasOwn(src, 'hasBlob'), true);
        assert.equal(Object.hasOwn(src, 'missingOriginalBlob'), true);
        assert.equal(typeof src.hasBlob, 'boolean');
        assert.equal(typeof src.missingOriginalBlob, 'boolean');
      }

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

      // Verify blob URLs scrubbed, explicit hasBlob/missingOriginalBlob booleans, and missingBlobSources payload
      const restoredUploadedSrc = imported.workspace.sources.find(
        (s) => s.title === 'Uploaded Field PDF',
      );
      assert.ok(restoredUploadedSrc);
      assert.notEqual(restoredUploadedSrc.id, blobSrcId);
      assert.equal(Object.hasOwn(restoredUploadedSrc, 'hasBlob'), true);
      assert.equal(restoredUploadedSrc.hasBlob, false);
      assert.equal(restoredUploadedSrc.missingOriginalBlob, true);
      assert.equal(restoredUploadedSrc.mimeType, 'application/pdf');
      assert.equal(restoredUploadedSrc.blobKey, undefined);
      assert.equal(restoredUploadedSrc.mediaUrl, undefined);
      assert.equal(restoredUploadedSrc.imageUrl, undefined);

      assert.deepEqual(imported.missingBlobSources, [
        {
          sourceId: restoredUploadedSrc.id,
          title: 'Uploaded Field PDF',
          modality: 'document',
          fileName: 'uploaded-field.pdf',
          mimeType: 'application/pdf',
        },
      ]);
      assert.deepEqual(imported.summary.missingBlobSources, imported.missingBlobSources);

      // Pure text / non-blob sources explicitly report hasBlob: false & missingOriginalBlob: false
      for (const s of imported.workspace.sources) {
        assert.equal(Object.hasOwn(s, 'hasBlob'), true);
        assert.equal(Object.hasOwn(s, 'missingOriginalBlob'), true);
        assert.equal(s.hasBlob, false);
        if (s.id === restoredUploadedSrc.id) {
          assert.equal(s.missingOriginalBlob, true);
        } else {
          assert.equal(s.missingOriginalBlob, false);
        }
      }

      // Rehydrate + re-export persistence of missingOriginalBlob & mimeType
      const rehydratedRes = await fetch(
        `${origin}/api/projects/${imported.project.id}/workspace`,
      );
      assert.equal(rehydratedRes.status, 200);
      const rehydrated = (await rehydratedRes.json()) as { workspace: ImportProjectResponse['workspace'] };
      const rehydratedUploaded = rehydrated.workspace.sources.find(
        (s) => s.id === restoredUploadedSrc.id,
      );
      assert.ok(rehydratedUploaded);
      assert.equal(rehydratedUploaded.hasBlob, false);
      assert.equal(rehydratedUploaded.missingOriginalBlob, true);
      assert.equal(rehydratedUploaded.mimeType, 'application/pdf');

      const reExportRes = await fetch(`${origin}/api/projects/${imported.project.id}/export`);
      assert.equal(reExportRes.status, 200);
      const reExported = (await reExportRes.json()) as ProjectExportBundle;
      const reExportedUploaded = reExported.sources.find((s) => s.id === restoredUploadedSrc.id);
      assert.ok(reExportedUploaded);
      assert.equal(reExportedUploaded.hasBlob, false);
      assert.equal(reExportedUploaded.missingOriginalBlob, true);
      assert.equal(reExportedUploaded.mimeType, 'application/pdf');

      // Multi-hop re-import preserves missingBlobSources & missingOriginalBlob
      const reImportRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bundle: reExported,
          mode: 'create_new',
          title: 'Restored Hop 2',
          activate: false,
        }),
      });
      assert.equal(reImportRes.status, 201);
      const reImported = (await reImportRes.json()) as ImportProjectResponse;
      assert.equal(reImported.summary.missingBlobSourceCount, 1);
      const hop2Uploaded = reImported.workspace.sources.find(
        (s) => s.title === 'Uploaded Field PDF',
      );
      assert.ok(hop2Uploaded);
      assert.equal(hop2Uploaded.hasBlob, false);
      assert.equal(hop2Uploaded.missingOriginalBlob, true);
      assert.deepEqual(reImported.missingBlobSources, [
        {
          sourceId: hop2Uploaded.id,
          title: 'Uploaded Field PDF',
          modality: 'document',
          fileName: 'uploaded-field.pdf',
          mimeType: 'application/pdf',
        },
      ]);

      // Static non-blob /src/assets imageUrl from Case #04 preserved cleanly
      const restoredRelayPhoto = imported.workspace.sources.find((s) =>
        Boolean(s.imageUrl?.startsWith('/src/assets/')),
      );
      assert.ok(restoredRelayPhoto);
      assert.equal(restoredRelayPhoto.hasBlob, false);
      assert.equal(restoredRelayPhoto.missingOriginalBlob, false);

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

  it('R2-01 & R2-02: rejects duplicate IDs & composite keys across ALL 15 collections, referential errors, and malformed/null nested objects with HTTP 400 + fieldPath + unchanged 16-table DB SHA-256 in both modes, and preserves HTTP 500 + full rollback on mid-tx DB faults', async () => {
    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: true,
      mode: 'api_only',
    });
    const { origin, closeServer } = await startTestServer(appInstance);
    const db = appInstance.dbCtx.db;

    try {
      // Ensure ALL 15 collections are populated in exported bundle (add an override + second artifact version)
      await recordUserGraphOverride(db, {
        projectId: CASE_04_PROJECT_ID,
        overrideKind: 'rename_node',
        targetNodeId: 'node-lamp-07',
        payload: { newName: 'Lamp #07 Governance Check' },
        reason: 'Populate overrides collection for backup validation',
      });

      const exportRes = await fetch(`${origin}/api/projects/${CASE_04_PROJECT_ID}/export`);
      assert.equal(exportRes.status, 200);
      const validBundle = (await exportRes.json()) as ProjectExportBundle;
      assert.ok(validBundle.sources.length >= 1);
      assert.ok(validBundle.sourceAnchors.length >= 1);
      assert.ok(validBundle.themes.length >= 1);
      assert.ok(validBundle.slices.length >= 1);
      assert.ok(validBundle.ontologyPool.entityTypes.length >= 1);
      assert.ok(validBundle.ontologyPool.relationTypes.length >= 1);
      assert.ok(validBundle.ontologyPool.lenses.length >= 1);
      assert.ok(validBundle.ontologyPool.memberships.length >= 1);
      assert.ok(validBundle.knowledgeGraph.canonicalNodes.length >= 1);
      assert.ok(validBundle.knowledgeGraph.mentions.length >= 1);
      assert.ok(validBundle.knowledgeGraph.relations.length >= 1);
      assert.ok(validBundle.knowledgeGraph.tripleSlices.length >= 1);
      assert.ok(validBundle.knowledgeGraph.overrides.length >= 1);
      assert.ok(validBundle.artifacts.length >= 1);
      assert.ok(validBundle.agentMessages.length >= 1);

      // Create a populated target project for overwrite_existing checks
      const targetProj = await createBlankProject(db, {
        title: 'Protected Overwrite Target',
        description: 'Must remain untouched on invalid bundle rejection or 500 fault',
      });
      await db.insert(schema.sources).values({
        id: 'KEEP-SRC-01',
        projectId: targetProj.project.id,
        title: 'Existing Source To Protect',
        filename: 'keep.txt',
        modality: 'document',
        sortOrder: 0,
      });

      const baselineSha = await compute16TableDbSha256(appInstance.dbCtx);

      interface InvalidBundleCase {
        name: string;
        expectedFieldPathPrefix: string;
        mutate: (b: Record<string, any>) => void;
      }

      const duplicateAndCompositeCases: InvalidBundleCase[] = [
        // 1. sources duplicate normalized ID
        {
          name: 'sources duplicate normalized id',
          expectedFieldPathPrefix: 'sources[1].id',
          mutate: (b) => {
            b.sources.splice(1, 0, {
              ...b.sources[0],
              id: ` ${b.sources[0].id} `,
              title: 'Duplicate Source',
            });
          },
        },
        // 2. sourceAnchors duplicate normalized ID
        {
          name: 'sourceAnchors duplicate normalized id',
          expectedFieldPathPrefix: 'sourceAnchors[1].id',
          mutate: (b) => {
            b.sourceAnchors.splice(1, 0, {
              ...b.sourceAnchors[0],
              id: ` ${b.sourceAnchors[0].id} `,
            });
          },
        },
        // 3. themes duplicate normalized ID and duplicate normalized slug
        {
          name: 'themes duplicate normalized id',
          expectedFieldPathPrefix: 'themes[1].id',
          mutate: (b) => {
            b.themes.splice(1, 0, {
              ...b.themes[0],
              id: ` ${b.themes[0].id} `,
              slug: 'distinct-slug',
            });
          },
        },
        {
          name: 'themes duplicate normalized slug',
          expectedFieldPathPrefix: 'themes[1].slug',
          mutate: (b) => {
            b.themes.splice(1, 0, {
              ...b.themes[0],
              id: 'theme-distinct-id',
              slug: ` ${b.themes[0].slug} `,
            });
          },
        },
        // 4. slices duplicate normalized ID
        {
          name: 'slices duplicate normalized id',
          expectedFieldPathPrefix: 'slices[1].id',
          mutate: (b) => {
            b.slices.splice(1, 0, {
              ...b.slices[0],
              id: ` ${b.slices[0].id} `,
            });
          },
        },
        // 5. ontologyPool.entityTypes duplicate normalized ID
        {
          name: 'ontologyPool.entityTypes duplicate normalized id',
          expectedFieldPathPrefix: 'ontologyPool.entityTypes[1].id',
          mutate: (b) => {
            b.ontologyPool.entityTypes.splice(1, 0, {
              ...b.ontologyPool.entityTypes[0],
              id: ` ${b.ontologyPool.entityTypes[0].id} `,
            });
          },
        },
        // 6. ontologyPool.relationTypes duplicate normalized ID
        {
          name: 'ontologyPool.relationTypes duplicate normalized id',
          expectedFieldPathPrefix: 'ontologyPool.relationTypes[1].id',
          mutate: (b) => {
            b.ontologyPool.relationTypes.splice(1, 0, {
              ...b.ontologyPool.relationTypes[0],
              id: ` ${b.ontologyPool.relationTypes[0].id} `,
            });
          },
        },
        // 7. ontologyPool.lenses duplicate normalized ID and duplicate normalized slug
        {
          name: 'ontologyPool.lenses duplicate normalized id',
          expectedFieldPathPrefix: 'ontologyPool.lenses[1].id',
          mutate: (b) => {
            b.ontologyPool.lenses.splice(1, 0, {
              ...b.ontologyPool.lenses[0],
              id: ` ${b.ontologyPool.lenses[0].id} `,
              slug: 'unique-lens-slug',
            });
          },
        },
        {
          name: 'ontologyPool.lenses duplicate normalized slug',
          expectedFieldPathPrefix: 'ontologyPool.lenses[1].slug',
          mutate: (b) => {
            b.ontologyPool.lenses.splice(1, 0, {
              ...b.ontologyPool.lenses[0],
              id: 'lens-distinct-id',
              slug: ` ${b.ontologyPool.lenses[0].slug} `,
            });
          },
        },
        // 8. ontologyPool.memberships duplicate ID, raw composite, and post-resolution composite
        {
          name: 'ontologyPool.memberships duplicate normalized id',
          expectedFieldPathPrefix: 'ontologyPool.memberships[1].id',
          mutate: (b) => {
            b.ontologyPool.memberships.splice(1, 0, {
              ...b.ontologyPool.memberships[0],
              id: ` ${b.ontologyPool.memberships[0].id} `,
            });
          },
        },
        {
          name: 'ontologyPool.memberships duplicate raw composite',
          expectedFieldPathPrefix: 'ontologyPool.memberships[1]',
          mutate: (b) => {
            b.ontologyPool.memberships.splice(1, 0, {
              ...b.ontologyPool.memberships[0],
              id: 'ltm-dup-raw-composite',
              lensId: ` ${b.ontologyPool.memberships[0].lensId} `,
            });
          },
        },
        {
          name: 'ontologyPool.memberships duplicate resolved composite (case04-lens-balanced vs balanced)',
          expectedFieldPathPrefix: 'ontologyPool.memberships[1]',
          mutate: (b) => {
            const balancedMem = b.ontologyPool.memberships.find(
              (m: any) => m.lensId === 'case04-lens-balanced' && m.memberKind === 'entity',
            );
            const rest = b.ontologyPool.memberships.filter((m: any) => m.id !== balancedMem.id);
            b.ontologyPool.memberships = [
              balancedMem,
              {
                ...balancedMem,
                id: 'ltm-dup-resolved-composite',
                lensId: 'balanced',
              },
              ...rest,
            ];
          },
        },
        // 9. knowledgeGraph.canonicalNodes duplicate normalized ID
        {
          name: 'knowledgeGraph.canonicalNodes duplicate normalized id',
          expectedFieldPathPrefix: 'knowledgeGraph.canonicalNodes[1].id',
          mutate: (b) => {
            b.knowledgeGraph.canonicalNodes.splice(1, 0, {
              ...b.knowledgeGraph.canonicalNodes[0],
              id: ` ${b.knowledgeGraph.canonicalNodes[0].id} `,
            });
          },
        },
        // 10. knowledgeGraph.mentions duplicate normalized ID
        {
          name: 'knowledgeGraph.mentions duplicate normalized id',
          expectedFieldPathPrefix: 'knowledgeGraph.mentions[1].id',
          mutate: (b) => {
            b.knowledgeGraph.mentions.splice(1, 0, {
              ...b.knowledgeGraph.mentions[0],
              id: ` ${b.knowledgeGraph.mentions[0].id} `,
            });
          },
        },
        // 11. knowledgeGraph.relations duplicate normalized ID & composite (from, relType, to)
        {
          name: 'knowledgeGraph.relations duplicate normalized id',
          expectedFieldPathPrefix: 'knowledgeGraph.relations[1].id',
          mutate: (b) => {
            b.knowledgeGraph.relations.splice(1, 0, {
              ...b.knowledgeGraph.relations[0],
              id: ` ${b.knowledgeGraph.relations[0].id} `,
            });
          },
        },
        {
          name: 'knowledgeGraph.relations duplicate semantic composite',
          expectedFieldPathPrefix: 'knowledgeGraph.relations[1]',
          mutate: (b) => {
            b.knowledgeGraph.relations.splice(1, 0, {
              ...b.knowledgeGraph.relations[0],
              id: 'REL-DUP-SEMANTIC',
            });
          },
        },
        // 12. knowledgeGraph.tripleSlices duplicate normalized ID & composite (tripleId, sliceId)
        {
          name: 'knowledgeGraph.tripleSlices duplicate normalized id',
          expectedFieldPathPrefix: 'knowledgeGraph.tripleSlices[1].id',
          mutate: (b) => {
            b.knowledgeGraph.tripleSlices.splice(1, 0, {
              ...b.knowledgeGraph.tripleSlices[0],
              id: ` ${b.knowledgeGraph.tripleSlices[0].id} `,
            });
          },
        },
        {
          name: 'knowledgeGraph.tripleSlices duplicate composite (tripleId, sliceId)',
          expectedFieldPathPrefix: 'knowledgeGraph.tripleSlices[1]',
          mutate: (b) => {
            b.knowledgeGraph.tripleSlices.splice(1, 0, {
              ...b.knowledgeGraph.tripleSlices[0],
              id: 'TS-DUP-COMPOSITE',
            });
          },
        },
        // 13. knowledgeGraph.overrides duplicate normalized ID
        {
          name: 'knowledgeGraph.overrides duplicate normalized id',
          expectedFieldPathPrefix: 'knowledgeGraph.overrides[1].id',
          mutate: (b) => {
            b.knowledgeGraph.overrides.splice(1, 0, {
              ...b.knowledgeGraph.overrides[0],
              id: ` ${b.knowledgeGraph.overrides[0].id} `,
            });
          },
        },
        // 14. artifacts duplicate normalized ID & duplicate (kind, versionNo)
        {
          name: 'artifacts duplicate normalized id',
          expectedFieldPathPrefix: 'artifacts[1].id',
          mutate: (b) => {
            b.artifacts.splice(1, 0, {
              ...b.artifacts[0],
              id: ` ${b.artifacts[0].id} `,
              versionNo: 99,
            });
          },
        },
        {
          name: 'artifacts duplicate composite (kind, versionNo)',
          expectedFieldPathPrefix: 'artifacts[1]',
          mutate: (b) => {
            b.artifacts.splice(1, 0, {
              ...b.artifacts[0],
              id: 'ART-DUP-VERSION',
            });
          },
        },
        // 15. agentMessages duplicate normalized ID
        {
          name: 'agentMessages duplicate normalized id',
          expectedFieldPathPrefix: 'agentMessages[1].id',
          mutate: (b) => {
            b.agentMessages.splice(1, 0, {
              ...b.agentMessages[0],
              id: ` ${b.agentMessages[0].id} `,
            });
          },
        },
      ];

      const malformedAndReferentialCases: InvalidBundleCase[] = [
        {
          name: 'themes: [null]',
          expectedFieldPathPrefix: 'themes[0]',
          mutate: (b) => {
            b.themes = [null];
          },
        },
        {
          name: 'sourceAnchors: [null]',
          expectedFieldPathPrefix: 'sourceAnchors[0]',
          mutate: (b) => {
            b.sourceAnchors = [null];
          },
        },
        {
          name: 'artifacts: [null]',
          expectedFieldPathPrefix: 'artifacts[0]',
          mutate: (b) => {
            b.artifacts = [null];
          },
        },
        {
          name: 'agentMessages: [null]',
          expectedFieldPathPrefix: 'agentMessages[0]',
          mutate: (b) => {
            b.agentMessages = [null];
          },
        },
        {
          name: 'source.segments: { bad: true }',
          expectedFieldPathPrefix: 'sources[0].segments',
          mutate: (b) => {
            b.sources[0].segments = { bad: true };
          },
        },
        {
          name: 'source.segments: [null]',
          expectedFieldPathPrefix: 'sources[0].segments[0]',
          mutate: (b) => {
            b.sources[0].segments = [null];
          },
        },
        {
          name: 'source.segments invalid startTimeSec',
          expectedFieldPathPrefix: 'sources[0].segments[0].startTimeSec',
          mutate: (b) => {
            b.sources[0].segments = [{ id: 'SEG-1', locator: 'p.1', text: 'ok', startTimeSec: 'nan' }];
          },
        },
        {
          name: 'source.waveform non-finite entry',
          expectedFieldPathPrefix: 'sources[0].waveform[0]',
          mutate: (b) => {
            b.sources[0].waveform = ['not-a-number'];
          },
        },
        {
          name: 'slices invalid audioRangeSec length',
          expectedFieldPathPrefix: 'slices[0].audioRangeSec',
          mutate: (b) => {
            b.slices[0].audioRangeSec = [1];
          },
        },
        {
          name: 'project.uiState invalid string',
          expectedFieldPathPrefix: 'project.uiState',
          mutate: (b) => {
            b.project.uiState = 'not-an-object';
          },
        },
        {
          name: 'canonicalNodes unknown mergedIntoId',
          expectedFieldPathPrefix: 'knowledgeGraph.canonicalNodes[0].mergedIntoId',
          mutate: (b) => {
            b.knowledgeGraph.canonicalNodes[0].mergedIntoId = 'NODE-DOES-NOT-EXIST';
          },
        },
        {
          name: 'tripleSlices unknown sliceId',
          expectedFieldPathPrefix: 'knowledgeGraph.tripleSlices[0].sliceId',
          mutate: (b) => {
            b.knowledgeGraph.tripleSlices[0].sliceId = 'SLC-DOES-NOT-EXIST';
          },
        },
      ];

      for (const testCase of [...duplicateAndCompositeCases, ...malformedAndReferentialCases]) {
        for (const mode of ['create_new', 'overwrite_existing'] as const) {
          const mutated = cloneBundle(validBundle);
          testCase.mutate(mutated);

          const res = await fetch(`${origin}/api/projects/import`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              bundle: mutated,
              mode,
              ...(mode === 'overwrite_existing' ? { targetProjectId: targetProj.project.id } : {}),
            }),
          });
          assert.equal(
            res.status,
            400,
            `Expected HTTP 400 for "${testCase.name}" (${mode}), got ${res.status}`,
          );
          const errJson = (await res.json()) as {
            errorCode: string;
            fieldPath?: string;
            message: string;
          };
          assert.equal(errJson.errorCode, 'BAD_REQUEST');
          assert.equal(
            errJson.fieldPath,
            testCase.expectedFieldPathPrefix,
            `Unexpected fieldPath for "${testCase.name}" (${mode}): ${JSON.stringify(errJson)}`,
          );
          assert.equal(
            await compute16TableDbSha256(appInstance.dbCtx),
            baselineSha,
            `DB mutated after 400 rejection on "${testCase.name}" (${mode})`,
          );
        }
      }

      // Genuine mid-transaction DB fault -> HTTP 500 + full rollback of ALL 16 tables
      await appInstance.dbCtx.execRaw(`
        CREATE OR REPLACE FUNCTION test_raise_mid_tx_fault() RETURNS trigger AS $$
        BEGIN
          IF NEW.text = '__TRIGGER_MID_TX_DB_FAULT__' THEN
            RAISE EXCEPTION 'Simulated mid-tx DB constraint fault';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_test_raise_mid_tx_fault
          BEFORE INSERT ON agent_messages
          FOR EACH ROW EXECUTE FUNCTION test_raise_mid_tx_fault();
      `);

      try {
        for (const mode of ['create_new', 'overwrite_existing'] as const) {
          const faultBundle = cloneBundle(validBundle);
          faultBundle.agentMessages[0].text = '__TRIGGER_MID_TX_DB_FAULT__';

          const faultRes = await fetch(`${origin}/api/projects/import`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              bundle: faultBundle,
              mode,
              ...(mode === 'overwrite_existing' ? { targetProjectId: targetProj.project.id } : {}),
            }),
          });
          assert.equal(faultRes.status, 500, `Expected HTTP 500 on mid-tx fault (${mode})`);
          const faultJson = (await faultRes.json()) as { errorCode: string };
          assert.equal(faultJson.errorCode, 'INTERNAL_SERVER_ERROR');
          assert.equal(
            await compute16TableDbSha256(appInstance.dbCtx),
            baselineSha,
            `Mid-tx DB fault (${mode}) must roll back all 16 tables completely`,
          );
        }
      } finally {
        await appInstance.dbCtx.execRaw(`
          DROP TRIGGER IF EXISTS trg_test_raise_mid_tx_fault ON agent_messages;
          DROP FUNCTION IF EXISTS test_raise_mid_tx_fault();
        `);
      }
    } finally {
      await closeServer();
      await appInstance.close();
    }
  });

  it('R2-03 & legacy compatibility: supports 1,600,000-char & 6,000,000-byte synthesis artifacts without bloat, imports >10 MiB payloads under 50 MiB, returns 413 PAYLOAD_TOO_LARGE above 50 MiB, and ignores legacy workspace/workspaceSnapshot fields cleanly', async () => {
    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
    });
    const { origin, closeServer } = await startTestServer(appInstance);
    const db = appInstance.dbCtx.db;

    try {
      // 1. 1,600,000-char synthesis artifact round-trip
      const proj16 = await createBlankProject(db, { title: 'Large Synthesis 1.6M' });
      const md16Prefix = '# Large 1.6M Synthesis\n';
      const md16 = `${md16Prefix}${'A'.repeat(1_600_000 - md16Prefix.length)}`;
      assert.equal(md16.length, 1_600_000);
      await db.insert(schema.artifacts).values({
        id: 'ART-16M-V1',
        projectId: proj16.project.id,
        kind: 'framework',
        versionNo: 1,
        title: '1.6M Char Report',
        subtitle: 'Round-trip parity check',
        generatedAtVersion: 1,
        groundedNodeCount: 0,
        groundedEdgeCount: 0,
        sectionsJson: [],
        evidenceGapsJson: [],
        markdownContent: md16,
      });

      const exp16Res = await fetch(`${origin}/api/projects/${proj16.project.id}/export`);
      assert.equal(exp16Res.status, 200);
      const exp16Text = await exp16Res.text();
      assert.ok(
        Buffer.byteLength(exp16Text, 'utf8') < 1_900_000,
        `Expected non-bloated 1.6M export (<1.9MB), got ${Buffer.byteLength(exp16Text, 'utf8')} bytes`,
      );
      const bundle16 = JSON.parse(exp16Text) as ProjectExportBundle;
      assert.equal('workspace' in bundle16, false);
      assert.equal('workspaceSnapshot' in bundle16, false);

      const imp16NewRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: bundle16, mode: 'create_new', title: 'Restored 1.6M Copy' }),
      });
      assert.equal(imp16NewRes.status, 201);
      const imp16New = (await imp16NewRes.json()) as ImportProjectResponse;
      assert.equal(imp16New.workspace.artifactHistory?.[0]?.markdownContent, md16);

      const overwriteTarget16 = await createBlankProject(db, { title: 'Overwrite 1.6M Target' });
      const imp16OwRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bundle: bundle16,
          mode: 'overwrite_existing',
          targetProjectId: overwriteTarget16.project.id,
        }),
      });
      assert.equal(imp16OwRes.status, 200);
      const imp16Ow = (await imp16OwRes.json()) as ImportProjectResponse;
      assert.equal(imp16Ow.workspace.artifactHistory?.[0]?.markdownContent, md16);

      // 2. 6,000,000-byte synthesis artifact round-trip
      const proj6m = await createBlankProject(db, { title: 'Large Synthesis 6M Bytes' });
      const md6mPrefix = '# 6MB Synthesis\n';
      const md6m = `${md6mPrefix}${'B'.repeat(6_000_000 - Buffer.byteLength(md6mPrefix, 'utf8'))}`;
      assert.equal(Buffer.byteLength(md6m, 'utf8'), 6_000_000);
      await db.insert(schema.artifacts).values({
        id: 'ART-6MB-V1',
        projectId: proj6m.project.id,
        kind: 'design',
        versionNo: 1,
        title: '6M Byte Report',
        subtitle: 'Zero bloat check',
        generatedAtVersion: 1,
        groundedNodeCount: 0,
        groundedEdgeCount: 0,
        sectionsJson: [],
        evidenceGapsJson: [],
        markdownContent: md6m,
      });

      const exp6mRes = await fetch(`${origin}/api/projects/${proj6m.project.id}/export`);
      assert.equal(exp6mRes.status, 200);
      const exp6mText = await exp6mRes.text();
      const exp6mBytes = Buffer.byteLength(exp6mText, 'utf8');
      assert.ok(
        exp6mBytes < 6_500_000,
        `Expected non-bloated 6MB export (<6.5MB), got ${exp6mBytes} bytes`,
      );
      const bundle6m = JSON.parse(exp6mText) as ProjectExportBundle;
      assert.equal('workspace' in bundle6m, false);
      assert.equal('workspaceSnapshot' in bundle6m, false);

      const imp6mNewRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: bundle6m, mode: 'create_new', title: 'Restored 6M Copy' }),
      });
      assert.equal(imp6mNewRes.status, 201);
      const imp6mNew = (await imp6mNewRes.json()) as ImportProjectResponse;
      assert.equal(imp6mNew.workspace.artifactHistory?.[0]?.markdownContent, md6m);

      const overwriteTarget6m = await createBlankProject(db, { title: 'Overwrite 6M Target' });
      const imp6mOwRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bundle: bundle6m,
          mode: 'overwrite_existing',
          targetProjectId: overwriteTarget6m.project.id,
        }),
      });
      assert.equal(imp6mOwRes.status, 200);
      const imp6mOw = (await imp6mOwRes.json()) as ImportProjectResponse;
      assert.equal(imp6mOw.workspace.artifactHistory?.[0]?.markdownContent, md6m);

      // 3. Verify > 10 MiB & <= 50 MiB import payload succeeds on POST /api/projects/import
      const proj12m = await createBlankProject(db, { title: '12MB Payload Route Check' });
      const md12m = 'C'.repeat(12 * 1024 * 1024);
      await db.insert(schema.artifacts).values({
        id: 'ART-12MB-V1',
        projectId: proj12m.project.id,
        kind: 'custom',
        versionNo: 1,
        title: '12MB Report',
        subtitle: 'Above default 10MB limit',
        generatedAtVersion: 1,
        groundedNodeCount: 0,
        groundedEdgeCount: 0,
        sectionsJson: [],
        evidenceGapsJson: [],
        markdownContent: md12m,
      });
      const bundle12m = (await (
        await fetch(`${origin}/api/projects/${proj12m.project.id}/export`)
      ).json()) as ProjectExportBundle;
      const imp12mRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: bundle12m, mode: 'create_new', title: 'Restored 12MB' }),
      });
      assert.equal(imp12mRes.status, 201);
      const imp12m = (await imp12mRes.json()) as ImportProjectResponse;
      assert.equal(imp12m.workspace.artifactHistory?.[0]?.markdownContent?.length, 12 * 1024 * 1024);

      // 4. Legacy bundle backward-compatibility (legacy workspace/workspaceSnapshot + whitespace-padded IDs)
      const legacyBundle = {
        ...cloneBundle(bundle16),
        sources: [
          {
            id: ' LEG-SRC-01 ',
            title: 'Legacy Source',
            filename: 'legacy.txt',
            modality: 'document',
            included: true,
            meta: '',
            summary: 'Legacy note',
            dateRecorded: '2026-06-15',
            segments: [{ id: ' LEG-SEG-01 ', locator: 'p.1', text: 'Legacy segment' }],
          },
        ],
        slices: [
          {
            id: ' LEG-SLC-01 ',
            sourceId: ' LEG-SRC-01 ',
            anchorId: ' LEG-SEG-01 ',
            method: 'text_span',
            locator: 'p.1',
            headline: 'Legacy slice',
            summary: 'Legacy slice summary',
            fields: [],
            signals: [],
            themes: [],
            boundary: '',
            focused: true,
          },
        ],
        workspace: { projectId: 'stale-legacy-project', sources: [], slices: [] },
        workspaceSnapshot: { projectId: 'stale-legacy-project', sources: [], slices: [] },
      };
      const legacyRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bundle: legacyBundle, mode: 'create_new', title: 'Legacy Restored' }),
      });
      assert.equal(legacyRes.status, 201);
      const legacyImported = (await legacyRes.json()) as ImportProjectResponse;
      assert.equal(legacyImported.project.title, 'Legacy Restored');
      assert.equal(legacyImported.workspace.sources.length, 1);
      assert.equal(legacyImported.workspace.slices.length, 1);
      assert.equal(
        legacyImported.workspace.slices[0]?.sourceId,
        legacyImported.workspace.sources[0]?.id,
      );

      // 5a. Inner bundle >50 MiB (exact 52,428,801 B) -> HTTP 413 PAYLOAD_TOO_LARGE with exact +1 B excess
      const innerOverPrefix = '{"bundle":{"formatVersion":"fieldnotes-project-export-v1","pad":"';
      const innerOverSuffix = '"}}';
      const innerPadBase = '{"formatVersion":"fieldnotes-project-export-v1","pad":""}';
      const innerPadChars =
        MAX_PROJECT_BACKUP_BYTES + 1 - Buffer.byteLength(innerPadBase, 'utf8');
      const innerOversizedPayload = `${innerOverPrefix}${'Z'.repeat(innerPadChars)}${innerOverSuffix}`;
      assert.equal(
        Buffer.byteLength(innerOversizedPayload, 'utf8') <= MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
        true,
      );
      const innerOverRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: innerOversizedPayload,
      });
      assert.equal(innerOverRes.status, 413);
      const innerOverJson = (await innerOverRes.json()) as {
        errorCode: string;
        code: string;
        maxBytes: number;
        limitBytes: number;
        limitMiB: number;
        actualBytes: number;
        excessBytes: number;
        error: string;
        message: string;
      };
      assert.equal(innerOverJson.errorCode, 'PAYLOAD_TOO_LARGE');
      assert.equal(innerOverJson.code, 'PAYLOAD_TOO_LARGE');
      assert.equal(innerOverJson.maxBytes, MAX_PROJECT_BACKUP_BYTES);
      assert.equal(innerOverJson.limitBytes, MAX_PROJECT_BACKUP_BYTES);
      assert.equal(innerOverJson.limitMiB, 50);
      assert.equal(innerOverJson.actualBytes, MAX_PROJECT_BACKUP_BYTES + 1);
      assert.equal(innerOverJson.excessBytes, 1);
      assert.ok(innerOverJson.message.includes('50 MiB'));
      assert.ok(innerOverJson.message.includes(String(MAX_PROJECT_BACKUP_BYTES)));
      assert.ok(innerOverJson.message.includes(String(MAX_PROJECT_BACKUP_BYTES + 1)));
      assert.ok(innerOverJson.message.includes('+1 B'));
      assert.equal(innerOverJson.error, innerOverJson.message);

      // 5b. HTTP request envelope > MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES -> HTTP 413 PAYLOAD_TOO_LARGE
      const envPrefix = '{"bundle":{"formatVersion":"fieldnotes-project-export-v1"},"pad":"';
      const envSuffix = '"}';
      const envPadLen =
        MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES +
        17 -
        Buffer.byteLength(`${envPrefix}${envSuffix}`, 'utf8');
      const envelopeOversizedPayload = `${envPrefix}${'W'.repeat(envPadLen)}${envSuffix}`;
      const expectedEnvelopeBytes = Buffer.byteLength(envelopeOversizedPayload, 'utf8');
      assert.equal(expectedEnvelopeBytes, MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES + 17);
      const envOverRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: envelopeOversizedPayload,
      });
      assert.equal(envOverRes.status, 413);
      const envOverJson = (await envOverRes.json()) as {
        errorCode: string;
        code: string;
        maxBytes: number;
        limitBytes: number;
        limitMiB: number;
        actualBytes: number;
        excessBytes: number;
        error: string;
        message: string;
      };
      assert.equal(envOverJson.errorCode, 'PAYLOAD_TOO_LARGE');
      assert.equal(envOverJson.code, 'PAYLOAD_TOO_LARGE');
      assert.equal(envOverJson.maxBytes, MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES);
      assert.equal(envOverJson.limitBytes, MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES);
      assert.equal(envOverJson.limitMiB, 50);
      assert.equal(envOverJson.actualBytes, expectedEnvelopeBytes);
      assert.equal(envOverJson.excessBytes, 17);
      assert.ok(envOverJson.message.includes('50 MiB + 64 KiB'));
      assert.ok(envOverJson.message.includes(String(MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES)));
      assert.ok(envOverJson.message.includes(String(expectedEnvelopeBytes)));
      assert.ok(envOverJson.message.includes('+17 B'));
      assert.equal(envOverJson.error, envOverJson.message);
    } finally {
      await closeServer();
      await appInstance.close();
    }
  });

  it('R3-01: allows exact 52,428,799 B and 52,428,800 B inner bundles wrapped in create_new and overwrite_existing with long targetProjectId and multibyte UTF-8, and rejects 52,428,801 B with excessBytes: 1', async () => {
    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
    });
    const { origin, closeServer } = await startTestServer(appInstance);
    const db = appInstance.dbCtx.db;

    const buildExactByteBundle = (
      baseBundle: ProjectExportBundle,
      targetBytes: number,
      utf8Prefix: string,
    ): { bundle: ProjectExportBundle; markdown: string } => {
      const cloned = cloneBundle(baseBundle) as ProjectExportBundle;
      assert.ok(cloned.artifacts.length > 0);
      cloned.artifacts[0]!.markdownContent = utf8Prefix;
      const baseBytes = Buffer.byteLength(JSON.stringify(cloned), 'utf8');
      const padBytes = targetBytes - baseBytes;
      assert.ok(padBytes >= 0, `Base bundle (${baseBytes} B) exceeds target ${targetBytes} B`);
      const markdown = `${utf8Prefix}${'A'.repeat(padBytes)}`;
      cloned.artifacts[0]!.markdownContent = markdown;
      assert.equal(Buffer.byteLength(JSON.stringify(cloned), 'utf8'), targetBytes);
      return { bundle: cloned, markdown };
    };

    try {
      const baseProj = await createBlankProject(db, { title: 'Boundary Base' });
      await db.insert(schema.artifacts).values({
        id: 'ART-BOUNDARY-V1',
        projectId: baseProj.project.id,
        kind: 'framework',
        versionNo: 1,
        title: 'Boundary Report',
        subtitle: 'Exact byte boundary check',
        generatedAtVersion: 1,
        groundedNodeCount: 0,
        groundedEdgeCount: 0,
        sectionsJson: [],
        evidenceGapsJson: [],
        markdownContent: '',
      });
      const baseBundle = (await (
        await fetch(`${origin}/api/projects/${baseProj.project.id}/export`)
      ).json()) as ProjectExportBundle;

      const longTargetProjectId = `proj-long-target-${'x'.repeat(128)}`;
      await createBlankProject(db, {
        id: longTargetProjectId,
        title: 'Long Target Overwrite Project',
      });

      const utf8Prefix = '边界校验-αβγ-🚀-';

      for (const exactBytes of [MAX_PROJECT_BACKUP_BYTES - 1, MAX_PROJECT_BACKUP_BYTES]) {
        const { bundle: exactBundle, markdown } = buildExactByteBundle(
          baseBundle,
          exactBytes,
          utf8Prefix,
        );

        const createPayload = JSON.stringify({
          bundle: exactBundle,
          mode: 'create_new',
          targetProjectId: longTargetProjectId,
          activate: true,
        });
        assert.ok(
          Buffer.byteLength(createPayload, 'utf8') > MAX_PROJECT_BACKUP_BYTES,
          'Wrapped envelope should exceed 50 MiB inner cap while remaining inside +64 KiB headroom',
        );
        assert.ok(
          Buffer.byteLength(createPayload, 'utf8') <= MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
        );

        const createRes = await fetch(`${origin}/api/projects/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: createPayload,
        });
        assert.equal(
          createRes.status,
          201,
          `Expected 201 for create_new at ${exactBytes} B, got ${createRes.status}`,
        );
        const created = (await createRes.json()) as ImportProjectResponse;
        assert.equal(created.workspace.artifactHistory?.[0]?.markdownContent, markdown);

        const overwritePayload = JSON.stringify({
          bundle: exactBundle,
          mode: 'overwrite_existing',
          targetProjectId: longTargetProjectId,
          activate: true,
        });
        assert.ok(
          Buffer.byteLength(overwritePayload, 'utf8') <= MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
        );

        const overwriteRes = await fetch(`${origin}/api/projects/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: overwritePayload,
        });
        assert.equal(
          overwriteRes.status,
          200,
          `Expected 200 for overwrite_existing at ${exactBytes} B, got ${overwriteRes.status}`,
        );
        const overwritten = (await overwriteRes.json()) as ImportProjectResponse;
        assert.equal(overwritten.project.id, longTargetProjectId);
        assert.equal(overwritten.workspace.artifactHistory?.[0]?.markdownContent, markdown);

        // Clean up created project to keep in-memory DB footprint compact across boundary iterations
        await fetch(`${origin}/api/projects/${created.project.id}`, { method: 'DELETE' });
      }

      // Exact +1 B over MAX_PROJECT_BACKUP_BYTES (52,428,801 B) wrapped in overwrite_existing -> 413
      const { bundle: plusOneBundle } = buildExactByteBundle(
        baseBundle,
        MAX_PROJECT_BACKUP_BYTES + 1,
        utf8Prefix,
      );
      const plusOnePayload = JSON.stringify({
        bundle: plusOneBundle,
        mode: 'overwrite_existing',
        targetProjectId: longTargetProjectId,
        activate: true,
      });
      assert.ok(
        Buffer.byteLength(plusOnePayload, 'utf8') <= MAX_PROJECT_BACKUP_IMPORT_REQUEST_BYTES,
      );
      const plusOneRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: plusOnePayload,
      });
      assert.equal(plusOneRes.status, 413);
      const plusOneJson = (await plusOneRes.json()) as {
        errorCode: string;
        code: string;
        maxBytes: number;
        limitBytes: number;
        limitMiB: number;
        actualBytes: number;
        excessBytes: number;
        error: string;
        message: string;
      };
      assert.equal(plusOneJson.errorCode, 'PAYLOAD_TOO_LARGE');
      assert.equal(plusOneJson.code, 'PAYLOAD_TOO_LARGE');
      assert.equal(plusOneJson.maxBytes, MAX_PROJECT_BACKUP_BYTES);
      assert.equal(plusOneJson.limitBytes, MAX_PROJECT_BACKUP_BYTES);
      assert.equal(plusOneJson.limitMiB, 50);
      assert.equal(plusOneJson.actualBytes, MAX_PROJECT_BACKUP_BYTES + 1);
      assert.equal(plusOneJson.excessBytes, 1);
      assert.ok(plusOneJson.message.includes('50 MiB'));
      assert.ok(plusOneJson.message.includes('+1 B'));
      assert.equal(plusOneJson.error, plusOneJson.message);
    } finally {
      await closeServer();
      await appInstance.close();
    }
  });

  it('R3-03: rebinds missing attachment blobs in place by sourceId without duplicating sources, preserving slices/anchors/mentions/relations, handling identical filenames, persisting across hydration/export, and returning 404 without creating sources', async () => {
    const tempBlobsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-r3-rebind-blobs-'));
    const appInstance = await createApp({
      inMemory: true,
      blobsDir: tempBlobsDir,
      enableFrontend: false,
      seedOnBoot: true,
      mode: 'api_only',
    });
    const { origin, closeServer } = await startTestServer(appInstance);
    const db = appInstance.dbCtx.db;

    const pngChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeBuf = Buffer.from(type, 'ascii');
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])), 0);
      return Buffer.concat([len, typeBuf, data, crcBuf]);
    };

    const buildDistinctPngBuffer = (seed: number): Buffer => {
      const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(4, 0);
      ihdr.writeUInt32BE(4, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const rawScanlines = Buffer.alloc(4 * (1 + 4 * 3), 0);
      for (let y = 0; y < 4; y++) {
        const rowStart = y * 13;
        rawScanlines[rowStart] = 0;
        for (let x = 0; x < 4; x++) {
          rawScanlines[rowStart + 1 + x * 3] = (seed * 41 + x * 17) & 0xff;
          rawScanlines[rowStart + 2 + x * 3] = (seed * 67 + y * 23) & 0xff;
          rawScanlines[rowStart + 3 + x * 3] = (seed * 101 + x + y) & 0xff;
        }
      }
      const idat = zlib.deflateSync(rawScanlines);
      return Buffer.concat([
        signature,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);
    };

    const countFilesRecursive = (dir: string): number => {
      if (!fs.existsSync(dir)) return 0;
      let count = 0;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          count += countFilesRecursive(full);
        } else if (entry.isFile()) {
          count += 1;
        }
      }
      return count;
    };

    try {
      // --- Part A: 1 missing-blob source with anchors, slices, mentions, and relations ---
      const singleProj = await createBlankProject(db, { title: 'Single Missing Blob Source' });
      const singlePid = singleProj.project.id;
      await db.insert(schema.ontologyEntityTypes).values({
        id: 'ET-R3-DEV',
        projectId: singlePid,
        name: 'Hardware',
        color: 'teal',
        sortOrder: 0,
      });
      await db.insert(schema.ontologyRelationTypes).values({
        id: 'RT-R3-OBS',
        projectId: singlePid,
        name: 'observed_in',
        label: 'Observed In',
        fromTypeId: 'ET-R3-DEV',
        toTypeId: 'ET-R3-DEV',
        sortOrder: 0,
      });
      await db.insert(schema.sources).values({
        id: 'SRC-R3-SINGLE',
        projectId: singlePid,
        title: 'Relay Enclosure Photo',
        filename: 'relay-photo.png',
        modality: 'image',
        mimeType: 'image/png',
        blobKey: 'blobs/relay-photo.png',
        hasBlob: true,
        sizeBytes: 512,
        mediaUrl: `/api/projects/${singlePid}/sources/SRC-R3-SINGLE/media`,
        imageUrl: `/api/projects/${singlePid}/sources/SRC-R3-SINGLE/media`,
        included: true,
        sortOrder: 0,
      });
      await db.insert(schema.sourceAnchors).values({
        id: 'ANC-R3-SINGLE-1',
        projectId: singlePid,
        sourceId: 'SRC-R3-SINGLE',
        anchorKind: 'image_region',
        locator: 'Region 1 · Relay Seal',
        bboxJson: { x: 10, y: 20, w: 30, h: 40 },
        rawText: 'Corroded gasket around relay housing.',
        sortOrder: 0,
      });
      await db.insert(schema.dataSlices).values({
        id: 'SLC-R3-SINGLE-1',
        projectId: singlePid,
        sourceId: 'SRC-R3-SINGLE',
        anchorId: 'ANC-R3-SINGLE-1',
        method: 'image_region',
        locator: 'Region 1 · Relay Seal',
        headline: 'Relay gasket corrosion',
        summary: 'Corroded gasket observed in photo.',
        regionId: 'ANC-R3-SINGLE-1',
        focused: true,
        sortOrder: 0,
      });
      await db.insert(schema.canonicalNodes).values([
        {
          id: 'NODE-R3-1',
          projectId: singlePid,
          canonicalName: 'Relay R-04',
          primaryTypeId: 'ET-R3-DEV',
          layoutX: 100,
          layoutY: 100,
        },
        {
          id: 'NODE-R3-2',
          projectId: singlePid,
          canonicalName: 'Gasket Seal',
          primaryTypeId: 'ET-R3-DEV',
          layoutX: 250,
          layoutY: 100,
        },
      ]);
      await db.insert(schema.entityMentions).values({
        id: 'M-R3-SINGLE-1',
        projectId: singlePid,
        canonicalNodeId: 'NODE-R3-1',
        canonicalName: 'Relay R-04',
        entityTypeId: 'ET-R3-DEV',
        sourceId: 'SRC-R3-SINGLE',
        sliceId: 'SLC-R3-SINGLE-1',
        anchorId: 'ANC-R3-SINGLE-1',
        regionId: 'ANC-R3-SINGLE-1',
        locator: 'Region 1 · Relay Seal',
        excerpt: 'Corroded gasket around relay housing.',
      });
      await db.insert(schema.relationTriples).values({
        id: 'REL-R3-SINGLE-1',
        projectId: singlePid,
        relationTypeId: 'RT-R3-OBS',
        fromNodeId: 'NODE-R3-1',
        toNodeId: 'NODE-R3-2',
        sourceIds: ['SRC-R3-SINGLE'],
        evidenceNote: 'Photo region evidence',
      });
      await db.insert(schema.tripleSlices).values({
        id: 'TS-R3-SINGLE-1',
        projectId: singlePid,
        tripleId: 'REL-R3-SINGLE-1',
        sliceId: 'SLC-R3-SINGLE-1',
        sourceId: 'SRC-R3-SINGLE',
        sortOrder: 0,
      });

      const singleBundle = (await (
        await fetch(`${origin}/api/projects/${singlePid}/export`)
      ).json()) as ProjectExportBundle;
      const singleImportRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bundle: singleBundle,
          mode: 'create_new',
          title: 'Restored Single Missing Blob',
          activate: true,
        }),
      });
      assert.equal(singleImportRes.status, 201);
      const singleImported = (await singleImportRes.json()) as ImportProjectResponse;
      const restoredSinglePid = singleImported.project.id;
      assert.equal(singleImported.workspace.sources.length, 1);
      assert.equal(singleImported.summary.missingBlobSourceCount, 1);
      const singleMissingSource = singleImported.workspace.sources[0]!;
      assert.equal(singleMissingSource.hasBlob, false);
      assert.equal(singleMissingSource.missingOriginalBlob, true);

      // 404 guards BEFORE writing anything: non-existent projectId and non-existent sourceId
      const filesBefore404 = countFilesRecursive(tempBlobsDir);
      const sourceRowsBefore404 = await db.select({ id: schema.sources.id }).from(schema.sources);

      const errPng = buildDistinctPngBuffer(99);
      const fdMissingProj = new FormData();
      fdMissingProj.append(
        'file',
        new Blob([new Uint8Array(errPng)], { type: 'image/png' }),
        'relay-photo.png',
      );
      const resMissingProj = await fetch(
        `${origin}/api/projects/proj-non-existent/sources/${singleMissingSource.id}/rebind-blob`,
        { method: 'POST', body: fdMissingProj },
      );
      assert.equal(resMissingProj.status, 404);
      const missingProjJson = (await resMissingProj.json()) as { errorCode: string };
      assert.equal(missingProjJson.errorCode, 'PROJECT_NOT_FOUND');

      const fdMissingSrc = new FormData();
      fdMissingSrc.append(
        'file',
        new Blob([new Uint8Array(errPng)], { type: 'image/png' }),
        'relay-photo.png',
      );
      const resMissingSrc = await fetch(
        `${origin}/api/projects/${restoredSinglePid}/sources/src-non-existent/rebind-blob`,
        { method: 'POST', body: fdMissingSrc },
      );
      assert.equal(resMissingSrc.status, 404);
      const missingSrcJson = (await resMissingSrc.json()) as { errorCode: string };
      assert.equal(missingSrcJson.errorCode, 'SOURCE_NOT_FOUND');

      assert.equal(
        countFilesRecursive(tempBlobsDir),
        filesBefore404,
        '404 rebind must write zero blobs',
      );
      assert.equal(
        (await db.select({ id: schema.sources.id }).from(schema.sources)).length,
        sourceRowsBefore404.length,
        '404 rebind must create zero sources',
      );

      // Upload validation guards on rebind-blob (MISSING_FILE / EMPTY_FILE / INVALID_MEDIA)
      const resNoFile = await fetch(
        `${origin}/api/projects/${restoredSinglePid}/sources/${singleMissingSource.id}/rebind-blob`,
        { method: 'POST', body: new FormData() },
      );
      assert.equal(resNoFile.status, 400);
      assert.equal(((await resNoFile.json()) as { errorCode: string }).errorCode, 'MISSING_FILE');

      const fdEmpty = new FormData();
      fdEmpty.append('file', new Blob([], { type: 'image/png' }), 'empty.png');
      const resEmpty = await fetch(
        `${origin}/api/projects/${restoredSinglePid}/sources/${singleMissingSource.id}/rebind-blob`,
        { method: 'POST', body: fdEmpty },
      );
      assert.equal(resEmpty.status, 400);
      assert.equal(((await resEmpty.json()) as { errorCode: string }).errorCode, 'EMPTY_FILE');

      const fdBadPng = new FormData();
      fdBadPng.append(
        'file',
        new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])], {
          type: 'image/png',
        }),
        'broken.png',
      );
      const resBadPng = await fetch(
        `${origin}/api/projects/${restoredSinglePid}/sources/${singleMissingSource.id}/rebind-blob`,
        { method: 'POST', body: fdBadPng },
      );
      assert.equal(resBadPng.status, 422);
      assert.equal(((await resBadPng.json()) as { errorCode: string }).errorCode, 'INVALID_MEDIA');

      // Successful in-place rebind on restored single-source project
      const singlePngBytes = buildDistinctPngBuffer(1);
      const fdSingle = new FormData();
      fdSingle.append(
        'file',
        new Blob([new Uint8Array(singlePngBytes)], { type: 'image/png' }),
        'relay-photo.png',
      );
      const rebindSingleRes = await fetch(
        `${origin}/api/projects/${restoredSinglePid}/sources/${singleMissingSource.id}/rebind-blob`,
        { method: 'POST', body: fdSingle },
      );
      assert.equal(rebindSingleRes.status, 200);
      const rebindSingle = (await rebindSingleRes.json()) as RebindSourceBlobResponse;
      assert.equal(rebindSingle.ok, true);
      assert.equal(rebindSingle.projectId, restoredSinglePid);
      assert.equal(rebindSingle.sourceId, singleMissingSource.id);
      assert.equal(rebindSingle.workspace.sources.length, 1);
      assert.equal(rebindSingle.source.id, singleMissingSource.id);
      assert.equal(rebindSingle.source.hasBlob, true);
      assert.equal(rebindSingle.source.missingOriginalBlob, false);
      assert.equal(
        rebindSingle.source.mediaUrl,
        `/api/projects/${encodeURIComponent(restoredSinglePid)}/sources/${encodeURIComponent(singleMissingSource.id)}/media`,
      );
      assert.equal(rebindSingle.source.imageUrl, rebindSingle.source.mediaUrl);
      assert.deepEqual(rebindSingle.missingBlobSources, []);
      assert.equal(rebindSingle.missingBlobSourceCount, 0);

      // Slices, anchors (regions), mentions, and relations remain intact and attached to exact sourceId
      assert.equal(rebindSingle.source.regions?.length, 1);
      assert.equal(rebindSingle.workspace.slices.length, 1);
      assert.equal(rebindSingle.workspace.slices[0]?.sourceId, singleMissingSource.id);
      assert.equal(rebindSingle.workspace.mentions.length, 1);
      assert.equal(rebindSingle.workspace.mentions[0]?.sourceId, singleMissingSource.id);
      assert.equal(rebindSingle.workspace.relations.length, 1);
      assert.deepEqual(rebindSingle.workspace.relations[0]?.sourceIds, [singleMissingSource.id]);

      // GET /media streams exact uploaded bytes with 200
      const mediaSingleRes = await fetch(
        `${origin}/api/projects/${restoredSinglePid}/sources/${singleMissingSource.id}/media`,
      );
      assert.equal(mediaSingleRes.status, 200);
      const mediaSingleBuf = Buffer.from(await mediaSingleRes.arrayBuffer());
      assert.equal(Buffer.compare(mediaSingleBuf, singlePngBytes), 0);

      // Persists across fresh hydrateWorkspaceState, GET /workspace, and GET /export
      const freshHydrated = await hydrateWorkspaceState(db, restoredSinglePid);
      assert.equal(freshHydrated.sources.length, 1);
      assert.equal(freshHydrated.sources[0]?.hasBlob, true);
      assert.equal(freshHydrated.sources[0]?.missingOriginalBlob, false);

      const getWsRes = await fetch(`${origin}/api/projects/${restoredSinglePid}/workspace`);
      assert.equal(getWsRes.status, 200);
      const getWsJson = (await getWsRes.json()) as { workspace: ImportProjectResponse['workspace'] };
      assert.equal(getWsJson.workspace.sources[0]?.hasBlob, true);
      assert.equal(getWsJson.workspace.sources[0]?.missingOriginalBlob, false);

      const reExportSingleRes = await fetch(`${origin}/api/projects/${restoredSinglePid}/export`);
      assert.equal(reExportSingleRes.status, 200);
      const reExportSingle = (await reExportSingleRes.json()) as ProjectExportBundle;
      assert.equal(reExportSingle.project.uiState.missingBlobSourceIds, undefined);
      assert.equal(reExportSingle.sources[0]?.hasBlob, true);
      assert.equal(reExportSingle.sources[0]?.missingOriginalBlob, false);
      assert.ok(reExportSingle.sources[0]?.blobKey);

      // --- Part B: 2 missing-blob sources sharing identical filename "test.png" ---
      const dupProj = await createBlankProject(db, { title: 'Duplicate Filename Missing Blobs' });
      const dupPid = dupProj.project.id;
      await db.insert(schema.sources).values([
        {
          id: 'SRC-DUP-A',
          projectId: dupPid,
          title: 'Alley Photo Alpha',
          filename: 'test.png',
          modality: 'image',
          mimeType: 'image/png',
          blobKey: 'blobs/test-alpha.png',
          hasBlob: true,
          mediaUrl: `/api/projects/${dupPid}/sources/SRC-DUP-A/media`,
          imageUrl: `/api/projects/${dupPid}/sources/SRC-DUP-A/media`,
          included: true,
          sortOrder: 0,
        },
        {
          id: 'SRC-DUP-B',
          projectId: dupPid,
          title: 'Alley Photo Beta',
          filename: 'test.png',
          modality: 'image',
          mimeType: 'image/png',
          blobKey: 'blobs/test-beta.png',
          hasBlob: true,
          mediaUrl: `/api/projects/${dupPid}/sources/SRC-DUP-B/media`,
          imageUrl: `/api/projects/${dupPid}/sources/SRC-DUP-B/media`,
          included: true,
          sortOrder: 1,
        },
      ]);
      await db.insert(schema.sourceAnchors).values([
        {
          id: 'ANC-DUP-A',
          projectId: dupPid,
          sourceId: 'SRC-DUP-A',
          anchorKind: 'image_region',
          locator: 'Alpha Region',
          bboxJson: { x: 5, y: 5, w: 20, h: 20 },
          rawText: 'Alpha capture.',
          sortOrder: 0,
        },
        {
          id: 'ANC-DUP-B',
          projectId: dupPid,
          sourceId: 'SRC-DUP-B',
          anchorKind: 'image_region',
          locator: 'Beta Region',
          bboxJson: { x: 50, y: 50, w: 25, h: 25 },
          rawText: 'Beta capture.',
          sortOrder: 1,
        },
      ]);
      await db.insert(schema.dataSlices).values([
        {
          id: 'SLC-DUP-A',
          projectId: dupPid,
          sourceId: 'SRC-DUP-A',
          anchorId: 'ANC-DUP-A',
          method: 'image_region',
          locator: 'Alpha Region',
          headline: 'Alpha Slice',
          summary: 'Alpha summary',
          regionId: 'ANC-DUP-A',
          focused: true,
          sortOrder: 0,
        },
        {
          id: 'SLC-DUP-B',
          projectId: dupPid,
          sourceId: 'SRC-DUP-B',
          anchorId: 'ANC-DUP-B',
          method: 'image_region',
          locator: 'Beta Region',
          headline: 'Beta Slice',
          summary: 'Beta summary',
          regionId: 'ANC-DUP-B',
          focused: true,
          sortOrder: 1,
        },
      ]);

      const dupBundle = (await (
        await fetch(`${origin}/api/projects/${dupPid}/export`)
      ).json()) as ProjectExportBundle;
      const dupImportRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bundle: dupBundle,
          mode: 'create_new',
          title: 'Restored Duplicate Filenames',
          activate: true,
        }),
      });
      assert.equal(dupImportRes.status, 201);
      const dupImported = (await dupImportRes.json()) as ImportProjectResponse;
      const restoredDupPid = dupImported.project.id;
      assert.equal(dupImported.workspace.sources.length, 2);
      assert.equal(dupImported.summary.missingBlobSourceCount, 2);
      const srcAlpha = dupImported.workspace.sources.find((s) => s.title === 'Alley Photo Alpha')!;
      const srcBeta = dupImported.workspace.sources.find((s) => s.title === 'Alley Photo Beta')!;
      assert.ok(srcAlpha && srcBeta);
      assert.notEqual(srcAlpha.id, srcBeta.id);
      assert.equal(srcAlpha.filename, 'test.png');
      assert.equal(srcBeta.filename, 'test.png');

      // Rebind ONLY srcAlpha first
      const pngAlpha = buildDistinctPngBuffer(11);
      const fdAlpha = new FormData();
      fdAlpha.append('file', new Blob([new Uint8Array(pngAlpha)], { type: 'image/png' }), 'test.png');
      const rebindAlphaRes = await fetch(
        `${origin}/api/projects/${restoredDupPid}/sources/${srcAlpha.id}/rebind-blob`,
        { method: 'POST', body: fdAlpha },
      );
      assert.equal(rebindAlphaRes.status, 200);
      const rebindAlpha = (await rebindAlphaRes.json()) as RebindSourceBlobResponse;
      assert.equal(rebindAlpha.workspace.sources.length, 2);
      assert.equal(rebindAlpha.missingBlobSourceCount, 1);
      assert.deepEqual(
        rebindAlpha.missingBlobSources.map((m: MissingBlobSourceInfo) => m.sourceId),
        [srcBeta.id],
      );
      const alphaAfter1 = rebindAlpha.workspace.sources.find((s) => s.id === srcAlpha.id)!;
      const betaAfter1 = rebindAlpha.workspace.sources.find((s) => s.id === srcBeta.id)!;
      assert.equal(alphaAfter1.hasBlob, true);
      assert.equal(alphaAfter1.missingOriginalBlob, false);
      assert.equal(betaAfter1.hasBlob, false);
      assert.equal(betaAfter1.missingOriginalBlob, true);

      // Verify srcBeta still returns 404 on /media while srcAlpha serves pngAlpha
      const betaMediaBefore = await fetch(
        `${origin}/api/projects/${restoredDupPid}/sources/${srcBeta.id}/media`,
      );
      assert.equal(betaMediaBefore.status, 404);
      const alphaMedia1 = await fetch(
        `${origin}/api/projects/${restoredDupPid}/sources/${srcAlpha.id}/media`,
      );
      assert.equal(alphaMedia1.status, 200);
      assert.equal(Buffer.compare(Buffer.from(await alphaMedia1.arrayBuffer()), pngAlpha), 0);

      // Export mid-way -> missingBlobSourceIds contains ONLY [srcBeta.id]
      const midExport = (await (
        await fetch(`${origin}/api/projects/${restoredDupPid}/export`)
      ).json()) as ProjectExportBundle;
      assert.deepEqual(midExport.project.uiState.missingBlobSourceIds, [srcBeta.id]);

      // Rebind srcBeta with distinct pngBeta (also named test.png)
      const pngBeta = buildDistinctPngBuffer(22);
      const fdBeta = new FormData();
      fdBeta.append('file', new Blob([new Uint8Array(pngBeta)], { type: 'image/png' }), 'test.png');
      const rebindBetaRes = await fetch(
        `${origin}/api/projects/${restoredDupPid}/sources/${srcBeta.id}/rebind-blob`,
        { method: 'POST', body: fdBeta },
      );
      assert.equal(rebindBetaRes.status, 200);
      const rebindBeta = (await rebindBetaRes.json()) as RebindSourceBlobResponse;
      assert.equal(rebindBeta.workspace.sources.length, 2);
      assert.equal(rebindBeta.missingBlobSourceCount, 0);
      assert.deepEqual(rebindBeta.missingBlobSources, []);
      assert.equal(rebindBeta.workspace.slices.length, 2);

      // Verify each source serves its own exact bytes with zero cross-contamination
      const alphaMedia2 = await fetch(
        `${origin}/api/projects/${restoredDupPid}/sources/${srcAlpha.id}/media`,
      );
      assert.equal(alphaMedia2.status, 200);
      assert.equal(Buffer.compare(Buffer.from(await alphaMedia2.arrayBuffer()), pngAlpha), 0);

      const betaMedia2 = await fetch(
        `${origin}/api/projects/${restoredDupPid}/sources/${srcBeta.id}/media`,
      );
      assert.equal(betaMedia2.status, 200);
      assert.equal(Buffer.compare(Buffer.from(await betaMedia2.arrayBuffer()), pngBeta), 0);

      // Re-rebind srcAlpha with pngAlpha2 -> old blobKey deleted and new bytes served
      const oldAlphaBlobKey = alphaAfter1.blobKey!;
      assert.ok(oldAlphaBlobKey);
      const pngAlpha2 = buildDistinctPngBuffer(33);
      const fdAlpha2 = new FormData();
      fdAlpha2.append('file', new Blob([new Uint8Array(pngAlpha2)], { type: 'image/png' }), 'test.png');
      const rebindAlpha2Res = await fetch(
        `${origin}/api/projects/${restoredDupPid}/sources/${srcAlpha.id}/rebind-blob`,
        { method: 'POST', body: fdAlpha2 },
      );
      assert.equal(rebindAlpha2Res.status, 200);
      await assert.rejects(
        () => appInstance.blobStorage.readBlobBuffer(restoredDupPid, oldAlphaBlobKey),
        BlobNotFoundError,
      );
      const alphaMedia3 = await fetch(
        `${origin}/api/projects/${restoredDupPid}/sources/${srcAlpha.id}/media`,
      );
      assert.equal(alphaMedia3.status, 200);
      assert.equal(Buffer.compare(Buffer.from(await alphaMedia3.arrayBuffer()), pngAlpha2), 0);

      // Final export clears missingBlobSourceIds completely
      const finalExport = (await (
        await fetch(`${origin}/api/projects/${restoredDupPid}/export`)
      ).json()) as ProjectExportBundle;
      assert.equal(finalExport.project.uiState.missingBlobSourceIds, undefined);
      assert.equal(finalExport.sources.every((s) => s.hasBlob && !s.missingOriginalBlob), true);
    } finally {
      await closeServer();
      await appInstance.close();
      fs.rmSync(tempBlobsDir, { recursive: true, force: true });
    }
  });

  it('R4-01: enforces strict media-type compatibility & magic-byte validation in rebind-blob and rebindSourceBlobInDb across image, pdf, audio, video, and text sources', async () => {
    assert.equal(
      classifySourceMediaFamily({ modality: 'image', mimeType: 'image/png', filename: 'a.png' }),
      'image',
    );
    assert.equal(
      classifySourceMediaFamily({
        modality: 'document',
        mimeType: 'application/pdf; charset=binary',
        filename: 'doc.bin',
      }),
      'pdf',
    );
    assert.equal(
      classifySourceMediaFamily({ modality: 'document', mimeType: null, filename: 'Field.PDF' }),
      'pdf',
    );
    assert.equal(
      classifySourceMediaFamily({
        modality: 'document',
        mimeType: 'text/plain; charset=utf-8',
        filename: 'note.txt',
      }),
      'text',
    );
    assert.equal(
      classifySourceMediaFamily({ modality: 'audio', mimeType: 'audio/wav', filename: 'a.wav' }),
      'audio',
    );
    assert.equal(
      classifySourceMediaFamily({ modality: 'video', mimeType: 'video/mp4', filename: 'v.mp4' }),
      'video',
    );

    assert.equal(
      classifyUploadedMediaFamily({ mimeType: 'application/pdf', filename: 'x.bin' }),
      'pdf',
    );
    assert.equal(
      classifyUploadedMediaFamily({ mimeType: 'text/plain', filename: 'x.PDF' }),
      'pdf',
    );
    assert.equal(
      classifyUploadedMediaFamily({ mimeType: 'image/webp', filename: 'x.webp' }),
      'image',
    );
    assert.equal(
      classifyUploadedMediaFamily({ mimeType: 'audio/mpeg', filename: 'x.mp3' }),
      'audio',
    );
    assert.equal(
      classifyUploadedMediaFamily({ mimeType: 'video/webm', filename: 'x.webm' }),
      'video',
    );
    assert.equal(
      classifyUploadedMediaFamily({ mimeType: 'text/markdown; charset=utf-8', filename: 'x.md' }),
      'text',
    );
    assert.equal(
      classifyUploadedMediaFamily({ mimeType: 'application/octet-stream', filename: 'x.bin' }),
      null,
    );

    const tempBlobsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-r4-rebind-strict-'));
    const appInstance = await createApp({
      inMemory: true,
      blobsDir: tempBlobsDir,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
    });
    const { origin, closeServer } = await startTestServer(appInstance);
    const db = appInstance.dbCtx.db;

    const pngChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeBuf = Buffer.from(type, 'ascii');
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])), 0);
      return Buffer.concat([len, typeBuf, data, crcBuf]);
    };
    const validPng = (() => {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(2, 0);
      ihdr.writeUInt32BE(2, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const scan = Buffer.alloc(2 * (1 + 2 * 3), 0x22);
      scan[0] = 0;
      scan[7] = 0;
      return Buffer.concat([
        sig,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(scan)),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);
    })();
    const validJpg = Buffer.from(
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAQABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDyLRPDH3fk/SvQdE8Mfd+T9K7HQ/DH3fk/SuvtNG2YihX5ujMO3sPeuqpmVDLKHt6706Lq32RPC/Ejm4pM/9k=',
      'base64',
    );
    const validWebp = Buffer.from(
      'UklGRmwAAABXRUJQVlA4IGAAAAAQAgCdASoQABAAAUAmJbACdLoAAwgqfgYAAP7+klMtyw3lntB3fKAa6CtLJIlndgpE5frO6/Kwj6jPhqcGF//i53ksi4fv/3uFtD4C/zu0/8jTHQX/z8c9pg9PKD3AAAA=',
      'base64',
    );
    const validGif = Buffer.from(
      'R0lGODdhEAAQAIYAAAAAADMAAAAzAMyZAP+ZAJnMAMzMAP/MAJn/AAAAMzMAM2YAMwAzMzMzM2YzMwBmMzNmM/+ZM8zMM//MM5n/M8z/M///M2YAZpkAZjMzZmYzZpkzZgBmZjNmZmZmZgCZZjOZZswAmf8AmWYzmZkzmcwzmf8zmTNmmWZmmZlmmQCZmTOZmWaZmQDMmTPMmQD/mcwzzP8zzJlmzMxmzP9mzGaZzJmZzMyZzDPMzGbMzJnMzAD/zDP/zGb/zMxm//9m/5mZ/8yZ/2bM/5nM/2b//5n//wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACwAAAAAEAAQAEAI6QABAAigQMGCBRcwKMQQoqGIDxxArDjBggUKGzZk3Ljh48YPBgwaZBipQQOJkyRKwIARo0ULFzBzyMwxpKYBAxImCAjZoIEGBxo2oCxRIoaIBxw6KPWAAkWKpzOizvjxQYXEFStq1MBoA8iNIAMIuHTBw4VMIUKGFMApQYIFAAkKFryAUGHDhiZA9vRZcoRQoipjPGAAoUMGDx5GOCWRYgaMGTQ4PFDa4URTpzJkRP3h48MHiSAqstiKMYhpAh9aYHVRg0UOjDpMG4hwYCyO2zKH6FArAeeEFzt44ODRgwiRIggQUKjA3EJAADs=',
      'base64',
    );
    const validBmp = Buffer.from(
      'Qk02AwAAAAAAADYAAAAoAAAAEAAAABAAAAABABgAAAAAAAADAADEDgAAxA4AAAAAAAAAAAAApfAAsPAQu/AgxvAw0fBA3PBQ5/Bg8vBw/fCACPCQE/CgHvCwKfDANPDQP/DgSvDwmuAApeAQsOAgu+AwxuBA0eBQ3OBg5+Bw8uCA/eCQCOCgE+CwHuDAKeDQNODgP+Dwj9AAmtAQpdAgsNAwu9BAxtBQ0dBg3NBw59CA8tCQ/dCgCNCwE9DAHtDQKdDgNNDwhMAAj8AQmsAgpcAwsMBAu8BQxsBg0cBw3MCA58CQ8sCg/cCwCMDAE8DQHsDgKcDwebAAhLAQj7AgmrAwpbBAsLBQu7BgxrBw0bCA3LCQ57Cg8rCw/bDACLDQE7DgHrDwbqAAeaAQhKAgj6AwmqBApaBQsKBgu6BwxqCA0aCQ3KCg56Cw8qDA/aDQCKDgE6DwY5AAbpAQeZAghJAwj5BAmpBQpZBgsJBwu5CAxpCQ0ZCg3JCw55DA8pDQ/ZDgCJDwWIAAY4AQboAgeYAwhIBAj4BQmoBgpYBwsICAu4CQxoCg0YCw3IDA54DQ8oDg/YDwTXAAWHAQY3AgbnAweXBAhHBQj3BgmnBwpXCAsHCQu3CgxnCw0XDA3HDQ53Dg8nDwQmAATWAQWGAgY2AwbmBAeWBQhGBgj2BwmmCApWCQsGCgu2CwxmDA0WDQ3GDg52DwN1AAQlAQTVAgWFAwY1BAblBQeVBghFBwj1CAmlCQpVCgsFCwu1DAxlDQ0VDg3FDwLEAAN0AQQkAgTUAwWEBAY0BQbkBgeUBwhECAj0CQmkCgpUCwsEDAu0DQxkDg0UDwITAALDAQNzAgQjAwTTBAWDBQYzBgbjBweTCAhDCQjzCgmjCwpTDAsDDQuzDgxjDwFiAAISAQLCAgNyAwQiBATSBQWCBgYyBwbiCAeSCQhCCgjyCwmiDApSDQsCDguyDwCxAAFhAQIRAgLBAwNxBAQhBQTRBgWBBwYxCAbhCQeRCghBCwjxDAmhDQpRDgsBDwAAAACwAQFgAgIQAwLABANwBQQgBgTQBwWACAYwCQbgCgeQCwhADAjwDQmgDgpQDw',
      'base64',
    );
    const validPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');
    const validWav = (() => {
      const dataBytes = 32;
      const b = Buffer.alloc(44 + dataBytes, 0);
      b.write('RIFF', 0, 'ascii');
      b.writeUInt32LE(36 + dataBytes, 4);
      b.write('WAVEfmt ', 8, 'ascii');
      b.writeUInt32LE(16, 16);
      b.writeUInt16LE(1, 20);
      b.writeUInt16LE(1, 22);
      b.writeUInt32LE(16000, 24);
      b.writeUInt32LE(32000, 28);
      b.writeUInt16LE(2, 32);
      b.writeUInt16LE(16, 34);
      b.write('data', 36, 'ascii');
      b.writeUInt32LE(dataBytes, 40);
      return b;
    })();
    const validMp4 = Buffer.from(
      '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',
      'base64',
    );
    const validTxt = Buffer.from('Field note transcript line 1\n', 'utf8');
    const validMd = Buffer.from('# Field Note\n\nVerified markdown content.\n', 'utf8');

    const countFilesRecursive = (dir: string): number => {
      if (!fs.existsSync(dir)) return 0;
      let count = 0;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) count += countFilesRecursive(full);
        else if (entry.isFile()) count += 1;
      }
      return count;
    };

    try {
      const seedProj = await createBlankProject(db, { title: 'R4-01 All Families Seed' });
      const seedPid = seedProj.project.id;
      await db.insert(schema.ontologyEntityTypes).values({
        id: 'ET-R4-DEV',
        projectId: seedPid,
        name: 'Asset',
        color: 'teal',
        sortOrder: 0,
      });
      await db.insert(schema.ontologyRelationTypes).values({
        id: 'RT-R4-REL',
        projectId: seedPid,
        name: 'documented_in',
        label: 'Documented In',
        fromTypeId: 'ET-R4-DEV',
        toTypeId: 'ET-R4-DEV',
        sortOrder: 0,
      });

      await db.insert(schema.sources).values([
        {
          id: 'SRC-R4-IMG',
          projectId: seedPid,
          title: 'Relay Enclosure Photo',
          filename: 'relay.png',
          modality: 'image',
          mimeType: 'image/png',
          blobKey: 'blobs/relay.png',
          hasBlob: true,
          sizeBytes: validPng.byteLength,
          mediaUrl: `/api/projects/${seedPid}/sources/SRC-R4-IMG/media`,
          imageUrl: `/api/projects/${seedPid}/sources/SRC-R4-IMG/media`,
          included: true,
          sortOrder: 0,
        },
        {
          id: 'SRC-R4-PDF',
          projectId: seedPid,
          title: 'Inspection Dossier',
          filename: 'dossier.pdf',
          modality: 'document',
          mimeType: 'application/pdf',
          blobKey: 'blobs/dossier.pdf',
          hasBlob: true,
          sizeBytes: validPdf.byteLength,
          mediaUrl: `/api/projects/${seedPid}/sources/SRC-R4-PDF/media`,
          included: true,
          sortOrder: 1,
        },
        {
          id: 'SRC-R4-AUD',
          projectId: seedPid,
          title: 'Alley Recording',
          filename: 'recording.wav',
          modality: 'audio',
          mimeType: 'audio/wav',
          blobKey: 'blobs/recording.wav',
          hasBlob: true,
          sizeBytes: validWav.byteLength,
          mediaUrl: `/api/projects/${seedPid}/sources/SRC-R4-AUD/media`,
          included: true,
          sortOrder: 2,
        },
        {
          id: 'SRC-R4-VID',
          projectId: seedPid,
          title: 'Walkthrough Clip',
          filename: 'walkthrough.mp4',
          modality: 'video',
          mimeType: 'video/mp4',
          blobKey: 'blobs/walkthrough.mp4',
          hasBlob: true,
          sizeBytes: validMp4.byteLength,
          mediaUrl: `/api/projects/${seedPid}/sources/SRC-R4-VID/media`,
          included: true,
          sortOrder: 3,
        },
        {
          id: 'SRC-R4-TXT',
          projectId: seedPid,
          title: 'Plaintext Field Log',
          filename: 'field-log.txt',
          modality: 'document',
          mimeType: 'text/plain',
          blobKey: 'blobs/field-log.txt',
          hasBlob: true,
          sizeBytes: validTxt.byteLength,
          mediaUrl: `/api/projects/${seedPid}/sources/SRC-R4-TXT/media`,
          included: true,
          sortOrder: 4,
        },
      ]);

      await db.insert(schema.sourceAnchors).values({
        id: 'ANC-R4-IMG-1',
        projectId: seedPid,
        sourceId: 'SRC-R4-IMG',
        anchorKind: 'image_region',
        locator: 'Region 1 · Seal',
        bboxJson: { x: 10, y: 15, w: 30, h: 25 },
        rawText: 'Seal oxidation visible',
        sortOrder: 0,
      });
      await db.insert(schema.dataSlices).values({
        id: 'SLC-R4-IMG-1',
        projectId: seedPid,
        sourceId: 'SRC-R4-IMG',
        anchorId: 'ANC-R4-IMG-1',
        method: 'image_region',
        locator: 'Region 1 · Seal',
        headline: 'Oxidation on seal',
        summary: 'Seal oxidation observed in relay enclosure.',
        regionId: 'ANC-R4-IMG-1',
        focused: true,
        sortOrder: 0,
      });
      await db.insert(schema.canonicalNodes).values([
        {
          id: 'NODE-R4-1',
          projectId: seedPid,
          canonicalName: 'Relay Box',
          primaryTypeId: 'ET-R4-DEV',
          layoutX: 100,
          layoutY: 100,
        },
        {
          id: 'NODE-R4-2',
          projectId: seedPid,
          canonicalName: 'Seal Gasket',
          primaryTypeId: 'ET-R4-DEV',
          layoutX: 250,
          layoutY: 100,
        },
      ]);
      await db.insert(schema.entityMentions).values({
        id: 'M-R4-IMG-1',
        projectId: seedPid,
        canonicalNodeId: 'NODE-R4-1',
        canonicalName: 'Relay Box',
        entityTypeId: 'ET-R4-DEV',
        sourceId: 'SRC-R4-IMG',
        sliceId: 'SLC-R4-IMG-1',
        anchorId: 'ANC-R4-IMG-1',
        regionId: 'ANC-R4-IMG-1',
        locator: 'Region 1 · Seal',
        excerpt: 'Seal oxidation visible',
      });
      await db.insert(schema.relationTriples).values({
        id: 'REL-R4-IMG-1',
        projectId: seedPid,
        relationTypeId: 'RT-R4-REL',
        fromNodeId: 'NODE-R4-1',
        toNodeId: 'NODE-R4-2',
        sourceIds: ['SRC-R4-IMG'],
        evidenceNote: 'Image observation',
      });
      await db.insert(schema.tripleSlices).values({
        id: 'TS-R4-IMG-1',
        projectId: seedPid,
        tripleId: 'REL-R4-IMG-1',
        sliceId: 'SLC-R4-IMG-1',
        sourceId: 'SRC-R4-IMG',
        sortOrder: 0,
      });

      const bundle = (await (
        await fetch(`${origin}/api/projects/${seedPid}/export`)
      ).json()) as ProjectExportBundle;
      const impRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bundle,
          mode: 'create_new',
          title: 'R4-01 Restored All Families',
          activate: true,
        }),
      });
      assert.equal(impRes.status, 201);
      const imported = (await impRes.json()) as ImportProjectResponse;
      const pid = imported.project.id;
      assert.equal(imported.missingBlobSources?.length, 5);
      const byTitle = new Map(imported.workspace.sources.map((s) => [s.title, s]));
      const imgSrc = byTitle.get('Relay Enclosure Photo')!;
      const pdfSrc = byTitle.get('Inspection Dossier')!;
      const audSrc = byTitle.get('Alley Recording')!;
      const vidSrc = byTitle.get('Walkthrough Clip')!;
      const txtSrc = byTitle.get('Plaintext Field Log')!;

      const missingById = new Map(imported.missingBlobSources!.map((m) => [m.sourceId, m]));
      assert.equal(missingById.get(imgSrc.id)?.modality, 'image');
      assert.equal(missingById.get(pdfSrc.id)?.modality, 'document');
      assert.equal(missingById.get(audSrc.id)?.modality, 'audio');
      assert.equal(missingById.get(vidSrc.id)?.modality, 'video');
      assert.equal(missingById.get(txtSrc.id)?.modality, 'document');

      const hashGraphAndSlices = (ws: ImportProjectResponse['workspace']) =>
        crypto
          .createHash('sha256')
          .update(
            JSON.stringify({
              slices: ws.slices,
              mentions: ws.mentions,
              relations: ws.relations,
              regions: ws.sources.find((s) => s.id === imgSrc.id)?.regions ?? [],
            }),
          )
          .digest('hex');
      const baselineImgGraphHash = hashGraphAndSlices(imported.workspace);

      const postRebind = async (
        targetSourceId: string,
        bytes: Buffer,
        mime: string,
        fname: string,
      ) => {
        const fd = new FormData();
        fd.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), fname);
        return fetch(`${origin}/api/projects/${pid}/sources/${targetSourceId}/rebind-blob`, {
          method: 'POST',
          body: fd,
        });
      };

      // Direct DB guard check
      await assert.rejects(
        () =>
          rebindSourceBlobInDb(db, {
            projectId: pid,
            sourceId: imgSrc.id,
            filename: 'other.txt',
            mimeType: 'text/plain',
            blobKey: 'never-used',
            sizeBytes: 12,
          }),
        (err: unknown) =>
          err instanceof IncompatibleMediaTypeError &&
          err.statusCode === 422 &&
          err.code === 'INCOMPATIBLE_MEDIA_TYPE' &&
          err.expectedModality === 'image' &&
          err.expectedMediaFamily === 'image' &&
          err.actualMediaFamily === 'text' &&
          err.actualMimeType === 'text/plain' &&
          !err.message.includes('[') &&
          !err.message.includes(']'),
      );

      // 1. Image source rejects cross-modality uploads with 422 INCOMPATIBLE_MEDIA_TYPE
      for (const badCase of [
        { bytes: validTxt, mime: 'text/plain', fname: 'other.txt', family: 'text', actualMime: 'text/plain' },
        { bytes: validPdf, mime: 'application/pdf', fname: 'doc.pdf', family: 'pdf', actualMime: 'application/pdf' },
        { bytes: validWav, mime: 'audio/wav', fname: 'sound.wav', family: 'audio', actualMime: 'audio/wav' },
        { bytes: validMp4, mime: 'video/mp4', fname: 'clip.mp4', family: 'video', actualMime: 'video/mp4' },
        { bytes: validPdf, mime: 'image/jpeg', fname: 'disguised.jpg', family: 'pdf', actualMime: 'application/pdf' },
      ]) {
        const res = await postRebind(imgSrc.id, badCase.bytes, badCase.mime, badCase.fname);
        assert.equal(res.status, 422, `Expected 422 for ${badCase.fname} on image source`);
        const body = (await res.json()) as Record<string, unknown>;
        assert.equal(body.errorCode, 'INCOMPATIBLE_MEDIA_TYPE');
        assert.equal(body.code, 'INCOMPATIBLE_MEDIA_TYPE');
        assert.equal(body.expectedModality, 'image');
        assert.equal(body.expectedMediaFamily, 'image');
        assert.equal(body.actualMediaFamily, badCase.family);
        assert.equal(body.actualMimeType, badCase.actualMime);
        assert.equal(typeof body.message, 'string');
        assert.equal((body.message as string).includes('['), false);
        assert.equal((body.message as string).includes(']'), false);
        assert.equal(body.error, body.message);
      }

      // Image source rejects spoofed/corrupted image formats with 422 INVALID_MEDIA
      for (const spoof of [
        { bytes: Buffer.from('not-a-jpeg', 'utf8'), mime: 'image/jpeg', fname: 'spoofed.jpg' },
        { bytes: Buffer.from('not-a-webp', 'utf8'), mime: 'image/webp', fname: 'spoofed.webp' },
        { bytes: Buffer.from('not-a-gif', 'utf8'), mime: 'image/gif', fname: 'spoofed.gif' },
        { bytes: Buffer.from('not-a-bmp', 'utf8'), mime: 'image/bmp', fname: 'spoofed.bmp' },
        {
          bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
          mime: 'image/png',
          fname: 'broken.png',
        },
      ]) {
        const res = await postRebind(imgSrc.id, spoof.bytes, spoof.mime, spoof.fname);
        assert.equal(res.status, 422, `Expected 422 INVALID_MEDIA for ${spoof.fname}`);
        const body = (await res.json()) as { errorCode: string };
        assert.equal(body.errorCode, 'INVALID_MEDIA');
      }

      // 0 blobs written, original metadata untouched after all rejections
      assert.equal(countFilesRecursive(tempBlobsDir), 0);
      const afterRejectWs = (await (
        await fetch(`${origin}/api/projects/${pid}/workspace`)
      ).json()) as { workspace: ImportProjectResponse['workspace'] };
      const imgAfterReject = afterRejectWs.workspace.sources.find((s) => s.id === imgSrc.id)!;
      assert.equal(imgAfterReject.hasBlob, false);
      assert.equal(imgAfterReject.missingOriginalBlob, true);
      assert.equal(imgAfterReject.filename, 'relay.png');
      assert.equal(imgAfterReject.mimeType, 'image/png');

      // Same-modality compatible image formats (valid .jpg, .webp, .gif, .bmp, .png) succeed
      const rebindJpgRes = await postRebind(imgSrc.id, validJpg, 'image/jpeg', 'relay.jpg');
      assert.equal(rebindJpgRes.status, 200);
      const rebindJpg = (await rebindJpgRes.json()) as RebindSourceBlobResponse;
      assert.equal(rebindJpg.source.id, imgSrc.id);
      assert.equal(rebindJpg.source.hasBlob, true);
      assert.equal(rebindJpg.source.missingOriginalBlob, false);
      assert.equal(hashGraphAndSlices(rebindJpg.workspace), baselineImgGraphHash);
      assert.equal(rebindJpg.missingBlobSourceCount, 4);
      assert.equal(rebindJpg.missingBlobSources.every((m) => Boolean(m.modality)), true);

      for (const extraImg of [
        { bytes: validWebp, mime: 'image/webp', fname: 'relay.webp' },
        { bytes: validGif, mime: 'image/gif', fname: 'relay.gif' },
        { bytes: validBmp, mime: 'image/bmp', fname: 'relay.bmp' },
        { bytes: validPng, mime: 'image/png', fname: 'relay.png' },
      ]) {
        const res = await postRebind(imgSrc.id, extraImg.bytes, extraImg.mime, extraImg.fname);
        assert.equal(res.status, 200, `Expected 200 for ${extraImg.fname}`);
      }

      const blobsBeforePdfRejects = countFilesRecursive(tempBlobsDir);
      // 2. PDF source rejects .txt / image / audio / video, rejects invalid PDF, accepts valid %PDF-
      for (const bad of [
        { bytes: validTxt, mime: 'text/plain', fname: 'notes.txt', family: 'text' },
        { bytes: validPng, mime: 'image/png', fname: 'pic.png', family: 'image' },
        { bytes: validWav, mime: 'audio/wav', fname: 'aud.wav', family: 'audio' },
        { bytes: validMp4, mime: 'video/mp4', fname: 'vid.mp4', family: 'video' },
      ]) {
        const res = await postRebind(pdfSrc.id, bad.bytes, bad.mime, bad.fname);
        assert.equal(res.status, 422);
        const body = (await res.json()) as { errorCode: string; expectedMediaFamily: string; actualMediaFamily: string };
        assert.equal(body.errorCode, 'INCOMPATIBLE_MEDIA_TYPE');
        assert.equal(body.expectedMediaFamily, 'pdf');
        assert.equal(body.actualMediaFamily, bad.family);
      }
      const badPdfRes = await postRebind(
        pdfSrc.id,
        Buffer.from('not-a-pdf-header', 'utf8'),
        'application/pdf',
        'bad.pdf',
      );
      assert.equal(badPdfRes.status, 422);
      assert.equal(((await badPdfRes.json()) as { errorCode: string }).errorCode, 'INVALID_MEDIA');
      assert.equal(countFilesRecursive(tempBlobsDir), blobsBeforePdfRejects);

      const okPdfRes = await postRebind(pdfSrc.id, validPdf, 'application/pdf', 'dossier.pdf');
      assert.equal(okPdfRes.status, 200);
      assert.equal(countFilesRecursive(tempBlobsDir), blobsBeforePdfRejects + 2);

      // 3. Audio source rejects cross-modality uploads, accepts valid .wav
      for (const bad of [
        { bytes: validTxt, mime: 'text/plain', fname: 'notes.txt', family: 'text' },
        { bytes: validPdf, mime: 'application/pdf', fname: 'doc.pdf', family: 'pdf' },
        { bytes: validPng, mime: 'image/png', fname: 'pic.png', family: 'image' },
        { bytes: validMp4, mime: 'video/mp4', fname: 'vid.mp4', family: 'video' },
      ]) {
        const res = await postRebind(audSrc.id, bad.bytes, bad.mime, bad.fname);
        assert.equal(res.status, 422);
        const body = (await res.json()) as { errorCode: string; expectedMediaFamily: string; actualMediaFamily: string };
        assert.equal(body.errorCode, 'INCOMPATIBLE_MEDIA_TYPE');
        assert.equal(body.expectedMediaFamily, 'audio');
        assert.equal(body.actualMediaFamily, bad.family);
      }
      const okAudRes = await postRebind(audSrc.id, validWav, 'audio/wav', 'recording.wav');
      assert.equal(okAudRes.status, 200);

      // 4. Video source rejects cross-modality uploads, accepts valid .mp4
      for (const bad of [
        { bytes: validTxt, mime: 'text/plain', fname: 'notes.txt', family: 'text' },
        { bytes: validPdf, mime: 'application/pdf', fname: 'doc.pdf', family: 'pdf' },
        { bytes: validPng, mime: 'image/png', fname: 'pic.png', family: 'image' },
        { bytes: validWav, mime: 'audio/wav', fname: 'aud.wav', family: 'audio' },
      ]) {
        const res = await postRebind(vidSrc.id, bad.bytes, bad.mime, bad.fname);
        assert.equal(res.status, 422);
        const body = (await res.json()) as { errorCode: string; expectedMediaFamily: string; actualMediaFamily: string };
        assert.equal(body.errorCode, 'INCOMPATIBLE_MEDIA_TYPE');
        assert.equal(body.expectedMediaFamily, 'video');
        assert.equal(body.actualMediaFamily, bad.family);
      }
      const okVidRes = await postRebind(vidSrc.id, validMp4, 'video/mp4', 'walkthrough.mp4');
      assert.equal(okVidRes.status, 200);

      // 5. Text source rejects cross-modality uploads (including PDF!), accepts valid .md / .txt
      for (const bad of [
        { bytes: validPdf, mime: 'application/pdf', fname: 'doc.pdf', family: 'pdf' },
        { bytes: validPng, mime: 'image/png', fname: 'pic.png', family: 'image' },
        { bytes: validWav, mime: 'audio/wav', fname: 'aud.wav', family: 'audio' },
        { bytes: validMp4, mime: 'video/mp4', fname: 'vid.mp4', family: 'video' },
      ]) {
        const res = await postRebind(txtSrc.id, bad.bytes, bad.mime, bad.fname);
        assert.equal(res.status, 422);
        const body = (await res.json()) as { errorCode: string; expectedMediaFamily: string; actualMediaFamily: string };
        assert.equal(body.errorCode, 'INCOMPATIBLE_MEDIA_TYPE');
        assert.equal(body.expectedMediaFamily, 'text');
        assert.equal(body.actualMediaFamily, bad.family);
      }
      const okMdRes = await postRebind(txtSrc.id, validMd, 'text/markdown', 'field-log.md');
      assert.equal(okMdRes.status, 200);
      const okTxtRes = await postRebind(txtSrc.id, validTxt, 'text/plain', 'field-log.txt');
      assert.equal(okTxtRes.status, 200);
      const finalTxtBody = (await okTxtRes.json()) as RebindSourceBlobResponse;
      assert.deepEqual(finalTxtBody.missingBlobSources, []);
      assert.equal(finalTxtBody.missingBlobSourceCount, 0);
    } finally {
      await closeServer();
      await appInstance.close();
      fs.rmSync(tempBlobsDir, { recursive: true, force: true });
    }
  });

  it('R4-03: enforces independent <= 65,536 B outer envelope budget on POST /api/projects/import without mutating DB on 413', async () => {
    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
    });
    const { origin, closeServer } = await startTestServer(appInstance);
    const db = appInstance.dbCtx.db;

    const buildExactBundle = (base: ProjectExportBundle, targetBytes: number): ProjectExportBundle => {
      const cloned = cloneBundle(base) as ProjectExportBundle;
      cloned.artifacts[0]!.markdownContent = '';
      const baseBytes = Buffer.byteLength(JSON.stringify(cloned), 'utf8');
      const padBytes = targetBytes - baseBytes;
      assert.ok(padBytes >= 0, `Base bundle ${baseBytes} B exceeds target ${targetBytes} B`);
      cloned.artifacts[0]!.markdownContent = 'M'.repeat(padBytes);
      assert.equal(Buffer.byteLength(JSON.stringify(cloned), 'utf8'), targetBytes);
      return cloned;
    };

    const buildWrappedBodyWithExactEnvelope = (
      bundle: ProjectExportBundle,
      opts: { mode: 'create_new' | 'overwrite_existing'; targetProjectId?: string; targetEnvelopeBytes: number },
    ): string => {
      const skeletonObj: Record<string, unknown> = {
        bundle: null,
        mode: opts.mode,
        ...(opts.targetProjectId ? { targetProjectId: opts.targetProjectId } : {}),
        title: '',
      };
      const baseEnvelopeBytes = Buffer.byteLength(JSON.stringify(skeletonObj), 'utf8') - 4;
      const padLen = opts.targetEnvelopeBytes - baseEnvelopeBytes;
      assert.ok(padLen >= 0, `Envelope skeleton ${baseEnvelopeBytes} B exceeds ${opts.targetEnvelopeBytes} B`);
      const payloadStr = JSON.stringify({
        ...skeletonObj,
        bundle,
        title: 'E'.repeat(padLen),
      });
      const bundleBytes = Buffer.byteLength(JSON.stringify(bundle), 'utf8');
      assert.equal(Buffer.byteLength(payloadStr, 'utf8') - bundleBytes, opts.targetEnvelopeBytes);
      return payloadStr;
    };

    try {
      const baseProj = await createBlankProject(db, { title: 'R4-03 Base' });
      await db.insert(schema.artifacts).values({
        id: 'ART-R403-BASE',
        projectId: baseProj.project.id,
        kind: 'framework',
        versionNo: 1,
        title: 'R4-03 Artifact',
        subtitle: 'Envelope budget check',
        generatedAtVersion: 1,
        groundedNodeCount: 0,
        groundedEdgeCount: 0,
        sectionsJson: [],
        evidenceGapsJson: [],
        markdownContent: '',
      });
      const rawBaseBundle = (await (
        await fetch(`${origin}/api/projects/${baseProj.project.id}/export`)
      ).json()) as ProjectExportBundle;

      const compactBundle = buildExactBundle(rawBaseBundle, 57_419);
      const maxBundle = buildExactBundle(rawBaseBundle, MAX_PROJECT_BACKUP_BYTES);
      const nearMaxBundle = buildExactBundle(rawBaseBundle, MAX_PROJECT_BACKUP_BYTES - 100);

      const protectedTarget = await createBlankProject(db, {
        title: 'Protected Overwrite Target R4-03',
        description: 'Must stay untouched on 413',
      });
      const targetPid = protectedTarget.project.id;
      await db.insert(schema.sources).values({
        id: 'KEEP-R403-SRC',
        projectId: targetPid,
        title: 'Protected Source',
        filename: 'protected.txt',
        modality: 'document',
        sortOrder: 0,
      });

      // 1. Compact bundle (57,419 B) + exact 65,536 B outer envelope passes (201 create_new, 200 overwrite_existing)
      const compactOkCreateRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: buildWrappedBodyWithExactEnvelope(compactBundle, {
          mode: 'create_new',
          targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
        }),
      });
      assert.equal(compactOkCreateRes.status, 201);
      const compactCreated = (await compactOkCreateRes.json()) as ImportProjectResponse;
      await fetch(`${origin}/api/projects/${compactCreated.project.id}`, { method: 'DELETE' });

      const compactOkOwRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: buildWrappedBodyWithExactEnvelope(compactBundle, {
          mode: 'overwrite_existing',
          targetProjectId: targetPid,
          targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
        }),
      });
      assert.equal(compactOkOwRes.status, 200);

      // Re-seed target project title & protected source before 413 non-mutation assertions
      await db
        .update(schema.projects)
        .set({ title: 'Protected Overwrite Target R4-03' })
        .where(eq(schema.projects.id, targetPid));
      await db.insert(schema.sources).values({
        id: 'KEEP-R403-SRC',
        projectId: targetPid,
        title: 'Protected Source',
        filename: 'protected.txt',
        modality: 'document',
        sortOrder: 0,
      });

      const projectsCountBefore413 = (
        await db.select({ id: schema.projects.id }).from(schema.projects)
      ).length;

      // 2. Compact bundle + exact 65,537 B outer envelope rejects 413 in BOTH create_new and overwrite_existing
      for (const reqCase of [
        {
          label: 'create_new 65,537 B',
          body: buildWrappedBodyWithExactEnvelope(compactBundle, {
            mode: 'create_new',
            targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1,
          }),
        },
        {
          label: 'overwrite_existing 65,537 B',
          body: buildWrappedBodyWithExactEnvelope(compactBundle, {
            mode: 'overwrite_existing',
            targetProjectId: targetPid,
            targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1,
          }),
        },
        {
          label: 'whitespace-padded 65,537 B',
          body: (() => {
            const bundleJson = JSON.stringify(compactBundle);
            const prefix = `{"bundle":${bundleJson},`;
            const suffix = '"mode":"create_new"}';
            const baseOuter = Buffer.byteLength(`{"bundle":,"mode":"create_new"}`, 'utf8');
            const spaces = PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1 - baseOuter;
            return `${prefix}${' '.repeat(spaces)}${suffix}`;
          })(),
        },
      ]) {
        const res = await fetch(`${origin}/api/projects/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: reqCase.body,
        });
        assert.equal(res.status, 413, `Expected 413 for ${reqCase.label}`);
        const err = (await res.json()) as {
          errorCode: string;
          code: string;
          maxBytes: number;
          limitBytes: number;
          limitKiB: number;
          actualBytes: number;
          actualEnvelopeBytes: number;
          excessBytes: number;
          error: string;
          message: string;
        };
        assert.equal(err.errorCode, 'PAYLOAD_TOO_LARGE');
        assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
        assert.equal(err.maxBytes, PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES);
        assert.equal(err.limitBytes, PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES);
        assert.equal(err.limitKiB, 64);
        assert.equal(err.actualBytes, PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1);
        assert.equal(err.actualEnvelopeBytes, PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1);
        assert.equal(err.excessBytes, 1);
        assert.ok(err.message.includes('64 KiB'));
        assert.ok(err.message.includes('65536 bytes'));
        assert.ok(err.message.includes('+1 B'));
        assert.equal(err.error, err.message);
      }

      // Target project and project count remained completely untouched after all 413 rejections
      assert.equal(
        (await db.select({ id: schema.projects.id }).from(schema.projects)).length,
        projectsCountBefore413,
      );
      const targetRowAfter = (
        await db.select().from(schema.projects).where(eq(schema.projects.id, targetPid))
      )[0]!;
      assert.equal(targetRowAfter.title, 'Protected Overwrite Target R4-03');
      const targetKeepSrc = await db
        .select({ id: schema.sources.id })
        .from(schema.sources)
        .where(eq(schema.sources.id, 'KEEP-R403-SRC'));
      assert.equal(targetKeepSrc.length, 1);

      // 3. Exact 52,428,800 B bundle + exact 65,536 B outer envelope passes (201 create_new, 200 overwrite_existing)
      const maxCreateRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: buildWrappedBodyWithExactEnvelope(maxBundle, {
          mode: 'create_new',
          targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
        }),
      });
      assert.equal(maxCreateRes.status, 201);
      const maxCreated = (await maxCreateRes.json()) as ImportProjectResponse;
      await fetch(`${origin}/api/projects/${maxCreated.project.id}`, { method: 'DELETE' });

      const maxOwRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: buildWrappedBodyWithExactEnvelope(maxBundle, {
          mode: 'overwrite_existing',
          targetProjectId: targetPid,
          targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
        }),
      });
      assert.equal(maxOwRes.status, 200);

      // 4. 52,428,800 B + 65,537 B -> 413; and 52,428,700 B + 65,537 B -> 413 with exact 64 KiB envelope metrics
      const maxOverEnvRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: buildWrappedBodyWithExactEnvelope(maxBundle, {
          mode: 'create_new',
          targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1,
        }),
      });
      assert.equal(maxOverEnvRes.status, 413);
      assert.equal(
        ((await maxOverEnvRes.json()) as { errorCode: string }).errorCode,
        'PAYLOAD_TOO_LARGE',
      );

      const nearMaxOverEnvRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: buildWrappedBodyWithExactEnvelope(nearMaxBundle, {
          mode: 'create_new',
          targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1,
        }),
      });
      assert.equal(nearMaxOverEnvRes.status, 413);
      const nearMaxOverErr = (await nearMaxOverEnvRes.json()) as {
        errorCode: string;
        limitBytes: number;
        limitKiB: number;
        actualEnvelopeBytes: number;
        excessBytes: number;
      };
      assert.equal(nearMaxOverErr.errorCode, 'PAYLOAD_TOO_LARGE');
      assert.equal(nearMaxOverErr.limitBytes, PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES);
      assert.equal(nearMaxOverErr.limitKiB, 64);
      assert.equal(
        nearMaxOverErr.actualEnvelopeBytes,
        PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1,
      );
      assert.equal(nearMaxOverErr.excessBytes, 1);

      // 5. Legacy bare backup (<= 52,428,800 B without outer wrapper) still passes (201)
      const bareRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(compactBundle),
      });
      assert.equal(bareRes.status, 201);
    } finally {
      await closeServer();
      await appInstance.close();
    }
  });

  it('R5-01 & R5-02: rejects 39 B text spoofed as MP3/MP4, 128 B truncated JPEG, ID3-only/corrupt containers, and cross-modality MP4/M4A with 0 blob writes', async () => {
    const tempBlobsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-r5-rebind-integrity-'));
    const appInstance = await createApp({
      inMemory: true,
      blobsDir: tempBlobsDir,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
    });
    const { origin, closeServer } = await startTestServer(appInstance);
    const db = appInstance.dbCtx.db;

    const countFilesRecursive = (dir: string): number => {
      if (!fs.existsSync(dir)) return 0;
      let count = 0;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) count += countFilesRecursive(full);
        else if (entry.isFile()) count += 1;
      }
      return count;
    };

    const pngChunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const typeBuf = Buffer.from(type, 'ascii');
      const crcBuf = Buffer.alloc(4);
      crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
      return Buffer.concat([len, typeBuf, data, crcBuf]);
    };

    const validPng = (() => {
      const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(2, 0);
      ihdr.writeUInt32BE(2, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const scan = Buffer.alloc(2 * (1 + 2 * 3), 0x11);
      scan[0] = 0;
      scan[7] = 0;
      return Buffer.concat([
        sig,
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', zlib.deflateSync(scan)),
        pngChunk('IEND', Buffer.alloc(0)),
      ]);
    })();
    const repoJpg = fs.readFileSync(
      path.resolve(process.cwd(), 'src/assets/images/east_alley_night_lamp_1795848856948.jpg'),
    );
    const exifJpg = Buffer.from(
      '/9j/4AAQSkZJRgABAQAAAQABAAD/4QAwRXhpZgAATU0AKgAAAAgAAQEPAAIAAAAOAAAAGgAAAABGaWVsZE5vdGVzQ2FtAP/bAEMABgQFBgUEBgYFBgcHBggKEAoKCQkKFA4PDBAXFBgYFxQWFhodJR8aGyMcFhYgLCAjJicpKikZHy0wLSgwJSgpKP/bAEMBBwcHCggKEwoKEygaFhooKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKP/AABEIABAAEAMBIgACEQEDEQH/xAAfAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgv/xAC1EAACAQMDAgQDBQUEBAAAAX0BAgMABBEFEiExQQYTUWEHInEUMoGRoQgjQrHBFVLR8CQzYnKCCQoWFxgZGiUmJygpKjQ1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4eLj5OXm5+jp6vHy8/T19vf4+fr/xAAfAQADAQEBAQEBAQEBAAAAAAAAAQIDBAUGBwgJCgv/xAC1EQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/APItE8Mfd+T9K9B0Twx935P0rsdD8Mfd+T9K6+00bZiKFfm6Mw7ew966qmZUMsoe3rvTourfZE8L8SObikz/2Q==',
      'base64',
    );
    const driJpg = Buffer.from(
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAgACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/90ABAAB/9oADAMBAAIRAxEAPwDwiz0Pbj5a6Wz0Pbj5a7Wz0Pbj5a1LPQ9uPlry8Rm31Lre/wCH+d/w/LiyjPOa2p//0OTs9D24+Wk8aaHt0aD5f+Xhf/QWr1uz0Pbj5f0rM8aaHt0aD5f+Xhf/AEFq9qnm/wBSrx1vd/d/nf8AD8vfxuec2V1tfsn/0eYs/ijtx/xTv/k5/wDa66Wz+KO3H/FO/wDk5/8Aa64+z0Pbj5a1bPQ9uPlr6bEYbL8F9i9/OWn463/D8vAyjCZXK37v/wAml/mf/9JbP4o7cf8AFO/+Tn/2uk8afFHbo0H/ABTv/Lwv/L5/st/0zqtZ6Htx8v6Vm+NND26NB8v/AC8L/wCgtXydPDZfgq8fcvd95afjrf8AD8vosbhMrlldb939n+aX+Z//2Q==',
      'base64',
    );
    const progJpg = Buffer.from(
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wgARCAAQABADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAABQb/xAAVAQEBAAAAAAAAAAAAAAAAAAABA//aAAwDAQACEAMQAAABkKFhip//xAAXEAADAQAAAAAAAAAAAAAAAAAAAwQC/9oACAEBAAEFAkzCZhExlJ//xAAWEQEBAQAAAAAAAAAAAAAAAAAFEQD/2gAIAQMBAT8BLSs3/8QAFxEBAQEBAAAAAAAAAAAAAAAAAgQAEv/aAAgBAgEBPwFUiYdvf//EABcQAAMBAAAAAAAAAAAAAAAAAAABEBH/2gAIAQEABj8CuI//xAAZEAADAAMAAAAAAAAAAAAAAAAAITEBEUH/2gAIAQEAAT8hmiaIo1Jfcn//2gAMAwEAAgADAAAAEKP/xAAVEQEBAAAAAAAAAAAAAAAAAAABAP/aAAgBAwEBPxBGBv/EABkRAQACAwAAAAAAAAAAAAAAAAEAQREhUf/aAAgBAgEBPxDJ/VFrwn//xAAaEAACAgMAAAAAAAAAAAAAAAAA8QFhIUFR/9oACAEBAAE/EFotEpj8iDVRZ//Z',
      'base64',
    );
    const validWebp = Buffer.from(
      'UklGRmwAAABXRUJQVlA4IGAAAAAQAgCdASoQABAAAUAmJbACdLoAAwgqfgYAAP7+klMtyw3lntB3fKAa6CtLJIlndgpE5frO6/Kwj6jPhqcGF//i53ksi4fv/3uFtD4C/zu0/8jTHQX/z8c9pg9PKD3AAAA=',
      'base64',
    );
    const validGif = Buffer.from(
      'R0lGODdhEAAQAIYAAAAAADMAAAAzAMyZAP+ZAJnMAMzMAP/MAJn/AAAAMzMAM2YAMwAzMzMzM2YzMwBmMzNmM/+ZM8zMM//MM5n/M8z/M///M2YAZpkAZjMzZmYzZpkzZgBmZjNmZmZmZgCZZjOZZswAmf8AmWYzmZkzmcwzmf8zmTNmmWZmmZlmmQCZmTOZmWaZmQDMmTPMmQD/mcwzzP8zzJlmzMxmzP9mzGaZzJmZzMyZzDPMzGbMzJnMzAD/zDP/zGb/zMxm//9m/5mZ/8yZ/2bM/5nM/2b//5n//wAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACwAAAAAEAAQAEAI6QABAAigQMGCBRcwKMQQoqGIDxxArDjBggUKGzZk3Ljh48YPBgwaZBipQQOJkyRKwIARo0ULFzBzyMwxpKYBAxImCAjZoIEGBxo2oCxRIoaIBxw6KPWAAkWKpzOizvjxQYXEFStq1MBoA8iNIAMIuHTBw4VMIUKGFMApQYIFAAkKFryAUGHDhiZA9vRZcoRQoipjPGAAoUMGDx5GOCWRYgaMGTQ4PFDa4URTpzJkRP3h48MHiSAqstiKMYhpAh9aYHVRg0UOjDpMG4hwYCyO2zKH6FArAeeEFzt44ODRgwiRIggQUKjA3EJAADs=',
      'base64',
    );
    const validBmp = Buffer.from(
      'Qk02AwAAAAAAADYAAAAoAAAAEAAAABAAAAABABgAAAAAAAADAADEDgAAxA4AAAAAAAAAAAAApfAAsPAQu/AgxvAw0fBA3PBQ5/Bg8vBw/fCACPCQE/CgHvCwKfDANPDQP/DgSvDwmuAApeAQsOAgu+AwxuBA0eBQ3OBg5+Bw8uCA/eCQCOCgE+CwHuDAKeDQNODgP+Dwj9AAmtAQpdAgsNAwu9BAxtBQ0dBg3NBw59CA8tCQ/dCgCNCwE9DAHtDQKdDgNNDwhMAAj8AQmsAgpcAwsMBAu8BQxsBg0cBw3MCA58CQ8sCg/cCwCMDAE8DQHsDgKcDwebAAhLAQj7AgmrAwpbBAsLBQu7BgxrBw0bCA3LCQ57Cg8rCw/bDACLDQE7DgHrDwbqAAeaAQhKAgj6AwmqBApaBQsKBgu6BwxqCA0aCQ3KCg56Cw8qDA/aDQCKDgE6DwY5AAbpAQeZAghJAwj5BAmpBQpZBgsJBwu5CAxpCQ0ZCg3JCw55DA8pDQ/ZDgCJDwWIAAY4AQboAgeYAwhIBAj4BQmoBgpYBwsICAu4CQxoCg0YCw3IDA54DQ8oDg/YDwTXAAWHAQY3AgbnAweXBAhHBQj3BgmnBwpXCAsHCQu3CgxnCw0XDA3HDQ53Dg8nDwQmAATWAQWGAgY2AwbmBAeWBQhGBgj2BwmmCApWCQsGCgu2CwxmDA0WDQ3GDg52DwN1AAQlAQTVAgWFAwY1BAblBQeVBghFBwj1CAmlCQpVCgsFCwu1DAxlDQ0VDg3FDwLEAAN0AQQkAgTUAwWEBAY0BQbkBgeUBwhECAj0CQmkCgpUCwsEDAu0DQxkDg0UDwITAALDAQNzAgQjAwTTBAWDBQYzBgbjBweTCAhDCQjzCgmjCwpTDAsDDQuzDgxjDwFiAAISAQLCAgNyAwQiBATSBQWCBgYyBwbiCAeSCQhCCgjyCwmiDApSDQsCDguyDwCxAAFhAQIRAgLBAwNxBAQhBQTRBgWBBwYxCAbhCQeRCghBCwjxDAmhDQpRDgsBDwAAAACwAQFgAgIQAwLABANwBQQgBgTQBwWACAYwCQbgCgeQCwhADAjwDQmgDgpQDw',
      'base64',
    );
    const clipMp3 = Buffer.from(
      'SUQzBAAAAAAAIlRTU0UAAAAOAAADTGF2ZjYzLjEuMTAyAAAAAAAAAAAAAAD/+0DAAAAAAAAAAAAAAAAAAAAAAABJbmZvAAAADwAAAAQAAAP5AGJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpbLy8vLy8vLy8vLy8vLy8vLy8vLy8vLy8vL/////////////////////////////////wAAAABMYXZmAAAAAAAAAAAAAAAAAAAAAAAkAkAAAAAAAAAD+dJckQAAAAAAAP/7UMQAAAXkA2VggAABLwWs+JMkIC60SQmUAwOmwHwfB8Hw9KHMplwfD/5TEF/4nB8EAx/xOfR/lwf/5QMf9IIO/y4PwpK5zTENMqgsFiRKqJEgEAZkERSSs0RRVQoQVBUFgaBoGn8RBUFQVBUFSx7iIGgaBoFQVO/Kg0DQNA0e+sFQVBYGg79QMgqCoKu/1ExBTUUzLjEwMaqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqr/+1LEIAPAAAGkAAAAIAAANIAAAASqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqkxBTUUzLjEwMaqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqv/7UsR+A8AAAaQAAAAgAAA0gAAABKqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq//tSxKGDwAABpAAAACAAADSAAAAEqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqo=',
      'base64',
    );
    const clipAac = Buffer.from(
      '//FQQANf/NwATGF2YzYzLjEuMTAyAAIwgA7/8VBAJf/8ARibmD6/r+D4D7/YAAAE5S8/VugnAgE0jJhB//kxGJpNZ4Mrgu8Ox8njJ4WjWZ8rgvLV///pr6p8pyPZ4NqdgXQGsBkyROFgEItDHsEnLmkkAIPX7CTAMmY3j39Soxkyg9bJhJWYZHyeMmMJMAiZBcV6zJjQTOH3pKLgqzpgAARny7ccAABKAP0YAAKmF9tAADBnkoIwAAhpIr5bRQgAAAAAAkuJdza2ASMAAAAAA8llJBKFAJIAAAAAAd/kTDt6ASjH3CSG8AAAAAAACo5xHAQyVXPVnkSOZ0xCvRAAAAAAAAJZfDZXmEZy8ghqQRKLLAAAAAAAAJkaRmNyc3O4pYOSa/IY5lOAAAAAAAAAABIIrnt5RKEnjpJUGSXFJQ0AAAAAAAAAABz/8VBAJP/8ARibmD6/r+D4AAAABOQvP1bnJveTQMmAH/+TCYmgv7/IYLPBsfJ4rvFG7vPav//85fVPSOh7PBtTsC6AUQMmSFwryESfgMAnKl4+OQcr2HO4yZjePftKjETKD1smAlZhkfK4iYgEwCJjDtPWZMRyZw9fJRL9F0QAAIzZVuNAAAk8XpwAAVMH7aAAGDOJQBAABDSRHS2ftgAAAAAJKh3cytgY+MAAAAAdoykglBfj44AAAABzORKO0nkoptwkhuAAAAAAAAqOYRvQiVPN0XjiOW0ZCrPAAAAAAAAJZTB5DlkZqsggrARKJKAAAAAAAAJjaRlsyczO4pYMSY7BxzKYAAAAAAAAAACQQ3PbyiUFHHSSoIkqIShIAAAAAAAAAADg//FQQAGf/AEYgbRw',
      'base64',
    );
    const clipWav = (() => {
      const dataBytes = 64;
      const b = Buffer.alloc(44 + dataBytes, 0);
      b.write('RIFF', 0, 'ascii');
      b.writeUInt32LE(36 + dataBytes, 4);
      b.write('WAVEfmt ', 8, 'ascii');
      b.writeUInt32LE(16, 16);
      b.writeUInt16LE(1, 20);
      b.writeUInt16LE(1, 22);
      b.writeUInt32LE(16000, 24);
      b.writeUInt32LE(32000, 28);
      b.writeUInt16LE(2, 32);
      b.writeUInt16LE(16, 34);
      b.write('data', 36, 'ascii');
      b.writeUInt32LE(dataBytes, 40);
      return b;
    })();
    const clipOgg = Buffer.from(
      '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',
      'base64',
    );
    const clipMp4 = Buffer.from(
      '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',
      'base64',
    );
    const clipM4a = Buffer.from(
      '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',
      'base64',
    );
    const clipWebm = Buffer.from(
      'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAQEEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEoTbuMU6uEHFO7a1OsggPu7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjMuMS4xMDJXQYxMYXZmNjMuMS4xMDJEiYhAcsAAAAAAABZUrmvNrgEAAAAAAABE14EBc8WIEa3qVI1NKfucgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QF9eEA4IawgSC6gSBV7oEA7AEAAAAAAAACAAASVMNn13Nzn2PAgGfImUWjh0VOQ09ERVJEh4xMYXZmNjMuMS4xMDJzc7JjwItjxYgRrepUjU0p+2fIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDAuMzAwMDAwMDAwAB9DtnVCZOeBAKNCG4EAAIAwEACdASogACAAAEcIhYWIhYSIAgICdbtU8P4D+C/7AcYLyzYgL8B/GbdAf4l+E/AB/QH+JcAD+gPAA/pX6Kv9A9xz9QP0B+AH+Ffw/+i/X1fAfpVsTn4wfiBPDn4wahzqAf7N+KvsC/mf4gdQH/Ef4H/RPxt/rP/x5QH9GvbDSX1SDHMfyGjgoaEA/v/NqDN87dU1CInrfbwVbG5xz30m5/9wsv/95c/x49N3ga3k3/9Ts3Xny/CHalfhXzpdybrt8XpmEz7OuyR6f8iT7Vxlf/rs/q67fHLxwqYea2MNkV04f/6GTD0pDc39Q1tzz8NaO4svla8s9BnxQv2VsPpAGc5sqdf/+hj+iGtm1FS4eX96Cv0isDiLKk+tqO8JUZUiHUeKN//1TWfdAJ5A2t27thRERp9m4fd5uhfe9UifAxgm1KNUpmvLG9/A3XTJIwICD7I4/7uV9m//1ecuPXjCwyujOz3R7/8g6rx7HWjgyZDpNlRTP69/N+P/3la4TNBdvtBYAcx0otojKHjjXrK7WZy851aVKllv/xP9BFyygecWXYgT/9rWvR6D7MuDLQu6eD/9peK62J1+1vDBjpe//ca/BJmZjsBx9AfkAHQtPayyGVrfLNtYyM5C2LtQqpXS9qqd4h9psmDOXGZfB9/YfnaBfz0GNLIAVaVt5ocJiVzs3MNmAiQA5zmUBCH89kmcI5qEAAAAo6qBAGQAEQIABRCsABgHMAghenLNQDr/AP74fLP/asxUDjSH/7VmKgcZiACjlYEAyACxAQAFEKwAGAAYWBgv6AyoABxTu2uRu4+zgQC3iveBAfGCAYTwgQM=',
      'base64',
    );
    const audWebm = Buffer.from(
      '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',
      'base64',
    );
    const validFlac = Buffer.from(
      'ZkxhQ4AAACIEgASAAAN6AAN6A+gA8AAABIDU0Q9co4o2Yh0Io064HhLg//g1CAADTgRoAAAAAAAADmBu9lZAAADneqBnOhzVMggELfN/ertBB8c9csFbBe+RRS3AjYAhZBnizXFldvaCHwHJ3kEbYEPMM7ac9csFbBe+RRTHAjYwhSxnkTXXldvaBHwIJ30EbYEPOM7ac9csFbBe+RRTXAjZQhMRnmTXpldvaAPwJJ4EEbYEPOM7ac9csFbBe+RRTnAjaAhFxnnzX5ldvZ/nwJJ4QEbYEPQM7ac9UsFbBe+RRT3Ajawg/RnpzpjlgpYOnyHIc+RAcG20Mjk4q6HTHbZ3CemknvOW2gAUAEgAUB0gBUBbgBcA2gBUAVgAsBdgAbcsyT9ZIpjgWEAjOZQdnquNVendOtyW6gzo+syW5PFPpKVMycttAACgYS263tREH0fxG2qnwBiAGQAGAGQAGAGQAGAGQAEhKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJSEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolISiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUhKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJSEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolEolISiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUSiUhKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJRKJQCIg=',
      'base64',
    );
    const validPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');
    const validTxt = Buffer.from('Clean UTF-8 transcript line with 中文\n', 'utf8');
    const spoofed39B = Buffer.from('Ordinary words, no audio or image file.', 'utf8');
    assert.equal(spoofed39B.byteLength, 39);

    try {
      const proj = await createBlankProject(db, { title: 'R5-01 & R5-02 Missing Blobs' });
      const pid = proj.project.id;

      await db.insert(schema.sources).values([
        {
          id: 'SRC-R5-IMG',
          projectId: pid,
          title: 'R5 Missing Photo',
          filename: 'photo.jpg',
          modality: 'image',
          mimeType: 'image/jpeg',
          blobKey: null,
          hasBlob: false,
          sizeBytes: repoJpg.byteLength,
          mediaUrl: null,
          imageUrl: null,
          included: true,
          sortOrder: 0,
        },
        {
          id: 'SRC-R5-PDF',
          projectId: pid,
          title: 'R5 Missing PDF',
          filename: 'report.pdf',
          modality: 'document',
          mimeType: 'application/pdf',
          blobKey: null,
          hasBlob: false,
          sizeBytes: validPdf.byteLength,
          mediaUrl: null,
          included: true,
          sortOrder: 1,
        },
        {
          id: 'SRC-R5-AUD',
          projectId: pid,
          title: 'R5 Missing Audio',
          filename: 'recording.mp3',
          modality: 'audio',
          mimeType: 'audio/mpeg',
          blobKey: null,
          hasBlob: false,
          sizeBytes: clipMp3.byteLength,
          mediaUrl: null,
          included: true,
          sortOrder: 2,
        },
        {
          id: 'SRC-R5-VID',
          projectId: pid,
          title: 'R5 Missing Video',
          filename: 'recording.mp4',
          modality: 'video',
          mimeType: 'video/mp4',
          blobKey: null,
          hasBlob: false,
          sizeBytes: clipMp4.byteLength,
          mediaUrl: null,
          included: true,
          sortOrder: 3,
        },
        {
          id: 'SRC-R5-TXT',
          projectId: pid,
          title: 'R5 Missing Text',
          filename: 'notes.md',
          modality: 'document',
          mimeType: 'text/markdown',
          blobKey: null,
          hasBlob: false,
          sizeBytes: validTxt.byteLength,
          mediaUrl: null,
          included: true,
          sortOrder: 4,
        },
      ]);
      await db
        .update(schema.projects)
        .set({
          uiStateJson: {
            missingBlobSourceIds: [
              'SRC-R5-IMG',
              'SRC-R5-PDF',
              'SRC-R5-AUD',
              'SRC-R5-VID',
              'SRC-R5-TXT',
            ],
          },
        })
        .where(eq(schema.projects.id, pid));

      const postRebind = (sourceId: string, bytes: Buffer, mime: string, fname: string) => {
        const fd = new FormData();
        fd.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), fname);
        return fetch(`${origin}/api/projects/${pid}/sources/${sourceId}/rebind-blob`, {
          method: 'POST',
          body: fd,
        });
      };

      // R5-01 invalid media rejections (must return 422 INVALID_MEDIA, 0 blobs, DB unchanged)
      const id3OnlyMp3 = Buffer.concat([
        Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x0a', 'latin1'),
        Buffer.alloc(10, 0),
      ]);
      for (const bad of [
        { sourceId: 'SRC-R5-AUD', bytes: spoofed39B, mime: 'audio/mpeg', fname: 'recording.mp3' },
        { sourceId: 'SRC-R5-VID', bytes: spoofed39B, mime: 'video/mp4', fname: 'recording.mp4' },
        { sourceId: 'SRC-R5-AUD', bytes: id3OnlyMp3, mime: 'audio/mpeg', fname: 'id3-only.mp3' },
        { sourceId: 'SRC-R5-AUD', bytes: clipWav.subarray(0, 38), mime: 'audio/wav', fname: 'trunc.wav' },
        { sourceId: 'SRC-R5-VID', bytes: clipMp4.subarray(0, 40), mime: 'video/mp4', fname: 'no-mdat.mp4' },
        { sourceId: 'SRC-R5-PDF', bytes: Buffer.from('%PDF-1.4\nnot real', 'ascii'), mime: 'application/pdf', fname: 'fake.pdf' },
        { sourceId: 'SRC-R5-TXT', bytes: Buffer.from([0x61, 0x00, 0x62]), mime: 'text/plain', fname: 'nul.txt' },
        { sourceId: 'SRC-R5-TXT', bytes: Buffer.from([0xff, 0xfe, 0x80]), mime: 'text/plain', fname: 'badutf8.txt' },
      ]) {
        const res = await postRebind(bad.sourceId, bad.bytes, bad.mime, bad.fname);
        assert.equal(res.status, 422, `Expected 422 INVALID_MEDIA for ${bad.fname}`);
        const body = (await res.json()) as { errorCode: string };
        assert.equal(body.errorCode, 'INVALID_MEDIA', `Expected INVALID_MEDIA for ${bad.fname}`);
      }

      // R5-01 cross-modality rejections (must return 422 INCOMPATIBLE_MEDIA_TYPE)
      for (const cross of [
        { sourceId: 'SRC-R5-AUD', bytes: clipMp4, mime: 'video/mp4', fname: 'vid.mp4' },
        { sourceId: 'SRC-R5-AUD', bytes: clipMp4, mime: 'audio/mp4', fname: 'disguised-vid.mp4' },
        { sourceId: 'SRC-R5-VID', bytes: clipM4a, mime: 'audio/mp4', fname: 'aud.m4a' },
        { sourceId: 'SRC-R5-VID', bytes: clipM4a, mime: 'video/mp4', fname: 'disguised-aud.mp4' },
        { sourceId: 'SRC-R5-AUD', bytes: validPng, mime: 'image/png', fname: 'pic.png' },
        { sourceId: 'SRC-R5-VID', bytes: validPng, mime: 'image/png', fname: 'pic.png' },
        { sourceId: 'SRC-R5-PDF', bytes: validPng, mime: 'image/png', fname: 'pic.png' },
        { sourceId: 'SRC-R5-TXT', bytes: validPng, mime: 'image/png', fname: 'pic.png' },
      ]) {
        const res = await postRebind(cross.sourceId, cross.bytes, cross.mime, cross.fname);
        assert.equal(res.status, 422, `Expected 422 INCOMPATIBLE_MEDIA_TYPE for ${cross.fname}`);
        const body = (await res.json()) as { errorCode: string };
        assert.equal(body.errorCode, 'INCOMPATIBLE_MEDIA_TYPE');
      }

      // R5-02 invalid image bitstream rejections (128 B truncated JPEG, fake scan+EOI, corrupt PNG, fake WebP/GIF, trunc BMP)
      const eoiAt = exifJpg.lastIndexOf(Buffer.from([0xff, 0xd9]));
      const fakeScanJpg = Buffer.concat([
        exifJpg.subarray(0, eoiAt - 4),
        Buffer.from([0x12, 0x34, 0x56, 0x78, 0x9a, 0xff, 0xd9]),
      ]);
      const fakeWebp = Buffer.concat([
        Buffer.from('RIFF', 'ascii'),
        Buffer.from([0x10, 0x00, 0x00, 0x00]),
        Buffer.from('WEBP', 'ascii'),
        Buffer.from('VP8 ', 'ascii'),
        Buffer.from([0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      ]);
      for (const badImg of [
        { bytes: repoJpg.subarray(0, 128), mime: 'image/jpeg', fname: 'trunc128.jpg' },
        { bytes: fakeScanJpg, mime: 'image/jpeg', fname: 'fakescan.jpg' },
        { bytes: validPng.subarray(0, 20), mime: 'image/png', fname: 'trunc.png' },
        { bytes: Buffer.concat([validPng.subarray(0, 33), pngChunk('IDAT', Buffer.from([0x78, 0x9c, 0xff, 0x00])), pngChunk('IEND', Buffer.alloc(0))]), mime: 'image/png', fname: 'badidat.png' },
        { bytes: fakeWebp, mime: 'image/webp', fname: 'stub.webp' },
        { bytes: Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary'), mime: 'image/gif', fname: 'stub.gif' },
        { bytes: validBmp.subarray(0, 40), mime: 'image/bmp', fname: 'trunc.bmp' },
      ]) {
        const res = await postRebind('SRC-R5-IMG', badImg.bytes, badImg.mime, badImg.fname);
        assert.equal(res.status, 422, `Expected 422 INVALID_MEDIA for ${badImg.fname}`);
        const body = (await res.json()) as { errorCode: string };
        assert.equal(body.errorCode, 'INVALID_MEDIA', `Expected INVALID_MEDIA for ${badImg.fname}`);
      }

      // 0 blobs written and all 5 sources still missing after every rejection
      assert.equal(countFilesRecursive(tempBlobsDir), 0);
      const wsBeforeAccept = (await (await fetch(`${origin}/api/projects/${pid}/workspace`)).json()) as {
        workspace: ImportProjectResponse['workspace'];
      };
      for (const src of wsBeforeAccept.workspace.sources) {
        assert.equal(src.hasBlob, false);
        assert.equal(src.missingOriginalBlob, true);
      }

      // Valid formats across all 5 families succeed with HTTP 200
      for (const ok of [
        { sourceId: 'SRC-R5-IMG', bytes: repoJpg, mime: 'image/jpeg', fname: 'alley.jpg' },
        { sourceId: 'SRC-R5-IMG', bytes: exifJpg, mime: 'image/jpeg', fname: 'exif.jpg' },
        { sourceId: 'SRC-R5-IMG', bytes: driJpg, mime: 'image/jpeg', fname: 'dri.jpg' },
        { sourceId: 'SRC-R5-IMG', bytes: progJpg, mime: 'image/jpeg', fname: 'prog.jpg' },
        { sourceId: 'SRC-R5-IMG', bytes: validPng, mime: 'image/png', fname: 'ok.png' },
        { sourceId: 'SRC-R5-IMG', bytes: validWebp, mime: 'image/webp', fname: 'ok.webp' },
        { sourceId: 'SRC-R5-IMG', bytes: validGif, mime: 'image/gif', fname: 'ok.gif' },
        { sourceId: 'SRC-R5-IMG', bytes: validBmp, mime: 'image/bmp', fname: 'ok.bmp' },
        { sourceId: 'SRC-R5-AUD', bytes: clipMp3, mime: 'audio/mpeg', fname: 'ok.mp3' },
        { sourceId: 'SRC-R5-AUD', bytes: clipAac, mime: 'audio/aac', fname: 'ok.aac' },
        { sourceId: 'SRC-R5-AUD', bytes: clipWav, mime: 'audio/wav', fname: 'ok.wav' },
        { sourceId: 'SRC-R5-AUD', bytes: clipOgg, mime: 'audio/ogg', fname: 'ok.ogg' },
        { sourceId: 'SRC-R5-AUD', bytes: validFlac, mime: 'audio/flac', fname: 'ok.flac' },
        { sourceId: 'SRC-R5-AUD', bytes: clipM4a, mime: 'audio/mp4', fname: 'ok.m4a' },
        { sourceId: 'SRC-R5-AUD', bytes: audWebm, mime: 'audio/webm', fname: 'aud.webm' },
        { sourceId: 'SRC-R5-VID', bytes: clipMp4, mime: 'video/mp4', fname: 'ok.mp4' },
        { sourceId: 'SRC-R5-VID', bytes: clipWebm, mime: 'video/webm', fname: 'vid.webm' },
        { sourceId: 'SRC-R5-PDF', bytes: validPdf, mime: 'application/pdf', fname: 'ok.pdf' },
        { sourceId: 'SRC-R5-TXT', bytes: validTxt, mime: 'text/plain', fname: 'ok.txt' },
      ]) {
        const res = await postRebind(ok.sourceId, ok.bytes, ok.mime, ok.fname);
        assert.equal(res.status, 200, `Expected 200 for valid ${ok.fname}`);
        const body = (await res.json()) as RebindSourceBlobResponse;
        assert.equal(body.source.hasBlob, true);
        assert.equal(body.source.missingOriginalBlob, false);
      }
    } finally {
      await closeServer();
      await appInstance.close();
      fs.rmSync(tempBlobsDir, { recursive: true, force: true });
    }
  });

  it('R5-03: enforces raw UTF-8 byte ranges across internal whitespace, pretty-printed >64 KiB indentation, bare vs wrapped 50 MiB, escaped/duplicate bundle keys, and 116-char overwrite targets with unchanged 16-table SHA-256 on 413/400', async () => {
    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
    });
    const { origin, closeServer } = await startTestServer(appInstance);
    const db = appInstance.dbCtx.db;

    const buildExactBundle = (base: ProjectExportBundle, targetBytes: number): ProjectExportBundle => {
      const cloned = cloneBundle(base) as ProjectExportBundle;
      cloned.artifacts[0]!.markdownContent = '';
      const baseBytes = Buffer.byteLength(JSON.stringify(cloned), 'utf8');
      const padBytes = targetBytes - baseBytes;
      assert.ok(padBytes >= 0, `Base bundle ${baseBytes} B exceeds target ${targetBytes} B`);
      cloned.artifacts[0]!.markdownContent = 'M'.repeat(padBytes);
      assert.equal(Buffer.byteLength(JSON.stringify(cloned), 'utf8'), targetBytes);
      return cloned;
    };

    const wrapRawBundle = (
      rawBundleJson: string,
      opts: {
        key?: string;
        mode: 'create_new' | 'overwrite_existing';
        targetProjectId?: string;
        targetEnvelopeBytes: number;
        outerChar?: string;
        outerUtf8Unit?: string;
      },
    ): string => {
      const keyToken = opts.key ? `"${opts.key}"` : '"bundle"';
      const targetPart = opts.targetProjectId
        ? `,"targetProjectId":${JSON.stringify(opts.targetProjectId)}`
        : '';
      const prefix = `{${keyToken}:`;
      const middle = `,"mode":"${opts.mode}"${targetPart},"title":"`;
      const suffix = '"}';
      const baseEnvelopeBytes =
        Buffer.byteLength(prefix, 'utf8') +
        Buffer.byteLength(middle, 'utf8') +
        Buffer.byteLength(suffix, 'utf8');
      const padBytes = opts.targetEnvelopeBytes - baseEnvelopeBytes;
      assert.ok(padBytes >= 0, `Base envelope ${baseEnvelopeBytes} B > target ${opts.targetEnvelopeBytes} B`);
      let titlePad = '';
      if (opts.outerUtf8Unit) {
        const unitBytes = Buffer.byteLength(opts.outerUtf8Unit, 'utf8');
        const repeats = Math.floor(padBytes / unitBytes);
        const rem = padBytes % unitBytes;
        titlePad = opts.outerUtf8Unit.repeat(repeats) + 'Z'.repeat(rem);
      } else {
        titlePad = (opts.outerChar ?? 'E').repeat(padBytes);
      }
      const wrapped = `${prefix}${rawBundleJson}${middle}${titlePad}${suffix}`;
      const actualOuter =
        Buffer.byteLength(wrapped, 'utf8') - Buffer.byteLength(rawBundleJson, 'utf8');
      assert.equal(actualOuter, opts.targetEnvelopeBytes);
      return wrapped;
    };

    try {
      const baseProj = await createBlankProject(db, { title: 'R5-03 Base' });
      await db.insert(schema.artifacts).values({
        id: 'ART-R503-BASE',
        projectId: baseProj.project.id,
        kind: 'framework',
        versionNo: 1,
        title: 'R5-03 Artifact',
        subtitle: 'Raw byte boundary check',
        generatedAtVersion: 1,
        groundedNodeCount: 0,
        groundedEdgeCount: 0,
        sectionsJson: [],
        evidenceGapsJson: [],
        markdownContent: '',
      });
      const rawBaseBundle = (await (
        await fetch(`${origin}/api/projects/${baseProj.project.id}/export`)
      ).json()) as ProjectExportBundle;

      const compact57419 = JSON.stringify(buildExactBundle(rawBaseBundle, 57_419));
      assert.equal(Buffer.byteLength(compact57419, 'utf8'), 57_419);

      const compact57418 = JSON.stringify(buildExactBundle(rawBaseBundle, 57_418));
      assert.equal(compact57418.startsWith('{'), true);
      const padded57419 = `{ ${compact57418.slice(1)}`;
      assert.equal(Buffer.byteLength(padded57419, 'utf8'), 57_419);

      // Multi-artifact bundle whose 2-space pretty-print adds >150 KB of internal whitespace (>64 KiB)
      const prettyProj = await createBlankProject(db, { title: 'R5-03 Pretty Source' });
      await db.insert(schema.artifacts).values(
        Array.from({ length: 800 }, (_, i) => ({
          id: `ART-R503-P-${i}`,
          projectId: prettyProj.project.id,
          kind: 'framework' as const,
          versionNo: i + 1,
          title: `Pretty Artifact ${i}`,
          subtitle: 'Internal whitespace test',
          generatedAtVersion: 1,
          groundedNodeCount: 0,
          groundedEdgeCount: 0,
          sectionsJson: [{ heading: `Section ${i}`, takeaway: 'Alpha', body: 'Body line', citedNodeIds: [], citedEdgeIds: [] }],
          evidenceGapsJson: [],
          markdownContent: 'Pretty body content line',
        })),
      );
      const prettyRawBundle = (await (
        await fetch(`${origin}/api/projects/${prettyProj.project.id}/export`)
      ).json()) as ProjectExportBundle;
      const prettyJson = JSON.stringify(prettyRawBundle, null, 2);
      const compactPrettyBytes = Buffer.byteLength(JSON.stringify(prettyRawBundle), 'utf8');
      const prettyBytes = Buffer.byteLength(prettyJson, 'utf8');
      assert.ok(
        prettyBytes - compactPrettyBytes > PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES * 2,
        `Expected >128 KiB internal indentation whitespace, got ${prettyBytes - compactPrettyBytes} B`,
      );

      // 116-char overwrite target project ID
      const longTargetId = `proj-r503-target-${'x'.repeat(99)}`;
      assert.equal(longTargetId.length, 116);
      await db.insert(schema.projects).values({
        id: longTargetId,
        title: 'Protected 116-Char Target R5-03',
        description: 'Must remain identical on 413/400',
        caseDossierTitle: 'Protected 116-Char Dossier',
      });

      const cleanupCreated = async (res: Response) => {
        const body = (await res.json()) as ImportProjectResponse;
        await fetch(`${origin}/api/projects/${body.project.id}`, { method: 'DELETE' });
      };

      // 1. Paired 57,419 B compact AND 57,418 B '{ ' -> 57,419 B raw: 65,536 B passes (201/200)
      for (const variant of [compact57419, padded57419, prettyJson]) {
        const outerBudget = variant === prettyJson ? 256 : PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES;
        const createRes = await fetch(`${origin}/api/projects/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: wrapRawBundle(variant, { mode: 'create_new', targetEnvelopeBytes: outerBudget }),
        });
        assert.equal(createRes.status, 201);
        await cleanupCreated(createRes);

        const owRes = await fetch(`${origin}/api/projects/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: wrapRawBundle(variant, {
            mode: 'overwrite_existing',
            targetProjectId: longTargetId,
            targetEnvelopeBytes: outerBudget,
          }),
        });
        assert.equal(owRes.status, 200);
      }

      // 2. Multi-byte UTF-8 ("审阅☕中文") inside & outside "bundle" + escaped "bun\u0064le" key at exact 65,536 B
      const utf8Bundle = cloneBundle(rawBaseBundle) as ProjectExportBundle;
      utf8Bundle.artifacts[0]!.markdownContent = '审阅☕中文'.repeat(400);
      const utf8BundleJson = JSON.stringify(utf8Bundle);
      const utf8OkRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: wrapRawBundle(utf8BundleJson, {
          key: 'bun\\u0064le',
          mode: 'create_new',
          targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
          outerUtf8Unit: '审阅☕中文',
        }),
      });
      assert.equal(utf8OkRes.status, 201);
      await cleanupCreated(utf8OkRes);

      // 3. Reject 65,537 B outer envelope (including pure outer whitespace, escaped bundle, & 116-char overwrite), plus duplicate "bundle" -> 400 with unchanged 16-table DB SHA-256
      const shaBeforeRejects = await compute16TableDbSha256(appInstance.dbCtx);

      for (const bad of [
        {
          label: 'compact 65,537 create_new',
          body: wrapRawBundle(compact57419, {
            mode: 'create_new',
            targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1,
          }),
          expectedEnv: 65_537,
        },
        {
          label: 'compact 65,537 overwrite_existing',
          body: wrapRawBundle(compact57419, {
            mode: 'overwrite_existing',
            targetProjectId: longTargetId,
            targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1,
          }),
          expectedEnv: 65_537,
        },
        {
          label: 'padded 57,418->{  + 65,537 create_new',
          body: wrapRawBundle(padded57419, {
            mode: 'create_new',
            targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1,
          }),
          expectedEnv: 65_537,
        },
        {
          label: 'padded 57,418->{  + 65,537 overwrite_existing',
          body: wrapRawBundle(padded57419, {
            mode: 'overwrite_existing',
            targetProjectId: longTargetId,
            targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1,
          }),
          expectedEnv: 65_537,
        },
        {
          label: 'utf8 + escaped key 65,537',
          body: wrapRawBundle(utf8BundleJson, {
            key: 'bun\\u0064le',
            mode: 'create_new',
            targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1,
            outerUtf8Unit: '审阅☕中文',
          }),
          expectedEnv: 65_537,
        },
        {
          label: 'pure outer whitespace 65,537 overwrite_existing',
          body: (() => {
            const prefix = `{"bundle":${compact57419},`;
            const suffix = `"mode":"overwrite_existing","targetProjectId":${JSON.stringify(longTargetId)}}`;
            const outerFixed = Buffer.byteLength('{"bundle":,' + suffix, 'utf8');
            return `${prefix}${' '.repeat(65_537 - outerFixed)}${suffix}`;
          })(),
          expectedEnv: 65_537,
        },
      ]) {
        const res = await fetch(`${origin}/api/projects/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bad.body,
        });
        assert.equal(res.status, 413, `Expected 413 for ${bad.label}`);
        const err = (await res.json()) as {
          errorCode: string;
          actualEnvelopeBytes: number;
          limitBytes: number;
          excessBytes: number;
        };
        assert.equal(err.errorCode, 'PAYLOAD_TOO_LARGE');
        assert.equal(err.limitBytes, PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES);
        assert.equal(err.actualEnvelopeBytes, bad.expectedEnv);
        assert.equal(err.excessBytes, 1);
      }

      // Duplicate top-level "bundle" key -> 400 BAD_REQUEST
      const dupRes = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: `{"bundle":${compact57419},"bundle":${compact57419},"mode":"create_new"}`,
      });
      assert.equal(dupRes.status, 400);
      assert.equal(((await dupRes.json()) as { errorCode: string }).errorCode, 'BAD_REQUEST');
      assert.equal(await compute16TableDbSha256(appInstance.dbCtx), shaBeforeRejects);

      // 4. Bare legacy exact 52,428,800 B -> 201; bare + 1 internal space (52,428,801 B) -> 413
      const maxCompactBundle = JSON.stringify(buildExactBundle(rawBaseBundle, MAX_PROJECT_BACKUP_BYTES));
      assert.equal(Buffer.byteLength(maxCompactBundle, 'utf8'), MAX_PROJECT_BACKUP_BYTES);

      const bare50Ok = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: maxCompactBundle,
      });
      assert.equal(bare50Ok.status, 201);
      await cleanupCreated(bare50Ok);

      const bare50Plus1 = `{ ${maxCompactBundle.slice(1)}`;
      assert.equal(Buffer.byteLength(bare50Plus1, 'utf8'), MAX_PROJECT_BACKUP_BYTES + 1);
      const bare50Fail = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bare50Plus1,
      });
      assert.equal(bare50Fail.status, 413);
      const bareErr = (await bare50Fail.json()) as {
        errorCode: string;
        limitBytes: number;
        actualBytes: number;
        excessBytes: number;
      };
      assert.equal(bareErr.errorCode, 'PAYLOAD_TOO_LARGE');
      assert.equal(bareErr.limitBytes, MAX_PROJECT_BACKUP_BYTES);
      assert.equal(bareErr.actualBytes, MAX_PROJECT_BACKUP_BYTES + 1);
      assert.equal(bareErr.excessBytes, 1);

      // 5. Wrapped 52,428,800 B + 65,536 B outer -> 201 & 200; + 65,537 B -> 413 & 413
      const wrap50CreateOk = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: wrapRawBundle(maxCompactBundle, {
          mode: 'create_new',
          targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
        }),
      });
      assert.equal(wrap50CreateOk.status, 201);
      await cleanupCreated(wrap50CreateOk);

      const wrap50OwOk = await fetch(`${origin}/api/projects/import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: wrapRawBundle(maxCompactBundle, {
          mode: 'overwrite_existing',
          targetProjectId: longTargetId,
          targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
        }),
      });
      assert.equal(wrap50OwOk.status, 200);

      const shaBefore50Reject = await compute16TableDbSha256(appInstance.dbCtx);
      for (const mode of ['create_new', 'overwrite_existing'] as const) {
        const res = await fetch(`${origin}/api/projects/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: wrapRawBundle(maxCompactBundle, {
            mode,
            ...(mode === 'overwrite_existing' ? { targetProjectId: longTargetId } : {}),
            targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1,
          }),
        });
        assert.equal(res.status, 413);
      }

      assert.equal(shaBeforeRejects.length, 64);
      assert.equal(await compute16TableDbSha256(appInstance.dbCtx), shaBefore50Reject);
    } finally {
      await closeServer();
      await appInstance.close();
    }
  });

  it('R6-01..R6-03: rejects Info-only MP3, header-only OGG, sync-only FLAC, mdat size=0 truncated MP4, and corrupted/truncated VP8L WebP with 422 INVALID_MEDIA and 0 blob/DB writes while accepting valid masters', async () => {
    const tempBlobsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-r6-rebind-integrity-'));
    const appInstance = await createApp({
      inMemory: true,
      blobsDir: tempBlobsDir,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
    });
    const { origin, closeServer } = await startTestServer(appInstance);
    const db = appInstance.dbCtx.db;

    const countFilesRecursive = (dir: string): number => {
      if (!fs.existsSync(dir)) return 0;
      let count = 0;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) count += countFilesRecursive(full);
        else if (entry.isFile()) count += 1;
      }
      return count;
    };

    const infoMp3 = Buffer.from(
      'SUQzBAAAAAAAIlRTU0UAAAAOAAADTGF2ZjYyLjMuMTAwAAAAAAAAAAAAAAD/+5DAAAAAAAAAAAAAAAAAAAAAAABJbmZvAAAADwAAADEAAFGhAAoKDw8UFBkZHh4jIygoLi4zMzg4PT1CQkdHTExRUVdXXFxhYWZma2twcHV1enp/f4WFhYqKj4+UlJmZnp6jo6iorq6zs7i4vb3CwsfHzMzR0dfX3Nzh4ebm6+vw8PX1+vr//wAAAABMYXZjNjIuMTEAAAAAAAAAAAAAAAAkAusAAAAAAABRoUqfnYEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      'base64',
    );
    const tagsOgg = Buffer.from(
      'T2dnUwACAAAAAAAAAACzQyxwAAAAADUbGlMBE09wdXNIZWFkAQE4AYC7AAAAAABPZ2dTAAAAAAAAAAAAALNDLHABAAAAEmUA3wE9T3B1c1RhZ3MMAAAATGF2ZjYyLjMuMTAwAQAAAB0AAABlbmNvZGVyPUxhdmM2Mi4xMS4xMDAgbGlib3B1cw==',
      'base64',
    );
    const losslessWebp = Buffer.from(
      'UklGRiwAAABXRUJQVlA4TB8AAAAvhcJFAAfQxmqWr/8BAUnS//9kRP8z/vOf//zn/5sAAA==',
      'base64',
    );
    const lostWebp = Buffer.from(
      'UklGRiwAAABXRUJQVlA4TB8AAAAvhcJFAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==',
      'base64',
    );
    const prefixWebp = Buffer.from(
      'UklGRhIAAABXRUJQVlA4TAUAAAAvhcJFAAA=',
      'base64',
    );
    const rgbaLosslessWebp = Buffer.from(
      'UklGRgQBAABXRUJQVlA4TPgAAAAvH8AHEAmASNoffIWI/qcuAILwH64hBrz/IXAH4zaSpNST/ENGO0dnMEODGASW2rbl6Qc/jMIwCsMoDKOwIwg7grAjCKMwjIbD0XA4Goa7LgVpG7BoJwrbtm3QPW0YugKoBGq5Am4UxH7Nh6lJ+zszdKT9tc3JNqOeQNjm6d5n1hM4t4+eVVtguZ2FXVtgfRYGPguX6KPMnUkQ4CX6KHNnEQT4ij7K3NkEAf6ijzz3dJ9M9JHnnu5TKn2s36KnUfrYqQq9qcoVuCocZO54kLnjTeaOH5k7UjJ35GTuqMjc0ZK5+2XuXpm7lbn7ZO4embu/w53Y74hlAA==',
      'base64',
    );
    const lossyWebp = Buffer.from(
      'UklGRmwAAABXRUJQVlA4IGAAAAAQAgCdASoQABAAAUAmJbACdLoAAwgqfgYAAP7+klMtyw3lntB3fKAa6CtLJIlndgpE5frO6/Kwj6jPhqcGF//i53ksi4fv/3uFtD4C/zu0/8jTHQX/z8c9pg9PKD3AAAA=',
      'base64',
    );
    const validMp3 = Buffer.from(
      'SUQzBAAAAAAAIlRTU0UAAAAOAAADTGF2ZjYzLjEuMTAyAAAAAAAAAAAAAAD/+0DAAAAAAAAAAAAAAAAAAAAAAABJbmZvAAAADwAAAAQAAAP5AGJiYmJiYmJiYmJiYmJiYmJiYmJiYmJiYpaWlpaWlpaWlpaWlpaWlpaWlpaWlpaWlpbLy8vLy8vLy8vLy8vLy8vLy8vLy8vLy8vL/////////////////////////////////wAAAABMYXZmAAAAAAAAAAAAAAAAAAAAAAAkAkAAAAAAAAAD+dJckQAAAAAAAP/7UMQAAAXkA2VggAABLwWs+JMkIC60SQmUAwOmwHwfB8Hw9KHMplwfD/5TEF/4nB8EAx/xOfR/lwf/5QMf9IIO/y4PwpK5zTENMqgsFiRKqJEgEAZkERSSs0RRVQoQVBUFgaBoGn8RBUFQVBUFSx7iIGgaBoFQVO/Kg0DQNA0e+sFQVBYGg79QMgqCoKu/1ExBTUUzLjEwMaqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqr/+1LEIAPAAAGkAAAAIAAANIAAAASqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqkxBTUUzLjEwMaqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqv/7UsR+A8AAAaQAAAAgAAA0gAAABKqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq//tSxKGDwAABpAAAACAAADSAAAAEqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqo=',
      'base64',
    );
    const validOgg = Buffer.from(
      'T2dnUwACAAAAAAAAAABX9clKAAAAAAHhrosBHgF2b3JiaXMAAAAAAUAfAAAAAAAAsDYAAAAAAACZAU9nZ1MAAAAAAAAAAAAAV/XJSgEAAAALZ4aeC0D///////////+1A3ZvcmJpcw0AAABMYXZmNjAuMTYuMTAwAQAAAB8AAABlbmNvZGVyPUxhdmM2MC4zMS4xMDIgbGlidm9yYmlzAQV2b3JiaXMSQkNWAQAAAQAMUhQhJRlTSmMIlVJSKQUdY1BbRx1j1DlGIWQQU4hJGaV7TyqVWErIEVJYKUUdU0xTSZVSlilFHWMUU0ghU9YxZaFzFEuGSQklbE2udBZL6JljljFGHWPOWkqdY9YxRR1jUlJJoXMYOmYlZBQ6RsXoYnwwOpWiQii+x95S6S2FiluKvdcaU+sthBhLacEIYXPttdXcSmrFGGOMMcbF4lMogtCQVQAAAQAAQAQBQkNWAQAKAADCUAxFUYDQkFUAQAYAgAAURXEUx3EcR5IkywJCQ1YBAEAAAAIAACiO4SiSI0mSZFmWZVmWpnmWqLmqL/uuLuuu7eq6DoSGrAQAyAAAGIYhh95JzJBTkEkmKVXMOQih9Q455RRk0lLGmGKMUc6QUwwxBTGG0CmFENROOaUMIghDSJ1kziBLPejgYuc4EBqyIgCIAgAAjEGMIcaQcwxKBiFyjknIIETOOSmdlExKKK20lkkJLZXWIueclE5KJqW0FlLLpJTWQisFAAAEOAAABFgIhYasCACiAAAQg5BSSCnElGJOMYeUUo4px5BSzDnFmHKMMeggVMwxyByESCnFGHNOOeYgZAwq5hyEDDIBAAABDgAAARZCoSErAoA4AQCDJGmapWmiaGmaKHqmqKqiKKqq5Xmm6ZmmqnqiqaqmqrquqaqubHmeaXqmqKqeKaqqqaqua6qq64qqasumq9q26aq27MqybruyrNueqsq2qbqybqqubbuybOuuLNu65Hmq6pmm63qm6bqq69qy6rqy7Zmm64qqK9um68qy68q2rcqyrmum6bqiq9quqbqy7cqubbuyrPum6+q26sq6rsqy7tu2rvuyrQu76Lq2rsqurquyrOuyLeu2bNtCyfNU1TNN1/VM03VV17Vt1XVtWzNN1zVdV5ZF1XVl1ZV1XXVlW/dM03VNV5Vl01VlWZVl3XZlV5dF17VtVZZ9XXVlX5dt3fdlWdd903V1W5Vl21dlWfdlXfeFWbd93VNVWzddV9dN19V9W9d9YbZt3xddV9dV2daFVZZ139Z9ZZh1nTC6rq6rtuzrqizrvq7rxjDrujCsum38rq0Lw6vrxrHrvq7cvo9q277w6rYxvLpuHLuwG7/t+8axqaptm66r66Yr67ps675v67pxjK6r66os+7rqyr5v67rw674vDKPr6roqy7qw2rKvy7ouDLuuG8Nq28Lu2rpwzLIuDLfvK8evC0PVtoXh1XWjq9vGbwvD0jd2vgAAgAEHAIAAE8pAoSErAoA4AQAGIQgVYxAqxiCEEFIKIaRUMQYhYw5KxhyUEEpJIZTSKsYgZI5JyByTEEpoqZTQSiilpVBKS6GU1lJqLabUWgyhtBRKaa2U0lpqKbbUUmwVYxAy56RkjkkopbRWSmkpc0xKxqCkDkIqpaTSSkmtZc5JyaCj0jlIqaTSUkmptVBKa6GU1kpKsaXSSm2txRpKaS2k0lpJqbXUUm2ttVojxiBkjEHJnJNSSkmplNJa5pyUDjoqmYOSSimplZJSrJiT0kEoJYOMSkmltZJKK6GU1kpKsYVSWmut1ZhSSzWUklpJqcVQSmuttRpTKzWFUFILpbQWSmmttVZrai22UEJroaQWSyoxtRZjba3FGEppraQSWympxRZbja21WFNLNZaSYmyt1dhKLTnWWmtKLdbSUoyttZhbTLnFWGsNJbQWSmmtlNJaSq3F1lqtoZTWSiqxlZJabK3V2FqMNZTSYikptZBKbK21WFtsNaaWYmyx1VhSizHGWHNLtdWUWouttVhLKzXGGGtuNeVSAADAgAMAQIAJZaDQkJUAQBQAAGAMY4xBaBRyzDkpjVLOOSclcw5CCCllzkEIIaXOOQiltNQ5B6GUlEIpKaUUWyglpdZaLAAAoMABACDABk2JxQEKDVkJAEQBACDGKMUYhMYgpRiD0BijFGMQKqUYcw5CpRRjzkHIGHPOQSkZY85BJyWEEEIppYQQQiillAIAAAocAAACbNCUWByg0JAVAUAUAABgDGIMMYYgdFI6KRGETEonpZESWgspZZZKiiXGzFqJrcTYSAmthdYyayXG0mJGrcRYYioAAOzAAQDswEIoNGQlAJAHAEAYoxRjzjlnEGLMOQghNAgx5hyEECrGnHMOQggVY845ByGEzjnnIIQQQueccxBCCKGDEEIIpZTSQQghhFJK6SCEEEIppXQQQgihlFIKAAAqcAAACLBRZHOCkaBCQ1YCAHkAAIAxSjknJaVGKcYgpBRboxRjEFJqrWIMQkqtxVgxBiGl1mLsIKTUWoy1dhBSai3GWkNKrcVYa84hpdZirDXX1FqMtebce2otxlpzzrkAANwFBwCwAxtFNicYCSo0ZCUAkAcAQCCkFGOMOYeUYowx55xDSjHGmHPOKcYYc8455xRjjDnnnHOMMeecc845xphzzjnnnHPOOeegg5A555xz0EHonHPOOQghdM455xyEEAoAACpwAAAIsFFkc4KRoEJDVgIA4QAAgDGUUkoppZRSSqijlFJKKaWUUgIhpZRSSimllFJKKaWUUkoppZRSSimllFJKKaWUUkoppZRSSimllFJKKaWUUkoppZRSSimllFJKKaWUUkoppZRSSimllFJKKaWUUkoppZRSSimllFJKKaWUUkoppZRSSimllFJKKaWUUkoplVJKKaWUUkoppZRSSimlACDfCgcA/wcbZ1hJOiscDS40ZCUAEA4AABjDGISMOSclpYYxCKV0TkpJJTWMQSilcxJSSimD0FpqpaTSUkoZhJRiCyGVlFoKpbRWaymptZRSKCnFGktKqaXWMuckpJJaS622mDkHpaTWWmqtxRBCSrG11lJrsXVSUkmttdZabS2klFprLcbWYmwlpZZaa6nF1lpMqbUWW0stxtZiS63F2GKLMcYaCwDgbnAAgEiwcYaVpLPC0eBCQ1YCACEBAAQySjnnnIMQQgghUoox56CDEEIIIURKMeacgxBCCCGEjDHnIIQQQgihlJAx5hyEEEIIIYRSOucghFBKCaWUUkrnHIQQQgillFJKCSGEEEIopZRSSikhhBBKKaWUUkopJYQQQiillFJKKaWEEEIopZRSSimllBBCKKWUUkoppZQSQgihlFJKKaWUUkIIpZRSSimllFJKKCGEUkoppZRSSgkllFJKKaWUUkopIZRSSimllFJKKaUAAIADBwCAACPoJKPKImw04cIDEAAAAAIAAkwAgQGCglEIAoQRCAAAAAAACAD4AABICoCIiGjmDA4QEhQWGBocHiAiJAAAAAAAAAAAAAAAAARPZ2dTAASQAQAAAAAAAFf1yUoCAAAAUqPUDwMSFBOemJnTlTewrwAAANBCC83Y+AummZlzN14BwBYAAACwpmnahuMtAJLNUFjJG/gaAABAjDHCk34PdQA=',
      'base64',
    );
    const validFlac = Buffer.from(
      'ZkxhQ4AAACIBAAEAAAAAAAIVAfQA8AAAAAAAAAAAAAAAAAAAAAAAAAAA//iECACCFgAABWsKMgnJ9t98T2NQmDIMopHF/SXGwybMEySndqDm9ZhEgYBnFY9EdTZK7IkuTPLF7purwFgQhdGcWz+U1xcqF/lqZpckGrcOuTzycujIMAiltnUKVdpWmaX5Hr/XmEY6CoM4wiWZXBG/7hKMyTFJ1l98N8NYojGMwnm54RXW0yXMcySjcP7I8jEJwwjKKh3ISc1WCR7l+ZpVvNG0uUvCKLo0CyfCcrL9XkGXJmlq/VLb3SiIAtjOLohFdiVqdeJcmOX5ErXNoks7iuM4wCQYGxLotzlOZpgkqyd+OQDiKRzKMYnmZ4Qvu1ShMUyydbffE9jUJgyDKKRxf0lxsMmzBMkp3ag5vWYRIGAZxWPRHU2SuyJLkzyxe6bq8BYEIXRnFs/lNcXKhf5agDjA//hkCAHf5RYHtAv/Dt8J1bh1yeeRdGQYBFLbOoUq7StM0vyPX+vMIx0FQZxhEsyuCN/3CUZkmKTrL74b4axRGMZhPNzwiutpkuY5kuUbh/ZHkYhOGEZRUO5CTmqwSPL8zSreaNpcpeEUXRoFk+E5WX6vIMuTNLV+qW3ulEQBbGcXRCK7ErU68S5McvyJda5tElncVxnGASDA2JdFucpzNMElWTvxyAcRSGUYxPMzwhfdqlCYplk62++J7GoTBkGUUji/pLjYZNmCZJTu1BvN6zCJAwDOKx6I6myV2RJcmeWL3TdXgLAhC6M4tn8pri5UL/LUzS5INW4dcnnkXRkGARS2zqFKu0rTNL8j1/rzAHRj',
      'base64',
    );
    // Construct sync.flac dynamically using the Codex metadata-walk + 4-byte sync rule
    const syncFlac = (() => {
      let p = 4;
      while (true) {
        const last = (validFlac[p]! & 0x80) !== 0;
        const len = (validFlac[p + 1]! << 16) | (validFlac[p + 2]! << 8) | validFlac[p + 3]!;
        p += 4 + len;
        if (last) break;
      }
      return validFlac.subarray(0, p + 4);
    })();
    const fastMp4 = Buffer.from(
      'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAMxbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAFAAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAlt0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAFAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAABAAAAAQAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAABQAAAAAAABAAAAAAHTbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAyAAAABABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABfm1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAT5zdGJsAAAAvnN0c2QAAAAAAAAAAQAAAK5hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAABAAEABIAAAASAAAAAAAAAABFUxhdmM2MC4zMS4xMDIgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANGF2Y0MBZAAK/+EAF2dkAAqs2V7ARAAAAwAEAAADAMg8SJZYAQAGaOvjyyLA/fj4AAAAABBwYXNwAAAAAQAAAAEAAAAUYnRydAAAAAAAARuYAAEbmAAAABhzdHRzAAAAAAAAAAEAAAACAAACAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAACAAAAAQAAABxzdHN6AAAAAAAAAAAAAAACAAACygAAAAwAAAAUc3RjbwAAAAAAAAABAAADYQAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNjAuMTYuMTAwAAAACGZyZWUAAALebWRhdAAAAq4GBf//qtxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjQgcjMxMDggMzFlMTlmOSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjMgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMTMgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0xIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MyBiX3B5cmFtaWQ9MiBiX2FkYXB0PTEgYl9iaWFzPTAgZGlyZWN0PTEgd2VpZ2h0Yj0xIG9wZW5fZ29wPTAgd2VpZ2h0cD0yIGtleWludD0yNTAga2V5aW50X21pbj0yNSBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTQwIHJjPWNyZiBtYnRyZWU9MSBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAABRliIQAL//+21vzLJYKKrDJscLmsQAAAAhBmiFsQr/+wA==',
      'base64',
    );
    const mdatTagIdx = fastMp4.indexOf('mdat');
    assert.ok(mdatTagIdx >= 4);
    const fullEofMp4 = Buffer.from(fastMp4);
    fullEofMp4.writeUInt32BE(0, mdatTagIdx - 4);
    const eofMp4 = fullEofMp4.subarray(0, mdatTagIdx + 5); // 1-byte mdat payload

    try {
      const proj = await createBlankProject(db, { title: 'R6-01..R6-03 Missing Blobs' });
      const pid = proj.project.id;

      await db.insert(schema.sources).values([
        {
          id: 'SRC-R6-AUD',
          projectId: pid,
          title: 'R6 Missing Audio',
          filename: 'recording.mp3',
          modality: 'audio',
          mimeType: 'audio/mpeg',
          blobKey: null,
          hasBlob: false,
          sizeBytes: validMp3.byteLength,
          mediaUrl: null,
          included: true,
          sortOrder: 0,
        },
        {
          id: 'SRC-R6-VID',
          projectId: pid,
          title: 'R6 Missing Video',
          filename: 'silent.mp4',
          modality: 'video',
          mimeType: 'video/mp4',
          blobKey: null,
          hasBlob: false,
          sizeBytes: fullEofMp4.byteLength,
          mediaUrl: null,
          included: true,
          sortOrder: 1,
        },
        {
          id: 'SRC-R6-IMG',
          projectId: pid,
          title: 'R6 Missing WebP',
          filename: 'diagram.webp',
          modality: 'image',
          mimeType: 'image/webp',
          blobKey: null,
          hasBlob: false,
          sizeBytes: losslessWebp.byteLength,
          mediaUrl: null,
          imageUrl: null,
          included: true,
          sortOrder: 2,
        },
      ]);
      await db
        .update(schema.projects)
        .set({
          uiStateJson: {
            missingBlobSourceIds: ['SRC-R6-AUD', 'SRC-R6-VID', 'SRC-R6-IMG'],
          },
        })
        .where(eq(schema.projects.id, pid));

      const shaBeforeRejects = await compute16TableDbSha256(appInstance.dbCtx);

      const postRebind = (sourceId: string, bytes: Buffer, mime: string, fname: string) => {
        const fd = new FormData();
        fd.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), fname);
        return fetch(`${origin}/api/projects/${pid}/sources/${sourceId}/rebind-blob`, {
          method: 'POST',
          body: fd,
        });
      };

      // Reject all 6 Codex R6 bad fixtures with 422 INVALID_MEDIA, 0 blobs, and identical 16-table DB SHA-256
      for (const bad of [
        { sourceId: 'SRC-R6-AUD', bytes: infoMp3, mime: 'audio/mpeg', fname: 'info.mp3' },
        { sourceId: 'SRC-R6-AUD', bytes: tagsOgg, mime: 'audio/ogg', fname: 'tags.ogg' },
        { sourceId: 'SRC-R6-AUD', bytes: syncFlac, mime: 'audio/flac', fname: 'sync.flac' },
        { sourceId: 'SRC-R6-VID', bytes: eofMp4, mime: 'video/mp4', fname: 'eof.mp4' },
        { sourceId: 'SRC-R6-IMG', bytes: lostWebp, mime: 'image/webp', fname: 'lost.webp' },
        { sourceId: 'SRC-R6-IMG', bytes: prefixWebp, mime: 'image/webp', fname: 'prefix.webp' },
      ]) {
        const res = await postRebind(bad.sourceId, bad.bytes, bad.mime, bad.fname);
        assert.equal(res.status, 422, `Expected 422 for ${bad.fname}`);
        const err = (await res.json()) as { errorCode: string };
        assert.equal(err.errorCode, 'INVALID_MEDIA', `Expected INVALID_MEDIA for ${bad.fname}`);
      }

      assert.equal(countFilesRecursive(tempBlobsDir), 0);
      assert.equal(await compute16TableDbSha256(appInstance.dbCtx), shaBeforeRejects);

      const wsMid = (await (await fetch(`${origin}/api/projects/${pid}/workspace`)).json()) as {
        workspace: ImportProjectResponse['workspace'];
      };
      assert.equal(wsMid.workspace.sources.length, 3);
      for (const src of wsMid.workspace.sources) {
        assert.equal(src.hasBlob, false);
        assert.equal(src.missingOriginalBlob, true);
      }

      // Accept valid masters across MP3, OGG, FLAC, full-eof MP4, lossless WebP, RGBA lossless WebP, and lossy WebP
      for (const ok of [
        { sourceId: 'SRC-R6-AUD', bytes: validMp3, mime: 'audio/mpeg', fname: 'recording.mp3', expectedMissing: 2 },
        { sourceId: 'SRC-R6-AUD', bytes: validOgg, mime: 'audio/ogg', fname: 'sound.ogg', expectedMissing: 2 },
        { sourceId: 'SRC-R6-AUD', bytes: validFlac, mime: 'audio/flac', fname: 'voice.flac', expectedMissing: 2 },
        { sourceId: 'SRC-R6-VID', bytes: fullEofMp4, mime: 'video/mp4', fname: 'full-eof.mp4', expectedMissing: 1 },
        { sourceId: 'SRC-R6-IMG', bytes: losslessWebp, mime: 'image/webp', fname: 'lossless.webp', expectedMissing: 0 },
        { sourceId: 'SRC-R6-IMG', bytes: rgbaLosslessWebp, mime: 'image/webp', fname: 'rgba-lossless.webp', expectedMissing: 0 },
        { sourceId: 'SRC-R6-IMG', bytes: lossyWebp, mime: 'image/webp', fname: 'photo.webp', expectedMissing: 0 },
      ]) {
        const res = await postRebind(ok.sourceId, ok.bytes, ok.mime, ok.fname);
        assert.equal(res.status, 200, `Expected 200 for ${ok.fname}`);
        const body = (await res.json()) as RebindSourceBlobResponse;
        assert.equal(body.source.hasBlob, true);
        assert.equal(body.source.missingOriginalBlob, false);
        assert.equal(body.missingBlobSources.length, ok.expectedMissing);
        assert.equal(body.missingBlobSourceCount, ok.expectedMissing);
        assert.ok(body.source.mediaUrl);

        const mediaRes = await fetch(`${origin}${body.source.mediaUrl}`);
        assert.equal(mediaRes.status, 200);
        const downloaded = Buffer.from(await mediaRes.arrayBuffer());
        assert.equal(downloaded.equals(ok.bytes), true, `Media round-trip mismatch for ${ok.fname}`);
      }
    } finally {
      await closeServer();
      await appInstance.close();
      fs.rmSync(tempBlobsDir, { recursive: true, force: true });
    }
  });

  it('R6-04: handles UTF-8 BOM across duplicate/escaped keys, inner-space 57,419 B vs 65,536/65,537 B outer bounds (create_new & 116-char overwrite_existing), and fails closed on non-object JSON', async () => {
    const appInstance = await createApp({
      inMemory: true,
      enableFrontend: false,
      seedOnBoot: false,
      mode: 'api_only',
    });
    const { origin, closeServer } = await startTestServer(appInstance);
    const db = appInstance.dbCtx.db;

    const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
    const withBom = (text: string): Buffer => Buffer.concat([UTF8_BOM, Buffer.from(text, 'utf8')]);

    const buildExactBundle = (base: ProjectExportBundle, targetBytes: number): ProjectExportBundle => {
      const cloned = cloneBundle(base) as ProjectExportBundle;
      cloned.artifacts[0]!.markdownContent = '';
      const baseBytes = Buffer.byteLength(JSON.stringify(cloned), 'utf8');
      const padBytes = targetBytes - baseBytes;
      assert.ok(padBytes >= 0, `Base bundle ${baseBytes} B exceeds target ${targetBytes} B`);
      cloned.artifacts[0]!.markdownContent = 'B'.repeat(padBytes);
      assert.equal(Buffer.byteLength(JSON.stringify(cloned), 'utf8'), targetBytes);
      return cloned;
    };

    const wrapBomRawBundle = (
      rawBundleJson: string,
      opts: {
        key?: string;
        prefixExtra?: string;
        mode: 'create_new' | 'overwrite_existing';
        targetProjectId?: string;
        targetEnvelopeBytes: number;
      },
    ): Buffer => {
      const keyToken = opts.key ? `"${opts.key}"` : '"bundle"';
      const targetPart = opts.targetProjectId
        ? `,"targetProjectId":${JSON.stringify(opts.targetProjectId)}`
        : '';
      const prefix = `{${opts.prefixExtra ?? ''}${keyToken}:`;
      const middle = `,"mode":"${opts.mode}"${targetPart},"title":"`;
      const suffix = '"}';
      const baseEnvelopeBytes =
        3 +
        Buffer.byteLength(prefix, 'utf8') +
        Buffer.byteLength(middle, 'utf8') +
        Buffer.byteLength(suffix, 'utf8');
      const padBytes = opts.targetEnvelopeBytes - baseEnvelopeBytes;
      assert.ok(padBytes >= 0, `Base BOM envelope ${baseEnvelopeBytes} B > ${opts.targetEnvelopeBytes} B`);
      const wrapped = withBom(`${prefix}${rawBundleJson}${middle}${'P'.repeat(padBytes)}${suffix}`);
      assert.equal(
        wrapped.byteLength - Buffer.byteLength(rawBundleJson, 'utf8'),
        opts.targetEnvelopeBytes,
      );
      return wrapped;
    };

    try {
      const baseProj = await createBlankProject(db, { title: 'R6-04 BOM Base' });
      await db.insert(schema.artifacts).values({
        id: 'ART-R604-BASE',
        projectId: baseProj.project.id,
        kind: 'framework',
        versionNo: 1,
        title: 'R6-04 Artifact',
        subtitle: 'UTF-8 BOM byte boundary check',
        generatedAtVersion: 1,
        groundedNodeCount: 0,
        groundedEdgeCount: 0,
        sectionsJson: [],
        evidenceGapsJson: [],
        markdownContent: '',
      });
      const rawBaseBundle = (await (
        await fetch(`${origin}/api/projects/${baseProj.project.id}/export`)
      ).json()) as ProjectExportBundle;

      const compact57418 = JSON.stringify(buildExactBundle(rawBaseBundle, 57_418));
      const innerSpace57419 = `{ ${compact57418.slice(1)}`;
      assert.equal(Buffer.byteLength(innerSpace57419, 'utf8'), 57_419);

      const compact57419 = JSON.stringify(buildExactBundle(rawBaseBundle, 57_419));
      assert.equal(Buffer.byteLength(compact57419, 'utf8'), 57_419);

      const smallBundleJson = JSON.stringify(rawBaseBundle);

      const longTargetId = `long-${'p'.repeat(111)}`;
      assert.equal(longTargetId.length, 116);
      await db.insert(schema.projects).values({
        id: longTargetId,
        title: 'Protected 116-Char Target R6-04',
        description: 'Must stay immutable on BOM 400/413 rejections',
        caseDossierTitle: 'Protected 116-Char BOM Dossier',
      });

      const cleanupCreated = async (res: Response) => {
        const body = (await res.json()) as ImportProjectResponse;
        await fetch(`${origin}/api/projects/${body.project.id}`, { method: 'DELETE' });
      };

      const shaBeforeRejects = await compute16TableDbSha256(appInstance.dbCtx);

      // 1-4: duplicate-key & escaped-duplicate with UTF-8 BOM across create_new & overwrite_existing -> 400 BAD_REQUEST + 0 writes
      for (const mode of ['create_new', 'overwrite_existing'] as const) {
        const targetProjectId = mode === 'overwrite_existing' ? longTargetId : undefined;
        for (const dupSpec of [
          { label: 'duplicate-key', prefixExtra: '"bundle":null,', key: 'bundle' },
          { label: 'escaped-duplicate', prefixExtra: '"bundle":{},', key: '\\u0062undle' },
        ]) {
          const bodyBuf = wrapBomRawBundle(smallBundleJson, {
            prefixExtra: dupSpec.prefixExtra,
            key: dupSpec.key,
            mode,
            targetProjectId,
            targetEnvelopeBytes: 256,
          });
          const res = await fetch(`${origin}/api/projects/import`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: new Uint8Array(bodyBuf),
          });
          assert.equal(res.status, 400, `Expected 400 for BOM ${dupSpec.label} (${mode})`);
          assert.equal(((await res.json()) as { errorCode: string }).errorCode, 'BAD_REQUEST');
          assert.equal(await compute16TableDbSha256(appInstance.dbCtx), shaBeforeRejects);
        }
      }

      // Fail-closed non-object JSON & double-BOM -> 400 + 0 DB writes
      for (const badNonObj of [withBom('[]'), Buffer.from('[]', 'utf8'), withBom('\uFEFF{}')]) {
        const res = await fetch(`${origin}/api/projects/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: new Uint8Array(badNonObj),
        });
        assert.equal(res.status, 400);
        assert.equal(await compute16TableDbSha256(appInstance.dbCtx), shaBeforeRejects);
      }

      // 5-10 (+ 65,537 B 413 checks): inner-space, escaped-key, & pad with UTF-8 BOM across create_new & 116-char overwrite_existing
      for (const scenario of [
        { label: 'inner-space', bundle: innerSpace57419, key: 'bundle' },
        { label: 'escaped-key', bundle: innerSpace57419, key: '\\u0062undle' },
        { label: 'pad', bundle: compact57419, key: 'bundle' },
      ]) {
        const shaBefore413 = await compute16TableDbSha256(appInstance.dbCtx);
        for (const mode of ['create_new', 'overwrite_existing'] as const) {
          const targetProjectId = mode === 'overwrite_existing' ? longTargetId : undefined;
          const overBuf = wrapBomRawBundle(scenario.bundle, {
            key: scenario.key,
            mode,
            targetProjectId,
            targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES + 1,
          });
          const overRes = await fetch(`${origin}/api/projects/import`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: new Uint8Array(overBuf),
          });
          assert.equal(overRes.status, 413, `Expected 413 for BOM ${scenario.label} (${mode})`);
          const overErr = (await overRes.json()) as {
            errorCode: string;
            actualEnvelopeBytes: number;
            limitBytes: number;
            excessBytes: number;
          };
          assert.equal(overErr.errorCode, 'PAYLOAD_TOO_LARGE');
          assert.equal(overErr.limitBytes, PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES);
          assert.equal(overErr.actualEnvelopeBytes, 65_537);
          assert.equal(overErr.excessBytes, 1);
          assert.equal(await compute16TableDbSha256(appInstance.dbCtx), shaBefore413);
        }

        const createBuf = wrapBomRawBundle(scenario.bundle, {
          key: scenario.key,
          mode: 'create_new',
          targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
        });
        const createRes = await fetch(`${origin}/api/projects/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: new Uint8Array(createBuf),
        });
        assert.equal(createRes.status, 201, `Expected 201 for BOM ${scenario.label} (create_new)`);
        await cleanupCreated(createRes);

        const owBuf = wrapBomRawBundle(scenario.bundle, {
          key: scenario.key,
          mode: 'overwrite_existing',
          targetProjectId: longTargetId,
          targetEnvelopeBytes: PROJECT_BACKUP_IMPORT_ENVELOPE_HEADROOM_BYTES,
        });
        const owRes = await fetch(`${origin}/api/projects/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: new Uint8Array(owBuf),
        });
        assert.equal(owRes.status, 200, `Expected 200 for BOM ${scenario.label} (overwrite_existing)`);
      }
    } finally {
      await closeServer();
      await appInstance.close();
    }
  });
});


