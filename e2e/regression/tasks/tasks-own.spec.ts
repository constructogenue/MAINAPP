import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { uniqueName } from '../support/ids';
import { freshTenant } from '../support/tenants';
import {
  ERROR_PAGE,
  PROVISION,
  TASKS,
  addDays,
  drawer,
  field,
  localPart,
  openTask,
  ownTenantOnce,
  principalId,
  raiseTask,
  serverToday,
  shortDate,
  stat,
  taskCount,
  taskItem,
  userOf,
  type TaskList,
} from './_helpers';

/**
 * T-TASK rows that need a tenant of their own (plan §3): an empty one, one
 * holding 55 tasks for the pager, the two that complete a task (CF-NEW-01
 * takes `/tasks` down for the whole tenant), and the two whose stat figures are
 * tenant-wide exact counts that a shared, parallel pool cannot hold still.
 */

test('T-TASK-001 · Tasks renders with open tasks', async ({ asUser }, testInfo) => {
  // Own tenant (the plan now reads `own` for this row): "3 open · 1 due today · across 3 people" is a
  // tenant-wide figure, which the pooled tenant's parallel writers cannot hold at 3.
  const tenant = await freshTenant(testInfo, ['admin', 'site', 'engineer', 'manager']);
  const admin = api(userOf(tenant, 'admin'));
  const today = await serverToday();
  const testId = 'T-TASK-001';
  await raiseTask(admin, { title: uniqueName('Book the recce for Koramangala', testId), assignedTo: await principalId(tenant, userOf(tenant, 'site')), dueDate: today });
  await raiseTask(admin, { title: uniqueName('Send the revised BOQ', testId), assignedTo: await principalId(tenant, userOf(tenant, 'engineer')), dueDate: addDays(today, -2) });
  await raiseTask(admin, { title: uniqueName('Shortlist the laminate vendors', testId), assignedTo: await principalId(tenant, userOf(tenant, 'manager')) });

  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/tasks');
  await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
  await expect(page.locator('header.pgh p.ps')).toHaveText('3 open · 1 due today · across 3 people');
  await expect(stat(page, 'Due today').locator('.v')).toHaveText('1');
  await expect(stat(page, 'Due today').locator('.n')).toHaveText(localPart(userOf(tenant, 'site')));
  await expect(stat(page, 'Open, all people').locator('.v')).toHaveText('3');
  await expect(stat(page, 'Overdue').locator('.v')).toHaveText('1');
  await expect(stat(page, 'Overdue').locator('.n')).toHaveText('1 person');
  const section = page.locator('section.card').filter({ has: page.getByRole('heading', { name: /^All tasks/ }) });
  await expect(section.locator('h2 .sub')).toHaveText('3 tasks');
  await expect(page.locator('header.pgh').getByRole('button', { name: 'New task' })).toBeVisible();

  const res = await admin.get<TaskList>(TASKS);
  expect(res.status).toBe(200);
  expect(res.body.summary.open).toBe(3);
});

test('T-TASK-042 · Stats: the Overdue note counts people, not tasks', async ({ asUser }, testInfo) => {
  // Own tenant (the plan now reads `own` for this row), for the same reason as T-TASK-001.
  const tenant = await freshTenant(testInfo, ['admin', 'engineer', 'site']);
  const admin = api(userOf(tenant, 'admin'));
  const today = await serverToday();
  const testId = 'T-TASK-042';
  const engineer = await principalId(tenant, userOf(tenant, 'engineer'));
  const site = await principalId(tenant, userOf(tenant, 'site'));
  await raiseTask(admin, { title: uniqueName('Close the fire-stopping snags', testId), assignedTo: engineer, dueDate: addDays(today, -2) });
  await raiseTask(admin, { title: uniqueName('Submit the as-built drawings', testId), assignedTo: engineer, dueDate: addDays(today, -2) });
  await raiseTask(admin, { title: uniqueName('Return the borrowed ladders', testId), assignedTo: site, dueDate: addDays(today, -2) });
  // one due today, so the Due today note has an assignee to name
  await raiseTask(admin, { title: uniqueName('Receive the glass partitions', testId), assignedTo: site, dueDate: today });

  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/tasks');
  await expect(stat(page, 'Overdue').locator('.v')).toHaveText('3');
  await expect(stat(page, 'Overdue').locator('.n')).toHaveText('2 people');
  await expect(stat(page, 'Due today').locator('.v')).toHaveText('1');
  await expect(stat(page, 'Due today').locator('.n')).toHaveText(localPart(userOf(tenant, 'site')));

  const people = Number(
    await db.value(
      `SELECT count(DISTINCT assigned_to)::int FROM workflow.tasks WHERE tenant_id = $1 AND status IN ('pending','in_progress') AND due_date < $2::date`,
      [tenant.id, today],
    ),
  );
  expect(people).toBe(2);
});

