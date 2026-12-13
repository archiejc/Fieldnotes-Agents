import {
  CASE_04_EXPECTED,
  expect,
  getProjectCapsuleButton,
  openSampleWorkbench,
  test,
} from '../helpers/fixtures';

test('[F17] project navigation stays readable and usable at phone, tablet and desktop widths', async ({
  page,
  appServer,
}) => {
  await openSampleWorkbench(page, appServer);
  const trigger = getProjectCapsuleButton(page);
  const title = trigger.getByTestId('project-switcher-title');
  const hub = page.getByTestId('topnav-return-hub-btn');
  const menu = page.getByTestId('project-switcher-menu');
  const sample = page.getByTestId('hub-project-card-' + CASE_04_EXPECTED.projectId);
  const overflow = (el: Element) => el.scrollWidth - el.clientWidth;

  for (const locale of ['en', 'zh']) {
    if (locale === 'zh') await page.getByTestId('language-toggle-btn').click();
    const stages = page.getByRole('tablist', {
      name: locale === 'en' ? 'Investigation stages' : '研究阶段导航',
    }).getByRole('tab');

    for (const width of [390, 768, 1024, 1280]) {
      await test.step(`${locale} at ${width}px`, async () => {
        await page.setViewportSize({ width, height: 844 });
        await expect(stages).toHaveCount(4);
        await expect(hub).toBeInViewport({ ratio: 1 });
        await expect(trigger).toBeInViewport({ ratio: 1 });
        // A fully visible button can still have a zero-width title between its icons.
        await expect(title).toBeVisible();
        expect(await title.evaluate((el) => el.clientWidth)).toBeGreaterThanOrEqual(40);
        expect(await page.getByTestId('topnav-left-overflow-box').evaluate(overflow)).toBe(0);

        await trigger.click();
        await expect(menu.getByRole('option', { selected: true })).toBeInViewport({ ratio: 1 });
        await expect(menu.getByTestId('new-project-input')).toBeInViewport({ ratio: 1 });
        expect(await menu.evaluate(overflow)).toBe(0);
        expect(await page.locator('html').evaluate(overflow)).toBe(0);
        await page.keyboard.press('Escape');
        await expect(menu).toBeHidden();

        await hub.click();
        await sample.click();
        await stages.nth(1).click();
        await expect(stages.nth(1)).toHaveAttribute('aria-selected', 'true');
        await stages.first().click();
        await expect(page.getByTestId('data-curation-tab')).toBeVisible();
      });
    }
  }
});
