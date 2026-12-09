import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, type Api } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { uniqueName } from '../support/ids';
import { tenantFor, type Tenant } from '../support/tenants';
import {
  PROVISION,
  TASKS,
  UNREACHABLE,
  addDays,
  cancelTask,
  cleanupTasks,
  field,
  headerNewTask,
  listedTitles,
  localPart,
  openNewTask,
  optionsOf,
  ownTenantOnce,
  raiseTask,
  roleId,
  serverToday,
  shortDate,
  stat,
  sweepStaleTasks,
  taskCount,
  taskItem,
  userOf,
  type TaskList,
  makeProject,
  onTeam,
} from './_helpers';

/** T-TASK: the Tasks list — rendering per role, order, due labels, filters, Today. */

test.beforeAll(async ({}, testInfo) => {
  await sweepStaleTasks(tenantFor(testInfo));
});

test.afterEach(async ({ tenant }, testInfo) => {
  await cleanupTasks(tenant, testInfo);
});

async function titlesWhere(tenant: Tenant, titles: readonly string[]): Promise<Array<Record<string, unknown>>> {
  return db.many(`SELECT title, assigned_to, entity_type FROM workflow.tasks WHERE tenant_id = $1 AND title = ANY($2::text[])`, [tenant.id, [...titles]]);
}

/** The chips' count: `Filtered by N of M`. */
async function chipsCount(page: Page): Promise<{ shown: number; of: number }> {
  const text = (await page.locator('.chips .chips-l').textContent()) ?? '';
  const m = /Filtered by (\d+) of (\d+)/.exec(text);
  if (m?.[1] === undefined || m[2] === undefined) throw new Error(`no chip count in "${text}"`);
  return { shown: Number(m[1]), of: Number(m[2]) };
}

const sorted = (xs: readonly string[]): string[] => [...xs].sort();

test('T-TASK-003 · Tasks renders for site staff', async ({ tenant, as, apiAs, testId }) => {
  const t = await raiseTask(apiAs('admin'), { title: uniqueName('Check the scaffolding tags', testId), assignedTo: await roleId(tenant, 'site') });
  const page = await as('site');
  await page.goto('/');
  await page.getByRole('link', { name: 'All tasks' }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.locator('ul.list.tasks')).toBeVisible();
  await expect(taskItem(page, t.title)).toHaveCount(1);
  await expect(headerNewTask(page)).toBeVisible();
});

test('T-TASK-004 · Tasks for a login with no role', { tag: ['@bug'] }, async ({ as }) => {
  const page = await as('zero');
  await page.goto('/tasks');
  await bug('N-01', {
    symptom: async () => {
      await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();
      await expect(headerNewTask(page)).toBeVisible();
    },
    fixed: async () => {
      await expect(page.getByText('Not here', { exact: true }).first()).toBeVisible();
      await expect(page.getByRole('button', { name: 'New task' })).toHaveCount(0);
    },
  });
});

test('T-TASK-022 · The list shows open tasks first ("Open first")', async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  const site = await roleId(tenant, 'site');
  const cancelled = await raiseTask(admin, { title: uniqueName('Cancelled: order the reception sofa', testId), assignedTo: site });
  await cancelTask(admin, cancelled);
  const p1 = await raiseTask(admin, { title: uniqueName('Pending: fix the pantry tap', testId), assignedTo: site });
  const p2 = await raiseTask(admin, { title: uniqueName('Pending: seal the wet area', testId), assignedTo: site });

  const page = await as('admin');
  await page.goto('/tasks');
  await expect(page.locator('.toolbar .showing')).toHaveText('Open first');
  const titles = await listedTitles(page);
  const at = (t: string) => titles.indexOf(t);
  expect(at(cancelled.title)).toBeGreaterThanOrEqual(0);
  expect(at(p1.title)).toBeGreaterThanOrEqual(0);
  expect(at(p2.title)).toBeGreaterThanOrEqual(0);
  expect(at(p1.title)).toBeLessThan(at(cancelled.title));
  expect(at(p2.title)).toBeLessThan(at(cancelled.title));
  // and no open row anywhere after a closed one
  const muted = await page.locator('ul.list.tasks > li').evaluateAll((els) => els.map((e) => e.classList.contains('muted')));
  const firstClosed = muted.indexOf(true);
  if (firstClosed >= 0) expect(muted.slice(firstClosed).every(Boolean)).toBe(true);
});

