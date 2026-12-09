import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { isFormulaCell, parseCsv } from '../support/files';
import { quarterOf } from '../money/_helpers';
import {
  PROVISION,
  RS,
  WIDE,
  as,
  csvMoney,
  csvOf,
  downloadVia,
  ensureBoq,
  exportButton,
  expectNotThrottled,
  quarterTokens,
  tableAt,
  expectPlain,
  fxBill,
  getExport,
  inr,
  open,
  ownWorld,
  pay,
  rowWhere,
  todayIST,
  userOf,
  w1,
  world,
} from './_helpers';

/**
 * T-RPT-037 to -040 and -082: the Form 26Q export (OUT-014, CTL-263), the names of export files (O-07) and the TDS
 * challan on screen (OUT-028).
 *
 * Statutory figures are provisional until the CA sign-off (ADR-0014): every expectation is what the screen and the
 * API print today.
 *
 * Plan deviations: T-RPT-082 runs in a tenant of its own, because a challan line is rounded per nature code, so
 * another payment in the month would change it (plan "Isolation", FX-TDS-a).
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const T = todayIST();
const Q = quarterOf(T.slice(0, 7));
/** The 26Q file's header while O-05 was open: the statement's columns, the rate in basis points, and nothing above them. */
const HEADER_26Q = ['Voucher', 'Deductee', 'PAN', 'Section', 'Nature of payment', 'Paid on', 'Amount paid', 'Rate (basis points)', 'Tax deducted', 'Remark'];
/** Since O-05: the rate as the screen's percentage, and its rates' provenance on every line. */
const HEADER_26Q_DOCUMENT = ['Voucher', 'Deductee', 'PAN', 'Section', 'Nature of payment', 'Paid on', 'Amount paid', 'Rate', 'Rates', 'Tax deducted', 'Remark'];
/** A rate in basis points as the file prints it: 200 is `2%`. Test arithmetic on a rate, never a product figure. */
const pct = (bp: number | null): string => (bp === null ? 'nil' : `${String(bp / 100)}%`);

interface Statement {
  readonly status: string;
  readonly quarter: string;
  readonly from: string;
  readonly to: string;
  readonly through: string;
  readonly dueOn: string;
  readonly totalPaid: string;
  readonly provisional: boolean;
  readonly tan: string;
  readonly deductor: string;
  readonly rows: Array<{ paymentNumber: string; deducteeName: string; pan: string; section: string; natureCode: string | null; paidOn: string; amountPaid: string; tdsRateBp: number | null; tdsAmount: string; remark: string | null }>;
  readonly totalTds: string;
}

/** Typed text that begins with a formula character is written with a leading apostrophe (T-RPT-023). */
const asText = (v: string): string => (isFormulaCell(v) ? String.fromCharCode(39) + v : v);
/** `1,000.00` → paise as a bigint, by dropping the grouping and the point. Test arithmetic on a file's cell, never a product figure. */
const paiseOf = (cell: string): bigint => BigInt(cell.replace(/[,.]/g, ''));

