import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  LEADS,
  PROVISION,
  chipTags,
  chips,
  emptyState,
  rows,
  notThrottled,
  open,
  openLead,
  ownTenant,
  pagerCount,
  principalId,
  userOf,
} from './_helpers-a';

/**
 * T-CRM-009…014: the Leads search box ("Lead, client or owner", `crm/page.tsx`
 * ListToolbar; `leads.ts` listLeads `client_name ILIKE … OR contact_name ILIKE …`).
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"), run in order on one worker:
 * "filtered from 3" counts the whole tenant. It holds exactly the plan's three
 * leads; the tenant is new on every run and every worker, so the names need no
 * run suffix. Jalatarang is the lead owned by the manager (T-CRM-013's
 * `leadWithOwner`), so the tenant still holds three.
 */

test.describe.configure({ mode: 'default' });

const TARANGINI = 'Tarangini Biotech Private Limited';
const JALATARANG = 'Jalatarang Foods Private Limited';
const AGRAWAL = 'अग्रवाल एंड संस';
/** The list's default order, value high to low. */
const ALL = [TARANGINI, JALATARANG, AGRAWAL];

const tenantOf = ownTenant('search', ['admin', 'sales', 'manager'], async (tenant: Tenant) => {
  const sales = api(userOf(tenant, 'sales'));
  const manager = await principalId(tenant, userOf(tenant, 'manager'));
  await openLead(sales, {
    clientName: TARANGINI,
    contactName: 'Meera Joshi',
    phone: '+91 98450 12345',
    city: 'Navi Mumbai',
    projectType: 'Office fit-out',
    estimatedValue: '450000000',
  });
  await openLead(sales, { clientName: JALATARANG, ownerId: manager, estimatedValue: '250000000', city: 'Pune' });
  await openLead(sales, { clientName: AGRAWAL, estimatedValue: '120000000', city: 'Jaipur' });
  return null;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

async function salesPage(asUser: (c: string) => Promise<Page>): Promise<{ tenant: Tenant; page: Page }> {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm');
  await expect(clients(page)).toHaveText(ALL);
  return { tenant, page };
}

/** Type into the toolbar's search box and press Enter (a GET of the toolbar's form). */
async function search(page: Page, typed: string): Promise<void> {
  const box = page.locator('main form.lv-q input[type="search"][name="q"]');
  await expect(box).toHaveAttribute('placeholder', 'Lead, client or owner');
  await box.fill(typed);
  await box.press('Enter');
  await expect(page).toHaveURL((u) => u.searchParams.get('q') === typed);
  // the new page has drawn: the chip of this search is on it (the screen trims the box)
  await expect(chipTags(page)).toHaveText([`Search${typed.trim()}`]);
}

/** The client links of the list, in order: a retrying locator (an empty list has none). */
function clients(page: Page) {
  return rows(page).locator('td[data-p="1"] a[href^="/crm/"]');
}

/** `listLeads?q=` as the screen sends it (the screen trims the box). */
async function apiCount(tenant: Tenant, q: string): Promise<number> {
  const res = await api(userOf(tenant, 'sales')).get<{ count: number }>(`${LEADS}?limit=1&q=${encodeURIComponent(q)}`);
  return expectStatus(res, 200, `listLeads q=${q}`).count;
}

/** The pager line for one lead of three: the plural for one item is CF-RG-31. */
async function expectOneOfThree(page: Page): Promise<void> {
  await bug('CF-RG-31', {
    symptom: async () => {
      await expect(pagerCount(page)).toHaveText('Total 1 leads filtered from 3 · 50 per page · 1–1', { useInnerText: true });
    },
    fixed: async () => {
      await expect(pagerCount(page)).toHaveText('Total 1 lead filtered from 3 · 50 per page · 1–1', { useInnerText: true });
    },
  });
}
const NONE_OF_THREE = 'No leads of 3 match';

test('T-CRM-009 · L2 search: hit, partial, case and whitespace', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant, page } = await salesPage(asUser);
  // typed → the lead it finds, and the value the chip and the API get (trimmed)
  const cases: Array<[string, string, string]> = [
    ['Tarangini', TARANGINI, 'Tarangini'],
    ['biotech', TARANGINI, 'biotech'],
    ['  TARANGINI  ', TARANGINI, 'TARANGINI'],
    ['अग्रवाल', AGRAWAL, 'अग्रवाल'],
  ];
  for (const [typed, hit, trimmed] of cases) {
    await open(page, '/crm');
    await search(page, typed);
    await expect(clients(page)).toHaveText([hit]);
    await expect(chipTags(page)).toHaveText([`Search${trimmed}`]);
    await expectOneOfThree(page);
    expect(await apiCount(tenant, trimmed)).toBe(1);
    await page.reload();
    await expect(clients(page)).toHaveText([hit]);
    await expect(chipTags(page)).toHaveText([`Search${trimmed}`]);
  }
});

