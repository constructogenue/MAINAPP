import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { formHydrated, pageHydrated } from '../support/hydration';
import { L2, makeProject, makeVendor, poCountVendor, poLinesDb, poRow, raise, vendorOption } from '../orders/_helpers';
import { db } from '../support/db';
import {
  PHONE,
  TABLET,
  asApi,
  decisionsOf,
  deciderOf,
  expectDeciderRefused,
  orderStateOf,
  expectInsideWidth,
  expectNoSidewaysScroll,
  expectReachable,
  openAt,
  userOf,
  waitingOrder,
  type Size,
  type Tenant,
} from './_helpers-a';

/**
 * T-NFR-023 to -026: Orders (the list and its Raise form) and an order's page (its lines, totals and decision), at a phone
 * and at a tablet.
 *
 * Plan deviation (T-NFR-023, -024): Raise an order needs `create_po`, so it runs as `manager`; `proc` lacks the `projects`
 * module the Orders list reads. The deciding rows (025, 026) decide as the role the chain names through `deciderOf` (CF-RG-101, see
 * `_helpers-a.ts`); their layout half runs as `director`.
 *
 * Plan deviation (T-NFR-025/-026): the plan reads "decision actions" on the order page. A draft order cannot be sent for
 * approval from the screen, which is not this row's subject, so the order is sent through the API and the page is read as `director` and decided as the
 * role the chain names (`DecisionPane`, in the page's hero).
 */

const raiseForm = (page: Page) => page.locator('#raise-order form');