test('T-TASK-023 · Due labels follow the server\'s IST date', async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  const engineer = await roleId(tenant, 'engineer');
  const today = await serverToday();
  const cases = [
    { offset: 0, label: 'Today', today: true },
    { offset: 1, label: 'Tomorrow', today: false },
    { offset: -3, label: `Overdue · ${shortDate(addDays(today, -3))}`, today: false },
    { offset: 10, label: shortDate(addDays(today, 10)), today: false },
  ];
  const made = [];
  for (const c of cases) {
    made.push(await raiseTask(admin, { title: uniqueName(`Inspect the tiling, day ${String(c.offset)}`, testId), assignedTo: engineer, dueDate: addDays(today, c.offset) }));
  }
  const page = await as('admin');
  await page.goto('/tasks');
  for (const [i, c] of cases.entries()) {
    const t = made[i];
    if (t === undefined) throw new Error('builder');
    const due = taskItem(page, t.title).locator('span.due');
    await expect(due).toHaveText(c.label);
    if (c.today) await expect(due).toHaveClass('due today');
    else await expect(due).toHaveClass('due');
    const row = await db.one(`SELECT due_date::text AS d FROM workflow.tasks WHERE id = $1`, [t.id]);
    expect(row['d']).toBe(addDays(today, c.offset));
  }
});

async function leadTaskFor(tenant: Tenant, as: Api, testId: string): Promise<string> {
  const manager = await roleId(tenant, 'manager');
  await raiseTask(as, { title: uniqueName('Send the design fee proposal', testId), assignedTo: manager, entityType: 'lead' });
  return manager;
}

test('T-TASK-026 · A filter chip\'s × removes only that filter', async ({ tenant, as, apiAs, testId }) => {
  const manager = await leadTaskFor(tenant, apiAs('admin'), testId);
  const page = await as('admin');
  await page.goto('/tasks');
  await page.locator('#f-who').selectOption(manager);
  await expect(page).toHaveURL(new RegExp(`person=${manager}`));
  await page.locator('#f-kind').selectOption('lead');
  await expect(page).toHaveURL(new RegExp(`/tasks\\?person=${manager}&about=lead$`));
  await expect(page.locator('.chips a.chip')).toHaveCount(2);
  await page.getByRole('link', { name: 'About Lead, remove this filter' }).click();
  await expect(page).toHaveURL(new RegExp(`/tasks\\?person=${manager}$`));
  await expect(page.locator('.chips a.chip')).toHaveCount(1);
  await expect(page.locator('.chips a.chip')).toContainText('Person');
});

test('T-TASK-027 · Clear all', async ({ tenant, as, apiAs, testId }) => {
  const manager = await leadTaskFor(tenant, apiAs('admin'), testId);
  const page = await as('admin');
  await page.goto(`/tasks?person=${manager}&about=lead`);
  await expect(page.locator('.chips a.chip')).toHaveCount(2);
  await page.locator('.chips').getByRole('link', { name: 'Clear all' }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.locator('.chips a.chip')).toHaveCount(0);
});

test('T-TASK-028 · The "Approvals" sub-tab', async ({ as }) => {
  const page = await as('admin');
  await page.goto('/tasks');
  await page.getByRole('navigation', { name: 'Views' }).getByRole('link', { name: 'Approvals', exact: true }).click();
  await expect(page).toHaveURL(/\/approvals$/);
});

test('T-TASK-054 · L1: filters that match nothing', async ({ tenant, as }) => {
  const designer = await roleId(tenant, 'designer');
  const designerEmail = userOf(tenant, 'designer');
  const page = await as('admin');
  await page.goto(`/tasks?person=${designer}&about=lead`);
  await expect(page.getByText('No tasks match', { exact: true })).toBeVisible();
  await expect(page.locator('.empty.filtered')).toContainText(`Person “${designerEmail}” and About “Lead” matched nothing.`);
});

test('T-TASK-055 · L2: Tasks has no search', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  const site = await roleId(tenant, 'site');
  const recce = await raiseTask(admin, { title: uniqueName('Book the recce for HSR Layout office', testId), assignedTo: site });
  const other = await raiseTask(admin, { title: uniqueName('Send the tile quotation', testId), assignedTo: site });
  const page = await as('admin');
  await page.goto('/tasks');
  const toolbar = page.locator('.toolbar').filter({ has: page.locator('#f-who') });
  await expect(toolbar).toBeVisible();
  await bug('D-19', {
    symptom: async () => {
      await expect(toolbar.locator('input')).toHaveCount(0);
      await expect(toolbar.getByRole('searchbox')).toHaveCount(0);
      const labels = await toolbar.locator('label').allTextContents();
      expect(labels).toEqual(['Person', 'About']);
    },
    fixed: async () => {
      const search = toolbar.getByRole('searchbox').or(toolbar.locator('input[type="search"], input[name="q"], input[name="search"]')).first();
      await search.fill('recce');
      await search.press('Enter');
      await expect(taskItem(page, recce.title)).toHaveCount(1);
      await expect(taskItem(page, other.title)).toHaveCount(0);
      const titles = await listedTitles(page);
      expect(titles.every((t) => /recce/i.test(t))).toBe(true);
    },
  });
});

