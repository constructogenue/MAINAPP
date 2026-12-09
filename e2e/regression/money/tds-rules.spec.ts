import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { blockedBehind, whileHolding } from '../support/db';
import { expectStatus } from '../support/api';
import { gstinCheckChar, todayIST } from '../support/ids';
import { portalLogin } from '../support/tenants';
import {
  PROVISION,
  ownWorld,
  as,
  userOf,
  fxBill,
  makeVendor,
  makeOrder,
  setTdsProfile,
  declareTransporter,
  recordHolding,
  paymentOfBill,
  paymentById,
  payOk,
  seriesRow,
  expectApiNotThrottled,
  payBillApi,
  payViaUi,
  payRefused,
  voucherUrl,
  open,
  pane,
  fact,
  quarterOf,
  monthOf,
  submitBill,
  acknowledgeBill,
  type VendorRef,
  RS,
} from './_helpers';

/**
 * T-MNY-074 to -084: what a payment deducts (194C thresholds, payee class, no
 * PAN, transporter declarations, the aggregate by PAN) and what the vendor
 * portal says about it. Provisional rates and thresholds until the CA sign-off
 * (ADR-0014): every figure is what the plan prints today.
 *
 * The year-to-date is keyed on the vendor, so each test builds vendors of its
 * own and none depends on another's payments.
 */

const world = ownWorld('tds');

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const T = todayIST();

test('T-MNY-074 · 194C single payment: exactly ₹30,000.00 is not deducted (W3)', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: '3000000', gst: '540000' });
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await payViaUi(page, bill, T);
  await expectNotThrottled(page);
  await expect(fact(pane(page), 'Tax deducted')).toContainText('₹0.00');
  await expect(fact(pane(page), 'Tax deducted')).toContainText('Below the threshold');
  const row = await paymentById(w, id);
  expect([row.tds, row.base, row.reason, row.rateBp]).toEqual(['0', '0', 'below_threshold', null]);
  await page.reload();
  await expect(fact(pane(page), 'Tax deducted')).toContainText('Below the threshold');
});

test('T-MNY-075 · 194C single payment: ₹30,000.01 is deducted in full (W3)', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: '3000001', gst: '540000' });
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await payViaUi(page, bill, T);
  await expect(fact(pane(page), 'Tax deducted')).toContainText('₹600.00 · 194C at 2%');
  const row = await paymentById(w, id);
  expect([row.tds, row.base, row.reason]).toEqual(['60000', '3000001', 'deducted']);
});

test('T-MNY-076 · 194C aggregate: the payment that crosses ₹1,00,000 catches up the year (W4)', async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'C', testId);
  const bills = [];
  for (const [n, taxable] of ['2500000', '2500000', '2500000', '2500000', '1000000'].entries()) {
    bills.push(await fxBill(w, testId, { kind: 'C', taxable, gst: taxable === '1000000' ? '180000' : '450000', vendor, number: `KB/${testId}/${String(n + 1)}` }));
  }
  const ids: string[] = [];
  for (const bill of bills.slice(0, 4)) ids.push((await payOk(w, bill.id, T)).id);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const fifth = await payViaUi(page, bills[4]!, T);
  await expect(fact(pane(page), 'Tax deducted')).toContainText('₹2,200.00');
  for (const id of ids) {
    const row = await paymentById(w, id);
    expect([row.tds, row.base, row.reason]).toEqual(['0', '0', 'below_threshold']);
  }
  const row = await paymentById(w, fifth);
  expect([row.base, row.tds, row.reason]).toEqual(['11000000', '220000', 'deducted']);
  // vouchers 1 to 4 each read "Below the threshold"
  for (const id of ids) {
    await open(page, voucherUrl(vendor.id, id));
    await expect(fact(pane(page), 'Tax deducted')).toContainText('Below the threshold');
  }
});

