import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { freshTenant } from '../support/tenants';
import { bug, isOpen } from '../support/known-bugs';
import { holdActions } from '../stock/_helpers';
import { expectPageRefused } from '../vendors/_helpers';
import {
  D1,
  DAYS,
  DBP,
  actionPosts,
  addDeliverableApi,
  answered,
  asApi,
  bareButton,
  cellsOf,
  deliverableAt,
  deliverableRow,
  deliverableRowsOf,
  deliverablesPath,
  expectConfirmation,
  expectContractRefusal,
  expectCrashPage,
  expectNotThrottled,
  expectServerRefusal,
  expectStateApi,
  expectStateRefusal,
  expectUnreachableState,
  field,
  formIn,
  h1,
  idsIn,
  listDeliverables,
  makeProject,
  open,
  padTo,
  pagerOf,
  pathOf,
  press,
  principalId,
  reviewDeliverableApi,
  reviewRows,
  roleReadBug,
  rowsOf,
  sectionOf,
  setModules,
  submitDeliverableApi,
  successOf,
  userOf,
  type Refused,
  doubleClickOrdered,
} from './_helpers-a';

/**
 * T-DB-053 to 083: the Design tab, its deliverables and their reviews (`design/page.tsx`, `forms.tsx`, `actions.ts`).
 * The zero-role and API-only rows (T-DB-061, 066, 073, 075) are in `a-design-build.api.spec.ts`.
 *
 * Plan deviation: the list is read through its rows' cell text (`Deliverable`, `Revision`, `Included`, `State`, `Due`);
 * the page prints a one-line pager `All <n> deliverables`, which the plan writes as "1–n of n" (see the helpers' header).
 */

const NOT_SAVED = 'Nothing was saved.';
const ISSUE = 'Issue for review';
const RECORD = 'Record it';
const ADD = 'Add it';

interface DeliverableFields {
  name: string;
  stage: string;
  dueDate: string;
  includedRevisionsLimit: string;
  notes: string;
}

async function newForm(page: Page): Promise<Locator> {
  return formIn(sectionOf(page, 'Add a deliverable'), ADD);
}

async function fillNew(form: Locator, v: Partial<DeliverableFields>): Promise<void> {
  for (const [name, value] of Object.entries(v)) await field(form, name).fill(value);
}

const addButton = (form: Locator): Locator => form.getByRole('button', { name: ADD, exact: true });

/** The deliverables table's row of a deliverable, by its name. */
function rowOf(page: Page, name: string): Locator {
  return rowsOf(sectionOf(page, 'Deliverables')).filter({ has: page.locator('td:first-child', { hasText: name }) });
}

/** The cells of a deliverable's row: `[Deliverable, Revision, Included, State, Due, action]`. */
async function cellsOfRow(page: Page, name: string): Promise<string[]> {
  return cellsOf(rowOf(page, name));
}

/** The state pill of a row: the fourth cell (the Included cell can carry a "Past it" pill of its own). */
function statePill(page: Page, name: string): Locator {
  return rowOf(page, name).locator('td:nth-child(4) .pill');
}

/** A row's review form, hydrated. */
async function reviewForm(page: Page, name: string): Promise<Locator> {
  return formIn(rowOf(page, name), RECORD);
}

async function issueButton(page: Page, name: string): Promise<Locator> {
  return bareButton(rowOf(page, name), ISSUE);
}

async function decide(form: Locator, decision: 'approved' | 'revision_requested' | 'rejected', feedback?: string): Promise<void> {
  await field(form, 'decision').selectOption(decision);
  if (feedback !== undefined) await field(form, 'feedback').fill(feedback);
}

const recordButton = (form: Locator): Locator => form.getByRole('button', { name: RECORD, exact: true });

/** The page-level "past the included revision count" notice. */
const pastNotice = (page: Page): Locator => page.locator('main .notice.refused strong');

