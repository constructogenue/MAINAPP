import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { formHydrated, elementHydrated } from '../support/hydration';
import { idemKey } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import { expectOutsideRole } from '../support/reach';
import { freshTenant } from '../support/tenants';
import {
  ERROR_PAGE,
  F_L23,
  F_L4,
  F_L5,
  L2,
  L3,
  L4,
  L5,
  PO,
  PROVISION,
  UNREACHABLE_TITLE,
  actor,
  expectApiNotThrottled,
  expectCrashPage,
  expectNotThrottled,
  listedNumbers,
  makeProject,
  makeVendor,
  open,
  ownTenantOnce,
  poCountVendor,
  poLinesDb,
  poRow,
  raise,
  userOf,
  vendorOption,
  type VendorRef,
  type WireLine,
  asApi,
} from './_helpers';

/**
 * T-PO-035…055: the new-order form (`purchase-orders/forms.tsx`, `actions.ts`).
 *
 * Every action in `actions.ts` crashed until 2026-10-26 (CF-NEW-02: the file
 * exported a constant from a `'use server'` module; fixed). Rows with
 * `bug:CF-NEW-02` asserted the crash page while it was open, and the downstream
 * symptom the plan names after it once it closed (`isOpen`). A row that lists
 * both IDs has three states: crash, then the downstream symptom, then fixed.
 * With CF-NEW-02 fixed, the downstream symptoms are what runs, observed on
 * review mode.
 *
 * The form's "Price it" never draws `priced.ok` ("Priced by the server."): only
 * `created.ok` is rendered (`forms.tsx`). The plan's fixed branch for T-PO-038
 * names that text; this suite asserts the totals panel, which is the part the
 * form can draw.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('order-form', ['admin', 'proc', 'finance', 'manager', 'sales', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

interface Typed {
  description: string;
  hsn?: string;
  qty?: string;
  rate?: string;
  gst?: string;
}

const T_L2: Typed = { description: L2.description, hsn: '8415', qty: '2', rate: '1000.00', gst: '18' };
const T_L3: Typed = { description: L3.description, hsn: '4412', qty: '40', rate: '2850.00', gst: '18' };
const T_L4: Typed = { description: L4.description, hsn: '6809', qty: '12.375', rate: '450.50', gst: '18' };

const form = (page: Page): Locator => page.locator('#raise-order form');
const createButton = (page: Page): Locator => form(page).getByRole('button', { name: 'Create a draft order' });
const priceButton = (page: Page): Locator => form(page).getByRole('button', { name: 'Price it' });
const refusal = (page: Page): Locator => form(page).locator('.notice.refused p');
const success = (page: Page): Locator => form(page).locator('.notice:not(.refused) p');
const panel = (page: Page): Locator => form(page).locator('.panel');
const lineInput = (page: Page, n: number, what: 'description' | 'HSN or SAC' | 'quantity' | 'unit rate' | 'GST rate'): Locator =>
  form(page).getByLabel(`Line ${String(n)} ${what}`, { exact: true });

async function openForm(page: Page, path = '/purchase-orders?new=1'): Promise<void> {
  await open(page, path);
  await expect(form(page)).toBeVisible();
  await formHydrated(createButton(page));
}

async function fillLine(page: Page, n: number, v: Typed): Promise<void> {
  await lineInput(page, n, 'description').fill(v.description);
  if (v.hsn !== undefined) await lineInput(page, n, 'HSN or SAC').fill(v.hsn);
  if (v.qty !== undefined) await lineInput(page, n, 'quantity').fill(v.qty);
  if (v.rate !== undefined) await lineInput(page, n, 'unit rate').fill(v.rate);
  if (v.gst !== undefined) await lineInput(page, n, 'GST rate').fill(v.gst);
}

async function addLine(page: Page): Promise<void> {
  await form(page).getByRole('button', { name: 'Add a line' }).click();
}

async function chooseVendor(page: Page, v: VendorRef): Promise<void> {
  await form(page).locator('select[name="vendorId"]').selectOption({ label: vendorOption(v) });
}

/** Click a submit button and wait for the server action's answer. */
async function press(page: Page, button: Locator, how: 'click' | 'dblclick' = 'click'): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  if (how === 'click') await button.click();
  else await button.dblclick();
  await answered;
}

