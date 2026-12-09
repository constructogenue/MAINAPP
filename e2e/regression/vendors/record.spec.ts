import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import {
  BANK,
  PROVISION,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  VENDORS,
  asApi,
  NO_PERMISSION_MESSAGE,
  NO_PERMISSION_NOTICE,
  expectPageRefused,
  deleteVendorUi,
  keysOf,
  watchPosts,
  bug,
  confirmationOf,
  detailsForm,
  deleteForm,
  editBody,
  emptyState,
  expectApiNotThrottled,
  expectCrashPage,
  expectFieldRefused,
  expectNotThrottled,
  fact,
  formHydrated,
  h1,
  isOpen,
  listedVendors,
  open,
  orderIn,
  ownTenantOnce,
  ownVendor,
  plantBankAccount,
  press,
  refusalOf,
  registerVendor,
  saveVendorButton,
  section,
  userOf,
  vendorCount,
  vendorRow,
  vendorSubLine,
  L2,
  L3,
  type VendorRef,
} from './_helpers';
import { uniqueName } from '../support/ids';
import type { Tenant } from '../support/tenants';

/**
 * T-VEN-033…050: the vendor record (`/vendors/[id]`): facts, Details (edit), delete, and the absent bank account.
 *
 * The tenant is this worker's own. Each test registers the vendor it works on, named for the test and the run, so the
 * facts the screen prints are those values rather than the plan's `HAS-01`.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('vendors-record', ['admin', 'proc', 'finance', 'sales', 'zero']);

const otherOf = (() => {
  let vendor: VendorRef | null = null;
  const tenant = ownTenantOnce('vendors-other', ['admin', 'proc'], async (t) => {
    vendor = await registerVendor(t, { code: 'OTH-01', name: 'Other Tenant Fabricators', gstin: '27ABCFS7314M1ZU', pan: 'ABCFS7314M' });
  });
  return async (): Promise<{ t: Tenant; vendor: VendorRef }> => ({ t: await tenant(), vendor: vendor as VendorRef });
})();

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
  await otherOf();
});

/** Open the record and wait for its Details form to be React's. */
async function openRecord(page: Page, id: string): Promise<void> {
  await open(page, `/vendors/${id}`);
  await expect(h1(page)).toBeVisible();
  await formHydrated(saveVendorButton(page));
}

const field = (page: Page, label: string): Locator => detailsForm(page).getByLabel(label, { exact: true });

const vendorOf = async (testId: string, key = '', base = 'M/s. Himanil Air Systems Private Limited'): Promise<{ t: Tenant; v: VendorRef }> => {
  const t = await tenantOf();
  return { t, v: await ownVendor(t, testId, base, { key, phone: '080 4112 7788', email: 'accounts@himanil-air.example', address: 'Plot 14, Peenya Industrial Area, Bengaluru 560058' }) };
};

test('T-VEN-033 · Vendor record renders facts, sections and no bank field', async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId);
  await plantBankAccount(t, v.id);
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  await expectNotThrottled(page);
  await expect(h1(page)).toHaveText(v.name);
  await expect(page.locator('main header.pgh .pill').first()).toHaveText('Active');
  await expect(fact(page, 'Code')).toHaveText(v.code);
  await expect(fact(page, 'GSTIN')).toHaveText(v.gstin ?? '');
  await expect(fact(page, 'PAN')).toHaveText(v.pan ?? '');
  await expect(fact(page, 'Deducted under')).toHaveText('Not set');
  // Details, prefilled
  await expect(section(page, 'Details')).toBeVisible();
  await expect(field(page, 'Vendor code')).toHaveValue(v.code);
  await expect(field(page, 'Legal name')).toHaveValue(v.name);
  await expect(field(page, 'Status')).toHaveValue('active');
  await expect(field(page, 'GSTIN')).toHaveValue(v.gstin ?? '');
  await expect(field(page, 'PAN')).toHaveValue(v.pan ?? '');
  await expect(field(page, 'Email')).toHaveValue('accounts@himanil-air.example');
  await expect(field(page, 'Phone')).toHaveValue('080 4112 7788');
  await expect(field(page, 'Address')).toHaveValue('Plot 14, Peenya Industrial Area, Bengaluru 560058');
  await expect(section(page, 'Tax deducted at source')).toBeVisible();
  const declarations = section(page, '194C\\(6\\) transporter declarations');
  await expect(declarations.locator('p.showing')).toHaveText('0 declarations on record');
  await expect(declarations).toContainText('A declaration applies only to a vendor deducted under 194C.');
  await expect(section(page, 'Remove')).toBeVisible();
  // no bank field, with a bank account on file for the vendor: neither its number, its IFSC nor a label for them is drawn
  const text = (await page.locator('main').innerText()) + (await page.locator('main').innerHTML());
  for (const secret of [BANK.accountNumber, BANK.ifsc, BANK.accountName]) expect(text, secret).not.toContain(secret);
  await expect(page.locator('main').getByText(/account number|ifsc|bank/i)).toHaveCount(0);
  const api = expectStatus(await asApi(userOf(t, 'proc')).get<Record<string, unknown>>(`${VENDORS}/${v.id}`), 200, 'get vendor');
  expect(keysOf(api).filter((k) => /account|ifsc|bank/i.test(k))).toEqual([]);
  expect(JSON.stringify(api)).not.toContain(BANK.accountNumber);
});

