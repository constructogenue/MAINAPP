import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import { DEMO_TENANTS } from '../../../scripts/demo-principals.mjs';
import { card, cardTitles, h1, mainNav, makeVendor, open, poolProject, tileTitles, topBar, userOf } from './_helpers';

/**
 * Today (`/`) on the pool: which panels each role gets, the header's two
 * buttons, the period picker and the panels' links. Read-only; the rows that
 * need the tenant's figures to hold still (the hero, "Your day", the
 * milestones and the contract meters) are in `today-own.spec.ts`.
 */

const GREETING = /^Good (morning|afternoon|evening)$/;
const TILES = ['Margin at risk', 'Payables this week', 'Overdue receivables', 'Unsigned variations'];
const CARDS = [
  ...TILES,
  'Total receivables',
  'Total payables',
  'Money in and out',
  'Cash by account',
  'Ordered against contract',
  'Milestones this week',
  'Site today',
  'Your day',
  'Spend by trade package',
  'Pipeline',
];

async function today(page: Page): Promise<void> {
  await open(page, '/');
  await expect(h1(page)).toHaveText(GREETING);
}

test('T-SHELL-001 · Today renders for the administrator', async ({ as, tenant }) => {
  const res = await api(userOf(tenant, 'admin')).get('/api/v1/today/hero');
  expect(res.status).toBe(200);
  const page = await as('admin');
  await today(page);
  expect(await tileTitles(page)).toEqual(TILES);
  expect(await cardTitles(page)).toEqual(CARDS);
  const header = page.locator('main header.pgh');
  await expect(header.getByRole('link', { name: 'New project' })).toHaveAttribute('href', '/projects?new=1');
  const primary = header.getByRole('link', { name: 'Raise an order' });
  await expect(primary).toHaveClass(/\bprimary\b/);
});

test('T-SHELL-002 · Today leaves out a panel whose module the role lacks', async ({ as, tenant }) => {
  const me = await api(userOf(tenant, 'finance')).get<{ modules: string[] }>('/api/v1/identity/me/entitlements');
  expect(me.status).toBe(200);
  expect(me.body.modules).not.toContain('operations');
  // nor Projects: the projects' figures and this week's milestones are its panels (`route-grants.ts`, rollups and milestones)
  expect(me.body.modules).not.toContain('projects');
  const page = await as('finance');
  await today(page);
  // margin at risk is Projects' figure (`route-grants.ts`, `today/margin-at-risk`): three tiles
  expect(await tileTitles(page)).toEqual(TILES.filter((t) => t !== 'Margin at risk'));
  expect(await cardTitles(page)).toEqual(CARDS.filter((c) => !['Margin at risk', 'Site today', 'Ordered against contract', 'Milestones this week'].includes(c)));
});

test('T-SHELL-003 · Today for sales', async ({ as }) => {
  const page = await as('sales');
  await today(page);
  await expect(card(page, 'Site today')).toHaveCount(0);
  await expect(card(page, 'Pipeline')).toHaveCount(1);
});

test('T-SHELL-004 · Today for a login with no role', { tag: ['@bug'] }, async ({ as, tenant }) => {
  const me = await api(userOf(tenant, 'zero')).get<{ roles: string[]; modules: string[]; actions: string[] }>('/api/v1/identity/me/entitlements');
  expect(me.status).toBe(200);
  expect({ roles: me.body.roles, modules: me.body.modules, actions: me.body.actions }).toEqual({ roles: [], modules: [], actions: [] });
  const page = await as('zero');
  await open(page, '/');
  // plainly: the sidebar has no entry except Collapse ("Configure features" needs `manage_settings`: T-SHELL-087, N-01)
  await expect(mainNav(page).locator('a')).toHaveCount(0);
  await expect(page.locator('aside.side .foot').locator('a, button')).toHaveText(['Collapse']);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      await expect(h1(page)).toHaveText(GREETING);
      expect(await tileTitles(page)).toEqual(['Margin at risk', 'Payables this week', 'Overdue receivables']);
      // no Pipeline, Site today or Milestones this week
      expect(await cardTitles(page)).toEqual([
        'Margin at risk',
        'Payables this week',
        'Overdue receivables',
        'Total receivables',
        'Total payables',
        'Money in and out',
        'Cash by account',
        'Ordered against contract',
        'Your day',
        'Spend by trade package',
      ]);
    },
    fixed: async () => {
      await expect(page.getByText('Not here', { exact: true })).toBeVisible();
    },
  });
});

test('T-SHELL-146 · Today: "New project"', async ({ as }) => {
  const page = await as('admin');
  await today(page);
  await page.locator('main header.pgh').getByRole('link', { name: 'New project' }).click();
  await expect(page).toHaveURL(/\/projects\?new=1$/);
  await expect(page.locator('#new-project form')).toHaveCount(1);
});

test('T-SHELL-147 · Today: "Raise an order"', async ({ as, tenant }) => {
  // the new-order form needs an active vendor to raise to: made here, rather than left to whichever spec made one
  // earlier in a full run (a targeted run of this file found the pool tenant with none)
  await makeVendor(api(userOf(tenant, 'proc')), 'Sri Venkateshwara Plywood Traders', 'today-raise-order');
  const page = await as('proc');
  await today(page);
  await page.locator('main header.pgh').getByRole('link', { name: 'Raise an order' }).click();
  await expect(page).toHaveURL(/\/purchase-orders\?new=1$/);
  await expect(page.locator('#raise-order form')).toHaveCount(1);
});

