import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api, expectStatus } from '../support/api';
import { db, grantsVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import { uniqueCode } from '../support/ids';
import type { Tenant } from '../support/tenants';
import {
  PROVISION_TIMEOUT,
  SALES_FIXTURE_MODULES,
  card,
  formWith,
  refusal,
  restoreSales,
  saved,
  userOf,
  workerTenant,
} from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET-071–075: Roles — saving a role's grants, and adding a role.
 *
 * Plan deviation: fixture `pool` → the worker tenant (`workerTenant`), because
 * the `b-*` role rows (160–166) save the same roles' grants in the pooled
 * tenant at the same moment, and one Save sends the whole set (last write
 * wins). Sales' grants are put back to the provisional default before each
 * test that needs them and after the file.
 */

test.describe.configure({ mode: 'default' });

let tenant: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await workerTenant();
});

test.afterAll(async () => {
  await restoreSales(tenant);
});

function roleForm(page: Page, label: string): Locator {
  return formWith(card(page, new RegExp(`^${label}$`)), `Save ${label}`);
}

async function withoutDocuments(): Promise<void> {
  expectStatus(
    await api(userOf(tenant, 'admin')).put('/api/v1/identity/roles/sales/grants', {
      modules: SALES_FIXTURE_MODULES.filter((m) => m !== 'documents'),
      actions: [],
      expectedGrantsVersion: await grantsVersion(tenant.id, 'sales'),
    }),
    [200, 204],
    'sales without documents',
  );
}

test("T-SET-071 · Roles: save a role's grants", { tag: ['@bug'] }, async ({ asUser }) => {
  await restoreSales(tenant);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/roles');
  const form = roleForm(page, 'Sales');
  await formHydrated(form);
  const documents = form.getByRole('checkbox', { name: 'Documents', exact: true });
  await expect(documents).toBeChecked();
  await documents.uncheck();
  const ticked = await form.locator('input[name="module"]:checked').count();
  expect(ticked).toBe(SALES_FIXTURE_MODULES.length - 1);
  await form.getByRole('button', { name: 'Save Sales' }).click();
  await expect(saved(form)).toHaveText(`Saved. sales now has ${String(ticked)} modules and 0 named permissions, and is recorded as confirmed.`);
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(roleForm(page, 'Sales').getByRole('checkbox', { name: 'Documents', exact: true }), pass).not.toBeChecked();
  }
  const rows = await db.many(`SELECT grant_key, status FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'sales' ORDER BY grant_key`, [tenant.id]);
  expect(rows.map((r) => r['grant_key'])).toEqual(SALES_FIXTURE_MODULES.filter((m) => m !== 'documents').sort());
  expect(new Set(rows.map((r) => r['status']))).toEqual(new Set(['confirmed']));
  const pill = (): Locator => roleForm(page, 'Sales').locator('label').filter({ hasText: /^Screens Sales may reach/ }).locator('.pill');
  await page.goto('/settings/roles');
  await expectNotThrottled(page);
  await bug('CF-RG-05', {
    symptom: async () => {
      // the grants are confirmed, the role's pill is not: it reads role_catalog.status, which saving never changes
      await expect(pill()).toHaveText('Provisional');
      await page.reload();
      await expect(pill()).toHaveText('Provisional');
      expect(await db.value(`SELECT status FROM identity.role_catalog WHERE tenant_id = $1 AND role_key = 'sales'`, [tenant.id])).toBe('provisional');
    },
    fixed: async () => {
      await expect(pill()).toHaveText('Confirmed');
      await page.reload();
      await expect(pill()).toHaveText('Confirmed');
    },
  });
});

test("T-SET-072 · Roles: a saved grant changes that role's menu", async ({ asUser }) => {
  await withoutDocuments();
  const page = await asUser(userOf(tenant, 'sales'));
  await page.goto('/');
  const main = page.getByRole('navigation', { name: 'Main' });
  await expect(main.locator('a[href="/crm"]')).toHaveCount(1);
  await expect(main.locator('a[href="/documents"]')).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('navigation', { name: 'Main' }).locator('a[href="/documents"]')).toHaveCount(0);
});

