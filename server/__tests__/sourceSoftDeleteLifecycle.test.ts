import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { eq } from 'drizzle-orm';
import { BOOTSTRAP_SQL } from '../db/bootstrapSql';
import { createDatabase, schema, type AppDatabase, type DatabaseContext } from '../db/client';
import {
  computeBufferSha256,
  emptyTrashInDb,
  findActiveDuplicateBySha256,
  findDuplicateSourceGroupsInProject,
  isBlobReferencedAnywhere,
  listTrashedSourcesInDb,
  permanentlyDeleteSourceInDb,
  restoreSourceInDb,
  softDeleteConfirmedDuplicateSourcesInDb,
  softDeleteSourceInDb,
  SourceNotTrashedError,
  SourceRestoreAmbiguousError,
  SourceRestoreBatchMismatchError,
  TrashEmptyError,
} from '../db/sourceLifecycle';
import {
  createBlankProject,
  exportProjectBundle,
  hydrateWorkspaceState,
  listProjects,
  rebindSourceBlobInDb,
  SourceNotFoundError,
} from '../db/workspaceHydrator';
import { curationScoperSkill } from '../skills/curation-scoper/handler';
import { epistemicAuditorSkill } from '../skills/epistemic-auditor/handler';
import { kgExtractorResolverSkill } from '../skills/kg-extractor-resolver/handler';
import { CurateFirstGateError, ontologyArchitectSkill } from '../skills/ontology-architect/handler';
import type { ModelRouterInterface } from '../skills/types';
import { LocalFsBlobStorage, type BlobStorageAdapter } from '../storage/blobStorage';
import { deriveKnowledgeGraph } from '../../src/domain/workspace';

function makeVec768(seed: number): number[] {
  const vec = new Array<number>(768).fill(0);
  vec[seed % 768] = 0.8;
  vec[(seed + 7) % 768] = 0.6;
  return vec;
}

function makeMockRouter(onPrompt?: (schemaName: string, userPrompt: string) => unknown): ModelRouterInterface {
  return {
    async isSlotConfigured() {
      return true;
    },
    async getOnboardingStatus() {
      return { configured: true, allSlotsConfigured: true } as never;
    },
    async generateStructured(input) {
      const data = onPrompt ? onPrompt(input.schemaName, input.userPrompt) : {};
      return {
        data: data as never,
        providerId: 'mock-provider',
        modelId: 'mock-model',
        rawText: JSON.stringify(data),
        latencyMs: 1,
      };
    },
    async embedTexts(texts) {
      return {
        vectors: texts.map((_, i) => makeVec768(i + 1)),
        modelId: 'mock-embed',
        embeddingSpaceId: 'mock-embed-768',
      };
    },
  };
}

function makeTrackingBlobStorage(inner: BlobStorageAdapter) {
  const deletedCalls: Array<{ projectId: string; blobKey: string }> = [];
  const wrapped: BlobStorageAdapter = {
    mode: inner.mode,
    putBlob: (input) => inner.putBlob(input),
    getBlobStreamUrl: (p, k, m) => inner.getBlobStreamUrl(p, k, m),
    readBlobBuffer: (p, k) => inner.readBlobBuffer(p, k),
    deleteProjectBlobs: (p) => inner.deleteProjectBlobs(p),
    async deleteBlob(projectId, blobKey) {
      deletedCalls.push({ projectId, blobKey });
      await inner.deleteBlob?.(projectId, blobKey);
    },
  };
  return { wrapped, deletedCalls };
}

async function seedOntology(db: AppDatabase, projectId: string) {
  await db.insert(schema.ontologyEntityTypes).values([
    { id: `${projectId}-ET-1`, projectId, name: 'Concept', color: 'teal', description: 'Concept', examples: '', origin: 'agent', sortOrder: 0 },
  ]);
  await db.insert(schema.ontologyRelationTypes).values([
    {
      id: `${projectId}-RT-1`, projectId, name: 'LINKS_TO', label: 'links to',
      fromTypeId: `${projectId}-ET-1`, toTypeId: `${projectId}-ET-1`,
      description: 'Links', isSymmetric: false, origin: 'agent', sortOrder: 0,
    },
  ]);
  await db.insert(schema.ontologyLenses).values({
    id: `${projectId}-LENS-1`, projectId, slug: 'default', name: 'Default Lens', shortLabel: 'Default',
    tagline: '', description: '', origin: 'agent', sortOrder: 0,
  });
  await db.insert(schema.lensTypeMemberships).values([
    { id: `${projectId}-LTM-1`, projectId, lensId: `${projectId}-LENS-1`, memberKind: 'entity', entityTypeId: `${projectId}-ET-1`, sortOrder: 0 },
    { id: `${projectId}-LTM-2`, projectId, lensId: `${projectId}-LENS-1`, memberKind: 'relation', relationTypeId: `${projectId}-RT-1`, sortOrder: 0 },
  ]);
  await db.update(schema.projects)
    .set({ ontologyColdStart: false, activeLensId: 'default', schemaVersion: 1 })
    .where(eq(schema.projects.id, projectId));
}

async function seedSourceWithSlice(
  db: AppDatabase,
  opts: {
    projectId: string;
    sourceId: string;
    title: string;
    filename: string;
    sliceId: string;
    text: string;
    blobKey?: string | null;
    contentSha256?: string | null;
    embeddingSeed?: number;
    focused?: boolean;
    included?: boolean;
  },
) {
  await db.insert(schema.sources).values({
    id: opts.sourceId,
    projectId: opts.projectId,
    title: opts.title,
    filename: opts.filename,
    modality: 'document',
    blobKey: opts.blobKey ?? null,
    hasBlob: Boolean(opts.blobKey),
    contentSha256: opts.contentSha256 ?? null,
    included: opts.included ?? true,
    isStagedPreset: false,
    meta: 'DOC',
    summary: opts.text,
    dateRecorded: '2026-01-01',
  });
  await db.insert(schema.sourceAnchors).values({
    id: `${opts.sourceId}-ANC`,
    projectId: opts.projectId,
    sourceId: opts.sourceId,
    anchorKind: 'paragraph',
    locator: 'Page 1',
    rawText: opts.text,
    sortOrder: 0,
  });
  await db.insert(schema.dataSlices).values({
    id: opts.sliceId,
    projectId: opts.projectId,
    sourceId: opts.sourceId,
    anchorId: `${opts.sourceId}-ANC`,
    method: 'text_span',
    locator: 'Page 1',
    headline: opts.title,
    summary: opts.text,
    rawQuote: opts.text,
    focused: opts.focused ?? true,
    isStagedPreset: false,
    embedding: opts.embeddingSeed !== undefined ? makeVec768(opts.embeddingSeed) : null,
    embeddingSpaceId: opts.embeddingSeed !== undefined ? 'mock-embed-768' : null,
    sortOrder: 0,
  });
}

