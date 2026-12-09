import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { captureDownload, csvRecords } from '../support/files';
import { todayIST } from '../support/ids';
import { formHydrated } from '../support/hydration';
import { freshTenant } from '../support/tenants';
import { badge, title as viewTitle, viewsOpener } from '../stock/_helpers';
import {
  FIRST_ELECTRICIAN,
  GROUND_CARPENTER,
  PROVISION,
  REPORTS,
  SITEOPS,
  asApi,
  bugOnPage,
  chip,
  chips,
  chooseFilter,
  dayLabel,
  dpr,
  expectNotThrottled,
  expectUnreachable,
  goesTo,
  iss,
  kebabItem,
  literalProject,
  makeProject,
  newReportForm,
  open,
  pagerLine,
  reportRows,
  reportTable,
  siteOf,
  siteTenant,
  stat,
  subLine,
  userOf,
  wide,
  fillReport,
  submit,
  successOf,
} from './_helpers';

/**
 * T-SITE-001, 027…034, 036, 037: the Site › Daily reports list.
 *
 * Plan deviations written once:
 * - A test that asserts a tenant-wide figure takes a `freshTenant` and the plan's literal codes (`HNJ-01`, `KHR-02`).
 *   T-SITE-028, 036 and 037 read one tenant (`listTenant`) that is seeded once and never written to afterwards: HNJ-01 and
 *   KHR-02 with two reports each (four in all) and ABC-03 with none. T-SITE-036's file therefore holds those four reports,
 *   not the plan's three.
 * - The pager is the list pager: `Total <n> reports · <per page> per page · <from>–<to>`, not the plan's "1–25 of 30". The
 *   recent view (no page size chosen) shows 4 rows.
 * - T-SITE-029 reads the sorted list scoped to the test's own project, so the shared tenant's other reports do not
 *   interleave.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = siteTenant('list', ['admin', 'site']);

/** Seeded once, read by T-SITE-028, 036 and 037. */
const seeded: { hnj: { id: string; code: string }; khr: { id: string; code: string }; abc: { id: string; code: string } } = {
  hnj: { id: '', code: 'HNJ-01' },
  khr: { id: '', code: 'KHR-02' },
  abc: { id: '', code: 'ABC-03' },
};
const NOTES_HNJ = 'Grid ceiling 60% done on GF; DB-2 dressing started';
const listTenant = siteTenant('list-seeded', ['admin', 'site'], async (t) => {
  const site = asApi(userOf(t, 'site'));
  const hnj = await literalProject(t, 'HNJ-01', 'R&D lab fit-out, Hinjewadi Phase 2');
  const khr = await literalProject(t, 'KHR-02', 'Kharadi office floor 7');
  const abc = await literalProject(t, 'ABC-03', 'Baner clinic fit-out');
  await dpr(site, hnj.id, '2026-09-28', [GROUND_CARPENTER, FIRST_ELECTRICIAN], NOTES_HNJ);
  await dpr(site, hnj.id, '2026-09-29', [GROUND_CARPENTER]);
  await dpr(site, khr.id, '2026-09-28', [{ floor: 'Ground', trade: 'Mason', headCount: 6 }]);
  await dpr(site, khr.id, '2026-09-29', [], 'Rain, no work');
  seeded.hnj.id = hnj.id;
  seeded.khr.id = khr.id;
  seeded.abc.id = abc.id;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION * 2);
  await tenantOf();
  await listTenant();
});

