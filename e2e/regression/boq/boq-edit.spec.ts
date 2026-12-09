import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { formHydrated } from '../support/hydration';
import { isOpen } from '../support/known-bugs';
import {
  LA,
  LB,
  addLines,
  boqPath,
  boqRow,
  bugOnPage,
  cells,
  countActions,
  expectCrashPage,
  expectNoCrash,
  expectUnreachable,
  field,
  getBoq,
  handedOverOn,
  lineRow,
  makeProject,
  open,
  refusal,
  statDelta,
  userOf,
  versionOf,
  waitAnswered,
  type BoqItem,
} from './_helpers';

/** T-BOQ: the line edit page (`boq/[itemId]/page.tsx`, `form.tsx`, `updateBoqLine`). */

function editPath(projectId: string, itemId: string): string {
  return `/projects/${projectId}/boq/${itemId}`;
}

function editForm(page: Page): Locator {
  return page.locator('main form').filter({ has: page.getByRole('button', { name: /Save the line|Saving…/ }) });
}

async function openEdit(page: Page, projectId: string, itemId: string): Promise<Locator> {
  await open(page, editPath(projectId, itemId));
  const form = editForm(page);
  await formHydrated(form);
  return form;
}

const STALE = /^this BOQ line was modified by someone else \(expected version 1, found 2\) \(CONFLICT, request .+\)$/;

/** The whole line as the API's PATCH takes it. */
function patchBody(item: BoqItem, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const micros = BigInt(item.quantityMicros);
  return {
    section: item.section,
    itemNo: item.itemNo,
    description: item.description,
    uom: item.uom,
    quantityWhole: Number(micros / 1_000_000n),
    quantityMillionths: Number(micros % 1_000_000n),
    rate: item.rate,
    ...(item.costRate === null ? {} : { costRate: item.costRate }),
    expectedVersion: item.version,
    ...overrides,
  };
}

test('T-BOQ-076 · The edit page renders the line with a prefill that round-trips', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const items = await addLines(tenant, p.id, [LA, LB]);
  const lb = items.find((i) => i.description === LB.description);
  const page = await as('admin');
  const form = await openEdit(page, p.id, String(lb?.id));
  await expect(page.getByRole('heading', { name: 'Edit Glazing · 1' })).toBeVisible();
  await expect(page.locator('main p.muted').filter({ has: page.getByRole('link', { name: 'Back to the BOQ' }) })).toHaveText('Back to the BOQ · version 1');
  const prefill = {
    section: 'Glazing',
    itemNo: '1',
    uom: 'sqm',
    description: LB.description,
    quantity: '86.4',
    rate: '4,250.00',
    costRate: '3,480.00',
  };
  for (const [name, value] of Object.entries(prefill)) await expect(field(form, name), name).toHaveValue(value);
  await expect(form.getByRole('button', { name: 'Save the line' })).toBeVisible();
});

test('T-BOQ-077 · The edit page for an unknown line, or another project\'s line, is not found', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const p2 = await makeProject(tenant, testId, { tag: 'p2' });
  const [lp2] = await addLines(tenant, p2.id, [LB]);
  const page = await as('admin');
  for (const id of [crypto.randomUUID(), String(lp2?.id)]) {
    await open(page, editPath(p.id, id));
    await expect(page.getByText('This page could not be found')).toBeVisible();
    await expect(editForm(page)).toHaveCount(0);
  }
});

test('T-BOQ-078 · The edit page for a role that holds `boq`, and for zero-role', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const designer = await as('designer');
  const dForm = await openEdit(designer, p.id, String(la?.id));
  await expect(field(dForm, 'section')).toHaveValue('Ceilings');
  const zero = await as('zero');
  await open(zero, editPath(p.id, String(la?.id)));
  const zeroForm = await editForm(zero).count();
  const res = await apiAs('zero').patch(`/api/v1/projects/${p.id}/boq/${String(la?.id)}`, patchBody(la as BoqItem));
  await bugOnPage(zero, 'N-01', {
    symptom: async () => {
      expect(zeroForm).toBe(1);
      expect(res.status).toBe(200);
      expect(await versionOf(String(la?.id))).toBe(2);
    },
    fixed: async () => {
      expect(zeroForm).toBe(0);
      // a screen whose module the role does not reach draws "Not here"; "Refused" is for an action not held (N-01's Expected,
      // `apps/web/lib/routes.ts`, test-plan.md "Refusals"): zero holds no module at all
      await expect(zero.locator('main [role="alert"]')).toContainText('Not here');
      expect(res.status).toBe(403);
      expect(await versionOf(String(la?.id))).toBe(1);
    },
  });
});

