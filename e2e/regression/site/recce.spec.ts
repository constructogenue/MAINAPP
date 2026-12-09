import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db, sqlFixture } from '../support/db';
import { rerouteActionsToDead } from '../support/dead-api';
import { captureDownload, csvRecords } from '../support/files';
import { formHydrated } from '../support/hydration';
import { exportNameToken, isoDate, todayIST } from '../support/ids';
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
  expectDecimalPointRefusal,
  expectOwnRefusal,
  zeroRolePage,
  zeroWritesToday,
  expectUnreachable,
  formHaving,
  kvOf,
  goesTo,
  holdActions,
  makeProject,
  open,
  padTo,
  principalId,
  recceOf,
  reccesOf,
  refusalOf,
  section,
  siteTenant,
  simplePager,
  submit,
  successOf,
  survey,
  userOf,
  wide,
} from './_helpers';

/**
 * T-SITE-092…103 and 105: the site survey (Project › Recce).
 *
 * Plan deviations written once:
 * - T-SITE-102: the survey list pages at the fixed 50, so the paging half makes 51 surveys and not 15. The simple pager prints
 *   `Showing 1–50 of 51 surveys`.
 * - T-SITE-093: the status is moved by a fixture (no route moves it): `sqlFixture` sets `submitted` and then `approved`.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = siteTenant('recce', ['admin', 'engineer', 'site', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const BUTTON = 'Record survey';
const SUCCESS = 'Survey recorded.';

interface Prj {
  id: string;
  code: string;
  name: string;
}

interface Typed {
  recceOn?: string;
  condition?: string;
  handoverOn?: string;
  present?: boolean;
  bua?: string;
  carpet?: string;
  height?: string;
  floor?: string;
  floors?: string;
  challenges?: string;
  observations?: string;
}

async function openRecce(page: Page, p: Prj): Promise<Locator> {
  await open(page, recceOf(p.id));
  const form = formHaving(page, '#recceOn');
  await expect(form).toBeVisible();
  await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
  return form;
}

async function fill(form: Locator, v: Typed): Promise<void> {
  if (v.recceOn !== undefined) await form.locator('#recceOn').fill(v.recceOn);
  if (v.condition !== undefined) await form.locator('#siteCondition').selectOption({ label: v.condition });
  if (v.handoverOn !== undefined) await form.locator('#handoverOn').fill(v.handoverOn);
  if (v.present === true) await form.locator('#clientPresent').check();
  if (v.bua !== undefined) await form.locator('#bua').fill(v.bua);
  if (v.carpet !== undefined) await form.locator('#carpet').fill(v.carpet);
  if (v.height !== undefined) await form.locator('#floorHeight').fill(v.height);
  if (v.floor !== undefined) await form.locator('#floorNumber').fill(v.floor);
  if (v.floors !== undefined) await form.locator('#numFloors').fill(v.floors);
  if (v.challenges !== undefined) await form.locator('#keyChallenges').fill(v.challenges);
  if (v.observations !== undefined) await form.locator('#observations').fill(v.observations);
}

const FULL: Typed = {
  recceOn: '2026-09-20',
  condition: 'Warm shell',
  handoverOn: '2026-10-15',
  present: true,
  bua: '12500.5',
  carpet: '9800',
  height: '10.5',
  floor: 'GF + 1',
  floors: '2',
  challenges: 'Shaft S2 not fire-sealed',
  observations: 'Existing AHU room usable',
};

const hero = (page: Page): Locator => page.locator('main .recce');
const everySurvey = (page: Page): Locator => section(page, 'Every survey');

/** The survey status pills: the Past surveys list's, then the table's (the header's project-state pill is not one). */
async function statusPills(page: Page): Promise<string[]> {
  const past = await section(page, 'Past surveys').locator('.pill').allTextContents();
  const table = await everySurvey(page).locator('.pill').allTextContents();
  return [...past, ...table].map((t) => t.trim());
}

/** The values of a form after a refusal (the form resets when its action settles, CF-PO-12). */
async function typedValues(form: Locator): Promise<string[]> {
  const out: string[] = [];
  for (const id of ['#recceOn', '#siteCondition', '#handoverOn', '#bua', '#carpet', '#floorHeight', '#floorNumber', '#numFloors', '#keyChallenges', '#observations']) out.push(await form.locator(id).inputValue());
  out.push(String(await form.locator('#clientPresent').isChecked()));
  return out;
}

