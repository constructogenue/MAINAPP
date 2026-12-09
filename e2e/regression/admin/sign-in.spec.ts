import type { Browser, BrowserContext, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { cookieCredential } from '../auth/_helpers';
import { COOKIE, DEAD_ORIGIN, ORIGIN, sessionFor } from '../support/env';
import { BIDISHA, ELIZABETH, OPERATOR, PLATFORM_REFUSAL, SHALINI, SIGN_IN_REFUSED, expectNoPost, holdPosts } from './_helpers';

/**
 * T-ADM: operator sign-in `/sign-in` (SCR-002, CTL-340) and Sign out (CTL-341).
 *
 * These submit the real form, wrong credentials included (002, 003). That is
 * as the plan writes them: operator sign-in is checked against
 * `/platform/v1/tenants` through the platform verifier, not the tenant
 * resolver, so it spends none of the sign-in failure budget (report C-8).
 */

const opened: BrowserContext[] = [];
test.afterEach(async () => {
  for (const c of opened.splice(0)) await c.close();
});

async function freshPage(browser: Browser, origin = ORIGIN.admin): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL: origin, timezoneId: 'Asia/Kolkata', locale: 'en-IN' });
  opened.push(context);
  return { context, page: await context.newPage() };
}

async function adminCookie(context: BrowserContext, origin = ORIGIN.admin) {
  return (await context.cookies(origin)).find((c) => c.name === COOKIE.admin);
}

async function submit(page: Page, credential: string): Promise<void> {
  await page.getByLabel('Credential').fill(credential);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

test('T-ADM-001 · Operator signs in', async ({ browser }) => {
  const { context, page } = await freshPage(browser);
  await page.goto('/sign-in');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Platform administration');
  await expect(page.getByText('Sign in with a platform account.', { exact: true })).toBeVisible();

  await holdPosts(page); // so the pending label can be seen
  await page.getByLabel('Credential').fill(OPERATOR);
  const button = page.getByRole('button', { name: /Sign in|Checking…/ });
  await button.click();
  await expect(button).toHaveText('Checking…');
  await expect(button).toBeDisabled();

  await page.waitForURL(`${ORIGIN.admin}/`);
  const bar = page.locator('header.topbar');
  await expect(bar.locator('.tenant')).toHaveText('Operator console');
  await expect(bar.locator('summary.me')).toHaveAttribute('aria-label', `Account menu for ${OPERATOR}`);

  const cookie = await adminCookie(context);
  expect(cookie, 'the console\'s session cookie is set').toBeDefined();
  if (cookie === undefined) return;
  // a session, not the credential that opened it, and it is this operator's
  expect(decodeURIComponent(cookie.value)).not.toContain(OPERATOR);
  expect(await cookieCredential(context, 'admin')).toBe(OPERATOR);
  expect(cookie.httpOnly).toBe(true);
  expect(cookie.sameSite).toBe('Strict');
  expect(cookie.path).toBe('/');
  // maxAge 8 h (`lib/session.ts`): the expiry is 8 h from the response, to within the test's own runtime
  const hours = (cookie.expires * 1000 - Date.now()) / 3_600_000;
  expect(Math.round(hours * 10) / 10).toBe(8);

  const who = await api(decodeURIComponent(cookie.value)).get<{ kind: string }>('/platform/v1/whoami');
  expect(who.status).toBe(200);
  expect(who.body.kind).toBe('platform');

  // rule: the new state holds after a reload
  await page.reload();
  await expect(page).toHaveURL(`${ORIGIN.admin}/`);
  await expect(page.locator('header.topbar .tenant')).toHaveText('Operator console');
});

test('T-ADM-002 · A tenant staff credential cannot sign in', async ({ browser }) => {
  const { context, page } = await freshPage(browser);
  await page.goto('/sign-in');
  await submit(page, SHALINI);
  await expect(page.locator('.notice.refused')).toHaveText(SIGN_IN_REFUSED);
  await expect(page).toHaveURL(`${ORIGIN.admin}/sign-in`);
  expect(await adminCookie(context)).toBeUndefined();

  const res = await api(SHALINI).get<{ message: string }>('/platform/v1/tenants');
  expect(res.status).toBe(403);
  expect(res.body.message).toBe(PLATFORM_REFUSAL);

  await page.reload();
  await expect(page).toHaveURL(`${ORIGIN.admin}/sign-in`);
  expect(await adminCookie(context)).toBeUndefined();
});

test('T-ADM-003 · A vendor or client credential cannot sign in', async ({ browser }) => {
  for (const credential of [BIDISHA, ELIZABETH]) {
    const { context, page } = await freshPage(browser);
    await page.goto('/sign-in');
    await submit(page, credential);
    // word for word the staff credential's message: no enumeration oracle
    await expect(page.locator('.notice.refused'), credential).toHaveText(SIGN_IN_REFUSED);
    await expect(page).toHaveURL(`${ORIGIN.admin}/sign-in`);
    expect(await adminCookie(context), credential).toBeUndefined();
  }
});

test('T-ADM-004 · Sign-in with the API unreachable', async ({ browser }) => {
  const { context, page } = await freshPage(browser, DEAD_ORIGIN.admin);
  await page.goto('/sign-in');
  await submit(page, OPERATOR);
  await expect(page.locator('.notice.refused')).toHaveText('The API is not reachable. Nothing was signed in.');
  await expect(page).toHaveURL(`${DEAD_ORIGIN.admin}/sign-in`);
  expect(await adminCookie(context, DEAD_ORIGIN.admin)).toBeUndefined();
});

test('T-ADM-005 · E1: an empty credential', async ({ browser }) => {
  const { page } = await freshPage(browser);
  await page.goto('/sign-in');
  const input = page.getByLabel('Credential');
  await expectNoPost(page, async () => {
    await page.getByRole('button', { name: 'Sign in' }).click();
  });
  await expect(input).toHaveJSProperty('validity.valueMissing', true);
  expect(await input.evaluate((el) => el.matches(':invalid'))).toBe(true);

  await submit(page, '   ');
  await expect(page.locator('.notice.refused')).toHaveText('Enter your credential.');
  await expect(page).toHaveURL(`${ORIGIN.admin}/sign-in`);
});

test('T-ADM-006 · Operator signs out', async ({ asUser }) => {
  const page = await asUser(OPERATOR, 'admin');
  const context = page.context();
  // a staff session on :3000, planted beforehand: sign-out must not touch it
  const web = new URL(ORIGIN.web);
  const planted = await sessionFor(SHALINI);
  await context.addCookies([{ name: COOKIE.web, value: planted, domain: web.hostname, path: '/', httpOnly: true, sameSite: 'Strict', secure: true }]);

  await page.goto('/');
  await page.locator('summary.me').click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(`${ORIGIN.admin}/sign-in`);

  await page.goto('/');
  await expect(page).toHaveURL(`${ORIGIN.admin}/sign-in`);

  const cookies = await context.cookies([ORIGIN.admin, ORIGIN.web]);
  expect(cookies.filter((c) => c.name === COOKIE.admin)).toEqual([]);
  const staff = cookies.filter((c) => c.name === COOKIE.web);
  expect(staff.map((c) => c.value)).toEqual([planted]);
  // and it is still a session: the console's sign-out ended only its own
  expect((await api(planted).get('/api/v1/identity/me')).status).toBe(200);
});
