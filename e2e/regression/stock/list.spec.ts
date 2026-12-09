import type { Locator, Page } from '@playwright/test';
import { sqlFixture } from '../support/db';
import { test, expect } from '../support/fixtures';
import { expectStatus, type Api } from '../support/api';
import { captureDownload, csvRecords } from '../support/files';
import { formHydrated } from '../support/hydration';
import { todayIST } from '../support/ids';
import { freshTenant } from '../support/tenants';
import { chip, chips, chooseFilter, goesTo, kebabItem } from '../orders/_helpers';
import {
  PROVISION,
  STOCK,
  asApi,
  bugOnPage,
  defineItem,
  expectApiNotThrottled,
  expectNotThrottled,
  fillMovement,
  formIn,
  gateRow,
  gateSection,
  itemNames,
  itemOption,
  listStock,
  makeProject,
  movementsOf,
  nm,
  open,
  orderLineFor,
  receive,
  registerLocation,
  stockPager,
  stockPagerLine,
  stockRow,
  stockTable,
  stockTenant,
  subLine,
  submit,
  successOf,
  title,
  viewsOpener,
  userOf,
  wide,
  registerStore,
} from './_helpers';

/**
 * T-INV-051…057, 060…063, 065, 066, 080: the Stock list's behaviour — search, the Store filter, the pager, the
 * columns and saved views, the export, the header links — and the page on a phone.
 *
 * Plan deviations written once:
 * - T-INV-062: the plan says 15 gate receipts and a gate list that pages on its own `r` cursor. The gate list takes
 *   50 per page and draws no pager at all (`list.tsx` computes `gateLinks` and never draws them), so 15 receipts
 *   would never page. The test makes 55 and pins what the page does with them.
 * - T-INV-056: the file's rupee format is the screen's `formatIndianRupees` without the symbol ("38,750.00").
 */

test.describe.configure({ mode: 'default' });

const tenantOf = stockTenant('list', ['admin', 'proc', 'accountant', 'site']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const HEADERS = ['Item', 'Warehouse', 'On hand', 'Unit', 'Reorder at', 'Level %', 'At the gate', 'Value'];

const searchBox = (page: Page): Locator => page.getByRole('searchbox', { name: 'Search stock' });

async function searchFor(page: Page, text: string): Promise<void> {
  await searchBox(page).fill(text);
  await goesTo(page, () => searchBox(page).press('Enter'));
}

/** The export, downloaded from the header's kebab menu, parsed. */
async function exportStock(page: Page): Promise<{ href: string; name: string; header: string[]; records: Array<Record<string, string>> }> {
  const item = await kebabItem(page, 'Export');
  const href = (await item.getAttribute('href')) ?? '';
  const file = await captureDownload(page, async () => item.click());
  const { header, records } = csvRecords(file.bytes.toString('utf8'));
  return { href, name: file.suggestedName, header, records };
}

/** The file is named for today in India: `stock-<day>.csv`. */
function expectExportName(name: string): void {
  expect(name).toBe(`stock-${todayIST()}.csv`);
}

/** Item, store and on-hand of each exported row, in a fixed order. */
const sorted = (rows: Array<Record<string, string>>): Array<[string, string, string]> =>
  rows.map((r) => [r['Item'] ?? '', r['Warehouse'] ?? '', r['On hand'] ?? ''] as [string, string, string]).sort((a, b) => `${a[0]}|${a[1]}`.localeCompare(`${b[0]}|${b[1]}`));

test('T-INV-051 · Export from Project › Stock holds only the site store', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const proc = asApi(userOf(t, 'proc'));
  const site = nm('Hinjewadi site store', testId);
  const central = nm('Central store', testId);
  await registerLocation(asApi(userOf(t, 'admin')), site, 'site', prj.id);
  const cement = nm('Cement OPC 53 grade', testId);
  const id = await defineItem(proc, cement, 'bag', 20);
  await receive(proc, id, site, 10);
  await receive(proc, id, central, 100);
  const page = await asUser(userOf(t, 'accountant'));
  await open(page, `/projects/${prj.id}/stock?q=${encodeURIComponent(cement)}`);
  await expect(page.locator('main header.pgh p.ps')).toHaveText(subLine(`materials held in ${site}`, (await listStock(proc)).summary.belowReorder));
  const file = await exportStock(page);
  expectExportName(file.name);
  expect(file.header).toEqual(HEADERS);
  await bugOnPage(page, 'CF-RG-58', {
    symptom: async () => {
      // the link carries the search and no store, so the whole firm's stock of the item is exported
      expect(file.href).toBe(`/export/stock?${new URLSearchParams({ q: cement }).toString()}`);
      expect(sorted(file.records)).toEqual(
        [[cement, central, '100'], [cement, site, '10']].sort((a, b) => `${a[0]}|${a[1]}`.localeCompare(`${b[0]}|${b[1]}`)),
      );
    },
    fixed: async () => {
      expect(sorted(file.records)).toEqual([[cement, site, '10']]);
    },
  });
});

