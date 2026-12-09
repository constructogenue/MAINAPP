import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { elementHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import type { Role } from '../support/tenants';
import {
  LEADS,
  PROVISION,
  drawer,
  expectRefusedPage,
  headerNewLead,
  listTitle,
  mainNav,
  navSectionPages,
  open,
  openLead,
  ownTenant,
  notThrottled,
  rows,
  userOf,
} from './_helpers-a';

/**
 * T-CRM-002…004, 043: the Leads list as each kind of login sees it.
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"), holding exactly the
 * three leads the rows count, run in order on one worker.
 */

test.describe.configure({ mode: 'default' });

const CLIENTS = ['Tarangini Biotech Private Limited', 'Jalatarang Foods Private Limited', 'Agarwal & Sons Hardware'] as const;

const tenantOf = ownTenant('roles', ['admin', 'sales', 'finance', 'designer', 'zero'], async (tenant) => {
  const sales = api(userOf(tenant, 'sales'));
  for (const [i, clientName] of CLIENTS.entries()) {
    await openLead(sales, { clientName, estimatedValue: String((i + 1) * 100000000), city: 'Bengaluru' });
  }
  return null;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

/** The Sales section as it stands today: CF-TST-01 (Rate analysis is not wanted under Sales) is its own open defect. */
function salesPages(): string[] {
  return isOpen('CF-TST-01') ? ['Pipeline', 'Leads', 'Rate analysis'] : ['Pipeline', 'Leads'];
}

function salesSection(page: Page) {
  return mainNav(page).locator('.nav-sec').filter({ has: page.locator('button.nav-h .nav-t', { hasText: /^Sales$/ }) });
}

async function expectThreeRows(page: Page): Promise<void> {
  await expect(listTitle(page)).toHaveText('All leads');
  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).locator('td[data-p="1"] a[href^="/crm/"]')).toHaveText([...CLIENTS].reverse());
}

test('T-CRM-002 · Leads list for a sales login', async ({ asUser }) => {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/');
  expect(await navSectionPages(page, 'Sales')).toEqual(salesPages());
  const sec = salesSection(page);
  const head = sec.locator('button.nav-h');
  if ((await head.getAttribute('aria-expanded')) !== 'true') await head.click();
  await expect(head).toHaveAttribute('aria-expanded', 'true');
  await sec.locator('.nav-pages a:not(.nav-plus)').filter({ has: page.locator('.nav-t', { hasText: /^Leads$/ }) }).click();
  await expect(page).toHaveURL(/\/crm$/);
  await expectThreeRows(page);
  await expect(headerNewLead(page)).toBeVisible();
});

test('T-CRM-003 · Leads list for finance and designer (every role holds `crm`)', async ({ asUser }) => {
  const { tenant } = await tenantOf();
  for (const role of ['finance', 'designer'] as const satisfies readonly Role[]) {
    const page = await asUser(userOf(tenant, role));
    await open(page, '/crm');
    expect(await navSectionPages(page, 'Sales'), `${role}: Sales › Leads is drawn`).toContain('Leads');
    await expectThreeRows(page);
  }
});

test('T-CRM-004 · A zero-role login still opens Leads', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'zero'));
  await open(page, '/');
  // The sidebar already hides Sales from a login with no role (it is drawn from the
  // role's module grants, and an empty set draws an empty nav), so the plan's "fixed:
  // no Sales entry" holds today in both branches: N-01 is that the page and the API do not
  // follow the sidebar. Read directly: the shared `navSectionPages` waits for a visible
  // nav, and an empty nav is not visible.
  await expect(mainNav(page)).toHaveCount(1);
  await expect(salesSection(page)).toHaveCount(0);
  await open(page, '/crm');
  await expect(salesSection(page)).toHaveCount(0);
  const res = await api(userOf(tenant, 'zero')).get<{ items: unknown[] }>(`${LEADS}?limit=50`);
  await notThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      // the page renders the full list, and the API reads it out
      await expectThreeRows(page);
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(3);
    },
    fixed: async () => {
      await expect(rows(page)).toHaveCount(0);
      await expectRefusedPage(page);
      expect(res.status).toBe(403);
    },
  });
});

test('T-CRM-043 · The side-nav "+" beside Leads opens nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await tenantOf();
  const page = await asUser(userOf(tenant, 'sales'));
  await open(page, '/crm');
  const plus = mainNav(page).getByRole('link', { name: 'New lead' });
  await expect(plus).toHaveAttribute('href', '/crm?new=1');
  await plus.click();
  await expect(page).toHaveURL(/\/crm\?new=1$/);
  await expectThreeRows(page);
  // read the drawer only once React owns the page: a drawer is a client component,
  // so before hydration "no dialog" would be true whatever the fix
  await elementHydrated(headerNewLead(page));
  await notThrottled(page);
  await bug('CF-CRM-13', {
    symptom: async () => {
      await expect(drawer(page)).toHaveCount(0);
    },
    fixed: async () => {
      await expect(drawer(page)).toBeVisible();
    },
  });
});
