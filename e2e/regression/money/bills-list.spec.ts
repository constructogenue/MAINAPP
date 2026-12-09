import type { Locator, Page } from '@playwright/test';
import { DEMO_TENANTS } from '../../../scripts/demo-principals.mjs';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { isoDate, todayIST } from '../support/ids';
import {
  PROVISION,
  WIDE,
  RS,
  ownWorld,
  as,
  userOf,
  fxBill,
  makeVendor,
  makeOrder,
  submitBill,
  payOk,
  billUrl,
  open,
  pane,
  fact,
  applyFilter,
  searchFor,
  listTable,
  pagerLine,
  inr,
  statOf,
  oweCard,
  headers,
  extraStaff,
  openColumns,
  columnsOf,
  saveCurrentAsView,
  listTitle,
  paymentOfBill,
  UNREACHABLE,
  bucketOf,
  storedColumns,
  billRow,
} from './_helpers';

/**
 * T-MNY-001 to -005, -016 to -022, -025 to -029, -031 to -034: the Bills list
 * and the pane (`money/bills/list.tsx`), at firm level and inside a project.
 *
 * Own tenant per worker; every list is narrowed with the test's own ID in the
 * search so that its bills are on page 1 (see `_helpers.ts`). Tests that look at
 * a whole figure of the tenant (T-MNY-025) are safe because one worker runs its
 * tests one at a time in its own tenant.
 *
 * Plan deviations:
 * - the "no match" empty state reads "these filters" when the View chip is on
 *   (View All plus a search is two chips, `list.tsx:216`);
 * - saved views are `workflow.saved_views`, preferences `workflow.person_preferences`
 *   (the plan writes `shell.`);
 * - T-MNY-030 and -023/-024 (more than one page) are in `paging.spec.ts`.
 */

const world = ownWorld('bills');

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const T = todayIST();

/** The rows of the list, by their bill numbers (the Bill column). */
async function listedBills(page: Page): Promise<string[]> {
  await expect(listTable(page).locator('tbody tr').first()).toBeVisible();
  return listTable(page).locator('tbody tr a.row-id').allInnerTexts();
}

const rowOf = (page: Page, text: string): Locator => listTable(page).locator('tbody tr', { hasText: text });

test('T-MNY-001 · Bills renders for finance with the firm\'s payables', async ({ asUser }) => {
  const demo = DEMO_TENANTS[0];
  if (demo === undefined) throw new Error('no demo tenant');
  const finance = demo.finance.email;
  const reader = api(finance);
  const page = await asUser(finance);
  await page.setViewportSize(WIDE);
  await open(page, '/money/bills');
  await expectNotThrottled(page);
  await expect(page.locator('main h1')).toContainText('Bills due');
  await expect(page.locator('header.pgh nav[aria-label="Breadcrumb"] li')).toHaveText(['Money']);
  const ageing = expectStatus(await reader.get<{ total: string; today: string }>('/api/v1/purchase-orders/bills/ageing'), 200, 'ageing');
  expect(ageing.today).toBe(todayIST());
  const due = expectStatus(await reader.get<{ count: number; items: unknown[]; summary: { weekEnds: string } }>('/api/v1/purchase-orders/bills?view=due'), 200, 'due bills');
  await expect(page.locator('main header.pgh')).toContainText(`gross, as each vendor claimed · this week ends ${due.summary.weekEnds}`);
  await expect(oweCard(page, 'Total payables').locator('.owe-total .fig')).toHaveText(inr(ageing.total));
  for (const label of ['Due this week', 'Due next week', 'To acknowledge']) await expect(statOf(page, label)).toHaveCount(1);
  for (const label of ['Current', '1–30 days', '31–60 days', '60+ days']) await expect(bucketOf(oweCard(page, 'Total payables'), label)).toHaveCount(1);
  await expect(headers(page)).toHaveText(['Due', 'Bill', 'Vendor', 'Project · order', 'Status', 'Claimed', 'Attachment']);
  // the pager total is the API's count, over every page
  await expect.poll(async () => pagerLine(page)).toContain(`Total ${String(due.count)} `);
  // the figure is the sum of the acknowledged, unpaid claims of that tenant
  const tenantId = String(await db.value(`SELECT id FROM tenancy.tenants WHERE slug = $1`, [demo.slug]));
  const sum = String(await db.value(`SELECT coalesce(sum(amount_claimed), 0)::text FROM procurement.vendor_bills WHERE tenant_id = $1 AND state = 'acknowledged' AND paid_on IS NULL`, [tenantId]));
  expect(ageing.total).toBe(sum);
});

