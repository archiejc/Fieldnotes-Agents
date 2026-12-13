import type { Page } from '@playwright/test';
import {
  assertGraphNodesInViewBox,
  assertTopNavSettings,
  assertZeroGraphApprovalButtons,
  createMp4Fixture,
  createPdfFixture,
  createPngFixture,
  createWavFixture,
  ensureSidekickThreadOpen,
  expect,
  exportProjectJsonViaUi,
  getCueFilterList,
  getGraphDossier,
  getGraphEdgeGroups,
  getGraphNodeById,
  getGraphNodeByName,
  getGraphNodeGroups,
  getOntologyLensGroup,
  getSidekickDock,
  getSliceMediaPlayButton,
  getStageTab,
  getThemeFilterList,
  openAddSourceModal,
  openThemesDrawer,
  openWorkbench,
  pasteNoteViaModal,
  readEdgeVisualState,
  selectGraphEdge,
  selectStageTab,
  sendSidekickPromptViaUi,
  test,
  uploadFileViaModal,
  type MediaFixturePayload,
} from '../helpers/fixtures';
import {
  createAndActivateBlankProjectInUi,
  induceThreeLensesFromStage02Ui,
  playExcerptAndCheckRange,
  switchLens,
  triggerMarkdownDownloadViaUi,
} from './journey';

async function dropMediaInModal(page: Page, media: MediaFixturePayload, title: string) {
  const modal = await openAddSourceModal(page);
  await modal.getByTestId('upload-dropzone').evaluate((target, { name, mimeType, data }) => {
    const transfer = new DataTransfer();
    const bytes = Uint8Array.from(atob(data), (value) => value.charCodeAt(0));
    transfer.items.add(new File([bytes], name, { type: mimeType }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }));
  }, { name: media.filename, mimeType: media.mimeType, data: media.buffer.toString('base64') });
  await expect(modal.getByTestId('upload-dropzone')).toContainText(media.filename);
  await modal.getByLabel('Custom Title (Optional)').fill(title);
  const [response] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().endsWith('/sources/upload') && r.request().method() === 'POST',
      { timeout: 30_000 },
    ),
    modal.getByTestId('upload-source-submit').click(),
  ]);
  expect(response.status()).toBe(200);
  await expect(modal).toBeHidden();
}

