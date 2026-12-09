import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { freshTenant } from '../support/tenants';
import {
  PROVISION,
  SITEOPS,
  actionPosts,
  asApi,
  bugOnPage,
  bypassRequired,
  expectApiNotThrottled,
  expectCrashPage,
  expectFieldRefused,
  expectForbidden,
  expectFormForbidden,
  expectNotThrottled,
  expectOwnRefusal,
  expectServerRefusal,
  expectUnreachable,
  formHaving,
  press,
  goesTo,
  holdActions,
  iss,
  issuesOf,
  literalProject,
  makeProject,
  open,
  padTo,
  principalId,
  section,
  siteOf,
  siteTenant,
  simplePager,
  stat,
  submit,
  successOf,
  dayWindow,
  expectApiSessionUtc,
  dpr,
  zeroRolePage,
  zeroWritesToday,
  userOf,
  wide,
} from './_helpers';

/**
 * T-SITE-038…049: raising and resolving site issues on Project › Site.
 *
 * Plan deviations written once:
 * - T-SITE-038 runs in a tenant of its own, because the `/site-reports` stat it reads ("Open site issues") counts the whole
 *   tenant.
 * - T-SITE-042: "Resolved." is the answer of the Resolve form, and the form is the row's own, which leaves the open list the
 *   moment the issue is resolved. Whether the message can be read before the row goes is observed in the run, not assumed.
 * - T-SITE-049: the issue list pages at the fixed 50 (`pageState(sp, 's')` ignores a URL limit), so the test makes 51 issues
 *   and not 15. The simple pager prints `Showing 1–50 of 51 issues`.
 * - The `raised_on` and `resolved_on` days come from the database's `CURRENT_DATE` (`site-issues.ts:133`,
 *   `COALESCE($6::date, CURRENT_DATE)`; `:166`, `GREATEST(CURRENT_DATE, raised_on)`), and the database's day is UTC: they
 *   are compared with the UTC day while CF-RG-71 is open, and with India's day once it is fixed.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = siteTenant('issues', ['admin', 'site', 'engineer', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const RAISE = 'Raise issue';
const RESOLVE = 'Resolve';
const TITLE = 'Fire sealant missing at shaft S2';

interface Prj {
  id: string;
  code: string;
  name: string;
}

async function openSite(page: Page, p: Prj): Promise<void> {
  await open(page, siteOf(p.id));
  await formHydrated(raiseForm(page).getByRole('button', { name: RAISE, exact: true }));
}

const raiseForm = (page: Page): Locator => formHaving(page, '#title');
const openIssues = (page: Page): Locator => section(page, 'Open site issues');
const issueRow = (page: Page, title: string): Locator => openIssues(page).locator('tbody tr').filter({ hasText: title });

/** Fill and submit the Raise form. */
async function raise(page: Page, title: string, severity?: string): Promise<Locator> {
  const form = raiseForm(page);
  await form.locator('#title').fill(title);
  if (severity !== undefined) await form.locator('#severity').selectOption({ label: severity });
  await submit(page, form, RAISE);
  return form;
}

