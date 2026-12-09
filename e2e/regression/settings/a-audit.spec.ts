import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { db } from '../support/db';
import { bug } from '../support/known-bugs';
import type { Tenant } from '../support/tenants';
import { PROVISION_TIMEOUT, approveThroughChain, makeVendor, raiseOrder, submitOrder, userOf, workerTenant, type PurchaseOrder } from './_helpers-a';

/**
 * T-SET-131/132: the Activity log, after an order is approved.
 *
 * Plan deviation: fixture `pool` → the worker tenant (`workerTenant`), because
 * "a new first event" cannot be told apart from the `b-*` specs' events landing
 * in the pooled tenant's log at the same moment.
 */

test.describe.configure({ mode: 'default' });

let tenant: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await workerTenant();
});

async function approvedOrder(testId: string): Promise<{ po: PurchaseOrder; event: Record<string, unknown> }> {
  const vendor = await makeVendor(tenant, testId, 'Sthambhika Structural Works');
  const po = await submitOrder(tenant, await raiseOrder(tenant, testId, vendor.id));
  await approveThroughChain(tenant, po.id);
  const event = await db.one(
    `SELECT action, entity_type, entity_id, actor_id, actor_kind, occurred_at::text AS occurred_at FROM workflow.audit_events
      WHERE tenant_id = $1 ORDER BY occurred_at DESC, id DESC LIMIT 1`,
    [tenant.id],
  );
  return { po, event };
}

function firstEvent(page: Page): Locator {
  return page.locator('ul.list.day > li').first();
}

test('T-SET-131 · Activity log: events are listed', async ({ asUser, testId }) => {
  // signed in first: the sign-in is on the trail (RPT-E-3), and the approval is to be the newest event
  const page = await asUser(userOf(tenant, 'admin'));
  const { po, event } = await approvedOrder(testId);
  // the newest event is the approval of this order
  expect(event['entity_type']).toBe('purchase_order');
  expect(event['entity_id']).toBe(po.id);
  expect(String(event['action'])).toMatch(/approv/);
  const label = String(event['action']).replace(/[._]/g, ' ');
  await page.goto('/settings/audit');
  const first = firstEvent(page);
  // the record by its number, as N-19's fix names it (the number a person knows, not the id)
  await expect(first.locator('div')).toContainText(`${label} — Purchase order ${po.number}`);
  expect(label).toBe('purchase order approved');
  await page.reload();
  await expect(firstEvent(page).locator('div code')).toHaveText(po.number);
});

test('T-SET-132 · Activity log: people and records appear as raw ids', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  // signed in first: the sign-in is on the trail (RPT-E-3), and the approval is to be the newest event
  const page = await asUser(userOf(tenant, 'admin'));
  const { po, event } = await approvedOrder(testId);
  await page.goto('/settings/audit');
  const first = firstEvent(page);
  await expect(first).toBeVisible();
  await expectNotThrottled(page);
  await bug('N-19', {
    symptom: async () => {
      await expect(first.locator('div code')).toHaveText(po.id);
      await expect(first.locator('small')).toHaveText(`${String(event['actor_id'])} staff`);
      await expect(first.locator('small .pill')).toHaveText('staff');
      // the time as stored: fractional seconds (Postgres drops trailing zeros, so up to six digits), UTC
      await expect(first.locator('.when')).toHaveText(/^\d{2}:\d{2}:\d{2}(\.\d{1,6})?\+00$/);
      await expect(first.locator('.when')).toHaveText(String(event['occurred_at']).slice(11));
    },
    fixed: async () => {
      await expect(first).toContainText(po.number);
      await expect(first).not.toContainText(po.id);
      await expect(first).not.toContainText(String(event['actor_id']));
      // the event's own time in IST, on a 24- or 12-hour clock
      const ist = await db.one(
        `SELECT to_char($1::timestamptz AT TIME ZONE 'Asia/Kolkata', 'HH24:MI') AS h24, to_char($1::timestamptz AT TIME ZONE 'Asia/Kolkata', 'FMHH12:MI am') AS h12`,
        [event['occurred_at']],
      );
      await expect(first.locator('.when')).toHaveText(new RegExp(`^(${String(ist['h24'])}|${String(ist['h12'])})$`, 'i'));
    },
  });
});
