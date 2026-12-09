import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import {
  bug,
} from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { expectStatus } from '../support/api';
import { db, sqlFixture } from '../support/db';
import { financialYear, gstin, gstinCheckChar, isoDate, todayIST } from '../support/ids';
import {
  RS,
  freshWorld,
  as,
  userOf,
  fxBill,
  payOk,
  payViaUi,
  payBillApi,
  openPayPane,
  fillPay,
  paymentById,
  paymentOfBill,
  seriesRow,
  raiseViaUi,
  raiseInvoiceApi,
  openRaiseForm,
  fillRaise,
  raiseButton,
  w6Fields,
  invoiceById,
  invoiceCount,
  lastYearEnd,
  ratesInForceLastYear,
  refusalOf,
  confirmationOf,
  open,
  ERROR_PAGE,
  type World,
  expectApiNotThrottled,
} from './_helpers';

/**
 * T-MNY-183 to -190: statutory numbering across the financial year and the
 * settings that spell it (payment vouchers PV, tax invoices INV).
 *
 * "FX-FY": every row here has a tenant of its own (`freshWorld`), because each
 * reads a series from its start. Dates come from
 * the helpers in `_helpers.ts` (today is `todayIST()`, see its header): L is the 31 March this financial year began after, and
 * N the 1 April it began on. A date after today is refused (RPT-D-5, T-NFR-232), so the year's edge is crossed backwards: the
 * jam these rows pin was a document of the OLD year following a new one, and a date in the last year still does that.
 * Provisional until the CA sign-off (ADR-0014).
 */

const T = todayIST();
const fyT = financialYear(T);
const L = lastYearEnd(T);
const fyL = financialYear(L);
const N = isoDate(1, L);

/** A bill can be paid no earlier than it was submitted (D-07), so one paid last year was submitted before it. */
const submittedLastYear = async (w: World, billId: string): Promise<void> => {
  await sqlFixture(
    'no route records a bill as submitted on an earlier day: this row is about paying it in the last financial year',
    w.tenant.id,
    `UPDATE procurement.vendor_bills SET submitted_at = $3::date WHERE tenant_id = $1 AND id = $2`,
    [billId, isoDate(-30, L)],
  );
};
const vnBillOn = (w: World, testId: string, n: string) => fxBill(w, testId, { kind: 'N', taxable: RS(10_000), gst: '0', number: `DR/${testId}/${n}` });
const vnBill = async (w: World, testId: string, n: string) => {
  const bill = await vnBillOn(w, testId, n);
  await submittedLastYear(w, bill.id);
  return bill;
};

test('T-MNY-183 · Numbering: 31 March and 1 April fall in their own years', async ({ asUser, testId }, testInfo) => {
  const w = await freshWorld(testInfo, 'fy183');
  const [a, b, c] = [await vnBill(w, testId, 'A'), await vnBill(w, testId, 'B'), await vnBill(w, testId, 'C')];
  const page = await asUser(userOf(w.tenant, 'finance'));
  const ids = [await payViaUi(page, a, T), await payViaUi(page, b, L), await payViaUi(page, c, N)];
  await expectNotThrottled(page);
  const numbers = [];
  for (const id of ids) numbers.push((await paymentById(w, id)).number);
  expect(numbers).toEqual([`PV/${fyT}/0001`, `PV/${fyL}/0001`, `PV/${fyT}/0002`]);
  expect((await seriesRow(w, 'payment_voucher')).fy).toBe(fyT);
});

test('T-MNY-184 · Numbering: a March voucher paid after an April one takes the old year\'s next number', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const w = await freshWorld(testInfo, 'fy184');
  const [a, b, c, d] = [await vnBill(w, testId, 'A'), await vnBill(w, testId, 'B'), await vnBill(w, testId, 'C'), await vnBill(w, testId, 'D')];
  const page = await asUser(userOf(w.tenant, 'finance'));
  await payViaUi(page, a, T);
  await payViaUi(page, b, L);
  await payViaUi(page, c, N);
  const p = await openPayPane(page, d);
  await fillPay(p, L);
  await p.getByRole('button', { name: 'Pay this bill', exact: true }).click();
  await expectNotThrottled(page);
  await bug(['CF-MNY-01', 'RPT-D-5'], {
    symptom: async () => {
      await expect(refusalOf(p)).toContainText('That change conflicts with the current state of the record.');
      expect(await paymentOfBill(w, d.id)).toBeNull();
    },
    fixed: async () => {
      await expect(page).toHaveURL(/\/money\/payments\?payment=/);
      expect((await paymentOfBill(w, d.id))?.number).toBe(`PV/${fyL}/0002`);
    },
  });
});