test('T-SITE-092 · Record a site survey', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  const form = await openRecce(page, prj);
  await fill(form, FULL);
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText(SUCCESS);
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    const card = hero(page).locator('section.card').first();
    await expect(card.locator('h2.ct')).toContainText('Survey — 2026-09-20');
    await expect(card.locator('h2.ct .sub')).toHaveText('Warm shell');
    await expect(kvOf(card, 'Survey date')).toHaveText('2026-09-20');
    await expect(kvOf(card, 'Site condition')).toHaveText('Warm shell');
    await expect(kvOf(card, 'Built-up area')).toHaveText('12,500.5');
    await expect(kvOf(card, 'Carpet area')).toHaveText('9,800');
    await expect(kvOf(card, 'Clear height')).toHaveText('10.5');
    await expect(kvOf(card, 'Floor(s)')).toHaveText('GF + 1 · 2 floors');
    await expect(kvOf(card, 'Expected handover')).toHaveText('2026-10-15');
    await expect(kvOf(card, 'Client present')).toHaveText('Yes');
    await expect(card).toContainText('Shaft S2 not fire-sealed');
    await expect(card).toContainText('Existing AHU room usable');
    await expect(section(page, 'Past surveys').locator('h2.ct .sub')).toHaveText('1 recorded');
    await expect(everySurvey(page).locator('tbody tr')).toHaveCount(1);
    await expect(everySurvey(page).locator('tbody tr')).toContainText('2026-09-20');
  }
  const stored = await reccesOf(t, prj.id);
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({
    recceOn: '2026-09-20',
    bua: '12500500000',
    carpet: '9800000000',
    height: '10500000',
    numFloors: 2,
    condition: 'warm_shell',
    clientPresent: true,
    floorNumber: 'GF + 1',
    handoverOn: '2026-10-15',
    status: 'draft',
    conductedBy: await principalId(t, userOf(t, 'engineer')),
  });
  await expectNotThrottled(page);
});

test('T-SITE-093 · The survey status speaks another vocabulary from the server', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const made = await survey(asApi(userOf(t, 'engineer')), prj.id, '2026-09-20', { siteCondition: 'warm_shell' });
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  // The buttons on the page other than the survey form's own: Submit on a draft, Approve on a submitted survey, none on an
  // approved one.
  const controls = async (): Promise<string[]> =>
    (await page.locator('main form').getByRole('button').allTextContents()).map((x) => x.trim()).filter((x) => x !== BUTTON).sort();
  // while no route moves a survey from draft (CF-PO-20 open) the status is changed in the database, the only way left
  const move = async (status: string): Promise<void> => {
    await sqlFixture('while CF-PO-20 is open no route moves a survey from draft: the status is set in the database', t.id, `UPDATE siteops.site_recces SET status = $2 WHERE tenant_id = $1 AND id = $3`, [status, made.id]);
    await page.reload();
    await expectNotThrottled(page);
  };
  // once it is fixed the control is pressed: its server action answers, and the survey's status is read back
  const press = async (name: string): Promise<void> => {
    const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
    await page.locator('main form').getByRole('button', { name, exact: true }).click();
    await answered;
  };
  const stored = async (): Promise<string> => String(await db.value(`SELECT status FROM siteops.site_recces WHERE tenant_id = $1 AND id = $2`, [t.id, made.id]));
  await open(page, recceOf(prj.id));
  // the server's own word for a draft is the screen's: Draft in both lists
  await expect.poll(() => statusPills(page)).toEqual(['Draft', 'Draft']);
  await bugOnPage(page, 'CF-PO-20', {
    symptom: async () => {
      expect(await controls()).toEqual([]);
    },
    fixed: async () => {
      expect(await controls()).toEqual(['Submit']);
    },
  });
  await bugOnPage(page, 'CF-PO-20', {
    symptom: async () => {
      await move('submitted');
      await expect.poll(() => statusPills(page)).toEqual(['submitted', 'submitted']);
      expect(await controls()).toEqual([]);
    },
    fixed: async () => {
      await press('Submit');
      expect(await stored()).toBe('submitted');
      // the page redraws on the new state, and a reload shows the same
      for (const reloaded of [false, true]) {
        if (reloaded) await page.reload();
        await expect.poll(() => statusPills(page)).toEqual(['Submitted', 'Submitted']);
        await expect.poll(controls).toEqual(['Approve']);
      }
    },
  });
  await bugOnPage(page, 'CF-PO-20', {
    symptom: async () => {
      await move('approved');
      await expect.poll(() => statusPills(page)).toEqual(['approved', 'approved']);
    },
    fixed: async () => {
      await press('Approve');
      expect(await stored()).toBe('approved');
      for (const reloaded of [false, true]) {
        if (reloaded) await page.reload();
        await expect.poll(() => statusPills(page)).toEqual(['Approved', 'Approved']);
        await expect.poll(controls).toEqual([]);
      }
    },
  });
});

