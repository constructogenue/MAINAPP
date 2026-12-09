import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { isOpen } from '../support/known-bugs';
import { formHydrated } from '../support/hydration';
import {
  LA,
  LA_TYPED,
  LB,
  LC_TYPED,
  addForm,
  addLines,
  addSection,
  boqPath,
  boqRows,
  bugOnPage,
  cells,
  countActions,
  emptyPanel,
  expectCrashPage,
  expectNoCrash,
  expectUnreachable,
  field,
  fillLine,
  getBoq,
  handedOverOn,
  headerActions,
  holdActions,
  lineCount,
  lineRow,
  lineValues,
  makeProject,
  open,
  openAdd,
  padTo,
  refusal,
  statDelta,
  statValue,
  success,
  userOf,
  waitAnswered,
  type TypedLine,
} from './_helpers';

/** T-BOQ: the "Add a line" form (`boq/forms.tsx` AddBoqLineForm, `boq/actions.ts` addBoqLine). */

const LABELS = ['Section', 'Item no.', 'Unit', 'Description', 'Quantity', 'Client rate', 'Cost rate (optional)'];

async function expectTheForm(page: import('@playwright/test').Page): Promise<void> {
  const form = addForm(page);
  await expect(addSection(page)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Add a line' })).toBeVisible();
  await expect(form.locator('label')).toHaveText(LABELS);
  await expect(field(form, 'quantity').locator('xpath=..').locator('.hint')).toHaveText('Up to six decimals, exactly. A seventh is refused rather than truncated.');
  await expect(form.getByRole('button', { name: 'Add line' })).toBeVisible();
}

/** Submit the form and wait for its answer (or Next's error page). */
async function submit(page: import('@playwright/test').Page, form: import('@playwright/test').Locator): Promise<void> {
  await form.getByRole('button', { name: 'Add line' }).click();
  await waitAnswered(page, form);
}

test('T-BOQ-013 · "Add a line" in the header opens the form', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const page = await as('admin');
  await open(page, boqPath(p.id));
  await expect(addSection(page)).toHaveCount(0);
  await headerActions(page).getByRole('link', { name: 'Add a line' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq\\?new=1#add-line$`));
  await expectTheForm(page);
});

test('T-BOQ-014 · "Add a line" in the empty state opens the same form', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await open(page, boqPath(p.id));
  await emptyPanel(page).getByRole('link', { name: 'Add a line' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p.id}/boq\\?new=1#add-line$`));
  await expectTheForm(page);
});

test('T-BOQ-015 · Adding LA stores exact quantity micros and paise', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  await fillLine(form, LA_TYPED);
  await submit(page, form);
  await expect(success(form)).toHaveText('Line 1 added.');
  const check = async (): Promise<void> => {
    const row = cells(lineRow(page, LA.description));
    await expect(row.item.locator('.sub')).toHaveText('1,250.5 sqft · ₹145.50');
    await expect(row.amount).toHaveText('₹1,81,947.75');
  };
  await check();

  const rows = await boqRows(p.id);
  expect(rows).toHaveLength(1);
  const stored = await db.one(
    `SELECT tenant_id::text AS tenant_id, section, item_no, uom, quantity_micros::text AS q, rate::text AS rate, cost_rate::text AS cost, version FROM projects.boq_items WHERE project_id = $1`,
    [p.id],
  );
  expect(stored).toEqual({ tenant_id: tenant.id, section: 'Ceilings', item_no: '1', uom: 'sqft', q: '1250500000', rate: '14550', cost: '11825', version: 1 });
  const boq = await getBoq(apiAs('admin'), p.id);
  expect(boq.items.map((i) => i.amount)).toEqual(['18194775']);

  await page.reload();
  await check();
});

test('T-BOQ-016 · A half-paise line amount rounds away from zero', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [line] = await addLines(tenant, p.id, [
    { section: 'Joinery', itemNo: 1, description: 'Skirting – teak beading', uom: 'rft', quantityWhole: 2, quantityMillionths: 500_000, rate: '1001' },
  ]);
  // 2.5 × 1001 = 2502.5 paise: half away from zero is 2503, never 2502
  expect(line?.amount).toBe('2503');
  const stored = await db.one(`SELECT quantity_micros::text AS q, rate::text AS rate FROM projects.boq_items WHERE project_id = $1`, [p.id]);
  expect(stored).toEqual({ q: '2500000', rate: '1001' });
  expect((await getBoq(apiAs('admin'), p.id)).items.map((i) => i.amount)).toEqual(['2503']);
  const page = await as('admin');
  await open(page, boqPath(p.id));
  await expect(cells(lineRow(page, 'Skirting – teak beading')).amount).toHaveText('₹25.03');
});

