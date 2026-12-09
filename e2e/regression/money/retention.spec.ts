import { test, expect } from '../support/fixtures';
import {
  bug,
} from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { rerouteActionsToDead } from '../support/dead-api';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { financialYear, isoDate, todayIST } from '../support/ids';
import {
  PROVISION,
  WIDE,
  RS,
  UNREACHABLE,
  ownWorld,
  freshWorld,
  as,
  userOf,
  formDrawnForRole,
  reachesModule,
  listCard,
  refusedInput,
  fxBill,
  makeVendor,
  makeOrder,
  recordHolding,
  payOk,
  open,
  pane,
  fact,
  applyFilter,
  listTable,
  inr,
  statOf,
  refusalOf,
  confirmationOf,
  stripRequired,
  expectNoCrash,
  waitAnswered,
  extraStaff,
  saveCurrentAsView,
  openRecordForm,
  chooseOrder,
  openHolding,
  releaseForm,
  releaseApi,
  holdingCount,
  holdingRows,
  paymentById,
  paymentsOfOrder,
  seriesRow,
  nextNumber,
  lastYearEnd,
  tallyRowsFor,
  tallyCount,
  countPosts,
  openPayPane,
  fillPay,
  type BillRef,
  type World,
  paymentOfBill,
} from './_helpers';

/**
 * T-MNY-013, -014, -097 to -104, -106, -108 to -116, -119, -120: Retention
 * (`/retention`): recording a holding, the list, the holding pane and releasing
 * what is held as a voucher.
 *
 * Own tenant per worker; one worker runs its tests one at a time, so the tenant
 * figures T-MNY-013 compares with the database cannot move under it. T-MNY-107
 * and -117 need 55 holdings and vouchers (`paging.spec.ts`), T-MNY-118 is an API
 * row (`money.api.spec.ts`), T-MNY-105 is the empty tenant (`empty.spec.ts`).
 */

const world = ownWorld('retention');

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const T = todayIST();
const EARLIER = isoDate(-3);

/** A V-C bill with a 5% holding recorded before it is paid and the payment made: ₹2,950.00 is held. */
async function heldBill(w: World, testId: string, tag = ''): Promise<{ bill: BillRef; holdingId: string }> {
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000), ...(tag === '' ? {} : { tag, number: `KB/${testId}/${tag}` }) });
  const holding = await recordHolding(w, bill.orderId, 500);
  await payOk(w, bill.id, EARLIER);
  return { bill, holdingId: holding.id };
}

test('T-MNY-013 · Retention renders for finance', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const { bill } = await heldBill(w, testId);
  const finance = as(w, 'finance');
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, '/retention');
  await expectNotThrottled(page);
  const n = await holdingCount(w);
  const withheld = String(await db.value(`SELECT coalesce(sum(retention_withheld) FILTER (WHERE kind = 'bill'), 0)::text FROM finance.vendor_payments WHERE tenant_id = $1`, [w.tenant.id]));
  const released = String(await db.value(`SELECT coalesce(sum(net_paid) FILTER (WHERE kind = 'retention_release'), 0)::text FROM finance.vendor_payments WHERE tenant_id = $1`, [w.tenant.id]));
  const held = String(BigInt(withheld) - BigInt(released));
  const api = expectStatus(await finance.get<{ summary: { held: string; released: string; holdings: number } }>('/api/v1/money/retention'), 200, 'retention').summary;
  expect(api).toEqual({ held, released, holdings: n });
  await expect(page.locator('main h1')).toContainText('All holdings');
  await expect(page.locator('main header.pgh')).toContainText(`withheld from bills, released as payments · ${String(n)} ${n === 1 ? 'holding' : 'holdings'}`);
  await expect(statOf(page, 'Held now').locator('.v')).toHaveText(inr(held));
  // D-18: the "Released" tile prints the money out with a minus sign
  await bug('D-18', {
    symptom: async () => {
      await expect(statOf(page, 'Released').locator('.v')).toHaveText(`−${inr(released)}`);
    },
    fixed: async () => {
      await expect(statOf(page, 'Released').locator('.v')).toHaveText(inr(released));
    },
  });
  await expect(statOf(page, 'Holdings').locator('.v')).toHaveText(String(n));
  await expect(listTable(page).locator('thead th:not(.check)')).toHaveText(['Order', 'Vendor', 'Rate', 'Stage', 'Held now']);
  const row = listTable(page).locator('tbody tr', { hasText: bill.orderNumber });
  await expect(row).toContainText(bill.vendor.name);
  await expect(row).toContainText('5%');
  await expect(row.locator('.pill')).toHaveText('Held');
  await expect(row).toContainText('₹2,950.00');
});

