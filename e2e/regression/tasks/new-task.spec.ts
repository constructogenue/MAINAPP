import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { bug, isOpen } from '../support/known-bugs';
import { email, uniqueName } from '../support/ids';
import { inviteStaff, tenantFor } from '../support/tenants';
import {
  ERROR_PAGE,
  PROVISION,
  expectCrashPage,
  expectNoCrash,
  waitAnswered,
  TASKS,
  UNREACHABLE,
  addDays,
  cleanupTasks,
  clientLogin,
  countContaining,
  countTitled,
  field,
  headerNewTask,
  holdActions,
  makeProject,
  onTeam,
  openNewTask,
  optionsOf,
  ownTenantOnce,
  padTo,
  principalId,
  roleId,
  serverToday,
  sweepStaleTasks,
  tagOf,
  taskItem,
  taskTitled,
  userOf,
  vendorLogin,
} from './_helpers';

/** T-TASK: the New task drawer (`new-task-drawer.tsx`, `forms.tsx` NewTaskForm, `actions.ts` createTask). */

test.beforeAll(async ({}, testInfo) => {
  await sweepStaleTasks(tenantFor(testInfo));
});

test.afterEach(async ({ tenant }, testInfo) => {
  await cleanupTasks(tenant, testInfo);
});

test('T-TASK-008 · A task with no project and no date', async ({ tenant, as, testId }) => {
  const title = uniqueName('Send revised BOQ to Prestige', testId);
  const page = await as('admin');
  await page.goto('/tasks');
  const d = await openNewTask(page);
  await field(d, 'title').fill(title);
  await field(d, 'assignedTo').selectOption(await roleId(tenant, 'engineer'));
  await d.getByRole('button', { name: 'Raise task' }).click();
  await expect(d.getByText('Task raised.', { exact: true })).toBeVisible();
  await expect(taskItem(page, title).locator('span.due')).toHaveText('No date');

  const row = await taskTitled(tenant, title);
  expect(row['project_id']).toBeNull();
  expect(row['due_date']).toBeNull();
  expect(row['priority']).toBe('medium');

  // and after a reload
  await page.reload();
  await expect(taskItem(page, title)).toHaveCount(1);
  await expect(taskItem(page, title).locator('span.due')).toHaveText('No date');
});

test('T-TASK-033 · E1 new: title left empty', async ({ tenant, as, testId }) => {
  const tag = tagOf(testId);
  const page = await as('admin');
  await page.goto('/tasks');
  const d = await openNewTask(page);
  await field(d, 'assignedTo').selectOption(await roleId(tenant, 'site'));
  await field(d, 'description').fill(`Measure the pantry · ${tag}`);
  await d.getByRole('button', { name: 'Raise task' }).click();
  // the browser blocks the first: the empty required title is :invalid and no refusal is drawn
  expect(await field(d, 'title').evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
  await expect(d.getByRole('alert')).toHaveCount(0);

  await field(d, 'title').evaluate((el) => el.removeAttribute('required'));
  await d.getByRole('button', { name: 'Raise task' }).click();
  await expect(d.getByRole('alert')).toContainText('A title and an assignee are both required.');
  await expect(d.getByRole('alert')).toContainText('Nothing was saved.');
  expect(await countContaining(tenant, tag)).toBe(0);
});

test('T-TASK-034 · E1 new: assignee left empty', async ({ tenant, as, testId }) => {
  const title = uniqueName('Collect the tile samples', testId);
  const page = await as('admin');
  await page.goto('/tasks');
  const d = await openNewTask(page);
  await field(d, 'title').fill(title);
  await field(d, 'assignedTo').evaluate((el) => el.removeAttribute('required'));
  await d.getByRole('button', { name: 'Raise task' }).click();
  await expect(d.getByRole('alert')).toContainText('A title and an assignee are both required.');
  expect(await countTitled(tenant, title)).toBe(0);
});

test('T-TASK-035 · E2 new: an assignee that is not an id', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  test.setTimeout(30_000);
  const title = uniqueName('Photograph the site before demolition', testId);
  const page = await as('admin');
  await page.goto('/tasks');
  const d = await openNewTask(page);
  await field(d, 'title').fill(title);
  const select = field(d, 'assignedTo');
  await select.selectOption(await roleId(tenant, 'site'));
  await select.evaluate((el) => {
    const s = el as HTMLSelectElement;
    const opt = s.options[s.selectedIndex];
    if (opt !== undefined) opt.value = 'not-a-uuid';
  });
  await d.getByRole('button', { name: 'Raise task' }).click();

  await waitAnswered(page, d);
  // in both branches: nothing was written, and the API refuses the same body with a 400
  expect(await countTitled(tenant, title)).toBe(0);
  const res = await apiAs('admin').post(TASKS, { title, assignedTo: 'not-a-uuid' });
  expect(res.status).toBe(400);
  expect(await countTitled(tenant, title)).toBe(0);

  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      // nothing was sent, so there is no code and no request to quote
      await expect(d.getByRole('alert')).toContainText(/assign/i);
      // CF-CRM-09 (a refusal resets the form: T-TASK-044, T-TASK-052) is its own test's
      // subject; this clause waits for it, so this test goes red for CF-PRJ-12 alone.
      if (!isOpen('CF-CRM-09')) await expect(field(d, 'title')).toHaveValue(title);
    },
  });
});

