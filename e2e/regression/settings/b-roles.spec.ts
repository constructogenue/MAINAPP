import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db, grantsVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import { uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { PATH, UNREACHABLE, alertIn, crashInstance, doubleSubmit, expectAnswered, expectNoCrash, field, force, formBy, mainNav, mineTenant, n01, okIn, padTo, roleId, roleKey, section, submitOf, tamperValue, userOf, tid } from './_helpers-b';
import { formHydrated } from '../support/hydration';

/**
 * T-SET: Settings › Roles (`settings/roles/page.tsx`, `RoleGrantsForm`,
 * `AddRoleForm`, `saveRoleGrants`, `addRole`).
 *
 * Plan deviation for the rows that save grants or add roles (160, 161, 164,
 * 165, 169, 172): `pool` → the worker's own tenant. The a-* specs save Sales's
 * and the Administrator's grants in the pool at the same time (T-SET-071–079),
 * and T-SET-005 reads the pool's list of role sections, which every added role
 * would lengthen for good.
 */

const MODULE = 'input[name="module"]';
const ACTION = 'input[name="action"]';

async function grantsForm(page: Page, label: string): Promise<Locator> {
  return formBy(section(page, label), `Save ${label}`);
}

async function ticked(form: Locator, selector: string): Promise<string[]> {
  return form.locator(`${selector}:checked`).evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
}

async function grants(tenantId: string, role: string, kind?: 'module' | 'action'): Promise<string[]> {
  const rows = await db.many(
    `SELECT grant_key FROM identity.role_grants WHERE tenant_id = $1 AND role_key = $2 ${kind === undefined ? '' : 'AND grant_kind = $3'} ORDER BY grant_key`,
    kind === undefined ? [tenantId, role] : [tenantId, role, kind],
  );
  return rows.map((r) => String(r['grant_key']));
}

async function setGrants(tenant: Tenant, role: string, modules: readonly string[], actions: readonly string[]): Promise<void> {
  expectStatus(await api(userOf(tenant, 'admin')).put(`/api/v1/identity/roles/${role}/grants`, { modules, actions, expectedGrantsVersion: await grantsVersion(tenant.id, role) }), [200, 204], `set ${role} grants`);
}

// the legacy's eleven-module floor, saved on sales by these tests (sales' default until N-06 gave it Today and Sales)
const SALES_MODULES = ['boq', 'change_orders', 'client_billing', 'crm', 'dashboard', 'design_build', 'documents', 'estimation', 'inventory', 'project_team', 'site_controls'];

async function addRoleForm(page: Page): Promise<Locator> {
  return formBy(section(page, 'Add a role'), 'Add role');
}

async function catalogRow(tenantId: string, key: string) {
  return db.maybe(`SELECT role_key, label FROM identity.role_catalog WHERE tenant_id = $1 AND role_key = $2`, [tenantId, key]);
}

test('T-SET-160 · E2 roles: a tampered module key is dropped', async ({ asUser }) => {
  const mine = await mineTenant();
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.roles);
  const form = await grantsForm(page, 'Sales');
  await formHydrated(form); // a box added before React hydrates the form would be dropped by it
  await form.evaluate((f) => {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.name = 'module';
    box.value = 'warp_drive';
    box.checked = true;
    label.append(box, 'Warp drive');
    f.prepend(label);
  });
  const modules = (await ticked(form, MODULE)).filter((m) => m !== 'warp_drive').sort();
  const actions = (await ticked(form, ACTION)).sort();
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(okIn(form)).toHaveText(
    `Saved. sales now has ${String(modules.length)} modules and ${String(actions.length)} named permissions, and is recorded as confirmed.`,
  );
  expect(Number(await db.value(`SELECT count(*)::int FROM identity.role_grants WHERE tenant_id = $1 AND grant_key = 'warp_drive'`, [mine.id]))).toBe(0);
  expect(await grants(mine.id, 'sales', 'module')).toEqual(modules);
  await page.reload();
  const after = await grantsForm(page, 'Sales');
  expect((await ticked(after, MODULE)).sort()).toEqual(modules);
});

