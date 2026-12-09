import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { email } from '../support/ids';
import { inviteStaff } from '../support/tenants';
import { expectPageRefused } from '../vendors/_helpers';
import {
  PROVISION,
  UNREACHABLE,
  WIDE,
  as,
  asApi,
  catLink,
  crumbs,
  expectNotThrottled,
  fxBill,
  fyMonthLabels,
  inr,
  open,
  ownWorld,
  reportLink,
  runRows,
  runCount,
  runSummary,
  runTable,
  starOf,
  sub,
  title,
  todayIST,
  userOf,
  world,
  type RptWorld,
  openBills,
} from './_helpers';

/**
 * T-RPT-001 to -007 and -018 to -021: the Reports Center (`/reports`, SCR-057) and Project › Reports (SCR-047).
 *
 * The run rows sign in as a director. Finance held the `reports` module without `view_analytics`, which `/reports`
 * needs (`apps/web/lib/routes.ts:144-145`); CF-RG-79's fix gives it both (migration 0124), asserted in T-RPT-001.
 *
 * Plan deviations: the plan reads the seeded Bhitarang and Samarachana tenants for the centre's own pages. A star is a
 * write to a person's preferences, and "0 favourited" is only true of a person nobody has starred for, so these rows
 * use this worker's world: the main director login is never starred for (T-RPT-005 and -006 invite a director login of
 * their own), and the project is KOR-01 where the plan has SUK-01.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const NINE = ['Receivables ageing', 'Payables ageing', 'Money in and out', 'Spend by trade package', 'Contract against ordered against billed', 'Unsigned variations', 'Milestones this week', 'Site today', 'Pipeline'];

/** A director login of one test's own, so a star it writes is nobody else's. */
async function ownDirector(w: RptWorld, testId: string): Promise<string> {
  return inviteStaff(asApi(userOf(w.tenant, 'admin')), email('dir', testId), ['director'], `Director ${testId}`);
}

/** The reports a person has starred, read from the preference store. */
async function starredBy(w: RptWorld, credential: string): Promise<string[]> {
  const row = await db.maybe(
    `SELECT p.preferences->'starredReports' AS starred
       FROM workflow.person_preferences p JOIN identity.principals i ON i.id = p.principal_id AND i.tenant_id = p.tenant_id
      WHERE p.tenant_id = $1 AND i.email = $2`,
    [w.tenant.id, credential],
  );
  const starred = row?.['starred'];
  return Array.isArray(starred) ? starred.map(String) : [];
}

test('T-RPT-001 · The Reports Center renders', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/reports');
  await expectNotThrottled(page);
  await expect(title(page)).toHaveText('Reports');
  await expect(sub(page)).toHaveText('9 reports in 5 groups · 0 favourited');
  const cats = page.locator('nav.cat-list li a');
  await expect(cats).toHaveText(['Favourites0', 'Money3', 'Buying1', 'Projects3', 'Site1', 'Sales1']);
  await expect(page.getByText('No favourites yet', { exact: true })).toBeVisible();
  await expect(page.getByText('Star a report and it sits here first. Until then, every group is listed.')).toBeVisible();
  // every group is listed, each report in its group
  await expect(page.locator('table.tbl tr.grp th')).toHaveText(['Money3', 'Buying1', 'Projects3', 'Site1', 'Sales1']);
  for (const name of NINE) await expect(reportLink(page, name)).toBeVisible();
  await expect(page.locator('table.tbl tbody tr:not(.grp)')).toHaveCount(9);
  await expect(page.locator('main section[aria-label="All reports"] .pager .count')).toHaveText('9 of 9 reports · 5 groups');

  // CF-RG-79: finance held the reports module without view_analytics, so /reports drew for it only because of N-01
  // while its sidebar had no Reports entry. Either fix makes the two agree (an entry and a page that draws, or neither);
  // the one made gives finance view_analytics (migration 0124), so the fixed branch asserts both are there.
  const financePage = await asUser(userOf(w.tenant, 'finance'));
  await open(financePage, '/reports');
  await expectNotThrottled(financePage);
  const entry = financePage.locator('nav.side-nav a[href="/reports"]');
  // drawn: the Reports page itself, not a refusal or the not-found state in its frame
  const drawn =
    (await title(financePage).count()) > 0 &&
    (await title(financePage).innerText()) === 'Reports' &&
    (await financePage.locator('main [role="alert"]').count()) === 0 &&
    (await financePage.locator('main .empty b.es-h').filter({ hasText: /could not be found$/ }).count()) === 0;
  await bug('CF-RG-79', {
    symptom: async () => {
      expect(await entry.count(), "finance's sidebar has no Reports entry").toBe(0);
      // the page draws for finance while N-01 is open; with N-01 closed the missing action refuses it
      expect(drawn, '/reports draws for finance only while N-01 is open').toBe(isOpen('N-01'));
    },
    fixed: async () => {
      // the plan takes either answer; the fix chose finance holding `view_analytics`, so the entry and the page are there
      const offered = (await entry.count()) > 0;
      expect(offered, "finance's sidebar offers Reports").toBe(true);
      expect(drawn, 'and the page draws for it').toBe(true);
    },
  });
});