test('T-MNY-002 · Bills renders for accountant and director, with the Pay form on an acknowledged bill', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  for (const role of ['accountant', 'director'] as const) {
    const page = await asUser(userOf(w.tenant, role));
    await open(page, billUrl(bill));
    await expectNotThrottled(page);
    const p = pane(page);
    await expect(p.locator('h2.pane-t'), role).toContainText(bill.billNumber);
    await expect(p.getByLabel('Paid on'), role).toBeVisible();
    await expect(p.getByLabel('Bank reference'), role).toBeVisible();
    await expect(p.getByRole('button', { name: 'Pay this bill' }), role).toHaveCount(1);
    await expect(p, role).toContainText('Tax is deducted and retention withheld at the provisional rates; the voucher shows how.');
  }
});

test('T-MNY-003 · Bills is closed to roles without the payments module', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  for (const role of ['sales', 'site', 'zero'] as const) {
    const res = await as(w, role).get('/api/v1/purchase-orders/bills');
    const page = await asUser(userOf(w.tenant, role));
    await open(page, billUrl(bill));
    await expectNotThrottled(page);
    await bug('N-01', {
      symptom: async () => {
        expect(res.status, role).toBe(200);
        await expect(pane(page), role).toBeVisible();
      },
      fixed: async () => {
        expect(res.status, role).toBe(403);
        await expect(pane(page), role).toHaveCount(0);
        await expect(page.locator('main table.lv-t'), role).toHaveCount(0);
        await expect(page.locator('nav a[href="/money/bills"]'), role).toHaveCount(0);
      },
    });
  }
});

test('T-MNY-004 · Project › Bills shows only that project\'s bills, with the project\'s header', async ({ asUser, testId }) => {
  const w = await world();
  const v = await makeVendor(w, 'C', testId);
  const a = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), vendor: v, number: `KB/${testId}/1` });
  const b = await fxBill(w, testId, { kind: 'C', taxable: RS(20_000), gst: RS(3_600), vendor: v, number: `KB/${testId}/2` });
  const other = await fxBill(w, testId, { kind: 'C', taxable: RS(30_000), gst: RS(5_400), vendor: v, number: `KB/${testId}/3`, projectId: w.project2.id });
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, `/projects/${w.project.id}/bills?view=all&q=${encodeURIComponent(`KB/${testId}/`)}`);
  await expectNotThrottled(page);
  await expect(page.locator('header.pgh nav[aria-label="Breadcrumb"] li')).toHaveText(['KOR-01', 'Commercial']);
  await expect(headers(page)).toContainText(['Order']);
  await expect(headers(page)).not.toContainText(['Project · order']);
  await expect(page.locator('main .lv-q details.fwrap > summary', { hasText: /^\s*Project:/ })).toHaveCount(0);
  expect((await listedBills(page)).sort()).toEqual([a.billNumber, b.billNumber].sort());
  expect(await listedBills(page)).not.toContain(other.billNumber);
  // the rows are the project's bills of this test, by the database
  const inDb = await db.many(
    `SELECT b.bill_number FROM procurement.vendor_bills b JOIN procurement.purchase_orders o ON o.tenant_id = b.tenant_id AND o.id = b.purchase_order_id
      WHERE b.tenant_id = $1 AND o.project_id = $2 AND b.bill_number LIKE $3 ORDER BY b.bill_number`,
    [w.tenant.id, w.project.id, `KB/${testId}/%`],
  );
  expect(inDb.map((r) => String(r['bill_number']))).toEqual([a.billNumber, b.billNumber].sort());
  // the owe card is the project's, not the firm's
  const narrowed = expectStatus(await as(w, 'finance').get<{ total: string }>(`/api/v1/purchase-orders/bills/ageing?projectId=${w.project.id}`), 200, 'ageing of the project');
  const firm = expectStatus(await as(w, 'finance').get<{ total: string }>('/api/v1/purchase-orders/bills/ageing'), 200, 'ageing of the firm');
  expect(narrowed.total).not.toBe(firm.total);
  await expect(oweCard(page, 'Total payables').locator('.owe-total .fig')).toHaveText(inr(narrowed.total));
});