async function orders(page: Page, size: Size, tenant: Tenant, testId: string): Promise<void> {
  const proc = asApi(userOf(tenant, 'proc'));
  const vendor = await makeVendor(tenant, testId, 'Sahyadri Fabricators');
  // the manager reaches only the projects whose team it is on, and raises its orders on them (ADR-0018)
  const prj = await makeProject(tenant, testId);
  const seeded = await raise(proc, { vendorId: vendor.id, projectId: prj.id, lines: [L2] });
  await openAt(page, size, `/purchase-orders?q=${encodeURIComponent(seeded.number)}`);
  // the order's row: its number, its total and its rates check are drawn inside the window
  const row = page.locator('main table.lv-t tbody tr').filter({ has: page.getByRole('link', { name: seeded.number, exact: true }) });
  await expect(row).toHaveCount(1);
  await expectInsideWidth(page, row.getByRole('link', { name: seeded.number, exact: true }), `the order ${seeded.number}`);
  await expectReachable(page, row.getByText('₹2,360.00', { exact: true }), 'the total');
  // J-15-RATE: a vendor with no agreed rate on file, so no line is priced against one: the list says so, not "Within agreed rates"
  await expectReachable(page, row.getByText('No agreed rate', { exact: true }), 'the Rates cell');
  await expectNoSidewaysScroll(page);
  // Raise an order: reachable in the header, and its form fits the window
  const raiseLink = page.locator('main header.pgh').getByRole('link', { name: 'Raise an order' });
  await expectReachable(page, raiseLink, 'Raise an order');
  await raiseLink.click();
  await expect(page).toHaveURL(/new=1.*#raise-order$/);
  const form = raiseForm(page);
  await expect(form).toBeVisible();
  const create = form.getByRole('button', { name: 'Create a draft order' });
  await formHydrated(create);
  await form.locator('select[name="vendorId"]').selectOption({ label: vendorOption(vendor) });
  await form.locator('select[name="projectId"]').selectOption(prj.id);
  await form.getByLabel('Line 1 description', { exact: true }).fill(L2.description);
  await form.getByLabel('Line 1 unit rate', { exact: true }).fill('1000.00');
  await form.getByLabel('Line 1 quantity', { exact: true }).fill('2');
  await expectReachable(page, create, 'Create a draft order');
  await expectNoSidewaysScroll(page);
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  await create.click();
  await answered;
  await expect(form.locator('.notice:not(.refused) p')).toHaveText(/^PO-\d{4} created as a draft\.$/);
  expect(await poCountVendor(tenant, vendor.id)).toBe(2);
  // the draft is stored with the line as typed (2 at ₹1,000.00), and is listed after a reload
  const made = await db.one(`SELECT id::text AS id, number, state FROM procurement.purchase_orders WHERE tenant_id = $1 AND vendor_id = $2 AND id <> $3`, [tenant.id, vendor.id, seeded.id]);
  expect(made['state']).toBe('draft');
  expect((await poLinesDb(tenant, String(made['id']))).map((l) => [l['quantity_micros'], l['unit_rate']])).toEqual([['2000000', '100000']]);
  await openAt(page, size, `/purchase-orders?q=${encodeURIComponent(String(made['number']))}`);
  const listed = page.locator('main table.lv-t tbody tr').filter({ has: page.getByRole('link', { name: String(made['number']), exact: true }) });
  await expect(listed).toHaveCount(1);
  await expect(listed.getByText('₹2,360.00', { exact: true })).toBeVisible();
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
}

test('T-NFR-023 · web Orders at 375×812', async ({ as, tenant, testId }) => {
  await orders(await as('manager'), PHONE, tenant, testId);
});

test('T-NFR-024 · web Orders at 768×1024', async ({ as, tenant, testId }) => {
  await orders(await as('manager'), TABLET, tenant, testId);
});

async function order(asUser: (credential: string) => Promise<Page>, size: Size, tenant: Tenant, testId: string): Promise<void> {
  const { order: sent } = await waitingOrder(tenant, testId);
  const decider = await deciderOf(tenant);
  // the layout half runs as `director`, which holds every module, so it does not depend on what the decider's role is granted
  const page = await asUser(userOf(tenant, 'director'));
  // 25 at ₹1,450.00 is ₹36,250.00; GST at 18% is ₹6,525.00: ₹42,775.00 in paise
  expect(await poRow(tenant, sent.id)).toMatchObject({ state: 'pending_approval', taxable: '3625000', gst: '652500', gross: '4277500' });
  await openAt(page, size, `/purchase-orders/${sent.id}`);
  await expect(page.locator('main header.pgh h1.pt')).toHaveText(sent.number);
  // the total and its sentence
  await expectReachable(page, page.locator('main [data-hero]').getByText('₹42,775.00', { exact: true }).first(), 'the total');
  // the line, its quantity and its amount: the table may scroll inside its own card, so each is brought into view
  const line = page.locator('main table.tbl tbody tr').filter({ hasText: `Commercial plywood, 18 mm — ${testId}` });
  await expect(line).toHaveCount(1);
  await expectReachable(page, line.locator('td.p1').first(), 'the line description');
  await expectReachable(page, line.locator('td.num.p1'), 'the line amount');
  expect((await poLinesDb(tenant, sent.id)).map((l) => [l['quantity_micros'], l['unit_rate']])).toEqual([['25000000', '145000']]);
  await expectNoSidewaysScroll(page);
  await expectReachable(page, page.getByRole('button', { name: 'Approve' }), 'Approve');
  await expectReachable(page, page.getByRole('button', { name: 'Decline' }), 'Decline');
  // the decision, as the role the chain names (CF-RG-101): while it cannot decide, what every fix of RPT-B-1 and N-01 shares
  const decidePage = await asUser(userOf(tenant, decider.role));
  if (!decider.mayDecide) {
    await expectDeciderRefused(tenant, decider, sent, decidePage);
    return;
  }
  await openAt(decidePage, size, `/purchase-orders/${sent.id}`);
  const approve = decidePage.getByRole('button', { name: 'Approve' });
  await expectReachable(decidePage, approve, 'Approve');
  await approve.click();
  await expect(decidePage.locator('main header.pgh .pill').first()).toHaveText('Approved');
  expect(await decisionsOf(tenant.id, sent.id)).toEqual(['approved']);
  expect(await orderStateOf(tenant.id, sent.id)).toBe('approved');
  await decidePage.reload();
  await expect(decidePage.locator('main header.pgh .pill').first()).toHaveText('Approved');
  await expectNoSidewaysScroll(decidePage);
  await expectNotThrottled(decidePage);
}

test('T-NFR-025 · web an order at 375×812', async ({ asUser, tenant, testId }) => {
  await order(asUser, PHONE, tenant, testId);
});

test('T-NFR-026 · web an order at 768×1024', async ({ asUser, tenant, testId }) => {
  await order(asUser, TABLET, tenant, testId);
});
