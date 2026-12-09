import { expect, type Browser, type Page } from '@playwright/test';
import { formHydrated } from '../support/hydration';
import { expectNotThrottled } from '../support/throttle';
import { closeContexts, failureContext } from '../auth/_helpers';
import { PATH, field, formBy, okIn, section, submitOf } from '../settings/_helpers-b';
import { open } from './_helpers';

/**
 * Steps shared by J6 (the administrator brings a person in) and J7 (a new tenant's first run): inviting through
 * Settings › People, and following the invitation link in a browser that holds no session.
 */

/** Settings › People › Invite someone, as a person types it. Returns the link on the notice ("Copy this link now"). */
export async function inviteThroughPeople(page: Page, email: string, displayName: string): Promise<string> {
  await open(page, PATH.people);
  const form = await formBy(section(page, 'Invite someone'), 'Create invitation link');
  await formHydrated(form);
  await field(form, 'email').fill(email);
  await field(form, 'displayName').fill(displayName);
  await field(form, 'kind').selectOption('staff');
  await submitOf(form).click();
  await expect(okIn(form)).toContainText(`staff invitation for ${email}, valid until `);
  await expect(okIn(form)).toContainText('Copy this link now — it is not retrievable afterwards: http://localhost:3000/?invite=');
  const link = ((await okIn(form).textContent()) ?? '').split(' ').pop() ?? '';
  expect(link).toMatch(/^http:\/\/localhost:3000\/\?invite=[A-Za-z0-9_-]{32,256}$/);
  return link;
}

export const NOT_AN_ACCOUNT = 'That credential does not resolve to an account here.';

/**
 * Open the invitation link in a browser with no session and sign in with the invitee's address (CF-NEW-03). The failed
 * sign-in is charged to an address of this test's own (`failureContext`). `check` runs while the page is open, with
 * whether the sign-in was refused and the URL the link landed on (CF-NEW-03's Actual is `/sign-in?next=…`, so only its
 * symptom may assert it); the context is closed afterwards.
 */
export async function followInvitation(
  browser: Browser,
  testId: string,
  link: string,
  email: string,
  check: (page: Page, refused: boolean, landedOn: string) => Promise<void>,
): Promise<void> {
  const { page } = await failureContext(browser, testId);
  try {
    await page.goto(link);
    const landedOn = page.url();
    const credential = page.getByLabel('Credential');
    // a fix may redeem the link without asking who is signing in; the sign-in form is filled only when it is drawn
    if (await credential.isVisible()) {
      await credential.fill(email);
      await page.getByRole('button', { name: /sign in/i }).click();
    }
    const refusal = page.getByText(NOT_AN_ACCOUNT);
    // attached, not visible: a person just redeemed with no role yet has a menu with nothing in it
    await expect(refusal.or(page.locator('nav.side-nav[aria-label="Main"]')).first()).toBeAttached();
    await expectNotThrottled(page);
    await check(page, (await refusal.count()) > 0, landedOn);
  } finally {
    await closeContexts();
  }
}
