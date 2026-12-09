import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { elementHydrated, formHydrated } from '../support/hydration';
import { isoDate, uniqueCode } from '../support/ids';
import {
  LA,
  LB,
  LC,
  actionAnswered,
  addLines,
  boqPath,
  bugOnPage,
  cells,
  countActions,
  estTenant,
  expectCrashPage,
  expectNoCrash,
  handedOverOn,
  holdActions,
  lineRow,
  linesTable,
  makeProject,
  open,
  ownVendor,
  poCount,
  poLines,
  poRows,
  tradePackage,
  userOf,
  vendor,
  vendorOption,
  type VendorRef,
} from './_helpers';

/** T-BOQ: the bulk bar's "Raise an order" drawer (`lines-table.tsx`, `forms.tsx` RaiseOrderFromBoq, `raisePurchaseOrderFromBoq`). */

const SUCCESS = (n: string, lines: number): string =>
  `${n} raised as a DRAFT for ${String(lines)} line(s). It has to go through the approval chain like any other order.`;

async function openTable(page: Page, projectId: string): Promise<void> {
  await open(page, boqPath(projectId));
  await elementHydrated(linesTable(page).locator('tbody tr.row-link').first());
}

function bar(page: Page): Locator {
  return page.locator('.bulkbar[role="region"]');
}

function drawer(page: Page): Locator {
  return page.getByRole('dialog', { name: /^Raise an order from/ });
}

function drawerForm(page: Page): Locator {
  return drawer(page).locator('form');
}

/** The drawer's own line boxes. */
function drawerBoxes(page: Page): Locator {
  return drawerForm(page).locator('input[type="checkbox"][name="boqItemId"]');
}

function drawerRefusal(page: Page): Locator {
  return drawerForm(page).locator('.notice.refused p');
}

function drawerSuccess(page: Page): Locator {
  return drawerForm(page).locator('.notice:not(.refused) p');
}

/** Tick lines on the table by description, then open the drawer. */
async function openDrawer(page: Page, descriptions: readonly string[]): Promise<void> {
  for (const d of descriptions) await cells(lineRow(page, d)).check.check();
  await bar(page).getByRole('button', { name: 'Raise an order' }).click();
  await expect(drawer(page)).toBeVisible();
}

/** Fill the drawer: tick every listed line (CF-PRJ-11), choose the vendor, set GST. */
async function fillDrawer(page: Page, v: VendorRef | null, gst: string | null): Promise<void> {
  const form = drawerForm(page);
  await formHydrated(form);
  const boxes = drawerBoxes(page);
  for (let i = 0; i < (await boxes.count()); i += 1) await boxes.nth(i).check();
  if (v !== null) await form.locator('select[name="vendorId"]').selectOption({ label: vendorOption(v) });
  if (gst !== null) await form.locator('input[name="gstPct"]').fill(gst);
}

async function raise(page: Page): Promise<void> {
  await actionAnswered(page, () => drawerForm(page).getByRole('button', { name: 'Raise a draft order' }).click());
}

test('T-BOQ-056 · Bulk "Raise an order" opens the drawer, and closing it keeps the selection', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA, LB, LC]);
  await vendor(tenant, 'V1');
  // the bar's "Raise an order" needs the Orders module and `create_po` (procurement's; the administrator holds it too since N-05)
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LA.description, LB.description]);
  await expect(drawer(page).locator('h5.ct')).toHaveText('Raise an order from 2 lines');
  await expect(drawer(page).locator('.drawer-h p.ps')).toHaveText('step 2 of 3');
  await expect(drawer(page).locator('.drawer-b > p.ps')).toContainText('Lines Ceilings 1, Glazing 1 — at the BOQ’s cost rates, never the client rate.');
  await drawer(page).getByRole('button', { name: 'Close' }).click();
  await expect(drawer(page)).toHaveCount(0);
  await expect(bar(page)).toHaveAttribute('aria-label', '2 selected');
  await bar(page).getByRole('button', { name: 'Raise an order' }).click();
  await expect(drawer(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(drawer(page)).toHaveCount(0);
  await expect(bar(page)).toHaveAttribute('aria-label', '2 selected');
});

test('T-BOQ-057 · The drawer lists only costed lines and says why', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA, LC]);
  await vendor(tenant, 'V1');
  // the bar's "Raise an order" needs the Orders module and `create_po` (procurement's; the administrator holds it too since N-05)
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LA.description, LC.description]);
  const rows = drawerForm(page).locator('table tbody tr');
  await expect(rows).toHaveCount(1);
  await expect(rows.locator('td')).toHaveText(['', 'Ceilings · 1', LA.description, '1,250.5 sqft', '₹118.25']);
  await expect(drawerForm(page).locator('p.muted')).toHaveText(['1 line is not listed because it has no cost rate. A purchase-order rate cannot be derived from a client rate.']);
});

