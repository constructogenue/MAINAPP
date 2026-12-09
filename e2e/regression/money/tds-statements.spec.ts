import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import {
  bug,
} from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { expectStatus } from '../support/api';
import { db, companyVersion } from '../support/db';
import { financialYear, todayIST } from '../support/ids';
import {
  PROVISION,
  RS,
  ownWorld,
  freshWorld,
  as,
  userOf,
  fxBill,
  makeVendor,
  setTdsProfile,
  declareTransporter,
  recordHolding,
  payOk,
  open,
  inr,
  monthOf,
  quarterOf,
  type World,
  expectApiNotThrottled,
  bugAll,
} from './_helpers';

/**
 * T-MNY-010 to -012 and -174 to -182: Money › Tax deducted (`money/tds/page.tsx`):
 * the month's challan (ITNS 281, Sec 288B) and the quarter's 26Q.
 *
 * Provisional until the CA sign-off (ADR-0014); rounding per line waits for
 * CA-21. Every figure is what the plan prints today.
 *
 * Tenants (plan "Isolation"): a challan line is rounded per nature code, so
 * another payment in month M changes it. T-MNY-174, -175 and -176 each get a
 * tenant of their own, T-MNY-011 one without a TAN, and the rest share FX-TDS-d,
 * built once per worker, with four payments dated today: W1
 * (V-C, 194C), W3 (V-C, below the threshold), V-X (no PAN) and V-T (transporter).
 *
 * Plan deviation: the empty challan reads "Nothing deducted this month"
 * (`money/tds/page.tsx:195`), not "Nothing was deducted this month."
 */

const T = todayIST();
const M = monthOf(T);
const Q = quarterOf(M);

interface Seeded {
  readonly w1: { id: string; number: string };
  readonly w3: { id: string; number: string };
  readonly x: { id: string; number: string };
  readonly t: { id: string; number: string };
  readonly vendors: { c: string; x: string; t: string };
}

let seeded: Seeded | null = null;
const tdsd = ownWorld('tdsd', undefined, async (w) => {
  const c = await makeVendor(w, 'C', 'T-MNY-TDSD');
  const w1 = await fxBill(w, 'T-MNY-TDSD', { kind: 'C', taxable: RS(50_000), gst: RS(9_000), vendor: c, number: 'KB/TDSD/1' });
  await recordHolding(w, w1.orderId, 500);
  const w3Vendor = await makeVendor(w, 'C', 'T-MNY-TDSD', 'w3');
  const w3 = await fxBill(w, 'T-MNY-TDSD', { kind: 'C', taxable: '3000000', gst: '540000', vendor: w3Vendor, number: 'KB/TDSD/2' });
  const x = await fxBill(w, 'T-MNY-TDSD', { kind: 'X', taxable: RS(50_000), gst: RS(9_000), number: 'KB/TDSD/3' });
  const tVendor = await makeVendor(w, 'T', 'T-MNY-TDSD');
  await declareTransporter(w, tVendor);
  const t = await fxBill(w, 'T-MNY-TDSD', { kind: 'T', taxable: RS(50_000), gst: RS(9_000), vendor: tVendor, number: 'KB/TDSD/4' });
  const pay = async (b: { id: string }) => {
    const v = await payOk(w, b.id, T);
    return { id: v.id, number: v.number };
  };
  seeded = { w1: await pay(w1), w3: await pay(w3), x: await pay(x), t: await pay(t), vendors: { c: c.name, x: x.vendor.name, t: tVendor.name } };
});

async function shared(): Promise<{ w: World; s: Seeded }> {
  const w = await tdsd();
  if (seeded === null) throw new Error('the shared tenant was not seeded');
  return { w, s: seeded };
}

test.beforeAll(async () => {
  test.setTimeout(PROVISION + 300_000);
  await tdsd();
});

interface Challan {
  readonly status: string;
  readonly period: string;
  readonly previous: string;
  readonly next: string;
  readonly dueOn: string;
  readonly tan: string;
  readonly deductor: string;
  readonly lines: Array<{ section: string; natureCode: string | null; payments: number; amount: string }>;
  readonly total: string;
  readonly provisional: boolean;
  readonly why: string;
}