test('T-BOQ-017 · A fraction below half a paisa rounds down', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const description = 'Cove lighting trough, POP';
  await addLines(tenant, p.id, [{ section: 'Ceilings', itemNo: 1, description, uom: 'rft', quantityWhole: 12, quantityMillionths: 375_000, rate: '14555' }]);
  // 12.375 × 14555 = 180118.125 paise
  expect((await getBoq(apiAs('admin'), p.id)).items.map((i) => i.amount)).toEqual(['180118']);
  const page = await as('admin');
  await open(page, boqPath(p.id));
  await expect(cells(lineRow(page, description)).amount).toHaveText('₹1,801.18');
});

test('T-BOQ-018 · A blank cost rate stays NULL and hides Cost', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  await fillLine(form, LC_TYPED);
  await expect(field(form, 'costRate')).toHaveValue('');
  await submit(page, form);
  await expect(success(form)).toHaveText('Line 1 added.');
  await expect(statValue(page, 'Cost')).toHaveText('—');
  await expect(statDelta(page, 'Cost')).toHaveText('add cost rates on Electrical 1 to see this');
  const lc = (await boqRows(p.id)).filter((r) => r['section'] === 'Electrical');
  expect(lc).toHaveLength(1);
  expect(lc[0]?.['cost_rate']).toBeNull();
  expect((await getBoq(apiAs('admin'), p.id)).totals.cost).toBeNull();
  await page.reload();
  await expect(statDelta(page, 'Cost')).toHaveText('add cost rates on Electrical 1 to see this');
});

test('T-BOQ-019 · E1 Add line: the browser blocks an empty required field', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  const actions = countActions(page);
  for (const name of ['section', 'description', 'uom', 'itemNo', 'quantity', 'rate'] as const) {
    await fillLine(form, LA_TYPED);
    await field(form, name).fill('');
    await form.getByRole('button', { name: 'Add line' }).click();
    expect(await field(form, name).evaluate((el) => (el as HTMLInputElement).matches(':invalid')), name).toBe(true);
  }
  expect(actions.posts).toHaveLength(0);
  expect(await lineCount(p.id)).toBe(0);
});

test('T-BOQ-021 · E2 Add line: a malformed client rate is refused, and the refusal names the field', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  for (const typed of ['145.5.0', 'abc']) {
    await fillLine(form, { ...LA_TYPED, rate: typed });
    await submit(page, form);
    await expect(refusal(form).locator('strong.t')).toHaveText(`Client rate: "${typed}" is not a number. Type the amount in figures, for example 2,50,000.00`);
    await expect(refusal(form).locator('p')).toHaveText('Nothing was saved.');
  }
  expect(await lineCount(p.id)).toBe(0);
});

test('T-BOQ-022 · E2 Add line: a quantity with a unit suffix is refused in field-key wording', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  await fillLine(form, { ...LA_TYPED, quantity: '12.5 sqft' });
  await submit(page, form);
  expect(await lineCount(p.id)).toBe(0);
  await bugOnPage(page, 'D-16', {
    symptom: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText('quantity: "12.5 sqft" is not a number');
    },
    fixed: async () => {
      await expect(refusal(form)).toContainText('Quantity');
      await expect(refusal(form)).not.toContainText('quantity:');
    },
  });
});