test('T-DB-053 · Design with no deliverables', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));

  await expect(h1(page)).toHaveText('Design');
  await expect(page.locator('main header.pgh nav.pgh-c li a')).toHaveText([p1.code, 'Design']);
  await expect(sectionOf(page, 'Deliverables — 0')).toHaveCount(1);
  await expect(sectionOf(page, 'Deliverables — 0').locator('.empty b.es-h')).toHaveText('Nothing issued yet');
  await expect(sectionOf(page, 'Add a deliverable').getByRole('button', { name: ADD, exact: true })).toHaveCount(1);
  await expect(page.locator('main .notice.warn strong.t')).toHaveText('There is no fee field on a revision');
  expect(await listDeliverables(admin, p1.id)).toEqual([]);
  expect(await deliverableRowsOf(tenant, p1.id)).toEqual([]);
});

test('T-DB-054 · Design for roles holding design_build, and for zero-role', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await addDeliverableApi(admin, p1.id, D1);
  await addDeliverableApi(admin, p1.id, { name: 'Reception 3D view', stage: 'Concept', dueDate: DAYS.dueLater });
  // roles holding `design_build`; sales no longer does (N-06, migration 0124)
  for (const role of ['designer', 'engineer'] as const) {
    const page = await as(role);
    await open(page, pathOf(p1.id, 'design'));
    await expect(h1(page), role).toHaveText('Design');
    await expect(rowsOf(sectionOf(page, 'Deliverables')), role).toHaveCount(2);
    await expect(rowOf(page, D1.name), role).toHaveCount(1);
  }
  const zero = await as('zero');
  await open(zero, pathOf(p1.id, 'design'));
  const res = await asApi(userOf(tenant, 'zero')).get<{ items?: unknown[]; code?: string }>(deliverablesPath(p1.id));
  await expectNotThrottled(zero);
  await roleReadBug(
    async () => {
      await expect(h1(zero)).toHaveText('Design');
      await expect(rowsOf(sectionOf(zero, 'Deliverables'))).toHaveCount(2);
      await expect(addButton(await newForm(zero))).toHaveCount(1);
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(2);
    },
    async () => {
      // the wording of the refusal waits for the fix; every fix shares the status and the code, and no table
      await expectPageRefused(zero, 'zero-role on Design', [D1.name]);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
    },
  );
});

test('T-DB-055 · Add a deliverable with a revision limit', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const form = await newForm(page);
  await fillNew(form, { name: D1.name, stage: D1.stage, dueDate: D1.dueDate, includedRevisionsLimit: '2', notes: D1.notes });
  await press(page, addButton(form));
  await expect(successOf(form)).toHaveText('Ground floor layout – GFC added, with 2 revisions included.');

  const check = async (): Promise<void> => {
    await expect(sectionOf(page, 'Deliverables — 1')).toHaveCount(1);
    const cells = await cellsOfRow(page, D1.name);
    expect(cells[0]).toBe('Ground floor layout – GFC · GFC');
    expect(cells[3]).toBe('Draft');
    // a never-issued draft: J-13 (open) draws it as one issued; its fix draws none (T-DB-057)
    if (!isOpen('J-13')) {
      expect(cells[1]).toBe('v1.0 (0 issued)');
      expect(cells[2]).toBe('0 of 2');
    }
    expect(cells[4]).toBe(DAYS.due);
    expect(cells[5]).toBe(ISSUE);
  };
  await check();
  const rows = await deliverableRowsOf(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(await deliverableRow(tenant, String(rows[0]?.['id']))).toMatchObject({
    name: D1.name,
    stage: 'GFC',
    status: 'draft',
    included_revisions_limit: 2,
    version_label: 'v1.0',
    due_date: DAYS.due,
    notes: D1.notes,
    created_by: await principalId(tenant, userOf(tenant, 'admin')),
  });
  // a draft's revision count is what J-13 reads as "1 issued" (T-DB-057); its fix may store the draft's count otherwise
  if (isOpen('J-13')) expect((await deliverableRow(tenant, String(rows[0]?.['id'])))['revision_count']).toBe(1);
  await page.reload();
  await check();
});

