import type { Page } from '@playwright/test';
import { test } from '../support/fixtures';
import { formHydrated } from '../support/hydration';
import type { Tenant } from '../support/tenants';
import { defineItem, fillMovement, formIn, itemOption, movementsOf, nm, open as openStock, orderLineFor, receive, registerLocation, stockRow } from '../stock/_helpers';
import { asApi, userOf } from '../orders/_helpers';
import {
  expectAccepted,
  expectDecimalComma,
  expectIndianForms,
  expectNegative,
  expectQuantityPrecision,
  settle,
  valueOf,
  type Outcome,
  type Subject,
} from './_helpers-b1';

test.describe.configure({ mode: 'default' });

/** Stock held in a store before an issue, so that every quantity the plan types (a lakh included) can be taken out. */
const ON_HAND = 200000;

/**
 * Stock › Receive or Issue › Quantity, on `/inventory?do=…` as `director`. Each attempt is an item and a store of its own;
 * a receipt is counted in, so the store's balance is the quantity the screen shows.
 */
function movement(tenant: Tenant, page: Page, testId: string, kind: 'receive' | 'issue'): Subject {
  const button = kind === 'receive' ? 'Record receipt' : 'Record issue';
  return {
    label: 'quantity',
    screenLabel: 'Quantity',
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const setup = asApi(userOf(tenant, 'director'));
      const name = nm(`Cement OPC 53 grade ${String(n)}`, testId);
      const store = nm(`Central store ${String(n)}`, testId);
      const itemId = await defineItem(setup, name, 'bag', 20);
      // the forms offer registered stores, and a receipt is recorded against an approved order's line that holds it (J-05)
      await registerLocation(asApi(userOf(tenant, 'admin')), store, 'store');
      const orderLine = kind === 'receive' ? await orderLineFor(setup, ON_HAND) : '';
      if (kind === 'issue') await receive(setup, itemId, store, ON_HAND);
      await page.setViewportSize({ width: 1700, height: 1000 });
      await openStock(page, `/inventory?do=${kind}&q=${encodeURIComponent(name)}`);
      const form = formIn(page, kind);
      await formHydrated(form.getByRole('button', { name: button, exact: true }));
      await fillMovement(form, { item: itemOption(name, 'bag'), warehouse: store, quantity: typed, ...(kind === 'receive' ? { counted: 'yes' as const, orderLine } : {}) });
      await form.getByRole('button', { name: button, exact: true }).click();
      const answer = await settle(page, form);
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(form.getByLabel('Quantity', { exact: true }));
      const moves = (await movementsOf(tenant, itemId)).filter((m) => m.kind === (kind === 'receive' ? 'receipt' : 'issue'));
      const stored = moves.map((m) => m.micros);
      let shown = '';
      if (answer.verdict === 'saved') {
        await openStock(page, `/inventory?q=${encodeURIComponent(name)}`);
        shown = ((await stockRow(page, name, store).locator('td:not(.check)').nth(1).textContent()) ?? '').trim();
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

// ---- rows

test('T-NFR-112 · Stock › Receive › Quantity: accepted forms', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = movement(tenant, page, testId, 'receive');
  await expectAccepted(s, [
    ['1,000', '1000000000', '1,000 bag'],
    [' 12.5 ', '12500000', '12.5 bag'],
    ['0.125', '125000', '0.125 bag'],
  ]);
});

test('T-NFR-113 · Stock › Receive › Quantity: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = movement(tenant, page, testId, 'receive');
  await expectDecimalComma(s, '12,5', { stored: '125000000', shown: '125 bag' }, { stored: '12500000', shown: '12.5 bag' }, { acceptedForm: /point|\d\.\d/i });
});

test('T-NFR-114 · Stock › Receive › Quantity: words and units (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = movement(tenant, page, testId, 'receive');
  await expectIndianForms(s, ['12.5 sqft', '1 lakh'], ['12500000', '100000000000'], ['12.5 bag', '1,00,000 bag']);
});

test('T-NFR-115 · Stock › Receive › Quantity: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = movement(tenant, page, testId, 'receive');
  await expectNegative(s, '-3', { generic: ['D-16'], own: 'Quantity cannot be negative', wipe: 'CF-PO-12' });
});

test('T-NFR-116 · Stock › Receive › Quantity: precision', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = movement(tenant, page, testId, 'receive');
  await expectQuantityPrecision(s, ['12.375', '12375000', '12.375 bag'], '1.0000001');
});

test('T-NFR-117 · Stock › Issue › Quantity: accepted forms', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = movement(tenant, page, testId, 'issue');
  await expectAccepted(s, [
    ['1,000', '-1000000000', '1,99,000 bag'],
    [' 12.5 ', '-12500000', '1,99,987.5 bag'],
    ['0.125', '-125000', '1,99,999.875 bag'],
  ]);
});

test('T-NFR-118 · Stock › Issue › Quantity: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = movement(tenant, page, testId, 'issue');
  await expectDecimalComma(s, '12,5', { stored: '-125000000', shown: '1,99,875 bag' }, { stored: '-12500000', shown: '1,99,987.5 bag' }, { acceptedForm: /point|\d\.\d/i });
});

test('T-NFR-119 · Stock › Issue › Quantity: words and units (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = movement(tenant, page, testId, 'issue');
  await expectIndianForms(s, ['12.5 sqft', '1 lakh'], ['-12500000', '-100000000000'], ['1,99,987.5 bag', '1,00,000 bag']);
});

test('T-NFR-120 · Stock › Issue › Quantity: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = movement(tenant, page, testId, 'issue');
  await expectNegative(s, '-3', { generic: ['D-16'], own: 'Quantity cannot be negative', wipe: 'CF-PO-12' });
});

test('T-NFR-121 · Stock › Issue › Quantity: precision', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const s = movement(tenant, page, testId, 'issue');
  await expectQuantityPrecision(s, ['12.375', '-12375000', '1,99,987.625 bag'], '1.0000001');
});
