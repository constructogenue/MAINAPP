import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { idemKey, uniqueName } from '../support/ids';
import { bug } from '../support/known-bugs';
import {
  ESTIMATION,
  LA,
  LB,
  LC,
  addLines,
  analyse,
  boqRow,
  estimationNamed,
  getBoq,
  lineCount,
  lineExists,
  makeProject,
  makeSheet,
  otherTenant,
  poCount,
  poRows,

  sheetCount,
  vendor,
  versionOf,
  type BoqItem,
} from './_helpers';

/** T-BOQ at the API: validation, idempotency, scoping, takeoff items, and the zero-role writes (N-01). */

interface ApiError {
  readonly code: string;
  readonly message: string;
  readonly details?: Array<{ path: string; reason: string }>;
}

const TAKEOFF_ITEM = {
  description: 'False ceiling – gypsum board',
  uom: 'sqft',
  quantityWhole: 1250,
  quantityMillionths: 500_000,
  wastageBp: 500,
  costRate: '11825',
  clientRate: '14550',
};

function wholeLine(item: BoqItem): Record<string, unknown> {
  const micros = BigInt(item.quantityMicros);
  return {
    section: item.section,
    itemNo: item.itemNo,
    description: item.description,
    uom: item.uom,
    quantityWhole: Number(micros / 1_000_000n),
    quantityMillionths: Number(micros % 1_000_000n),
    rate: item.rate,
    ...(item.costRate === null ? {} : { costRate: item.costRate }),
    expectedVersion: item.version,
  };
}

