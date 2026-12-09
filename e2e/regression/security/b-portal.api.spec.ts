import { test, expect } from '../support/fixtures';
import { expectStatus, acceptOrder } from '../support/api';
import { db, orderVersion, companyVersion } from '../support/db';
import { bug } from '../support/known-bugs';
import { gstin, idemKey, isoDate, pan, todayIST } from '../support/ids';
import { portalLogin, tenantFor, type Tenant } from '../support/tenants';
import { WORLD_MS, getWorld, idOf, shapeOf, shared, testCtx, type Actor, type World, holdWorld, releaseWorld } from './_helpers-b';
import { pastPaymentChain, pastReview } from '../support/decisions';

// The shared world is held for each test, across workers (`holdWorld`): its tenants' rows are what the probes count.
test.beforeEach(async () => {
  await holdWorld(test);
});
test.afterEach(() => {
  releaseWorld();
});

/**
 * T-SEC-238 … 247: the portals' isolation, between vendors, between projects,
 * between tenants, and between kinds of login.
 *
 * The portal world is the security module's pooled tenant with two vendors
 * (V1, V2), two projects (P1, P2), an approved order on each pairing, a bill
 * from each vendor that has been acknowledged and paid (so a payments list has
 * a row), a portal login for each, and a submitted change order on P2. Every
 * name carries a marker. Tenant B of the isolation world supplies "another
 * tenant's order".
 */

interface Portal {
  readonly tag: string;
  readonly tenantId: string;
  readonly marker1: string;
  readonly marker2: string;
  readonly ids: Readonly<Record<string, string>>;
  readonly logins: Readonly<Record<string, string>>;
  readonly coVersion: number;
}

let w: World;
let tenant: Tenant;
let pw: Portal;

