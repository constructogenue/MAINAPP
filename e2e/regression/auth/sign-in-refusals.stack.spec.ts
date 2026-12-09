import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { sqlFixture } from '../support/db';
import { email } from '../support/ids';
import { expectNotThrottled } from '../support/throttle';
import { ORIGIN, type AppName } from '../support/env';
import {
  ACCEPT,
  CLIENT_PROJECTS,
  ERROR_PAGE,
  PLATFORM_TENANTS,
  PORTAL_REFUSED,
  VENDOR_ORDERS,
  WEB_REFUSED,
  addressBucket,
  anonContext,
  bucketHits,
  closeContexts,
  expectNoCookie,
  expectRefused,
  failureContext,
  mintInvite,
  poolClient,
  poolVendor,
  principalByEmail,
  refusal,
  signInVia,
  submitCredential,
  tokenOf,
  userOf,
  whoami,
  inviteTenant,
  withProvisionTime,
} from './_helpers';

/**
 * T-AUTH: every sign-in the server refuses (E2, E3 at the length limit, E4),
 * and `next` surviving a refusal. They run in the serial `stack` project
 * because a refused credential spends a shared budget (plan, "Sign-in failure
 * budget").
 *
 * The web rows go further than the plan to keep that budget untouched: each
 * runs in a context with an `X-Forwarded-For` of its own, so its failure is
 * charged to that address's bucket and not to the one every browser on this
 * machine shares (`_helpers.ts`). T-AUTH-029 checks that it was. That works
 * only because nothing overwrites `X-Forwarded-For` in front of the local web
 * app — the limitation `docs/ARCHITECTURE.md` §12 row 45 records; behind a
 * proxy that overwrites it, these tests would share one bucket.
 */

test.afterEach(async () => {
  await closeContexts();
});

/** A credential that resolves to nobody, unique to the call so the per-identifier limit (10) is never met. */
function ghost(local: string, testId: string, domain: string): string {
  return `${local}.${testId.toLowerCase()}.${Date.now().toString(36)}@${domain}`;
}

async function portalRefuses(page: Page, app: AppName, credential: string): Promise<void> {
  await signInVia(page, ORIGIN[app], credential);
  await expectRefused(page, PORTAL_REFUSED);
  // a spent sign-in bucket draws this same refusal: fail naming it instead
  await expectNotThrottled(page);
  await expectNoCookie(page.context(), app);
}

// ------------------------------------------------------------ web --

test('T-AUTH-029 · E2 web: a credential that resolves to nobody', async ({ browser, testId }) => {
  const { context, page, address } = await failureContext(browser, testId);
  await signInVia(page, ORIGIN.web, ghost('nobody.here', testId, 'bhitarang-interiors.example'));
  await expectRefused(page, WEB_REFUSED);
  await expectNoCookie(context, 'web');
  // the failure was charged to this browser's own address, and once
  expect(await bucketHits(addressBucket(address))).toBe(1);
});

test('T-AUTH-031 · E3 web: a 4,096-character credential', async ({ browser, testId }) => {
  const { context, page } = await failureContext(browser, testId);
  await signInVia(page, ORIGIN.web, 'a'.repeat(4096));
  await expectRefused(page, WEB_REFUSED);
  expect(await page.getByText(ERROR_PAGE).count()).toBe(0);
  await expectNoCookie(context, 'web');
});

test('T-AUTH-032 · E4 web: a vendor-portal login is refused by the staff app', async ({ browser, tenant, testId }) => {
  const vendor = await poolVendor(tenant);
  const { context, page } = await failureContext(browser, testId);
  await signInVia(page, ORIGIN.web, vendor.email);
  await expectRefused(page, WEB_REFUSED);
  expect((await whoami(vendor.email)).status).toBe(403);
  await expectNoCookie(context, 'web');
});

