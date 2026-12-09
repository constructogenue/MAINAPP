import { createHash, randomBytes } from 'node:crypto';
import { PLATFORM_OPERATOR } from '../../../scripts/demo-principals.mjs';
import { expectStatus, type ApiResponse } from '../support/api';
import { db, sqlFixture } from '../support/db';
import { ORIGIN, RUN } from '../support/env';
import { csvRecords } from '../support/files';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { PROVISION_WAIT_MS } from '../support/tenants';
import { expectLanded, signInVia } from '../auth/_helpers';
import { auditIds, auditSince, expectAudited } from './_helpers-d-audit';
import { countWhere, dbNow, expect, makeAcknowledgedBill, principalId, sharedOwnTenant, test, type Dsec, type Obj } from './_helpers-d';

/**
 * T-SEC-473 … 477: the audit trail of the operator's actions and of signing in and exporting. Provisioning writes
 * `tenancy.provisioning_events` (the one trail the operator's path writes today); the other operator actions and the
 * web app's sign-in and CSV exports write none (RPT-E-3, RPT-C-27). An operator's export of a tenant is on that tenant's
 * trail since RPT-C-18.
 */

const OPERATOR = PLATFORM_OPERATOR.email;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The operator's principal id, as the console reports it. */
async function operatorId(d: Dsec): Promise<string> {
  const whoami = await d.call<{ principalId: string; kind: string }>(OPERATOR, 'GET', '/platform/v1/whoami');
  return expectStatus(whoami, 200, 'whoami as the operator').principalId;
}

