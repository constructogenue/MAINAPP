import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import {
  ESTIMATION,
  PROVISION,
  adminOf,
  bugOnPage,
  countActions,
  estTenant,
  estimationCount,
  estimationNamed,
  expectCrashPage,
  expectNoCrash,
  expectUnreachable,
  field,
  success,
  tradePackage,
  tradeTenant,
  userOf,
  waitAnswered,
  type EstimationItem,
} from './_helpers';
import {
  GYPSUM,
  GYPSUM_TYPED,
  fillRate,
  freshLibrary,
  libRow,
  libRows,
  newForm,
  openForm,
  rateValues,
  refusalTitle,
  rowCells,
  sub,
  submit,
  wide,
} from './_estimation';
import { elementHydrated } from '../support/hydration';

/**
 * T-BOQ-124…130, 132…134 (131 is in `boq.api.spec.ts`): the "Analyse a rate" form on `/estimation` (`estimation/forms.tsx`,
 * `estimation/actions.ts`).
 *
 * Tenant: `estTenant` (the rate library is tenant-wide, so these rows count its items),
 * emptied before each test along with the admin's column choice and saved views
 * (`freshLibrary`). The literal names of the plan are used, since the library is empty.
 *
 * Plan deviation, written once: a server action's status is not visible from the
 * browser. Where a row names the API's status behind the form (400, 204), the form's
 * visible answer and the database are asserted, and the same request is then made
 * to the API directly.
 */

test.describe.configure({ mode: 'default' });

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await estTenant();
});

test.beforeEach(async () => {
  await freshLibrary();
});

const SORRY = /^Some of the submitted values are not valid\. \(VALIDATION_FAILED, request [\w-]+\)$/;

test('T-BOQ-124 · Analyse a rate: four factors make a base rate, halves rounded away from zero', async ({ asUser }) => {
  const t = await estTenant();
  // wide, so the priority-3 cells asserted below (Material, Labour, Equipment, Overhead) are drawn
  const page = await wide(await asUser(userOf(t, 'admin')));
  const form = await openForm(page);
  await fillRate(form, GYPSUM_TYPED);
  await submit(form).click();
  await waitAnswered(page, form);
  await expect(success(form)).toHaveText('Analysed and stored.');

  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    const row = libRow(page, GYPSUM);
    await expect(row, pass).toHaveCount(1);
    const c = rowCells(row);
    await expect(c.base, pass).toHaveText('₹116.12');
    await expect(c.material, pass).toHaveText('₹62.40');
    await expect(c.labour, pass).toHaveText('₹28.75');
    await expect(c.equipment, pass).toHaveText('₹4.10');
    await expect(c.direct, pass).toHaveText('₹95.25');
    // 571.5 paise rounds to 572, and 1514.55 to 1515 (half away from zero)
    await expect(c.overhead, pass).toHaveText('₹5.726%');
    await expect(c.overhead.locator('.sub'), pass).toHaveText('6%');
    await expect(c.margin, pass).toHaveText('₹15.1515%');
    await expect(c.margin.locator('.sub'), pass).toHaveText('15%');
  }
  expect(await estimationNamed(t, GYPSUM)).toEqual([
    {
      id: expect.any(String),
      item_name: GYPSUM,
      trade: 'Ceilings',
      uom: 'sqft',
      material_cost: '6240',
      labour_cost: '2875',
      equipment_cost: '410',
      overhead_bp: 600,
      margin_bp: 1500,
      base_rate: '11612',
    },
  ]);
  const listed = expectStatus(await adminOf(t).get<{ items: EstimationItem[]; count: number }>(ESTIMATION), 200, 'list the library');
  expect(listed.count).toBe(1);
  expect(listed.items[0]?.analysis).toEqual({ directCost: '9525', overhead: '572', costWithOverhead: '10097', margin: '1515', baseRate: '11612' });
  expect(await estimationCount(t)).toBe(1);
});