test('T-MNY-185 · Tax invoices: 31 March and 1 April, then back', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const w = await freshWorld(testInfo, 'fy185');
  await ratesInForceLastYear(w.tenant.id);
  const page = await asUser(userOf(w.tenant, 'finance'));
  // this year, then last year, then this year again: the third is what the old code refused
  const first = await raiseViaUi(page, w, { dated: T, expected: isoDate(30), certified: '' });
  expect((await invoiceById(w, first)).number).toBe(`INV/${fyT}/0001`);
  const second = await raiseViaUi(page, w, { dated: L, expected: isoDate(30, L), certified: '' });
  expect((await invoiceById(w, second)).number).toBe(`INV/${fyL}/0001`);
  const form = await openRaiseForm(page);
  await fillRaise(form, w6Fields(w, { dated: T, expected: isoDate(30), certified: '' }));
  const before = await invoiceCount(w);
  await raiseButton(form).click();
  await expectNotThrottled(page);
  await bug(['CF-MNY-01', 'RPT-D-5'], {
    symptom: async () => {
      await expect(refusalOf(form)).toContainText('That change conflicts with the current state of the record.');
      expect(await invoiceCount(w)).toBe(before);
    },
    fixed: async () => {
      await expect(page).toHaveURL(/[?&]invoice=/);
      const id = new URL(page.url()).searchParams.get('invoice') ?? '';
      expect((await invoiceById(w, id)).number).toBe(`INV/${fyT}/0002`);
    },
  });
});

async function seriesSection(page: Page, title: string): Promise<Locator> {
  const section = page.locator('section.card').filter({ has: page.getByText(title, { exact: true }) }).first();
  await expect(section).toBeVisible();
  return section;
}

// Plan deviation: the plan has the payments made in the UI. They are made through the API here, because this row is
// about what the counter does when the series' format is saved (the Settings form is the UI under test); paying
// through the pane is what T-MNY-183 and T-MNY-184 already walk.
test('T-MNY-186 · Changing how the year is written does not restart the counter', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const w = await freshWorld(testInfo, 'fy186');
  const [a, b, c] = [await vnBill(w, testId, 'A'), await vnBill(w, testId, 'B'), await vnBill(w, testId, 'C')];
  const first = await payOk(w, a.id, T);
  expect(first.number).toBe(`PV/${fyT}/0001`);
  const page = await asUser(userOf(w.tenant, 'admin'));
  const setFormat = async (value: string): Promise<void> => {
    await open(page, '/settings/number-series');
    const section = await seriesSection(page, 'Payment vouchers');
    await section.locator('select[name="fyFormat"]').selectOption(value);
    await section.getByRole('button', { name: 'Save this format' }).click();
    await expect(confirmationOf(section)).toContainText('Saved, and confirmed.');
  };
  await setFormat('YY-YY');
  await expectNotThrottled(page);
  const second = await payBillApi(w, b.id, T);
  expect(second.status).toBe(201);
  await setFormat('YYYY-YY');
  const third = await payBillApi(w, c.id, T);
  const short = fyT.slice(2);
  await bug('CF-RG-53', {
    // the counter restarts with the new spelling, and switching back re-issues a used number, which is refused
    symptom: async () => {
      expect(second.body['number']).toBe(`PV/${short}/0001`);
      expect(third.status).toBe(409);
      expect(third.body).toMatchObject({ code: 'CONFLICT', message: 'That change conflicts with the current state of the record.' });
      expect(await paymentOfBill(w, c.id)).toBeNull();
    },
    fixed: async () => {
      expect(second.body['number']).toBe(`PV/${short}/0002`);
      expect(third.status).toBe(201);
      expect(third.body['number']).toBe(`PV/${fyT}/0003`);
    },
  });
});

