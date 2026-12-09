import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { RUN } from '../support/env';
import { gstin, gstinWithBadCheck, pan, uniqueCode, uniqueName } from '../support/ids';
import {
  NO_PERMISSION_MESSAGE,
  expectPageRefused,
  expectReasonShown,
  PROVISION,
  watchPosts,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  VENDORS,
  asApi,
  bug,
  confirmationOf,
  expectApiNotThrottled,
  expectCrashPage,
  expectFieldRefused,
  expectNotThrottled,
  fillRegister,
  isOpen,
  listedVendors,
  open,
  openRegister,
  ownTenantOnce,
  press,
  refusalOf,
  registerButton,
  registerForm,
  registerVendor,
  searchVendors,
  stripRequired,
  userOf,
  vendorCount,
  vendorsWithCode,
  vendorsWithGstin,
  vendorsWithName,
  type Typed,
} from './_helpers';

/**
 * T-VEN-017…032: registering a vendor (`/vendors?new=1#register-vendor`, `createVendor`).
 *
 * The tenant is this worker's own and every test in it registers vendors, so each test types a code, a name and a GSTIN
 * of its own (generated, with valid check digits) where the plan types `HAS-01`, `SFB-02` and their literal GSTINs: a
 * code is unique per tenant, and with D-02 open the same GSTIN registering twice is a symptom, so a literal reused
 * across tests would turn into a refusal the day it is fixed. The assertions name the values the test typed.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('vendors-register', ['admin', 'proc', 'sales', 'zero']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

/** What a test types: a vendor of its own, with the plan's other fields. */
function typed(testId: string, key = '', over: Typed = {}): Required<Typed> {
  const k = `${testId}${key}`;
  const seed = `${k}:${RUN}`;
  return {
    code: uniqueCode('HAS', k, 40),
    name: uniqueName('M/s. Himanil Air Systems Private Limited', k),
    gstin: gstin(seed, '29', 'C'),
    pan: pan(seed, 'C'),
    email: 'accounts@himanil-air.example',
    phone: '080 4112 7788',
    address: 'Plot 14, Peenya Industrial Area, Bengaluru 560058',
    ...over,
  };
}

/** `openRegister`, fill, press: the form's answer is on the page when this returns. */
async function submit(page: Page, v: Typed): Promise<void> {
  await openRegister(page);
  await fillRegister(page, v);
  await press(page, registerButton(page));
}

const registered = (code: string): string => `${code} registered.`;

test('T-VEN-017 · Register a vendor: stored as typed, and listed', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = typed(testId);
  const page = await asUser(userOf(t, 'proc'));
  await openRegister(page);
  await fillRegister(page, v);
  await press(page, registerButton(page));
  await expectNotThrottled(page);
  await expect(confirmationOf(registerForm(page))).toHaveText(registered(v.code));
  const rows = await vendorsWithCode(t, v.code);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ name: v.name, code: v.code, gstin: v.gstin, pan: v.pan, email: v.email, phone: v.phone, address: v.address, status: 'active', version: 1, tdsSection: null });
  await open(page, `/vendors?q=${encodeURIComponent(v.code)}`);
  expect(await listedVendors(page)).toEqual([v.name]);
  await page.reload();
  expect(await listedVendors(page)).toEqual([v.name]);
});

test('T-VEN-018 · Lower-case GSTIN and PAN are upper-cased before storing', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = typed(testId);
  const page = await asUser(userOf(t, 'proc'));
  await submit(page, { code: v.code, name: v.name, gstin: v.gstin.toLowerCase(), pan: v.pan.toLowerCase() });
  await expectNotThrottled(page);
  await expect(confirmationOf(registerForm(page))).toHaveText(registered(v.code));
  const rows = await vendorsWithCode(t, v.code);
  expect(rows).toHaveLength(1);
  expect([rows[0]?.gstin, rows[0]?.pan]).toEqual([v.gstin, v.pan]);
  expect(v.gstin).not.toBe(v.gstin.toLowerCase());
});

