import { test, expect } from '../support/fixtures';
import {
  bug,
} from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { rerouteActionsToDead } from '../support/dead-api';
import { financialYear, isoDate, todayIST } from '../support/ids';
import { db, sqlFixture } from '../support/db';
import {
  PROVISION,
  UNREACHABLE,
  ownWorld,
  freshWorld,
  as,
  userOf,
  formDrawnForRole,
  refusedInput,
  fxBill,
  makeVendor,
  setTdsProfile,
  recordHolding,
  billRow,
  billUrl,
  open,
  pane,
  fact,
  stripRequired,
  refusalOf,
  expectNoCrash,
  waitAnswered,
  paymentOfBill,
  paymentById,
  paymentCount,
  seriesRow,
  nextNumber,
  BEFORE_CATALOGUE,
  lastYearEnd,
  refusedBeforeCatalogue,
  tallyRowsFor,
  payBillApi,
  openPayPane,
  fillPay,
  payViaUi,
  payRefused,
  RS,
} from './_helpers';
import { settleChain, submittedBeforePayment } from '../support/decisions';
import { paneDecision, queueTable } from '../orders/_helpers';
import { elementHydrated } from '../support/hydration';

/**
 * T-MNY-053 to -073: paying a bill (Money › Bills › the pane's Pay form).
 *
 * Own tenant per worker (`ownWorld`). The counter `last_number` is the tenant's,
 * and a worker runs its tests one after another in its own tenant, so NEXT
 * (`nextNumber`) cannot move between a test's read and its payment.
 *
 * Plan deviation (T-MNY-073): the quick-create "New payment" is offered to roles
 * holding `create_payment`; finance does not, so it runs as the accountant, who
 * holds both that and `approve_payment`.
 *
 * Plan deviation (T-MNY-063, -070): the plan cites the threshold refusal
 * (`payment-tds.ts:287`, "no 194C single payment threshold in force …"). A payment
 * dated before the catalogue reaches the RATE lookup first and is refused there
 * ("no rate for tds_194c / other in force on 2026-03-31. The rates here begin on
 * 2026-04-01, so a document this early has no rate to compute with."): the
 * catalogue loads the rates and the thresholds together, so the threshold text is
 * not reachable from a screen. Both rows assert the text the product gives.
 *
 * T-MNY-057, -059 and -066 are API and DB rows: `money.api.spec.ts`. T-MNY-071
 * needs the 55-voucher tenant: `paging.spec.ts`.
 */

const world = ownWorld('pay');

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const T = todayIST();
const DRAFT = 'Draft: provisional rates';

test('T-MNY-053 · Pay a bill: the voucher carries the exact TDS, retention and net (W1)', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  await recordHolding(w, bill.orderId, 500);
  const number = await nextNumber(w, 'payment_voucher');
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await payViaUi(page, bill, T, 'UTR SBIN0001234567');
  await expectNotThrottled(page);

  const check = async (): Promise<void> => {
    const p = pane(page);
    await expect(p).toContainText(`Payment voucher ${number}`);
    await expect(p.getByText(DRAFT, { exact: true })).toBeVisible();
    await expect(fact(p, 'Gross')).toHaveText('₹59,000.00');
    await expect(fact(p, 'Taxable value')).toHaveText('₹50,000.00');
    await expect(fact(p, 'Tax deducted')).toHaveText(/^₹1,000\.00 · 194C at 2%\s*Provisional\s*Deducted$/);
    await expect(fact(p, 'Retention withheld')).toHaveText('₹2,950.00');
    await expect(fact(p, 'Net paid')).toHaveText('₹55,050.00');
  };
  await check();
  await page.reload();
  await check();

  const row = await paymentById(w, id);
  expect(row.number).toBe(number);
  expect([row.gross, row.taxable, row.gst]).toEqual(['5900000', '5000000', '900000']);
  expect([row.section, row.payeeClass, row.rateBp, row.base, row.tds]).toEqual(['194C', 'other', 200, '5000000', '100000']);
  expect([row.retention, row.net, row.provisional, row.reference]).toEqual(['295000', '5505000', true, 'UTR SBIN0001234567']);
  expect((await billRow(w, bill.id)).paidOn).toBe(T);
});