test('T-SITE-001 · Daily reports renders its day card, stats and list', async ({ asUser }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'site']);
  const hnj = await literalProject(t, 'HNJ-01', 'R&D lab fit-out, Hinjewadi Phase 2');
  await literalProject(t, 'KHR-02', 'Kharadi office floor 7');
  const site = asApi(userOf(t, 'site'));
  await dpr(site, hnj.id, '2026-09-28', [GROUND_CARPENTER, FIRST_ELECTRICIAN], NOTES_HNJ);
  await iss(site, hnj.id, 'Fire sealant missing at shaft S2', 'blocking');
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, REPORTS);
  await expect(viewTitle(page)).toHaveText('All reports');
  await expect(subLine(page)).toHaveText('daily reports from 2 sites · none filed today yet · 1 on 2026-09-28');
  // nobody filed today, so the head count has nothing to sum
  await expect(stat(page, 'On site today, all projects').locator('.v')).toHaveText('—');
  await expect(stat(page, 'On site today, all projects').locator('.n')).toHaveText('no report filed today records a head count');
  const none = stat(page, 'Sites with no report today');
  await expect(none.locator('.v')).toHaveText('2');
  expect([
    'HNJ-01 · KHR-02 (never filed) still to file',
    'KHR-02 (never filed) · HNJ-01 still to file',
  ]).toContain(((await none.locator('.n').textContent()) ?? '').replace(/\s+/g, ' ').trim());
  const open1 = stat(page, 'Open site issues');
  await expect(open1.locator('.v')).toHaveText('1');
  await expect(open1.locator('.n')).toHaveText('1 stopping work');
  const card = page.locator('[data-hero]');
  await expect(card.locator('h2.ct')).toContainText('2026-09-28 — HNJ-01');
  await expect(card.locator('h2.ct .sub')).toHaveText('draft');
  const cells = card.locator('.daysum > div');
  await expect(cells).toHaveCount(4);
  await expect(cells.nth(0)).toContainText('23');
  await expect(cells.nth(0)).toContainText('on site');
  await expect(cells.nth(1)).toContainText('1');
  await expect(cells.nth(1)).toContainText('issues open');
  await expect(cells.nth(2)).toContainText('0');
  await expect(cells.nth(2)).toContainText('photos');
  await expect(cells.nth(3)).toContainText('Draft');
  await expect(cells.nth(3)).toContainText('status');
  const rows = await reportRows(page);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.[0]).toMatch(dayLabel('Mon', 28, 'Sep'));
  expect(rows[0]?.slice(1)).toEqual(['HNJ-01', '23', 'Draft']);
  await expect(reportTable(page).locator('tbody tr td.row-act').getByRole('link', { name: 'Open', exact: true })).toHaveCount(1);
  await expect(page.locator('main header.pgh').getByRole('link', { name: 'New daily report', exact: true })).toHaveAttribute('href', '/site-reports?new=1#record');
  const listed = expectStatus(await site.get<{ items: Array<{ headCount: number | null }> }>(`${SITEOPS}/daily-reports`), 200, 'list reports');
  expect(listed.items[0]?.headCount).toBe(23);
  await expectNotThrottled(page);
});

test('T-SITE-027 · L1: no reports yet', async ({ asUser }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'site']);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  // on no team yet: it is told why, and offered no report it has no site for (ADR-0018)
  await open(page, REPORTS);
  const noTeam = page.locator('main .empty');
  await expect(noTeam.locator('.es-h')).toHaveText('You are on no project yet');
  await expect(noTeam.locator('p').first()).toHaveText('Your role reaches only the projects you are on. An administrator puts you on one from its Team page.');
  await expect(noTeam.getByRole('link', { name: 'New daily report', exact: true })).toHaveCount(0);
  await literalProject(t, 'HNJ-01', 'R&D lab fit-out, Hinjewadi Phase 2');
  await open(page, REPORTS);
  const empty = page.locator('main .empty');
  await expect(empty.locator('.es-h')).toHaveText('No daily report yet');
  await expect(empty.locator('p').first()).toHaveText('The site files one a day, from a phone; the head count and the notes land here.');
  await expect(empty.getByRole('link', { name: 'New daily report', exact: true })).toBeVisible();
  // no toolbar, no pager, no day card
  await expect(page.locator('main .pager')).toHaveCount(0);
  await expect(page.locator('main details.fwrap')).toHaveCount(0);
  await expect(page.locator('[data-hero]')).toHaveCount(0);
  await expect(reportTable(page)).toHaveCount(0);
  await expectNotThrottled(page);
});

test('T-SITE-028 · L3: the Site filter narrows to one project', async ({ asUser }) => {
  const t = await listTenant();
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, REPORTS);
  await chooseFilter(page, 'Site', { label: 'HNJ-01' });
  await expect(page).toHaveURL((u) => u.searchParams.get('project') === seeded.hnj.id);
  const rows = await reportRows(page);
  expect(rows.map((r) => r.slice(1, 2))).toEqual([['HNJ-01'], ['HNJ-01']]);
  await expect(chips(page)).toHaveCount(1);
  await expect(chip(page, 'Site')).toContainText('HNJ-01');
  expect(await pagerLine(page)).toBe('Total 2 reports filtered from 4 · 4 per page · 1–2');
  const asked = expectStatus(await asApi(userOf(t, 'site')).get<{ count: number }>(`${SITEOPS}/daily-reports?projectId=${seeded.hnj.id}`), 200, 'reports of HNJ-01');
  expect(asked.count).toBe(2);
  // a site with no report
  await open(page, `${REPORTS}?project=${seeded.abc.id}`);
  const empty = page.locator('main .empty');
  await expect(empty.locator('.es-h')).toHaveText('No report matches this filter');
  const clear = empty.getByRole('link', { name: 'Clear the filter', exact: true });
  await goesTo(page, () => clear.click());
  expect(await reportRows(page)).toHaveLength(4);
  await expectNotThrottled(page);
});

