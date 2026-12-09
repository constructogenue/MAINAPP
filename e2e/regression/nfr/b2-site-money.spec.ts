import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { formHydrated, pageHydrated } from '../support/hydration';
import { isoDate, todayIST, uniqueName } from '../support/ids';
import { makeProject, open } from '../orders/_helpers';
import { controlsOf, imp, imprestRow, imprestsOf, ledgerCell, ledgerRow, measurementsOf, formHaving, wide } from '../site/_helpers';
import {
  GROUPING,
  dmy,
  typeDate,
  QUANTITIES,
  expectAccepted,
  expectDateRefused,
  expectDecimalComma,
  expectKept,
  expectNegativeRefused,
  expectNotThrottled,
  expectThreeDecimals,
  expectUnitWords,
  pressAndSee,
  userOf,
  type Attempt,
  type Surface,
  type Tenant,
} from './_helpers-b2';

/**
 * T-NFR-202 to -221 and -247: how the imprest amounts (`/site-controls`; requested, sanctioned and reconciled) as `director`
 * (setup builds each imprest through the API as the plan's roles: requested by `site`, sanctioned by `finance`, reconciled
 * by `site`) and the joint measurement's quantity take what is typed.
 *
 * - A form's refusal wipes what was typed while CF-PO-12 is open (every `Form` in the site area resets its fields).
 * - The sanction and reconcile forms are replaced by the row's next form on success, so their "Sanctioned." and
 *   "Reconciled." messages unmount with them (CF-RG-23); the stored figure and the ledger cell are what is asserted.
 * - An imprest to sanction or reconcile is made per typed value (`imp`), asked for ₹3,00,000.00 and sanctioned the same,
 *   so the largest plan value, ₹2,50,000.00, is within the sanction a reconciliation may not exceed.
 */

const WIPE = ['CF-PO-12'] as const;
const THREE_LAKH = '30000000';

async function project(tenant: Tenant, testId: string): Promise<{ id: string; code: string; name: string }> {
  return makeProject(tenant, testId);
}

const requestForm = (page: Page): Locator => formHaving(page, '#amountRequested');

async function controls(page: Page, projectId: string, form: (p: Page) => Locator, button: string): Promise<void> {
  await wide(page);
  await open(page, controlsOf(projectId));
  await expect(form(page)).toBeVisible();
  await formHydrated(form(page).getByRole('button', { name: button, exact: true }));
}

async function keptValue(input: Locator): Promise<string | null> {
  // a success replaces the ledger row's form with the next one, so the field can vanish between a count and a read:
  // a read that finds it gone within a short probe window says it is not there (a probe of state, not an assertion)
  return input.inputValue({ timeout: 2_000 }).catch(() => null);
}

/** The ledger's cell for a purpose, after a reload. */
async function ledgerText(page: Page, purpose: string, column: 'Requested' | 'Sanctioned' | 'Reconciled'): Promise<string> {
  await page.reload();
  await pageHydrated(page);
  await expect(ledgerRow(page, purpose)).toHaveCount(1);
  return ((await ledgerCell(ledgerRow(page, purpose), column).textContent()) ?? '').trim();
}

// ---------------------------------------------------------------- surfaces --

function requested(tenant: Tenant, page: Page, projectId: string, testId: string): Surface {
  const purposes: string[] = [];
  return {
    label: 'Amount',
    success: 'Requested.',
    async attempt(typed, n): Promise<Attempt> {
      const purpose = uniqueName(`Labour advance ${String(n)}`, testId);
      purposes[n - 1] = purpose;
      await controls(page, projectId, requestForm, 'Request');
      const form = requestForm(page);
      await form.locator('#amountRequested').fill(typed);
      await form.locator('#purpose').fill(purpose);
      const seen = await pressAndSee(page, form, form.getByRole('button', { name: 'Request', exact: true }));
      const row = (await imprestsOf(tenant, projectId)).find((i) => i.purpose === purpose);
      return { typed, seen, stored: row?.requested ?? null, kept: await keptValue(form.locator('#amountRequested')) };
    },
    async shown(n) {
      return ledgerText(page, purposes[n - 1] ?? '', 'Requested');
    },
  };
}

