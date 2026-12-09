import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { financialYear, isoDate, todayIST } from '../support/ids';
import {
  PROVISION,
  RS,
  fxBill,
  freshWorld,
  holdingRows,
  paymentsOfOrder,
  invoiceById,
  invoiceCount,
  makeVendor,
  nextYearStart,
  openPayPane,
  openRaiseForm,
  fillRaise,
  w6Fields,
  raiseButton,
  payOk,
  paymentById,
  paymentOfBill,
  receiptButton,
  receiptForm,
  receiptRows,
  raiseInvoiceApi,
  recordHolding,
  confirmationOf,
  refusalOf,
  releaseForm,
  seriesRow,
  userOf,
  yearEnd,
  ownWorld,
  type BillRef,
  type World,
} from '../money/_helpers';
import { dmy, expectNotThrottled, typeDate } from './_helpers-b2';

/**
 * T-NFR-232 to -238: the money forms' dates, typed as DD/MM/YYYY keystrokes into the date input (the en-IN picker).
 *
 * **Plan deviations written once.**
 * - **Dates.** The plan's 05/04/2027, 31/03/2027, 01/04/2027 and 02/04/2027 are the day after the current financial
 *   year's end and its first days, written for the run's year. They are derived from today (`yearEnd`, `nextYearStart`) so
 *   the row means the same on any day the run starts, as T-MNY-183 to -185 do.
 * - **Tenant.** A money document needs the money world (company profile, provisional statutory values, projects), which
 *   `money/_helpers.ts` builds. T-NFR-233, -237 and -238 take the worker's own world (`ownWorld`); the rest read a series from
 *   its start and take a world of their own each (`freshWorld`).
 * - **T-NFR-234** carries the plan's `bug:CF-MNY-01`. Its dates are after today, so the row asserts that the first is refused.
 *   The year edge itself is T-SEC-479.
 * - **Receipt date.** See T-NFR-238.
 */

const T = todayIST();
const fyT = financialYear(T);
const N = nextYearStart(T);
const fyN = financialYear(N);
/** 31 March strictly after today, on any day the run starts (on 31 March itself, next year's), and the 1 April after it. */
const L = yearEnd(T) > T ? yearEnd(T) : yearEnd(isoDate(1, T));
const fyL = financialYear(L);
const N2 = isoDate(1, L);
const fyN2 = financialYear(N2);

const world = ownWorld('nfr-b2-dates');

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

/** 1 April of the financial year today is in. */
const fyStart = (): string => `${String(Number(T.slice(5, 7)) >= 4 ? Number(T.slice(0, 4)) : Number(T.slice(0, 4)) - 1)}-04-01`;

const payButton = (p: Locator): Locator => p.getByRole('button', { name: 'Pay this bill', exact: true });

/** Pay a bill with the date typed as keystrokes; returns the pane. */
async function payTyped(page: Page, bill: BillRef, day: string): Promise<Locator> {
  const p = await openPayPane(page, bill);
  await typeDate(p.locator('input[name="paidOn"]'), dmy(day));
  await payButton(p).click();
  return p;
}

const bill = (w: World, testId: string, n: string): Promise<BillRef> =>
  fxBill(w, testId, { kind: 'C', taxable: RS(1_000), gst: RS(180), number: `KB/${testId}/${n}` });

const paymentId = (page: Page): string => new URL(page.url()).searchParams.get('payment') ?? '';

test('T-NFR-232 · Pay this bill › Paid on: future (next FY)', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const fw = await freshWorld(testInfo, 'nfr232', ['admin', 'proc', 'finance', 'director']);
  const vendor = await makeVendor(fw, 'C', testId);
  const x = await fxBill(fw, testId, { kind: 'C', taxable: RS(1_000), gst: RS(180), vendor, number: `KB/${testId}/X` });
  const a = await fxBill(fw, testId, { kind: 'C', taxable: RS(1_000), gst: RS(180), vendor, number: `KB/${testId}/A` });
  const b = await fxBill(fw, testId, { kind: 'C', taxable: RS(1_000), gst: RS(180), vendor, number: `KB/${testId}/B` });
  const future = isoDate(4, N);
  // the jam needs a voucher of this year to exist already: its number is taken again when the counter comes back
  expect((await payOk(fw, x.id, T)).number).toBe(`PV/${fyT}/0001`);
  const page = await asUser(userOf(fw.tenant, 'director'));
  const p = await payTyped(page, a, future);
  await expectNotThrottled(page);
  await bug('RPT-D-5', {
    symptom: async () => {
      await expect(page).toHaveURL(/\/money\/payments\?payment=[0-9a-f-]{36}$/);
      const voucher = await paymentById(fw, paymentId(page));
      expect([voucher.paidOn, voucher.number]).toEqual([future, `PV/${fyN}/0001`]);
      // the counter remembers only the last year (CF-MNY-01)
      if (isOpen('CF-MNY-01')) expect((await seriesRow(fw, 'payment_voucher')).fy).toBe(fyN);
    },
    fixed: async () => {
      await expect(refusalOf(p)).toContainText(`A payment cannot be dated ${future}: that is after today.`);
      expect(await paymentOfBill(fw, a.id)).toBeNull();
      // and the series is none the worse: the next payment follows on
      await payTyped(page, b, T);
      await expect(page).toHaveURL(/\/money\/payments\?payment=[0-9a-f-]{36}$/);
      expect((await paymentOfBill(fw, b.id))?.number).toBe(`PV/${fyT}/0002`);
    },
  });
  if (!isOpen('RPT-D-5')) return;
  // the series now stands in next year: the next payment, dated today, is the other half of the row
  const q = await payTyped(page, b, T);
  await expectNotThrottled(page);
  await bug('CF-MNY-01', {
    symptom: async () => {
      await expect(refusalOf(q)).toContainText('That change conflicts with the current state of the record.');
      expect(await paymentOfBill(fw, b.id)).toBeNull();
    },
    fixed: async () => {
      await expect(page).toHaveURL(/\/money\/payments\?payment=/);
      expect((await paymentOfBill(fw, b.id))?.number).toBe(`PV/${fyT}/0002`);
    },
  });
});

