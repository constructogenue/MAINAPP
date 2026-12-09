import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import {
  PORTAL,
  PROVISION,
  TWO_LINES,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  accepted,
  acknowledge,
  answer,
  billBody,
  answerOf,
  billFormReady,
  nobodysBill,
  billsOf,
  billsOfOrder,
  card,
  cards,
  fillBill,
  formConfirmation,
  formRefusal,
  h1,
  issued,
  openPortal,
  orderIn,
  pagerLink,
  payBill,
  payable,
  pill,
  refusal,
  sendBillApi,
  sendBillClick,
  sentBill,
  setCompanyProfile,
  sub,
  vendorSide,
  workerTenant,
  type Side,
} from './_helpers';
import { todayIST } from '../support/ids';
import { declineChain } from '../support/decisions';
import { isoDate } from '../support/ids';

/**
 * T-VP-069 to 080: the Bills list and the Send a bill picker: which orders are offered (CF-PTL-03), a bill
 * against an order that was never issued, a bill beyond the order's value (J-06), the states a bill reads in,
 * paging, and the empty, new and failed states.
 *
 * Plan deviations:
 * - The 55-bill fixture is one vendor of its own (`big`) with one order and 55 bills, built once per worker for
 *   the file on the worker's second login (see `orders-list.spec.ts`).
 * - The picker is read from the Orders list (CF-PTL-02), and CF-PTL-03's fix offers only accepted, approved orders,
 *   so an unissued order is offered exactly while both are open (T-VP-069, 070: rule 20).
 */

test.describe.configure({ mode: 'default' });

let big: Side;
/** Page 2 of the fixture as the list orders it: `submitted_at DESC, id DESC`. */
let pageTwo: string[];

// Raised timeout, with its measured cause: the hook (the worker's tenant, its logins and 55 bills posted in batches
// of five) took about 9 s (file wall time less its tests' time, measured 2026-10-26); the allowance
// is `PROVISION`, the provisioning worst case plus the minute it already carries, which covers it.
test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await workerTenant();
  big = await vendorSide('T-VP-076', 'big', 1);
  const order = await accepted(big);
  for (let i = 0; i < 55; i += 5) {
    await Promise.all(Array.from({ length: 5 }, (_, k) => sentBill(big, order.id, `BIG/RA/${String(i + k + 1).padStart(3, '0')}`, '100000')));
  }
  pageTwo = (
    await db.many(
      `SELECT bill_number FROM procurement.vendor_bills WHERE tenant_id = $1 AND vendor_id = $2 ORDER BY submitted_at DESC, id DESC OFFSET 50`,
      [big.tenant.id, big.vendor.id],
    )
  ).map((r) => String(r['bill_number']));
  expect(pageTwo).toHaveLength(5);
});

async function options(page: import('@playwright/test').Page): Promise<string[]> {
  const form = await billFormReady(page);
  const all = await form.getByLabel('For order', { exact: true }).locator('option').allTextContents();
  return all.map((t) => t.trim()).filter((t) => t !== 'Choose…');
}

test('T-VP-069 · "For order" offers orders that were never issued, and declined ones', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const t = va.tenant;
  const good = await accepted(va);
  const declined = await issued(va);
  expectStatus(await answer(va.api, declined.id, 'rejected'), 201, 'decline');
  const draft = await orderIn(t, 'draft', { vendorId: va.vendor.id, lines: TWO_LINES });
  const pending = await orderIn(t, 'pending_approval', { vendorId: va.vendor.id, lines: TWO_LINES });
  const cancelled = await orderIn(t, 'cancelled', { vendorId: va.vendor.id, lines: TWO_LINES });
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/bills');
  const offered = (await options(page)).sort();
  await expectNotThrottled(page);
  await bug('CF-PTL-03', {
    symptom: async () => {
      // the picker reads the Orders list, which holds the unissued ones only while CF-PTL-02 is open
      const expected = [good.number, declined.number, ...(isOpen('CF-PTL-02') ? [draft.number, pending.number, cancelled.number] : [])];
      expect(offered).toEqual(expected.sort());
    },
    fixed: async () => expect(offered).toEqual([good.number]),
  });
});