test('T-BOQ-058 · A drawer holding only uncosted lines cannot submit', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LC]);
  await vendor(tenant, 'V1');
  // the bar's "Raise an order" needs the Orders module and `create_po` (procurement's; the administrator holds it too since N-05)
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LC.description]);
  await expect(drawerForm(page).getByText('No line here has a cost rate, so no order can be priced from one. Add cost rates first.')).toBeVisible();
  await expect(drawerForm(page).getByRole('button', { name: 'Raise a draft order' })).toBeDisabled();
  await expect(drawerBoxes(page)).toHaveCount(0);
});

test('T-BOQ-059 · The drawer with no active vendor', async ({ asUser, testId }) => {
  // Own tenant (rg-est): a tenant whose only vendor is V3, inactive. The pooled tenant has
  // active vendors, and the drawer reads every vendor in the tenant.
  const t = await estTenant();
  const p = await makeProject(t, testId);
  await addLines(t, p.id, [LA]);
  const v3 = await vendor(t, 'V3');
  // the bar's "Raise an order" needs the Orders module and `create_po` (procurement's; the administrator holds it too since N-05)
  const page = await asUser(userOf(t, 'proc'));
  await openTable(page, p.id);
  await openDrawer(page, [LA.description]);
  await expect(drawer(page).locator('.drawer-b')).toHaveText('No active vendor is registered, so no order can be raised. Register one first.');
  await expect(drawerForm(page)).toHaveCount(0);
  await expect(drawer(page).getByText(v3.name)).toHaveCount(0);
});

test('T-BOQ-060 · The drawer\'s lines arrive unticked', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA, LB]);
  const v1 = await vendor(tenant, 'V1');
  // the bar's "Raise an order" needs the Orders module and `create_po` (procurement's; the administrator holds it too since N-05)
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LA.description, LB.description]);
  await formHydrated(drawerForm(page));
  const ticked = await drawerBoxes(page).evaluateAll((els) => els.map((e) => (e as HTMLInputElement).checked));
  await drawerForm(page).locator('select[name="vendorId"]').selectOption({ label: vendorOption(v1) });
  await raise(page);
  await bugOnPage(page, 'CF-PRJ-11', {
    symptom: async () => {
      expect(ticked).toEqual([false, false]);
      await expect(drawerRefusal(page)).toHaveText('Select at least one BOQ line.');
      expect(await poCount(p.id)).toBe(0);
    },
    fixed: async () => {
      expect(ticked).toEqual([true, true]);
      const [po] = await poRows(p.id);
      await expect(drawerSuccess(page)).toHaveText(SUCCESS(String(po?.['number']), 2));
    },
  });
});

test('T-BOQ-061 · Flow: BOQ lines → select → raise order → draft PO linked to the lines', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const items = await addLines(tenant, p.id, [LA, LB]);
  const la = items.find((i) => i.description === LA.description);
  const lb = items.find((i) => i.description === LB.description);
  const v1 = await vendor(tenant, 'V1');
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LA.description, LB.description]);
  await fillDrawer(page, v1, '18');
  await raise(page);

  const pos = await poRows(p.id);
  expect(pos).toHaveLength(1);
  const po = pos[0] ?? {};
  const number = String(po['number']);
  expect(number).toMatch(/^PO-\d{4}$/);
  await expect(drawerSuccess(page)).toHaveText(SUCCESS(number, 2));
  expect({ ...po, id: undefined, number: undefined }).toEqual({
    id: undefined,
    number: undefined,
    state: 'draft',
    vendor_id: v1.id,
    project_id: p.id,
    taxable: '44854363',
    // 2661689 + 5412096: GST rounded per line
    gst: '8073785',
    gross: '52928148',
  });
  const lines = await poLines(String(po['id']));
  expect(lines.map((l) => [l['unit_rate'], l['quantity_micros'], l['gst_rate_bp'], l['boq_item_id']])).toEqual([
    ['11825', '1250500000', 1800, la?.id],
    ['348000', '86400000', 1800, lb?.id],
  ]);
  // each order line keeps its BOQ line's unit (O-01)
  expect(lines.map((l) => l['uom'])).toEqual([LA.uom, LB.uom]);

  await open(page, `/purchase-orders?q=${encodeURIComponent(number)}`);
  const row = page.getByRole('table', { name: 'Orders' }).locator('tbody tr').filter({ has: page.getByRole('link', { name: number, exact: true }) });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(v1.name);
  await expect(row.locator('.pill')).toHaveText('Draft');
  await page.reload();
  await expect(row).toHaveCount(1);
});

