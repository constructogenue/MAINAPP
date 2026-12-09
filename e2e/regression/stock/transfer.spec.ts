import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import {
  CANNOT,
  PROVISION,
  STOCK,
  actionPosts,
  asApi,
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
  makeProject,
  movementCount,
  movementsOf,
  nm,
  open,
  receive,
  refusalOf,
  registerLocation,
  stockRow,
  stockTenant,
  submit,
  successOf,
  typedMovement,
  userOf,
  wide,
} from './_helpers';

/**
 * T-INV-041…049: the Transfer form (`inventory/forms.tsx` TransferForm, `actions.ts` transferStock).
 *
 * Plan deviation (T-INV-043): the plan's fixed text for a transfer beyond the source is "Only 10 bag are in Central
 * store." The issue form's refusal for the same cause (T-INV-033) ends "; 100 were asked for.", and the two share one
 * wording today, so the fixed branch asserts the whole text with the same tail (inferred).
 */

test.describe.configure({ mode: 'default' });

const tenantOf = stockTenant('transfer', ['admin', 'proc', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const BUTTON = 'Transfer';
const DONE = 'Transferred. Two movements, summing to zero.';

async function openTransfer(page: Page, path = '/inventory?do=transfer'): Promise<Locator> {
  await open(page, path);
  const form = formIn(page, 'transfer');
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
  return form;
}

async function stocked(testId: string, base: string, onHand: number): Promise<{ id: string; name: string; store: string }> {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  const name = nm(base, testId);
  const store = nm('Central store', testId);
  const id = await defineItem(proc, name, 'bag', 20);
  await receive(proc, id, store, onHand);
  return { id, name, store };
}

test('T-INV-041 · Transfer writes two movements that sum to zero', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const cement = await stocked(testId, 'Cement OPC 53 grade', 100);
  const site = nm('Hinjewadi site store', testId);
  await registerLocation(asApi(userOf(t, 'admin')), site, 'site', prj.id);
  const page = await asUser(userOf(t, 'proc'));
  await wide(page);
  const form = await openTransfer(page, `/inventory?do=transfer&q=${encodeURIComponent(cement.name)}`);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), from: cement.store, to: site, quantity: '10', reference: 'TR-0917' });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText(DONE);
  await expect(stockRow(page, cement.name, cement.store).locator('td:not(.check)').nth(1)).toHaveText('90 bag');
  const moves = (await movementsOf(t, cement.id)).filter((m) => m.kind === 'transfer');
  expect(moves).toHaveLength(2);
  expect(moves.map((m) => [m.warehouse, m.micros, m.reference]).sort()).toEqual([
    [cement.store, '-10000000', 'TR-0917'],
    [site, '10000000', 'TR-0917'],
  ].sort());
  expect(new Set(moves.map((m) => m.transferId)).size).toBe(1);
  expect(moves[0]?.transferId).not.toBeNull();
  expect(moves.reduce((sum, m) => sum + BigInt(m.micros), 0n)).toBe(0n);
  await open(page, `/projects/${prj.id}/stock`);
  const cells = stockRow(page, cement.name).locator('td:not(.check)');
  await expect(cells.nth(1)).toHaveText('10 bag');
  await page.reload();
  await expect(stockRow(page, cement.name).locator('td:not(.check)').nth(1)).toHaveText('10 bag');
  await expectNotThrottled(page);
});

test('T-INV-042 · E3: a transfer to the same store is refused', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 100);
  // the destination is chosen from registered stores, so the source is registered to be chosen as "To"
  await registerLocation(asApi(userOf(t, 'admin')), cement.store, 'store');
  const page = await asUser(userOf(t, 'proc'));
  const form = await openTransfer(page);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), from: cement.store, to: cement.store, quantity: '10' });
  await submit(page, form, BUTTON);
  await expectServerRefusal(form, 'a transfer needs two different warehouses', 'CONFLICT');
  expect((await movementsOf(t, cement.id)).map((m) => m.kind)).toEqual(['receipt']);
  await expectNotThrottled(page);
});

