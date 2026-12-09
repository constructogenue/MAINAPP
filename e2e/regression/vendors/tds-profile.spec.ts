import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import {
  PROVISION,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  VENDORS,
  acknowledgedBill,
  asApi,
  NO_PERMISSION_MESSAGE,
  NO_PERMISSION_NOTICE,
  expectPageRefused,
  refusalOf,
  watchPosts,
  bug,
  confirmationOf,
  expectApiNotThrottled,
  expectCrashPage,
  expectFieldRefused,
  expectNotThrottled,
  fact,
  formHydrated,
  h1,
  isOpen,
  open,
  ownTenantOnce,
  ownVendor,
  payBill,
  payTenantOf,
  paymentOfBill,
  press,
  setTds,
  tdsForm,
  userOf,
  vendorRow,
  type VendorRef,
} from './_helpers';
import { vendorVersion } from '../support/db';

/**
 * T-VEN-051…062: the vendor's TDS profile (section, kind, PAN status, constitution) on `/vendors/[id]`, and
 * T-VEN-057, which pays a bill to a vendor whose PAN and recorded constitution disagree.
 *
 * Statutory figures are provisional until the CA sign-off (ADR-0014): what is asserted is what the plan prints today.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('vendors-tds', ['admin', 'proc', 'finance', 'accountant', 'sales', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const HAS_NAME = 'M/s. Himanil Air Systems Private Limited';

/** `vHAS`: a company's PAN (4th character C), Karnataka. */
const has = async (testId: string, key = ''): Promise<{ t: Awaited<ReturnType<typeof tenantOf>>; v: VendorRef }> => {
  const t = await tenantOf();
  return { t, v: await ownVendor(t, testId, HAS_NAME, { key, holder: 'C', state: '29' }) };
};

const SECTIONS = {
  none: 'None — nothing is deducted',
  '194C': '194C — contractor',
  '194I': '194I — rent',
  '194J': '194J — professional or technical fees',
} as const;
const KINDS = {
  none: 'Not applicable',
  plant: 'Rent — plant, machinery or equipment',
  professional: 'Fees — professional services',
} as const;

const saveButton = (page: Page): Locator => tdsForm(page).getByRole('button', { name: 'Save tax details', exact: true });
const select = (page: Page, label: string): Locator => tdsForm(page).getByLabel(label, { exact: true });

async function openTds(page: Page, id: string): Promise<void> {
  await open(page, `/vendors/${id}`);
  await expect(h1(page)).toBeVisible();
  await formHydrated(saveButton(page));
}

interface Choice {
  section?: keyof typeof SECTIONS;
  kind?: keyof typeof KINDS;
  pan?: 'Operative' | 'Inoperative — treated as no PAN';
  constitution?: string;
}

async function choose(page: Page, c: Choice): Promise<void> {
  if (c.section !== undefined) await select(page, 'Section').selectOption({ label: SECTIONS[c.section] });
  if (c.kind !== undefined) await select(page, 'Kind — rent and fees only').selectOption({ label: KINDS[c.kind] });
  if (c.pan !== undefined) await select(page, 'PAN status').selectOption({ label: c.pan });
  if (c.constitution !== undefined) await select(page, 'Constitution').selectOption({ label: c.constitution });
}

const saved = (section: string): string => `Saved. Payments to this vendor are deducted under ${section}, at the provisional rate.`;

test('T-VEN-051 · TDS profile 194C, company: saved and shown', async ({ asUser, testId }) => {
  const { t, v } = await has(testId);
  const page = await asUser(userOf(t, 'finance'));
  await openTds(page, v.id);
  await choose(page, { section: '194C', kind: 'none', pan: 'Operative', constitution: 'Company' });
  await press(page, saveButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(tdsForm(page))).toHaveText(saved('194C'));
  const row = await vendorRow(t, v.id);
  expect([row.tdsSection, row.tdsPayeeClass, row.panInoperative, row.constitution, row.version]).toEqual(['194C', null, false, 'company', 2]);
  await expect(fact(page, 'Deducted under')).toHaveText('194C');
  await page.reload();
  await expect(fact(page, 'Deducted under')).toHaveText('194C');
  await expect(select(page, 'Section')).toHaveValue('194C');
  await expect(select(page, 'Constitution')).toHaveValue('company');
});

