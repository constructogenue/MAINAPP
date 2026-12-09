import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { rerouteActionsToDead } from '../support/dead-api';
import { formHydrated } from '../support/hydration';
import { isOpen } from '../support/known-bugs';
import { isoDate } from '../support/ids';
import {
  PROVISION,
  REPORTS,
  SITEOPS,
  actionPosts,
  asApi,
  bugOnPage,
  bypassRequired,
  dayLabel,
  dpr,
  expectCrashPage,
  expectForbidden,
  expectFormForbidden,
  expectApiNotThrottled,
  expectNotThrottled,
  WORDS,
  zeroWritesToday,
  expectOwnRefusal,
  expectRefusalMessage,
  zeroRolePage,
  expectServerRefusal,
  expectUnreachable,
  fillReport,
  formWith,
  holdActions,
  makeProject,
  manpowerOf,
  newReportForm,
  open,
  padTo,
  refusalOf,
  reportRows,
  reportsOf,
  siteOf,
  siteTenant,
  submit,
  successOf,
  typedReport,
  userOf,
  wide,
} from './_helpers';

/**
 * T-SITE-012…026: the daily report form, on Site › Daily reports (`?new=1#record`) and on Project › Site.
 *
 * Plan deviations written once:
 * - The report form is opened with the list scoped to the test's own project (`&project=<id>`), because the list, the
 *   day card and the "new top row" are the whole tenant's otherwise and the module's tenant is shared.
 * - T-SITE-017: the refusal for "9.5" carries D-16's machine suffix "(0 decimal places)", so its exact text is asserted
 *   through D-16.
 * - T-SITE-018: a report "three months ahead" is `todayIST() + 90 days`, so it stays in the future whatever day the run
 *   starts on. The fixed refusal's wording is the plan's, inferred.
 * - T-SITE-024: the Record button disables on the first click, so one POST goes out; a second, if the browser sent one,
 *   would be refused by the one-report-a-day key (N-13's generic CONFLICT), and the row count is asserted either way.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = siteTenant('report-form', ['admin', 'site', 'engineer', 'zero', 'manager']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const BUTTON = 'Record report';
const NOTES = 'Grid ceiling 60% done on GF; DB-2 dressing started';
const CONFLICT_MESSAGE = 'That change conflicts with the current state of the record.';

interface Prj {
  id: string;
  code: string;
  name: string;
}

const optionOf = (p: Prj): string => `${p.code} — ${p.name}`;

/** Site › Daily reports with the form open, the list scoped to the project. */
async function openNew(page: Page, p: Prj): Promise<Locator> {
  await open(page, `${REPORTS}?new=1&project=${p.id}#record`);
  const form = newReportForm(page);
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
  return form;
}

/** Project › Site, the form with the project fixed. */
async function openProjectForm(page: Page, p: Prj): Promise<Locator> {
  await open(page, siteOf(p.id));
  const form = formWith(page, BUTTON);
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
  return form;
}

test('T-SITE-012 · Record a daily report from Site › Daily reports', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openNew(page, prj);
  await fillReport(form, {
    project: optionOf(prj),
    date: '2026-09-28',
    rows: [
      ['Ground', 'Carpenter', '9'],
      ['First', 'Electrician', '14'],
    ],
    notes: NOTES,
  });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText('Recorded for 2026-09-28.');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    const rows = await reportRows(page);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.[0]).toMatch(dayLabel('Mon', 28, 'Sep'));
    expect(rows[0]?.slice(1)).toEqual([prj.code, '23', 'Draft']);
    const card = page.locator('[data-hero]');
    await expect(card.locator('h2.ct')).toContainText(`2026-09-28 — ${prj.code}`);
    await expect(card).toContainText(NOTES);
    await expect(card.locator('.daysum > div').first()).toContainText('23');
  }
  const stored = await reportsOf(t, prj.id);
  expect(stored.map((r) => [r.day, r.submitted, r.notes])).toEqual([['2026-09-28', false, NOTES]]);
  expect(await manpowerOf(t, stored[0]?.id ?? '')).toEqual([
    ['First', 'Electrician', 14],
    ['Ground', 'Carpenter', 9],
  ]);
  await expectNotThrottled(page);
});

