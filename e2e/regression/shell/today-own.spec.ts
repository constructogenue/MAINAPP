import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  PROVISION,
  approveOrder,
  card,
  line,
  makeProject,
  makeVendor,
  open,
  ownTenantOnce,
  principalId,
  sendForApproval,
  userOf,
  type ProjectRef,
} from './_helpers';

/**
 * Today's panels whose figures are the whole tenant's: the hero, "Ordered
 * against contract", "Milestones this week" (six at most) and "Your day".
 *
 * Plan deviation (fixture): the plan runs these on the pool. The hero ranks
 * every project and every pending order in the tenant, the milestones card
 * shows six, and "Your day" lists the tenant's tasks (CF-RG-01), so these rows
 * run in tenants of their own (review rule 5): one holding a project well
 * inside its contract, one approved order, one milestone due today and six
 * open tasks for the site login; and one holding a project past its contract.
 */

test.describe.configure({ mode: 'default' });

async function serverToday(): Promise<string> {
  return String(await db.value(`SELECT to_char((now() AT TIME ZONE 'Asia/Kolkata')::date, 'YYYY-MM-DD')`));
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

interface Calm {
  readonly project: ProjectRef;
  readonly milestone: string;
  readonly siteTasks: readonly string[];
}

const calm = ownTenantOnce<Calm>('today-calm', ['admin', 'manager', 'site', 'designer', 'proc', 'finance'], async (tenant: Tenant) => {
  const admin = api(userOf(tenant, 'admin'));
  // ₹50,00,000 contract; one approved order of ₹1,18,000 — 2%, far inside the watch line
  const project = await makeProject(admin, { code: 'HBL-01', name: 'Hebbal clinic interiors', clientName: 'Manipal Health Enterprises', originalValue: '500000000' });
  const proc = api(userOf(tenant, 'proc'));
  const vendor = await makeVendor(proc, 'Chamundi Joinery Works', 'today-calm');
  const order = await sendForApproval(proc, { vendorId: vendor.id, projectId: project.id, lines: [line('Reception desk, laminated MDF', 1, '10000000')] });
  await approveOrder(api(userOf(tenant, 'finance')), order.id, 'Within the agreed rate');
  const today = await serverToday();
  const milestone = 'Ceiling grid and boards, ground floor';
  expectStatus(
    await admin.post(`/api/v1/design-build/milestones/projects/${project.id}`, { name: milestone, trade: 'Ceilings', plannedStart: addDays(today, -3), plannedFinish: today }),
    201,
    'add a milestone due today',
  );
  const site = await principalId(tenant, userOf(tenant, 'site'));
  const siteTasks = [
    'Check the ceiling grid levels',
    'Photograph the fire-stopping',
    'Collect the tile samples',
    'Confirm the glazing delivery',
    'Walk the snag list with the client',
    'Return the scaffold to the yard',
  ];
  for (const title of siteTasks) {
    expectStatus(await admin.post('/api/v1/workflow/tasks', { title, assignedTo: site, priority: 'medium' }), 201, `task ${title}`);
  }
  return { project, milestone, siteTasks };
});

const over = ownTenantOnce<{ project: ProjectRef }>('today-over', ['admin', 'proc', 'finance'], async (tenant: Tenant) => {
  // ₹11,80,000 approved against a ₹10,00,000 contract, and nothing pending
  const project = await makeProject(api(userOf(tenant, 'admin')), { code: 'YPR-01', name: 'Yeshwanthpur showroom', clientName: 'Brigade Enterprises Limited', originalValue: '100000000' });
  const proc = api(userOf(tenant, 'proc'));
  const vendor = await makeVendor(proc, 'Hosur Road Steel Fabricators', 'today-over');
  const order = await sendForApproval(proc, { vendorId: vendor.id, projectId: project.id, lines: [line('Display racking, powder-coated steel', 1, '100000000')] });
  expect(order.gross).toBe('118000000');
  await approveOrder(api(userOf(tenant, 'finance')), order.id, 'Approved past the contract: variation to follow');
  return { project };
});

test('T-SHELL-157 · Today: Ordered against contract', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await calm();
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/');
  await card(page, 'Ordered against contract').getByRole('link', { name: 'Projects' }).click();
  await expect(page).toHaveURL(/\/projects$/);
  await open(page, '/');
  await card(page, 'Ordered against contract').getByRole('link', { name: data.project.code, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${data.project.id}$`));
});

test('T-SHELL-158 · Today: Milestones this week', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await calm();
  const page = await asUser(userOf(tenant, 'manager'));
  await open(page, '/');
  const milestones = card(page, 'Milestones this week');
  await milestones.getByRole('link', { name: 'Stages' }).click();
  await expect(page).toHaveURL(/\/projects$/);
  await open(page, '/');
  await card(page, 'Milestones this week').getByRole('link', { name: data.milestone }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${data.project.id}/milestones$`));
});

