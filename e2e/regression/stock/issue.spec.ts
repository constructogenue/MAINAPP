import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import { freshTenant } from '../support/tenants';
import {
  CANNOT,
  PROVISION,
  STOCK,
  actionPosts,
  asApi,
  registerLocation,
  badge,
  balanceOf,
  bugOnPage,
  bypassRequired,
  defineItem,
  expectApiNotThrottled,
  expectCannot,
  expectNotThrottled,
  expectOwnRefusal,
  expectServerRefusal,
  expectUnreachable,
  fillMovement,
  formIn,
  holdActions,
  itemOption,
  listStock,
  movementCount,
  movementsOf,
  nm,
  open,
  receive,
  stat,
  stockRow,
  stockTenant,
  submit,
  successOf,
  typedMovement,
  userOf,
  wide,
} from './_helpers';

/**
 * T-INV-032…040: the Issue form (`inventory/forms.tsx` IssueForm, `actions.ts` issueStock), as the site role.
 *
 * Plan deviation (T-INV-033, 034): while D-16 is open the refusal names millionths ("only 60000000 millionths are in
 * …"), and once it is fixed it reads "Only 60 bag are in …; 100 were asked for." (the plan's own fixed text). T-INV-034
 * is a `pass` row in the plan, but its refusal carries the same wording, so it follows D-16 too.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = stockTenant('issue', ['admin', 'proc', 'site', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const BUTTON = 'Record issue';

const scoped = (doing: string, name: string): string => `/inventory?do=${doing}&q=${encodeURIComponent(name)}`;

async function openIssue(page: Page, path = '/inventory?do=issue'): Promise<Locator> {
  await open(page, path);
  const form = formIn(page, 'issue');
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
  return form;
}

/** An item of this test's own with stock in a store of its own, put there by proc. */
async function stocked(testId: string, base: string, onHand: number, reorder = 20, uom = 'bag'): Promise<{ id: string; name: string; store: string }> {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  const name = nm(base, testId);
  const store = nm('Central store', testId);
  const id = await defineItem(proc, name, uom, reorder);
  if (onHand > 0) await receive(proc, id, store, onHand);
  return { id, name, store };
}

/** The refusal an issue beyond the balance gets: the wording follows D-16. */
function insufficient(onHandWhole: number, askedWhole: number, store: string, uom: string): string {
  const micros = (n: number): string => (n === 0 ? '0' : `${String(n)}000000`);
  return isOpen('D-16')
    ? `only ${micros(onHandWhole)} millionths are in ${store}; ${micros(askedWhole)} were requested`
    : `Only ${String(onHandWhole)} ${uom} are in ${store}; ${String(askedWhole)} were asked for.`;
}

test('T-INV-032 · Issue takes stock out as a negative movement', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 100);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openIssue(page, scoped('issue', cement.name));
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), warehouse: cement.store, quantity: '40', reference: 'HNJ-01 civil crew' });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText('Issue recorded.');
  await expect(stockRow(page, cement.name, cement.store).locator('td:not(.check)').nth(1)).toHaveText('60 bag');
  const moves = await movementsOf(t, cement.id);
  expect(moves.map((m) => [m.kind, m.micros, m.warehouse, m.reference, m.checkedIn])).toEqual([
    ['receipt', '100000000', cement.store, '', true],
    ['issue', '-40000000', cement.store, 'HNJ-01 civil crew', true],
  ]);
  await page.reload();
  await expect(stockRow(page, cement.name, cement.store).locator('td:not(.check)').nth(1)).toHaveText('60 bag');
  await expectNotThrottled(page);
});

test('T-INV-033 · Issuing more than the balance is refused in millionths', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 60);
  const page = await asUser(userOf(t, 'site'));
  const form = await openIssue(page);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), warehouse: cement.store, quantity: '100' });
  await submit(page, form, BUTTON);
  await bugOnPage(page, 'D-16', {
    symptom: async () => {
      await expectServerRefusal(form, `only 60000000 millionths are in ${cement.store}; 100000000 were requested`, 'CONFLICT');
    },
    fixed: async () => {
      await expectServerRefusal(form, `Only 60 bag are in ${cement.store}; 100 were asked for.`, 'CONFLICT');
    },
  });
  expect((await movementsOf(t, cement.id)).map((m) => m.micros)).toEqual(['60000000']);
});

