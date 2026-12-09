import { orderVersion } from '../support/db';
import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { api } from '../support/api';
import { expectNotThrottled } from '../support/throttle';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import {
  ERROR_PAGE,
  PROVISION,
  expectNoCrash,
  extraUser,
  historyRows,
  holdActions,
  line,
  makeVendor,
  open,
  orderState,
  ownTenantOnce,
  principalId,
  rupees,
  sendForApproval,
  stat,
  userOf,
  type BlockedApprovals,
  type OrderRef,
  type VendorRef,
} from './_helpers';

/**
 * Deciding from the Approvals inbox's pane: approve, decline, and the form's
 * edges (E1, E3–E8), plus a newly sent order appearing (L6).
 *
 * Plan deviation (fixture): the plan runs these on the pool. Each row sends its
 * own order and asserts on that order's rows, but the pane's "next pending
 * order" and L6's "Waiting for approval" total are tenant-wide, so the file
 * runs in a tenant of its own, in order on one worker. Orders are raised by a
 * second procurement login ("proc2"), so the tenant's own `proc` is a login
 * that did not raise them (T-SHELL-137).
 */

test.describe.configure({ mode: 'default' });

interface Seeded {
  readonly raiser: string;
  readonly vendor: VendorRef;
}

const desk = ownTenantOnce<Seeded>('desk', ['admin', 'director', 'finance', 'proc'], async (tenant: Tenant) => {
  const raiser = await extraUser(tenant, 'proc', 'raiser');
  const vendor = await makeVendor(api(raiser), 'Sri Venkateshwara Plywood Traders', 'desk-vendor');
  return { raiser, vendor };
});

async function pending(testLabel: string, rate = '145000'): Promise<{ tenant: Tenant; order: OrderRef; data: Seeded }> {
  const { tenant, data } = await desk();
  const order = await sendForApproval(api(data.raiser), { vendorId: data.vendor.id, lines: [line(`Commercial plywood, 18 mm — ${testLabel}`, 25, rate)] });
  return { tenant, order, data };
}

function pane(page: Page) {
  return page.locator('main aside.pane');
}

function note(page: Page) {
  return pane(page).getByLabel('A note (needed to decline)');
}

function queueRow(page: Page, number: string) {
  return page.locator('main table[aria-label="Waiting for you"] tbody tr').filter({ has: page.locator('a.row-id', { hasText: new RegExp(`^${number}$`) }) });
}

test('T-SHELL-129 · Approvals: approve from the inbox', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, order } = await pending('T-SHELL-129');
  const finance = await principalId(tenant, userOf(tenant, 'finance'));
  const page = await asUser(userOf(tenant, 'finance'));
  await open(page, `/approvals?order=${order.id}`);
  await note(page).fill('Rates checked against agreed rate RC-07');
  await pane(page).getByRole('button', { name: 'Approve' }).click();
  await expect(page).toHaveURL((u) => u.pathname === '/approvals' && u.searchParams.get('order') !== order.id);
  await expect(queueRow(page, order.number)).toHaveCount(0);
  await page.reload();
  await expect(queueRow(page, order.number)).toHaveCount(0);
  const rows = await historyRows(order.id);
  expect(rows.map(({ decision, approverId, remarks }) => ({ decision, approverId, remarks }))).toEqual([
    { decision: 'approved', approverId: finance, remarks: 'Rates checked against agreed rate RC-07' },
  ]);
  expect(await orderState(order.id)).toBe('approved');
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-RG-14', {
    // the order's `approval_stage` is NULL until its first approval; the history row must name the
    // stage the approval was given at, not that empty current stage (`approve()`'s `approvedAt`)
    symptom: async () => {
      expect(rows.map((r) => r.stage)).toEqual(['']);
    },
    fixed: async () => {
      expect(rows.map((r) => r.stage)).toEqual(['Pending Approval']);
    },
  });
});

test('T-SHELL-130 · Approvals: decline from the inbox', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, order } = await pending('T-SHELL-130');
  const finance = await principalId(tenant, userOf(tenant, 'finance'));
  const page = await asUser(userOf(tenant, 'finance'));
  await open(page, `/approvals?order=${order.id}`);
  await note(page).fill('Rate is 12% above the agreed rate');
  await pane(page).getByRole('button', { name: 'Decline' }).click();
  await expect(page).toHaveURL((u) => u.pathname === '/approvals' && u.searchParams.get('order') !== order.id);
  await expect(queueRow(page, order.number)).toHaveCount(0);
  await page.reload();
  await expect(queueRow(page, order.number)).toHaveCount(0);
  expect(await historyRows(order.id)).toEqual([{ decision: 'rejected', approverId: finance, stage: 'Pending Approval', remarks: 'Rate is 12% above the agreed rate' }]);
  expect(await orderState(order.id)).toBe('cancelled');
});

