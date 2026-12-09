import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db, type Row } from '../support/db';
import { bug } from '../support/known-bugs';
import { uniqueName } from '../support/ids';
import type { Role, Tenant } from '../support/tenants';
import {
  ERROR_PAGE,
  PATH,
  SEEDED,
  UNREACHABLE,
  alertIn,
  bareTenant,
  crashInstance,
  doubleSubmit,
  expectAnswered,
  expectNoCrash,
  field,
  force,
  formBy,
  mineTenant,
  n01,
  okIn,
  ownTenant,
  pressRefused,
  section,
  submitOf,
  tradeCode,
  userOf,
  waitAnswered,
  tid,
} from './_helpers-b';

/**
 * T-SET: Settings › Trade packages (`settings/trade-packages/page.tsx`,
 * `NewTradePackageForm`, `TradePackageForm`, `addTradePackage`, `saveTradePackage`).
 *
 * Every row that adds a trade (151, 237, 239–242, 244–246) runs in the worker's
 * own tenant, so the pool's list does not grow run after run; the pool rows here
 * (232–236, 238) are refusals and write nothing, and 243 only opens the page on
 * the dead-API instance. Codes carry a run tag
 * (`tradeCode`; plan deviation for "HVAC", "ELEC": a code is unique per tenant).
 */

const rows = (page: Page) => section(page, 'Trades —').locator('table.tbl tbody tr');
const rowOf = (page: Page, code: string) => rows(page).filter({ has: page.locator('td code', { hasText: new RegExp(`^${code}$`) }) });

async function addForm(page: Page): Promise<Locator> {
  return formBy(section(page, 'Add a trade'), 'Add this trade');
}

async function editForm(page: Page, code: string): Promise<Locator> {
  const row = rowOf(page, code);
  await expect(row).toHaveCount(1);
  return formBy(row, 'Save');
}

async function trade(tenantId: string, code: string): Promise<Row | undefined> {
  return db.maybe(
    `SELECT id, code, name, description, default_margin_bp, sort_order, is_active, updated_at::text AS updated FROM projects.trade_packages WHERE tenant_id = $1 AND code = $2`,
    [tenantId, code],
  );
}

