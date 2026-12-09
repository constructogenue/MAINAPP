import { randomUUID } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import { expectOwnBucket } from '../security/_helpers-b';
import {
  PORTAL,
  TWO_LINES,
  acceptanceRows,
  accepted,
  answer,
  billBody,
  billsOf,
  billsOfOrder,
  expectApiNotThrottled,
  issued,
  issuedMany,
  makeVendor,
  orderIn,
  ownTenantOnce,
  paidBill,
  payable,
  portalOrders,
  sendBillApi,
  setCompanyProfile,
  testAddress,
  vendorSide,
  PROVISION,
  workerTenant,
} from './_helpers';

/**
 * T-VP-012 to 016, 018 and 019: the vendor portal's API narrows everything to the caller's own vendor, and says
 * nothing about what exists elsewhere.
 *
 * T-VP-014, 015, 018: a write about another vendor's, another tenant's or a nonexistent order is answered 404 "Not
 * here.", as the lines read answers for the same ids. The 409 "that order was not issued to you" the plan once listed
 * was CF-RG-41's Actual; the rows run through `bug('CF-RG-41')`, the 409 as the symptom and the 404 as the fixed branch.
 */

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await workerTenant();
});

const NOT_ISSUED = 'that order was not issued to you';
const crossTenant = ownTenantOnce('vp-x', ['admin', 'proc', 'finance']);

test('T-VP-012 · Vendor A\'s order list holds only vendor A\'s orders', async ({ testId }) => {
  const va = await vendorSide(testId, 'a');
  const tenant = va.tenant;
  const vb = await vendorSide(testId, 'b', 1);
  await expectApiNotThrottled();
  // the per-test address is believed by the API: a refused call is charged to its own bucket
  await expectOwnBucket(testAddress());
  const aOrders = await issuedMany(va, 3, false);
  const bOrders = await issuedMany(vb, 2, false);
  const listed = await portalOrders(va.api);
  const mine = (
    await db.many(`SELECT id::text AS id FROM procurement.purchase_orders WHERE tenant_id = $1 AND vendor_id = $2`, [tenant.id, va.vendor.id])
  ).map((r) => String(r['id']));
  expect(mine).toHaveLength(3);
  expect(listed.items.map((o) => o.id).sort()).toEqual(mine.sort());
  expect(listed.items.map((o) => o.id).sort()).toEqual(aOrders.map((o) => o.id).sort());
  for (const b of bOrders) expect(listed.items.map((o) => o.id)).not.toContain(b.id);
  expect(listed.count).toBe(3);
  // nothing statutory or internal is on the surface: no key of any item names tds, retention, net, cost or margin
  const keys = [...new Set(listed.items.flatMap((o) => Object.keys(o)))];
  // the exact key list: CF-RG-45's fix did not change it, so it holds whether or not that ID is open (it was guarded by isOpen)
  expect(keys.sort()).toEqual(['acceptance', 'createdAt', 'gross', 'gst', 'id', 'number', 'state', 'taxable']);
  for (const key of keys) expect(key.toLowerCase()).not.toMatch(/tds|retention|net|cost|margin/);
});

test('T-VP-013 · Reading another vendor\'s order lines is not found, and says nothing about existence', async ({ testId }) => {
  const va = await vendorSide(testId, 'a');
  const vb = await vendorSide(testId, 'b', 1);
  const theirs = await issued(vb);
  await expectApiNotThrottled();
  // the same call for VB's own login reads the lines: the 404 below is about VA, not about the route
  const own = await vb.api.get<{ items: unknown[] }>(`${PORTAL}/orders/${theirs.id}/lines`);
  expect(own.status).toBe(200);
  expect(own.body.items).toHaveLength(2);
  const answers = [];
  for (const id of [theirs.id, randomUUID(), 'abc']) {
    const res = await va.api.get<{ code: string; message: string; requestId: string }>(`${PORTAL}/orders/${id}/lines`);
    expect(res.status, id).toBe(404);
    answers.push({ code: res.body.code, message: res.body.message });
  }
  expect(answers).toEqual(Array(3).fill({ code: 'NOT_FOUND', message: 'Not here.' }));
});

