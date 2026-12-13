import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  ALL_TASK_MODEL_SLOTS,
  CASE_04_EXPECTED,
  createMp4Fixture,
  createPdfFixture,
  createPngFixture,
  createWavFixture,
  expect,
  openWorkbench,
  test,
} from '../helpers/fixtures';
import { REPO_ROOT } from '../helpers/serverHarness';

function ensureProductionDistBuilt(scratchDir: string): void {
  const distIndex = path.join(REPO_ROOT, 'dist', 'index.html');
  if (fs.existsSync(distIndex)) {
    return;
  }
  execFileSync('npm', ['run', 'build'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TMPDIR: scratchDir,
      FIELDNOTES_E2E_SCRATCH_DIR: scratchDir,
    },
    stdio: 'pipe',
  });
}

test.describe('Tier 1 Happy-Path — F01 to F06 Foundation, Storage, Schema & Workspace Contracts', () => {
  // ==========================================================================
  // F01: Workspace, NPM & TS7 Build Hygiene (6 tests)
  // ==========================================================================

  test('[F01] serves Case #04 static JPEG image assets (/src/assets/images/*.jpg) with image/jpeg MIME and valid SOI header', async ({
    api,
  }) => {
    for (const assetPath of CASE_04_EXPECTED.staticAssets) {
      const res = await api.fetchStaticAsset(assetPath);
      expect(res.status).toBe(200);
      expect((res.contentType ?? '').toLowerCase()).toContain('image/jpeg');
      expect(res.body.byteLength).toBeGreaterThan(2048);
      // JPEG Start-of-Image marker 0xFF 0xD8
      expect(res.body[0]).toBe(0xff);
      expect(res.body[1]).toBe(0xd8);
    }
  });

  test('[F01] serves the SPA and applies the workbench header, paper and Sidekick styles over HTTP', async ({
    appServer,
    api,
    page,
  }) => {
    await api.seedCase04();
    const htmlRes = await api.fetchStaticAsset('/');
    expect(htmlRes.status).toBe(200);
    expect((htmlRes.contentType ?? '').toLowerCase()).toContain('text/html');
    const htmlText = htmlRes.body.toString('utf-8');
    expect(htmlText).toContain('id="root"');

    await openWorkbench(page, appServer.origin);
    const header = page.locator('header.lg-header');
    const card = page.getByTestId('data-curation-tab');
    const dock = page.getByTestId('sidekick-right-dock').locator('.lg-dock');

    await expect(header).toBeVisible();
    await expect(card).toBeVisible();
    await expect(dock).toBeVisible();

    await expect(header).toHaveCSS('position', 'sticky');
    await expect(header).toHaveCSS('backdrop-filter', 'none');
    await expect(header).toHaveCSS('border-bottom-color', 'rgb(232, 234, 238)');
    await expect(card).toHaveClass(/\bfn-paper-card\b/);
    await expect(card).toHaveCSS('background-color', 'rgb(255, 255, 255)');
    await expect(dock).toHaveCSS('background-color', 'rgb(250, 250, 251)');
  });

  test('[F01] enforces DISABLE_HMR=true stability without spurious full-page reload churn during API writes', async ({
    appServer,
    api,
    page,
  }) => {
    await api.seedCase04();
    await openWorkbench(page, appServer.origin);
    await expect(page.getByRole('tab', { name: /Data Curation/, selected: true })).toBeVisible();

    let mainFrameNavigations = 0;
    const onFrameNavigated = (frame: { parentFrame(): unknown }): void => {
      if (frame.parentFrame() === null) {
        mainFrameNavigations += 1;
      }
    };
    page.on('framenavigated', onFrameNavigated);

    try {
      await api.patchCuration(CASE_04_EXPECTED.projectId, {
        themeFilter: 'hardware',
      });
      await api.createProject({
        title: 'HMR Stability Probe Workspace',
        description: 'Verifies watcher isolation while DISABLE_HMR=true',
      });
      await page.waitForTimeout(450);
      expect(mainFrameNavigations).toBe(0);
    } finally {
      page.off('framenavigated', onFrameNavigated);
    }
  });

  test('[F01] isolates runtime PGlite and blob writes strictly inside server DATA_DIR without polluting repository root', async ({
    appServer,
    api,
  }) => {
    const repoDefaultDataDir = path.join(REPO_ROOT, '.fieldnotes-data');
    const created = await api.createProject({
      title: 'Isolation Sentinel Project',
    });
    const png = createPngFixture({ filename: 'Isolation_Check.png' });
    const uploaded = await api.uploadSource(created.project.id, png);

    expect(uploaded.source.hasBlob).toBe(true);
    expect(fs.existsSync(appServer.pgdataDir)).toBe(true);
    expect(fs.existsSync(appServer.blobsDir)).toBe(true);
    expect(appServer.pgdataDir.startsWith(appServer.dataDir)).toBe(true);
    expect(appServer.blobsDir.startsWith(appServer.dataDir)).toBe(true);

    const leakedRepoBlobDir = path.join(repoDefaultDataDir, 'blobs', created.project.id);
    expect(fs.existsSync(leakedRepoBlobDir)).toBe(false);
  });

  test('[F01] NODE_ENV=production serves built static bundle and /src/assets/images/* via copy-unbundled-src-assets plugin', async ({
    scratchDir,
    mockLlm,
    spawnIsolatedServer,
  }) => {
    ensureProductionDistBuilt(scratchDir);
    const prodSrv = await spawnIsolatedServer({
      nodeEnv: 'production',
      preconfigureMockLlm: mockLlm,
    });

    const rootHtml = await prodSrv.api.fetchStaticAsset('/');
    expect(rootHtml.status).toBe(200);
    const htmlStr = rootHtml.body.toString('utf-8');
    expect(htmlStr).toContain('id="root"');
    expect(htmlStr).toMatch(/\/assets\/.+\.(js|css)/);

    for (const assetPath of CASE_04_EXPECTED.staticAssets) {
      const imgRes = await prodSrv.api.fetchStaticAsset(assetPath);
      expect(imgRes.status).toBe(200);
      expect((imgRes.contentType ?? '').toLowerCase()).toContain('image/jpeg');
      expect(imgRes.body[0]).toBe(0xff);
      expect(imgRes.body[1]).toBe(0xd8);
    }
  });

  test('[F01] loads production SPA in Chromium with zero uncaught pageerrors and hydrated Case #04 state', async ({
    scratchDir,
    mockLlm,
    spawnIsolatedServer,
    page,
  }) => {
    ensureProductionDistBuilt(scratchDir);
    const prodSrv = await spawnIsolatedServer({
      nodeEnv: 'production',
      preconfigureMockLlm: mockLlm,
    });

    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await prodSrv.api.seedCase04();
    await openWorkbench(page, prodSrv.origin);
    await expect(page.locator('header.lg-header')).toContainText('FieldNotes');
    const stages = page.getByRole('tablist', { name: 'Investigation stages' });
    await expect(stages.getByRole('tab')).toHaveCount(4);
    await expect(stages.getByRole('tab', { name: /Data Curation/, selected: true })).toBeVisible();
    await expect(page.getByTestId('sources-card-footer')).toContainText('11 research excerpts');
    await expect(page.getByTestId(/^slice-drill-row-/)).toHaveCount(CASE_04_EXPECTED.counts.slices);
    expect(pageErrors).toEqual([]);
  });

  // ==========================================================================
  // F02: Isomorphic PGlite+pgvector / Postgres Engine (6 tests)
  // ==========================================================================

  test('[F02] GET /api/health reports local PGlite storage and no active project on fresh boot', async ({
    api,
  }) => {
    const health = await api.getHealth();
    expect(health.ok).toBe(true);
    expect(health.storageMode).toBe('pglite');
    expect(health.blobMode).toBe('local');
    expect(health.activeProjectId).toBeNull();
    expect(health.modelConfigured).toBe(true);
  });

  test('[F02] persists created projects, custom notes, and curation focus mutations across full server.restart() on disk FIELDNOTES_PGDATA_DIR', async ({
    mockLlm,
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer({
      preconfigureMockLlm: mockLlm,
    });

    const created = await srv.api.createProject({
      title: 'Persistent Substation Thermal Audit',
      description: 'Verifies PGlite WAL durability across process restart',
    });
    const noteRes = await srv.api.addNoteSource(created.project.id, {
      title: 'Feeder #12 Dusk Thermal Log',
      modality: 'document',
      content:
        'Operator Chen: Feeder #12 busbar reached 68C at 21:30.\n\nOperator Chen: Secondary relay contactor clicked intermittently.',
    });
    expect(noteRes.slices.length).toBeGreaterThanOrEqual(1);
    const targetSliceId = noteRes.slices[0].id;

    if (noteRes.slices.length > 1) {
      await srv.api.patchCuration(created.project.id, {
        focusOnlySliceIds: [targetSliceId],
      });
    }

    await srv.restart();

    const afterHealth = await srv.api.getHealth();
    expect(afterHealth.ok).toBe(true);
    expect(afterHealth.storageMode).toBe('pglite');

    const afterBootstrap = await srv.api.getBootstrap();
    expect(afterBootstrap.projects.some((p) => p.id === created.project.id)).toBe(true);

    const { workspace } = await srv.api.getWorkspace(created.project.id);
    expect(workspace.projectTitle ?? created.project.title).toBe(
      'Persistent Substation Thermal Audit',
    );
    expect(workspace.sources.some((s) => s.title === 'Feeder #12 Dusk Thermal Log')).toBe(
      true,
    );
    expect(workspace.slices.some((sl) => sl.id === targetSliceId && sl.focused)).toBe(
      true,
    );
  });

  test('[F02] boots cleanly with memory:// virtual PGlite URI reporting storageMode: pglite and zero on-disk pgdata directory', async ({
    mockLlm,
    spawnIsolatedServer,
  }) => {
    const memSrv = await spawnIsolatedServer({
      pgdataDir: 'memory://',
      preconfigureMockLlm: mockLlm,
    });

    const health = await memSrv.api.getHealth();
    expect(health.ok).toBe(true);
    expect(health.storageMode).toBe('pglite');
    expect(health.blobMode).toBe('local');

    expect(health.activeProjectId).toBeNull();
    await memSrv.api.seedCase04();
    const boot = await memSrv.api.getBootstrap();
    expect(boot.activeProjectId).toBe(CASE_04_EXPECTED.projectId);
    assert.ok(boot.workspace);
    expect(boot.workspace.sources).toHaveLength(CASE_04_EXPECTED.counts.sources);
    expect(boot.workspace.slices).toHaveLength(CASE_04_EXPECTED.counts.slices);

    const defaultDiskPgDir = path.join(memSrv.dataDir, 'pgdata');
    expect(fs.existsSync(defaultDiskPgDir)).toBe(false);
  });

  test('[F02] honors case-insensitive MEMORY://<id> virtual PGlite URI and bypasses ambient DATABASE_URL', async ({
    mockLlm,
    spawnIsolatedServer,
  }) => {
    const memNamedSrv = await spawnIsolatedServer({
      pgdataDir: 'MEMORY://ephemeral-virtual-case04',
      preconfigureMockLlm: mockLlm,
      envOverrides: {
        DATABASE_URL: 'postgres://unused-host.invalid:5432/never_connect',
      },
    });

    const health = await memNamedSrv.api.getHealth();
    expect(health.ok).toBe(true);
    expect(health.storageMode).toBe('pglite');

    await memNamedSrv.api.seedCase04();
    const { workspace } = await memNamedSrv.api.getWorkspace(CASE_04_EXPECTED.projectId);
    expect(workspace.canonicalNodes).toHaveLength(CASE_04_EXPECTED.counts.nodes);
    expect(workspace.relations).toHaveLength(CASE_04_EXPECTED.counts.edges);
  });

  test('[F02] sustains 15 concurrent read queries across health, bootstrap, projects, workspace, and export without PGlite contention', async ({
    api,
  }) => {
    await api.seedCase04();
    const [
      h1,
      h2,
      h3,
      b1,
      b2,
      b3,
      p1,
      p2,
      p3,
      w1,
      w2,
      w3,
      e1,
      e2,
      e3,
    ] = await Promise.all([
      api.getHealth(),
      api.getHealth(),
      api.getHealth(),
      api.getBootstrap(),
      api.getBootstrap(),
      api.getBootstrap(),
      api.listProjects(),
      api.listProjects(),
      api.listProjects(),
      api.getWorkspace(CASE_04_EXPECTED.projectId),
      api.getWorkspace(CASE_04_EXPECTED.projectId),
      api.getWorkspace(CASE_04_EXPECTED.projectId),
      api.exportProject(CASE_04_EXPECTED.projectId),
      api.exportProject(CASE_04_EXPECTED.projectId),
      api.exportProject(CASE_04_EXPECTED.projectId),
    ]);

    for (const h of [h1, h2, h3]) {
      expect(h.ok).toBe(true);
      expect(h.storageMode).toBe('pglite');
    }
    for (const b of [b1, b2, b3]) {
      expect(b.workspace?.slices).toHaveLength(CASE_04_EXPECTED.counts.slices);
    }
    for (const p of [p1, p2, p3]) {
      expect(p.projects).toHaveLength(1);
    }
    for (const w of [w1, w2, w3]) {
      expect(w.workspace.sources).toHaveLength(CASE_04_EXPECTED.counts.sources);
    }
    for (const e of [e1, e2, e3]) {
      expect(e.formatVersion).toBe('fieldnotes-project-export-v1');
      expect(e.knowledgeGraph.canonicalNodes).toHaveLength(CASE_04_EXPECTED.counts.nodes);
    }
  });

  test('[F02] stores vector(768) slice embeddings in PGlite enabling pgvector cosine similarity scoping', async ({
    api,
    mockLlm,
  }) => {
    const created = await api.createProject({
      title: 'Pgvector Cosine Verification Project',
    });
    const pdf = createPdfFixture({
      title: 'Relay Cabinet R-04 Voltage & Breaker Audit',
    });
    const uploaded = await api.uploadSource(created.project.id, pdf);
    expect(uploaded.slices.length).toBeGreaterThanOrEqual(1);

    await api.addNoteSource(created.project.id, {
      title: 'Orchard Irrigation Log',
      modality: 'document',
      content: 'Orchard canopy drip irrigation soil moisture and harvest schedule.',
    });

    mockLlm.clearRequests();
    const sse = await api.streamSidekick(created.project.id, {
      prompt: 'Focus slices semantically matching electrical relay cabinet R-04 breaker voltage',
      stage: 'sources',
    });
    expect(sse.httpStatus).toBe(200);
    expect(sse.messageFinal).not.toBeNull();
    const finalWs = sse.messageFinal!.workspace;
    const hardwareFocused = finalWs.slices.some(
      (sl) => sl.sourceId === uploaded.source.id && sl.focused,
    );
    expect(hardwareFocused).toBe(true);
  });

  // ==========================================================================
  // F03: 19-Table Relational, Vector & Graph Schema (6 tests)
  // ==========================================================================

  test('[F03] exportProject bundle verifies core project, themes, sources, slices, artifacts, and agentMessages relational tables', async ({
    api,
  }) => {
    await api.seedCase04();
    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(bundle.formatVersion).toBe('fieldnotes-project-export-v1');
    expect(bundle.version).toBe('1.0');
    expect(bundle.project.id).toBe(CASE_04_EXPECTED.projectId);
    expect(bundle.project.isCase04Seed).toBe(true);
    expect(bundle.project.ontologyColdStart).toBe(false);
    expect(bundle.project.schemaVersion).toBe(1);

    expect(bundle.themes).toHaveLength(CASE_04_EXPECTED.counts.themes);
    for (const expectedTheme of CASE_04_EXPECTED.themes) {
      const match = bundle.themes.find((t) => t.slug === expectedTheme.slug);
      expect(match).toBeDefined();
      expect(match?.id).toBe(expectedTheme.id);
      expect(match?.label).toBe(expectedTheme.label);
      expect(match?.takeaway).toBe(expectedTheme.takeaway);
    }

    expect(bundle.sources).toHaveLength(CASE_04_EXPECTED.counts.sources);
    expect(bundle.slices).toHaveLength(CASE_04_EXPECTED.counts.slices);
    expect(bundle.artifacts).toHaveLength(CASE_04_EXPECTED.counts.artifacts);
    expect(bundle.artifacts[0].id).toBe(CASE_04_EXPECTED.initialArtifact.id);
    expect(bundle.artifacts[0].markdownContent.length).toBeGreaterThan(80);
    expect(bundle.agentMessages).toHaveLength(CASE_04_EXPECTED.counts.messages);
    expect(bundle.agentMessages[0].id).toBe(CASE_04_EXPECTED.initialMessageId);
  });

  test('[F03] sourceAnchors table persists PP-Structure-ready anchorKind, pageNo, startSec/endSec, normalized bbox, speaker, and structuredPayload', async ({
    api,
  }) => {
    await api.seedCase04();
    // 1. Verify seeded Case #04 anchor kinds + preset table anchor
    await api.addPresetSource(CASE_04_EXPECTED.projectId, {
      presetId: 'PRESET-PDF-SENSOR',
    });
    const seedBundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    const seedKinds = new Set(seedBundle.sourceAnchors.map((a) => a.anchorKind));
    expect(seedKinds.has('paragraph')).toBe(true);
    expect(seedKinds.has('footnote')).toBe(true);
    expect(seedKinds.has('speaker_turn')).toBe(true);
    expect(seedKinds.has('audio_segment')).toBe(true);
    expect(seedKinds.has('audio_event')).toBe(true);
    expect(seedKinds.has('image_region')).toBe(true);
    expect(seedKinds.has('video_keyframe')).toBe(true);
    expect(seedKinds.has('table')).toBe(true);

    const imgAnchor = seedBundle.sourceAnchors.find((a) => a.anchorKind === 'image_region');
    expect(imgAnchor?.bbox).not.toBeNull();
    expect(imgAnchor!.bbox!.x).toBeGreaterThanOrEqual(0);
    expect(imgAnchor!.bbox!.w).toBeLessThanOrEqual(100);

    const audioEventAnchor = seedBundle.sourceAnchors.find(
      (a) => a.anchorKind === 'audio_event',
    );
    expect(audioEventAnchor?.startSec).toBe(15);
    expect(audioEventAnchor?.endSec).toBe(29);
    expect(audioEventAnchor?.structuredPayload?.acousticEvent).toBeTruthy();

    // 2. Upload PDF on a fresh project to verify table markdownTable & formula latex structuredPayload
    const proj = await api.createProject({ title: 'PP-Structure Anchor Schema Test' });
    await api.uploadSource(proj.project.id, createPdfFixture());
    const customBundle = await api.exportProject(proj.project.id);
    const customKinds = new Set(customBundle.sourceAnchors.map((a) => a.anchorKind));
    expect(customKinds.has('table')).toBe(true);
    expect(customKinds.has('formula')).toBe(true);

    const tableAnc = customBundle.sourceAnchors.find((a) => a.anchorKind === 'table');
    const formulaAnc = customBundle.sourceAnchors.find((a) => a.anchorKind === 'formula');
    expect(tableAnc?.structuredPayload?.markdownTable).toContain('|');
    expect(formulaAnc?.structuredPayload?.latex).toBeTruthy();
  });

  test('[F03] ontologyPool and lensTypeMemberships tables persist shared entity/relation pools with per-lens overrides', async ({
    api,
  }) => {
    await api.seedCase04();
    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(bundle.ontologyPool.entityTypes).toHaveLength(
      CASE_04_EXPECTED.lenses.balanced.entityCount,
    );
    expect(bundle.ontologyPool.relationTypes).toHaveLength(
      CASE_04_EXPECTED.lenses.balanced.relationCount,
    );
    expect(bundle.ontologyPool.lenses).toHaveLength(CASE_04_EXPECTED.counts.lenses);
    expect(bundle.ontologyPool.memberships.length).toBeGreaterThanOrEqual(20);

    const entityOverrides = bundle.ontologyPool.memberships.filter(
      (m) => m.memberKind === 'entity' && m.overrideName !== null,
    );
    const relationOverrides = bundle.ontologyPool.memberships.filter(
      (m) => m.memberKind === 'relation' && (m.overrideName !== null || m.overrideLabel !== null),
    );
    expect(entityOverrides.some((m) => m.overrideName === '夜间行人')).toBe(true);
    expect(entityOverrides.some((m) => m.overrideName === '配电与灯具资产')).toBe(true);
    expect(relationOverrides.length).toBeGreaterThan(0);
  });

  test('[F03] knowledgeGraph tables persist canonicalNodes (layoutX/Y, aliases, mergedIntoId), mentions, relations (edgeNature), tripleSlices, and overrides', async ({
    api,
  }) => {
    await api.seedCase04();
    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    const kg = bundle.knowledgeGraph;

    expect(kg.canonicalNodes).toHaveLength(CASE_04_EXPECTED.counts.nodes);
    for (const expectedNode of CASE_04_EXPECTED.nodes) {
      const actual = kg.canonicalNodes.find((n) => n.id === expectedNode.id);
      expect(actual).toBeDefined();
      expect(actual?.canonicalName).toBe(expectedNode.canonicalName);
      expect(actual?.layoutX).toBe(expectedNode.layoutX);
      expect(actual?.layoutY).toBe(expectedNode.layoutY);
      expect(actual?.mergedIntoId).toBeNull();
      expect(actual?.aliases.length).toBeGreaterThan(0);
    }

    expect(kg.mentions).toHaveLength(CASE_04_EXPECTED.counts.mentions);
    expect(kg.relations).toHaveLength(CASE_04_EXPECTED.counts.edges);
    expect(kg.relations.filter((r) => r.edgeNature === 'observed')).toHaveLength(4);
    expect(kg.relations.filter((r) => r.edgeNature === 'tension')).toHaveLength(1);
    expect(kg.relations.filter((r) => r.edgeNature === 'hypothesis')).toHaveLength(1);

    const validTripleIds = new Set(kg.relations.map((r) => r.id));
    const validSliceIds = new Set(bundle.slices.map((s) => s.id));
    expect(kg.tripleSlices.length).toBeGreaterThanOrEqual(6);
    for (const ts of kg.tripleSlices) {
      expect(validTripleIds.has(ts.tripleId)).toBe(true);
      expect(validSliceIds.has(ts.sliceId)).toBe(true);
    }
    expect(Array.isArray(kg.overrides)).toBe(true);
  });

  test('[F03] provider_profiles and task_model_bindings tables persist 4 capability slot bindings alongside workspace schema', async ({
    api,
  }) => {
    const status = await api.getModelStatus();
    expect(status.configured).toBe(true);
    expect(status.allSlotsConfigured).toBe(true);
    expect(status.providers.length).toBeGreaterThanOrEqual(1);

    const primaryProvider = status.providers[0];
    expect(primaryProvider.enabled).toBe(true);
    expect(primaryProvider.hasApiKey).toBe(true);
    expect(primaryProvider.maskedApiKey).toBeTruthy();

    for (const slot of ALL_TASK_MODEL_SLOTS) {
      const binding = status.slots[slot];
      expect(binding.slot).toBe(slot);
      expect(binding.configured).toBe(true);
      expect(binding.providerId).toBe(primaryProvider.id);
      expect(binding.modelId).toBeTruthy();
    }
  });

  test('[F03] artifacts and agentMessages tables persist versioned lineage (parentArtifactId, versionNo) and conversational telemetry', async ({
    api,
  }) => {
    await api.seedCase04();
    const v1Run = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Synthesize a design brief for East Alley luminaire repairs',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'design',
      },
    });
    expect(v1Run.messageFinal?.message.artifact).toBeDefined();
    const v1 = v1Run.messageFinal!.message.artifact!;
    expect(v1.id).toBeTruthy();

    const v2Run = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Rewrite section 2 to focus on Relay Cabinet R-04 dusk contactor wear',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'design',
        parentArtifactId: v1.id ?? null,
        targetSectionIndex: 1,
      },
    });
    expect(v2Run.messageFinal?.message.artifact).toBeDefined();
    const v2 = v2Run.messageFinal!.message.artifact!;
    expect(v2.parentArtifactId).toBe(v1.id);
    expect((v2.versionNo ?? 0)).toBeGreaterThan(v1.versionNo ?? 1);

    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(bundle.artifacts.some((a) => a.id === v1.id)).toBe(true);
    expect(bundle.artifacts.some((a) => a.id === v2.id && a.parentArtifactId === v1.id)).toBe(
      true,
    );
    expect(bundle.agentMessages.length).toBeGreaterThanOrEqual(5);
  });

  // ==========================================================================
  // F04: Isomorphic BlobStorageAdapter (6 tests)
  // ==========================================================================

  test('[F04] local BlobStorageAdapter stores uploaded binary media under project blobsDir and round-trips via /blobs/:blobKey', async ({
    appServer,
    api,
  }) => {
    const created = await api.createProject({ title: 'Local Blob Round-Trip Lab' });
    const wav = createWavFixture({ filename: 'Relay_Hum_12s.wav', durationSec: 12 });
    const uploaded = await api.uploadSource(created.project.id, wav);

    expect(uploaded.source.hasBlob).toBe(true);
    expect(uploaded.source.mediaUrl).toContain(`/api/projects/${created.project.id}/sources/`);

    const bundle = await api.exportProject(created.project.id);
    const exportedSource = bundle.sources.find((s) => s.id === uploaded.source.id);
    expect(exportedSource?.blobKey).toBeTruthy();

    const projectBlobDir = path.join(appServer.blobsDir, created.project.id);
    expect(fs.existsSync(projectBlobDir)).toBe(true);

    const blobRes = await api.fetchProjectBlob(
      created.project.id,
      exportedSource!.blobKey!,
    );
    expect(blobRes.status).toBe(200);
    expect(blobRes.acceptRanges).toBe('bytes');
    expect(Buffer.compare(blobRes.body, wav.buffer)).toBe(0);
  });

  test('[F04] GET /sources/:sourceId/media without Range header streams 200 OK full binary payload with Accept-Ranges: bytes', async ({
    api,
  }) => {
    const created = await api.createProject({ title: 'Full Media 200 Stream Lab' });
    const mp4 = createMp4Fixture({ filename: 'Street_Detour_12s.mp4', durationSec: 12 });
    const uploaded = await api.uploadSource(created.project.id, mp4);

    const res = await api.fetchSourceMedia(created.project.id, uploaded.source.id);
    expect(res.status).toBe(200);
    expect(res.acceptRanges).toBe('bytes');
    expect((res.contentType ?? '').toLowerCase()).toContain('video/mp4');
    expect(res.contentLength).toBe(mp4.sizeBytes);
    expect(res.body.byteLength).toBe(mp4.sizeBytes);
    expect(Buffer.compare(res.body, mp4.buffer)).toBe(0);
  });

  test('[F04] serves RFC 9110 206 Partial Content for prefix (bytes=0-1023) and mid-stream (bytes=4096-8191) byte ranges', async ({
    api,
  }) => {
    const created = await api.createProject({ title: 'Prefix & Mid Range 206 Lab' });
    const wav = createWavFixture({ filename: 'Patrol_24kHz.wav', durationSec: 12 });
    const uploaded = await api.uploadSource(created.project.id, wav);
    const total = wav.sizeBytes;

    const prefixRes = await api.fetchSourceMedia(
      created.project.id,
      uploaded.source.id,
      'bytes=0-1023',
    );
    expect(prefixRes.status).toBe(206);
    expect(prefixRes.acceptRanges).toBe('bytes');
    expect(prefixRes.contentRange).toBe(`bytes 0-1023/${total}`);
    expect(prefixRes.contentLength).toBe(1024);
    expect(prefixRes.body.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(Buffer.compare(prefixRes.body, wav.buffer.subarray(0, 1024))).toBe(0);

    const midRes = await api.fetchSourceMedia(
      created.project.id,
      uploaded.source.id,
      'bytes=4096-8191',
    );
    expect(midRes.status).toBe(206);
    expect(midRes.contentRange).toBe(`bytes 4096-8191/${total}`);
    expect(midRes.contentLength).toBe(4096);
    expect(Buffer.compare(midRes.body, wav.buffer.subarray(4096, 8192))).toBe(0);
  });

  test('[F04] serves RFC 9110 206 Partial Content for suffix (bytes=-512) and open-ended (bytes=2048-) byte ranges', async ({
    api,
  }) => {
    const created = await api.createProject({ title: 'Suffix & Open-Ended Range Lab' });
    const pdf = createPdfFixture({ filename: 'Audit_3Page.pdf', pageCount: 3 });
    const uploaded = await api.uploadSource(created.project.id, pdf);
    const total = pdf.sizeBytes;

    const suffixRes = await api.fetchSourceMedia(
      created.project.id,
      uploaded.source.id,
      'bytes=-512',
    );
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.contentRange).toBe(`bytes ${total - 512}-${total - 1}/${total}`);
    expect(suffixRes.contentLength).toBe(512);
    expect(suffixRes.body.toString('ascii')).toContain('%%EOF');
    expect(Buffer.compare(suffixRes.body, pdf.buffer.subarray(total - 512))).toBe(0);

    const openRes = await api.fetchSourceMedia(
      created.project.id,
      uploaded.source.id,
      'bytes=2048-',
    );
    expect(openRes.status).toBe(206);
    expect(openRes.contentRange).toBe(`bytes 2048-${total - 1}/${total}`);
    expect(openRes.contentLength).toBe(total - 2048);
    expect(Buffer.compare(openRes.body, pdf.buffer.subarray(2048))).toBe(0);
  });

  test('[F04] HEAD /sources/:sourceId/media returns accurate Content-Length, Accept-Ranges, and Content-Range headers with empty body', async ({
    api,
  }) => {
    const created = await api.createProject({ title: 'HEAD Media Probe Lab' });
    const png = createPngFixture({ filename: 'Cabinet_BBox.png' });
    const uploaded = await api.uploadSource(created.project.id, png);

    const headFull = await api.headSourceMedia(created.project.id, uploaded.source.id);
    expect(headFull.status).toBe(200);
    expect(headFull.acceptRanges).toBe('bytes');
    expect((headFull.contentType ?? '').toLowerCase()).toContain('image/png');
    expect(headFull.contentLength).toBe(png.sizeBytes);
    expect(headFull.body.byteLength).toBe(0);

    const headRange = await api.headSourceMedia(
      created.project.id,
      uploaded.source.id,
      'bytes=0-255',
    );
    expect(headRange.status).toBe(206);
    expect(headRange.contentRange).toBe(`bytes 0-255/${png.sizeBytes}`);
    expect(headRange.contentLength).toBe(256);
    expect(headRange.body.byteLength).toBe(0);
  });

  test('[F04] DELETE /api/projects/:projectId purges project blob files on disk while keeping sibling project blobs intact', async ({
    appServer,
    api,
  }) => {
    const projA = await api.createProject({ title: 'Disposable Blob Project A' });
    const projB = await api.createProject({ title: 'Retained Blob Project B' });

    const wavA = createWavFixture({ filename: 'Temp_A.wav', durationSec: 4 });
    const pngB = createPngFixture({ filename: 'Keep_B.png' });

    const upA = await api.uploadSource(projA.project.id, wavA);
    const upB = await api.uploadSource(projB.project.id, pngB);

    const dirA = path.join(appServer.blobsDir, projA.project.id);
    const dirB = path.join(appServer.blobsDir, projB.project.id);
    expect(fs.existsSync(dirA)).toBe(true);
    expect(fs.existsSync(dirB)).toBe(true);

    const delRes = await api.deleteProject(projA.project.id);
    expect(delRes.ok).toBe(true);

    const dirARemainingFiles = fs.existsSync(dirA) ? fs.readdirSync(dirA) : [];
    expect(dirARemainingFiles).toHaveLength(0);

    const deletedMedia = await api.fetchSourceMedia(projA.project.id, upA.source.id);
    expect(deletedMedia.status).toBe(404);

    const keptMedia = await api.fetchSourceMedia(projB.project.id, upB.source.id);
    expect(keptMedia.status).toBe(200);
    expect(Buffer.compare(keptMedia.body, pngB.buffer)).toBe(0);
  });

  // ==========================================================================
  // F05: Multi-Project Lifecycle & On-Demand Case #04 (6 tests)
  // ==========================================================================

  test('[F05] POST /api/projects/seed-case04 activates the sample without duplicating its data', async ({
    api,
  }) => {
    const first = await api.seedCase04();
    expect(first.seeded).toBe(true);
    expect(first.project.id).toBe(CASE_04_EXPECTED.projectId);
    expect(first.activeProjectId).toBe(first.project.id);
    expect(first.workspace.projectId).toBe(first.project.id);
    const repeat = await api.seedCase04();
    expect(repeat.seeded).toBe(false);
    expect(repeat.activeProjectId).toBe(first.project.id);

    const boot = await api.getBootstrap();
    expect(boot.projects).toHaveLength(1);
    expect(boot.activeProjectId).toBe(CASE_04_EXPECTED.projectId);
    const ws = boot.workspace;
    assert.ok(ws);

    expect(ws.projectId).toBe(CASE_04_EXPECTED.projectId);
    expect(ws.isCase04Seed).toBe(true);
    expect(ws.sources.map((s) => s.id)).toEqual([...CASE_04_EXPECTED.sourceIds]);
    expect(ws.slices.map((s) => s.id)).toEqual([...CASE_04_EXPECTED.sliceIds]);

    const countByTheme = (slug: string): number =>
      ws.slices.filter((sl) => sl.themes.includes(slug)).length;
    expect(countByTheme('contradiction')).toBe(CASE_04_EXPECTED.themeSliceCounts.contradiction);
    expect(countByTheme('hardware')).toBe(CASE_04_EXPECTED.themeSliceCounts.hardware);
    expect(countByTheme('mobility')).toBe(CASE_04_EXPECTED.themeSliceCounts.mobility);

    expect(ws.projectThemes).toHaveLength(CASE_04_EXPECTED.counts.themes);
    expect(ws.lenses).toHaveLength(CASE_04_EXPECTED.counts.lenses);
    expect(ws.canonicalNodes).toHaveLength(CASE_04_EXPECTED.counts.nodes);
    for (const expected of CASE_04_EXPECTED.nodes) {
      const node = ws.canonicalNodes?.find((n) => n.id === expected.id);
      expect(node).toMatchObject(expected);
    }

    expect(ws.mentions).toHaveLength(CASE_04_EXPECTED.counts.mentions);
    expect(ws.mentions.filter((m) => m.status === 'verified')).toHaveLength(
      CASE_04_EXPECTED.counts.verifiedMentions,
    );
    expect(ws.mentions.filter((m) => m.status === 'suggested')).toHaveLength(
      CASE_04_EXPECTED.counts.suggestedMentions,
    );

    expect(ws.relations).toHaveLength(CASE_04_EXPECTED.counts.edges);
    expect(ws.generatedArtifact?.id).toBe(CASE_04_EXPECTED.initialArtifact.id);
    expect(ws.agentMessages[0]?.id).toBe(CASE_04_EXPECTED.initialMessageId);
  });

  test('[F05] POST /api/projects creates an isolated blank project with ontologyColdStart: true, schemaVersion: 0, and zero entities', async ({
    api,
  }) => {
    const res = await api.createProject({
      title: 'Night Market Grid Study',
      description: 'Fresh single-researcher blank project',
    });

    expect(res.project.id).toMatch(/^proj-/);
    expect(res.project.title).toBe('Night Market Grid Study');
    expect(res.project.isCase04Seed).toBe(false);
    expect(res.project.isActive).toBe(true);
    expect(res.project.sourceCount).toBe(0);
    expect(res.project.sliceCount).toBe(0);
    expect(res.project.nodeCount).toBe(0);
    expect(res.project.edgeCount).toBe(0);

    expect(res.workspace.stage).toBe('sources');
    expect(res.workspace.ontologyColdStart).toBe(true);
    expect(res.workspace.schemaVersion).toBe(0);
    expect(res.workspace.sources).toHaveLength(0);
    expect(res.workspace.slices).toHaveLength(0);
    expect(res.workspace.entityTypes).toHaveLength(0);
    expect(res.workspace.relationTypes).toHaveLength(0);
    expect(res.workspace.relations).toHaveLength(0);
  });

  test('[F05] POST /api/projects/:projectId/activate switches active workspace cleanly without cross-project data leakage', async ({
    api,
  }) => {
    await api.seedCase04();
    const second = await api.createProject({ title: 'Transit Depot Acoustic Audit' });
    await api.addNoteSource(second.project.id, {
      title: 'Platform #3 Dispatch Note',
      modality: 'document',
      content: 'Dispatcher logged a 14-minute headway gap on Route 9.',
    });

    const backToCase04 = await api.activateProject(CASE_04_EXPECTED.projectId);
    expect(backToCase04.activeProjectId).toBe(CASE_04_EXPECTED.projectId);
    expect(backToCase04.workspace.sources).toHaveLength(CASE_04_EXPECTED.counts.sources);
    expect(
      backToCase04.workspace.sources.some((s) => s.title === 'Platform #3 Dispatch Note'),
    ).toBe(false);

    const backToSecond = await api.activateProject(second.project.id);
    expect(backToSecond.activeProjectId).toBe(second.project.id);
    expect(backToSecond.workspace.sources).toHaveLength(1);
    expect(backToSecond.workspace.sources[0].title).toBe('Platform #3 Dispatch Note');

    const listed = await api.listProjects();
    expect(listed.activeProjectId).toBe(second.project.id);
  });

  test('[F05] POST /api/projects/:projectId/ontology/lens projects balanced, safety, and audit lenses in <10ms server elapsedMs with zero LLM calls', async ({
    api,
    mockLlm,
  }) => {
    await api.seedCase04();
    mockLlm.clearRequests();

    // 1. Switch to 'safety' lens
    const safetyRes = await api.switchLens(CASE_04_EXPECTED.projectId, 'safety');
    expect(safetyRes.elapsedMs).toBeLessThan(10);
    expect(safetyRes.workspace.activeLens).toBe('safety');
    expect(safetyRes.workspace.entityTypes).toHaveLength(
      CASE_04_EXPECTED.lenses.safety.entityCount,
    );
    expect(safetyRes.workspace.entityTypes.map((e) => e.name)).toContain('夜间行人');
    expect(safetyRes.workspace.entityTypes.map((e) => e.name)).toContain('照明安全隐患');
    expect(safetyRes.workspace.relationTypes).toHaveLength(
      CASE_04_EXPECTED.lenses.safety.relationCount,
    );
    const safetyEntityIds = new Set(safetyRes.workspace.entityTypes.map((e) => e.id));
    const safetyNodes = (safetyRes.workspace.canonicalNodes ?? []).filter((n) =>
      safetyEntityIds.has(n.primaryTypeId),
    );
    expect(safetyNodes).toHaveLength(CASE_04_EXPECTED.lenses.safety.projectedNodeCount);
    expect(safetyNodes.some((n) => n.id === 'node-wo-612')).toBe(false);

    // 2. Switch to 'audit' lens
    const auditRes = await api.switchLens(CASE_04_EXPECTED.projectId, 'audit');
    expect(auditRes.elapsedMs).toBeLessThan(10);
    expect(auditRes.workspace.activeLens).toBe('audit');
    expect(auditRes.workspace.entityTypes).toHaveLength(
      CASE_04_EXPECTED.lenses.audit.entityCount,
    );
    expect(auditRes.workspace.entityTypes.map((e) => e.name)).toContain('配电与灯具资产');
    expect(auditRes.workspace.entityTypes.map((e) => e.name)).toContain('运维工单台账');
    expect(auditRes.workspace.relationTypes).toHaveLength(
      CASE_04_EXPECTED.lenses.audit.relationCount,
    );
    const auditEntityIds = new Set(auditRes.workspace.entityTypes.map((e) => e.id));
    const auditNodes = (auditRes.workspace.canonicalNodes ?? []).filter((n) =>
      auditEntityIds.has(n.primaryTypeId),
    );
    expect(auditNodes).toHaveLength(CASE_04_EXPECTED.lenses.audit.projectedNodeCount);
    expect(auditNodes.some((n) => n.id === 'node-lin')).toBe(false);

    // 3. Switch back to 'balanced' lens
    const balancedRes = await api.switchLens(CASE_04_EXPECTED.projectId, 'balanced');
    expect(balancedRes.elapsedMs).toBeLessThan(10);
    expect(balancedRes.workspace.activeLens).toBe('balanced');
    expect(balancedRes.workspace.entityTypes).toHaveLength(
      CASE_04_EXPECTED.lenses.balanced.entityCount,
    );
    expect(balancedRes.workspace.relationTypes).toHaveLength(
      CASE_04_EXPECTED.lenses.balanced.relationCount,
    );

    expect(mockLlm.getRequests()).toHaveLength(0);
  });

  test('[F05] DELETE /api/projects/:projectId removes target project and transitions activeProjectId cleanly to remaining Case #04 workspace', async ({
    api,
  }) => {
    await api.seedCase04();
    const temp = await api.createProject({ title: 'Ephemeral Scratch Study' });
    const beforeList = await api.listProjects();
    expect(beforeList.activeProjectId).toBe(temp.project.id);
    expect(beforeList.projects.length).toBeGreaterThanOrEqual(2);

    const del = await api.deleteProject(temp.project.id);
    expect(del.ok).toBe(true);
    expect(del.activeProjectId).toBe(CASE_04_EXPECTED.projectId);
    expect(del.workspace?.projectId).toBe(CASE_04_EXPECTED.projectId);

    const afterList = await api.listProjects();
    expect(afterList.projects.some((p) => p.id === temp.project.id)).toBe(false);
    expect(afterList.activeProjectId).toBe(CASE_04_EXPECTED.projectId);
  });

  test('[F05] GET /api/projects/:projectId/export produces a complete, self-consistent portable JSON backup bundle', async ({
    api,
  }) => {
    await api.seedCase04();
    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(Number.isNaN(Date.parse(bundle.exportedAt))).toBe(false);
    expect(Number.isNaN(Date.parse(bundle.project.createdAt))).toBe(false);

    const sourceIds = new Set(bundle.sources.map((s) => s.id));
    for (const anc of bundle.sourceAnchors) {
      expect(sourceIds.has(anc.sourceId)).toBe(true);
    }
    for (const sl of bundle.slices) {
      expect(sourceIds.has(sl.sourceId)).toBe(true);
    }
    const nodeIds = new Set(bundle.knowledgeGraph.canonicalNodes.map((n) => n.id));
    for (const rel of bundle.knowledgeGraph.relations) {
      expect(nodeIds.has(rel.fromNodeId)).toBe(true);
      expect(nodeIds.has(rel.toNodeId)).toBe(true);
    }
  });

  // ==========================================================================
  // F06: Domain & Shared API Contract Extensions (6 tests)
  // ==========================================================================

  test('[F06] GET /api/bootstrap delivers backward-compatible StudioState alongside extended multi-project and modelStatus fields', async ({
    api,
  }) => {
    await api.seedCase04();
    const boot = await api.getBootstrap();
    expect(boot.projects).toHaveLength(1);
    expect(boot.activeProjectId).toBe(CASE_04_EXPECTED.projectId);
    expect(boot.modelStatus.configured).toBe(true);

    const ws = boot.workspace;
    assert.ok(ws);
    // Baseline StudioState fields
    expect(ws.stage).toBe('sources');
    expect(ws.sourcesSubPage).toBe('curation');
    expect(ws.selectedGraphItemId).toBe('REL-05');
    expect(ws.includeSuggestedInGraph).toBe(true);
    expect(ws.activeArtifactKind).toBe('framework');
    expect(typeof ws.seq).toBe('number');
    // Extended multi-project / backend fields
    expect(ws.projectId).toBe(CASE_04_EXPECTED.projectId);
    expect(ws.projectTitle).toBe(CASE_04_EXPECTED.title);
    expect(ws.isCase04Seed).toBe(true);
    expect(Array.isArray(ws.projectThemes)).toBe(true);
    expect(Array.isArray(ws.lenses)).toBe(true);
    expect(Array.isArray(ws.canonicalNodes)).toBe(true);
    expect(Array.isArray(ws.artifactHistory)).toBe(true);
  });

  test('[F06] supports 5-kind DeliverableKind ("timeline") while mapping LegacyArtifactKind activeArtifactKind to "custom"', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Synthesize a chronological timeline of June 12 closure vs June 16-18 blackout',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'timeline',
      },
    });

    expect(sse.httpStatus).toBe(200);
    expect(sse.messageFinal).not.toBeNull();
    const ws = sse.messageFinal!.workspace;
    expect(ws.generatedArtifact?.kind).toBe('timeline');
    expect(ws.activeArtifactKind).toBe('custom');
  });

  test('[F06] orders StudioState.artifactHistory descending (newest first) while ordering ProjectExportBundle.artifacts ascending (v1 -> v2)', async ({
    api,
  }) => {
    const created = await api.createProject({ title: 'Artifact Ordering Contract Check' });
    await api.uploadSource(created.project.id, createPdfFixture());
    await api.streamSidekick(created.project.id, {
      prompt: 'Induce lenses from slices',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    const v1Run = await api.streamSidekick(created.project.id, {
      prompt: 'Synthesize initial framework deliverable',
      stage: 'studio',
      explicitAction: { kind: 'synthesize_artifact', artifactKind: 'framework' },
    });
    const v1 = v1Run.messageFinal!.message.artifact!;

    const v2Run = await api.streamSidekick(created.project.id, {
      prompt: 'Rewrite section 2 to deepen hardware analysis',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'framework',
        parentArtifactId: v1.id ?? null,
        targetSectionIndex: 1,
      },
    });
    const v2 = v2Run.messageFinal!.message.artifact!;

    const { workspace } = await api.getWorkspace(created.project.id);
    expect(workspace.artifactHistory).toBeDefined();
    expect(workspace.artifactHistory!.length).toBeGreaterThanOrEqual(2);
    // StudioState.artifactHistory is DESC: newest (v2) first
    expect(workspace.artifactHistory![0].id).toBe(v2.id);
    expect(workspace.artifactHistory![0].versionNo).toBe(2);
    expect(workspace.generatedArtifact?.id).toBe(v2.id);

    const bundle = await api.exportProject(created.project.id);
    expect(bundle.artifacts.length).toBeGreaterThanOrEqual(2);
    // ProjectExportBundle.artifacts is ASC: chronological v1 -> v2
    expect(bundle.artifacts[0].id).toBe(v1.id);
    expect(bundle.artifacts[0].versionNo).toBe(1);
    expect(bundle.artifacts[bundle.artifacts.length - 1].id).toBe(v2.id);
    expect(bundle.artifacts[bundle.artifacts.length - 1].versionNo).toBe(2);
  });

  test('[F06] ProjectExportBundle exposes identical workspace and workspaceSnapshot keys matching GET /workspace', async ({
    api,
  }) => {
    await api.seedCase04();
    const [{ workspace }, bundle] = await Promise.all([
      api.getWorkspace(CASE_04_EXPECTED.projectId),
      api.exportProject(CASE_04_EXPECTED.projectId),
    ]);

    expect(bundle.workspace).toBeDefined();
    expect(bundle.workspaceSnapshot).toBeDefined();
    expect(bundle.workspace.projectId).toBe(bundle.workspaceSnapshot.projectId);
    expect(bundle.workspace.sources).toEqual(bundle.workspaceSnapshot.sources);
    expect(bundle.workspace.slices).toEqual(bundle.workspaceSnapshot.slices);
    expect(bundle.workspace.relations).toEqual(bundle.workspaceSnapshot.relations);

    expect(bundle.workspace.projectId).toBe(workspace.projectId);
    expect(bundle.workspace.sources.length).toBe(workspace.sources.length);
    expect(bundle.workspace.slices.length).toBe(workspace.slices.length);
    expect(bundle.workspace.schemaVersion).toBe(workspace.schemaVersion);
  });

  test('[F06] seeded and note sources omit optional blob fields while uploaded binary sources hydrate hasBlob, mediaUrl, mimeType, and blobKey', async ({
    api,
  }) => {
    await api.seedCase04();
    const { workspace: seedWs } = await api.getWorkspace(CASE_04_EXPECTED.projectId);
    const seedSrc = seedWs.sources[0];
    expect(Boolean(seedSrc.hasBlob)).toBe(false);
    expect(seedSrc.mediaUrl ?? null).toBeNull();

    const proj = await api.createProject({ title: 'Optional Blob Hydration Check' });
    const noteRes = await api.addNoteSource(proj.project.id, {
      title: 'Plain Note Source',
      modality: 'document',
      content: 'Field observation without binary attachment.',
    });
    expect(Boolean(noteRes.source.hasBlob)).toBe(false);
    expect(noteRes.source.mediaUrl ?? null).toBeNull();

    const png = createPngFixture({ filename: 'Uploaded_Evidence.png' });
    const binRes = await api.uploadSource(proj.project.id, png);
    expect(binRes.source.hasBlob).toBe(true);
    expect(binRes.source.mimeType).toBe('image/png');
    expect(binRes.source.mediaUrl).toMatch(
      new RegExp(`^/api/projects/${proj.project.id}/sources/.+/media$`),
    );
    expect(binRes.source.blobKey).toBeTruthy();
  });

  test('[F06] includeSuggestedInGraph projects all 7 Case #04 nodes and 6 edges vs 6 verified-only nodes and 4 observed edges', async ({
    api,
  }) => {
    await api.seedCase04();
    const { workspace } = await api.getWorkspace(CASE_04_EXPECTED.projectId);
    expect(workspace.includeSuggestedInGraph).toBe(true);

    const allMentions = workspace.mentions;
    const verifiedMentions = workspace.mentions.filter((m) => m.status === 'verified');
    const allNodeIds = new Set(allMentions.map((m) => m.canonicalNodeId));
    const verifiedOnlyNodeIds = new Set(verifiedMentions.map((m) => m.canonicalNodeId));

    // node-relay-r04 only has suggested mentions in initial seed before preset SRC-06 is added
    expect(allNodeIds.size).toBe(CASE_04_EXPECTED.counts.nodes); // 7
    expect(verifiedOnlyNodeIds.size).toBe(CASE_04_EXPECTED.counts.verifiedNodes); // 6
    expect(verifiedOnlyNodeIds.has('node-relay-r04')).toBe(false);

    const verifiedEdges = workspace.relations.filter((r) => r.status === 'verified');
    expect(workspace.relations).toHaveLength(CASE_04_EXPECTED.counts.edges); // 6
    expect(verifiedEdges).toHaveLength(CASE_04_EXPECTED.counts.verifiedEdges); // 4
  });
});
