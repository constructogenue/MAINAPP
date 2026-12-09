import { DEMO_TENANTS } from '../../../scripts/demo-principals.mjs';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { api, expectStatus } from '../support/api';
import { inviteStaff } from '../support/tenants';
import { db, grantsVersion } from '../support/db';
import { isoDate, todayIST } from '../support/ids';
import {
  PROVISION,
  WIDE,
  RS,
  UNREACHABLE,
  ownWorld,
  freshWorld,
  as,
  userOf,
  fxBill,
  recordHolding,
  payOk,
  payViaUi,
  open,
  pane,
  fact,
  applyFilter,
  searchFor,
  listTable,
  pagerLine,
  inr,
  statOf,
  headers,
  extraStaff,
  openColumns,
  columnsOf,
  saveCurrentAsView,
  listTitle,
  openViewsMenu,
  viewsMenu,
  voucherUrl,
  storedColumns,
  bugAll,
} from './_helpers';

/**
 * T-MNY-006, -007, -086, -087, -089 to -096: the Payments list and the voucher
 * pane (`money/payments/page.tsx`).
 *
 * Own tenant per worker. Every payment here is dated three days back except the
 * one T-MNY-089 makes today, so "the newest voucher is first" is decided by the
 * date and not by the id that breaks a tie. T-MNY-095 reads a whole tile
 * ("Paid this month"), so it has a tenant of its own. Saved views and columns
 * are per person, so those rows use a login of their own.
 *
 * Plan deviation: saved views are `workflow.saved_views` (the plan writes
 * `shell.`); the 55-voucher paging row (T-MNY-088) is in `paging.spec.ts`.
 */

const world = ownWorld('payments');

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const T = todayIST();
const EARLIER = isoDate(-3);

test('T-MNY-006 · Payments renders for finance with this month\'s totals', { tag: ['@bug'] }, async ({ asUser }) => {
  const demo = DEMO_TENANTS[1];
  if (demo === undefined) throw new Error('no second demo tenant');
  const finance = demo.finance.email;
  const page = await asUser(finance);
  await page.setViewportSize(WIDE);
  await open(page, '/money/payments');
  await expectNotThrottled(page);
  const list = expectStatus(
    await api(finance).get<{ summary: { month: string; paidThisMonth: { count: number; net: string; tds: string; retention: string }; retentionHeld: string } }>('/api/v1/money/payments'),
    200,
    'payments',
  );
  const s = list.summary;
  await expect(page.locator('main h1')).toContainText('All payments');
  await expect(page.locator('main header.pgh')).toContainText(`what went out, what was deducted, what was withheld · ${String(s.paidThisMonth.count)} paid in ${s.month}`);
  await expect(headers(page)).toHaveText(['Paid on', 'Voucher', 'Paid to', 'For', 'Tax', 'Net paid', 'Attachment']);
  // the tiles are the database's sums for the month, and for what is held
  const tenantId = String(await db.value(`SELECT id FROM tenancy.tenants WHERE slug = $1`, [demo.slug]));
  const sum = async (column: string): Promise<string> =>
    String(await db.value(`SELECT coalesce(sum(${column}), 0)::text FROM finance.vendor_payments WHERE tenant_id = $1 AND to_char(paid_on, 'YYYY-MM') = $2`, [tenantId, s.month]));
  expect(s.paidThisMonth.net).toBe(await sum('net_paid'));
  expect(s.paidThisMonth.tds).toBe(await sum('tds_amount'));
  expect(s.paidThisMonth.retention).toBe(await sum('retention_withheld'));
  const held = String(
    await db.value(
      `SELECT (coalesce(sum(retention_withheld) FILTER (WHERE kind = 'bill'), 0) - coalesce(sum(net_paid) FILTER (WHERE kind = 'retention_release'), 0))::text FROM finance.vendor_payments WHERE tenant_id = $1`,
      [tenantId],
    ),
  );
  expect(s.retentionHeld).toBe(held);
  // D-18: the tile prints the money out with a minus sign
  await bug('D-18', {
    symptom: async () => {
      await expect(statOf(page, 'Paid this month').locator('.v')).toHaveText(`−${inr(s.paidThisMonth.net)}`);
    },
    fixed: async () => {
      await expect(statOf(page, 'Paid this month').locator('.v')).toHaveText(inr(s.paidThisMonth.net));
    },
  });
  await expect(statOf(page, 'Tax deducted this month').locator('.v')).toHaveText(inr(s.paidThisMonth.tds));
  await expect(statOf(page, 'Tax deducted this month')).toContainText('to deposit by the 7th of next month');
  await expect(statOf(page, 'Retention withheld this month').locator('.v')).toHaveText(inr(s.paidThisMonth.retention));
  await expect(statOf(page, 'Retention held').locator('.v')).toHaveText(inr(s.retentionHeld));
});

