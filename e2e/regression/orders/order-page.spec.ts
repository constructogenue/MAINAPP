import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { expectStatus } from '../support/api';
import { db, sqlFixture } from '../support/db';
import { formHydrated } from '../support/hydration';
import { bug } from '../support/known-bugs';
import {
  F_L23,
  F_L24,
  L2,
  L3,
  L4,
  PO,
  PROVISION,
  approve,
  cellOf,
  createdDays,
  crumbs,
  emptyState,
  expectNotThrottled,
  h1,
  historyOf,
  listRow,
  makeBoq,
  makeProject,
  makeVendor,
  open,
  orderIn,
  ownTenantOnce,
  pendingOrder,
  poLinesDb,
  poRow,
  principalId,
  raise,
  raiseFromBoq,
  section,
  statePill,
  sub,
  userOf,
  vendorOption,
  asApi,
} from './_helpers';

/**
 * T-PO order page (`purchase-orders/[id]/page.tsx`): what it draws in each
 * state, not-found, the BOQ provenance, the controls it lacks, and the frame
 * around it. The pooled `orders` tenant is not used: this file has its own.
 */

test.describe.configure({ mode: 'default' });

const tenantOf = ownTenantOnce('order-page', ['admin', 'proc', 'finance', 'manager']);
const otherOf = ownTenantOnce('order-page-other', ['admin', 'proc']);

test.beforeAll(async () => {
  test.setTimeout(PROVISION);
  await tenantOf();
  await otherOf();
});

const hero = (page: Page): Locator => page.locator('main section.hero[aria-label="Total, GST included"]');
const stepper = (page: Page): Locator => section(page, 'Approval').locator('ol.stepper');
const linesRows = (page: Page): Locator => section(page, 'Lines').locator('tbody tr');
const activity = (page: Page): Locator => section(page, 'Activity');

