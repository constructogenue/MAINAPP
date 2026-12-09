import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { expectApiNotThrottled } from '../orders/_helpers';
import { expectUnreachable } from '../stock/_helpers';
import { isoDate } from '../support/ids';
import {
  MS,
  MS_PROGRESS,
  asApi,
  countPosts,
  crumbLabels,
  doubleClick,
  expectApiRefusal,
  expectOutOfReach,
  expectStateRefusal,
  expectCrash,
  expectNoCrash,
  annotateRole,
  expectRoleAnswer,
  expectRoleRead,
  formWith,
  h1,
  handOverProject,
  hydrated,
  input,
  makeMilestone,
  makeProject,
  milestoneRow,
  milestoneRows,
  openTab,
  padTo,
  press,
  progress,
  readMilestones,
  refusalOf,
  sectionOf,
  successOf,
  tabPath,
  userOf,
} from './_helpers-b';

/** T-DB-201 to T-DB-227: Milestones (`milestones/forms.tsx`, `actions.ts`, `services/projects/src/application/delivery-milestones.ts`). */

// Plan deviation (written in `_helpers-b.ts` too; days count from today in India): the plan plants its "future" milestones in March 2027 (2027-03-01 to
// 2027-03-15). Those days are future only until March 2027, and a milestone past its planned finish is "late" and
// leaves the "not late, not in the fortnight" state the rows assert. So every future date is relative to the run:
// a milestone starting 120 days out and finishing 135 days out, far past the 14-day lookahead.
const START_DAY = isoDate(120);
const FINISH_DAY = isoDate(135);
const STARTED_DAY = isoDate(121);

const ADD = 'Add it';
const RECORD = 'Record';
const CEILING = 'Ceiling grid complete';
const GLAZING = 'Glazing installed';

const addForm = (page: Page): Locator => formWith(page.locator('main'), ADD);
const allMilestones = (page: Page, n: number, late = 0): Locator => sectionOf(page, `All milestones — ${String(n)}${late > 0 ? `, ${String(late)} late` : ''}`);
const fortnight = (page: Page, n: number): Locator => sectionOf(page, `Next fortnight — ${String(n)}`);

/** A milestone's row in the "All milestones" table, by name. */
function row(page: Page, name: string): Locator {
  return sectionOf(page, /^All milestones/)
    .locator('table.tbl tbody tr')
    .filter({ has: page.locator('td:first-child').filter({ hasText: new RegExp(`^${name}`) }) });
}

/** The row's cells as text: milestone, planned, actual, late by, state. */
async function cellsOf(r: Locator): Promise<string[]> {
  return (await r.locator('td').allTextContents()).slice(0, 5).map((s) => s.trim());
}

const progressForm = (page: Page, name: string): Locator => formWith(row(page, name), RECORD);

async function open(page: Page, projectId: string): Promise<void> {
  await openTab(page, projectId, 'milestones', 'Milestones');
}

/** CF-RG-23's mechanism: recording a milestone complete drops its form, and the form's own message with it. */
async function expectMessage(page: Page, text: string): Promise<void> {
  await expectNotThrottled(page);
  const shown = page.locator('main').getByText(text, { exact: true });
  await bug('CF-RG-23', {
    symptom: async () => {
      await expect(shown).toHaveCount(0);
    },
    fixed: async () => {
      await expect(shown).toHaveCount(1);
    },
  });
}

async function fillAdd(form: Locator, v: { name: string; trade?: string; start: string; finish: string; who?: string }): Promise<void> {
  await input(form, 'name').fill(v.name);
  if (v.trade !== undefined) await input(form, 'trade').fill(v.trade);
  await input(form, 'plannedStart').fill(v.start);
  await input(form, 'plannedFinish').fill(v.finish);
  if (v.who !== undefined) await input(form, 'responsibleParty').fill(v.who);
}

test('T-DB-201 · Milestones with none added', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  expect(await crumbLabels(page)).toEqual([p.code, 'Build']);
  await expect(page.locator('main section.card h2.ct')).toHaveText(['All milestones — 0', 'Add a milestone']);
  await expect(allMilestones(page, 0).locator('.empty .es-h')).toHaveText('No milestones yet');
  await expect(sectionOf(page, 'Next fortnight')).toHaveCount(0);
  await expect(addForm(page)).toHaveCount(1);
  await expect(page.locator('main .notice.warn strong.t')).toHaveText('No predecessor, no critical path, no readiness gate');
  const res = await asApi(userOf(tenant, 'admin')).get(MS(p.id));
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ items: [] });
});

