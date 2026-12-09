import { db, sqlFixture } from '../support/db';
import { bug } from '../support/known-bugs';
import { gstin, isoDate, pan, todayIST } from '../support/ids';
import { PLATFORM_OPERATOR } from '../../../scripts/demo-principals.mjs';
import { type ApiResponse, acceptOrder } from '../support/api';
import { api } from '../support/api';
import {
  RS,
  boqLine,
  countWhere,
  expect,
  idOf,
  makeAcknowledgedBill,
  makeProject,
  makePo,
  makeStockItem,
  makeVendor,
  markerCount,
  ownTenant,
  poLines,
  principalId,
  receiveStock,
  approvedLine,
  sha,
  test,
  type Dsec,
  type Obj,
} from './_helpers-d';
import { pastBoqApproval } from '../support/decisions';

/**
 * T-SEC-302 … 328: idempotency keys (ADR-0017, `services/host/src/idempotency.ts`) on the ten creates the contracts
 * mark `idempotent`, then the creates they do not.
 *
 * Every test is a fresh parent record (a vendor, a project, an invoice) so a count of the rows under it is exact.
 */

const KEY_MESSAGE = 'Idempotency-Key must be 8 to 100 letters, digits, dots, colons, dashes or underscores.';
const MISMATCH_MESSAGE = 'This Idempotency-Key was used for a different request. Use a new key for a new request.';
const PAID_MESSAGE = 'This bill has already been paid.';
const IN_FLIGHT_MESSAGE = 'A request with this Idempotency-Key is still being processed. Try again shortly.';

interface Twice {
  readonly first: ApiResponse<Obj>;
  readonly second: ApiResponse<Obj>;
}

/** The same request sent twice, one after the other, with one key. */
async function twice(d: Dsec, cred: string, path: string, body: unknown, key: string): Promise<Twice> {
  const first = await d.call<Obj>(cred, 'POST', path, body, { idempotencyKey: key });
  const second = await d.call<Obj>(cred, 'POST', path, body, { idempotencyKey: key });
  return { first, second };
}

/** The second answer is the first, byte for byte, and says it is a replay. */
function expectReplay({ first, second }: Twice, status: number): void {
  expect(first.status, `first: ${first.text.slice(0, 300)}`).toBe(status);
  expect(second.status, `second: ${second.text.slice(0, 300)}`).toBe(status);
  expect(second.text, 'the replay is the first answer, byte for byte').toBe(first.text);
  expect(first.headers.get('idempotent-replayed'), 'the first answer is not a replay').toBeNull();
  expect(second.headers.get('idempotent-replayed'), 'the second answer says it is a replay').toBe('true');
}

const imprestBody = (projectId: string, purpose: string, rupees = 5_000): Obj => ({ projectId, purpose, amountRequested: RS(rupees) });

test('T-SEC-302 · Idempotent replay: createPurchaseOrder sent twice with the same key and body', async ({ d }) => {
  const vendor = await makeVendor(d);
  const project = await makeProject(d);
  const result = await twice(d, d.cred('proc'), '/api/v1/purchase-orders', { vendorId: idOf(vendor), projectId: project.id, lines: poLines() }, d.key());
  expectReplay(result, 201);
  expect(await countWhere('procurement.purchase_orders', 'vendor_id', idOf(vendor)), 'one purchase order').toBe('1');
});

test('T-SEC-303 · Idempotent replay: purchaseOrderFromBoq sent twice with the same key and body', async ({ d }) => {
  const vendor = await makeVendor(d);
  const project = await makeProject(d);
  await d.must('proc', 'POST', `/api/v1/projects/${project.id}/boq`, { lines: [boqLine(1, d.name('False ceiling')), boqLine(2, d.name('Cove lighting'))] }, [200, 201], 'add BOQ lines');
  await pastBoqApproval(project.id);
  const ids = (await db.many('SELECT id::text AS id FROM projects.boq_items WHERE project_id = $1 ORDER BY item_no', [project.id])).map((r) => String(r['id']));
  expect(ids.length, 'two BOQ lines').toBe(2);
  const number = d.code('PO', 40);
  const result = await twice(d, d.cred('proc'), '/api/v1/purchase-orders/from-boq', { projectId: project.id, vendorId: idOf(vendor), boqItemIds: ids, gstRate: 1800, number }, d.key());
  expectReplay(result, 201);
  expect(await markerCount('procurement.purchase_orders', d.tenant.id, number), 'one purchase order').toBe('1');
});