test('T-DB-056 · Add a deliverable with no limit', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const form = await newForm(page);
  await fillNew(form, { name: '3D view – reception' });
  await press(page, addButton(form));
  await expect(successOf(form)).toHaveText('3D view – reception added. No revision limit is set, so nothing will be flagged as extra.');
  const check = async (): Promise<void> => {
    const cells = await cellsOfRow(page, '3D view – reception');
    expect(cells[2]).toBe('No limit agreed');
  };
  await check();
  const rows = await deliverableRowsOf(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ name: '3D view – reception', included_revisions_limit: null });
  await page.reload();
  await check();
});

test('T-DB-057 · A draft deliverable already reads "1 issued"', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const cells = await cellsOfRow(page, D1.name);
  expect(cells[3], 'nothing has been issued: the deliverable is a draft').toBe('Draft');
  expect((await deliverableRow(tenant, d1))['status']).toBe('draft');
  await expectNotThrottled(page);
  await bug('J-13', {
    symptom: async () => {
      expect(cells[1]).toBe('v1.0 (1 issued)');
      expect(cells[2]).toBe('1 of 2');
    },
    fixed: async () => {
      expect(cells[1]).toBe('v1.0 (0 issued)');
      expect(cells[2]).toBe('0 of 2');
    },
  });
});

test('T-DB-058 · E1 Add a deliverable: no name', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const form = await newForm(page);
  const posts = actionPosts(page);
  await fillNew(form, { stage: 'GFC' });
  await addButton(form).click();
  expect(await field(form, 'name').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
  await expect(form.locator('.notice')).toHaveCount(0);
  expect(posts.count(), 'no request was sent').toBe(0);
  expect(await deliverableRowsOf(tenant, p1.id)).toEqual([]);
});

test('T-DB-059 · E2 Add a deliverable: 1e3 revisions, and an impossible date', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000); // plan conventions §5: a crash row gets 30 s (these run in 3 to 11 s)
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const form = await newForm(page);
  await fillNew(form, { name: D1.name, includedRevisionsLimit: '1e3' });
  await press(page, addButton(form));
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    // `parseWholeNumber('1e3')` throws out of the action
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toHaveCount(0);
      await expect(form.locator('.notice.bad strong.t')).toHaveText('An included-revision count is a whole number.');
      await expect(form.locator('.notice.bad p')).toHaveText(NOT_SAVED);
    },
  });
  const res = await asApi(userOf(tenant, 'admin')).post<Refused>(deliverablesPath(p1.id), { name: D1.name, dueDate: '2026-02-30' });
  await expectContractRefusal(res, 'Invalid ISO date', 'dueDate');
  expect(await deliverableRowsOf(tenant, p1.id)).toEqual([]);
});

test('T-DB-060 · E3 Add a deliverable: revisions 0 or 100, or a name over 200 characters', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000); // plan conventions §5: a crash row gets 30 s (these run in 3 to 11 s)
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  for (const typed of [{ includedRevisionsLimit: '0' }, { includedRevisionsLimit: '100' }, { name: padTo('Ground floor layout – GFC, ', 201) }]) {
    await open(page, pathOf(p1.id, 'design'));
    const form = await newForm(page);
    await fillNew(form, { name: D1.name, ...typed });
    await press(page, addButton(form));
    await expectNotThrottled(page);
    await bug('CF-PRJ-12', {
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toHaveCount(0);
        await expect(form.getByRole('alert')).toBeVisible();
        await expect(form.locator('.notice.bad p')).toContainText(NOT_SAVED);
      },
    });
    expect(await deliverableRowsOf(tenant, p1.id), JSON.stringify(typed)).toEqual([]);
  }
});