test('T-SITE-029 · L4: newest and oldest first, from the kebab and the Day header', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  for (const day of ['2026-09-26', '2026-09-27', '2026-09-28']) await dpr(site, prj.id, day, [GROUND_CARPENTER]);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const days = async (): Promise<string[]> => (await reportRows(page)).map((r) => /\b(\d{2}) Sep/.exec(r[0] ?? '')?.[1] ?? r[0] ?? '');
  await open(page, `${REPORTS}?project=${prj.id}&limit=25`);
  expect(await days()).toEqual(['28', '27', '26']);
  await goesTo(page, async () => (await kebabItem(page, 'Oldest first')).click());
  await expect(page).toHaveURL((u) => u.searchParams.get('sort') === 'date:asc');
  expect(await days()).toEqual(['26', '27', '28']);
  await goesTo(page, () => reportTable(page).locator('thead th a.sort', { hasText: 'Day' }).click());
  await expect(page).toHaveURL((u) => u.searchParams.get('sort') === null);
  expect(await days()).toEqual(['28', '27', '26']);
  await goesTo(page, async () => (await kebabItem(page, 'Oldest first')).click());
  await goesTo(page, async () => (await kebabItem(page, 'Newest first')).click());
  await expect(page).toHaveURL((u) => u.searchParams.get('sort') === null);
  expect(await days()).toEqual(['28', '27', '26']);
  await expectNotThrottled(page);
});

test('T-SITE-030 · L5: the recent view shows 4, then the full list pages', async ({ asUser }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'site']);
  const hnj = await literalProject(t, 'HNJ-01', 'R&D lab fit-out, Hinjewadi Phase 2');
  const site = asApi(userOf(t, 'site'));
  for (let n = 1; n <= 30; n += 1) await dpr(site, hnj.id, `2026-08-${String(n).padStart(2, '0')}`, [GROUND_CARPENTER]);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, REPORTS);
  expect(await reportRows(page)).toHaveLength(4);
  expect(await pagerLine(page)).toBe('Total 30 reports · 4 per page · 1–4');
  // "All 30 reports" is the phone's link (styles.css `.recent-all`): in the page, not drawn on a laptop
  const all = page.locator('main .recent-all a').filter({ hasText: /^All 30 reports$/ });
  await expect(all).toHaveAttribute('href', /limit=25/);
  await expect(all).toBeHidden();
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(all).toBeVisible();
  await goesTo(page, () => all.click());
  await expect(page).toHaveURL((u) => u.searchParams.get('limit') === '25');
  await wide(page);
  expect(await reportRows(page)).toHaveLength(25);
  expect(await pagerLine(page)).toBe('Total 30 reports · 25 per page · 1–25');
  const next = page.locator('main .pager a[aria-label="Next page"]');
  const prev = page.locator('main .pager a[aria-label="Previous page"]');
  await expect(prev).toHaveAttribute('aria-disabled', 'true');
  await goesTo(page, () => next.click());
  expect(await reportRows(page)).toHaveLength(5);
  expect(await pagerLine(page)).toBe('Total 30 reports · 25 per page · 26–30');
  await expect(next).toHaveAttribute('aria-disabled', 'true');
  await goesTo(page, () => prev.click());
  expect(await pagerLine(page)).toBe('Total 30 reports · 25 per page · 1–25');
  await expectNotThrottled(page);
});

