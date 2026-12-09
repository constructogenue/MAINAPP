import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';

import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { gstin, isoDate, todayIST } from '../support/ids';
import { portalLogin } from '../support/tenants';
import {
  PROVISION,
  WIDE,
  ownWorld,
  as,
  userOf,
  formDrawnForRole,
  reachesModule,
  listCard,
  open,
  pane,
  fact,
  inr,
  listTable,
  statOf,
  oweCard,
  refusalOf,
  confirmationOf,
  stripRequired,
  raiseInvoiceApi,
  receiptApi,
  invoiceById,
  receiptRows,
  nextNumber,
  openInvoice,
  receiptForm,
  fillReceipt,
  receiptButton,
  cancelButton,
  extraProject,
  ready,
  invoiceUrl,
  type InvoiceRef,
  type World,
  bucketOf,
  principalId,
  freshWorld,
} from './_helpers';

/**
 * T-MNY-141 to -158, -170 to -172 and -151: an invoice's pane (receipts and
 * cancellation, `money/client-billing/list.tsx`, `forms.tsx`) and the receivables
 * ageing.
 *
 * Own tenant per worker. W6 is the plan's worked invoice: taxable 10,00,050
 * paise, total 11,80,100 (₹11,801.00), raised through the API as finance.
 * Provisional until the CA sign-off (ADR-0014).
 */

const world = ownWorld('billing');

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await world();
});

const T = todayIST();
const W6_TOTAL = '1180100';

interface Item {
  readonly id: string;
  readonly number: string;
  readonly received: string;
  readonly balance: string;
  readonly state: string;
}

async function itemOf(w: World, invoice: InvoiceRef): Promise<Item> {
  const res = expectStatus(await as(w, 'finance').get<{ items: Item[] }>(`/api/v1/money/client-invoices?q=${encodeURIComponent(invoice.number)}`), 200, 'the invoice');
  const found = res.items.find((i) => i.id === invoice.id);
  if (found === undefined) throw new Error(`invoice ${invoice.number} is not in the list`);
  return found;
}

const w6 = (w: World, over: Partial<Parameters<typeof raiseInvoiceApi>[1]> = {}) => raiseInvoiceApi(w, { taxable: '1000050', ...over });

test('T-MNY-141 · Record a receipt against an invoice', async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await receiptForm(page, invoice);
  await fillReceipt(p, '5,000', T, 'UTR HDFC0004455667');
  await receiptButton(p).click();
  await expectNotThrottled(page);
  await expect(confirmationOf(p)).toHaveText(`Recorded against ${invoice.number}.`);
  const check = async (): Promise<void> => {
    await expect(fact(pane(page), 'Received')).toHaveText('₹5,000.00');
    await expect(fact(pane(page), 'Due')).toContainText('₹6,801.00');
    await expect(listTable(page).locator('tbody tr', { hasText: invoice.number }).locator('.pill')).toHaveText('Due');
  };
  await check();
  await page.reload();
  await check();
  expect(await receiptRows(w, invoice.id)).toEqual([{ amount: '500000', receivedOn: T, reference: 'UTR HDFC0004455667' }]);
  expect((await itemOf(w, invoice)).balance).toBe('680100');
});

