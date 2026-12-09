import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated, elementHydrated } from '../support/hydration';
import { idemKey } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import { freshTenant, type Tenant } from '../support/tenants';
import { L3 } from '../orders/_helpers';
import {
  CANNOT,
  ERROR_PAGE,
  PROVISION,
  STOCK,
  actionPosts,
  approvedOrderFor,
  asApi,
  badge,
  balanceOf,
  bugOnPage,
  bypassRequired,
  defineItem,
  expectApiNotThrottled,
  expectCannot,
  expectCrashPage,
  expectFieldRefused,
  expectNotThrottled,
  expectOwnRefusal,
  expectServerRefusal,
  expectUnreachable,
  fillMovement,
  formIn,
  gateRow,
  gateSection,
  holdActions,
  itemOption,
  listStock,
  makeProject,
  movementCount,
  movementCountIn,
  movementsOf,
  nm,
  orderLineFor,
  open,
  padTo,
  principalId,
  receive,
  recordedDays,
  registerLocation,
  stat,
  stockRow,
  stockTable,
  subLine,
  title,
  stockTenant,
  submit,
  typedMovement,
  successOf,
  userOf,
  wide,
  registerStore,
} from './_helpers';

/**
 * T-INV-016…031: the Receive form (`inventory/forms.tsx` ReceiveForm, `actions.ts` receiveStock), the gate list and
 * its Check in button.
 *
 * Plan deviation (T-INV-019): the plan quotes the fixed message as "Already checked in" and calls it the server's
 * `ReceiptNotAwaitingCheckIn`. The server's text is "No receipt with that id is waiting to be checked in." (404
 * NOT_FOUND, `inventory.ts` ReceiptNotAwaitingCheckIn, `routes.ts` check-in), and the contract wins: that is what the
 * fixed branch asserts.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = stockTenant('receive', ['admin', 'proc', 'finance', 'site', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const BUTTON = 'Record receipt';

/** The firm list scoped to one item by its (unique) name, so another test's rows never crowd the page. */
const scoped = (doing: string, name: string): string => `/inventory?do=${doing}&q=${encodeURIComponent(name)}`;

async function openReceive(page: Page, path = '/inventory?do=receive'): Promise<Locator> {
  await open(page, path);
  const form = formIn(page, 'receive');
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
  return form;
}

/**
 * What a receipt through the form needs (J-05): its stores registered (the Warehouse control offers registered stores
 * only), and an approved order's line that holds `whole` units (the Order line control offers those only).
 */
async function formReady(t: Tenant, stores: readonly string[], whole: number, o: { rate?: string; projectId?: string } = {}): Promise<string> {
  const admin = asApi(userOf(t, 'admin'));
  for (const store of stores) await registerLocation(admin, store, 'store');
  return orderLineFor(asApi(userOf(t, 'proc')), whole, o);
}

/** The shared tenant's item with a name of this test's own. */
async function ownItem(testId: string, base: string, uom = 'bag', reorder = 20): Promise<{ id: string; name: string }> {
  const t = await tenantOf();
  const name = nm(base, testId);
  return { id: await defineItem(asApi(userOf(t, 'proc')), name, uom, reorder), name };
}

test('T-INV-016 · Receive, counted in: one movement, and the balance moves', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await ownItem(testId, 'Cement OPC 53 grade');
  const store = nm('Central store', testId);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  const orderLine = await formReady(t, [store], 100);
  const form = await openReceive(page, scoped('receive', cement.name));
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), orderLine, warehouse: store, quantity: '100', reference: 'DC-4471', counted: 'yes' });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText('Receipt recorded.');
  const cells = stockRow(page, cement.name, store).locator('td:not(.check)');
  await expect(cells.nth(1)).toHaveText('100 bag');
  await expect(cells.nth(3)).toContainText('In stock');
  const moves = await movementsOf(t, cement.id);
  expect(moves).toHaveLength(1);
  expect(moves[0]).toMatchObject({ kind: 'receipt', micros: '100000000', warehouse: store, reference: 'DC-4471', checkedIn: true, value: '10000' });
  expect(moves[0]?.checkedInAt).not.toBeNull();
  await page.reload();
  await expect(stockRow(page, cement.name, store).locator('td:not(.check)').nth(1)).toHaveText('100 bag');
  await expectNotThrottled(page);
});

