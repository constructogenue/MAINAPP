import { test, expect } from '../support/fixtures';
import { briefRead, db } from '../support/db';
import { expectOwnBucket } from '../security/_helpers-b';
import { freshTenant, type Tenant } from '../support/tenants';
import {
  D1,
  DBP,
  MODULE_KEYS,
  S1,
  addSelectionApi,
  approvedSelection,
  asApi,
  briefAt,
  briefPath,
  briefRows,
  deliverableAt,
  deliverableRow,
  deliverableRowsOf,
  expectContractRefusal,
  deliverablesPath,
  expectApiNotThrottled,
  makeProject,
  principalId,
  type Refused,
  proposeSubstitutionApi,
  reviewRows,
  roleBug,
  roomRows,
  selectionRow,
  selectionRowsOf,
  selectionsPath,
  setModules,
  statementRows,
  substitutionRows,
  switchAllOff,
  testAddress,
  userOf,
  OPTIMA_PLUS,
} from './_helpers-a';

/**
 * T-DB-003, 006, 016, 024, 025, 033, 041, 061, 066, 073, 075, 093, 100, 102, 114, 124: the design-build routes as the API
 * answers them (module gate, validation, and a login holding no role).
 *
 * Plan deviations written once:
 * - **The refusal bodies.** These routers answer a malformed body as `{ code: 'VALIDATION_FAILED', message, requestId }` with a
 *   sentence the handler chose and no `details` (`services/projects/src/api/design-build.ts` `invalid`). That is CF-RG-80:
 *   today's exact sentence is its symptom, and the fixed answer is `details[].path` naming the field (`expectContractRefusal`).
 * - **The zero-role rows** (T-DB-016, 025, 033, 041, 061, 066, 075, 093, 102, 114, 124) are N-01 (a role's module grants
 *   are enforced by the sidebar only) and RPT-B-1 (no route checks an action). While both are open the answer is today's,
 *   exactly; as soon as either closes, only what every fix shares is asserted (403 FORBIDDEN, and nothing written), and the
 *   wording of the refusal waits for the fix (`roleBug`).
 */

const ZERO_UUID = '00000000-0000-4000-8000-000000000001';

/** The tables every design-build module writes, so "nothing was written" can be read for all eleven at once. */
const DESIGN_BUILD_TABLES = [
  'client_briefs',
  'brief_statements',
  'brief_rooms',
  'design_deliverables',
  'design_reviews',
  'room_selections',
  'selection_substitutions',
  'commercial_agreements',
  'agreement_stages',
  'joinery_packages',
  'joinery_stages',
  'delivery_milestones',
  'handover_items',
  'handover_records',
  'warranty_cases',
  'design_timesheets',
  'client_decisions',
] as const;

async function designBuildRows(tenant: Tenant): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of DESIGN_BUILD_TABLES) out[table] = Number(await db.value(`SELECT count(*)::int FROM projects.${table} WHERE tenant_id = $1`, [tenant.id]));
  return out;
}

const NOT_FOUND = { code: 'NOT_FOUND', message: 'no such route' } as const;
const ALL_ZERO: Record<string, number> = Object.fromEntries(DESIGN_BUILD_TABLES.map((t) => [t, 0]));