test('T-INV-043 · A transfer beyond the source is refused in millionths', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 10);
  const site = nm('Hinjewadi site store', testId);
  await registerLocation(asApi(userOf(t, 'admin')), site, 'store');
  const page = await asUser(userOf(t, 'proc'));
  const form = await openTransfer(page);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), from: cement.store, to: site, quantity: '25' });
  await submit(page, form, BUTTON);
  await bugOnPage(page, 'D-16', {
    symptom: async () => {
      await expectServerRefusal(form, `only 10000000 millionths are in ${cement.store}; 25000000 were requested`, 'CONFLICT');
    },
    fixed: async () => {
      // the same wording an issue beyond the balance gets once D-16 is fixed (T-INV-033); the plan names the first part
      await expectServerRefusal(form, `Only 10 bag are in ${cement.store}; 25 were asked for.`, 'CONFLICT');
    },
  });
  expect((await movementsOf(t, cement.id)).map((m) => m.micros)).toEqual(['10000000']);
});

test('T-INV-044 · E1: a transfer missing a store', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 100);
  const page = await asUser(userOf(t, 'proc'));
  const form = await openTransfer(page);
  const before = await movementCount(t);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), from: cement.store, quantity: '10' });
  expect(await form.getByLabel('To', { exact: true }).evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  await bypassRequired(form);
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'An item and both warehouses are required.');
  expect(await movementCount(t)).toBe(before);
  expect((await movementsOf(t, cement.id)).map((m) => m.kind)).toEqual(['receipt']);
  await expectNotThrottled(page);
});

test('T-INV-045 · A store typed in a different case becomes a second store', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 100);
  const lower = cement.store.toLowerCase();
  expect(lower).not.toBe(cement.store);
  // both stores registered, so that a fix which offers a list has them to offer
  const admin = asApi(userOf(t, 'admin'));
  const dest = nm('Hinjewadi site store', testId);
  await registerLocation(admin, cement.store);
  await registerLocation(admin, dest, 'site');
  const page = await asUser(userOf(t, 'proc'));
  const form = await openTransfer(page, `/inventory?do=transfer&q=${encodeURIComponent(cement.name)}`);
  const toField = form.locator('#toWarehouse');
  const fromField = form.locator('#fromWarehouse');
  await bug('CF-PO-16', {
    symptom: async () => {
      await expect(toField).toHaveJSProperty('tagName', 'INPUT');
      await fillMovement(form, { item: itemOption(cement.name, 'bag'), from: cement.store, to: lower, quantity: '10' });
      await submit(page, form, BUTTON);
      await expect(successOf(form)).toHaveText(DONE);
      const moves = (await movementsOf(t, cement.id)).filter((m) => m.kind === 'transfer');
      expect(moves.map((m) => [m.warehouse, m.micros]).sort()).toEqual([[cement.store, '-10000000'], [lower, '10000000']].sort());
      await page.reload();
      const options = await page.locator('#f-store option').allTextContents();
      expect(options).toContain(cement.store);
      expect(options).toContain(lower);
    },
    fixed: async () => {
      // one store, chosen from the registered list
      await expect(toField).toHaveJSProperty('tagName', 'SELECT');
      await expect(fromField).toHaveJSProperty('tagName', 'SELECT');
      const options = await toField.locator('option').allTextContents();
      // the registered store itself matches its lower-cased name: one store, in its registered spelling
      expect(options.filter((o) => o.toLowerCase() === lower)).toEqual([cement.store]);
      await fillMovement(form, { item: itemOption(cement.name, 'bag'), quantity: '10' });
      await fromField.selectOption({ label: cement.store });
      await toField.selectOption({ label: dest });
      await submit(page, form, BUTTON);
      await expect(successOf(form)).toHaveText(DONE);
      const moves = (await movementsOf(t, cement.id)).filter((m) => m.kind === 'transfer');
      expect(moves.map((m) => [m.warehouse, m.micros]).sort()).toEqual([[cement.store, '-10000000'], [dest, '10000000']].sort());
    },
  });
});

test('T-INV-046 · E7: a double click moves stock once', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 100);
  const site = nm('Hinjewadi site store', testId);
  await registerLocation(asApi(userOf(t, 'admin')), site, 'store');
  const page = await asUser(userOf(t, 'proc'));
  const form = await openTransfer(page);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), from: cement.store, to: site, quantity: '10' });
  await holdActions(page);
  const posts = actionPosts(page);
  await form.getByRole('button', { name: BUTTON, exact: true }).dblclick();
  await expect(form.getByRole('button', { name: 'Transferring…', exact: true })).toBeDisabled();
  await expect(form.getByRole('button', { name: BUTTON, exact: true })).toBeEnabled();
  expect(posts.count()).toBe(1);
  await expect(successOf(form)).toHaveText(DONE);
  await expect(form.locator('.notice')).toHaveCount(1);
  const moves = (await movementsOf(t, cement.id)).filter((m) => m.kind === 'transfer');
  expect(moves.map((m) => m.micros).sort()).toEqual(['-10000000', '10000000']);
  expect(new Set(moves.map((m) => m.transferId)).size).toBe(1);
  expect((await balanceOf(asApi(userOf(t, 'proc')), cement.name, cement.store))?.quantityMicros).toBe('90000000');
});

