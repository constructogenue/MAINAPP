import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { accountButton, newButton, newMenu, topBar } from '../shell/_helpers';
import { PHONE, TABLET, expectRaiseOffered, expectInsideWidth, expectNoSidewaysScroll, expectReachable, openAt, type Size, type Tenant } from './_helpers-a';

/**
 * T-NFR-001 to -006: the staff frame at a phone (375x812) and a tablet (768x1024): Today, the top bar's quick-create and
 * Settings, and the Settings hub. The fixture's context is created without the project's `use` options, so each test
 * sets the window itself.
 */

const GREETING = /^Good (morning|afternoon|evening)$/;

async function openDrawer(page: Page): Promise<void> {
  await topBar(page).getByRole('button', { name: 'Open menu' }).click();
  await expect(page.locator('.app')).toHaveAttribute('data-menu', 'open');
}

async function today(page: Page, size: Size): Promise<void> {
  await openAt(page, size, '/');
  await expect(page.locator('main h1')).toHaveText(GREETING);
  await expectNotThrottled(page);
}

async function todayAt(page: Page, size: Size, tenant: Tenant): Promise<void> {
  await today(page, size);
  // the header's actions: New project (the admin holds the `projects` module) is drawn inside the window's width
  const header = page.locator('main header.pgh');
  const newProject = header.getByRole('link', { name: 'New project' });
  const raise = header.getByRole('link', { name: 'Raise an order' });
  await expectReachable(page, newProject, 'New project');
  // "Raise an order" was drawn for every login while the admin lacked `create_po` (N-05): now the admin holds it, and the link opens the Raise form
  await expectRaiseOffered(page, tenant, raise);
  // the cards the role is given are drawn in a column that fits the window
  const titles = page.locator('main section.card h2.ct');
  await expect(titles.first()).toBeVisible();
  const n = await titles.count();
  expect(n, 'the admin is given every Today card').toBe(14);
  for (let i = 0; i < n; i += 1) await expectInsideWidth(page, titles.nth(i), `card title ${String(i + 1)}`);
  await expectNoSidewaysScroll(page);
  await newProject.click();
  await expect(page).toHaveURL(/\/projects\?new=1/);
  await expectNoSidewaysScroll(page);
}

test('T-NFR-001 · web Today at 375×812', { tag: ['@bug'] }, async ({ as, tenant }) => {
  const page = await as('admin');
  await todayAt(page, PHONE, tenant);
});

test('T-NFR-002 · web Today at 768×1024', { tag: ['@bug'] }, async ({ as, tenant }) => {
  const page = await as('admin');
  await todayAt(page, TABLET, tenant);
});

test('T-NFR-003 · web top bar and account menu at 375×812', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await today(page, PHONE);
  // what the bar does have: the account menu opens, inside the window
  await accountButton(page).click();
  const menu = page.getByRole('menu', { name: 'Account' });
  await expect(menu).toBeVisible();
  await expectInsideWidth(page, menu, 'the account menu');
  await expect(menu.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expectNoSidewaysScroll(page);
  const gear = topBar(page).getByRole('link', { name: 'Settings' });
  await openDrawer(page);
  const drawerSettings = page.locator('aside.side a[href^="/settings"]');
  await bug('N-10', {
    symptom: async () => {
      await expect(newButton(page)).toBeHidden();
      await expect(gear).toBeHidden();
      await expect(drawerSettings).toHaveCount(1);
      await expect(drawerSettings).toBeVisible();
      await expect(drawerSettings).toHaveText('Configure features');
    },
    fixed: async () => {
      const inDrawer = page.locator('aside.side').getByRole('link', { name: /^New/ });
      expect((await newButton(page).isVisible()) || (await inDrawer.count()) > 0, '"New" is reachable from the bar or the drawer').toBe(true);
      const settings = page.locator('a[href="/settings"]:visible');
      await expect(settings.first()).toBeVisible();
      await settings.first().click();
      await expect(page).toHaveURL(/\/settings$/);
    },
  });
});

test('T-NFR-004 · web top bar and account menu at 768×1024', async ({ as }) => {
  const page = await as('admin');
  await today(page, TABLET);
  const bar = topBar(page);
  await expect(newButton(page)).toBeVisible();
  await expectInsideWidth(page, newButton(page), 'New');
  await newButton(page).click();
  const menu = newMenu(page);
  await expect(menu).toBeVisible();
  await expectInsideWidth(page, menu, 'the New menu');
  await expect(menu.getByRole('menuitem').first()).toBeVisible();
  await expectInsideWidth(page, menu.getByRole('menuitem').first(), 'the first New item');
  await page.keyboard.press('Escape');
  const gear = bar.getByRole('link', { name: 'Settings' });
  await expectInsideWidth(page, gear, 'the Settings gear');
  await expect(gear).toHaveAttribute('href', '/settings');
  await expectNoSidewaysScroll(page);
  await gear.click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.locator('main h1')).toHaveText('Settings');
});

/** The hub's fifteen cards, in the order the page draws them. */
const HUB = [
  'Company',
  'Tax',
  'Tally',
  'Numbering',
  'Modules',
  'Trade packages',
  'Terminologynew', // the card's "new" pill sits inside its <b>
  'People',
  'Roles',
  'Vendor access',
  'Client access',
  'Approval steps',
  'Stock locations',
  'Activity log',
  'Keyboard',
] as const;

async function expectHubDrawn(page: Page): Promise<void> {
  await expect(page.locator('main h1')).toHaveText('Settings');
  const cards = page.locator('main a.hub-card');
  await expect(cards).toHaveCount(HUB.length);
  await expect(cards.locator('b')).toHaveText([...HUB]);
  for (let i = 0; i < HUB.length; i += 1) await expectReachable(page, cards.nth(i), `the ${HUB[i] ?? ''} card`);
  await expectNoSidewaysScroll(page);
}

test('T-NFR-005 · web Settings hub at 375×812', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await today(page, PHONE);
  await openDrawer(page);
  const toHub = page.locator('a[href="/settings"]:visible');
  await bug('N-10', {
    symptom: async () => {
      // no link to the hub is drawn, in the bar or in the open drawer: the only way in is a typed address
      await expect(toHub).toHaveCount(0);
      await page.goto('/settings');
    },
    fixed: async () => {
      await expect(toHub.first()).toBeVisible();
      await toHub.first().click();
      await expect(page).toHaveURL(/\/settings$/);
    },
  });
  await expectHubDrawn(page);
  await expectNotThrottled(page);
});

test('T-NFR-006 · web Settings hub at 768×1024', async ({ as }) => {
  const page = await as('admin');
  await today(page, TABLET);
  await topBar(page).getByRole('link', { name: 'Settings' }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expectHubDrawn(page);
  await page.reload();
  await expectHubDrawn(page);
  await expectNotThrottled(page);
});
