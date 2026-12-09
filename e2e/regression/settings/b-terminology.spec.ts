import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db, type Row, terminologyRead } from '../support/db';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  PATH,
  UNREACHABLE,
  alertIn,
  crashInstance,
  crashThenReset,
  doubleSubmit,
  expectAnswered,
  formBy,
  n01,
  okIn,
  ownTenant,
  pressRefused,
  countOf,
  outsiderIds,
  section,
  submitOf,
  tamperValue,
  userOf,
} from './_helpers-b';

/**
 * T-SET: Settings › Terminology (`settings/terminology/page.tsx`, `TerminologyForm`, `saveTerminology`).
 * The `own` rows use the seeded own tenant (one per worker slot, so never two at once), reset to the first
 * word of every pair before each.
 */

const SAVED = 'Saved. The sidebar, the lists and the documents now use these words.';
const FIRST = { boq: 'BOQ', variation: 'Variation', dailyReport: 'Daily report', vendor: 'Vendor' } as const;

async function termForm(page: Page): Promise<Locator> {
  return formBy(section(page, 'Four pairs'), 'Save');
}

const radio = (form: Locator, key: string, word: string) => form.locator(`input[type="radio"][name="${key}"][value="${word}"]`);

async function words(tenantId: string): Promise<Row[]> {
  return db.many(`SELECT term_key, word, changed_by FROM tenancy.terminology WHERE tenant_id = $1 ORDER BY term_key`, [tenantId]);
}

async function reset(tenant: Tenant): Promise<void> {
  expectStatus(await api(userOf(tenant, 'admin')).put('/api/v1/settings/terminology', { read: await terminologyRead(tenant.id), ...FIRST }), [200, 204], 'reset the words');
}

async function checked(form: Locator): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(FIRST)) out[key] = await form.locator(`input[type="radio"][name="${key}"]:checked`).getAttribute('value') ?? '';
  return out;
}

test('T-SET-226 · E2 terminology: a word not in the pair', { tag: ['@bug'] }, async ({ asUser }) => {
  const own = await ownTenant();
  await reset(own);
  const before = await words(own.id);
  const page = await asUser(userOf(own, 'admin'));
  await page.goto(PATH.terminology);
  const form = await termForm(page);
  const estimate = radio(form, 'boq', 'Estimate');
  await estimate.check();
  // tampered after it is checked: the locator matches on the value it is about to lose
  await tamperValue(estimate, 'Bill of materials');
  expect(await form.locator('input[name="boq"]:checked').getAttribute('value')).toBe('Bill of materials');
  await submitOf(form).click();
  // the contract's enum refuses the word before the request is sent
  await crashInstance(page, form, {
    refusal: 'boq',
    unchanged: async () => {
      expect(await words(own.id)).toEqual(before);
    },
  });
});

test('T-SET-227 · E4 terminology: without `manage_settings`', { tag: ['@bug'] }, async ({ tenant, as, apiAs }) => {
  const now = expectStatus(await apiAs('admin').get<Record<string, string | null>>('/api/v1/settings/terminology'), 200, 'read the words');
  const body = { boq: now['boq'] ?? 'BOQ', variation: now['variation'] ?? 'Variation', dailyReport: now['dailyReport'] ?? 'Daily report', vendor: now['vendor'] ?? 'Vendor' };
  for (const role of ['finance', 'zero'] as const) {
    const res = await apiAs(role).put('/api/v1/settings/terminology', { read: await terminologyRead(tenant.id), ...body });
    expect(res.status, `${role}: PUT /api/v1/settings/terminology`).toBe(403);
  }
  for (const role of ['finance', 'zero'] as const) {
    const page = await as(role);
    await n01(page, PATH.terminology, 'Save', 'Refused', async (form) => {
      await pressRefused(page, form);
    });
  }
  expect(await countOf(`SELECT count(*)::int FROM tenancy.terminology WHERE tenant_id = $1 AND changed_by = ANY($2::uuid[])`, [tenant.id, await outsiderIds(tenant)])).toBe(0);
});

test('T-SET-228 · E5 terminology: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.terminology);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.locator('input[type="radio"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
});

test('T-SET-229 · E6 terminology: two editors', { tag: ['@bug'] }, async ({ asUser }) => {
  const own = await ownTenant();
  await reset(own);
  const a = await asUser(userOf(own, 'admin'));
  const b = await asUser(userOf(own, 'director'));
  await a.goto(PATH.terminology);
  await b.goto(PATH.terminology);
  const formA = await termForm(a);
  const formB = await termForm(b);
  await radio(formA, 'vendor', 'Supplier').check();
  await submitOf(formA).click();
  await expect(okIn(formA)).toHaveText(SAVED);
  await radio(formB, 'boq', 'Estimate').check();
  await submitOf(formB).click();
  await expectAnswered(b, formB);
  const stored = Object.fromEntries((await words(own.id)).map((r) => [r['term_key'], r['word']]));
  await bug('CF-RG-07', {
    // B's stale page sends all four pairs, and its "Vendor" resets A's "Supplier"
    symptom: async () => {
      await expect(okIn(formB)).toHaveText(SAVED);
      expect(stored).toEqual({ ...FIRST, boq: 'Estimate' });
      await a.reload();
      expect(await checked(await termForm(a))).toEqual({ ...FIRST, boq: 'Estimate' });
    },
    fixed: async () => {
      await expect(alertIn(formB)).toContainText('Nothing was saved.');
      expect(stored).toEqual({ ...FIRST, vendor: 'Supplier' });
      await a.reload();
      expect(await checked(await termForm(a))).toEqual({ ...FIRST, vendor: 'Supplier' });
    },
  });
});

test('T-SET-230 · E7 terminology: a double click', async ({ asUser }) => {
  const own = await ownTenant();
  await reset(own);
  const page = await asUser(userOf(own, 'admin'));
  await page.goto(PATH.terminology);
  const form = await termForm(page);
  await radio(form, 'boq', 'Estimate').check();
  const sent = await doubleSubmit(page, form, PATH.terminology, 'Saving…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toHaveText(SAVED);
  expect(sent()).toBe(1);
  const rows = await words(own.id);
  expect(rows.map((r) => [r['term_key'], r['word']])).toEqual([
    ['boq', 'Estimate'],
    ['dailyReport', 'Daily report'],
    ['variation', 'Variation'],
    ['vendor', 'Vendor'],
  ]);
  await page.reload();
  expect(await checked(await termForm(page))).toEqual({ ...FIRST, boq: 'Estimate' });
  await expect(section(page, 'Four pairs').locator('.card-h')).toContainText('Chosen · ');
});

test('T-SET-231 · E8 terminology: a refusal resets the choice', { tag: ['@bug'] }, async ({ asUser }) => {
  const own = await ownTenant();
  await reset(own);
  const page = await asUser(userOf(own, 'admin'));
  await page.goto(PATH.terminology);
  const form = await termForm(page);
  await radio(form, 'vendor', 'Supplier').check();
  const estimate = radio(form, 'boq', 'Estimate');
  await estimate.check();
  await tamperValue(estimate, 'Bill of materials');
  expect(await form.locator('input[name="boq"]:checked').getAttribute('value')).toBe('Bill of materials');
  const before = await words(own.id);
  await submitOf(form).click();
  // the plan's trigger, a word outside its pair, fails the contract's enum: root cause 3
  await crashThenReset(page, form, {
    refusal: 'boq',
    unchanged: async () => {
      expect(await words(own.id)).toEqual(before);
    },
    read: async () => form.locator('input[name="vendor"]:checked').getAttribute('value'),
    reset: 'Vendor',
    typed: 'Supplier',
  });
});
