import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Download } from '@playwright/test';
import {
  CASE_04_EXPECTED,
  addCase04PresetViaModal,
  assertZeroGraphApprovalButtons,
  assertTopNavSettings,
  openWorkbench,
  reloadWorkbench,
  openSampleWorkbench,
  createMp4Fixture,
  createPdfFixture,
  createPngFixture,
  createWavFixture,
  ensureSidekickComposerExpanded,
  ensureSidekickThreadOpen,
  expandSliceCard,
  expect,
  exportProjectJsonViaUi,
  getAddSourceButton,
  getColdStartCard,
  getDesktopStageTabs,
  getGraphCanvasSvg,
  getGraphDossier,
  getGraphEdgeGroups,
  assertGraphNodesInViewBox,
  selectGraphEdge,
  getGraphNodeById,
  getGraphEdgeById,
  getGraphNodeGroups,
  getInduceLensesButton,
  getModelSetupCardLocators,
  openModelSetup,
  ALL_TASK_MODEL_SLOTS,
  getOntologyLensGroup,
  getProjectCapsuleButton,
  getSidekickDock,
  getSliceMediaPlayButton,
  getStageTab,
  getThemeFilterList,
  openThemesDrawer,
  getTopHeader,
  createBlankProjectViaUi,
  pasteNoteViaModal,
  readEdgeVisualState,
  readSvgNodeCoords,
  selectStageTab,
  sendSidekickPromptViaUi,
  switchProjectViaUi,
  test,
  uploadFileViaModal,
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

async function readDownloadUtf8(download: Download): Promise<string> {
  const stream = await download.createReadStream();
  if (stream) {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf-8');
  }
  const dlPath = await download.path();
  if (!dlPath) {
    throw new Error('Playwright download returned neither stream nor local path.');
  }
  return fs.readFileSync(dlPath, 'utf-8');
}

test.describe('Tier 1 Happy-Path — F17 to F23 Apple Liquid Glass UI, Sidekick SSE & Unified Server', () => {
  // ==========================================================================
  // F17: TopNav.tsx Project Switcher Capsule (6 tests)
  // ==========================================================================

  test('[F17] renders FieldNotes wordmark, Project Switcher capsule, 4 stage tabs and Add source button', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    const header = getTopHeader(page);
    await expect(header).toBeVisible();
    await expect(header.getByTestId('topnav-brand-cover-btn')).toBeVisible();

    const capsule = getProjectCapsuleButton(page);
    await expect(capsule).toBeVisible();
    await expect(capsule).toContainText(/Case #04|East Alley/i);

    const tabs = getDesktopStageTabs(page);
    await expect(tabs).toHaveCount(4);
    await expect(getStageTab(page, 'sources')).toHaveAttribute('aria-selected', 'true');
    await expect(getStageTab(page, 'ontology')).toHaveAttribute('aria-selected', 'false');
    await expect(getStageTab(page, 'studio')).toHaveAttribute('aria-selected', 'false');

    await expect(getStageTab(page, 'synthesis')).toHaveAttribute('aria-selected', 'false');
    await expect(getAddSourceButton(page)).toBeVisible();
  });

  test('[F17] shows exactly one settings control and engine status across all four stages', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    for (const stage of ['sources', 'ontology', 'studio', 'synthesis'] as const) {
      await selectStageTab(page, stage);
      await assertTopNavSettings(page);
    }
  });

  test('[F17] switches active research project between Case #04 and a second project via TopNav Project Switcher capsule', async ({
    appServer,
    api,
    page,
  }) => {
    await api.seedCase04();
    const second = await api.createProject({ title: 'Harbor Substation Audit' });
    await api.addNoteSource(second.project.id, {
      title: 'Harbor Feeder Inspection Note',
      modality: 'document',
      content: 'Feeder breaker #H9 tripped during tidal surge.',
    });
    await api.activateProject(CASE_04_EXPECTED.projectId);

    await openWorkbench(page, appServer.origin);
    await expect(page.getByTestId('sources-left-rail-footer')).toContainText(/11\s*excerpts/i);

    await switchProjectViaUi(page, 'Harbor Substation Audit');
    await expect(getProjectCapsuleButton(page)).toContainText('Harbor Substation Audit');
    await expect(
      page.getByTestId('sources-left-rail-list'),
    ).toContainText(/Harbor Feeder/i);

    await switchProjectViaUi(page, 'Case #04');
    await expect(getProjectCapsuleButton(page)).toContainText(/East Alley/i);
    await expect(page.getByTestId('sources-left-rail-footer')).toContainText(/11\s*excerpts/i);
  });

  test('[F17] creates a fresh blank research project directly from TopNav Project Switcher UI', async ({
    appServer,
    api,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);

    const createWait = page.waitForResponse(
      (res) => res.url().includes('/api/projects') && res.request().method() === 'POST',
    );
    await createBlankProjectViaUi(page, 'Hospital Ward Handoff Study');
    const createResp = await createWait;
    expect(createResp.ok()).toBe(true);

    await expect(getProjectCapsuleButton(page)).toContainText(
      'Hospital Ward Handoff Study',
    );
    await expect(getStageTab(page, 'sources')).toHaveAttribute('aria-selected', 'true');

    const listed = await api.listProjects();
    const createdProj = listed.projects.find(
      (p) => p.title === 'Hospital Ward Handoff Study',
    );
    expect(createdProj).toBeDefined();
    expect(listed.activeProjectId).toBe(createdProj!.id);

    await selectStageTab(page, 'ontology');
    await expect(getColdStartCard(page)).toBeVisible();
  });

  test('[F17] downloads full portable ProjectExportBundle (.json) directly from TopNav Project Switcher UI', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    const { download, bundle } = await exportProjectJsonViaUi(page);

    expect(download.suggestedFilename().toLowerCase()).toMatch(/\.json$/);
    expect(bundle.formatVersion).toBe('fieldnotes-project-export-v1');
    expect(bundle.project.id).toBe(CASE_04_EXPECTED.projectId);
    expect(bundle.sources).toHaveLength(CASE_04_EXPECTED.counts.sources);
    expect(bundle.slices).toHaveLength(CASE_04_EXPECTED.counts.slices);
    expect(bundle.knowledgeGraph.canonicalNodes).toHaveLength(
      CASE_04_EXPECTED.counts.nodes,
    );
  });

  test('[F17] clicking the FieldNotes wordmark from Graph opens the cover and returns through the project hub', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');
    await expect(getGraphCanvasSvg(page)).toBeVisible();

    await getTopHeader(page).getByTestId('topnav-brand-cover-btn').click();
    await page.getByTestId('kinetic-cover-enter-btn').click();
    await page.getByTestId('hub-project-card-' + CASE_04_EXPECTED.projectId).click();
    await expect(getStageTab(page, 'sources')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('data-curation-tab')).toBeVisible();
  });

  // ==========================================================================
  // F18: Multimodal Upload & HTTP Range Playback (6 tests)
  // ==========================================================================

  test('[F18] AddSourceModal uploads PDF and PNG files via browser UI and renders curated Stage 01 slices', async ({
    appServer,
    api,
    page,
  }) => {
    const proj = await api.createProject({ title: 'Modal Upload Happy-Path Lab' });
    await openWorkbench(page, appServer.origin);

    const pdfStatus = await uploadFileViaModal(
      page,
      createPdfFixture({ filename: 'Field_Audit_Log.pdf' }),
      { title: 'Uploaded Lighting Audit PDF' },
    );
    expect(pdfStatus).toBe(200);

    const pngStatus = await uploadFileViaModal(
      page,
      createPngFixture({ filename: 'Cabinet_Site.png' }),
      { title: 'Uploaded Relay Cabinet Photo' },
    );
    expect(pngStatus).toBe(200);

    const sources = page.getByTestId('sources-left-rail-list');
    await expect(sources).toContainText('Uploaded Lighting Audit PDF');
    await expect(sources).toContainText('Uploaded Relay Cabinet Photo');
    await expect(page.getByTestId(/^slice-detail-view-/)).toBeVisible();

    const { workspace } = await api.getWorkspace(proj.project.id);
    expect(workspace.sources).toHaveLength(2);
    expect(workspace.slices.length).toBeGreaterThanOrEqual(2);
    // Strict Curate-First preserved after UI uploads
    expect(workspace.ontologyColdStart).toBe(true);
    expect(workspace.canonicalNodes ?? []).toHaveLength(0);
  });

  test('[F18] AddSourceModal Paste Note tab and Case #04 Presets tab ingest sources and update Stage 01 live', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await expect(page.getByTestId('sources-left-rail-footer')).toContainText(/11\s*excerpts/i);

    const presetRespWait = page.waitForResponse(
      (res) =>
        res.url().includes('/sources/preset') && res.request().method() === 'POST',
    );
    await addCase04PresetViaModal(page, 'R-04 Relay Cabinet Daytime Interior Photo');
    const presetResp = await presetRespWait;
    expect(presetResp.ok()).toBe(true);
    await expect(page.getByTestId('sources-left-rail-footer')).toContainText(/13\s*excerpts/i);

    const noteRespWait = page.waitForResponse(
      (res) => res.url().includes('/sources/note') && res.request().method() === 'POST',
    );
    await pasteNoteViaModal(page, {
      title: 'Caretaker Midnight Log',
      modality: 'document',
      content: 'Caretaker confirmed Lamp #07 went dark at 21:50 right after relay click.',
    });
    const noteResp = await noteRespWait;
    expect(noteResp.ok()).toBe(true);

    await expect(
      page.getByTestId('sources-left-rail-list'),
    ).toContainText(/Caretaker/i);
  });

  test('[F18] Themes drawer renders dynamic projectThemes (label and takeaway) discovered by Skill 1 on custom projects', async ({
    appServer,
    api,
    page,
  }) => {
    const proj = await api.createProject({ title: 'Dynamic Theme Distribution UI' });
    const uploaded = await api.uploadSource(
      proj.project.id,
      createPdfFixture({ title: 'Substation Relay Contactor Dossier' }),
    );
    const themes = uploaded.workspace.projectThemes ?? [];
    expect(themes.length).toBeGreaterThanOrEqual(1);
    const firstTheme = themes[0];

    await openWorkbench(page, appServer.origin);
    await openThemesDrawer(page);
    const themeList = getThemeFilterList(page);
    await expect(themeList).toBeVisible();
    await expect(themeList).toContainText(firstTheme.label);
    await expect(themeList.getByRole('button').filter({ hasText: firstTheme.label })).toHaveAttribute(
      'title',
      firstTheme.takeaway,
    );
  });

  test('[F18] uploaded WAV slice playback in SourcesStage triggers real HTTP 206 Partial Content Range request', async ({
    appServer,
    api,
    page,
  }) => {
    const proj = await api.createProject({ title: 'WAV Range Playback UI Lab' });
    const uploaded = await api.uploadSource(
      proj.project.id,
      createWavFixture({ filename: 'Patrol_Click_12s.wav', durationSec: 12 }),
    );
    expect(uploaded.slices.length).toBeGreaterThanOrEqual(1);
    const audioSlice = uploaded.slices[0];

    await openWorkbench(page, appServer.origin);

    const rangePromises: Array<{ status: number; rangeReq: string | undefined; contentRange: string | null }> = [];
    page.on('response', (res) => {
      if (res.url().includes('/media') || res.url().includes('/blobs/')) {
        rangePromises.push({
          status: res.status(),
          rangeReq: res.request().headers().range,
          contentRange: res.headers()['content-range'] ?? null,
        });
      }
    });

    const card = await expandSliceCard(page, audioSlice.id);
    const playBtn = getSliceMediaPlayButton(card, 'audio');
    await expect(playBtn).toBeVisible();
    await playBtn.click();

    await expect
      .poll(
        () =>
          rangePromises.some(
            (r) =>
              r.status === 206 &&
              Boolean(r.rangeReq?.startsWith('bytes=')) &&
              Boolean(r.contentRange?.startsWith('bytes ')),
          ),
        { timeout: 10_000 },
      )
      .toBe(true);

    await expect(playBtn).toHaveAccessibleName(/Pause audio clip|暂停/i);
  });

  test('[F18] uploaded MP4 slice playback in SourcesStage streams real HTTP 206 Range video and decodes frames in Chromium', async ({
    appServer,
    api,
    page,
  }) => {
    const proj = await api.createProject({ title: 'MP4 Range Playback UI Lab' });
    const uploaded = await api.uploadSource(
      proj.project.id,
      createMp4Fixture({ filename: 'Alley_Clip_12s.mp4', durationSec: 12 }),
    );
    expect(uploaded.slices.length).toBeGreaterThanOrEqual(1);
    const videoSlice = uploaded.slices[0];

    const mediaResponses: Array<{ status: number; contentRange: string | null }> = [];
    page.on('response', (res) => {
      if (res.url().includes('/media') || res.url().includes('/blobs/')) {
        mediaResponses.push({
          status: res.status(),
          contentRange: res.headers()['content-range'] ?? null,
        });
      }
    });

    await openWorkbench(page, appServer.origin);
    const card = await expandSliceCard(page, videoSlice.id);
    const playBtn = getSliceMediaPlayButton(card, 'video');
    await expect(playBtn).toBeVisible();
    await playBtn.click();

    await expect
      .poll(
        () =>
          mediaResponses.some(
            (r) => r.status === 206 && Boolean(r.contentRange?.startsWith('bytes ')),
          ),
        { timeout: 10_000 },
      )
      .toBe(true);

    const videoEl = card.locator('video');
    await expect(videoEl).toHaveCount(1);
    await expect
      .poll(
        () => videoEl.evaluate((v) => (v as HTMLVideoElement).videoWidth),
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);
  });

  test('[F18] seeded blobless Case #04 audio (SLC-06) and video (SLC-10) slices play smoothly via fallback timer with zero 404 errors', async ({
    appServer,
    page,
  }) => {
    const pageErrors: string[] = [];
    const media404s: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('response', (res) => {
      if (res.url().includes('/media') && res.status() === 404) {
        media404s.push(res.url());
      }
    });

    await openSampleWorkbench(page, appServer);
    const audioCard = await expandSliceCard(page, 'SLC-06');
    const audioPlayBtn = getSliceMediaPlayButton(audioCard, 'audio');
    await audioPlayBtn.click();
    await expect(audioPlayBtn).toHaveAccessibleName(/Pause audio clip|暂停/i);
    await expect(audioCard).toContainText(/00:1[5-9]\s*\/\s*00:29/);

    await page.waitForTimeout(1150);
    await expect(audioCard).toContainText(/00:1[6-9]\s*\/\s*00:29/);
    await audioPlayBtn.click();

    const videoCard = await expandSliceCard(page, 'SLC-10');
    const videoPlayBtn = getSliceMediaPlayButton(videoCard, 'video');
    await videoPlayBtn.click();
    await expect(videoPlayBtn).toHaveAccessibleName(/Pause video clip|暂停/i);

    expect(pageErrors).toEqual([]);
    expect(media404s).toEqual([]);
  });

  // ==========================================================================
  // F19: OntologyStage.tsx Cold-Start Card & Dynamic Lenses (6 tests)
  // ==========================================================================

  test('[F19] blank project with focused slices displays ready focusedSliceCount and enabled 1-click induction button on Stage 02', async ({
    appServer,
    api,
    page,
  }) => {
    const proj = await api.createProject({ title: 'Stage 02 Cold-Start Counter UI' });
    await api.addNoteSource(proj.project.id, {
      title: 'Note A',
      modality: 'document',
      content: 'Pole #07 dark at 22:15 despite daytime closure.',
    });
    const afterSecond = await api.addNoteSource(proj.project.id, {
      title: 'Note B',
      modality: 'document',
      content: 'Relay Cabinet R-04 emitted 0.1 Hz click.',
    });
    const focusedCount = afterSecond.workspace.slices.filter((s) => s.focused).length;
    expect(focusedCount).toBeGreaterThanOrEqual(2);

    await openWorkbench(page, appServer.origin);
    await selectStageTab(page, 'ontology');

    const coldCard = getColdStartCard(page);
    await expect(coldCard).toBeVisible();
    await expect(coldCard.getByTestId('cold-start-slice-count')).toHaveText(
      focusedCount + ' / ' + afterSecond.workspace.slices.length + ' focused excerpts ready',
    );

    const induceBtn = getInduceLensesButton(page);
    await expect(induceBtn).toBeVisible();
    await expect(induceBtn).toBeEnabled();
  });

  test('[F19] clicking 1-click Induce Lenses button streams SK3->SK4->SK5 and transitions Stage 02 from coldStart to 3-lens explorer', async ({
    appServer,
    api,
    page,
  }) => {
    const proj = await api.createProject({ title: '1-Click Induction Flow UI' });
    await api.uploadSource(proj.project.id, createPdfFixture());
    await api.uploadSource(proj.project.id, createWavFixture({ durationSec: 6 }));

    await openWorkbench(page, appServer.origin);
    await selectStageTab(page, 'ontology');

    const induceBtn = getInduceLensesButton(page);
    await expect(induceBtn).toBeVisible();

    const streamDone = page.waitForResponse(
      (res) =>
        res.url().includes('/sidekick/stream') && res.request().method() === 'POST',
      { timeout: 30_000 },
    );
    await induceBtn.click();
    const resp = await streamDone;
    expect(resp.ok()).toBe(true);
    await resp.finished();

    const lensGroup = getOntologyLensGroup(page);
    await expect(lensGroup.locator('button[aria-pressed]')).toHaveCount(3);
    await expect(page.locator('#main-stage')).toContainText(/Entities/i);
    await expect(page.locator('#main-stage')).toContainText(/Relations/i);
  });

  test('[F19] renders all 3 dynamically induced lenses with taglines and switches projected schema types on click', async ({
    appServer,
    api,
    page,
  }) => {
    const proj = await api.createProject({ title: 'Dynamic Lens Switcher Pills UI' });
    await api.uploadSource(proj.project.id, createPdfFixture());
    const induced = await api.streamSidekick(proj.project.id, {
      prompt: 'Induce 3 candidate lenses',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });
    const lenses = induced.messageFinal!.workspace.lenses!;
    expect(lenses).toHaveLength(3);

    await openWorkbench(page, appServer.origin);
    await selectStageTab(page, 'ontology');

    const lensGroup = getOntologyLensGroup(page);
    for (const lens of lenses) {
      const pill = lensGroup.getByRole('button', { name: lens.shortLabel });
      await expect(pill).toBeVisible();
      await expect(pill).toHaveAttribute('title', lens.tagline);
    }

    const switchRespWait = page.waitForResponse(
      (res) =>
        res.url().includes('/ontology/lens') && res.request().method() === 'POST',
    );
    const secondPill = lensGroup.getByRole('button', { name: lenses[1].shortLabel });
    await secondPill.click();
    const switchResp = await switchRespWait;
    expect(switchResp.ok()).toBe(true);
    await expect(secondPill).toHaveAttribute('aria-pressed', 'true');
  });

  test('[F19] Case #04 Stage 02 switches cleanly across Socio-Technical, Safety & Perception, and Ops & Fault Chain lenses', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'ontology');

    const lensGroup = getOntologyLensGroup(page);
    const socioBtn = lensGroup.getByRole('button', { name: /Socio-Technical/i });
    const safetyBtn = lensGroup.getByRole('button', { name: /Safety & Perception/i });
    const auditBtn = lensGroup.getByRole('button', { name: /Ops & Fault Chain/i });

    await expect(socioBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#main-stage')).toContainText('Municipal Work Orders');

    await safetyBtn.click();
    await expect(safetyBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#main-stage')).toContainText('Nighttime Pedestrians');
    await expect(page.locator('#main-stage')).toContainText('Lighting Safety Hazard');

    await auditBtn.click();
    await expect(auditBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#main-stage')).toContainText('Electrical & Luminaire Assets');
    await expect(page.locator('#main-stage')).toContainText('Maintenance Ledger Tickets');
  });

  test('[F19] expanding entity and relation cards on OntologyStage reveals grounded mentions and Domain -> Range endpoints', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'ontology');

    const card = page.getByTestId('ontology-drill-card');
    await page.getByTestId('ontology-entity-row-node-lamp-07').click();
    await expect(card).toContainText('Streetlamp #07');
    await expect(card.getByRole('heading', { name: /Work Order #WO-612 logged June 12/ })).toBeVisible();
    await expect(card.getByTestId('ontology-triple-row-REL-02').getByTestId('ontology-slice-jump-SLC-01')).toBeVisible();

    await card.getByTestId('ontology-back-btn').click();
    const relation = card.getByTestId('ontology-relation-type-RT-CONTRADICTS');
    await expect(relation).toContainText(/Outage & Field Conditions → .* → Municipal Work Orders/);
    await relation.click();
    const triple = card.getByTestId('ontology-triple-row-REL-05');
    await expect(triple).toContainText('Post-Repair Night Blackout');
    await expect(triple).toContainText('Work Order #WO-612');
    await expect(triple.getByTestId(/^ontology-slice-jump-/).first()).toBeVisible();
  });

  test('[F19] Stage 02 selected lens persists across full browser page.reload()', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'ontology');

    const lensGroup = getOntologyLensGroup(page);
    const auditBtn = lensGroup.getByRole('button', { name: /Ops & Fault Chain/i });
    const lensSwitchDone = page.waitForResponse(
      (res) =>
        res.url().includes('/ontology/lens') && res.request().method() === 'POST',
    );
    await auditBtn.click();
    await lensSwitchDone;
    await expect(auditBtn).toHaveAttribute('aria-pressed', 'true');

    await reloadWorkbench(page);
    await selectStageTab(page, 'ontology');
    await expect(
      getOntologyLensGroup(page).getByRole('button', { name: /Ops & Fault Chain/i }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#main-stage')).toContainText('Electrical & Luminaire Assets');
  });

  // ==========================================================================
  // F20: GraphStudioStage.tsx Server Layout & Epistemic Edges (6 tests)
  // ==========================================================================

  test('[F20] fits the SVG viewBox to all nodes and positions all 7 Case #04 nodes at exact server (layoutX, layoutY) coordinates', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');

    const svg = getGraphCanvasSvg(page);
    await expect(svg).toBeVisible();
    await assertGraphNodesInViewBox(page);
    await expect(getGraphNodeGroups(page)).toHaveCount(CASE_04_EXPECTED.counts.nodes);

    for (const expectedNode of CASE_04_EXPECTED.nodes) {
      const nodeGroup = getGraphNodeById(page, expectedNode.id);
      await expect(nodeGroup).toBeVisible();
      const coords = await readSvgNodeCoords(nodeGroup);
      expect(Math.abs(coords.x - expectedNode.layoutX)).toBeLessThanOrEqual(2);
      expect(Math.abs(coords.y - expectedNode.layoutY)).toBeLessThanOrEqual(2);
    }
  });

  test('[F20] renders observed edges (REL-01..04) as solid lines and tension/hypothesis edges (REL-05, REL-06) as 5 4 amber dashed lines', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');

    await expect(getGraphEdgeGroups(page)).toHaveCount(CASE_04_EXPECTED.counts.edges);
    for (const { id, edgeNature } of CASE_04_EXPECTED.edges) {
      const edge = getGraphEdgeById(page, id);
      await expect(edge).toHaveAttribute('data-edge-nature', edgeNature);
      const style = await readEdgeVisualState(edge);
      if (edgeNature === 'observed') {
        expect(style.isSolid).toBe(true);
        expect(style.strokeDasharray).toBeNull();
      } else {
        expect(style.isDashed).toBe(true);
        expect(style.strokeDasharray).toBe('5 4');
        expect(style.className).toContain('#F59E0B');
      }
    }
  });

  test('[F20] preserves strict zero-approval-button invariant across observed, tension, and hypothesis selections', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');
    await expect(getGraphNodeGroups(page)).toHaveCount(CASE_04_EXPECTED.counts.nodes);

    await assertZeroGraphApprovalButtons(page);
    for (const id of ['REL-05', 'REL-06', 'REL-01']) {
      await selectGraphEdge(page, id);
      await assertZeroGraphApprovalButtons(page);
    }

    await getGraphNodeById(page, 'node-relay-r04').press('Enter');
    await expect(getGraphDossier(page)).toBeVisible();
    await assertZeroGraphApprovalButtons(page);
  });

  test('[F20] Graph Evidence Dossier displays Tension, Hypothesis, and Observed epistemic tags plus supporting slice cards', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');

    const dossier = getGraphDossier(page);
    await selectGraphEdge(page, 'REL-05');
    const tension = dossier.getByTestId('rolodex-tension-note');
    await expect(tension).toContainText('Epistemic Tension');
    await expect(tension).toContainText('Post-Repair Night Blackout');
    await expect(tension).toContainText('Work Order #WO-612');

    await selectGraphEdge(page, 'REL-06');
    await expect(tension).toContainText('Hypothesis');
    await expect(tension).toContainText('R-04 Wall Relay Cabinet');

    await selectGraphEdge(page, 'REL-01');
    await expect(dossier.getByTestId('overview-active-edge-badge')).toContainText('Observed Relation');
    await dossier.getByTestId('facet-trigger-evidence').click();
    await expect(dossier.getByTestId('facet-card-evidence').locator('button[aria-expanded]').first()).toBeVisible();
  });

  test('[F20] renders server-computed non-overlapping coordinates within the fitted viewBox for newly extracted custom project graphs', async ({
    appServer,
    api,
    page,
  }) => {
    const proj = await api.createProject({ title: 'Custom Graph Server Layout UI' });
    await api.uploadSource(proj.project.id, createPdfFixture());
    await api.uploadSource(proj.project.id, createWavFixture({ durationSec: 6 }));

    const induced = await api.streamSidekick(proj.project.id, {
      prompt: 'Induce lenses and extract graph',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });
    const serverNodes = induced.messageFinal!.workspace.canonicalNodes ?? [];
    expect(serverNodes.length).toBeGreaterThanOrEqual(2);

    await openWorkbench(page, appServer.origin);
    await selectStageTab(page, 'studio');

    const nodeGroups = getGraphNodeGroups(page);
    await expect(nodeGroups).toHaveCount(serverNodes.length);

    const coords = await assertGraphNodesInViewBox(page);
    expect(new Set(coords.map(({ x, y }) => x + ',' + y)).size).toBe(serverNodes.length);
    for (const sn of serverNodes) {
      const group = getGraphNodeById(page, sn.id);
      await expect(group).toBeVisible();
      const domPt = await readSvgNodeCoords(group);
      expect(Math.abs(domPt.x - sn.layoutX)).toBeLessThanOrEqual(2);
      expect(Math.abs(domPt.y - sn.layoutY)).toBeLessThanOrEqual(2);
    }
  });

  test('[F20] Stage 03 Download Markdown button downloads traced Markdown brief from browser', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');

    const mdBtn = page.getByTestId('graph-studio-stage').getByRole('button', { name: 'Download Markdown' });
    await expect(mdBtn).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      mdBtn.click(),
    ]);
    expect(download.suggestedFilename().toLowerCase()).toMatch(/\.md$/);

    const mdText = await readDownloadUtf8(download);
    expect(mdText).toContain(CASE_04_EXPECTED.initialArtifact.title);
    expect(mdText).toMatch(/Verified KG Trace|图谱证据溯源/i);
  });

  // ==========================================================================
  // F21: AgentRail.tsx SidekickModelSetupCard & App.tsx SSE (6 tests)
  // ==========================================================================

  test('[F21] an unconfigured workspace exposes AI Engine Settings with all 4 slots, Google agy compliance warning, and Codex CLI status', async ({
    spawnIsolatedServer,
    page,
  }) => {
    const cleanSrv = await spawnIsolatedServer({ omitCodexFromPath: true });
    await cleanSrv.api.createProject({ title: 'No model configured' });
    await openWorkbench(page, cleanSrv.origin);
    expect((await cleanSrv.api.getModelStatus()).configured).toBe(false);

    const loc = await openModelSetup(page);
    await expect(loc.slotMultimodal.first()).toBeVisible();
    await expect(loc.slotFastExtract.first()).toBeVisible();
    await expect(loc.slotDeepReasoning.first()).toBeVisible();
    await expect(loc.slotEmbedding.first()).toBeVisible();

    await expect(loc.googleComplianceWarning.first()).toBeVisible();
    await expect(loc.googleCompliantAlternatives.first()).toBeVisible();
    await expect(loc.codexSection.first()).toBeVisible();
  });

  test('[F21] researcher tests connectivity and saves mockLlm OpenAI-compatible provider directly from SidekickModelSetupCard UI', async ({
    mockLlm,
    spawnIsolatedServer,
    page,
  }) => {
    const cleanSrv = await spawnIsolatedServer({ omitCodexFromPath: true });
    await cleanSrv.api.createProject({ title: 'Configure a provider' });
    await openWorkbench(page, cleanSrv.origin);
    const loc = await openModelSetup(page);
    await loc.openAiChannelOption.click();

    const uiSecretKey = 'sk-ui-model-setup-card-7744';
    await loc.baseUrlInput.fill(mockLlm.baseUrl);
    await loc.apiKeyInput.fill(uiSecretKey);
    await loc.modelIdInput.fill('mock-fast-v1');
    await loc.dock.locator('#fn-oai-embed-model').fill('mock-embed-768');
    for (const slot of ALL_TASK_MODEL_SLOTS) {
      await loc.dock.locator(`#fn-oai-bind-${slot}`).check();
    }

    const [testResp] = await Promise.all([
      page.waitForResponse((res) =>
        res.url().endsWith('/api/models/test') && res.request().method() === 'POST',
      ),
      loc.testConnectionBtn.click(),
    ]);
    expect(testResp.ok()).toBe(true);
    await expect(loc.dock.getByTestId('openai-test-result')).toContainText('Connected');

    const [saveResp] = await Promise.all([
      page.waitForResponse((res) =>
        res.url().endsWith('/api/models/providers') && res.request().method() === 'POST',
      ),
      loc.saveConfigBtn.click(),
    ]);
    expect(saveResp.ok()).toBe(true);
    const status = await cleanSrv.api.getModelStatus();
    expect(status.allSlotsConfigured).toBe(true);
    for (const slot of ALL_TASK_MODEL_SLOTS) {
      expect(status.slots[slot].providerKind).toBe('openai_compatible');
    }

    await page.reload();
    await openModelSetup(page);
    await loc.openAiChannelOption.click();
    await expect(loc.apiKeyInput).toHaveValue('');
    expect(await page.content()).not.toContain(uiSecretKey);
  });

  test('[F21] typing "配置模型" in Sidekick dock opens AI Engine Settings on an already-configured workspace', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await sendSidekickPromptViaUi(page, '配置模型', { waitForStreamComplete: false });
    await expect(getModelSetupCardLocators(page).dock).toBeVisible();
    const loc = await openModelSetup(page);
    await expect(loc.slotMultimodal.first()).toBeVisible();
    await expect(loc.googleComplianceWarning.first()).toBeVisible();
  });

  test('[F21] sending a Stage 01 scoping prompt in Sidekick streams live SSE workingState steps and renders "Updated ·" PageUpdateNotice', async ({
    appServer,
    mockLlm,
    page,
  }) => {
    mockLlm.setMode({ latencyMs: 220 });
    await openSampleWorkbench(page, appServer);

    const dock = getSidekickDock(page);
    const textarea = await ensureSidekickComposerExpanded(page);
    await textarea.fill('Focus slices involving Wall Relay Cabinet R-04 hardware');

    const streamDone = page.waitForResponse(
      (res) =>
        res.url().includes('/sidekick/stream') && res.request().method() === 'POST',
    );
    await dock
      .getByRole('button', { name: /Send message to Sidekick|Send/i })
      .first()
      .click();

    // Live SSE workingState status indicator appears while streaming
    await expect(dock.getByTestId('sidekick-working-card')).toBeVisible();

    const resp = await streamDone;
    expect(resp.ok()).toBe(true);
    await resp.finished();
    await expect(dock.getByTestId('sidekick-working-card')).toBeHidden();

    await ensureSidekickThreadOpen(page);
    await expect(dock.getByText(/Updated\s*·/i).first()).toBeVisible();
  });

  test('[F21] SidekickDeliverableCard renders synthesized v1 brief and updates inline to v2 upon follow-up section rewrite', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');

    await sendSidekickPromptViaUi(
      page,
      'Synthesize a design brief for East Alley night lighting repairs',
    );
    const dock = await ensureSidekickThreadOpen(page);
    const card = dock.getByTestId('sidekick-deliverable-card').last();
    await expect(card).toContainText(/Grounded in [1-9]\d* relations/i);
    await expect(card.getByText('v1', { exact: true })).toBeVisible();

    await sendSidekickPromptViaUi(
      page,
      'Rewrite section 2 to focus on Wall Relay Cabinet R-04 dusk contactor oxidation',
    );
    await ensureSidekickThreadOpen(page);

    await expect(card.getByTestId('deliverable-version-v2')).toBeVisible();
    await expect(card).toContainText('dusk contactor oxidation');
  });

  test('[F21] clicking a grounded citation chip inside SidekickDeliverableCard jumps to Stage 03 Graph and opens that item in Graph Evidence Dossier', async ({
    appServer,
    api,
    page,
  }) => {
    await api.seedCase04();
    const synthRun = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Draft a Research Framework from the current graph',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'framework',
      },
    });
    expect(synthRun.httpStatus).toBe(200);

    await openWorkbench(page, appServer.origin);
    await selectStageTab(page, 'sources');
    await expect(getStageTab(page, 'sources')).toHaveAttribute('aria-selected', 'true');

    const dock = await ensureSidekickThreadOpen(page);
    const deliverableCard = dock.getByTestId('sidekick-deliverable-card').last();
    await expect(deliverableCard).toBeVisible();

    await deliverableCard.getByTestId('deliverable-entities-toggle').click();
    const citationChip = deliverableCard.getByTestId('deliverable-entity-chip').first();
    const entity = await citationChip.innerText();
    await citationChip.click();
    await expect(getStageTab(page, 'studio')).toHaveAttribute('aria-selected', 'true');
    await expect(getGraphDossier(page)).toContainText(entity);
  });

  // ==========================================================================
  // F22: sidekick-orchestrator SSE Streaming Router (6 tests)
  // ==========================================================================

  test('[F22] streams Content-Type: text/event-stream with anti-buffering headers (Cache-Control: no-cache, X-Accel-Buffering: no)', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Focus hardware slices around Relay Cabinet R-04',
      stage: 'sources',
    });

    expect(sse.httpStatus).toBe(200);
    expect((sse.contentType ?? '').toLowerCase()).toContain('text/event-stream');
    expect((sse.headers['cache-control'] ?? '').toLowerCase()).toContain('no-cache');
    expect((sse.headers['x-accel-buffering'] ?? '').toLowerCase()).toBe('no');
  });

  test('[F22] emits strictly ordered SSE lifecycle events: step_plan -> step_progress -> state_patch/page_update -> message_final', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Focus contradiction slices around Work Order #WO-612',
      stage: 'sources',
    });

    expect(sse.httpStatus).toBe(200);
    expect(sse.errorEvent).toBeNull();
    expect(sse.stepPlan).not.toBeNull();
    expect(sse.stepPlan!.steps.length).toBeGreaterThanOrEqual(1);
    expect(sse.stepPlan!.skillChain.length).toBeGreaterThanOrEqual(1);
    expect(sse.stepProgressList.length).toBeGreaterThanOrEqual(1);
    expect(sse.messageFinal).not.toBeNull();

    const names = sse.events.map((e) => e.event);
    const planIdx = names.indexOf('step_plan');
    const progIdx = names.indexOf('step_progress');
    const patchIdx = names.indexOf('state_patch');
    const updateIdx = names.indexOf('page_update');
    const finalIdx = names.lastIndexOf('message_final');

    expect(planIdx).toBeGreaterThanOrEqual(0);
    expect(progIdx).toBeGreaterThan(planIdx);
    expect(patchIdx).toBeGreaterThan(progIdx);
    expect(updateIdx).toBeGreaterThan(patchIdx);
    expect(finalIdx).toBeGreaterThan(updateIdx);
    expect(finalIdx).toBe(names.length - 1);
  });

  test('[F22] chains SK3 (ontology-architect) -> SK4 (kg-extractor-resolver) -> SK5 (epistemic-auditor) in a single SSE stream on cold-start induction', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Orchestrator SK3-SK4-SK5 Chain' });
    await api.uploadSource(proj.project.id, createPdfFixture());
    await api.uploadSource(proj.project.id, createWavFixture({ durationSec: 6 }));

    const sse = await api.streamSidekick(proj.project.id, {
      prompt: 'Induce lenses and build initial knowledge graph',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    expect(sse.httpStatus).toBe(200);
    expect(sse.errorEvent).toBeNull();

    const chainSkills = [
      ...(sse.stepPlan?.skillChain ?? []),
      ...sse.stepProgressList.map((s) => s.skill),
    ].join(' | ');
    expect(chainSkills).toMatch(/ontology-architect/i);
    expect(chainSkills).toMatch(/kg-extractor-resolver/i);
    expect(chainSkills).toMatch(/epistemic-auditor/i);

    expect(sse.statePatches.length).toBeGreaterThanOrEqual(1);
    const ws = sse.messageFinal!.workspace;
    expect(ws.lenses).toHaveLength(3);
    expect((ws.canonicalNodes ?? []).length).toBeGreaterThanOrEqual(2);
    expect(ws.relations.length).toBeGreaterThanOrEqual(2);
  });

  test('[F22] routes stage-aware natural-language prompts across Skills 0, 2, 3, 5, 6, and 7 without explicitAction', async ({
    api,
  }) => {
    await api.seedCase04();
    // Skill 0
    const sk0 = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: '配置模型',
      stage: 'sources',
    });
    expect(sk0.messageFinal?.message.modelSetupCard).toBe(true);

    // Skill 2
    const sk2 = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Filter to audio slices about R-04',
      stage: 'sources',
    });
    expect(sk2.messageFinal?.workspace.slices.some((s) => s.focused)).toBe(true);
    await api.patchCuration(CASE_04_EXPECTED.projectId, {
      focusAll: true,
      resetFilters: true,
    });

    // Skill 3
    const sk3 = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Add custom entity type "WeatherCondition" to the ontology',
      stage: 'ontology',
    });
    expect(
      sk3.messageFinal?.workspace.entityTypes.some((e) =>
        /WeatherCondition/i.test(e.name),
      ),
    ).toBe(true);

    // Skill 5
    const sk5 = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Audit evidence gaps and infer tensions across sources',
      stage: 'studio',
    });
    expect(sk5.messageFinal).not.toBeNull();

    // Skill 6
    const sk6 = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Rename Lamp #07 to "Pole Luminaire #07"',
      stage: 'studio',
    });
    expect(
      sk6.messageFinal?.workspace.canonicalNodes?.find((n) => n.id === 'node-lamp-07')
        ?.canonicalName,
    ).toBe('Pole Luminaire #07');

    // Skill 7
    const sk7 = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Synthesize a contradictions deliverable brief',
      stage: 'studio',
    });
    expect(sk7.messageFinal?.message.artifact).toBeDefined();
  });

  test('[F22] persists user and agent conversational turns in StudioState.agentMessages and ProjectExportBundle', async ({
    api,
  }) => {
    await api.seedCase04();
    const marker = 'Breaker Sub-Check #7791';
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: `Focus hardware slices referencing ${marker}`,
      stage: 'sources',
    });
    expect(sse.httpStatus).toBe(200);
    const agentReplyId = sse.messageFinal!.message.id;

    const { workspace } = await api.getWorkspace(CASE_04_EXPECTED.projectId);
    expect(
      workspace.agentMessages.some(
        (m) => m.role === 'user' && m.text.includes(marker),
      ),
    ).toBe(true);
    expect(
      workspace.agentMessages.some((m) => m.role === 'agent' && m.id === agentReplyId),
    ).toBe(true);

    const bundle = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(
      bundle.agentMessages.some((m) => m.role === 'user' && m.text.includes(marker)),
    ).toBe(true);
  });

  test('[F22] explicitAction ingest_preset streams preset ingestion and updates workspace slices and graph', async ({
    api,
  }) => {
    await api.seedCase04();
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Ingest R-04 Relay Cabinet Daytime Interior Photo preset',
      stage: 'studio',
      explicitAction: {
        kind: 'ingest_preset',
        presetId: 'PRESET-IMG-RELAY',
      },
    });

    expect(sse.httpStatus).toBe(200);
    const ws = sse.messageFinal!.workspace;
    expect(ws.sources.some((s) => s.id === 'SRC-06')).toBe(true);
    expect(ws.slices.some((s) => s.id === 'SLC-12')).toBe(true);
    expect(ws.relations.some((r) => r.id === 'REL-07')).toBe(true);
  });

  // ==========================================================================
  // F23: Unified Express+Vite Server & REST/SSE/Range API (6 tests)
  // ==========================================================================

  test('[F23] serves React SPA HTML, REST JSON, Sidekick SSE, and HTTP 206 Range media from a single unified origin and port', async ({
    appServer,
    api,
  }) => {
    expect(api.origin).toBe(appServer.origin);

    const spaRes = await api.fetchStaticAsset('/');
    expect(spaRes.status).toBe(200);
    expect((spaRes.contentType ?? '').toLowerCase()).toContain('text/html');

    const boot = await api.getBootstrap();
    expect(boot.activeProjectId).toBeNull();
    expect(boot.workspace).toBeNull();

    const proj = await api.createProject({ title: 'Single-Origin Quad-Protocol Lab' });
    const uploaded = await api.uploadSource(
      proj.project.id,
      createWavFixture({ durationSec: 4 }),
    );
    const rangeRes = await api.fetchSourceMedia(
      proj.project.id,
      uploaded.source.id,
      'bytes=0-255',
    );
    expect(rangeRes.status).toBe(206);

    const sse = await api.streamSidekick(proj.project.id, {
      prompt: 'Focus audio slices',
      stage: 'sources',
    });
    expect(sse.httpStatus).toBe(200);
    expect((sse.contentType ?? '').toLowerCase()).toContain('text/event-stream');
  });

  test('[F23] boots cleanly on an empty scratch DATA_DIR and immediately serves GET /api/health and GET /api/bootstrap', async ({
    appServer,
    mockLlm,
    spawnIsolatedServer,
  }) => {
    const freshSrv = await spawnIsolatedServer({
      preconfigureMockLlm: mockLlm,
    });

    expect(freshSrv.port).toBeGreaterThan(0);
    expect(freshSrv.port).not.toBe(appServer.port);

    const health = await freshSrv.api.getHealth();
    expect(health.ok).toBe(true);
    expect(health.activeProjectId).toBeNull();

    const boot = await freshSrv.api.getBootstrap();
    expect(boot.projects).toEqual([]);
    expect(boot.activeProjectId).toBeNull();
    expect(boot.workspace).toBeNull();
    expect(boot.modelStatus.configured).toBe(true);
  });

  test('[F23] handles >500 KB multipart binary uploads (576 KB WAV and 557 KB MP4) and streams byte-accurate media', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Large Binary Multipart Lab' });
    const wav = createWavFixture({ durationSec: 12 });
    const mp4 = createMp4Fixture({ durationSec: 12 });
    expect(wav.sizeBytes).toBeGreaterThan(500_000);
    expect(mp4.sizeBytes).toBeGreaterThan(500_000);

    const wavUp = await api.uploadSource(proj.project.id, wav);
    const mp4Up = await api.uploadSource(proj.project.id, mp4);

    const [wavMedia, mp4Media] = await Promise.all([
      api.fetchSourceMedia(proj.project.id, wavUp.source.id),
      api.fetchSourceMedia(proj.project.id, mp4Up.source.id),
    ]);

    expect(wavMedia.status).toBe(200);
    expect(Buffer.compare(wavMedia.body, wav.buffer)).toBe(0);
    expect(mp4Media.status).toBe(200);
    expect(Buffer.compare(mp4Media.body, mp4.buffer)).toBe(0);
  });

  test('[F23] NODE_ENV=production serves built dist SPA, REST /api/*, SSE stream, and 206 Range media on a single port', async ({
    scratchDir,
    mockLlm,
    spawnIsolatedServer,
  }) => {
    ensureProductionDistBuilt(scratchDir);
    const prodSrv = await spawnIsolatedServer({
      nodeEnv: 'production',
      preconfigureMockLlm: mockLlm,
    });

    const html = await prodSrv.api.fetchStaticAsset('/');
    expect(html.status).toBe(200);
    expect(html.body.toString('utf-8')).toContain('id="root"');

    const proj = await prodSrv.api.createProject({ title: 'Prod Single-Port Suite' });
    const png = createPngFixture({ filename: 'Prod_Photo.png' });
    const up = await prodSrv.api.uploadSource(proj.project.id, png);

    const range = await prodSrv.api.fetchSourceMedia(
      proj.project.id,
      up.source.id,
      'bytes=0-127',
    );
    expect(range.status).toBe(206);
    expect(range.contentLength).toBe(128);

    const sse = await prodSrv.api.streamSidekick(proj.project.id, {
      prompt: 'Focus photo slices',
      stage: 'sources',
    });
    expect(sse.httpStatus).toBe(200);
    expect(sse.messageFinal).not.toBeNull();
  });

  test('[F23] full browser-to-backend round-trip persists UI mutations into PGlite and survives page.reload()', async ({
    appServer,
    api,
    page,
  }) => {
    expect((await api.listProjects()).projects).toEqual([]);
    await page.goto(`${appServer.origin}/?lang=en`);
    await page.getByTestId('kinetic-cover-enter-btn').click();
    await page.getByTestId('welcome-sample-card').click();

    const title = 'Unified Server Persistence Check';
    await page.getByTestId('topnav-add-source-btn').click();
    const dialog = page.getByRole('dialog', { name: 'Add source' });
    await dialog.getByTestId('add-source-tab-custom').click();
    await dialog.getByLabel('Source Title').fill(title);
    await dialog.getByLabel('Modality').selectOption('document');
    await dialog.getByLabel('Excerpt or Interview Transcript').fill(
      'Verified end-to-end UI -> REST -> PGlite -> reload persistence.',
    );

    const noteSaved = page.waitForResponse(
      (res) =>
        res.url().endsWith(`/api/projects/${CASE_04_EXPECTED.projectId}/sources/note`) &&
        res.request().method() === 'POST',
    );
    await dialog.getByRole('button', { name: 'Add source', exact: true }).click();
    expect((await noteSaved).ok()).toBe(true);

    const savedNote = page.getByTestId('sources-left-rail-list').getByText(title, { exact: true });
    await expect(savedNote).toBeVisible();

    await page.reload();
    await expect(savedNote).toBeVisible();

    const { workspace } = await api.getWorkspace(CASE_04_EXPECTED.projectId);
    expect(workspace.sources.some((s) => s.title === title)).toBe(true);
  });

  test('[F23] graceful SIGTERM shutdown closes PGlite cleanly without WAL corruption on subsequent restart', async ({
    mockLlm,
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer({
      preconfigureMockLlm: mockLlm,
    });

    const proj = await srv.api.createProject({ title: 'SIGTERM Clean Shutdown Lab' });
    const png = createPngFixture({ filename: 'Sigterm_Blob.png' });
    const uploaded = await srv.api.uploadSource(proj.project.id, png);

    await srv.stop();
    await srv.restart();

    const health = await srv.api.getHealth();
    expect(health.ok).toBe(true);

    const { workspace } = await srv.api.getWorkspace(proj.project.id);
    expect(workspace.sources.some((s) => s.id === uploaded.source.id)).toBe(true);

    const media = await srv.api.fetchSourceMedia(proj.project.id, uploaded.source.id);
    expect(media.status).toBe(200);
    expect(Buffer.compare(media.body, png.buffer)).toBe(0);
  });
});