test('T-INV-052 · One unpriced receipt makes the value unknown, not zero', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  const cement = nm('Cement OPC 53 grade', testId);
  const central = nm('Central store', testId);
  const id = await defineItem(proc, cement, 'bag', 20);
  await receive(proc, id, central, 100, { rate: '38500' });
  expect((await listStock(proc, `q=${encodeURIComponent(cement)}`)).items.map((b) => b.valuePaise)).toEqual(['3850000']);

  // 20 more, from the form: it has no price field. It is priced from the order line it delivers (J-05): the form offers a
  // registered store and an approved order's line that holds the 20, at 38,500 paise a bag
  await registerLocation(asApi(userOf(t, 'admin')), central, 'store');
  const orderLine = await orderLineFor(proc, 20, { rate: '38500' });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/inventory?do=receive');
  const form = formIn(page, 'receive');
  await formHydrated(form.getByRole('button', { name: 'Record receipt', exact: true }));
  expect(await form.getByLabel(/price|rate|value/i).count()).toBe(0);
  await fillMovement(form, { item: itemOption(cement, 'bag'), orderLine, warehouse: central, quantity: '20' });
  await submit(page, form, 'Record receipt');
  await expect(successOf(form)).toHaveText('Receipt recorded.');

  const priced = await listStock(proc, `q=${encodeURIComponent(cement)}`);
  expect(priced.items.map((b) => [b.warehouse, b.quantityMicros, b.valuePaise])).toEqual([[central, '120000000', '4620000']]);

  // A receipt with no price can only be one from before 0163, when a receipt named no order line: planted as such, it makes
  // the store's value unknown, not zero
  await sqlFixture(
    'a receipt is priced from its order line since 0163 (J-05), so an unpriced one is a row from before it',
    t.id,
    `INSERT INTO procurement.stock_movements (tenant_id, id, stock_item_id, warehouse, quantity_micros, kind, reference, moved_by, value_paise, checked_in_at, checked_in_by)
     SELECT $1::text::uuid, gen_random_uuid(), m.stock_item_id, m.warehouse, 5000000, 'receipt', 'before 0163', m.moved_by, NULL, now(), m.moved_by
       FROM procurement.stock_movements m WHERE m.tenant_id = $1::text::uuid AND m.stock_item_id = $2::uuid LIMIT 1`,
    [id],
  );
  const listed = await listStock(proc, `q=${encodeURIComponent(cement)}`);
  expect(listed.items.map((b) => [b.warehouse, b.quantityMicros, b.valuePaise])).toEqual([[central, '125000000', null]]);
  const moves = await movementsOf(t, id);
  expect(moves.map((m) => [m.micros, m.value])).toEqual([['100000000', '3850000'], ['20000000', '770000'], ['5000000', null]]);

  const accountant = await asUser(userOf(t, 'accountant'));
  await open(accountant, `/inventory?q=${encodeURIComponent(cement)}`);
  const file = await exportStock(accountant);
  expect(file.records.map((r) => [r['Item'], r['Warehouse'], r['On hand'], r['Value']])).toEqual([[cement, central, '125', '']]);
  await expectNotThrottled(accountant);
});