test('T-MNY-077 · 194C: an individual contractor is deducted at 1% (W5)', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'I', taxable: '5000000', gst: '900000' });
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await payViaUi(page, bill, T);
  await expect(fact(pane(page), 'Tax deducted')).toContainText('₹500.00 · 194C at 1%');
  const row = await paymentById(w, id);
  expect([row.payeeClass, row.rateBp, row.tds]).toEqual(['individual_huf', 100, '50000']);
});

test('T-MNY-078 · No PAN: s.206AA\'s 20% applies, and the voucher says why (W5)', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'X', taxable: '5000000', gst: '900000' });
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await payViaUi(page, bill, T);
  await expect(fact(pane(page), 'Paid to')).toHaveText(`${bill.vendor.name} · no PAN on file`);
  await expect(fact(pane(page), 'Tax deducted')).toContainText('₹10,000.00 · 194C at 20%');
  await expect(fact(pane(page), 'Tax deducted')).toContainText('Deducted at the no-PAN rate');
  const row = await paymentById(w, id);
  expect([row.rateBp, row.tds, row.reason, row.payeePan]).toEqual([2000, '1000000', 'higher_rate_no_valid_pan', null]);
});

test('T-MNY-079 · A PAN that contradicts the recorded constitution blocks the payment', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  // a company's PAN (4th character C) on a vendor recorded as an individual
  const vendor = await makeVendor(w, 'C', testId);
  await setTdsProfile(w, vendor.id, { section: '194C', constitution: 'individual' });
  const bill = await fxBill(w, testId, { kind: 'C', taxable: '5000000', gst: '900000', vendor });
  const page = await asUser(userOf(w.tenant, 'finance'));
  await expectNotThrottled(page);
  await bug('RPT-D-18', {
    symptom: async () => {
      const id = await payViaUi(page, bill, T);
      const row = await paymentById(w, id);
      expect([row.rateBp, row.tds]).toEqual([100, '50000']);
    },
    fixed: async () => {
      await payRefused(page, bill, T);
      expect(await paymentOfBill(w, bill.id)).toBeNull();
    },
  });
});

test('T-MNY-080 · Transporter declaration: nothing is deducted on goods-carriage work', async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'T', testId);
  await declareTransporter(w, vendor);
  const bill = await fxBill(w, testId, { kind: 'T', taxable: RS(50_000), gst: RS(9_000), vendor });
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await payViaUi(page, bill, T);
  await expect(fact(pane(page), 'Tax deducted')).toContainText('Transporter declaration on file');
  await expect(fact(pane(page), 'Tax deducted')).toContainText('₹0.00');
  const row = await paymentById(w, id);
  expect([row.reason, row.tds]).toEqual(['transporter_declaration', '0']);
  const q26 = await as(w, 'finance').get<{ status: string; rows: Array<{ paymentNumber: string; remark: string | null }> }>(`/api/v1/money/tds/26q?quarter=${quarterOf(monthOf(T))}`);
  expect(q26.status).toBe(200);
  expect(q26.body.rows.find((r) => r.paymentNumber === row.number)?.remark).toBe('T');
});

test('T-MNY-081 · Transporter declaration: its exemption does not extend to other work (CA-dependent)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  // The fixed branch waits for the CA's answer (M2.5): it is the plan's, not asserted as a rule.
  const w = await world();
  const vendor = await makeVendor(w, 'T', testId);
  await declareTransporter(w, vendor);
  const order = await makeOrder(w, vendor);
  const bill = await submitBill(w, vendor, order, { billNumber: `KB/${testId}/1`, claimedPaise: RS(59_000), narrative: 'Carpentry, not transport' });
  await acknowledgeBill(w, bill, RS(50_000), RS(9_000), T);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await payViaUi(page, bill, T);
  await expectNotThrottled(page);
  await bug('RPT-D-19', {
    symptom: async () => {
      const row = await paymentById(w, id);
      expect([row.tds, row.reason]).toEqual(['0', 'transporter_declaration']);
    },
    fixed: async () => {
      const row = await paymentById(w, id);
      expect([row.tds, row.rateBp]).toEqual(['100000', 200]);
    },
  });
});