test('T-MNY-007 · Payments and vouchers, with every vendor\'s PAN, are closed to sales and site', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const voucher = await payOk(w, bill.id, EARLIER);
  const vendorPan = bill.vendor.pan ?? '';
  for (const role of ['sales', 'site'] as const) {
    const res = await as(w, role).get('/api/v1/money/payments');
    const page = await asUser(userOf(w.tenant, role));
    await open(page, voucherUrl(bill.vendor.id, voucher.id));
    await expectNotThrottled(page);
    await bugAll(['RPT-C-27', 'N-01'], {
      symptom: async () => {
        expect(res.status, role).toBe(200);
        expect(res.text, role).toContain(vendorPan);
        await expect(pane(page), role).toContainText(vendorPan);
      },
      fixed: async () => {
        expect(res.status, role).toBe(403);
        await expect(pane(page), role).toHaveCount(0);
        expect(await page.locator('body').innerText(), role).not.toContain(vendorPan);
      },
    });
  }
  // a role with Payments that reaches only its own projects: the firm's tax deposit and registers are not a part it can
  // be shown (ADR-0018). No default role is this; a firm can make one
  const admin = as(w, 'admin');
  expectStatus(await admin.post('/api/v1/identity/roles', { key: 'payer_own', label: 'Payer, own projects' }), [200, 201, 409], 'the role');
  expectStatus(await admin.put('/api/v1/identity/roles/payer_own/grants', { modules: ['dashboard', 'payments'], actions: [], expectedGrantsVersion: await grantsVersion(w.tenant.id, 'payer_own') }), [200, 204], 'its grants');
  const payer = await inviteStaff(admin, `payer.${testId.toLowerCase()}.${w.tenant.slug}@regress.example`, ['payer_own'], 'Own-project payer');
  const page = await asUser(payer);
  await open(page, '/money/payments');
  await expect(statOf(page, 'Paid this month')).toBeVisible();
  await expect(statOf(page, 'Tax deducted this month')).toHaveCount(0);
  await open(page, '/money/tds');
  await expect(page.getByRole('heading', { level: 1, name: 'Outside your role', exact: true })).toBeVisible();
  await expect(page.locator('main')).toContainText('See every project');
});

test('T-MNY-086 · Payments L2: a voucher can be found by UTR or number', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  await recordHolding(w, bill.orderId, 500);
  const voucher = await payOk(w, bill.id, EARLIER, 'UTR SBIN0001234567');
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/payments');
  await expectNotThrottled(page);
  const box = page.locator('main .lv-q input[type="search"]');
  await bug('D-19', {
    symptom: async () => {
      await expect(box).toHaveCount(0);
    },
    fixed: async () => {
      await expect(box).toHaveCount(1);
      await searchFor(page, 'UTR SBIN0001234567');
      await expect(listTable(page).locator('tbody tr', { hasText: voucher.number })).toHaveCount(1);
      await searchFor(page, voucher.number);
      await expect(listTable(page).locator('tbody tr', { hasText: voucher.number })).toHaveCount(1);
    },
  });
});

test('T-MNY-087 · Payments L3: the vendor filter and "filtered from"', async ({ asUser, testId }) => {
  const w = await world();
  const c = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/1` });
  const i = await fxBill(w, testId, { kind: 'I', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/2` });
  const pc = await payOk(w, c.id, EARLIER);
  const pi = await payOk(w, i.id, EARLIER);
  const finance = as(w, 'finance');
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/payments');
  await expectNotThrottled(page);
  await applyFilter(page, 'Vendor', { label: i.vendor.name });
  const filtered = expectStatus(await finance.get<{ count: number }>(`/api/v1/money/payments?vendorId=${i.vendor.id}`), 200, 'filtered').count;
  const everything = expectStatus(await finance.get<{ count: number }>('/api/v1/money/payments'), 200, 'unfiltered').count;
  expect(filtered).toBe(1);
  await expect(listTable(page).locator('tbody tr')).toHaveCount(1);
  await expect(listTable(page).locator('tbody tr')).toContainText(pi.number);
  await expect(listTable(page).locator('tbody tr', { hasText: pc.number })).toHaveCount(0);
  expect(await pagerLine(page)).toBe(`Total 1 payment filtered from ${String(everything)} · 50 per page · 1–1`);
  await expect(page.locator('main .chips .tag')).toContainText(i.vendor.name);
  await page.locator('main .chips').getByRole('link', { name: 'Clear all' }).click();
  await expect(page).toHaveURL(/\/money\/payments$/);
  await expect(page.locator('main .chips')).toHaveCount(0);
  await expect(listTable(page).locator('tbody tr', { hasText: pc.number })).toHaveCount(1);
});