test('T-SHELL-160 · Today: Your day', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await calm();
  const page = await asUser(userOf(tenant, 'site'));
  await open(page, '/');
  const day = card(page, 'Your day');
  const titles = day.locator('ul.list.day > li a');
  await expect(titles).toHaveCount(5);
  for (const t of await titles.allTextContents()) expect(data.siteTasks).toContain(t);
  await day.getByRole('link', { name: 'All tasks' }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await page.goBack();
  await expect(page).toHaveURL(/:\d+\/$/);
  await card(page, 'Your day').locator('ul.list.day > li a').first().click();
  await expect(page).toHaveURL(/\/tasks$/);
});

test('T-SHELL-161 · Today: Your day, empty', { tag: ['@bug'] }, async ({ asUser }) => {
  // Status bug:CF-RG-01 (the plan row was changed to match): "Your day" lists the
  // tenant's open tasks, not the viewer's (`apps/web/app/(shell)/page.tsx:97`). In a
  // tenant where another login has six open tasks, the designer — who has none — is
  // shown five of them; only a tenant with no tasks at all would hide that, so the
  // row runs where it shows, through bug().
  test.setTimeout(PROVISION);
  const { tenant, data } = await calm();
  const designer = await principalId(tenant, userOf(tenant, 'designer'));
  expect(Number(await db.value(`SELECT count(*)::int FROM workflow.tasks WHERE tenant_id = $1 AND assigned_to = $2`, [tenant.id, designer]))).toBe(0);
  const page = await asUser(userOf(tenant, 'designer'));
  await open(page, '/');
  const day = card(page, 'Your day');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-01', {
    symptom: async () => {
      const titles = day.locator('ul.list.day > li a');
      await expect(titles).toHaveCount(5);
      for (const t of await titles.allTextContents()) expect(data.siteTasks).toContain(t);
    },
    fixed: async () => {
      await expect(day.locator('.empty .es-h')).toHaveText('Nothing to do');
      await day.locator('.empty').getByRole('link', { name: 'New task' }).click();
      await expect(page).toHaveURL(/\/tasks$/);
    },
  });
});

test('T-SHELL-164 · Today\'s hero: a project past its contract', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await over();
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/');
  const hero = page.locator('main section.hero');
  await expect(hero.locator('.eyebrow')).toHaveText(`${data.project.code} · ordered against contract`);
  await expect(hero.locator('.v')).toHaveText('118%');
  const action = hero.locator('.a a');
  await expect(action).toHaveText(`Open ${data.project.code}`);
  await expect(action).toHaveAttribute('href', `/projects/${data.project.id}`);
  await action.click();
  await expect(page).toHaveURL(new RegExp(`/projects/${data.project.id}$`));
});

test('T-SHELL-165 · Today\'s hero: nothing waiting', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await calm();
  const pendingCount = Number(await db.value(`SELECT count(*)::int FROM procurement.purchase_orders WHERE tenant_id = $1 AND state = 'pending_approval'`, [tenant.id]));
  expect(pendingCount).toBe(0);
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/');
  const hero = page.locator('main section.hero');
  await expect(hero.locator('.eyebrow')).toHaveText('Ordered so far, all projects');
  await hero.getByRole('link', { name: 'View projects' }).click();
  await expect(page).toHaveURL(/\/projects$/);
});