function sanctioned(tenant: Tenant, page: Page, projectId: string, testId: string): Surface {
  const purposes: string[] = [];
  return {
    label: 'Amount',
    success: null,
    async attempt(typed, n): Promise<Attempt> {
      const purpose = uniqueName(`Labour advance ${String(n)}`, testId);
      purposes[n - 1] = purpose;
      const made = await imp(tenant, projectId, 'requested', { purpose, requested: THREE_LAKH });
      await controls(page, projectId, (p) => ledgerRow(p, purpose).locator('form'), 'Sanction');
      const form = ledgerRow(page, purpose).locator('form');
      await form.locator('input[name="amountSanctioned"]').fill(typed);
      const seen = await pressAndSee(page, form, form.getByRole('button', { name: 'Sanction', exact: true }), async () => (await imprestRow(tenant, made.id)).status !== 'requested');
      const row = await imprestRow(tenant, made.id);
      return { typed, seen, stored: row.sanctioned, kept: await keptValue(form.locator('input[name="amountSanctioned"]')) };
    },
    async shown(n) {
      return ledgerText(page, purposes[n - 1] ?? '', 'Sanctioned');
    },
  };
}

function reconciled(tenant: Tenant, page: Page, projectId: string, testId: string): Surface {
  const purposes: string[] = [];
  return {
    label: 'Amount',
    success: null,
    async attempt(typed, n): Promise<Attempt> {
      const purpose = uniqueName(`Labour advance ${String(n)}`, testId);
      purposes[n - 1] = purpose;
      const made = await imp(tenant, projectId, 'sanctioned', { purpose, requested: THREE_LAKH, sanctioned: THREE_LAKH });
      await controls(page, projectId, (p) => ledgerRow(p, purpose).locator('form'), 'Reconcile');
      const form = ledgerRow(page, purpose).locator('form');
      await form.locator('input[name="amountReconciled"]').fill(typed);
      const seen = await pressAndSee(page, form, form.getByRole('button', { name: 'Reconcile', exact: true }), async () => (await imprestRow(tenant, made.id)).status !== 'sanctioned');
      const row = await imprestRow(tenant, made.id);
      return { typed, seen, stored: row.reconciled, kept: await keptValue(form.locator('input[name="amountReconciled"]')) };
    },
    async shown(n) {
      return ledgerText(page, purposes[n - 1] ?? '', 'Reconciled');
    },
  };
}

const measureForm = (page: Page): Locator => formHaving(page, '#description');

function measured(tenant: Tenant, page: Page, projectId: string, testId: string): Surface {
  const items: string[] = [];
  return {
    label: 'Quantity',
    // `recordMeasurement` calls the parser without the field's label (site-controls/actions.ts:146): D-16
    d16Label: 'quantity',
    success: 'Recorded. It cannot be edited or deleted.',
    async attempt(typed, n): Promise<Attempt> {
      const description = uniqueName(`Gypsum false ceiling ${String(n)}`, testId);
      items[n - 1] = description;
      await controls(page, projectId, measureForm, 'Record measurement');
      const form = measureForm(page);
      await form.locator('#description').fill(description);
      await form.locator('#quantity').fill(typed);
      await form.locator('#uom').selectOption('sqm'); // a choice since D-17 (fix-plan)
      await form.locator('#measuredOn').fill('2026-09-26');
      await form.locator('#signedByClient').fill('Mr. R. Deshpande (client PMC)');
      const seen = await pressAndSee(page, form, form.getByRole('button', { name: 'Record measurement', exact: true }));
      const row = (await measurementsOf(tenant, projectId)).find((m) => m.description === description);
      return { typed, seen, stored: row?.micros ?? null, kept: await keptValue(form.locator('#quantity')) };
    },
    async shown(n) {
      await page.reload();
      const row = page.locator('main table.sheet tbody tr').filter({ hasText: items[n - 1] ?? '' });
      await expect(row).toHaveCount(1);
      return ((await row.locator('td[data-label="This period"]').textContent()) ?? '').trim();
    },
  };
}

// ---------------------------------------------------------------- the rows --

test('T-NFR-202 · Imprest › Amount requested: Indian grouping and ₹ accepted', async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectAccepted(requested(tenant, page, prj.id, testId), GROUPING);
  await expectNotThrottled(page);
});

test('T-NFR-203 · Imprest › Amount requested: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectDecimalComma(requested(tenant, page, prj.id, testId), '2500,50', '25005000', '250050', /Amount/);
  await expectNotThrottled(page);
});

test('T-NFR-204 · Imprest › Amount requested: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectUnitWords(requested(tenant, page, prj.id, testId), [
    ['2.5 lakh', '25000000'],
    ['5,000/-', '500000'],
  ]);
  await expectNotThrottled(page);
});

