import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db, orderVersion } from '../support/db';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  PROVISION,
  extraUser,
  financeOrderEntries,
  h1,
  line,
  makeProject,
  makeVendor,
  navLink,
  open,
  orderState,
  ownTenantOnce,
  sendForApproval,
  stat,
  userOf,
  type BlockedApprovals,
  type OrderRef,
  type ProjectRef,
  type VendorRef,
} from './_helpers';

/**
 * The Approvals inbox, and every count of what waits, over a queue of exactly
 * two orders.
 *
 * Plan deviation (fixture): the plan runs these on the pool. "2 waiting", the
 * badge "2" and "Open all 2" count the whole tenant's queue, so (review rule 5)
 * they run in a tenant of their own holding exactly two pending orders, both
 * raised by a second procurement login ("proc2", the builder's raiser), on the
 * default single-stage chain whose approver is finance. Nothing here decides
 * an order; the rows that decide are in `approvals-desk.spec.ts`.
 */

test.describe.configure({ mode: 'default' });

interface Seeded {
  readonly raiser: string;
  readonly project: ProjectRef;
  readonly vendors: readonly [VendorRef, VendorRef];
  readonly orders: readonly [OrderRef, OrderRef];
}

const queue = ownTenantOnce<Seeded>('queue-of-two', ['admin', 'director', 'finance', 'proc'], async (tenant: Tenant) => {
  const raiser = await extraUser(tenant, 'proc', 'raiser');
  const proc2 = api(raiser);
  const project = await makeProject(api(userOf(tenant, 'admin')), {
    code: 'IND-01',
    name: 'Indiranagar flagship store',
    clientName: 'Phoenix Mills Limited',
    originalValue: '2500000000',
  });
  const a = await makeVendor(proc2, 'Shree Ganesh Hardware & Fittings', 'queue-a');
  const b = await makeVendor(proc2, 'Mahalakshmi Laminates', 'queue-b');
  const first = await sendForApproval(proc2, { vendorId: a.id, projectId: project.id, lines: [line('Aluminium partition framing', 40, '85000')] });
  const second = await sendForApproval(proc2, { vendorId: b.id, lines: [line('Laminate, 1 mm, walnut finish', 60, '120000')] });
  return { raiser, project, vendors: [a, b], orders: [first, second] };
});

async function blocked(tenant: Tenant, role: 'admin' | 'director' | 'finance' | 'proc'): Promise<BlockedApprovals> {
  const res = await api(userOf(tenant, role)).get<BlockedApprovals>('/api/v1/today/blocked-approvals');
  expect(res.status).toBe(200);
  return res.body;
}

function rows(page: Page) {
  return page.locator('main table[aria-label="Waiting for you"] tbody tr');
}

test('T-SHELL-006 · Approvals inbox renders for an approver', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await queue();
  expect((await blocked(tenant, 'director')).count).toBe(2);
  const page = await asUser(userOf(tenant, 'director'));
  await open(page, '/approvals');
  await expect(h1(page)).toHaveText('Approvals');
  const tabs = page.locator('main nav.subtabs[aria-label="Views"] a');
  await expect(tabs).toHaveText(['Approvals', 'Tasks']);
  await expect(tabs.first()).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('main .stat .l')).toHaveText(['Waiting for approval', 'Oldest waiting', 'Who they wait on']);
  const table = page.locator('main table[aria-label="Waiting for you"]');
  await expect(table.locator('thead th:not(.check)')).toHaveText(['Order', 'Vendor', 'Project', 'Step', 'Waiting', 'Total']);
  await expect(rows(page)).toHaveCount(2);
  // the pane holds the oldest order, and its row is marked open
  await expect(rows(page).first()).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('main aside.pane .pane-t')).toContainText(data.orders[0].number);
});