test('T-VEN-034 · Unknown, malformed or other-tenant vendor ids answer not-found', async ({ asUser, testId }) => {
  const { t } = await vendorOf(testId);
  const other = await otherOf();
  const page = await asUser(userOf(t, 'proc'));
  const proc = asApi(userOf(t, 'proc'));
  for (const id of ['00000000-0000-4000-8000-000000000a34', 'abc', other.vendor.id]) {
    await page.goto(`/vendors/${id}`);
    await expectNotThrottled(page);
    await expect(emptyState(page).locator('b.es-h'), id).toHaveText('This vendor could not be found');
    await expect(emptyState(page).getByRole('link', { name: 'Back to Vendors' }), id).toHaveAttribute('href', '/vendors');
    await expect(page.getByText(other.vendor.name), id).toHaveCount(0);
    const res = await proc.get<{ code: string; message: string }>(`${VENDORS}/${id}`);
    expect([res.status, res.body.code, res.body.message], id).toEqual([404, 'NOT_FOUND', 'No such vendor.']);
    expect(res.text, id).not.toContain(other.vendor.name);
  }
});

test('T-VEN-035 · Edit details saves under a version, and the page shows it', async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId);
  const name = uniqueName('Himanil Air Systems Pvt. Ltd.', testId);
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  await field(page, 'Legal name').fill(name);
  await field(page, 'Phone').fill('080 4112 7790');
  await press(page, saveVendorButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(detailsForm(page))).toHaveText('Saved.');
  const row = await vendorRow(t, v.id);
  expect([row.name, row.phone, row.version]).toEqual([name, '080 4112 7790', 2]);
  // the title shows it at once, and after a reload; so does the list
  await expect(h1(page)).toHaveText(name);
  await page.reload();
  await expect(h1(page)).toHaveText(name);
  await expect(field(page, 'Phone')).toHaveValue('080 4112 7790');
  await open(page, `/vendors?q=${encodeURIComponent(v.code)}`);
  expect(await listedVendors(page)).toEqual([name]);
});

test('T-VEN-036 · Clearing an optional field stores null', async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId);
  const proc = asApi(userOf(t, 'proc'));
  const missing = async (): Promise<number> => expectStatus(await proc.get<{ summary: { withoutTaxIds: { count: number } } }>(`${VENDORS}?limit=1`), 200, 'summary').summary.withoutTaxIds.count;
  const before = await missing();
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  await field(page, 'Email').fill('');
  await field(page, 'GSTIN').fill('');
  await press(page, saveVendorButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(detailsForm(page))).toHaveText('Saved.');
  const row = await vendorRow(t, v.id);
  expect([row.email, row.gstin, row.pan, row.version]).toEqual([null, null, v.pan, 2]);
  await page.reload();
  await expect(fact(page, 'GSTIN')).toHaveText('Not on file');
  await open(page, `/vendors?q=${encodeURIComponent(v.code)}`);
  await expect(vendorSubLine(page, v.name)).toHaveText(`${v.code} · no GSTIN`);
  // the chip counts it: one more vendor without a tax id than before
  expect(await missing()).toBe(before + 1);
  await expect(page.locator('main header.pgh .warn-chip')).toHaveText(`No PAN or GSTIN for ${String(before + 1)} ${before + 1 === 1 ? 'vendor' : 'vendors'}`);
});

