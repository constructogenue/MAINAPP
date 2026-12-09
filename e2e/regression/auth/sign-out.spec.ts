import type { Browser, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { DEAD_ORIGIN, ORIGIN, type AppName } from '../support/env';
import { pageAs } from '../support/auth';
import {
  OPERATOR,
  clickNav,
  closeContexts,
  cookieOf,
  poolClient,
  poolVendor,
  portalSignOut,
  submitCredential,
  userOf,
  webSignOut,
  expectClientHome,
  expectOrganisations,
  expectVendorHome,
} from './_helpers';

/** T-AUTH: signing out of each app, and what a session that has ended does to the next click. */

test.afterEach(async () => {
  await closeContexts();
});

/** After sign-out: on `/sign-in`, still there after a reload, `/` sends back to it, and the app's cookie is gone. */
async function expectSignedOut(page: Page, app: AppName): Promise<void> {
  await expect(page).toHaveURL(`${ORIGIN[app]}/sign-in`);
  await page.reload();
  await expect(page).toHaveURL(`${ORIGIN[app]}/sign-in`);
  await page.goto(`${ORIGIN[app]}/`);
  await expect(page).toHaveURL(`${ORIGIN[app]}/sign-in`);
  expect(await cookieOf(page.context(), app)).toBeUndefined();
}

/** With the API out of reach the session cannot be ended, and it runs out on its own: the person is still signed out here. */
async function signsOutWithNoApi(browser: Browser, app: AppName, credential: string, signOut: (page: Page) => Promise<void>): Promise<void> {
  const { context, page } = await pageAs(browser, app, credential, { dead: true });
  try {
    await page.goto(`${DEAD_ORIGIN[app]}/`);
    await signOut(page);
    await expect(page).toHaveURL(`${DEAD_ORIGIN[app]}/sign-in`);
    expect(await cookieOf(context, app, DEAD_ORIGIN[app])).toBeUndefined();
  } finally {
    await context.close();
  }
}

test('T-AUTH-018 · Web sign-out', async ({ as, browser, tenant }) => {
  const page = await as('engineer');
  await page.goto('/');
  await expect(page).toHaveURL(`${ORIGIN.web}/`);
  await webSignOut(page);
  await expectSignedOut(page, 'web');
  await signsOutWithNoApi(browser, 'web', userOf(tenant, 'engineer'), webSignOut);
});

test('T-AUTH-019 · Vendor portal sign-out', async ({ tenant, asUser, browser }) => {
  const vendor = await poolVendor(tenant);
  const page = await asUser(vendor.email, 'vendor-portal');
  await page.goto('/');
  await expectVendorHome(page, vendor.subjectName);
  await portalSignOut(page);
  await expectSignedOut(page, 'vendor-portal');
  await signsOutWithNoApi(browser, 'vendor-portal', vendor.email, portalSignOut);
});

test('T-AUTH-020 · Client portal sign-out', async ({ tenant, asUser, browser }) => {
  const client = await poolClient(tenant);
  const page = await asUser(client.email, 'client-portal');
  await page.goto('/');
  await expectClientHome(page, { id: client.subjectId, name: client.subjectName });
  await portalSignOut(page);
  await expectSignedOut(page, 'client-portal');
  await signsOutWithNoApi(browser, 'client-portal', client.email, portalSignOut);
});

test('T-AUTH-021 · Admin console sign-out', async ({ asUser, browser }) => {
  const page = await asUser(OPERATOR, 'admin');
  await page.goto('/');
  await expectOrganisations(page);
  await portalSignOut(page);
  await expectSignedOut(page, 'admin');
  await signsOutWithNoApi(browser, 'admin', OPERATOR, portalSignOut);
});

test("T-AUTH-023 · Sign-out in one tab ends the other tab's session", async ({ as }) => {
  const a = await as('designer');
  await a.goto('/documents');
  await expect(a).toHaveURL(`${ORIGIN.web}/documents`);
  const b = await a.context().newPage();
  await b.goto('/documents');
  await expect(b).toHaveURL(`${ORIGIN.web}/documents`);

  await webSignOut(a);
  await clickNav(b, 'Sales', 'Leads');
  await expect(b).toHaveURL(`${ORIGIN.web}/sign-in?next=%2Fcrm`);
  await b.reload();
  await expect(b).toHaveURL(`${ORIGIN.web}/sign-in?next=%2Fcrm`);
});

test('T-AUTH-024 · Session end, then sign in again, lands back on the page', async ({ tenant, as }) => {
  const page = await as('accountant');
  await page.goto('/money/bills');
  await expect(page).toHaveURL(`${ORIGIN.web}/money/bills`);
  // stands in for the cookie's 8-hour expiry
  await page.context().clearCookies();
  await clickNav(page, 'Money', 'Payments');
  await expect(page).toHaveURL(`${ORIGIN.web}/sign-in?next=%2Fmoney%2Fpayments`);
  await submitCredential(page, userOf(tenant, 'accountant'));
  await expect(page).toHaveURL(`${ORIGIN.web}/money/payments`);
  await page.reload();
  await expect(page).toHaveURL(`${ORIGIN.web}/money/payments`);
});
