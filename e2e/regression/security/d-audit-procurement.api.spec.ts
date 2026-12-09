import { acceptOrder } from '../support/api';
import { db, orderVersion, vendorVersion } from '../support/db';
import { financialYear, gstin, isoDate, pan, todayIST } from '../support/ids';
import { expectAudited } from './_helpers-d-audit';
import {
  RS,
  boqLine,
  colsHash,
  countWhere,
  idOf,
  makeContract,
  makePo,
  makeProject,
  makeStockItem,
  makeSubmittedBill,
  makeVendor,
  markerCount,
  poLines,
  receiveStock,
  approvedLine,
  rowHash,
  test,
  uploadDoc,
  type Obj,
} from './_helpers-d';
import { pastBoqApproval, pastReview } from '../support/decisions';

/**
 * T-SEC-352 … 379: the audit trail of the portal and purchase-order actions. See `_helpers-d-audit.ts` for what a row
 * asserts. Only an approval and a decline write the trail today (`purchase_order.approved|declined`), so every other
 * row is `bug:RPT-E-3`. The role that performs each action is the one the plan names for the route (plan lines
 * 106-300).
 */

const bodyId = (res: { body: Obj }): string => String(res.body['id']);

test('T-SEC-352 · Audit: vendor accepts order (POST /api/v1/portal/vendor/orders/:orderId/acceptance)', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d, { state: 'approved', vendorId: d.world.vendorId });
  await expectAudited(d, {
    as: d.world.vendorLogin,
    kind: 'vendor',
    method: 'POST',
    path: `/api/v1/portal/vendor/orders/${po.id}/acceptance`,
    body: { decision: 'accepted', remarks: 'Accepted, delivery in 10 days' },
    entityType: 'purchase_order',
    verb: 'accepted',
    entityId: po.id,
    effect: () => countWhere('procurement.purchase_order_acceptances', 'purchase_order_id', po.id),
    effectAfter: '1',
    after: ['accepted'],
  });
});

test('T-SEC-353 · Audit: vendor submits bill (POST /api/v1/portal/vendor/bills)', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d, { state: 'approved', vendorId: d.world.vendorId });
  await acceptOrder(d.world.vendorLogin, po.id);
  const billNumber = d.code('BILL', 30);
  await expectAudited(d, {
    as: d.world.vendorLogin,
    kind: 'vendor',
    method: 'POST',
    path: '/api/v1/portal/vendor/bills',
    body: { purchaseOrderId: po.id, billNumber, amountClaimed: RS(100_300), narrative: 'Running bill 1' },
    entityType: 'vendor_bill',
    verb: 'submitted',
    entityId: bodyId,
    effect: () => countWhere('procurement.vendor_bills', 'purchase_order_id', po.id),
    effectAfter: '1',
    before: null,
    after: [billNumber, RS(100_300)],
  });
});

test('T-SEC-354 · Audit: client decides variation (POST /api/v1/portal/client/projects/:projectId/variations/:changeOrderId/decide)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const co = await d.must<Obj & { id: string; version: number }>('proc', 'POST', `/api/v1/projects/${project.id}/change-orders`, { projectId: project.id, number: d.code('CO', 30), title: 'Additional scope, partitions', costImpact: RS(120_000) }, 201, 'raise change order');
  await d.must('proc', 'POST', `/api/v1/projects/${project.id}/change-orders/${co.id}/submit`, { expectedVersion: co.version }, [200, 201], 'submit change order');
  await pastReview(co.id);
  await d.must('admin', 'POST', `/api/v1/settings/client-accounts/${d.world.clientLoginId}/projects`, { projectId: project.id }, [200, 201, 204], 'link the client login to the project');
  const version = Number(await db.value('SELECT version FROM projects.change_orders WHERE id = $1', [co.id]));
  await expectAudited(d, {
    as: d.world.clientLogin,
    kind: 'client',
    method: 'POST',
    path: `/api/v1/portal/client/projects/${project.id}/variations/${co.id}/decide`,
    body: { decision: 'approve', signedBy: 'Client project manager', expectedVersion: version },
    // On the trail since the route first worked (RPT-F-8), ahead of RPT-E-3: it raises the contract value (`auditClientDecision`).
    bugs: [],
    entityType: 'change_order',
    verb: 'decided',
    entityId: co.id,
    effect: () => colsHash('projects.change_orders', co.id, ['state', 'decided_by', 'decided_at', 'version']),
    before: ['pending_client'],
    after: ['client_approved'],
  });
});

