import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { freshTenant } from '../support/tenants';
import { bug } from '../support/known-bugs';
import { expectPageRefused } from '../vendors/_helpers';
import {
  DAYS,
  DBP,
  S1,
  actionPosts,
  addSelectionApi,
  answered,
  asApi,
  cellsOf,
  decideSelectionApi,
  expectConfirmation,
  expectCrashPage,
  expectNotThrottled,
  expectOwnRefusal,
  expectServerRefusal,
  expectStateApi,
  expectUnreachableState,
  field,
  formIn,
  h1,
  idsIn,
  type Refused,
  listSelections,
  makeProject,
  open,
  padTo,
  pagerOf,
  pathOf,
  press,
  principalId,
  roleReadBug,
  rowsOf,
  sectionOf,
  selectionRow,
  selectionRowsOf,
  selectionsPath,
  setModules,
  successOf,
  userOf,
  doubleClickOrdered,
} from './_helpers-a';

/**
 * T-DB-084 to 106: the Selections tab and a selection's client decision (`selections/page.tsx`, `forms.tsx`, `actions.ts`).
 * Alternatives are in `a-alternatives.spec.ts`; the zero-role rows (T-DB-093, 102) are in `a-design-build.api.spec.ts`.
 *
 * Plan deviation: the page prints a one-line pager `All <n> selections` where the plan writes "1–n of n".
 */

const NOT_SAVED = 'Nothing was saved.';
const PROPOSE = 'Propose it';
const RECORD = 'Record';

interface SelectionFields {
  roomLabel: string;
  itemName: string;
  modelSku: string;
  finish: string;
  unitPrice: string;
  quantity: string;
  leadTimeWeeks: string;
  decisionDeadline: string;
}

/** The plan's first item, typed the way the form takes it. */
const TYPED: SelectionFields = {
  roomLabel: 'Open office',
  itemName: 'Task chair, mesh back',
  modelSku: 'Featherlite Optima',
  finish: 'Black mesh',
  unitPrice: '18,750',
  quantity: '14',
  leadTimeWeeks: '14',
  decisionDeadline: DAYS.deadline,
};

async function proposeForm(page: Page): Promise<Locator> {
  return formIn(sectionOf(page, 'Propose an item'), PROPOSE);
}

async function fillItem(form: Locator, v: Partial<SelectionFields>): Promise<void> {
  for (const [name, value] of Object.entries(v)) await field(form, name).fill(value);
}

const proposeButton = (form: Locator): Locator => form.getByRole('button', { name: PROPOSE, exact: true });

/** A selection's row in the "Selections" table, by its item name. */
function rowOf(page: Page, item: string): Locator {
  return rowsOf(sectionOf(page, 'Selections')).filter({ has: page.locator('td:nth-child(2)', { hasText: item }) });
}

/** A selection's decide form (a proposed or refused item), hydrated. */
async function decideForm(page: Page, item: string): Promise<Locator> {
  return formIn(rowOf(page, item), RECORD);
}

const recordButton = (form: Locator): Locator => form.getByRole('button', { name: RECORD, exact: true });

async function decide(form: Locator, decision: 'approved' | 'alternative_requested' | 'rejected', why?: string): Promise<void> {
  await field(form, 'decision').selectOption(decision);
  if (why !== undefined) await field(form, 'note').fill(why);
}

test('T-DB-084 · Selections with nothing proposed', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  await expect(h1(page)).toHaveText('Selections');
  await expect(sectionOf(page, 'Selections — 0')).toHaveCount(1);
  await expect(sectionOf(page, 'Selections — 0').locator('.empty b.es-h')).toHaveText('Nothing selected yet');
  await expect(sectionOf(page, 'Propose an item').getByRole('button', { name: PROPOSE, exact: true })).toHaveCount(1);
  await expect(page.locator('main .notice.warn strong.t')).toHaveText('A frozen selection is edited by proposing an alternative, not by typing over it');
  expect(await listSelections(admin, p1.id)).toEqual([]);
  expect(await selectionRowsOf(tenant, p1.id)).toEqual([]);
});

