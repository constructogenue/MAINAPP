import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { uniqueName } from '../support/ids';
import { formHydrated } from '../support/hydration';
import { field, formBy, section, submitOf } from '../settings/_helpers-b';
import {
  GROUPING,
  expectAccepted,
  expectDecimalComma,
  expectKept,
  expectReadOrSaid,
  expectNegativeRefused,
  expectNotThrottled,
  pressAndSee,
  userOf,
  type Attempt,
  type Surface,
  type Tenant,
} from './_helpers-b2';

/**
 * T-NFR-197 to -201: Settings › Approval steps, the first stage's "signs alone up to, in rupees" (`ChainForm`, `saveChain`),
 * as `admin` (`manage_settings`; the page is Settings).
 *
 * - **Entity.** The rows edit the BOQ schedules chain, which no other part of this module or of the orders and site
 *   suites gates on, and the file runs in order on one worker: a save makes a new active chain, so two saves at once would
 *   read each other's. Each save carries a chain name of its own and the stored ceiling is read by that name.
 * - **Shown back.** The ceiling is drawn in the stage's input as `1,00,000.00`, without the rupee sign the plan writes; the
 *   surface adds the sign so the plan's text is compared whole.
 * - **Wipe.** A refused save resets the form to the saved chain (CF-CRM-09).
 */

test.describe.configure({ mode: 'default' });

/** The one sentence `saveChain` draws for any parser refusal while CF-RG-102 is open (`settings/actions.ts:166-167`). */
const CATCH_ALL = /^Stage "[^"]+" needs a rupee amount, or blank for no limit\.$/;

const TITLE = 'BOQ schedules';
const CEILING = 'Stage 1 signs alone up to, in rupees';

const chainForm = async (page: Page): Promise<Locator> => formBy(section(page, TITLE), 'Save chain');

function ceiling(tenant: Tenant, page: Page, testId: string): Surface {
  return {
    label: 'ceiling',
    success: null,
    async attempt(typed, n): Promise<Attempt> {
      const name = uniqueName(`BOQ sign-off ${String(n)}`, testId);
      await page.goto('/settings/approvals');
      const form = await chainForm(page);
      await formHydrated(submitOf(form));
      await field(form, 'name').fill(name);
      const input = form.getByLabel(CEILING, { exact: true });
      const before = await input.inputValue();
      await input.fill(typed);
      const seen = await pressAndSee(page, form, submitOf(form));
      const stored = await db.maybe(
        `SELECT s.approval_ceiling_paise::text AS c FROM workflow.approval_chains c
           JOIN workflow.approval_stages s ON s.chain_id = c.id AND s.tenant_id = c.tenant_id AND s.sequence = 1
          WHERE c.tenant_id = $1 AND c.entity_type = 'boq_schedule' AND c.name = $2`,
        [tenant.id, name],
      );
      return { typed, seen, stored: stored?.['c'] === undefined || stored['c'] === null ? null : String(stored['c']), kept: (await input.count()) === 0 ? null : await input.inputValue(), before };
    },
    async shown() {
      await page.reload();
      const form = await chainForm(page);
      return `₹${await form.getByLabel(CEILING, { exact: true }).inputValue()}`;
    },
  };
}

test('T-NFR-197 · Approval steps › Value ceiling: Indian grouping and ₹ accepted', async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  const s = ceiling(tenant, page, testId);
  await expectAccepted(s, GROUPING);
  await expectNotThrottled(page);
});

test('T-NFR-198 · Approval steps › Value ceiling: decimal comma (D-01)', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  // the form swallows the parser's reason while CF-RG-102 is open, so a refusal can only be its one sentence
  await expectDecimalComma(ceiling(tenant, page, testId), '2500,50', '25005000', '250050', /Stage|ceiling/i, { id: 'CF-RG-102', sentence: CATCH_ALL });
  await expectNotThrottled(page);
});

test('T-NFR-199 · Approval steps › Value ceiling: lakh and /- forms (D-04)', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  const s = ceiling(tenant, page, testId);
  // this form words every parser refusal as one sentence naming the stage, whatever the parser said (settings/actions.ts:166)
  const typedValues = [
    ['2.5 lakh', '25000000'],
    ['5,000/-', '500000'],
  ] as const;
  let n = 0;
  for (const [typed, stored] of typedValues) {
    n += 1;
    const a = await s.attempt(typed, n);
    await bug(['D-04', 'CF-RG-102'], {
      symptom: async () => {
        expect(a.seen.crashed).toBe(false);
        if (!isOpen('D-04')) {
          // D-04 is fixed: the typed form is read, or the refusal says what is accepted; CF-RG-102 can still swallow that reason
          if (a.stored === null && isOpen('CF-RG-102')) expect(a.seen.refusal).toMatch(CATCH_ALL);
          else expectReadOrSaid(a, stored);
          return;
        }
        expect(a.stored).toBeNull();
        // the parser says "is not a number"; the form draws that reason only once CF-RG-102 is fixed
        if (isOpen('CF-RG-102')) expect(a.seen.refusal).toMatch(CATCH_ALL);
        else expect(a.seen.refusal ?? '').toContain(`"${typed}" is not a number`);
      },
      fixed: async () => {
        expect(a.seen.crashed).toBe(false);
        expectReadOrSaid(a, stored);
      },
    });
  }
  await expectNotThrottled(page);
});

test('T-NFR-200 · Approval steps › Value ceiling: negative', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  const a = await ceiling(tenant, page, testId).attempt('-50,000', 1);
  await expectNotThrottled(page);
  await expectNegativeRefused(a, /ceiling|stage/i);
  expectKept(a, ['CF-CRM-09']);
});

test('T-NFR-201 · Approval steps › Value ceiling: three decimals', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  const a = await ceiling(tenant, page, testId).attempt('1000.555', 1);
  await expectNotThrottled(page);
  expect(a.seen.crashed).toBe(false);
  expect(a.stored).toBeNull();
  await bug('CF-RG-102', {
    symptom: async () => {
      expect(a.seen.refusal).toMatch(CATCH_ALL);
    },
    fixed: async () => {
      // the reason comes back: not the catch-all sentence, and the field named; the plain-words fix of D-16 may drop the count
      expect(a.seen.refusal ?? '').not.toMatch(CATCH_ALL);
      expect(a.seen.refusal ?? '').toMatch(/ceiling|signs alone/i);
      if (isOpen('D-16')) expect(a.seen.refusal ?? '').toContain('2 decimal places');
    },
  });
});
