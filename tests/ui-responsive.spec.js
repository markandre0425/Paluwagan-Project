import { test, expect } from '@playwright/test';

const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:4173';

const VIEWPORTS = [
  { name: 'xs', width: 320, height: 667 },
  { name: 'sm', width: 640, height: 800 },
  { name: 'md', width: 768, height: 900 },
  { name: 'lg', width: 1024, height: 900 },
  { name: 'xl', width: 1280, height: 900 },
  { name: '2xl', width: 1536, height: 960 },
];

async function mockApi(page) {
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const url = req.url();
    if (url.includes('/api/groups') && req.method() === 'GET') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, groups: [] }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });
}

async function assertNoHorizontalOverflow(page, label) {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    scrollWidth,
    `Horizontal overflow on ${label}: scrollWidth=${scrollWidth} > innerWidth=${innerWidth}`
  ).toBeLessThanOrEqual(innerWidth + 1);
}

async function assertHeaderButtonsInBounds(page, viewport, checkTouchTargets = false) {
  const buttons = page.locator('header button:visible');
  const count = await buttons.count();
  expect(count, 'Expected visible buttons in header').toBeGreaterThan(0);

  for (let i = 0; i < count; i++) {
    const btn = buttons.nth(i);
    const box = await btn.boundingBox();
    if (!box) continue;
    const text = (await btn.innerText()).trim() || (await btn.getAttribute('aria-label')) || `btn#${i}`;
    expect(box.x, `Header button "${text}" clipped left`).toBeGreaterThanOrEqual(-1);
    expect(
      box.x + box.width,
      `Header button "${text}" clipped right (${box.x + box.width} > ${viewport.width})`
    ).toBeLessThanOrEqual(viewport.width + 1);
    if (checkTouchTargets) {
      expect(box.height, `Header button "${text}" height < 44px on xs`).toBeGreaterThanOrEqual(43.5);
    }
  }
}

async function openAndAssertDropdown(page, viewport, name, optionToPick) {
  const trigger = page.getByRole('combobox', { name });
  await trigger.scrollIntoViewIfNeeded();
  await expect(trigger).toBeVisible();
  await trigger.click();

  const listbox = page.getByRole('listbox');
  await expect(listbox).toBeVisible();

  // Wait one frame for portal positioning
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  const box = await listbox.boundingBox();
  expect(box, `Listbox "${name}" has no boundingBox`).not.toBeNull();
  expect(box.x, `Listbox "${name}" clipped left at ${viewport.name}`).toBeGreaterThanOrEqual(0);
  expect(box.y, `Listbox "${name}" clipped top at ${viewport.name}`).toBeGreaterThanOrEqual(0);
  expect(
    box.x + box.width,
    `Listbox "${name}" clipped right at ${viewport.name} (${box.x + box.width} > ${viewport.width})`
  ).toBeLessThanOrEqual(viewport.width + 0.5);
  expect(
    box.y + box.height,
    `Listbox "${name}" clipped bottom at ${viewport.name} (${box.y + box.height} > ${viewport.height})`
  ).toBeLessThanOrEqual(viewport.height + 0.5);

  if (optionToPick) {
    const opt = listbox.getByRole('option', { name: optionToPick });
    await expect(opt).toBeVisible();
    await opt.click();
    await expect(listbox).toBeHidden();
  } else {
    await page.keyboard.press('Escape');
    await expect(listbox).toBeHidden();
  }
}

async function clickTab(page, tabNameRegex) {
  const nav = page.locator('header nav');
  await nav.getByRole('button', { name: tabNameRegex }).click();
}