test('T-MNY-014 · Retention is closed to roles without the payments module', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  await heldBill(w, testId);
  for (const role of ['sales', 'zero'] as const) {
    const res = await as(w, role).get('/api/v1/money/retention');
    const page = await asUser(userOf(w.tenant, role));
    await open(page, '/retention');
    await expectNotThrottled(page);
    await bug('N-01', {
      symptom: async () => {
        expect(res.status, role).toBe(200);
        await expect(listTable(page), role).toHaveCount(1);
      },
      fixed: async () => {
        expect(res.status, role).toBe(403);
        await expect(listTable(page), role).toHaveCount(0);
      },
    });
  }
});

test('T-MNY-097 · Record a holding against an order', async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'I', testId);
  const order = await makeOrder(w, vendor);
  const before = await holdingCount(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRecordForm(page);
  await chooseOrder(form, order, vendor);
  await expect(form.locator('input[name="retentionPct"]')).toHaveValue('5');
  await form.getByRole('button', { name: 'Record holding' }).click();
  await expectNotThrottled(page);
  await expect(confirmationOf(form)).toHaveText('Recorded against the order.');
  const rows = await holdingRows(w, order.id);
  expect(rows).toEqual([{ id: rows[0]?.id ?? '', vendorId: vendor.id, rateBp: 500, stage: 'held' }]);
  expect(await holdingCount(w)).toBe(before + 1);
  const check = async (): Promise<void> => {
    const row = listTable(page).locator('tbody tr', { hasText: order.number });
    await expect(row).toContainText('5%');
    await expect(row.locator('.pill')).toHaveText('Held');
    await expect(row).toContainText('₹0.00');
  };
  await page.goto('/retention');
  await check();
  await page.reload();
  await check();
});

test('T-MNY-098 · Record holding E1: no order chosen', async ({ asUser, testId }) => {
  const w = await world();
  // an order to choose from, so the form is drawn
  await makeOrder(w, await makeVendor(w, 'I', testId));
  const before = await holdingCount(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRecordForm(page);
  await stripRequired(form.locator('select[name="purchaseOrderId"]'));
  await form.locator('select[name="purchaseOrderId"]').selectOption({ index: 0 });
  await form.getByRole('button', { name: 'Record holding' }).click();
  await expectNotThrottled(page);
  await expect(refusalOf(form)).toContainText('Choose the order money is held against.');
  expect(await holdingCount(w)).toBe(before);
});

test('T-MNY-099 · Record holding E2: a rate that is not a number', async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'I', testId);
  const order = await makeOrder(w, vendor);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRecordForm(page);
  await chooseOrder(form, order, vendor);
  await form.locator('input[name="retentionPct"]').fill('five');
  await form.getByRole('button', { name: 'Record holding' }).click();
  await expectNotThrottled(page);
  await expect(refusalOf(form)).toContainText('Retention rate: "five" is not a number');
  expect(await holdingRows(w, order.id)).toEqual([]);
});

test('T-MNY-100 · Record holding E3: above 100% is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'I', testId);
  const order = await makeOrder(w, vendor);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRecordForm(page);
  await chooseOrder(form, order, vendor);
  await form.locator('input[name="retentionPct"]').fill('100.01');
  await form.getByRole('button', { name: 'Record holding' }).click();
  await expectNotThrottled(page);
  await waitAnswered(page, form);
  await refusedInput(page, form, 'Retention rate', async () => {
    await expect(form.locator('input[name="retentionPct"]')).toHaveValue('100.01');
  });
  expect(await holdingRows(w, order.id)).toEqual([]);
});