test('T-MNY-142 · Flow: invoice → receipt in full → ageing clears', async ({ asUser }, testInfo) => {
  // a tenant of its own: "Next expected" is the tenant's earliest unpaid invoice, so it must be this one
  const w = await freshWorld(testInfo, 'ar142', ['admin', 'finance']);
  const invoice = await w6(w, { invoiceDate: isoDate(-45), expectedOn: isoDate(-40) });
  const finance = as(w, 'finance');
  const ageing = async () => expectStatus(await finance.get<{ total: string; openCount: number; buckets: { days31to60: { total: string } } }>('/api/v1/money/client-invoices/ageing'), 200, 'ageing');
  const before = await ageing();
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, '/money/client-billing');
  await expect(oweCard(page, 'Total receivables').locator('.owe-total .fig')).toHaveText(inr(before.total));
  await expect(statOf(page, 'Next expected')).toContainText(invoice.number);
  const p = await receiptForm(page, invoice);
  await fillReceipt(p, '11,801.00', T);
  await receiptButton(p).click();
  await expectNotThrottled(page);
  await expect(confirmationOf(p)).toHaveText(`Recorded against ${invoice.number}.`);
  await page.goto('/money/client-billing');
  const after = await ageing();
  expect(after.openCount).toBe(before.openCount - 1);
  expect(after.total).toBe(String(BigInt(before.total) - BigInt(W6_TOTAL)));
  expect(after.buckets.days31to60.total).toBe(String(BigInt(before.buckets.days31to60.total) - BigInt(W6_TOTAL)));
  await expect(oweCard(page, 'Total receivables').locator('.owe-total .fig')).toHaveText(inr(after.total));
  await expect(oweCard(page, 'Total receivables')).toContainText(inr(after.buckets.days31to60.total));
  await expect(statOf(page, 'Next expected')).not.toContainText(invoice.number);
  await expect(statOf(page, 'Next expected').locator('.v')).toHaveText('Nothing owed');
  await page.goto(invoiceUrl(invoice));
  await expect(listTable(page).locator('tbody tr', { hasText: invoice.number }).locator('.pill')).toHaveText('Paid');
  expect((await itemOf(w, invoice)).balance).toBe('0');
});

test('T-MNY-143 · Receipt E1: an empty amount', async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await receiptForm(page, invoice);
  await stripRequired(p.locator('input[name="amount"]'));
  await fillReceipt(p, '', T);
  await receiptButton(p).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText('Received: nothing was entered');
  expect(await receiptRows(w, invoice.id)).toEqual([]);
});

test('T-MNY-144 · Receipt E3: more than is due', async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await receiptForm(page, invoice);
  await fillReceipt(p, '11,801.01', T);
  await receiptButton(p).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText('That is more than is still due on this invoice.');
  expect(await receiptRows(w, invoice.id)).toEqual([]);
});

test('T-MNY-145 · Receipt E3: dated before the invoice', async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w, { invoiceDate: T });
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await receiptForm(page, invoice);
  await fillReceipt(p, '1000', isoDate(-1));
  await receiptButton(p).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText('A receipt cannot be dated before its invoice.');
  expect(await receiptRows(w, invoice.id)).toEqual([]);
});

test('T-MNY-146 · Receipt E4: roles without `approve_payment`', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  // both hold Client billing without `approve_payment` (sales no longer holds the module: N-06)
  for (const role of ['proc', 'site'] as const) {
    const res = await as(w, role).post(`/api/v1/money/client-invoices/${invoice.id}/receipts`, { receivedOn: T, amount: '100000', reference: '' });
    expect(res.status, role).toBe(403);
    expect(res.body, role).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot record receipts.' });
    expect(await receiptRows(w, invoice.id), role).toEqual([]);
    const page = await asUser(userOf(w.tenant, role));
    const p = await openInvoice(page, invoice);
    await expectNotThrottled(page);
    await formDrawnForRole(p.getByRole('button', { name: 'Record a receipt' }), role, { card: listCard(page), reaches: await reachesModule(w, role, 'client_billing') });
  }
});

test('T-MNY-147 · Receipt E6: two stale full receipts, only one lands', async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  const a = await asUser(userOf(w.tenant, 'finance'));
  const b = await asUser(userOf(w.tenant, 'finance'));
  const pa = await receiptForm(a, invoice);
  const pb = await receiptForm(b, invoice);
  await fillReceipt(pa, '11,801.00', T);
  await receiptButton(pa).click();
  await expect(confirmationOf(pa)).toHaveText(`Recorded against ${invoice.number}.`);
  await fillReceipt(pb, '11,801.00', T);
  await receiptButton(pb).click();
  await expectNotThrottled(b);
  await expect(refusalOf(pb)).toContainText('That is more than is still due on this invoice.');
  const rows = await receiptRows(w, invoice.id);
  expect(rows.map((r) => r.amount)).toEqual([W6_TOTAL]);
});

