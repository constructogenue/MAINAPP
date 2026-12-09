import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { ORIGIN } from '../support/env';
import { isoDate } from '../support/ids';
import { expectNotThrottled } from '../support/throttle';
import { expectOwnBucket } from '../security/_helpers-b';
import { RS, payOk } from '../money/_helpers';
import {
  PHONE,
  TABLET,
  billFormReady,
  billsOfOrder,
  expectInsideWidth,
  expectNoSidewaysScroll,
  expectReachable,
  fillBill,
  openPortal,
  portalCard,
  portalCards,
  shortVendor,
  testAddress,
  vendorDesk,
  vendorSide,
  worldOf,
  type Size,
  type Tenant,
  type VendorSide,
  billOf,
  orderOf,
} from './_helpers-a';

/**
 * Plan deviation (T-NFR-036): the plan says the "See lines" drawer is full-screen at both widths. It is full-screen below 640 px
 * (375 px) and a 480 px panel against the right edge from there, so at 768 px the row asserts the panel: inside the window,
 * Close at its top, Escape closing it and clearing `?lines=`. "See lines" is drawn once the vendor has answered the order
 * (`page.tsx:116`), so the order is accepted first.
 *
 * T-NFR-035 to -040: the vendor portal (Orders, Bills with Send a bill, Payments) at a phone and at a tablet. The portal
 * login is the worker's own, re-pointed at the test's vendor (`vendorSide`, `vendorDesk`).
 */

// ----------------------------------------------------------------- Orders --

async function orders(page: Page, size: Size, side: VendorSide): Promise<void> {
  await page.setViewportSize(size);
  await openPortal(page, '/');
  const card = portalCard(page, side.order.number);
  await expect(card).toHaveCount(1);
  await expectNoSidewaysScroll(page);
  const link = card.getByRole('link', { name: 'See lines' });
  await expectReachable(page, link, 'See lines');
  await link.click();
  await expect(page).toHaveURL(new RegExp(`\\?lines=${side.order.id}$`));
  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeFocused();
  // the drawer slides in from the right: its box is final once it rests. Below 640 px it is the whole window; from there
  // it is a 480 px panel against the window's right edge (`.drawer` in styles.css: `width: min(480px, 100%)`)
  const wide = size.width < 640 ? size.width : 480;
  await expect.poll(async () => (await drawer.boundingBox())?.x).toBe(size.width - wide);
  const box = await drawer.boundingBox();
  const close = await drawer.getByRole('button', { name: 'Close' }).boundingBox();
  expect(Math.round(box?.width ?? 0), size.width < 640 ? 'the drawer spans the window' : 'the drawer is a 480 px panel').toBe(wide);
  expect(Math.round(box?.height ?? 0), 'the drawer is as tall as the window').toBeGreaterThanOrEqual(size.height - 1);
  expect(close?.y ?? 999, 'Close is at the top').toBeLessThan(80);
  await expect(drawer.getByText('Electrical first fix, level 2: conduiting and DB dressing')).toBeVisible();
  await expectNoSidewaysScroll(page);
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(page).toHaveURL(`${ORIGIN['vendor-portal']}/`);
  // the card still says what the vendor answered, after a reload too
  await page.reload();
  await expect(portalCard(page, side.order.number).locator('.row .pill')).toHaveText('Accepted');
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
}

test('T-NFR-035 · vendor portal Orders at 375×812', async ({ asUser, tenant, testId }) => {
  const side = await vendorSide(tenant, testId, { accepted: true });
  await orders(await asUser(side.email, 'vendor-portal'), PHONE, side);
});

test('T-NFR-036 · vendor portal Orders at 768×1024', async ({ asUser, tenant, testId }) => {
  const side = await vendorSide(tenant, testId, { accepted: true });
  await orders(await asUser(side.email, 'vendor-portal'), TABLET, side);
});

// ------------------------------------------------------------------ Bills --

