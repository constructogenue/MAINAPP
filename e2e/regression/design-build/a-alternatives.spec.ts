import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import {
  OPTIMA_PLUS,
  S1,
  S2,
  approvedSelection,
  asApi,
  cellsOf,
  decideSubstitutionApi,
  expectConfirmation,
  expectCrashPage,
  expectNotThrottled,
  expectOwnRefusal,
  expectServerRefusal,
  expectStateRefusal,
  field,
  formIn,
  listSelections,
  makeProject,
  open,
  pathOf,
  press,
  principalId,
  proposeSubstitutionApi,
  rowsOf,
  sectionOf,
  selectionRow,
  substitutionRows,
  successOf,
  userOf,
  doubleClickOrdered,
} from './_helpers-a';

/**
 * T-DB-107 to 126 and 129: a frozen selection's alternatives (`selections/page.tsx`, `forms.tsx`, `actions.ts`).
 * The zero-role rows (T-DB-114, 124) are in `a-design-build.api.spec.ts`.
 *
 * Plan deviation: the "Instead of" cell prints the selection's model, or its item name when the model is empty
 * (`room-selections.ts` `proposeSubstitution`); T-DB-123 counts the cards on the Variations page (`div.variation`) beside the
 * `change_orders` rows. The plan's watch on `projects.original_value` is not asserted: a variation moves the contract's current
 * value and never the original, so that figure cannot move on either branch of this row.
 */

const PROPOSE_ALT = 'Propose an alternative';
const RECORD = 'Record';

interface AltFields {
  proposedSpec: string;
  reason: string;
  priceDelta: string;
  leadTimeDeltaDays: string;
}

/** A selection's row in the "Selections" table. */
function rowOf(page: Page, item: string): Locator {
  return rowsOf(sectionOf(page, 'Selections')).filter({ has: page.locator('td:nth-child(2)', { hasText: item }) });
}

/** The alternative-proposing form of an approved row, hydrated. */
async function altForm(page: Page, item: string): Promise<Locator> {
  return formIn(rowOf(page, item), PROPOSE_ALT);
}

const proposeButton = (form: Locator): Locator => form.getByRole('button', { name: PROPOSE_ALT, exact: true });

async function fillAlt(form: Locator, direction: 'more' | 'less', v: Partial<AltFields>): Promise<void> {
  await field(form, 'direction').selectOption(direction);
  for (const [name, value] of Object.entries(v)) await field(form, name).fill(value);
}

const OPTIMA_TYPED: AltFields = { proposedSpec: 'Featherlite Optima Plus', reason: 'Optima discontinued by the maker', priceDelta: '2,500', leadTimeDeltaDays: '7' };

/** The "Alternatives waiting for a decision" table's row of a proposed spec. */
function waitingRow(page: Page, spec: string): Locator {
  return rowsOf(sectionOf(page, 'Alternatives waiting for a decision')).filter({ has: page.locator('td:nth-child(3)', { hasText: spec }) });
}

async function decideAltForm(page: Page, spec: string): Promise<Locator> {
  return formIn(waitingRow(page, spec), RECORD);
}

const recordButton = (form: Locator): Locator => form.getByRole('button', { name: RECORD, exact: true });

const waitingNotice = (page: Page): Locator => page.locator('main .notice:not(.warn):not(.refused):not(.info) strong');

/** S1 approved with the plan's pending "+₹2,500, 7 days later" alternative. */
async function s1WithPending(admin: ReturnType<typeof asApi>, projectId: string): Promise<{ s1: string; sub: string }> {
  const s1 = await approvedSelection(admin, projectId, S1);
  const sub = await proposeSubstitutionApi(admin, s1, OPTIMA_PLUS);
  return { s1, sub };
}

