import type { BrowserContext, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { DEAD_ORIGIN, ORIGIN, type AppName } from '../support/env';
import {
  CLIENT_PROJECTS,
  EMPTY,
  OPERATOR,
  PLATFORM_TENANTS,
  UNREACHABLE,
  VENDOR_ORDERS,
  anonContext,
  bhitarang,
  closeContexts,
  cookieCredential,
  cookieOf,
  credentialField,
  expectNoCookie,
  expectRefused,
  holdSignIn,
  isSignInPost,
  poolClient,
  poolVendor,
  portalAccount,
  refusal,
  signInButton,
  signInVia,
  ERROR_PAGE,
  secondStep,
  expectClientHome,
  expectOrganisations,
  expectVendorHome,
} from './_helpers';

/**
 * T-AUTH: the vendor portal (`:3002`), the client portal (`:3003`) and the
 * operator console (`:3001`) sign-in forms. Each offers the credential to the
 * one surface that app uses (`apps/*\/app/actions/session.ts`) and lands on
 * `/`; none of them carries `next`.
 */

test.afterEach(async () => {
  await closeContexts();
});

// ------------------------------------------------------------ landings --

// ------------------------------------------------------------ shared edges --

/** E1: the browser blocks an empty field; with `required` removed, the action refuses it. */
async function emptyCredential(page: Page, context: BrowserContext, app: AppName): Promise<void> {
  await page.goto('/sign-in');
  let posts = 0;
  page.on('request', (r) => {
    if (isSignInPost(r.url(), r.method())) posts += 1;
  });
  await signInButton(page).click();
  await expect(page.locator('#credential:invalid')).toHaveCount(1);
  expect(await credentialField(page).evaluate((el) => (el as HTMLInputElement).validationMessage)).toBe('Please fill out this field.');
  // proving an absence: give a request that should not happen the time it would take
  await page.waitForTimeout(500);
  expect(posts).toBe(0);
  await credentialField(page).evaluate((el) => el.removeAttribute('required'));
  await Promise.all([page.waitForResponse((r) => isSignInPost(r.url(), r.request().method())), signInButton(page).click()]);
  await expectRefused(page, EMPTY);
  expect(posts).toBe(1);
  await expectNoCookie(context, app);
}

/** E5: the dead-API copy of the app refuses with the unreachable wording, and keeps the form. */
async function deadApi(page: Page, context: BrowserContext, app: AppName, credential: string): Promise<void> {
  await signInVia(page, DEAD_ORIGIN[app], credential);
  await expect(refusal(page)).toHaveText(UNREACHABLE);
  await expect(page).toHaveURL(`${DEAD_ORIGIN[app]}/sign-in`);
  await expect(credentialField(page)).toBeVisible();
  await expectNoCookie(context, app);
  // with an invitation in the link: the same words, and no error page
  await signInVia(page, DEAD_ORIGIN[app], credential, `/?invite=${'a'.repeat(43)}`);
  await expect(refusal(page)).toHaveText(UNREACHABLE);
  await expectNoCookie(context, app);
}

/** E7: a double click while the first submit is held sends one action POST. */
async function doubleClick(page: Page, credential: string): Promise<() => number> {
  await page.goto('/sign-in');
  // held 1 s so the second click lands while the first is in flight
  const held = await holdSignIn(page, 1_000);
  await credentialField(page).fill(credential);
  await signInButton(page).dblclick();
  return held.posts;
}

// ------------------------------------------------------------ vendor portal --

test('T-AUTH-015 · Vendor portal sign-in, happy path', async ({ browser, tenant }) => {
  const vendor = await poolVendor(tenant);
  const { context, page } = await anonContext(browser, 'vendor-portal');
  await signInVia(page, ORIGIN['vendor-portal'], vendor.email);
  await expectVendorHome(page, vendor.subjectName);
  await page.reload();
  await expectVendorHome(page, vendor.subjectName);
  const cookie = await cookieOf(context, 'vendor-portal');
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.sameSite).toBe('Strict');
  // the session is this person's, and it is what the API believes, not the address beside it
  expect(await cookieCredential(context, 'vendor-portal')).toBe(vendor.email);
  const credential = decodeURIComponent((await cookieOf(context, 'vendor-portal'))?.value ?? '');
  expect((await api(credential ?? '').get(VENDOR_ORDERS)).status).toBe(200);
});

