import { expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { ORIGIN, DEAD_ORIGIN, sessionCookie, type AppName } from './env';

/**
 * Signing in, the way each app actually holds a session: its own `__Host-` cookie
 * holding a session the API issued for that credential (`e2e/routes.ts`).
 *
 * Setting the cookie skips the sign-in form, which T-AUTH tests exercise on
 * their own. Every other test signs in this way so that it does not spend the
 * web server's per-address sign-in budget (report C-8: 50 failures per 15
 * minutes lock out everyone on that app) on anything but auth tests.
 */

export async function signIn(context: BrowserContext, app: AppName, credential: string, origin = ORIGIN[app]): Promise<void> {
  await context.addCookies([await sessionCookie(app, credential, origin)]);
}

/** A fresh context and page, signed in to one app as one principal. */
export async function pageAs(browser: Browser, app: AppName, credential: string, options: { dead?: boolean } = {}): Promise<{ context: BrowserContext; page: Page }> {
  const origin = options.dead === true ? DEAD_ORIGIN[app] : ORIGIN[app];
  const context = await browser.newContext({ baseURL: origin, timezoneId: 'Asia/Kolkata', locale: 'en-IN' });
  await signIn(context, app, credential, origin);
  const page = await context.newPage();
  return { context, page };
}

/** Sign in through the real form: for T-AUTH tests only (it spends the sign-in budget on failure). */
export async function signInThroughForm(page: Page, app: AppName, credential: string, next?: string): Promise<void> {
  const path = next === undefined ? '/sign-in' : `/sign-in?next=${encodeURIComponent(next)}`;
  await page.goto(`${ORIGIN[app]}${path}`);
  await page.getByLabel('Credential').fill(credential);
  await page.getByRole('button', { name: /sign in/i }).click();
}

/**
 * What a form says once its session has ended (N-12): the kit's sentence for an API that saw no credential (CF-RG-74,
 * `messageFor`), with the code and the request it quotes, said once, and beside it the way to sign in again (`refused()`'s
 * `SIGN_IN_AGAIN`): sign-in in a new tab, so the page and what was typed on it stay to be sent again. Anchored whole, so the
 * link's own words are not counted as a second telling.
 */
export const SESSION_ENDED_SAID = /^Your session has ended\. Sign in again\. \(AUTH_REQUIRED, request [^)]+\)$/;

export async function expectToldSessionEnded(page: Page): Promise<void> {
  await expect(page.getByText(SESSION_ENDED_SAID)).toHaveCount(1);
  const link = signInAgainLink(page);
  await expect(link).toHaveCount(1);
  await expect(link).toHaveAttribute('href', '/sign-in');
  await expect(link).toHaveAttribute('target', '_blank');
}

/** The refusal's way to sign in again: in a new tab. */
export function signInAgainLink(page: Page): Locator {
  return page.getByRole('alert').getByRole('link', { name: 'Sign in again in a new tab', exact: true });
}