test('T-MNY-054 · Pay rounds half-paise away from zero (W2)', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: '10000025', gst: '1800005' });
  await recordHolding(w, bill.orderId, 500);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await payViaUi(page, bill, T);
  const p = pane(page);
  await expect(fact(p, 'Tax deducted')).toContainText('₹2,000.01');
  await expect(fact(p, 'Retention withheld')).toHaveText('₹5,900.02');
  await expect(fact(p, 'Net paid')).toHaveText('₹1,10,100.27');
  const row = await paymentById(w, id);
  expect([row.tds, row.retention, row.net, row.gross]).toEqual(['200001', '590002', '11010027', '11800030']);
  // the CHECK net = gross - tds - retention holds
  expect(BigInt(row.gross) - BigInt(row.tds) - BigInt(row.retention)).toBe(BigInt(row.net));
});

test('T-MNY-055 · A provisional voucher is never staged for Tally', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  await recordHolding(w, bill.orderId, 500);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await payViaUi(page, bill, T);
  const row = await paymentById(w, id);
  const tally = 'Not sent — a voucher resting on a provisional rate never is';
  await expect(fact(pane(page), 'Tally')).toHaveText(tally);
  expect(row.provisional).toBe(true);
  expect(await tallyRowsFor(w, row.number)).toEqual([]);
  await page.reload();
  await expect(fact(pane(page), 'Tally')).toHaveText(tally);
});

test('T-MNY-056 · Flow: bill → acknowledge → pay → voucher → one Tally voucher row', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'N', taxable: RS(100_000), gst: RS(18_000), number: `DR/${testId}/1`, dueOn: isoDate(10) });
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await payViaUi(page, bill, T, 'NEFT HDFCN52026');
  const p = pane(page);
  await expect(fact(p, 'Tax deducted')).toHaveText(/^₹0\.00\s*No section on the vendor$/);
  await expect(fact(p, 'Net paid')).toHaveText('₹1,18,000.00');
  await expect(fact(p, 'Tally')).toHaveText('Not sent');
  const row = await paymentById(w, id);
  expect([row.reason, row.provisional, row.net]).toEqual(['no_section', false, '11800000']);
  const tally = await tallyRowsFor(w, row.number);
  expect(tally.map((t) => [t.status, t.attempts])).toEqual([['pending', 0]]);
  await page.reload();
  await expect(fact(pane(page), 'Net paid')).toHaveText('₹1,18,000.00');
});

test('T-MNY-058 · Pay E1: an empty Paid on is refused', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const before = await seriesRow(w, 'payment_voucher');
  const payments = await paymentCount(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openPayPane(page, bill);
  await stripRequired(p.locator('input[name="paidOn"]'));
  await p.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText('The date it was paid is required.');
  expect(await paymentOfBill(w, bill.id)).toBeNull();
  expect(await paymentCount(w)).toBe(payments);
  expect(await seriesRow(w, 'payment_voucher')).toEqual(before);
});

test('T-MNY-060 · Pay E3: a payment dated in another year blocks every later one', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const fw = await freshWorld(testInfo, 'fy060');
  // no section on it, so no rate is asked of last year: the catalogue begins with this one
  const vendor = await makeVendor(fw, 'N', testId);
  const mk = async (n: number) => fxBill(fw, testId, { kind: 'N', taxable: RS(1_000), gst: '0', vendor, number: `KB/${testId}/${String(n)}` });
  const x = await mk(1);
  const a = await mk(2);
  const b = await mk(3);
  const fyT = financialYear(T);
  // A bill can be paid no earlier than it was submitted (D-07), so the one paid last year was submitted before it.
  await sqlFixture(
    'no route records a bill as submitted on an earlier day: this row is about paying it in the last financial year',
    fw.tenant.id,
    `UPDATE procurement.vendor_bills SET submitted_at = $3::date WHERE tenant_id = $1 AND id = $2`,
    [a.id, isoDate(-30, lastYearEnd(T))],
  );
  // a date after today is refused (T-NFR-232), so the other year is the last one: the series moves back, and comes forward
  const lastEnd = lastYearEnd(T);
  const fyL = financialYear(lastEnd);
  const page = await asUser(userOf(fw.tenant, 'finance'));
  const xId = await payViaUi(page, x, T);
  expect((await paymentById(fw, xId)).number).toBe(`PV/${fyT}/0001`);
  const aId = await payViaUi(page, a, lastEnd);
  expect((await paymentById(fw, aId)).number).toBe(`PV/${fyL}/0001`);
  expect((await seriesRow(fw, 'payment_voucher')).fy).toBe(fyL);

  const p = await openPayPane(page, b);
  await fillPay(p, T);
  await p.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  await expectNotThrottled(page);
  await bug(['CF-MNY-01', 'RPT-D-5'], {
    symptom: async () => {
      await expect(refusalOf(p)).toContainText('That change conflicts with the current state of the record.');
      expect(await paymentOfBill(fw, b.id)).toBeNull();
    },
    fixed: async () => {
      await expect(page).toHaveURL(/\/money\/payments\?payment=/);
      expect((await paymentOfBill(fw, b.id))?.number).toBe(`PV/${fyT}/0002`);
    },
  });
});

