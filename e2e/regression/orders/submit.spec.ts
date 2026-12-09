import { test, expect } from '../support/fixtures';
import { bug } from '../support/known-bugs';
import { freshTenant } from '../support/tenants';
import {
  L2,
  L3,
  PO,
  PROVISION,
  actor,
  addStaff,
  emptyState,
  expectApiNotThrottled,
  expectNotThrottled,
  historyOf,
  makeVendor,
  notificationsOf,
  open,
  orderIn,
  ownTenantOnce,
  poRow,
  principalId,
  queueTable,
  raise,
  submit,
  userOf,
  asApi,
} from './_helpers';

/**
 * T-PO-066…070: sending a draft for approval (`POST /purchase-orders/:id/submit`)
 * and what the order page and the queue offer for it.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('submit', ['admin', 'proc', 'finance']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

test('T-PO-066 · No "Send for approval" on a draft, so it stays Draft forever', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2, L3] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders/${po.id}`);
  await expect(page.locator('main header.pgh h1.pt')).toHaveText(po.number);
  const buttons = page.locator('main').getByRole('button');
  await expectNotThrottled(page);
  await bug('CF-PO-01', {
    symptom: async () => {
      const names = (await buttons.allTextContents()).map((n) => n.trim()).filter((n) => !/^(help|more)/i.test(n));
      expect(names).toEqual(['Rename']);
      expect((await poRow(t, po.id)).state).toBe('draft');
    },
    fixed: async () => {
      // not drawn for a role that cannot send (finance decides orders, and does not raise them)
      const finance = await asUser(userOf(t, 'finance'));
      await open(finance, `/purchase-orders/${po.id}`);
      await expect(finance.locator('main header.pgh h1.pt')).toHaveText(po.number);
      await expect(finance.getByRole('button', { name: 'Send for approval' })).toHaveCount(0);
      await page.getByRole('button', { name: 'Send for approval' }).click();
      await expect(page.locator('main header.pgh .pill').first()).toHaveText('Waiting for approval');
      expect(await poRow(t, po.id)).toMatchObject({ state: 'pending_approval', version: po.version + 1 });
      await page.reload();
      await expect(page.locator('main header.pgh .pill').first()).toHaveText('Waiting for approval');
    },
  });
});

test('T-PO-067 · A drafted order never reaches the approver\'s queue', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2, L3] });
  const finance = asApi(userOf(t, 'finance'));
  const queue = await finance.get<{ count: number }>('/api/v1/today/blocked-approvals');
  expect(queue.body.count).toBe(0);
  const procPage = await asUser(userOf(t, 'proc'));
  await open(procPage, `/purchase-orders/${po.id}`);
  await expect(procPage.locator('main header.pgh h1.pt')).toHaveText(po.number);
  const send = procPage.getByRole('button', { name: 'Send for approval' });
  const page = await asUser(userOf(t, 'finance'));
  await open(page, '/approvals');
  await expectNotThrottled(page);
  await bug('CF-PO-01', {
    symptom: async () => {
      // the draft offers no way to send it, and the approver's queue stays empty
      await expect(send).toHaveCount(0);
      await expect(emptyState(page).locator('b.es-h')).toHaveText('Nothing is waiting');
    },
    fixed: async () => {
      // the raiser sends it from the order page; the approver reloads the queue and finds it
      await send.click();
      await expect(procPage.locator('main header.pgh .pill').first()).toHaveText('Waiting for approval');
      await page.reload();
      await expect(queueTable(page).locator('tbody tr')).toHaveCount(1);
      await expect(queueTable(page)).toContainText(po.number);
      expect((await poRow(t, po.id)).state).toBe('pending_approval');
    },
  });
});

test('T-PO-068 · Submit via the API: pending, version bumped, finance notified, queued', async ({ asUser, testId }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  const finance2 = await addStaff(t, 'finance2', ['finance']);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const po = await raise(proc, { vendorId: vendor.id, lines: [L2, L3] });
  const res = await proc.post<{ id: string; state: string; version: number }>(`${PO}/${po.id}/submit`, { expectedVersion: 1 });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ id: po.id, state: 'pending_approval', version: 2 });
  const notes = await notificationsOf(t, po.id);
  const finances = [await principalId(t, userOf(t, 'finance')), await principalId(t, finance2)].sort();
  expect(notes.map((n) => n.recipientId).sort()).toEqual(finances);
  for (const n of notes) {
    expect(n.kind).toBe('approval_requested');
    expect(n.summary).toBe('A purchase order is waiting for you at Pending Approval.');
  }
  expect(notes.map((n) => n.recipientId)).not.toContain(await principalId(t, userOf(t, 'proc')));
  const page = await asUser(userOf(t, 'finance'));
  await open(page, '/approvals');
  const row = queueTable(page).locator('tbody tr').filter({ hasText: po.number });
  await expect(row).toHaveCount(1);
  await expect(row.locator('td').nth(4)).toHaveText('Pending Approval');
  await expect(row.locator('td').nth(5)).toHaveText('0 days');
});

test('T-PO-069 · Submit refusals: stale version, already pending, approved, cancelled', async ({ testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = actor(t, 'proc', testId);
  await expectApiNotThrottled();
  const draft = await raise(proc, { vendorId: vendor.id, lines: [L2] });
  const renamed = await proc.patch<{ version: number }>(`${PO}/${draft.id}/number`, { number: `RN-${testId}`, expectedVersion: 1 });
  expect(renamed.body.version).toBe(2);
  const pending = await orderIn(t, 'pending_approval', { vendorId: vendor.id, lines: [L2] });
  const approved = await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2] });
  const cancelled = await orderIn(t, 'cancelled', { vendorId: vendor.id, lines: [L2] });
  const cases: Array<[string, { id: string }, number, string]> = [
    ['stale draft', draft, 1, 'this order was modified by someone else (expected version 1, found 2)'],
    ['pending', pending, pending.version, 'this order is already pending approval'],
    ['approved', approved, approved.version, 'this order is already approved'],
    ['cancelled', cancelled, cancelled.version, 'this order is already cancelled'],
  ];
  for (const [name, order, version, message] of cases) {
    const before = await poRow(t, order.id);
    const res = await proc.post(`${PO}/${order.id}/submit`, { expectedVersion: version });
    expect(res.status, name).toBe(409);
    expect(res.body, name).toMatchObject({ code: 'CONFLICT', message });
    expect(await poRow(t, order.id), name).toEqual(before);
  }
});

test('T-PO-070 · A submitter who holds finance is not notified about their own order', async ({ testId }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  const procfin = await addStaff(t, 'procfin', ['proc', 'finance']);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const mine = actor({ ...t, users: { ...t.users, proc: procfin } }, 'proc', testId);
  await expectApiNotThrottled();
  const po = await raise(mine, { vendorId: vendor.id, lines: [L2, L3] });
  expect((await mine.post(`${PO}/${po.id}/submit`, { expectedVersion: po.version })).status).toBe(200);
  const notes = await notificationsOf(t, po.id);
  expect(notes.map((n) => n.recipientId)).toEqual([await principalId(t, userOf(t, 'finance'))]);
  expect(notes.map((n) => n.recipientId)).not.toContain(await principalId(t, procfin));
  expect((await historyOf(t, po.id)).length).toBe(0);
});
