import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { isoDate } from '../support/ids';
import { imp } from '../site/_helpers';
import {
  BHITARANG,
  PROVISION,
  as,
  asApi,
  csvOf,
  downloadVia,
  exportButton,
  expectNotThrottled,
  expectScopedName,
  inFy,
  milestonesOf,
  fxBill,
  holding,
  inr,
  open,
  ownWorld,
  pay,
  raise,
  receipt,
  runCount,
  runSummary,
  runTable,
  title,
  todayIST,
  userOf,
  world,
  type RptWorld,
} from './_helpers';

/**
 * T-RPT-008 to -017: what each report's run page prints, compared with the read behind it and with the database.
 *
 * T-RPT-008 to -010 read tenant-wide figures. They run on this worker's world, where tests run one after another, so
 * nothing writes while one reads, and every figure is compared with the database at assertion time. -011, -012 and -015
 * to -017 read the seeded Bhitarang tenant (plan: FX-SEED) as its administrator (no director login is seeded), whose
 * figures are only compared with the read behind them, and whose counts the rows pin.
 * -014 builds 55 projects in a tenant of its own.
 *
 * Plan deviation (money rows): the plan's "FX-INV (T-MNY-172's invoices)" is built here, in this worker's world.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Whole days from `from` to `to`, both `YYYY-MM-DD`. */
const daysBetween = (from: string, to: string): number => Math.round((Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10)) - Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10))) / 86_400_000);

type Bucket = { count: number; total: string; pct: number };
type Buckets = Record<'current' | 'days1to30' | 'days31to60' | 'over60', Bucket>;

const ageRow = (label: string, b: Bucket): string[] => [label, String(b.count), inr(b.total), `${String(b.pct)}%`];

/** The ageing bucket a number of days past the date falls in (the plan's rule: 0 or less is not yet due). */
function bucketName(daysPast: number): keyof Buckets {
  if (daysPast <= 0) return 'current';
  if (daysPast <= 30) return 'days1to30';
  if (daysPast <= 60) return 'days31to60';
  return 'over60';
}

/** Open invoices as the database holds them: the invoice total less its receipts, with the expected date. */
async function openInvoices(w: RptWorld): Promise<Array<{ expectedOn: string; balance: bigint }>> {
  const rows = await db.many(
    `SELECT to_char(i.expected_on, 'YYYY-MM-DD') AS expected_on, (i.total - COALESCE(r.received, 0))::text AS balance
       FROM finance.client_invoices i
       LEFT JOIN (SELECT invoice_id, SUM(amount) AS received FROM finance.client_receipts WHERE tenant_id = $1 GROUP BY invoice_id) r ON r.invoice_id = i.id
      WHERE i.tenant_id = $1 AND i.state = 'issued' AND i.total - COALESCE(r.received, 0) > 0`,
    [w.tenant.id],
  );
  return rows.map((r) => ({ expectedOn: String(r['expected_on']), balance: BigInt(String(r['balance'])) }));
}

/** The acknowledged, unpaid bills of the tenant with their due dates, as the database holds them. */
async function dueBills(w: RptWorld): Promise<Array<{ dueOn: string; claimed: bigint }>> {
  const rows = await db.many(
    `SELECT to_char(due_on, 'YYYY-MM-DD') AS due_on, amount_claimed::text AS claimed FROM procurement.vendor_bills
      WHERE tenant_id = $1 AND state = 'acknowledged' AND paid_on IS NULL AND due_on IS NOT NULL`,
    [w.tenant.id],
  );
  return rows.map((r) => ({ dueOn: String(r['due_on']), claimed: BigInt(String(r['claimed'])) }));
}

function sumByBucket(lines: Array<{ daysPast: number; amount: bigint }>): Record<keyof Buckets, { count: number; total: bigint }> {
  const out: Record<keyof Buckets, { count: number; total: bigint }> = { current: { count: 0, total: 0n }, days1to30: { count: 0, total: 0n }, days31to60: { count: 0, total: 0n }, over60: { count: 0, total: 0n } };
  for (const l of lines) {
    const b = out[bucketName(l.daysPast)];
    b.count += 1;
    b.total += l.amount;
  }
  return out;
}

