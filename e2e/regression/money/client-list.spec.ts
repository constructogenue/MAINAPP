import type { Page } from '@playwright/test';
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
  UNREACHABLE,
  KOR01_LABEL,
  ownWorld,
  as,
  userOf,
  open,
  inr,
  statOf,
  oweCard,
  headers,
  listTable,
  applyFilter,
  searchFor,
  extraStaff,
  openColumns,
  columnsOf,
  saveCurrentAsView,
  listTitle,
  openViewsMenu,
  viewsMenu,
  raiseInvoiceApi,
  raiseViaUi,
  invoiceById,
  pagerLine,
  type InvoiceRef,
  type World,
  storedColumns,
  invoiceCount,
} from './_helpers';

/**
 * T-MNY-008, -009, -160 to -164, -166 to -169: the Client billing list
 * (`money/client-billing/list.tsx`), at firm level and inside a project.
 *
 * Own tenant per worker, kept under one page (25) of invoices so a list is the
 * whole tenant; every invoice but the one T-MNY-166 raises is dated three days
 * back, so "the newest is first" is decided by the date and not by the id that
 * breaks a tie. Saved views and columns are per person (`extraStaff`).
 *
 * Plan deviation: saved views are `workflow.saved_views` (the plan writes
 * `shell.`). T-MNY-165 (55 invoices) is in `paging.spec.ts`, T-MNY-159 in
 * `empty.spec.ts`.
 */

const world = ownWorld('clientlist');

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const T = todayIST();
const BACK = isoDate(-3);

const old = (w: World, over: { projectId?: string; taxable?: string } = {}): Promise<InvoiceRef> =>
  raiseInvoiceApi(w, { taxable: over.taxable ?? '1000050', invoiceDate: BACK, expectedOn: isoDate(30), ...(over.projectId === undefined ? {} : { projectId: over.projectId }) });

/** The invoice numbers a list shows (the Invoice column). */
async function listed(page: Page): Promise<string[]> {
  await expect(listTable(page).locator('tbody tr').first()).toBeVisible();
  return listTable(page).locator('tbody tr a.row-id').allInnerTexts();
}

async function apiNumbers(w: World, query: string): Promise<string[]> {
  const res = expectStatus(await as(w, 'finance').get<{ items: Array<{ number: string }> }>(`/api/v1/money/client-invoices?${query}`), 200, 'the invoices');
  return res.items.map((i) => i.number);
}

test('T-MNY-008 · Client billing renders for finance with receivables', async ({ asUser }) => {
  const demo = DEMO_TENANTS[1];
  if (demo === undefined) throw new Error('no second demo tenant');
  const finance = demo.finance.email;
  const page = await asUser(finance);
  await page.setViewportSize(WIDE);
  await open(page, '/money/client-billing');
  await expectNotThrottled(page);
  const list = expectStatus(await api(finance).get<{ summary: { invoiced: string; received: string; balance: string; openCount: number } }>('/api/v1/money/client-invoices'), 200, 'invoices');
  const tenantId = String(await db.value(`SELECT id FROM tenancy.tenants WHERE slug = $1`, [demo.slug]));
  const invoiced = String(await db.value(`SELECT coalesce(sum(total), 0)::text FROM finance.client_invoices WHERE tenant_id = $1 AND state = 'issued'`, [tenantId]));
  const received = String(
    await db.value(`SELECT coalesce(sum(r.amount), 0)::text FROM finance.client_receipts r JOIN finance.client_invoices i ON i.tenant_id = r.tenant_id AND i.id = r.invoice_id WHERE r.tenant_id = $1 AND i.state = 'issued'`, [tenantId]),
  );
  expect(list.summary.invoiced).toBe(invoiced);
  expect(list.summary.received).toBe(received);
  expect(list.summary.balance).toBe(String(BigInt(invoiced) - BigInt(received)));
  await expect(page.locator('main h1')).toContainText('All invoices');
  await expect(page.locator('main header.pgh')).toContainText(`tax invoices, receipts, and what is still due · ${String(list.summary.openCount)} open`);
  await expect(page.locator('main header.pgh').getByRole('link', { name: 'Raise an invoice' })).toHaveCount(1);
  await expect(oweCard(page, 'Total receivables').locator('.owe-total .fig')).toHaveText(inr(list.summary.balance));
  await expect(statOf(page, 'Invoiced').locator('.v')).toHaveText(inr(invoiced));
  await expect(statOf(page, 'Invoiced')).toContainText('issued, not cancelled');
  await expect(statOf(page, 'Received').locator('.v')).toHaveText(`+${inr(received)}`);
  await expect(statOf(page, 'Next expected')).toHaveCount(1);
  await expect(headers(page)).toHaveText(['Dated', 'Invoice', 'Client', 'Project', 'Status', 'Total', 'Received', 'Attachment']);
});

