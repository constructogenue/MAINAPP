import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { db } from '../support/db';
import {
  PATH,
  SEEDED,
  UNREACHABLE,
  alertIn,
  bareTenant,
  crashInstance,
  doubleSubmit,
  expectAnswered,
  field,
  force,
  formBy,
  linksOf,
  makeVendor,
  mineTenant,
  n01,
  okIn,
  ownTenant,
  pressRefused,
  sharedPortalLogin,
  submitOf,
  tamperValue,
  userOf,
  tid,
} from './_helpers-b';

/** T-SET: Settings › Vendor access (`settings/vendor-access/page.tsx`, `GrantVendorForm`, `grantVendor`). */

const pager = (page: Page) => page.locator('.pager .count');
const rows = (page: Page) => page.locator('table.tbl tbody tr');
const rowOf = (page: Page, email: string) => rows(page).filter({ has: page.locator('td', { hasText: email }) });

async function grantForm(page: Page, email: string): Promise<Locator> {
  const row = rowOf(page, email);
  await expect(row).toHaveCount(1);
  return formBy(row, 'Give access');
}

async function linkCount(tenantId: string, principal: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenantId, principal]));
}

test('T-SET-141 · L1 vendor access: no vendor logins', async ({ asUser }) => {
  const bare = await bareTenant();
  const page = await asUser(userOf(bare, 'admin'));
  await page.goto(PATH.vendorAccess);
  await expect(page.locator('h2.ct', { hasText: 'Vendor logins — 0' })).toBeVisible();
  await expect(page.getByText('No vendor logins', { exact: true })).toBeVisible();
  await expect(rows(page)).toHaveCount(0);
});

test('T-SET-142 · L5 vendor access: the pager', async ({ asUser }) => {
  const own = await ownTenant();
  const page = await asUser(userOf(own, 'admin'));
  await page.goto(PATH.vendorAccess);
  await expect(page.locator('h2.ct', { hasText: `Vendor logins — ${String(SEEDED.vendors)}` })).toBeVisible();
  await expect(pager(page)).toHaveText('Showing 1–50 of 51 vendor logins');
  await expect(rows(page)).toHaveCount(50);
  await page.getByRole('link', { name: 'Next page' }).click();
  await expect(pager(page)).toHaveText('Showing 51–51 of 51 vendor logins');
  await expect(rows(page)).toHaveCount(1);
});

test('T-SET-144 · L7 vendor access: a failed read', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.vendorAccess);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByText('No vendor logins', { exact: true })).toHaveCount(0);
});

// 253, 254, 257, 258 — plan deviation: `pool` → the worker's own tenant. The
// Vendor picker is read through `listVendors?limit=200`, and the pool gathers
// vendors from every run of this module, so a new vendor can fall outside that
// window (review rule 5).

test('T-SET-253 · E1 vendor grant: no vendor picked', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const login = await sharedPortalLogin(mine, 'vendor');
  await makeVendor(mine, tid(testId)); // with no vendor at all the row draws "No vendors to grant" instead of the form
  const before = await linkCount(mine.id, login.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.vendorAccess);
  const form = await grantForm(page, login.email);
  expect(await field(form, 'vendorId').inputValue()).toBe('');
  await force(form);
  await submitOf(form).click();
  await expectAnswered(page, form);
  await expect(alertIn(form)).toContainText('A login and a vendor are required.');
  await expect(alertIn(form)).toContainText('Nothing was saved.');
  expect(await linkCount(mine.id, login.id)).toBe(before);
  await page.reload();
  await expect(rowOf(page, login.email)).toHaveCount(1);
  expect(await linkCount(mine.id, login.id)).toBe(before);
});

test('T-SET-254 · E2 vendor grant: a tampered vendor id', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const login = await sharedPortalLogin(mine, 'vendor');
  const vendor = await makeVendor(mine, tid(testId));
  const before = await linkCount(mine.id, login.id);
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.vendorAccess);
  const form = await grantForm(page, login.email);
  const select = field(form, 'vendorId');
  await select.selectOption(vendor.id);
  await tamperValue(select.locator(`option[value="${vendor.id}"]`), 'VEN-01');
  expect(await select.inputValue()).toBe('VEN-01');
  await submitOf(form).click();
  await crashInstance(page, form, {
    refusal: 'vendor',
    unchanged: async () => {
      expect(await linkCount(mine.id, login.id)).toBe(before);
    },
  });
});