test('T-SHELL-135 · E1 decision: decline with no note', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, order } = await pending('T-SHELL-135');
  const page = await asUser(userOf(tenant, 'finance'));
  await open(page, `/approvals?order=${order.id}`);
  await pane(page).getByRole('button', { name: 'Decline' }).click();
  const message = pane(page).locator('.notice').filter({ hasText: 'Say why it is declined' });
  await expect(message.locator('.t')).toHaveText('Say why it is declined — the person who raised it reads this.');
  await expect(message.locator('p')).toHaveText('Nothing was recorded.');
  expect(await historyRows(order.id)).toEqual([]);
  expect(await orderState(order.id)).toBe('pending_approval');
  await page.reload();
  await expect(queueRow(page, order.number)).toHaveCount(1);
});

test('T-SHELL-136 · E3 decision: a 4,000-character note', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, order } = await pending('T-SHELL-136');
  const long = `Checked against RC-07; ${'rate verified line by line. '.repeat(160)}`.slice(0, 4000);
  expect(long).toHaveLength(4000);
  const page = await asUser(userOf(tenant, 'finance'));
  await open(page, `/approvals?order=${order.id}`);
  await note(page).fill(long);
  // what the field holds: a `maxLength` added by a fix would truncate it
  const held = await note(page).inputValue();
  await pane(page).getByRole('button', { name: 'Approve' }).click();
  // root cause 3: the contract caps remarks at 2,000 (`decideApprovalInput`), and the
  // typed client validates before sending (`client.ts:152`), so the action throws
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(page);
  await bug('CF-PRJ-12', {
    symptom: async () => {
      await expect(page.getByText(ERROR_PAGE)).toBeVisible();
      expect(await historyRows(order.id)).toEqual([]);
      expect(await orderState(order.id)).toBe('pending_approval');
    },
    // either outcome the plan allows: refused naming the note (input kept, nothing
    // recorded), or accepted with the note stored exactly as the field held it
    fixed: async () => {
      const refusal = pane(page).locator('.notice').filter({ hasText: /note|remarks/i });
      // whichever answer comes: the refusal on the pane, or the move to the next order
      await Promise.race([
        refusal.waitFor().catch(() => undefined),
        page.waitForURL((u) => u.searchParams.get('order') !== order.id).catch(() => undefined),
      ]);
      await expectNoCrash(page);
      if ((await refusal.count()) > 0) {
        await expect(note(page)).toHaveValue(held);
        expect(await historyRows(order.id)).toEqual([]);
        expect(await orderState(order.id)).toBe('pending_approval');
      } else {
        const rows = await historyRows(order.id);
        expect(rows.map((r) => [r.decision, r.remarks])).toEqual([['approved', held]]);
      }
    },
  });
});

test('T-SHELL-137 · E4 decision: a role outside the chain', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, order } = await pending('T-SHELL-137');
  // the director: holds `approve_po`, so Approve is drawn, but the stage names finance (outside the chain). Proc holds
  // no `approve_po` and is offered no Approve at all (RPT-B-1, T-SHELL-008), which is not this edge
  const page = await asUser(userOf(tenant, 'director'));
  await open(page, `/approvals?order=${order.id}`);
  await pane(page).getByRole('button', { name: 'Approve' }).click();
  await expect(pane(page).locator('.notice').filter({ hasText: 'Refused' })).toBeVisible();
  await expectNoCrash(page);
  const res = await api(userOf(tenant, 'director')).post(`/api/v1/purchase-orders/${order.id}/approve`, { expectedVersion: await orderVersion(order.id) });
  expect(res.status).toBe(403);
  expect(await historyRows(order.id)).toEqual([]);
  expect(await orderState(order.id)).toBe('pending_approval');
  await page.reload();
  await expect(queueRow(page, order.number)).toHaveCount(1);
});