test('T-NFR-233 · Pay this bill › Paid on: before the bill was submitted', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const w = await world();
  const b = await bill(w, testId, '1');
  // 30 days before the bill was submitted today, but never before this financial year began or the provisional catalogue
  // took effect (1 April 2026): an earlier date is refused for the rate lookup or lands in another year, which is not what
  // this row is about. On the first day of the year the day before is the only date before the submission.
  const floor = fyStart() < '2026-04-01' ? '2026-04-01' : fyStart();
  const thirty = isoDate(-30);
  const early = thirty < floor ? (floor < T ? floor : isoDate(-1)) : thirty;
  const page = await asUser(userOf(w.tenant, 'director'));
  const p = await payTyped(page, b, early);
  await expectNotThrottled(page);
  await bug('D-07', {
    symptom: async () => {
      await expect(page).toHaveURL(/\/money\/payments\?payment=[0-9a-f-]{36}$/);
      expect((await paymentOfBill(w, b.id))?.paidOn).toBe(early);
    },
    fixed: async () => {
      await expect(refusalOf(p)).toContainText('The payment date cannot be before the bill was submitted');
      expect(await paymentOfBill(w, b.id)).toBeNull();
    },
  });
});

test('T-NFR-234 · Pay this bill › Paid on: 31/03 then 01/04 (FY edge)', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const fw = await freshWorld(testInfo, 'nfr234', ['admin', 'proc', 'finance', 'director']);
  const vendor = await makeVendor(fw, 'C', testId);
  const a = await fxBill(fw, testId, { kind: 'C', taxable: RS(1_000), gst: RS(180), vendor, number: `KB/${testId}/A` });
  const b = await fxBill(fw, testId, { kind: 'C', taxable: RS(1_000), gst: RS(180), vendor, number: `KB/${testId}/B` });
  const page = await asUser(userOf(fw.tenant, 'director'));
  const pa = await payTyped(page, a, L);
  await expectNotThrottled(page);
  await bug('RPT-D-5', {
    symptom: async () => {
      // both dates are after today and both are accepted, each numbered in its own year
      await expect(page).toHaveURL(/\/money\/payments\?payment=[0-9a-f-]{36}$/);
      const first = await paymentById(fw, paymentId(page));
      await payTyped(page, b, N2);
      await expect(page).toHaveURL(/\/money\/payments\?payment=[0-9a-f-]{36}$/);
      const second = await paymentById(fw, paymentId(page));
      expect([first.paidOn, first.number, second.paidOn, second.number]).toEqual([L, `PV/${fyL}/0001`, N2, `PV/${fyN2}/0001`]);
    },
    fixed: async () => {
      // a date after today is refused, so neither is paid; the FY edge is then the FY edge of dates up to today
      await expect(refusalOf(pa)).toContainText(`A payment cannot be dated ${L}: that is after today.`);
      expect(await paymentOfBill(fw, a.id)).toBeNull();
    },
  });
});

test('T-NFR-235 · Retention › Released on: future (next FY)', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const fw = await freshWorld(testInfo, 'nfr235', ['admin', 'proc', 'finance', 'director']);
  const withheld = await fxBill(fw, testId, { kind: 'C', taxable: RS(50_000), gst: RS(9_000), number: `KB/${testId}/W` });
  const holding = await recordHolding(fw, withheld.orderId, 500);
  await payOk(fw, withheld.id, T);
  const day = isoDate(1, N);
  const page = await asUser(userOf(fw.tenant, 'director'));
  const p = await releaseForm(page, holding.id);
  await typeDate(p.locator('input[name="releasedOn"]'), dmy(day));
  await p.getByRole('button', { name: 'Release retention', exact: true }).click();
  await expectNotThrottled(page);
  await bug('RPT-D-5', {
    symptom: async () => {
      await expect(page).toHaveURL(/\/money\/payments\?payment=[0-9a-f-]{36}$/);
      const voucher = await paymentById(fw, paymentId(page));
      expect([voucher.paidOn, voucher.number]).toEqual([day, `PV/${fyN}/0001`]);
    },
    fixed: async () => {
      await expect(refusalOf(p)).toContainText(`A release cannot be dated ${day}: that is after today.`);
      expect((await holdingRows(fw, withheld.orderId))[0]?.stage, 'the holding is still held').toBe('held');
      expect(await paymentsOfOrder(fw, withheld.orderId), 'no release voucher').toHaveLength(1);
    },
  });
});

