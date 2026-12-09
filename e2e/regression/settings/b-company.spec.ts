import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db, type Row, companyVersion, operationalVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import { gstinWithBadCheck, gstin as makeGstin } from '../support/ids';
import type { Tenant } from '../support/tenants';
import {
  ERROR_PAGE,
  PATH,
  UNREACHABLE,
  alertIn,
  forceText,
  crashInstance,
  crashThenReset,
  doubleSubmit,
  expectAnswered,
  field,
  formBy,
  mineTenant,
  n01,
  okIn,
  pressRefused,
  countOf,
  outsiderIds,
  section,
  submitOf,
  userOf,
  waitAnswered,
  tid,
} from './_helpers-b';

/**
 * T-SET: Settings › Company (`settings/company/page.tsx`, `CompanyProfileForm`,
 * `OperationalDefaultsForm`, `saveCompanyProfile`, `saveOperationalDefaults`).
 *
 * Plan deviation for every row that reads the stored record (194, 195, 198–202,
 * 205–207): `pool` → the worker's own tenant, because T-SET-096–101 save the
 * pool's company record and defaults at the same time, and "unchanged" is
 * asserted exactly against the row as it was before.
 */

const SAVED = 'Saved. These print on every document raised from now on.';

async function profileForm(page: Page): Promise<Locator> {
  return formBy(section(page, 'Registered details'), 'Save these details');
}

async function defaultsForm(page: Page): Promise<Locator> {
  return formBy(section(page, 'Operational defaults'), 'Save defaults');
}

async function profile(tenantId: string): Promise<Row | undefined> {
  return db.maybe(
    `SELECT gstin, pan, cin, tan, address, phone, email, website, bank_name, bank_branch, bank_ifsc, document_footer, updated_by, updated_at::text AS updated
       FROM tenancy.company_profile WHERE tenant_id = $1`,
    [tenantId],
  );
}

async function defaults(tenantId: string): Promise<Row | undefined> {
  return db.maybe(`SELECT po_terms, crm_stale_days, updated_by, updated_at::text AS updated FROM tenancy.operational_defaults WHERE tenant_id = $1`, [
    tenantId,
  ]);
}

async function setDefaults(tenant: Tenant, poTerms: string, crmStaleDays: number | null): Promise<void> {
  expectStatus(await api(userOf(tenant, 'admin')).put('/api/v1/settings/operational', { expectedVersion: await operationalVersion(tenant.id), poTerms, crmStaleDays }), [200, 204], 'set defaults');
}

test('T-SET-194 · E2 company: a GSTIN with a wrong check digit, and a malformed PAN', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const bad = gstinWithBadCheck(`${tid(testId)}:gstin`);
  let before = await profile(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.company);
  let form = await profileForm(page);
  await field(form, 'gstin').fill(bad);
  await submitOf(form).click();
  await expectAnswered(page, form);
  // The check digit is shape-valid, so it reaches the server, which never checks it: logged as D-05.
  const accepted = (await okIn(form).count()) === 1;
  const stored = (await profile(mine.id))?.['gstin'];
  await bug('D-05', {
    symptom: async () => {
      expect(accepted, 'the GSTIN with a wrong check digit is saved').toBe(true);
      expect(stored).toBe(bad);
      await page.reload();
      await expect(field(await profileForm(page), 'gstin')).toHaveValue(bad);
    },
    fixed: async () => {
      expect(accepted).toBe(false);
      await expect(alertIn(form)).toContainText('GSTIN');
      expect(stored).toBe(before?.['gstin'] ?? undefined);
      await page.reload();
      await expect(field(await profileForm(page), 'gstin')).toHaveValue(String(before?.['gstin'] ?? ''));
    },
  });

  before = await profile(mine.id);
  await page.goto(PATH.company);
  form = await profileForm(page);
  await field(form, 'pan').fill('ABCDE12345');
  await submitOf(form).click();
  // `saveCompanyProfileInput.pan` is a regex the contract checks before sending
  await crashInstance(page, form, {
    refusal: 'PAN',
    kept: async () => {
      expect(await field(form, 'pan').inputValue()).toBe('ABCDE12345');
    },
    unchanged: async () => {
      expect(await profile(mine.id)).toEqual(before);
    },
  });
});

