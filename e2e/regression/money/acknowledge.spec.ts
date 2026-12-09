import { test, expect } from '../support/fixtures';
import {
  bug,
  isOpen,
} from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { rerouteActionsToDead } from '../support/dead-api';
import { isoDate, todayIST } from '../support/ids';
import { db } from '../support/db';
import { api } from '../support/api';
import { expectReturnRefusedBeforeReturning, expectReturnRefusedNotWaiting, expectReturnedWithReason } from '../vendor-portal/_helpers';
import {
  PROVISION,
  ownWorld,
  as,
  userOf,
  refusedInput,
  fxBill,
  billRow,
  billUrl,
  open,
  pane,
  refusalOf,
  acknowledgeBill,
  vendorLoginFor,
  expectNoCrash,
  waitAnswered,
  openAckPane,
  fillAck,
  ackButton,
  paymentOfBill,
  payOk,
  submitBill,
  makeOrder,
  makeVendor,
  listTable,
  RS,
  principalId,
} from './_helpers';

/**
 * T-MNY-035 to -049 and -050: acknowledging a bill (the pane's Acknowledge form).
 *
 * Own tenant per worker. A bill is opened with its own number in the search, so
 * it is on page 1 whatever else the tenant holds.
 */

const world = ownWorld('ack');

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const T = todayIST();
const DUE = isoDate(15);
const submitted = { kind: 'C', taxable: RS(50_000), gst: RS(9_000), submittedOnly: true } as const;
const SPLIT_REFUSAL = 'The taxable value and the GST must add up to exactly what the vendor claimed.';

test('T-MNY-035 · Acknowledge a bill with its taxable value and GST', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const finance = userOf(w.tenant, 'finance');
  const before = await billRow(w, bill.id);
  const page = await asUser(finance);
  const p = await openAckPane(page, bill);
  await fillAck(p, '50000', '9000', DUE);
  await ackButton(p).click();
  await expect.poll(async () => (await billRow(w, bill.id)).state).toBe('acknowledged');
  await expectNotThrottled(page);
  // CF-RG-23: the sentence lives in the form's own state, and the form is replaced once the bill is acknowledged: by the Pay form,
  // or since J-12 by what its payment waits for
  const sentence = page.locator('main').getByText(`${bill.billNumber} is payable on ${DUE}.`, { exact: true });
  await bug('CF-RG-23', {
    symptom: async () => {
      await expect(pane(page).getByText('Waiting for approval at Pending Procurement', { exact: true })).toHaveCount(1);
      await expect(pane(page).getByRole('button', { name: 'Pay this bill' })).toHaveCount(0);
      await expect(sentence).toHaveCount(0);
    },
    fixed: async () => {
      await expect(sentence).toHaveCount(1);
    },
  });
  const row = await billRow(w, bill.id);
  expect([row.state, row.taxable, row.gst, row.dueOn]).toEqual(['acknowledged', '5000000', '900000', DUE]);
  expect(row.acknowledgedBy).toBe(await principalId(w, finance));
  expect(row.version).toBe(before.version + 1);
  await page.reload();
  // what it waits for before it can be paid, since J-12; Pay is drawn once that is through (T-MNY-072)
  await expect(pane(page).getByText('Waiting for approval at Pending Procurement', { exact: true })).toHaveCount(1);
});

