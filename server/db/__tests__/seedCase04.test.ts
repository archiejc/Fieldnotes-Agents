import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import request from 'supertest';
import type {
  CreateProjectResponse,
  ProjectExportBundle,
  SeedCase04Response,
  UploadSourceResponse,
  WorkspaceResponse,
} from '../../../src/domain/apiTypes';
import {
  localizeStudioStateForLocale,
  synthesizeDeliverableForLocale,
} from '../../../src/domain/case04En';
import { extractSliceCitationIds } from '../../../src/domain/reportHelpers';
import { createPdfFixture } from '../../../tests/e2e/helpers/mediaFixtures';
import { createApp } from '../../app';
import { createDatabase, schema } from '../client';
import { CASE_04_PROJECT_ID, seedCase04, seedCase04IfEmpty } from '../seedCase04';
import { createBlankProject, hydrateWorkspaceState } from '../workspaceHydrator';

test('Case #04 can be loaded concurrently after the first PDF without taking its IDs or links', async (t) => {
  const scratch = path.resolve('.agents');
  await fsp.mkdir(scratch, { recursive: true });
  const root = await fsp.mkdtemp(path.join(scratch, 'seed-case04-'));
  const instance = await createApp({
    inMemory: true,
    dataDir: path.join(root, 'data'),
    scratchDir: path.join(root, 'scratch'),
    masterKey: '0123456789abcdef0123456789abcdef',
    enableFrontend: false,
    enableCliAutoDetect: false,
    env: {},
  });
  t.after(async () => {
    await instance.close();
    await fsp.rm(root, { recursive: true, force: true });
  });

  const api = request(instance.app);
  const created = await api.post('/api/projects').send({ title: 'My research' }).expect(201);
  const { project } = created.body as CreateProjectResponse;
  const user = `/api/projects/${project.id}`;
  const sample = `/api/projects/${CASE_04_PROJECT_ID}`;
  const pdf = createPdfFixture({ filename: 'RFP.pdf' });
  const upload = await api.post(`${user}/sources/upload`)
    .attach('file', pdf.buffer, pdf.filename)
    .expect(200);
  const { source, slices } = upload.body as UploadSourceResponse;
  assert.equal(source.id, 'SRC-01');
  assert.equal(slices[0].id, 'SLC-01');
  const media = `${user}/sources/${source.id}/media`;
  const before = (await api.get(`${user}/export`).expect(200)).body as ProjectExportBundle;
  assert.deepEqual(await seedCase04IfEmpty(instance.dbCtx.db), { seeded: false, projectId: project.id });

  const loadSample = async () => {
    const response = await api.post('/api/projects/seed-case04').expect(200);
    return response.body as SeedCase04Response;
  };
  const results = await Promise.all([loadSample(), loadSample()]);
  assert.equal(results.filter((r) => r.seeded).length, 1);
  for (const { workspace } of results) {
    assert.equal(workspace.projectId, CASE_04_PROJECT_ID);
    assert.equal(workspace.sources.length, 5);
    assert.equal(workspace.slices.length, 11);
    assert.equal(workspace.sources[0].id, 'SRC-CASE04-01');
    assert.equal(workspace.slices[0].id, 'SLC-CASE04-01');
    const en = localizeStudioStateForLocale(workspace, 'en');
    assert.equal(en.sources[0].shortTitle, 'Municipal Repair Log');
    assert.equal(en.sources[0].id, workspace.sources[0].id);
    assert.notEqual(en.slices[0].headline, workspace.slices[0].headline);
    assert.equal(en.slices[0].sourceId, en.sources[0].id);
    assert.equal(en.slices[0].anchorId, workspace.slices[0].anchorId);
  }

  for (const [presetId, expectedId] of [
    ['PRESET-IMG-RELAY', 'SLC-CASE04-12'],
    ['PRESET-PDF-SENSOR', 'SLC-CASE04-14'],
  ]) {
    const response = await api.post(`${sample}/sources/preset`).send({ presetId }).expect(200);
    const { workspace } = response.body as WorkspaceResponse;
    assert.equal(workspace.highlightedSliceId, expectedId);
    assert.ok(workspace.slices.some((slice) => slice.id === expectedId));
  }
  const repeated = await loadSample();
  assert.equal(repeated.seeded, false);
  assert.equal(repeated.workspace.sources.length, 7);
  assert.equal(repeated.workspace.slices.length, 14);
  const report = synthesizeDeliverableForLocale(repeated.workspace, 'framework', 'en')!;
  assert.equal(report.evidenceGaps.some((gap) => gap.actionType === 'ingest_preset'), false);
  const citations = extractSliceCitationIds(report.sections[1].body);
  assert.ok(citations.includes('SLC-CASE04-01'));
  assert.ok(citations.includes('SLC-CASE04-14'));

  const exported = (await api.get(`${sample}/export`).expect(200)).body as ProjectExportBundle;
  const sourceIds = new Set(exported.sources.map((s) => s.id));
  const sliceSources = new Map(exported.slices.map((s) => [s.id, s.sourceId]));
  const anchorSources = new Map(exported.sourceAnchors.map((a) => [a.id, a.sourceId]));
  for (const slice of exported.slices) {
    assert.ok(sourceIds.has(slice.sourceId));
    assert.equal(anchorSources.get(slice.anchorId), slice.sourceId);
  }
  for (const mention of exported.knowledgeGraph.mentions) {
    assert.ok(sourceIds.has(mention.sourceId));
    if (mention.sliceId) assert.equal(sliceSources.get(mention.sliceId), mention.sourceId);
  }
  for (const relation of exported.knowledgeGraph.relations) {
    assert.ok(relation.sourceIds.every((id) => sourceIds.has(id)));
    assert.ok(relation.sliceIds.every((id) => sliceSources.has(id)));
  }
  for (const triple of exported.knowledgeGraph.tripleSlices) {
    assert.equal(sliceSources.get(triple.sliceId), triple.sourceId);
  }
  assert.match(exported.artifacts[0].markdownContent, /SLC-CASE04-/);
  assert.doesNotMatch(exported.artifacts[0].markdownContent, /SLC-\d+/);

  const note = await api.post(`${sample}/sources/note`)
    .send({ title: 'New observation', content: 'Additional evidence from a new site visit.' })
    .expect(200);
  const added = note.body as UploadSourceResponse;
  assert.equal(added.source.id, 'SRC-08');
  assert.ok(Number(added.slices[0].id.slice(4)) > 14);
  assert.equal(added.slices[0].anchorKind, 'paragraph');
  const localized = localizeStudioStateForLocale(added.workspace, 'en');
  assert.equal(localized.sources.find((s) => s.id === added.source.id)?.shortTitle, undefined);

  await api.delete(sample).expect(200);
  const after = (await api.get(`${user}/export`).expect(200)).body as ProjectExportBundle;
  assert.deepEqual(after.sources, before.sources);
  assert.deepEqual(after.slices, before.slices);
  assert.deepEqual(after.sourceAnchors, before.sourceAnchors);
  assert.deepEqual((await api.get(media).expect(200)).body, pdf.buffer);
});

