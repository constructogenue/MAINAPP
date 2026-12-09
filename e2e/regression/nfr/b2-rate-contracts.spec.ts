import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { formHydrated } from '../support/hydration';
import { bug, isOpen } from '../support/known-bugs';
import { isoDate, uniqueCode } from '../support/ids';
import { PROVISION, makeVendor, open, ownTenantOnce, type VendorRef } from '../orders/_helpers';
import { addTrade, contractsNumbered, itemsOf } from '../vendors/_helpers';
import {
  GROUPING,
  dmy,
  expectAccepted,
  expectDecimalComma,
  expectKept,
  expectNegativeRefused,
  expectNotThrottled,
  expectRefusedNaming,
  expectThreeDecimals,
  expectUnitWords,
  pressAndSee,
  typeDate,
  userOf,
  type Attempt,
  type Seen,
  type Surface,
  type Tenant,
} from './_helpers-b2';

/**
 * T-NFR-222 to -226 and -243: Buying › Agreed rates, "Agree a rate" (`vendors/rate-contracts/forms.tsx`), as `director` (the page is Buying; setup adds the trade as `admin`).
 *
 * - The trade the form names (HVAC) is added by `admin` first, through the settings API (a contract naming a trade the firm
 *   does not have is refused).
 * - A refused form is reset (CF-PO-12). The parser words its refusal with the field key `contracted rate`, not the
 *   label: that is D-16's Actual, so the surface asserts it inside `bug('D-16')` and the label after the fix.
 * - T-NFR-243: the plan's status names CF-PRJ-18, but "Valid to" before "Valid from" is refused only by the database CHECK
 *   `rate_contract_items_validity_check`, which names no field: that is CF-RG-56 (as T-VEN-087 pins it).
 */

/**
 * Tenant: the form's vendor list is the first 200 of the firm's vendors, and the module's pooled tenant gains vendors
 * from every part and every run, so a vendor made here can fall outside it. These rows run in a tenant of the worker's own.
 */
