import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { uniqueName } from '../support/ids';
import {
  PROVISION,
  addDays,
  drawer,
  field,
  openNewTask,
  ownTenantOnce,
  roleId,
  serverToday,
  shortDate,
  taskItem,
  tasksTitled,
  userOf,
} from '../tasks/_helpers';
import {
  devanagari,
  dmy,
  expectDrawnAsText,
  expectNotThrottled,
  expectVerbatim,
  long205,
  markup,
  pressAndSee,
  typeDate,
  type Seen,
  type Tenant,
  type TextSurface,
} from './_helpers-b2';

/**
 * T-NFR-250 and -281 to -283: the New task drawer's Due date and Title (`tasks/forms.tsx`, `createTask`), as `director`.
 *
 * - **Tenant.** `/tasks` draws a page of the whole tenant's tasks and the module's cleanup removes only its own, so these rows
 *   run in a tenant of the worker's own (the pooled one gains tasks from every part, and a new row could fall off the page).
 * - **Search.** The task list has filters but no search box, so "found again by searching" is read as the title being drawn
 *   in the list after a reload.
 * - **205 characters.** The title holds 300 (`packages/contracts/src/api/workflow.ts:110`), so 205 is stored whole.
 */

const tenantOf = ownTenantOnce('b2-tasks', ['admin', 'director', 'engineer']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

async function raise(page: Page, tenant: Tenant, title: string, due?: string): Promise<Seen> {
  await page.goto('/tasks');
  const d = await openNewTask(page);
  await field(d, 'title').fill(title);
  await field(d, 'assignedTo').selectOption(await roleId(tenant, 'engineer'));
  if (due !== undefined) await typeDate(field(d, 'dueDate'), dmy(due));
  return pressAndSee(page, d, d.getByRole('button', { name: 'Raise task' }));
}

test('T-NFR-250 · Tasks › Due: past', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const title = uniqueName('Inspect the tiling, yesterday', testId);
  const yesterday = addDays(await serverToday(), -1);
  const seen = await raise(page, tenant, title, yesterday);
  await expectNotThrottled(page);
  expect(seen.refusal).toBeNull();
  expect(seen.success).toBe('Task raised.');
  const stored = await db.many(`SELECT due_date::text AS due FROM workflow.tasks WHERE tenant_id = $1 AND title = $2`, [tenant.id, title]);
  expect(stored.map((r) => r['due'])).toEqual([yesterday]);
  for (const reloaded of [false, true]) {
    if (reloaded) await page.goto('/tasks');
    const due = taskItem(page, title).locator('span.due');
    await expect(due).toHaveText(`Overdue · ${shortDate(yesterday)}`);
  }
});

function titleOf(tenant: Tenant, page: Page): TextSurface {
  return {
    async attempt(typed) {
      const seen = await raise(page, tenant, typed);
      const rows = await tasksTitled(tenant, typed);
      const input = field(drawer(page), 'title');
      return { seen, stored: rows.length === 0 ? null : String(rows[0]?.['title']), kept: seen.crashed || (await input.count()) === 0 ? null : await input.inputValue() };
    },
    async shown(typed) {
      await page.goto('/tasks');
      return taskItem(page, typed).locator('summary');
    },
  };
}

test('T-NFR-281 · Tasks › Title: Devanagari and emoji', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  await expectVerbatim(titleOf(tenant, page), devanagari(testId));
  await expectNotThrottled(page);
});

test('T-NFR-282 · Tasks › Title: apostrophes, ampersand, quotes', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  await expectDrawnAsText(titleOf(tenant, page), markup(testId));
  await expectNotThrottled(page);
});

test('T-NFR-283 · Tasks › Title: 205 characters', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const typed = long205(testId);
  expect(typed).toHaveLength(205);
  const a = await titleOf(tenant, page).attempt(typed);
  await expectNotThrottled(page);
  expect(a.seen.crashed, 'never a crash page').toBe(false);
  expect(a.seen.refusal).toBeNull();
  expect(a.stored, 'stored whole').toBe(typed);
  // and after a reload the title is drawn whole
  await expect((await titleOf(tenant, page).shown(typed)).first()).toContainText(typed);
});