test('T-INV-055 · L2: search by store name, as the placeholder promises', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  const cement = nm('Cement OPC 53 grade', testId);
  const central = nm('Central store', testId);
  const site = nm('Hinjewadi site store', testId);
  const id = await defineItem(proc, cement, 'bag', 20);
  await receive(proc, id, central, 100);
  await receive(proc, id, site, 10);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  await open(page, `/inventory?q=${encodeURIComponent(cement)}`);
  await expect(stockRow(page, cement)).toHaveCount(2);
  await searchFor(page, site);
  await expect(chip(page, 'Search')).toHaveCount(1);
  await bugOnPage(page, 'CF-RG-59', {
    symptom: async () => {
      // the placeholder promises a store; the server matches the item name only
      await expect(searchBox(page)).toHaveAttribute('placeholder', 'Item or store');
      await expect(page.locator('main .empty')).toContainText('No item matches this filter');
      await expect(stockTable(page)).toHaveCount(0);
    },
    fixed: async () => {
      // either fix CF-RG-59 names: a store's name finds its rows, or the placeholder stops promising one
      const placeholder = (await searchBox(page).getAttribute('placeholder')) ?? '';
      if (placeholder === 'Item') {
        await expect(page.locator('main .empty')).toContainText('No item matches this filter');
      } else {
        await expect(stockTable(page).locator('tbody tr')).toHaveCount(1);
        await expect(stockRow(page, cement, site)).toHaveCount(1);
      }
    },
  });
});

/** The state T-INV-050 leaves, plus 60 adhesive at the gate; both items carry the test's tag so one search finds exactly them. */
async function valuedStock(t: Awaited<ReturnType<typeof tenantOf>>, testId: string): Promise<{ cement: string; adhesive: string; central: string; site: string; token: string }> {
  const proc = asApi(userOf(t, 'proc'));
  const cement = nm('Cement OPC 53 grade', testId);
  const adhesive = nm('Tile adhesive C2', testId);
  const central = nm('Central store', testId);
  const site = nm('Hinjewadi site store', testId);
  const id = await defineItem(proc, cement, 'bag', 20);
  await receive(proc, id, central, 100, { rate: '38500' });
  await receive(proc, id, central, 50, { rate: '39250' });
  expectStatus(await proc.post(`${STOCK}/issues`, { stockItemId: id, warehouse: central, quantityWhole: 40, quantityMillionths: 0 }), 204, 'issue 40');
  // stock lands only in a store somebody registered (CF-PO-16)
  await registerStore(proc, site);
  expectStatus(
    await proc.post(`${STOCK}/transfers`, { stockItemId: id, fromWarehouse: central, toWarehouse: site, quantityWhole: 10, quantityMillionths: 0 }),
    201,
    'transfer 10',
  );
  const adhesiveId = await defineItem(proc, adhesive, 'bag', 50);
  await receive(proc, adhesiveId, central, 60, { gate: true });
  return { cement, adhesive, central, site, token: nm('', testId).trim() };
}

test('T-INV-056 · Export writes quantities, gate stock and value', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const s = await valuedStock(t, testId);
  const page = await asUser(userOf(t, 'accountant'));
  await open(page, `/inventory?q=${encodeURIComponent(s.token)}`);
  const file = await exportStock(page);
  expectExportName(file.name);
  expect(file.header).toEqual(HEADERS);
  const byKey = (item: string, warehouse: string): Record<string, string> | undefined => file.records.find((r) => r['Item'] === item && r['Warehouse'] === warehouse);
  expect(byKey(s.cement, s.central)).toEqual({
    Item: s.cement,
    Warehouse: s.central,
    'On hand': '100',
    Unit: 'bag',
    'Reorder at': '20',
    'Level %': '500',
    'At the gate': '0',
    Value: '38,750.00',
  });
  expect(byKey(s.cement, s.site)).toMatchObject({ 'On hand': '10', 'Value': '3,875.00', 'At the gate': '0' });
  expect(byKey(s.adhesive, s.central)).toMatchObject({ 'On hand': '0', Unit: 'bag', 'Reorder at': '50', 'At the gate': '60' });
  expect(file.records).toHaveLength(3);
  await expectNotThrottled(page);
});

test('T-INV-057 · Export under a Store filter holds only that store', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const s = await valuedStock(t, testId);
  const page = await asUser(userOf(t, 'accountant'));
  await wide(page);
  await open(page, `/inventory?q=${encodeURIComponent(s.token)}`);
  await chooseFilter(page, 'Store', { label: s.site });
  await expect(chip(page, 'Store')).toHaveCount(1);
  const file = await exportStock(page);
  const link = new URL(file.href, 'http://x.example');
  expect(link.searchParams.get('site')).toBe(s.site);
  expect(file.records.map((r) => [r['Item'], r['Warehouse'], r['On hand']])).toEqual([[s.cement, s.site, '10']]);
  await expectNotThrottled(page);
});