test('T-BOQ-023 · E2 Add line: a decimal comma multiplies the quantity by ten', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const description = 'Vinyl flooring, 2 mm, comma quantity';
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  await fillLine(form, { section: 'Flooring', itemNo: '1', uom: 'sq.ft', description, quantity: '12,5', rate: '100' });
  await submit(page, form);
  await bugOnPage(page, 'D-01', {
    symptom: async () => {
      await expect(success(form)).toHaveText('Line 1 added.');
      const row = cells(lineRow(page, description));
      await expect(row.quantity).toHaveText('125 sq.ft');
      await expect(row.amount).toHaveText('₹12,500.00');
      const rows = await boqRows(p.id);
      expect(rows.map((r) => r['quantity_micros'])).toEqual(['125000000']);
      expect((await getBoq(apiAs('admin'), p.id)).items.map((i) => i.amount)).toEqual(['1250000']);
    },
    fixed: async () => {
      const rows = await boqRows(p.id);
      if (rows.length === 0) await expect(refusal(form)).toContainText(/point for decimals/i);
      else expect(rows.map((r) => r['quantity_micros'])).toEqual(['12500000']);
    },
  });
});

test('T-BOQ-024 · E2 Add line: Indian grouping and a pasted ₹ are accepted', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  await fillLine(form, { ...LA_TYPED, quantity: '1,250.5', rate: '₹145.50', costRate: ' ₹ 118.25 ' });
  await submit(page, form);
  await expect(success(form)).toHaveText('Line 1 added.');
  const rows = await boqRows(p.id);
  expect(rows.map((r) => [r['quantity_micros'], r['rate'], r['cost_rate']])).toEqual([['1250500000', '14550', '11825']]);
  await page.reload();
  await expect(cells(lineRow(page, LA.description)).amount).toHaveText('₹1,81,947.75');
});

test('T-BOQ-025 · E2 Add line: common Indian ways of writing a rate are refused', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const outcomes: Array<{ typed: string; title: string; ok: string }> = [];
  // a fresh form per attempt, so each answer read is that attempt's
  for (const [typed, itemNo] of [['Rs. 145.50', '1'], ['145.50/-', '2']] as const) {
    const form = await openAdd(page, p.id);
    await fillLine(form, { ...LA_TYPED, itemNo, description: `${LA.description} · ${itemNo}`, rate: typed });
    await submit(page, form);
    outcomes.push({ typed, title: (await refusal(form).locator('strong.t').allTextContents()).join(''), ok: (await success(form).allTextContents()).join('') });
  }
  await bugOnPage(page, 'D-04', {
    symptom: async () => {
      expect(outcomes.map((o) => o.title)).toEqual(['Client rate: "Rs. 145.50" is not a number', 'Client rate: "145.50/-" is not a number']);
      expect(await lineCount(p.id)).toBe(0);
    },
    fixed: async () => {
      // accepted as 14550, or refused with an example of what is accepted
      const rows = await boqRows(p.id);
      for (const o of outcomes) {
        if (o.ok !== '') continue;
        expect(o.title).toMatch(/for example/i);
      }
      for (const r of rows) expect(r['rate']).toBe('14550');
    },
  });
});

test('T-BOQ-026 · E2 Add line: Indian BOQ item numbers are refused', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const titles: string[] = [];
  // a fresh form per attempt, so each answer read is that attempt's
  for (const itemNo of ['E-01', '1.1']) {
    const form = await openAdd(page, p.id);
    await fillLine(form, { ...LA_TYPED, itemNo, description: `${LA.description} · ${itemNo}` });
    await submit(page, form);
    titles.push((await refusal(form).locator('strong.t').allTextContents()).join(''));
  }
  // J-15 (a), split into its own ID (J-15-NO, fix-plan): the rest of J-15 is fixed
  await bugOnPage(page, 'J-15-NO', {
    symptom: async () => {
      expect(titles).toEqual(['Item number: "E-01" is not a number', 'Item number: "1.1" has more precision than this field holds (0 decimal places)']);
      expect(await lineCount(p.id)).toBe(0);
    },
    fixed: async () => {
      expect(titles).toEqual(['', '']);
      expect(await lineCount(p.id)).toBe(2);
    },
  });
});

