import fs from 'node:fs';
import { expect, type Download, type Locator, type Page } from '@playwright/test';
import type { MediaFixturePayload, PlaywrightFilePayload } from './mediaFixtures';
import type { RunningServerHandle } from './serverHarness';
import { CASE_04_EXPECTED, type ProjectExportBundle, type SourceModality, type StageId } from './wireTypes';

export function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ============================================================================
// 1. Workbench navigation and project switcher
// ============================================================================

async function loadWorkbench(page: Page, navigate: () => Promise<unknown>): Promise<void> {
  // Only bootstrap determines whether the shell should render the hub or the active project.
  const [bootstrap] = await Promise.all([
    page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/bootstrap' && response.request().method() === 'GET',
    ),
    navigate(),
  ]);
  expect(bootstrap.ok()).toBe(true);
  await bootstrap.finished();
  await expect(getProjectCapsuleButton(page)).toBeVisible();
}

export async function openWorkbench(page: Page, origin: string): Promise<void> {
  await loadWorkbench(page, () => page.goto(origin + '/?lang=en&cover=0&view=workbench'));
}

export async function reloadWorkbench(page: Page): Promise<void> {
  await loadWorkbench(page, () => page.reload());
}

export async function openSampleWorkbench(page: Page, server: RunningServerHandle): Promise<void> {
  await server.api.seedCase04();
  await openWorkbench(page, server.origin);
}

export function getTopHeader(page: Page): Locator {
  return page.locator('header.lg-header').first();
}

export function getDesktopStageTabs(page: Page): Locator {
  return getTopHeader(page).locator('[role="tab"]');
}

export function getStageTab(page: Page, stage: StageId): Locator {
  return getTopHeader(page).locator('#desktop-stage-' + stage);
}

export async function selectStageTab(page: Page, stage: StageId): Promise<void> {
  const tab = getStageTab(page, stage);
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

export async function assertTopNavSettings(page: Page): Promise<void> {
  const header = getTopHeader(page);
  await expect(getDesktopStageTabs(page)).toHaveCount(4);
  const settings = header.getByTestId('topnav-settings-btn');
  await expect(settings).toHaveCount(1);
  await expect(settings).toBeVisible();
  await expect(settings.getByTestId('topnav-settings-status-dot')).toBeVisible();
  await expect(settings.locator('svg')).toHaveCount(1);
  await expect(header.locator('svg.lucide-settings')).toHaveCount(1);
  await expect(header.locator('svg.lucide-settings-2, svg.lucide-cog')).toHaveCount(0);
}

export function getProjectCapsuleButton(page: Page): Locator {
  return getTopHeader(page).getByTestId('project-switcher-trigger');
}

export async function openProjectSwitcher(page: Page): Promise<Locator> {
  const capsule = getProjectCapsuleButton(page);
  if (await capsule.getAttribute('aria-expanded') !== 'true') {
    await capsule.click();
  }
  await expect(page.getByTestId('project-switcher-menu')).toBeVisible();
  return capsule;
}

export async function switchProjectViaUi(page: Page, targetProjectTitle: string): Promise<void> {
  const trigger = await openProjectSwitcher(page);
  const menu = page.getByTestId('project-switcher-menu');
  const isSample = targetProjectTitle === 'Case #04' || targetProjectTitle === CASE_04_EXPECTED.title;
  const option = isSample
    ? menu.getByTestId('project-item-' + CASE_04_EXPECTED.projectId)
    : menu.getByRole('option').filter({ has: page.getByText(targetProjectTitle, { exact: true }) });
  const displayedTitle = await option.locator('p').first().innerText();
  await option.click();
  await expect(trigger).toHaveText(displayedTitle);
}

export async function createBlankProjectViaUi(page: Page, projectTitle: string): Promise<void> {
  const trigger = await openProjectSwitcher(page);
  await page.getByTestId('new-project-input').fill(projectTitle);
  const create = page.getByTestId('create-project-btn');
  if (!projectTitle.trim()) {
    await expect(create).toBeDisabled();
    return;
  }
  await create.click();
  await expect(trigger).toHaveText(projectTitle.trim());
}

export async function exportProjectJsonViaUi(
  page: Page,
): Promise<{ download: Download; bundle: ProjectExportBundle }> {
  await openProjectSwitcher(page);
  const exportBtn = page.getByTestId('project-export-btn');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    exportBtn.click(),
  ]);

  const stream = await download.createReadStream();
  let rawJson: string;
  if (stream) {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    rawJson = Buffer.concat(chunks).toString('utf-8');
  } else {
    const dlPath = await download.path();
    if (!dlPath) {
      throw new Error('Playwright download returned neither stream nor local path.');
    }
    rawJson = fs.readFileSync(dlPath, 'utf-8');
  }

  return {
    download,
    bundle: JSON.parse(rawJson) as ProjectExportBundle,
  };
}

