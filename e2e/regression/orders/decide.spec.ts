import { orderVersion } from '../support/db';
import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { elementHydrated } from '../support/hydration';
import { bug } from '../support/known-bugs';
import { expectOutsideRole } from '../support/reach';
import { freshTenant } from '../support/tenants';
import {
  L1,
  L2,
  L3,
  NOT_WAITING,
  PO,
  PROVISION,
  SENTENCE,
  UNREACHABLE_TITLE,
  actor,
  cellOf,
  addStaff,
  expectApiNotThrottled,
  expectNotThrottled,
  extraOf,
  historyOf,
  makeVendor,
  notificationsOf,
  open,
  orderIn,
  ownTenantOnce,
  paneDecision,
  makeProject,
  pendingOrder,
  poRow,
  principalId,
  queueTable,
  raise,
  section,
  statePill,
  userOf,
  asApi,
} from './_helpers';

/**
 * T-PO-071…083, 088…090: deciding an order, on `/approvals` and on the order
 * page, and what the server refuses (`approvals/actions.ts` `decideOrder`,
 * `host/src/api/approvals.ts`).
 *
 * The order page's Approve and Decline are the same `DecisionPane` as the
 * queue's, from `approvals/actions.ts`. On the queue they always worked; on the
 * order page they crashed with the rest of that page's server actions until
 * CF-NEW-02 was fixed (2026-10-26: the page imports `purchase-orders/actions.ts`,
 * T-PO-072 and T-PO-074).
 *
 * CF-PO-02 has landed: a decision on an order that is not waiting for one is
 * refused 409 "This order is not waiting for a decision.", before the chain is
 * consulted on decline and after it on approve. The API's refusal for the
 * engine's reasons reads `approval refused: <reason>` (`ApprovalRefused`).
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('decide', ['admin', 'proc', 'finance', 'manager', 'director', 'sales', 'zero'], async (t) => {
  await addStaff(t, 'procfin', ['proc', 'finance']);
});

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const note = (page: Page) => paneDecision(page).getByLabel('A note (needed to decline)');
const approveBtn = (page: Page) => paneDecision(page).getByRole('button', { name: 'Approve', exact: true });
const declineBtn = (page: Page) => paneDecision(page).getByRole('button', { name: 'Decline', exact: true });
const refusal = (page: Page) => paneDecision(page).locator('.notice.bad');

async function openPane(page: Page, id: string): Promise<void> {
  await open(page, `/approvals?order=${id}`);
  await expect(paneDecision(page)).toBeVisible();
  await elementHydrated(approveBtn(page));
}

async function decide(page: Page, button: ReturnType<typeof approveBtn>, how: 'click' | 'dblclick' = 'click'): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  if (how === 'click') await button.click();
  else await button.dblclick();
  await answered;
}

const approvedSentence = 'Your purchase order was approved.';

test('T-PO-071 · Approve on /approvals: approved, history, notification, next opens', async ({ asUser, testId }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const first = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const second = await pendingOrder(t, { vendorId: vendor.id, lines: [L2] });
  const page = await asUser(userOf(t, 'finance'));
  await open(page, '/approvals');
  await expect(paneDecision(page)).toBeVisible();
  await expect(page.locator('main aside.pane h2.pane-t')).toContainText(first.number);
  await elementHydrated(approveBtn(page));
  await note(page).fill('Within the HVAC package budget');
  await decide(page, approveBtn(page));
  await expect(page).toHaveURL((u) => u.pathname === '/approvals' && u.searchParams.get('order') === second.id);
  await expect(queueTable(page).locator('tbody tr').filter({ hasText: first.number })).toHaveCount(0);
  await expect(queueTable(page).locator('tbody tr').filter({ hasText: second.number })).toHaveCount(1);
  await expectNotThrottled(page);
  const row = await poRow(t, first.id);
  expect(row).toMatchObject({ state: 'approved', approvalStage: 'Pending Approval', version: first.version + 1 });
  const history = await historyOf(t, first.id);
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({
    decision: 'approved',
    approverId: await principalId(t, userOf(t, 'finance')),
    requesterId: await principalId(t, userOf(t, 'proc')),
    remarks: 'Within the HVAC package budget',
  });
  const decided = (await notificationsOf(t, first.id)).filter((n) => n.kind === 'approval_decided');
  expect(decided).toEqual([{ recipientId: await principalId(t, userOf(t, 'proc')), kind: 'approval_decided', summary: approvedSentence }]);
  await open(page, `/purchase-orders?q=${first.number}`);
  await expect(await cellOf(page, first.number, 'Status')).toHaveText('Approved');
});

test('T-PO-072 · Approve on the order page crashes', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const page = await asUser(userOf(t, 'finance'));
  await open(page, `/purchase-orders/${po.id}`);
  const form = page.locator('main section.hero form');
  await elementHydrated(form.getByRole('button', { name: 'Approve', exact: true }));
  await form.getByLabel('A note (needed to decline)').fill('Within the HVAC package budget');
  await decide(page, form.getByRole('button', { name: 'Approve', exact: true }));
  await expectNotThrottled(page);
  await bug('CF-NEW-02', {
    symptom: async () => {
      await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toBeVisible();
      expect((await poRow(t, po.id)).state).toBe('pending_approval');
    },
    fixed: async () => {
      // as T-PO-071, from the order page
      await expect(page).toHaveURL(new RegExp(`/purchase-orders/${po.id}$`));
      await expect(statePill(page)).toHaveText('Approved');
      expect(await poRow(t, po.id)).toMatchObject({ state: 'approved', approvalStage: 'Pending Approval', version: po.version + 1 });
      const history = await historyOf(t, po.id);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        decision: 'approved',
        approverId: await principalId(t, userOf(t, 'finance')),
        requesterId: await principalId(t, userOf(t, 'proc')),
        remarks: 'Within the HVAC package budget',
      });
      const decided = (await notificationsOf(t, po.id)).filter((n) => n.kind === 'approval_decided');
      expect(decided).toEqual([{ recipientId: await principalId(t, userOf(t, 'proc')), kind: 'approval_decided', summary: approvedSentence }]);
      await page.reload();
      await expect(statePill(page)).toHaveText('Approved');
    },
  });
});

test('T-PO-073 · Decline on /approvals: cancelled, reason recorded and sent', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L1] });
  const page = await asUser(userOf(t, 'finance'));
  await openPane(page, po.id);
  await note(page).fill('Rate above RC-HVAC-01; ask for a re-quote');
  await decide(page, declineBtn(page));
  await expect(queueTable(page).locator('tbody tr').filter({ hasText: po.number })).toHaveCount(0);
  await expectNotThrottled(page);
  expect(await poRow(t, po.id)).toMatchObject({ state: 'cancelled', version: po.version + 1 });
  const history = await historyOf(t, po.id);
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ decision: 'rejected', remarks: 'Rate above RC-HVAC-01; ask for a re-quote', stageName: 'Pending Approval' });
  const decided = (await notificationsOf(t, po.id)).filter((n) => n.kind === 'approval_decided');
  expect(decided.map((n) => n.summary)).toEqual(['Your purchase order was declined at Pending Approval: Rate above RC-HVAC-01; ask for a re-quote']);
  await open(page, `/purchase-orders/${po.id}`);
  const activity = section(page, 'Activity');
  await expect(activity).toContainText(`finance ${t.slug} declined it at Pending Approval`);
  await expect(activity).toContainText('Rate above RC-HVAC-01; ask for a re-quote');
});

test('T-PO-074 · Decline on the order page crashes', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const page = await asUser(userOf(t, 'finance'));
  await open(page, `/purchase-orders/${po.id}`);
  const form = page.locator('main section.hero form');
  await elementHydrated(form.getByRole('button', { name: 'Decline', exact: true }));
  await form.getByLabel('A note (needed to decline)').fill('Not in the budget');
  await decide(page, form.getByRole('button', { name: 'Decline', exact: true }));
  await expectNotThrottled(page);
  await bug('CF-NEW-02', {
    symptom: async () => {
      await expect(page.getByRole('heading', { level: 1, name: /This page couldn.t load|^Something went wrong on our side$/i })).toBeVisible();
      expect((await poRow(t, po.id)).state).toBe('pending_approval');
    },
    fixed: async () => {
      await expect(page).toHaveURL(new RegExp(`/purchase-orders/${po.id}$`));
      await expect(statePill(page)).toHaveText(/^(Cancelled|Declined)$/);
      expect((await poRow(t, po.id)).state).toBe('cancelled');
    },
  });
});

test('T-PO-075 · E1: Decline without a note is refused and records nothing', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const page = await asUser(userOf(t, 'finance'));
  await openPane(page, po.id);
  await decide(page, declineBtn(page));
  await expect(paneDecision(page).locator('.notice.warn')).toContainText('Say why it is declined — the person who raised it reads this.');
  await expect(paneDecision(page).locator('.notice.warn')).toContainText('Nothing was recorded.');
  await expectNotThrottled(page);
  await expectApiNotThrottled();
  const res = await actor(t, 'finance', testId).post(`${PO}/${po.id}/decline`, { remarks: '  ', expectedVersion: await orderVersion(po.id) });
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.' });
  expect((await poRow(t, po.id)).state).toBe('pending_approval');
  expect(await historyOf(t, po.id)).toEqual([]);
});

test('T-PO-076 · E4: approve by a role the stage does not name is refused with its reason', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  // The stage names finance. Deciding needs `approve_po` as well as the stage's role (RPT-B-1's grant, CF-RG-101's
  // Expected), so the refusal depends on the role:
  // - the director holds `approve_po`, is not named, and is refused by the engine with its reason (CF-RG-54);
  // - proc and the administrator lack `approve_po`: the pane offers no buttons and says why;
  // - sales and zero do not reach Approvals (N-01).
  // The server answers every one of them in the engine's words, "approval refused: not-entitled" (`approvals.ts`).
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  // the manager reaches only the projects whose team it is on, and raises its orders on them (ADR-0018)
  const prj = await makeProject(t, testId);
  const po = await pendingOrder(t, { vendorId: vendor.id, projectId: prj.id, lines: [L2, L3] }, asApi(userOf(t, 'manager')));
  for (const role of ['proc', 'director', 'admin', 'sales', 'zero'] as const) {
    const page = await asUser(userOf(t, role));
    if (role === 'director') {
      await openPane(page, po.id);
      await expect(approveBtn(page), `${role}: Approve is drawn`).toBeVisible();
      await decide(page, approveBtn(page));
      await expect(refusal(page), role).toContainText('Refused');
      await expectNotThrottled(page);
      // `refused()` hands the whole message "approval refused: not-entitled" to `reasonSentence`, which knows only the bare word
      await bug('CF-RG-54', {
        symptom: async () => {
          await expect(refusal(page), role).toContainText('approval refused: not-entitled');
          await expect(refusal(page), role).not.toContainText(SENTENCE.notEntitled);
        },
        fixed: async () => {
          await expect(refusal(page), role).toContainText(SENTENCE.notEntitled);
        },
      });
    } else if (role === 'proc' || role === 'admin') {
      await open(page, `/approvals?order=${po.id}`);
      await expect(page.locator('main aside.pane .notice strong.t'), role).toHaveText('Not yours to decide');
      await expect(page.locator('main aside.pane').getByRole('button', { name: 'Approve', exact: true }), role).toHaveCount(0);
    } else {
      await open(page, `/approvals?order=${po.id}`);
      await expectOutsideRole(page, 'Not here', role);
    }
    await expectNotThrottled(page);
    const res = await actor(t, role, `${testId}${role}`).post(`${PO}/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) });
    // a login with no role is on no team either: the order is not there for it (ADR-0018)
    if (role === 'zero') {
      expect(res.status, role).toBe(404);
      expect(res.body, role).toMatchObject({ code: 'NOT_FOUND', message: 'Not here.' });
    } else {
      expect(res.status, role).toBe(403);
      expect(res.body, role).toMatchObject({ code: 'FORBIDDEN', message: 'approval refused: not-entitled' });
    }
    expect((await poRow(t, po.id)).state, role).toBe('pending_approval');
    expect(await historyOf(t, po.id), role).toEqual([]);
  }
});

test('T-PO-077 · E4: decline by a role the stage does not name is refused', async ({ testId }) => {
  // as T-PO-076: the director is not named by the stage, proc and sales hold no `approve_po`; one answer for all
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  // the manager reaches only the projects whose team it is on, and raises its orders on them (ADR-0018)
  const prj = await makeProject(t, testId);
  const po = await pendingOrder(t, { vendorId: vendor.id, projectId: prj.id, lines: [L2, L3] }, asApi(userOf(t, 'manager')));
  await expectApiNotThrottled();
  for (const role of ['proc', 'director', 'sales'] as const) {
    const res = await actor(t, role, `${testId}${role}`).post(`${PO}/${po.id}/decline`, { remarks: 'Not needed', expectedVersion: await orderVersion(po.id) });
    expect(res.status, role).toBe(403);
    expect(res.body, role).toMatchObject({ code: 'FORBIDDEN', message: 'approval refused: not-entitled' });
    expect((await poRow(t, po.id)).state, role).toBe('pending_approval');
    expect(await historyOf(t, po.id), role).toEqual([]);
  }
});

test('T-PO-078 · Self-approval and self-decline are refused, and the pane says why', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const procfin = extraOf(t, 'procfin');
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] }, asApi(procfin));
  const page = await asUser(procfin);
  await open(page, `/approvals?order=${po.id}`);
  await expect(page.locator('main aside.pane .notice')).toContainText(SENTENCE.selfApproval);
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Decline', exact: true })).toHaveCount(0);
  await open(page, `/purchase-orders/${po.id}`);
  await expect(page.locator('main section.hero .notice')).toContainText(SENTENCE.selfApproval);
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Decline', exact: true })).toHaveCount(0);
  await expectNotThrottled(page);
  const me = actor({ ...t, users: { ...t.users, finance: procfin } }, 'finance', testId);
  const approve = await me.post(`${PO}/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) });
  expect(approve.status).toBe(403);
  expect(approve.body).toMatchObject({ code: 'FORBIDDEN', message: 'approval refused: self-approval' });
  const decline = await me.post(`${PO}/${po.id}/decline`, { remarks: 'Changed my mind', expectedVersion: await orderVersion(po.id) });
  expect(decline.status).toBe(403);
  expect(decline.body).toMatchObject({ code: 'FORBIDDEN', message: 'approval refused: self-approval' });
  expect((await poRow(t, po.id)).state).toBe('pending_approval');
  expect(await historyOf(t, po.id)).toEqual([]);
});

test('T-PO-079 · Approving a draft that was never submitted is accepted', { tag: ['@bug'] }, async ({ testId }) => {
  // CF-PO-02 has landed (commit d054259, `approval-subject.ts:106`): the fixed branch runs. RPT-D-3 stays
  // open only for the missing `expectedVersion` on a decision, which a row of its own would test.
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const draft = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2, L3] });
  await expectApiNotThrottled();
  const res = await actor(t, 'finance', testId).post(`${PO}/${draft.id}/approve`, {});
  await bug('CF-PO-02', {
    symptom: async () => {
      expect(res.status).toBe(200);
      expect(await poRow(t, draft.id)).toMatchObject({ state: 'approved' });
      expect(await historyOf(t, draft.id)).toHaveLength(1);
    },
    fixed: async () => {
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message: NOT_WAITING });
      expect(await poRow(t, draft.id)).toMatchObject({ state: 'draft', version: draft.version });
      expect(await historyOf(t, draft.id)).toEqual([]);
    },
  });
});

test('T-PO-080 · Approving a declined (cancelled) order revives it as approved', { tag: ['@bug'] }, async ({ testId }) => {
  // CF-PO-02 has landed (as T-PO-079): the fixed branch runs.
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await orderIn(t, 'cancelled', { vendorId: vendor.id, lines: [L2, L3] });
  await expectApiNotThrottled();
  const before = await poRow(t, po.id);
  const res = await actor(t, 'finance', testId).post(`${PO}/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) });
  await bug('CF-PO-02', {
    symptom: async () => {
      expect(res.status).toBe(200);
      expect((await poRow(t, po.id)).state).toBe('approved');
      expect((await historyOf(t, po.id)).map((h) => h.decision)).toEqual(['rejected', 'approved']);
    },
    fixed: async () => {
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'CONFLICT', message: NOT_WAITING });
      expect(await poRow(t, po.id)).toEqual(before);
      expect((await historyOf(t, po.id)).map((h) => h.decision)).toEqual(['rejected']);
    },
  });
});

test('T-PO-081 · E6: a stale Approve after another tab\'s Decline is accepted', { tag: ['@bug'] }, async ({ asUser, testId }) => {

  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const a = await asUser(userOf(t, 'finance'));
  const b = await asUser(userOf(t, 'finance'));
  await openPane(a, po.id);
  await openPane(b, po.id);
  await note(a).fill('Not in the budget');
  await decide(a, declineBtn(a));
  await expect(queueTable(a).locator('tbody tr').filter({ hasText: po.number })).toHaveCount(0);
  await decide(b, approveBtn(b));
  await expectNotThrottled(b);
  await bug('CF-PO-02', {
    symptom: async () => {
      await expect(refusal(b)).toHaveCount(0);
      expect((await poRow(t, po.id)).state).toBe('approved');
      expect((await historyOf(t, po.id)).map((h) => h.decision)).toEqual(['rejected', 'approved']);
    },
    fixed: async () => {
      await expect(refusal(b)).toContainText(NOT_WAITING);
      expect(await poRow(t, po.id)).toMatchObject({ state: 'cancelled' });
      expect((await historyOf(t, po.id)).map((h) => h.decision)).toEqual(['rejected']);
      await open(b, `/purchase-orders/${po.id}`);
      await expect(statePill(b)).toHaveText(/^(Cancelled|Declined)$/);
    },
  });
});

test('T-PO-082 · Decline refusals: approved, already cancelled, draft', async ({ testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const finance = actor(t, 'finance', testId);
  await expectApiNotThrottled();
  for (const state of ['approved', 'cancelled', 'draft'] as const) {
    const po = await orderIn(t, state, { vendorId: vendor.id, lines: [L2] });
    const before = await poRow(t, po.id);
    const res = await finance.post(`${PO}/${po.id}/decline`, { remarks: 'Too late', expectedVersion: await orderVersion(po.id) });
    expect(res.status, state).toBe(409);
    expect(res.body, state).toMatchObject({ code: 'CONFLICT', message: NOT_WAITING });
    expect(await poRow(t, po.id), state).toEqual(before);
  }
});

test('T-PO-083 · Approving an already-approved order is refused as chain-complete', async ({ testId }) => {
  // Plan deviation: the plan expects 403 `chain-complete`. The order's state is read first (CF-PO-02), so
  // an approved order is refused 409 "This order is not waiting for a decision." before the engine can say it.
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2, L3] });
  await expectApiNotThrottled();
  const before = await poRow(t, po.id);
  const res = await actor(t, 'finance', testId).post(`${PO}/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) });
  expect(res.status).toBe(409);
  expect(res.body).toMatchObject({ code: 'CONFLICT', message: NOT_WAITING });
  expect((await poRow(t, po.id)).version).toBe(before.version);
  expect(await historyOf(t, po.id)).toHaveLength(1);
});

test('T-PO-088 · E7: a double click on Approve writes one decision', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const page = await asUser(userOf(t, 'finance'));
  await openPane(page, po.id);
  // hold the action's answer, so the pending state is on screen while the second click lands
  await page.route(
    (url) => url.pathname === '/approvals',
    async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 2_000));
      await route.continue();
    },
  );
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  // while pending the button's name is "Recording…", so it is found by its value, not by the name "Approve"
  const approving = paneDecision(page).locator('button[name="decision"][value="approve"]');
  await approveBtn(page).dblclick();
  await expect(approving).toHaveText('Recording…');
  await expect(approving).toBeDisabled();
  await answered;
  await expectNotThrottled(page);
  await expect(queueTable(page).locator('tbody tr').filter({ hasText: po.number })).toHaveCount(0);
  expect(await historyOf(t, po.id)).toHaveLength(1);
  expect(await poRow(t, po.id)).toMatchObject({ state: 'approved', version: po.version + 1 });
});

test('T-PO-089 · E5: the approvals pane with the API down', async ({ asUser }) => {
  const t = await tenantOf();
  const page = await asUser(userOf(t, 'finance'), 'web', { dead: true });
  await page.goto('/approvals');
  await expect(page.locator('main .empty b.es-h')).toHaveText(UNREACHABLE_TITLE);
  await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
});

test('T-PO-090 · E8: a refused decision keeps the typed note', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  // the manager reaches only the projects whose team it is on, and raises its orders on them (ADR-0018)
  const prj = await makeProject(t, testId);
  const po = await pendingOrder(t, { vendorId: vendor.id, projectId: prj.id, lines: [L2, L3] }, asApi(userOf(t, 'manager')));
  const page = await asUser(userOf(t, 'director'));
  await openPane(page, po.id);
  await note(page).fill('Not within the budget');
  await decide(page, declineBtn(page));
  await expect(refusal(page)).toContainText('Refused');
  await expectNotThrottled(page);
  expect((await poRow(t, po.id)).state).toBe('pending_approval');
  await bug('CF-PO-12', {
    symptom: async () => {
      await expect(note(page)).toHaveValue('');
    },
    fixed: async () => {
      await expect(note(page)).toHaveValue('Not within the budget');
    },
  });
});