test('T-INV-017 · Receive at the gate: listed as waiting, out of the balance, counted in the menu', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  test.setTimeout(PROVISION + 90_000);
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  const proc = asApi(userOf(t, 'proc'));
  const id = await defineItem(proc, 'Tile adhesive C2', 'bag', 50);
  const orderLine = await formReady(t, ['Central store'], 60);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  const form = await openReceive(page);
  await fillMovement(form, { item: itemOption('Tile adhesive C2', 'bag'), orderLine, warehouse: 'Central store', quantity: '60', reference: 'Delivery note at the gate', counted: 'no' });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText('Receipt recorded.');

  const moves = await movementsOf(t, id);
  expect(moves).toHaveLength(1);
  expect(moves[0]).toMatchObject({ kind: 'receipt', micros: '60000000', warehouse: 'Central store', checkedIn: false, checkedInAt: null, checkedInBy: null });
  const listed = await listStock(proc);
  expect(listed.summary.awaitingCheckIn).toBe(1);
  expect(listed.items.map((b) => [b.name, b.warehouse, b.quantityMicros, b.awaitingCheckInMicros])).toEqual([['Tile adhesive C2', 'Central store', '0', '60000000']]);
  const awaiting = await proc.get<{ count: number; items: Array<{ id: string; name: string }> }>(`${STOCK}/receipts/awaiting`);
  expect(awaiting.status).toBe(200);
  expect(awaiting.body.count).toBe(1);

  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(gateSection(page).locator('h2.ct')).toContainText('Waiting to be checked in');
    await expect(gateSection(page).locator('h2.ct .sub')).toHaveText('1 receipt at the gate');
    const row = gateRow(page, 'Tile adhesive C2');
    await expect(row).toHaveCount(1);
    await expect(row.locator('td').nth(1)).toHaveText('60 bag');
    await expect(row.locator('td').nth(3)).toHaveText('Delivery note at the gate');
    await expect(row.getByRole('button', { name: 'Check in', exact: true })).toBeVisible();
    await expect(stat(page, 'Received but not checked in').locator('.v')).toHaveText('1');
    // out of the balance: the item has a row in the store, at nothing on hand, and so below its reorder level
    // (plan deviation: the plan says "no balance row yet"; the balance is a join over the ledger, gate receipts included,
    // and a balance of 0 against a reorder level of 50 is below it, so the stat and the Stock badge count the item too.
    // Observed, and reported as a possible defect: stock still at the gate raises the low-stock count.)
    const cells = stockRow(page, 'Tile adhesive C2', 'Central store').locator('td:not(.check)');
    await expect(cells.nth(1)).toHaveText('0 bag');
    await expect(cells.nth(3)).toContainText('Below reorder');
    await expect(badge(page, '/purchase-orders')).toHaveText(/^1/);
    await expect(badge(page, '/purchase-orders')).toHaveAttribute('title', '1 received and not checked');
    await expect(stat(page, 'Items below reorder level').locator('.v')).toHaveText('1');
    await expect(badge(page, '/inventory')).toHaveAttribute('title', '1 below their reorder level');
  }

  // The dates the page prints for the receipt are the day it was recorded in India (the business date, brief rule 16).
  // The gate list prints the UTC day: from 00:00 to 05:30 IST that is yesterday (CF-RG-57).
  const days = await recordedDays(t, moves[0]?.id ?? '');
  const shown = (await gateRow(page, 'Tile adhesive C2').locator('td').nth(2).innerText()).trim();
  const oldest = stat(page, 'Received but not checked in').locator('.n');
  if (days.utc === days.ist) {
    expect(shown).toBe(days.ist);
    await expect(oldest).toHaveText(`oldest ${days.ist} · Tile adhesive C2`);
  } else {
    await bugOnPage(page, 'CF-RG-57', {
      symptom: async () => {
        expect(shown).toBe(days.utc);
        await expect(oldest).toHaveText(`oldest ${days.utc} · Tile adhesive C2`);
      },
      fixed: async () => {
        expect(shown).toBe(days.ist);
        await expect(oldest).toHaveText(`oldest ${days.ist} · Tile adhesive C2`);
      },
    });
  }
});

