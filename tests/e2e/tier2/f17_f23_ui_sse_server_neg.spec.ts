import {
  CASE_04_EXPECTED,
  assertZeroGraphApprovalButtons,
  assertTopNavSettings,
  openWorkbench,
  reloadWorkbench,
  openSampleWorkbench,
  createBlankProjectViaUi,
  createMp4Fixture,
  createPdfFixture,
  createPngFixture,
  createWavFixture,
  ensureSidekickComposerExpanded,
  ensureSidekickThreadOpen,
  expandSliceCard,
  expect,
  getAddSourceModal,
  getColdStartCard,
  getDesktopStageTabs,
  getGraphCanvasSvg,
  getGraphDossier,
  getGraphEdgeById,
  assertGraphNodesInViewBox,
  selectGraphEdge,
  getGraphNodeByName,
  getGraphNodeGroups,
  getInduceLensesButton,
  getModelSetupCardLocators,
  openModelSetup,
  getOntologyLensGroup,
  getProjectCapsuleButton,
  getSidekickDock,
  getSliceMediaPlayButton,
  getStageTab,
  getTopHeader,
  openAddSourceModal,
  openProjectSwitcher,
  readEdgeVisualState,
  selectStageTab,
  sendSidekickPromptViaUi,
  switchProjectViaUi,
  test,
  uploadFileViaModal,
} from '../helpers/fixtures';