test('T-TASK-037 · E3 new: a 300-character title, and 301', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000);
  const tag = tagOf(testId);
  const t300 = padTo(`Book the recce 300 · ${tag} `, 300);
  const t301 = padTo(`Book the recce 301 · ${tag} `, 301);
  const site = await roleId(tenant, 'site');
  const page = await as('admin');
  await page.goto('/tasks');

  const d = await openNewTask(page);
  await field(d, 'title').fill(t300);
  await field(d, 'assignedTo').selectOption(site);
  await d.getByRole('button', { name: 'Raise task' }).click();
  await expect(d.getByText('Task raised.', { exact: true })).toBeVisible();
  expect((await taskTitled(tenant, t300))['title']).toBe(t300);
  // and after a reload
  await page.reload();
  await expect(taskItem(page, t300)).toHaveCount(1);

  await openNewTask(page);
  await field(d, 'title').fill(t301);
  await field(d, 'assignedTo').selectOption(site);
  await d.getByRole('button', { name: 'Raise task' }).click();
  await waitAnswered(page, d);
  // in both branches: no row for 301
  expect(await countTitled(tenant, t301)).toBe(0);

  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(d.getByRole('alert')).toContainText(/title/i);
      // gated on CF-CRM-09, as in T-TASK-035
      if (!isOpen('CF-CRM-09')) await expect(field(d, 'title')).toHaveValue(t301);
    },
  });
});

test('T-TASK-038 · E3 new: a 4,000-character description, and 4,001', { tag: ['@bug'] }, async ({ tenant, as, testId }) => {
  test.setTimeout(30_000);
  const tag = tagOf(testId);
  const title4000 = `Snag list for the boardroom 4000 · ${tag}`;
  const title4001 = `Snag list for the boardroom 4001 · ${tag}`;
  const d4000 = padTo('Skirting gap at the east wall; ', 4000, 'y');
  const d4001 = padTo('Skirting gap at the east wall; ', 4001, 'y');
  const site = await roleId(tenant, 'site');
  const page = await as('admin');
  await page.goto('/tasks');

  const d = await openNewTask(page);
  await field(d, 'title').fill(title4000);
  await field(d, 'assignedTo').selectOption(site);
  await field(d, 'description').fill(d4000);
  await d.getByRole('button', { name: 'Raise task' }).click();
  await expect(d.getByText('Task raised.', { exact: true })).toBeVisible();
  expect((await taskTitled(tenant, title4000))['description']).toBe(d4000);
  // and after a reload
  await page.reload();
  await expect(taskItem(page, title4000)).toHaveCount(1);

  await openNewTask(page);
  await field(d, 'title').fill(title4001);
  await field(d, 'assignedTo').selectOption(site);
  await field(d, 'description').fill(d4001);
  await d.getByRole('button', { name: 'Raise task' }).click();
  await waitAnswered(page, d);
  // in both branches: no row for 4,001
  expect(await countTitled(tenant, title4001)).toBe(0);

  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expectNoCrash(page);
      await expect(d.getByRole('alert')).toContainText(/description/i);
      // gated on CF-CRM-09, as in T-TASK-035
      if (!isOpen('CF-CRM-09')) await expect(field(d, 'description')).toHaveValue(d4001);
    },
  });
});

test('T-TASK-040 · E4 new: a login with no role', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const page = await as('zero');
  await page.goto('/tasks');
  const newTaskDrawn = await headerNewTask(page).count();
  const notHere = await page.getByText('Not here', { exact: true }).count();
  const res = await apiAs('zero').post(TASKS, {
    title: uniqueName('Order the pantry laminate', testId),
    assignedTo: await roleId(tenant, 'site'),
  });

  await bug('N-01', {
    symptom: async () => {
      expect(newTaskDrawn).toBe(1);
      expect(notHere).toBe(0);
      expect(res.status).toBe(201);
    },
    fixed: async () => {
      expect(newTaskDrawn).toBe(0);
      expect(notHere).toBe(1);
      expect(res.status).toBe(403);
    },
  });
});

test('T-TASK-041 · E5 new: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto('/tasks');
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'New task' })).toHaveCount(0);
  await expect(page.getByText(ERROR_PAGE)).toHaveCount(0);
});

