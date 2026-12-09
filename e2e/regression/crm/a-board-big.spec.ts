import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { uniqueName } from '../support/ids';
import { PROVISION, cards, column, open, openLead, ownTenant, userOf } from './_helpers-a';

/**
 * T-CRM-072: the board past its bounded window of 200 (`crm/board/page.tsx`
 * reads `listLeads?limit=200`, "and N more").
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"): 203 leads in a shared
 * tenant would push every other test's lead out of the 200-lead window the lead
 * page and the board read through.
 */

test.describe.configure({ mode: 'default' });

const COUNT = 203;

const nameOf = (n: number): string => uniqueName(`Vistarak Retail Outlet ${String(n).padStart(3, '0')}`, 'T-CRM-072');

const tenantOf = ownTenant('board big', ['admin', 'sales'], async (tenant) => {
  const sales = api(userOf(tenant, 'sales'));
  // distinct values: ₹1,00,000 + n × ₹1,000
  for (let n = 0; n < COUNT; n += 1) {
    await openLead(sales, {
      clientName: nameOf(n + 1),
      stage: 'lead',
      estimatedValue: String(10_000_000 + n * 100_000),
      projectType: 'Retail rollout',
      city: 'Hyderabad',
    });
  }
  return null;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

test('T-CRM-072 · Board overflow beyond the 200-lead window', async ({ asUser }) => {
  const { tenant } = await tenantOf();
  expect(Number(await db.value(`SELECT count(*)::int FROM projects.leads WHERE tenant_id = $1 AND stage = 'lead'`, [tenant.id]))).toBe(COUNT);
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm/board');
  const col = column(page, 'New');
  await expect(cards(col)).toHaveCount(200);
  await expect(col.locator('p.kempty')).toHaveText('and 3 more');
  // the window is the 200 largest: the three smallest are the ones left out
  await expect(cards(col).first().locator('b')).toHaveText(nameOf(203));
  await expect(cards(col).last().locator('b')).toHaveText(nameOf(4));
  for (const label of ['Qualified', 'Proposal sent', 'Negotiating']) await expect(column(page, label).locator('a.kcard')).toHaveCount(0);
});
