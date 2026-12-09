import { runRow, test } from './_helpers-a';
import './_rows-a-portal-orders';

/** The tests of the rows in `_rows-a-portal-orders.ts` (plan 70, section (a)): the bodies live there so the route audit (T-SEC-134) can run them too. */

test('T-SEC-001 · POST /portal/vendor/orders/:orderId/acceptance: the vendor login accepts its own order; zero-role, staff admin and a client login are refused', async ({ sec }) => runRow('T-SEC-001', sec));

test('T-SEC-002 · POST /portal/vendor/bills: the vendor login bills its own order; zero-role, staff admin and a client login are refused', async ({ sec }) => runRow('T-SEC-002', sec));

// The plan has bug:CF-PTL-01: the allowed call answers 500 today (the decided change order carries a BigInt the portal route cannot
// serialise, and the decision rolls back), asserted through bug('CF-PTL-01'); once fixed it must answer 200 and the row must read
// approved, decided by the signatory. The refusals are asserted as planned.
test('T-SEC-003 · POST /portal/client/projects/:projectId/variations/:changeOrderId/decide: the client login decides on its own project; zero-role, staff admin and a vendor login are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-003', sec));

test('T-SEC-004 · POST /purchase-orders/price: procurement prices an order; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-004', sec));

test('T-SEC-005 · POST /purchase-orders: procurement raises an order; zero-role and the accountant are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-005', sec));

test('T-SEC-006 · PATCH /purchase-orders/:id: procurement edits a draft; zero-role and the accountant are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-006', sec));

test('T-SEC-007 · PATCH /purchase-orders/:id/number: procurement renumbers a draft; zero-role and the accountant are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-007', sec));

test('T-SEC-008 · POST /purchase-orders/rate-contracts: procurement raises a contract; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-008', sec));

test('T-SEC-009 · PUT /purchase-orders/rate-contracts/:contractId: procurement edits a contract; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-009', sec));

test('T-SEC-010 · DELETE /purchase-orders/rate-contracts/:contractId: procurement deletes a contract; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-010', sec));

test('T-SEC-011 · POST /purchase-orders/vendors: procurement registers a vendor; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-011', sec));

test('T-SEC-012 · PATCH /purchase-orders/vendors/:vendorId: procurement edits a vendor; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-012', sec));

test('T-SEC-013 · PUT /purchase-orders/vendors/:vendorId/tds-profile: the accountant sets a TDS profile; zero-role and procurement are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-013', sec));

test('T-SEC-014 · DELETE /purchase-orders/vendors/:vendorId: procurement deletes a vendor with no orders; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-014', sec));

test('T-SEC-015 · POST /purchase-orders/vendors/:vendorId/transporter-declarations: the accountant records a declaration; zero-role and procurement are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-015', sec));

// The plan has bug:CF-RG-04: the symptom is the old accepted write, and CF-RG-04 is fixed (not in OPEN_BUGS), so the fixed branch
// (403 in the guard's words, nothing registered) runs.
test('T-SEC-016 · POST /purchase-orders/stock/locations: the administrator registers a location; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-016', sec));

// As T-SEC-016: bug:CF-RG-04, fixed.
test('T-SEC-017 · POST /purchase-orders/stock/locations/:locationId/retire: the administrator retires a location; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-017', sec));

test('T-SEC-018 · POST /purchase-orders/stock/items: procurement creates a stock item; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-018', sec));

test('T-SEC-019 · POST /purchase-orders/stock/receipts: procurement receives stock; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-019', sec));

test('T-SEC-020 · POST /purchase-orders/stock/receipts/:movementId/check-in: procurement checks a receipt in; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-020', sec));

test('T-SEC-021 · POST /purchase-orders/stock/issues: procurement issues stock; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-021', sec));

test('T-SEC-022 · POST /purchase-orders/stock/transfers: procurement transfers stock; zero-role and the narrow role are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-022', sec));

test('T-SEC-023 · POST /purchase-orders/bills/:billId/acknowledge: procurement acknowledges a vendor bill; zero-role and finance are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-023', sec));

test('T-SEC-024 · POST /purchase-orders/retention: procurement records retention on an approved order; zero-role and finance are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-024', sec));

test('T-SEC-025 · POST /purchase-orders/:id/document: procurement requests the order PDF; zero-role and sales are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-025', sec));

test('T-SEC-026 · POST /purchase-orders/:id/submit: procurement submits a draft; zero-role and the accountant are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-026', sec));

test('T-SEC-027 · POST /purchase-orders/:id/approve: the chain stage role (finance) approves an order raised by procurement; zero-role and the requester are refused', async ({ sec }) => runRow('T-SEC-027', sec));

test('T-SEC-028 · POST /purchase-orders/:id/decline: the chain stage role (finance) declines an order raised by procurement; zero-role and the requester are refused', async ({ sec }) => runRow('T-SEC-028', sec));

test('T-SEC-029 · POST /purchase-orders/from-boq: procurement raises an order from a BOQ; zero-role and the accountant are refused', { tag: ['@bug'] }, async ({ sec }) => runRow('T-SEC-029', sec));
