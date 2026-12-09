import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { uniqueCode, uniqueName } from '../support/ids';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  ERROR_PAGE,
  PROVISION,
  STANDARD,
  crumb,
  emptyState,
  expectNoCrash,
  expectRefusedPage,
  fact,
  h1,
  handOver,
  headerPill,
  leadRow,
  notThrottled,
  open,
  openLead,
  ownLeadsTenant,
  section,
  userOf,
  type LeadWire,
} from './_helpers-a';

/**
 * T-CRM-081…088 (agent A's share): the lead page, `/crm/[leadId]`, as a page.
 *
 * Tenant: `ownLeadsTenant` (`_helpers-a.ts`), one tenant per worker shared by
 * a-detail, a-edit, a-stage and a-board-work, whose rows assert only on the
 * leads they create (or on a before/after figure read in the same test). It is
 * not the module's pool tenant because the lead page finds its lead inside
 * `listLeads?limit=200`, a window a shared tenant reused across runs would outgrow.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownLeadsTenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

async function as(asUser: (c: string) => Promise<Page>, role: 'sales' | 'zero'): Promise<{ tenant: Tenant; page: Page }> {
  const { tenant } = await tenantOf();
  return { tenant, page: await asUser(userOf(tenant, role)) };
}

async function standardLead(tenant: Tenant, testId: string, stage: LeadWire['stage'] = 'lead'): Promise<LeadWire> {
  return openLead(api(userOf(tenant, 'sales')), { clientName: uniqueName('Tarangini Biotech Private Limited', testId), ...STANDARD, stage });
}

/** The section titles on the page, in order (an `h2.ct` holds the title, then its sub). */
async function sectionTitles(page: Page): Promise<string[]> {
  return page.locator('main section.card h2.ct').evaluateAll((hs) => hs.map((h) => (h.childNodes[0]?.textContent ?? '').trim()));
}

function primary(page: Page) {
  return page.locator('main header.pgh .pgh-a > button.btn.primary');
}

test('T-CRM-081 · Lead page: an open lead', async ({ asUser, testId }) => {
  const { tenant, page } = await as(asUser, 'sales');
  const lead = await standardLead(tenant, testId);
  await open(page, `/crm/${lead.id}`);
  const check = async (): Promise<void> => {
    await expect(h1(page)).toHaveText(lead.clientName);
    await expect(headerPill(page)).toHaveText('New');
    await expect(fact(page, 'Value')).toHaveText('₹45,00,000.00');
    await expect(fact(page, 'Scope')).toHaveText('Office fit-out, Bengaluru');
    await expect(fact(page, 'Owner')).toHaveText('No owner');
    await expect(fact(page, 'Next step')).toHaveText('None scheduled');
    expect(await sectionTitles(page)).toEqual(['Contacts', 'What has happened', 'Close as lost', 'Edit lead']);
    await expect(page.getByRole('heading', { name: 'Attach to the project it became' })).toHaveCount(0);
    await expect(primary(page)).toHaveText('Hand over to delivery');
  };
  await check();
  await page.reload();
  await check();
});

test('T-CRM-083 · A converted lead shows no link to its project', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page } = await as(asUser, 'sales');
  const lead = await standardLead(tenant, testId, 'negotiation');
  // `handedOverLead('TAR-01')`: a code unique to the run, since project codes are unique per tenant
  const code = uniqueCode('TAR', testId);
  const projectId = await handOver(api(userOf(tenant, 'sales')), lead, code, uniqueName('Tarangini Biotech lab fit-out', testId));
  // in both branches: the lead names the project it became
  expect((await leadRow(lead.id))['converted_project_id']).toBe(projectId);
  await open(page, `/crm/${lead.id}`);
  await expect(h1(page)).toHaveText(lead.clientName);
  await expect(headerPill(page)).toHaveText('Won');
  await notThrottled(page);
  await bug('J-01', {
    symptom: async () => {
      await expect(page.locator('main').getByText(`Handed over as ${code}`)).toHaveCount(0);
      await expect(page.locator(`main a[href="/projects/${projectId}"]`)).toHaveCount(0);
      // the only links in the page header are the two crumbs
      await expect(page.locator('main header.pgh a')).toHaveText(['Sales', 'Leads']);
      await expect(section(page, 'Edit lead').locator('form').filter({ has: page.locator('[name="clientName"]') })).toHaveCount(1);
      await expect(section(page, 'Close as lost')).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(1);
    },
    fixed: async () => {
      const link = page.locator('main').getByRole('link', { name: new RegExp(code) });
      await expect(page.locator('main').getByText(`Handed over as ${code}`)).toBeVisible();
      await expect(link).toHaveAttribute('href', `/projects/${projectId}`);
      await expect(section(page, 'Close as lost')).toHaveCount(0);
      // the plan's "closing actions withdrawn": Close as lost and Delete (J-01's Expected names no others)
      await expect(page.getByRole('button', { name: 'Delete', exact: true })).toHaveCount(0);
    },
  });
});

