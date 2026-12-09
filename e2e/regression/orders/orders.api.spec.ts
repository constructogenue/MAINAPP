import { orderVersion } from '../support/db';
import { API_ROUTES } from '../../../packages/contracts/src/api/routes';
import { test, expect } from '../support/fixtures';
import { expectOwnBucket } from '../security/_helpers-b';
import { portalLogin } from '../support/tenants';
import { bug } from '../support/known-bugs';
import {
  F_L1,
  F_L24,
  F_L4,
  L1,
  L2,
  L3,
  L4,
  NOT_WAITING,
  PO,
  PROVISION,
  actor,
  expectApiNotThrottled,
  historyOf,
  makeProject,
  makeVendor,
  notificationsOf,
  orderIn,
  ownTenantOnce,
  pendingOrder,
  poCount,
  testAddress,
  poLinesDb,
  poRow,
  raise,
  userOf,
  type PoRef,
  asApi,
} from './_helpers';

/**
 * T-PO API rows: pricing, numbering, update, the contract's routes, and the
 * reach of an order across tenants and kinds of login.
 */

const tenantOf = ownTenantOnce('api', ['admin', 'proc', 'finance', 'manager']);
const otherOf = ownTenantOnce('api-other', ['admin', 'proc', 'finance']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
  await otherOf();
});

test('T-PO-056 · Price endpoint: exact figures for L1 and L4, with nothing persisted', async ({ testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited');
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  // the per-test address is believed by the API (the server key is right): a refused call is charged to its own bucket
  await expectOwnBucket(testAddress());
  const before = await poCount(t);
  for (const [line, figures] of [
    [L1, F_L1],
    [L4, F_L4],
  ] as const) {
    const res = await proc.post(`${PO}/price`, { vendorId: vendor.id, lines: [line] });
    expect(res.status, line.description).toBe(200);
    expect(res.body, line.description).toEqual(figures);
  }
  expect(await poCount(t)).toBe(before);
});

test('T-PO-058 · The server allocates numbers; two concurrent raises never share one', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = actor(t, 'proc', testId);
  const manager = actor(t, 'manager', testId);
  await expectApiNotThrottled();
  const peek = async (): Promise<{ number: string; sequence: number }> => {
    const res = await proc.get<{ number: string; sequence: number }>(`${PO}/next-number`);
    expect(res.status).toBe(200);
    return res.body;
  };
  const before = await peek();
  // on a project: the manager reaches only the projects whose team it is on, and raises its orders on them (ADR-0018)
  const prj = await makeProject(t, testId);
  const [a, b] = await Promise.all([
    proc.post<PoRef>(PO, { vendorId: vendor.id, projectId: prj.id, lines: [L2] }),
    manager.post<PoRef>(PO, { vendorId: vendor.id, projectId: prj.id, lines: [L3] }),
  ]);
  expect([a.status, b.status]).toEqual([201, 201]);
  expect(a.body.number).not.toBe(b.body.number);
  expect([a.body.number, b.body.number]).toContain(before.number);
  const after = await peek();
  expect(after.sequence).toBe(before.sequence + 2);
  const page = await asUser(userOf(t, 'proc'));
  await page.goto('/purchase-orders');
  await expect(page.locator('main header.pgh p.ps')).toContainText(`next number ${after.number}`);
});

test('T-PO-091 · Update via the API on a draft recomputes totals under a version lock', async ({ testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const po = await raise(proc, { vendorId: vendor.id, lines: [L2, L3] });
  const body = { number: po.number, vendorId: vendor.id, lines: [L2, L4], expectedVersion: 1 };
  const first = await proc.patch<PoRef>(`${PO}/${po.id}`, body);
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({ ...F_L24, version: 2, state: 'draft' });
  expect(await poRow(t, po.id)).toMatchObject({ ...F_L24, version: 2, state: 'draft' });
  expect((await poLinesDb(t, po.id)).map((l) => l['description'])).toEqual([L2.description, L4.description]);
  const stale = await proc.patch(`${PO}/${po.id}`, body);
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ code: 'CONFLICT', message: 'this purchase order was modified by someone else (expected version 1, found 2)' });
  expect((await poRow(t, po.id)).version).toBe(2);
});