test('T-BOQ-062 · GST of 12.5% is sent in basis points', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const v1 = await vendor(tenant, 'V1');
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LA.description]);
  await fillDrawer(page, v1, '12.5');
  await raise(page);
  const [po] = await poRows(p.id);
  await expect(drawerSuccess(page)).toHaveText(SUCCESS(String(po?.['number']), 1));
  // 14787163 × 12.5% = 1848395.375, rounded down
  expect([po?.['taxable'], po?.['gst'], po?.['gross']]).toEqual(['14787163', '1848395', '16635558']);
  expect((await poLines(String(po?.['id']))).map((l) => l['gst_rate_bp'])).toEqual([1250]);
});

test('T-BOQ-063 · E1 Drawer: no vendor chosen', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  await vendor(tenant, 'V1');
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LA.description]);
  await fillDrawer(page, null, null);
  const actions = countActions(page);
  await drawerForm(page).getByRole('button', { name: 'Raise a draft order' }).click();
  const select = drawerForm(page).locator('select[name="vendorId"]');
  expect(await select.evaluate((el) => (el as HTMLSelectElement).matches(':invalid'))).toBe(true);
  await expect(select.locator('option:checked')).toHaveText('Choose…');
  expect(actions.posts).toHaveLength(0);
  expect(await poCount(p.id)).toBe(0);
});

test('T-BOQ-064 · E2 Drawer: a malformed or negative GST', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const v1 = await vendor(tenant, 'V1');
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LA.description]);
  for (const [gst, said] of [
    ['abc', 'GST rate: "abc" is not a number'],
    ['-5', 'GST rate: a rate must not be negative'],
  ] as const) {
    await fillDrawer(page, v1, gst);
    await raise(page);
    await expect(drawerRefusal(page)).toHaveText(said);
  }
  expect(await poCount(p.id)).toBe(0);
});

test('T-BOQ-065 · E3 Drawer: a GST above the contract ceiling crashes', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000);
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const v1 = await vendor(tenant, 'V1');
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LA.description]);
  // 10001% = 1000100 bp, above `basisPointsWire`'s maximum of 1000000
  await fillDrawer(page, v1, '10001');
  await drawerForm(page).getByRole('button', { name: 'Raise a draft order' }).click();
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i).or(drawerRefusal(page)).first()).toBeVisible();
  expect(await poCount(p.id)).toBe(0);
  await bugOnPage(page, 'CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(drawerRefusal(page)).toContainText('GST rate');
    },
  });
});

test('T-BOQ-066 · E4 Drawer: a role without `create_po` can raise an order', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const v1 = await vendor(tenant, 'V1');
  // a role holding `boq` without `create_po`: the designer (sales no longer holds `boq`: N-06, migration 0124)
  const page = await as('designer');
  await openTable(page, p.id);
  await cells(lineRow(page, LA.description)).check.check();
  const offered = (await bar(page).getByRole('button', { name: 'Raise an order' }).count()) === 1;
  if (offered) {
    await bar(page).getByRole('button', { name: 'Raise an order' }).click();
    await fillDrawer(page, v1, '18');
    await raise(page);
  }
  const before = await poCount(p.id);
  const res = await apiAs('zero').post('/api/v1/purchase-orders/from-boq', { projectId: p.id, vendorId: v1.id, boqItemIds: [String(la?.id)], gstRate: 1800 });
  await bugOnPage(page, 'N-01', {
    symptom: async () => {
      expect(offered).toBe(true);
      const pos = await poRows(p.id);
      await expect(drawerSuccess(page)).toHaveText(SUCCESS(String(pos[0]?.['number']), 1));
      expect(before).toBe(1);
      expect(res.status).toBe(201);
      expect(await poCount(p.id)).toBe(2);
    },
    fixed: async () => {
      expect(offered).toBe(false);
      expect(res.status).toBe(403);
      expect(await poCount(p.id)).toBe(0);
    },
  });
});

test('T-BOQ-067 · E7 Drawer: a double click raises one order', async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const v1 = await vendor(tenant, 'V1');
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LA.description]);
  await fillDrawer(page, v1, '18');
  await holdActions(page, 1_000);
  await drawerForm(page).getByRole('button', { name: 'Raise a draft order' }).dblclick();
  await expect(drawerSuccess(page)).toHaveCount(1);
  // an absence: a second order would be written within two held actions and a round trip
  await page.waitForTimeout(2_500);
  const pos = await poRows(p.id);
  expect(pos).toHaveLength(1);
  await expect(drawerSuccess(page)).toHaveText(SUCCESS(String(pos[0]?.['number']), 1));
});