test('T-SET-195 · E3 company: a 16-character GSTIN, and a very long address', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const g16 = `${makeGstin(`${tid(testId)}:16`)}X`;
  const address = `4th Floor, Prestige Obelisk, Kasturba Road, Bengaluru 560001. ${'Near Chinnaswamy Stadium. '.repeat(80)}`.slice(0, 2000);
  expect(g16).toHaveLength(16);
  expect(address).toHaveLength(2000);
  const before = await profile(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  for (const [name, value, refusal] of [
    ['gstin', g16, 'GSTIN'],
    ['address', address, 'address'],
  ] as const) {
    await page.goto(PATH.company);
    const form = await profileForm(page);
    await field(form, name).fill(value);
    await submitOf(form).click();
    // GSTIN is a regex and address is max 1000 in `saveCompanyProfileInput`: both checked by the contract before sending
    await crashInstance(page, form, {
      refusal,
      kept: async () => {
        expect(await field(form, name).inputValue()).toBe(value);
      },
      unchanged: async () => {
        expect(await profile(mine.id)).toEqual(before);
      },
    });
  }
});

test('T-SET-196 · E4 company: without `manage_settings`', { tag: ['@bug'] }, async ({ tenant, as, apiAs }) => {
  const now = expectStatus(await apiAs('admin').get<Record<string, string | null>>('/api/v1/settings/company'), 200, 'read company');
  const body = Object.fromEntries(
    ['gstin', 'pan', 'cin', 'tan', 'address', 'phone', 'email', 'website', 'bankName', 'bankBranch', 'bankIfsc', 'documentFooter'].map((k) => [k, now[k] ?? '']),
  );
  for (const role of ['finance', 'zero'] as const) {
    const res = await apiAs(role).put('/api/v1/settings/company', { ...body, expectedVersion: await companyVersion(tenant.id) });
    expect(res.status, `${role}: PUT /api/v1/settings/company`).toBe(403);
  }
  for (const role of ['finance', 'zero'] as const) {
    const page = await as(role);
    await n01(page, PATH.company, 'Save these details', 'Refused', async (form) => {
      await pressRefused(page, form);
    });
  }
  expect(await countOf(`SELECT count(*)::int FROM tenancy.company_profile WHERE tenant_id = $1 AND updated_by = ANY($2::uuid[])`, [tenant.id, await outsiderIds(tenant)])).toBe(0);
});

test('T-SET-197 · E5 company: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.company);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save these details' })).toHaveCount(0);
});

test('T-SET-198 · E6 company: two editors', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  const oldPhone = String((await profile(mine.id))?.['phone'] ?? '');
  const a = await asUser(userOf(mine, 'admin'));
  const b = await asUser(userOf(mine, 'director'));
  await a.goto(PATH.company);
  await b.goto(PATH.company);
  const formA = await profileForm(a);
  const formB = await profileForm(b);
  const phone = `+91 80 4123 ${String(Date.now() % 10_000).padStart(4, '0')}`;
  await field(formA, 'phone').fill(phone);
  await submitOf(formA).click();
  await expect(okIn(formA)).toHaveText(SAVED);
  await field(formB, 'address').fill('4th Floor, Prestige Obelisk, Kasturba Road, Bengaluru 560001');
  await submitOf(formB).click();
  await expectAnswered(b, formB);
  const stored = await profile(mine.id);
  const address = '4th Floor, Prestige Obelisk, Kasturba Road, Bengaluru 560001';
  await bug('CF-RG-07', {
    // B's stale page still held the old phone; its whole-record save writes it back over A's
    symptom: async () => {
      await expect(okIn(formB)).toHaveText(SAVED);
      expect({ phone: stored?.['phone'], address: stored?.['address'] }).toEqual({ phone: oldPhone, address });
      await a.reload();
      await expect(field(await profileForm(a), 'phone')).toHaveValue(oldPhone);
    },
    fixed: async () => {
      await expect(alertIn(formB)).toContainText('Nothing was saved.');
      expect(stored?.['phone']).toBe(phone);
      await a.reload();
      await expect(field(await profileForm(a), 'phone')).toHaveValue(phone);
    },
  });
});