test('T-SITE-038 · Raise a site issue on Project › Site', async ({ asUser }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'site']);
  const prj = await literalProject(t, 'HNJ-01', 'R&D lab fit-out, Hinjewadi Phase 2');
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openSite(page, prj);
  const days = dayWindow();
  const form = await raise(page, TITLE, 'Stops work');
  days.done();
  await expect(successOf(form)).toHaveText('Issue raised.');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(openIssues(page).locator('h2.ct .sub')).toHaveText('1 open');
    const row = issueRow(page, TITLE);
    await expect(row).toHaveCount(1);
    await expect(row.locator('.pill')).toHaveText('Stops work');
  }
  const stored = await issuesOf(t, prj.id);
  expect(stored.map((i) => [i.title, i.severity, i.resolvedOn])).toEqual([[TITLE, 'blocking', null]]);
  const raisedOn = stored[0]?.raisedOn ?? '';
  // CF-RG-71: `raised_on` is `COALESCE($6::date, CURRENT_DATE)` (`site-issues.ts:133`), and CURRENT_DATE is the session's UTC day.
  // The zone check is the mechanism, and it holds only while the session stays UTC: a SQL-side fix (an IST expression) leaves
  // the session UTC, so outside 00:00-05:30 IST only this zone check tells the two apart, and it would keep passing after such a
  // fix. The day comparison below is what fails the symptom then, between 00:00 and 05:30 IST.
  await bugOnPage(page, 'CF-RG-71', {
    symptom: async () => {
      await expectApiSessionUtc();
      expect(days.utc()).toContain(raisedOn);
      await expect(issueRow(page, TITLE).locator('td[data-label="Raised"]')).toHaveText(raisedOn);
    },
    fixed: async () => {
      expect(days.ist()).toContain(raisedOn);
      await expect(issueRow(page, TITLE).locator('td[data-label="Raised"]')).toHaveText(raisedOn);
    },
  });
  await open(page, '/site-reports');
  await expect(stat(page, 'Open site issues').locator('.v')).toHaveText('1');
  await expect(stat(page, 'Open site issues').locator('.n')).toHaveText('1 stopping work');
  await expectNotThrottled(page);
});

test('T-SITE-039 · Severity defaults to Minor', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openSite(page, prj);
  await expect(raiseForm(page).locator('#severity')).toHaveValue('minor');
  const form = await raise(page, 'Loose ceiling tile, bay 4');
  await expect(successOf(form)).toHaveText('Issue raised.');
  await expect(issueRow(page, 'Loose ceiling tile, bay 4').locator('.pill')).toHaveText('Minor');
  expect((await issuesOf(t, prj.id)).map((i) => [i.title, i.severity])).toEqual([['Loose ceiling tile, bay 4', 'minor']]);
  await page.reload();
  await expect(issueRow(page, 'Loose ceiling tile, bay 4').locator('.pill')).toHaveText('Minor');
  await expectNotThrottled(page);
});

test('T-SITE-040 · E1: an issue with no title', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openSite(page, prj);
  await bypassRequired(raiseForm(page));
  const form = await raise(page, '');
  await expectOwnRefusal(form, 'Say what is wrong.');
  expect(await issuesOf(t, prj.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-SITE-041 · E3: a 201-character title crashes the page; 200 is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openSite(page, prj);
  const title200 = padTo('Title of 200 ', 200, 't');
  const ok = await raise(page, title200);
  await expect(successOf(ok)).toHaveText('Issue raised.');
  expect((await issuesOf(t, prj.id)).map((i) => i.title)).toEqual([title200]);
  await openSite(page, prj);
  const form = raiseForm(page);
  await form.locator('#title').fill(padTo('Title of 201 ', 201, 't'));
  await submit(page, form, RAISE, { crashes: true });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      expect(await page.getByText(/This page couldn.t load|^Something went wrong on our side$/i).count()).toBe(0);
      await expectFieldRefused(form, 'What is wrong');
    },
  });
  expect((await issuesOf(t, prj.id)).map((i) => i.title)).toEqual([title200]);
});