test('T-PO-093 · Editing a pending or approved order\'s lines never resets the chain', { tag: ['@bug'] }, async ({ testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = actor(t, 'proc', testId);
  const finance = actor(t, 'finance', testId);
  await expectApiNotThrottled();
  // (a) a submitted order edited to other lines
  const pending = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const editedA = await proc.patch<PoRef>(`${PO}/${pending.id}`, { number: pending.number, vendorId: vendor.id, lines: [L2, L4], expectedVersion: pending.version });
  expect(editedA.status).toBe(200);
  const afterA = await poRow(t, pending.id);
  const decisionA = await finance.post(`${PO}/${pending.id}/approve`, {});
  // (b) an approved order edited to a line of the same gross, described differently
  const approved = await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2, L3] });
  const marine = { ...L3, description: 'Plywood 18 mm BWP, marine grade' };
  const editedB = await proc.patch<PoRef>(`${PO}/${approved.id}`, { number: approved.number, vendorId: vendor.id, lines: [L2, marine], expectedVersion: (await poRow(t, approved.id)).version });
  expect(editedB.status).toBe(200);
  const afterB = await poRow(t, approved.id);
  await bug('RPT-D-4', {
    symptom: async () => {
      expect(afterA).toMatchObject({ state: 'pending_approval', gross: F_L24.gross });
      expect(decisionA.status).toBe(200);
      expect((await poRow(t, pending.id)).state).toBe('approved');
      expect((await poRow(t, pending.id)).gross).toBe(F_L24.gross);
      expect(afterB.state).toBe('approved');
      expect((await poLinesDb(t, approved.id)).map((l) => l['description'])).toEqual([L2.description, marine.description]);
    },
    fixed: async () => {
      expect(afterA.state).toBe('draft');
      expect(afterA.approvalStage).toBeNull();
      expect(decisionA.status).toBe(409);
      expect(decisionA.body).toMatchObject({ code: 'CONFLICT', message: NOT_WAITING });
      expect(afterB.state).toBe('draft');
      expect(afterB.approvalStage).toBeNull();
    },
  });
});

test('T-PO-094 · Changing an approved order\'s vendor sends it back to draft', async ({ testId }) => {
  const t = await tenantOf();
  const has = await makeVendor(t, testId, 'Himanil Air Systems Private Limited', { key: 'has' });
  const sfb = await makeVendor(t, testId, 'Sahyadri Fabricators', { key: 'sfb' });
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const po = await orderIn(t, 'approved', { vendorId: sfb.id, lines: [L2, L3] });
  const before = await poRow(t, po.id);
  const res = await proc.patch<PoRef>(`${PO}/${po.id}`, { number: po.number, vendorId: has.id, lines: [L2, L3], expectedVersion: before.version });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ state: 'draft', version: before.version + 1 });
  expect(await poRow(t, po.id)).toMatchObject({ state: 'draft', version: before.version + 1, vendorId: has.id });
});

test('T-PO-095 · No Cancel control, and decline is the only way to cancelled', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const draft = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2] });
  const approved = await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2] });
  for (const [role, id] of [['proc', draft.id], ['finance', approved.id]] as const) {
    const page = await asUser(userOf(t, role));
    await page.goto(`/purchase-orders/${id}`);
    await expect(page.locator('main header.pgh h1.pt')).toBeVisible();
    await expect(page.locator('main').getByRole('button', { name: /^cancel/i }), role).toHaveCount(0);
    await expect(page.locator('main').getByRole('link', { name: /^cancel/i }), role).toHaveCount(0);
  }
  // the routes that write an order, from the contract
  const writes = Object.values(API_ROUTES)
    .filter((r) => r.path.startsWith('/api/v1/purchase-orders/:id') && r.method !== 'GET')
    .map((r) => `${r.method} ${r.path}`);
  expect(writes.sort()).toEqual(
    [
      'PATCH /api/v1/purchase-orders/:id',
      'PATCH /api/v1/purchase-orders/:id/number',
      'POST /api/v1/purchase-orders/:id/approve',
      'POST /api/v1/purchase-orders/:id/decline',
      // requests a PDF render; it writes a render record, not the order
      'POST /api/v1/purchase-orders/:id/document',
      'POST /api/v1/purchase-orders/:id/submit',
    ].sort(),
  );
});