test('T-SEC-355 · Audit: order created (POST /api/v1/purchase-orders)', { tag: ['@bug'] }, async ({ d }) => {
  const vendor = await makeVendor(d);
  const project = await makeProject(d);
  const number = d.code('PO', 40);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/purchase-orders',
    body: { number, vendorId: idOf(vendor), projectId: project.id, lines: poLines() },
    entityType: 'purchase_order',
    verb: 'created',
    entityId: bodyId,
    effect: () => markerCount('procurement.purchase_orders', d.tenant.id, number),
    effectAfter: '1',
    before: null,
    after: [number, RS(85_000)],
  });
});

test('T-SEC-356 · Audit: order edited (PATCH /api/v1/purchase-orders/:id)', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'PATCH',
    path: `/api/v1/purchase-orders/${po.id}`,
    body: { number: po.number, vendorId: po.vendorId, lines: [{ ...poLines()[0], quantityWhole: 200 }], expectedVersion: po.version },
    entityType: 'purchase_order',
    verb: 'edited',
    entityId: po.id,
    effect: () => colsHash('procurement.purchase_orders', po.id, ['version', 'taxable', 'gst', 'gross']),
    before: [RS(85_000)],
    after: [RS(170_000)],
  });
});

test('T-SEC-357 · Audit: order renumbered (PATCH /api/v1/purchase-orders/:id/number)', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d);
  const number = d.code('PON', 40);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'PATCH',
    path: `/api/v1/purchase-orders/${po.id}/number`,
    body: { number, expectedVersion: po.version },
    entityType: 'purchase_order',
    verb: 'renumbered',
    entityId: po.id,
    effect: () => colsHash('procurement.purchase_orders', po.id, ['number', 'version']),
    before: [po.number],
    after: [number],
  });
});

test('T-SEC-358 · Audit: rate contract created (POST /api/v1/purchase-orders/rate-contracts)', { tag: ['@bug'] }, async ({ d }) => {
  const vendor = await makeVendor(d);
  const number = d.code('RC', 38);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/purchase-orders/rate-contracts',
    body: { vendorId: idOf(vendor), number, title: 'Annual rates, partitions', status: 'draft' },
    entityType: 'rate_contract',
    verb: 'created',
    entityId: bodyId,
    effect: () => markerCount('procurement.rate_contracts', d.tenant.id, number),
    effectAfter: '1',
    before: null,
    after: [number],
  });
});

test('T-SEC-359 · Audit: rate contract edited (PUT /api/v1/purchase-orders/rate-contracts/:contractId)', { tag: ['@bug'] }, async ({ d }) => {
  const rc = await makeContract(d);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'PUT',
    path: `/api/v1/purchase-orders/rate-contracts/${rc.id}`,
    body: { number: rc.number, title: 'Annual rates, partitions (revised)', status: 'active' },
    entityType: 'rate_contract',
    verb: 'edited',
    entityId: rc.id,
    effect: () => rowHash('procurement.rate_contracts', rc.id),
    before: ['draft'],
    after: ['active'],
  });
});

test('T-SEC-360 · Audit: rate contract deleted (DELETE /api/v1/purchase-orders/rate-contracts/:contractId)', { tag: ['@bug'] }, async ({ d }) => {
  const rc = await makeContract(d);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'DELETE',
    path: `/api/v1/purchase-orders/rate-contracts/${rc.id}`,
    entityType: 'rate_contract',
    verb: 'deleted',
    entityId: rc.id,
    effect: () => rowHash('procurement.rate_contracts', rc.id),
    effectAfter: 'absent',
    before: [rc.number],
    after: null,
  });
});