test('T-SITE-042 · Resolve an issue: it leaves the open list at once', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  await iss(site, prj.id, TITLE, 'blocking');
  await iss(site, prj.id, 'Loose ceiling tile, bay 4');
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openSite(page, prj);
  await expect(openIssues(page).locator('h2.ct .sub')).toHaveText('2 open');
  const row = issueRow(page, TITLE);
  const form = row.locator('form');
  await formHydrated(form.getByRole('button', { name: RESOLVE, exact: true }));
  await form.locator('input[name="resolution"]').fill('Sealant applied, inspected by PMC');
  const days = dayWindow();
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await form.getByRole('button', { name: RESOLVE, exact: true }).click();
  await answered;
  days.done();
  // the row goes without a reload
  await expect(issueRow(page, TITLE)).toHaveCount(0);
  await expect(openIssues(page).locator('h2.ct .sub')).toHaveText('1 open');
  await expect(issueRow(page, 'Loose ceiling tile, bay 4')).toHaveCount(1);
  // "Resolved." is the answer of the row's own form, and the row has gone (the CF-RG-23 mechanism)
  await bugOnPage(page, 'CF-RG-23', {
    symptom: async () => {
      await expect(page.getByText('Resolved.', { exact: true })).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.getByText('Resolved.', { exact: true })).toBeVisible();
    },
  });
  const stored = (await issuesOf(t, prj.id)).find((i) => i.title === TITLE);
  // CF-RG-71: `resolved_on` is GREATEST(CURRENT_DATE, raised_on) (`site-issues.ts:166`), the UTC day; the zone check holds after a
  // SQL-side IST fix too (the session stays UTC), so only the day comparison separates the two, between 00:00 and 05:30 IST.
  await bugOnPage(page, 'CF-RG-71', {
    symptom: async () => {
      await expectApiSessionUtc();
      expect(days.utc()).toContain(stored?.resolvedOn);
    },
    fixed: async () => {
      expect(days.ist()).toContain(stored?.resolvedOn);
    },
  });
  expect(stored?.resolution).toBe('Sealant applied, inspected by PMC');
  await page.reload();
  await expect(issueRow(page, TITLE)).toHaveCount(0);
  await expect(openIssues(page).locator('h2.ct .sub')).toHaveText('1 open');
  await expectNotThrottled(page);
});

test('T-SITE-043 · Resolving an already-resolved issue is refused in words', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await iss(asApi(userOf(t, 'site')), prj.id, TITLE, 'blocking');
  const a = await asUser(userOf(t, 'site'));
  const b = await asUser(userOf(t, 'engineer'));
  await wide(a);
  await wide(b);
  await openSite(a, prj);
  await openSite(b, prj);
  const formA = issueRow(a, TITLE).locator('form');
  const formB = issueRow(b, TITLE).locator('form');
  await formHydrated(formA.getByRole('button', { name: RESOLVE, exact: true }));
  await formHydrated(formB.getByRole('button', { name: RESOLVE, exact: true }));
  await formA.locator('input[name="resolution"]').fill('Sealant applied, inspected by PMC');
  const done = a.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await formA.getByRole('button', { name: RESOLVE, exact: true }).click();
  await done;
  await expect(issueRow(a, TITLE)).toHaveCount(0);
  await formB.locator('input[name="resolution"]').fill('Second opinion');
  await submit(b, formB, RESOLVE);
  await expectServerRefusal(formB, 'That issue is already resolved.', 'CONFLICT');
  const stored = await issuesOf(t, prj.id);
  expect(stored.map((i) => i.resolution)).toEqual(['Sealant applied, inspected by PMC']);
  expect(stored[0]?.resolvedBy).toBe(await principalId(t, userOf(t, 'site')));
  await expectNotThrottled(b);
});

test('T-SITE-044 · Repeated Resolve forms share element ids', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  await iss(site, prj.id, TITLE, 'blocking');
  await iss(site, prj.id, 'Loose ceiling tile, bay 4');
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openSite(page, prj);
  const rows = openIssues(page).locator('tbody tr');
  await expect(rows).toHaveCount(2);
  await formHydrated(rows.nth(1).locator('form').getByRole('button', { name: RESOLVE, exact: true }));
  await rows.nth(1).locator('label', { hasText: 'What fixed it' }).click();
  await bugOnPage(page, 'CF-PRJ-28', {
    symptom: async () => {
      await expect(rows.nth(0).locator('input[name="resolution"]')).toBeFocused();
    },
    fixed: async () => {
      await expect(rows.nth(1).locator('input[name="resolution"]')).toBeFocused();
    },
  });
});

