import type { Browser } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { bug } from '../support/known-bugs';
import { COOKIE, ORIGIN, type AppName } from '../support/env';
import { expectNotThrottled } from '../support/throttle';
import { addressFor, anonContext, closeContexts, expectLanded, portalSignOut, signInVia, webSignOut } from '../auth/_helpers';
import { OPERATOR, ENTITLEMENTS, decoded, expectNobody, expectNobodyOnPlatform, expectSentToSignIn, expectSignedInAt, readWorld, sessionCookie, type ReadWorld } from './_helpers-c';

/**
 * T-SEC part c, the session each app holds (276 ... 283): the cookie's flags and content, and whether
 * signing out revokes it. One check per app for each, the same two functions behind all eight rows.
 *
 * Every sign-in is the real form with a credential that works, so none counts a failure; the web app's carry an
 * address of their own. A copied cookie is put in a second, signed-out context, the way a thief would.
 */

test.afterEach(async () => {
  await closeContexts();
});

const EIGHT_HOURS = 8 * 60 * 60;

interface Subject {
  readonly app: AppName;
  readonly credential: (w: ReadWorld) => string;
  /** A signed-in API call as that credential, and its status while the session is live. */
  readonly probe: string;
}

const SUBJECTS: Record<'web' | 'admin' | 'vendor' | 'client', Subject> = {
  web: { app: 'web', credential: (w) => w.admin, probe: ENTITLEMENTS },
  admin: { app: 'admin', credential: () => OPERATOR, probe: '/platform/v1/whoami' },
  vendor: { app: 'vendor-portal', credential: (w) => w.vendor.email, probe: '/api/v1/portal/vendor/orders' },
  client: { app: 'client-portal', credential: (w) => w.client.email, probe: '/api/v1/portal/client/projects' },
};

async function signInTo(browser: Browser, s: Subject, testId: string) {
  const w = await readWorld();
  const credential = s.credential(w);
  // the portals and the console get no address: only apps/web forwards the browser's address to the API (plan line ~25)
  const { context, page } = await anonContext(browser, s.app, s.app === 'web' ? { forwardedFor: addressFor(testId) } : {});
  await signInVia(page, ORIGIN[s.app], credential);
  await expectLanded(page);
  await expectNotThrottled(page);
  await expectSignedInAt(page, s.app);
  return { context, page, credential };
}

async function cookieFlags(browser: Browser, s: Subject, testId: string): Promise<void> {
  const { context, credential } = await signInTo(browser, s, testId);
  const cookie = await sessionCookie(context, s.app);
  expect(cookie, `the ${s.app} session cookie`).toBeDefined();
  if (cookie === undefined) return;
  const now = Date.now() / 1000;

  // what is right today and stays right
  expect(cookie.httpOnly, 'HttpOnly').toBe(true);
  expect(cookie.path, 'Path').toBe('/');
  expect(cookie.expires, 'it expires').toBeGreaterThan(now);
  expect(cookie.expires, 'within eight hours').toBeLessThanOrEqual(now + EIGHT_HOURS + 60);

  await bug('RPT-B-2', {
    symptom: async () => {
      expect(cookie.name).toBe(COOKIE[s.app]);
      expect(cookie.sameSite).toBe('Lax');
      expect(cookie.secure, 'Secure (the production image)').toBe(true);
      // the value is the raw credential
      expect(decoded(cookie.value)).toBe(credential);
    },
    fixed: async () => {
      expect(cookie.name).toBe(COOKIE[s.app]);
      expect(cookie.name.startsWith('__Host-')).toBe(true);
      expect(cookie.sameSite).toBe('Strict');
      expect(cookie.secure).toBe(true);
      // an opaque session id: neither the credential nor an address
      expect(decoded(cookie.value)).not.toContain(credential);
      expect(decoded(cookie.value)).toMatch(/^ses_[A-Za-z0-9_-]{43}$/);
    },
  });
}

async function copiedCookie(browser: Browser, s: Subject, testId: string): Promise<void> {
  const { context, page } = await signInTo(browser, s, testId);
  const cookie = await sessionCookie(context, s.app);
  expect(cookie, `the ${s.app} session cookie`).toBeDefined();
  if (cookie === undefined) return;

  if (s.app === 'web') await webSignOut(page);
  else await portalSignOut(page);
  expect(await sessionCookie(context, s.app), 'signing out removes the browser\'s own copy').toBeUndefined();

  // the copy, in a context that never signed in
  const thief = await anonContext(browser, s.app, s.app === 'web' ? { forwardedFor: addressFor(testId, 1) } : {});
  await thief.context.addCookies([{ name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path, httpOnly: cookie.httpOnly, secure: cookie.secure, sameSite: cookie.sameSite }]);
  await thief.page.goto('/');
  await expectNotThrottled(thief.page);
  const viaApi = await api(decoded(cookie.value)).get(s.probe, { headers: { 'x-cog-browser-address': addressFor(testId, 2), 'x-cog-server-key': process.env['E2E_WEB_SERVER_KEY'] ?? 'web_server_local_dev' } });

  await bug('RPT-B-2', {
    symptom: async () => {
      // nothing was revoked: the page renders signed in, straight away and after a reload, and the API still answers
      for (const pass of ['straight away', 'after a reload']) {
        if (pass === 'after a reload') await thief.page.reload();
        await expectSignedInAt(thief.page, s.app);
      }
      expect(viaApi.status).toBe(200);
    },
    fixed: async () => {
      await expectSentToSignIn(thief.page, s.app);
      await thief.page.reload();
      await expectSentToSignIn(thief.page, s.app);
      // a revoked session identifies nobody: the one refusal for that (the console answers it its own way)
      if (s.app === 'admin') expectNobodyOnPlatform(viaApi, 'the copied admin credential at the console');
      else expectNobody(viaApi, `the copied ${s.app} credential at the API`);
    },
  });
}

test('T-SEC-276 · web: session cookie flags and content', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await cookieFlags(browser, SUBJECTS.web, testId);
});

test('T-SEC-277 · web: sign-out does not revoke — a copied cookie works after sign-out', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await copiedCookie(browser, SUBJECTS.web, testId);
});

test('T-SEC-278 · admin: session cookie flags and content', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await cookieFlags(browser, SUBJECTS.admin, testId);
});

test('T-SEC-279 · admin: sign-out does not revoke — a copied cookie works after sign-out', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await copiedCookie(browser, SUBJECTS.admin, testId);
});

test('T-SEC-280 · vendor portal: session cookie flags and content', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await cookieFlags(browser, SUBJECTS.vendor, testId);
});

test('T-SEC-281 · vendor portal: sign-out does not revoke — a copied cookie works after sign-out', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await copiedCookie(browser, SUBJECTS.vendor, testId);
});

test('T-SEC-282 · client portal: session cookie flags and content', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await cookieFlags(browser, SUBJECTS.client, testId);
});

test('T-SEC-283 · client portal: sign-out does not revoke — a copied cookie works after sign-out', { tag: ['@bug'] }, async ({ browser, testId }) => {
  await copiedCookie(browser, SUBJECTS.client, testId);
});
