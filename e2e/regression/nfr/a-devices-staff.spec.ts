import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { RUN } from '../support/env';
import { bug } from '../support/known-bugs';
import { expectNotThrottled } from '../support/throttle';
import { db } from '../support/db';
import { elementHydrated, formHydrated, pageHydrated } from '../support/hydration';
import { fetchLead, field, forms, leadRow, openLead } from '../crm/_helpers-b';
import { project, stageButton, stageButtons } from '../projects/_helpers';
import {
  PHONE,
  TABLET,
  asApi,
  decisionsOf,
  expectRaiseOffered,
  deciderOf,
  expectDeciderRefused,
  orderStateOf,
  expectInsideWidth,
  expectNoSidewaysScroll,
  expectReachable,
  openAt,
  leadTenant,
  PROVISION,
  userOf,
  waitingOrder,
  type Size,
  type Tenant,
} from './_helpers-a';

/**
 * T-NFR-007 to -014: the staff screens a person decides, files or manages from a phone or a tablet: Approvals, Leads,
 * a lead, and a project's Overview. Each test performs the screen's own task at that width and reads the write back.
 */

// the hook may provision a tenant, which waits out the platform's ten a minute (`PROVISION`: the worst case, plus the invites)
test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await leadTenant();
});

async function approvals(asUser: (credential: string) => Promise<Page>, size: Size, tenant: Tenant, testId: string): Promise<void> {
  const { order } = await waitingOrder(tenant, testId);
  const decider = await deciderOf(tenant);
  // the layout half runs as `director`, which holds every module, so it does not depend on what the decider's role is granted
  const page = await asUser(userOf(tenant, 'director'));
  // the queue opens the oldest waiting order's pane by itself and the pane replaces the list below 760 px, so the test
  // opens its own order's pane by address (the tenant holds other tests' orders too)
  await openAt(page, size, `/approvals?order=${order.id}`);
  const pane = page.locator('main aside.pane');
  await expect(pane).toBeVisible();
  await expect(pane.locator('h2.pane-t')).toContainText(order.number);
  const approve = pane.getByRole('button', { name: 'Approve' });
  const decline = pane.getByRole('button', { name: 'Decline' });
  await expectReachable(page, approve, 'Approve');
  await expectReachable(page, decline, 'Decline');
  await expectInsideWidth(page, pane, 'the order pane');
  await expectNoSidewaysScroll(page);
  // the way back to the list is drawn and inside the window
  const back = pane.getByRole('link', { name: 'Back to the list' });
  await expectReachable(page, back, 'Back to the list');
  const row = page.locator('main table[aria-label="Waiting for you"] tbody tr').filter({ has: page.locator('a.row-id', { hasText: new RegExp(`^${order.number}$`) }) });
  await back.click();
  await expect(page).toHaveURL((u) => u.pathname === '/approvals' && u.searchParams.get('order') === null);
  await expect(row).toHaveCount(1);
  await bug('CF-RG-98', {
    // `approvals/page.tsx:104` selects the oldest waiting order when none is named, so a pane is always open while
    // anything waits, and `.lv.with-pane > .lv-list` is not drawn below 760 px (`styles.css`: `@container (width < 760px)`)
    symptom: async () => {
      await expect(page.locator('main aside.pane')).toBeVisible();
      await expect(row.locator('a.row-id')).toBeHidden();
    },
    fixed: async () => {
      await expectInsideWidth(page, row.locator('a.row-id'), `the order ${order.number} in the queue`);
      await expectNoSidewaysScroll(page);
    },
  });
  // the decision, as the role the chain names (CF-RG-101): while it cannot decide, what every fix of RPT-B-1 and N-01 shares
  const decidePage = await asUser(userOf(tenant, decider.role));
  if (!decider.mayDecide) {
    await expectDeciderRefused(tenant, decider, order, decidePage);
    return;
  }
  await openAt(decidePage, size, `/approvals?order=${order.id}`);
  const decideApprove = decidePage.locator('main aside.pane').getByRole('button', { name: 'Approve' });
  await expectReachable(decidePage, decideApprove, 'Approve');
  await decideApprove.click();
  await expect(decidePage).toHaveURL((u) => u.pathname === '/approvals' && u.searchParams.get('order') !== order.id);
  expect(await decisionsOf(tenant.id, order.id)).toEqual(['approved']);
  expect(await orderStateOf(tenant.id, order.id)).toBe('approved');
  await decidePage.reload();
  // the queue is drawn (its heading), so an absent row is the order decided and not a page that failed
  await expect(decidePage.locator('main h1')).toHaveText('Approvals');
  await expect(decidePage.locator('main table[aria-label="Waiting for you"] tbody tr').filter({ has: decidePage.locator('a.row-id', { hasText: new RegExp(`^${order.number}$`) }) })).toHaveCount(0);
  await expectNoSidewaysScroll(decidePage);
  await expectNotThrottled(decidePage);
}

test('T-NFR-007 · web Approvals at 375×812', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  await approvals(asUser, PHONE, tenant, testId);
});

test('T-NFR-008 · web Approvals at 768×1024', { tag: ['@bug'] }, async ({ asUser, tenant, testId }) => {
  await approvals(asUser, TABLET, tenant, testId);
});

