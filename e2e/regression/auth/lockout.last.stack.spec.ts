import type { BrowserContext, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { request } from '../support/api';
import { bug } from '../support/known-bugs';
import { ORIGIN, type AppName } from '../support/env';
import {
  GREETING,
  PORTAL_REFUSED,
  WHOAMI,
  WEB_REFUSED,
  addressBucket,
  addressFor,
  anonContext,
  bucketHits,
  closeContexts,
  expectNoCookie,
  expectRefused,
  poolVendor,
  signInButton,
  submitCredential,
  userOf,
  expectVendorHome,
} from './_helpers';

/**
 * T-AUTH: the sign-in lockout (report C-8). A `*.last.stack.spec.ts` file: the
 * runner runs it after every other stack spec, because T-AUTH-083 spends an
 * address's sign-ins until its 15-minute window ends. Anything that signs in from
 * that address afterwards, in any module, fails until then. (The console counts its
 * failures too: CF-RG-02,
 * `operator-sign-in.stack.spec.ts`.)
 *
 * T-AUTH-081 and T-AUTH-082 are one context A carried from one test to the
 * next, so they are one serial block, and its contexts are closed after it.
 */

/** The web app's server credential: the compose file's local literal (`docker-compose.yml`, api and web). */
const WEB_SERVER_KEY = process.env['E2E_WEB_SERVER_KEY'] ?? 'web_server_local_dev';

/** The API, called as the web app's server does when it speaks for the browser at `address` (`apps/web/lib/api.ts`). */
function whoamiFrom(address: string, credential: string) {
  return request(credential, 'GET', WHOAMI, undefined, { headers: { 'x-cog-browser-address': address, 'x-cog-server-key': WEB_SERVER_KEY } });
}

/**
 * The sign-in windows are fixed 900-second blocks aligned to the epoch
 * (`identity.rate_hit`). Fifty failures straddling a boundary would be counted
 * in two windows and never lock anything; so with under 150 s of this window
 * left, wait for the next one. This is the only wait in the file.
 */
async function freshWindow(): Promise<void> {
  const left = 900 - (Math.floor(Date.now() / 1000) % 900);
  if (left < 150) await new Promise((r) => setTimeout(r, (left + 2) * 1000));
}

/** `n` wrong sign-ins from one page, each a credential of its own (the per-identifier limit is 10). */
async function failSignIns(page: Page, n: number, tag: string, refusedWith: string): Promise<void> {
  for (let i = 0; i < n; i += 1) {
    await submitCredential(page, `wrong.${String(i)}.${tag}@lockout.example`);
    await expectRefused(page, refusedWith);
    await expect(signInButton(page)).toHaveText('Sign in');
  }
}

test.describe.serial('the web lockout, per browser', () => {
  let a: { context: BrowserContext; page: Page; address: string } | null = null;

  test.afterAll(async () => {
    await closeContexts();
  });

  test('T-AUTH-081 · Web counts failures per browser (re-verifies commit 2e7b9c3)', async ({ browser, tenant, testId }) => {
    // 50 sign-ins through the form, plus possibly waiting out a window's end
    test.setTimeout(300_000);
    await freshWindow();
    // Plan deviation: the plan names 203.0.113.10 and .20. Fixed addresses
    // would still be locked if this ran again inside the same window (and 081
    // would skip); two addresses drawn per run from 198.18.0.0/15 never are.
    const addressA = addressFor(testId, 1);
    const addressB = addressFor(testId, 2);
    const opened = await anonContext(browser, 'web', { forwardedFor: addressA });
    a = { ...opened, address: addressA };
    await a.page.goto('/sign-in');

    // Precondition: one failure, and it must land on A's own bucket. If it
    // does not, 49 more would lock out every browser on this machine.
    // Plan deviation: the plan says "skip the row"; the coverage gate refuses
    // a skipped planned test, so the test STOPS here with a failure instead —
    // either way nothing is locked out.
    await failSignIns(a.page, 1, `${testId.toLowerCase()}.${String(Date.now())}`, WEB_REFUSED);
    const counted = await bucketHits(addressBucket(addressA));
    expect(counted, 'the failure was not counted against the forwarded address; stopping before locking out the shared one').toBe(1);

    await failSignIns(a.page, 49, `${testId.toLowerCase()}.${String(Date.now())}`, WEB_REFUSED);
    expect(await bucketHits(addressBucket(addressA))).toBe(50);

    const b = await anonContext(browser, 'web', { forwardedFor: addressB });
    await b.page.goto('/sign-in');
    await submitCredential(b.page, userOf(tenant, 'finance'));
    await expect(b.page).toHaveURL(`${ORIGIN.web}/`);
    await expect(b.page.getByRole('heading', { level: 1 }).first()).toHaveText(GREETING);
    await b.page.reload();
    await expect(b.page.getByRole('heading', { level: 1 }).first()).toHaveText(GREETING);
    expect((await whoamiFrom(addressB, userOf(tenant, 'finance'))).status).toBe(200);
    expect(await bucketHits(addressBucket(addressB))).toBe(0);
  });

  test('T-AUTH-082 · The web lockout message does not reveal the lockout', async ({ tenant }) => {
    expect(a, 'T-AUTH-081 must run first: this is its context A').not.toBeNull();
    if (a === null) return;
    // the 51st attempt, with a real credential
    await submitCredential(a.page, userOf(tenant, 'finance'));
    await expectRefused(a.page, WEB_REFUSED);
    await expectNoCookie(a.context, 'web');
    const res = await whoamiFrom(a.address, userOf(tenant, 'finance'));
    expect(res.status).toBe(429);
  });
});

/** What a portal page draws when its API call is refused as rate limited (`Refusal`, `rateLimited`). */
const LOCKED = 'Too many requests for sign-in. Try again after the time in Retry-After.';

async function lockOut(page: Page, app: AppName, tag: string): Promise<void> {
  await page.goto(`${ORIGIN[app]}/sign-in`);
  await failSignIns(page, 50, tag, PORTAL_REFUSED);
}

test('T-AUTH-083 · Portal failures lock out every portal user (C-8 on the vendor portal)', { tag: ['@bug'] }, async ({ browser, tenant, asUser, testId }) => {
  // 50 sign-ins through the form, plus possibly waiting out a window's end
  test.setTimeout(300_000);
  await freshWindow();
  const vendor = await poolVendor(tenant);
  const v = await asUser(vendor.email, 'vendor-portal');
  await v.goto('/');
  await expectVendorHome(v, vendor.subjectName);

  try {
    const x = await anonContext(browser, 'vendor-portal');
    await lockOut(x.page, 'vendor-portal', `${testId.toLowerCase()}.${String(Date.now())}`);
    await v.reload();

    // Plan deviation: "V's reads answer 429" cannot be called from here, as the
    // portal's reads leave its server. It is read where it would land: the page.
    await bug('RPT-C-8', {
      symptom: async () => {
        await expect(v.getByText(LOCKED)).toBeVisible();
        await expect(v.getByText(/^RATE_LIMITED · request /)).toHaveCount(1);
        await expect(v.getByRole('heading', { level: 1, name: 'Your orders' })).toHaveCount(0);
      },
      fixed: async () => {
        await expectVendorHome(v, vendor.subjectName);
        await expect(v.getByText(LOCKED)).toHaveCount(0);
      },
    });
  } finally {
    await closeContexts();
  }
});
