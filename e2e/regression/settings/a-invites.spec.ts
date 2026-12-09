import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api } from '../support/api';
import { db, sqlFixture } from '../support/db';
import { ORIGIN } from '../support/env';
import { bug } from '../support/known-bugs';
import { email } from '../support/ids';
import { sha256 } from '../support/files';
import type { Tenant } from '../support/tenants';
import { PROVISION_TIMEOUT, expectPlantedDay, plantEvening, type PlantedDays, card, field, formWith, ownTenantOnce, principalIdOf, redeem, saved, tokenOf, userOf } from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET: Invite someone (CTL-284) and what an accepted invitation becomes.
 *
 * The plan gives the invitation rows a tenant of their own (preamble,
 * "Invitation budget": 50 created and 30 accepted per tenant per hour, and the
 * pooled tenant's budget is shared with the `b-*` specs and spent again on
 * every rerun). One tenant per worker, holding only its administrator.
 */

test.describe.configure({ mode: 'default' });

const own = ownTenantOnce('invites', ['admin']);
let tenant: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await own();
});

const KIND_OPTION = {
  staff: 'Staff — the internal application',
  client: 'Client — the client portal, one project at a time',
  vendor: 'Vendor — the vendor portal, its own orders',
} as const;

/** Fill Invite someone and send it; returns the success notice's text. */
async function invite(page: Page, address: string, name: string, kind: keyof typeof KIND_OPTION): Promise<string> {
  await page.goto('/settings/people');
  const form = formWith(card(page, 'Invite someone'), 'Create invitation link');
  await formHydrated(form);
  await field(form, 'email').fill(address);
  await field(form, 'displayName').fill(name);
  await field(form, 'kind').selectOption({ label: KIND_OPTION[kind] });
  await form.getByRole('button', { name: 'Create invitation link' }).click();
  await expect(saved(form)).toBeVisible();
  return (await saved(form).innerText()).trim();
}

function inviteRow(page: Page, address: string) {
  return card(page, 'Outstanding invitations').locator('tbody tr', { hasText: address });
}

/**
 * The notice, exactly: the template the action writes, with the expiry and the
 * link it carries proved against the stored row — the expiry equal to
 * `expires_at`, and the link's token hashing to `token_hash` (only the hash is
 * stored, so this is the one way to tie the shown link to the invitation).
 */
async function expectNotice(notice: string, kind: string, address: string): Promise<string> {
  const m = /valid until (\S+)\. Nothing is emailed, so send it to them yourself\. Copy this link now — it is not retrievable afterwards: (\S+)$/.exec(notice);
  expect(m, notice).not.toBeNull();
  const [, expiresAt = '', url = ''] = m ?? [];
  expect(notice).toBe(`${kind} invitation for ${address}, valid until ${expiresAt}. Nothing is emailed, so send it to them yourself. Copy this link now — it is not retrievable afterwards: ${url}`);
  // the link opens where this login signs in
  const origin = kind === 'vendor' ? ORIGIN['vendor-portal'] : kind === 'client' ? ORIGIN['client-portal'] : ORIGIN.web;
  expect(url.startsWith(`${origin}/?invite=`), url).toBe(true);
  const row = await db.one(
    `SELECT (extract(epoch FROM expires_at) * 1000)::bigint::text AS expires_ms, encode(token_hash, 'hex') AS hash FROM identity.invites WHERE tenant_id = $1 AND email = $2`,
    [tenant.id, address],
  );
  expect(String(new Date(expiresAt).getTime())).toBe(row['expires_ms']);
  expect(sha256(tokenOf(url))).toBe(row['hash']);
  return url;
}

/** The invitation's row, as the list draws it: straight away, and again after a reload. */
async function expectInviteRow(page: Page, address: string, cells: readonly [string, string, string, string, string]): Promise<void> {
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    const row = inviteRow(page, address);
    await expect(row, pass).toHaveCount(1);
    await expect(row.locator('td')).toHaveText([...cells, 'Withdraw']);
  }
}