test('T-MNY-089 · Payments L6: a new voucher appears first', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await payViaUi(page, bill, T);
  await open(page, '/money/payments');
  await expectNotThrottled(page);
  const number = String(await db.value(`SELECT number FROM finance.vendor_payments WHERE tenant_id = $1 AND id = $2`, [w.tenant.id, id]));
  await expect(listTable(page).locator('tbody tr').first()).toContainText(number);
  await page.reload();
  await expect(listTable(page).locator('tbody tr').first()).toContainText(number);
});

test('T-MNY-090 · Payments L7: a read failure is not "Nothing paid yet"', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'), 'web', { dead: true });
  await page.goto('/money/payments');
  await expect(page.getByText(UNREACHABLE)).toBeVisible();
  await expect(page.getByText('Nothing paid yet')).toHaveCount(0);
});

test('T-MNY-091 · Payments: a saved view opens with its vendor', async ({ asUser, testId }) => {
  const w = await world();
  const owner = await extraStaff(w, 'finance', testId);
  const c = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/1` });
  const i = await fxBill(w, testId, { kind: 'I', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/2` });
  const pc = await payOk(w, c.id, EARLIER);
  const pi = await payOk(w, i.id, EARLIER);
  const page = await asUser(owner);
  await open(page, '/money/payments');
  await applyFilter(page, 'Vendor', { label: c.vendor.name });
  const name = `Kaveri payments ${testId}`;
  await saveCurrentAsView(page, name);
  await expect(page).toHaveURL(/\/money\/payments\?view=[0-9a-f-]{36}$/);
  await expectNotThrottled(page);
  const row = await db.one(`SELECT criteria FROM workflow.saved_views WHERE tenant_id = $1 AND list_key = 'payments' AND name = $2`, [w.tenant.id, name]);
  expect(row['criteria']).toEqual({ vendor: c.vendor.id });
  await expect(listTitle(page)).toHaveText(name);
  await expect(listTable(page).locator('tbody tr', { hasText: pc.number })).toHaveCount(1);
  await expect(listTable(page).locator('tbody tr', { hasText: pi.number })).toHaveCount(0);
  // reopen it from the menu on the plain list
  await open(page, '/money/payments');
  await openViewsMenu(page);
  await viewsMenu(page).getByRole('option', { name: new RegExp(`^${name}`) }).click();
  await expect(listTitle(page)).toHaveText(name);
  await expect(listTable(page).locator('tbody tr', { hasText: pi.number })).toHaveCount(0);
});

