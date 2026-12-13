import { createPdfFixture, expect, test } from '../helpers/fixtures';

test('[F18] an English project shows its own first PDF and announces scope changes in English', async ({
  appServer,
  page,
}) => {
  await page.goto(`${appServer.origin}/?lang=en`);
  await page.getByTestId('kinetic-cover-enter-btn').click();
  await page.getByTestId('welcome-create-first-project-card').click();
  await page.getByTestId('hub-create-project-input').fill('Tender review');
  await page.getByTestId('hub-create-project-submit').click();

  const pdf = createPdfFixture({ filename: 'RFP.pdf', title: 'RFP' });
  await page.getByTestId('topnav-add-source-btn').click();
  await page.getByTestId('upload-source-file-input').setInputFiles(pdf.toFilePayload());
  await page.getByLabel('Custom Title (Optional)').fill('RFP');
  await page.getByTestId('upload-source-submit').click();

  const detail = page.getByTestId(/^slice-detail-view-/);
  await expect(detail).toContainText(/Excerpt \d+ · RFP/);
  await page.getByTestId('sources-left-rail-list').getByText('RFP', { exact: true }).click();
  await expect(page.getByRole('navigation', { name: 'Drill-down breadcrumb' })).toContainText('RFP');
  await expect(page.getByRole('status').filter({ hasText: 'in scope' })).toHaveText(
    /^\d+ of \d+ excerpts? in scope\.$/,
  );

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByLabel('Mobile source filter')).toContainText('RFP');
  await expect(page.locator('body')).not.toContainText('Municipal Repair Log');
});
