import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectNotThrottled } from '../support/throttle';
import { api, expectStatus, acceptOrder } from '../support/api';
import { db, orderVersion } from '../support/db';
import { bug, isOpen } from '../support/known-bugs';
import { RUN } from '../support/env';
import { idemKey, isoDate, todayIST, uniqueCode } from '../support/ids';
import { portalLogin, type Tenant } from '../support/tenants';
import {
  PROVISION_TIMEOUT,
  activeChain,
  approveThroughChain,
  card,
  formWith,
  makeVendor,
  ownTenantOnce,
  raiseOrder,
  refusal,
  refused,
  roleId,
  saved,
  submitOrder,
  userOf,
} from './_helpers-a';
import { formHydrated } from '../support/hydration';

/**
 * T-SET-085, 087 (plan fixture `own`) and 086: a chain saved on Approval steps,
 * then an order or a bill moved through it by the people it names.
 *
 * T-SET-086's plan fixture is `pool`; it runs here instead (deviation) because
 * paying a bill needs the statutory values loaded, a vendor login linked and a
 * payment chain changed — tenant-wide state the `b-*` specs and T-SET-108's
 * rate would otherwise share.
 */

test.describe.configure({ mode: 'default' });

const own = ownTenantOnce('chains', ['admin', 'director', 'finance', 'proc', 'sales']);
let tenant: Tenant;

test.beforeAll(async () => {
  test.setTimeout(PROVISION_TIMEOUT);
  tenant = await own();
});

function poForm(page: Page): Locator {
  return formWith(card(page, /^Purchase orders$/), 'Save chain');
}

/**
 * Stage 1 of the purchase-order chain, set to one role on the screen and saved.
 * With `name`, the chain is saved under that name too: a name no earlier
 * version carries.
 */
async function saveStageOneRole(page: Page, role: string | { readonly value: string }, name?: string): Promise<Locator> {
  await page.goto('/settings/approvals');
  const form = poForm(page);
  await formHydrated(form);
  if (name !== undefined) await form.locator('[name="name"]').fill(name);
  await form.getByLabel('Stage 1 approver role', { exact: true }).selectOption(typeof role === 'string' ? { label: role } : role);
  await form.getByRole('button', { name: 'Save chain' }).click();
  return form;
}

/** Approve on the approvals pane, and wait for the server action's answer (the decision is committed by then). */
async function decide(page: Page, orderId: string): Promise<void> {
  await page.goto(`/approvals?order=${orderId}`);
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/approvals');
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  await answered;
}

async function history(orderId: string): Promise<Array<Record<string, unknown>>> {
  return db.many(`SELECT approver_id, decision, stage_name FROM workflow.approval_history WHERE tenant_id = $1 AND entity_id = $2 ORDER BY occurred_at`, [
    tenant.id,
    orderId,
  ]);
}

async function orderState(orderId: string): Promise<string> {
  return String(await db.value(`SELECT state FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`, [tenant.id, orderId]));
}

test('T-SET-085 · Chain: a stage open to anyone signed in lets any staff approve', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  // the empty role: the option read "Anyone signed in" until RPT-C-7's fix, "Choose a role…" since; the value is ''
  const form = await saveStageOneRole(page, { value: '' });
  await expect(saved(form).or(refused(form))).toBeVisible();
  await expectNotThrottled(page);
  await bug('RPT-C-7', {
    symptom: async () => {
      await expect(saved(form)).toHaveText('Saved. Purchase order approval now has 1 stage, and it applies to requests from now on.');
      expect((await activeChain(tenant, 'purchase_order')).stages[0]?.['approver_role']).toBe('');
      const vendor = await makeVendor(tenant, testId);
      const po = await submitOrder(tenant, await raiseOrder(tenant, testId, vendor.id));
      // sales approves on /approvals while N-01 still draws it for a role without the module; once N-01
      // is closed the page is "Not here" for sales, and the same decision goes through the API (the
      // empty-stage entitlement under test is the server's)
      if (isOpen('N-01')) {
        const sales = await asUser(userOf(tenant, 'sales'));
        await decide(sales, po.id);
        await sales.reload();
      } else {
        expectStatus(await api(userOf(tenant, 'sales')).post(`/api/v1/purchase-orders/${po.id}/approve`, { remarks: 'Checked', expectedVersion: await orderVersion(po.id) }), [200, 201], 'sales approves');
      }
      expect(await orderState(po.id)).toBe('approved');
      const rows = await history(po.id);
      expect(rows.map((r) => r['approver_id'])).toEqual([await roleId(tenant, 'sales')]);
    },
    fixed: async () => {
      await expect(refused(form)).toBeVisible();
      expect((await activeChain(tenant, 'purchase_order')).stages[0]?.['approver_role']).not.toBe('');
    },
  });
});