test('T-BOQ-069 · E8 Drawer: a refusal resets the vendor and GST', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const v1 = await vendor(tenant, 'V1');
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LA.description]);
  const form = drawerForm(page);
  await formHydrated(form);
  // the lines left unticked on purpose: `.uncheck()` keeps this true once CF-PRJ-11 pre-ticks them
  const boxes = drawerBoxes(page);
  for (let i = 0; i < (await boxes.count()); i += 1) await boxes.nth(i).uncheck();
  await form.locator('select[name="vendorId"]').selectOption({ label: vendorOption(v1) });
  await form.locator('input[name="gstPct"]').fill('12.5');
  await raise(page);
  await expect(drawerRefusal(page)).toHaveText('Select at least one BOQ line.');
  const vendorNow = await form.locator('select[name="vendorId"]').inputValue();
  const gstNow = await form.locator('input[name="gstPct"]').inputValue();
  await bugOnPage(page, 'CF-PRJ-13', {
    symptom: async () => {
      expect([vendorNow, gstNow]).toEqual(['', '18']);
    },
    fixed: async () => {
      expect([vendorNow, gstNow]).toEqual([v1.id, '12.5']);
    },
  });
});

test('T-BOQ-070 · The drawer on a handed-over project: no bar or drawer is drawn, and the API refuses', async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  expect((await apiAs('admin').post(`/api/v1/projects/${p.id}/state`, { state: 'handed_over' })).status).toBe(200);
  const v1 = await vendor(tenant, 'V1');
  const page = await as('proc');
  // CF-PRJ-09 (this batch): canOrder is false on a project no longer worked, so no order can be started from its lines
  await open(page, boqPath(p.id));
  // T14: the banner's exact date, as boq-add reads it, not its shape
  await expect(page.locator('header.pgh + .notice strong.t')).toHaveText(`Read-only · handed over on ${String(await handedOverOn(p.id))}`);
  await expect(lineRow(page, LA.description)).toHaveCount(1);
  await elementHydrated(linesTable(page).locator('tbody tr.row-link').first());
  // nothing on a closed project is selected for anything: no check column, so no bar and no drawer (a review fix: the bar
  // offered only "Clear selection")
  await expect(lineRow(page, LA.description).locator('input[type="checkbox"]')).toHaveCount(0);
  await expect(bar(page)).toHaveCount(0);
  await expect(drawer(page)).toHaveCount(0);
  // T9: the keyboard selects nothing either: a focused row, Space, Ctrl+A and Shift+ArrowDown leave no bar and no selected row
  const first = linesTable(page).locator('tbody tr.row-link').first();
  await first.focus();
  await expect(first).toBeFocused();
  for (const key of ['Space', 'Control+a', 'Shift+ArrowDown']) {
    await page.keyboard.press(key);
    await expect(bar(page), key).toHaveCount(0);
    await expect(page.locator('main tr[aria-selected="true"]'), key).toHaveCount(0);
  }
  const res = await apiAs('proc').post<{ message: string }>('/api/v1/purchase-orders/from-boq', { projectId: p.id, vendorId: v1.id, boqItemIds: [String(la?.id)], gstRate: 1800 });
  expect(res.status).toBe(409);
  expect(res.body.message).toBe(
    `${p.code} has been handed over: snags, final bills and retention are still worked from it; nothing else can be raised or changed.`,
  );
  expect(await poCount(p.id)).toBe(0);
});