test('T-MNY-148 · Receipt E7: a double click records one receipt', async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await receiptForm(page, invoice);
  await fillReceipt(p, '5000', T);
  await receiptButton(p).dblclick();
  await expectNotThrottled(page);
  await expect(confirmationOf(p).or(refusalOf(p)).first()).toBeVisible();
  await expect(confirmationOf(p)).toHaveText(`Recorded against ${invoice.number}.`);
  expect((await receiptRows(w, invoice.id)).length).toBe(1);
});

test('T-MNY-149 · Receipt E8: a refusal keeps what was typed', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await receiptForm(page, invoice);
  await fillReceipt(p, '20000', T, 'UTR HDFC0004455667');
  await receiptButton(p).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText('That is more than is still due on this invoice.');
  await bug('CF-PO-12', {
    symptom: async () => {
      await expect(p.locator('input[name="amount"]')).toHaveValue('');
      await expect(p.locator('input[name="receivedOn"]')).toHaveValue('');
      await expect(p.locator('input[name="reference"]')).toHaveValue('');
    },
    fixed: async () => {
      await expect(p.locator('input[name="amount"]')).toHaveValue('20000');
      await expect(p.locator('input[name="receivedOn"]')).toHaveValue(T);
      await expect(p.locator('input[name="reference"]')).toHaveValue('UTR HDFC0004455667');
    },
  });
});

test('T-MNY-150 · Nothing due: no receipt form', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  await receiptApi(w, invoice.id, W6_TOTAL);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openInvoice(page, invoice);
  await expectNotThrottled(page);
  await expect(fact(p, 'Due')).toContainText('₹0.00');
  await bug('CF-MNY-14', {
    symptom: async () => {
      await expect(p.getByRole('button', { name: 'Record a receipt' })).toHaveCount(1);
    },
    fixed: async () => {
      await expect(p.getByRole('button', { name: 'Record a receipt' })).toHaveCount(0);
    },
  });
});

test('T-MNY-151 · A receipt can record the TDS the client deducted, and the invoice clears', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await world();
  const project = await extraProject(w, 'KOR-TDS', 'Hosur Road showroom', 'Nilgiri Tech Pvt Ltd');
  const invoice = await raiseInvoiceApi(w, { taxable: '38500000', state: '36', projectId: project.id });
  expect(invoice.total).toBe('45430000');
  const client = await portalLogin(w.tenant, 'client', project.id, `Nilgiri ${testId}`);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await receiptForm(page, invoice);
  await expectNotThrottled(page);
  const tdsField = p.getByLabel(/Tax deducted by the client/i);
  await bug('J-11', {
    symptom: async () => {
      await expect(tdsField).toHaveCount(0);
      // ₹4,46,600 is all the form can record; ₹7,700 stays due for good
      await fillReceipt(p, '4,46,600', T);
      await receiptButton(p).click();
      await expect(confirmationOf(p)).toHaveText(`Recorded against ${invoice.number}.`);
      expect((await itemOf(w, invoice)).balance).toBe('770000');
      const portal = await asUser(client.email, 'client-portal');
      await portal.goto(`/projects/${project.id}/billing`);
      await expect(statOf(portal, 'Due').locator('.v')).toHaveText('₹7,700.00');
    },
    fixed: async () => {
      await expect(tdsField).toHaveCount(1);
      await fillReceipt(p, '4,46,600', T);
      await tdsField.fill('7,700');
      await receiptButton(p).click();
      await expect.poll(async () => (await itemOf(w, invoice)).balance).toBe('0');
      // what arrived stays what arrived; what the client held back is beside it
      expect(await db.many(`SELECT amount::text AS amount, tds_deducted::text AS tds FROM finance.client_receipts WHERE invoice_id = $1`, [invoice.id])).toEqual([{ amount: '44660000', tds: '770000' }]);
      await expect(listTable(page).locator('tbody tr', { hasText: invoice.number }).locator('.pill')).toHaveText('Paid');
      const portal = await asUser(client.email, 'client-portal');
      await portal.goto(`/projects/${project.id}/billing`);
      await expect(statOf(portal, 'Due').locator('.v')).toHaveText('₹0.00');

      // settled by the deduction alone: the pane says what was deducted, and it can no longer be cancelled, straight away and after a reload
      const held = await raiseInvoiceApi(w, { taxable: '38500000', state: '36', projectId: project.id });
      const q = await receiptForm(page, held);
      await expect(cancelButton(q)).toHaveCount(1);
      await fillReceipt(q, '0', T);
      await q.getByLabel(/Tax deducted by the client/i).fill('7,700');
      await receiptButton(q).click();
      await expect.poll(async () => (await itemOf(w, held)).balance).toBe(String(BigInt(held.total) - 770000n));
      const deducted = q.locator('dl.kv').getByText('Tax deducted by the client', { exact: true });
      await expect(deducted).toBeVisible();
      await expect(deducted.locator('+ dd')).toHaveText('₹7,700.00');
      await expect(cancelButton(q)).toHaveCount(0);
      await page.reload();
      await expect(deducted).toBeVisible();
      await expect(deducted.locator('+ dd')).toHaveText('₹7,700.00');
      await expect(cancelButton(q)).toHaveCount(0);
    },
  });
});

