import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { ORIGIN, type AppName } from '../support/env';
import { expectNotThrottled } from '../support/throttle';
import { anonContext, closeContexts, submitCredential } from '../auth/_helpers';
import { OPERATOR } from '../admin/_helpers';
import { boqPath } from '../boq/_helpers';
import { makeProject } from '../orders/_helpers';
import { clientDesk, userOf, vendorSide, worldOf } from './_helpers-a';
import { RS, raiseInvoiceApi } from '../money/_helpers';

/**
 * T-NFR-067 to -070: a deep link followed while signed out comes back to the same page after sign-in. The context is anonymous;
 * the form is the real sign-in form (a correct credential spends none of the failed-sign-in budget).
 *
 * All four apps carry the address in `/sign-in?next=` (each `proxy.ts`, and the action in `app/actions/session.ts`). The three
 * smaller apps had no such step until CF-RG-99: their sign-in sent everyone to `/`, so rows 068 to 070 run through it.
 */

test.afterEach(async () => {
  await closeContexts();
});

/** Open `path` signed out, follow the redirect to the sign-in page, and sign in; returns where the browser ends up. */
async function followedSignedOut(page: Page, app: AppName, path: string, credential: string): Promise<{ signIn: string; landed: string }> {
  await page.goto(`${ORIGIN[app]}${path}`);
  await expect(page).toHaveURL(new RegExp(`^${ORIGIN[app].replace(/[.:/]/g, '\\$&')}/sign-in`));
  const signIn = page.url();
  await submitCredential(page, credential);
  // the sign-in action redirects: wait for a page that is not the sign-in form
  await expect(page).not.toHaveURL(new RegExp('/sign-in'));
  await page.waitForLoadState('load');
  await expectNotThrottled(page);
  return { signIn, landed: page.url() };
}

test('T-NFR-067 · Deep link while signed out returns after sign-in: web', async ({ browser, tenant, testId }) => {
  const p = await makeProject(tenant, testId);
  const { page } = await anonContext(browser, 'web');
  const path = `${boqPath(p.id)}?sort=${encodeURIComponent('amount:desc')}`;
  const { signIn, landed } = await followedSignedOut(page, 'web', path, userOf(tenant, 'admin'));
  // the redirect carries the address, query included, and the sign-in puts the person back on it
  expect(new URL(signIn).searchParams.get('next')).toBe(path);
  expect(landed).toBe(`${ORIGIN.web}${path}`);
  await expect(page.locator('main header.pgh h1.pt')).toBeVisible();
  await page.reload();
  expect(page.url()).toBe(`${ORIGIN.web}${path}`);
});

test('T-NFR-068 · Deep link while signed out returns after sign-in: vendor portal', { tag: ['@bug'] }, async ({ browser, tenant, testId }) => {
  const side = await vendorSide(tenant, testId, { accepted: true });
  const { page } = await anonContext(browser, 'vendor-portal');
  const { landed } = await followedSignedOut(page, 'vendor-portal', '/bills', side.email);
  await bug('CF-RG-99', {
    symptom: async () => {
      expect(landed).toBe(`${ORIGIN['vendor-portal']}/`);
    },
    fixed: async () => {
      expect(landed).toBe(`${ORIGIN['vendor-portal']}/bills`);
      await expect(page.getByRole('heading', { level: 1, name: 'Your bills' })).toBeVisible();
      await page.reload();
      await expect(page).toHaveURL(`${ORIGIN['vendor-portal']}/bills`);
      await expect(page.getByRole('heading', { level: 1, name: 'Your bills' })).toBeVisible();
    },
  });
});

test('T-NFR-069 · Deep link while signed out returns after sign-in: client portal', { tag: ['@bug'] }, async ({ browser, tenant, testId }) => {
  const w = await worldOf(tenant);
  const p = await makeProject(tenant, testId);
  await raiseInvoiceApi(w, { projectId: p.id, taxable: RS(250_000) });
  const login = await clientDesk(tenant, p.id);
  const { page } = await anonContext(browser, 'client-portal');
  const { landed } = await followedSignedOut(page, 'client-portal', `/projects/${p.id}/billing`, login.email);
  await bug('CF-RG-99', {
    symptom: async () => {
      expect(landed).toBe(`${ORIGIN['client-portal']}/`);
    },
    fixed: async () => {
      expect(landed).toBe(`${ORIGIN['client-portal']}/projects/${p.id}/billing`);
      await expect(page.getByRole('heading', { level: 1, name: 'Billing' })).toBeVisible();
      await page.reload();
      await expect(page).toHaveURL(`${ORIGIN['client-portal']}/projects/${p.id}/billing`);
      await expect(page.getByRole('heading', { level: 1, name: 'Billing' })).toBeVisible();
    },
  });
});

test('T-NFR-070 · Deep link while signed out returns after sign-in: admin', { tag: ['@bug'] }, async ({ browser, tenant }) => {
  const { page } = await anonContext(browser, 'admin');
  const { landed } = await followedSignedOut(page, 'admin', `/?tenant=${tenant.id}`, OPERATOR);
  await bug('CF-RG-99', {
    symptom: async () => {
      expect(landed).toBe(`${ORIGIN.admin}/`);
    },
    fixed: async () => {
      expect(landed).toBe(`${ORIGIN.admin}/?tenant=${tenant.id}`);
      await expect(page.getByRole('heading', { level: 1, name: 'Organisations' })).toBeVisible();
      await page.reload();
      await expect(page).toHaveURL(`${ORIGIN.admin}/?tenant=${tenant.id}`);
      await expect(page.getByRole('heading', { level: 1, name: 'Organisations' })).toBeVisible();
    },
  });
});