// ============================================================================
// 2. AddSourceModal & Stage 01 Sources / Range Media Helpers (F18)
// ============================================================================

export function getAddSourceButton(page: Page): Locator {
  return getTopHeader(page).getByTestId('topnav-add-source-btn');
}

export function getAddSourceModal(page: Page): Locator {
  return page.getByRole('dialog', { name: /^Add source$|^添加资料$/i });
}

export async function openAddSourceModal(page: Page): Promise<Locator> {
  const modal = getAddSourceModal(page);
  if (!(await modal.isVisible())) {
    await getAddSourceButton(page).click();
  }
  await expect(modal).toBeVisible();
  return modal;
}

export async function uploadFileViaModal(
  page: Page,
  file: MediaFixturePayload | PlaywrightFilePayload,
  opts: { title?: string; waitForUploadResponse?: boolean } = {},
): Promise<number | null> {
  const modal = await openAddSourceModal(page);

  await modal.getByTestId('add-source-tab-upload').click();
  await modal.getByTestId('upload-source-file-input').setInputFiles(
    'toFilePayload' in file ? file.toFilePayload() : file,
  );
  if (opts.title !== undefined) {
    await modal.locator('#upload-src-title').fill(opts.title);
  }
  const submit = modal.getByTestId('upload-source-submit');
  if (opts.waitForUploadResponse === false) {
    await submit.click();
    return null;
  }
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) => res.url().includes('/sources/upload') && res.request().method() === 'POST',
      { timeout: 30_000 },
    ),
    submit.click(),
  ]);
  await response.finished();
  if (response.ok()) {
    await expect(modal).toBeHidden({ timeout: 5_000 });
  }
  return response.status();
}

export async function pasteNoteViaModal(
  page: Page,
  input: { title: string; modality?: SourceModality; content: string },
): Promise<void> {
  const modal = await openAddSourceModal(page);
  await modal.getByTestId('add-source-tab-custom').click();
  await modal.locator('#custom-src-title').fill(input.title);
  if (input.modality) {
    await modal.locator('#custom-src-mod').selectOption(input.modality);
  }
  await modal.locator('#custom-src-body').fill(input.content);
  const submit = modal.locator('form button[type="submit"]');
  if (!input.title.trim() || !input.content.trim()) {
    await submit.click();
    await expect(modal.getByRole('alert')).toBeVisible();
    return;
  }
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) => res.url().includes('/sources/note') && res.request().method() === 'POST',
      { timeout: 15_000 },
    ),
    submit.click(),
  ]);
  await response.finished();
  if (response.ok()) {
    await expect(modal).toBeHidden({ timeout: 5_000 });
  }
}

export async function addCase04PresetViaModal(
  page: Page,
  presetHeading: 'R-04 Relay Cabinet Daytime Interior Photo' | 'Night Infrared Footfall Counter Report PDF',
): Promise<void> {
  const modal = await openAddSourceModal(page);
  await modal.getByTestId('add-source-tab-presets').click();
  const row = modal.getByRole('heading', { name: presetHeading }).locator('xpath=ancestor::div[.//button][1]');
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) => res.url().includes('/sources/preset') && res.request().method() === 'POST',
      { timeout: 15_000 },
    ),
    row.getByRole('button', { name: /^Add$|^添加$/i }).click(),
  ]);
  await response.finished();
  expect(response.ok()).toBe(true);
  await expect(modal).toBeHidden({ timeout: 5_000 });
}

export async function openThemesDrawer(page: Page): Promise<void> {
  const back = page.getByTestId('slice-detail-back-btn');
  await expect(page.getByTestId('data-curation-tab')).toBeVisible();
  if (await back.isVisible()) {
    await back.click();
  }
  const toggle = page.getByTestId('toggle-themes-cues-drawer');
  if (await toggle.getAttribute('aria-expanded') !== 'true') {
    await toggle.click();
  }
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
}

export function getThemeFilterList(page: Page): Locator {
  return page.getByTestId('data-curation-tab').getByText(/^Themes:|^主题:/).locator('..');
}

export function getCueFilterList(page: Page): Locator {
  return page.getByTestId('data-curation-tab').getByText(/^High-Frequency Cues:|^高频线索:/).locator('..');
}

export async function expandSliceCard(
  page: Page,
  sliceIdOrHeadline: string,
): Promise<Locator> {
  const stage = page.getByTestId('data-curation-tab');
  await expect(stage).toBeVisible();
  const detail = stage.getByTestId('slice-detail-view-' + sliceIdOrHeadline)
    .or(stage.getByTestId(/^slice-detail-view-/).filter({ hasText: sliceIdOrHeadline }));
  if (!(await detail.isVisible())) {
    const back = stage.getByTestId('slice-detail-back-btn');
    if (await back.isVisible()) {
      await back.click();
    }
    await stage.getByTestId('slice-drill-row-' + sliceIdOrHeadline)
      .or(stage.getByTestId(/^slice-drill-row-/).filter({ hasText: sliceIdOrHeadline }))
      .first().click();
  }
  await expect(detail).toBeVisible();
  return detail;
}

