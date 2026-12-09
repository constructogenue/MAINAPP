import type { Page } from '@playwright/test';
import { test } from '../support/fixtures';
import { isOpen } from '../support/known-bugs';
import { formHydrated } from '../support/hydration';
import { uniqueCode, uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { PROVISION, estimationNamed, ownTenantOnce } from '../boq/_helpers';
import { GYPSUM_TYPED, fillRate, libRow, newForm, rowCells } from '../boq/_estimation';
import { open as openStaff } from '../crm/_helpers-a';
import { userOf } from '../orders/_helpers';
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

// A tenant of this file's own: the trade field is a select once a tenant has a trade list (Settings), and the pooled tenant
// is written by other parts, so a trade of the attempt's own is only free text in a tenant nobody else touches.
const tenantOf = ownTenantOnce('nfr rates', ['admin', 'director']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

type Cost = 'materialCost' | 'labourCost' | 'equipmentCost';

const COLUMN: Record<Cost, string> = { materialCost: 'material_cost', labourCost: 'labour_cost', equipmentCost: 'equipment_cost' };
const CELL: Record<Cost, 'material' | 'labour' | 'equipment'> = { materialCost: 'material', labourCost: 'labour', equipmentCost: 'equipment' };
const LABEL: Record<Cost, string> = { materialCost: 'Material (A)', labourCost: 'Labour (B)', equipmentCost: 'Tools and transport (C)' }; // the form's labels (`estimation/factors.ts`)

/** Rate analysis › one cost factor, on `/estimation?new=1` as `director`; each attempt is an item under a trade of its own. */
function rate(tenant: Tenant, page: Page, testId: string, cost: Cost): Subject {
  return {
    label: LABEL[cost],
    screenLabel: LABEL[cost],
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const name = uniqueName(`Gypsum false ceiling ${String(n)}`, testId);
      const trade = uniqueCode(`TR${String(n)}`, testId, 30);
      await page.setViewportSize({ width: 1700, height: 1000 });
      await openStaff(page, '/estimation?new=1');
      const form = newForm(page);
      await formHydrated(form);
      await fillRate(form, { ...GYPSUM_TYPED, itemName: name, trade, [cost]: typed });
      await form.getByRole('button', { name: 'Analyse rate' }).click();
      const answer = await settle(page, form);
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(form.locator(`[name="${cost}"]`));
      const stored = (await estimationNamed(tenant, name)).map((r) => String(r[COLUMN[cost]]));
      let shown = '';
      if (answer.verdict === 'saved') {
        await openStaff(page, `/estimation?trade=${encodeURIComponent(trade)}`);
        shown = ((await rowCells(libRow(page, name))[CELL[cost]].textContent()) ?? '').trim();
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

// ---- rows

test('T-NFR-097 · Rate analysis › Material cost: Indian grouping and ₹ accepted', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'materialCost');
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-098 · Rate analysis › Material cost: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'materialCost');
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
});

test('T-NFR-099 · Rate analysis › Material cost: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'materialCost');
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-100 · Rate analysis › Material cost: negative', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'materialCost');
  await expectNegative(s, '-50,000', { generic: ['CF-PRJ-18', 'CF-RG-56'], wipe: 'CF-PRJ-13', crash: 'CF-PRJ-12', crashWhen: () => !isOpen('CF-RG-56') && isOpen('CF-PRJ-12') });
});

test('T-NFR-101 · Rate analysis › Material cost: three decimals', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'materialCost');
  await expectTooPrecise(s, '1000.555', 2);
});

test('T-NFR-102 · Rate analysis › Labour cost: Indian grouping and ₹ accepted', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'labourCost');
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-103 · Rate analysis › Labour cost: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'labourCost');
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
});

test('T-NFR-104 · Rate analysis › Labour cost: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'labourCost');
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-105 · Rate analysis › Labour cost: negative', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'labourCost');
  await expectNegative(s, '-50,000', { generic: ['CF-PRJ-18', 'CF-RG-56'], wipe: 'CF-PRJ-13', crash: 'CF-PRJ-12', crashWhen: () => !isOpen('CF-RG-56') && isOpen('CF-PRJ-12') });
});

test('T-NFR-106 · Rate analysis › Labour cost: three decimals', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'labourCost');
  await expectTooPrecise(s, '1000.555', 2);
});

test('T-NFR-107 · Rate analysis › Equipment cost: Indian grouping and ₹ accepted', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'equipmentCost');
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-108 · Rate analysis › Equipment cost: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'equipmentCost');
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
});

test('T-NFR-109 · Rate analysis › Equipment cost: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'equipmentCost');
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-110 · Rate analysis › Equipment cost: negative', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'equipmentCost');
  await expectNegative(s, '-50,000', { generic: ['CF-PRJ-18', 'CF-RG-56'], wipe: 'CF-PRJ-13', crash: 'CF-PRJ-12', crashWhen: () => !isOpen('CF-RG-56') && isOpen('CF-PRJ-12') });
});

test('T-NFR-111 · Rate analysis › Equipment cost: three decimals', async ({ asUser, testId }) => {
  const tenant = await tenantOf();
  const page = await asUser(userOf(tenant, 'director'));
  const s = rate(tenant, page, testId, 'equipmentCost');
  await expectTooPrecise(s, '1000.555', 2);
});