test('T-SHELL-008 · Approvals for proc: counted as "waiting on you", but cannot approve', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await queue();
  const page = await asUser(userOf(tenant, 'proc'));
  await open(page, '/');
  const entry = navLink(page, 'Approvals');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-02', {
    symptom: async () => {
      await expect(entry.locator('.badge')).toHaveAttribute('title', '2 waiting on you');
      await expect(entry.locator('.badge')).toHaveText('2 waiting on you');
    },
    fixed: async () => {
      await expect(entry.locator('.badge')).toHaveCount(0);
    },
  });
  // plainly: the queue waits on finance, and proc, holding no `approve_po` (RPT-B-1), is offered no Approve but told why
  await open(page, `/approvals?order=${data.orders[0].id}`);
  await expect(stat(page, 'Who they wait on').locator('.v')).toHaveText(`finance ${tenant.slug}`);
  await expect(page.locator('main aside.pane .notice strong.t')).toHaveText('Not yours to decide');
  await expect(page.locator('main aside.pane').getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
  const res = await api(userOf(tenant, 'proc')).post(`/api/v1/purchase-orders/${data.orders[0].id}/approve`, { expectedVersion: await orderVersion(data.orders[0].id) });
  expect(res.status).toBe(403);
  expect(await orderState(data.orders[0].id)).toBe('pending_approval');
  await page.reload();
  await expect(rows(page)).toHaveCount(2);
});

test('T-SHELL-029 · Project menu: Approvals is pinned for an approver', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await queue();
  // finance: the stage waits on it, so the count is "waiting on you" (N-02); a director holds `approve_po` but is not named
  const page = await asUser(userOf(tenant, 'finance'));
  await open(page, `/projects/${data.project.id}`);
  const pinned = page.locator('aside.side nav[aria-label="Firm-wide"]').getByRole('link', { name: /Approvals/ });
  await expect(pinned.locator('.nav-t')).toHaveText('Approvals');
  await expect(pinned.locator('.badge')).toHaveAttribute('title', '2 waiting on you, firm-wide');
  await pinned.click();
  await expect(page).toHaveURL(/\/approvals$/);
});

test('T-SHELL-032 · Finance reaches the approvals queue only by typing its address', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await queue();
  const page = await asUser(userOf(tenant, 'finance'));
  await open(page, '/');
  const sidebarEntry = page.locator('aside.side a[href="/approvals"]');
  const inProject = async () => {
    await open(page, `/projects/${data.project.id}`);
    return page.locator('aside.side a[href="/approvals"]').count();
  };
  const firmCount = await sidebarEntry.count();
  const projectCount = await inProject();
  // plainly: Today's hero reaches the queue
  await open(page, '/');
  await page.locator('main').getByRole('link', { name: 'Open all 2' }).click();
  await expect(page).toHaveURL(/\/approvals$/);
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  // CF-RG-101 (rule 12): a fix that grants finance the `purchase_orders` module draws the firm's Approvals for it, and
  // with `approve_po` pins it inside a project too, which ends this symptom for finance while N-02 stays open for proc
  // and admin (T-SHELL-008, T-SHELL-033)
  const entries = await financeOrderEntries(tenant);
  await bug('N-02', {
    symptom: async () => {
      expect(firmCount).toBe(entries.orders ? 1 : 0);
      expect(projectCount).toBe(entries.pinned ? 1 : 0);
    },
    fixed: async () => {
      expect(firmCount).toBe(1);
      await open(page, '/');
      await expect(navLink(page, 'Approvals').locator('.badge')).toContainText('2');
    },
  });
});

test('T-SHELL-033 · Admin is told orders are "waiting on you" that only finance can decide', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await queue();
  const counts = async (role: 'admin' | 'finance') => (await api(userOf(tenant, role)).get<{ approvals: number }>('/api/v1/shell/counts')).body.approvals;
  const page = await asUser(userOf(tenant, 'admin'));
  await open(page, '/');
  const badge = navLink(page, 'Approvals').locator('.badge');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('N-02', {
    symptom: async () => {
      await expect(badge).toHaveAttribute('title', '2 waiting on you');
      expect(await counts('admin')).toBe(2);
      expect(await counts('finance')).toBe(2);
    },
    fixed: async () => {
      if ((await badge.count()) === 1) await expect(badge).not.toHaveAttribute('title', /waiting on you/);
      else await expect(badge).toHaveCount(0);
    },
  });
});

