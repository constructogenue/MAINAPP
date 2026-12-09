import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { freshTenant } from '../support/tenants';
import {
  TIMESHEETS,
  actionPosts,
  asApi,
  bookTime,
  bugOnPage,
  cell,
  crumbLabels,
  doubleClick,
  expectApiNotThrottled,
  expectCrash,
  expectNotThrottled,
  expectReadOnlyFix,
  expectServerRefusal,
  expectUnreachable,
  formOf,
  h1,
  hydrated,
  input,
  makeProject,
  openTab,
  press,
  principalId,
  readTimesheets,
  refusalOf,
  roleBug,
  roleRead,
  type TimesheetWire,
  rowsOf,
  sectionOf,
  successOf,
  timeCount,
  timeRows,
  userOf,
  wide,
} from './_helpers-c';

/**
 * T-DB-285…299: Timesheets, `/projects/{id}/timesheets`. Plan deviations are written once in `_helpers-c.ts`.
 *
 * - The form's "Day" defaults to the browser's UTC day (CF-PRJ-27, not testable as planned, see the plan), so every test
 *   that books through the form types its day.
 * - The Time cell prints the duration straight against the "Extra" pill (`{entry.duration}<Pill>`), so it reads "4hExtra".
 */

test.describe.configure({ mode: 'default' });

const bookForm = (page: Page): Locator => formOf(page, 'Book time');
const entryRow = (page: Page, text: string): Locator => rowsOf(page, 'Entries', text);
const personRow = (page: Page, email: string): Locator => rowsOf(page, 'Booked on this job', email);

async function bookThroughForm(
  page: Page,
  form: Locator,
  entry: { day: string; minutes: string; stage?: string; what?: string; extra?: boolean },
): Promise<void> {
  await input(form, 'workDate').fill(entry.day);
  await input(form, 'minutes').selectOption(entry.minutes);
  await input(form, 'stage').fill(entry.stage ?? '');
  await input(form, 'description').fill(entry.what ?? '');
  if (entry.extra === true) await input(form, 'additionalService').check();
  else await input(form, 'additionalService').uncheck();
  await press(page, form, 'Book it');
}

test('T-DB-285 · Timesheets with no time booked', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'timesheets', 'Timesheets');
  expect(await crumbLabels(page)).toEqual([p1.code, 'People']);
  await expect(sectionOf(page, 'Booked on this job').locator('h2.ct')).toHaveText('Booked on this job — 0m');
  await expect(sectionOf(page, 'Booked on this job').locator('.empty .es-h')).toHaveText('No time booked');
  const form = bookForm(page);
  await expect(form.locator('label[for="workDate"]')).toHaveText('Day');
  await expect(form.locator('label[for="minutes"]')).toHaveText('How long');
  await expect(input(form, 'minutes').locator('option:checked')).toHaveText('An hour');
  await expect(form.locator('label[for="stage"]')).toHaveText('Stage');
  await expect(form.locator('label[for="description"]')).toHaveText('What you did');
  await expect(form.locator('label:has(input[name="additionalService"])')).toHaveText('This was beyond what the fee covers');
  await expect(page.locator('main .notice.warn .t')).toHaveText(['You can only book your own time', 'Extra hours are flagged, not priced']);
  await expect(sectionOf(page, 'Entries')).toHaveCount(0);
  expect(await readTimesheets(asApi(userOf(tenant, 'admin')), p1.id)).toEqual({ entries: [], byPerson: [], totalMinutes: 0, totalDuration: '0m' });
  await expectNotThrottled(page);
});

test('T-DB-286 · Timesheets for roles holding `project_team`, and for zero-role', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await bookTime(admin, p1.id, { workDate: '2026-09-24', minutes: 90, stage: 'GFC', description: 'Reception elevation revisions' });
  // roles holding `project_team`; sales no longer does (N-06, migration 0124)
  for (const role of ['designer', 'engineer'] as const) {
    const page = await asUser(userOf(tenant, role));
    await openTab(page, p1.id, 'timesheets', 'Timesheets');
    await expect(sectionOf(page, 'Booked on this job').locator('h2.ct')).toHaveText('Booked on this job — 1h 30m');
    await expect(entryRow(page, 'Reception elevation revisions')).toHaveCount(1);
    await expectNotThrottled(page);
  }
  const zero = userOf(tenant, 'zero');
  const page = await asUser(zero);
  await wide(page);
  await page.goto(`/projects/${p1.id}/timesheets`);
  const res = await asApi(zero).get<TimesheetWire>(TIMESHEETS(p1.id));
  await roleRead(
    page,
    res,
    {
      body: (body) => {
        const wire = body as TimesheetWire;
        expect(wire.totalMinutes).toBe(90);
        expect(wire.entries.map((e) => [e.workDate, e.minutes, e.stage, e.description])).toEqual([['2026-09-24', 90, 'GFC', 'Reception elevation revisions']]);
      },
      drawn: async () => {
        await expect(h1(page)).toHaveText('Timesheets');
        await expect(entryRow(page, 'Reception elevation revisions')).toHaveCount(1);
      },
    },
    ['Reception elevation revisions'],
  );
});