test('T-BOQ-027 · E2 Add line: one unit ends up with two spellings', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  // a fresh form per attempt, so each answer read is that attempt's
  for (const [itemNo, uom] of [['2', 'sqft'], ['3', 'sq.ft']] as const) {
    const form = await openAdd(page, p.id);
    await fillLine(form, { ...LA_TYPED, itemNo, uom, description: `${LA.description} · ${uom}` });
    await submit(page, form);
  }
  await bugOnPage(page, 'D-17', {
    symptom: async () => {
      const rows = await boqRows(p.id);
      expect(rows.map((r) => [r['item_no'], r['uom']])).toEqual([
        ['2', 'sqft'],
        ['3', 'sq.ft'],
      ]);
      await page.reload();
      await expect(cells(lineRow(page, `${LA.description} · sqft`)).quantity).toHaveText('1,250.5 sqft');
      await expect(cells(lineRow(page, `${LA.description} · sq.ft`)).quantity).toHaveText('1,250.5 sq.ft');
    },
    fixed: async () => {
      // a unit list (the second refused) or one spelling for both
      const uoms = new Set((await boqRows(p.id)).map((r) => r['uom']));
      expect(uoms.size).toBe(1);
    },
  });
});

test('T-BOQ-028 · E3 Add line: a seventh decimal is refused, not truncated', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  await fillLine(form, { ...LA_TYPED, quantity: '12.3456789' });
  await submit(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText('Quantity: "12.3456789" has more precision than this field holds: at most 6 decimal places.');
  expect(await lineCount(p.id)).toBe(0);
});

test('T-BOQ-029 · E3 Add line: a quantity of zero is stored exactly', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  await fillLine(form, { ...LA_TYPED, quantity: '0', rate: '145.50' });
  await submit(page, form);
  await expect(success(form)).toHaveText('Line 1 added.');
  await expect(cells(lineRow(page, LA.description)).amount).toHaveText('₹0.00');
  expect((await boqRows(p.id)).map((r) => r['quantity_micros'])).toEqual(['0']);
  expect((await getBoq(apiAs('admin'), p.id)).items.map((i) => i.amount)).toEqual(['0']);
  await page.reload();
  await expect(cells(lineRow(page, LA.description)).amount).toHaveText('₹0.00');
});

/** CF-PRJ-12 on the add form: input the contract refuses, thrown out of the action. */
async function crashCase(page: import('@playwright/test').Page, projectId: string, typed: TypedLine, fieldName: string): Promise<void> {
  const form = await openAdd(page, projectId);
  await fillLine(form, typed);
  await form.getByRole('button', { name: 'Add line' }).click();
  await waitAnswered(page, form);
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(refusal(form)).toContainText(new RegExp(fieldName, 'i'));
      // CF-PRJ-13 (a refusal wipes the form) is its own test's subject (T-BOQ-038)
      if (!isOpen('CF-PRJ-13')) expect(await lineValues(form)).toMatchObject({ section: typed.section, itemNo: typed.itemNo });
    },
  });
}

test('T-BOQ-030 · E3 Add line: item no. 0 crashes the page', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000);
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  for (const itemNo of ['0', '-1']) await crashCase(page, p.id, { ...LA_TYPED, itemNo }, 'item');
  expect(await lineCount(p.id)).toBe(0);
});

test('T-BOQ-031 · E3 Add line: text past the contract\'s length limit crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  // three crash cases and one accepted case, each a page load and a submit
  test.setTimeout(60_000);
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  await crashCase(page, p.id, { ...LA_TYPED, description: padTo('False ceiling, long description ', 501) }, 'description');
  await crashCase(page, p.id, { ...LA_TYPED, uom: padTo('sqft', 25) }, 'unit');
  await crashCase(page, p.id, { ...LA_TYPED, section: padTo('Ceilings ', 121) }, 'section');
  expect(await lineCount(p.id)).toBe(0);
  const d500 = padTo('False ceiling, long description ', 500);
  const form = await openAdd(page, p.id);
  await fillLine(form, { ...LA_TYPED, description: d500 });
  await submit(page, form);
  await expect(success(form)).toHaveText('Line 1 added.');
  expect((await boqRows(p.id)).map((r) => r['description'])).toEqual([d500]);
});