test('T-SHELL-163 · Today\'s hero: orders waiting', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await queue();
  const res = await api(userOf(tenant, 'finance')).get<{ hero: { kind: string; count: number; oldestDays: number; olderThanWeek: number } }>('/api/v1/today/hero');
  expect(res.status).toBe(200);
  const hero = { body: res.body.hero };
  expect(hero.body.kind).toBe('blocked-approvals');
  expect(hero.body.count).toBe(2);
  const days = `${String(hero.body.oldestDays)} ${hero.body.oldestDays === 1 ? 'day' : 'days'}`;
  const page = await asUser(userOf(tenant, 'finance'));
  await open(page, '/');
  const side = page.locator('main section.hero .d.watch');
  await expect(side).toHaveText(`2 waiting · oldest ${days} · ${String(hero.body.olderThanWeek)} older than a week`);
  await page.locator('main').getByRole('link', { name: 'Open all 2' }).click();
  await expect(page).toHaveURL(/\/approvals$/);
});

test('T-SHELL-127 · L3 approvals: a filter that matches nothing', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await queue();
  const page = await asUser(userOf(tenant, 'director'));
  await open(page, '/approvals?vendor=Nobody%20Pvt%20Ltd');
  await expect(page.locator('main .empty .es-h')).toHaveText('No order matches this filter');
  await page.locator('main').getByRole('link', { name: 'Clear the filter' }).click();
  await expect(page).toHaveURL(/\/approvals$/);
  await expect(rows(page)).toHaveCount(2);
});

test('T-SHELL-128 · Approvals: a row opens its pane; close it, and open the full page', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await queue();
  const page = await asUser(userOf(tenant, 'director'));
  await open(page, '/approvals');
  const second = data.orders[1];
  await rows(page).nth(1).locator('a.row-id').click();
  await expect(page).toHaveURL(new RegExp(`/approvals\\?order=${second.id}$`));
  const pane = page.locator('main aside.pane');
  await expect(pane.locator('.pane-t')).toContainText(second.number);
  await pane.getByRole('link', { name: 'Close the record' }).click();
  await expect(page).toHaveURL(/\/approvals$/);
  await rows(page).nth(1).locator('a.row-id').click();
  await expect(page).toHaveURL(new RegExp(`/approvals\\?order=${second.id}$`));
  await expect(page.locator('main aside.pane').getByRole('link', { name: 'Open the full page' })).toHaveAttribute('href', `/purchase-orders/${second.id}`);
});

test('T-SHELL-131 · Approvals: the raiser is told why they cannot decide', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { data } = await queue();
  const page = await asUser(data.raiser);
  await open(page, `/approvals?order=${data.orders[0].id}`);
  const pane = page.locator('main aside.pane');
  await expect(pane.locator('.notice').filter({ hasText: 'Not possible right now' })).toContainText('You raised this order, so someone else needs to approve it.');
  await expect(pane.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await expect(pane.getByRole('button', { name: 'Decline' })).toHaveCount(0);
});

test('T-SHELL-132 · Approvals: the header\'s "Approval steps", and the Tasks tab', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await queue();
  const page = await asUser(userOf(tenant, 'director'));
  await open(page, '/approvals');
  await page.locator('main header.pgh').getByRole('link', { name: 'Approval steps' }).click();
  await expect(page).toHaveURL(/\/settings\/approvals$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/approvals$/);
  await page.locator('main nav.subtabs').getByRole('link', { name: 'Tasks' }).click();
  await expect(page).toHaveURL(/\/tasks$/);
});

test('T-SHELL-133 · Approvals: kebab › Refresh', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await queue();
  const page = await asUser(userOf(tenant, 'director'));
  const filtered = `/approvals?${new URLSearchParams({ vendor: data.vendors[1].name }).toString()}`;
  await open(page, filtered);
  await expect(rows(page)).toHaveCount(1);
  await page.locator('main header.pgh summary[aria-label="More actions"]').click();
  const refresh = page.getByRole('menuitem', { name: 'Refresh' });
  await expect(refresh).toHaveAttribute('href', filtered);
  await refresh.click();
  await expect(page).toHaveURL((u) => `${u.pathname}${u.search}` === filtered);
  await expect(rows(page)).toHaveCount(1);
  await expect(page.locator('main .chips .tag b')).toHaveText([data.vendors[1].name]);
  expect(Number(await db.value(`SELECT count(*)::int FROM procurement.purchase_orders WHERE tenant_id = $1 AND state = 'pending_approval'`, [tenant.id]))).toBe(2);
});

