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
    const validJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]);
    const validWebp = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
      Buffer.from('WEBP', 'ascii'),
      Buffer.from('VP8 ', 'ascii'),
      Buffer.from([0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
    ]);
    const validGif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'binary');
    const validBmp = Buffer.concat([Buffer.from('BM', 'ascii'), Buffer.alloc(12, 0)]);
    const validPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii');
    const validWav = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from('WAVE', 'ascii'),
      Buffer.from('fmt ', 'ascii'),
      Buffer.alloc(24, 0),
    ]);
    const validMp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftyp', 'ascii'),
      Buffer.from('isom', 'ascii'),
      Buffer.alloc(12, 0),
    ]);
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
});