test('T-SITE-094 · E1: no survey date', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  const form = await openRecce(page, prj);
  await bypassRequired(form);
  await fill(form, { ...FULL, recceOn: '' });
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'A survey date is required.');
  expect(await reccesOf(t, prj.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-SITE-095 · E2: a decimal comma in an area multiplies it', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  const form = await openRecce(page, prj);
  await fill(form, { recceOn: '2026-09-20', bua: '12500,5' });
  await submit(page, form, BUTTON);
  await bugOnPage(page, 'D-01', {
    symptom: async () => {
      await expect(successOf(form)).toHaveText(SUCCESS);
      expect((await reccesOf(t, prj.id)).map((r) => r.bua)).toEqual(['125005000000']);
    },
    fixed: async () => {
      // D-01: the comma is refused in words and nothing is stored (T5: the one outcome the fix chose, not "either"); the form's
      // action names the field "Built-up area"
      expect(await reccesOf(t, prj.id)).toEqual([]);
      await expectDecimalPointRefusal(form, 'Built-up area');
    },
  });
});

test('T-SITE-096 · E2: a bad area is refused with the field\'s key, not its label', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  const form = await openRecce(page, prj);
  await fill(form, { recceOn: '2026-09-20', bua: 'about 12500' });
  await submit(page, form, BUTTON);
  await bugOnPage(page, 'D-16', {
    symptom: async () => {
      await expectOwnRefusal(form, 'bua: "about 12500" is not a number');
    },
    fixed: async () => {
      await expectOwnRefusal(form, 'Built-up area: type a number, like 12500.5');
    },
  });
  expect(await reccesOf(t, prj.id)).toEqual([]);
});

test('T-SITE-097 · E3: floors 0 or 501, or a 61-character floor, crash the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  const cases: Array<{ typed: Typed; field: string }> = [
    { typed: { recceOn: '2026-09-20', floors: '0' }, field: 'Floors in scope' },
    { typed: { recceOn: '2026-09-20', floors: '501' }, field: 'Floors in scope' },
    { typed: { recceOn: '2026-09-20', floor: padTo('Floor ', 61, 'f') }, field: 'Floor or level' },
  ];
  for (const c of cases) {
    const form = await openRecce(page, prj);
    await fill(form, c.typed);
    await submit(page, form, BUTTON, { crashes: true });
    await bugOnPage(page, 'CF-PRJ-12', {
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        expect(await page.getByText(/This page couldn.t load|^Something went wrong on our side$/i).count()).toBe(0);
        await expectFieldRefused(form, c.field);
      },
    });
    expect(await reccesOf(t, prj.id), JSON.stringify(c.typed)).toEqual([]);
  }
});

test('T-SITE-098 · E3: 500 floors and six-decimal areas are stored exactly', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  const form = await openRecce(page, prj);
  await fill(form, { recceOn: '2026-09-20', floors: '500', carpet: '9800.123456' });
  await submit(page, form, BUTTON);
  await expect(successOf(form)).toHaveText(SUCCESS);
  for (const reloaded of [false, true]) {
    if (reloaded) await page.reload();
    await expect(kvOf(hero(page), 'Carpet area')).toHaveText('9,800.123456');
    await expect(kvOf(hero(page), 'Floor(s)')).toContainText('500 floors');
  }
  const stored = await reccesOf(t, prj.id);
  expect(stored.map((r) => [r.numFloors, r.carpet])).toEqual([[500, '9800123456']]);
  await expectNotThrottled(page);
});

