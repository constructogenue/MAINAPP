import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { elementHydrated } from '../support/hydration';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import {
  ESTIMATION,
  PROVISION,
  adminOf,
  bugOnPage,
  clearEstimation,
  clearRateViews,
  countActions,
  crumbs,
  emptyPanel,
  emptyTitle,
  estTenant,
  estimationCount,
  expectNoCrash,
  expectUnreachable,
  holdActions,
  navLink,
  open,
  openNavSection,
  resetRateColumns,
  tradePackage,
  tradeTenant,
  userOf,
  waitAnswered,
} from './_helpers';
import {
  GYPSUM,
  GYPSUM_TYPED,
  chips,
  deleteButton,
  deleteRow,
  fillRate,
  freshLibrary,
  headers,
  libNames,
  libRow,
  libRows,
  library,
  expectPager,
  wide,
  listTitle,
  viewsOpener,
  openForm,
  pagerCount,
  pagerLink,
  seedItems,
  sub,
  submit,
} from './_estimation';

/**
 * T-BOQ-122, 123, 135…143 and 149: the rate library's list (`estimation/page.tsx`).
 *
 * Tenant: `estTenant` (no trade packages), emptied before each test along with the admin's
 * column choice and saved views (`freshLibrary`); the one row that needs a trade list
 * (T-BOQ-138 only) uses `tradeTenant`. The names are the plan's.
 *
 * Plan deviation, written once: a server action's status is not visible from the
 * browser, so where a row names the API's status behind a click (204, 404) the screen and
 * the database are asserted, and the same call is made to the API directly.
 */

test.describe.configure({ mode: 'default' });

test.beforeAll(async () => {
  test.setTimeout(PROVISION * 2);
  await estTenant();
  await tradeTenant();
});

test.beforeEach(async () => {
  await freshLibrary();
});

const BACK_PAINTED = 'Back-painted glass';
const BAFFLE = 'Metal baffle ceiling, 100 mm';
/** The pager's default page size when the address names none. */
const PER_PAGE = 50;

/** The trade tenant, with its packages, an empty library and the admin's default columns. */
async function trades() {
  const t = await tradeTenant();
  await tradePackage(t, 'CEIL', 'Ceilings', 1200);
  await tradePackage(t, 'GLZ', 'Glazing', null);
  await clearEstimation(t);
  await resetRateColumns(t);
  await clearRateViews(t);
  return t;
}

test('T-BOQ-122 · Rate analysis renders empty', async ({ asUser }) => {
  const t = await estTenant();
  const page = await wide(await asUser(userOf(t, 'admin')));
  await open(page, '/estimation');
  await expect(crumbs(page)).toHaveText(['Sales']);
  await expect(listTitle(page)).toHaveText('All rate analyses');
  await expect(sub(page)).toHaveText('0 line items analysed · base rates pre-tax, from four cost factors');
  await expect(emptyTitle(page)).toHaveText('No rate analysed yet');
  await expect(emptyPanel(page)).toContainText('Build the first one from its four cost factors, and quote it the same way every time.');
  await expect(emptyPanel(page).getByRole('link', { name: 'Analyse a rate' })).toHaveAttribute('href', '/estimation?new=1#analyse');
  // no toolbar, no pager, no table
  await expect(page.locator('main .lv-q')).toHaveCount(0);
  await expect(page.locator('main .pager')).toHaveCount(0);
  await expect(library(page)).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'What a base rate is' })).toBeVisible();
  const listed = expectStatus(await adminOf(t).get<{ count: number; items: unknown[] }>(ESTIMATION), 200, 'list the library');
  expect(listed.count).toBe(0);
  expect(listed.items).toEqual([]);
  expect(await estimationCount(t)).toBe(0);
});