test('T-INV-047 · E4: a zero-role login can transfer stock', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 100);
  const viaUi = nm('Store by page', testId);
  const viaApi = nm('Store by API', testId);
  await registerLocation(asApi(userOf(t, 'admin')), viaUi, 'store');
  const page = await asUser(userOf(t, 'zero'));
  const form = formIn(page, 'transfer');
  await open(page, '/inventory?do=transfer');
  const drawn = (await form.count()) > 0;
  if (drawn) {
    await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
    await fillMovement(form, { item: itemOption(cement.name, 'bag'), from: cement.store, to: viaUi, quantity: '10' });
    await submit(page, form, BUTTON);
  }
  await expectApiNotThrottled();
  const res = await asApi(userOf(t, 'zero')).post<{ code?: string; message?: string }>(`${STOCK}/transfers`, {
    stockItemId: cement.id,
    fromWarehouse: cement.store,
    toWarehouse: viaApi,
    quantityWhole: 10,
    quantityMillionths: 0,
  });
  await bug('RPT-B-1', {
    symptom: async () => {
      // a form drawn for a zero-role login is N-01's behaviour (T-INV-002): only while it is open must it be drawn
      if (isOpen('N-01')) expect(drawn, 'the form is drawn for a role without the permission').toBe(true);
      const expected = [[cement.store, '-10000000'], [viaApi, '10000000']];
      if (drawn) {
        await expect(successOf(form)).toHaveText(DONE);
        expected.push([cement.store, '-10000000'], [viaUi, '10000000']);
      }
      expect(res.status).toBe(201);
      const moves = (await movementsOf(t, cement.id)).filter((m) => m.kind === 'transfer');
      expect(moves.map((m) => [m.warehouse, m.micros]).sort()).toEqual(expected.sort());
    },
    fixed: async () => {
      await expectCannot(res, CANNOT.transfer, drawn ? form : null);
      expect((await movementsOf(t, cement.id)).filter((m) => m.kind === 'transfer')).toEqual([]);
    },
  });
});

test('T-INV-048 · E5: the Transfer form with the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 100);
  await registerLocation(asApi(userOf(t, 'admin')), nm('Hinjewadi site store', testId), 'store');
  const dead = await asUser(userOf(t, 'proc'), 'web', { dead: true });
  await dead.goto('/inventory?do=transfer');
  await expectUnreachable(dead);
  const page = await asUser(userOf(t, 'proc'));
  const form = await openTransfer(page);
  await rerouteActionsToDead(page, 'web');
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), from: cement.store, to: nm('Hinjewadi site store', testId), quantity: '10' });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'The API is not reachable. Nothing was saved.');
  await expect(form).toBeVisible();
  expect((await movementsOf(t, cement.id)).map((m) => m.kind)).toEqual(['receipt']);
});

test('T-INV-049 · E8: a refused transfer keeps what was typed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = await stocked(testId, 'Cement OPC 53 grade', 10);
  const site = nm('Hinjewadi site store', testId);
  await registerLocation(asApi(userOf(t, 'admin')), site, 'store');
  const page = await asUser(userOf(t, 'proc'));
  const form = await openTransfer(page);
  await fillMovement(form, { item: itemOption(cement.name, 'bag'), from: cement.store, to: site, quantity: '25', reference: 'TR-0918' });
  await submit(page, form, BUTTON);
  if (isOpen('D-16')) await expectServerRefusal(form, `only 10000000 millionths are in ${cement.store}; 25000000 were requested`, 'CONFLICT');
  else await expect(refusalOf(form)).toContainText(`Only 10 bag are in ${cement.store}`);
  await bugOnPage(page, 'CF-PO-12', {
    symptom: async () => {
      expect(await typedMovement(form)).toMatchObject({ from: '', to: '', quantity: '', reference: '' });
    },
    fixed: async () => {
      expect(await typedMovement(form)).toMatchObject({ item: cement.id, from: cement.store, to: site, quantity: '25', reference: 'TR-0918' });
    },
  });
  expect((await movementsOf(t, cement.id)).map((m) => m.micros)).toEqual(['10000000']);
});
