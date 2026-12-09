import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import type { Tenant } from '../support/tenants';
import { PROVISION, open, openLead, ownTenant, rows, table, userOf } from './_helpers-a';

/**
 * T-CRM-018…022: the Leads sort — the kebab's four orders and the Value
 * column's header (`crm/page.tsx` KebabMenu `sortHrefs`, `COLUMNS` value `sort`;
 * `leads.ts` `LEAD_SORT_COLUMN`).
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"), run in order on one worker:
 * an order is asserted over the whole tenant. It holds exactly the plan's four
 * leads, created one after another in the plan's order so `created_at` differs.
 * T-CRM-025 adds a fifth, so it runs in `a-sort-new.spec.ts`.
 */

test.describe.configure({ mode: 'default' });

/** The plan's four leads, in creation order: [client, paise, as the list prints it]. */
const SORT_LEADS: ReadonlyArray<readonly [string, string, string]> = [
  ['Sahyadri Agro Industries Limited', '95000000', '₹9,50,000.00'],
  ['Tarangini Biotech Private Limited', '450000000', '₹45,00,000.00'],
  ['Laghu Udyog Bharati Traders', '10000000', '₹1,00,000.00'],
  ['Mahanagar Realty Limited', '1000000000', '₹1,00,00,000.00'],
];

const [V950K, V45L, V1L, V1CR] = SORT_LEADS.map(([, , shown]) => shown) as [string, string, string, string];

const tenantOf = ownTenant('sort', ['admin', 'sales'], async (tenant: Tenant) => {
  const sales = api(userOf(tenant, 'sales'));
  for (const [clientName, estimatedValue] of SORT_LEADS) await openLead(sales, { clientName, estimatedValue, city: 'Bengaluru' });
  return null;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

async function salesPage(asUser: (c: string) => Promise<Page>, path = '/crm'): Promise<Page> {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, path);
  return page;
}

function values(page: Page) {
  return rows(page).locator('td.num');
}

function kebab(page: Page) {
  return page.locator('main header.pgh details.kebab-wrap');
}

async function sortBy(page: Page, label: string, sort: string): Promise<void> {
  await kebab(page).locator('summary').click();
  await kebab(page).getByRole('menuitem', { name: label }).click();
  await expect(page).toHaveURL((u) => u.searchParams.get('sort') === sort);
}

async function expectOrder(page: Page, order: readonly string[]): Promise<void> {
  await expect(values(page)).toHaveText([...order]);
  await page.reload();
  await expect(values(page)).toHaveText([...order]);
}

test('T-CRM-018 · L4 sort Largest first (kebab), numeric not lexical', async ({ asUser }) => {
  // the default is already value:desc; the test starts from Oldest first so the kebab's choice is what orders it
  const page = await salesPage(asUser, '/crm?sort=created%3Aasc');
  await expect(values(page)).toHaveText([V950K, V45L, V1L, V1CR]);
  await sortBy(page, 'Largest first', 'value:desc');
  // lexically "9,50,000" would come first; numerically ₹1 crore does
  await expectOrder(page, [V1CR, V45L, V950K, V1L]);
});

test('T-CRM-019 · L4 sort Smallest first', async ({ asUser }) => {
  const page = await salesPage(asUser);
  await sortBy(page, 'Smallest first', 'value:asc');
  await expectOrder(page, [V1L, V950K, V45L, V1CR]);
});

test('T-CRM-020 · L4 sort Newest first', async ({ asUser }) => {
  const page = await salesPage(asUser);
  await sortBy(page, 'Newest first', 'created:desc');
  await expectOrder(page, [V1CR, V1L, V45L, V950K]);
});

test('T-CRM-021 · L4 sort Oldest first', async ({ asUser }) => {
  const page = await salesPage(asUser);
  await sortBy(page, 'Oldest first', 'created:asc');
  await expectOrder(page, [V950K, V45L, V1L, V1CR]);
});

test('T-CRM-022 · L4 Value column header toggles the sort', async ({ asUser }) => {
  // `/crm` opens sorted by value, descending, so from there the header's first click
  // gives ascending. Starting from Newest first, where Value is unsorted, the first
  // click gives descending and the second ascending.
  const page = await salesPage(asUser);
  await sortBy(page, 'Newest first', 'created:desc');
  const head = table(page).locator('thead th').filter({ has: page.locator('a.sort', { hasText: 'Value' }) });
  await expect(head).toHaveAttribute('aria-sort', 'none');
  await head.locator('a.sort').click();
  await expect(page).toHaveURL((u) => u.searchParams.get('sort') === 'value:desc');
  await expect(head).toHaveAttribute('aria-sort', 'descending');
  await expect(values(page)).toHaveText([V1CR, V45L, V950K, V1L]);
  await head.locator('a.sort').click();
  await expect(page).toHaveURL((u) => u.searchParams.get('sort') === 'value:asc');
  await expect(head).toHaveAttribute('aria-sort', 'ascending');
  await expectOrder(page, [V1L, V950K, V45L, V1CR]);
  await expect(head).toHaveAttribute('aria-sort', 'ascending');
});