test('T-DB-062 · E7 Add a deliverable: a double click adds one', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const form = await newForm(page);
  await fillNew(form, { name: D1.name, includedRevisionsLimit: '2' });
  const { sent } = await doubleClickOrdered(page, addButton(form), async () => {
    await expect(rowOf(page, D1.name).first()).toBeVisible();
  });
  const rows = await deliverableRowsOf(tenant, p1.id);
  // a deliverable is an insert with no key: a double submit that writes twice fails here
  expect(rows, `${String(sent)} POST(s) were sent; a double click must add one deliverable, not ${String(rows.length)} copies of "${D1.name}"`).toHaveLength(1);
  await expect(form.locator('.notice')).toHaveCount(1);
  await expect(successOf(form)).toHaveText('Ground floor layout – GFC added, with 2 revisions included.');
  await page.reload();
  await expect(rowsOf(sectionOf(page, 'Deliverables'))).toHaveCount(1);
});

test('T-DB-063 · E8 Add a deliverable: a refusal wipes the form', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin']);
  const admin = asApi(userOf(tenant, 'admin'));
  const p1 = await makeProject(tenant, 'T-DB-063');
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, pathOf(p1.id, 'design'));
  const form = await newForm(page);
  // the module is switched off after the page loaded, so the POST answers 404 (no such route)
  await setModules(admin, false, ['design_deliverables']);
  await fillNew(form, { name: D1.name, notes: D1.notes });
  await press(page, addButton(form));
  await expectServerRefusal(form, 'no such route', 'NOT_FOUND');
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      await expect(field(form, 'name')).toHaveValue('');
      await expect(field(form, 'notes')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(form, 'name')).toHaveValue(D1.name);
      await expect(field(form, 'notes')).toHaveValue(D1.notes);
    },
  });
  await setModules(admin, true, ['design_deliverables']);
  expect(await deliverableRowsOf(tenant, p1.id)).toEqual([]);
});

test('T-DB-064 · Issue for review', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const button = await issueButton(page, D1.name);
  await press(page, button);

  const check = async (): Promise<void> => {
    const cells = await cellsOfRow(page, D1.name);
    expect(cells[3]).toBe('Out for review');
    await expect(rowOf(page, D1.name).getByRole('button', { name: ISSUE, exact: true })).toHaveCount(0);
    await expect(rowOf(page, D1.name).locator('label')).toHaveText(['Decision', 'What was said']);
    await expect(rowOf(page, D1.name).getByRole('button', { name: RECORD, exact: true })).toHaveCount(1);
  };
  await expect(statePill(page, D1.name)).toHaveText('Out for review');
  await check();
  expect((await deliverableRow(tenant, d1))['status']).toBe('submitted');
  await page.reload();
  await check();

  // Client actions lists it under "Waiting on the client"
  await open(page, pathOf(p1.id, 'client-actions'));
  const waiting = sectionOf(page, 'Waiting on the client — 1');
  await expect(waiting).toHaveCount(1);
  const line = rowsOf(waiting).filter({ hasText: D1.name });
  await expect(line).toHaveCount(1);
  await expect(line.locator('td[data-label="Kind"] .pill')).toHaveText('Design');
  // nothing on it is overdue: its due date is days away, so no "past" pill joins the Kind pill
  await expect(line.locator('.pill')).toHaveCount(1);
});

test('T-DB-065 · E6 Issue for review from a stale tab: the refusal is silent', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'draft');
  const b = await as('admin');
  await open(b, pathOf(p1.id, 'design'));
  const button = await issueButton(b, D1.name);
  // A issues it
  await submitDeliverableApi(admin, d1);
  await press(b, button);
  await expectNotThrottled(b);
  // the same call made afresh through the API (the stale tab's own POST answer is never drawn): refused, in words
  const second = await admin.post<Refused>(`${DBP}/deliverables/${d1}/submit`, {});
  await expectStateApi(second, 'That deliverable is already out for review.');
  expect((await deliverableRow(tenant, d1))['status']).toBe('submitted');
  await bug('CF-PRJ-08', {
    symptom: async () => {
      await expect(statePill(b, D1.name)).toHaveText('Out for review');
      await expect(rowOf(b, D1.name).getByRole('alert')).toHaveCount(0);
      await expect(b.locator('main').getByText('already out for review')).toHaveCount(0);
    },
    fixed: async () => {
      // said in the page: the deliverable has moved on, so its row no longer draws the control that was pressed
      await expect(b.locator('main').getByRole('alert')).toContainText('That deliverable is already out for review.');
    },
  });
});