test('T-BOQ-123 · Rate analysis for roles that hold `estimation`, and for zero-role', { tag: ['@bug'] }, async ({ asUser }) => {
  const t = await estTenant();
  await seedItems(t, [
    { itemName: GYPSUM, trade: 'Ceilings' },
    { itemName: BACK_PAINTED, trade: 'Glazing' },
  ]);
  for (const role of ['sales', 'designer'] as const) {
    await test.step(role, async () => {
      const page = await wide(await asUser(userOf(t, role)));
      await open(page, '/');
      await openNavSection(page, 'Sales');
      // the library is not drawn in the menu (CF-TST-01): it is reached by its address
      await expect(navLink(page, 'Rate analysis')).toHaveCount(0);
      await open(page, '/estimation');
      await expect(sub(page)).toHaveText('2 line items analysed · base rates pre-tax, from four cost factors');
      await expect(libRows(page)).toHaveCount(2);
      // ordered by trade, then name: Ceilings before Glazing
      await expect.poll(() => libNames(page)).toEqual([GYPSUM, BACK_PAINTED]);
      await page.context().close();
    });
  }
  const zeroPage = await asUser(userOf(t, 'zero'));
  await open(zeroPage, '/');
  // the half that holds today: the sidebar draws no Rate analysis for a login holding no role
  await expect(navLink(zeroPage, 'Rate analysis')).toHaveCount(0);
  await open(zeroPage, '/estimation');
  const res = await api(userOf(t, 'zero')).get<{ count?: number }>(ESTIMATION);
  await bugOnPage(zeroPage, 'N-01', {
    symptom: async () => {
      await expect(libRows(zeroPage)).toHaveCount(2);
      expect(res.status).toBe(200);
      expect(res.body.count).toBe(2);
    },
    fixed: async () => {
      expect(res.status).toBe(403);
      await expect(libRows(zeroPage)).toHaveCount(0);
      const refusals = zeroPage.locator('main [role="alert"]');
      await expect(refusals).toHaveCount(1);
      // a screen whose module the role does not reach draws "Not here"; "Refused" is for an action not held (N-01's Expected,
      // `apps/web/lib/routes.ts`, test-plan.md "Refusals"): zero holds no module at all
      await expect(refusals).toContainText('Not here');
    },
  });
});

test('T-BOQ-135 · Delete a rate analysis', { tag: ['@bug'] }, async ({ asUser }) => {
  const t = await estTenant();
  const [gypsum, glass] = await seedItems(t, [
    { itemName: GYPSUM, trade: 'Ceilings' },
    { itemName: BACK_PAINTED, trade: 'Glazing' },
  ]);
  // CF-RG-35: at the suite's default 1280-wide window the list is under 1100 px, where every
  // priority-3 column drops (styles.css `@container (width < 1100px)`), Delete's included, and the
  // row kebab that would carry it is drawn only under 520 px
  const laptop = await asUser(userOf(t, 'admin'));
  await open(laptop, '/estimation');
  await expect(libRows(laptop)).toHaveCount(2);
  await expectNotThrottled(laptop);
  const laptopRow = libRow(laptop, GYPSUM);
  await bug('CF-RG-35', {
    // the button is in the DOM (one copy in the row's action cell) and not displayed; `getByRole` would not
    // find it at all, so it is located by its text
    symptom: async () => {
      const inRow = laptopRow.locator('td.row-act button', { hasText: 'Delete' });
      await expect(inRow).toHaveCount(1);
      await expect(inRow).toBeHidden();
    },
    // Delete is reachable at this width, in the row or through the row's menu (the kebab)
    fixed: async () => {
      if (await deleteButton(laptopRow).isVisible()) {
        await expect(deleteButton(laptopRow)).toBeVisible();
        return;
      }
      const kebab = laptopRow.locator('td.row-kebab > details > summary');
      await expect(kebab).toBeVisible();
      await kebab.click();
      await expect(laptopRow.locator('td.row-kebab').getByRole('button', { name: 'Delete' })).toBeVisible();
    },
  });
  await laptop.close();
  // the rest of the row at a width where Delete is drawn
  const page = await wide(await asUser(userOf(t, 'admin')));
  await open(page, '/estimation');
  await expect(libRows(page)).toHaveCount(2);
  const row = libRow(page, GYPSUM);
  await elementHydrated(deleteButton(row));
  await deleteRow(page, row);
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(libRow(page, GYPSUM), pass).toHaveCount(0);
    await expect(libRows(page), pass).toHaveCount(1);
    await expect(sub(page), pass).toHaveText('1 line item analysed · base rates pre-tax, from four cost factors');
  }
  expect(Number(await db.value(`SELECT count(*)::int FROM projects.estimation_items WHERE id = $1`, [gypsum?.id]))).toBe(0);
  expect(Number(await db.value(`SELECT count(*)::int FROM projects.estimation_items WHERE id = $1`, [glass?.id]))).toBe(1);
  // Plan deviation: the browser never sees the route's status, so it is read from the same call made directly
  expect((await adminOf(t).del(`${ESTIMATION}/${String(glass?.id)}`)).status).toBe(204);
  expect((await adminOf(t).del(`${ESTIMATION}/${String(glass?.id)}`)).status).toBe(404);
  expect(await estimationCount(t)).toBe(0);
});

