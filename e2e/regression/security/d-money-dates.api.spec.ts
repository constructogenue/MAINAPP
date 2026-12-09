import { db, sqlFixture } from '../support/db';
import { bug } from '../support/known-bugs';
import { financialYear, gstin, isoDate, todayIST } from '../support/ids';
import {
  RS,
  expect,
  makeAcknowledgedBill,
  makePo,
  makeProject,
  ownTenant,
  test,
  type Dsec,
  type Obj,
} from './_helpers-d';

/**
 * T-SEC-478 … 483: dates on money documents. A payment voucher and a tax invoice take a number from a series that used to keep
 * one counter and restart it whenever the year of the document differed from the year it was last used in, with `at` the
 * document's own date. So a document dated in another year moved the counter, and the next one in the first year started again at
 * 1, which an earlier number of that year already held (CF-MNY-01). A series now keeps a counter for each year
 * (`number-series.ts`). Each row still runs in a tenant of its own, as it reads a series from its start.
 */

// The financial years around today, derived (an Indian FY runs 1 April to 31 March): FY0 is today's, FY1 the next.
const START = Number(financialYear(todayIST()).slice(0, 4));
const FY0 = financialYear(todayIST());
const FY1 = `${String(START + 1)}-${String((START + 2) % 100).padStart(2, '0')}`;
const NEXT_FY_DAY = `${String(START + 1)}-04-05`;
// A date after today is refused (RPT-D-5), so the year's edge is crossed backwards: a document of the old year following a
// new one is what jammed the series, and the last year's dates still do that.
const FY_LAST = `${String(START - 1)}-${String(START % 100).padStart(2, '0')}`;
const LAST_FY_END = `${String(START)}-03-31`;
const THIS_FY_FIRST = `${String(START)}-04-01`;
const timeoutOf = (testInfo: { setTimeout: (ms: number) => void; timeout: number }) => ({ set: (ms: number) => testInfo.setTimeout(ms), timeout: testInfo.timeout });