test('T-PO-004 · Order page, draft: hero, lines, steps, empty activity, rename, no decision', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, projectId: prj.id, lines: [L2, L3] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders/${po.id}`);
  await expect(h1(page)).toHaveText(po.number);
  await expect(statePill(page)).toHaveText('Draft');
  // the page prints the stored day as UTC (CF-NEW-05); the expected day is built in India's calendar, and the UTC day is
  // pinned as the symptom only when the two differ (between 18:30 and 24:00 UTC)
  const days = await createdDays(t, po.id);
  if (days.utc === days.ist) {
    await expect(sub(page)).toHaveText(`${vendor.name} · ${prj.code} · raised ${days.ist}`);
  } else {
    await bug('CF-NEW-05', {
      symptom: async () => {
        await expect(sub(page)).toHaveText(`${vendor.name} · ${prj.code} · raised ${days.utc}`);
      },
      fixed: async () => {
        await expect(sub(page)).toHaveText(new RegExp(`raised (${days.ist}|${days.ist.slice(8)} [A-Z][a-z]{2})`));
      },
    });
  }
  await expect(hero(page).locator('.eyebrow')).toHaveText('Total, GST included');
  await expect(hero(page).locator('.v')).toHaveText('₹1,36,880.00');
  await expect(hero(page).locator('p.p')).toContainText('₹1,16,000.00 before GST, and GST of ₹20,880.00 at the provisional 18% typed on every line');
  await expect(linesRows(page)).toHaveCount(2);
  const first = linesRows(page).nth(0).locator('td');
  await expect(first.nth(2)).toHaveText('2');
  await expect(first.nth(3)).toHaveText('₹1,000.00');
  await expect(first.nth(5)).toHaveText('₹2,000.00');
  await expect(first.nth(6)).toHaveText('No agreed rate');
  const second = linesRows(page).nth(1).locator('td');
  await expect(second.nth(2)).toHaveText('40');
  await expect(second.nth(3)).toHaveText('₹2,850.00');
  await expect(second.nth(5)).toHaveText('₹1,14,000.00');
  await expect(section(page, 'Lines').locator('tfoot')).toContainText('Before GST, calculated for you₹1,16,000.00');
  await expect(section(page, 'Approval').locator('h2.ct')).toContainText('1 step');
  await expect(stepper(page).locator('li')).toHaveCount(1);
  await expect(stepper(page)).toContainText('Pending Approval');
  await expect(activity(page)).toContainText('No decision has been recorded');
  await expect(section(page, 'Number').getByRole('button', { name: 'Rename' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Decline', exact: true })).toHaveCount(0);
  const lines = await poLinesDb(t, po.id);
  expect(lines.map((l) => l['unit_rate'])).toEqual(['100000', '285000']);
  const api1 = expectStatus(await asApi(userOf(t, 'proc')).get<{ items: Array<{ amount: string }> }>(`${PO}/${po.id}/lines`), 200, 'lines');
  expect(api1.items.map((l) => l.amount)).toEqual(['200000', '11400000']);
  expect((await poRow(t, po.id)).gross).toBe(F_L23.gross);
  await expectNotThrottled(page);
});

test('T-PO-005 · Order page, pending, as finance: the decision pane and who it waits on', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  const queue = expectStatus(
    await asApi(userOf(t, 'finance')).get<{ items: Array<{ id: string; approverRole: string; stageName: string }> }>('/api/v1/today/blocked-approvals'),
    200,
    'queue',
  );
  // CF-RG-101: every role the tenant's purchase-order chain names must hold what deciding needs, the `purchase_orders`
  // module and `approve_po`, or the day a route checks them (RPT-B-1, N-01) nobody on the chain can decide. Read as the
  // server holds them: the active chain's stages, and each role's grants from the roles route, where a retired role
  // grants nothing (`loadEntitlements`, services/identity/src/application/authz.ts:63-70).
  const approverRoles = (
    await db.many(
      `SELECT DISTINCT s.approver_role FROM workflow.approval_stages s
         JOIN workflow.approval_chains c ON c.tenant_id = s.tenant_id AND c.id = s.chain_id
        WHERE c.tenant_id = $1 AND c.entity_type = 'purchase_order' AND c.is_active ORDER BY 1`,
      [t.id],
    )
  ).map((r) => String(r['approver_role']));
  expect(approverRoles.length, 'the default purchase-order chain names a role').toBeGreaterThan(0);
  expect(queue.items.find((i) => i.id === po.id)?.approverRole).toBe(approverRoles[0]);
  const roles = expectStatus(
    await asApi(userOf(t, 'admin')).get<{ items: Array<{ key: string; modules: string[]; actions: string[]; retired: boolean }> }>(
      '/api/v1/identity/roles',
    ),
    200,
    'roles',
  ).items;
  const lacking = approverRoles.filter((key) => {
    const role = roles.find((r) => r.key === key && !r.retired);
    return !role || !role.modules.includes('purchase_orders') || !role.actions.includes('approve_po');
  });
  await bug('CF-RG-101', {
    symptom: async () => {
      expect(approverRoles).toEqual(['finance']);
      expect(lacking).toEqual(['finance']);
    },
    // The decided shape (standing decision, PO-13b): the chain still names finance, and finance holds both grants.
    fixed: async () => {
      expect(approverRoles).toEqual(['finance']);
      expect(lacking).toEqual([]);
    },
  });
  const page = await asUser(userOf(t, 'finance'));
  await open(page, `/purchase-orders/${po.id}`);
  await expect(statePill(page)).toHaveText('Waiting for approval');
  await expect(hero(page).locator('.foot .who')).toContainText('Pending Approval');
  await expect(hero(page).locator('.foot .who')).toContainText('waiting for finance · 0 days');
  await expect(hero(page).getByLabel('A note (needed to decline)')).toBeVisible();
  await expect(hero(page).getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  await expect(hero(page).getByRole('button', { name: 'Decline', exact: true })).toBeVisible();
});

test('T-PO-006 · Order page, pending, as its raiser: no buttons, the reason instead', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2] });
  const proc = asApi(userOf(t, 'proc'));
  const me = expectStatus(await proc.get<{ principalId: string }>(`${PO}/whoami`), 200, 'whoami').principalId;
  const queue = expectStatus(await proc.get<{ items: Array<{ id: string; requesterId: string }> }>('/api/v1/today/blocked-approvals'), 200, 'queue');
  expect(queue.items.find((i) => i.id === po.id)?.requesterId).toBe(me);
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders/${po.id}`);
  const notice = hero(page).locator('.notice');
  await expect(notice).toContainText('Not possible right now');
  await expect(notice).toContainText('You raised this order, so someone else needs to approve it.');
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Decline', exact: true })).toHaveCount(0);
});

