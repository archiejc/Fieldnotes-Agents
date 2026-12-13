import fs from 'node:fs';
import path from 'node:path';
import {
  CASE_04_EXPECTED,
  allocateFreePort,
  createPdfFixture,
  createPngFixture,
  createWavFixture,
  expect,
  openWorkbench,
  spawnServerExpectingFailure,
  test,
} from '../helpers/fixtures';
import { REPO_ROOT } from '../helpers/serverHarness';

test.describe('Tier 2 · F01–F06 Foundation, Storage, Blob Range & Multi-Project Boundaries', () => {
  // ==========================================================================
  // F01: Workspace, NPM & TS7 Build Hygiene (6 Boundary / Security Specs)
  // ==========================================================================

  test('[F01] missing image asset request does not crash server and broken image path never emits browser pageerror', async ({
    appServer,
    api,
    page,
  }) => {
    await api.seedCase04();
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const validAsset = await api.fetchStaticAsset(CASE_04_EXPECTED.staticAssets[0]);
    expect(validAsset.status).toBe(200);
    expect(validAsset.contentType ?? '').toMatch(/image\/jpe?g/i);
    expect(validAsset.body[0]).toBe(0xff);
    expect(validAsset.body[1]).toBe(0xd8);

    const missingAsset = await api.fetchStaticAsset(
      '/src/assets/images/nonexistent_lamp_asset_99999.jpg',
    );
    expect(missingAsset.status).toBeLessThan(500);
    expect(missingAsset.contentType ?? '').not.toMatch(/image\/jpe?g/i);

    await openWorkbench(page, appServer.origin);
    await expect(page.getByTestId('data-curation-tab')).toBeVisible();
    expect(pageErrors).toEqual([]);

    const healthAfter = await api.getHealth();
    expect(healthAfter.ok).toBe(true);
  });

  test('[F01] malformed percent-encoding on static asset paths returns 4xx without crashing Express or Vite middleware', async ({
    api,
  }) => {
    const badUtf8 = await api.rawHttpGet('/src/assets/images/%E0%A4%A_broken_utf8.jpg', {
      Accept: 'image/jpeg,*/*',
    });
    expect([400, 404]).toContain(badUtf8.status);

    const trailingPct = await api.rawHttpGet('/src/assets/images/broken%2', {
      Accept: 'image/jpeg,*/*',
    });
    expect([400, 404]).toContain(trailingPct.status);

    const health = await api.getHealth();
    expect(health.ok).toBe(true);

    const validAfter = await api.fetchStaticAsset(CASE_04_EXPECTED.staticAssets[1]);
    expect(validAfter.status).toBe(200);
    expect(validAfter.body.byteLength).toBeGreaterThan(1024);
  });

  test('[F01] query-string cache-busting and percent-encoded filename characters on Case #04 assets return byte-identical JPEGs', async ({
    api,
  }) => {
    const baseline = await api.fetchStaticAsset(CASE_04_EXPECTED.staticAssets[0]);
    expect(baseline.status).toBe(200);
    expect(baseline.body.byteLength).toBeGreaterThan(1024);

    const cacheBusted = await api.fetchStaticAsset(
      `${CASE_04_EXPECTED.staticAssets[0]}?v=e2e-cachebust-42&ts=1764520000`,
    );
    expect(cacheBusted.status).toBe(200);
    expect(cacheBusted.contentType ?? '').toMatch(/image\/jpe?g/i);
    expect(Buffer.compare(cacheBusted.body, baseline.body)).toBe(0);

    // %31 decodes to '1' in east_alley_night_lamp_1795848856948.jpg
    const encodedPath = await api.rawHttpGet(
      '/src/assets/images/east_alley_night_lamp_%31795848856948.jpg',
    );
    expect(encodedPath.status).toBe(200);
    expect(Buffer.compare(encodedPath.body, baseline.body)).toBe(0);
  });

  test('[F01] burst of 20 concurrent static asset and SPA shell requests completes without 5xx or truncated bytes', async ({
    api,
  }) => {
    const baselineLamp = await api.fetchStaticAsset(CASE_04_EXPECTED.staticAssets[0]);
    const baselineBox = await api.fetchStaticAsset(CASE_04_EXPECTED.staticAssets[1]);
    expect(baselineLamp.status).toBe(200);
    expect(baselineBox.status).toBe(200);

    const tasks = Array.from({ length: 20 }, (_, idx) => {
      if (idx % 3 === 0) {
        return api.fetchStaticAsset(`${CASE_04_EXPECTED.staticAssets[0]}?burst=${idx}`);
      }
      if (idx % 3 === 1) {
        return api.fetchStaticAsset(`${CASE_04_EXPECTED.staticAssets[1]}?burst=${idx}`);
      }
      return api.rawHttpGet('/', { Accept: 'text/html' });
    });

    const results = await Promise.all(tasks);
    results.forEach((res, idx) => {
      expect(res.status).toBe(200);
      if (idx % 3 === 0) {
        expect(res.body.byteLength).toBe(baselineLamp.body.byteLength);
      } else if (idx % 3 === 1) {
        expect(res.body.byteLength).toBe(baselineBox.body.byteLength);
      } else {
        expect(res.body.toString('utf-8')).toContain('id="root"');
      }
    });
  });

  test('[F01] isolated DATA_DIR configuration prevents any .fieldnotes-data directory leakage in repository root', async ({
    appServer,
    api,
  }) => {
    const repoDataDir = path.join(REPO_ROOT, '.fieldnotes-data');
    const existedBefore = fs.existsSync(repoDataDir);

    const created = await api.createProject({ title: 'Storage Isolation Check' });
    await api.addNoteSource(created.project.id, {
      title: 'Isolation Field Note',
      modality: 'document',
      content: 'Verifying all PGlite and blob writes stay inside worker scratch DATA_DIR.',
    });
    await api.uploadSource(created.project.id, createPdfFixture());

    expect(fs.existsSync(appServer.dataDir)).toBe(true);
    expect(fs.existsSync(appServer.pgdataDir)).toBe(true);
    expect(fs.existsSync(appServer.blobsDir)).toBe(true);

    if (!existedBefore) {
      expect(fs.existsSync(repoDataDir)).toBe(false);
    }
  });

  test('[F01] raw un-normalized static path traversal above workspace root does not leak host filesystem files', async ({
    api,
  }) => {
    const dotDotProbe = await api.rawHttpGet(
      '/src/assets/../../../../../../etc/passwd',
      { Accept: 'application/octet-stream' },
    );
    expect(dotDotProbe.status).toBeLessThan(500);
    expect(dotDotProbe.body.toString('utf-8')).not.toContain('root:x:0:0');

    const encodedProbe = await api.rawHttpGet(
      '/src/assets/%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/etc/passwd',
      { Accept: 'application/octet-stream' },
    );
    expect(encodedProbe.status).toBeLessThan(500);
    expect(encodedProbe.body.toString('utf-8')).not.toContain('root:x:0:0');
  });

  // ==========================================================================
  // F02: Isomorphic PGlite+pgvector / Postgres Engine (6 Boundary / Negative Specs)
  // ==========================================================================

  test('[F02] unreachable postgres DATABASE_URL fails fast on startup with non-zero exit code', async ({
    scratchDir,
  }) => {
    const unusedPort = await allocateFreePort();
    const result = await spawnServerExpectingFailure({
      scratchParentDir: scratchDir,
      envOverrides: {
        DATABASE_URL: `postgresql://missing_role:wrong_pass@127.0.0.1:${unusedPort}/missing_fieldnotes_db?connect_timeout=2`,
      },
      timeoutMs: 15_000,
    });

    expect(result.exited).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(`${result.stderr}\n${result.stdout}`.trim().length).toBeGreaterThan(0);
  });

  test('[F02] syntactically invalid DATABASE_URL fails startup cleanly without silent fallback', async ({
    scratchDir,
  }) => {
    const result = await spawnServerExpectingFailure({
      scratchParentDir: scratchDir,
      envOverrides: {
        DATABASE_URL: 'postgres://:://invalid-host-port:999999/broken',
      },
      timeoutMs: 15_000,
    });

    expect(result.exited).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });

  test('[F02] whitespace-only DATABASE_URL="   " trims cleanly and falls back to embedded PGlite mode', async ({
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer({
      envOverrides: {
        DATABASE_URL: '     \t   ',
      },
    });

    const health = await srv.api.getHealth();
    expect(health.ok).toBe(true);
    expect(health.storageMode).toBe('pglite');
    expect(health.activeProjectId).toBeNull();

    const bootstrap = await srv.api.getBootstrap();
    expect(bootstrap.projects).toEqual([]);
    expect(bootstrap.activeProjectId).toBeNull();
    expect(bootstrap.workspace).toBeNull();
  });

  test('[F02] repeated server restarts on persistent FIELDNOTES_PGDATA_DIR never duplicate Case #04 seed rows', async ({
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer();
    await srv.api.seedCase04();

    const firstList = await srv.api.listProjects();
    expect(firstList.projects).toHaveLength(1);

    await srv.restart();
    await srv.restart();

    const thirdList = await srv.api.listProjects();
    expect(thirdList.projects).toHaveLength(1);
    expect(thirdList.activeProjectId).toBe(CASE_04_EXPECTED.projectId);

    const bundle = await srv.api.exportProject(CASE_04_EXPECTED.projectId);
    expect(bundle.workspace.sources).toHaveLength(CASE_04_EXPECTED.counts.sources);
    expect(bundle.slices).toHaveLength(CASE_04_EXPECTED.counts.slices);
    expect(bundle.themes).toHaveLength(CASE_04_EXPECTED.counts.themes);
    expect(bundle.ontologyPool.lenses).toHaveLength(CASE_04_EXPECTED.counts.lenses);
    expect(bundle.knowledgeGraph.canonicalNodes).toHaveLength(CASE_04_EXPECTED.counts.nodes);
    expect(bundle.knowledgeGraph.mentions).toHaveLength(CASE_04_EXPECTED.counts.mentions);
    expect(bundle.knowledgeGraph.relations).toHaveLength(CASE_04_EXPECTED.counts.edges);
    expect(bundle.artifacts).toHaveLength(CASE_04_EXPECTED.counts.artifacts);
  });

  test('[F02] virtual memory:// FIELDNOTES_PGDATA_DIR bypasses DATABASE_URL and resets ephemeral state on restart', async ({
    spawnIsolatedServer,
  }) => {
    const closedPort = await allocateFreePort();
    const srv = await spawnIsolatedServer({
      pgdataDir: 'MEMORY://ephemeral-tier2-check',
      envOverrides: {
        DATABASE_URL: `postgresql://ignored:ignored@127.0.0.1:${closedPort}/should_be_bypassed`,
      },
    });

    const health = await srv.api.getHealth();
    expect(health.ok).toBe(true);
    expect(health.storageMode).toBe('pglite');

    expect(health.activeProjectId).toBeNull();
    await srv.api.createProject({ title: 'Volatile In-Memory Project' });
    expect((await srv.api.listProjects()).projects).toHaveLength(1);

    // Restart spawns a fresh Node process with a fresh in-memory PGlite instance
    await srv.restart();
    const afterRestart = await srv.api.listProjects();
    expect(afterRestart.projects).toEqual([]);
    expect(afterRestart.activeProjectId).toBeNull();
  });

  test('[F02] concurrent PGlite read-write and pgvector scoping operations complete without transaction deadlock', async ({
    api,
  }) => {
    await api.seedCase04();
    const operations = await Promise.all([
      api.getHealth(),
      api.listProjects(),
      api.getWorkspace(CASE_04_EXPECTED.projectId),
      api.patchCuration(CASE_04_EXPECTED.projectId, { themeFilter: 'hardware' }),
      api.addNoteSource(CASE_04_EXPECTED.projectId, {
        title: 'Concurrent Patrol Note A',
        modality: 'document',
        content: 'Relay Cabinet R-04 dusk contactor chatter recorded at 22:40.',
      }),
      api.streamSidekick(CASE_04_EXPECTED.projectId, {
        prompt: 'Focus hardware relay slices',
        stage: 'sources',
      }),
    ]);

    expect(operations[0].ok).toBe(true);
    expect(operations[5].httpStatus).toBe(200);

    const finalWs = await api.getWorkspace(CASE_04_EXPECTED.projectId);
    expect(finalWs.workspace.sources.length).toBeGreaterThanOrEqual(6);
    expect(finalWs.workspace.slices.length).toBeGreaterThanOrEqual(12);
  });

  // ==========================================================================
  // F03: 19-Table Relational, Vector & Graph Schema (6 Boundary / Integrity Specs)
  // ==========================================================================

  test('[F03] DELETE /api/projects/:id cascades across all relational, ontology, KG, and artifact tables', async ({
    api,
  }) => {
    await api.seedCase04();
    const created = await api.createProject({ title: 'Full Cascade Deletion Target' });
    const pid = created.project.id;

    await api.uploadSource(pid, createPdfFixture());
    await api.streamSidekick(pid, {
      prompt: 'Induce research lenses from focused slices',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });
    await api.streamSidekick(pid, {
      prompt: 'Synthesize framework deliverable',
      stage: 'studio',
      explicitAction: { kind: 'synthesize_artifact', artifactKind: 'framework' },
    });

    const populated = await api.exportProject(pid);
    expect(populated.sources.length).toBeGreaterThanOrEqual(1);
    expect(populated.sourceAnchors.length).toBeGreaterThanOrEqual(1);
    expect(populated.slices.length).toBeGreaterThanOrEqual(1);
    expect(populated.ontologyPool.lenses.length).toBeGreaterThanOrEqual(3);
    expect(populated.knowledgeGraph.canonicalNodes.length).toBeGreaterThanOrEqual(1);
    expect(populated.artifacts.length).toBeGreaterThanOrEqual(1);

    const del = await api.deleteProject(pid);
    expect(del.ok).toBe(true);

    const wsAfter = await api.requestJson('GET', `/api/projects/${pid}/workspace`);
    const expAfter = await api.requestJson('GET', `/api/projects/${pid}/export`);
    const artAfter = await api.requestJson('GET', `/api/projects/${pid}/artifacts`);
    expect(wsAfter.status).toBe(404);
    expect(expAfter.status).toBe(404);
    expect(artAfter.status).toBe(404);

    // Sibling Case #04 project tables remain completely untouched
    const case04 = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(case04.slices).toHaveLength(CASE_04_EXPECTED.counts.slices);
    expect(case04.knowledgeGraph.canonicalNodes).toHaveLength(CASE_04_EXPECTED.counts.nodes);
  });

  test('[F03] image_region source_anchors enforce normalized 0..100 bbox coordinates with positive dimensions', async ({
    api,
  }) => {
    await api.seedCase04();
    await api.addPresetSource(CASE_04_EXPECTED.projectId, {
      presetId: 'PRESET-IMG-RELAY',
    });
    await api.uploadSource(CASE_04_EXPECTED.projectId, createPngFixture());

    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    const imageAnchors = bundle.sourceAnchors.filter(
      (anc) => anc.anchorKind === 'image_region',
    );
    expect(imageAnchors.length).toBeGreaterThanOrEqual(5);

    for (const anc of imageAnchors) {
      expect(anc.bbox).not.toBeNull();
      const bbox = anc.bbox!;
      expect(bbox.x).toBeGreaterThanOrEqual(0);
      expect(bbox.x).toBeLessThanOrEqual(100);
      expect(bbox.y).toBeGreaterThanOrEqual(0);
      expect(bbox.y).toBeLessThanOrEqual(100);
      expect(bbox.w).toBeGreaterThan(0);
      expect(bbox.w).toBeLessThanOrEqual(100);
      expect(bbox.h).toBeGreaterThan(0);
      expect(bbox.h).toBeLessThanOrEqual(100);
      expect(bbox.x + bbox.w).toBeLessThanOrEqual(100.001);
      expect(bbox.y + bbox.h).toBeLessThanOrEqual(100.001);
    }
  });

  test('[F03] nullable modality-specific source_anchor columns stay strictly null rather than NaN across modalities', async ({
    api,
  }) => {
    const created = await api.createProject({ title: 'Nullable Anchor Schema Audit' });
    const pid = created.project.id;

    await api.addNoteSource(pid, {
      title: 'Field Interview Excerpt',
      modality: 'document',
      content: 'Resident Lin: East Alley Lamp #07 goes dark every night.',
    });
    await api.uploadSource(pid, createWavFixture({ durationSec: 6 }));
    await api.uploadSource(pid, createPngFixture());

    const bundle = await api.exportProject(pid);
    expect(bundle.sourceAnchors.length).toBeGreaterThanOrEqual(4);

    for (const anc of bundle.sourceAnchors) {
      if (anc.pageNo !== null) {
        expect(Number.isFinite(anc.pageNo)).toBe(true);
        expect(anc.pageNo).toBeGreaterThanOrEqual(1);
      }
      if (anc.startSec !== null) {
        expect(Number.isFinite(anc.startSec)).toBe(true);
        expect(anc.startSec).toBeGreaterThanOrEqual(0);
      }
      if (anc.endSec !== null) {
        expect(Number.isFinite(anc.endSec)).toBe(true);
        expect(anc.endSec).toBeGreaterThanOrEqual(anc.startSec ?? 0);
      }
      if (anc.anchorKind === 'image_region') {
        expect(anc.pageNo).toBeNull();
        expect(anc.startSec).toBeNull();
        expect(anc.endSec).toBeNull();
      }
      if (anc.anchorKind === 'audio_segment' || anc.anchorKind === 'audio_event') {
        expect(anc.pageNo).toBeNull();
        expect(anc.bbox).toBeNull();
      }
    }
  });

  test('[F03] canonical_nodes mergedIntoId foreign-key hides merged node in StudioState while preserving audit trail in export', async ({
    api,
  }) => {
    await api.seedCase04();
    await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Merge node-east-alley into node-south-street',
      stage: 'studio',
      explicitAction: {
        kind: 'curate_graph',
        operation: 'merge_node',
        targetId: 'node-east-alley',
      },
    });

    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    const allNodeIds = new Set(bundle.knowledgeGraph.canonicalNodes.map((n) => n.id));
    const mergedRows = bundle.knowledgeGraph.canonicalNodes.filter(
      (n) => n.mergedIntoId !== null,
    );
    expect(mergedRows.length).toBeGreaterThanOrEqual(1);

    for (const row of mergedRows) {
      expect(row.mergedIntoId).not.toBe(row.id);
      expect(allNodeIds.has(row.mergedIntoId!)).toBe(true);
      const visibleInWorkspace = (bundle.workspace.canonicalNodes ?? []).some(
        (cn) => cn.id === row.id,
      );
      expect(visibleInWorkspace).toBe(false);
    }
  });

  test('[F03] relation_triples edgeNature enum and tripleSlices join rows maintain referential integrity', async ({
    api,
  }) => {
    await api.seedCase04();
    await api.addPresetSource(CASE_04_EXPECTED.projectId, {
      presetId: 'PRESET-IMG-RELAY',
    });

    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    const nodeIds = new Set(bundle.knowledgeGraph.canonicalNodes.map((n) => n.id));
    const relIds = new Set(bundle.knowledgeGraph.relations.map((r) => r.id));
    const sliceIds = new Set(bundle.slices.map((s) => s.id));
    const sourceIds = new Set(bundle.sources.map((s) => s.id));

    for (const rel of bundle.knowledgeGraph.relations) {
      expect(['observed', 'tension', 'hypothesis']).toContain(rel.edgeNature);
      expect(nodeIds.has(rel.fromNodeId)).toBe(true);
      expect(nodeIds.has(rel.toNodeId)).toBe(true);
    }

    expect(bundle.knowledgeGraph.tripleSlices.length).toBeGreaterThanOrEqual(6);
    for (const ts of bundle.knowledgeGraph.tripleSlices) {
      expect(relIds.has(ts.tripleId)).toBe(true);
      expect(sliceIds.has(ts.sliceId)).toBe(true);
      expect(sourceIds.has(ts.sourceId)).toBe(true);
    }
  });

  test('[F03] artifact version lineage orders artifactHistory descending and export.artifacts ascending with parentArtifactId intact', async ({
    api,
  }) => {
    await api.seedCase04();
    await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Rewrite section 2 to focus on Wall Relay Cabinet R-04 contactor chatter',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'framework',
        parentArtifactId: 'ART-CASE04-V1',
        targetSectionIndex: 1,
      },
    });

    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(bundle.artifacts.length).toBeGreaterThanOrEqual(2);
    expect(bundle.artifacts[0].id).toBe('ART-CASE04-V1');
    expect(bundle.artifacts[0].versionNo).toBe(1);

    const latestExported = bundle.artifacts[bundle.artifacts.length - 1];
    expect(latestExported.versionNo).toBe(2);
    expect(latestExported.parentArtifactId).toBe('ART-CASE04-V1');

    const history = bundle.workspace.artifactHistory ?? [];
    expect(history.length).toBeGreaterThanOrEqual(2);
    expect(history[0].versionNo).toBe(2);
    expect(history[history.length - 1].id).toBe('ART-CASE04-V1');
  });

  // ==========================================================================
  // F04: Isomorphic BlobStorageAdapter (6 Security & RFC 9110 Range Specs)
  // ==========================================================================

  test('[F04] blob endpoint blocks raw /../, %2e%2e%2f, and backslash ..\\ path traversal probes with 400 or 404', async ({
    api,
  }) => {
    const { project } = await api.createProject({ title: 'Blob access checks' });
    const uploaded = await api.uploadSource(project.id, createPngFixture());
    expect(uploaded.source.hasBlob).toBe(true);

    const traversalTargets = [
      `/api/projects/${project.id}/blobs/..%2f..%2fpackage.json`,
      `/api/projects/${project.id}/blobs/%2e%2e%2f%2e%2e%2fpackage.json`,
      `/api/projects/${project.id}/blobs/..\\..\\package.json`,
      `/api/projects/${project.id}/blobs/../../../../etc/hostname`,
    ];

    for (const target of traversalTargets) {
      const res = await api.rawHttpGet(target);
      expect([400, 404]).toContain(res.status);
      expect(res.body.toString('utf-8')).not.toContain('"fieldnotes"');
    }
  });

  test('[F04] direct requests to .meta.json and .tmp sidecar blob keys are rejected with 400 or 404', async ({
    api,
  }) => {
    const { project } = await api.createProject({ title: 'Blob metadata checks' });
    const uploaded = await api.uploadSource(
      project.id,
      createPdfFixture({ filename: 'relay_report.meta.json.pdf' }),
    );
    const blobKey = uploaded.source.blobKey!;
    expect(typeof blobKey).toBe('string');
    expect(blobKey.endsWith('.meta.json')).toBe(false);
    expect(blobKey.endsWith('.tmp')).toBe(false);

    const sidecarProbes = [
      `/api/projects/${project.id}/blobs/${encodeURIComponent(`${blobKey}.meta.json`)}`,
      `/api/projects/${project.id}/blobs/${encodeURIComponent(`${blobKey}.tmp`)}`,
      `/api/projects/${project.id}/blobs/internal.meta.json`,
      `/api/projects/${project.id}/blobs/upload-staging.tmp`,
    ];

    for (const target of sidecarProbes) {
      const res = await api.rawHttpGet(target);
      expect([400, 404]).toContain(res.status);
    }
  });

  test('[F04] uploading Unicode CJK and >120-character filenames stabilizes blobKey safely and streams byte-exact media', async ({
    api,
  }) => {
    const { project } = await api.createProject({ title: 'Unicode filenames' });
    const longUnicodeFilename = `东巷夜间照明_配电箱R04声学巡检记录_${'segment_audit_'.repeat(9)}final.wav`;
    expect(longUnicodeFilename.length).toBeGreaterThan(120);

    const wav = createWavFixture({
      filename: longUnicodeFilename,
      durationSec: 3,
    });
    const uploaded = await api.uploadSource(project.id, wav);
    expect(uploaded.source.hasBlob).toBe(true);
    expect(uploaded.source.blobKey).toBeTruthy();
    expect(uploaded.source.blobKey!.length).toBeLessThanOrEqual(140);
    expect(uploaded.source.blobKey!).not.toMatch(/[\\/]/);

    const fullMedia = await api.fetchSourceMedia(project.id, uploaded.source.id);
    expect(fullMedia.status).toBe(200);
    expect(fullMedia.acceptRanges).toBe('bytes');
    expect(Buffer.compare(fullMedia.body, wav.buffer)).toBe(0);
  });

  test('[F04] out-of-bounds Range bytes=99999999- and bytes=<size>- return RFC 9110 416 with Content-Range bytes */<size>', async ({
    api,
  }) => {
    const { project } = await api.createProject({ title: 'Out-of-bounds media ranges' });
    const wav = createWavFixture({ durationSec: 4 });
    const uploaded = await api.uploadSource(project.id, wav);
    const sid = uploaded.source.id;

    const farPastEnd = await api.fetchSourceMedia(project.id, sid, 'bytes=99999999-');
    expect(farPastEnd.status).toBe(416);
    expect(farPastEnd.contentRange).toBe(`bytes */${wav.sizeBytes}`);
    expect(farPastEnd.body.byteLength).toBe(0);

    const exactSizeOffset = await api.fetchSourceMedia(
      project.id,
      sid,
      `bytes=${wav.sizeBytes}-`,
    );
    expect(exactSizeOffset.status).toBe(416);
    expect(exactSizeOffset.contentRange).toBe(`bytes */${wav.sizeBytes}`);
    expect(exactSizeOffset.body.byteLength).toBe(0);
  });

  test('[F04] inverted Range bytes=500-100, multipart Range bytes=0-1,2-3, and malformed Range units return 416', async ({
    api,
  }) => {
    const { project } = await api.createProject({ title: 'Invalid media ranges' });
    const pdf = createPdfFixture();
    const uploaded = await api.uploadSource(project.id, pdf);
    const sid = uploaded.source.id;

    const inverted = await api.fetchSourceMedia(project.id, sid, 'bytes=500-100');
    expect(inverted.status).toBe(416);
    expect(inverted.contentRange).toBe(`bytes */${pdf.sizeBytes}`);
    expect(inverted.body.byteLength).toBe(0);

    const multipart = await api.fetchSourceMedia(project.id, sid, 'bytes=0-1,2-3');
    expect(multipart.status).toBe(416);
    expect(multipart.contentRange).toBe(`bytes */${pdf.sizeBytes}`);
    expect(multipart.body.byteLength).toBe(0);

    const badSyntax = await api.fetchSourceMedia(project.id, sid, 'bytes=abc-def');
    expect(badSyntax.status).toBe(416);
    expect(badSyntax.contentRange).toBe(`bytes */${pdf.sizeBytes}`);
  });

  test('[F04] requesting /media on blobless Case #04 seed SRC-03 or after project blob cascade delete returns 404', async ({
    appServer,
    api,
  }) => {
    await api.seedCase04();
    const seedMedia = await api.fetchSourceMedia(
      CASE_04_EXPECTED.projectId,
      'SRC-03',
    );
    expect(seedMedia.status).toBe(404);

    const missingSource = await api.fetchSourceMedia(
      CASE_04_EXPECTED.projectId,
      'SRC-DOES-NOT-EXIST-999',
    );
    expect(missingSource.status).toBe(404);

    const tempProj = await api.createProject({ title: 'Blob Purge Check' });
    const uploaded = await api.uploadSource(tempProj.project.id, createPngFixture());
    const blobKey = uploaded.source.blobKey!;
    expect(
      (await api.fetchProjectBlob(tempProj.project.id, blobKey)).status,
    ).toBe(200);

    await api.deleteProject(tempProj.project.id);
    const afterDelete = await api.fetchProjectBlob(tempProj.project.id, blobKey);
    expect(afterDelete.status).toBe(404);
    expect(fs.existsSync(path.join(appServer.blobsDir, tempProj.project.id))).toBe(false);
  });

  // ==========================================================================
  // F05: Multi-Project Lifecycle & On-Demand Case #04 (6 Boundary Specs)
  // ==========================================================================

  test('[F05] creating projects with empty or whitespace-only title defaults to Untitled Research Project', async ({
    api,
  }) => {
    const emptyTitle = await api.createProject({ title: '' });
    expect(emptyTitle.project.title).toBe('Untitled Research Project');
    expect(emptyTitle.workspace.projectTitle).toBe('Untitled Research Project');
    expect(emptyTitle.workspace.ontologyColdStart).toBe(true);
    expect(emptyTitle.workspace.schemaVersion).toBe(0);
    expect(emptyTitle.project.sourceCount).toBe(0);

    const whitespaceTitle = await api.createProject({ title: '   \t\n   ' });
    expect(whitespaceTitle.project.title).toBe('Untitled Research Project');
    expect(whitespaceTitle.project.id).not.toBe(emptyTitle.project.id);
  });

  test('[F05] POST /api/projects/:id/activate on nonexistent projectId returns HTTP 404 without changing activeProjectId', async ({
    api,
  }) => {
    await api.seedCase04();
    const before = await api.listProjects();
    const res = await api.requestJson(
      'POST',
      '/api/projects/proj-nonexistent-activate-404/activate',
    );
    expect(res.status).toBe(404);

    const after = await api.listProjects();
    expect(after.activeProjectId).toBe(before.activeProjectId);
  });

  test('[F05] DELETE /api/projects/:id on nonexistent projectId returns HTTP 404 and preserves existing projects', async ({
    api,
  }) => {
    await api.seedCase04();
    const res = await api.requestJson(
      'DELETE',
      '/api/projects/proj-nonexistent-delete-404',
    );
    expect(res.status).toBe(404);

    const list = await api.listProjects();
    expect(list.projects.some((p) => p.id === CASE_04_EXPECTED.projectId)).toBe(true);
  });

  test('[F05] deleting the currently active secondary project automatically switches activeProjectId to remaining project', async ({
    api,
  }) => {
    await api.seedCase04();
    const secondary = await api.createProject({ title: 'Ephemeral Active Study' });
    expect((await api.listProjects()).activeProjectId).toBe(secondary.project.id);

    const del = await api.deleteProject(secondary.project.id);
    expect(del.ok).toBe(true);
    expect(del.activeProjectId).toBe(CASE_04_EXPECTED.projectId);
    expect(del.workspace?.projectId).toBe(CASE_04_EXPECTED.projectId);
    expect(del.workspace?.slices).toHaveLength(CASE_04_EXPECTED.counts.slices);
  });

  test('[F05] deleting the very last remaining project leaves the project list empty with no active workspace', async ({
    api,
  }) => {
    await api.seedCase04();
    const initial = await api.listProjects();
    expect(initial.projects).toHaveLength(1);
    expect(initial.projects[0].id).toBe(CASE_04_EXPECTED.projectId);
    expect(initial.activeProjectId).toBe(CASE_04_EXPECTED.projectId);

    const del = await api.deleteProject(CASE_04_EXPECTED.projectId);
    expect(del.ok).toBe(true);
    expect(del.activeProjectId).toBeNull();
    expect(del.workspace).toBeNull();

    const health = await api.getHealth();
    expect(health.activeProjectId).toBeNull();

    const bootstrap = await api.getBootstrap();
    expect(bootstrap.projects).toEqual([]);
    expect(bootstrap.activeProjectId).toBeNull();
    expect(bootstrap.workspace).toBeNull();

    const remaining = await api.listProjects();
    expect(remaining.projects).toEqual([]);
    expect(remaining.activeProjectId).toBeNull();
  });

  test('[F05] restarting server when a custom project exists and Case #04 was deleted does NOT re-seed Case #04', async ({
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer();
    await srv.api.seedCase04();
    const custom = await srv.api.createProject({ title: 'Harbor Substation Study' });
    await srv.api.deleteProject(CASE_04_EXPECTED.projectId);

    await srv.restart();

    const afterRestart = await srv.api.listProjects();
    expect(afterRestart.projects).toHaveLength(1);
    expect(afterRestart.projects[0].id).toBe(custom.project.id);
    expect(afterRestart.projects[0].title).toBe('Harbor Substation Study');
  });

  // ==========================================================================
  // F06: Domain & Shared API Contract Extensions (6 Boundary / Negative Specs)
  // ==========================================================================

  test('[F06] POST /api/projects/:id/ontology/lens with unknown lensId returns HTTP 404 without mutating activeLens', async ({
    api,
  }) => {
    await api.seedCase04();
    const res = await api.requestJson(
      'POST',
      `/api/projects/${CASE_04_EXPECTED.projectId}/ontology/lens`,
      { lensId: 'lens-does-not-exist-999' },
    );
    expect(res.status).toBe(404);

    const ws = await api.getWorkspace(CASE_04_EXPECTED.projectId);
    expect(ws.workspace.activeLens).toBe('balanced');
    expect(ws.workspace.entityTypes).toHaveLength(5);
  });

  test('[F06] GET /workspace, GET /export, and GET /artifacts on unknown projectId all return JSON 404', async ({
    api,
  }) => {
    const unknownId = 'proj-unknown-contract-404';
    const [wsRes, expRes, artRes] = await Promise.all([
      api.requestJson('GET', `/api/projects/${unknownId}/workspace`),
      api.requestJson('GET', `/api/projects/${unknownId}/export`),
      api.requestJson('GET', `/api/projects/${unknownId}/artifacts`),
    ]);

    for (const res of [wsRes, expRes, artRes]) {
      expect(res.status).toBe(404);
      expect(res.contentType ?? '').toContain('application/json');
    }
  });

  test('[F06] double POST /sources/preset with PRESET-IMG-RELAY is strictly idempotent and never duplicates SRC-06 or SLC-12..13', async ({
    api,
  }) => {
    await api.seedCase04();
    const first = await api.addPresetSource(CASE_04_EXPECTED.projectId, {
      presetId: 'PRESET-IMG-RELAY',
    });
    expect(first.workspace.sources).toHaveLength(6);
    expect(first.workspace.slices).toHaveLength(13);
    expect(first.workspace.relations).toHaveLength(7);

    const second = await api.addPresetSource(CASE_04_EXPECTED.projectId, {
      presetId: 'PRESET-IMG-RELAY',
    });
    expect(second.workspace.sources.filter((s) => s.id === 'SRC-06')).toHaveLength(1);
    expect(second.workspace.sources).toHaveLength(6);
    expect(
      second.workspace.slices.filter((sl) => sl.id === 'SLC-12' || sl.id === 'SLC-13'),
    ).toHaveLength(2);
    expect(second.workspace.slices).toHaveLength(13);
    expect(
      second.workspace.relations.filter((r) => r.id === 'REL-07'),
    ).toHaveLength(1);
  });

  test('[F06] POST /sources/preset rejects unknown presetId and Case #04 presets on blank custom projects with 400 or 404', async ({
    api,
  }) => {
    await api.seedCase04();
    const unknownOnCase04 = await api.requestJson(
      'POST',
      `/api/projects/${CASE_04_EXPECTED.projectId}/sources/preset`,
      { presetId: 'PRESET-UNKNOWN-999' },
    );
    expect([400, 404]).toContain(unknownOnCase04.status);

    const blank = await api.createProject({ title: 'No Preset Blank Project' });
    const casePresetOnBlank = await api.requestJson(
      'POST',
      `/api/projects/${blank.project.id}/sources/preset`,
      { presetId: 'PRESET-IMG-RELAY' },
    );
    expect([400, 404]).toContain(casePresetOnBlank.status);
    expect((await api.getWorkspace(blank.project.id)).workspace.sources).toHaveLength(0);
  });

  test('[F06] PATCH /curation reconciles incompatible sourceFilterId vs modalityFilter and resets cleanly', async ({
    api,
  }) => {
    await api.seedCase04();
    // SRC-01 is 'document', whereas 'audio' only matches SRC-03
    const step1 = await api.patchCuration(CASE_04_EXPECTED.projectId, {
      sourceFilterId: 'SRC-01',
    });
    expect(step1.workspace.sourceFilterId).toBe('SRC-01');

    const step2 = await api.patchCuration(CASE_04_EXPECTED.projectId, {
      modalityFilter: 'audio',
    });
    expect(step2.workspace.curateModalityFilter).toBe('audio');
    expect(step2.workspace.sourceFilterId).toBeNull();

    const step3 = await api.patchCuration(CASE_04_EXPECTED.projectId, {
      resetFilters: true,
    });
    expect(step3.workspace.sourceFilterId).toBeNull();
    expect(step3.workspace.curateModalityFilter).toBeNull();
    expect(step3.workspace.curateSignalFilterId).toBeNull();
    expect(step3.workspace.activeSliceTheme).toBe('all');
  });

  test('[F06] synthesizing timeline deliverable maps StudioState.activeArtifactKind to custom while preserving artifact.kind === timeline', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Generate chronological timeline of East Alley maintenance and night outage events',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'timeline',
      },
    });
    expect(sse.httpStatus).toBe(200);
    expect(sse.messageFinal).not.toBeNull();

    const ws = (await api.getWorkspace(CASE_04_EXPECTED.projectId)).workspace;
    expect(ws.latestArtifact).not.toBeNull();
    expect(ws.latestArtifact!.kind).toBe('timeline');
    expect(ws.activeArtifactKind).toBe('custom');
  });
});
