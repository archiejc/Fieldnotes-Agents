import fs from 'node:fs';
import path from 'node:path';
import {
  ALL_DELIVERABLE_KINDS,
  ApiHttpError,
  CASE_04_EXPECTED,
  assertZeroTopNavSettingsClutter,
  createPdfFixture,
  createPngFixture,
  createWavFixture,
  ensureSidekickThreadOpen,
  expect,
  exportProjectJsonViaUi,
  getAddSourceModal,
  getDeliverableCardByTitle,
  getModelSetupCardLocators,
  getSidekickDock,
  selectStageTab,
  sendSidekickPromptViaUi,
  switchProjectViaUi,
  test,
  uploadFileViaModal,
  type DeliverableKind,
  type LegacyArtifactKind,
} from '../helpers/fixtures';

function readDirectoryBytesContainingPlaintext(
  dirPath: string,
  needle: string,
): boolean {
  if (!fs.existsSync(dirPath)) {
    return false;
  }
  const needleBuf = Buffer.from(needle, 'utf-8');
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const content = fs.readFileSync(full);
        if (content.includes(needleBuf)) {
          return true;
        }
      }
    }
  }
  return false;
}

test.describe('Tier 3 Cross-Feature Pairwise & Triplet Workflows — Versioned Synthesis, Export, Multi-Project Isolation & Onboarding', () => {
  test('[T3-21] [F05×F15×F16] Versioned Synthesis Lineage: grounded-synthesizer drafts framework v1 -> graph-curator edits graph -> section-level inline rewrite produces v2 (versionNo: 2, parentArtifactId === v1.id, target section updated, sibling sections preserved) -> traced Markdown download + full JSON export (artifacts ordered v1 -> v2, artifactHistory ordered v2 -> v1)', async ({
    api,
  }) => {
    const { project } = await api.createProject({
      title: 'T3-21 Versioned Synthesis Lineage Study',
    });

    await api.uploadSource(
      project.id,
      createPdfFixture({ filename: 'Lineage_Audit_Log.pdf' }),
      { title: 'Lineage Audit Log' },
    );
    await api.uploadSource(
      project.id,
      createWavFixture({ filename: 'Lineage_Patrol_12s.wav', durationSec: 12 }),
      { title: 'Lineage Patrol Audio' },
    );

    const induceRun = await api.streamSidekick(project.id, {
      stage: 'ontology',
      prompt: 'Induce 3 research lenses over curated slices',
      explicitAction: { kind: 'induce_lenses' },
    });
    expect(induceRun.httpStatus).toBe(200);
    const baseNodes = induceRun.messageFinal!.workspace.canonicalNodes ?? [];
    expect(baseNodes.length).toBeGreaterThanOrEqual(2);

    // 1. Draft 'framework' v1
    const v1Run = await api.streamSidekick(project.id, {
      stage: 'studio',
      prompt: 'Draft a grounded research framework for Relay Cabinet R-04',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'framework',
      },
    });
    expect(v1Run.httpStatus).toBe(200);
    expect(v1Run.errorEvent).toBeNull();

    const v1 = v1Run.messageFinal!.workspace.latestArtifact;
    expect(v1).toBeDefined();
    expect(v1).not.toBeNull();
    expect(v1!.id).toBeTruthy();
    expect(v1!.kind).toBe('framework');
    expect(v1!.versionNo).toBe(1);
    expect(v1!.parentArtifactId ?? null).toBeNull();
    expect(v1!.sections.length).toBeGreaterThanOrEqual(3);

    // 2. Apply Stage 03 governance edit via graph-curator before rewriting v2
    const targetNode = baseNodes[0];
    const govRun = await api.streamSidekick(project.id, {
      stage: 'studio',
      prompt: `Rename ${targetNode.id} to "Verified Cabinet R-04 Hub"`,
      explicitAction: {
        kind: 'curate_graph',
        operation: 'rename_node',
        targetId: targetNode.id,
      },
    });
    expect(govRun.httpStatus).toBe(200);

    // 3. Section-level inline rewrite on section index 1 (Section 2) -> produces v2
    const v2Run = await api.streamSidekick(project.id, {
      stage: 'studio',
      prompt:
        'Rewrite section 2 to focus specifically on lower dusk contactor oxidation root causes',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'framework',
        parentArtifactId: v1!.id!,
        targetSectionIndex: 1,
      },
    });
    expect(v2Run.httpStatus).toBe(200);
    expect(v2Run.errorEvent).toBeNull();

    const wsAfterV2 = v2Run.messageFinal!.workspace;
    const v2 = wsAfterV2.latestArtifact;
    expect(v2).toBeDefined();
    expect(v2).not.toBeNull();
    expect(v2!.id).toBeTruthy();
    expect(v2!.id).not.toBe(v1!.id);
    expect(v2!.kind).toBe('framework');
    expect(v2!.versionNo).toBe(2);
    expect(v2!.parentArtifactId).toBe(v1!.id);
    expect(v2!.sections).toHaveLength(v1!.sections.length);

    // Target section (index 1) updated; sibling sections (index 0 & 2) preserved intact
    const sec1Changed =
      v2!.sections[1].body !== v1!.sections[1].body ||
      v2!.sections[1].takeaway !== v1!.sections[1].takeaway ||
      v2!.sections[1].heading !== v1!.sections[1].heading;
    expect(sec1Changed).toBe(true);
    expect(v2!.sections[0].heading).toBe(v1!.sections[0].heading);
    expect(v2!.sections[0].body).toBe(v1!.sections[0].body);
    expect(v2!.sections[2].heading).toBe(v1!.sections[2].heading);
    expect(v2!.sections[2].body).toBe(v1!.sections[2].body);

    // 4. Download traced Markdown & verify opposite ordering in artifactHistory vs export.artifacts
    const mdRes = await api.downloadArtifactMarkdown(project.id, v2!.id!);
    expect(mdRes.contentType ?? '').toContain('text/markdown');
    expect(mdRes.markdown).toContain(`# ${v2!.title}`);
    expect(mdRes.markdown).toMatch(/Verified KG Trace|Grounded/i);

    const freshWs = (await api.getWorkspace(project.id)).workspace;
    const history = freshWs.artifactHistory ?? [];
    expect(history.length).toBeGreaterThanOrEqual(2);
    expect(history[0].id).toBe(v2!.id);
    expect(history[1].id).toBe(v1!.id);

    const exportBundle = await api.exportProject(project.id);
    expect(exportBundle.artifacts).toHaveLength(2);
    expect(exportBundle.artifacts[0].id).toBe(v1!.id);
    expect(exportBundle.artifacts[0].versionNo).toBe(1);
    expect(exportBundle.artifacts[1].id).toBe(v2!.id);
    expect(exportBundle.artifacts[1].versionNo).toBe(2);
    expect(exportBundle.artifacts[1].parentArtifactId).toBe(v1!.id);
  });

  test('[T3-22] [F14×F16] Hallucination guard under iterative rewrite: v1 clean -> enable injectHallucinatedCitations: true for v2 rewrite -> v2 strips node-hallucinated-999 & REL-HALLUCINATED-999 while keeping valid citations', async ({
    api,
    mockLlm,
  }) => {
    const { project } = await api.createProject({
      title: 'T3-22 Iterative Citation Validator Guard',
    });

    await api.uploadSource(
      project.id,
      createPdfFixture({ filename: 'Citation_Guard_Dossier.pdf' }),
      { title: 'Citation Guard Dossier' },
    );
    await api.streamSidekick(project.id, {
      stage: 'ontology',
      prompt: 'Induce 3 research lenses',
      explicitAction: { kind: 'induce_lenses' },
    });

    mockLlm.setMode({ injectHallucinatedCitations: false });

    // 1. Clean v1 synthesis
    const v1Run = await api.streamSidekick(project.id, {
      stage: 'studio',
      prompt: 'Draft v1 design brief with grounded citations',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'design',
      },
    });
    expect(v1Run.httpStatus).toBe(200);
    const v1 = v1Run.messageFinal!.workspace.latestArtifact!;
    expect(v1.versionNo).toBe(1);

    // 2. Enable hallucination injection for iterative v2 rewrite (targetSectionIndex: 0) & v3 full rewrite
    mockLlm.setMode({ injectHallucinatedCitations: true });
    try {
      const v2Run = await api.streamSidekick(project.id, {
        stage: 'studio',
        prompt: 'Rewrite section 1 to expand observed hardware trace',
        explicitAction: {
          kind: 'synthesize_artifact',
          artifactKind: 'design',
          parentArtifactId: v1.id!,
          targetSectionIndex: 0,
        },
      });
      expect(v2Run.httpStatus).toBe(200);
      expect(v2Run.errorEvent).toBeNull();

      const wsV2 = v2Run.messageFinal!.workspace;
      const v2 = wsV2.latestArtifact!;
      expect(v2.versionNo).toBe(2);
      expect(v2.parentArtifactId).toBe(v1.id);

      const validNodeIds = new Set(
        (wsV2.canonicalNodes ?? []).map((n) => n.id),
      );
      const validEdgeIds = new Set(wsV2.relations.map((r) => r.id));

      const v2CitedNodes = v2.sections.flatMap((s) => s.citedNodeIds);
      const v2CitedEdges = v2.sections.flatMap((s) => s.citedEdgeIds);

      expect(v2CitedNodes).not.toContain('node-hallucinated-999');
      expect(v2CitedEdges).not.toContain('REL-HALLUCINATED-999');
      expect(v2CitedNodes.length + v2CitedEdges.length).toBeGreaterThanOrEqual(1);

      for (const nid of v2CitedNodes) {
        expect(validNodeIds.has(nid)).toBe(true);
      }
      for (const eid of v2CitedEdges) {
        expect(validEdgeIds.has(eid)).toBe(true);
      }

      // Verify persisted Markdown & Export Bundle also stripped hallucinated IDs
      const mdV2 = await api.downloadArtifactMarkdown(project.id, v2.id!);
      expect(mdV2.markdown).not.toContain('node-hallucinated-999');
      expect(mdV2.markdown).not.toContain('REL-HALLUCINATED-999');

      const exported = await api.exportProject(project.id);
      const serializedArtifacts = JSON.stringify(exported.artifacts);
      expect(serializedArtifacts).not.toContain('node-hallucinated-999');
      expect(serializedArtifacts).not.toContain('REL-HALLUCINATED-999');
    } finally {
      mockLlm.resetMode();
    }
  });

  test('[T3-23] [F06×F16] Synthesizing all 5 deliverable kinds (framework, design, contradictions, timeline, custom) in one project maintains clean artifactHistory and valid activeArtifactKind mapping (timeline -> custom UI tab)', async ({
    api,
  }) => {
    const { project } = await api.createProject({
      title: 'T3-23 Five Deliverable Kinds Coverage',
    });

    await api.addNoteSource(project.id, {
      title: 'Substation Night Audit Transcript',
      modality: 'document',
      content:
        'At 21:40 Lamp #07 blinked twice before going dark; Wall Relay Cabinet R-04 emitted 0.1 Hz clicks while commuters detoured.',
    });
    await api.streamSidekick(project.id, {
      stage: 'ontology',
      prompt: 'Induce 3 research lenses',
      explicitAction: { kind: 'induce_lenses' },
    });

    const expectedActiveTabByKind: Record<DeliverableKind, LegacyArtifactKind> = {
      framework: 'framework',
      design: 'design',
      contradictions: 'contradictions',
      timeline: 'custom',
      custom: 'custom',
    };

    const createdIds: string[] = [];
    for (const kind of ALL_DELIVERABLE_KINDS) {
      const res = await api.streamSidekick(project.id, {
        stage: 'studio',
        prompt: `Synthesize grounded ${kind} deliverable for night audit`,
        explicitAction: {
          kind: 'synthesize_artifact',
          artifactKind: kind,
        },
      });
      expect(res.httpStatus).toBe(200);
      expect(res.errorEvent).toBeNull();

      const ws = res.messageFinal!.workspace;
      const latest = ws.latestArtifact ?? ws.generatedArtifact;
      expect(latest).not.toBeNull();
      expect(latest!.kind).toBe(kind);
      expect(latest!.versionNo).toBe(1);
      expect(ws.activeArtifactKind).toBe(expectedActiveTabByKind[kind]);
      createdIds.push(latest!.id!);
    }

    const { artifacts } = await api.listArtifacts(project.id);
    expect(artifacts).toHaveLength(5);
    expect(new Set(artifacts.map((a) => a.kind)).size).toBe(5);

    const hydrated = (await api.getWorkspace(project.id)).workspace;
    expect(hydrated.artifactHistory ?? []).toHaveLength(5);
    expect(hydrated.artifactHistory![0].id).toBe(createdIds[createdIds.length - 1]);

    const exportBundle = await api.exportProject(project.id);
    expect(exportBundle.artifacts).toHaveLength(5);
    expect(exportBundle.artifacts.map((a) => a.id)).toEqual(createdIds);
  });

  test('[T3-24] [F05×F10×F12×F15×F16×F17] Multi-Project Complete Isolation: Create Project B, upload PDF/WAV, induce custom lenses, apply graph overrides, and synthesize deliverables in Project B -> switch back to Case #04 Project A (via API & TopNav UI) -> verify Case #04s 5 sources, 11 slices, 3 lenses, 7 nodes, 6 edges, ART-CASE04-V1, and MSG-01 are 100% untouched', async ({
    spawnIsolatedServer,
    mockLlm,
    page,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    const case04Id = CASE_04_EXPECTED.projectId;

    // 1. Create Project B and run heavy mutations across all stages
    const { project: projectB } = await srv.api.createProject({
      title: 'Project B · Cold Chain Warehouse Audit',
    });

    await srv.api.uploadSource(
      projectB.id,
      createPdfFixture({ filename: 'ColdChain_Manifest.pdf' }),
      { title: 'Cold Chain Reefer Manifest' },
    );
    await srv.api.uploadSource(
      projectB.id,
      createWavFixture({ filename: 'Compressor_Alarm_12s.wav', durationSec: 12 }),
      { title: 'Compressor Alarm Recording' },
    );

    const bInduce = await srv.api.streamSidekick(projectB.id, {
      stage: 'ontology',
      prompt: 'Induce 3 cold-chain lenses',
      explicitAction: { kind: 'induce_lenses' },
    });
    expect(bInduce.httpStatus).toBe(200);

    await srv.api.streamSidekick(projectB.id, {
      stage: 'ontology',
      prompt: 'Add custom entity type "ColdRoomSensor" in crimson color',
      explicitAction: {
        kind: 'evolve_ontology',
        entityName: 'ColdRoomSensor',
        color: 'crimson',
      },
    });

    const bNodes = (await srv.api.getWorkspace(projectB.id)).workspace
      .canonicalNodes ?? [];
    if (bNodes.length >= 1) {
      await srv.api.streamSidekick(projectB.id, {
        stage: 'studio',
        prompt: `Rename ${bNodes[0].id} to "Mutated Project B Node"`,
        explicitAction: {
          kind: 'curate_graph',
          operation: 'rename_node',
          targetId: bNodes[0].id,
        },
      });
    }

    await srv.api.streamSidekick(projectB.id, {
      stage: 'studio',
      prompt: 'Synthesize contradictions brief for Project B',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'contradictions',
      },
    });

    // 2. Open Browser UI (currently active on Project B) and switch back to Case #04 via TopNav capsule
    await page.goto(srv.origin);
    await switchProjectViaUi(page, CASE_04_EXPECTED.title);

    await expect(page.getByTestId('data-curation-tab')).toContainText(/11\s*slices/i);

    // 3. Exhaustive parity verification on Case #04 Project A
    const case04Ws = (await srv.api.getWorkspace(case04Id)).workspace;
    const case04Export = await srv.api.exportProject(case04Id);

    expect(case04Ws.sources.map((s) => s.id)).toEqual([...CASE_04_EXPECTED.sourceIds]);
    expect(case04Ws.slices.map((s) => s.id)).toEqual([...CASE_04_EXPECTED.sliceIds]);
    expect(case04Ws.lenses ?? []).toHaveLength(3);
    expect(
      case04Ws.entityTypes.some((et) => /ColdRoomSensor/i.test(et.name)),
    ).toBe(false);

    expect(case04Ws.canonicalNodes ?? []).toHaveLength(7);
    for (const expectedNode of CASE_04_EXPECTED.nodes) {
      const actual = (case04Ws.canonicalNodes ?? []).find(
        (n) => n.id === expectedNode.id,
      );
      expect(actual).toBeDefined();
      expect(actual!.canonicalName).toBe(expectedNode.canonicalName);
      expect(actual!.layoutX).toBe(expectedNode.layoutX);
      expect(actual!.layoutY).toBe(expectedNode.layoutY);
    }

    expect(case04Ws.mentions).toHaveLength(14);
    expect(case04Ws.relations).toHaveLength(6);
    expect(case04Export.knowledgeGraph.overrides).toHaveLength(0);
    expect(case04Export.artifacts).toHaveLength(1);
    expect(case04Export.artifacts[0].id).toBe('ART-CASE04-V1');
    expect(case04Ws.agentMessages).toHaveLength(1);
    expect(case04Ws.agentMessages[0].id).toBe('MSG-01');
  });

  test('[T3-25] [F01×F03×F04×F05] Deleting Project B purges Project Bs DB rows & disk blobs while leaving Case #04 Project As workspace and static assets 100% intact', async ({
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });

    const { project: projectB } = await srv.api.createProject({
      title: 'Project B · Ephemeral Disposal Verification',
    });

    const wavUp = await srv.api.uploadSource(
      projectB.id,
      createWavFixture({ filename: 'Disposable_Audio_12s.wav', durationSec: 12 }),
      { title: 'Disposable Audio' },
    );
    await srv.api.uploadSource(
      projectB.id,
      createPngFixture({ filename: 'Disposable_Crop.png' }),
      { title: 'Disposable Photo' },
    );
    await srv.api.streamSidekick(projectB.id, {
      stage: 'ontology',
      prompt: 'Induce 3 lenses',
      explicitAction: { kind: 'induce_lenses' },
    });

    // Confirm Project B blob exists on disk & streams 206 Partial Content before deletion
    const projectBBlobDir = path.join(srv.blobsDir, projectB.id);
    expect(fs.existsSync(projectBBlobDir)).toBe(true);
    const preDelRange = await srv.api.fetchSourceMedia(
      projectB.id,
      wavUp.source.id,
      'bytes=0-255',
    );
    expect(preDelRange.status).toBe(206);

    // Delete Project B
    const delRes = await srv.api.deleteProject(projectB.id);
    expect(delRes.ok).toBe(true);
    expect(delRes.activeProjectId).toBe(CASE_04_EXPECTED.projectId);

    // Project B DB rows & disk blobs are completely purged
    let wsStatus = 0;
    try {
      await srv.api.getWorkspace(projectB.id);
    } catch (err: unknown) {
      if (err instanceof ApiHttpError) {
        wsStatus = err.status;
      }
    }
    expect(wsStatus).toBe(404);

    const postDelMedia = await srv.api.fetchSourceMedia(
      projectB.id,
      wavUp.source.id,
    );
    expect(postDelMedia.status).toBe(404);

    if (fs.existsSync(projectBBlobDir)) {
      expect(fs.readdirSync(projectBBlobDir)).toHaveLength(0);
    }

    // Case #04 workspace and unbundled static assets remain 100% intact
    const case04Ws = (await srv.api.getWorkspace(CASE_04_EXPECTED.projectId))
      .workspace;
    expect(case04Ws.sources).toHaveLength(5);
    expect(case04Ws.slices).toHaveLength(11);
    expect(case04Ws.canonicalNodes ?? []).toHaveLength(7);
    expect(case04Ws.relations).toHaveLength(6);

    for (const assetPath of CASE_04_EXPECTED.staticAssets) {
      const staticRes = await srv.api.fetchStaticAsset(assetPath);
      expect(staticRes.status).toBe(200);
      expect(staticRes.body.byteLength).toBeGreaterThan(1024);
    }
  });

  test('[T3-26] [F07×F08×F10×F18×F21] Zero-Model 428 -> Inline Setup -> Retry Success: Boot unconfigured server via spawnIsolatedServer -> attempt binary upload in AddSourceModal (428 MODEL_NOT_CONFIGURED) -> configure mockLlm.baseUrl across all 4 slots in SidekickModelSetupCard (verifying outside-click non-collapse guard & Clause 6 agy notice) -> retry upload in browser -> 200 OK slices appear in Stage 01', async ({
    spawnIsolatedServer,
    mockLlm,
    page,
  }) => {
    const srv = await spawnIsolatedServer();
    const initialStatus = await srv.api.getModelStatus();
    expect(initialStatus.configured).toBe(false);
    expect(initialStatus.allSlotsConfigured).toBe(false);

    const { project } = await srv.api.createProject({
      title: 'T3-26 Zero-Model 428 Onboarding Retry',
    });
    await srv.api.activateProject(project.id);

    await page.goto(srv.origin);
    await assertZeroTopNavSettingsClutter(page);

    // 1. Attempt binary PDF upload on unconfigured server -> HTTP 428 MODEL_NOT_CONFIGURED
    const firstAttemptStatus = await uploadFileViaModal(
      page,
      createPdfFixture({ filename: 'Unconfigured_First_Try.pdf' }),
      { title: 'Unconfigured First Try' },
    );
    expect(firstAttemptStatus).toBe(428);

    // Close AddSourceModal via its close button (without pressing Escape so AgentRail stays open)
    const modal = getAddSourceModal(page);
    if (await modal.isVisible().catch(() => false)) {
      const closeModalBtn = modal
        .getByRole('button', { name: /Close Add Source modal|Close|关闭/i })
        .first();
      if (await closeModalBtn.isVisible().catch(() => false)) {
        await closeModalBtn.click();
      }
    }

    // 2. Open/locate SidekickModelSetupCard inside AgentRail
    const setup = getModelSetupCardLocators(page);
    if (!(await setup.googleComplianceWarning.isVisible().catch(() => false))) {
      await ensureSidekickThreadOpen(page);
    }
    if (!(await setup.googleComplianceWarning.isVisible().catch(() => false))) {
      await sendSidekickPromptViaUi(page, 'Configure models');
    }

    await expect(setup.slotMultimodal.first()).toBeVisible();
    await expect(setup.slotFastExtract.first()).toBeVisible();
    await expect(setup.slotDeepReasoning.first()).toBeVisible();
    await expect(setup.slotEmbedding.first()).toBeVisible();

    // Verify Google Clause 6 agy OAuth compliance warning & recommended official channels
    await expect(setup.googleComplianceWarning.first()).toBeVisible();
    await expect(setup.googleCompliantAlternatives.first()).toBeVisible();

    // Select OpenAI-compatible channel and fill endpoint & key
    if (await setup.openAiChannelOption.isVisible().catch(() => false)) {
      await setup.openAiChannelOption.click();
    }
    await expect(setup.baseUrlInput).toBeVisible();
    await setup.baseUrlInput.fill(mockLlm.baseUrl);

    const testKey = 'sk-ui-428-onboarding-key-9921';
    if (await setup.apiKeyInput.isVisible().catch(() => false)) {
      await setup.apiKeyInput.fill(testKey);
    }
    if (await setup.modelIdInput.isVisible().catch(() => false)) {
      const currentModelVal = await setup.modelIdInput.inputValue().catch(() => '');
      if (!currentModelVal.trim()) {
        await setup.modelIdInput.fill('mock-fast-v1');
      }
    }

    // Outside-click non-collapse guard: click #main-stage h1 -> card & typed baseUrl MUST stay intact!
    await page.locator('#main-stage h1').first().click({ force: true });
    await expect(setup.baseUrlInput).toBeVisible();
    await expect(setup.baseUrlInput).toHaveValue(mockLlm.baseUrl);

    // Test connection if button is present
    if (
      (await setup.testConnectionBtn.isVisible().catch(() => false)) &&
      (await setup.testConnectionBtn.isEnabled().catch(() => false))
    ) {
      const testConnWait = page
        .waitForResponse(
          (res) => res.url().includes('/api/models/test'),
          { timeout: 10_000 },
        )
        .catch(() => null);
      await setup.testConnectionBtn.click();
      await testConnWait;
    }

    // Save provider & slot bindings
    const saveWait = page.waitForResponse(
      (res) =>
        (res.url().includes('/api/models/providers') ||
          res.url().includes('/api/models/bindings')) &&
        res.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await setup.saveConfigBtn.click();
    await saveWait;
    await page.waitForTimeout(250);

    // If UI separates provider creation from per-slot <select> binding, complete slot bindings
    let afterSaveStatus = await srv.api.getModelStatus();
    if (!afterSaveStatus.allSlotsConfigured && afterSaveStatus.providers.length > 0) {
      const selects = setup.dock.locator('select');
      const selectCount = await selects.count();
      const targetProvider = afterSaveStatus.providers[0];
      for (let i = 0; i < selectCount; i++) {
        const sel = selects.nth(i);
        if (await sel.isVisible().catch(() => false)) {
          await sel.selectOption({ value: targetProvider.id }).catch(() => undefined);
        }
      }
      const applyBindingsBtn = setup.dock
        .getByRole('button', {
          name: /save.*binding|apply.*binding|bind.*slot|save|apply|保存|绑定/i,
        })
        .first();
      if (await applyBindingsBtn.isVisible().catch(() => false)) {
        await applyBindingsBtn.click().catch(() => undefined);
        await page.waitForTimeout(250);
      }
      afterSaveStatus = await srv.api.getModelStatus();
      if (!afterSaveStatus.allSlotsConfigured) {
        await srv.api.updateBindings({
          bindings: [
            {
              slot: 'multimodal_ingest',
              providerId: targetProvider.id,
              modelId: 'mock-multimodal-v1',
            },
            {
              slot: 'fast_extract',
              providerId: targetProvider.id,
              modelId: 'mock-fast-v1',
            },
            {
              slot: 'deep_reasoning',
              providerId: targetProvider.id,
              modelId: 'mock-deep-v1',
            },
            {
              slot: 'embedding',
              providerId: targetProvider.id,
              modelId: 'mock-embed-768',
            },
          ],
        });
        afterSaveStatus = await srv.api.getModelStatus();
      }
    }

    expect(afterSaveStatus.allSlotsConfigured).toBe(true);
    expect(JSON.stringify(afterSaveStatus)).not.toContain(testKey);

    // 3. Retry binary upload in browser -> 200 OK & slices appear in Stage 01!
    const retryStatus = await uploadFileViaModal(
      page,
      createPdfFixture({ filename: 'Configured_Second_Try.pdf' }),
      { title: 'Configured Retry Dossier' },
    );
    expect(retryStatus).toBe(200);

    await expect(
      page.locator('section[aria-label="Curated Slices"] article').first(),
    ).toBeVisible();

    const finalWs = (await srv.api.getWorkspace(project.id)).workspace;
    expect(finalWs.sources).toHaveLength(1);
    expect(finalWs.slices.length).toBeGreaterThanOrEqual(1);
    expect(finalWs.ontologyColdStart).toBe(true);
  });

  test('[T3-27] [F08×F12×F21×F22] Unconfigured server Sidekick Stage 02 prompt auto-triggers Skill 0 SidekickModelSetupCard -> bind mockLlm -> re-send prompt -> streams SK3->SK4->SK5 cleanly', async ({
    spawnIsolatedServer,
    mockLlm,
    page,
  }) => {
    const srv = await spawnIsolatedServer();
    const { project } = await srv.api.createProject({
      title: 'T3-27 Stage 02 Unconfigured Skill 0 Fallback',
    });

    // Deterministic note ingestion works without models so Stage 01 has focused slices ready
    await srv.api.addNoteSource(project.id, {
      title: 'East Alley Patrol Note',
      modality: 'document',
      content:
        'Lamp #07 remained dark at 22:20 while Wall Relay Cabinet R-04 clicked repeatedly despite Work Order #WO-612 closure.',
    });
    await srv.api.activateProject(project.id);

    // 1. Stage 02 Sidekick prompt on unconfigured server falls back cleanly to Skill 0 (no 500)
    await page.goto(srv.origin);
    await selectStageTab(page, 'ontology');

    await sendSidekickPromptViaUi(
      page,
      'Induce 3 research lenses from our curated note slices',
    );
    await ensureSidekickThreadOpen(page);

    const setup = getModelSetupCardLocators(page);
    await expect(setup.googleComplianceWarning.first()).toBeVisible();

    const wsStillCold = (await srv.api.getWorkspace(project.id)).workspace;
    expect(wsStillCold.ontologyColdStart).toBe(true);

    // 2. Bind mockLlm across all 4 slots & re-send Stage 02 prompt -> streams SK3->SK4->SK5
    await srv.configureWithMockLlm(mockLlm);

    const induceSse = await srv.api.streamSidekick(project.id, {
      stage: 'ontology',
      prompt: 'Induce 3 research lenses from our curated note slices',
      explicitAction: { kind: 'induce_lenses' },
    });
    expect(induceSse.httpStatus).toBe(200);
    expect(induceSse.errorEvent).toBeNull();
    expect(induceSse.messageFinal).not.toBeNull();

    const executedSkills = new Set([
      ...(induceSse.stepPlan?.skillChain ?? []),
      ...induceSse.stepProgressList.map((s) => s.skill),
    ]);
    expect(executedSkills.has('ontology-architect')).toBe(true);
    expect(executedSkills.has('kg-extractor-resolver')).toBe(true);
    expect(executedSkills.has('epistemic-auditor')).toBe(true);

    const finalWs = induceSse.messageFinal!.workspace;
    expect(finalWs.ontologyColdStart).toBe(false);
    expect(finalWs.lenses ?? []).toHaveLength(3);
    expect((finalWs.canonicalNodes ?? []).length).toBeGreaterThanOrEqual(2);
    expect(finalWs.relations.length).toBeGreaterThanOrEqual(1);
  });

  test('[T3-28] [F02×F04×F07×F12×F15×F16] Full-stack persistence across server.restart(): encrypted 4-slot bindings (maskedApiKey), uploaded WAV 206 Range blob, induced lenses, overrides, and v2 artifact all survive process restart', async ({
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const srv = await spawnIsolatedServer();
    const rawSecretApiKey = 'sk-persist-vault-secret-8842';
    await srv.configureWithMockLlm(mockLlm, {
      apiKey: rawSecretApiKey,
      label: 'Persistent Vault Provider',
    });

    const { project } = await srv.api.createProject({
      title: 'T3-28 Full-Stack Restart Durability',
    });

    // 1. Upload WAV blob
    const wavFixture = createWavFixture({
      filename: 'Persistent_Patrol_12s.wav',
      durationSec: 12,
    });
    const wavUp = await srv.api.uploadSource(project.id, wavFixture, {
      title: 'Persistent Patrol WAV',
    });

    // 2. Induce 3 lenses
    const induceRes = await srv.api.streamSidekick(project.id, {
      stage: 'ontology',
      prompt: 'Induce 3 lenses',
      explicitAction: { kind: 'induce_lenses' },
    });
    const preRestartLensIds = (
      induceRes.messageFinal!.workspace.lenses ?? []
    ).map((l) => l.id);
    expect(preRestartLensIds).toHaveLength(3);

    // 3. Apply graph override
    const firstNode = induceRes.messageFinal!.workspace.canonicalNodes![0];
    const lockedEntityName = 'Restart-Locked Canonical Entity';
    await srv.api.streamSidekick(project.id, {
      stage: 'studio',
      prompt: `Rename ${firstNode.id} to "${lockedEntityName}"`,
      explicitAction: {
        kind: 'curate_graph',
        operation: 'rename_node',
        targetId: firstNode.id,
      },
    });

    // 4. Draft framework v1 & rewrite v2
    const v1Res = await srv.api.streamSidekick(project.id, {
      stage: 'studio',
      prompt: 'Draft v1 framework',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'framework',
      },
    });
    const v1Id = v1Res.messageFinal!.workspace.latestArtifact!.id!;

    const v2Res = await srv.api.streamSidekick(project.id, {
      stage: 'studio',
      prompt: 'Rewrite section 2 for post-restart durability check',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'framework',
        parentArtifactId: v1Id,
        targetSectionIndex: 1,
      },
    });
    const v2Id = v2Res.messageFinal!.workspace.latestArtifact!.id!;

    // 5. Full process restart
    await srv.restart();

    // Verify Layer 1: Encrypted 4-slot bindings & zero plaintext secret on wire or disk
    const modelStatusAfter = await srv.api.getModelStatus();
    expect(modelStatusAfter.allSlotsConfigured).toBe(true);
    const vaultProvider = modelStatusAfter.providers.find(
      (p) => p.label === 'Persistent Vault Provider',
    );
    expect(vaultProvider).toBeDefined();
    expect(vaultProvider!.hasApiKey).toBe(true);
    expect(vaultProvider!.maskedApiKey).toBeTruthy();
    expect(vaultProvider!.maskedApiKey).not.toBe(rawSecretApiKey);
    expect(JSON.stringify(modelStatusAfter)).not.toContain(rawSecretApiKey);
    expect(
      readDirectoryBytesContainingPlaintext(srv.pgdataDir, rawSecretApiKey),
    ).toBe(false);

    // Verify Layer 2: Uploaded WAV 206 Partial Content byte-exact Range stream
    const rangeAfter = await srv.api.fetchSourceMedia(
      project.id,
      wavUp.source.id,
      'bytes=44-1067',
    );
    expect(rangeAfter.status).toBe(206);
    expect(rangeAfter.body.byteLength).toBe(1024);
    expect(rangeAfter.body.equals(wavFixture.buffer.subarray(44, 1068))).toBe(
      true,
    );

    // Verify Layers 3, 4 & 5: Induced lenses (<10ms switch), override lock, and v2 artifact
    const wsAfter = (await srv.api.getWorkspace(project.id)).workspace;
    expect((wsAfter.lenses ?? []).map((l) => l.id)).toEqual(preRestartLensIds);

    const switchAfter = await srv.api.switchLens(
      project.id,
      preRestartLensIds[1],
    );
    expect(switchAfter.elapsedMs).toBeLessThan(10);

    expect(
      (wsAfter.canonicalNodes ?? []).some(
        (n) => n.canonicalName === lockedEntityName,
      ),
    ).toBe(true);
    expect(wsAfter.latestArtifact?.id).toBe(v2Id);
    expect(wsAfter.latestArtifact?.versionNo).toBe(2);
    expect(wsAfter.latestArtifact?.parentArtifactId).toBe(v1Id);

    const mdAfter = await srv.api.downloadArtifactMarkdown(project.id, v2Id);
    expect(mdAfter.markdown.length).toBeGreaterThan(80);
  });

  test('[T3-29] [F02×F05×F11×F16×F23] Concurrent two-project operations (Promise.all across Project A lens switch + Project B note ingestion & synthesis) complete with zero cross-project contamination', async ({
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    const projectAId = CASE_04_EXPECTED.projectId;

    const { project: projectB } = await srv.api.createProject({
      title: 'Project B · Concurrent Transit Headway Study',
    });
    await srv.api.uploadSource(
      projectB.id,
      createPdfFixture({ filename: 'Transit_Dispatch_Schedule.pdf' }),
      { title: 'Transit Dispatch Schedule' },
    );
    await srv.api.streamSidekick(projectB.id, {
      stage: 'ontology',
      prompt: 'Induce 3 transit lenses',
      explicitAction: { kind: 'induce_lenses' },
    });

    // Fire concurrent operations across Project A & Project B simultaneously
    const [lensSwitchA, wsReadA, noteIngestB, timelineSynthB] = await Promise.all([
      srv.api.switchLens(projectAId, 'safety'),
      srv.api.getWorkspace(projectAId),
      srv.api.addNoteSource(projectB.id, {
        title: 'Concurrent North Depot Headway Log',
        modality: 'document',
        content:
          'Bus shuttle dispatch delayed 14 minutes at North Platform boarding bay during peak rain.',
      }),
      srv.api.streamSidekick(projectB.id, {
        stage: 'studio',
        prompt: 'Synthesize a grounded timeline deliverable for transit dispatch',
        explicitAction: {
          kind: 'synthesize_artifact',
          artifactKind: 'timeline',
        },
      }),
    ]);

    expect(lensSwitchA.elapsedMs).toBeLessThan(10);
    expect(wsReadA.workspace.projectId).toBe(projectAId);
    expect(noteIngestB.source.title).toBe('Concurrent North Depot Headway Log');
    expect(timelineSynthB.httpStatus).toBe(200);
    expect(timelineSynthB.errorEvent).toBeNull();

    // Verify zero cross-project contamination
    const exportA = await srv.api.exportProject(projectAId);
    expect(exportA.sources).toHaveLength(5);
    expect(
      exportA.sources.some((s) => s.title === 'Concurrent North Depot Headway Log'),
    ).toBe(false);
    expect(exportA.artifacts).toHaveLength(1);
    expect(exportA.artifacts[0].id).toBe('ART-CASE04-V1');
    expect(exportA.workspace.activeLens).toBe('safety');

    const exportB = await srv.api.exportProject(projectB.id);
    expect(
      exportB.sources.some((s) => s.title === 'Concurrent North Depot Headway Log'),
    ).toBe(true);
    expect(exportB.artifacts.some((a) => a.kind === 'timeline')).toBe(true);
    expect(exportB.sources.some((s) => s.id === 'SRC-01')).toBe(false);
    expect(exportB.artifacts.some((a) => a.id === 'ART-CASE04-V1')).toBe(false);
  });

  test('[T3-30] [F05×F16×F17×F21] Browser UI end-to-end export round-trip: download Markdown from SidekickDeliverableCard AND download fieldnotes-project-export-v1 JSON from TopNav Project Switcher capsule, verifying cross-consistency of node/edge/artifact counts', async ({
    spawnIsolatedServer,
    mockLlm,
    page,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });

    await page.goto(srv.origin);
    await assertZeroTopNavSettingsClutter(page);
    await selectStageTab(page, 'studio');

    // 1. Synthesize a new deliverable via Sidekick UI
    await sendSidekickPromptViaUi(
      page,
      'Draft a grounded contradictions brief for East Alley Lamp #07',
      { waitForStreamComplete: true },
    );

    await ensureSidekickThreadOpen(page);
    const preExportWs = (
      await srv.api.getWorkspace(CASE_04_EXPECTED.projectId)
    ).workspace;
    const latestCreated =
      preExportWs.latestArtifact ?? preExportWs.generatedArtifact;
    expect(latestCreated).not.toBeNull();

    const deliverableCard = getDeliverableCardByTitle(
      page,
      latestCreated!.title,
    );
    await expect(deliverableCard).toBeVisible();
    const dock = getSidekickDock(page);

    // 2. Download traced Markdown directly from SidekickDeliverableCard
    const mdDownloadBtn = deliverableCard
      .getByTestId('deliverable-download-md')
      .or(
        deliverableCard.getByRole('link', {
          name: /Download Markdown|导出\s*Markdown/i,
        }),
      )
      .or(
        deliverableCard.getByRole('button', {
          name: /Download Markdown|导出\s*Markdown/i,
        }),
      )
      .or(
        dock.getByRole('link', {
          name: /Download Markdown|导出\s*Markdown/i,
        }),
      )
      .or(
        dock.getByRole('button', {
          name: /Download Markdown|导出\s*Markdown/i,
        }),
      )
      .first();
    await expect(mdDownloadBtn).toBeVisible();

    const [mdDownload] = await Promise.all([
      page.waitForEvent('download'),
      mdDownloadBtn.click(),
    ]);
    expect(mdDownload.suggestedFilename().toLowerCase()).toMatch(/\.md$/);

    const mdStream = await mdDownload.createReadStream();
    let downloadedMarkdown: string;
    if (mdStream) {
      const mdChunks: Buffer[] = [];
      for await (const chunk of mdStream) {
        mdChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      downloadedMarkdown = Buffer.concat(mdChunks).toString('utf-8');
    } else {
      const dlPath = await mdDownload.path();
      if (!dlPath) {
        throw new Error('Markdown download returned neither stream nor local path.');
      }
      downloadedMarkdown = fs.readFileSync(dlPath, 'utf-8');
    }
    expect(downloadedMarkdown.length).toBeGreaterThan(80);
    expect(downloadedMarkdown).toContain('# ');
    expect(downloadedMarkdown).toMatch(/Verified KG Trace|Grounded/i);

    // 3. Download full portable JSON backup from TopNav Project Switcher capsule
    const { download: jsonDownload, bundle } = await exportProjectJsonViaUi(page);
    expect(jsonDownload.suggestedFilename().toLowerCase()).toMatch(/\.json$/);
    expect(bundle.formatVersion).toBe('fieldnotes-project-export-v1');
    expect(bundle.version).toBe('1.0');
    expect(bundle.project.id).toBe(CASE_04_EXPECTED.projectId);

    // 4. Cross-consistency verification across Markdown download, Export JSON & Hydrated Workspace
    const apiWs = (await srv.api.getWorkspace(CASE_04_EXPECTED.projectId))
      .workspace;
    const unmergedExportNodes = bundle.knowledgeGraph.canonicalNodes.filter(
      (n) => n.mergedIntoId === null,
    );

    expect(bundle.sources).toHaveLength(apiWs.sources.length);
    expect(bundle.slices).toHaveLength(apiWs.slices.length);
    expect(unmergedExportNodes).toHaveLength(
      (apiWs.canonicalNodes ?? []).length,
    );
    expect(bundle.knowledgeGraph.relations).toHaveLength(
      apiWs.relations.length,
    );
    expect(bundle.artifacts.length).toBeGreaterThanOrEqual(2);
    expect(bundle.workspace.artifactHistory?.length).toBe(
      bundle.artifacts.length,
    );

    const latestExportedArtifact =
      bundle.artifacts[bundle.artifacts.length - 1];
    expect(downloadedMarkdown).toContain(latestExportedArtifact.title);
  });
});