test('T-MNY-009 · Project › Client billing narrows to the project and fixes the Raise form\'s project', async ({ asUser }) => {
  const w = await world();
  const one = await old(w);
  const two = await old(w, { projectId: w.project2.id });
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, `/projects/${w.project.id}/client-billing?new=1`);
  await expectNotThrottled(page);
  await expect(headers(page)).not.toContainText(['Project']);
  await expect(page.locator('main .lv-q details.fwrap > summary', { hasText: /^\s*Project:/ })).toHaveCount(0);
  const shown = await listed(page);
  expect(shown).toContain(one.number);
  expect(shown).not.toContain(two.number);
  const inDb = await db.many(`SELECT number FROM finance.client_invoices WHERE tenant_id = $1 AND project_id = $2 ORDER BY number`, [w.tenant.id, w.project.id]);
  expect([...shown].sort()).toEqual(inDb.map((r) => String(r['number'])));
  const options = page.locator('#raise select[name="projectId"] option:not([value=""])');
  await expect(options).toHaveCount(1);
  await expect(options).toHaveText(KOR01_LABEL);
});

test('T-MNY-160 · Client billing L2: invoice number, client, project code, case and a miss', async ({ asUser }) => {
  const w = await world();
  const a = await old(w);
  const b = await old(w);
  const c = await old(w, { projectId: w.project2.id });
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/client-billing');
  await expectNotThrottled(page);
  await searchFor(page, 'INV/');
  expect([...(await listed(page))].sort()).toEqual([...(await apiNumbers(w, 'q=INV%2F'))].sort());
  expect(await listed(page)).toEqual(expect.arrayContaining([a.number, b.number, c.number]));
  await searchFor(page, 'nilgiri');
  const nilgiri = await listed(page);
  expect([...nilgiri].sort()).toEqual([...(await apiNumbers(w, 'q=nilgiri'))].sort());
  expect(nilgiri).toEqual(expect.arrayContaining([a.number, b.number]));
  expect(nilgiri).not.toContain(c.number);
  await searchFor(page, 'NILGIRI');
  expect([...(await listed(page))].sort()).toEqual([...nilgiri].sort());
  await searchFor(page, 'kor-02');
  const kor2 = await listed(page);
  expect([...kor2].sort()).toEqual([...(await apiNumbers(w, 'q=kor-02'))].sort());
  expect(kor2).toContain(c.number);
  expect(kor2).not.toContain(a.number);
  await searchFor(page, 'ZZZ');
  await expect(page.locator('main .empty')).toContainText('No invoice matches this filter');
  expect(await apiNumbers(w, 'q=ZZZ')).toEqual([]);
});

test('T-MNY-161 · Client billing L2: `%` matches literally', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  await old(w);
  const total = (await apiNumbers(w, '')).length;
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/client-billing');
  await searchFor(page, '%');
  await expect(page).toHaveURL(/q=/);
  await expectNotThrottled(page);
  await bug('D-10', {
    symptom: async () => {
      expect((await apiNumbers(w, 'q=%25')).length).toBe(total);
      await expect(listTable(page).locator('tbody tr')).toHaveCount(total);
    },
    fixed: async () => {
      await expect(page.locator('main .empty')).toContainText('No invoice matches this filter');
    },
  });
});

test('T-MNY-162 · Client billing L3: the Project filter', async ({ asUser }) => {
  const w = await world();
  const a = await old(w);
  const c = await old(w, { projectId: w.project2.id });
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/client-billing');
  await expectNotThrottled(page);
  await applyFilter(page, 'Project', { label: 'KOR-02' });
  const shown = await listed(page);
  expect([...shown].sort()).toEqual([...(await apiNumbers(w, `projectId=${w.project2.id}`))].sort());
  expect(shown).toContain(c.number);
  expect(shown).not.toContain(a.number);
  await expect(page.locator('main .chips .tag', { hasText: 'Project' })).toContainText('KOR-02');
});

test('T-MNY-163 · Client billing L3: the State filter', async ({ asUser }) => {
  const w = await world();
  const keep = await old(w);
  const gone = await old(w);
  expectStatus(await as(w, 'finance').post(`/api/v1/money/client-invoices/${gone.id}/cancel`, { reason: 'Raised twice' }), 200, 'cancel');
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, '/money/client-billing');
  await expectNotThrottled(page);
  await applyFilter(page, 'State', { label: 'Cancelled' });
  const cancelled = await listed(page);
  expect([...cancelled].sort()).toEqual([...(await apiNumbers(w, 'state=cancelled'))].sort());
  expect(cancelled).toContain(gone.number);
  const row = listTable(page).locator('tbody tr', { hasText: gone.number });
  await expect(row.locator('.pill')).toHaveText('Cancelled');
  await expect(row.locator('td').nth(7)).toHaveText('—');
  await applyFilter(page, 'State', { label: 'Issued' });
  const issued = await listed(page);
  expect([...issued].sort()).toEqual([...(await apiNumbers(w, 'state=issued'))].sort());
  expect(issued).toContain(keep.number);
  expect(issued).not.toContain(gone.number);
});