test('T-SITE-045 · E4: a zero-role login can raise and resolve issues', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  const byPage = await iss(site, prj.id, 'To resolve from the page');
  const byApi = await iss(site, prj.id, 'To resolve from the API');
  const page = await asUser(userOf(t, 'zero'));
  await wide(page);
  await open(page, siteOf(prj.id));
  const rendered = await zeroRolePage(page, section(page, 'Open site issues'));
  const raised = raiseForm(page);
  const drawn = rendered && (await raised.count()) > 0;
  let resolveForm: Locator | null = null;
  if (drawn) {
    await formHydrated(raised.getByRole('button', { name: RAISE, exact: true }));
    await raise(page, 'Raised from the page');
    resolveForm = issueRow(page, 'To resolve from the page').locator('form');
    if ((await resolveForm.count()) > 0) {
      await resolveForm.locator('input[name="resolution"]').fill('Resolved from the page');
      await press(page, resolveForm.getByRole('button', { name: RESOLVE, exact: true }));
    }
  }
  await expectApiNotThrottled();
  const zero = asApi(userOf(t, 'zero'));
  const raisedApi = await zero.post(`${SITEOPS}/issues`, { projectId: prj.id, title: 'Raised from the API', severity: 'minor' });
  const resolvedApi = await zero.post(`${SITEOPS}/issues/${byApi}/resolve`, { resolution: 'Resolved from the API' });
  // RPT-B-1 and N-01 both bear on a zero-role write (rule 12): while both are open it is accepted, as today; once either
  // is closed the only thing every fix shares is a 403 FORBIDDEN refusal with nothing written (the wording waits for the fix)
  const refused = async (): Promise<void> => {
    expectForbidden(raisedApi);
    expectForbidden(resolvedApi);
    if (drawn) await expectFormForbidden(raiseForm(page));
    const stored = await issuesOf(t, prj.id);
    expect(stored.map((i) => i.title).sort()).toEqual(['To resolve from the API', 'To resolve from the page']);
    expect(stored.map((i) => i.resolvedOn)).toEqual([null, null]);
  };
  await bugOnPage(page, ['RPT-B-1', 'N-01'], {
    symptom: async () => {
      if (!zeroWritesToday()) return refused();
      expect(drawn, 'the form is drawn for a role without the permission').toBe(true);
      expect(raisedApi.status).toBe(201);
      expect(resolvedApi.status).toBe(204);
      const stored = await issuesOf(t, prj.id);
      expect(stored.map((i) => i.title).sort()).toEqual(['Raised from the API', 'Raised from the page', 'To resolve from the API', 'To resolve from the page']);
      expect(stored.find((i) => i.id === byApi)?.resolution).toBe('Resolved from the API');
      expect(stored.find((i) => i.id === byPage)?.resolution).toBe('Resolved from the page');
    },
    fixed: refused,
  });
});

test('T-SITE-046 · E7: a double click raises one issue', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openSite(page, prj);
  const form = raiseForm(page);
  await form.locator('#title').fill(TITLE);
  await holdActions(page);
  const posts = actionPosts(page);
  await form.getByRole('button', { name: RAISE, exact: true }).dblclick();
  await expect(form.getByRole('button', { name: 'Raising…', exact: true })).toBeDisabled();
  await expect(form.getByRole('button', { name: RAISE, exact: true })).toBeEnabled();
  // Both clicks are dispatched by now. The route has no idempotency key, so a second POST would write a second issue: that is
  // the defect this row catches, and it fails here by name.
  expect(posts.count(), 'a double click sent two POSTs and the route has no idempotency key, so a double submit wrote two rows: log it').toBe(1);
  await expect(successOf(form)).toHaveText('Issue raised.');
  await expect(form.locator('.notice')).toHaveCount(1);
  expect((await issuesOf(t, prj.id)).map((i) => i.title)).toEqual([TITLE]);
  await page.reload();
  await expect(openIssues(page).locator('tbody tr')).toHaveCount(1);
});