test('T-MNY-061 · Pay E3: a payment dated before the bill was submitted is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const early = isoDate(-60) < '2026-04-01' ? '2026-04-01' : isoDate(-60);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openPayPane(page, bill);
  await fillPay(p, early);
  await p.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  await expectNotThrottled(page);
  await bug('D-07', {
    symptom: async () => {
      await expect(page).toHaveURL(/\/money\/payments\?payment=/);
      expect((await paymentOfBill(w, bill.id))?.paidOn).toBe(early);
    },
    fixed: async () => {
      await expect(refusalOf(p)).toContainText('The payment date cannot be before the bill was submitted');
      expect(await paymentOfBill(w, bill.id)).toBeNull();
    },
  });
});

test('T-MNY-062 · Pay E3: a 65-character bank reference is refused with a message', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openPayPane(page, bill);
  await fillPay(p, T, 'U'.repeat(65));
  await p.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  await expectNotThrottled(page);
  await waitAnswered(page, p);
  await refusedInput(page, p, 'Bank reference', async () => {
    await expect(p.locator('input[name="paidOn"]')).toHaveValue(T);
    await expect(p.locator('input[name="reference"]')).toHaveValue('U'.repeat(65));
  });
  expect(await paymentOfBill(w, bill.id)).toBeNull();
});

test('T-MNY-063 · Pay E3: a date before the catalogue took effect is refused without taking a number', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  // a bill is paid on or after the day it was sent (D-07); its submission planted before the payment, so the catalogue's refusal is what answers
  await submittedBeforePayment(bill.id, BEFORE_CATALOGUE);
  const before = await seriesRow(w, 'payment_voucher');
  const page = await asUser(userOf(w.tenant, 'finance'));
  const alert = await payRefused(page, bill, BEFORE_CATALOGUE);
  await expectNotThrottled(page);
  await expect(alert).toContainText(refusedBeforeCatalogue('no rate for tds_194c / other in force on 2026-03-31. The rates here begin on 2026-04-01, so a document this early has no rate to compute with.', 'A payment'));
  expect(await paymentOfBill(w, bill.id)).toBeNull();
  expect(await seriesRow(w, 'payment_voucher')).toEqual(before);
});

test('T-MNY-064 · Pay: a refused payment takes no voucher number', async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'N', testId);
  await setTdsProfile(w, vendor.id, { section: '194C', constitution: null });
  const bill = await fxBill(w, testId, { kind: 'N', taxable: RS(50_000), gst: RS(9_000), vendor });
  const number = await nextNumber(w, 'payment_voucher');
  const before = await seriesRow(w, 'payment_voucher');
  const page = await asUser(userOf(w.tenant, 'finance'));
  const alert = await payRefused(page, bill, T);
  await expect(alert).toContainText('A contractor under 194C has to say what it is in law — individual, HUF, firm, company or other — set it on the vendor.');
  expect(await paymentOfBill(w, bill.id)).toBeNull();
  expect(await seriesRow(w, 'payment_voucher')).toEqual(before);

  await setTdsProfile(w, vendor.id, { section: '194C', constitution: 'company' });
  const id = await payViaUi(page, bill, T);
  expect((await paymentById(w, id)).number).toBe(number);
  expect(await seriesRow(w, 'payment_voucher')).toEqual({ last: before.last + 1, fy: financialYear(T) });
  await expect(pane(page)).toContainText(`Payment voucher ${number}`);
});