/** A GSTIN in Karnataka that carries this PAN and its check character (D-05): a second record under one PAN is then refused by D-02's 409, not by the GSTIN's own rule. */
const gstinOfPan = (pan: string): string => {
  const body = `29${pan}1Z`;
  return `${body}${gstinCheckChar(body)}`;
};

test('T-MNY-082 · The 194C aggregate follows the PAN, not the vendor record', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const v1 = await makeVendor(w, 'C', testId);
  // a second record with the same PAN (D-02: nothing refuses it today)
  if (v1.pan === null) throw new Error('the vendor of a kind has no PAN');
  const created = await as(w, 'proc').post<{ id: string }>('/api/v1/purchase-orders/vendors', { name: `${v1.name} (second record)`, code: `${v1.code}-2`.slice(0, 64), gstin: gstinOfPan(v1.pan), pan: v1.pan });
  if (!isOpen('D-02')) {
    // D-02 fixed: a second record under one PAN is refused, so there is no second record to aggregate
    expect(created.status).toBe(409);
    return;
  }
  expect(created.status).toBe(201);
  const second = expectStatus(created, 201, 'a second vendor record with the same PAN');
  await setTdsProfile(w, second.id, { section: '194C', constitution: 'company' });
  const v2: VendorRef = { id: second.id, name: `${v1.name} (second record)`, code: `${v1.code}-2`, kind: 'C', pan: v1.pan };
  for (let n = 1; n <= 4; n += 1) {
    const b = await fxBill(w, testId, { kind: 'C', taxable: '2500000', gst: '450000', vendor: v1, number: `KB/${testId}/${String(n)}` });
    await payOk(w, b.id, T);
  }
  const bill2 = await fxBill(w, testId, { kind: 'C', taxable: '2500000', gst: '450000', vendor: v2, number: `KB/${testId}/5` });
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await payViaUi(page, bill2, T);
  await expectNotThrottled(page);
  await bug('RPT-A-6', {
    symptom: async () => {
      const row = await paymentById(w, id);
      expect([row.reason, row.tds]).toEqual(['below_threshold', '0']);
    },
    fixed: async () => {
      const row = await paymentById(w, id);
      expect([row.base, row.tds]).toEqual(['12500000', '250000']);
    },
  });
});