test('T-SET-255 · E4 vendor grant: without `manage_users`', { tag: ['@bug'] }, async ({ tenant, as, apiAs, testId }) => {
  const login = await sharedPortalLogin(tenant, 'vendor');
  const vendor = await makeVendor(tenant, tid(testId));
  for (const role of ['finance', 'zero'] as const) {
    const res = await apiAs(role).post(`/api/v1/settings/vendor-accounts/${login.id}/vendors`, { vendorId: vendor.id });
    expect(res.status, `${role}: POST vendor-accounts/:id/vendors`).toBe(403);
  }
  expect(await linksOf(tenant, login.id, 'vendor', vendor.id)).toBe(0);

  const finance = await as('finance');
  await n01(
    finance,
    PATH.vendorAccess,
    'Give access',
    'Refused',
    async () => {
    const form = await grantForm(finance, login.email);
    await field(form, 'vendorId').selectOption(vendor.id);
    await pressRefused(finance, form, 'You cannot change who sees what.');
    },
    1,
    // counted in the shared login's own row: the pool's list grows under both halves of this module
    (p) => rowOf(p, login.email),
  );
  const zero = await as('zero');
  // outOfReach checks the module first: zero-role lacks `vendors`
  await n01(
    zero,
    PATH.vendorAccess,
    'Give access',
    'Not here',
    async () => {
    const form = await grantForm(zero, login.email);
    await field(form, 'vendorId').selectOption(vendor.id);
    await pressRefused(zero, form, 'You cannot change who sees what.');
    },
    1,
    // counted in the shared login's own row: the pool's list grows under both halves of this module
    (p) => rowOf(p, login.email),
  );
  expect(await linksOf(tenant, login.id, 'vendor', vendor.id)).toBe(0);
});

test('T-SET-256 · E5 vendor grant: API unreachable', async ({ tenant, asUser }) => {
  const page = await asUser(userOf(tenant, 'admin'), 'web', { dead: true });
  await page.goto(PATH.vendorAccess);
  await expect(page.getByText(UNREACHABLE).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Give access' })).toHaveCount(0);
});

test('T-SET-257 · E6 vendor grant: two tabs grant the same vendor', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const login = await sharedPortalLogin(mine, 'vendor');
  const vendor = await makeVendor(mine, tid(testId));
  const a = await asUser(userOf(mine, 'admin'));
  const b = await asUser(userOf(mine, 'admin'));
  await a.goto(PATH.vendorAccess);
  await b.goto(PATH.vendorAccess);
  const formA = await grantForm(a, login.email);
  const formB = await grantForm(b, login.email);
  await field(formA, 'vendorId').selectOption(vendor.id);
  await field(formB, 'vendorId').selectOption(vendor.id);
  await submitOf(formA).click();
  await expect(okIn(formA)).toHaveText('Done. They see it on their next request.');
  await submitOf(formB).click();
  await expectAnswered(b, formB);
  // unique on (principal, kind, subject): granting what is already granted is a no-op
  await expect(okIn(formB)).toHaveText('Done. They see it on their next request.');
  expect(await linksOf(mine, login.id, 'vendor', vendor.id)).toBe(1);
  await a.reload();
  await expect(rowOf(a, login.email).getByRole('button', { name: `Revoke ${vendor.name}` })).toHaveCount(1);
});

test('T-SET-258 · E7 vendor grant: a double click', async ({ asUser, testId }) => {
  const mine = await mineTenant();
  const login = await sharedPortalLogin(mine, 'vendor');
  const vendor = await makeVendor(mine, tid(testId));
  const page = await asUser(userOf(mine, 'admin'));
  await page.goto(PATH.vendorAccess);
  const form = await grantForm(page, login.email);
  await field(form, 'vendorId').selectOption(vendor.id);
  const sent = await doubleSubmit(page, form, PATH.vendorAccess, 'Granting…');
  await expect(okIn(form)).toHaveCount(1);
  await expect(okIn(form)).toHaveText('Done. They see it on their next request.');
  expect(sent()).toBe(1);
  expect(await linksOf(mine, login.id, 'vendor', vendor.id)).toBe(1);
  await page.reload();
  await expect(rowOf(page, login.email).getByRole('button', { name: `Revoke ${vendor.name}` })).toHaveCount(1);
});