test('T-RPT-037 · Form 26Q export: the rows equal the screen and the vouchers', async ({ asUser, testId }) => {
  const w = await world();
  const first = await w1(w, testId);
  // W3: a payment of ₹30,000.00 taxable to a vendor with nothing paid before: below the threshold, TDS nil, remark Y
  const w3 = await fxBill(w, testId, { kind: 'C', taxable: '3000000', gst: '540000' });
  const w3Voucher = await pay(w, w3.id, T);

  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/money/tds');
  await expectNotThrottled(page);
  const link = page.getByRole('link', { name: 'Export 26Q', exact: true });
  await expect(link).toHaveAttribute('href', `/export/form-26q?quarter=${Q}`);
  const { text } = await downloadVia(page, link);
  const statement = expectStatus(await as(w, 'director').get<Statement>(`/api/v1/money/tds/26q?quarter=${Q}`), 200, '26Q');

  // The file was the header and the rows and nothing else while O-05 was open (no draft mark, deductor, TAN or quarter).
  // Since, the table is under the statement's particulars, found by its own header line, and that header is exact.
  const table = isOpen('O-05') ? csvOf(text) : tableAt(text, 'Voucher');
  if (isOpen('O-05')) expect(table.header).toEqual(HEADER_26Q);
  else expect(table.header).toEqual(HEADER_26Q_DOCUMENT);
  const cells = (r: Record<string, string>): string[] => HEADER_26Q.map((h) => r[h] ?? '');
  // the rows are the statement's, one for one, in its order; the rate column (index 7) is compared on its own below
  const without = (row: string[]): string[] => row.filter((_, k) => k !== 7);
  expect(table.records.map(cells).map(without)).toEqual(
    statement.rows.map((r) => [r.paymentNumber, asText(r.deducteeName), r.pan, r.section, r.natureCode ?? '', r.paidOn, csvMoney(r.amountPaid), '', csvMoney(r.tdsAmount), r.remark ?? '']).map(without),
  );
  // the vouchers': this test's two, to the paise
  const w1Row = rowWhere(table, 'Voucher', first.voucher.number);
  // The rate cell is basis points while O-05 is open. Since O-05 closed the header is asserted exactly above, so the column
  // is `Rate` by name. (It was found by a pattern for "2" in each cell while the fix's column was unknown, and a test id
  // ending in "a2" in the Deductee cell matched first.)
  const rateColumn = isOpen('O-05') ? 'Rate (basis points)' : 'Rate';
  if (isOpen('O-05')) expect(table.records.map((r) => r[rateColumn] ?? '')).toEqual(statement.rows.map((r) => (r.tdsRateBp === null ? '' : String(r.tdsRateBp))));
  else {
    // every line's rate as the screen prints it, and every line marked with the statement's rates' provenance
    expect(table.records.map((r) => r['Rate'] ?? '')).toEqual(statement.rows.map((r) => pct(r.tdsRateBp)));
    expect(table.records.map((r) => r['Rates'] ?? '')).toEqual(statement.rows.map(() => (statement.provisional ? 'provisional' : 'verified')));
  }
  expect({ section: w1Row['Section'], nature: w1Row['Nature of payment'], tds: w1Row['Tax deducted'], remark: w1Row['Remark'], paidOn: w1Row['Paid on'] }).toEqual({
    section: '194C',
    nature: '94C',
    tds: '1,000.00',
    remark: '',
    paidOn: T,
  });
  expect(w1Row[rateColumn]).toBe(isOpen('O-05') ? '200' : '2%');
  if (!isOpen('O-05')) expect(rowWhere(table, 'Voucher', w3Voucher.number)['Rate']).toBe('nil');
  expect(w1Row['Deductee']).toBe(first.bill.vendor.name);
  expect(w1Row['PAN']).toBe(first.bill.vendor.pan);
  const w3Row = rowWhere(table, 'Voucher', w3Voucher.number);
  expect({ tds: w3Row['Tax deducted'], remark: w3Row['Remark'] }).toEqual({ tds: '0.00', remark: 'Y' });
  // the file's tax adds up to the statement's total, which is the database's sum of the vouchers
  expect(String(table.records.reduce((sum, r) => sum + paiseOf(r['Tax deducted'] ?? ''), 0n))).toBe(statement.totalTds);
  const inDb = await db.value<string>(
    `SELECT coalesce(sum(tds_amount), 0)::text FROM finance.vendor_payments WHERE tenant_id = $1 AND kind = 'bill' AND tds_section IS NOT NULL AND paid_on >= $2::date AND paid_on < ($2::date + interval '3 months')::date`,
    [w.tenant.id, statement.from],
  );
  expect(statement.totalTds).toBe(inDb);
});

