import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import { email } from '../support/ids';
import { NAVAPATH, PATH, inviteAndRedeem, mineTenant, userOf, tid } from './_helpers-b';

/**
 * T-SET: a client or vendor login, invited and redeemed, appears on its access list (L6).
 *
 * Plan deviation: `pool` → the worker's own tenant. The plan's footnote puts
 * these invitation-heavy rows in a pool tenant of their own (the pool may mint
 * 50 and accept 30 invitations an hour, shared by both halves of this module),
 * and the access lists are 50-row windows over a list the pool keeps growing
 * (review rule 5). The address starts with "a." so it sorts onto page one.
 */

const rowOf = (page: Page, address: string) => page.locator('table.tbl tbody tr').filter({ has: page.locator('td', { hasText: address }) });

test('T-SET-139 · L6 client access: a redeemed client appears', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const address = email('a.anuvanshik.client', tid(testId), NAVAPATH);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.clientAccess);
  await expect(page.locator('h2.ct', { hasText: 'Client logins —' })).toBeVisible();
  await expect(rowOf(page, address)).toHaveCount(0);

  const id = await inviteAndRedeem(mine, address, 'client', 'Anuvanshik Developers');
  await page.reload();
  const row = rowOf(page, address);
  await expect(row).toHaveCount(1);
  await expect(row.locator('td').nth(1).locator('.pill')).toHaveText('Active');
  await expect(row.locator('td').nth(2)).toHaveText('Nothing — a login scoped to no project');
  const p = await db.one(`SELECT kind, disabled_at FROM identity.principals WHERE tenant_id = $1 AND id = $2`, [mine.id, id]);
  expect(p['kind']).toBe('client');
  expect(p['disabled_at']).toBeNull();
});

test('T-SET-143 · L6 vendor access: a redeemed vendor appears', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const address = email('a.sthambhika.vendor', tid(testId), NAVAPATH);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.vendorAccess);
  await expect(page.locator('h2.ct', { hasText: 'Vendor logins —' })).toBeVisible();
  await expect(rowOf(page, address)).toHaveCount(0);

  const id = await inviteAndRedeem(mine, address, 'vendor', 'Sthambhika Structural Works');
  await page.reload();
  const row = rowOf(page, address);
  await expect(row).toHaveCount(1);
  await expect(row.locator('td').nth(1).locator('.pill')).toHaveText('Active');
  await expect(row.locator('td').nth(2)).toHaveText('Nothing — a login scoped to no vendor');
  const p = await db.one(`SELECT kind FROM identity.principals WHERE tenant_id = $1 AND id = $2`, [mine.id, id]);
  expect(p['kind']).toBe('vendor');
});