test('T-SEC-304 · Idempotent replay: receiveStock sent twice with the same key and body', async ({ d }) => {
  const item = await makeStockItem(d);
  // stock lands only in a store somebody registered (CF-PO-16)
  await d.must('admin', 'POST', '/api/v1/purchase-orders/stock/locations', { name: 'Central store' }, [201, 409], 'register the store');
  const reference = d.code('GRN', 30);
  const body = { stockItemId: item.id, warehouse: 'Central store', quantityWhole: 40, quantityMillionths: 0, reference, purchaseOrderLineId: await approvedLine(d, 40, RS(450)) };
  const result = await twice(d, d.cred('proc'), '/api/v1/purchase-orders/stock/receipts', body, d.key());
  expectReplay(result, 204);
  expect(await countWhere('procurement.stock_movements', 'reference', reference), 'one stock movement').toBe('1');
});

test('T-SEC-305 · Idempotent replay: issueStock sent twice with the same key and body', async ({ d }) => {
  const item = await makeStockItem(d);
  await receiveStock(d, item.id, true);
  const reference = d.code('ISS', 30);
  const body = { stockItemId: item.id, warehouse: 'Central store', quantityWhole: 5, quantityMillionths: 0, reference };
  const result = await twice(d, d.cred('site'), '/api/v1/purchase-orders/stock/issues', body, d.key());
  expectReplay(result, 204);
  expect(await countWhere('procurement.stock_movements', 'reference', reference), 'one stock movement').toBe('1');
});

test('T-SEC-306 · Idempotent replay: transferStock sent twice with the same key and body', async ({ d }) => {
  const item = await makeStockItem(d);
  await receiveStock(d, item.id, true);
  // stock lands only in a store somebody registered (CF-PO-16)
  await d.must('admin', 'POST', '/api/v1/purchase-orders/stock/locations', { name: 'Site store' }, [201, 409], 'register the store');
  const reference = d.code('TRF', 30);
  const body = { stockItemId: item.id, fromWarehouse: 'Central store', toWarehouse: 'Site store', quantityWhole: 5, quantityMillionths: 0, reference };
  const result = await twice(d, d.cred('proc'), '/api/v1/purchase-orders/stock/transfers', body, d.key());
  expectReplay(result, 201);
  // Plan deviation: the plan says one row. A transfer is one movement out and one in, sharing the reference (two rows
  // in `procurement.stock_movements` for one transfer); a replay adds none.
  expect(await countWhere('procurement.stock_movements', 'reference', reference), 'one transfer: its out and its in').toBe('2');
  expect(await db.value(`SELECT count(DISTINCT transfer_id)::int FROM procurement.stock_movements WHERE reference = $1`, [reference]), 'both belong to one transfer').toBe(1);
});

test('T-SEC-307 · Idempotent replay: payBill sent twice with the same key and body', async ({ d }) => {
  const bill = await makeAcknowledgedBill(d);
  const body = { paidOn: todayIST(), reference: d.code('NEFT', 40) };
  const result = await twice(d, d.cred('finance'), `/api/v1/money/bills/${bill.id}/pay`, body, d.key());
  expectReplay(result, 201);
  expect(await countWhere('finance.vendor_payments', 'bill_id', bill.id), 'one vendor payment').toBe('1');
});

/** A tax invoice body for a project, dated today. */
function invoiceBody(d: Dsec, projectId: string, description: string, overrides: Obj = {}): Obj {
  return {
    projectId,
    invoiceDate: todayIST(),
    expectedOn: isoDate(30),
    certifiedOn: todayIST(),
    description,
    taxableAmount: RS(100_000),
    placeOfSupply: '29',
    clientGstin: gstin(`${d.tenant.slug}:client`, '29'),
    ...overrides,
  };
}

async function issuedInvoice(d: Dsec): Promise<{ id: string; description: string; projectId: string }> {
  const project = await makeProject(d);
  const description = d.name('Running account bill 1');
  await d.must('finance', 'POST', '/api/v1/money/client-invoices', invoiceBody(d, project.id, description), 201, 'raise a tax invoice');
  const id = String(await db.value('SELECT id::text FROM finance.client_invoices WHERE tenant_id = $1 AND description = $2', [d.tenant.id, description]));
  return { id, description, projectId: project.id };
}