test('T-PO-007 · Order page, approved: approver named, the step done, activity line', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await pendingOrder(t, { vendorId: vendor.id, lines: [L2, L3] });
  await approve(asApi(userOf(t, 'finance')), po.id);
  const finance = userOf(t, 'finance');
  const name = `finance ${t.slug}`;
  const history = await historyOf(t, po.id);
  expect(history).toHaveLength(1);
  expect(history[0]).toMatchObject({ decision: 'approved', approverId: await principalId(t, finance) });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders/${po.id}`);
  await expect(statePill(page)).toHaveText('Approved');
  await expect(activity(page).locator('ul.list li')).toHaveCount(1);
  await expect(activity(page).locator('ul.list li .muted')).toHaveText(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  const done = stepper(page).locator('li.done');
  await expect(done).toHaveCount(1);
  await expectNotThrottled(page);
  // the first approval is recorded with an empty stage name (an order's `approval_stage` is empty until the
  // first decision, and `recordApproval` writes the stage it was given), so the step cannot find its approver
  // and the activity line names no stage
  await bug('CF-RG-14', {
    symptom: async () => {
      expect(history[0]?.stageName).toBe('');
      await expect(done).toContainText('Approved');
      await expect(done).not.toContainText(name);
      await expect(activity(page).locator('ul.list li > div').first()).not.toContainText('Pending Approval');
    },
    fixed: async () => {
      expect(history[0]?.stageName).toBe('Pending Approval');
      await expect(done).toContainText(name);
      await expect(done).not.toContainText(/Approver [0-9a-f]{8}/);
      await expect(activity(page).locator('ul.list li > div').first()).toContainText(`${name} approved it at Pending Approval`);
    },
  });
});

test('T-PO-008 · A declined order reads "Cancelled"', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await orderIn(t, 'cancelled', { vendorId: vendor.id, lines: [L2, L3] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders/${po.id}`);
  const pagePill = await statePill(page).textContent();
  await expect(activity(page)).toContainText(`finance ${t.slug} declined it at Pending Approval`);
  await expect(activity(page)).toContainText('Re-quote at contract rate');
  await open(page, `/purchase-orders?q=${po.number}`);
  const listPill = await (await cellOf(page, po.number, 'Status')).textContent();
  await page.locator('main details.fwrap').filter({ has: page.locator('summary', { hasText: /^Status:/ }) }).locator('summary').click();
  const filterLabels = await page.locator('main #f-state option').allTextContents();
  const row = await poRow(t, po.id);
  expect(row.state).toBe('cancelled');
  expect((await historyOf(t, po.id)).map((h) => h.decision)).toEqual(['rejected']);
  await expectNotThrottled(page);
  await bug('CF-PO-08', {
    symptom: async () => {
      expect(pagePill?.trim()).toBe('Cancelled');
      expect(listPill?.trim()).toBe('Cancelled');
      expect(filterLabels).toEqual(['All', 'Draft', 'Waiting for approval', 'Approved', 'Cancelled']);
    },
    fixed: async () => {
      expect(pagePill?.trim()).toBe('Declined');
      expect(listPill?.trim()).toBe('Declined');
      expect(filterLabels).toContain('Declined');
    },
  });
});

test('T-PO-009 · Unknown, malformed and other-tenant order ids answer not-found', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const other = await otherOf();
  const ov = await makeVendor(other, testId, 'Bhavani Hardware');
  const theirs = await raise(asApi(userOf(other, 'proc')), { vendorId: ov.id, lines: [L2] });
  const proc = asApi(userOf(t, 'proc'));
  const page = await asUser(userOf(t, 'proc'));
  for (const id of [randomUUID(), 'abc', theirs.id]) {
    const res = await proc.get(`${PO}/${id}`);
    expect(res.status, id).toBe(404);
    expect(res.body, id).toMatchObject({ code: 'NOT_FOUND', message: 'No such purchase order.' });
    expect(res.text, id).not.toContain(theirs.number);
    expect(res.text, id).not.toContain(ov.name);
    await open(page, `/purchase-orders/${id}`);
    await expect(emptyState(page).locator('b.es-h'), id).toHaveText('This order could not be found');
    await expect(emptyState(page).getByRole('link', { name: 'Back to Orders' }), id).toHaveAttribute('href', '/purchase-orders');
    await expect(page.getByText(theirs.number)).toHaveCount(0);
  }
});