test('T-MNY-187 · Voucher and invoice series count separately', async ({ testId }, testInfo) => {
  const w = await freshWorld(testInfo, 'sep187');
  const bill = await vnBill(w, testId, 'A');
  const v0 = await seriesRow(w, 'payment_voucher');
  const i0 = await seriesRow(w, 'tax_invoice');
  const voucher = await payOk(w, bill.id, T);
  expect(await seriesRow(w, 'payment_voucher')).toEqual({ last: v0.last + 1, fy: fyT });
  expect(await seriesRow(w, 'tax_invoice')).toEqual(i0);
  const invoice = await raiseInvoiceApi(w, { taxable: '1000050' });
  await expectApiNotThrottled();
  expect(await seriesRow(w, 'tax_invoice')).toEqual({ last: i0.last + 1, fy: fyT });
  expect((await seriesRow(w, 'payment_voucher')).last).toBe(v0.last + 1);
  expect(voucher.number).toBe(`PV/${fyT}/0001`);
  expect(invoice.number).toBe(`INV/${fyT}/0001`);
});

test('T-MNY-188 · Numbering E2: the voucher series\' "Digits" refuses `1e3` with a message', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const w = await freshWorld(testInfo, 'dig188');
  const before = await seriesRow(w, 'payment_voucher');
  const page = await asUser(userOf(w.tenant, 'admin'));
  await open(page, '/settings/number-series');
  const section = await seriesSection(page, 'Payment vouchers');
  await section.locator('input[name="padding"]').fill('1e3');
  await section.getByRole('button', { name: 'Save this format' }).click();
  await expectNotThrottled(page);
  await bug('CF-MNY-11', {
    symptom: async () => {
      await expect(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).toBeVisible();
    },
    fixed: async () => {
      await expect(refusalOf(section)).toContainText('The number of digits has to be a whole number.');
    },
  });
  expect(await seriesRow(w, 'payment_voucher')).toEqual(before);
  const bill = await vnBill(w, testId, 'A');
  expect((await payOk(w, bill.id, T)).number).toBe(`PV/${fyT}/0001`);
});

test('T-MNY-189 · The company GSTIN is upper-cased as the client\'s is, and a refusal keeps the other fields', async ({ asUser, testId }, testInfo) => {
  // CF-MNY-16 step 3 was refuted on 2026-10-01: a lower-case GSTIN is accepted and stored in upper case, as the client's is.
  const w = await freshWorld(testInfo, 'gst189', ['admin', 'finance']);
  // the GSTIN carries the company's own PAN (D-05) and its check character
  const body = `27${w.company.pan}1Z`;
  const typed = `${body}${gstinCheckChar(body)}`.toLowerCase();
  const page = await asUser(userOf(w.tenant, 'admin'));
  await open(page, '/settings/company');
  await page.locator('input[name="gstin"]').fill(typed);
  await page.getByRole('button', { name: 'Save these details' }).click();
  await expectNotThrottled(page);
  await expect
    .poll(async () => expectStatus(await as(w, 'admin').get<{ gstin: string | null }>('/api/v1/settings/company'), 200, 'company').gstin)
    .toBe(typed.toUpperCase());
  await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toHaveCount(0);
  expect(await db.value(`SELECT gstin FROM tenancy.company_profile WHERE tenant_id = $1`, [w.tenant.id])).toBe(typed.toUpperCase());
  // step 2: the client GSTIN on an invoice is stored upper-cased
  const lower = gstin(`client:${testId}`, '27').toLowerCase();
  const id = await raiseViaUi(await asUser(userOf(w.tenant, 'finance')), w, { gstin: lower });
  expect((await invoiceById(w, id)).clientGstin).toBe(lower.toUpperCase());
});

test('T-MNY-190 · Recording a tax rate says what the payment path does with it', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const w = await freshWorld(testInfo, 'rate190', ['admin']);
  const page = await asUser(userOf(w.tenant, 'admin'));
  await open(page, '/settings/tax');
  const form = page.locator('form').filter({ has: page.getByRole('button', { name: 'Record as provisional' }) });
  await form.locator('input[name="key"]').fill('tds_194c');
  await form.locator('input[name="payeeClass"]').fill('other');
  await form.locator('input[name="rateBp"]').fill('200');
  await form.locator('input[name="effectiveFrom"]').fill(`${fyT.slice(0, 4)}-04-01`);
  await form.getByRole('button', { name: 'Record as provisional' }).click();
  await expectNotThrottled(page);
  const message = confirmationOf(form);
  await expect(message).toContainText('Recorded as PROVISIONAL.');
  await bug('CF-MNY-16', {
    symptom: async () => {
      await expect(message).toContainText('Nothing computes with it.');
    },
    fixed: async () => {
      await expect(message).not.toContainText('Nothing computes with it.');
      // and it agrees with the form's own hint: with drafts on, payments and invoices compute with the rate
      await expect(message).toContainText(/(payments|invoices)[^.]*compute with it/i);
    },
  });
});