test('T-DB-202 · Milestones render planned, actual, lateness and the fortnight', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const m1 = await makeMilestone(admin, p.id, CEILING, '2025-06-01', '2025-06-10');
  await progress(admin, m1, { status: 'complete', actualStart: '2025-06-02', actualFinish: '2025-06-14' });
  await makeMilestone(admin, p.id, GLAZING, isoDate(3), isoDate(10));
  await makeMilestone(admin, p.id, 'Carpet laying', isoDate(60), isoDate(70));
  const page = await as('admin');
  await open(page, p.id);
  await expect(page.locator('main section.card h2.ct')).toHaveText(['Next fortnight — 1', 'All milestones — 3, 1 late', 'Add a milestone']);
  await expect(fortnight(page, 1).locator('table.tbl tbody tr td:first-child')).toHaveText([GLAZING]);
  expect(await cellsOf(row(page, CEILING))).toEqual([CEILING, '2025-06-01 to 2025-06-10', '2025-06-02 to 2025-06-14', '4 days', 'Complete']);
  await expect(progressForm(page, CEILING)).toHaveCount(0);
  const carpet = await cellsOf(row(page, 'Carpet laying'));
  expect(carpet).toEqual(['Carpet laying', `${isoDate(60)} to ${isoDate(70)}`, '— to —', '—', 'Not started']);
  const wire = (await readMilestones(admin, p.id)).items;
  const by = (name: string) => wire.find((m) => m.name === name);
  expect(by(CEILING)).toMatchObject({ daysLate: 4, inLookahead: false });
  expect(by(GLAZING)).toMatchObject({ inLookahead: true, daysLate: null });
  expect(by('Carpet laying')).toMatchObject({ inLookahead: false, daysLate: null });
  expect(wire).toHaveLength(3);
});

test('T-DB-203 · Milestones for roles holding `projects`, and for zero-role', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeMilestone(asApi(userOf(tenant, 'admin')), p.id, GLAZING, isoDate(3), isoDate(10));
  for (const role of ['site', 'manager'] as const) {
    const page = await as(role);
    await open(page, p.id);
    await expect(row(page, GLAZING)).toHaveCount(1);
  }
  const read = await asApi(userOf(tenant, 'zero')).get(MS(p.id));
  const shown = expectRoleRead(read);
  const zero = await as('zero');
  await zero.setViewportSize({ width: 1700, height: 1000 });
  await zero.goto(tabPath(p.id, 'milestones'));
  await expectNotThrottled(zero);
  if (shown) {
    await expect(h1(zero)).toHaveText('Milestones');
    await expect(progressForm(zero, GLAZING)).toHaveCount(1);
  } else {
    await expectOutOfReach(zero);
    await expect(row(zero, GLAZING)).toHaveCount(0);
  }
});

test('T-DB-204 · Add a milestone', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(addForm(page), ADD);
  await fillAdd(form, { name: CEILING, trade: 'False ceiling', start: START_DAY, finish: FINISH_DAY, who: 'Sai Interiors (sub-contractor)' });
  await press(page, form, ADD);
  await expect(successOf(form)).toHaveText(`${CEILING} added.`);
  const check = async (): Promise<void> => {
    await expect.poll(() => cellsOf(row(page, CEILING))).toEqual([CEILING, `${START_DAY} to ${FINISH_DAY}`, '— to —', '—', 'Not started']);
    await expect(input(progressForm(page, CEILING), 'status')).toHaveValue('in_progress');
  };
  await check();
  const r = await milestoneRow(tenant, p.id, CEILING);
  expect(r).toMatchObject({ status: 'not_started', planned_start: START_DAY, planned_finish: FINISH_DAY, trade: 'False ceiling', responsible_party: 'Sai Interiors (sub-contractor)' });
  await page.reload();
  await check();
});