test('T-CRM-010 · L2 search finds a lead by contact name', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant, page } = await salesPage(asUser);
  await search(page, 'meera');
  await expect(clients(page)).toHaveText([TARANGINI]);
  await expectOneOfThree(page);
  expect(await apiCount(tenant, 'meera')).toBe(1);
});

test('T-CRM-011 · L2 miss: filtered empty with a working clear', async ({ asUser }) => {
  const { page } = await salesPage(asUser);
  await search(page, 'Zenith');
  await expect(emptyState(page).locator('.es-h')).toHaveText('No lead matches this filter');
  await expect(emptyState(page).locator('p').first()).toHaveText('Search Zenith. Widen it, or drop one.');
  await expect(pagerCount(page)).toHaveText(NONE_OF_THREE, { useInnerText: true });
  await emptyState(page).getByRole('link', { name: 'Clear the filter' }).click();
  await expect(page).toHaveURL((u) => !u.searchParams.has('q'));
  await expect(clients(page)).toHaveText(ALL);
  await expect(chips(page)).toHaveCount(0);
  await page.reload();
  await expect(clients(page)).toHaveText(ALL);
  await expect(chips(page)).toHaveCount(0);
});

test('T-CRM-012 · L2 search by phone or city finds nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant, page } = await salesPage(asUser);
  const seen: Record<string, { rows: string[]; empty: string; count: number }> = {};
  for (const q of ['98450', 'Navi Mumbai']) {
    await open(page, '/crm');
    await search(page, q);
    await expect(emptyState(page).or(page.locator('main table[aria-label="Leads"]')).first()).toBeVisible();
    seen[q] = {
      rows: await clients(page).allTextContents(),
      empty: (await emptyState(page).count()) === 0 ? '' : ((await emptyState(page).locator('.es-h').textContent()) ?? ''),
      count: await apiCount(tenant, q),
    };
  }
  await notThrottled(page);
  await bug('D-08', {
    symptom: async () => {
      expect(seen).toEqual({
        '98450': { rows: [], empty: 'No lead matches this filter', count: 0 },
        'Navi Mumbai': { rows: [], empty: 'No lead matches this filter', count: 0 },
      });
    },
    fixed: async () => {
      expect(seen).toEqual({
        '98450': { rows: [TARANGINI], empty: '', count: 1 },
        'Navi Mumbai': { rows: [TARANGINI], empty: '', count: 1 },
      });
    },
  });
});

test('T-CRM-013 · L2 search by owner, which the placeholder promises', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant, page } = await salesPage(asUser);
  const owner = userOf(tenant, 'manager');
  await search(page, owner);
  await expect(emptyState(page).or(page.locator('main table[aria-label="Leads"]')).first()).toBeVisible();
  await notThrottled(page);
  await bug('CF-CRM-16', {
    symptom: async () => {
      await expect(emptyState(page).locator('.es-h')).toHaveText('No lead matches this filter');
      await expect(clients(page)).toHaveCount(0);
    },
    fixed: async () => {
      await expect(clients(page)).toHaveText([JALATARANG]);
    },
  });
});

test('T-CRM-014 · L2 `%` and `_` match everything', { tag: ['@bug'] }, async ({ asUser }) => {
  const { page } = await salesPage(asUser);
  const seen: Record<string, { rows: string[]; pager: string; empty: string }> = {};
  for (const q of ['%', '_']) {
    await open(page, '/crm');
    await search(page, q);
    await expect(emptyState(page).or(page.locator('main table[aria-label="Leads"]')).first()).toBeVisible();
    seen[q] = {
      rows: await clients(page).allTextContents(),
      pager: await pagerCount(page).innerText(),
      empty: (await emptyState(page).count()) === 0 ? '' : ((await emptyState(page).locator('.es-h').textContent()) ?? ''),
    };
  }
  await notThrottled(page);
  await bug('D-10', {
    symptom: async () => {
      const all = { rows: ALL, pager: 'Total 3 leads filtered from 3 · 50 per page · 1–3', empty: '' };
      expect(seen).toEqual({ '%': all, _: all });
    },
    fixed: async () => {
      const none = { rows: [], pager: NONE_OF_THREE, empty: 'No lead matches this filter' };
      expect(seen).toEqual({ '%': none, _: none });
    },
  });
});