async function vendorOrders(vendorId: string): Promise<string[]> {
  const t = await tenantOf();
  return (await db.many(`SELECT id::text AS id FROM procurement.purchase_orders WHERE tenant_id = $1 AND vendor_id = $2 ORDER BY created_at`, [t.id, vendorId])).map((r) => String(r['id']));
}

test('T-PO-035 · Raise form renders: vendor list, optional project and number, one line', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const has = await makeVendor(t, testId, 'Himanil Air Systems Private Limited', { key: 'has' });
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators', { key: 'sfb' });
  const krl = await makeVendor(t, testId, 'Kishore Roadlines', { key: 'krl', inactive: true });
  await raise(asApi(userOf(t, 'proc')), { vendorId: sfb.id, lines: [L2] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/purchase-orders');
  await page.locator('main header.pgh').getByRole('link', { name: 'Raise an order' }).click();
  await expect(page).toHaveURL(/\/purchase-orders\?new=1#raise-order$/);
  await expect(form(page)).toBeVisible();
  const vendors = await form(page).locator('select[name="vendorId"] option').allTextContents();
  expect(vendors[0]).toBe('Choose…');
  expect(vendors).toContain(vendorOption(has));
  expect(vendors).toContain(vendorOption(sfb));
  expect(vendors).not.toContain(vendorOption(krl));
  const projects = await form(page).locator('select[name="projectId"] option').allTextContents();
  expect(projects[0]).toBe('—');
  await expect(form(page).getByLabel('Project (optional)')).toBeVisible();
  await expect(form(page).getByLabel('Order number (optional)')).toHaveValue('');
  await expect(form(page).locator('tbody tr')).toHaveCount(1);
  await expect(lineInput(page, 1, 'description')).toHaveValue('');
  await expect(lineInput(page, 1, 'HSN or SAC')).toHaveValue('');
  await expect(lineInput(page, 1, 'quantity')).toHaveValue('1');
  await expect(lineInput(page, 1, 'unit rate')).toHaveValue('');
  await expect(lineInput(page, 1, 'unit rate')).toHaveAttribute('placeholder', '0.00');
  await expect(lineInput(page, 1, 'GST rate')).toHaveValue('18');
  await expect(priceButton(page)).toBeVisible();
  await expect(createButton(page)).toBeVisible();
});

test('T-PO-036 · With no active vendor, the form is replaced by a pointer to Vendors', async ({ asUser }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc']);
  const page = await asUser(userOf(t, 'proc'));
  await open(page, '/purchase-orders?new=1');
  const section = page.locator('#raise-order');
  await expect(section).toContainText('No active vendor is registered.');
  await expect(section.getByRole('link', { name: 'Register one first.' })).toHaveAttribute('href', '/vendors');
  await expect(form(page)).toHaveCount(0);
});

test('T-PO-037 · Add a line and Remove the last line change only the rows', async ({ asUser, testId }) => {
  const t = await tenantOf();
  await makeVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  await openForm(page);
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST') posts.push(r.url());
  });
  await expect(form(page).getByRole('button', { name: 'Remove the last line' })).toHaveCount(0);
  await fillLine(page, 1, T_L2);
  await addLine(page);
  await addLine(page);
  await expect(form(page).locator('tbody tr')).toHaveCount(3);
  await form(page).getByRole('button', { name: 'Remove the last line' }).click();
  await expect(form(page).locator('tbody tr')).toHaveCount(2);
  await expect(lineInput(page, 1, 'description')).toHaveValue(L2.description);
  await expect(lineInput(page, 1, 'unit rate')).toHaveValue('1000.00');
  expect(posts).toEqual([]);
});