interface Statement {
  readonly status: string;
  readonly quarter: string;
  readonly previous: string;
  readonly next: string;
  readonly from: string;
  readonly to: string;
  readonly tan: string;
  readonly deductor: string;
  readonly rows: Array<{ paymentNumber: string; deducteeName: string; pan: string; section: string; natureCode: string | null; paidOn: string; amountPaid: string; tdsRateBp: number | null; tdsAmount: string; remark: string | null }>;
  readonly totalTds: string;
  readonly provisional: boolean;
  readonly why: string;
}

async function challanOf(w: World, period = M): Promise<Challan> {
  return expectStatus(await as(w, 'finance').get<Challan>(`/api/v1/money/tds/challan?period=${period}`), 200, 'challan');
}

async function statementOf(w: World, quarter = Q): Promise<Statement> {
  return expectStatus(await as(w, 'finance').get<Statement>(`/api/v1/money/tds/26q?quarter=${quarter}`), 200, '26Q');
}

const challanCard = (page: Page, period: string): Locator => page.locator('section.card', { has: page.getByRole('heading', { name: `Challan · ${period}` }) });
const statementCard = (page: Page, quarter: string): Locator => page.locator('section.card', { has: page.getByRole('heading', { name: `26Q · ${quarter}` }) });

test('T-MNY-010 · Tax deducted renders the month\'s challan and the quarter\'s 26Q', async ({ asUser }) => {
  const { w } = await shared();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/tds');
  await expectNotThrottled(page);
  const challan = await challanOf(w);
  const statement = await statementOf(w);
  expect(challan.status).toBe('present');
  expect(statement.status).toBe('present');
  expect([challan.deductor, challan.tan]).toEqual([w.tenant.name, w.company.tan]);
  expect([statement.deductor, statement.tan]).toEqual([w.tenant.name, w.company.tan]);
  await expect(page.locator('[data-hero]')).toContainText(`${M} · deposit by ${challan.dueOn}`);
  const card = challanCard(page, M);
  await expect(card.locator('dl.kv')).toContainText(`${w.tenant.name} · TAN ${w.company.tan}`);
  await expect(card.locator('dl.kv')).toContainText(challan.dueOn);
  await expect(card.locator('dl.kv dt', { hasText: 'Minor head' })).toHaveCount(1);
  await expect(statementCard(page, Q)).toHaveCount(1);
  const notice = page.getByText('Interest on a late deposit is not worked out here', { exact: true });
  await expect(notice).toBeVisible();
  const text = page.locator('main .notice', { has: notice });
  await expect(text).toContainText('s.201(1A)');
  await expect(text).toContainText('FVU');
});

test('T-MNY-012 · Tax deducted, which lists PANs, is closed to sales and site', { tag: ['@bug'] }, async ({ asUser }) => {
  const { w } = await shared();
  const withPan = await statementOf(w);
  const pan = withPan.rows.map((r) => r.pan).find((p) => p !== 'PANNOTAVBL') ?? '';
  expect(pan).not.toBe('');
  for (const role of ['sales', 'site'] as const) {
    const challan = await as(w, role).get('/api/v1/money/tds/challan');
    const q26 = await as(w, role).get('/api/v1/money/tds/26q');
    const page = await asUser(userOf(w.tenant, role));
    await open(page, '/money/tds');
    await expectNotThrottled(page);
    await bugAll(['RPT-C-27', 'N-01'], {
      symptom: async () => {
        expect([challan.status, q26.status], role).toEqual([200, 200]);
        await expect(page.locator('main'), role).toContainText(pan);
      },
      fixed: async () => {
        expect([challan.status, q26.status], role).toEqual([403, 403]);
        expect(await page.locator('main').innerText(), role).not.toContain(pan);
      },
    });
  }
});

