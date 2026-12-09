import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import { expectPageRefused } from '../vendors/_helpers';
import {
  BRIEF_V1,
  DAYS,
  DBP,
  actionPosts,
  doubleClickOrdered,
  answered,
  asApi,
  briefAt,
  briefRows,
  briefPath,
  acknowledgeBrief,
  expectStateApi,
  expectStateRefusal,
  type Refused,
  expectAckStamp,
  expectConfirmation,
  expectCrashPage,
  expectNotThrottled,
  expectOwnRefusal,
  expectServerRefusal,
  field,
  formIn,
  h1,
  istDayOf,
  listBriefs,
  makeProject,
  open,
  padTo,
  pathOf,
  press,
  principalId,
  putBrief,
  roleReadBug,
  setBriefStatus,
  sectionOf,
  successOf,
  userOf,
} from './_helpers-a';

/**
 * T-DB-008 to 028: the Brief tab, its save form and its status form (`brief/page.tsx`, `forms.tsx`, `actions.ts`).
 * The room and statement forms are in `a-brief-parts.spec.ts`; the rows that are API only are in `a-design-build.api.spec.ts`.
 */

interface BriefFields {
  engagementType: string;
  approvalAuthority: string;
  scopeSummary: string;
  budgetMin: string;
  budgetMax: string;
  targetStartDate: string;
  targetCompletionDate: string;
}

const FIRST: BriefFields = {
  engagementType: 'Turnkey design and build',
  approvalAuthority: 'Mr. Anand Rao, Director – Admin',
  scopeSummary: 'Ground-floor reception, 40-seat open office, two cabins and a pantry',
  budgetMin: '25,00,000',
  budgetMax: '32,00,000',
  targetStartDate: DAYS.start,
  targetCompletionDate: DAYS.finish,
};

const NOT_SAVED = 'Nothing was saved.';
const INVALID = 'Some of the submitted values are not valid.';

async function fillBrief(form: Locator, v: Partial<BriefFields>): Promise<void> {
  for (const [name, value] of Object.entries(v)) await field(form, name).fill(value);
}

/** The brief form: "Save the brief" on a draft or none, "Save as the next version" on a frozen one. */
async function briefForm(page: Page, label = 'Save the brief'): Promise<Locator> {
  return formIn(page.locator('main'), label);
}

/**
 * The brief form of the "Change the brief" section, located without its label. On an issued brief RPT-D-27's other half
 * (versions on issue) would freeze it and relabel the button "Save as the next version" (`forms.tsx`: `frozen ? ... : 'Save the
 * brief'`), so a lookup by label would not survive that fix; the section and its one form do.
 */
async function changeForm(page: Page): Promise<Locator> {
  const form = sectionOf(page, 'Change the brief').locator('form');
  await expect(form).toHaveCount(1);
  await formHydrated(submitOf(form));
  return form;
}

const submitOf = (form: Locator): Locator => form.locator('button[type="submit"]');

/**
 * The version's scope paragraph: the `<p>` straight after its facts list. The section also draws the issue form's hint (a draft)
 * and the frozen notice's lines (an issued one), each a `<p>` of its own, so a bare `locator('p')` names more than the scope.
 */
const scopeOf = (version: Locator): Locator => version.locator('dl.kv + p');

/** The status form (Record it) in the Version section. */
async function recordForm(page: Page, version = 1): Promise<Locator> {
  return formIn(sectionOf(page, `Version ${String(version)}`), 'Record it');
}

/** The key-value list of the current version, as `{ label: text }`. */
async function currentFacts(page: Page): Promise<Record<string, string>> {
  const dl = page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: /^Version \d+$/ }) }).locator('dl.kv').first();
  const entries = await dl.evaluate((el) => {
    const out: Array<[string, string]> = [];
    for (const dt of Array.from(el.querySelectorAll(':scope > dt'))) {
      out.push([(dt.textContent ?? '').trim(), ((dt.nextElementSibling as HTMLElement | null)?.textContent ?? '').replace(/\s+/g, ' ').trim()]);
    }
    return out;
  });
  return Object.fromEntries(entries);
}

/** What the draft rows say, so "unchanged" can be compared with the same read after. */
async function rowsNow(tenant: Parameters<typeof briefRows>[0], projectId: string): Promise<unknown[]> {
  return briefRows(tenant, projectId);
}

test('T-DB-008 · Brief with no brief yet', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));

  await expect(h1(page)).toHaveText('Brief');
  await expect(page.locator('main header.pgh nav.pgh-c li a')).toHaveText([p1.code, 'Design']);
  const empty = sectionOf(page, 'No brief yet');
  await expect(empty).toHaveCount(1);
  await expect(empty.locator('.empty b.es-h')).toHaveText('Nothing has been written down');
  await expect(empty.getByRole('button', { name: 'Save the brief', exact: true })).toHaveCount(1);
  await expect(page.locator('main section.card h2.ct')).toHaveText(['No brief yet']);
  expect(await listBriefs(admin, p1.id)).toEqual([]);
  expect(await briefRows(tenant, p1.id)).toEqual([]);
});