test('T-INV-034 · E3: stock at the gate cannot be issued', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const adhesive = await stocked(testId, 'Tile adhesive C2', 0, 50);
  await receive(asApi(userOf(t, 'proc')), adhesive.id, adhesive.store, 60, { gate: true });
  // a store with nothing counted in is not among those holding stock: registered, it is one the Issue form offers (CF-PO-16)
  await registerLocation(asApi(userOf(t, 'admin')), adhesive.store, 'store');
  const page = await asUser(userOf(t, 'site'));
  const form = await openIssue(page);
  await fillMovement(form, { item: itemOption(adhesive.name, 'bag'), warehouse: adhesive.store, quantity: '10' });
  await submit(page, form, BUTTON);
  await expectServerRefusal(form, insufficient(0, 10, adhesive.store, 'bag'), 'CONFLICT');
  const moves = await movementsOf(t, adhesive.id);
  expect(moves.map((m) => [m.kind, m.micros, m.checkedIn])).toEqual([['receipt', '60000000', false]]);
  await expectNotThrottled(page);
});

test('T-INV-035 · E1: an issue without an item or warehouse', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 100);
  const page = await asUser(userOf(t, 'site'));
  const form = await openIssue(page);
  const before = await movementCount(t);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), quantity: '10' });
  expect(await form.getByLabel('Warehouse', { exact: true }).evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  await bypassRequired(form);
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'An item and a warehouse are both required.');
  await fillMovement(form, { warehouse: cement.store, quantity: '10' });
  await form.locator('#stockItemId').selectOption('');
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'An item and a warehouse are both required.');
  expect(await movementCount(t)).toBe(before);
  expect((await movementsOf(t, cement.id)).map((m) => m.micros)).toEqual(['100000000']);
  await expectNotThrottled(page);
});

test('T-INV-036 · E7: a double click records one issue', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 100);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openIssue(page, scoped('issue', cement.name));
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), warehouse: cement.store, quantity: '40' });
  await holdActions(page);
  const posts = actionPosts(page);
  await form.getByRole('button', { name: BUTTON, exact: true }).dblclick();
  await expect(form.getByRole('button', { name: 'Recording…', exact: true })).toBeDisabled();
  await expect(form.getByRole('button', { name: BUTTON, exact: true })).toBeEnabled();
  expect(posts.count()).toBe(1);
  await expect(successOf(form)).toHaveText('Issue recorded.');
  await expect(form.locator('.notice')).toHaveCount(1);
  const moves = await movementsOf(t, cement.id);
  expect(moves.filter((m) => m.kind === 'issue').map((m) => m.micros)).toEqual(['-40000000']);
  expect((await balanceOf(asApi(userOf(t, 'site')), cement.name, cement.store))?.quantityMicros).toBe('60000000');
  await expect(stockRow(page, cement.name, cement.store).locator('td:not(.check)').nth(1)).toHaveText('60 bag');
});

test('T-INV-037 · Crossing below the reorder level flags the item everywhere', async ({ asUser }, testInfo) => {
  test.setTimeout(PROVISION + 90_000);
  const t = await freshTenant(testInfo, ['proc', 'site', 'admin', 'finance']);
  const proc = asApi(userOf(t, 'proc'));
  const id = await defineItem(proc, 'Cement OPC 53 grade', 'bag', 20);
  await receive(proc, id, 'Central store', 100);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, '/inventory');
  await expect(stat(page, 'Items below reorder level').locator('.v')).toHaveText('0');
  await expect(badge(page, '/inventory')).toHaveCount(0);

  const form = await openIssue(page, '/inventory?do=issue');
  await fillMovement(form, { item: itemOption('Cement OPC 53 grade', 'bag'), warehouse: 'Central store', quantity: '85' });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText('Issue recorded.');

  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    const cells = stockRow(page, 'Cement OPC 53 grade', 'Central store').locator('td:not(.check)');
    await expect(cells.nth(1)).toHaveText('15 bag');
    await expect(cells.nth(1).locator('.stock-low')).toHaveCount(1);
    await expect(cells.nth(3)).toContainText('Below reorder');
    await expect(cells.nth(3).locator('.chart.progress.low i')).toHaveAttribute('style', /--w:\s*75%/);
    await expect(stat(page, 'Items below reorder level').locator('.v')).toHaveText('1');
    await expect(stat(page, 'Items below reorder level').locator('.n')).toHaveText('Cement OPC 53 grade');
    const spotlight = stat(page, 'Cement OPC 53 grade, Central store');
    await expect(spotlight.locator('.v')).toHaveText('15 bag');
    await expect(spotlight.locator('.n')).toHaveText('reorder at 20 bag');
    await expect(badge(page, '/inventory')).toHaveText(/^1/);
    await expect(badge(page, '/inventory')).toHaveAttribute('title', '1 below their reorder level');
  }
  const listed = await listStock(proc);
  expect(listed.items.map((b) => [b.name, b.quantityMicros, b.belowReorder, b.levelPct])).toEqual([['Cement OPC 53 grade', '15000000', true, 75]]);
  expect(listed.summary.belowReorder).toBe(1);
  await expectNotThrottled(page);
});