test('T-DB-107 · Propose a costlier alternative on an approved item', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await approvedSelection(admin, p1.id, S1);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await altForm(page, S1.itemName);
  await fillAlt(form, 'more', OPTIMA_TYPED);
  await press(page, proposeButton(form));
  await expect(successOf(form)).toHaveText('Proposed. It changes nothing until somebody approves it.');

  const check = async (): Promise<void> => {
    await expect(waitingNotice(page)).toHaveText('1 alternative waiting for a decision.');
    const waiting = sectionOf(page, 'Alternatives waiting for a decision');
    await expect(rowsOf(waiting)).toHaveCount(1);
    expect((await cellsOf(rowsOf(waiting).first())).slice(0, 5)).toEqual([
      'Task chair, mesh back',
      'Featherlite Optima',
      'Featherlite Optima Plus Optima discontinued by the maker',
      '+ ₹2,500.00',
      '7 days later',
    ]);
    const cells = await cellsOf(rowOf(page, S1.itemName));
    expect(cells[1]).toBe('Task chair, mesh back Featherlite Optima 1 alternative proposed');
    expect(cells[2]).toBe('₹18,750.00');
  };
  await check();
  expect(await substitutionRows(tenant, s1)).toMatchObject([
    { original_spec: 'Featherlite Optima', proposed_spec: 'Featherlite Optima Plus', reason: 'Optima discontinued by the maker', price_delta_paise: '250000', lead_time_delta_days: 7, status: 'pending' },
  ]);
  expect(await selectionRow(tenant, s1)).toMatchObject({ unit_price_paise: '1875000', model_sku: 'Featherlite Optima' });
  await page.reload();
  await check();
});

test('T-DB-108 · Propose a cheaper alternative that arrives sooner', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s2 = await approvedSelection(admin, p1.id, S2);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await altForm(page, S2.itemName);
  await fillAlt(form, 'less', { proposedSpec: 'Brasswerk Halo Mini', priceDelta: '500', leadTimeDeltaDays: '-3' });
  await press(page, proposeButton(form));
  await expect(successOf(form)).toHaveText('Proposed. It changes nothing until somebody approves it.');
  const check = async (): Promise<void> => {
    const cells = await cellsOf(waitingRow(page, 'Brasswerk Halo Mini'));
    expect(cells.slice(0, 5)).toEqual(['Pendant light, brass', 'Brasswerk Halo', 'Brasswerk Halo Mini', '− ₹500.00', '3 days sooner']);
  };
  await check();
  expect(await substitutionRows(tenant, s2)).toMatchObject([{ price_delta_paise: '-50000', lead_time_delta_days: -3, status: 'pending' }]);
  await page.reload();
  await check();
});

test('T-DB-109 · A second pending alternative on the same item is refused', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const { s1 } = await s1WithPending(admin, p1.id);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await altForm(page, S1.itemName);
  await fillAlt(form, 'more', { proposedSpec: 'Featherlite Optima Max', priceDelta: '4,000', leadTimeDeltaDays: '0' });
  await press(page, proposeButton(form));
  await expectStateRefusal(form, 'There is already an alternative waiting for a decision on this item.');
  await expect(form.locator('.notice.bad p')).toHaveText('Nothing was saved.');
  const rows = await substitutionRows(tenant, s1);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ proposed_spec: 'Featherlite Optima Plus', status: 'pending' });
});

test('T-DB-110 · E1 Propose an alternative: no specification', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await approvedSelection(admin, p1.id, S1);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await altForm(page, S1.itemName);
  let posts = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.headers()['next-action'] !== undefined) posts += 1;
  });
  await fillAlt(form, 'more', { reason: 'Optima discontinued by the maker' });
  await proposeButton(form).click();
  expect(await field(form, 'proposedSpec').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
  await expect(form.locator('.notice')).toHaveCount(0);
  expect(posts, 'no request was sent').toBe(0);
  expect(await substitutionRows(tenant, s1)).toEqual([]);
});

test('T-DB-111 · E2 Propose an alternative: an amount that is not money', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await approvedSelection(admin, p1.id, S1);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await altForm(page, S1.itemName);
  await fillAlt(form, 'more', { proposedSpec: 'Featherlite Optima Plus', priceDelta: '2.5k' });
  await press(page, proposeButton(form));
  // the parser's own sentence, naming the field as the screen labels it (CF-RG-102)
  await expectOwnRefusal(form, 'Price difference: "2.5k" is not a number. Type the amount in figures, for example 2,50,000.00');
  await expect(form.locator('.notice.bad p')).toHaveText('Nothing was saved.');
  expect(await substitutionRows(tenant, s1)).toEqual([]);
});

