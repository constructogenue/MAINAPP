import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { expectToldSessionEnded, signIn } from '../support/auth';
import { db, sqlFixture } from '../support/db';
import { ORIGIN } from '../support/env';
import { bug, isOpen } from '../support/known-bugs';
import { email, uniqueName } from '../support/ids';
import { inviteStaff, tenantFor, type Tenant } from '../support/tenants';
import {
  ERROR_PAGE,
  PROVISION,
  TASKS,
  UNREACHABLE,
  cleanupTasks,
  expectAnswered,
  expectCrashPage,
  expectNoCrash,
  waitAnswered,
  field,
  holdActions,
  openNewTask,
  openTask,
  ownTenantOnce,
  padTo,
  principalId,
  raiseTask,
  roleId,
  stat,
  sweepStaleTasks,
  taskCount,
  taskItem,
  taskRow,
  taskTitled,
  tasksTitled,
  userOf,
} from './_helpers';

/** T-TASK: the edit form inside each row's `<details>` (`forms.tsx` EditTaskForm, `actions.ts` updateTask) and Delete. */

test.beforeAll(async ({}, testInfo) => {
  await sweepStaleTasks(tenantFor(testInfo));
});

test.afterEach(async ({ tenant }, testInfo) => {
  await cleanupTasks(tenant, testInfo);
});

test('T-TASK-009 · The title opens the edit form', async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Book the recce for Indiranagar clinic', testId), assignedTo: await roleId(tenant, 'site') });
  const page = await as('admin');
  await page.goto('/tasks');
  const li = await openTask(page, t.title);
  const form = li.locator('details form').first();
  for (const label of ['Title', 'Assign to', 'Due date', 'Priority', 'Status', 'Description', 'Notes']) {
    await expect(form.locator('label').getByText(label, { exact: true }), label).toBeVisible();
  }
  await expect(li.getByRole('button', { name: 'Save task' })).toBeVisible();
  await expect(li.getByRole('button', { name: 'Delete' })).toBeVisible();
});

test('T-TASK-010 · Save task: edit the title and notes', async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Book the recce', testId), assignedTo: await roleId(tenant, 'site') });
  const newTitle = uniqueName('Book the recce — moved to Friday', testId);
  const page = await as('admin');
  await page.goto('/tasks');
  const li = await openTask(page, t.title);
  await field(li, 'title').fill(newTitle);
  await field(li, 'notes').fill('Client asked for the afternoon slot');
  await li.getByRole('button', { name: 'Save task' }).click();
  await expect(taskItem(page, newTitle).getByText('Saved.', { exact: true })).toBeVisible();
  await expect(taskItem(page, newTitle)).toHaveCount(1);
  await expect(taskItem(page, t.title)).toHaveCount(0);

  const row = await taskRow(t.id);
  expect(row['title']).toBe(newTitle);
  expect(row['notes']).toBe('Client asked for the afternoon slot');
  expect(row['version']).toBe(2);

  // and after a reload
  await page.reload();
  await expect(taskItem(page, t.title)).toHaveCount(0);
  const again = await openTask(page, newTitle);
  await expect(field(again, 'title')).toHaveValue(newTitle);
  await expect(field(again, 'notes')).toHaveValue('Client asked for the afternoon slot');
});

test('T-TASK-011 · Save task: set In progress', async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Mark the partition lines on the slab', testId), assignedTo: await roleId(tenant, 'site') });
  const page = await as('site');
  await page.goto('/tasks');
  const li = await openTask(page, t.title);
  await field(li, 'status').selectOption('in_progress');
  await li.getByRole('button', { name: 'Save task' }).click();
  await expect(li.getByText('Saved.', { exact: true })).toBeVisible();
  const row = await taskRow(t.id);
  expect(row['status']).toBe('in_progress');
  expect(row['completed_at']).toBeNull();

  // and after a reload: an open row, whose form reads In progress
  await page.reload();
  const again = await openTask(page, t.title);
  await expect(again).not.toHaveClass(/\bmuted\b/);
  await expect(field(again, 'status')).toHaveValue('in_progress');
});