test('T-INV-060 · L2: item search, partial and any case; a miss', async ({ asUser }, testInfo) => {
  test.setTimeout(PROVISION + 120_000);
  const t = await freshTenant(testInfo, ['proc', 'admin', 'finance']);
  const proc = asApi(userOf(t, 'proc'));
  await receive(proc, await defineItem(proc, 'Cement OPC 53 grade', 'bag', 20), 'Central store', 100);
  await receive(proc, await defineItem(proc, 'Tile adhesive C2', 'bag', 50), 'Central store', 30);
  await expectApiNotThrottled();
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  await open(page, '/inventory');
  const names = async (): Promise<string[]> => {
    await expect(stockTable(page).or(page.locator('main .empty'))).toBeVisible();
    return itemNames(page);
  };
  for (const [typed, expected] of [
    ['cement', ['Cement OPC 53 grade']],
    ['OPC', ['Cement OPC 53 grade']],
    ['TILE', ['Tile adhesive C2']],
  ] as const) {
    await searchFor(page, typed);
    expect(await names(), typed).toEqual(expected);
    await expect(page).toHaveURL((u) => u.searchParams.get('q') === typed);
    // the same answer the API gives for the same `q`
    expect((await listStock(proc, `q=${typed}`)).items.map((b) => b.name), typed).toEqual(expected);
    await expect(chip(page, 'Search')).toHaveCount(1);
  }
  await searchFor(page, 'ZZQX');
  await expect(page.locator('main .empty')).toContainText('No item matches this filter');
  await expect(stockTable(page)).toHaveCount(0);
  const clear = page.locator('main .empty').getByRole('link', { name: 'Clear the filter', exact: true });
  await expect(clear).toBeVisible();
  await goesTo(page, () => clear.click());
  expect(await names()).toEqual(['Cement OPC 53 grade', 'Tile adhesive C2']);
  await expectNotThrottled(page);
});

test('T-INV-061 · L3: the Store filter lists ledger stores and narrows', async ({ asUser }, testInfo) => {
  test.setTimeout(PROVISION + 120_000);
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  const proc = asApi(userOf(t, 'proc'));
  const prj = await makeProject(t, 'T-INV-061');
  await registerLocation(asApi(userOf(t, 'admin')), 'Hinjewadi site store', 'site', prj.id);
  await registerLocation(asApi(userOf(t, 'admin')), 'Wakad yard', 'store');
  const id = await defineItem(proc, 'Cement OPC 53 grade', 'bag', 20);
  await receive(proc, id, 'Central store', 100);
  await receive(proc, id, 'Hinjewadi site store', 10);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  await open(page, '/inventory');
  expect(await page.locator('#f-store option').allTextContents()).toEqual(['All', 'Central store', 'Hinjewadi site store']);
  await expect(stockTable(page).locator('tbody tr')).toHaveCount(2);
  await chooseFilter(page, 'Store', { label: 'Hinjewadi site store' });
  await expect(page).toHaveURL((u) => u.searchParams.get('site') === 'Hinjewadi site store');
  await expect(stockTable(page).locator('tbody tr')).toHaveCount(1);
  await expect(stockRow(page, 'Cement OPC 53 grade', 'Hinjewadi site store').locator('td:not(.check)').nth(1)).toHaveText('10 bag');
  await expect(chips(page)).toHaveCount(1);
  await expect(chip(page, 'Store')).toContainText('Hinjewadi site store');
  expect((await listStock(proc, `warehouse=${encodeURIComponent('Hinjewadi site store')}`)).items.map((b) => b.warehouse)).toEqual(['Hinjewadi site store']);
  await page.reload();
  await expect(stockTable(page).locator('tbody tr')).toHaveCount(1);
  await expectNotThrottled(page);
});

