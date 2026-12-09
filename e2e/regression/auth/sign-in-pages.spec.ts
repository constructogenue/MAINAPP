import { test, expect } from '../support/fixtures';
import { COOKIE, ORIGIN, type AppName } from '../support/env';
import {
  HEADINGS,
  anonContext,
  closeContexts,
  cookieCredential,
  cookieOf,
  credentialField,
  poolClient,
  poolProject,
  signInButton,
  signInVia,
  userOf,
} from './_helpers';

/**
 * T-AUTH: the four sign-in screens as a signed-out browser meets them, and
 * the redirects that bring it there.
 */

test.afterEach(async () => {
  await closeContexts();
});

async function expectSignInScreen(page: import('@playwright/test').Page, app: AppName): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`^${ORIGIN[app]}/sign-in`));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(HEADINGS[app].h1);
  await expect(page.locator('p.subtitle')).toHaveText(HEADINGS[app].sub);
  await expect(page.getByLabel('Credential')).toBeVisible();
  await expect(signInButton(page)).toHaveText('Sign in');
}

test('T-AUTH-001 · Web sign-in renders', async ({ browser }) => {
  const { page } = await anonContext(browser, 'web');
  await page.goto('/sign-in');
  await expectSignInScreen(page, 'web');
  // the label is bound to the field, not merely beside it
  await expect(page.getByLabel('Credential')).toHaveAttribute('id', 'credential');
  await expect(credentialField(page)).toHaveAttribute('autocomplete', 'off');
  await expect(credentialField(page)).toHaveAttribute('required', '');
  await expect(signInButton(page)).toBeEnabled();
  // the one screen outside the shell: no top bar, no sidebar
  await expect(page.locator('header button.me')).toHaveCount(0);
  await expect(page.locator('aside.side')).toHaveCount(0);
  await expect(page.locator('nav[aria-label="Main"]')).toHaveCount(0);
});

test('T-AUTH-002 · Vendor portal sign-in renders', async ({ browser }) => {
  const { page } = await anonContext(browser, 'vendor-portal');
  await page.goto('/sign-in');
  await expectSignInScreen(page, 'vendor-portal');
});

test('T-AUTH-003 · Client portal sign-in renders', async ({ browser }) => {
  const { page } = await anonContext(browser, 'client-portal');
  await page.goto('/sign-in');
  await expectSignInScreen(page, 'client-portal');
});

test('T-AUTH-004 · Admin console sign-in renders', async ({ browser }) => {
  const { page } = await anonContext(browser, 'admin');
  await page.goto('/sign-in');
  await expectSignInScreen(page, 'admin');
});

test('T-AUTH-005 · Signed-out deep link is sent to sign-in with `next`', async ({ browser, tenant }) => {
  const project = await poolProject(tenant, 'boq');
  const deep = `/projects/${project.id}/boq?sort=amount%3Adesc`;
  const res = await fetch(`${ORIGIN.web}${deep}`, { redirect: 'manual' });
  expect(res.status).toBe(307);
  const location = new URL(res.headers.get('location') ?? '', ORIGIN.web);
  expect(`${location.pathname}${location.search}`).toBe(`/sign-in?next=%2Fprojects%2F${project.id}%2Fboq%3Fsort%3Damount%253Adesc`);

  const { page } = await anonContext(browser, 'web');
  await page.goto(deep);
  await expect(page).toHaveURL(/\/sign-in\?next=/);
  await expect(page.locator('input[type="hidden"][name="next"]')).toHaveValue(deep);
});

test('T-AUTH-007 · Vendor portal signed out redirects to its sign-in', async ({ browser }) => {
  const { page } = await anonContext(browser, 'vendor-portal');
  await page.goto('/bills');
  // with the path asked for, to come back to it (CF-RG-99)
  await expect(page).toHaveURL(`${ORIGIN['vendor-portal']}/sign-in?next=${encodeURIComponent('/bills')}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Vendor portal');
  // no bill data: the signed-in layout (its bar, its body, its tables) never drew
  await expect(page.locator('.p-body')).toHaveCount(0);
  await expect(page.locator('table')).toHaveCount(0);
});

test('T-AUTH-008 · Client portal signed out redirects to its sign-in', async ({ browser, tenant }) => {
  const client = await poolClient(tenant);
  const { page } = await anonContext(browser, 'client-portal');
  await page.goto(`/projects/${client.subjectId}`);
  // with the path asked for, to come back to it (CF-RG-99)
  await expect(page).toHaveURL(`${ORIGIN['client-portal']}/sign-in?next=${encodeURIComponent(`/projects/${client.subjectId}`)}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Client portal');
});

test('T-AUTH-009 · Admin console signed out redirects to its sign-in', async ({ browser }) => {
  const { page } = await anonContext(browser, 'admin');
  await page.goto('/');
  await expect(page).toHaveURL(`${ORIGIN.admin}/sign-in`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Platform administration');
  await expect(page.locator('table')).toHaveCount(0);
  await expect(page.getByText('Organisations')).toHaveCount(0);
});

test('T-AUTH-022 · Four origins keep four separate sessions', async ({ browser, tenant }) => {
  const { context, page } = await anonContext(browser, 'web');
  await signInVia(page, ORIGIN.web, userOf(tenant, 'admin'));
  await expect(page).toHaveURL(`${ORIGIN.web}/`);

  await page.goto(`${ORIGIN['vendor-portal']}/`);
  await expect(page).toHaveURL(`${ORIGIN['vendor-portal']}/sign-in`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Vendor portal');
  await page.goto(`${ORIGIN.admin}/`);
  await expect(page).toHaveURL(`${ORIGIN.admin}/sign-in`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Platform administration');

  // each app's cookie name is distinct: what actually keeps the sessions apart
  expect(Object.values(COOKIE).sort()).toEqual(['__Host-cog_admin_session', '__Host-cog_client_session', '__Host-cog_session', '__Host-cog_vendor_session']);
  // Cookies are scoped by host, not by port (RFC 6265 §8.5): the staff app's
  // cookie IS in the jar for localhost:3002 (plan row corrected 2026-10-01).
  // Neither portal reads it — both still sent the browser to sign-in above.
  const leaked = await cookieOf(context, 'web', ORIGIN['vendor-portal']);
  expect(leaked?.name).toBe(COOKIE.web);
  expect(await cookieCredential(context, 'web', ORIGIN['vendor-portal'])).toBe(userOf(tenant, 'admin'));
  const vendorJar = (await context.cookies(ORIGIN['vendor-portal'])).map((c) => c.name);
  expect(vendorJar).not.toContain(COOKIE['vendor-portal']);
  expect(vendorJar).not.toContain(COOKIE.admin);
});
