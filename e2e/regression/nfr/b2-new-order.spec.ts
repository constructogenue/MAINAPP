import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { isOpen } from '../support/known-bugs';
import { PROVISION, makeProject, makeVendor, open, ownTenantOnce, vendorOption, type VendorRef } from '../orders/_helpers';
import {
  expectAccepted,
  expectDecimalComma,
  expectKept as expectAttemptKept,
  expectNegativeRefused,
  expectNotThrottled,
  expectPrecisionRefused,
  expectThreeDecimals,
  expectUnitWords,
  pressAndSee,
  userOf,
  type Attempt,
  type Seen,
  type Surface,
  type Tenant,
} from './_helpers-b2';

/**
 * T-NFR-187 to -196: the new-order form's line Quantity and Unit rate (`purchase-orders/forms.tsx`), as `manager`, who holds `create_po` and the `projects` module the form reads (`purchase-orders/list.tsx:104`);
 * `proc` lacks `projects`, and `director` lacks `create_po` (brief item 27); `admin` holds it since N-05, but the rows
 * keep running as `manager`, who holds both.
 *
 * CF-NEW-02 (every staff order action crashed) is fixed: these rows' plan status named it, so what runs is the plan's
 * fixed assertions plus the other open IDs that bear on the same answer (rule 24):
 * - a refusal that wipes the form is CF-PO-05 / CF-PO-12 (the typed value is gone after a refusal while either is open);
 * - a negative rate is refused only by a database CHECK, so the form names no field (CF-RG-56).
 */

/**
 * Tenant: the form's vendor list is the first 200 of the firm's vendors, and the module's pooled tenant gains vendors
 * from every part and every run, so a vendor made here can fall outside it. These rows run in a tenant of the worker's own.
 */
const tenantOf = ownTenantOnce('b2-order', ['admin', 'manager']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  // a project the manager is on: it reaches only those, and raises its orders on them (ADR-0018)
  // a second worker after a failure comes here again on the same tenant, so the code is its own
  await makeProject(await tenantOf(), `b2-order-${String(Date.now())}`);
});

const form = (page: Page): Locator => page.locator('#raise-order form');
const createButton = (page: Page): Locator => form(page).getByRole('button', { name: 'Create a draft order' });
const line = (page: Page, what: 'description' | 'HSN or SAC' | 'quantity' | 'unit rate' | 'GST rate'): Locator =>
  form(page).getByLabel(`Line 1 ${what}`, { exact: true });

const wiped = (): boolean => isOpen('CF-PO-05') || isOpen('CF-PO-12');

interface Raised {
  readonly seen: Seen;
  readonly page: Page;
  readonly description: string;
}

/** One submit: a page load of its own, vendor chosen, one line typed, Create pressed. */
async function raise(page: Page, vendor: VendorRef, description: string, qty: string, rate: string): Promise<Raised> {
  await open(page, '/purchase-orders?new=1');
  await expect(form(page)).toBeVisible();
  await form(page).locator('select[name="projectId"]').selectOption({ index: 1 });
  await formHydrated(createButton(page));
  await form(page).locator('select[name="vendorId"]').selectOption({ label: vendorOption(vendor) });
  await line(page, 'description').fill(description);
  await line(page, 'HSN or SAC').fill('8415');
  await line(page, 'quantity').fill(qty);
  await line(page, 'unit rate').fill(rate);
  const seen = await pressAndSee(page, form(page), createButton(page));
  return { seen, page, description };
}

interface Stored {
  readonly description: string;
  readonly qty: string;
  readonly rate: string;
  readonly orderId: string;
  readonly number: string;
}

/** The lines the vendor's orders hold: this tenant, this vendor, in the order they were made. */
async function stored(tenant: Tenant, vendor: VendorRef): Promise<Stored[]> {
  const rows = await db.many(
    `SELECT l.description, l.quantity_micros::text AS qty, l.unit_rate::text AS rate, o.id::text AS order_id, o.number
       FROM procurement.purchase_order_lines l
       JOIN procurement.purchase_orders o ON o.id = l.purchase_order_id AND o.tenant_id = l.tenant_id
      WHERE l.tenant_id = $1 AND o.vendor_id = $2 ORDER BY o.created_at, l.line_no`,
    [tenant.id, vendor.id],
  );
  return rows.map((r) => ({ description: String(r['description']), qty: String(r['qty']), rate: String(r['rate']), orderId: String(r['order_id']), number: String(r['number']) }));
}

/** After a reload the order page draws the line's quantity and rate. */
async function shownBack(page: Page, s: Stored): Promise<{ qty: string; rate: string }> {
  await open(page, `/purchase-orders/${s.orderId}`);
  const row = page.locator('table tbody tr').filter({ hasText: s.description });
  await expect(row).toHaveCount(1);
  return { qty: ((await row.locator('td').nth(2).textContent()) ?? '').trim(), rate: ((await row.locator('td').nth(3).textContent()) ?? '').trim() };
}

async function setup(tenant: Tenant, testId: string): Promise<VendorRef> {
  return makeVendor(tenant, testId, 'Sahyadri Fabricators');
}

/** The refusal sentence the form drew, with the field it names; nothing was written. */
async function expectRefusedAs(r: Raised, tenant: Tenant, vendor: VendorRef, message: string): Promise<void> {
  await expectNotThrottled(r.page);
  expect(r.seen.crashed, 'the page did not crash').toBe(false);
  expect(r.seen.success).toBeNull();
  expect(r.seen.refusal).toBe(message);
  expect(await stored(tenant, vendor)).toEqual([]);
}

