import { expect, type Locator, type Page, type TestInfo } from '@playwright/test';
import { api, expectStatus, type Api } from '../support/api';
import { db, type Row } from '../support/db';
import { RUN } from '../support/env';
import { gstin, pan, uniqueCode, uniqueName } from '../support/ids';
import { PROVISION_WAIT_MS, portalLogin, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';

/**
 * Module-local helpers for T-TASK (`/tasks`).
 *
 * The pooled tenant is shared by every spec in this directory, run in
 * parallel and reused across runs, while the list is one tenant-wide window of
 * 50, open tasks first by due date. So every task a test writes carries the
 * test's tag (`<testId> · <RUN>`, from `uniqueName`), `cleanupTasks` deletes a
 * test's tasks after it, and `sweepStaleTasks` removes what earlier runs left,
 * so a new row is never pushed off page one by yesterday's overdue debris.
 *
 * Never choose "Completed" in the pooled tenant: CF-NEW-01 takes `/tasks` down
 * for the whole tenant. Completion tests get a tenant of their own.
 */

export interface TaskWire {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly entityType: string;
  readonly projectId: string | null;
  readonly assignedTo: string;
  readonly assignedBy: string;
  readonly dueDate: string | null;
  readonly priority: string;
  readonly status: string;
  readonly completedAt: string | null;
  readonly completedBy: string | null;
  readonly notes: string;
  readonly version: number;
}

export interface TaskList {
  readonly items: TaskWire[];
  readonly count: number;
  readonly nextCursor: string | null;
  readonly prevCursor: string | null;
  readonly summary: {
    readonly open: number;
    readonly dueToday: number;
    readonly overdue: number;
    readonly peopleWithOpenTasks: number;
    readonly overdueAssignees: string[];
    readonly dueTodayAssignees: string[];
    readonly entityTypes: string[];
  };
}

export const TASKS = '/api/v1/workflow/tasks';

/** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

/** The page-level "API unreachable" state (`UnreachableState`). */
export const UNREACHABLE = /We can.t reach Construct-O-Genie right now/;

/** The tag every task title of one test carries: what cleanup matches on. */
export function tagOf(testId: string): string {
  return `${testId} · ${RUN}`;
}

/** The server's "today": India's calendar, read from the database, never the browser's clock. */
export async function serverToday(): Promise<string> {
  return String(await db.value(`SELECT to_char((now() AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD')`));
}

/** `YYYY-MM-DD` plus n days, pure calendar arithmetic. */
export function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The due label's date, formatted exactly as `tasks/page.tsx` `shortDate` does. */
export function shortDate(iso: string): string {
  return new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', timeZone: 'Asia/Kolkata' }).format(
    new Date(`${iso}T00:00:00+05:30`),
  );
}

export function localPart(email: string): string {
  return email.split('@')[0] ?? email;
}

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

export async function principalId(tenant: Tenant, email: string): Promise<string> {
  return String(await db.value(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]));
}

export async function roleId(tenant: Tenant, role: Role): Promise<string> {
  return principalId(tenant, userOf(tenant, role));
}

// ------------------------------------------------------------ builders --

export interface NewTask {
  readonly title: string;
  readonly assignedTo: string;
  readonly description?: string;
  readonly entityType?: string;
  readonly projectId?: string;
  readonly dueDate?: string;
  readonly priority?: 'low' | 'medium' | 'high' | 'urgent';
  readonly notes?: string;
}

/** Raise a task through the API, as whoever `as` is. */
export async function raiseTask(as: Api, task: NewTask): Promise<TaskWire> {
  return expectStatus(await as.post<TaskWire>(TASKS, task), 201, `raise task "${task.title.slice(0, 60)}"`);
}

/** Edit a task through the API, carrying every field forward and changing only `patch`. */
export async function editTask(as: Api, task: TaskWire, patch: Partial<Pick<TaskWire, 'title' | 'notes' | 'priority' | 'status' | 'assignedTo' | 'description'>>): Promise<TaskWire> {
  const body = {
    title: task.title,
    assignedTo: task.assignedTo,
    priority: task.priority,
    status: task.status,
    ...(task.dueDate === null ? {} : { dueDate: task.dueDate }),
    ...(task.description === '' ? {} : { description: task.description }),
    ...(task.notes === '' ? {} : { notes: task.notes }),
    ...patch,
    expectedVersion: task.version,
  };
  return expectStatus(await as.patch<TaskWire>(`${TASKS}/${task.id}`, body), 200, `edit task ${task.id}`);
}

export async function cancelTask(as: Api, task: TaskWire): Promise<TaskWire> {
  return editTask(as, task, { status: 'cancelled' });
}

export async function taskRow(id: string): Promise<Row> {
  return db.one(`SELECT *, due_date::text AS due_text FROM workflow.tasks WHERE id = $1`, [id]);
}

export async function tasksTitled(tenant: Tenant, title: string): Promise<Row[]> {
  return db.many(`SELECT *, due_date::text AS due_text FROM workflow.tasks WHERE tenant_id = $1 AND title = $2`, [tenant.id, title]);
}