test.describe('an empty tenant', () => {
  test.describe.configure({ mode: 'default' });
  const empty = ownTenantOnce('empty', ['admin']);

  // provisioned here, under PROVISION, so the tests below keep the default timeout
  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    await empty();
  });

  test('T-TASK-007 · The drawer opens from the empty state, and closes', async ({ asUser }) => {
    const tenant = await empty();
    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto('/tasks');
    await page.locator('.empty').getByRole('button', { name: 'New task' }).click();
    await expect(drawer(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(drawer(page)).toHaveCount(0);
    expect(await taskCount(tenant)).toBe(0);
  });

  test('T-TASK-053 · L1: no tasks at all', async ({ asUser }) => {
    const tenant = await empty();
    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto('/tasks');
    const e = page.locator('.empty');
    await expect(e.getByText('Nothing here yet', { exact: true })).toBeVisible();
    await expect(e).toContainText('Raise one to get started.');
    await expect(e.getByRole('button', { name: 'New task' })).toBeVisible();
    for (const label of ['Due today', 'Open, all people', 'Overdue']) {
      await expect(stat(page, label).locator('.v'), label).toHaveText('0');
    }
  });
});

test.describe('a tenant holding 55 tasks', () => {
  test.describe.configure({ mode: 'default' });
  const paged = ownTenantOnce('paging', ['admin'], async (tenant) => {
    const admin = api(userOf(tenant, 'admin'));
    const me = await principalId(tenant, userOf(tenant, 'admin'));
    for (let i = 1; i <= 55; i += 1) {
      await raiseTask(admin, { title: uniqueName(`Snag item ${String(i).padStart(2, '0')}`, 'T-TASK-057'), assignedTo: me });
    }
  });
  const count = (page: Page) => page.locator('.pager .count');

  // provisioned and filled here, under PROVISION, so the tests below keep the default timeout
  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    await paged();
  });

  test('T-TASK-057 · L5: pager, next and previous', async ({ asUser }) => {
    const tenant = await paged();
    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto('/tasks');
    await expect(count(page)).toHaveText('Showing 1–50 of 55 tasks');
    await expect(page.locator('ul.list.tasks > li')).toHaveCount(50);
    await page.getByRole('link', { name: 'Next page' }).click();
    await expect(count(page)).toHaveText('Showing 51–55 of 55 tasks');
    await expect(page.locator('ul.list.tasks > li')).toHaveCount(5);
    await page.getByRole('link', { name: 'Previous page' }).click();
    await expect(count(page)).toHaveText('Showing 1–50 of 55 tasks');
    await expect(page.locator('ul.list.tasks > li')).toHaveCount(50);
  });

  test('T-TASK-058 · L5: a deep link to page 2', async ({ asUser }) => {
    const tenant = await paged();
    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto('/tasks');
    await page.getByRole('link', { name: 'Next page' }).click();
    await expect(count(page)).toHaveText('Showing 51–55 of 55 tasks');
    expect(page.url()).toContain('cursor=');
    const five = await page.locator('ul.list.tasks > li summary').allTextContents();
    expect(five).toHaveLength(5);

    const other = await asUser(userOf(tenant, 'admin'));
    await other.goto(page.url());
    await expect(count(other)).toHaveText('Showing 51–55 of 55 tasks');
    expect(await other.locator('ul.list.tasks > li summary').allTextContents()).toEqual(five);
  });

  test('T-TASK-059 · L5: changing a filter restarts from page 1', async ({ asUser }) => {
    const tenant = await paged();
    const me = await principalId(tenant, userOf(tenant, 'admin'));
    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto('/tasks');
    await page.getByRole('link', { name: 'Next page' }).click();
    await expect(count(page)).toHaveText('Showing 51–55 of 55 tasks');
    await page.locator('#f-who').selectOption(me);
    await expect(page).toHaveURL(new RegExp(`/tasks\\?person=${me}$`));
    expect(page.url()).not.toContain('cursor');
    // all 55 tasks are admin's, so the filtered list is the whole 55, from page 1
    await expect(count(page)).toHaveText('Showing 1–50 of 55 tasks filtered from 55');
  });
});