test('T-MNY-036 · After acknowledging under To acknowledge, the outcome stays visible', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openAckPane(page, bill, 'to_acknowledge');
  await fillAck(p, '50000', '9000', DUE);
  await ackButton(p).click();
  await expect.poll(async () => (await billRow(w, bill.id)).state).toBe('acknowledged');
  await expectNotThrottled(page);
  await bug('CF-MNY-08', {
    symptom: async () => {
      await expect(pane(page)).toHaveCount(0);
      await expect(page.getByText(`${bill.billNumber} is payable on`)).toHaveCount(0);
    },
    fixed: async () => {
      // CF-MNY-08: the pane stays open on the acknowledged bill (read by its id, whatever the view now lists), in the state it has
      // now (Due: the due day is ahead), and the answer of the form the redraw removed is kept at the top of the page
      await expect(pane(page)).toBeVisible();
      await expect(pane(page).locator('h2.pane-t')).toContainText(bill.billNumber);
      await expect(pane(page).locator('h2.pane-t .pill')).toHaveText('Due');
      await expect(page.locator('main').getByText(`${bill.billNumber} is payable on ${DUE}.`, { exact: true })).toHaveCount(1);
      // what the product draws: Pay is drawn only once the payment's approval chain is through (J-12), which this test never settles,
      // so the pane says what it waits for, as T-MNY-035 reads it after its reload
      await expect(pane(page).getByText('Waiting for approval at Pending Procurement', { exact: true })).toHaveCount(1);
      await expect(pane(page).getByRole('button', { name: 'Pay this bill' })).toHaveCount(0);
      // after a reload the pane is still open on the bill, with its pill; the answer kept at the top was the page's memory, not stored
      await page.reload();
      await expect(pane(page)).toBeVisible();
      await expect(pane(page).locator('h2.pane-t')).toContainText(bill.billNumber);
      await expect(pane(page).locator('h2.pane-t .pill')).toHaveText('Due');
      await expect(page.locator('main').getByText(`${bill.billNumber} is payable on ${DUE}.`, { exact: true })).toHaveCount(0);
    },
  });
});

test('T-MNY-037 · Acknowledge E1: an empty Taxable value is refused', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const before = await billRow(w, bill.id);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openAckPane(page, bill);
  await p.locator('input[name="taxableAmount"]').evaluate((el) => el.removeAttribute('required'));
  await fillAck(p, '', '9000', DUE);
  await ackButton(p).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText('Taxable value: nothing was entered');
  expect(await billRow(w, bill.id)).toEqual(before);
});

test('T-MNY-038 · Acknowledge E1: an empty Due on is refused', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const before = await billRow(w, bill.id);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openAckPane(page, bill);
  await p.locator('input[name="dueOn"]').evaluate((el) => el.removeAttribute('required'));
  await fillAck(p, '50000', '9000', '');
  await ackButton(p).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText('A due date is required.');
  expect(await billRow(w, bill.id)).toEqual(before);
});

test('T-MNY-039 · Acknowledge E2: `50,000/-` is read, or the refusal says what is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const before = await billRow(w, bill.id);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openAckPane(page, bill);
  await fillAck(p, '50,000/-', '9,000/-', DUE);
  await ackButton(p).click();
  await expectNotThrottled(page);
  await bug('D-04', {
    symptom: async () => {
      await expect(refusalOf(p)).toContainText('Taxable value: "50,000/-" is not a number');
      await expect(refusalOf(p)).not.toContainText('for example');
      expect(await billRow(w, bill.id)).toEqual(before);
    },
    fixed: async () => {
      // no confirmation is drawn while CF-RG-23 is open, so wait on the bill's row or the refusal
      await expect.poll(async () => (await billRow(w, bill.id)).state === 'acknowledged' || (await refusalOf(p).count()) > 0).toBe(true);
      const now = await billRow(w, bill.id);
      if (now.state === 'acknowledged') expect([now.taxable, now.gst]).toEqual(['5000000', '900000']);
      else {
        expect(now).toEqual(before);
        await expect(refusalOf(p)).toContainText('for example 50000 or 50,000.00');
      }
    },
  });
});

