import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { PATH, SEEDED, UNREACHABLE, approveAnOrder, expectNoCrash, mineTenant, ownTenant, userOf, tid } from './_helpers-b';

/** T-SET: Settings › Activity log (`settings/audit/page.tsx`) — its list edges. */

const pager = (page: import('@playwright/test').Page) => page.locator('.pager .count');
const events = (page: import('@playwright/test').Page) => page.locator('ul.list.day > li');

test('T-SET-134 · L5 activity log: the pager', async ({ asUser }) => {
  const own = await ownTenant();
  // the admin's sign-in is on the trail (RPT-E-3), on top of the 104 the seeding left; the worker's other specs on this tenant
  // may have signed in or written before it, so the pager is read over what the trail holds now: past two pages, within three
  const page = await asUser(userOf(own, 'admin'));
  const n = Number(await db.value(`SELECT count(*)::int FROM workflow.audit_events WHERE tenant_id = $1`, [own.id]));
  expect(n, 'the seeding and this sign-in').toBeGreaterThanOrEqual(SEEDED.audit);
  expect(n, 'within three pages').toBeLessThanOrEqual(150);
  await page.goto(PATH.audit);
  await expect(page.locator('h2.ct', { hasText: `Audit — ${String(n)} events` })).toBeVisible();
  await expect(pager(page)).toHaveText(`Showing 1–50 of ${String(n)} events`);
  await expect(events(page)).toHaveCount(50);
  await page.getByRole('link', { name: 'Next page' }).click();
  await expect(pager(page)).toHaveText(`Showing 51–100 of ${String(n)} events`);
  await expect(events(page)).toHaveCount(50);
  await page.getByRole('link', { name: 'Next page' }).click();
  await expect(pager(page)).toHaveText(`Showing 101–${String(n)} of ${String(n)} events`);
  await expect(events(page)).toHaveCount(n - 100);
  await page.getByRole('link', { name: 'Previous page' }).click();
  await expect(pager(page)).toHaveText(`Showing 51–100 of ${String(n)} events`);
  await expect(events(page)).toHaveCount(50);
});

// Plan deviation: `pool` → a tenant of this spec's own (`mineTenant`). "First" is
// tenant-wide: an approval by an a-* spec in the pool could land between the
// note and the reload (review rule 5).
test('T-SET-135 · L6 activity log: a new event appears first', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.audit);
  await expectNoCrash(page);
  // a note of what was first: a sign-in names a person, not a record, and so has no id to show
  const before = (await events(page).count()) === 0 ? null : await events(page).first().textContent();

  const { orderId } = await approveAnOrder(mine, tid(testId));
  await page.reload();
  const first = events(page).first();
  await expect(first).toContainText('purchase order approved — Purchase order');
  // the record by its number, as N-19's fix names it; the stored event still holds the id
  const number = String(await db.value(`SELECT number FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`, [mine.id, orderId]));
  await expect(first.locator('code')).toHaveText(number);
  test.info().annotations.push({ type: 'note', description: `first event before: ${before ?? 'none'}` });
  const newest = await db.one(
    `SELECT entity_id, action FROM workflow.audit_events WHERE tenant_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT 1`,
    [mine.id],
  );
  expect(newest['entity_id']).toBe(orderId);
  expect(newest['action']).toBe('purchase_order.approved');
});

test('T-SET-136 · L7 activity log: a failed read', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.audit);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByText('Nothing has been recorded yet', { exact: true })).toHaveCount(0);
  await expect(page.locator('h2.ct', { hasText: 'Audit —' })).toHaveCount(0);
});