test('T-SEC-473 · Audit: tenant provisioned (POST /platform/v1/tenants)', async ({ d }, testInfo) => {
  // up to ten attempts a minute per API process, shared with every worker and every run that provisions: wait it out
  testInfo.setTimeout(testInfo.timeout + PROVISION_WAIT_MS + 60_000);
  const principal = await operatorId(d);
  const slug = `rg-secd-${createHash('sha256').update(`${RUN}:${testInfo.workerIndex}:${randomBytes(4).toString('hex')}`).digest('hex').slice(0, 10)}`;
  const adminEmail = `admin.${slug}@regress.example`;
  const body = { slug, legalName: `Audit trail Interiors Private Limited · ${RUN}`, appOrigin: ORIGIN.web, adminEmail, adminExternalId: adminEmail };
  const mark = await dbNow();
  let res: ApiResponse<{ tenantId: string } & Obj> | null = null;
  for (let attempt = 0; attempt < 40 && res === null; attempt += 1) {
    const tried = await d.call<{ tenantId: string } & Obj>(OPERATOR, 'POST', '/platform/v1/tenants', body);
    if (tried.status === 201) res = tried;
    else if (tried.status === 409 && /too many provisioning/i.test(tried.text)) await sleep(7_000);
    else throw new Error(`provisioning ${slug}: ${String(tried.status)} ${tried.text.slice(0, 300)}`);
  }
  if (res === null) throw new Error(`provisioning ${slug}: still throttled after 40 attempts`);
  const done = await dbNow();
  // Plan deviation: the plan says the row names "actor, action, entity and request id". `tenancy.provisioning_events`
  // has no request-id column (id, requested_by, slug, outcome, tenant_id, detail, occurred_at): the actor, the outcome
  // (the action), the slug and the tenant (the entity) are asserted exactly, and the request id has nowhere to be.
  const rows = await db.many(
    `SELECT requested_by::text AS requested_by, slug, outcome, tenant_id::text AS tenant_id, detail,
            to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at
       FROM tenancy.provisioning_events WHERE slug = $1`,
    [slug],
  );
  expect(rows.length, 'exactly one provisioning event for the slug').toBe(1);
  expect(rows[0]).toMatchObject({ requested_by: principal, slug, outcome: 'created', tenant_id: res.body.tenantId, detail: '' });
  expect(Date.parse(String(rows[0]?.['occurred_at']))).toBeGreaterThanOrEqual(Date.parse(mark));
  expect(Date.parse(String(rows[0]?.['occurred_at']))).toBeLessThanOrEqual(Date.parse(done));
  const columns = (await db.many(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'tenancy' AND table_name = 'provisioning_events' ORDER BY ordinal_position`)).map((r) => String(r['column_name']));
  expect(columns, 'the event table has no request-id column').toEqual(['id', 'requested_by', 'slug', 'outcome', 'tenant_id', 'detail', 'occurred_at']);
});

/** The operator's target: a tenant of this worker's own that the operator's routes may change. */
function platformTarget(testId: string, setTimeout: (ms: number) => void, timeout: number): Promise<Dsec> {
  return sharedOwnTenant('platform', testId, setTimeout, timeout, { registered: false });
}

// The fixed branch of 474-476 names the operator as the actor and as the person who acted on the customer's behalf
// (`impersonated_by`), with kind `system`: the operator is no principal of the customer's tenant, and the trail has to
// show the customer that someone from the platform acted. The plan names the intent ("operator access visible to the
// customer"), not the encoding.

test('T-SEC-474 · Audit: role model applied by operator (POST /platform/v1/tenants/:tenantId/role-model)', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await platformTarget(testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout);
  const operator = await operatorId(d);
  // A gap for the repair to fill: remove one seeded role (nobody holds `sales` in this tenant) and its grants. The
  // repair restores exactly the vocabulary it finds missing.
  await sqlFixture('no route removes a seeded role: a tenant missing part of its role model is what the repair exists for', d.tenant.id, `DELETE FROM identity.role_grants WHERE tenant_id = $1::uuid AND role_key = 'sales'`);
  await sqlFixture('no route removes a seeded role: a tenant missing part of its role model is what the repair exists for', d.tenant.id, `DELETE FROM identity.role_catalog WHERE tenant_id = $1::uuid AND role_key = 'sales'`);
  const roleCount = (): Promise<number> => db.value<number>('SELECT count(*)::int FROM identity.role_catalog WHERE tenant_id = $1', [d.tenant.id]);
  const rolesBefore = await roleCount();
  const chains = await db.value<number>('SELECT count(*)::int FROM workflow.approval_chains WHERE tenant_id = $1 AND is_active', [d.tenant.id]);
  expect(await db.value('SELECT count(*)::int FROM identity.role_catalog WHERE tenant_id = $1 AND role_key = $2', [d.tenant.id, 'sales']), 'the gap is planted').toBe(0);
  await expectAudited(d, {
    as: OPERATOR,
    tenantId: d.tenant.id,
    kind: 'system',
    actor: async () => operator,
    impersonatedBy: operator,
    method: 'POST',
    path: `/platform/v1/tenants/${d.tenant.id}/role-model`,
    status: [200],
    // the repair's own answer: the tenant, and how many roles and active chains it now holds
    check: (res) => expect(res.body, 'the repair answers with the tenant and its counts').toEqual({ tenantId: d.tenant.id, roles: rolesBefore + 1, chains }),
    effect: async () => String(await roleCount()),
    effectAfter: String(rolesBefore + 1),
    entityType: 'tenant',
    verb: 'role_model_applied',
    entityId: d.tenant.id,
    bugs: ['RPT-E-3', 'RPT-C-18'],
  });
});

test('T-SEC-475 · Audit: plan changed by operator (PUT /platform/v1/tenants/:tenantId/plan)', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await platformTarget(testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout);
  const operator = await operatorId(d);
  const plan = `growth-${RUN.slice(-8)}`;
  await expectAudited(d, {
    as: OPERATOR,
    tenantId: d.tenant.id,
    kind: 'system',
    actor: async () => operator,
    impersonatedBy: operator,
    method: 'PUT',
    path: `/platform/v1/tenants/${d.tenant.id}/plan`,
    body: { plan },
    status: [200],
    effect: async () => String((await db.maybe('SELECT plan FROM tenancy.tenant_directory WHERE tenant_id = $1', [d.tenant.id]))?.['plan'] ?? 'none'),
    effectAfter: plan,
    entityType: 'tenant',
    verb: 'plan_changed',
    entityId: d.tenant.id,
    after: [plan],
    bugs: ['RPT-E-3', 'RPT-C-18'],
  });
});

test('T-SEC-476 · Audit: tenant exported by operator (POST /platform/v1/tenants/:tenantId/exports)', { tag: ['@bug'] }, async ({ testId }, testInfo) => {
  const d = await platformTarget(testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout);
  const operator = await operatorId(d);
  await expectAudited(d, {
    as: OPERATOR,
    tenantId: d.tenant.id,
    kind: 'system',
    actor: async () => operator,
    impersonatedBy: operator,
    method: 'POST',
    path: `/platform/v1/tenants/${d.tenant.id}/exports`,
    body: {},
    status: [202],
    effect: () => countWhere('jobs.tenant_exports', 'tenant_id', d.tenant.id),
    effectAfter: '1',
    entityType: 'tenant_export',
    verb: 'requested',
    entityId: (res) => String((res.body['export'] as Obj)['id']),
    // this one is on the tenant's trail since RPT-C-18, whatever RPT-E-3 still leaves off it
    bugs: ['RPT-C-18'],
  });
});

test('T-SEC-477 · Audit: sign-in and CSV exports leave a trail', { tag: ['@bug'] }, async ({ d, browser }) => {
  // a payment, so that the export has a row to count
  const bill = await makeAcknowledgedBill(d);
  expectStatus(await d.call(d.cred('finance'), 'POST', `/api/v1/money/bills/${bill.id}/pay`, { paidOn: new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date()), reference: d.code('NEFT', 40) }), 201, 'pay the bill');
  const finance = d.cred('finance');
  const principal = await principalId(d, 'finance');
  const known = await auditIds(d.tenant.id);
  const context = await browser.newContext({ baseURL: ORIGIN.web, timezoneId: 'Asia/Kolkata', locale: 'en-IN' });
  try {
    const page = await context.newPage();
    await signInVia(page, ORIGIN.web, finance);
    await expectLanded(page);
    const csv = await page.request.get(`${ORIGIN.web}/export/payments`);
    expect(csv.status(), 'the payments export downloads').toBe(200);
    const rows = csvRecords(await csv.text()).records.length;
    expect(rows, 'the export holds the payments').toBeGreaterThan(0);
    await expectNotThrottled(page);
    const fresh = await auditSince(d.tenant.id, known);
    await bug(['RPT-E-3', 'RPT-C-27'], {
      symptom: async () => {
        expect(fresh, 'neither the sign-in nor the export left an audit row').toEqual([]);
      },
      fixed: async () => {
        expect(fresh.map((r) => [r.action, r.entity_type]), 'a sign-in row, then an export row').toEqual([
          ['principal.signed_in', 'principal'],
          ['export.downloaded', 'export'],
        ]);
        expect(fresh[0]).toMatchObject({ actor_id: principal, actor_kind: 'staff', entity_id: principal });
        expect(fresh[1]).toMatchObject({ actor_id: principal, actor_kind: 'staff', entity_id: 'payments' });
        expect(JSON.stringify(fresh[1]?.after), 'the export row names the list and its row count').toContain(String(rows));
        expect(JSON.stringify(fresh[1]?.after)).toContain('payments');
      },
    });
  } finally {
    await context.close();
  }
});