test('T-BOQ-079 · Saving the line unchanged round-trips the formatted prefill exactly', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [lb] = await addLines(tenant, p.id, [LB]);
  const page = await as('admin');
  const form = await openEdit(page, p.id, String(lb?.id));
  await form.getByRole('button', { name: 'Save the line' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq$`));
  const check = async (): Promise<void> => {
    const row = cells(lineRow(page, LB.description));
    await expect(row.quantity).toHaveText('86.4 sqm');
    await expect(row.rate).toHaveText('₹4,250.00');
    await expect(row.amount).toHaveText('₹3,67,200.00');
  };
  await check();
  // the comma in "4,250.00" is stripped, not read as a decimal or refused
  expect(await boqRow(String(lb?.id))).toMatchObject({ quantity_micros: '86400000', rate: '425000', cost_rate: '348000', version: 2 });
  await page.reload();
  await check();
});

test('T-BOQ-080 · Saving the line with a new quantity and rate', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const page = await as('admin');
  const form = await openEdit(page, p.id, String(la?.id));
  await field(form, 'quantity').fill('1,312.75');
  await field(form, 'rate').fill('152.00');
  await form.getByRole('button', { name: 'Save the line' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq$`));
  await expect(cells(lineRow(page, LA.description)).amount).toHaveText('₹1,99,538.00');
  expect(await boqRow(String(la?.id))).toMatchObject({ quantity_micros: '1312750000', rate: '15200', version: 2 });
  expect((await getBoq(apiAs('admin'), p.id)).items.map((i) => i.amount)).toEqual(['19953800']);
  await page.reload();
  await expect(cells(lineRow(page, LA.description)).amount).toHaveText('₹1,99,538.00');
});

test('T-BOQ-081 · Saving the line with the cost rate cleared', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA, LB]);
  const page = await as('admin');
  const form = await openEdit(page, p.id, String(la?.id));
  await field(form, 'costRate').fill('');
  await form.getByRole('button', { name: 'Save the line' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq$`));
  await expect(statDelta(page, 'Cost')).toHaveText('add cost rates on Ceilings 1 to see this');
  expect((await boqRow(String(la?.id)))['cost_rate']).toBeNull();
  await page.reload();
  await expect(statDelta(page, 'Cost')).toHaveText('add cost rates on Ceilings 1 to see this');
});

test('T-BOQ-082 · E1 Save the line: an emptied required field', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const page = await as('admin');
  const form = await openEdit(page, p.id, String(la?.id));
  const actions = countActions(page);
  await field(form, 'description').fill('');
  await form.getByRole('button', { name: 'Save the line' }).click();
  expect(await field(form, 'description').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
  expect(actions.posts).toHaveLength(0);
  expect(await versionOf(String(la?.id))).toBe(1);
});

test('T-BOQ-083 · E2 Save the line: a malformed rate', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const page = await as('admin');
  const form = await openEdit(page, p.id, String(la?.id));
  await field(form, 'rate').fill('14 5.50');
  await form.getByRole('button', { name: 'Save the line' }).click();
  await expect(refusal(form).locator('strong.t')).toHaveText('Client rate: "14 5.50" is not a number. Type the amount in figures, for example 2,50,000.00');
  await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  expect(await versionOf(String(la?.id))).toBe(1);
});

test('T-BOQ-084 · E3 Save the line: item no. 0 crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000);
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const page = await as('admin');
  const form = await openEdit(page, p.id, String(la?.id));
  await field(form, 'itemNo').fill('0');
  await form.getByRole('button', { name: 'Save the line' }).click();
  await waitAnswered(page, form);
  expect(await boqRow(String(la?.id))).toMatchObject({ item_no: '1', version: 1 });
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusal(form)).toContainText(/item/i);
      // CF-PRJ-13 is its own test's subject (T-BOQ-091)
      if (!isOpen('CF-PRJ-13')) await expect(field(form, 'itemNo')).toHaveValue('0');
    },
  });
});

test('T-BOQ-085 · E3 Save the line: moving it onto an existing section and item', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const items = await addLines(tenant, p.id, [LA, LB]);
  const la = items.find((i) => i.description === LA.description) as BoqItem;
  const page = await as('admin');
  const form = await openEdit(page, p.id, la.id);
  await field(form, 'section').fill('Glazing');
  await form.getByRole('button', { name: 'Save the line' }).click();
  await waitAnswered(page, form);
  const res = await apiAs('admin').patch(`/api/v1/projects/${p.id}/boq/${la.id}`, patchBody(la, { section: 'Glazing' }));
  expect(res.status).toBe(409);
  expect(await boqRow(la.id)).toMatchObject({ section: 'Ceilings', version: 1 });
  await bugOnPage(page, 'D-16', {
    symptom: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText(/^this BOQ already has Glazing item 1 \(CONFLICT, request .+\)$/);
    },
    fixed: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText('this BOQ already has Glazing item 1');
    },
  });
});

test('T-BOQ-087 · E5 Save the line: the API is unreachable', async ({ tenant, asUser, testId }) => {
  // The plan's E5 is the page on the dead-API copy: the line cannot be read, so no form is
  // drawn for brief rule 9's action reroute to carry.
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(editPath(p.id, String(la?.id)));
  await expectUnreachable(page);
  await expect(page.locator('main form')).toHaveCount(0);
});

/** T-BOQ-088's two tabs, up to B's refused save. */
async function staleSave(as: (role: 'admin') => Promise<Page>, projectId: string, itemId: string): Promise<{ b: Page; bForm: Locator }> {
  const a = await as('admin');
  const b = await as('admin');
  const aForm = await openEdit(a, projectId, itemId);
  const bForm = await openEdit(b, projectId, itemId);
  await field(aForm, 'rate').fill('150.00');
  await aForm.getByRole('button', { name: 'Save the line' }).click();
  await expect(a).toHaveURL(new RegExp(`/projects/${projectId}/boq$`));
  await field(bForm, 'quantity').fill('1,300');
  await bForm.getByRole('button', { name: 'Save the line' }).click();
  await expect(refusal(bForm).locator('strong.t')).toHaveText(STALE);
  return { b, bForm };
}

test('T-BOQ-088 · E6 Save the line from a stale tab', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const { bForm } = await staleSave(as, p.id, String(la?.id));
  await expect(refusal(bForm).locator('p')).toHaveText('Nothing was saved.');
  // A's edit is kept; B's is not written
  expect(await boqRow(String(la?.id))).toMatchObject({ rate: '15000', quantity_micros: '1250500000', version: 2 });
});

test('T-BOQ-089 · E6 A retry after the stale refusal keeps failing until a reload', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const { b, bForm } = await staleSave(as, p.id, String(la?.id));
  const actions = countActions(b);
  await bForm.getByRole('button', { name: 'Save the line' }).click();
  await expect.poll(() => actions.posts.length).toBe(1);
  await bugOnPage(b, 'CF-PRJ-26', {
    symptom: async () => {
      await expect(refusal(bForm).locator('strong.t')).toHaveText(STALE);
      expect(await versionOf(String(la?.id))).toBe(2);
    },
    fixed: async () => {
      await expect(b).toHaveURL(new RegExp(`/projects/${p.id}/boq$`));
      expect(await versionOf(String(la?.id))).toBe(3);
    },
  });
});

test('T-BOQ-090 · E7 Save the line: a double click writes once', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const page = await as('admin');
  const form = await openEdit(page, p.id, String(la?.id));
  await field(form, 'rate').fill('150.00');
  await form.getByRole('button', { name: 'Save the line' }).dblclick();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq$`));
  // an absence: a second write would land within a round trip of the redirect
  await page.waitForTimeout(1_500);
  expect(await boqRow(String(la?.id))).toMatchObject({ rate: '15000', version: 2 });
  await expect(cells(lineRow(page, LA.description)).rate).toHaveText('₹150.00');
});