test('T-SEC-308 · Idempotent replay: raiseClientInvoice sent twice with the same key and body', async ({ d }) => {
  const project = await makeProject(d);
  const description = d.name('Running account bill 1');
  const result = await twice(d, d.cred('finance'), '/api/v1/money/client-invoices', invoiceBody(d, project.id, description), d.key());
  expectReplay(result, 201);
  expect(await markerCount('finance.client_invoices', d.tenant.id, description), 'one tax invoice').toBe('1');
});

test('T-SEC-309 · Idempotent replay: recordClientReceipt sent twice with the same key and body', async ({ d }) => {
  const invoice = await issuedInvoice(d);
  const body = { receivedOn: todayIST(), amount: RS(50_000), reference: d.code('RTGS', 40) };
  const result = await twice(d, d.cred('finance'), `/api/v1/money/client-invoices/${invoice.id}/receipts`, body, d.key());
  expectReplay(result, 201);
  expect(await countWhere('finance.client_receipts', 'invoice_id', invoice.id), 'one receipt').toBe('1');
});

test('T-SEC-310 · Idempotent replay: requestImprest sent twice with the same key and body', async ({ d }) => {
  const project = await makeProject(d);
  const purpose = d.name('Cash for sundry site expenses');
  const result = await twice(d, d.cred('site'), '/api/v1/siteops/imprest', imprestBody(project.id, purpose), d.key());
  expectReplay(result, 201);
  expect(await countWhere('siteops.imprest_requests', 'project_id', project.id), 'one imprest request').toBe('1');
});

test('T-SEC-311 · Idempotent replay: vendorPortalSubmitBill sent twice with the same key and body', async ({ d }) => {
  const po = await makePo(d, { state: 'approved', vendorId: d.world.vendorId });
  await acceptOrder(d.world.vendorLogin, po.id);
  const billNumber = d.code('BILL', 30);
  const body = { purchaseOrderId: po.id, billNumber, amountClaimed: RS(100_300), narrative: 'Running bill 1' };
  const result = await twice(d, d.world.vendorLogin, '/api/v1/portal/vendor/bills', body, d.key());
  expectReplay(result, 201);
  expect(await countWhere('procurement.vendor_bills', 'purchase_order_id', po.id), 'one vendor bill').toBe('1');
});