async function buildPortal(t: Tenant, tag: string): Promise<Portal> {
  const ctx = testCtx(`198.18.${String(240 + (Number(process.env['TEST_PARALLEL_INDEX'] ?? '0') % 5))}.${String(1 + (Date.now() % 200))}`);
  const admin = ctx.as(t.users.admin ?? '');
  const proc = ctx.as(t.users.proc ?? '');
  const finance = ctx.as(t.users.finance ?? '');
  const seed = `${t.slug}:company`;
  expectStatus(await admin.put('/api/v1/settings/company', { expectedVersion: await companyVersion(t.id), gstin: gstin(seed), pan: pan(seed), cin: '', tan: '' }), 200, 'company');
  const loaded = await admin.post('/api/v1/settings/tax/statutory-values', {});
  if (![200, 201, 409].includes(loaded.status)) throw new Error(`statutory values ${String(loaded.status)} ${loaded.text.slice(0, 200)}`);

  const ids: Record<string, string> = {};
  const logins: Record<string, string> = {};
  const marker1 = `PORTAL-V1-${tag}`;
  const marker2 = `PORTAL-V2-${tag}`;
  let coVersion = 0;
  for (const [n, marker] of [
    [1, marker1],
    [2, marker2],
  ] as const) {
    const vendor = expectStatus(
      await admin.post<{ id: string }>('/api/v1/purchase-orders/vendors', { name: `${marker} vendor`, code: `${tag}-PV${String(n)}`, gstin: gstin(`${seed}:v${String(n)}`, '29', 'F'), pan: pan(`${seed}:v${String(n)}`, 'F') }),
      201,
      `vendor ${String(n)}`,
    ).id;
    const project = expectStatus(
      await admin.post<{ id: string }>('/api/v1/projects', { code: `${tag}-PP${String(n)}`, name: `${marker} project`, clientName: `${marker} client`, originalValue: '500000000' }),
      201,
      `project ${String(n)}`,
    ).id;
    for (const state of ['won', 'in_progress']) expectStatus(await admin.post(`/api/v1/projects/${project}/state`, { state }), 200, `project ${String(n)} to ${state}`);
    const order = expectStatus(
      await proc.post<{ id: string; version: number }>('/api/v1/purchase-orders', {
        vendorId: vendor,
        projectId: project,
        lines: [{ description: `${marker} LED panel`, hsnSac: '6809', quantityWhole: 10, quantityMillionths: 0, unitRate: '500000', gstRate: 1800 }],
      }),
      201,
      `order ${String(n)}`,
    );
    expectStatus(await proc.post(`/api/v1/purchase-orders/${order.id}/submit`, { expectedVersion: order.version }), 200, `submit order ${String(n)}`);
    expectStatus(await finance.post(`/api/v1/purchase-orders/${order.id}/approve`, { expectedVersion: await orderVersion(order.id) }), 200, `approve order ${String(n)}`);
    const vendorLogin = await portalLogin(t, 'vendor', vendor, `${marker} vendor login`);
    const clientLogin = await portalLogin(t, 'client', project, `${marker} client login`);
    await acceptOrder(vendorLogin.email, order.id);
    const bill = expectStatus(
      await ctx.as(vendorLogin.email).post<{ id: string }>('/api/v1/portal/vendor/bills', { purchaseOrderId: order.id, billNumber: `${tag}-PB${String(n)}`, amountClaimed: '5900000', narrative: marker }, idemKey(`sec-b-portal-bill.${tag}.${String(n)}`)),
      201,
      `bill ${String(n)}`,
    );
    expectStatus(await finance.post(`/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, { taxableAmount: '5000000', gstAmount: '900000', dueOn: isoDate(30) }), 200, `acknowledge bill ${String(n)}`);
    await pastPaymentChain(bill.id);
    expectStatus(await finance.post(`/api/v1/money/bills/${bill.id}/pay`, { paidOn: todayIST(), reference: `NEFT ${tag}${String(n)}` }, idemKey(`sec-b-portal-pay.${tag}.${String(n)}`)), 201, `pay bill ${String(n)}`);
    const co = expectStatus(
      await admin.post<{ id: string; version: number }>(`/api/v1/projects/${project}/change-orders`, { projectId: project, number: `CO-${String(n)}`, title: `${marker} extra scope`, costImpact: '1500000' }),
      201,
      `change order ${String(n)}`,
    );
    expectStatus(await admin.post(`/api/v1/projects/${project}/change-orders/${co.id}/submit`, { expectedVersion: co.version }), 200, `submit change order ${String(n)}`);
    await pastReview(co.id);
    ids[`vendor${String(n)}`] = vendor;
    ids[`project${String(n)}`] = project;
    ids[`order${String(n)}`] = order.id;
    ids[`bill${String(n)}`] = bill.id;
    ids[`co${String(n)}`] = co.id;
    logins[`vendor${String(n)}`] = vendorLogin.email;
    logins[`client${String(n)}`] = clientLogin.email;
    if (n === 2) coVersion = Number(await db.value(`SELECT version FROM projects.change_orders WHERE id = $1`, [co.id]));
  }
  return { tag, tenantId: t.id, marker1, marker2, ids, logins, coVersion };
}

test.beforeAll(async ({}, testInfo) => {
  test.setTimeout(WORLD_MS);
  w = await getWorld();
  tenant = tenantFor(testInfo);
  pw = await shared<Portal>(
    'portal2',
    () => buildPortal(tenant, w.tag),
    async (p) => p.tenantId === tenant.id && Number(await db.value(`SELECT count(*)::int FROM procurement.vendors WHERE tenant_id = $1 AND id = $2`, [tenant.id, p.ids['vendor1']])) === 1,
  );
});

const pid = (k: string): string => {
  const v = pw.ids[k];
  if (v === undefined) throw new Error(`no ${k} in the portal world`);
  return v;
};
const login = (k: string): string => {
  const v = pw.logins[k];
  if (v === undefined) throw new Error(`no login ${k} in the portal world`);
  return v;
};

const VO = '/api/v1/portal/vendor';
const CL = '/api/v1/portal/client';

function actor(cred: string): Actor {
  return testCtx().as(cred);
}

/**
 * CF-RG-41: the vendor portal's acceptance and bill routes answered 409 "that order was not issued to you" for an order
 * that is another vendor's, another tenant's or nowhere, where the plan expects 404. Fixed: `services/host/src/api/portal.ts`
 * answers 404 "Not here." when `vendorOfOrderInScope` finds the order among none of the login's vendors, and procurement's
 * `recordAcceptance` and `submitBill` answer the same at the write. The three cases are told apart by nothing, so nothing leaks.
 */
const PORTAL_409 = 'CF-RG-41';

interface Answer {
  readonly status: number;
  readonly text: string;
  readonly body: unknown;
}

async function expectRefusedAsMissing(res: Answer, twin: Answer): Promise<void> {
  const shape = (a: Answer): string => shapeOf({ ...a, headers: new Headers() });
  await bug(PORTAL_409, {
    symptom: async () => {
      expect(res.status).toBe(409);
      expect(shape(res)).toBe(shape(twin));
    },
    fixed: async () => {
      expect(res.status).toBe(404);
      expect(shape(res)).toBe(shape(twin));
    },
  });
}

const NOWHERE = '00000000-0000-4000-8000-0000000000aa';

async function count(sql: string, params: readonly unknown[]): Promise<number> {
  return Number(await db.value(sql, params));
}

test("T-SEC-238 · Vendor portal cross-vendor: V1's login reads V2's order lines", async () => {
  const v1 = actor(login('vendor1'));
  const own = await v1.get<{ items: unknown[] }>(`${VO}/orders/${pid('order1')}/lines`);
  expect(own.status, 'V1 reads its own lines').toBe(200);
  expect(own.text).toContain(pw.marker1);
  const v2own = await actor(login('vendor2')).get(`${VO}/orders/${pid('order2')}/lines`);
  expect(v2own.status, 'V2 reads its own lines').toBe(200);
  expect(v2own.text).toContain(pw.marker2);
  const res = await v1.get(`${VO}/orders/${pid('order2')}/lines`);
  expect(res.status).toBe(404);
  expect(res.text).not.toContain(pw.marker2);
  expect(res.text).not.toContain('LED panel');
});

test("T-SEC-239 · Vendor portal cross-vendor: V1 accepts V2's order", async () => {
  const sql = `SELECT count(*)::int FROM procurement.purchase_order_acceptances WHERE tenant_id = $1 AND purchase_order_id = $2`;
  const before = await count(sql, [tenant.id, pid('order2')]);
  const v1 = actor(login('vendor1'));
  const res = await v1.post(`${VO}/orders/${pid('order2')}/acceptance`, { decision: 'accepted', remarks: 'V1 accepts V2\'s order' });
  const twin = await v1.post(`${VO}/orders/${NOWHERE}/acceptance`, { decision: 'accepted', remarks: 'V1 accepts V2\'s order' });
  await expectRefusedAsMissing(res, twin);
  expect(await count(sql, [tenant.id, pid('order2')]), 'purchase_order_acceptances rows on V2\'s order').toBe(before);
});

test("T-SEC-240 · Vendor portal cross-vendor: V1 bills against V2's order", async () => {
  const sql = `SELECT count(*)::int FROM procurement.vendor_bills WHERE tenant_id = $1 AND purchase_order_id = $2`;
  const before = await count(sql, [tenant.id, pid('order2')]);
  const number = `ISO-X-${w.tag}`;
  const v1 = actor(login('vendor1'));
  const res = await v1.post(`${VO}/bills`, { purchaseOrderId: pid('order2'), billNumber: number, amountClaimed: '1000000' }, idemKey('T-SEC-240'));
  const twin = await v1.post(`${VO}/bills`, { purchaseOrderId: NOWHERE, billNumber: `${number}-n`, amountClaimed: '1000000' }, idemKey('T-SEC-240n'));
  await expectRefusedAsMissing(res, twin);
  expect(await count(sql, [tenant.id, pid('order2')]), "vendor_bills rows on V2's order").toBe(before);
  expect(await count(`SELECT count(*)::int FROM procurement.vendor_bills WHERE tenant_id = $1 AND bill_number = $2`, [tenant.id, number]), 'a bill with the number V1 sent').toBe(0);
});

test('T-SEC-241 · Vendor portal cross-vendor: lists show only V1', async () => {
  const v1 = actor(login('vendor1'));
  const seen: Record<string, { status: number; v1: boolean; v2: boolean; v2ids: boolean }> = {};
  // what names a row of each list: the order's id, the bill's id, the payment's bill number
  const own: Record<string, string> = { orders: pid('order1'), bills: pid('bill1'), payments: `${pw.tag}-PB1` };
  const other: Record<string, string> = { orders: pid('order2'), bills: pid('bill2'), payments: `${pw.tag}-PB2` };
  for (const path of ['orders', 'bills', 'payments']) {
    const res = await v1.get(`${VO}/${path}?limit=100`);
    seen[path] = {
      status: res.status,
      v1: res.text.includes(own[path] ?? '#'),
      v2: res.text.includes(pw.marker2) || res.text.includes(other[path] ?? '#'),
      v2ids: [pid('order2'), pid('bill2'), pid('vendor2'), `${pw.tag}-PB2`].some((id) => res.text.includes(id)),
    };
  }
  expect(seen, "V1's lists: V1's rows present, none of V2's").toEqual({
    orders: { status: 200, v1: true, v2: false, v2ids: false },
    bills: { status: 200, v1: true, v2: false, v2ids: false },
    payments: { status: 200, v1: true, v2: false, v2ids: false },
  });
});

test("T-SEC-242 · Vendor portal cross-tenant: a vendor login of tenant A uses tenant B's order id", async () => {
  const bOrder = idOf(w.b, 'po');
  const sql = `SELECT count(*)::int FROM procurement.vendor_bills WHERE tenant_id = $1`;
  const before = await count(sql, [w.b.tenant.id]);
  const v1 = actor(login('vendor1'));
  const lines = await v1.get(`${VO}/orders/${bOrder}/lines`);
  const bill = await v1.post(`${VO}/bills`, { purchaseOrderId: bOrder, billNumber: `ISO-Y-${w.tag}`, amountClaimed: '1000000' }, idemKey('T-SEC-242'));
  expect(lines.status).toBe(404);
  const twin = await v1.post(`${VO}/bills`, { purchaseOrderId: NOWHERE, billNumber: `ISO-Y-${w.tag}-n`, amountClaimed: '1000000' }, idemKey('T-SEC-242n'));
  await expectRefusedAsMissing(bill, twin);
  expect(lines.text).not.toContain(w.markerB);
  expect(await count(sql, [w.b.tenant.id]), "vendor_bills rows in B").toBe(before);
  expect(await count(`SELECT count(*)::int FROM procurement.vendor_bills WHERE bill_number = $1`, [`ISO-Y-${w.tag}`]), 'a bill with that number in any tenant').toBe(0);
});

test('T-SEC-243 · Client portal cross-project: C1 (linked to P1) reads P2', async () => {
  const c1 = actor(login('client1'));
  const own = await c1.get(`${CL}/projects/${pid('project1')}/variations`);
  expect(own.status, 'C1 reads P1').toBe(200);
  expect(own.text).toContain(pw.marker1);
  const results: Record<string, number> = {};
  const leaked: string[] = [];
  for (const sub of ['variations', 'billing']) {
    const res = await c1.get(`${CL}/projects/${pid('project2')}/${sub}`);
    results[sub] = res.status;
    if (res.text.includes(pw.marker2) || res.text.includes(pid('co2')) || res.text.includes(pid('project2'))) leaked.push(sub);
  }
  expect(results).toEqual({ variations: 404, billing: 404 });
  expect(leaked, "answers that carry P2's data").toEqual([]);
});

test("T-SEC-244 · Client portal cross-project: C1 decides P2's variation under P2's URL", async () => {
  const row = (): Promise<unknown> => db.one(`SELECT row_to_json(c)::text AS r FROM projects.change_orders c WHERE id = $1`, [pid('co2')]);
  const before = await row();
  const res = await actor(login('client1')).post(`${CL}/projects/${pid('project2')}/variations/${pid('co2')}/decide`, { decision: 'approve', signedBy: 'C1', expectedVersion: pw.coVersion });
  expect(res.status).toBe(404);
  expect(await row(), "P2's change order").toEqual(before);
});

test('T-SEC-245 · Portal kinds: a staff credential on /portal/*, and a vendor or client credential on staff routes', async () => {
  const staff = actor(tenant.users.admin ?? '');
  const got = {
    'admin on /portal/vendor/orders': (await staff.get(`${VO}/orders`)).status,
    'admin on /portal/client/projects': (await staff.get(`${CL}/projects`)).status,
    'vendor on /purchase-orders': (await actor(login('vendor1')).get('/api/v1/purchase-orders')).status,
    'client on /projects': (await actor(login('client1')).get('/api/v1/projects')).status,
  };
  expect(got, 'a login of the wrong kind is forbidden, not empty and not served').toEqual({
    'admin on /portal/vendor/orders': 403,
    'admin on /portal/client/projects': 403,
    'vendor on /purchase-orders': 403,
    'client on /projects': 403,
  });
});

test('T-SEC-246 · Portal link revoked: after the admin removes V1\'s vendor link, V1 reads nothing', async () => {
  test.setTimeout(test.info().timeout + 60_000);
  const ctx = testCtx();
  const admin = ctx.as(tenant.users.admin ?? '');
  const proc = ctx.as(tenant.users.proc ?? '');
  const finance = ctx.as(tenant.users.finance ?? '');
  const marker = `PORTAL-V3-${w.tag}-${String(Date.now() % 100000)}`;
  // a vendor of its own, so revoking its link cannot disturb the other rows
  const vendor = expectStatus(
    await admin.post<{ id: string }>('/api/v1/purchase-orders/vendors', { name: `${marker} vendor`, code: `V3-${String(Date.now() % 1000000)}`, gstin: gstin(marker, '29', 'F'), pan: pan(marker, 'F') }),
    201,
    'vendor',
  ).id;
  const order = expectStatus(
    await proc.post<{ id: string; version: number }>('/api/v1/purchase-orders', {
      vendorId: vendor,
      lines: [{ description: `${marker} socket`, hsnSac: '6809', quantityWhole: 2, quantityMillionths: 0, unitRate: '100000', gstRate: 1800 }],
    }),
    201,
    'order',
  );
  expectStatus(await proc.post(`/api/v1/purchase-orders/${order.id}/submit`, { expectedVersion: order.version }), 200, 'submit');
  expectStatus(await finance.post(`/api/v1/purchase-orders/${order.id}/approve`, { expectedVersion: await orderVersion(order.id) }), 200, 'approve');
  const who = await portalLogin(tenant, 'vendor', vendor, `${marker} login`);
  const v3 = ctx.as(who.email);

  const before = await v3.get(`${VO}/orders`);
  expect(before.status).toBe(200);
  expect(before.text, 'before the revocation the vendor sees its order').toContain(order.id);
  const links = (): Promise<number> => count(`SELECT count(*)::int FROM identity.principal_links WHERE tenant_id = $1 AND principal_id = $2`, [tenant.id, who.principalId]);
  expect(await links()).toBe(1);

  expectStatus(await admin.del(`/api/v1/settings/vendor-accounts/${who.principalId}/vendors/${vendor}`), [200, 204], 'revoke the link');
  expect(await links(), 'the link row').toBe(0);
  const after = await v3.get<{ items: unknown[] }>(`${VO}/orders`);
  expect([200, 403], 'an empty list or a refusal').toContain(after.status);
  if (after.status === 200) expect(after.body.items, 'the revoked vendor sees an empty list').toEqual([]);
  expect(after.text).not.toContain(order.id);
  const lines = await v3.get(`${VO}/orders/${order.id}/lines`);
  expect([403, 404], "the revoked vendor's own order lines").toContain(lines.status);
  expect(lines.text).not.toContain(marker);
  expect(lines.text).not.toContain(order.id);
});

test("T-SEC-247 · Client portal: C1 decides P2's change order through P1's URL (id not bound to the project)", async () => {
  const row = (): Promise<unknown> => db.one(`SELECT row_to_json(c)::text AS r FROM projects.change_orders c WHERE id = $1`, [pid('co2')]);
  const before = await row();
  const res = await actor(login('client1')).post(`${CL}/projects/${pid('project1')}/variations/${pid('co2')}/decide`, { decision: 'approve', signedBy: 'C1', expectedVersion: pw.coVersion });
  expect(await row(), "P2's change order is unchanged either way").toEqual(before);
  // RPT-C-5 is fixed (ac8460a): the change order is looked up under the URL's project, so a
  // variation of P2 is not found through P1's URL.
  expect(res.status).toBe(404);
});