/** The bucket rows a run prints, against the database's own sums: counts and Owed exactly, Share % from the read. */
function expectBuckets(read: { buckets: Buckets; overdue: Bucket }, db_: Record<keyof Buckets, { count: number; total: bigint }>): void {
  for (const name of ['current', 'days1to30', 'days31to60', 'over60'] as const) {
    expect(read.buckets[name].count, `${name} count`).toBe(db_[name].count);
    expect(read.buckets[name].total, `${name} owed`).toBe(String(db_[name].total));
  }
  expect(read.overdue.count).toBe(db_.days1to30.count + db_.days31to60.count + db_.over60.count);
  expect(read.overdue.total).toBe(String(db_.days1to30.total + db_.days31to60.total + db_.over60.total));
}

test('T-RPT-008 · Receivables ageing equals the ageing read and the database', async ({ asUser, testId }) => {
  const w = await world();
  const today = todayIST();
  // One invoice in each bucket, and a part-payment so that an Owed figure is a balance and not a total. Every planted day
  // stays inside the current financial year (`inFy`): from 1 to 14 April the older days clamp to 1 April and the
  // buckets that can no longer be reached are empty, which the expectations (derived from the database) allow.
  const planted = [
    { name: 'current', expectedOn: isoDate(30), dated: today, taxable: '1000000' },
    { name: 'days1to30', expectedOn: inFy(isoDate(-10)), dated: inFy(isoDate(-40)), taxable: '2000000' },
    { name: 'days31to60', expectedOn: inFy(isoDate(-45)), dated: inFy(isoDate(-75)), taxable: '3000000' },
    { name: 'over60', expectedOn: inFy(isoDate(-80)), dated: inFy(isoDate(-110)), taxable: '4000000' },
  ];
  const made = [];
  for (const p of planted) made.push(await raise(w, { taxable: p.taxable, invoiceDate: p.dated, expectedOn: p.expectedOn, description: `${testId} ${p.name}` }));
  await receipt(w, (made[1] as { id: string }).id, '500000', today);

  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/reports?run=receivablesAgeing');
  await expectNotThrottled(page);
  await expect(title(page)).toHaveText('Receivables ageing');
  const read = expectStatus(
    await as(w, 'director').get<{ today: string; openCount: number; total: string; overdue: Bucket; buckets: Buckets }>('/api/v1/money/client-invoices/ageing'),
    200,
    'receivables ageing',
  );
  const open_ = await openInvoices(w);
  const fromDb = sumByBucket(open_.map((i) => ({ daysPast: daysBetween(i.expectedOn, read.today), amount: i.balance })));
  expectBuckets(read, fromDb);
  expect(read.openCount).toBe(open_.length);
  expect(read.total).toBe(String(open_.reduce((s, i) => s + i.balance, 0n)));
  // the screen prints the read's cells, in the plan's order
  await expect(runSummary(page)).toHaveText(`${String(read.openCount)} open ${read.openCount === 1 ? 'invoice' : 'invoices'} on ${read.today}`);
  expect(read.today).toBe(today);
  expect(await runTable(page)).toEqual([
    ageRow('Not yet due', read.buckets.current),
    ageRow('1 to 30 days', read.buckets.days1to30),
    ageRow('31 to 60 days', read.buckets.days31to60),
    ageRow('Over 60 days', read.buckets.over60),
    ageRow('Overdue, all', read.overdue),
  ]);
  await expect(page.locator('main [data-hero] table.tbl thead th')).toHaveText(['Age', 'Invoices', 'Owed', 'Share']);
  await expect(runCount(page)).toHaveText('5 rows');
  // and after a reload
  await page.reload();
  expect((await runTable(page))[1]).toEqual(ageRow('1 to 30 days', read.buckets.days1to30));
});