test('T-SITE-031 · L6: a new report appears first, and the menu\'s "no report" count falls', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'site']);
  const hnj = await literalProject(t, 'HNJ-01', 'R&D lab fit-out, Hinjewadi Phase 2');
  await literalProject(t, 'KHR-02', 'Kharadi office floor 7');
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, `${REPORTS}?new=1#record`);
  await expect(badge(page, REPORTS)).toHaveText('2 sites that have never filed a report');
  await expect(badge(page, REPORTS)).toHaveAttribute('title', '2 sites that have never filed a report');
  const today = todayIST();
  const form = newReportForm(page);
  await formHydrated(form.getByRole('button', { name: 'Record report', exact: true }));
  await fillReport(form, { project: `${hnj.code} — ${hnj.name}`, date: today, rows: [['Ground', 'Carpenter', '9']] });
  await submit(page, form, 'Record report');
  await expect(successOf(form)).toHaveText(`Recorded for ${today}.`);
  await page.reload();
  // CF-RG-31: one item takes the plural, in the sidebar's count as in the pagers
  await bugOnPage(page, 'CF-RG-31', {
    symptom: async () => {
      await expect(badge(page, REPORTS)).toHaveText('1 sites that have never filed a report');
      await expect(badge(page, REPORTS)).toHaveAttribute('title', '1 sites that have never filed a report');
    },
    fixed: async () => {
      await expect(badge(page, REPORTS)).toHaveText('1 site that has never filed a report');
      await expect(badge(page, REPORTS)).toHaveAttribute('title', '1 site that has never filed a report');
    },
  });
  const rows = await reportRows(page);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.slice(1)).toEqual(['HNJ-01', '9', 'Draft']);
  const none = stat(page, 'Sites with no report today');
  await expect(none.locator('.v')).toHaveText('1');
  await expect(none.locator('.n')).toHaveText('KHR-02 (never filed) still to file');
  await expectNotThrottled(page);
});

test('T-SITE-032 · L7: a read failure is not shown as "No daily report yet"', async ({ asUser }) => {
  const t = await tenantOf();
  const dead = await asUser(userOf(t, 'site'), 'web', { dead: true });
  await dead.goto(REPORTS);
  await expectUnreachable(dead);
  await expect(dead.getByText('No daily report yet')).toHaveCount(0);
});

test('T-SITE-033 · A row\'s "Open" and site link go to the project\'s Site tab', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await dpr(asApi(userOf(t, 'site')), prj.id, '2026-09-28', [GROUND_CARPENTER, FIRST_ELECTRICIAN]);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const list = `${REPORTS}?project=${prj.id}`;
  const landed = async (): Promise<void> => {
    await expect(page).toHaveURL((u) => u.pathname === siteOf(prj.id));
  };
  await open(page, list);
  await goesTo(page, () => reportTable(page).locator('tbody tr td.row-act').getByRole('link', { name: 'Open', exact: true }).click());
  await landed();
  await page.goBack();
  await expect(reportTable(page)).toBeVisible();
  await goesTo(page, () => reportTable(page).locator('tbody tr').getByRole('link', { name: prj.code, exact: true }).click());
  await landed();
  await page.goBack();
  await goesTo(page, () => page.locator('[data-hero]').getByRole('link', { name: 'Open the site', exact: true }).click());
  await landed();
  await expectNotThrottled(page);
});

interface Preferences {
  columns: Record<string, string[]>;
}

test('T-SITE-034 · Column chooser and saved view on daily reports', async ({ asUser }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'site']);
  const hnj = await literalProject(t, 'HNJ-01', 'R&D lab fit-out, Hinjewadi Phase 2');
  const khr = await literalProject(t, 'KHR-02', 'Kharadi office floor 7');
  const site = asApi(userOf(t, 'site'));
  await dpr(site, hnj.id, '2026-09-28', [GROUND_CARPENTER]);
  await dpr(site, khr.id, '2026-09-28', [GROUND_CARPENTER]);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const heads = async (): Promise<string[]> => {
    await expect(reportTable(page)).toBeVisible();
    return (await reportTable(page).locator('thead th:not(.check)').allTextContents()).map((s) => s.trim());
  };
  await open(page, REPORTS);
  expect(await heads()).toEqual(['Day', 'Site', 'On site', 'Status', '']);
  const wrap = page.locator('main details.colwrap');
  await wrap.locator('> summary').click();
  const pop = wrap.getByRole('dialog', { name: 'Columns' });
  await expect(pop.locator('input[name="column"][value="day"]')).toBeDisabled();
  await expect(pop.locator('input[name="column"][value="site"]')).toBeDisabled();
  await pop.getByLabel('On site').uncheck();
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await pop.getByRole('button', { name: 'Apply' }).click();
  await answered;
  await expectNotThrottled(page);
  await expect.poll(heads).toEqual(['Day', 'Site', 'Status', '']);
  const prefs = expectStatus(await site.get<Preferences>('/api/v1/shell/preferences'), 200, 'read preferences');
  expect(prefs.columns['daily-reports']).toEqual(['status', 'open']);
  await page.reload();
  expect(await heads()).toEqual(['Day', 'Site', 'Status', '']);

  // a view: the Site filter, saved as "HNJ only"
  await chooseFilter(page, 'Site', { label: 'HNJ-01' });
  const viewsWrap = page.locator('main header.pgh details.views-wrap');
  const menu = page.locator('main header.pgh [role="listbox"][aria-label="Views"]');
  if ((await viewsWrap.getAttribute('open')) === null) await viewsOpener(page).click();
  await expect(menu).toBeVisible();
  const details = menu.locator('details.views-new');
  if ((await details.getAttribute('open')) === null) await details.locator('> summary').click();
  await menu.locator('form.views-form input[name="name"]').fill('HNJ only');
  await menu.getByRole('button', { name: 'Save the view' }).click();
  await expect(page).toHaveURL(/\/site-reports\?view=[0-9a-f-]{36}$/);
  const saved = expectStatus(await site.get<{ items: Array<{ id: string; name: string; criteria: Record<string, string>; columns: string[] | null }> }>('/api/v1/shell/views?list=daily-reports'), 200, 'list views').items;
  expect(saved.map((v) => v.name)).toEqual(['HNJ only']);
  expect(saved[0]?.criteria).toMatchObject({ project: hnj.id });
  expect(saved[0]?.columns).toEqual(['status', 'open']);
  // the view reapplies from the plain list, through the menu
  await open(page, REPORTS);
  expect(await reportRows(page)).toHaveLength(2);
  if ((await viewsWrap.getAttribute('open')) === null) await viewsOpener(page).click();
  await menu.getByRole('option', { name: /^HNJ only/ }).click();
  await expect(page).toHaveURL(new RegExp(`view=${saved[0]?.id ?? ''}`));
  expect((await reportRows(page)).map((r) => r[1])).toEqual(['HNJ-01']);
  expect(await heads()).toEqual(['Day', 'Site', 'Status', '']);
  await expectNotThrottled(page);
});