test('T-MNY-164 · Client billing L3: combined filters', async ({ asUser }) => {
  const w = await world();
  const a = await old(w);
  await old(w, { projectId: w.project2.id });
  const gone = await old(w);
  expectStatus(await as(w, 'finance').post(`/api/v1/money/client-invoices/${gone.id}/cancel`, { reason: 'Raised twice' }), 200, 'cancel');
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/client-billing');
  await expectNotThrottled(page);
  await applyFilter(page, 'Project', { label: 'KOR-01' });
  await applyFilter(page, 'State', { label: 'Issued' });
  await searchFor(page, 'INV');
  const shown = await listed(page);
  expect([...shown].sort()).toEqual([...(await apiNumbers(w, `projectId=${w.project.id}&state=issued&q=INV`))].sort());
  expect(shown).toContain(a.number);
  expect(shown).not.toContain(gone.number);
  await expect(page.locator('main .chips .tag')).toHaveCount(3);
  await page.locator('main .chips').getByRole('link', { name: 'Clear all' }).click();
  await expect(page).toHaveURL(/\/money\/client-billing$/);
  await expect(page.locator('main .chips')).toHaveCount(0);
});

test('T-MNY-166 · Client billing L6: a new invoice appears first', async ({ asUser }) => {
  const w = await world();
  await old(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const id = await raiseViaUi(page, w, { dated: T, expected: isoDate(30) });
  const number = (await invoiceById(w, id)).number;
  await open(page, '/money/client-billing');
  await expectNotThrottled(page);
  await expect(listTable(page).locator('tbody tr').first()).toContainText(number);
  await page.reload();
  await expect(listTable(page).locator('tbody tr').first()).toContainText(number);
  expect(await pagerLine(page)).toBe(`Total ${String(await invoiceCount(w))} invoices · 50 per page · 1–${String(await invoiceCount(w))}`);
});

test('T-MNY-167 · Client billing L7: a read failure', async ({ asUser }) => {
  const w = await world();
  const page = await asUser(userOf(w.tenant, 'finance'), 'web', { dead: true });
  await page.goto('/money/client-billing');
  await expect(page.getByText(UNREACHABLE)).toBeVisible();
  await expect(page.getByText('No invoices raised yet')).toHaveCount(0);
});

test('T-MNY-168 · Client billing: saved views and columns', async ({ asUser, testId }) => {
  const w = await world();
  const owner = await extraStaff(w, 'finance', testId);
  await old(w);
  const gone = await old(w);
  expectStatus(await as(w, 'finance').post(`/api/v1/money/client-invoices/${gone.id}/cancel`, { reason: 'Raised twice' }), 200, 'cancel');
  const page = await asUser(owner);
  await page.setViewportSize(WIDE);
  await open(page, '/money/client-billing');
  await applyFilter(page, 'State', { label: 'Cancelled' });
  const name = `Cancelled ${testId}`;
  await saveCurrentAsView(page, name);
  await expect(page).toHaveURL(/\/money\/client-billing\?view=[0-9a-f-]{36}$/);
  await expectNotThrottled(page);
  const saved = await db.one(`SELECT criteria FROM workflow.saved_views WHERE tenant_id = $1 AND list_key = 'client-billing' AND name = $2`, [w.tenant.id, name]);
  expect(saved['criteria']).toEqual({ state: 'cancelled' });
  await open(page, '/money/client-billing');
  await openViewsMenu(page);
  await viewsMenu(page).getByRole('option', { name: new RegExp(`^${name}`) }).click();
  await expect(listTitle(page)).toHaveText(name);
  expect(await listed(page)).toContain(gone.number);
  const pop = await openColumns(page);
  await pop.getByLabel('Client').uncheck();
  await pop.getByRole('button', { name: 'Apply' }).click();
  await expect(headers(page)).toHaveText(['Dated', 'Invoice', 'Project', 'Status', 'Total', 'Received', 'Attachment']);
  expect(await columnsOf(owner, 'client-billing')).toEqual(['dated', 'project', 'status', 'total', 'received', 'clip']);
  expect(await storedColumns(w, owner, 'client-billing')).toEqual(['dated', 'project', 'status', 'total', 'received', 'clip']);
});

test('T-MNY-169 · Client billing: a chip\'s × under a saved view', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const owner = await extraStaff(w, 'finance', testId);
  const keep = await old(w);
  const gone = await old(w);
  expectStatus(await as(w, 'finance').post(`/api/v1/money/client-invoices/${gone.id}/cancel`, { reason: 'Raised twice' }), 200, 'cancel');
  const page = await asUser(owner);
  await open(page, '/money/client-billing');
  await applyFilter(page, 'State', { label: 'Cancelled' });
  await saveCurrentAsView(page, `Cancelled ${testId}`);
  await expect(page).toHaveURL(/\?view=/);
  await expectNotThrottled(page);
  await page.locator('main .chips .tag').getByRole('link', { name: 'Remove the filter State: Cancelled' }).click();
  await bug('CF-CRM-11', {
    symptom: async () => {
      await expect(page.locator('main .chips .tag')).toContainText('Cancelled');
      expect(await listed(page)).not.toContain(keep.number);
    },
    fixed: async () => {
      await expect(page.locator('main .chips')).toHaveCount(0);
      expect(await listed(page)).toEqual(expect.arrayContaining([keep.number, gone.number]));
    },
  });
});