test('T-VP-014 · E4: accepting another vendor\'s order is refused, and the answer is the same as for an order that does not exist', { tag: ['@bug'] }, async ({ testId }) => {
  const va = await vendorSide(testId, 'a');
  const tenant = va.tenant;
  const vb = await vendorSide(testId, 'b', 1);
  const theirs = await issued(vb);
  await expectApiNotThrottled();
  const real = await answer(va.api, theirs.id, 'accepted');
  const nobody = await answer(va.api, randomUUID(), 'accepted');
  expect(await acceptanceRows(tenant, theirs.id)).toEqual([]);
  const same = (r: typeof real) => ({ status: r.status, code: (r.body as unknown as { code: string }).code, message: (r.body as unknown as { message: string }).message });
  expect(same(real)).toEqual(same(nobody));
  await bug('CF-RG-41', {
    symptom: async () => {
      expect(same(real)).toEqual({ status: 409, code: 'CONFLICT', message: NOT_ISSUED });
    },
    fixed: async () => {
      expect(same(real)).toEqual({ status: 404, code: 'NOT_FOUND', message: 'Not here.' });
    },
  });
  expect(await acceptanceRows(tenant, theirs.id)).toEqual([]);
  // VB's own login answers the same order, so the refusals above were about ownership and not about the order
  expectStatus(await answer(vb.api, theirs.id, 'accepted'), 201, 'VB accepts its own order');
  expect((await acceptanceRows(tenant, theirs.id)).map((r) => r.vendorId)).toEqual([vb.vendor.id]);
});

test('T-VP-015 · A bill against another vendor\'s order is refused, with no existence oracle', { tag: ['@bug'] }, async ({ testId }) => {
  const va = await vendorSide(testId, 'a');
  const tenant = va.tenant;
  const vb = await vendorSide(testId, 'b', 1);
  // accepted, so VB's own bill below stays billable whatever CF-PTL-03's fix demands of an order
  const theirs = await accepted(vb);
  await expectApiNotThrottled();
  const real = await sendBillApi(va.api, billBody(theirs.id, 'PDE/RA/01', '11800000'));
  const nobody = await sendBillApi(va.api, billBody(randomUUID(), 'PDE/RA/01', '11800000'));
  const same = (r: typeof real) => ({ status: r.status, code: (r.body as unknown as { code: string }).code, message: (r.body as unknown as { message: string }).message });
  expect(same(real)).toEqual(same(nobody));
  await bug('CF-RG-41', {
    symptom: async () => {
      expect(same(real)).toEqual({ status: 409, code: 'CONFLICT', message: NOT_ISSUED });
    },
    fixed: async () => {
      expect(same(real)).toEqual({ status: 404, code: 'NOT_FOUND', message: 'Not here.' });
    },
  });
  expect(await billsOfOrder(tenant, theirs.id)).toEqual([]);
  expect(await billsOf(tenant, va.vendor.id)).toEqual([]);
  // VB, who holds the order, can bill it with the same number: the refusal was about ownership
  expectStatus(await sendBillApi(vb.api, billBody(theirs.id, 'PDE/RA/01', '11800000')), 201, 'VB bills its own order');
  expect((await billsOfOrder(tenant, theirs.id)).map((b) => b.vendorId)).toEqual([vb.vendor.id]);
});