test('T-DB-205 · E1 Add a milestone: a missing name or planned date', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(addForm(page), ADD);
  const posts = countPosts(page);
  const full = { name: CEILING, start: START_DAY, finish: FINISH_DAY };
  const cases = [
    ['name', { ...full, name: '' }],
    ['plannedStart', { ...full, start: '' }],
    ['plannedFinish', { ...full, finish: '' }],
  ] as const;
  for (const [missing, values] of cases) {
    await fillAdd(form, values);
    await form.getByRole('button', { name: ADD, exact: true }).click();
    // the browser blocks the submit on the one empty field, and nothing is sent
    expect(await input(form, missing).evaluate((el) => (el as HTMLInputElement).validity.valueMissing), missing).toBe(true);
    expect(await form.locator(':invalid').count(), missing).toBe(1);
  }
  // absence window: a submit the browser let through would POST within a second
  await page.waitForTimeout(1_000);
  expect(posts()).toBe(0);
  expect(await milestoneRows(tenant, p.id)).toEqual([]);
});

test('T-DB-206 · E2 Add a milestone: an impossible date', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const res = await asApi(userOf(tenant, 'admin')).post<{ code?: string; message?: string; details?: Array<{ path: string }> }>(MS(p.id), {
    name: CEILING,
    plannedStart: '2027-02-30',
    plannedFinish: '2027-03-15',
  });
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
  await expectApiNotThrottled();
  await bug('CF-RG-80', {
    symptom: async () => {
      expect(res.body.message).toBe('Invalid ISO date');
      expect(res.body.details).toBeUndefined();
    },
    fixed: async () => {
      expect(res.body.details?.map((d) => d.path)).toEqual(['plannedStart']);
    },
  });
  expect(await milestoneRows(tenant, p.id)).toEqual([]);
});

test('T-DB-207 · E3 Add a milestone: finish before start, a duplicate name, or a name over 200 characters', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeMilestone(asApi(userOf(tenant, 'admin')), p.id, CEILING, START_DAY, FINISH_DAY);
  const page = await as('admin');
  await open(page, p.id);
  let form = await hydrated(addForm(page), ADD);
  // (a) finish before start
  await fillAdd(form, { name: 'Glazing', start: FINISH_DAY, finish: START_DAY });
  await press(page, form, ADD);
  await expectApiRefusal(form, 'A milestone cannot finish before it starts.', 'VALIDATION_FAILED');
  // (b) the same name again
  await expect(form.getByRole('button', { name: ADD, exact: true })).toBeEnabled();
  await fillAdd(form, { name: CEILING, start: START_DAY, finish: FINISH_DAY });
  await press(page, form, ADD);
  await expectStateRefusal(form, 'That milestone already exists.');
  expect((await milestoneRows(tenant, p.id)).map((r) => r['name'])).toEqual([CEILING]);
  // (c) a name over 200 characters
  await expect(form.getByRole('button', { name: ADD, exact: true })).toBeEnabled();
  await fillAdd(form, { name: padTo('Ceiling grid complete, ', 201), start: START_DAY, finish: FINISH_DAY });
  await press(page, form, ADD);
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      form = addForm(page);
      await expect(refusalOf(form)).toBeVisible();
    },
  });
  expect((await milestoneRows(tenant, p.id)).map((r) => r['name'])).toEqual([CEILING]);
});

test('T-DB-208 · E4 Add a milestone: zero-role, and a role without `projects`', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const results: Array<{ role: string; landed: boolean }> = [];
  for (const role of ['zero', 'designer'] as const) {
    const res = await asApi(userOf(tenant, role)).post(MS(p.id), { name: `${role} milestone`, plannedStart: START_DAY, plannedFinish: FINISH_DAY });
    results.push({ role, landed: expectRoleAnswer(res, 201) });
  }
  const rows = await milestoneRows(tenant, p.id);
  annotateRole(results.every((r) => r.landed));
  if (results.every((r) => r.landed)) {
    expect(rows.map((r) => r['name']).sort()).toEqual(['designer milestone', 'zero milestone']);
  } else {
    expect(rows).toEqual([]);
  }
});

test('T-DB-209 · E7 Add a milestone: a double click adds one', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(addForm(page), ADD);
  await fillAdd(form, { name: CEILING, start: START_DAY, finish: FINISH_DAY });
  const { sent } = await doubleClick(page, form, ADD);
  if (sent === 1) {
    await expect(successOf(form)).toHaveText(`${CEILING} added.`);
    await expect(refusalOf(form)).toHaveCount(0);
  } else {
    // the second POST finds the first one's milestone, and its refusal is what the form ends on
    await expectNotThrottled(page);
    await expectStateRefusal(form, 'That milestone already exists.');
  }
  expect(await milestoneRows(tenant, p.id), `${String(sent)} POSTs`).toHaveLength(1);
  await page.reload();
  await expect(allMilestones(page, 1)).toHaveCount(1);
});