test('T-TASK-056 · L3: Person and About combined', async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  const site = await roleId(tenant, 'site');
  const lead = await raiseTask(admin, { title: uniqueName('Meet the lead at the Whitefield site', testId), assignedTo: site, entityType: 'lead' });
  await raiseTask(admin, { title: uniqueName('Check the site first-aid kit', testId), assignedTo: site });

  const page = await as('admin');
  await page.goto('/tasks');
  await page.locator('#f-who').selectOption(site);
  await expect(page).toHaveURL(new RegExp(`person=${site}`));
  await page.locator('#f-kind').selectOption('lead');
  await expect(page).toHaveURL(new RegExp(`/tasks\\?person=${site}&about=lead$`));
  // what the screen shows: one row, two chips, and a pager marked as filtered from the total
  await expect(page.locator('ul.list.tasks > li')).toHaveCount(1);
  await expect(taskItem(page, lead.title)).toHaveCount(1);
  await expect(page.locator('.chips a.chip')).toHaveCount(2);
  const { shown, of } = await chipsCount(page);
  expect(shown).toBe(1);
  await expect(page.locator('.pager .count')).toHaveText(`Showing 1–1 of 1 task filtered from ${String(of)}`);

  // A proxy for the plan's "the API is called with assignedTo and entityType": the page
  // makes that call from the Next server (`tasks/page.tsx:53-61`), where the browser cannot
  // see it. So the same query is sent here and must answer the same one row the screen shows.
  const res = await admin.get<TaskList>(`${TASKS}?assignedTo=${site}&entityType=lead`);
  expect(res.status).toBe(200);
  expect(res.body.count).toBe(1);
  expect(res.body.items.map((t) => t.id)).toEqual([lead.id]);
});

test('T-TASK-060 · L6: a new task appears among the open ones', async ({ tenant, as, apiAs, testId }) => {
  const admin = apiAs('admin');
  const site = await roleId(tenant, 'site');
  const old = await raiseTask(admin, { title: uniqueName('Cancelled: order the brass handles', testId), assignedTo: site });
  await cancelTask(admin, old);
  const title = uniqueName('Hand over the pantry keys', testId);
  const today = await serverToday();

  const page = await as('admin');
  await page.goto('/tasks');
  const d = await openNewTask(page);
  await field(d, 'title').fill(title);
  await field(d, 'assignedTo').selectOption(site);
  await field(d, 'dueDate').fill(today);
  await d.getByRole('button', { name: 'Raise task' }).click();
  await expect(d.getByText('Task raised.', { exact: true })).toBeVisible();

  await expect(taskItem(page, title)).toHaveCount(1);
  await expect(taskItem(page, title).locator('span.due')).toHaveText('Today');
  const titles = await listedTitles(page);
  const muted = await page.locator('ul.list.tasks > li').evaluateAll((els) => els.map((e) => e.classList.contains('muted')));
  const mine = titles.indexOf(title);
  const firstClosed = muted.indexOf(true);
  expect(firstClosed).toBeGreaterThanOrEqual(0);
  expect(mine).toBeLessThan(firstClosed);

  // and after a reload: still there, still among the open ones
  await page.reload();
  await expect(taskItem(page, title)).toHaveCount(1);
  await expect(taskItem(page, title).locator('span.due')).toHaveText('Today');
  const afterTitles = await listedTitles(page);
  const afterMuted = await page.locator('ul.list.tasks > li').evaluateAll((els) => els.map((e) => e.classList.contains('muted')));
  expect(afterTitles.indexOf(title)).toBeLessThan(afterMuted.indexOf(true));
});

test('T-TASK-061 · L7: a failed read is not "Nothing here yet"', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto('/tasks');
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByText('Nothing here yet', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Nothing to do', { exact: true })).toHaveCount(0);
});

