import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { randomUUID } from 'node:crypto';
import { isoDate, uniqueCode } from '../support/ids';
import {
  PROVISION,
  RS,
  ownWorld,
  as,
  userOf,
  makeVendor,
  makeOrder,
  submitBill,
  acknowledgeBill,
  payOk,
  recordHolding,
  open,
  pane,
  listTable,
  pagerLine,
  fxBill,
  payViaUi,
  raiseInvoiceApi,
  raiseViaUi,
  releaseForm,
  extraProject,
} from './_helpers';

/**
 * The paged lists over 55 records (the plan's FX-PAGE): T-MNY-023, -024, -030
 * (Bills), -088 (Payments), -107 (Retention), -165 (Client billing), and the
 * three rows that write after them: T-MNY-071, -117 and -140.
 *
 * One tenant, built once, in serial mode so one worker builds it: 55 bills of
 * one vendor with no TDS section, every one paid on its own day (so `paid_on`
 * orders the vouchers with no tie), 55 retention holdings on 55 orders, and 55
 * invoices on 55 different days.
 *
 * Plan deviations:
 * - The lists' default page is 50 rows (`DEFAULT_PAGE_SIZE`, `lib/lists.ts:17`),
 *   not 25. The readers choose 25 per page from the pager, so the ranges are the
 *   plan's; the three writers date their record older than every one of the 55,
 *   so it falls beyond the first 50 rows the list draws, and its pane is read by its id (CF-MNY-08);
 * - T-MNY-030 opens the 51st bill, not "row 40" (row 40 is on page 1 of 50).
 * - The 55 vouchers are the 55 bills' payments, so the bills list holds 55.
 */

test.describe.configure({ mode: 'serial' });

const N = 55;
const pad = (n: number): string => String(n).padStart(2, '0');

const built = ownWorld('page', undefined, async (w) => {
  const vendor = await makeVendor(w, 'N', 'T-MNY-PAGE');
  const order = await makeOrder(w, vendor, { grossPaise: RS(500_000) });
  for (let i = 0; i < N; i += 1) {
    const bill = await submitBill(w, vendor, order, { billNumber: `PG/${pad(i)}`, claimedPaise: RS(1_000) });
    await acknowledgeBill(w, bill, RS(1_000), '0', isoDate(15));
    await payOk(w, bill.id, isoDate(-i), `UTR PG${pad(i)}`);
  }
  for (let i = 0; i < N; i += 1) {
    const holder = await makeVendor(w, 'N', 'T-MNY-PAGE', `h${pad(i)}`);
    const held = await makeOrder(w, holder, { grossPaise: RS(100_000) });
    await recordHolding(w, held.id, 500);
  }
  for (let i = 0; i < N; i += 1) await raiseInvoiceApi(w, { taxable: '1000050', invoiceDate: isoDate(-i), expectedOn: isoDate(30 - i) });
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION + 900_000);
  await built();
});

/** What each page of a list shows, found by walking Next from 25 per page. */
async function walk(page: Page, path: string, unit: string, key: (page: Page) => Promise<string[]>): Promise<{ pages: string[][]; page2Url: string }> {
  await open(page, path);
  await expectNotThrottled(page);
  await page.locator('main .pager summary.per').click();
  await page.getByRole('dialog', { name: 'Rows per page' }).getByRole('link', { name: '25 per page' }).click();
  await expect(page).toHaveURL(/[?&]limit=25(&|$)/);
  const next = page.locator('main .pager').getByRole('link', { name: 'Next page' });
  const prev = page.locator('main .pager').getByRole('link', { name: 'Previous page' });
  const pages: string[][] = [];
  expect(await pagerLine(page)).toBe(`Total ${String(N)} ${unit} · 25 per page · 1–25`);
  pages.push(await key(page));
  await next.click();
  await expect(page.locator('main .pager .count')).toContainText('· 26–50');
  expect(await pagerLine(page)).toBe(`Total ${String(N)} ${unit} · 25 per page · 26–50`);
  const page2Url = page.url();
  pages.push(await key(page));
  await next.click();
  await expect(page.locator('main .pager .count')).toContainText('· 51–55');
  expect(await pagerLine(page)).toBe(`Total ${String(N)} ${unit} · 25 per page · 51–55`);
  pages.push(await key(page));
  await expect(listTable(page).locator('tbody tr')).toHaveCount(5);
  await prev.click();
  await expect(page.locator('main .pager .count')).toContainText('· 26–50');
  expect(await key(page)).toEqual(pages[1]);
  return { pages, page2Url };
}

