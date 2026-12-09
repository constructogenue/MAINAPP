import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { PROVISION_TIMEOUT, alerts, approveThroughChain, card, formWith, makeVendor, portalAccount, raiseOrder, refusal, saved, submitOrder, userOf, workerTenant, type VendorRef, UNREACHABLE } from './_helpers-a';
import { elementHydrated, formHydrated } from '../support/hydration';
import { rerouteActionsToDead } from '../support/dead-api';

/**
 * T-SET-123–126: Vendor access (CTL-304, CTL-305).
 *
 * Plan deviation: fixture `pool` → the worker tenant (`workerTenant`). The
 * Vendor picker is read through a window of 200 vendors, and the pooled tenant
 * gains vendors on every run (review rule 5); the `b-*` vendor-grant rows
 * (253–258) also grant and revoke on the pool's logins at the same moment.
 * The vendor login is made once per tenant and starts every row unlinked.
 */

test.describe.configure({ mode: 'default' });

let tenant: Tenant;
let login: { email: string; principalId: string };

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await workerTenant();
  login = await portalAccount(tenant, 'vendor', 'seta');
});

async function unlinkAll(): Promise<void> {
  const rows = await db.many(`SELECT subject_id FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenant.id, login.principalId]);
  for (const l of rows) {
    expectStatus(
      await api(userOf(tenant, 'admin')).del(`/api/v1/settings/vendor-accounts/${login.principalId}/vendors/${String(l['subject_id'])}`),
      [200, 204],
      'unlink a vendor',
    );
  }
}

async function grant(vendor: VendorRef): Promise<void> {
  expectStatus(
    await api(userOf(tenant, 'admin')).post(`/api/v1/settings/vendor-accounts/${login.principalId}/vendors`, { vendorId: vendor.id }),
    [200, 201, 204],
    'grant a vendor',
  );
}

async function links(): Promise<Array<Record<string, unknown>>> {
  return db.many(`SELECT subject_kind, subject_id FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenant.id, login.principalId]);
}

function loginRow(page: Page): Locator {
  return card(page, /^Vendor logins — /).locator('tbody tr', { hasText: login.email });
}

test('T-SET-123 · Vendor access: give a vendor', async ({ asUser, testId }) => {
  await unlinkAll();
  const vendor = await makeVendor(tenant, testId, 'Prakashvahini Electrical Contractors');
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/vendor-access');
  const form = formWith(loginRow(page), 'Give access');
  await formHydrated(form);
  await form.locator('select[name="vendorId"]').selectOption({ label: `${vendor.name} · ${vendor.code}` });
  await form.getByRole('button', { name: 'Give access' }).click();
  await expect(saved(form)).toHaveText('Done. They see it on their next request.');
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    const represents = loginRow(page).locator('td[data-label="Represents"]');
    await expect(represents, pass).toHaveText(`${vendor.name} Revoke ${vendor.name}`);
    await expect(represents.getByRole('button', { name: `Revoke ${vendor.name}` }), pass).toHaveCount(1);
  }
  expect(await links()).toEqual([{ subject_kind: 'vendor', subject_id: vendor.id }]);
});

test("T-SET-124 · Vendor access: the vendor portal shows that vendor's orders", async ({ asUser, testId }) => {
  await unlinkAll();
  const vendor = await makeVendor(tenant, testId, 'Lepankar Paint Works');
  await grant(vendor);
  const po = await submitOrder(tenant, await raiseOrder(tenant, testId, vendor.id));
  await approveThroughChain(tenant, po.id);
  expect(await db.value(`SELECT state FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`, [tenant.id, po.id])).toBe('approved');
  const portal = await asUser(login.email, 'vendor-portal');
  await portal.goto('/');
  await expectNotThrottled(portal);
  await expect(portal.getByRole('heading', { level: 1 })).toHaveText('Your orders');
  await expect(portal.locator('b', { hasText: new RegExp(`^${po.number}$`) })).toHaveCount(1);
});