test.describe('a tenant of its own: exact counts and the whole directory', () => {
  // Own tenant (the plan now reads `own` for these rows). The pooled tenant is written by every spec of this
  // module in parallel, so its tenant-wide figures move while a test reads them, and it
  // gains principals on every --reuse run. These tests assert exactly, once:
  // - T-TASK-002: finance's list equals admin's, row for row;
  // - T-TASK-024 and T-TASK-025: the plan's "3 of 7" and "only that task";
  // - T-TASK-030: Today's first five open tasks, and the Due today stat;
  // - T-TASK-062: every staff login in the tenant, which Assign to reads through a window of
  //   200 principals alphabetical by email (`tasks/page.tsx:64`).
  // Tests here run in order in one worker, and the afterEach empties the tenant after each,
  // so each starts on a tenant holding no tasks (each checks that first).
  test.describe.configure({ mode: 'default' });
  const own = ownTenantOnce('counts', ['admin', 'finance', 'site', 'proc', 'engineer', 'designer', 'manager', 'sales']);

  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    await own();
  });

  test.afterEach(async ({}, testInfo) => {
    await cleanupTasks(await own(), testInfo);
  });

  test('T-TASK-002 · Tasks renders for finance', async ({ asUser, testId }) => {
    const tenant = await own();
    expect(await taskCount(tenant)).toBe(0);
    const admin = api(userOf(tenant, 'admin'));
    const mine = await raiseTask(admin, { title: uniqueName('Reconcile the site imprest', testId), assignedTo: await roleId(tenant, 'finance') });
    // and someone else's, so "the same list" includes a task that is not finance's own
    const theirs = await raiseTask(admin, { title: uniqueName('Photograph the ceiling voids', testId), assignedTo: await roleId(tenant, 'site') });

    const page = await asUser(userOf(tenant, 'finance'));
    await page.goto('/approvals');
    await page.getByRole('navigation', { name: 'Views' }).getByRole('link', { name: 'Tasks', exact: true }).click();
    await expect(page).toHaveURL(/\/tasks$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Tasks' })).toBeVisible();

    const adminPage = await asUser(userOf(tenant, 'admin'));
    await adminPage.goto('/tasks');
    const financeSees = await listedTitles(page);
    expect(financeSees).toContain(mine.title);
    expect(sorted(financeSees)).toEqual(sorted([mine.title, theirs.title]));
    expect(financeSees).toEqual(await listedTitles(adminPage));
  });

  test('T-TASK-024 · Filter by Person', async ({ asUser, testId }) => {
    const tenant = await own();
    expect(await taskCount(tenant)).toBe(0);
    const admin = api(userOf(tenant, 'admin'));
    const site = await roleId(tenant, 'site');
    const mine = [];
    for (const what of ['Check the ceiling grid', 'Photograph the MEP rough-in', 'Collect the delivery challans']) {
      mine.push(await raiseTask(admin, { title: uniqueName(what, testId), assignedTo: site }));
    }
    for (const [what, role] of [['Price the loose furniture', 'proc'], ['Draft the snag list', 'engineer'], ['Revise the lighting layout', 'designer'], ['Prepare the RA bill', 'finance']] as const) {
      await raiseTask(admin, { title: uniqueName(what, testId), assignedTo: await roleId(tenant, role) });
    }
    const siteEmail = userOf(tenant, 'site');

    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto('/tasks');
    await page.locator('#f-who').selectOption(site);
    await expect(page).toHaveURL(new RegExp(`/tasks\\?person=${site}$`));
    const chip = page.locator('.chips a.chip');
    await expect(chip).toHaveCount(1);
    await expect(chip).toHaveAttribute('aria-label', `Person ${siteEmail}, remove this filter`);
    await expect(chip).toContainText(`Person ${siteEmail}`);
    await expect(page.locator('.chips .chips-l')).toContainText('Filtered by 3 of 7');

    const titles = await listedTitles(page);
    expect(sorted(titles)).toEqual(sorted(mine.map((t) => t.title)));
    const emails = await page.locator('ul.list.tasks > li small').allTextContents();
    expect(emails).toEqual([siteEmail, siteEmail, siteEmail]);
    const rows = await titlesWhere(tenant, titles);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r['assigned_to'] === site)).toBe(true);
  });

  test('T-TASK-025 · Filter by About', async ({ asUser, testId }) => {
    const tenant = await own();
    expect(await taskCount(tenant)).toBe(0);
    const admin = api(userOf(tenant, 'admin'));
    const manager = await roleId(tenant, 'manager');
    const lead = await raiseTask(admin, { title: uniqueName('Call back Prestige about the site visit', testId), assignedTo: manager, entityType: 'lead' });
    // a task about nothing in particular, for the filter to leave out
    await raiseTask(admin, { title: uniqueName('Book the recce for the Prestige site', testId), assignedTo: manager });

    const page = await asUser(userOf(tenant, 'admin'));
    await page.goto('/tasks');
    await page.locator('#f-kind').selectOption({ label: 'Lead' });
    await expect(page).toHaveURL(/\/tasks\?about=lead$/);
    const chip = page.locator('.chips a.chip');
    await expect(chip).toHaveCount(1);
    await expect(chip).toContainText('About Lead');
    await expect(page.locator('ul.list.tasks > li')).toHaveCount(1);
    expect(await listedTitles(page)).toEqual([lead.title]);
    const rows = await titlesWhere(tenant, [lead.title]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.['entity_type']).toBe('lead');
  });

  test('T-TASK-030 · Raise a task, then see it on the assignee\'s Today', { tag: ['@bug'] }, async ({ asUser, testId }) => {
    const tenant = await own();
    expect(await taskCount(tenant)).toBe(0);
    const title = uniqueName('Collect site keys from security', testId);
    // the manager assigns to a site login on the same project's team (RPT-C-12)
    await onTeam(tenant, (await makeProject(tenant, testId)).id, ['manager', 'site']);
    const site = await roleId(tenant, 'site');
    const today = await serverToday();
    const manager = await asUser(userOf(tenant, 'manager'));
    await manager.goto('/tasks');
    const d = await openNewTask(manager);
    await field(d, 'title').fill(title);
    await field(d, 'assignedTo').selectOption(site);
    await field(d, 'dueDate').fill(today);
    await d.getByRole('button', { name: 'Raise task' }).click();
    await expect(d.getByText('Task raised.', { exact: true })).toBeVisible();
    // Five overdue tasks of someone else's, raised by the same manager: a "Your day" that is the
    // viewer's still lists site's task; one that is the tenant's first five open tasks does not.
    const engineer = await roleId(tenant, 'engineer');
    const theirs: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const t = await raiseTask(api(userOf(tenant, 'manager')), { title: uniqueName(`Engineer's overdue check ${String(i)}`, testId), assignedTo: engineer, dueDate: addDays(today, -1) });
      theirs.push(t.title);
    }

    const page = await asUser(userOf(tenant, 'site'));
    await page.goto('/');
    const yourDay = page.locator('section, .card').filter({ has: page.getByRole('heading', { name: 'Your day' }) }).last();
    await expect(yourDay).toBeVisible();
    const listed = await yourDay.locator('ul.list.day > li a').allTextContents();

    await bug('CF-RG-01', {
      symptom: async () => {
        // the tenant's first five open tasks, overdue first: all of them the engineer's
        expect(listed).not.toContain(title);
        expect(sorted(listed)).toEqual(sorted(theirs));
      },
      fixed: async () => {
        expect(listed).toContain(title);
        for (const t of theirs) expect(listed).not.toContain(t);
      },
    });

    // plainly: the Due today stat on /tasks counts it, and names site
    await page.goto('/tasks');
    await expect(stat(page, 'Due today').locator('.v')).toHaveText('1');
    await expect(stat(page, 'Due today').locator('.n')).toHaveText(localPart(userOf(tenant, 'site')));
  });

  test('T-TASK-062 · The directory of addresses is open to any staff login', { tag: ['@bug'] }, async ({ asUser }) => {
    const tenant = await own();
    const page = await asUser(userOf(tenant, 'sales'));
    await page.goto('/tasks');
    const d = await openNewTask(page);
    const offered = (await optionsOf(field(d, 'assignedTo'))).map(([, t]) => t).filter((t) => t !== 'Choose…');
    // every staff login of the tenant — portal logins are CF-NEW-04's, and are not in scope here
    const everyone = (
      await db.many(`SELECT email FROM identity.principals WHERE tenant_id = $1 AND kind = 'staff' AND disabled_at IS NULL`, [tenant.id])
    ).map((r) => String(r['email']));
    expect(everyone).toHaveLength(8);
    const directory = await api(userOf(tenant, 'sales')).get('/api/v1/identity/principals?limit=200');

    await bug('RPT-C-12', {
      symptom: async () => {
        expect(directory.status).toBe(200);
        // this tenant has no portal logins, so what sales is offered is exactly every staff login
        expect(sorted(offered)).toEqual(sorted(everyone));
      },
      fixed: async () => {
        expect(directory.status).toBe(403);
        expect(offered).not.toEqual(expect.arrayContaining(everyone));
      },
    });
  });
});
