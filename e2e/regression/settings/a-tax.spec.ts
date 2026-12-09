import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api, expectStatus } from '../support/api';
import { db, taxSetupVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { PROVISION_TIMEOUT, expectPlantedDay, plantEvening, card, formWith, makeVendor, principalIdOf, saved, userOf, workerTenant } from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET-102–104, 108–110: Tax — the three questions, the review, recording a
 * rate, and the vendors-without-tax-ids chip.
 *
 * Plan deviation: fixture `pool` → the worker tenant (`workerTenant`), because
 * the `b-*` tax rows (210–225) answer the same questions and record rates in
 * the pooled tenant at the same moment, and T-SET-110's chip counts every
 * active vendor in the tenant (review rule 5).
 */

test.describe.configure({ mode: 'default' });

let tenant: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await workerTenant();
});

const BUNDLING = { yes: 'Yes — one contract covers supply and installation', no: 'No — materials and labour are contracted separately' };
const TRANSPORTER = { yes: 'Yes — declarations are on file', no: 'No' };
const TURNOVER = { yes: 'Yes — above ten crore', no: 'No' };

async function putAnswers(bundling: boolean, transporter: boolean, turnover: boolean): Promise<void> {
  expectStatus(
    await api(userOf(tenant, 'admin')).put('/api/v1/settings/tax-setup', {
      expectedVersion: await taxSetupVersion(tenant.id),
      worksContractBundling: bundling,
      transporterPanDeclared: transporter,
      buyerTurnoverOver10Crore: turnover,
    }),
    200,
    'answer the tax questions',
  );
}

function answersForm(page: Page): Locator {
  return formWith(card(page, 'Three questions about your business'), 'Record the answers');
}

async function setup(): Promise<Record<string, unknown>> {
  return db.one(
    `SELECT works_contract_bundling, transporter_pan_declared, buyer_turnover_over_194q, answered_by, review_completed_at IS NOT NULL AS reviewed, review_completed_by
       FROM tenancy.tax_setup WHERE tenant_id = $1`,
    [tenant.id],
  );
}

function step(page: Page, n: number): Locator {
  return page.locator('ol.steps > li').nth(n - 1);
}

test('T-SET-102 · Tax: record the three answers', { tag: ['@bug'] }, async ({ asUser }) => {
  await putAnswers(false, false, true);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/tax');
  const form = answersForm(page);
  await formHydrated(form);
  await form.locator('[name="worksContractBundling"]').selectOption({ label: BUNDLING.yes });
  await form.locator('[name="transporterPanDeclared"]').selectOption({ label: TRANSPORTER.yes });
  await form.locator('[name="buyerTurnoverOver10Crore"]').selectOption({ label: TURNOVER.no });
  await form.getByRole('button', { name: 'Record the answers' }).click();
  await expect(saved(form)).toHaveText('Recorded. The answers are kept with who gave them and when.');
  const read = expectStatus(await api(userOf(tenant, 'admin')).get<{ answeredBy: string | null }>('/api/v1/settings/tax-setup'), 200, 'tax setup');
  // the day tax/page.tsx prints for answered_at, planted at yesterday 20:00 UTC (CF-RG-17)
  const days = await plantEvening(tenant.id, 'tenancy.tax_setup', 'answered_at', 'true', [], -1);
  await page.reload();
  await expectPlantedDay(
    (day) =>
      expect(card(page, 'Three questions about your business').locator('p.muted').first()).toHaveText(
        `Answered by ${read.answeredBy ?? 'somebody'} on ${day}. Change an answer and the review reopens.`,
      ),
    days,
  );
  await expect(step(page, 2)).toHaveClass('done');
  const f = answersForm(page);
  await formHydrated(f);
  await expect(f.locator('[name="worksContractBundling"]')).toHaveValue('yes');
  await expect(f.locator('[name="transporterPanDeclared"]')).toHaveValue('yes');
  await expect(f.locator('[name="buyerTurnoverOver10Crore"]')).toHaveValue('no');
  const row = await setup();
  expect(row).toMatchObject({
    works_contract_bundling: true,
    transporter_pan_declared: true,
    buyer_turnover_over_194q: false,
    answered_by: await principalIdOf(tenant, userOf(tenant, 'admin')),
  });
});

test('T-SET-103 · Tax: the answers snap back after "Recorded"', { tag: ['@bug'] }, async ({ asUser }) => {
  await putAnswers(true, true, false);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/tax');
  const form = answersForm(page);
  await formHydrated(form);
  await expect(form.locator('[name="worksContractBundling"]')).toHaveValue('yes');
  await form.locator('[name="worksContractBundling"]').selectOption({ label: BUNDLING.no });
  await form.getByRole('button', { name: 'Record the answers' }).click();
  await expect(saved(form)).toHaveText('Recorded. The answers are kept with who gave them and when.');
  // plainly: the first save wrote "No"
  expect((await setup())['works_contract_bundling']).toBe(false);
  const shownAfterSave = await form.locator('[name="worksContractBundling"]').inputValue();
  // without touching it, record again
  const second = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/settings/tax');
  await form.getByRole('button', { name: 'Record the answers' }).click();
  await second;
  const after = (await setup())['works_contract_bundling'];
  await expectNotThrottled(page);
  await bug('CF-MNY-03', {
    symptom: async () => {
      expect(shownAfterSave).toBe('yes');
      expect(after).toBe(true);
    },
    fixed: async () => {
      expect(shownAfterSave).toBe('no');
      expect(after).toBe(false);
      await page.reload();
      await expect(answersForm(page).locator('[name="worksContractBundling"]')).toHaveValue('no');
    },
  });
});