test('T-RPT-002 · Project › Reports narrows to the project', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, `/projects/${w.project.id}/reports`);
  await expectNotThrottled(page);
  await expect(title(page)).toHaveText('Reports');
  await expect(sub(page)).toHaveText('9 reports, narrowed to KOR-01 · 0 favourited');
  const pipeline = page.locator('table.tbl tbody tr').filter({ has: page.getByRole('link', { name: 'Pipeline', exact: true }) });
  await expect(pipeline).toContainText('Leads by what happens this month, and their value · firm-wide: leads are not a project’s');
  // the other eight carry no such note
  await expect(page.getByText('firm-wide: leads are not a project’s')).toHaveCount(1);
  // a link in the project's twin stays inside the project
  await expect(reportLink(page, 'Money in and out')).toHaveAttribute('href', `/projects/${w.project.id}/reports?run=moneyByMonth`);
});

test('T-RPT-003 · Reports is closed to roles without the reports module', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  // the financial year's label as the read prints it, from a login that holds every module and action
  const label = expectStatus(await as(w, 'director').get<{ label: string }>('/api/v1/money/by-month'), 200, 'by month, as a director').label;
  for (const role of ['sales', 'site', 'proc'] as const) {
    const page = await asUser(userOf(w.tenant, role));
    await open(page, '/reports?run=moneyByMonth');
    await expectNotThrottled(page);
    // N-01 alone bears on the page. The API read behind it (/money/by-month) also feeds Today for every role, so it is not
    // asserted here: a role may read it without the page being open to it.
    await bug('N-01', {
      symptom: async () => {
        // every staff login reads the report: the module grant is enforced by the sidebar alone
        await expect(title(page), role).toHaveText('Money in and out');
        await expect(runSummary(page), role).toContainText(`${label} · `);
      },
      fixed: async () => {
        // the page is refused: the not-found state or a refusal, exactly one, and no run, no figures
        await expectPageRefused(page, role);
        await expect(runRows(page), role).toHaveCount(0);
        await expect(runSummary(page), role).toHaveCount(0);
      },
    });
  }
});