test('T-SET-125 · Vendor access: revoke', async ({ asUser, testId }) => {
  await unlinkAll();
  const vendor = await makeVendor(tenant, testId, 'Sthambhika Structural Works');
  await grant(vendor);
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/vendor-access');
  await loginRow(page).getByRole('button', { name: `Revoke ${vendor.name}` }).click();
  for (const pass of ['straight away', 'after a reload']) {
    if (pass === 'after a reload') await page.reload();
    await expect(loginRow(page).locator('td[data-label="Represents"]'), pass).toHaveText('Nothing — a login scoped to no vendor');
  }
  expect(await links()).toEqual([]);
});

test('T-SET-126 · Vendor access: a refused revoke looks like success', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  await unlinkAll();
  const vendor = await makeVendor(tenant, testId, 'Sthambhika Structural Works');
  await grant(vendor);
  const a = await asUser(userOf(tenant, 'admin'));
  const b = await asUser(userOf(tenant, 'admin'));
  await a.goto('/settings/vendor-access');
  await b.goto('/settings/vendor-access');
  await loginRow(a).getByRole('button', { name: `Revoke ${vendor.name}` }).click();
  await expect(loginRow(a).locator('td[data-label="Represents"]')).toHaveText('Nothing — a login scoped to no vendor');
  const answered = b.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/settings/vendor-access');
  await loginRow(b).getByRole('button', { name: `Revoke ${vendor.name}` }).click();
  await answered;
  await expect(loginRow(b).locator('td[data-label="Represents"]')).toHaveText('Nothing — a login scoped to no vendor');
  // The replayed DELETE answers 200: removing a link already gone is idempotent (the plan
  // was corrected), so the stale tab has no refusal to discard.
  const replay = await api(userOf(tenant, 'admin')).del(`/api/v1/settings/vendor-accounts/${login.principalId}/vendors/${vendor.id}`);
  expect(replay.status).toBe(200);

  // The refusal CF-MNY-17 describes, by the other path its log names: a login without `manage_users`
  // (finance reaches the page while N-01 is open) presses Revoke, and the API refuses it.
  if (isOpen('N-01')) {
    await grant(vendor);
    const finance = await asUser(userOf(tenant, 'finance'));
    await finance.goto('/settings/vendor-access');
    const refusedPost = finance.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/settings/vendor-access');
    await loginRow(finance).getByRole('button', { name: `Revoke ${vendor.name}` }).click();
    await refusedPost;
    const direct = await api(userOf(tenant, 'finance')).del(`/api/v1/settings/vendor-accounts/${login.principalId}/vendors/${vendor.id}`);
    expect(direct.status).toBe(403);
    expect(await links()).toEqual([{ subject_kind: 'vendor', subject_id: vendor.id }]);
    await expectNotThrottled(finance);
    await bug('CF-MNY-17', {
      symptom: async () => {
        await expect(loginRow(finance).getByRole('button', { name: `Revoke ${vendor.name}` })).toHaveCount(1);
        await expect(alerts(finance)).toHaveCount(0);
      },
      fixed: async () => {
        await expect(alerts(finance)).toHaveCount(1);
      },
    });
  } else {
    // N-01 closed: finance is refused the whole page, so the refusal comes from
    // elsewhere. The admin's Revoke is answered by the dead-API copy
    // (`rerouteActionsToDead`), so the API call behind it fails. Today's action
    // ignores that and revalidates, and the whole page is redrawn: by the dead
    // copy, as its unreachable state. A fixed action returns its refusal to the
    // form, and the page stays. The access stays in place either way.
    await grant(vendor);
    const admin = await asUser(userOf(tenant, 'admin'));
    await admin.goto('/settings/vendor-access');
    const revoke = loginRow(admin).getByRole('button', { name: `Revoke ${vendor.name}` });
    await elementHydrated(revoke);
    await rerouteActionsToDead(admin, 'web');
    const sent = admin.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/settings/vendor-access');
    await revoke.click();
    await sent;
    expect((await links()).length).toBe(1);
    await expectNotThrottled(admin);
    await bug('CF-MNY-17', {
      symptom: async () => {
        // the answer was discarded: the page was redrawn, with nothing said on the form
        await expect(admin.getByText(UNREACHABLE)).toBeVisible();
        await expect(alerts(admin)).toHaveCount(0);
      },
      fixed: async () => {
        await expect(alerts(admin)).toHaveCount(1);
        await expect(revoke).toHaveCount(1);
      },
    });
  }
});