/** Raise an invoice with the dates typed as keystrokes. */
async function raiseTyped(page: Page, w: World, dated: string, expected: string): Promise<Locator> {
  const form = await openRaiseForm(page);
  await fillRaise(form, w6Fields(w, { certified: '' }));
  await typeDate(form.locator('input[name="invoiceDate"]'), dmy(dated));
  await typeDate(form.locator('input[name="expectedOn"]'), dmy(expected));
  await raiseButton(form).click();
  return form;
}

test('T-NFR-236 · Client billing › Dated: 31/03 vs 01/04', { tag: ['@bug'] }, async ({ asUser }, testInfo) => {
  const w = await freshWorld(testInfo, 'nfr236', ['admin', 'proc', 'finance', 'director']);
  const page = await asUser(userOf(w.tenant, 'director'));
  const first = await raiseTyped(page, w, L, isoDate(30, L));
  await expectNotThrottled(page);
  let firstId = '';
  await bug('RPT-D-5', {
    symptom: async () => {
      await expect(page).toHaveURL(/[?&]invoice=[0-9a-f-]{36}$/);
      firstId = new URL(page.url()).searchParams.get('invoice') ?? '';
      expect((await invoiceById(w, firstId)).number).toBe(`INV/${fyL}/0001`);
      await raiseTyped(page, w, N2, isoDate(30, N2));
      await expect(page).toHaveURL(/[?&]invoice=[0-9a-f-]{36}$/);
      expect((await invoiceById(w, new URL(page.url()).searchParams.get('invoice') ?? '')).number).toBe(`INV/${fyN2}/0001`);
    },
    fixed: async () => {
      // a date after today is refused, so there is no year edge to cross; the refusal is the row's whole answer
      await expect(refusalOf(first)).toContainText(`A tax invoice cannot be dated ${L}: that is after today.`);
      expect(await invoiceCount(w)).toBe(0);
    },
  });
  if (!isOpen('RPT-D-5')) return;
  const before = await invoiceCount(w);
  const later = await raiseTyped(page, w, L, isoDate(30, L));
  await expectNotThrottled(page);
  await bug('CF-MNY-01', {
    symptom: async () => {
      await expect(refusalOf(later)).toContainText('That change conflicts with the current state of the record.');
      expect(await invoiceCount(w)).toBe(before);
    },
    fixed: async () => {
      await expect(page).toHaveURL(/[?&]invoice=[0-9a-f-]{36}$/);
      expect((await invoiceById(w, new URL(page.url()).searchParams.get('invoice') ?? '')).number).toBe(`INV/${fyL}/0002`);
    },
  });
});

test('T-NFR-237 · Client billing › Dated: payment expected before dated', async ({ asUser }) => {
  const w = await world();
  const before = await invoiceCount(w);
  const page = await asUser(userOf(w.tenant, 'director'));
  // dated today and expected yesterday: both in the current year and after the catalogue took effect, on any start day
  const form = await raiseTyped(page, w, T, isoDate(-1));
  await expectNotThrottled(page);
  await expect(refusalOf(form)).toContainText('Payment cannot be expected before the invoice is dated.');
  expect(await invoiceCount(w)).toBe(before);
});

test('T-NFR-238 · Client billing › Received on: future', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const invoice = await raiseInvoiceApi(w, { taxable: RS(10_000) });
  const day = isoDate(10);
  const page = await asUser(userOf(w.tenant, 'director'));
  const p = await receiptForm(page, invoice);
  await p.locator('input[name="amount"]').fill('1,000.00');
  await typeDate(p.locator('input[name="receivedOn"]'), dmy(day));
  await receiptButton(p).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p).or(confirmationOf(p)).or(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i }))).toBeVisible();
  // `recordReceipt` refuses a receipt dated before the invoice and nothing after today (client-invoices.ts:304)
  await bug('D-13', {
    symptom: async () => {
      await expect(confirmationOf(p)).toBeVisible();
      expect(await receiptRows(w, invoice.id)).toEqual([{ amount: '100000', receivedOn: day, reference: '' }]);
    },
    fixed: async () => {
      // the money forms crash on a contract-side refusal while CF-RG-49 is open (the client.ts:152 mechanism)
      if (await page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i }).count() > 0) expect(isOpen('CF-RG-49'), 'a crash is CF-RG-49 alone').toBe(true);
      else {
        // the field is named once CF-PRJ-18 is closed; until then only the refusal's shape
        const said = (await refusalOf(p).textContent()) ?? '';
        if (isOpen('CF-PRJ-18')) expect(said).toMatch(/\([A-Z_]+, request [^)]+\)$/);
        else expect(said).toMatch(/received/i);
      }
      expect(await receiptRows(w, invoice.id)).toEqual([]);
    },
  });
});