test('T-VEN-037 · Status Inactive: pill, list and order-form effects', async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId, '', 'Sahyadri Fabricators');
  const control = await ownVendor(t, testId, 'Kharadi Control Vendor', { key: 'ctl' });
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  await field(page, 'Status').selectOption('inactive');
  await press(page, saveVendorButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(detailsForm(page))).toHaveText('Saved.');
  expect((await vendorRow(t, v.id)).status).toBe('inactive');
  await expect(page.locator('main header.pgh .pill').first()).toHaveText('Inactive');
  await page.reload();
  await expect(page.locator('main header.pgh .pill').first()).toHaveText('Inactive');
  await open(page, `/vendors?q=${encodeURIComponent(v.code)}`);
  await expect(vendorSubLine(page, v.name)).toHaveText(`${v.code} · inactive`);
  await open(page, '/purchase-orders?new=1');
  const options = await page.locator('#raise-order select[name="vendorId"] option').allTextContents();
  expect(options).toContain(`${control.code} — ${control.name}`);
  expect(options).not.toContain(`${v.code} — ${v.name}`);
});

test('T-VEN-038 · The Status select holds the saved value, and the next save keeps it', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId, '', 'Sahyadri Fabricators');
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  await field(page, 'Status').selectOption('inactive');
  await press(page, saveVendorButton(page));
  await expect(confirmationOf(detailsForm(page))).toHaveText('Saved.');
  await expectNotThrottled(page);
  // the first save worked: the row, and the pill, say Inactive
  expect((await vendorRow(t, v.id)).status).toBe('inactive');
  await expect(page.locator('main header.pgh .pill').first()).toHaveText('Inactive');
  const readsAfterFirstSave = await field(page, 'Status').inputValue();
  await field(page, 'Phone').fill('080 4112 7791');
  await press(page, saveVendorButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(detailsForm(page))).toHaveText('Saved.');
  const row = await vendorRow(t, v.id);
  await bug('CF-MNY-03', {
    symptom: async () => {
      // the select snaps back to Active although the vendor is Inactive, and the next save sends that Active
      expect(readsAfterFirstSave).toBe('active');
      expect([row.status, row.phone, row.version]).toEqual(['active', '080 4112 7791', 3]);
    },
    fixed: async () => {
      expect(readsAfterFirstSave).toBe('inactive');
      expect([row.status, row.phone, row.version]).toEqual(['inactive', '080 4112 7791', 3]);
      await page.reload();
      await expect(page.locator('main header.pgh .pill').first()).toHaveText('Inactive');
      await expect(field(page, 'Status')).toHaveValue('inactive');
    },
  });
});

test('T-VEN-039 · E1: a blank code or name on edit', async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId);
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST') posts.push(r.url());
  });
  await field(page, 'Vendor code').fill('');
  await saveVendorButton(page).click();
  expect(await field(page, 'Vendor code').evaluate((el: HTMLInputElement) => el.validity.valueMissing)).toBe(true);
  await expect(field(page, 'Vendor code')).toBeFocused();
  expect(posts).toEqual([]);
  await expectApiNotThrottled();
  const before = await vendorRow(t, v.id);
  const res = await asApi(userOf(t, 'proc')).patch<{ code: string; message: string; details?: Array<{ path: string }> }>(`${VENDORS}/${v.id}`, editBody(before, { code: '' }));
  expect(res.status, res.text).toBe(400);
  expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
  expect(res.body.details?.map((d) => d.path)).toEqual(['code']);
  const blankName = await asApi(userOf(t, 'proc')).patch<{ details?: Array<{ path: string }> }>(`${VENDORS}/${v.id}`, editBody(before, { name: '' }));
  expect(blankName.status, blankName.text).toBe(400);
  expect(blankName.body.details?.map((d) => d.path)).toEqual(['name']);
  expect(await vendorRow(t, v.id)).toEqual(before);
});

test('T-VEN-040 · E2: a malformed GSTIN on edit crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId);
  const before = await vendorRow(t, v.id);
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  await field(page, 'Legal name').fill('Himanil Air');
  await field(page, 'GSTIN').fill('07AAAAA1111A1Z');
  await press(page, saveVendorButton(page));
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
      await expectFieldRefused(detailsForm(page), 'GSTIN', 'not a valid GSTIN');
      // keeping the typed name is CF-PO-12's fix, not this one's
      if (!isOpen('CF-PO-12')) await expect(field(page, 'Legal name')).toHaveValue('Himanil Air');
    },
  });
  expect(await vendorRow(t, v.id)).toEqual(before);
});