test('T-VEN-052 · 194J professional and 194I plant are accepted with their kinds', async ({ asUser, testId }) => {
  const { t, v } = await has(testId, 'sfb');
  const page = await asUser(userOf(t, 'finance'));
  await openTds(page, v.id);
  await choose(page, { section: '194J', kind: 'professional' });
  await press(page, saveButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(tdsForm(page))).toHaveText(saved('194J'));
  let row = await vendorRow(t, v.id);
  expect([row.tdsSection, row.tdsPayeeClass, row.version]).toEqual(['194J', 'professional', 2]);
  // every choice is made again: what the selects read after a save is T-VEN-062's question
  await choose(page, { section: '194I', kind: 'plant' });
  await press(page, saveButton(page));
  await expect(confirmationOf(tdsForm(page))).toHaveText(saved('194I'));
  row = await vendorRow(t, v.id);
  expect([row.tdsSection, row.tdsPayeeClass, row.version]).toEqual(['194I', 'plant_machinery', 3]);
});

test('T-VEN-053 · Section None clears the deduction', async ({ asUser, testId }) => {
  const { t, v } = await has(testId);
  await setTds(asApi(userOf(t, 'finance')), v.id, { tdsSection: '194C', constitution: 'company' });
  const page = await asUser(userOf(t, 'finance'));
  await openTds(page, v.id);
  await expect(fact(page, 'Deducted under')).toHaveText('194C');
  await choose(page, { section: 'none' });
  await press(page, saveButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(tdsForm(page))).toHaveText('Saved. Nothing is deducted from payments to this vendor.');
  expect((await vendorRow(t, v.id)).tdsSection).toBeNull();
  await expect(fact(page, 'Deducted under')).toHaveText('Not set');
  await page.reload();
  await expect(fact(page, 'Deducted under')).toHaveText('Not set');
});

test('T-VEN-054 · PAN status Inoperative is stored', async ({ asUser, testId }) => {
  const { t, v } = await has(testId);
  await setTds(asApi(userOf(t, 'finance')), v.id, { tdsSection: '194C', constitution: 'company' });
  const page = await asUser(userOf(t, 'finance'));
  await openTds(page, v.id);
  await choose(page, { section: '194C', pan: 'Inoperative — treated as no PAN' });
  await press(page, saveButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(tdsForm(page))).toHaveText(saved('194C'));
  expect((await vendorRow(t, v.id)).panInoperative).toBe(true);
  await page.reload();
  await expect(select(page, 'PAN status')).toHaveValue('inoperative');
});

test('T-VEN-055 · E2: a kind that does not match the section crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await has(testId);
  await setTds(asApi(userOf(t, 'finance')), v.id, { tdsSection: '194C', constitution: 'company' });
  const before = await vendorRow(t, v.id);
  const page = await asUser(userOf(t, 'finance'));
  const refusal = 'Rent (194I) needs plant or building, fees (194J) technical or professional, and no other section takes a kind.';
  for (const c of [
    { section: '194J', kind: 'none' },
    { section: '194C', kind: 'plant' },
  ] as const) {
    await openTds(page, v.id);
    await choose(page, c);
    await press(page, saveButton(page));
    await expectNotThrottled(page);
    await bug('CF-PRJ-12', {
      symptom: async () => {
        // the refine runs in the client's own parse, which throws before anything is sent
        await expectCrashPage(page);
      },
      fixed: async () => {
        await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
        await expectFieldRefused(tdsForm(page), 'Kind — rent and fees only', refusal);
      },
    });
  }
  expect(await vendorRow(t, v.id)).toEqual(before);
  // the server refuses the same body in words, naming the field
  await expectApiNotThrottled();
  for (const body of [
    { tdsSection: '194J', tdsPayeeClass: null },
    { tdsSection: '194C', tdsPayeeClass: 'plant_machinery' },
  ]) {
    const res = await asApi(userOf(t, 'finance')).put<{ code: string; message: string; details?: Array<{ path: string; reason: string }> }>(`${VENDORS}/${v.id}/tds-profile`, { ...body, panInoperative: false, constitution: 'company', expectedVersion: await vendorVersion(v.id) });
    expect(res.status, res.text).toBe(400);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
    expect(res.body.details?.map((d) => [d.path, d.reason])).toEqual([['tdsPayeeClass', refusal]]);
  }
  expect(await vendorRow(t, v.id)).toEqual(before);
});