test('T-DB-085 · Selections for roles holding design_build, and for zero-role', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  for (const item of ['Task chair, mesh back', 'Visitor chair', 'Pendant light, brass']) await addSelectionApi(admin, p1.id, { itemName: item, roomLabel: 'Open office' });
  // roles holding `design_build`; sales no longer does (N-06, migration 0124)
  for (const role of ['designer', 'engineer'] as const) {
    const page = await as(role);
    await open(page, pathOf(p1.id, 'selections'));
    await expect(h1(page), role).toHaveText('Selections');
    await expect(rowsOf(sectionOf(page, 'Selections')), role).toHaveCount(3);
  }
  const zero = await as('zero');
  await open(zero, pathOf(p1.id, 'selections'));
  const res = await asApi(userOf(tenant, 'zero')).get<{ items?: unknown[]; code?: string }>(selectionsPath(p1.id));
  await expectNotThrottled(zero);
  await roleReadBug(
    async () => {
      await expect(h1(zero)).toHaveText('Selections');
      await expect(rowsOf(sectionOf(zero, 'Selections'))).toHaveCount(3);
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(3);
    },
    async () => {
      await expectPageRefused(zero, 'zero-role on Selections', ['Task chair, mesh back']);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
    },
  );
});

test('T-DB-086 · Propose a priced item', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await proposeForm(page);
  await fillItem(form, TYPED);
  await press(page, proposeButton(form));
  await expect(successOf(form)).toHaveText('Task chair, mesh back proposed.');

  const check = async (): Promise<void> => {
    await expect(sectionOf(page, 'Selections — 1')).toHaveCount(1);
    const cells = await cellsOf(rowOf(page, 'Task chair, mesh back'));
    expect(cells.slice(0, 5)).toEqual(['Open office', 'Task chair, mesh back Featherlite Optima', '₹18,750.00', '14 weeks', 'Waiting on the client']);
    await expect(rowOf(page, 'Task chair, mesh back').getByRole('button', { name: RECORD, exact: true })).toHaveCount(1);
  };
  await check();
  const rows = await selectionRowsOf(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(await selectionRow(tenant, String(rows[0]?.['id']))).toMatchObject({
    room_label: 'Open office',
    item_name: 'Task chair, mesh back',
    model_sku: 'Featherlite Optima',
    finish: 'Black mesh',
    unit_price_paise: '1875000',
    quantity: 14,
    lead_time_weeks: 14,
    decision_deadline: DAYS.deadline,
    status: 'proposed',
    is_frozen: false,
  });
  await page.reload();
  await check();
});

test('T-DB-087 · Propose an unpriced item: empty is not zero', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await proposeForm(page);
  await fillItem(form, { itemName: 'Reception desk, solid surface' });
  await press(page, proposeButton(form));
  await expect(successOf(form)).toHaveText('Reception desk, solid surface proposed.');
  const check = async (): Promise<void> => {
    expect((await cellsOf(rowOf(page, 'Reception desk, solid surface')))[2]).toBe('—');
  };
  await check();
  const rows = await selectionRowsOf(tenant, p1.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ item_name: 'Reception desk, solid surface', unit_price_paise: null });
  await page.reload();
  await check();
});

test('T-DB-088 · E1 Propose it: no item name', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await proposeForm(page);
  const posts = actionPosts(page);
  await fillItem(form, { roomLabel: 'Open office' });
  await proposeButton(form).click();
  expect(await field(form, 'itemName').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
  await expect(form.locator('.notice')).toHaveCount(0);
  expect(posts.count(), 'no request was sent').toBe(0);
  expect(await selectionRowsOf(tenant, p1.id)).toEqual([]);
});