test('T-SET-087 · Chain: a change applies to the next order', async ({ asUser, testId }) => {
  const page = await asUser(userOf(tenant, 'admin'));
  const name = `Purchase order approval · ${RUN}`;
  const form = await saveStageOneRole(page, 'Director', name);
  await expect(saved(form)).toHaveText(`Saved. ${name} now has 1 stage, and it applies to requests from now on.`);
  await page.reload();
  await expect(poForm(page).getByLabel('Stage 1 approver role', { exact: true })).toHaveValue('director');
  expect((await activeChain(tenant, 'purchase_order')).stages[0]?.['approver_role']).toBe('director');

  const vendor = await makeVendor(tenant, testId);
  const po = await submitOrder(tenant, await raiseOrder(tenant, testId, vendor.id));
  const finance = await asUser(userOf(tenant, 'finance'));
  await decide(finance, po.id);
  await expect(refusal(finance, 'Refused')).toBeVisible();
  expect(await history(po.id)).toEqual([]);
  expect(await orderState(po.id)).toBe('pending_approval');

  const director = await asUser(userOf(tenant, 'director'));
  await decide(director, po.id);
  expect(await orderState(po.id)).toBe('approved');
  const rows = await history(po.id);
  expect(rows.map((r) => r['approver_id'])).toEqual([await roleId(tenant, 'director')]);
  await director.goto(`/purchase-orders/${po.id}`);
  await expect(director.getByRole('heading', { level: 1 })).toContainText(po.number);
});

test('T-SET-086 · Chain: a configured payment chain is never consulted', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  test.setTimeout(120_000); // cause: a vendor login, an order through its chain, a bill and a payment are all set up here
  // the Payment requests chain, Procurement then Finance, saved on the screen
  const page = await asUser(userOf(tenant, 'admin'));
  await page.goto('/settings/approvals');
  const form = formWith(card(page, /^Payment requests$/), 'Save chain');
  await formHydrated(form);
  await form.getByLabel('Stage 1 name', { exact: true }).fill('Pending Procurement');
  await form.getByLabel('Stage 1 approver role', { exact: true }).selectOption({ label: 'Procurement' });
  await form.getByLabel('Stage 2 name', { exact: true }).fill('Pending Finance');
  await form.getByLabel('Stage 2 approver role', { exact: true }).selectOption({ label: 'Finance' });
  await form.getByRole('button', { name: 'Save chain' }).click();
  await expect(saved(form)).toHaveText(/^Saved\. .+ now has 2 stages, and it applies to requests from now on\.$/);
  expect((await activeChain(tenant, 'payment_request')).stages.map((s) => s['approver_role'])).toEqual(['proc', 'finance']);

  // a bill to pay: the statutory values, an approved order, the vendor's bill, acknowledged
  const admin = api(userOf(tenant, 'admin'));
  expectStatus(await admin.post('/api/v1/settings/tax/statutory-values', {}), [200, 201], 'load statutory values');
  const vendor = await makeVendor(tenant, `${testId}p`, 'Lepankar Paint Works');
  const login = await portalLogin(tenant, 'vendor', vendor.id, `Lepankar ${uniqueCode('L', testId)}`);
  const po = await submitOrder(tenant, await raiseOrder(tenant, testId, vendor.id, undefined, 'proc', 1));
  await approveThroughChain(tenant, po.id);
  await acceptOrder(login.email, po.id);
  const bill = expectStatus(
    await api(login.email).post<{ id: string }>(
      '/api/v1/portal/vendor/bills',
      { purchaseOrderId: po.id, billNumber: uniqueCode('LPW', testId, 32), amountClaimed: '1770000' },
      { idempotencyKey: idemKey(`${testId}.bill`) },
    ),
    201,
    'vendor submits the bill',
  );
  expectStatus(
    await api(userOf(tenant, 'finance')).post(`/api/v1/purchase-orders/bills/${bill.id}/acknowledge`, {
      taxableAmount: '1500000',
      gstAmount: '270000',
      dueOn: isoDate(30),
    }),
    200,
    'acknowledge the bill',
  );
  // finance pays it (through the API: the plan's Money › Bills › Pay is T-MNY's screen)
  const paid = await api(userOf(tenant, 'finance')).post(
    `/api/v1/money/bills/${bill.id}/pay`,
    { paidOn: todayIST(), reference: `NEFT ${uniqueCode('UTR', testId)}` },
    { idempotencyKey: idemKey(`${testId}.pay`) },
  );
  const rows = await db.many(`SELECT stage_name, approver_id FROM workflow.approval_history WHERE tenant_id = $1 AND entity_type = 'payment_request'`, [tenant.id]);
  await expectNotThrottled(page);
  await bug('J-12', {
    symptom: async () => {
      expect(paid.status, paid.text).toBe(201);
      expect(rows).toEqual([]);
      expect(await db.value(`SELECT count(*)::int FROM finance.vendor_payments WHERE tenant_id = $1`, [tenant.id])).toBe(1);
    },
    fixed: async () => {
      // The payment waits for the chain's first stage instead of being recorded: refused as a conflict that names the stage
      // it waits for (`paymentHeldBecause`, services/host/src/api/decisions.ts), and nothing paid
      expect(paid.status, paid.text).toBe(409);
      expect(JSON.parse(paid.text)).toMatchObject({
        code: 'CONFLICT',
        message: 'This payment is waiting for approval at Pending Procurement. It can be paid once that is done.',
      });
      expect(await db.value(`SELECT count(*)::int FROM finance.vendor_payments WHERE tenant_id = $1`, [tenant.id])).toBe(0);
    },
  });
});
