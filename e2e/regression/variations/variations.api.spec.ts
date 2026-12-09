import { test, expect } from '../support/fixtures';
import { api, expectStatus } from '../support/api';
import { db, companyVersion } from '../support/db';
import { RUN } from '../support/env';
import { bug } from '../support/known-bugs';
import { gstin, idemKey, pan, todayIST } from '../support/ids';
import type { Tenant } from '../support/tenants';
import {
  PROVISION,
  SIGNATORY,
  VO1,
  VO2,
  clientLogin,
  coCount,
  coPath,
  coRow,
  decideCO,
  expectApiNotThrottled,
  makeProject,
  ownTenantOnce,
  principalId,
  raiseCO,
  userOf,
  vendorLogin,
  waitingCO,
} from './_helpers';

/** T-CO at the API and the database: no browser. */

interface Refusal {
  readonly code: string;
  readonly message: string;
  readonly details?: Array<{ path: string; reason: string }>;
}

test('T-CO-004 · Portal credentials cannot reach the staff variations API', async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  await raiseCO(api(userOf(tenant, 'admin')), p1.id, VO1);
  const vendor = await vendorLogin(tenant, testId);
  const client = await clientLogin(tenant, p1.id, testId);
  for (const [who, email] of [['vendor', vendor.email], ['client', client.email]] as const) {
    const res = await api(email).get<Refusal & { items?: unknown }>(coPath(p1.id));
    expect(res.status, who).toBe(403);
    expect(res.body.code, who).toBe('FORBIDDEN');
    expect(res.body.items, `${who}: no data`).toBeUndefined();
    expect(res.text, `${who}: no variation in the body`).not.toContain(VO1.title);
  }
});