test('T-DB-067 · E7 Issue for review: a double click posts twice', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'draft');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  await issueButton(page, D1.name);
  // the button itself, whatever it says: while pending it reads "Issuing…"
  const button = rowOf(page, D1.name).locator('form.row-action button[type="submit"]');
  const posts = actionPosts(page);
  // every action POST is held for 1.5 s, so the second click lands before the first answer: the pending state is what is read
  await holdActions(page, 1_500);
  await button.click();
  await expect.poll(() => posts.count()).toBe(1);
  const enabledWhilePending = await button.isEnabled();
  await button.click({ force: true });
  await expect(statePill(page, D1.name)).toHaveText('Out for review');
  await expectNotThrottled(page);
  expect((await deliverableRow(tenant, d1))['status']).toBe('submitted');
  await bug('CF-PRJ-08', {
    symptom: async () => {
      expect(enabledWhilePending, 'the button has no pending state').toBe(true);
      expect(posts.count()).toBe(2);
    },
    fixed: async () => {
      expect(enabledWhilePending, 'the button is disabled while pending').toBe(false);
      expect(posts.count()).toBe(1);
    },
  });
});

test('T-DB-068 · Record the review: approved freezes the deliverable', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'submitted');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const form = await reviewForm(page, D1.name);
  await decide(form, 'approved', "Client OK'd at the 28 Sep meeting");
  await press(page, recordButton(form));

  const check = async (): Promise<void> => {
    const cells = await cellsOfRow(page, D1.name);
    expect(cells[3]).toBe('Approved');
    expect(cells[5]).toBe('Frozen');
    // who is credited for the decision is J-13's subject (T-DB-071)
    expect(cells[0]).toMatch(/^Ground floor layout – GFC · GFC Last: Approved/);
  };
  await expect(statePill(page, D1.name)).toHaveText('Approved');
  await check();
  await expectConfirmation(page, 'Approved, and frozen.');
  const adminId = await principalId(tenant, userOf(tenant, 'admin'));
  expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'approved', approved_by: adminId, revision_count: 1 });
  expect((await deliverableRow(tenant, d1))['approved_at']).not.toBeNull();
  expect(await reviewRows(tenant, d1)).toMatchObject([{ decision: 'approved', feedback: "Client OK'd at the 28 Sep meeting", version_label: 'v1.0' }]);
  await page.reload();
  await check();
});

// The counts below are read after the deliverable was issued, which is the plan's pass text. J-13 describes only the never-issued
// draft ("0 issued"); if its fix also renumbers the issued revisions, the values pinned here (v2.0 (2 issued), 2 of 2, 3 of 2)
// move with it and this row is the place to update.
test('T-DB-069 · Record the review: asking for revisions past the limit', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'submitted');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  let form = await reviewForm(page, D1.name);
  await decide(form, 'revision_requested', 'Move the pantry wall 600 mm');
  await press(page, recordButton(form));
  await expect(statePill(page, D1.name)).toHaveText('Revision asked for');
  await expectConfirmation(page, 'Recorded. This is revision 2.');
  let cells = await cellsOfRow(page, D1.name);
  expect(cells[1]).toBe('v2.0 (2 issued)');
  expect(cells[2]).toBe('2 of 2');
  await expect(pastNotice(page)).toHaveCount(0);

  await press(page, await issueButton(page, D1.name));
  await expect(statePill(page, D1.name)).toHaveText('Out for review');
  form = await reviewForm(page, D1.name);
  await decide(form, 'revision_requested', 'Pantry wall to be moved 900 mm instead');
  await press(page, recordButton(form));
  await expect(statePill(page, D1.name)).toHaveText('Revision asked for');
  await expectConfirmation(page, 'Recorded. This is revision 3, which is past what the fee includes — raise a change order if it is to be billed.');

  const check = async (): Promise<void> => {
    cells = await cellsOfRow(page, D1.name);
    expect(cells[1]).toBe('v3.0 (3 issued)');
    expect(cells[2]).toBe('3 of 2 Past it');
    await expect(rowOf(page, D1.name).locator('.pill.warn', { hasText: 'Past it' })).toHaveCount(1);
    await expect(pastNotice(page)).toHaveText('1 deliverable past the included revision count.');
  };
  await check();
  expect(await deliverableRow(tenant, d1)).toMatchObject({ revision_count: 3, version_label: 'v3.0', beyond_included_revisions: true, status: 'revision_requested' });
  expect(await reviewRows(tenant, d1)).toMatchObject([
    { decision: 'revision_requested', version_label: 'v1.0', feedback: 'Move the pantry wall 600 mm' },
    { decision: 'revision_requested', version_label: 'v2.0', feedback: 'Pantry wall to be moved 900 mm instead' },
  ]);
  await page.reload();
  await check();
});