test('T-SET-161 · E3 roles: untick everything', async ({ asUser }) => {
  const mine = await mineTenant();
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.roles);
  const form = await grantsForm(page, 'Designer');
  for (const name of ['module', 'action']) {
    for (const value of await ticked(form, `input[name="${name}"]`)) await form.locator(`input[name="${name}"][value="${value}"]`).uncheck();
  }
  expect({ modules: await ticked(form, MODULE), actions: await ticked(form, ACTION) }).toEqual({ modules: [], actions: [] });
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(okIn(form)).toHaveText('Saved. designer now has 0 modules and 0 named permissions, and is recorded as confirmed.');
  expect(await grants(mine.id, 'designer')).toEqual([]);
  await page.reload();
  const reloaded = await grantsForm(page, 'Designer');
  expect({ modules: await ticked(reloaded, MODULE), actions: await ticked(reloaded, ACTION) }).toEqual({ modules: [], actions: [] });

  // "designer's sidebar is empty": the same menu as a login holding no role at all
  const designer = await asUser(userOf(mine, 'designer'));
  await designer.goto('/');
  const zero = await asUser(userOf(mine, 'zero'));
  await zero.goto('/');
  const designerNav = await mainNav(designer);
  expect(designerNav).toEqual([]);
  expect(designerNav).toEqual(await mainNav(zero));
});

test('T-SET-162 · E4 roles: from a login without `manage_users`', { tag: ['@bug'] }, async ({ tenant, as, apiAs }) => {
  const current = expectStatus(
    await apiAs('admin').get<{ items: Array<{ key: string; modules: string[]; actions: string[] }> }>('/api/v1/identity/roles'),
    200,
    'read roles',
  ).items.find((r) => r.key === 'sales');
  if (current === undefined) throw new Error('the pool has no sales role');
  for (const role of ['finance', 'zero'] as const) {
    const res = await apiAs(role).put('/api/v1/identity/roles/sales/grants', { modules: current.modules, actions: current.actions, expectedGrantsVersion: await grantsVersion(tenant.id, 'sales') });
    expect(res.status, `${role}: PUT /api/v1/identity/roles/sales/grants`).toBe(403);
  }
  for (const role of ['finance', 'zero'] as const) {
    const page = await as(role);
    await n01(page, PATH.roles, 'Save Sales', 'Refused', async (form) => {
      await form.locator(`${MODULE}:checked`).first().uncheck();
      await submitOf(form).click();
      await expectAnswered(page, form);
      await expect(alertIn(form)).toContainText('Changing roles needs the "Manage people and roles" permission.');
      await expect(alertIn(form)).toContainText('Nothing was saved.');
    });
  }
  // nothing either of them sent was written: no grant carries their name
  const ids = [userOf(tenant, 'finance'), userOf(tenant, 'zero'), await roleId(tenant, 'finance'), await roleId(tenant, 'zero')];
  expect(
    Number(await db.value(`SELECT count(*)::int FROM identity.role_grants WHERE tenant_id = $1 AND role_key = 'sales' AND set_by = ANY($2::text[])`, [tenant.id, ids])),
  ).toBe(0);
});

test('T-SET-163 · E5 roles: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.roles);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save Sales' })).toHaveCount(0);
  await expect(page.locator('form')).toHaveCount(0);
});

test('T-SET-164 · E6 roles: a stale save undoes another\'s change', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  await setGrants(mine, 'sales', SALES_MODULES, []);
  const a = await asUser(userOf(mine, 'admin'));
  const b = await asUser(userOf(mine, 'director'));
  await a.goto(PATH.roles);
  await b.goto(PATH.roles);
  const formA = await grantsForm(a, 'Sales');
  const formB = await grantsForm(b, 'Sales');
  await formA.locator(`${MODULE}[value="documents"]`).uncheck();
  await submitOf(formA).click();
  await expect(okIn(formA)).toHaveText(
    `Saved. sales now has ${String(SALES_MODULES.length - 1)} modules and 0 named permissions, and is recorded as confirmed.`,
  );
  await formB.locator(`${MODULE}[value="reports"]`).check();
  await submitOf(formB).click();
  await expectAnswered(b, formB);
  const stored = await grants(mine.id, 'sales', 'module');
  await a.reload();
  const documents = (await grantsForm(a, 'Sales')).locator(`${MODULE}[value="documents"]`);
  await bug('CF-RG-07', {
    // B's stale page still had Documents ticked; its whole-set save is accepted and puts Documents back
    symptom: async () => {
      await expect(okIn(formB)).toHaveText(
        `Saved. sales now has ${String(SALES_MODULES.length + 1)} modules and 0 named permissions, and is recorded as confirmed.`,
      );
      expect(stored).toEqual([...SALES_MODULES, 'reports'].sort());
      await expect(documents).toBeChecked();
    },
    fixed: async () => {
      await expect(alertIn(formB)).toContainText('Nothing was saved.');
      expect(stored).toEqual(SALES_MODULES.filter((m) => m !== 'documents'));
      await expect(documents).not.toBeChecked();
    },
  });
});