test('T-MNY-005 · Project › Bills for an unknown project id says so', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.goto('/projects/00000000-0000-4000-8000-000000000000/bills');
  await expectNotThrottled(page);
  await expect(page.getByText('This project could not be found')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to Projects' })).toHaveAttribute('href', '/projects');
  await expect(page.locator('main table.lv-t')).toHaveCount(0);
});

test('T-MNY-016 · Bills L2: search by bill number, partial vendor name, case, and a miss', async ({ asUser, testId }) => {
  const w = await world();
  const c = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/1` });
  const i = await fxBill(w, testId, { kind: 'I', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/2` });
  await fxBill(w, testId, { kind: 'N', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/3` });
  const finance = as(w, 'finance');
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/bills?view=all');
  await expectNotThrottled(page);

  const countOf = async (q: string): Promise<number> => expectStatus(await finance.get<{ count: number }>(`/api/v1/purchase-orders/bills?view=all&q=${encodeURIComponent(q)}`), 200, 'count').count;
  await searchFor(page, i.billNumber);
  await expect(page).toHaveURL(/q=/);
  expect(await listedBills(page)).toEqual([i.billNumber]);
  expect(await countOf(i.billNumber)).toBe(1);

  // the plan's `kaveri`: every Kaveri vendor's bills (the tenant holds others'), the same rows in either case
  const rowsFor = async (q: string): Promise<string[]> =>
    expectStatus(await finance.get<{ items: Array<{ billNumber: string }> }>(`/api/v1/purchase-orders/bills?view=all&limit=50&q=${q}`), 200, 'rows').items.map((x) => x.billNumber);
  await searchFor(page, 'kaveri');
  const kaveri = await listedBills(page);
  expect(kaveri).toEqual(await rowsFor('kaveri'));
  expect(kaveri).toContain(c.billNumber);
  expect(kaveri).not.toContain(i.billNumber);
  await searchFor(page, 'KAVERI');
  expect(await listedBills(page)).toEqual(kaveri);

  const partial = c.vendor.name.slice(0, c.vendor.name.indexOf(' · ') + 3 + testId.length);
  await searchFor(page, partial);
  const lowerRows = await listedBills(page);
  expect(lowerRows).toEqual([c.billNumber]);
  expect(await countOf(partial)).toBe(1);
  await searchFor(page, partial.toUpperCase());
  expect(await listedBills(page)).toEqual(lowerRows);
  expect(await countOf(partial.toUpperCase())).toBe(1);

  await searchFor(page, 'ZZZ-404');
  const empty = page.locator('main .empty');
  await expect(empty).toContainText('No bill matches these filters');
  await expect(empty).toContainText('View All · Search ZZZ-404. Widen it, or drop one.');
  await expect(empty.getByRole('link', { name: 'Clear the filters' })).toHaveCount(1);
  expect(await countOf('ZZZ-404')).toBe(0);
});

test('T-MNY-017 · Bills L2: a bill in another view is reported as not existing', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), submittedOnly: true });
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, `/money/bills?q=${encodeURIComponent(bill.billNumber)}`);
  await expectNotThrottled(page);
  const empty = page.locator('main .empty');
  await bug('D-06', {
    symptom: async () => {
      await expect(empty).toContainText('No bill matches this filter');
      await expect(empty).not.toContainText('To acknowledge');
    },
    fixed: async () => {
      await expect(rowOf(page, bill.billNumber).or(empty.filter({ hasText: 'in To acknowledge' }))).toHaveCount(1);
    },
  });
});

test('T-MNY-018 · Bills L2: `%` and `_` match literally', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/1` });
  await fxBill(w, testId, { kind: 'I', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/2` });
  const finance = as(w, 'finance');
  const total = expectStatus(await finance.get<{ count: number }>('/api/v1/purchase-orders/bills?view=all'), 200, 'all bills').count;
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/bills?view=all');
  await expectNotThrottled(page);
  for (const [text, encoded] of [['%', '%25'], ['_', '_']] as const) {
    await searchFor(page, text);
    await expect(page).toHaveURL(/q=/);
    const api = expectStatus(await finance.get<{ count: number }>(`/api/v1/purchase-orders/bills?view=all&q=${encoded}`), 200, 'search').count;
    await bug('D-10', {
      symptom: async () => {
        expect(api, text).toBe(total);
        await expect(page.locator('main table.lv-t tbody tr'), text).toHaveCount(Math.min(total, 50));
      },
      fixed: async () => {
        expect(api, text).toBe(0);
        await expect(page.locator('main .empty'), text).toContainText('No bill matches');
      },
    });
  }
});

test('T-MNY-019 · Bills L3: the View filter shows each state', async ({ asUser, testId }) => {
  const w = await world();
  const ack = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/1` });
  const sub = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/2`, submittedOnly: true });
  const paid = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/3` });
  await payOk(w, paid.id, T);
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, `/money/bills?q=${encodeURIComponent(`KB/${testId}/`)}`);
  await expectNotThrottled(page);
  await expect(headers(page).first()).toHaveText('Due');
  expect(await listedBills(page)).toEqual([ack.billNumber]);
  await expect(rowOf(page, ack.billNumber).locator('.pill')).toHaveText('Due');

  await applyFilter(page, 'View', { label: 'To acknowledge' });
  await expect(page).toHaveURL(/view=to_acknowledge/);
  expect(await listedBills(page)).toEqual([sub.billNumber]);
  await expect(rowOf(page, sub.billNumber).locator('.pill')).toHaveText('To acknowledge');
  await expect(headers(page).first()).toHaveText('Submitted');

  await applyFilter(page, 'View', { label: 'Paid' });
  expect(await listedBills(page)).toEqual([paid.billNumber]);
  await expect(rowOf(page, paid.billNumber).locator('.pill')).toHaveText(`Paid ${T}`);

  await applyFilter(page, 'View', { label: 'All' });
  expect((await listedBills(page)).sort()).toEqual([ack.billNumber, sub.billNumber, paid.billNumber].sort());
  // each row's state in the database matches the view it was found in
  expect((await billRow(w, sub.id)).state).toBe('submitted');
  expect((await billRow(w, ack.id)).state).toBe('acknowledged');
  expect((await billRow(w, ack.id)).paidOn).toBeNull();
  expect((await billRow(w, paid.id)).paidOn).toBe(T);
  expect(await paymentOfBill(w, paid.id)).not.toBeNull();
});