test('T-INV-062 · L5: the stock pager, and the gate list\'s own pager', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  test.setTimeout(PROVISION + 300_000);
  const t = await freshTenant(testInfo, ['proc', 'admin', 'finance']);
  const proc = asApi(userOf(t, 'proc'));
  const names: string[] = [];
  const ids: string[] = [];
  for (let n = 1; n <= 30; n += 1) {
    const name = `Item ${String(n).padStart(2, '0')}`;
    const id = await defineItem(proc, name, 'nos', 5);
    await receive(proc, id, 'Central store', 10);
    names.push(name);
    ids.push(id);
  }
  // 55 receipts at the gate, on those items: more than the gate list's 50 a page
  for (let n = 0; n < 55; n += 1) await receive(proc, ids[n % 30] as string, 'Central store', 1, { gate: true, reference: `gate ${String(n + 1).padStart(2, '0')}` });
  await expectApiNotThrottled();
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  await open(page, '/inventory?limit=12');
  // an arrow with nowhere to go is an anchor without an href, so not a link by role
  // (scoped to the stock card: the gate card may draw a pager of its own, CF-RG-60)
  const next = stockPager(page).locator('a[aria-label="Next page"]');
  const prev = stockPager(page).locator('a[aria-label="Previous page"]');
  const firstNames = (): Promise<string[]> => itemNames(page);
  expect(await stockPagerLine(page)).toBe('Total 30 items · 12 per page · 1–12');
  expect(await firstNames()).toEqual(names.slice(0, 12));
  await expect(prev).toHaveAttribute('aria-disabled', 'true');
  // the gate list's rows, by their references: newest first
  const gateRefs = async (): Promise<string[]> => gateSection(page).locator('tbody tr td:nth-child(4)').allTextContents();
  const gateBefore = await gateRefs();
  expect(gateBefore).toEqual(Array.from({ length: 50 }, (_, k) => `gate ${String(55 - k).padStart(2, '0')}`));
  await goesTo(page, () => next.click());
  expect(await stockPagerLine(page)).toBe('Total 30 items · 12 per page · 13–24');
  expect(await firstNames()).toEqual(names.slice(12, 24));
  // a deep link to the same window
  const here = page.url();
  await open(page, '/inventory?limit=12');
  await page.goto(here);
  expect(await stockPagerLine(page)).toBe('Total 30 items · 12 per page · 13–24');
  await goesTo(page, () => next.click());
  expect(await stockPagerLine(page)).toBe('Total 30 items · 12 per page · 25–30');
  await expect(next).toHaveAttribute('aria-disabled', 'true');
  await goesTo(page, () => prev.click());
  await goesTo(page, () => prev.click());
  expect(await stockPagerLine(page)).toBe('Total 30 items · 12 per page · 1–12');
  expect(await firstNames()).toEqual(names.slice(0, 12));
  // the stock pager moved nothing in the gate list: the same 50 newest receipts, in the same order
  expect(await gateRefs()).toEqual(gateBefore);

  // The gate list: 55 receipts, 50 drawn, and nothing to reach the other 5.
  await bugOnPage(page, 'CF-RG-60', {
    symptom: async () => {
      await expect(gateSection(page).locator('h2.ct .sub')).toHaveText('55 receipts at the gate');
      await expect(gateSection(page).locator('tbody tr')).toHaveCount(50);
      await expect(gateSection(page).getByRole('link')).toHaveCount(0);
      await expect(gateSection(page).locator('.pager')).toHaveCount(0);
      await expect(gateRow(page, 'Item 05').filter({ hasText: 'gate 05' })).toHaveCount(0);
    },
    fixed: async () => {
      // The exact control is inferred: the likeliest fix draws the same `ListPager` the stock card uses, whose arrow is
      // `a[aria-label="Next page"]`, inside the gate card and moving the gate list on its own `r` cursor.
      const gateNext = gateSection(page).locator('.pager a[aria-label="Next page"]');
      await expect(gateNext).toBeVisible();
      const stockRange = await stockPagerLine(page);
      await goesTo(page, () => gateNext.click());
      expect(await gateRefs()).toEqual(['gate 05', 'gate 04', 'gate 03', 'gate 02', 'gate 01']);
      expect(await stockPagerLine(page)).toBe(stockRange);
    },
  });
});