test('T-SEC-361 · Audit: vendor created (POST /api/v1/purchase-orders/vendors)', { tag: ['@bug'] }, async ({ d }) => {
  const name = d.name('Lepankar Paints');
  const code = d.code('VEN', 32);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/purchase-orders/vendors',
    body: { name, code, gstin: gstin(name, '29', 'F'), pan: pan(name, 'F') },
    entityType: 'vendor',
    verb: 'created',
    entityId: bodyId,
    effect: () => markerCount('procurement.vendors', d.tenant.id, code),
    effectAfter: '1',
    before: null,
    after: [name, code],
  });
});

test('T-SEC-362 · Audit: vendor edited (PATCH /api/v1/purchase-orders/vendors/:vendorId)', { tag: ['@bug'] }, async ({ d }) => {
  const vendor = await makeVendor(d);
  const renamed = `${vendor.name} (renamed)`;
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'PATCH',
    path: `/api/v1/purchase-orders/vendors/${idOf(vendor)}`,
    body: { name: renamed, code: vendor.code, status: 'active', expectedVersion: 1 },
    entityType: 'vendor',
    verb: 'edited',
    entityId: idOf(vendor),
    effect: () => rowHash('procurement.vendors', idOf(vendor)),
    before: [vendor.name],
    after: [renamed],
  });
});

test('T-SEC-363 · Audit: vendor TDS profile changed (PUT /api/v1/purchase-orders/vendors/:vendorId/tds-profile)', { tag: ['@bug'] }, async ({ d }) => {
  const vendor = await makeVendor(d);
  await expectAudited(d, {
    as: d.cred('accountant'),
    kind: 'staff',
    method: 'PUT',
    path: `/api/v1/purchase-orders/vendors/${idOf(vendor)}/tds-profile`,
    body: { expectedVersion: await vendorVersion(idOf(vendor)), tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution: 'company' },
    entityType: 'vendor',
    verb: 'tds_profile_changed',
    entityId: idOf(vendor),
    effect: () => colsHash('procurement.vendors', idOf(vendor), ['tds_section', 'tds_payee_class', 'pan_inoperative', 'constitution']),
    after: ['194C', 'company'],
  });
});

test('T-SEC-364 · Audit: vendor deleted (DELETE /api/v1/purchase-orders/vendors/:vendorId)', { tag: ['@bug'] }, async ({ d }) => {
  const vendor = await makeVendor(d);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'DELETE',
    path: `/api/v1/purchase-orders/vendors/${idOf(vendor)}`,
    entityType: 'vendor',
    verb: 'deleted',
    entityId: idOf(vendor),
    effect: () => rowHash('procurement.vendors', idOf(vendor)),
    effectAfter: 'absent',
    before: [vendor.name],
    after: null,
  });
});