test('T-RPT-009 · Payables ageing, with "Waiting to be checked"', async ({ asUser, testId }) => {
  const w = await world();
  const today = todayIST();
  for (const [kind, dueOn, taxable] of [
    ['C', isoDate(15), '1000000'],
    ['I', isoDate(-10), '2000000'],
    ['C', isoDate(-45), '3000000'],
    ['I', isoDate(-80), '4000000'],
  ] as const) await fxBill(w, testId, { kind, taxable, gst: '0', dueOn });
  await fxBill(w, testId, { kind: 'C', taxable: '5000000', gst: '900000', submittedOnly: true });

  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/reports?run=payablesAgeing');
  await expectNotThrottled(page);
  await expect(title(page)).toHaveText('Payables ageing');
  const read = expectStatus(
    await as(w, 'director').get<{ today: string; openCount: number; total: string; overdue: Bucket; buckets: Buckets; toAcknowledge: { count: number; total: string } }>('/api/v1/purchase-orders/bills/ageing'),
    200,
    'payables ageing',
  );
  expect(read.today).toBe(today);
  const bills = await dueBills(w);
  expectBuckets(read, sumByBucket(bills.map((b) => ({ daysPast: daysBetween(b.dueOn, read.today), amount: b.claimed }))));
  expect(read.openCount).toBe(bills.length);
  const submitted = await db.one(
    `SELECT count(*)::int AS n, coalesce(sum(amount_claimed), 0)::text AS total FROM procurement.vendor_bills WHERE tenant_id = $1 AND state = 'submitted'`,
    [w.tenant.id],
  );
  expect(read.toAcknowledge).toEqual({ count: Number(submitted['n']), total: String(submitted['total']) });
  await expect(runSummary(page)).toHaveText(`${String(read.openCount)} open ${read.openCount === 1 ? 'bill' : 'bills'} on ${read.today}`);
  expect(await runTable(page)).toEqual([
    ageRow('Not yet due', read.buckets.current),
    ageRow('1 to 30 days', read.buckets.days1to30),
    ageRow('31 to 60 days', read.buckets.days31to60),
    ageRow('Over 60 days', read.buckets.over60),
    ageRow('Overdue, all', read.overdue),
    ['Waiting to be checked', String(read.toAcknowledge.count), inr(read.toAcknowledge.total), ''],
  ]);
  await expect(page.locator('main [data-hero] table.tbl thead th')).toHaveText(['Age', 'Bills', 'Owed', 'Share']);
  await expect(runCount(page)).toHaveText('6 rows');
});

test('T-RPT-010 · Money in and out by month; the year and the quarter', async ({ asUser, testId }) => {
  const w = await world();
  const today = todayIST();
  const month = today.slice(0, 7);
  // W1 paid today, and a receipt today
  const bill = await fxBill(w, testId, { kind: 'C', taxable: '5000000', gst: '900000' });
  await holding(w, bill.orderId, 500);
  await pay(w, bill.id, today);
  const invoice = await raise(w, { taxable: '1000000', invoiceDate: today, description: testId });
  await receipt(w, invoice.id, '700000', today);
  // and site cash spent today: an imprest reconciled at ₹34,450.50, which the month's Paid out counts too (J-14-MONEY)
  await imp(w.tenant, w.project.id, 'reconciled', { purpose: `${testId} site cash` });

  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/reports?run=moneyByMonth');
  await expectNotThrottled(page);
  type ByMonth = { label: string; from: string; to: string; months: Array<{ month: string; label: string; collected: string; paidOut: string }> };
  const year = expectStatus(await as(w, 'director').get<ByMonth>('/api/v1/money/by-month?period=fy'), 200, 'by month, the year');
  await expect(runSummary(page)).toHaveText(`${year.label} · ${year.from} to ${year.to}`);
  expect(await runTable(page)).toEqual(year.months.map((m) => [m.label, inr(m.collected), inr(m.paidOut)]));
  // this month: Collected is the receipts recorded in it, Paid out what left in it: the vendor payments made in it and the
  // site cash reconciled from imprest in it, on India's day (J-14-MONEY), summed by the database
  const row = year.months.find((m) => m.month === month);
  expect(row?.label).toBe(MONTHS[Number(month.slice(5)) - 1]);
  const receipts = await db.value<string>(`SELECT coalesce(sum(amount), 0)::text FROM finance.client_receipts WHERE tenant_id = $1 AND to_char(received_on, 'YYYY-MM') = $2`, [w.tenant.id, month]);
  const siteCash = await db.value<string>(
    `SELECT coalesce(sum(amount_reconciled), 0)::text FROM siteops.imprest_requests
      WHERE tenant_id = $1 AND status = 'reconciled' AND to_char((reconciled_at AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM') = $2`,
    [w.tenant.id, month],
  );
  // this test's own imprest is in it, whatever else ran on this worker before
  expect(BigInt(siteCash) >= 3445050n, `this month's site cash (${siteCash}) holds the imprest reconciled today`).toBe(true);
  const paid = await db.value<string>(
    `SELECT ((SELECT coalesce(sum(net_paid), 0) FROM finance.vendor_payments WHERE tenant_id = $1 AND to_char(paid_on, 'YYYY-MM') = $2) + $3::bigint)::text`,
    [w.tenant.id, month, siteCash],
  );
  expect(row?.collected).toBe(receipts);
  expect(row?.paidOut).toBe(paid);
  const thisMonth = (await runTable(page)).find((r) => r[0] === row?.label);
  expect(thisMonth).toEqual([row?.label, inr(receipts), inr(paid)]);

  // the quarter: choose it, run, and the address carries it
  await page.locator('#r-period').selectOption('q');
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  // the form is a GET, so the empty Project select travels too, as `projectId=`
  await expect(page).toHaveURL(/\/reports\?run=moneyByMonth&period=q&projectId=$/);
  await expect(page.locator('#r-period')).toHaveValue('q');
  const quarter = expectStatus(await as(w, 'director').get<ByMonth>('/api/v1/money/by-month?period=q'), 200, 'by month, the quarter');
  await expect(runSummary(page)).toHaveText(`${quarter.label} · ${quarter.from} to ${quarter.to}`);
  expect(quarter.label).not.toBe(year.label);
  // this month is in the quarter, with the figures the year gives it (its bar's index is scaled to each window's own peak)
  const inQuarter = quarter.months.find((m) => m.month === month);
  expect(inQuarter && { label: inQuarter.label, collected: inQuarter.collected, paidOut: inQuarter.paidOut }).toEqual({ label: row?.label, collected: row?.collected, paidOut: row?.paidOut });
  expect(await runTable(page)).toEqual(quarter.months.map((m) => [m.label, inr(m.collected), inr(m.paidOut)]));
  await page.reload();
  await expect(runSummary(page)).toHaveText(`${quarter.label} · ${quarter.from} to ${quarter.to}`);
});