test('T-DB-009 · An issued brief renders its version, budget and dates', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await briefAt(admin, p1.id, 'issued');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));

  const version = sectionOf(page, 'Version 1');
  await expect(version).toHaveCount(1);
  await expect(version.locator('.pill')).toHaveText('issued');
  expect(await currentFacts(page)).toEqual({
    State: 'issued',
    Engagement: BRIEF_V1.engagementType,
    Budget: '₹25,00,000.00 to ₹32,00,000.00',
    Target: `${DAYS.start} to ${DAYS.finish}`,
    'Who signs off': BRIEF_V1.approvalAuthority,
  });
  await expect(scopeOf(version)).toHaveText(BRIEF_V1.scopeSummary);
  // the form to change the brief is there; RPT-D-27's other half may relabel its button, so it is counted without its label
  await expect(submitOf(sectionOf(page, 'Change the brief').locator('form'))).toHaveCount(1);
  await expectNotThrottled(page);
  await bug('RPT-D-27', {
    // the Record form of an issued brief offers a staff click as the client's acknowledgement, and opens on it; the room and
    // statement forms are drawn on an issued brief (RPT-D-27's other half, versions on issue, would freeze it and hide them)
    symptom: async () => {
      await expect(sectionOf(page, 'Rooms').getByRole('button', { name: 'Save this room', exact: true })).toHaveCount(1);
      await expect(sectionOf(page, 'What was agreed around the edges').getByRole('button', { name: 'Add it', exact: true })).toHaveCount(1);
      const record = await recordForm(page);
      await expect(field(record, 'status')).toHaveValue('acknowledged');
      await expect(field(record, 'status').locator('option:checked')).toHaveText('The client has acknowledged it');
    },
    // either fix the plan names (a client path, or captured evidence) leaves this control's shape open; what a staff click on it
    // may do is asserted once, in T-DB-023 (and with a double click in T-DB-027)
    fixed: async () => {
      await expect(version).toHaveCount(1);
      // an issued version is frozen (RPT-D-27): no room form, no statement form, no Record form on it, and it says so
      await expect(version.locator('.notice strong')).toHaveText('This version has been issued to the client, so it is frozen.');
      await expect(sectionOf(page, 'Rooms').getByRole('button', { name: 'Save this room', exact: true })).toHaveCount(0);
      await expect(sectionOf(page, 'What was agreed around the edges').getByRole('button', { name: 'Add it', exact: true })).toHaveCount(0);
      await expect(version.getByRole('button', { name: 'Record it', exact: true })).toHaveCount(0);
      await expect(page.locator('main [name="status"]')).toHaveCount(0);
    },
  });
});

test('T-DB-010 · Brief for every role holding design_build, and for zero-role', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await briefAt(admin, p1.id, 'draft');
  // roles holding `design_build`; sales no longer does (N-06, migration 0124)
  for (const role of ['designer', 'engineer', 'site'] as const) {
    const page = await as(role);
    await open(page, pathOf(p1.id, 'brief'));
    await expect(h1(page), role).toHaveText('Brief');
    await expect(sectionOf(page, 'Version 1'), role).toHaveCount(1);
    await expect(page.getByText('Turnkey design and build').first(), role).toBeVisible();
    // the tab is in their menu: the role holds `design_build`
    await expect(page.locator('nav[aria-label="Main"] a[href$="/brief"]'), role).toHaveCount(1);
  }

  const zero = await as('zero');
  await open(zero, pathOf(p1.id, 'brief'));
  const zeroApi = asApi(userOf(tenant, 'zero'));
  const res = await zeroApi.get<{ items?: unknown[]; code?: string }>(briefPath(p1.id));
  await expectNotThrottled(zero);
  // N-01: no menu entry for a login holding no module (this half holds), but the page and its API answer
  await expect(zero.locator('nav[aria-label="Main"] a[href$="/brief"]')).toHaveCount(0);
  await roleReadBug(
    async () => {
      await expect(h1(zero)).toHaveText('Brief');
      await expect(sectionOf(zero, 'Version 1')).toHaveCount(1);
      await expect(zero.getByRole('button', { name: 'Save the brief', exact: true })).toHaveCount(1);
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
    },
    async () => {
      // the wording of the refusal waits for the fix; every fix shares the status and the code, and no brief on the page
      await expectPageRefused(zero, 'zero-role on Brief', ['Turnkey design and build']);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
    },
  );
});

