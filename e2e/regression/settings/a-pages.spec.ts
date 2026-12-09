import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { alerts, card } from './_helpers-a';

/**
 * T-SET: the settings pages render and the hub's cards open them (045–058),
 * read-only, in the pooled tenant. The render rows whose figures count the
 * whole tenant (002, 004, 008, 009, 011–014) are in `a-pages-own.spec.ts`, on
 * the worker tenant; T-SET-007 (Modules) is in `a-modules.spec.ts`, because
 * "0 of 11 on" needs a tenant whose modules are off and the pool's are all on.
 */

test('T-SET-001 · Hub renders for the administrator', async ({ tenant, as }) => {
  const page = await as('admin');
  await page.goto('/');
  await page.getByRole('link', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Settings');
  await expect(page.locator('header.pgh p.ps')).toHaveText(`15 pages — the firm’s, and yours · opened from the gear · ${tenant.name}`);
  const groups = page.locator('section.hub-group');
  await expect(groups).toHaveCount(5);
  await expect(groups.locator('h2.hub-h .badge')).toHaveText(['7', '4', '2', '1', '1']);
  await expect(groups.locator('h2.hub-h')).toHaveText(['The firm7', 'People and access4', 'How work moves2', 'The record1', 'Yours1']);
  await expect(page.locator('a.hub-card')).toHaveCount(15);
});

test('T-SET-003 · Tax renders', async ({ as }) => {
  const page = await as('admin');
  await page.goto('/settings/tax');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Review your tax settings');
  await expect(page.locator('.notice strong.t', { hasText: 'Every rate here is provisional' })).toBeVisible();
  for (const title of ['Rates that apply to everyone', 'Three questions about your business', 'Thresholds', 'Record a rate']) {
    await expect(card(page, title), title).toBeVisible();
  }
});

test('T-SET-005 · Roles renders', async ({ as }) => {
  const page = await as('admin');
  await page.goto('/settings/roles');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Roles');
  await expect(page.locator('.notice strong', { hasText: 'These permissions were inherited, not agreed.' })).toBeVisible();
  for (const label of ['Administrator', 'Director', 'Finance', 'Accountant', 'Procurement', 'Project manager', 'Site team', 'Engineer', 'Designer', 'Sales']) {
    const section = card(page, new RegExp(`^${label}$`));
    await expect(section, label).toHaveCount(1);
    await expect(section.getByRole('button', { name: `Save ${label}` })).toBeVisible();
  }
  await expect(card(page, 'Add a role')).toBeVisible();
});

test('T-SET-006 · Approval steps renders', async ({ as }) => {
  const page = await as('admin');
  await page.goto('/settings/approvals');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Approval steps');
  for (const title of ['Purchase orders', 'Payment requests', 'Change orders', 'BOQ schedules', 'Site imprest']) {
    const section = card(page, new RegExp(`^${title}$`));
    await expect(section.locator('ol.stepper'), title).toBeVisible();
    await expect(section.getByRole('button', { name: 'Save chain' })).toBeVisible();
  }
});

test('T-SET-010 · Terminology renders', async ({ as }) => {
  const page = await as('admin');
  await page.goto('/settings/terminology');
  const pairs = card(page, 'Four pairs');
  await expect(pairs.locator('.card-h .pill')).toHaveText('Nobody has chosen yet');
  const words: Array<[string, string, string]> = [
    ['boq', 'BOQ', 'Estimate'],
    ['variation', 'Variation', 'Change order'],
    ['dailyReport', 'Daily report', 'Site diary'],
    ['vendor', 'Vendor', 'Supplier'],
  ];
  for (const [key, a, b] of words) {
    const radios = pairs.locator(`input[type="radio"][name="${key}"]`);
    await expect(radios, key).toHaveCount(2);
    expect(await radios.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value))).toEqual([a, b]);
  }
});

test('T-SET-044 · Director reaches People and Roles', async ({ as }) => {
  const page = await as('director');
  await page.goto('/settings/people');
  await expect(card(page, /^People — \d+ active of \d+$/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create invitation link' })).toBeVisible();
  await expect(alerts(page)).toHaveCount(0);
  await page.goto('/settings/roles');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Roles');
  await expect(page.getByRole('button', { name: 'Save Administrator' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add role' })).toBeVisible();
});

/** Click a hub card by its name and land on its page. */
async function openCard(as: (role: 'admin') => Promise<Page>, name: string, href: string): Promise<void> {
  const page = await as('admin');
  await page.goto('/settings');
  const hubCard = page.locator('a.hub-card').filter({ has: page.locator('b', { hasText: new RegExp(`^${name}$`) }) });
  await expect(hubCard).toHaveCount(1);
  await expect(hubCard).toHaveAttribute('href', href);
  await hubCard.click();
  await expect(page).toHaveURL(new RegExp(`${href.replace(/\//g, '\/')}$`));
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
}

test('T-SET-045 · Hub card: Company', async ({ as }) => {
  await openCard(as, 'Company', '/settings/company');
});

test('T-SET-046 · Hub card: Tax', async ({ as }) => {
  await openCard(as, 'Tax', '/settings/tax');
});

test('T-SET-047 · Hub card: Numbering', async ({ as }) => {
  await openCard(as, 'Numbering', '/settings/number-series');
});

test('T-SET-048 · Hub card: Modules', async ({ as }) => {
  await openCard(as, 'Modules', '/settings/modules');
});

test('T-SET-049 · Hub card: Trade packages', async ({ as }) => {
  await openCard(as, 'Trade packages', '/settings/trade-packages');
});

test('T-SET-051 · Hub card: People', async ({ as }) => {
  await openCard(as, 'People', '/settings/people');
});

test('T-SET-052 · Hub card: Roles', async ({ as }) => {
  await openCard(as, 'Roles', '/settings/roles');
});

test('T-SET-053 · Hub card: Vendor access', async ({ as }) => {
  await openCard(as, 'Vendor access', '/settings/vendor-access');
});

test('T-SET-054 · Hub card: Client access', async ({ as }) => {
  await openCard(as, 'Client access', '/settings/client-access');
});

test('T-SET-055 · Hub card: Approval steps', async ({ as }) => {
  await openCard(as, 'Approval steps', '/settings/approvals');
});

test('T-SET-056 · Hub card: Stock locations', async ({ as }) => {
  await openCard(as, 'Stock locations', '/settings/inventory');
});

test('T-SET-057 · Hub card: Activity log', async ({ as }) => {
  await openCard(as, 'Activity log', '/settings/audit');
});

test('T-SET-058 · Hub card: Keyboard', async ({ as }) => {
  await openCard(as, 'Keyboard', '/preferences');
});

test('T-SET-050 · Hub card: Terminology, marked new', async ({ as }) => {
  const page = await as('admin');
  await page.goto('/settings');
  const hubCard = page.locator('a.hub-card').filter({ has: page.locator('b', { hasText: /^Terminology/ }) });
  await expect(hubCard).toHaveCount(1);
  await expect(hubCard.locator('b .pill')).toHaveText('new');
  await hubCard.click();
  await expect(page).toHaveURL(/\/settings\/terminology$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Terminology');
});