async function pay(d: Dsec, billId: string, paidOn: string) {
  return d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/money/bills/${billId}/pay`, { paidOn, reference: d.code('NEFT', 40) });
}

const voucherOf = async (billId: string): Promise<string | null> => {
  const row = await db.maybe('SELECT number FROM finance.vendor_payments WHERE bill_id = $1', [billId]);
  return row === undefined ? null : String(row['number']);
};

async function ownFinance(testId: string, testInfo: { setTimeout: (ms: number) => void; timeout: number }): Promise<Dsec> {
  const t = timeoutOf(testInfo);
  return ownTenant(testId, t.set, t.timeout, { roles: ['admin', 'finance'] });
}

test('T-SEC-478 · Future-FY voucher jams the payment series: pay 2027-04-05, then pay today', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  // Plan deviation: the plan pays the future-dated bill and then one today. In a tenant that has paid nothing yet that
  // does not jam: the counter restarts at 1 for today's year and PV/2026-27/0001 is free. The jam needs a number of
  // today's year to exist already, so a baseline payment dated today comes first.
  const d = await ownFinance(testId, testInfo);
  const today = todayIST();
  const baseline = await makeAcknowledgedBill(d);
  const bill1 = await makeAcknowledgedBill(d);
  const bill2 = await makeAcknowledgedBill(d);
  const bill3 = await makeAcknowledgedBill(d);
  const base = await pay(d, baseline.id, today);
  const first = await pay(d, bill1.id, NEXT_FY_DAY);
  const second = await pay(d, bill2.id, today);
  const third = await pay(d, bill3.id, today);
  expect(base.status, base.text).toBe(201);
  expect(await voucherOf(baseline.id)).toBe(`PV/${FY0}/0001`);
  await bug(['RPT-D-5', 'CF-MNY-01'], {
    symptom: async () => {
      expect(first.status, first.text).toBe(201);
      expect(await voucherOf(bill1.id)).toBe(`PV/${FY1}/0001`);
      expect(second.status, second.text).toBe(409);
      expect(third.status, 'and every later payment of the current year').toBe(409);
      expect(await voucherOf(bill2.id)).toBeNull();
      expect(await voucherOf(bill3.id)).toBeNull();
    },
    fixed: async () => {
      // the date is refused, and the numbers that follow carry on
      expect(first.status, first.text).toBe(400);
      expect(first.text, 'the refusal names the date').toContain(NEXT_FY_DAY);
      expect(await voucherOf(bill1.id)).toBeNull();
      expect(second.status, second.text).toBe(201);
      expect(await voucherOf(bill2.id)).toBe(`PV/${FY0}/0002`);
      expect(third.status, third.text).toBe(201);
      expect(await voucherOf(bill3.id)).toBe(`PV/${FY0}/0003`);
    },
  });
});

test('T-SEC-479 · FY edge on payments: 31/03 then 01/04 then 31/03 again', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await ownFinance(testId, testInfo);
  const bills = [await makeAcknowledgedBill(d), await makeAcknowledgedBill(d), await makeAcknowledgedBill(d)];
  // a bill can be paid no earlier than it was submitted (D-07), so these were submitted before last year's end
  for (const bill of bills) {
    await sqlFixture(
      'no route records a bill as submitted on an earlier day: this row is about paying it in the last financial year',
      d.tenant.id,
      `UPDATE procurement.vendor_bills SET submitted_at = $3::date WHERE tenant_id = $1 AND id = $2`,
      [bill.id, `${String(START)}-03-01`],
    );
  }
  const dates = [LAST_FY_END, THIS_FY_FIRST, LAST_FY_END];
  const answers: Awaited<ReturnType<typeof pay>>[] = [];
  for (const [i, bill] of bills.entries()) answers.push(await pay(d, bill.id, dates[i] ?? ''));
  await bug(['RPT-D-5', 'CF-MNY-01'], {
    symptom: async () => {
      expect(answers.map((a) => a.status), JSON.stringify(answers.map((a) => a.text)).slice(0, 600)).toEqual([201, 201, 409]);
      expect(await voucherOf(bills[0]?.id ?? '')).toBe(`PV/${FY0}/0001`);
      expect(await voucherOf(bills[1]?.id ?? '')).toBe(`PV/${FY1}/0001`);
      expect(await voucherOf(bills[2]?.id ?? '')).toBeNull();
    },
    fixed: async () => {
      expect(answers.map((a) => a.status)).toEqual([201, 201, 201]);
      expect(await voucherOf(bills[0]?.id ?? '')).toBe(`PV/${FY_LAST}/0001`);
      expect(await voucherOf(bills[1]?.id ?? '')).toBe(`PV/${FY0}/0001`);
      expect(await voucherOf(bills[2]?.id ?? '')).toBe(`PV/${FY_LAST}/0002`);
    },
  });
});

function invoiceBody(d: Dsec, projectId: string, invoiceDate: string, description: string): Obj {
  return {
    projectId,
    invoiceDate,
    expectedOn: isoDate(30, invoiceDate),
    certifiedOn: invoiceDate,
    description,
    taxableAmount: RS(100_000),
    placeOfSupply: '29',
    clientGstin: gstin(`${d.tenant.slug}:client`, '29'),
  };
}

const invoiceNumber = async (d: Dsec, description: string): Promise<string | null> => {
  const row = await db.maybe('SELECT number FROM finance.client_invoices WHERE tenant_id = $1 AND description = $2', [d.tenant.id, description]);
  return row === undefined ? null : String(row['number']);
};

test('T-SEC-480 · FY edge on tax invoices: an invoice dated in another FY blocks this FY\'s', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  // A baseline invoice dated today comes first: in a tenant with no invoice yet nothing is there to collide with, so the
  // third is the one that would meet it.
  const d = await ownFinance(testId, testInfo);
  // the catalogue begins with this financial year, and this row is about the year's edge rather than its rates
  await sqlFixture(
    'a rate recorded in Settings has no end date, so one for last year would overlap the catalogue (BACKLOG 18): this row is about the year edge, not its rates',
    d.tenant.id,
    `UPDATE finance.tax_rates SET effective_from = effective_from - interval '1 year' WHERE tenant_id = $1`,
  );
  const project = await makeProject(d);
  const names = [d.name('invoice one'), d.name('invoice two'), d.name('invoice three')];
  const dates = [todayIST(), LAST_FY_END, todayIST()];
  const answers: Awaited<ReturnType<Dsec['call']>>[] = [];
  for (const [i, name] of names.entries()) answers.push(await d.call(d.cred('finance'), 'POST', '/api/v1/money/client-invoices', invoiceBody(d, project.id, dates[i] ?? '', name)));
  await bug(['RPT-D-5', 'CF-MNY-01'], {
    symptom: async () => {
      // the series is used today, moved to the next year by the second, and the third restarts at 1 and meets the first
      expect(answers.map((a) => a.status), JSON.stringify(answers.map((a) => a.text.slice(0, 200)))).toEqual([201, 201, 409]);
      expect(await invoiceNumber(d, names[2] ?? '')).toBeNull();
    },
    fixed: async () => {
      expect(answers.map((a) => a.status)).toEqual([201, 201, 201]);
      expect(await invoiceNumber(d, names[0] ?? '')).toBe(`INV/${FY0}/0001`);
      expect(await invoiceNumber(d, names[1] ?? '')).toBe(`INV/${FY_LAST}/0001`);
      expect(await invoiceNumber(d, names[2] ?? '')).toBe(`INV/${FY0}/0002`);
    },
  });
});

test('T-SEC-481 · FY edge on retention release', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await ownFinance(testId, testInfo);
  const holdings: string[] = [];
  const orders: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const po = await makePo(d, { state: 'approved', vendorId: d.world.vendorId });
    orders.push(po.id);
    await d.must('finance', 'POST', '/api/v1/purchase-orders/retention', { purchaseOrderId: po.id, retentionRateBp: 1000 }, [200, 201], 'record retention');
    const bill = await makeAcknowledgedBill(d, { po });
    await d.must('finance', 'POST', `/api/v1/money/bills/${bill.id}/pay`, { paidOn: todayIST(), reference: d.code('NEFT', 40) }, 201, 'pay the bill');
    holdings.push(String(await db.value('SELECT id::text FROM procurement.retention_holdings WHERE purchase_order_id = $1', [po.id])));
  }
  const release = (id: string, on: string) => d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/money/retention/${id}/release`, { releasedOn: on, reference: d.code('NEFT', 40) });
  const first = await release(holdings[0] ?? '', LAST_FY_END);
  const second = await release(holdings[1] ?? '', todayIST());
  await bug(['RPT-D-5', 'CF-MNY-01'], {
    symptom: async () => {
      expect(first.status, first.text).toBe(201);
      expect(second.status, second.text).toBe(409);
      expect(second.body).toMatchObject({ code: 'CONFLICT', message: 'That change conflicts with the current state of the record.' });
    },
    fixed: async () => {
      // both numbered in their own FY: the two baseline payments took PV/<FY0>/0001 and 0002
      expect(first.status, first.text).toBe(201);
      expect(second.status, second.text).toBe(201);
      const numbers = await db.many(`SELECT number FROM finance.vendor_payments WHERE kind <> 'bill' AND purchase_order_id = ANY($1::uuid[]) ORDER BY paid_on`, [orders]);
      expect(numbers.map((r) => r['number'])).toEqual([`PV/${FY0}/0003`, `PV/${FY_LAST}/0001`].sort());
    },
  });
});