test('T-SEC-312 · Same key, different body → 422', async ({ d }) => {
  // the imprest, as the plan's steps say
  const project = await makeProject(d);
  const purpose = d.name('Cash for sundry site expenses');
  const key = d.key('imprest');
  const first = await d.call<Obj>(d.cred('site'), 'POST', '/api/v1/siteops/imprest', imprestBody(project.id, purpose, 5_000), { idempotencyKey: key });
  const second = await d.call<Obj>(d.cred('site'), 'POST', '/api/v1/siteops/imprest', imprestBody(project.id, purpose, 6_000), { idempotencyKey: key });
  expect(first.status, first.text).toBe(201);
  expect(second.status, second.text).toBe(422);
  expect(second.body).toMatchObject({ code: 'VALIDATION_FAILED', message: MISMATCH_MESSAGE });
  const rows = await db.many('SELECT amount_requested::text AS amount FROM siteops.imprest_requests WHERE project_id = $1', [project.id]);
  expect(rows, 'one request, for 5,000').toEqual([{ amount: RS(5_000) }]);

  // finance: a tax invoice, then the same key for another amount
  const invoiceProject = await makeProject(d);
  const description = d.name('Running account bill 1');
  const invoiceKey = d.key('invoice');
  const invoice = await d.call<Obj>(d.cred('finance'), 'POST', '/api/v1/money/client-invoices', invoiceBody(d, invoiceProject.id, description), { idempotencyKey: invoiceKey });
  const otherInvoice = await d.call<Obj>(d.cred('finance'), 'POST', '/api/v1/money/client-invoices', invoiceBody(d, invoiceProject.id, description, { taxableAmount: RS(120_000) }), { idempotencyKey: invoiceKey });
  expect(invoice.status, invoice.text).toBe(201);
  expect(otherInvoice.status, otherInvoice.text).toBe(422);
  expect(otherInvoice.body).toMatchObject({ code: 'VALIDATION_FAILED', message: MISMATCH_MESSAGE });
  expect(await db.many('SELECT taxable::text AS taxable FROM finance.client_invoices WHERE tenant_id = $1 AND description = $2', [d.tenant.id, description]), 'one invoice, for 1,00,000').toEqual([{ taxable: RS(100_000) }]);

  // the vendor: a bill, then the same key for another amount
  const po = await makePo(d, { state: 'approved', vendorId: d.world.vendorId });
  await acceptOrder(d.world.vendorLogin, po.id);
  const billKey = d.key('bill');
  const billNumber = d.code('BILL', 30);
  const bill = await d.call<Obj>(d.world.vendorLogin, 'POST', '/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber, amountClaimed: RS(100_300), narrative: 'Running bill 1' }, { idempotencyKey: billKey });
  const otherBill = await d.call<Obj>(d.world.vendorLogin, 'POST', '/api/v1/portal/vendor/bills', { purchaseOrderId: po.id, billNumber, amountClaimed: RS(50_000), narrative: 'Running bill 1' }, { idempotencyKey: billKey });
  expect(bill.status, bill.text).toBe(201);
  expect(otherBill.status, otherBill.text).toBe(422);
  expect(otherBill.body).toMatchObject({ code: 'VALIDATION_FAILED', message: MISMATCH_MESSAGE });
  expect(await db.many('SELECT amount_claimed::text AS amount FROM procurement.vendor_bills WHERE purchase_order_id = $1', [po.id]), 'one bill, for 1,00,300').toEqual([{ amount: RS(100_300) }]);
});

test('T-SEC-313 · Same key, two principals → independent', async ({ d }) => {
  const project = await makeProject(d);
  const purpose = d.name('Cash for sundry site expenses');
  const key = d.key();
  const body = imprestBody(project.id, purpose);
  const a = await d.call<Obj>(d.cred('site'), 'POST', '/api/v1/siteops/imprest', body, { idempotencyKey: key });
  const b = await d.call<Obj>(d.world.site2, 'POST', '/api/v1/siteops/imprest', body, { idempotencyKey: key });
  expect(a.status, a.text).toBe(201);
  expect(b.status, b.text).toBe(201);
  expect(a.headers.get('idempotent-replayed'), 'A is not a replay').toBeNull();
  expect(b.headers.get('idempotent-replayed'), "B is not answered with A's response").toBeNull();
  expect(b.text, 'B has its own response').not.toBe(a.text);
  const rows = await db.many('SELECT id::text AS id, requested_by::text AS by FROM siteops.imprest_requests WHERE project_id = $1 ORDER BY requested_by', [project.id]);
  const siteA = await principalId(d, 'site');
  const siteB = await principalId(d, d.world.site2);
  expect(rows.map((r) => r['by']).sort(), "two rows, each the requester's own").toEqual([siteA, siteB].sort());
  expect(rows.map((r) => r['id']).sort(), 'and each answer names its own row').toEqual([idOf(a.body), idOf(b.body)].sort());
});

test('T-SEC-314 · Same key, two tenants → independent', async ({ d }, testInfo) => {
  const other = await ownTenant(d.testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout, { roles: ['admin', 'manager', 'site'] });
  const key = d.key();
  const purpose = d.name('Cash for sundry site expenses');
  const projectOne = await makeProject(d);
  const projectTwo = await makeProject(other);
  const one = await d.call<Obj>(d.cred('site'), 'POST', '/api/v1/siteops/imprest', imprestBody(projectOne.id, purpose), { idempotencyKey: key });
  const two = await other.call<Obj>(other.cred('site'), 'POST', '/api/v1/siteops/imprest', imprestBody(projectTwo.id, purpose), { idempotencyKey: key });
  expect(one.status, one.text).toBe(201);
  expect(two.status, two.text).toBe(201);
  expect(two.headers.get('idempotent-replayed'), "tenant 2 is not answered from tenant 1's key").toBeNull();
  expect(await countWhere('siteops.imprest_requests', 'project_id', projectOne.id), 'one row in tenant 1').toBe('1');
  expect(await countWhere('siteops.imprest_requests', 'project_id', projectTwo.id), 'one row in tenant 2').toBe('1');
});

test('T-SEC-315 · Same key in flight → 409', async ({ d }) => {
  const site = d.cred('site');
  // 1) A claim left in flight. Since RPT-D-1 a running request's claim is invisible and the lock answers for it (the isolation
  // suite holds that lock); a committed one is what a marker from before that looks like, and it is still honoured until
  // abandoned. Planted, so the answer to the real request is deterministic. The hash is sha256 of "<method>\n<path>\n<raw body>".
  const project = await makeProject(d);
  const purpose = d.name('Cash for sundry site expenses');
  const body = imprestBody(project.id, purpose);
  const key = d.key('claimed');
  const path = '/api/v1/siteops/imprest';
  await sqlFixture(
    'an in-flight idempotency claim: no route leaves one open for the length of a test',
    d.tenant.id,
    `INSERT INTO tenancy.idempotency_keys (tenant_id, principal_id, key, request_hash, state) VALUES ($1, $2::uuid, $3, $4, 'in_flight')`,
    [await principalId(d, site), key, sha(`POST\n${path}\n${JSON.stringify(body)}`)],
  );
  const refused = await d.call<Obj>(site, 'POST', path, body, { idempotencyKey: key });
  expect(refused.status, refused.text).toBe(409);
  expect(refused.body).toMatchObject({ code: 'CONFLICT', message: IN_FLIGHT_MESSAGE });
  expect(await countWhere('siteops.imprest_requests', 'project_id', project.id), 'the refused request wrote nothing').toBe('0');

  // 2) Two identical requests fired together, as the plan says. Whichever arrives second is either still in flight
  // (409) or finds the first done (its replay): never a second row.
  const project2 = await makeProject(d);
  const body2 = imprestBody(project2.id, d.name('Cash for sundry site expenses'));
  const key2 = d.key('together');
  const [x, y] = await Promise.all([
    d.call<Obj>(site, 'POST', path, body2, { idempotencyKey: key2 }),
    d.call<Obj>(site, 'POST', path, body2, { idempotencyKey: key2 }),
  ]);
  const answers = [x, y].sort((p, q) => p.status - q.status);
  expect(answers[0]?.status, 'one request is processed').toBe(201);
  expect([201, 409], 'the other is refused as in flight, or replays the first').toContain(answers[1]?.status);
  if (answers[1]?.status === 409) expect(answers[1].body).toMatchObject({ code: 'CONFLICT', message: IN_FLIGHT_MESSAGE });
  else expect(answers[1]?.headers.get('idempotent-replayed')).toBe('true');
  expect(await countWhere('siteops.imprest_requests', 'project_id', project2.id), 'one row').toBe('1');
});

test('T-SEC-316 · Malformed keys → 400', async ({ d }) => {
  const project = await makeProject(d);
  const purpose = d.name('Cash for sundry site expenses');
  const keys: Array<[string, string]> = [
    ['7 characters', 'abcdefg'],
    ['101 characters', 'k'.repeat(101)],
    ['a space', 'has a space1'],
  ];
  for (const [label, key] of keys) {
    const res = await d.call<Obj>(d.cred('site'), 'POST', '/api/v1/siteops/imprest', imprestBody(project.id, purpose), { idempotencyKey: key });
    expect(res.status, `${label}: ${res.text.slice(0, 200)}`).toBe(400);
    expect(res.body, label).toMatchObject({ code: 'VALIDATION_FAILED', message: KEY_MESSAGE });
  }
  expect(await countWhere('siteops.imprest_requests', 'project_id', project.id), 'nothing was written').toBe('0');
  expect(await db.value(`SELECT count(*)::int FROM tenancy.idempotency_keys WHERE tenant_id = $1 AND key = ANY($2::text[])`, [d.tenant.id, keys.map((k) => k[1])]), 'and no claim was recorded').toBe(0);
});

test('T-SEC-317 · A refused keyed request is not cached', async ({ d }) => {
  const project = await makeProject(d);
  const description = d.name('Running account bill 1');
  const key = d.key();
  const refused = await d.call<Obj>(d.cred('finance'), 'POST', '/api/v1/money/client-invoices', invoiceBody(d, project.id, description, { placeOfSupply: 'KA' }), { idempotencyKey: key });
  expect(refused.status, refused.text).toBe(400);
  // the refusal names its field since 4fb76a6 (cluster 4), as every refusal of a body does
  expect(refused.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'A place of supply is a two-digit state code, the way a GSTIN begins.' });
  expect(await markerCount('finance.client_invoices', d.tenant.id, description), 'the refused request wrote nothing').toBe('0');
  expect(await db.value(`SELECT count(*)::int FROM tenancy.idempotency_keys WHERE tenant_id = $1 AND key = $2`, [d.tenant.id, key]), 'and the key was released').toBe(0);
  const fixed = await d.call<Obj>(d.cred('finance'), 'POST', '/api/v1/money/client-invoices', invoiceBody(d, project.id, description), { idempotencyKey: key });
  expect(fixed.status, 'the corrected body is processed, not replayed as the 400').toBe(201);
  expect(fixed.headers.get('idempotent-replayed')).toBeNull();
  expect(await markerCount('finance.client_invoices', d.tenant.id, description), 'one tax invoice').toBe('1');
});

