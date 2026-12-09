import type { Browser, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { email } from '../support/ids';
import { ORIGIN, type AppName } from '../support/env';
import { freshTenant } from '../support/tenants';
import { expectNotThrottled } from '../support/throttle';
import {
  ACCEPT,
  GREETING,
  INVITES,
  PORTAL_REFUSED,
  WEB_REFUSED,
  anonContext,
  closeContexts,
  expectRefused,
  failureContext,
  inviteRow,
  mintInvite,
  principalByEmail,
  refusal,
  submitCredential,
  signInVia,
  tokenOf,
  userOf,
  inviteTenant,
  withProvisionTime,
  expectClientHome,
  expectVendorHome,
} from './_helpers';

/**
 * T-AUTH: an invitation link, redeemed where Settings › People says to use it
 * (CF-NEW-03: no app reads `?invite=`), the kind it carries, and the per-tenant
 * ceiling on minting them. `stack`: each redemption attempt through a sign-in
 * form is a refused credential.
 */

test.afterEach(async () => {
  await closeContexts();
});

/** Invite through Settings › People as the admin, and read the link out of the success notice. */
async function inviteThroughPeople(page: Page, address: string, kind: 'staff' | 'vendor' | 'client'): Promise<string> {
  await page.goto('/settings/people');
  await page.getByLabel('Email address').fill(address);
  await page.getByLabel('What kind of login is this').selectOption(kind);
  // a staff login with no role lands on "Outside your role"; these rows are about landing where the login belongs
  if (kind === 'staff') await page.locator('#role').selectOption({ label: 'Site team' });
  await page.getByRole('button', { name: 'Create invitation link' }).click();
  const notice = page.getByText(`${kind} invitation for ${address}`);
  await expect(notice).toBeVisible();
  const text = (await notice.textContent()) ?? '';
  const url = /(https?:\/\/\S+\?invite=[A-Za-z0-9_-]+)/.exec(text)?.[1];
  if (url === undefined) throw new Error(`no invitation link in the notice: ${text}`);
  return url;
}

/** `?invite=abc`: the crash path of a server action's own check, if it is sent as it stands. */
async function expectOddLink(browser: Browser, testId: string, app: AppName, member: string): Promise<void> {
  const { page } = await failureContext(browser, testId, 2, app);
  await page.goto(`${ORIGIN[app]}/sign-in?next=${encodeURIComponent('/?invite=abc')}`);
  await submitCredential(page, email('never.invited', testId, 'navapath-interiors.example'));
  await expect(refusal(page)).toHaveText(/another address/);
  await submitCredential(page, member);
  await expect(page).toHaveURL(`${ORIGIN[app]}/`);
}

test('T-AUTH-066 · A staff invitation link cannot be redeemed in the web app', { tag: ['@bug'] }, async ({ browser, testId, asUser }) => {
  // Plan deviation: runs in this slot's invitation tenant, not the pool —
  // invitations are budgeted per tenant per hour (`inviteTenant`, _helpers.ts).
  withProvisionTime();
  const tenant = await inviteTenant();
  const kavya = email('kavya.menon', testId, 'navapath-interiors.example');
  const admin = await asUser(userOf(tenant, 'admin'));
  const link = await inviteThroughPeople(admin, kavya, 'staff');
  const token = tokenOf(link);
  expect(new URL(link).origin).toBe(ORIGIN.web);
  const invite = await inviteRow(tenant.id, kavya);
  expect(invite['kind']).toBe('staff');

  const { page } = await failureContext(browser, testId);
  await page.goto(link);
  await expect(page).toHaveURL(`${ORIGIN.web}/sign-in?next=${encodeURIComponent(`/?invite=${token}`)}`);
  // somebody else's address first: refused in words that say what to do, and the link still works for the right one
  await submitCredential(page, email('not.kavya', testId, 'navapath-interiors.example'));
  await expect(refusal(page)).toHaveText(/another address/);
  expect((await inviteRow(tenant.id, kavya))['accepted_at']).toBeNull();
  await submitCredential(page, kavya);
  await expect(refusal(page).or(page.getByRole('heading', { level: 1, name: GREETING }))).toBeVisible();
  const invited = await inviteRow(tenant.id, kavya);
  const principal = await principalByEmail(tenant.id, kavya);

  // a spent sign-in bucket would draw this same refusal: name it instead
  await expectNotThrottled(page);
  await bug('CF-NEW-03', {
    symptom: async () => {
      await expectRefused(page, WEB_REFUSED);
      await page.reload();
      await expect(page).toHaveURL(/\/sign-in/);
      expect(invited['accepted_at']).toBeNull();
      expect(principal).toBeUndefined();
    },
    fixed: async () => {
      await expect(page).toHaveURL(`${ORIGIN.web}/`);
      await expect(page.getByRole('heading', { level: 1 }).first()).toHaveText(GREETING);
      expect(invited['accepted_at']).not.toBeNull();
      expect(principal?.['kind']).toBe('staff');
      // the same link clicked again, typed in other capitals: already taken up, and the person simply signs in
      const again = await failureContext(browser, testId, 1);
      await again.page.goto(link);
      await submitCredential(again.page, kavya.toUpperCase());
      await expect(again.page).toHaveURL(`${ORIGIN.web}/`);
      await expect(again.page.getByRole('heading', { level: 1 }).first()).toHaveText(GREETING);
      // and a link opened while signed in goes to sign-in, as nothing else would redeem it
      await again.page.goto(link);
      await expect(again.page).toHaveURL(/\/sign-in\?next=/);
      // a link that could not be a token: somebody new is told in words, and somebody with a login signs in
      await expectOddLink(browser, testId, 'web', kavya);
    },
  });
});

test('T-AUTH-067 · A vendor invitation cannot be redeemed in the vendor portal', { tag: ['@bug'] }, async ({ browser, testId, asUser }) => {
  // Plan deviation: runs in this slot's invitation tenant, not the pool —
  // invitations are budgeted per tenant per hour (`inviteTenant`, _helpers.ts).
  withProvisionTime();
  const tenant = await inviteTenant();
  const accounts = email('accounts', testId, 'prakashvahini-electrical.example');
  const admin = await asUser(userOf(tenant, 'admin'));
  const token = tokenOf(await inviteThroughPeople(admin, accounts, 'vendor'));

  const { page } = await anonContext(browser, 'vendor-portal');
  await page.goto(`${ORIGIN['vendor-portal']}/?invite=${token}`);
  // with the link it was asked for in `next`, as the staff app has always done (CF-RG-99)
  await expect(page).toHaveURL(`${ORIGIN['vendor-portal']}/sign-in?next=${encodeURIComponent(`/?invite=${token}`)}`);
  await submitCredential(page, accounts);
  await expect(refusal(page).or(page.locator('div.pgh p.ps'))).toBeVisible();
  const invited = await inviteRow(tenant.id, accounts);
  const principal = await principalByEmail(tenant.id, accounts);

  // a spent sign-in bucket would draw this same refusal: name it instead
  await expectNotThrottled(page);
  await bug('CF-NEW-03', {
    symptom: async () => {
      await expectRefused(page, PORTAL_REFUSED);
      await page.reload();
      await expect(page).toHaveURL(/\/sign-in\?next=/);
      expect(invited['accepted_at']).toBeNull();
      expect(principal).toBeUndefined();
    },
    fixed: async () => {
      // an invited vendor login is linked to no vendor yet: its Orders, empty
      await expectVendorHome(page);
      expect(invited['accepted_at']).not.toBeNull();
      expect(principal?.['kind']).toBe('vendor');
      await expectOddLink(browser, testId, 'vendor-portal', accounts);
    },
  });
});

test('T-AUTH-068 · A client invitation cannot be redeemed in the client portal', { tag: ['@bug'] }, async ({ browser, testId, asUser }) => {
  // Plan deviation: runs in this slot's invitation tenant, not the pool —
  // invitations are budgeted per tenant per hour (`inviteTenant`, _helpers.ts).
  withProvisionTime();
  const tenant = await inviteTenant();
  const projects = email('projects', testId, 'anuvanshik-lifesciences.example');
  const admin = await asUser(userOf(tenant, 'admin'));
  const token = tokenOf(await inviteThroughPeople(admin, projects, 'client'));

  // opened in the wrong app first, where the link can still be taken up, and says where this login opens
  const wrong = await anonContext(browser, 'web');
  await wrong.page.goto(`${ORIGIN.web}/?invite=${token}`);
  await submitCredential(wrong.page, projects);
  await expect(refusal(wrong.page)).toHaveText('Your invitation is taken up. This login opens in the client portal, not here.');
  const { page } = await anonContext(browser, 'client-portal');
  await page.goto(`${ORIGIN['client-portal']}/?invite=${token}`);
  // with the link it was asked for in `next`, as the staff app has always done (CF-RG-99)
  await expect(page).toHaveURL(`${ORIGIN['client-portal']}/sign-in?next=${encodeURIComponent(`/?invite=${token}`)}`);
  await submitCredential(page, projects);
  await expect(refusal(page).or(page.locator('div.pgh p.ps'))).toBeVisible();
  const invited = await inviteRow(tenant.id, projects);
  const principal = await principalByEmail(tenant.id, projects);

  // a spent sign-in bucket would draw this same refusal: name it instead
  await expectNotThrottled(page);
  await bug('CF-NEW-03', {
    symptom: async () => {
      await expectRefused(page, PORTAL_REFUSED);
      await page.reload();
      await expect(page).toHaveURL(/\/sign-in\?next=/);
      expect(invited['accepted_at']).toBeNull();
      expect(principal).toBeUndefined();
    },
    fixed: async () => {
      // an invited client login is linked to no project yet: the empty list
      await expectClientHome(page);
      expect(invited['accepted_at']).not.toBeNull();
      expect(principal?.['kind']).toBe('client');
      await expectOddLink(browser, testId, 'client-portal', projects);
    },
  });
});

test('T-AUTH-076 · The invited kind cannot be changed by the redeemer', async ({ browser, testId, asUser }) => {
  // Plan deviation: runs in this slot's invitation tenant, not the pool —
  // invitations are budgeted per tenant per hour (`inviteTenant`, _helpers.ts).
  withProvisionTime();
  const tenant = await inviteTenant();
  const billing = email('billing', testId, 'prakashvahini-electrical.example');
  const minted = await mintInvite(userOf(tenant, 'admin'), { email: billing, kind: 'vendor' });
  const accepted = await api(billing).post<{ kind: string }>(ACCEPT, { token: tokenOf(minted.url) });
  expect(accepted.status).toBe(201);
  expect(accepted.body.kind).toBe('vendor');

  const { page } = await failureContext(browser, testId);
  await signInVia(page, ORIGIN.web, billing);
  await expectRefused(page, WEB_REFUSED);
  expect((await principalByEmail(tenant.id, billing))?.['kind']).toBe('vendor');
});

test('T-AUTH-078 · Invitations created through the API are rate limited per tenant', async ({ testId }, testInfo) => {
  // provisioning one tenant (paced at ten a minute) plus 51 invitations
  test.setTimeout(180_000);
  const own = await freshTenant(testInfo, ['admin']);
  const admin = api(userOf(own, 'admin'));
  // The ceiling counts in fixed one-hour windows aligned to the epoch
  // (`identity.rate_hit`). Fifty-one calls straddling the hour would be counted
  // in two windows; so when under a minute of this one is left, wait it out.
  const left = 3600 - (Math.floor(Date.now() / 1000) % 3600);
  if (left < 60) await new Promise((r) => setTimeout(r, (left + 2) * 1000));
  for (let i = 1; i <= 50; i += 1) {
    const res = await admin.post(INVITES, { email: email(`site.engineer.${String(i)}`, testId, 'navapath-interiors.example'), kind: 'staff', roles: ['site'] });
    expect(res.status, `invitation ${String(i)}`).toBe(201);
  }
  const fiftyFirst = await admin.post<{ code: string }>(INVITES, { email: email('site.engineer.51', testId, 'navapath-interiors.example'), kind: 'staff', roles: ['site'] });
  expect(fiftyFirst.status).toBe(429);
  expect(fiftyFirst.body.code).toBe('RATE_LIMITED');
  expect(Number(await db.value(`SELECT count(*)::int FROM identity.invites WHERE tenant_id = $1`, [own.id]))).toBe(50);
});
