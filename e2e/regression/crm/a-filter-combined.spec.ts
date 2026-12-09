import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import type { Tenant } from '../support/tenants';
import { bug } from '../support/known-bugs';
import { PROVISION, chipTags, chips, open, openLead, ownTenant, pagerCount, rows, userOf } from './_helpers-a';

/**
 * T-CRM-016: the Stage filter and the search combined, then Stage "All"
 * (`crm/page.tsx` ListToolbar: the search and the filters are one GET form).
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"). Its second Qualified lead would break T-CRM-015's
 * "exactly one per stage", so it does not share a-filter's tenant. It holds
 * two Qualified leads, one of them Jalatarang, and a New Jalatarang lead so the
 * search alone matches more than the combination does.
 */

test.describe.configure({ mode: 'default' });

const Q_TARANGINI = 'Qualified Tarangini Biotech Private Limited';
const Q_JALATARANG = 'Qualified Jalatarang Foods Private Limited';
const N_JALATARANG = 'Jalatarang Beverages LLP';

const tenantOf = ownTenant('filter-both', ['admin', 'sales'], async (tenant: Tenant) => {
  const sales = api(userOf(tenant, 'sales'));
  await openLead(sales, { clientName: Q_TARANGINI, stage: 'qualified', estimatedValue: '450000000' });
  await openLead(sales, { clientName: Q_JALATARANG, stage: 'qualified', estimatedValue: '300000000' });
  await openLead(sales, { clientName: N_JALATARANG, stage: 'lead', estimatedValue: '150000000' });
  return null;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

function clients(page: Page) {
  return rows(page).locator('td[data-p="1"] a[href^="/crm/"]');
}

async function applyStage(page: Page, value: string): Promise<void> {
  const fold = page.locator('main details.fwrap').filter({ has: page.locator('summary', { hasText: /^Stage:/ }) });
  await fold.locator('summary').click();
  await fold.locator('select[name="stage"]').selectOption(value);
  await fold.getByRole('button', { name: 'Apply' }).click();
}

test('T-CRM-016 · L3 Stage and search combined, then Stage "All"', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm');
  await expect(clients(page)).toHaveText([Q_TARANGINI, Q_JALATARANG, N_JALATARANG]);

  // 1. Stage Qualified and the search `jalatarang`, one Apply
  await page.locator('main form.lv-q input[name="q"]').fill('jalatarang');
  await applyStage(page, 'qualified');
  await expect(page).toHaveURL((u) => u.searchParams.get('stage') === 'qualified' && u.searchParams.get('q') === 'jalatarang');
  const both = async (): Promise<void> => {
    await expect(clients(page)).toHaveText([Q_JALATARANG]);
    await expect(chipTags(page)).toHaveText(['StageQualified', 'Searchjalatarang']);
    // with a row listed, the chip row's control is "Clear all"; "Clear the filters" is
    // the empty state's button (`crm/page.tsx:241`), drawn only when nothing matches
    await expect(chips(page).getByRole('link', { name: 'Clear all' })).toHaveCount(1);
    await bug('CF-RG-31', {
      symptom: async () => {
        await expect(pagerCount(page)).toHaveText('Total 1 leads filtered from 3 · 50 per page · 1–1', { useInnerText: true });
      },
      fixed: async () => {
        await expect(pagerCount(page)).toHaveText('Total 1 lead filtered from 3 · 50 per page · 1–1', { useInnerText: true });
      },
    });
  };
  await both();
  await page.reload();
  await both();

  // 2. Stage All: the search stays, the stage goes
  await applyStage(page, '');
  await expect(page).toHaveURL((u) => (u.searchParams.get('stage') ?? '') === '' && u.searchParams.get('q') === 'jalatarang');
  const searchOnly = async (): Promise<void> => {
    await expect(chipTags(page)).toHaveText(['Searchjalatarang']);
    await expect(clients(page)).toHaveText([Q_JALATARANG, N_JALATARANG]);
  };
  await searchOnly();
  await page.reload();
  await searchOnly();
});