test.describe('Tier 4 Real-World Researcher Journeys — Clinical, Urban, Mobility, Cold-Chain, Pedagogy, Ecology & Transit', () => {
  test.setTimeout(120_000);

  test('[T4-01] Hospital Night-Shift Handoff Audit: blank project, multimodal clinical upload, HTTP 206 WAV Range review, 3-lens induction, ward entity merge, and v1->v2 brief Markdown export', async ({
    page,
    appServer,
    api,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    // 1. Create the first project from the welcome screen
    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      api,
      'Hospital Night-Shift Handoff Audit',
    );
    await assertTopNavSettings(page);

    // 2. Upload Clinical Chart PDF + Nurse Handoff WAV + Ward Whiteboard PNG
    const clinicalPdf = createPdfFixture({
      filename: 'Ward_4B_Night_Chart_Handoff.pdf',
      title: 'Ward 4B Night-Shift Clinical Medication & Vitals Log',
      paragraphs: [
        'Chart Entry 01:15: Ward 4B night nurse logged heparin pump check signed off at 01:00.',
        'Table 1: Bed 12 | Infusion Status: Signed | Bedside Pump Alarm: Unresolved chatter at 02:10.',
        'Footnote: Night-shift handoff memo noted secondary telemetry monitor left uncalibrated.',
      ],
    });
    const handoffWav = createWavFixture({
      filename: 'Nurse_Shift_Handoff_0215.wav',
      durationSec: 12,
      baseFreqHz: 340,
    });
    const whiteboardPng = createPngFixture({
      filename: 'Ward_4B_Whiteboard_Snapshot.png',
      highlights: [
        { x: 14, y: 16, w: 34, h: 30, r: 239, g: 68, b: 68 },
        { x: 56, y: 44, w: 30, h: 34, r: 59, g: 130, b: 246 },
      ],
    });

    expect(
      await uploadFileViaModal(page, clinicalPdf, { title: 'Ward 4B Clinical Chart PDF' }),
    ).toBe(200);

    expect(
      await uploadFileViaModal(page, handoffWav, { title: 'Nurse Night Handoff WAV' }),
    ).toBe(200);

    expect(
      await uploadFileViaModal(page, whiteboardPng, { title: 'Ward Whiteboard Photo PNG' }),
    ).toBe(200);

    // 3. Verify strict Curate-First gating in Stage 01
    await expect(getStageTab(page, 'sources')).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('data-curation-tab')).toBeVisible();

    const curatedExport = await api.exportProject(projectId);
    expect(curatedExport.sources).toHaveLength(3);
    expect(curatedExport.slices.length).toBeGreaterThanOrEqual(3);
    for (const sl of curatedExport.slices) {
      expect(sl.boundary.trim().length).toBeGreaterThan(10);
      expect(sl.signals.length).toBeGreaterThan(0);
    }
    expect(curatedExport.project.ontologyColdStart).toBe(true);
    expect(curatedExport.project.schemaVersion).toBe(0);
    expect(curatedExport.knowledgeGraph.canonicalNodes).toHaveLength(0);
    expect(curatedExport.knowledgeGraph.relations).toHaveLength(0);

    // 4. Play Nurse Handoff WAV slice in Stage 01 and verify HTTP 206 Partial Content Range
    const wavSource = curatedExport.sources.find((s) => s.modality === 'audio');
    expect(wavSource).toBeDefined();
    expect(wavSource?.hasBlob).toBe(true);
    const wavSlice = curatedExport.slices.find(
      (s) => s.sourceId === wavSource!.id && Array.isArray(s.audioRangeSec),
    );
    expect(wavSlice).toBeDefined();

    await playExcerptAndCheckRange(page, wavSource!.id, wavSlice!.id, 'audio');
    const directRange = await api.fetchSourceMedia(projectId, wavSource!.id, 'bytes=0-4095');
    expect(directRange.status).toBe(206);
    expect(directRange.acceptRanges).toBe('bytes');
    expect(directRange.contentRange).toMatch(/^bytes 0-4095\/\d+$/);
    expect(directRange.body.byteLength).toBe(4096);

    // 5. Stage 02: 1-click induce 3 complementary clinical research lenses
    await induceThreeLensesFromStage02Ui(page, api, projectId, 3);

    // 6. Stage 03: Inspect graph & merge duplicate ward entities via Sidekick natural language
    await selectStageTab(page, 'studio');
    await assertZeroGraphApprovalButtons(page);

    const beforeMergeExport = await api.exportProject(projectId);
    const activeNodesBefore = beforeMergeExport.knowledgeGraph.canonicalNodes.filter(
      (n) => n.mergedIntoId === null,
    );
    expect(activeNodesBefore.length).toBeGreaterThanOrEqual(2);
    const [dupWardNode, canonicalWardNode] = activeNodesBefore;

    await sendSidekickPromptViaUi(
      page,
      `Merge duplicate ward entity "${dupWardNode.canonicalName}" (${dupWardNode.id}) into "${canonicalWardNode.canonicalName}" (${canonicalWardNode.id})`,
    );

    await expect
      .poll(
        async () => {
          const exp = await api.exportProject(projectId);
          const hasMergeLock = exp.knowledgeGraph.overrides.some(
            (ov) => ov.overrideKind === 'merge_node' && ov.active,
          );
          const remainingActive = exp.knowledgeGraph.canonicalNodes.filter(
            (n) => n.mergedIntoId === null,
          ).length;
          return {
            hasMergeLock,
            mergedReduced: remainingActive < activeNodesBefore.length,
          };
        },
        { timeout: 20_000 },
      )
      .toEqual({ hasMergeLock: true, mergedReduced: true });

    // 7. Draft v1 clinical brief & refine section 2 to v2 via Sidekick
    await sendSidekickPromptViaUi(
      page,
      'Synthesize a grounded clinical handoff framework brief from the active ward knowledge graph',
    );

    let v1ArtifactId = '';
    await expect
      .poll(
        async () => {
          const { artifacts } = await api.listArtifacts(projectId);
          const v1 = artifacts.find((a) => (a.versionNo ?? 1) === 1);
          if (v1?.id) v1ArtifactId = v1.id;
          return Boolean(v1);
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    await sendSidekickPromptViaUi(
      page,
      'Rewrite section 2 of the clinical brief to emphasize bedside infusion pump alarm root causes and verified handoff protocol',
    );

    let v2ArtifactId = '';
    await expect
      .poll(
        async () => {
          const { artifacts } = await api.listArtifacts(projectId);
          const v2 = artifacts.find((a) => (a.versionNo ?? 0) >= 2);
          if (v2?.id) {
            v2ArtifactId = v2.id;
            return {
              hasV2: true,
              linkedToV1: v2.parentArtifactId === v1ArtifactId,
            };
          }
          return { hasV2: false, linkedToV1: false };
        },
        { timeout: 20_000 },
      )
      .toEqual({ hasV2: true, linkedToV1: true });

    await ensureSidekickThreadOpen(page);
    await expect(getSidekickDock(page)).toContainText(/v2|version\s*2|第\s*2\s*版/i);

    // 8. Download traced Markdown from UI and verify KG provenance trace
    const uiMd = await triggerMarkdownDownloadViaUi(page);
    expect(uiMd.suggestedFilename.toLowerCase()).toMatch(/\.(md|markdown)$/);
    expect(uiMd.markdown).toContain('# ');
    expect(uiMd.markdown.length).toBeGreaterThan(120);

    const apiMd = await api.downloadArtifactMarkdown(projectId, v2ArtifactId);
    expect(apiMd.contentType).toContain('text/markdown');
    expect(apiMd.markdown).toMatch(/Verified KG Trace|Grounded/i);
    expect(pageErrors).toEqual([]);
  });

  test('[T4-02] Urban Heat-Island Elderly Mobility Study: MP4 + thermal PNG + interview note, dynamic projectThemes, 206 video Range, semantic scoping, <10ms lens switch, responsive SVG coords, 0 approval buttons, and design deliverable', async ({
    page,
    appServer,
    api,
    mockLlm,
  }) => {
    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      api,
      'Urban Heat-Island Elderly Mobility Study',
    );

    // 1. Upload street walk MP4 + thermal facade PNG + paste elderly resident interview note
    const streetWalkMp4 = createMp4Fixture({
      filename: 'Sunlit_Boulevard_Elderly_Detour_12s.mp4',
      durationSec: 12,
    });
    const thermalPng = createPngFixture({
      filename: 'Asphalt_Canopy_Thermal_Scan.png',
      highlights: [
        { x: 20, y: 18, w: 36, h: 32, r: 249, g: 115, b: 22 },
        { x: 60, y: 52, w: 26, h: 30, r: 16, g: 185, b: 129 },
      ],
    });

    expect(
      await uploadFileViaModal(page, streetWalkMp4, {
        title: 'Midday Street Walk Video MP4',
      }),
    ).toBe(200);

    expect(
      await uploadFileViaModal(page, thermalPng, {
        title: 'Thermal CanopyRadiometry PNG',
      }),
    ).toBe(200);

    const noteRespPromise = page.waitForResponse(
      (res) => res.url().includes('/sources/note') && res.request().method() === 'POST',
      { timeout: 20_000 },
    );
    await pasteNoteViaModal(page, {
      title: 'Elder Mrs. Chen Shade-Corridor Interview',
      modality: 'document',
      content:
        'Researcher: Which street segment do older walkers avoid at 14:00?\n' +
        'Mrs. Chen: Unshaded East Alley asphalt exceeds 46C where awning brackets were removed; seniors detour along shaded South Street arcade.',
    });
    expect((await noteRespPromise).status()).toBeLessThan(300);

    // 2. Verify dynamic projectThemes (label + takeaway) in SliceDistributionChart & HTTP 206 MP4 Range playback
    const wsAfterIngest = (await api.getWorkspace(projectId)).workspace;
    expect(wsAfterIngest.sources).toHaveLength(3);
    expect((wsAfterIngest.projectThemes ?? []).length).toBeGreaterThanOrEqual(1);
    for (const theme of wsAfterIngest.projectThemes ?? []) {
      expect(theme.label.trim().length).toBeGreaterThan(0);
      expect(theme.takeaway.trim().length).toBeGreaterThan(0);
    }

    await openThemesDrawer(page);
    const firstDynamicTheme = wsAfterIngest.projectThemes![0];
    const theme = getThemeFilterList(page).getByRole('button').filter({ hasText: firstDynamicTheme.label });
    await expect(theme).toBeVisible();
    await expect(theme).toHaveAttribute('title', firstDynamicTheme.takeaway);

    const mp4Source = wsAfterIngest.sources.find((s) => s.modality === 'video');
    expect(mp4Source?.hasBlob).toBe(true);
    const mp4Slice = wsAfterIngest.slices.find(
      (s) => s.sourceId === mp4Source!.id && Array.isArray(s.videoRangeSec),
    );
    expect(mp4Slice).toBeDefined();

    await playExcerptAndCheckRange(page, mp4Source!.id, mp4Slice!.id, 'video');

    // 3. Semantic scoping via Sidekick in Stage 01
    await sendSidekickPromptViaUi(
      page,
      'Focus slices capturing pedestrian detour mobility, corridor heat exposure, and shade avoidance',
    );
    await ensureSidekickThreadOpen(page);
    await expect(getSidekickDock(page)).toContainText(/Updated\s*·|已更新|切片|slices/i);

    const wsAfterScope = (await api.getWorkspace(projectId)).workspace;
    const focusedAfterScope = wsAfterScope.slices.filter((sl) => sl.focused);
    expect(focusedAfterScope.length).toBeGreaterThanOrEqual(1);

    // 4. Induce 3 lenses & verify <10ms zero-LLM lens switch in UI
    await induceThreeLensesFromStage02Ui(page, api, projectId, 1);

    const lensPills = getOntologyLensGroup(page).getByRole('button');
    const llmReqCountBeforeSwitch = mockLlm.getRequests().length;

    const switchPayload = await switchLens(page, lensPills.nth(1));
    expect(switchPayload.elapsedMs).toBeLessThan(10);
    expect(mockLlm.getRequests().length).toBe(llmReqCountBeforeSwitch);

    // Switch back to full first lens so all extracted nodes project onto Stage 03
    await switchLens(page, lensPills.nth(0));

    // 5. Stage 03: Inspect responsive SVG coordinates & verify 0 approval buttons
    await selectStageTab(page, 'studio');
    await assertZeroGraphApprovalButtons(page);
    const coords = await assertGraphNodesInViewBox(page);
    expect(coords.length).toBeGreaterThanOrEqual(2);
    for (const [i, pt] of coords.entries()) {
      for (const prev of coords.slice(0, i)) {
        expect(Math.hypot(pt.x - prev.x, pt.y - prev.y)).toBeGreaterThan(5);
      }
    }

    const edgeGroups = getGraphEdgeGroups(page);
    if ((await edgeGroups.count()) > 0) {
      await selectGraphEdge(page, (await edgeGroups.first().getAttribute('data-edge-id'))!);
      await assertZeroGraphApprovalButtons(page);
    }

    // 6. Synthesize grounded urban cooling `design` deliverable
    await sendSidekickPromptViaUi(
      page,
      'Synthesize an urban shade corridor design deliverable grounded in the active mobility knowledge graph',
    );

    await expect
      .poll(
        async () => {
          const { artifacts } = await api.listArtifacts(projectId);
          return artifacts.length > 0 ? artifacts[0].sections.length : 0;
        },
        { timeout: 20_000 },
      )
      .toBeGreaterThanOrEqual(2);

    const { artifacts } = await api.listArtifacts(projectId);
    expect(['design', 'framework', 'custom']).toContain(artifacts[0].kind);
    await ensureSidekickThreadOpen(page);
    await expect(getSidekickDock(page)).toContainText(/Grounded in/i);
  });

  test('[T4-03] Campus Accessibility Wheelchair Fieldwork: drag-and-drop curb-cut MP4 + audit PDF, Stage 01 modality/cue filtering, custom dimension evolution, new GraphStudio instances, and portable JSON export', async ({
    page,
    appServer,
    api,
  }) => {
    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      api,
      'Campus Accessibility Wheelchair Fieldwork',
    );

    // 1. Drag-and-drop curb-cut MP4 + upload campus ADA audit PDF
    const curbCutMp4 = createMp4Fixture({
      filename: 'Science_Hall_CurbCut_Lip_12s.mp4',
      durationSec: 12,
    });
    const campusAuditPdf = createPdfFixture({
      filename: 'Campus_ADA_Slope_Audit_2026.pdf',
      title: 'North Quad Accessibility & Curb Ramp Compliance Audit',
      paragraphs: [
        'Clause 2.4: North Quad Ramp #R-04 logged compliant 1:12 slope on facilities ticket #WO-612.',
        'Table 2: Ramp #R-04 | Ticket Status: Compliant | Field Lip Height: 3.2 cm threshold step.',
      ],
    });

    await dropMediaInModal(page, curbCutMp4, 'Curb-Cut Wheelchair Traverse MP4');
    expect(
      await uploadFileViaModal(page, campusAuditPdf, { title: 'Campus ADA Audit PDF' }),
    ).toBe(200);

    // 2. Stage 01 modality & cue filtering + Reset
    await page.getByTestId('slice-detail-back-btn').click();
    for (const category of ['video', 'text', 'all']) {
      const tab = page.getByTestId(`slice-category-tab-${category}`);
      await tab.click();
      await expect(tab).toHaveAttribute('aria-pressed', 'true');
    }

    await openThemesDrawer(page);
    const cue = getCueFilterList(page).getByRole('button').first();
    await cue.click();
    await expect(cue).toHaveAttribute('aria-pressed', 'true');
    await cue.click();
    await expect(cue).toHaveAttribute('aria-pressed', 'false');

    // 3. Stage 02 cold-start lenses + conversational custom dimension evolution in Sidekick
    await induceThreeLensesFromStage02Ui(page, api, projectId, 2);

    const beforeEvolve = (await api.getWorkspace(projectId)).workspace;
    const schemaVerBefore = beforeEvolve.schemaVersion;
    const entityTypeIdsBefore = new Set(beforeEvolve.entityTypes.map((et) => et.id));

    await sendSidekickPromptViaUi(
      page,
      'Evolve ontology to add custom dimension "BarrierThreshold" with color crimson and relation "BLOCKS_WHEELCHAIR"',
    );

    let newCustomTypeId = '';
    await expect
      .poll(
        async () => {
          const exp = await api.exportProject(projectId);
          const addedType = exp.ontologyPool.entityTypes.find(
            (et) =>
              !entityTypeIdsBefore.has(et.id) ||
              /barrier|threshold/i.test(et.name) ||
              et.origin === 'user',
          );
          if (addedType) {
            newCustomTypeId = addedType.id;
          }
          return {
            schemaIncremented: exp.project.schemaVersion > schemaVerBefore,
            hasAddedType: Boolean(addedType),
          };
        },
        { timeout: 25_000 },
      )
      .toEqual({ schemaIncremented: true, hasAddedType: true });

    // 4. Verify extracted node instances for the custom dimension on GraphStudioStage
    await selectStageTab(page, 'studio');
    const afterEvolveExport = await api.exportProject(projectId);
    const customMentionsOrNodes =
      afterEvolveExport.knowledgeGraph.canonicalNodes.filter(
        (n) => n.primaryTypeId === newCustomTypeId && n.mergedIntoId === null,
      ).length +
      afterEvolveExport.knowledgeGraph.mentions.filter(
        (m) => m.entityTypeId === newCustomTypeId,
      ).length;
    expect(customMentionsOrNodes).toBeGreaterThanOrEqual(1);

    const renderedNodes = getGraphNodeGroups(page);
    expect(await renderedNodes.count()).toBeGreaterThanOrEqual(2);

    // 5. Download portable `fieldnotes-project-export-v1` JSON from TopNav
    const { download, bundle } = await exportProjectJsonViaUi(page);
    expect(download.suggestedFilename().toLowerCase()).toContain('.json');
    expect(bundle.formatVersion).toBe('fieldnotes-project-export-v1');
    expect(bundle.version).toBe('1.0');
    expect(bundle.project.id).toBe(projectId);
    expect(bundle.sources).toHaveLength(2);
    const { lenses } = bundle.ontologyPool;
    expect(lenses.filter((lens) => lens.origin === 'agent')).toHaveLength(3);
    expect(lenses.find((lens) => lens.origin === 'user')?.entityTypes.map((type) => type.id))
      .toContain(newCustomTypeId);
    expect(
      bundle.ontologyPool.entityTypes.some((et) => et.id === newCustomTypeId),
    ).toBe(true);
  });

  test('[T4-04] Cold-Chain Vaccine Transport Deviation Inquiry: PDF + WAV + PNG, solid observed vs dashed amber tension/hypothesis edges, promote lead via Sidekick, timeline v1->v2, and citation chip jump to Dossier', async ({
    page,
    appServer,
    api,
  }) => {
    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      api,
      'Cold-Chain Vaccine Transport Deviation Inquiry',
    );

    // 1. Upload Temperature Table PDF + Driver Voice Memo WAV + Pallet Seal PNG
    const tempTablePdf = createPdfFixture({
      filename: 'Reefer_Manifest_Temp_Table.pdf',
      title: 'Cold-Chain Lot #VX-204 Reefer Thermograph & Manifest',
      paragraphs: [
        'Manifest Sign-off: Lot #VX-204 arrived Dock 3 marked continuous 2C-8C compliance.',
        'Table 1: Pallet #P-07 | Dock Log: 4.1C | Internal Logger Peak: +11.8C excursion at 03:20.',
      ],
    });
    const driverWav = createWavFixture({
      filename: 'Driver_Dock_Hold_VoiceMemo.wav',
      durationSec: 12,
    });
    const palletSealPng = createPngFixture({
      filename: 'Pallet_Seal_Condensation_Evidence.png',
    });

    expect(
      await uploadFileViaModal(page, tempTablePdf, { title: 'Vaccine Temp Table PDF' }),
    ).toBe(200);
    expect(
      await uploadFileViaModal(page, driverWav, { title: 'Driver Voice Memo WAV' }),
    ).toBe(200);
    expect(
      await uploadFileViaModal(page, palletSealPng, { title: 'Pallet Seal Photo PNG' }),
    ).toBe(200);

    // 2. Induce 3 lenses & inspect GraphStudioStage solid observed vs dashed amber edges
    await induceThreeLensesFromStage02Ui(page, api, projectId, 3);
    await selectStageTab(page, 'studio');
    await assertZeroGraphApprovalButtons(page);

    const edgeGroups = getGraphEdgeGroups(page);
    const edgeGroupCount = await edgeGroups.count();
    expect(edgeGroupCount).toBeGreaterThanOrEqual(2);

    let solidObservedCount = 0;
    let dashedAmberCount = 0;
    for (let i = 0; i < edgeGroupCount; i++) {
      const vis = await readEdgeVisualState(edgeGroups.nth(i));
      if (vis.isSolid) {
        solidObservedCount += 1;
        expect(vis.strokeDasharray).toBeNull();
      }
      if (vis.isDashed) {
        dashedAmberCount += 1;
        expect(vis.strokeDasharray).toBeTruthy();
        expect(
          vis.className.includes('F59E0B') ||
            (vis.markerEnd ?? '').includes('tension'),
        ).toBe(true);
      }
    }
    expect(solidObservedCount).toBeGreaterThanOrEqual(1);
    expect(dashedAmberCount).toBeGreaterThanOrEqual(1);

    // 3. Promote confirmed hypothesis/tension lead to `observed` via Sidekick
    const wsBeforePromote = (await api.getWorkspace(projectId)).workspace;
    const leadEdge =
      wsBeforePromote.relations.find((r) => r.edgeNature === 'hypothesis') ??
      wsBeforePromote.relations.find((r) => r.edgeNature === 'tension');
    expect(leadEdge).toBeDefined();

    await sendSidekickPromptViaUi(
      page,
      `Promote edge ${leadEdge!.id} and mark as observed fact confirmed by condensation photo and voice memo`,
    );

    await expect
      .poll(
        async () => {
          const exp = await api.exportProject(projectId);
          const updatedRel = exp.knowledgeGraph.relations.find(
            (r) => r.id === leadEdge!.id,
          );
          const hasOverride = exp.knowledgeGraph.overrides.some(
            (ov) => ov.overrideKind === 'set_edge_nature' && ov.active,
          );
          return {
            edgeNature: updatedRel?.edgeNature,
            hasOverride,
          };
        },
        { timeout: 20_000 },
      )
      .toEqual({ edgeNature: 'observed', hasOverride: true });

    // 4. Draft `timeline` v1 & refine section 2 to `timeline` v2
    await api.streamSidekick(projectId, {
      prompt: 'Synthesize a cold-chain excursion timeline deliverable from the verified graph',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'timeline',
      },
    });
    await openWorkbench(page, api.origin);
    await selectStageTab(page, 'studio');

    const v1List = (await api.listArtifacts(projectId)).artifacts;
    const timelineV1 = v1List.find((a) => a.kind === 'timeline');
    expect(timelineV1).toBeDefined();
    expect(timelineV1?.versionNo).toBe(1);

    await sendSidekickPromptViaUi(
      page,
      'Rewrite section 2 of the timeline deliverable to detail the 03:20 dock hold compressor cutoff sequence',
    );

    await expect
      .poll(
        async () => {
          const { artifacts } = await api.listArtifacts(projectId);
          return artifacts.some((a) => (a.versionNo ?? 0) >= 2);
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    // 5. Click deterministic citation chip in AgentRail to jump directly to Graph Evidence Dossier
    await ensureSidekickThreadOpen(page);
    const dock = getSidekickDock(page);
    const latestWs = (await api.getWorkspace(projectId)).workspace;
    const citedNodeIds = new Set(
      (latestWs.generatedArtifact?.sections ?? []).flatMap((s) => s.citedNodeIds),
    );
    const targetNode = (latestWs.canonicalNodes ?? []).find((n) => citedNodeIds.has(n.id));
    expect(targetNode).toBeDefined();

    // Switch to Stage 01 first so clicking the citation chip proves cross-stage jump back to Stage 03 Dossier!
    await selectStageTab(page, 'sources');
    await ensureSidekickThreadOpen(page);

    const card = dock.getByTestId('sidekick-deliverable-card').last();
    const toggle = card.getByTestId('deliverable-entities-toggle');
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
    const citationChipBtn = card.getByTestId('deliverable-entity-chip')
      .filter({ hasText: targetNode!.canonicalName });
    await expect(citationChipBtn).toBeVisible();
    await citationChipBtn.click();

    await expect(getStageTab(page, 'studio')).toHaveAttribute('aria-selected', 'true');
    const dossier = getGraphDossier(page);
    await expect(dossier).toBeVisible();
    await expect(dossier).toContainText(targetNode!.canonicalName);
  });

  test('[T4-05] Bilingual Classroom Peer-Feedback Ethnography: bilingual EN/ZH note + MP4 + rubric PDF, bilingual Sidekick scoping, 3 lenses, natural-language rename & retype, and override persistence across lens switches', async ({
    page,
    appServer,
    api,
  }) => {
    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      api,
      'Bilingual Classroom Peer-Feedback Ethnography',
    );

    // 1. Paste bilingual EN/ZH ethnographic field note + upload classroom MP4 + rubric PDF
    const notePromise = page.waitForResponse(
      (res) => res.url().includes('/sources/note') && res.request().method() === 'POST',
      { timeout: 20_000 },
    );
    await pasteNoteViaModal(page, {
      title: '双语课堂同伴互评田野笔记 · Seminar Group B',
      modality: 'document',
      content:
        'Teacher Ms. Zhao (赵老师): 请结合 rubric 第 3 条给同伴草稿写具体证据反馈 / Please ground peer feedback in Rubric Criterion 3.\n' +
        'Student Maya: 我在口头讨论里指出了论据缺口，但书面互评表只勾选了笼统等级 / Oral peer critique was detailed while written rubric sheet stayed generic.',
    });
    expect((await notePromise).status()).toBeLessThan(300);

    const classroomMp4 = createMp4Fixture({
      filename: 'Bilingual_Seminar_TableB_12s.mp4',
      durationSec: 12,
    });
    const rubricPdf = createPdfFixture({
      filename: 'Bilingual_Writing_Rubric_v4.pdf',
      title: 'Bilingual Writing Seminar Rubric & Assessment Protocol',
      paragraphs: [
        'Criterion 3: Peer reviewers must cite concrete textual evidence in English or Mandarin.',
        'Table 1: Group B | Written Rubric Score: Complete | Recorded Oral Turn: Unresolved rubric ambiguity.',
      ],
    });

    expect(
      await uploadFileViaModal(page, classroomMp4, { title: 'Classroom Seminar MP4' }),
    ).toBe(200);
    expect(
      await uploadFileViaModal(page, rubricPdf, { title: 'Bilingual Rubric PDF' }),
    ).toBe(200);

    // 2. Bilingual EN/ZH Sidekick curation scoping in Stage 01
    await sendSidekickPromptViaUi(
      page,
      '请筛选双语课堂学生同伴评估相关的切片 / Focus classroom peer assessment slices',
    );
    await ensureSidekickThreadOpen(page);
    await expect(getSidekickDock(page)).toContainText(/Updated\s*·|已更新|切片|slices/i);

    // Restore full slice focus so all 3 multimodal sources feed Stage 02 induction
    await api.patchCuration(projectId, { resetFilters: true, focusAll: true });
    await openWorkbench(page, api.origin);

    // 3. Induce 3 pedagogical lenses on Stage 02
    await induceThreeLensesFromStage02Ui(page, api, projectId, 3);

    // 4. Rename & retype node via natural language in Sidekick on Stage 03
    await selectStageTab(page, 'studio');
    const wsInitialGraph = (await api.getWorkspace(projectId)).workspace;
    const targetNode = (wsInitialGraph.canonicalNodes ?? [])[0];
    expect(targetNode).toBeDefined();

    const alternateType = wsInitialGraph.entityTypes.find(
      (et) => et.id !== targetNode.primaryTypeId,
    );
    expect(alternateType).toBeDefined();

    const bilingualRenamedLabel = '双语互评焦点 · Peer Critique Anchor';
    await sendSidekickPromptViaUi(
      page,
      `把节点 "${targetNode.canonicalName}" (${targetNode.id}) 重命名为 "${bilingualRenamedLabel}"`,
    );

    await expect
      .poll(
        async () => {
          const ws = (await api.getWorkspace(projectId)).workspace;
          return (ws.canonicalNodes ?? []).find((n) => n.id === targetNode.id)?.canonicalName;
        },
        { timeout: 20_000 },
      )
      .toBe(bilingualRenamedLabel);

    await sendSidekickPromptViaUi(
      page,
      `Retype node "${bilingualRenamedLabel}" (${targetNode.id}) to category ${alternateType!.id} (${alternateType!.name})`,
    );

    await expect
      .poll(
        async () => {
          const ws = (await api.getWorkspace(projectId)).workspace;
          return (ws.canonicalNodes ?? []).find((n) => n.id === targetNode.id)?.primaryTypeId;
        },
        { timeout: 20_000 },
      )
      .toBe(alternateType!.id);

    // 5. Verify both rename & retype override locks persist across lens switches in UI
    await selectStageTab(page, 'ontology');
    const lensPills = getOntologyLensGroup(page).getByRole('button');
    await switchLens(page, lensPills.nth(1));
    await switchLens(page, lensPills.nth(2));
    await switchLens(page, lensPills.nth(0));

    await selectStageTab(page, 'studio');
    const expAfterSwitches = await api.exportProject(projectId);
    const lockedNode = expAfterSwitches.knowledgeGraph.canonicalNodes.find(
      (n) => n.id === targetNode.id,
    );
    expect(lockedNode?.canonicalName).toBe(bilingualRenamedLabel);
    expect(lockedNode?.primaryTypeId).toBe(alternateType!.id);
    expect(
      expAfterSwitches.knowledgeGraph.overrides.some(
        (ov) => ov.overrideKind === 'rename_node' && ov.active,
      ),
    ).toBe(true);
    expect(
      expAfterSwitches.knowledgeGraph.overrides.some(
        (ov) => ov.overrideKind === 'retype_node' && ov.active,
      ),
    ).toBe(true);
    await expect(getGraphNodeByName(page, bilingualRenamedLabel)).toBeVisible();
  });

  test('[T4-06] Coastal Wetland Salinity & Fisherfolk Oral History: PDF + WAV + PNG, focus oral-history slices, induce lenses, dismiss spurious hypothesis via Sidekick, epistemic re-audit non-resurrection, and contradictions export', async ({
    page,
    appServer,
    api,
  }) => {
    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      api,
      'Coastal Wetland Salinity & Fisherfolk Oral History',
    );

    // 1. Upload Hydrological Salinity PDF + Fisherfolk Oral History WAV + Shoreline Tide-Gate PNG
    const salinityPdf = createPdfFixture({
      filename: 'Estuary_Salinity_Station_S4.pdf',
      title: 'Estuary Tide-Gate Sluice #R-04 Monthly Salinity Bulletin',
      paragraphs: [
        'Station S4 Bulletin: Sluice Gate #R-04 logged normal 12 ppt brackish salinity at noon.',
        'Table 3: Sluice #R-04 | Daytime Reading: 12 ppt | Nocturnal Backflow: Unmonitored.',
      ],
    });
    const oralHistoryWav = createWavFixture({
      filename: 'Fisherfolk_Elder_Oral_History.wav',
      durationSec: 12,
      baseFreqHz: 290,
    });
    const shorelinePng = createPngFixture({
      filename: 'Saltmarsh_Dieback_Shoreline.png',
    });

    expect(
      await uploadFileViaModal(page, salinityPdf, { title: 'Wetland Salinity Bulletin PDF' }),
    ).toBe(200);
    expect(
      await uploadFileViaModal(page, oralHistoryWav, {
        title: 'Fisherfolk Oral History WAV',
      }),
    ).toBe(200);
    expect(
      await uploadFileViaModal(page, shorelinePng, { title: 'Shoreline Dieback PNG' }),
    ).toBe(200);

    // 2. Focus oral-history audio slices in Stage 01, verify filter, then include cross-modal context for lens induction
    await sendSidekickPromptViaUi(
      page,
      'Focus audio voice recording slices from the fisherfolk oral history',
    );
    const scopedWs = (await api.getWorkspace(projectId)).workspace;
    expect(scopedWs.slices.some((sl) => sl.focused)).toBe(true);

    // Ensure multi-source slices are focused so cross-source tension & hypothesis edges are induced
    await api.patchCuration(projectId, { resetFilters: true, focusAll: true });
    await openWorkbench(page, api.origin);

    // 3. Induce lenses on Stage 02
    await induceThreeLensesFromStage02Ui(page, api, projectId, 3);

    // 4. Dismiss spurious hypothesis edge via Sidekick & run epistemic re-audit proving non-resurrection
    await selectStageTab(page, 'studio');
    const wsBeforeDismiss = (await api.getWorkspace(projectId)).workspace;
    const spuriousHyp =
      wsBeforeDismiss.relations.find((r) => r.edgeNature === 'hypothesis') ??
      wsBeforeDismiss.relations.find((r) => r.edgeNature === 'tension');
    expect(spuriousHyp).toBeDefined();

    await sendSidekickPromptViaUi(
      page,
      `Dismiss spurious hypothesis edge ${spuriousHyp!.id} from the wetland graph`,
    );

    await expect
      .poll(
        async () => {
          const ws = (await api.getWorkspace(projectId)).workspace;
          return ws.relations.some((r) => r.id === spuriousHyp!.id);
        },
        { timeout: 20_000 },
      )
      .toBe(false);

    // Trigger explicit epistemic re-audit and verify dismissed edge NEVER resurrects
    await sendSidekickPromptViaUi(
      page,
      'Run epistemic audit to infer tension and evidence gap across estuary salinity and oral history sources',
    );

    const afterAuditExport = await api.exportProject(projectId);
    expect(
      afterAuditExport.knowledgeGraph.relations.some((r) => r.id === spuriousHyp!.id),
    ).toBe(false);
    expect(
      afterAuditExport.knowledgeGraph.relations.some(
        (r) =>
          r.fromNodeId === spuriousHyp!.fromNodeId &&
          r.relationTypeId === spuriousHyp!.relationTypeId &&
          r.toNodeId === spuriousHyp!.toNodeId &&
          r.edgeNature === spuriousHyp!.edgeNature,
      ),
    ).toBe(false);
    expect(
      afterAuditExport.knowledgeGraph.overrides.some(
        (ov) => ov.overrideKind === 'delete_edge' && ov.active,
      ),
    ).toBe(true);

    // 5. Synthesize `contradictions` deliverable & export traced Markdown
    await api.streamSidekick(projectId, {
      prompt: 'Synthesize a contradictions deliverable contrasting noon salinity logs against fisherfolk oral history',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'contradictions',
      },
    });
    await openWorkbench(page, api.origin);
    await selectStageTab(page, 'studio');

    const { artifacts } = await api.listArtifacts(projectId);
    const contraArtifact = artifacts.find((a) => a.kind === 'contradictions') ?? artifacts[0];
    expect(contraArtifact).toBeDefined();

    const dl = await triggerMarkdownDownloadViaUi(page);
    expect(dl.markdown).toContain('# ');
    const mdViaApi = await api.downloadArtifactMarkdown(projectId, contraArtifact.id!);
    expect(mdViaApi.markdown).toMatch(/Verified KG Trace|Grounded/i);
  });

  test('[T4-07] Transit Bus Bunching & Dispatch Radio Field Study: PDF + WAV + MP4, HTTP 206 audio in curation and audio/video playback in the graph dossier, custom synthesis v1->v2, and Copy + Download Markdown', async ({
    page,
    context,
    appServer,
    api,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    // Both players should stream the audio. Keep the second request out of Chromium's HTTP cache.
    await page.route('**/sources/*/media', (route) => route.continue());

    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      api,
      'Transit Bus Bunching & Dispatch Radio Field Study',
    );

    // 1. Upload Dispatch Headway Log PDF + Dispatch Radio WAV + Terminal Bay MP4
    const dispatchPdf = createPdfFixture({
      filename: 'Route_18_Dispatch_Headway_Log.pdf',
      title: 'Route 18 Evening Peak Headway & Dispatch Log',
      paragraphs: [
        'Dispatch Log 18:10: Route 18 scheduled 6-minute headway marked nominal at East Alley Terminal.',
        'Table 1: Bay #07 | Scheduled Gap: 6 min | Observed Platoon: 3 buses bunched within 45 sec.',
      ],
    });
    const radioWav = createWavFixture({
      filename: 'Dispatch_Channel4_Radio_12s.wav',
      durationSec: 12,
      baseFreqHz: 410,
    });
    const terminalMp4 = createMp4Fixture({
      filename: 'Terminal_Bay07_Bunching_12s.mp4',
      durationSec: 12,
    });

    // The mock extractor links the first two sources to one entity.
    expect(
      await uploadFileViaModal(page, radioWav, { title: 'Dispatch Radio Channel 4 WAV' }),
    ).toBe(200);
    expect(
      await uploadFileViaModal(page, terminalMp4, { title: 'Terminal Bay MP4' }),
    ).toBe(200);
    expect(
      await uploadFileViaModal(page, dispatchPdf, { title: 'Route 18 Dispatch PDF' }),
    ).toBe(200);

    // 2. Play Dispatch Radio WAV clip in Stage 01 `SourcesStage` verifying HTTP 206 Range
    const wsStage1 = (await api.getWorkspace(projectId)).workspace;
    const radioSource = wsStage1.sources.find((s) => s.modality === 'audio');
    expect(radioSource?.hasBlob).toBe(true);
    const radioSlice = wsStage1.slices.find(
      (s) => s.sourceId === radioSource!.id && Array.isArray(s.audioRangeSec),
    );
    expect(radioSlice).toBeDefined();

    const radioCard = await playExcerptAndCheckRange(page, radioSource!.id, radioSlice!.id, 'audio');
    await getSliceMediaPlayButton(radioCard, 'audio').click();

    // 3. Play both linked clips in the graph dossier and check the native media clocks.
    await induceThreeLensesFromStage02Ui(page, api, projectId, 3);
    await selectStageTab(page, 'studio');

    const { knowledgeGraph } = await api.exportProject(projectId);
    const radioMention = knowledgeGraph.mentions.find((m) => m.sliceId === radioSlice!.id);
    expect(radioMention).toBeDefined();
    await getGraphNodeById(page, radioMention!.canonicalNodeId).press('Enter');
    const dossier = getGraphDossier(page);
    await dossier.getByTestId('facet-trigger-evidence').click();
    for (const modality of ['audio', 'video'] as const) {
      const clip = wsStage1.slices.find((s) => modality === 'audio' ? s.audioRangeSec : s.videoRangeSec);
      expect(clip).toBeDefined();
      const evidence = dossier.getByTestId('facet-card-evidence')
        .locator('button[aria-expanded]')
        .filter({ hasText: clip!.headline });
      await evidence.click();
      const media = dossier.getByTestId(`evidence-${modality}-${clip!.id}`);
      await expect(media).toBeAttached();
      const play = getSliceMediaPlayButton(dossier, modality);
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) => res.url().includes(`/sources/${clip!.sourceId}/media`),
          { timeout: 10_000 },
        ),
        play.click(),
      ]);
      expect(response.status()).toBe(206);
      expect(response.request().headers().range).toMatch(/^bytes=/);
      expect(response.headers()['content-range']).toMatch(/^bytes \d+-\d+\/\d+$/);
      await expect(play).toHaveAttribute('aria-label', `Pause ${modality} clip`);
      const [startSec] = (clip!.audioRangeSec ?? clip!.videoRangeSec)!;
      await expect.poll(
        () => media.evaluate((el: HTMLMediaElement) => el.currentTime),
        { timeout: 10_000 },
      ).toBeGreaterThan(startSec);
      await evidence.click();
      await expect(media).not.toBeAttached();
    }

    // 4. Custom prompt synthesis v1 -> v2 + Copy MD + Download Markdown
    await api.streamSidekick(projectId, {
      prompt:
        'Synthesize a custom transit dispatch memo analyzing radio hold delays and terminal bay bunching',
      stage: 'studio',
      explicitAction: {
        kind: 'synthesize_artifact',
        artifactKind: 'custom',
      },
    });
    await openWorkbench(page, api.origin);
    await selectStageTab(page, 'studio');

    const v1Artifacts = (await api.listArtifacts(projectId)).artifacts;
    expect(v1Artifacts.some((a) => a.kind === 'custom' && (a.versionNo ?? 1) === 1)).toBe(true);

    await sendSidekickPromptViaUi(
      page,
      'Rewrite section 2 of the custom deliverable to quantify Bay #07 45-second bus platoon bunching and radio hold timing',
    );

    await expect
      .poll(
        async () => {
          const { artifacts } = await api.listArtifacts(projectId);
          return artifacts.some((a) => (a.versionNo ?? 0) >= 2);
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    await selectStageTab(page, 'synthesis');
    const report = page.getByTestId('synthesis-reading-card');
    await report.getByRole('button', { name: 'Copy MD' }).click();
    await expect(report.getByRole('button', { name: 'Copied' })).toBeVisible();
    const clipboard = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipboard).toContain('# ');

    const downloaded = await triggerMarkdownDownloadViaUi(page);
    expect(downloaded.suggestedFilename.toLowerCase()).toMatch(/\.(md|markdown)$/);
    expect(downloaded.markdown).toContain('# ');
  });
});