test('T-DB-210 · E8 Add a milestone: a refusal wipes the dates', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(addForm(page), ADD);
  const typed = { name: 'Glazing', trade: 'Glass and aluminium', plannedStart: FINISH_DAY, plannedFinish: START_DAY, responsibleParty: 'Kanchan Glass' };
  for (const [name, value] of Object.entries(typed)) await input(form, name).fill(value);
  await press(page, form, ADD);
  await expectApiRefusal(form, 'A milestone cannot finish before it starts.', 'VALIDATION_FAILED');
  await expect(form.getByRole('button', { name: ADD, exact: true })).toBeEnabled();
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      for (const name of Object.keys(typed)) await expect(input(form, name)).toHaveValue('');
    },
    fixed: async () => {
      for (const [name, value] of Object.entries(typed)) await expect(input(form, name)).toHaveValue(value);
    },
  });
  expect(await milestoneRows(tenant, p.id)).toEqual([]);
});

test('T-DB-211 · Adding a milestone on a handed-over project is refused', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const ph = await handOverProject(tenant, await makeProject(tenant, testId));
  const message = `${ph.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`;
  const page = await as('admin');
  await open(page, ph.id);
  const res = await asApi(userOf(tenant, 'admin')).post<{ code?: string; message?: string }>(MS(ph.id), {
    name: 'Snag closure',
    plannedStart: START_DAY,
    plannedFinish: FINISH_DAY,
  });
  await expectNotThrottled(page);
  // the write is refused either way: no row
  expect(await milestoneRows(tenant, ph.id)).toEqual([]);
  await bug('CF-RG-82', {
    symptom: async () => {
      // the milestone routes' own onError rethrows ProjectReadOnly, which only the projects router maps to 409
      expect(res.status).toBe(500);
      expect(res.body).toMatchObject({ code: 'INTERNAL', message: 'Something went wrong on our side.' });
      const form = await hydrated(addForm(page), ADD);
      await fillAdd(form, { name: 'Snag closure', start: START_DAY, finish: FINISH_DAY });
      await press(page, form, ADD);
      await expectApiRefusal(form, 'Something went wrong on our side.', 'INTERNAL');
    },
    fixed: async () => {
      // CF-RG-82 / CF-PRJ-09: the project takes no milestone, so the add form is not drawn (milestones/page.tsx `worked`), and the
      // server's answer is the 409 in the banner's words, with nothing stored
      await expect(addForm(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: ADD, exact: true })).toHaveCount(0);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message });
    },
  });
});

test('T-DB-212 · Record progress: in progress, then delayed with a reason', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeMilestone(asApi(userOf(tenant, 'admin')), p.id, CEILING, START_DAY, FINISH_DAY);
  const page = await as('admin');
  await open(page, p.id);
  let form = await hydrated(progressForm(page, CEILING), RECORD);
  await input(form, 'status').selectOption('in_progress');
  await input(form, 'actualStart').fill(STARTED_DAY);
  await press(page, form, RECORD);
  await expect(successOf(form)).toHaveText('Recorded.');
  await expect.poll(() => cellsOf(row(page, CEILING))).toEqual([CEILING, `${START_DAY} to ${FINISH_DAY}`, `${STARTED_DAY} to —`, '—', 'In progress']);
  expect(await milestoneRow(tenant, p.id, CEILING)).toMatchObject({ status: 'in_progress', actual_start: STARTED_DAY });

  form = await hydrated(progressForm(page, CEILING), RECORD);
  await input(form, 'status').selectOption('delayed');
  await input(form, 'actualStart').fill(STARTED_DAY);
  await input(form, 'delayReason').fill('GI channels short-supplied');
  await input(form, 'recoveryPlan').fill('Second supplier from Peenya on 10 Mar');
  await press(page, form, RECORD);
  await expect(successOf(form)).toHaveText('Recorded.');
  const check = async (): Promise<void> => {
    const r = row(page, CEILING);
    // the name, the reason and the recovery line are one cell, split by line breaks
    await expect(r.locator('td').first()).toHaveText(`${CEILING}GI channels short-suppliedRecovery: Second supplier from Peenya on 10 Mar`);
    await expect(r.locator('td').nth(2)).toHaveText(`${STARTED_DAY} to —`);
    await expect(r.locator('td').nth(4)).toHaveText('Delayed');
  };
  await check();
  expect(await milestoneRow(tenant, p.id, CEILING)).toMatchObject({
    status: 'delayed',
    actual_start: STARTED_DAY,
    delay_reason: 'GI channels short-supplied',
    recovery_plan: 'Second supplier from Peenya on 10 Mar',
  });
  await page.reload();
  await check();
});