/**
 * CF-PTL-03's evidence is the bill insert, which checks only that the vendor owns the order. CF-PTL-02's is the
 * list, its count and the acceptance insert, not the bill route, so while CF-PTL-03 is open the API takes a bill
 * against a draft, pending or cancelled order whatever CF-PTL-02 is; only the UI half (can the order be chosen)
 * depends on CF-PTL-02 as well. Once CF-PTL-03 is closed the bill is refused. Neither entry names the answer: the
 * plan says 409, and a fix may as well answer as for an order that does not exist (the 404 CF-RG-41's fix gives), so the refusal is either 409 CONFLICT or exactly the answer the same login gets for a random order.
 * Observed on this stack: both open; the closed-ID branches are not observed.
 */
function expectRefusal(res: { status: number; body: unknown }, nobody: { status: number; code: string; message: string }): void {
  const a = answerOf(res);
  const conflict = a.status === 409 && a.code === 'CONFLICT';
  const asNobody = a.status === nobody.status && a.code === nobody.code && a.message === nobody.message;
  expect(conflict || asNobody, `refused as a conflict or as for an order that does not exist; got ${JSON.stringify(a)}`).toBe(true);
}

test('T-VP-070 · A bill against an order awaiting approval is recorded', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  await accepted(va);
  const pending = await orderIn(va.tenant, 'pending_approval', { vendorId: va.vendor.id, lines: TWO_LINES });
  const nobody = await nobodysBill(va.api);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/bills');
  await expect(h1(page)).toHaveText('Your bills');
  const form = await billFormReady(page);
  const offered = (await options(page)).includes(pending.number);
  // offered exactly while the Orders list holds it (CF-PTL-02) and the picker takes every order (CF-PTL-03)
  expect(offered).toBe(isOpen('CF-PTL-02') && isOpen('CF-PTL-03'));
  await expectNotThrottled(page);
  await bug('CF-PTL-03', {
    symptom: async () => {
      if (offered) {
        await fillBill(form, { order: pending.number, number: 'PDE/RA/99', amount: '1000' });
        await sendBillClick(page, form);
        await expect(formConfirmation(form)).toHaveText('PDE/RA/99 submitted.');
        await expect(card(page, 'PDE/RA/99').locator('.top .pill')).toHaveText('Sent');
      } else {
        // unobserved: CF-PTL-02 closed with CF-PTL-03 open; the route still takes the bill
        expect((await sendBillApi(va.api, billBody(pending.id, 'PDE/RA/99', '100000'))).status).toBe(201);
      }
      const rows = await billsOfOrder(va.tenant, pending.id);
      expect(rows.map((r) => r.billNumber)).toEqual(['PDE/RA/99']);
      expect(await db.value(`SELECT state FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`, [va.tenant.id, pending.id])).toBe('pending_approval');
    },
    fixed: async () => {
      // unobserved
      expectRefusal(await sendBillApi(va.api, billBody(pending.id, 'PDE/RA/99', '100000')), nobody);
      expect(await billsOfOrder(va.tenant, pending.id)).toEqual([]);
    },
  });
});

test('T-VP-071 · A bill against a draft, a cancelled or a declined order is recorded', { tag: ['@bug'] }, async ({ testId }) => {
  const va = await vendorSide(testId);
  const t = va.tenant;
  await accepted(va);
  const draft = await orderIn(t, 'draft', { vendorId: va.vendor.id, lines: TWO_LINES });
  const cancelled = await orderIn(t, 'cancelled', { vendorId: va.vendor.id, lines: TWO_LINES });
  const declined = await issued(va);
  expectStatus(await answer(va.api, declined.id, 'rejected'), 201, 'decline');
  const nobody = await nobodysBill(va.api);
  const sent = [] as Array<{ status: number; body: unknown }>;
  for (const [i, o] of [draft, cancelled, declined].entries()) {
    sent.push(await sendBillApi(va.api, billBody(o.id, `PDE/RA/71-${String(i)}`, '100000')));
  }
  const rows = await Promise.all([draft, cancelled, declined].map((o) => billsOfOrder(t, o.id)));
  await bug('CF-PTL-03', {
    symptom: async () => {
      expect(sent.map((x) => x.status)).toEqual([201, 201, 201]);
      expect(rows.map((r) => r.length)).toEqual([1, 1, 1]);
    },
    fixed: async () => {
      for (const x of sent) expectRefusal(x, nobody);
      expect(rows.map((r) => r.length)).toEqual([0, 0, 0]);
    },
  });
});