test('T-MNY-040 · Acknowledge E2: a decimal comma is refused as one', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const before = await billRow(w, bill.id);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openAckPane(page, bill);
  await fillAck(p, '50000,00', '9000,00', DUE);
  await ackButton(p).click();
  await expectNotThrottled(page);
  await bug('D-01', {
    symptom: async () => {
      await expect(refusalOf(p)).toContainText(SPLIT_REFUSAL);
      expect(await billRow(w, bill.id)).toEqual(before);
    },
    fixed: async () => {
      // no confirmation is drawn while CF-RG-23 is open, so wait on the bill's row or the refusal
      await expect.poll(async () => (await billRow(w, bill.id)).state === 'acknowledged' || (await refusalOf(p).count()) > 0).toBe(true);
      const now = await billRow(w, bill.id);
      if (now.state === 'acknowledged') expect([now.taxable, now.gst]).toEqual(['5000000', '900000']);
      else {
        expect(now).toEqual(before);
        await expect(refusalOf(p)).toContainText('use a point for decimals');
        await expect(refusalOf(p)).not.toContainText(SPLIT_REFUSAL);
      }
    },
  });
});

test('T-MNY-041 · Acknowledge E3: a split that does not add up to the claim is refused', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const before = await billRow(w, bill.id);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openAckPane(page, bill);
  await fillAck(p, '50000', '8999.99', DUE);
  await ackButton(p).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText(SPLIT_REFUSAL);
  expect(await billRow(w, bill.id)).toEqual(before);
});

test('T-MNY-042 · Acknowledge E3: a zero taxable value zeroes the vendor\'s TDS', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openAckPane(page, bill);
  await fillAck(p, '0', '59000', DUE);
  await ackButton(p).click();
  await expectNotThrottled(page);
  await bug('RPT-F-7', {
    symptom: async () => {
      await expect.poll(async () => (await billRow(w, bill.id)).state).toBe('acknowledged');
      const row = await billRow(w, bill.id);
      expect([row.taxable, row.gst]).toEqual(['0', '5900000']);
      await payOk(w, bill.id, T);
      const paid = await paymentOfBill(w, bill.id);
      expect([paid?.tds, paid?.reason]).toEqual(['0', 'below_threshold']);
    },
    fixed: async () => {
      await expect(refusalOf(p)).toContainText('That GST is more than this order’s rates allow on that taxable value.');
      expect((await billRow(w, bill.id)).state).toBe('submitted');
      // and after a reload it is still waiting, with Acknowledge to press
      await page.reload();
      await expect(ackButton(await openAckPane(page, bill))).toBeVisible();
      expect((await billRow(w, bill.id)).state).toBe('submitted');
    },
  });
});

test('T-MNY-043 · Acknowledge E3: a negative amount is refused with a message', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const before = await billRow(w, bill.id);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openAckPane(page, bill);
  await fillAck(p, '-100', '59100', DUE);
  await ackButton(p).click();
  await expectNotThrottled(page);
  await waitAnswered(page, p);
  await refusedInput(page, p, 'Taxable value', async () => {
    await expect(p.locator('input[name="taxableAmount"]')).toHaveValue('-100');
    await expect(p.locator('input[name="gstAmount"]')).toHaveValue('59100');
  });
  expect(await billRow(w, bill.id)).toEqual(before);
});

