import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Download, Page } from '@playwright/test';
import {
  CASE_04_EXPECTED,
  addCase04PresetViaModal,
  assertZeroGraphApprovalButtons,
  assertZeroTopNavSettingsClutter,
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
  getGraphNodeByName,
  getGraphNodeGroups,
  getInduceLensesButton,
  getModelSetupCardLocators,
  getOntologyLensGroup,
  getProjectCapsuleButton,
  getSidekickDock,
  getSliceMediaPlayButton,
  getStageTab,
  getThemeFilterList,
  getTopHeader,
  openProjectSwitcher,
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

async function createBlankProjectFromTopNav(
  page: Page,
  projectTitle: string,
): Promise<void> {
  await openProjectSwitcher(page);
  const inlineInput = page
    .getByLabel(/New project title|课题名称/i)
    .or(page.getByPlaceholder(/New.*project|project|课题/i))
    .first();

  if (await inlineInput.isVisible().catch(() => false)) {
    await inlineInput.fill(projectTitle);
    const submitBtn = page
      .locator('header.lg-header form button[type="submit"]')
      .or(
        page.getByRole('button', {
          name: /^(\+\s*)?(New|Create|保存|新建|创建)$/i,
        }),
      )
      .first();
    if (
      (await submitBtn.isVisible().catch(() => false)) &&
      (await submitBtn.isEnabled().catch(() => false))
    ) {
      await submitBtn.click();
    } else {
      await inlineInput.press('Enter');
    }
    return;
  }

  const fallbackNewBtn = page
    .getByRole('menuitem', {
      name: /new.*project|create.*project|blank.*project|新建.*课题/i,
    })
    .or(
      page.getByRole('button', {
        name: /new.*project|create.*project|blank.*project|新建.*课题/i,
      }),
    )
    .first();
  await fallbackNewBtn.click();
  await inlineInput.fill(projectTitle);
  await inlineInput.press('Enter');
}

test.describe('Tier 1 Happy-Path — F17 to F23 Apple Liquid Glass UI, Sidekick SSE & Unified Server', () => {
  // ==========================================================================
  // F17: TopNav.tsx Project Switcher Capsule (6 tests)
  // ==========================================================================

  test('[F17] renders FieldNotes wordmark, Project Switcher capsule, 3 stage tabs (01 Curate, 02 Ontology, 03 Graph), and + Source button', async ({
    appServer,
    page,
  }) => {
    await page.goto(appServer.origin);
    const header = getTopHeader(page);
    await expect(header).toBeVisible();
    await expect(header.getByRole('link', { name: 'FieldNotes' })).toBeVisible();

    const capsule = getProjectCapsuleButton(page);
    await expect(capsule).toBeVisible();
    await expect(capsule).toContainText(/Case #04|East Alley/i);

    const tabs = getDesktopStageTabs(page);
    await expect(tabs).toHaveCount(3);
    await expect(getStageTab(page, 'sources')).toHaveAttribute('aria-selected', 'true');
    await expect(getStageTab(page, 'ontology')).toHaveAttribute('aria-selected', 'false');
    await expect(getStageTab(page, 'studio')).toHaveAttribute('aria-selected', 'false');

    await expect(getAddSourceButton(page)).toBeVisible();
  });

  test('[F17] preserves strict zero-settings-gear invariant across all 3 investigation stages', async ({
    appServer,
    page,
  }) => {
    await page.goto(appServer.origin);
    await expect(getDesktopStageTabs(page)).toHaveCount(3);
    await assertZeroTopNavSettingsClutter(page);

    await selectStageTab(page, 'ontology');
    await assertZeroTopNavSettingsClutter(page);

    await selectStageTab(page, 'studio');
    await expect(getStageTab(page, 'studio')).toHaveAttribute('aria-selected', 'true');
    await assertZeroTopNavSettingsClutter(page);
  });

  test('[F17] switches active research project between Case #04 and a second project via TopNav Project Switcher capsule', async ({
    appServer,
    api,
    page,
  }) => {
    const second = await api.createProject({ title: 'Harbor Substation Audit' });
    await api.addNoteSource(second.project.id, {
      title: 'Harbor Feeder Inspection Note',
      modality: 'document',
      content: 'Feeder breaker #H9 tripped during tidal surge.',
    });
    await api.activateProject(CASE_04_EXPECTED.projectId);

    await page.goto(appServer.origin);
    await expect(page.getByTestId('data-curation-tab')).toContainText(/11\s*slices/i);

    await switchProjectViaUi(page, 'Harbor Substation Audit');
    await expect(getProjectCapsuleButton(page)).toContainText('Harbor Substation Audit');
    await expect(
      page.getByRole('complementary', { name: 'Source Materials' }),
    ).toContainText(/Harbor Feeder/i);

    await switchProjectViaUi(page, 'Case #04');
    await expect(getProjectCapsuleButton(page)).toContainText(/Case #04/i);
    await expect(page.getByTestId('data-curation-tab')).toContainText(/11\s*slices/i);
  });

  test('[F17] creates a fresh blank research project directly from TopNav Project Switcher UI', async ({
    appServer,
    api,
    page,
  }) => {
    await page.goto(appServer.origin);

    const createWait = page.waitForResponse(
      (res) => res.url().includes('/api/projects') && res.request().method() === 'POST',
    );
    await createBlankProjectFromTopNav(page, 'Hospital Ward Handoff Study');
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
    await page.goto(appServer.origin);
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

  test('[F17] clicking FieldNotes wordmark returns researcher from Stage 03 Graph to Stage 01 Curate', async ({
    appServer,
    page,
  }) => {
    await page.goto(appServer.origin);
    await selectStageTab(page, 'studio');
    await expect(getGraphCanvasSvg(page)).toBeVisible();

    await getTopHeader(page).getByRole('link', { name: 'FieldNotes' }).click();
    await expect(getStageTab(page, 'sources')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('heading', { level: 1, name: 'Curate' })).toBeVisible();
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
    await page.goto(appServer.origin);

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

    await expect(
      page.locator('section[aria-label="Curated Slices"] article').first(),
    ).toBeVisible();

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
    await page.goto(appServer.origin);
    await expect(page.getByTestId('data-curation-tab')).toContainText(/11\s*slices/i);

    const presetRespWait = page.waitForResponse(
      (res) =>
        res.url().includes('/sources/preset') && res.request().method() === 'POST',
    );
    await addCase04PresetViaModal(page, 'R-04 Cabinet Inspection Photo');
    const presetResp = await presetRespWait;
    expect(presetResp.ok()).toBe(true);
    await expect(page.getByTestId('data-curation-tab')).toContainText(/13\s*slices/i);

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
      page.getByRole('complementary', { name: 'Source Materials' }),
    ).toContainText(/Caretaker/i);
  });

  test('[F18] SliceDistributionChart renders dynamic projectThemes (label and takeaway) discovered by Skill 1 on custom projects', async ({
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

    await page.goto(appServer.origin);
    const themeList = getThemeFilterList(page);
    await expect(themeList).toBeVisible();
    await expect(themeList).toContainText(firstTheme.label);
    await expect(themeList).toContainText(firstTheme.takeaway);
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

    await page.goto(appServer.origin);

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

    await page.goto(appServer.origin);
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

    const videoEl = card.locator('video').first();
    if ((await videoEl.count()) > 0) {
      await expect
        .poll(
          () => videoEl.evaluate((v) => (v as HTMLVideoElement).videoWidth),
          { timeout: 10_000 },
        )
        .toBeGreaterThan(0);
    }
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

    await page.goto(appServer.origin);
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

    await page.goto(appServer.origin);
    await selectStageTab(page, 'ontology');

    const coldCard = getColdStartCard(page);
    await expect(coldCard).toBeVisible();
    await expect(page.locator('#main-stage')).toContainText(
      new RegExp(`\\b${focusedCount}\\b`),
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

    await page.goto(appServer.origin);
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
    await resp.finished().catch(() => undefined);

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

    await page.goto(appServer.origin);
    await selectStageTab(page, 'ontology');

    const lensGroup = getOntologyLensGroup(page);
    for (const lens of lenses) {
      await expect(
        lensGroup.getByRole('button', { name: lens.shortLabel }),
      ).toBeVisible();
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

  test('[F19] Case #04 Stage 02 switches cleanly across Socio-Technical, Safety & Perception, and Maintenance Chain lenses', async ({
    appServer,
    page,
  }) => {
    await page.goto(appServer.origin);
    await selectStageTab(page, 'ontology');

    const lensGroup = getOntologyLensGroup(page);
    const socioBtn = lensGroup.getByRole('button', { name: /Socio-Technical/i });
    const safetyBtn = lensGroup.getByRole('button', { name: /Safety & Perception/i });
    const auditBtn = lensGroup.getByRole('button', { name: /Maintenance Chain/i });

    await expect(socioBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#main-stage')).toContainText('OfficialRecord');

    await safetyBtn.click();
    await expect(safetyBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#main-stage')).toContainText('PedestrianGroup');
    await expect(page.locator('#main-stage')).toContainText('SafetyHazard');

    await auditBtn.click();
    await expect(auditBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#main-stage')).toContainText('GridComponent');
    await expect(page.locator('#main-stage')).toContainText('AuditTicket');
  });

  test('[F19] expanding entity and relation cards on OntologyStage reveals grounded mentions and Domain -> Range endpoints', async ({
    appServer,
    page,
  }) => {
    await page.goto(appServer.origin);
    await selectStageTab(page, 'ontology');

    const entityBtn = page
      .locator('#main-stage button[aria-expanded]')
      .filter({ hasText: 'Lamp #07' })
      .first();
    await entityBtn.click();
    await expect(entityBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(
      page.locator('#main-stage .fn-accordion[data-open="true"]').first(),
    ).toContainText(/#WO-612|Daytime driver replacement|SLC-01/i);

    const relBtn = page
      .locator('#main-stage button[aria-expanded]')
      .filter({ hasText: /CONTRADICTS|contradicts/i })
      .first();
    await relBtn.click();
    await expect(relBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#main-stage')).toContainText('Condition');
  });

  test('[F19] Stage 02 selected lens persists across full browser page.reload()', async ({
    appServer,
    page,
  }) => {
    await page.goto(appServer.origin);
    await selectStageTab(page, 'ontology');

    const lensGroup = getOntologyLensGroup(page);
    const auditBtn = lensGroup.getByRole('button', { name: /Maintenance Chain/i });
    const lensSwitchDone = page.waitForResponse(
      (res) =>
        res.url().includes('/ontology/lens') && res.request().method() === 'POST',
    );
    await auditBtn.click();
    await lensSwitchDone;
    await expect(auditBtn).toHaveAttribute('aria-pressed', 'true');

    await page.reload();
    await selectStageTab(page, 'ontology');
    await expect(
      getOntologyLensGroup(page).getByRole('button', { name: /Maintenance Chain/i }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#main-stage')).toContainText('GridComponent');
  });

  // ==========================================================================
  // F20: GraphStudioStage.tsx Server Layout & Epistemic Edges (6 tests)
  // ==========================================================================

  test('[F20] renders <svg viewBox="0 0 940 500"> and positions all 7 Case #04 nodes at exact server (layoutX, layoutY) coordinates', async ({
    appServer,
    page,
  }) => {
    await page.goto(appServer.origin);
    await selectStageTab(page, 'studio');

    const svg = getGraphCanvasSvg(page);
    await expect(svg).toBeVisible();
    await expect(svg).toHaveAttribute('viewBox', '0 0 940 500');
    await expect(getGraphNodeGroups(page)).toHaveCount(CASE_04_EXPECTED.counts.nodes);

    for (const expectedNode of CASE_04_EXPECTED.nodes) {
      const nodeGroup = getGraphNodeByName(page, expectedNode.canonicalName);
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
    await page.goto(appServer.origin);
    await selectStageTab(page, 'studio');

    const svg = getGraphCanvasSvg(page);
    await expect(getGraphEdgeGroups(page)).toHaveCount(CASE_04_EXPECTED.counts.edges);

    const observedEdge = svg.getByRole('button', {
      name: /Relation Lamp #07 located at East Alley Junction/i,
    });
    const tensionEdge = svg.getByRole('button', {
      name: /Relation Post-Repair Darkness contradicts Work Order #WO-612/i,
    });
    const hypothesisEdge = svg.getByRole('button', {
      name: /Relation Wall Relay Cabinet R-04 triggers Post-Repair Darkness/i,
    });

    const obsStyle = await readEdgeVisualState(observedEdge);
    expect(obsStyle.isSolid).toBe(true);
    expect(obsStyle.strokeDasharray).toBeNull();

    const tenStyle = await readEdgeVisualState(tensionEdge);
    expect(tenStyle.isDashed).toBe(true);
    expect(tenStyle.strokeDasharray).toBe('5 4');
    expect(tenStyle.className).toContain('#F59E0B');

    const hypStyle = await readEdgeVisualState(hypothesisEdge);
    expect(hypStyle.isDashed).toBe(true);
    expect(hypStyle.strokeDasharray).toBe('5 4');
    expect(hypStyle.className).toContain('#F59E0B');
  });

  test('[F20] preserves strict zero-approval-button invariant across observed, tension, and hypothesis selections', async ({
    appServer,
    page,
  }) => {
    await page.goto(appServer.origin);
    await selectStageTab(page, 'studio');
    await expect(getGraphNodeGroups(page)).toHaveCount(CASE_04_EXPECTED.counts.nodes);

    // Initial selection is REL-05 (tension)
    await assertZeroGraphApprovalButtons(page);

    const svg = getGraphCanvasSvg(page);
    // Select REL-06 (hypothesis)
    await svg
      .getByRole('button', {
        name: /Relation Wall Relay Cabinet R-04 triggers Post-Repair Darkness/i,
      })
      .click();
    await assertZeroGraphApprovalButtons(page);

    // Select REL-01 (observed)
    await svg
      .getByRole('button', {
        name: /Relation Lamp #07 located at East Alley Junction/i,
      })
      .click();
    await assertZeroGraphApprovalButtons(page);

    // Select suggested node Wall Relay Cabinet R-04
    await getGraphNodeByName(page, 'Wall Relay Cabinet R-04').click();
    await expect(getGraphDossier(page)).toBeVisible();
    await assertZeroGraphApprovalButtons(page);
  });

  test('[F20] Graph Evidence Dossier displays Tension, Hypothesis, and Observed epistemic tags plus supporting slice cards', async ({
    appServer,
    page,
  }) => {
    await page.goto(appServer.origin);
    await selectStageTab(page, 'studio');

    const svg = getGraphCanvasSvg(page);
    const dossier = getGraphDossier(page);
    await expect(dossier).toBeVisible();

    // Default REL-05 -> Tension
    await expect(dossier).toContainText(/Tension/i);
    await expect(dossier).toContainText('Post-Repair Darkness');
    await expect(dossier).toContainText('Work Order #WO-612');

    // Click REL-06 -> Hypothesis
    await svg
      .getByRole('button', {
        name: /Relation Wall Relay Cabinet R-04 triggers Post-Repair Darkness/i,
      })
      .click();
    await expect(dossier).toContainText(/Hypothesis/i);
    await expect(dossier).toContainText('Wall Relay Cabinet R-04');

    // Click REL-01 -> Observed
    await svg
      .getByRole('button', {
        name: /Relation Lamp #07 located at East Alley Junction/i,
      })
      .click();
    await expect(dossier).toContainText(/Observed/i);
  });

  test('[F20] renders server-computed non-overlapping coordinates within 940x500 for newly extracted custom project graphs', async ({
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

    await page.goto(appServer.origin);
    await selectStageTab(page, 'studio');

    const nodeGroups = getGraphNodeGroups(page);
    await expect(nodeGroups).toHaveCount(serverNodes.length);

    for (const sn of serverNodes) {
      const group = getGraphNodeByName(page, sn.canonicalName);
      await expect(group).toBeVisible();
      const domPt = await readSvgNodeCoords(group);
      expect(domPt.x).toBeGreaterThan(0);
      expect(domPt.x).toBeLessThan(940);
      expect(domPt.y).toBeGreaterThan(0);
      expect(domPt.y).toBeLessThan(500);
      expect(Math.abs(domPt.x - sn.layoutX)).toBeLessThanOrEqual(2);
      expect(Math.abs(domPt.y - sn.layoutY)).toBeLessThanOrEqual(2);
    }
  });

  test('[F20] Stage 03 Download Markdown button downloads traced Markdown brief from browser', async ({
    appServer,
    page,
  }) => {
    await page.goto(appServer.origin);
    await selectStageTab(page, 'studio');

    const mdBtn = page
      .locator('#main-stage')
      .getByRole('button', { name: /Download Markdown/i })
      .or(page.locator('#main-stage a[download]'))
      .first();
    await expect(mdBtn).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      mdBtn.click(),
    ]);
    expect(download.suggestedFilename().toLowerCase()).toMatch(/\.md$/);

    const mdText = await readDownloadUtf8(download);
    expect(mdText).toContain(CASE_04_EXPECTED.initialArtifact.title);
    expect(mdText).toMatch(/Verified KG Trace/i);
  });

  // ==========================================================================
  // F21: AgentRail.tsx SidekickModelSetupCard & App.tsx SSE (6 tests)
  // ==========================================================================

  test('[F21] zero-model boot automatically surfaces SidekickModelSetupCard in .lg-dock with all 4 slots, Google agy compliance warning, and Codex CLI status', async ({
    spawnIsolatedServer,
    page,
  }) => {
    const cleanSrv = await spawnIsolatedServer();
    await page.goto(cleanSrv.origin);
    await ensureSidekickThreadOpen(page);

    const loc = getModelSetupCardLocators(page);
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
    const cleanSrv = await spawnIsolatedServer();
    await page.goto(cleanSrv.origin);
    const dock = await ensureSidekickThreadOpen(page);

    const openAiTab = dock
      .getByRole('tab', { name: /OpenAI-Compatible/i })
      .or(dock.getByRole('button', { name: /OpenAI-Compatible/i }))
      .first();
    await openAiTab.click();

    const visibleForm = dock.locator('form:visible').first();
    await expect(visibleForm).toBeVisible();

    const uiSecretKey = 'sk-ui-model-setup-card-7744';
    await visibleForm
      .getByLabel(/baseURL|base\s*url/i)
      .first()
      .fill(mockLlm.baseUrl);
    await visibleForm.getByLabel(/API Key/i).first().fill(uiSecretKey);
    await visibleForm.getByLabel(/Chat Model/i).first().fill('mock-fast-v1');

    // Enable multimodal_ingest and embedding checkboxes if present so all 4 slots bind
    for (const slot of ['multimodal_ingest', 'embedding'] as const) {
      const cb = visibleForm.locator(`input[type="checkbox"][id*="${slot}"]`).first();
      if ((await cb.count()) > 0 && !(await cb.isChecked())) {
        await cb.check();
      }
    }

    const testRespWait = page.waitForResponse(
      (res) => res.url().includes('/api/models/test') && res.request().method() === 'POST',
    );
    await visibleForm
      .getByRole('button', { name: /Test Connection|测试连通性/i })
      .click();
    const testResp = await testRespWait;
    expect(testResp.ok()).toBe(true);
    await expect(visibleForm).toContainText(/Connected|mock-fast-v1/i);

    const saveRespWait = page.waitForResponse(
      (res) =>
        res.url().includes('/api/models/providers') && res.request().method() === 'POST',
    );
    await visibleForm
      .getByRole('button', { name: /Save & Bind Provider|Save/i })
      .click();
    const saveResp = await saveRespWait;
    expect(saveResp.ok()).toBe(true);

    const status = await cleanSrv.api.getModelStatus();
    expect(status.configured).toBe(true);

    await page.reload();
    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toContain(uiSecretKey);
  });

  test('[F21] typing "配置模型" in Sidekick dock opens inline SidekickModelSetupCard on an already-configured workspace', async ({
    appServer,
    page,
  }) => {
    await page.goto(appServer.origin);
    await sendSidekickPromptViaUi(page, '配置模型');
    await ensureSidekickThreadOpen(page);

    const loc = getModelSetupCardLocators(page);
    await expect(loc.slotMultimodal.first()).toBeVisible();
    await expect(loc.googleComplianceWarning.first()).toBeVisible();
  });

  test('[F21] sending a Stage 01 scoping prompt in Sidekick streams live SSE workingState steps and renders "Updated ·" PageUpdateNotice', async ({
    appServer,
    mockLlm,
    page,
  }) => {
    mockLlm.setMode({ latencyMs: 220 });
    await page.goto(appServer.origin);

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
    await expect(dock.getByRole('status').first()).toBeVisible();

    const resp = await streamDone;
    await resp.finished().catch(() => undefined);

    await ensureSidekickThreadOpen(page);
    await expect(dock.getByText(/Updated\s*·/i).first()).toBeVisible();
  });

  test('[F21] SidekickDeliverableCard renders synthesized v1 brief and updates inline to v2 upon follow-up section rewrite', async ({
    appServer,
    page,
  }) => {
    await page.goto(appServer.origin);
    await selectStageTab(page, 'studio');

    await sendSidekickPromptViaUi(
      page,
      'Synthesize a design brief for East Alley night lighting repairs',
    );
    const dock = await ensureSidekickThreadOpen(page);
    await expect(dock.getByText(/Grounded in \d+ links?/i).first()).toBeVisible();

    await sendSidekickPromptViaUi(
      page,
      'Rewrite section 2 to focus on Wall Relay Cabinet R-04 dusk contactor oxidation',
    );
    await ensureSidekickThreadOpen(page);

    await expect(
      dock.getByRole('button', { name: /^v2$/i }).or(dock.getByText(/\bv2\b/i)).first(),
    ).toBeVisible();
  });

  test('[F21] clicking a grounded citation chip inside SidekickDeliverableCard jumps to Stage 03 Graph and opens that item in Graph Evidence Dossier', async ({
    appServer,
    api,
    page,
  }) => {
    const synthRun = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Draft a Research Framework from the current graph',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'framework',
      },
    });
    expect(synthRun.httpStatus).toBe(200);

    await page.goto(appServer.origin);
    await selectStageTab(page, 'sources');
    await expect(getStageTab(page, 'sources')).toHaveAttribute('aria-selected', 'true');

    const dock = await ensureSidekickThreadOpen(page);
    const deliverableCard = dock.getByTestId('sidekick-deliverable-card').last();
    await expect(deliverableCard).toBeVisible();

    const citationChip = deliverableCard
      .locator('button')
      .filter({
        hasText:
          /Lamp #07|East Alley|Work Order|Darkness|Relay|contradicts|located at|claims repair|triggers/i,
      })
      .first();
    await expect(citationChip).toBeVisible();
    await citationChip.click();

    await expect(getStageTab(page, 'studio')).toHaveAttribute('aria-selected', 'true');
    await expect(getGraphDossier(page)).toBeVisible();
  });

  // ==========================================================================
  // F22: sidekick-orchestrator SSE Streaming Router (6 tests)
  // ==========================================================================

  test('[F22] streams Content-Type: text/event-stream with anti-buffering headers (Cache-Control: no-cache, X-Accel-Buffering: no)', async ({
    api,
  }) => {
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
    const finalIdx = names.lastIndexOf('message_final');

    expect(planIdx).toBeGreaterThanOrEqual(0);
    expect(progIdx).toBeGreaterThan(planIdx);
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
    const sse = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Ingest R-04 Cabinet Inspection Photo preset',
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
    expect(boot.activeProjectId).toBe(CASE_04_EXPECTED.projectId);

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
    expect(health.activeProjectId).toBe(CASE_04_EXPECTED.projectId);

    const boot = await freshSrv.api.getBootstrap();
    expect(boot.projects).toHaveLength(1);
    expect(boot.projects[0].id).toBe(CASE_04_EXPECTED.projectId);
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
    await page.goto(appServer.origin);

    const noteSaved = page.waitForResponse(
      (res) => res.url().includes('/sources/note') && res.request().method() === 'POST',
    );
    await pasteNoteViaModal(page, {
      title: 'Unified Server Persistence Check',
      modality: 'document',
      content: 'Verified end-to-end UI -> REST -> PGlite -> reload persistence.',
    });
    await noteSaved;

    await expect(
      page.getByRole('complementary', { name: 'Source Materials' }),
    ).toContainText(/Unified Server/i);

    await page.reload();
    await expect(
      page.getByRole('complementary', { name: 'Source Materials' }),
    ).toContainText(/Unified Server/i);

    const { workspace } = await api.getWorkspace(CASE_04_EXPECTED.projectId);
    expect(
      workspace.sources.some((s) => s.title === 'Unified Server Persistence Check'),
    ).toBe(true);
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