test('T-DB-112 · E3 "Costs less" with a typed minus crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000); // plan conventions §5: a crash row gets 30 s (these run in 3 to 11 s)
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await approvedSelection(admin, p1.id, S1);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await altForm(page, S1.itemName);
  await fillAlt(form, 'less', { proposedSpec: 'Featherlite Optima Lite', priceDelta: '-500' });
  await press(page, proposeButton(form));
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    // the delta is built as `--50000`, which the contract's signed-amount pattern refuses before the request is sent
    symptom: async () => {
      await expectCrashPage(page);
      expect(await substitutionRows(tenant, s1)).toEqual([]);
    },
    fixed: async () => {
      await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toHaveCount(0);
      // refused ("type the difference without a sign"), or read as a saving of 500 rupees
      if ((await form.getByRole('alert').count()) > 0) {
        expect(await substitutionRows(tenant, s1)).toEqual([]);
      } else {
        expect(await substitutionRows(tenant, s1)).toMatchObject([{ price_delta_paise: '-50000' }]);
        await expect(waitingRow(page, 'Featherlite Optima Lite').locator('td:nth-child(4)')).toHaveText('− ₹500.00');
      }
    },
  });
});

test('T-DB-113 · E3 Propose an alternative: days beyond ±520, or 1e3', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000); // plan conventions §5: a crash row gets 30 s (these run in 3 to 11 s)
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await approvedSelection(admin, p1.id, S1);
  const page = await as('admin');
  for (const days of ['600', '1e3']) {
    await open(page, pathOf(p1.id, 'selections'));
    const form = await altForm(page, S1.itemName);
    await fillAlt(form, 'more', { proposedSpec: 'Featherlite Optima Plus', leadTimeDeltaDays: days });
    await press(page, proposeButton(form));
    await expectNotThrottled(page);
    await bug('CF-PRJ-12', {
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toHaveCount(0);
        await expect(form.getByRole('alert')).toBeVisible();
        await expect(form.locator('.notice.bad p')).toContainText('Nothing was saved.');
      },
    });
    expect(await substitutionRows(tenant, s1), days).toEqual([]);
  }
});

test('T-DB-115 · E6 Propose an alternative on an item that already has one waiting', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await approvedSelection(admin, p1.id, S1);
  const b = await as('admin');
  await open(b, pathOf(p1.id, 'selections'));
  const form = await altForm(b, S1.itemName);
  // A proposes first (through the API: the stale tab is B's)
  await proposeSubstitutionApi(admin, s1, OPTIMA_PLUS);
  await fillAlt(form, 'more', { proposedSpec: 'Featherlite Optima Max', priceDelta: '4,000', leadTimeDeltaDays: '0' });
  await press(b, proposeButton(form));
  await expectStateRefusal(form, 'There is already an alternative waiting for a decision on this item.');
  const rows = await substitutionRows(tenant, s1);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ proposed_spec: 'Featherlite Optima Plus', status: 'pending' });
});

test('T-DB-116 · E7 Propose an alternative: a double click proposes one', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await approvedSelection(admin, p1.id, S1);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await altForm(page, S1.itemName);
  await fillAlt(form, 'more', OPTIMA_TYPED);
  // a second POST, if the browser sends one, is held until the first answer is drawn and the first write is read
  const { sent } = await doubleClickOrdered(page, proposeButton(form), async () => {
    await expect(waitingRow(page, 'Featherlite Optima Plus')).toHaveCount(1);
    expect(await substitutionRows(tenant, s1)).toHaveLength(1);
  });
  expect([1, 2]).toContain(sent);
  // one pending row per item is a unique index, so a second POST writes nothing
  const rows = await substitutionRows(tenant, s1);
  expect(rows, `${String(sent)} POST(s) were sent; a double click must propose one alternative`).toHaveLength(1);
  expect(rows[0]).toMatchObject({ status: 'pending' });
  // the plan: one success notice. A second POST's refusal would replace it in the form, and that fails here, loudly
  await expect(form.locator('.notice'), `${String(sent)} POST(s) were sent: the form must end on its one success notice`).toHaveCount(1);
  await expect(successOf(form)).toHaveText('Proposed. It changes nothing until somebody approves it.');
  await page.reload();
  await expect(rowsOf(sectionOf(page, 'Alternatives waiting for a decision'))).toHaveCount(1);
});