function expectNoRepeats(pages: string[][], expected: string[]): void {
  const union = pages.flat();
  expect(new Set(union).size).toBe(N);
  expect([...union].sort()).toEqual([...expected].sort());
}

/** The identity of each row of the list, once the rows are drawn. */
async function rowIds(page: Page): Promise<string[]> {
  await expect(listTable(page).locator('tbody tr').first()).toBeVisible();
  return listTable(page).locator('tbody tr a.row-id').allInnerTexts();
}

const billNumbers = rowIds;

test('T-MNY-023 · Bills L5: next, previous, per-page, deep link and count', async ({ asUser }) => {
  const { tenant } = await built();
  const finance = userOf(tenant, 'finance');
  const page = await asUser(finance);
  const { pages, page2Url } = await walk(page, '/money/bills?view=all', 'bills', billNumbers);
  const list = expectStatus(await as(await built(), 'finance').get<{ count: number }>('/api/v1/purchase-orders/bills?view=all'), 200, 'bills');
  expect(list.count).toBe(N);
  const inDb = await db.many(`SELECT bill_number FROM procurement.vendor_bills WHERE tenant_id = $1`, [tenant.id]);
  expectNoRepeats(pages, inDb.map((r) => String(r['bill_number'])));
  // 50 per page shows 50 rows
  await open(page, '/money/bills?view=all&limit=50');
  await expect(listTable(page).locator('tbody tr')).toHaveCount(50);
  expect(await pagerLine(page)).toBe(`Total ${String(N)} bills · 50 per page · 1–50`);
  // the deep link, in another window, shows the rows of page 2
  const other = await asUser(finance);
  await other.goto(page2Url);
  expect(await billNumbers(other)).toEqual(pages[1]);
});

test('T-MNY-024 · Bills L5: the row range trusts `from` in the address', { tag: ['@bug'] }, async ({ asUser }) => {
  const { tenant } = await built();
  const page = await asUser(userOf(tenant, 'finance'));
  const { page2Url } = await walk(page, '/money/bills?view=all', 'bills', billNumbers);
  const url = new URL(page2Url);
  expect(url.searchParams.get('from')).toBe('26');
  url.searchParams.set('from', '40');
  await page.goto(url.toString());
  await expectNotThrottled(page);
  await expect(listTable(page).locator('tbody tr')).toHaveCount(25);
  await bug('D-14', {
    symptom: async () => {
      expect(await pagerLine(page)).toBe(`Total ${String(N)} bills · 25 per page · 40–64`);
    },
    fixed: async () => {
      expect(await pagerLine(page)).toBe(`Total ${String(N)} bills · 25 per page · 26–50`);
    },
  });
});

test('T-MNY-030 · Bills: a bill beyond the first page opens its pane', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await built();
  const all = expectStatus(await as(w, 'finance').get<{ items: Array<{ id: string; billNumber: string }> }>('/api/v1/purchase-orders/bills?view=all&limit=100'), 200, 'bills');
  const beyond = all.items[50];
  if (beyond === undefined) throw new Error('fewer than 51 bills');
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, `/money/bills?view=all&bill=${beyond.id}`);
  await expectNotThrottled(page);
  await expect(listTable(page).locator('tbody tr')).toHaveCount(50);
  await bug('CF-MNY-08', {
    symptom: async () => {
      await expect(pane(page)).toHaveCount(0);
    },
    fixed: async () => {
      // CF-MNY-08: the bill the address names, read by its id, though it is past the 50 rows the list draws
      await expect(pane(page)).toBeVisible();
      await expect(pane(page).locator('h2.pane-t')).toContainText(beyond.billNumber);
    },
  });
});