test('T-SITE-099 · E4: a zero-role login can record a survey', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'zero'));
  await wide(page);
  await open(page, recceOf(prj.id));
  const rendered = await zeroRolePage(page, section(page, 'Record a survey'));
  const form = formHaving(page, '#recceOn');
  const drawn = rendered && (await form.count()) > 0;
  if (drawn) {
    await formHydrated(form.getByRole('button', { name: BUTTON, exact: true }));
    await fill(form, { recceOn: '2026-09-21' });
    await submit(page, form, BUTTON);
  }
  await expectApiNotThrottled();
  const res = await asApi(userOf(t, 'zero')).post(`${SITEOPS}/recces`, { projectId: prj.id, recceOn: '2026-09-22' });
  // RPT-B-1 and N-01 both bear on a zero-role write (rule 12): while both are open it is accepted, as today; once either
  // is closed the only thing every fix shares is a 403 FORBIDDEN refusal with nothing written (the wording waits for the fix)
  const refused = async (): Promise<void> => {
    expectForbidden(res);
    if (drawn) await expectFormForbidden(form);
    expect(await reccesOf(t, prj.id)).toEqual([]);
  };
  await bugOnPage(page, ['RPT-B-1', 'N-01'], {
    symptom: async () => {
      if (!zeroWritesToday()) return refused();
      expect(drawn, 'the form is drawn for a role without the permission').toBe(true);
      expect(res.status).toBe(201);
      await expect(successOf(form)).toHaveText(SUCCESS);
      expect((await reccesOf(t, prj.id)).map((r) => r.recceOn)).toEqual(['2026-09-21', '2026-09-22']);
    },
    fixed: refused,
  });
});

test('T-SITE-100 · E7: a double click records one survey', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  const form = await openRecce(page, prj);
  await fill(form, { recceOn: '2026-09-20' });
  await holdActions(page);
  const posts = actionPosts(page);
  await form.getByRole('button', { name: BUTTON, exact: true }).dblclick();
  await expect(form.getByRole('button', { name: 'Recording…', exact: true })).toBeDisabled();
  await expect(form.getByRole('button', { name: BUTTON, exact: true })).toBeEnabled();
  // Both clicks are dispatched by now. The route has no idempotency key, so a second POST would write a second survey: that is
  // the defect this row catches, and it fails here by name.
  expect(posts.count(), 'a double click sent two POSTs and the route has no idempotency key, so a double submit wrote two rows: log it').toBe(1);
  await expect(successOf(form)).toHaveText(SUCCESS);
  expect(await reccesOf(t, prj.id)).toHaveLength(1);
  await page.reload();
  await expect(everySurvey(page).locator('tbody tr')).toHaveCount(1);
});

test('T-SITE-101 · E8: a refused survey keeps what was typed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  const form = await openRecce(page, prj);
  await fill(form, { ...FULL, bua: 'about 12500' });
  await submit(page, form, BUTTON);
  await expect(refusalOf(form)).toBeVisible();
  const typed = await typedValues(form);
  await bugOnPage(page, 'CF-PO-12', {
    symptom: async () => {
      // every field is back to its default: the condition select shows its first choice, the checkbox is unticked
      expect(typed).toEqual(['', '', '', '', '', '', '', '', '', '', 'false']);
    },
    fixed: async () => {
      expect(typed).toEqual(['2026-09-20', 'warm_shell', '2026-10-15', 'about 12500', '9800', '10.5', 'GF + 1', '2', 'Shaft S2 not fire-sealed', 'Existing AHU room usable', 'true']);
    },
  });
  expect(await reccesOf(t, prj.id)).toEqual([]);
});

