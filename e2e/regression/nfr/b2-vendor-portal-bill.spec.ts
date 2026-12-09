import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import {
  PROVISION,
  ONE_LINE,
  accepted,
  billFormReady,
  billsOf,
  card,
  fillBill,
  openPortal,
  vendorSide,
  workerTenant,
  type Side,
} from '../vendor-portal/_helpers';
import {
  GROUPING,
  DEVANAGARI,
  long205,
  MARKUP,
  expectAccepted,
  expectDecimalComma,
  expectDrawnAsText,
  expectKept,
  expectNotThrottled,
  expectRefusedNaming,
  expectThreeDecimals,
  expectUnitWords,
  expectVerbatim,
  pressAndSee,
  type Attempt,
  type Surface,
  type TextSurface,
} from './_helpers-b2';

/**
 * T-NFR-227 to -231 and -284 to -286: the vendor portal's Send a bill, its Claim and its bill number (`/bills`).
 *
 * - **Tenant.** A vendor login has to be linked to a vendor of the firm, and the vendor-portal module builds that in a
 *   tenant of each worker's own (`vendorSide`), not in the module's pooled one. These rows use that builder, so they spend
 *   the worker's one provisioning there rather than a second builder of their own.
 * - **Negative claim.** The plan's status names CF-PRJ-18, but the action refuses `-50,000` itself, before any request, with
 *   a sentence that names the claim ("A claim must be a positive amount."), as T-VP-054 pins it. The row holds today.
 * - **Role.** Every row runs as the vendor's own portal login (not a staff role).
 * - **Wipe.** A refused bill resets the form (CF-PTL-12).
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await workerTenant();
});

const WIPE = ['CF-PTL-12'] as const;

interface Ready {
  readonly va: Side;
  readonly order: { id: string; number: string };
  readonly page: Page;
}

async function ready(asUser: (c: string, app: 'vendor-portal') => Promise<Page>, testId: string): Promise<Ready> {
  const va = await vendorSide(testId);
  // worth every claim these rows try: a vendor cannot bill more than its order comes to (RPT-F-6)
  const order = await accepted(va, [{ ...ONE_LINE[0]!, quantityWhole: 1, quantityMillionths: 0, unitRate: '10000000000', gstRate: 0 }]);
  return { va, order, page: await asUser(va.email, 'vendor-portal') };
}

async function send(r: Ready, number: string, amount: string): Promise<{ seen: Attempt['seen']; kept: string | null; keptNumber: string | null }> {
  await openPortal(r.page, '/bills');
  const form = await billFormReady(r.page);
  await fillBill(form, { order: r.order.number, number, amount });
  const seen = await pressAndSee(r.page, form, form.getByRole('button', { name: 'Send bill', exact: true }));
  const amountInput = form.getByLabel('Amount', { exact: true });
  const numberInput = form.getByLabel('Your bill number', { exact: true });
  return {
    seen,
    kept: (await amountInput.count()) === 0 ? null : await amountInput.inputValue(),
    keptNumber: (await numberInput.count()) === 0 ? null : await numberInput.inputValue(),
  };
}

function claim(r: Ready, testId: string): Surface {
  const numbers: string[] = [];
  return {
    label: 'Claim',
    success: null,
    async attempt(typed, n): Promise<Attempt> {
      const number = `PDE/${testId}/${String(n)}`;
      numbers[n - 1] = number;
      const sent = await send(r, number, typed);
      const row = (await billsOf(r.va.tenant, r.va.vendor.id)).find((b) => b.billNumber === number);
      return { typed, seen: sent.seen, stored: row?.amountClaimed ?? null, kept: sent.kept };
    },
    async shown(n) {
      await r.page.reload();
      return ((await card(r.page, numbers[n - 1] ?? '').locator('.amt .num').textContent()) ?? '').trim();
    },
  };
}

function billNumber(r: Ready): TextSurface {
  return {
    async attempt(typed) {
      const sent = await send(r, typed, '1000');
      const row = (await billsOf(r.va.tenant, r.va.vendor.id)).find((b) => b.billNumber === typed);
      return { seen: sent.seen, stored: row?.billNumber ?? null, kept: sent.keptNumber };
    },
    async shown(typed): Promise<Locator> {
      await r.page.reload();
      return card(r.page, typed).locator('.top b');
    },
  };
}

test('T-NFR-227 · Vendor portal › Send a bill › Claim: Indian grouping and ₹ accepted', async ({ asUser, testId }) => {
  const r = await ready(asUser, testId);
  await expectAccepted(claim(r, testId), GROUPING);
  await expectNotThrottled(r.page);
});

test('T-NFR-228 · Vendor portal › Send a bill › Claim: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const r = await ready(asUser, testId);
  await expectDecimalComma(claim(r, testId), '2500,50', '25005000', '250050', /Claim/);
  await expectNotThrottled(r.page);
});

test('T-NFR-229 · Vendor portal › Send a bill › Claim: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const r = await ready(asUser, testId);
  await expectUnitWords(claim(r, testId), [
    ['2.5 lakh', '25000000'],
    ['5,000/-', '500000'],
  ]);
  await expectNotThrottled(r.page);
});

test('T-NFR-230 · Vendor portal › Send a bill › Claim: negative', async ({ asUser, testId }) => {
  const r = await ready(asUser, testId);
  const a = await claim(r, testId).attempt('-50,000', 1);
  await expectNotThrottled(r.page);
  expect(a.seen.crashed).toBe(false);
  expect(a.seen.success).toBeNull();
  expect(a.seen.refusal).toBe('A claim must be a positive amount.');
  expect(a.stored).toBeNull();
  expectKept(a, WIPE, '');
});

test('T-NFR-231 · Vendor portal › Send a bill › Claim: three decimals', async ({ asUser, testId }) => {
  const r = await ready(asUser, testId);
  await expectThreeDecimals(claim(r, testId));
  await expectNotThrottled(r.page);
});

// Not testable as planned: "found again by searching" (T-NFR-284). The vendor portal's bills page has no search box, so the row
// asserts the number is drawn on its bill card after a reload instead.
// The bill number holds 64 characters, so these two rows type the plan's text as it is, without a run stamp: the vendor is the
// test's own and a bill number is unique per vendor.
test('T-NFR-284 · Vendor portal › Bill number: Devanagari and emoji', async ({ asUser, testId }) => {
  const r = await ready(asUser, testId);
  await expectVerbatim(billNumber(r), DEVANAGARI);
  await expectNotThrottled(r.page);
});

test('T-NFR-285 · Vendor portal › Bill number: apostrophes, ampersand, quotes', async ({ asUser, testId }) => {
  const r = await ready(asUser, testId);
  await expectDrawnAsText(billNumber(r), MARKUP);
  await expectNotThrottled(r.page);
});

test('T-NFR-286 · Vendor portal › Bill number: 205 characters', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const r = await ready(asUser, testId);
  const typed = long205(testId);
  expect(typed).toHaveLength(205);
  const a = await billNumber(r).attempt(typed);
  await expectNotThrottled(r.page);
  await bug('CF-PTL-09', {
    symptom: async () => {
      expect(a.seen.crashed, "the page is replaced by Next's error page").toBe(true);
      expect(a.stored, 'nothing is stored (the column holds 64)').toBeNull();
    },
    fixed: async () => {
      // the plan allows either: refused naming the field with the text kept, or stored whole
      if (a.stored !== null) expect(a.stored).toBe(typed);
      else {
        expectRefusedNaming(a.seen, /bill number/i);
        expectKept({ typed, seen: a.seen, stored: a.stored, kept: a.kept }, WIPE, '');
      }
    },
  });
});