test('T-DB-213 · Record progress: complete and late by the day', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makeMilestone(admin, p.id, CEILING, '2025-06-01', '2025-06-10');
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(progressForm(page, CEILING), RECORD);
  await input(form, 'status').selectOption('complete');
  await input(form, 'actualStart').fill('2025-06-02');
  await input(form, 'actualFinish').fill('2025-06-14');
  await press(page, form, RECORD);
  const check = async (): Promise<void> => {
    await expect.poll(() => cellsOf(row(page, CEILING))).toEqual([CEILING, '2025-06-01 to 2025-06-10', '2025-06-02 to 2025-06-14', '4 days', 'Complete']);
    await expect(progressForm(page, CEILING)).toHaveCount(0);
    await expect(page.locator('main section.card h2.ct').filter({ hasText: /^All milestones/ })).toHaveText('All milestones — 1, 1 late');
  };
  await check();
  await expectMessage(page, 'Recorded.');
  expect(await milestoneRow(tenant, p.id, CEILING)).toMatchObject({ status: 'complete', actual_start: '2025-06-02', actual_finish: '2025-06-14' });
  expect((await readMilestones(admin, p.id)).items[0]?.daysLate).toBe(4);
  await page.reload();
  await check();
});

test('T-DB-214 · Record progress: the server\'s rules', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeMilestone(asApi(userOf(tenant, 'admin')), p.id, CEILING, START_DAY, FINISH_DAY);
  const admin = asApi(userOf(tenant, 'admin'));
  const m = (await readMilestones(admin, p.id)).items[0]?.id ?? '';
  await progress(admin, m, { status: 'in_progress' });
  const before = await milestoneRow(tenant, p.id, CEILING);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(progressForm(page, CEILING), RECORD);
  const attempt = async (v: { status: string; start?: string; finish?: string; reason?: string }): Promise<void> => {
    await input(form, 'status').selectOption(v.status);
    await input(form, 'actualStart').fill(v.start ?? '');
    await input(form, 'actualFinish').fill(v.finish ?? '');
    await input(form, 'delayReason').fill(v.reason ?? '');
    await press(page, form, RECORD);
  };
  await attempt({ status: 'delayed' });
  await expectApiRefusal(
    form,
    'A delayed milestone needs a reason. A flag with nothing beside it tells nobody anything three weeks later.',
    'VALIDATION_FAILED',
  );
  expect(await milestoneRow(tenant, p.id, CEILING)).toEqual(before);
  await expect(form.getByRole('button', { name: RECORD, exact: true })).toBeEnabled();
  await attempt({ status: 'complete' });
  await expectApiRefusal(form, 'Say what day it finished.', 'VALIDATION_FAILED');
  expect(await milestoneRow(tenant, p.id, CEILING)).toEqual(before);
  await expect(form.getByRole('button', { name: RECORD, exact: true })).toBeEnabled();
  await attempt({ status: 'complete', start: isoDate(130), finish: isoDate(125) });
  await expectApiRefusal(form, 'A milestone cannot finish before it started.', 'VALIDATION_FAILED');
  expect(await milestoneRow(tenant, p.id, CEILING)).toEqual(before);
});

