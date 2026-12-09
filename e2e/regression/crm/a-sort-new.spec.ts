import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { PROVISION, STANDARD_TYPED, fillLead, leadNamed, notice, open, openLead, openNewLead, ownTenant, rows, userOf } from './_helpers-a';

/**
 * T-CRM-025: a new lead lands where the sort puts it (`crm/page.tsx`).
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"). It adds a lead, which would break T-CRM-018…022's
 * exact
 * orders, so it does not share a-sort's tenant; it holds the same four leads,
 * created in the same order.
 */

test.describe.configure({ mode: 'default' });

const SORT_LEADS: ReadonlyArray<readonly [string, string]> = [
  ['Sahyadri Agro Industries Limited', '95000000'],
  ['Tarangini Biotech Private Limited', '450000000'],
  ['Laghu Udyog Bharati Traders', '10000000'],
  ['Mahanagar Realty Limited', '1000000000'],
];

const tenantOf = ownTenant('sort-new', ['admin', 'sales'], async (tenant: Tenant) => {
  const sales = api(userOf(tenant, 'sales'));
  for (const [clientName, estimatedValue] of SORT_LEADS) await openLead(sales, { clientName, estimatedValue, city: 'Bengaluru' });
  return null;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

function clients(page: Page) {
  return rows(page).locator('td[data-p="1"] a[href^="/crm/"]');
}

function values(page: Page) {
  return rows(page).locator('td.num');
}

test('T-CRM-025 · L6 a new lead appears where the sort puts it', async ({ asUser, testId }) => {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm');
  await expect(values(page)).toHaveText(['₹1,00,00,000.00', '₹45,00,000.00', '₹9,50,000.00', '₹1,00,000.00']);

  const client = uniqueName('Prakriti Wellness Private Limited', testId);
  const d = await openNewLead(page);
  await fillLead(d, { clientName: client, ...STANDARD_TYPED, estimatedValue: '50,00,000' });
  await d.getByRole('button', { name: 'Add to pipeline' }).click();
  await expect(notice(d)).toHaveText(`${client} added to the pipeline.`);
  await d.getByRole('button', { name: 'Close' }).click();
  expect((await leadNamed(tenant, client))['estimated_value']).toBe('500000000');

  // Largest first (the default): 2nd, between ₹1 crore and ₹45 lakh
  const largest = ['Mahanagar Realty Limited', client, 'Tarangini Biotech Private Limited', 'Sahyadri Agro Industries Limited', 'Laghu Udyog Bharati Traders'];
  await expect(clients(page)).toHaveText(largest);
  await expect(values(page)).toHaveText(['₹1,00,00,000.00', '₹50,00,000.00', '₹45,00,000.00', '₹9,50,000.00', '₹1,00,000.00']);
  await page.reload();
  await expect(clients(page)).toHaveText(largest);

  // Newest first: 1st
  const kebab = page.locator('main header.pgh details.kebab-wrap');
  await kebab.locator('summary').click();
  await kebab.getByRole('menuitem', { name: 'Newest first' }).click();
  await expect(page).toHaveURL((u) => u.searchParams.get('sort') === 'created:desc');
  const newest = [client, 'Mahanagar Realty Limited', 'Laghu Udyog Bharati Traders', 'Tarangini Biotech Private Limited', 'Sahyadri Agro Industries Limited'];
  await expect(clients(page)).toHaveText(newest);
  await page.reload();
  await expect(clients(page)).toHaveText(newest);
});