test('T-MNY-101 · Record holding E4: roles without `approve_payment` cannot hold money back', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  for (const role of ['sales', 'proc'] as const) {
    const vendor = await makeVendor(w, 'I', `${testId}${role}`);
    const order = await makeOrder(w, vendor);
    const res = await as(w, role).post('/api/v1/purchase-orders/retention', { purchaseOrderId: order.id, retentionRateBp: 500 });
    // RPT-B-1 (S-26 was an instance of it). The plan fixes the status (403), not the message, so only the status and
    // the code are asserted in the fixed branch.
    await bug('RPT-B-1', {
      symptom: async () => {
        expect(res.status, role).toBe(201);
        expect((await holdingRows(w, order.id)).length, role).toBe(1);
      },
      fixed: async () => {
        expect(res.status, role).toBe(403);
        expect(res.body, role).toMatchObject({ code: 'FORBIDDEN' });
        expect(await holdingRows(w, order.id), role).toEqual([]);
      },
    });
    const page = await asUser(userOf(w.tenant, role));
    await open(page, '/retention?new=1');
    await expectNotThrottled(page);
    await formDrawnForRole(page.locator('#record form'), role, { card: listCard(page), reaches: await reachesModule(w, role, 'payments') });
  }
});

test('T-MNY-102 · Record holding E5: API unreachable', async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'I', testId);
  const order = await makeOrder(w, vendor);
  // page-level: the dead copy cannot read the orders or the holdings
  const dead = await asUser(userOf(w.tenant, 'finance'), 'web', { dead: true });
  await dead.goto('/retention?new=1');
  await expect(dead.getByText(UNREACHABLE)).toBeVisible();
  await expectNoCrash(dead);
  // form-level: the submit is answered by the dead copy
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRecordForm(page);
  await chooseOrder(form, order, vendor);
  await rerouteActionsToDead(page, 'web');
  await form.getByRole('button', { name: 'Record holding' }).click();
  await expect(refusalOf(form)).toContainText('The API is not reachable. Nothing was saved.');
  expect(await holdingRows(w, order.id)).toEqual([]);
});

test('T-MNY-103 · Record holding E7: a double click records one holding', async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'I', testId);
  const order = await makeOrder(w, vendor);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRecordForm(page);
  await chooseOrder(form, order, vendor);
  const posts = countPosts(page);
  await form.getByRole('button', { name: 'Record holding' }).dblclick();
  await expectNotThrottled(page);
  await expect(confirmationOf(form)).toHaveText('Recorded against the order.');
  // the button is disabled while the first submit is out: one POST, one holding, no refusal
  expect(posts()).toBe(1);
  await expect(refusalOf(form)).toHaveCount(0);
  expect((await holdingRows(w, order.id)).length).toBe(1);
  // a second holding for the same order, through the API, is refused and leaves the one row
  const again = await as(w, 'finance').post('/api/v1/purchase-orders/retention', { purchaseOrderId: order.id, retentionRateBp: 500 });
  expect(again.status).toBe(409);
  expect(again.body).toMatchObject({ code: 'CONFLICT', message: 'retention is already recorded against that purchase order' });
  expect((await holdingRows(w, order.id)).length).toBe(1);
});

test('T-MNY-104 · Record holding E8: a refusal keeps the rate typed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  await makeOrder(w, await makeVendor(w, 'I', testId));
  const page = await asUser(userOf(w.tenant, 'finance'));
  const form = await openRecordForm(page);
  await stripRequired(form.locator('select[name="purchaseOrderId"]'));
  await form.locator('select[name="purchaseOrderId"]').selectOption({ index: 0 });
  await form.locator('input[name="retentionPct"]').fill('7.5');
  await form.getByRole('button', { name: 'Record holding' }).click();
  await expectNotThrottled(page);
  await expect(refusalOf(form)).toContainText('Choose the order money is held against.');
  await bug('CF-PO-12', {
    symptom: async () => {
      await expect(form.locator('input[name="retentionPct"]')).toHaveValue('5');
    },
    fixed: async () => {
      await expect(form.locator('input[name="retentionPct"]')).toHaveValue('7.5');
    },
  });
});

