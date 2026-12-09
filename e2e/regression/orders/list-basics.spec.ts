import { randomUUID } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { freshTenant } from '../support/tenants';
import { DEMO_TENANTS } from '../../../scripts/demo-principals.mjs';
import { bug } from '../support/known-bugs';
import { expectOutsideRole } from '../support/reach';
import {
  cellOf,
  L2,
  L3,
  PO,
  PROVISION,
  approve,
  chooseFilter,
  columnHeads,
  chip,
  crumbs,
  emptyState,
  expectNotThrottled,
  listTitle,
  kv,
  listRow,
  listTable,
  makeProject,
  makeVendor,
  open,
  ownTenantOnce,
  pane,
  pendingOrder,
  raise,
  setChain,
  sub,
  userOf,
  asApi,
} from './_helpers';

/**
 * T-PO list page: header, roles, record pane and project twin
 * (`purchase-orders/list.tsx`, `projects/[projectId]/orders/page.tsx`).
 * The file's tenant is its own (`_helpers.ts` header), in order on one worker.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('list-basics', ['admin', 'proc', 'finance', 'zero', 'manager']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
});

const [BHITARANG] = DEMO_TENANTS as unknown as [{ readonly proc: { readonly email: string } }];

interface Count {
  readonly count: number;
}

test('T-PO-001 · Orders list renders with its columns, count line and Raise button', async ({ asUser }) => {
  const proc = asApi(BHITARANG.proc.email);
  const n = expectStatus(await proc.get<Count>(`${PO}?limit=1`), 200, 'list orders').count;
  const m = expectStatus(await proc.get<Count>('/api/v1/today/blocked-approvals'), 200, 'blocked approvals').count;
  const page = await asUser(BHITARANG.proc.email);
  await open(page, '/purchase-orders');
  await expect(listTitle(page)).toHaveText('All orders');
  await expect(sub(page)).toHaveText(new RegExp(`^${String(n)} orders · ${String(m)} waiting for approval · next number \\S+$`));
  expect(await columnHeads(page)).toEqual(['Raised', 'Order', 'Vendor', 'Project', 'Status', 'Total', 'Rates', 'Attachment']);
  await expect(page.locator('main header.pgh').getByRole('link', { name: 'Raise an order' })).toBeVisible();
  const totals = await listTable(page).locator('tbody tr td.num:not(.dt)').allTextContents();
  expect(totals).toHaveLength(Math.min(n, 50));
  for (const t of totals) expect(t.trim()).toMatch(/^₹[0-9,]+\.[0-9]{2}$/);
  await expectNotThrottled(page);
});

test('T-PO-002 · "Raise an order" is drawn only for roles holding create_po', async ({ asUser, testId }, testInfo) => {
  const t = await freshTenant(testInfo, ['admin', 'proc', 'manager', 'finance', 'accountant', 'director', 'site', 'sales']);
  const roles = ['proc', 'manager', 'finance', 'accountant', 'director', 'admin', 'site', 'sales'] as const;
  // the administrator raises orders since N-05 (migration 0124)
  const mayRaise = new Set<string>(['proc', 'manager', 'admin']);
  // sales does not reach Orders: since N-01's fix the screen tells it so, and draws no Raise link either. Site reaches
  // them since N-06 (the orders due on site) and holds no `create_po`
  const reaches = new Set<string>();
  for (const role of roles) {
    const e = expectStatus(await asApi(userOf(t, role)).get<{ modules: string[]; actions: string[] }>('/api/v1/identity/me/entitlements'), 200, `entitlements of ${role}`);
    expect(e.actions.includes('create_po'), `${role} holds create_po`).toBe(mayRaise.has(role));
    if (e.modules.includes('purchase_orders')) reaches.add(role);
  }
  expect([...reaches].sort(), 'the roles that reach Orders').toEqual(['accountant', 'admin', 'director', 'finance', 'manager', 'proc', 'site']);
  // the empty state first: the tenant holds no order
  for (const role of roles) {
    const page = await asUser(userOf(t, role));
    await open(page, '/purchase-orders');
    if (!reaches.has(role)) {
      await expectOutsideRole(page, 'Not here', role);
      await expect(page.locator('main').getByRole('link', { name: 'Raise an order' }), `outside, ${role}`).toHaveCount(0);
      continue;
    }
    await expect(emptyState(page).locator('b.es-h'), role).toHaveText('No orders yet');
    await expect(emptyState(page).getByRole('link', { name: 'Raise an order' }), `empty state, ${role}`).toHaveCount(mayRaise.has(role) ? 1 : 0);
    await expect(page.locator('main header.pgh').getByRole('link', { name: 'Raise an order' }), `header, ${role}`).toHaveCount(mayRaise.has(role) ? 1 : 0);
    // a role that reaches Orders without the power is told which one it needs, by its Settings › Roles name (N-05)
    if (!mayRaise.has(role)) {
      await expect(emptyState(page).locator('p').first(), `empty state, ${role}`).toHaveText(
        'Raising an order needs the “Create purchase orders” permission, which your role does not have. An administrator gives it to a role in Settings › Roles.',
      );
      // and Today's empty spend panel offers it no "Raise an order" either
      await open(page, '/');
      const spend = page.locator('main section.card').filter({ has: page.locator('.card-h', { hasText: 'Spend by trade package' }) });
      await expect(spend, `spend panel, ${role}`).toHaveCount(1);
      await expect(spend.getByRole('link', { name: 'Raise an order' }), `spend panel, ${role}`).toHaveCount(0);
    }
  }
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  // the manager may raise and reaches only the projects whose team it is on: on none yet, it is told so, with no form
  const offTeam = await asUser(userOf(t, 'manager'));
  await open(offTeam, '/purchase-orders?new=1');
  await expect(offTeam.locator('#raise-order')).toContainText('Your role reaches only the projects you are on, and you are on none yet.');
  await expect(offTeam.locator('#raise-order form')).toHaveCount(0);
  // on a project the scoped logins are on: an order on no project is only for a login that sees every project (ADR-0018)
  const prj = await makeProject(t, testId);
  // and now the form requires the project
  await offTeam.reload();
  await expect(offTeam.locator('#raise-order select[name="projectId"]')).toHaveAttribute('required', '');
  await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, projectId: prj.id, lines: [L2] });
  for (const role of roles) {
    const page = await asUser(userOf(t, role));
    await open(page, '/purchase-orders');
    if (!reaches.has(role)) {
      await expectOutsideRole(page, 'Not here', role);
      continue;
    }
    await expect(listTable(page), role).toBeVisible();
    await expect(page.locator('main header.pgh').getByRole('link', { name: 'Raise an order' }), `list, ${role}`).toHaveCount(mayRaise.has(role) ? 1 : 0);
  }
});

test('T-PO-003 · A zero-role login can open and read the orders list', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2, L3] });
  const zero = userOf(t, 'zero');
  const page = await asUser(zero);
  await open(page, `/purchase-orders/${po.id}`);
  await expectNotThrottled(page);
  const listed = await asApi(zero).get(`${PO}?limit=5`);
  await bug('N-01', {
    symptom: async () => {
      await expect(page.locator('main').getByText('₹1,36,880.00').first()).toBeVisible();
      expect(listed.status).toBe(200);
      await open(page, `/purchase-orders?q=${po.number}`);
      await expect(listRow(page, po.number)).toContainText('₹1,36,880.00');
    },
    fixed: async () => {
      // the contract documents FORBIDDEN as "authenticated, but not permitted"; the plan names no message
      expect(listed.status).toBe(403);
      expect((listed.body as { code: string }).code).toBe('FORBIDDEN');
      // the page rendered (not Next's error page) and shows no figure
      await expect(page.locator('header.topbar')).toBeVisible();
      await expect(page.getByText(/This page couldn.t load|^Something went wrong on our side$/i)).toHaveCount(0);
      await expect(page.locator('main').getByText('₹1,36,880.00')).toHaveCount(0);
    },
  });
});

test('T-PO-012 · Project › Orders: project header, Orders/Plan subtabs, no Project column', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const prj2 = await makeProject(t, testId, { key: 'b', name: 'Kharadi office floor 7' });
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  const mine = await raise(proc, { vendorId: vendor.id, projectId: prj.id, lines: [L2] });
  const other = await raise(proc, { vendorId: vendor.id, projectId: prj2.id, lines: [L3] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/projects/${prj.id}/orders`);
  await expect(crumbs(page)).toHaveText([prj.code, 'Procurement']);
  const tabs = page.locator('main nav.subtabs[aria-label="Views"]');
  await expect(tabs.getByRole('link', { name: 'Orders', exact: true })).toHaveAttribute('aria-current', 'page');
  expect(await columnHeads(page)).toEqual(['Raised', 'Order', 'Vendor', 'Status', 'Total', 'Rates', 'Attachment']);
  await expect(page.locator('main details.fwrap summary', { hasText: /^Project:/ })).toHaveCount(0);
  await expect(listRow(page, mine.number)).toBeVisible();
  await expect(listRow(page, other.number)).toHaveCount(0);
  await tabs.getByRole('link', { name: 'Plan', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${prj.id}/procurement$`));
  await page.locator('main nav.subtabs[aria-label="Views"]').getByRole('link', { name: 'Orders', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${prj.id}/orders$`));
  await expect(page.locator('main nav.subtabs[aria-label="Views"]').getByRole('link', { name: 'Orders', exact: true })).toHaveAttribute('aria-current', 'page');
  const scoped = expectStatus(await proc.get<Count>(`${PO}?projectId=${prj.id}`), 200, 'orders of the project');
  expect(scoped.count).toBe(1);
});

test('T-PO-013 · Project › Orders for an unknown or other-tenant project', async ({ asUser }) => {
  const t = await tenantOf();
  const missing = randomUUID();
  const proc = asApi(userOf(t, 'proc'));
  const project = await proc.get(`/api/v1/projects/${missing}`);
  expect(project.status).toBe(404);
  expect(project.body).toMatchObject({ code: 'NOT_FOUND' });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/projects/${missing}/orders`);
  await expect(emptyState(page).locator('b.es-h')).toHaveText('This project could not be found');
  await expect(emptyState(page).getByRole('link', { name: 'Back to Projects' })).toHaveAttribute('href', '/projects');
});

test('T-PO-014 · Row click opens the record pane with figures, rates and steps', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, projectId: prj.id, lines: [L2, L3] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?q=${po.number}`);
  await (await cellOf(page, po.number, 'Total')).click();
  await expect(page).toHaveURL(new RegExp(`[?&]order=${po.id}`));
  const p = pane(page);
  await expect(p.locator('h2.pane-t')).toContainText(po.number);
  await expect(p.locator('h2.pane-t .pill')).toHaveText('Waiting for approval');
  await expect(p.locator('.pane-h small')).toContainText(`${vendor.name} · ${prj.code} · raised`);
  await expect(p.locator('.figbox .fig')).toHaveText('₹1,36,880.00');
  await expect(kv(p, 'Before GST')).toHaveText('₹1,16,000.00');
  await expect(kv(p, 'GST')).toHaveText('₹20,880.00');
  await expect(kv(p, 'Project')).toHaveText(`${prj.code} · ${prj.name}`);
  // J-15-RATE: this order's lines carry no trade code, so none is priced against an agreed rate: the drawer says so, not "No line above"
  await expect(kv(p, 'Rates')).toHaveText('No line priced against an agreed rate');
  await expect(p.getByText('Approval steps', { exact: true })).toBeVisible();
  await expect(p.locator('ol.steps li')).toHaveCount(1);
  await expect(p.getByRole('link', { name: 'Open the full order' })).toHaveAttribute('href', `/purchase-orders/${po.id}`);
  expect((await asApi(userOf(t, 'proc')).get(`${PO}/${po.id}/approval-steps`)).status).toBe(200);
});

test('T-PO-015 · Pane back and close drop `order` and keep the filters', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  const draft = await raise(proc, { vendorId: vendor.id, lines: [L2] });
  await pendingOrder(t, { vendorId: vendor.id, lines: [L3] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?q=${encodeURIComponent(vendor.name)}`);
  await chooseFilter(page, 'Status', 'draft');
  await expect(page).toHaveURL((u) => u.searchParams.get('state') === 'draft');
  await (await cellOf(page, draft.number, 'Total')).click();
  await expect(page).toHaveURL((u) => u.searchParams.get('order') === draft.id);
  await pane(page).getByRole('link', { name: 'Close the record' }).click();
  await expect(page).toHaveURL((u) => u.searchParams.get('state') === 'draft' && u.searchParams.get('order') === null);
  await expect(chip(page, 'Status')).toHaveText('StatusDraft');
  // "Back to the list" is the pane's phone-width exit (the pane takes the screen below 760 px)
  await page.setViewportSize({ width: 700, height: 900 });
  await (await cellOf(page, draft.number, 'Total')).click();
  await expect(page).toHaveURL((u) => u.searchParams.get('order') === draft.id);
  await pane(page).getByRole('link', { name: 'Back to the list' }).click();
  await expect(page).toHaveURL((u) => u.searchParams.get('state') === 'draft' && u.searchParams.get('order') === null);
  await expect(chip(page, 'Status')).toHaveText('StatusDraft');
});

test('T-PO-016 · The pane names approvers as uuid fragments', { tag: ['@bug'] }, async ({ asUser, testId }, testInfo) => {
  // Plan deviation: a two-stage chain, so the approval the pane names is a later stage's. Under CF-RG-14 the first
  // approval of a chain is stored with an empty stage name and its step cannot find its approver; the second stage's
  // approval is found either way, so this row reproduces CF-PO-21 before and after that fix.
  // the first stage names the director: deciding needs `approve_po` as well as the stage's role (CF-RG-101's Expected,
  // RPT-B-1's grant), and of the default roles only the director and finance hold it
  const t = await freshTenant(testInfo, ['admin', 'proc', 'finance', 'director']);
  await setChain(t, [
    { name: 'Commercial check', approverRole: 'director' },
    { name: 'Pending Approval', approverRole: 'finance' },
  ]);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2] });
  await approve(asApi(userOf(t, 'director')), po.id);
  await approve(asApi(userOf(t, 'finance')), po.id);
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?q=${po.number}&state=approved`);
  await (await cellOf(page, po.number, 'Total')).click();
  const steps = pane(page).locator('ol.steps');
  await expect(steps).toBeVisible();
  await expectNotThrottled(page);
  await bug('CF-PO-21', {
    symptom: async () => {
      await expect(steps).toContainText(/Approver [0-9a-f]{8}\b/);
    },
    fixed: async () => {
      await expect(steps).toContainText(`finance ${t.slug}`);
      await expect(steps).not.toContainText(/Approver [0-9a-f]{8}\b/);
    },
  });
});

test('T-PO-017 · Pane for a missing or other-tenant order shows a refusal; the list survives', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  await raise(proc, { vendorId: vendor.id, lines: [L2] });
  await raise(proc, { vendorId: vendor.id, lines: [L3] });
  const missing = randomUUID();
  const gone = await proc.get(`${PO}/${missing}`);
  expect(gone.status).toBe(404);
  expect(gone.body).toMatchObject({ code: 'NOT_FOUND', message: 'No such purchase order.' });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?order=${missing}`);
  await expect(pane(page).locator('h2.pane-t')).toHaveText('This order');
  await expect(pane(page).locator('.notice.bad')).toContainText('Not here');
  await expect(pane(page).locator('.notice.bad')).toContainText('No such purchase order.');
  await expect(listTable(page).locator('tbody tr').first()).toBeVisible();
});