test('T-DB-011 · Save the first brief', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await briefForm(page);
  await fillBrief(form, FIRST);
  await press(page, form.getByRole('button', { name: 'Save the brief', exact: true }));

  const check = async (): Promise<void> => {
    await expect(sectionOf(page, 'Version 1')).toHaveCount(1);
    await expect(sectionOf(page, 'Version 1').locator('.pill')).toHaveText('draft');
    expect(await currentFacts(page)).toMatchObject({ Budget: '₹25,00,000.00 to ₹32,00,000.00', Target: `${DAYS.start} to ${DAYS.finish}` });
  };
  await check();
  await expectConfirmation(page, 'Saved as version 1.');
  const rows = await briefRows(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    version: 1,
    status: 'draft',
    engagement_type: FIRST.engagementType,
    approval_authority: FIRST.approvalAuthority,
    scope_summary: FIRST.scopeSummary,
    budget_min_paise: '250000000',
    budget_max_paise: '320000000',
    target_start_date: DAYS.start,
    target_completion_date: DAYS.finish,
    created_by: await principalId(tenant, userOf(tenant, 'admin')),
  });
  expect((await listBriefs(admin, p1.id)).map((b) => b.version)).toEqual([1]);
  await page.reload();
  await check();
});

test('T-DB-012 · Saving a draft brief edits it in place; an empty budget stays null', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await briefForm(page);
  await fillBrief(form, { budgetMin: '', budgetMax: '', scopeSummary: 'Ground-floor reception and open office only' });
  await press(page, form.getByRole('button', { name: 'Save the brief', exact: true }));
  await expect(successOf(form)).toHaveText('Saved as version 1.');

  const check = async (): Promise<void> => {
    expect((await currentFacts(page))['Budget']).toBe('Not discussed');
    await expect(scopeOf(sectionOf(page, 'Version 1'))).toHaveText('Ground-floor reception and open office only');
  };
  await check();
  const rows = await briefRows(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ version: 1, status: 'draft', budget_min_paise: null, budget_max_paise: null, scope_summary: 'Ground-floor reception and open office only' });
  expect(String(rows[0]?.['id'])).toBe(v1.id);
  await page.reload();
  await check();
});

test('T-DB-013 · E2 Save the brief: a budget that is not an amount', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await briefAt(admin, p1.id, 'draft');
  const before = await rowsNow(tenant, p1.id);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await briefForm(page);
  const posts = actionPosts(page);
  await field(form, 'budgetMin').fill('25 lakh');
  await press(page, form.getByRole('button', { name: 'Save the brief', exact: true }));
  // the parser's own sentence, naming the field as the screen labels it (CF-RG-102)
  await expectOwnRefusal(form, 'Budget from: "25 lakh" is not a number. Type the amount in figures, for example 2,50,000.00');
  await expect(form.locator('.notice.bad p')).toHaveText(NOT_SAVED);
  expect(posts.count(), 'the refusal is the action\'s own: it reached the API with nothing').toBe(1);
  expect(await rowsNow(tenant, p1.id)).toEqual(before);
  await page.reload();
  expect((await currentFacts(page))['Budget']).toBe('₹25,00,000.00 to ₹32,00,000.00');
});

test('T-DB-014 · E3 Save the brief: a maximum below the minimum, or completion before start', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await briefAt(admin, p1.id, 'draft');
  const before = await rowsNow(tenant, p1.id);
  const page = await as('admin');

  const attempt = async (typed: Partial<BriefFields>): Promise<Locator> => {
    await open(page, pathOf(p1.id, 'brief'));
    const form = await briefForm(page);
    await fillBrief(form, typed);
    await press(page, form.getByRole('button', { name: 'Save the brief', exact: true }));
    await answered(page, form);
    return form;
  };
  const budget = await attempt({ budgetMin: '32,00,000', budgetMax: '25,00,000' });
  await expectNotThrottled(page);
  await bug('CF-PRJ-18', {
    symptom: async () => {
      await expectServerRefusal(budget, INVALID, 'VALIDATION_FAILED');
      await expect(budget.locator('.notice.bad p')).toHaveText(NOT_SAVED);
    },
    fixed: async () => {
      await expect(budget.getByRole('alert')).toContainText('Budget to is below Budget from');
    },
  });
  expect(await rowsNow(tenant, p1.id)).toEqual(before);

  const dates = await attempt({ targetStartDate: DAYS.finish, targetCompletionDate: DAYS.start });
  await expectNotThrottled(page);
  await bug('CF-PRJ-18', {
    symptom: async () => {
      await expectServerRefusal(dates, INVALID, 'VALIDATION_FAILED');
      await expect(dates.locator('.notice.bad p')).toHaveText(NOT_SAVED);
    },
    fixed: async () => {
      await expect(dates.getByRole('alert')).toContainText('Target completion is before target start');
    },
  });
  expect(await rowsNow(tenant, p1.id)).toEqual(before);
});