/** The form filled for the plan's usual order: SFB, L2 and L3. */
async function typeL23(page: Page, v: VendorRef): Promise<void> {
  await chooseVendor(page, v);
  await fillLine(page, 1, T_L2);
  await addLine(page);
  await fillLine(page, 2, T_L3);
}

test('T-PO-038 · Price it shows the server\'s totals and saves nothing', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  await openForm(page);
  await typeL23(page, sfb);
  await press(page, priceButton(page));
  await expectNotThrottled(page);
  await bug('CF-NEW-02', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(panel(page).locator('h2')).toHaveText('Server-computed totals');
      await expect(panel(page).locator('dl.kv dd')).toHaveText(['₹1,16,000.00', '₹20,880.00', '₹1,36,880.00']);
    },
  });
  expect(await poCountVendor(t, sfb.id)).toBe(0);
});

test('T-PO-039 · Price it keeps the vendor and every typed line', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  await openForm(page);
  await typeL23(page, sfb);
  await press(page, priceButton(page));
  await expectNotThrottled(page);
  await bug(['CF-NEW-02', 'CF-PO-05'], {
    symptom: async () => {
      if (isOpen('CF-NEW-02')) {
        await expectCrashPage(page);
        return;
      }
      await expect(form(page).locator('select[name="vendorId"]')).toHaveValue('');
      await expect(lineInput(page, 1, 'description')).toHaveValue('');
      await expect(lineInput(page, 1, 'quantity')).toHaveValue('1');
      await expect(lineInput(page, 1, 'GST rate')).toHaveValue('18');
    },
    fixed: async () => {
      await expect(form(page).locator('select[name="vendorId"]')).toHaveValue(sfb.id);
      await expect(lineInput(page, 1, 'description')).toHaveValue(L2.description);
      await expect(lineInput(page, 2, 'description')).toHaveValue(L3.description);
    },
  });
});

