import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import {
  PATH,
  SEEDED,
  UNREACHABLE,
  alertIn,
  bareTenant,
  crashInstance,
  doubleSubmit,
  expectAnswered,
  field,
  force,
  formBy,
  linksOf,
  makeProject,
  mineTenant,
  n01,
  okIn,
  ownTenant,
  pressRefused,
  sharedPortalLogin,
  submitOf,
  tamperValue,
  userOf,
  tid,
} from './_helpers-b';

/** T-SET: Settings › Client access (`settings/client-access/page.tsx`, `GrantClientProjectForm`, `grantClientProject`). */

const pager = (page: Page) => page.locator('.pager .count');
const rows = (page: Page) => page.locator('table.tbl tbody tr');
const rowOf = (page: Page, email: string) => rows(page).filter({ has: page.locator('td', { hasText: email }) });

async function grantForm(page: Page, email: string): Promise<Locator> {
  const row = rowOf(page, email);
  await expect(row).toHaveCount(1);
  return formBy(row, 'Give access');
}

test('T-SET-137 · L1 client access: no client logins', async ({ asUser }) => {
  const bare = await bareTenant();
  const page = await asUser(userOf(bare, 'admin'));
  await page.goto(PATH.clientAccess);
  await expect(page.locator('h2.ct', { hasText: 'Client logins — 0' })).toBeVisible();
  await expect(page.getByText('No client logins', { exact: true })).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
});

test('T-SET-138 · L5 client access: the pager', async ({ asUser }) => {
  const own = await ownTenant();
  const page = await asUser(userOf(own, 'admin'));
  await page.goto(PATH.clientAccess);
  await expect(page.locator('h2.ct', { hasText: `Client logins — ${String(SEEDED.clients)}` })).toBeVisible();
  await expect(pager(page)).toHaveText('Showing 1–50 of 51 client logins');
  await expect(rows(page)).toHaveCount(50);
  await page.getByRole('link', { name: 'Next page' }).click();
  await expect(pager(page)).toHaveText('Showing 51–51 of 51 client logins');
  await expect(rows(page)).toHaveCount(1);
});

test('T-SET-140 · L7 client access: a failed read', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.clientAccess);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByText('No client logins', { exact: true })).toHaveCount(0);
});

// 247, 248, 251, 252 — plan deviation: `pool` → the worker's own tenant. The
// Project choice is read through `listProjects?limit=200`, and the pool gathers
// projects from both halves of this module on every run, so a new project can
// fall outside that window (review rule 5).

test('T-SET-247 · E1 client grant: no project chosen', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const client = await sharedPortalLogin(mine, 'client');
  await makeProject(mine, tid(testId)); // with no project at all the row draws "No projects to grant" instead of the form
  const before = (await linkCount(mine.id, client.id));
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.clientAccess);
  const form = await grantForm(page, client.email);
  await force(form);
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A client and a project are required.');
  await expect(alertIn(form)).toContainText('Nothing was saved.');
  expect((await linkCount(mine.id, client.id))).toBe(before);
  await page.reload();
  await expect(rowOf(page, client.email)).toHaveCount(1);
  expect((await linkCount(mine.id, client.id))).toBe(before);
});

test('T-SET-248 · E2 client grant: a project id that is not a uuid', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const client = await sharedPortalLogin(mine, 'client');
  const project = await makeProject(mine, tid(testId));
  const before = (await linkCount(mine.id, client.id));
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.clientAccess);
  const form = await grantForm(page, client.email);
  const select = field(form, 'projectId');
  await select.selectOption(project.id);
  await tamperValue(select.locator(`option[value="${project.id}"]`), 'SAN-01');
  expect(await select.inputValue()).toBe('SAN-01');
  await submitOf(form).click();
  await crashInstance(page, form, {
    refusal: 'project',
    unchanged: async () => {
      expect((await linkCount(mine.id, client.id))).toBe(before);
    },
  });
});

test('T-SET-249 · E4 client grant: without `manage_users`', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const client = await sharedPortalLogin(tenant, 'client');
  const project = await makeProject(tenant, tid(testId));
  for (const role of ['finance', 'zero'] as const) {
    const res = await apiAs(role).post(`/api/v1/settings/client-accounts/${client.id}/projects`, { projectId: project.id });
    expect(res.status, `${role}: POST client-accounts/:id/projects`).toBe(403);
  }
  expect(await linksOf(tenant, client.id, 'client', project.id)).toBe(0);

  const finance = await as('finance');
  await n01(
    finance,
    PATH.clientAccess,
    'Give access',
    'Refused',
    async () => {
    const form = await grantForm(finance, client.email);
    await field(form, 'projectId').selectOption(project.id);
    await pressRefused(finance, form, 'You cannot change who sees what.');
    },
    1,
    // counted in the shared login's own row: the pool's list grows under both halves of this module
    (p) => rowOf(p, client.email),
  );
  const zero = await as('zero');
  // outOfReach checks the module first: zero-role lacks `client_billing`
  await n01(
    zero,
    PATH.clientAccess,
    'Give access',
    'Not here',
    async () => {
    const form = await grantForm(zero, client.email);
    await field(form, 'projectId').selectOption(project.id);
    await pressRefused(zero, form, 'You cannot change who sees what.');
    },
    1,
    // counted in the shared login's own row: the pool's list grows under both halves of this module
    (p) => rowOf(p, client.email),
  );
  expect(await linksOf(tenant, client.id, 'client', project.id)).toBe(0);
});

test('T-SET-250 · E5 client grant: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.clientAccess);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Give access' })).toHaveCount(0);
});

test('T-SET-251 · E6 client grant: two tabs grant the same project', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const client = await sharedPortalLogin(mine, 'client');
  const project = await makeProject(mine, tid(testId));
  const a = await asUser(userOf(mine, 'admin'));
  const b = await asUser(userOf(mine, 'admin'));
  await a.goto(PATH.clientAccess);
  await b.goto(PATH.clientAccess);
  const formA = await grantForm(a, client.email);
  const formB = await grantForm(b, client.email);
  await field(formA, 'projectId').selectOption(project.id);
  await field(formB, 'projectId').selectOption(project.id);
  await submitOf(formA).click();
  await expect(okIn(formA)).toHaveText('Done. They see it on their next request.');
  await submitOf(formB).click();
  await expectAnswered(b, formB);
  // the link is unique on (principal, kind, subject), and granting what is already granted is a no-op
  await expect(okIn(formB)).toHaveText('Done. They see it on their next request.');
  expect(await linksOf(mine, client.id, 'client', project.id)).toBe(1);
  await a.reload();
  const row = rowOf(a, client.email);
  await expect(row.getByRole('button', { name: `Revoke ${project.name}` })).toHaveCount(1);
});

test('T-SET-252 · E7 client grant: a double click', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const client = await sharedPortalLogin(mine, 'client');
  const project = await makeProject(mine, tid(testId));
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.clientAccess);
  const form = await grantForm(page, client.email);
  await field(form, 'projectId').selectOption(project.id);
  const sent = await doubleSubmit(page, form, PATH.clientAccess, 'Granting…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toHaveText('Done. They see it on their next request.');
  expect(sent()).toBe(1);
  expect(await linksOf(mine, client.id, 'client', project.id)).toBe(1);
  await page.reload();
  await expect(rowOf(page, client.email).getByRole('button', { name: `Revoke ${project.name}` })).toHaveCount(1);
});

async function linkCount(tenantId: string, principal: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenantId, principal]));
}