test('T-NFR-205 · Imprest › Amount requested: negative', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  const a = await requested(tenant, page, prj.id, testId).attempt('-50,000', 1);
  await expectNotThrottled(page);
  await expectNegativeRefused(a, /amount/i);
  expectKept(a, WIPE, '');
});

test('T-NFR-206 · Imprest › Amount requested: three decimals', async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectThreeDecimals(requested(tenant, page, prj.id, testId));
  await expectNotThrottled(page);
});

test('T-NFR-207 · Imprest › Amount sanctioned: Indian grouping and ₹ accepted', async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'finance'));
  await expectAccepted(sanctioned(tenant, page, prj.id, testId), GROUPING);
  await expectNotThrottled(page);
});

test('T-NFR-208 · Imprest › Amount sanctioned: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'finance'));
  await expectDecimalComma(sanctioned(tenant, page, prj.id, testId), '2500,50', '25005000', '250050', /Amount/);
  await expectNotThrottled(page);
});

test('T-NFR-209 · Imprest › Amount sanctioned: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'finance'));
  await expectUnitWords(sanctioned(tenant, page, prj.id, testId), [
    ['2.5 lakh', '25000000'],
    ['5,000/-', '500000'],
  ]);
  await expectNotThrottled(page);
});

test('T-NFR-210 · Imprest › Amount sanctioned: negative', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'finance'));
  const a = await sanctioned(tenant, page, prj.id, testId).attempt('-50,000', 1);
  await expectNotThrottled(page);
  await expectNegativeRefused(a, /amount/i);
  expectKept(a, WIPE, '3,00,000.00');
});

test('T-NFR-211 · Imprest › Amount sanctioned: three decimals', async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'finance'));
  await expectThreeDecimals(sanctioned(tenant, page, prj.id, testId));
  await expectNotThrottled(page);
});

test('T-NFR-212 · Imprest › Amount reconciled: Indian grouping and ₹ accepted', async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectAccepted(reconciled(tenant, page, prj.id, testId), GROUPING);
  await expectNotThrottled(page);
});

test('T-NFR-213 · Imprest › Amount reconciled: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectDecimalComma(reconciled(tenant, page, prj.id, testId), '2500,50', '25005000', '250050', /Amount/);
  await expectNotThrottled(page);
});

test('T-NFR-214 · Imprest › Amount reconciled: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectUnitWords(reconciled(tenant, page, prj.id, testId), [
    ['2.5 lakh', '25000000'],
    ['5,000/-', '500000'],
  ]);
  await expectNotThrottled(page);
});

test('T-NFR-215 · Imprest › Amount reconciled: negative', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  const a = await reconciled(tenant, page, prj.id, testId).attempt('-50,000', 1);
  await expectNotThrottled(page);
  expect(a.stored).toBeNull();
  // The only thing refusing a negative reconciliation is the CHECK `amount_reconciled >= 0`
  // (services/siteops/src/infrastructure/migrations/0038_site_controls.sql:68), and `reconcileImprest` words every CHECK
  // violation as "cannot exceed the sanctioned amount" (site-controls.ts:238): the wrong cause (CF-RG-103). The sign is
  // admitted by the contract (CF-RG-56); once it refuses it, the web client throws before sending (CF-PRJ-12).
  await bug(['CF-PRJ-18', 'CF-RG-103', 'CF-RG-56'], {
    symptom: async () => {
      // a crash is the contract-side refusal of the sign, thrown by the client before it sends: CF-PRJ-12
      if (a.seen.crashed) {
        expect(isOpen('CF-PRJ-12'), 'a crash is CF-PRJ-12 alone').toBe(true);
        return;
      }
      if (isOpen('CF-RG-56') && isOpen('CF-RG-103')) {
        expect(a.seen.refusal).toMatch(/^a reconciliation cannot exceed the sanctioned amount \(CONFLICT, request [^)]+\)$/);
      } else {
        // with CF-RG-56 fixed the CHECK is never reached, and with CF-RG-103 fixed it is not blamed on the sanction:
        // what every fix shares is a refusal with its code, and not that sentence
        expect(a.seen.refusal ?? '').toMatch(/\([A-Z_]+, request [^)]+\)$/);
        if (!isOpen('CF-RG-103')) expect(a.seen.refusal ?? '').not.toMatch(/cannot exceed/);
      }
    },
    fixed: async () => {
      if (a.seen.crashed) expect(isOpen('CF-PRJ-12'), 'a crash is CF-PRJ-12 alone').toBe(true);
      else {
        expect(`${a.seen.refusal ?? ''} ${a.seen.marked.join(' ')}`).toMatch(/amount/i);
        expect(a.seen.refusal ?? '').not.toMatch(/cannot exceed/);
      }
    },
  });
  expectKept(a, WIPE, '');
});