test('T-CRM-084 · Lead not found', async ({ asUser }) => {
  const { page } = await as(asUser, 'sales');
  for (const path of ['/crm/00000000-0000-4000-8000-000000000000', '/crm/abc']) {
    await open(page, path);
    await expect(emptyState(page).locator('.es-h')).toHaveText('This lead could not be found');
    const back = emptyState(page).getByRole('link', { name: 'Back to Leads' });
    await expect(back).toHaveAttribute('href', '/crm');
    // the shell survives
    await expect(page.locator('header.topbar')).toBeVisible();
    await expect(page.locator('nav.side-nav[aria-label="Main"]')).toBeVisible();
    await expectNoCrash(page);
  }
  await emptyState(page).getByRole('link', { name: 'Back to Leads' }).click();
  await expect(page).toHaveURL(/\/crm$/);
  await expect(page.locator('main header.pgh h1.pt')).toHaveText('All leads');
});

test('T-CRM-086 · Lead page for a zero-role login', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { tenant, page } = await as(asUser, 'zero');
  const lead = await standardLead(tenant, testId);
  await page.goto(`/crm/${lead.id}`);
  await expect(page.locator('main')).toBeVisible();
  await expect(page.getByText(ERROR_PAGE)).toHaveCount(0);
  await notThrottled(page);
  await bug('N-01', {
    symptom: async () => {
      // the full page: title, facts and the forms
      await expect(h1(page)).toHaveText(lead.clientName);
      await expect(fact(page, 'Value')).toHaveText('₹45,00,000.00');
      await expect(section(page, 'Edit lead').locator('form').filter({ has: page.locator('[name="clientName"]') })).toHaveCount(1);
    },
    fixed: async () => {
      // refused: the lead is not drawn, and the refusal says so ("Refused", or "Not here" for a module that is off)
      await expect(page.locator('main').getByText(lead.clientName)).toHaveCount(0);
      await expectRefusedPage(page);
    },
  });
});

test('T-CRM-087 · Breadcrumbs Sales and Leads', async ({ asUser, testId }) => {
  const { tenant, page } = await as(asUser, 'sales');
  const lead = await standardLead(tenant, testId);
  await open(page, `/crm/${lead.id}`);
  await expect(page.locator('main header.pgh nav[aria-label="Breadcrumb"] a')).toHaveText(['Sales', 'Leads']);
  await crumb(page, 'Leads').click();
  await expect(page).toHaveURL(/\/crm$/);
  await expect(page.locator('main header.pgh h1.pt')).toHaveText('All leads');
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/crm/${lead.id}$`));
  await expect(h1(page)).toHaveText(lead.clientName);
  await crumb(page, 'Sales').click();
  await expect(page).toHaveURL(/\/crm\/board$/);
  await expect(h1(page)).toHaveText('Pipeline');
});

test('T-CRM-088 · L1 lead with no contacts and no activity', async ({ asUser, testId }) => {
  const { tenant, page } = await as(asUser, 'sales');
  const lead = await standardLead(tenant, testId);
  await open(page, `/crm/${lead.id}`);
  const contacts = section(page, 'Contacts');
  const timeline = section(page, 'What has happened');
  await expect(contacts.locator('h2.ct .sub')).toHaveText('0 people');
  await expect(contacts.locator('.empty .es-h')).toHaveText('Nobody recorded');
  await expect(timeline.locator('.empty .es-h')).toHaveText('Nothing logged yet');
  // both forms are still offered
  await expect(contacts.getByRole('button', { name: 'Add contact' })).toBeEnabled();
  await expect(timeline.getByRole('button', { name: 'Save and set the next step' })).toBeEnabled();
  await expect(timeline.getByRole('button', { name: 'Log it' })).toBeEnabled();
});
