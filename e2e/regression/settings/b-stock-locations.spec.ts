import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { uniqueName } from '../support/ids';
import {
  PATH,
  SEEDED,
  UNREACHABLE,
  alertIn,
  bareTenant,
  crashInstance,
  crashThenReset,
  doubleSubmit,
  expectAnswered,
  expectNoCrash,
  field,
  force,
  formBy,
  makeProject,
  mineTenant,
  okIn,
  ownTenant,
  padTo,
  section,
  submitOf,
  tamperValue,
  userOf,
  tid,
} from './_helpers-b';

/** T-SET: Settings › Stock locations (`settings/inventory/page.tsx`, `forms.tsx`, `actions.ts` createStockLocation). */

const locations = (page: Page) => section(page, 'Stock locations').last();
const rows = (page: Page) => locations(page).locator('table.tbl tbody tr');
const rowNamed = (page: Page, name: string) => rows(page).filter({ has: page.locator('td', { hasText: name }) });
const pager = (page: Page) => locations(page).locator('.pager .count');

async function registerForm(page: Page) {
  return formBy(locations(page), 'Register location');
}

async function countNamed(tenantId: string, name: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM procurement.stock_locations WHERE tenant_id = $1 AND name = $2`, [tenantId, name]));
}

async function countAll(tenantId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM procurement.stock_locations WHERE tenant_id = $1`, [tenantId]));
}

test('T-SET-145 · L1 stock locations: none registered', async ({ asUser }) => {
  const bare = await bareTenant();
  const page = await asUser(userOf(bare, 'admin'));
  await page.goto(PATH.inventory);
  await expect(locations(page).locator('h2.ct .sub')).toHaveText('0 registered');
  await expect(page.getByText('No locations registered', { exact: true })).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
});

test('T-SET-146 · L5 stock locations: the pager', async ({ asUser }) => {
  const own = await ownTenant();
  const page = await asUser(userOf(own, 'admin'));
  await page.goto(PATH.inventory);
  await expect(pager(page)).toHaveText(`Showing 1–50 of ${String(SEEDED.locations)} locations`);
  await expect(rows(page)).toHaveCount(50);
  await locations(page).getByRole('link', { name: 'Next page' }).click();
  await expect(pager(page)).toHaveText('Showing 51–51 of 51 locations');
  await expect(rows(page)).toHaveCount(1);
});

// Plan deviation: `pool` → the worker's own tenant. The list is a 50-row window
// over every location the pool has gathered across runs (review rule 5), and the
// row is made here rather than relying on T-SET-127 having run first.
test('T-SET-147 · L6 stock locations: a new location appears', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const name = uniqueName('Whitefield central store', tid(testId));
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.inventory);
  await expect(rowNamed(page, name)).toHaveCount(0);
  const form = await registerForm(page);
  await field(form, 'name').fill(name);
  await field(form, 'kind').selectOption('store');
  await submitOf(form).click();
  await expect(okIn(form)).toHaveText(`${name} registered.`);
  const row = rowNamed(page, name);
  await expect(row).toHaveCount(1);
  await expect(row.locator('td').nth(1)).toHaveText('Store');
  await expect(row.locator('td').nth(2)).toHaveText('In use');
  await page.reload();
  await expect(rowNamed(page, name)).toHaveCount(1);
  await expect(rowNamed(page, name).locator('td').nth(2)).toHaveText('In use');
  expect(await countNamed(mine.id, name)).toBe(1);
});

test('T-SET-148 · L7 stock locations: a failed read', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.inventory);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByText('No locations registered', { exact: true })).toHaveCount(0);
});

// Plan deviation: `pool` → the worker's own tenant: "no row" is a count over the
// whole tenant, which the pool's other specs change at the same time (review rule 5).
test('T-SET-259 · E1 location: no name', async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await countAll(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.inventory);
  const form = await registerForm(page);
  await force(form);
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A location needs a name.');
  await expect(alertIn(form)).toContainText('Nothing was saved.');
  expect(await countAll(mine.id)).toBe(before);
  await page.reload();
  expect(await countAll(mine.id)).toBe(before);
});