test('T-VP-072 · Billing beyond the order\'s value is accepted with no warning', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const order = await accepted(va);
  expect(order.gross).toBe('21476000');
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/bills');
  const form = await billFormReady(page);
  await fillBill(form, { order: order.number, number: 'PEC-TI-0419', amount: '2,14,760' });
  await sendBillClick(page, form);
  await expect(formConfirmation(form)).toHaveText('PEC-TI-0419 submitted.');
  await fillBill(form, { order: order.number, number: 'PEC-TI-0420', amount: '5,00,000' });
  await sendBillClick(page, form);
  await expect(formRefusal(form).or(formConfirmation(form))).toBeVisible();
  const refused = await formRefusal(form).count();
  const text = (await form.innerText()).replace(/\s+/g, ' ');
  const total = await db.value<string>(`SELECT coalesce(sum(amount_claimed), 0)::text FROM procurement.vendor_bills WHERE tenant_id = $1 AND purchase_order_id = $2`, [va.tenant.id, order.id]);
  await expectNotThrottled(page);
  await bug('J-06', {
    symptom: async () => {
      expect(refused).toBe(0);
      expect(text).toContain('PEC-TI-0420 submitted.');
      expect(text).not.toMatch(/billed against|exceeds|above the order/i);
      expect(total).toBe('71476000');
    },
    fixed: async () => {
      if (refused === 1) {
        // J-06's first remedy: the second bill is refused and not stored (the wording and figures are the fix's)
        expect(total).toBe('21476000');
      } else {
        // its second: taken with a flag naming both figures on the screen
        const body = (await page.locator('.p-body').innerText()).replace(/\s+/g, ' ');
        expect(body).toContain('7,14,760');
        expect(body).toContain('2,14,760');
      }
    },
  });
});

test('T-VP-073 · A returned bill shows "Sent back" and links to the form', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const order = await accepted(va);
  const bill = await sentBill(va, order.id, 'PDE/RA/10', '100000');
  // a payment declined at its chain is what returns a bill (J-12), and it says why
  await acknowledge(va.tenant, bill.id, { taxable: '100000', gst: '0' }, isoDate(15), { held: true });
  await declineChain(va.tenant, 'payment_request', bill.id, 'The GST on it does not match the order.');
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/bills');
  const one = card(page, 'PDE/RA/10');
  await expect(pill(one)).toHaveText('Sent back');
  const notice = one.locator('.notice.bad');
  await expect(notice.locator('.t')).toHaveText('Sent back');
  // why it came back, since a declined payment returns the bill (J-12)
  await expect(notice).toContainText('The GST on it does not match the order.');
  // nothing is due on a bill that came back
  await expect(one.locator('p.muted').filter({ hasText: 'Due on' })).toHaveCount(0);
  await one.getByRole('link', { name: 'Submit a corrected bill' }).click();
  await expect(page).toHaveURL(/#send-a-bill$/);
  await expect(page.locator('#send-a-bill').getByLabel('For order', { exact: true })).toBeInViewport();
  expect((await billsOf(va.tenant, va.vendor.id)).map((b) => b.state)).toEqual(['returned']);
  await expectNotThrottled(page);
});

test('T-VP-074 · Acknowledged and paid bills read "Received" and "Paid"', async ({ asUser, testId }) => {
  const tenant = await workerTenant();
  await payable(tenant);
  const va = await vendorSide(testId);
  await setCompanyProfile(va);
  // worth both bills: a vendor cannot bill more than its order comes to (RPT-F-6)
  const order = await accepted(va, [...TWO_LINES, ...TWO_LINES]);
  const ack = await sentBill(va, order.id, 'PDE/RA/11', '11800000');
  await acknowledge(tenant, ack.id, { taxable: '10000000', gst: '1800000' }, '2026-10-15');
  const paid = await sentBill(va, order.id, 'PDE/RA/12', '11800000');
  await acknowledge(tenant, paid.id, { taxable: '10000000', gst: '1800000' }, '2026-10-15');
  await payBill(tenant, paid.id, todayIST(), `UTR ${testId}`);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/bills');
  const received = card(page, 'PDE/RA/11');
  await expect(pill(received)).toHaveText('Received');
  await expect(received.locator('p.muted')).toHaveText('Due on 2026-10-15');
  const paidCard = card(page, 'PDE/RA/12');
  await expect(pill(paidCard)).toHaveText('Paid');
  await expect(paidCard.locator('p.muted')).toHaveText(`Paid on ${todayIST()} — Payments shows what was deducted.`);
  const [a, b] = await Promise.all([ack.id, paid.id].map((id) => db.one(`SELECT due_on::text AS due_on, paid_on::text AS paid_on FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`, [tenant.id, id])));
  expect(a).toEqual({ due_on: '2026-10-15', paid_on: null });
  expect(b).toEqual({ due_on: '2026-10-15', paid_on: todayIST() });
  await expectNotThrottled(page);
});

