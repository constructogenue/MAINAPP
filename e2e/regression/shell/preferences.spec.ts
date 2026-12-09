import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  PROVISION,
  accountButton,
  accountMenu,
  h1,
  makeProject,
  navLink,
  navSection,
  open,
  ownTenantOnce,
  preferencesOf,
  resetPreferences,
  searchBox,
  sectionButton,
  uniqueName,
  userOf,
  type ProjectRef,
} from './_helpers';

/**
 * Your preferences (`/preferences`) and everything the frame keeps per
 * person: the single-key shortcut switch, the sidebar's folds and collapse,
 * the chosen columns, starred views and the last project.
 *
 * Plan deviation (fixture): the plan runs these on the pool's own logins.
 * Turning shortcuts off or collapsing the sidebar for the pool's administrator
 * would break every other spec using that login at the same moment, so these
 * rows run in a tenant of their own, in order on one worker, and each row
 * first puts its login's preferences back to the defaults.
 */

test.describe.configure({ mode: 'default' });

const prefs = ownTenantOnce<{ project: ProjectRef }>('prefs', ['admin', 'proc'], async (tenant: Tenant) => {
  const admin = api(userOf(tenant, 'admin'));
  const project = await makeProject(admin, {
    code: 'SJP-01',
    name: 'Sarjapur Road office fit-out',
    clientName: 'Mantri Developers Private Limited',
  });
  // a lead, so /crm draws its list (and its Columns control) rather than the empty state
  expectStatus(
    await admin.post('/api/v1/projects/leads', { clientName: 'Bagmane Tech Park cafeteria', stage: 'qualified', estimatedValue: '950000000', probabilityPct: 25 }),
    201,
    'create a lead',
  );
  return { project };
});

/** This row's login, with its preferences at the defaults. */
async function fresh(role: 'admin' | 'proc'): Promise<{ tenant: Tenant; email: string; project: ProjectRef }> {
  const { tenant, data } = await prefs();
  const email = userOf(tenant, role);
  await resetPreferences(api(email));
  return { tenant, email, project: data.project };
}

/** Wait for the server action a sidebar control fires (a POST to the page's own path). */
function actionAnswered(page: Page) {
  return page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
}

function keyboardSwitch(page: Page) {
  return page.locator('main input[name="on"][role="switch"]');
}

async function saveShortcuts(page: Page, on: boolean): Promise<void> {
  await open(page, '/preferences');
  await keyboardSwitch(page).setChecked(on);
  await page.locator('main').getByRole('button', { name: 'Save' }).click();
  await expect(page).toHaveURL(/\/preferences\?saved=keyboard$/);
}

function kbdRow(page: Page, key: string) {
  return page.locator('main table.kbd-table tbody tr').filter({ has: page.locator('kbd', { hasText: new RegExp(`^${key.replace(/[?/]/g, '\\$&')}$`) }) });
}

function kept(page: Page, term: string) {
  return page.locator('main dl.kv dt', { hasText: new RegExp(`^${term}$`) }).locator('xpath=following-sibling::dd[1]');
}

test('T-SHELL-013 · Your preferences renders for any login', async ({ as }) => {
  const page = await as('zero');
  await open(page, '/preferences');
  await expect(h1(page)).toHaveText('Your preferences');
  await expect(page.locator('main section.card h2.ct')).toHaveText(['Keyboard', 'What is kept about you']);
});

test('T-SHELL-167 · Preferences: turn single-key shortcuts off', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('admin');
  const page = await asUser(email);
  await saveShortcuts(page, false);
  await expect(page.getByText('Saved — it applies everywhere from now.')).toBeVisible();
  await expect(kbdRow(page, '/').locator('td').nth(2)).toHaveText('Off — types itself');
  await expect(kbdRow(page, '?').locator('td').nth(2)).toHaveText('Off — types itself');
  // the placeholder no longer offers "( / )"; on this page the search is scoped to it
  await expect(searchBox(page)).toHaveAttribute('placeholder', 'Search in Your preferences');
  await page.reload();
  await expect(kbdRow(page, '/').locator('td').nth(2)).toHaveText('Off — types itself');
  await expect(keyboardSwitch(page)).not.toBeChecked();
  expect((await preferencesOf(tenant, email))?.['singleKeyShortcuts']).toBe(false);
});

test('T-SHELL-168 · Shortcuts off: `/` and `?` type themselves', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { email } = await fresh('admin');
  expectStatus(await api(email).patch('/api/v1/shell/preferences', { singleKeyShortcuts: false }), 200, 'shortcuts off');
  const page = await asUser(email);
  await open(page, '/');
  await expect(page.locator('.app')).toHaveAttribute('data-shortcuts', 'off');
  await page.locator('main#content').click({ position: { x: 5, y: 5 } });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('/');
  await expect(searchBox(page)).not.toBeFocused();
  await page.keyboard.press('?');
  await expect(page.locator('dialog.help')).not.toHaveAttribute('open', /.*/);
});

