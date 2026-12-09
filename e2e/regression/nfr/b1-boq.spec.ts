import type { Page } from '@playwright/test';
import { test } from '../support/fixtures';
import { db } from '../support/db';
import { isOpen } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { boqPath, cells, fillLine, lineRow, open as openBoq, openAdd, field } from '../boq/_helpers';
import { uniqueName } from '../support/ids';
import { userOf } from '../orders/_helpers';
import {
  expectAccepted,
  expectDecimalComma,
  expectIndianForms,
  expectNegative,
  expectQuantityPrecision,
  expectTooPrecise,
  makeProject,
  settle,
  valueOf,
  type Outcome,
  type Subject,
} from './_helpers-b1';

test.describe.configure({ mode: 'default' });

type Part = 'quantity' | 'rate' | 'costRate';

const COLUMN: Record<Part, string> = { quantity: 'quantity_micros', rate: 'rate', costRate: 'cost_rate' };
const LABEL: Record<Part, string> = { quantity: 'quantity', rate: 'Client rate', costRate: 'Cost rate' };
const SCREEN: Record<Part, string> = { quantity: 'Quantity', rate: 'Client rate', costRate: 'Cost rate' };

/**
 * BOQ › Add a line, as `director`, on a project of the test's own: the field under test takes the typed value, every other field a
 * fixed valid one, and each attempt is item number `n + 1`. A quantity and a rate are read in the lines table; the cost rate has no
 * cell of its own, so it is read in the field of the line's edit page.
 */
function addLine(tenant: Tenant, page: Page, testId: string, part: Part, projectId: string): Subject {
  return {
    label: LABEL[part],
    screenLabel: SCREEN[part],
    resetsTo: '',
    attempt: async (typed, n): Promise<Outcome> => {
      const description = uniqueName(`Gypsum board ceiling ${String(n)}`, testId);
      const form = await openAdd(page, projectId);
      await fillLine(form, { section: 'Ceilings', itemNo: String(n + 1), uom: 'sqft', description, quantity: '10', rate: '145.50', costRate: '118.25', [part]: typed });
      await form.getByRole('button', { name: 'Add line' }).click();
      const answer = await settle(page, form);
      const kept = answer.verdict === 'crashed' ? '' : await valueOf(field(form, part));
      const row = await db.maybe(
        `SELECT id::text AS id, quantity_micros::text AS quantity_micros, rate::text AS rate, cost_rate::text AS cost_rate
           FROM projects.boq_items WHERE tenant_id = $1 AND project_id = $2 AND item_no = $3`,
        [tenant.id, projectId, n + 1],
      );
      const stored = row === undefined || row[COLUMN[part]] === null ? [] : [String(row[COLUMN[part]])];
      let shown = '';
      if (answer.verdict === 'saved') {
        await openBoq(page, boqPath(projectId));
        if (part === 'costRate') {
          await openBoq(page, `/projects/${projectId}/boq/${String(row?.['id'])}`);
          shown = await page.locator('main form [name="costRate"]').inputValue();
        } else {
          shown = ((await cells(lineRow(page, description))[part].textContent()) ?? '').trim();
        }
      }
      return { typed, ...answer, stored, kept, shown };
    },
  };
}

// ---- rows

test('T-NFR-147 · BOQ › Quantity: accepted forms', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'quantity', project.id);
  await expectAccepted(s, [
    ['1,000', '1000000000', '1,000 sqft'],
    [' 12.5 ', '12500000', '12.5 sqft'],
    ['0.125', '125000', '0.125 sqft'],
  ]);
});

test('T-NFR-148 · BOQ › Quantity: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'quantity', project.id);
  await expectDecimalComma(s, '12,5', { stored: '125000000', shown: '125 sqft' }, { stored: '12500000', shown: '12.5 sqft' }, { acceptedForm: /point|\d\.\d/i });
});

test('T-NFR-149 · BOQ › Quantity: words and units (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'quantity', project.id);
  await expectIndianForms(s, ['12.5 sqft', '1 lakh'], ['12500000', '100000000000'], ['12.5 sqft', '1,00,000 sqft']);
});

test('T-NFR-150 · BOQ › Quantity: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'quantity', project.id);
  await expectNegative(s, '-3', { generic: ['D-16'], own: 'Quantity cannot be negative', wipe: 'CF-PRJ-13' });
});

test('T-NFR-151 · BOQ › Quantity: precision', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'quantity', project.id);
  await expectQuantityPrecision(s, ['12.375', '12375000', '12.375 sqft'], '1.0000001');
});

test('T-NFR-152 · BOQ › Client rate: Indian grouping and ₹ accepted', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'rate', project.id);
  await expectAccepted(s, [
    ['1,00,000', '10000000', '₹1,00,000.00'],
    ['₹ 2,50,000', '25000000', '₹2,50,000.00'],
    [' 1000 ', '100000', '₹1,000.00'],
  ]);
});

test('T-NFR-153 · BOQ › Client rate: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'rate', project.id);
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '₹2,50,050.00' }, { stored: '250050', shown: '₹2,500.50' });
});

test('T-NFR-154 · BOQ › Client rate: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'rate', project.id);
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['₹2,50,000.00', '₹5,000.00']);
});

test('T-NFR-155 · BOQ › Client rate: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'rate', project.id);
  await expectNegative(s, '-50,000', { generic: ['CF-PRJ-18', 'CF-RG-56'], wipe: 'CF-PRJ-13', crash: 'CF-PRJ-12', crashWhen: () => !isOpen('CF-RG-56') && isOpen('CF-PRJ-12') });
});

test('T-NFR-156 · BOQ › Client rate: three decimals', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'rate', project.id);
  await expectTooPrecise(s, '1000.555', 2);
});

test('T-NFR-157 · BOQ › Cost rate: Indian grouping and ₹ accepted', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'costRate', project.id);
  await expectAccepted(s, [
    ['1,00,000', '10000000', '1,00,000.00'],
    ['₹ 2,50,000', '25000000', '2,50,000.00'],
    [' 1000 ', '100000', '1,000.00'],
  ]);
});

test('T-NFR-158 · BOQ › Cost rate: decimal comma (D-01)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'costRate', project.id);
  await expectDecimalComma(s, '2500,50', { stored: '25005000', shown: '2,50,050.00' }, { stored: '250050', shown: '2,500.50' });
});

test('T-NFR-159 · BOQ › Cost rate: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'costRate', project.id);
  await expectIndianForms(s, ['2.5 lakh', '5,000/-'], ['25000000', '500000'], ['2,50,000.00', '5,000.00']);
});

test('T-NFR-160 · BOQ › Cost rate: negative', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'costRate', project.id);
  await expectNegative(s, '-50,000', { generic: ['CF-PRJ-18', 'CF-RG-56'], wipe: 'CF-PRJ-13', crash: 'CF-PRJ-12', crashWhen: () => !isOpen('CF-RG-56') && isOpen('CF-PRJ-12') });
});

test('T-NFR-161 · BOQ › Cost rate: three decimals', async ({ tenant, asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const project = await makeProject(tenant, testId, 'b');
  const s = addLine(tenant, page, testId, 'costRate', project.id);
  await expectTooPrecise(s, '1000.555', 2);
});