for (const vp of VIEWPORTS) {
  test.describe(`Responsive UI & Portal Dropdowns @ ${vp.name} (${vp.width}x${vp.height})`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test(`header, tabs, dropdowns, buttons & modal stay unclipped`, async ({ page }) => {
      await mockApi(page);
      await page.goto(BASE_URL, { waitUntil: 'networkidle' });

      // Ensure Setup tab is visible and check header across all tabs
      await assertHeaderButtonsInBounds(page, vp, vp.name === 'xs');

      for (const tabRe of [/live/i, /setup/i, /ledger/i, /member/i]) {
        await clickTab(page, tabRe);
        await assertNoHorizontalOverflow(page, `${vp.name} tab ${tabRe}`);
        await assertHeaderButtonsInBounds(page, vp, vp.name === 'xs');
      }

      // Go to Setup tab
      await clickTab(page, /setup/i);

      // 1. Group Setup -> Schedule dropdown
      await openAndAssertDropdown(page, vp, 'Schedule', 'Weekly');
      await expect(page.getByRole('combobox', { name: 'Schedule' })).toContainText('Weekly');

      // Keyboard navigation check on xs & md
      if (vp.name === 'xs' || vp.name === 'md') {
        const sched = page.getByRole('combobox', { name: 'Schedule' });
        await sched.focus();
        await page.keyboard.press('ArrowDown');
        await expect(page.getByRole('listbox')).toBeVisible();
        await page.keyboard.press('ArrowDown');
        await page.keyboard.press('Enter');
        await expect(page.getByRole('listbox')).toBeHidden();
        await expect(sched).toContainText('15th/30th Semi-Monthly');

        // Open and Escape without changing
        await page.keyboard.press('Enter');
        await expect(page.getByRole('listbox')).toBeVisible();
        await page.keyboard.press('ArrowUp');
        await page.keyboard.press('Escape');
        await expect(page.getByRole('listbox')).toBeHidden();
        await expect(sched).toContainText('15th/30th Semi-Monthly');
      }

      // 2. Enable Optional Capped Late-Fee Rules & test Fee Type + Destination dropdowns
      const lateFeeToggle = page.getByRole('button', { name: 'Disabled' });
      if (await lateFeeToggle.isVisible()) {
        await lateFeeToggle.click();
      }
      await openAndAssertDropdown(page, vp, 'Fee Type', 'Percent (%)');
      await expect(page.getByRole('combobox', { name: 'Fee Type' })).toContainText('Percent (%)');

      await openAndAssertDropdown(page, vp, 'Destination', 'Delayed Payout Recipient');
      await expect(page.getByRole('combobox', { name: 'Destination' })).toContainText('Delayed Payout Recipient');

      // 3. Add 2 members (Alice, Bob) so Live Draw & Member Link dropdowns appear
      const nameInput = page.getByLabel('Member name');
      const addBtn = page.getByRole('button', { name: 'Add', exact: true });
      for (const member of ['Alice', 'Bob']) {
        await nameInput.fill(member);
        await addBtn.click();
      }

      // 4. Member Link tab -> Preview member portal & Select Round dropdowns
      await clickTab(page, /member/i);
      await assertNoHorizontalOverflow(page, `${vp.name} member tab with members`);

      const previewPortal = page.getByRole('combobox', { name: 'Preview member portal' });
      if (await previewPortal.isVisible()) {
        await openAndAssertDropdown(page, vp, 'Preview member portal', /Bob/);
        await expect(previewPortal).toContainText('Bob');
      }

      const selectRound = page.getByRole('combobox', { name: 'Select Round' });
      if (await selectRound.isVisible()) {
        await openAndAssertDropdown(page, vp, 'Select Round', /Round 2/);
        await expect(selectRound).toContainText('Round 2');
      }

      // 5. Settings modal viewport bounds & Escape close
      const settingsBtn = page.locator('header').getByRole('button', { name: /settings/i }).first();
      await settingsBtn.click();
      const dialog = page.getByRole('dialog');
      await expect(dialog).toBeVisible();
      const panel = dialog.locator('> div').first();
      const panelBox = await panel.boundingBox();
      expect(panelBox, 'Settings modal panel has no boundingBox').not.toBeNull();
      expect(panelBox.x).toBeGreaterThanOrEqual(0);
      expect(panelBox.y).toBeGreaterThanOrEqual(0);
      expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(vp.width + 1);
      expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(vp.height + 1);
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
    });
  });
}