test('T-DB-287 · Book time, including time beyond the fee', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const director = userOf(tenant, 'director');
  const page = await asUser(director);
  await openTab(page, p1.id, 'timesheets', 'Timesheets');
  const form = await hydrated(bookForm(page), 'Book it');
  await bookThroughForm(page, form, { day: '2026-09-24', minutes: '90', stage: 'GFC', what: 'Reception elevation revisions' });
  await expect(successOf(form)).toHaveText('Booked against your name.');
  await bookThroughForm(page, form, { day: '2026-09-25', minutes: '240', what: 'Extra client-requested 3D views', extra: true });
  await expect(successOf(form)).toHaveText('Booked against your name.');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(sectionOf(page, 'Booked on this job').locator('h2.ct')).toHaveText('Booked on this job — 5h 30m');
    const person = personRow(page, director);
    await expect(person).toHaveCount(1);
    await expect(cell(person, 1)).toHaveText('5h 30m');
    await expect(cell(person, 2)).toHaveText('4h');
    const entries = rowsOf(page, 'Entries');
    await expect(sectionOf(page, 'Entries').locator('h2.ct')).toHaveText('Entries — 2');
    await expect(cell(entries.nth(0), 0)).toHaveText('2026-09-25');
    await expect(cell(entries.nth(0), 2)).toHaveText('4hExtra');
    await expect(cell(entries.nth(0), 3)).toHaveText('Extra client-requested 3D views');
    await expect(cell(entries.nth(1), 0)).toHaveText('2026-09-24');
    await expect(cell(entries.nth(1), 2)).toHaveText('1h 30m');
    await expect(cell(entries.nth(1), 3)).toHaveText('GFC: Reception elevation revisions');
  }
  const rows = await timeRows(tenant, p1.id);
  const me = await principalId(tenant, director);
  expect(rows.map((r) => [r['work_date'], r['minutes'], r['additional_service'], r['principal_id'], r['stage'], r['description']])).toEqual([
    ['2026-09-24', 90, false, me, 'GFC', 'Reception elevation revisions'],
    ['2026-09-25', 240, true, me, '', 'Extra client-requested 3D views'],
  ]);
  await expectNotThrottled(page);
});

test("T-DB-288 · Two people's time is totalled per person", async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const director = userOf(tenant, 'director');
  const admin = userOf(tenant, 'admin');
  await bookTime(asApi(director), p1.id, { workDate: '2026-09-24', minutes: 90 });
  const page = await asUser(admin);
  await openTab(page, p1.id, 'timesheets', 'Timesheets');
  const form = await hydrated(bookForm(page), 'Book it');
  await bookThroughForm(page, form, { day: '2026-09-24', minutes: '480' });
  await expect(successOf(form)).toHaveText('Booked against your name.');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(sectionOf(page, 'Booked on this job').locator('h2.ct')).toHaveText('Booked on this job — 9h 30m');
    // one row per email, the person with the most time first
    await expect(rowsOf(page, 'Booked on this job')).toHaveCount(2);
    await expect(cell(rowsOf(page, 'Booked on this job').nth(0), 0)).toHaveText(admin);
    await expect(cell(rowsOf(page, 'Booked on this job').nth(0), 1)).toHaveText('8h');
    await expect(cell(rowsOf(page, 'Booked on this job').nth(1), 0)).toHaveText(director);
    await expect(cell(rowsOf(page, 'Booked on this job').nth(1), 1)).toHaveText('1h 30m');
  }
  const wire = await readTimesheets(asApi(admin), p1.id);
  expect(wire.totalMinutes).toBe(570);
  expect(wire.totalDuration).toBe('9h 30m');
  expect(wire.byPerson.map((p) => [p.principalEmail, p.minutes, p.duration])).toEqual([
    [admin, 480, '8h'],
    [director, 90, '1h 30m'],
  ]);
  await expectNotThrottled(page);
});