const tenantOf = ownTenantOnce('b2-rates', ['admin', 'director']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const form = (page: Page): Locator => page.locator('#agree-rate form');
const recordButton = (page: Page): Locator => form(page).getByRole('button', { name: 'Record contract', exact: true });

async function ensureTrade(tenant: Tenant, code: string): Promise<void> {
  try {
    await addTrade(tenant, code);
  } catch {
    // another worker added it between the list and the post: it is there now
    await addTrade(tenant, code);
  }
}

async function openAgree(page: Page): Promise<void> {
  await open(page, '/vendors/rate-contracts?new=1');
  await expect(form(page)).toBeVisible();
  await formHydrated(recordButton(page));
}

interface Typed {
  readonly rate: string;
  readonly from?: string;
  readonly to?: string;
}

async function agree(page: Page, vendor: VendorRef, number: string, v: Typed): Promise<Seen & { kept: string | null }> {
  await openAgree(page);
  const f = form(page);
  await f.locator('select[name="vendorId"]').selectOption({ label: `${vendor.name} · ${vendor.code}` });
  await f.getByLabel('Contract number', { exact: true }).fill(number);
  await f.getByLabel('Title', { exact: true }).fill('HVAC ducting');
  await f.getByLabel('Status', { exact: true }).selectOption('active');
  await f.getByLabel('Trade', { exact: true }).fill('HVAC');
  await f.getByLabel('Unit', { exact: true }).fill('m');
  await f.getByLabel('What is contracted', { exact: true }).fill('GI rectangular duct, 24 gauge');
  await f.getByLabel('Contracted rate', { exact: true }).fill(v.rate);
  await typeDate(f.getByLabel('Valid from', { exact: true }), dmy(v.from ?? isoDate(-30)));
  await typeDate(f.getByLabel('Valid to', { exact: true }), dmy(v.to ?? isoDate(300)));
  const seen = await pressAndSee(page, f, recordButton(page));
  const rate = f.getByLabel('Contracted rate', { exact: true });
  return { ...seen, kept: (await rate.count()) === 0 ? null : await rate.inputValue() };
}

function rate(tenant: Tenant, page: Page, vendor: VendorRef, testId: string): Surface {
  const numbers: string[] = [];
  return {
    label: 'Contracted rate',
    // `createRateContract` calls the parser without the field's label (rate-contracts/actions.ts:55): D-16
    d16Label: 'contracted rate',
    success: null,
    async attempt(typed, n): Promise<Attempt> {
      const number = uniqueCode('RC', `${testId}:${String(n)}`, 40);
      numbers[n - 1] = number;
      // one period per submit: two rates for one vendor, trade and day are refused
      const seen = await agree(page, vendor, number, { rate: typed, from: isoDate(-90 * n), to: isoDate(-90 * (n - 1) - 1) });
      const made = (await contractsNumbered(tenant, number))[0];
      const item = made === undefined ? undefined : (await itemsOf(tenant, made.id))[0];
      return { typed, seen, stored: item?.contractRate ?? null, kept: seen.kept };
    },
    async shown(n) {
      await open(page, '/vendors/rate-contracts');
      const row = page.getByRole('table', { name: 'Agreed rates' }).locator('tbody tr').filter({ hasText: numbers[n - 1] ?? '' });
      await expect(row).toHaveCount(1);
      // the cell holds the rate, then the vendor's name under it
      return (await row.locator('td:not(.check)').nth(2).evaluate((td) => (td as HTMLElement).innerText.split('\n')[0] ?? '')).trim();
    },
  };
}

async function setup(tenant: Tenant, testId: string): Promise<VendorRef> {
  await ensureTrade(tenant, 'HVAC');
  return makeVendor(tenant, testId, 'Himanil Air Systems');
}

test('T-NFR-222 · Agreed rates › Contracted rate: Indian grouping and ₹ accepted', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const v = await setup(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectAccepted(rate(tenant, page, v, testId), GROUPING);
  await expectNotThrottled(page);
});

test('T-NFR-223 · Agreed rates › Contracted rate: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const v = await setup(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectDecimalComma(rate(tenant, page, v, testId), '2500,50', '25005000', '250050', /contracted rate/i);
  await expectNotThrottled(page);
});

test('T-NFR-224 · Agreed rates › Contracted rate: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const v = await setup(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectUnitWords(rate(tenant, page, v, testId), [
    ['2.5 lakh', '25000000'],
    ['5,000/-', '500000'],
  ]);
  await expectNotThrottled(page);
});

test('T-NFR-225 · Agreed rates › Contracted rate: negative', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const v = await setup(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  const a = await rate(tenant, page, v, testId).attempt('-50,000', 1);
  await expectNotThrottled(page);
  await expectNegativeRefused(a, /rate/i);
  expectKept(a, ['CF-PO-12'], '');
});

test('T-NFR-226 · Agreed rates › Contracted rate: three decimals', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const v = await setup(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectThreeDecimals(rate(tenant, page, v, testId));
  await expectNotThrottled(page);
});

test('T-NFR-243 · Agreed rates › Valid to: before Valid from', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const v = await setup(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  const number = uniqueCode('RC', testId, 40);
  const seen = await agree(page, v, number, { rate: '850.00', from: '2027-04-01', to: '2026-03-31' });
  await expectNotThrottled(page);
  expect(await contractsNumbered(tenant, number)).toEqual([]);
  await bug('CF-RG-56', {
    symptom: async () => {
      expect(seen.crashed).toBe(false);
      expect(seen.refusal).toMatch(/^Some of the submitted values are not valid\. \(VALIDATION_FAILED, request [^)]+\)$/);
      expect(seen.marked).toEqual([]);
    },
    fixed: async () => {
      // a contract-side rule is parsed by the client first, so while CF-PRJ-12 is open the page crashes instead (rule 20)
      if (seen.crashed) expect(isOpen('CF-PRJ-12'), 'a crash is CF-PRJ-12 alone').toBe(true);
      else expectRefusedNaming(seen, /valid to/i);
    },
  });
});