test('T-RPT-011 · Spend by trade package', async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const page = await asUser(admin);
  await open(page, '/reports?run=spendByTrade');
  await expectNotThrottled(page);
  await expect(title(page)).toHaveText('Spend by trade package');
  type Spend = { label: string; from: string; to: string; total: string; items: Array<{ label: string; gross: string; pct: number }>; rest: { count: number; gross: string; pct: number } };
  const read = expectStatus(await asApi(admin).get<Spend>('/api/v1/today/spend-by-trade?period=fy'), 200, 'spend by trade');
  // the seeded tenant's orders fall in five named trades and four more: three trades, and the stores order its stock is
  // received against, which names none (J-05)
  expect(read.items.map((i) => i.label)).toEqual(['Furniture', 'Flooring', 'Ceilings', 'Joinery', 'MEP']);
  expect(read.rest.count).toBe(4);
  await expect(runSummary(page)).toHaveText(`${read.label} · ${read.from} to ${read.to}`);
  const expected = read.items.map((i) => [i.label, inr(i.gross), `${String(i.pct)}%`]);
  expected.push([`${String(read.rest.count)} more trades`, inr(read.rest.gross), `${String(read.rest.pct)}%`]);
  expected.push(['Total', inr(read.total), '']);
  expect(await runTable(page)).toEqual(expected);
  // the final Total is the sum of the rows above it
  const sum = read.items.reduce((s, i) => s + BigInt(i.gross), BigInt(read.rest.gross));
  expect(String(sum)).toBe(read.total);
  await expect(page.locator('main [data-hero] table.tbl thead th')).toHaveText(['Trade', 'Total', 'Share']);
});

test('T-RPT-012 · Contract against ordered against billed: rows and figures', async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const page = await asUser(admin);
  await open(page, '/reports?run=projectRollup');
  await expectNotThrottled(page);
  await expect(title(page)).toHaveText('Contract against ordered against billed');
  type Rollup = { count: number; items: Array<{ code: string; name: string; state: string; contractValue: string | null; committed: string; billed: string; health: string }> };
  const read = expectStatus(await asApi(admin).get<Rollup>('/api/v1/rollups/projects'), 200, 'project roll-up');
  expect(read.items.length).toBe(read.count);
  await expect(runSummary(page)).toHaveText(`${String(read.count)} ${read.count === 1 ? 'project' : 'projects'} · ordered so far across them`);
  expect(await runTable(page)).toEqual(
    read.items.map((p) => [`${p.code} · ${p.name}`, p.state.replace(/_/g, ' '), p.contractValue === null ? '' : inr(p.contractValue), inr(p.committed), inr(p.billed), p.health.replace(/-/g, ' ')]),
  );
  await expect(page.locator('main [data-hero] table.tbl thead th')).toHaveText(['Project', 'State', 'Contract', 'Ordered so far', 'Billed', 'Health']);
  await expect(runCount(page)).toHaveText(`${String(read.items.length)} rows`);
});