// Deterministic by construction, not by luck. Paying reads the vendor's year-to-date (`yearSoFar`) and only afterwards takes
// the tenant's `payment_voucher` row in `procurement.number_series` (`allocateNumber`). The test holds that row `FOR UPDATE`
// (`whileHolding`), fires both payments, waits until both are queued behind the holder (`blockedBehind` counts transitively),
// and only then lets go. So the two overlap on every run. Without the lock on the year both have read it before either has
// written, which is the symptom this row asserted while RPT-D-8 was open: this row is what proves the lock.
// Under a correct fix (a vendor or PAN lock taken before the year-to-date read) the first request takes that lock, reads,
// and queues at the number series behind the holder; the second queues at the vendor lock behind the first. Both are
// still counted by `blockedBehind(holder)` (the second transitively), so the same wait of 2 serves both branches.
// Plan deviation: finance ×2 as the plan says, from one login; the second payer is the same person.
test('T-MNY-083 · Two concurrent payments cannot both slip under the aggregate', { tag: ['@bug'] }, async ({ testId }) => {
  const w = await world();
  const bills = async (vendorTag: string) => {
    const vendor = await makeVendor(w, 'C', testId, vendorTag);
    for (let n = 1; n <= 3; n += 1) {
      const b = await fxBill(w, testId, { kind: 'C', taxable: '2500000', gst: '450000', vendor, number: `KB/${testId}/${vendorTag}${String(n)}` });
      await payOk(w, b.id, T);
    }
    const d = await fxBill(w, testId, { kind: 'C', taxable: '2500000', gst: '450000', vendor, number: `KB/${testId}/${vendorTag}D` });
    const e = await fxBill(w, testId, { kind: 'C', taxable: '2500000', gst: '450000', vendor, number: `KB/${testId}/${vendorTag}E` });
    return { d, e };
  };
  // the sequential control: the same bills paid one after the other. D stays under the aggregate, E catches the year up.
  const control = await bills('c');
  await payOk(w, control.d.id, T);
  await payOk(w, control.e.id, T);
  const cd = await paymentOfBill(w, control.d.id);
  const ce = await paymentOfBill(w, control.e.id);
  expect([cd?.tds, cd?.base, cd?.reason]).toEqual(['0', '0', 'below_threshold']);
  expect([ce?.tds, ce?.base, ce?.reason]).toEqual(['250000', '12500000', 'deducted']);
  // the series row now exists, so there is a row to hold
  expect((await seriesRow(w, 'payment_voucher')).last).toBeGreaterThan(0);

  const race = await bills('r');
  const results = await whileHolding(
    'fence the 194C year-to-date read before either payment takes the voucher series (RPT-D-8)',
    w.tenant.id,
    `SELECT 1 FROM procurement.number_series WHERE tenant_id = $1 AND module_type = 'payment_voucher' FOR UPDATE`,
    [],
    async (holder) => {
      const pd = payBillApi(w, race.d.id, T, 'UTR D', 'finance');
      const pe = payBillApi(w, race.e.id, T, 'UTR E', 'finance');
      await expect.poll(async () => blockedBehind(holder), { timeout: 15_000, message: 'both payments should be queued behind the held voucher series' }).toBe(2);
      return [pd, pe] as const;
    },
  );
  const [rd, re] = await Promise.all(results);
  await expectApiNotThrottled();
  expect([rd.status, re.status]).toEqual([201, 201]);
  const pd = await paymentOfBill(w, race.d.id);
  const pe = await paymentOfBill(w, race.e.id);
  await bug('RPT-D-8', {
    symptom: async () => {
      expect([pd?.tds, pd?.base, pd?.reason]).toEqual(['0', '0', 'below_threshold']);
      expect([pe?.tds, pe?.base, pe?.reason]).toEqual(['0', '0', 'below_threshold']);
    },
    fixed: async () => {
      const both = [pd, pe];
      const caught = both.filter((x) => x?.base === '12500000' && x.tds === '250000' && x.reason === 'deducted');
      const other = both.filter((x) => x?.base === '0' && x.tds === '0' && x.reason === 'below_threshold');
      expect(caught.length).toBe(1);
      expect(other.length).toBe(1);
    },
  });
});

test('T-MNY-084 · The vendor portal gives one answer on TDS', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'C', testId);
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000), vendor });
  await recordHolding(w, bill.orderId, 500);
  await payOk(w, bill.id, T);
  const login = await portalLogin(w.tenant, 'vendor', vendor.id, `Kaveri ${testId}`);
  const portal = await asUser(login.email, 'vendor-portal');
  await portal.goto('/payments');
  await expectNotThrottled(portal);
  const figure = portal.locator('dl.kv dd').filter({ hasText: '₹1,000.00 · 194C at 2%' });
  await expect(portal.getByText('Tax deducted', { exact: true })).toHaveCount(1);
  const figureShown = (await figure.count()) > 0;
  await portal.goto('/');
  const notice = portal.getByText('No TDS figure and no retention figure appears on this portal');
  const noticeShown = (await notice.count()) > 0;
  await bug('J-10', {
    // one answer is wrong: the Orders tab says no figure appears while Payments shows one
    symptom: async () => {
      expect(figureShown).toBe(true);
      expect(noticeShown).toBe(true);
      await portal.goto('/payments');
      await expect(figure).toContainText('Provisional');
    },
    // either answer may be what is fixed (the notice goes, or the figure does), but they may not contradict
    fixed: async () => {
      expect(figureShown && noticeShown).toBe(false);
    },
  });
});