test('T-DB-015 · E3 Save the brief: text over the contract\'s limits crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000); // plan conventions §5: a crash row gets 30 s (these run in 3 to 11 s)
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await briefAt(admin, p1.id, 'draft');
  const before = await rowsNow(tenant, p1.id);
  const page = await as('admin');

  const long = { engagementType: padTo('Turnkey design and build, ', 61), scopeSummary: padTo('Scope: ', 8001) };
  for (const [name, value] of Object.entries(long)) {
    await open(page, pathOf(p1.id, 'brief'));
    const form = await briefForm(page);
    await field(form, name).fill(value);
    await press(page, form.getByRole('button', { name: 'Save the brief', exact: true }));
    await expectNotThrottled(page);
    await bug('CF-PRJ-12', {
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toHaveCount(0);
        await expect(form.getByRole('alert')).toBeVisible();
        await expect(form.locator('.notice.bad p')).toContainText(NOT_SAVED);
        // CF-PRJ-13 (a refusal resets the form) is T-DB-020's subject
        if (!isOpen('CF-PRJ-13')) await expect(field(form, name)).toHaveValue(value);
      },
    });
    expect(await rowsNow(tenant, p1.id), `${name} over its limit wrote nothing`).toEqual(before);
  }
});

/** A brief at version 1 with two pages open on it, B loaded before A acts. */
async function twoTabs(as: (role: 'admin') => Promise<Page>, projectId: string): Promise<{ b: Page; formB: Locator }> {
  const b = await as('admin');
  await open(b, pathOf(projectId, 'brief'));
  const formB = await changeForm(b);
  return { b, formB };
}

test('T-DB-017 · E6 Save the brief from a stale tab after the client acknowledged it', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'issued');
  const { b, formB } = await twoTabs(as, p1.id);
  // A acknowledges it (the stale tab is B's): RPT-D-27 decides how, see `acknowledgeBrief`
  await acknowledgeBrief(tenant, p1.id, v1.id);
  const v1Acknowledged = (await briefRows(tenant, p1.id))[0];
  expect(v1Acknowledged).toMatchObject({ version: 1, status: 'acknowledged' });
  expect(v1Acknowledged?.['acknowledged_at']).not.toBeNull();

  await fillBrief(formB, { budgetMax: '35,00,000' });
  // the button is found without its label: RPT-D-27's other half (versions on issue) may relabel it
  await press(b, submitOf(formB));
  await expect(successOf(formB)).toHaveText('Saved as version 2.');
  await expect(sectionOf(b, 'Version 2')).toHaveCount(1);
  await expect(sectionOf(b, 'Earlier versions — 1')).toHaveCount(1);

  const rows = await briefRows(tenant, p1.id);
  expect(rows).toHaveLength(2);
  expect(rows[0], 'version 1 is frozen with its acknowledged values intact').toEqual({ ...v1Acknowledged, status: 'superseded' });
  expect(rows[1]).toMatchObject({ version: 2, status: 'draft', budget_min_paise: '250000000', budget_max_paise: '350000000', acknowledged_at: null });
  await b.reload();
  await expect(sectionOf(b, 'Version 2')).toHaveCount(1);
});

test('T-DB-018 · E6 Two tabs editing a draft brief: the last write wins silently', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await briefAt(admin, p1.id, 'draft');
  const { b, formB } = await twoTabs(as, p1.id);
  // A changes the scope and saves
  const scopeA = 'Ground-floor reception, 40-seat open office, two cabins';
  await putBrief(admin, p1.id, { ...BRIEF_V1, scopeSummary: scopeA });
  expect((await briefRows(tenant, p1.id))[0]).toMatchObject({ scope_summary: scopeA });
  // B, stale, changes the engagement and saves
  await fillBrief(formB, { engagementType: 'Design only' });
  await press(b, submitOf(formB));
  await answered(b, formB);
  await expectNotThrottled(b);
  await bug('CF-RG-86', {
    // `client-brief.ts:216-238`: the UPDATE of a draft carries no version predicate, and the form posts every field it drew
    symptom: async () => {
      await expect(successOf(formB)).toHaveText('Saved as version 1.');
      const rows = await briefRows(tenant, p1.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ engagement_type: 'Design only', scope_summary: BRIEF_V1.scopeSummary });
    },
    fixed: async () => {
      await expect(formB.getByRole('alert')).toBeVisible();
      const rows = await briefRows(tenant, p1.id);
      expect(rows[0]).toMatchObject({ engagement_type: BRIEF_V1.engagementType, scope_summary: scopeA });
    },
  });
});

