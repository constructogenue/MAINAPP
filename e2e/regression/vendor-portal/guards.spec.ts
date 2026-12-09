import { ORIGIN } from '../support/env';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { expectNotThrottled } from '../support/throttle';
import { PLATFORM_OPERATOR } from '../../../scripts/demo-principals.mjs';
import {
  ELIZABETH,
  PORTAL,
  SHALINI,
  accepted,
  acceptanceRows,
  answer,
  asApi,
  billBody,
  billsOfOrder,
  cards,
  h1,
  makeVendor,
  openPortal,
  ownLogin,
  PROVISION,
  unlinkAll,
  workerTenant,
  portalOrders,
  refusal,
  sendBillApi,
  sqlDisablePrincipal,
  sub,
  userOf,
  vendorSide,
} from './_helpers';

/**
 * T-VP-009 to 011, 017, 020, 021 and 062: what the portal does with the wrong kind of login, a login linked to
 * nothing, a disabled one and a revoked link.
 *
 * Rows 009 to 011 and 062 plant the cookie directly (`asUser` puts a session in the portal's cookie); the portal's own
 * sign-in form is T-AUTH's. The credentials are the seeded demo logins (read-only); the vendors and logins
 * the other rows need are made in each worker's own tenant (`workerTenant`, see `_helpers.ts`).
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await workerTenant();
});

const NOT_A_PORTAL = 'This is a portal, and that login is not a portal login.';
const VENDOR_ONLY = 'This portal is for vendor accounts.';
const OPERATOR = PLATFORM_OPERATOR.email;

test('T-VP-009 · A staff credential on the vendor portal is refused', async ({ asUser }) => {
  const page = await asUser(SHALINI.email, 'vendor-portal');
  for (const path of ['/', '/bills', '/payments']) {
    await openPortal(page, path);
    // the refusal first: an absent card or form on an error page would prove nothing
    await expect(refusal(page), path).toBeVisible();
    await expect(refusal(page).locator('p').first(), path).toHaveText(NOT_A_PORTAL);
    await expect(cards(page), path).toHaveCount(0);
    await expect(page.locator('#send-a-bill'), path).toHaveCount(0);
  }
  const res = await asApi(SHALINI.email).get<{ code: string; message: string }>(`${PORTAL}/orders`);
  expect(res.status).toBe(403);
  expect(res.body).toMatchObject({ code: 'FORBIDDEN', message: VENDOR_ONLY });
  await expectNotThrottled(page);
});

test('T-VP-010 · A client credential on the vendor portal is refused where data is read', async ({ asUser }) => {
  const page = await asUser(ELIZABETH.email, 'vendor-portal');
  for (const path of ['/', '/bills', '/payments']) {
    await openPortal(page, path);
    await expect(refusal(page), path).toBeVisible();
    await expect(refusal(page).locator('p').first(), path).toHaveText(VENDOR_ONLY);
    await expect(cards(page), path).toHaveCount(0);
  }
  // /documents reads nothing: its static Empty is all there is, and no data
  await openPortal(page, '/documents');
  await expect(h1(page)).toHaveText('Documents');
  await expect(page.locator('.p-body .empty .es-h')).toHaveText('Documents are not shared here yet');
  await expect(cards(page)).toHaveCount(0);
  const client = asApi(ELIZABETH.email);
  for (const path of ['orders', 'bills', 'payments']) {
    const res = await client.get<{ code: string; message: string }>(`${PORTAL}/${path}`);
    expect(res.status, path).toBe(403);
    expect(res.body, path).toMatchObject({ code: 'FORBIDDEN', message: VENDOR_ONLY });
  }
  await expectNotThrottled(page);
});

test('T-VP-011 · An operator credential on the vendor portal is refused', async ({ asUser }) => {
  // An operator is somebody, so none of this is charged as a failed sign-in. In the portal's cookie the operator's session
  // identifies nobody here, so the layout sends it to sign in, and no order is drawn.
  const page = await asUser(OPERATOR, 'vendor-portal');
  await page.goto('/');
  await expect(page).toHaveURL(`${ORIGIN['vendor-portal']}/sign-in`);
  await expect(cards(page)).toHaveCount(0);
  await page.reload();
  await expect(page).toHaveURL(`${ORIGIN['vendor-portal']}/sign-in`);
  const res = await asApi(OPERATOR).get<{ code: string; message: string }>('/api/v1/portal/whoami');
  expect(res.status).toBe(403);
  expect(res.body).toMatchObject({ code: 'TENANT_NOT_RESOLVED', message: 'No organisation could be determined for this request.' });
  await expectNotThrottled(page);
});

test('T-VP-017 · A vendor login linked to no vendor sees nothing and cannot write', async ({ asUser, testId }) => {
  const va = await vendorSide(testId, 'a');
  const tenant = va.tenant;
  const order = await accepted(va);
  // the login VU: the worker's second login, unlinked from everything (a login is made linked)
  const vu = await vendorSide(testId, 'spare', 1);
  await unlinkAll(tenant, vu.principalId);
  expect(await db.many(`SELECT 1 FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenant.id, vu.principalId])).toEqual([]);
  const billsBefore = (await billsOfOrder(tenant, order.id)).length;
  const answersBefore = (await acceptanceRows(tenant, order.id)).length;

  const page = await asUser(vu.email, 'vendor-portal');
  await openPortal(page, '/');
  await expect(h1(page)).toHaveText('Your orders');
  await expect(sub(page)).toHaveText('0 orders');
  await expect(page.locator('.p-body .empty .es-h')).toHaveText('No orders yet');
  await expect(page.locator('.p-body .empty p')).toContainText('ask your contact to check your account is linked to a vendor record');
  await expect(cards(page)).toHaveCount(0);
  await openPortal(page, '/bills');
  await expect(h1(page)).toHaveText('Your bills');
  await expect(page.locator('.p-body')).toContainText('You have no orders to bill against.');
  await expect(page.locator('#send-a-bill form')).toHaveCount(0);

  const api = asApi(vu.email);
  const accept = await answer(api, order.id, 'accepted');
  expect(accept.status).toBe(403);
  expect(accept.body).toMatchObject({ code: 'FORBIDDEN', message: 'This account is not linked to a vendor.' });
  const bill = await sendBillApi(api, billBody(order.id, 'PDE/RA/17', '11800000'));
  expect(bill.status).toBe(403);
  expect(bill.body).toMatchObject({ code: 'FORBIDDEN', message: 'This account is not linked to a vendor.' });
  expect((await portalOrders(api)).count).toBe(0);
  expect((await billsOfOrder(tenant, order.id)).length).toBe(billsBefore);
  expect((await acceptanceRows(tenant, order.id)).length).toBe(answersBefore);
  await expectNotThrottled(page);
});

test('T-VP-020 · A disabled vendor login is refused by the portal', async ({ asUser, testId }) => {
  const tenant = await workerTenant();
  const vendor = await makeVendor(tenant, testId, 'Prakashdeep Electricals LLP', { state: '29' });
  const va = { ...(await ownLogin(tenant, vendor, testId)), tenant, vendor };
  await accepted(va);
  await sqlDisablePrincipal(tenant, va.email);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  await expect(refusal(page)).toBeVisible();
  await expect(refusal(page).locator('p').first()).toHaveText('That account is disabled.');
  await expect(cards(page)).toHaveCount(0);
  const res = await va.api.get<{ code: string; message: string }>(`${PORTAL}/orders`);
  expect(res.status).toBe(403);
  expect(res.body).toMatchObject({ code: 'FORBIDDEN', message: 'That account is disabled.' });
  await expectNotThrottled(page);
});

test('T-VP-021 · Revoking a vendor link empties the portal', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const tenant = va.tenant;
  await accepted(va);
  await accepted(va);
  const page = await asUser(va.email, 'vendor-portal');
  await openPortal(page, '/');
  await expect(sub(page)).toHaveText('2 orders');
  await expect(cards(page)).toHaveCount(2);
  expect(await db.many(`SELECT subject_id::text AS subject_id FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenant.id, va.principalId])).toEqual([
    { subject_id: va.vendor.id },
  ]);

  expectStatus(await asApi(userOf(tenant, 'admin')).del(`/api/v1/settings/vendor-accounts/${va.principalId}/vendors/${va.vendor.id}`), [200, 204], 'revoke the link');
  expect(await db.many(`SELECT 1 FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2 AND subject_id = $3`, [tenant.id, va.principalId, va.vendor.id])).toEqual([]);
  await page.reload();
  await expectNotThrottled(page);
  await expect(h1(page)).toHaveText('Your orders');
  await expect(sub(page)).toHaveText('0 orders');
  await expect(page.locator('.p-body .empty .es-h')).toHaveText('No orders yet');
  await expect(cards(page)).toHaveCount(0);
  expect((await portalOrders(va.api)).count).toBe(0);
});

test('T-VP-062 · Another kind of login has no Send a bill', async ({ asUser, testId }) => {
  const va = await vendorSide(testId);
  const tenant = va.tenant;
  const order = await accepted(va);
  for (const who of [ELIZABETH, SHALINI]) {
    const page = await asUser(who.email, 'vendor-portal');
    await openPortal(page, '/bills');
    await expect(refusal(page), who.name).toBeVisible();
    await expect(page.locator('#send-a-bill'), who.name).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Send bill' }), who.name).toHaveCount(0);
    const res = await sendBillApi(asApi(who.email), billBody(order.id, `PDE/RA/62-${who.name.split(' ')[0] ?? ''}`, '11800000'));
    expect(res.status, who.name).toBe(403);
    expect(res.body, who.name).toMatchObject({ code: 'FORBIDDEN', message: VENDOR_ONLY });
    await expectNotThrottled(page);
  }
  expect(await billsOfOrder(tenant, order.id)).toEqual([]);
});