// 318-322: no key at all. `idempotency.ts:46` does nothing without a key, so the typed web client's key is the only
// guard a money create has (SEC-NEW-01, S-32).

test('T-SEC-318 · Keyless double POST: raiseClientInvoice creates two tax invoices', async ({ d }) => {
  // ADR-0017 (`docs/adr/0017-idempotency-keys-on-creates.md`, Consequences): the key is optional on the wire, and a
  // caller that sends none gets two records: "the server cannot tell a retry from a second request without one". The
  // plan's suspect S-32 is refuted by that decision; the row asserts the decided behaviour.
  const project = await makeProject(d);
  const description = d.name('Running account bill 1');
  const body = invoiceBody(d, project.id, description);
  const first = await d.call<Obj>(d.cred('finance'), 'POST', '/api/v1/money/client-invoices', body);
  const second = await d.call<Obj>(d.cred('finance'), 'POST', '/api/v1/money/client-invoices', body);
  expect(first.status, first.text).toBe(201);
  expect(second.status, second.text).toBe(201);
  expect(second.body['id'], 'a second invoice').not.toBe(first.body['id']);
  expect(await markerCount('finance.client_invoices', d.tenant.id, description), 'two tax invoices').toBe('2');
});

test('T-SEC-319 · Keyless double POST: recordClientReceipt records two receipts', async ({ d }) => {
  // ADR-0017 (`docs/adr/0017-idempotency-keys-on-creates.md`, Consequences): the key is optional on the wire, and a
  // caller that sends none gets two records: "the server cannot tell a retry from a second request without one". The
  // plan's suspect S-32 is refuted by that decision; the row asserts the decided behaviour.
  const invoice = await issuedInvoice(d);
  const body = { receivedOn: todayIST(), amount: RS(10_000), reference: d.code('RTGS', 40) };
  const first = await d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/money/client-invoices/${invoice.id}/receipts`, body);
  const second = await d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/money/client-invoices/${invoice.id}/receipts`, body);
  expect(first.status, first.text).toBe(201);
  expect(second.status, second.text).toBe(201);
  expect(await countWhere('finance.client_receipts', 'invoice_id', invoice.id), 'two receipts').toBe('2');
});