export function getSliceMediaPlayButton(
  container: Locator,
  kind: 'audio' | 'video',
): Locator {
  return kind === 'audio'
    ? container.getByRole('button', { name: /Play audio clip|Pause audio clip|播放|暂停/i })
    : container.getByRole('button', { name: /Play video clip|Pause video clip|播放|暂停/i });
}

// ============================================================================
// 3. OntologyStage Helpers (F19)
// ============================================================================

export function getOntologyLensGroup(page: Page): Locator {
  return page.getByRole('group', { name: /Ontology analytical lenses|研究本体透镜/i });
}

export function getColdStartCard(page: Page): Locator {
  return page.getByTestId('ontology-cold-start-card');
}

export function getInduceLensesButton(page: Page): Locator {
  return page.getByTestId('induce-lenses-btn');
}

// ============================================================================
// 4. GraphStudioStage SVG Coordinates, Epistemic Edges & Zero Approval (F20)
// ============================================================================

export function getGraphCanvasSvg(page: Page): Locator {
  return page.getByRole('group', { name: /Interactive Knowledge Graph canvas|交互知识图谱画布/ });
}

export function getGraphNodeGroups(page: Page): Locator {
  return getGraphCanvasSvg(page).locator('g[role="button"][aria-label^="Entity "]');
}

export function getGraphNodeByName(page: Page, nodeName: string): Locator {
  return getGraphCanvasSvg(page).getByRole('button', {
    name: new RegExp('^Entity ' + escapeRegex(nodeName) + ' \\(', 'i'),
  });
}

export function getGraphNodeById(page: Page, nodeId: string): Locator {
  return getGraphCanvasSvg(page).locator('g[role="button"][data-node-id="' + nodeId + '"]');
}

export function getGraphEdgeById(page: Page, edgeId: string): Locator {
  return getGraphCanvasSvg(page).locator('g[role="button"][data-edge-id="' + edgeId + '"]');
}

export async function selectGraphEdge(page: Page, edgeId: string): Promise<void> {
  const edge = getGraphEdgeById(page, edgeId);
  await expect(edge).toBeVisible();
  // The small hit target can be obscured by overlapping nodes or the floating dossier.
  await edge.press('Enter');
  await expect(getGraphDossier(page)).toBeVisible();
}

export function getGraphEdgeGroups(page: Page): Locator {
  return getGraphCanvasSvg(page).locator('g[role="button"][aria-label^="Relation "]');
}

export function getVisibleEdgeLine(edgeGroup: Locator): Locator {
  return edgeGroup.locator('line:not([stroke="transparent"])').first();
}

export async function readSvgNodeCoords(
  nodeGroup: Locator,
): Promise<{ x: number; y: number }> {
  // Use the visible circle, excluding the transparent hit target and optional focus halo.
  return nodeGroup.locator('circle:not([fill="none"])').evaluate((circle: SVGCircleElement) => ({
    x: circle.cx.baseVal.value,
    y: circle.cy.baseVal.value,
  }));
}

export async function assertGraphNodesInViewBox(page: Page): Promise<Array<{ x: number; y: number }>> {
  const svg = getGraphCanvasSvg(page);
  const nodes = getGraphNodeGroups(page);
  await expect(nodes.first()).toBeVisible();
  const [left, top, width, height] = (await svg.getAttribute('viewBox'))!.trim().split(/[ ,]+/).map(Number);
  expect(width).toBeGreaterThan(0);
  expect(height).toBeGreaterThan(0);
  const coords = await Promise.all((await nodes.all()).map(readSvgNodeCoords));
  for (const { x, y } of coords) {
    expect(x).toBeGreaterThanOrEqual(left);
    expect(x).toBeLessThanOrEqual(left + width);
    expect(y).toBeGreaterThanOrEqual(top);
    expect(y).toBeLessThanOrEqual(top + height);
  }
  return coords;
}

export async function readEdgeVisualState(edgeGroup: Locator): Promise<{
  strokeDasharray: string | null;
  className: string;
  markerEnd: string | null;
  opacity: string;
  isDashed: boolean;
  isSolid: boolean;
}> {
  const visibleLine = getVisibleEdgeLine(edgeGroup);
  return visibleLine.evaluate((lineEl) => {
    const dash = lineEl.getAttribute('stroke-dasharray');
    const cls = lineEl.getAttribute('class') ?? '';
    const markerEnd = lineEl.getAttribute('marker-end');
    const groupOpacity = lineEl.parentElement?.style?.opacity || lineEl.style?.opacity || '1';
    const isDashed = Boolean(dash && dash.trim() !== '' && dash.trim() !== 'none');
    return {
      strokeDasharray: dash,
      className: cls,
      markerEnd,
      opacity: groupOpacity,
      isDashed,
      isSolid: !isDashed,
    };
  });
}