/** CF-CRM-01's two-save reproduction on one select of the edit form. */
async function twoSaves(
  page: Page,
  title: string,
  taskId: string,
  select: 'priority' | 'status' | 'assignedTo',
  to: string,
): Promise<{ afterSave1: string; dbAfter1: unknown; dbAfter2: unknown }> {
  const li = await openTask(page, title);
  await field(li, select).selectOption(to);
  await li.getByRole('button', { name: 'Save task' }).click();
  await expect(li.getByText('Saved.', { exact: true })).toBeVisible();
  const column = select === 'assignedTo' ? 'assigned_to' : select;
  await expect.poll(async () => (await taskRow(taskId))['version']).toBe(2);
  const dbAfter1 = (await taskRow(taskId))[column];
  const afterSave1 = await field(li, select).inputValue();

  await field(li, 'notes').fill('Checked with the vendor');
  await li.getByRole('button', { name: 'Save task' }).click();
  await expect.poll(async () => (await taskRow(taskId))['version']).toBe(3);
  const dbAfter2 = (await taskRow(taskId))[column];
  return { afterSave1, dbAfter1, dbAfter2 };
}

test('T-TASK-012 · Save task: Priority snaps back, and the next save reverts it', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Confirm the carpet tile shade', testId), assignedTo: await roleId(tenant, 'site') });
  const page = await as('admin');
  await page.goto('/tasks');
  const r = await twoSaves(page, t.title, t.id, 'priority', 'high');
  expect(r.dbAfter1).toBe('high');
  await bug('CF-CRM-01', {
    symptom: async () => {
      expect(r.afterSave1).toBe('medium');
      expect(r.dbAfter2).toBe('medium');
    },
    fixed: async () => {
      expect(r.afterSave1).toBe('high');
      expect(r.dbAfter2).toBe('high');
    },
  });
});

test('T-TASK-013 · Save task: Status snaps back from In progress', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Chase the electrical contractor for the DB layout', testId), assignedTo: await roleId(tenant, 'site') });
  const page = await as('admin');
  await page.goto('/tasks');
  const r = await twoSaves(page, t.title, t.id, 'status', 'in_progress');
  expect(r.dbAfter1).toBe('in_progress');
  await bug('CF-CRM-01', {
    symptom: async () => {
      expect(r.afterSave1).toBe('pending');
      expect(r.dbAfter2).toBe('pending');
    },
    fixed: async () => {
      expect(r.afterSave1).toBe('in_progress');
      expect(r.dbAfter2).toBe('in_progress');
    },
  });
});

test('T-TASK-014 · Save task: Assign to snaps back', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const engineer = await roleId(tenant, 'engineer');
  const site = await roleId(tenant, 'site');
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Verify the HVAC duct heights', testId), assignedTo: engineer });
  const page = await as('admin');
  await page.goto('/tasks');
  const r = await twoSaves(page, t.title, t.id, 'assignedTo', site);
  expect(r.dbAfter1).toBe(site);
  await bug('CF-CRM-01', {
    symptom: async () => {
      expect(r.afterSave1).toBe(engineer);
      expect(r.dbAfter2).toBe(engineer);
    },
    fixed: async () => {
      expect(r.afterSave1).toBe(site);
      expect(r.dbAfter2).toBe(site);
    },
  });
});

test('T-TASK-017 · Save task: Cancelled', async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Order the sample board for the lobby', testId), assignedTo: await roleId(tenant, 'designer') });
  const page = await as('admin');
  await page.goto('/tasks');
  const li = await openTask(page, t.title);
  await field(li, 'status').selectOption('cancelled');
  await li.getByRole('button', { name: 'Save task' }).click();
  await expect(li.getByText('Saved.', { exact: true })).toBeVisible();
  await expect(li).toHaveClass(/\bmuted\b/);
  await expect(li.locator('span.due')).toHaveText('Cancelled');
  const row = await taskRow(t.id);
  expect(row['status']).toBe('cancelled');
  expect(row['completed_at']).toBeNull();

  // and after a reload
  await page.reload();
  await expect(taskItem(page, t.title)).toHaveCount(1);
  await expect(taskItem(page, t.title)).toHaveClass(/\bmuted\b/);
  await expect(taskItem(page, t.title).locator('span.due')).toHaveText('Cancelled');
});

