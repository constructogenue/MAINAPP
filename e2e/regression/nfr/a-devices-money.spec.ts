import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { isoDate } from '../support/ids';
import { RS, payOk, raiseInvoiceApi, type World } from '../money/_helpers';
import {
  PHONE,
  TABLET,
  escapeClosesPane,
  expectNoSidewaysScroll,
  openAt,
  shortVendor,
  tapRow,
  userOf,
  worldOf,
  type PaneTap,
  type Size,
  type Tenant,
  billOf,
  expectBelowTheFold,
  expectInView,
  expectNoEscape,
} from './_helpers-a';

/**
 * T-NFR-027 to -032: a record pane on Money's lists (Bills, Payments, Client billing) at a phone and at a tablet. N-20
 * logged that a tap on a row reloads the page at its top and draws the pane below the fold, and that Escape does not
 * close it. Each row taps a record, reads where the pane landed and whether Escape closes it.
 *
 * N-20 covers the tablet too (Escape closes none of the panes at 768x1024, and on Bills and Client billing the pane is also
 * below the fold), so the 768 rows run through `bug('N-20')` as well.
 *
 * Plan deviation: the world (company profile, provisional catalogue, projects) is the pooled tenant's, built once per
 * worker (`worldOf`), and each list is narrowed to the test's own record (`q=` or `vendor=`) so it is on page 1.
 */

// ----------------------------------------------------------------- Bills --

async function tapBill(page: Page, size: Size, w: World, testId: string): Promise<PaneTap> {
  const bill = await billOf(w, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000) });
  await openAt(page, size, `/money/bills?view=all&q=${encodeURIComponent(bill.billNumber)}`);
  const row = page.locator(`main table.lv-t tbody tr[data-row="${bill.id}"]`);
  await expect(row).toHaveCount(1);
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
  return tapRow(page, row, 'bill', bill.id);
}

test('T-NFR-027 · web Money › Bills at 375×812', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const page = await as('director');
  const tap = await tapBill(page, PHONE, await worldOf(tenant), testId);
  await bug('N-20', { symptom: () => expectBelowTheFold(page, tap), fixed: () => expectInView(page, 'bill') });
  await expectNoSidewaysScroll(page);
});

test('T-NFR-028 · web Money › Bills at 768×1024', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const page = await as('director');
  const tap = await tapBill(page, TABLET, await worldOf(tenant), testId);
  await bug('N-20', { symptom: () => expectNoEscape(page), fixed: () => expectInView(page, 'bill') });
  await expectNoSidewaysScroll(page);
});

// -------------------------------------------------------------- Payments --

async function tapPayment(page: Page, size: Size, tenant: Tenant, testId: string): Promise<PaneTap> {
  const w = await worldOf(tenant);
  // a vendor with a short name: the `vendor=` filter's chip then fits a phone's width (CF-RG-61)
  const vendor = await shortVendor(w, testId);
  const bill = await billOf(w, testId, { kind: 'C', vendor, taxable: RS(50_000), gst: RS(9_000) });
  const voucher = await payOk(w, bill.id, isoDate(-3));
  await openAt(page, size, `/money/payments?vendor=${bill.vendor.id}`);
  const row = page.locator(`main table.lv-t tbody tr[data-row="${voucher.id}"]`);
  await expect(row).toHaveCount(1);
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
  return tapRow(page, row, 'payment', voucher.id);
}

test('T-NFR-029 · web Money › Payments at 375×812', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const page = await as('director');
  const tap = await tapPayment(page, PHONE, tenant, testId);
  await bug('N-20', { symptom: () => expectBelowTheFold(page, tap), fixed: () => expectInView(page, 'payment') });
  await expectNoSidewaysScroll(page);
});

test('T-NFR-030 · web Money › Payments at 768×1024', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  const page = await as('director');
  const tap = await tapPayment(page, TABLET, tenant, testId);
  await bug('N-20', { symptom: () => expectNoEscape(page), fixed: () => expectInView(page, 'payment') });
  await expectNoSidewaysScroll(page);
});

// ------------------------------------------------------- Client billing --

async function tapInvoice(page: Page, size: Size, tenant: Tenant): Promise<PaneTap> {
  const w = await worldOf(tenant);
  const invoice = await raiseInvoiceApi(w, { taxable: RS(100_000) });
  await openAt(page, size, `/money/client-billing?q=${encodeURIComponent(invoice.number)}`);
  const row = page.locator(`main table.lv-t tbody tr[data-row="${invoice.id}"]`);
  await expect(row).toHaveCount(1);
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
  return tapRow(page, row, 'invoice', invoice.id);
}

test('T-NFR-031 · web Money › Client billing at 375×812', { tag: ['@bug'] }, async ({ as, tenant }) => {
  const page = await as('director');
  const tap = await tapInvoice(page, PHONE, tenant);
  await bug('N-20', { symptom: () => expectBelowTheFold(page, tap), fixed: () => expectInView(page, 'invoice') });
  await expectNoSidewaysScroll(page);
});

test('T-NFR-032 · web Money › Client billing at 768×1024', { tag: ['@bug'] }, async ({ as, tenant }) => {
  const page = await as('director');
  const tap = await tapInvoice(page, TABLET, tenant);
  await bug('N-20', { symptom: () => expectNoEscape(page), fixed: () => expectInView(page, 'invoice') });
  await expectNoSidewaysScroll(page);
});
