import assert from 'node:assert/strict';
import type { Locator, Page } from '@playwright/test';
import {
  createBlankProjectViaUi,
  ensureSidekickThreadOpen,
  expandSliceCard,
  expect,
  getColdStartCard,
  getInduceLensesButton,
  getOntologyLensGroup,
  getSidekickDock,
  getSliceMediaPlayButton,
  getStageTab,
  selectStageTab,
  type OpaqueApiClient,
  type SwitchLensResponse,
} from '../helpers/fixtures';

export async function createAndActivateBlankProjectInUi(
  page: Page,
  api: OpaqueApiClient,
  projectTitle: string,
) {
  const before = await api.listProjects();
  if (before.projects.length === 0) {
    await page.goto(`${api.origin}/?lang=en&cover=0`);
    await page.getByTestId('welcome-create-first-project-card').click();
    await page.getByTestId('hub-create-project-input').fill(projectTitle);
    await page.getByTestId('hub-create-project-submit').click();
  } else {
    await createBlankProjectViaUi(page, projectTitle);
  }

  await expect(getStageTab(page, 'sources')).toHaveAttribute('aria-selected', 'true');
  const { activeProjectId, projects } = await api.listProjects();
  const project = projects.find((p) => p.id === activeProjectId);
  assert.ok(project);
  expect(project.title).toBe(projectTitle);
  expect(before.projects.map((p) => p.id)).not.toContain(project.id);
  return { projectId: project.id, projectTitle };
}

export async function induceThreeLensesFromStage02Ui(
  page: Page,
  api: OpaqueApiClient,
  projectId: string,
  expectedMinFocusedSlices: number,
) {
  await selectStageTab(page, 'ontology');
  await expect(getColdStartCard(page)).toBeVisible();

  const { slices } = (await api.getWorkspace(projectId)).workspace;
  const focused = slices.filter((sl) => sl.focused).length;
  expect(focused).toBeGreaterThanOrEqual(expectedMinFocusedSlices);
  await expect(page.getByTestId('cold-start-slice-count')).toHaveText(
    `${focused} / ${slices.length} focused excerpts ready`,
  );

  const [stream] = await Promise.all([
    page.waitForResponse(
      (res) =>
        res.url().endsWith(`/api/projects/${encodeURIComponent(projectId)}/sidekick/stream`) &&
        res.request().method() === 'POST',
      { timeout: 30_000 },
    ),
    getInduceLensesButton(page).click(),
  ]);
  expect(stream.status()).toBe(200);
  expect(await stream.finished()).toBeNull();

  const { workspace } = await api.getWorkspace(projectId);
  expect(workspace.ontologyColdStart).toBe(false);
  expect(workspace.lenses).toHaveLength(3);
  expect(workspace.canonicalNodes?.length).toBeGreaterThan(0);
  await expect(getOntologyLensGroup(page).getByRole('button')).toHaveCount(3);
}

export async function switchLens(page: Page, lens: Locator) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) => res.url().endsWith('/ontology/lens') && res.request().method() === 'POST',
      { timeout: 15_000 },
    ),
    lens.click(),
  ]);
  expect(response.status()).toBe(200);
  await expect(lens).toHaveAttribute('aria-pressed', 'true');
  return (await response.json()) as SwitchLensResponse;
}

export async function playExcerptAndCheckRange(
  page: Page,
  sourceId: string,
  sliceId: string,
  modality: 'audio' | 'video',
) {
  // Metadata can be requested as soon as the excerpt opens.
  const [response, card] = await Promise.all([
    page.waitForResponse(
      (res) =>
        res.url().includes(`/sources/${sourceId}/media`) &&
        res.request().headers().range?.startsWith('bytes='),
      { timeout: 15_000 },
    ),
    expandSliceCard(page, sliceId).then(async (detail) => {
      const play = getSliceMediaPlayButton(detail, modality);
      await play.click();
      await expect(play).toHaveAccessibleName(`Pause ${modality} clip`);
      return detail;
    }),
  ]);
  expect(response.status()).toBe(206);
  expect(response.headers()['content-range']).toMatch(/^bytes \d+-\d+\/\d+$/);

  // Preloading metadata can satisfy the Range request before playback starts.
  // Check the native clock past the excerpt's seek offset.
  const media = card.getByTestId(`slice-${modality}-${sliceId}`);
  const start = await card.getByRole('slider').getAttribute('aria-valuemin');
  assert.ok(start !== null);
  await expect.poll(
    () => media.evaluate(
      (el: HTMLMediaElement, startSec) => !el.paused && !el.seeking && el.currentTime > startSec,
      Number(start),
    ),
    { timeout: 15_000 },
  ).toBe(true);
  return card;
}

export async function triggerMarkdownDownloadViaUi(page: Page) {
  await ensureSidekickThreadOpen(page);
  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 20_000 }),
    getSidekickDock(page).getByTestId('deliverable-download-md').last().click(),
  ]);
  const chunks: Buffer[] = [];
  for await (const chunk of await download.createReadStream()) {
    chunks.push(chunk);
  }
  return {
    suggestedFilename: download.suggestedFilename(),
    markdown: Buffer.concat(chunks).toString('utf-8'),
  };
}