test('T-BOQ-125 · Analyse a rate: the Trade select comes from the Settings trade packages', async ({ asUser }) => {
  // with no packages (estTenant): free text, hinted
  const bare = await estTenant();
  const barePage = await asUser(userOf(bare, 'admin'));
  const bareForm = await openForm(barePage);
  const free = field(bareForm, 'trade');
  expect(await free.evaluate((e) => e.tagName)).toBe('INPUT');
  await expect(bareForm.getByText('Free text until somebody sets up a trade list in Settings → Trades.')).toBeVisible();

  // with packages Ceilings (usual margin 12%) and Glazing (none): a select
  const t = await tradeTenant();
  await tradePackage(t, 'CEIL', 'Ceilings', 1200);
  await tradePackage(t, 'GLZ', 'Glazing', null);
  const page = await asUser(userOf(t, 'admin'));
  const form = await openForm(page);
  const select = field(form, 'trade');
  expect(await select.evaluate((e) => e.tagName)).toBe('SELECT');
  expect(await select.locator('option').allTextContents()).toEqual(['—', 'Ceilings (usually 12%)', 'Glazing']);
  expect(await select.locator('option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value))).toEqual(['', 'Ceilings', 'Glazing']);
  await expect(form.getByText('Free text until somebody')).toHaveCount(0);
});

test('T-BOQ-126 · E1 Analyse a rate: required fields', async ({ asUser, testId }) => {
  const t = await estTenant();
  const page = await asUser(userOf(t, 'admin'));
  const form = await openForm(page);
  const posts = countActions(page);
  await fillRate(form, { ...GYPSUM_TYPED, itemName: '' });
  await submit(form).click();
  // the browser blocks it: Line item is required, and no request is sent
  expect(await field(form, 'itemName').evaluate((e) => (e as HTMLInputElement).validity.valueMissing)).toBe(true);
  await expect(field(form, 'itemName')).toBeFocused();
  await page.waitForTimeout(500);
  expect(posts.posts).toHaveLength(0);
  expect(await estimationCount(t)).toBe(0);

  // a blank Unit is blocked the same way
  await fillRate(form, { itemName: GYPSUM, uom: '' });
  await submit(form).click();
  expect(await field(form, 'uom').evaluate((e) => (e as HTMLInputElement).validity.valueMissing)).toBe(true);
  await expect(field(form, 'uom')).toBeFocused();
  // the same proven not-happened interval as the first half, before the posts are read
  await page.waitForTimeout(500);
  expect(posts.posts).toHaveLength(0);
  expect(await estimationCount(t)).toBe(0);

  // the API without `uom`
  const body = { itemName: `${GYPSUM} · ${testId}`, trade: 'Ceilings', materialCost: '6240', labourCost: '2875', equipmentCost: '410', overheadBp: 600, marginBp: 1500 };
  const res = await adminOf(t).post<{ code: string; details?: Array<{ path: string; reason: string }> }>(ESTIMATION, body);
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
  expect(res.body.details?.map((d) => d.path)).toEqual(['uom']);
  expect(await estimationCount(t)).toBe(0);
});

test('T-BOQ-127 · E2 Analyse a rate: a malformed factor, and a percent sign', { tag: ['@bug'] }, async ({ asUser }) => {
  const t = await estTenant();
  const page = await asUser(userOf(t, 'admin'));
  const form = await openForm(page);
  await fillRate(form, { ...GYPSUM_TYPED, materialCost: 'abc' });
  await submit(form).click();
  await waitAnswered(page, form);
  // D-16 (S4): the form's own label, and a text with no number at the front is told how a number is typed (plainRefusal)
  expect(await refusalTitle(form)).toBe('Material (A): type a number, like 4500.13');
  await expect(form.getByRole('alert').locator('p')).toHaveText('Nothing was saved.');
  expect(await estimationCount(t)).toBe(0);

  // the refusal wipes the form (CF-PRJ-13), so every field is typed again
  await fillRate(form, { ...GYPSUM_TYPED, overheadPct: '6%' });
  await submit(form).click();
  await waitAnswered(page, form);
  await bugOnPage(page, 'D-04', {
    symptom: async () => {
      expect(await refusalTitle(form)).toBe('Site overhead (%): "6%" is not a number');
      expect(await estimationCount(t)).toBe(0);
    },
    fixed: async () => {
      await expect(success(form)).toHaveText('Analysed and stored.');
      const [row] = await estimationNamed(t, GYPSUM);
      expect(row?.['overhead_bp']).toBe(600);
    },
  });
});

test('T-BOQ-128 · E3 Analyse a rate: all zeros are stored exactly', async ({ asUser }) => {
  const t = await estTenant();
  const page = await wide(await asUser(userOf(t, 'admin')));
  const form = await openForm(page);
  await fillRate(form, { ...GYPSUM_TYPED, materialCost: '0', labourCost: '0', equipmentCost: '0', overheadPct: '0', marginPct: '0' });
  await submit(form).click();
  await waitAnswered(page, form);
  await expect(success(form)).toHaveText('Analysed and stored.');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    const c = rowCells(libRow(page, GYPSUM));
    await expect(c.base, pass).toHaveText('₹0.00');
    await expect(c.direct, pass).toHaveText('₹0.00');
  }
  expect(await estimationNamed(t, GYPSUM)).toEqual([
    {
      id: expect.any(String),
      item_name: GYPSUM,
      trade: 'Ceilings',
      uom: 'sqft',
      material_cost: '0',
      labour_cost: '0',
      equipment_cost: '0',
      overhead_bp: 0,
      margin_bp: 0,
      base_rate: '0',
    },
  ]);
});

test('T-BOQ-129 · E3 Analyse a rate: an overhead over 1000% crashes', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(30_000);
  const t = await estTenant();
  const page = await asUser(userOf(t, 'admin'));
  const form = await openForm(page);
  await fillRate(form, { ...GYPSUM_TYPED, overheadPct: '1000.01' });
  await submit(form).click();
  await waitAnswered(page, form);
  // 100001 bp is above the contract's maximum of 100000
  expect(await estimationCount(t)).toBe(0);
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      // the form is still drawn, with a refusal alert beside it that names the field
      await expect(newForm(page)).toBeVisible();
      await expect(newForm(page).getByRole('alert')).toHaveCount(1);
      await expect(newForm(page).getByRole('alert')).toContainText(/Overhead/);
    },
  });
});

