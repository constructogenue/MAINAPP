import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { RUN } from '../support/env';
import { formHydrated } from '../support/hydration';
import { gstin, gstinWithBadCheck, pan, uniqueCode, uniqueName } from '../support/ids';
import { bug, isOpen } from '../support/known-bugs';
import { PROVISION, makeVendor, ownTenantOnce } from '../orders/_helpers';
import {
  detailsForm,
  open,
  openRegister,
  registerButton,
  registerForm,
  fillRegister,
  searchVendors,
  vendorListRow,
  vendorRow,
  vendorsWithCode,
} from '../vendors/_helpers';
import { field, formBy, section, submitOf } from '../settings/_helpers-b';
import {
  devanagari,
  expectDrawnAsText,
  expectNotThrottled,
  expectRefusedNaming,
  expectVerbatim,
  long205,
  markup,
  pressAndSee,
  userOf,
  type Seen,
  type Tenant,
  type TextSurface,
} from './_helpers-b2';

/**
 * T-NFR-251 to -268: GSTIN and PAN, and the legal name, on Vendors › Register vendor, a vendor's Edit and Settings › Company.
 *
 * Roles: the vendor rows run as `director`, the company rows as `admin` (`manage_settings`).
 *
 * **Plan deviations written once.**
 * - **The GSTIN and PAN** are generated with a valid check digit and the PAN inside the GSTIN (`support/ids.ts`), for
 *   state 27, in place of the plan's literal `27AABCS1234Q1Z5` (the register is per tenant and a literal would be one vendor
 *   registered twice). The "spaces" case spaces the generated GSTIN the way the plan's is (2, 5, 4, 4 characters).
 * - **Statuses.** The plan names CF-PTL-09 for a GSTIN with spaces and passes a malformed PAN. Both are refused by the contract's
 *   regex, which the web client applies before it sends (`packages/contracts/src/api/client.ts:152`), so both crash the
 *   page today: CF-PRJ-12, as T-VEN-020 and -023 and T-SET-194 pin it. The rows assert that, and the plan's refusal as the
 *   fixed branch.
 * - **Company.** The company profile of the pooled tenant is read by the money world of another part of this module, so the
 *   company rows run in a tenant of the worker's own.
 * - **Legal name, 205 characters.** The contract holds a vendor name to 200 (`purchase-orders.ts` `createVendorInput`), so a
 *   longer one crashes the page (CF-PRJ-12), where the plan's status names CF-PTL-09.
 * - **Wipe.** A refused vendor form resets (CF-PO-12) and the company form too (CF-CRM-09).
 */

const own = ownTenantOnce('b2-company', ['admin']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await own();
});

interface Ids {
  readonly gstin: string | null;
  readonly pan: string | null;
}

interface IdAttempt {
  readonly seen: Seen;
  /** What the record holds after the submit, or null when the submit made no record. */
  readonly stored: Ids | null;
  /** What it held before (null for a register, which has no record yet). */
  readonly before: Ids | null;
  /** The typed GSTIN and PAN as the form holds them after the answer, or null when the page is gone. */
  readonly kept: Ids | null;
}

interface IdSurface {
  /** Type `g` and `p` once, as a fresh page load. */
  attempt(g: string, p: string): Promise<IdAttempt>;
  /** After a reload, what the form draws (a screen that draws the record), or null. */
  shown?(): Promise<Ids>;
  /** The form wipe that bears on this screen. */
  readonly wipe: string;
}

const ids = (g: string | null, p: string | null): Ids => ({ gstin: g, pan: p });

// ---------------------------------------------------------------- the three --

function registerIds(tenant: Tenant, page: Page, testId: string): IdSurface {
  return {
    wipe: 'CF-PO-12',
    async attempt(g, p) {
      const code = uniqueCode('NFV', testId, 40);
      await openRegister(page);
      await fillRegister(page, { code, name: uniqueName('M/s. Himanil Air Systems', testId), gstin: g, pan: p });
      const seen = await pressAndSee(page, registerForm(page), registerButton(page));
      const row = (await vendorsWithCode(tenant, code))[0];
      const f = registerForm(page);
      const kept = seen.crashed || (await f.count()) === 0 ? null : ids(await f.getByLabel('GSTIN', { exact: true }).inputValue(), await f.getByLabel('PAN', { exact: true }).inputValue());
      return { seen, stored: row === undefined ? null : ids(row.gstin, row.pan), before: null, kept };
    },
  };
}