test('T-DB-117 · E8 Propose an alternative: a refusal wipes it', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await s1WithPending(admin, p1.id);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await altForm(page, S1.itemName);
  const typed = { proposedSpec: 'Featherlite Optima Max', reason: 'A taller back', priceDelta: '4,000', leadTimeDeltaDays: '3' };
  await fillAlt(form, 'more', typed);
  await press(page, proposeButton(form));
  await expectStateRefusal(form, 'There is already an alternative waiting for a decision on this item.');
  await expectNotThrottled(page);
  await bug('CF-PRJ-13', {
    symptom: async () => {
      await expect(field(form, 'proposedSpec')).toHaveValue('');
      await expect(field(form, 'reason')).toHaveValue('');
    },
    fixed: async () => {
      for (const [name, value] of Object.entries(typed)) await expect(field(form, name), name).toHaveValue(value);
    },
  });
});

test('T-DB-118 · Approving an alternative applies the price once', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const adminId = await principalId(tenant, userOf(tenant, 'admin'));
  const { s1, sub } = await s1WithPending(admin, p1.id);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await decideAltForm(page, 'Featherlite Optima Plus');
  await field(form, 'approve').selectOption('yes');
  await press(page, recordButton(form));
  await expect(sectionOf(page, 'Alternatives waiting for a decision')).toHaveCount(0);
  // the difference is raised as a draft variation too (J-09), the project's first
  await expectConfirmation(page, 'Approved. The unit price is now ₹21,250.00. VO-01 is raised as a draft variation for the difference.');

  const check = async (): Promise<void> => {
    const cells = await cellsOf(rowOf(page, S1.itemName));
    expect(cells[2]).toBe('₹21,250.00');
    expect(cells[1]).toBe('Task chair, mesh back Featherlite Optima Plus 1 alternative proposed');
    await expect(sectionOf(page, 'Alternatives waiting for a decision')).toHaveCount(0);
  };
  await check();
  expect(await selectionRow(tenant, s1)).toMatchObject({ unit_price_paise: '2125000', model_sku: 'Featherlite Optima Plus' });
  expect(await substitutionRows(tenant, s1)).toMatchObject([{ id: sub, status: 'approved', decided_by: adminId }]);
  await page.reload();
  await check();
});

test('T-DB-119 · Refusing an alternative changes nothing', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const { s1, sub } = await s1WithPending(admin, p1.id);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await decideAltForm(page, 'Featherlite Optima Plus');
  await field(form, 'approve').selectOption('no');
  await press(page, recordButton(form));
  await expect(sectionOf(page, 'Alternatives waiting for a decision')).toHaveCount(0);
  await expectConfirmation(page, 'Refused. Nothing changed.');
  const check = async (): Promise<void> => {
    const cells = await cellsOf(rowOf(page, S1.itemName));
    expect(cells[1]).toBe('Task chair, mesh back Featherlite Optima 1 alternative proposed');
    expect(cells[2]).toBe('₹18,750.00');
  };
  await check();
  expect(await substitutionRows(tenant, s1)).toMatchObject([{ id: sub, status: 'rejected' }]);
  expect(await selectionRow(tenant, s1)).toMatchObject({ unit_price_paise: '1875000', model_sku: 'Featherlite Optima' });
  await page.reload();
  await check();
});

test('T-DB-120 · The alternative\'s Decision opens on "Approve"', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await s1WithPending(admin, p1.id);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await decideAltForm(page, 'Featherlite Optima Plus');
  const selected = await field(form, 'approve').evaluate((el) => (el as HTMLSelectElement).selectedOptions[0]?.textContent ?? '');
  const value = await field(form, 'approve').inputValue();
  await expectNotThrottled(page);
  await bug('CF-PRJ-23', {
    symptom: async () => {
      expect([value, selected]).toEqual(['yes', 'Approve — apply the price change']);
    },
    fixed: async () => {
      expect([value, selected]).toEqual(['', 'Choose…']);
    },
  });
});

