import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db, terminologyRead } from '../support/db';
import type { Tenant } from '../support/tenants';
import { PROVISION_TIMEOUT, expectPlantedDay, plantEvening, card, formWith, makeProject, ownTenantOnce, saved, userOf, type ProjectRef } from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET-111/112: Terminology (CTL-299), in a tenant of its own (plan fixture
 * `own`): a choice renames every label in the tenant.
 */

test.describe.configure({ mode: 'default' });

const own = ownTenantOnce('terminology', ['admin']);
let tenant: Tenant;
let project: ProjectRef;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await own();
  project = await makeProject(tenant, 'T-SET-112', 'Bellandur office fit-out');
});

const CHOICE = { boq: 'Estimate', variation: 'Change order', dailyReport: 'Site diary', vendor: 'Supplier' } as const;

test('T-SET-111 · Terminology: choose the other word in every pair', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/terminology');
  const form = formWith(card(page, 'Four pairs'), 'Save');
  await formHydrated(form);
  for (const [key, word] of Object.entries(CHOICE)) await form.locator(`input[type="radio"][name="${key}"][value="${word}"]`).check();
  await form.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(saved(form)).toHaveText('Saved. The sidebar, the lists and the documents now use these words.');
  // the day terminology/page.tsx prints for the choice, planted at 20:00 UTC two days ago (CF-RG-17): its day in India is
  // yesterday, which the save's own day is at no hour, so the reload shows it only from a fresh read of the words (GX-16)
  const days = await plantEvening(tenant.id, 'tenancy.terminology', 'changed_at', 'true', [], -2);
  await page.reload();
  await expectPlantedDay((day) => expect(card(page, 'Four pairs').locator('.card-h .pill')).toHaveText(`Chosen · ${day}`), days);
  for (const [key, word] of Object.entries(CHOICE)) {
    await expect(page.locator(`input[type="radio"][name="${key}"][value="${word}"]`), key).toBeChecked();
  }
  const rows = await db.many(`SELECT term_key, word FROM tenancy.terminology WHERE tenant_id = $1 ORDER BY term_key`, [tenant.id]);
  expect(rows).toEqual([
    { term_key: 'boq', word: 'Estimate' },
    { term_key: 'dailyReport', word: 'Site diary' },
    { term_key: 'variation', word: 'Change order' },
    { term_key: 'vendor', word: 'Supplier' },
  ]);
});

test('T-SET-112 · Terminology: the whole frame follows', async ({ asUser }) => {
  expectStatus(await api(userOf(tenant, 'admin')).put('/api/v1/settings/terminology', { read: await terminologyRead(tenant.id), ...CHOICE }), 200, 'choose the words');
  const page = await asUser(userOf(tenant, 'admin'));
  // the firm sidebar: Buying › Suppliers
  await page.goto('/');
  const main = page.getByRole('navigation', { name: 'Main' });
  await expect(main.locator('a[href="/vendors"] .nav-t')).toHaveText('Suppliers');
  // the project menu: Build › Estimate, at the same address
  await page.goto(`/projects/${project.id}`);
  const estimate = page.getByRole('navigation', { name: 'Main' }).locator(`a[href="/projects/${project.id}/boq"]`);
  await expect(estimate.locator('.nav-t')).toHaveText('Estimate');
  await page.goto(`/projects/${project.id}/boq`);
  await expect(page).toHaveURL(new RegExp(`/projects/${project.id}/boq$`));
  // the hub card
  await page.goto('/settings');
  await expect(page.locator('a.hub-card b', { hasText: /^Supplier access$/ })).toHaveCount(1);
  await expect(page.locator('a.hub-card b', { hasText: /^Vendor access$/ })).toHaveCount(0);
  // the search
  const search = page.getByRole('combobox').first();
  if (!(await search.isVisible())) await page.getByRole('button', { name: 'Search' }).click();
  await page.getByRole('combobox').first().fill('suppliers');
  await expect(page.getByRole('listbox', { name: 'Screens' }).getByRole('option', { name: /^Suppliers/ }).first()).toBeVisible();
});
