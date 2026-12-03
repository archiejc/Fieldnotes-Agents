import fs from 'node:fs';
import type { Download, Locator, Page, Response } from '@playwright/test';
import {
  CASE_04_EXPECTED,
   addCase04PresetViaModal,
  assertZeroGraphApprovalButtons,
  assertZeroTopNavSettingsClutter,
  createBlankProjectViaUi,
  createMp4Fixture,
  createPdfFixture,
  createPngFixture,
  createWavFixture,
  ensureSidekickThreadOpen,
  expandSliceCard,
  expect,
  exportProjectJsonViaUi,
  getAddSourceModal,
  getColdStartCard,
  getGraphCanvasSvg,
  getGraphDossier,
  getGraphEdgeGroups,
  getGraphNodeByName,
  getGraphNodeGroups,
  getInduceLensesButton,
  getModelSetupCardLocators,
  getOntologyLensGroup,
  getSidekickDock,
  getSliceMediaPlayButton,
  getStageTab,
  pasteNoteViaModal,
  readEdgeVisualState,
  readSvgNodeCoords,
  selectStageTab,
  sendSidekickPromptViaUi,
  switchProjectViaUi,
  test,
  uploadFileViaModal,
  type OpaqueApiClient,
  type SwitchLensResponse,
} from '../helpers/fixtures';

async function closeAddSourceModalIfOpen(page: Page): Promise<void> {
  const modal = getAddSourceModal(page);
  if (await modal.isVisible().catch(() => false)) {
    const closeBtn = modal
      .getByRole('button', { name: /Close Add Source modal|Close|关闭/i })
      .first();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click();
    } else {
      await page.keyboard.press('Escape');
    }
    await expect(modal).toBeHidden();
  }
}

async function readDownloadText(download: Download): Promise<string> {
  const stream = await download.createReadStream();
  if (!stream) {
    const filePath = await download.path();
    return filePath ? fs.readFileSync(filePath, 'utf-8') : '';
  }
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf-8');
}

async function createAndActivateBlankProjectInUi(
  page: Page,
  api: OpaqueApiClient,
  requestedTitle: string,
): Promise<{ projectId: string; projectTitle: string }> {
  const beforeIds = new Set((await api.listProjects()).projects.map((p) => p.id));
  await createBlankProjectViaUi(page, requestedTitle);

  let createdId = '';
  let createdTitle = requestedTitle;
  await expect
    .poll(
      async () => {
        const listing = await api.listProjects();
        const created =
          listing.projects.find((p) => !beforeIds.has(p.id)) ??
          listing.projects.find((p) => !p.isCase04Seed && p.isActive);
        if (created) {
          createdId = created.id;
          createdTitle = created.title;
          return created.id;
        }
        return null;
      },
      { timeout: 15_000 },
    )
    .not.toBeNull();

  await expect(getStageTab(page, 'sources')).toHaveAttribute('aria-selected', 'true');
  return { projectId: createdId, projectTitle: createdTitle };
}

async function induceThreeLensesFromStage02Ui(
  page: Page,
  api: OpaqueApiClient,
  projectId: string,
  expectedMinFocusedSlices: number,
): Promise<void> {
  await selectStageTab(page, 'ontology');
  const coldStartCard = getColdStartCard(page);
  await expect(coldStartCard).toBeVisible();

  const wsBefore = await api.getWorkspace(projectId);
  const focusedCount = wsBefore.workspace.slices.filter((sl) => sl.focused).length;
  expect(focusedCount).toBeGreaterThanOrEqual(expectedMinFocusedSlices);
  await expect(page.locator('#main-stage')).toContainText(String(focusedCount));

  const induceBtn = getInduceLensesButton(page);
  await expect(induceBtn).toBeVisible();
  await expect(induceBtn).toBeEnabled();

  const streamPromise = page.waitForResponse(
    (res) =>
      res.url().includes(`/api/projects/${encodeURIComponent(projectId)}/sidekick/stream`) &&
      res.request().method() === 'POST',
    { timeout: 30_000 },
  );
  await induceBtn.click();
  const streamResp = await streamPromise;
  expect(streamResp.status()).toBe(200);
  await streamResp.finished().catch(() => undefined);

  await expect
    .poll(
      async () => {
        const { workspace } = await api.getWorkspace(projectId);
        return {
          coldStart: workspace.ontologyColdStart,
          lensCount: workspace.lenses?.length ?? 0,
        };
      },
      { timeout: 25_000 },
    )
    .toEqual({
      coldStart: false,
      lensCount: 3,
    });

  await expect(getOntologyLensGroup(page).locator('button')).toHaveCount(3);
}

async function triggerMarkdownDownloadViaUi(page: Page): Promise<{
  suggestedFilename: string;
  markdown: string;
}> {
  const dock = getSidekickDock(page);
  const dockDownloadBtn = dock
    .getByTestId('deliverable-download-md')
    .or(dock.getByRole('link', { name: /Download Markdown|导出\s*Markdown/i }))
    .or(dock.getByRole('button', { name: /Download Markdown|导出\s*Markdown/i }))
    .last();
  const stageDownloadBtn = page
    .locator('#main-stage')
    .getByRole('button', { name: /Download Markdown summary|Download Markdown|导出\s*Markdown/i })
    .first();

  let targetBtn: Locator;
  if (await dockDownloadBtn.isVisible().catch(() => false)) {
    targetBtn = dockDownloadBtn;
  } else {
    await selectStageTab(page, 'studio');
    await expect(stageDownloadBtn).toBeVisible();
    targetBtn = stageDownloadBtn;
  }

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 20_000 }),
    targetBtn.click(),
  ]);
  const markdown = await readDownloadText(download);
  return {
    suggestedFilename: download.suggestedFilename(),
    markdown,
  };
}