test('T-MNY-020 · Bills L3: the Vendor filter, its chip, and Clear', async ({ asUser, testId }) => {
  const w = await world();
  const c = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/1` });
  const i = await fxBill(w, testId, { kind: 'I', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/2` });
  const n = await fxBill(w, testId, { kind: 'N', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/3` });
  const all = [c, i, n].map((b) => b.billNumber).sort();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, `/money/bills?view=all&q=${encodeURIComponent(`KB/${testId}/`)}`);
  await expectNotThrottled(page);
  await applyFilter(page, 'Vendor', { label: c.vendor.name });
  expect(await listedBills(page)).toEqual([c.billNumber]);
  const chip = page.locator('main .chips .tag', { hasText: 'Vendor' });
  await expect(chip).toContainText(c.vendor.name);
  await chip.getByRole('link', { name: `Remove the filter Vendor: ${c.vendor.name}` }).click();
  expect((await listedBills(page)).sort()).toEqual(all);
  await applyFilter(page, 'Vendor', { label: c.vendor.name });
  expect(await listedBills(page)).toEqual([c.billNumber]);
  await page.locator('main .chips').getByRole('link', { name: 'Clear all' }).click();
  await expect(page).toHaveURL(/\/money\/bills$/);
  await expect(page.locator('main .chips')).toHaveCount(0);
});

test('T-MNY-021 · Bills L3: the Project filter; an order with no project reads "Stock"', async ({ asUser, testId }) => {
  const w = await world();
  await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/1` });
  const two = await fxBill(w, testId, { kind: 'I', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/2`, projectId: w.project2.id });
  const stock = await fxBill(w, testId, { kind: 'N', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/3`, projectId: null });
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, `/money/bills?view=all&q=${encodeURIComponent(`KB/${testId}/`)}`);
  await expectNotThrottled(page);
  await applyFilter(page, 'Project', { label: 'KOR-02' });
  expect(await listedBills(page)).toEqual([two.billNumber]);
  await expect(page.locator('main .chips .tag', { hasText: 'Project' })).toContainText('KOR-02');
  await page.locator('main .chips').getByRole('link', { name: 'Clear all' }).click();
  await open(page, `/money/bills?view=all&q=${encodeURIComponent(stock.billNumber)}`);
  await expect(rowOf(page, stock.billNumber).locator('td:nth-child(5)')).toHaveText(`Stock · ${stock.orderNumber}`);
});