test('T-BOQ-032 · E3 Add line: a negative client rate gets a message that names nothing', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  await fillLine(form, { ...LA_TYPED, rate: '-145.50' });
  await submit(page, form);
  expect(await lineCount(p.id)).toBe(0);
  // the API refuses the same line with a 400: the CHECK `boq_items_rate_check`, mapped to VALIDATION_FAILED
  const res = await apiAs('admin').post<{ code: string }>(`/api/v1/projects/${p.id}/boq`, { lines: [{ ...LA, rate: '-14550' }] });
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
  expect(await db.value(`SELECT count(*)::int FROM pg_constraint WHERE conname = 'boq_items_rate_check'`)).toBe(1);
  expect(await lineCount(p.id)).toBe(0);
  await bugOnPage(page, 'CF-PRJ-18', {
    symptom: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText(/^Some of the submitted values are not valid\. \(VALIDATION_FAILED, request [0-9a-f-]{36}\)$/);
    },
    fixed: async () => {
      await expect(refusal(form)).toContainText('Client rate cannot be negative');
    },
  });
});

test('T-BOQ-033 · E3 Add line: a 15-digit quantity overflows the column', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  await fillLine(form, { ...LA_TYPED, quantity: '999999999999999' });
  await submit(page, form);
  expect(await lineCount(p.id)).toBe(0);
  const res = await apiAs('admin').post(`/api/v1/projects/${p.id}/boq`, { lines: [{ ...LA, quantityWhole: 999999999999999, quantityMillionths: 0 }] });
  // nothing is written either way
  expect(await lineCount(p.id)).toBe(0);
  await bugOnPage(page, 'CF-RG-28', {
    symptom: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText(/^Something went wrong on our side\. \(INTERNAL, request [0-9a-f-]{36}\)$/);
      expect(res.status).toBe(500);
    },
    fixed: async () => {
      // a refusal that names Quantity as too large, and a 400
      await expect(refusal(form)).toContainText(/quantity/i);
      await expect(refusal(form)).toContainText(/too large/i);
      expect(res.status).toBe(400);
    },
  });
});

test('T-BOQ-034 · E3 Add line: a 16-digit quantity is refused before it is sent', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  await fillLine(form, { ...LA_TYPED, quantity: '1000000000000000' });
  await submit(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText('Quantity: "1000000000000000" is too large to be a quantity');
  expect(await lineCount(p.id)).toBe(0);
});

test('T-BOQ-035 · E4 Add line: a zero-role login can add lines', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('zero');
  await open(page, `${boqPath(p.id)}?new=1`);
  const formShown = (await addForm(page).count()) === 1;
  if (formShown) {
    const form = addForm(page);
    await formHydrated(form);
    await fillLine(form, LA_TYPED);
    await submit(page, form);
  }
  const res = await apiAs('zero').post(`/api/v1/projects/${p.id}/boq`, { lines: [LB] });
  await bugOnPage(page, 'N-01', {
    symptom: async () => {
      expect(formShown).toBe(true);
      await expect(success(addForm(page))).toHaveText('Line 1 added.');
      expect(res.status).toBe(201);
      expect((await boqRows(p.id)).map((r) => r['description'])).toEqual([LA.description, LB.description]);
    },
    fixed: async () => {
      expect(formShown).toBe(false);
      // a screen whose module the role does not reach draws "Not here"; "Refused" is for an action not held (N-01's Expected,
      // `apps/web/lib/routes.ts`, test-plan.md "Refusals"): zero holds no module at all
      await expect(page.locator('main [role="alert"]')).toContainText('Not here');
      expect(res.status).toBe(403);
      expect(await lineCount(p.id)).toBe(0);
    },
  });
});

test('T-BOQ-036 · E5 Add line: the API is unreachable', async ({ tenant, asUser, testId }) => {
  // The plan's E5 here is the page on the dead-API copy: with the API down the form is
  // never drawn, so there is no submit for brief rule 9's action reroute to carry.
  const p = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(`${boqPath(p.id)}?new=1`);
  await expectUnreachable(page);
  await expect(addForm(page)).toHaveCount(0);
});