test.describe('Tier 4 Real-World Researcher Journeys — Archive, Microgrid Zero-Boot, Hybrid Codex+OpenAI, Case #04, Multi-Site Isolation, Archaeology & Restart Continuity', () => {
  test.setTimeout(120_000);

  test('[T4-08] Historic Archive Moisture vs Sensor Log Investigation: HVAC PDF + dehumidifier WAV + parchment BBox PNG, Curate-First check, 3 lenses, tension & hypothesis Dossier inspection, room alias merge, and contradictions v2 export', async ({
    page,
    appServer,
    api,
  }) => {
    await page.goto(appServer.origin, { waitUntil: 'domcontentloaded' });
    await assertZeroTopNavSettingsClutter(page);

    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      api,
      'Historic Archive Moisture vs Sensor Log Investigation',
    );

    // 1. Upload HVAC Sensor Log PDF + Dehumidifier Acoustic WAV + Parchment BBox PNG
    const hvacPdf = createPdfFixture({
      filename: 'Vault_B2_HVAC_Humidity_Log.pdf',
      title: 'Rare Manuscript Vault B2 Monthly HVAC & Hygrometer Log',
      paragraphs: [
        'Vault Log Entry: Vault B2 HVAC controller reported continuous 45% RH nominal setpoint.',
        'Table 1: Vault B2 | Daytime Sensor: 45% RH | Dampener Louver R-04: Uninspected.',
      ],
    });
    const dehumidifierWav = createWavFixture({
      filename: 'Vault_B2_Dehumidifier_Relay_12s.wav',
      durationSec: 12,
      baseFreqHz: 310,
    });
    const parchmentPng = createPngFixture({
      filename: 'Folio_14v_Cockling_Moisture_BBox.png',
      highlights: [
        { x: 16, y: 14, w: 32, h: 36, r: 245, g: 158, b: 11 },
        { x: 54, y: 48, w: 30, h: 32, r: 14, g: 165, b: 233 },
      ],
    });

    expect(await uploadFileViaModal(page, hvacPdf, { title: 'Vault B2 HVAC PDF' })).toBe(200);
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, dehumidifierWav, { title: 'Dehumidifier Relay WAV' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, parchmentPng, { title: 'Parchment Cockling PNG' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

    // 2. Verify Curate-First invariant & normalized 0..100 image_region BBoxes
    const stage1Export = await api.exportProject(projectId);
    expect(stage1Export.project.ontologyColdStart).toBe(true);
    expect(stage1Export.knowledgeGraph.canonicalNodes).toHaveLength(0);
    expect(stage1Export.knowledgeGraph.relations).toHaveLength(0);

    const imgAnchors = stage1Export.sourceAnchors.filter(
      (anc) => anc.anchorKind === 'image_region',
    );
    expect(imgAnchors.length).toBeGreaterThanOrEqual(1);
    for (const anc of imgAnchors) {
      expect(anc.bbox).not.toBeNull();
      expect(anc.bbox!.x).toBeGreaterThanOrEqual(0);
      expect(anc.bbox!.y).toBeGreaterThanOrEqual(0);
      expect(anc.bbox!.w).toBeGreaterThan(0);
      expect(anc.bbox!.h).toBeGreaterThan(0);
      expect(anc.bbox!.x + anc.bbox!.w).toBeLessThanOrEqual(100);
      expect(anc.bbox!.y + anc.bbox!.h).toBeLessThanOrEqual(100);
    }

    // 3. Cold-start 3 lenses on Stage 02
    await induceThreeLensesFromStage02Ui(page, api, projectId, 3);

    // 4. Inspect tension & hypothesis edges inside Graph Evidence Dossier on Stage 03
    await selectStageTab(page, 'studio');
    await assertZeroGraphApprovalButtons(page);

    const edgeGroups = getGraphEdgeGroups(page);
    const totalEdges = await edgeGroups.count();
    expect(totalEdges).toBeGreaterThanOrEqual(2);

    const dossier = getGraphDossier(page);
    let inspectedDashedEdges = 0;
    for (let i = 0; i < totalEdges; i++) {
      const edgeGroup = edgeGroups.nth(i);
      const vis = await readEdgeVisualState(edgeGroup);
      if (vis.isDashed) {
        await edgeGroup.click();
        await assertZeroGraphApprovalButtons(page);
        await expect(dossier).toBeVisible();
        await expect(dossier).toContainText(/Tension|Hypothesis|张力|假设/i);
        await expect(dossier).toContainText(/Supporting Evidence|证据/i);
        inspectedDashedEdges += 1;
      }
    }
    expect(inspectedDashedEdges).toBeGreaterThanOrEqual(1);

    // 5. Merge archive room aliases via Sidekick natural language
    const preMergeExport = await api.exportProject(projectId);
    const activeNodes = preMergeExport.knowledgeGraph.canonicalNodes.filter(
      (n) => n.mergedIntoId === null,
    );
    expect(activeNodes.length).toBeGreaterThanOrEqual(2);

    await sendSidekickPromptViaUi(
      page,
      `Merge duplicate archive room entity "${activeNodes[0].canonicalName}" (${activeNodes[0].id}) into "${activeNodes[1].canonicalName}" (${activeNodes[1].id})`,
    );

    await expect
      .poll(
        async () => {
          const exp = await api.exportProject(projectId);
          return exp.knowledgeGraph.overrides.some(
            (ov) => ov.overrideKind === 'merge_node' && ov.active,
          );
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    // 6. Synthesize `contradictions` v1 -> v2 & export traced Markdown
    await api.streamSidekick(projectId, {
      prompt: 'Synthesize a contradictions deliverable contrasting HVAC 45% RH logs with folio cockling',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'contradictions',
      },
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await selectStageTab(page, 'studio');

    await sendSidekickPromptViaUi(
      page,
      'Rewrite section 2 of the contradictions deliverable to highlight nocturnal dehumidifier relay cycling',
    );

    let v2Id = '';
    await expect
      .poll(
        async () => {
          const { artifacts } = await api.listArtifacts(projectId);
          const v2 = artifacts.find((a) => (a.versionNo ?? 0) >= 2);
          if (v2?.id) v2Id = v2.id;
          return Boolean(v2);
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    const dl = await triggerMarkdownDownloadViaUi(page);
    expect(dl.markdown).toContain('# ');
    const mdRes = await api.downloadArtifactMarkdown(projectId, v2Id);
    expect(mdRes.markdown).toMatch(/Verified KG Trace|Grounded/i);
  });

  test('[T4-09] Community Microgrid Outage Triage (Zero-Model Onboarding Journey): unconfigured boot, Clause 6 agy warning, outside-click non-collapse guard, HTTP 428 PDF upload, test & bind 4 slots in SidekickModelSetupCard, retry PDF+WAV, induce lenses & draft framework brief', async ({
    page,
    spawnIsolatedServer,
    mockLlm,
  }) => {
    // 1. Boot completely unconfigured server (zero ambient API keys, zero pre-bound providers)
    const zeroServer = await spawnIsolatedServer();
    const initialHealth = await zeroServer.api.getHealth();
    expect(initialHealth.ok).toBe(true);
    expect(initialHealth.modelConfigured).toBe(false);

    const initialModelStatus = await zeroServer.api.getModelStatus();
    expect(initialModelStatus.configured).toBe(false);
    expect(initialModelStatus.allSlotsConfigured).toBe(false);
    expect(initialModelStatus.complianceNotice.prohibitedChannelWarning).toMatch(
      /agy|oauth|google one/i,
    );

    // 2. Open browser & verify SidekickModelSetupCard auto-opens with Clause 6 `agy` warning & all 4 slots
    await page.goto(zeroServer.origin, { waitUntil: 'domcontentloaded' });
    await assertZeroTopNavSettingsClutter(page);

    const setup = getModelSetupCardLocators(page);
    if (!(await setup.googleComplianceWarning.first().isVisible().catch(() => false))) {
      await ensureSidekickThreadOpen(page);
    }
    await expect(setup.googleComplianceWarning.first()).toBeVisible();
    await expect(setup.googleCompliantAlternatives.first()).toBeVisible();
    await expect(setup.slotMultimodal.first()).toBeVisible();
    await expect(setup.slotFastExtract.first()).toBeVisible();
    await expect(setup.slotDeepReasoning.first()).toBeVisible();
    await expect(setup.slotEmbedding.first()).toBeVisible();

    // 3. Outside-click non-collapse guard while typing inside SidekickModelSetupCard
    if (await setup.openAiChannelOption.isVisible().catch(() => false)) {
      await setup.openAiChannelOption.click();
    }
    await expect(setup.baseUrlInput).toBeVisible();
    await setup.baseUrlInput.fill(mockLlm.baseUrl);
    if (await setup.apiKeyInput.isVisible().catch(() => false)) {
      await setup.apiKeyInput.fill('sk-microgrid-zero-boot-9941');
    }

    // Click outside Sidekick dock on #main-stage h1 and assert card does NOT collapse or lose input!
    await page.locator('#main-stage h1').first().click({ force: true });
    await expect(setup.baseUrlInput).toBeVisible();
    await expect(setup.baseUrlInput).toHaveValue(mockLlm.baseUrl);

    // 4. Create blank Microgrid project & attempt PDF upload -> must receive HTTP 428 MODEL_NOT_CONFIGURED
    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      zeroServer.api,
      'Community Microgrid Outage Triage',
    );

    const microgridPdf = createPdfFixture({
      filename: 'Microgrid_Feeder_Trip_Log.pdf',
      title: 'Islanded Community Microgrid Inverter & Feeder Trip Log',
      paragraphs: [
        'Event 21:40: Feeder #F-04 auto-recloser logged normal reconnect while Battery Inverter #R-04 tripped.',
        'Table 1: Inverter #R-04 | SCADA Status: Online | Field Voltage: 0V blackout.',
      ],
    });
    const substationWav = createWavFixture({
      filename: 'Substation_Relay_Trip_12s.wav',
      durationSec: 12,
    });

    const unconfiguredUploadStatus = await uploadFileViaModal(page, microgridPdf, {
      title: 'Microgrid Feeder Trip Log PDF',
    });
    expect(unconfiguredUploadStatus).toBe(428);
    await closeAddSourceModalIfOpen(page);

    const wsAfter428 = (await zeroServer.api.getWorkspace(projectId)).workspace;
    expect(wsAfter428.sources).toHaveLength(0);

    // 5. Test & bind mockLlm.baseUrl across all 4 slots in SidekickModelSetupCard
    if (!(await setup.baseUrlInput.isVisible().catch(() => false))) {
      await ensureSidekickThreadOpen(page);
      if (!(await setup.baseUrlInput.isVisible().catch(() => false))) {
        await sendSidekickPromptViaUi(page, '配置模型 / Configure model setup');
      }
      if (await setup.openAiChannelOption.isVisible().catch(() => false)) {
        await setup.openAiChannelOption.click();
      }
    }

    await setup.baseUrlInput.fill(mockLlm.baseUrl);
    if (await setup.apiKeyInput.isVisible().catch(() => false)) {
      await setup.apiKeyInput.fill('sk-microgrid-zero-boot-9941');
    }
    if (await setup.modelIdInput.isVisible().catch(() => false)) {
      await setup.modelIdInput.fill('mock-fast-v1');
    }

    const testRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/models/test') && res.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await setup.testConnectionBtn.click();
    const testResp = await testRespPromise;
    expect(testResp.status()).toBe(200);
    const testJson = (await testResp.json()) as { ok: boolean };
    expect(testJson.ok).toBe(true);

    const saveRespPromise = page.waitForResponse(
      (res) =>
        (res.url().includes('/api/models/providers') ||
          res.url().includes('/api/models/bindings')) &&
        res.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await setup.saveConfigBtn.click();
    expect((await saveRespPromise).status()).toBeLessThan(300);

    // Verify encrypted provider persisted without plaintext key leak, and ensure all 4 capability slots are bound
    let statusAfterUiSave = await zeroServer.api.getModelStatus();
    expect(statusAfterUiSave.providers.length).toBeGreaterThanOrEqual(1);
    const savedProvider = statusAfterUiSave.providers[statusAfterUiSave.providers.length - 1];
    expect(savedProvider.hasApiKey).toBe(true);
    expect(savedProvider.maskedApiKey).not.toContain('sk-microgrid-zero-boot-9941');

    if (!statusAfterUiSave.allSlotsConfigured) {
      statusAfterUiSave = await zeroServer.api.updateBindings({
        bindings: [
          {
            slot: 'multimodal_ingest',
            providerId: savedProvider.id,
            modelId: 'mock-multimodal-v1',
          },
          {
            slot: 'fast_extract',
            providerId: savedProvider.id,
            modelId: 'mock-fast-v1',
          },
          {
            slot: 'deep_reasoning',
            providerId: savedProvider.id,
            modelId: 'mock-deep-v1',
          },
          {
            slot: 'embedding',
            providerId: savedProvider.id,
            modelId: 'mock-embed-768',
          },
        ],
      });
    }
    expect(statusAfterUiSave.allSlotsConfigured).toBe(true);

    // 6. Retry PDF + WAV upload -> now succeeds with HTTP 200 -> induce lenses & draft `framework` brief!
    expect(
      await uploadFileViaModal(page, microgridPdf, {
        title: 'Microgrid Feeder Trip Log PDF',
      }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

    expect(
      await uploadFileViaModal(page, substationWav, {
        title: 'Substation Relay Trip WAV',
      }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

    await induceThreeLensesFromStage02Ui(page, zeroServer.api, projectId, 2);

    await selectStageTab(page, 'studio');
    await sendSidekickPromptViaUi(
      page,
      'Synthesize a community microgrid outage triage framework brief from the verified graph',
    );

    await expect
      .poll(
        async () => (await zeroServer.api.listArtifacts(projectId)).artifacts.length,
        { timeout: 20_000 },
      )
      .toBeGreaterThanOrEqual(1);
  });

  test('[T4-10] Lithium Battery Pack Thermal Runaway Post-Mortem (Hybrid Codex CLI + OpenAI Workflow): mockCodex on fast_extract & deep_reasoning + mockLlm on multimodal_ingest & embedding, upload PDF+WAV+PNG, codex exec lenses/audit/curation/brief', async ({
    page,
    spawnIsolatedServer,
    mockLlm,
    mockCodex,
  }) => {
    mockCodex.setState({ installed: true, loggedIn: true, authMode: 'chatgpt' });
    mockCodex.clearInvocations();
    mockLlm.clearRequests();

    const hybridServer = await spawnIsolatedServer({ mockCodex });

    // 1. Verify Codex CLI probe & bind hybrid 4-slot routing
    const codexStatus = await hybridServer.api.getCodexStatus();
    expect(codexStatus.installed).toBe(true);
    expect(codexStatus.loggedIn).toBe(true);
    expect(codexStatus.eligibleSlots).toContain('fast_extract');
    expect(codexStatus.eligibleSlots).toContain('deep_reasoning');
    expect(codexStatus.eligibleSlots).not.toContain('multimodal_ingest');
    expect(codexStatus.eligibleSlots).not.toContain('embedding');

    const afterOpenAi = await hybridServer.api.upsertProvider({
      kind: 'openai_compatible',
      label: 'Mock Multimodal & Embedding Endpoint',
      baseUrl: mockLlm.baseUrl,
      apiKey: 'sk-hybrid-multimodal-3310',
      defaultModel: 'mock-multimodal-v1',
      enabled: true,
    });
    const openAiProv = afterOpenAi.providers.find(
      (p) => p.kind === 'openai_compatible',
    )!;
    expect(openAiProv).toBeDefined();

    const afterCodex = await hybridServer.api.upsertProvider({
      kind: 'codex_cli',
      label: 'Official Local Codex CLI Session',
      defaultModel: 'gpt-5-codex',
      enabled: true,
    });
    const codexProv = afterCodex.providers.find((p) => p.kind === 'codex_cli')!;
    expect(codexProv).toBeDefined();

    const hybridStatus = await hybridServer.api.updateBindings({
      bindings: [
        {
          slot: 'multimodal_ingest',
          providerId: openAiProv.id,
          modelId: 'mock-multimodal-v1',
        },
        {
          slot: 'embedding',
          providerId: openAiProv.id,
          modelId: 'mock-embed-768',
        },
        {
          slot: 'fast_extract',
          providerId: codexProv.id,
          modelId: 'codex-mini-latest',
        },
        {
          slot: 'deep_reasoning',
          providerId: codexProv.id,
          modelId: 'gpt-5-codex',
        },
      ],
    });
    expect(hybridStatus.allSlotsConfigured).toBe(true);
    expect(hybridStatus.slots.fast_extract.providerKind).toBe('codex_cli');
    expect(hybridStatus.slots.deep_reasoning.providerKind).toBe('codex_cli');
    expect(hybridStatus.slots.multimodal_ingest.providerKind).toBe('openai_compatible');
    expect(hybridStatus.slots.embedding.providerKind).toBe('openai_compatible');

    // 2. Open browser, create Lithium Battery Post-Mortem project & upload PDF + WAV + PNG
    await page.goto(hybridServer.origin, { waitUntil: 'domcontentloaded' });
    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      hybridServer.api,
      'Lithium Battery Pack Thermal Runaway Post-Mortem',
    );

    const chamberPdf = createPdfFixture({
      filename: 'Thermal_Chamber_Cycling_Log_Pack07.pdf',
      title: 'Pack #07 Abuse Chamber Calorimetry & BMS Cutoff Log',
      paragraphs: [
        'BMS Log: Contactor #R-04 reported clean isolation at 142C cell skin threshold.',
        'Table 1: Module M3 | BMS Relay State: Open | Post-Test Busbar Weld: Fused closed.',
      ],
    });
    const ventWav = createWavFixture({
      filename: 'Cell_Vent_Valve_Acoustic_12s.wav',
      durationSec: 12,
    });
    const teardownPng = createPngFixture({
      filename: 'Separator_Melt_Teardown_Photo.png',
    });

    expect(
      await uploadFileViaModal(page, chamberPdf, { title: 'Chamber Calorimetry PDF' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, ventWav, { title: 'Cell Vent Acoustic WAV' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, teardownPng, { title: 'Module Teardown PNG' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

    // Verify multimodal_ingest & embedding hit mockLlm HTTP while Curate-First invoked 0 codex execs!
    const httpReqsStage1 = mockLlm.getRequests();
    expect(httpReqsStage1.some((r) => r.kind === 'chat_completions')).toBe(true);
    expect(httpReqsStage1.some((r) => r.kind === 'embeddings')).toBe(true);
    expect(
      mockCodex.getInvocations().filter((inv) => inv.subcommand === 'exec'),
    ).toHaveLength(0);

    // 3. Induce lenses & run epistemic audit via `codex exec`
    await induceThreeLensesFromStage02Ui(page, hybridServer.api, projectId, 3);

    await selectStageTab(page, 'studio');
    await sendSidekickPromptViaUi(
      page,
      'Run epistemic audit to infer tension and evidence gap between BMS contactor log and fused busbar teardown',
    );

    // 4. Curate graph & synthesize post-mortem brief via `codex exec`
    const wsBeforeCurate = (await hybridServer.api.getWorkspace(projectId)).workspace;
    const firstNode = (wsBeforeCurate.canonicalNodes ?? [])[0];
    expect(firstNode).toBeDefined();

    await sendSidekickPromptViaUi(
      page,
      `Rename node "${firstNode.canonicalName}" (${firstNode.id}) to "Pack #07 Fused Main Contactor"`,
    );

    await sendSidekickPromptViaUi(
      page,
      'Synthesize a thermal runaway post-mortem framework brief grounded in the battery teardown graph',
    );

    await expect
      .poll(
        async () => (await hybridServer.api.listArtifacts(projectId)).artifacts.length,
        { timeout: 20_000 },
      )
      .toBeGreaterThanOrEqual(1);

    const codexExecCalls = mockCodex
      .getInvocations()
      .filter((inv) => inv.subcommand === 'exec');
    expect(codexExecCalls.length).toBeGreaterThanOrEqual(4);
    for (const call of codexExecCalls) {
      expect(call.schemaPath).toBeTruthy();
    }
  });

  test('[T4-11] Case #04 East Alley Full Investigator Walkthrough: seeded Case #04, 0 settings icons, SRC-03 fallback timer with 0 pageerrors, PRESET-IMG-RELAY & PRESET-PDF-SENSOR ingestion, 3-lens switch, REL-06 curation, and Framework v2 iteration', async ({
    page,
    appServer,
    api,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.goto(appServer.origin, { waitUntil: 'domcontentloaded' });
    await assertZeroTopNavSettingsClutter(page);

    // 1. Verify Case #04 seeded baseline & play blobless SRC-03 (`SLC-06` [15,29]s) fallback timer with 0 pageerrors
    const initialBoot = await api.getBootstrap();
    expect(initialBoot.activeProjectId).toBe(CASE_04_EXPECTED.projectId);
    expect(initialBoot.workspace.slices).toHaveLength(CASE_04_EXPECTED.counts.slices);

    const slc06Card = await expandSliceCard(page, 'SLC-06');
    const seedAudioPlayBtn = getSliceMediaPlayButton(slc06Card, 'audio');
    await expect(seedAudioPlayBtn).toBeVisible();
    await seedAudioPlayBtn.click();
    await expect(slc06Card).toContainText(/00:1[567]\s*\/\s*00:29/);
    await page.waitForTimeout(1150);
    await expect(slc06Card).toContainText(/00:1[678]\s*\/\s*00:29/);
    await seedAudioPlayBtn.click();
    expect(pageErrors).toEqual([]);

    // 2. Ingest PRESET-IMG-RELAY (`SRC-06`) & PRESET-PDF-SENSOR (`SRC-07`) via AddSourceModal
    const preset1Promise = page.waitForResponse(
      (res) => res.url().includes('/sources/preset') && res.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await addCase04PresetViaModal(page, 'R-04 Cabinet Inspection Photo');
    expect((await preset1Promise).status()).toBe(200);
    await closeAddSourceModalIfOpen(page);

    const preset2Promise = page.waitForResponse(
      (res) => res.url().includes('/sources/preset') && res.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await addCase04PresetViaModal(page, 'Pedestrian Footfall Counter PDF');
    expect((await preset2Promise).status()).toBe(200);
    await closeAddSourceModalIfOpen(page);

    const wsAfterPresets = (await api.getWorkspace(CASE_04_EXPECTED.projectId)).workspace;
    expect(wsAfterPresets.sources.filter((s) => !s.isStagedPreset)).toHaveLength(7);
    expect(wsAfterPresets.slices).toHaveLength(14);

    // 3. Stage 02: Switch across Socio-Technical, Safety & Perception, and Maintenance Chain lenses
    await selectStageTab(page, 'ontology');
    const lensGroup = getOntologyLensGroup(page);

    for (const labelPattern of [
      /Safety\s*&\s*Perception/i,
      /Maintenance\s*Chain/i,
      /Socio-Technical/i,
    ]) {
      const pill = lensGroup.getByRole('button', { name: labelPattern });
      await expect(pill).toBeVisible();
      const switchRespPromise = page.waitForResponse(
        (res) =>
          res.url().includes('/ontology/lens') && res.request().method() === 'POST',
        { timeout: 15_000 },
      );
      await pill.click();
      const switchResp = await switchRespPromise;
      expect(switchResp.status()).toBe(200);
      const body = (await switchResp.json()) as SwitchLensResponse;
      expect(body.elapsedMs).toBeLessThan(10);
      await expect(pill).toHaveAttribute('aria-pressed', 'true');
    }

    // 4. Stage 03: Verify FIXED_COORDS, 0 approval buttons, & curate `REL-06` via Sidekick
    await selectStageTab(page, 'studio');
    await assertZeroGraphApprovalButtons(page);

    const linCoords = await readSvgNodeCoords(getGraphNodeByName(page, 'Resident Lin'));
    expect(Math.abs(linCoords.x - 150)).toBeLessThanOrEqual(2);
    expect(Math.abs(linCoords.y - 100)).toBeLessThanOrEqual(2);

    const relayCoords = await readSvgNodeCoords(
      getGraphNodeByName(page, 'Wall Relay Cabinet R-04'),
    );
    expect(Math.abs(relayCoords.x - 470)).toBeLessThanOrEqual(2);
    expect(Math.abs(relayCoords.y - 430)).toBeLessThanOrEqual(2);

    await sendSidekickPromptViaUi(
      page,
      'Promote edge REL-06 and mark as observed fact confirmed by R-04 Cabinet Inspection Photo oxidation evidence',
    );

    await expect
      .poll(
        async () => {
          const ws = (await api.getWorkspace(CASE_04_EXPECTED.projectId)).workspace;
          return ws.relations.find((r) => r.id === 'REL-06')?.edgeNature;
        },
        { timeout: 20_000 },
      )
      .toBe('observed');

    // 5. Iterate `Nighttime Mobility Research Framework` (`ART-CASE04-V1`) to `v2`
    await sendSidekickPromptViaUi(
      page,
      'Rewrite section 2 of the Nighttime Mobility Research Framework to integrate South Street +48% footfall counter evidence and confirmed R-04 dusk contactor oxidation',
    );

    await expect
      .poll(
        async () => {
          const { artifacts } = await api.listArtifacts(CASE_04_EXPECTED.projectId);
          const v2 = artifacts.find((a) => (a.versionNo ?? 0) >= 2);
          return v2
            ? {
                hasV2: true,
                parentMatchesSeed: v2.parentArtifactId === 'ART-CASE04-V1',
              }
            : { hasV2: false, parentMatchesSeed: false };
        },
        { timeout: 20_000 },
      )
      .toEqual({ hasV2: true, parentMatchesSeed: true });

    await ensureSidekickThreadOpen(page);
    await expect(getSidekickDock(page)).toContainText(/v2|version\s*2|第\s*2\s*版/i);
    expect(pageErrors).toEqual([]);
  });

  test('[T4-12] Multi-Site Comparative Research Workspace Isolation: full upload + lens induction + graph curation in Project B via TopNav, switch back to Case #04 Project A verifying 100% untouched state, switch back to Project B, and export both JSON bundles', async ({
    page,
    appServer,
    api,
  }) => {
    await page.goto(appServer.origin, { waitUntil: 'domcontentloaded' });

    // 1. Snapshot Project A (Case #04) untouched baseline
    const case04Before = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(case04Before.sources.filter((s) => !s.isStagedPreset)).toHaveLength(5);
    expect(case04Before.slices).toHaveLength(11);
    expect(case04Before.knowledgeGraph.canonicalNodes).toHaveLength(7);
    expect(case04Before.knowledgeGraph.relations).toHaveLength(6);
    expect(case04Before.knowledgeGraph.overrides).toHaveLength(0);

    // 2. Create Project B via TopNav capsule & run full upload + lens induction + graph curation
    const { projectId: projectBId, projectTitle: projectBTitle } =
      await createAndActivateBlankProjectInUi(
        page,
        api,
        'Substation Transformer Dissolved-Gas Study',
      );
    expect(projectBId).not.toBe(CASE_04_EXPECTED.projectId);

    const dgaPdf = createPdfFixture({
      filename: 'Transformer_T09_DGA_Chromatograph.pdf',
      title: 'Substation Bay T-09 Dissolved Acetylene & Hydrogen Report',
    });
    const bushingWav = createWavFixture({
      filename: 'Transformer_Bushing_Corona_12s.wav',
      durationSec: 12,
    });

    expect(await uploadFileViaModal(page, dgaPdf, { title: 'Bay T-09 DGA PDF' })).toBe(200);
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, bushingWav, { title: 'Bushing Corona WAV' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

    await induceThreeLensesFromStage02Ui(page, api, projectBId, 2);

    await selectStageTab(page, 'studio');
    const wsB = (await api.getWorkspace(projectBId)).workspace;
    const nodeB0 = (wsB.canonicalNodes ?? [])[0];
    expect(nodeB0).toBeDefined();

    const isolatedNodeName = 'Substation Bay T-09 Main Transformer';
    await sendSidekickPromptViaUi(
      page,
      `Rename node "${nodeB0.canonicalName}" (${nodeB0.id}) to "${isolatedNodeName}"`,
    );

    await expect
      .poll(
        async () => {
          const w = (await api.getWorkspace(projectBId)).workspace;
          return (w.canonicalNodes ?? []).some((n) => n.canonicalName === isolatedNodeName);
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    // 3. Switch back to Case #04 Project A via TopNav capsule -> verify 100% untouched Case #04!
    await switchProjectViaUi(page, 'Case #04');
    await expect
      .poll(async () => (await api.listProjects()).activeProjectId, { timeout: 15_000 })
      .toBe(CASE_04_EXPECTED.projectId);

    await selectStageTab(page, 'studio');
    await expect(getGraphCanvasSvg(page)).toContainText('Resident Lin');
    await expect(getGraphCanvasSvg(page)).not.toContainText(isolatedNodeName);

    const case04Check = await api.exportProject(CASE_04_EXPECTED.projectId);
    expect(case04Check.sources.filter((s) => !s.isStagedPreset)).toHaveLength(5);
    expect(case04Check.slices).toHaveLength(11);
    expect(case04Check.knowledgeGraph.canonicalNodes).toHaveLength(7);
    expect(case04Check.knowledgeGraph.relations).toHaveLength(6);
    expect(case04Check.knowledgeGraph.overrides).toHaveLength(0);

    // Export Project A JSON bundle via TopNav
    const exportA = await exportProjectJsonViaUi(page);
    expect(exportA.bundle.formatVersion).toBe('fieldnotes-project-export-v1');
    expect(exportA.bundle.project.id).toBe(CASE_04_EXPECTED.projectId);

    // 4. Switch back to Project B via TopNav capsule -> verify 100% preserved Project B state & export JSON!
    await switchProjectViaUi(page, projectBTitle);
    await expect
      .poll(async () => (await api.listProjects()).activeProjectId, { timeout: 15_000 })
      .toBe(projectBId);

    await selectStageTab(page, 'studio');
    await expect(getGraphCanvasSvg(page)).toContainText(isolatedNodeName);
    await expect(getGraphCanvasSvg(page)).not.toContainText('Resident Lin');

    const exportB = await exportProjectJsonViaUi(page);
    expect(exportB.bundle.formatVersion).toBe('fieldnotes-project-export-v1');
    expect(exportB.bundle.project.id).toBe(projectBId);
    expect(exportB.bundle.sources).toHaveLength(2);
    expect(
      exportB.bundle.knowledgeGraph.canonicalNodes.some(
        (n) => n.canonicalName === isolatedNodeName,
      ),
    ).toBe(true);
    expect(exportB.bundle.knowledgeGraph.overrides.length).toBeGreaterThanOrEqual(1);
  });

  test('[T4-13] Archaeological Stratigraphy & Radiocarbon Contradiction Dossier: trench BBox PNG + lab PDF + field diary note, cross-modal entity co-reference check, Stage 03 legend Tension highlight filter, and custom v1->v2 with hallucination validator active', async ({
    page,
    appServer,
    api,
    mockLlm,
  }) => {
    await page.goto(appServer.origin, { waitUntil: 'domcontentloaded' });
    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      api,
      'Archaeological Stratigraphy & Radiocarbon Dossier',
    );

    // 1. Upload Trench BBox PNG + AMS Radiocarbon Lab PDF + Paste Excavator Field Diary Note
    const trenchPng = createPngFixture({
      filename: 'Trench_IV_Stratum3_Hearth_BBox.png',
      highlights: [
        { x: 22, y: 20, w: 34, h: 32, r: 217, g: 119, b: 6 },
        { x: 58, y: 50, w: 26, h: 28, r: 124, g: 58, b: 237 },
      ],
    });
    const radiocarbonPdf = createPdfFixture({
      filename: 'AMS_Radiocarbon_Sample_RC04.pdf',
      title: 'AMS C-14 Calibration Certificate · Trench IV Stratum 3',
      paragraphs: [
        'Lab Certificate: Charcoal Sample #WO-612 from Locus R-04 calibrated to 1180-1240 CE.',
        'Table 1: Locus R-04 | Ceramic Typology: Early Bronze | AMS C-14 Date: 1210 CE intrusive pit.',
      ],
    });

    expect(
      await uploadFileViaModal(page, trenchPng, { title: 'Trench IV Stratum 3 BBox PNG' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, radiocarbonPdf, {
        title: 'AMS Radiocarbon Lab Report PDF',
      }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

    const diaryRespPromise = page.waitForResponse(
      (res) => res.url().includes('/sources/note') && res.request().method() === 'POST',
      { timeout: 20_000 },
    );
    await pasteNoteViaModal(page, {
      title: 'Excavator Trench IV Field Diary',
      modality: 'document',
      content:
        'Field Entry Day 9: Wall Relay Cabinet R-04 / Locus R-04 hearth seal appeared intact in profile photo, yet rodent burrow disturbed charcoal pocket.',
    });
    expect((await diaryRespPromise).status()).toBeLessThan(300);
    await closeAddSourceModalIfOpen(page);

    // 2. Induce lenses & verify cross-modal entity co-reference resolution into CanonicalNode
    await induceThreeLensesFromStage02Ui(page, api, projectId, 3);

    const kgExport = await api.exportProject(projectId);
    const activeCanonicalNodes = kgExport.knowledgeGraph.canonicalNodes.filter(
      (n) => n.mergedIntoId === null,
    );
    expect(activeCanonicalNodes.length).toBeGreaterThanOrEqual(2);

    // Canonical names must be deduplicated (co-referenced aliases merged rather than duplicated)
    const lowerNames = activeCanonicalNodes.map((n) => n.canonicalName.trim().toLowerCase());
    expect(new Set(lowerNames).size).toBe(lowerNames.length);
    expect(
      activeCanonicalNodes.some((n) => n.aliases && n.aliases.length >= 1),
    ).toBe(true);

    // 3. Stage 03 legend `"Tension"` highlight filter check (dims observed edges to ~0.14)
    await selectStageTab(page, 'studio');
    const legendGroup = page.getByRole('group', {
      name: 'Graph visual highlight legend',
    });
    await expect(legendGroup).toBeVisible();

    const tensionLegendBtn = legendGroup.getByRole('button', { name: /^Tension$/i });
    await expect(tensionLegendBtn).toBeVisible();
    await tensionLegendBtn.click();
    await expect(tensionLegendBtn).toHaveAttribute('aria-pressed', 'true');

    const edgeGroups = getGraphEdgeGroups(page);
    const edgeCnt = await edgeGroups.count();
    expect(edgeCnt).toBeGreaterThanOrEqual(2);

    let sawDimmedObserved = false;
    let sawHighlightedTension = false;
    for (let i = 0; i < edgeCnt; i++) {
      const vis = await readEdgeVisualState(edgeGroups.nth(i));
      const numOpacity = Number(vis.opacity);
      if (vis.isSolid) {
        expect(numOpacity).toBeLessThan(0.35);
        sawDimmedObserved = true;
      }
      if (vis.isDashed) {
        expect(numOpacity).toBeGreaterThanOrEqual(0.8);
        sawHighlightedTension = true;
      }
    }
    expect(sawDimmedObserved).toBe(true);
    expect(sawHighlightedTension).toBe(true);

    // Toggle legend filter off
    await tensionLegendBtn.click();

    // 4. Custom deliverable v1 -> v2 with `injectHallucinatedCitations: true` active!
    mockLlm.setMode({ injectHallucinatedCitations: true });
    try {
      await api.streamSidekick(projectId, {
        prompt:
          'Synthesize a custom stratigraphic contradiction memo comparing ceramic typology against AMS C-14 dates',
        stage: 'studio',
        explicitAction: {
          kind: 'synthesize_artifact',
          artifactKind: 'custom',
        },
      });
      await page.reload({ waitUntil: 'domcontentloaded' });
      await selectStageTab(page, 'studio');

      await sendSidekickPromptViaUi(
        page,
        'Rewrite section 2 of the custom deliverable to isolate bioturbation charcoal intrusion evidence',
      );

      await expect
        .poll(
          async () => {
            const { artifacts } = await api.listArtifacts(projectId);
            return artifacts.filter((a) => (a.versionNo ?? 0) >= 1).length;
          },
          { timeout: 20_000 },
        )
        .toBeGreaterThanOrEqual(2);

      const { artifacts } = await api.listArtifacts(projectId);
      const validNodeSet = new Set(
        activeCanonicalNodes.map((n) => n.id),
      );
      const validEdgeSet = new Set(
        kgExport.knowledgeGraph.relations.map((r) => r.id),
      );

      for (const art of artifacts) {
        for (const sec of art.sections) {
          expect(sec.citedNodeIds).not.toContain('node-hallucinated-999');
          expect(sec.citedEdgeIds).not.toContain('REL-HALLUCINATED-999');
          for (const nid of sec.citedNodeIds) {
            expect(validNodeSet.has(nid)).toBe(true);
          }
          for (const eid of sec.citedEdgeIds) {
            expect(validEdgeSet.has(eid)).toBe(true);
          }
        }
      }

      await ensureSidekickThreadOpen(page);
      await expect(getSidekickDock(page)).not.toContainText('node-hallucinated-999');
      await expect(getSidekickDock(page)).not.toContainText('REL-HALLUCINATED-999');
    } finally {
      mockLlm.setMode({ injectHallucinatedCitations: false });
    }
  });

  test('[T4-14] Emergency Dispatch Alarm Fatigue & Restart Continuity Study: upload 911 PDF + alarm WAV + clip MP4, induce lenses, apply natural-language overrides, draft v2 deliverable, server.restart(), reload browser & verify WAV 206 Range, graph overrides, and v2 deliverable persist seamlessly', async ({
    page,
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const persistentServer = await spawnIsolatedServer({
      preconfigureMockLlm: mockLlm,
    });

    await page.goto(persistentServer.origin, { waitUntil: 'domcontentloaded' });
    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      persistentServer.api,
      'Emergency Dispatch Alarm Fatigue Study',
    );

    // 1. Upload Console Alarm WAV + 911 Incident Log PDF + Dispatch Floor Clip MP4
    const consoleAlarmWav = createWavFixture({
      filename: 'CAD_Console_Alarm_Cascade_12s.wav',
      durationSec: 12,
      baseFreqHz: 520,
    });
    const log911Pdf = createPdfFixture({
      filename: '911_CAD_Alarm_Acknowledge_Log.pdf',
      title: 'Metro 911 CAD Console Alarm Acknowledgement Audit',
      paragraphs: [
        'CAD Audit: Console #R-04 logged 142 non-critical buzzer alerts silenced within 2.1s.',
        'Table 1: Console #R-04 | Policy Status: Compliant | High-Priority Hold Tone: Masked.',
      ],
    });
    const floorClipMp4 = createMp4Fixture({
      filename: 'Dispatch_Floor_ShiftChange_12s.mp4',
      durationSec: 12,
    });

    expect(
      await uploadFileViaModal(page, consoleAlarmWav, { title: 'Console Alarm Cascade WAV' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, log911Pdf, { title: '911 CAD Log PDF' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, floorClipMp4, { title: 'Dispatch Floor MP4' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

    // 2. Induce 3 lenses on Stage 02
    await induceThreeLensesFromStage02Ui(page, persistentServer.api, projectId, 3);

    // 3. Apply natural-language governance overrides on Stage 03
    await selectStageTab(page, 'studio');
    const preOverrideWs = (await persistentServer.api.getWorkspace(projectId)).workspace;
    const nodeToLock = (preOverrideWs.canonicalNodes ?? [])[0];
    expect(nodeToLock).toBeDefined();

    const persistedCustomNodeName = 'CAD Console Alpha-04 Primary Desk';
    await sendSidekickPromptViaUi(
      page,
      `Rename node "${nodeToLock.canonicalName}" (${nodeToLock.id}) to "${persistedCustomNodeName}"`,
    );

    await expect
      .poll(
        async () => {
          const w = (await persistentServer.api.getWorkspace(projectId)).workspace;
          return (w.canonicalNodes ?? []).some(
            (n) => n.canonicalName === persistedCustomNodeName,
          );
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    // 4. Draft v1 deliverable & refine section 2 to v2 deliverable
    await sendSidekickPromptViaUi(
      page,
      'Synthesize an emergency dispatch alarm fatigue framework brief from the curated graph',
    );
    await expect
      .poll(
        async () => (await persistentServer.api.listArtifacts(projectId)).artifacts.length,
        { timeout: 20_000 },
      )
      .toBeGreaterThanOrEqual(1);

    await sendSidekickPromptViaUi(
      page,
      'Rewrite section 2 of the brief to detail acoustic masking between low-priority buzzers and high-priority hold tones',
    );

    let persistedV2Id = '';
    await expect
      .poll(
        async () => {
          const { artifacts } = await persistentServer.api.listArtifacts(projectId);
          const v2 = artifacts.find((a) => (a.versionNo ?? 0) >= 2);
          if (v2?.id) persistedV2Id = v2.id;
          return Boolean(v2);
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    // 5. Restart the Fieldnotes server process (new OS process & port over same on-disk PGlite + blobsDir + masterKey)
    const pidBeforeRestart = persistentServer.pid;
    await persistentServer.restart();
    expect(persistentServer.pid).not.toBe(pidBeforeRestart);

    // Navigate to restarted server origin and perform full browser reload
    await page.goto(persistentServer.origin, { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await assertZeroTopNavSettingsClutter(page);

    // 6. Verify encrypted model bindings, WAV 206 Range playback, graph overrides, and v2 deliverable all persist!
    const statusAfterRestart = await persistentServer.api.getModelStatus();
    expect(statusAfterRestart.allSlotsConfigured).toBe(true);

    const bootAfterRestart = await persistentServer.api.getBootstrap();
    expect(bootAfterRestart.activeProjectId).toBe(projectId);
    expect(bootAfterRestart.workspace.sources).toHaveLength(3);

    const wavSrcAfter = bootAfterRestart.workspace.sources.find(
      (s) => s.modality === 'audio',
    );
    expect(wavSrcAfter?.hasBlob).toBe(true);
    const wavSliceAfter = bootAfterRestart.workspace.slices.find(
      (s) => s.sourceId === wavSrcAfter!.id && Array.isArray(s.audioRangeSec),
    );
    expect(wavSliceAfter).toBeDefined();

    await selectStageTab(page, 'sources');
    const postRestartRangeStatuses: number[] = [];
    const onPostRestartMedia = (res: Response): void => {
      if (
        (res.url().includes('/media') || res.url().includes('/blobs/')) &&
        res.request().headers()['range']?.startsWith('bytes=')
      ) {
        postRestartRangeStatuses.push(res.status());
      }
    };
    page.on('response', onPostRestartMedia);
    try {
      const wavCardAfter = await expandSliceCard(page, wavSliceAfter!.id);
      const playAfterBtn = getSliceMediaPlayButton(wavCardAfter, 'audio');
      await playAfterBtn.click();
      await expect
        .poll(() => postRestartRangeStatuses.includes(206), { timeout: 15_000 })
        .toBe(true);
    } finally {
      page.off('response', onPostRestartMedia);
    }

    await selectStageTab(page, 'studio');
    await expect(getGraphCanvasSvg(page)).toContainText(persistedCustomNodeName);

    const exportAfterRestart = await persistentServer.api.exportProject(projectId);
    expect(
      exportAfterRestart.knowledgeGraph.overrides.some(
        (ov) => ov.overrideKind === 'rename_node' && ov.active,
      ),
    ).toBe(true);
    expect(
      exportAfterRestart.artifacts.some(
        (a) => a.id === persistedV2Id && (a.versionNo ?? 0) >= 2,
      ),
    ).toBe(true);

    await ensureSidekickThreadOpen(page);
    await expect(getSidekickDock(page)).toContainText(/v2|version\s*2|第\s*2\s*版/i);
    const postRestartMd = await triggerMarkdownDownloadViaUi(page);
    expect(postRestartMd.markdown).toContain('# ');
  });
});