test('T-SITE-013 · "Add a row" adds rows, and blank rows are skipped', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openProjectForm(page, prj);
  await expect(form.locator('input[name="manpowerFloor"]')).toHaveCount(2);
  await form.getByRole('button', { name: 'Add a row', exact: true }).click();
  await form.getByRole('button', { name: 'Add a row', exact: true }).click();
  await expect(form.locator('input[name="manpowerFloor"]')).toHaveCount(4);
  await fillReport(form, {
    date: '2026-09-28',
    rows: [
      ['Ground', 'Carpenter', '9'],
      ['', '', ''],
      ['First', 'Electrician', '14'],
      ['', '', ''],
    ],
  });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText('Recorded for 2026-09-28.');
  const stored = await reportsOf(t, prj.id);
  expect(stored).toHaveLength(1);
  expect(await manpowerOf(t, stored[0]?.id ?? '')).toEqual([
    ['First', 'Electrician', 14],
    ['Ground', 'Carpenter', 9],
  ]);
  await expectNotThrottled(page);
});

test('T-SITE-014 · Record a report on Project › Site, with the project fixed', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  const form = await openProjectForm(page, prj);
  await expect(form.locator('#projectId')).toHaveCount(0);
  await fillReport(form, { date: '2026-09-29', rows: [['Ground', 'Mason', '6']] });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText('Recorded for 2026-09-29.');
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: /^Latest report — 2026-09-29$/ }) })).toContainText('6 on site.');
    const all = page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: /^All reports for this project$/ }) });
    await expect(all.locator('tbody tr')).toHaveCount(1);
    await expect(all.locator('tbody tr')).toContainText('2026-09-29');
  }
  const stored = await reportsOf(t, prj.id);
  expect(stored.map((r) => r.day)).toEqual(['2026-09-29']);
  expect(await manpowerOf(t, stored[0]?.id ?? '')).toEqual([['Ground', 'Mason', 6]]);
  await expectNotThrottled(page);
});

test('T-SITE-015 · E1: no project or no date', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openNew(page, prj);
  await bypassRequired(form);
  // no date
  await fillReport(form, { project: optionOf(prj), date: '', rows: [['Ground', 'Carpenter', '9']] });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'A project and a date are both required.');
  // no project
  await form.locator('#projectId').selectOption('');
  await fillReport(form, { date: '2026-09-28', rows: [['Ground', 'Carpenter', '9']] });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'A project and a date are both required.');
  expect(await reportsOf(t, prj.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-SITE-016 · E1: a manpower row with a floor but no trade', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openProjectForm(page, prj);
  await fillReport(form, { date: '2026-09-28', rows: [['Ground', '', '9']] });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'Manpower row 1 needs both a floor and a trade.');
  expect(await reportsOf(t, prj.id)).toEqual([]);
  // the same on the other screen's form
  const other = await openNew(page, prj);
  await fillReport(other, { project: optionOf(prj), date: '2026-09-28', rows: [['', 'Carpenter', '9']] });
  await submit(page, other, BUTTON);
  await expectOwnRefusal(other, 'Manpower row 1 needs both a floor and a trade.');
  expect(await reportsOf(t, prj.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-SITE-017 · E2: a head count that is not whole is refused, naming the row', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openProjectForm(page, prj);
  await fillReport(form, { date: '2026-09-28', rows: [['Ground', 'Carpenter', 'nine']] });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'Manpower row 1: "nine" is not a number');
  await fillReport(form, { date: '2026-09-28', rows: [['Ground', 'Carpenter', '9.5']] });
  await submit(page, form, BUTTON);
  await bugOnPage(page, 'D-16', {
    symptom: async () => {
      await expectOwnRefusal(form, 'Manpower row 1: "9.5" has more precision than this field holds (0 decimal places)');
    },
    fixed: async () => {
      // the fix is plain words; the row is still named
      await expect(refusalOf(form)).toHaveText(/^Manpower row 1\b/);
      expect(await refusalOf(form).textContent()).not.toContain('decimal places');
    },
  });
  expect(await reportsOf(t, prj.id)).toEqual([]);
});

test('T-SITE-018 · A report three months ahead is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const day = isoDate(90);
  const form = await openProjectForm(page, prj);
  await fillReport(form, { date: day, rows: [['Ground', 'Carpenter', '9']] });
  await submit(page, form, BUTTON);
  await bugOnPage(page, 'D-13', {
    symptom: async () => {
      await expect(successOf(form)).toHaveText(`Recorded for ${day}.`);
      expect((await reportsOf(t, prj.id)).map((r) => r.day)).toEqual([day]);
    },
    fixed: async () => {
      await expectRefusalMessage(form, WORDS.futureReport);
      expect(await reportsOf(t, prj.id)).toEqual([]);
    },
  });
});