test('T-BOQ-136 · Deleting a rate analysis asks nothing, and a refusal is silent', { tag: ['@bug'] }, async ({ asUser }) => {
  // CF-RG-34 (was S-07): Delete asks no confirmation and discards the API's answer
  // (estimation/actions.ts deleteEstimationItem, forms.tsx DeleteEstimationButton)
  const t = await estTenant();
  const [item] = await seedItems(t, [{ itemName: GYPSUM, trade: 'Ceilings' }]);
  const a = await wide(await asUser(userOf(t, 'admin')));
  const b = await wide(await asUser(userOf(t, 'admin')));
  await open(a, '/estimation');
  await open(b, '/estimation');
  await expect(libRows(a)).toHaveCount(1);
  await expect(libRows(b)).toHaveCount(1);

  // A deletes it
  const askedA = await deleteRow(a, libRows(a).first());
  await expect.poll(() => estimationCount(t)).toBe(0);
  // B, stale, still lists it and clicks Delete: the row is already gone. B's answers are collected from before the
  // click, but counted only once any confirmation has been accepted (an action cannot be posted before it).
  const answers: unknown[] = [];
  b.on('response', (r) => {
    if (r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined) answers.push(r.status());
  });
  await deleteRow(b, libRows(b).first());
  await expect.poll(() => answers.length).toBe(1);
  // the refusal behind it: the API answers 404 for a repeat delete
  expect((await adminOf(t).del(`${ESTIMATION}/${String(item?.id)}`)).status).toBe(404);
  await expectNoCrash(b);
  await expectNotThrottled(b);
  await bug('CF-RG-34', {
    symptom: async () => {
      expect(askedA, 'no confirmation is asked').toBe(false);
      // the 404 is discarded: the page re-renders without the row, and says nothing
      await expect(libRows(b)).toHaveCount(0);
      await expect(b.getByText('That item was already removed')).toHaveCount(0);
      await expect(b.locator('main [role="alert"]')).toHaveCount(0);
    },
    fixed: async () => {
      expect(askedA, 'a confirmation was asked before the delete').toBe(true);
      await expect(b.getByText('That item was already removed')).toBeVisible();
    },
  });
});