test('T-INV-063 · L6: a new receipt appears, and a new store joins the filter', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  const cement = nm('Cement OPC 53 grade', testId);
  const central = nm('Central store', testId);
  const site = nm('Hinjewadi site store', testId);
  // reorder at 5: five bags are exactly at the level, so "In stock" (the plan's cement reorders at 20, which would flag 5 bags)
  const id = await defineItem(proc, cement, 'bag', 5);
  await receive(proc, id, central, 100);
  // the new store is registered (CF-PO-16) but holds nothing, so it is not yet in the filter; the receipt names an approved order line (J-05)
  await registerLocation(asApi(userOf(t, 'admin')), site, 'store');
  const orderLine = await orderLineFor(proc, 5);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  await open(page, `/inventory?do=receive&q=${encodeURIComponent(cement)}`);
  expect(await page.locator('#f-store option').allTextContents()).not.toContain(site);
  await expect(stockRow(page, cement)).toHaveCount(1);
  const form = formIn(page, 'receive');
  await formHydrated(form.getByRole('button', { name: 'Record receipt', exact: true }));
  await fillMovement(form, { item: itemOption(cement, 'bag'), orderLine, warehouse: site, quantity: '5' });
  await submit(page, form, 'Record receipt');
  await expect(successOf(form)).toHaveText('Receipt recorded.');
  await expect(stockRow(page, cement)).toHaveCount(2);
  const cells = stockRow(page, cement, site).locator('td:not(.check)');
  await expect(cells.nth(1)).toHaveText('5 bag');
  await expect(cells.nth(3)).toContainText('In stock');
  expect(await page.locator('#f-store option').allTextContents()).toContain(site);
  await page.reload();
  await expect(stockRow(page, cement)).toHaveCount(2);
  expect(await page.locator('#f-store option').allTextContents()).toContain(site);
  await expectNotThrottled(page);
});

interface ViewWire {
  readonly id: string;
  readonly name: string;
  readonly criteria: Record<string, string>;
  readonly columns: string[] | null;
}

async function resetPrefs(as: Api): Promise<void> {
  expectStatus(await as.patch('/api/v1/shell/preferences', { columns: {}, starredViews: [] }), 200, 'reset preferences');
  const views = expectStatus(await as.get<{ items: ViewWire[] }>('/api/v1/shell/views?list=stock'), 200, 'list views');
  for (const v of views.items) expectStatus(await as.del(`/api/v1/shell/views/${v.id}`), [200, 204], `delete view ${v.name}`);
}

const columnsOf = async (as: Api, list: string): Promise<string[] | undefined> =>
  expectStatus(await as.get<{ columns: Record<string, string[]> }>('/api/v1/shell/preferences'), 200, 'read preferences').columns[list];

const heads = async (page: Page): Promise<string[]> => {
  await expect(stockTable(page)).toBeVisible();
  return (await stockTable(page).locator('thead th:not(.check)').allTextContents()).map((s) => s.trim());
};