test('T-RPT-038 · Form 26Q export carries the draft mark, the deductor, the TAN and the quarter', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  await w1(w, testId);
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/money/tds');
  await expectNotThrottled(page);
  const before = todayIST();
  const { file, text } = await downloadVia(page, page.getByRole('link', { name: 'Export 26Q', exact: true }));
  const statement = expectStatus(await as(w, 'director').get<Statement>(`/api/v1/money/tds/26q?quarter=${Q}`), 200, '26Q');
  expect(statement.deductor).toBe(w.tenant.name);
  expect(statement.tan).toBe(w.company.tan);
  await bug('O-05', {
    symptom: async () => {
      // the header and the rows, nothing else: no draft mark, no deductor, no TAN, no quarter, no "provisional" anywhere
      const csv = csvOf(text);
      expect(csv.header).toEqual(HEADER_26Q);
      expect(text.toLowerCase()).not.toContain('provisional');
      expect(text).not.toContain(w.tenant.name);
      expect(text).not.toContain(w.company.tan);
      expect(text).not.toContain(Q);
      // the name is O-07's Actual, not O-05's: it is the bare list and day only while O-07 is open too
      if (isOpen('O-07')) expect([`form-26q-${before}.csv`, `form-26q-${todayIST()}.csv`]).toContain(file.suggestedName);
    },
    fixed: async () => {
      // the statement's particulars above its lines, each exactly the server's: the draft mark first, the period to the
      // quarter's last day (not the day after it), the day it is due, and the totals
      const lines = parseCsv(text.replace(/^\uFEFF/, ''));
      const head = lines.slice(0, lines.findIndex((l) => l[0] === 'Voucher'));
      expect(statement.provisional, 'the rates behind the statement are provisional').toBe(true);
      expect(head.filter((l) => l.some((cell) => cell !== ''))).toEqual([
        ['Draft: provisional rates', 'These lines were computed at rates a chartered accountant has not yet verified.'],
        ['Form 26Q'],
        ['Deductor', w.tenant.name],
        ['TAN', w.company.tan],
        ['Quarter', Q],
        ['Period', statement.from, statement.through],
        ['Due by', statement.dueOn],
        ['Amount paid', csvMoney(statement.totalPaid)],
        ['Tax deducted', csvMoney(statement.totalTds)],
      ]);
      // the quarter's last day, worked out here from the quarter's own key: 30 June, 30 September, 31 December, 31 March
      const start = Number(Q.slice(0, 4));
      const lastDay = { Q1: `${String(start)}-06-30`, Q2: `${String(start)}-09-30`, Q3: `${String(start)}-12-31`, Q4: `${String(start + 1)}-03-31` }[Q.slice(-2)];
      expect(statement.through).toBe(lastDay);
      expect(text).toContain('Draft: provisional rates');
      expect(text).toContain(w.tenant.name);
      expect(text).toContain(w.company.tan);
      // the quarter, as the year and Q<n> in either order
      for (const token of quarterTokens(Q)) expect(text.toLowerCase(), `the quarter's ${token}`).toContain(token);
      expect(text).toContain(statement.from);
      // every deductee line carries the mark
      expect((text.match(/provisional/gi) ?? []).length).toBeGreaterThanOrEqual(statement.rows.length + 1);
    },
  });
});

test('T-RPT-039 · Without a TAN, "Export 26Q" is absent or explains itself in the app', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const w = await ownWorld(testInfo, ['admin', 'proc', 'finance', 'director'], { tan: false });
  await w1(w, testId);
  const why = 'A challan and a 26Q name the deductor by TAN, and none is recorded. Nothing is produced without one, and none is invented.';
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/money/tds');
  await expectNotThrottled(page);
  await expect(page.locator('.empty', { hasText: 'No 26Q without a TAN' })).toBeVisible();
  const link = page.getByRole('link', { name: 'Export 26Q', exact: true });
  await bug('CF-MNY-12', {
    symptom: async () => {
      // the button is drawn, and its file route answers 502 with the reason as bare text
      await expect(link).toHaveCount(1);
      const served = await getExport(page, (await link.getAttribute('href')) ?? '');
      expectPlain(served, 502, why);
      // pressing it leaves the app for that text
      const [response] = await Promise.all([page.waitForResponse((r) => r.url().includes('/export/form-26q')), link.click()]);
      expect(response.status()).toBe(502);
      await expect(page.locator('body')).toHaveText(why);
    },
    fixed: async () => {
      // CF-MNY-12: with no TAN the page draws no button that can only be refused (money/tds/page.tsx), so the link is absent.
      // The refusal an export gets when it IS refused from a page is held in T-RPT-073 (the 303 back, the notice, the cookie)
      await expect(link).toHaveCount(0);
    },
  });
});

