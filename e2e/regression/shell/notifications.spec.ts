import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import type { Tenant } from '../support/tenants';
import {
  PROVISION,
  extraUser,
  line,
  makeVendor,
  open,
  ownTenantOnce,
  principalId,
  sendForApproval,
  topBar,
  userOf,
  type OrderRef,
  type VendorRef,
} from './_helpers';

/**
 * Notifications: the page (`/notifications`) and the bell's popover.
 *
 * Plan deviation (fixture): the plan runs these on the pool with the pool's
 * finance login. Sending an order for approval notifies EVERY finance login
 * of the tenant, so a shared inbox cannot be held at "1 unread" while other
 * specs send orders. The file runs in a tenant of its own, in order on one
 * worker, and each row signs in as a finance login invited for that row, whose
 * inbox is empty until the row's own builder sends its orders.
 */

test.describe.configure({ mode: 'default' });

const inbox = ownTenantOnce<{ vendor: VendorRef }>('inbox', ['admin', 'finance', 'proc', 'designer'], async (tenant: Tenant) => {
  const vendor = await makeVendor(api(userOf(tenant, 'proc')), 'Karnataka Electricals & Switchgear', 'inbox-vendor');
  return { vendor };
});

/** A finance login of this row's own, and `n` orders sent for approval after it exists. */
async function financeWith(testId: string, n: number): Promise<{ tenant: Tenant; finance: string; orders: OrderRef[] }> {
  const { tenant, data } = await inbox();
  const finance = await extraUser(tenant, 'finance', testId);
  const orders: OrderRef[] = [];
  for (let i = 0; i < n; i += 1) {
    orders.push(await sendForApproval(api(userOf(tenant, 'proc')), { vendorId: data.vendor.id, lines: [line(`Modular switch plates, ${testId} #${String(i + 1)}`, 20, '42000')] }));
  }
  return { tenant, finance, orders };
}

async function unreadRows(tenant: Tenant, email: string): Promise<number> {
  const id = await principalId(tenant, email);
  return Number(await db.value(`SELECT count(*)::int FROM workflow.notifications WHERE tenant_id = $1 AND recipient_id = $2 AND read_at IS NULL`, [tenant.id, id]));
}

async function allRows(tenant: Tenant, email: string): Promise<number> {
  const id = await principalId(tenant, email);
  return Number(await db.value(`SELECT count(*)::int FROM workflow.notifications WHERE tenant_id = $1 AND recipient_id = $2`, [tenant.id, id]));
}

/** The page's feed (the page also draws a `Notifications` panel; the bell's is in the bar). */
function feed(page: Page) {
  return page.locator('main [role="dialog"][aria-label="Notifications"]');
}

function sub(page: Page) {
  return page.locator('main header.pgh p.ps');
}

function bell(page: Page) {
  return topBar(page).locator('button.bell');
}

function bellPanel(page: Page) {
  return topBar(page).locator('.bell-pop [role="dialog"][aria-label="Notifications"]');
}

test('T-SHELL-011 · Notifications renders with items', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, finance, orders } = await financeWith('T-SHELL-011', 1);
  const page = await asUser(finance);
  await open(page, '/notifications');
  await expect(page.locator('main h1')).toHaveText('Notifications');
  await expect(sub(page)).toHaveText('1 unread · everything that moved while you were away');
  const items = feed(page).locator('li.n');
  await expect(items).toHaveCount(1);
  await expect(items.first().locator('small')).toHaveText('Waiting for your approval · Order');
  await expect(items.first().getByRole('link', { name: 'Open the order' })).toHaveAttribute('href', `/purchase-orders/${orders[0]?.id ?? ''}`);
  const id = await principalId(tenant, finance);
  const rows = await db.many(`SELECT read_at FROM workflow.notifications WHERE tenant_id = $1 AND recipient_id = $2`, [tenant.id, id]);
  expect(rows).toEqual([{ read_at: null }]);
});

test('T-SHELL-115 · Bell: the popover lists what is unread', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, finance } = await financeWith('T-SHELL-115', 1);
  const created = await db.value<Date>(
    `SELECT created_at FROM workflow.notifications WHERE tenant_id = $1 AND recipient_id = $2`,
    [tenant.id, await principalId(tenant, finance)],
  );
  // the time as the feed prints it (`items.tsx` clock): 24-hour, India's clock
  const at = new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }).format(created);
  const page = await asUser(finance);
  await open(page, '/');
  const button = topBar(page).getByRole('button', { name: 'Notifications, 1 unread' });
  await expect(button.locator('.badge')).toHaveText('1');
  await button.click();
  const panel = bellPanel(page);
  await expect(panel.locator('li.day')).toHaveText(['Today']);
  await expect(panel.locator('li.n')).toHaveCount(1);
  await expect(panel.locator('li.n .when')).toHaveText(at);
  await expect(panel.getByRole('button', { name: 'Mark all read' })).toBeVisible();
});

test('T-SHELL-116 · Bell: Mark all read', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, finance } = await financeWith('T-SHELL-116', 2);
  const page = await asUser(finance);
  await open(page, '/');
  await bell(page).click();
  await bellPanel(page).getByRole('button', { name: 'Mark all read' }).click();
  const zero = topBar(page).getByRole('button', { name: 'Notifications, 0 unread' });
  await expect(zero).toBeVisible();
  await expect(zero.locator('.badge')).toHaveCount(0);
  await page.reload();
  await expect(topBar(page).getByRole('button', { name: 'Notifications, 0 unread' })).toBeVisible();
  expect(await unreadRows(tenant, finance)).toBe(0);
  expect(await allRows(tenant, finance)).toBe(2);
});