test('T-RPT-004 · A category link shows one group', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/reports');
  await expectNotThrottled(page);
  await catLink(page, 'Money').click();
  await expect(page).toHaveURL(/\/reports\?cat=Money$/);
  await expect(catLink(page, 'Money')).toHaveAttribute('aria-current', 'true');
  await expect(catLink(page, 'Favourites')).not.toHaveAttribute('aria-current', 'true');
  await expect(page.locator('table.tbl tbody tr:not(.grp)')).toHaveCount(3);
  await expect(page.locator('table.tbl tbody tr:not(.grp) td:first-child a')).toHaveText(['Receivables ageing', 'Payables ageing', 'Money in and out']);
  await expect(page.locator('main section[aria-label="All reports"] .pager .count')).toHaveText('3 of 9 reports · 5 groups');
  // after a reload the group is still the one chosen
  await page.reload();
  await expect(catLink(page, 'Money')).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('table.tbl tbody tr:not(.grp)')).toHaveCount(3);
});

test('T-RPT-005 · Star and unstar from the list', async ({ asUser, testId }) => {
  const w = await world();
  const who = await ownDirector(w, testId);
  const page = await asUser(who);
  await open(page, '/reports');
  await expectNotThrottled(page);
  expect(await starredBy(w, who)).toEqual([]);

  await starOf(page, 'Receivables ageing').click();
  await expect(starOf(page, 'Receivables ageing')).toHaveAttribute('aria-pressed', 'true');
  await expect(starOf(page, 'Receivables ageing')).toHaveAccessibleName('Unfavourite Receivables ageing');
  await expect(catLink(page, 'Favourites')).toHaveText(/^Favourites\s*1$/);
  await expect(sub(page)).toHaveText('9 reports in 5 groups · 1 favourited');
  expect(await starredBy(w, who)).toEqual(['receivablesAgeing']);

  await catLink(page, 'Favourites').click();
  await expect(page).toHaveURL(/\/reports\?cat=favourites$/);
  await expect(page.locator('table.tbl tbody tr:not(.grp) td:first-child a')).toHaveText(['Receivables ageing']);
  await expect(page.locator('main section[aria-label="All reports"] .pager .count')).toHaveText('1 of 9 reports · 5 groups');
  await page.reload();
  await expect(page.locator('table.tbl tbody tr:not(.grp) td:first-child a')).toHaveText(['Receivables ageing']);

  await starOf(page, 'Receivables ageing').click();
  await expect(catLink(page, 'Favourites')).toHaveText(/^Favourites\s*0$/);
  await expect(page.getByText('No favourites yet', { exact: true })).toBeVisible();
  await expect(sub(page)).toHaveText('9 reports in 5 groups · 0 favourited');
  expect(await starredBy(w, who)).toEqual([]);
  await page.reload();
  await expect(page.getByText('No favourites yet', { exact: true })).toBeVisible();
});

test('T-RPT-006 · Star from the run page', async ({ asUser, testId }) => {
  const w = await world();
  const who = await ownDirector(w, testId);
  const page = await asUser(who);
  await open(page, '/reports?run=payablesAgeing');
  await expectNotThrottled(page);
  await expect(starOf(page, 'Payables ageing')).toHaveAttribute('aria-pressed', 'false');
  await starOf(page, 'Payables ageing').click();
  await expect(starOf(page, 'Payables ageing')).toHaveAttribute('aria-pressed', 'true');
  expect(await starredBy(w, who)).toEqual(['payablesAgeing']);
  await page.reload();
  await expect(starOf(page, 'Payables ageing')).toHaveAttribute('aria-pressed', 'true');
  // back on the list the favourite is counted, and it is the report starred from its run page
  await open(page, '/reports');
  await expect(sub(page)).toHaveText('9 reports in 5 groups · 1 favourited');
  await expect(catLink(page, 'Favourites')).toHaveText(/^Favourites\s*1$/);
  await catLink(page, 'Favourites').click();
  await expect(page.locator('table.tbl tbody tr:not(.grp) td:first-child a')).toHaveText(['Payables ageing']);
});