test('T-DB-215 · Recording progress erases the actual start, the delay reason and the recovery plan', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const ceiling = await makeMilestone(admin, p.id, CEILING, START_DAY, FINISH_DAY);
  await progress(admin, ceiling, { status: 'in_progress', actualStart: STARTED_DAY });
  const glazing = await makeMilestone(admin, p.id, GLAZING, START_DAY, FINISH_DAY);
  await progress(admin, glazing, { status: 'delayed', actualStart: STARTED_DAY, delayReason: 'Panels arrived cracked', recoveryPlan: 'Re-order from the second supplier' });
  const page = await as('admin');
  await open(page, p.id);
  const c = await hydrated(progressForm(page, CEILING), RECORD);
  await input(c, 'status').selectOption('delayed');
  await input(c, 'delayReason').fill('Ceiling grid short-supplied');
  await press(page, c, RECORD);
  await expect(successOf(c)).toHaveText('Recorded.');
  const g = await hydrated(progressForm(page, GLAZING), RECORD);
  await input(g, 'status').selectOption('complete');
  await input(g, 'actualFinish').fill(isoDate(122));
  await press(page, g, RECORD);
  // Glazing is recorded complete (its form goes with that) before anything is read as absent
  await expect.poll(async () => (await cellsOf(row(page, GLAZING)))[4]).toBe('Complete');
  await expect(progressForm(page, GLAZING)).toHaveCount(0);
  const ceilingRow = await milestoneRow(tenant, p.id, CEILING);
  const glazingRow = await milestoneRow(tenant, p.id, GLAZING);
  await expectNotThrottled(page);
  await bug('CF-PRJ-01', {
    symptom: async () => {
      await expect.poll(async () => (await cellsOf(row(page, CEILING)))[2]).toBe('— to —');
      await expect(row(page, GLAZING).locator('td').first()).toHaveText(GLAZING);
      expect(ceilingRow['actual_start']).toBeNull();
      expect(glazingRow).toMatchObject({ actual_start: null, delay_reason: '', recovery_plan: '' });
    },
    fixed: async () => {
      // blank fields keep the stored values
      await expect.poll(async () => (await cellsOf(row(page, CEILING)))[2]).toBe(`${STARTED_DAY} to —`);
      await expect(row(page, GLAZING).locator('td').first()).toHaveText(`${GLAZING}Panels arrived crackedRecovery: Re-order from the second supplier`);
      expect(ceilingRow['actual_start']).toBe(STARTED_DAY);
      expect(glazingRow).toMatchObject({ actual_start: STARTED_DAY, delay_reason: 'Panels arrived cracked', recovery_plan: 'Re-order from the second supplier' });
    },
  });
});

test('T-DB-216 · E2 Record progress: the API refuses an unknown status', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const m = await makeMilestone(admin, p.id, CEILING, START_DAY, FINISH_DAY);
  const before = await milestoneRow(tenant, p.id, CEILING);
  const res = await admin.post<{ code?: string; message?: string; details?: Array<{ path: string }> }>(MS_PROGRESS(m), { status: 'done' });
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
  await expectApiNotThrottled();
  await bug('CF-RG-80', {
    symptom: async () => {
      expect(res.body.message).toBe('Say where the milestone has got to.');
      expect(res.body.details).toBeUndefined();
    },
    fixed: async () => {
      expect(res.body.details?.map((d) => d.path)).toEqual(['status']);
    },
  });
  expect(await milestoneRow(tenant, p.id, CEILING)).toEqual(before);
});

test('T-DB-217 · E3 Record progress: a reason over 2,000 characters crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeMilestone(asApi(userOf(tenant, 'admin')), p.id, CEILING, START_DAY, FINISH_DAY);
  const before = await milestoneRow(tenant, p.id, CEILING);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(progressForm(page, CEILING), RECORD);
  await input(form, 'status').selectOption('delayed');
  await input(form, 'delayReason').fill(padTo('GI channels short-supplied. ', 2001));
  await press(page, form, RECORD);
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrash(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusalOf(progressForm(page, CEILING))).toBeVisible();
    },
  });
  expect(await milestoneRow(tenant, p.id, CEILING)).toEqual(before);
});

test('T-DB-218 · E4 Record progress: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const m = await makeMilestone(asApi(userOf(tenant, 'admin')), p.id, CEILING, START_DAY, FINISH_DAY);
  const res = await asApi(userOf(tenant, 'zero')).post(MS_PROGRESS(m), { status: 'complete', actualFinish: isoDate(122) });
  const landed = expectRoleAnswer(res, 200);
  const r = await milestoneRow(tenant, p.id, CEILING);
  annotateRole(landed);
  if (landed) {
    expect(r).toMatchObject({ status: 'complete', actual_finish: isoDate(122) });
  } else {
    expect(r['status']).toBe('not_started');
  }
});