test('T-SET-073 · Roles: removing a module does not close its page', { tag: ['@bug'] }, async ({ asUser }) => {
  await withoutDocuments();
  const page = await asUser(userOf(tenant, 'sales'));
  await page.goto('/documents');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expectNotThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      // the vault, drawn in full for a role that no longer holds the module
      // by role, so a hidden loading fallback's heading is not counted beside the page's own
      await expect(page.getByRole('heading', { level: 1 })).toContainText('All documents');
      await expect(refusal(page, 'Not here')).toHaveCount(0);
    },
    fixed: async () => {
      // N-01's fix decides whether an out-of-reach module draws the shell's refusal ("Not here")
      // or the page's own not-found state, as a switched-off module does today; both refuse
      await expect(refusal(page, 'Not here').or(page.getByText('This page could not be found')).first()).toBeVisible();
    },
  });
});

test('T-SET-074 · Roles: add a role', async ({ asUser, testId }) => {
  const key = `qs_${uniqueCode('', testId).replace(/^-/, '').toLowerCase()}`;
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/roles');
  const form = formWith(card(page, 'Add a role'), 'Add role');
  await formHydrated(form);
  await form.locator('[name="key"]').fill(key);
  await form.locator('[name="label"]').fill('Quantity surveyor');
  await form.getByRole('button', { name: 'Add role' }).click();
  await expect(saved(form)).toHaveText('Added Quantity surveyor. It starts with no permissions at all — grant them below.');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    const section = card(page, /^Quantity surveyor$/);
    await expect(section, pass).toHaveCount(1);
    await expect(section.locator('input[type="checkbox"]:checked'), pass).toHaveCount(0);
    await expect(section.locator('input[name="roleKey"]')).toHaveValue(key);
  }
  expect(await db.one(`SELECT role_key, label FROM identity.role_catalog WHERE tenant_id = $1 AND role_key = $2`, [tenant.id, key])).toEqual({
    role_key: key,
    label: 'Quantity surveyor',
  });
  expect(await db.value(`SELECT count(*)::int FROM identity.role_grants WHERE tenant_id = $1 AND role_key = $2`, [tenant.id, key])).toBe(0);
});

test('T-SET-075 · Roles: a new role can be held by nobody', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const key = `qsn_${uniqueCode('', testId).replace(/^-/, '').toLowerCase()}`;
  expectStatus(await api(userOf(tenant, 'admin')).post('/api/v1/identity/roles', { key, label: 'Estimator' }), [200, 201], 'add a role');
  const page = await asUser(userOf(tenant, 'admin'));
  await expectNotThrottled(page);
  await bug('CF-MNY-02', {
    symptom: async () => {
      // People: no control offers a role to a person
      await page.goto('/settings/people');
      const people = card(page, /^People — /);
      await expect(people.locator('select, input:not([type="hidden"]), button')).toHaveCount(0);
      await expect(page.locator('option', { hasText: 'Estimator' })).toHaveCount(0);
      // Roles: the new role's section edits its grants only; nothing names a person
      await page.goto('/settings/roles');
      const section = card(page, /^Estimator$/);
      await expect(section).toHaveCount(1);
      await expect(section.locator('select, [name="principalId"]')).toHaveCount(0);
      await expect(section.getByText(userOf(tenant, 'director'))).toHaveCount(0);
      expect(await db.value(`SELECT count(*)::int FROM identity.principals WHERE tenant_id = $1 AND $2 = ANY(roles)`, [tenant.id, key])).toBe(0);
    },
    fixed: async () => {
      await page.goto('/settings/people');
      const row = card(page, /^People — /).locator('tbody tr', { hasText: userOf(tenant, 'director') });
      await row.locator('select').first().selectOption({ label: 'Estimator' });
      await row.getByRole('button').first().click();
      await expect(row.locator('.pill', { hasText: key })).toHaveCount(1);
      await page.reload();
      await expect(card(page, /^People — /).locator('tbody tr', { hasText: userOf(tenant, 'director') }).locator('.pill', { hasText: key })).toHaveCount(1);
      expect(await db.value(`SELECT $2 = ANY(roles) FROM identity.principals WHERE tenant_id = $1 AND email = $3`, [tenant.id, key, userOf(tenant, 'director')])).toBe(true);
    },
  });
});
