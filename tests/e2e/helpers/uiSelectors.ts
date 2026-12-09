import fs from 'node:fs';
import { expect, type Download, type Locator, type Page } from '@playwright/test';
import type { MediaFixturePayload, PlaywrightFilePayload } from './mediaFixtures';
import type { ProjectExportBundle, SourceModality, StageId } from './wireTypes';

export function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ============================================================================
// 1. TopNav (F17): Stage Tabs, Project Switcher Capsule & Zero-Settings Checks
// ============================================================================

export function getTopHeader(page: Page): Locator {
  return page.locator('header.lg-header').first();
}

export function getDesktopStageTabs(page: Page): Locator {
  return getTopHeader(page).locator('[role="tab"]');
}

export function getStageTab(page: Page, stage: StageId): Locator {
  const header = getTopHeader(page);
  switch (stage) {
    case 'sources':
      return header.getByRole('tab', { name: /01\s*Curate|Curate/i });
    case 'ontology':
      return header.getByRole('tab', { name: /02\s*Ontology|Ontology/i });
    case 'studio':
      return header.getByRole('tab', { name: /03\s*Graph|Graph|知识图谱/i });
    case 'synthesis':
      return header.getByRole('tab', { name: /04\s*Synthesis|Synthesis|综合成果/i });
  }
}

export async function selectStageTab(page: Page, stage: StageId): Promise<void> {
  const tab = getStageTab(page, stage);
  await tab.click();
  await expect(tab).toHaveAttribute('aria-selected', 'true');
}

export async function assertZeroTopNavSettingsClutter(page: Page): Promise<void> {
  const header = getTopHeader(page);
  // 1. Strictly 3 stage tabs in desktop header (no 4th Deliverables / Settings tab)
  await expect(header.locator('[role="tab"]')).toHaveCount(3);

  // Project controls include the user-provided title in their accessible name.
  const controlsWithoutProjectTitles = header.locator(
    ':not([data-testid="project-switcher-trigger"], [data-testid^="project-item-"], [data-testid^="project-delete-"])',
  );
  await expect(
    header.getByRole('button', {
      name: /\b(settings?|config|preferences?|gear)\b|设置|配置/i,
    }).and(controlsWithoutProjectTitles),
  ).toHaveCount(0);
  await expect(
    header.locator(
      '[aria-label*="setting" i], [title*="setting" i], [aria-label*="设置"], [title*="设置"]',
    ).and(controlsWithoutProjectTitles),
  ).toHaveCount(0);

  // 3. Zero Lucide settings / cog / sliders SVG icons
  await expect(
    header.locator(
      'svg.lucide-settings, svg.lucide-settings-2, svg.lucide-cog, svg.lucide-sliders-horizontal',
    ),
  ).toHaveCount(0);
}

export function getProjectCapsuleButton(page: Page): Locator {
  const header = getTopHeader(page);
  return header
    .locator(
      'button[aria-haspopup="menu"], button[aria-haspopup="listbox"], button[aria-haspopup="dialog"], button[aria-label*="project" i], button[aria-label*="workspace" i], button[aria-label*="课题"]',
    )
    .or(
      header
        .locator('button:not([role="tab"]), summary')
        .filter({ hasNotText: /^(\+\s*)?Source$|添加信源|新增信源/i })
        .filter({
          hasText: /Case #04|East Alley|东巷|Project|课题|Workspace|Untitled/i,
        }),
    )
    .first();
}

export async function openProjectSwitcher(page: Page): Promise<Locator> {
  const header = getTopHeader(page);
  const capsule = getProjectCapsuleButton(page);
  if ((await capsule.count()) > 0) {
    const expanded = await capsule.getAttribute('aria-expanded');
    if (expanded !== 'true') {
      await capsule.click();
    }
    return capsule;
  }
  const combo = header.getByRole('combobox').first();
  await expect(combo).toBeVisible();
  return combo;
}