test('T-SHELL-117 · Bell: nothing waiting', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await inbox();
  // the designer holds no approver role, so nothing is ever sent to them here
  const page = await asUser(userOf(tenant, 'designer'));
  await open(page, '/');
  await topBar(page).getByRole('button', { name: 'Notifications, 0 unread' }).click();
  const empty = topBar(page).locator('.bell-pop .empty');
  await expect(empty.locator('.es-h')).toHaveText('You’re up to date');
  await expect(empty.locator('p').first()).toHaveText('Anything that needs you appears here the moment it happens.');
});

test('T-SHELL-118 · Bell: an item opens its record', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { finance, orders } = await financeWith('T-SHELL-118', 1);
  const page = await asUser(finance);
  await open(page, '/');
  await bell(page).click();
  await bellPanel(page).getByRole('link', { name: 'Open the order' }).click();
  await expect(page).toHaveURL(new RegExp(`/purchase-orders/${orders[0]?.id ?? 'missing'}$`));
});

test('T-SHELL-119 · Notifications page: Mark read on one item', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, finance } = await financeWith('T-SHELL-119', 2);
  const page = await asUser(finance);
  await open(page, '/notifications');
  await expect(sub(page)).toHaveText('2 unread · everything that moved while you were away');
  const first = feed(page).locator('li.n').first();
  const firstHref = await first.getByRole('link', { name: 'Open the order' }).getAttribute('href');
  await first.getByRole('button', { name: 'Mark read' }).click();
  await expect(sub(page)).toHaveText('1 unread · everything that moved while you were away');
  const same = feed(page).locator('li.n').filter({ has: page.locator(`a[href="${firstHref ?? ''}"]`) });
  await expect(same.getByRole('button', { name: 'Mark read' })).toHaveCount(0);
  await page.reload();
  await expect(sub(page)).toHaveText('1 unread · everything that moved while you were away');
  const id = await principalId(tenant, finance);
  const rows = await db.many(
    `SELECT entity_id::text AS entity, read_at IS NOT NULL AS read FROM workflow.notifications WHERE tenant_id = $1 AND recipient_id = $2 ORDER BY created_at`,
    [tenant.id, id],
  );
  expect(rows.filter((r) => r['read'] === true).map((r) => `/purchase-orders/${String(r['entity'])}`)).toEqual([firstHref]);
  expect(rows).toHaveLength(2);
});

test('T-SHELL-120 · Notifications page: Mark all read', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, finance } = await financeWith('T-SHELL-120', 2);
  const page = await asUser(finance);
  await open(page, '/notifications');
  await feed(page).getByRole('button', { name: 'Mark all read' }).click();
  await expect(sub(page)).toHaveText('You’re up to date · everything that moved while you were away');
  await page.reload();
  await expect(sub(page)).toHaveText('You’re up to date · everything that moved while you were away');
  expect(await unreadRows(tenant, finance)).toBe(0);
  expect(await allRows(tenant, finance)).toBe(2);
});

test('T-SHELL-121 · L1 notifications: empty', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant } = await inbox();
  const page = await asUser(userOf(tenant, 'designer'));
  await open(page, '/notifications');
  await expect(page.locator('main .empty .es-h')).toHaveText('You’re up to date');
  await expect(feed(page)).toHaveCount(0);
});

test('T-SHELL-122 · L5 notifications: the pager', async ({ asUser }) => {
  // 55 orders are sent for approval: provisioning plus 110 writes
  test.setTimeout(PROVISION + 120_000);
  const { finance } = await financeWith('T-SHELL-122', 55);
  const res = await api(finance).get<{ count: number; items: unknown[] }>('/api/v1/notifications');
  expect(res.status).toBe(200);
  expect(res.body.count).toBe(55);
  const page = await asUser(finance);
  await open(page, '/notifications');
  await expect(feed(page).locator('li.n')).toHaveCount(50);
  // Plan deviation (exact text): the plan reads "1–50 of 55 notifications"; the
  // pager prints "Showing 1–50 of 55 notifications" (`Pager`, cursor windows)
  const pager = page.locator('main .pager');
  await expect(pager.locator('.count')).toHaveText('Showing 1–50 of 55 notifications');
  await pager.getByRole('link', { name: 'Next page' }).click();
  await expect(feed(page).locator('li.n')).toHaveCount(5);
  await expect(page.locator('main .pager .count')).toHaveText('Showing 51–55 of 55 notifications');
  await page.locator('main .pager').getByRole('link', { name: 'Previous page' }).click();
  await expect(feed(page).locator('li.n')).toHaveCount(50);
  await expect(page.locator('main .pager .count')).toHaveText('Showing 1–50 of 55 notifications');
});

test('T-SHELL-123 · L6 notifications: a new one appears first', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, finance } = await financeWith('T-SHELL-123', 1);
  const page = await asUser(finance);
  await open(page, '/notifications');
  await expect(feed(page).locator('li.n')).toHaveCount(1);
  const { data } = await inbox();
  const order = await sendForApproval(api(userOf(tenant, 'proc')), { vendorId: data.vendor.id, lines: [line('Cable tray, 300 mm, perforated — T-SHELL-123', 30, '67000')] });
  await page.reload();
  const items = feed(page).locator('li');
  await expect(feed(page).locator('li.n')).toHaveCount(2);
  await expect(items.nth(0)).toHaveText('Today');
  await expect(items.nth(1).getByRole('link', { name: 'Open the order' })).toHaveAttribute('href', `/purchase-orders/${order.id}`);
});