test('T-DB-019 · E7 Save the brief: a double click makes one version', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await briefForm(page);
  await fillBrief(form, FIRST);
  // a second POST, if the browser sends one, is held until the first answer is drawn and the first write is read
  const { sent } = await doubleClickOrdered(page, form.getByRole('button', { name: 'Save the brief', exact: true }), async () => {
    await expect(sectionOf(page, 'Version 1')).toHaveCount(1);
    expect(await briefRows(tenant, p1.id)).toHaveLength(1);
  });
  // one POST creates the version; a second, if the browser sent one, finds a draft and edits it in place
  expect([1, 2]).toContain(sent);
  const rows = await briefRows(tenant, p1.id);
  expect(rows, 'exactly one brief row').toHaveLength(1);
  expect(rows[0]).toMatchObject({ version: 1, status: 'draft', budget_max_paise: '320000000' });
  // the exact settled outcome of the second POST: it rewrote the draft in place (its stamp moved); with one POST nothing did
  expect(await db.value(`SELECT updated_at > created_at FROM projects.client_briefs WHERE tenant_id = $1 AND id = $2`, [tenant.id, String(rows[0]?.['id'])])).toBe(sent === 2);
  // the one confirmation (CF-RG-23: a first brief's form moves to another section, so it is never drawn)
  await expectConfirmation(page, 'Saved as version 1.');
  await page.reload();
  await expect(sectionOf(page, 'Version 1')).toHaveCount(1);
  await expect(page.locator('main section.card h2.ct', { hasText: /^Version \d+$/ })).toHaveCount(1);
});

test('T-DB-020 · E8 Save the brief: a refusal wipes an 8,000-character scope', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await briefForm(page);
  const long = padTo('Scope: ', 8000);
  await field(form, 'scopeSummary').fill(long);
  await field(form, 'budgetMin').fill('abc');
  await press(page, form.getByRole('button', { name: 'Save the brief', exact: true }));
  await expectOwnRefusal(form, 'Budget from: "abc" is not a number. Type the amount in figures, for example 2,50,000.00');
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    // React resets an uncontrolled field after the action settles: it goes back to the server's value
    symptom: async () => {
      await expect(field(form, 'scopeSummary')).toHaveValue(BRIEF_V1.scopeSummary);
    },
    fixed: async () => {
      await expect(field(form, 'scopeSummary')).toHaveValue(long);
      await expect(field(form, 'budgetMin')).toHaveValue('abc');
    },
  });
  expect((await briefRows(tenant, p1.id))[0]).toMatchObject({ scope_summary: BRIEF_V1.scopeSummary });
});

test('T-DB-021 · An issued brief is edited in place, with no new version', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'issued');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await changeForm(page);
  const scope = 'Ground-floor reception only';
  await field(form, 'scopeSummary').fill(scope);
  // the button is found without its label: this fix (versions on issue) would relabel it, and its fixed branch must be reachable
  await press(page, submitOf(form));
  await answered(page, form);
  await expectNotThrottled(page);
  await bug('RPT-D-27', {
    symptom: async () => {
      await expect(successOf(form)).toHaveText('Saved as version 1.');
      const rows = await briefRows(tenant, p1.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ version: 1, status: 'issued', scope_summary: scope });
      await page.reload();
      await expect(scopeOf(sectionOf(page, 'Version 1'))).toHaveText(scope);
    },
    fixed: async () => {
      await expect(successOf(form)).toHaveText('Saved as version 2.');
      const rows = await briefRows(tenant, p1.id);
      expect(rows).toHaveLength(2);
      // what the client was sent keeps what it said and is superseded; the save is the next version, a draft (RPT-D-27)
      expect(rows[0]).toMatchObject({ id: v1.id, version: 1, status: 'superseded', scope_summary: BRIEF_V1.scopeSummary });
      expect(rows[1]).toMatchObject({ version: 2, status: 'draft', scope_summary: scope });
      await page.reload();
      await expect(scopeOf(sectionOf(page, 'Version 2'))).toHaveText(scope);
      await expect(sectionOf(page, 'Version 2').locator('.pill')).toHaveText('draft');
      await expect(sectionOf(page, 'Earlier versions — 1').locator('tbody tr td').nth(1)).toHaveText('superseded');
    },
  });
});

test('T-DB-022 · Record the brief as issued', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  const form = await recordForm(page);
  // the form only issues (a hidden `status=issued`): there is no choice to make, so the button is all there is (RPT-D-27)
  await expect(field(form, 'status')).toHaveAttribute('type', 'hidden');
  await press(page, form.getByRole('button', { name: 'Record it', exact: true }));
  // an issued version draws no issue form: its answer is said where the shell says an answer whose form has gone
  await expect(page.locator('main > .stack .notice')).toHaveText('Recorded as issued.');
  await expect(sectionOf(page, 'Version 1').locator('.pill')).toHaveText('issued');
  expect((await briefRows(tenant, p1.id))[0]).toMatchObject({ version: 1, status: 'issued', acknowledged_at: null, acknowledged_by: null });
  await page.reload();
  await expect(sectionOf(page, 'Version 1').locator('.pill')).toHaveText('issued');
});