test('T-SITE-019 · E3: head count 0 and 4000-character notes are stored exactly', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const notes = padTo('Notes, 4000 characters: ', 4000, 'n');
  const form = await openNew(page, prj);
  await fillReport(form, { project: optionOf(prj), date: '2026-09-30', rows: [['Ground', 'Painter', '0']], notes });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText('Recorded for 2026-09-30.');
  const rows = await reportRows(page);
  expect(rows).toHaveLength(1);
  expect(rows[0]?.slice(1, 3)).toEqual([prj.code, '0']);
  await expect(page.locator('[data-hero] .daysum > div').first()).toContainText('0');
  const stored = await reportsOf(t, prj.id);
  expect(stored).toHaveLength(1);
  expect(stored[0]?.notes.length).toBe(4000);
  expect(stored[0]?.notes).toBe(notes);
  expect(await manpowerOf(t, stored[0]?.id ?? '')).toEqual([['Ground', 'Painter', 0]]);
  await expectNotThrottled(page);
});

test('T-SITE-020 · E3: over-long notes or trade crash the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const cases = [
    { typed: { date: '2026-09-28', rows: [['Ground', 'Carpenter', '9']] as const, notes: padTo('Long notes ', 4001, 'n') }, what: 'notes of 4001', names: /notes/i },
    { typed: { date: '2026-09-28', rows: [['Ground', padTo('Trade ', 81, 't'), '9']] as const }, what: 'a trade of 81', names: /trade/i },
  ];
  for (const c of cases) {
    const form = await openProjectForm(page, prj);
    await fillReport(form, c.typed);
    await submit(page, form, BUTTON, { crashes: true });
    await bugOnPage(page, 'CF-PRJ-12', {
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        expect(await page.getByText(/This page couldn.t load|^Something went wrong on our side$/i).count(), c.what).toBe(0);
        // the plan's "a refusal naming the field"
        await expect(refusalOf(form), c.what).toContainText(c.names);
      },
    });
    expect(await reportsOf(t, prj.id), c.what).toEqual([]);
  }
});

test('T-SITE-021 · A second report for the same site and day is refused generically', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await dpr(asApi(userOf(t, 'site')), prj.id, '2026-09-18', [{ floor: 'Ground', trade: 'Carpenter', headCount: 9 }]);
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  const form = await openProjectForm(page, prj);
  await fillReport(form, { date: '2026-09-18', rows: [['First', 'Electrician', '14']] });
  await submit(page, form, BUTTON);
  await bugOnPage(page, 'N-13', {
    symptom: async () => {
      await expectServerRefusal(form, CONFLICT_MESSAGE, 'CONFLICT');
    },
    fixed: async () => {
      await expectRefusalMessage(form, `A report for ${prj.code} on 18 Sep already exists — open it to add to it`, 'CONFLICT');
      await expect(form.locator('.notice.bad').getByRole('link')).toHaveCount(1);
    },
  });
  const stored = await reportsOf(t, prj.id);
  expect(stored.map((r) => r.day)).toEqual(['2026-09-18']);
  expect(await manpowerOf(t, stored[0]?.id ?? '')).toEqual([['Ground', 'Carpenter', 9]]);
  await expectNotThrottled(page);
});

test('T-SITE-022 · E4: a zero-role login can file a daily report', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'zero'));
  await wide(page);
  await open(page, `${REPORTS}?new=1&project=${prj.id}#record`);
  const rendered = await zeroRolePage(page, page.locator('main header.pgh h1.pt'));
  const form = newReportForm(page);
  const drawn = rendered && (await form.count()) > 0;
  if (drawn) {
    await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
    await fillReport(form, { project: optionOf(prj), date: '2026-09-21', rows: [['Ground', 'Carpenter', '9']] });
    await submit(page, form, BUTTON);
  }
  await expectApiNotThrottled();
  const res = await asApi(userOf(t, 'zero')).post(`${SITEOPS}/daily-reports`, { projectId: prj.id, reportDate: '2026-09-22', manpower: [{ floor: 'Ground', trade: 'Carpenter', headCount: 9 }] });
  // RPT-B-1 and N-01 both bear on a zero-role write (rule 12): while both are open it is accepted, as today; once either
  // is closed the only thing every fix shares is a 403 FORBIDDEN refusal with nothing written (the wording waits for the fix)
  const refused = async (): Promise<void> => {
    expectForbidden(res);
    if (drawn) await expectFormForbidden(form);
    expect(await reportsOf(t, prj.id)).toEqual([]);
  };
  await bugOnPage(page, ['RPT-B-1', 'N-01'], {
    symptom: async () => {
      if (!zeroWritesToday()) return refused();
      expect(drawn, 'the form is drawn for a role without the permission').toBe(true);
      await expect(successOf(form)).toHaveText('Recorded for 2026-09-21.');
      expect(res.status).toBe(201);
      expect((await reportsOf(t, prj.id)).map((r) => r.day)).toEqual(['2026-09-21', '2026-09-22']);
    },
    fixed: refused,
  });
});