describe('Pack A: sourceSoftDeleteLifecycle', () => {
  let tmpRoot = '';
  let dbCtx: DatabaseContext;
  let db: AppDatabase;
  let rawBlobs: LocalFsBlobStorage;

  const origHome = process.env.HOME;
  const origTmp = process.env.TMPDIR;
  const origDataDir = process.env.FIELDNOTES_DATA_DIR;
  const origPgDataDir = process.env.FIELDNOTES_PGDATA_DIR;

  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fn-hq22-db-'));
    process.env.HOME = tmpRoot;
    process.env.TMPDIR = tmpRoot;
    process.env.FIELDNOTES_DATA_DIR = path.join(tmpRoot, 'data');
    process.env.FIELDNOTES_PGDATA_DIR = path.join(tmpRoot, 'pgdata');
    rawBlobs = new LocalFsBlobStorage(path.join(tmpRoot, 'data', 'blobs'));
    dbCtx = await createDatabase({ inMemory: true, runBootstrap: true });
    db = dbCtx.db;
  });

  after(async () => {
    await dbCtx?.close();
    if (origHome === undefined) delete process.env.HOME;
    else process.env.HOME = origHome;
    if (origTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = origTmp;
    if (origDataDir === undefined) delete process.env.FIELDNOTES_DATA_DIR;
    else process.env.FIELDNOTES_DATA_DIR = origDataDir;
    if (origPgDataDir === undefined) delete process.env.FIELDNOTES_PGDATA_DIR;
    else process.env.FIELDNOTES_PGDATA_DIR = origPgDataDir;
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('1) migration idempotency adds deleted_at and content_sha256 on legacy DB without error', async () => {
    const legacyCtx = await createDatabase({ inMemory: true, runBootstrap: false });
    try {
      await legacyCtx.execRaw(`
        CREATE EXTENSION IF NOT EXISTS vector;
        CREATE TABLE projects (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          case_dossier_title TEXT NOT NULL,
          is_case04_seed BOOLEAN NOT NULL DEFAULT FALSE,
          is_active BOOLEAN NOT NULL DEFAULT FALSE,
          active_stage TEXT NOT NULL DEFAULT 'sources',
          active_lens_id TEXT,
          ontology_cold_start BOOLEAN NOT NULL DEFAULT TRUE,
          schema_version INTEGER NOT NULL DEFAULT 1,
          embedding_model_id TEXT,
          ui_state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE sources (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          filename TEXT NOT NULL,
          modality TEXT NOT NULL,
          mime_type TEXT,
          blob_key TEXT,
          has_blob BOOLEAN NOT NULL DEFAULT FALSE,
          size_bytes INTEGER,
          media_url TEXT,
          image_url TEXT,
          included BOOLEAN NOT NULL DEFAULT TRUE,
          is_staged_preset BOOLEAN NOT NULL DEFAULT FALSE,
          preset_id TEXT,
          meta TEXT NOT NULL DEFAULT '',
          summary TEXT NOT NULL DEFAULT '',
          date_recorded TEXT NOT NULL DEFAULT '',
          duration_sec DOUBLE PRECISION,
          waveform_json JSONB,
          ingest_status TEXT NOT NULL DEFAULT 'ready',
          ingest_error TEXT,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      // Run bootstrap twice to verify full idempotency
      await legacyCtx.execRaw(BOOTSTRAP_SQL);
      await legacyCtx.execRaw(BOOTSTRAP_SQL);
      const cols = await legacyCtx.db.execute(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'sources' AND column_name IN ('deleted_at', 'content_sha256')`,
      );
      const names = new Set((cols.rows as Array<{ column_name: string }>).map((r) => r.column_name));
      assert.ok(names.has('deleted_at'));
      assert.ok(names.has('content_sha256'));
    } finally {
      await legacyCtx.close();
    }
  });

  it('2 & 3) soft-delete hides source/slices/orphans, keeps multi-source edges/artifacts/vectors/blobs, and restore is 100% lossless', async () => {
    const { project } = await createBlankProject(db, { id: 'p-soft-restore', title: 'Soft Delete Project' });
    const pid = project.id;
    await seedOntology(db, pid);

    const blobBuf = Buffer.from('source A original bytes');
    const stored = await rawBlobs.putBlob({ projectId: pid, filename: 'a.txt', mimeType: 'text/plain', buffer: blobBuf });
    const shaA = computeBufferSha256(blobBuf);

    await seedSourceWithSlice(db, {
      projectId: pid, sourceId: 'SRC-A', title: 'Source A', filename: 'a.txt',
      sliceId: 'SLC-A', text: 'Alpha only claim', blobKey: stored.blobKey, contentSha256: shaA, embeddingSeed: 3,
    });
    await seedSourceWithSlice(db, {
      projectId: pid, sourceId: 'SRC-B', title: 'Source B', filename: 'b.txt',
      sliceId: 'SLC-B', text: 'Beta claim', embeddingSeed: 11,
    });

    const et = `${pid}-ET-1`;
    const rt = `${pid}-RT-1`;
    await db.insert(schema.canonicalNodes).values([
      { id: 'N-SHARED', projectId: pid, canonicalName: 'Shared Node', primaryTypeId: et, layoutX: 10, layoutY: 10 },
      { id: 'N-ONLY-A', projectId: pid, canonicalName: 'Only A Node', primaryTypeId: et, layoutX: 20, layoutY: 20 },
      { id: 'N-ONLY-B', projectId: pid, canonicalName: 'Only B Node', primaryTypeId: et, layoutX: 30, layoutY: 30 },
    ]);
    await db.insert(schema.entityMentions).values([
      { id: 'M-A-SHARED', projectId: pid, canonicalNodeId: 'N-SHARED', canonicalName: 'Shared Node', entityTypeId: et, sourceId: 'SRC-A', sliceId: 'SLC-A', locator: 'P1', excerpt: 'shared', status: 'verified' },
      { id: 'M-B-SHARED', projectId: pid, canonicalNodeId: 'N-SHARED', canonicalName: 'Shared Node', entityTypeId: et, sourceId: 'SRC-B', sliceId: 'SLC-B', locator: 'P1', excerpt: 'shared', status: 'verified' },
      { id: 'M-A-ONLY', projectId: pid, canonicalNodeId: 'N-ONLY-A', canonicalName: 'Only A Node', entityTypeId: et, sourceId: 'SRC-A', sliceId: 'SLC-A', locator: 'P1', excerpt: 'only a', status: 'verified' },
      { id: 'M-B-ONLY', projectId: pid, canonicalNodeId: 'N-ONLY-B', canonicalName: 'Only B Node', entityTypeId: et, sourceId: 'SRC-B', sliceId: 'SLC-B', locator: 'P1', excerpt: 'only b', status: 'verified' },
    ]);
    await db.insert(schema.relationTriples).values([
      { id: 'R-ONLY-A', projectId: pid, relationTypeId: rt, fromNodeId: 'N-ONLY-A', toNodeId: 'N-SHARED', sourceIds: ['SRC-A'], edgeNature: 'observed', status: 'verified' },
      { id: 'R-MULTI', projectId: pid, relationTypeId: rt, fromNodeId: 'N-SHARED', toNodeId: 'N-ONLY-B', sourceIds: ['SRC-A', 'SRC-B'], edgeNature: 'observed', status: 'verified' },
    ]);
    await db.insert(schema.tripleSlices).values([
      { id: 'TS-1', projectId: pid, tripleId: 'R-ONLY-A', sliceId: 'SLC-A', sourceId: 'SRC-A', sortOrder: 0 },
      { id: 'TS-2', projectId: pid, tripleId: 'R-MULTI', sliceId: 'SLC-A', sourceId: 'SRC-A', sortOrder: 0 },
      { id: 'TS-3', projectId: pid, tripleId: 'R-MULTI', sliceId: 'SLC-B', sourceId: 'SRC-B', sortOrder: 1 },
    ]);
    await db.insert(schema.artifacts).values({
      id: 'ART-1', projectId: pid, kind: 'framework', versionNo: 1, title: 'Saved Brief',
      markdownContent: '# Preserved Original Text', sectionsJson: [], evidenceGapsJson: [],
    });
    await db.update(schema.projects).set({
      uiStateJson: { sourceFilterId: 'SRC-A', highlightedSliceId: 'SLC-A', selectedGraphItemId: 'N-ONLY-A', seq: 1 },
    }).where(eq(schema.projects.id, pid));

    // Soft-delete SRC-A
    const del = await softDeleteSourceInDb(db, pid, 'SRC-A');
    assert.equal(del.sourceId, 'SRC-A');
    assert.equal(del.sliceCount, 1);
    assert.equal(del.orphanNodeCount, 1);
    assert.equal(del.orphanEdgeCount, 1);
    assert.deepEqual(del.workspace.sources.map((s) => s.id), ['SRC-B']);
    assert.deepEqual(del.workspace.slices.map((s) => s.id), ['SLC-B']);
    assert.equal(del.workspace.sourceFilterId, null);
    assert.equal(del.workspace.highlightedSliceId, null);
    assert.equal(del.workspace.selectedGraphItemId, null);
    assert.ok(!(del.workspace.canonicalNodes ?? []).some((n) => n.id === 'N-ONLY-A'));
    assert.ok((del.workspace.canonicalNodes ?? []).some((n) => n.id === 'N-SHARED'));
    const multiEdge = del.workspace.relations.find((r) => r.id === 'R-MULTI');
    assert.ok(multiEdge);
    assert.deepEqual(multiEdge.sourceIds, ['SRC-B']);
    assert.deepEqual(multiEdge.sliceIds, ['SLC-B']);
    assert.ok(!del.workspace.relations.some((r) => r.id === 'R-ONLY-A'));
    assert.equal(del.workspace.latestArtifact?.markdownContent, '# Preserved Original Text');

    // Blob still exists on disk and 768-d embedding untouched in DB
    const blobAfterSoft = await rawBlobs.readBlobBuffer(pid, stored.blobKey);
    assert.deepEqual(blobAfterSoft.buffer, blobBuf);
    const [sliceRowAfterSoft] = await db.select({ embedding: schema.dataSlices.embedding }).from(schema.dataSlices).where(eq(schema.dataSlices.id, 'SLC-A'));
    assert.equal(sliceRowAfterSoft?.embedding?.length, 768);

    // Trash listing shows SRC-A
    const trash = await listTrashedSourcesInDb(db, pid);
    assert.equal(trash.length, 1);
    assert.equal(trash[0]!.id, 'SRC-A');
    assert.equal(trash[0]!.sliceCount, 1);

    // Export bundle excludes soft-deleted source & orphan node
    const bundle = await exportProjectBundle(db, pid);
    assert.deepEqual(bundle.sources.map((s) => s.id), ['SRC-B']);
    assert.deepEqual(bundle.slices.map((s) => s.id), ['SLC-B']);
    assert.ok(!bundle.knowledgeGraph.canonicalNodes.some((n) => n.id === 'N-ONLY-A'));
    assert.equal(bundle.artifacts[0]?.markdownContent, '# Preserved Original Text');

    // Millisecond restore restores everything losslessly
    const res = await restoreSourceInDb(db, pid, 'SRC-A');
    assert.equal(res.sourceId, 'SRC-A');
    assert.equal(res.sliceCount, 1);
    assert.equal(res.restoredNodeCount, 1);
    assert.equal(res.restoredEdgeCount, 1);
    assert.equal(res.workspace.sources.length, 2);
    assert.equal(res.workspace.slices.length, 2);
    const restoredMulti = res.workspace.relations.find((r) => r.id === 'R-MULTI');
    assert.deepEqual(new Set(restoredMulti?.sourceIds), new Set(['SRC-A', 'SRC-B']));
    assert.deepEqual(new Set(restoredMulti?.sliceIds), new Set(['SLC-A', 'SLC-B']));
    const [sliceRowAfterRestore] = await db.select({ embedding: schema.dataSlices.embedding }).from(schema.dataSlices).where(eq(schema.dataSlices.id, 'SLC-A'));
    assert.equal(sliceRowAfterRestore?.embedding?.length, 768);
    assert.equal(res.workspace.sources.find((s) => s.id === 'SRC-A')?.contentSha256, shaA);
  });

  it('4) A+B co-corroboration + B in trash + permanent delete A + restore B preserves N and R with source_ids=[B]', async () => {
    const { project } = await createBlankProject(db, { id: 'p-corrob-trash', title: 'Corrob Trash Project' });
    const pid = project.id;
    await seedOntology(db, pid);

    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'A', title: 'Source A', filename: 'a.txt', sliceId: 'SA', text: 'Shared fact A' });
    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'B', title: 'Source B', filename: 'b.txt', sliceId: 'SB', text: 'Shared fact B' });

    const et = `${pid}-ET-1`;
    const rt = `${pid}-RT-1`;
    await db.insert(schema.canonicalNodes).values([
      { id: 'N1', projectId: pid, canonicalName: 'Node 1', primaryTypeId: et, layoutX: 0, layoutY: 0 },
      { id: 'N2', projectId: pid, canonicalName: 'Node 2', primaryTypeId: et, layoutX: 100, layoutY: 0 },
    ]);
    await db.insert(schema.entityMentions).values([
      { id: 'MA1', projectId: pid, canonicalNodeId: 'N1', canonicalName: 'Node 1', entityTypeId: et, sourceId: 'A', sliceId: 'SA', locator: 'P1', excerpt: 'n1', status: 'verified' },
      { id: 'MA2', projectId: pid, canonicalNodeId: 'N2', canonicalName: 'Node 2', entityTypeId: et, sourceId: 'A', sliceId: 'SA', locator: 'P1', excerpt: 'n2', status: 'verified' },
      { id: 'MB1', projectId: pid, canonicalNodeId: 'N1', canonicalName: 'Node 1', entityTypeId: et, sourceId: 'B', sliceId: 'SB', locator: 'P1', excerpt: 'n1', status: 'verified' },
      { id: 'MB2', projectId: pid, canonicalNodeId: 'N2', canonicalName: 'Node 2', entityTypeId: et, sourceId: 'B', sliceId: 'SB', locator: 'P1', excerpt: 'n2', status: 'verified' },
    ]);
    await db.insert(schema.relationTriples).values({
      id: 'R-AB', projectId: pid, relationTypeId: rt, fromNodeId: 'N1', toNodeId: 'N2',
      sourceIds: ['A', 'B'], edgeNature: 'observed', status: 'verified',
    });
    await db.insert(schema.tripleSlices).values([
      { id: 'TSA', projectId: pid, tripleId: 'R-AB', sliceId: 'SA', sourceId: 'A', sortOrder: 0 },
      { id: 'TSB', projectId: pid, tripleId: 'R-AB', sliceId: 'SB', sourceId: 'B', sortOrder: 1 },
    ]);

    // Put B in trash first
    await softDeleteSourceInDb(db, pid, 'B');
    const wsAfterBTrash = await hydrateWorkspaceState(db, pid);
    assert.deepEqual(wsAfterBTrash.relations.find((r) => r.id === 'R-AB')?.sourceIds, ['A']);

    // Permanently delete A while B is in trash
    const { wrapped } = makeTrackingBlobStorage(rawBlobs);
    const permA = await permanentlyDeleteSourceInDb(db, wrapped, pid, 'A');
    // N1, N2, R-AB are hidden from active view right now because B is in trash!
    assert.equal(permA.workspace.canonicalNodes?.length ?? 0, 0);
    assert.equal(permA.workspace.relations.length, 0);

    // Verify DB physically preserved N1, N2, R-AB with source_ids = ['B']
    const [rRow] = await db.select().from(schema.relationTriples).where(eq(schema.relationTriples.id, 'R-AB'));
    assert.ok(rRow, 'R-AB must survive permanent deletion of A because B in trash still supports it');
    assert.deepEqual(rRow.sourceIds, ['B']);
    const nRows = await db.select().from(schema.canonicalNodes).where(eq(schema.canonicalNodes.projectId, pid));
    assert.deepEqual(new Set(nRows.map((n) => n.id)), new Set(['N1', 'N2']));

    // Restore B -> N1, N2, and R-AB come back intact with sourceIds=['B'] and sliceIds=['SB']!
    const restB = await restoreSourceInDb(db, pid, 'B');
    assert.equal(restB.restoredNodeCount, 2);
    assert.equal(restB.restoredEdgeCount, 1);
    assert.deepEqual(new Set((restB.workspace.canonicalNodes ?? []).map((n) => n.id)), new Set(['N1', 'N2']));
    const rRestored = restB.workspace.relations.find((r) => r.id === 'R-AB');
    assert.ok(rRestored);
    assert.deepEqual(rRestored.sourceIds, ['B']);
    assert.deepEqual(rRestored.sliceIds, ['SB']);
  });

  it('5) cross-project blob ref counting preserves blob while trashed in another project until trash is emptied', async () => {
    const { project: p1 } = await createBlankProject(db, { id: 'p-blob-1', title: 'Blob P1' });
    const { project: p2 } = await createBlankProject(db, { id: 'p-blob-2', title: 'Blob P2' });
    const sharedKey = 'shared-cross-project-blob.pdf';
    await seedSourceWithSlice(db, { projectId: p1.id, sourceId: 'P1-S1', title: 'P1 Doc', filename: 'd.pdf', sliceId: 'P1-SL1', text: 't1', blobKey: sharedKey });
    await seedSourceWithSlice(db, { projectId: p2.id, sourceId: 'P2-S1', title: 'P2 Doc', filename: 'd.pdf', sliceId: 'P2-SL1', text: 't2', blobKey: sharedKey });

    // Trash P2's source
    await softDeleteSourceInDb(db, p2.id, 'P2-S1');
    assert.equal(await isBlobReferencedAnywhere(db, sharedKey), true);

    const { wrapped, deletedCalls } = makeTrackingBlobStorage(rawBlobs);
    // Permanently delete P1's source -> MUST NOT delete sharedKey because P2's trashed source still references it
    const p1Del = await permanentlyDeleteSourceInDb(db, wrapped, p1.id, 'P1-S1');
    assert.equal(p1Del.blobReclaimed, false);
    assert.equal(deletedCalls.length, 0);
    assert.equal(await isBlobReferencedAnywhere(db, sharedKey), true);

    // Empty P2's trash -> NOW sharedKey has 0 refs across all projects & states -> reclaimed!
    const emptied = await emptyTrashInDb(db, wrapped, p2.id);
    assert.equal(emptied.deletedCount, 1);
    assert.deepEqual(emptied.deletedSourceIds, ['P2-S1']);
    assert.equal(emptied.blobsReclaimed, 1);
    assert.equal(deletedCalls.length, 1);
    assert.equal(deletedCalls[0]!.blobKey, sharedKey);
    assert.equal(await isBlobReferencedAnywhere(db, sharedKey), false);
  });

  it('6) listProjects summary & all skill direct reads exclude soft-deleted sources', async () => {
    const { project } = await createBlankProject(db, { id: 'p-direct-reads', title: 'Direct Reads Project' });
    const pid = project.id;
    await seedOntology(db, pid);

    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'DR-A', title: 'Active Doc', filename: 'a.txt', sliceId: 'DR-SA', text: 'Active evidence text' });
    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'DR-B', title: 'Trashed Doc', filename: 'b.txt', sliceId: 'DR-SB', text: 'SECRET TRASHED TEXT' });

    const et = `${pid}-ET-1`;
    const rt = `${pid}-RT-1`;
    await db.insert(schema.canonicalNodes).values([
      { id: 'DR-N1', projectId: pid, canonicalName: 'Active Entity', primaryTypeId: et, layoutX: 0, layoutY: 0 },
      { id: 'DR-N2', projectId: pid, canonicalName: 'Trashed Entity', primaryTypeId: et, layoutX: 50, layoutY: 0 },
    ]);
    await db.insert(schema.entityMentions).values([
      { id: 'DR-M1', projectId: pid, canonicalNodeId: 'DR-N1', canonicalName: 'Active Entity', entityTypeId: et, sourceId: 'DR-A', sliceId: 'DR-SA', locator: 'P1', excerpt: 'active', status: 'verified' },
      { id: 'DR-M2', projectId: pid, canonicalNodeId: 'DR-N2', canonicalName: 'Trashed Entity', entityTypeId: et, sourceId: 'DR-B', sliceId: 'DR-SB', locator: 'P1', excerpt: 'trashed', status: 'verified' },
    ]);
    await db.insert(schema.relationTriples).values([
      { id: 'DR-R1', projectId: pid, relationTypeId: rt, fromNodeId: 'DR-N2', toNodeId: 'DR-N1', sourceIds: ['DR-B'], edgeNature: 'observed', status: 'verified' },
    ]);
    await db.insert(schema.tripleSlices).values([
      { id: 'DR-TS1', projectId: pid, tripleId: 'DR-R1', sliceId: 'DR-SB', sourceId: 'DR-B', sortOrder: 0 },
    ]);

    await softDeleteSourceInDb(db, pid, 'DR-B');

    // buildProjectSummary via listProjects
    const summaries = await listProjects(db);
    const sum = summaries.find((p) => p.id === pid);
    assert.ok(sum);
    assert.equal(sum.sourceCount, 1);
    assert.equal(sum.sliceCount, 1);
    assert.equal(sum.nodeCount, 1);
    assert.equal(sum.edgeCount, 0);

    // curation-scoper: reset_all never touches trashed source or mentions it
    const scoperOut = await curationScoperSkill.run(
      { explicitFilters: { mode: 'reset_all' }, persistMessage: false },
      { db, blobStorage: rawBlobs, modelRouter: makeMockRouter(), projectId: pid },
    );
    assert.deepEqual(scoperOut.matchedSliceIds, ['DR-SA']);
    assert.equal(scoperOut.totalSliceCount, 1);

    // ontology-architect prompt must NEVER include SECRET TRASHED TEXT
    let sawOntologyPrompt = '';
    const ontRouter = makeMockRouter((schemaName, prompt) => {
      if (schemaName === 'ontology_induction') sawOntologyPrompt = prompt;
      return {
        sharedEntityTypes: [{ key: 'Concept', name: 'Concept', color: 'teal', description: 'Concept', examples: '' }],
        sharedRelationTypes: [{ key: 'LINKS_TO', name: 'LINKS_TO', label: 'links to', fromEntityKey: 'Concept', toEntityKey: 'Concept', description: 'Links', isSymmetric: false }],
        lenses: [
          { slug: 'l1', name: 'L1', shortLabel: 'L1', tagline: 't', description: 'd', entityMemberships: [{ entityKey: 'Concept', overrideName: null, overrideDescription: null, overrideExamples: null }], relationMemberships: [{ relationKey: 'LINKS_TO', overrideName: null, overrideLabel: null, overrideDescription: null }] },
          { slug: 'l2', name: 'L2', shortLabel: 'L2', tagline: 't', description: 'd', entityMemberships: [{ entityKey: 'Concept', overrideName: null, overrideDescription: null, overrideExamples: null }], relationMemberships: [{ relationKey: 'LINKS_TO', overrideName: null, overrideLabel: null, overrideDescription: null }] },
          { slug: 'l3', name: 'L3', shortLabel: 'L3', tagline: 't', description: 'd', entityMemberships: [{ entityKey: 'Concept', overrideName: null, overrideDescription: null, overrideExamples: null }], relationMemberships: [{ relationKey: 'LINKS_TO', overrideName: null, overrideLabel: null, overrideDescription: null }] },
        ],
        recommendedActiveLensSlug: 'l1',
        replyText: 'ok',
      };
    });
    await ontologyArchitectSkill.run(
      { mode: 'induce_lenses', prompt: 'induce' },
      { db, blobStorage: rawBlobs, modelRouter: ontRouter, projectId: pid },
    );
    assert.ok(sawOntologyPrompt.includes('Active evidence text'));
    assert.ok(!sawOntologyPrompt.includes('SECRET TRASHED TEXT'));

    // kg-extractor-resolver prompt must NOT include SECRET TRASHED TEXT or Trashed Entity
    let sawKgPrompt = '';
    const kgRouter = makeMockRouter((schemaName, prompt) => {
      if (schemaName === 'kg_extraction_batch') sawKgPrompt = prompt;
      return { mentions: [], observedTriples: [] };
    });
    await kgExtractorResolverSkill.run(
      { mode: 'full', maxBatchRetries: 0 },
      { db, blobStorage: rawBlobs, modelRouter: kgRouter, projectId: pid },
    );
    assert.ok(sawKgPrompt.includes('Active evidence text'));
    assert.ok(!sawKgPrompt.includes('SECRET TRASHED TEXT'));
    assert.ok(!sawKgPrompt.includes('Trashed Entity'));

    // epistemic-auditor prompt must NOT include SECRET TRASHED TEXT or Trashed Entity
    let sawAuditPrompt = '';
    const auditRouter = makeMockRouter((schemaName, prompt) => {
      if (schemaName === 'epistemic_audit') sawAuditPrompt = prompt;
      return { inferredTriples: [], isolatedClaimNodeIds: [], brokenChainNotes: [], evidenceGaps: [], replyText: 'ok' };
    });
    await epistemicAuditorSkill.run(
      { readOnly: true },
      { db, blobStorage: rawBlobs, modelRouter: auditRouter, projectId: pid },
    );
    assert.ok(sawAuditPrompt.includes('Active evidence text'));
    assert.ok(!sawAuditPrompt.includes('SECRET TRASHED TEXT'));
    assert.ok(!sawAuditPrompt.includes('Trashed Entity'));

    // Soft-deleting the last active source triggers CurateFirstGateError in ontology-architect
    await softDeleteSourceInDb(db, pid, 'DR-A');
    await assert.rejects(
      () => ontologyArchitectSkill.run({ mode: 'induce_lenses', prompt: 'induce' }, { db, blobStorage: rawBlobs, modelRouter: ontRouter, projectId: pid }),
      (err: unknown) => err instanceof CurateFirstGateError,
    );
  });

  it('7) explicit restoreSourceInDb rejects missing/active IDs without falling back to another trashed source', async () => {
    const { project } = await createBlankProject(db, { id: 'p-restore-strict', title: 'Strict Restore Project' });
    const pid = project.id;
    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'RS-TRASH', title: 'Trashed', filename: 't.txt', sliceId: 'RS-ST', text: 't' });
    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'RS-ACTIVE', title: 'Active', filename: 'a.txt', sliceId: 'RS-SA', text: 'a' });
    await softDeleteSourceInDb(db, pid, 'RS-TRASH');

    // Non-existent ID must throw SourceNotFoundError and leave RS-TRASH in trash!
    await assert.rejects(
      () => restoreSourceInDb(db, pid, 'SRC-GONE'),
      (err: unknown) => err instanceof SourceNotFoundError,
    );
    // Active ID must throw SourceNotTrashedError and leave RS-TRASH in trash!
    await assert.rejects(
      () => restoreSourceInDb(db, pid, 'RS-ACTIVE'),
      (err: unknown) => err instanceof SourceNotTrashedError,
    );
    assert.deepEqual((await listTrashedSourcesInDb(db, pid)).map((s) => s.id), ['RS-TRASH']);

    // Omitting sourceId restores the most recently trashed source
    const restored = await restoreSourceInDb(db, pid);
    assert.equal(restored.sourceId, 'RS-TRASH');
    // Trash now empty -> throws TrashEmptyError
    await assert.rejects(
      () => restoreSourceInDb(db, pid),
      (err: unknown) => err instanceof TrashEmptyError,
    );
  });

  it('8) duplicate SHA-256 backfill (reliable bytes only) + conservative legacy grouping + rebindSourceBlobInDb + deriveKnowledgeGraph', async () => {
    const { project } = await createBlankProject(db, { id: 'p-dedup', title: 'Dedup Project' });
    const pid = project.id;
    const bytes = Buffer.from('identical binary payload');
    const sha = computeBufferSha256(bytes);
    const stored = await rawBlobs.putBlob({ projectId: pid, filename: 'dup.txt', mimeType: 'text/plain', buffer: bytes });

    // Legacy blob source with contentSha256 = null (should backfill from real blob bytes!)
    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'DUP-BLOB-1', title: 'Legacy Blob', filename: 'dup.txt', sliceId: 'DSL-1', text: 'raw 1', blobKey: stored.blobKey, contentSha256: null });
    // Second active source with same sha
    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'DUP-BLOB-2', title: 'New Blob Copy', filename: 'copy.txt', sliceId: 'DSL-2', text: 'raw 2', contentSha256: sha });
    // Two legacy no-blob notes with identical title/filename/raw anchor text
    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'DUP-NOTE-1', title: 'Field Note', filename: 'note.txt', sliceId: 'DSL-3', text: 'exact note body' });
    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'DUP-NOTE-2', title: 'field note', filename: 'NOTE.TXT', sliceId: 'DSL-4', text: 'exact note body' });
    // Legacy no-blob note with same title/filename but DIFFERENT text (MUST NOT group!)
    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'DUP-NOTE-DIFF', title: 'Field Note', filename: 'note.txt', sliceId: 'DSL-5', text: 'different note body' });

    const legacyHash = async () => (await db.select({ hash: schema.sources.contentSha256 })
      .from(schema.sources).where(eq(schema.sources.id, 'DUP-BLOB-1')))[0].hash;
    const readOnly = await findDuplicateSourceGroupsInProject(db, rawBlobs, pid);
    assert.equal(readOnly.duplicateGroups.find(g => g.sha256 === sha)?.count, 2);
    assert.equal(await legacyHash(), null, 'Sidekick scans must leave legacy rows untouched');
    const match = await findActiveDuplicateBySha256(db, rawBlobs, pid, sha, { excludeSourceId: 'DUP-BLOB-2' });
    assert.equal(await legacyHash(), sha, 'upload lookup backfills from original bytes');
    assert.ok(match);
    assert.equal(match.id, 'DUP-BLOB-1');
    assert.equal(match.sliceCount, 1);

    // Confirm legacy backfill NEVER hashes no-blob anchor text
    const textOnlySha = computeBufferSha256(Buffer.from('exact note body'));
    const noBlobMatch = await findActiveDuplicateBySha256(db, rawBlobs, pid, textOnlySha);
    assert.equal(noBlobMatch, null);

    const scan = await findDuplicateSourceGroupsInProject(db, rawBlobs, pid);
    assert.equal(scan.totalActiveSources, 5);
    assert.equal(scan.duplicateGroups.length, 2);
    const shaGroup = scan.duplicateGroups.find((g) => g.matchKind === 'content_sha256');
    assert.ok(shaGroup);
    assert.equal(shaGroup.count, 2);
    const legacyGroup = scan.duplicateGroups.find((g) => g.matchKind === 'title_filename');
    assert.ok(legacyGroup);
    assert.deepEqual(legacyGroup.sources.map((s) => s.id), ['DUP-NOTE-1', 'DUP-NOTE-2']);
    assert.equal(scan.duplicateSourceCount, 2);

    // rebindSourceBlobInDb persists contentSha256 and rejects soft-deleted source
    const reboundBuf = Buffer.from('rebound content');
    const reboundSha = computeBufferSha256(reboundBuf);
    const reboundStored = await rawBlobs.putBlob({ projectId: pid, filename: 'rebound.txt', mimeType: 'text/plain', buffer: reboundBuf });
    await rebindSourceBlobInDb(db, {
      projectId: pid, sourceId: 'DUP-NOTE-DIFF', filename: 'rebound.txt', mimeType: 'text/plain',
      blobKey: reboundStored.blobKey, sizeBytes: reboundStored.sizeBytes, contentSha256: reboundSha,
    });
    const [reboundRow] = await db.select({ contentSha256: schema.sources.contentSha256 }).from(schema.sources).where(eq(schema.sources.id, 'DUP-NOTE-DIFF'));
    assert.equal(reboundRow?.contentSha256, reboundSha);

    await softDeleteSourceInDb(db, pid, 'DUP-NOTE-DIFF');
    await assert.rejects(
      () => rebindSourceBlobInDb(db, {
        projectId: pid, sourceId: 'DUP-NOTE-DIFF', filename: 'rebound2.txt', mimeType: 'text/plain',
        blobKey: reboundStored.blobKey, sizeBytes: reboundStored.sizeBytes,
      }),
      (err: unknown) => err instanceof SourceNotFoundError,
    );

    // deriveKnowledgeGraph filters deletedAt sources if passed directly
    const ws = await hydrateWorkspaceState(db, pid);
    const synthetic = {
      ...ws,
      sources: [
        ...ws.sources,
        { id: 'GHOST', title: 'Ghost', filename: 'g.txt', modality: 'document' as const, included: true, meta: '', summary: '', dateRecorded: '', deletedAt: new Date().toISOString() },
      ],
      entityTypes: [{ id: 'ET-G', name: 'G', color: 'teal' as const, description: '', examples: '', origin: 'agent' as const }],
      relationTypes: [{ id: 'RT-G', name: 'L', label: 'l', fromTypeId: 'ET-G', toTypeId: 'ET-G', description: '', origin: 'agent' as const }],
      mentions: [
        { id: 'MG', canonicalNodeId: 'NG', canonicalName: 'NG', entityTypeId: 'ET-G', sourceId: 'GHOST', locator: 'P1', excerpt: '', confidence: 1, rationale: '', status: 'verified' as const },
      ],
    };
    assert.equal(deriveKnowledgeGraph(synthetic, true).nodes.length, 0);
  });

  it('9) legacy no-SHA/no-blob PDFs are marked suspected=true and never auto-deleted by softDeleteConfirmedDuplicateSourcesInDb', async () => {
    const { project } = await createBlankProject(db, { id: 'p-suspected-dups', title: 'Suspected Dups Project' });
    const pid = project.id;
    await seedOntology(db, pid);

    // Two legacy PDFs with NO content_sha256, NO blob_key, identical anchor text, different summary & sizeBytes.
    await db.insert(schema.sources).values([
      {
        id: 'LEG-PDF-1',
        projectId: pid,
        title: 'Survey',
        filename: 'record.pdf',
        modality: 'document',
        blobKey: null,
        hasBlob: false,
        sizeBytes: 1000,
        contentSha256: null,
        included: true,
        isStagedPreset: false,
        meta: 'PDF',
        summary: 'Short legacy summary A',
        dateRecorded: '2026-01-01',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      },
      {
        id: 'LEG-PDF-2',
        projectId: pid,
        title: 'Survey',
        filename: 'record.pdf',
        modality: 'document',
        blobKey: null,
        hasBlob: false,
        sizeBytes: 9000,
        contentSha256: null,
        included: true,
        isStagedPreset: false,
        meta: 'PDF',
        summary: 'Expanded legacy summary B',
        dateRecorded: '2026-01-02',
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
      },
    ]);
    await db.insert(schema.sourceAnchors).values([
      { id: 'LEG-PDF-1-ANC', projectId: pid, sourceId: 'LEG-PDF-1', anchorKind: 'paragraph', locator: 'Page 1', rawText: 'Shared extracted OCR text.', sortOrder: 0 },
      { id: 'LEG-PDF-2-ANC', projectId: pid, sourceId: 'LEG-PDF-2', anchorKind: 'paragraph', locator: 'Page 1', rawText: 'Shared extracted OCR text.', sortOrder: 0 },
    ]);

    const scan = await findDuplicateSourceGroupsInProject(db, rawBlobs, pid);
    assert.equal(scan.duplicateGroups.length, 1);
    assert.equal(scan.duplicateGroups[0]!.matchKind, 'title_filename');
    assert.equal(scan.duplicateGroups[0]!.suspected, true);
    assert.deepEqual(scan.duplicateGroups[0]!.sources.map((s) => s.id), ['LEG-PDF-1', 'LEG-PDF-2']);

    const batchRes = await softDeleteConfirmedDuplicateSourcesInDb(db, rawBlobs, pid);
    assert.equal(batchRes.deleted.length, 0, 'Must NEVER auto-delete legacy suspected duplicates without SHA/blob');
    assert.equal(batchRes.suspectedGroups.length, 1);
    assert.equal(batchRes.suspectedGroups[0]!.suspected, true);
    assert.equal(batchRes.suspectedGroups[0]!.matchKind, 'title_filename');
    assert.equal(batchRes.totalActiveSources, 2);
    assert.deepEqual(new Set(batchRes.workspace.sources.map((s) => s.id)), new Set(['LEG-PDF-1', 'LEG-PDF-2']));

    // Now add confirmed SHA-256 duplicates (one with explicit sha, one with legacy blob matching the exact same bytes)
    const dupBytes = Buffer.from('confirmed binary duplicate payload');
    const dupSha = computeBufferSha256(dupBytes);
    const dupBlob = await rawBlobs.putBlob({ projectId: pid, filename: 'exact.bin', mimeType: 'application/octet-stream', buffer: dupBytes });
    await seedSourceWithSlice(db, {
      projectId: pid, sourceId: 'CONF-KEEP', title: 'Confirmed Keeper', filename: 'exact.txt',
      sliceId: 'CONF-SL-1', text: 'keeper slice', blobKey: dupBlob.blobKey, contentSha256: null,
    });
    await seedSourceWithSlice(db, {
      projectId: pid, sourceId: 'CONF-DUP', title: 'Confirmed Dup', filename: 'exact-copy.txt',
      sliceId: 'CONF-SL-2', text: 'dup slice', contentSha256: dupSha,
    });

    // Make CONF-KEEP strictly earlier than CONF-DUP so keeper selection is deterministic
    await db.update(schema.sources).set({ createdAt: new Date('2026-01-03T00:00:00.000Z') }).where(eq(schema.sources.id, 'CONF-KEEP'));
    await db.update(schema.sources).set({ createdAt: new Date('2026-01-04T00:00:00.000Z') }).where(eq(schema.sources.id, 'CONF-DUP'));

    const scanWithConf = await findDuplicateSourceGroupsInProject(db, rawBlobs, pid);
    const confGroup = scanWithConf.duplicateGroups.find((g) => g.matchKind === 'content_sha256');
    assert.ok(confGroup);
    assert.equal(confGroup.suspected, false);

    // Seed an orphan node & edge solely supported by CONF-DUP to verify counts
    const et = `${pid}-ET-1`;
    const rt = `${pid}-RT-1`;
    await db.insert(schema.canonicalNodes).values([
      { id: 'CONF-ONLY-N', projectId: pid, canonicalName: 'Dup Only Node', primaryTypeId: et, layoutX: 0, layoutY: 0 },
      { id: 'CONF-ONLY-N2', projectId: pid, canonicalName: 'Dup Only Target', primaryTypeId: et, layoutX: 50, layoutY: 0 },
    ]);
    await db.insert(schema.entityMentions).values([
      { id: 'CONF-ONLY-M', projectId: pid, canonicalNodeId: 'CONF-ONLY-N', canonicalName: 'Dup Only Node', entityTypeId: et, sourceId: 'CONF-DUP', sliceId: 'CONF-SL-2', locator: 'P1', excerpt: 'only', status: 'verified' },
      { id: 'CONF-ONLY-M2', projectId: pid, canonicalNodeId: 'CONF-ONLY-N2', canonicalName: 'Dup Only Target', entityTypeId: et, sourceId: 'CONF-DUP', sliceId: 'CONF-SL-2', locator: 'P1', excerpt: 'only 2', status: 'verified' },
    ]);
    await db.insert(schema.relationTriples).values([
      { id: 'CONF-ONLY-R', projectId: pid, relationTypeId: rt, fromNodeId: 'CONF-ONLY-N', toNodeId: 'CONF-ONLY-N2', sourceIds: ['CONF-DUP'], edgeNature: 'observed', status: 'verified' },
    ]);
    await db.insert(schema.tripleSlices).values([
      { id: 'CONF-ONLY-TS', projectId: pid, tripleId: 'CONF-ONLY-R', sliceId: 'CONF-SL-2', sourceId: 'CONF-DUP', sortOrder: 0 },
    ]);
    await db.update(schema.projects).set({
      uiStateJson: { sourceFilterId: 'CONF-DUP', highlightedSliceId: 'CONF-SL-2', seq: 1 },
    }).where(eq(schema.projects.id, pid));

    const batchConf = await softDeleteConfirmedDuplicateSourcesInDb(db, rawBlobs, pid);
    assert.equal(batchConf.deleted.length, 1);
    assert.equal(batchConf.deleted[0]!.sourceId, 'CONF-DUP');
    assert.equal(batchConf.deleted[0]!.keptSourceId, 'CONF-KEEP');
    assert.equal(batchConf.deleted[0]!.sliceCount, 1);
    assert.equal(batchConf.deleted[0]!.orphanNodeCount, 2);
    assert.equal(batchConf.deleted[0]!.orphanEdgeCount, 1);
    assert.ok(batchConf.deleted[0]!.deletedAt);
    assert.equal(batchConf.suspectedGroups.length, 1, 'Legacy PDFs remain suspected');
    assert.equal(batchConf.totalActiveSources, 3);
    assert.equal(batchConf.workspace.sourceFilterId, null);
    assert.equal(batchConf.workspace.highlightedSliceId, null);
    assert.deepEqual(new Set(batchConf.workspace.sources.map((s) => s.id)), new Set(['LEG-PDF-1', 'LEG-PDF-2', 'CONF-KEEP']));
  });

  it('10) scoped restoreSourceInDb by query & expectedDeletedAt batch guard', async () => {
    const { project } = await createBlankProject(db, { id: 'p-scoped-restore', title: 'Scoped Restore Project' });
    const pid = project.id;

    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'SC-1', title: '访谈', filename: 'interview.md', sliceId: 'SC-SL1', text: 'interview text' });
    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'SC-2', title: '第四份', filename: 'fourth.md', sliceId: 'SC-SL2', text: 'fourth text' });
    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'SC-3', title: '访谈记录二', filename: 'interview-2.md', sliceId: 'SC-SL3', text: 'interview 2' });

    const del1 = await softDeleteSourceInDb(db, pid, 'SC-1');
    await new Promise((r) => setTimeout(r, 10));
    await softDeleteSourceInDb(db, pid, 'SC-2');

    // Non-matching query throws SourceNotFoundError (NEVER falls back to latest "第四份")
    await assert.rejects(
      () => restoreSourceInDb(db, pid, null, { query: '不存在' }),
      (err: unknown) => err instanceof SourceNotFoundError,
    );
    assert.deepEqual(new Set((await listTrashedSourcesInDb(db, pid)).map((s) => s.id)), new Set(['SC-1', 'SC-2']));

    // Exact title query "访谈" restores SC-1 (not "第四份")
    const restored1 = await restoreSourceInDb(db, pid, null, { query: '访谈' });
    assert.equal(restored1.sourceId, 'SC-1');
    assert.deepEqual((await listTrashedSourcesInDb(db, pid)).map((s) => s.id), ['SC-2']);

    // Substring/filename query "interv" MUST NOT fuzzy-match under Plan A exact-title-only rules
    await softDeleteSourceInDb(db, pid, 'SC-1');
    await softDeleteSourceInDb(db, pid, 'SC-3');
    await assert.rejects(
      () => restoreSourceInDb(db, pid, null, { query: 'interv', targetMode: 'title' }),
      (err: unknown) => err instanceof SourceNotFoundError,
    );

    // Exact duplicate full title across 2 trashed sources throws SourceRestoreAmbiguousError
    await seedSourceWithSlice(db, { projectId: pid, sourceId: 'SC-4', title: '访谈', filename: 'interview-dup.md', sliceId: 'SC-SL4', text: 'interview dup' });
    await softDeleteSourceInDb(db, pid, 'SC-4');
    await assert.rejects(
      () => restoreSourceInDb(db, pid, null, { query: '访谈', targetMode: 'title' }),
      (err: unknown) => err instanceof SourceRestoreAmbiguousError && err.candidates.length === 2,
    );

    // Stale expectedDeletedAt fails with SourceRestoreBatchMismatchError and leaves SC-1 in trash
    await assert.rejects(
      () => restoreSourceInDb(db, pid, 'SC-1', { expectedDeletedAt: del1.deletedAt }),
      (err: unknown) => err instanceof SourceRestoreBatchMismatchError && err.sourceId === 'SC-1',
    );
    assert.ok((await listTrashedSourcesInDb(db, pid)).some((s) => s.id === 'SC-1'));

    // Exact current deletedAt succeeds
    const currentTrashSc1 = (await listTrashedSourcesInDb(db, pid)).find((s) => s.id === 'SC-1')!;
    const okRestore = await restoreSourceInDb(db, pid, 'SC-1', { expectedDeletedAt: currentTrashSc1.deletedAt });
    assert.equal(okRestore.sourceId, 'SC-1');
  });
});