test('T-DB-089 · E2 Propose it: a price that is not an amount', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await proposeForm(page);
  await fillItem(form, { itemName: 'Task chair, mesh back', unitPrice: '18.750,00' });
  await press(page, proposeButton(form));
  // the parser's own sentence, naming the field as the screen labels it (CF-RG-102)
  await expectOwnRefusal(form, 'Unit price: use a point for decimals');
  await expect(form.locator('.notice.bad p')).toHaveText(NOT_SAVED);
  expect(await selectionRowsOf(tenant, p1.id)).toEqual([]);
});

test('T-DB-090 · E2 Propose it: 1e3 as the quantity crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000); // plan conventions §5: a crash row gets 30 s (these run in 3 to 11 s)
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await proposeForm(page);
  await fillItem(form, { itemName: 'Task chair, mesh back', quantity: '1e3' });
  await press(page, proposeButton(form));
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    // `parseWholeNumber('1e3')` throws out of the action; the `=== null` check after it is dead code
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toHaveCount(0);
      await expect(form.locator('.notice.bad strong.t')).toHaveText('A quantity is a whole number.');
      await expect(form.locator('.notice.bad p')).toHaveText(NOT_SAVED);
    },
  });
  expect(await selectionRowsOf(tenant, p1.id)).toEqual([]);
});

test('T-DB-091 · E3 Propose it: quantity 0 or lead time 300 crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000); // plan conventions §5: a crash row gets 30 s (these run in 3 to 11 s)
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  for (const typed of [{ quantity: '0' }, { leadTimeWeeks: '300' }]) {
    await open(page, pathOf(p1.id, 'selections'));
    const form = await proposeForm(page);
    await fillItem(form, { itemName: 'Task chair, mesh back', ...typed });
    await press(page, proposeButton(form));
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
    expect(await selectionRowsOf(tenant, p1.id), JSON.stringify(typed)).toEqual([]);
  }
});

test('T-DB-092 · E3 Propose it: a negative price gets a message that names nothing', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await proposeForm(page);
  await fillItem(form, { itemName: 'Task chair, mesh back', unitPrice: '-100' });
  await press(page, proposeButton(form));
  await answered(page, form);
  await expectNotThrottled(page);
  await bug('CF-PRJ-18', {
    symptom: async () => {
      await expectServerRefusal(form, 'Some of the submitted values are not valid.', 'VALIDATION_FAILED');
      await expect(form.locator('.notice.bad p')).toHaveText(NOT_SAVED);
    },
    fixed: async () => {
      await expect(form.getByRole('alert')).toContainText('Unit price cannot be negative');
    },
  });
  expect(await selectionRowsOf(tenant, p1.id)).toEqual([]);
});

test('T-DB-094 · E7 Propose it: a double click proposes one', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await proposeForm(page);
  await fillItem(form, TYPED);
  const { sent } = await doubleClickOrdered(page, proposeButton(form), async () => {
    await expect(rowOf(page, 'Task chair, mesh back').first()).toBeVisible();
  });
  const rows = await selectionRowsOf(tenant, p1.id);
  // a selection is an insert with no key: a double submit that writes twice fails here
  expect(rows, `${String(sent)} POST(s) were sent; a double click must propose one item, not ${String(rows.length)} copies`).toHaveLength(1);
  await expect(form.locator('.notice')).toHaveCount(1);
  await expect(successOf(form)).toHaveText('Task chair, mesh back proposed.');
  await page.reload();
  await expect(rowsOf(sectionOf(page, 'Selections'))).toHaveCount(1);
});

test('T-DB-095 · E8 Propose it: a refusal wipes the item', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await proposeForm(page);
  const typed = { ...TYPED, unitPrice: 'abc' };
  await fillItem(form, typed);
  await press(page, proposeButton(form));
  await expectOwnRefusal(form, 'Unit price: "abc" is not a number. Type the amount in figures, for example 2,50,000.00');
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      for (const name of Object.keys(typed)) await expect(field(form, name), name).toHaveValue('');
    },
    fixed: async () => {
      for (const [name, value] of Object.entries(typed)) await expect(field(form, name), name).toHaveValue(value);
    },
  });
  expect(await selectionRowsOf(tenant, p1.id)).toEqual([]);
});