function editIds(tenant: Tenant, page: Page, testId: string): IdSurface {
  const made = makeVendor(tenant, testId, 'Himanil Air Systems', { state: '27' });
  return {
    wipe: 'CF-PO-12',
    async attempt(g, p) {
      const v = await made;
      const before = await vendorRow(tenant, v.id);
      await open(page, `/vendors/${v.id}`);
      const f = detailsForm(page);
      const save = f.getByRole('button', { name: 'Save vendor', exact: true });
      await formHydrated(save);
      await f.getByLabel('GSTIN', { exact: true }).fill(g);
      await f.getByLabel('PAN', { exact: true }).fill(p);
      const seen = await pressAndSee(page, f, save);
      const after = await vendorRow(tenant, v.id);
      const kept = seen.crashed || (await f.count()) === 0 ? null : ids(await f.getByLabel('GSTIN', { exact: true }).inputValue(), await f.getByLabel('PAN', { exact: true }).inputValue());
      return { seen, stored: ids(after.gstin, after.pan), before: ids(before.gstin, before.pan), kept };
    },
    async shown() {
      const v = await made;
      await open(page, `/vendors/${v.id}`);
      const f = detailsForm(page);
      return ids(await f.getByLabel('GSTIN', { exact: true }).inputValue(), await f.getByLabel('PAN', { exact: true }).inputValue());
    },
  };
}

async function profile(tenant: Tenant): Promise<Ids> {
  const row = await db.maybe(`SELECT gstin, pan FROM tenancy.company_profile WHERE tenant_id = $1`, [tenant.id]);
  return ids(row?.['gstin'] === undefined || row['gstin'] === null ? null : String(row['gstin']), row?.['pan'] === undefined || row['pan'] === null ? null : String(row['pan']));
}

const companyForm = async (page: Page): Promise<Locator> => formBy(section(page, 'Registered details'), 'Save these details');

function companyIds(tenant: Tenant, page: Page): IdSurface {
  return {
    wipe: 'CF-CRM-09',
    async attempt(g, p) {
      const before = await profile(tenant);
      await page.goto('/settings/company');
      const f = await companyForm(page);
      await formHydrated(submitOf(f));
      await field(f, 'gstin').fill(g);
      await field(f, 'pan').fill(p);
      const seen = await pressAndSee(page, f, submitOf(f));
      const kept = seen.crashed || (await f.count()) === 0 ? null : ids(await field(f, 'gstin').inputValue(), await field(f, 'pan').inputValue());
      return { seen, stored: await profile(tenant), before, kept };
    },
    async shown() {
      await page.goto('/settings/company');
      const f = await companyForm(page);
      return ids(await field(f, 'gstin').inputValue(), await field(f, 'pan').inputValue());
    },
  };
}

// ----------------------------------------------------------------- the cases --

/**
 * A refusal in the fix's words. Its fix answers VALIDATION_FAILED with the words in `details`, which a form does not print
 * while CF-PRJ-18 is open: then only the refusal's shape and code are asserted.
 */
function expectWords(a: IdAttempt, words: string): void {
  expect(a.seen.refusal, 'a refusal is drawn').not.toBeNull();
  // the contract's refusal names its field; only what the server refused can go unnamed, as long as CF-PRJ-18 is open
  const fromServer = /\([A-Z_]+, request [^)]+\)$/.test(a.seen.refusal ?? '');
  if (!(fromServer && isOpen('CF-PRJ-18'))) expect(`${a.seen.refusal ?? ''} ${a.seen.marked.join(' ')}`).toContain(words);
}

const seedOf = (testId: string): string => `${testId}:${RUN}`;

/** "valid GSTIN and PAN, lower case": saved, upper-cased. */
async function lowerCase(s: IdSurface, testId: string): Promise<void> {
  const g = gstin(seedOf(testId), '27', 'F');
  const p = g.slice(2, 12);
  const a = await s.attempt(g.toLowerCase(), p.toLowerCase());
  expect(a.seen.crashed, 'the page did not crash').toBe(false);
  expect(a.seen.refusal, 'nothing is refused').toBeNull();
  expect(a.stored, 'stored upper-cased').toEqual(ids(g, p));
  if (s.shown !== undefined) expect(await s.shown(), 'drawn upper-cased after a reload').toEqual(ids(g, p));
}