test('T-DB-219 · E6 Record progress from a stale tab silently erases the other tab\'s delay', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const m = await makeMilestone(admin, p.id, CEILING, START_DAY, FINISH_DAY);
  await progress(admin, m, { status: 'in_progress', actualStart: STARTED_DAY });
  const a = await as('admin');
  const b = await as('admin');
  await open(a, p.id);
  await open(b, p.id);
  const formA = await hydrated(progressForm(a, CEILING), RECORD);
  const formB = await hydrated(progressForm(b, CEILING), RECORD);
  await input(formA, 'status').selectOption('delayed');
  await input(formA, 'actualStart').fill(STARTED_DAY);
  await input(formA, 'delayReason').fill('GI channels short-supplied');
  await input(formA, 'recoveryPlan').fill('Second supplier from Peenya on 10 Mar');
  await press(a, formA, RECORD);
  await expect(successOf(formA)).toHaveText('Recorded.');
  await input(formB, 'status').selectOption('in_progress');
  await press(b, formB, RECORD);
  await expect(formB.getByRole('button', { name: RECORD, exact: true })).toBeEnabled();
  const r = await milestoneRow(tenant, p.id, CEILING);
  await expectNotThrottled(b);
  await bug('CF-PRJ-01', {
    symptom: async () => {
      // B's save lands, and A's reason and plan are gone
      expect(r).toMatchObject({ status: 'in_progress', delay_reason: '', recovery_plan: '' });
    },
    fixed: async () => {
      // B is refused as stale, or its blank fields keep A's values: either way A's delay survives
      expect(r).toMatchObject({ delay_reason: 'GI channels short-supplied', recovery_plan: 'Second supplier from Peenya on 10 Mar' });
    },
  });
});

test('T-DB-220 · E7 Record progress: a double click records once', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeMilestone(asApi(userOf(tenant, 'admin')), p.id, CEILING, START_DAY, FINISH_DAY);
  const before = await milestoneRow(tenant, p.id, CEILING);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(progressForm(page, CEILING), RECORD);
  await input(form, 'actualStart').fill(STARTED_DAY);
  const { sent } = await doubleClick(page, form, RECORD);
  await expect(successOf(form)).toHaveText('Recorded.');
  // the plan: one updated_at change. A second POST would record the progress again and move updated_at a second time, so
  // a duplicate fails here, naming itself
  expect(sent, 'the double click sent a second POST, which recorded the progress twice').toBe(1);
  const after = await milestoneRow(tenant, p.id, CEILING);
  expect(after['updated_at']).not.toBe(before['updated_at']);
  expect(after).toMatchObject({ status: 'in_progress', actual_start: STARTED_DAY });
  await expect(successOf(form)).toHaveCount(1);
  await page.reload();
  await expect.poll(() => cellsOf(row(page, CEILING))).toEqual([CEILING, `${START_DAY} to ${FINISH_DAY}`, `${STARTED_DAY} to —`, '—', 'In progress']);
});

test('T-DB-221 · E8 Record progress: a refusal wipes the reason', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeMilestone(asApi(userOf(tenant, 'admin')), p.id, CEILING, START_DAY, FINISH_DAY);
  const page = await as('admin');
  await open(page, p.id);
  const form = await hydrated(progressForm(page, CEILING), RECORD);
  const plan = padTo('Second supplier from Peenya, ', 300);
  await input(form, 'status').selectOption('complete');
  await input(form, 'recoveryPlan').fill(plan);
  await press(page, form, RECORD);
  await expectApiRefusal(form, 'Say what day it finished.', 'VALIDATION_FAILED');
  await expect(form.getByRole('button', { name: RECORD, exact: true })).toBeEnabled();
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      await expect(input(form, 'recoveryPlan')).toHaveValue('');
    },
    fixed: async () => {
      await expect(input(form, 'recoveryPlan')).toHaveValue(plan);
      await expect(input(form, 'status')).toHaveValue('complete');
    },
  });
});

test('T-DB-222 · Recording progress on a handed-over project is accepted', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const live = await makeProject(tenant, testId);
  await makeMilestone(asApi(userOf(tenant, 'admin')), live.id, 'Snag closure', '2025-06-01', '2025-06-10');
  const ph = await handOverProject(tenant, live);
  const page = await as('admin');
  await open(page, ph.id);
  await expect(page.locator('main .notice.info[role="note"]')).toHaveCount(1);
  await expectNotThrottled(page);
  await bug('CF-PRJ-09', {
    symptom: async () => {
      const form = await hydrated(progressForm(page, 'Snag closure'), RECORD);
      await input(form, 'status').selectOption('complete');
      await input(form, 'actualFinish').fill('2025-06-12');
      await press(page, form, RECORD);
      // "Recorded." is not drawn here: Complete drops the form that holds it (CF-RG-23, see T-DB-213)
      expect(await milestoneRow(tenant, ph.id, 'Snag closure')).toMatchObject({ status: 'complete', actual_finish: '2025-06-12' });
      await expect(progressForm(page, 'Snag closure')).toHaveCount(0);
    },
    fixed: async () => {
      // CF-PRJ-09 (T8): the banner, and no progress form on the milestone; the server still holds the rule, in the banner's
      // words, and nothing is stored
      await expect(progressForm(page, 'Snag closure')).toHaveCount(0);
      await expect(page.getByRole('button', { name: RECORD, exact: true })).toHaveCount(0);
      const row = await milestoneRow(tenant, ph.id, 'Snag closure');
      const res = await asApi(userOf(tenant, 'admin')).post<{ message: string }>(MS_PROGRESS(String(row['id'])), { status: 'complete', actualFinish: '2025-06-12' });
      expect(res.status).toBe(409);
      expect(res.body.message).toBe(`${ph.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`);
      expect(await milestoneRow(tenant, ph.id, 'Snag closure')).toMatchObject({ status: 'not_started', actual_finish: null });
    },
  });
});

