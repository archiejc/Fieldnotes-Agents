import fs from 'node:fs/promises';
import {
  createBlankProjectViaUi,
  expect,
  getProjectCapsuleButton,
  getStageTab,
  ensureSidekickComposerExpanded,
  openAddSourceModal,
  openWorkbench,
  selectStageTab,
  sendSidekickPromptViaUi,
  switchProjectViaUi,
  test,
} from '../helpers/fixtures';

test.describe('Project navigation and recovery', () => {
  test('a host link opens its requested project and stage on first visit and refresh', async ({
    appServer, api, page,
  }) => {
    const { project } = await api.seedCase04();
    const { project: other } = await api.createProject({ title: 'Other active project' });
    expect((await api.getBootstrap()).activeProjectId).toBe(other.id);

    await page.goto(`${appServer.origin}/?lang=en&project=${project.id}&stage=synthesis`);
    await expect(getStageTab(page, 'synthesis')).toHaveAttribute('aria-selected', 'true');
    expect((await api.getBootstrap()).activeProjectId).toBe(project.id);
    await page.reload();
    await expect(getStageTab(page, 'synthesis')).toHaveAttribute('aria-selected', 'true');

    await page.goto(appServer.origin + '/?lang=en&project=missing&stage=studio');
    await expect(page.getByTestId('project-error')).toContainText('Could not open');
    await expect(page.getByTestId('hub-project-card-' + project.id)).toBeVisible();
    await expect(getProjectCapsuleButton(page)).toHaveCount(0);
  });

  test('a stale card cannot export a different project or open the wrong workbench', async ({
    appServer, api, page,
  }) => {
    const { project: stale } = await api.createProject({ title: 'Archived study' });
    const { project: active } = await api.createProject({ title: 'Private study' });
    await page.goto(appServer.origin + '/?view=hub&lang=en');
    const card = page.getByTestId('hub-project-card-' + stale.id);
    await expect(card).toBeVisible();
    await api.deleteProject(stale.id);

    const downloads: string[] = [];
    page.on('download', (download) => downloads.push(download.suggestedFilename()));
    await page.getByTestId('hub-export-project-' + stale.id).click();
    await expect(page.getByTestId('project-error')).toContainText('No backup was downloaded');
    await card.click();
    await expect(page.getByTestId('project-error')).toContainText('Could not open');
    await expect(card).toHaveCount(0);
    await expect(page.getByTestId('hub-project-card-' + active.id)).toBeVisible();
    await expect(getProjectCapsuleButton(page)).toHaveCount(0);
    expect((await api.getBootstrap()).activeProjectId).toBe(active.id);
    expect(downloads).toEqual([]);
  });

  test('switching projects clears unsent messages and pending files', async ({
    appServer, api, page,
  }) => {
    await api.createProject({ title: 'Research B' });
    await api.createProject({ title: 'Research A' });
    await openWorkbench(page, appServer.origin);
    const composer = await ensureSidekickComposerExpanded(page);
    await composer.fill('Notes for A only');
    const modal = await openAddSourceModal(page);
    await modal.getByTestId('upload-source-file-input').setInputFiles({
      name: 'Confidential-A.txt', mimeType: 'text/plain', buffer: Buffer.from('Private A'),
    });
    await expect(modal).toContainText('Confidential-A.txt');
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    await switchProjectViaUi(page, 'Research B');
    await expect(await ensureSidekickComposerExpanded(page)).toHaveValue('');
    await openAddSourceModal(page);
    await expect(modal).not.toContainText('Confidential-A.txt');
    await expect(modal.getByTestId('upload-source-submit')).toBeDisabled();
  });

  test('a failed create keeps the title and summary and a retry creates just one project', async ({
    appServer, api, page,
  }) => {
    await page.goto(appServer.origin + '/?view=hub&lang=en');
    await page.getByTestId('welcome-create-first-project-card').click();
    const modal = page.getByTestId('hub-create-project-modal');
    const name = modal.getByTestId('hub-create-project-input');
    const description = modal.getByTestId('hub-create-project-desc');
    const submit = modal.getByTestId('hub-create-project-submit');
    await name.fill('Tender review');
    await description.fill('Evidence for the procurement team');
    await page.route('**/api/projects', (route) => route.fulfill({
      status: 500, json: { error: 'Temporary failure' },
    }), { times: 1 });

    await submit.click();
    await expect(modal.getByRole('alert')).toContainText('Please try again');
    await expect(name).toHaveValue('Tender review');
    await expect(description).toHaveValue('Evidence for the procurement team');
    await submit.click();
    await expect(getProjectCapsuleButton(page)).toHaveText('Tender review');
    const { projects } = await api.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0].description).toBe('Evidence for the procurement team');
  });

  test('a bootstrap error offers a retry, and temporary projects stay isolated offline', async ({
    appServer, api, page,
  }) => {
    const { project } = await api.createProject({ title: 'Saved online' });
    const url = appServer.origin + '/?view=hub&lang=en';
    // Keep the outage in place through the API client's automatic GET retries.
    const failBootstrap = () => page.route('**/api/bootstrap', (route) =>
      route.fulfill({ status: 503, json: { error: 'Unavailable' } }));
    await failBootstrap();
    await page.goto(url);
    await expect(page.getByRole('alert')).toContainText('Could not load your projects');
    await expect(page.getByTestId('hub-welcome-grid')).toHaveCount(0);
    await page.unroute('**/api/bootstrap');
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByTestId('hub-project-card-' + project.id)).toBeVisible();

    await failBootstrap();
    await page.reload();
    await page.getByRole('button', { name: 'Continue offline' }).click();
    await expect(page.getByTestId('hub-settings-btn')).toHaveAttribute('title', /Offline/);
    await page.getByTestId('welcome-create-first-project-card').click();
    await page.getByTestId('hub-create-project-input').fill('Local A');
    await page.getByTestId('hub-create-project-submit').click();
    await expect(getProjectCapsuleButton(page)).toHaveText('Local A');
    const fileWrites: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/sources/')) fileWrites.push(req.url());
    });
    const modal = await openAddSourceModal(page);
    await modal.getByTestId('upload-source-file-input').setInputFiles({
      name: 'Private.txt', mimeType: 'text/plain', buffer: Buffer.from('Offline'),
    });
    await modal.getByTestId('upload-source-submit').click();
    await expect(modal.getByRole('alert')).toContainText('File import requires the local service');
    await modal.getByTestId('add-source-tab-custom').click();
    await modal.locator('#custom-src-title').fill('Private note');
    await modal.locator('#custom-src-body').fill('An offline note about the bid.');
    await modal.locator('form button[type="submit"]').click();
    await expect(modal).toBeHidden();
    expect(fileWrites).toEqual([]);
    await selectStageTab(page, 'synthesis');
    await expect(page.getByTestId('synthesis-report-empty')).toBeVisible();
    await sendSidekickPromptViaUi(page, 'Draft a report', { waitForStreamComplete: false });
    await expect(page.getByTestId('sidekick-right-dock')).toContainText('needs the local service');
    await expect(page.getByTestId('synthesis-report-empty')).toBeVisible();
    await createBlankProjectViaUi(page, 'Local B');
    await switchProjectViaUi(page, 'Local A');
    await expect(page).toHaveTitle(/Local A/);
    await page.getByTestId('topnav-return-hub-btn').click();
    const localB = page.getByText('Local B', { exact: true });
    const card = page.locator('[data-testid^=hub-project-card-]').filter({ has: localB });
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      card.getByRole('button', { name: /Export backup/ }).click(),
    ]);
    const { workspace } = JSON.parse(await fs.readFile(await download.path(), 'utf8'));
    expect(workspace.projectTitle).toBe('Local B');
    expect(download.suggestedFilename()).toBe(workspace.projectId + '-snapshot.json');
    expect((await api.listProjects()).projects.map((p) => p.id)).toEqual([project.id]);
  });
});
