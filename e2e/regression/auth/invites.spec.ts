import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { email } from '../support/ids';
import { ORIGIN } from '../support/env';
import {
  ACCEPT,
  GREETING,
  accountButton,
  anonContext,
  closeContexts,
  inviteRow,
  mintInvite,
  navLabels,
  principalByEmail,
  sectionLabels,
  signInVia,
  tokenOf,
  userOf,
  inviteTenant,
  withProvisionTime,
} from './_helpers';

/**
 * T-AUTH: an invitation redeemed the way the suite's fixtures do it — through
 * `POST /invite/v1/accept` — and then used, through the real sign-in form.
 */

test.afterEach(async () => {
  await closeContexts();
});

test('T-AUTH-069 · Redemption through the API works (the fixture path)', async ({ browser, testId }) => {
  // Plan deviation: runs in this slot's invitation tenant, not the pool —
  // invitations are budgeted per tenant per hour (`inviteTenant`, _helpers.ts).
  withProvisionTime();
  const tenant = await inviteTenant();
  const rhea = email('rhea', testId, 'navapath-interiors.example');
  const minted = await mintInvite(userOf(tenant, 'admin'), { email: rhea, kind: 'staff', roles: ['site'] });
  const accepted = await api(rhea).post<{ kind: string; email: string }>(ACCEPT, { token: tokenOf(minted.url) });
  expect(accepted.status).toBe(201);
  expect(accepted.body).toEqual({ kind: 'staff', email: rhea });
  expect((await inviteRow(tenant.id, rhea))['accepted_at']).not.toBeNull();
  const row = await principalByEmail(tenant.id, rhea);
  expect(row?.['kind']).toBe('staff');
  expect(row?.['roles']).toEqual(['site']);

  const { page } = await anonContext(browser, 'web');
  await signInVia(page, ORIGIN.web, rhea);
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(page).toHaveURL(`${ORIGIN.web}/`);
    await expect(page.getByRole('heading', { level: 1 }).first()).toHaveText(GREETING);
    // no display name was given, so the menu names the address
    await expect(accountButton(page)).toHaveAttribute('aria-label', `Account menu for ${rhea}, site`);
  }
});

test("T-AUTH-077 · A staff invitation's roles arrive on the new login", async ({ browser, testId }) => {
  // Plan deviation: runs in this slot's invitation tenant, not the pool —
  // invitations are budgeted per tenant per hour (`inviteTenant`, _helpers.ts).
  withProvisionTime();
  const tenant = await inviteTenant();
  const nikhil = email('nikhil.rao', testId, 'navapath-interiors.example');
  const minted = await mintInvite(userOf(tenant, 'admin'), { email: nikhil, kind: 'staff', roles: ['engineer'] });
  expect((await api(nikhil).post(ACCEPT, { token: tokenOf(minted.url) })).status).toBe(201);
  expect((await principalByEmail(tenant.id, nikhil))?.['roles']).toEqual(['engineer']);

  const { page } = await anonContext(browser, 'web');
  await signInVia(page, ORIGIN.web, nikhil);
  await expect(page).toHaveURL(`${ORIGIN.web}/`);
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(accountButton(page)).toHaveAttribute('aria-label', `Account menu for ${nikhil}, engineer`);
    // the engineer's firm menu, folded sections included (its grants by job since N-06, migration 0124; no Sales section, the rate library is not in the menu, CF-TST-01)
    expect(await navLabels(page)).toEqual([
      'Today',
      'Approvals',
      'All projects',
      'Documents',
      'Orders',
      'Stock',
      'Daily reports',
      'Measurements & imprest',
      'Client billing',
    ]);
    expect(await sectionLabels(page)).toEqual(['Projects', 'Procurement', 'Site', 'Money']);
  }
});
