import { ORIGIN } from '../support/env';
import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { db, sqlFixture } from '../support/db';
import { PLATFORM_OPERATOR } from '../../../scripts/demo-principals.mjs';
import {
  CP,
  asClient,
  clientLogin,
  expectApiNotThrottled,
  linkedProjects,
  makeProject,
  open,
  projectUrl,
  raiseInvoice,
  refusalText,
  staff,
  userOf,
  waitingCO,
  WHOAMI_500_TITLE,
} from './_helpers';

/** T-CP-025, 032 to 034, 036, 037: who may open the client portal, and what a login sees. */

const BIDISHA = 'bidisha.sen@prakashvahini-electrical.example';
const NOT_PORTAL = 'This is a portal, and that login is not a portal login.';
const CLIENT_ONLY = 'This portal is for client accounts.';
const NO_ORG = 'No organisation could be determined for this request.';

test('T-CP-025 · Another project\'s URL is not found, on every tab', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const pb = await makeProject(tenant, testId, { suffix: 'b', clientName: 'Vriksha Foods Private Limited', name: 'Vriksha Foods — head office, floors 4–5', prefix: 'VRK' });
  const ca = await clientLogin(tenant, [pa], testId);
  await waitingCO(staff(tenant, 'admin'), pb.id, { number: 'CO-01', title: 'Vriksha additional cabling', costImpact: '12500000' });
  const invoice = await raiseInvoice(tenant, pb, { taxable: '5000000', description: 'Vriksha RA bill 1' });
  const page = await asUser(ca.email, 'client-portal');
  // presence first: CA's own project renders, so the absence below is not an error page passing
  await open(page, projectUrl(pa.id));
  await expect(page.getByRole('heading', { level: 1, name: 'Progress' })).toBeVisible();
  for (const tab of ['', 'variations', 'documents', 'billing'] as const) {
    await open(page, projectUrl(pb.id, tab));
    await expect(page.getByText('This page could not be found', { exact: true }), tab).toBeVisible();
    const text = await page.locator('body').innerText();
    for (const secret of [pb.name, 'Vriksha', 'CO-01', invoice.number]) expect(text, `${tab || 'progress'} shows ${secret}`).not.toContain(secret);
  }
});

test('T-CP-032 · A staff credential on the client portal is refused', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const page = await asUser(userOf(tenant, 'admin'), 'client-portal');
  for (const path of ['/', projectUrl(pa.id)]) {
    await open(page, path);
    await expect(page.locator('.notice.bad .t')).toHaveText('Refused');
    await expect(page.locator('.notice.bad p').first()).toHaveText(NOT_PORTAL);
    await expect(page.getByText(pa.name)).toHaveCount(0);
  }
  const res = await staff(tenant, 'admin').get<{ code: string; message: string }>(`${CP}/projects`);
  await expectApiNotThrottled();
  expect([res.status, res.body.code, res.body.message]).toEqual([403, 'FORBIDDEN', CLIENT_ONLY]);
});

test('T-CP-033 · A vendor credential on the client portal is refused', async ({ asUser }) => {
  const anu = await db.one(
    `SELECT p.id::text AS id, p.name FROM projects.projects p JOIN tenancy.tenants t ON t.id = p.tenant_id WHERE t.slug = 'bhitarang-interiors' AND p.code = 'ANU-01'`,
  );
  const id = String(anu['id']);
  const page = await asUser(BIDISHA, 'client-portal');
  for (const path of ['/', projectUrl(id, 'billing')]) {
    await open(page, path);
    await expect(page.locator('.notice.bad .t')).toHaveText('Refused');
    await expect(page.locator('.notice.bad p').first()).toHaveText(CLIENT_ONLY);
    const text = await page.locator('body').innerText();
    expect(text).not.toContain(String(anu['name']));
    expect(text).not.toContain('INV/');
  }
  const vendor = asClient(BIDISHA);
  const probes = [
    ['GET', `${CP}/projects`],
    ['GET', `${CP}/whoami`],
    ['GET', `${CP}/projects/${id}/variations`],
    ['GET', `${CP}/projects/${id}/billing`],
    ['POST', `${CP}/projects/${id}/variations/${id}/decide`],
  ] as const;
  for (const [method, path] of probes) {
    const res = method === 'GET' ? await vendor.get<{ code: string; message: string }>(path) : await vendor.post<{ code: string; message: string }>(path, { decision: 'approve', signedBy: 'Bidisha Sen', expectedVersion: 1 });
    expect([method, path, res.status, res.body.code, res.body.message], `${method} ${path}`).toEqual([method, path, 403, 'FORBIDDEN', CLIENT_ONLY]);
  }
  await expectApiNotThrottled();
});

