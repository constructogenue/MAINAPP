import type { Page } from '@playwright/test';
import { test } from '../support/fixtures';
import { isoDate } from '../support/ids';
import { isOpen } from '../support/known-bugs';
import { PROVISION, RS, ackButton, billRow, billUrl, fact, fillAck, fxBill, open as openMoney, openAckPane, ownWorld, pane, userOf, type World } from '../money/_helpers';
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

const worldOf = ownWorld('nfr bills', ['admin', 'proc', 'finance', 'director', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await worldOf();
});

/**
 * The part of the claim the field under test does not carry: GST of ₹180.00 beside a typed taxable value, taxable ₹5,00,000.00
 * beside a typed GST. Each is what a split may hold beside the largest value these rows type: GST may not pass the taxable
 * value on an order with no GST on its lines (RPT-F-7).
 */
const GST_BESIDE = RS(180);
const TAXABLE_BESIDE = RS(5_00_000);

/**
 * What a bill must claim for the typed value to be the one that fits: Acknowledge refuses a split that does not add up to the
 * vendor's claim (money/acknowledge.spec.ts SPLIT_REFUSAL), so each attempt is a bill claiming exactly what the typed string means
 * plus the other half. The three accepted forms and the two Indian forms (`2.5 lakh`, `5,000/-`) mean what they say, so a fix that
 * accepts them is not refused by the add-up check. A decimal comma means the comma-multiplied value while D-01 is open and
 * 2,500.50 once it is closed. A value no parser reads (words, a third decimal, a negative) is refused before the sum is looked at,
 * so any claim does.
 */
const MEANS: Record<string, string> = {
  '1,00,000': '10000000',
  '₹ 2,50,000': '25000000',
  ' 1000 ': '100000',
  '2.5 lakh': '25000000',
  '5,000/-': '500000',
};

function claimFor(typed: string): string {
  if (typed === '2500,50') return isOpen('D-01') ? '25005000' : '250050';
  return MEANS[typed] ?? '10000000';
}

/**
 * Bills › Acknowledge, as `director`: a submitted bill of the typed value's own claim each attempt, opened by address with its
 * pane. `field` is the half under test; the other half is fixed. Acknowledging replaces the form with what the payment waits for
 * (CF-RG-23; J-12's chain), so that notice is the answer.
 */
function acknowledge(w: World, page: Page, testId: string, half: 'taxableAmount' | 'gstAmount'): Subject {
  const label = half === 'taxableAmount' ? 'Taxable value' : 'GST';
  return {
    label,
    screenLabel: label,
    resetsTo: '',
    attempt: async (typed): Promise<Outcome> => {
      const claim = claimFor(typed);
      const taxable = half === 'taxableAmount' ? claim : TAXABLE_BESIDE;
      const gst = half === 'gstAmount' ? claim : GST_BESIDE;
      const bill = await fxBill(w, testId, { kind: 'C', taxable, gst, submittedOnly: true, orderGross: RS(5_00_00_000) });
      const p = await openAckPane(page, bill);
      await fillAck(p, half === 'taxableAmount' ? typed : '5,00,000', half === 'gstAmount' ? typed : '180', isoDate(15));
      await ackButton(p).click();
      // acknowledged, the pane says what its payment waits for (J-12)
      const answer = await settle(page, p, pane(page).getByText('Waiting for approval at Pending Procurement', { exact: true }));
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(p.locator(`input[name="${half}"]`));
      const row = await billRow(w, bill.id);
      const stored = row.state === 'acknowledged' ? [String((half === 'taxableAmount' ? row.taxable : row.gst) ?? '')] : [];
      let shown = '';
      if (answer.verdict === 'saved') {
        await openMoney(page, billUrl(bill));
        shown = ((await fact(pane(page), half === 'taxableAmount' ? 'Taxable value' : 'GST').textContent()) ?? '').trim();
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

// ---- rows

test('T-NFR-122 · Bills › Acknowledge › Taxable value: Indian grouping and ₹ accepted', async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = acknowledge(w, page, testId, 'taxableAmount');
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-123 · Bills › Acknowledge › Taxable value: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = acknowledge(w, page, testId, 'taxableAmount');
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' }, { notMessage: /add up to exactly what the vendor claimed/ });
});

test('T-NFR-124 · Bills › Acknowledge › Taxable value: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = acknowledge(w, page, testId, 'taxableAmount');
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-125 · Bills › Acknowledge › Taxable value: negative', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = acknowledge(w, page, testId, 'taxableAmount');
  await expectNegative(s, '-50,000', { crash: 'CF-RG-49' });
});

test('T-NFR-126 · Bills › Acknowledge › Taxable value: three decimals', async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = acknowledge(w, page, testId, 'taxableAmount');
  await expectTooPrecise(s, '1000.555', 2);
});

test('T-NFR-127 · Bills › Acknowledge › GST: Indian grouping and ₹ accepted', async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = acknowledge(w, page, testId, 'gstAmount');
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-128 · Bills › Acknowledge › GST: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = acknowledge(w, page, testId, 'gstAmount');
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' }, { notMessage: /add up to exactly what the vendor claimed/ });
});

test('T-NFR-129 · Bills › Acknowledge › GST: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = acknowledge(w, page, testId, 'gstAmount');
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-130 · Bills › Acknowledge › GST: negative', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = acknowledge(w, page, testId, 'gstAmount');
  await expectNegative(s, '-50,000', { crash: 'CF-RG-49' });
});

test('T-NFR-131 · Bills › Acknowledge › GST: three decimals', async ({ asUser, testId }) => {
  const w = await worldOf();
  const page = await asUser(userOf(w.tenant, 'director'));
  const s = acknowledge(w, page, testId, 'gstAmount');
  await expectTooPrecise(s, '1000.555', 2);
});