test('T-MNY-177 · Challan ← and → move a month', async ({ asUser }) => {
  const { w } = await shared();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, `/money/tds?period=${M}&quarter=${Q}`);
  await expectNotThrottled(page);
  const here = await challanOf(w);
  const section = challanCard(page, M);
  await section.getByRole('link', { name: here.previous, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`period=${here.previous}&quarter=${Q}$`));
  await expect(page.locator('.empty', { hasText: 'Nothing deducted this month' })).toHaveCount(1);
  expect((await challanOf(w, here.previous)).period).toBe(here.previous);
  await challanCard(page, here.previous).getByRole('link', { name: M, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`period=${M}&quarter=${Q}$`));
  await challanCard(page, M).getByRole('link', { name: here.next, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`period=${here.next}&quarter=${Q}$`));
  await expect(page.locator('.empty', { hasText: 'Nothing deducted this month' })).toHaveCount(1);
  expect((await challanOf(w, here.next)).period).toBe(here.next);
});

test('T-MNY-178 · 26Q: a row per deductee payment, adding up to the vouchers', async ({ asUser }) => {
  const { w, s } = await shared();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, `/money/tds?quarter=${Q}`);
  await expectNotThrottled(page);
  const statement = await statementOf(w);
  const inDb = await db.many(
    `SELECT number, tds_amount::text AS tds FROM finance.vendor_payments
      WHERE tenant_id = $1 AND kind = 'bill' AND tds_section IS NOT NULL AND paid_on >= $2::date AND paid_on < ($2::date + interval '3 months')::date ORDER BY number`,
    [w.tenant.id, statement.from],
  );
  expect(statement.rows.map((r) => r.paymentNumber).sort()).toEqual(inDb.map((r) => String(r['number'])));
  expect(statement.rows.map((r) => r.paymentNumber).sort()).toEqual([s.w1.number, s.w3.number, s.x.number, s.t.number].sort());
  const sum = inDb.reduce((acc, r) => acc + BigInt(String(r['tds'])), 0n);
  expect(statement.totalTds).toBe(String(sum));
  const card = statementCard(page, Q);
  const rows = card.locator('table tbody tr');
  await expect(rows).toHaveCount(4);
  for (const r of statement.rows) {
    await expect(rows.filter({ hasText: r.deducteeName }).first()).toContainText(`${r.pan} · ${r.paidOn}`);
  }
  const w1Row = statement.rows.find((r) => r.paymentNumber === s.w1.number);
  const w1Cells = rows.filter({ hasText: s.vendors.c }).first();
  await expect(w1Cells).toContainText('94C · 2%');
  await expect(w1Cells.locator('.pill')).toHaveText('Provisional');
  await expect(w1Cells).toContainText(inr(String(w1Row?.amountPaid)));
  await expect(w1Cells).toContainText(inr(String(w1Row?.tdsAmount)));
  await expect(card.locator('dl.kv')).toContainText(inr(statement.totalTds));
  // a nil line rests on the same provisional rules (the threshold, a transporter's declaration), so every line is marked,
  // nil or not (O-05): straight away and after a reload
  const nil = statement.rows.filter((r) => r.tdsRateBp === null).length;
  expect(nil, 'the quarter has lines with nothing deducted').toBeGreaterThan(0);
  for (const pass of ['now', 'after a reload'] as const) {
    if (pass === 'after a reload') await page.reload();
    await expect(rows.filter({ hasText: '· nil' }), pass).toHaveCount(nil);
    await expect(rows.locator('.pill'), pass).toHaveText(statement.rows.map(() => 'Provisional'));
  }
});

test('T-MNY-179 · 26Q ← and → move a quarter', async ({ asUser }) => {
  const { w } = await shared();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, `/money/tds?period=${M}&quarter=${Q}`);
  await expectNotThrottled(page);
  const here = await statementOf(w);
  await statementCard(page, Q).getByRole('link', { name: here.previous, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`quarter=${here.previous}$`));
  await expect(page.locator('.empty', { hasText: 'No payment under a section this quarter' })).toHaveCount(1);
  await statementCard(page, here.previous).getByRole('link', { name: Q, exact: true }).click();
  await statementCard(page, Q).getByRole('link', { name: here.next, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`quarter=${here.next}$`));
  await expect(page.locator('.empty', { hasText: 'No payment under a section this quarter' })).toHaveCount(1);
});

