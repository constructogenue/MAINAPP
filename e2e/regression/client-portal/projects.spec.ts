import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { db } from '../support/db';
import {
  CP,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  WHOAMI_500_TITLE,
  asClient,
  clientLogin,
  expectApiNotThrottled,
  linkProject,
  linkedProjects,
  makeProject,
  open,
  refusalText,

  type PortalProject,
} from './_helpers';

/** T-CP-001 to 005: Your projects (`/`, SCR-003, CTL-332). */

const ELIZABETH = 'elizabeth.kuriakose@anuvanshik-lifesciences.example';

test('T-CP-001 · Your projects renders for a client login', async ({ asUser }) => {
  const anu = await db.one(
    `SELECT p.id::text AS id, p.tenant_id::text AS tenant_id, p.name, p.code FROM projects.projects p JOIN tenancy.tenants t ON t.id = p.tenant_id
      WHERE t.slug = 'bhitarang-interiors' AND p.code = 'ANU-01'`,
  );
  // the last report FILED: a draft is the site's own until it is filed (RPT-A-8), and the client is told of filed days only
  const last = await db.value(
    `SELECT max(d.report_date)::text FROM siteops.daily_reports d WHERE d.tenant_id = $1 AND d.project_id = $2 AND d.submitted`,
    [anu['tenant_id'], anu['id']],
  );
  const page = await asUser(ELIZABETH, 'client-portal');
  await open(page, '/');
  await expect(page.getByRole('heading', { level: 1, name: 'Your projects' })).toBeVisible();
  await expect(page.locator('.pgh .ps')).toHaveText('1 project');
  const links = page.locator('ul.list li a');
  await expect(links).toHaveCount(1);
  await expect(links.first().locator('b')).toHaveText(String(anu['name']));
  await expect(links.first()).toHaveAttribute('href', `/projects/${String(anu['id'])}`);
  await expect(links.first().locator('small')).toHaveText(last === null ? 'Not started on site yet' : `Last reported from site ${String(last)}`);
  await expect(page.locator('.pager .count')).toHaveText('All 1 project');
  // no project code anywhere on the page, read once it has replaced its loading view
  await expect(page.locator('[aria-busy="true"]:visible'), 'the page, not its loading view').toHaveCount(0);
  expect(await page.locator('body').innerText()).not.toContain(String(anu['code']));
  // the same list over the API
  const body = (await asClient(ELIZABETH).get<{ items: PortalProject[] }>(`${CP}/projects`)).body;
  expect(body.items.map((i) => i.id)).toEqual([String(anu['id'])]);
  expect(body.items[0]?.lastReportOn ?? null).toBe(last === null ? null : String(last));
});

test('T-CP-002 · A client linked to two projects sees both, and each opens', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const pc = await makeProject(tenant, testId, { suffix: 'c' });
  const cm = await clientLogin(tenant, [pa, pc], testId, { local: 'procurement' });
  const page = await asUser(cm.email, 'client-portal');
  await open(page, '/');
  await expect(page.locator('.pgh .ps')).toHaveText('2 projects');
  const links = page.locator('ul.list li a');
  await expect(links).toHaveCount(2);
  await expect(page.locator('.pager .count')).toHaveText('All 2 projects');
  const linked = await linkedProjects(tenant, cm.principalId);
  expect(linked).toEqual([pa.id, pc.id].sort());
  for (const p of [pa, pc]) {
    await open(page, '/');
    await page.locator(`ul.list li a[href="/projects/${p.id}"]`).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${p.id}$`));
    await expect(page.getByRole('heading', { level: 1, name: 'Progress' })).toBeVisible();
    await expect(page.locator('.p-head small')).toHaveText(`${p.name} · by ${tenant.name}`);
  }
});

test('T-CP-003 · L1: a client linked to nothing', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const cu = await clientLogin(tenant, [], testId, { local: 'cu', name: 'Client Unlinked' });
  const page = await asUser(cu.email, 'client-portal');
  await open(page, '/');
  // The API half holds today: the client route loops over an empty scope.
  const res = await asClient(cu.email).get<{ items: unknown[] }>(`${CP}/projects`);
  await expectApiNotThrottled();
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ items: [] });
  // Plan deviation: the plan says the page reads "0 projects" and "No project is linked to this account".
  // CF-RG-15: the layout's whoami answered 500 for a login with no link, so every screen drew that refusal.
  await bug('CF-RG-15', {
    symptom: async () => {
      expect(await refusalText(page)).toBe(`${WHOAMI_500_TITLE} Something went wrong on our side. Copy details for support`);
      await expect(page.getByText('No project is linked to this account')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.locator('.pgh .ps')).toHaveText('0 projects');
      await expect(page.getByText('No project is linked to this account', { exact: true })).toBeVisible();
      await expect(page.locator('.pager')).toHaveCount(0);
    },
  });
});

test('T-CP-004 · L6: a newly granted project appears', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const pc = await makeProject(tenant, testId, { suffix: 'c' });
  const ca = await clientLogin(tenant, [pa], testId);
  const page = await asUser(ca.email, 'client-portal');
  await open(page, '/');
  await expect(page.locator('.pgh .ps')).toHaveText('1 project');
  const before = await linkedProjects(tenant, ca.principalId);
  expect(before).toEqual([pa.id]);
  await linkProject(tenant, ca.principalId, pc.id);
  expect(await linkedProjects(tenant, ca.principalId)).toEqual([pa.id, pc.id].sort());
  await page.reload();
  await expect(page.locator('.pgh .ps')).toHaveText('2 projects');
  await expect(page.locator(`ul.list li a[href="/projects/${pc.id}"] b`)).toHaveText(pc.name);
});

test('T-CP-005 · L7: an unreachable API is not "No project is linked"', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const page = await asUser(ca.email, 'client-portal', { dead: true });
  await open(page, '/');
  await expect(page.getByText(UNREACHABLE_TITLE)).toBeVisible();
  await expect(page.getByText(UNREACHABLE_BODY)).toBeVisible();
  await expect(page.getByText('No project is linked to this account')).toHaveCount(0);
});