test('T-PO-010 · An order raised from the BOQ names its BOQ lines and units', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const boq = await makeBoq(t, prj.id);
  const vendor = await makeVendor(t, testId, 'Himanil Air Systems Private Limited');
  const po = await raiseFromBoq(asApi(userOf(t, 'proc')), { projectId: prj.id, vendorId: vendor.id, boqItemIds: [boq.a1.id, boq.a2.id] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders/${po.id}`);
  await expect(page.locator('main .notice.info')).toContainText(
    `Raised from the ${prj.code} BOQ — lines A 1 and A 2. Quantities and cost rates were copied at that moment; later BOQ edits don’t change this order.`,
  );
  await expect(linesRows(page).nth(0).locator('td').nth(2)).toHaveText('15 m');
  await expect(linesRows(page).nth(1).locator('td').nth(2)).toHaveText('2 nos');
  await expect(linesRows(page).nth(0).locator('td').nth(1).locator('.sub')).toHaveText('BOQ A 1');
  const lines = await poLinesDb(t, po.id);
  expect(lines.map((l) => l['boq_item_id'])).toEqual([boq.a1.id, boq.a2.id]);
  expect((await poRow(t, po.id)).projectId).toBe(prj.id);
});

test('T-PO-011 · The order page offers no edit, cancel, acceptance or dead "Record my approval"', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const draft = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2, L3] });
  const approved = await orderIn(t, 'approved', { vendorId: vendor.id, lines: [L2] });
  // sending a draft and any order's PDF are there since CF-PO-01 and CF-PO-04; a send to the vendor is not
  const forbidden = /send(?! for approval)|edit lines|cancel|accept|record my approval/i;
  // "Edit lines" is a working control on a draft for procurement (CF-PO-03); it stays forbidden on any order that is not a draft or for a role that cannot edit it
  const forbiddenOnDraft = /send(?! for approval)|cancel|accept|record my approval/i;
  for (const [role, id, number] of [['proc', draft.id, draft.number], ['finance', approved.id, approved.number]] as const) {
    const page = await asUser(userOf(t, role));
    await open(page, `/purchase-orders/${id}`);
    await expect(h1(page), role).toHaveText(number);
    const names = [
      ...(await page.locator('main').getByRole('button').allTextContents()),
      ...(await page.locator('main').getByRole('link').allTextContents()),
    ].map((n) => n.trim());
    expect(names.filter((n) => (role === 'proc' ? forbiddenOnDraft : forbidden).test(n)), `${role}: controls named like a missing feature`).toEqual([]);
    expect(names.includes('Edit lines'), `${role}: Edit lines`).toBe(role === 'proc');
    // the send only where it does something, on a draft; the PDF on either, as CF-PO-04 and the design have it
    expect(names.includes('Send for approval'), `${role}: Send for approval`).toBe(role === 'proc');
    expect(names.includes('Download the PDF'), `${role}: the PDF`).toBe(true);
  }
});

async function menuOf(page: Page): Promise<string[]> {
  const nav = page.locator('nav.side-nav[aria-label="Main"]');
  await expect(nav).toBeVisible();
  return nav.evaluate((el) => {
    const out: string[] = [];
    for (const child of Array.from(el.children)) {
      if (child.classList.contains('nav-sep') || child.classList.contains('nav-proj')) continue;
      if (child.classList.contains('nav-back')) {
        out.push(`◂ ${(child.querySelector('.nav-t')?.textContent ?? '').trim()}`);
        continue;
      }
      if (child.classList.contains('nav-sec')) {
        const head = (child.querySelector('.nav-h .nav-t')?.textContent ?? '').trim();
        const pages = Array.from(child.querySelectorAll('.nav-pages > li')).map((li) => (li.querySelector('a:not(.nav-plus) .nav-t')?.textContent ?? '').trim());
        out.push(`${head} (${pages.join(', ')})`);
        continue;
      }
      const t = child.querySelector('a:not(.nav-plus) .nav-t');
      if (t !== null) out.push((t.textContent ?? '').trim());
    }
    return out;
  });
}

test('T-PO-109 · Opening an order from Project › Orders drops the project', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, projectId: prj.id, lines: [L2] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/projects/${prj.id}/orders`);
  await Promise.all([page.waitForURL(/\/purchase-orders\/|\/projects\/[^/]+\/.*orders\//), listRow(page, po.number).getByRole('link', { name: po.number, exact: true }).click()]);
  await expect(h1(page)).toHaveText(po.number);
  await expectNotThrottled(page);
  const menu = await menuOf(page);
  await bug('N-11', {
    symptom: async () => {
      expect(new URL(page.url()).pathname).toBe(`/purchase-orders/${po.id}`);
      expect(menu.some((m) => m.startsWith('Buying ('))).toBe(true);
      // Plan deviation: the plan reads "Working across all projects"; the bar's scope button reads "All projects".
      await expect(page.locator('header.topbar button.scope-btn')).toContainText('All projects');
      await expect(crumbs(page)).toHaveText(['Buying', 'Orders']);
    },
    fixed: async () => {
      await expect(page.locator('header.topbar button.scope-btn')).toContainText(prj.code);
      await expect(crumbs(page).first()).toHaveText(prj.code);
      expect(menu.some((m) => m.startsWith('◂'))).toBe(true);
    },
  });
});

test('T-PO-110 · Orders and Stock sit under "Build", with no Procurement head', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/projects/${prj.id}`);
  const projectMenu = await menuOf(page);
  await open(page, '/');
  const firmMenu = await menuOf(page);
  await expectNotThrottled(page);
  await bug('CF-TST-05', {
    symptom: async () => {
      // Plan deviation (exact list): proc holds no `operations`, so Site is never drawn for proc (as T-SHELL-038).
      expect(projectMenu).toContain('Build (BOQ, Takeoff, Orders, Recce, Stock)');
      expect(firmMenu).toContain('Buying (Orders, Vendors, Agreed rates, Stock)');
      expect(firmMenu.some((m) => m.startsWith('Procurement'))).toBe(false);
    },
    fixed: async () => {
      expect(firmMenu).toContain('Procurement (Orders, Stock, Vendors, Agreed rates)');
      // the project menu holds the same head, with the procurement plan in it
      const projectHead = projectMenu.find((m) => m.startsWith('Procurement ('));
      expect(projectHead).toBeDefined();
      for (const entry of ['Orders', 'Plan', 'Stock']) expect(projectHead).toContain(entry);
      expect(projectMenu.some((m) => /^Build \(.*Orders/.test(m))).toBe(false);
    },
  });
});

test('T-PO-111 · The list and the order page disagree on the raised date', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const po = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2, L3] });
  // 18:42 UTC on the 27th is 00:12 IST on the 28th
  await sqlFixture('no route sets an order\'s created_at; planted to put the raise across IST midnight (T-PO-111)', t.id, `UPDATE procurement.purchase_orders SET created_at = $2::timestamptz WHERE tenant_id = $1 AND id = $3`, [
    '2026-09-27T18:42:00Z',
    po.id,
  ]);
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders?q=${po.number}`);
  const listed = ((await (await cellOf(page, po.number, 'Raised')).textContent()) ?? '').trim();
  await open(page, `/purchase-orders/${po.id}`);
  // the header is read once the page has loaded (its title is the order number), not while it says "Loading…"
  await expect(h1(page)).toHaveText(po.number);
  await expect(sub(page)).toContainText(vendor.name);
  const header = ((await sub(page).textContent()) ?? '').trim();
  await expectNotThrottled(page);
  await bug('CF-NEW-05', {
    symptom: async () => {
      expect(listed).toMatch(/^28 Sep( 2026)?$/);
      expect(header).toBe(`${vendor.name} · raised 2026-09-27`);
    },
    fixed: async () => {
      // the plan names the fixed form only as "28 Sep (IST)" on both; the page's spelling is open
      expect(listed).toMatch(/^28 Sep( 2026)?$/);
      expect(header).toMatch(/28 Sep|2026-09-28/);
      expect(header).not.toContain('2026-09-27');
    },
  });
});

test('T-PO-122 · At 375 px, the orders list, pane and order page stay usable', async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  const mk = async (lines: typeof L2[]): Promise<{ id: string; number: string }> => raise(proc, { vendorId: vendor.id, projectId: prj.id, lines });
  const orders = [await mk([L2]), await mk([L3]), await mk([L2, L3])];
  const page = await asUser(userOf(t, 'proc'));
  await page.setViewportSize({ width: 375, height: 812 });
  const overflow = (): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  await open(page, `/projects/${prj.id}/orders`);
  const rows = page.locator('main table[aria-label="Orders"] tbody tr');
  await expect(rows).toHaveCount(3);
  for (const o of orders) {
    // Plan deviation: the plan reads "the detail line". At phone width the row is stacked: the identity on one
    // line, then its status and total (`.sub.alt` is hidden there, `design-system/styles.css:4442`).
    await expect(await cellOf(page, o.number, 'Status')).toBeVisible();
    await expect(await cellOf(page, o.number, 'Total')).toBeVisible();
    await expect(listRow(page, o.number).getByRole('link', { name: o.number, exact: true })).toBeVisible();
  }
  expect(await overflow()).toBe(0);
  const target = orders[2];
  if (target === undefined) throw new Error('no order');
  await (await cellOf(page, target.number, 'Total')).click();
  await expect(page).toHaveURL((u) => u.searchParams.get('order') === target.id);
  const pane = page.locator('main aside.pane');
  await expect(pane).toBeVisible();
  const box = await pane.boundingBox();
  expect(box).not.toBeNull();
  expect(box?.x).toBeGreaterThanOrEqual(0);
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(375);
  await pane.getByRole('link', { name: 'Open the full order' }).click();
  await expect(h1(page)).toHaveText(target.number);
  const value = hero(page).locator('.v');
  await expect(value).toHaveText('₹1,36,880.00');
  const clipped = await value.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
  expect(clipped, 'the hero total is whole').toBe(false);
  expect(await overflow(), 'the page itself does not scroll sideways').toBe(0);
  const wrap = section(page, 'Lines').locator('.tbl-wrap');
  const scrolls = await wrap.evaluate((el) => ({ own: el.scrollWidth, shown: el.clientWidth, overflowX: getComputedStyle(el).overflowX }));
  expect(['auto', 'scroll']).toContain(scrolls.overflowX);
  // the lines table is wider than its box, so it scrolls inside the box and not the page
  expect(scrolls.own).toBeGreaterThan(scrolls.shown);
});