test('T-DB-003 · Every API route of a switched-off module answers 404', async ({}, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin']);
  const admin = asApi(userOf(tenant, 'admin'));
  await expectOwnBucket(testAddress());
  const p1 = await makeProject(tenant, 'T-DB-003');
  await switchAllOff(admin);
  const id = p1.id;
  // one GET and one write for each module, on routes that exist when the module is on
  const calls: Array<{ module: string; method: 'GET' | 'POST' | 'PUT'; path: string; body?: unknown }> = [
    { module: 'design_brief', method: 'GET', path: `${DBP}/brief/projects/${id}` },
    { module: 'design_brief', method: 'PUT', path: `${DBP}/brief/projects/${id}`, body: { ...(await briefRead(id)), engagementType: 'Turnkey design and build' } },
    { module: 'design_deliverables', method: 'GET', path: `${DBP}/deliverables/projects/${id}` },
    { module: 'design_deliverables', method: 'POST', path: `${DBP}/deliverables/projects/${id}`, body: { name: D1.name } },
    { module: 'room_selections', method: 'GET', path: `${DBP}/selections/projects/${id}` },
    { module: 'room_selections', method: 'POST', path: `${DBP}/selections/projects/${id}`, body: { itemName: S1.itemName } },
    { module: 'commercial_agreement', method: 'GET', path: `${DBP}/agreement/projects/${id}` },
    { module: 'commercial_agreement', method: 'PUT', path: `${DBP}/agreement/projects/${id}`, body: { engagementType: 'Turnkey' } },
    { module: 'procurement_plan', method: 'GET', path: `${DBP}/procurement-plan/projects/${id}` },
    { module: 'joinery_packages', method: 'GET', path: `${DBP}/joinery/projects/${id}` },
    { module: 'joinery_packages', method: 'POST', path: `${DBP}/joinery/projects/${id}`, body: { name: 'Reception counter' } },
    { module: 'delivery_milestones', method: 'GET', path: `${DBP}/milestones/projects/${id}` },
    { module: 'delivery_milestones', method: 'POST', path: `${DBP}/milestones/projects/${id}`, body: { name: 'Ceiling grid complete' } },
    { module: 'handover', method: 'GET', path: `${DBP}/handover/projects/${id}` },
    { module: 'handover', method: 'POST', path: `${DBP}/handover/projects/${id}/issue`, body: {} },
    { module: 'warranty', method: 'GET', path: `${DBP}/warranty/projects/${id}` },
    { module: 'warranty', method: 'POST', path: `${DBP}/warranty/projects/${id}`, body: { title: 'Pantry tap leaks' } },
    { module: 'design_timesheets', method: 'GET', path: `${DBP}/timesheets/projects/${id}` },
    { module: 'design_timesheets', method: 'POST', path: `${DBP}/timesheets/projects/${id}`, body: { hours: 2 } },
    { module: 'client_actions', method: 'GET', path: `${DBP}/client-actions/projects/${id}` },
    { module: 'client_actions', method: 'POST', path: `${DBP}/client-actions/projects/${id}`, body: { subjectKind: 'deliverable', subjectId: ZERO_UUID, decision: 'approved', channel: 'phone', decidedOn: '2026-09-25' } },
  ];
  expect(new Set(calls.map((c) => c.module)), 'every one of the eleven modules is called').toEqual(new Set(MODULE_KEYS));
  const answers: Array<{ call: string; status: number; code: unknown; message: unknown }> = [];
  for (const c of calls) {
    const res = c.method === 'GET' ? await admin.get(c.path) : c.method === 'PUT' ? await admin.put(c.path, c.body) : await admin.post(c.path, c.body);
    const body = res.body as { code?: unknown; message?: unknown };
    answers.push({ call: `${c.module} ${c.method} ${c.path.replace(id, ':projectId')}`, status: res.status, code: body.code, message: body.message });
  }
  await expectApiNotThrottled();
  expect(answers.filter((a) => a.status !== 404 || a.code !== NOT_FOUND.code || a.message !== NOT_FOUND.message), 'every call is the gate\'s 404, never a 403').toEqual([]);
  expect(await designBuildRows(tenant)).toEqual(ALL_ZERO);

  // the same calls are not refused by the gate once the modules are on: the 404 above was the switch, not a missing route
  await setModules(admin, true);
  for (const c of calls.filter((x) => x.method === 'GET')) {
    const res = await admin.get(c.path);
    expect({ call: c.path.replace(id, ':projectId'), status: res.status }).toEqual({ call: c.path.replace(id, ':projectId'), status: 200 });
  }
});

test('T-DB-006 · Client actions refuses a decision whose subject\'s module is off', async ({}, testInfo) => {
  const tenant = await freshTenant(testInfo, ['admin']);
  const admin = asApi(userOf(tenant, 'admin'));
  const p1 = await makeProject(tenant, 'T-DB-006');
  const s1 = await addSelectionApi(admin, p1.id, S1);
  await setModules(admin, false, ['room_selections']);
  const decision = { subjectKind: 'selection', subjectId: s1, decision: 'approved', channel: 'phone', decidedOn: '2026-09-25' };
  const path = `${DBP}/client-actions/projects/${p1.id}`;
  const refused = await admin.post<{ code?: string; message?: string }>(path, decision);
  await expectApiNotThrottled();
  expect(refused.status).toBe(404);
  expect(refused.body).toMatchObject(NOT_FOUND);
  const count = async (): Promise<number> => Number(await db.value(`SELECT count(*)::int FROM projects.client_decisions WHERE tenant_id = $1`, [tenant.id]));
  expect(await count()).toBe(0);
  expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'proposed', is_frozen: false });

  // the refusal was the subject's module: with it on, the same body is recorded and applied
  await setModules(admin, true, ['room_selections']);
  const accepted = await admin.post(path, decision);
  expect(accepted.status).toBe(201);
  expect(await count()).toBe(1);
  expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'approved', is_frozen: true });
});