test('T-SET-104 · Tax: mark the review complete', { tag: ['@bug'] }, async ({ asUser }) => {
  // answered, and the review open (an answer changed reopens it)
  await putAnswers(false, true, false);
  await putAnswers(true, true, false);
  expect((await setup())['reviewed']).toBe(false);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/tax');
  const button = page.getByRole('button', { name: 'Mark the review complete' });
  await formHydrated(button);
  await button.click();
  // straight away: the step is ticked and the button gone — the action has answered and the page re-rendered
  await expect(step(page, 3)).toHaveClass('done');
  await expect(page.getByRole('button', { name: 'Mark the review complete' })).toHaveCount(0);
  const message = page.getByText('The review is marked complete. The rates stay provisional until a CA promotes them.', { exact: true });
  await expectNotThrottled(page);
  await bug('CF-RG-06', {
    // completing the review unmounts the form that holds its message (tax/page.tsx:
    // `reviewed || !answered ? null : <CompleteTaxReviewForm />`), so the confirmation never appears
    symptom: async () => {
      await expect(message).toHaveCount(0);
    },
    fixed: async () => {
      await expect(message).toHaveCount(1);
    },
  });
  const row = await setup();
  expect(row['reviewed']).toBe(true);
  expect(row['review_completed_by']).toBe(await principalIdOf(tenant, userOf(tenant, 'admin')));
  await page.reload();
  await expect(step(page, 3)).toHaveClass('done');
  await expect(page.getByRole('button', { name: 'Mark the review complete' })).toHaveCount(0);
});

function rateForm(page: Page): Locator {
  return formWith(card(page, 'Record a rate'), 'Record as provisional');
}

const RATE_MESSAGE =
  'Recorded as PROVISIONAL. Nothing computes with it. It becomes usable when a chartered accountant verifies it against a statute, which is not something this screen can do.';

async function recordRate(page: Page, key: string, payeeClass: string, rateBp: string, from: string): Promise<Locator> {
  await page.goto('/settings/tax');
  const form = rateForm(page);
  await formHydrated(form);
  await form.locator('[name="key"]').fill(key);
  await form.locator('[name="payeeClass"]').fill(payeeClass);
  await form.locator('[name="rateBp"]').fill(rateBp);
  await form.locator('[name="effectiveFrom"]').fill(from);
  await form.getByRole('button', { name: 'Record as provisional' }).click();
  return form;
}

test('T-SET-108 · Tax: record a rate', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  const form = await recordRate(page, 'tds_194c', 'individual_huf', '100', '2026-04-01');
  await expect(saved(form)).toBeVisible();
  await expectNotThrottled(page);
  await bug('CF-RG-09', {
    // "Nothing computes with it" is false on a stack with STATUTORY_OUTPUTS=draft, as this one is
    symptom: async () => {
      await expect(saved(form)).toHaveText(RATE_MESSAGE);
    },
    fixed: async () => {
      await expect(saved(form)).toHaveText(/^Recorded as PROVISIONAL\./);
      await expect(saved(form)).not.toContainText('Nothing computes with it');
    },
  });
  await page.reload();
  const rateRow = card(page, 'Rates that apply to everyone').locator('.taxrow').filter({ hasText: 'TDS on contractor payments (194C)' }).filter({ hasText: 'Individuals and HUFs' });
  await expect(rateRow).toHaveCount(1);
  await expect(rateRow.locator('.val')).toHaveText('1%');
  await expect(rateRow.locator('.pill')).toHaveText('Provisional');
  const rows = await db.many(
    `SELECT key, payee_class, rate_bp, effective_from::text AS effective_from, status, question_ref FROM finance.tax_rates WHERE tenant_id = $1 AND key = 'tds_194c' AND payee_class = 'individual_huf'`,
    [tenant.id],
  );
  expect(rows).toEqual([{ key: 'tds_194c', payee_class: 'individual_huf', rate_bp: 100, effective_from: '2026-04-01', status: 'provisional', question_ref: 'CA-05' }]);
});

test('T-SET-109 · Tax: the rate message contradicts the form', { tag: ['@bug'] }, async ({ asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  const form = await recordRate(page, 'tds_194j', 'technical', '200', '2026-04-01');
  await expect(saved(form)).toBeVisible();
  const hint = form.locator('p.hint');
  await expectNotThrottled(page);
  await bug(['CF-MNY-16', 'CF-RG-09'], {
    symptom: async () => {
      await expect(saved(form)).toHaveText(RATE_MESSAGE);
      await expect(hint).toHaveText(
        'Whatever is entered is stored as provisional. With drafts switched on, payments and invoices compute with it and say so; otherwise they are refused until a chartered accountant’s details promote it. That is not something this screen can do.',
      );
    },
    fixed: async () => {
      // the two agree: the message no longer says nothing computes while the hint says payments do
      const message = await saved(form).innerText();
      const hintText = await hint.innerText();
      expect(/Nothing computes with it/.test(message) && /compute with it/.test(hintText)).toBe(false);
    },
  });
});

test('T-SET-110 · Tax: the "No PAN or GSTIN" chip', async ({ asUser, testId }) => {
  await makeVendor(tenant, testId, 'Sri Venkateshwara Transport', false);
  const n = Number(
    await db.value(`SELECT count(*)::int FROM procurement.vendors WHERE tenant_id = $1 AND status = 'active' AND pan IS NULL AND gstin IS NULL`, [tenant.id]),
  );
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/tax');
  const chip = page.locator('header.pgh a.warn-chip');
  await expect(chip).toHaveText(`No PAN or GSTIN for ${String(n)} ${n === 1 ? 'vendor' : 'vendors'} — deducted at the higher rate`);
  await expect(chip).toHaveAttribute('href', '/vendors?status=active');
  await chip.click();
  await expect(page).toHaveURL(/\/vendors\?status=active$/);
});