/** The invitation's expiry, moved to a planted evening a week out (people/page.tsx prints its UTC day: CF-RG-17). */
async function plantExpiry(address: string): Promise<PlantedDays> {
  return plantEvening(tenant.id, 'identity.invites', 'expires_at', 'email = $2', [address], 7);
}

test('T-SET-059 · Invite a staff member', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const address = email('kavya.menon', testId, 'navapath-interiors.example');
  const page = await asUser(userOf(tenant, 'admin'));
  const notice = await invite(page, address, 'Kavya Menon', 'staff');
  const url = await expectNotice(notice, 'staff', address);
  const days = await plantExpiry(address);
  await page.reload();
  await expectPlantedDay((day) => expectInviteRow(page, address, [`Kavya Menon${address}`, 'Waiting to be accepted', 'Staff', 'none', day]), days);
  const inv = await db.one(
    `SELECT email, kind, roles, display_name, accepted_at, created_by FROM identity.invites WHERE tenant_id = $1 AND email = $2`,
    [tenant.id, address],
  );
  expect(inv).toEqual({
    email: address,
    kind: 'staff',
    roles: [],
    display_name: 'Kavya Menon',
    accepted_at: null,
    created_by: await principalIdOf(tenant, userOf(tenant, 'admin')),
  });

  // and withdrawn, straight away and after a reload: its link then opens nothing
  await inviteRow(page, address).getByRole('button', { name: 'Withdraw', exact: true }).click();
  await expect(inviteRow(page, address).locator('td').nth(1)).toHaveText('No longer valid');
  await expect(inviteRow(page, address).getByRole('button', { name: 'Withdraw', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(inviteRow(page, address).locator('td').nth(1)).toHaveText('No longer valid');
  expect(await db.value(`SELECT expires_at <= now() FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [tenant.id, address])).toBe(true);
  const redeemed = await api(address).post('/invite/v1/accept', { token: tokenOf(url) });
  expect(redeemed.status, redeemed.text).toBe(400);
  expect(await db.maybe(`SELECT 1 FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, address])).toBeUndefined();

  // a link sent by somebody since disabled opens nothing today, and would open again if they were enabled: it can be stopped
  const heldBack = email('held.back', testId, 'navapath-interiors.example');
  await sqlFixture(
    'a manager who has left, and the link they sent: the screen that makes one is above, and disabling is T-SET-065',
    tenant.id,
    `WITH sender AS (
       INSERT INTO identity.principals (tenant_id, id, kind, external_id, email, disabled_at)
       VALUES ($1::uuid, gen_random_uuid(), 'staff', 'sender.' || $2::text, 'sender.' || $2::text, now()) RETURNING id
     )
     INSERT INTO identity.invites (tenant_id, id, email, kind, roles, token_hash, expires_at, created_by)
     SELECT $1::uuid, gen_random_uuid(), $2::text, 'staff', '{}', sha256(convert_to($2::text, 'UTF8')), now() + interval '7 days', id FROM sender`,
    [heldBack],
  );
  await page.reload();
  await expect(inviteRow(page, heldBack).locator('td').nth(1)).toHaveText('No longer valid');
  await inviteRow(page, heldBack).getByRole('button', { name: 'Withdraw', exact: true }).click();
  await expect(inviteRow(page, heldBack).getByRole('button', { name: 'Withdraw', exact: true })).toHaveCount(0);
  await page.reload();
  await expect(inviteRow(page, heldBack).getByRole('button', { name: 'Withdraw', exact: true })).toHaveCount(0);
  expect(await db.value(`SELECT expires_at <= now() FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [tenant.id, heldBack])).toBe(true);
});

test('T-SET-060 · Invite a client login', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const address = email('elizabeth.kuriakose', testId, 'anuvanshik-lifesciences.example');
  const page = await asUser(userOf(tenant, 'admin'));
  const notice = await invite(page, address, 'Elizabeth Kuriakose', 'client');
  await expectNotice(notice, 'client', address);
  const days = await plantExpiry(address);
  await page.reload();
  await expectPlantedDay((day) => expectInviteRow(page, address, [`Elizabeth Kuriakose${address}`, 'Waiting to be accepted', 'Client', 'none', day]), days);
  expect(await db.one(`SELECT kind, roles FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [tenant.id, address])).toEqual({ kind: 'client', roles: [] });
});

test('T-SET-061 · Invite a vendor login', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const address = email('bidisha.sen', testId, 'prakashvahini-electrical.example');
  const page = await asUser(userOf(tenant, 'admin'));
  const notice = await invite(page, address, 'Bidisha Sen', 'vendor');
  await expectNotice(notice, 'vendor', address);
  const days = await plantExpiry(address);
  await page.reload();
  await expectPlantedDay((day) => expectInviteRow(page, address, [`Bidisha Sen${address}`, 'Waiting to be accepted', 'Vendor', 'none', day]), days);
  expect(await db.one(`SELECT kind, roles FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [tenant.id, address])).toEqual({ kind: 'vendor', roles: [] });
});

test('T-SET-062 · The invitation form cannot give a role', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/people');
  const form = formWith(card(page, 'Invite someone'), 'Create invitation link');
  await formHydrated(form);
  await expectNotThrottled(page);
  await bug('CF-MNY-02', {
    symptom: async () => {
      await expect(form.locator('label')).toHaveText(['Email address', 'Name', 'What kind of login is this']);
      await expect(form.locator('p.hint')).toContainText('Staff roles are granted after the invitation is accepted, on the Roles tab.');
      await expect(form.locator('[name="roles"], [name="role"]')).toHaveCount(0);
      const names = await form.locator('input:not([type="hidden"]), select, textarea').evaluateAll((els) => els.map((e) => (e as HTMLInputElement).name));
      expect(names).toEqual(['email', 'displayName', 'kind']);
    },
    fixed: async () => {
      await expect(form.locator('label')).toHaveText(['Email address', 'Name', 'What kind of login is this', 'Role']);
      const address = email('ravi.shetty', testId, 'navapath-interiors.example');
      await field(form, 'email').fill(address);
      await field(form, 'displayName').fill('Ravi Shetty');
      await form.locator('[name="roles"], [name="role"]').first().selectOption({ label: 'Site team' });
      await form.getByRole('button', { name: 'Create invitation link' }).click();
      await expect(saved(form)).toBeVisible();
      expect(await db.value(`SELECT roles FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [tenant.id, address])).toEqual(['site']);
      // the list says what it gives, straight away and after a reload
      await expect(inviteRow(page, address).locator('td').nth(3)).toHaveText('site');
      await page.reload();
      await expect(inviteRow(page, address).locator('td').nth(3)).toHaveText('site');
      // a portal login holds no role: said on the form, rather than quietly dropped
      const again = formWith(card(page, 'Invite someone'), 'Create invitation link');
      await formHydrated(again);
      const portal = email('vendor.with.role', testId, 'navapath-interiors.example');
      await field(again, 'email').fill(portal);
      await field(again, 'kind').selectOption('vendor');
      await again.locator('[name="role"]').selectOption({ label: 'Site team' });
      await again.getByRole('button', { name: 'Create invitation link' }).click();
      await expect(again.getByRole('alert')).toHaveText('A vendor or client login holds no role. Choose Staff, or leave Role empty.Nothing was saved.');
      expect(await db.maybe(`SELECT 1 FROM identity.invites WHERE tenant_id = $1 AND email = $2`, [tenant.id, portal])).toBeUndefined();
    },
  });
});