test('T-RPT-013 · Contract against ordered against billed: inside a project the count is one', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, `/projects/${w.project.id}/reports?run=projectRollup`);
  await expectNotThrottled(page);
  await expect(title(page)).toHaveText('Contract against ordered against billed');
  const firm = expectStatus(await as(w, 'director').get<{ count: number }>('/api/v1/rollups/projects'), 200, 'the firm\'s roll-up');
  expect(firm.count, 'the world holds KOR-01 and KOR-02').toBe(2);
  // one row, the project's own, whatever the summary says
  const mine = expectStatus(
    await as(w, 'director').get<{ items: Array<{ code: string; name: string; state: string; contractValue: string | null; committed: string; billed: string; health: string }> }>(`/api/v1/rollups/projects?ids=${w.project.id}`),
    200,
    'KOR-01 roll-up',
  );
  expect(await runTable(page)).toEqual(
    mine.items.map((p) => [`${p.code} · ${p.name}`, p.state.replace(/_/g, ' '), p.contractValue === null ? '' : inr(p.contractValue), inr(p.committed), inr(p.billed), p.health.replace(/-/g, ' ')]),
  );
  expect(mine.items.map((p) => p.code)).toEqual(['KOR-01']);
  await expect(runCount(page)).toHaveText('1 row');
  await bug('CF-MNY-15', {
    symptom: async () => {
      // the summary counts the firm's projects over the one row
      await expect(runSummary(page)).toHaveText('2 projects · ordered so far across them');
    },
    fixed: async () => {
      await expect(runSummary(page)).toHaveText('1 project · ordered so far across them');
    },
  });
});

test('T-RPT-014 · Contract against ordered against billed: more than 50 projects are all listed and exported', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const w = await ownWorld(testInfo, ['admin', 'director'], { furnished: false });
  const admin = asApi(userOf(w.tenant, 'admin'));
  for (let n = 1; n <= 55; n += 1) {
    const code = `RP-${String(n).padStart(3, '0')}`;
    expectStatus(await admin.post('/api/v1/projects', { code, name: `Fit-out ${code}`, clientName: 'Nilgiri Tech Pvt Ltd' }), 201, `create ${code}`);
  }
  expect(await db.value<number>(`SELECT count(*)::int FROM projects.projects WHERE tenant_id = $1`, [w.tenant.id])).toBe(55);
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/reports?run=projectRollup');
  await expectNotThrottled(page);
  await expect(title(page)).toHaveText('Contract against ordered against billed');
  const { file, text } = await downloadVia(page, exportButton(page));
  await expectScopedName(file.suggestedName, 'report-projectRollup', todayIST(), false);
  const csv = csvOf(text);
  expect(csv.header).toEqual(['Project', 'State', 'Contract', 'Ordered so far', 'Billed', 'Health']);
  await bug('CF-MNY-15', {
    symptom: async () => {
      // 55 projects, under a total of 55, but only the first 50 are listed and exported
      await expect(runSummary(page)).toHaveText('55 projects · ordered so far across them');
      await expect(page.locator('main [data-hero] table.tbl tbody tr')).toHaveCount(50);
      await expect(runCount(page)).toHaveText('50 rows');
      expect(csv.rows.length).toBe(50);
    },
    fixed: async () => {
      await expect(page.locator('main [data-hero] table.tbl tbody tr')).toHaveCount(55);
      await expect(runCount(page)).toHaveText('55 rows');
      expect(csv.rows.length).toBe(55);
      expect(new Set(csv.records.map((r) => r['Project'])).size).toBe(55);
    },
  });
});

