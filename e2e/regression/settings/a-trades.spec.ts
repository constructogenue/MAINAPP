import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { expectStatus } from '../support/api';
import { db, tradeVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import { uniqueCode, uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { adminApi, card, formWith, makeProject, optionsOf, refused, saved } from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET-113–117: Trade packages (CTL-300, CTL-301), in the pooled tenant.
 *
 * The pooled tenant is reused across runs and shared with the `b-*` trade
 * rows, so every trade here has a per-run code (`elec…`, typed in lower case
 * so the upper-casing is still what is tested) and a per-run name; rows are
 * found by their code. The plan's literal "elec" / "Electrical & lighting"
 * would be a duplicate on the second run.
 */

function tradeCode(testId: string): string {
  return `elec${uniqueCode('', testId).replace(/^-/, '').toLowerCase()}`.slice(0, 16);
}

function tradeRow(page: Page, code: string): Locator {
  return card(page, /^Trades — /).locator('tbody > tr').filter({ has: page.locator('td[data-label="Code"] code', { hasText: new RegExp(`^${code}$`) }) });
}

async function addTrade(tenant: Tenant, code: string, name: string, marginBp: number | null, sortOrder: number): Promise<string> {
  const created = expectStatus(
    await adminApi(tenant).post<{ id: string }>('/api/v1/settings/trade-packages', {
      code,
      name,
      description: 'Wiring, DBs, light fixtures',
      defaultMarginBp: marginBp,
      sortOrder,
    }),
    201,
    `add trade ${code}`,
  );
  return created.id;
}

async function trade(tenant: Tenant, code: string): Promise<Array<Record<string, unknown>>> {
  return db.many(
    `SELECT code, name, description, default_margin_bp, sort_order, is_active FROM projects.trade_packages WHERE tenant_id = $1 AND code = $2`,
    [tenant.id, code],
  );
}

test('T-SET-113 · Trade packages: add a trade', async ({ tenant, as, testId }) => {
  const code = tradeCode(testId);
  const name = uniqueName('Electrical & lighting', testId);
  const page = await as('admin');
  await page.goto('/settings/trade-packages');
  const form = formWith(card(page, 'Add a trade'), 'Add this trade');
  await formHydrated(form);
  await form.locator('[name="code"]').fill(code);
  await form.locator('[name="name"]').fill(name);
  await form.locator('[name="marginPct"]').fill('12.5');
  await form.locator('[name="sortOrder"]').fill('1');
  await form.locator('[name="description"]').fill('Wiring, DBs, light fixtures');
  await form.getByRole('button', { name: 'Add this trade' }).click();
  // the BOQ offers no trade picker: the answer names only the estimating picker (CF-RG-16)
  await expect(saved(form)).toHaveText('Added. It is in the estimating picker now.');
  const upper = code.toUpperCase();
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    const row = tradeRow(page, upper);
    await expect(row, pass).toHaveCount(1);
    await expect(row.locator('td[data-label="Trade"]')).toHaveText(`${name}Wiring, DBs, light fixtures`);
    await expect(row.locator('td[data-label="State"]')).toHaveText('In use');
    // formatBasisPoints prints 1250 bp as "12.5%" (the plan was corrected to the formatter's own form)
    await expect(row.locator('td[data-label="Usual margin"]')).toHaveText('12.5%');
  }
  expect(await trade(tenant, upper)).toEqual([
    { code: upper, name, description: 'Wiring, DBs, light fixtures', default_margin_bp: 1250, sort_order: 1, is_active: true },
  ]);
});

test('T-SET-114 · Trade packages: a duplicate code', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const code = tradeCode(testId).toUpperCase();
  await addTrade(tenant, code, uniqueName('Electrical & lighting', testId), 1250, 1);
  const page = await as('admin');
  await page.goto('/settings/trade-packages');
  const form = formWith(card(page, 'Add a trade'), 'Add this trade');
  await formHydrated(form);
  await form.locator('[name="code"]').fill(code);
  await form.locator('[name="name"]').fill(uniqueName('Electricals', testId));
  await form.getByRole('button', { name: 'Add this trade' }).click();
  const title = refused(form).locator('strong.t');
  await expect(title).toBeVisible();
  expect(await trade(tenant, code)).toHaveLength(1);
  await expectNotThrottled(page);
  await bug('D-16', {
    symptom: async () => {
      // the machine suffix D-16 logs; for a trade the code is VALIDATION_FAILED rather than the CONFLICT the plan quotes
      await expect(title).toHaveText('A trade with that code already exists. (VALIDATION_FAILED, request unknown)');
    },
    fixed: async () => {
      await expect(title).not.toHaveText(/\((CONFLICT|VALIDATION_FAILED), request/);
      await expect(title).toHaveText(/\S/);
    },
  });
});

test('T-SET-115 · Trade packages: edit one', async ({ tenant, as, testId }) => {
  const code = tradeCode(testId).toUpperCase();
  await addTrade(tenant, code, uniqueName('Electrical & lighting', testId), 1250, 1);
  const renamed = uniqueName('Electrical, lighting & ELV', testId);
  const page = await as('admin');
  await page.goto('/settings/trade-packages');
  const form = tradeRow(page, code).locator('form');
  await formHydrated(form);
  await form.locator('[name="name"]').fill(renamed);
  await form.locator('[name="marginPct"]').fill('');
  await form.locator('[name="sortOrder"]').fill('2');
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(saved(form)).toHaveText('Saved.');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    const row = tradeRow(page, code);
    await expect(row.locator('td[data-label="Usual margin"]'), pass).toHaveText('Not said');
    await expect(row.locator('td[data-label="Trade"]'), pass).toHaveText(`${renamed}Wiring, DBs, light fixtures`);
  }
  expect(await trade(tenant, code)).toEqual([
    { code, name: renamed, description: 'Wiring, DBs, light fixtures', default_margin_bp: null, sort_order: 2, is_active: true },
  ]);
});