test('T-SEC-365 · Audit: 194C(6) declaration recorded (POST /api/v1/purchase-orders/vendors/:vendorId/transporter-declarations)', { tag: ['@bug'] }, async ({ d }) => {
  const vendor = await makeVendor(d);
  await d.must('accountant', 'PUT', `/api/v1/purchase-orders/vendors/${idOf(vendor)}/tds-profile`, { expectedVersion: await vendorVersion(idOf(vendor)), tdsSection: '194C', tdsPayeeClass: null, panInoperative: false, constitution: 'individual' }, [200, 201], 'tds profile');
  const evidence = await uploadDoc(d, { entityType: 'vendor', entityId: idOf(vendor) });
  await expectAudited(d, {
    as: d.cred('accountant'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/purchase-orders/vendors/${idOf(vendor)}/transporter-declarations`,
    body: { financialYear: financialYear(todayIST()), declaredOn: todayIST(), goodsCarriageConfirmed: true, evidenceDocumentId: evidence.id },
    entityType: 'transporter_declaration',
    verb: 'recorded',
    entityId: async () => String(await db.value('SELECT id::text FROM procurement.transporter_declarations WHERE vendor_id = $1', [idOf(vendor)])),
    effect: () => countWhere('procurement.transporter_declarations', 'vendor_id', idOf(vendor)),
    effectAfter: '1',
    before: null,
    after: [financialYear(todayIST())],
  });
});

test('T-SEC-366 · Audit: stock location created (POST /api/v1/purchase-orders/stock/locations)', { tag: ['@bug'] }, async ({ d }) => {
  const name = d.name('Site store');
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/purchase-orders/stock/locations',
    body: { name, kind: 'store' },
    entityType: 'stock_location',
    verb: 'created',
    entityId: bodyId,
    effect: () => markerCount('procurement.stock_locations', d.tenant.id, name),
    effectAfter: '1',
    before: null,
    after: [name],
  });
});

test('T-SEC-367 · Audit: stock location retired (POST /api/v1/purchase-orders/stock/locations/:locationId/retire)', { tag: ['@bug'] }, async ({ d }) => {
  const made = await d.must<Obj & { id: string }>('admin', 'POST', '/api/v1/purchase-orders/stock/locations', { name: d.name('Site store'), kind: 'store' }, [200, 201], 'register location');
  await expectAudited(d, {
    as: d.cred('admin'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/purchase-orders/stock/locations/${made.id}/retire`,
    entityType: 'stock_location',
    verb: 'retired',
    entityId: made.id,
    effect: () => colsHash('procurement.stock_locations', made.id, ['retired_at']),
  });
});

test('T-SEC-368 · Audit: stock item created (POST /api/v1/purchase-orders/stock/items)', { tag: ['@bug'] }, async ({ d }) => {
  const name = d.name('Gypsum board 12.5 mm');
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/purchase-orders/stock/items',
    body: { name, uom: 'sheet', category: 'Materials', reorderWhole: 20 },
    entityType: 'stock_item',
    verb: 'created',
    entityId: bodyId,
    effect: () => markerCount('procurement.stock_items', d.tenant.id, name),
    effectAfter: '1',
    before: null,
    after: [name],
  });
});

/** The id of the one stock movement that carries the reference. */
const movementOf = (reference: string): (() => Promise<string>) => async () =>
  String(await db.value(`SELECT id::text FROM procurement.stock_movements WHERE reference = $1 ORDER BY created_at LIMIT 1`, [reference]));

test('T-SEC-369 · Audit: goods received (POST /api/v1/purchase-orders/stock/receipts)', { tag: ['@bug'] }, async ({ d }) => {
  const item = await makeStockItem(d);
  // stock lands only in a store somebody registered (CF-PO-16)
  await d.must('admin', 'POST', '/api/v1/purchase-orders/stock/locations', { name: 'Central store' }, [201, 409], 'register the store');
  const reference = d.code('GRN', 30);
  const purchaseOrderLineId = await approvedLine(d, 40, RS(450));
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/purchase-orders/stock/receipts',
    body: { stockItemId: item.id, warehouse: 'Central store', quantityWhole: 40, quantityMillionths: 0, reference, purchaseOrderLineId },
    entityType: 'stock_movement',
    verb: 'received',
    entityId: movementOf(reference),
    effect: () => countWhere('procurement.stock_movements', 'reference', reference),
    effectAfter: '1',
    before: null,
    // a movement keeps its value, 40 at ₹450, not the rate it was priced at (`stock_movements.value_paise`; fix-plan, cluster 7)
    after: [reference, RS(18_000)],
  });
});

