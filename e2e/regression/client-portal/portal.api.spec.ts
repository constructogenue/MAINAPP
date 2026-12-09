import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { PROVISION_WAIT_MS } from '../support/tenants';
import { expectOwnBucket } from '../security/_helpers-b';
import {
  CO02,
  CO03,
  CP,
  asClient,
  clientLogin,
  coRow,
  decidePath,
  expectApiNotThrottled,
  makeProject,
  ownTenantOnce,
  principalId,
  raiseCO,
  setProjectState,
  staff,
  staffDecide,
  testAddress,
  waitingCO,
  type PortalProject,
  type PortalVariation,
} from './_helpers';
import { expectStatus } from '../support/api';

/**
 * T-CP-011, 024, 026 to 031, 035, 040, 050, 051: the client portal's API, called as a client login.
 *
 * Every call carries the running test's own browser address and the server key (`asApi`), so a refusal-heavy test files its
 * failures in a rate-limit bucket nobody shares; T-CP-035 proves the bucket is charged.
 */

const x = ownTenantOnce('x', ['admin']);
/** The status and the WHOLE body but its request id (which reads "unknown" while CF-RG-48 is open and is a fresh id after). */
const SHAPE = (res: { status: number; body: unknown }): Record<string, unknown> => {
  const body: Record<string, unknown> = { ...(res.body as Record<string, unknown>) };
  delete body['requestId'];
  return { status: res.status, ...body };
};
const NOT_FOUND = { status: 404, code: 'NOT_FOUND', message: 'Not here.' };
/** What an unmapped exception answers (`app.onError`): the generic sentence the portal draws as its notice. */
const INTERNAL = { status: 500, code: 'INTERNAL', message: 'Something went wrong on our side.' };
const approve = (version: number, signedBy = 'Rukmini Menon') => ({ decision: 'approve', signedBy, expectedVersion: version });
const VRIKSHA = 'Vriksha Foods Private Limited';
const VRK_CO = { number: 'CO-01', title: 'Vriksha additional cabling', costImpact: '12500000' } as const;

