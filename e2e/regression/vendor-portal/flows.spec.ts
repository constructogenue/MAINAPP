import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { isoDate } from '../support/ids';
import {
  asApi,
  PROVISION,
  accepted,
  acceptButton,
  acceptanceRows,
  billFormReady,
  billsOfOrder,
  card,
  cards,
  fillBill,
  formConfirmation,
  issued,
  openPortal,
  paymentOfBill,
  payable,
  percent,
  pill,
  rupees,
  sentBill,
  setCompanyProfile,
  userOf,
  vendorSide,
  workerTenant,
} from './_helpers';
import { ackButton, fillAck, openAckPane, payViaUi, type BillRef } from '../money/_helpers';
import { listRow, open as openStaff } from '../orders/_helpers';
import { settleChain, vendorAnswerSaid } from '../support/decisions';

/**
 * T-VP-086 to 089: the portal at phone width, and the flows that cross between the staff application and the
 * portal.
 *
 * Plan deviations:
 * - T-VP-087 and 089: finance's side is the Money › Bills screens as planned (acknowledge and pay through the
 *   pane's forms, `money/_helpers`); the order is raised, submitted and approved through the API, because the
 *   this file is about the vendor's side, and the staff screens have their own rows.
 * - T-VP-087 step 2: the card's pill reads the raw state while CF-PTL-13 is open (the plan's "approved"); once it
 *   is fixed the pill's wording is that fix's, so only the total and the buttons are asserted.
 * - T-VP-088: the fixed branch looks for "Declined by the vendor" (or "Rejected by the vendor") followed by a date,
 *   in either form the product prints days; the rest of the wording is the fix's. The staff order's field is not
 *   named by the plan or the entry, so "the field is present" is inferred: a key naming an acceptance or the
 *   vendor's response or decision.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await workerTenant();
});

test('T-VP-086 · Phone width, 375 px', { tag: ['@device'] }, async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const done = await accepted(va);
  await issued(va);
  await issued(va);
  await sentBill(va, done.id, 'PDE/RA/86A', '100000');
  await sentBill(va, done.id, 'PDE/RA/86B', '200000');
  const page = await asUser(va.email, 'vendor-portal');
  await page.setViewportSize({ width: 375, height: 812 });

  const checkPage = async (path: string): Promise<void> => {
    await openPortal(page, path);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${path}: no horizontal scroll`).toBe(true);
    const small = await page.evaluate(() => {
      const found: string[] = [];
      let checked = 0;
      for (const el of document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea')) {
        if (el.matches(':disabled') || el.classList.contains('scrim')) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        // an inline link inside a sentence is not a tap target of its own
        if (el.closest('p') !== null && el.tagName === 'A') continue;
        checked += 1;
        if (r.width < 24 || r.height < 24) found.push(`${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 30)}" ${String(Math.round(r.width))}x${String(Math.round(r.height))}`);
      }
      return { found, checked };
    });
    expect(small.checked, `${path}: the check looked at controls`).toBeGreaterThanOrEqual(5);
    expect(small.found, `${path}: every control is at least 24 px`).toEqual([]);
  };

  await checkPage('/');
  await expect(cards(page)).toHaveCount(3);
  await card(page, done.number).getByRole('link', { name: 'See lines' }).click();
  await expect(page).toHaveURL(new RegExp(`\\?lines=${done.id}$`));
  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeFocused();
  // the drawer slides in: its box is final once it rests at the window's left edge
  await expect.poll(async () => (await drawer.boundingBox())?.x).toBe(0);
  const box = await drawer.boundingBox();
  const close = await drawer.getByRole('button', { name: 'Close' }).boundingBox();
  // full screen, with Close at the top
  expect(Math.round(box?.width ?? 0)).toBe(375);
  expect(box?.x).toBe(0);
  expect(Math.round(box?.height ?? 0)).toBeGreaterThanOrEqual(812 - 1);
  expect(close?.y ?? 999).toBeLessThan(80);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(page).toHaveURL(/^http:\/\/localhost:3002\/$/);
  await checkPage('/bills');
  await expect(cards(page)).toHaveCount(2);
  await checkPage('/payments');
  await expectNotThrottled(page);
});

test('T-VP-087 · Flow: staff approve, the vendor sees it, accepts, bills, staff sees the bill', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const tenant = va.tenant;
  // 1. proc raises PO-VA-20 and submits it; finance approves (through the API: the staff screens have their own rows)
  const po = await issued(va);
  expect(po.gross).toBe('21476000');
  // 2. the vendor sees it
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  const one = card(page, po.number);
  await expect(one.locator('.amt small')).toContainText('total ₹2,14,760.00');
  await expect(one.getByRole('button', { name: 'Accept', exact: true })).toBeVisible();
  await expect(one.getByRole('button', { name: 'Decline', exact: true })).toBeVisible();
  const raw = (await one.locator('.top .pill').innerText()).trim();
  // 3. accept
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/');
  await (await acceptButton(one)).click();
  await answered;
  await expect(one.locator('.row .pill')).toHaveText('Accepted');
  // 4. send PDE/RA/20 for ₹1,18,000
  await openPortal(page, '/bills');
  const form = await billFormReady(page);
  await fillBill(form, { order: po.number, number: 'PDE/RA/20', amount: '1,18,000' });
  const sent = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/bills');
  await form.getByRole('button', { name: 'Send bill', exact: true }).click();
  await sent;
  await expect(formConfirmation(form)).toHaveText('PDE/RA/20 submitted.');
  // 5. finance opens Money › Bills › To acknowledge
  const finance = await asUser(userOf(tenant, 'finance'), 'web');
  await finance.goto(`/money/bills?view=to_acknowledge&q=${encodeURIComponent('PDE/RA/20')}`);
  // the search matches other tests' PDE/RA/20-like numbers in this tenant: the row is this test's vendor's, by an exact cell
  const row = finance
    .locator('main table.lv-t tbody tr')
    .filter({ hasText: va.vendor.name })
    .filter({ has: finance.getByText('PDE/RA/20', { exact: true }) });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('₹1,18,000.00');
  await expect(row).toContainText(po.number);

  // the plan's "pill approved" is CF-PTL-13's Actual: asserted while that is open
  if (isOpen('CF-PTL-13')) expect(raw).toBe('approved');
  const rows = await acceptanceRows(tenant, po.id);
  expect(rows.map((r) => r.decision)).toEqual(['accepted']);
  const bills = await billsOfOrder(tenant, po.id);
  expect(bills).toHaveLength(1);
  const [bill] = bills;
  expect(bill).toMatchObject({ amountClaimed: '11800000', state: 'submitted', billNumber: 'PDE/RA/20' });
  // the answer is still there after a reload
  await page.goto('/');
  await expect(card(page, po.number).locator('.row .pill')).toHaveText('Accepted');
  const staff = await asApi(userOf(tenant, 'finance')).get<{ items: Array<{ id: string; billNumber: string }> }>(`/api/v1/purchase-orders/bills?view=to_acknowledge&vendorId=${va.vendor.id}`);
  expect(staff.status).toBe(200);
  expect(staff.body.items.map((b) => b.id)).toEqual([bill?.id]);
  await expectNotThrottled(page);
});

test('T-VP-088 · Staff cannot see the vendor\'s answer on the order', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const tenant = va.tenant;
  const po = await issued(va);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  const one = card(page, po.number);
  await acceptButton(one);
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/');
  await one.getByRole('button', { name: 'Decline', exact: true }).click();
  await answered;
  await expect(one.locator('.row .pill')).toHaveText('Declined');
  expect((await acceptanceRows(tenant, po.id)).map((r) => r.decision)).toEqual(['rejected']);

  const proc = await asUser(userOf(tenant, 'proc'), 'web');
  await openStaff(proc, `/purchase-orders/${po.id}`);
  await expect(proc.getByText(po.number).first()).toBeVisible();
  const pageText = ((await proc.locator('main').textContent()) ?? '').replace(/\s+/g, ' ');
  await openStaff(proc, `/purchase-orders?q=${encodeURIComponent(po.number)}`);
  const listText = ((await listRow(proc, po.number).textContent()) ?? '').replace(/\s+/g, ' ');
  const staffOrder = await asApi(userOf(tenant, 'proc')).get<Record<string, unknown>>(`/api/v1/purchase-orders/${po.id}`);
  expect(staffOrder.status).toBe(200);
  const hasField = Object.keys(staffOrder.body).some((k) => /accept|vendorResponse|vendorDecision/i.test(k));
  await expectNotThrottled(proc);
  await bug('CF-PO-07', {
    symptom: async () => {
      expect(pageText).not.toMatch(/by the vendor|Declined|Rejected/);
      expect(listText).not.toMatch(/by the vendor|Declined|Rejected/);
      expect(hasField).toBe(false);
    },
    fixed: async () => {
      // the whole sentence, on the order's page straight away and after a reload, and the answer on the order's read
      const said = await vendorAnswerSaid(tenant.id, po.id);
      expect(said).toMatch(/^Rejected by the vendor/);
      expect(pageText).toContain(said);
      await openStaff(proc, `/purchase-orders/${po.id}`);
      await proc.reload();
      await expect(proc.locator('main')).toContainText(said);
      expect(staffOrder.body['vendorAcceptance']).toMatchObject({ decision: 'rejected' });
    },
  });
});

test('T-VP-089 · Flow: finance acknowledges and pays, the vendor sees Received, then Paid with the deduction', async ({ asUser, testId }) => {
  const tenant = await workerTenant();
  await payable(tenant);
  const va = await vendorSide(testId);
  await setCompanyProfile(va);
  const order = await accepted(va);
  const sent = await sentBill(va, order.id, 'PDE/RA/20', '11800000');
  const ref: BillRef = {
    id: sent.id,
    billNumber: 'PDE/RA/20',
    orderId: order.id,
    orderNumber: order.number,
    vendor: { id: va.vendor.id, name: va.vendor.name, code: va.vendor.code, kind: 'C', pan: null },
    claimed: '11800000',
  };
  const finance = await asUser(userOf(tenant, 'finance'), 'web');
  // finance acknowledges: taxable ₹1,00,000, GST ₹18,000, due 2026-10-15
  const pane = await openAckPane(finance, ref);
  await fillAck(pane, '1,00,000', '18,000', '2026-10-15');
  await ackButton(pane).click();
  await expect.poll(async () => String(await db.value(`SELECT state FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`, [tenant.id, sent.id]))).toBe('acknowledged');

  // and through "Payment approval", as whoever each step names (J-12)
  await settleChain(tenant, 'payment_request', sent.id);

  const portal = await asUser(va.email, 'vendor-portal');
  await openPortal(portal, '/bills');
  await expect(pill(card(portal, 'PDE/RA/20'))).toHaveText('Received');
  await expect(card(portal, 'PDE/RA/20').locator('p.muted')).toHaveText('Due on 2026-10-15');

  // finance pays it through the pane
  await payViaUi(finance, ref, isoDate(0));
  const payment = await paymentOfBill(tenant, sent.id);
  await portal.reload();
  const paid = card(portal, 'PDE/RA/20');
  await expect(pill(paid)).toHaveText('Paid');
  await expect(paid.locator('p.muted')).toHaveText(`Paid on ${payment.paidOn} — Payments shows what was deducted.`);
  await openPortal(portal, '/payments');
  const one = card(portal, 'PDE/RA/20');
  await expect(one.locator('.amt .num')).toHaveText(rupees(payment.netPaid));
  await expect(one.locator('.amt small')).toHaveText('reached you');
  const facts = one.locator('dl.kv dd');
  await expect(facts.nth(0)).toHaveText('₹1,18,000.00');
  expect(payment.grossAmount).toBe('11800000');
  const tax = `${rupees(payment.tdsAmount)}${payment.tdsSection === null ? '' : ` · ${payment.tdsSection}${payment.tdsRateBp === null ? '' : ` at ${percent(payment.tdsRateBp)}`} ${payment.provisional ? 'Provisional' : 'Verified'}`}`;
  await expect(facts.nth(1)).toHaveText(tax);
  await expect(facts.nth(2)).toHaveText(rupees(payment.retentionWithheld));
  expect((await db.value(`SELECT paid_on::text FROM procurement.vendor_bills WHERE tenant_id = $1 AND id = $2`, [tenant.id, sent.id]))).toBe(payment.paidOn);
  await expectNotThrottled(portal);
});