test('T-VEN-019 · E1: code or legal name missing', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = typed(testId);
  const page = await asUser(userOf(t, 'proc'));
  const before = await vendorCount(t);
  await openRegister(page);
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST') posts.push(r.url());
  });
  await fillRegister(page, { name: v.name });
  // the browser's own check first: the empty required field blocks the submit and sends nothing
  await registerButton(page).click();
  const code = registerForm(page).getByLabel('Vendor code', { exact: true });
  expect(await code.evaluate((el: HTMLInputElement) => el.validity.valueMissing)).toBe(true);
  await expect(code).toBeFocused();
  expect(posts).toEqual([]);
  expect(await vendorCount(t)).toBe(before);
  // bypassed (required removed): the server action says so in words
  await stripRequired(code);
  await press(page, registerButton(page));
  await expect(refusalOf(registerForm(page)).locator('.t')).toHaveText('Name and code are both required.');
  await expect(refusalOf(registerForm(page))).toContainText('Nothing was saved.');
  expect(await vendorCount(t)).toBe(before);
  // the same for a missing legal name
  await openRegister(page);
  await fillRegister(page, { code: v.code });
  await stripRequired(registerForm(page).getByLabel('Legal name', { exact: true }));
  await press(page, registerButton(page));
  await expect(refusalOf(registerForm(page)).locator('.t')).toHaveText('Name and code are both required.');
  expect(await vendorCount(t)).toBe(before);
  expect(await vendorsWithCode(t, v.code)).toEqual([]);
  // the API: createVendor without a name is a 400 that names the field
  await expectApiNotThrottled();
  const res = await asApi(userOf(t, 'proc')).post<{ code: string; message: string; details?: Array<{ path: string }> }>(VENDORS, { code: v.code });
  expect(res.status, res.text).toBe(400);
  expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
  expect(res.body.details?.map((d) => d.path)).toEqual(['name']);
  expect(await vendorCount(t)).toBe(before);
});

test('T-VEN-020 · E2: a GSTIN of the wrong shape, or a bad email, crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = typed(testId);
  const before = await vendorCount(t);
  const page = await asUser(userOf(t, 'proc'));
  // 14 characters
  await openRegister(page);
  await fillRegister(page, { code: v.code, name: v.name, gstin: '29AAHCH4821K1Y' });
  await press(page, registerButton(page));
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
      await expectFieldRefused(registerForm(page), 'GSTIN', 'not a valid GSTIN');
    },
  });
  // an email without a domain, with the type=email check bypassed
  await openRegister(page);
  await fillRegister(page, { code: v.code, name: v.name });
  await registerForm(page).evaluate((f: HTMLFormElement) => {
    f.noValidate = true;
  });
  await registerForm(page).getByLabel('Email', { exact: true }).fill('accounts@');
  await press(page, registerButton(page));
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expectCrashPage(page);
    },
    fixed: async () => {
      await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
      await expectFieldRefused(registerForm(page), 'Email');
    },
  });
  expect(await vendorCount(t)).toBe(before);
  // the server answers both with a 400 that names the field
  await expectApiNotThrottled();
  const proc = asApi(userOf(t, 'proc'));
  const gst = await proc.post<{ code: string; message: string; details?: Array<{ path: string; reason: string }> }>(VENDORS, { code: v.code, name: v.name, gstin: '29AAHCH4821K1Y' });
  expect(gst.status, gst.text).toBe(400);
  expect(gst.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
  expect(gst.body.details?.map((d) => [d.path, d.reason])).toEqual([['gstin', 'not a valid GSTIN']]);
  const mail = await proc.post<{ code: string; details?: Array<{ path: string }> }>(VENDORS, { code: v.code, name: v.name, email: 'accounts@' });
  expect(mail.status, mail.text).toBe(400);
  expect(mail.body.code).toBe('VALIDATION_FAILED');
  expect(mail.body.details?.map((d) => d.path)).toEqual(['email']);
  expect(await vendorCount(t)).toBe(before);
});