/** The one task with this title: fails, saying how many came back, if there is not exactly one. */
export async function taskTitled(tenant: Tenant, title: string): Promise<Row> {
  return db.one(`SELECT *, due_date::text AS due_text FROM workflow.tasks WHERE tenant_id = $1 AND title = $2`, [tenant.id, title]);
}

export async function countTitled(tenant: Tenant, title: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM workflow.tasks WHERE tenant_id = $1 AND title = $2`, [tenant.id, title]));
}

/** Rows whose title or description contains a fragment: what a refused write would have left. */
export async function countContaining(tenant: Tenant, fragment: string): Promise<number> {
  return Number(
    await db.value(
      `SELECT count(*)::int FROM workflow.tasks WHERE tenant_id = $1 AND (strpos(title, $2) > 0 OR strpos(description, $2) > 0)`,
      [tenant.id, fragment],
    ),
  );
}

async function deleteIds(tenant: Tenant, ids: readonly string[]): Promise<void> {
  const admin = api(userOf(tenant, 'admin'));
  for (const id of ids) {
    const res = await admin.del(`${TASKS}/${id}`);
    if (res.status !== 204 && res.status !== 404) throw new Error(`cleanup: DELETE task ${id} answered ${String(res.status)}`);
  }
}

/** Delete every task this test wrote to the pooled tenant (matched by its tag). */
export async function cleanupTasks(tenant: Tenant, testInfo: TestInfo): Promise<void> {
  const m = /^(T-[A-Z]+-\d{3})\b/.exec(testInfo.title);
  if (m?.[1] === undefined) return;
  const rows = await db.many(`SELECT id FROM workflow.tasks WHERE tenant_id = $1 AND strpos(title, $2) > 0`, [tenant.id, tagOf(m[1])]);
  await deleteIds(tenant, rows.map((r) => String(r['id'])));
}

/** Delete what earlier runs left in the pooled tenant: any task not tagged with this run. */
export async function sweepStaleTasks(tenant: Tenant): Promise<void> {
  const rows = await db.many(`SELECT id FROM workflow.tasks WHERE tenant_id = $1 AND strpos(title, $2) = 0`, [tenant.id, ` · ${RUN}`]);
  await deleteIds(tenant, rows.map((r) => String(r['id'])));
}

/** A project in the tenant, for the New task drawer's Project field. */
export async function makeProject(tenant: Tenant, testId: string): Promise<{ id: string; code: string; name: string }> {
  const admin = api(userOf(tenant, 'admin'));
  const code = uniqueCode('KOR', testId, 32);
  const name = uniqueName('Koramangala office fit-out', testId);
  const p = expectStatus(
    await admin.post<{ id: string; code: string; name: string }>('/api/v1/projects', {
      code,
      name,
      clientName: 'Prestige Estates Projects Limited',
    }),
    201,
    `create project ${code}`,
  );
  // ADR-0018: the scoped logins work on it as members
  await teamUp(p.id);
  return { id: p.id, code, name };
}

/**
 * Put these roles' logins on a project's team, as the administrator. "Assign to" offers a login without
 * `manage_users` itself and the people on its project teams (`/shell/colleagues`, RPT-C-12), so a manager assigns to
 * a site login they work with on a project.
 */
export async function onTeam(tenant: Tenant, projectId: string, roles: readonly Role[]): Promise<void> {
  const admin = api(userOf(tenant, 'admin'));
  for (const role of roles) {
    expectStatus(await admin.post(`/api/v1/projects/${projectId}/team`, { principalId: await roleId(tenant, role) }), 201, `${role} on the team`);
  }
}

/** A vendor-portal login in the tenant (a vendor record, then the invitation). */
export async function vendorLogin(tenant: Tenant, testId: string): Promise<{ email: string; principalId: string }> {
  const admin = api(userOf(tenant, 'admin'));
  const code = uniqueCode('VEN', testId, 40);
  const vendor = expectStatus(
    await admin.post<{ id: string }>('/api/v1/purchase-orders/vendors', {
      name: uniqueName('Sthambhika Structural Works', testId),
      code,
      gstin: gstin(`${testId}:${RUN}`),
      pan: pan(`${testId}:${RUN}`),
    }),
    201,
    `create vendor ${code}`,
  );
  return portalLogin(tenant, 'vendor', vendor.id, `Sthambhika ${uniqueCode('V', testId)}`);
}

/** A client-portal login in the tenant, linked to a fresh project. */
export async function clientLogin(tenant: Tenant, testId: string): Promise<{ email: string; principalId: string }> {
  const project = await makeProject(tenant, `${testId}c`);
  return portalLogin(tenant, 'client', project.id, `Anuvanshik ${uniqueCode('C', testId)}`);
}

/**
 * The timeout for a `beforeAll` that provisions an `ownTenantOnce` tenant. (A
 * test calling `freshTenant` needs nothing: the foundation adds the same wait to
 * that test's timeout.)
 *
 * Measured on 2026-10-01, uncontended: T-TASK-001, provisioning a tenant with
 * four roles, ran in 8.2 s end to end; T-TASK-057, provisioning one and
 * raising its 55 tasks, in 18.8 s. But the platform answers 409
 * past ten provisioning attempts a minute per API process
 * (`services/host/src/api/platform.ts:180-181`), every module's run shares that
 * ceiling, and `provisionTenant` then waits 7 s and retries, up to 40 times:
 * `PROVISION_WAIT_MS`, 280 s. The hook gets that worst case plus a minute for
 * the uncontended work.
 */
export const PROVISION = PROVISION_WAIT_MS + 60_000;

/**
 * A tenant of this spec's own, provisioned once per worker: for tests that
 * read it (an empty tenant; a tenant holding 55 tasks), or that must not
 * depend on the pooled tenant's size or its parallel writers. Provision it in
 * the describe's `beforeAll` under `PROVISION`, so every test keeps the default
 * timeout. The worker index keeps the slug unique if a worker restarts after a
 * failure (and a restarted worker provisions again, in its own `beforeAll`).
 */
export function ownTenantOnce(label: string, roles: readonly Role[], seed?: (tenant: Tenant) => Promise<void>): () => Promise<Tenant> {
  let made: Promise<Tenant> | null = null;
  return () => {
    made ??= (async () => {
      const tenant = await provisionTenant(`tasks ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
      if (seed !== undefined) await seed(tenant);
      return tenant;
    })();
    return made;
  };
}

