import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus, type Api } from '../support/api';
import { db } from '../support/db';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { PROVISION, open, ownTenantOnce, preferencesOf, principalId, resetPreferences, userOf } from './_helpers';
import { elementHydrated } from '../support/hydration';

/**
 * Saved views, the shared mechanism, on Leads (`/crm`, list key `leads`,
 * default name "All leads").
 *
 * Plan deviation (fixture): the plan runs these on the pool. A view's name is
 * unique per person and list, the firm's views are drawn for everyone, and the
 * rows star, unstar and choose columns for their login — so they run in a
 * tenant of their own, in order on one worker; each row first removes every
 * view it could collide with and puts its login's preferences back to the
 * defaults.
 */

test.describe.configure({ mode: 'default' });

interface Seeded {
  readonly qualified: readonly string[];
}

const views = ownTenantOnce<Seeded>('views', ['admin', 'sales', 'proc'], async (tenant: Tenant) => {
  const admin = api(userOf(tenant, 'admin'));
  const sales = await principalId(tenant, userOf(tenant, 'sales'));
  const leads: Array<[string, string, string]> = [
    ['Embassy GolfLinks lobby refresh', 'qualified', '1200000000'],
    ['RMZ Ecospace cafeteria', 'qualified', '850000000'],
    ['Prestige Tech Park meeting suites', 'lead', '420000000'],
    ['Manyata Embassy floor 7', 'negotiation', '2750000000'],
  ];
  for (const [clientName, stage, estimatedValue] of leads) {
    expectStatus(
      await admin.post('/api/v1/projects/leads', { clientName, stage, estimatedValue, probabilityPct: 25, ownerId: sales }),
      201,
      `lead ${clientName}`,
    );
  }
  return { qualified: leads.filter((l) => l[1] === 'qualified').map((l) => l[0]) };
});

interface ViewWire {
  readonly id: string;
  readonly name: string;
  readonly ownerId: string | null;
}

/** Remove every view on Leads this login can remove (its own, and the firm's when it may). */
async function dropViews(as: Api): Promise<void> {
  const list = expectStatus(await as.get<{ items: ViewWire[] }>('/api/v1/shell/views?list=leads'), 200, 'list views');
  for (const v of list.items) {
    const res = await as.del(`/api/v1/shell/views/${v.id}`);
    if (res.status !== 200 && res.status !== 403 && res.status !== 404) throw new Error(`drop view ${v.name}: ${String(res.status)}`);
  }
}

async function fresh(role: 'admin' | 'sales' | 'proc'): Promise<{ tenant: Tenant; email: string; data: Seeded }> {
  const { tenant, data } = await views();
  await dropViews(api(userOf(tenant, 'admin')));
  const email = userOf(tenant, role);
  if (role !== 'admin') await dropViews(api(email));
  await resetPreferences(api(email));
  return { tenant, email, data };
}

async function makeView(as: Api, name: string, criteria: Record<string, string>, shared = false): Promise<ViewWire> {
  return expectStatus(await as.post<ViewWire>('/api/v1/shell/views', { listKey: 'leads', name, shared, criteria, columns: null }), 201, `save view ${name}`);
}