test('T-BOQ-020 · E1 Add line: the API refuses a missing field', async ({ tenant, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const { uom: _uom, ...noUom } = LA;
  void _uom;
  const first = await apiAs('admin').post<ApiError>(`/api/v1/projects/${p.id}/boq`, { lines: [noUom] });
  expect(first.status).toBe(400);
  expect(first.body.code).toBe('VALIDATION_FAILED');
  expect(first.body.details?.map((d) => d.path)).toEqual(['lines.0.uom']);
  const second = await apiAs('admin').post<ApiError>(`/api/v1/projects/${p.id}/boq`, { lines: [] });
  expect(second.status).toBe(400);
  expect(second.body.code).toBe('VALIDATION_FAILED');
  expect(second.body.details?.map((d) => d.path)).toEqual(['lines']);
  expect(await lineCount(p.id)).toBe(0);
});

test('T-BOQ-068 · E7 API: a replayed Idempotency-Key returns the same order', async ({ tenant, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const v1 = await vendor(tenant, 'V1');
  const body = { projectId: p.id, vendorId: v1.id, boqItemIds: [String(la?.id)], gstRate: 1800 };
  const key = idemKey(testId);
  const first = await apiAs('proc').post<{ number: string; id: string }>('/api/v1/purchase-orders/from-boq', body, { idempotencyKey: key });
  const second = await apiAs('proc').post<{ number: string; id: string }>('/api/v1/purchase-orders/from-boq', body, { idempotencyKey: key });
  expect([first.status, second.status]).toEqual([201, 201]);
  expect(second.body.number).toBe(first.body.number);
  expect(second.body.id).toBe(first.body.id);
  expect((await poRows(p.id)).map((r) => r['number'])).toEqual([first.body.number]);
});

test('T-BOQ-074 · from-boq refuses a line from another project, and an uncosted line', async ({ tenant, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const items = await addLines(tenant, p.id, [LA, LC]);
  const la = items.find((i) => i.description === LA.description);
  const lc = items.find((i) => i.description === LC.description);
  const p2 = await makeProject(tenant, testId, { tag: 'p2' });
  const [lp2] = await addLines(tenant, p2.id, [LB]);
  const v1 = await vendor(tenant, 'V1');
  // Contract status wins over the plan's "a 4xx": the route answers CONFLICT, 409 (`approvals.ts` onError)
  const cross = await apiAs('proc').post<ApiError>('/api/v1/purchase-orders/from-boq', { projectId: p.id, vendorId: v1.id, boqItemIds: [String(la?.id), String(lp2?.id)], gstRate: 1800 });
  expect(cross.status).toBe(409);
  expect(cross.body.message).toBe('some of those BOQ lines do not exist in this project');
  // J-12: a line that has not been through "BOQ approval" is refused, saying so, through the API as on the screen
  const unapproved = expectStatus(await apiAs('admin').post<{ items: Array<{ id: string; awaitingApproval: boolean }> }>(`/api/v1/projects/${p.id}/boq`, { lines: [{ section: 'Z', itemNo: 90, description: 'A line nobody has approved', uom: 'nos', quantityWhole: 1, quantityMillionths: 0, rate: '10000', costRate: '8000' }] }), 201, 'add a line that waits');
  expect(unapproved.items[0]?.awaitingApproval).toBe(true);
  const waiting = await apiAs('proc').post<ApiError>('/api/v1/purchase-orders/from-boq', { projectId: p.id, vendorId: v1.id, boqItemIds: [unapproved.items[0]?.id ?? ''], gstRate: 1800 });
  expect(waiting.status, waiting.text).toBe(409);
  expect(waiting.body.message).toContain('waiting for approval');
  const uncosted = await apiAs('proc').post<ApiError>('/api/v1/purchase-orders/from-boq', { projectId: p.id, vendorId: v1.id, boqItemIds: [String(lc?.id)], gstRate: 1800 });
  expect(uncosted.status).toBe(409);
  expect(uncosted.body.message).toBe('these BOQ lines have no cost rate, so no purchase order rate can be derived: Modular switch plate, 6-module');
  expect(await poCount(p.id)).toBe(0);
  expect(await poCount(p2.id)).toBe(0);
});

test('T-BOQ-075 · from-boq refuses another tenant\'s BOQ line', async ({ tenant, apiAs, testId }) => {
  const t2 = await otherTenant();
  const q = await makeProject(t2, testId, { tag: 't2' });
  const [lt2] = await addLines(t2, q.id, [LA]);
  const p = await makeProject(tenant, testId);
  const v1 = await vendor(tenant, 'V1');
  const res = await apiAs('proc').post<ApiError>('/api/v1/purchase-orders/from-boq', { projectId: p.id, vendorId: v1.id, boqItemIds: [String(lt2?.id)], gstRate: 1800 });
  expect(res.status).toBe(409);
  expect(res.body.message).toBe('some of those BOQ lines do not exist in this project');
  expect(await poCount(p.id)).toBe(0);
  // tenant 2 is unchanged: its line is as written, and nothing was ordered against it
  expect(await boqRow(String(lt2?.id))).toMatchObject({ tenant_id: t2.id, version: 1, rate: '14550' });
  expect(Number(await db.value(`SELECT count(*)::int FROM procurement.purchase_order_lines WHERE boq_item_id = $1`, [String(lt2?.id)]))).toBe(0);
});

test('T-BOQ-086 · E4 Save the line: a zero-role login edits through the API', { tag: ['@bug'] }, async ({ tenant, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const [la] = await addLines(tenant, p.id, [LA]);
  const res = await apiAs('zero').patch<{ version?: number }>(`/api/v1/projects/${p.id}/boq/${String(la?.id)}`, wholeLine(la as BoqItem));
  await bug('N-01', {
    symptom: async () => {
      expect(res.status).toBe(200);
      expect(res.body.version).toBe(2);
      expect(await versionOf(String(la?.id))).toBe(2);
    },
    fixed: async () => {
      expect(res.status).toBe(403);
      expect(await versionOf(String(la?.id))).toBe(1);
    },
  });
});

test('T-BOQ-094 · BOQ lines cannot be written across tenants', async ({ tenant, apiAs, testId }) => {
  const t2 = await otherTenant();
  const q = await makeProject(t2, testId, { tag: 't2' });
  const [lt2] = await addLines(t2, q.id, [LA]);
  const p = await makeProject(tenant, testId);
  const patch = await apiAs('admin').patch<ApiError>(`/api/v1/projects/${p.id}/boq/${String(lt2?.id)}`, { ...wholeLine(lt2 as BoqItem), rate: '1' });
  expect(patch.status).toBe(404);
  const del = await apiAs('admin').del<ApiError>(`/api/v1/projects/${p.id}/boq/${String(lt2?.id)}`);
  expect(del.status).toBe(404);
  expect(await lineExists(String(lt2?.id))).toBe(true);
  expect(await boqRow(String(lt2?.id))).toMatchObject({ tenant_id: t2.id, rate: '14550', version: 1 });
});

test('T-BOQ-111 · E4 Create sheet: a zero-role login', { tag: ['@bug'] }, async ({ tenant, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const res = await apiAs('zero').post(`/api/v1/projects/${p.id}/takeoff`, { projectId: p.id, title: 'Level 4 RCP – zero role' });
  await bug('N-01', {
    symptom: async () => {
      expect(res.status).toBe(201);
      expect(await sheetCount(p.id)).toBe(1);
    },
    fixed: async () => {
      expect(res.status).toBe(403);
      expect(await sheetCount(p.id)).toBe(0);
    },
  });
});

test('T-BOQ-117 · Takeoff items API: wastage, exact order quantity and totals', async ({ tenant, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const s = await makeSheet(tenant, p.id, 'Level 4 RCP – false ceiling');
  const saved = expectStatus(await apiAs('admin').put(`/api/v1/projects/${p.id}/takeoff/${s.id}/items`, { items: [TAKEOFF_ITEM], expectedVersion: s.version }), 200, 'save takeoff items');
  const summary = expectStatus(await apiAs('admin').get(`/api/v1/projects/${p.id}/takeoff/${s.id}/summary`), 200, 'read the summary');
  // order quantity 1313.025 (1250500000 + 62525000 micros): 19104513.75 → 19104514, 15526520.625 → 15526521
  const want = { itemCount: 1, unpricedItems: [], uncostedItems: [], value: '19104514', cost: '15526521' };
  expect(summary).toEqual(want);
  expect(saved).toEqual(want);
  const row = await db.one(`SELECT measured_micros::text AS m, wastage_bp, cost_rate::text AS c, client_rate::text AS r FROM projects.takeoff_items WHERE sheet_id = $1`, [s.id]);
  expect(row).toEqual({ m: '1250500000', wastage_bp: 500, c: '11825', r: '14550' });
});

test('T-BOQ-118 · The takeoff summary names unpriced items instead of totalling a subset', async ({ tenant, apiAs, testId }) => {
  const p = await makeProject(tenant, testId);
  const s = await makeSheet(tenant, p.id, 'Level 4 RCP – cove lights');
  const cove = { description: 'Cove light profile, aluminium', uom: 'rft', quantityWhole: 220, quantityMillionths: 0 };
  expectStatus(await apiAs('admin').put(`/api/v1/projects/${p.id}/takeoff/${s.id}/items`, { items: [TAKEOFF_ITEM, cove], expectedVersion: s.version }), 200, 'save takeoff items');
  const coveId = String(await db.value(`SELECT id::text FROM projects.takeoff_items WHERE sheet_id = $1 AND description = $2`, [s.id, cove.description]));
  const summary = expectStatus(await apiAs('admin').get(`/api/v1/projects/${p.id}/takeoff/${s.id}/summary`), 200, 'read the summary');
  expect(summary).toEqual({ itemCount: 2, unpricedItems: [coveId], uncostedItems: [coveId], value: null, cost: null });
});

test('T-BOQ-131 · E4 Analyse a rate: a zero-role login', { tag: ['@bug'] }, async ({ tenant, apiAs, testId }) => {
  const itemName = uniqueName('Gypsum false ceiling, 12 mm', testId);
  const res = await apiAs('zero').post(ESTIMATION, {
    itemName,
    trade: 'Ceilings',
    uom: 'sqft',
    materialCost: '6240',
    labourCost: '2875',
    equipmentCost: '410',
    overheadBp: 600,
    marginBp: 1500,
  });
  await bug('N-01', {
    symptom: async () => {
      expect(res.status).toBe(201);
      expect(await estimationNamed(tenant, itemName)).toHaveLength(1);
    },
    fixed: async () => {
      expect(res.status).toBe(403);
      expect(await estimationNamed(tenant, itemName)).toHaveLength(0);
    },
  });
});

test('T-BOQ-145 · Nothing else depends on the rate library: BOQ and takeoff are unaffected', async ({ tenant, apiAs, testId }) => {
  // On the pooled tenant: what is recorded and compared is one project's BOQ and one sheet,
  // and the two library items are this test's own (by name), so no count is tenant-wide.
  const p = await makeProject(tenant, testId);
  await addLines(tenant, p.id, [LA]);
  const s = await makeSheet(tenant, p.id, 'Level 4 RCP – false ceiling');
  expectStatus(await apiAs('admin').put(`/api/v1/projects/${p.id}/takeoff/${s.id}/items`, { items: [TAKEOFF_ITEM], expectedVersion: s.version }), 200, 'save takeoff items');
  const items = [
    await analyse(tenant, { itemName: uniqueName('Gypsum false ceiling, 12 mm', testId), trade: 'Ceilings' }),
    await analyse(tenant, { itemName: uniqueName('Back-painted glass', testId), trade: 'Glazing' }),
  ];
  const boqBefore = await getBoq(apiAs('admin'), p.id);
  const sheetBefore = expectStatus(await apiAs('admin').get(`/api/v1/projects/${p.id}/takeoff/${s.id}/summary`), 200, 'summary');
  expect(boqBefore.totals.value).toBe('18194775');
  for (const i of items) expect((await apiAs('admin').del(`${ESTIMATION}/${i.id}`)).status).toBe(204);
  expect(await getBoq(apiAs('admin'), p.id)).toEqual(boqBefore);
  expect(expectStatus(await apiAs('admin').get(`/api/v1/projects/${p.id}/takeoff/${s.id}/summary`), 200, 'summary')).toEqual(sheetBefore);
  const fks = await db.many(`SELECT conname FROM pg_constraint WHERE contype = 'f' AND confrelid = 'projects.estimation_items'::regclass`);
  expect(fks).toEqual([]);
});

test('T-BOQ-148 · E4 Delete a rate analysis: a zero-role login', { tag: ['@bug'] }, async ({ tenant, apiAs, testId }) => {
  const item = await analyse(tenant, { itemName: uniqueName('Gypsum false ceiling, 12 mm', testId), trade: 'Ceilings' });
  const res = await apiAs('zero').del(`${ESTIMATION}/${item.id}`);
  const left = Number(await db.value(`SELECT count(*)::int FROM projects.estimation_items WHERE id = $1`, [item.id]));
  await bug('N-01', {
    symptom: async () => {
      expect(res.status).toBe(204);
      expect(left).toBe(0);
    },
    fixed: async () => {
      expect(res.status).toBe(403);
      expect(left).toBe(1);
    },
  });
});