// ------------------------------------------------------------ the page --

/** The list's row for a task, by its exact title. */
export function taskItem(page: Page, title: string): Locator {
  return page.locator('ul.list.tasks > li').filter({ has: page.locator('summary').getByText(title, { exact: true }) });
}

/** Expand a row's `<details>` and return the row. */
export async function openTask(page: Page, title: string): Promise<Locator> {
  const li = taskItem(page, title);
  await expect(li).toHaveCount(1);
  await li.locator('summary').click();
  await expect(li.locator('details')).toHaveAttribute('open', '');
  return li;
}

/** A control inside a scope by its form name: every row's form reuses the same ids, so labels are ambiguous. */
export function field(scope: Locator, name: string): Locator {
  return scope.locator(`[name="${name}"]`);
}

export function drawer(page: Page): Locator {
  return page.getByRole('dialog', { name: 'New task' });
}

/** The header's "New task" (not the empty state's). */
export function headerNewTask(page: Page): Locator {
  return page.locator('header.pgh').getByRole('button', { name: 'New task' });
}

export async function openNewTask(page: Page): Promise<Locator> {
  await headerNewTask(page).click();
  const d = drawer(page);
  await expect(d).toBeVisible();
  return d;
}

export function stat(page: Page, label: string): Locator {
  return page.locator('.stat').filter({ has: page.locator('.l').getByText(label, { exact: true }) });
}

/** Wait until a submitted form has answered: its refusal banner, or Next's error page. */
export async function waitAnswered(page: Page, scope: Locator): Promise<void> {
  await expect(scope.getByRole('alert').or(page.getByText(ERROR_PAGE))).toBeVisible();
}

/**
 * Fail, naming the crash, if a refused input was thrown out of the server
 * action and the page replaced by Next's error page (the report's root cause 3).
 */
export async function expectNoCrash(page: Page): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), "the server action threw: the page was replaced by Next's error page").toBe(0);
}

/**
 * CF-PRJ-12's symptom, as logged: the server action threw (the contract's
 * client validates the body before sending it, `packages/contracts/src/api/client.ts:152`,
 * and the ZodError escapes the action), and Next's error page replaced the page.
 */
export async function expectCrashPage(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).toBeVisible();
  await expect(page.getByText('A server error occurred.', { exact: false })).toBeVisible();
}

/** Every task in a tenant: an own tenant's precondition is that it holds none but the test's. */
export async function taskCount(tenant: Tenant): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM workflow.tasks WHERE tenant_id = $1`, [tenant.id]));
}

/** Both: wait for the answer, then insist it was not the crash. */
export async function expectAnswered(page: Page, scope: Locator): Promise<void> {
  await waitAnswered(page, scope);
  await expectNoCrash(page);
}

/** The options of a select, as `[value, text]`. */
export async function optionsOf(select: Locator): Promise<Array<[string, string]>> {
  return select.locator('option').evaluateAll((els) => els.map((e) => [(e as HTMLOptionElement).value, (e.textContent ?? '').trim()] as [string, string]));
}

/** Every row title on the list, in order. */
export async function listedTitles(page: Page): Promise<string[]> {
  return page.locator('ul.list.tasks > li summary').allTextContents();
}

/** Hold every server-action POST to `/tasks` for `ms`, so a pending state can be seen (E7). */
export async function holdActions(page: Page, ms = 1_000): Promise<void> {
  await page.route(
    (url) => url.pathname === '/tasks',
    async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, ms));
      await route.continue();
    },
  );
}

/** A string of exactly `length` characters that starts with `head`. */
export function padTo(head: string, length: number, fill = 'x'): string {
  if (head.length > length) throw new Error(`head is already ${String(head.length)} characters`);
  return head + fill.repeat(length - head.length);
}
