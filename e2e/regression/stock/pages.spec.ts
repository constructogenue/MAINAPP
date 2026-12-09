import { test, expect } from '../support/fixtures';
import { freshTenant } from '../support/tenants';
import { bug } from '../support/known-bugs';
import { expectOutsideRole } from '../support/reach';
import {
  STOCK,
  PROVISION,
  asApi,
  defineItem,
  expectApiNotThrottled,
  expectNotThrottled,
  expectUnreachable,
  formIn,
  listStock,
  makeProject,
  nm,
  open,
  receive,
  registerLocation,
  stat,
  stockRow,
  stockTable,
  stockTenant,
  subLine,
  title,
  userOf,
  wide,
} from './_helpers';

/**
 * T-INV-001…006, 058, 059, 064: what the three stock pages draw (Buying › Stock, Project › Stock, Settings › Stock
 * locations), empty and populated, for a role that may and one that may not, and with the API down.
 */

const tenantOf = stockTenant('pages', ['admin', 'proc', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const rowCells = (row: ReturnType<typeof stockRow>) => row.locator('td:not(.check)');

test('T-INV-001 · Stock page renders its stats, actions and columns', async ({ asUser }, testInfo) => {
  test.setTimeout(PROVISION + 60_000);
  const t = await freshTenant(testInfo, ['proc', 'admin', 'finance']);
  const proc = asApi(userOf(t, 'proc'));
  const cement = await defineItem(proc, 'Cement OPC 53 grade', 'bag', 20);
  await receive(proc, cement, 'Central store', 100);
  const adhesive = await defineItem(proc, 'Tile adhesive C2', 'bag', 50);
  await receive(proc, adhesive, 'Central store', 30);
  await expectApiNotThrottled();

  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  await open(page, '/inventory');
  await expect(title(page)).toHaveText('All stock');
  await expect(page.locator('main header.pgh p.ps')).toHaveText('materials held in the central and site stores · 1 item below its reorder level');
  await expect(page.locator('main header.pgh').getByRole('link', { name: 'Transfer', exact: true })).toBeVisible();
  await expect(page.locator('main header.pgh').getByRole('link', { name: 'Define an item', exact: true })).toBeVisible();
  await expect(page.locator('main header.pgh').getByRole('link', { name: 'Receive stock', exact: true })).toBeVisible();

  await expect(stat(page, 'Items below reorder level').locator('.v')).toHaveText('1');
  await expect(stat(page, 'Items below reorder level').locator('.n')).toHaveText('Tile adhesive C2');
  const spotlight = stat(page, 'Tile adhesive C2, Central store');
  await expect(spotlight.locator('.v')).toHaveText('30 bag');
  await expect(spotlight.locator('.n')).toHaveText('reorder at 50 bag');
  await expect(stat(page, 'Received but not checked in').locator('.v')).toHaveText('0');

  await expect(stockTable(page).locator('thead th:not(.check)')).toHaveText(['Item', 'On hand', 'Reorder at', 'Level', '']);
  const cementCells = rowCells(stockRow(page, 'Cement OPC 53 grade'));
  await expect(cementCells.nth(0)).toContainText('Cement OPC 53 grade');
  await expect(cementCells.nth(0).locator('.sub').first()).toHaveText('Central store');
  await expect(cementCells.nth(1)).toHaveText('100 bag');
  await expect(cementCells.nth(2)).toHaveText('20 bag');
  await expect(cementCells.nth(3)).toContainText('In stock');
  await expect(cementCells.nth(4).getByRole('link', { name: 'Issue', exact: true })).toBeVisible();
  const adhesiveCells = rowCells(stockRow(page, 'Tile adhesive C2'));
  await expect(adhesiveCells.nth(1)).toHaveText('30 bag');
  await expect(adhesiveCells.nth(3)).toContainText('Below reorder');
  await expect(adhesiveCells.nth(4).getByRole('link', { name: 'Issue', exact: true })).toBeVisible();
  await expect(stockTable(page).locator('tbody tr')).toHaveCount(2);

  const listed = await listStock(proc);
  expect(listed.summary).toMatchObject({ balances: 2, belowReorder: 1, awaitingCheckIn: 0 });
  await expectNotThrottled(page);
});

test('T-INV-002 · A zero-role login reads and works the stock page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(30_000);
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  const name = nm('Cement OPC 53 grade', testId);
  await receive(proc, await defineItem(proc, name, 'bag', 20), nm('Central store', testId), 100);
  const zero = userOf(t, 'zero');
  const page = await asUser(zero);
  await wide(page);
  await open(page, `/inventory?do=receive&q=${encodeURIComponent(name)}`);
  await expectNotThrottled(page);
  const listed = asApi(zero);
  await expectApiNotThrottled();
  const res = await listed.get<{ code?: string; message?: string; summary?: unknown }>(STOCK);
  await bug('N-01', {
    symptom: async () => {
      expect(res.status).toBe(200);
      await expect(title(page)).toHaveText('All stock');
      await expect(stockRow(page, name)).toHaveCount(1);
      for (const doing of ['define', 'receive', 'issue', 'transfer'] as const) {
        await open(page, `/inventory?do=${doing}`);
        await expect(formIn(page, doing)).toBeVisible();
      }
      // the sidebar is the only thing that hides it (N-01)
      await expect(page.locator('nav a[href="/inventory"]')).toHaveCount(0);
    },
    fixed: async () => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(typeof res.body.message).toBe('string');
      await expect(page.locator('nav a[href="/inventory"]')).toHaveCount(0);
      // the plan's N-01 rule (test-plan.md, "N-01, the correct outcome"): a module the role does not reach draws "Not here"
      await expectOutsideRole(page, 'Not here');
      await expect(stockRow(page, name)).toHaveCount(0);
    },
  });
});