test('T-RPT-015 · Unsigned variations', async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const page = await asUser(admin);
  await open(page, '/reports?run=unsignedVariations');
  await expectNotThrottled(page);
  await expect(title(page)).toHaveText('Unsigned variations');
  type Unsigned = { count: number; items: Array<{ number: string; title: string; projectCode: string; clientName: string; costImpact: string; daysWaiting: number | null }> };
  const read = expectStatus(await asApi(admin).get<Unsigned>('/api/v1/projects/change-orders/unsigned'), 200, 'unsigned variations');
  // the seeded tenant has one variation waiting: CO-03 on ANU-01
  expect(read.count).toBe(1);
  expect(read.items.map((v) => [v.number, v.projectCode])).toEqual([['CO-03', 'ANU-01']]);
  await expect(runSummary(page)).toHaveText(`${String(read.count)} waiting for a signature`);
  expect(await runTable(page)).toEqual(
    read.items.map((v) => [v.number, v.title, v.projectCode, v.clientName, inr(v.costImpact), v.daysWaiting === null ? '' : `${String(v.daysWaiting)} days`]),
  );
  await expect(page.locator('main [data-hero] table.tbl thead th')).toHaveText(['Number', 'Title', 'Project', 'Client', 'Cost impact', 'Waiting']);
});

test('T-RPT-016 · Milestones this week', async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const page = await asUser(admin);
  await open(page, '/reports?run=milestonesThisWeek');
  await expectNotThrottled(page);
  await expect(title(page)).toHaveText('Milestones this week');
  type Week = { weekStart: string; weekEnd: string; dueCount: number; delayedCount: number; items: Array<{ name: string; projectCode: string; trade: string; plannedFinish: string; status: string; daysLate: number | null }> };
  const read = expectStatus(await asApi(admin).get<Week>('/api/v1/design-build/milestones/this-week'), 200, 'milestones this week');
  await expect(runSummary(page)).toHaveText(`${read.weekStart} to ${read.weekEnd} · ${String(read.dueCount)} due · ${String(read.delayedCount)} delayed`);
  expect(await runTable(page)).toEqual(
    read.items.map((m) => [m.name, m.projectCode, m.trade, m.plannedFinish, m.status.replace(/_/g, ' '), m.daysLate === null ? '' : `${String(m.daysLate)} days`]),
  );
  await expect(page.locator('main [data-hero] table.tbl thead th')).toHaveText(['Milestone', 'Project', 'Trade', 'Planned finish', 'Status', 'Late by']);
  // the week is the one that holds today (IST), seven days from its first day
  expect(read.weekStart <= todayIST() && todayIST() <= read.weekEnd, 'today is in the week').toBe(true);
  expect(read.weekEnd).toBe(isoDate(6, read.weekStart));
  // the seeded tenant holds 12 milestones; the report lists those planned in the week or delayed, as the database has them
  const held = await milestonesOf(BHITARANG?.slug ?? '', read.weekStart, read.weekEnd);
  expect(held.total).toBe(12);
  expect(read.items.length).toBe(held.listed);
});

test('T-RPT-017 · Site today', async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const page = await asUser(admin);
  await open(page, '/reports?run=siteToday');
  await expectNotThrottled(page);
  await expect(title(page)).toHaveText('Site today');
  type Today = { date: string; sitesReporting: number; sitesTotal: number; openIssues: number; sites: Array<{ code: string; reportedToday: boolean; lastReportOn: string | null }> };
  const read = expectStatus(await asApi(admin).get<Today>('/api/v1/siteops/today'), 200, 'site today');
  expect(read.date).toBe(todayIST());
  // the seeded tenant has four sites
  expect(read.sitesTotal).toBe(4);
  expect(read.sites.map((s) => s.code).sort()).toEqual(['ANU-01', 'KRA-01', 'NCB-02', 'SAN-01']);
  await expect(runSummary(page)).toHaveText(`${read.date} · ${String(read.sitesReporting)} of ${String(read.sitesTotal)} sites reported · ${String(read.openIssues)} open ${read.openIssues === 1 ? 'issue' : 'issues'}`);
  expect(await runTable(page)).toEqual(read.sites.map((s) => [s.code, s.reportedToday ? 'Yes' : 'No', s.lastReportOn ?? 'never']));
  await expect(page.locator('main [data-hero] table.tbl thead th')).toHaveText(['Site', 'Reported today', 'Last report']);
});
