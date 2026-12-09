import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import {
  PROVISION,
  emptyState,
  listTable,
  newProjectForm,
  open,
  ownTenantOnce,
  pagerCount,
  project,
  searchBox,
  userOf,
  type ProjectList,
} from './_helpers';

/**
 * The Projects list with nothing on it (L1), and the New project form opened
 * from its two buttons.
 *
 * Own tenant (plan `rg-proj-empty`): "No projects yet" needs a tenant with
 * no project at all, so nothing in this tenant ever creates one. Its tests
 * share one worker and one provisioning.
 */

test.describe.configure({ mode: 'default' });

const own = ownTenantOnce('empty', ['admin', 'manager'], async () => null);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await own();
});

test('T-PROJ-008 · L1 a tenant with no projects', async ({ asUser }) => {
  const { tenant } = await own();
  const admin = userOf(tenant, 'admin');
  const list = expectStatus(await api(admin).get<ProjectList>('/api/v1/projects'), 200, 'list projects');
  expect(list.count).toBe(0);
  const page = await asUser(admin);
  await open(page, '/projects');
  await expect(emptyState(page).locator('b.es-h')).toHaveText('No projects yet');
  await expect(emptyState(page).locator('p').first()).toHaveText(
    'Create one to start recording a BOQ, orders and site activity against it — or hand a won lead over from Sales.',
  );
  await expect(emptyState(page).getByRole('link', { name: 'New project' })).toHaveCount(1);
  // no toolbar and no pager on an empty list
  await expect(searchBox(page)).toHaveCount(0);
  await expect(page.locator('main a.tb-export')).toHaveCount(0);
  await expect(pagerCount(page)).toHaveCount(0);
  await expect(listTable(page)).toHaveCount(0);
  // a login that reaches only its own projects is not told the firm has none (ADR-0018)
  const manager = await asUser(userOf(tenant, 'manager'));
  await open(manager, '/projects');
  await expect(emptyState(manager).locator('b.es-h')).toHaveText('You are on no project yet');
  await expect(emptyState(manager).locator('p').first()).toHaveText('Your role reaches only the projects you are on. An administrator puts you on one from its Team page.');
});

/** The New project section, as T-PROJ-018 expects it. */
async function expectNewProjectForm(page: Page): Promise<void> {
  await expect(page).toHaveURL(/\/projects\?new=1#new-project$/);
  await expect(page.locator('main section').filter({ has: page.locator('#new-project') }).locator('h2')).toHaveText('New project');
  const form = newProjectForm(page);
  await expect(form.locator('label')).toHaveText(['Code', 'Project name', 'Client', 'Contract value (optional)']);
  for (const name of ['code', 'name', 'clientName']) await expect(form.locator(`[name="${name}"]`), name).toHaveAttribute('required', '');
  await expect(form.locator('[name="originalValue"]')).not.toHaveAttribute('required', '');
  await expect(form.getByRole('button', { name: 'Create project' })).toBeVisible();
}

test('T-PROJ-018 · New project opens the form, from the header and from the empty state', async ({ asUser, as, tenant, testId }) => {
  // the empty state's button, in the empty tenant
  const { tenant: empty } = await own();
  const first = await asUser(userOf(empty, 'manager'));
  await open(first, '/projects');
  await emptyState(first).getByRole('link', { name: 'New project' }).click();
  await expectNewProjectForm(first);

  // the header's button, on a list that is not empty: the pooled tenant, holding at least this test's project
  // (plan fixture `rg-proj-create`)
  await project(tenant, testId);
  const second = await as('manager');
  await open(second, '/projects');
  await expect(listTable(second)).toBeVisible();
  await second.locator('main header.pgh .pgh-a').getByRole('link', { name: 'New project' }).click();
  await expectNewProjectForm(second);
});