async function countByName(tenantId: string, name: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.trade_packages WHERE tenant_id = $1 AND name = $2`, [tenantId, name]));
}

/** A trade of this test's own, through the API, to edit without touching anybody else's. */
async function ownTrade(tenant: Tenant, testId: string, name = 'Electrical & lighting'): Promise<{ id: string; code: string; name: string }> {
  const code = tradeCode('EL', testId);
  const full = uniqueName(name, testId);
  const made = expectStatus(
    await api(userOf(tenant, 'admin')).post<{ id: string }>('/api/v1/settings/trade-packages', {
      code,
      name: full,
      description: 'Wiring, DBs, light fixtures',
      defaultMarginBp: 1250,
      sortOrder: 1,
    }),
    [200, 201],
    `add trade ${code}`,
  );
  return { id: made.id, code, name: full };
}

test('T-SET-149 · L1 trade packages: no trades', async ({ asUser }) => {
  const bare = await bareTenant();
  const page = await asUser(userOf(bare, 'admin'));
  await page.goto(PATH.trades);
  await expect(page.locator('h2.ct', { hasText: 'Trades — 0 in use' })).toBeVisible();
  await expect(page.getByText('No trades yet', { exact: true })).toBeVisible();
});

// Plan deviation: `pool` → the own tenant, which holds exactly three trades; the
// pool holds however many both halves of this module have added (review rule 5).
// Plan text deviation: the plan says the pager reads "1–3 of 3 trades"; `Pager`
// (`list.tsx` pagerCount) reads a list that is all on one page as "All 3 trades".
test('T-SET-150 · L5 trade packages: one page shows all', async ({ asUser }) => {
  const own = await ownTenant();
  const page = await asUser(userOf(own, 'admin'));
  await page.goto(PATH.trades);
  await expect(rows(page)).toHaveCount(SEEDED.trades);
  await expect(page.locator('.pager .count')).toHaveText('All 3 trades');
  await expect(page.locator('.pager nav[aria-label="Pages"]')).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Next page' })).toHaveCount(0);
});

// The row is made here rather than relying on T-SET-113 having run first.
// Plan deviation: `pool` → the worker's own tenant: the row adds a trade, and the pool's list would grow by one on every run.
test('T-SET-151 · L6 trade packages: a new trade appears', async ({ asUser, testId }) => {
  const tenant = await mineTenant();
  const as = (role: Role) => asUser(userOf(tenant, role));
  const code = tradeCode('ELEC', tid(testId));
  const name = uniqueName('Electrical & lighting', tid(testId));
  const page = await as('admin');
  await page.goto(PATH.trades);
  await expect(rowOf(page, code)).toHaveCount(0);
  const form = await addForm(page);
  await field(form, 'code').fill(code.toLowerCase());
  await field(form, 'name').fill(name);
  await field(form, 'marginPct').fill('12.5');
  await field(form, 'sortOrder').fill('1');
  await field(form, 'description').fill('Wiring, DBs, light fixtures');
  await submitOf(form).click();
  // the BOQ offers no trade picker: the answer names only the estimating picker (CF-RG-16)
  await expect(okIn(form)).toHaveText('Added. It is in the estimating picker now.');
  const check = async () => {
    const row = rowOf(page, code);
    await expect(row).toHaveCount(1);
    await expect(row.locator('td').nth(0)).toContainText(name);
    await expect(row.locator('td').nth(1)).toHaveText('In use');
    await expect(row.locator('td').nth(2)).toHaveText('12.5%');
  };
  await check();
  await page.reload();
  await check();
  const t = await trade(tenant.id, code);
  expect(t?.['default_margin_bp']).toBe(1250);
  expect(t?.['sort_order']).toBe(1);
  expect(t?.['is_active']).toBe(true);
});

test('T-SET-152 · L7 trade packages: a failed read', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.trades);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByText('No trades yet', { exact: true })).toHaveCount(0);
});

test('T-SET-232 · E1 add trade: no code', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const name = uniqueName('Civil & masonry', tid(testId));
  const page = await as('admin');
  await page.goto(PATH.trades);
  const form = await addForm(page);
  await field(form, 'name').fill(name);
  await force(form);
  await submitOf(form).click();
  // the empty code reaches `tradePackageInput.code` min(1), which the contract checks before sending
  await crashInstance(page, form, {
    refusal: 'code',
    kept: async () => {
      expect(await field(form, 'name').inputValue()).toBe(name);
    },
    unchanged: async () => {
      expect(await countByName(tenant.id, name)).toBe(0);
    },
  });
});

test('T-SET-233 · E2 add trade: a margin that is not a number', async ({ tenant, as, testId }) => {
  const code = tradeCode('HV', tid(testId));
  const name = uniqueName('HVAC & ventilation', tid(testId));
  const page = await as('admin');
  await page.goto(PATH.trades);
  const form = await addForm(page);
  await field(form, 'code').fill(code);
  await field(form, 'name').fill(name);
  await field(form, 'marginPct').fill('12%x');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A margin is a percentage between 0 and 100.');
  await expect(alertIn(form)).toContainText('Nothing was saved.');
  expect(await trade(tenant.id, code)).toBeUndefined();
  await page.reload();
  await expect(rowOf(page, code)).toHaveCount(0);
});

test('T-SET-234 · E3 add trade: margin 100, and Order `1e3`', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  const code = tradeCode('FF', tid(testId));
  const name = uniqueName('False ceiling & partitions', tid(testId));
  const page = await as('admin');
  await page.goto(PATH.trades);
  let form = await addForm(page);
  await field(form, 'code').fill(code);
  await field(form, 'name').fill(name);
  await field(form, 'marginPct').fill('100');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A margin is a percentage between 0 and 100.');
  expect(await trade(tenant.id, code)).toBeUndefined();

  await page.reload();
  form = await addForm(page);
  await field(form, 'code').fill(code);
  await field(form, 'name').fill(name);
  await field(form, 'marginPct').fill('5');
  await field(form, 'sortOrder').fill('1e3');
  await submitOf(form).click();
  await waitAnswered(page, form);
  const crashed = (await page.getByText(ERROR_PAGE).count()) > 0;
  await bug('CF-MNY-11', {
    symptom: async () => {
      expect(crashed, 'parseWholeNumber("1e3") throws past the `=== null` check: the error page').toBe(true);
    },
    fixed: async () => {
      expect(crashed).toBe(false);
      await expect(alertIn(form)).toContainText('The order has to be a whole number.');
    },
  });
  expect(await trade(tenant.id, code)).toBeUndefined();
});

test('T-SET-235 · E4 add trade: without `manage_settings`', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  for (const role of ['finance', 'zero'] as const) {
    const code = tradeCode('PR', tid(testId), role);
    const res = await apiAs(role).post('/api/v1/settings/trade-packages', { code, name: uniqueName(`Probe ${role}`, tid(testId)), sortOrder: 0 });
    expect(res.status, `${role}: POST /api/v1/settings/trade-packages`).toBe(403);
    expect(await trade(tenant.id, code)).toBeUndefined();
  }
  for (const role of ['finance', 'zero'] as const) {
    const page = await as(role);
    const code = tradeCode('UI', tid(testId), role);
    await n01(page, PATH.trades, 'Add this trade', 'Refused', async () => {
      const form = await addForm(page);
      await field(form, 'code').fill(code);
      await field(form, 'name').fill(uniqueName(`Probe UI ${role}`, tid(testId)));
      await pressRefused(page, form);
    });
    expect(await trade(tenant.id, code)).toBeUndefined();
  }
});

test('T-SET-236 · E5 add trade: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.trades);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add this trade' })).toHaveCount(0);
});

// Plan deviation: `pool` → the worker's own tenant: the row adds a trade, and the pool's list would grow by one on every run.
test('T-SET-237 · E7 add trade: a double click adds once', async ({ asUser, testId }) => {
  const tenant = await mineTenant();
  const as = (role: Role) => asUser(userOf(tenant, role));
  const code = tradeCode('HVAC', tid(testId));
  const name = uniqueName('HVAC', tid(testId));
  const page = await as('admin');
  await page.goto(PATH.trades);
  const form = await addForm(page);
  await field(form, 'code').fill(code);
  await field(form, 'name').fill(name);
  const sent = await doubleSubmit(page, form, PATH.trades, 'Adding…');
  await expect(okIn(form)).toHaveCount(1);
  // the BOQ offers no trade picker: the answer names only the estimating picker (CF-RG-16)
  await expect(okIn(form)).toHaveText('Added. It is in the estimating picker now.');
  await expect(alertIn(form)).toHaveCount(0);
  expect(sent()).toBe(1);
  expect(Number(await db.value(`SELECT count(*)::int FROM projects.trade_packages WHERE tenant_id = $1 AND code = $2`, [tenant.id, code]))).toBe(1);
  await page.reload();
  await expect(rowOf(page, code)).toHaveCount(1);
});

test('T-SET-238 · E8 add trade: a refusal wipes it', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await page.goto(PATH.trades);
  const form = await addForm(page);
  await field(form, 'code').fill('civil');
  await field(form, 'name').fill('Civil & masonry');
  await field(form, 'marginPct').fill('12%x');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A margin is a percentage between 0 and 100.');
  const values = {
    code: await field(form, 'code').inputValue(),
    name: await field(form, 'name').inputValue(),
    marginPct: await field(form, 'marginPct').inputValue(),
  };
  await bug('CF-CRM-09', {
    symptom: async () => {
      expect(values).toEqual({ code: '', name: '', marginPct: '' });
    },
    fixed: async () => {
      expect(values).toEqual({ code: 'civil', name: 'Civil & masonry', marginPct: '12%x' });
    },
  });
});

// 239–246 edit a trade of the test's own instead of the plan's "ELEC", which
// T-SET-113 (the other half of this module) creates and edits in the same pool.

// Plan deviation: `pool` → the worker's own tenant: the row adds a trade, and the pool's list would grow by one on every run.
test('T-SET-239 · E1 edit trade: the name cleared', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await mineTenant();
  const as = (role: Role) => asUser(userOf(tenant, role));
  const t = await ownTrade(tenant, tid(testId));
  const page = await as('admin');
  await page.goto(PATH.trades);
  const form = await editForm(page, t.code);
  await field(form, 'name').fill('');
  await force(form);
  await submitOf(form).click();
  // the empty name reaches `tradePackageInput.name` min(1), which the contract checks before sending
  await crashInstance(page, form, {
    refusal: 'Trade',
    unchanged: async () => {
      expect((await trade(tenant.id, t.code))?.['name']).toBe(t.name);
    },
  });
});

// Plan deviation: `pool` → the worker's own tenant: the row adds a trade, and the pool's list would grow by one on every run.
test('T-SET-240 · E2 edit trade: margin "abc"', async ({ asUser, testId }) => {
  const tenant = await mineTenant();
  const as = (role: Role) => asUser(userOf(tenant, role));
  const t = await ownTrade(tenant, tid(testId));
  const page = await as('admin');
  await page.goto(PATH.trades);
  const form = await editForm(page, t.code);
  await field(form, 'marginPct').fill('abc');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A margin is a percentage between 0 and 100.');
  await expect(alertIn(form)).toContainText('Nothing was saved.');
  expect((await trade(tenant.id, t.code))?.['default_margin_bp']).toBe(1250);
  await page.reload();
  await expect(rowOf(page, t.code).locator('td').nth(2)).toHaveText('12.5%');
});

// Plan deviation: `pool` → the worker's own tenant: the row adds a trade, and the pool's list would grow by one on every run.
test('T-SET-241 · E3 edit trade: Order `1e3`', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await mineTenant();
  const as = (role: Role) => asUser(userOf(tenant, role));
  const t = await ownTrade(tenant, tid(testId));
  const page = await as('admin');
  await page.goto(PATH.trades);
  const form = await editForm(page, t.code);
  await field(form, 'sortOrder').fill('1e3');
  await submitOf(form).click();
  await waitAnswered(page, form);
  const crashed = (await page.getByText(ERROR_PAGE).count()) > 0;
  await bug('CF-MNY-11', {
    symptom: async () => {
      expect(crashed, 'parseWholeNumber("1e3") throws past the `=== null` check: the error page').toBe(true);
    },
    fixed: async () => {
      expect(crashed).toBe(false);
      await expect(alertIn(form)).toContainText('The order has to be a whole number.');
    },
  });
  expect((await trade(tenant.id, t.code))?.['sort_order']).toBe(1);
});

// Plan deviation: `pool` → the worker's own tenant: the row adds a trade, and the pool's list would grow by one on every run.
test('T-SET-242 · E4 edit trade: without `manage_settings`', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await mineTenant();
  const as = (role: Role) => asUser(userOf(tenant, role));
  const apiAs = (role: Role) => api(userOf(tenant, role));
  const t = await ownTrade(tenant, tid(testId));
  for (const role of ['finance', 'zero'] as const) {
    const res = await apiAs(role).put(`/api/v1/settings/trade-packages/${t.id}`, {
      code: t.code,
      name: `${t.name} (${role})`,
      description: 'Wiring, DBs, light fixtures',
      defaultMarginBp: 1250,
      sortOrder: 1,
      isActive: true,
    });
    expect(res.status, `${role}: PUT /api/v1/settings/trade-packages/:id`).toBe(403);
  }
  expect((await trade(tenant.id, t.code))?.['name']).toBe(t.name);
  for (const role of ['finance', 'zero'] as const) {
    const page = await as(role);
    await n01(
      page,
      PATH.trades,
      'Save',
      'Refused',
      async () => {
        const form = await editForm(page, t.code);
        await field(form, 'name').fill(`${t.name} (ui ${role})`);
        await pressRefused(page, form);
      },
      1,
      // counted in the test's own trade row: the pool's list grows under both halves of this module
      (p) => rowOf(p, t.code),
    );
  }
  expect((await trade(tenant.id, t.code))?.['name']).toBe(t.name);
});

test('T-SET-243 · E5 edit trade: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.trades);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
});

// Plan deviation: `pool` → the worker's own tenant: the row adds a trade, and the pool's list would grow by one on every run.
test('T-SET-244 · E6 edit trade: two editors', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await mineTenant();
  const as = (role: Role) => asUser(userOf(tenant, role));
  const t = await ownTrade(tenant, tid(testId));
  const a = await as('admin');
  const b = await as('director');
  await a.goto(PATH.trades);
  await b.goto(PATH.trades);
  const formA = await editForm(a, t.code);
  const formB = await editForm(b, t.code);
  await field(formA, 'isActive').uncheck();
  await submitOf(formA).click();
  await expect(okIn(formA)).toHaveText('Retired. It is out of the pickers and still on every line already costed under it.');
  await field(formB, 'marginPct').fill('15');
  await submitOf(formB).click();
  await expectAnswered(b, formB);
  const row = await trade(tenant.id, t.code);
  await a.reload();
  const state = rowOf(a, t.code).locator('td').nth(1);
  await bug('CF-RG-07', {
    // B's stale page still had "In use" ticked; its save brings the retired trade back
    symptom: async () => {
      await expect(okIn(formB)).toHaveText('Saved.');
      expect({ active: row?.['is_active'], margin: row?.['default_margin_bp'] }).toEqual({ active: true, margin: 1500 });
      await expect(state).toHaveText('In use');
    },
    fixed: async () => {
      await expect(alertIn(formB)).toContainText('Nothing was saved.');
      expect({ active: row?.['is_active'], margin: row?.['default_margin_bp'] }).toEqual({ active: false, margin: 1250 });
      await expect(state).toHaveText('Retired');
    },
  });
});

// Plan deviation: `pool` → the worker's own tenant: the row adds a trade, and the pool's list would grow by one on every run.
test('T-SET-245 · E7 edit trade: a double click', async ({ asUser, testId }) => {
  const tenant = await mineTenant();
  const as = (role: Role) => asUser(userOf(tenant, role));
  const t = await ownTrade(tenant, tid(testId));
  const before = await trade(tenant.id, t.code);
  const page = await as('admin');
  await page.goto(PATH.trades);
  const form = await editForm(page, t.code);
  const sent = await doubleSubmit(page, form, PATH.trades, 'Saving…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toHaveText('Saved.');
  expect(sent()).toBe(1);
  const after = await trade(tenant.id, t.code);
  expect(after?.['updated']).not.toBe(before?.['updated']);
  expect({ ...after, updated: null }).toEqual({ ...before, updated: null });
  await page.reload();
  await expect(rowOf(page, t.code).locator('td').nth(1)).toHaveText('In use');
  await expect(rowOf(page, t.code).locator('td').nth(2)).toHaveText('12.5%');
});

// Plan deviation: `pool` → the worker's own tenant: the row adds a trade, and the pool's list would grow by one on every run.
test('T-SET-246 · E8 edit trade: a refusal wipes the edit', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await mineTenant();
  const as = (role: Role) => asUser(userOf(tenant, role));
  const t = await ownTrade(tenant, tid(testId));
  const page = await as('admin');
  await page.goto(PATH.trades);
  const form = await editForm(page, t.code);
  await field(form, 'name').fill('Electrical & ELV');
  await field(form, 'marginPct').fill('abc');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expectNoCrash(page);
  await expect(alertIn(form)).toContainText('A margin is a percentage between 0 and 100.');
  const name = await field(form, 'name').inputValue();
  await bug('CF-CRM-09', {
    symptom: async () => {
      expect(name).toBe(t.name);
    },
    fixed: async () => {
      expect(name).toBe('Electrical & ELV');
    },
  });
  expect((await trade(tenant.id, t.code))?.['name']).toBe(t.name);
});