test('T-CP-011 · A draft variation never reaches the client\'s API', async ({ tenant, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const admin = staff(tenant, 'admin');
  const draft = await raiseCO(admin, pa.id, CO02);
  const sent = await waitingCO(admin, pa.id, CO03);
  expect([(await coRow(tenant.id, draft.id)).state, (await coRow(tenant.id, sent.id)).state]).toEqual(['draft', 'pending_client']);
  const res = await asClient(ca.email).get<{ items: PortalVariation[] }>(`${CP}/projects/${pa.id}/variations`);
  await expectApiNotThrottled();
  expect(res.status).toBe(200);
  expect(res.body.items.map((i) => i.id)).toEqual([sent.id]);
  expect(res.body.items.map((i) => i.state)).toEqual(['pending_client']);
  for (const item of res.body.items) {
    for (const key of Object.keys(item)) expect(key, `variation key ${key}`).not.toMatch(/cost_rate|margin|committed/i);
  }
});

test('T-CP-024 · A client sees only their linked projects, with no cost or margin', async ({ tenant, testId }) => {
  const pa = await makeProject(tenant, testId);
  const pb = await makeProject(tenant, testId, { suffix: 'b', clientName: VRIKSHA });
  const pc = await makeProject(tenant, testId, { suffix: 'c' });
  const ca = await clientLogin(tenant, [pa], testId);
  const res = await asClient(ca.email).get<{ items: PortalProject[] }>(`${CP}/projects`);
  await expectApiNotThrottled();
  expect(res.status).toBe(200);
  expect(res.body.items.map((i) => i.id)).toEqual([pa.id]);
  expect(res.body.items.map((i) => i.id)).not.toContain(pb.id);
  expect(res.body.items.map((i) => i.id)).not.toContain(pc.id);
  expect(Object.keys(res.body.items[0] ?? {}).sort()).toEqual(
    ['clientName', 'code', 'contractValue', 'drawingsIssued', 'id', 'lastReportOn', 'measurementsRecorded', 'name', 'reportedDays', 'state'],
  );
  for (const key of Object.keys(res.body.items[0] ?? {})) expect(key, `project key ${key}`).not.toMatch(/cost|margin|committed|boq/i);
});

test('T-CP-026 · Another project\'s reads are not found, with no existence oracle', async ({ tenant, testId }) => {
  const pa = await makeProject(tenant, testId);
  const pb = await makeProject(tenant, testId, { suffix: 'b', clientName: VRIKSHA });
  const ca = await clientLogin(tenant, [pa], testId);
  const client = asClient(ca.email);
  const answers: Array<[string, Record<string, unknown>]> = [];
  for (const id of [pb.id, '6f1c2b0e-1d6a-4a52-9a58-6b0f6d3a9c11', 'abc']) {
    for (const tab of ['variations', 'billing']) {
      const res = await client.get(`${CP}/projects/${id}/${tab}`);
      answers.push([`${id === pb.id ? 'PB' : id}/${tab}`, SHAPE(res)]);
    }
  }
  await expectApiNotThrottled();
  expect(answers).toHaveLength(6);
  for (const [what, shape] of answers) expect(shape, what).toEqual(NOT_FOUND);
});

test('T-CP-027 · E4: deciding on another project\'s URL is refused', async ({ tenant, testId }) => {
  const pa = await makeProject(tenant, testId);
  const pb = await makeProject(tenant, testId, { suffix: 'b', clientName: VRIKSHA });
  const ca = await clientLogin(tenant, [pa], testId);
  const co = await waitingCO(staff(tenant, 'admin'), pb.id, VRK_CO);
  const before = await coRow(tenant.id, co.id);
  expect([before.state, before.version]).toEqual(['pending_client', 2]);
  const res = await asClient(ca.email).post(decidePath(pb.id, co.id), approve(before.version));
  await expectApiNotThrottled();
  expect(SHAPE(res)).toEqual(NOT_FOUND);
  const after = await coRow(tenant.id, co.id);
  expect([after.state, after.version, after.decidedBy]).toEqual(['pending_client', 2, null]);
});

test('T-CP-028 · Project A\'s URL with project B\'s variation id (correct version)', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const pa = await makeProject(tenant, testId);
  const pb = await makeProject(tenant, testId, { suffix: 'b', clientName: VRIKSHA });
  const ca = await clientLogin(tenant, [pa], testId);
  const co = await waitingCO(staff(tenant, 'admin'), pb.id, VRK_CO);
  const v = (await coRow(tenant.id, co.id)).version;
  const res = await asClient(ca.email).post(decidePath(pa.id, co.id), approve(v));
  const after = await coRow(tenant.id, co.id);
  await expectApiNotThrottled();
  // CF-PTL-07 closed on 2026-10-21 (CF-RG-29): the change order is read WHERE id AND project_id, so B's variation is not
  // found whatever CF-PTL-01 does. Only the fixed assertions remain; the plan row's symptom is gone with the ID.
  expect(SHAPE(res)).toEqual(NOT_FOUND);
  expect([after.state, after.version, after.decidedBy]).toEqual(['pending_client', v, null]);
});

test('T-CP-029 · Another project\'s variation, wrong version: the answer reveals that it exists', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const pa = await makeProject(tenant, testId);
  const pb = await makeProject(tenant, testId, { suffix: 'b', clientName: VRIKSHA });
  const ca = await clientLogin(tenant, [pa], testId);
  const co = await waitingCO(staff(tenant, 'admin'), pb.id, VRK_CO);
  expect((await coRow(tenant.id, co.id)).version).toBe(2);
  const client = asClient(ca.email);
  const wrong = await client.post(decidePath(pa.id, co.id), approve(1));
  const random = await client.post(decidePath(pa.id, '6f1c2b0e-1d6a-4a52-9a58-6b0f6d3a9c12'), approve(1));
  await expectApiNotThrottled();
  // CF-PTL-07 closed on 2026-10-21 (CF-RG-29): a foreign variation and a random id answer identically, wrong version or not.
  expect(SHAPE(wrong)).toEqual(NOT_FOUND);
  expect(SHAPE(random)).toEqual(NOT_FOUND);
  expect((await coRow(tenant.id, co.id)).version).toBe(2);
});

