import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { COOKIE, ORIGIN, DEAD_ORIGIN } from '../support/env';
import { isOpen } from '../support/known-bugs';
import {
  BOQ_LINES,
  EMPTY,
  GREETING,
  UNREACHABLE,
  accountButton,
  anonContext,
  closeContexts,
  cookieCredential,
  cookieOf,
  credentialField,
  expectNoCookie,
  expectRefused,
  holdSignIn,
  isSignInPost,
  mainNav,
  poolProject,
  principalByEmail,
  refusal,
  shownName,
  signInButton,
  signInVia,
  submitCredential,
  userOf,
  watchSetCookies,
  whoami,
} from './_helpers';

/** T-AUTH: the staff app's sign-in form (`apps/web/app/sign-in`, `apps/web/app/actions/session.ts`). */

test.afterEach(async () => {
  await closeContexts();
});

/** Today, drawn: the address is `/` and the heading is the greeting (its part of the day is the server's clock). */
async function expectToday(page: Page): Promise<void> {
  await expect(page).toHaveURL(`${ORIGIN.web}/`);
  await expect(page.getByRole('heading', { level: 1 }).first()).toHaveText(GREETING);
}

test('T-AUTH-011 · Web sign-in, happy path, sets the credential cookie', async ({ browser, tenant }) => {
  const admin = userOf(tenant, 'admin');
  const { context, page } = await anonContext(browser, 'web');
  await signInVia(page, ORIGIN.web, admin);
  const signedInAt = Date.now();
  await expectToday(page);
  const label = `Account menu for ${await shownName(tenant, admin)}, admin`;
  await expect(accountButton(page)).toHaveAttribute('aria-label', label);
  await page.reload();
  await expectToday(page);
  await expect(accountButton(page)).toHaveAttribute('aria-label', label);

  const cookie = await cookieOf(context, 'web');
  expect(cookie).toBeDefined();
  if (cookie === undefined) return;
  expect(cookie.httpOnly).toBe(true);
  expect(cookie.sameSite).toBe('Strict');
  expect(cookie.path).toBe('/');
  // Secure in every mode: `__Host-` requires it (`packages/contracts/src/session.ts`)
  expect(cookie.secure).toBe(true);
  expect(Math.abs(cookie.expires * 1000 - (signedInAt + 8 * 3600 * 1000))).toBeLessThan(60_000);

  // a session, not the credential that opened it: this person's, and what the API believes
  const session = decodeURIComponent(cookie.value);
  expect(session).not.toContain(admin);
  expect(await cookieCredential(context, 'web')).toBe(admin);
  const who = await whoami(session);
  expect(who.status).toBe(200);
  const row = await principalByEmail(tenant.id, admin);
  expect(who.body.principalId).toBe(String(row?.['id']));
});

test('T-AUTH-012 · Deep link survives sign-in, query included', async ({ browser, tenant }) => {
  const project = await poolProject(tenant, 'boq');
  const deep = `/projects/${project.id}/boq?sort=amount%3Adesc`;
  const { page } = await anonContext(browser, 'web');
  await page.goto(deep);
  await expect(page).toHaveURL(/\/sign-in\?next=/);
  await submitCredential(page, userOf(tenant, 'manager'));
  await expect(page).toHaveURL(`${ORIGIN.web}${deep}`);
  expect(page.url()).toBe(`${ORIGIN.web}${deep}`);

  // The query is carried through sign-in intact. The page does not sort by
  // it — nothing on the BOQ page sorts, and `boq/page.tsx:46` reads only
  // `new` (plan row corrected 2026-10-01) — so what is asserted is that the
  // BOQ page renders, with the project's lines, straight away and after a reload.
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    expect(page.url()).toBe(`${ORIGIN.web}${deep}`);
    const table = page.getByRole('table', { name: 'BOQ lines' });
    await expect(table).toBeVisible();
    for (const line of BOQ_LINES) await expect(table.getByText(line, { exact: true })).toHaveCount(1);
  }
});

test('T-AUTH-013 · Pending state while signing in', async ({ browser, tenant }) => {
  const { page } = await anonContext(browser, 'web');
  await page.goto('/sign-in');
  // held so the pending state is on screen long enough to be read (the plan's 1.5 s)
  await holdSignIn(page, 1_500);
  await credentialField(page).fill(userOf(tenant, 'admin'));
  await signInButton(page).click();
  await expect(signInButton(page)).toHaveText('Checking…');
  await expect(signInButton(page)).toBeDisabled();
  await expectToday(page);
  await page.reload();
  await expectToday(page);
});