/** D-05: a wrong check digit is accepted today; the fix refuses it ("check digit does not match"). */
async function wrongCheckDigit(s: IdSurface, testId: string): Promise<void> {
  const bad = gstinWithBadCheck(seedOf(testId), '27');
  const p = bad.slice(2, 12);
  const a = await s.attempt(bad, p);
  await bug('D-05', {
    symptom: async () => {
      expect(a.seen.refusal, 'nothing is refused').toBeNull();
      expect(a.stored).toEqual(ids(bad, p));
    },
    fixed: async () => {
      // a rule in the contract is parsed by the client first, so while CF-PRJ-12 is open the page may crash; a fix in the
      // action or the server refuses in words instead. A crash is accepted only while CF-PRJ-12 is open.
      if (a.seen.crashed) expect(isOpen('CF-PRJ-12'), 'a crash is CF-PRJ-12 alone').toBe(true);
      else expectWords(a, 'check digit does not match');
      expect(a.stored).toEqual(a.before);
    },
  });
}

/** D-05: the GSTIN's PAN part and the PAN typed disagree; accepted today. */
async function disagree(s: IdSurface, testId: string): Promise<void> {
  const g = gstin(seedOf(testId), '27', 'F');
  const other = pan(`${seedOf(testId)}:other`, 'F');
  expect(other).not.toBe(g.slice(2, 12));
  const a = await s.attempt(g, other);
  await bug('D-05', {
    symptom: async () => {
      expect(a.seen.refusal, 'nothing is refused').toBeNull();
      expect(a.stored).toEqual(ids(g, other));
    },
    fixed: async () => {
      if (a.seen.crashed) expect(isOpen('CF-PRJ-12'), 'a crash is CF-PRJ-12 alone').toBe(true);
      else expectWords(a, `the GSTIN belongs to PAN ${g.slice(2, 12)}`);
      expect(a.stored).toEqual(a.before);
    },
  });
}

/** D-05: a GSTIN typed with spaces; today the contract's regex refuses it on the client and the page crashes (CF-PRJ-12). */
async function spaces(s: IdSurface, testId: string): Promise<void> {
  const g = gstin(seedOf(testId), '27', 'F');
  const spaced = `${g.slice(0, 2)} ${g.slice(2, 7)} ${g.slice(7, 11)} ${g.slice(11)}`;
  const p = g.slice(2, 12);
  const a = await s.attempt(spaced, p);
  await bug('D-05', {
    symptom: async () => {
      // the contract refuses it before it is sent, naming the field (CF-PRJ-12 closed)
      expectWords(a, 'not a valid GSTIN');
      expect(a.stored).toEqual(a.before);
    },
    fixed: async () => {
      expect(a.seen.crashed).toBe(false);
      expect(a.seen.refusal).toBeNull();
      expect(a.stored, 'normalised').toEqual(ids(g, p));
    },
  });
}

/** A malformed PAN: refused by the contract's regex on the client, which crashes the page today (CF-PRJ-12). */
async function malformedPan(s: IdSurface, testId: string): Promise<void> {
  const g = gstin(seedOf(testId), '27', 'F');
  const a = await s.attempt(g, 'AABC1234Q');
  await bug('CF-PRJ-12', {
    symptom: async () => {
      expect(a.seen.crashed, "Next's error page").toBe(true);
      expect(a.stored).toEqual(a.before);
    },
    fixed: async () => {
      expectRefusedNaming(a.seen, /PAN/);
      expect(a.stored).toEqual(a.before);
      const reset = ids(a.before?.gstin ?? '', a.before?.pan ?? '');
      expect(a.kept, 'typed values kept, or reset while the form wipe is open').toEqual(isOpen(s.wipe) ? reset : ids(g, 'AABC1234Q'));
    },
  });
}

// --------------------------------------------------------------- the rows --

test('T-NFR-251 · Vendors › Register vendor: valid GSTIN and PAN, lower case', async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await lowerCase(registerIds(tenant, page, testId), testId);
  await expectNotThrottled(page);
});

test('T-NFR-252 · Vendors › Register vendor: GSTIN check digit wrong', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await wrongCheckDigit(registerIds(tenant, page, testId), testId);
  await expectNotThrottled(page);
});

test('T-NFR-253 · Vendors › Register vendor: GSTIN and PAN disagree', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await disagree(registerIds(tenant, page, testId), testId);
  await expectNotThrottled(page);
});

test('T-NFR-254 · Vendors › Register vendor: GSTIN with spaces', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await spaces(registerIds(tenant, page, testId), testId);
  await expectNotThrottled(page);
});