test('T-DB-096 · Proposing an item on a handed-over project is accepted', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const ph = await makeProject(tenant, testId, { state: 'handed_over' });
  const page = await as('admin');
  await open(page, pathOf(ph.id, 'selections'));
  await expect(page.locator('main .notice.info p')).toContainText(`Nothing else on ${ph.code} can be raised or changed`);
  await bug('CF-PRJ-09', {
    symptom: async () => {
      // the presses live here: once the defect is closed no form is drawn to press
      const form = await proposeForm(page);
      await fillItem(form, { itemName: 'Clickflow bench' });
      await press(page, proposeButton(form));
      await answered(page, form);
      await expectNotThrottled(page);
      await expect(successOf(form)).toHaveText('Clickflow bench proposed.');
      await expect(rowOf(page, 'Clickflow bench')).toHaveCount(1);
      expect(await selectionRowsOf(tenant, ph.id)).toMatchObject([{ item_name: 'Clickflow bench' }]);
      await page.reload();
      await expect(rowOf(page, 'Clickflow bench')).toHaveCount(1);
    },
    fixed: async () => {
      // CF-PRJ-09 (this batch): no propose form is drawn on a project no longer worked; the server still refuses
      await expect(page.getByRole('button', { name: 'Propose it', exact: true })).toHaveCount(0);
      const res = await asApi(userOf(tenant, 'admin')).post<{ message: string }>(selectionsPath(ph.id), { ...S1, itemName: 'Clickflow bench' });
      expect(res.status).toBe(409);
      expect(res.body.message).toBe(
        `${ph.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`,
      );
      expect(await selectionRowsOf(tenant, ph.id)).toEqual([]);
      await page.reload();
      await expect(rowOf(page, 'Clickflow bench')).toHaveCount(0);
    },
  });
});

test('T-DB-097 · Record the client decision: approved freezes it', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await addSelectionApi(admin, p1.id, S1);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await decideForm(page, S1.itemName);
  await decide(form, 'approved', 'Signed at the 28 Sep review');
  await press(page, recordButton(form));
  await expect(rowOf(page, S1.itemName).locator('.pill')).toHaveText('Approved and frozen');
  await expectConfirmation(page, 'Approved and frozen. Changing it now means proposing an alternative.');

  const check = async (): Promise<void> => {
    await expect(rowOf(page, S1.itemName).getByRole('button', { name: 'Propose an alternative', exact: true })).toHaveCount(1);
    await expect(rowOf(page, S1.itemName).getByRole('button', { name: RECORD, exact: true })).toHaveCount(0);
  };
  await check();
  expect(await selectionRow(tenant, s1)).toMatchObject({
    status: 'approved',
    is_frozen: true,
    decision_note: 'Signed at the 28 Sep review',
    decided_by: await principalId(tenant, userOf(tenant, 'admin')),
  });
  expect((await selectionRow(tenant, s1))['decided_at']).not.toBeNull();
  await page.reload();
  await check();
});