/** After a refusal the typed value is kept, or wiped back to the field's default while the form-wipe bugs are open. */
async function expectKept(r: Raised, what: 'quantity' | 'unit rate', typed: string, wipedTo: string): Promise<void> {
  const field = line(r.page, what);
  if (wiped()) await expect(field).toHaveValue(wipedTo);
  else await expect(field).toHaveValue(typed);
}

const QTY_ACCEPTED = [
  ['1,000', '1000000000', '1,000'],
  [' 12.5 ', '12500000', '12.5'],
  ['0.125', '125000', '0.125'],
] as const;

const RATE_ACCEPTED = [
  ['1,00,000', '10000000', '₹1,00,000.00'],
  ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
  [' 1000 ', '100000', '₹1,000.00'],
] as const;

/** A line field of the form as a group of rows reads it: one submit per value, one order per accepted value. */
function lineSurface(tenant: Tenant, page: Page, vendor: VendorRef, testId: string, which: 'qty' | 'rate'): Surface {
  const label = which === 'qty' ? 'Line 1 quantity' : 'Line 1 rate';
  return {
    label,
    success: /^\S+ created as a draft\.$/,
    async attempt(typed, n): Promise<Attempt> {
      const before = (await stored(tenant, vendor)).length;
      const r = await raise(page, vendor, `Rolled steel ${String(n)} ${testId}`, which === 'qty' ? typed : '1', which === 'rate' ? typed : '1000');
      await expectNotThrottled(page);
      const rows = await stored(tenant, vendor);
      const input = line(page, which === 'qty' ? 'quantity' : 'unit rate');
      return {
        typed,
        seen: r.seen,
        stored: rows.length > before ? (rows.at(-1)?.[which] ?? null) : null,
        kept: r.seen.crashed || (await input.count()) === 0 ? null : await input.inputValue(),
      };
    },
    async shown(n) {
      const row = (await stored(tenant, vendor))[n - 1];
      if (row === undefined) throw new Error(`no order ${String(n)}`);
      return (await shownBack(page, row))[which];
    },
  };
}

const manager = (tenant: Tenant): string => userOf(tenant, 'manager');

test('T-NFR-187 · New order › Line quantity: accepted forms', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(manager(tenant));
  await expectAccepted(lineSurface(tenant, page, await setup(tenant, testId), testId, 'qty'), QTY_ACCEPTED);
});

test('T-NFR-188 · New order › Line quantity: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(manager(tenant));
  await expectDecimalComma(lineSurface(tenant, page, await setup(tenant, testId), testId, 'qty'), '12,5', '125000000', '12500000', /Line 1 quantity/);
});

test('T-NFR-189 · New order › Line quantity: words and units (D-04)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(manager(tenant));
  await expectUnitWords(lineSurface(tenant, page, await setup(tenant, testId), testId, 'qty'), [
    ['12.5 sqft', '12500000'],
    ['1 lakh', '100000000000'],
  ]);
});

test('T-NFR-190 · New order › Line quantity: negative', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const vendor = await setup(tenant, testId);
  const page = await asUser(manager(tenant));
  const r = await raise(page, vendor, `Rolled steel ${testId}`, '-3', '1000');
  await expectRefusedAs(r, tenant, vendor, 'Line 1 quantity: a quantity must not be negative');
  await expectKept(r, 'quantity', '-3', '1');
});

test('T-NFR-191 · New order › Line quantity: precision', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const vendor = await setup(tenant, testId);
  const page = await asUser(manager(tenant));
  const ok = await raise(page, vendor, `Rolled steel 1 ${testId}`, '12.375', '1000');
  await expectNotThrottled(page);
  expect(ok.seen.refusal).toBeNull();
  const rows = await stored(tenant, vendor);
  expect(rows.map((x) => x.qty)).toEqual(['12375000']);
  const r = await raise(page, vendor, `Rolled steel 2 ${testId}`, '1.0000001', '1000');
  await expectNotThrottled(page);
  expect(r.seen.crashed).toBe(false);
  expectPrecisionRefused(r.seen.refusal, { label: 'Line 1 quantity', typed: '1.0000001', places: 6 });
  expect((await stored(tenant, vendor)).map((x) => x.qty)).toEqual(['12375000']);
});

test('T-NFR-192 · New order › Unit rate: Indian grouping and ₹ accepted', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(manager(tenant));
  await expectAccepted(lineSurface(tenant, page, await setup(tenant, testId), testId, 'rate'), RATE_ACCEPTED);
});

test('T-NFR-193 · New order › Unit rate: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(manager(tenant));
  await expectDecimalComma(lineSurface(tenant, page, await setup(tenant, testId), testId, 'rate'), '2500,50', '25005000', '250050', /Line 1 rate/);
});

test('T-NFR-194 · New order › Unit rate: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(manager(tenant));
  await expectUnitWords(lineSurface(tenant, page, await setup(tenant, testId), testId, 'rate'), [
    ['2.5 lakh', '25000000'],
    ['5,000/-', '500000'],
  ]);
});

test('T-NFR-195 · New order › Unit rate: negative', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(manager(tenant));
  const a = await lineSurface(tenant, page, await setup(tenant, testId), testId, 'rate').attempt('-50,000', 1);
  await expectNegativeRefused(a, /rate/i);
  expectAttemptKept(a, ['CF-PO-05', 'CF-PO-12'], '');
});

test('T-NFR-196 · New order › Unit rate: three decimals', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(manager(tenant));
  await expectThreeDecimals(lineSurface(tenant, page, await setup(tenant, testId), testId, 'rate'));
});
