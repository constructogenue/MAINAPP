import { randomUUID } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { PROVISION_WAIT_MS } from '../support/tenants';
import {
  BHITARANG,
  OPERATOR,
  PLATFORM_REFUSAL,
  adminAddress,
  clientLogin,
  eventsFor,
  operatorPrincipalId,
  ownTenantOnce,
  planOf,
  requestExport,
  slugFor,
  tenantBySlug,
  tenantRowCount,
  vendorLogin,
} from './_helpers';

/**
 * T-ADM at the API: `/platform/v1/*` refusing tenant principals, the operator
 * refused on tenant routes, the plan and role-model routes' edges, export ids
 * that do not belong, and the operator's identity.
 *
 * Plan deviation: the plan's `rg-adm-plan` is, here, a tenant of this file's
 * own (`ownTenant`), because the UI plan tests (`plan.spec.ts`) write the
 * pooled tenant's plan at the same time. The file runs in order in one worker
 * so 022 and 028 do not race each other on that tenant's plan.
 */
test.describe.configure({ mode: 'default' });

const ownTenant = ownTenantOnce('platform', ['admin']);
/**
 * A test that may provision the file's own tenant (the first to call `ownTenant()`
 * in a worker) through the support `provisionTenant`, which is not paced: it
 * retries a throttle for up to PROVISION_WAIT_MS, then switches the modules on.
 */
const OWN_TENANT_TIMEOUT = 60_000 + PROVISION_WAIT_MS + 2_000;

test('T-ADM-009 · Every platform route refuses tenant principals', async ({ tenant, testId }) => {
  // may provision the own tenant, and builds a vendor and a client login (an invitation each)
  test.setTimeout(OWN_TENANT_TIMEOUT + 2 * 2_000);
  const vendor = await vendorLogin(tenant, testId);
  const client = await clientLogin(tenant, testId);
  const principals = [
    ['staff admin', tenant.users.admin ?? ''],
    ['vendor', vendor.email],
    ['client', client.email],
  ] as const;
  // the plan target is this file's own tenant: the UI plan tests write the pooled tenant's plan meanwhile
  const own = await ownTenant();
  const planBefore = await planOf(own.id);

  for (const [who, credential] of principals) {
    const slug = slugFor(`intruder-${who.split(' ')[0] ?? who}`);
    const email = adminAddress(`intruder.${who.split(' ')[0] ?? who}`, 'intruder.example');
    const as = api(credential);
    const calls = [
      ['GET whoami', () => as.get('/platform/v1/whoami')],
      ['GET tenants', () => as.get('/platform/v1/tenants')],
      ['POST tenants', () => as.post('/platform/v1/tenants', { slug, legalName: 'Ghuspaithiya Interiors Private Limited', appOrigin: 'https://intruder.example', adminEmail: email, adminExternalId: email })],
      ['PUT plan', () => as.put(`/platform/v1/tenants/${own.id}/plan`, { plan: 'Intruder' })],
      ['POST exports', () => as.post(`/platform/v1/tenants/${tenant.id}/exports`)],
      ['GET export', () => as.get(`/platform/v1/tenants/${tenant.id}/exports/${randomUUID()}`)],
      ['POST role-model', () => as.post(`/platform/v1/tenants/${tenant.id}/role-model`)],
      ['GET provisioning-events', () => as.get('/platform/v1/provisioning-events')],
    ] as const;
    for (const [what, call] of calls) {
      const res = await call();
      expect(res.status, `${who}: ${what}`).toBe(403);
      expect((res.body as { message?: string }).message, `${who}: ${what}`).toBe(PLATFORM_REFUSAL);
    }
    expect(await tenantRowCount(slug), `${who}: no tenant`).toBe(0);
    expect(await eventsFor(slug), `${who}: no provisioning event (refused before the rate limit)`).toEqual([]);
  }
  expect(await planOf(own.id)).toBe(planBefore);
  const ids = await db.many(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = ANY($2)`, [tenant.id, principals.map((p) => p[1])]);
  expect(ids.length).toBe(3);
  expect(Number(await db.value(`SELECT count(*)::int FROM jobs.tenant_exports WHERE tenant_id = $1 AND requested_by = ANY($2::uuid[])`, [tenant.id, ids.map((r) => String(r['id']))]))).toBe(0);
});

test('T-ADM-010 · The operator is refused on tenant routes', async () => {
  // The operator's bearer verifies (local auth: the external id is the address) and `resolve_principal` finds no tenant
  // principal for it. It is refused, and not charged as a failed sign-in: an operator at a tenant's door is somebody, and the two
  // doors share an identifier's bucket. So a 429 here is a defect, and it fails naming the bucket.
  for (const path of ['/api/v1/portal/whoami', '/api/v1/projects']) {
    const res = await api(OPERATOR).get<{ code: string; message: string }>(path);
    if (res.status === 429) {
      throw new Error(`${path}: 429 ${res.text.slice(0, 120)} (the operator's sign-in identifier bucket, 10 per 15 minutes, is spent by earlier runs of this test; rerun after the window)`);
    }
    expect(res.status, path).toBe(403);
    expect(res.body.code, path).toBe('TENANT_NOT_RESOLVED');
    expect(res.body.message, path).toBe('No organisation could be determined for this request.');
  }
});