test('T-DB-098 · "Show me something else" or "Rejected" leaves no way forward', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const cases = [
    { itemName: S1.itemName, decision: 'alternative_requested', why: 'Show me a mesh with a headrest', pill: 'Alternative asked for', status: 'alternative_requested' },
    { itemName: 'Visitor chair', decision: 'rejected', why: 'Not for us', pill: 'Rejected', status: 'rejected' },
  ] as const;
  const ids: string[] = [];
  for (const c of cases) ids.push(await addSelectionApi(admin, p1.id, c.itemName === S1.itemName ? S1 : { itemName: c.itemName, roomLabel: 'Reception' }));
  const page = await as('admin');
  for (const [i, c] of cases.entries()) {
    // a fresh page for each decision, so the only confirmation that can be on it is this decision's
    await open(page, pathOf(p1.id, 'selections'));
    const form = await decideForm(page, c.itemName);
    await decide(form, c.decision, c.why);
    await press(page, recordButton(form));
    await expect(rowOf(page, c.itemName).locator('.pill')).toHaveText(c.pill);
    expect(await selectionRow(tenant, String(ids[i]))).toMatchObject({ status: c.status, is_frozen: false });
    const refused = await admin.post<Refused>(`${DBP}/selections/${String(ids[i])}/substitutions`, { proposedSpec: 'Featherlite Optima Plus' });
    await expectStateApi(refused, 'That selection has not been approved yet, so there is nothing to substitute. Edit it instead.');
    await expectNotThrottled(page);
    await bug('CF-PRJ-16', {
      symptom: async () => {
        // the row keeps its decide form, so its confirmation is drawn; and it offers only that form: no field for the model, the
        // finish or the price, and no edit control
        await expect(successOf(form)).toHaveText('Recorded.');
        await expect(rowOf(page, c.itemName).locator('form')).toHaveCount(1);
        await expect(rowOf(page, c.itemName).locator('label')).toHaveText(['Decision', 'Why']);
        await expect(rowOf(page, c.itemName).getByRole('button')).toHaveText([RECORD]);
        await expect(rowOf(page, c.itemName).getByRole('link')).toHaveCount(0);
      },
      fixed: async () => {
        const row = rowOf(page, c.itemName);
        await expect(row.getByRole('link', { name: 'Change the item', exact: true })).toHaveCount(1);
        // the fix replaces the decide form, so its confirmation lives or dies by CF-RG-23
        await expectConfirmation(page, 'Recorded.');
        // change the item and propose it again: a new model and a new price
        await row.getByRole('link', { name: 'Change the item', exact: true }).click();
        const revise = await formIn(rowOf(page, c.itemName), 'Propose it again');
        await field(revise, 'modelSku').fill('Featherlite Optima Plus');
        await field(revise, 'unitPrice').fill('21,500');
        await press(page, revise.getByRole('button', { name: 'Propose it again', exact: true }));
        const settled = { status: 'proposed', is_frozen: false, model_sku: 'Featherlite Optima Plus', unit_price_paise: '2150000', decision_note: '', decided_at: null };
        // the write landed: proposed again, the new model and price, the old decision cleared
        expect(await selectionRow(tenant, String(ids[i]))).toMatchObject(settled);
        // the screen shows it straight away and after a reload: the row waits on the client and offers the decide form again
        const shown = async (): Promise<void> => {
          await expect(rowOf(page, c.itemName).locator('.pill')).toHaveText('Waiting on the client');
          await expect(rowOf(page, c.itemName).locator('td:nth-child(2)')).toContainText('Featherlite Optima Plus');
          await expect(rowOf(page, c.itemName).getByRole('button', { name: RECORD, exact: true })).toHaveCount(1);
          // S4: once the item is proposed again nothing is left to revise, so the page takes `?revise=` out of the address
          // (selections/page.tsx `ForgetParam`): a reload does not open the change form again
          await expect(page).not.toHaveURL(/revise=/);
        };
        await shown();
        await page.reload();
        await shown();
        expect(await selectionRow(tenant, String(ids[i]))).toMatchObject(settled);
      },
    });
  }
});

test('T-DB-099 · The selection Decision opens on "Approved — freeze it"', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await addSelectionApi(admin, p1.id, S1);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await decideForm(page, S1.itemName);
  const selected = await field(form, 'decision').evaluate((el) => (el as HTMLSelectElement).selectedOptions[0]?.textContent ?? '');
  const value = await field(form, 'decision').inputValue();
  await expectNotThrottled(page);
  await bug('CF-PRJ-23', {
    symptom: async () => {
      expect([value, selected]).toEqual(['approved', 'Approved — freeze it']);
    },
    fixed: async () => {
      expect([value, selected]).toEqual(['', 'Choose…']);
    },
  });
});