test('T-CP-030 · A closed project\'s variation can be decided by the client', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const admin = staff(tenant, 'admin');
  const co = await waitingCO(admin, pa.id, { number: 'CO-08', title: 'Late additional scope', costImpact: '4720000' });
  const v = (await coRow(tenant.id, co.id)).version;
  await setProjectState(tenant, pa, 'closed');
  const res = await asClient(ca.email).post(decidePath(pa.id, co.id), approve(v));
  const after = await coRow(tenant.id, co.id);
  await expectApiNotThrottled();
  // Plan deviation: the plan hangs this row on CF-PTL-07, now fixed. That fix scoped the lookup to the project but did not
  // add the closed-project check (`decideChangeOrder` in services/projects/src/application/change-orders.ts never calls
  // `assertProjectOpen`, which `submitChangeOrder` does): that is CF-RG-75. While it is open the inner CF-PTL-01 decides.
  await bug('CF-RG-75', {
    symptom: async () => {
      await bug('CF-PTL-01', {
        symptom: async () => {
          expect(SHAPE(res)).toEqual(INTERNAL);
          expect([after.state, after.version]).toEqual(['pending_client', v]);
        },
        // Unobserved while CF-PTL-01 is open: with the serialisation fixed, the decision on the closed project is recorded.
        fixed: async () => {
          expect(res.status).toBe(200);
          expect(after.state).toBe('client_approved');
        },
      });
    },
    fixed: async () => {
      expect((res.body as { message?: string }).message).toBe('This project is closed, so this variation can no longer be decided.');
      // the status and code are what the fix gives; the wording names no project code, as a client is shown none. CF-RG-75's entry names no sentence, so the wording waits for the fix (rule 24)
      expect([res.status, (res.body as { code?: string }).code]).toEqual([409, 'CONFLICT']);
      expect([after.state, after.version, after.decidedBy]).toEqual(['pending_client', v, null]);
    },
  });
});

// What this proves: another tenant's change-order id is simply not reachable from a client login, and nothing is written there.
// Since CF-RG-29 the lookup is `WHERE id AND project_id`, so the project predicate answers 404 on its own; row-level security
// would too. The row proves the answer and the unchanged foreign row, not which layer gave it (T-SEC owns the RLS proof).
// The timeout is extended by the provisioning ceiling's worst case (`PROVISION_WAIT_MS`, ten tenants a minute), the cause
// named in `support/tenants.ts`, because the own tenant is provisioned on first use in a worker.
test('T-CP-031 · Cross-tenant: a change-order id from another tenant', async ({ tenant, testId }, testInfo) => {
  testInfo.setTimeout(testInfo.timeout + PROVISION_WAIT_MS);
  const other = await x();
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const px = await makeProject(other, testId, { suffix: 'x' });
  const cox = await waitingCO(staff(other, 'admin'), px.id, { number: 'CO-X-01', title: 'Other tenant variation', costImpact: '12500000' });
  const before = await coRow(other.id, cox.id);
  expect([before.state, before.version]).toEqual(['pending_client', 2]);
  const res = await asClient(ca.email).post(decidePath(pa.id, cox.id), approve(before.version));
  await expectApiNotThrottled();
  expect(SHAPE(res)).toEqual(NOT_FOUND);
  const after = await coRow(other.id, cox.id);
  expect([after.state, after.version, after.decidedBy]).toEqual(['pending_client', 2, null]);
});

test('T-CP-035 · The resolved principal kind is `client`', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  // the per-test address is charged: one refused unknown bearer adds one hit to this test's own bucket
  await expectOwnBucket(testAddress());
  const res = await asClient(ca.email).get<{ principalId: string; principalKind: string }>(`${CP}/whoami`);
  await expectApiNotThrottled();
  expect(res.status).toBe(200);
  expect(res.body.principalKind).toBe('client');
  expect(res.body.principalId).toBe(await principalId(tenant, ca.email));
});

test('T-CP-040 · The decide API serialises the decided variation', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const co = await waitingCO(staff(tenant, 'admin'), pa.id, { number: 'CO-10', title: 'Additional scope, MEP', costImpact: '4720000' });
  const v = (await coRow(tenant.id, co.id)).version;
  const res = await asClient(ca.email).post<Record<string, unknown>>(decidePath(pa.id, co.id), approve(v));
  const after = await coRow(tenant.id, co.id);
  await expectApiNotThrottled();
  await bug('CF-PTL-01', {
    symptom: async () => {
      expect(SHAPE(res)).toEqual(INTERNAL);
      expect([after.state, after.version, after.decidedBy, after.decidedAt]).toEqual(['pending_client', v, null, null]);
    },
    fixed: async () => {
      expect(res.status).toBe(200);
      // the contract's changeOrder shape: costImpact a string wire, never a JSON number
      expect(Object.keys(res.body).sort()).toEqual(['costImpact', 'decidedAt', 'decidedBy', 'description', 'id', 'number', 'projectId', 'signedBy', 'state', 'submittedAt', 'title', 'version']);
      expect(typeof res.body['costImpact']).toBe('string');
      expect(res.body['costImpact']).toBe('4720000');
      // the signatory as typed is `signedBy` (RPT-C-28)
      expect([res.body['state'], res.body['signedBy'], res.body['version'], res.body['id'], res.body['projectId']]).toEqual(['client_approved', 'Rukmini Menon', v + 1, co.id, pa.id]);
      expect(after.state).toBe('client_approved');
      expect([after.signedBy, after.version]).toEqual(['Rukmini Menon', v + 1]);
      expect(after.decidedAt).not.toBeNull();
    },
  });
});