test('T-SITE-036 · Export daily reports', async ({ asUser }) => {
  const t = await listTenant();
  // the administrator: exporting needs `export_data`, which site does not hold (RPT-B-1's grant)
  const page = await asUser(userOf(t, 'admin'));
  await wide(page);
  await open(page, REPORTS);
  const item = await kebabItem(page, 'Export');
  const file = await captureDownload(page, async () => item.click());
  expect(file.suggestedName).toBe(`daily-reports-${todayIST()}.csv`);
  const { header, records } = csvRecords(file.bytes.toString('utf8'));
  expect(header).toEqual(['Day', 'Project', 'Filed', 'On site', 'Notes']);
  const rows = records.map((r) => [r['Day'], r['Project'], r['Filed'], r['On site'], r['Notes']].join('|')).sort();
  expect(rows).toEqual(
    [
      `2026-09-28|HNJ-01|Draft|23|${NOTES_HNJ}`,
      '2026-09-29|HNJ-01|Draft|9|',
      '2026-09-28|KHR-02|Draft|6|',
      '2026-09-29|KHR-02|Draft||Rain, no work',
    ].sort(),
  );
  await expectNotThrottled(page);
});

test('T-SITE-037 · Export under a Site filter holds only that site', { tag: ['@bug'] }, async ({ asUser }) => {
  const t = await listTenant();
  // the administrator: exporting needs `export_data`, which site does not hold (RPT-B-1's grant)
  const page = await asUser(userOf(t, 'admin'));
  await wide(page);
  await open(page, REPORTS);
  await chooseFilter(page, 'Site', { label: 'HNJ-01' });
  const item = await kebabItem(page, 'Export');
  const href = new URL((await item.getAttribute('href')) ?? '', 'http://x.example');
  const file = await captureDownload(page, async () => item.click());
  const { records } = csvRecords(file.bytes.toString('utf8'));
  const projects = records.map((r) => r['Project']).sort();
  // while CF-RG-66 was open the export read `site` and the page sent `project`: the filter was lost and all four came out
  await bugOnPage(page, 'CF-RG-66', {
    symptom: async () => {
      // the link carries the filter as `project`, which the export does not read
      expect(href.searchParams.get('project')).toBe(seeded.hnj.id);
      expect(projects).toEqual(['HNJ-01', 'HNJ-01', 'KHR-02', 'KHR-02']);
    },
    fixed: async () => {
      // the link carries the Site filter under whichever name the export reads, and the file holds HNJ-01 only
      expect(href.searchParams.get('site') ?? href.searchParams.get('project')).toBe(seeded.hnj.id);
      expect(projects).toEqual(['HNJ-01', 'HNJ-01']);
    },
  });
  await expectNotThrottled(page);
});
