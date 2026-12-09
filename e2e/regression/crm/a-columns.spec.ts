import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus, type Api } from '../support/api';
import { uniqueName } from '../support/ids';
import { bug } from '../support/known-bugs';
import { PROVISION, ownTenant, h1, headers, notThrottled, open, openLead, rowOf, rows, userOf, type LeadWire } from './_helpers-a';

/**
 * T-CRM-026…028: the Leads list's Columns control, its rows' links, and its
 * row checkboxes (`crm/page.tsx`, `ColumnControl`, `ListTable`).
 *
 * Fixture notes:
 * - Tenant: a tenant of this file's own, provisioned once per worker
 *   (`_helpers-a.ts`, "Tenants"), run in order on one worker, because the
 *   column choice is the `sales` login's preference and the rows are the tenant's.
 * - Three leads, not two: T-CRM-028's "the header selects every row" can only be
 *   told apart from "two rows stay ticked" with a row left unticked.
 * - Each test first puts the `sales` login's preferences back to the defaults
 *   through the route the app writes with (setup, not a step).
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenant('columns', ['admin', 'sales'], async (tenant): Promise<LeadWire[]> => {
  const sales = api(userOf(tenant, 'sales'));
  return [
    await openLead(sales, { clientName: uniqueName('Tarangini Biotech Private Limited', 'T-CRM-026'), stage: 'qualified', estimatedValue: '450000000', projectType: 'Office fit-out', city: 'Bengaluru' }),
    await openLead(sales, { clientName: uniqueName('Jalatarang Foods Private Limited', 'T-CRM-026'), stage: 'lead', estimatedValue: '200000000', projectType: 'Factory canteen', city: 'Pune' }),
    await openLead(sales, { clientName: uniqueName('Sugandhi Perfumers Private Limited', 'T-CRM-026'), stage: 'negotiation', estimatedValue: '120000000', projectType: 'Retail flagship', city: 'Kochi' }),
  ];
});

async function resetPreferences(as: Api): Promise<void> {
  expectStatus(
    await as.patch('/api/v1/shell/preferences', { singleKeyShortcuts: true, sidebar: { collapsed: false, open: [] }, columns: {}, starredViews: [] }),
    200,
    'reset preferences',
  );
}

async function leadsColumns(as: Api): Promise<unknown> {
  const prefs = expectStatus(await as.get<{ columns: Record<string, string[]> }>('/api/v1/shell/preferences'), 200, 'read preferences');
  return prefs.columns['leads'];
}

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

test.beforeEach(async () => {
  const { tenant } = await tenantOf();
  await resetPreferences(api(userOf(tenant, 'sales')));
});

function columnsControl(page: Page) {
  return page.locator('main details.colwrap');
}

async function openColumns(page: Page): Promise<void> {
  const wrap = columnsControl(page);
  if ((await wrap.getAttribute('open')) === null) await wrap.locator('> summary').click();
  await expect(wrap.getByRole('dialog', { name: 'Columns' })).toBeVisible();
}

test('T-CRM-026 · Columns: hide Owner and Next, Apply, then Default', async ({ asUser }) => {
  const { tenant } = await tenantOf();
  const email = userOf(tenant, 'sales');
  const page = await asUser(email);
  await open(page, '/crm');
  await expect(headers(page)).toHaveText(['Lead', 'Stage', 'Owner', 'Next', 'Value']);

  await openColumns(page);
  const pop = columnsControl(page).getByRole('dialog', { name: 'Columns' });
  // "Lead" (and Value) are locked: ticked, disabled, "always shown"
  for (const key of ['lead', 'value']) {
    await expect(pop.locator(`input[name="column"][value="${key}"]`)).toBeChecked();
    await expect(pop.locator(`input[name="column"][value="${key}"]`)).toBeDisabled();
  }
  await expect(pop.locator('label.lock')).toHaveText(['Leadalways shown', 'Valuealways shown']);
  await pop.getByLabel('Owner').uncheck();
  await pop.getByLabel('Next').uncheck();
  await pop.getByRole('button', { name: 'Apply' }).click();
  await expect(headers(page)).toHaveText(['Lead', 'Stage', 'Value']);
  // Value's box is disabled (locked), and a disabled checkbox is never submitted,
  // so only the ticked, unlocked Stage is stored.
  expect(await leadsColumns(api(email))).toEqual(['stage']);

  await page.reload();
  await expect(headers(page)).toHaveText(['Lead', 'Stage', 'Value']);
  await openColumns(page);
  await expect(pop.locator('input[name="column"][value="lead"]')).toBeDisabled();
  await expect(pop.locator('input[name="column"][value="owner"]')).not.toBeChecked();
  await expect(pop.locator('input[name="column"][value="next"]')).not.toBeChecked();

  await pop.getByRole('button', { name: 'Back to the default columns' }).click();
  await expect(headers(page)).toHaveText(['Lead', 'Stage', 'Owner', 'Next', 'Value']);
  expect(await leadsColumns(api(email))).toBeUndefined();
  await page.reload();
  await expect(headers(page)).toHaveText(['Lead', 'Stage', 'Owner', 'Next', 'Value']);
});

test('T-CRM-027 · Row and name link open the lead', async ({ asUser }) => {
  const { tenant, data } = await tenantOf();
  const lead = data[0];
  if (lead === undefined) throw new Error('the seed made no lead');
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm');
  // a cell with no link or control of its own: the row's Next cell ("No next step")
  await rowOf(page, lead.clientName).locator('td:nth-child(5)').click();
  await expect(page).toHaveURL(new RegExp(`/crm/${lead.id}$`));
  await expect(h1(page)).toHaveText(lead.clientName);

  await page.goBack();
  await expect(page).toHaveURL(/\/crm$/);
  await rowOf(page, lead.clientName).getByRole('link', { name: lead.clientName, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/crm/${lead.id}$`));
  await expect(h1(page)).toHaveText(lead.clientName);
});

test('T-CRM-028 · Row checkboxes and "select every row" do nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant, data } = await tenantOf();
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm');
  await expect(rows(page)).toHaveCount(3);
  const boxes = rows(page).locator('td.check input[type="checkbox"]');
  const [first, second] = data;
  if (first === undefined || second === undefined) throw new Error('the seed made too few leads');
  await rowOf(page, first.clientName).locator('td.check input').check();
  await rowOf(page, second.clientName).locator('td.check input').check();
  const bulkAfterTwo = await page.locator('main .bulkbar').count();
  const header = page.locator('main table[aria-label="Leads"] thead th.check input[type="checkbox"]');
  await header.click();
  const ticked = await boxes.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).checked));
  const bulkAfterAll = await page.locator('main .bulkbar').count();
  await notThrottled(page);
  await bug('CF-CRM-17', {
    symptom: async () => {
      // no bulk bar after two rows, and the header box changes no row
      expect(bulkAfterTwo).toBe(0);
      expect(bulkAfterAll).toBe(0);
      expect(ticked.filter(Boolean)).toHaveLength(2);
      // the two ticks are state on the rows that nothing reads
      await expect(page.locator('main table[aria-label="Leads"] tbody tr[aria-selected="true"]')).toHaveCount(2);
    },
    fixed: async () => {
      expect(bulkAfterTwo).toBe(1);
      expect(ticked).toEqual([true, true, true]);
      // the bar says how many, and its one control clears them
      const bar = page.locator('main .bulkbar');
      await expect(bar).toBeVisible();
      await expect(bar.locator('.n')).toHaveText('3 selected');
      await bar.getByRole('button', { name: 'Clear selection' }).click();
      await expect(bar).toHaveCount(0);
      expect(await boxes.evaluateAll((els) => els.map((e) => (e as HTMLInputElement).checked))).toEqual([false, false, false]);
    },
  });
});
