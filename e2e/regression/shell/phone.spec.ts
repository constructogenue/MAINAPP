import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import { accountButton, accountMenu, navLink, newButton, topBar, open, openSection, poolProject } from './_helpers';

/**
 * The frame at a phone's width (375×812): the menu button, the drawer, its
 * scrim, and what the phone bar leaves out. The fixture's context is created
 * without the project's `use` options, so each test sets the viewport itself.
 */

async function atPhone(page: Page, path = '/'): Promise<void> {
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, path);
}

async function openDrawer(page: Page): Promise<void> {
  await topBar(page).getByRole('button', { name: 'Open menu' }).click();
  await expect(page.locator('.app')).toHaveAttribute('data-menu', 'open');
}

test('T-SHELL-042 · Phone: the menu button opens the drawer', async ({ as }) => {
  const page = await as('site');
  await atPhone(page);
  await expect(page.locator('aside.side')).not.toBeInViewport();
  await openDrawer(page);
  const button = topBar(page).getByRole('button', { name: 'Close the menu' });
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('aside.side')).toBeInViewport();
  await expect(navLink(page, 'Today')).toBeVisible();
});

test('T-SHELL-043 · Phone: tapping the scrim closes the drawer', async ({ as }) => {
  const page = await as('site');
  await atPhone(page);
  await openDrawer(page);
  // the drawer covers the left of the window; the scrim's right edge is bare
  await page.locator('.scrim').click({ position: { x: 360, y: 600 } });
  await expect(page.locator('.app')).not.toHaveAttribute('data-menu', /.*/);
  await expect(page.locator('.scrim')).toHaveCount(0);
  await expect(topBar(page).getByRole('button', { name: 'Open menu' })).toHaveAttribute('aria-expanded', 'false');
});

test('T-SHELL-044 · Phone: Escape closes the drawer', async ({ as }) => {
  const page = await as('site');
  await atPhone(page, '/documents');
  await openDrawer(page);
  const before = page.url();
  await page.keyboard.press('Escape');
  await expect(page.locator('.app')).not.toHaveAttribute('data-menu', /.*/);
  expect(page.url()).toBe(before);
});

test('T-SHELL-045 · Phone: choosing a link closes the drawer', async ({ as }) => {
  const page = await as('site');
  await atPhone(page);
  await openDrawer(page);
  await openSection(page, 'Site');
  await navLink(page, 'Daily reports').click();
  await expect(page).toHaveURL(/\/site-reports$/);
  await expect(page.locator('.app')).not.toHaveAttribute('data-menu', /.*/);
  await expect(page.locator('.scrim')).toHaveCount(0);
});

test('T-SHELL-046 · Phone: no quick-create and no Settings gear', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await atPhone(page);
  await accountButton(page).click();
  const menu = accountMenu(page);
  await expect(menu.getByRole('menuitem', { name: /Your preferences/ })).toBeVisible();
  await expect(menu.getByRole('group', { name: 'Theme' })).toBeVisible();
  await expect(menu.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await page.keyboard.press('Escape');
  const gear = topBar(page).getByRole('link', { name: 'Settings' });
  await openDrawer(page);
  const drawerSettings = page.locator('aside.side a[href^="/settings"]');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-10', {
    symptom: async () => {
      await expect(newButton(page)).toBeHidden();
      await expect(gear).toBeHidden();
      await expect(drawerSettings).toHaveCount(1);
      await expect(drawerSettings).toHaveText('Configure features');
    },
    fixed: async () => {
      const newReachable = (await newButton(page).isVisible()) || (await page.locator('aside.side').getByRole('link', { name: /^New/ }).count()) > 0;
      expect(newReachable).toBe(true);
      await expect(page.locator('a[href="/settings"]:visible')).not.toHaveCount(0);
    },
  });
});

test('T-SHELL-066 · Phone: the search button opens the box', async ({ as }) => {
  const page = await as('site');
  await atPhone(page);
  const button = topBar(page).getByRole('button', { name: 'Search', exact: true });
  await expect(topBar(page).locator('.search > input')).toBeHidden();
  await button.click();
  const box = topBar(page).locator('.search > input');
  await expect(box).toBeVisible();
  await expect(box).toBeFocused();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
});

test('T-SHELL-194 · Phone: the scope button changes the scope and leaves the box open', async ({ as, tenant }) => {
  const project = await poolProject(tenant);
  const page = await as('admin');
  // on a paused clock, so the close that leaving the search sets (it hides the box at this width) is reached on purpose
  await page.clock.install();
  await atPhone(page, `/projects/${project.id}/boq`);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  await topBar(page).getByRole('button', { name: 'Search', exact: true }).click();
  const box = topBar(page).locator('.search > input');
  await expect(box).toBeFocused();
  await box.fill('BOQ');
  await topBar(page).getByRole('button', { name: /^Choose where to search/ }).click();
  await page.clock.runFor(1000);
  // the records read's answer is in the list, so the close leaving would set has had its turn
  await expect(topBar(page).locator('ul.search-results[role="listbox"]')).toHaveAttribute('aria-busy', 'false');
  await expect(box).toBeVisible();
  await expect(box).toHaveAttribute('placeholder', 'Search everything ( / )');
  await expect(box).toBeFocused();
});