/** The drawer "Edit lines" opens on a draft, from the order's page (CF-PO-03). */
const editDrawer = (page: Page): Locator => page.getByRole('dialog', { name: /edit lines/i });

test('T-PO-092 · No way to correct a draft\'s lines, vendor or rates from the app', { tag: ['@bug'] }, async ({ asUser, testId }) => {
  const t = await tenantOf();
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators', { key: 'a' });
  const other = await makeVendor(t, testId, 'Himanil Air Systems Private Limited', { key: 'b' });
  // line 1 starts at a rate other than L2's, and L3 is there: the edit ends at exactly L2 and L4, whose figures are known (F_L24)
  const po = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [{ ...L2, unitRate: '90000' }, L3] });
  const page = await asUser(userOf(t, 'proc'));
  await open(page, `/purchase-orders/${po.id}`);
  await expectNotThrottled(page);
  await bug('CF-PO-03', {
    symptom: async () => {
      const buttons = (await page.locator('main').getByRole('button').allTextContents()).map((b) => b.trim());
      expect(buttons.filter((b) => b !== '')).toEqual(['Download the PDF', 'Send for approval', 'Rename']);
    },
    fixed: async () => {
      await page.getByRole('button', { name: 'Edit lines' }).click();
      const drawer = editDrawer(page);
      await expect(drawer).toBeVisible();
      await formHydrated(drawer.locator('form'));
      await drawer.locator('select[name="vendorId"]').selectOption({ label: vendorOption(other) });
      // the rate on line 1 back to L2's (₹1,000.00); line 2 removed by clearing its description; a line added: L4
      await drawer.getByLabel('Line 1 unit rate', { exact: true }).fill('1000.00');
      await drawer.getByLabel('Line 2 description', { exact: true }).fill('');
      await drawer.getByRole('button', { name: 'Add a line' }).click();
      await drawer.getByLabel('Line 3 description', { exact: true }).fill(L4.description);
      await drawer.getByLabel('Line 3 HSN or SAC', { exact: true }).fill(L4.hsnSac);
      await drawer.getByLabel('Line 3 quantity', { exact: true }).fill('12.375');
      await drawer.getByLabel('Line 3 unit rate', { exact: true }).fill('450.50');
      const answered = page.waitForResponse((r) => r.request().method() === 'POST');
      await drawer.getByRole('button', { name: 'Save the lines', exact: true }).click();
      await answered;
      await expectNotThrottled(page);
      await expect(drawer).toHaveCount(0);
      // the write landed: the order, its lines and the server's totals
      expect(await poRow(t, po.id)).toMatchObject({ ...F_L24, vendorId: other.id, version: 2, state: 'draft' });
      expect((await poLinesDb(t, po.id)).map((l) => [l['description'], l['quantity_micros'], l['unit_rate']])).toEqual([
        [L2.description, '2000000', L2.unitRate],
        [L4.description, '12375000', L4.unitRate],
      ]);
      // the screen shows it straight away and after a reload
      for (const pass of ['straight away', 'after a reload']) {
        if (pass === 'after a reload') await page.reload();
        await expect(hero(page).locator('.v'), pass).toHaveText('₹8,938.43');
        await expect(hero(page).locator('p.p'), pass).toContainText('₹7,574.94 before GST, and GST of ₹1,363.49');
        await expect(linesRows(page), pass).toHaveCount(2);
        await expect(linesRows(page).nth(0), pass).toContainText(L2.description);
        await expect(linesRows(page).nth(1), pass).toContainText(L4.description);
      }

      // a save from a page the order has moved on from is refused in words, and nothing is overwritten
      const moved = await raise(asApi(userOf(t, 'proc')), { vendorId: vendor.id, lines: [L2, L3] });
      const stale = await asUser(userOf(t, 'proc'));
      await open(stale, `/purchase-orders/${moved.id}`);
      await stale.getByRole('button', { name: 'Edit lines' }).click();
      const staleDrawer = editDrawer(stale);
      await expect(staleDrawer).toBeVisible();
      await formHydrated(staleDrawer.locator('form'));
      // the order moves on under the open drawer: its lines become L2 and L4 (version 2)
      expectStatus(await asApi(userOf(t, 'proc')).patch(`${PO}/${moved.id}`, { number: moved.number, vendorId: vendor.id, lines: [L2, L4], expectedVersion: 1 }), 200, 'move the order on');
      await staleDrawer.getByLabel('Line 1 unit rate', { exact: true }).fill('2000.00');
      const staleAnswered = stale.waitForResponse((r) => r.request().method() === 'POST');
      await staleDrawer.getByRole('button', { name: 'Save the lines', exact: true }).click();
      await staleAnswered;
      await expectNotThrottled(stale);
      await expect(staleDrawer.getByRole('alert')).toContainText('this purchase order was modified by someone else (expected version 1, found 2)');
      expect(await poRow(t, moved.id)).toMatchObject({ ...F_L24, version: 2, state: 'draft' });
      expect((await poLinesDb(t, moved.id)).map((l) => [l['description'], l['unit_rate']])).toEqual([
        [L2.description, L2.unitRate],
        [L4.description, L4.unitRate],
      ]);
    },
  });
});