test('T-VEN-056 · A PAN that contradicts the constitution raises a warning', async ({ asUser, testId }) => {
  const { t, v } = await has(testId);
  const page = await asUser(userOf(t, 'finance'));
  await openTds(page, v.id);
  await expect(page.getByText('The PAN reads differently')).toHaveCount(0);
  await choose(page, { section: '194C', constitution: 'Individual' });
  await press(page, saveButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(tdsForm(page)).first()).toHaveText(saved('194C'));
  const warning = page.locator('main .notice.warn');
  await expect(warning.locator('.t')).toHaveText('The PAN reads differently');
  const text = 'The PAN’s fourth character reads as a company, and the vendor is recorded as an individual. The recorded constitution decides the 194C rate — check which is right.';
  await expect(warning.locator('p')).toHaveText(text);
  await page.reload();
  await expect(warning.locator('p')).toHaveText(text);
  const api = expectStatus(await asApi(userOf(t, 'finance')).get<{ constitution: string; constitutionFromPan: string; constitutionMismatch: boolean }>(`${VENDORS}/${v.id}`), 200, 'get vendor');
  expect([api.constitution, api.constitutionFromPan, api.constitutionMismatch]).toEqual(['individual', 'company', true]);
});

test('T-VEN-057 · The constitution mismatch never blocks a payment', { tag: ['@bug'] }, async ({ testId }) => {
  const t = await payTenantOf();
  const v = await ownVendor(t, testId, HAS_NAME, { holder: 'C', state: '29' });
  // 194C recorded as an individual, on a company's PAN: the mismatch
  await setTds(asApi(userOf(t, 'finance')), v.id, { tdsSection: '194C', constitution: 'individual' });
  const mismatch = expectStatus(await asApi(userOf(t, 'finance')).get<{ constitutionMismatch: boolean }>(`${VENDORS}/${v.id}`), 200, 'get vendor');
  expect(mismatch.constitutionMismatch).toBe(true);
  // an approved order, a bill of ₹1,18,000.00 (₹1,00,000.00 before GST) sent by the vendor and acknowledged
  const bill = await acknowledgedBill(t, v, { description: 'Gypsum partition and false ceiling, as per BOQ', taxable: '10000000', gst: '1800000', billNumber: `VB/${testId}/1` });
  await expectApiNotThrottled();
  const paid = await payBill(t, bill.id, `UTR ${testId}`);
  await bug('RPT-D-18', {
    symptom: async () => {
      expect(paid.status, paid.text).toBe(201);
      const row = await paymentOfBill(t, bill.id);
      expect([row?.section, row?.payeeClass, row?.rateBp, row?.tds, row?.taxable]).toEqual(['194C', 'individual_huf', 100, '100000', '10000000']);
    },
    fixed: async () => {
      // the plan names no status or message for the block (the CA's M2.5 rule): a refusal, and no payment
      expect([400, 409]).toContain(paid.status);
      expect(await paymentOfBill(t, bill.id)).toBeNull();
    },
  });
});

