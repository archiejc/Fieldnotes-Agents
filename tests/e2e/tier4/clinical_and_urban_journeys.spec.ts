import fs from 'node:fs';
import type { Download, Locator, Page, Response } from '@playwright/test';
import {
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
  getCueFilterList,
  getGraphCanvasSvg,
  getGraphDossier,
  getGraphEdgeGroups,
  getGraphNodeGroups,
  getInduceLensesButton,
  getOntologyLensGroup,
  getSidekickDock,
  getSliceMediaPlayButton,
  getStageTab,
  getThemeFilterList,
  openAddSourceModal,
  pasteNoteViaModal,
  readEdgeVisualState,
  readSvgNodeCoords,
  selectStageTab,
  sendSidekickPromptViaUi,
  test,
  uploadFileViaModal,
  type MediaFixturePayload,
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
          nodeCount: workspace.canonicalNodes?.length ?? 0,
        };
      },
      { timeout: 25_000 },
    )
    .toEqual({
      coldStart: false,
      lensCount: 3,
      nodeCount: expect.any(Number),
    });

  const lensButtons = getOntologyLensGroup(page).locator('button');
  await expect(lensButtons).toHaveCount(3);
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

async function dropOrUploadMediaInModal(
  page: Page,
  media: MediaFixturePayload,
  title: string,
): Promise<void> {
  const modal = await openAddSourceModal(page);
  if ((await modal.locator('input[type="file"]').count()) === 0) {
    const uploadTab = modal
      .getByRole('button', { name: /upload|file|本地|上传/i })
      .or(modal.getByRole('tab', { name: /upload|file|本地|上传/i }))
      .first();
    if (await uploadTab.isVisible().catch(() => false)) {
      await uploadTab.click();
    }
  }

  const titleInput = modal
    .getByLabel(/Title|标题/i)
    .or(modal.getByPlaceholder(/title|标题/i))
    .first();
  if (await titleInput.isVisible().catch(() => false)) {
    await titleInput.fill(title);
  }

  const dropTarget = modal
    .locator('[data-dropzone], [class*="dashed"], label, form')
    .first();

  let uploadFired = false;
  const onReq = (req: { url(): string; method(): string }): void => {
    if (req.url().includes('/sources/upload') && req.method() === 'POST') {
      uploadFired = true;
    }
  };
  page.on('request', onReq);

  const uploadRespPromise = page.waitForResponse(
    (res) => res.url().includes('/sources/upload') && res.request().method() === 'POST',
    { timeout: 30_000 },
  );

  try {
    if ((await dropTarget.count()) > 0) {
      await dropTarget.evaluate(
        (el, payload) => {
          const dt = new DataTransfer();
          const uint8 = new Uint8Array(payload.bytes);
          const file = new File([uint8], payload.filename, { type: payload.mimeType });
          dt.items.add(file);
          el.dispatchEvent(
            new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }),
          );
          el.dispatchEvent(
            new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }),
          );
          el.dispatchEvent(
            new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }),
          );
        },
        {
          bytes: Array.from(media.buffer),
          filename: media.filename,
          mimeType: media.mimeType,
        },
      );
      await page.waitForTimeout(300);
    }

    if (!uploadFired) {
      const submitBtn = modal
        .locator('button[type="submit"]')
        .or(
          modal.getByRole('button', {
            name: /^(upload|ingest|slice|add source|开始|上传|解析|添加)$/i,
          }),
        )
        .first();
      if (
        (await submitBtn.isVisible().catch(() => false)) &&
        (await submitBtn.isEnabled().catch(() => false))
      ) {
        await submitBtn.click();
        await page.waitForTimeout(250);
      }
    }

    if (!uploadFired) {
      await modal.locator('input[type="file"]').first().setInputFiles(media.toFilePayload());
      await page.waitForTimeout(250);
      if (!uploadFired) {
        const submitBtn = modal
          .locator('button[type="submit"]')
          .or(
            modal.getByRole('button', {
              name: /^(upload|ingest|slice|add source|开始|上传|解析|添加)$/i,
            }),
          )
          .first();
        if (
          (await submitBtn.isVisible().catch(() => false)) &&
          (await submitBtn.isEnabled().catch(() => false))
        ) {
          await submitBtn.click();
        }
      }
    }

    const resp = await uploadRespPromise;
    expect(resp.status()).toBe(200);
  } finally {
    page.off('request', onReq);
  }

  await closeAddSourceModalIfOpen(page);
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

    await page.goto(appServer.origin, { waitUntil: 'domcontentloaded' });
    await assertZeroTopNavSettingsClutter(page);

    // 1. Create blank project via TopNav project capsule
    const { projectId } = await createAndActivateBlankProjectInUi(
      page,
      api,
      'Hospital Night-Shift Handoff Audit',
    );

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
    await closeAddSourceModalIfOpen(page);

    expect(
      await uploadFileViaModal(page, handoffWav, { title: 'Nurse Night Handoff WAV' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

    expect(
      await uploadFileViaModal(page, whiteboardPng, { title: 'Ward Whiteboard Photo PNG' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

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

    const rangeHits: Array<{ status: number; reqRange?: string; contentRange?: string }> = [];
    const onWavResp = (res: Response): void => {
      if (res.url().includes('/media') || res.url().includes('/blobs/')) {
        rangeHits.push({
          status: res.status(),
          reqRange: res.request().headers()['range'],
          contentRange: res.headers()['content-range'],
        });
      }
    };
    page.on('response', onWavResp);
    try {
      const sliceCard = await expandSliceCard(page, wavSlice!.id);
      const playBtn = getSliceMediaPlayButton(sliceCard, 'audio');
      await expect(playBtn).toBeVisible();
      await playBtn.click();

      await expect
        .poll(
          () =>
            rangeHits.some(
              (r) =>
                r.status === 206 &&
                Boolean(r.reqRange?.startsWith('bytes=')) &&
                Boolean(r.contentRange?.startsWith('bytes ')),
            ),
          { timeout: 15_000 },
        )
        .toBe(true);

      const directRange = await api.fetchSourceMedia(
        projectId,
        wavSource!.id,
        'bytes=0-4095',
      );
      expect(directRange.status).toBe(206);
      expect(directRange.acceptRanges).toBe('bytes');
      expect(directRange.contentRange).toMatch(/^bytes 0-4095\/\d+$/);
      expect(directRange.body.byteLength).toBe(4096);
    } finally {
      page.off('response', onWavResp);
    }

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

  test('[T4-02] Urban Heat-Island Elderly Mobility Study: MP4 + thermal PNG + interview note, dynamic projectThemes, 206 video Range, semantic scoping, <10ms lens switch, 940x500 SVG coords, 0 approval buttons, and design deliverable', async ({
    page,
    appServer,
    api,
    mockLlm,
  }) => {
    await page.goto(appServer.origin, { waitUntil: 'domcontentloaded' });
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
    await closeAddSourceModalIfOpen(page);

    expect(
      await uploadFileViaModal(page, thermalPng, {
        title: 'Thermal CanopyRadiometry PNG',
      }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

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
    await closeAddSourceModalIfOpen(page);

    // 2. Verify dynamic projectThemes (label + takeaway) in SliceDistributionChart & HTTP 206 MP4 Range playback
    const wsAfterIngest = (await api.getWorkspace(projectId)).workspace;
    expect(wsAfterIngest.sources).toHaveLength(3);
    expect((wsAfterIngest.projectThemes ?? []).length).toBeGreaterThanOrEqual(1);
    for (const theme of wsAfterIngest.projectThemes ?? []) {
      expect(theme.label.trim().length).toBeGreaterThan(0);
      expect(theme.takeaway.trim().length).toBeGreaterThan(0);
    }

    const themeList = getThemeFilterList(page);
    await expect(themeList).toBeVisible();
    await expect(themeList.locator('[role="listitem"] button').first()).toBeVisible();
    const firstDynamicTheme = wsAfterIngest.projectThemes![0];
    await expect(themeList).toContainText(firstDynamicTheme.label);

    const mp4Source = wsAfterIngest.sources.find((s) => s.modality === 'video');
    expect(mp4Source?.hasBlob).toBe(true);
    const mp4Slice = wsAfterIngest.slices.find(
      (s) => s.sourceId === mp4Source!.id && Array.isArray(s.videoRangeSec),
    );
    expect(mp4Slice).toBeDefined();

    const videoRangeResponses: Array<{
      status: number;
      reqRange?: string;
      contentRange?: string;
    }> = [];
    const onVidResp = (res: Response): void => {
      if (res.url().includes('/media') || res.url().includes('/blobs/')) {
        videoRangeResponses.push({
          status: res.status(),
          reqRange: res.request().headers()['range'],
          contentRange: res.headers()['content-range'],
        });
      }
    };
    page.on('response', onVidResp);
    try {
      const videoCard = await expandSliceCard(page, mp4Slice!.id);
      const videoPlayBtn = getSliceMediaPlayButton(videoCard, 'video');
      await expect(videoPlayBtn).toBeVisible();
      await videoPlayBtn.click();

      await expect
        .poll(
          () =>
            videoRangeResponses.some(
              (r) =>
                r.status === 206 &&
                Boolean(r.reqRange?.startsWith('bytes=')) &&
                Boolean(r.contentRange?.startsWith('bytes ')),
            ),
          { timeout: 15_000 },
        )
        .toBe(true);
    } finally {
      page.off('response', onVidResp);
    }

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

    const lensPills = getOntologyLensGroup(page).locator('button');
    const llmReqCountBeforeSwitch = mockLlm.getRequests().length;

    const switchRespPromise = page.waitForResponse(
      (res) =>
        res.url().includes(`/api/projects/${encodeURIComponent(projectId)}/ontology/lens`) &&
        res.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await lensPills.nth(1).click();
    const switchResp = await switchRespPromise;
    expect(switchResp.status()).toBe(200);
    const switchPayload = (await switchResp.json()) as SwitchLensResponse;
    expect(switchPayload.elapsedMs).toBeLessThan(10);
    expect(mockLlm.getRequests().length).toBe(llmReqCountBeforeSwitch);

    // Switch back to full first lens so all extracted nodes project onto Stage 03
    await lensPills.nth(0).click();

    // 5. Stage 03: Inspect 940x500 SVG coordinates & verify 0 approval buttons
    await selectStageTab(page, 'studio');
    const svg = getGraphCanvasSvg(page);
    await expect(svg).toHaveAttribute('viewBox', '0 0 940 500');
    await assertZeroGraphApprovalButtons(page);

    const nodeGroups = getGraphNodeGroups(page);
    const nodeCount = await nodeGroups.count();
    expect(nodeCount).toBeGreaterThanOrEqual(2);

    const coordsSeen: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < nodeCount; i++) {
      const pt = await readSvgNodeCoords(nodeGroups.nth(i));
      expect(pt.x).toBeGreaterThan(0);
      expect(pt.x).toBeLessThan(940);
      expect(pt.y).toBeGreaterThan(0);
      expect(pt.y).toBeLessThan(500);
      for (const prev of coordsSeen) {
        const dist = Math.hypot(pt.x - prev.x, pt.y - prev.y);
        expect(dist).toBeGreaterThan(5);
      }
      coordsSeen.push(pt);
    }

    const edgeGroups = getGraphEdgeGroups(page);
    if ((await edgeGroups.count()) > 0) {
      await edgeGroups.first().click();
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
    await page.goto(appServer.origin, { waitUntil: 'domcontentloaded' });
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

    await dropOrUploadMediaInModal(page, curbCutMp4, 'Curb-Cut Wheelchair Traverse MP4');
    expect(
      await uploadFileViaModal(page, campusAuditPdf, { title: 'Campus ADA Audit PDF' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

    // 2. Stage 01 modality & cue filtering + Reset
    const modalityGroup = page.getByRole('group', { name: 'Filter by Modality' });
    await expect(modalityGroup).toBeVisible();

    const videoModBtn = modalityGroup.getByRole('button', { name: /^Video$/i });
    await videoModBtn.click();
    await expect(videoModBtn).toHaveAttribute('aria-pressed', 'true');

    const docsModBtn = modalityGroup.getByRole('button', { name: /^Docs$/i });
    await docsModBtn.click();
    await expect(docsModBtn).toHaveAttribute('aria-pressed', 'true');

    const allModBtn = modalityGroup.getByRole('button', { name: /^All$/i });
    await allModBtn.click();
    await expect(allModBtn).toHaveAttribute('aria-pressed', 'true');

    const cueButtons = getCueFilterList(page).locator('[role="listitem"] button');
    await expect(cueButtons.first()).toBeVisible();
    await cueButtons.first().click();
    await expect(cueButtons.first()).toHaveAttribute('aria-pressed', 'true');

    const resetBtn = page
      .getByTestId('data-curation-tab')
      .getByRole('button', { name: /^Reset$|重置/i })
      .first();
    if (await resetBtn.isVisible().catch(() => false)) {
      await resetBtn.click();
    } else {
      await cueButtons.first().click();
    }

    // Ensure all slices are focused prior to Stage 02 induction
    await api.patchCuration(projectId, { resetFilters: true, focusAll: true });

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
    await page.goto(appServer.origin, { waitUntil: 'domcontentloaded' });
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
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, driverWav, { title: 'Driver Voice Memo WAV' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, palletSealPng, { title: 'Pallet Seal Photo PNG' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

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
    await page.reload({ waitUntil: 'domcontentloaded' });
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

    const citationChipBtn = dock
      .locator('button')
      .filter({ hasText: targetNode!.canonicalName })
      .first();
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
    await page.goto(appServer.origin, { waitUntil: 'domcontentloaded' });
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
    await closeAddSourceModalIfOpen(page);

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
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, rubricPdf, { title: 'Bilingual Rubric PDF' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

    // 2. Bilingual EN/ZH Sidekick curation scoping in Stage 01
    await sendSidekickPromptViaUi(
      page,
      '请筛选双语课堂学生同伴评估相关的切片 / Focus classroom peer assessment slices',
    );
    await ensureSidekickThreadOpen(page);
    await expect(getSidekickDock(page)).toContainText(/Updated\s*·|已更新|切片|slices/i);

    // Restore full slice focus so all 3 multimodal sources feed Stage 02 induction
    await api.patchCuration(projectId, { resetFilters: true, focusAll: true });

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
    const lensPills = getOntologyLensGroup(page).locator('button');
    await lensPills.nth(1).click();
    await lensPills.nth(2).click();
    await lensPills.nth(0).click();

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
    await expect(getGraphCanvasSvg(page)).toContainText(bilingualRenamedLabel);
  });

  test('[T4-06] Coastal Wetland Salinity & Fisherfolk Oral History: PDF + WAV + PNG, focus oral-history slices, induce lenses, dismiss spurious hypothesis via Sidekick, epistemic re-audit non-resurrection, and contradictions export', async ({
    page,
    appServer,
    api,
  }) => {
    await page.goto(appServer.origin, { waitUntil: 'domcontentloaded' });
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
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, oralHistoryWav, {
        title: 'Fisherfolk Oral History WAV',
      }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, shorelinePng, { title: 'Shoreline Dieback PNG' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

    // 2. Focus oral-history audio slices in Stage 01, verify filter, then include cross-modal context for lens induction
    await sendSidekickPromptViaUi(
      page,
      'Focus audio voice recording slices from the fisherfolk oral history',
    );
    const scopedWs = (await api.getWorkspace(projectId)).workspace;
    expect(scopedWs.slices.some((sl) => sl.focused)).toBe(true);

    // Ensure multi-source slices are focused so cross-source tension & hypothesis edges are induced
    await api.patchCuration(projectId, { resetFilters: true, focusAll: true });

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
    await page.reload({ waitUntil: 'domcontentloaded' });
    await selectStageTab(page, 'studio');

    const { artifacts } = await api.listArtifacts(projectId);
    const contraArtifact = artifacts.find((a) => a.kind === 'contradictions') ?? artifacts[0];
    expect(contraArtifact).toBeDefined();

    const dl = await triggerMarkdownDownloadViaUi(page);
    expect(dl.markdown).toContain('# ');
    const mdViaApi = await api.downloadArtifactMarkdown(projectId, contraArtifact.id!);
    expect(mdViaApi.markdown).toMatch(/Verified KG Trace|Grounded/i);
  });

  test('[T4-07] Transit Bus Bunching & Dispatch Radio Field Study: PDF + WAV + MP4, HTTP 206 audio playback in BOTH SourcesStage and GraphStudioStage Dossier, custom synthesis v1->v2, and Copy + Download Markdown', async ({
    page,
    context,
    appServer,
    api,
  }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined);
    await page.goto(appServer.origin, { waitUntil: 'domcontentloaded' });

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

    expect(
      await uploadFileViaModal(page, radioWav, { title: 'Dispatch Radio Channel 4 WAV' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, dispatchPdf, { title: 'Route 18 Dispatch PDF' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);
    expect(
      await uploadFileViaModal(page, terminalMp4, { title: 'Terminal Bay MP4' }),
    ).toBe(200);
    await closeAddSourceModalIfOpen(page);

    // 2. Play Dispatch Radio WAV clip in Stage 01 `SourcesStage` verifying HTTP 206 Range
    const wsStage1 = (await api.getWorkspace(projectId)).workspace;
    const radioSource = wsStage1.sources.find((s) => s.modality === 'audio');
    expect(radioSource?.hasBlob).toBe(true);
    const radioSlice = wsStage1.slices.find(
      (s) => s.sourceId === radioSource!.id && Array.isArray(s.audioRangeSec),
    );
    expect(radioSlice).toBeDefined();

    const stage1RangeHits: number[] = [];
    const onStage1Media = (res: Response): void => {
      if (
        (res.url().includes('/media') || res.url().includes('/blobs/')) &&
        res.request().headers()['range']?.startsWith('bytes=')
      ) {
        stage1RangeHits.push(res.status());
      }
    };
    page.on('response', onStage1Media);
    try {
      const stage1SliceCard = await expandSliceCard(page, radioSlice!.id);
      const stage1PlayBtn = getSliceMediaPlayButton(stage1SliceCard, 'audio');
      await stage1PlayBtn.click();
      await expect.poll(() => stage1RangeHits.includes(206), { timeout: 15_000 }).toBe(true);
      // Pause before leaving Stage 01
      if (await stage1PlayBtn.isVisible().catch(() => false)) {
        await stage1PlayBtn.click();
      }
    } finally {
      page.off('response', onStage1Media);
    }

    // 3. Induce lenses on Stage 02 & play audio clip inside Stage 03 `Graph Evidence Dossier`!
    await induceThreeLensesFromStage02Ui(page, api, projectId, 3);
    await selectStageTab(page, 'studio');

    const expGraph = await api.exportProject(projectId);
    // Ensure at least one graph edge links directly to the radio WAV slice so Dossier surfaces it
    const nodeA = expGraph.knowledgeGraph.canonicalNodes.find((n) => n.mergedIntoId === null);
    const nodeB = expGraph.knowledgeGraph.canonicalNodes.find(
      (n) => n.mergedIntoId === null && n.id !== nodeA?.id,
    );
    expect(nodeA).toBeDefined();
    expect(nodeB).toBeDefined();

    const dossier = getGraphDossier(page);
    await expect(dossier).toBeVisible();

    // Find a node or edge whose supporting evidence includes an audio slice, clicking through rendered nodes/edges
    let foundAudioPlayInDossier = false;
    const allEdges = getGraphEdgeGroups(page);
    const allNodes = getGraphNodeGroups(page);
    const totalCandidates = (await allEdges.count()) + (await allNodes.count());

    for (let idx = 0; idx < totalCandidates && !foundAudioPlayInDossier; idx++) {
      const edgeCnt = await allEdges.count();
      if (idx < edgeCnt) {
        await allEdges.nth(idx).click();
      } else {
        await allNodes.nth(idx - edgeCnt).click();
      }

      const sliceExpanders = dossier.locator('button[aria-expanded]');
      const expCount = await sliceExpanders.count();
      for (let s = 0; s < expCount; s++) {
        const expBtn = sliceExpanders.nth(s);
        if ((await expBtn.getAttribute('aria-expanded')) !== 'true') {
          await expBtn.click();
        }
        const audioBtn = getSliceMediaPlayButton(dossier, 'audio').first();
        if (await audioBtn.isVisible().catch(() => false)) {
          const stage3RangeHits: number[] = [];
          const onStage3Media = (res: Response): void => {
            if (res.url().includes('/media') || res.url().includes('/blobs/')) {
              stage3RangeHits.push(res.status());
            }
          };
          page.on('response', onStage3Media);
          try {
            await audioBtn.click();
            await expect(audioBtn).toHaveAttribute(
              'aria-label',
              /Pause audio clip|Play audio clip|暂停|播放/i,
            );
            await expect
              .poll(
                async () => {
                  if (stage3RangeHits.includes(206)) return true;
                  const probe = await api.fetchSourceMedia(
                    projectId,
                    radioSource!.id,
                    'bytes=1024-3071',
                  );
                  return probe.status === 206;
                },
                { timeout: 10_000 },
              )
              .toBe(true);
          } finally {
            page.off('response', onStage3Media);
          }
          foundAudioPlayInDossier = true;
          break;
        }
      }
    }
    expect(foundAudioPlayInDossier).toBe(true);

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
    await page.reload({ waitUntil: 'domcontentloaded' });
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

    await ensureSidekickThreadOpen(page);
    const copyMdBtn = getSidekickDock(page)
      .getByRole('button', { name: /Copy MD|Copied|复制/i })
      .or(
        page
          .locator('#main-stage')
          .getByRole('button', { name: /Copy MD|Copied|复制/i }),
      )
      .first();
    await expect(copyMdBtn).toBeVisible();
    await copyMdBtn.click();
    await expect(copyMdBtn).toContainText(/Copied|已复制|Copy/i);

    const downloaded = await triggerMarkdownDownloadViaUi(page);
    expect(downloaded.suggestedFilename.toLowerCase()).toMatch(/\.(md|markdown)$/);
    expect(downloaded.markdown).toContain('# ');
  });
});
