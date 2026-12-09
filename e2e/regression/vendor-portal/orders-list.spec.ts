import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import {
  PROVISION,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  accepted,
  card,
  cards,
  h1,
  issued,
  issuedMany,
  openPortal,
  pagerLink,
  pagerText,
  portalOrders,
  refusal,
  sub,
  vendorSide,
  workerTenant,
  type Side,
  PORTAL,
} from './_helpers';

/**
 * T-VP-037, 038 and 040 to 045: the Orders list's paging, its empty, new and failed states, and the drawer on
 * a second page (CTL-314, CTL-317, CTL-319, CTL-320).
 *
 * Plan deviations:
 * - The 55-order fixture is one vendor of its own (`big`), built once per worker for the whole file, on the
 *   worker's second login so that the other rows' vendor (the first login) does not disturb it. The file runs
 *   in order on one worker (`mode: 'default'`). Building 55 accepted orders takes the `beforeAll` its timeout:
 *   see the measurement beside it.
 * - The pager prints "Showing 1–50 of 55 orders" (the plan's text) and the page size is the portal's 50.
 */

test.describe.configure({ mode: 'default' });

let big: Side;
/** Page 2 of the fixture as the database orders it: `created_at DESC, id DESC`, the list's own order. */
let pageTwo: Array<{ id: string; number: string }>;

// Raised timeout, with its measured cause: the hook (the worker's tenant, its logins and the 55 accepted orders built
// in batches of five) took about 13 s (file wall time less its tests' time, measured 2026-10-26); the allowance
// is `PROVISION`, the provisioning worst case plus the minute it already carries, which covers it.
test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await workerTenant();
  big = await vendorSide('T-VP-040', 'big', 1);
  await issuedMany(big, 55, true);
  pageTwo = (
    await db.many(
      `SELECT id::text AS id, number FROM procurement.purchase_orders WHERE tenant_id = $1 AND vendor_id = $2 ORDER BY created_at DESC, id DESC OFFSET 50`,
      [big.tenant.id, big.vendor.id],
    )
  ).map((r) => ({ id: String(r['id']), number: String(r['number']) }));
  expect(pageTwo).toHaveLength(5);
});

test('T-VP-037 · See lines on page 2 does nothing', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(big.email, 'vendor-portal');
  await openPortal(page, '/');
  await expect(cards(page)).toHaveCount(50);
  await pagerLink(page, 'Next page').click();
  await expect(page).toHaveURL(/cursor=/);
  await expect(cards(page)).toHaveCount(5);
  const first = cards(page).first();
  const number = (await first.locator('.top b').innerText()).trim();
  expect(number).toBe(pageTwo[0]?.number);
  await first.getByRole('link', { name: 'See lines' }).click();
  await expect(page).toHaveURL(/lines=/);
  await expectNotThrottled(page);
  await expect(h1(page)).toHaveText('Your orders');
  await bug('CF-PTL-06', {
    symptom: async () => {
      expect(page.url()).toBe(`http://localhost:3002/?lines=${pageTwo[0]?.id ?? ''}`);
      await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 1–50 of 55 orders');
      await expect(page.getByRole('dialog')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(page.getByRole('dialog').getByRole('heading', { name: `Lines on ${number}` })).toBeVisible();
      expect(new URL(page.url()).searchParams.get('cursor')).not.toBeNull();
    },
  });
});

test('T-VP-038 · Closing the drawer returns to page 1', { tag: ['@bug'] }, async ({ asUser }) => {
  const first = await portalOrders(big.api, 'limit=50');
  const cursor = first.nextCursor;
  expect(cursor).not.toBeNull();
  const target = pageTwo[0];
  const page = await asUser(big.email, 'vendor-portal');
  await openPortal(page, `/?cursor=${encodeURIComponent(cursor ?? '')}&from=51&lines=${target?.id ?? ''}`);
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: `Lines on ${target?.number ?? ''}` })).toBeVisible();
  await expect(dialog).toBeFocused();
  await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 51–55 of 55 orders');
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toHaveCount(0);
  await expectNotThrottled(page);
  await bug('CF-PTL-06', {
    symptom: async () => {
      await expect(page).toHaveURL(/^http:\/\/localhost:3002\/$/);
      await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 1–50 of 55 orders');
    },
    fixed: async () => {
      const url = new URL(page.url());
      expect(url.searchParams.get('cursor')).toBe(cursor);
      expect(url.searchParams.get('from')).toBe('51');
      await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 51–55 of 55 orders');
    },
  });
});

