import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { formHydrated } from '../support/hydration';
import { isoDate, todayIST } from '../support/ids';
import { makeProject, open } from '../orders/_helpers';
import { WORDS, asApi, dpr, formWith, reportsOf, reccesOf, recceOf, siteOf, wide } from '../site/_helpers';
import {
  devanagari,
  long205,
  markup,
  dmy,
  expectDateRefused,
  expectDrawnAsText,
  expectNotThrottled,
  expectVerbatim,
  pressAndSee,
  typeDate,
  userOf,
  type Seen,
  type Tenant,
  type TextSurface,
} from './_helpers-b2';

/**
 * T-NFR-239, -240, -246 and -278 to -280: the daily report's date and notes (Project › Site) and the site survey's date
 * (Project › Recce), as `director` (the filed report of T-NFR-240 is set up through the API as `site`).
 *
 * - **Search.** Daily reports have no search box; "found again" is read as the notes being drawn in the project's report
 *   table after a reload (Notes column, drawn at the wide window: CF-RG-35).
 * - **Wipe.** A refused form resets its fields (CF-PO-12).
 */

const REPORT = 'Record report';
const SURVEY = 'Record survey';
const CONFLICT = 'That change conflicts with the current state of the record.';

async function reportForm(page: Page, projectId: string): Promise<Locator> {
  await wide(page);
  await open(page, siteOf(projectId));
  const form = formWith(page, REPORT);
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: REPORT, exact: true }));
  return form;
}

async function fileReport(page: Page, projectId: string, day: string, notes?: string): Promise<{ form: Locator; seen: Seen }> {
  const form = await reportForm(page, projectId);
  await typeDate(form.locator('#reportDate'), dmy(day));
  if (notes !== undefined) await form.locator('#notes').fill(notes);
  const seen = await pressAndSee(page, form, form.getByRole('button', { name: REPORT, exact: true }));
  return { form, seen };
}

/** A day in the past that is not today, whatever day the run starts. */
const PAST = isoDate(-3, todayIST());

test('T-NFR-239 · Daily report › Date: future', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  const day = isoDate(90, todayIST());
  const { seen } = await fileReport(page, prj.id, day);
  await expectNotThrottled(page);
  await bug('D-13', {
    symptom: async () => {
      expect(seen.crashed).toBe(false);
      expect(seen.success).toBe(`Recorded for ${day}.`);
      expect((await reportsOf(tenant, prj.id)).map((r) => r.day)).toEqual([day]);
    },
    fixed: async () => {
      // the daily report's own words (the plan's, as T-SITE-018 has them)
      expectDateRefused(seen, new RegExp(WORDS.futureReport), 'CF-PRJ-12', ['CF-PRJ-18']);
      expect(await reportsOf(tenant, prj.id)).toEqual([]);
    },
  });
});

test('T-NFR-240 · Daily report › Date: a filed date', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await makeProject(tenant, testId);
  await dpr(asApi(userOf(tenant, 'site')), prj.id, PAST, [{ floor: 'Ground', trade: 'Carpenter', headCount: 9 }]);
  const page = await asUser(userOf(tenant, 'director'));
  const { seen } = await fileReport(page, prj.id, PAST);
  await expectNotThrottled(page);
  await bug('N-13', {
    symptom: async () => {
      expect(seen.refusal).toMatch(new RegExp(`^${CONFLICT.replace(/\./g, '\\.')} \\(CONFLICT, request [^)]+\\)$`));
    },
    fixed: async () => {
      expect(seen.refusal ?? '').toContain(`A report for ${prj.code} on`);
      expect(seen.refusal ?? '').toContain('already exists');
    },
  });
  expect((await reportsOf(tenant, prj.id)).map((r) => r.day)).toEqual([PAST]);
});

test('T-NFR-246 · Recce › Date: future', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await wide(page);
  await open(page, recceOf(prj.id));
  const form = formWith(page, SURVEY);
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: SURVEY, exact: true }));
  const day = isoDate(10, todayIST());
  await typeDate(form.locator('#recceOn'), dmy(day));
  const seen = await pressAndSee(page, form, form.getByRole('button', { name: SURVEY, exact: true }));
  await expectNotThrottled(page);
  const rows = await reccesOf(tenant, prj.id);
  await bug('D-13', {
    symptom: async () => {
      expect(seen.crashed).toBe(false);
      expect(seen.refusal).toBeNull();
      expect(rows.map((r) => r.recceOn)).toEqual([day]);
    },
    fixed: async () => {
      expectDateRefused(seen, /survey date/i, 'CF-PRJ-12', ['CF-PRJ-18']);
      expect(rows).toEqual([]);
    },
  });
});

// ------------------------------------------------------------------ notes --

function notes(tenant: Tenant, page: Page, projectId: string): TextSurface {
  let n = 0;
  return {
    async attempt(typed) {
      n += 1;
      const day = isoDate(-n, todayIST());
      const { form, seen } = await fileReport(page, projectId, day, typed);
      const row = (await reportsOf(tenant, projectId)).find((r) => r.day === day);
      const field = form.locator('#notes');
      return { seen, stored: row?.notes ?? null, kept: (await field.count()) === 0 ? null : await field.inputValue() };
    },
    async shown(typed) {
      await wide(page);
      await page.reload();
      return page.locator('td[data-label="Notes"]').filter({ hasText: typed.slice(-40) });
    },
  };
}

test('T-NFR-278 · Daily report › Notes: Devanagari and emoji', async ({ asUser, tenant, testId }) => {
  const prj = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectVerbatim(notes(tenant, page, prj.id), devanagari(testId));
  await expectNotThrottled(page);
});

test('T-NFR-279 · Daily report › Notes: apostrophes, ampersand, quotes', async ({ asUser, tenant, testId }) => {
  const prj = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectDrawnAsText(notes(tenant, page, prj.id), markup(testId));
  await expectNotThrottled(page);
});

test('T-NFR-280 · Daily report › Notes: 205 characters', async ({ asUser, tenant, testId }) => {
  const prj = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  const typed = long205(testId);
  expect(typed).toHaveLength(205);
  const a = await notes(tenant, page, prj.id).attempt(typed);
  await expectNotThrottled(page);
  expect(a.seen.crashed, 'never a crash page').toBe(false);
  // the column holds 4000 characters: stored whole
  expect(a.stored).toBe(typed);
  expect(a.seen.refusal).toBeNull();
  // and after a reload the notes are drawn whole in the project's report table
  await expect((await notes(tenant, page, prj.id).shown(typed)).first()).toContainText(typed.slice(-40));
});