test('T-MNY-180 · Draft marking: the challan and 26Q say Draft: provisional rates', async ({ asUser }) => {
  const { w } = await shared();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/tds');
  await expectNotThrottled(page);
  expect((await challanOf(w)).provisional).toBe(true);
  expect((await statementOf(w)).provisional).toBe(true);
  await expect(challanCard(page, M).getByText('Draft: provisional rates', { exact: true })).toBeVisible();
  await expect(statementCard(page, Q).getByText('Draft: provisional rates', { exact: true })).toBeVisible();
  await expect(page.locator('[data-hero]')).toContainText('every figure a draft on provisional rates');
  const rated = statementCard(page, Q).locator('table tbody tr').filter({ hasText: /\d%/ });
  await expect(rated.locator('.pill')).toHaveText(['Provisional', 'Provisional']);
});

test('T-MNY-181 · 26Q remarks: Y, T and C in words', async ({ asUser }) => {
  const { w, s } = await shared();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, `/money/tds?quarter=${Q}`);
  await expectNotThrottled(page);
  const statement = await statementOf(w);
  const remark = (n: string): string | null | undefined => statement.rows.find((r) => r.paymentNumber === n)?.remark;
  expect([remark(s.w3.number), remark(s.t.number), remark(s.x.number)]).toEqual(['Y', 'T', 'C']);
  const card = statementCard(page, Q);
  await expect(card.locator('table tbody tr', { hasText: s.vendors.x })).toContainText('C — higher rate, no valid PAN');
  await expect(card.locator('table tbody tr', { hasText: s.vendors.t })).toContainText('T — transporter declaration');
  await expect(card.locator('table tbody tr').filter({ hasText: 'Y — below the threshold' })).toHaveCount(1);
});

test('T-MNY-182 · 26Q period shows the quarter\'s last day', { tag: ['@bug'] }, async ({ asUser }) => {
  const { w } = await shared();
  const fyStart = financialYear(T).slice(0, 4);
  const quarter = `${financialYear(T)}-Q2`;
  expect((await statementOf(w, quarter)).from).toBe(`${fyStart}-07-01`);
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, `/money/tds?quarter=${quarter}`);
  await expectNotThrottled(page);
  const period = statementCard(page, quarter).locator('dl.kv dt', { hasText: 'Period' }).locator('xpath=following-sibling::dd[1]');
  await bug('CF-RG-52', {
    // the page prints the exclusive end of the quarter as if it were its last day
    symptom: async () => {
      await expect(period).toHaveText(`${fyStart}-07-01 to ${fyStart}-10-01`);
    },
    fixed: async () => {
      await expect(period).toHaveText(`${fyStart}-07-01 to ${fyStart}-09-30`);
    },
  });
});