test('T-DB-101 · E3 Record the client decision: a note over 2,000 characters crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000); // plan conventions §5: a crash row gets 30 s (these run in 3 to 11 s)
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await addSelectionApi(admin, p1.id, S1);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await decideForm(page, S1.itemName);
  await decide(form, 'approved', padTo('Signed at the 28 Sep review: ', 2001));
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
  expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'proposed', is_frozen: false, decision_note: '' });
});

/** S1 proposed, with B's tab loaded on it; then A approves it through the API. */
async function approvedBehindB(as: (role: 'admin') => Promise<Page>, admin: ReturnType<typeof asApi>, projectId: string): Promise<{ b: Page; s1: string; form: Locator }> {
  const s1 = await addSelectionApi(admin, projectId, S1);
  const b = await as('admin');
  await open(b, pathOf(projectId, 'selections'));
  const form = await decideForm(b, S1.itemName);
  await decideSelectionApi(admin, s1, 'approved', 'Signed at the 28 Sep review');
  return { b, s1, form };
}

test('T-DB-103 · E6 A frozen selection can be re-decided from a stale tab', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const { b, s1, form } = await approvedBehindB(as, admin, p1.id);
  const approved = await selectionRow(tenant, s1);
  expect(approved).toMatchObject({ status: 'approved', is_frozen: true });
  await decide(form, 'rejected', 'Not for us');
  await press(b, recordButton(form));
  await answered(b, form);
  await expectNotThrottled(b);
  await bug('CF-RG-87', {
    // `room-selections.ts` decideSelection: the UPDATE carries no status guard, so a frozen item is decided again
    symptom: async () => {
      expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'rejected', is_frozen: false, decision_note: 'Not for us' });
      await expect(successOf(form)).toHaveText('Recorded.');
    },
    fixed: async () => {
      await expect(form.getByRole('alert')).toBeVisible();
      expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'approved', is_frozen: true, decision_note: 'Signed at the 28 Sep review' });
    },
  });
});

test('T-DB-104 · E7 Record the client decision: a double click records once', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await addSelectionApi(admin, p1.id, S1);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await decideForm(page, S1.itemName);
  await decide(form, 'approved', 'Signed at the 28 Sep review');
  // the second POST, if the browser sends one, is held until the first answer is drawn and the first write is read
  const { sent, first } = await doubleClickOrdered(page, recordButton(form), async () => {
    await expect(rowOf(page, S1.itemName).locator('.pill')).toHaveText('Approved and frozen');
    const written = await selectionRow(tenant, s1);
    expect(written).toMatchObject({ status: 'approved', is_frozen: true });
    expect(written['decided_at']).not.toBeNull();
    return written;
  });
  expect([1, 2]).toContain(sent);
  const after = await selectionRow(tenant, s1);
  expect(after).toMatchObject({ status: 'approved', is_frozen: true });
  await expectNotThrottled(page);
  if (sent === 1) {
    expect(after['decided_at'], 'one POST: the stamp is that of the only write').toBe(first['decided_at']);
  } else {
    // two POSTs: the second finds an approved item. CF-RG-87 (open) lets it decide again, which rewrites the stamp; fixed, it is refused
    await bug('CF-RG-87', {
      symptom: async () => {
        expect(after['decided_at']).not.toBe(first['decided_at']);
      },
      fixed: async () => {
        expect(after['decided_at']).toBe(first['decided_at']);
      },
    });
  }
  await page.reload();
  await expect(rowOf(page, S1.itemName).locator('.pill')).toHaveText('Approved and frozen');
});