test('T-VEN-021 · A GSTIN with a wrong check digit is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = typed(testId);
  const badCheck = gstinWithBadCheck(`${testId}:${RUN}`, '29');
  const page = await asUser(userOf(t, 'proc'));
  await submit(page, { code: v.code, name: v.name, gstin: badCheck });
  await expectNotThrottled(page);
  await bug('D-05', {
    symptom: async () => {
      await expect(confirmationOf(registerForm(page))).toHaveText(registered(v.code));
      expect((await vendorsWithCode(t, v.code))[0]?.gstin).toBe(badCheck);
    },
    fixed: async () => {
      // a check-digit rule in the contract is parsed by the client first, so while CF-PRJ-12 is open it crashes the page
      if (isOpen('CF-PRJ-12')) await expectCrashPage(page);
      else await expectReasonShown(registerForm(page), 'check digit does not match');
      expect(await vendorsWithCode(t, v.code)).toEqual([]);
    },
  });
});

test('T-VEN-022 · A GSTIN whose PAN part disagrees with the PAN is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = typed(testId);
  // the GSTIN holds PAN A; the PAN typed is B
  const otherPan = pan(`${testId}:other:${RUN}`, 'C');
  const page = await asUser(userOf(t, 'proc'));
  await submit(page, { code: v.code, name: v.name, gstin: v.gstin, pan: otherPan });
  await expectNotThrottled(page);
  await bug('D-05', {
    symptom: async () => {
      await expect(confirmationOf(registerForm(page))).toHaveText(registered(v.code));
      const row = (await vendorsWithCode(t, v.code))[0];
      expect([row?.gstin, row?.pan]).toEqual([v.gstin, otherPan]);
    },
    fixed: async () => {
      // as T-VEN-021: a contract-side rule crashes the page while CF-PRJ-12 is open
      if (isOpen('CF-PRJ-12')) await expectCrashPage(page);
      else await expectReasonShown(registerForm(page), `the GSTIN belongs to PAN ${v.gstin.slice(2, 12)}`);
      expect(await vendorsWithCode(t, v.code)).toEqual([]);
    },
  });
});

test('T-VEN-023 · A GSTIN typed with spaces crashes instead of being normalised', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = typed(testId);
  const spaced = `${v.gstin.slice(0, 2)} ${v.gstin.slice(2, 7)} ${v.gstin.slice(7, 11)} ${v.gstin.slice(11)}`;
  const page = await asUser(userOf(t, 'proc'));
  await submit(page, { code: v.code, name: v.name, gstin: spaced });
  await expectNotThrottled(page);
  await bug('D-05', {
    symptom: async () => {
      // while CF-PRJ-12 is open the contract client throws before the request is sent. With it closed the refusal
      // would name the field; that branch has not been observed (CF-PRJ-12 is open), and D-05's fix is the one below.
      if (isOpen('CF-PRJ-12')) await expectCrashPage(page);
      else await expectFieldRefused(registerForm(page), 'GSTIN', 'not a valid GSTIN');
      expect(await vendorsWithCode(t, v.code)).toEqual([]);
    },
    fixed: async () => {
      await expect(confirmationOf(registerForm(page))).toHaveText(registered(v.code));
      expect((await vendorsWithCode(t, v.code))[0]?.gstin).toBe(v.gstin);
    },
  });
});

test('T-VEN-024 · E3: at-limit values are stored exactly', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const tag = uniqueCode('L', testId, 12);
  const long = (what: string, n: number): string => `${what}-${tag}-`.padEnd(n, 'x').slice(0, n);
  const v = { code: long('CODE', 64), name: long('Name', 200), phone: long('9', 32).replace(/[^0-9 ]/g, '8'), address: long('Address', 1000) };
  expect([v.code.length, v.name.length, v.phone.length, v.address.length]).toEqual([64, 200, 32, 1000]);
  const page = await asUser(userOf(t, 'proc'));
  await submit(page, v);
  await expectNotThrottled(page);
  await expect(confirmationOf(registerForm(page))).toHaveText(registered(v.code));
  const row = (await vendorsWithCode(t, v.code))[0];
  expect(row).toMatchObject({ code: v.code, name: v.name, phone: v.phone, address: v.address });
  expect([row?.code.length, row?.name.length, row?.phone?.length, row?.address?.length]).toEqual([64, 200, 32, 1000]);
});