test('T-DB-121 · A saving larger than the price is refused and nothing moves', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s2 = await approvedSelection(admin, p1.id, S2);
  const sub = await proposeSubstitutionApi(admin, s2, { proposedSpec: 'Brasswerk Halo Mini', priceDeltaPaise: '-700000', leadTimeDeltaDays: 0 });
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await decideAltForm(page, 'Brasswerk Halo Mini');
  await field(form, 'approve').selectOption('yes');
  await press(page, recordButton(form));
  await expectServerRefusal(
    form,
    'That saving is larger than the item costs, which would make its price negative. Check the delta against the price on the selection.',
    'VALIDATION_FAILED',
  );
  await expect(form.locator('.notice.bad p')).toHaveText('Nothing was saved.');
  // the whole transaction was rolled back: the price, the model and the substitution's own state
  expect(await selectionRow(tenant, s2)).toMatchObject({ unit_price_paise: '640000', model_sku: 'Brasswerk Halo' });
  expect(await substitutionRows(tenant, s2)).toMatchObject([{ id: sub, status: 'pending', decided_by: null, decided_at: null }]);
  await page.reload();
  await expect(waitingRow(page, 'Brasswerk Halo Mini')).toHaveCount(1);
});

test('T-DB-122 · Approving an alternative for an unpriced selection invents a price', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s3 = await approvedSelection(admin, p1.id, { itemName: 'Clickflow stool', roomLabel: 'Pantry' });
  await proposeSubstitutionApi(admin, s3, { proposedSpec: 'Clickflow stool, wide', priceDeltaPaise: '50000' });
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  expect((await cellsOf(rowOf(page, 'Clickflow stool')))[2]).toBe('—');
  const form = await decideAltForm(page, 'Clickflow stool, wide');
  await field(form, 'approve').selectOption('yes');
  await press(page, recordButton(form));
  await expectNotThrottled(page);
  // the committed row is what is read, then the reloaded page
  const row = await selectionRow(tenant, s3);
  await bug('CF-PRJ-03', {
    // `room-selections.ts` decideSubstitution: `COALESCE(unit_price_paise, 0) + delta` turns "price not known" into the delta
    symptom: async () => {
      expect(row['unit_price_paise']).toBe('50000');
      await page.reload();
      expect((await cellsOf(rowOf(page, 'Clickflow stool')))[2]).toBe('₹500.00');
    },
    fixed: async () => {
      expect(row['unit_price_paise']).toBeNull();
      await page.reload();
      expect((await cellsOf(rowOf(page, 'Clickflow stool')))[2]).toBe('—');
    },
  });
});

test('T-DB-123 · A costlier alternative drops its delay and raises no variation', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const { s1, sub } = await s1WithPending(admin, p1.id);
  const changeOrders = async (): Promise<number> =>
    Number(await db.value(`SELECT count(*)::int FROM projects.change_orders WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, p1.id]));
  expect(await changeOrders()).toBe(0);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await decideAltForm(page, 'Featherlite Optima Plus');
  await field(form, 'approve').selectOption('yes');
  await press(page, recordButton(form));
  await expect(sectionOf(page, 'Alternatives waiting for a decision')).toHaveCount(0);
  const cells = await cellsOf(rowOf(page, S1.itemName));
  expect(cells[2]).toBe('₹21,250.00');
  expect(await substitutionRows(tenant, s1)).toMatchObject([{ id: sub, status: 'approved' }]);
  await open(page, pathOf(p1.id, 'change-orders'));
  // the page rendered before its cards are counted
  await expect(page.locator('main header.pgh h1.pt')).toHaveText('Variations');
  const variations = await page.locator('main div.variation').count();
  const row = await selectionRow(tenant, s1);
  await expectNotThrottled(page);
  await bug('J-09', {
    symptom: async () => {
      expect(cells[3]).toBe('14 weeks');
      expect(cells[1]).toBe('Task chair, mesh back Featherlite Optima Plus 1 alternative proposed');
      expect(row).toMatchObject({ lead_time_weeks: 14, item_name: 'Task chair, mesh back', model_sku: 'Featherlite Optima Plus' });
      expect(await changeOrders()).toBe(0);
      expect(variations).toBe(0);
    },
    fixed: async () => {
      expect(cells[3]).toBe('15 weeks');
      // 250,000 paise a unit over 14 units
      expect(await db.many(`SELECT cost_impact::text AS cost_impact FROM projects.change_orders WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, p1.id])).toEqual([{ cost_impact: '3500000' }]);
    },
  });
});