// An operator is somebody, so none of this is charged as a failed sign-in.
test('T-CP-034 · An operator credential on the client portal is refused', async ({ asUser }) => {
  const operator = PLATFORM_OPERATOR.email;
  const page = await asUser(operator, 'client-portal');
  await page.goto('/');
  // in the portal's cookie the operator's session identifies nobody here, so the layout sends it to sign in
  await expect(page).toHaveURL(`${ORIGIN['client-portal']}/sign-in`);
  await expect(page.getByRole('heading', { level: 1, name: 'Your projects' })).toHaveCount(0);
  await page.reload();
  await expect(page).toHaveURL(`${ORIGIN['client-portal']}/sign-in`);
  const res = await asClient(operator).get<{ code: string; message: string }>(`${CP}/projects`);
  // a verified identity that belongs to no tenant is rightly TENANT_NOT_RESOLVED (CF-RG-47's "what the fix must keep")
  expect([res.status, res.body.code, res.body.message]).toEqual([403, 'TENANT_NOT_RESOLVED', NO_ORG]);
});

test('T-CP-036 · A disabled client login is refused', async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId, { fresh: true });
  // a working login first, so the refusal below is the disabling and nothing else
  const before = await asClient(ca.email).get<{ items: Array<{ id: string }> }>(`${CP}/projects`);
  expect(before.status).toBe(200);
  expect(before.body.items.map((i) => i.id)).toEqual([pa.id]);
  await sqlFixture('no route, screen or job disables a principal (report C-4)', tenant.id, `UPDATE identity.principals SET disabled_at = now() WHERE tenant_id = $1 AND email = $2`, [ca.email]);
  expect(await db.value(`SELECT disabled_at IS NOT NULL FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, ca.email])).toBe(true);
  const page = await asUser(ca.email, 'client-portal');
  await open(page, '/');
  await expect(page.locator('.notice.bad .t')).toHaveText('Refused');
  await expect(page.locator('.notice.bad p').first()).toHaveText('That account is disabled.');
  await expect(page.getByText(pa.name)).toHaveCount(0);
  const res = await asClient(ca.email).get<{ code: string; message: string }>(`${CP}/projects`);
  await expectApiNotThrottled();
  expect([res.status, res.body.code, res.body.message]).toEqual([403, 'FORBIDDEN', 'That account is disabled.']);
});

test('T-CP-037 · A revoked project disappears', { tag: ['@bug'] }, async ({ tenant, asUser, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const page = await asUser(ca.email, 'client-portal');
  await open(page, '/');
  await expect(page.locator('.pgh .ps')).toHaveText('1 project');
  const revoked = await staff(tenant, 'admin').del(`/api/v1/settings/client-accounts/${ca.principalId}/projects/${pa.id}`);
  expect(revoked.status).toBe(200);
  expect(await linkedProjects(tenant, ca.principalId)).toEqual([]);
  // the API half holds today
  const variations = await asClient(ca.email).get<{ code: string; message: string }>(`${CP}/projects/${pa.id}/variations`);
  await expectApiNotThrottled();
  expect([variations.status, variations.body.code, variations.body.message]).toEqual([404, 'NOT_FOUND', 'Not here.']);
  await page.reload();
  // Plan deviation: CA's only project is revoked, which leaves a login linked to nothing, and CF-RG-15 made the
  // layout's whoami answer 500 for that login, so every screen draws the refusal instead of "0 projects" or "not found".
  await bug('CF-RG-15', {
    symptom: async () => {
      await expect(page.getByText(WHOAMI_500_TITLE)).toBeVisible();
      expect(await refusalText(page)).toBe(`${WHOAMI_500_TITLE} Something went wrong on our side. Copy details for support`);
      await open(page, projectUrl(pa.id));
      await expect(page.getByText(WHOAMI_500_TITLE)).toBeVisible();
    },
    fixed: async () => {
      await expect(page.locator('.pgh .ps')).toHaveText('0 projects');
      await open(page, projectUrl(pa.id));
      await expect(page.getByText('This page could not be found', { exact: true })).toBeVisible();
    },
  });
});