test('T-SEC-370 · Audit: receipt checked in (POST /api/v1/purchase-orders/stock/receipts/:movementId/check-in)', { tag: ['@bug'] }, async ({ d }) => {
  const item = await makeStockItem(d);
  const movementId = await receiveStock(d, item.id, false);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/purchase-orders/stock/receipts/${movementId}/check-in`,
    entityType: 'stock_movement',
    verb: 'checked_in',
    entityId: movementId,
    effect: () => colsHash('procurement.stock_movements', movementId, ['checked_in_at', 'checked_in_by']),
  });
});

test('T-SEC-371 · Audit: material issued (POST /api/v1/purchase-orders/stock/issues)', { tag: ['@bug'] }, async ({ d }) => {
  const item = await makeStockItem(d);
  await receiveStock(d, item.id, true);
  const reference = d.code('ISS', 30);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/purchase-orders/stock/issues',
    body: { stockItemId: item.id, warehouse: 'Central store', quantityWhole: 5, quantityMillionths: 0, reference },
    entityType: 'stock_movement',
    verb: 'issued',
    entityId: movementOf(reference),
    effect: () => countWhere('procurement.stock_movements', 'reference', reference),
    effectAfter: '1',
    before: null,
    after: [reference],
  });
});

test('T-SEC-372 · Audit: stock transferred (POST /api/v1/purchase-orders/stock/transfers)', { tag: ['@bug'] }, async ({ d }) => {
  const item = await makeStockItem(d);
  await receiveStock(d, item.id, true);
  // stock lands only in a store somebody registered (CF-PO-16)
  await d.must('admin', 'POST', '/api/v1/purchase-orders/stock/locations', { name: 'Site store' }, [201, 409], 'register the store');
  const reference = d.code('TRF', 30);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/purchase-orders/stock/transfers',
    body: { stockItemId: item.id, fromWarehouse: 'Central store', toWarehouse: 'Site store', quantityWhole: 5, quantityMillionths: 0, reference },
    entityType: 'stock_transfer',
    verb: 'transferred',
    entityId: async () => String(await db.value(`SELECT DISTINCT transfer_id::text FROM procurement.stock_movements WHERE reference = $1`, [reference])),
    effect: () => countWhere('procurement.stock_movements', 'reference', reference),
    effectAfter: '2',
    before: null,
    after: [reference, 'Central store', 'Site store'],
  });
});

test('T-SEC-373 · Audit: bill acknowledged (POST /api/v1/purchase-orders/bills/:billId/acknowledge)', { tag: ['@bug'] }, async ({ d }) => {
  const bill = await makeSubmittedBill(d);
  await expectAudited(d, {
    // finance holds `approve_payment`, which this route needs (RPT-B-1): the trail, not the permission, is under test
    as: d.cred('finance'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/purchase-orders/bills/${bill.id}/acknowledge`,
    body: { taxableAmount: RS(85_000), gstAmount: RS(15_300), dueOn: isoDate(15) },
    entityType: 'vendor_bill',
    verb: 'acknowledged',
    entityId: bill.id,
    effect: () => colsHash('procurement.vendor_bills', bill.id, ['state', 'taxable_amount', 'gst_amount']),
    before: ['submitted'],
    after: [RS(85_000), RS(15_300)],
  });
});

test('T-SEC-374 · Audit: retention recorded (POST /api/v1/purchase-orders/retention)', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d, { state: 'approved' });
  await expectAudited(d, {
    // finance holds `approve_payment`, which this route needs (RPT-B-1): the trail, not the permission, is under test
    as: d.cred('finance'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/purchase-orders/retention',
    body: { purchaseOrderId: po.id, retentionRateBp: 1000 },
    entityType: 'retention_holding',
    verb: 'recorded',
    entityId: async () => String(await db.value('SELECT id::text FROM procurement.retention_holdings WHERE purchase_order_id = $1', [po.id])),
    effect: () => countWhere('procurement.retention_holdings', 'purchase_order_id', po.id),
    effectAfter: '1',
    before: null,
    after: [po.id],
  });
});