test('T-MNY-152 · Cancel an invoice; its number is kept', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const first = await w6(w);
  const second = await w6(w);
  const reason = `Raised twice for RA bill 1 — duplicate of ${first.number}`;
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, `/money/client-billing?q=${encodeURIComponent(second.number)}&invoice=${second.id}`);
  const p = pane(page);
  await ready(p, 'Cancel this invoice');
  await p.locator('input[name="reason"]').fill(reason);
  await cancelButton(p).click();
  await expect.poll(async () => (await invoiceById(w, second.id)).state).toBe('cancelled');
  await expectNotThrottled(page);
  // CF-RG-23: the sentence lives in the Cancel form's own state, and that form is gone once the invoice is cancelled
  const sentence = page.locator('main').getByText(`${second.number} is cancelled. Its number is not issued again.`, { exact: true });
  await bug('CF-RG-23', {
    symptom: async () => {
      await expect(p.getByRole('button', { name: 'Cancel this invoice' })).toHaveCount(0);
      await expect(sentence).toHaveCount(0);
    },
    fixed: async () => {
      await expect(sentence).toHaveCount(1);
    },
  });
  await expect(p.locator('.notice.bad', { hasText: 'Cancelled' })).toBeVisible();
  await expect(p).toContainText(reason);
  const row = await invoiceById(w, second.id);
  expect([row.state, row.cancelReason]).toEqual(['cancelled', reason]);
  expect(row.cancelledBy).toBe(await principalId(w, userOf(w.tenant, 'finance')));
  await page.reload();
  await expect(pane(page).locator('.notice.bad', { hasText: 'Cancelled' })).toBeVisible();
  await expect(listTable(page).locator('tbody tr', { hasText: second.number }).locator('.pill')).toHaveText('Cancelled');
  expect((await invoiceById(w, second.id)).state).toBe('cancelled');
  const expected = await nextNumber(w, 'tax_invoice');
  const third = await w6(w);
  expect(third.number).toBe(expected);
  expect(third.number).not.toBe(second.number);
});

test('T-MNY-153 · Cancel E1: an empty reason', async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openInvoice(page, invoice);
  await ready(p, 'Cancel this invoice');
  await stripRequired(p.locator('input[name="reason"]'));
  await cancelButton(p).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText('Say why it is cancelled.');
  expect((await invoiceById(w, invoice.id)).state).toBe('issued');
});