test('T-MNY-092 · Payments: a chip\'s × under a saved view removes the filter', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const owner = await extraStaff(w, 'finance', testId);
  const c = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/1` });
  const i = await fxBill(w, testId, { kind: 'I', taxable: RS(10_000), gst: RS(1_800), number: `KB/${testId}/2` });
  await payOk(w, c.id, EARLIER);
  const pi = await payOk(w, i.id, EARLIER);
  const page = await asUser(owner);
  await open(page, '/money/payments');
  await applyFilter(page, 'Vendor', { label: c.vendor.name });
  await saveCurrentAsView(page, `Kaveri ${testId}`);
  await expect(page).toHaveURL(/\?view=/);
  await expectNotThrottled(page);
  await page.locator('main .chips .tag').getByRole('link', { name: `Remove the filter Vendor: ${c.vendor.name}` }).click();
  await bug('CF-CRM-11', {
    symptom: async () => {
      await expect(page.locator('main .chips .tag')).toContainText(c.vendor.name);
      await expect(listTable(page).locator('tbody tr', { hasText: pi.number })).toHaveCount(0);
      await page.locator('main .chips').getByRole('link', { name: 'Clear all' }).click();
      await expect(page.locator('main .chips .tag')).toContainText(c.vendor.name);
    },
    fixed: async () => {
      await expect(page.locator('main .chips')).toHaveCount(0);
      await expect(listTable(page).locator('tbody tr', { hasText: pi.number })).toHaveCount(1);
    },
  });
});

test('T-MNY-093 · Payments: the Columns control', async ({ asUser, testId }) => {
  const w = await world();
  const owner = await extraStaff(w, 'finance', testId);
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(10_000), gst: RS(1_800) });
  await payOk(w, bill.id, EARLIER);
  const page = await asUser(owner);
  await page.setViewportSize(WIDE);
  await open(page, '/money/payments');
  await expectNotThrottled(page);
  await expect(headers(page)).toHaveText(['Paid on', 'Voucher', 'Paid to', 'For', 'Tax', 'Net paid', 'Attachment']);
  const pop = await openColumns(page);
  await expect(pop.locator('input[name="column"][value="voucher"]')).toBeDisabled();
  await pop.getByLabel('Tax').uncheck();
  await pop.getByRole('button', { name: 'Apply' }).click();
  await expect(headers(page)).toHaveText(['Paid on', 'Voucher', 'Paid to', 'For', 'Net paid', 'Attachment']);
  expect(await columnsOf(owner, 'payments')).toEqual(['on', 'to', 'for', 'net', 'clip']);
  expect(await storedColumns(w, owner, 'payments')).toEqual(['on', 'to', 'for', 'net', 'clip']);
  await page.reload();
  await expect(headers(page)).toHaveText(['Paid on', 'Voucher', 'Paid to', 'For', 'Net paid', 'Attachment']);
});

test('T-MNY-094 · Payments: the voucher pane shows every figure the server holds', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  await recordHolding(w, bill.orderId, 500);
  const voucher = await payOk(w, bill.id, EARLIER, 'UTR SBIN0001234567');
  const item = expectStatus(
    await as(w, 'finance').get<{ items: Array<Record<string, string | number | null>> }>(`/api/v1/money/payments?vendorId=${bill.vendor.id}`),
    200,
    'the voucher',
  ).items.find((p) => p['id'] === voucher.id);
  if (item === undefined) throw new Error('the voucher is not in the list');
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, `/money/payments?vendor=${bill.vendor.id}`);
  await expectNotThrottled(page);
  await listTable(page).locator('tbody tr', { hasText: String(item['number']) }).locator('td').nth(2).click();
  const p = pane(page);
  await expect(p.locator('h2.pane-t')).toContainText(`Payment voucher ${String(item['number'])}`);
  await expect(fact(p, 'Paid to')).toHaveText(`${bill.vendor.name} · ${bill.vendor.pan ?? ''}`);
  await expect(fact(p, 'Bill')).toHaveText(bill.billNumber);
  await expect(fact(p, 'Paid on')).toContainText('UTR SBIN0001234567');
  await expect(fact(p, 'Paid on').locator('time')).toHaveAttribute('datetime', new RegExp(`^${EARLIER}`));
  await expect(fact(p, 'Gross')).toHaveText(inr(String(item['grossAmount'])));
  await expect(fact(p, 'Taxable value')).toHaveText(inr(String(item['taxableAmount'])));
  await expect(fact(p, 'Tax deducted')).toContainText(`${inr(String(item['tdsAmount']))} · 194C at 2%`);
  await expect(fact(p, 'Tax deducted')).toContainText('Provisional');
  await expect(fact(p, 'Tax deducted')).toContainText('Deducted');
  await expect(fact(p, 'Retention withheld')).toHaveText(inr(String(item['retentionWithheld'])));
  await expect(fact(p, 'Net paid')).toHaveText(inr(String(item['netPaid'])));
  await expect(fact(p, 'Tally')).toContainText('Not sent');
  await expect(p.locator('.pane-h small a')).toHaveAttribute('href', `/projects/${w.project.id}`);
  await expect(p.getByRole('link', { name: 'Open the full page' })).toHaveAttribute('href', `/purchase-orders/${bill.orderId}`);
});

test('T-MNY-095 · "Net paid" is printed without a minus sign', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  // a tenant of its own: "Paid this month" is the whole tenant's figure
  const fw = await freshWorld(testInfo, 'net095', ['admin', 'proc', 'finance']);
  const bill = await fxBill(fw, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  await recordHolding(fw, bill.orderId, 500);
  const voucher = await payOk(fw, bill.id, T);
  const page = await asUser(userOf(fw.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, `/money/payments?payment=${voucher.id}`);
  await expectNotThrottled(page);
  expect(String(await db.value(`SELECT net_paid::text FROM finance.vendor_payments WHERE tenant_id = $1 AND id = $2`, [fw.tenant.id, voucher.id]))).toBe('5505000');
  const cell = listTable(page).locator('tbody tr').first().locator('td').nth(6);
  const tile = statOf(page, 'Paid this month').locator('.v');
  await bug('D-18', {
    symptom: async () => {
      await expect(cell).toContainText('−₹55,050.00');
      await expect(tile).toHaveText('−₹55,050.00');
    },
    fixed: async () => {
      await expect(cell).toHaveText('₹55,050.00');
      await expect(tile).toHaveText('₹55,050.00');
    },
  });
});

test('T-MNY-096 · Phone: tapping a voucher scrolls to its pane', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  const voucher = await payOk(w, bill.id, EARLIER);
  const page = await asUser(userOf(w.tenant, 'admin'));
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, `/money/payments?vendor=${bill.vendor.id}`);
  await expectNotThrottled(page);
  await listTable(page).locator('tbody tr', { hasText: voucher.number }).click();
  await expect(page).toHaveURL(new RegExp(`[?&]payment=${voucher.id}`));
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