test('T-NFR-216 · Imprest › Amount reconciled: three decimals', async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectThreeDecimals(reconciled(tenant, page, prj.id, testId));
  await expectNotThrottled(page);
});

test('T-NFR-217 · Measurements › Quantity: accepted forms', async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectAccepted(measured(tenant, page, prj.id, testId), QUANTITIES);
  await expectNotThrottled(page);
});

test('T-NFR-218 · Measurements › Quantity: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectDecimalComma(measured(tenant, page, prj.id, testId), '12,5', '125000000', '12500000', /quantity/i);
  await expectNotThrottled(page);
});

test('T-NFR-219 · Measurements › Quantity: words and units (D-04)', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await expectUnitWords(measured(tenant, page, prj.id, testId), [
    ['12.5 sqft', '12500000'],
    ['1 lakh', '100000000000'],
  ]);
  await expectNotThrottled(page);
});

test('T-NFR-220 · Measurements › Quantity: negative', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  const a = await measured(tenant, page, prj.id, testId).attempt('-3', 1);
  await expectNotThrottled(page);
  expect(a.seen.crashed).toBe(false);
  expect(a.stored).toBeNull();
  // a minus on a quantity is said once, by the field (plainRefusal), whatever D-16's state
  await bug(['CF-PRJ-18', 'D-16'], {
    symptom: async () => {
      if (isOpen('D-16')) expect(a.seen.refusal).toBe('Quantity cannot be negative');
      else expect(a.seen.refusal ?? '').toMatch(/^Quantity\b.*negative/i);
    },
    fixed: async () => {
      // CF-PRJ-18 / D-16: the known sentence, exactly (plainRefusal: a minus on a quantity says "<Label> cannot be negative")
      expect(a.seen.refusal).toBe('Quantity cannot be negative');
    },
  });
  expectKept(a, WIPE, '');
});

test('T-NFR-221 · Measurements › Quantity: precision', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  const surface = measured(tenant, page, prj.id, testId);
  const ok = await surface.attempt('12.375', 1);
  expect(ok.seen.refusal).toBeNull();
  expect(ok.stored).toBe('12375000');
  const a = await surface.attempt('1.0000001', 2);
  await expectNotThrottled(page);
  expect(a.seen.crashed).toBe(false);
  expect(a.stored).toBeNull();
  await bug('D-16', {
    symptom: async () => {
      expect(a.seen.refusal).toBe('quantity: "1.0000001" has more precision than this field holds (6 decimal places)');
    },
    fixed: async () => {
      // D-16: the known sentence, exactly (plainRefusal: a quantity holds six places, and the sentence says so)
      expect(a.seen.refusal).toBe('Quantity: "1.0000001" has more precision than this field holds: at most 6 decimal places.');
    },
  });
  expect(await measurementsOf(tenant, prj.id).then((m) => m.length)).toBe(1);
});

test('T-NFR-247 · Measurements › Date: future', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const prj = await project(tenant, testId);
  const page = await asUser(userOf(tenant, 'director'));
  await controls(page, prj.id, measureForm, 'Record measurement');
  const form = measureForm(page);
  const day = isoDate(10, todayIST());
  await form.locator('#description').fill(uniqueName('Gypsum false ceiling', testId));
  await form.locator('#quantity').fill('12.5');
  await form.locator('#uom').selectOption('sqm'); // a choice since D-17 (fix-plan)
  await typeDate(form.locator('#measuredOn'), dmy(day));
  await form.locator('#signedByClient').fill('Mr. R. Deshpande (client PMC)');
  const seen = await pressAndSee(page, form, form.getByRole('button', { name: 'Record measurement', exact: true }));
  await expectNotThrottled(page);
  const rows = await measurementsOf(tenant, prj.id);
  await bug('D-13', {
    symptom: async () => {
      expect(seen.crashed).toBe(false);
      expect(seen.refusal).toBeNull();
      expect(rows.map((m) => m.measuredOn)).toEqual([day]);
    },
    fixed: async () => {
      expectDateRefused(seen, /measured on/i, 'CF-PRJ-12', ['CF-PRJ-18']);
      expect(rows).toEqual([]);
    },
  });
});