test('T-MNY-154 · Cancel E3: refused once anything is received', async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  // Cancel is not offered once anything is received (CF-MNY-14), so the refusal is met from a pane opened before the
  // receipt landed: the server, not the screen, is what refuses it
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openInvoice(page, invoice);
  await ready(p, 'Cancel this invoice');
  await receiptApi(w, invoice.id, '500000');
  await p.locator('input[name="reason"]').fill('Raised in error');
  await cancelButton(p).click();
  await expectNotThrottled(page);
  await expect(refusalOf(p)).toContainText('cannot be cancelled — that needs a credit note');
  expect((await invoiceById(w, invoice.id)).state).toBe('issued');
});

test('T-MNY-155 · After a receipt, no Cancel form', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  await receiptApi(w, invoice.id, '500000');
  const page = await asUser(userOf(w.tenant, 'finance'));
  const p = await openInvoice(page, invoice);
  await expectNotThrottled(page);
  await expect(fact(p, 'Received')).toHaveText('₹5,000.00');
  await bug('CF-MNY-14', {
    symptom: async () => {
      await expect(p.getByRole('button', { name: 'Cancel this invoice' })).toHaveCount(1);
    },
    fixed: async () => {
      await expect(p.getByRole('button', { name: 'Cancel this invoice' })).toHaveCount(0);
    },
  });
});

test('T-MNY-156 · Cancel E4: roles without `approve_payment`', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  // both hold Client billing without `approve_payment` (sales no longer holds the module: N-06)
  for (const role of ['proc', 'site'] as const) {
    const res = await as(w, role).post(`/api/v1/money/client-invoices/${invoice.id}/cancel`, { reason: 'Not mine to cancel' });
    expect(res.status, role).toBe(403);
    expect(res.body, role).toMatchObject({ code: 'FORBIDDEN', message: 'You cannot cancel invoices.' });
    expect((await invoiceById(w, invoice.id)).state, role).toBe('issued');
    const page = await asUser(userOf(w.tenant, role));
    const p = await openInvoice(page, invoice);
    await expectNotThrottled(page);
    await formDrawnForRole(p.getByRole('button', { name: 'Cancel this invoice' }), role, { card: listCard(page), reaches: await reachesModule(w, role, 'client_billing') });
  }
});

test('T-MNY-157 · Cancel E6: a stale second cancel', async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  const a = await asUser(userOf(w.tenant, 'finance'));
  const b = await asUser(userOf(w.tenant, 'finance'));
  const pa = await openInvoice(a, invoice);
  const pb = await openInvoice(b, invoice);
  await ready(pa, 'Cancel this invoice');
  await ready(pb, 'Cancel this invoice');
  await pa.locator('input[name="reason"]').fill('First reason');
  await cancelButton(pa).click();
  await expect.poll(async () => (await invoiceById(w, invoice.id)).state).toBe('cancelled');
  await pb.locator('input[name="reason"]').fill('Second reason');
  await cancelButton(pb).click();
  await expectNotThrottled(b);
  await expect(refusalOf(pb)).toContainText('This invoice is already cancelled.');
  expect((await invoiceById(w, invoice.id)).cancelReason).toBe('First reason');
});