test('T-SHELL-139 · E6 decision: approving from a stale page after a decline', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, order } = await pending('T-SHELL-139');
  const a = await asUser(userOf(tenant, 'finance'));
  const b = await asUser(userOf(tenant, 'finance'));
  await open(a, `/approvals?order=${order.id}`);
  await open(b, `/approvals?order=${order.id}`);
  await note(a).fill('Vendor has not applied the agreed transport rate');
  await pane(a).getByRole('button', { name: 'Decline' }).click();
  await expect(a).toHaveURL((u) => u.searchParams.get('order') !== order.id);
  expect(await orderState(order.id)).toBe('cancelled');
  await pane(b).getByRole('button', { name: 'Approve' }).click();
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(b);
  await bug('CF-PO-02', {
    symptom: async () => {
      // accepted: the stale tab moves on as after any decision that landed
      await expect(b).toHaveURL((u) => u.searchParams.get('order') !== order.id);
      expect((await historyRows(order.id)).map((r) => r.decision)).toEqual(['rejected', 'approved']);
      expect(await orderState(order.id)).toBe('approved');
      // the order reads Approved, and still does after a reload
      await open(b, `/purchase-orders/${order.id}`);
      await expect(b.locator('main header.pgh .pill').first()).toHaveText('Approved');
      await b.reload();
      await expect(b.locator('main header.pgh .pill').first()).toHaveText('Approved');
    },
    fixed: async () => {
      await expect(pane(b).locator('.notice')).toContainText('This order is not waiting for a decision.');
      // nothing was recorded for the stale approve: the decline stands alone
      expect((await historyRows(order.id)).map((r) => r.decision)).toEqual(['rejected']);
      expect(await orderState(order.id)).toBe('cancelled');
      // and after a reload the order is no longer in the queue
      await b.reload();
      await expect(queueRow(b, order.number)).toHaveCount(0);
    },
  });
});

test('T-SHELL-140 · E7 decision: a double click approves once', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, order } = await pending('T-SHELL-140');
  const page = await asUser(userOf(tenant, 'finance'));
  await open(page, `/approvals?order=${order.id}`);
  await holdActions(page, '/approvals');
  const approve = pane(page).getByRole('button', { name: 'Approve' });
  await approve.dblclick();
  const pendingButton = pane(page).getByRole('button', { name: 'Recording…' });
  await expect(pendingButton).toBeDisabled();
  await expect(page).toHaveURL((u) => u.searchParams.get('order') !== order.id);
  // one row for the order (and so for its one stage), and it is an approval
  const rows = await historyRows(order.id);
  expect(rows.map((r) => r.decision)).toEqual(['approved']);
  expect(await orderState(order.id)).toBe('approved');
  await page.reload();
  await expect(queueRow(page, order.number)).toHaveCount(0);
});

test('T-SHELL-141 · E8 decision: a refused decision wipes the note', { tag: ['@bug'] }, async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, order } = await pending('T-SHELL-141');
  const a = await asUser(userOf(tenant, 'finance'));
  const b = await asUser(userOf(tenant, 'finance'));
  await open(a, `/approvals?order=${order.id}`);
  await open(b, `/approvals?order=${order.id}`);
  await note(a).fill('Duplicate of an order already placed');
  await pane(a).getByRole('button', { name: 'Decline' }).click();
  await expect(a).toHaveURL((u) => u.searchParams.get('order') !== order.id);
  await note(b).fill('Please re-quote with transport included');
  await pane(b).getByRole('button', { name: 'Decline' }).click();
  // plainly: the refusal is shown
  await expect(pane(b).locator('.notice[role="alert"]')).toBeVisible();
  // the sign-in throttle must never read as the symptom or the fix (rule 15)
  await expectNotThrottled(b);
  await bug('CF-PO-12', {
    symptom: async () => {
      await expect(note(b)).toHaveValue('');
    },
    fixed: async () => {
      await expect(note(b)).toHaveValue('Please re-quote with transport included');
    },
  });
  expect(await orderState(order.id)).toBe('cancelled');
});

test('T-SHELL-144 · L6 approvals: a newly sent order appears', async ({ asUser }) => {
  test.setTimeout(PROVISION);
  const { tenant, data } = await desk();
  const director = api(userOf(tenant, 'director'));
  const before = (await director.get<BlockedApprovals>('/api/v1/today/blocked-approvals')).body;
  const page = await asUser(userOf(tenant, 'director'));
  await open(page, '/approvals');
  const total = stat(page, 'Waiting for approval').locator('.v');
  await expect(total).toHaveText(before.count === 0 ? '0' : rupees(before.total));
  const order = await sendForApproval(api(data.raiser), { vendorId: data.vendor.id, lines: [line('Veneer, teak, 4 mm — T-SHELL-144', 12, '265000')] });
  await page.reload();
  await expect(queueRow(page, order.number)).toHaveCount(1);
  const after = (await director.get<BlockedApprovals>('/api/v1/today/blocked-approvals')).body;
  expect(after.count).toBe(before.count + 1);
  expect(BigInt(after.total) - BigInt(before.total)).toBe(BigInt(order.gross));
  await expect(total).toHaveText(rupees(after.total));
});
