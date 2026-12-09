import { test } from '../support/fixtures';
import { idemKey, isoDate, todayIST } from '../support/ids';
import { WORLD_MS, expectNotFound, expectOwnerReads, getWorld, idOf, probe, testCtx, valOf, type Call, type World, holdWorld, releaseWorld } from './_helpers-b';
import { vendorVersion } from '../support/db';

// The shared world is held for each test, across workers (`holdWorld`): its tenants' rows are what the probes count.
test.beforeEach(async () => {
  await holdWorld(test);
});
test.afterEach(() => {
  releaseWorld();
});

/**
 * T-SEC-186 … 192: tenant isolation for the procurement and money resources.
 * B's strongest login (every default role at once, so no 403 can stand in for
 * the isolation) calls each route with A's ids. See `_helpers-b.ts` for what a
 * 404 has to prove here.
 */

let w: World;

test.beforeAll(async () => {
  test.setTimeout(WORLD_MS);
  w = await getWorld();
});

const PO = '/api/v1/purchase-orders';

function line(description: string): Record<string, unknown> {
  return { description, hsnSac: '6809', quantityWhole: 3, quantityMillionths: 0, unitRate: '120000', gstRate: 1800 };
}

async function run(tables: readonly string[], calls: readonly Call[], reads: readonly string[] = []): Promise<void> {
  const ctx = testCtx();
  if (reads.length > 0) await expectOwnerReads(ctx, w, reads);
  const r = await probe(w, ctx, tables, calls);
  expectNotFound(w, r, calls.map((c) => c.label));
}

test("T-SEC-186 · Tenant isolation, purchase order: B cannot read, change or delete A's by id", async () => {
  const po = idOf(w.a, 'po2');
  const v = Number(valOf(w.a, 'po2Version'));
  await run(
    ['procurement.purchase_orders', 'procurement.purchase_order_lines', 'workflow.approval_history', 'jobs.document_renders'],
    [
      { label: 'GET /:id', method: 'GET', path: `${PO}/${po}` },
      { label: 'GET /:id/lines', method: 'GET', path: `${PO}/${po}/lines` },
      { label: 'GET /:id/approval-steps', method: 'GET', path: `${PO}/${po}/approval-steps` },
      { label: 'GET /:id/document', method: 'GET', path: `${PO}/${po}/document` },
      { label: 'PATCH /:id', method: 'PATCH', path: `${PO}/${po}`, body: { number: 'PO-ISO-B', vendorId: idOf(w.b, 'vendor'), lines: [line('B edit')], expectedVersion: v } },
      { label: 'PATCH /:id/number', method: 'PATCH', path: `${PO}/${po}/number`, body: { number: 'PO-ISO-B-2', expectedVersion: v } },
      { label: 'POST /:id/submit', method: 'POST', path: `${PO}/${po}/submit`, body: { expectedVersion: v } },
      { label: 'POST /:id/approve', method: 'POST', path: `${PO}/${po}/approve`, body: {} },
      { label: 'POST /:id/decline', method: 'POST', path: `${PO}/${po}/decline`, body: { remarks: "B declines A's order" } },
      { label: 'POST /:id/document', method: 'POST', path: `${PO}/${po}/document` },
    ],
    [`${PO}/${po}`, `${PO}/${po}/lines`, `${PO}/${po}/approval-steps`],
  );
});

test("T-SEC-187 · Tenant isolation, vendor: B cannot read, change or delete A's by id", async () => {
  const vendor = idOf(w.a, 'vendor');
  await run(
    ['procurement.vendors', 'procurement.transporter_declarations'],
    [
      { label: 'GET /vendors/:id', method: 'GET', path: `${PO}/vendors/${vendor}` },
      { label: 'PATCH /vendors/:id', method: 'PATCH', path: `${PO}/vendors/${vendor}`, body: { name: "B renames A's vendor", code: 'ISO-B-V', status: 'inactive', expectedVersion: 1 } },
      { label: 'DELETE /vendors/:id', method: 'DELETE', path: `${PO}/vendors/${vendor}` },
      { label: 'PUT /vendors/:id/tds-profile', method: 'PUT', path: `${PO}/vendors/${vendor}/tds-profile`, body: { expectedVersion: await vendorVersion(vendor), tdsSection: null, tdsPayeeClass: null, panInoperative: false, constitution: null } },
      { label: 'GET /vendors/:id/transporter-declarations', method: 'GET', path: `${PO}/vendors/${vendor}/transporter-declarations` },
      {
        label: 'POST /vendors/:id/transporter-declarations',
        method: 'POST',
        path: `${PO}/vendors/${vendor}/transporter-declarations`,
        body: { financialYear: '2026-27', declaredOn: todayIST(), goodsCarriageConfirmed: true, evidenceDocumentId: idOf(w.a, 'document') },
      },
    ],
    [`${PO}/vendors/${vendor}`, `${PO}/vendors/${vendor}/transporter-declarations`],
  );
});