/**
 * RPT-D-27's fixed side of the acknowledge control. The plan allows two fixes: the acknowledgement "comes from the client
 * (portal)", or it "carries captured evidence". After either, a STATUS-ONLY staff click must not acknowledge the brief, whatever
 * the form looks like: it is not drawn at all; or it is blocked by the browser (it now asks for more, so nothing is sent); or
 * the server refuses it and the form says so. Every outcome ends with the row still `issued` and both acknowledgement
 * columns null. The evidence path itself (a form that takes evidence) is not exercised: its fields are not specified, and
 * accepting an acknowledgement here because the form asked for "more" would accept a defaulted sham as evidence.
 *
 * The control is found by what it does (a form in \`main\` whose status select offers "acknowledged"), not by its label or its
 * section. \`how\` is the click, or a double click (T-DB-027).
 */
async function expectNoBareStaffAcknowledgement(page: Page, tenant: Parameters<typeof briefRows>[0], projectId: string, how: 'click' | 'dblclick' = 'click'): Promise<void> {
  const form = page.locator('main form').filter({ has: page.locator('[name="status"] option[value="acknowledged"]') });
  const drawn = await form.count();
  expect(drawn, 'at most one form offers the staff acknowledgement').toBeLessThanOrEqual(1);
  if (drawn === 1) {
    const submit = form.locator('button[type="submit"]');
    await formHydrated(submit);
    await field(form, 'status').selectOption('acknowledged');
    const posts = actionPosts(page);
    if (await form.evaluate((f) => (f as HTMLFormElement).checkValidity())) {
      // it would be sent: the server refuses, and the form says so (not a crash, not silence)
      if (how === 'dblclick') {
        await doubleClickOrdered(page, submit, async () => {
          await expect(form.getByRole('alert')).toBeVisible();
        });
      } else {
        await press(page, submit);
        await expect(form.getByRole('alert')).toBeVisible();
      }
      await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toHaveCount(0);
    } else {
      // the browser blocks it: nothing is sent
      if (how === 'dblclick') await submit.dblclick();
      else await submit.click();
      expect(posts.count(), 'a blocked form sends no request').toBe(0);
    }
  }
  const row = (await briefRows(tenant, projectId))[0];
  expect(row).toMatchObject({ version: 1, status: 'issued', acknowledged_at: null, acknowledged_by: null });
}

test('T-DB-023 · Recording the acknowledgement freezes the version, and staff sign for the client', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const adminId = await principalId(tenant, userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'issued');
  expect(v1.acknowledgedAt).toBeNull();
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  await expect(sectionOf(page, 'Version 1')).toHaveCount(1);
  await expectNotThrottled(page);
  await bug('RPT-D-27', {
    // `client-brief.ts:346`: the acknowledgement is a staff click that stores the staff member's id
    symptom: async () => {
      const form = await recordForm(page);
      await field(form, 'status').selectOption('acknowledged');
      await press(page, form.getByRole('button', { name: 'Record it', exact: true }));
      const version = sectionOf(page, 'Version 1');
      await expect(version.locator('.pill')).toHaveText('acknowledged');
      await expect(version.locator('.notice strong')).toHaveText('The client has acknowledged this version, so it is frozen.');
      await expect(version.locator('.notice')).toContainText('Saving a change below creates version 2 as a copy of this one');
      await expect(page.getByRole('button', { name: 'Save this room', exact: true })).toHaveCount(0);
      await expect(sectionOf(page, 'What was agreed around the edges').getByRole('button', { name: 'Add it', exact: true })).toHaveCount(0);
      await expect(sectionOf(page, 'Change the brief').getByRole('button', { name: 'Save as the next version', exact: true })).toHaveCount(1);
      await expectConfirmation(page, 'Recorded. This version is frozen — a change to the scope now creates the next one.');
      const row = (await briefRows(tenant, p1.id))[0];
      expect(row).toMatchObject({ version: 1, status: 'acknowledged', acknowledged_by: adminId });
      expect(row?.['acknowledged_at']).not.toBeNull();
      const wire = (await listBriefs(admin, p1.id))[0]?.acknowledgedAt;
      expect(wire).toBeDefined();
      await expectAckStamp(version.locator('dd .muted'), String(wire), await istDayOf('client_briefs', v1.id, tenant), 'Acknowledged ');
    },
    fixed: async () => {
      await expectNoBareStaffAcknowledgement(page, tenant, p1.id);
      // a staff member's acknowledgement is refused by the server, and nothing is stored
      const staffTry = await admin.post<{ code?: string; message?: string }>(`${DBP}/brief/${v1.id}/status`, { status: 'acknowledged' });
      expect(staffTry.status).toBe(403);
      expect(staffTry.body).toMatchObject({ code: 'FORBIDDEN', message: 'Only the client acknowledges a brief, from their portal.' });
      expect((await briefRows(tenant, p1.id))[0]).toMatchObject({ version: 1, status: 'issued', acknowledged_at: null, acknowledged_by: null });
      // and the frozen state the acknowledgement brings, once the client has given it from their portal
      await acknowledgeBrief(tenant, p1.id, v1.id);
      await page.reload();
      const version = sectionOf(page, 'Version 1');
      await expect(version.locator('.pill')).toHaveText('acknowledged');
      await expect(version.locator('.notice strong')).toHaveText('The client has acknowledged this version, so it is frozen.');
      await expect(page.getByRole('button', { name: 'Save this room', exact: true })).toHaveCount(0);
      await expect(sectionOf(page, 'What was agreed around the edges').getByRole('button', { name: 'Add it', exact: true })).toHaveCount(0);
      await expect(sectionOf(page, 'Change the brief').getByRole('button', { name: 'Save as the next version', exact: true })).toHaveCount(1);
      const row = (await briefRows(tenant, p1.id))[0];
      expect(row).toMatchObject({ version: 1, status: 'acknowledged' });
      expect(row?.['acknowledged_at']).not.toBeNull();
    },
  });
});

