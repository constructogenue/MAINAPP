import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { uniqueName } from '../support/ids';
import { PROVISION, column, emptyState, lostLead, open, openLead, ownTenant, userOf, wonLead } from './_helpers-a';

/**
 * T-CRM-071: a board whose tenant holds only closed leads (`crm/board/page.tsx`).
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"), holding closed leads only.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenant('board closed', ['admin', 'sales'], async (tenant) => {
  const sales = api(userOf(tenant, 'sales'));
  const lost = await openLead(sales, { clientName: uniqueName('Nilgiri Crest Bank Limited', 'T-CRM-071'), estimatedValue: '168000000' });
  await lostLead(sales, lost, 'Client deferred the fit-out to the next financial year.');
  const won = await openLead(sales, { clientName: uniqueName('Krayashala Stores Private Limited', 'T-CRM-071'), stage: 'negotiation', estimatedValue: '118000000' });
  await wonLead(sales, won);
  return null;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

test('T-CRM-071 · Board with only closed leads shows empty columns, not "No leads yet"', async ({ asUser }) => {
  const { tenant } = await tenantOf();
  // the precondition: two leads, both closed
  const stages = await db.many(`SELECT stage FROM projects.leads WHERE tenant_id = $1 ORDER BY stage`, [tenant.id]);
  expect(stages.map((r) => r['stage'])).toEqual(['rejected', 'won']);

  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm/board');
  await expect(page.locator('main .kanban .kcol .kh > span:first-child')).toHaveText(['New', 'Qualified', 'Proposal sent', 'Negotiating']);
  for (const label of ['New', 'Qualified', 'Proposal sent', 'Negotiating']) {
    const col = column(page, label);
    await expect(col.locator('.kh > span.num')).toHaveText('—');
    await expect(col.locator('p.kempty')).toHaveText('Nothing here yet');
    await expect(col.locator('a.kcard')).toHaveCount(0);
  }
  await expect(emptyState(page).getByText('No leads yet')).toHaveCount(0);
});
