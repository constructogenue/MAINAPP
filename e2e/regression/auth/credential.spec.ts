import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { bug, isOpen } from '../support/known-bugs';
import { COOKIE, ORIGIN } from '../support/env';
import {
  ENTITLEMENTS,
  GREETING,
  accountButton,
  anonContext,
  closeContexts,
  cookieOf,
  credentialField,
  shownName,
  signInVia,
  userOf,
  webSignOut,
  whoami,
  ERROR_PAGE,
  identityProviderControl,
} from './_helpers';

/**
 * T-AUTH: what the staff app's session actually is. Under `AUTH_PROVIDER=local`
 * the credential is the address, the cookie holds it verbatim, and the API
 * takes it as the bearer (report A-1, B-2, C-9).
 */

test.afterEach(async () => {
  await closeContexts();
});

/** The hint under the Credential field, verbatim (`apps/web/app/sign-in/form.tsx`). */
const HINT_NOW = 'Whatever the identity provider issued you. It is used once, to sign you in: this browser keeps a session, not this.';
/** What it said while the cookie held the credential. */
const HINT = 'Whatever the configured identity provider issued you. It is stored in an httpOnly cookie and forwarded; this app never inspects it.';

test('T-AUTH-060 · The session cookie is not readable by page script', async ({ browser, tenant }) => {
  const { context, page } = await anonContext(browser, 'web');
  await signInVia(page, ORIGIN.web, userOf(tenant, 'finance'));
  await expect(page).toHaveURL(`${ORIGIN.web}/`);
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    const visible = await page.evaluate(() => document.cookie);
    expect(visible).not.toContain(COOKIE.web);
    expect(visible).not.toContain('ses_');
  }
  expect((await cookieOf(context, 'web'))?.httpOnly).toBe(true);
});

test('T-AUTH-061 · The cookie is the raw credential, and sign-out does not revoke it', { tag: ['@bug'] }, async ({ browser, tenant }) => {
  const finance = userOf(tenant, 'finance');
  const { context, page } = await anonContext(browser, 'web');
  await signInVia(page, ORIGIN.web, finance);
  await expect(page).toHaveURL(`${ORIGIN.web}/`);
  const cookie = await cookieOf(context, 'web');
  expect(cookie).toBeDefined();
  if (cookie === undefined) return;
  // Next percent-encodes the stored value; the credential is the decoded one
  const stored = decodeURIComponent(cookie.value);

  await webSignOut(page);
  expect(await cookieOf(context, 'web')).toBeUndefined();
  // the stolen copy, put back
  await context.addCookies([{ name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path, httpOnly: true, secure: cookie.secure, sameSite: cookie.sameSite }]);
  await page.goto('/');
  const afterSignOut = await whoami(stored);

  await bug('RPT-B-2', {
    symptom: async () => {
      expect(stored).toBe(finance);
      await expect(page).toHaveURL(`${ORIGIN.web}/`);
      await expect(page.getByRole('heading', { level: 1 }).first()).toHaveText(GREETING);
      await expect(accountButton(page)).toHaveAttribute('aria-label', `Account menu for ${await shownName(tenant, finance)}, finance`);
      expect(afterSignOut.status).toBe(200);
    },
    fixed: async () => {
      expect(stored).not.toContain(finance);
      await expect(page).toHaveURL(`${ORIGIN.web}/sign-in`);
      // a request that identifies nobody: 401 once CF-RG-47 lands, as `expectNobody` also says
      expect(afterSignOut.status).toBe(isOpen('CF-RG-47') ? 403 : 401);
    },
  });
});

test('T-AUTH-062 · A bearer that is only an address authenticates as that person', { tag: ['@bug'] }, async ({ browser, tenant }) => {
  // no sign-in at all: the address, typed into a header
  const res = await api(userOf(tenant, 'director')).get<{ roles: string[] }>(ENTITLEMENTS);
  const { page } = await anonContext(browser, 'web');
  await page.goto('/sign-in');

  await bug(['RPT-A-1', 'RPT-E-2'], {
    symptom: async () => {
      expect(res.status).toBe(200);
      expect(res.body.roles).toEqual(['director']);
      // one typed field, nothing else: no identity-provider redirect, no second factor
      await expect(page).toHaveURL(`${ORIGIN.web}/sign-in`);
      await expect(page.locator('form input:not([type="hidden"])')).toHaveCount(1);
      await expect(credentialField(page)).toBeVisible();
      await expect(page.locator('a[href^="http"]')).toHaveCount(0);
    },
    fixed: async () => {
      expect(res.status).toBe(401);
      // the sign-in page, whole — not an error page — handing off to the
      // identity provider, and no typed credential field
      expect(await page.getByText(ERROR_PAGE).count()).toBe(0);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Construct-O-Genie');
      await expect(identityProviderControl(page).first()).toBeVisible();
      await expect(credentialField(page)).toHaveCount(0);
    },
  });
});

test('T-AUTH-063 · The credential field invites browsers to save a shared key', { tag: ['@bug'] }, async ({ browser }) => {
  const { page } = await anonContext(browser, 'web');
  await page.goto('/sign-in');
  await bug('RPT-C-9', {
    symptom: async () => {
      await expect(credentialField(page)).toHaveAttribute('autocomplete', 'username');
      expect(await credentialField(page).evaluate((el) => (el as HTMLInputElement).type)).toBe('text');
      await expect(page.locator('form .field .hint')).toHaveText(HINT);
    },
    fixed: async () => {
      // not offered to autofill, and what it opens is a session, which is what the browser keeps
      expect(await page.getByText(ERROR_PAGE).count()).toBe(0);
      await expect(credentialField(page)).toHaveAttribute('autocomplete', 'off');
      await expect(page.locator('form .field .hint')).toHaveText(HINT_NOW);
    },
  });
  // No typed credential at all needs an identity provider to hand off to, and there is none yet (RPT-A-1, held). A control
  // for one now would do nothing.
  await bug('RPT-A-1', {
    symptom: async () => {
      await expect(credentialField(page)).toBeVisible();
    },
    fixed: async () => {
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Construct-O-Genie');
      await expect(identityProviderControl(page).first()).toBeVisible();
      await expect(credentialField(page)).toHaveCount(0);
    },
  });
});
