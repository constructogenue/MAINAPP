import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import {
  CANNOT,
  ERROR_PAGE,
  PROVISION,
  STOCK,
  actionPosts,
  asApi,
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
  formIn,
  holdActions,
  itemCount,
  itemOption,
  itemsNamed,
  orderLineFor,
  registerLocation,
  nm,
  open,
  padTo,
  stockTenant,
  submit,
  successOf,
  userOf,
} from './_helpers';

/**
 * T-INV-007…015: the "Define an item" form (`inventory/forms.tsx` NewStockItemForm, `actions.ts` createStockItem).
 */

test.describe.configure({ mode: 'default' });

const tenantOf = stockTenant('define', ['admin', 'proc', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const BUTTON = 'Define item';

async function openForm(page: Page): Promise<Locator> {
  await open(page, '/inventory?do=define');
  const form = formIn(page, 'define');
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
  return form;
}

interface Typed {
  name?: string;
  category?: string;
  uom?: string;
  reorder?: string;
}

async function fill(form: Locator, v: Typed): Promise<void> {
  if (v.name !== undefined) await form.getByLabel('Item name', { exact: true }).fill(v.name);
  if (v.category !== undefined) await form.getByLabel('Category', { exact: true }).fill(v.category);
  if (v.uom !== undefined) await form.getByLabel('Unit', { exact: true }).fill(v.uom);
  if (v.reorder !== undefined) await form.getByLabel('Reorder level', { exact: true }).fill(v.reorder);
}

async function typed(form: Locator): Promise<Required<Typed>> {
  return {
    name: await form.getByLabel('Item name', { exact: true }).inputValue(),
    category: await form.getByLabel('Category', { exact: true }).inputValue(),
    uom: await form.getByLabel('Unit', { exact: true }).inputValue(),
    reorder: await form.getByLabel('Reorder level', { exact: true }).inputValue(),
  };
}

test('T-INV-007 · Define an item: stored in micros, then offered in the pickers', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const name = nm('Cement OPC 53 grade', testId);
  const page = await asUser(userOf(t, 'proc'));
  const form = await openForm(page);
  await fill(form, { name, category: 'Civil', uom: 'bag', reorder: '20' });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText('Item defined.');
  const rows = await itemsNamed(t, name);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ name, category: 'Civil', uom: 'bag', reorder: '20000000' });
  // the Receive form is drawn only when an approved order line waits and a store is registered (J-05, CF-PO-16); its item picker is what is read
  await registerLocation(asApi(userOf(t, 'admin')), nm('Central store', testId));
  await orderLineFor(asApi(userOf(t, 'proc')), 1);
  await open(page, '/inventory?do=receive');
  const options = await formIn(page, 'receive').locator('#stockItemId option').allTextContents();
  expect(options).toContain(itemOption(name, 'bag'));
  await page.reload();
  expect(await formIn(page, 'receive').locator('#stockItemId option').allTextContents()).toContain(itemOption(name, 'bag'));
  await expectNotThrottled(page);
});

test('T-INV-008 · E1: no name or no unit', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const name = nm('Binding wire', testId);
  const page = await asUser(userOf(t, 'proc'));
  const form = await openForm(page);
  const before = await itemCount(t);
  // the browser refuses first: the unit is required
  await fill(form, { name });
  expect(await form.getByLabel('Unit', { exact: true }).evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  // then bypassed, the server action refuses
  await bypassRequired(form);
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'A name and a unit are required.');
  expect(await itemsNamed(t, name)).toEqual([]);
  // and without a name
  await fill(form, { name: '', uom: 'kg' });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'A name and a unit are required.');
  expect(await itemCount(t)).toBe(before);
  await expectNotThrottled(page);
});

test('T-INV-009 · E2: a reorder level that is not whole is refused by name', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const name = nm('Sand', testId);
  const page = await asUser(userOf(t, 'proc'));
  const form = await openForm(page);
  const before = await itemCount(t);
  await fill(form, { name, uom: 'cft', reorder: '12.5' });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'Reorder level: "12.5" has more precision than this field holds (0 decimal places)');
  await fill(form, { name, uom: 'cft', reorder: 'twenty' });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'Reorder level: "twenty" is not a number');
  expect(await itemsNamed(t, name)).toEqual([]);
  expect(await itemCount(t)).toBe(before);
  await expectNotThrottled(page);
});

test('T-INV-010 · E3: reorder 0 and a very large reorder are stored exactly; a duplicate name is refused', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const proc = asApi(userOf(t, 'proc'));
  const cement = nm('Cement OPC 53 grade', testId);
  await defineItem(proc, cement, 'bag', 20);
  const wire = nm('Binding wire', testId);
  const sand = nm('M-sand', testId);
  const page = await asUser(userOf(t, 'proc'));
  const form = await openForm(page);
  await fill(form, { name: wire, uom: 'kg', reorder: '0' });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText('Item defined.');
  await fill(form, { name: sand, uom: 'cft', reorder: '999999999999' });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText('Item defined.');
  await fill(form, { name: cement, uom: 'bag', reorder: '20' });
  await submit(page, form, BUTTON);
  await expectServerRefusal(form, `a stock item named ${cement} already exists`, 'CONFLICT');
  expect((await itemsNamed(t, wire)).map((r) => r.reorder)).toEqual(['0']);
  expect((await itemsNamed(t, sand)).map((r) => r.reorder)).toEqual(['999999999999000000']);
  expect(await itemsNamed(t, cement)).toHaveLength(1);
  await expectNotThrottled(page);
});