/**
 * After a click on Delete: wait until `settled()` holds, or until an in-page confirmation
 * (a dialog or alertdialog, by role — a native `<dialog>` has the implicit role, as the app's
 * own modals do — holding a confirming button) is up, and confirm it.
 * Returns how many in-page confirmations were answered. CF-CRM-08 asks for a confirmation
 * without saying whether it is a native `window.confirm` (accepted by the page's
 * `dialog` handler, which fires during the click) or one drawn in the page, so a test
 * written for the fix must neither hang on the one nor miss the other.
 */
async function confirmIfAsked(page: Page, settled: () => Promise<boolean>): Promise<number> {
  const confirm = page
    .getByRole('dialog')
    .or(page.getByRole('alertdialog'))
    .getByRole('button', { name: /^(delete|remove|confirm|yes)/i });
  await expect.poll(async () => (await settled()) || (await confirm.count()) > 0).toBe(true);
  if ((await confirm.count()) === 0) return 0;
  await confirm.first().click();
  return 1;
}

test('T-TASK-018 · Delete a task', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Return the unused gypsum boards', testId), assignedTo: await roleId(tenant, 'site') });
  const page = await as('admin');
  // accept, not dismiss: once CF-CRM-08 brings a confirmation, dismissing it would stop the delete
  // (a native window.confirm is accepted here; one drawn in the page is confirmed below)
  let dialogs = 0;
  page.on('dialog', (d) => {
    dialogs += 1;
    void d.accept();
  });
  await page.goto('/tasks');
  const li = await openTask(page, t.title);
  await li.getByRole('button', { name: 'Delete' }).click();
  const inPage = await confirmIfAsked(page, async () => (await taskItem(page, t.title).count()) === 0);
  await expect(taskItem(page, t.title)).toHaveCount(0);
  await expect.poll(async () => (await tasksTitled(tenant, t.title)).length).toBe(0);
  await page.reload();
  await expect(taskItem(page, t.title)).toHaveCount(0);

  // The plan's UI cell ("no confirmation dialog") is CF-CRM-08's symptom, whose own test is
  // T-TASK-019. Asserted through the registry, so this pass row does not turn red the day
  // CF-CRM-08 is fixed: no dialog while it is open, one accepted confirmation after.
  await bug('CF-CRM-08', {
    symptom: async () => {
      expect(dialogs + inPage).toBe(0);
    },
    fixed: async () => {
      expect(dialogs + inPage).toBe(1);
    },
  });
});

test('T-TASK-019 · Delete asks nothing, and a refused delete says nothing', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Remove the protective film from the glass', testId), assignedTo: await roleId(tenant, 'site') });
  const a = await as('admin');
  const b = await as('admin');
  let dialogsA = 0;
  a.on('dialog', (d) => {
    dialogsA += 1;
    void d.accept();
  });
  let dialogsB = 0;
  b.on('dialog', (d) => {
    dialogsB += 1;
    void d.accept();
  });
  await a.goto('/tasks');
  await b.goto('/tasks');
  const liA = await openTask(a, t.title);
  const liB = await openTask(b, t.title);

  await liA.getByRole('button', { name: 'Delete' }).click();
  const inPageA = await confirmIfAsked(a, async () => (await taskItem(a, t.title).count()) === 0);
  await expect(taskItem(a, t.title)).toHaveCount(0);
  await expect.poll(async () => (await tasksTitled(tenant, t.title)).length).toBe(0);

  // watch B's button for any pending state while its delete runs
  const deleteB = liB.getByRole('button', { name: 'Delete' });
  await deleteB.evaluate((btn) => {
    const w = window as unknown as { __pending: boolean };
    w.__pending = false;
    new MutationObserver(() => {
      if ((btn as HTMLButtonElement).disabled || btn.getAttribute('aria-busy') === 'true') w.__pending = true;
    }).observe(btn, { attributes: true });
  });
  const answered = b.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/tasks');
  let answeredB = false;
  void answered.then(() => {
    answeredB = true;
  });
  await deleteB.click();
  const inPageB = await confirmIfAsked(b, async () => answeredB);
  // What B can observe of its own delete: the server action's answer, B's page, and the DB.
  const actionStatus = (await answered).status();
  const pendingSeen = await b.evaluate(() => (window as unknown as { __pending: boolean }).__pending);
  const messageInB = b.getByText(/no longer exists|not found|already (been )?deleted|could not be deleted/i);
  expect(actionStatus).toBe(200);
  expect((await tasksTitled(tenant, t.title)).length).toBe(0);

  // B's action (`actions.ts:108-111`, deleteTask) sends its DELETE from the Next server and
  // returns nothing, so the API's answer to it never reaches the browser — B's own answer is
  // not observable here. This DELETE, as the same admin on the same id in the same state,
  // shows what that server-side call was answered: 404, the answer the action throws away.
  // It proves what the API says for this id, not that B's action made the call.
  const again = await apiAs('admin').del(`${TASKS}/${t.id}`);
  expect(again.status).toBe(404);

  await bug('CF-CRM-08', {
    symptom: async () => {
      expect(dialogsA + inPageA).toBe(0);
      expect(dialogsB + inPageB).toBe(0);
      // B's row just goes, and nothing on B's page says why
      await expect(taskItem(b, t.title)).toHaveCount(0);
      await expect(messageInB).toHaveCount(0);
      expect(pendingSeen).toBe(false);
    },
    fixed: async () => {
      expect(dialogsA + inPageA).toBe(1);
      expect(dialogsB + inPageB).toBe(1);
      // CF-CRM-08 also logs "no pending state"
      expect(pendingSeen).toBe(true);
      await expect(messageInB).toHaveCount(1);
    },
  });
});