test('T-SET-199 · E7 company: a double click', async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await profile(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.company);
  const form = await profileForm(page);
  await field(form, 'bankName').fill('HDFC Bank');
  await field(form, 'bankBranch').fill('MG Road');
  const sent = await doubleSubmit(page, form, PATH.company, 'Saving…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toHaveText(SAVED);
  expect(sent()).toBe(1);
  expect(Number(await db.value(`SELECT count(*)::int FROM tenancy.company_profile WHERE tenant_id = $1`, [mine.id]))).toBe(1);
  const after = await profile(mine.id);
  expect(after?.['updated']).not.toBe(before?.['updated'] ?? null);
  expect(after?.['bank_name']).toBe('HDFC Bank');
  await page.reload();
  await expect(field(await profileForm(page), 'bankBranch')).toHaveValue('MG Road');
});

test('T-SET-200 · E8 company: a refused save wipes twelve fields', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.company);
  const form = await profileForm(page);
  const typed: Record<string, string> = {
    gstin: makeGstin(`${tid(testId)}:200`),
    pan: 'ABCDE12345',
    cin: 'U45200KA2019PTC123456',
    tan: 'BLRB12345C',
    address: '4th Floor, Prestige Obelisk, Kasturba Road, Bengaluru 560001',
    phone: '+91 80 4123 4567',
    email: 'accounts@navapath-interiors.example',
    website: 'https://navapath-interiors.example',
    bankName: 'HDFC Bank',
    bankBranch: 'MG Road',
    bankIfsc: 'HDFC0001234',
    documentFooter: 'Subject to Bengaluru jurisdiction',
  };
  const stored: Record<string, string> = {};
  for (const name of Object.keys(typed)) stored[name] = await field(form, name).inputValue();
  for (const [name, value] of Object.entries(typed)) await field(form, name).fill(value);
  const before = await profile(mine.id);
  await submitOf(form).click();
  // the plan's trigger, PAN "ABCDE12345", fails `saveCompanyProfileInput.pan`: root cause 3
  await crashThenReset(page, form, {
    refusal: 'PAN',
    unchanged: async () => {
      expect(await profile(mine.id)).toEqual(before);
    },
    read: async () => {
      const now: Record<string, string> = {};
      for (const name of Object.keys(typed)) now[name] = await field(form, name).inputValue();
      return now;
    },
    reset: stored,
    typed,
  });
});

test('T-SET-201 · E2 defaults: stale days as a word', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await defaults(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.company);
  const form = await defaultsForm(page);
  await forceText(field(form, 'crmStaleDays'), 'thirty'); // forced past `type=number`
  await submitOf(form).click();
  await waitAnswered(page, form);
  const crashed = (await page.getByText(ERROR_PAGE).count()) > 0;
  // `parseWholeNumber("thirty")` throws, and the action's `=== null` check never fires: CF-MNY-11's mechanism
  await bug('CF-MNY-11', {
    symptom: async () => {
      expect(crashed, "Next's error page").toBe(true);
    },
    fixed: async () => {
      expect(crashed).toBe(false);
      await expect(alertIn(form)).toContainText('The stale rule has to be a whole number of days.');
    },
  });
  expect(await defaults(mine.id)).toEqual(before);
});

test('T-SET-202 · E3 defaults: 0 and 366', async ({ asUser }) => {
  const mine = await mineTenant();
  const before = await defaults(mine.id);
  const page = await asUser(userOf(mine, 'admin'));
  for (const value of ['0', '366']) {
    await page.goto(PATH.company);
    const form = await defaultsForm(page);
    await field(form, 'crmStaleDays').fill(value);
    await submitOf(form).click();
    await expectAnswered(page, form);
    await expect(alertIn(form)).toContainText('A stale rule is between 1 and 365 days.');
    await expect(alertIn(form)).toContainText('Nothing was saved.');
    expect(await defaults(mine.id)).toEqual(before);
  }
});

test('T-SET-203 · E4 defaults: without `manage_settings`', { tag: ['@bug'] }, async ({ tenant, as, apiAs }) => {
  const now = expectStatus(await apiAs('admin').get<{ poTerms: string; crmStaleDays: number | null }>('/api/v1/settings/operational'), 200, 'read defaults');
  for (const role of ['finance', 'zero'] as const) {
    const res = await apiAs(role).put('/api/v1/settings/operational', { expectedVersion: await operationalVersion(tenant.id), poTerms: now.poTerms, crmStaleDays: now.crmStaleDays });
    expect(res.status, `${role}: PUT /api/v1/settings/operational`).toBe(403);
  }
  for (const role of ['finance', 'zero'] as const) {
    const page = await as(role);
    await n01(page, PATH.company, 'Save defaults', 'Refused', async (form) => {
      await pressRefused(page, form);
    });
  }
  expect(await countOf(`SELECT count(*)::int FROM tenancy.operational_defaults WHERE tenant_id = $1 AND updated_by = ANY($2::uuid[])`, [tenant.id, await outsiderIds(tenant)])).toBe(0);
});