test('T-PO-040 · Create a draft order writes the lines and server totals', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  await openForm(page);
  await typeL23(page, sfb);
  await form(page).locator('select[name="projectId"]').selectOption({ label: `${prj.code} — ${prj.name}` });
  await press(page, createButton(page));
  await expectNotThrottled(page);
  await bug('CF-NEW-02', {
    symptom: async () => {
      await expectCrashPage(page);
      expect(await vendorOrders(sfb.id)).toEqual([]);
    },
    fixed: async () => {
      const ids = await vendorOrders(sfb.id);
      expect(ids).toHaveLength(1);
      const row = await poRow(t, ids[0] ?? '');
      await expect(success(page)).toHaveText(`${row.number} created as a draft.`);
      await expect(panel(page).locator('dl.kv dd')).toHaveText(['₹1,16,000.00', '₹20,880.00', '₹1,36,880.00']);
      expect(row).toMatchObject({ state: 'draft', taxable: F_L23.taxable, gst: F_L23.gst, gross: F_L23.gross, projectId: prj.id });
      expect(row.createdBy).toBe(String(await db.value(`SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [t.id, userOf(t, 'proc')])));
      const lines = await poLinesDb(t, row.id);
      expect(lines.map((l) => [l['quantity_micros'], l['unit_rate'], l['gst_rate_bp']])).toEqual([
        ['2000000', '100000', 1800],
        ['40000000', '285000', 1800],
      ]);
      await open(page, `/purchase-orders?q=${row.number}`);
      expect(await listedNumbers(page)).toEqual([row.number]);
    },
  });
});

test('T-PO-041 · Price it, then Create: the create is refused for a missing vendor', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  await openForm(page);
  await typeL23(page, sfb);
  await press(page, priceButton(page));
  await expectNotThrottled(page);
  await bug(['CF-NEW-02', 'CF-PO-05'], {
    symptom: async () => {
      if (isOpen('CF-NEW-02')) {
        await expectCrashPage(page);
        return;
      }
      // Price it resets the vendor to "Choose…" (CF-PO-05) and the select is `required` (forms.tsx:47), so the browser
      // stops the Create before any server call: the server's "Choose a vendor." (actions.ts) is never reached
      await formHydrated(createButton(page));
      const posts: string[] = [];
      page.on('request', (r) => {
        if (r.method() === 'POST') posts.push(r.url());
      });
      await createButton(page).click();
      expect(await form(page).locator('select[name="vendorId"]').evaluate((el) => (el as HTMLSelectElement).validity.valueMissing)).toBe(true);
      expect(posts).toEqual([]);
      expect(await vendorOrders(sfb.id)).toEqual([]);
    },
    fixed: async () => {
      await expect(form(page).locator('select[name="vendorId"]')).toHaveValue(sfb.id);
      await press(page, createButton(page));
      expect(await vendorOrders(sfb.id)).toHaveLength(1);
    },
  });
});

test('T-PO-042 · The totals panel sticks to the last created order', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  await openForm(page);
  await typeL23(page, sfb);
  await press(page, createButton(page));
  await expectNotThrottled(page);
  // after the create the form is reset (CF-PO-05) and its vendor select is `required`: choose the vendor again, type L4 only, Price it
  const priceL4 = async (): Promise<void> => {
    await chooseVendor(page, sfb);
    await fillLine(page, 1, T_L4);
    while ((await form(page).locator('tbody tr').count()) > 1) await form(page).getByRole('button', { name: 'Remove the last line' }).click();
    await press(page, priceButton(page));
  };
  await bug(['CF-NEW-02', 'CF-PO-05', 'CF-PO-06'], {
    symptom: async () => {
      if (isOpen('CF-NEW-02')) {
        await expectCrashPage(page);
        return;
      }
      // observed: the create answers with its notice and totals, then the form is reset (vendor and lines emptied)
      await expect(form(page).locator('select[name="vendorId"]')).toHaveValue('');
      await expect(lineInput(page, 1, 'description')).toHaveValue('');
      await priceL4();
      await expect(panel(page).locator('dl.kv dd')).toHaveText(['₹1,16,000.00', '₹20,880.00', '₹1,36,880.00']);
    },
    fixed: async () => {
      // the create is answered, then the form is emptied for the next order (`useResetAfterSaving`, CF-PO-05: what was typed is
      // kept until it saved, and not after). The emptying is an effect after the answer is drawn, so it is waited for, notice
      // first: L4 typed before it lands is wiped by it, and "Price it" then stops at the empty vendor without sending anything
      await expect(success(page)).toHaveText(/^PO-\d+ created as a draft\.$/);
      await expect(form(page).locator('select[name="vendorId"]')).toHaveValue('');
      await expect(lineInput(page, 1, 'description')).toHaveValue('');
      await priceL4();
      await expect(panel(page).locator('dl.kv dd')).toHaveText(['₹5,574.94', '₹1,003.49', '₹6,578.43']);
    },
  });
});

test('T-PO-043 · An order raised inside a project is created with no project', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  await openForm(page, `/projects/${prj.id}/orders?new=1`);
  const select = form(page).locator('select[name="projectId"]');
  const preselected = await select.inputValue();
  await chooseVendor(page, sfb);
  await fillLine(page, 1, T_L2);
  await press(page, createButton(page));
  await expectNotThrottled(page);
  await bug(['CF-NEW-02', 'CF-PO-13'], {
    symptom: async () => {
      expect(preselected).toBe('');
      if (isOpen('CF-NEW-02')) {
        await expectCrashPage(page);
        return;
      }
      // after CF-NEW-02 the order is created, and it belongs to no project
      const ids = await vendorOrders(sfb.id);
      expect(ids).toHaveLength(1);
      expect((await poRow(t, ids[0] ?? '')).projectId).toBeNull();
    },
    fixed: async () => {
      expect(preselected).toBe(prj.id);
      const ids = await vendorOrders(sfb.id);
      expect(ids).toHaveLength(1);
      expect((await poRow(t, ids[0] ?? '')).projectId).toBe(prj.id);
      await open(page, `/projects/${prj.id}/orders`);
      expect(await listedNumbers(page)).toEqual([(await poRow(t, ids[0] ?? '')).number]);
    },
  });
});

test('T-PO-044 · E1: no vendor, or no line with a description, is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = actor(t, 'proc', testId);
  const page = await asUser(userOf(t, 'proc'));
  await openForm(page);
  await fillLine(page, 1, T_L2);
  // the browser's own `required` stops a submit with no vendor: no server call
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST') posts.push(r.url());
  });
  await createButton(page).click();
  expect(await form(page).locator('select[name="vendorId"]').evaluate((el) => (el as HTMLSelectElement).validity.valueMissing)).toBe(true);
  expect(posts).toEqual([]);
  // with the attribute bypassed the server action is what answers
  await elementHydrated(form(page).locator('select[name="vendorId"]'));
  await form(page).locator('select[name="vendorId"]').evaluate((el) => el.removeAttribute('required'));
  await press(page, createButton(page));
  await expectNotThrottled(page);
  await bug('CF-NEW-02', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(refusal(page)).toHaveText('Choose a vendor.');
      await chooseVendor(page, sfb);
      await lineInput(page, 1, 'description').fill('');
      await press(page, createButton(page));
      await expect(refusal(page)).toHaveText('Add at least one line.');
    },
  });
  const missingVendor = await proc.post(PO, { lines: [L2] });
  expect(missingVendor.status).toBe(400);
  expect(missingVendor.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
  const noLines = await proc.post(PO, { vendorId: sfb.id, lines: [] });
  expect(noLines.status).toBe(400);
  expect(noLines.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
  expect(await vendorOrders(sfb.id)).toEqual([]);
});

test('T-PO-045 · E2: a rate or quantity that is not a number names its line', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  const cases: Array<[Partial<Typed>, string]> = [
    [{ rate: 'abc' }, 'Line 1 rate: "abc" is not a number. Type the amount in figures, for example 2,50,000.00'],
    [{ qty: 'two' }, 'Line 1 quantity: "two" is not a number. Type the quantity in figures, for example 12.5'],
    [{ gst: 'eighteen' }, 'Line 1 GST rate: "eighteen" is not a number'],
  ];
  for (const [bad, message] of cases) {
    await openForm(page);
    await chooseVendor(page, sfb);
    await fillLine(page, 1, { ...T_L2, ...bad });
    await press(page, priceButton(page));
    await expectNotThrottled(page);
    await bug('CF-NEW-02', {
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        await expect(refusal(page)).toHaveText(message);
      },
    });
  }
  expect(await vendorOrders(sfb.id)).toEqual([]);
});

test('T-PO-046 · E2: a decimal comma in a rate multiplies it silently', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  await openForm(page);
  await chooseVendor(page, sfb);
  await fillLine(page, 1, { ...T_L2, rate: '1000,50' });
  await press(page, createButton(page));
  await expectNotThrottled(page);
  await bug(['CF-NEW-02', 'D-01'], {
    symptom: async () => {
      if (isOpen('CF-NEW-02')) {
        await expectCrashPage(page);
        return;
      }
      const ids = await vendorOrders(sfb.id);
      expect(ids).toHaveLength(1);
      expect((await poLinesDb(t, ids[0] ?? ''))[0]?.['unit_rate']).toBe('10005000');
    },
    fixed: async () => {
      await expect(refusal(page)).toContainText('use a point for decimals');
      expect(await vendorOrders(sfb.id)).toEqual([]);
    },
  });
});

test('T-PO-047 · E2: "Rs. 1,000/-" and "18%" are refused without saying what is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  await openForm(page);
  await chooseVendor(page, sfb);
  await fillLine(page, 1, { ...T_L2, qty: '1', rate: 'Rs. 1,000/-', gst: '18%' });
  await press(page, priceButton(page));
  await expectNotThrottled(page);
  await bug(['CF-NEW-02', 'D-04'], {
    symptom: async () => {
      if (isOpen('CF-NEW-02')) {
        await expectCrashPage(page);
        return;
      }
      await expect(refusal(page)).toHaveText('Line 1 rate: "Rs. 1,000/-" is not a number');
    },
    fixed: async () => {
      // D-04 took the first of the two fixes the plan allowed: the typed form is accepted (₹1,000.00 and 1800 bp), packages/money/src/input.ts
      await expect(panel(page).locator('dl.kv dd')).toHaveText(['₹1,000.00', '₹180.00', '₹1,180.00']);
    },
  });
});

test('T-PO-048 · E3: exactness at the edges: half-paise, micros, and a very large quantity', async ({ testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const big: WireLine = { description: 'Structural steel, Fe500D', hsnSac: '7214', quantityWhole: 1_000_000, quantityMillionths: 0, unitRate: '999999999', gstRate: 0 };
  for (const [name, line, f] of [
    ['L5', L5, F_L5],
    ['L4', L4, F_L4],
    ['large', big, { taxable: '999999999000000', gst: '0', gross: '999999999000000' }],
  ] as const) {
    const priced = expectStatus(await proc.post<Record<string, string>>(`${PO}/price`, { vendorId: sfb.id, lines: [line] }), 200, `price ${name}`);
    expect(priced, name).toEqual(f);
    const before = await poCountVendor(t, sfb.id);
    const created = expectStatus(await proc.post<Record<string, string>>(PO, { vendorId: sfb.id, lines: [line] }), 201, `create ${name}`);
    expect({ taxable: created['taxable'], gst: created['gst'], gross: created['gross'] }, name).toEqual(f);
    expect(await poCountVendor(t, sfb.id)).toBe(before + 1);
    const row = await poRow(t, String(created['id']));
    expect({ taxable: row.taxable, gst: row.gst, gross: row.gross }, name).toEqual(f);
    if (name === 'large') expect((await poLinesDb(t, row.id))[0]?.['quantity_micros']).toBe('1000000000000');
  }
});

test('T-PO-049 · E3: limits refused: 7 decimals, over 1,000,000 bp, 501 characters, 501 lines', async ({ testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const withLine = (patch: Partial<WireLine>): WireLine[] => [{ ...L2, ...patch }];
  const many = (n: number): WireLine[] => Array.from({ length: n }, (_, i) => ({ ...L2, description: `${L2.description} ${String(i + 1)}` }));
  const cases: Array<[string, WireLine[], boolean]> = [
    ['quantity millionths 999999', withLine({ quantityMillionths: 999_999 }), true],
    ['quantity millionths 1000000', withLine({ quantityMillionths: 1_000_000 }), false],
    ['GST 1000000 bp', withLine({ gstRate: 1_000_000 }), true],
    ['GST 1000001 bp', withLine({ gstRate: 1_000_001 }), false],
    ['500 characters', withLine({ description: 'x'.repeat(500) }), true],
    ['501 characters', withLine({ description: 'x'.repeat(501) }), false],
    ['500 lines', many(500), true],
    ['501 lines', many(501), false],
  ];
  let expected = 0;
  for (const [name, lines, ok] of cases) {
    const res = await proc.post(PO, { vendorId: sfb.id, lines });
    if (ok) {
      expect(res.status, name).toBe(201);
      expected += 1;
    } else {
      expect(res.status, name).toBe(400);
      expect(res.body, name).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
    }
    expect(await poCountVendor(t, sfb.id), name).toBe(expected);
  }
});

test('T-PO-050 · E3: over-limit values typed in the form crash the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  for (const [bad, field] of [
    [{ gst: '10001' }, /GST/i],
    [{ description: 'x'.repeat(501) }, /description/i],
  ] as const) {
    await openForm(page);
    await chooseVendor(page, sfb);
    await fillLine(page, 1, { ...T_L2, ...bad });
    await press(page, priceButton(page));
    await expectNotThrottled(page);
    await bug(['CF-NEW-02', 'CF-PRJ-12'], {
      // while either is open the page is replaced by Next's error page: the action throws
      // (NEW-02) or the contract client throws before sending (PRJ-12)
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        await expect(refusal(page)).toContainText(field);
        await expect(page.getByText(ERROR_PAGE)).toHaveCount(0);
      },
    });
  }
  expect(await vendorOrders(sfb.id)).toEqual([]);
});

test('T-PO-051 · E3: a negative unit rate, or a quantity whose micros overflow bigint, is refused and writes nothing', { tag: ['@bug'] }, async ({ testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const attempt = (patch: Partial<WireLine>) =>
    proc.post<{ code: string; message: string; details?: Array<{ path: string; reason: string }> }>(PO, { vendorId: sfb.id, lines: [{ ...L2, ...patch }] });
  // a negative rate is refused, and nothing is written; only the database CHECK refuses it, so the
  // refusal names no field (CF-RG-56: `paiseWire` admits a sign, and a 23514 maps to a bare 400)
  const negative = await attempt({ unitRate: '-100000' });
  expect(negative.status, negative.text).toBe(400);
  expect(negative.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
  await bug('CF-RG-56', {
    symptom: async () => {
      expect(negative.body.details).toBeUndefined();
    },
    fixed: async () => {
      expect(negative.body.details?.map((d) => d.path)).toEqual(['lines.0.unitRate']);
    },
  });
  expect(await poCountVendor(t, sfb.id)).toBe(0);
  // a quantity whose micros overflow bigint is not refused: it is a 500 (S-23 confirmed)
  const overflow = await attempt({ quantityWhole: 999_999_999_999_999 });
  await bug('CF-RG-28', {
    symptom: async () => {
      expect(overflow.status).toBe(500);
      expect(overflow.body).toMatchObject({ code: 'INTERNAL', message: 'Something went wrong on our side.' });
    },
    fixed: async () => {
      expect(overflow.status).toBe(400);
      // refused by the contract, so it names the field (the message is the contract refusal's constant)
      expect(overflow.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
      expect(overflow.body.details?.map((d) => d.path)).toEqual(['lines.0.quantityWhole']);
    },
  });
  expect(await poCountVendor(t, sfb.id)).toBe(0);
});

test('T-PO-052 · E4: a role without create_po is not offered the form, and the API accepts anyway', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  for (const role of ['sales', 'finance', 'zero'] as const) {
    const page = await asUser(userOf(t, role));
    await open(page, '/purchase-orders?new=1');
    const list = page.locator('main table[aria-label="Orders"], main .empty').first();
    if (role === 'finance') {
      await expect(list, role).toBeVisible();
    } else {
      // sales and zero do not reach Orders: the screen was open to them until N-01's fix
      await bug('N-01', {
        symptom: async () => {
          await expect(list, role).toBeVisible();
        },
        fixed: async () => {
          await expectOutsideRole(page, 'Not here', role);
        },
      });
    }
    await expect(page.locator('main').getByRole('link', { name: 'Raise an order' }), role).toHaveCount(0);
    await expect(form(page), role).toHaveCount(0);
    await expectNotThrottled(page);
    const res = await actor(t, role, `${testId}${role}`).post<{ id?: string; code?: string; message?: string }>(PO, { vendorId: sfb.id, lines: [L2] });
    const before = await poCountVendor(t, sfb.id);
    await bug('RPT-B-1', {
      symptom: async () => {
        expect(res.status, role).toBe(201);
        expect(await poRow(t, res.body.id ?? '')).toMatchObject({ state: 'draft' });
      },
      fixed: async () => {
        expect(res.status, role).toBe(403);
        expect(res.body.code, role).toBe('FORBIDDEN');
        // RPT-B-1's fix names its words, the server's refusal sentence (`authorize.ts`), the same for the Orders module
        // (sales, zero) and `create_po` (finance)
        expect(res.body.message, role).toBe('You cannot raise purchase orders.');
        expect(before, role).toBe(0);
      },
    });
  }
});

test('T-PO-053 · E5: the form\'s page with the API down', async ({ asUser }) => {
  const t = await tenantOf();
  const page = await asUser(userOf(t, 'proc'), 'web', { dead: true });
  await page.goto('/purchase-orders?new=1');
  await expect(page.locator('main .empty b.es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(page.locator('#raise-order')).toHaveCount(0);
  await expect(page.getByText(ERROR_PAGE)).toHaveCount(0);
});

test('T-PO-054 · E7: a double click raises one order', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  await openForm(page);
  await typeL23(page, sfb);
  await press(page, createButton(page), 'dblclick');
  await expectNotThrottled(page);
  await bug('CF-NEW-02', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(success(page)).toHaveCount(1);
      expect(await vendorOrders(sfb.id)).toHaveLength(1);
    },
  });
  // the API: a replay under the same key answers the same order
  const proc = actor(t, 'proc', testId);
  const key = idemKey(testId);
  const sfb2 = await makeVendor(t, testId, 'Sahyadri Fabricators', { key: 'two' });
  const a = expectStatus(await proc.post<{ id: string }>(PO, { vendorId: sfb2.id, lines: [L2] }, { idempotencyKey: key }), 201, 'first create');
  const b = await proc.post<{ id: string }>(PO, { vendorId: sfb2.id, lines: [L2] }, { idempotencyKey: key });
  expect(b.status).toBe(201);
  expect(b.body.id).toBe(a.id);
  expect(await vendorOrders(sfb2.id)).toEqual([a.id]);
});

// what the form draws for the refusal: the message, then the code and request ("request unknown" is CF-RG-48)
const duplicate = (): string | RegExp =>
  isOpen('CF-RG-48')
    ? 'a purchase order numbered PO-HNJ-001 already exists (CONFLICT, request unknown)'
    : /^a purchase order numbered PO-HNJ-001 already exists \(CONFLICT, request [0-9a-f-]{36}\)$/;

test('T-PO-055 · E8: a refused create keeps the vendor and the lines', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators');
  await raise(asApi(userOf(t, 'proc')), { vendorId: sfb.id, number: 'PO-HNJ-001', lines: [L2] });
  const page = await asUser(userOf(t, 'proc'));
  await openForm(page);
  await form(page).getByLabel('Order number (optional)').fill('PO-HNJ-001');
  await typeL23(page, sfb);
  await press(page, createButton(page));
  await expectNotThrottled(page);
  await bug(['CF-NEW-02', 'CF-PO-05', 'CF-PO-12'], {
    symptom: async () => {
      if (isOpen('CF-NEW-02')) {
        await expectCrashPage(page);
        return;
      }
      await expect(refusal(page)).toHaveText(duplicate());
      await expect(form(page).locator('select[name="vendorId"]')).toHaveValue('');
      await expect(lineInput(page, 1, 'description')).toHaveValue('');
    },
    fixed: async () => {
      await expect(refusal(page)).toHaveText(duplicate());
      await expect(form(page).locator('select[name="vendorId"]')).toHaveValue(sfb.id);
      await expect(lineInput(page, 1, 'description')).toHaveValue(L2.description);
      await expect(lineInput(page, 2, 'description')).toHaveValue(L3.description);
    },
  });
  expect(await vendorOrders(sfb.id)).toHaveLength(1);
});