test('T-VEN-041 · E3: changing to another vendor\'s code is refused', async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId);
  const other = await ownVendor(t, testId, 'Sahyadri Fabricators', { key: 'sfb' });
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  await field(page, 'Vendor code').fill(other.code);
  await press(page, saveVendorButton(page));
  await expectNotThrottled(page);
  await expect(refusalOf(detailsForm(page)).locator('.t')).toHaveText(new RegExp(`^a vendor with code ${other.code} already exists \\(CONFLICT, request [^)]+\\)$`));
  await expect(refusalOf(detailsForm(page))).toContainText('Nothing was saved.');
  const row = await vendorRow(t, v.id);
  expect([row.code, row.version]).toEqual([v.code, 1]);
});

test('T-VEN-042 · E4: any staff login can edit a vendor', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  for (const role of ['sales', 'zero'] as const) {
    const v = await ownVendor(t, testId, 'M/s. Himanil Air Systems Private Limited', { key: role });
    const page = await asUser(userOf(t, role));
    await open(page, `/vendors/${v.id}`);
    await expectNotThrottled(page);
    // the form is drawn because the page is reachable at all (N-01); a fix of N-01 refuses the page
    await bug('N-01', {
      symptom: async () => {
        await expect(saveVendorButton(page), role).toBeVisible();
      },
      fixed: async () => {
        await expectPageRefused(page, role, [v.name]);
        await expect(saveVendorButton(page), role).toHaveCount(0);
      },
    });
    const edited = uniqueName('Edited by a role without the module', `${testId}${role}`);
    if (isOpen('N-01')) {
      await formHydrated(saveVendorButton(page));
      await field(page, 'Legal name').fill(edited);
      await press(page, saveVendorButton(page));
      await bug('RPT-B-1', {
        symptom: async () => {
          await expect(confirmationOf(detailsForm(page)), role).toHaveText('Saved.');
          expect((await vendorRow(t, v.id)).name, role).toBe(edited);
        },
        fixed: async () => {
          await expect(refusalOf(detailsForm(page)).locator('.t'), role).toHaveText(NO_PERMISSION_NOTICE);
          expect((await vendorRow(t, v.id)).name, role).toBe(v.name);
        },
      });
    }
    await expectApiNotThrottled();
    const current = await vendorRow(t, v.id);
    const viaApi = uniqueName('Edited through the API', `${testId}${role}`);
    const res = await asApi(userOf(t, role)).patch<{ name?: string; code?: string; message?: string }>(`${VENDORS}/${v.id}`, editBody(current, { name: viaApi }));
    // the refusal an API write by a role without the grant (or without the module) gets once fixed
    const refused = async (): Promise<void> => {
      expect(res.status, role).toBe(403);
      expect(res.body.code, role).toBe('FORBIDDEN');
      expect(res.body.message, role).toMatch(NO_PERMISSION_MESSAGE);
      expect((await vendorRow(t, v.id)).name, role).toBe(current.name);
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
        expect((await vendorRow(t, v.id)).name, role).toBe(viaApi);
      },
      fixed: refused,
    });
  }
});

test('T-VEN-043 · E5: the vendor record with the API down', async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId);
  const page = await asUser(userOf(t, 'proc'), 'web', { dead: true });
  await page.goto(`/vendors/${v.id}`);
  await expect(page.locator('main .empty b.es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(page.locator('main .empty p').first()).toContainText(UNREACHABLE_BODY);
  await expect(saveVendorButton(page)).toHaveCount(0);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
});

test('T-VEN-044 · E6: a stale edit is refused, and the other edit survives', async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId);
  const a = await asUser(userOf(t, 'proc'));
  const b = await asUser(userOf(t, 'proc'));
  await openRecord(a, v.id);
  await openRecord(b, v.id);
  const name = uniqueName('Himanil A', testId);
  await field(a, 'Legal name').fill(name);
  await press(a, saveVendorButton(a));
  await expect(confirmationOf(detailsForm(a))).toHaveText('Saved.');
  await field(b, 'Phone').fill('080 0000 0000');
  await press(b, saveVendorButton(b));
  await expectNotThrottled(b);
  await expect(refusalOf(detailsForm(b)).locator('.t')).toHaveText(/^this vendor was modified by someone else \(expected version 1, found 2\) \(CONFLICT, request [^)]+\)$/);
  const row = await vendorRow(t, v.id);
  expect([row.name, row.phone, row.version]).toEqual([name, '080 4112 7788', 2]);
});