test('T-DB-289 · Time is booked only against the signed-in person', async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const director = userOf(tenant, 'director');
  const adminId = await principalId(tenant, userOf(tenant, 'admin'));
  const res = await asApi(director).post<{ id?: string }>(TIMESHEETS(p1.id), { workDate: '2026-09-24', minutes: 60, principalId: adminId });
  await expectApiNotThrottled();
  expect(res.status).toBe(201);
  const rows = await timeRows(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: res.body.id, principal_id: await principalId(tenant, director), minutes: 60 });
  expect(rows.filter((r) => r['principal_id'] === adminId)).toEqual([]);
});

test('T-DB-290 · E1 Book time: no day', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'timesheets', 'Timesheets');
  const form = await hydrated(bookForm(page), 'Book it');
  const posts = actionPosts(page);
  await input(form, 'workDate').fill('');
  await form.getByRole('button', { name: 'Book it', exact: true }).click();
  expect(await input(form, 'workDate').evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  // an absence window: 0.5 s in which a POST would have been sent if the browser had not blocked the submit
  await page.waitForTimeout(500);
  expect(posts.count()).toBe(0);
  expect(await timeCount(tenant, p1.id)).toBe(0);
  await expectNotThrottled(page);
});

test('T-DB-291 · E2 Book time: an impossible date', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const res = await asApi(userOf(tenant, 'admin')).post(TIMESHEETS(p1.id), { workDate: '2026-02-30', minutes: 60 });
  expect(await timeCount(tenant, p1.id)).toBe(0);
  await expectApiNotThrottled();
  expect(res.status).toBe(400);
  expect((res.body as { code?: string }).code).toBe('VALIDATION_FAILED');
  await bug('CF-RG-80', {
    symptom: async () => {
      expect(res.body).toEqual({ code: 'VALIDATION_FAILED', message: 'Invalid ISO date', requestId: expect.any(String) });
    },
    fixed: async () => {
      expect((res.body as { details?: Array<{ path: string }> }).details?.map((d) => d.path)).toEqual(['workDate']);
    },
  });
});

test('T-DB-292 · E3 Book time: minutes out of range, and a tampered option', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const low = await admin.post(TIMESHEETS(p1.id), { workDate: '2026-09-24', minutes: 0 });
  const high = await admin.post(TIMESHEETS(p1.id), { workDate: '2026-09-24', minutes: 961 });
  await expectApiNotThrottled();
  for (const res of [low, high]) {
    expect(res.status).toBe(400);
    expect((res.body as { code?: string }).code).toBe('VALIDATION_FAILED');
  }
  await bug('CF-RG-80', {
    symptom: async () => {
      expect(low.body).toEqual({ code: 'VALIDATION_FAILED', message: 'Too small: expected number to be >=1', requestId: expect.any(String) });
      expect(high.body).toEqual({ code: 'VALIDATION_FAILED', message: 'Too big: expected number to be <=960', requestId: expect.any(String) });
    },
    fixed: async () => {
      for (const res of [low, high]) expect((res.body as { details?: Array<{ path: string }> }).details?.map((d) => d.path)).toEqual(['minutes']);
    },
  });
  // the select's value is changed in devtools to `1e3`
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'timesheets', 'Timesheets');
  const form = await hydrated(bookForm(page), 'Book it');
  await input(form, 'workDate').fill('2026-09-24');
  await input(form, 'minutes').evaluate((el) => {
    const select = el as HTMLSelectElement;
    const option = select.options[select.selectedIndex];
    if (option === undefined) throw new Error('the select has no option');
    option.value = '1e3';
    select.value = '1e3';
  });
  await press(page, form, 'Book it', { settles: false });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      // an uncaught `parseWholeNumber` (its `=== null` check is dead code)
      await expectCrash(page);
    },
    fixed: async () => {
      await expect(refusalOf(form)).toHaveText('Choose how long it took.');
    },
  });
  expect(await timeCount(tenant, p1.id)).toBe(0);
});

test('T-DB-293 · E4 Book time: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const res = await asApi(userOf(tenant, 'zero')).post(TIMESHEETS(p1.id), { workDate: '2026-09-24', minutes: 60 });
  await roleBug(
    null,
    async () => {
      expect(res.status).toBe(201);
      expect(res.body).toEqual({ id: expect.any(String) });
      expect(await timeCount(tenant, p1.id)).toBe(1);
    },
    async () => {
      expect(res.status).toBe(403);
      expect((res.body as { code?: string }).code).toBe('FORBIDDEN');
      expect(await timeCount(tenant, p1.id)).toBe(0);
    },
  );
});