test('T-PO-119 · Another tenant\'s order: every read and write answers not-found', { tag: ['@bug'] }, async ({ testId }) => {
  const t = await tenantOf();
  const u = await otherOf();
  const uv = await makeVendor(u, testId, 'Bhavani Hardware');
  const theirs = await pendingOrder(u, { vendorId: uv.id, lines: [L2, L3] });
  const before = await poRow(u, theirs.id);
  const proc = actor(t, 'proc', testId);
  const finance = actor(t, 'finance', testId);
  await expectApiNotThrottled();
  const id = theirs.id;
  const calls: Array<[string, () => ReturnType<typeof proc.get>, number]> = [
    ['get', () => proc.get(`${PO}/${id}`), 404],
    ['lines', () => proc.get(`${PO}/${id}/lines`), 404],
    ['steps', () => proc.get(`${PO}/${id}/approval-steps`), 404],
    ['submit', () => proc.post(`${PO}/${id}/submit`, { expectedVersion: before.version }), 404],
    ['rename', () => proc.patch(`${PO}/${id}/number`, { number: 'HIJACK', expectedVersion: before.version }), 404],
    ['update', () => proc.patch(`${PO}/${id}`, { number: 'HIJACK', vendorId: uv.id, lines: [L2], expectedVersion: before.version }), 404],
    ['approve', () => finance.post(`${PO}/${id}/approve`, {}), 404],
    ['decline', () => finance.post(`${PO}/${id}/decline`, { remarks: 'No' }), 404],
    ['document', () => proc.post(`${PO}/${id}/document`), 404],
  ];
  for (const [name, call, status] of calls) {
    const res = await call();
    expect(res.status, name).toBe(status);
    expect(res.body, name).toMatchObject({ code: 'NOT_FOUND', message: 'No such purchase order.' });
    expect(res.text, name).not.toContain(theirs.number);
  }
  const history = await proc.get<{ items: unknown[] }>(`/api/v1/workflow/history/purchase_order/${id}`);
  await bug('CF-RG-43', {
    symptom: async () => {
      expect(history.status).toBe(200);
      expect(history.body).toEqual({ items: [] });
    },
    fixed: async () => {
      expect(history.status).toBe(404);
      expect(history.body).toMatchObject({ code: 'NOT_FOUND' });
    },
  });
  expect(await poRow(u, id)).toEqual(before);
  expect(await historyOf(u, id)).toEqual([]);
  expect(await notificationsOf(t, id)).toEqual([]);
});

test('T-PO-120 · Vendor- and client-portal credentials are refused on staff order routes', async ({ testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const prj = await makeProject(t, testId);
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const vendorLogin = await portalLogin(t, 'vendor', vendor.id, `Sahyadri ${testId}`);
  const clientLogin = await portalLogin(t, 'client', prj.id, `Anuvaad ${testId}`);
  await expectApiNotThrottled();
  const before = await poRow(t, po.id);
  const count = await poCount(t);
  for (const [kind, email] of [['vendor', vendorLogin.email], ['client', clientLogin.email]] as const) {
    const who = actor({ ...t, users: { ...t.users, proc: email } }, 'proc', `${testId}${kind}`);
    const message = `This is the staff application. A ${kind} account signs in at its own portal.`;
    const calls: Array<[string, ReturnType<typeof who.get>]> = [
      ['list', who.get(PO)],
      ['get', who.get(`${PO}/${po.id}`)],
      ['approve', who.post(`${PO}/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) })],
      ['create', who.post(PO, { vendorId: vendor.id, lines: [L2] })],
    ];
    for (const [name, pending] of calls) {
      const res = await pending;
      expect(res.status, `${kind} ${name}`).toBe(403);
      expect(res.body, `${kind} ${name}`).toMatchObject({ code: 'FORBIDDEN', message });
    }
  }
  expect(await poRow(t, po.id)).toEqual(before);
  expect(await poCount(t)).toBe(count);
});