test('T-MNY-158 · Cancel under the Issued filter keeps the outcome on screen', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  const page = await asUser(userOf(w.tenant, 'finance'));
  await open(page, `/money/client-billing?state=issued&q=${encodeURIComponent(invoice.number)}&invoice=${invoice.id}`);
  const p = pane(page);
  await ready(p, 'Cancel this invoice');
  await p.locator('input[name="reason"]').fill('Raised twice');
  await cancelButton(p).click();
  await expect.poll(async () => (await invoiceById(w, invoice.id)).state).toBe('cancelled');
  await expectNotThrottled(page);
  await bug('CF-MNY-08', {
    symptom: async () => {
      await expect(pane(page)).toHaveCount(0);
      await expect(page.getByText(`${invoice.number} is cancelled`)).toHaveCount(0);
    },
    fixed: async () => {
      // CF-MNY-08: the pane stays open on the cancelled invoice (read by its id, though State = Issued no longer lists it), and the
      // answer of the form the redraw removed is kept at the top of the page
      await expect(pane(page)).toBeVisible();
      await expect(pane(page).locator('h2.pane-t')).toContainText(`Tax invoice ${invoice.number}`);
      await expect(pane(page).locator('h2.pane-t .pill')).toHaveText('Cancelled');
      await expect(page.locator('main').getByText(`${invoice.number} is cancelled. Its number is not issued again.`, { exact: true })).toHaveCount(1);
      // after a reload the pane is still open on the invoice, with its pill; the answer kept at the top was the page's memory
      await page.reload();
      await expect(pane(page)).toBeVisible();
      await expect(pane(page).locator('h2.pane-t')).toContainText(`Tax invoice ${invoice.number}`);
      await expect(pane(page).locator('h2.pane-t .pill')).toHaveText('Cancelled');
      await expect(page.locator('main').getByText(`${invoice.number} is cancelled. Its number is not issued again.`, { exact: true })).toHaveCount(0);
    },
  });
});

test('T-MNY-170 · Client billing: the invoice pane shows every fact', async ({ asUser, testId }) => {
  const w = await world();
  const clientGstin = gstin(`client:${testId}`, '27');
  const invoice = await w6(w, { clientGstin, certifiedOn: isoDate(-2), description: 'RA bill 1 — false ceiling and partitions' });
  const item = expectStatus(await as(w, 'finance').get<{ items: Array<Record<string, string | number | null>> }>(`/api/v1/money/client-invoices?q=${encodeURIComponent(invoice.number)}`), 200, 'the item').items[0];
  if (item === undefined) throw new Error('the invoice is not in the list');
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, `/money/client-billing?q=${encodeURIComponent(invoice.number)}`);
  await listTable(page).locator('tbody tr', { hasText: invoice.number }).locator('td').nth(2).click();
  const p = pane(page);
  await expectNotThrottled(page);
  await expect(fact(p, 'Billed to')).toHaveText(`Nilgiri Tech Pvt Ltd · ${clientGstin}`);
  await expect(fact(p, 'For')).toHaveText('RA bill 1 — false ceiling and partitions');
  await expect(fact(p, 'Dated').locator('time')).toHaveAttribute('datetime', new RegExp(`^${T}`));
  await expect(fact(p, 'Certified').locator('time')).toHaveAttribute('datetime', new RegExp(`^${isoDate(-2)}`));
  await expect(fact(p, 'Place of supply')).toHaveText('27 · within the state');
  await expect(fact(p, 'Taxable value')).toHaveText(inr(String(item['taxable'])));
  await expect(fact(p, 'GST at 18%')).toContainText(`${inr(String(item['cgst']))} + ${inr(String(item['sgst']))}`);
  await expect(fact(p, 'Round off')).toHaveText(inr(String(item['roundOff'])));
  await expect(fact(p, 'Invoice total')).toHaveText(inr(String(item['total'])));
  await expect(fact(p, 'Received')).toHaveText(inr(String(item['received'])));
  await expect(fact(p, 'Due')).toContainText(`${inr(String(item['balance']))} · expected ${String(item['expectedOn'])}`);
  await expect(p.locator('.pane-h small a')).toHaveAttribute('href', `/projects/${w.project.id}`);
  await expect(p.getByRole('link', { name: 'Open the full page' })).toHaveAttribute('href', `/projects/${w.project.id}/client-billing?invoice=${invoice.id}`);
});

test('T-MNY-171 · Phone: tapping an invoice scrolls to its pane', { tag: ['@bug'] }, async ({ asUser }) => {
  const w = await world();
  const invoice = await w6(w);
  const page = await asUser(userOf(w.tenant, 'admin'));
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, `/money/client-billing?q=${encodeURIComponent(invoice.number)}`);
  await expectNotThrottled(page);
  await listTable(page).locator('tbody tr', { hasText: invoice.number }).click();
  await expect(page).toHaveURL(new RegExp(`[?&]invoice=${invoice.id}`));
  await expect(pane(page)).toBeVisible();
  await bug('N-20', {
    symptom: async () => {
      await expect.poll(async () => page.evaluate(() => window.scrollY)).toBe(0);
    },
    fixed: async () => {
      await expect(pane(page)).toBeInViewport();
    },
  });
});