test('T-TASK-043 · E7 new: a double click raises one task', async ({ tenant, as, testId }) => {
  const title = uniqueName('Get three quotes for the blinds', testId);
  const page = await as('admin');
  await page.goto('/tasks');
  const d = await openNewTask(page);
  await field(d, 'title').fill(title);
  await field(d, 'assignedTo').selectOption(await roleId(tenant, 'proc'));
  await holdActions(page, 1_000);
  await d.getByRole('button', { name: 'Raise task' }).dblclick();
  const pending = d.getByRole('button', { name: 'Raising…' });
  await expect(pending).toBeVisible();
  await expect(pending).toBeDisabled();
  await expect(d.getByText('Task raised.', { exact: true })).toHaveCount(1);
  await expect.poll(() => countTitled(tenant, title)).toBe(1);
  // A fixed wait, on purpose: what is proved here is an absence — no second row from a
  // second action arriving after the first — and an absence has no event to wait on.
  // 1.5 s is longer than the held action (1 s) plus a round trip.
  await page.waitForTimeout(1_500);
  expect(await countTitled(tenant, title)).toBe(1);
  // and after a reload: one row on the list
  await page.reload();
  await expect(taskItem(page, title)).toHaveCount(1);
});

test.describe('a tenant of its own: Assign to and Project', () => {
  // Own tenant (the plan now reads `own` for these rows): Assign to, the Person filter and Project read the
  // tenant's principals and projects through one window of 200 each, alphabetical by email
  // (`tasks/page.tsx:64,66`; `identity/src/api/routes.ts:126`). The pooled tenant gains
  // principals and projects on every --reuse run, so a newly added one would in time fall
  // outside that window, and these tests would fail for the pool's size, not the product.
  test.describe.configure({ mode: 'default' });
  const own = ownTenantOnce('lookups', ['admin', 'manager', 'site']);

  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    await own();
  });

  test.afterEach(async ({}, testInfo) => {
    await cleanupTasks(await own(), testInfo);
  });

  test('T-TASK-006 · Raise a task', async ({ asUser, testId }) => {
    const tenant = await own();
    const project = await makeProject(tenant, testId);
    // the manager assigns to a site login on the same project's team (RPT-C-12)
    await onTeam(tenant, project.id, ['manager', 'site']);
    const site = await roleId(tenant, 'site');
    const manager = await roleId(tenant, 'manager');
    const today = await serverToday();
    const title = `Book the recce for Koramangala office fit-out · ${tagOf(testId)}`;

    const page = await asUser(userOf(tenant, 'manager'));
    await page.goto('/tasks');
    const d = await openNewTask(page);
    await field(d, 'title').fill(title);
    await field(d, 'assignedTo').selectOption(site);
    await field(d, 'projectId').selectOption(project.id);
    await field(d, 'dueDate').fill(addDays(today, 1));
    await field(d, 'priority').selectOption('high');
    await field(d, 'description').fill("Carry the laser measure and the client's floor plan");
    await d.getByRole('button', { name: 'Raise task' }).click();

    await expect(d.getByText('Task raised.', { exact: true })).toBeVisible();
    const li = taskItem(page, title);
    await expect(li).toHaveCount(1);
    await expect(li.locator('small')).toHaveText(userOf(tenant, 'site'));
    await expect(li.locator('span.due')).toHaveText('Tomorrow');

    const row = await taskTitled(tenant, title);
    expect(row['assigned_to']).toBe(site);
    expect(row['assigned_by']).toBe(manager);
    expect(row['project_id']).toBe(project.id);
    expect(row['due_text']).toBe(addDays(today, 1));
    expect(row['priority']).toBe('high');
    expect(row['status']).toBe('pending');
    expect(row['entity_type']).toBe('general');
    expect(row['version']).toBe(1);
    expect(row['description']).toBe("Carry the laser measure and the client's floor plan");

    // and after a reload
    await page.reload();
    await expect(li).toHaveCount(1);
    await expect(li.locator('small')).toHaveText(userOf(tenant, 'site'));
    await expect(li.locator('span.due')).toHaveText('Tomorrow');
  });

  test('T-TASK-021 · Assign to offers vendor and client logins', { tag: ['@bug'] }, async ({ asUser, testId }) => {
    const tenant = await own();
    const vendor = await vendorLogin(tenant, testId);
    const client = await clientLogin(tenant, testId);
    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto('/tasks');
    const personFilter = (await optionsOf(page.locator('#f-who'))).map(([, t]) => t);
    const d = await openNewTask(page);
    const assignTo = (await optionsOf(field(d, 'assignedTo'))).map(([, t]) => t);
    expect(assignTo).toContain(userOf(tenant, 'site'));

    const res = await api(userOf(tenant, 'admin')).post(TASKS, {
      title: uniqueName('Send the shop drawings for sign-off', testId),
      assignedTo: vendor.principalId,
    });

    await bug('CF-NEW-04', {
      symptom: async () => {
        expect(assignTo).toContain(vendor.email);
        expect(assignTo).toContain(client.email);
        expect(personFilter).toContain(vendor.email);
        expect(personFilter).toContain(client.email);
        expect(res.status).toBe(201);
      },
      fixed: async () => {
        expect(assignTo).not.toContain(vendor.email);
        expect(assignTo).not.toContain(client.email);
        expect(personFilter).not.toContain(vendor.email);
        expect(personFilter).not.toContain(client.email);
        expect(res.status).toBe(400);
      },
    });
  });

  test('T-TASK-031 · Assign a task to a newly invited person', async ({ asUser, testId }) => {
    const tenant = await own();
    const anjali = await inviteStaff(api(userOf(tenant, 'admin')), email('anjali', testId, 'navapath-interiors.example'), ['designer'], `Anjali Deshpande ${testId}`);
    const anjaliId = await principalId(tenant, anjali);
    const title = uniqueName('Share the mood board for the reception', testId);

    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto('/tasks');
    const d = await openNewTask(page);
    const offered = (await optionsOf(field(d, 'assignedTo'))).map(([, t]) => t);
    expect(offered).toContain(anjali);
    await field(d, 'title').fill(title);
    await field(d, 'assignedTo').selectOption(anjaliId);
    await d.getByRole('button', { name: 'Raise task' }).click();
    await expect(d.getByText('Task raised.', { exact: true })).toBeVisible();

    expect((await taskTitled(tenant, title))['assigned_to']).toBe(anjaliId);

    const hers = await asUser(anjali);
    await hers.goto('/tasks');
    await expect(taskItem(hers, title)).toHaveCount(1);
    await expect(taskItem(hers, title).locator('small')).toHaveText(anjali);
  });

  test('T-TASK-044 · E8 new: a refused raise wipes the form', { tag: ['@bug'] }, async ({ asUser, testId }) => {
    test.setTimeout(30_000);
    const tenant = await own();
    const project = await makeProject(tenant, testId);
    const site = await roleId(tenant, 'site');
    const today = await serverToday();
    const t301 = padTo(`Book the recce 301 · ${tagOf(testId)} `, 301);
    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto('/tasks');
    const d = await openNewTask(page);
    await field(d, 'title').fill(t301);
    await field(d, 'assignedTo').selectOption(site);
    await field(d, 'projectId').selectOption(project.id);
    await field(d, 'dueDate').fill(addDays(today, 2));
    await field(d, 'priority').selectOption('high');
    await field(d, 'description').fill('Carry the laser measure');
    await d.getByRole('button', { name: 'Raise task' }).click();

    await waitAnswered(page, d);
    // in both branches: no row
    expect(await countTitled(tenant, t301)).toBe(0);

    // CF-PRJ-12 masks CF-CRM-09 today: the page crashes before there is a form left to have
    // wiped. bug() runs the symptom while ANY listed ID is open, so once CF-PRJ-12 is fixed
    // and CF-CRM-09 is not, the symptom is CF-CRM-09's logged Actual. Once both are closed,
    // the refusal is shown and keeps everything typed.
    await bug(['CF-PRJ-12', 'CF-CRM-09'], {
      symptom: async () => {
        if (isOpen('CF-PRJ-12')) {
          await expectCrashPage(page);
          return;
        }
        await expectNoCrash(page);
        await expect(d.getByRole('alert')).toContainText('Nothing was saved.');
        expect({
          title: await field(d, 'title').inputValue(),
          assignedTo: await field(d, 'assignedTo').inputValue(),
          projectId: await field(d, 'projectId').inputValue(),
          dueDate: await field(d, 'dueDate').inputValue(),
          priority: await field(d, 'priority').inputValue(),
          description: await field(d, 'description').inputValue(),
        }).toEqual({ title: '', assignedTo: '', projectId: '', dueDate: '', priority: 'medium', description: '' });
      },
      fixed: async () => {
        await expectNoCrash(page);
        await expect(d.getByRole('alert')).toContainText('Nothing was saved.');
        const values = {
          title: await field(d, 'title').inputValue(),
          assignedTo: await field(d, 'assignedTo').inputValue(),
          projectId: await field(d, 'projectId').inputValue(),
          dueDate: await field(d, 'dueDate').inputValue(),
          priority: await field(d, 'priority').inputValue(),
          description: await field(d, 'description').inputValue(),
        };
        expect(values).toEqual({
          title: t301,
          assignedTo: site,
          projectId: project.id,
          dueDate: addDays(today, 2),
          priority: 'high',
          description: 'Carry the laser measure',
        });
      },
    });
  });
});