test('T-SET-116 · Trade packages: retire one', async ({ tenant, as, testId }) => {
  const code = tradeCode(testId).toUpperCase();
  await addTrade(tenant, code, uniqueName('Electrical & lighting', testId), 1250, 1);
  const page = await as('admin');
  await page.goto('/settings/trade-packages');
  const form = tradeRow(page, code).locator('form');
  await formHydrated(form);
  await form.getByRole('checkbox', { name: 'In use' }).uncheck();
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(saved(form)).toHaveText('Retired. It is out of the pickers and still on every line already costed under it.');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(tradeRow(page, code).locator('td[data-label="State"]'), pass).toHaveText('Retired');
  }
  expect((await trade(tenant, code))[0]?.['is_active']).toBe(false);
});

test('T-SET-117 · Trade packages: a retired trade leaves the estimating picker', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const code = tradeCode(testId).toUpperCase();
  const name = uniqueName('Electrical & lighting', testId);
  const id = await addTrade(tenant, code, name, 1250, 1);
  expectStatus(
    await adminApi(tenant).put(`/api/v1/settings/trade-packages/${id}`, { expectedVersion: await tradeVersion(id), code, name, description: 'Wiring, DBs, light fixtures', defaultMarginBp: 1250, sortOrder: 1, isActive: false }),
    [200, 204],
    'retire the trade',
  );
  // an active trade beside it, so "not offered" is read from a picker that does offer trades
  const activeName = uniqueName('Joinery (active)', testId);
  await addTrade(tenant, `${code}A`.slice(0, 16), activeName, 1000, 2);
  const page = await as('admin');
  // the estimating picker (Rate analysis › Analyse a rate) does not offer it
  await page.goto('/estimation?new=1');
  const estimating = formWith(card(page, 'Analyse a rate'), 'Analyse rate');
  await formHydrated(estimating);
  const offered = (await optionsOf(estimating.locator('select[name="trade"]'))).map(([value]) => value);
  expect(offered).toContain(activeName);
  expect(offered).not.toContain(name);
  // the plan's picker: BOQ › Add a line
  const project = await makeProject(tenant, testId, 'Koramangala office fit-out');
  await page.goto(`/projects/${project.id}/boq?new=1`);
  const addLine = formWith(card(page, 'Add a line'), 'Add line');
  await formHydrated(addLine);
  await expect(addLine).toHaveCount(1);
  const tradePicker = addLine.locator('select[name="tradeCode"], select[name="trade"]');
  // read here, on the BOQ page: the page below navigates away
  const pickerCount = await tradePicker.count();
  const boqOffered = pickerCount === 1 ? await optionsOf(tradePicker) : [];
  // what Add a trade promises, read from a trade added on the screen
  await page.goto('/settings/trade-packages');
  const add = formWith(card(page, 'Add a trade'), 'Add this trade');
  await formHydrated(add);
  await add.locator('[name="code"]').fill(`${tradeCode(testId)}b`.slice(0, 16));
  await add.locator('[name="name"]').fill(uniqueName('Electrical & lighting (BOQ check)', testId));
  await add.getByRole('button', { name: 'Add this trade' }).click();
  await expect(saved(add)).toBeVisible();
  const promise = (await saved(add).innerText()).trim();
  await expectNotThrottled(page);
  await bug('CF-RG-16', {
    symptom: async () => {
      // the message promises a BOQ picker, and Add a line has no trade control at all (Section is free text)
      expect(promise).toBe('Added. It is in the estimating and BOQ pickers now.');
      expect(pickerCount).toBe(0);
    },
    fixed: async () => {
      if (pickerCount === 1) {
        expect(boqOffered.some(([, text]) => text.includes(activeName))).toBe(true);
        expect(boqOffered.filter(([value, text]) => value === code || text.includes(name))).toEqual([]);
      } else {
        expect(promise).not.toContain('BOQ');
        expect(promise).toContain('estimating');
      }
    },
  });
});
