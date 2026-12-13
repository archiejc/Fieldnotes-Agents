import { expect, test } from '../helpers/fixtures';

test('[F05] case numbers distinguish projects and delete confirmation keeps keyboard focus', async ({
  api,
  page,
}) => {
  const first = await api.createProject({
    title: 'Case #12 – Follow-up',
    description: 'Compare with Case #13 – Follow-up',
  });
  const second = await api.createProject({
    title: 'Case #13 – Follow-up',
    description: 'Compare with Case #12 – Follow-up',
  });
  await page.goto(`${api.origin}/?view=hub&lang=en`);

  for (const { project } of [first, second]) {
    const card = page.getByTestId(`hub-project-card-${project.id}`);
    await expect(card.getByRole('heading', { name: project.title, exact: true })).toBeVisible();
    await expect(card.getByTestId(`hub-project-desc-${project.id}`)).toHaveText(project.description);
    await expect(card.getByTestId(`hub-delete-project-${project.id}`)).toHaveAccessibleName(
      `Delete project ${project.title}`,
    );
  }

  const trigger = page.getByTestId(`hub-delete-project-${first.project.id}`);
  await trigger.press('Enter');
  const dialog = page.getByRole('alertdialog');
  const close = dialog.getByRole('button', { name: 'Close dialog' });
  const cancel = dialog.getByTestId('delete-project-cancel-btn');
  const confirm = dialog.getByTestId('delete-project-confirm-btn');
  await expect(dialog).toContainText('Case #12 – Follow-up');
  await expect(dialog).not.toContainText('Case #13');
  await expect(cancel).toBeFocused();

  await page.keyboard.press('Shift+Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(confirm).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  const otherTrigger = page.getByTestId(`hub-delete-project-${second.project.id}`);
  await otherTrigger.click();
  await expect(dialog).toContainText('Case #13 – Follow-up');
  await cancel.click();
  await expect(dialog).toBeHidden();
  await expect(otherTrigger).toBeFocused();
  const { projects } = await api.listProjects();
  expect(projects.map((p) => p.id).sort()).toEqual([first.project.id, second.project.id].sort());
});