test('T-TASK-029 · A session ends before Save task', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  test.setTimeout(30_000);
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Walk the site with the fire consultant', testId), assignedTo: await roleId(tenant, 'site') });
  const page = await as('site');
  await page.goto('/tasks');
  const li = await openTask(page, t.title);
  await field(li, 'notes').fill('Site visit moved to Thursday');
  await page.context().clearCookies();
  await li.getByRole('button', { name: 'Save task' }).click();
  await expect(page.getByText(ERROR_PAGE).or(page.getByText(/session (has )?ended|sign in again/i)).first()).toBeVisible();
  const crashed = await page.getByText(ERROR_PAGE).count();
  const typedStillThere = crashed > 0 ? false : (await field(li, 'notes').inputValue()) === 'Site visit moved to Thursday';

  // plainly: nothing was written without a session
  expect((await taskRow(t.id))['notes']).toBe('');

  await bug('N-12', {
    symptom: async () => {
      // N-12's page is the error page, without CF-PRJ-12's "A server error occurred." line
      expect(crashed).toBe(1);
      // Next's global-error picks its text by error.digest: this text, and not CF-PRJ-12's
      // "A server error occurred.", is what separates N-12 from CF-PRJ-12
      await expect(page.getByRole('heading', { level: 1, name: 'Something went wrong on our side' })).toHaveCount(1);
      await expect(page.getByText('A server error occurred.')).toHaveCount(0);
      // sign in again and come back: the note is gone
      await signIn(page.context(), 'web', userOf(tenant, 'site'));
      await page.goto('/tasks');
      const again = await openTask(page, t.title);
      await expect(field(again, 'notes')).toHaveValue('');
    },
    fixed: async () => {
      expect(crashed).toBe(0);
      // the sentence once, whole, and its link: a looser match also counts the link's own "Sign in again"
      await expectToldSessionEnded(page);
      expect(typedStillThere).toBe(true);
      // a reload goes to sign-in with the way back to the task list (T-AUTH-025 shows the note kept through a new tab)
      await page.reload();
      await expect(page).toHaveURL(`${ORIGIN.web}/sign-in?next=%2Ftasks`);
    },
  });
});