test('T-VP-040 · L5: orders pager, next, previous and deep link', async ({ asUser }) => {
  const page = await asUser(big.email, 'vendor-portal');
  await openPortal(page, '/');
  await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 1–50 of 55 orders');
  const firstOfPageOne = (await cards(page).first().locator('.top b').innerText()).trim();
  const listed = await portalOrders(big.api, 'limit=200');
  expect(listed.count).toBe(55);
  const next = await pagerLink(page, 'Next page').getAttribute('href');
  expect(next).not.toBeNull();
  await pagerLink(page, 'Next page').click();
  await expect(cards(page)).toHaveCount(5);
  await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 51–55 of 55 orders');
  const numbers = await cards(page).locator('.top b').allInnerTexts();
  expect(numbers.map((n) => n.trim())).toEqual(pageTwo.map((o) => o.number));
  // the same address in a new tab shows the same five cards
  const tab = await page.context().newPage();
  await tab.goto(next ?? '/');
  await expect(cards(tab)).toHaveCount(5);
  expect((await cards(tab).locator('.top b').allInnerTexts()).map((n) => n.trim())).toEqual(pageTwo.map((o) => o.number));
  await expect(tab.locator('.p-body .pager .count')).toHaveText('Showing 51–55 of 55 orders');
  await pagerLink(page, 'Previous page').click();
  await expect(cards(page)).toHaveCount(50);
  await expect(page.locator('.p-body .pager .count')).toHaveText('Showing 1–50 of 55 orders');
  expect((await cards(page).first().locator('.top b').innerText()).trim()).toBe(firstOfPageOne);
  await expectNotThrottled(page);
});

test('T-VP-041 · L5: the printed range trusts `from` in the address', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(big.email, 'vendor-portal');
  await openPortal(page, '/');
  const next = await pagerLink(page, 'Next page').getAttribute('href');
  expect(next).toContain('from=51');
  await openPortal(page, (next ?? '').replace('from=51', 'from=500'));
  await expect(cards(page)).toHaveCount(5);
  await expect(page.locator('.p-body .pager .count')).toHaveText(/^Showing \d+–\d+ of 55 orders$/);
  const text = await pagerText(page);
  await expectNotThrottled(page);
  await bug('D-14', {
    symptom: async () => expect(text).toBe('Showing 500–504 of 55 orders'),
    fixed: async () => expect(text).toBe('Showing 51–55 of 55 orders'),
  });
});

test('T-VP-042 · L1: a vendor with no orders', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  await expect(h1(page)).toHaveText('Your orders');
  await expect(sub(page)).toHaveText('0 orders');
  await expect(page.locator('.p-body .empty .es-h')).toHaveText('No orders yet');
  await expect(cards(page)).toHaveCount(0);
  await expect(page.locator('.p-body .pager')).toHaveCount(0);
  await expectNotThrottled(page);
});

test('T-VP-043 · L6: a newly approved order appears at the top', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  await accepted(va);
  await accepted(va);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  await expect(sub(page)).toHaveText('2 orders');
  const before = (await portalOrders(va.api)).count;
  expect(before).toBe(2);
  // raised, submitted and approved between the two readings: nothing of it was listed before
  const fresh = await issued(va);
  await page.reload();
  await expectNotThrottled(page);
  await expect(cards(page)).toHaveCount(3);
  expect((await cards(page).first().locator('.top b').innerText()).trim()).toBe(fresh.number);
  const one = card(page, fresh.number);
  await expect(one.getByRole('button', { name: 'Accept', exact: true })).toBeVisible();
  await expect(one.getByRole('button', { name: 'Decline', exact: true })).toBeVisible();
  await expect(sub(page)).toHaveText('1 needs your answer');
  expect((await portalOrders(va.api)).count).toBe(before + 1);
});

test('T-VP-044 · L7: an unreachable API is not shown as "No orders yet"', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  await accepted(va);
  const page = await asUser(va.email, 'vendor-portal', { dead: true });
  await page.goto('/');
  await expect(page.locator('.empty .es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(page.locator('.empty p').first()).toContainText(UNREACHABLE_BODY);
  await expect(page.getByText('No orders yet')).toHaveCount(0);
  await expect(cards(page)).toHaveCount(0);
});

test('T-VP-045 · L7: a refused page is not shown as an empty list', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  await accepted(va);
  const res = await va.api.get<{ code: string; message: string }>(`${PORTAL}/orders?cursor=garbage`);
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'cursor is not one this list issued' });
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/?cursor=garbage');
  await expect(refusal(page)).toBeVisible();
  await expect(refusal(page).locator('.t')).toHaveText('The request was not accepted');
  await expect(refusal(page).locator('p').first()).toHaveText('cursor is not one this list issued');
  await expect(refusal(page)).toContainText('VALIDATION_FAILED');
  await expect(page.getByText('No orders yet')).toHaveCount(0);
  await expect(cards(page)).toHaveCount(0);
  await expectNotThrottled(page);
});