test('T-RPT-040 · Export file names say what they are of', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  await w1(w, testId);
  await ensureBoq(w, w.project);
  await ensureBoq(w, w.project2);
  const page = await asUser(userOf(w.tenant, 'director'));
  await page.setViewportSize(WIDE);
  const day = todayIST();

  await open(page, '/money/tds');
  await expectNotThrottled(page);
  const q26 = await downloadVia(page, page.getByRole('link', { name: 'Export 26Q', exact: true }));

  const boqs: string[] = [];
  for (const project of [w.project, w.project2]) {
    await open(page, `/projects/${project.id}/boq`);
    const exported = await downloadVia(page, exportButton(page));
    boqs.push(exported.file.suggestedName);
  }

  await open(page, `/reports?run=moneyByMonth&period=q&projectId=${w.project.id}`);
  const run = await downloadVia(page, exportButton(page));
  await bug('O-07', {
    symptom: async () => {
      // only the list and the day: two projects' BOQs are the same name
      expect(q26.file.suggestedName).toBe(`form-26q-${day}.csv`);
      expect(boqs).toEqual([`boq-${day}.csv`, `boq-${day}.csv`]);
      expect(run.file.suggestedName).toBe(`report-moneyByMonth-${day}.csv`);
    },
    fixed: async () => {
      for (const token of quarterTokens(Q)) expect(q26.file.suggestedName.toLowerCase(), `the quarter's ${token}`).toContain(token);
      expect(boqs[0]).toContain(w.project.code);
      expect(boqs[1]).toContain(w.project2.code);
      expect(boqs[0]).not.toBe(boqs[1]);
      expect(run.file.suggestedName).toContain(w.project.code);
      // the period too: `q` or `quarter`, after the report's key
      expect(run.file.suggestedName.slice('report-moneyByMonth'.length).toLowerCase()).toMatch(/(^|[-_.])(q|quarter)([-_.]|$)/);
    },
  });
});

test('T-RPT-082 · The TDS challan on screen carries what the e-pay portal needs', async ({ asUser, testId }, testInfo) => {
  const w = await ownWorld(testInfo, ['admin', 'proc', 'finance', 'director'], {});
  // W9: ₹4,37,725.00 taxable paid this month: TDS ₹8,754.50, and the challan line, Sec 288B, ₹8,750.00
  const bill = await fxBill(w, testId, { kind: 'C', taxable: '43772500', gst: '7879050', orderGross: RS(600_000) });
  await pay(w, bill.id, T);
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/money/tds');
  await expectNotThrottled(page);
  const challan = expectStatus(
    await as(w, 'director').get<{ period: string; dueOn: string; tan: string; deductor: string; minorHead: string; total: string; lines: Array<{ section: string; natureCode: string | null; payments: number; amount: string }> }>(`/api/v1/money/tds/challan?period=${T.slice(0, 7)}`),
    200,
    'challan',
  );
  const card = page.locator('section.card', { has: page.getByRole('heading', { name: `Challan · ${challan.period}` }) });
  const facts = card.locator('dl.kv');
  await expect(facts).toContainText(`${w.tenant.name} · TAN ${w.company.tan}`);
  expect([challan.deductor, challan.tan]).toEqual([w.tenant.name, w.company.tan]);
  await expect(facts.locator('dt')).toHaveText(['Deductor', 'Minor head', 'Due by']);
  await expect(facts.locator('dd')).toHaveText([`${w.tenant.name} · TAN ${w.company.tan}`, challan.minorHead, challan.dueOn]);
  expect(challan.minorHead).toBe('200');
  // a line per nature code, with its payments and its amount
  const lines = card.locator('table tbody tr');
  await expect(lines).toHaveCount(challan.lines.length);
  expect(challan.lines).toEqual([{ section: '194C', natureCode: '94C', payments: 1, amount: '875000' }]);
  await expect(lines.nth(0).locator('td')).toHaveText(['94C', '194C', '1', inr('875000')]);
  // the Sec 288B total
  await expect(card.locator('table tfoot')).toContainText('Rounded to ten rupees, Sec 288B — to deposit');
  await expect(card.locator('table tfoot td.num')).toHaveText(inr(challan.total));
  expect(challan.total).toBe('875000');
  await expect(page.locator('[data-hero]')).toContainText(`${T.slice(0, 7)} · deposit by ${challan.dueOn}`);
  await expect(page.locator('[data-hero]')).toContainText(inr(challan.total));
  await page.reload();
  await expect(card.locator('table tfoot td.num')).toHaveText(inr(challan.total));
});