test('T-DB-026 · E6 Record from a stale tab, and on a superseded version', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const p2 = await makeProject(tenant, testId, { suffix: 'b' });
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  await expect(sectionOf(page, 'Version 1')).toHaveCount(1);
  // B's stale Record form: only a draft draws it (an issued version is frozen, RPT-D-27), so B's tab opens on a draft
  const form = await recordForm(page);
  // A issues it and the client acknowledges it from their portal (the stale tab is B's)
  await setBriefStatus(admin, v1.id, 'issued');
  await acknowledgeBrief(tenant, p1.id, v1.id);
  const acknowledged = (await briefRows(tenant, p1.id))[0];
  expect(acknowledged).toMatchObject({ version: 1, status: 'acknowledged' });
  await press(page, form.getByRole('button', { name: 'Record it', exact: true }));
  await expectStateRefusal(form, 'The client has already acknowledged this version. Save a change to create the next one.');
  await expect(form.locator('.notice.bad p')).toHaveText(NOT_SAVED);
  expect((await briefRows(tenant, p1.id))[0]).toEqual(acknowledged);

  // P2: v1 superseded by v2
  const p2v1 = await briefAt(admin, p2.id, 'issued');
  await acknowledgeBrief(tenant, p2.id, p2v1.id);
  await putBrief(admin, p2.id, { ...BRIEF_V1, scopeSummary: 'Ground-floor reception only' });
  const p2rows = await briefRows(tenant, p2.id);
  expect(p2rows.map((r) => [r['version'], r['status']])).toEqual([[1, 'superseded'], [2, 'draft']]);
  const res = await admin.post<Refused>(`${DBP}/brief/${p2v1.id}/status`, { status: 'issued' });
  await expectStateApi(res, 'That version has been superseded. Work on the current one.');
  expect(await briefRows(tenant, p2.id)).toEqual(p2rows);
});

test('T-DB-027 · E7 Record: a double click acknowledges once', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await briefAt(admin, p1.id, 'issued');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  await expect(sectionOf(page, 'Version 1')).toHaveCount(1);
  await expectNotThrottled(page);
  await bug('RPT-D-27', {
    // the staff click is the acknowledgement today; once the client acknowledges, a bare staff click no longer does
    symptom: async () => {
      const form = await recordForm(page);
      await field(form, 'status').selectOption('acknowledged');
      // a second POST, if the browser sends one, is held until the first answer has been drawn and its row read
      const { sent, first } = await doubleClickOrdered(page, form.getByRole('button', { name: 'Record it', exact: true }), async () => {
        await expect(sectionOf(page, 'Version 1').locator('.pill')).toHaveText('acknowledged');
        return (await briefRows(tenant, p1.id))[0];
      });
      // the second POST finds the version acknowledged and is refused by the server; its answer lands in a form that is gone
      expect([1, 2]).toContain(sent);
      const rows = await briefRows(tenant, p1.id);
      expect(rows).toHaveLength(1);
      expect(rows[0], 'the stamp and the acknowledger are those of the first POST').toEqual(first);
      expect(rows[0]).toMatchObject({ version: 1, status: 'acknowledged' });
      await expect(page.locator('main').getByRole('alert')).toHaveCount(0);
      await expectConfirmation(page, 'Recorded. This version is frozen — a change to the scope now creates the next one.');
      await page.reload();
      await expect(sectionOf(page, 'Version 1').locator('.pill')).toHaveText('acknowledged');
    },
    fixed: async () => {
      await expectNoBareStaffAcknowledgement(page, tenant, p1.id, 'dblclick');
    },
  });
});