async function sendBill(page: Page, size: Size, tenant: Tenant, side: VendorSide, testId: string): Promise<void> {
  await page.setViewportSize(size);
  await openPortal(page, '/bills');
  const form = await billFormReady(page);
  await expectNoSidewaysScroll(page);
  const fields = [
    ['For order', form.getByLabel('For order', { exact: true })],
    ['Your bill number', form.getByLabel('Your bill number', { exact: true })],
    ['Amount', form.getByLabel('Amount', { exact: true })],
    ['What this bill covers', form.getByLabel('What this bill covers', { exact: true })],
  ] as const;
  for (const [name, field] of fields) await expectReachable(page, field, `the ${name} field`);
  const send = form.getByRole('button', { name: 'Send bill', exact: true });
  await expectReachable(page, send, 'Send bill');
  const number = `NFR/${testId}`;
  await fillBill(form, { order: side.order.number, number, amount: '1,18,000', narrative: 'Running bill 1, electrical first fix' });
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/bills');
  await send.click();
  await answered;
  await expect(form.locator('.notice[role="note"]')).toHaveText(`${number} submitted.`);
  expect((await billsOfOrder(tenant, side.order.id)).map((b) => [b.billNumber, b.amountClaimed])).toEqual([[number, '11800000']]);
  await page.reload();
  await expect(portalCards(page).filter({ has: page.locator('.top b').getByText(number, { exact: true }) })).toHaveCount(1);
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
}

test('T-NFR-037 · vendor portal Bills and Send a bill at 375×812', async ({ asUser, tenant, testId }) => {
  const side = await vendorSide(tenant, testId, { accepted: true });
  await sendBill(await asUser(side.email, 'vendor-portal'), PHONE, tenant, side, testId);
  // the one rate-limit probe of this part: this test's own address is charged one failed sign-in
  await expectOwnBucket(testAddress());
});

test('T-NFR-038 · vendor portal Bills and Send a bill at 768×1024', async ({ asUser, tenant, testId }) => {
  const side = await vendorSide(tenant, testId, { accepted: true });
  await sendBill(await asUser(side.email, 'vendor-portal'), TABLET, tenant, side, testId);
});

// --------------------------------------------------------------- Payments --

async function payments(asUser: (credential: string, app: 'vendor-portal') => Promise<Page>, size: Size, tenant: Tenant, testId: string): Promise<void> {
  const w = await worldOf(tenant);
  const vendor = await shortVendor(w, testId);
  const order = await orderOf(w, vendor);
  const bill = await billOf(w, testId, { kind: 'C', vendor, order, taxable: RS(50_000), gst: RS(9_000) });
  await payOk(w, bill.id, isoDate(-3));
  const page = await asUser((await vendorDesk(tenant, vendor)).email, 'vendor-portal');
  await page.setViewportSize(size);
  await openPortal(page, '/payments');
  const card = portalCards(page).filter({ has: page.locator('.top b').getByText(bill.billNumber, { exact: true }) });
  await expect(card).toHaveCount(1);
  await expectReachable(page, card.locator('.amt'), 'the amount that reached the vendor');
  // every figure, whole: 2% of the ₹50,000.00 taxable value is deducted from the ₹59,000.00 billed
  await expect(card.locator('.amt')).toHaveText('₹58,000.00reached you');
  await expect(card.locator('dl.kv dt')).toHaveText(['Billed', 'Tax deducted', 'Retention withheld']);
  await expect(card.locator('dl.kv dd')).toHaveText(['₹59,000.00', '₹1,000.00 · 194C at 2% Provisional', '₹0.00']);
  for (const dd of await card.locator('dl.kv dd').all()) await expectInsideWidth(page, dd, 'a payment figure');
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
}

test('T-NFR-039 · vendor portal Payments at 375×812', async ({ asUser, tenant, testId }) => {
  await payments(asUser, PHONE, tenant, testId);
});

test('T-NFR-040 · vendor portal Payments at 768×1024', async ({ asUser, tenant, testId }) => {
  await payments(asUser, TABLET, tenant, testId);
});
