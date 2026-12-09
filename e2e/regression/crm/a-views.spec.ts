import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus, type Api } from '../support/api';
import { db } from '../support/db';
import { elementHydrated } from '../support/hydration';
import { uniqueName } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { PROVISION, chipTags, chips, emptyState, headers, listTitle, viewsOpener, notThrottled, open, openLead, ownTenant, principalId, rows, stageCells, userOf, wonLead } from './_helpers-a';

/**
 * T-CRM-034…042: saved views on Leads (`_components/views-menu.tsx`,
 * `actions/views.ts`, `crm/page.tsx` with `?view=`).
 *
 * Tenant: a tenant of this file's own, provisioned once per worker
 * (`_helpers-a.ts`, "Tenants"), run in order on one worker.
 * A view's name is unique per person and list, the firm's views are drawn for
 * everyone, and the rows star views and choose columns for their login. So each
 * row first removes every view it could collide with and puts its login's
 * preferences back to the defaults (setup, not a step). The selectors follow
 * T-SHELL's views spec (`shell/views.spec.ts`), copied here, not imported.
 *
 * The tenant holds two Qualified leads, one New and one Won, and no Negotiating
 * lead (T-CRM-042 needs a stage with nothing in it).
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenant('views', ['admin', 'sales'], async (tenant): Promise<string[]> => {
  const sales = api(userOf(tenant, 'sales'));
  const seed: Array<[string, 'qualified' | 'lead' | 'won', string]> = [
    ['Tarangini Biotech Private Limited', 'qualified', '450000000'],
    ['Jalatarang Foods Private Limited', 'qualified', '200000000'],
    ['Sugandhi Perfumers Private Limited', 'lead', '120000000'],
    ['Krayashala Stores Private Limited', 'won', '118000000'],
  ];
  const names: string[] = [];
  for (const [client, stage, value] of seed) {
    // a lead is never created Won (RPT-D-23): it is created open and the Won row is planted, as a lead won before that rule was
    const made = await openLead(sales, { clientName: uniqueName(client, 'T-CRM-034'), stage: stage === 'won' ? 'negotiation' : stage, estimatedValue: value });
    if (stage === 'won') await wonLead(sales, made);
    names.push(made.clientName);
  }
  return names;
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

interface ViewWire {
  readonly id: string;
  readonly name: string;
  readonly ownerId: string | null;
  readonly criteria: Record<string, string>;
  readonly columns: string[] | null;
}

/** Remove every view on Leads this login can remove (its own, and the firm's when it may). */
async function dropViews(as: Api): Promise<void> {
  const list = expectStatus(await as.get<{ items: ViewWire[] }>('/api/v1/shell/views?list=leads'), 200, 'list views');
  for (const v of list.items) {
    const res = await as.del(`/api/v1/shell/views/${v.id}`);
    if (res.status !== 200 && res.status !== 204 && res.status !== 403 && res.status !== 404) throw new Error(`drop view ${v.name}: ${String(res.status)}`);
  }
}

async function resetPreferences(as: Api): Promise<void> {
  expectStatus(
    await as.patch('/api/v1/shell/preferences', { singleKeyShortcuts: true, sidebar: { collapsed: false, open: [] }, columns: {}, starredViews: [] }),
    200,
    'reset preferences',
  );
}

async function fresh(role: 'admin' | 'sales'): Promise<{ tenant: Tenant; email: string; as: Api }> {
  const { tenant } = await tenantOf();
  await dropViews(api(userOf(tenant, 'admin')));
  const email = userOf(tenant, role);
  if (role !== 'admin') await dropViews(api(email));
  await resetPreferences(api(email));
  return { tenant, email, as: api(email) };
}

async function makeView(as: Api, name: string, criteria: Record<string, string>, shared = false): Promise<ViewWire> {
  return expectStatus(await as.post<ViewWire>('/api/v1/shell/views', { listKey: 'leads', name, shared, criteria, columns: null }), 201, `save view ${name}`);
}

