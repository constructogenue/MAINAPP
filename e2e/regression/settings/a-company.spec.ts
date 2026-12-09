import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api, expectStatus } from '../support/api';
import { db, companyVersion, operationalVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import { gstin } from '../support/ids';
import type { Tenant } from '../support/tenants';
import { ERROR_PAGE, PROVISION_TIMEOUT, card, formWith, principalIdOf, refused, saved, userOf, workerTenant } from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET-096–101: Company — the registered details (CTL-292) and the
 * operational defaults (CTL-293).
 *
 * Plan deviation: fixture `pool` → the worker tenant (`workerTenant`), because
 * the `b-*` company rows (194–207) save the same profile and defaults in the
 * pooled tenant at the same moment, and "every field holds what was typed"
 * cannot hold under a concurrent save.
 */

test.describe.configure({ mode: 'default' });

let tenant: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await workerTenant();
});

function detailsForm(page: Page): Locator {
  return formWith(card(page, 'Registered details'), 'Save these details');
}
function defaultsForm(page: Page): Locator {
  return formWith(card(page, 'Operational defaults'), 'Save defaults');
}

/** A Karnataka GSTIN with a valid check digit; its PAN is characters 3–12. */
function karnatakaGstin(seed: string): { gstin: string; pan: string } {
  const g = gstin(`${tenant.slug}:${seed}`, '29');
  return { gstin: g, pan: g.slice(2, 12) };
}

const TYPED = {
  cin: 'U45200KA2019PTC123456',
  tan: 'BLRB12345C',
  address: '4th Floor, Prestige Obelisk, Kasturba Road, Bengaluru 560001',
  phone: '+91 80 4123 4567',
  email: 'accounts@navapath-interiors.example',
  website: '',
  bankName: 'HDFC Bank',
  bankBranch: 'MG Road',
  bankIfsc: 'HDFC0001234',
  documentFooter: 'Subject to Bengaluru jurisdiction',
};

async function putProfile(ids: { gstin: string; pan: string }): Promise<void> {
  expectStatus(await api(userOf(tenant, 'admin')).put('/api/v1/settings/company', { expectedVersion: await companyVersion(tenant.id), ...TYPED, ...ids }), [200, 204], 'save the company profile');
}

async function putDefaults(poTerms: string, crmStaleDays: number | null): Promise<void> {
  expectStatus(await api(userOf(tenant, 'admin')).put('/api/v1/settings/operational', { expectedVersion: await operationalVersion(tenant.id), poTerms, crmStaleDays }), [200, 204], 'save the defaults');
}

test('T-SET-096 · Company: save the registered details', async ({ asUser, testId }) => {
  const ids = karnatakaGstin(testId);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/company');
  const form = detailsForm(page);
  await formHydrated(form);
  const values: Record<string, string> = { gstin: ids.gstin, pan: ids.pan, ...TYPED };
  for (const [name, value] of Object.entries(values)) await form.locator(`[name="${name}"]`).fill(value);
  await form.getByRole('button', { name: 'Save these details' }).click();
  await expect(saved(form)).toHaveText('Saved. These print on every document raised from now on.');
  await page.reload();
  await expect(card(page, 'Registered details').locator('.pill')).toHaveText('4 of 4 supplied');
  for (const [name, value] of Object.entries(values)) await expect(detailsForm(page).locator(`[name="${name}"]`), name).toHaveValue(value);
  const row = await db.one(
    `SELECT gstin, pan, cin, tan, address, phone, email, bank_name, bank_branch, bank_ifsc, document_footer, updated_by FROM tenancy.company_profile WHERE tenant_id = $1`,
    [tenant.id],
  );
  expect(row).toEqual({
    gstin: ids.gstin,
    pan: ids.pan,
    cin: TYPED.cin,
    tan: TYPED.tan,
    address: TYPED.address,
    phone: TYPED.phone,
    email: TYPED.email,
    bank_name: TYPED.bankName,
    bank_branch: TYPED.bankBranch,
    bank_ifsc: TYPED.bankIfsc,
    document_footer: TYPED.documentFooter,
    updated_by: await principalIdOf(tenant, userOf(tenant, 'admin')),
  });
});

test('T-SET-097 · Company: a GSTIN or PAN in lower case is stored upper-case', async ({ asUser, testId }) => {
  // Restated from the plan's `bug:CF-MNY-16` (its step 3): the contract upper-cases before it tests
  // (`blankOr`, packages/contracts/src/api/tenancy.ts:70-74), so a lower-case GSTIN or PAN is accepted.
  const stored = karnatakaGstin(`${testId}:stored`);
  await putProfile(stored);
  const typed = karnatakaGstin(`${testId}:typed`);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/company');
  const form = detailsForm(page);
  await formHydrated(form);
  await form.locator('[name="gstin"]').fill(typed.gstin.toLowerCase());
  await form.locator('[name="pan"]').fill(typed.pan.toLowerCase());
  await form.getByRole('button', { name: 'Save these details' }).click();
  await expect(saved(form)).toHaveText('Saved. These print on every document raised from now on.');
  await expect(refused(form)).toHaveCount(0);
  expect(await db.one(`SELECT gstin, pan FROM tenancy.company_profile WHERE tenant_id = $1`, [tenant.id])).toEqual({ gstin: typed.gstin, pan: typed.pan });
  await page.reload();
  await expect(detailsForm(page).locator('[name="gstin"]')).toHaveValue(typed.gstin);
  await expect(detailsForm(page).locator('[name="pan"]')).toHaveValue(typed.pan);
});