test('T-INV-065 · Column chooser and saved view on Stock and Project › Stock', async ({ asUser, testId }, testInfo) => {
  test.setTimeout(PROVISION + 120_000);
  // preferences and views are the person's own: a tenant (and a person) of this test's own
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  const proc = asApi(userOf(t, 'proc'));
  await resetPrefs(proc);
  const prj = await makeProject(t, testId);
  await registerLocation(asApi(userOf(t, 'admin')), 'Hinjewadi site store', 'site', prj.id);
  const id = await defineItem(proc, 'Cement OPC 53 grade', 'bag', 20);
  await receive(proc, id, 'Central store', 100);
  await receive(proc, id, 'Hinjewadi site store', 10);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  await open(page, '/inventory');
  expect(await heads(page)).toEqual(['Item', 'On hand', 'Reorder at', 'Level', '']);

  const wrap = page.locator('main details.colwrap');
  await wrap.locator('> summary').click();
  const pop = wrap.getByRole('dialog', { name: 'Columns' });
  await expect(pop.locator('input[name="column"][value="item"]')).toBeDisabled();
  await pop.getByLabel('Reorder at').uncheck();
  await pop.getByLabel('Issue', { exact: true }).uncheck();
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await pop.getByRole('button', { name: 'Apply' }).click();
  await answered;
  await expectNotThrottled(page);
  await expect.poll(() => heads(page)).toEqual(['Item', 'On hand', 'Level']);
  expect(await columnsOf(proc, 'stock')).toEqual(['level']);
  await page.reload();
  expect(await heads(page)).toEqual(['Item', 'On hand', 'Level']);
  // the project's list is its own
  await open(page, `/projects/${prj.id}/stock`);
  expect(await heads(page)).toEqual(['Item', 'On hand', 'Reorder at', 'Level', '']);
  expect(await columnsOf(proc, 'project-stock')).toBeUndefined();

  // a view: the Store filter and the chosen columns, saved as "Central"
  await open(page, '/inventory');
  await chooseFilter(page, 'Store', { label: 'Central store' });
  const viewsWrap = page.locator('main header.pgh details.views-wrap');
  const menu = page.locator('main header.pgh [role="listbox"][aria-label="Views"]');
  if ((await viewsWrap.getAttribute('open')) === null) await viewsOpener(page).click();
  await expect(menu).toBeVisible();
  const details = menu.locator('details.views-new');
  if ((await details.getAttribute('open')) === null) await details.locator('> summary').click();
  await menu.locator('form.views-form input[name="name"]').fill('Central');
  await menu.getByRole('button', { name: 'Save the view' }).click();
  await expect(page).toHaveURL(/\/inventory\?view=[0-9a-f-]{36}$/);
  const saved = expectStatus(await proc.get<{ items: ViewWire[] }>('/api/v1/shell/views?list=stock'), 200, 'list views').items;
  expect(saved.map((v) => v.name)).toEqual(['Central']);
  expect(saved[0]?.criteria).toMatchObject({ site: 'Central store' });
  expect(saved[0]?.columns).toEqual(['level']);
  // the view reapplies: from the plain list, through the menu
  await open(page, '/inventory');
  await expect(stockTable(page).locator('tbody tr')).toHaveCount(2);
  if ((await viewsWrap.getAttribute('open')) === null) await viewsOpener(page).click();
  await menu.getByRole('option', { name: /^Central/ }).click();
  await expect(page).toHaveURL(new RegExp(`view=${saved[0]?.id ?? ''}`));
  await expect(stockTable(page).locator('tbody tr')).toHaveCount(1);
  await expect(stockRow(page, 'Cement OPC 53 grade', 'Central store')).toHaveCount(1);
  expect(await heads(page)).toEqual(['Item', 'On hand', 'Level']);
  await resetPrefs(proc);
});

test('T-INV-066 · The header links open their forms, and quick-create offers "Stock receipt"', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  const cement = nm('Cement OPC 53 grade', testId);
  await defineItem(proc, cement, 'bag', 20);
  const prj = await makeProject(t, testId);
  await registerLocation(asApi(userOf(t, 'admin')), nm('Hinjewadi site store', testId), 'site', prj.id);
  // the Receive form is drawn only when an approved order line waits and a store is registered (J-05, CF-PO-16)
  await orderLineFor(proc, 10);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  for (const [label, doing] of [
    ['Receive stock', 'receive'],
    ['Transfer', 'transfer'],
    ['Define an item', 'define'],
  ] as const) {
    await open(page, '/inventory');
    await goesTo(page, () => page.locator('main header.pgh').getByRole('link', { name: label, exact: true }).click());
    await expect(page).toHaveURL(new RegExp(`/inventory\\?do=${doing}#${doing}$`));
    await expect(formIn(page, doing)).toBeVisible();
    await expect(page.locator(`#${doing}`)).toBeInViewport();
  }
  // the "+" menu on Project › Stock
  await open(page, `/projects/${prj.id}/stock`);
  await page.getByRole('button', { name: /^New/ }).click();
  const offer = page.getByRole('menuitem', { name: /Stock receipt/ }).or(page.getByRole('link', { name: /Stock receipt/ }));
  await expect(offer.first()).toBeVisible();
  const offerHref = await offer.first().getAttribute('href');
  await goesTo(page, () => offer.first().click());
  await bugOnPage(page, 'CF-CRM-13', {
    symptom: async () => {
      // it opens the stock page and not the form: the page reads `do`, and the offer sends `new`
      expect(offerHref).toBe('/inventory?new=receipt');
      await expect(title(page)).toHaveText('All stock');
      await expect(formIn(page, 'receive')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(formIn(page, 'receive')).toBeVisible();
    },
  });
});