test('T-VEN-025 · E3: one character over any limit crashes the page', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const before = await vendorCount(t);
  const page = await asUser(userOf(t, 'proc'));
  const base = typed(testId);
  const over: Array<[string, Typed, string]> = [
    ['name 201', { name: `${base.name}`.padEnd(201, 'n') }, 'Legal name'],
    ['code 65', { code: `${base.code}`.padEnd(65, 'c') }, 'Vendor code'],
    ['phone 33', { phone: '8'.repeat(33) }, 'Phone'],
    ['address 1001', { address: 'a'.repeat(1001) }, 'Address'],
  ];
  for (const [what, change, field] of over) {
    await openRegister(page);
    await fillRegister(page, { code: base.code, name: base.name, ...change });
    await press(page, registerButton(page));
    await expectNotThrottled(page);
    await bug('CF-PRJ-12', {
      symptom: async () => {
        await expectCrashPage(page);
      },
      fixed: async () => {
        await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i), what).toHaveCount(0);
        await expectFieldRefused(registerForm(page), field);
      },
    });
  }
  expect(await vendorCount(t)).toBe(before);
  // the API refuses each with a 400 that names the field
  await expectApiNotThrottled();
  const proc = asApi(userOf(t, 'proc'));
  const paths = ['name', 'code', 'phone', 'address'];
  for (const [i, [what, change]] of over.entries()) {
    const res = await proc.post<{ code: string; details?: Array<{ path: string }> }>(VENDORS, { code: base.code, name: base.name, ...change });
    expect(res.status, what).toBe(400);
    expect(res.body.code, what).toBe('VALIDATION_FAILED');
    expect(res.body.details?.map((d) => d.path), what).toEqual([paths[i]]);
  }
  expect(await vendorCount(t)).toBe(before);
});

test('T-VEN-026 · E4: registering needs no grant, even for zero-role', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  for (const role of ['sales', 'zero'] as const) {
    const v = typed(testId, role);
    const page = await asUser(userOf(t, role));
    await open(page, '/vendors?new=1');
    await expectNotThrottled(page);
    // the form is drawn for both, as documented (the page itself is the N-01 defect); a fix of N-01 refuses the page
    await bug('N-01', {
      symptom: async () => {
        await expect(registerForm(page), role).toBeVisible();
      },
      fixed: async () => {
        await expectPageRefused(page, role);
        await expect(registerForm(page), role).toHaveCount(0);
      },
    });
    await expectApiNotThrottled();
    const before = await vendorCount(t);
    const res = await asApi(userOf(t, role)).post<{ id?: string; code?: string; message?: string }>(VENDORS, { code: v.code, name: v.name });
    // the refusal an API write by a role without the grant (or without the module) gets once fixed
    const refused = async (): Promise<void> => {
      expect(res.status, role).toBe(403);
      expect(res.body.code, role).toBe('FORBIDDEN');
      expect(res.body.message, role).toMatch(NO_PERMISSION_MESSAGE);
      expect(await vendorCount(t), role).toBe(before);
    };
    await bug('RPT-B-1', {
      symptom: async () => {
        // N-01's Expected also refuses writes in a module not held: if N-01 closes first these roles are refused
        // here already. That branch is unobserved (N-01 is open).
        if (!isOpen('N-01')) {
          await refused();
          return;
        }
        expect(res.status, role).toBe(201);
        expect(await vendorsWithCode(t, v.code), role).toHaveLength(1);
      },
      fixed: refused,
    });
  }
});

