import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import type { Tenant } from '../support/tenants';
import { PATH, UNREACHABLE, countOf, doubleSubmit, expectAnswered, formBy, n01, okIn, outsiderIds, ownTenant, pressRefused, submitOf, userOf } from './_helpers-b';

/**
 * T-SET: Settings › Modules (`settings/modules/page.tsx`, `ModuleToggle`, `setModule`).
 *
 * Provisioning switches every optional module on (`enableAllModules`), so the
 * own-tenant rows switch theirs off through the API first.
 */

const rowOf = (page: Page, title: string) => page.locator('table.tbl tbody tr').filter({ has: page.locator('td', { hasText: new RegExp(`^${title}$`) }) });

async function toggle(page: Page, title: string, label: string): Promise<Locator> {
  const row = rowOf(page, title);
  await expect(row).toHaveCount(1);
  return formBy(row, label);
}

async function moduleRow(tenantId: string, key: string) {
  return db.many(`SELECT enabled, changed_by FROM tenancy.tenant_modules WHERE tenant_id = $1 AND module_key = $2`, [tenantId, key]);
}

async function setModule(tenant: Tenant, key: string, enabled: boolean): Promise<void> {
  expectStatus(await api(userOf(tenant, 'admin')).put(`/api/v1/settings/modules/${key}`, { enabled }), 200, `set ${key} ${String(enabled)}`);
}

test('T-SET-182 · E4 module toggle: without `manage_settings`', { tag: ['@bug'] }, async ({ tenant, as, apiAs }) => {
  const [before] = await moduleRow(tenant.id, 'warranty');
  const enabled = before?.['enabled'] === true;
  for (const role of ['finance', 'zero'] as const) {
    // the state it already has, so a wrongly accepted write would change nothing but `changed_by`
    const res = await apiAs(role).put('/api/v1/settings/modules/warranty', { enabled });
    expect(res.status, `${role}: PUT /api/v1/settings/modules/warranty`).toBe(403);
  }
  const label = enabled ? 'Turn off Warranty' : 'Turn on Warranty';
  for (const role of ['finance', 'zero'] as const) {
    const page = await as(role);
    await n01(page, PATH.modules, label, 'Refused', async (form) => {
      await pressRefused(page, form);
    });
  }
  const after = await moduleRow(tenant.id, 'warranty');
  expect(after).toHaveLength(1);
  expect(after[0]?.['enabled']).toBe(enabled);
  expect(await countOf(`SELECT count(*)::int FROM tenancy.tenant_modules WHERE tenant_id = $1 AND changed_by = ANY($2::uuid[])`, [tenant.id, await outsiderIds(tenant)])).toBe(0);
});

test('T-SET-183 · E5 module toggle: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.modules);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Turn (on|off) / })).toHaveCount(0);
});

test('T-SET-184 · E6 module toggle: two tabs both turn it on', async ({ asUser }) => {
  const own = await ownTenant();
  await setModule(own, 'warranty', false);
  const a = await asUser(userOf(own, 'admin'));
  const b = await asUser(userOf(own, 'admin'));
  await a.goto(PATH.modules);
  await b.goto(PATH.modules);
  const formA = await toggle(a, 'Warranty', 'Turn on Warranty');
  const formB = await toggle(b, 'Warranty', 'Turn on Warranty');
  await submitOf(formA).click();
  await expect(okIn(formA)).toHaveText('That module is on. It is in the navigation now.');
  await submitOf(formB).click();
  await expectAnswered(b, formB);
  // the form sends the state it wants, not a toggle: the stale tab also turns it ON
  await expect(okIn(formB)).toHaveText('That module is on. It is in the navigation now.');
  const rows = await moduleRow(own.id, 'warranty');
  expect(rows).toHaveLength(1);
  expect(rows[0]?.['enabled']).toBe(true);
  for (const p of [a, b]) {
    await p.reload();
    await expect(rowOf(p, 'Warranty').locator('td').nth(1)).toHaveText('On');
  }
});

test('T-SET-185 · E7 module toggle: a double click', async ({ asUser }) => {
  const own = await ownTenant();
  await setModule(own, 'handover', false);
  const page = await asUser(userOf(own, 'admin'));
  await page.goto(PATH.modules);
  const form = await toggle(page, 'Handover', 'Turn on Handover');
  const sent = await doubleSubmit(page, form, PATH.modules, 'Saving…');
  await expect(okIn(form)).toHaveText('That module is on. It is in the navigation now.');
  expect(sent()).toBe(1);
  const rows = await moduleRow(own.id, 'handover');
  expect(rows).toHaveLength(1);
  expect(rows[0]?.['enabled']).toBe(true);
  await page.reload();
  await expect(rowOf(page, 'Handover').locator('td').nth(1)).toHaveText('On');
  await expect(rowOf(page, 'Handover').getByRole('button', { name: 'Turn off Handover' })).toHaveCount(1);
});