test('T-MNY-011 · Without a TAN, the challan and 26Q say so and link to Company', async ({ asUser, testId }, testInfo) => {
  const fw = await freshWorld(testInfo, 'notan');
  expectStatus(await as(fw, 'admin').put('/api/v1/settings/company', { expectedVersion: await companyVersion(fw.tenant.id), tan: '' }), [200, 204], 'clear the TAN');
  const bill = await fxBill(fw, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  await payOk(fw, bill.id, T);
  const challan = await challanOf(fw);
  const statement = await statementOf(fw);
  expect([challan.status, statement.status]).toEqual(['absent', 'absent']);
  const why = 'A challan and a 26Q name the deductor by TAN, and none is recorded. Nothing is produced without one, and none is invented.';
  expect([challan.why, statement.why]).toEqual([why, why]);
  const page = await asUser(userOf(fw.tenant, 'finance'));
  await open(page, '/money/tds');
  await expectNotThrottled(page);
  await expect(page.locator('.empty', { hasText: 'No challan without a TAN' }).first()).toBeVisible();
  await expect(page.locator('.empty', { hasText: 'No 26Q without a TAN' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Enter the TAN' })).toHaveCount(2);
  await page.getByRole('link', { name: 'Enter the TAN' }).first().click();
  await expect(page).toHaveURL(/\/settings\/company$/);
});

async function payIn(w: World, testId: string, taxable: string, gst: string): Promise<{ id: string; number: string }> {
  const vendor = await makeVendor(w, 'C', testId);
  const bill = await fxBill(w, testId, { kind: 'C', taxable, gst, vendor, orderGross: RS(600_000) });
  const v = await payOk(w, bill.id, T);
  return { id: v.id, number: v.number };
}

test('T-MNY-174 · Challan: Sec 288B drops the paise before rounding to ten rupees (W9)', async ({ asUser, testId }, testInfo) => {
  const fw = await freshWorld(testInfo, 'w9');
  const voucher = await payIn(fw, testId, '43772500', '7879050');
  const page = await asUser(userOf(fw.tenant, 'finance'));
  await open(page, '/money/tds');
  await expectNotThrottled(page);
  const card = challanCard(page, M);
  const line = card.locator('table tbody tr');
  await expect(line).toHaveCount(1);
  await expect(line.locator('td')).toHaveText(['94C', '194C', '1', '₹8,750.00']);
  await expect(card.locator('table tfoot')).toContainText('Rounded to ten rupees, Sec 288B — to deposit');
  await expect(card.locator('table tfoot td.num')).toHaveText('₹8,750.00');
  await expect(page.locator('[data-hero]')).toContainText('₹8,750.00');
  const challan = await challanOf(fw);
  expect(challan.lines.map((l) => l.amount)).toEqual(['875000']);
  expect(challan.total).toBe('875000');
  expect((await db.one(`SELECT tds_amount::text AS tds FROM finance.vendor_payments WHERE tenant_id = $1 AND id = $2`, [fw.tenant.id, voucher.id]))['tds']).toBe('875450');
});

test('T-MNY-175 · Challan: five rupees goes up (W10)', async ({ testId }, testInfo) => {
  const fw = await freshWorld(testInfo, 'w10');
  const voucher = await payIn(fw, testId, '43775000', '7879500');
  await expectApiNotThrottled();
  const challan = await challanOf(fw);
  expect(challan.lines.map((l) => l.amount)).toEqual(['876000']);
  expect(challan.total).toBe('876000');
  expect((await db.one(`SELECT tds_amount::text AS tds FROM finance.vendor_payments WHERE tenant_id = $1 AND id = $2`, [fw.tenant.id, voucher.id]))['tds']).toBe('875500');
});

test('T-MNY-176 · Challan: one line per nature of payment, each rounded (CA-21 pending)', async ({ asUser, testId }, testInfo) => {
  const fw = await freshWorld(testInfo, 'lines');
  await payIn(fw, testId, RS(100_000), RS(18_000));
  const pro = await makeVendor(fw, 'C', testId, 'pro');
  await setTdsProfile(fw, pro.id, { section: '194J', payeeClass: 'professional', constitution: 'company' });
  const bill = await fxBill(fw, testId, { kind: 'C', taxable: RS(100_000), gst: RS(18_000), vendor: pro, number: `KB/${testId}/pro` });
  await payOk(fw, bill.id, T);
  const challan = await challanOf(fw);
  expect(challan.lines.length).toBe(2);
  expect(challan.lines.map((l) => l.natureCode).sort()).toEqual(['4JB', '94C']);
  // Per-line against per-challan rounding waits for CA-21: each line is to ten rupees, and the total is their sum.
  for (const l of challan.lines) expect(BigInt(l.amount) % 1000n, l.natureCode ?? '').toBe(0n);
  expect(challan.total).toBe(String(challan.lines.reduce((a, l) => a + BigInt(l.amount), 0n)));
  const page = await asUser(userOf(fw.tenant, 'finance'));
  await open(page, '/money/tds');
  await expectNotThrottled(page);
  const rows = challanCard(page, M).locator('table tbody tr');
  await expect(rows).toHaveCount(2);
  await expect(challanCard(page, M).locator('table tfoot td.num')).toHaveText(inr(challan.total));
});