test('T-DB-294 · E7 Book time: a double click books once', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'timesheets', 'Timesheets');
  const form = await hydrated(bookForm(page), 'Book it');
  await input(form, 'workDate').fill('2026-09-24');
  await input(form, 'description').fill('Lobby ceiling coordination');
  const { posts } = await doubleClick(page, form, 'Book it');
  expect(await timeCount(tenant, p1.id), `${String(posts)} POST(s) sent`).toBe(1);
  await expect(form.locator('.notice')).toHaveCount(1);
  await expect(successOf(form)).toHaveText('Booked against your name.');
  await page.reload();
  await expect(entryRow(page, 'Lobby ceiling coordination')).toHaveCount(1);
  await expectNotThrottled(page);
});

test('T-DB-295 · E8 Book time: a refusal wipes the description', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const own = await freshTenant(testInfo, ['admin']);
  const p1 = await makeProject(own, 'T-DB-295');
  const page = await asUser(userOf(own, 'admin'));
  await openTab(page, p1.id, 'timesheets', 'Timesheets');
  const form = await hydrated(bookForm(page), 'Book it');
  // the module is switched off after the page loaded
  expect((await asApi(userOf(own, 'admin')).put('/api/v1/settings/modules/design_timesheets', { enabled: false })).status).toBe(200);
  const what = 'Reception elevation revisions after the client walkthrough on Friday';
  await input(form, 'workDate').fill('2026-09-24');
  await input(form, 'description').fill(what);
  await press(page, form, 'Book it');
  await expectServerRefusal(form, 'no such route', 'NOT_FOUND');
  await bugOnPage(page, 'CF-PRJ-13', {
    symptom: async () => {
      await expect(input(form, 'description')).toHaveValue('');
    },
    fixed: async () => {
      await expect(input(form, 'description')).toHaveValue(what);
      await expect(input(form, 'workDate')).toHaveValue('2026-09-24');
    },
  });
  expect(await timeCount(own, p1.id)).toBe(0);
});

test('T-DB-296 · Booking time on a handed-over project is accepted', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const ph = await makeProject(tenant, testId, { state: 'handed_over' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, ph.id, 'timesheets', 'Timesheets');
  await expect(page.locator('main .notice.info[role="note"]')).toHaveCount(1);
  const form = await hydrated(bookForm(page), 'Book it');
  await bookThroughForm(page, form, { day: '2026-09-24', minutes: '60', what: 'Snag walk-through' });
  await bugOnPage(page, 'CF-PRJ-09', {
    symptom: async () => {
      await expect(successOf(form)).toHaveText('Booked against your name.');
      expect(await timeCount(tenant, ph.id)).toBe(1);
    },
    fixed: async () => {
      await expectReadOnlyFix(form, ph.code);
      expect(await timeCount(tenant, ph.id)).toBe(0);
    },
  });
});

test('T-DB-297 · L1 Timesheets: empty', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'timesheets', 'Timesheets');
  await expect(sectionOf(page, 'Booked on this job').locator('.empty .es-h')).toHaveText('No time booked');
  await expect(sectionOf(page, 'Entries')).toHaveCount(0);
  await expectNotThrottled(page);
});

test('T-DB-298 · L6 Timesheet entries: a new entry lands by day, newest first', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await bookTime(asApi(userOf(tenant, 'admin')), p1.id, { workDate: '2026-09-20', minutes: 60, description: 'Concept review' });
  const page = await asUser(userOf(tenant, 'admin'));
  await openTab(page, p1.id, 'timesheets', 'Timesheets');
  await expect(sectionOf(page, 'Entries').locator('h2.ct')).toHaveText('Entries — 1');
  const form = await hydrated(bookForm(page), 'Book it');
  await bookThroughForm(page, form, { day: '2026-09-24', minutes: '30', what: 'GFC markups' });
  await expect(sectionOf(page, 'Entries').locator('h2.ct')).toHaveText('Entries — 2');
  await expect(cell(rowsOf(page, 'Entries').nth(0), 0)).toHaveText('2026-09-24');
  await expect(cell(rowsOf(page, 'Entries').nth(1), 0)).toHaveText('2026-09-20');
  await page.reload();
  await expect(cell(rowsOf(page, 'Entries').nth(0), 0)).toHaveText('2026-09-24');
  await expect(sectionOf(page, 'Entries').locator('.pager .count')).toHaveText('All 2 entries');
  await expectNotThrottled(page);
});

test('T-DB-299 · L7 Timesheets: an unreachable API is not "No time booked"', async ({ asUser, tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(`/projects/${p1.id}/timesheets`);
  await expectUnreachable(page);
  await expect(page.getByText('No time booked', { exact: true })).toHaveCount(0);
  await expect(page.locator('main form')).toHaveCount(0);
});