test('T-MNY-106 · Retention L3: the Stage filter, Held and Released', async ({ asUser, testId }) => {
  const w = await world();
  const finance = as(w, 'finance');
  const releasedOne = await heldBill(w, testId, 'R');
  expectStatus(await releaseApi(w, releasedOne.holdingId, EARLIER), 201, 'release');
  const heldOne = await heldBill(w, testId, 'H');
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/retention');
  await expectNotThrottled(page);
  await applyFilter(page, 'Stage', { label: 'Held' });
  await expect(page.locator('main .chips .tag')).toContainText('Held');
  await expect(listTable(page).locator('tbody tr', { hasText: heldOne.bill.orderNumber })).toHaveCount(1);
  await expect(listTable(page).locator('tbody tr', { hasText: releasedOne.bill.orderNumber })).toHaveCount(0);
  await expect(listTable(page).locator('tbody tr .pill')).not.toContainText(['Released']);
  const heldCount = await db.value(`SELECT count(*)::int FROM procurement.retention_holdings WHERE tenant_id = $1 AND stage = 'held'`, [w.tenant.id]);
  expect(expectStatus(await finance.get<{ count: number }>('/api/v1/money/retention?stage=held'), 200, 'held').count).toBe(heldCount);
  await applyFilter(page, 'Stage', { label: 'Released' });
  await expect(page.locator('main .chips .tag')).toContainText('Released');
  await expect(listTable(page).locator('tbody tr', { hasText: releasedOne.bill.orderNumber }).locator('.pill')).toHaveText('Released');
  await expect(listTable(page).locator('tbody tr', { hasText: heldOne.bill.orderNumber })).toHaveCount(0);
  const releasedCount = await db.value(`SELECT count(*)::int FROM procurement.retention_holdings WHERE tenant_id = $1 AND stage = 'released'`, [w.tenant.id]);
  expect(expectStatus(await finance.get<{ count: number }>('/api/v1/money/retention?stage=released'), 200, 'released').count).toBe(releasedCount);
});

test('T-MNY-108 · Retention L6: a new holding appears, and says nothing is withheld yet', async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'I', testId);
  const order = await makeOrder(w, vendor);
  const holding = await recordHolding(w, order.id, 500);
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/retention');
  await expectNotThrottled(page);
  await expect(listTable(page).locator('tbody tr', { hasText: order.number })).toHaveCount(1);
  const p = await openHolding(page, holding.id);
  await expect(p).toContainText('Nothing withheld yet: retention is withheld as this order’s bills are paid.');
  await expect(p.getByRole('button', { name: 'Release retention' })).toHaveCount(0);
  const item = expectStatus(await as(w, 'finance').get<{ items: Array<{ id: string; canRelease: boolean }> }>('/api/v1/money/retention'), 200, 'positions').items.find((i) => i.id === holding.id);
  expect(item?.canRelease).toBe(false);
});

test('T-MNY-109 · Retention L7: a read failure is not "No retention recorded"', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'), 'web', { dead: true });
  await page.goto('/retention');
  await expect(page.getByText(UNREACHABLE)).toBeVisible();
  await expect(page.getByText('No retention recorded')).toHaveCount(0);
});

test('T-MNY-110 · Retention: the holding pane', async ({ asUser, testId }) => {
  const w = await world();
  const { bill, holdingId } = await heldBill(w, testId);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openHolding(page, holdingId);
  await expectNotThrottled(page);
  await expect(p.locator('h2.pane-t')).toContainText(bill.orderNumber);
  await expect(p.locator('h2.pane-t .pill')).toHaveText('Held');
  await expect(p.locator('.pane-h small')).toHaveText(`${bill.vendor.name} · KOR-01`);
  await expect(p.locator('.pane-h small a')).toHaveAttribute('href', `/projects/${w.project.id}`);
  await expect(p.locator('.figbox .fig')).toHaveText('₹2,950.00');
  await expect(fact(p, 'Rate held')).toHaveText('5%');
  await expect(fact(p, 'Withheld from bills')).toHaveText('₹2,950.00');
  await expect(fact(p, 'Released')).toHaveText('₹0.00');
  await expect(p.getByRole('button', { name: 'Release retention' })).toHaveCount(1);
});