test('T-VP-016 · Bills and payments are narrowed to the caller\'s vendor', async ({ testId }) => {
  await payable(await workerTenant());
  const va = await vendorSide(testId, 'a');
  const tenant = va.tenant;
  const vb = await vendorSide(testId, 'b', 1);
  await setCompanyProfile(va);
  await setCompanyProfile(vb);
  const split = { taxable: '10000000', gst: '1800000' };
  const a = await paidBill(va, (await accepted(va)).id, 'PDE/RA/16', split, `UTR ${testId} A`);
  const b = await paidBill(vb, (await accepted(vb)).id, 'STH/RA/16', split, `UTR ${testId} B`);
  await expectApiNotThrottled();
  const bills = await va.api.get<{ items: Array<{ id: string }>; count: number }>(`${PORTAL}/bills?limit=200`);
  expect(bills.status).toBe(200);
  const dbBills = (await billsOf(tenant, va.vendor.id)).map((x) => x.id);
  expect(dbBills).toEqual([a.id]);
  expect(bills.body.items.map((x) => x.id)).toEqual(dbBills);
  expect(bills.body.count).toBe(1);
  expect(bills.body.items.map((x) => x.id)).not.toContain(b.id);
  const payments = await va.api.get<{ items: Array<{ id: string }>; count: number }>(`${PORTAL}/payments?limit=200`);
  expect(payments.status).toBe(200);
  const dbPayments = (
    await db.many(`SELECT id::text AS id FROM finance.vendor_payments WHERE tenant_id = $1 AND vendor_id = $2`, [tenant.id, va.vendor.id])
  ).map((r) => String(r['id']));
  expect(dbPayments).toEqual([a.paymentId]);
  expect(payments.body.items.map((x) => x.id)).toEqual(dbPayments);
  expect(payments.body.count).toBe(1);
  expect(payments.body.items.map((x) => x.id)).not.toContain(b.paymentId);
});

test('T-VP-018 · Cross-tenant: an order id from another tenant', { tag: ['@bug'] }, async ({ testId }) => {
  test.setTimeout(PROVISION + 60_000); // may be the first to provision the other tenant
  const other = await crossTenant();
  const va = await vendorSide(testId, 'a');
  const tenant = va.tenant;
  const foreignVendor = await makeVendor(other, testId, 'Sthambhan Steel Fabricators', { state: '29', key: 'x' });
  const foreign = await orderIn(other, 'approved', { vendorId: foreignVendor.id, lines: TWO_LINES });
  await expectApiNotThrottled();
  const lines = await va.api.get<{ code: string; message: string }>(`${PORTAL}/orders/${foreign.id}/lines`);
  expect(lines.status).toBe(404);
  expect(lines.body).toMatchObject({ code: 'NOT_FOUND', message: 'Not here.' });
  const accept = await answer(va.api, foreign.id, 'accepted');
  const bill = await sendBillApi(va.api, billBody(foreign.id, 'PDE/RA/18', '11800000'));
  const shape = (r: { status: number; body: unknown }) => ({ status: r.status, code: (r.body as { code: string }).code, message: (r.body as { message: string }).message });
  await bug('CF-RG-41', {
    symptom: async () => {
      expect(shape(accept)).toEqual({ status: 409, code: 'CONFLICT', message: NOT_ISSUED });
      expect(shape(bill)).toEqual({ status: 409, code: 'CONFLICT', message: NOT_ISSUED });
    },
    fixed: async () => {
      expect(shape(accept)).toEqual({ status: 404, code: 'NOT_FOUND', message: 'Not here.' });
      expect(shape(bill)).toEqual({ status: 404, code: 'NOT_FOUND', message: 'Not here.' });
    },
  });
  // nothing was written in either tenant
  expect(await acceptanceRows(other, foreign.id)).toEqual([]);
  expect(await acceptanceRows(tenant, foreign.id)).toEqual([]);
  expect(await billsOfOrder(other, foreign.id)).toEqual([]);
  expect(await billsOfOrder(tenant, foreign.id)).toEqual([]);
  expect(await billsOf(tenant, va.vendor.id)).toEqual([]);
});

test('T-VP-019 · A vendor credential on a staff route is refused with a reason', async ({ testId }) => {
  const va = await vendorSide(testId);
  await expectApiNotThrottled();
  const res = await va.api.get<{ code: string; message: string }>('/api/v1/purchase-orders');
  expect(res.status).toBe(403);
  expect(res.body).toMatchObject({ code: 'FORBIDDEN', message: 'This is the staff application. A vendor account signs in at its own portal.' });
});