test('T-SITE-102 · Recce list: empty, pager, and the latest survey only on page 1', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const empty = await makeProject(t, testId, { key: 'e' });
  const full = await makeProject(t, testId, { key: 'f' });
  const engineer = asApi(userOf(t, 'engineer'));
  for (let n = 1; n <= 51; n += 1) await survey(engineer, full.id, isoDate(n, '2026-06-01'), { floorNumber: `Level ${String(n).padStart(2, '0')}` });
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  await open(page, recceOf(empty.id));
  await expect(everySurvey(page).locator('.empty .es-h')).toHaveText('No site survey recorded');
  await expect(hero(page)).toHaveCount(0);

  await open(page, recceOf(full.id));
  // newest first: the 51st is the latest survey
  await expect(hero(page).locator('section.card').first().locator('h2.ct')).toContainText(`Survey — ${isoDate(51, '2026-06-01')}`);
  await expect(everySurvey(page).locator('tbody tr')).toHaveCount(50);
  expect(await simplePager(everySurvey(page))).toBe('Showing 1–50 of 51 surveys');
  await goesTo(page, () => everySurvey(page).locator('.pager a[aria-label="Next page"]').click());
  await expect(hero(page)).toHaveCount(0);
  await expect(everySurvey(page).locator('tbody tr')).toHaveCount(1);
  await expect(everySurvey(page).locator('tbody tr')).toContainText(isoDate(1, '2026-06-01'));
  expect(await simplePager(everySurvey(page))).toBe('Showing 51–51 of 51 surveys');
  await goesTo(page, () => everySurvey(page).locator('.pager a[aria-label="Previous page"]').click());
  // Previous walks back to the first window with a cursor in the address, and `recce/page.tsx:76` shows the latest survey
  // only when there is no cursor, so the first page comes back without it
  await expect(everySurvey(page).locator('tbody tr')).toHaveCount(50);
  expect(await simplePager(everySurvey(page))).toBe('Showing 1–50 of 51 surveys');
  await bugOnPage(page, 'CF-RG-70', {
    symptom: async () => {
      await expect(hero(page)).toHaveCount(0);
    },
    fixed: async () => {
      await expect(hero(page)).toHaveCount(1);
    },
  });
  await expectNotThrottled(page);
});

test('T-SITE-103 · The survey export carries internal codes', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  await survey(asApi(userOf(t, 'engineer')), prj.id, '2026-09-20', { siteCondition: 'warm_shell', floorNumber: 'GF + 1', numFloors: 2, handoverOn: '2026-10-15' });
  // exported by the administrator: exporting needs `export_data` (RPT-C-27), which the engineer does not hold
  const page = await asUser(userOf(t, 'admin'));
  await wide(page);
  await open(page, recceOf(prj.id));
  const link = everySurvey(page).getByRole('link', { name: 'Export', exact: true });
  const file = await captureDownload(page, async () => link.click());
  expect(file.suggestedName).toBe(`site-surveys-${exportNameToken(prj.code)}-${todayIST()}.csv`);
  const { header, records } = csvRecords(file.bytes.toString('utf8'));
  expect(header).toEqual(['Surveyed on', 'Floor', 'Floors', 'Condition', 'Handover on', 'Status']);
  expect(records).toHaveLength(1);
  const row = records[0] ?? {};
  expect([row['Surveyed on'], row['Floor'], row['Floors'], row['Handover on']]).toEqual(['2026-09-20', 'GF + 1', '2', '2026-10-15']);
  await bugOnPage(page, 'O-15', {
    symptom: async () => {
      expect([row['Condition'], row['Status']]).toEqual(['warm_shell', 'draft']);
    },
    fixed: async () => {
      expect([row['Condition'], row['Status']]).toEqual(['Warm shell', 'Draft']);
    },
  });
});

test('T-SITE-105 · E5: the survey form with the API down', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const dead = await asUser(userOf(t, 'engineer'), 'web', { dead: true });
  await dead.goto(recceOf(prj.id));
  await expectUnreachable(dead);
  const page = await asUser(userOf(t, 'engineer'));
  await wide(page);
  const form = await openRecce(page, prj);
  await rerouteActionsToDead(page, 'web');
  await fill(form, FULL);
  await submit(page, form, BUTTON);
  await expectOwnRefusal(form, 'The API is not reachable. Nothing was saved.');
  await expect(form).toBeVisible();
  expect(await reccesOf(t, prj.id)).toEqual([]);
});