test('T-MNY-022 · Bills L3: combined filters intersect', async ({ asUser, testId }) => {
  const w = await world();
  const vc = await makeVendor(w, 'C', testId);
  const vi = await makeVendor(w, 'I', testId);
  const spec = (n: number, vendor: typeof vc, projectId: string) => ({ kind: 'C' as const, taxable: RS(10_000), gst: RS(1_800), vendor, number: `KB/${testId}/${String(n)}`, projectId });
  const b1 = await fxBill(w, testId, spec(1, vc, w.project.id));
  const b2 = await fxBill(w, testId, spec(2, vc, w.project.id));
  await fxBill(w, testId, spec(3, vc, w.project2.id));
  await fxBill(w, testId, spec(4, vi, w.project.id));
  await fxBill(w, testId, spec(5, vi, w.project2.id));
  await fxBill(w, testId, spec(6, vc, w.project2.id));
  const q = `KB/${testId}/`;
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/bills');
  await expectNotThrottled(page);
  await applyFilter(page, 'View', { label: 'All' });
  await applyFilter(page, 'Vendor', { label: vc.name });
  await applyFilter(page, 'Project', { label: 'KOR-01' });
  await searchFor(page, q);
  expect((await listedBills(page)).sort()).toEqual([b1.billNumber, b2.billNumber]);
  const chips = page.locator('main .chips .tag');
  await expect(chips).toHaveCount(4);
  await expect(chips.nth(0)).toContainText('View');
  await expect(chips.nth(3)).toContainText(`Search${q}`);
  const apiCount = expectStatus(
    await as(w, 'finance').get<{ count: number }>(`/api/v1/purchase-orders/bills?view=all&vendorId=${vc.id}&projectId=${w.project.id}&q=${encodeURIComponent(q)}`),
    200,
    'the same filters',
  ).count;
  expect(apiCount).toBe(2);
  await page.locator('main .chips').getByRole('link', { name: 'Clear all' }).click();
  await expect(page).toHaveURL(/\/money\/bills$/);
  await expect(page.locator('main .chips')).toHaveCount(0);
  await expect(listTitle(page)).toContainText('Bills due');
});