test('T-VEN-058 · E4: any staff login can change a vendor\'s tax profile', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  for (const role of ['sales', 'zero'] as const) {
    const v = await ownVendor(t, testId, HAS_NAME, { key: role, holder: 'C', state: '29' });
    const page = await asUser(userOf(t, role));
    await open(page, `/vendors/${v.id}`);
    await expectNotThrottled(page);
    await bug('N-01', {
      symptom: async () => {
        await expect(saveButton(page), role).toBeVisible();
      },
      fixed: async () => {
        await expectPageRefused(page, role, [v.name]);
        await expect(saveButton(page), role).toHaveCount(0);
      },
    });
    if (isOpen('N-01')) {
      await formHydrated(saveButton(page));
      await choose(page, { section: '194C', constitution: 'Company' });
      await press(page, saveButton(page));
      await bug('RPT-B-1', {
        symptom: async () => {
          await expect(confirmationOf(tdsForm(page)), role).toHaveText(saved('194C'));
          expect((await vendorRow(t, v.id)).tdsSection, role).toBe('194C');
        },
        fixed: async () => {
          await expect(refusalOf(tdsForm(page)).locator('.t'), role).toHaveText(NO_PERMISSION_NOTICE);
          expect((await vendorRow(t, v.id)).tdsSection, role).toBeNull();
        },
      });
    }
    await expectApiNotThrottled();
    const other = await ownVendor(t, testId, HAS_NAME, { key: `${role}api`, holder: 'C', state: '29' });
    const res = await asApi(userOf(t, role)).put<{ code?: string; message?: string }>(`${VENDORS}/${other.id}/tds-profile`, { expectedVersion: await vendorVersion(other.id), tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution: 'company' });
    // the refusal an API write by a role without the grant (or without the module) gets once fixed
    const refused = async (): Promise<void> => {
      expect(res.status, role).toBe(403);
      expect(res.body.code, role).toBe('FORBIDDEN');
      expect(res.body.message, role).toMatch(NO_PERMISSION_MESSAGE);
      expect((await vendorRow(t, other.id)).tdsSection, role).toBeNull();
    };
    await bug('RPT-B-1', {
      symptom: async () => {
        // N-01's Expected also refuses writes in a module not held: if N-01 closes first these roles are refused
        // here already. That branch is unobserved (N-01 is open).
        if (!isOpen('N-01')) {
          await refused();
          return;
        }
        expect(res.status, role).toBe(200);
        expect((await vendorRow(t, other.id)).tdsSection, role).toBe('194C');
      },
      fixed: refused,
    });
  }
});

test('T-VEN-059 · E5: the tax form with the API down', async ({ asUser, testId }) => {
  const { t, v } = await has(testId);
  const page = await asUser(userOf(t, 'finance'), 'web', { dead: true });
  await page.goto(`/vendors/${v.id}`);
  await expect(page.locator('main .empty b.es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(page.locator('main .empty p').first()).toContainText(UNREACHABLE_BODY);
  await expect(tdsForm(page)).toHaveCount(0);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
});

test('T-VEN-060 · E6: a stale tax-profile save is refused', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await has(testId);
  const a = await asUser(userOf(t, 'finance'));
  const b = await asUser(userOf(t, 'finance'));
  await openTds(a, v.id);
  await openTds(b, v.id);
  await choose(a, { section: '194C', constitution: 'Company' });
  await press(a, saveButton(a));
  await expect(confirmationOf(tdsForm(a))).toHaveText(saved('194C'));
  await choose(b, { section: '194J', kind: 'professional', constitution: 'Company' });
  await press(b, saveButton(b));
  await expectNotThrottled(b);
  const row = await vendorRow(t, v.id);
  await bug('CF-RG-63', {
    symptom: async () => {
      // no version is sent or checked: the stale tab's save is accepted and overwrites the other
      await expect(confirmationOf(tdsForm(b))).toHaveText(saved('194J'));
      expect([row.tdsSection, row.tdsPayeeClass, row.version]).toEqual(['194J', 'professional', 3]);
    },
    fixed: async () => {
      await expect(tdsForm(b).getByRole('alert').locator('.t')).toHaveText(/^this vendor was modified by someone else \(expected version 1, found 2\) \(CONFLICT, request [^)]+\)$/);
      expect([row.tdsSection, row.tdsPayeeClass, row.version]).toEqual(['194C', null, 2]);
    },
  });
});