test('T-MNY-111 · Flow: release retention as a voucher with nothing deducted', async ({ asUser, testId }) => {
  const w = await world();
  const { bill, holdingId } = await heldBill(w, testId);
  const number = await nextNumber(w, 'payment_voucher');
  const tallyBefore = await tallyCount(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await releaseForm(page, holdingId);
  await p.locator('input[name="releasedOn"]').fill(T);
  await p.locator('input[name="reference"]').fill('NEFT N2026RET01');
  await p.getByRole('button', { name: 'Release retention', exact: true }).click();
  await expect(page).toHaveURL(/\/money\/payments\?payment=[0-9a-f-]{36}$/);
  await expectNotThrottled(page);
  const id = new URL(page.url()).searchParams.get('payment') ?? '';
  const voucher = pane(page);
  await expect(voucher.locator('h2.pane-t')).toContainText(`Payment voucher ${number}`);
  await expect(fact(voucher, 'Released')).toHaveText('Retention held against the order');
  await expect(fact(voucher, 'Tax deducted')).toHaveText(/^₹0\.00\s*Retention released$/);
  await expect(fact(voucher, 'Net paid')).toHaveText('₹2,950.00');
  await expect(listTable(page).locator('tbody tr', { hasText: number })).toContainText('Retention released');
  const row = await paymentById(w, id);
  expect([row.kind, row.gross, row.net, row.tds, row.provisional, row.reason]).toEqual(['retention_release', '295000', '295000', '0', false, 'retention_release']);
  expect((await holdingRows(w, bill.orderId))[0]?.stage).toBe('released');
  expect(await tallyRowsFor(w, number)).toEqual([]);
  expect(await tallyCount(w)).toBe(tallyBefore);
  await page.reload();
  await expect(fact(pane(page), 'Net paid')).toHaveText('₹2,950.00');
});

test('T-MNY-112 · Release E1: an empty Released on', async ({ asUser, testId }) => {
  const w = await world();
  const { bill, holdingId } = await heldBill(w, testId);
  const payments = await paymentsOfOrder(w, bill.orderId);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await releaseForm(page, holdingId);
  await stripRequired(p.locator('input[name="releasedOn"]'));
  await p.getByRole('button', { name: 'Release retention', exact: true }).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText('The date it was released is required.');
  expect((await holdingRows(w, bill.orderId))[0]?.stage).toBe('held');
  expect(await paymentsOfOrder(w, bill.orderId)).toEqual(payments);
});

test('T-MNY-113 · Release E4: procurement is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const { bill, holdingId } = await heldBill(w, testId);
  const res = await releaseApi(w, holdingId, EARLIER, 'NEFT', 'proc');
  expect(res.status).toBe(403);
  expect(res.body).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot release retention.' });
  expect((await holdingRows(w, bill.orderId))[0]?.stage).toBe('held');
  const page = await asUser(userOf(w.tenant, 'proc'));
  const p = await openHolding(page, holdingId);
  await expectNotThrottled(page);
  await formDrawnForRole(p.getByRole('button', { name: 'Release retention' }), 'proc');
});

test('T-MNY-114 · Release E6: a stale second release is refused', async ({ asUser, testId }) => {
  const w = await world();
  const { bill, holdingId } = await heldBill(w, testId);
  const before = await seriesRow(w, 'payment_voucher');
  const a = await asUser(userOf(w.tenant, 'finance'));
  const b = await asUser(userOf(w.tenant, 'finance'));
  const pa = await releaseForm(a, holdingId);
  const pb = await releaseForm(b, holdingId);
  await pa.locator('input[name="releasedOn"]').fill(EARLIER);
  await pa.getByRole('button', { name: 'Release retention', exact: true }).click();
  await expect(a).toHaveURL(/\/money\/payments\?payment=/);
  await pb.locator('input[name="releasedOn"]').fill(EARLIER);
  await pb.getByRole('button', { name: 'Release retention', exact: true }).click();
  await expectNotThrottled(b);
  await expect(refusalOf(pb)).toContainText('This retention has already been released.');
  expect((await paymentsOfOrder(w, bill.orderId)).filter((p) => p.kind === 'retention_release').length).toBe(1);
  expect((await seriesRow(w, 'payment_voucher')).last).toBe(before.last + 1);
});

test('T-MNY-115 · Release E7: a double click releases once', async ({ asUser, testId }) => {
  const w = await world();
  const { bill, holdingId } = await heldBill(w, testId);
  const before = await seriesRow(w, 'payment_voucher');
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await releaseForm(page, holdingId);
  await p.locator('input[name="releasedOn"]').fill(EARLIER);
  await p.getByRole('button', { name: 'Release retention', exact: true }).dblclick();
  await expect(page).toHaveURL(/\/money\/payments\?payment=/);
  await expectNotThrottled(page);
  expect((await paymentsOfOrder(w, bill.orderId)).filter((r) => r.kind === 'retention_release').length).toBe(1);
  expect((await seriesRow(w, 'payment_voucher')).last).toBe(before.last + 1);
});