test('T-DB-070 · Record the review: rejected, then issued again', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'submitted');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const form = await reviewForm(page, D1.name);
  await decide(form, 'rejected', 'Not what we discussed');
  await press(page, recordButton(form));
  await expect(statePill(page, D1.name)).toHaveText('Rejected');
  await expect(rowOf(page, D1.name).getByRole('button', { name: ISSUE, exact: true })).toHaveCount(1);
  await expectConfirmation(page, 'Recorded as rejected.');
  expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'rejected', revision_count: 1 });

  await press(page, await issueButton(page, D1.name));
  await expect(statePill(page, D1.name)).toHaveText('Out for review');
  expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'submitted', revision_count: 1 });
  expect(await reviewRows(tenant, d1)).toMatchObject([{ decision: 'rejected' }]);
  await page.reload();
  await expect(statePill(page, D1.name)).toHaveText('Out for review');
});

test('T-DB-071 · A client decision recorded by staff on the Design tab is credited to the internal reviewer', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'submitted');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const form = await reviewForm(page, D1.name);
  // there is no portal surface for it (J-08), so staff record the client's answer
  await decide(form, 'approved', 'Client approved by phone');
  await press(page, recordButton(form));
  await expect(statePill(page, D1.name)).toHaveText('Approved');
  const cells = await cellsOfRow(page, D1.name);
  const reviews = await reviewRows(tenant, d1);
  await expectNotThrottled(page);
  await bug('J-13', {
    symptom: async () => {
      expect(cells[0]).toContain('Last: Approved by the internal reviewer');
      expect(reviews).toMatchObject([{ reviewer_kind: 'internal' }]);
    },
    fixed: async () => {
      // attributable to the client (the plan's "e.g." wording is not pinned)
      expect(cells[0]).not.toContain('by the internal reviewer');
      expect(cells[0]).toMatch(/client/i);
      expect(reviews[0]?.['reviewer_kind']).not.toBe('internal');
    },
  });
});

test('T-DB-072 · The review\'s Decision opens on "Approved"', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await deliverableAt(admin, p1.id, 'submitted');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const form = await reviewForm(page, D1.name);
  const selected = await field(form, 'decision').evaluate((el) => (el as HTMLSelectElement).selectedOptions[0]?.textContent ?? '');
  const value = await field(form, 'decision').inputValue();
  await expectNotThrottled(page);
  await bug('CF-PRJ-23', {
    symptom: async () => {
      expect([value, selected]).toEqual(['approved', 'Approved']);
    },
    fixed: async () => {
      expect([value, selected]).toEqual(['', 'Choose…']);
    },
  });
});

test('T-DB-074 · E3 Record the review: feedback over 4,000 characters crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000); // plan conventions §5: a crash row gets 30 s (these run in 3 to 11 s)
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'submitted');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const form = await reviewForm(page, D1.name);
  await decide(form, 'approved', padTo('Client feedback: ', 4001));
  await press(page, recordButton(form));
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toHaveCount(0);
      await expect(form.getByRole('alert')).toBeVisible();
      await expect(form.locator('.notice.bad p')).toContainText(NOT_SAVED);
    },
  });
  expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'submitted' });
  expect(await reviewRows(tenant, d1)).toEqual([]);
});