test('T-CP-050 · Deciding a variation that is already decided is refused cleanly', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const admin = staff(tenant, 'admin');
  // recording a client's decision needs `record_client_decision`, a director's (RPT-C-28)
  const decided = await staffDecide(staff(tenant, 'director'), await waitingCO(admin, pa.id, { number: 'CO-01', title: 'Omission, client removed the terrace pergola', costImpact: '-1850000' }), 'approve', 'By email, 28/09/2026', staff(tenant, 'site'));
  const v = (await coRow(tenant.id, decided.id)).version;
  expect(v).toBe(3);
  const res = await asClient(ca.email).post(decidePath(pa.id, decided.id), { decision: 'reject', signedBy: 'Rukmini Menon', expectedVersion: v });
  const after = await coRow(tenant.id, decided.id);
  await expectApiNotThrottled();
  // the signatory as typed is `signedBy`; the director recorded it (RPT-C-28)
  expect([after.state, after.version, after.signedBy]).toEqual(['client_approved', v, 'By email, 28/09/2026']);
  // N2 (plan): `decide()` throws ChangeOrderError, which the portal's onError does not map (`services/host/src/api/portal.ts:567-577`)
  await bug('CF-RG-76', {
    symptom: async () => {
      expect(SHAPE(res)).toEqual(INTERNAL);
    },
    fixed: async () => {
      expect(SHAPE(res)).toEqual({ status: 409, code: 'CONFLICT', message: 'a change order in client_approved cannot be client_rejected' });
    },
  });
});

test('T-CP-051 · A draft variation cannot be decided by the client', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const pa = await makeProject(tenant, testId);
  const ca = await clientLogin(tenant, [pa], testId);
  const draft = await raiseCO(staff(tenant, 'admin'), pa.id, CO02);
  const res = await asClient(ca.email).post(decidePath(pa.id, draft.id), approve(draft.version));
  const after = await coRow(tenant.id, draft.id);
  await expectApiNotThrottled();
  expect([after.state, after.version, after.decidedBy]).toEqual(['draft', draft.version, null]);
  await bug('CF-RG-76', {
    symptom: async () => {
      expect(SHAPE(res)).toEqual(INTERNAL);
    },
    // Decided by the lead: a draft is never shown to a client (`clientVariations` filters state <> 'draft'), so deciding one is 404.
    fixed: async () => {
      expect(SHAPE(res)).toEqual(NOT_FOUND);
      // nor one with the firm's own review: the client has not been sent it (J-12)
      const admin = staff(tenant, 'admin');
      const inReview = await raiseCO(admin, pa.id, { number: 'CO-15', title: 'Still with the review', costImpact: '100000' });
      const sent = expectStatus(await admin.post<{ state: string; version: number }>(`/api/v1/projects/${pa.id}/change-orders/${inReview.id}/submit`, { expectedVersion: inReview.version }), 200, 'send it for review');
      expect(sent.state).toBe('pending_review');
      expect(SHAPE(await asClient(ca.email).post(decidePath(pa.id, inReview.id), approve(sent.version)))).toEqual(NOT_FOUND);
      expect((await coRow(tenant.id, inReview.id)).state).toBe('pending_review');
      // and withdrawn before it ever reached them, it never was theirs: not on their list, and not theirs to decide
      expectStatus(await admin.post(`/api/v1/projects/${pa.id}/change-orders/${inReview.id}/withdraw`, { expectedVersion: sent.version }), 200, 'withdraw it');
      expect(SHAPE(await asClient(ca.email).post(decidePath(pa.id, inReview.id), approve(sent.version + 1)))).toEqual(NOT_FOUND);
      const listed = expectStatus(await asClient(ca.email).get<{ items: Array<{ id: string }> }>(`/api/v1/portal/client/projects/${pa.id}/variations`), 200, "the client's list");
      expect(listed.items.map((i) => i.id)).not.toContain(inReview.id);
    },
  });
});