test('T-SHELL-169 · Preferences: turn them back on', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('admin');
  expectStatus(await api(email).patch('/api/v1/shell/preferences', { singleKeyShortcuts: false }), 200, 'shortcuts off');
  const page = await asUser(email);
  await saveShortcuts(page, true);
  await expect(kbdRow(page, '/').locator('td').nth(2)).toHaveText('On');
  await expect(kbdRow(page, '?').locator('td').nth(2)).toHaveText('On');
  await page.reload();
  await expect(kbdRow(page, '/').locator('td').nth(2)).toHaveText('On');
  expect((await preferencesOf(tenant, email))?.['singleKeyShortcuts']).toBe(true);
  await open(page, '/');
  await page.locator('main#content').click({ position: { x: 5, y: 5 } });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('/');
  await expect(searchBox(page)).toBeFocused();
});

test('T-SHELL-170 · E7 preferences: a double click saves once', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('admin');
  const before = await db.one(
    `SELECT pp.updated_at FROM workflow.person_preferences pp JOIN identity.principals p ON p.id = pp.principal_id WHERE pp.tenant_id = $1 AND p.email = $2`,
    [tenant.id, email],
  );
  const page = await asUser(email);
  await open(page, '/preferences');
  await keyboardSwitch(page).setChecked(false);
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.headers()['next-action'] !== undefined) posts.push(r.url());
  });
  await page.locator('main').getByRole('button', { name: 'Save' }).dblclick();
  await expect(page).toHaveURL(/\/preferences\?saved=keyboard$/);
  // every save the double click queued has been sent and answered
  await page.waitForLoadState('networkidle');
  await expect(page.getByText('Saved — it applies everywhere from now.')).toHaveCount(1);
  const rows = await db.many(
    `SELECT pp.updated_at FROM workflow.person_preferences pp JOIN identity.principals p ON p.id = pp.principal_id WHERE pp.tenant_id = $1 AND p.email = $2`,
    [tenant.id, email],
  );
  expect(rows).toHaveLength(1);
  expect((rows[0]?.['updated_at'] as Date).getTime()).toBeGreaterThan((before['updated_at'] as Date).getTime());
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-12', {
    // the form has no pending state: the second click queues a second save after the first redirects
    symptom: async () => {
      expect(posts).toHaveLength(2);
    },
    fixed: async () => {
      expect(posts).toHaveLength(1);
    },
  });
});

test('T-SHELL-079 · With shortcuts off, the keyboard list cannot be reached', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { email } = await fresh('admin');
  const page = await asUser(email);
  await saveShortcuts(page, false);
  await open(page, '/');
  await page.locator('main#content').click({ position: { x: 5, y: 5 } });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press('?');
  // plainly: no dialog opens on "?"
  await expect(page.locator('dialog.help')).not.toHaveAttribute('open', /.*/);
  // the list itself says where it is
  await expect(page.locator('dialog.help dd').nth(1)).toHaveText('This list — off for you; it is in the account menu');
  await accountButton(page).click();
  const menu = accountMenu(page);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-CRM-15', {
    symptom: async () => {
      await expect(menu.getByRole('menuitem')).toHaveCount(1);
      await expect(menu.getByRole('menuitem')).toContainText('Your preferences');
      await expect(menu.getByRole('group', { name: 'Theme' })).toBeVisible();
      await expect(menu.getByRole('button', { name: 'Sign out' })).toBeVisible();
      await expect(menu.getByText(/keyboard|shortcut/i)).toHaveCount(1); // only the Preferences item's hint
    },
    fixed: async () => {
      await menu.getByRole('menuitem', { name: /keyboard|shortcut/i }).filter({ hasNotText: 'Your preferences' }).click();
      await expect(page.locator('dialog.help')).toHaveAttribute('open', '');
    },
  });
});

test('T-SHELL-089 · Folding a section is remembered on the server', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('proc');
  const page = await asUser(email);
  await open(page, '/');
  const money = () => sectionButton(page, 'Money');
  await expect(money()).toHaveAttribute('aria-expanded', 'false');
  let saved = actionAnswered(page);
  await money().click();
  await saved;
  await page.reload();
  await expect(money()).toHaveAttribute('aria-expanded', 'true');
  const open1 = (await preferencesOf(tenant, email))?.['sidebar'] as { open: string[] } | undefined;
  expect(open1?.open).toContain('money');
  saved = actionAnswered(page);
  await money().click();
  await saved;
  await page.reload();
  await expect(money()).toHaveAttribute('aria-expanded', 'false');
  const open2 = (await preferencesOf(tenant, email))?.['sidebar'] as { open: string[] } | undefined;
  expect(open2?.open).not.toContain('money');
});