/** D1 out for review in B's tab, approved by A (through the API) before B acts. */
async function approvedBehindB(
  as: (role: 'admin') => Promise<Page>,
  admin: ReturnType<typeof asApi>,
  projectId: string,
): Promise<{ b: Page; d1: string; form: Locator }> {
  const d1 = await deliverableAt(admin, projectId, 'submitted');
  const b = await as('admin');
  await open(b, pathOf(projectId, 'design'));
  const form = await reviewForm(b, D1.name);
  await reviewDeliverableApi(admin, d1, 'approved', 'Client OK');
  return { b, d1, form };
}

test('T-DB-076 · E6 Record the review from a stale tab', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const { b, d1, form } = await approvedBehindB(as, admin, p1.id);
  await decide(form, 'revision_requested', 'Move the pantry wall');
  await press(b, recordButton(form));
  await expectStateRefusal(form, 'That deliverable is already approved. Issue a revision before reviewing it again.');
  await expect(form.locator('.notice.bad p')).toHaveText(NOT_SAVED);
  expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'approved', revision_count: 1 });
  expect(await reviewRows(tenant, d1)).toMatchObject([{ decision: 'approved', feedback: 'Client OK' }]);
});

test('T-DB-077 · E7 Record the review: a double click moves the revision count once', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'submitted');
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  const form = await reviewForm(page, D1.name);
  await decide(form, 'revision_requested', 'Move the pantry wall 600 mm');
  // a second POST, if the browser sends one, is held until the first answer is drawn
  const { sent } = await doubleClickOrdered(page, recordButton(form), async () => {
    await expect(statePill(page, D1.name)).toHaveText('Revision asked for');
  });
  // the second POST's answer (a refusal, or a second review) must not be drawn as an alert either
  await expect(page.locator('main').getByRole('alert')).toHaveCount(0);
  await expectConfirmation(page, 'Recorded. This is revision 2.');
  const row = await deliverableRow(tenant, d1);
  const reviews = await reviewRows(tenant, d1);
  expect(
    { revisionCount: row['revision_count'], reviews: reviews.length },
    `${String(sent)} POST(s) were sent; one decision must move the count once, to 2, and write one review`,
  ).toEqual({ revisionCount: 2, reviews: 1 });
});

test('T-DB-078 · E8 Record the review: a refusal wipes the typed feedback', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const { b, form } = await approvedBehindB(as, admin, p1.id);
  await decide(form, 'revision_requested', 'Move the pantry wall 600 mm');
  await press(b, recordButton(form));
  await expectStateRefusal(form, 'That deliverable is already approved. Issue a revision before reviewing it again.');
  await expectNotThrottled(b);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      await expect(field(form, 'feedback')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(form, 'feedback')).toHaveValue('Move the pantry wall 600 mm');
    },
  });
});

test('T-DB-079 · Duplicate element ids across the review forms', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await deliverableAt(admin, p1.id, 'submitted', D1);
  await deliverableAt(admin, p1.id, 'submitted', { name: 'Reception 3D view', stage: 'Concept', dueDate: DAYS.dueLater });
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  await reviewForm(page, D1.name);
  const second = await reviewForm(page, 'Reception 3D view');
  await second.locator('label', { hasText: 'What was said' }).click();
  await expectNotThrottled(page);
  await bug('CF-PRJ-28', {
    symptom: async () => {
      await expect(field(rowOf(page, D1.name), 'feedback')).toBeFocused();
      const ids = await idsIn(sectionOf(page, 'Deliverables'));
      expect(ids.filter((id) => id === 'feedback')).toHaveLength(2);
      expect(ids.filter((id) => id === 'decision')).toHaveLength(2);
    },
    fixed: async () => {
      await expect(field(second, 'feedback')).toBeFocused();
      // no id repeats across the per-row forms
      const ids = await idsIn(sectionOf(page, 'Deliverables'));
      expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    },
  });
});

