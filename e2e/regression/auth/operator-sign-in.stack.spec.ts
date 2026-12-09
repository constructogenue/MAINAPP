import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { ORIGIN } from '../support/env';
import { email } from '../support/ids';
import { PLATFORM_OPERATOR } from '../../../scripts/demo-principals.mjs';
import {
  PLATFORM_TENANTS,
  PORTAL_REFUSED,
  anonContext,
  bucketHits,
  cookieCredential,
  expectOrganisations,
  closeContexts,
  expectNoCookie,
  expectRefused,
  identifierBucket,
  refusal,
  signInButton,
  signInVia,
  submitCredential,
  failureContext,
  addressBucket,
} from './_helpers';

/**
 * T-AUTH: whether the operator console counts a failed sign-in (CF-RG-02).
 *
 * The console's sign-in offers the credential to `/platform/v1/tenants`, whose
 * own middleware (`services/host/src/api/platform.ts`) charges the same sign-in
 * buckets as the resolver. `stack`: every attempt here is a refused credential,
 * charged to its own made-up identifier and to this browser's own address; the
 * eleventh is refused before it is tried, so each holds ten.
 */

test.afterEach(async () => {
  await closeContexts();
});

test("T-AUTH-084 · Operator console sign-in failures are counted like a tenant's", { tag: ['@bug'] }, async ({ browser, testId }) => {
  // Cause of the longer ceiling: up to 32 s waiting out a window's end (below)
  // plus 11 sign-ins and the operator's through the form, on top of the minute.
  test.setTimeout(100_000);
  // unique to the run: once CF-RG-02 is fixed, a rerun inside the same window
  // must not find this identifier's bucket already full
  const nobody = email('nobody', testId);
  const bucket = identifierBucket(nobody);
  // The buckets count in fixed 900-second windows aligned to the epoch
  // (`identity.rate_hit`); eleven attempts straddling a boundary would be
  // counted in two. With under 30 s of this window left, wait for the next.
  const left = 900 - (Math.floor(Date.now() / 1000) % 900);
  if (left < 30) await new Promise((r) => setTimeout(r, (left + 2) * 1000));

  const { context, page, address } = await failureContext(browser, testId, 0, 'admin');
  await page.goto(`${ORIGIN.admin}/sign-in`);
  const notices: string[] = [];
  for (let i = 0; i < 11; i += 1) {
    await submitCredential(page, nobody);
    await expect(refusal(page)).toBeVisible();
    await expect(signInButton(page)).toHaveText('Sign in');
    notices.push((await refusal(page).textContent()) ?? '');
  }
  await expect(page).toHaveURL(`${ORIGIN.admin}/sign-in`);
  await expectNoCookie(context, 'admin');
  const rows = Number(await db.value(`SELECT count(*)::int FROM identity.rate_windows WHERE bucket = $1`, [bucket]));

  /**
   * The real operator, signing in after the 11: Organisations, again after a
   * reload, and the cookie set. In the symptom it shows nothing is counted at
   * all; in the fixed branch it tells per-identifier counting apart from a
   * lock on the whole console.
   */
  const operatorSignsIn = async (): Promise<void> => {
    const op = await anonContext(browser, 'admin');
    await signInVia(op.page, ORIGIN.admin, PLATFORM_OPERATOR.email);
    await expectOrganisations(op.page);
    await op.page.reload();
    await expectOrganisations(op.page);
    expect(await cookieCredential(op.context, 'admin')).toBe(PLATFORM_OPERATOR.email);
  };

  await bug('CF-RG-02', {
    symptom: async () => {
      // eleven identical refusals, and not one of them counted anywhere
      expect(notices).toEqual(Array.from({ length: 11 }, () => PORTAL_REFUSED));
      expect(rows).toBe(0);
      // and nothing stands in the way: the real operator signs straight in
      // (CF-RG-02's Actual)
      await operatorSignsIn();
    },
    fixed: async () => {
      // ten counted, the eleventh refused before it is tried, by identifier and in this browser's own address
      expect(await bucketHits(bucket)).toBe(10);
      expect(await bucketHits(addressBucket(address))).toBe(10);
      // Like T-AUTH-082, the page does not reveal the lockout: the eleventh
      // draws the same refusal as the ten, and no cookie is set. The 429
      // itself is read with a 12th request: GET /platform/v1/tenants with the
      // same credential, straight to the API (the page shows no status).
      expect(notices[10]).toBe(PORTAL_REFUSED);
      await expectRefused(page, PORTAL_REFUSED);
      await expectNoCookie(context, 'admin');
      const res = await api(nobody).get<{ code: string }>(PLATFORM_TENANTS);
      expect(res.status).toBe(429);
      expect(res.body.code).toBe('RATE_LIMITED');
      // Retry-After is the seconds left in the window: known only to be 1..900
      const retry = Number(res.headers.get('retry-after'));
      expect(retry).toBeGreaterThanOrEqual(1);
      expect(retry).toBeLessThanOrEqual(900);
      // the lock is this identifier's, not the console's: the operator still signs in
      await operatorSignsIn();
    },
  });
});