test('T-DB-125 · E6 Decide an alternative from a stale tab applies once', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const { s1, sub } = await s1WithPending(admin, p1.id);
  const b = await as('admin');
  await open(b, pathOf(p1.id, 'selections'));
  const form = await decideAltForm(b, 'Featherlite Optima Plus');
  // A approves (through the API: the stale tab is B's)
  // the price difference is raised as a draft variation in the same step (J-09); this project has none yet, so it is VO-01
  expect(await decideSubstitutionApi(admin, sub, true)).toEqual({ applied: true, newUnitPricePaise: '2125000', variationNumber: 'VO-01' });
  await field(form, 'approve').selectOption('yes');
  await press(b, recordButton(form));
  await expectStateRefusal(form, 'That alternative was already approved.');
  await expect(form.locator('.notice.bad p')).toHaveText('Nothing was saved.');
  expect(await selectionRow(tenant, s1), 'applied once, not twice').toMatchObject({ unit_price_paise: '2125000', model_sku: 'Featherlite Optima Plus' });
  expect(await substitutionRows(tenant, s1)).toMatchObject([{ id: sub, status: 'approved' }]);
});

test('T-DB-126 · E7 Decide an alternative: a double click applies once', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const { s1 } = await s1WithPending(admin, p1.id);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  const form = await decideAltForm(page, 'Featherlite Optima Plus');
  await field(form, 'approve').selectOption('yes');
  const { sent } = await doubleClickOrdered(page, recordButton(form), async () => {
    await expect(sectionOf(page, 'Alternatives waiting for a decision')).toHaveCount(0);
  });
  // the difference is raised as a draft variation too (J-09), the project's first
  await expectConfirmation(page, 'Approved. The unit price is now ₹21,250.00. VO-01 is raised as a draft variation for the difference.');
  // a second POST finds the alternative approved and is refused: the price moves once whatever the browser sent
  expect(await selectionRow(tenant, s1), `${String(sent)} POST(s) were sent`).toMatchObject({ unit_price_paise: '2125000' });
  const selections = await listSelections(admin, p1.id);
  expect(selections[0]?.unitPricePaise).toBe('2125000');
  await page.reload();
  expect((await cellsOf(rowOf(page, S1.itemName)))[2]).toBe('₹21,250.00');
});

test('T-DB-129 · L6 Alternatives: a new pending alternative joins the waiting table', async ({ tenant, as, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  await s1WithPending(admin, p1.id);
  const s2 = await approvedSelection(admin, p1.id, S2);
  const page = await as('admin');
  await open(page, pathOf(p1.id, 'selections'));
  await expect(waitingNotice(page)).toHaveText('1 alternative waiting for a decision.');
  const form = await altForm(page, S2.itemName);
  await fillAlt(form, 'less', { proposedSpec: 'Brasswerk Halo Mini', priceDelta: '500', leadTimeDeltaDays: '0' });
  await press(page, proposeButton(form));
  await expect(rowsOf(sectionOf(page, 'Alternatives waiting for a decision'))).toHaveCount(2);
  const check = async (): Promise<void> => {
    await expect(waitingNotice(page)).toHaveText('2 alternatives waiting for a decision.');
    await expect(rowsOf(sectionOf(page, 'Alternatives waiting for a decision'))).toHaveCount(2);
    expect((await cellsOf(rowOf(page, S2.itemName)))[1]).toBe('Pendant light, brass Brasswerk Halo 1 alternative proposed');
  };
  await check();
  expect(await substitutionRows(tenant, s2)).toMatchObject([{ proposed_spec: 'Brasswerk Halo Mini', status: 'pending' }]);
  await page.reload();
  await check();
});