async function leadsList(page: Page, size: Size, tenant: Tenant, testId: string): Promise<void> {
  const admin = asApi(userOf(tenant, 'admin'));
  const stages = ['lead', 'qualified', 'negotiation'] as const;
  const made = [];
  for (const [i, stage] of stages.entries()) made.push(await openLead(admin, testId, stage, {}, String(i + 1)));
  await page.setViewportSize(size);
  await page.goto(`/crm?q=${encodeURIComponent(`${testId} · ${RUN}`)}`);
  const rows = page.getByRole('table', { name: 'Leads' }).locator('tbody tr');
  await expect(rows).toHaveCount(3);
  const label = { lead: 'New', qualified: 'Qualified', negotiation: 'Negotiating' } as const;
  for (const lead of made) {
    const row = rows.filter({ has: page.locator(`a[href="/crm/${lead.id}"]`) });
    const name = row.locator(`a[href="/crm/${lead.id}"]`);
    await expect(name).toContainText(lead.clientName);
    await expectInsideWidth(page, name, `the lead ${lead.clientName}`);
    await expect(row.locator('.sub.alt')).toHaveText(label[lead.stage as keyof typeof label]);
    await expect(row).toContainText('₹45,00,000.00');
  }
  await expectNoSidewaysScroll(page);
  // New lead is reachable and opens its drawer inside the window
  const newLead = page.getByRole('button', { name: 'New lead' }).first();
  await expectReachable(page, newLead, 'New lead');
  await elementHydrated(newLead);
  await newLead.click();
  const drawer = page.getByRole('dialog', { name: 'New lead' });
  await expect(drawer).toBeVisible();
  await drawer.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((a) => a.finished));
  });
  await expectInsideWidth(page, drawer, 'the New lead drawer');
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expectNotThrottled(page);
}

test('T-NFR-009 · web Leads at 375×812', async ({ asUser, testId }) => {
  const t = await leadTenant();
  await leadsList(await asUser(userOf(t, 'admin')), PHONE, t, testId);
});

test('T-NFR-010 · web Leads at 768×1024', async ({ asUser, testId }) => {
  const t = await leadTenant();
  await leadsList(await asUser(userOf(t, 'admin')), TABLET, t, testId);
});

async function leadPage(page: Page, size: Size, tenant: Tenant, testId: string): Promise<void> {
  const admin = asApi(userOf(tenant, 'admin'));
  const lead = await openLead(admin, testId, 'lead');
  await page.setViewportSize(size);
  await page.goto(`/crm/${lead.id}`);
  const form = forms.edit(page);
  await formHydrated(field(form, 'clientName'));
  const stage = field(form, 'stage');
  await expectReachable(page, stage, 'the stage select');
  await expectNoSidewaysScroll(page);
  await stage.selectOption('qualified');
  await field(form, 'notes').fill('Site visit booked for Saturday');
  const save = form.getByRole('button', { name: 'Save lead' });
  await expectReachable(page, save, 'Save lead');
  await save.click();
  await expect(form.locator('.notice[role="note"]')).toHaveText('Saved.');
  // the write landed
  const row = await leadRow(lead.id);
  expect(row).toMatchObject({ stage: 'qualified', notes: 'Site visit booked for Saturday', version: 2 });
  expect((await fetchLead(admin, lead)).stage).toBe('qualified');
  await page.reload();
  await formHydrated(field(forms.edit(page), 'clientName'));
  await expect(field(forms.edit(page), 'stage')).toHaveValue('qualified');
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
}

test('T-NFR-011 · web a lead at 375×812', async ({ asUser, testId }) => {
  const t = await leadTenant();
  await leadPage(await asUser(userOf(t, 'admin')), PHONE, t, testId);
});

test('T-NFR-012 · web a lead at 768×1024', async ({ asUser, testId }) => {
  const t = await leadTenant();
  await leadPage(await asUser(userOf(t, 'admin')), TABLET, t, testId);
});

async function overview(page: Page, size: Size, tenant: Tenant, testId: string): Promise<void> {
  const p = await project(tenant, testId, 'in_progress');
  await openAt(page, size, `/projects/${p.id}`);
  const header = page.locator('main header.pgh');
  await expect(header.locator('h1')).toHaveText('Overview');
  await expect(header.locator('p.ps')).toContainText(p.name);
  await expectNoSidewaysScroll(page);
  const buttons = stageButtons(page);
  await expect(buttons).toHaveText(['Mark handed over', 'Close project']);
  const handOver = stageButton(page, 'Mark handed over');
  const raise = header.getByRole('link', { name: 'Raise an order', exact: true });
  await expectReachable(page, handOver, 'Mark handed over');
  await expectReachable(page, stageButton(page, 'Close project'), 'Close project');
  // "Raise an order" was drawn for every login while the admin lacked `create_po` (N-05); the admin holds it since the fix
  await expectRaiseOffered(page, tenant, raise);
  await pageHydrated(page);
  await handOver.click();
  await expect(buttons).toHaveText(['Close project']);
  expect(await stateOf(tenant.id, p.id)).toBe('handed_over');
  await page.reload();
  await expect(buttons).toHaveText(['Close project']);
  await expectNoSidewaysScroll(page);
  await expectNotThrottled(page);
}

async function stateOf(tenantId: string, id: string): Promise<string> {
  return String(await db.value(`SELECT state FROM projects.projects WHERE tenant_id = $1 AND id = $2`, [tenantId, id]));
}

test('T-NFR-013 · web project Overview at 375×812', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  await overview(await as('admin'), PHONE, tenant, testId);
});

test('T-NFR-014 · web project Overview at 768×1024', { tag: ['@bug'] }, async ({ as, tenant, testId }) => {
  await overview(await as('admin'), TABLET, tenant, testId);
});