async function viewsNamed(tenant: Tenant, name: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM workflow.saved_views WHERE tenant_id = $1 AND list_key = 'leads' AND name = $2`, [tenant.id, name]));
}

function menu(page: Page) {
  return page.locator('main header.pgh [role="listbox"][aria-label="Views"]');
}

async function openMenu(page: Page): Promise<void> {
  // a <details>: after a server action's redirect it may still be open from before
  const wrap = page.locator('main header.pgh details.views-wrap');
  if ((await wrap.getAttribute('open')) === null) await viewsOpener(page).click();
  await expect(menu(page)).toBeVisible();
}

async function openNewView(page: Page): Promise<void> {
  await openMenu(page);
  const details = menu(page).locator('details.views-new');
  if ((await details.getAttribute('open')) === null) await details.locator('> summary').click();
  await expect(menu(page).locator('form.views-form')).toBeVisible();
}

function nameField(page: Page) {
  return menu(page).locator('form.views-form input[name="name"]');
}

function saveButton(page: Page) {
  return menu(page).getByRole('button', { name: 'Save the view' });
}

async function filterStage(page: Page, value: string): Promise<void> {
  const fold = page.locator('main details.fwrap').filter({ has: page.locator('summary', { hasText: /^Stage:/ }) });
  await fold.locator('summary').click();
  await fold.locator('select[name="stage"]').selectOption(value);
  await fold.getByRole('button', { name: 'Apply' }).click();
  await expect(page).toHaveURL((u) => u.searchParams.get('stage') === value);
}

const viewUrl = /\/crm\?view=[0-9a-f-]{36}$/;

test('T-CRM-034 · Views: save a view, then switch to it', async ({ asUser }) => {
  const { tenant, email, as } = await fresh('sales');
  const page = await asUser(email);
  await open(page, '/crm');
  await filterStage(page, 'qualified');
  await openNewView(page);
  await nameField(page).fill('Qualified this week');
  await saveButton(page).click();
  await expect(page).toHaveURL(viewUrl);
  const id = new URL(page.url()).searchParams.get('view') ?? '';
  await expect(listTitle(page)).toHaveText('Qualified this week');
  await page.reload();
  await expect(listTitle(page)).toHaveText('Qualified this week');

  // 3. Clear all. Under a view it keeps the view (CF-CRM-11, T-CRM-041's subject); while that is
  // open the list is left through the title menu's "All leads" instead, so step 4 still switches TO the view.
  await chips(page).getByRole('link', { name: 'Clear all' }).click();
  if (isOpen('CF-CRM-11')) {
    await openMenu(page);
    await menu(page).getByRole('option', { name: /^All leads/ }).click();
  }
  await expect(page).toHaveURL(/\/crm$/);
  await expect(chips(page)).toHaveCount(0);
  await expect(rows(page)).toHaveCount(4);

  // 4. switch to the view
  await openMenu(page);
  await menu(page).getByRole('option', { name: /^Qualified this week/ }).click();
  await expect(page).toHaveURL(new RegExp(`/crm\\?view=${id}$`));
  await expect(listTitle(page)).toHaveText('Qualified this week');
  await expect(chipTags(page)).toHaveText(['StageQualified']);
  await expect(stageCells(page)).toHaveText(['Qualified', 'Qualified']);
  await page.reload();
  await expect(chipTags(page)).toHaveText(['StageQualified']);
  await expect(stageCells(page)).toHaveText(['Qualified', 'Qualified']);

  const list = expectStatus(await as.get<{ items: ViewWire[] }>('/api/v1/shell/views?list=leads'), 200, 'list views');
  const saved = list.items.filter((v) => v.id === id);
  expect(saved).toHaveLength(1);
  // the filter's Apply carries the list's hidden sort into the address (`sort=value:desc`),
  // and a view keeps every key the address names
  expect(saved[0]?.criteria).toEqual({ stage: 'qualified', sort: 'value:desc' });
  expect(saved[0]?.ownerId).toBe(await principalId(tenant, email));
});

test('T-CRM-035 · Views: star and unstar', async ({ asUser }) => {
  const { email, as } = await fresh('sales');
  // the plan's builder: T-CRM-034's view, recreated through the API
  const view = await makeView(as, 'Qualified this week', { stage: 'qualified' });
  const prefs = async (): Promise<string[]> =>
    expectStatus(await as.get<{ starredViews: string[] }>('/api/v1/shell/preferences'), 200, 'read preferences').starredViews;
  const page = await asUser(email);
  await open(page, '/crm');
  await openMenu(page);
  await menu(page).getByRole('button', { name: 'Star Qualified this week' }).click();
  await expect(page.getByRole('button', { name: 'Unstar Qualified this week' })).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await openMenu(page);
  const unstar = menu(page).getByRole('button', { name: 'Unstar Qualified this week' });
  await expect(unstar).toHaveAttribute('aria-pressed', 'true');
  expect(await prefs()).toEqual([view.id]);

  await unstar.click();
  await expect(page.getByRole('button', { name: 'Star Qualified this week' })).toHaveAttribute('aria-pressed', 'false');
  await page.reload();
  await openMenu(page);
  await expect(menu(page).getByRole('button', { name: 'Star Qualified this week' })).toHaveAttribute('aria-pressed', 'false');
  expect(await prefs()).toEqual([]);
});

test('T-CRM-036 · Views: remove', async ({ asUser }) => {
  const { email, as } = await fresh('sales');
  const view = await makeView(as, 'Qualified this week', { stage: 'qualified' });
  const page = await asUser(email);
  await open(page, `/crm?view=${view.id}`);
  await expect(listTitle(page)).toHaveText('Qualified this week');
  await openMenu(page);
  await menu(page).getByRole('button', { name: 'Remove the view Qualified this week' }).click();
  await expect(page).toHaveURL(/\/crm$/);
  await expect(listTitle(page)).toHaveText('All leads');
  await openMenu(page);
  await expect(menu(page).getByRole('option', { name: /^Qualified this week/ })).toHaveCount(0);
  await page.reload();
  await openMenu(page);
  await expect(menu(page).getByRole('option', { name: /^Qualified this week/ })).toHaveCount(0);
  const list = expectStatus(await as.get<{ items: ViewWire[] }>('/api/v1/shell/views?list=leads'), 200, 'list views');
  expect(list.items.map((v) => v.id)).not.toContain(view.id);
  expect(await db.maybe(`SELECT id FROM workflow.saved_views WHERE id = $1`, [view.id])).toBeUndefined();
});

test('T-CRM-037 · Views: "For the whole firm" only for `manage_settings`', async ({ asUser }) => {
  const { tenant, email: adminEmail } = await fresh('admin');
  await fresh('sales');
  // 1. as admin: the checkbox is drawn; save the view shared
  const admin = await asUser(adminEmail);
  await open(admin, '/crm');
  await openNewView(admin);
  const firmBox = menu(admin).getByRole('checkbox', { name: 'For the whole firm' });
  await expect(firmBox).toHaveCount(1);
  await nameField(admin).fill('Whole pipeline');
  await firmBox.check();
  await saveButton(admin).click();
  await expect(admin).toHaveURL(viewUrl);
  const id = new URL(admin.url()).searchParams.get('view') ?? '';
  expect((await db.one(`SELECT owner_id FROM workflow.saved_views WHERE id = $1`, [id]))['owner_id']).toBeNull();

  // 2. as sales: no checkbox, and the admin's view is listed with the firm's
  const salesEmail = userOf(tenant, 'sales');
  const sales = await asUser(salesEmail);
  await open(sales, '/crm');
  await openNewView(sales);
  await expect(menu(sales).getByRole('checkbox', { name: 'For the whole firm' })).toHaveCount(0);
  const firm = menu(sales).getByRole('group', { name: 'The firm’s views' });
  await expect(firm.getByRole('option', { name: /^Whole pipeline/ })).toHaveCount(1);
  await sales.reload();
  await openMenu(sales);
  await expect(menu(sales).getByRole('group', { name: 'The firm’s views' }).getByRole('option', { name: /^Whole pipeline/ })).toHaveCount(1);

  // 3. as sales, through the API: refused, no row
  const res = await api(salesEmail).post('/api/v1/shell/views', { listKey: 'leads', name: 'Sales firm view', shared: true, criteria: {}, columns: null });
  expect(res.status).toBe(403);
  expect(await viewsNamed(tenant, 'Sales firm view')).toBe(0);
});

test('T-CRM-038 · A saved view\'s columns are not restored', { tag: ['@bug'] }, async ({ asUser }) => {
  const { email } = await fresh('sales');
  const page = await asUser(email);
  await open(page, '/crm');
  const columns = page.locator('main details.colwrap');
  await columns.locator('> summary').click();
  await columns.getByLabel('Owner').uncheck();
  await columns.getByRole('button', { name: 'Apply' }).click();
  await expect(headers(page)).toHaveText(['Lead', 'Stage', 'Next', 'Value']);
  await openNewView(page);
  await nameField(page).fill('No owner col');
  await saveButton(page).click();
  await expect(page).toHaveURL(viewUrl);
  const id = new URL(page.url()).searchParams.get('view') ?? '';
  // the view row stores its columns without Owner (Value is locked, so never submitted)
  expect((await db.one(`SELECT columns FROM workflow.saved_views WHERE id = $1`, [id]))['columns']).toEqual(['stage', 'next']);

  // Columns › Back to the default, then pick the view
  await open(page, '/crm');
  await page.locator('main details.colwrap > summary').click();
  await page.locator('main details.colwrap').getByRole('button', { name: 'Back to the default columns' }).click();
  await expect(headers(page)).toHaveText(['Lead', 'Stage', 'Owner', 'Next', 'Value']);
  await openMenu(page);
  await menu(page).getByRole('option', { name: /^No owner col/ }).click();
  await expect(page).toHaveURL(new RegExp(`/crm\\?view=${id}$`));
  await expect(listTitle(page)).toHaveText('No owner col');
  await notThrottled(page);
  await bug('CF-CRM-10', {
    symptom: async () => {
      await expect(headers(page)).toHaveText(['Lead', 'Stage', 'Owner', 'Next', 'Value']);
      await page.reload();
      await expect(headers(page)).toHaveText(['Lead', 'Stage', 'Owner', 'Next', 'Value']);
    },
    fixed: async () => {
      await expect(headers(page)).toHaveText(['Lead', 'Stage', 'Next', 'Value']);
      await page.reload();
      await expect(headers(page)).toHaveText(['Lead', 'Stage', 'Next', 'Value']);
    },
  });
});

test('T-CRM-039 · A failed "Save the view" says nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  // A refusal the API really gives: a view's name is unique per person and list
  // (`services/workflow/src/application/saved-views.ts:81`, migration 0104_saved_views.sql:52-55).
  // So a second view under a name the login already has is refused, live, with the API up.
  const { tenant, email, as } = await fresh('sales');
  await makeView(as, 'Qualified this week', { stage: 'qualified' });
  expect(await viewsNamed(tenant, 'Qualified this week')).toBe(1);
  const page = await asUser(email);
  await open(page, '/crm');
  await openNewView(page);
  await elementHydrated(menu(page).locator('form.views-form'));
  await nameField(page).fill('Qualified this week');
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await saveButton(page).click();
  await answered;
  // in both branches: still exactly one view of that name, and the page is not replaced
  expect(await viewsNamed(tenant, 'Qualified this week')).toBe(1);
  await expect(page).toHaveURL(/\/crm$/);
  await expect(listTitle(page)).toHaveText('All leads');
  await expect(page.locator('main .empty .es-h')).toHaveCount(0);
  await notThrottled(page);
  await bug('CF-CRM-10', {
    // `saveView` redirects only when the save is ok and otherwise returns silently
    // (`actions/views.ts:33`): no alert anywhere, nothing to say the view was not saved
    symptom: async () => {
      await expect(page.locator('main [role="alert"]')).toHaveCount(0);
      await page.reload();
      await expect(page.locator('main [role="alert"]')).toHaveCount(0);
      expect(await viewsNamed(tenant, 'Qualified this week')).toBe(1);
    },
    fixed: async () => {
      await openMenu(page);
      await expect(menu(page).getByRole('alert')).toContainText(/already|taken|exists/i);
    },
  });
});

test('T-CRM-040 · Under a saved view, chip × does nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  const { email, as } = await fresh('sales');
  const view = await makeView(as, 'Qualified this week', { stage: 'qualified' });
  const page = await asUser(email);
  await open(page, `/crm?view=${view.id}`);
  await expect(chipTags(page)).toHaveText(['StageQualified']);
  await expect(stageCells(page)).toHaveText(['Qualified', 'Qualified']);
  const x = chips(page).getByRole('link', { name: 'Remove the filter Stage: Qualified' });
  const href = await x.getAttribute('href');
  await x.click();
  await page.waitForLoadState('load');
  await notThrottled(page);
  await bug('CF-CRM-11', {
    symptom: async () => {
      // the logged Actual: the control links back to the view itself
      expect(href).toBe(`/crm?view=${view.id}`);
      await expect(page).toHaveURL(new RegExp(`/crm\\?view=${view.id}$`));
      await expect(chipTags(page)).toHaveText(['StageQualified']);
      await expect(stageCells(page)).toHaveText(['Qualified', 'Qualified']);
    },
    fixed: async () => {
      expect(href).not.toBe(`/crm?view=${view.id}`);
      await expect(chips(page)).toHaveCount(0);
      await expect(rows(page)).toHaveCount(4);
    },
  });
});

test('T-CRM-041 · Under a saved view, Clear all does nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  const { email, as } = await fresh('sales');
  const view = await makeView(as, 'Qualified this week', { stage: 'qualified' });
  const page = await asUser(email);
  await open(page, `/crm?view=${view.id}`);
  await expect(chipTags(page)).toHaveText(['StageQualified']);
  const clearAll = chips(page).getByRole('link', { name: 'Clear all' });
  const href = await clearAll.getAttribute('href');
  await clearAll.click();
  await page.waitForLoadState('load');
  await notThrottled(page);
  await bug('CF-CRM-11', {
    symptom: async () => {
      // the logged Actual: the control links back to the view itself
      expect(href).toBe(`/crm?view=${view.id}`);
      await expect(page).toHaveURL(new RegExp(`/crm\\?view=${view.id}$`));
      await expect(chipTags(page)).toHaveText(['StageQualified']);
      await expect(stageCells(page)).toHaveText(['Qualified', 'Qualified']);
    },
    fixed: async () => {
      expect(href).not.toBe(`/crm?view=${view.id}`);
      await expect(chips(page)).toHaveCount(0);
      await expect(rows(page)).toHaveCount(4);
    },
  });
});

test('T-CRM-042 · Under a saved view, "Clear the filter" on the empty state does nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant, email, as } = await fresh('sales');
  // the precondition: no Negotiating lead in the tenant
  expect(Number(await db.value(`SELECT count(*)::int FROM projects.leads WHERE tenant_id = $1 AND stage = 'negotiation'`, [tenant.id]))).toBe(0);
  const view = await makeView(as, 'Negotiating now', { stage: 'negotiation' });
  const page = await asUser(email);
  await open(page, `/crm?view=${view.id}`);
  await expect(emptyState(page).locator('.es-h')).toHaveText('No lead matches this filter');
  const clear = emptyState(page).getByRole('link', { name: 'Clear the filter' });
  const href = await clear.getAttribute('href');
  await clear.click();
  await page.waitForLoadState('load');
  await notThrottled(page);
  await bug('CF-CRM-11', {
    symptom: async () => {
      // the logged Actual: the control links back to the view itself
      expect(href).toBe(`/crm?view=${view.id}`);
      await expect(page).toHaveURL(new RegExp(`/crm\\?view=${view.id}$`));
      await expect(emptyState(page).locator('.es-h')).toHaveText('No lead matches this filter');
      await expect(rows(page)).toHaveCount(0);
    },
    fixed: async () => {
      expect(href).not.toBe(`/crm?view=${view.id}`);
      await expect(emptyState(page)).toHaveCount(0);
      await expect(rows(page)).toHaveCount(4);
    },
  });
});
