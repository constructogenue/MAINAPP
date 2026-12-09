import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { isoDate, todayIST } from '../support/ids';
import {
  PROVISION,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  VENKATESH,
  accepted,
  acknowledge,
  cards,
  h1,
  openPortal,
  sub,
  pagerLink,
  payBill,
  payable,
  paidBill,
  ONE_LINE,
  TWO_LINES,
  sentBill,
  setCompanyProfile,
  sqlSubmittedAt,
  vendorSide,
  workerTenant,
  type Side,
} from './_helpers';

/**
 * T-VP-081 to 084: the Payments list (CTL-327, CTL-328) and the Orders notice that contradicts it (J-10).
 *
 * Plan deviations:
 * - The 55-payment fixture is one vendor of its own (`big`): one order and 55 bills, each acknowledged and paid
 *   by finance through the API, built once per worker for the file on the worker's second login. The list's
 *   order is `paid_on DESC, id DESC` (`services/finance/src/application/payments.ts:410`).
 * - T-VP-083: a payment is first in the list by its paid-on day, and every payment a test makes today shares
 *   one, so the older payment is back-dated: its bill is dated three days back first (`sqlSubmittedAt`), then
 *   paid yesterday, which a rule "not before the bill was submitted" (D-07) would still allow.
 */

test.describe.configure({ mode: 'default' });

let big: Side;
let pageTwo: string[];

// Raised timeout, with its measured cause: the hook (the worker's tenant, its logins and 55 bills sent, acknowledged
// and paid one after another) took about 17 s (file wall time less its tests' time, measured 2026-10-26); the allowance
// is `PROVISION`, the provisioning worst case plus the minute it already carries, which covers it.
test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  const tenant = await workerTenant();
  await payable(tenant);
  big = await vendorSide('T-VP-082', 'big', 1);
  await setCompanyProfile(big);
  // worth the 55 bills below: a vendor cannot bill more than its order comes to (RPT-F-6)
  const order = await accepted(big, [{ ...ONE_LINE[0]!, quantityWhole: 1, quantityMillionths: 0, unitRate: '100000000', gstRate: 0 }]);
  for (let i = 1; i <= 55; i += 1) {
    await paidBill(big, order.id, `PAY/RA/${String(i).padStart(3, '0')}`, { taxable: '1000000', gst: '180000' }, `UTR PAY ${String(i)}`);
  }
  pageTwo = (
    await db.many(
      `SELECT b.bill_number FROM finance.vendor_payments p JOIN procurement.vendor_bills b ON b.tenant_id = p.tenant_id AND b.id = p.bill_id
        WHERE p.tenant_id = $1 AND p.vendor_id = $2 ORDER BY p.paid_on DESC, p.id DESC OFFSET 50`,
      [big.tenant.id, big.vendor.id],
    )
  ).map((r) => String(r['bill_number']));
  expect(pageTwo).toHaveLength(5);
});

test('T-VP-081 · L1: nothing paid yet', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  await accepted(va);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/payments');
  await expect(page.locator('.p-body .empty .es-h')).toHaveText('Nothing paid yet');
  await expect(cards(page)).toHaveCount(0);
  await expect(page.locator('.p-body .pager')).toHaveCount(0);
  await expectNotThrottled(page);
});

test('T-VP-082 · L5: payments pager', async ({ asUser }) => {
  const page = await asUser(big.email, 'vendor-portal');
  await openPortal(page, '/payments');
  await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 1–50 of 55 payments');
  await expect(cards(page)).toHaveCount(50);
  const first = (await cards(page).first().locator('.top b').innerText()).trim();
  const next = await pagerLink(page, 'Next page').getAttribute('href');
  await pagerLink(page, 'Next page').click();
  await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 51–55 of 55 payments');
  expect((await cards(page).locator('.top b').allInnerTexts()).map((s) => s.trim())).toEqual(pageTwo);
  const tab = await page.context().newPage();
  await tab.goto(next ?? '/payments');
  await expect(tab.locator('.p-body .pager .count')).toHaveText('Showing 51–55 of 55 payments');
  expect((await cards(tab).locator('.top b').allInnerTexts()).map((s) => s.trim())).toEqual(pageTwo);
  await pagerLink(page, 'Previous page').click();
  await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 1–50 of 55 payments');
  expect((await cards(page).first().locator('.top b').innerText()).trim()).toBe(first);
  await expectNotThrottled(page);
});

test('T-VP-083 · L6 and L7: a new payment appears; an unreachable API is not "Nothing paid yet"', async ({ asUser, testId }) => {
  const tenant = await workerTenant();
  await payable(tenant);
  const va = await vendorSide(testId);
  await setCompanyProfile(va);
  // worth both bills: a vendor cannot bill more than its order comes to (RPT-F-6)
  const order = await accepted(va, [...TWO_LINES, ...TWO_LINES]);
  const split = { taxable: '10000000', gst: '1800000' };
  // an older payment: its bill dated three days back, paid yesterday
  const older = await sentBill(va, order.id, 'PDE/RA/10', '11800000');
  await sqlSubmittedAt(tenant, older.id, `${isoDate(-3)}T06:00:00Z`);
  await acknowledge(tenant, older.id, split, isoDate(15));
  await payBill(tenant, older.id, isoDate(-1), `UTR ${testId} old`);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/payments');
  await expect(cards(page)).toHaveCount(1);
  const fresh = await sentBill(va, order.id, 'PDE/RA/11', '11800000');
  await acknowledge(tenant, fresh.id, split, isoDate(15));
  await payBill(tenant, fresh.id, todayIST(), `UTR ${testId} new`);
  await page.reload();
  await expectNotThrottled(page);
  await expect(cards(page)).toHaveCount(2);
  await expect(cards(page).first().locator('.top b')).toHaveText('PDE/RA/11');
  const dead = await asUser(va.email, 'vendor-portal', { dead: true });
  await dead.goto('/payments');
  await expect(dead.locator('.empty .es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(dead.locator('.empty p').first()).toContainText(UNREACHABLE_BODY);
  await expect(dead.getByText('Nothing paid yet')).toHaveCount(0);
});

test('T-VP-084 · The portal says no TDS appears, and then shows TDS', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(VENKATESH.email, 'vendor-portal');
  await openPortal(page, '/payments');
  await expect(h1(page)).toHaveText('Payments');
  const payments = (await page.locator('.p-body').innerText()).replace(/\s+/g, ' ');
  await openPortal(page, '/');
  await expect(h1(page)).toHaveText('Your orders');
  // the loading skeleton carries the same heading: the count under it says the list has been read
  await expect(sub(page)).toBeVisible();
  const orders = (await page.locator('.p-body').innerText()).replace(/\s+/g, ' ');
  await expectNotThrottled(page);
  await bug('J-10', {
    symptom: async () => {
      expect(orders).toContain('No TDS figure and no retention figure appears on this portal');
      expect(payments).toMatch(/Tax deducted ₹[\d,]+\.\d{2} · 194C at \d+(\.\d+)?%/);
      expect(payments).toMatch(/Retention withheld ₹[\d,]+\.\d{2}/);
    },
    fixed: async () => {
      // the tabs stop contradicting: the notice is gone while the figures are shown, or the notice stays while
      // the figures are not shown
      const notice = orders.includes('No TDS figure and no retention figure appears');
      const figures = /Tax deducted ₹[\d,]+\.\d{2}/.test(payments);
      expect(notice !== figures).toBe(true);
    },
  });
});