test("T-SEC-188 · Tenant isolation, rate contract: B cannot read, change or delete A's by id", async () => {
  const rc = idOf(w.a, 'rateContract');
  await run(
    ['procurement.rate_contracts', 'procurement.rate_contract_items'],
    [
      { label: 'GET /rate-contracts/:id', method: 'GET', path: `${PO}/rate-contracts/${rc}` },
      {
        label: 'PUT /rate-contracts/:id',
        method: 'PUT',
        path: `${PO}/rate-contracts/${rc}`,
        body: {
          number: 'RC-ISO-B',
          title: "B rewrites A's rates",
          status: 'active',
          items: [{ tradeCode: 'MEP', description: 'conduit', uom: 'm', contractRate: '1', validFrom: isoDate(-30), validTo: isoDate(300) }],
        },
      },
      { label: 'DELETE /rate-contracts/:id', method: 'DELETE', path: `${PO}/rate-contracts/${rc}` },
    ],
    [`${PO}/rate-contracts/${rc}`],
  );
});

test("T-SEC-189 · Tenant isolation, stock location and receipt: B cannot read, change or delete A's by id", async () => {
  await run(
    ['procurement.stock_locations', 'procurement.stock_movements'],
    [
      { label: 'POST /stock/locations/:id/retire', method: 'POST', path: `${PO}/stock/locations/${idOf(w.a, 'stockLocation')}/retire` },
      { label: 'POST /stock/receipts/:movementId/check-in', method: 'POST', path: `${PO}/stock/receipts/${idOf(w.a, 'receipt')}/check-in` },
    ],
  );
});

test("T-SEC-190 · Tenant isolation, vendor bill: B cannot read, change or delete A's by id", async () => {
  const bill = idOf(w.a, 'bill');
  await run(
    ['procurement.vendor_bills', 'finance.vendor_payments'],
    [
      { label: 'POST /bills/:id/acknowledge', method: 'POST', path: `${PO}/bills/${bill}/acknowledge`, body: { taxableAmount: '5000000', gstAmount: '900000', dueOn: isoDate(30) } },
      { label: 'POST /money/bills/:id/pay', method: 'POST', path: `/api/v1/money/bills/${bill}/pay`, body: { paidOn: todayIST(), reference: 'NEFT ISO-B' }, key: idemKey("T-SEC-190") },
    ],
  );
});

test("T-SEC-191 · Tenant isolation, retention holding: B cannot read, change or delete A's by id", async () => {
  await run(
    ['procurement.retention_holdings', 'finance.vendor_payments'],
    [
      {
        label: 'POST /money/retention/:id/release',
        method: 'POST',
        path: `/api/v1/money/retention/${idOf(w.a, 'retention')}/release`,
        body: { releasedOn: todayIST(), reference: 'NEFT ISO-B RET' },
        key: idemKey("T-SEC-191"),
      },
    ],
  );
});

test("T-SEC-192 · Tenant isolation, client invoice: B cannot read, change or delete A's by id", async () => {
  const invoice = idOf(w.a, 'invoice');
  await run(
    ['finance.client_invoices', 'finance.client_receipts'],
    [
      {
        label: 'POST /money/client-invoices/:id/receipts',
        method: 'POST',
        path: `/api/v1/money/client-invoices/${invoice}/receipts`,
        body: { receivedOn: todayIST(), amount: '1000000', reference: 'UTR ISO-B' },
        key: idemKey("T-SEC-192r"),
      },
      { label: 'POST /money/client-invoices/:id/cancel', method: 'POST', path: `/api/v1/money/client-invoices/${invoice}/cancel`, body: { reason: "B cancels A's invoice" }, key: idemKey("T-SEC-192c") },
    ],
  );
});