test('T-TASK-045 · E1 edit: a blank title', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  test.setTimeout(30_000);
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Fix the door closer on the cabin', testId), assignedTo: await roleId(tenant, 'site') });
  const page = await as('admin');
  await page.goto('/tasks');
  const li = await openTask(page, t.title);
  await field(li, 'title').fill('');
  await li.getByRole('button', { name: 'Save task' }).click();
  // plainly: the browser blocks the first save
  expect(await field(li, 'title').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
  await expect(li.getByRole('alert')).toHaveCount(0);

  await field(li, 'title').evaluate((el) => el.removeAttribute('required'));
  await li.getByRole('button', { name: 'Save task' }).click();
  await waitAnswered(page, li);
  // in both branches: title and version unchanged
  const row = await taskRow(t.id);
  expect(row['title']).toBe(t.title);
  expect(row['version']).toBe(1);

  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(li.getByRole('alert')).toContainText(/title/i);
      // CF-CRM-09 (a refusal resets the form to the loaded values: T-TASK-052) is its own
      // test's subject; this clause waits for it, so this test goes red for CF-PRJ-12 alone.
      if (!isOpen('CF-CRM-09')) await expect(field(li, 'title')).toHaveValue('');
    },
  });
});

test('T-TASK-046 · E2 edit: a tampered status', async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Label the distribution boards', testId), assignedTo: await roleId(tenant, 'site') });
  const page = await as('admin');
  await page.goto('/tasks');
  const li = await openTask(page, t.title);
  await field(li, 'status').evaluate((el) => {
    const s = el as HTMLSelectElement;
    const opt = s.options[s.selectedIndex];
    if (opt !== undefined) opt.value = 'done';
  });
  await li.getByRole('button', { name: 'Save task' }).click();
  await expect(li.getByRole('alert')).toContainText('Priority and status must be set.');
  const row = await taskRow(t.id);
  expect(row['status']).toBe('pending');
  expect(row['version']).toBe(1);
});

test('T-TASK-047 · E3 edit: 4,000 characters of notes, and 4,001', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  test.setTimeout(30_000);
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Record the snag walk-through', testId), assignedTo: await roleId(tenant, 'site') });
  const n4000 = padTo('Snag walk: ', 4000, 'z');
  const n4001 = padTo('Snag walk: ', 4001, 'z');
  const page = await as('admin');
  await page.goto('/tasks');
  const li = await openTask(page, t.title);
  await field(li, 'notes').fill(n4000);
  await li.getByRole('button', { name: 'Save task' }).click();
  await expect(li.getByText('Saved.', { exact: true })).toBeVisible();
  await expect.poll(async () => (await taskRow(t.id))['notes']).toBe(n4000);
  // and after a reload
  await page.reload();
  await expect(field(await openTask(page, t.title), 'notes')).toHaveValue(n4000);

  await field(li, 'notes').fill(n4001);
  await li.getByRole('button', { name: 'Save task' }).click();
  await waitAnswered(page, li);
  // in both branches: the 4,000 stands
  const row = await taskRow(t.id);
  expect(row['notes']).toBe(n4000);
  expect(row['version']).toBe(2);

  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(li.getByRole('alert')).toContainText(/notes/i);
      // gated on CF-CRM-09, as in T-TASK-045
      if (!isOpen('CF-CRM-09')) await expect(field(li, 'notes')).toHaveValue(n4001);
    },
  });
});

test('T-TASK-049 · E5 edit: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto('/tasks');
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save task' })).toHaveCount(0);
  await expect(page.locator('ul.list.tasks')).toHaveCount(0);
});

/** Two tabs on one task: A saves first, B saves from the stale page. */
async function staleSave(
  as: (role: 'admin') => Promise<Page>,
  title: string,
): Promise<{ b: Page; liB: Locator }> {
  const a = await as('admin');
  const b = await as('admin');
  await a.goto('/tasks');
  await b.goto('/tasks');
  const liA = await openTask(a, title);
  const liB = await openTask(b, title);
  await field(liA, 'notes').fill('A: client called');
  await liA.getByRole('button', { name: 'Save task' }).click();
  await expect(liA.getByText('Saved.', { exact: true })).toBeVisible();
  await field(liB, 'notes').fill('B: vendor called');
  await liB.getByRole('button', { name: 'Save task' }).click();
  await expectAnswered(b, liB);
  return { b, liB };
}