test('T-SITE-047 · E8: a refused resolve keeps the typed note', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await iss(asApi(userOf(t, 'site')), prj.id, TITLE, 'blocking');
  const a = await asUser(userOf(t, 'site'));
  const b = await asUser(userOf(t, 'engineer'));
  await wide(a);
  await wide(b);
  await openSite(a, prj);
  await openSite(b, prj);
  const formA = issueRow(a, TITLE).locator('form');
  const formB = issueRow(b, TITLE).locator('form');
  await formHydrated(formA.getByRole('button', { name: RESOLVE, exact: true }));
  await formHydrated(formB.getByRole('button', { name: RESOLVE, exact: true }));
  await formA.locator('input[name="resolution"]').fill('Sealant applied, inspected by PMC');
  const done = a.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await formA.getByRole('button', { name: RESOLVE, exact: true }).click();
  await done;
  await formB.locator('input[name="resolution"]').fill('Re-sealed by vendor');
  await submit(b, formB, RESOLVE);
  await expectServerRefusal(formB, 'That issue is already resolved.', 'CONFLICT');
  await bugOnPage(b, 'CF-PO-12', {
    symptom: async () => {
      await expect(formB.locator('input[name="resolution"]')).toHaveValue('');
    },
    fixed: async () => {
      await expect(formB.locator('input[name="resolution"]')).toHaveValue('Re-sealed by vendor');
    },
  });
  expect((await issuesOf(t, prj.id)).map((i) => i.resolution)).toEqual(['Sealant applied, inspected by PMC']);
});

test('T-SITE-048 · E5: the issue forms with the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await iss(asApi(userOf(t, 'site')), prj.id, TITLE, 'blocking');
  const dead = await asUser(userOf(t, 'site'), 'web', { dead: true });
  await dead.goto(siteOf(prj.id));
  await expectUnreachable(dead);
  // and a submit from a page loaded from the live app
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await openSite(page, prj);
  await rerouteActionsToDead(page, 'web');
  const form = await raise(page, 'Raised while the API is down');
  await expectOwnRefusal(form, 'The API is not reachable. Nothing was saved.');
  const resolveForm = issueRow(page, TITLE).locator('form');
  await resolveForm.locator('input[name="resolution"]').fill('Fixed while the API is down');
  await submit(page, resolveForm, RESOLVE);
  await expectOwnRefusal(resolveForm, 'The API is not reachable. Nothing was saved.');
  const stored = await issuesOf(t, prj.id);
  expect(stored.map((i) => [i.title, i.resolvedOn])).toEqual([[TITLE, null]]);
});

test('T-SITE-049 · L5: the open-issues pager', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const site = asApi(userOf(t, 'site'));
  await dpr(site, prj.id, '2026-09-28');
  for (let n = 1; n <= 51; n += 1) await iss(site, prj.id, `Issue ${String(n).padStart(2, '0')}`);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  await open(page, siteOf(prj.id));
  const issues = openIssues(page);
  const reports = section(page, 'All reports for this project');
  const titles = async (): Promise<string[]> => issues.locator('tbody tr td[data-p="1"]').allTextContents();
  await expect(issues.locator('h2.ct .sub')).toHaveText('51 open');
  expect(await simplePager(issues)).toBe('Showing 1–50 of 51 issues');
  const first = await titles();
  expect(first).toHaveLength(50);
  expect(first[0]).toBe('Issue 51');
  const reportsBefore = await simplePager(reports);
  await goesTo(page, () => issues.locator('.pager a[aria-label="Next page"]').click());
  await expect(page).toHaveURL((u) => u.searchParams.has('scursor') && !u.searchParams.has('cursor'));
  expect(await simplePager(issues)).toBe('Showing 51–51 of 51 issues');
  expect(await titles()).toEqual(['Issue 01']);
  // the reports' own pager did not move
  expect(await simplePager(reports)).toBe(reportsBefore);
  await goesTo(page, () => issues.locator('.pager a[aria-label="Previous page"]').click());
  expect(await simplePager(issues)).toBe('Showing 1–50 of 51 issues');
  expect(await titles()).toEqual(first);
  const listed = expectStatus(await site.get<{ count: number; summary: { open: number; blocking: number } }>(`${SITEOPS}/issues?projectId=${prj.id}&limit=1`), 200, 'issues');
  expect([listed.count, listed.summary]).toEqual([51, { open: 51, blocking: 0 }]);
  await expectNotThrottled(page);
});