// Plan deviation: `pool` → the worker's own tenant. The reload re-reads the list,
// a 50-row window over every location the pool has gathered across runs (review rule 5).
test('T-SET-260 · E2 location: a tampered kind', async ({ asUser, testId }) => {
  const tenant = await mineTenant();
  const name = uniqueName('Yard 2', tid(testId));
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto(PATH.inventory);
  const form = await registerForm(page);
  await field(form, 'name').fill(name);
  const kind = field(form, 'kind');
  await kind.selectOption('site');
  await tamperValue(kind.locator('option[value="site"]'), 'warehouse');
  expect(await kind.inputValue()).toBe('warehouse');
  await submitOf(form).click();
  await expectAnswered(page, form);
  // the action coerces anything but "site" to a store
  await expect(okIn(form)).toHaveText(`${name} registered.`);
  const row = await db.one(`SELECT kind, project_id FROM procurement.stock_locations WHERE tenant_id = $1 AND name = $2`, [tenant.id, name]);
  expect(row['kind']).toBe('store');
  expect(row['project_id']).toBeNull();
  await page.reload();
  await expect(rowNamed(page, name).locator('td').nth(1)).toHaveText('Store');
});

// Plan deviation: `pool` → the worker's own tenant. The reload re-reads the list,
// a 50-row window over every location the pool has gathered across runs (review rule 5).
test('T-SET-261 · E3 location: 120 and 121 characters', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await mineTenant();
  const n120 = padTo(`${uniqueName('Electronic City store', tid(testId))} `, 120);
  const n121 = padTo(`${uniqueName('Electronic City annexe', tid(testId))} `, 121);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto(PATH.inventory);
  let form = await registerForm(page);
  await field(form, 'name').fill(n120);
  await submitOf(form).click();
  await expect(okIn(form)).toHaveText(`${n120} registered.`);
  const stored = await db.one(`SELECT name FROM procurement.stock_locations WHERE tenant_id = $1 AND name = $2`, [tenant.id, n120]);
  expect(stored['name']).toBe(n120);
  await page.reload();
  await expect(rowNamed(page, n120)).toHaveCount(1);

  // 121 is past `createStockLocationInput.name` max 120: the contract refuses it
  form = await registerForm(page);
  await field(form, 'name').fill(n121);
  await submitOf(form).click();
  await crashInstance(page, form, {
    refusal: 'name',
    kept: async () => {
      expect(await field(form, 'name').inputValue()).toBe(n121);
    },
    unchanged: async () => {
      expect(await countNamed(tenant.id, n121)).toBe(0);
    },
  });
});