export async function assertZeroGraphApprovalButtons(page: Page): Promise<void> {
  await expect(
    page.locator('#main-stage').getByRole('button', {
      name: /\b(approve|reject|accept|dismiss|verify\s+lead|confirm\s+lead)\b|审批|批准|驳回|拒绝|采信/i,
    }),
  ).toHaveCount(0);
}

export function getGraphDossier(page: Page): Locator {
  return page.getByTestId('graph-floating-rolodex');
}

// ============================================================================
// 5. AgentRail, engine settings, and deliverables (F21)
// ============================================================================

export function getSidekickDock(page: Page): Locator {
  return page.getByTestId('sidekick-right-dock');
}

export async function ensureSidekickThreadOpen(page: Page): Promise<Locator> {
  const toggle = page.getByTestId('sidekick-dock-toggle');
  if (await toggle.getAttribute('aria-expanded') !== 'true') {
    await toggle.click();
  }
  const dock = getSidekickDock(page);
  await expect(dock.getByTestId('sidekick-collapse-btn')).toBeVisible();
  await expect(dock.locator('xpath=ancestor::*[@inert]')).toHaveCount(0);
  return dock;
}

export async function ensureSidekickComposerExpanded(page: Page): Promise<Locator> {
  const dock = await ensureSidekickThreadOpen(page);
  const textarea = dock.locator('#sidekick-floating-input');
  await expect(textarea).toBeVisible();
  return textarea;
}

export async function sendSidekickPromptViaUi(
  page: Page,
  prompt: string,
  opts: { waitForStreamComplete?: boolean } = {},
): Promise<void> {
  const textarea = await ensureSidekickComposerExpanded(page);
  await textarea.fill(prompt);
  const send = getSidekickDock(page).getByRole('button', { name: /Send message to Sidekick|发送消息给 Sidekick/i });
  if (opts.waitForStreamComplete === false) {
    await send.click();
    return;
  }

  const [response] = await Promise.all([
    page.waitForResponse(
      (res) => res.url().includes('/sidekick/stream') && res.request().method() === 'POST',
      { timeout: 30_000 },
    ),
    send.click(),
  ]);
  expect(response.ok()).toBe(true);
  await response.finished();
}

export function getModelSetupCardLocators(page: Page) {
  const dock = page.getByTestId('engine-settings-dialog').getByTestId('sidekick-model-setup-card');
  const googleComplianceWarning = dock.getByTestId('google-agy-compliance-warning');
  return {
    dock,
    slotMultimodal: dock.getByTestId('model-slot-multimodal_ingest'),
    slotFastExtract: dock.getByTestId('model-slot-fast_extract'),
    slotDeepReasoning: dock.getByTestId('model-slot-deep_reasoning'),
    slotEmbedding: dock.getByTestId('model-slot-embedding'),
    googleComplianceWarning,
    googleCompliantAlternatives: googleComplianceWarning.getByText(
      /^(?:Compliant channels|合规接入方式).*AI Studio.*Vertex/i,
    ),
    codexSection: dock.getByTestId('cli-harness-row-codex'),
    openAiChannelOption: dock.getByTestId('setup-channel-tab-openai_compatible'),
    baseUrlInput: dock.getByTestId('openai-base-url-input'),
    apiKeyInput: dock.getByTestId('openai-api-key-input'),
    modelIdInput: dock.getByTestId('openai-model-input'),
    testConnectionBtn: dock.getByTestId('test-openai-provider-btn'),
    saveConfigBtn: dock.getByTestId('save-openai-provider-btn'),
  };
}

export async function openModelSetup(page: Page) {
  const setup = getModelSetupCardLocators(page);
  if (!(await setup.dock.isVisible())) {
    await page.getByTestId('topnav-settings-btn').click();
  }
  await expect(setup.dock).toBeVisible();
  await setup.dock.getByTestId('setup-channel-tab-google').click();
  for (const details of [
    setup.dock.getByTestId('advanced-model-routing-disclosure'),
    setup.dock.getByTestId('channel-panel-google').locator('details'),
  ]) {
    if ((await details.getAttribute('open')) === null) {
      await details.locator('summary').click();
    }
  }
  return setup;
}

export function getDeliverableCardByTitle(
  page: Page,
  title: string | RegExp,
): Locator {
  const dock = getSidekickDock(page);
  return dock
    .getByTestId('sidekick-deliverable-card')
    .filter({ has: page.getByRole('heading', { level: 3, name: title }) })
    .last();
}