test('T-INV-018 · Check in counts the receipt into its store', async ({ asUser }, testInfo) => {
  test.setTimeout(PROVISION + 90_000);
  const t = await freshTenant(testInfo, ['proc', 'site', 'admin', 'finance']);
  const proc = asApi(userOf(t, 'proc'));
  const id = await defineItem(proc, 'Tile adhesive C2', 'bag', 50);
  await receive(proc, id, 'Central store', 60, { gate: true, reference: 'Delivery note at the gate' });
  // counted in by someone other than the person who received it
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, '/inventory');
  const button = gateRow(page, 'Tile adhesive C2').getByRole('button', { name: 'Check in', exact: true });
  await elementHydrated(button);
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await button.click();
  await answered;
  await expect(gateSection(page)).toHaveCount(0);
  const cells = stockRow(page, 'Tile adhesive C2').locator('td:not(.check)');
  await expect(cells.nth(1)).toHaveText('60 bag');
  await expect(stat(page, 'Received but not checked in').locator('.v')).toHaveText('0');
  const [moved] = await movementsOf(t, id);
  expect(moved).toMatchObject({ checkedIn: true, micros: '60000000' });
  expect(moved?.checkedInAt).not.toBeNull();
  expect(moved?.checkedInBy).toBe(await principalId(t, userOf(t, 'site')));
  expect(moved?.movedBy).toBe(await principalId(t, userOf(t, 'proc')));
  expect((await balanceOf(proc, 'Tile adhesive C2', 'Central store'))?.quantityMicros).toBe('60000000');
  await page.reload();
  await expect(gateSection(page)).toHaveCount(0);
  await expect(stockRow(page, 'Tile adhesive C2').locator('td:not(.check)').nth(1)).toHaveText('60 bag');
  await expectNotThrottled(page);
});

test('T-INV-019 · A refused Check in says nothing', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  const adhesive = await ownItem(testId, 'Tile adhesive C2', 'bag', 50);
  const store = nm('Central store', testId);
  await receive(proc, adhesive.id, store, 60, { gate: true, reference: 'Delivery note at the gate' });
  const [waiting] = await movementsOf(t, adhesive.id);
  const pageA = await asUser(userOf(t, 'proc'));
  const pageB = await asUser(userOf(t, 'proc'));
  await wide(pageA);
  await wide(pageB);
  const path = `/inventory?q=${encodeURIComponent(adhesive.name)}`;
  await open(pageA, path);
  await open(pageB, path);
  const buttonA = gateRow(pageA, adhesive.name).getByRole('button', { name: 'Check in', exact: true });
  const buttonB = gateRow(pageB, adhesive.name).getByRole('button', { name: 'Check in', exact: true });
  await expect(buttonB).toBeVisible();
  await elementHydrated(buttonA);
  await elementHydrated(buttonB);

  const answeredA = pageA.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await buttonA.click();
  await answeredA;
  await expect(gateRow(pageA, adhesive.name)).toHaveCount(0);
  const counted = (await movementsOf(t, adhesive.id))[0];
  expect(counted?.checkedIn).toBe(true);

  // tab B still shows the receipt as waiting
  await expect(buttonB).toBeVisible();
  const answeredB = pageB.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await buttonB.click();
  await answeredB;
  // the page rendered again, with the receipt counted in, before anything is said about what is absent
  await expect(title(pageB)).toHaveText('All stock');
  await expect(stockTable(pageB)).toBeVisible();
  await expect(stockRow(pageB, adhesive.name, store).locator('td:not(.check)').nth(1)).toHaveText('60 bag');
  await expect(gateRow(pageB, adhesive.name)).toHaveCount(0);
  await expectNotThrottled(pageB);

  // the server did refuse the second call, and did not stamp the receipt again
  await expectApiNotThrottled();
  const again = await proc.post<{ code?: string; message?: string }>(`${STOCK}/receipts/${waiting?.id ?? ''}/check-in`);
  expect(again.status).toBe(404);
  expect(again.body).toMatchObject({ code: 'NOT_FOUND', message: 'No receipt with that id is waiting to be checked in.' });
  expect((await movementsOf(t, adhesive.id))[0]?.checkedInAt).toBe(counted?.checkedInAt);

  await bug('CF-PO-14', {
    symptom: async () => {
      // the page refreshed and said nothing: no alert, no notice, no refusal text
      await expect(pageB.locator('main [role="alert"], main .notice')).toHaveCount(0);
      await expect(pageB.getByText('No receipt with that id is waiting to be checked in.')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(pageB.getByText('No receipt with that id is waiting to be checked in.')).toBeVisible();
    },
  });
});