export async function switchProjectViaUi(
  page: Page,
  targetProjectTitle: string,
): Promise<void> {
  const trigger = await openProjectSwitcher(page);
  const tagName = await trigger.evaluate((el) => el.tagName.toLowerCase());
  if (tagName === 'select') {
    await trigger.selectOption({ label: targetProjectTitle });
    return;
  }
  const titleRx = new RegExp(escapeRegex(targetProjectTitle), 'i');
  const scopedOptionOrMenu = page
    .locator('[role="dialog"], [role="listbox"], [role="menu"]')
    .getByRole('option', { name: titleRx })
    .or(
      page
        .locator('[role="dialog"], [role="menu"]')
        .getByRole('menuitem', { name: titleRx }),
    );
  if ((await scopedOptionOrMenu.count()) > 0) {
    await scopedOptionOrMenu.first().click();
    return;
  }

  const globalOptionOrMenu = page
    .getByRole('option', { name: titleRx })
    .or(page.getByRole('menuitem', { name: titleRx }));
  if ((await globalOptionOrMenu.count()) > 0) {
    await globalOptionOrMenu.first().click();
    return;
  }

  const fallbackBtn = page
    .getByRole('button', { name: titleRx })
    .filter({ hasNotText: /^Project:\s*/i })
    .and(
      page.locator(
        'button:not([aria-haspopup]):not([data-testid^="project-delete-"]):not([aria-label^="Delete project" i])',
      ),
    )
    .first();
  await fallbackBtn.click();
}

export async function createBlankProjectViaUi(
  page: Page,
  projectTitle: string,
): Promise<void> {
  let dialogHandled = false;
  const onDialog = async (dlg: { accept(promptText?: string): Promise<void> }): Promise<void> => {
    dialogHandled = true;
    await dlg.accept(projectTitle);
  };
  page.once('dialog', onDialog);

  try {
    await openProjectSwitcher(page);

    const textInput = page
      .locator('input[data-testid="new-project-input"]')
      .or(
        page.getByRole('textbox', {
          name: /New project title|project|title|name|课题|名称/i,
        }),
      )
      .or(page.getByPlaceholder(/New.*project|project|title|name|课题|名称/i))
      .or(
        page.locator(
          'header.lg-header input[type="text"], header.lg-header input:not([type]), [role="dialog"] input[type="text"], [role="menu"] input',
        ),
      )
      .first();

    let inputVisible = await textInput.isVisible().catch(() => false);
    if (!inputVisible && !dialogHandled) {
      const newBtn = page
        .getByRole('menuitem', {
          name: /new.*project|create.*project|blank.*project|新建.*课题|创建.*课题|空白.*课题|\+\s*new/i,
        })
        .or(
          page.getByRole('button', {
            name: /new.*project|create.*project|blank.*project|新建.*课题|创建.*课题|空白.*课题|\+\s*new/i,
          }),
        )
        .first();
      if (await newBtn.isVisible().catch(() => false)) {
        await newBtn.click();
      }
      inputVisible = await textInput.isVisible().catch(() => false);
    }

    if (!dialogHandled && inputVisible) {
      await textInput.fill(projectTitle);
      const submitByAttr = page.locator(
        '[data-testid="create-project-btn"], header.lg-header form button[type="submit"], [role="dialog"] form button[type="submit"]',
      );
      const confirmBtn =
        (await submitByAttr.count()) > 0
          ? submitByAttr.first()
          : page
              .getByRole('button', {
                name: /^(\+\s*)?(New|Create|Save|Confirm|Add|OK|创建|确定|保存|新建)$/i,
              })
              .first();

      if (
        (await confirmBtn.isVisible().catch(() => false)) &&
        (await confirmBtn.isEnabled().catch(() => false))
      ) {
        await confirmBtn.click();
      } else {
        await textInput.press('Enter');
      }
    }
  } finally {
    page.removeListener('dialog', onDialog);
  }
}

export async function exportProjectJsonViaUi(
  page: Page,
): Promise<{ download: Download; bundle: ProjectExportBundle }> {
  await openProjectSwitcher(page);
  const exportBtn = page
    .getByRole('menuitem', {
      name: /export.*json|backup|download.*json|export.*project|导出.*JSON|导出.*课题|备份/i,
    })
    .or(
      page.getByRole('button', {
        name: /export.*json|backup|download.*json|export.*project|导出.*JSON|导出.*课题|备份/i,
      }),
    )
    .first();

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
  return getTopHeader(page).getByRole('button', {
    name: /^(\+\s*)?Source$|添加信源|新增信源/i,
  });
}

export function getAddSourceModal(page: Page): Locator {
  return page.getByRole('dialog', { name: /Add Source|添加信源|新增信源/i });
}

