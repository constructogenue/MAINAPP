import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { ORIGIN } from '../support/env';
import { expectStatus } from '../support/api';
import { isoDate } from '../support/ids';
import {
  BHITARANG,
  PROVISION,
  SAMARACHANA,
  WIDE,
  allPages,
  asApi,
  csvOf,
  downloadVia,
  exportButton,
  expectScopedName,
  as,
  inFy,
  milestonesOf,
  quarterMonthLabels,
  expectNotThrottled,
  fxBill,
  open,
  raise,
  receipt,
  runTable,
  todayIST,
  userOf,
  world,
  type Csv,
} from './_helpers';

/**
 * T-RPT-058 to -066: the nine report exports (`/export/report-<key>`, OUT-025, CTL-270).
 *
 * Each file is checked against the run page it was exported from: the header is the page's column labels, and the
 * rows are the page's rows, a money cell printed without the rupee sign and a negative with a plain hyphen. The
 * Money rows run in this worker's world (where the plan's FX-INV and FX-PAY are built); the others read the seeded
 * tenants and write nothing.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

/** What the page prints, as the file prints it: no rupee sign, a hyphen for a minus. */
const asFile = (rows: string[][]): string[][] => rows.map((r) => r.map((c) => c.replace('₹', '').replace('−', '-')));

/** Press the run page's Export, and compare the file with what the page shows. */
async function exportOf(page: Page, key: string, header: string[], scoped = false): Promise<Csv> {
  const link = exportButton(page);
  const { file, text } = await downloadVia(page, link);
  await expectScopedName(file.suggestedName, `report-${key}`, todayIST(), scoped);
  const csv = csvOf(text);
  expect(csv.header).toEqual(header);
  expect(csv.rows).toEqual(asFile(await runTable(page)));
  return csv;
}

test('T-RPT-058 · Report export: Receivables ageing', async ({ asUser, testId }) => {
  const w = await world();
  const invoice = await raise(w, { taxable: '1000000', invoiceDate: inFy(isoDate(-40)), expectedOn: inFy(isoDate(-10)), description: testId });
  await receipt(w, invoice.id, '200000');
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/reports?run=receivablesAgeing');
  await expectNotThrottled(page);
  await expect(exportButton(page)).toHaveAttribute('href', '/export/report-receivablesAgeing?period=fy');
  const csv = await exportOf(page, 'receivablesAgeing', ['Age', 'Invoices', 'Owed', 'Share']);
  expect(csv.records.map((r) => r['Age'])).toEqual(['Not yet due', '1 to 30 days', '31 to 60 days', 'Over 60 days', 'Overdue, all']);
});

test('T-RPT-059 · Report export: Payables ageing', async ({ asUser, testId }) => {
  const w = await world();
  await fxBill(w, testId, { kind: 'C', taxable: '1000000', gst: '0', dueOn: isoDate(-10) });
  await fxBill(w, testId, { kind: 'I', taxable: '2000000', gst: '360000', submittedOnly: true });
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/reports?run=payablesAgeing');
  await expectNotThrottled(page);
  const csv = await exportOf(page, 'payablesAgeing', ['Age', 'Bills', 'Owed', 'Share']);
  expect(csv.records.map((r) => r['Age'])).toEqual(['Not yet due', '1 to 30 days', '31 to 60 days', 'Over 60 days', 'Overdue, all', 'Waiting to be checked']);
  // the waiting row has a count, an amount and no share
  const waiting = csv.records[5];
  expect(waiting?.['Share']).toBe('');
  const owed = expectStatus(await as(w, 'director').get<{ toAcknowledge: { count: number } }>('/api/v1/purchase-orders/bills/ageing'), 200, 'payables ageing');
  expect(waiting?.['Bills']).toBe(String(owed.toAcknowledge.count));
});

test('T-RPT-060 · Report export: Money in and out keeps the period and the project', async ({ asUser }) => {
  const admin = SAMARACHANA?.admin.email ?? '';
  const suk = (await allPages<{ id: string; code: string; name: string }>(asApi(admin), '/api/v1/projects')).find((p) => p.code === 'SUK-01');
  const page = await asUser(admin);
  await page.setViewportSize(WIDE);
  await open(page, '/reports?run=moneyByMonth');
  await expectNotThrottled(page);
  await page.locator('#r-period').selectOption('q');
  await page.locator('#r-project').selectOption({ label: `SUK-01 · ${suk?.name ?? ''}` });
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page).toHaveURL(`${ORIGIN.web}/reports?run=moneyByMonth&period=q&projectId=${suk?.id ?? ''}`);
  await expect(exportButton(page)).toHaveAttribute('href', `/export/report-moneyByMonth?period=q&projectId=${suk?.id ?? ''}`);
  const csv = await exportOf(page, 'moneyByMonth', ['Month', 'Collected', 'Paid out'], true);
  // a quarter to date: the months of this quarter, from its first month to this one
  expect(csv.records.map((r) => r['Month'])).toEqual(quarterMonthLabels(todayIST()));
});