test('T-MNY-172 · Receivables ageing buckets add up', async ({ asUser }) => {
  const w = await world();
  const specs = [
    { taxable: '1000050', expected: isoDate(5), dated: T },
    { taxable: '2000000', expected: isoDate(-10), dated: isoDate(-15) },
    { taxable: '3000000', expected: isoDate(-45), dated: isoDate(-50) },
    { taxable: '4000000', expected: isoDate(-75), dated: isoDate(-80) },
  ];
  const made = [];
  for (const s of specs) made.push(await raiseInvoiceApi(w, { taxable: s.taxable, invoiceDate: s.dated, expectedOn: s.expected }));
  const page = await asUser(userOf(w.tenant, 'finance'));
  await page.setViewportSize(WIDE);
  await open(page, '/money/client-billing');
  await expectNotThrottled(page);
  const api = expectStatus(
    await as(w, 'finance').get<{ total: string; buckets: Record<'current' | 'days1to30' | 'days31to60' | 'over60', { total: string }> }>('/api/v1/money/client-invoices/ageing'),
    200,
    'ageing',
  );
  const sql = async (cond: string): Promise<string> =>
    String(
      await db.value(
        `SELECT coalesce(sum(i.total - coalesce(r.paid, 0)), 0)::text
           FROM finance.client_invoices i
           LEFT JOIN (SELECT invoice_id, sum(amount + tds_deducted) AS paid FROM finance.client_receipts WHERE tenant_id = $1 GROUP BY invoice_id) r ON r.invoice_id = i.id
          WHERE i.tenant_id = $1 AND i.state = 'issued' AND i.total - coalesce(r.paid, 0) > 0 AND ${cond}`,
        [w.tenant.id, T],
      ),
    );
  // days past the expected date, against today's IST date
  const late = 'i.expected_on < $2::date';
  const current = await sql('i.expected_on >= $2::date');
  const d1 = await sql(`${late} AND ($2::date - i.expected_on) BETWEEN 1 AND 30`);
  const d31 = await sql(`${late} AND ($2::date - i.expected_on) BETWEEN 31 AND 60`);
  const d60 = await sql(`${late} AND ($2::date - i.expected_on) > 60`);
  expect([api.buckets.current.total, api.buckets.days1to30.total, api.buckets.days31to60.total, api.buckets.over60.total]).toEqual([current, d1, d31, d60]);
  const card = oweCard(page, 'Total receivables');
  await expect(card.locator('.owe-total .fig')).toHaveText(inr(api.total));
  for (const [label, v] of [['Current', current], ['1–30 days', d1], ['31–60 days', d31], ['60+ days', d60]] as const) await expect(bucketOf(card, label), label).toHaveText(inr(v));
  const pills = async (n: string) => listTable(page).locator('tbody tr', { hasText: n }).locator('.pill');
  await page.goto(`/money/client-billing?q=${encodeURIComponent(made[1]?.number ?? '')}`);
  await expect(await pills(made[1]?.number ?? '')).toHaveText('Overdue');
  await page.goto(`/money/client-billing?q=${encodeURIComponent(made[2]?.number ?? '')}`);
  await expect(await pills(made[2]?.number ?? '')).toHaveText('Overdue');
  await page.goto(`/money/client-billing?q=${encodeURIComponent(made[3]?.number ?? '')}`);
  await expect(await pills(made[3]?.number ?? '')).toHaveText('Overdue');
  await page.goto(`/money/client-billing?q=${encodeURIComponent(made[0]?.number ?? '')}`);
  await expect(await pills(made[0]?.number ?? '')).toHaveText('Due');
});