test('T-MNY-088 · Payments L5: paging over 55 vouchers', async ({ asUser }) => {
  const w = await built();
  const page = await asUser(userOf(w.tenant, 'finance'));
  const numbers = rowIds;
  const { pages, page2Url } = await walk(page, '/money/payments', 'payments', numbers);
  const inDb = await db.many(`SELECT number FROM finance.vendor_payments WHERE tenant_id = $1 ORDER BY paid_on DESC, id`, [w.tenant.id]);
  expectNoRepeats(pages, inDb.map((r) => String(r['number'])));
  // newest paid_on first: the first page is the 25 latest dates, in order
  const latest = await db.many(`SELECT number FROM finance.vendor_payments WHERE tenant_id = $1 ORDER BY paid_on DESC LIMIT 25`, [w.tenant.id]);
  expect(pages[0]).toEqual(latest.map((r) => String(r['number'])));
  const other = await asUser(userOf(w.tenant, 'finance'));
  await other.goto(page2Url);
  expect(await numbers(other)).toEqual(pages[1]);
});

test('T-MNY-107 · Retention L5: paging over 55 holdings', async ({ asUser }) => {
  const w = await built();
  const page = await asUser(userOf(w.tenant, 'finance'));
  const orders = rowIds;
  const { pages } = await walk(page, '/retention', 'holdings', orders);
  const inDb = await db.many(
    `SELECT o.number FROM procurement.retention_holdings h JOIN procurement.purchase_orders o ON o.tenant_id = h.tenant_id AND o.id = h.purchase_order_id WHERE h.tenant_id = $1`,
    [w.tenant.id],
  );
  expectNoRepeats(pages, inDb.map((r) => String(r['number'])));
  // CF-MNY-08: a holding opened by id opens wherever the list's pages and filter put it: the last one the walk reached is past the
  // first page, and a filter that leaves it out (all 55 are held, so Released lists none) still opens it. The pane is titled its order
  const lastPage = pages[pages.length - 1] ?? [];
  const farOrder = lastPage[lastPage.length - 1] ?? '';
  expect(farOrder, 'the walk reached a last page').not.toBe('');
  const far = String(
    await db.value(
      `SELECT h.id::text FROM procurement.retention_holdings h JOIN procurement.purchase_orders o ON o.tenant_id = h.tenant_id AND o.id = h.purchase_order_id WHERE h.tenant_id = $1 AND o.number = $2`,
      [w.tenant.id, farOrder],
    ),
  );
  for (const address of [`/retention?holding=${far}`, `/retention?stage=released&holding=${far}`]) {
    await open(page, address);
    await expectNotThrottled(page);
    await expect(pane(page), address).toBeVisible();
    await expect(pane(page).locator('h2.pane-t'), address).toContainText(farOrder);
  }
});

test('T-MNY-165 · Client billing L5: paging over 55 invoices', async ({ asUser }) => {
  const w = await built();
  const page = await asUser(userOf(w.tenant, 'finance'));
  const numbers = rowIds;
  const { pages, page2Url } = await walk(page, '/money/client-billing', 'invoices', numbers);
  const inDb = await db.many(`SELECT number FROM finance.client_invoices WHERE tenant_id = $1 ORDER BY invoice_date DESC`, [w.tenant.id]);
  expectNoRepeats(pages, inDb.map((r) => String(r['number'])));
  // newest invoice_date first
  expect(pages[0]).toEqual(inDb.slice(0, 25).map((r) => String(r['number'])));
  const other = await asUser(userOf(w.tenant, 'finance'));
  await other.goto(page2Url);
  expect(await numbers(other)).toEqual(pages[1]);
});