test('T-INV-020 · A free-text warehouse lands stock in a store nobody registered', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = nm('Hinjewadi site store', testId);
  const typedStore = nm('Hinjewadi store', testId);
  await registerLocation(asApi(userOf(t, 'admin')), site, 'site', prj.id);
  const cement = await ownItem(testId, 'Cement OPC 53 grade');
  // a receipt is recorded against an order line (J-05): the project's approved order holds the 5 bags
  const orderLine = await orderLineFor(asApi(userOf(t, 'proc')), 5, { projectId: prj.id });
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  const form = await openReceive(page, `/projects/${prj.id}/stock?do=receive`);
  const warehouse = form.locator('#warehouse');
  await bug('CF-PO-16', {
    symptom: async () => {
      await expect(warehouse).toHaveJSProperty('tagName', 'INPUT');
      await fillMovement(form, { item: itemOption(cement.name, 'bag'), warehouse: typedStore, quantity: '5' });
      await submit(page, form, BUTTON);
      await expect(successOf(form)).toHaveText('Receipt recorded.');
      const moves = await movementsOf(t, cement.id);
      expect(moves.map((m) => [m.warehouse, m.micros])).toEqual([[typedStore, '5000000']]);
      // the project's own list does not show the 5 bag
      await open(page, `/projects/${prj.id}/stock`);
      await expect(page.locator('main header.pgh p.ps')).toHaveText(subLine(`materials held in ${site}`, (await listStock(asApi(userOf(t, 'proc')))).summary.belowReorder));
      await expect(stockRow(page, cement.name)).toHaveCount(0);
      // and the firm list gained a store nobody registered
      await open(page, scoped('receive', cement.name));
      expect(await page.locator('#f-store option').allTextContents()).toContain(typedStore);
    },
    fixed: async () => {
      // a choice of registered locations, with the project's store preselected
      await expect(warehouse).toHaveJSProperty('tagName', 'SELECT');
      await expect(warehouse.locator('option:checked')).toHaveText(site);
      // submitted with the store as offered: the stock lands in it, and the project's own list shows it
      await fillMovement(form, { item: itemOption(cement.name, 'bag'), orderLine, quantity: '5' });
      await submit(page, form, BUTTON);
      await expect(successOf(form)).toHaveText('Receipt recorded.');
      expect((await movementsOf(t, cement.id)).map((m) => [m.warehouse, m.micros])).toEqual([[site, '5000000']]);
      await open(page, `/projects/${prj.id}/stock`);
      await expect(stockRow(page, cement.name, site).locator('td:not(.check)').nth(1)).toHaveText('5 bag');
    },
  });
});

test('T-INV-021 · A row\'s "Issue" link opens a blank form', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await ownItem(testId, 'Cement OPC 53 grade');
  const store = nm('Central store', testId);
  await receive(asApi(userOf(t, 'proc')), cement.id, store, 100);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  await open(page, `/inventory?q=${encodeURIComponent(cement.name)}`);
  const link = stockRow(page, cement.name, store).getByRole('link', { name: 'Issue', exact: true });
  await link.click();
  await expect(page).toHaveURL((u) => u.searchParams.get('do') === 'issue' && u.hash === '#issue');
  const form = formIn(page, 'issue');
  await expect(form).toBeVisible();
  await bugOnPage(page, 'CF-PO-16', {
    symptom: async () => {
      expect(await form.locator('#stockItemId').inputValue()).toBe('');
      expect(await form.getByLabel('Warehouse', { exact: true }).inputValue()).toBe('');
    },
    fixed: async () => {
      // the link carries the row's item and store (`list.tsx`: hrefFor({ do, item, store }) then #issue), after the search the list was on
      expect(page.url()).toBe(`${new URL(page.url()).origin}/inventory?${new URLSearchParams({ q: cement.name, do: 'issue', item: cement.id, store }).toString()}#issue`);
      expect(await form.locator('#stockItemId').inputValue()).toBe(cement.id);
      expect(await form.getByLabel('Warehouse', { exact: true }).inputValue()).toBe(store);
    },
  });
});