test('T-AUTH-036 · E1 vendor: empty credential', async ({ browser }) => {
  const { context, page } = await anonContext(browser, 'vendor-portal');
  await emptyCredential(page, context, 'vendor-portal');
});

test('T-AUTH-038 · E3 vendor: padded credential is trimmed', async ({ browser, tenant }) => {
  const vendor = await poolVendor(tenant);
  const { context, page } = await anonContext(browser, 'vendor-portal');
  await signInVia(page, ORIGIN['vendor-portal'], `  ${vendor.email}  `);
  await expectVendorHome(page, vendor.subjectName);
  await page.reload();
  await expectVendorHome(page, vendor.subjectName);
  expect(await cookieCredential(context, 'vendor-portal')).toBe(vendor.email);
});

test('T-AUTH-041 · E5 vendor: API unreachable', async ({ browser, tenant }) => {
  const vendor = await poolVendor(tenant);
  const { context, page } = await anonContext(browser, 'vendor-portal', { dead: true });
  await deadApi(page, context, 'vendor-portal', vendor.email);
});

test('T-AUTH-042 · E7 vendor: a double click signs in once', async ({ browser, tenant }) => {
  const vendor = await poolVendor(tenant);
  const { page } = await anonContext(browser, 'vendor-portal');
  const posts = await doubleClick(page, vendor.email);
  await expectVendorHome(page, vendor.subjectName);
  expect(posts()).toBe(1);
  await page.reload();
  await expectVendorHome(page, vendor.subjectName);
});

// ------------------------------------------------------------ client portal --

test('T-AUTH-016 · Client portal sign-in, happy path', async ({ browser, tenant }) => {
  const client = await poolClient(tenant);
  const { context, page } = await anonContext(browser, 'client-portal');
  await signInVia(page, ORIGIN['client-portal'], client.email);
  await expectClientHome(page, { id: client.subjectId, name: client.subjectName });
  await page.reload();
  await expectClientHome(page, { id: client.subjectId, name: client.subjectName });
  const cookie = await cookieOf(context, 'client-portal');
  expect(cookie?.httpOnly).toBe(true);
  expect(cookie?.sameSite).toBe('Strict');
  // the session is this person's, and it is what the API believes, not the address beside it
  expect(await cookieCredential(context, 'client-portal')).toBe(client.email);
  const credential = decodeURIComponent((await cookieOf(context, 'client-portal'))?.value ?? '');
  const res = await api(credential ?? '').get<{ items: Array<{ id: string }> }>(CLIENT_PROJECTS);
  expect(res.status).toBe(200);
  expect(res.body.items.map((p) => p.id)).toEqual([client.subjectId]);
});

test('T-AUTH-043 · E1 client: empty credential', async ({ browser }) => {
  const { context, page } = await anonContext(browser, 'client-portal');
  await emptyCredential(page, context, 'client-portal');
});

test('T-AUTH-045 · E3 client: padded credential is trimmed', async ({ browser, tenant }) => {
  const client = await poolClient(tenant);
  const { context, page } = await anonContext(browser, 'client-portal');
  await signInVia(page, ORIGIN['client-portal'], `  ${client.email}  `);
  await expectClientHome(page, { id: client.subjectId, name: client.subjectName });
  await page.reload();
  await expectClientHome(page, { id: client.subjectId, name: client.subjectName });
  expect(await cookieCredential(context, 'client-portal')).toBe(client.email);
});

test('T-AUTH-047 · E5 client: API unreachable', async ({ browser, tenant }) => {
  const client = await poolClient(tenant);
  const { context, page } = await anonContext(browser, 'client-portal', { dead: true });
  await deadApi(page, context, 'client-portal', client.email);
});

test('T-AUTH-048 · E7 client: a double click signs in once', async ({ browser, tenant }) => {
  const client = await poolClient(tenant);
  const { page } = await anonContext(browser, 'client-portal');
  const posts = await doubleClick(page, client.email);
  await expectClientHome(page, { id: client.subjectId, name: client.subjectName });
  expect(posts()).toBe(1);
  await page.reload();
  await expectClientHome(page, { id: client.subjectId, name: client.subjectName });
});

