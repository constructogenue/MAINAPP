import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { todayIST, isoDate } from '../support/ids';
import {
  PROVISION,
  ONE_LINE,
  accepted,
  asApi,
  billById,
  billBody,
  billFormReady,
  billsOf,
  card,
  cards,
  countPosts,
  fillBill,
  formConfirmation,
  formRefusal,
  openPortal,
  pill,
  sendBillApi,
  sendBillClick,
  sentBill,
  sqlSubmittedAt,
  sub,
  vendorSide,
  workerTenant,
  type Side,
} from './_helpers';
import type { Locator, Page } from '@playwright/test';

/**
 * T-VP-046 to 057: Send a bill (CTL-323, CTL-324): the happy paths, the browser's own required fields, the
 * action's refusals and the amount edges.
 *
 * Plan deviation: the bill form offers the order by its number (the server's `PO-…`), so "For order PO-VA-01" is
 * the number of the order the test made. Every order a form here bills is approved and accepted, so CF-PTL-03's
 * fix (only accepted orders are offered) cannot break the setup.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await workerTenant();
});

interface Ready {
  readonly va: Side;
  readonly order: { id: string; number: string };
  readonly page: Page;
  readonly form: Locator;
}

async function ready(asUser: (c: string, app: 'vendor-portal') => Promise<Page>, testId: string, lines?: Parameters<typeof accepted>[1]): Promise<Ready> {
  const va = await vendorSide(testId);
  const order = await accepted(va, lines);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/bills');
  return { va, order, page, form: await billFormReady(page) };
}

test('T-VP-046 · Send a bill against an accepted, approved order', async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  const earlier = await sentBill(va, order.id, 'PDE/RA/2026-27/00', '5900000');
  await page.reload();
  await expect(sub(page)).toHaveText('1 submitted');
  const narrative = 'Electrical first fix, level 2 — conduiting and DB dressing';
  await fillBill(await billFormReady(page), {
    order: order.number,
    number: 'PDE/RA/2026-27/01',
    amount: '1,18,000.50',
    from: '2026-09-01',
    to: '2026-09-30',
    narrative,
  });
  await sendBillClick(page, form);
  // the sentence lives in the form's own state: asserted straight after the answer
  await expect(formConfirmation(form)).toHaveText('PDE/RA/2026-27/01 submitted.');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(sub(page), pass).toHaveText('2 submitted');
    const first = cards(page).first();
    await expect(first.locator('.top b'), pass).toHaveText('PDE/RA/2026-27/01');
    await expect(first.locator('.top small'), pass).toHaveText('2026-09-01 to 2026-09-30');
    await expect(pill(first), pass).toHaveText('Sent');
    await expect(first.locator('.amt .num'), pass).toHaveText('₹1,18,000.50');
    await expect(first.locator('p').last(), pass).toHaveText(narrative);
  }
  const rows = (await billsOf(va.tenant, va.vendor.id)).filter((b) => b.id !== earlier.id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    billNumber: 'PDE/RA/2026-27/01',
    amountClaimed: '11800050',
    periodFrom: '2026-09-01',
    periodTo: '2026-09-30',
    narrative,
    state: 'submitted',
    vendorId: va.vendor.id,
    purchaseOrderId: order.id,
    submittedBy: va.principalId,
  });
  await expectNotThrottled(page);
});

test('T-VP-047 · Send a bill with no period', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/02', amount: '59000' });
  await sendBillClick(page, form);
  await expect(formConfirmation(form)).toHaveText('PDE/RA/02 submitted.');
  const [bill] = await billsOf(va.tenant, va.vendor.id);
  expect(bill).toMatchObject({ billNumber: 'PDE/RA/02', amountClaimed: '5900000', periodFrom: null, periodTo: null });
  // the card's small line is the day of submission: planted at 20:00 UTC, which is 01:30 IST the next day,
  // so the India day and the UTC day differ on every run, whatever time it starts
  const utcDay = isoDate(-2, todayIST());
  const indiaDay = isoDate(-1, todayIST());
  await sqlSubmittedAt(va.tenant, bill?.id ?? '', `${utcDay}T20:00:00Z`);
  await page.reload();
  const small = (await card(page, 'PDE/RA/02').locator('.top small').innerText()).trim();
  await expectNotThrottled(page);
  await bug('CF-RG-73', {
    symptom: async () => expect(small).toBe(utcDay),
    fixed: async () => expect(small).toBe(indiaDay),
  });
});

test('T-VP-048 · E1: required fields left empty are stopped by the browser', async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  const posts = countPosts(page);
  const stopped = async (control: Locator): Promise<void> => {
    await form.getByRole('button', { name: 'Send bill', exact: true }).click();
    expect(await control.evaluate((el) => (el as HTMLInputElement).matches(':invalid'))).toBe(true);
    await expect(page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/bills', { timeout: 1_500 })).rejects.toThrow();
  };
  await stopped(form.getByLabel('For order', { exact: true }));
  await fillBill(form, { order: order.number });
  await stopped(form.getByLabel('Your bill number', { exact: true }));
  await fillBill(form, { number: 'PDE/RA/48' });
  await stopped(form.getByLabel('Amount', { exact: true }));
  expect(posts.count()).toBe(0);
  expect(await billsOf(va.tenant, va.vendor.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-VP-049 · E1: the action\'s own refusal for a blank bill number', async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: '   ', amount: '1000' });
  await sendBillClick(page, form);
  const refusal = formRefusal(form);
  await expect(refusal.locator('.t')).toHaveText('Choose an order and give the bill a number.');
  await expect(refusal).toContainText('Nothing was saved.');
  expect(await billsOf(va.tenant, va.vendor.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-VP-050 · E2: an amount written the Indian way with `/-` is refused, and the message does not say what is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/03', amount: '1,18,000/-' });
  await sendBillClick(page, form);
  const refusal = formRefusal(form);
  const confirmation = formConfirmation(form);
  await expect(refusal.or(confirmation)).toBeVisible();
  const refused = await refusal.count();
  const title = refused === 1 ? (await refusal.locator('.t').innerText()).trim() : '';
  const rows = await billsOf(va.tenant, va.vendor.id);
  await expectNotThrottled(page);
  await bug('D-04', {
    symptom: async () => {
      expect(title).toBe('Claim: "1,18,000/-" is not a number');
      await expect(refusal).toContainText('Nothing was saved.');
      expect(rows).toEqual([]);
    },
    fixed: async () => {
      // accepted as ₹1,18,000.00, or refused with an example of the accepted form
      if (refused === 0) {
        expect(rows.map((r) => r.amountClaimed)).toEqual(['11800000']);
      } else {
        // an example of the accepted form, whatever its figures
        expect(title).toMatch(/for example \d/);
        expect(rows).toEqual([]);
      }
    },
  });
});

test('T-VP-051 · E2: a decimal comma multiplies the claim', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/04', amount: '1180,50' });
  await sendBillClick(page, form);
  const refusal = formRefusal(form);
  await expect(refusal.or(formConfirmation(form))).toBeVisible();
  const refused = await refusal.count();
  const rows = await billsOf(va.tenant, va.vendor.id);
  await expectNotThrottled(page);
  await bug('D-01', {
    symptom: async () => {
      await expect(formConfirmation(form)).toHaveText('PDE/RA/04 submitted.');
      await expect(card(page, 'PDE/RA/04').locator('.amt .num')).toHaveText('₹1,18,050.00');
      expect(rows.map((r) => r.amountClaimed)).toEqual(['11805000']);
    },
    fixed: async () => {
      // refused with the instruction, or read as the ₹1,180.50 that was meant; never ₹1,18,050.00
      if (refused === 1) {
        await expect(refusal).toContainText('use a point for decimals');
        expect(rows).toEqual([]);
      } else {
        expect(rows.map((r) => r.amountClaimed)).toEqual(['118050']);
      }
    },
  });
});

test('T-VP-052 · E2: an amount with three decimals', async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/52', amount: '1000.505' });
  await sendBillClick(page, form);
  const refusal = formRefusal(form);
  await expect(refusal.locator('.t')).toHaveText('Claim: "1000.505" has more precision than this field holds (2 decimal places)');
  await expect(refusal).toContainText('Nothing was saved.');
  expect(await billsOf(va.tenant, va.vendor.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-VP-053 · E3: a zero claim', async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/53', amount: '0' });
  await sendBillClick(page, form);
  await expect(formRefusal(form).locator('.t')).toHaveText('A claim must be a positive amount.');
  expect(await billsOf(va.tenant, va.vendor.id)).toEqual([]);
  // the API alone also refuses: a raw body, because the contract client would refuse it before sending
  const res = await sendBillApi(asApi(va.email), billBody(order.id, 'PDE/RA/53', '0'));
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'a claim must be a positive amount of paise' });
  expect(await billsOf(va.tenant, va.vendor.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-VP-054 · E3: a negative claim', async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/54', amount: '-5000' });
  await sendBillClick(page, form);
  await expect(formRefusal(form).locator('.t')).toHaveText('A claim must be a positive amount.');
  expect(await billsOf(va.tenant, va.vendor.id)).toEqual([]);
  await expectNotThrottled(page);
});

test('T-VP-055 · E3: a large valid claim is stored exactly', async ({ asUser, testId }) => {
  // an order worth it: a vendor cannot bill more than its order comes to (RPT-F-6)
  const { va, order, page, form } = await ready(asUser, testId, [{ ...ONE_LINE[0]!, quantityWhole: 1, quantityMillionths: 0, unitRate: '999999999999', gstRate: 0 }]);
  await fillBill(form, { order: order.number, number: 'PDE/RA/55', amount: '9,99,99,99,999.99' });
  await sendBillClick(page, form);
  await expect(formConfirmation(form)).toHaveText('PDE/RA/55 submitted.');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(card(page, 'PDE/RA/55').locator('.amt .num'), pass).toHaveText('₹9,99,99,99,999.99');
  }
  expect((await billsOf(va.tenant, va.vendor.id)).map((b) => b.amountClaimed)).toEqual(['999999999999']);
  await expectNotThrottled(page);
});

test('T-VP-056 · E3: a claim beyond the column\'s range is refused readably', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  await fillBill(form, { order: order.number, number: 'PDE/RA/56', amount: '999999999999999999' });
  await sendBillClick(page, form);
  await expect(formRefusal(form).or(page.getByRole('heading', { level: 1, name: /couldn.t load/i })).first()).toBeVisible();
  const crashed = await page.getByRole('heading', { level: 1, name: /couldn.t load/i }).count();
  const shown = crashed === 1 ? '' : (await formRefusal(form).innerText()).replace(/\s+/g, ' ');
  const rows = await billsOf(va.tenant, va.vendor.id);
  await expectNotThrottled(page);
  await bug('CF-RG-28', {
    symptom: async () => {
      expect(crashed).toBe(0);
      expect(shown).toContain('Something went wrong on our side. (INTERNAL');
      expect(rows).toEqual([]);
    },
    fixed: async () => {
      expect(crashed).toBe(0);
      expect(shown).toMatch(/amount/i);
      expect(rows).toEqual([]);
    },
  });
});

test('T-VP-057 · E3: a 64-character bill number is stored exactly', async ({ asUser, testId }) => {
  const { va, order, page, form } = await ready(asUser, testId);
  const number = 'PDE/RA/2026-27/'.padEnd(64, '0');
  expect(number).toHaveLength(64);
  await fillBill(form, { order: order.number, number, amount: '1000' });
  await sendBillClick(page, form);
  await expect(formConfirmation(form)).toHaveText(`${number} submitted.`);
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(cards(page).first().locator('.top b'), pass).toHaveText(number);
  }
  const [bill] = await billsOf(va.tenant, va.vendor.id);
  expect(bill?.billNumber).toBe(number);
  expect(bill?.billNumber.length).toBe(64);
  expect((await billById(va.tenant, bill?.id ?? '')).billNumber).toBe(number);
  await expectNotThrottled(page);
});