test('T-DB-223 · Duplicate element ids across the progress forms', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makeMilestone(admin, p.id, 'Ceiling A', START_DAY, FINISH_DAY);
  await makeMilestone(admin, p.id, 'Ceiling B', isoDate(122), isoDate(136));
  const page = await as('admin');
  await open(page, p.id);
  const first = await hydrated(progressForm(page, 'Ceiling A'), RECORD);
  const second = await hydrated(progressForm(page, 'Ceiling B'), RECORD);
  await second.locator('label', { hasText: /^Why it slipped$/ }).click();
  await expectNotThrottled(page);
  await bug('CF-PRJ-28', {
    symptom: async () => {
      await expect(input(first, 'delayReason')).toBeFocused();
      await expect(input(second, 'delayReason')).not.toBeFocused();
    },
    fixed: async () => {
      await expect(input(second, 'delayReason')).toBeFocused();
    },
  });
});

test('T-DB-224 · L1 Milestones: empty', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, p.id);
  await expect(allMilestones(page, 0).locator('.empty .es-h')).toHaveText('No milestones yet');
  await expect(sectionOf(page, 'Next fortnight')).toHaveCount(0);
  await expect(page.locator('main table.tbl')).toHaveCount(0);
});

test('T-DB-225 · L4 Milestones: fixed order by planned start, then name', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await makeMilestone(admin, p.id, 'B', START_DAY, FINISH_DAY);
  await makeMilestone(admin, p.id, 'A', START_DAY, FINISH_DAY);
  await makeMilestone(admin, p.id, 'C', isoDate(90), isoDate(100));
  const page = await as('admin');
  await open(page, p.id);
  await expect(allMilestones(page, 3).locator('table.tbl tbody tr td:first-child')).toHaveText(['C', 'A', 'B']);
  expect((await readMilestones(admin, p.id)).items.map((m) => m.name)).toEqual(['C', 'A', 'B']);
});

test('T-DB-226 · L6 Milestones: a new one lands in date order, and in the fortnight when due', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await makeMilestone(asApi(userOf(tenant, 'admin')), p.id, 'Carpet laying', isoDate(60), isoDate(70));
  const page = await as('admin');
  await open(page, p.id);
  await expect(sectionOf(page, 'Next fortnight')).toHaveCount(0);
  const form = await hydrated(addForm(page), ADD);
  await fillAdd(form, { name: GLAZING, start: isoDate(3), finish: isoDate(10) });
  await press(page, form, ADD);
  await expect(successOf(form)).toHaveText(`${GLAZING} added.`);
  const check = async (): Promise<void> => {
    await expect(allMilestones(page, 2).locator('table.tbl tbody tr td:first-child')).toHaveText([GLAZING, 'Carpet laying']);
    await expect(fortnight(page, 1).locator('table.tbl tbody tr td:first-child')).toHaveText([GLAZING]);
  };
  await check();
  await page.reload();
  await check();
});

test('T-DB-227 · L7 Milestones: an unreachable API is not "No milestones yet"', async ({ tenant, asUser, testId }) => {
  const p = await makeProject(tenant, testId);
  const dead = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await dead.goto(tabPath(p.id, 'milestones'));
  await expectUnreachable(dead);
  await expect(dead.getByText('No milestones yet')).toHaveCount(0);
  await expect(dead.locator('main form')).toHaveCount(0);
  await expect(dead.getByRole('button', { name: ADD })).toHaveCount(0);
});