test.describe('Tier 2 · F17–F23 Liquid Glass UI Guards, SSE Disconnects & Express/Vite Negatives', () => {
  // ==========================================================================
  // F17: TopNav.tsx Project Switcher Capsule (6 UI Boundary & Negative Specs)
  // ==========================================================================

  test('[F17] pressing Escape and clicking outside closes the TopNav Project Switcher dropdown cleanly', async ({
    appServer,
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await openSampleWorkbench(page, appServer);
    const trigger = await openProjectSwitcher(page);
    const menu = page.getByTestId('project-switcher-menu');
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');

    await openProjectSwitcher(page);
    await getStageTab(page, 'ontology').click();
    await expect(menu).toBeHidden();
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(pageErrors).toEqual([]);
  });

  test('[F17] TopNav maintains four stage tabs and a single settings control across all stages and custom projects', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await expect(getDesktopStageTabs(page)).toHaveCount(4);

    await assertTopNavSettings(page);
    await selectStageTab(page, 'ontology');
    await assertTopNavSettings(page);
    await selectStageTab(page, 'studio');
    await assertTopNavSettings(page);

    await selectStageTab(page, 'synthesis');
    await assertTopNavSettings(page);
    await createBlankProjectViaUi(page, 'Settings Invariant Project');
    await expect(getProjectCapsuleButton(page)).toContainText(/Settings Invariant Project/i);
    await assertTopNavSettings(page);
  });

  test('[F17] keyboard ArrowRight, ArrowLeft, Home, and End navigate TopNav tabs while input fields do not hijack stage focus', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);

    const tabSources = getStageTab(page, 'sources');
    const tabOntology = getStageTab(page, 'ontology');
    const tabStudio = getStageTab(page, 'studio');

    await tabSources.focus();
    await page.keyboard.press('ArrowRight');
    await expect(tabOntology).toHaveAttribute('aria-selected', 'true');

    await page.keyboard.press('ArrowRight');
    await expect(tabStudio).toHaveAttribute('aria-selected', 'true');

    await page.keyboard.press('Home');
    await expect(tabSources).toHaveAttribute('aria-selected', 'true');

    await page.keyboard.press('End');
    await expect(getStageTab(page, 'synthesis')).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowLeft');
    await expect(tabStudio).toHaveAttribute('aria-selected', 'true');

    // Typing ArrowLeft inside Sidekick textarea must NOT switch active stage away from studio
    const textarea = await ensureSidekickComposerExpanded(page);
    await textarea.fill('Relay check');
    await textarea.press('ArrowLeft');
    await expect(tabStudio).toHaveAttribute('aria-selected', 'true');
  });

  test('[F17] creating a project with whitespace-only title via UI is blocked before submission', async ({
    appServer,
    api,
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await openSampleWorkbench(page, appServer);
    await createBlankProjectViaUi(page, '     ');

    expect(pageErrors).toEqual([]);
    const list = await api.listProjects();
    expect(list.projects).toHaveLength(1);
    for (const proj of list.projects) {
      expect(proj.title.trim().length).toBeGreaterThan(0);
    }
  });

  test('[F17] switching active project in TopNav persists across full page.reload() without reverting to Case #04', async ({
    appServer,
    api,
    page,
  }) => {
    await api.seedCase04();
    await api.createProject({ title: 'Reload Persistence Study' });
    await api.activateProject(CASE_04_EXPECTED.projectId);

    await openWorkbench(page, appServer.origin);
    await switchProjectViaUi(page, 'Reload Persistence Study');

    await selectStageTab(page, 'ontology');
    await expect(getColdStartCard(page)).toBeVisible();

    await reloadWorkbench(page);
    await expect(getProjectCapsuleButton(page)).toHaveText('Reload Persistence Study');
    const afterReload = await api.listProjects();
    const activeSummary = afterReload.projects.find((p) => p.isActive);
    expect(activeSummary?.title).toBe('Reload Persistence Study');
  });

  test('[F17] clicking FieldNotes wordmark from Stage 03 returns to the cover without a full document reload', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');
    await expect(getStageTab(page, 'studio')).toHaveAttribute('aria-selected', 'true');

    const timeOrigin = await page.evaluate(() => performance.timeOrigin);
    await getTopHeader(page).getByTestId('topnav-brand-cover-btn').click();
    await expect(page.getByTestId('kinetic-cover-enter-btn')).toBeVisible();
    await expect(getTopHeader(page)).toBeHidden();
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(timeOrigin);
  });

  // ==========================================================================
  // F18: Multimodal Upload & HTTP Range Playback (6 UI Negative & Fallback Specs)
  // ==========================================================================

  test('[F18] an unconfigured server parses PDFs locally and the modal opens onboarding if a provider returns 428', async ({
    spawnIsolatedServer,
    page,
  }) => {
    const srv = await spawnIsolatedServer({ omitCodexFromPath: true });
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const { project } = await srv.api.createProject({ title: 'Local PDF extraction' });
    await openWorkbench(page, srv.origin);
    const modal = await openAddSourceModal(page);
    await expect(modal.getByTestId('local-parser-zero-key-badge')).toBeVisible();
    expect(await uploadFileViaModal(page, createPdfFixture())).toBe(200);
    const { workspace } = await srv.api.getWorkspace(project.id);
    expect(workspace.sources).toHaveLength(1);
    expect(workspace.slices.length).toBeGreaterThan(0);

    // Locally supported files do not require a model. Exercise the optional provider guard separately.
    const modelStatus = await srv.api.getModelStatus();
    expect(modelStatus.configured).toBe(false);
    await page.route('**/sources/upload', (route) => route.fulfill({
      status: 428,
      json: {
        errorCode: 'MODEL_NOT_CONFIGURED',
        requiredSlot: 'multimodal_ingest',
        message: 'Configure multimodal_ingest to continue.',
        modelStatus,
      },
    }), { times: 1 });
    expect(await uploadFileViaModal(page, createPdfFixture({ filename: 'Provider.pdf' }))).toBe(428);
    await expect(modal).toBeHidden();
    await expect(page.getByTestId('plugin-connect-modal')).toBeVisible();
    expect((await srv.api.getWorkspace(project.id)).workspace.sources).toHaveLength(1);
    expect(pageErrors).toEqual([]);
  });

  test('[F18] submitting empty Paste Note form in AddSourceModal renders role="alert" validation error and fires zero /sources/note requests', async ({
    appServer,
    page,
  }) => {
    let notePosts = 0;
    page.on('request', (req) => {
      if (req.url().includes('/sources/note') && req.method() === 'POST') {
        notePosts += 1;
      }
    });

    await openSampleWorkbench(page, appServer);
    const modal = await openAddSourceModal(page);
    await modal.getByTestId('add-source-tab-custom').click();
    await modal.locator('#custom-src-title').fill('   ');
    await modal.locator('#custom-src-body').fill('   ');
    await modal.locator('form button[type="submit"]').click();

    await expect(modal.getByRole('alert').first()).toBeVisible();
    expect(notePosts).toBe(0);
  });

  test('[F18] playing blobless seeded audio slice SLC-06 and video slice SLC-10 in Stage 01 uses fallback timer with zero pageerrors', async ({
    appServer,
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await openSampleWorkbench(page, appServer);

    const slc06 = await expandSliceCard(page, 'SLC-06');
    const audioBtn = getSliceMediaPlayButton(slc06, 'audio');
    await audioBtn.click();
    await expect(
      slc06.getByRole('button', { name: /Pause audio clip|暂停/i }),
    ).toBeVisible();
    await expect(slc06).toContainText(/00:1[567]/);
    await page.waitForTimeout(1150);
    await expect(slc06).toContainText(/00:1[678]/);
    await slc06.getByRole('button', { name: /Pause audio clip|暂停/i }).click();

    const slc10 = await expandSliceCard(page, 'SLC-10');
    const videoBtn = getSliceMediaPlayButton(slc10, 'video');
    await videoBtn.click();
    await expect(
      slc10.getByRole('button', { name: /Pause video clip|暂停/i }),
    ).toBeVisible();
    await slc10.getByRole('button', { name: /Pause video clip|暂停/i }).click();

    expect(pageErrors).toEqual([]);
  });

  test('[F18] pausing an active uploaded WAV Range stream cleanly restores Play audio clip state without errors', async ({
    appServer,
    api,
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await api.seedCase04();
    const uploaded = await api.uploadSource(
      CASE_04_EXPECTED.projectId,
      createWavFixture({ durationSec: 10 }),
      { title: 'Uploaded Patrol Range Audio' },
    );
    const targetSlice = uploaded.slices[0];

    await openWorkbench(page, appServer.origin);
    const card = await expandSliceCard(page, targetSlice.id);
    const playBtn = getSliceMediaPlayButton(card, 'audio');
    await playBtn.click();

    const pauseBtn = card.getByRole('button', { name: /Pause audio clip|暂停/i });
    await expect(pauseBtn).toBeVisible();
    await pauseBtn.click();

    await expect(
      card.getByRole('button', { name: /Play audio clip|播放/i }),
    ).toBeVisible();
    expect(pageErrors).toEqual([]);
  });

  test('[F18] Case #04 staged preset controls are hidden or disabled when AddSourceModal opens on a blank custom project', async ({
    appServer,
    api,
    page,
  }) => {
    await api.createProject({ title: 'Blank Non-Case04 Workspace' });
    await openWorkbench(page, appServer.origin);

    const modal = await openAddSourceModal(page);
    await expect(modal.getByTestId('add-source-tab-presets')).toHaveCount(0);
  });

  test('[F18] pressing Escape or clicking Close dismisses AddSourceModal without mutating Stage 01 slice count', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    const modal = await openAddSourceModal(page);
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();

    const reopened = await openAddSourceModal(page);
    await reopened
      .getByRole('button', { name: /Close Add Source modal|Close|关闭/i })
      .first()
      .click();
    await expect(getAddSourceModal(page)).toBeHidden();
    await expect(page.getByTestId('sources-left-rail-footer')).toContainText(/11\s*excerpts/i);
  });

  // ==========================================================================
  // F19: OntologyStage.tsx Cold-Start Card & Dynamic Lenses (6 UI Boundary Specs)
  // ==========================================================================

  test('[F19] OntologyStage cold-start card on a blank project with 0 focused slices disables induction or shows Curate-First guidance with 0 LLM calls', async ({
    appServer,
    api,
    mockLlm,
    page,
  }) => {
    await api.createProject({ title: 'Cold Start Zero Focused UI' });
    mockLlm.clearRequests();

    await openWorkbench(page, appServer.origin);
    await selectStageTab(page, 'ontology');

    const card = getColdStartCard(page);
    await expect(card).toBeVisible();

    await expect(card.getByTestId('cold-start-slice-count')).toHaveText('0 focused excerpts');
    await expect(card.getByTestId('curate-first-hint')).toBeVisible();
    await expect(getInduceLensesButton(page)).toBeDisabled();
    await card.getByTestId('goto-curate-btn').click();
    await expect(getStageTab(page, 'sources')).toHaveAttribute('aria-selected', 'true');
    expect(mockLlm.getRequests()).toHaveLength(0);
  });

  test('[F19] unfocusing all slices in Stage 01 reflects 0 ready focused slices on Stage 02 OntologyStage cold-start card', async ({
    appServer,
    api,
    mockLlm,
    page,
  }) => {
    const proj = await api.createProject({ title: 'Unfocused Cold Start Count UI' });
    await api.addNoteSource(proj.project.id, {
      title: 'Initial Note',
      modality: 'document',
      content: 'Lamp #07 night check observation.',
    });
    await api.patchCuration(proj.project.id, { focusOnlySliceIds: [] });
    mockLlm.clearRequests();

    await openWorkbench(page, appServer.origin);
    await selectStageTab(page, 'ontology');

    const card = getColdStartCard(page);
    await expect(card).toBeVisible();
    await expect(card.getByTestId('cold-start-slice-count')).toHaveText('0 focused excerpts');
    await expect(getInduceLensesButton(page)).toBeDisabled();
    expect(mockLlm.getRequests()).toHaveLength(0);
  });

  test('[F19] rapid back-and-forth lens pill clicks in OntologyStage settle deterministically on final selected lens', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'ontology');

    const group = getOntologyLensGroup(page);
    const socioBtn = group.getByRole('button', { name: /Socio-Technical/i });
    const safetyBtn = group.getByRole('button', { name: /Safety & Perception/i });
    const auditBtn = group.getByRole('button', { name: /Ops & Fault Chain/i });

    await safetyBtn.click();
    await auditBtn.click();
    await socioBtn.click();
    await safetyBtn.click();

    await expect(safetyBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(socioBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(auditBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#main-stage')).toContainText('Nighttime Pedestrians');
  });

  test('[F19] reloading browser preserves selected Ops & Fault Chain ontology lens without resetting to Socio-Technical', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'ontology');

    const auditBtn = getOntologyLensGroup(page).getByRole('button', {
      name: /Ops & Fault Chain/i,
    });
    await auditBtn.click();
    await expect(auditBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#main-stage')).toContainText('Maintenance Ledger Tickets');

    await reloadWorkbench(page);
    await selectStageTab(page, 'ontology');
    await expect(
      getOntologyLensGroup(page).getByRole('button', { name: /Ops & Fault Chain/i }),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#main-stage')).toContainText('Maintenance Ledger Tickets');
  });

  test('[F19] opening and returning from entity and relation type details in OntologyStage emits zero pageerrors', async ({
    appServer,
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'ontology');

    const card = page.getByTestId('ontology-drill-card');
    const back = card.getByTestId('ontology-back-btn');
    for (const id of ['ontology-entity-type-row-ET-ASSET', 'ontology-relation-type-RT-CONTRADICTS']) {
      const row = card.getByTestId(id);
      await row.click();
      await expect(back).toBeVisible();
      await expect(card.getByTestId(/^ontology-slice-jump-/).first()).toBeVisible();
      await back.click();
      await expect(back).toBeHidden();
      await expect(row).toBeVisible();
    }
    expect(pageErrors).toEqual([]);
  });

  test('[F19] selecting Safety & Perception lens in Stage 02 omits OfficialRecord node Work Order #WO-612 on Stage 03 canvas', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'ontology');

    const safety = getOntologyLensGroup(page).getByRole('button', { name: /Safety & Perception/i });
    await safety.click();
    await expect(safety).toHaveAttribute('aria-pressed', 'true');

    await selectStageTab(page, 'studio');
    await expect(getGraphNodeGroups(page)).toHaveCount(6);
    await expect(getGraphNodeByName(page, 'Work Order #WO-612')).toHaveCount(0);
  });

  // ==========================================================================
  // F20: GraphStudioStage.tsx Server Layout & Epistemic Edges (6 UI Specs)
  // ==========================================================================

  test('[F20] selecting tension edge REL-05 and hypothesis edge REL-06 renders zero Approve, Reject, Accept, or Dismiss buttons anywhere', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');

    await assertZeroGraphApprovalButtons(page);

    await selectGraphEdge(page, 'REL-05');
    await expect(getGraphDossier(page).getByTestId('rolodex-tension-note')).toContainText('Epistemic Tension');
    await assertZeroGraphApprovalButtons(page);
    await selectGraphEdge(page, 'REL-06');
    await expect(getGraphDossier(page).getByTestId('rolodex-tension-note')).toContainText('Hypothesis');
    await assertZeroGraphApprovalButtons(page);
  });

  test('[F20] clicking Tension filter in Graph visual highlight legend dims observed solid edges to 0.14 while keeping dashed edges bright', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');

    const legend = page.getByRole('group', { name: 'Graph visual highlight legend' });
    await selectGraphEdge(page, 'REL-05');
    const tensionBtn = legend.getByRole('button', { name: /^Tension$/i });
    await tensionBtn.click();
    await expect(tensionBtn).toHaveAttribute('aria-pressed', 'true');

    const observedEdge = getGraphEdgeById(page, 'REL-01');
    const tensionEdge = getGraphEdgeById(page, 'REL-05');

    const obsState = await readEdgeVisualState(observedEdge);
    const tenState = await readEdgeVisualState(tensionEdge);

    expect(obsState.isSolid).toBe(true);
    expect(Number(obsState.opacity)).toBeCloseTo(0.14, 2);
    expect(tenState.isDashed).toBe(true);
    expect(Number(tenState.opacity)).toBeGreaterThanOrEqual(0.85);
  });

  test('[F20] clicking Observed filter in Graph visual highlight legend dims dashed tension/hypothesis edges to 0.14', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');

    const legend = page.getByRole('group', { name: 'Graph visual highlight legend' });
    await selectGraphEdge(page, 'REL-01');
    const observedBtn = legend.getByRole('button', { name: /^Observed$/i });
    await observedBtn.click();
    await expect(observedBtn).toHaveAttribute('aria-pressed', 'true');

    const observedEdge = getGraphEdgeById(page, 'REL-01');
    const hypothesisEdge = getGraphEdgeById(page, 'REL-06');

    const obsState = await readEdgeVisualState(observedEdge);
    const hypState = await readEdgeVisualState(hypothesisEdge);

    expect(obsState.isSolid).toBe(true);
    expect(Number(obsState.opacity)).toBeGreaterThanOrEqual(0.85);
    expect(hypState.isDashed).toBe(true);
    expect(Number(hypState.opacity)).toBeCloseTo(0.14, 2);
  });

  test('[F20] opening Stage 03 on a blank project with 0 KG nodes renders calm empty state without SVG NaN coordinates or pageerrors', async ({
    appServer,
    api,
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await api.createProject({ title: 'Zero Node Graph Canvas UI' });
    await openWorkbench(page, appServer.origin);
    await selectStageTab(page, 'studio');

    expect(pageErrors).toEqual([]);
    await assertZeroGraphApprovalButtons(page);

    await expect(page.getByRole('heading', { name: 'Knowledge Graph Not Built Yet' })).toBeVisible();
    await expect(getGraphCanvasSvg(page)).toHaveCount(0);
    const hasNaNAttr = await page.locator('#main-stage').evaluate((root) => {
      const elements = root.querySelectorAll('svg, rect, line, circle, path, text, g');
      for (let i = 0; i < elements.length; i++) {
        const attrs = elements[i].attributes;
        for (let j = 0; j < attrs.length; j++) {
          if (attrs[j].value.includes('NaN')) {
            return true;
          }
        }
      }
      return false;
    });
    expect(hasNaNAttr).toBe(false);
  });

  test('[F20] extracted custom project nodes render inside the fitted SVG viewBox without (0,0) coordinate collapse', async ({
    appServer,
    api,
    page,
  }) => {
    const proj = await api.createProject({ title: 'Server Layout SVG Bounds UI' });
    const pid = proj.project.id;
    await api.uploadSource(pid, createPdfFixture());
    await api.uploadSource(pid, createWavFixture({ durationSec: 4 }));
    await api.streamSidekick(pid, {
      prompt: 'Induce research lenses from focused slices',
      stage: 'ontology',
      explicitAction: { kind: 'induce_lenses' },
    });

    await openWorkbench(page, appServer.origin);
    await selectStageTab(page, 'studio');

    const centers = await assertGraphNodesInViewBox(page);
    expect(centers.length).toBeGreaterThanOrEqual(2);
    expect(centers).not.toContainEqual({ x: 0, y: 0 });

    for (let i = 0; i < centers.length; i++) {
      for (let j = i + 1; j < centers.length; j++) {
        const dist = Math.hypot(
          centers[i].x - centers[j].x,
          centers[i].y - centers[j].y,
        );
        expect(dist).toBeGreaterThan(15);
      }
    }
  });

  test('[F20] Graph Evidence Dossier compact slice player plays blobless seeded audio slice on REL-06 with zero pageerrors', async ({
    appServer,
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');

    await selectGraphEdge(page, 'REL-06');
    const dossier = getGraphDossier(page);
    await dossier.getByTestId('facet-trigger-evidence').click();
    const audioEvidence = dossier
      .locator('button[aria-expanded]')
      .filter({ hasText: 'R-04 Relay Cabinet clicks every 10 seconds without latching closed' });
    await audioEvidence.click();
    await expect(audioEvidence).toHaveAttribute('aria-expanded', 'true');
    const playAudioBtn = dossier
      .getByRole('button', { name: /Play audio clip|播放/i })
      .first();
    await expect(playAudioBtn).toBeVisible();
    await playAudioBtn.click();
    const pauseAudioBtn = dossier
      .getByRole('button', { name: /Pause audio clip|暂停/i })
      .first();
    await expect(pauseAudioBtn).toBeVisible();
    await pauseAudioBtn.click();
    await expect(playAudioBtn).toBeVisible();

    expect(pageErrors).toEqual([]);
  });

  // ==========================================================================
  // F21: AgentRail SidekickModelSetupCard & App SSE (6 UI Guard Specs)
  // ==========================================================================

  test('[F21] outside clicks preserve model setup drafts until the researcher explicitly closes the dialog', async ({
    appServer,
    page,
  }) => {
    await openSampleWorkbench(page, appServer);
    const loc = await openModelSetup(page);
    await loc.openAiChannelOption.click();
    const baseUrl = 'http://127.0.0.1:19876/v1';
    const draftKey = 'sk-draft-outside-click-guard-999';
    await loc.baseUrlInput.fill(baseUrl);
    await loc.apiKeyInput.fill(draftKey);

    await page.getByTestId('engine-settings-dialog').click({ position: { x: 4, y: 4 } });
    await expect(loc.baseUrlInput).toHaveValue(baseUrl);
    await expect(loc.apiKeyInput).toHaveValue(draftKey);
    await loc.dock.getByTestId('engine-settings-close-btn').click();
    await expect(loc.dock).toBeHidden();
    await openModelSetup(page);
    await loc.openAiChannelOption.click();
    await expect(loc.apiKeyInput).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(loc.dock).toBeHidden();
  });

  test('[F21] engine settings show the Google Clause 6 warning and restrict Codex to text slots', async ({
    appServer,
    api,
    page,
  }) => {
    const status = await api.upsertProvider({
      kind: 'codex_cli',
      label: 'Codex test CLI',
      defaultModel: 'codex-mini-latest',
      enabled: true,
      bindSlots: { fast_extract: 'codex-mini-latest', deep_reasoning: 'codex-mini-latest' },
    });
    await openSampleWorkbench(page, appServer);
    const loc = await openModelSetup(page);
    await expect(loc.googleComplianceWarning).toContainText(/Clause 6/i);
    await expect(loc.googleCompliantAlternatives).toBeVisible();
    await expect(loc.codexSection).toBeVisible();
    const codexId = status.slots.fast_extract.providerId;
    expect(codexId).toBeTruthy();
    for (const slot of ['fast_extract', 'deep_reasoning'] as const) {
      await expect(loc.dock.locator(`#fn-slot-provider-${slot}`)).toHaveValue(codexId!);
    }
    for (const slot of ['multimodal_ingest', 'embedding'] as const) {
      const select = loc.dock.locator(`#fn-slot-provider-${slot}`);
      await expect(select.locator(`option[value="${codexId}"]`)).toBeDisabled();
      expect(status.slots[slot].providerKind).toBe('openai_compatible');
    }
  });

  test('[F21] saved provider API key is masked with bullets (••••) after page reload and plaintext key never appears in DOM', async ({
    appServer,
    api,
    page,
  }) => {
    const plaintextKey = 'sk-mock-fieldnotes-e2e-7f9a';

    await openSampleWorkbench(page, appServer);
    await openModelSetup(page);
    await page.reload();
    const loc = await openModelSetup(page);
    await loc.openAiChannelOption.click();
    await expect(loc.apiKeyInput).toHaveValue('');

    const modelStatus = await api.getModelStatus();
    expect(JSON.stringify(modelStatus)).not.toContain(plaintextKey);
    const provider = modelStatus.providers.find((item) => item.kind === 'openai_compatible');
    expect(provider?.maskedApiKey).toContain('••••');

    const htmlSnapshot = await page.content();
    expect(htmlSnapshot).not.toContain(plaintextKey);

    const anyInputLeaked = await page.evaluate((secret) => {
      const inputs = document.querySelectorAll('input, textarea');
      for (let i = 0; i < inputs.length; i++) {
        const el = inputs[i] as HTMLInputElement | HTMLTextAreaElement;
        if (el.value && el.value.includes(secret)) {
          return true;
        }
      }
      return false;
    }, plaintextKey);
    expect(anyInputLeaked).toBe(false);
  });

  test('[F21] empty or whitespace-only Sidekick composer prompt cannot be submitted and fires zero /sidekick/stream requests', async ({
    appServer,
    api,
    page,
  }) => {
    let streamRequests = 0;
    page.on('request', (req) => {
      if (req.url().includes('/sidekick/stream') && req.method() === 'POST') {
        streamRequests += 1;
      }
    });

    await openSampleWorkbench(page, appServer);
    const initial = (await api.getWorkspace(CASE_04_EXPECTED.projectId)).workspace;
    const dock = getSidekickDock(page);
    const textarea = await ensureSidekickComposerExpanded(page);
    await textarea.fill('   \t   ');

    const sendBtn = dock
      .getByRole('button', { name: /Send message to Sidekick|Send|发送/i })
      .or(dock.locator('button[type="submit"]'))
      .first();

    await expect(sendBtn).toBeDisabled();
    await textarea.press('Enter');
    await expect(textarea).toBeVisible();
    const ws = (await api.getWorkspace(CASE_04_EXPECTED.projectId)).workspace;
    expect(streamRequests).toBe(0);
    expect(ws.agentMessages).toEqual(initial.agentMessages);
  });

  test('[F21] upstream SSE error clears AgentRail workingState spinner cleanly without freezing composer UI', async ({
    appServer,
    mockLlm,
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await openSampleWorkbench(page, appServer);
    mockLlm.setMode({ simulateErrorStatus: 500 });

    await sendSidekickPromptViaUi(page, 'Audit cross-source tensions');
    mockLlm.resetMode();

    expect(pageErrors).toEqual([]);
    const textarea = await ensureSidekickComposerExpanded(page);
    await expect(textarea).toBeEnabled();

    await expect(getSidekickDock(page).getByTestId('sidekick-working-card')).toBeHidden();
    await sendSidekickPromptViaUi(page, '配置模型', { waitForStreamComplete: false });
    await expect(getModelSetupCardLocators(page).dock).toBeVisible();
  });

  test('[F21] SidekickDeliverableCard renders zero broken hallucinated citation chips when citationValidator strips invalid IDs', async ({
    appServer,
    mockLlm,
    page,
  }) => {
    mockLlm.setMode({ injectHallucinatedCitations: true });

    await openSampleWorkbench(page, appServer);
    await selectStageTab(page, 'studio');
    await sendSidekickPromptViaUi(
      page,
      'Synthesize contradictions brief __E2E_INJECT_HALLUCINATION__',
    );
    await ensureSidekickThreadOpen(page);

    const dock = getSidekickDock(page);
    const card = dock.getByTestId('sidekick-deliverable-card').last();
    await card.getByTestId('deliverable-entities-toggle').click();
    await expect(card.getByTestId('deliverable-entity-chip').first()).toBeVisible();
    await expect(dock).not.toContainText('node-hallucinated-999');
    await expect(dock).not.toContainText('REL-HALLUCINATED-999');
  });

  // ==========================================================================
  // F22: sidekick-orchestrator SSE Streaming Router (6 Stream Resilience Specs)
  // ==========================================================================

  test('[F22] client AbortController.abort() mid-SSE-stream terminates cleanly without crashing server or locking subsequent streams', async ({
    api,
    mockLlm,
  }) => {
    await api.seedCase04();
    mockLlm.setMode({ latencyMs: 350 });
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 120);

    try {
      const abortedRun = await api.streamSidekick(
        CASE_04_EXPECTED.projectId,
        {
          prompt: 'Synthesize framework brief',
          stage: 'studio',
          explicitAction: {
            kind: 'synthesize_artifact',
            artifactKind: 'framework',
          },
        },
        {
          signal: ac.signal,
          onEvent: () => {
            ac.abort();
          },
        },
      );
      expect(abortedRun.aborted).toBe(true);
    } finally {
      clearTimeout(timer);
      mockLlm.resetMode();
    }

    expect((await api.getHealth()).ok).toBe(true);

    const followUp = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Focus hardware relay slices',
      stage: 'sources',
    });
    expect(followUp.httpStatus).toBe(200);
    expect(followUp.messageFinal).not.toBeNull();
  });

  test('[F22] SSE chat request when target capability slot is unconfigured automatically routes to Skill 0 onboarding instead of HTTP 500', async ({
    spawnIsolatedServer,
  }) => {
    const srv = await spawnIsolatedServer({ omitCodexFromPath: true });
    await srv.api.seedCase04();
    const { slots } = await srv.api.getModelStatus();
    expect(slots.fast_extract.configured).toBe(false);
    expect(slots.deep_reasoning.configured).toBe(false);

    const scopingRun = await srv.api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Focus audio hardware slices for R-04',
      stage: 'sources',
    });
    expect(scopingRun.httpStatus).toBe(200);
    expect(
      scopingRun.messageFinal?.message.modelSetupCard === true ||
        scopingRun.errorEvent?.onboardingRequired === true,
    ).toBe(true);

    const synthRun = await srv.api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: 'Synthesize contradictions brief',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'contradictions',
      },
    });
    expect(synthRun.httpStatus).toBe(200);
    expect(
      synthRun.messageFinal?.message.modelSetupCard === true ||
        synthRun.errorEvent?.onboardingRequired === true,
    ).toBe(true);
  });

  test('[F22] empty or whitespace-only SSE prompt without explicitAction is rejected cleanly with 400 or SSE error event', async ({
    api,
  }) => {
    await api.seedCase04();
    const res = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: '   \n\t   ',
      stage: 'sources',
    });

    expect(res.httpStatus).toBeLessThan(500);
    if (res.httpStatus === 200) {
      expect(res.errorEvent !== null || res.messageFinal !== null).toBe(true);
    } else {
      expect(res.httpStatus).toBe(400);
    }
    expect((await api.getHealth()).ok).toBe(true);
  });

  test('[F22] oversized 50 KB prompt payload is handled cleanly without crashing server or corrupting SSE framing', async ({
    api,
  }) => {
    await api.seedCase04();
    const hugePrompt =
      'Focus hardware slices for Relay Cabinet R-04. ' +
      'Field observation padding telemetry segment. '.repeat(1200);
    expect(Buffer.byteLength(hugePrompt, 'utf-8')).toBeGreaterThan(50_000);

    const res = await api.streamSidekick(CASE_04_EXPECTED.projectId, {
      prompt: hugePrompt,
      stage: 'sources',
    });

    expect(res.httpStatus).toBeLessThan(500);
    if (res.httpStatus === 200) {
      expect(res.messageFinal !== null || res.errorEvent !== null).toBe(true);
    } else {
      expect([400, 413]).toContain(res.httpStatus);
    }
    expect((await api.getHealth()).ok).toBe(true);
  });

  test('[F22] POST /api/projects/:unknownId/sidekick/stream on nonexistent projectId returns 404 or SSE error without orphan records', async ({
    api,
  }) => {
    const res = await api.streamSidekick('proj-nonexistent-sse-999', {
      prompt: 'Focus hardware slices',
      stage: 'sources',
    });

    if (res.httpStatus === 200) {
      expect(res.errorEvent).not.toBeNull();
    } else {
      expect(res.httpStatus).toBe(404);
    }

    const projects = await api.listProjects();
    expect(projects.projects.some((p) => p.id === 'proj-nonexistent-sse-999')).toBe(
      false,
    );
  });

  test('[F22] sidekick-orchestrator enforces Curate-First on Stage 01 prompts and never chains ontology-architect or kg-extractor-resolver', async ({
    api,
  }) => {
    const proj = await api.createProject({ title: 'Orchestrator Curate-First Check' });
    const pid = proj.project.id;
    await api.uploadSource(pid, createPdfFixture());

    const sse = await api.streamSidekick(pid, {
      prompt: 'Focus slices mentioning Lamp #07 and Relay Cabinet R-04',
      stage: 'sources',
    });
    expect(sse.httpStatus).toBe(200);

    if (sse.stepPlan) {
      expect(sse.stepPlan.skillChain).not.toContain('ontology-architect');
      expect(sse.stepPlan.skillChain).not.toContain('kg-extractor-resolver');
    }

    const bundle = await api.exportProject(pid);
    expect(bundle.project.ontologyColdStart).toBe(true);
    expect(bundle.knowledgeGraph.canonicalNodes).toHaveLength(0);
  });

  // ==========================================================================
  // F23: Unified Express+Vite Server & REST/SSE/Range API (6 Negative Specs)
  // ==========================================================================

  test('[F23] unknown /api/unknown-route returns JSON 404 instead of Vite SPA index.html 200 fallback', async ({
    api,
  }) => {
    const getUnknown = await api.requestJson('GET', '/api/unknown-route');
    expect(getUnknown.status).toBe(404);
    expect(getUnknown.contentType ?? '').toContain('application/json');
    expect(getUnknown.rawText.toLowerCase()).not.toContain('<!doctype html>');
    expect(getUnknown.rawText).not.toContain('id="root"');

    const postUnknown = await api.requestJson('POST', '/api/v99/does-not-exist', {
      probe: true,
    });
    expect(postUnknown.status).toBe(404);
    expect(postUnknown.contentType ?? '').toContain('application/json');
  });

  test('[F23] malformed JSON request body ({ broken) on POST and PATCH /api/* returns HTTP 400 without crashing Express', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    const badCreate = await api.sendMalformedJson(
      'POST',
      '/api/projects',
      '{"title": "unterminated',
    );
    expect(badCreate.status).toBe(400);

    const badPatch = await api.sendMalformedJson(
      'PATCH',
      `/api/projects/${pid}/curation`,
      '{ broken_json: true ',
    );
    expect(badPatch.status).toBe(400);

    const badSse = await api.sendMalformedJson(
      'POST',
      `/api/projects/${pid}/sidekick/stream`,
      '{"prompt":',
    );
    expect(badSse.status).toBe(400);

    expect((await api.getHealth()).ok).toBe(true);
  });

  test('[F23] SSE stream endpoint sets anti-buffering headers Content-Type text/event-stream, Cache-Control no-cache, and X-Accel-Buffering no', async ({
    api,
  }) => {
    const { activeProjectId } = await api.seedCase04();
    const sse = await api.streamSidekick(activeProjectId, {
      prompt: '配置模型',
      stage: 'sources',
      explicitAction: { kind: 'open_model_setup' },
    });

    expect(sse.httpStatus).toBe(200);
    expect((sse.contentType ?? '').toLowerCase()).toContain('text/event-stream');
    expect((sse.headers['cache-control'] ?? '').toLowerCase()).toContain('no-cache');
    expect((sse.headers['x-accel-buffering'] ?? '').toLowerCase()).toBe('no');
  });

  test('[F23] invalid request schemas (unsupported provider kind or missing required body fields) return 4xx instead of HTTP 500', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();

    const badProvider = await api.requestJson('POST', '/api/models/providers', {
      kind: 'invalid_provider_kind_xyz',
      label: '',
    });
    expect(badProvider.status).toBeGreaterThanOrEqual(400);
    expect(badProvider.status).toBeLessThan(500);

    const missingLensId = await api.requestJson(
      'POST',
      `/api/projects/${pid}/ontology/lens`,
      {},
    );
    expect(missingLensId.status).toBeGreaterThanOrEqual(400);
    expect(missingLensId.status).toBeLessThan(500);

    const missingPresetId = await api.requestJson(
      'POST',
      `/api/projects/${pid}/sources/preset`,
      {},
    );
    expect(missingPresetId.status).toBeGreaterThanOrEqual(400);
    expect(missingPresetId.status).toBeLessThan(500);
  });

  test('[F23] concurrent mixed workload of REST JSON, SSE streams, and HTTP 206 Range media completes with zero socket hangs', async ({
    api,
  }) => {
    const { activeProjectId: pid } = await api.seedCase04();
    const mp4 = createMp4Fixture({ durationSec: 4 });
    const uploaded = await api.uploadSource(pid, mp4);
    const sid = uploaded.source.id;

    const [r1, r2, r3, sse1, sse2, health, bootstrap, exported] = await Promise.all([
      api.fetchSourceMedia(pid, sid, 'bytes=0-4095'),
      api.fetchSourceMedia(pid, sid, 'bytes=4096-16383'),
      api.fetchSourceMedia(pid, sid, 'bytes=-2048'),
      api.streamSidekick(pid, {
        prompt: '配置模型',
        stage: 'sources',
        explicitAction: { kind: 'open_model_setup' },
      }),
      api.streamSidekick(pid, {
        prompt: 'Focus hardware slices',
        stage: 'sources',
      }),
      api.getHealth(),
      api.getBootstrap(),
      api.exportProject(pid),
    ]);

    expect(r1.status).toBe(206);
    expect(r1.body.byteLength).toBe(4096);
    expect(r2.status).toBe(206);
    expect(r2.body.byteLength).toBe(12288);
    expect(r3.status).toBe(206);
    expect(r3.body.byteLength).toBe(2048);

    expect(sse1.httpStatus).toBe(200);
    expect(sse2.httpStatus).toBe(200);
    expect(health.ok).toBe(true);
    expect(bootstrap.activeProjectId).toBe(pid);
    expect(exported.sources.length).toBeGreaterThanOrEqual(6);
  });

  test('[F23] graceful SIGTERM stop and restart preserves uploaded blobs, PGlite rows, and encrypted model bindings without corruption', async ({
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const srv = await spawnIsolatedServer({
      preconfigureMockLlm: mockLlm,
    });

    await srv.api.seedCase04();
    const png = createPngFixture();
    const uploaded = await srv.api.uploadSource(CASE_04_EXPECTED.projectId, png);
    expect(uploaded.source.hasBlob).toBe(true);

    await srv.stop();
    await srv.restart();

    const health = await srv.api.getHealth();
    expect(health.ok).toBe(true);
    expect(health.modelConfigured).toBe(true);

    const partial = await srv.api.fetchSourceMedia(
      CASE_04_EXPECTED.projectId,
      uploaded.source.id,
      'bytes=0-63',
    );
    expect(partial.status).toBe(206);
    expect(partial.body.byteLength).toBe(64);
    // PNG magic signature: 0x89 0x50 0x4E 0x47
    expect(partial.body[0]).toBe(0x89);
    expect(partial.body[1]).toBe(0x50);
    expect(partial.body[2]).toBe(0x4e);
    expect(partial.body[3]).toBe(0x47);
  });
});