test('T-DB-028 · Flow: brief, issue, acknowledge, next version keeps the history', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'brief'));
  let form = await briefForm(page);
  await fillBrief(form, FIRST);
  await press(page, form.getByRole('button', { name: 'Save the brief', exact: true }));
  await expect(sectionOf(page, 'Version 1')).toHaveCount(1);

  // two rooms and one exclusion
  for (const room of [{ roomName: 'Boardroom', areaSqft: '450' }, { roomName: 'Pantry', areaSqft: '120' }]) {
    const roomForm = await formIn(sectionOf(page, 'Rooms'), 'Save this room');
    await field(roomForm, 'roomName').fill(room.roomName);
    await field(roomForm, 'areaSqft').fill(room.areaSqft);
    await press(page, roomForm.getByRole('button', { name: 'Save this room', exact: true }));
    await expect(sectionOf(page, 'Rooms').locator('tbody tr').filter({ hasText: room.roomName })).toHaveCount(1);
  }
  const statementForm = await formIn(sectionOf(page, 'What was agreed around the edges'), 'Add it');
  await field(statementForm, 'kind').selectOption('exclusion');
  await field(statementForm, 'body').fill('Loose furniture is outside scope');
  await press(page, statementForm.getByRole('button', { name: 'Add it', exact: true }));
  await expect(sectionOf(page, 'What was agreed around the edges').locator('li')).toHaveText(['Loose furniture is outside scope']);

  // issued, then acknowledged
  const record = await recordForm(page);
  await press(page, record.getByRole('button', { name: 'Record it', exact: true }));
  await expect(sectionOf(page, 'Version 1').locator('.pill')).toHaveText('issued');
  const issued = (await briefRows(tenant, p1.id))[0];
  // acknowledged by the client from their portal (see `acknowledgeBrief`); the page then shows the frozen version
  await acknowledgeBrief(tenant, p1.id, String(issued?.['id']));
  await page.reload();
  await expect(sectionOf(page, 'Version 1').locator('.pill')).toHaveText('acknowledged');
  const v1 = (await briefRows(tenant, p1.id))[0];
  const v1Rooms = await db.many(`SELECT room_name, area_sqft FROM projects.brief_rooms WHERE tenant_id = $1 AND brief_id = $2 ORDER BY room_name`, [tenant.id, String(v1?.['id'])]);

  // the next version
  form = await briefForm(page, 'Save as the next version');
  await fillBrief(form, { budgetMax: '35,00,000' });
  await press(page, form.getByRole('button', { name: 'Save as the next version', exact: true }));
  // the same form now reads "Save the brief": version 2 is a draft
  await expect(successOf(await briefForm(page))).toHaveText('Saved as version 2.');

  const check = async (): Promise<void> => {
    const version = sectionOf(page, 'Version 2');
    await expect(version.locator('.pill')).toHaveText('draft');
    await expect(sectionOf(page, 'Rooms').locator('tbody tr')).toHaveCount(2);
    await expect(sectionOf(page, 'What was agreed around the edges').locator('li')).toHaveText(['Loose furniture is outside scope']);
    const earlier = sectionOf(page, 'Earlier versions — 1');
    await expect(earlier).toHaveCount(1);
    const cells = earlier.locator('tbody tr td');
    await expect(cells.nth(0)).toHaveText('1');
    await expect(cells.nth(1)).toHaveText('superseded');
    await expect(cells.nth(3)).toHaveText('2');
    await expect(earlier.locator('.pager .count')).toHaveText('All 1 version');
    await expect(earlier.locator('p.hint')).toContainText('Kept, not deleted.');
    await expectAckStamp(cells.nth(2), String((await listBriefs(asApi(userOf(tenant, 'admin')), p1.id)).find((b) => b.version === 1)?.acknowledgedAt), await istDayOf('client_briefs', String(v1?.['id']), tenant));
  };
  await check();
  const rows = await briefRows(tenant, p1.id);
  expect(rows).toHaveLength(2);
  expect(rows[0], 'version 1 is superseded, with its acknowledged stamp kept').toEqual({ ...v1, status: 'superseded' });
  expect(rows[1]).toMatchObject({ version: 2, status: 'draft', budget_max_paise: '350000000', budget_min_paise: '250000000' });
  const v2Id = String(rows[1]?.['id']);
  expect(await db.many(`SELECT room_name, area_sqft FROM projects.brief_rooms WHERE tenant_id = $1 AND brief_id = $2 ORDER BY room_name`, [tenant.id, v2Id])).toEqual(v1Rooms);
  expect(await db.many(`SELECT kind, body FROM projects.brief_statements WHERE tenant_id = $1 AND brief_id = $2`, [tenant.id, v2Id])).toEqual([{ kind: 'exclusion', body: 'Loose furniture is outside scope' }]);
  expect(await db.many(`SELECT room_name, area_sqft FROM projects.brief_rooms WHERE tenant_id = $1 AND brief_id = $2 ORDER BY room_name`, [tenant.id, String(v1?.['id'])])).toEqual(v1Rooms);
  await page.reload();
  await check();
});
