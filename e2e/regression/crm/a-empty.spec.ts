import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import {
  LEADS,
  PROVISION,
  drawer,
  emptyState,
  h1,
  leadCount,
  listTitle,
  open,
  ownTenant,
  userOf,
} from './_helpers-a';

/**
 * T-CRM-005, 070: Leads and the board in a tenant with no leads at all (L1).
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"), never written to,
 * run in order on one worker.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenant('empty', ['admin', 'sales'], async () => null);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

test('T-CRM-005 · L1 empty: a tenant with no leads', async ({ asUser }) => {
  const { tenant } = await tenantOf();
  const list = expectStatus(await api(userOf(tenant, 'sales')).get<{ count: number; items: unknown[] }>(`${LEADS}?limit=50`), 200, 'list leads');
  expect([list.count, list.items.length, await leadCount(tenant)]).toEqual([0, 0, 0]);
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm');
  await expect(listTitle(page)).toHaveText('All leads');
  const empty = emptyState(page);
  await expect(empty).toHaveCount(1);
  await expect(empty.locator('.es-h')).toHaveText('No leads yet');
  await expect(empty.locator('p').first()).toHaveText('Record the first opportunity, and the pipeline starts here.');
  await expect(empty.getByRole('button', { name: 'New lead' })).toBeVisible();
  // no toolbar (search, filters, columns, export) and no pager
  await expect(page.locator('main form.lv-q')).toHaveCount(0);
  await expect(page.locator('main .tb-export')).toHaveCount(0);
  await expect(page.locator('main .pager')).toHaveCount(0);
  await expect(page.locator('main table[aria-label="Leads"]')).toHaveCount(0);
});

test('T-CRM-070 · L1 board with no leads', async ({ asUser }) => {
  const { tenant } = await tenantOf();
  const before = await leadCount(tenant);
  expect(before).toBe(0);
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm/board');
  await expect(h1(page)).toHaveText('Pipeline');
  const empty = emptyState(page);
  await expect(empty.locator('.es-h')).toHaveText('No leads yet');
  await expect(page.locator('main .kanban')).toHaveCount(0);
  await empty.getByRole('button', { name: 'New lead' }).click();
  const d = drawer(page);
  await expect(d).toBeVisible();
  await expect(d.getByRole('button', { name: 'Add to pipeline' })).toBeVisible();
  await d.getByRole('button', { name: 'Close' }).click();
  await expect(drawer(page)).toHaveCount(0);
  expect(await leadCount(tenant)).toBe(0);
});
