import type { Page } from '@playwright/test';
import { test } from '../support/fixtures';
import { db } from '../support/db';
import { todayIST } from '../support/ids';
import {
  PROVISION,
  RS,
  fact,
  fillRaise,
  fillReceipt,
  openRaiseForm,
  ownWorld,
  pane,
  raiseButton,
  raiseInvoiceApi,
  receiptButton,
  receiptForm,
  receiptRows,
  userOf,
  w6Fields,
  type World,
} from '../money/_helpers';
import { uniqueName } from '../support/ids';
import {
  expectAccepted,
  expectDecimalComma,
  expectIndianForms,
  expectNegative,
  expectTooPrecise,
  settle,
  valueOf,
  type Outcome,
  type Subject,
} from './_helpers-b1';

test.describe.configure({ mode: 'default' });

const worldOf = ownWorld('nfr client billing', ['admin', 'proc', 'finance', 'director', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await worldOf();
});

/** Client billing › Raise an invoice › Taxable value, as `director`: each attempt is an invoice with a description of its own. */
function raise(w: World, page: Page, testId: string): Subject {
  return {
    label: 'Taxable value',
    screenLabel: 'Taxable value',
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const description = uniqueName(`RA bill ${String(n)}`, testId);
      const form = await openRaiseForm(page);
      await fillRaise(form, w6Fields(w, { taxable: typed, description }));
      await raiseButton(form).click();
      const answer = await settle(page, form, pane(page));
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(form.locator('input[name="taxableAmount"]'));
      const stored = (
        await db.many(`SELECT taxable::text AS v FROM finance.client_invoices WHERE tenant_id = $1 AND description = $2`, [w.tenant.id, description])
      ).map((r) => String(r['v']));
      let shown = '';
      if (answer.verdict === 'saved') {
        await page.reload();
        shown = ((await fact(pane(page), 'Taxable value').textContent()) ?? '').trim();
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

/** Client billing › Record a receipt › Received, as `director`: each attempt is an invoice of ₹10,00,000 taxable with no receipt yet. */
function receipt(w: World, page: Page, testId: string): Subject {
  return {
    label: 'Received',
    screenLabel: 'Received',
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const invoice = await raiseInvoiceApi(w, { taxable: RS(10_00_000), description: uniqueName(`RA bill ${String(n)}`, testId) });
      const p = await receiptForm(page, invoice);
      await fillReceipt(p, typed, todayIST(), 'UTR HDFC0004455667');
      await receiptButton(p).click();
      const answer = await settle(page, p, fact(p, 'Received').filter({ hasNotText: '₹0.00' }));
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(p.locator('input[name="amount"]'));
      const stored = (await receiptRows(w, invoice.id)).map((r) => r.amount);
      let shown = '';
      if (answer.verdict === 'saved') {
        await page.reload();
        shown = ((await fact(pane(page), 'Received').textContent()) ?? '').trim();
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

// ---- rows

test('T-NFR-132 · Client billing › Taxable value: Indian grouping and ₹ accepted', async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = raise(w, page, testId);
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-133 · Client billing › Taxable value: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = raise(w, page, testId);
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
});

test('T-NFR-134 · Client billing › Taxable value: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = raise(w, page, testId);
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-135 · Client billing › Taxable value: negative', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = raise(w, page, testId);
  await expectNegative(s, '-50,000', { crash: 'CF-RG-49' });
});

test('T-NFR-136 · Client billing › Taxable value: three decimals', async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = raise(w, page, testId);
  await expectTooPrecise(s, '1000.555', 2);
});

test('T-NFR-137 · Client billing › Received: Indian grouping and ₹ accepted', async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = receipt(w, page, testId);
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-138 · Client billing › Received: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = receipt(w, page, testId);
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
});

test('T-NFR-139 · Client billing › Received: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = receipt(w, page, testId);
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-140 · Client billing › Received: negative', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = receipt(w, page, testId);
  await expectNegative(s, '-50,000', { crash: 'CF-RG-49' });
});

test('T-NFR-141 · Client billing › Received: three decimals', async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = receipt(w, page, testId);
  await expectTooPrecise(s, '1000.555', 2);
});