test('T-INV-080 · At 375 px, the stock list and Receive form stay usable', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  // a tenant of its own, so the page needs no search to find its row: a search chip carrying a long unique name is wider than the window
  test.setTimeout(PROVISION + 90_000);
  const t = await freshTenant(testInfo, ['proc', 'site', 'admin', 'finance']);
  const proc = asApi(userOf(t, 'proc'));
  const cement = 'Cement OPC 53 grade';
  const store = 'Central store';
  const id = await defineItem(proc, cement, 'bag', 20);
  await receive(proc, id, store, 100);
  // the site login reaches only its team's projects (ADR-0018), so the line it receives against is on one: an order on no
  // project is not its to receive, and with nothing left to receive the form is not drawn
  const prj = await makeProject(t, testId);
  const orderLine = await orderLineFor(proc, 5, { projectId: prj.id });
  const page = await asUser(userOf(t, 'site'));
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, '/inventory?do=receive');
  const row = stockRow(page, cement, store);
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('reorder at 20 bag');
  const form = formIn(page, 'receive');
  await formHydrated(form.getByRole('button', { name: 'Record receipt', exact: true }));
  // the fields stack: each one starts below the one before and shares its left edge
  const boxes = [];
  for (const label of ['Item', 'Warehouse', 'Quantity', 'Reference']) {
    const field = label === 'Item' ? form.locator('#stockItemId') : form.getByLabel(label, { exact: true });
    boxes.push(await field.boundingBox());
  }
  for (let i = 1; i < boxes.length; i += 1) {
    expect(boxes[i]?.y ?? 0, `field ${String(i)} is below field ${String(i - 1)}`).toBeGreaterThan((boxes[i - 1]?.y ?? 0) + (boxes[i - 1]?.height ?? 0) - 1);
    expect(boxes[i]?.x, `field ${String(i)} shares the left edge`).toBe(boxes[0]?.x);
  }
  const button = form.getByRole('button', { name: 'Record receipt', exact: true });
  await button.scrollIntoViewIfNeeded();
  await expect(button).toBeInViewport();
  const overflow = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const wide = Array.from(document.querySelectorAll('body *'))
      .filter((el) => el.getBoundingClientRect().right > width + 1)
      .slice(0, 6)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0] ?? ''}:${String(Math.round(el.getBoundingClientRect().right))}`);
    return { by: document.documentElement.scrollWidth - width, wide };
  });
  expect(overflow.by, `no horizontal page scroll (wider than the window: ${overflow.wide.join(', ')})`).toBeLessThanOrEqual(0);
  await fillMovement(form, { item: itemOption(cement, 'bag'), orderLine, warehouse: store, quantity: '5' });
  await submit(page, form, 'Record receipt');
  await expect(successOf(form)).toHaveText('Receipt recorded.');
  expect((await movementsOf(t, id)).map((m) => m.micros)).toEqual(['100000000', '5000000']);
  await expectNotThrottled(page);

  // a long search keeps the page inside the window too: its chip wraps or truncates (CF-RG-61)
  const longSearch = 'Cement OPC 53 grade, ordinary Portland 50 kg';
  await open(page, `/inventory?q=${encodeURIComponent(longSearch)}`);
  await expect(stockRow(page, cement, store)).toHaveCount(0);
  const searched = page.locator('main .tag').filter({ hasText: longSearch });
  await expect(searched).toHaveCount(1);
  const widths = await page.evaluate(() => ({
    by: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    chipRight: Math.round(Array.from(document.querySelectorAll('main .tag')).reduce((m, el) => Math.max(m, el.getBoundingClientRect().right), 0)),
    window: document.documentElement.clientWidth,
    wide: Array.from(document.querySelectorAll('body *'))
      .filter((el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1)
      .slice(0, 6)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(' ')[0] ?? ''}:${String(Math.round(el.getBoundingClientRect().right))}`),
  }));
  await bugOnPage(page, 'CF-RG-61', {
    symptom: async () => {
      expect(widths.by, 'the page scrolls sideways').toBeGreaterThan(0);
      expect(widths.chipRight, 'the chip ends past the window').toBeGreaterThan(widths.window);
    },
    fixed: async () => {
      expect(widths.by, `no horizontal page scroll (wider than the window: ${widths.wide.join(', ')})`).toBeLessThanOrEqual(0);
      expect(widths.chipRight, 'the chip ends inside the window').toBeLessThanOrEqual(widths.window);
    },
  });
});
