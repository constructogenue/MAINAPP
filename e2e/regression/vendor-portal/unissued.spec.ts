import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import {
  BIDISHA,
  PROVISION,
  TWO_LINES,
  acceptButton,
  answerOf,
  h1,
  acceptanceRows,
  answer,
  card,
  cards,
  issued,
  openPortal,
  orderIn,
  orderState,
  portalOrders,
  pill,
  sub,
  vendorSide,
  workerTenant,
  type PoRef,
  type Side,
} from './_helpers';
import type { Page } from '@playwright/test';

/**
 * T-VP-027 to 031: the vendor portal lists, and lets a vendor answer, orders that were never issued (CF-PTL-02),
 * and prints the raw state (CF-PTL-13).
 *
 * Plan deviations:
 * - The pill text `draft`, `pending_approval` and `cancelled` in the CF-PTL-02 symptoms is CF-PTL-13's Actual, so
 *   it is asserted only while CF-PTL-13 is open; once that is fixed the symptom still holds on the card and its
 *   buttons alone.
 * - The fixed branch of the API half is "refused", as the plan words it ("404 or 409"): CF-PTL-02's entry names no
 *   answer, so exactly (404, NOT_FOUND) or (409, CONFLICT) is accepted, with no row written.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await workerTenant();
});

/** Refused as the plan says: 404 NOT_FOUND or 409 CONFLICT. */
function expectRefused(res: { status: number; body: unknown }): void {
  const a = answerOf(res);
  expect(`${String(a.status)} ${a.code}`).toMatch(/^(404 NOT_FOUND|409 CONFLICT)$/);
}

async function unissuedCase(args: { page: Page; side: Side; po: PoRef; state: string }): Promise<void> {
  const { page, side, po, state } = args;
  await openPortal(page, '/');
  // the page rendered before anything is said to be absent from it: the loading skeleton carries the same heading, and
  // the count under it is what says the list has been read
  await expect(h1(page)).toHaveText('Your orders');
  await expect(sub(page)).toBeVisible();
  const one = card(page, po.number);
  const shown = await one.count();
  await expectNotThrottled(page);
  await bug('CF-PTL-02', {
    symptom: async () => {
      expect(shown).toBe(1);
      if (isOpen('CF-PTL-13')) await expect(pill(one)).toHaveText(state);
      await expect(one.getByRole('button', { name: 'Decline', exact: true })).toBeVisible();
      const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/');
      await (await acceptButton(one)).click();
      await answered;
      await expect(one.locator('.row .pill')).toHaveText('Accepted');
      await expect(one.getByRole('link', { name: 'See lines' })).toHaveCount(1);
      const rows = await acceptanceRows(side.tenant, po.id);
      expect(rows.map((r) => r.decision)).toEqual(['accepted']);
      expect(await orderState(side.tenant, po.id)).toBe(state);
    },
    fixed: async () => {
      expect(shown).toBe(0);
      const listed = await portalOrders(side.api);
      expect(listed.items.map((o) => o.id)).not.toContain(po.id);
      expectRefused(await answer(side.api, po.id, 'accepted'));
      expect(await acceptanceRows(side.tenant, po.id)).toEqual([]);
    },
  });
}

test('T-VP-027 · A draft order is listed and can be accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const po = await orderIn(va.tenant, 'draft', { vendorId: va.vendor.id, lines: TWO_LINES });
  const page = await asUser(va.email, 'vendor-portal');
  await unissuedCase({ page, side: va, po, state: 'draft' });
});

test('T-VP-028 · An order awaiting approval is listed and can be accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const po = await orderIn(va.tenant, 'pending_approval', { vendorId: va.vendor.id, lines: TWO_LINES });
  const page = await asUser(va.email, 'vendor-portal');
  await unissuedCase({ page, side: va, po, state: 'pending_approval' });
});

test('T-VP-029 · A cancelled order is listed and can be accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const po = await orderIn(va.tenant, 'cancelled', { vendorId: va.vendor.id, lines: TWO_LINES });
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  await expect(h1(page)).toHaveText('Your orders');
  // the loading skeleton carries the same heading: the count under it is what says the list has been read
  await expect(sub(page)).toBeVisible();
  const one = card(page, po.number);
  const shown = await one.count();
  const listed = await portalOrders(va.api);
  const res = await answer(va.api, po.id, 'accepted');
  const rows = await acceptanceRows(va.tenant, po.id);
  await expectNotThrottled(page);
  await bug('CF-PTL-02', {
    symptom: async () => {
      expect(shown).toBe(1);
      if (isOpen('CF-PTL-13')) await expect(pill(one)).toHaveText('cancelled');
      await expect(one.getByRole('button', { name: 'Accept', exact: true })).toBeVisible();
      expect(res.status).toBe(201);
      expect(rows.map((r) => r.decision)).toEqual(['accepted']);
      expect(await orderState(va.tenant, po.id)).toBe('cancelled');
    },
    fixed: async () => {
      expect(shown).toBe(0);
      expect(listed.items.map((o) => o.id)).not.toContain(po.id);
      expectRefused(res);
      expect(rows).toEqual([]);
    },
  });
});

test('T-VP-030 · "N need your answer" counts orders that were never issued', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const t = va.tenant;
  const approved = await issued(va);
  await orderIn(t, 'draft', { vendorId: va.vendor.id, lines: TWO_LINES });
  await orderIn(t, 'pending_approval', { vendorId: va.vendor.id, lines: TWO_LINES });
  await orderIn(t, 'cancelled', { vendorId: va.vendor.id, lines: TWO_LINES });
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  const listed = await portalOrders(va.api);
  await expectNotThrottled(page);
  await bug('CF-PTL-02', {
    symptom: async () => {
      await expect(sub(page)).toHaveText('4 need your answer');
      expect({ unanswered: listed.summary.unanswered, count: listed.count }).toEqual({ unanswered: 4, count: 4 });
    },
    fixed: async () => {
      await expect(sub(page)).toHaveText('1 needs your answer');
      expect({ unanswered: listed.summary.unanswered, count: listed.count }).toEqual({ unanswered: 1, count: 1 });
      expect(listed.items.map((o) => o.id)).toEqual([approved.id]);
    },
  });
});

test('T-VP-031 · The order pill prints the raw state enum', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(BIDISHA.email, 'vendor-portal');
  await openPortal(page, '/');
  await expect(cards(page).first()).toBeVisible();
  const texts = (await page.locator('.p-body ul.card-list > li.card .top .pill').allTextContents()).map((s) => s.trim());
  await expectNotThrottled(page);
  await bug('CF-PTL-13', {
    symptom: async () => {
      expect(texts).toContain('approved');
      // draft and awaiting-approval orders are on the list only while CF-PTL-02 is open
      if (isOpen('CF-PTL-02')) expect(texts.some((t) => t === 'draft' || t === 'pending_approval')).toBe(true);
    },
    fixed: async () => {
      for (const t of texts) {
        expect(t).not.toContain('_');
        expect(t).not.toMatch(/^(draft|approved|cancelled|pending_approval)$/);
      }
    },
  });
});