test('T-MNY-025 · Bills L6: a new vendor bill appears in To acknowledge and in its stat', async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'C', testId);
  const order = await makeOrder(w, vendor);
  const finance = as(w, 'finance');
  const read = async () => expectStatus(await finance.get<{ summary: { toAcknowledge: { count: number; total: string } } }>('/api/v1/purchase-orders/bills?view=to_acknowledge'), 200, 'summary').summary.toAcknowledge;
  const before = await read();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/bills');
  await expect(statOf(page, 'To acknowledge').locator('.v')).toHaveText(inr(before.total));
  const bill = await submitBill(w, vendor, order, { billNumber: `KB/${testId}/1`, claimedPaise: RS(118_000) });
  await open(page, '/money/bills?view=to_acknowledge');
  await expectNotThrottled(page);
  const after = await read();
  expect(after.count).toBe(before.count + 1);
  expect(after.total).toBe(String(BigInt(before.total) + 11_800_000n));
  await expect(statOf(page, 'To acknowledge').locator('.v')).toHaveText(inr(after.total));
  await expect(statOf(page, 'To acknowledge')).toContainText(`${String(after.count)} ${after.count === 1 ? 'bill' : 'bills'} · sent and not yet checked`);
  await page.goto(`/money/bills?view=to_acknowledge&q=${encodeURIComponent(bill.billNumber)}`);
  expect(await listedBills(page)).toEqual([bill.billNumber]);
  expect(Number(await db.value(`SELECT count(*)::int FROM procurement.vendor_bills WHERE tenant_id = $1 AND bill_number = $2 AND state = 'submitted'`, [w.tenant.id, bill.billNumber]))).toBe(1);
});

test('T-MNY-026 · Bills L7: a read failure is not shown as "nothing here"', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'), 'web', { dead: true });
  await page.goto('/money/bills');
  await expect(page.getByText(UNREACHABLE)).toBeVisible();
  await expect(page.getByText('No bills here')).toHaveCount(0);
  await expect(page.getByText('Nothing is owed')).toHaveCount(0);
});

test('T-MNY-027 · Bills: a saved view opens with its criteria', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const owner = await extraStaff(w, 'finance', testId);
  const c = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/1` });
  const i = await fxBill(w, testId, { kind: 'I', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/2` });
  await payOk(w, c.id, T);
  await payOk(w, i.id, T);
  const page = await asUser(owner);
  await open(page, '/money/bills');
  await applyFilter(page, 'View', { label: 'Paid' });
  await applyFilter(page, 'Vendor', { label: c.vendor.name });
  const name = `Paid · Kaveri ${testId}`;
  await saveCurrentAsView(page, name);
  await expect(page).toHaveURL(/\/money\/bills\?view=[0-9a-f-]{36}$/);
  await expectNotThrottled(page);
  const saved = await db.one(`SELECT criteria FROM workflow.saved_views WHERE tenant_id = $1 AND list_key = 'bills' AND name = $2`, [w.tenant.id, name]);
  expect(saved['criteria']).toEqual({ view: 'paid', vendor: c.vendor.id });
  await bug('CF-MNY-07', {
    symptom: async () => {
      // the address carries ?view=<uuid>, which Bills reads as the bill view, not the saved view
      await expect(listTitle(page)).toHaveText('Bills due');
      await expect(page.locator('main .chips')).toHaveCount(0);
    },
    fixed: async () => {
      await expect(listTitle(page)).toHaveText(name);
      expect(await listedBills(page)).toEqual([c.billNumber]);
    },
  });
});

