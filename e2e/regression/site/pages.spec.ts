import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { isOpen } from '../support/known-bugs';
import { isoDate } from '../support/ids';
import { portalLogin } from '../support/tenants';
import {
  GROUND_CARPENTER,
  FIRST_ELECTRICIAN,
  PROVISION,
  REPORTS,
  SITEOPS,
  asApi,
  bugOnPage,
  controlsOf,
  crumbLinks,
  currentWeek,
  dpr,
  expectForbidden,
  expectThisWeek,
  expectNotThrottled,
  zeroRolePage,
  expectUnreachable,
  h1,
  imp,
  iss,
  makeProject,
  open,
  recceOf,
  reportsOf,
  section,
  siteOf,
  siteTenant,
  stat,
  subLine,
  userOf,
  wide,
} from './_helpers';

/**
 * T-SITE-002…011 and 035: what the site pages draw, who may open them, and the daily report's life across Project ›
 * Site, the weekly aggregate and the client portal.
 *
 * Plan deviations written once:
 * - T-SITE-005 and 035: no control files a report (CF-PO-18), so the fixed branch of each presses a "File this report"
 *   control whose place and name are inferred (one per report on Project › Site). The numbers of the fixed week are
 *   asserted through the API with an explicit `weekStart`; the page's own week, once CF-PO-17 is fixed, is the
 *   current one, and the planted days are September 2026 (every planted date is in the past), so the page's figures
 *   cannot be asserted for them.
 * - T-SITE-006: the client portal counts every report of the project (`client-view.ts`), not only this week's.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = siteTenant('pages', ['admin', 'site', 'engineer', 'finance', 'manager', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const WEEK = ['2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04'];

interface Weekly {
  reportedDays: number;
  missingDates: string[];
  personDays: number;
  personDaysByTrade: Record<string, number>;
  issuable: boolean;
}

test('T-SITE-002 · A zero-role login reads and files site reports', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  await dpr(site, prj.id, '2026-09-28', [GROUND_CARPENTER, FIRST_ELECTRICIAN]);
  await iss(site, prj.id, 'Fire sealant missing at shaft S2', 'blocking');
  const page = await asUser(userOf(t, 'zero'));
  await wide(page);
  const seen: Array<{ path: string; drawn: boolean }> = [];
  for (const [path, marker] of [
    [REPORTS, 'New daily report'],
    [siteOf(prj.id), 'Record report'],
    [controlsOf(prj.id), 'Request'],
  ] as const) {
    await open(page, path);
    // while N-01 is open the page is drawn (its title is there); once it is fixed it is the not-found state or a refusal
    const rendered = await zeroRolePage(page, page.locator('main header.pgh h1.pt'));
    await expectNotThrottled(page);
    seen.push({ path, drawn: rendered && (await page.getByRole('button', { name: marker, exact: true }).count()) + (await page.getByRole('link', { name: marker, exact: true }).count()) > 0 });
  }
  const read = await asApi(userOf(t, 'zero')).get(`${SITEOPS}/daily-reports?projectId=${prj.id}`);
  await bugOnPage(page, 'N-01', {
    symptom: async () => {
      // all three render with their forms, and the API answers the read
      expect(seen.map((s) => s.drawn)).toEqual([true, true, true]);
      expect(read.status).toBe(200);
      expect((read.body as { count: number }).count).toBe(1);
    },
    fixed: async () => {
      expectForbidden(read);
      // no Site entry in the menu, and no form on any of the pages
      expect(seen.map((s) => s.drawn)).toEqual([false, false, false]);
      await expect(page.locator('nav[aria-label="Main"] a[href="/site-reports"]')).toHaveCount(0);
    },
  });
});

test('T-SITE-003 · Project › Site renders its sections', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  await dpr(site, prj.id, '2026-09-28', [GROUND_CARPENTER, FIRST_ELECTRICIAN], 'Grid ceiling 60% done on GF; DB-2 dressing started');
  await iss(site, prj.id, 'Fire sealant missing at shaft S2', 'blocking');
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, siteOf(prj.id));
  await expect(h1(page)).toHaveText('Site');
  await expect(crumbLinks(page)).toHaveText([prj.code, 'Build']);

  const latest = section(page, 'Latest report — 2026-09-28');
  await expect(latest).toHaveCount(1);
  await expect(latest.locator('.pill')).toHaveText('Draft');
  await expect(latest).toContainText('23 on site.');
  await expect(latest).toContainText('Grid ceiling 60% done on GF; DB-2 dressing started');
  const photos = page.locator('main .notice').filter({ has: page.locator('strong.t', { hasText: 'No photographs on a report' }) });
  await expect(photos).toHaveCount(1);

  const issues = section(page, 'Open site issues');
  await expect(issues.locator('h2.ct .sub')).toHaveText('1 open');
  const issueRow = issues.locator('tbody tr').filter({ hasText: 'Fire sealant missing at shaft S2' });
  await expect(issueRow).toHaveCount(1);
  await expect(issueRow.locator('.pill')).toHaveText('Stops work');
  await expect(issueRow.getByRole('button', { name: 'Resolve', exact: true })).toBeVisible();

  const all = section(page, 'All reports for this project');
  const reportRow = all.locator('tbody tr').filter({ hasText: '2026-09-28' });
  await expect(reportRow).toHaveCount(1);
  await expect(reportRow.locator('.pill')).toHaveText('Draft');
  await expect(reportRow).toContainText('Grid ceiling 60% done on GF; DB-2 dressing started');
  await expect(section(page, 'Record a daily report')).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'Every site’s daily reports' })).toHaveAttribute('href', REPORTS);
  await expectNotThrottled(page);
});

test('T-SITE-004 · Project › Site "This week" never renders', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  await dpr(site, prj.id, '2026-09-28', [GROUND_CARPENTER, FIRST_ELECTRICIAN]);
  // the route wants a week: the page's call carries none
  const noWeek = await site.get(`${SITEOPS}/weekly/${prj.id}`);
  expect(noWeek.status).toBe(400);
  expect(noWeek.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'weekStart must be a date, as YYYY-MM-DD' });
  const page = await asUser(userOf(t, 'site'));
  await open(page, siteOf(prj.id));
  await expect(h1(page)).toHaveText('Site');
  await expect(section(page, 'Latest report — 2026-09-28')).toHaveCount(1);
  await bugOnPage(page, 'CF-PO-17', {
    symptom: async () => {
      await expect(section(page, 'This week')).toHaveCount(0);
      // and nothing says why: the only notice on the page is the one about photographs
      await expect(page.locator('main .notice')).toHaveCount(1);
    },
    fixed: async () => {
      // the page reads the CURRENT week; the draft of 2026-09-28 is in another one, so nothing is reported in this
      await expectThisWeek(page, currentWeek(), { days: [], personDays: 0, byTrade: null });
    },
  });
});

test('T-SITE-107 · Project › Site "This week" prints the figures of the reports filed in the current week, and not a draft', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  const week = currentWeek();
  // this week's Monday is never after today, so a report may be written for it on any day of the week
  const monday = week.monday;
  const made = await dpr(site, prj.id, monday, [{ floor: 'Ground', trade: 'Carpenter', headCount: 9 }]);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  // a draft is not a day reported: the week has none, and no person-days
  await open(page, siteOf(prj.id));
  await expectThisWeek(page, week, { days: [], personDays: 0, byTrade: null });
  // filed, the day is reported and its people are counted, by trade
  expectStatus(await site.post(`${SITEOPS}/daily-reports/${made.id}/submit`, {}), 200, 'file the report');
  for (const reloaded of [false, true]) {
    await open(page, siteOf(prj.id));
    if (reloaded) await page.reload();
    await expectThisWeek(page, week, { days: [monday], personDays: 9, byTrade: '9 Carpenter' });
  }
});

test('T-SITE-005 · Every report stays Draft, and the week counts none of them', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  for (const day of WEEK) await dpr(site, prj.id, day, [GROUND_CARPENTER]);
  const manager = asApi(userOf(t, 'manager'));
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, siteOf(prj.id));
  const all = section(page, 'All reports for this project');
  await expect(all.locator('tbody tr')).toHaveCount(7);
  const file = page.getByRole('button', { name: 'File this report' }).or(page.getByRole('link', { name: 'File this report' }));
  await bugOnPage(page, 'CF-PO-18', {
    symptom: async () => {
      await expect(all.locator('tbody tr .pill')).toHaveText(Array.from({ length: 7 }, () => 'Draft'));
      await expect(file).toHaveCount(0);
      const week = expectStatus(await manager.get<Weekly>(`${SITEOPS}/weekly/${prj.id}?weekStart=2026-09-28`), 200, 'weekly');
      expect(week).toMatchObject({ reportedDays: 0, missingDates: WEEK, issuable: false });
      expect((await reportsOf(t, prj.id)).map((r) => r.submitted)).toEqual(Array.from({ length: 7 }, () => false));
    },
    fixed: async () => {
      // the control is inferred (nothing draws one today): one per report on this page, named "File this report"
      // each press answered by the server: one more row drawn Filed, before the reload. Not any action's answer (the page's
      // Recent note posts one on every load), and not the button going (the press hides it while the action is in flight,
      // and a reload then cuts the action off)
      const filed = all.locator('tbody tr .pill').filter({ hasText: /^Filed$/ });
      for (let n = 0; n < 7; n += 1) {
        await expect(file).toHaveCount(7 - n);
        await file.first().click();
        await expect(filed).toHaveCount(n + 1);
        await page.reload();
      }
      await expect(all.locator('tbody tr .pill')).toHaveText(Array.from({ length: 7 }, () => 'Filed'));
      const week = expectStatus(await manager.get<Weekly>(`${SITEOPS}/weekly/${prj.id}?weekStart=2026-09-28`), 200, 'weekly');
      expect(week).toMatchObject({ reportedDays: 7, missingDates: [], issuable: true });
      expect((await reportsOf(t, prj.id)).map((r) => r.submitted)).toEqual(Array.from({ length: 7 }, () => true));
    },
  });
});

test('T-SITE-006 · The client portal counts draft reports as reported days', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  const days = [isoDate(-3), isoDate(-2), isoDate(-1)];
  for (const day of days) await dpr(site, prj.id, day, [GROUND_CARPENTER]);
  expect((await reportsOf(t, prj.id)).map((r) => r.submitted)).toEqual([false, false, false]);
  const client = await portalLogin(t, 'client', prj.id, `Anuvanshik ${testId}`);
  const page = await asUser(client.email, 'client-portal');
  await page.goto(`/projects/${prj.id}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Progress' })).toBeVisible();
  await expectNotThrottled(page);
  const figure = page.locator('.stat').filter({ has: page.locator('.l').getByText('Days reported', { exact: true }) }).locator('.v');
  await bugOnPage(page, 'RPT-A-8', {
    symptom: async () => {
      await expect(figure).toHaveText('3');
    },
    fixed: async () => {
      await expect(figure).toHaveText('0');
    },
  });
});

test('T-SITE-007 · Measurements & imprest, no project: a chooser', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, '/site-controls');
  await expect(h1(page)).toHaveText('Measurements & imprest');
  await expect(subLine(page)).toHaveText('site cash and joint measurement are kept per project — choose which');
  const head = page.locator('main table.tbl thead th');
  await expect(head.filter({ hasText: /\S/ })).toHaveText(['Code', 'Project', 'Client']);
  const row = page.locator('main table.tbl tbody tr').filter({ hasText: prj.code });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Anuvaad Biosciences Pvt Ltd');
  const notice = page.locator('main .notice').filter({ has: page.locator('strong.t', { hasText: 'Retention is on its own page, and releasing it is not built' }) });
  await expect(notice.getByRole('link', { name: 'Retention', exact: true })).toHaveAttribute('href', '/retention');
  await row.getByRole('link', { name: 'Open', exact: true }).click();
  await expect(page).toHaveURL((u) => u.pathname === '/site-controls' && u.searchParams.get('projectId') === prj.id);
  await expect(crumbLinks(page)).toHaveText(['Site', prj.code]);
  await expectNotThrottled(page);
});

test('T-SITE-008 · Measurements & imprest for a project: ledger, sheet, exports, forms', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await imp(t, prj.id, 'requested');
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, controlsOf(prj.id));
  await expect(h1(page)).toHaveText('Measurements & imprest');
  await expect(crumbLinks(page)).toHaveText(['Site', prj.code]);
  await expect(subLine(page)).toHaveText(`${prj.name} · Anuvaad Biosciences Pvt Ltd`);
  const header = page.locator('main header.pgh');
  // site holds no `export_data` (RPT-C-27): its exports are not offered; the administrator's are (T-SITE-075)
  await expect(header.getByRole('link', { name: 'Measurements', exact: true })).toHaveCount(0);
  await expect(header.getByRole('link', { name: 'Imprest', exact: true })).toHaveCount(0);
  const primary = header.getByRole('link', { name: 'Request petty cash', exact: true });
  await expect(primary).toHaveAttribute('href', '#request');
  await primary.click();
  await expect(page).toHaveURL(/#request$/);
  await expect(page.locator('#request')).toBeInViewport();
  const ledger = section(page, 'Ledger');
  await expect(ledger.locator('table.ledger thead th')).toHaveText(['Purpose', 'Status', 'Requested', 'Sanctioned', 'Reconciled', 'Action']);
  await expect(ledger.locator('tbody tr')).toHaveCount(1);
  await expect(section(page, 'Measurement sheet')).toHaveCount(1);
  await expect(section(page, 'Record a measurement')).toHaveCount(1);
  await expect(section(page, 'Request petty cash')).toHaveCount(1);
  await expectNotThrottled(page);
});

test('T-SITE-009 · Measurements & imprest has no project entry, and the top bar says "All projects"', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, siteOf(prj.id));
  // the project's menu is the sidebar of a project page: it is drawn, and it carries Site
  const nav = page.locator('nav[aria-label="Main"]');
  await expect(nav.locator(`a[href="/projects/${prj.id}/site"]`)).toHaveCount(1);
  const entries = await nav.locator('a[href*="/site-controls"]').count();
  await open(page, controlsOf(prj.id));
  await expect(crumbLinks(page)).toHaveText(['Site', prj.code]);
  const scope = page.locator('header.topbar .sc').first();
  await bugOnPage(page, 'N-18', {
    symptom: async () => {
      expect(entries).toBe(0);
      await expect(scope).toHaveText('All projects');
    },
    fixed: async () => {
      expect(entries).toBe(1);
      await expect(scope).toHaveText(prj.code);
    },
  });
});

test('T-SITE-010 · Project › Recce renders its empty state, export and form', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  await open(page, recceOf(prj.id));
  await expect(h1(page)).toHaveText('Recce');
  const every = section(page, 'Every survey');
  // the engineer holds no `export_data` (RPT-C-27): the survey export is not offered to it (T-SITE-103 exports)
  await expect(every.getByRole('link', { name: 'Export', exact: true })).toHaveCount(0);
  await expect(every.locator('.empty .es-h')).toHaveText('No site survey recorded');
  const notice = page.locator('main .notice').filter({ has: page.locator('strong.t', { hasText: 'No checklist, no lead link, no efficiency ratio, and no photographs' }) });
  await expect(notice).toHaveCount(1);
  await expect(section(page, 'Record a survey').getByRole('button', { name: 'Record survey', exact: true })).toBeVisible();
  await expectNotThrottled(page);
});

test('T-SITE-011 · E5 on the pages: the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const dead = await asUser(userOf(t, 'site'), 'web', { dead: true });
  for (const path of [REPORTS, siteOf(prj.id), '/site-controls', recceOf(prj.id)]) {
    await dead.goto(path);
    await expectUnreachable(dead);
  }
});

test('T-SITE-035 · A filed week makes Project › Site "This week" whole', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  const heads = [23, 25, 20, 22, 24, 18, 0];
  for (const [i, day] of WEEK.entries()) await dpr(site, prj.id, day, [{ floor: 'Ground', trade: 'Carpenter', headCount: heads[i] ?? 0 }]);
  const manager = asApi(userOf(t, 'manager'));
  const page = await asUser(userOf(t, 'manager'));
  await wide(page);
  await open(page, siteOf(prj.id));
  await expect(section(page, 'All reports for this project').locator('tbody tr')).toHaveCount(7);
  const file = page.getByRole('button', { name: 'File this report' }).or(page.getByRole('link', { name: 'File this report' }));
  const weekly = async (): Promise<Weekly> => expectStatus(await manager.get<Weekly>(`${SITEOPS}/weekly/${prj.id}?weekStart=2026-09-28`), 200, 'weekly');
  await bugOnPage(page, ['CF-PO-17', 'CF-PO-18'], {
    symptom: async () => {
      if (isOpen('CF-PO-17')) {
        await expect(section(page, 'This week')).toHaveCount(0);
      } else {
        // CF-PO-17 fixed, CF-PO-18 still open: the section draws. What it prints for a week of drafts is unobserved
        // (the page's own week is the current one), so only that it draws is asserted.
        await expect(section(page, 'This week')).toHaveCount(1);
      }
      if (isOpen('CF-PO-18')) {
        await expect(section(page, 'All reports for this project').locator('tbody tr .pill')).toHaveText(Array.from({ length: 7 }, () => 'Draft'));
        expect(await weekly()).toMatchObject({ reportedDays: 0, personDays: 0, issuable: false });
      }
    },
    fixed: async () => {
      // each press answered by the server: one more row drawn Filed, before the reload (see T-SITE-005)
      const filed = section(page, 'All reports for this project').locator('tbody tr .pill').filter({ hasText: /^Filed$/ });
      for (let n = 0; n < 7; n += 1) {
        await expect(file).toHaveCount(7 - n);
        await file.first().click();
        await expect(filed).toHaveCount(n + 1);
        await page.reload();
      }
      // the page reads the CURRENT week, which holds none of these reports: all seven days still to file
      await expectThisWeek(page, currentWeek(), { days: [], personDays: 0, byTrade: null });
      expect(await weekly()).toMatchObject({ reportedDays: 7, missingDates: [], personDays: 132, personDaysByTrade: { Carpenter: 132 }, issuable: true });
    },
  });
});