test('T-AUTH-014 · Signing in again as someone else replaces the session', async ({ browser, tenant }) => {
  const finance = userOf(tenant, 'finance');
  const { context, page } = await anonContext(browser, 'web');
  await signInVia(page, ORIGIN.web, userOf(tenant, 'admin'));
  await expectToday(page);
  const first = decodeURIComponent((await cookieOf(context, 'web'))?.value ?? '');
  expect((await whoami(first)).status).toBe(200);
  await signInVia(page, ORIGIN.web, finance);
  await expectToday(page);
  // the session the cookie held has ended: nothing else could end it, its cookie being overwritten
  expect((await whoami(first)).status, 'the first session, after signing in again').not.toBe(200);

  const label = `Account menu for ${await shownName(tenant, finance)}, finance`;
  // The menu is finance's, not the administrator's: "Orders" is drawn, folded or not, exactly when finance holds
  // `purchase_orders`. While CF-RG-101 is open it does not; once closed, finance's grants as the roles route gives them
  // (a retired role grants nothing) decide, so both fixes the entry allows pass. The account label proves who is signed in.
  let financeOrders = false;
  if (!isOpen('CF-RG-101')) {
    const roles = expectStatus(
      await api(userOf(tenant, 'admin')).get<{ items: Array<{ key: string; modules: string[]; retired: boolean }> }>('/api/v1/identity/roles'),
      200,
      'read the roles',
    ).items;
    financeOrders = roles.find((r) => r.key === 'finance' && !r.retired)?.modules.includes('purchase_orders') ?? false;
  }
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(accountButton(page)).toHaveAttribute('aria-label', label);
    await expect(mainNav(page).locator('a[href="/purchase-orders"]')).toHaveCount(financeOrders ? 1 : 0);
  }
  // the session is this person's, and it is what the API believes, not the address beside it
  expect(await cookieCredential(context, 'web')).toBe(finance);
  const credential = decodeURIComponent((await cookieOf(context, 'web'))?.value ?? '');
  const who = await whoami(credential ?? '');
  expect(who.status).toBe(200);
  expect(who.body.principalId).toBe(String((await principalByEmail(tenant.id, finance))?.['id']));
});

test('T-AUTH-027 · E1 web: empty credential', async ({ browser }) => {
  const { context, page } = await anonContext(browser, 'web');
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
  const [res] = await Promise.all([page.waitForResponse((r) => isSignInPost(r.url(), r.request().method())), signInButton(page).click()]);
  expect(res.status()).toBe(200);
  await expectRefused(page, EMPTY);
  expect(posts).toBe(1);
  // "no call reached the API" is not observable from the browser; the action
  // returns "Enter your credential." before it builds a client (session.ts),
  // and the absent cookie is what that leaves behind
  await expectNoCookie(context, 'web');
});

test('T-AUTH-028 · E1 web: whitespace-only credential', async ({ browser }) => {
  const { context, page } = await anonContext(browser, 'web');
  await page.goto('/sign-in');
  await submitCredential(page, '   ');
  await expectRefused(page, EMPTY);
  await expectNoCookie(context, 'web');
});

test('T-AUTH-030 · E3 web: a padded credential is trimmed', async ({ browser, tenant }) => {
  const sales = userOf(tenant, 'sales');
  const { context, page } = await anonContext(browser, 'web');
  await signInVia(page, ORIGIN.web, `  ${sales}  `);
  await expectToday(page);
  await page.reload();
  await expectToday(page);
  expect(await cookieCredential(context, 'web')).toBe(sales);
});

test('T-AUTH-034 · E5 web: API unreachable at sign-in', async ({ browser, tenant }) => {
  const { context, page } = await anonContext(browser, 'web', { dead: true });
  await signInVia(page, DEAD_ORIGIN.web, userOf(tenant, 'admin'));
  await expect(refusal(page)).toHaveText(UNREACHABLE);
  await expect(page).toHaveURL(`${DEAD_ORIGIN.web}/sign-in`);
  await expect(credentialField(page)).toBeVisible();
  await expect(signInButton(page)).toBeEnabled();
  expect((await context.cookies()).map((c) => c.name)).not.toContain(COOKIE.web);
  // with an invitation in the link: the same words, and no error page
  await signInVia(page, DEAD_ORIGIN.web, userOf(tenant, 'admin'), `/?invite=${'a'.repeat(43)}`);
  await expect(refusal(page)).toHaveText(UNREACHABLE);
  expect((await context.cookies()).map((c) => c.name)).not.toContain(COOKIE.web);
});

test('T-AUTH-035 · E7 web: a double click signs in once', async ({ browser, tenant }) => {
  const { page } = await anonContext(browser, 'web');
  await page.goto('/sign-in');
  // held 1 s so the second click lands while the first is in flight
  const held = await holdSignIn(page, 1_000);
  const setCookies = watchSetCookies(page, COOKIE.web);
  await credentialField(page).fill(userOf(tenant, 'admin'));
  await signInButton(page).dblclick();
  await expectToday(page);
  expect(held.posts()).toBe(1);
  expect(setCookies()).toBe(1);
  await page.reload();
  await expectToday(page);
});

test('T-AUTH-080 · A refused sign-in on the dead instance does not lock the live one', async ({ browser, tenant, testId }) => {
  const dead = await anonContext(browser, 'web', { dead: true });
  for (let i = 0; i < 3; i += 1) {
    // Each attempt on a fresh page. The refusal reads the same every time, so one left by the last attempt passed for this
    // one's while it was still in flight; its late reset (the form resets once its action ends) then emptied the next
    // credential, the field's `required` stopped the press, and no request went (the closing run of clusters 6-8).
    await dead.page.goto('/sign-in');
    await submitCredential(dead.page, `nobody.${String(i)}.${testId.toLowerCase()}@navapath-interiors.example`);
    await expect(refusal(dead.page)).toHaveText(UNREACHABLE);
  }
  const live = await anonContext(browser, 'web');
  await signInVia(live.page, ORIGIN.web, userOf(tenant, 'admin'));
  await expectToday(live.page);
  await live.page.reload();
  await expectToday(live.page);
});