test('T-MNY-044 · Acknowledge E4: roles without a payments permission cannot acknowledge', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  for (const role of ['proc', 'sales', 'zero'] as const) {
    const bill = await fxBill(w, `${testId}${role}`, submitted);
    const before = await billRow(w, bill.id);
    const page = await asUser(userOf(w.tenant, role));
    await open(page, billUrl(bill));
    await expectNotThrottled(page);
    const res = await as(w, role).post(`/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: RS(50_000), gstAmount: RS(9_000), dueOn: DUE });
    const button = pane(page).getByRole('button', { name: 'Acknowledge the bill' });
    // N-01: sales and zero reach the screen while it is open; proc always does (it holds the payments module)
    const gated = role !== 'proc';
    if (gated) {
      await bug('N-01', {
        symptom: async () => {
          await expect(pane(page), role).toBeVisible();
        },
        fixed: async () => {
          await expect(pane(page), role).toHaveCount(0);
        },
      });
    }
    const reachable = !gated || isOpen('N-01');
    // The route had no permission check: RPT-F-7's permission half, closed by RPT-B-1's grant (`approve_payment`,
    // `route-grants.ts`), the button drawn only for holders. Its split half is T-MNY-042 and T-SEC-493.
    await bug('RPT-B-1', {
      symptom: async () => {
        await expect(button, role).toHaveCount(reachable ? 1 : 0);
        expect(res.status, role).toBe(reachable ? 200 : 403);
        expect((await billRow(w, bill.id)).state, role).toBe(reachable ? 'acknowledged' : 'submitted');
      },
      fixed: async () => {
        await expect(button, role).toHaveCount(0);
        expect(res.status, role).toBe(403);
        expect(await billRow(w, bill.id), role).toEqual(before);
      },
    });
  }
});

test('T-MNY-045 · Acknowledge E5: API unreachable', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const before = await billRow(w, bill.id);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openAckPane(page, bill);
  await rerouteActionsToDead(page, 'web');
  await fillAck(p, '50000', '9000', DUE);
  await ackButton(p).click();
  await expect(refusalOf(p)).toContainText('The API is not reachable. Nothing was saved.');
  await expectNoCrash(page);
  expect(await billRow(w, bill.id)).toEqual(before);
});

test('T-MNY-046 · Acknowledge E6: a stale second acknowledgement is refused', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const a = await asUser(userOf(w.tenant, 'finance'));
  const b = await asUser(userOf(w.tenant, 'finance'));
  const pa = await openAckPane(a, bill);
  const pb = await openAckPane(b, bill);
  await fillAck(pa, '50000', '9000', DUE);
  await ackButton(pa).click();
  await expect.poll(async () => (await billRow(w, bill.id)).state).toBe('acknowledged');
  await fillAck(pb, '40000', '19000', isoDate(30));
  await ackButton(pb).click();
  await expectNotThrottled(b);
  await expect(refusalOf(pb)).toContainText('This bill is not waiting to be acknowledged.');
  const row = await billRow(w, bill.id);
  expect([row.taxable, row.gst, row.dueOn]).toEqual(['5000000', '900000', DUE]);
});

test('T-MNY-047 · Acknowledge E7: a double click acknowledges once', async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const before = await billRow(w, bill.id);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openAckPane(page, bill);
  await fillAck(p, '50000', '9000', DUE);
  await ackButton(p).dblclick();
  await expect.poll(async () => (await billRow(w, bill.id)).state).toBe('acknowledged');
  await expectNotThrottled(page);
  // no refusal beside the form: the second click did not send a second, refused, acknowledgement
  await expect(refusalOf(page.locator('main'))).toHaveCount(0);
  expect((await billRow(w, bill.id)).version).toBe(before.version + 1);
  // the one success message is drawn only once CF-RG-23 is fixed
  const sentence = page.locator('main').getByText(`${bill.billNumber} is payable on ${DUE}.`, { exact: true });
  await bug('CF-RG-23', {
    symptom: async () => {
      await expect(sentence).toHaveCount(0);
    },
    fixed: async () => {
      await expect(sentence).toHaveCount(1);
    },
  });
  await page.reload();
  await expect(refusalOf(page.locator('main'))).toHaveCount(0);
  expect((await billRow(w, bill.id)).version).toBe(before.version + 1);
});

test('T-MNY-048 · Acknowledge E8: a refusal keeps what was typed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openAckPane(page, bill);
  await fillAck(p, '50000', '8999.99', DUE);
  await ackButton(p).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText(SPLIT_REFUSAL);
  await bug('CF-PO-12', {
    symptom: async () => {
      await expect(p.locator('input[name="taxableAmount"]')).toHaveValue('');
      await expect(p.locator('input[name="gstAmount"]')).toHaveValue('');
      await expect(p.locator('input[name="dueOn"]')).toHaveValue('');
    },
    fixed: async () => {
      await expect(p.locator('input[name="taxableAmount"]')).toHaveValue('50000');
      await expect(p.locator('input[name="gstAmount"]')).toHaveValue('8999.99');
      await expect(p.locator('input[name="dueOn"]')).toHaveValue(DUE);
    },
  });
});

test('T-MNY-049 · A wrong bill can be returned to the vendor with a reason', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const bill = await fxBill(w, testId, submitted);
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, billUrl(bill));
  await expect(pane(page)).toBeVisible();
  await expectNotThrottled(page);
  const returnAction = pane(page).getByRole('button', { name: /Return to vendor/i });
  await bug('J-07', {
    symptom: async () => {
      await expect(returnAction).toHaveCount(0);
      expect((await billRow(w, bill.id)).state).toBe('submitted');
    },
    fixed: async () => {
      const reason = 'Wrong GST split on the invoice';
      // refused first: no reason, and a login without `approve_payment`; nothing is returned
      await expectReturnRefusedBeforeReturning(as(w, 'finance'), as(w, 'zero'), bill.id);
      await expect(returnAction).toHaveCount(1);
      await pane(page).getByLabel(/reason/i).fill(reason);
      await returnAction.click();
      await expect.poll(async () => (await billRow(w, bill.id)).state).toBe('returned');
      // the reason is stored, and the vendor reads it on their Bills page
      const vendorPage = await asUser(await vendorLoginFor(w, bill.vendor), 'vendor-portal');
      await expectReturnedWithReason(vendorPage, bill.id, bill.billNumber, reason);
      // a bill that is not waiting any more is refused a return
      await expectReturnRefusedNotWaiting(as(w, 'finance'), bill.id);
      // and from a pane left open on a bill another login acknowledged meanwhile, the refusal is shown in the pane and nothing is returned
      const late = await fxBill(w, testId, submitted);
      await open(page, billUrl(late));
      await expect(pane(page)).toBeVisible();
      await pane(page).getByLabel(/reason/i).fill('Sent back too late');
      await acknowledgeBill(w, late, submitted.taxable, submitted.gst, DUE);
      await pane(page).getByRole('button', { name: /Return to vendor/i }).click();
      await expectNotThrottled(page);
      await expect(refusalOf(pane(page))).toContainText('This bill is not waiting to be acknowledged.');
      expect((await billRow(w, late.id)).state).toBe('acknowledged');
      expect(await db.value(`SELECT return_reason FROM procurement.vendor_bills WHERE id = $1`, [late.id])).toBeNull();
    },
  });
});

test('T-MNY-050 · The same bill number in another letter case is refused as a duplicate', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const vendor = await makeVendor(w, 'C', testId);
  const order = await makeOrder(w, vendor);
  const upper = `KB/INV/${testId}/045`;
  await submitBill(w, vendor, order, { billNumber: upper, claimedPaise: RS(118_000) });
  const lower = upper.toLowerCase();
  const second = await api(w.login?.email ?? '').post<{ id?: string; message?: string }>('/api/v1/portal/vendor/bills', {
    purchaseOrderId: order.id,
    billNumber: lower,
    amountClaimed: RS(118_000),
    narrative: 'Running bill',
  });
  const count = Number(await db.value(`SELECT count(*)::int FROM procurement.vendor_bills WHERE tenant_id = $1 AND vendor_id = $2 AND lower(bill_number) = $3`, [w.tenant.id, vendor.id, lower]));
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, `/money/bills?view=all&q=${encodeURIComponent(`${testId}/045`)}`);
  await expectNotThrottled(page);
  await bug('D-03', {
    symptom: async () => {
      expect(second.status).toBe(201);
      expect(count).toBe(2);
      await expect(listTable(page).locator('tbody tr')).toHaveCount(2);
    },
    fixed: async () => {
      expect(second.status).toBe(409);
      expect(second.body.message).toContain(`you have already submitted bill ${upper}`);
      expect(count).toBe(1);
      await expect(listTable(page).locator('tbody tr')).toHaveCount(1);
    },
  });
});