test('T-SET-165 · E7 roles: a double click saves once', async ({ asUser }) => {
  const mine = await mineTenant();
  await setGrants(mine, 'sales', SALES_MODULES, []);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.roles);
  const form = await grantsForm(page, 'Sales');
  await form.locator(`${MODULE}[value="reports"]`).check();
  const modules = (await ticked(form, MODULE)).sort();
  const sent = await doubleSubmit(page, form, PATH.roles, 'Saving…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toHaveText(`Saved. sales now has ${String(modules.length)} modules and 0 named permissions, and is recorded as confirmed.`);
  expect(sent()).toBe(1);
  expect(await grants(mine.id, 'sales', 'module')).toEqual(modules);
  expect(await grants(mine.id, 'sales', 'action')).toEqual([]);
  await page.reload();
  expect((await ticked(await grantsForm(page, 'Sales'), MODULE)).sort()).toEqual(modules);
});

test('T-SET-166 · E8 roles: a refused save resets the ticks', { tag: ['@bug'] }, async ({ as }) => {
  // The E8 question needs a save the server refuses, on the Sales editor, after three boxes are unticked.
  const refusedSave = async (role: 'finance' | 'admin', refusal: string, tamper: boolean): Promise<void> => {
    const page = await as(role);
    await page.goto(PATH.roles);
    const form = await grantsForm(page, 'Sales');
    const initial = await ticked(form, MODULE);
    const three = initial.slice(0, 3);
    expect(three).toHaveLength(3);
    for (const key of three) await form.locator(`${MODULE}[value="${key}"]`).uncheck();
    if (tamper) await tamperValue(form.locator('input[name="roleKey"]'), 'no_such_role');
    await submitOf(form).click();
    await expectAnswered(page, form);
    await expect(alertIn(form)).toContainText(refusal);
    await expect(alertIn(form)).toContainText('Nothing was saved.');
    const now = await ticked(form, MODULE);
    await bug('CF-CRM-09', {
      symptom: async () => {
        expect(now, 'the three boxes are ticked again').toEqual(initial);
      },
      fixed: async () => {
        expect(now).toEqual(initial.filter((k) => !three.includes(k)));
      },
    });
  };
  await bug('N-01', {
    // the plan's steps: finance is still drawn the editor, and the server refuses its save
    symptom: async () => {
      await refusedSave('finance', 'Changing roles needs the "Manage people and roles" permission.', false);
    },
    // finance gets no editor once N-01 is fixed, so the same form is refused for the administrator: its
    // hidden role key names a role that does not exist ("no such role")
    fixed: async () => {
      await refusedSave('admin', 'no such role', true);
    },
  });
});

test('T-SET-167 · E1 add role: key or name empty', async ({ tenant, as, testId }) => {
  const label = uniqueName('Quantity surveyor', tid(testId));
  const page = await as('admin');
  await page.goto(PATH.roles);
  const form = await addRoleForm(page);
  await field(form, 'label').fill(label);
  await force(form);
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A key and a label are required.');
  await expect(alertIn(form)).toContainText('Nothing was saved.');
  expect(Number(await db.value(`SELECT count(*)::int FROM identity.role_catalog WHERE tenant_id = $1 AND label = $2`, [tenant.id, label]))).toBe(0);
  await page.reload();
  await expect(section(page, label)).toHaveCount(0);
});

test('T-SET-168 · E2 add role: a key with capitals and a space', async ({ tenant, as, testId }) => {
  const label = uniqueName('Lead quantity surveyor', tid(testId));
  const page = await as('admin');
  await page.goto(PATH.roles);
  const form = await addRoleForm(page);
  await field(form, 'key').fill('QS Lead');
  await field(form, 'label').fill(label);
  await submitOf(form).click();
  await expectAnswered(page, form);
  // the server checks `^[a-z][a-z0-9_]{1,30}$` (`identity/application/authz.ts`)
  await expect(alertIn(form)).toContainText('Nothing was saved.');
  await expect(okIn(form)).toHaveCount(0);
  expect(await catalogRow(tenant.id, 'QS Lead')).toBeUndefined();
  expect(Number(await db.value(`SELECT count(*)::int FROM identity.role_catalog WHERE tenant_id = $1 AND label = $2`, [tenant.id, label]))).toBe(0);
});