test('T-TASK-050 · E6 edit: two tabs on one task', async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Confirm the handover date with the client', testId), assignedTo: await roleId(tenant, 'manager') });
  const { b, liB } = await staleSave(as, t.title);
  const alert = liB.getByRole('alert');
  await expect(alert).toContainText('this task was modified by someone else (expected version 1, found 2) (CONFLICT, request ');
  await expect(alert).toContainText('Nothing was saved.');
  const row = await taskRow(t.id);
  expect(row['notes']).toBe('A: client called');
  expect(row['version']).toBe(2);
  // and after a reload: B's page loads what A saved, not B's refused text
  await b.reload();
  await expect(field(await openTask(b, t.title), 'notes')).toHaveValue('A: client called');
});

test('T-TASK-051 · E7 edit: a double click saves once', async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Update the material tracker', testId), assignedTo: await roleId(tenant, 'proc') });
  const page = await as('admin');
  await page.goto('/tasks');
  const li = await openTask(page, t.title);
  await field(li, 'notes').fill('Plywood delivery confirmed');
  await holdActions(page, 1_000);
  await li.getByRole('button', { name: 'Save task' }).dblclick();
  await expect(li.getByRole('button', { name: 'Saving…' })).toBeDisabled();
  await expect(li.getByText('Saved.', { exact: true })).toHaveCount(1);
  // A fixed wait, on purpose: what is proved here is an absence — no second save arriving
  // after the first (it would answer with a conflict refusal, or move the version to 3) —
  // and an absence has no event to wait on. 1.5 s is longer than the held action (1 s) plus
  // a round trip.
  await page.waitForTimeout(1_500);
  await expect(li.getByRole('alert')).toHaveCount(0);
  const row = await taskRow(t.id);
  expect(row['version']).toBe(2);
  expect(row['notes']).toBe('Plywood delivery confirmed');
  // and after a reload
  await page.reload();
  await expect(field(await openTask(page, t.title), 'notes')).toHaveValue('Plywood delivery confirmed');
});

test('T-TASK-052 · E8 edit: a refused save wipes what was typed', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Collect the warranty cards', testId), assignedTo: await roleId(tenant, 'manager') });
  const { liB } = await staleSave(as, t.title);
  // plainly: the conflict refusal is shown
  await expect(liB.getByRole('alert')).toContainText('modified by someone else');
  const notesB = await field(liB, 'notes').inputValue();
  await bug('CF-CRM-09', {
    symptom: async () => {
      // the form is reset to what tab B loaded, before A's save: an empty Notes
      expect(notesB).toBe('');
    },
    fixed: async () => {
      expect(notesB).toBe('B: vendor called');
    },
  });
});

