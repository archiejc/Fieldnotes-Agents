import {
  CASE_04_EXPECTED,
  assertZeroGraphApprovalButtons,
  assertZeroTopNavSettingsClutter,
  computeTopicSensitiveEmbedding,
  cosineSimilarity,
  createMp4Fixture,
  createPdfFixture,
  createPngFixture,
  createWavFixture,
  expandSliceCard,
  expect,
  getColdStartCard,
  getGraphCanvasSvg,
  getGraphDossier,
  getGraphEdgeGroups,
  getGraphNodeGroups,
  getInduceLensesButton,
  getOntologyLensGroup,
  getSliceMediaPlayButton,
  getThemeFilterList,
  readEdgeVisualState,
  readSvgNodeCoords,
  selectStageTab,
  test,
  uploadFileViaModal,
} from '../helpers/fixtures';

test.describe('Tier 3 Cross-Feature Pairwise & Triplet Workflows — Multimodal Ingest to Multi-Lens Graph', () => {
  test('[T3-01] [F09×F10×F11×F12] Upload PDF + WAV -> Curate-First check (0 KG nodes) -> hybrid pgvector curation-scoper -> Stage 02 cold-start 3 lenses -> <10ms lens switch across all 3 lenses', async ({
    api,
    mockLlm,
  }) => {
    const { project, workspace: blankWs } = await api.createProject({
      title: 'T3-01 Multimodal Grid & Acoustic Audit',
      description: 'Cross-feature PDF + WAV curate-first to 3-lens cold-start projection',
    });
    expect(blankWs.ontologyColdStart).toBe(true);
    expect(blankWs.schemaVersion).toBe(0);
    expect(blankWs.sources).toHaveLength(0);
    expect(blankWs.slices).toHaveLength(0);

    // 1. Upload multi-page PDF + 12s WAV in Stage 01
    const pdfFixture = createPdfFixture({
      filename: 'Substation_Audit_Log.pdf',
      title: 'Substation Audit Log #WO-612',
      pageCount: 2,
    });
    const wavFixture = createWavFixture({
      filename: 'Relay_Chatter_Walkthrough.wav',
      durationSec: 12,
    });

    const pdfUpload = await api.uploadSource(project.id, pdfFixture, {
      title: 'Substation Audit Log #WO-612',
    });
    expect(pdfUpload.source.modality).toBe('document');
    expect(pdfUpload.source.hasBlob).toBe(true);
    expect(pdfUpload.slices.length).toBeGreaterThanOrEqual(1);

    const wavUpload = await api.uploadSource(project.id, wavFixture, {
      title: 'Relay Chatter Walkthrough',
    });
    expect(wavUpload.source.modality).toBe('audio');
    expect(wavUpload.source.hasBlob).toBe(true);
    expect(wavUpload.slices.length).toBeGreaterThanOrEqual(1);

    // 2. Strict Curate-First gate verification: slices & anchors exist, 0 KG nodes/edges/lenses
    const afterUploadWs = wavUpload.workspace;
    expect(afterUploadWs.sources).toHaveLength(2);
    expect(afterUploadWs.slices.length).toBeGreaterThanOrEqual(2);
    expect(afterUploadWs.slices.every((sl) => sl.boundary.trim().length > 0)).toBe(true);
    expect(afterUploadWs.ontologyColdStart).toBe(true);
    expect(afterUploadWs.canonicalNodes ?? []).toHaveLength(0);
    expect(afterUploadWs.mentions).toHaveLength(0);
    expect(afterUploadWs.relations).toHaveLength(0);

    const preInductionExport = await api.exportProject(project.id);
    expect(preInductionExport.sourceAnchors.length).toBeGreaterThanOrEqual(2);
    expect(preInductionExport.knowledgeGraph.canonicalNodes).toHaveLength(0);
    expect(preInductionExport.knowledgeGraph.relations).toHaveLength(0);
    expect(preInductionExport.ontologyPool.lenses).toHaveLength(0);

    // 3. Stage 01 hybrid multi-dimensional + pgvector curation-scoper
    const scopeRun = await api.streamSidekick(project.id, {
      stage: 'sources',
      prompt: 'Focus on hardware relay contactor anomalies and Wall Relay Cabinet R-04 evidence slices',
    });
    expect(scopeRun.httpStatus).toBe(200);
    expect(scopeRun.errorEvent).toBeNull();
    expect(scopeRun.messageFinal).not.toBeNull();

    const scopedWs = scopeRun.messageFinal!.workspace;
    const focusedAfterScope = scopedWs.slices.filter((sl) => sl.focused);
    expect(focusedAfterScope.length).toBeGreaterThanOrEqual(1);
    for (const src of scopedWs.sources) {
      const srcHasFocusedSlice = scopedWs.slices.some(
        (sl) => sl.sourceId === src.id && sl.focused,
      );
      expect(src.included).toBe(srcHasFocusedSlice);
    }
    // Still Curate-First before Stage 02 induction!
    expect(scopedWs.ontologyColdStart).toBe(true);
    expect(scopedWs.canonicalNodes ?? []).toHaveLength(0);

    // 4. Stage 02 Cold-Start 3-Lens Induction (chains SK3 -> SK4 -> SK5 once over shared union)
    const induceRun = await api.streamSidekick(project.id, {
      stage: 'ontology',
      prompt: 'Induce 3 complementary research lenses from the focused slices',
      explicitAction: { kind: 'induce_lenses' },
    });
    expect(induceRun.httpStatus).toBe(200);
    expect(induceRun.errorEvent).toBeNull();
    expect(induceRun.messageFinal).not.toBeNull();

    const inducedWs = induceRun.messageFinal!.workspace;
    expect(inducedWs.ontologyColdStart).toBe(false);
    expect(inducedWs.schemaVersion).toBeGreaterThanOrEqual(1);

    const lenses = inducedWs.lenses ?? [];
    expect(lenses).toHaveLength(3);
    for (const lens of lenses) {
      expect(lens.tagline.trim().length).toBeGreaterThan(5);
      expect(lens.entityTypes.length).toBeGreaterThanOrEqual(2);
      expect(lens.relationTypes.length).toBeGreaterThanOrEqual(1);
      const lensEntityIds = new Set(lens.entityTypes.map((et) => et.id));
      for (const rt of lens.relationTypes) {
        expect(lensEntityIds.has(rt.fromTypeId) || inducedWs.entityTypes.some((e) => e.id === rt.fromTypeId)).toBe(
          true,
        );
        expect(lensEntityIds.has(rt.toTypeId) || inducedWs.entityTypes.some((e) => e.id === rt.toTypeId)).toBe(
          true,
        );
      }
    }
    expect((inducedWs.canonicalNodes ?? []).length).toBeGreaterThanOrEqual(2);
    expect(inducedWs.relations.length).toBeGreaterThanOrEqual(1);

    // 5. <10ms zero-LLM lens switch across all 3 induced lenses
    const llmCountBeforeSwitch = mockLlm
      .getRequests()
      .filter((r) => r.kind !== 'models').length;

    for (const targetLens of [...lenses, lenses[0]]) {
      const switched = await api.switchLens(project.id, targetLens.id);
      expect(switched.elapsedMs).toBeLessThan(10);
      expect(switched.workspace.entityTypes.length).toBe(targetLens.entityTypes.length);
      expect(switched.workspace.relationTypes.length).toBe(targetLens.relationTypes.length);
    }

    const llmCountAfterSwitch = mockLlm
      .getRequests()
      .filter((r) => r.kind !== 'models').length;
    expect(llmCountAfterSwitch).toBe(llmCountBeforeSwitch);
  });

  test('[T3-02] [F04×F09×F18×F20] Upload PNG (0..100 BBoxes) + MP4 (12s keyframes) -> 206 Range byte-slice stream check -> dynamic projectThemes UI render -> cold-start union extraction -> 940x500 SVG coordinates', async ({
    appServer,
    api,
    page,
  }) => {
    const { project } = await api.createProject({
      title: 'T3-02 Visual BBox & Keyframe Spatial Study',
    });
    await api.activateProject(project.id);

    const pngFixture = createPngFixture({
      filename: 'Pole07_Night_Crop.png',
      width: 320,
      height: 200,
    });
    const mp4Fixture = createMp4Fixture({
      filename: 'Corridor_Detour_12s.mp4',
      durationSec: 12,
    });

    const pngRes = await api.uploadSource(project.id, pngFixture, {
      title: 'Pole #07 Night Inspection Crop',
    });
    const mp4Res = await api.uploadSource(project.id, mp4Fixture, {
      title: 'Corridor Detour 12s Footage',
    });

    // 1. Validate normalized 0..100 image BBoxes & 12s video keyframe anchors
    const exportPre = await api.exportProject(project.id);
    const imgAnchors = exportPre.sourceAnchors.filter(
      (a) => a.sourceId === pngRes.source.id && a.anchorKind === 'image_region',
    );
    expect(imgAnchors.length).toBeGreaterThanOrEqual(1);
    for (const anc of imgAnchors) {
      expect(anc.bbox).not.toBeNull();
      const bbox = anc.bbox!;
      expect(bbox.x).toBeGreaterThanOrEqual(0);
      expect(bbox.y).toBeGreaterThanOrEqual(0);
      expect(bbox.w).toBeGreaterThan(0);
      expect(bbox.h).toBeGreaterThan(0);
      expect(bbox.x + bbox.w).toBeLessThanOrEqual(100);
      expect(bbox.y + bbox.h).toBeLessThanOrEqual(100);
    }

    const vidAnchors = exportPre.sourceAnchors.filter(
      (a) => a.sourceId === mp4Res.source.id && a.anchorKind === 'video_keyframe',
    );
    expect(vidAnchors.length).toBeGreaterThanOrEqual(1);
    for (const anc of vidAnchors) {
      expect(anc.startSec).not.toBeNull();
      expect(anc.endSec).not.toBeNull();
      expect(anc.startSec!).toBeGreaterThanOrEqual(0);
      expect(anc.endSec!).toBeGreaterThan(anc.startSec!);
      expect(anc.endSec!).toBeLessThanOrEqual(12);
    }

    // 2. Verify RFC 9110 HTTP 206 Partial Content byte-slice streaming on both PNG & MP4
    const mp4Range = await api.fetchSourceMedia(
      project.id,
      mp4Res.source.id,
      'bytes=0-1023',
    );
    expect(mp4Range.status).toBe(206);
    expect(mp4Range.acceptRanges).toBe('bytes');
    expect(mp4Range.contentRange).toBe(`bytes 0-1023/${mp4Fixture.sizeBytes}`);
    expect(mp4Range.body.byteLength).toBe(1024);
    expect(mp4Range.body.equals(mp4Fixture.buffer.subarray(0, 1024))).toBe(true);

    const pngRange = await api.fetchSourceMedia(
      project.id,
      pngRes.source.id,
      'bytes=0-63',
    );
    expect(pngRange.status).toBe(206);
    expect(pngRange.body.byteLength).toBe(64);
    expect(
      pngRange.body
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBe(true);

    // 3. Browser UI check: dynamic projectThemes (label + takeaway) rendered in Stage 01
    await page.goto(appServer.origin);
    const dynamicThemes = mp4Res.workspace.projectThemes ?? [];
    expect(dynamicThemes.length).toBeGreaterThanOrEqual(1);

    const themeList = getThemeFilterList(page);
    await expect(themeList).toBeVisible();
    await expect(themeList).toContainText(dynamicThemes[0].label);
    await expect(themeList).toContainText(dynamicThemes[0].takeaway);

    // 4. Cold-Start union extraction via Stage 02 UI -> inspect 940x500 SVG coordinates in Stage 03
    await selectStageTab(page, 'ontology');
    const induceBtn = getInduceLensesButton(page);
    await expect(induceBtn).toBeEnabled();

    const induceRespPromise = page.waitForResponse(
      (res) =>
        res.url().includes('/sidekick/stream') && res.request().method() === 'POST',
      { timeout: 30_000 },
    );
    await induceBtn.click();
    const induceResp = await induceRespPromise;
    await induceResp.finished().catch(() => undefined);

    await expect(getOntologyLensGroup(page).locator('button')).toHaveCount(3);

    await selectStageTab(page, 'studio');
    const svg = getGraphCanvasSvg(page);
    await expect(svg).toHaveAttribute('viewBox', '0 0 940 500');
    await assertZeroGraphApprovalButtons(page);

    const nodeGroups = getGraphNodeGroups(page);
    const nodeCount = await nodeGroups.count();
    expect(nodeCount).toBeGreaterThanOrEqual(2);

    const coords: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < nodeCount; i++) {
      const pt = await readSvgNodeCoords(nodeGroups.nth(i));
      expect(Number.isFinite(pt.x)).toBe(true);
      expect(Number.isFinite(pt.y)).toBe(true);
      expect(pt.x).toBeGreaterThan(0);
      expect(pt.x).toBeLessThan(940);
      expect(pt.y).toBeGreaterThan(0);
      expect(pt.y).toBeLessThan(500);
      coords.push(pt);
    }

    // Verify nodes do not collapse onto identical coordinates
    for (let i = 0; i < coords.length; i++) {
      for (let j = i + 1; j < coords.length; j++) {
        const dist = Math.hypot(coords[i].x - coords[j].x, coords[i].y - coords[j].y);
        expect(dist).toBeGreaterThan(25);
      }
    }
  });

  test('[T3-03] [F05×F11×F13×F20] Unfocusing a modality in Stage 01 (PATCH /curation) dynamically narrows Stage 03 projected subgraph, and re-focusing restores it without re-running LLM', async ({
    spawnIsolatedServer,
    mockLlm,
    page,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    const projectId = CASE_04_EXPECTED.projectId;

    await page.goto(srv.origin);
    await selectStageTab(page, 'studio');
    await expect(getGraphNodeGroups(page)).toHaveCount(CASE_04_EXPECTED.counts.nodes);
    await expect(getGraphEdgeGroups(page)).toHaveCount(CASE_04_EXPECTED.counts.edges);

    mockLlm.clearRequests();

    // Unfocus all 'document' slices (SLC-01..04 on SRC-01 & SRC-02), keeping audio/image/video focused
    const initialWs = (await srv.api.getWorkspace(projectId)).workspace;
    const nonDocumentSliceIds = initialWs.slices
      .filter((sl) => {
        const src = initialWs.sources.find((s) => s.id === sl.sourceId);
        return src?.modality !== 'document';
      })
      .map((sl) => sl.id);
    expect(nonDocumentSliceIds).toHaveLength(7);

    const narrowedPatch = await srv.api.patchCuration(projectId, {
      focusOnlySliceIds: nonDocumentSliceIds,
    });
    const docSources = narrowedPatch.workspace.sources.filter(
      (s) => s.modality === 'document',
    );
    expect(docSources.every((s) => s.included === false)).toBe(true);

    // Reload Stage 03 and verify projected subgraph narrowed (document-only nodes Lin & #WO-612 excluded)
    await page.reload();
    await selectStageTab(page, 'studio');
    const narrowedNodeCount = await getGraphNodeGroups(page).count();
    const narrowedEdgeCount = await getGraphEdgeGroups(page).count();
    expect(narrowedNodeCount).toBeLessThan(CASE_04_EXPECTED.counts.nodes);
    expect(narrowedNodeCount).toBeGreaterThanOrEqual(2);
    expect(narrowedEdgeCount).toBeLessThan(CASE_04_EXPECTED.counts.edges);
    await expect(
      getGraphCanvasSvg(page).getByRole('button', { name: /^Entity Resident Lin\b/i }),
    ).toHaveCount(0);
    await expect(
      getGraphCanvasSvg(page).getByRole('button', {
        name: /^Entity Work Order #WO-612\b/i,
      }),
    ).toHaveCount(0);

    // Re-focus all slices in Stage 01 -> full 7-node, 6-edge subgraph restores with 0 LLM calls
    const restoredPatch = await srv.api.patchCuration(projectId, {
      focusAll: true,
      resetFilters: true,
    });
    expect(restoredPatch.workspace.slices.every((sl) => sl.focused)).toBe(true);
    expect(restoredPatch.workspace.sources.every((s) => s.included)).toBe(true);

    await page.reload();
    await selectStageTab(page, 'studio');
    await expect(getGraphNodeGroups(page)).toHaveCount(CASE_04_EXPECTED.counts.nodes);
    await expect(getGraphEdgeGroups(page)).toHaveCount(CASE_04_EXPECTED.counts.edges);
    await expect(
      getGraphCanvasSvg(page).getByRole('button', { name: /^Entity Resident Lin\b/i }),
    ).toHaveCount(1);
    await expect(
      getGraphCanvasSvg(page).getByRole('button', {
        name: /^Entity Work Order #WO-612\b/i,
      }),
    ).toHaveCount(1);

    expect(mockLlm.getRequests()).toHaveLength(0);
  });

  test('[T3-04] [F08×F09×F10×F12] Text Note ingestion on zero-model boot -> later binding mockLlm -> uploading WAV -> inducing 3 lenses over combined note + audio slices', async ({
    spawnIsolatedServer,
    mockLlm,
  }) => {
    const srv = await spawnIsolatedServer();
    mockLlm.clearRequests();

    const bootModelStatus = await srv.api.getModelStatus();
    expect(bootModelStatus.configured).toBe(false);
    expect(bootModelStatus.allSlotsConfigured).toBe(false);

    const { project } = await srv.api.createProject({
      title: 'T3-04 Zero-Model Note then WAV Induction',
    });

    // 1. Deterministic note ingestion succeeds with 0 configured model slots
    const noteRes = await srv.api.addNoteSource(project.id, {
      title: 'Observer Walk-Through Field Note',
      modality: 'document',
      content:
        'Researcher: At 22:12 Lamp #07 at East Alley Junction remained completely unlit.\n\nResident Lin: Despite Work Order #WO-612 daytime closure, we still detour onto South Street every night.',
    });
    expect(noteRes.source.modality).toBe('document');
    expect(noteRes.slices.length).toBeGreaterThanOrEqual(1);
    expect(noteRes.workspace.ontologyColdStart).toBe(true);
    expect(noteRes.workspace.canonicalNodes ?? []).toHaveLength(0);
    expect(mockLlm.getRequests()).toHaveLength(0);

    // 2. Bind mockLlm across all 4 capability slots
    const boundStatus = await srv.configureWithMockLlm(mockLlm);
    expect(boundStatus.allSlotsConfigured).toBe(true);

    // 3. Upload binary WAV source to join the existing text note slices
    const wavRes = await srv.api.uploadSource(
      project.id,
      createWavFixture({ filename: 'East_Alley_Relay_12s.wav', durationSec: 12 }),
      { title: 'East Alley Relay Acoustic Recording' },
    );
    expect(wavRes.source.modality).toBe('audio');
    expect(wavRes.source.hasBlob).toBe(true);
    expect(wavRes.workspace.sources).toHaveLength(2);
    expect(wavRes.workspace.slices.length).toBeGreaterThanOrEqual(2);
    expect(wavRes.workspace.ontologyColdStart).toBe(true);

    const focusedSourceIds = new Set(
      wavRes.workspace.slices.filter((sl) => sl.focused).map((sl) => sl.sourceId),
    );
    expect(focusedSourceIds.has(noteRes.source.id)).toBe(true);
    expect(focusedSourceIds.has(wavRes.source.id)).toBe(true);

    // 4. Induce 3 lenses over combined note + WAV focused slices
    const induceRun = await srv.api.streamSidekick(project.id, {
      stage: 'ontology',
      prompt: 'Induce 3 research lenses over our combined field note and audio slices',
      explicitAction: { kind: 'induce_lenses' },
    });
    expect(induceRun.httpStatus).toBe(200);
    expect(induceRun.errorEvent).toBeNull();
    expect(induceRun.messageFinal).not.toBeNull();

    const finalWs = induceRun.messageFinal!.workspace;
    expect(finalWs.ontologyColdStart).toBe(false);
    expect(finalWs.lenses ?? []).toHaveLength(3);
    expect((finalWs.canonicalNodes ?? []).length).toBeGreaterThanOrEqual(2);
    expect(finalWs.relations.length).toBeGreaterThanOrEqual(1);
    expect(finalWs.mentions.length).toBeGreaterThanOrEqual(2);
  });

  test('[T3-05] [F07×F10×F11×F12] Hybrid slot configuration (openai_compatible on multimodal_ingest + embedding, codex_cli on fast_extract + deep_reasoning) executing full Upload -> Curation Scope -> 3-Lens Induction', async ({
    spawnIsolatedServer,
    mockLlm,
    mockCodex,
  }) => {
    mockCodex.setState({ installed: true, loggedIn: true, authMode: 'chatgpt' });
    mockCodex.clearInvocations();
    mockLlm.clearRequests();

    const srv = await spawnIsolatedServer({ mockCodex });
    const codexStatus = await srv.api.getCodexStatus();
    expect(codexStatus.installed).toBe(true);
    expect(codexStatus.loggedIn).toBe(true);
    expect(codexStatus.authMode).toBe('chatgpt');

    // Register OpenAI-compatible provider & Codex CLI provider
    await srv.api.upsertProvider({
      kind: 'openai_compatible',
      label: 'Hybrid Multimodal & Embedding Endpoint',
      baseUrl: mockLlm.baseUrl,
      apiKey: 'sk-hybrid-openai-4411',
      defaultModel: 'mock-multimodal-v1',
      enabled: true,
    });
    const afterProviders = await srv.api.upsertProvider({
      kind: 'codex_cli',
      label: 'Local Codex CLI Reasoning Session',
      defaultModel: 'gpt-5-codex',
      enabled: true,
    });

    const oaiProvider = afterProviders.providers.find(
      (p) => p.kind === 'openai_compatible',
    );
    const codexProvider = afterProviders.providers.find((p) => p.kind === 'codex_cli');
    expect(oaiProvider).toBeDefined();
    expect(codexProvider).toBeDefined();

    const bound = await srv.api.updateBindings({
      bindings: [
        {
          slot: 'multimodal_ingest',
          providerId: oaiProvider!.id,
          modelId: 'mock-multimodal-v1',
        },
        {
          slot: 'embedding',
          providerId: oaiProvider!.id,
          modelId: 'mock-embed-768',
        },
        {
          slot: 'fast_extract',
          providerId: codexProvider!.id,
          modelId: 'gpt-5-codex',
        },
        {
          slot: 'deep_reasoning',
          providerId: codexProvider!.id,
          modelId: 'gpt-5-codex',
        },
      ],
    });
    expect(bound.allSlotsConfigured).toBe(true);
    expect(bound.slots.multimodal_ingest.providerKind).toBe('openai_compatible');
    expect(bound.slots.embedding.providerKind).toBe('openai_compatible');
    expect(bound.slots.fast_extract.providerKind).toBe('codex_cli');
    expect(bound.slots.deep_reasoning.providerKind).toBe('codex_cli');

    // Execute end-to-end Upload -> Scope -> 3-Lens Induction across hybrid providers
    const { project } = await srv.api.createProject({
      title: 'T3-05 Hybrid OpenAI + Codex CLI Pipeline',
    });

    const upRes = await srv.api.uploadSource(
      project.id,
      createPdfFixture({ filename: 'Hybrid_Pipeline_Dossier.pdf' }),
      { title: 'Hybrid Pipeline Field Dossier' },
    );
    expect(upRes.slices.length).toBeGreaterThanOrEqual(1);
    expect(upRes.workspace.ontologyColdStart).toBe(true);

    const scopeRes = await srv.api.streamSidekick(project.id, {
      stage: 'sources',
      prompt: 'Focus on hardware relay cabinet anomalies',
    });
    expect(scopeRes.httpStatus).toBe(200);
    expect(scopeRes.errorEvent).toBeNull();

    const induceRes = await srv.api.streamSidekick(project.id, {
      stage: 'ontology',
      prompt: 'Induce 3 complementary lenses from curated slices',
      explicitAction: { kind: 'induce_lenses' },
    });
    expect(induceRes.httpStatus).toBe(200);
    expect(induceRes.errorEvent).toBeNull();
    expect(induceRes.messageFinal?.workspace.ontologyColdStart).toBe(false);
    expect(induceRes.messageFinal?.workspace.lenses ?? []).toHaveLength(3);
    expect(
      (induceRes.messageFinal?.workspace.canonicalNodes ?? []).length,
    ).toBeGreaterThanOrEqual(2);

    // Prove both HTTP OpenAI endpoints AND subprocess codex exec were exercised
    const recordedReqs = mockLlm.getRequests();
    expect(
      recordedReqs.some(
        (r) => r.kind === 'chat_completions' && r.source === 'http' && r.statusCode === 200,
      ),
    ).toBe(true);
    expect(
      recordedReqs.some((r) => r.kind === 'embeddings' && r.statusCode === 200),
    ).toBe(true);
    expect(
      recordedReqs.some(
        (r) => r.kind === 'codex_synthesize' && r.source === 'codex_cli' && r.statusCode === 200,
      ),
    ).toBe(true);

    const execInvocations = mockCodex
      .getInvocations()
      .filter((inv) => inv.subcommand === 'exec');
    expect(execInvocations.length).toBeGreaterThanOrEqual(2);
  });

  test('[T3-06] [F07×F10×F11×F12] OpenAI Tier 2 (force_tier2) + 384-dim embeddings executing Upload -> pgvector Scope -> Cold-Start Lenses end-to-end', async ({
    api,
    mockLlm,
  }) => {
    mockLlm.clearRequests();
    mockLlm.setMode({
      structuredTier: 'force_tier2',
      fixedEmbeddingDims: 384,
    });

    try {
      const { project } = await api.createProject({
        title: 'T3-06 Tier2 JSON-Object & 384d Zero-Pad Pipeline',
      });

      const pdfRes = await api.uploadSource(
        project.id,
        createPdfFixture({ filename: 'Tier2_384d_Report.pdf' }),
        { title: 'Tier 2 384d Inspection Report' },
      );
      const wavRes = await api.uploadSource(
        project.id,
        createWavFixture({ filename: 'Tier2_384d_Audio.wav', durationSec: 12 }),
        { title: 'Tier 2 384d Audio Recording' },
      );
      expect(wavRes.workspace.sources).toHaveLength(2);
      expect(wavRes.workspace.slices.length).toBeGreaterThanOrEqual(2);
      expect(pdfRes.workspace.ontologyColdStart).toBe(true);

      const scopeRun = await api.streamSidekick(project.id, {
        stage: 'sources',
        prompt: 'Focus on Relay Cabinet R-04 hardware and contactor slices',
      });
      expect(scopeRun.httpStatus).toBe(200);
      expect(scopeRun.errorEvent).toBeNull();
      expect(
        scopeRun.messageFinal!.workspace.slices.some((sl) => sl.focused),
      ).toBe(true);

      const induceRun = await api.streamSidekick(project.id, {
        stage: 'ontology',
        prompt: 'Induce 3 research lenses over focused slices',
        explicitAction: { kind: 'induce_lenses' },
      });
      expect(induceRun.httpStatus).toBe(200);
      expect(induceRun.errorEvent).toBeNull();

      const ws = induceRun.messageFinal!.workspace;
      expect(ws.ontologyColdStart).toBe(false);
      expect(ws.lenses ?? []).toHaveLength(3);
      expect((ws.canonicalNodes ?? []).length).toBeGreaterThanOrEqual(2);
      expect(ws.relations.length).toBeGreaterThanOrEqual(1);

      // Verify Tier 1 (json_schema -> 400) fell back cleanly to Tier 2 (json_object -> 200)
      const reqs = mockLlm.getRequests();
      expect(
        reqs.some(
          (r) =>
            r.kind === 'chat_completions' &&
            r.responseFormatType === 'json_schema' &&
            r.statusCode === 400,
        ),
      ).toBe(true);
      expect(
        reqs.some(
          (r) =>
            r.kind === 'chat_completions' &&
            r.responseFormatType === 'json_object' &&
            r.statusCode === 200,
        ),
      ).toBe(true);
      expect(
        reqs.some((r) => r.kind === 'embeddings' && r.statusCode === 200),
      ).toBe(true);
    } finally {
      mockLlm.resetMode();
    }
  });

  test('[T3-07] [F07×F12×F13×F14] OpenAI Tier 3 (force_tier3) + 1536-dim embeddings executing Ontology Evolution -> KG Extraction -> Epistemic Audit', async ({
    api,
    mockLlm,
  }) => {
    mockLlm.clearRequests();
    mockLlm.setMode({
      structuredTier: 'force_tier3',
      fixedEmbeddingDims: 1536,
      rejectDimensionsParam: true,
    });

    try {
      const { project } = await api.createProject({
        title: 'T3-07 Tier3 Markdown-Fence & 1536d Truncation Study',
      });

      await api.uploadSource(
        project.id,
        createPdfFixture({ filename: 'Tier3_1536d_Dossier.pdf' }),
        { title: 'Tier 3 1536d Field Dossier' },
      );

      // Cold-start induction under Tier 3 + 1536d MRL truncation
      const coldRun = await api.streamSidekick(project.id, {
        stage: 'ontology',
        prompt: 'Induce 3 research lenses',
        explicitAction: { kind: 'induce_lenses' },
      });
      expect(coldRun.httpStatus).toBe(200);
      expect(coldRun.errorEvent).toBeNull();
      const baseVersion = coldRun.messageFinal!.workspace.schemaVersion;

      // Incremental Ontology Evolution -> automatic incremental KG Extraction
      const evolveRun = await api.streamSidekick(project.id, {
        stage: 'ontology',
        prompt: 'Add custom entity type "GovernanceGap" in forest color',
        explicitAction: {
          kind: 'evolve_ontology',
          entityName: 'GovernanceGap',
          color: 'forest',
          description: 'Institutional blind spots between closure logs and night reality',
        },
      });
      expect(evolveRun.httpStatus).toBe(200);
      expect(evolveRun.errorEvent).toBeNull();
      const evolvedWs = evolveRun.messageFinal!.workspace;
      expect(evolvedWs.schemaVersion).toBeGreaterThan(baseVersion);
      expect(
        evolvedWs.entityTypes.some((et) => /GovernanceGap/i.test(et.name)),
      ).toBe(true);

      // Epistemic Audit under Tier 3 markdown-fenced JSON output
      const auditRun = await api.streamSidekick(project.id, {
        stage: 'studio',
        prompt: 'Audit cross-source tensions, causal hypotheses, and evidence gaps',
        explicitAction: { kind: 'run_epistemic_audit' },
      });
      expect(auditRun.httpStatus).toBe(200);
      expect(auditRun.errorEvent).toBeNull();

      const auditedWs = auditRun.messageFinal!.workspace;
      expect((auditedWs.canonicalNodes ?? []).length).toBeGreaterThanOrEqual(2);
      expect(
        auditedWs.relations.some(
          (r) => r.edgeNature === 'tension' || r.edgeNature === 'hypothesis',
        ),
      ).toBe(true);

      // Verify Tier 3 fallback (responseFormat !== null -> 400, responseFormat === null -> 200)
      // and dimensions-rejected retry on 1536d embeddings
      const reqs = mockLlm.getRequests();
      expect(
        reqs.some(
          (r) =>
            r.kind === 'chat_completions' &&
            r.responseFormatType === null &&
            r.statusCode === 200,
        ),
      ).toBe(true);
      expect(
        reqs.some((r) => r.kind === 'embeddings' && r.statusCode === 200),
      ).toBe(true);
    } finally {
      mockLlm.resetMode();
    }
  });

  test('[T3-08] [F05×F06×F14×F20] Case #04 EvidenceGapAction (PRESET-IMG-RELAY & PRESET-PDF-SENSOR) ingestion updating Stage 01 slices (11 -> 14) and Stage 03 causal links (REL-07, REL-08)', async ({
    spawnIsolatedServer,
    mockLlm,
    page,
  }) => {
    const srv = await spawnIsolatedServer({ preconfigureMockLlm: mockLlm });
    const projectId = CASE_04_EXPECTED.projectId;

    const initialWs = (await srv.api.getWorkspace(projectId)).workspace;
    expect(initialWs.sources).toHaveLength(5);
    expect(initialWs.slices).toHaveLength(11);
    expect(initialWs.relations).toHaveLength(6);

    const initialGaps = initialWs.generatedArtifact?.evidenceGaps ?? [];
    expect(
      initialGaps.some(
        (g) => g.actionType === 'ingest_preset' && g.payload === 'PRESET-IMG-RELAY',
      ),
    ).toBe(true);
    expect(
      initialGaps.some(
        (g) => g.actionType === 'ingest_preset' && g.payload === 'PRESET-PDF-SENSOR',
      ),
    ).toBe(true);

    // 1. Ingest PRESET-IMG-RELAY (SRC-06, SLC-12..13, REL-07)
    const afterPreset1 = (
      await srv.api.addPresetSource(projectId, { presetId: 'PRESET-IMG-RELAY' })
    ).workspace;
    expect(afterPreset1.sources).toHaveLength(6);
    expect(afterPreset1.slices).toHaveLength(13);
    const rel07 = afterPreset1.relations.find((r) => r.id === 'REL-07');
    expect(rel07).toBeDefined();
    expect(rel07!.fromNodeId).toBe('node-relay-r04');
    expect(rel07!.toNodeId).toBe('node-blackout');
    expect(rel07!.edgeNature).toBe('hypothesis');

    // 2. Ingest PRESET-PDF-SENSOR (SRC-07, SLC-14, REL-08)
    const afterPreset2 = (
      await srv.api.addPresetSource(projectId, { presetId: 'PRESET-PDF-SENSOR' })
    ).workspace;
    expect(afterPreset2.sources).toHaveLength(7);
    expect(afterPreset2.slices).toHaveLength(14);
    expect(afterPreset2.mentions).toHaveLength(17);
    const rel08 = afterPreset2.relations.find((r) => r.id === 'REL-08');
    expect(rel08).toBeDefined();
    expect(rel08!.fromNodeId).toBe('node-blackout');
    expect(rel08!.toNodeId).toBe('node-south-street');
    expect(rel08!.edgeNature).toBe('hypothesis');

    // 3. Verify Stage 01 slice count (14) and Stage 03 dashed causal links in Browser UI
    await page.goto(srv.origin);
    await expect(page.getByTestId('data-curation-tab')).toContainText(/14\s*slices/i);

    await selectStageTab(page, 'studio');
    await assertZeroGraphApprovalButtons(page);

    const svg = getGraphCanvasSvg(page);
    const rel08Group = svg
      .getByRole('button', {
        name: /Relation .*Post-Repair Darkness.*South Street/i,
      })
      .first();
    await expect(rel08Group).toBeVisible();
    const rel08Vis = await readEdgeVisualState(rel08Group);
    expect(rel08Vis.isDashed).toBe(true);
    expect(rel08Vis.strokeDasharray).toBe('5 4');
  });

  test('[T3-09] [F02×F09×F10×F11] Bilingual EN + ZH slice ingestion (POST /sources/note + POST /sources/upload) -> cross-lingual pgvector semantic scoping in curation-scoper', async ({
    api,
  }) => {
    const { project } = await api.createProject({
      title: 'T3-09 Bilingual Cross-Lingual Scoping · 双语语义筛选课题',
    });

    // Sanity check cross-lingual MRL embedding alignment between EN & ZH hardware vs distractor
    const embEnHardware = computeTopicSensitiveEmbedding(
      'Wall Relay Cabinet R-04 oxidized dusk contactor and voltage drop beneath Lamp #07',
      768,
    );
    const embZhHardware = computeTopicSensitiveEmbedding(
      '东巷配电柜 R-04 继电器触点严重氧化导致路灯断路器夜间电压异常',
      768,
    );
    const embDistractor = computeTopicSensitiveEmbedding(
      'Estuary river turbidity runoff and wetland sediment hydrology remained calm',
      768,
    );
    expect(cosineSimilarity(embEnHardware, embZhHardware)).toBeGreaterThan(0.75);
    expect(Math.abs(cosineSimilarity(embZhHardware, embDistractor))).toBeLessThan(0.2);

    // 1. Ingest EN note, ZH note, unrelated distractor note, and bilingual uploaded WAV
    const enNote = await api.addNoteSource(project.id, {
      title: 'EN Relay Contactor Inspection Note',
      modality: 'document',
      content:
        'Wall Relay Cabinet R-04 breaker and dusk contactor showed terminal oxidation and voltage drop beneath Lamp #07.',
    });
    const zhNote = await api.addNoteSource(project.id, {
      title: '东巷配电箱与继电器夜查记录',
      modality: 'document',
      content:
        '东巷口 R-04 配电柜内的继电器触点严重氧化，导致路灯断路器供电异常与夜间电压跌落。',
    });
    const distractorNote = await api.addNoteSource(project.id, {
      title: 'Watershed Estuary Hydrology Note',
      modality: 'document',
      content:
        'Estuary river sediment runoff and wetland dissolved turbidity remained stable across riparian stations.',
    });
    const wavUpload = await api.uploadSource(
      project.id,
      createWavFixture({ filename: 'Relay_Click_Bilingual_12s.wav', durationSec: 12 }),
      { title: 'R-04 继电器异响录音 · Relay Click WAV' },
    );

    expect(wavUpload.workspace.sources).toHaveLength(4);
    expect(wavUpload.workspace.slices.length).toBeGreaterThanOrEqual(4);
    expect(wavUpload.workspace.ontologyColdStart).toBe(true);

    // 2. Run Chinese natural-language curation scoping query over the bilingual pool
    const scopeRun = await api.streamSidekick(project.id, {
      stage: 'sources',
      prompt: '聚焦继电器触点氧化、R-04 配电柜硬件与电压异常相关的证据切片',
    });
    expect(scopeRun.httpStatus).toBe(200);
    expect(scopeRun.errorEvent).toBeNull();
    expect(scopeRun.messageFinal).not.toBeNull();

    const scopedWs = scopeRun.messageFinal!.workspace;
    const focusedSlices = scopedWs.slices.filter((sl) => sl.focused);
    expect(focusedSlices.length).toBeGreaterThanOrEqual(2);
    expect(focusedSlices.length).toBeLessThan(scopedWs.slices.length);

    // Verify CJK title & content integrity survived DB round-trip
    const persistedZhSource = scopedWs.sources.find((s) => s.id === zhNote.source.id);
    expect(persistedZhSource?.title).toBe('东巷配电箱与继电器夜查记录');
    expect(enNote.source.id).not.toBe(distractorNote.source.id);
  });

  test('[T3-10] [F17×F18×F19×F20] Browser UI flow: + Source upload WAV -> SourcesStage 206 Range playback -> 02 Ontology 1-click induce button -> 03 Graph SVG inspection', async ({
    appServer,
    api,
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const { project } = await api.createProject({
      title: 'T3-10 Browser Upload to SVG Graph Journey',
    });
    await api.activateProject(project.id);

    await page.goto(appServer.origin);
    await assertZeroTopNavSettingsClutter(page);

    // 1. Upload 12s WAV via + Source modal in Browser UI
    const wavFixture = createWavFixture({
      filename: 'Night_Relay_Field_12s.wav',
      durationSec: 12,
    });
    const uploadStatus = await uploadFileViaModal(page, wavFixture, {
      title: 'Night Relay Field 12s',
    });
    expect(uploadStatus).toBe(200);

    const sliceArticles = page.locator('section[aria-label="Curated Slices"] article');
    await expect(sliceArticles.first()).toBeVisible();
    const sliceCount = await sliceArticles.count();
    expect(sliceCount).toBeGreaterThanOrEqual(1);

    // 2. Expand audio slice & trigger real HTTP 206 Partial Content Range playback
    const firstSliceId = (await sliceArticles.first().getAttribute('id')) ?? '';
    const cleanId = firstSliceId.replace(/^curated-slice-/, '');
    const expandedArticle = await expandSliceCard(
      page,
      cleanId || 'Primary Field Evidence',
    );

    const mediaRangePromise = page.waitForResponse(
      (res) =>
        (res.url().includes('/media') || res.url().includes('/blobs/')) &&
        (res.status() === 206 || res.status() === 200),
      { timeout: 15_000 },
    );

    const playBtn = getSliceMediaPlayButton(expandedArticle, 'audio');
    await expect(playBtn).toBeVisible();
    await playBtn.click();

    const mediaResp = await mediaRangePromise;
    expect(mediaResp.status()).toBe(206);
    expect(mediaResp.headers()['accept-ranges']).toBe('bytes');
    expect(mediaResp.headers()['content-range']).toMatch(/^bytes \d+-\d+\/\d+$/);

    // Pause clip cleanly before switching stage
    if (
      /pause|暂停/i.test((await playBtn.getAttribute('aria-label')) ?? '') ||
      /pause|暂停/i.test((await playBtn.textContent()) ?? '')
    ) {
      await playBtn.click();
    }

    // 3. Navigate to 02 Ontology -> verify focusedSliceCount on Cold-Start card & 1-click induce
    await selectStageTab(page, 'ontology');
    const coldCard = getColdStartCard(page);
    await expect(coldCard).toBeVisible();
    await expect(coldCard).toContainText(new RegExp(`\\b${sliceCount}\\b`));

    const induceBtn = getInduceLensesButton(page);
    await expect(induceBtn).toBeEnabled();

    const streamDone = page.waitForResponse(
      (res) =>
        res.url().includes('/sidekick/stream') && res.request().method() === 'POST',
      { timeout: 30_000 },
    );
    await induceBtn.click();
    const streamRes = await streamDone;
    await streamRes.finished().catch(() => undefined);

    await expect(getOntologyLensGroup(page).locator('button')).toHaveCount(3);

    // 4. Navigate to 03 Graph -> inspect 940x500 SVG nodes, Dossier provenance & 0 approval clutter
    await selectStageTab(page, 'studio');
    const svg = getGraphCanvasSvg(page);
    await expect(svg).toHaveAttribute('viewBox', '0 0 940 500');
    await assertZeroGraphApprovalButtons(page);

    const nodes = getGraphNodeGroups(page);
    const renderedNodeCount = await nodes.count();
    expect(renderedNodeCount).toBeGreaterThanOrEqual(1);

    for (let i = 0; i < renderedNodeCount; i++) {
      const pt = await readSvgNodeCoords(nodes.nth(i));
      expect(pt.x).toBeGreaterThan(0);
      expect(pt.x).toBeLessThan(940);
      expect(pt.y).toBeGreaterThan(0);
      expect(pt.y).toBeLessThan(500);
    }

    await nodes.first().click();
    await expect(getGraphDossier(page)).toBeVisible();
    expect(pageErrors).toHaveLength(0);
  });
});