test('T-INV-003 · Project › Stock with no site store points to Settings', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const proc = asApi(userOf(t, 'proc'));
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/projects/${prj.id}/stock`);
  await expect(page.locator('main header.pgh h1.pt')).toHaveText('Stock');
  await expect(page.locator('main header.pgh nav.pgh-c a')).toHaveText([prj.code, 'Procurement']);
  await expect(page.getByText('No site store for this project yet', { exact: true })).toBeVisible();
  const link = page.getByRole('link', { name: 'Add a site store', exact: true });
  await expect(link).toHaveAttribute('href', '/settings/inventory');
  const locations = await proc.get<{ items: Array<{ projectId: string | null }> }>(`${STOCK}/locations?includeRetired=true&limit=200`);
  expect(locations.status).toBe(200);
  expect(locations.body.items.filter((l) => l.projectId === prj.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-INV-004 · Project › Stock shows only its site store', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const admin = asApi(userOf(t, 'admin'));
  const proc = asApi(userOf(t, 'proc'));
  const site = nm('Hinjewadi site store', testId);
  const central = nm('Central store', testId);
  await registerLocation(admin, site, 'site', prj.id);
  const cement = nm('Cement OPC 53 grade', testId);
  const id = await defineItem(proc, cement, 'bag', 20);
  await receive(proc, id, site, 10);
  await receive(proc, id, central, 100);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  await open(page, `/projects/${prj.id}/stock`);
  await expect(page.locator('main header.pgh p.ps')).toHaveText(subLine(`materials held in ${site}`, (await listStock(proc)).summary.belowReorder));
  await expect(stockTable(page).locator('tbody tr')).toHaveCount(1);
  const cells = stockRow(page, cement).locator('td:not(.check)');
  await expect(cells.nth(0)).toContainText(cement);
  await expect(cells.nth(0).locator('.sub').first()).toHaveText(site);
  await expect(cells.nth(1)).toHaveText('10 bag');
  await expect(page.locator('#f-store')).toHaveCount(0);
  const scoped = await listStock(proc, `warehouse=${encodeURIComponent(site)}`);
  expect(scoped.items.map((b) => [b.name, b.warehouse, b.quantityMicros])).toEqual([[cement, site, '10000000']]);
  await page.reload();
  await expect(stockTable(page).locator('tbody tr')).toHaveCount(1);
  await expectNotThrottled(page);
});

test('T-INV-005 · Settings › Stock locations shows the costing policy and the locations', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const admin = asApi(userOf(t, 'admin'));
  const central = nm('Central store', testId);
  await registerLocation(admin, central, 'store');
  const page = await asUser(userOf(t, 'admin'));
  await wide(page);
  await open(page, '/settings/inventory');
  const method = page.locator('dl.kv').filter({ has: page.getByText('Method', { exact: true }) }).locator('dd').first();
  await expect(method).toContainText('Moving weighted average');
  await expect(method.locator('.pill')).toHaveText('Provisional');
  await expect(page.getByText('There is no unit-cost figure anywhere, and that is on purpose', { exact: true })).toBeVisible();
  await expect(page.locator('table.tbl thead th')).toHaveText(['Name', 'Kind', 'State', '']);
  const row = page.locator('table.tbl tbody tr').filter({ hasText: central });
  await expect(row.locator('td').nth(0)).toHaveText(central);
  await expect(row.locator('td').nth(1)).toHaveText('Store');
  await expect(row.locator('td').nth(2)).toHaveText('In use');
  await expect(row.getByRole('button', { name: 'Retire', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Register location', exact: true })).toBeVisible();
  await expectApiNotThrottled();
  const policy = await admin.get(`${STOCK}/costing-policy`);
  expect(policy.status).toBe(200);
  expect(policy.body).toEqual({ method: 'weighted_average', status: 'provisional' });
  await expectNotThrottled(page);
});

test('T-INV-006 · E5 on the pages: the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'proc'), 'web', { dead: true });
  for (const path of ['/inventory', `/projects/${prj.id}/stock`, '/settings/inventory']) {
    await page.goto(path);
    await expectUnreachable(page);
  }
});

test('T-INV-058 · L1: a fresh tenant\'s empty stock page', async ({ asUser }, testInfo) => {
  test.setTimeout(PROVISION + 60_000);
  const t = await freshTenant(testInfo, ['proc', 'admin', 'finance']);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  await open(page, '/inventory');
  const empty = page.locator('main .empty');
  await expect(empty).toContainText('No stock recorded');
  await expect(empty).toContainText('Define an item, then receive it into a store, and the balance is kept here.');
  await expect(empty.getByRole('link', { name: 'Receive stock', exact: true })).toBeVisible();
  await expect(page.getByRole('searchbox')).toHaveCount(0);
  await expect(page.locator('main .pager')).toHaveCount(0);
  await expect(stockTable(page)).toHaveCount(0);
  const listed = await listStock(asApi(userOf(t, 'proc')));
  expect(listed.summary.balances).toBe(0);
  expect(listed.items).toEqual([]);
  await expectNotThrottled(page);
});

test('T-INV-059 · L1: Receive before any item exists offers "Define an item first"', async ({ asUser }, testInfo) => {
  test.setTimeout(PROVISION + 60_000);
  const t = await freshTenant(testInfo, ['proc', 'admin', 'finance']);
  const page = await asUser(userOf(t, 'proc'));
  for (const doing of ['receive', 'issue', 'transfer'] as const) {
    await open(page, `/inventory?do=${doing}`);
    const section = page.locator(`#${doing}`);
    await expect(page.getByRole('heading', { name: 'Define an item first', exact: true })).toBeVisible();
    await expect(section.getByText('No item is defined yet, so nothing can be received, issued or moved.', { exact: true })).toBeVisible();
    // the define form is what is offered, and none of the movement forms
    await expect(section.getByRole('button', { name: 'Define item', exact: true })).toBeVisible();
    for (const label of ['Record receipt', 'Record issue', 'Transfer']) await expect(page.locator('main form').getByRole('button', { name: label, exact: true })).toHaveCount(0);
  }
});

test('T-INV-064 · L7: a read failure is not shown as "No stock recorded"', async ({ asUser }) => {
  const t = await tenantOf();
  const page = await asUser(userOf(t, 'proc'), 'web', { dead: true });
  await page.goto('/inventory');
  await expectUnreachable(page);
  await expect(page.getByText('No stock recorded')).toHaveCount(0);
});