test('T-MNY-028 · Bills: the Columns control hides a column and remembers it', async ({ asUser, testId }) => {
  const w = await world();
  const owner = await extraStaff(w, 'finance', testId);
  await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800) });
  const page = await asUser(owner);
  await page.setViewportSize(WIDE);
  await open(page, '/money/bills?view=all');
  await expectNotThrottled(page);
  await expect(headers(page)).toHaveText(['Submitted', 'Bill', 'Vendor', 'Project · order', 'Status', 'Claimed', 'Attachment']);
  const pop = await openColumns(page);
  await expect(pop.locator('input[name="column"][value="bill"]')).toBeChecked();
  await expect(pop.locator('input[name="column"][value="bill"]')).toBeDisabled();
  await pop.getByLabel('Vendor').uncheck();
  await pop.getByRole('button', { name: 'Apply' }).click();
  await expect(headers(page)).toHaveText(['Submitted', 'Bill', 'Project · order', 'Status', 'Claimed', 'Attachment']);
  expect(await columnsOf(owner, 'bills')).toEqual(['when', 'project', 'status', 'claimed', 'clip']);
  expect(await storedColumns(w, owner, 'bills')).toEqual(['when', 'project', 'status', 'claimed', 'clip']);
  await page.reload();
  await expect(headers(page)).toHaveText(['Submitted', 'Bill', 'Project · order', 'Status', 'Claimed', 'Attachment']);
  const again = await openColumns(page);
  await again.getByRole('button', { name: 'Back to the default columns' }).click();
  await expect(headers(page)).toHaveText(['Submitted', 'Bill', 'Vendor', 'Project · order', 'Status', 'Claimed', 'Attachment']);
  expect(await columnsOf(owner, 'bills')).toBeUndefined();
  expect(await storedColumns(w, owner, 'bills')).toBeUndefined();
});

test('T-MNY-029 · Bills: a row opens its pane with the bill\'s facts', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, `/money/bills?view=all&q=${encodeURIComponent(bill.billNumber)}`);
  await expectNotThrottled(page);
  await rowOf(page, bill.billNumber).locator('td').nth(2).click();
  await expect(page).toHaveURL(new RegExp(`[?&]bill=${bill.id}`));
  const p = pane(page);
  await expect(p.locator('h2.pane-t')).toContainText(bill.billNumber);
  await expect(p.locator('h2.pane-t .pill')).toHaveText('Due');
  await expect(p.locator('.pane-h small')).toHaveText(`${bill.vendor.name} · ${bill.orderNumber} · KOR-01`);
  await expect(p.locator('.figbox .fig')).toHaveText('₹59,000.00');
  await expect(fact(p, 'Order')).toHaveText(bill.orderNumber);
  await expect(fact(p, 'Period')).toHaveText('Not stated');
  await expect(fact(p, 'Taxable value')).toHaveText('₹50,000.00');
  await expect(fact(p, 'GST')).toHaveText('₹9,000.00');
  await expect(fact(p, 'Paid')).toHaveText('Not yet');
  await expect(fact(p, 'Sent')).toContainText('on the portal');
  await expect(fact(p, 'Due').locator('time')).toHaveAttribute('datetime', new RegExp(`^${isoDate(15)}`));
  await p.getByRole('link', { name: 'Close the record' }).click();
  await expect(page).not.toHaveURL(/[?&]bill=/);
  await expect(pane(page)).toHaveCount(0);
});

test('T-MNY-031 · Bills: the Order link opens the purchase order', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, billUrl(bill));
  await expectNotThrottled(page);
  await fact(pane(page), 'Order').getByRole('link', { name: bill.orderNumber }).click();
  await expect(page).toHaveURL(new RegExp(`/purchase-orders/${bill.orderId}$`));
  await expect(page.locator('main')).toContainText(bill.orderNumber);
});