test('a staged slice collision and an occupied fallback ID are both respected', async (t) => {
  const ctx = await createDatabase({ inMemory: true });
  t.after(() => ctx.close());
  const { db } = ctx;
  const { project } = await createBlankProject(db, { title: 'Existing records' });
  const projectId = project.id;
  const sourceId = 'SRC-CASE04-07';
  const anchorId = 'legacy-anchor';
  await db.insert(schema.sources).values({
    id: sourceId, projectId, title: 'Legacy source', filename: 'prior.txt', modality: 'document',
  });
  await db.insert(schema.sourceAnchors).values({
    id: anchorId, projectId, sourceId, anchorKind: 'paragraph', locator: '1',
  });
  await db.insert(schema.dataSlices).values({
    id: 'SLC-14', projectId, sourceId, anchorId, method: 'text',
    locator: '1', headline: 'Prior record', summary: 'Existing text',
  });

  assert.equal((await seedCase04(db)).seeded, true);
  const sample = await hydrateWorkspaceState(db, CASE_04_PROJECT_ID);
  assert.equal(sample.sources[0].id, 'SRC-CASE04_2-01');
  const localized = localizeStudioStateForLocale(sample, 'zh');
  assert.equal(localized.sources[0].shortTitle, '市政维修日志');
  const original = await hydrateWorkspaceState(db, projectId);
  assert.equal(original.slices[0].id, 'SLC-14');
  assert.equal(original.slices[0].sourceId, sourceId);
});
