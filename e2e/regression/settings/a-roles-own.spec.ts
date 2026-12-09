import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { PROVISION_TIMEOUT, card, formWith, ownTenantOnce, refused, saved, userOf } from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET-076–079: the Administrator role edited by the administrator — in a
 * tenant of its own (plan fixture `own`), because these rows change what the
 * only administrator may do. The file runs in order and T-SET-076, which locks
 * the firm out of role edits, runs last.
 */

test.describe.configure({ mode: 'default' });

const own = ownTenantOnce('admin-role', ['admin']);
let tenant: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await own();
});

function adminForm(page: Page): Locator {
  return formWith(card(page, /^Administrator$/), 'Save Administrator');
}

async function adminGrants(): Promise<string[]> {
  const rows = await db.many(`SELECT grant_key FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'admin' ORDER BY grant_key`, [tenant.id]);
  return rows.map((r) => String(r['grant_key']));
}

/**
 * Tick or untick one named permission on the Administrator form and save it.
 * Returns the form and the success message the action writes for what was sent,
 * counted from the boxes before the press.
 */
async function saveAdmin(page: Page, permission: string, tick: boolean): Promise<{ form: Locator; message: string }> {
  await page.goto('/settings/roles');
  const form = adminForm(page);
  await formHydrated(form);
  const box = form.getByRole('checkbox', { name: permission, exact: true });
  if (tick) await box.check();
  else await box.uncheck();
  const modules = await form.locator('input[name="module"]:checked').count();
  const actions = await form.locator('input[name="action"]:checked').count();
  await form.getByRole('button', { name: 'Save Administrator' }).click();
  return { form, message: `Saved. admin now has ${String(modules)} modules and ${String(actions)} named permissions, and is recorded as confirmed.` };
}

test('T-SET-079 · Roles: granting "Create purchase orders" to Administrator gives it New order', async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  // the administrator holds it by default since N-05 (migration 0124): taken away first, so the grant is what is seen
  const taken = await saveAdmin(page, 'Create purchase orders', false);
  await expect(saved(taken.form)).toHaveText(taken.message);
  await page.goto('/');
  await page.getByRole('button', { name: 'New · C' }).click();
  await expect(page.getByRole('menu', { name: 'New' }).getByRole('menuitem', { name: /^New order/ })).toHaveCount(0);
  const { form, message } = await saveAdmin(page, 'Create purchase orders', true);
  await expect(saved(form)).toHaveText(message);
  await page.goto('/');
  await page.getByRole('button', { name: 'New · C' }).click();
  await expect(page.getByRole('menu', { name: 'New' }).getByRole('menuitem', { name: /^New order/ })).toHaveCount(1);
  await page.reload();
  await page.getByRole('button', { name: 'New · C' }).click();
  await expect(page.getByRole('menu', { name: 'New' }).getByRole('menuitem', { name: /^New order/ })).toHaveCount(1);
  const me = await api(userOf(tenant, 'admin')).get<{ actions: string[] }>('/api/v1/identity/me/entitlements');
  expect(me.body.actions).toContain('create_po');
});

test('T-SET-078 · Roles: an administrator grants itself payment powers, unaudited', { tag: ['@bug'] }, async ({ asUser }) => {
  const since = String(await db.value(`SELECT now()::text`));
  const page = await asUser(userOf(tenant, 'admin'));
  // the activity log's line for a refused grant change ("role grants refused — Role …"): this file makes no other, and
  // the log is newest first, so it is on the first page whatever earlier role changes the tenant holds
  const refusedLines = page.locator('ul.list.day li').filter({ hasText: 'role grants refused' });
  const { form, message } = await saveAdmin(page, 'Approve payments', true);
  await expect(saved(form).or(refused(form))).toBeVisible();
  const events = async () =>
    db.many(
      `SELECT action, entity_type, entity_id FROM workflow.audit_events WHERE tenant_id = $1 AND occurred_at >= $2::timestamptz
        AND (entity_type ILIKE '%role%' OR action ILIKE '%role%' OR action ILIKE '%grant%')`,
      [tenant.id, since],
    );
  await expectNotThrottled(page);
  await bug('RPT-C-7', {
    symptom: async () => {
      // the administrator widens its own role, and nothing records it
      await expect(saved(form)).toHaveText(message);
      await page.reload();
      await expect(adminForm(page).getByRole('checkbox', { name: 'Approve payments', exact: true })).toBeChecked();
      expect(await adminGrants()).toContain('approve_payment');
      expect(await events()).toEqual([]);
      await page.goto('/settings/audit');
      await expect(page.locator('main header.pgh h1')).toBeVisible();
      await expect(refusedLines).toHaveCount(0);
    },
    fixed: async () => {
      // the payment-power ceiling: a role is not given a power over payments by someone who holds it themselves, nor
      // by someone who does not hold it (`role-change-guard.ts`); the refused attempt is on the trail
      await expect(refused(form)).toContainText('You cannot give your own role a power over payments.');
      await page.reload();
      await expect(adminForm(page).getByRole('checkbox', { name: 'Approve payments', exact: true })).not.toBeChecked();
      expect(await adminGrants()).not.toContain('approve_payment');
      expect(await events()).toEqual([{ action: 'role.grants_refused', entity_type: 'role', entity_id: 'admin' }]);
      await page.goto('/settings/audit');
      await expect(refusedLines).toHaveCount(1);
    },
  });
});

test('T-SET-077 · Roles: three offered permissions do nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  const { form, message } = await saveAdmin(page, 'Export data', false);
  await expect(saved(form)).toHaveText(message);
  await page.reload();
  await expect(adminForm(page).getByRole('checkbox', { name: 'Export data', exact: true })).not.toBeChecked();
  expect(await adminGrants()).not.toContain('export_data');
  const res = await page.request.get('/export/leads', { maxRedirects: 0 });
  await expectNotThrottled(page);
  await bug('CF-MNY-10', {
    symptom: async () => {
      expect(res.status()).toBe(200);
      expect(res.headers()['content-type'] ?? '').toContain('text/csv');
    },
    fixed: async () => {
      expect(res.status()).toBe(403);
    },
  });
});

test('T-SET-076 · Roles: the administrator can lock the firm out', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  const { form: first, message } = await saveAdmin(page, 'Manage people and roles', false);
  await expectNotThrottled(page);
  await bug('CF-MNY-10', {
    symptom: async () => {
      await expect(saved(first)).toHaveText(message);
      expect(await adminGrants()).not.toContain('manage_users');
      // reload, tick it again, save: now refused, and nothing can put it back
      const { form: second } = await saveAdmin(page, 'Manage people and roles', true);
      await expect(refused(second).locator('strong.t')).toHaveText(
        /^Changing roles needs the "Manage people and roles" permission\. \(FORBIDDEN, request [^)]+\)$/,
      );
      await expect(refused(second)).toContainText('Nothing was saved.');
      await page.reload();
      await expect(adminForm(page).getByRole('checkbox', { name: 'Manage people and roles', exact: true })).not.toBeChecked();
      expect(await adminGrants()).not.toContain('manage_users');
    },
    fixed: async () => {
      await expect(refused(first)).toBeVisible();
      await page.reload();
      await expect(adminForm(page).getByRole('checkbox', { name: 'Manage people and roles', exact: true })).toBeChecked();
      expect(await adminGrants()).toContain('manage_users');
    },
  });
});