test('T-DB-105 · E8 Record the client decision: a refusal clears "Why"', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin']);
  const admin = asApi(userOf(tenant, 'admin'));
  const p1 = await makeProject(tenant, 'T-DB-105');
  const s1 = await addSelectionApi(admin, p1.id, S1);
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, pathOf(p1.id, 'selections'));
  const form = await decideForm(page, S1.itemName);
  // the module is switched off after the page loaded, so the POST answers 404 (no such route)
  await setModules(admin, false, ['room_selections']);
  await decide(form, 'approved', 'Signed at the 28 Sep review');
  await press(page, recordButton(form));
  await expectServerRefusal(form, 'no such route', 'NOT_FOUND');
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      await expect(field(form, 'note')).toHaveValue('');
    },
    fixed: async () => {
      await expect(field(form, 'note')).toHaveValue('Signed at the 28 Sep review');
    },
  });
  await setModules(admin, true, ['room_selections']);
  expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'proposed', is_frozen: false });
});

test('T-DB-106 · Duplicate element ids across the selection rows', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  for (const itemName of ['Chair A', 'Chair B', 'Chair C']) await addSelectionApi(admin, p1.id, { itemName, roomLabel: 'Open office' });
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  await decideForm(page, 'Chair A');
  const third = await decideForm(page, 'Chair C');
  await third.locator('label', { hasText: 'Why' }).click();
  await expectNotThrottled(page);
  await bug('CF-PRJ-28', {
    symptom: async () => {
      await expect(field(rowOf(page, 'Chair A'), 'note')).toBeFocused();
      const ids = await idsIn(sectionOf(page, 'Selections'));
      expect(ids.filter((id) => id === 'note')).toHaveLength(3);
      expect(ids.filter((id) => id === 'decision')).toHaveLength(3);
    },
    fixed: async () => {
      await expect(field(third, 'note')).toBeFocused();
      // no id repeats across the per-row forms
      const ids = await idsIn(sectionOf(page, 'Selections'));
      expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    },
  });
});

test('T-DB-127 · L1 Selections: empty', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  await expect(h1(page)).toHaveText('Selections');
  const list = sectionOf(page, 'Selections — 0');
  await expect(list).toHaveCount(1);
  await expect(list.locator('.empty b.es-h')).toHaveText('Nothing selected yet');
  await expect(list.locator('table')).toHaveCount(0);
  await expect(page.locator('main h2.ct', { hasText: /Alternatives waiting/ })).toHaveCount(0);
});

test('T-DB-128 · L6 Selections: a new item lands in room order, then name', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await addSelectionApi(admin, p1.id, { roomLabel: 'Open office', itemName: 'Task chair' });
  await addSelectionApi(admin, p1.id, { roomLabel: 'Reception', itemName: 'Sofa' });
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  await expect(rowsOf(sectionOf(page, 'Selections'))).toHaveCount(2);
  const form = await proposeForm(page);
  await fillItem(form, { roomLabel: 'Cabin 1', itemName: 'Visitor chair' });
  await press(page, proposeButton(form));
  await expect(rowsOf(sectionOf(page, 'Selections'))).toHaveCount(3);
  const check = async (): Promise<void> => {
    await expect(rowsOf(sectionOf(page, 'Selections')).locator('td:nth-child(1)')).toHaveText(['Cabin 1', 'Open office', 'Reception']);
    await expect(pagerOf(sectionOf(page, 'Selections — 3'))).toHaveText('All 3 selections');
  };
  await check();
  await page.reload();
  await check();
});

test('T-DB-130 · L7 Selections: an unreachable API is not "Nothing selected yet"', async ({ tenant, asUser, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(pathOf(p1.id, 'selections'));
  await expectUnreachableState(page);
  await expect(page.getByText('Nothing selected yet')).toHaveCount(0);
  await expect(page.getByRole('button', { name: PROPOSE, exact: true })).toHaveCount(0);
});