test('T-AUTH-033 · E4 web: a disabled principal is refused with the unknown-credential wording', async ({ browser, testId }) => {
  // Plan deviation: runs in this slot's invitation tenant, not the pool —
  // invitations are budgeted per tenant per hour (`inviteTenant`, _helpers.ts).
  withProvisionTime();
  const tenant = await inviteTenant();
  // Plan deviation: `sqlDisablePrincipal(engineer)` would disable the POOL's
  // engineer for every later test and run (the database is reused, and
  // T-AUTH-018 signs in as that engineer). A dedicated engineer is invited,
  // redeemed and disabled instead: the same role, the same path.
  const leaver = email('leaver.engineer', testId, 'navapath-interiors.example');
  const minted = await mintInvite(userOf(tenant, 'admin'), { email: leaver, kind: 'staff', roles: ['engineer'] });
  expect((await api(leaver).post(ACCEPT, { token: tokenOf(minted.url) })).status).toBe(201);
  await sqlFixture(
    'no route, screen or job disables a principal (report C-4)',
    tenant.id,
    `UPDATE identity.principals SET disabled_at = now() WHERE tenant_id = $1 AND email = $2`,
    [leaver],
  );

  const { context, page } = await failureContext(browser, testId);
  await signInVia(page, ORIGIN.web, leaver);
  await expectRefused(page, WEB_REFUSED);
  // byte for byte the unknown-credential notice (T-AUTH-029): no enumeration
  expect(await refusal(page).textContent()).toBe(WEB_REFUSED);
  await expectNoCookie(context, 'web');
  expect((await whoami(leaver)).status).toBe(403);
  expect((await principalByEmail(tenant.id, leaver))?.['disabled_at']).not.toBeNull();
});

test('T-AUTH-059 · `next` survives a refused attempt', async ({ browser, tenant, testId }) => {
  const { page } = await failureContext(browser, testId);
  await page.goto('/sign-in?next=%2Fsettings%2Fcompany');
  await submitCredential(page, ghost('wrong.person', testId, 'navapath-interiors.example'));
  await expectRefused(page, WEB_REFUSED);
  await expect(page.locator('input[type="hidden"][name="next"]')).toHaveValue('/settings/company');
  await submitCredential(page, userOf(tenant, 'admin'));
  await expect(page).toHaveURL(`${ORIGIN.web}/settings/company`);
  await page.reload();
  await expect(page).toHaveURL(`${ORIGIN.web}/settings/company`);
});

// ------------------------------------------------------------ vendor portal --

test('T-AUTH-037 · E2 vendor: unknown credential', async ({ browser, testId }) => {
  const { page, address } = await failureContext(browser, testId, 0, 'vendor-portal');
  await portalRefuses(page, 'vendor-portal', ghost('ghost', testId, 'prakashvahini-electrical.example'));
  // the portal says whose browser this is: the failure is in that browser's own bucket
  expect(await bucketHits(addressBucket(address))).toBe(1);
});

test('T-AUTH-039 · E4 vendor: a staff login is refused', async ({ browser, tenant }) => {
  const admin = userOf(tenant, 'admin');
  const { page } = await anonContext(browser, 'vendor-portal');
  await portalRefuses(page, 'vendor-portal', admin);
  expect((await api(admin).get(VENDOR_ORDERS)).status).toBe(403);
});

test('T-AUTH-040 · E4 vendor: a client login is refused', async ({ browser, tenant }) => {
  const client = await poolClient(tenant);
  const { page } = await anonContext(browser, 'vendor-portal');
  await portalRefuses(page, 'vendor-portal', client.email);
  expect((await api(client.email).get(VENDOR_ORDERS)).status).toBe(403);
});

// ------------------------------------------------------------ client portal --

test('T-AUTH-044 · E2 client: unknown credential', async ({ browser, testId }) => {
  const { page, address } = await failureContext(browser, testId, 0, 'client-portal');
  await portalRefuses(page, 'client-portal', ghost('ghost', testId, 'anuvanshik-lifesciences.example'));
  // the portal says whose browser this is: the failure is in that browser's own bucket
  expect(await bucketHits(addressBucket(address))).toBe(1);
});

test('T-AUTH-046 · E4 client: staff and vendor logins are refused', async ({ browser, tenant }) => {
  const admin = userOf(tenant, 'admin');
  const vendor = await poolVendor(tenant);
  const { page } = await anonContext(browser, 'client-portal');
  await portalRefuses(page, 'client-portal', admin);
  await portalRefuses(page, 'client-portal', vendor.email);
  expect((await api(admin).get(CLIENT_PROJECTS)).status).toBe(403);
  expect((await api(vendor.email).get(CLIENT_PROJECTS)).status).toBe(403);
});

// ------------------------------------------------------------ operator console --

test('T-AUTH-050 · E2 admin: unknown credential', async ({ browser, testId }) => {
  const { page } = await anonContext(browser, 'admin');
  await portalRefuses(page, 'admin', ghost('nobody', testId, 'construct-o-genie.example'));
});

test('T-AUTH-052 · E4 admin: a tenant administrator is refused by the operator console', async ({ browser, tenant }) => {
  const admin = userOf(tenant, 'admin');
  const { page } = await anonContext(browser, 'admin');
  await portalRefuses(page, 'admin', admin);
  expect((await api(admin).get(PLATFORM_TENANTS)).status).toBe(403);
});