test('T-CO-028 · E4 Send: a zero-role login', { tag: ['@bug'] }, async ({ tenant, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await raiseCO(apiAs('admin'), p1.id, VO1);
  const res = await apiAs('zero').post<{ state?: string }>(`${coPath(p1.id)}/${vo1.id}/submit`, { expectedVersion: 1 });
  const row = await coRow(vo1.id);
  await expectApiNotThrottled();
  await bug('N-01', {
    symptom: async () => {
      expect(res.status).toBe(200);
      expect(res.body.state).toBe('pending_client');
      expect(row['state']).toBe('pending_client');
    },
    fixed: async () => {
      expect(res.status).toBe(403);
      expect(row['state']).toBe('draft');
    },
  });
});

test('T-CO-037 · E2 Record the decision: the API takes only the two exact decisions', async ({ tenant, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const vo1 = await waitingCO(apiAs('admin'), p1.id, VO1);
  const url = `${coPath(p1.id)}/${vo1.id}/decide`;
  const bodies = [
    [{ decision: 'Approve', signedBy: SIGNATORY, expectedVersion: 2 }, 'decision'],
    [{ decision: 'approved', signedBy: SIGNATORY, expectedVersion: 2 }, 'decision'],
    [{ decision: 'approve', expectedVersion: 2 }, 'signedBy'],
  ] as const;
  for (const [body, path] of bodies) {
    // as the director, who may record a decision (RPT-C-28): the body, not the grant, is what is refused
    const res = await apiAs('director').post<Refusal>(url, body);
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect(res.body.code).toBe('VALIDATION_FAILED');
    expect(res.body.details?.map((d) => d.path)).toEqual([path]);
  }
  // CO-03 closed: nothing was approved by default
  const row = await coRow(vo1.id);
  expect(row['state']).toBe('pending_client');
  expect(row['version']).toBe(2);
});

test('T-CO-040 · A recorded approval is not attributable to the person who typed it', { tag: ['@bug'] }, async ({ tenant, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  // recorded by a director: the power to record a client's decision is `record_client_decision` (RPT-C-28)
  const vo1 = await decideCO(apiAs('director'), await waitingCO(apiAs('admin'), p1.id, VO1), 'approve', apiAs('site'));
  const recorder = await principalId(tenant, userOf(tenant, 'director'));
  const row = await coRow(vo1.id);
  const columns = (
    await db.many(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'projects' AND table_name = 'change_orders' ORDER BY ordinal_position`,
    )
  ).map((r) => String(r['column_name']));
  const audit = await db.many(`SELECT actor_id::text AS actor_id, action FROM workflow.audit_events WHERE tenant_id = $1 AND entity_id::text = $2`, [
    tenant.id,
    vo1.id,
  ]);
  await expectApiNotThrottled();
  await bug('RPT-C-28', {
    symptom: async () => {
      // decided_by is the typed text, and nothing records who typed it
      expect(row['decided_by']).toBe(SIGNATORY);
      expect(columns).toEqual([
        'tenant_id', 'id', 'project_id', 'number', 'title', 'description', 'cost_impact', 'state',
        'decided_by', 'decided_at', 'created_by', 'created_at', 'updated_at', 'version', 'submitted_at',
      ]);
      expect(audit).toEqual([]);
    },
    fixed: async () => {
      // the recorder on the row and on the trail, the signatory as typed beside it; the variation's raising and sending are
      // on its trail too since RPT-E-3, and this row is the decision's
      expect(row['decided_by']).toBe(recorder);
      expect(row['signed_by']).toBe(SIGNATORY);
      expect(audit.filter((a) => a['action'] === 'change_order.decided')).toEqual([{ actor_id: recorder, action: 'change_order.decided' }]);
      expect(audit.map((a) => a['action'])).toContain('change_order.raised');
    },
  });
});

test('T-CO-044 · A second decision on a decided variation is refused', async ({ tenant, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId);
  // a director records both (`record_client_decision`, RPT-C-28), so the second meets the state rule, not the grant
  const vo1 = await decideCO(apiAs('director'), await waitingCO(apiAs('admin'), p1.id, VO1), 'approve', apiAs('site'));
  expect(vo1.version).toBe(3);
  const res = await apiAs('director').post<Refusal>(`${coPath(p1.id)}/${vo1.id}/decide`, { decision: 'reject', signedBy: 'X', expectedVersion: 3 });
  expect(res.status).toBe(409);
  expect(res.body.code).toBe('CONFLICT');
  expect(res.body.message).toBe('a change order in client_approved cannot be client_rejected');
  const row = await coRow(vo1.id);
  expect(row['state']).toBe('client_approved');
  expect(row['version']).toBe(3);
  // the typed signatory is `signed_by`; `decided_by` is the director who recorded it (RPT-C-28)
  expect(row['signed_by']).toBe(SIGNATORY);
  expect(row['decided_by']).toBe(await principalId(tenant, userOf(tenant, 'director')));
});

test('T-CO-049 · Staff send and decide ignore the project in the path', { tag: ['@bug'] }, async ({ tenant, apiAs, testId }) => {
  const admin = apiAs('admin');
  const p1 = await makeProject(tenant, testId, { suffix: '1' });
  const p2 = await makeProject(tenant, testId, { suffix: '2' });
  const vo1 = await waitingCO(admin, p1.id, VO1);
  const vo2 = await raiseCO(admin, p1.id, VO2);

  // as the director (RPT-C-28), so the path's project, not the grant, is what is under test
  const decided = await apiAs('director').post(`${coPath(p2.id)}/${vo1.id}/decide`, { decision: 'approve', signedBy: 'X', expectedVersion: 2 });
  const submitted = await admin.post(`${coPath(p2.id)}/${vo2.id}/submit`, { expectedVersion: 1 });
  const row1 = await coRow(vo1.id);
  const row2 = await coRow(vo2.id);
  const seen = {
    decide: decided.status,
    submit: submitted.status,
    vo1: [row1['state'], row1['version']],
    vo2: [row2['state'], row2['version']],
  };
  await expectApiNotThrottled();
  await bug('CF-RG-29', {
    // the routes act on the change-order id alone: P1's variations move through P2's URL
    symptom: async () => {
      expect(seen).toEqual({ decide: 200, submit: 200, vo1: ['client_approved', 3], vo2: ['pending_client', 2] });
    },
    fixed: async () => {
      expect(seen).toEqual({ decide: 404, submit: 404, vo1: ['pending_client', 2], vo2: ['draft', 1] });
    },
  });
});

test.describe('a second tenant', () => {
  // T2 is a tenant of this spec's own: the decide POST is aimed at it, and a seeded
  // demo tenant must never be a write target, even one that should be refused
  const own = ownTenantOnce('t2', ['admin']);
  let t2: Tenant;
  test.beforeAll(async () => {
    test.setTimeout(PROVISION);
    t2 = await own();
  });

  test('T-CO-050 · Variations cannot be read or decided across tenants', async ({ tenant, apiAs, testId }) => {
    const t2admin = api(userOf(t2, 'admin'));
    const t2project = await makeProject(t2, testId);
    const wt2 = await waitingCO(t2admin, t2project.id, VO1);
    const own1 = await makeProject(tenant, testId);
    const admin1 = apiAs('admin');

    const read = await admin1.get(coPath(t2project.id));
    expect(read.status).toBe(404);
    expect(read.text).not.toContain(VO1.title);
    // as tenant 1's director, who may record a decision (RPT-C-28): the tenant, not the grant, is what is refused
    const director1 = apiAs('director');
    const decide = await director1.post(`${coPath(t2project.id)}/${wt2.id}/decide`, { decision: 'approve', signedBy: 'X', expectedVersion: 2 });
    expect(decide.status).toBe(404);
    // and through a project of tenant 1's own
    const through = await director1.post(`${coPath(own1.id)}/${wt2.id}/decide`, { decision: 'approve', signedBy: 'X', expectedVersion: 2 });
    expect(through.status).toBe(404);

    const row = await coRow(wt2.id);
    expect([row['state'], row['version'], row['decided_by']]).toEqual(['pending_client', 2, null]);
  });
});

test('T-CO-051 · Creating with a body project that differs from the path is refused', async ({ tenant, apiAs, testId }) => {
  const p1 = await makeProject(tenant, testId, { suffix: '1' });
  const p2 = await makeProject(tenant, testId, { suffix: '2' });
  const res = await apiAs('admin').post<Refusal>(coPath(p1.id), { projectId: p2.id, ...VO1 });
  expect(res.status).toBe(400);
  expect(res.body.code).toBe('VALIDATION_FAILED');
  expect(res.body.details).toEqual([{ path: 'projectId', reason: 'must match the project in the path' }]);
  expect(await coCount(p1.id)).toBe(0);
  expect(await coCount(p2.id)).toBe(0);
});

interface RollupItem {
  readonly id: string;
  readonly contractValue: string | null;
  readonly health: string;
}

test('T-CO-055 · The rollup ignores approved variations and real cash flows', { tag: ['@bug'] }, async ({ tenant, apiAs, testId }) => {
  const admin = apiAs('admin');
  const finance = apiAs('finance');
  const p1 = await makeProject(tenant, testId);
  const rollupOf = async (): Promise<RollupItem> => {
    const body = expectStatus(await admin.get<{ items: RollupItem[] }>(`/api/v1/rollups/projects?ids=${p1.id}`), 200, 'rollup');
    expect(body.items).toHaveLength(1);
    return body.items[0] as RollupItem;
  };

  const before = await rollupOf();
  expect(before.contractValue).toBe('1200000000');
  // recorded by the director (RPT-C-28)
  await decideCO(apiAs('director'), await waitingCO(admin, p1.id, VO1), 'approve', apiAs('site'));
  const approved = await rollupOf();

  // a tax invoice needs the organisation's GSTIN and the provisional rates (as the seed does)
  const seed = `${tenant.slug}:company`;
  expectStatus(await admin.put('/api/v1/settings/company', { expectedVersion: await companyVersion(tenant.id), gstin: gstin(seed, '29'), pan: pan(seed) }), 200, 'company GSTIN');
  expectStatus(await admin.post('/api/v1/settings/tax/statutory-values'), [200, 201], 'load the provisional statutory values');
  const today = todayIST();
  const invoice = expectStatus(
    await finance.post<{ id: string; total: string }>(
      '/api/v1/money/client-invoices',
      {
        projectId: p1.id,
        invoiceDate: today,
        expectedOn: today,
        certifiedOn: null,
        description: `RA bill 1 · ${testId} · ${RUN}`,
        taxableAmount: '100000000',
        placeOfSupply: '29',
        clientGstin: gstin(`${testId}:${RUN}:client`, '29'),
      },
      { idempotencyKey: idemKey(testId, 1) },
    ),
    201,
    'raise a client invoice',
  );
  const healthBeforeReceipt = (await rollupOf()).health;
  expectStatus(
    await finance.post(`/api/v1/money/client-invoices/${invoice.id}/receipts`, { receivedOn: today, amount: '100000000', reference: `RTGS ${testId}` }, { idempotencyKey: idemKey(testId, 2) }),
    201,
    'record a ₹10,00,000 receipt',
  );
  const afterReceipt = await rollupOf();

  await expectApiNotThrottled();
  // The contract value half of this row closed with RPT-F-9: the rollup reads `contract-value.ts`. What stays with RPT-A-9
  // is the cash, so these two no longer wait on its ID.
  expect(approved.contractValue).toBe('1247200000');
  expect(afterReceipt.contractValue).toBe('1247200000');
  await bug('RPT-A-9', {
    symptom: async () => {
      // inflow, outflow and TDS are fed as zero: the receipt moves nothing
      expect(afterReceipt.health).toBe(healthBeforeReceipt);
      expect(afterReceipt.health).toBe('on-track');
    },
    // The health band is committed spend against the contract (`project-financials.ts`
    // projectHealth), so no inflow can move it: the fixed branch asserts the contract
    // value only, as the plan's row says.
    fixed: async () => {
      expect(approved.contractValue).toBe('1247200000');
      expect(afterReceipt.contractValue).toBe('1247200000');
    },
  });
});

test('T-CO-053 · The portal decide route does not check that the variation belongs to the project in its path', { tag: ['@bug'] }, async ({ tenant, apiAs, testId }) => {
  const admin = apiAs('admin');
  const p1 = await makeProject(tenant, testId, { suffix: '1' });
  const p2 = await makeProject(tenant, testId, { suffix: '2' });
  await raiseCO(admin, p1.id, VO1);
  const vp2 = await waitingCO(admin, p2.id, VO2);
  // the client login is entitled to P1 only
  const client = await clientLogin(tenant, p1.id, testId);
  const res = await api(client.email).post<Refusal>(`/api/v1/portal/client/projects/${p1.id}/variations/${vp2.id}/decide`, {
    decision: 'approve',
    signedBy: 'Rajesh Iyer',
    expectedVersion: 2,
  });
  const row = await coRow(vp2.id);
  await expectApiNotThrottled();
  await bug(['CF-PTL-07', 'RPT-C-5'], {
    // latent behind RPT-F-8: the decision is made, then rolled back by the BigInt 500
    symptom: async () => {
      expect(res.status).toBe(500);
      expect([row['state'], row['version']]).toEqual(['pending_client', 2]);
    },
    fixed: async () => {
      expect(res.status).toBe(404);
      expect([row['state'], row['version']]).toEqual(['pending_client', 2]);
    },
  });
});