test("T-PO-123 · A project's order page refuses another project's order, and an order on no project", async ({ asUser, testId }) => {
  const t = await tenantOf();
  const prj = await makeProject(t, testId);
  const prj2 = await makeProject(t, `${testId}-2`);
  const vendor = await makeVendor(t, testId, 'Sahyadri Fabricators');
  const proc = asApi(userOf(t, 'proc'));
  const own = await raise(proc, { vendorId: vendor.id, projectId: prj.id, lines: [L2] });
  const elsewhere = await raise(proc, { vendorId: vendor.id, projectId: prj2.id, lines: [L2] });
  const firmWide = await raise(proc, { vendorId: vendor.id, lines: [L2] });
  const page = await asUser(userOf(t, 'proc'));
  // another project's order, and an order on none, are not this project's to show (order-view.tsx): not found, and the way
  // back is this project's Orders
  for (const [what, po] of [["another project's order", elsewhere], ['an order on no project', firmWide]] as const) {
    await open(page, `/projects/${prj.id}/orders/${po.id}`);
    // `NotFoundState`'s title, drawn as the empty state's words, not a heading
    await expect(page.getByText('This order could not be found', { exact: true }), what).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back to Orders' }), what).toHaveAttribute('href', `/projects/${prj.id}/orders`);
    await expect(page.getByText(po.number, { exact: true }), `${what}: its number is not shown`).toHaveCount(0);
  }
  // the project's own order opens inside it
  await open(page, `/projects/${prj.id}/orders/${own.id}`);
  await expect(h1(page)).toHaveText(own.number);
  await expect(crumbs(page).first()).toHaveText(prj.code);
});