test('T-VEN-027 · E5: the register form with the API down', async ({ asUser }) => {
  const t = await tenantOf();
  const page = await asUser(userOf(t, 'proc'), 'web', { dead: true });
  await page.goto('/vendors?new=1');
  await expect(page.locator('main .empty b.es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(page.locator('main .empty p').first()).toContainText(UNREACHABLE_BODY);
  await expect(registerForm(page)).toHaveCount(0);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
});

test('T-VEN-028 · E7: a double click registers one vendor', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const v = typed(testId);
  const page = await asUser(userOf(t, 'proc'));
  await openRegister(page);
  await fillRegister(page, { code: v.code, name: v.name });
  const posts = watchPosts(page);
  // hold the server action's POST for a second, so the pending state can be read
  await page.route(
    (url) => url.pathname === '/vendors',
    async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 1000));
      await route.continue();
    },
  );
  await registerButton(page).dblclick();
  await expect(registerForm(page).getByRole('button', { name: 'Registering…' })).toBeDisabled();
  await posts.settled();
  await expectNotThrottled(page);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
  // one POST: its success. Two (the second click got through before the button was disabled): the vendor exists, so the
  // second is refused as a duplicate code, and that refusal is the form's last word. Either way there is one vendor.
  if (posts.count() === 1) {
    await expect(confirmationOf(registerForm(page))).toHaveText(registered(v.code));
  } else {
    expect(posts.count()).toBe(2);
    await expect(refusalOf(registerForm(page)).locator('.t')).toHaveText(new RegExp(`^a vendor with code ${v.code} already exists \\(CONFLICT, request [^)]+\\)$`));
  }
  expect(await vendorsWithCode(t, v.code)).toHaveLength(1);
  await open(page, `/vendors?q=${encodeURIComponent(v.code)}`);
  expect(await listedVendors(page)).toEqual([v.name]);
});

test('T-VEN-029 · E8: a refused register keeps what was typed', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const first = typed(testId, 'first');
  await registerVendor(t, { code: first.code, name: first.name, gstin: first.gstin, pan: first.pan });
  const again = typed(testId, 'again', { code: first.code });
  const page = await asUser(userOf(t, 'proc'));
  await submit(page, { code: again.code, name: again.name, gstin: again.gstin, pan: again.pan, email: again.email, phone: again.phone, address: again.address });
  await expectNotThrottled(page);
  await expect(refusalOf(registerForm(page)).locator('.t')).toHaveText(new RegExp(`^a vendor with code ${first.code} already exists \\(CONFLICT, request [^)]+\\)$`));
  await expect(refusalOf(registerForm(page))).toContainText('Nothing was saved.');
  const f = registerForm(page);
  const fields = async (): Promise<string[]> => [
    await f.getByLabel('Vendor code', { exact: true }).inputValue(),
    await f.getByLabel('Legal name', { exact: true }).inputValue(),
    await f.getByLabel('GSTIN', { exact: true }).inputValue(),
    await f.getByLabel('PAN', { exact: true }).inputValue(),
    await f.getByLabel('Email', { exact: true }).inputValue(),
    await f.getByLabel('Phone', { exact: true }).inputValue(),
    await f.getByLabel('Address', { exact: true }).inputValue(),
  ];
  await bug('CF-PO-12', {
    symptom: async () => {
      expect(await fields()).toEqual(['', '', '', '', '', '', '']);
    },
    fixed: async () => {
      expect(await fields()).toEqual([again.code, again.name, again.gstin, again.pan, again.email, again.phone, again.address]);
    },
  });
  expect(await vendorsWithCode(t, first.code)).toHaveLength(1);
  expect(await vendorsWithName(t, again.name)).toEqual([]);
});