/** Complete a task through the edit form, and read back what the completion recorded. */
async function completeThroughTheForm(
  page: Page,
  title: string,
  taskId: string,
): Promise<{ completedAt: string; completedBy: string }> {
  const li = await openTask(page, title);
  await field(li, 'status').selectOption('completed');
  await li.getByRole('button', { name: 'Save task' }).click();
  await expect.poll(async () => (await db.one(`SELECT status FROM workflow.tasks WHERE id = $1`, [taskId]))['status']).toBe('completed');
  const row = await db.one(`SELECT completed_at::text AS at, completed_by::text AS by FROM workflow.tasks WHERE id = $1`, [taskId]);
  return { completedAt: String(row['at']), completedBy: String(row['by']) };
}

test('T-TASK-015 · Completing a task breaks the Tasks page for the tenant', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin', 'site']);
  const adminId = await principalId(tenant, userOf(tenant, 'admin'));
  const t = await raiseTask(api(userOf(tenant, 'admin')), {
    title: uniqueName('Book the recce for the new lead', 'T-TASK-015'),
    assignedTo: await principalId(tenant, userOf(tenant, 'site')),
  });

  const admin = await asUser(userOf(tenant, 'admin'));
  await admin.goto('/tasks');
  const done = await completeThroughTheForm(admin, t.title, t.id);
  // in both branches: the completion is recorded, by the admin
  expect(done.completedAt).not.toBe('null');
  expect(done.completedBy).toBe(adminId);
  // the day it was completed, in India: what "Done · <weekday> <day>" names once fixed
  const completedOn = String(
    await db.value(`SELECT to_char((completed_at AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD') FROM workflow.tasks WHERE id = $1`, [t.id]),
  );

  await admin.goto('/tasks');
  const site = await asUser(userOf(tenant, 'site'));
  await site.goto('/tasks');

  await bug('CF-NEW-01', {
    symptom: async () => {
      for (const p of [admin, site]) {
        await expect(p.getByText(ERROR_PAGE)).toBeVisible();
        await expect(p.getByText('A server error occurred.', { exact: false })).toBeVisible();
      }
      // and on every reload, for both
      for (const p of [admin, site]) {
        await p.reload();
        await expect(p.getByText(ERROR_PAGE)).toBeVisible();
        await expect(p.getByText('A server error occurred.', { exact: false })).toBeVisible();
      }
      // Today still loads
      await admin.goto('/');
      await expect(admin.getByRole('heading', { level: 1 })).toBeVisible();
      await expect(admin.getByText(ERROR_PAGE)).toHaveCount(0);
    },
    fixed: async () => {
      for (const p of [admin, site]) {
        const li = taskItem(p, t.title);
        await expect(li.locator('span.due')).toHaveText(`Done · ${shortDate(completedOn)}`);
        await expect(li).toHaveClass(/\bmuted\b/);
        await expect(li.locator('.tick svg, .tick use').first()).toBeAttached();
      }
    },
  });
});

test('T-TASK-016 · A later save erases a completion', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin']);
  const t = await raiseTask(api(userOf(tenant, 'admin')), {
    title: uniqueName('Hand over the snag list to the client', 'T-TASK-016'),
    assignedTo: await principalId(tenant, userOf(tenant, 'admin')),
  });
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/tasks');
  const done = await completeThroughTheForm(page, t.title, t.id);

  const completion = async () =>
    db.one(`SELECT status, completed_at::text AS at, completed_by::text AS by, version FROM workflow.tasks WHERE id = $1`, [t.id]);
  const saveNotesOnly = async () => {
    await page.goto('/tasks');
    const li = await openTask(page, t.title);
    const statusShown = await field(li, 'status').inputValue();
    await field(li, 'notes').fill('Keys returned to security');
    await li.getByRole('button', { name: 'Save task' }).click();
    await expect.poll(async () => (await completion())['version']).toBe(3);
    return statusShown;
  };

  await bug(['CF-CRM-01', 'CF-NEW-01'], {
    symptom: async () => {
      if (isOpen('CF-NEW-01')) {
        // the edit cannot be reached: the page no longer loads, and the completion stands
        await page.goto('/tasks');
        await expect(page.getByText(ERROR_PAGE)).toBeVisible();
        const row = await completion();
        expect(row['at']).toBe(done.completedAt);
        expect(row['by']).toBe(done.completedBy);
        return;
      }
      const statusShown = await saveNotesOnly();
      expect(statusShown).toBe('pending');
      const row = await completion();
      expect(row['at']).toBeNull();
      expect(row['by']).toBeNull();
    },
    fixed: async () => {
      const statusShown = await saveNotesOnly();
      expect(statusShown).toBe('completed');
      const row = await completion();
      expect(row['status']).toBe('completed');
      expect(row['at']).toBe(done.completedAt);
      expect(row['by']).toBe(done.completedBy);
    },
  });
});