test('T-BOQ-130 · E3 Analyse a rate: a negative factor gets a message that names nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  const t = await estTenant();
  const page = await asUser(userOf(t, 'admin'));
  const form = await openForm(page);
  await fillRate(form, { ...GYPSUM_TYPED, materialCost: '-10' });
  await submit(form).click();
  await waitAnswered(page, form);
  expect(await estimationCount(t)).toBe(0);
  const res = await adminOf(t).post<{ code: string; details?: Array<{ path: string }> }>(ESTIMATION, {
    itemName: GYPSUM,
    trade: 'Ceilings',
    uom: 'sqft',
    materialCost: '-1000',
    labourCost: '2875',
    equipmentCost: '410',
    overheadBp: 600,
    marginBp: 1500,
  });
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
  await bugOnPage(page, 'CF-PRJ-18', {
    symptom: async () => {
      expect(await refusalTitle(form)).toMatch(SORRY);
    },
    fixed: async () => {
      // CF-PRJ-18: the refusal names the field by the label the person sees, which the form prints as "Material (A)"
      expect(await refusalTitle(form)).toBe('Material (A) cannot be negative');
    },
  });
});

test('T-BOQ-132 · E5 Rate analysis: the API is unreachable', async ({ asUser }) => {
  const t = await estTenant();
  const page = await asUser(userOf(t, 'admin'), 'web', { dead: true });
  await page.goto('/estimation?new=1');
  await expectUnreachable(page);
  await expect(newForm(page)).toHaveCount(0);
  await expect(page.getByText('Analyse rate', { exact: true })).toHaveCount(0);
  await expectNoCrash(page);
});

test('T-BOQ-133 · E7 Analyse a rate: a double click, then a duplicate name', { tag: ['@bug'] }, async ({ asUser }) => {
  const t = await estTenant();
  const page = await asUser(userOf(t, 'admin'));
  const form = await openForm(page);
  await fillRate(form, GYPSUM_TYPED);
  await elementHydrated(submit(form));
  await submit(form).dblclick();
  await waitAnswered(page, form);
  // one row, however many clicks reached the server
  await expect.poll(() => estimationCount(t)).toBe(1);
  await page.reload();
  await expect(libRows(page)).toHaveCount(1);
  await expect(sub(page)).toHaveText('1 line item analysed · base rates pre-tax, from four cost factors');

  // the same name and trade again (the form was wiped, so it is typed again)
  const again = await openForm(page);
  await fillRate(again, GYPSUM_TYPED);
  await submit(again).click();
  await waitAnswered(page, again);
  expect(await estimationCount(t)).toBe(1);
  await bugOnPage(page, 'D-16', {
    symptom: async () => {
      expect(await refusalTitle(again)).toMatch(/^an estimation item named Gypsum false ceiling, 12 mm already exists for that trade \(CONFLICT, request [\w-]+\)$/);
    },
    fixed: async () => {
      expect(await refusalTitle(again)).toBe('an estimation item named Gypsum false ceiling, 12 mm already exists for that trade');
    },
  });
});

test('T-BOQ-134 · E8 Analyse a rate: a refusal wipes the factors', { tag: ['@bug'] }, async ({ asUser }) => {
  const t = await estTenant();
  const page = await asUser(userOf(t, 'admin'));
  const form = await openForm(page);
  // overhead 7 and margin 12 differ from the form's own defaults (6 and 15), so a reset is told from a keep
  const typed = { ...GYPSUM_TYPED, labourCost: '28.755', overheadPct: '7', marginPct: '12', benchmark: 'CPWD DSR 2023' };
  await fillRate(form, typed);
  await submit(form).click();
  await waitAnswered(page, form);
  // the form names its fields by its own labels through plainRefusal (T-BOQ-134: "Labour (B)", with the rupee example), not the
  // parser's "Labour cost" and "(2 decimal places)"
  expect(await refusalTitle(form)).toBe('Labour (B): "28.755" has more precision than this field holds: rupees and paise, like 4500.13');
  expect(await estimationCount(t)).toBe(0);
  await bugOnPage(page, 'CF-PRJ-13', {
    symptom: async () => {
      expect(await rateValues(form)).toEqual({ itemName: '', trade: '', uom: '', benchmark: '', materialCost: '', labourCost: '', equipmentCost: '', overheadPct: '6', marginPct: '15' });
    },
    fixed: async () => {
      expect(await rateValues(form)).toEqual({
        itemName: typed.itemName,
        trade: typed.trade,
        uom: typed.uom,
        benchmark: typed.benchmark,
        materialCost: typed.materialCost,
        labourCost: typed.labourCost,
        equipmentCost: typed.equipmentCost,
        overheadPct: typed.overheadPct,
        marginPct: typed.marginPct,
      });
    },
  });
});