export async function openAddSourceModal(page: Page): Promise<Locator> {
  const modal = getAddSourceModal(page);
  if (!(await modal.isVisible().catch(() => false))) {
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

  if ((await modal.locator('input[type="file"]').count()) === 0) {
    const uploadTab = modal
      .getByRole('button', { name: /upload|file|本地|上传/i })
      .or(modal.getByRole('tab', { name: /upload|file|本地|上传/i }))
      .first();
    if (await uploadTab.isVisible().catch(() => false)) {
      await uploadTab.click();
    }
  }

  if (opts.title) {
    const titleInput = modal
      .getByLabel(/Title|标题/i)
      .or(modal.getByPlaceholder(/title|标题/i))
      .first();
    if (await titleInput.isVisible().catch(() => false)) {
      await titleInput.fill(opts.title);
    }
  }

  const payload: PlaywrightFilePayload =
    'toFilePayload' in file ? file.toFilePayload() : file;
  const fileInput = modal.locator('input[type="file"]').first();

  const shouldAwaitUpload = opts.waitForUploadResponse ?? true;
  let uploadTriggered = false;
  let resolvedStatus: number | null = null;

  const uploadWaitPromise = shouldAwaitUpload
    ? page.waitForResponse(
        (res) =>
          res.url().includes('/sources/upload') && res.request().method() === 'POST',
        { timeout: 30_000 },
      )
    : null;

  const reqListener = (req: { url(): string; method(): string }): void => {
    if (req.url().includes('/sources/upload') && req.method() === 'POST') {
      uploadTriggered = true;
    }
  };
  page.on('request', reqListener);

  try {
    await fileInput.setInputFiles(payload);
    await page.waitForTimeout(250);

    if (!uploadTriggered) {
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

    if (uploadWaitPromise) {
      const resp = await uploadWaitPromise;
      resolvedStatus = resp.status();
      await resp.finished().catch(() => undefined);
      if (resolvedStatus !== null && resolvedStatus >= 200 && resolvedStatus < 300) {
        await expect(modal).toBeHidden({ timeout: 5_000 }).catch(() => undefined);
      }
    }
  } finally {
    page.off('request', reqListener);
  }

  return resolvedStatus;
}

export async function pasteNoteViaModal(
  page: Page,
  input: { title: string; modality?: SourceModality; content: string },
): Promise<void> {
  const modal = await openAddSourceModal(page);
  const pasteTab = modal
    .getByRole('button', { name: /Paste Note|Custom|粘贴|笔记|文本/i })
    .or(modal.getByRole('tab', { name: /Paste Note|Custom|粘贴|笔记|文本/i }))
    .first();
  if (await pasteTab.isVisible().catch(() => false)) {
    await pasteTab.click();
  }

  await modal.getByLabel(/Title|标题/i).first().fill(input.title);
  if (input.modality) {
    const modSelect = modal.getByLabel(/Modality|模态/i).first();
    if (await modSelect.isVisible().catch(() => false)) {
      await modSelect.selectOption(input.modality);
    }
  }
  await modal
    .getByLabel(/Excerpt or Transcript|Content|摘录|内容/i)
    .first()
    .fill(input.content);

  const isBlankInput = !input.title.trim() || !input.content.trim();
  const alertAlreadyVisible = await modal
    .getByRole('alert')
    .first()
    .isVisible()
    .catch(() => false);
  const respPromise = page
    .waitForResponse(
      (res) => res.url().includes('/sources/note') && res.request().method() === 'POST',
      { timeout: isBlankInput ? 1_500 : 15_000 },
    )
    .catch(() => null);
  const alertPromise = alertAlreadyVisible
    ? new Promise<null>(() => {
        /* wait for HTTP response when alert was already present */
      })
    : modal
        .getByRole('alert')
        .first()
        .waitFor({ state: 'visible', timeout: isBlankInput ? 1_500 : 15_000 })
        .then(() => null)
        .catch(() => null);

  await modal.locator('form button[type="submit"]').first().click();

  const resp = await Promise.race([respPromise, alertPromise]);
  if (resp) {
    await resp.finished().catch(() => undefined);
    if (resp.status() >= 200 && resp.status() < 300) {
      await expect(modal).toBeHidden({ timeout: 5_000 }).catch(() => undefined);
    }
  }
}

export async function addCase04PresetViaModal(
  page: Page,
  presetHeading: 'R-04 Cabinet Inspection Photo' | 'Pedestrian Footfall Counter PDF',
): Promise<void> {
  const modal = await openAddSourceModal(page);
  const presetTab = modal
    .getByRole('button', { name: /Case Files|Presets|预设|案例/i })
    .or(modal.getByRole('tab', { name: /Case Files|Presets|预设|案例/i }))
    .first();
  if (await presetTab.isVisible().catch(() => false)) {
    await presetTab.click();
  }
  const row = modal
    .getByRole('heading', { name: presetHeading })
    .locator('xpath=ancestor::div[.//button][1]');
  const respPromise = page
    .waitForResponse(
      (res) => res.url().includes('/sources/preset') && res.request().method() === 'POST',
      { timeout: 15_000 },
    )
    .catch(() => null);
  await row.getByRole('button', { name: /^Add$|添加/i }).click();
  const resp = await respPromise;
  await resp?.finished().catch(() => undefined);
  if (resp && resp.status() >= 200 && resp.status() < 300) {
    await expect(modal).toBeHidden({ timeout: 5_000 }).catch(() => undefined);
  }
}

export function getThemeFilterList(page: Page): Locator {
  return page
    .getByTestId('slice-distribution-chart')
    .locator('[role="list"][aria-label="Theme filters"]');
}

export function getCueFilterList(page: Page): Locator {
  return page
    .getByTestId('slice-distribution-chart')
    .locator('[role="list"][aria-label="Cue filters"]');
}

export async function expandSliceCard(
  page: Page,
  sliceIdOrHeadline: string,
): Promise<Locator> {
  const cards = page.locator('section[aria-label="Curated Slices"] article');
  const id = `curated-slice-${sliceIdOrHeadline}`;
  const article = cards
    .and(page.locator(`[id=${JSON.stringify(id)}]`))
    .or(cards.filter({ hasText: sliceIdOrHeadline }))
    .first();

  await expect(article).toBeVisible();
  const headerBtn = article.locator('button[aria-expanded]').first();
  if ((await headerBtn.getAttribute('aria-expanded')) !== 'true') {
    await headerBtn.click();
  }
  await expect(article.locator('.fn-accordion[data-open="true"]')).toBeVisible();
  return article;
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
  return page.getByRole('group', { name: /ontology lenses|透镜/i });
}

export function getColdStartCard(page: Page): Locator {
  return page.locator('#main-stage .lg-card').first();
}

export function getInduceLensesButton(page: Page): Locator {
  return page.locator('#main-stage').getByRole('button', {
    name: /induce.*lens|propose.*lens|generate.*lens|归纳.*透镜|生成.*透镜/i,
  });
}

// ============================================================================
// 4. GraphStudioStage SVG Coordinates, Epistemic Edges & Zero Approval (F20)
// ============================================================================

export function getGraphCanvasSvg(page: Page): Locator {
  return page.getByRole('group', { name: 'Interactive Knowledge Graph canvas' });
}

export function getGraphNodeGroups(page: Page): Locator {
  return getGraphCanvasSvg(page).locator('g[role="button"][aria-label^="Entity "]');
}

export function getGraphNodeByName(page: Page, nodeName: string): Locator {
  return getGraphCanvasSvg(page).getByRole('button', {
    name: new RegExp(`^Entity ${escapeRegex(nodeName)}\\b`, 'i'),
  });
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
  return nodeGroup.evaluate((g) => {
    const rect = g.querySelector('rect');
    const transform = g.getAttribute('transform') ?? '';
    const trMatch = /translate\(\s*([-\d.]+)[,\s]+([-\d.]+)\s*\)/.exec(transform);
    const tx = trMatch ? Number(trMatch[1]) : 0;
    const ty = trMatch ? Number(trMatch[2]) : 0;
    if (rect) {
      const rx = Number(rect.getAttribute('x') ?? 0);
      const ry = Number(rect.getAttribute('y') ?? 0);
      const rw = Number(rect.getAttribute('width') ?? 186);
      const rh = Number(rect.getAttribute('height') ?? 62);
      return { x: tx + rx + rw / 2, y: ty + ry + rh / 2 };
    }
    return { x: tx, y: ty };
  });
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
  return page.getByRole('complementary', { name: 'Graph Evidence Dossier' });
}

// ============================================================================
// 5. AgentRail 3-State Dock, SidekickModelSetupCard & DeliverableCard (F21)
// ============================================================================

export function getSidekickDock(page: Page): Locator {
  return page.getByRole('region', { name: 'Sidekick Command & Chat Dock' });
}

export async function ensureSidekickComposerExpanded(page: Page): Promise<Locator> {
  const dock = getSidekickDock(page);
  await expect(dock).toBeVisible();
  await expect(dock.locator('xpath=ancestor::*[@inert]')).toHaveCount(0);
  const expandInputBtn = dock.getByRole('button', {
    name: /Expand Sidekick input|Ask Sidekick/i,
  });
  if (await expandInputBtn.isVisible().catch(() => false)) {
    await expandInputBtn.click();
  }
  const textarea = dock
    .locator('#sidekick-floating-input')
    .or(dock.locator('textarea'))
    .first();
  await expect(textarea).toBeVisible();
  return textarea;
}

export async function ensureSidekickThreadOpen(page: Page): Promise<Locator> {
  const dock = getSidekickDock(page);
  await ensureSidekickComposerExpanded(page);
  const historyBtn = dock
    .getByRole('button', {
      name: /Expand Sidekick conversation|History|Thread|对话|历史/i,
    })
    .first();
  if (await historyBtn.isVisible().catch(() => false)) {
    await historyBtn.click();
  }
  await expect(
    dock
      .locator('.fn-dock-shell > .fn-reveal > .fn-accordion[data-open="true"]')
      .or(dock.getByRole('button', { name: /Minimize Sidekick|收起|最小化/i }))
      .first(),
  ).toBeVisible();
  return dock;
}

export async function sendSidekickPromptViaUi(
  page: Page,
  prompt: string,
  opts: { waitForStreamComplete?: boolean } = {},
): Promise<void> {
  const textarea = await ensureSidekickComposerExpanded(page);
  const waitStream = opts.waitForStreamComplete ?? true;

  const streamRespPromise = waitStream
    ? page.waitForResponse(
        (res) =>
          res.url().includes('/sidekick/stream') && res.request().method() === 'POST',
        { timeout: 30_000 },
      )
    : null;

  await textarea.fill(prompt);
  const composer = textarea.locator('xpath=ancestor::form[1]');
  const sendBtn = composer
    .getByRole('button', { name: /Send message to Sidekick|Send|发送/i })
    .or(composer.locator('button[type="submit"]'))
    .first();
  await sendBtn.click();

  if (streamRespPromise) {
    const resp = await streamRespPromise;
    await resp.finished().catch(() => undefined);
  }
}

export function getModelSetupCardLocators(page: Page): {
  dock: Locator;
  slotMultimodal: Locator;
  slotFastExtract: Locator;
  slotDeepReasoning: Locator;
  slotEmbedding: Locator;
  googleComplianceWarning: Locator;
  googleCompliantAlternatives: Locator;
  codexSection: Locator;
  openAiChannelOption: Locator;
  baseUrlInput: Locator;
  apiKeyInput: Locator;
  modelIdInput: Locator;
  testConnectionBtn: Locator;
  saveConfigBtn: Locator;
} {
  const dock = getSidekickDock(page);
  const activeForm = dock
    .locator(
      '[data-testid="sidekick-model-setup-card"] form:visible, form[data-testid^="channel-panel-"]:visible, form:visible',
    )
    .first();
  return {
    dock,
    slotMultimodal: dock.getByText(
      /multimodal_ingest|multimodal\s*ingest|多模态.*(切片|解析|摄入)/i,
    ),
    slotFastExtract: dock.getByText(
      /fast_extract|fast\s*extract|快速.*(抽取|筛选)/i,
    ),
    slotDeepReasoning: dock.getByText(
      /deep_reasoning|deep\s*reasoning|深度.*推理/i,
    ),
    slotEmbedding: dock.getByText(/embedding|向量.*嵌入|语义向量/i),
    googleComplianceWarning: dock
      .getByTestId('google-agy-compliance-warning')
      .or(dock.getByText(/agy|oauth|google one|clause\s*6|封号|account\s*(ban|suspension)|prohibit/i))
      .first(),
    googleCompliantAlternatives: dock.getByText(
      /AI Studio|Vertex|ADC|Cloud Credits/i,
    ),
    codexSection: dock.getByText(/codex/i),
    openAiChannelOption: dock
      .getByRole('button', {
        name: /openai.*compatible|custom.*endpoint|openai\s*api|兼容接口/i,
      })
      .or(
        dock.getByRole('tab', {
          name: /openai.*compatible|custom.*endpoint|openai\s*api|兼容接口/i,
        }),
      )
      .first(),
    baseUrlInput: activeForm
      .getByPlaceholder(/http|base.*url|endpoint|\/v1/i)
      .or(activeForm.getByLabel(/base\s*url|endpoint|接口地址/i))
      .first(),
    apiKeyInput: activeForm
      .locator('input[type="password"]')
      .or(activeForm.getByLabel(/api\s*key|密钥/i))
      .first(),
    modelIdInput: activeForm
      .getByLabel(/Chat Model|Codex Model|Multimodal.*Model|Model|模型/i)
      .or(activeForm.getByPlaceholder(/gpt|mock-|gemini|model/i))
      .first(),
    testConnectionBtn: activeForm
      .getByRole('button', {
        name: /test.*connection|test.*gemini|\btest\b|\bverify\b|测试.*连接|连通性/i,
      })
      .first(),
    saveConfigBtn: activeForm
      .locator('button[type="submit"]')
      .or(
        activeForm.getByRole('button', {
          name: /save|apply|bind|confirm|保存|应用|绑定/i,
        }),
      )
      .first(),
  };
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
