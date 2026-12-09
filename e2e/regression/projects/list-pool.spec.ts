import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { captureDownload, csvRecords } from '../support/files';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import {
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  emptyState,
  listRow,
  listedCodes,
  open,
  project,
  switcherDialog,
  tab,
  topBar,
  uniqueName,
  userOf,
} from './_helpers';

/**
 * Projects-list rows that need no tenant of their own: the API down (L7),
 * quick-create's "New variation", and CF-RG-21 and CF-RG-22 (were suspects
 * S-39 and S-40: the export and the search; a saved view and the All tab). Pooled tenant: each row reads only
 * the projects it created, found by a search that only they match.
 */

test('T-PROJ-009 · E5/L7 the list with the API down', async ({ asUser, tenant }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto('/projects');
  const empty = emptyState(page);
  await expect(empty.locator('b.es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(empty.locator('p').first()).toContainText(UNREACHABLE_BODY);
  await expect(page.getByText('No projects yet')).toHaveCount(0);
});

test('T-PROJ-039 · Quick-create "New variation" outside a project lands on not-found', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('admin');
  await open(page, '/projects');
  await topBar(page).getByRole('button', { name: 'New · C' }).click();
  const menu = topBar(page).getByRole('menu', { name: 'New' });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem').filter({ has: page.locator('.menu-c > span', { hasText: /^New variation$/ }) }).click();
  await expectNotThrottled(page);
  await bug('CF-CRM-13', {
    symptom: async () => {
      await expect(page).toHaveURL(/\/projects\/change-orders\?new=1$/);
      await expect(page.locator('main .empty b.es-h')).toHaveText('This project could not be found');
    },
    fixed: async () => {
      await expect(page).not.toHaveURL(/\/projects\/change-orders\?new=1$/);
      await expect(page.locator('main .empty b.es-h').filter({ hasText: 'could not be found' })).toHaveCount(0);
      // the plan's fixed state: a project chooser, or the variation form
      await expect(switcherDialog(page).or(page.locator('#raise form'))).toBeVisible();
    },
  });
});

test('T-PROJ-092 · The Projects export keeps the search', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const anu = await project(tenant, testId, 'in_progress', { label: 'anu', name: uniqueName('Anuvanshik Labs', testId), clientName: 'Anuvanshik Labs Private Limited' });
  const jal = await project(tenant, testId, 'in_progress', { label: 'jal', name: uniqueName('Jalatarang Foods', testId), clientName: 'Jalatarang Foods Private Limited' });
  const page = await as('admin');
  await open(page, `/projects?q=${encodeURIComponent(anu.name)}`);
  expect(await listedCodes(page)).toEqual([anu.code]);
  const file = await captureDownload(page, () => page.locator('main a.tb-export').click());
  const codes = csvRecords(file.bytes.toString('utf8')).records.map((r) => r['Code']);
  const inTenant = Number(await db.value(`SELECT count(*)::int FROM projects.projects WHERE tenant_id = $1`, [tenant.id]));
  await expectNotThrottled(page);
  await bug('CF-RG-21', {
    symptom: async () => {
      // every project in the tab (All): the searched one, the one the search excludes, and the rest of the
      // pool — the count is read after the export, and other workers may create projects meanwhile
      expect(codes).toContain(anu.code);
      expect(codes).toContain(jal.code);
      expect(codes.length).toBeGreaterThan(1);
      expect(codes.length).toBeLessThanOrEqual(inTenant);
    },
    fixed: async () => {
      expect(codes).toEqual([anu.code]);
    },
  });
});

test('T-PROJ-093 · Under a saved view, "All" clears the view\'s state filter', { tag: ['@bug'] }, async ({ as, apiAs, tenant, testId }) => {
  const won = await project(tenant, testId, 'won', { label: 'won' });
  const lead = await project(tenant, testId, 'lead', { label: 'lead' });
  const view = expectStatus(
    await apiAs('admin').post<{ id: string }>('/api/v1/shell/views', { listKey: 'projects', name: uniqueName('Won only', testId), shared: false, criteria: { state: 'won' }, columns: null }),
    201,
    'save the view',
  );
  const page = await as('admin');
  await open(page, `/projects?view=${view.id}`);
  await expect(tab(page, 'Won')).toHaveAttribute('aria-current', 'page');
  await expect(listRow(page, won.code)).toHaveCount(1);
  // under a view that sets a state, All says so in the address, which is what clears the view's state (CF-RG-22)
  await expect(tab(page, 'All')).toHaveAttribute('href', `/projects?view=${view.id}&state=all`);
  await tab(page, 'All').click();
  await expectNotThrottled(page);
  await bug('CF-RG-22', {
    symptom: async () => {
      // the link kept `?view=`, so the view's Won filter is applied again and All is not current
      await expect(page).toHaveURL(new RegExp(`/projects\\?view=${view.id}$`));
      await expect(tab(page, 'Won')).toHaveAttribute('aria-current', 'page');
      await expect(tab(page, 'All')).not.toHaveAttribute('aria-current', 'page');
      await expect(listRow(page, lead.code)).toHaveCount(0);
      await expect(listRow(page, won.code)).toHaveCount(1);
    },
    fixed: async () => {
      // every project: the lead one this test created a moment ago is on the first page (newest first)
      await expect(tab(page, 'All')).toHaveAttribute('aria-current', 'page');
      await expect(listRow(page, lead.code)).toHaveCount(1);
      await expect(listRow(page, won.code)).toHaveCount(1);
    },
  });
});
