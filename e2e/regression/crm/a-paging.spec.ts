import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { PROVISION, notThrottled, open, openLead, ownTenant, pagerCount, rows, userOf } from './_helpers-a';

/**
 * T-CRM-023, 024: the Leads pager (`ListPager`; `lib/paging.ts` pageState and
 * pageLinks; `lib/lists.ts` PAGE_SIZES 12, 25, 50, 100).
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"), run in order on one worker:
 * "Total 30 leads" counts the whole tenant. It holds exactly 30 leads, valued
 * ₹1,00,000 to ₹30,00,000, each value distinct.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenant('paging', ['admin', 'sales'], async (tenant: Tenant) => {
  const sales = api(userOf(tenant, 'sales'));
  for (let i = 1; i <= 30; i += 1) {
    const n = String(i).padStart(2, '0');
    // ₹i lakh: i × 1,00,000 rupees, written as paise
    await openLead(sales, { clientName: `Pragati Exports Unit ${n}`, estimatedValue: `${String(i)}0000000`, city: 'Surat' });
  }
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
  return { tenant, page };
}

function links(page: Page) {
  return rows(page).locator('td[data-p="1"] a[href^="/crm/"]');
}

/** The client names a page should list: units hi…lo (the default sort is value, high to low). */
function units(hi: number, lo: number): string[] {
  const out: string[] = [];
  for (let i = hi; i >= lo; i -= 1) out.push(`Pragati Exports Unit ${String(i).padStart(2, '0')}`);
  return out;
}

async function idsOnPage(page: Page): Promise<string[]> {
  return (await links(page).evaluateAll((as) => as.map((a) => a.getAttribute('href') ?? ''))).map((h) => h.replace('/crm/', ''));
}

async function choose12(page: Page): Promise<void> {
  await page.locator('main .pager summary.per').click();
  await page.locator('main .pager .per-pop').getByRole('link', { name: '12 per page' }).click();
  await expect(page).toHaveURL((u) => u.searchParams.get('limit') === '12');
}

test('T-CRM-023 · L5 pager: next, previous, per page and count', async ({ asUser }) => {
  const { tenant, page } = await salesPage(asUser);
  await expect(pagerCount(page)).toHaveText('Total 30 leads · 50 per page · 1–30', { useInnerText: true });
  await choose12(page);
  const pages: Array<[string, string[]]> = [];
  const at = async (range: string, names: string[]): Promise<void> => {
    await expect(pagerCount(page)).toHaveText(`Total 30 leads · 12 per page · ${range}`, { useInnerText: true });
    await expect(links(page)).toHaveText(names);
    pages.push([range, await idsOnPage(page)]);
  };
  // a disabled arrow is an `<a>` with no href (no link role), so both are found by their label
  const next = page.locator('main .pager a.pg[aria-label="Next page"]');
  const prev = page.locator('main .pager a.pg[aria-label="Previous page"]');
  await at('1–12', units(30, 19));
  await expect(prev).toHaveAttribute('aria-disabled', 'true');
  await next.click();
  await at('13–24', units(18, 7));
  await next.click();
  await at('25–30', units(6, 1));
  await expect(next).toHaveAttribute('aria-disabled', 'true');
  await prev.click();
  await at('13–24', units(18, 7));
  // the same page after a reload
  await page.reload();
  await at('13–24', units(18, 7));

  // no row repeats or goes missing across the three pages
  const seen = [...(pages[0]?.[1] ?? []), ...(pages[1]?.[1] ?? []), ...(pages[2]?.[1] ?? [])];
  expect(new Set(seen).size).toBe(30);
  const inDb = (await db.many(`SELECT id::text AS id FROM projects.leads WHERE tenant_id = $1`, [tenant.id])).map((r) => String(r['id']));
  expect([...seen].sort()).toEqual([...inDb].sort());
  // and Previous lands on exactly the rows Next showed
  expect(pages[3]?.[1]).toEqual(pages[1]?.[1]);
});

test("T-CRM-024 · L5 a deep link's `from` is trusted", { tag: ['@bug'] }, async ({ asUser }) => {
  const { page } = await salesPage(asUser);
  await choose12(page);
  await page.locator('main .pager').getByRole('link', { name: 'Next page' }).click();
  await expect(page).toHaveURL((u) => u.searchParams.get('from') === '13');
  await expect(pagerCount(page)).toHaveText('Total 30 leads · 12 per page · 13–24', { useInnerText: true });
  const deep = new URL(page.url());
  deep.searchParams.set('from', '40');
  await open(page, `${deep.pathname}${deep.search}`);
  // the same twelve rows either way: only the printed range is in question
  await expect(links(page)).toHaveText(units(18, 7));
  await notThrottled(page);
  await bug('D-14', {
    symptom: async () => {
      await expect(pagerCount(page)).toHaveText('Total 30 leads · 12 per page · 40–51', { useInnerText: true });
    },
    fixed: async () => {
      await expect(pagerCount(page)).toHaveText('Total 30 leads · 12 per page · 13–24', { useInnerText: true });
    },
  });
});