// Plan deviation: `pool` → the worker's own tenant. Today the probes are accepted (CF-RG-04), so every run
// would leave four locations in the pool; in a tenant of this worker's own they go when the run's tenants do.
test('T-SET-262 · E4 location: without `manage_settings`', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const mine = await mineTenant();
  // every probe name carries the test id and the run (`uniqueName`), so a stray row is recognisable
  const probe = (via: string, role: string) => uniqueName(`Probe store ${via} ${role}`, tid(testId));

  // the API half: CF-RG-04, the route registers a location for a login without `manage_settings`
  const answered: Record<string, number> = {};
  const written: Record<string, number> = {};
  for (const role of ['finance', 'zero'] as const) {
    answered[role] = (await api(userOf(mine, role)).post('/api/v1/purchase-orders/stock/locations', { name: probe('api', role), kind: 'store' })).status;
    written[role] = await countNamed(mine.id, probe('api', role));
  }
  await bug('CF-RG-04', {
    symptom: async () => {
      expect({ answered, written }).toEqual({ answered: { finance: 201, zero: 201 }, written: { finance: 1, zero: 1 } });
    },
    fixed: async () => {
      expect({ answered, written }).toEqual({ answered: { finance: 403, zero: 403 }, written: { finance: 0, zero: 0 } });
    },
  });

  // the UI half: N-01, the form is drawn for them; and pressing it goes to the same route (CF-RG-04)
  const pages = { finance: await asUser(userOf(mine, 'finance')), zero: await asUser(userOf(mine, 'zero')) };
  const drawn: Record<string, number> = {};
  for (const [role, page] of Object.entries(pages)) {
    await page.goto(PATH.inventory);
    const button = page.getByRole('button', { name: 'Register location', exact: true });
    // the page streams in after its skeleton: count once the form, or the refusal, is drawn
    await expect(button.or(page.getByText(role === 'zero' ? 'Not here' : 'Refused', { exact: true })).first()).toBeVisible();
    await expectNoCrash(page);
    drawn[role] = await button.count();
  }
  await bug('N-01', {
    symptom: async () => {
      expect(drawn).toEqual({ finance: 1, zero: 1 });
      for (const [role, page] of Object.entries(pages)) {
        const form = await registerForm(page);
        await field(form, 'name').fill(probe('ui', role));
        await submitOf(form).click();
        await expectAnswered(page, form);
        const now = await countNamed(mine.id, probe('ui', role));
        await bug('CF-RG-04', {
          symptom: async () => {
            await expect(okIn(form)).toHaveText(`${probe('ui', role)} registered.`);
            expect(now).toBe(1);
            await page.reload();
            await expect(rowNamed(page, probe('ui', role))).toHaveCount(1);
          },
          fixed: async () => {
            await expect(alertIn(form)).toContainText('Nothing was saved.');
            expect(now).toBe(0);
            await page.reload();
            await expect(rowNamed(page, probe('ui', role))).toHaveCount(0);
          },
        });
      }
    },
    fixed: async () => {
      expect(drawn).toEqual({ finance: 0, zero: 0 });
      // outOfReach checks the module first: finance lacks the action, zero-role lacks `inventory`
      await expect(pages.finance.getByText('Refused', { exact: true }).first()).toBeVisible();
      await expect(pages.zero.getByText('Not here', { exact: true }).first()).toBeVisible();
    },
  });
});

test('T-SET-263 · E5 location: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.inventory);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Register location' })).toHaveCount(0);
});

// Plan deviation: `pool` → the worker's own tenant. The reload re-reads the list,
// a 50-row window over every location the pool has gathered across runs (review rule 5).
test('T-SET-264 · E7 location: a double click registers once', async ({ asUser, testId }) => {
  const tenant = await mineTenant();
  // plan deviation: "Hebbal yard" carries the test's tag, as names are unique per tenant and runs repeat
  const name = uniqueName('Hebbal yard', tid(testId));
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto(PATH.inventory);
  const form = await registerForm(page);
  await field(form, 'name').fill(name);
  const sent = await doubleSubmit(page, form, PATH.inventory, 'Registering…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toHaveText(`${name} registered.`);
  await expect(alertIn(form)).toHaveCount(0);
  expect(sent()).toBe(1);
  expect(await countNamed(tenant.id, name)).toBe(1);
  await page.reload();
  await expect(rowNamed(page, name)).toHaveCount(1);
});

// Plan deviation: `pool` → the worker's own tenant: the Project choice is read
// through `listProjects?limit=200`, a window the pool outgrows (review rule 5).
test('T-SET-265 · E8 location: a refusal wipes the form', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const project = await makeProject(mine, tid(testId));
  const n300 = padTo(`${uniqueName('Sarjapur site store', tid(testId))} `, 300);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.inventory);
  const form = await registerForm(page);
  await field(form, 'name').fill(n300);
  await field(form, 'kind').selectOption('site');
  await field(form, 'projectId').selectOption(project.id);
  await submitOf(form).click();
  // the plan's trigger, a 300-character name, is past `createStockLocationInput.name` max 120: root cause 3
  await crashThenReset(page, form, {
    refusal: 'name',
    unchanged: async () => {
      expect(await countNamed(mine.id, n300)).toBe(0);
    },
    read: async () => ({
      name: await field(form, 'name').inputValue(),
      kind: await field(form, 'kind').inputValue(),
      projectId: await field(form, 'projectId').inputValue(),
    }),
    reset: { name: '', kind: 'store', projectId: '' },
    typed: { name: n300, kind: 'site', projectId: project.id },
  });
});