test('T-MNY-065 · Pay E4: the Pay form is not offered to procurement, and the server refuses', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const refused = await payBillApi(w, bill.id, T, 'UTR', 'proc');
  expect(refused.status).toBe(403);
  expect(refused.body).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot pay bills.' });
  expect(await paymentOfBill(w, bill.id)).toBeNull();
  const page = await asUser(userOf(w.tenant, 'proc'));
  await open(page, billUrl(bill));
  await expect(pane(page)).toBeVisible();
  await expectNotThrottled(page);
  await formDrawnForRole(pane(page).getByRole('button', { name: 'Pay this bill' }), 'proc');
});

test('T-MNY-067 · Pay E5: API unreachable', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openPayPane(page, bill);
  await rerouteActionsToDead(page, 'web');
  await fillPay(p, T);
  await p.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  await expect(refusalOf(p)).toContainText('The API is not reachable. Nothing was saved.');
  await expect(page.getByText(UNREACHABLE)).toHaveCount(0);
  await expectNoCrash(page);
  expect(await paymentOfBill(w, bill.id)).toBeNull();
});

test('T-MNY-068 · Pay E6: a second payment from a stale page is refused', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const before = await seriesRow(w, 'payment_voucher');
  const a = await asUser(userOf(w.tenant, 'finance'));
  const b = await asUser(userOf(w.tenant, 'finance'));
  const pb = await openPayPane(b, bill);
  await payViaUi(a, bill, T);
  await fillPay(pb, T);
  await pb.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  await expectNotThrottled(b);
  await expect(refusalOf(pb)).toContainText('This bill has already been paid.');
  expect((await db.many(`SELECT id FROM finance.vendor_payments WHERE tenant_id = $1 AND bill_id = $2`, [w.tenant.id, bill.id])).length).toBe(1);
  expect((await seriesRow(w, 'payment_voucher')).last).toBe(before.last + 1);
});

test('T-MNY-069 · Pay E7: a double click pays once', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const before = await seriesRow(w, 'payment_voucher');
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openPayPane(page, bill);
  await fillPay(p, T, 'UTR DOUBLE');
  const key = await p.locator('input[name="idempotencyKey"]').inputValue();
  await p.getByRole('button', { name: 'Pay this bill', exact: true }).dblclick();
  await expect(page).toHaveURL(/\/money\/payments\?payment=[0-9a-f-]{36}$/);
  await expectNotThrottled(page);
  const rows = await db.many(`SELECT id::text AS id FROM finance.vendor_payments WHERE tenant_id = $1 AND bill_id = $2`, [w.tenant.id, bill.id]);
  expect(rows.length).toBe(1);
  expect((await seriesRow(w, 'payment_voucher')).last).toBe(before.last + 1);
  // the same key replays the same voucher
  const replay = await as(w, 'finance').post<{ id: string }>(`/api/v1/money/bills/${bill.id}/pay`, { paidOn: T, reference: 'UTR DOUBLE' }, { idempotencyKey: key });
  expect(replay.status).toBe(201);
  expect(replay.body.id).toBe(String(rows[0]?.['id']));
});

test('T-MNY-070 · Pay E8: a refusal keeps the date and the reference', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  // a bill is paid on or after the day it was sent (D-07); its submission planted before the payment, so the catalogue's refusal is what answers
  await submittedBeforePayment(bill.id, BEFORE_CATALOGUE);
  const page = await asUser(userOf(w.tenant, 'accountant'));
  const p = await openPayPane(page, bill);
  await fillPay(p, BEFORE_CATALOGUE, 'UTR ICIC0009876543');
  await p.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText(refusedBeforeCatalogue('no rate for tds_194c / other in force on 2026-03-31', 'A payment'));
  await bug('CF-PO-12', {
    symptom: async () => {
      await expect(p.locator('input[name="paidOn"]')).toHaveValue('');
      await expect(p.locator('input[name="reference"]')).toHaveValue('');
    },
    fixed: async () => {
      await expect(p.locator('input[name="paidOn"]')).toHaveValue(BEFORE_CATALOGUE);
      await expect(p.locator('input[name="reference"]')).toHaveValue('UTR ICIC0009876543');
    },
  });
});