test('T-RPT-007 · A report\'s name opens its run page', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/reports');
  await expectNotThrottled(page);
  await reportLink(page, 'Money in and out').click();
  await expect(page).toHaveURL(/\/reports\?run=moneyByMonth$/);
  // a page the sidebar pins sits under Today (N-16)
  await expect(crumbs(page)).toHaveText(['Today', 'Reports']);
  await expect(crumbs(page).first()).toHaveAttribute('href', '/');
  await expect(crumbs(page).last()).toHaveAttribute('href', '/reports');
  await expect(title(page)).toHaveText('Money in and out');
  await expect(sub(page)).toHaveText('Collected and paid out, by month');
  await expect(page.getByRole('link', { name: 'Export', exact: true })).toHaveAttribute('href', '/export/report-moneyByMonth?period=fy');
  await expect(page.locator('#r-period')).toHaveValue('fy');
  await expect(page.locator('#r-project')).toHaveValue('');
  await expect(page.locator('#r-period').locator('option')).toHaveText(['Financial year to date', 'Quarter to date']);
  await expect(page.getByRole('button', { name: 'Run', exact: true })).toBeVisible();
});

test('T-RPT-018 · Pipeline runs firm-wide, even from a project', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, `/projects/${w.project.id}/reports`);
  await expectNotThrottled(page);
  await reportLink(page, 'Pipeline').click();
  await expect(page).toHaveURL(new RegExp(`/projects/${w.project.id}/reports\\?run=pipelineSummary$`));
  await expect(title(page)).toHaveText('Pipeline');
  await expect(sub(page)).toHaveText('Leads by what happens this month, and their value · firm-wide: leads are not a project’s');
  // Pipeline takes no period and no project: there is no form to narrow it
  await expect(page.locator('#r-project')).toHaveCount(0);
  await expect(page.locator('#r-period')).toHaveCount(0);
  const read = expectStatus(
    await as(w, 'director').get<{
      month: string;
      quoted: { count: number; total: string; names: string[] };
      nextStepThisMonth: { count: number; total: string; names: string[] };
      closingThisMonth: { count: number; total: string; names: string[] };
      open: { count: number; total: string; names: string[] };
    }>('/api/v1/projects/leads/pipeline-summary'),
    200,
    'pipeline summary',
  );
  await expect(runSummary(page)).toHaveText(`${read.month} · ${String(read.open.count)} open ${read.open.count === 1 ? 'lead' : 'leads'}`);
  const slice = (label: string, s: { count: number; total: string; names: string[] }): string[] => [label, String(s.count), inr(s.total), s.names.join(' · ')];
  expect(await runTable(page)).toEqual([
    slice('Quoted', read.quoted),
    slice('Next step this month', read.nextStepThisMonth),
    slice('Closing this month', read.closingThisMonth),
    slice('Open', read.open),
  ]);
});