test('T-SET-204 · E5 defaults: the defaults read fails', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.company);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save defaults' })).toHaveCount(0);
  await expect(page.locator('form')).toHaveCount(0);
});

test('T-SET-205 · E6 defaults: two editors', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  await setDefaults(mine, '50% advance, balance on delivery', null);
  const a = await asUser(userOf(mine, 'admin'));
  const b = await asUser(userOf(mine, 'director'));
  await a.goto(PATH.company);
  await b.goto(PATH.company);
  const formA = await defaultsForm(a);
  const formB = await defaultsForm(b);
  await field(formA, 'crmStaleDays').fill('30');
  await submitOf(formA).click();
  await expect(okIn(formA)).toHaveText('Saved. An opportunity with no activity for 30 days is stale.');
  await field(formB, 'poTerms').fill('40% advance, 60% on delivery');
  await submitOf(formB).click();
  await expectAnswered(b, formB);
  const stored = await defaults(mine.id);
  await bug('CF-RG-07', {
    // B's stale page still had the days empty; its save resets A's 30 days to no rule
    symptom: async () => {
      await expect(okIn(formB)).toHaveText('Saved. No staleness rule — nothing is marked neglected.');
      expect({ terms: stored?.['po_terms'], days: stored?.['crm_stale_days'] }).toEqual({ terms: '40% advance, 60% on delivery', days: null });
      await a.reload();
      const reloaded = await defaultsForm(a);
      expect({ terms: await field(reloaded, 'poTerms').inputValue(), days: await field(reloaded, 'crmStaleDays').inputValue() }).toEqual({
        terms: '40% advance, 60% on delivery',
        days: '',
      });
    },
    fixed: async () => {
      await expect(alertIn(formB)).toContainText('Nothing was saved.');
      expect({ terms: stored?.['po_terms'], days: stored?.['crm_stale_days'] }).toEqual({ terms: '50% advance, balance on delivery', days: 30 });
      await a.reload();
      const reloaded = await defaultsForm(a);
      expect({ terms: await field(reloaded, 'poTerms').inputValue(), days: await field(reloaded, 'crmStaleDays').inputValue() }).toEqual({
        terms: '50% advance, balance on delivery',
        days: '30',
      });
    },
  });
});

test('T-SET-206 · E7 defaults: a double click', async ({ asUser }) => {
  const mine = await mineTenant();
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.company);
  const form = await defaultsForm(page);
  await field(form, 'crmStaleDays').fill('45');
  const sent = await doubleSubmit(page, form, PATH.company, 'Saving…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toHaveText('Saved. An opportunity with no activity for 45 days is stale.');
  expect(sent()).toBe(1);
  expect(Number(await db.value(`SELECT count(*)::int FROM tenancy.operational_defaults WHERE tenant_id = $1`, [mine.id]))).toBe(1);
  expect((await defaults(mine.id))?.['crm_stale_days']).toBe(45);
  await page.reload();
  await expect(field(await defaultsForm(page), 'crmStaleDays')).toHaveValue('45');
});

test('T-SET-207 · E8 defaults: a refusal wipes the terms', { tag: ['@bug'] }, async ({ asUser }) => {
  const mine = await mineTenant();
  await setDefaults(mine, '50% advance, balance on delivery', null);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.company);
  const form = await defaultsForm(page);
  await field(form, 'poTerms').fill('30% advance, 60% on delivery, 10% after snag list');
  await field(form, 'crmStaleDays').fill('0');
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A stale rule is between 1 and 365 days.');
  const terms = await field(form, 'poTerms').inputValue();
  await bug('CF-CRM-09', {
    symptom: async () => {
      expect(terms).toBe('50% advance, balance on delivery');
    },
    fixed: async () => {
      expect(terms).toBe('30% advance, 60% on delivery, 10% after snag list');
    },
  });
});