test('T-VEN-045 · E7: a double click on Save bumps the version once', async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId);
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  await field(page, 'Phone').fill('080 4112 7792');
  const posts = watchPosts(page);
  await page.route(
    (url) => url.pathname === `/vendors/${v.id}`,
    async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 1000));
      await route.continue();
    },
  );
  await saveVendorButton(page).dblclick();
  await expect(detailsForm(page).getByRole('button', { name: 'Saving…' })).toBeDisabled();
  await posts.settled();
  await expectNotThrottled(page);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
  // one POST: "Saved." once. Two (the second click got through before the button was disabled): the second carries the
  // version the page was opened with, 1, and is refused as stale, which is the form's last word. Either way the row
  // holds the one save, at version 2.
  if (posts.count() === 1) {
    await expect(confirmationOf(detailsForm(page))).toHaveText('Saved.');
    await expect(confirmationOf(detailsForm(page))).toHaveCount(1);
  } else {
    expect(posts.count()).toBe(2);
    await expect(refusalOf(detailsForm(page)).locator('.t')).toHaveText(/^this vendor was modified by someone else \(expected version 1, found 2\) \(CONFLICT, request [^)]+\)$/);
  }
  const row = await vendorRow(t, v.id);
  expect([row.phone, row.version]).toEqual(['080 4112 7792', 2]);
});

test('T-VEN-046 · E8: a refused edit keeps what was typed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId);
  const other = await ownVendor(t, testId, 'Sahyadri Fabricators', { key: 'sfb' });
  const typedName = 'Himanil Air Systems (Bengaluru)';
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  await field(page, 'Legal name').fill(typedName);
  await field(page, 'Vendor code').fill(other.code);
  await press(page, saveVendorButton(page));
  await expectNotThrottled(page);
  await expect(refusalOf(detailsForm(page)).locator('.t')).toHaveText(new RegExp(`^a vendor with code ${other.code} already exists \\(CONFLICT, request [^)]+\\)$`));
  await bug('CF-PO-12', {
    symptom: async () => {
      await expect(field(page, 'Legal name')).toHaveValue(v.name);
      await expect(field(page, 'Vendor code')).toHaveValue(v.code);
    },
    fixed: async () => {
      await expect(field(page, 'Legal name')).toHaveValue(typedName);
      await expect(field(page, 'Vendor code')).toHaveValue(other.code);
    },
  });
  const row = await vendorRow(t, v.id);
  expect([row.name, row.code, row.version]).toEqual([v.name, v.code, 1]);
});

test('T-VEN-047 · Delete has no confirmation and lands on a not-found page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId);
  const before = await vendorCount(t);
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  const confirmations = await deleteVendorUi(page);
  await expectNotThrottled(page);
  await bug('CF-PO-11', {
    symptom: async () => {
      expect(confirmations).toBe(0);
      // deleted at once; the record page re-renders as this vendor's not-found state, and no "Removed." is shown
      await expect(emptyState(page).locator('b.es-h')).toHaveText('This vendor could not be found');
      await expect(page).toHaveURL(`/vendors/${v.id}`);
      await expect(page.getByText('Removed.', { exact: true })).toHaveCount(0);
    },
    fixed: async () => {
      expect(confirmations).toBe(1);
      await expect(page).toHaveURL((u) => u.pathname === '/vendors');
      await expect(page.getByText('Removed.', { exact: true })).toBeVisible();
    },
  });
  expect(await vendorCount(t)).toBe(before - 1);
  await expect(async () => vendorRow(t, v.id)).rejects.toThrow('expected exactly one row, got 0');
});

test('T-VEN-048 · Delete is refused while an order references the vendor', async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId, '', 'Sahyadri Fabricators');
  await orderIn(t, 'draft', { vendorId: v.id, lines: [L2, L3] });
  const before = await vendorRow(t, v.id);
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  await deleteVendorUi(page);
  await expectNotThrottled(page);
  await expect(refusalOf(deleteForm(page)).locator('.t')).toHaveText(
    /^this vendor has purchase orders against it and cannot be deleted; set its status to inactive instead \(CONFLICT, request [^)]+\)$/,
  );
  await expect(h1(page)).toHaveText(v.name);
  expect(await vendorRow(t, v.id)).toEqual(before);
});