test('T-NFR-255 · Vendors › Register vendor: PAN malformed', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await malformedPan(registerIds(tenant, page, testId), testId);
  await expectNotThrottled(page);
});

test('T-NFR-256 · A vendor › Edit: valid GSTIN and PAN, lower case', async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await lowerCase(editIds(tenant, page, testId), testId);
  await expectNotThrottled(page);
});

test('T-NFR-257 · A vendor › Edit: GSTIN check digit wrong', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await wrongCheckDigit(editIds(tenant, page, testId), testId);
  await expectNotThrottled(page);
});

test('T-NFR-258 · A vendor › Edit: GSTIN and PAN disagree', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await disagree(editIds(tenant, page, testId), testId);
  await expectNotThrottled(page);
});

test('T-NFR-259 · A vendor › Edit: GSTIN with spaces', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await spaces(editIds(tenant, page, testId), testId);
  await expectNotThrottled(page);
});

test('T-NFR-260 · A vendor › Edit: PAN malformed', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await malformedPan(editIds(tenant, page, testId), testId);
  await expectNotThrottled(page);
});

test('T-NFR-261 · Settings › Company: valid GSTIN and PAN, lower case', async ({ asUser, testId }) => {
  const t = await own();
  const page = await asUser(userOf(t, 'admin'));
  await lowerCase(companyIds(t, page), testId);
  await expectNotThrottled(page);
});

test('T-NFR-262 · Settings › Company: GSTIN check digit wrong', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await own();
  const page = await asUser(userOf(t, 'admin'));
  await wrongCheckDigit(companyIds(t, page), testId);
  await expectNotThrottled(page);
});

test('T-NFR-263 · Settings › Company: GSTIN and PAN disagree', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await own();
  const page = await asUser(userOf(t, 'admin'));
  await disagree(companyIds(t, page), testId);
  await expectNotThrottled(page);
});

test('T-NFR-264 · Settings › Company: GSTIN with spaces', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await own();
  const page = await asUser(userOf(t, 'admin'));
  await spaces(companyIds(t, page), testId);
  await expectNotThrottled(page);
});

test('T-NFR-265 · Settings › Company: PAN malformed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await own();
  const page = await asUser(userOf(t, 'admin'));
  await malformedPan(companyIds(t, page), testId);
  await expectNotThrottled(page);
});

// ------------------------------------------------------------ the legal name --

function legalName(tenant: Tenant, page: Page, testId: string): TextSurface {
  const code = uniqueCode('NFN', testId, 40);
  return {
    async attempt(typed) {
      await openRegister(page);
      await fillRegister(page, { code, name: typed });
      const seen = await pressAndSee(page, registerForm(page), registerButton(page));
      const row = (await vendorsWithCode(tenant, code))[0];
      const input = registerForm(page).getByLabel('Legal name', { exact: true });
      return { seen, stored: row?.name ?? null, kept: seen.crashed || (await input.count()) === 0 ? null : await input.inputValue() };
    },
    async shown(typed) {
      await open(page, '/vendors');
      await searchVendors(page, typed);
      return vendorListRow(page, typed).getByRole('link', { name: typed, exact: true });
    },
    async found(term, typed) {
      await open(page, '/vendors');
      await searchVendors(page, term);
      await expect(vendorListRow(page, typed), `searching "${term}" lists the vendor`).toHaveCount(1);
      return true;
    },
  };
}

test('T-NFR-266 · Vendors › Name: Devanagari and emoji', async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await expectVerbatim(legalName(tenant, page, testId), devanagari(testId));
  await expectNotThrottled(page);
});

test('T-NFR-267 · Vendors › Name: apostrophes, ampersand, quotes', async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  await expectDrawnAsText(legalName(tenant, page, testId), markup(testId));
  await expectNotThrottled(page);
});

test('T-NFR-268 · Vendors › Name: 205 characters', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  const page = await asUser(userOf(tenant, 'director'));
  const typed = long205(testId);
  expect(typed).toHaveLength(205);
  const a = await legalName(tenant, page, testId).attempt(typed);
  await expectNotThrottled(page);
  expect(a.stored, 'a 205-character name is never stored (the contract holds 200)').toBeNull();
  await bug('CF-PRJ-12', {
    symptom: async () => {
      expect(a.seen.crashed, "the page is replaced by Next's error page").toBe(true);
    },
    fixed: async () => {
      expectRefusedNaming(a.seen, /name/i);
      expect(a.kept).toBe(isOpen('CF-PO-12') ? '' : typed);
    },
  });
});