test('T-ADM-022 · E4: a non-operator cannot set a plan', async () => {
  test.setTimeout(OWN_TENANT_TIMEOUT); // may be the first to provision the own tenant
  const own = await ownTenant();
  const before = await planOf(own.id);
  const res = await api(own.users.admin ?? '').put(`/platform/v1/tenants/${own.id}/plan`, { plan: 'Enterprise' });
  expect(res.status).toBe(403);
  expect((res.body as { message: string }).message).toBe(PLATFORM_REFUSAL);
  expect(await planOf(own.id)).toBe(before);
});

test('T-ADM-028 · Plan API: an unknown or malformed organisation', async () => {
  test.setTimeout(OWN_TENANT_TIMEOUT); // may be the first to provision the own tenant
  const own = await ownTenant();
  const operator = api(OPERATOR);
  for (const path of ['/platform/v1/tenants/abc/plan', `/platform/v1/tenants/${randomUUID()}/plan`]) {
    const res = await operator.put<{ code: string; message: string }>(path, { plan: 'Pilot' });
    expect(res.status, path).toBe(404);
    expect(res.body.message, path).toBe('no such organisation');
  }
  expectStatus(await operator.put(`/platform/v1/tenants/${own.id}/plan`, { plan: 'Pilot' }), 200, 'set Pilot first');
  expect(await planOf(own.id)).toBe('Pilot');
  const cleared = await operator.put(`/platform/v1/tenants/${own.id}/plan`, { plan: null });
  expect(cleared.status).toBe(200);
  expect(cleared.body).toEqual({ ok: true });
  expect(await planOf(own.id)).toBeNull();
});

test('T-ADM-055 · Export API: unknown organisation, malformed ids, another tenant\'s export id', async ({ tenant }) => {
  // Plan deviation: the "other tenant" is the demo tenant Bhitarang (a read-only GET), not `rg-adm-plan`.
  const operator = api(OPERATOR);
  const mine = await requestExport(tenant.id);
  const bhitarang = await tenantBySlug(BHITARANG.slug);
  const responses = [
    ['POST abc', await operator.post<{ message: string }>('/platform/v1/tenants/abc/exports')],
    ['POST random uuid', await operator.post<{ message: string }>(`/platform/v1/tenants/${randomUUID()}/exports`)],
    ['GET another tenant\'s export', await operator.get<{ message: string }>(`/platform/v1/tenants/${bhitarang?.id ?? ''}/exports/${mine.export.id}`)],
  ] as const;
  for (const [what, res] of responses) {
    expect(res.status, what).toBe(404);
    expect(res.body.message, what).toBe('no such organisation or export');
  }
  expect(Number(await db.value(`SELECT count(*)::int FROM jobs.tenant_exports WHERE id = $1 AND tenant_id = $2`, [mine.export.id, tenant.id]))).toBe(1);
});

test('T-ADM-056 · Role-model reseed: idempotent, not found, malformed', async () => {
  test.setTimeout(OWN_TENANT_TIMEOUT); // may be the first to provision the own tenant
  // Plan deviation: the file's own tenant stands in for `rg-adm-plan`.
  const own = await ownTenant();
  const operator = api(OPERATOR);
  const first = await operator.post<{ tenantId: string; roles: number; chains: number }>(`/platform/v1/tenants/${own.id}/role-model`);
  const second = await operator.post<{ tenantId: string; roles: number; chains: number }>(`/platform/v1/tenants/${own.id}/role-model`);
  expect([first.status, second.status]).toEqual([200, 200]);
  const chains = Number(await db.value(`SELECT count(*)::int FROM workflow.approval_chains WHERE tenant_id = $1 AND is_active`, [own.id]));
  expect(first.body).toEqual({ tenantId: own.id, roles: 10, chains });
  expect(second.body).toEqual(first.body);
  const catalog = await db.one(`SELECT count(*)::int AS n, count(DISTINCT role_key)::int AS keys FROM identity.role_catalog WHERE tenant_id = $1`, [own.id]);
  expect(catalog).toEqual({ n: 10, keys: 10 });

  const missing = await operator.post<{ message: string }>(`/platform/v1/tenants/${randomUUID()}/role-model`);
  expect(missing.status).toBe(404);
  expect(missing.body.message).toBe('no such organisation');

  const malformed = await operator.post<{ code: string; message: string }>('/platform/v1/tenants/abc/role-model');
  // VALIDATION_FAILED is 400 (`packages/contracts/src/errors.ts:122`); the route's
  // `as 422` is a type cast only. The plan row was corrected to 400.
  expect(malformed.status).toBe(400);
  expect(malformed.body.code).toBe('VALIDATION_FAILED');
  expect(malformed.body.message).toBe('tenantId must be a uuid');
});

test('T-ADM-061 · Platform whoami', async () => {
  const res = await api(OPERATOR).get('/platform/v1/whoami');
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ principalId: await operatorPrincipalId(), kind: 'platform', address: OPERATOR });
});