async function viewCount(tenant: Tenant): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM workflow.saved_views WHERE tenant_id = $1 AND list_key = 'leads'`, [tenant.id]));
}

function title(page: Page) {
  return page.locator('main header.pgh h1.pt');
}

function opener(page: Page) {
  return page.locator('main header.pgh details.views-wrap > summary.view-switch');
}

function menu(page: Page) {
  return page.locator('main header.pgh [role="listbox"][aria-label="Views"]');
}

async function openMenu(page: Page): Promise<void> {
  // a <details>: after a server action's redirect it may still be open from before
  const wrap = page.locator('main header.pgh details.views-wrap');
  if ((await wrap.getAttribute('open')) === null) await opener(page).click();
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

function stageCells(page: Page) {
  return page.locator('main table[aria-label="Leads"] tbody tr td:nth-child(3)');
}

function headers(page: Page) {
  return page.locator('main table[aria-label="Leads"] thead th:not(.check)');
}

test('T-SHELL-175 · Views: save a view', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('admin');
  const page = await asUser(email);
  await open(page, '/crm');
  await filterStage(page, 'qualified');
  await expect(title(page)).toHaveText('All leads');
  await openNewView(page);
  await nameField(page).fill('Qualified this week');
  await saveButton(page).click();
  await expect(page).toHaveURL(/\/crm\?view=[0-9a-f-]{36}$/);
  const id = new URL(page.url()).searchParams.get('view') ?? '';
  await expect(title(page)).toHaveText('Qualified this week');
  await expect(stageCells(page)).toHaveText(['Qualified', 'Qualified']);
  await page.reload();
  await expect(title(page)).toHaveText('Qualified this week');
  await expect(stageCells(page)).toHaveText(['Qualified', 'Qualified']);
  const row = await db.one(`SELECT list_key, name, criteria, owner_id::text AS owner FROM workflow.saved_views WHERE id = $1`, [id]);
  // Plan deviation (exact value): the plan expects `{"stage":"qualified"}`. The filter's
  // Apply carries the list's sort into the address (`sort=value:desc`, the default),
  // and a view keeps every key in the address it names (`FILTER_KEYS` = stage, q, sort).
  expect(row).toEqual({ list_key: 'leads', name: 'Qualified this week', criteria: { stage: 'qualified', sort: 'value:desc' }, owner: await principalId(tenant, email) });
});

test('T-SHELL-176 · Views: switch between views', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { email } = await fresh('admin');
  const view = await makeView(api(email), 'Qualified this week', { stage: 'qualified' });
  const page = await asUser(email);
  await open(page, `/crm?view=${view.id}`);
  await openMenu(page);
  await menu(page).getByRole('option', { name: /^All leads/ }).click();
  await expect(page).toHaveURL(/\/crm$/);
  await openMenu(page);
  await expect(menu(page).getByRole('option', { name: /^All leads/ })).toHaveAttribute('aria-selected', 'true');
  await menu(page).getByRole('option', { name: /^Qualified this week/ }).click();
  await expect(page).toHaveURL(new RegExp(`/crm\\?view=${view.id}$`));
  await openMenu(page);
  await expect(menu(page).getByRole('option', { name: /^Qualified this week/ })).toHaveAttribute('aria-selected', 'true');
  await expect(menu(page).getByRole('option', { name: /^All leads/ })).toHaveAttribute('aria-selected', 'false');
});

test('T-SHELL-177 · Views: star, then unstar', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('admin');
  const view = await makeView(api(email), 'Qualified this week', { stage: 'qualified' });
  const page = await asUser(email);
  await open(page, '/crm');
  await openMenu(page);
  await menu(page).getByRole('button', { name: 'Star Qualified this week' }).click();
  await expect(page.getByRole('button', { name: 'Unstar Qualified this week' })).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await openMenu(page);
  const unstar = menu(page).getByRole('button', { name: 'Unstar Qualified this week' });
  await expect(unstar).toHaveAttribute('aria-pressed', 'true');
  expect((await preferencesOf(tenant, email))?.['starredViews']).toEqual([view.id]);
  await unstar.click();
  await expect(page.getByRole('button', { name: 'Star Qualified this week' })).toHaveAttribute('aria-pressed', 'false');
  await page.reload();
  await openMenu(page);
  await expect(menu(page).getByRole('button', { name: 'Star Qualified this week' })).toHaveAttribute('aria-pressed', 'false');
  expect((await preferencesOf(tenant, email))?.['starredViews']).toEqual([]);
});

test('T-SHELL-178 · Views: remove a view', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { email } = await fresh('admin');
  const view = await makeView(api(email), 'Qualified this week', { stage: 'qualified' });
  const page = await asUser(email);
  await open(page, `/crm?view=${view.id}`);
  await openMenu(page);
  await menu(page).getByRole('button', { name: 'Remove the view Qualified this week' }).click();
  await expect(page).toHaveURL(/\/crm$/);
  await openMenu(page);
  await expect(menu(page).getByRole('option', { name: /^Qualified this week/ })).toHaveCount(0);
  await page.reload();
  await openMenu(page);
  await expect(menu(page).getByRole('option', { name: /^Qualified this week/ })).toHaveCount(0);
  expect(await db.maybe(`SELECT id FROM workflow.saved_views WHERE id = $1`, [view.id])).toBeUndefined();
});

test('T-SHELL-179 · Views: a view for the whole firm', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('admin');
  const page = await asUser(email);
  await open(page, '/crm');
  await filterStage(page, 'negotiation');
  await openNewView(page);
  await nameField(page).fill('Negotiating');
  await menu(page).getByRole('checkbox', { name: 'For the whole firm' }).check();
  await saveButton(page).click();
  await expect(page).toHaveURL(/\/crm\?view=[0-9a-f-]{36}$/);
  const id = new URL(page.url()).searchParams.get('view') ?? '';
  await openMenu(page);
  const firm = menu(page).getByRole('group', { name: 'The firm’s views' });
  await expect(firm.getByRole('option', { name: /^Negotiating/ })).toHaveCount(1);
  const row = await db.one(`SELECT owner_id FROM workflow.saved_views WHERE id = $1`, [id]);
  expect(row['owner_id']).toBeNull();
  const sales = await asUser(userOf(tenant, 'sales'));
  await open(sales, '/crm');
  await openMenu(sales);
  const salesFirm = menu(sales).getByRole('group', { name: 'The firm’s views' });
  await expect(salesFirm.getByRole('option', { name: /^Negotiating/ })).toHaveCount(1);
  await expect(salesFirm.getByRole('button', { name: 'Remove the view Negotiating' })).toHaveCount(0);
});

test('T-SHELL-180 · Views: the firm checkbox is not offered without `manage_settings`', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('proc');
  await makeView(api(userOf(tenant, 'admin')), 'Negotiating', { stage: 'negotiation' }, true);
  const page = await asUser(email);
  await open(page, '/crm');
  await openNewView(page);
  await expect(menu(page).getByRole('checkbox', { name: 'For the whole firm' })).toHaveCount(0);
  const firm = menu(page).getByRole('group', { name: 'The firm’s views' });
  await expect(firm.getByRole('option', { name: /^Negotiating/ })).toHaveCount(1);
  await expect(firm.getByRole('button', { name: /^Remove the view/ })).toHaveCount(0);
});

test('T-SHELL-181 · Views: a view\'s columns are never applied', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { email } = await fresh('admin');
  const page = await asUser(email);
  await open(page, '/crm');
  const columns = page.locator('main details.colwrap');
  await columns.locator('summary').click();
  await columns.getByLabel('Owner').uncheck();
  await columns.getByRole('button', { name: 'Apply' }).click();
  await expect(headers(page)).not.toContainText(['Owner']);
  await openNewView(page);
  await nameField(page).fill('No owner column');
  await saveButton(page).click();
  await expect(page).toHaveURL(/\/crm\?view=[0-9a-f-]{36}$/);
  const id = new URL(page.url()).searchParams.get('view') ?? '';
  const stored = await db.one(`SELECT columns FROM workflow.saved_views WHERE id = $1`, [id]);
  // Value is an identity column (always shown, its box disabled), so it is not sent
  expect(stored['columns']).toEqual(['stage', 'next']);
  // Columns › Back to the default, then open the view
  await open(page, '/crm');
  await page.locator('main details.colwrap summary').click();
  await page.locator('main details.colwrap').getByRole('button', { name: 'Back to the default columns' }).click();
  await expect(headers(page)).toContainText(['Owner']);
  await open(page, `/crm?view=${id}`);
  await expect(title(page)).toHaveText('No owner column');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-10', {
    symptom: async () => {
      await expect(headers(page)).toContainText(['Owner']);
    },
    fixed: async () => {
      await expect(headers(page)).not.toContainText(['Owner']);
    },
  });
});

test('T-SHELL-182 · Views: under a view, the chip\'s × and "Clear all" do nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { email } = await fresh('admin');
  const view = await makeView(api(email), 'Qualified this week', { stage: 'qualified' });
  const page = await asUser(email);
  await open(page, `/crm?view=${view.id}`);
  const chip = page.locator('main .chips');
  await expect(chip.locator('.tag')).toHaveText(['StageQualified']);
  const x = chip.getByRole('link', { name: 'Remove the filter Stage: Qualified' });
  const clearAll = chip.getByRole('link', { name: 'Clear all' });
  const xHref = await x.getAttribute('href');
  const clearHref = await clearAll.getAttribute('href');
  await x.click();
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-11', {
    symptom: async () => {
      expect(xHref).toBe(`/crm?view=${view.id}`);
      expect(clearHref).toBe(`/crm?view=${view.id}`);
      await expect(page).toHaveURL(new RegExp(`/crm\\?view=${view.id}$`));
      await expect(page.locator('main .chips .chips-l')).toHaveText('Filtered by');
      await expect(page.locator('main .chips .tag')).toHaveText(['StageQualified']);
      await expect(stageCells(page)).toHaveText(['Qualified', 'Qualified']);
      await page.locator('main .chips').getByRole('link', { name: 'Clear all' }).click();
      await expect(page.locator('main .chips .tag')).toHaveText(['StageQualified']);
      await expect(stageCells(page)).toHaveText(['Qualified', 'Qualified']);
    },
    fixed: async () => {
      await expect(page.locator('main .chips')).toHaveCount(0);
      await expect(stageCells(page)).toHaveCount(4);
    },
  });
});

test('T-SHELL-183 · E1 view: the name left empty', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('admin');
  const before = await viewCount(tenant);
  const page = await asUser(email);
  await open(page, '/crm');
  await openNewView(page);
  // plainly: the browser blocks the first submit (`required`)
  await saveButton(page).click();
  expect(await nameField(page).evaluate((el) => (el as HTMLInputElement).validity.valueMissing)).toBe(true);
  await expect(page).toHaveURL(/\/crm$/);
  expect(await viewCount(tenant)).toBe(before);
  // then without `required` — once React owns the input, or hydration would put it back
  await elementHydrated(nameField(page));
  await nameField(page).evaluate((el) => el.removeAttribute('required'));
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await saveButton(page).click();
  await answered;
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-10', {
    symptom: async () => {
      await expect(page).toHaveURL(/\/crm$/);
      await expect(page.locator('main [role="alert"]')).toHaveCount(0);
      await expect(page.getByText(/name/i).filter({ hasText: /needs|give|required|missing/i })).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.getByText(/name/i).filter({ hasText: /needs|give|required|missing/i }).first()).toBeVisible();
    },
  });
  expect(await viewCount(tenant)).toBe(before);
});

test('T-SHELL-184 · E3 view: an 80-character name, and an 81-character one', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('admin');
  const base = 'Qualified leads in Whitefield, Marathahalli and Sarjapur for this quarter';
  const typed81 = `${base}${'x'.repeat(81 - base.length)}`;
  expect(typed81).toHaveLength(81);
  const page = await asUser(email);
  await open(page, '/crm');
  await openNewView(page);
  await nameField(page).pressSequentially(typed81);
  await expect(nameField(page)).toHaveValue(typed81.slice(0, 80));
  await saveButton(page).click();
  await expect(page).toHaveURL(/\/crm\?view=[0-9a-f-]{36}$/);
  const id = new URL(page.url()).searchParams.get('view') ?? '';
  const row = await db.one(`SELECT name FROM workflow.saved_views WHERE id = $1`, [id]);
  expect(row['name']).toBe(typed81.slice(0, 80));
  await page.reload();
  await expect(title(page)).toHaveText(typed81.slice(0, 80));
  const before = await viewCount(tenant);
  const res = await api(email).post('/api/v1/shell/views', { listKey: 'leads', name: `${typed81.slice(0, 80)}y`, shared: false, criteria: {}, columns: null });
  expect(res.status).toBe(400);
  expect(await viewCount(tenant)).toBe(before);
});

test('T-SHELL-187 · E8 view: a refused save wipes the name and says nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('proc');
  const before = await viewCount(tenant);
  const page = await asUser(email);
  await open(page, '/crm');
  await openNewView(page);
  // inject only once React owns the form, or hydration drops the injected input (rule 16)
  await elementHydrated(menu(page).locator('form.views-form'));
  await menu(page)
    .locator('form.views-form')
    .evaluate((form) => {
      const input = document.createElement('input');
      input.type = 'hidden';
      input.name = 'shared';
      input.value = 'on';
      form.appendChild(input);
    });
  await nameField(page).fill('Waiting on me');
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await saveButton(page).click();
  await answered;
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-10', {
    symptom: async () => {
      await expect(page).toHaveURL(/\/crm$/);
      await expect(page.locator('main [role="alert"]')).toHaveCount(0);
      await openNewView(page);
      await expect(nameField(page)).toHaveValue('');
    },
    fixed: async () => {
      await expect(page.locator('main [role="alert"]').first()).toBeVisible();
      await expect(nameField(page)).toHaveValue('Waiting on me');
    },
  });
  expect(await viewCount(tenant)).toBe(before);
  expect(await db.maybe(`SELECT id FROM workflow.saved_views WHERE tenant_id = $1 AND name = 'Waiting on me'`, [tenant.id])).toBeUndefined();
});

test('T-SHELL-188 · E7 view: a double click on "Save the view"', { tag: ['@bug'] }, async ({ asUser }) => {
  // S-01 refuted: a view's name is unique per person and list, so the second save the
  // double click sends is refused and one view is stored (asserted plainly). That two
  // saves are sent at all is CF-RG-12's missing pending state, guarded through bug().
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('admin');
  const page = await asUser(email);
  await open(page, '/crm');
  await openNewView(page);
  await nameField(page).fill('Site visits due');
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.headers()['next-action'] !== undefined) posts.push(r.url());
  });
  await saveButton(page).dblclick();
  await expect(page).toHaveURL(/\/crm\?view=[0-9a-f-]{36}$/);
  // every save the double click queued has been sent and answered
  await page.waitForLoadState('networkidle');
  const saves = posts.length;
  const id = new URL(page.url()).searchParams.get('view') ?? '';
  const rows = await db.many(`SELECT id::text AS id FROM workflow.saved_views WHERE tenant_id = $1 AND name = 'Site visits due'`, [tenant.id]);
  expect(rows).toEqual([{ id }]);
  await page.reload();
  await expect(title(page)).toHaveText('Site visits due');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-12', {
    // no pending state on the form: the second click queues a second save
    symptom: async () => {
      expect(saves).toBe(2);
    },
    fixed: async () => {
      expect(saves).toBe(1);
    },
  });
});