test('T-VEN-030 · The same GSTIN and PAN register twice and split the vendor', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const first = typed(testId, 'first');
  await registerVendor(t, { code: first.code, name: first.name, gstin: first.gstin, pan: first.pan });
  const dup = { code: uniqueCode('DUP', testId, 40), name: uniqueName('Himanil Air Systems', testId), gstin: first.gstin, pan: first.pan };
  const page = await asUser(userOf(t, 'admin'));
  await submit(page, dup);
  await expectNotThrottled(page);
  const rows = (): Promise<unknown[]> => vendorsWithGstin(t, first.gstin);
  await bug('D-02', {
    symptom: async () => {
      await expect(confirmationOf(registerForm(page))).toHaveText(registered(dup.code));
      expect(await rows()).toHaveLength(2);
      await open(page, '/vendors');
      await searchVendors(page, first.gstin.toLowerCase());
      expect((await listedVendors(page)).sort()).toEqual([first.name, dup.name].sort());
      await open(page, '/vendors/rate-contracts?new=1');
      const options = await page.locator('select[name="vendorId"] option').allTextContents();
      expect(options).toContain(`${first.name} · ${first.code}`);
      expect(options).toContain(`${dup.name} · ${dup.code}`);
    },
    fixed: async () => {
      // D-02's Expected allows two outcomes, each asserted exactly: a refusal naming the vendor on file (one row), or a
      // warning naming it beside a registration (two rows)
      await expect(refusalOf(registerForm(page)).or(confirmationOf(registerForm(page))).first()).toBeVisible();
      if ((await refusalOf(registerForm(page)).count()) > 0) {
        // the plan fixes no wording for the refusal, only that it names the vendor on file
        await expect(refusalOf(registerForm(page)).locator('.t')).toContainText(first.code);
        expect(await rows()).toHaveLength(1);
      } else {
        await expect(confirmationOf(registerForm(page))).toHaveText(registered(dup.code));
        await expect(registerForm(page).locator('.notice.warn')).toContainText(first.code);
        expect(await rows()).toHaveLength(2);
      }
    },
  });
});

test('T-VEN-031 · The same legal name registers twice with no warning', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const first = typed(testId, 'first');
  await registerVendor(t, { code: first.code, name: first.name, gstin: first.gstin, pan: first.pan });
  const second = { code: uniqueCode('HAS', `${testId}b`, 40), name: first.name };
  const page = await asUser(userOf(t, 'admin'));
  await submit(page, second);
  await expectNotThrottled(page);
  await bug('D-02', {
    symptom: async () => {
      await expect(confirmationOf(registerForm(page))).toHaveText(registered(second.code));
      expect(await vendorsWithName(t, first.name)).toHaveLength(2);
    },
    fixed: async () => {
      // a warning naming the vendor already on file: beside a registration (two rows) or in place of one (one row)
      await expect(refusalOf(registerForm(page)).or(confirmationOf(registerForm(page))).first()).toBeVisible();
      const registeredAnyway = (await confirmationOf(registerForm(page)).count()) > 0;
      await expect(registerForm(page).locator(registeredAnyway ? '.notice.warn' : '[role="alert"]')).toContainText(first.code);
      expect(await vendorsWithName(t, first.name)).toHaveLength(registeredAnyway ? 2 : 1);
    },
  });
});

test('T-VEN-032 · A vendor code differing only in case registers again', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const first = typed(testId, 'first');
  await registerVendor(t, { code: first.code, name: first.name });
  const lower = { code: first.code.toLowerCase(), name: uniqueName('Himanil Air Systems', `${testId}b`) };
  expect(lower.code).not.toBe(first.code);
  const page = await asUser(userOf(t, 'proc'));
  await submit(page, lower);
  await expectNotThrottled(page);
  await bug('D-11', {
    symptom: async () => {
      await expect(confirmationOf(registerForm(page))).toHaveText(registered(lower.code));
      await open(page, '/vendors');
      await searchVendors(page, first.code);
      expect((await listedVendors(page)).sort()).toEqual([first.name, lower.name].sort());
      expect([(await vendorsWithCode(t, first.code)).length, (await vendorsWithCode(t, lower.code)).length]).toEqual([1, 1]);
    },
    fixed: async () => {
      // the duplicate-code refusal, naming the code (typed or on file)
      await expect(refusalOf(registerForm(page)).locator('.t')).toHaveText(
        new RegExp(`^a vendor with code (${first.code}|${lower.code}) already exists \\(CONFLICT, request [^)]+\\)$`),
      );
      expect(await vendorsWithCode(t, lower.code)).toEqual([]);
    },
  });
});