// ------------------------------------------------------------ operator console --

test('T-AUTH-017 · Admin console sign-in, happy path', async ({ browser }) => {
  const { context, page } = await anonContext(browser, 'admin');
  await signInVia(page, ORIGIN.admin, OPERATOR);
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expectOrganisations(page);
    // the bar names the operator, from whoami
    await expect(portalAccount(page)).toHaveAttribute('aria-label', `Account menu for ${OPERATOR}`);
  }
  // the session is this person's, and it is what the API believes, not the address beside it
  expect(await cookieCredential(context, 'admin')).toBe(OPERATOR);
  const credential = decodeURIComponent((await cookieOf(context, 'admin'))?.value ?? '');
  expect((await api(credential ?? '').get(PLATFORM_TENANTS)).status).toBe(200);
});

test('T-AUTH-049 · E1 admin: empty credential', async ({ browser }) => {
  const { context, page } = await anonContext(browser, 'admin');
  await emptyCredential(page, context, 'admin');
});

test('T-AUTH-051 · E3 admin: padded credential is trimmed', async ({ browser }) => {
  const { context, page } = await anonContext(browser, 'admin');
  await signInVia(page, ORIGIN.admin, `  ${OPERATOR}  `);
  await expectOrganisations(page);
  await page.reload();
  await expectOrganisations(page);
  expect(await cookieCredential(context, 'admin')).toBe(OPERATOR);
});

test('T-AUTH-053 · E5 admin: API unreachable', async ({ browser }) => {
  const { context, page } = await anonContext(browser, 'admin', { dead: true });
  await deadApi(page, context, 'admin', OPERATOR);
});

test('T-AUTH-054 · E7 admin: a double click signs in once', async ({ browser }) => {
  const { page } = await anonContext(browser, 'admin');
  const posts = await doubleClick(page, OPERATOR);
  await expectOrganisations(page);
  expect(posts()).toBe(1);
  await page.reload();
  await expectOrganisations(page);
});

test('T-AUTH-064 · The operator console signs in with an address alone', { tag: ['@bug'] }, async ({ browser }) => {
  const { page } = await anonContext(browser, 'admin');
  await signInVia(page, ORIGIN.admin, OPERATOR);
  await bug('RPT-C-10', {
    symptom: async () => {
      // one typed address, one press: the console, with no second step between
      await expectOrganisations(page);
      await expect(page.getByRole('heading', { name: 'Platform administration' })).toHaveCount(0);
      await page.reload();
      await expectOrganisations(page);
    },
    fixed: async () => {
      // a second factor or an identity-provider step stands between the
      // address and the console: that step is on screen (not an error page),
      // and the console is not
      expect(await page.getByText(ERROR_PAGE).count()).toBe(0);
      await expect(secondStep(page).first()).toBeVisible();
      await expect(page).not.toHaveURL(`${ORIGIN.admin}/`);
      await expect(page.getByRole('heading', { name: 'Organisations', level: 1 })).toHaveCount(0);
    },
  });
});

test('T-AUTH-079 · Sign-in writes nothing to the seeded tenant', async ({ browser }) => {
  const tenantId = await bhitarang();
  const snapshot = async () =>
    db.one(
      `SELECT (SELECT count(*)::int FROM identity.principals WHERE tenant_id = $1) AS principals,
              (SELECT max(created_at)::text FROM identity.principals WHERE tenant_id = $1) AS principals_last,
              (SELECT count(*)::int FROM identity.invites WHERE tenant_id = $1) AS invites,
              (SELECT max(created_at)::text FROM identity.invites WHERE tenant_id = $1) AS invites_last`,
      [tenantId],
    );
  const before = await snapshot();

  // T-AUTH-017's sign-in, then T-AUTH-051's
  const a = await anonContext(browser, 'admin');
  await signInVia(a.page, ORIGIN.admin, OPERATOR);
  await expectOrganisations(a.page);
  const b = await anonContext(browser, 'admin');
  await signInVia(b.page, ORIGIN.admin, `  ${OPERATOR}  `);
  await expectOrganisations(b.page);
  await a.page.reload();
  await expectOrganisations(a.page);
  await b.page.reload();
  await expectOrganisations(b.page);

  expect(await snapshot()).toEqual(before);
});