test('T-BOQ-071 · A BOQ line can be ordered twice, and the BOQ shows no ordered quantity', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const v1 = await vendor(tenant, 'V1');
  const v2 = await vendor(tenant, 'V2');
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LA.description]);
  await fillDrawer(page, v1, '18');
  await raise(page);
  await expect(drawerSuccess(page)).toHaveCount(1);
  await openTable(page, p.id);
  const heads = await linesTable(page).locator('thead th').allTextContents();
  const orderedCell = (await cells(lineRow(page, LA.description)).ordered.innerText()).trim();
  await openDrawer(page, [LA.description]);
  await bugOnPage(page, ['J-04', 'RPT-D-15'], {
    symptom: async () => {
      // a second raise is possible only while the line can still be ordered twice, so it is made here and not before the branch
      await fillDrawer(page, v2, '18');
      await raise(page);
      const pos = await poRows(p.id);
      expect(pos).toHaveLength(2);
      await expect(drawerSuccess(page)).toHaveText(SUCCESS(String(pos[1]?.['number']), 1));
      expect(heads.map((h) => h.trim())).toEqual(['Select', '#', 'Item', 'Quantity', 'Client rate', 'Cost rate', 'Amount', '']);
      const ordered = await db.many(`SELECT quantity_micros::text AS q FROM procurement.purchase_order_lines WHERE boq_item_id = $1`, [String(la?.id)]);
      // 200% of the BOQ quantity on order
      expect(ordered.map((r) => r['q'])).toEqual(['1250500000', '1250500000']);
    },
    fixed: async () => {
      // the line is fully on order, so the drawer offers nothing to raise (RPT-D-15): the sentence, a disabled submit, one order
      await expect(drawer(page)).toContainText('Ceilings · 1: 1,250.5 of 1,250.5 sqft already on order, so nothing is left to order on it.');
      await expect(drawerBoxes(page)).toHaveCount(0);
      await expect(drawerForm(page).getByRole('button', { name: 'Raise a draft order' })).toBeDisabled();
      const pos = await poRows(p.id);
      expect(pos).toHaveLength(1);
      expect(await db.value(`SELECT count(*)::int FROM procurement.purchase_order_lines WHERE boq_item_id = $1`, [String(la?.id)])).toBe(1);
      expect(heads.map((h) => h.trim())).toEqual(['Select', '#', 'Item', 'Quantity', 'Ordered', 'Client rate', 'Cost rate', 'Amount', '']);
      expect(orderedCell).toBe('1,250.5 sqft');
    },
  });
});

test('T-BOQ-072 · An order raised from the BOQ skips the vendor\'s agreed rate', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  // V1 of the plan, as a vendor of this test's own: its agreed rate must not overlap another test's
  const v = await ownVendor(tenant, testId, 'Prakashvahini Electricals');
  await tradePackage(tenant, 'CEIL', 'Ceilings', 1200);
  expectStatus(
    await apiAs('admin').post('/api/v1/purchase-orders/rate-contracts', {
      vendorId: v.id,
      number: uniqueCode('RC', testId, 40),
      title: 'Ceilings rates 2026-27',
      status: 'active',
      items: [{ tradeCode: 'CEIL', description: 'False ceiling – gypsum board', uom: 'sqft', contractRate: '11000', validFrom: isoDate(-30), validTo: isoDate(335) }],
    }),
    201,
    'agree a rate with the vendor',
  );
  const page = await as('proc');
  await openTable(page, p.id);
  await openDrawer(page, [LA.description]);
  await fillDrawer(page, v, '18');
  await raise(page);
  const [po] = await poRows(p.id);
  const poId = String(po?.['id']);
  await expect(drawerSuccess(page)).toHaveText(SUCCESS(String(po?.['number']), 1));
  const lines = await poLines(poId);
  const deviations = expectStatus(
    await apiAs('proc').get<{ items: Array<{ purchaseOrderId: string; excessBp: number }> }>(`/api/v1/purchase-orders/rate-deviations?purchaseOrderId=${poId}`),
    200,
    'read the rate deviations',
  );
  await open(page, `/purchase-orders/${poId}`);
  await bugOnPage(page, 'RPT-D-24', {
    symptom: async () => {
      expect(lines.map((l) => l['trade_code'])).toEqual([null]);
      expect(deviations.items).toEqual([]);
      await expect(page.getByText('No agreed rate', { exact: true })).toBeVisible();
    },
    fixed: async () => {
      expect(deviations.items.map((d) => d.excessBp)).toEqual([750]);
      await expect(page.getByText('7.5% above')).toBeVisible();
    },
  });
});

test('T-BOQ-073 · No line offers "order this line"', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  // the bar's "Raise an order" needs the Orders module and `create_po` (procurement's; the administrator holds it too since N-05)
  const page = await as('proc');
  await openTable(page, p.id);
  const row = lineRow(page, LA.description);
  const actionCell = await cells(row).actions.locator('a, button').allTextContents();
  const kebab = await cells(row).kebab.locator('.row-acts').locator('a, button').allTextContents();
  await bugOnPage(page, 'CF-TST-04', {
    symptom: async () => {
      expect(actionCell).toEqual(['Edit', 'Delete']);
      expect(kebab).toEqual(['Edit', 'Delete']);
      // "Raise an order" exists only in the bulk bar, which is drawn only after a tick
      await expect(bar(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Raise an order' })).toHaveCount(0);
    },
    fixed: async () => {
      expect([...actionCell, ...kebab]).toContain('Raise an order');
    },
  });
});