test('T-BOQ-137 · L1 Rate analysis: an empty filter result is not an empty library', async ({ asUser }) => {
  const t = await estTenant();
  await seedItems(t, [
    { itemName: GYPSUM, trade: 'Ceilings' },
    { itemName: BAFFLE, trade: 'Ceilings' },
  ]);
  const page = await wide(await asUser(userOf(t, 'admin')));
  await open(page, '/estimation?trade=Glazing');
  await expect(emptyTitle(page)).toHaveText('No item matches this filter');
  await expect(emptyPanel(page).locator(':scope > p').first()).toHaveText('Trade Glazing. Widen it, or drop it.');
  await expect(page.getByText('No rate analysed yet')).toHaveCount(0);
  await expect(sub(page)).toHaveText('2 line items analysed · base rates pre-tax, from four cost factors');
  await expect(pagerCount(page)).toHaveText('No items of 2 match');
  const clear = emptyPanel(page).getByRole('link', { name: 'Clear the filter' });
  await expect(clear).toHaveAttribute('href', '/estimation');
  await clear.click();
  await expect(page).toHaveURL(/\/estimation$/);
  await expect(libRows(page)).toHaveCount(2);
});

test('T-BOQ-138 · L3 Rate analysis: the trade filter, and clearing it', async ({ asUser }) => {
  const t = await trades();
  await seedItems(t, [
    { itemName: 'Gypsum false ceiling, 12 mm', trade: 'Ceilings' },
    { itemName: 'Metal baffle ceiling, 100 mm', trade: 'Ceilings' },
    { itemName: 'Grid ceiling, 600 x 600', trade: 'Ceilings' },
    { itemName: BACK_PAINTED, trade: 'Glazing' },
    { itemName: 'Toughened glass partition, 12 mm', trade: 'Glazing' },
  ]);
  const page = await wide(await asUser(userOf(t, 'admin')));
  await open(page, '/estimation');
  await expect(libRows(page)).toHaveCount(5);
  const fold = page.locator('main details.fwrap').filter({ has: page.locator('summary', { hasText: /^Trade:/ }) });
  await fold.locator('summary').click();
  await fold.locator('select[name="trade"]').selectOption('Ceilings');
  await fold.getByRole('button', { name: 'Apply' }).click();
  await expect(page).toHaveURL((u) => u.searchParams.get('trade') === 'Ceilings');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(libRows(page), pass).toHaveCount(3);
    await expect(chips(page).locator('.tag'), pass).toHaveText(['TradeCeilings']);
    await expectPager(page, 3, PER_PAGE, '1–3', pass, 5);
  }
  const filtered = expectStatus(await adminOf(t).get<{ count: number }>(`${ESTIMATION}?trade=Ceilings`), 200, 'filter by trade');
  expect(filtered.count).toBe(3);

  await chips(page).getByRole('link', { name: 'Remove the filter Trade: Ceilings' }).click();
  await expect(page).toHaveURL(/\/estimation$/);
  await expect(libRows(page)).toHaveCount(5);
  await expect(chips(page)).toHaveCount(0);
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(libRows(page), pass).toHaveCount(5);
    await expect(chips(page), pass).toHaveCount(0);
    await expectPager(page, 5, PER_PAGE, '1–5', pass);
  }
});

test('T-BOQ-139 · L4 Rate analysis: fixed order by trade, then item name', async ({ asUser }) => {
  const t = await estTenant();
  await seedItems(t, [
    { itemName: BACK_PAINTED, trade: 'Glazing' },
    { itemName: BAFFLE, trade: 'Ceilings' },
    { itemName: GYPSUM, trade: 'Ceilings' },
  ]);
  const page = await wide(await asUser(userOf(t, 'admin')));
  await open(page, '/estimation');
  const order = [GYPSUM, BAFFLE, BACK_PAINTED];
  await expect.poll(() => libNames(page)).toEqual(order);
  // no sort control: no sortable column head, and the kebab has no sort entry
  await expect(library(page).locator('thead th a.sort')).toHaveCount(0);
  await expect(headers(page).first()).toHaveText('Item');
  await page.reload();
  await expect.poll(() => libNames(page)).toEqual(order);
  // the API's order is the same
  const listed = expectStatus(await adminOf(t).get<{ items: Array<{ itemName: string }> }>(ESTIMATION), 200, 'list the library');
  expect(listed.items.map((i) => i.itemName)).toEqual(order);
});