test('T-VP-075 · L1: no bills yet', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  await accepted(va);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/bills');
  await expect(sub(page)).toHaveText('0 submitted');
  await expect(page.locator('.p-body .empty .es-h')).toHaveText('Nothing submitted yet');
  await expect(cards(page)).toHaveCount(0);
  await expect(page.locator('#send-a-bill form')).toBeVisible();
  await expectNotThrottled(page);
});

test('T-VP-076 · L5: bills pager', async ({ asUser }) => {
  const page = await asUser(big.email, 'vendor-portal');
  await openPortal(page, '/bills');
  await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 1–50 of 55 bills');
  await expect(cards(page)).toHaveCount(50);
  const first = (await cards(page).first().locator('.top b').innerText()).trim();
  const next = await pagerLink(page, 'Next page').getAttribute('href');
  await pagerLink(page, 'Next page').click();
  await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 51–55 of 55 bills');
  expect((await cards(page).locator('.top b').allInnerTexts()).map((s) => s.trim())).toEqual(pageTwo);
  const tab = await page.context().newPage();
  await tab.goto(next ?? '/bills');
  await expect(tab.locator('.p-body .pager .count')).toHaveText('Showing 51–55 of 55 bills');
  expect((await cards(tab).locator('.top b').allInnerTexts()).map((s) => s.trim())).toEqual(pageTwo);
  await pagerLink(page, 'Previous page').click();
  await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 1–50 of 55 bills');
  expect((await cards(page).first().locator('.top b').innerText()).trim()).toBe(first);
  await expectNotThrottled(page);
});

test('T-VP-077 · L6: a sent bill appears first', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const order = await accepted(va);
  for (const n of ['A', 'B', 'C']) await sentBill(va, order.id, `PDE/RA/77${n}`, '100000');
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/bills');
  await expect(sub(page)).toHaveText('3 submitted');
  const form = await billFormReady(page);
  await fillBill(form, { order: order.number, number: 'PDE/RA/13', amount: '1000' });
  await sendBillClick(page, form);
  await expect(formConfirmation(form)).toHaveText('PDE/RA/13 submitted.');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(cards(page).first().locator('.top b'), pass).toHaveText('PDE/RA/13');
    await expect(sub(page), pass).toHaveText('4 submitted');
  }
  await expectNotThrottled(page);
});

test('T-VP-078 · L7: bills with the API unreachable', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  await accepted(va);
  const page = await asUser(va.email, 'vendor-portal', { dead: true });
  await page.goto('/bills');
  await expect(page.locator('.empty .es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(page.locator('.empty p').first()).toContainText(UNREACHABLE_BODY);
  await expect(page.getByText('Nothing submitted yet')).toHaveCount(0);
  await expect(page.getByText('You have no orders to bill against.')).toHaveCount(0);
});

test('T-VP-079 · L7: a refused bills page', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  await accepted(va);
  const res = await va.api.get<{ code: string; message: string }>(`${PORTAL}/bills?cursor=garbage`);
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'cursor is not one this list issued' });
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/bills?cursor=garbage');
  await expect(refusal(page)).toBeVisible();
  await expect(refusal(page).locator('.t')).toHaveText('The request was not accepted');
  await expect(refusal(page).locator('p').first()).toHaveText('cursor is not one this list issued');
  await expect(refusal(page)).toContainText('VALIDATION_FAILED');
  await expect(page.getByText('Nothing submitted yet')).toHaveCount(0);
  await expectNotThrottled(page);
});

test('T-VP-080 · "You have no orders to bill against" for a vendor with none', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/bills');
  await expect(h1(page)).toHaveText('Your bills');
  await expect(page.locator('.p-body')).toContainText('You have no orders to bill against.');
  await expect(page.locator('#send-a-bill form')).toHaveCount(0);
  await expectNotThrottled(page);
});