test('T-SHELL-148 · Today offers finance two buttons it cannot use', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('finance');
  await today(page);
  const header = page.locator('main header.pgh');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-05', {
    symptom: async () => {
      await expect(header.getByRole('link', { name: 'New project' })).toBeVisible();
      await expect(header.getByRole('link', { name: 'Raise an order' })).toBeVisible();
    },
    fixed: async () => {
      await expect(header.getByRole('link', { name: 'New project' })).toHaveCount(0);
      await expect(header.getByRole('link', { name: 'Raise an order' })).toHaveCount(0);
    },
  });
});

test('T-SHELL-153 · Today: the period picker', async ({ as, tenant }) => {
  // Plan deviation (route): the plan names `/api/v1/today/money-by-month`; the
  // contract's route for this read is `GET /api/v1/money/by-month` (`moneyByMonth`).
  const res = await api(userOf(tenant, 'finance')).get<{ label: string }>('/api/v1/money/by-month?period=q');
  expect(res.status).toBe(200);
  const fy = await api(userOf(tenant, 'finance')).get<{ label: string }>('/api/v1/money/by-month?period=fy');
  expect(fy.status).toBe(200);
  const page = await as('finance');
  await today(page);
  const money = card(page, 'Money in and out');
  const spend = card(page, 'Spend by trade package');
  await money.locator('details.period > summary').click();
  await money.getByRole('link', { name: 'This quarter to date' }).click();
  await expect(page).toHaveURL(/\/\?period=q$/);
  await expect(card(page, 'Money in and out').locator('details.period > summary')).toHaveAttribute('aria-label', `Period: ${res.body.label}`);
  await expect(card(page, 'Spend by trade package').locator('details.period > summary')).toHaveAttribute('aria-label', `Period: ${res.body.label}`);
  await page.reload();
  await expect(card(page, 'Money in and out').locator('details.period > summary')).toHaveAttribute('aria-label', `Period: ${res.body.label}`);
  await card(page, 'Money in and out').locator('details.period > summary').click();
  await card(page, 'Money in and out').getByRole('link', { name: 'Financial year to date' }).click();
  await expect(page).toHaveURL(/\/\?period=fy$/);
  await expect(card(page, 'Money in and out').locator('details.period > summary')).toHaveAttribute('aria-label', `Period: ${fy.body.label}`);
  await expect(spend.locator('details.period > summary')).toHaveAttribute('aria-label', `Period: ${fy.body.label}`);
});

test('T-SHELL-154 · Today: tile links', async ({ as, tenant }) => {
  // the pool project carries a priced BOQ line: without a cost budget anywhere
  // "Margin at risk" is absent and has no "Orders" action
  await poolProject(tenant);
  const page = await as('admin');
  for (const [tile, action, path] of [
    ['Margin at risk', 'Orders', '/purchase-orders'],
    ['Payables this week', 'Bills', '/money/bills'],
    ['Overdue receivables', 'Client billing', '/money/client-billing'],
    ['Unsigned variations', 'Variations', '/projects'],
  ] as const) {
    await today(page);
    await card(page, tile).getByRole('link', { name: action }).click();
    await expect(page, `${tile} › ${action}`).toHaveURL(new RegExp(`:\\d+${path.replace(/\//g, '\\/')}$`));
  }
});

test('T-SHELL-155 · Today: the owe-cards\' actions', async ({ as }) => {
  // the director: "New invoice" is drawn only for a role that may raise one (`approve_payment`), which the administrator
  // does not hold
  const page = await as('director');
  await today(page);
  await card(page, 'Total receivables').getByRole('link', { name: 'New invoice' }).click();
  await expect(page).toHaveURL(/\/money\/client-billing$/);
  await today(page);
  // no "New bill": a bill comes in through the vendor portal, and the bills list has no form to create one
  await expect(card(page, 'Total payables')).toHaveCount(1);
  await expect(card(page, 'Total payables').getByRole('link', { name: 'New bill' })).toHaveCount(0);
});

test('T-SHELL-156 · Today: "Connect Tally" on Cash by account', async ({ as }) => {
  const page = await as('admin');
  await today(page);
  await card(page, 'Cash by account').getByRole('link', { name: 'Connect Tally' }).click();
  await expect(page).toHaveURL(/\/settings\/company$/);
});

test('T-SHELL-159 · Today: "Reports" on Site today', async ({ as }) => {
  const page = await as('site');
  await today(page);
  await card(page, 'Site today').getByRole('link', { name: 'Reports' }).click();
  await expect(page).toHaveURL(/\/site-reports$/);
});

test('T-SHELL-166 · The demo notice shows only on demo tenants', async ({ asUser, as, tenant }) => {
  const bhitarang = DEMO_TENANTS.find((t) => t.slug === 'bhitarang-interiors');
  if (bhitarang === undefined) throw new Error('the seed has no Bhitarang tenant');
  // read-only: the demo tenant is only looked at
  const demo = await asUser(bhitarang.admin.email);
  await demo.setViewportSize({ width: 1440, height: 900 });
  await open(demo, '/');
  await expect(topBar(demo).locator('.demo-note')).toHaveText('Demo organisation');
  await expect(topBar(demo).locator('.tenant')).toHaveText(bhitarang.legalName);
  const pool = await as('admin');
  await pool.setViewportSize({ width: 1440, height: 900 });
  await open(pool, '/');
  await expect(topBar(pool).locator('.demo-note')).toHaveCount(0);
  await expect(topBar(pool).locator('.tenant')).toHaveText(tenant.name);
});