test('T-MNY-032 · Bills: a paid bill\'s "Paid" link opens its voucher', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const voucher = await payOk(w, bill.id, T);
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, billUrl(bill));
  await expectNotThrottled(page);
  await fact(pane(page), 'Paid').getByRole('link', { name: T }).click();
  await expect(page).toHaveURL(new RegExp(`/money/payments\\?payment=${voucher.id}$`));
  await expect(pane(page).locator('h2.pane-t')).toContainText(`Payment voucher ${voucher.number}`);
  expect(String(await db.value(`SELECT payment_id::text FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, bill.id]))).toBe(voucher.id);
});

test('T-MNY-033 · The paperclip on a bill row is decorative, not a dead link', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, `/money/bills?view=all&q=${encodeURIComponent(bill.billNumber)}`);
  await expectNotThrottled(page);
  const cell = rowOf(page, bill.billNumber).locator('td').last();
  await expect(cell.locator('.clip')).toHaveAttribute('title', 'the vendor’s bill');
  await expect(cell.locator('a, button')).toHaveCount(0);
});

test('T-MNY-034 · Phone: tapping a bill scrolls to its pane', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const page = await asUser(userOf(w.tenant, 'admin'));
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, `/money/bills?view=all&q=${encodeURIComponent(bill.billNumber)}`);
  await expectNotThrottled(page);
  await page.locator('main table.lv-t').scrollIntoViewIfNeeded();
  await rowOf(page, bill.billNumber).click();
  await expect(page).toHaveURL(new RegExp(`[?&]bill=${bill.id}`));
  await expect(pane(page)).toBeVisible();
  await bug('N-20', {
    symptom: async () => {
      await expect.poll(async () => page.evaluate(() => window.scrollY)).toBe(0);
    },
    fixed: async () => {
      await expect(pane(page)).toBeInViewport();
    },
  });
});

test('T-MNY-173 · Payables ageing buckets add up', async ({ asUser, testId }) => {
  const w = await world();
  const specs = [
    { taxable: RS(10_000), dueOn: isoDate(5) },
    { taxable: RS(20_000), dueOn: isoDate(-10) },
    { taxable: RS(30_000), dueOn: isoDate(-45) },
    { taxable: RS(40_000), dueOn: isoDate(-75) },
  ];
  const made = [];
  for (const [n, s] of specs.entries()) made.push(await fxBill(w, testId, { kind: 'C', taxable: s.taxable, gst: '0', dueOn: s.dueOn, number: `KB/${testId}/${String(n + 1)}` }));
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, '/money/bills');
  await expectNotThrottled(page);
  const api = expectStatus(
    await as(w, 'finance').get<{ total: string; buckets: Record<'current' | 'days1to30' | 'days31to60' | 'over60', { total: string }> }>('/api/v1/purchase-orders/bills/ageing'),
    200,
    'ageing',
  );
  const sql = async (cond: string): Promise<string> =>
    String(
      await db.value(
        `SELECT coalesce(sum(amount_claimed), 0)::text FROM procurement.vendor_bills
          WHERE tenant_id = $1 AND state = 'acknowledged' AND paid_on IS NULL AND ${cond}`,
        [w.tenant.id, T],
      ),
    );
  const current = await sql('due_on >= $2::date');
  const d1 = await sql('due_on < $2::date AND ($2::date - due_on) BETWEEN 1 AND 30');
  const d31 = await sql('due_on < $2::date AND ($2::date - due_on) BETWEEN 31 AND 60');
  const d60 = await sql('due_on < $2::date AND ($2::date - due_on) > 60');
  expect([api.buckets.current.total, api.buckets.days1to30.total, api.buckets.days31to60.total, api.buckets.over60.total]).toEqual([current, d1, d31, d60]);
  const card = oweCard(page, 'Total payables');
  await expect(card.locator('.owe-total .fig')).toHaveText(inr(api.total));
  for (const [label, v] of [['Current', current], ['1–30 days', d1], ['31–60 days', d31], ['60+ days', d60]] as const) await expect(bucketOf(card, label), label).toHaveText(inr(v));
  for (const [i, bill] of made.entries()) {
    await page.goto(`/money/bills?q=${encodeURIComponent(bill.billNumber)}`);
    await expect(rowOf(page, bill.billNumber).locator('.pill')).toHaveText(i === 0 ? 'Due' : 'Overdue');
  }
});