test('T-BOQ-140 · L5 Rate analysis: pagination', async ({ asUser }) => {
  const t = await estTenant();
  const names = Array.from({ length: 13 }, (_, i) => `Rate ${String(i + 1).padStart(2, '0')}`);
  await seedItems(t, names.map((itemName) => ({ itemName, trade: 'Ceilings' })));
  const page = await wide(await asUser(userOf(t, 'admin')));
  await open(page, '/estimation?limit=12');
  await expect(libRows(page)).toHaveCount(12);
  await expect.poll(() => libNames(page)).toEqual(names.slice(0, 12));
  await expectPager(page, 13, 12, '1–12');
  const first = expectStatus(await adminOf(t).get<{ count: number; nextCursor: string | null; items: unknown[] }>(`${ESTIMATION}?limit=12`), 200, 'page 1');
  expect(first.count).toBe(13);
  expect(first.items).toHaveLength(12);
  expect(first.nextCursor).not.toBeNull();

  await pagerLink(page, 'Next page').click();
  await expect(libRows(page)).toHaveCount(1);
  await expect.poll(() => libNames(page)).toEqual([names[12]]);
  await expectPager(page, 13, 12, '13–13');
  const nextUrl = page.url();
  await expect(pagerLink(page, 'Next page')).toHaveAttribute('aria-disabled', 'true');

  await pagerLink(page, 'Previous page').click();
  await expect(libRows(page)).toHaveCount(12);
  await expect.poll(() => libNames(page)).toEqual(names.slice(0, 12));
  await expectPager(page, 13, 12, '1–12');

  // the deep link
  await page.goto(nextUrl);
  await expect(libRows(page)).toHaveCount(1);
  await expect.poll(() => libNames(page)).toEqual([names[12]]);
  await expectPager(page, 13, 12, '13–13');

  // the per-page control offers 12, 25, 50 and 100
  await page.locator('main .pager details.per-wrap summary').click();
  await expect(page.getByRole('dialog', { name: 'Rows per page' }).getByRole('link')).toHaveText(['12 per page', '25 per page', '50 per page', '100 per page']);
});

test('T-BOQ-141 · L6 Rate analysis: a new item lands in its sorted place', async ({ asUser }) => {
  const t = await estTenant();
  await seedItems(t, [
    { itemName: GYPSUM, trade: 'Ceilings' },
    { itemName: BACK_PAINTED, trade: 'Glazing' },
  ]);
  const page = await wide(await asUser(userOf(t, 'admin')));
  const form = await openForm(page);
  await fillRate(form, { ...GYPSUM_TYPED, itemName: BAFFLE });
  await submit(form).click();
  await waitAnswered(page, form);
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(libRows(page), pass).toHaveCount(3);
    await expect.poll(() => libNames(page), pass).toEqual([GYPSUM, BAFFLE, BACK_PAINTED]);
    await expect(sub(page), pass).toHaveText('3 line items analysed · base rates pre-tax, from four cost factors');
  }
});

test('T-BOQ-142 · L7 Rate analysis: an unreachable API is not "No rate analysed yet"', async ({ asUser }) => {
  const t = await estTenant();
  await seedItems(t, [{ itemName: GYPSUM, trade: 'Ceilings' }]);
  const page = await asUser(userOf(t, 'admin'), 'web', { dead: true });
  await page.goto('/estimation');
  await expectUnreachable(page);
  await expect(page.getByText('No rate analysed yet')).toHaveCount(0);
  await expect(library(page)).toHaveCount(0);
  await expect(page.getByText('line items analysed')).toHaveCount(0);
});

// ---- T-BOQ-143: columns, views and refresh ------------------------------------------------

function viewsMenu(page: Page) {
  return page.locator('main header.pgh [role="listbox"][aria-label="Views"]');
}

async function openViews(page: Page): Promise<void> {
  const wrap = page.locator('main header.pgh details.views-wrap');
  if ((await wrap.getAttribute('open')) === null) await viewsOpener(page).click();
  await expect(viewsMenu(page)).toBeVisible();
}