test('T-SHELL-090 · The section holding the current page opens itself', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { email } = await fresh('proc');
  const page = await asUser(email);
  await open(page, '/');
  const buying = sectionButton(page, 'Procurement');
  let saved = actionAnswered(page);
  await buying.click();
  await saved;
  saved = actionAnswered(page);
  await buying.click();
  await saved;
  await expect(buying).toHaveAttribute('aria-expanded', 'false');
  await open(page, '/vendors');
  await expect(sectionButton(page, 'Procurement')).toHaveAttribute('aria-expanded', 'true');
  await expect(navSection(page, 'Procurement').locator('a[aria-current="page"] .nav-t')).toHaveText('Vendors');
});

test('T-SHELL-095 · Collapsing the sidebar is remembered on the server', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('admin');
  const page = await asUser(email);
  await open(page, '/');
  let saved = actionAnswered(page);
  await page.getByRole('button', { name: 'Collapse the sidebar to its icons' }).click();
  await saved;
  await page.reload();
  await expect(page.locator('aside.side')).toHaveClass(/\brail\b/);
  const expand = page.getByRole('button', { name: 'Expand the sidebar' });
  await expect(expand).toHaveText('Expand');
  expect(((await preferencesOf(tenant, email))?.['sidebar'] as { collapsed: boolean }).collapsed).toBe(true);
  saved = actionAnswered(page);
  await expand.click();
  await saved;
  await expect(page.locator('aside.side')).not.toHaveClass(/\brail\b/);
  await page.reload();
  await expect(page.locator('aside.side')).not.toHaveClass(/\brail\b/);
  expect(((await preferencesOf(tenant, email))?.['sidebar'] as { collapsed: boolean }).collapsed).toBe(false);
});

test('T-SHELL-172 · Preferences reflect the sidebar', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { email } = await fresh('admin');
  const page = await asUser(email);
  await open(page, '/');
  const saved = actionAnswered(page);
  await page.getByRole('button', { name: 'Collapse the sidebar to its icons' }).click();
  await saved;
  await open(page, '/preferences');
  await expect(kept(page, 'The sidebar')).toHaveText('Collapsed to its icons; no section left open. Changed from the sidebar itself.');
});

test('T-SHELL-173 · Preferences reflect the chosen columns', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email } = await fresh('admin');
  const page = await asUser(email);
  await open(page, '/crm');
  const columns = page.locator('main details.colwrap');
  await columns.locator('summary').click();
  await columns.getByLabel('Owner').uncheck();
  const saved = actionAnswered(page);
  await columns.getByRole('button', { name: 'Apply' }).click();
  await saved;
  await open(page, '/preferences');
  // Lead and Value are identity columns (always shown, their boxes disabled), so the
  // choice holds the two optional columns left ticked
  await expect(kept(page, 'Columns you chose')).toHaveText('leads: stage, next');
  const cols = (await preferencesOf(tenant, email))?.['columns'] as Record<string, string[]>;
  expect(cols['leads']).toEqual(['stage', 'next']);
});

test('T-SHELL-174 · Preferences reflect starred views', async ({ asUser, testId }) => {
  test.setTimeout(PROVISION);
  const { email } = await fresh('admin');
  const name = uniqueName('Hot leads', testId);
  const view = expectStatus(
    await api(email).post<{ id: string }>('/api/v1/shell/views', { listKey: 'leads', name, shared: false, criteria: { stage: 'negotiation' }, columns: null }),
    201,
    'save a view',
  );
  const page = await asUser(email);
  await open(page, '/crm');
  await page.locator('main summary.view-switch').click();
  const saved = actionAnswered(page);
  await page.getByRole('button', { name: `Star ${name}` }).click();
  await saved;
  await open(page, '/preferences');
  await expect(kept(page, 'Starred views')).toHaveText('1 starred');
  expectStatus(await api(email).del(`/api/v1/shell/views/${view.id}`), 200, 'remove the view');
});

test('T-SHELL-190 · "Last project opened" never changes', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, email, project } = await fresh('admin');
  const page = await asUser(email);
  await open(page, `/projects/${project.id}`);
  await expect(navLink(page, 'Overview')).toBeVisible();
  await open(page, '/preferences');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-10', {
    // nothing calls `rememberProject` (`actions/preferences.ts`), so the project is never kept
    symptom: async () => {
      await expect(kept(page, 'Last project opened')).toHaveText('None yet');
      expect((await preferencesOf(tenant, email))?.['lastProjectId'] ?? null).toBeNull();
    },
    fixed: async () => {
      await expect(kept(page, 'Last project opened')).toHaveText(`${project.code} · ${project.name}`);
      expect((await preferencesOf(tenant, email))?.['lastProjectId']).toBe(project.id);
    },
  });
});
