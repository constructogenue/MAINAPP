import { orderVersion } from '../support/db';
import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { bug, isOpen } from '../support/known-bugs';
import { elementHydrated } from '../support/hydration';
import { freshTenant } from '../support/tenants';
import {
  L2,
  L3,
  NO_CHAIN_NOTICE,
  PO,
  SENTENCE,
  actor,
  addStaff,
  expectApiNotThrottled,
  expectNotThrottled,
  historyOf,
  makeVendor,
  open,
  paneDecision,
  pendingOrder,
  poRow,
  principalId,
  section,
  setChain,
  sqlDeactivateChain,
  statePill,
  userOf,
  asApi,
} from './_helpers';

/**
 * T-PO-084…087: approval chains other than the default one stage of finance.
 * The chain is the tenant's, so each test configures a tenant of its own.
 */

const approveBtn = (page: Page) => paneDecision(page).getByRole('button', { name: 'Approve', exact: true });
const refusal = (page: Page) => paneDecision(page).locator('.notice.bad');

async function openPane(page: Page, id: string): Promise<void> {
  await open(page, `/approvals?order=${id}`);
  await expect(paneDecision(page)).toBeVisible();
  await elementHydrated(approveBtn(page));
}

async function approveOnPane(page: Page): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST');
  await approveBtn(page).click();
  await answered;
}

test('T-PO-084 · Quorum of 2: one person cannot count twice; a second approver completes', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  const finance2 = await addStaff(t, 'finance2', ['finance']);
  await setChain(t, [{ name: 'Pending Approval', approverRole: 'finance', minApprovals: 2 }]);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const one = await asUser(userOf(t, 'finance'));
  await openPane(one, po.id);
  await approveOnPane(one);
  // Not testable as planned: the plan reads "1 of 2" off the steps; no screen prints the count of approvals
  // so far. What is asserted: the order is still waiting, the step is still the current one, and one decision is recorded.
  await openPane(one, po.id);
  await expect(one.locator('main aside.pane h2.pane-t .pill')).toHaveText('Waiting for approval');
  await expect(one.locator('main aside.pane ol.steps li.now')).toContainText('Pending Approval');
  expect(await poRow(t, po.id)).toMatchObject({ state: 'pending_approval' });
  expect(await historyOf(t, po.id)).toHaveLength(1);
  await approveOnPane(one);
  await expectNotThrottled(one);
  const repeatRefusal = await refusal(one).textContent();
  const afterRepeat = await historyOf(t, po.id);
  const two = await asUser(finance2);
  await openPane(two, po.id);
  await approveOnPane(two);
  await expectNotThrottled(two);
  const finalState = (await poRow(t, po.id)).state;
  const finalHistory = await historyOf(t, po.id);
  await bug('CF-RG-14', {
    symptom: async () => {
      // the first approval is stored with an empty stage name: the repeat hits the unique key (a CONFLICT, not the
      // engine's refusal), the quorum never counts, and the order stays pending after two distinct approvers
      expect(repeatRefusal).toContain('That cannot be done in this state');
      expect(repeatRefusal).toContain('CONFLICT');
      expect(afterRepeat).toHaveLength(1);
      expect(finalState).toBe('pending_approval');
      expect(finalHistory.map((h) => h.stageName)).toEqual(['', '']);
    },
    fixed: async () => {
      // the same person twice is refused 403 with the engine's reason, not a CONFLICT from the unique key
      expect(repeatRefusal).toContain('Refused');
      expect(repeatRefusal).not.toContain('CONFLICT');
      expect(afterRepeat).toHaveLength(1);
      if (isOpen('CF-RG-54')) expect(repeatRefusal).toContain('approval refused: already-approved-this-stage');
      else expect(repeatRefusal).toContain(SENTENCE.alreadyApproved);
      expect(finalState).toBe('approved');
      expect(finalHistory.map((h) => h.decision)).toEqual(['approved', 'approved']);
      expect(finalHistory.map((h) => h.stageName)).toEqual(['Pending Approval', 'Pending Approval']);
      expect(finalHistory.map((h) => h.approverId).sort()).toEqual([await principalId(t, userOf(t, 'finance')), await principalId(t, finance2)].sort());
      await open(two, `/purchase-orders/${po.id}`);
      await expect(statePill(two)).toHaveText('Approved');
      // the API: a first approval that leaves the quorum short answers the stage still collecting
      const next = await pendingOrder(t, { vendorId: vendor.id, lines: [L2] });
      const first = await asApi(userOf(t, 'finance')).post<{ stage: string; complete: boolean }>(`${PO}/${next.id}/approve`, { expectedVersion: await orderVersion(next.id) });
      expect(first.status).toBe(200);
      expect(first.body).toMatchObject({ stage: 'Pending Approval', complete: false });
      const again = await actor(t, 'finance', testId).post(`${PO}/${next.id}/approve`, { expectedVersion: await orderVersion(next.id) });
      expect(again.status).toBe(403);
      expect(again.body).toMatchObject({ code: 'FORBIDDEN', message: 'approval refused: already-approved-this-stage' });
    },
  });
});