test.describe('a tenant of its own: the disabled assignee, and the Open stat', () => {
  // Own tenant (the plan now reads `own` for these rows), for two reasons:
  // - T-TASK-020 disables the engineer it invites, which no other test of the pooled tenant should meet;
  // - T-TASK-032's "Open, all people" is a tenant-wide exact count, which the pooled
  //   tenant's parallel writers move while the test reads it.
  // The afterEach below empties it after each test, so each starts on a tenant holding no tasks.
  test.describe.configure({ mode: 'default' });
  const own = ownTenantOnce('edits', ['admin', 'site']);

  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    await own();
  });

  test.afterEach(async ({}, testInfo) => {
    await cleanupTasks(await own(), testInfo);
  });

  test('T-TASK-020 · An assignee who was disabled forces a reassignment', { tag: ['@bug'] }, async ({ asUser, testId }) => {
    const tenant = await own();
    const admin = api(userOf(tenant, 'admin'));
    // A dedicated engineer: the tenant's other tests assign to site, which must stay enabled.
    const engineerEmail = await inviteStaff(admin, email('engineer.disabled', testId), ['engineer'], `Disabled engineer ${testId}`);
    const engineer = await principalId(tenant, engineerEmail);
    const t = await raiseTask(admin, { title: uniqueName('Sign off the MEP coordination drawing', testId), assignedTo: engineer });
    await sqlFixture(
      'sqlDisablePrincipal: no route or screen disables a principal (CF-CRM-18)',
      tenant.id,
      `UPDATE identity.principals SET disabled_at = now() WHERE tenant_id = $1 AND id = $2`,
      [engineer],
    );

    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto('/tasks');
    const li = await openTask(page, t.title);
    const assign = field(li, 'assignedTo');
    // The browser fires `invalid` on a control when it blocks a submission for it. That event,
    // not the `:invalid` state, is the signal: the select is `:invalid` before the click too.
    await assign.evaluate((el) => {
      el.addEventListener('invalid', () => {
        (window as unknown as { __blocked?: boolean }).__blocked = true;
      });
    });
    await field(li, 'priority').selectOption('urgent');
    await li.getByRole('button', { name: 'Save task' }).click();
    const blocked = async () => page.evaluate(() => (window as unknown as { __blocked?: boolean }).__blocked === true);
    const savedText = li.getByText('Saved.', { exact: true });
    // wait for whichever answer the click got: the browser's block, or "Saved."
    await expect.poll(async () => (await blocked()) || (await savedText.count()) > 0).toBe(true);

    await bug('CF-CRM-18', {
      symptom: async () => {
        expect(await blocked()).toBe(true);
        await expect(assign).toHaveValue('');
        // the plan's symptom: Assign to SHOWS "Choose…", not merely holds an empty value
        await expect(assign.locator('option:checked')).toHaveText('Choose…');
        expect(await assign.evaluate((el) => (el as HTMLSelectElement).matches(':invalid'))).toBe(true);
        await expect(savedText).toHaveCount(0);
        // blocked in the browser: no request was sent, so nothing can still be on its way
        expect((await taskRow(t.id))['priority']).toBe('medium');
      },
      fixed: async () => {
        await expect(savedText).toBeVisible();
        await expect(assign).toHaveValue(engineer);
        // "marked disabled": the chosen option's label says so. A `disabled` attribute on the
        // selected option would drop it from the submitted form, and the save could not succeed.
        await expect(assign.locator('option:checked')).toContainText(/disabled/i);
        expect((await taskRow(t.id))['priority']).toBe('urgent');
        // and after a reload
        await page.reload();
        const again = await openTask(page, t.title);
        await expect(field(again, 'assignedTo')).toHaveValue(engineer);
        await expect(field(again, 'assignedTo').locator('option:checked')).toContainText(/disabled/i);
        await expect(field(again, 'priority')).toHaveValue('urgent');
      },
    });
  });

  test('T-TASK-032 · Raise, edit, then cancel: the list still renders', async ({ asUser, testId }) => {
    const tenant = await own();
    // precondition: the afterEach above left this tenant holding no tasks
    expect(await taskCount(tenant)).toBe(0);
    const title = uniqueName('Arrange the debris removal', testId);
    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto('/tasks');
    const d = await openNewTask(page);
    await field(d, 'title').fill(title);
    await field(d, 'assignedTo').selectOption(await roleId(tenant, 'site'));
    await d.getByRole('button', { name: 'Raise task' }).click();
    await expect(d.getByText('Task raised.', { exact: true })).toBeVisible();

    await page.goto('/tasks');
    await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
    await expect(stat(page, 'Open, all people').locator('.v')).toHaveText('1');
    let li = await openTask(page, title);
    await field(li, 'notes').fill('Two truckloads booked for Saturday');
    await li.getByRole('button', { name: 'Save task' }).click();
    await expect(li.getByText('Saved.', { exact: true })).toBeVisible();

    await page.goto('/tasks');
    await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
    li = await openTask(page, title);
    await field(li, 'status').selectOption('cancelled');
    await li.getByRole('button', { name: 'Save task' }).click();
    await expect(li.getByText('Saved.', { exact: true })).toBeVisible();

    await page.goto('/tasks');
    await expect(page.getByText(ERROR_PAGE)).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
    await expect(taskItem(page, title).locator('span.due')).toHaveText('Cancelled');
    const row = await taskTitled(tenant, title);
    expect(row['version']).toBe(3);
    expect(row['status']).toBe('cancelled');
    // the Open stat no longer counts it: the tenant's one task is cancelled
    await expect(stat(page, 'Open, all people').locator('.v')).toHaveText('0');
    expect(await openCount(tenant)).toBe(0);
  });
});

async function openCount(tenant: Tenant): Promise<number> {
  return Number(
    await db.value(`SELECT count(*)::int FROM workflow.tasks WHERE tenant_id = $1 AND status IN ('pending','in_progress')`, [tenant.id]),
  );
}
