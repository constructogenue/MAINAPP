import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { todayIST } from '../support/ids';
import {
  PROVISION,
  RS,
  ownWorld,
  as,
  fxBill,
  makeVendor,
  makeOrder,
  submitBill,
  acknowledgeBill,
  vendorLoginFor,
  recordHolding,
  payBillApi,
  payOk,
  paymentOfBill,
  paymentById,
  paymentCount,
  seriesRow,
  tallyRowsFor,
  releaseApi,
  expectApiNotThrottled,
} from './_helpers';

/**
 * API and database rows of T-MNY: T-MNY-051, -052 (what a bill may claim),
 * -057 (the Tally voucher's sign convention), -059 and -066 (refused payments)
 * and -118 (who retention is released to).
 *
 * Plan deviation (T-MNY-051): its fixed branch is "refused, or flagged and Pay
 * blocked". Either way what was PAID against the order stays within its gross,
 * which is what this row asserts (the sum of the paid vouchers' gross, from the
 * database). It does not script the pane's flag, which does not exist yet, and it
 * does not require the second bill to be refused at submission.
 */

const world = ownWorld('api', ['admin', 'proc', 'finance', 'accountant', 'sales', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const T = todayIST();

test('T-MNY-051 · Bills beyond the order\'s value are refused or flagged before payment', { tag: ['@bug'] }, async ({ testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'C', testId);
  const order = await makeOrder(w, vendor, { grossPaise: '21476000' });
  const first = await submitBill(w, vendor, order, { billNumber: `KB/${testId}/1`, claimedPaise: '21476000' });
  await acknowledgeBill(w, first, '18200000', '3276000', T);
  await payOk(w, first.id, T);
  const login = api(w.login?.email ?? '');
  const second = await login.post<{ id: string }>('/api/v1/portal/vendor/bills', { purchaseOrderId: order.id, billNumber: `KB/${testId}/2`, amountClaimed: RS(500_000), narrative: 'Running bill' });
  await expectApiNotThrottled();
  if (second.status === 201) {
    const ack = await as(w, 'finance').post(`/api/v1/purchase-orders/bills/${second.body.id}/acknowledge`, { taxableAmount: '42372900', gstAmount: '7627100', dueOn: T });
    if (ack.status === 200) await payBillApi(w, second.body.id, T);
  }
  const billed = String(await db.value(`SELECT coalesce(sum(amount_claimed), 0)::text FROM procurement.vendor_bills WHERE tenant_id = $1 AND purchase_order_id = $2`, [w.tenant.id, order.id]));
  const paidGross = String(await db.value(`SELECT coalesce(sum(gross_amount), 0)::text FROM finance.vendor_payments WHERE tenant_id = $1 AND purchase_order_id = $2`, [w.tenant.id, order.id]));
  const paid = Number(await db.value(`SELECT count(*)::int FROM finance.vendor_payments WHERE tenant_id = $1 AND purchase_order_id = $2`, [w.tenant.id, order.id]));
  await bug(['J-06', 'RPT-F-6'], {
    symptom: async () => {
      expect(second.status).toBe(201);
      expect(billed).toBe('71476000');
      expect(paid).toBe(2);
      expect(paidGross).toBe('71476000');
    },
    fixed: async () => {
      // refused at submission, or flagged with Pay blocked: either way no more is paid than the order is worth
      expect(BigInt(paidGross) <= BigInt(order.gross)).toBe(true);
      expect(paidGross).toBe('21476000');
    },
  });
});

test('T-MNY-052 · A bill against a draft order cannot be paid', { tag: ['@bug'] }, async ({ testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'C', testId);
  const draft = await makeOrder(w, vendor, { state: 'draft' });
  await vendorLoginFor(w, vendor);
  const res = await api(w.login?.email ?? '').post<{ id: string }>('/api/v1/portal/vendor/bills', { purchaseOrderId: draft.id, billNumber: `KB/${testId}/1`, amountClaimed: RS(59_000), narrative: 'Running bill' });
  await expectApiNotThrottled();
  let payment: number | null = null;
  if (res.status === 201) {
    const ack = await as(w, 'finance').post(`/api/v1/purchase-orders/bills/${res.body.id}/acknowledge`, { taxableAmount: RS(50_000), gstAmount: RS(9_000), dueOn: T });
    if (ack.status === 200) payment = (await payBillApi(w, res.body.id, T)).status;
  }
  const rows = Number(await db.value(`SELECT count(*)::int FROM procurement.vendor_bills WHERE tenant_id = $1 AND purchase_order_id = $2`, [w.tenant.id, draft.id]));
  await bug('CF-PTL-03', {
    symptom: async () => {
      expect(res.status).toBe(201);
      expect(payment).toBe(201);
      expect(rows).toBe(1);
    },
    fixed: async () => {
      // an order that is not approved is refused as a conflict (a bill against another vendor's order is not here: 404, CF-RG-41)
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT' });
      expect(rows).toBe(0);
    },
  });
});

test('T-MNY-057 · The Tally voucher\'s sign convention matches the connector\'s probe', { tag: ['@bug'] }, async ({ testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'N', taxable: RS(100_000), gst: RS(18_000) });
  const voucher = await payOk(w, bill.id, T);
  const rows = await tallyRowsFor(w, voucher.number);
  expect(rows.length).toBe(1);
  await expectApiNotThrottled();
  const xml = rows[0]?.xml ?? '';
  // each ledger entry: ISDEEMEDPOSITIVE then AMOUNT, as `cog-tally-connector/probes/07-import-once.xml` pairs them
  const entries = [...xml.matchAll(/<ISDEEMEDPOSITIVE>(Yes|No)<\/ISDEEMEDPOSITIVE>\s*<AMOUNT>(-?[0-9.]+)<\/AMOUNT>/g)].map((m) => ({ yes: m[1] === 'Yes', amount: m[2] ?? '' }));
  expect(entries.length).toBe(2);
  // the expense and the bank: ₹1,18,000.00 each way, in rupees as Tally takes them
  for (const e of entries) expect(e.amount.replace(/^-/, '')).toMatch(/^118000(\.0{1,2})?$/);
  const yes = entries.filter((e) => e.yes);
  const no = entries.filter((e) => !e.yes);
  expect([yes.length, no.length]).toEqual([1, 1]);
  await bug('RPT-D-7', {
    symptom: async () => {
      expect(yes.map((e) => e.amount.startsWith('-'))).toEqual([false]);
      expect(no.map((e) => e.amount.startsWith('-'))).toEqual([true]);
    },
    fixed: async () => {
      expect(yes.map((e) => e.amount.startsWith('-'))).toEqual([true]);
      expect(no.map((e) => e.amount.startsWith('-'))).toEqual([false]);
    },
  });
});

test('T-MNY-059 · Pay E2: an impossible date is refused, and no number is taken', async ({ testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const before = await seriesRow(w, 'payment_voucher');
  const payments = await paymentCount(w);
  const res = await payBillApi(w, bill.id, '2027-02-30');
  await expectApiNotThrottled();
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Invalid ISO date' });
  expect(await paymentOfBill(w, bill.id)).toBeNull();
  expect(await paymentCount(w)).toBe(payments);
  expect(await seriesRow(w, 'payment_voucher')).toEqual(before);
});

test('T-MNY-066 · Pay E4: sales and zero-role are refused by the server', async ({ testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const before = await seriesRow(w, 'payment_voucher');
  const payments = await paymentCount(w);
  for (const role of ['sales', 'zero'] as const) {
    const res = await payBillApi(w, bill.id, T, 'UTR', role);
    expect(res.status, role).toBe(403);
    expect(res.body, role).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot pay bills.' });
  }
  await expectApiNotThrottled();
  expect(await paymentOfBill(w, bill.id)).toBeNull();
  expect(await paymentCount(w)).toBe(payments);
  expect(await seriesRow(w, 'payment_voucher')).toEqual(before);
});

test('T-MNY-118 · Retention is released to the vendor who holds the order now', { tag: ['@bug'] }, async ({ testId }) => {
  const w = await world();
  const c = await makeVendor(w, 'C', testId);
  const i = await makeVendor(w, 'I', testId);
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000), vendor: c });
  const holding = await recordHolding(w, bill.orderId, 500);
  await payOk(w, bill.id, T);
  const read = expectStatus(await as(w, 'proc').get<{ version: number; number: string }>(`/api/v1/purchase-orders/${bill.orderId}`), 200, 'the order');
  // the one line `makeOrder` raised, sent back in full as the route requires
  const lines = [{ description: 'Gypsum partition and false ceiling, as per BOQ', hsnSac: '9954', quantityWhole: 1, quantityMillionths: 0, unitRate: RS(500_000), gstRate: 0 }];
  const change = await as(w, 'proc').patch(`/api/v1/purchase-orders/${bill.orderId}`, { number: read.number, vendorId: i.id, lines, expectedVersion: read.version });
  const release = await releaseApi(w, holding.id, T);
  await expectApiNotThrottled();
  expect(release.status).toBe(201);
  const row = await paymentById(w, String(release.body['id']));
  await bug('RPT-D-16', {
    symptom: async () => {
      // the vendor change is accepted and the voucher still names the vendor copied at recording
      expect(change.status).toBe(200);
      expect(row.payeePan).toBe(c.pan);
      expect(String(await db.value(`SELECT vendor_id::text FROM finance.vendor_payments WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, row.id]))).toBe(c.id);
    },
    fixed: async () => {
      if (change.status < 300) {
        expect(String(await db.value(`SELECT vendor_id::text FROM finance.vendor_payments WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, row.id]))).toBe(i.id);
      } else {
        expect(change.status).toBe(409);
      }
    },
  });
});