test('T-SITE-023 · E5: the report form with the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const dead = await asUser(userOf(t, 'site'), 'web', { dead: true });
  await dead.goto(`${REPORTS}?new=1`);
  await expectUnreachable(dead);
  // and a submit while the page was loaded from the live app
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openNew(page, prj);
  await rerouteActionsToDead(page, 'web');
  await fillReport(form, { project: optionOf(prj), date: '2026-09-28', rows: [['Ground', 'Carpenter', '9']] });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'The API is not reachable. Nothing was saved.');
  await expect(form).toBeVisible();
  expect(await reportsOf(t, prj.id)).toEqual([]);
});

test('T-SITE-024 · E7: a double click files one report', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openNew(page, prj);
  await fillReport(form, { project: optionOf(prj), date: '2026-09-28', rows: [['Ground', 'Carpenter', '9']] });
  await holdActions(page);
  const posts = actionPosts(page);
  await form.getByRole('button', { name: BUTTON, exact: true }).dblclick();
  await expect(form.getByRole('button', { name: 'Recording…', exact: true })).toBeDisabled();
  await expect(form.getByRole('button', { name: BUTTON, exact: true })).toBeEnabled();
  const sent = posts.count();
  if (sent === 1) {
    await expect(successOf(form)).toHaveText('Recorded for 2026-09-28.');
    await expect(form.locator('.notice')).toHaveCount(1);
  } else {
    // two went out: the second hit the one-report-a-day key, and says so in N-13's generic words
    expect(sent).toBe(2);
    if (isOpen('N-13')) await expectServerRefusal(form, CONFLICT_MESSAGE, 'CONFLICT');
    else await expectRefusalMessage(form, `A report for ${prj.code} on 28 Sep already exists — open it to add to it`, 'CONFLICT');
  }
  const stored = await reportsOf(t, prj.id);
  expect(stored.map((r) => r.day)).toEqual(['2026-09-28']);
  expect(await manpowerOf(t, stored[0]?.id ?? '')).toEqual([['Ground', 'Carpenter', 9]]);
  await page.reload();
  expect(await reportRows(page)).toHaveLength(1);
  await expectNotThrottled(page);
});

test('T-SITE-025 · E8: a refused report wipes the manpower and notes', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await wide(page);
  const form = await openNew(page, prj);
  const typed = {
    project: optionOf(prj),
    date: '2026-09-28',
    rows: [
      ['Ground', 'Carpenter', '9'],
      ['First', '', '14'],
    ] as const,
    notes: NOTES,
  };
  await fillReport(form, typed);
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'Manpower row 2 needs both a floor and a trade.');
  // CF-PO-12 and CF-PRJ-13 are one mechanism (the form resets when its action settles), so one fix ends both
  await bugOnPage(page, ['CF-PO-12', 'CF-PRJ-13'], {
    symptom: async () => {
      const now = await typedReport(form);
      expect(now.rows).toEqual([
        ['', '', ''],
        ['', '', ''],
      ]);
      expect(now.notes).toBe('');
    },
    fixed: async () => {
      const now = await typedReport(form);
      expect(now.project).not.toBe('');
      expect(now.date).toBe('2026-09-28');
      expect(now.rows).toEqual([
        ['Ground', 'Carpenter', '9'],
        ['First', '', '14'],
      ]);
      expect(now.notes).toBe(NOTES);
    },
  });
  expect(await reportsOf(t, prj.id)).toEqual([]);
});

test('T-SITE-026 · At 375 px, the daily report\'s Trade and Head count are off-screen', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'site'));
  await page.setViewportSize({ width: 375, height: 812 });
  const form = await openNew(page, prj);
  const first = form.getByLabel('Row 1 floor', { exact: true });
  const trade = form.getByLabel('Row 1 trade', { exact: true });
  const count = form.getByLabel('Row 1 count', { exact: true });
  await first.scrollIntoViewIfNeeded();
  await expect(first).toBeInViewport();
  await expectNotThrottled(page);
  await bugOnPage(page, 'N-09', {
    symptom: async () => {
      // only the Floor column is in view: Trade and Head count sit in a horizontal scroller with no cue
      await expect(trade).not.toBeInViewport();
      await expect(count).not.toBeInViewport();
    },
    fixed: async () => {
      await expect(trade).toBeInViewport();
      await expect(count).toBeInViewport();
      // each row stacks: Trade starts below Floor and shares its left edge
      const a = await first.boundingBox();
      const b = await trade.boundingBox();
      expect(b?.y ?? 0).toBeGreaterThan((a?.y ?? 0) + (a?.height ?? 0) - 1);
      expect(b?.x).toBe(a?.x);
    },
  });
});
