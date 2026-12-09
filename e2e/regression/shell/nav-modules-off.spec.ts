import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import { uniqueCode, uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { PROVISION, financeOrderEntries, makeProject, mainNav, navSection, ownTenantOnce, readMenu, switcherButton, switcherDialog, userOf, open, openSection } from './_helpers';

/**
 * A project's menu with the tenant's optional workflows OFF.
 *
 * Plan deviation (fixture): the plan runs these on the pool, assuming a new
 * tenant starts with the eleven optional workflows off. The foundation's
 * `provisionTenant` switches every one ON (`enableAllModules`), and T-SHELL-158
 * needs milestones on in the pool, so these rows run in a tenant of their own
 * with every optional module switched off through `PUT /settings/modules/:key`.
 */

test.describe.configure({ mode: 'default' });

interface Seeded {
  readonly project: { id: string; code: string; name: string };
}

const plain = ownTenantOnce<Seeded>('modules-off', ['admin', 'finance', 'site', 'proc'], async (tenant: Tenant) => {
  const admin = api(userOf(tenant, 'admin'));
  const list = expectStatus(await admin.get<{ items: Array<{ key: string; enabled: boolean }> }>('/api/v1/settings/modules'), 200, 'list modules');
  for (const m of list.items) {
    if (m.enabled) expectStatus(await admin.put(`/api/v1/settings/modules/${m.key}`, { enabled: false }), 200, `disable ${m.key}`);
  }
  const project = await makeProject(admin, {
    code: uniqueCode('JPN', 'T-SHELL-027'),
    name: uniqueName('JP Nagar clinic fit-out', 'T-SHELL-027'),
    clientName: 'Sobha Limited',
    originalValue: '4500000000',
  });
  return { project };
});

test('T-SHELL-027 · Project menu: administrator, with the optional workflows off', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await plain();
  const res = await api(userOf(tenant, 'admin')).get<{ items: Array<{ key: string; enabled: boolean }> }>('/api/v1/settings/modules');
  expect(res.status).toBe(200);
  expect(res.body.items).toHaveLength(11);
  expect(res.body.items.filter((m) => m.enabled)).toEqual([]);

  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, `/projects/${data.project.id}`);
  expect(await readMenu(page)).toEqual([
    '◂ All projects',
    'Overview',
    // N-16 / N-18: Documents is a page of its own under Design, and per-project imprest sits under Build; neither is an optional workflow
    'Design (Drawings, Documents)',
    'Build (BOQ, Takeoff, Site, Recce, Measurements & imprest)',
    'Procurement (Orders, Stock)',
    'Commercial (Variations, Bills, Client billing)',
    'People (Team)',
    'Reports',
  ]);
  const block = mainNav(page).locator('.nav-proj');
  await expect(block.locator('.code')).toHaveText(data.project.code);
  await expect(block.locator('.name')).toHaveText(data.project.name);
  await expect(block.locator('.pill')).toHaveText('Lead');
  await expect(block.locator('small')).toHaveText('Sobha Limited · ₹4,50,00,000.00');
  // nothing pinned at the foot: admin does not hold approve_po
  await expect(page.locator('aside.side nav[aria-label="Firm-wide"]')).toHaveCount(0);
});

test('T-SHELL-028 · Project menu: finance has no Overview', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await plain();
  const page = await asUser(userOf(tenant, 'finance'));
  await open(page, '/');
  await switcherButton(page).click();
  await switcherDialog(page).getByRole('option').filter({ hasText: data.project.code }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${data.project.id}$`));
  // plainly: Build has no Site; Commercial includes Bills. Orders follows finance's `purchase_orders` grant, which it
  // lacks while CF-RG-101 is open and may hold once it is closed (`financeOrderEntries`); the optional workflows being
  // off does not hide it (the administrator's Build has Orders, T-SHELL-027)
  const { orders } = await financeOrderEntries(tenant);
  // since CF-TST-05 the project's Orders and Stock are under Procurement (the plan is off with the optional workflows)
  await expect(navSection(page, 'Build').locator('.nav-pages .nav-t')).toHaveText(['BOQ', 'Takeoff', 'Recce']);
  await expect(navSection(page, 'Procurement').locator('.nav-pages .nav-t')).toHaveText([...(orders ? ['Orders'] : []), 'Stock']);
  await expect(navSection(page, 'Commercial').locator('.nav-pages .nav-t')).toContainText(['Bills']);
  const menu = await readMenu(page);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-03', {
    symptom: async () => {
      expect(menu).not.toContain('Overview');
      expect(menu[0]).toBe('◂ All projects');
      expect(menu[1]).toBe('Design (Drawings)');
    },
    fixed: async () => {
      expect(menu[1]).toBe('Overview');
    },
  });
});

test('T-SHELL-030 · Project menu: the site role has no Orders', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await plain();
  const page = await asUser(userOf(tenant, 'site'));
  await open(page, `/projects/${data.project.id}`);
  await expect(navSection(page, 'Commercial').locator('.nav-pages .nav-t')).toHaveText(['Variations', 'Client billing']);
  const build = navSection(page, 'Build').locator('.nav-pages .nav-t');
  // where the project's Orders are since CF-TST-05 (fix-plan, "Fixed branches changed with their fix, phase D")
  const procurement = navSection(page, 'Procurement').locator('.nav-pages .nav-t');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-06', {
    symptom: async () => {
      await expect(build).toHaveText(['BOQ', 'Takeoff', 'Site', 'Recce', 'Stock']);
    },
    fixed: async () => {
      await expect(procurement).toContainText(['Orders']);
    },
  });
});

test('T-SHELL-038 · Orders and Stock sit under Build; there is no Procurement head', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await plain();
  const page = await asUser(userOf(tenant, 'proc'));
  await open(page, `/projects/${data.project.id}`);
  const projectMenu = await readMenu(page);
  await open(page, '/');
  const firmMenu = await readMenu(page);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-TST-05', {
    symptom: async () => {
      // Plan deviation (exact list): the plan lists Site under proc's Build, but proc
      // holds no `operations`, so Site is never drawn for proc; the logged defect is
      // that Orders and Stock sit under Build, which this list shows.
      expect(projectMenu).toContain('Build (BOQ, Takeoff, Orders, Recce, Stock)');
      expect(firmMenu).toContain('Buying (Orders, Vendors, Agreed rates, Stock)');
      expect(firmMenu.some((m) => m.startsWith('Procurement'))).toBe(false);
    },
    fixed: async () => {
      expect(firmMenu).toContain('Procurement (Orders, Stock, Vendors, Agreed rates)');
    },
  });
});