test('T-DB-080 · Adding a deliverable on a handed-over project is accepted', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const ph = await makeProject(tenant, testId, { state: 'handed_over' });
  const page = await as('admin');
  await open(page, pathOf(ph.id, 'design'));
  await expect(page.locator('main .notice.info .t')).toHaveText(`Read-only · handed over on ${String(ph.handedOverOn)}`);
  await expectNotThrottled(page);
  await bug('CF-PRJ-09', {
    symptom: async () => {
      const form = await newForm(page);
      await fillNew(form, { name: 'As-built drawings' });
      await press(page, addButton(form));
      await answered(page, form);
      await expect(successOf(form)).toHaveText('As-built drawings added. No revision limit is set, so nothing will be flagged as extra.');
      expect(await deliverableRowsOf(tenant, ph.id)).toMatchObject([{ name: 'As-built drawings' }]);
      await page.reload();
      await expect(rowOf(page, 'As-built drawings')).toHaveCount(1);
    },
    fixed: async () => {
      // CF-PRJ-09 (T8): a project no longer worked draws no write form: the banner, no "Add a deliverable", no "Add it"; the
      // server still holds the rule, in the banner's words, and nothing is stored
      await expect(sectionOf(page, 'Add a deliverable')).toHaveCount(0);
      await expect(page.getByRole('button', { name: ADD, exact: true })).toHaveCount(0);
      // the empty state says what is there, not what to add
      await expect(page.locator('main').getByText('No deliverable was issued, and none can be issued now.', { exact: true })).toHaveCount(1);
      const res = await asApi(userOf(tenant, 'admin')).post<{ message: string }>(deliverablesPath(ph.id), { name: 'As-built drawings' });
      expect(res.status).toBe(409);
      expect(res.body.message).toBe(`${ph.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`);
      expect(await deliverableRowsOf(tenant, ph.id)).toEqual([]);
    },
  });
});

test('T-DB-081 · L1 Deliverables: empty', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  await expect(h1(page)).toHaveText('Design');
  const list = sectionOf(page, 'Deliverables — 0');
  await expect(list).toHaveCount(1);
  await expect(list.locator('.empty b.es-h')).toHaveText('Nothing issued yet');
  await expect(list.locator('.pager')).toHaveCount(0);
  await expect(list.locator('table')).toHaveCount(0);
});

test('T-DB-082 · L6 Deliverables: a new one lands in due-date order, undated last', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await addDeliverableApi(admin, p1.id, D1);
  await addDeliverableApi(admin, p1.id, { name: 'Electrical layout' });
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'design'));
  await expect(rowsOf(sectionOf(page, 'Deliverables')).locator('td:first-child')).toHaveText(['Ground floor layout – GFC · GFC', 'Electrical layout']);
  const form = await newForm(page);
  await fillNew(form, { name: 'Ceiling plan', dueDate: DAYS.dueEarlier });
  await press(page, addButton(form));
  await expect(sectionOf(page, 'Deliverables — 3')).toHaveCount(1);
  const check = async (): Promise<void> => {
    await expect(rowsOf(sectionOf(page, 'Deliverables')).locator('td:first-child')).toHaveText(['Ceiling plan', 'Ground floor layout – GFC · GFC', 'Electrical layout']);
    await expect(pagerOf(sectionOf(page, 'Deliverables — 3'))).toHaveText('All 3 deliverables');
  };
  await check();
  await page.reload();
  await check();
});

test('T-DB-083 · L7 Deliverables: an unreachable API is not "Nothing issued yet"', async ({ tenant, asUser, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(pathOf(p1.id, 'design'));
  await expectUnreachableState(page);
  await expect(page.getByText('Nothing issued yet')).toHaveCount(0);
  await expect(page.getByRole('button', { name: ADD, exact: true })).toHaveCount(0);
});