test('T-RPT-019 · The firm run\'s Project select narrows the report', async ({ asUser, testId }) => {
  const w = await world();
  // a bill on each of two projects, so the narrowed rows differ from the firm's
  await fxBill(w, testId, { kind: 'C', taxable: '4000000', gst: '720000', projectId: w.project.id, dueOn: todayIST() });
  await fxBill(w, testId, { kind: 'C', taxable: '2500000', gst: '450000', projectId: w.project2.id, dueOn: todayIST() });
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/reports?run=payablesAgeing');
  await expectNotThrottled(page);
  await page.locator('#r-project').selectOption({ label: 'KOR-01 · Koramangala office fit-out' });
  await page.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/reports\\?run=payablesAgeing&projectId=${w.project.id}$`));
  await expect(page.locator('#r-project')).toHaveValue(w.project.id);
  const read = expectStatus(
    await as(w, 'director').get<{
      today: string;
      total: string;
      openCount: number;
      overdue: { count: number; total: string; pct: number };
      buckets: Record<'current' | 'days1to30' | 'days31to60' | 'over60', { count: number; total: string; pct: number }>;
      toAcknowledge: { count: number; total: string };
    }>(`/api/v1/purchase-orders/bills/ageing?projectId=${w.project.id}`),
    200,
    'payables ageing for KOR-01',
  );
  await expect(runSummary(page)).toHaveText(`${String(read.openCount)} open ${read.openCount === 1 ? 'bill' : 'bills'} on ${read.today}`);
  const age = (label: string, b: { count: number; total: string; pct: number }): string[] => [label, String(b.count), inr(b.total), `${String(b.pct)}%`];
  expect(await runTable(page)).toEqual([
    age('Not yet due', read.buckets.current),
    age('1 to 30 days', read.buckets.days1to30),
    age('31 to 60 days', read.buckets.days31to60),
    age('Over 60 days', read.buckets.over60),
    age('Overdue, all', read.overdue),
    ['Waiting to be checked', String(read.toAcknowledge.count), inr(read.toAcknowledge.total), ''],
  ]);
  // the rows are the database's: KOR-01's acknowledged, unpaid bills, which are not the firm's (KOR-02 has one too)
  const mine = await openBills(w, w.project.id);
  const firm = await openBills(w, null);
  expect(read.total).toBe(mine.total);
  expect(read.openCount).toBe(mine.count);
  expect(firm.total, 'the firm holds more than KOR-01, so a missing narrowing would show').not.toBe(mine.total);
});

test('T-RPT-020 · Report L1: an empty window says the report ran', async ({ asUser }, testInfo) => {
  // Plan row (amended): "Money in and out" zero-fills the financial year's months by design
  // (`services/finance/src/application/dashboard.ts:103-139`), so on an empty tenant it answers every month so far at
  // ₹0.00 and "<n> rows", never the empty state. The empty state is asserted on the reports that can have no rows
  // (Unsigned variations, and the project roll-up of a tenant with no project).
  const w = await ownWorld(testInfo, ['admin', 'director'], { furnished: false });
  const page = await asUser(userOf(w.tenant, 'director'));
  await open(page, '/reports?run=moneyByMonth');
  await expectNotThrottled(page);
  await expect(title(page)).toHaveText('Money in and out');
  const labels = fyMonthLabels(todayIST());
  const months = await runTable(page);
  expect(months.map((r) => r[0])).toEqual(labels);
  for (const r of months) expect(r.slice(1), `${r[0] ?? ''} holds nothing`).toEqual(['₹0.00', '₹0.00']);
  await expect(runCount(page)).toHaveText(`${String(labels.length)} rows`);
  await expect(page.getByText('Nothing in this window', { exact: true })).toHaveCount(0);

  await open(page, '/reports?run=unsignedVariations');
  await expect(title(page)).toHaveText('Unsigned variations');
  await expect(runSummary(page)).toHaveText('0 waiting for a signature');
  await expect(page.getByText('Nothing in this window', { exact: true })).toBeVisible();
  await expect(page.getByText('The report ran and found no rows for the firm.', { exact: true })).toBeVisible();
  await expect(runCount(page)).toHaveText('0 rows');
  await page.reload();
  await expect(page.getByText('Nothing in this window', { exact: true })).toBeVisible();

  await open(page, '/reports?run=projectRollup');
  await expect(runSummary(page)).toHaveText('0 projects · ordered so far across them');
  await expect(page.getByText('The report ran and found no rows for the firm.', { exact: true })).toBeVisible();
  await expect(runCount(page)).toHaveText('0 rows');
});

test('T-RPT-021 · Report L7: a read failure is not "nothing in this window"', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'director'), 'web', { dead: true });
  await page.setViewportSize(WIDE);
  await page.goto('/reports?run=receivablesAgeing');
  await expect(page.getByText(UNREACHABLE)).toBeVisible();
  await expect(page.getByText('The API is not reachable. Nothing was saved.')).toBeVisible();
  await expect(page.getByText('Nothing in this window')).toHaveCount(0);
  await expect(page.getByText('0 rows')).toHaveCount(0);
  await expect(page.locator('table.tbl')).toHaveCount(0);
});