test('T-BOQ-143 · Rate analysis: columns, views and refresh', async ({ asUser }) => {
  const t = await estTenant();
  await seedItems(t, [
    { itemName: GYPSUM, trade: 'Ceilings' },
    { itemName: BACK_PAINTED, trade: 'Glazing' },
  ]);
  const admin = adminOf(t);
  const email = userOf(t, 'admin');
  // wide, so the priority-3 columns (Material, Labour, Equipment, Overhead) are drawn and their removal is seen
  const page = await wide(await asUser(email));
  await open(page, '/estimation');
  await expect(headers(page)).toHaveText(['Item', 'Base rate', 'Material', 'Labour', 'Equipment', 'Direct cost', 'Overhead', 'Margin', '']);
  for (const name of ['Material', 'Labour']) await expect(headers(page).filter({ hasText: new RegExp(`^${name}$`) }), name).toBeVisible();

  // Plan deviation: the plan's step ends "Save"; the Columns popover's button is "Apply".
  // Columns: untick Material and Labour, Apply
  const wrap = page.locator('main details.colwrap').first();
  await wrap.locator('> summary').click();
  const pop = wrap.getByRole('dialog', { name: 'Columns' });
  await expect(pop).toBeVisible();
  for (const key of ['item', 'base']) {
    await expect(pop.locator(`input[name="column"][value="${key}"]`)).toBeChecked();
    await expect(pop.locator(`input[name="column"][value="${key}"]`)).toBeDisabled();
  }
  await pop.getByLabel('Material').uncheck();
  await pop.getByLabel('Labour').uncheck();
  await pop.getByRole('button', { name: 'Apply' }).click();
  await expect(headers(page)).toHaveText(['Item', 'Base rate', 'Equipment', 'Direct cost', 'Overhead', 'Margin', '']);
  for (const name of ['Material', 'Labour']) await expect(headers(page).filter({ hasText: new RegExp(`^${name}$`) }), name).toHaveCount(0);
  await expect(headers(page).filter({ hasText: /^Equipment$/ })).toBeVisible();
  const stored = async (): Promise<unknown> => {
    const prefs = expectStatus(await admin.get<{ columns: Record<string, string[]> }>('/api/v1/shell/preferences'), 200, 'read preferences');
    return prefs.columns['rate-analysis'];
  };
  // a locked box is disabled, so it is never submitted: only the ticked, unlocked keys are stored
  expect(await stored()).toEqual(['equipment', 'direct', 'overhead', 'margin', 'remove']);
  // Plan deviation: the plan names `shell.views`; saved views live in `workflow.saved_views` (and the column choice in
  // `workflow.person_preferences`), so those are the tables read.
  const row = await db.one(
    `SELECT pp.preferences -> 'columns' -> 'rate-analysis' AS cols FROM workflow.person_preferences pp
       JOIN identity.principals p ON p.id = pp.principal_id WHERE pp.tenant_id = $1 AND p.email = $2`,
    [t.id, email],
  );
  expect(row['cols']).toEqual(['equipment', 'direct', 'overhead', 'margin', 'remove']);
  await page.reload();
  await expect(headers(page)).toHaveText(['Item', 'Base rate', 'Equipment', 'Direct cost', 'Overhead', 'Margin', '']);

  // Views: New view "Ceilings only" with trade=Ceilings (the library has no trade list, so the address carries it)
  await open(page, '/estimation?trade=Ceilings');
  await expect(libRows(page)).toHaveCount(1);
  await openViews(page);
  const details = viewsMenu(page).locator('details.views-new');
  await details.locator('> summary').click();
  const nameField = viewsMenu(page).locator('form.views-form input[name="name"]');
  await elementHydrated(nameField);
  await nameField.fill('Ceilings only');
  // Plan deviation: the plan's step ends "Save"; the New view form's button is "Save the view"
  await viewsMenu(page).getByRole('button', { name: 'Save the view' }).click();
  await expect(page).toHaveURL(/\/estimation\?view=[0-9a-f-]{36}$/);
  const viewId = new URL(page.url()).searchParams.get('view') ?? '';
  await expect(listTitle(page)).toHaveText('Ceilings only');
  await expect(libRows(page)).toHaveCount(1);
  await expect(chips(page).locator('.tag')).toHaveText(['TradeCeilings']);
  const saved = await db.one(`SELECT list_key, name, criteria FROM workflow.saved_views WHERE id = $1`, [viewId]);
  expect(saved['list_key']).toBe('rate-analysis');
  expect(saved['name']).toBe('Ceilings only');
  expect(saved['criteria']).toMatchObject({ trade: 'Ceilings' });

  // Kebab: no sort entry and no export, only Refresh; Refresh keeps the view
  await page.getByRole('button', { name: 'More actions' }).or(page.locator('main header.pgh .kebab-wrap > summary')).first().click();
  const menu = page.locator('main header.pgh .kebab-wrap').getByRole('menuitem');
  await expect(menu).toHaveText(['Refresh']);
  await menu.first().click();
  // Refresh keeps the view (and spells the view's own filter into the address)
  await expect(page).toHaveURL((u) => u.searchParams.get('view') === viewId);
  await expect(listTitle(page)).toHaveText('Ceilings only');
  await expect(libRows(page)).toHaveCount(1);
  await expect(headers(page)).toHaveText(['Item', 'Base rate', 'Equipment', 'Direct cost', 'Overhead', 'Margin', '']);
});

