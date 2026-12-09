import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { uniqueName } from '../support/ids';
import { bug } from '../support/known-bugs';
import { PROVISION, cardOf, expectRefusedPage, cards, column, crumb, h1, listTitle, notThrottled, open, openLead, ownTenant, rupees, userOf, type LeadWire } from './_helpers-a';

/**
 * T-CRM-068, 069, 074, 079: the pipeline board (`crm/board/page.tsx`), read only,
 * over exactly one lead per open stage.
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"). The rows that add or move a
 * lead on the board (073, 075–077) are in `a-board-work.spec.ts`, so "one card
 * each" here never depends on the order the tests run in.
 */

test.describe.configure({ mode: 'default' });

const OPEN: ReadonlyArray<readonly [LeadWire['stage'], string, string, string]> = [
  ['lead', 'New', 'Tarangini Biotech Private Limited', '100000000'],
  ['qualified', 'Qualified', 'Jalatarang Foods Private Limited', '200000000'],
  ['proposal_shared', 'Proposal sent', 'Sugandhi Perfumers Private Limited', '150000000'],
  ['negotiation', 'Negotiating', 'Kanchanjunga Textiles Private Limited', '300000000'],
];

const tenantOf = ownTenant('board', ['admin', 'sales', 'zero'], async (tenant): Promise<LeadWire[]> => {
  const sales = api(userOf(tenant, 'sales'));
  const made: LeadWire[] = [];
  for (const [stage, , client, value] of OPEN) {
    made.push(await openLead(sales, { clientName: uniqueName(client, 'T-CRM-068'), stage, estimatedValue: value, projectType: 'Office fit-out', city: 'Bengaluru' }));
  }
  return made;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

test('T-CRM-068 · Board for sales', async ({ asUser }) => {
  const { tenant, data } = await tenantOf();
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm/board');
  await expect(h1(page)).toHaveText('Pipeline');
  await expect(page.locator('main .kanban .kcol .kh > span:first-child')).toHaveText(OPEN.map(([, label]) => label));
  for (const [i, [, label, , value]] of OPEN.entries()) {
    const col = column(page, label);
    await expect(col.locator('.kh > span.num')).toHaveText(rupees(value));
    await expect(cards(col)).toHaveCount(1);
    await expect(cards(col).locator('b')).toHaveText(data[i]?.clientName ?? '');
  }
  await expect(page.locator('main a.kcard')).toHaveCount(4);
});

test('T-CRM-069 · Board for a zero-role login', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'zero'));
  await open(page, '/crm/board');
  await notThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      // the full board, every lead on it
      await expect(page.locator('main .kanban .kcol')).toHaveCount(4);
      await expect(page.locator('main a.kcard')).toHaveCount(4);
    },
    fixed: async () => {
      await expectRefusedPage(page);
      await expect(page.locator('main a.kcard')).toHaveCount(0);
    },
  });
});

test('T-CRM-074 · A board card opens its lead', async ({ asUser }) => {
  const { tenant, data } = await tenantOf();
  const lead = data[2];
  if (lead === undefined) throw new Error('the seed made too few leads');
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm/board');
  await cardOf(page, lead.clientName).click();
  await expect(page).toHaveURL(new RegExp(`/crm/${lead.id}$`));
  await expect(h1(page)).toHaveText(lead.clientName);
});

test('T-CRM-079 · Breadcrumb "Sales" on Leads and Pipeline', async ({ asUser }) => {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm');
  await expect(listTitle(page)).toHaveText('All leads');
  await crumb(page, 'Sales').click();
  await expect(page).toHaveURL(/\/crm\/board$/);
  await expect(h1(page)).toHaveText('Pipeline');

  await open(page, '/crm/board');
  await crumb(page, 'Sales').click();
  await expect(page).toHaveURL(/\/crm\/board$/);
  await expect(h1(page)).toHaveText('Pipeline');
});