test("T-MNY-072 · Paying consults the tenant's payment approval chain", { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000), held: true });
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, billUrl(bill));
  const p = pane(page);
  await expect(p).toBeVisible();
  await expectNotThrottled(page);
  await bug('J-12', {
    symptom: async () => {
      await fillPay(p, T);
      const answered = page.waitForResponse((r) => r.request().method() === 'POST');
      await p.getByRole('button', { name: 'Pay this bill', exact: true }).click();
      await answered;
      await expect(page).toHaveURL(/\/money\/payments\?payment=/);
      expect((await billRow(w, bill.id)).paidOn).toBe(T);
      expect(await paymentOfBill(w, bill.id)).not.toBeNull();
    },
    fixed: async () => {
      // Plan deviation: "an approval step row" names no table the plan can point at, so the row asserts the plan's "no payment yet".
      // Nothing to press, as a button that could only be refused is a trap (`approvals/forms.tsx`); it says who it waits for, and the
      // API refuses in the same words
      await expect(p.getByRole('button', { name: 'Pay this bill', exact: true })).toHaveCount(0);
      await expect(p).toContainText('Waiting for approval at Pending Procurement');
      const refused = await as(w, 'finance').post<{ message?: string }>(`/api/v1/money/bills/${bill.id}/pay`, { paidOn: T, reference: 'UTR HELD' });
      expect(refused.status, refused.text).toBe(409);
      expect(refused.body.message).toContain('waiting for approval at Pending Procurement');
      expect((await billRow(w, bill.id)).paidOn).toBeNull();
      expect(await paymentOfBill(w, bill.id)).toBeNull();

      // both steps approve, through their route: the press is there, and it pays
      await settleChain(w.tenant, 'payment_request', bill.id);
      const again = await openPayPane(page, bill);
      await fillPay(again, T);
      await again.getByRole('button', { name: 'Pay this bill', exact: true }).click();
      await expect(page).toHaveURL(/\/money\/payments\?payment=/);
      expect((await billRow(w, bill.id)).paidOn).toBe(T);
      expect(await paymentOfBill(w, bill.id)).not.toBeNull();

      // another, declined from the queue: it goes back to the vendor with why, and stops waiting
      const second = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), held: true });
      const proc = await asUser(userOf(w.tenant, 'proc'));
      await open(proc, `/approvals?decision=${encodeURIComponent(`payment_request:${second.id}`)}`);
      const decision = paneDecision(proc);
      await elementHydrated(decision.getByRole('button', { name: 'Decline', exact: true }));
      await decision.locator('textarea[name="remarks"]').fill('The GST does not match the order.');
      await decision.getByRole('button', { name: 'Decline', exact: true }).click();
      await expect.poll(async () => (await billRow(w, second.id)).state).toBe('returned');
      expect(await db.value(`SELECT return_reason FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, second.id])).toBe('The GST does not match the order.');
      await open(page, billUrl(second));
      await expect(pane(page)).toContainText('The GST does not match the order.');
      await page.reload();
      await expect(pane(page)).toContainText('The GST does not match the order.');
      await open(proc, '/approvals');
      await expect(queueTable(proc).locator('tbody tr').filter({ hasText: second.billNumber })).toHaveCount(0);
    },
  });
});

test('T-MNY-073 · The quick-create "New payment" opens something usable', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'accountant'));
  await open(page, '/money/payments');
  await page.locator('header.topbar').getByRole('button', { name: 'New · C' }).click();
  await page.locator('header.topbar').getByRole('menu', { name: 'New' }).getByRole('menuitem').filter({ hasText: /New payment/ }).click();
  await expect(page).toHaveURL(/\/money\/(payments\?new=1|bills)/);
  const paymentForm = page.locator('main form:not(.lv-q):not(.cols-pop):not(.views-form)').filter({ hasNot: page.locator('button.star, button[aria-label^="Remove the view"]') });
  await expectNotThrottled(page);
  await bug('CF-CRM-13', {
    symptom: async () => {
      await expect(page).toHaveURL(/\/money\/payments\?new=1$/);
      await expect(page.locator('main h1')).toBeVisible();
      await expect(paymentForm).toHaveCount(0);
    },
    fixed: async () => {
      await expect.poll(async () => (await paymentForm.count()) > 0 || /\/money\/bills/.test(page.url())).toBe(true);
    },
  });
});