test('T-VEN-061 · E7: a double click on Save tax details writes one outcome', async ({ asUser, testId }) => {
  const { t, v } = await has(testId);
  const page = await asUser(userOf(t, 'finance'));
  await openTds(page, v.id);
  await choose(page, { section: '194C', constitution: 'Company' });
  const posts = watchPosts(page);
  await page.route(
    (url) => url.pathname === `/vendors/${v.id}`,
    async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 1000));
      await route.continue();
    },
  );
  await saveButton(page).dblclick();
  await expect(tdsForm(page).getByRole('button', { name: 'Saving…' })).toBeDisabled();
  await posts.settled();
  await expectNotThrottled(page);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
  const row = async () => vendorRow(t, v.id);
  // one POST: "Saved…" and version 2. Two (the second click got through before the button was disabled): while the profile
  // carries no version (CF-RG-63, T-VEN-060) the second, carrying the same values, is accepted too: "Saved…" and version 3.
  // Once it does, the second carries the version the page was opened with, 1, and is refused as stale, which is the form's
  // last word, and the row holds the one save at version 2.
  if (posts.count() === 1 || isOpen('CF-RG-63')) {
    await expect(confirmationOf(tdsForm(page)).first()).toHaveText(saved('194C'));
    expect([(await row()).tdsSection, (await row()).constitution, (await row()).version]).toEqual(['194C', 'company', posts.count() + 1]);
  } else {
    expect(posts.count()).toBe(2);
    await expect(refusalOf(tdsForm(page)).locator('.t')).toHaveText(/^this vendor was modified by someone else \(expected version 1, found 2\) \(CONFLICT, request [^)]+\)$/);
    expect([(await row()).tdsSection, (await row()).constitution, (await row()).version]).toEqual(['194C', 'company', 2]);
  }
});

test('T-VEN-062 · The Section select holds the saved section, and the next save keeps it', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await has(testId);
  const page = await asUser(userOf(t, 'finance'));
  await openTds(page, v.id);
  await choose(page, { section: '194C', constitution: 'Company' });
  await press(page, saveButton(page));
  await expect(confirmationOf(tdsForm(page)).first()).toHaveText(saved('194C'));
  await expectNotThrottled(page);
  expect((await vendorRow(t, v.id)).tdsSection).toBe('194C');
  const readsAfterFirstSave = await select(page, 'Section').inputValue();
  const constitutionAfterFirstSave = await select(page, 'Constitution').inputValue();
  await choose(page, { pan: 'Inoperative — treated as no PAN' });
  await press(page, saveButton(page));
  await expectNotThrottled(page);
  await expect.poll(async () => (await vendorRow(t, v.id)).version).toBe(3);
  const row = await vendorRow(t, v.id);
  // the second save's own notice is waited for in each branch (the first save's reads differently when the profile was
  // erased), before a reload clears it
  const nothing = 'Saved. Nothing is deducted from payments to this vendor.';
  const notice = confirmationOf(tdsForm(page)).first();
  const factAfterReload = async (): Promise<string> => {
    await page.reload();
    return fact(page, 'Deducted under').innerText();
  };
  await bug('CF-MNY-03', {
    symptom: async () => {
      // the selects snap back to "None" / "Not recorded", and the next save writes them: the profile is erased
      expect([readsAfterFirstSave, constitutionAfterFirstSave]).toEqual(['none', 'none']);
      expect([row.tdsSection, row.constitution, row.panInoperative, row.version]).toEqual([null, null, true, 3]);
      await expect(notice).toHaveText(nothing);
      expect(await factAfterReload()).toBe('Not set');
    },
    fixed: async () => {
      expect([readsAfterFirstSave, constitutionAfterFirstSave]).toEqual(['194C', 'company']);
      expect([row.tdsSection, row.constitution, row.panInoperative]).toEqual(['194C', 'company', true]);
      await expect(notice).toHaveText(saved('194C'));
      expect(await factAfterReload()).toBe('194C');
    },
  });
});