test('T-MNY-116 · Release E3: a release dated in another year blocks later vouchers', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const fw = await freshWorld(testInfo, 'fy116');
  const withheld = await fxBill(fw, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000), number: `KB/${testId}/W` });
  const holding = await recordHolding(fw, withheld.orderId, 500);
  const fyT = financialYear(T);
  // a date after today is refused (T-NFR-235), so the other year is the last one
  const lastEnd = lastYearEnd(T);
  const fyL = financialYear(lastEnd);
  const payment = await payOk(fw, withheld.id, T);
  expect(payment.number).toBe(`PV/${fyT}/0001`);
  const later = await fxBill(fw, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/L` });
  const page = await asUser(userOf(fw.tenant, 'finance'));
  const p = await releaseForm(page, holding.id);
  await p.locator('input[name="releasedOn"]').fill(lastEnd);
  await p.getByRole('button', { name: 'Release retention', exact: true }).click();
  await expect(page).toHaveURL(/\/money\/payments\?payment=/);
  const releaseId = new URL(page.url()).searchParams.get('payment') ?? '';
  expect((await paymentById(fw, releaseId)).number).toBe(`PV/${fyL}/0001`);
  const pay = await openPayPane(page, later);
  await fillPay(pay, T);
  await pay.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  await expectNotThrottled(page);
  await bug(['CF-MNY-01', 'RPT-D-5'], {
    symptom: async () => {
      await expect(refusalOf(pay)).toContainText('That change conflicts with the current state of the record.');
      expect(await paymentOfBill(fw, later.id)).toBeNull();
    },
    fixed: async () => {
      await expect(page).toHaveURL(/\/money\/payments\?payment=/);
      expect((await paymentsOfOrder(fw, later.orderId))[0]?.number).toBe(`PV/${fyT}/0002`);
    },
  });
});

test('T-MNY-119 · Retention: a chip\'s × under a saved view removes the filter', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const owner = await extraStaff(w, 'finance', testId);
  const heldOne = await heldBill(w, testId, 'H');
  const releasedOne = await heldBill(w, testId, 'R');
  expectStatus(await releaseApi(w, releasedOne.holdingId, EARLIER), 201, 'release');
  const page = await asUser(owner);
  await open(page, '/retention');
  await applyFilter(page, 'Stage', { label: 'Held' });
  await saveCurrentAsView(page, `Held ${testId}`);
  await expect(page).toHaveURL(/\/retention\?view=/);
  await expectNotThrottled(page);
  await page.locator('main .chips .tag').getByRole('link', { name: 'Remove the filter Stage: Held' }).click();
  await bug('CF-CRM-11', {
    symptom: async () => {
      await expect(page.locator('main .chips .tag')).toContainText('Held');
      await expect(listTable(page).locator('tbody tr', { hasText: releasedOne.bill.orderNumber })).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.locator('main .chips')).toHaveCount(0);
      await expect(listTable(page).locator('tbody tr', { hasText: releasedOne.bill.orderNumber })).toHaveCount(1);
      await expect(listTable(page).locator('tbody tr', { hasText: heldOne.bill.orderNumber })).toHaveCount(1);
    },
  });
});

test('T-MNY-120 · Phone: tapping a holding scrolls to its pane', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const { bill, holdingId } = await heldBill(w, testId);
  const page = await asUser(userOf(w.tenant, 'admin'));
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, '/retention');
  await expectNotThrottled(page);
  await listTable(page).locator('tbody tr', { hasText: bill.orderNumber }).click();
  await expect(page).toHaveURL(new RegExp(`[?&]holding=${holdingId}`));
  await expect(pane(page)).toBeVisible();
  await bug('N-20', {
    symptom: async () => {
      await expect.poll(async () => page.evaluate(() => window.scrollY)).toBe(0);
    },
    fixed: async () => {
      await expect(pane(page)).toBeInViewport();
    },
  });
});