test('T-INV-011 · E3: an over-long name or unit crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(60_000);
  const t = await tenantOf();
  const page = await asUser(userOf(t, 'proc'));
  const long = padTo(`${nm('Long name', testId)} `, 201);
  const cases: Array<{ typed: Typed; field: string; name: string }> = [
    { typed: { name: long, uom: 'bag' }, field: 'Item name', name: long },
    { typed: { name: nm('Long unit', testId), uom: padTo('bag', 25) }, field: 'Unit', name: nm('Long unit', testId) },
  ];
  for (const c of cases) {
    const form = await openForm(page);
    await fill(form, c.typed);
    await submit(page, form, BUTTON, { crashes: true });
    await bugOnPage(page, 'CF-PRJ-12', {
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        expect(await page.getByText(ERROR_PAGE).count()).toBe(0);
        await expectFieldRefused(form, c.field);
      },
    });
    expect(await itemsNamed(t, c.name)).toEqual([]);
  }
});

test('T-INV-012 · E4: a zero-role login can define an item', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const viaUi = nm('Cement by zero via the page', testId);
  const viaApi = nm('Cement by zero via the API', testId);
  const page = await asUser(userOf(t, 'zero'));
  await open(page, '/inventory?do=define');
  const form = formIn(page, 'define');
  const drawn = (await form.count()) > 0;
  if (drawn) {
    await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
    await fill(form, { name: viaUi, uom: 'bag', reorder: '5' });
    await submit(page, form, BUTTON);
  }
  await expectApiNotThrottled();
  const res = await asApi(userOf(t, 'zero')).post<{ id?: string; code?: string; message?: string }>(`${STOCK}/items`, { name: viaApi, uom: 'bag' });
  await bug('RPT-B-1', {
    symptom: async () => {
      // a form drawn for a zero-role login is N-01's behaviour (T-INV-002): only while it is open must it be drawn
      if (isOpen('N-01')) expect(drawn, 'the form is drawn for a role without the permission').toBe(true);
      if (drawn) {
        await expect(successOf(form)).toHaveText('Item defined.');
        expect(await itemsNamed(t, viaUi)).toHaveLength(1);
      }
      expect(res.status).toBe(201);
      expect(await itemsNamed(t, viaApi)).toHaveLength(1);
    },
    fixed: async () => {
      await expectCannot(res, CANNOT.define, drawn ? form : null);
      expect(await itemsNamed(t, viaApi)).toEqual([]);
      expect(await itemsNamed(t, viaUi)).toEqual([]);
    },
  });
});

test('T-INV-013 · E5: the Define form with the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const name = nm('Unsaved item', testId);
  // the page as the plan opens it
  const dead = await asUser(userOf(t, 'proc'), 'web', { dead: true });
  await dead.goto('/inventory?do=define');
  await expectUnreachable(dead);
  // and the form itself, submitted while the API is down: a plain message, the page survives
  const page = await asUser(userOf(t, 'proc'));
  const form = await openForm(page);
  await rerouteActionsToDead(page, 'web');
  await fill(form, { name, uom: 'bag' });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'The API is not reachable. Nothing was saved.');
  await expect(form).toBeVisible();
  expect(await itemsNamed(t, name)).toEqual([]);
});

test('T-INV-014 · E7: a double click defines one item', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const name = nm('Binding wire', testId);
  const page = await asUser(userOf(t, 'proc'));
  const form = await openForm(page);
  await fill(form, { name, uom: 'kg', reorder: '10' });
  // the answer is held, so the pending state can be seen; the name is unique per tenant, so a second row could never
  // be written: the number of calls sent is what shows the double click was absorbed
  await holdActions(page);
  const posts = actionPosts(page);
  await form.getByRole('button', { name: BUTTON, exact: true }).dblclick();
  await expect(form.getByRole('button', { name: 'Defining…', exact: true })).toBeDisabled();
  await expect(form.getByRole('button', { name: BUTTON, exact: true })).toBeEnabled();
  expect(posts.count()).toBe(1);
  await expect(successOf(form)).toHaveText('Item defined.');
  await expect(form.locator('.notice')).toHaveCount(1);
  expect(await itemsNamed(t, name)).toHaveLength(1);
  await expectNotThrottled(page);
});

test('T-INV-015 · E8: a refused define keeps what was typed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const cement = nm('Cement OPC 53 grade', testId);
  await defineItem(asApi(userOf(t, 'proc')), cement, 'bag', 20);
  const page = await asUser(userOf(t, 'proc'));
  const form = await openForm(page);
  await fill(form, { name: cement, category: 'Civil', uom: 'bag' });
  await submit(page, form, BUTTON);
  await expectServerRefusal(form, `a stock item named ${cement} already exists`, 'CONFLICT');
  await bugOnPage(page, 'CF-PO-12', {
    symptom: async () => {
      expect(await typed(form)).toEqual({ name: '', category: '', uom: '', reorder: '' });
    },
    fixed: async () => {
      expect(await typed(form)).toEqual({ name: cement, category: 'Civil', uom: 'bag', reorder: '' });
    },
  });
  expect(await itemsNamed(t, cement)).toHaveLength(1);
});