test('T-VEN-049 · E4: any staff login can delete a vendor', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  for (const role of ['sales', 'zero'] as const) {
    const viaUi = await ownVendor(t, testId, 'M/s. Himanil Air Systems Private Limited', { key: `${role}ui` });
    const viaApi = await ownVendor(t, testId, 'M/s. Himanil Air Systems Private Limited', { key: `${role}api` });
    const page = await asUser(userOf(t, role));
    await open(page, `/vendors/${viaUi.id}`);
    await expectNotThrottled(page);
    await bug('N-01', {
      symptom: async () => {
        await expect(deleteForm(page).getByRole('button', { name: 'Delete this vendor' }), role).toBeVisible();
      },
      fixed: async () => {
        await expectPageRefused(page, role, [viaUi.name]);
        await expect(deleteForm(page), role).toHaveCount(0);
      },
    });
    if (isOpen('N-01')) {
      await formHydrated(saveVendorButton(page));
      await deleteVendorUi(page);
      // CF-PO-11's landing is not RPT-B-1's to claim: the outcome-independent fact is that the row is gone
      await bug('RPT-B-1', {
        symptom: async () => {
          await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i), role).toHaveCount(0);
          await expect(async () => vendorRow(t, viaUi.id), role).rejects.toThrow('expected exactly one row, got 0');
        },
        fixed: async () => {
          await expect(refusalOf(deleteForm(page)).locator('.t'), role).toHaveText(NO_PERMISSION_NOTICE);
          expect((await vendorRow(t, viaUi.id)).code, role).toBe(viaUi.code);
        },
      });
    }
    await expectApiNotThrottled();
    const res = await asApi(userOf(t, role)).del<{ code?: string; message?: string }>(`${VENDORS}/${viaApi.id}`);
    // the refusal an API write by a role without the grant (or without the module) gets once fixed
    const refused = async (): Promise<void> => {
      expect(res.status, role).toBe(403);
      expect(res.body.code, role).toBe('FORBIDDEN');
      expect(res.body.message, role).toMatch(NO_PERMISSION_MESSAGE);
      expect((await vendorRow(t, viaApi.id)).code, role).toBe(viaApi.code);
    };
    await bug('RPT-B-1', {
      symptom: async () => {
        // N-01's Expected also refuses writes in a module not held: if N-01 closes first these roles are refused
        // here already. That branch is unobserved (N-01 is open).
        if (!isOpen('N-01')) {
          await refused();
          return;
        }
        expect(res.status, role).toBe(204);
        await expect(async () => vendorRow(t, viaApi.id), role).rejects.toThrow('expected exactly one row, got 0');
      },
      fixed: refused,
    });
  }
});

test('T-VEN-050 · E7: a double click on Delete deletes once, and the second answers plainly', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const { t, v } = await vendorOf(testId);
  const before = await vendorCount(t);
  const page = await asUser(userOf(t, 'proc'));
  await openRecord(page, v.id);
  const posts = watchPosts(page);
  await page.route(
    (url) => url.pathname === `/vendors/${v.id}` || url.pathname === '/vendors',
    async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 1000));
      await route.continue();
    },
  );
  await deleteVendorUi(page, 'dblclick');
  await posts.settled();
  await expectNotThrottled(page);
  // no crash, and one outcome: the vendor is gone. Where it lands is CF-PO-11's. One POST: that outcome. Two (the second
  // click got through): the vendor is already gone, so the second answers 404 "No such vendor." (asserted on the API below),
  // and what stays drawn is the same: the first answer re-renders the page and the form with it is gone, so the second
  // answer is not shown, and the landing below is what a person sees either way.
  expect([1, 2]).toContain(posts.count());
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
  await bug('CF-PO-11', {
    symptom: async () => {
      await expect(emptyState(page).locator('b.es-h')).toHaveText('This vendor could not be found');
    },
    fixed: async () => {
      await expect(page).toHaveURL((u) => u.pathname === '/vendors');
    },
  });
  // the second answer (404 "No such vendor.") is never drawn
  await expect(page.getByText('No such vendor.')).toHaveCount(0);
  await expect(async () => vendorRow(t, v.id)).rejects.toThrow('expected exactly one row, got 0');
  expect(await vendorCount(t)).toBe(before - 1);
  // the API: a second delete of the same vendor is a plain 404
  const again = await ownVendor(t, testId, 'M/s. Himanil Air Systems Private Limited', { key: 'api' });
  const proc = asApi(userOf(t, 'proc'));
  expect((await proc.del(`${VENDORS}/${again.id}`)).status).toBe(204);
  const second = await proc.del<{ code: string; message: string }>(`${VENDORS}/${again.id}`);
  expect([second.status, second.body.code, second.body.message]).toEqual([404, 'NOT_FOUND', 'No such vendor.']);
});
