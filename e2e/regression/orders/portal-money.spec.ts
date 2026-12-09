import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { elementHydrated } from '../support/hydration';
import { bug } from '../support/known-bugs';
import { idemKey, isoDate } from '../support/ids';
import { portalLogin, type Tenant } from '../support/tenants';
import {
  cellOf,
  L2,
  L3,
  PO,
  PROVISION,
  actor,
  apiAt,
  expectApiNotThrottled,
  expectNotThrottled,
  h1,
  listRow,
  makeVendor,
  notificationsOf,
  open,
  orderIn,
  ownTenantOnce,
  pane,
  poRow,
  principalId,
  userOf,
  type PoRef,
  type VendorRef,
  asApi,
} from './_helpers';
import { addressFor } from '../auth/_helpers';
import { pastPaymentChain, vendorAnswerSaid } from '../support/decisions';
import { expectReturnRefusedBeforeReturning, expectReturnRefusedNotWaiting, expectReturnedWithReason } from '../vendor-portal/_helpers';

/**
 * T-PO rows that cross into the portals and Money: the vendor's answer to an
 * order, retention on an order, the bills raised against it, and the vendor's
 * view of its lines.
 *
 * Plan deviation (T-PO-096, 115, 118): the vendor's routes are under
 * `/api/v1/portal/vendor/...` (`routes.ts`: `vendorAcceptOrder`, `submitVendorBill`),
 * not the plan's `/portal/orders/...`.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('portal-money', ['admin', 'proc', 'finance', 'accountant']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const SF = { gstin: '27ABCFS7314M1ZU', pan: 'ABCFS7314M' };

async function vendorSide(t: Tenant, vendor: VendorRef, testId: string) {
  const login = await portalLogin(t, 'vendor', vendor.id, `Sahyadri ${testId}`);
  return { ...login, api: apiAt(login.email, addressFor(testId, 7)) };
}

test('T-PO-096 · A vendor\'s accept or reject is invisible to staff', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators', SF);
  const po = await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2, L3] });
  const v = await vendorSide(t, vendor, testId);
  await expectApiNotThrottled();
  const procId = await principalId(t, userOf(t, 'proc'));
  const notesBefore = (await notificationsOf(t, po.id)).filter((n) => n.recipientId === procId).length;
  const res = await v.api.post(`/api/v1/portal/vendor/orders/${po.id}/acceptance`, { decision: 'rejected', remarks: 'Plywood rate revised' });
  expect(res.status).toBe(201);
  const row = await db.one(`SELECT decision, remarks FROM procurement.purchase_order_acceptances WHERE tenant_id = $1 AND purchase_order_id = $2`, [t.id, po.id]);
  expect(row).toEqual({ decision: 'rejected', remarks: 'Plywood rate revised' });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?q=${po.number}`);
  const listText = (await listRow(page, po.number).textContent()) ?? '';
  await (await cellOf(page, po.number, 'Total')).click();
  const paneText = (await pane(page).textContent()) ?? '';
  await open(page, `/purchase-orders/${po.id}`);
  // read once the page has loaded (its title is the order number), not while its sections still say "Loading…"
  await expect(h1(page)).toHaveText(po.number);
  const pageText = (await page.locator('main').textContent()) ?? '';
  const notesAfter = await notificationsOf(t, po.id);
  await expectNotThrottled(page);
  await bug('CF-PO-07', {
    symptom: async () => {
      for (const text of [listText, paneText, pageText]) {
        expect(text).not.toMatch(/Rejected by the vendor|Plywood rate revised/);
      }
      expect(notesAfter.filter((n) => n.recipientId === procId)).toHaveLength(notesBefore);
    },
    fixed: async () => {
      // the whole sentence, with the vendor's remarks and the day: on the order's page, after a reload, and in the list's pane
      const said = await vendorAnswerSaid(t.id, po.id);
      expect(said).toMatch(/^Rejected by the vendor: Plywood rate revised, on \d{4}-\d{2}-\d{2}$/);
      expect(pageText).toContain(said);
      expect(paneText).toContain(said);
      await page.reload();
      await expect(page.locator('main')).toContainText(said);
      // whoever raised the order is told, once
      expect(notesAfter.filter((n) => n.recipientId === procId)).toHaveLength(notesBefore + 1);
    },
  });
});

test('T-PO-114 · Retention follows the order\'s vendor at recording, and a draft or cancelled order takes retention', { tag: ['@bug'] }, async ({ testId }) => {
  const t = await tenantOf();
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators', { ...SF, key: 'sfb' });
  const has = await makeVendor(t, testId, 'Himanil Air Systems Private Limited', { key: 'has' });
  const finance = actor(t, 'finance', testId);
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const cancelled = await orderIn(t, 'cancelled', { vendorId: sfb.id, lines: [L2, L3] });
  const refusedCancelled = await finance.post(`${PO}/retention`, { purchaseOrderId: cancelled.id, retentionRateBp: 500 });
  const approved = await orderIn(t, 'approved', { vendorId: sfb.id, lines: [L2, L3] });
  const held = await finance.post<{ vendorId: string }>(`${PO}/retention`, { purchaseOrderId: approved.id, retentionRateBp: 500 });
  expect(held.status).toBe(201);
  expect(held.body.vendorId).toBe(sfb.id);
  const before = await poRow(t, approved.id);
  const moved = await proc.patch(`${PO}/${approved.id}`, { number: approved.number, vendorId: has.id, lines: [L2, L3], expectedVersion: before.version });
  const holdings = await finance.get<{ items: Array<{ purchaseOrderId: string; vendorId: string }> }>(`${PO}/retention`);
  const holding = holdings.body.items.find((h) => h.purchaseOrderId === approved.id);
  await bug('RPT-D-16', {
    symptom: async () => {
      expect(refusedCancelled.status).toBe(201);
      expect(moved.status).toBe(200);
      expect((await poRow(t, approved.id)).vendorId).toBe(has.id);
      expect(holding?.vendorId).toBe(sfb.id);
    },
    fixed: async () => {
      expect(refusedCancelled.status).toBe(409);
      expect(moved.status).toBe(409);
      expect(holding?.vendorId).toBe(sfb.id);
      expect((await poRow(t, approved.id)).vendorId).toBe(sfb.id);
    },
  });
});

interface Submitted {
  readonly id: string;
  readonly billNumber: string;
}

async function submitBill(v: { api: ReturnType<typeof apiAt> }, po: PoRef, billNumber: string, amount: string): Promise<{ status: number; body: Submitted }> {
  // what an order needs before it can be billed: an answer, append-only, so a second bill's changes nothing
  expect((await v.api.post(`/api/v1/portal/vendor/orders/${po.id}/acceptance`, { decision: 'accepted' })).status).toBe(201);
  const res = await v.api.post<Submitted>('/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber, amountClaimed: amount, narrative: 'Running bill' }, { idempotencyKey: idemKey(billNumber) });
  return { status: res.status, body: res.body };
}

test('T-PO-115 · Bills can exceed the order\'s value with no warning to staff', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators', SF);
  const po = await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2, L3] });
  const v = await vendorSide(t, vendor, testId);
  await expectApiNotThrottled();
  const first = await submitBill(v, po, `SF/26-27/0419-${testId}`, '13688000');
  expect(first.status).toBe(201);
  const second = await submitBill(v, po, `SF/26-27/0420-${testId}`, '45000000');
  const finance = actor(t, 'finance', testId);
  if (second.status === 201) {
    // setup, so a refusal here fails the test loudly instead of reading as a J-06 mismatch
    expectStatus(await finance.post(`/api/v1/purchase-orders/bills/${second.body.id}/acknowledge`, { taxableAmount: '38135593', gstAmount: '6864407', dueOn: isoDate(30) }), 200, 'acknowledge the second bill');
    expectStatus(await finance.post(`/api/v1/money/bills/${second.body.id}/pay`, { paidOn: isoDate(0), reference: `UTR-${testId}` }, { idempotencyKey: idemKey(`pay-${testId}`) }), 201, 'pay the second bill');
  }
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders/${po.id}`);
  // read once the page has loaded (its title is the order number), not while its sections still say "Loading…"
  await expect(h1(page)).toHaveText(po.number);
  const pageText = (await page.locator('main').textContent()) ?? '';
  await expectNotThrottled(page);
  await bug('J-06', {
    symptom: async () => {
      expect(second.status).toBe(201);
      expect(await db.value(`SELECT count(*)::int FROM finance.vendor_payments WHERE tenant_id = $1 AND bill_id = $2`, [t.id, second.body.id])).toBe(1);
      expect(pageText).not.toMatch(/billed/i);
      expect(await db.value(`SELECT sum(amount_claimed)::text FROM procurement.vendor_bills WHERE tenant_id = $1 AND purchase_order_id = $2`, [t.id, po.id])).toBe('58688000');
      expect(await poRow(t, po.id)).toMatchObject({ gross: '13688000' });
    },
    fixed: async () => {
      if (second.status !== 201) {
        // the second bill is refused at submit: a state conflict (the order cannot take it), and the order says what is billed
        expect(second.status).toBe(409);
        expect(second.body).toMatchObject({ code: 'CONFLICT' });
        expect(pageText).toContain('₹1,36,880.00 billed so far.');
        return;
      }
      expect(pageText).toContain('₹5,86,880.00 billed against an order of ₹1,36,880.00');
    },
  });
});

test('T-PO-116 · Finance cannot return a wrong bill raised against an order', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators', SF);
  const po = await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2, L3] });
  const v = await vendorSide(t, vendor, testId);
  await expectApiNotThrottled();
  const bill = await submitBill(v, po, `SF/26-27/0420-${testId}`, '13688000');
  expect(bill.status).toBe(201);
  const page = await asUser(userOf(t, 'finance'));
  await open(page, `/money/bills?view=to_acknowledge&bill=${bill.body.id}`);
  const form = page.locator('main aside.pane form');
  await expect(form.getByRole('button', { name: 'Acknowledge the bill' })).toBeVisible();
  await expectNotThrottled(page);
  await bug('J-07', {
    symptom: async () => {
      const buttons = (await page.locator('main aside.pane').getByRole('button').allTextContents()).map((b) => b.trim());
      expect(buttons).toEqual(['Acknowledge the bill']);
    },
    fixed: async () => {
      // the plan's fix is "Return to vendor" with a reason; refused first for no reason and for a login without `approve_payment`
      const reason = 'Amount is above the order value';
      await expectReturnRefusedBeforeReturning(asApi(userOf(t, 'finance')), asApi(userOf(t, 'proc')), bill.body.id);
      await elementHydrated(page.getByRole('button', { name: 'Return to vendor' }));
      await page.getByLabel(/reason/i).fill(reason);
      const answered = page.waitForResponse((r) => r.request().method() === 'POST');
      await page.getByRole('button', { name: 'Return to vendor' }).click();
      await answered;
      expect(await db.value(`SELECT state FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`, [t.id, bill.body.id])).toBe('returned');
      await page.reload();
      await expect(page.locator('main aside.pane h2.pane-t .pill')).toHaveText('Returned');
      // the reason is stored, the vendor reads it on their Bills page, and a bill that is not waiting any more is refused a second return
      await expectReturnedWithReason(await asUser(v.email, 'vendor-portal'), bill.body.id, `SF/26-27/0420-${testId}`, reason);
      await expectReturnRefusedNotWaiting(asApi(userOf(t, 'finance')), bill.body.id);
    },
  });
});

test('T-PO-117 · An order\'s bill can be paid on a date before it was submitted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators', SF);
  const po = await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2, L3] });
  const v = await vendorSide(t, vendor, testId);
  await expectApiNotThrottled();
  const bill = await submitBill(v, po, `SF/26-27/0421-${testId}`, '13688000');
  expect(bill.status).toBe(201);
  const finance = asApi(userOf(t, 'finance'));
  expectStatus(await finance.post(`/api/v1/purchase-orders/bills/${bill.body.id}/acknowledge`, { taxableAmount: '11600000', gstAmount: '2088000', dueOn: isoDate(30) }), 200, 'acknowledge');
  await pastPaymentChain(bill.body.id);
  const page = await asUser(userOf(t, 'finance'));
  await open(page, `/money/bills?bill=${bill.body.id}`);
  const form = page.locator('main aside.pane form');
  await elementHydrated(form.getByRole('button', { name: 'Pay this bill' }));
  await form.getByLabel('Paid on').fill('2026-04-02');
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  await form.getByRole('button', { name: 'Pay this bill' }).click();
  await answered;
  await expectNotThrottled(page);
  const paidOn = await db.maybe(`SELECT to_char(paid_on, 'YYYY-MM-DD') AS d FROM finance.vendor_payments WHERE tenant_id = $1 AND bill_id = $2`, [t.id, bill.body.id]);
  await bug('D-07', {
    symptom: async () => {
      expect(paidOn?.['d']).toBe('2026-04-02');
    },
    fixed: async () => {
      expect(paidOn).toBeUndefined();
      // the server's one sentence, as T-MNY-061 and T-NFR-233 read it (it begins the refusal, so with a capital)
      await expect(page.locator('main aside.pane')).toContainText('The payment date cannot be before the bill was submitted');
    },
  });
});

test('T-PO-118 · The vendor\'s drawer prints GST as 1800% while staff see 18%', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators', SF);
  const po = await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2, L3] });
  const v = await vendorSide(t, vendor, testId);
  const staff = await asUser(userOf(t, 'proc'));
  await open(staff, `/purchase-orders/${po.id}`);
  await expect(staff.locator('main section.hero p.p')).toContainText('at the provisional 18% typed on every line');
  const lines = await v.api.get<{ items: Array<{ gstRate: number }> }>(`/api/v1/portal/vendor/orders/${po.id}/lines`);
  expect(lines.body.items.map((l) => l.gstRate)).toEqual([1800, 1800]);
  const vendorPage: Page = await asUser(v.email, 'vendor-portal');
  // as planned: Orders › "See lines" on this order's card, not the drawer's address typed in
  await vendorPage.goto('/');
  // the card offers "See lines" once the vendor has answered the order, so it accepts first (this vendor has the one order)
  const answered = vendorPage.waitForResponse((r) => r.request().method() === 'POST');
  await vendorPage.getByRole('button', { name: 'Accept' }).click();
  await answered;
  await vendorPage.getByRole('link', { name: 'See lines' }).click();
  await expect(vendorPage).toHaveURL(new RegExp(`[?&]lines=${po.id}`));
  const cells = vendorPage.locator('table tbody tr td.num').filter({ hasText: '%' });
  await expect(cells.first()).toBeVisible();
  const shown = (await cells.allTextContents()).map((c) => c.trim());
  await expectNotThrottled(vendorPage);
  await bug('CF-PTL-04', {
    symptom: async () => {
      expect(shown).toEqual(['1800%', '1800%']);
    },
    fixed: async () => {
      expect(shown).toEqual(['18%', '18%']);
    },
  });
});