test('T-SET-098 · Company: the page promises a signatory it has no field for', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await putProfile(karnatakaGstin(`${testId}:signatory`));
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/company');
  const sub = page.locator('header.pgh p.ps');
  // the form is drawn before its labels are read: `allInnerTexts` does not wait, and read before the page has rendered it
  // reads none (found failing so, 2026-11-24)
  await expect(detailsForm(page).getByRole('button', { name: 'Save these details', exact: true })).toBeVisible();
  const labels = await detailsForm(page).locator('label').allInnerTexts();
  await expectNotThrottled(page);
  await bug('N-17', {
    symptom: async () => {
      await expect(sub).toHaveText('The firm’s legal identity — name, address, PAN, the signatory.');
      expect(labels.filter((l) => /signator/i.test(l))).toEqual([]);
    },
    fixed: async () => {
      // the page promises a signatory and now has the field for it
      await expect(sub).toContainText('the signatory');
      expect(labels.filter((l) => /signator/i.test(l))).toHaveLength(1);
      expect(labels.find((l) => /signator/i.test(l))).toContain('Authorised signatory');
      // N-17-DOC: the hint says what it prints on, and since when
      await expect(detailsForm(page).getByText('Who signs for the firm, as it should read: Rekha Iyer, Director. Printed above “Authorised signatory” on purchase orders, and on tax invoices raised from now on.', { exact: true })).toHaveCount(1);
      const form = detailsForm(page);
      await formHydrated(form);
      await form.locator('[name="signatory"]').fill('Anand Rao, Director');
      await form.getByRole('button', { name: 'Save these details' }).click();
      await expect(saved(form)).toHaveText('Saved. These print on every document raised from now on.');
      expect(await db.value(`SELECT signatory FROM tenancy.company_profile WHERE tenant_id = $1`, [tenant.id])).toBe('Anand Rao, Director');
      await page.reload();
      await expect(detailsForm(page).locator('[name="signatory"]')).toHaveValue('Anand Rao, Director');
    },
  });
});

test('T-SET-099 · Company: save the operational defaults', async ({ asUser }) => {
  await putDefaults('', null);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/company');
  const form = defaultsForm(page);
  await formHydrated(form);
  await form.locator('[name="poTerms"]').fill('50% advance, balance on delivery');
  await form.locator('[name="crmStaleDays"]').fill('30');
  await form.getByRole('button', { name: 'Save defaults' }).click();
  await expect(saved(form)).toHaveText('Saved. An opportunity with no activity for 30 days is stale.');
  await page.reload();
  await expect(defaultsForm(page).locator('[name="poTerms"]')).toHaveValue('50% advance, balance on delivery');
  await expect(defaultsForm(page).locator('[name="crmStaleDays"]')).toHaveValue('30');
  expect(await db.one(`SELECT po_terms, crm_stale_days FROM tenancy.operational_defaults WHERE tenant_id = $1`, [tenant.id])).toEqual({
    po_terms: '50% advance, balance on delivery',
    crm_stale_days: 30,
  });
});

test('T-SET-100 · Company: clear the stale rule', async ({ asUser }) => {
  await putDefaults('50% advance, balance on delivery', 30);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/company');
  const form = defaultsForm(page);
  await formHydrated(form);
  await expect(form.locator('[name="crmStaleDays"]')).toHaveValue('30');
  await form.locator('[name="crmStaleDays"]').fill('');
  await form.getByRole('button', { name: 'Save defaults' }).click();
  await expect(saved(form)).toHaveText('Saved. No staleness rule — nothing is marked neglected.');
  await page.reload();
  await expect(defaultsForm(page).locator('[name="crmStaleDays"]')).toHaveValue('');
  expect(await db.value(`SELECT crm_stale_days FROM tenancy.operational_defaults WHERE tenant_id = $1`, [tenant.id])).toBeNull();
});

test('T-SET-101 · Company: `1e3` in stale days crashes the page', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(30_000); // plan: a crash row
  await putDefaults('50% advance, balance on delivery', 30);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/company');
  const form = defaultsForm(page);
  await formHydrated(form);
  await form.locator('[name="crmStaleDays"]').fill('1e3');
  await form.getByRole('button', { name: 'Save defaults' }).click();
  await expect(page.getByText(ERROR_PAGE).or(refused(form)).first()).toBeVisible();
  const after = await db.one(`SELECT po_terms, crm_stale_days FROM tenancy.operational_defaults WHERE tenant_id = $1`, [tenant.id]);
  await expectNotThrottled(page);
  await bug('CF-MNY-11', {
    symptom: async () => {
      await expect(page.getByText(ERROR_PAGE)).toBeVisible();
      expect(after).toEqual({ po_terms: '50% advance, balance on delivery', crm_stale_days: 30 });
    },
    fixed: async () => {
      await expect(refused(form).locator('strong.t')).toHaveText('The stale rule has to be a whole number of days.');
      expect(after).toEqual({ po_terms: '50% advance, balance on delivery', crm_stale_days: 30 });
    },
  });
});