test('T-SET-169 · E3 add role: a 32-character key, and a 31-character one', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const k32 = padTo(roleKey('qs', tid(testId), '32'), 32, 'q');
  const k31 = padTo(roleKey('qs', tid(testId), '31'), 31, 'q');
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.roles);
  let form = await addRoleForm(page);
  await field(form, 'key').fill(k32);
  await field(form, 'label').fill('Quantity surveyor (32)');
  await submitOf(form).click();
  // `addRoleInput.key` is max 31, which the contract checks before sending
  await crashInstance(page, form, {
    refusal: 'key',
    kept: async () => {
      expect(await field(form, 'key').inputValue()).toBe(k32);
    },
    unchanged: async () => {
      expect(await catalogRow(mine.id, k32)).toBeUndefined();
    },
  });

  await page.goto(PATH.roles);
  form = await addRoleForm(page);
  await field(form, 'key').fill(k31);
  await field(form, 'label').fill('Quantity surveyor (31)');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(okIn(form)).toHaveText('Added Quantity surveyor (31). It starts with no permissions at all — grant them below.');
  const row = await catalogRow(mine.id, k31);
  expect(row?.['role_key']).toBe(k31);
  expect(row?.['label']).toBe('Quantity surveyor (31)');
  await page.reload();
  await expect(section(page, 'Quantity surveyor (31)', true)).toHaveCount(1);
});

test('T-SET-170 · E4 add role: without `manage_users`', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  for (const role of ['finance', 'zero'] as const) {
    const key = roleKey(`probe_${role}`, tid(testId));
    const res = await apiAs(role).post('/api/v1/identity/roles', { key, label: `Probe ${role}` });
    expect(res.status, `${role}: POST /api/v1/identity/roles`).toBe(403);
    expect(await catalogRow(tenant.id, key)).toBeUndefined();
  }
  for (const role of ['finance', 'zero'] as const) {
    const page = await as(role);
    const key = roleKey(`ui_${role}`, tid(testId));
    await n01(page, PATH.roles, 'Add role', 'Refused', async (form) => {
      await field(form, 'key').fill(key);
      await field(form, 'label').fill(`Probe UI ${role}`);
      await submitOf(form).click();
      await expectAnswered(page, form);
      await expect(alertIn(form)).toContainText('Nothing was saved.');
    });
    expect(await catalogRow(tenant.id, key)).toBeUndefined();
  }
});

test('T-SET-171 · E5 add role: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.roles);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add role' })).toHaveCount(0);
});

test('T-SET-172 · E7 add role: a double click adds once', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const key = roleKey('qs', tid(testId));
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.roles);
  const form = await addRoleForm(page);
  await field(form, 'key').fill(key);
  await field(form, 'label').fill('Quantity surveyor');
  const sent = await doubleSubmit(page, form, PATH.roles, 'Adding…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toHaveText('Added Quantity surveyor. It starts with no permissions at all — grant them below.');
  expect(sent()).toBe(1);
  expect(Number(await db.value(`SELECT count(*)::int FROM identity.role_catalog WHERE tenant_id = $1 AND role_key = $2`, [mine.id, key]))).toBe(1);
  await page.reload();
  await expect(section(page, 'Quantity surveyor', true)).toHaveCount(1);
});

test('T-SET-173 · E8 add role: a refusal wipes it', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await page.goto(PATH.roles);
  const form = await addRoleForm(page);
  await field(form, 'key').fill('QS Lead');
  await field(form, 'label').fill('Lead quantity surveyor');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expectNoCrash(page);
  await expect(alertIn(form)).toContainText('Nothing was saved.');
  const values = { key: await field(form, 'key').inputValue(), label: await field(form, 'label').inputValue() };
  await bug('CF-CRM-09', {
    symptom: async () => {
      expect(values).toEqual({ key: '', label: '' });
    },
    fixed: async () => {
      expect(values).toEqual({ key: 'QS Lead', label: 'Lead quantity surveyor' });
    },
  });
});
