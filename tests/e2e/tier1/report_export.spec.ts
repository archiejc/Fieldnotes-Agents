import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import {
  CASE_04_EXPECTED,
  expect,
  exportProjectJsonViaUi,
  getStageTab,
  openWorkbench,
  selectStageTab,
  test,
} from '../helpers/fixtures';

async function downloadReport(page: Page, version: number) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('topnav-export-btn').click(),
  ]);
  expect(download.suggestedFilename()).toMatch(new RegExp(`-v${version}\\.md$`));
  const markdown = await readFile(await download.path(), 'utf8');
  expect(markdown).toMatch(/^# /);
  expect(markdown).not.toMatch(/"(?:sources|slices|agentMessages|workspace)"\s*:/);
  return markdown;
}

test('Report downloads follow the selected version and language while project backups stay in the menu', async ({
  api, appServer, page,
}) => {
  const { project } = await api.seedCase04();
  const run = await api.streamSidekick(project.id, {
    stage: 'studio',
    prompt: 'Draft a revised research framework from the current graph.',
    explicitAction: { kind: 'synthesize_artifact', artifactKind: 'framework' },
  });
  expect(run.httpStatus).toBe(200);
  const { workspace } = await api.getWorkspace(project.id);
  const [v2, v1] = workspace.artifactHistory!;
  expect([v2.versionNo, v1.versionNo]).toEqual([2, 1]);

  const backups: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.endsWith('/export')) backups.push(request.url());
  });
  await openWorkbench(page, appServer.origin);
  await selectStageTab(page, 'synthesis');
  const title = page.getByTestId('synthesis-reading-card').getByRole('heading', { level: 1 });
  await expect(page.getByTestId('report-version-v2')).toHaveAttribute('aria-pressed', 'true');
  await expect(title).toHaveText(v2.title);
  expect(await downloadReport(page, 2)).toBe(v2.markdownContent);

  await page.getByTestId('report-version-v1').click();
  await expect(page.getByTestId('report-version-v1')).toHaveAttribute('aria-pressed', 'true');
  await expect(title).toHaveText('Nighttime Mobility & Lighting Governance Framework');
  const english = await downloadReport(page, 1);
  expect(english).toContain(`# ${await title.innerText()}`);
  expect(english).toContain('[SLC-01]');
  expect(english).toContain('**Graph Provenance:**');

  await page.getByTestId('language-toggle-btn').click();
  await expect(title).toHaveText(CASE_04_EXPECTED.initialArtifact.title);
  expect(await downloadReport(page, 1)).toBe(v1.markdownContent);
  await selectStageTab(page, 'sources');
  expect(await downloadReport(page, 1)).toBe(v1.markdownContent);
  expect(backups).toHaveLength(0);

  const { download, bundle } = await exportProjectJsonViaUi(page);
  expect(download.suggestedFilename()).toMatch(/-backup\.json$/);
  expect(bundle.project.id).toBe(project.id);
  expect(bundle.artifacts).toHaveLength(2);
  expect(bundle.sources).toHaveLength(CASE_04_EXPECTED.counts.sources);
  expect(bundle.agentMessages.length).toBeGreaterThan(0);
});

test('A project with no report opens Synthesis without downloading any file', async ({
  api, appServer, page,
}) => {
  await api.createProject({ title: 'No report yet' });
  await openWorkbench(page, appServer.origin);
  const downloads: string[] = [];
  page.on('download', (file) => downloads.push(file.suggestedFilename()));
  await expect(getStageTab(page, 'sources')).toHaveAttribute('aria-selected', 'true');
  const button = page.getByTestId('topnav-export-btn');
  await button.click();
  await expect(getStageTab(page, 'synthesis')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('synthesis-report-empty')).toBeVisible();
  await expect(page.getByTestId('report-generate-btn')).toBeVisible();
  await expect(button).toBeDisabled();
  await selectStageTab(page, 'studio');
  const graph = page.getByTestId('graph-studio-stage');
  await expect(graph.getByRole('button', { name: 'Copy MD' })).toBeDisabled();
  await expect(graph.getByRole('button', { name: 'Download Markdown' })).toBeDisabled();
  await expect(graph.getByTestId('studio-save-drive-btn')).toBeEnabled();
  expect(downloads).toEqual([]);
});