test('T-SEC-482 · Unbounded money dates: paidOn 2099-01-01 and invoiceDate 2020-01-01', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await ownFinance(testId, testInfo);
  const bill = await makeAcknowledgedBill(d);
  const project = await makeProject(d);
  const description = d.name('Running account bill 1');
  const paid = await pay(d, bill.id, '2099-01-01');
  const invoiced = await d.call<Obj>(d.cred('finance'), 'POST', '/api/v1/money/client-invoices', invoiceBody(d, project.id, '2020-01-01', description));
  await bug('RPT-D-5', {
    symptom: async () => {
      expect(paid.status, paid.text).toBe(201);
      expect(await voucherOf(bill.id)).toBe('PV/2098-99/0001');
      // Plan deviation: the plan says the 2020 invoice is accepted. It is refused, but not for its date: no GST rate
      // is in force that day, which is a 409 CONFLICT about the rate table, not a date bound
      expect(invoiced.status, invoiced.text).toBe(409);
      expect(invoiced.body).toMatchObject({ code: 'CONFLICT', message: 'no rate for gst_works_contract in force on 2020-01-01. Load the provisional statutory values in Settings › Tax.' });
    },
    fixed: async () => {
      expect(paid.status, paid.text).toBe(400);
      expect(paid.body).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(paid.text, 'the refusal names the date').toContain('2099-01-01');
      expect(invoiced.status, invoiced.text).toBe(400);
      expect(invoiced.body).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(invoiced.text, 'the refusal names the date').toContain('2020-01-01');
    },
  });
});

test('T-SEC-483 · Payment dated before the bill was submitted', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await ownFinance(testId, testInfo);
  const bill = await makeAcknowledgedBill(d);
  const submittedOn = String(await db.value(`SELECT to_char(submitted_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') FROM procurement.vendor_bills WHERE id = $1`, [bill.id]));
  const earlier = isoDate(-30, todayIST());
  const res = await pay(d, bill.id, earlier);
  await bug('D-07', {
    symptom: async () => {
      expect(submittedOn).toBe(todayIST());
      expect(res.status, res.text).toBe(201);
      expect(await voucherOf(bill.id)).toBe(`PV/${financialYear(earlier)}/0001`);
    },
    fixed: async () => {
      expect(res.status, res.text).toBe(400);
      expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED' });
      expect(await voucherOf(bill.id)).toBeNull();
    },
  });
});