test('T-BOQ-037 · E7 Add line: a double click adds one line', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  await fillLine(form, LA_TYPED);
  await holdActions(page, 1_000);
  await form.getByRole('button', { name: 'Add line' }).dblclick();
  const pending = form.getByRole('button', { name: 'Adding…' });
  await expect(pending).toBeVisible();
  await expect(pending).toBeDisabled();
  await expect(success(form)).toHaveText('Line 1 added.');
  // A fixed wait, on purpose: what is proved is an absence (no second action answering
  // after the first, with a 409 or a second row), and an absence has no event to wait on.
  // 2.5 s is longer than two held actions (1 s each) plus a round trip.
  await page.waitForTimeout(2_500);
  await expect(success(form)).toHaveText('Line 1 added.');
  await expect(refusal(form)).toHaveCount(0);
  expect(Number(await db.value(`SELECT count(*)::int FROM projects.boq_items WHERE project_id = $1 AND section = 'Ceilings' AND item_no = '1'`, [p.id]))).toBe(1);
  await page.reload();
  await expect(lineRow(page, LA.description)).toHaveCount(1);
});

test('T-BOQ-038 · E8 Add line: a refusal wipes the typed line', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  const typed = { ...LA_TYPED, rate: '12.345' };
  await fillLine(form, typed);
  await submit(page, form);
  await expect(refusal(form).locator('strong.t')).toHaveText('Client rate: "12.345" has more precision than this field holds (2 decimal places)');
  expect(await lineCount(p.id)).toBe(0);
  await bugOnPage(page, 'CF-PRJ-13', {
    symptom: async () => {
      const v = await lineValues(form);
      expect([v['section'], v['itemNo'], v['uom'], v['description'], v['quantity'], v['rate']]).toEqual(['', '', '', '', '', '']);
    },
    fixed: async () => {
      expect(await lineValues(form)).toEqual({ ...typed });
    },
  });
});

test('T-BOQ-039 · Add line: a duplicate section and item is refused in machine wording', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const page = await as('admin');
  const form = await openAdd(page, p.id);
  await fillLine(form, { ...LA_TYPED, description: 'False ceiling, second entry' });
  await submit(page, form);
  expect(await lineCount(p.id)).toBe(1);
  const res = await apiAs('admin').post(`/api/v1/projects/${p.id}/boq`, { lines: [{ ...LA, description: 'False ceiling, second entry' }] });
  expect(res.status).toBe(409);
  expect(await lineCount(p.id)).toBe(1);
  await bugOnPage(page, 'D-16', {
    symptom: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText(/^this BOQ already has Ceilings item 1 \(CONFLICT, request .+\)$/);
    },
    fixed: async () => {
      await expect(refusal(form).locator('strong.t')).toHaveText('this BOQ already has Ceilings item 1');
    },
  });
});

test('T-BOQ-040 · Add line on a handed-over project: no form is drawn, and the API refuses', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  expect((await apiAs('admin').post(`/api/v1/projects/${p.id}/state`, { state: 'handed_over' })).status).toBe(200);
  const page = await as('admin');
  // CF-PRJ-09 (this batch): a project no longer worked draws no write form, so ?new=1 opens nothing to fill
  await open(page, `${boqPath(p.id)}?new=1`);
  const banner = page.locator('header.pgh + .notice');
  await expect(banner.locator('strong.t')).toHaveText(`Read-only · handed over on ${String(await handedOverOn(p.id))}`);
  await expect(addForm(page)).toHaveCount(0);
  await expect(headerActions(page).getByRole('link', { name: 'Add a line' })).toHaveCount(0);
  // the server still holds the rule, in the banner's words
  const res = await apiAs('admin').post<{ message: string }>(`/api/v1/projects/${p.id}/boq`, { lines: [LB] });
  expect(res.status).toBe(409);
  expect(res.body.message).toBe(
    `${p.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`,
  );
  expect(await lineCount(p.id)).toBe(1);
});