test('T-INV-038 · E4: a zero-role login can issue stock', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 100);
  const page = await asUser(userOf(t, 'zero'));
  const form = formIn(page, 'issue');
  await open(page, '/inventory?do=issue');
  const drawn = (await form.count()) > 0;
  if (drawn) {
    await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
    await fillMovement(form, { item: itemOption(cement.name, 'bag'), warehouse: cement.store, quantity: '10', reference: 'by the page' });
    await submit(page, form, BUTTON);
  }
  await expectApiNotThrottled();
  const res = await asApi(userOf(t, 'zero')).post<{ code?: string; message?: string }>(`${STOCK}/issues`, {
    stockItemId: cement.id,
    warehouse: cement.store,
    quantityWhole: 10,
    quantityMillionths: 0,
    reference: 'by the API',
  });
  await bug('RPT-B-1', {
    symptom: async () => {
      // a form drawn for a zero-role login is N-01's behaviour (T-INV-002): only while it is open must it be drawn
      if (isOpen('N-01')) expect(drawn, 'the form is drawn for a role without the permission').toBe(true);
      const expected = [['by the API', '-10000000']];
      if (drawn) {
        await expect(successOf(form)).toHaveText('Issue recorded.');
        expected.push(['by the page', '-10000000']);
      }
      expect(res.status).toBe(204);
      const issues = (await movementsOf(t, cement.id)).filter((m) => m.kind === 'issue');
      expect(issues.map((m) => [m.reference, m.micros]).sort()).toEqual(expected.sort());
    },
    fixed: async () => {
      await expectCannot(res, CANNOT.issue, drawn ? form : null);
      expect((await movementsOf(t, cement.id)).filter((m) => m.kind === 'issue')).toEqual([]);
    },
  });
});

test('T-INV-039 · E5: the Issue form with the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 100);
  const dead = await asUser(userOf(t, 'site'), 'web', { dead: true });
  await dead.goto('/inventory?do=issue');
  await expectUnreachable(dead);
  const page = await asUser(userOf(t, 'site'));
  const form = await openIssue(page);
  await rerouteActionsToDead(page, 'web');
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), warehouse: cement.store, quantity: '10' });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'The API is not reachable. Nothing was saved.');
  await expect(form).toBeVisible();
  expect((await movementsOf(t, cement.id)).map((m) => m.micros)).toEqual(['100000000']);
});

test('T-INV-040 · E8: a refused issue keeps what was typed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 60);
  const page = await asUser(userOf(t, 'site'));
  const form = await openIssue(page);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), warehouse: cement.store, quantity: '100', reference: 'HNJ-01 slab' });
  await submit(page, form, BUTTON);
  await expectServerRefusal(form, insufficient(60, 100, cement.store, 'bag'), 'CONFLICT');
  await bugOnPage(page, 'CF-PO-12', {
    symptom: async () => {
      expect(await typedMovement(form)).toMatchObject({ warehouse: '', quantity: '', reference: '' });
    },
    fixed: async () => {
      expect(await typedMovement(form)).toMatchObject({ item: cement.id, warehouse: cement.store, quantity: '100', reference: 'HNJ-01 slab' });
    },
  });
  expect((await movementsOf(t, cement.id)).map((m) => m.micros)).toEqual(['60000000']);
});