test('T-SEC-320 · Keyless double POST: requestImprest creates two requests', async ({ d }) => {
  // ADR-0017 (`docs/adr/0017-idempotency-keys-on-creates.md`, Consequences): the key is optional on the wire, and a
  // caller that sends none gets two records: "the server cannot tell a retry from a second request without one". The
  // plan's suspect S-32 is refuted by that decision; the row asserts the decided behaviour.
  const project = await makeProject(d);
  const body = imprestBody(project.id, d.name('Cash for sundry site expenses'));
  const first = await d.call<Obj>(d.cred('site'), 'POST', '/api/v1/siteops/imprest', body);
  const second = await d.call<Obj>(d.cred('site'), 'POST', '/api/v1/siteops/imprest', body);
  expect(first.status, first.text).toBe(201);
  expect(second.status, second.text).toBe(201);
  expect(await countWhere('siteops.imprest_requests', 'project_id', project.id), 'two requests').toBe('2');
});

test('T-SEC-321 · Keyless double POST: payBill is still single (state guard)', async ({ d }) => {
  const bill = await makeAcknowledgedBill(d);
  const body = { paidOn: todayIST(), reference: d.code('NEFT', 40) };
  const first = await d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/money/bills/${bill.id}/pay`, body);
  const second = await d.call<Obj>(d.cred('finance'), 'POST', `/api/v1/money/bills/${bill.id}/pay`, body);
  expect(first.status, first.text).toBe(201);
  expect(second.status, second.text).toBe(409);
  expect(second.body).toMatchObject({ code: 'CONFLICT', message: PAID_MESSAGE });
  expect(await countWhere('finance.vendor_payments', 'bill_id', bill.id), 'one payment').toBe('1');
  expect(await db.value('SELECT count(DISTINCT number)::int FROM finance.vendor_payments WHERE bill_id = $1', [bill.id]), 'one voucher number').toBe(1);
});

test('T-SEC-322 · Keyless double POST: vendor bill with the same number is refused', async ({ d }) => {
  const po = await makePo(d, { state: 'approved', vendorId: d.world.vendorId });
  await acceptOrder(d.world.vendorLogin, po.id);
  const billNumber = d.code('BILL', 30);
  const body = { purchaseOrderId: po.id, billNumber, amountClaimed: RS(100_300), narrative: 'Running bill 1' };
  const first = await d.call<Obj>(d.world.vendorLogin, 'POST', '/api/v1/portal/vendor/bills', body);
  const second = await d.call<Obj>(d.world.vendorLogin, 'POST', '/api/v1/portal/vendor/bills', body);
  expect(first.status, first.text).toBe(201);
  expect(second.status, second.text).toBe(409);
  expect(second.body).toMatchObject({ code: 'CONFLICT', message: `you have already submitted bill ${billNumber}` });
  expect(await countWhere('procurement.vendor_bills', 'purchase_order_id', po.id), 'one bill').toBe('1');
});

// 323-328: a create the contracts do not mark `idempotent`. The key is ignored there (the middleware only acts on a
// marked route), so the same key and body is a second record. RPT-F-5.

/**
 * Rows 323-327, one shape. The key is ignored on a route the contracts do not mark `idempotent` (the middleware only
 * acts on a marked route), so the repeat is processed afresh and not replayed. Plan deviation: the plan says the
 * symptom is "two rows". On these five routes a natural key (one retention per order, a change-order number, a vendor
 * code, a contract number) turns the second request into a 409, so no second row is written: what is wrong today is
 * that the repeat is refused with a conflict instead of answered with the first answer. The fixed branch is the plan's.
 */
async function ignoredKey(result: Twice, rows: string, refusal: { status: number; code: string; message: string }, row: string): Promise<void> {
  await bug('RPT-F-5', {
    symptom: async () => {
      expect(result.first.status, result.first.text).toBe(201);
      expect(result.second.status, result.second.text).toBe(refusal.status);
      expect(result.second.body).toMatchObject({ code: refusal.code, message: refusal.message });
      expect(result.second.headers.get('idempotent-replayed'), 'the key was ignored: not a replay').toBeNull();
      expect(rows, `${row}: one row (a uniqueness rule refused the repeat)`).toBe('1');
    },
    fixed: async () => {
      expectReplay(result, 201);
      expect(rows, row).toBe('1');
    },
  });
}

test('T-SEC-323 · Not idempotent: recordRetention double-submitted with the same key creates two', { tag: ['@bug'] }, async ({ d }) => {
  const po = await makePo(d, { state: 'approved' });
  // finance holds `approve_payment`, which recording retention needs (RPT-B-1): the double submission is under test
  const result = await twice(d, d.cred('finance'), '/api/v1/purchase-orders/retention', { purchaseOrderId: po.id, retentionRateBp: 1000 }, d.key());
  await ignoredKey(result, await countWhere('procurement.retention_holdings', 'purchase_order_id', po.id), { status: 409, code: 'CONFLICT', message: 'retention is already recorded against that purchase order' }, 'one retention holding');
});

test('T-SEC-324 · Not idempotent: createChangeOrder double-submitted with the same key creates two', { tag: ['@bug'] }, async ({ d }) => {
  const project = await makeProject(d);
  const number = d.code('CO', 30);
  const result = await twice(d, d.cred('proc'), `/api/v1/projects/${project.id}/change-orders`, { projectId: project.id, number, title: 'Additional scope, partitions', costImpact: RS(120_000) }, d.key());
  await ignoredKey(result, await countWhere('projects.change_orders', 'project_id', project.id), { status: 409, code: 'CONFLICT', message: `this project already has a change order numbered ${number}` }, 'one change order');
});

test('T-SEC-325 · Not idempotent: createVendor double-submitted with the same key creates two', { tag: ['@bug'] }, async ({ d }) => {
  // Plan deviation: the plan posts with no code. The contract now requires `code` (a body without one is a 400), so
  // the body carries one, and the repeat meets the vendor-code rule.
  const name = d.name('Lepankar Paints');
  const code = d.code('VEN', 32);
  const result = await twice(d, d.cred('proc'), '/api/v1/purchase-orders/vendors', { name, code, gstin: gstin(name, '29', 'F'), pan: pan(name, 'F') }, d.key());
  await ignoredKey(result, await markerCount('procurement.vendors', d.tenant.id, name), { status: 409, code: 'CONFLICT', message: `This GSTIN is already ${code}, ${name}.` }, 'one vendor');
});

test('T-SEC-326 · Not idempotent: createRateContract double-submitted with the same key creates two', { tag: ['@bug'] }, async ({ d }) => {
  // Plan deviation: as 325: `number` is required, so the repeat meets the contract-number rule.
  const vendor = await makeVendor(d);
  const number = d.code('RC', 38);
  const result = await twice(d, d.cred('proc'), '/api/v1/purchase-orders/rate-contracts', { vendorId: idOf(vendor), number, title: d.name('Annual rates, partitions'), status: 'draft' }, d.key());
  await ignoredKey(result, await countWhere('procurement.rate_contracts', 'vendor_id', idOf(vendor)), { status: 400, code: 'VALIDATION_FAILED', message: `A rate contract numbered "${number}" already exists.` }, 'one rate contract');
});

test('T-SEC-327 · Not idempotent: createStockItem double-submitted with the same key creates two', { tag: ['@bug'] }, async ({ d }) => {
  // Plan deviation: as 323-326: a stock item's name is unique, so the repeat is a 409 and not a second row.
  const name = d.name('Gypsum board 12.5 mm');
  const result = await twice(d, d.cred('proc'), '/api/v1/purchase-orders/stock/items', { name, uom: 'sheet', category: 'Materials' }, d.key());
  await ignoredKey(result, await markerCount('procurement.stock_items', d.tenant.id, name), { status: 409, code: 'CONFLICT', message: `a stock item named ${name} already exists` }, 'one stock item');
});

test('T-SEC-328 · Not idempotent: requestTenantExport double-submitted with the same key creates two', { tag: ['@bug'] }, async ({ d }, testInfo) => {
  // an export of a tenant of this test's own: the operator's route changes nothing else, but the worker reads every table
  const target = await ownTenant(d.testId, (ms) => testInfo.setTimeout(ms), testInfo.timeout);
  const operator = api(PLATFORM_OPERATOR.email);
  const key = d.key();
  const path = `/platform/v1/tenants/${target.tenant.id}/exports`;
  const send = (): Promise<ApiResponse<Obj>> => operator.post<Obj>(path, {}, { idempotencyKey: key, headers: { 'x-cog-browser-address': d.address } });
  const first = await send();
  const second = await send();
  const rows = await countWhere('jobs.tenant_exports', 'tenant_id', target.tenant.id);
  await bug('RPT-F-5', {
    symptom: async () => {
      expect(first.status, first.text).toBe(202);
      expect(second.status, second.text).toBe(202);
      expect(second.headers.get('idempotent-replayed'), 'the key was ignored').toBeNull();
      expect(rows, 'two export jobs').toBe('2');
    },
    fixed: async () => {
      expect(first.status).toBe(202);
      expect(second.status).toBe(202);
      expect(second.text).toBe(first.text);
      expect(second.headers.get('idempotent-replayed')).toBe('true');
      expect(rows, 'one export job').toBe('1');
      // the same key on a different request is refused, and starts nothing (services/host/src/api/platform.ts)
      const different = await operator.post<Obj>(path, { note: 'a different request' }, { idempotencyKey: key, headers: { 'x-cog-browser-address': d.address } });
      expect(different.status, different.text).toBe(422);
      expect(different.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'This Idempotency-Key was used for a different request. Use a new key for a new request.' });
      expect(await countWhere('jobs.tenant_exports', 'tenant_id', target.tenant.id), 'still one export job').toBe('1');
    },
  });
});