test('T-INV-022 · A receipt cannot be tied to an order, so over-receipt goes unnoticed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const plywood = await ownItem(testId, 'Plywood 18 mm BWP', 'sheet', 0);
  const store = nm('Central store', testId);
  const order = await approvedOrderFor(t, testId, L3);
  expect(order.state).toBe('approved');
  // the store is registered (CF-PO-16), so that the form is drawn and the refusal below is the missing order line's, not the store's
  await registerLocation(asApi(userOf(t, 'admin')), store);
  const page = await asUser(userOf(t, 'proc'));
  const form = await openReceive(page);
  const labels = await form.locator('label').allTextContents();
  const proc = asApi(userOf(t, 'proc'));
  await expectApiNotThrottled();
  // 500 sheets against an order of 40, at a price typed on the call
  const res = await proc.post<{ code?: string }>(`${STOCK}/receipts`, { stockItemId: plywood.id, warehouse: store, quantityWhole: 500, quantityMillionths: 0, unitRatePaise: '300000' });
  const columns = (
    await db.many(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'procurement' AND table_name = 'stock_movements'`)
  ).map((r) => String(r['column_name']));
  await bug('J-05', {
    symptom: async () => {
      expect(labels).toEqual(['Item', 'Warehouse', 'Quantity', 'Reference', 'Counted into the store?']);
      expect(res.status).toBe(204);
      expect(columns.filter((c) => /order|po_/.test(c))).toEqual([]);
      const moves = await movementsOf(t, plywood.id);
      expect(moves.map((m) => [m.micros, m.value])).toEqual([['500000000', '150000000']]);
    },
    fixed: async () => {
      // The form offers the order's lines, and the route refuses a receipt that names none (J-05, RPT-D-17, `receiveStock`): 409 in its words
      expect(labels).toEqual(['Order line', 'Item', 'Warehouse', 'Quantity', 'Reference', 'Counted into the store?']);
      expect(res.status, res.text).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message: 'A receipt is recorded against the order line it delivers: choose the order and its line.' });
      expect((await movementsOf(t, plywood.id)).map((m) => m.micros)).toEqual([]);
    },
  });
});

test('T-INV-023 · E1: no item or no warehouse', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await ownItem(testId, 'Cement OPC 53 grade');
  const page = await asUser(userOf(t, 'proc'));
  const central = nm('Central store', testId);
  const orderLine = await formReady(t, [central], 10);
  const form = await openReceive(page);
  const before = await movementCount(t);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), orderLine, quantity: '10' });
  expect(await form.getByLabel('Warehouse', { exact: true }).evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  await bypassRequired(form);
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'An item and a warehouse are both required.');
  expect(await movementCount(t)).toBe(before);
  // and without an item
  await fillMovement(form, { warehouse: central, quantity: '10' });
  await form.locator('#stockItemId').selectOption('');
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'An item and a warehouse are both required.');
  expect(await movementCount(t)).toBe(before);
  expect(await movementsOf(t, cement.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-INV-024 · E2: a quantity that is not a number, or is negative, is refused by name', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await ownItem(testId, 'Cement OPC 53 grade');
  const store = nm('Central store', testId);
  const page = await asUser(userOf(t, 'proc'));
  const orderLine = await formReady(t, [store], 5);
  const form = await openReceive(page);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), orderLine, warehouse: store, quantity: 'ten' });
  await submit(page, form, BUTTON);
  // CF-RG-102 / D-16: the refusal names the field by the label the person sees ("Quantity"), not the contract's key
  await expectOwnRefusal(form, 'Quantity: "ten" is not a number. Type the quantity in figures, for example 12.5');
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), warehouse: store, quantity: '-5' });
  await submit(page, form, BUTTON);
  // plainRefusal says a minus on a quantity once, by the field ("<Label> cannot be negative"), not the parser's "Quantity: a quantity must not be negative"
  await expectOwnRefusal(form, 'Quantity cannot be negative');
  expect(await movementsOf(t, cement.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-INV-025 · E2: a decimal comma multiplies the quantity', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await ownItem(testId, 'Cement OPC 53 grade');
  const store = nm('Central store', testId);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  const orderLine = await formReady(t, [store], 125);
  const form = await openReceive(page, scoped('receive', cement.name));
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), orderLine, warehouse: store, quantity: '12,5' });
  await submit(page, form, BUTTON);
  await bugOnPage(page, 'D-01', {
    symptom: async () => {
      await expect(successOf(form)).toHaveText('Receipt recorded.');
      await expect(stockRow(page, cement.name, store).locator('td:not(.check)').nth(1)).toHaveText('125 bag');
      expect((await movementsOf(t, cement.id)).map((m) => m.micros)).toEqual(['125000000']);
    },
    fixed: async () => {
      // the plan quotes "use a point for decimals"; the form's own refusals are worded `Quantity: ...`, the label (CF-RG-102, D-16)
      await expectOwnRefusal(form, 'Quantity: use a point for decimals');
      expect(await movementsOf(t, cement.id)).toEqual([]);
    },
  });
});

test('T-INV-026 · E3: zero refused; one millionth stored exactly; seven decimals refused', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const grout = await ownItem(testId, 'Epoxy grout', 'kg', 0);
  const store = nm('Central store', testId);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  const orderLine = await formReady(t, [store], 1);
  const form = await openReceive(page, scoped('receive', grout.name));
  const item = itemOption(grout.name, 'kg');
  await fillMovement(form, { item, orderLine, warehouse: store, quantity: '0' });
  await submit(page, form, BUTTON);
  await expectServerRefusal(form, 'a receipt must be for more than zero', 'CONFLICT');
  await fillMovement(form, { item, orderLine, warehouse: store, quantity: '0.000001' });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText('Receipt recorded.');
  await expect(stockRow(page, grout.name, store).locator('td:not(.check)').nth(1)).toHaveText('0.000001 kg');
  await fillMovement(form, { item, orderLine, warehouse: store, quantity: '1.0000001' });
  await submit(page, form, BUTTON);
  // CF-RG-102 / D-16: the label, and the screen's own words for the limit (`plainRefusal`)
  await expectOwnRefusal(form, 'Quantity: "1.0000001" has more precision than this field holds: at most 6 decimal places.');
  const moves = await movementsOf(t, grout.id);
  expect(moves).toHaveLength(1);
  expect(moves[0]).toMatchObject({ micros: '1', kind: 'receipt', warehouse: store });
  await page.reload();
  await expect(stockRow(page, grout.name, store).locator('td:not(.check)').nth(1)).toHaveText('0.000001 kg');
  await expectNotThrottled(page);
});

test('T-INV-027 · E3: a 121-character warehouse crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await ownItem(testId, 'Cement OPC 53 grade');
  const long = padTo(`${nm('Warehouse', testId)} `, 121);
  // the Receive form takes no typed store any more (CF-PO-16): its Warehouse is a choice of registered stores, which hold at
  // most 120 characters, so a longer one cannot be chosen there. The server still refuses one sent to it, by the field
  const line = await formReady(t, [], 5);
  const page = await asUser(userOf(t, 'proc'));
  const form = await openReceive(page);
  await expect(form.locator('#warehouse')).toHaveJSProperty('tagName', 'SELECT');
  const res = await asApi(userOf(t, 'proc')).post<{ code?: string; details?: Array<{ path: string }> }>(`${STOCK}/receipts`, {
    stockItemId: cement.id,
    warehouse: long,
    quantityWhole: 5,
    quantityMillionths: 0,
    purchaseOrderLineId: line,
  });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      expect(await page.getByText(ERROR_PAGE).count()).toBe(0);
      expect([res.status, res.body.code]).toEqual([400, 'VALIDATION_FAILED']);
      expect((res.body.details ?? []).map((d) => d.path)).toContain('warehouse');
    },
  });
  expect(await movementCountIn(t, long)).toBe(0);
});

test('T-INV-028 · E4: a zero-role login can receive stock', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await ownItem(testId, 'Cement OPC 53 grade');
  const viaUi = nm('Store by page', testId);
  const viaApi = nm('Store by API', testId);
  const orderLine = await formReady(t, [viaUi, viaApi], 10);
  const page = await asUser(userOf(t, 'zero'));
  const form = formIn(page, 'receive');
  await open(page, '/inventory?do=receive');
  const drawn = (await form.count()) > 0;
  if (drawn) {
    await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
    await fillMovement(form, { item: itemOption(cement.name, 'bag'), orderLine, warehouse: viaUi, quantity: '5' });
    await submit(page, form, BUTTON);
  }
  await expectApiNotThrottled();
  const res = await asApi(userOf(t, 'zero')).post<{ code?: string; message?: string }>(`${STOCK}/receipts`, {
    stockItemId: cement.id,
    warehouse: viaApi,
    quantityWhole: 5,
    quantityMillionths: 0,
    purchaseOrderLineId: orderLine,
  });
  await bug('RPT-B-1', {
    symptom: async () => {
      // a form drawn for a zero-role login is N-01's behaviour (T-INV-002): only while it is open must it be drawn
      if (isOpen('N-01')) expect(drawn, 'the form is drawn for a role without the permission').toBe(true);
      const expected = [[viaApi, '5000000']];
      if (drawn) {
        await expect(successOf(form)).toHaveText('Receipt recorded.');
        expected.push([viaUi, '5000000']);
      }
      expect(res.status).toBe(204);
      expect((await movementsOf(t, cement.id)).map((m) => [m.warehouse, m.micros]).sort()).toEqual(expected.sort());
    },
    fixed: async () => {
      await expectCannot(res, CANNOT.receive, drawn ? form : null);
      expect(await movementsOf(t, cement.id)).toEqual([]);
    },
  });
});

test('T-INV-029 · E5: the Receive form with the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await ownItem(testId, 'Cement OPC 53 grade');
  const store = nm('Central store', testId);
  const dead = await asUser(userOf(t, 'proc'), 'web', { dead: true });
  await dead.goto('/inventory?do=receive');
  await expectUnreachable(dead);
  const page = await asUser(userOf(t, 'proc'));
  const orderLine = await formReady(t, [store], 5);
  const form = await openReceive(page);
  await rerouteActionsToDead(page, 'web');
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), orderLine, warehouse: store, quantity: '5' });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'The API is not reachable. Nothing was saved.');
  await expect(form).toBeVisible();
  expect(await movementsOf(t, cement.id)).toEqual([]);
});

test('T-INV-030 · E7: a double click records one receipt', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await ownItem(testId, 'Cement OPC 53 grade');
  const store = nm('Central store', testId);
  const page = await asUser(userOf(t, 'proc'));
  const orderLine = await formReady(t, [store], 12);
  const form = await openReceive(page);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), orderLine, warehouse: store, quantity: '5', reference: 'DC-4473' });
  await holdActions(page);
  const posts = actionPosts(page);
  await form.getByRole('button', { name: BUTTON, exact: true }).dblclick();
  await expect(form.getByRole('button', { name: 'Recording…', exact: true })).toBeDisabled();
  await expect(form.getByRole('button', { name: BUTTON, exact: true })).toBeEnabled();
  expect(posts.count()).toBe(1);
  await expect(successOf(form)).toHaveText('Receipt recorded.');
  await expect(form.locator('.notice')).toHaveCount(1);
  expect(await movementsOf(t, cement.id)).toHaveLength(1);

  // the same call replayed with one Idempotency-Key: one movement
  await expectApiNotThrottled();
  const proc = asApi(userOf(t, 'proc'));
  const key = idemKey(testId);
  // stock lands only in a store somebody registered (CF-PO-16)
  await registerStore(proc, nm('Store by API', testId));
  const body = { stockItemId: cement.id, warehouse: nm('Store by API', testId), quantityWhole: 7, quantityMillionths: 0, purchaseOrderLineId: orderLine };
  const first = await proc.post(`${STOCK}/receipts`, body, { idempotencyKey: key });
  const replay = await proc.post(`${STOCK}/receipts`, body, { idempotencyKey: key });
  expect(first.status).toBe(204);
  expect(replay.status).toBe(204);
  const moves = await movementsOf(t, cement.id);
  expect(moves.filter((m) => m.warehouse === body.warehouse).map((m) => m.micros)).toEqual(['7000000']);
  expect(moves).toHaveLength(2);
});

test('T-INV-031 · E8: a refused receipt keeps what was typed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await ownItem(testId, 'Cement OPC 53 grade');
  const store = nm('Central store', testId);
  const page = await asUser(userOf(t, 'proc'));
  const orderLine = await formReady(t, [store], 5);
  const form = await openReceive(page);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), orderLine, warehouse: store, quantity: '0', reference: 'DC-4472' });
  await submit(page, form, BUTTON);
  await expectServerRefusal(form, 'a receipt must be for more than zero', 'CONFLICT');
  await bugOnPage(page, 'CF-PO-12', {
    symptom: async () => {
      expect(await typedMovement(form)).toMatchObject({ warehouse: '', reference: '' });
    },
    fixed: async () => {
      expect(await typedMovement(form)).toMatchObject({ item: cement.id, warehouse: store, quantity: '0', reference: 'DC-4472' });
    },
  });
  expect(await movementsOf(t, cement.id)).toEqual([]);
});