test('T-DB-016 · E4 Save the brief: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const zero = asApi(userOf(tenant, 'zero'));
  const res = await zero.put<{ code?: string; version?: number }>(briefPath(p1.id), { ...(await briefRead(p1.id)), engagementType: 'Turnkey design and build' });
  await expectApiNotThrottled();
  await roleBug(
    async () => {
      expect(res.status).toBe(200);
      expect(res.body.version).toBe(1);
      const rows = await briefRows(tenant, p1.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ engagement_type: 'Turnkey design and build', created_by: await principalId(tenant, userOf(tenant, 'zero')) });
    },
    async () => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(await briefRows(tenant, p1.id)).toEqual([]);
    },
  );
});

test('T-DB-024 · E2 Record: the API takes only issued or acknowledged', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const before = await briefRows(tenant, p1.id);
  for (const status of ['draft', 'superseded']) {
    const res = await admin.post<Refused>(`${DBP}/brief/${v1.id}/status`, { status });
    await expectContractRefusal(res, 'Say whether it is issued or acknowledged.', 'status');
  }
  expect(await briefRows(tenant, p1.id)).toEqual(before);
  expect(before[0]).toMatchObject({ status: 'draft' });
});

test('T-DB-025 · E4 Record: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'issued');
  const zero = asApi(userOf(tenant, 'zero'));
  const res = await zero.post<{ code?: string; status?: string }>(`${DBP}/brief/${v1.id}/status`, { status: 'acknowledged' });
  await expectApiNotThrottled();
  await roleBug(
    async () => {
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('acknowledged');
      expect((await briefRows(tenant, p1.id))[0]).toMatchObject({ status: 'acknowledged' });
    },
    async () => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect((await briefRows(tenant, p1.id))[0]).toMatchObject({ status: 'issued', acknowledged_at: null, acknowledged_by: null });
    },
  );
});

test('T-DB-033 · E4 Save this room: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const zero = asApi(userOf(tenant, 'zero'));
  const res = await zero.put<{ code?: string }>(`${DBP}/brief/${v1.id}/rooms`, { roomName: 'Boardroom', areaSqft: 450 });
  await expectApiNotThrottled();
  await roleBug(
    async () => {
      expect(res.status).toBe(201);
      expect(await roomRows(tenant, v1.id)).toMatchObject([{ room_name: 'Boardroom', area_sqft: 450 }]);
    },
    async () => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(await roomRows(tenant, v1.id)).toEqual([]);
    },
  );
});

test('T-DB-041 · E4 Add a statement: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const v1 = await briefAt(admin, p1.id, 'draft');
  const zero = asApi(userOf(tenant, 'zero'));
  const res = await zero.post<{ code?: string }>(`${DBP}/brief/${v1.id}/statements`, { kind: 'exclusion', body: 'Loose furniture is outside scope' });
  await expectApiNotThrottled();
  await roleBug(
    async () => {
      expect(res.status).toBe(201);
      expect(await statementRows(tenant, v1.id)).toMatchObject([{ kind: 'exclusion', body: 'Loose furniture is outside scope' }]);
    },
    async () => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(await statementRows(tenant, v1.id)).toEqual([]);
    },
  );
});

test('T-DB-061 · E4 Add a deliverable: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const zero = asApi(userOf(tenant, 'zero'));
  const res = await zero.post<{ code?: string }>(deliverablesPath(p1.id), { name: D1.name, includedRevisionsLimit: 2 });
  await expectApiNotThrottled();
  await roleBug(
    async () => {
      expect(res.status).toBe(201);
      expect(await deliverableRowsOf(tenant, p1.id)).toMatchObject([{ name: D1.name, status: 'draft' }]);
    },
    async () => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(await deliverableRowsOf(tenant, p1.id)).toEqual([]);
    },
  );
});

test('T-DB-066 · E4 Issue for review: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'draft');
  const zero = asApi(userOf(tenant, 'zero'));
  const res = await zero.post<{ code?: string; ok?: boolean }>(`${DBP}/deliverables/${d1}/submit`, {});
  await expectApiNotThrottled();
  await roleBug(
    async () => {
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'submitted' });
    },
    async () => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'draft' });
    },
  );
});

test('T-DB-073 · E2 Record the review: the API takes only the three decisions', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'submitted');
  const res = await admin.post<Refused>(`${DBP}/deliverables/${d1}/review`, { decision: 'ok' });
  await expectContractRefusal(res, 'Say what the decision is.', 'decision');
  expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'submitted', revision_count: 1 });
  expect(await reviewRows(tenant, d1)).toEqual([]);
});