test('T-RPT-061 · Report export: Spend by trade', async ({ asUser }) => {
  const page = await asUser(BHITARANG?.admin.email ?? '');
  await open(page, '/reports?run=spendByTrade');
  await expectNotThrottled(page);
  // a report of a period: its name should say which (O-07)
  const csv = await exportOf(page, 'spendByTrade', ['Trade', 'Total', 'Share'], true);
  expect(csv.records.at(-1)?.['Trade']).toBe('Total');
  expect(csv.records.at(-1)?.['Share']).toBe('');
});

test('T-RPT-062 · Report export: Contract against ordered against billed', async ({ asUser }) => {
  const page = await asUser(BHITARANG?.admin.email ?? '');
  await open(page, '/reports?run=projectRollup');
  await expectNotThrottled(page);
  const csv = await exportOf(page, 'projectRollup', ['Project', 'State', 'Contract', 'Ordered so far', 'Billed', 'Health']);
  expect(csv.rows.length).toBe(6);
});

test('T-RPT-063 · Report export: Unsigned variations', async ({ asUser }) => {
  const page = await asUser(BHITARANG?.admin.email ?? '');
  await open(page, '/reports?run=unsignedVariations');
  await expectNotThrottled(page);
  const csv = await exportOf(page, 'unsignedVariations', ['Number', 'Title', 'Project', 'Client', 'Cost impact', 'Waiting']);
  expect(csv.rows.length).toBe(1);
});

test('T-RPT-064 · Report export: Milestones this week', async ({ asUser }) => {
  const page = await asUser(BHITARANG?.admin.email ?? '');
  await open(page, '/reports?run=milestonesThisWeek');
  await expectNotThrottled(page);
  const csv = await exportOf(page, 'milestonesThisWeek', ['Milestone', 'Project', 'Trade', 'Planned finish', 'Status', 'Late by']);
  // the seeded tenant holds 12 milestones; the file lists those planned in the week or delayed, as the database has them
  const week = expectStatus(await asApi(BHITARANG?.admin.email ?? '').get<{ weekStart: string; weekEnd: string }>('/api/v1/design-build/milestones/this-week'), 200, 'milestones this week');
  const held = await milestonesOf(BHITARANG?.slug ?? '', week.weekStart, week.weekEnd);
  expect(held.total).toBe(12);
  expect(csv.rows.length).toBe(held.listed);
});

test('T-RPT-065 · Report export: Site today', async ({ asUser }) => {
  const page = await asUser(BHITARANG?.admin.email ?? '');
  await open(page, '/reports?run=siteToday');
  await expectNotThrottled(page);
  const csv = await exportOf(page, 'siteToday', ['Site', 'Reported today', 'Last report']);
  expect(csv.rows.length).toBe(4);
});

test('T-RPT-066 · Report export: Pipeline', async ({ asUser }) => {
  const admin = BHITARANG?.admin.email ?? '';
  const page = await asUser(admin);
  await open(page, '/reports?run=pipelineSummary');
  await expectNotThrottled(page);
  const csv = await exportOf(page, 'pipelineSummary', ['Slice', 'Leads', 'Value', 'Which']);
  expect(csv.records.map((r) => r['Slice'])).toEqual(['Quoted', 'Next step this month', 'Closing this month', 'Open']);

  // from a project the export is the same file: Pipeline does not narrow
  const anu = (await allPages<{ id: string; code: string }>(asApi(admin), '/api/v1/projects')).find((p) => p.code === 'ANU-01');
  await open(page, `/projects/${anu?.id ?? ''}/reports?run=pipelineSummary`);
  await expectNotThrottled(page);
  await expect(exportButton(page)).toHaveAttribute('href', '/export/report-pipelineSummary?period=fy');
  const fromProject = await exportOf(page, 'pipelineSummary', ['Slice', 'Leads', 'Value', 'Which']);
  expect(fromProject.rows).toEqual(csv.rows);
});