test('T-BOQ-091 · E8 Save the line: a refusal resets the edits', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const { b, bForm } = await staleSave(as, p.id, String(la?.id));
  const quantity = await field(bForm, 'quantity').inputValue();
  await bugOnPage(b, 'CF-PRJ-13', {
    symptom: async () => {
      expect(quantity).toBe('1,250.5');
    },
    fixed: async () => {
      expect(quantity).toBe('1,300');
    },
  });
});

test('T-BOQ-092 · A line on a handed-over project: shown, not editable, and the API refuses', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  expect((await apiAs('admin').post(`/api/v1/projects/${p.id}/state`, { state: 'handed_over' })).status).toBe(200);
  const page = await as('admin');
  // CF-PRJ-09 (this batch): the edit page of a project no longer worked is a <dl> of the line, not a form
  await open(page, editPath(p.id, String(la?.id)));
  await expect(page.locator('header.pgh + .notice strong.t')).toHaveText(`Read-only · handed over on ${String(await handedOverOn(p.id))}`);
  await expect(editForm(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Save the line/ })).toHaveCount(0);
  await expect(page.locator('main dl.kv')).toContainText(LA.description);
  const res = await apiAs('admin').patch<{ message: string }>(`/api/v1/projects/${p.id}/boq/${String(la?.id)}`, patchBody(la as BoqItem, { rate: '15000' }));
  expect(res.status).toBe(409);
  expect(res.body.message).toBe(
    `${p.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`,
  );
  expect(await boqRow(String(la?.id))).toMatchObject({ rate: '14550', version: 1 });
});

test('T-BOQ-093 · "Back to the BOQ"', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const page = await as('admin');
  const form = await openEdit(page, p.id, String(la?.id));
  await field(form, 'rate').fill('150.00');
  await page.getByRole('link', { name: 'Back to the BOQ' }).click();
  await expect(page).toHaveURL(new RegExp(`${boqPath(p.id)}$`));
  await expect(cells(lineRow(page, LA.description)).rate).toHaveText('₹145.50');
  expect(await versionOf(String(la?.id))).toBe(1);
});