test('T-MNY-071 · A back-dated payment still opens its voucher', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await built();
  const bill = await fxBill(w, testId, { kind: 'N', taxable: RS(1_000), gst: '0' });
  const page = await asUser(userOf(w.tenant, 'finance'));
  const paymentId = await payViaUi(page, bill, isoDate(-60));
  const voucher = String(await db.value(`SELECT number FROM finance.vendor_payments WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, paymentId]));
  await expectNotThrottled(page);
  await bug('CF-MNY-08', {
    symptom: async () => {
      await expect(listTable(page).locator('tbody tr')).toHaveCount(50);
      await expect(pane(page)).toHaveCount(0);
    },
    fixed: async () => {
      // CF-MNY-08: the voucher the address names, read by its id, though it is past the rows the list draws
      await expect(pane(page)).toBeVisible();
      await expect(pane(page).locator('h2.pane-t')).toContainText(`Payment voucher ${voucher}`);
    },
  });
  // an id nobody has is said, not drawn as nothing, and no pane opens
  await open(page, `/money/payments?payment=${randomUUID()}`);
  const missing = page.locator('main .notice').filter({ has: page.locator('strong.t', { hasText: /^That payment could not be found$/ }) });
  await expect(missing).toHaveCount(1);
  await expect(missing).toContainText('It is not among the payments you can see: the link may be old.');
  await expect(pane(page)).toHaveCount(0);
  // an id that is no id at all reads the same, and opens nothing
  await open(page, '/money/payments?payment=not-a-uuid');
  await expect(missing).toHaveCount(1);
  await expect(missing).toContainText('It is not among the payments you can see: the link may be old.');
  await expect(pane(page)).toHaveCount(0);
});

test('T-MNY-117 · A back-dated release still opens its voucher', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await built();
  const withheld = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const holding = await recordHolding(w, withheld.orderId, 500);
  await payOk(w, withheld.id, isoDate(-1));
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await releaseForm(page, holding.id);
  await p.locator('input[name="releasedOn"]').fill(isoDate(-60));
  await p.getByRole('button', { name: 'Release retention', exact: true }).click();
  await expect(page).toHaveURL(/\/money\/payments\?payment=/);
  const releasedId = new URL(page.url()).searchParams.get('payment') ?? '';
  const releaseVoucher = String(await db.value(`SELECT number FROM finance.vendor_payments WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, releasedId]));
  await expectNotThrottled(page);
  await bug('CF-MNY-08', {
    symptom: async () => {
      await expect(pane(page)).toHaveCount(0);
    },
    fixed: async () => {
      // CF-MNY-08: the release's own voucher, read by its id
      await expect(pane(page)).toBeVisible();
      await expect(pane(page).locator('h2.pane-t')).toContainText(`Payment voucher ${releaseVoucher}`);
    },
  });
  // a holding nobody has is said, and no pane opens
  await open(page, `/retention?holding=${randomUUID()}`);
  const noHolding = page.locator('main .notice').filter({ has: page.locator('strong.t', { hasText: /^That holding could not be found$/ }) });
  await expect(noHolding).toHaveCount(1);
  await expect(noHolding).toContainText('It is not among the retention holdings you can see: the link may be old.');
  await expect(pane(page)).toHaveCount(0);
});

test('T-MNY-140 · A back-dated invoice still opens its pane', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await built();
  const page = await asUser(userOf(w.tenant, 'finance'));
  const invoiceId = await raiseViaUi(page, w, { dated: isoDate(-60), expected: isoDate(-30), certified: '' });
  const issued = await db.one(`SELECT number, project_id::text AS project_id FROM finance.client_invoices WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, invoiceId]);
  await expectNotThrottled(page);
  await bug('CF-MNY-08', {
    symptom: async () => {
      await expect(pane(page)).toHaveCount(0);
    },
    fixed: async () => {
      // CF-MNY-08: the invoice the address names, read by its id, though it is past the rows the list draws
      await expect(pane(page)).toBeVisible();
      await expect(pane(page).locator('h2.pane-t')).toContainText(`Tax invoice ${String(issued['number'])}`);
    },
  });
  // an id nobody has is said, and no pane opens
  await open(page, `/money/client-billing?invoice=${randomUUID()}`);
  const missing = page.locator('main .notice').filter({ has: page.locator('strong.t', { hasText: /^That invoice could not be found$/ }) });
  await expect(missing).toHaveCount(1);
  await expect(missing).toContainText('It is not among the invoices you can see: the link may be old.');
  await expect(pane(page)).toHaveCount(0);
  // inside another project the same invoice is not among that project's: it is said with that project's code, and no pane opens
  const other = await extraProject(w, uniqueCode('OTH', testId, 20), 'Another project of this firm', 'Nilgiri Tech Pvt Ltd');
  expect(other.id).not.toBe(String(issued['project_id']));
  await open(page, `/projects/${other.id}/client-billing?invoice=${invoiceId}`);
  const elsewhere = page.locator('main .notice').filter({ has: page.locator('strong.t', { hasText: /^That invoice could not be found$/ }) });
  await expect(elsewhere).toHaveCount(1);
  await expect(elsewhere).toContainText(`It is not among the invoices on ${other.code}: the link may be old.`);
  await expect(pane(page)).toHaveCount(0);
});