test('T-PO-085 · Two-stage chain advances stage by stage', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  // the first stage names the director: deciding needs `approve_po` as well as the stage's role (CF-RG-101's Expected,
  // RPT-B-1's grant), and of the default roles only the director and finance hold it
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance', 'director']);
  await setChain(t, [
    { name: 'Commercial check', approverRole: 'director' },
    { name: 'Pending Approval', approverRole: 'finance' },
  ]);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const director = await asUser(userOf(t, 'director'));
  await openPane(director, po.id);
  await approveOnPane(director);
  await openPane(director, po.id);
  await expect(director.locator('main aside.pane h2.pane-t .pill')).toHaveText('Waiting for approval');
  await expect(director.locator('main aside.pane ol.steps li')).toHaveCount(2);
  await expect(director.locator('main aside.pane ol.steps li').nth(1)).toHaveClass(/now/);
  // while CF-RG-14 is open the first approval of any chain is recorded with an empty stage name (T-PO-007), so step 1 is not found done
  await bug('CF-RG-14', {
    symptom: async () => {
      await expect(director.locator('main aside.pane ol.steps li').nth(0)).toHaveClass(/later/);
    },
    fixed: async () => {
      await expect(director.locator('main aside.pane ol.steps li').nth(0)).toHaveClass(/done/);
      expect((await historyOf(t, po.id)).map((h) => h.stageName)).toEqual(['Commercial check']);
    },
  });
  // Plan deviation: the plan reads `approval_stage` "Commercial check" after step 1. `approval_stage` records the
  // stage being collected (`domain/approval.ts`, `advanced.stage` is the NEXT stage), which is the finance stage.
  expect(await poRow(t, po.id)).toMatchObject({ state: 'pending_approval', approvalStage: 'Pending Approval' });
  const finance = await asUser(userOf(t, 'finance'));
  await openPane(finance, po.id);
  await approveOnPane(finance);
  await expectNotThrottled(finance);
  expect(await poRow(t, po.id)).toMatchObject({ state: 'approved' });
  expect((await historyOf(t, po.id)).map((h) => h.decision)).toEqual(['approved', 'approved']);
  await open(finance, `/purchase-orders/${po.id}`);
  await expect(statePill(finance)).toHaveText('Approved');
  await expect(section(finance, 'Approval').locator('ol.stepper li.done')).toHaveCount(2);
});

test('T-PO-086 · A stage ceiling refuses above it and approves under it', async ({ testId }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  await setChain(t, [{ name: 'Pending Approval', approverRole: 'finance', approvalCeilingPaise: '10000000' }]);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const big = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const small = await pendingOrder(t, { vendorId: vendor.id, lines: [L2] });
  const finance = actor(t, 'finance', testId);
  await expectApiNotThrottled();
  const refused = await finance.post(`${PO}/${big.id}/approve`, { expectedVersion: await orderVersion(big.id) });
  expect(refused.status).toBe(403);
  expect(refused.body).toMatchObject({ code: 'FORBIDDEN', message: 'approval refused: above-ceiling' });
  expect((await poRow(t, big.id)).state).toBe('pending_approval');
  expect(await historyOf(t, big.id)).toEqual([]);
  const ok = await finance.post<{ complete: boolean }>(`${PO}/${small.id}/approve`, { expectedVersion: await orderVersion(small.id) });
  expect(ok.status).toBe(200);
  expect(ok.body.complete).toBe(true);
  expect((await poRow(t, small.id)).state).toBe('approved');
});

test('T-PO-087 · With no active chain, every decision is refused and both screens say so', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance']);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  await sqlDeactivateChain(t);
  const page = await asUser(userOf(t, 'finance'));
  await open(page, `/purchase-orders/${po.id}`);
  await expect(section(page, 'Approval').locator('.empty b.es-h')).toHaveText('No approval chain is configured');
  await open(page, '/approvals');
  await expectNotThrottled(page);
  // `/approvals` decides the notice by the NUMBER of chains read (`approvals/page.tsx`), and `approvalChains` lists an
  // inactive chain too, so the page draws the chain as "Inactive" and says nothing is wrong
  const notice = page.locator('main .notice.warn');
  await bug('CF-RG-55', {
    symptom: async () => {
      await expect(notice).toHaveCount(0);
      await expect(page.locator('main').getByText('Inactive')).toBeVisible();
    },
    fixed: async () => {
      await expect(notice).toContainText(NO_CHAIN_NOTICE);
    },
  });
  const finance = actor(t, 'finance', testId);
  const reason = 'approval refused: no active approval chain is configured for purchase_order';
  const approve = await finance.post(`${PO}/${po.id}/approve`, { expectedVersion: await orderVersion(po.id) });
  expect(approve.status).toBe(403);
  expect(approve.body).toMatchObject({ code: 'FORBIDDEN', message: reason });
  const decline = await finance.post(`${PO}/${po.id}/decline`, { remarks: 'No chain', expectedVersion: await orderVersion(po.id) });
  expect(decline.status).toBe(403);
  expect(decline.body).toMatchObject({ code: 'FORBIDDEN', message: reason });
  expect((await poRow(t, po.id)).state).toBe('pending_approval');
  expect(await historyOf(t, po.id)).toEqual([]);
});