test('T-DB-075 · E4 Record the review: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const d1 = await deliverableAt(admin, p1.id, 'submitted');
  const zero = asApi(userOf(tenant, 'zero'));
  const res = await zero.post<{ code?: string; status?: string }>(`${DBP}/deliverables/${d1}/review`, { decision: 'approved' });
  await expectApiNotThrottled();
  await roleBug(
    async () => {
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('approved');
      expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'approved', approved_by: await principalId(tenant, userOf(tenant, 'zero')) });
    },
    async () => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(await deliverableRow(tenant, d1)).toMatchObject({ status: 'submitted', approved_at: null });
      expect(await reviewRows(tenant, d1)).toEqual([]);
    },
  );
});

test('T-DB-093 · E4 Propose it: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const zero = asApi(userOf(tenant, 'zero'));
  const res = await zero.post<{ code?: string }>(selectionsPath(p1.id), { itemName: S1.itemName });
  await expectApiNotThrottled();
  await roleBug(
    async () => {
      expect(res.status).toBe(201);
      expect(await selectionRowsOf(tenant, p1.id)).toMatchObject([{ item_name: S1.itemName, status: 'proposed' }]);
    },
    async () => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(await selectionRowsOf(tenant, p1.id)).toEqual([]);
    },
  );
});

test('T-DB-100 · E2 Record the client decision: the API takes only the three decisions', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await addSelectionApi(admin, p1.id, S1);
  const res = await admin.post<Refused>(`${DBP}/selections/${s1}/decide`, { decision: 'proposed' });
  await expectContractRefusal(res, 'Say what the decision is.', 'decision');
  expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'proposed', is_frozen: false, decided_at: null });
});

test('T-DB-102 · E4 Record the client decision: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await addSelectionApi(admin, p1.id, S1);
  const zero = asApi(userOf(tenant, 'zero'));
  const res = await zero.post<{ code?: string; ok?: boolean }>(`${DBP}/selections/${s1}/decide`, { decision: 'approved' });
  await expectApiNotThrottled();
  await roleBug(
    async () => {
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'approved', is_frozen: true, decided_by: await principalId(tenant, userOf(tenant, 'zero')) });
    },
    async () => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(await selectionRow(tenant, s1)).toMatchObject({ status: 'proposed', is_frozen: false, decided_at: null });
    },
  );
});

test('T-DB-114 · E4 Propose an alternative: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await approvedSelection(admin, p1.id, S1);
  const zero = asApi(userOf(tenant, 'zero'));
  const res = await zero.post<{ code?: string }>(`${DBP}/selections/${s1}/substitutions`, { proposedSpec: OPTIMA_PLUS.proposedSpec, priceDeltaPaise: OPTIMA_PLUS.priceDeltaPaise });
  await expectApiNotThrottled();
  await roleBug(
    async () => {
      expect(res.status).toBe(201);
      expect(await substitutionRows(tenant, s1)).toMatchObject([{ proposed_spec: 'Featherlite Optima Plus', status: 'pending' }]);
    },
    async () => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(await substitutionRows(tenant, s1)).toEqual([]);
    },
  );
});

test('T-DB-124 · E4 Decide an alternative: a zero-role login', { tag: ['@bug'] }, async ({ tenant, testId }) => {
  const p1 = await makeProject(tenant, testId);
  const admin = asApi(userOf(tenant, 'admin'));
  const s1 = await approvedSelection(admin, p1.id, S1);
  const sub = await proposeSubstitutionApi(admin, s1, OPTIMA_PLUS);
  const zero = asApi(userOf(tenant, 'zero'));
  const res = await zero.post<{ code?: string; applied?: boolean }>(`${DBP}/substitutions/${sub}/decide`, { approve: true });
  await expectApiNotThrottled();
  await roleBug(
    async () => {
      expect(res.status).toBe(200);
      expect(res.body.applied).toBe(true);
      expect(await selectionRow(tenant, s1)).toMatchObject({ unit_price_paise: '2125000' });
      expect(await substitutionRows(tenant, s1)).toMatchObject([{ id: sub, status: 'approved', decided_by: await principalId(tenant, userOf(tenant, 'zero')) }]);
    },
    async () => {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('FORBIDDEN');
      expect(await selectionRow(tenant, s1)).toMatchObject({ unit_price_paise: '1875000' });
      expect(await substitutionRows(tenant, s1)).toMatchObject([{ id: sub, status: 'pending' }]);
    },
  );
});