test('T-BOQ-149 · E7 Delete a rate analysis: a double click posts twice', { tag: ['@bug'] }, async ({ asUser }) => {
  // CF-RG-34 (was S-07): DeleteEstimationButton has no pending state
  const t = await estTenant();
  const [item] = await seedItems(t, [{ itemName: GYPSUM, trade: 'Ceilings' }]);
  const page = await wide(await asUser(userOf(t, 'admin')));
  await open(page, '/estimation');
  const row = libRow(page, GYPSUM);
  await elementHydrated(deleteButton(row));
  // hold the first answer, so the second click lands while the first is still pending
  await holdActions(page, 1_500);
  const sent = countActions(page);
  // a fix may ask first (a native confirm, which is accepted here); the handler is in place before the click
  page.on('dialog', (d) => void d.accept());
  const button = row.locator('td.row-act button');
  // a double click on Delete only asks; the one that can post twice is on the dialog's own Delete
  await deleteButton(row).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete', exact: true }).dblclick();
  // the pending state, read while the held answer is outstanding (the button may be disabled, or labelled "…ing")
  const pending = await button.evaluate((el) => ({ disabled: (el as HTMLButtonElement).disabled, text: (el.textContent ?? '').trim() }), { timeout: 1_000 }).catch(() => null);
  await expect(libRows(page)).toHaveCount(0);
  await expectNoCrash(page);
  // deleted once
  expect(Number(await db.value(`SELECT count(*)::int FROM projects.estimation_items WHERE id = $1`, [item?.id]))).toBe(0);
  await expectNotThrottled(page);
  await bug('CF-RG-34', {
    // two POSTs, and the second's 404 is discarded: no alert anywhere
    symptom: async () => {
      expect(sent.posts).toHaveLength(2);
      await expect(page.locator('main [role="alert"]')).toHaveCount(0);
    },
    // one POST, the button pending while it is answered (the design system's Form: `disabled` and a "…ing" label)
    fixed: async () => {
      expect(sent.posts).toHaveLength(1);
      expect(pending, 'the button was still in the row while the answer was held').not.toBeNull();
      expect(pending?.disabled === true || /…$/.test(pending?.text ?? ''), `pending state: ${JSON.stringify(pending)}`).toBe(true);
    },
  });
});