test('T-SET-063 · An accepted staff member can never be given a role', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const address = email('manoj.kulkarni', testId, 'navapath-interiors.example');
  const page = await asUser(userOf(tenant, 'admin'));
  const notice = await invite(page, address, 'Manoj Kulkarni', 'staff');
  const url = /(http:\/\/\S+\?invite=\S+)$/.exec(notice)?.[1];
  expect(url, notice).toBeDefined();
  await redeem(tokenOf(url ?? ''), address);
  await page.goto('/settings/people');
  const row = card(page, /^People — /).locator('tbody tr', { hasText: address });
  await expect(row).toHaveCount(1);
  await expect(row.locator('td').nth(1)).toHaveText('Active');
  await expect(row.locator('td').nth(2)).toHaveText('No role — entitled to nothing');
  await expectNotThrottled(page);
  await bug('CF-MNY-02', {
    symptom: async () => {
      // People: nothing on the person's row, and no role control anywhere on the page
      await expect(row.locator('select, input:not([type="hidden"]), button')).toHaveCount(0);
      await expect(page.locator('[name="roles"], [name="role"], [name="principalId"]')).toHaveCount(0);
      await expect(page.getByRole('button', { name: /assign|give .*role|change role/i })).toHaveCount(0);
      // Roles: every form edits a role's grants; none names a person
      await page.goto('/settings/roles');
      await expect(page.getByText(address)).toHaveCount(0);
      await expect(page.locator('[name="principalId"], [name="roles"]')).toHaveCount(0);
      expect(await db.value(`SELECT roles FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, address])).toEqual([]);
    },
    fixed: async () => {
      const control = row.locator('select').first();
      await control.selectOption({ label: 'Site team' });
      await row.getByRole('button').first().click();
      // straight away, then after a reload
      await expect(row.locator('.pill', { hasText: 'site' })).toBeVisible();
      await page.goto('/settings/people');
      await expect(card(page, /^People — /).locator('tbody tr', { hasText: address }).locator('.pill', { hasText: 'site' })).toBeVisible();
      expect(await db.value(`SELECT roles FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, address])).toEqual(['site']);
      // and it can be taken away again, on the same row
      const again = card(page, /^People — /).locator('tbody tr', { hasText: address });
      await again.getByRole('button', { name: 'Remove Site team' }).click();
      await expect(again.locator('.pill', { hasText: 'site' })).toHaveCount(0);
      await page.reload();
      await expect(card(page, /^People — /).locator('tbody tr', { hasText: address }).locator('.pill', { hasText: 'site' })).toHaveCount(0);
      expect(await db.value(`SELECT roles FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, address])).toEqual([]);
    },
  });
});

test('T-SET-069 · L6 people: an accepted invitation appears', async ({ asUser, testId }) => {
  const address = email('farida.merchant', testId, 'navapath-interiors.example');
  const page = await asUser(userOf(tenant, 'admin'));
  const notice = await invite(page, address, 'Farida Merchant', 'staff');
  const url = /(http:\/\/\S+\?invite=\S+)$/.exec(notice)?.[1];
  expect(url, notice).toBeDefined();
  await redeem(tokenOf(url ?? ''), address);
  await page.goto('/settings/people');
  const person = card(page, /^People — /).locator('tbody tr', { hasText: address });
  await expect(person).toHaveCount(1);
  await expect(person.locator('td').nth(0)).toContainText('Farida Merchant');
  await expect(inviteRow(page, address).locator('td').nth(1)).toHaveText('Accepted');

  // inviting them again is said on the form, in any capitals, rather than making a link that could never be taken up
  const before = await db.value(`SELECT count(*)::int FROM identity.invites WHERE tenant_id = $1 AND lower(email) = $2`, [tenant.id, address]);
  const form = formWith(card(page, 'Invite someone'), 'Create invitation link');
  await formHydrated(form);
  await field(form, 'email').fill(address.toUpperCase());
  await form.getByRole('button', { name: 'Create invitation link' }).click();
  await expect(form.getByRole('alert')).toContainText('Someone here already has that address.');
  expect(await db.value(`SELECT count(*)::int FROM identity.invites WHERE tenant_id = $1 AND lower(email) = $2`, [tenant.id, address])).toBe(before);
});