test('T-SEC-375 · Audit: order PDF rendered (POST /api/v1/purchase-orders/:id/document)', { tag: ['@bug'] }, async ({ d }) => {
  // the API's own trail: this file is about the route, and the screen is T-PO-097's
  const po = await makePo(d, { state: 'approved' });
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/purchase-orders/${po.id}/document`,
    entityType: 'purchase_order',
    verb: 'document_rendered',
    entityId: po.id,
    effect: () => countWhere('jobs.document_renders', 'entity_id', po.id),
    effectAfter: '1',
  });
});

test('T-SEC-376 · Audit: order submitted (POST /api/v1/purchase-orders/:id/submit)', { tag: ['@bug'] }, async ({ d }) => {
  // the API's own trail: this file is about the route, and the screen is T-PO-066's
  const po = await makePo(d);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/purchase-orders/${po.id}/submit`,
    body: { expectedVersion: po.version },
    entityType: 'purchase_order',
    verb: 'submitted',
    entityId: po.id,
    effect: () => colsHash('procurement.purchase_orders', po.id, ['state', 'version']),
    before: ['draft'],
    // the state as the order keeps it (`purchase_orders.state`); the answer's own word for it is the screen's (fix-plan, cluster 7)
    after: ['pending_approval'],
  });
});

test('T-SEC-377 · Audit: order approved (POST /api/v1/purchase-orders/:id/approve)', async ({ d }) => {
  const po = await makePo(d, { state: 'pending' });
  await expectAudited(d, {
    as: d.cred('finance'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/purchase-orders/${po.id}/approve`,
    body: { expectedVersion: await orderVersion(po.id) },
    bugs: [],
    entityType: 'purchase_order',
    verb: 'approved',
    entityId: po.id,
    effect: () => colsHash('procurement.purchase_orders', po.id, ['state', 'approval_stage', 'approval_round', 'version']),
    // the audit records the order's `approval_stage` field: empty before the first approval enters the chain, then
    // the stage it is at (`recordApproval`'s audit row); the history row names the stage approved at (CF-RG-14)
    exact: true,
    before: { stage: '' },
    after: { stage: 'Pending Approval' },
  });
});

test('T-SEC-378 · Audit: order declined (POST /api/v1/purchase-orders/:id/decline)', async ({ d }) => {
  const po = await makePo(d, { state: 'pending' });
  await expectAudited(d, {
    as: d.cred('finance'),
    kind: 'staff',
    method: 'POST',
    path: `/api/v1/purchase-orders/${po.id}/decline`,
    body: { remarks: 'Rate above the contract', expectedVersion: await orderVersion(po.id) },
    bugs: [],
    entityType: 'purchase_order',
    verb: 'declined',
    entityId: po.id,
    effect: () => colsHash('procurement.purchase_orders', po.id, ['state', 'approval_stage', 'approval_round', 'version']),
    exact: true,
    before: { stage: 'Pending Approval' },
    after: { stage: 'Pending Approval', declined: true },
  });
});

test('T-SEC-379 · Audit: order raised from BOQ (POST /api/v1/purchase-orders/from-boq)', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const vendor = await makeVendor(d);
  await d.must('proc', 'POST', `/api/v1/projects/${project.id}/boq`, { lines: [boqLine(1, d.name('False ceiling')), boqLine(2, d.name('Cove lighting'))] }, [200, 201], 'add BOQ lines');
  await pastBoqApproval(project.id);
  const ids = (await db.many('SELECT id::text AS id FROM projects.boq_items WHERE project_id = $1 ORDER BY item_no', [project.id])).map((r) => String(r['id']));
  const number = d.code('PO', 40);
  await expectAudited(d, {
    as: d.cred('proc'),
    kind: 'staff',
    method: 'POST',
    path: '/api/v1/purchase-orders/from-boq',
    body: { projectId: project.id, vendorId: idOf(vendor), boqItemIds: ids, gstRate: 1800, number },
    entityType: 'purchase_order',
    verb: 'created_from_boq',
    entityId: bodyId,
    effect: () => markerCount('procurement.purchase_orders', d.tenant.id, number),
    effectAfter: '1',
    before: null,
    after: [number],
  });
});

