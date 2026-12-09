import { expect, type Locator, type Page } from '@playwright/test';
import { formatIndianRupees } from '../../../packages/money/src/format';
import { api, expectStatus, type Api } from '../support/api';
import { db, orderVersion } from '../support/db';
import { RUN } from '../support/env';
import { gstin, pan, uniqueCode, uniqueName } from '../support/ids';
import { inviteStaff, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { pageHydrated } from '../support/hydration';
import { isOpen } from '../support/known-bugs';
import { teamUp } from '../support/team';

/**
 * Module-local helpers for T-SHELL: the signed-in frame of the staff app
 * (top bar, sidebar, Today, Approvals, Notifications, Preferences, views).
 *
 * Isolation (plan Part 1 §3, review rule 5):
 * - The pooled tenant is shared by every spec in this directory, run in
 *   parallel and reused across runs. Nothing here submits an order for
 *   approval, hands a project over, or writes a person's preferences in the
 *   pool: those change tenant-wide figures (the queue, the hero, the switcher's
 *   Finished count) or a login other tests are using.
 * - The pool holds ONE project, with a fixed code (`poolProject`), so the
 *   layout's `listProjects?limit=200` window never fills up across runs.
 * - Every test whose figure counts the whole tenant runs in a tenant of its
 *   own (`ownTenantOnce`), in a file configured `mode: 'default'` so its tests
 *   share one worker and one provisioning.
 */

/** Next's own page for an uncaught server error. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

/** The page-level "API unreachable" state (`UnreachableState`). */
export const UNREACHABLE = 'We can’t reach Construct-O-Genie right now';

/** Provisioning a tenant waits out the platform's ten a minute, shared with every other module. */
export const PROVISION = 300_000;

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

export async function principalId(tenant: Tenant, email: string): Promise<string> {
  return String(await db.value(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]));
}

export function localPart(email: string): string {
  return email.split('@')[0] ?? email;
}

/**
 * A tenant of this spec's own, provisioned once per worker, then seeded once.
 * The worker index keeps the slug unique if a worker restarts after a failure.
 */
export function ownTenantOnce<T>(label: string, roles: readonly Role[], seed: (tenant: Tenant) => Promise<T>): () => Promise<{ tenant: Tenant; data: T }> {
  let made: Promise<{ tenant: Tenant; data: T }> | null = null;
  return () => {
    made ??= (async () => {
      const tenant = await provisionTenant(`shell ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
      return { tenant, data: await seed(tenant) };
    })();
    return made;
  };
}

/**
 * A second staff login with one role, invited and redeemed through the same
 * routes a customer uses. Used where the plan names a second person of a role
 * (the proc who raised an order, a finance login whose inbox starts empty).
 */
export async function extraUser(tenant: Tenant, role: Role, tag: string): Promise<string> {
  const email = `${role}.${tag.toLowerCase().replace(/[^a-z0-9]+/g, '.')}.${tenant.slug}@regress.example`;
  const existing = await db.maybe(`SELECT id FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]);
  if (existing !== undefined) return email;
  return inviteStaff(api(userOf(tenant, 'admin')), email, role === 'zero' ? [] : [role], `${role} ${tag}`);
}

// ------------------------------------------------------------ builders --

export interface ProjectRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly clientName: string;
}

export async function makeProject(
  admin: Api,
  p: { code: string; name: string; clientName: string; originalValue?: string | null },
): Promise<ProjectRef> {
  const made = expectStatus(await admin.post<{ id: string }>('/api/v1/projects', p), 201, `create project ${p.code}`);
  // ADR-0018: the scoped logins work on it as members
  await teamUp(made.id);
  return { id: made.id, code: p.code, name: p.name, clientName: p.clientName };
}

/** Move a project through its states, one legal step at a time. */
export async function moveProject(admin: Api, projectId: string, states: readonly string[]): Promise<void> {
  for (const state of states) {
    expectStatus(await admin.post(`/api/v1/projects/${projectId}/state`, { state }), 200, `move ${projectId} to ${state}`);
  }
}

/**
 * The pool's one project, created on first use and kept across runs under a
 * fixed code: the layout reads `listProjects?limit=200`, so a project per test
 * per run would eventually push projects out of the frame's window.
 */
export async function poolProject(tenant: Tenant): Promise<ProjectRef> {
  const code = 'SHL-HSR-01';
  const name = 'HSR Layout office fit-out';
  const clientName = 'Brigade Enterprises Limited';
  const find = async () => db.maybe(`SELECT id FROM projects.projects WHERE tenant_id = $1 AND code = $2`, [tenant.id, code]);
  let row = await find();
  if (row === undefined) {
    const res = await api(userOf(tenant, 'admin')).post<{ id: string }>('/api/v1/projects', { code, name, clientName });
    // two workers may race to create it; the loser reads the winner's
    if (res.status !== 201 && res.status !== 409) throw new Error(`pool project: ${String(res.status)} ${res.text.slice(0, 200)}`);
    row = await find();
  }
  if (row === undefined) throw new Error('pool project was not created');
  const id = String(row['id']);
  // ADR-0018: the scoped logins work on it as members
  await teamUp(id);
  // one priced BOQ line, so Today's "Margin at risk" has a cost budget to measure
  // (with no BOQ anywhere the tile is `absent` and draws no action)
  const lines = Number(await db.value(`SELECT count(*)::int FROM projects.boq_items WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, id]));
  if (lines === 0) {
    const res = await api(userOf(tenant, 'admin')).post(`/api/v1/projects/${id}/boq`, {
      lines: [{ section: 'Partitions', itemNo: 1, description: 'Gypsum board partition, 12.5 mm, both sides', uom: 'sqm', quantityWhole: 120, quantityMillionths: 0, rate: '185000', costRate: '142000' }],
    });
    // two workers may race to add it, as they do the project: the loser's 409 ("already has Partitions item 1") is
    // accepted only once the winner's line is there to read
    const raced = res.status === 409 && Number(await db.value(`SELECT count(*)::int FROM projects.boq_items WHERE tenant_id = $1 AND project_id = $2`, [tenant.id, id])) > 0;
    if (res.status !== 201 && res.status !== 200 && !raced) throw new Error(`pool project BOQ: ${String(res.status)} ${res.text.slice(0, 200)}`);
  }
  return { id, code, name, clientName };
}

export interface VendorRef {
  readonly id: string;
  readonly name: string;
  readonly code: string;
}

export async function makeVendor(as: Api, name: string, codeSeed: string): Promise<VendorRef> {
  const code = uniqueCode('VEN', codeSeed, 40);
  const made = expectStatus(
    await as.post<{ id: string }>('/api/v1/purchase-orders/vendors', { name, code, gstin: gstin(`${codeSeed}:${RUN}`), pan: pan(`${codeSeed}:${RUN}`) }),
    201,
    `create vendor ${name}`,
  );
  return { id: made.id, name, code };
}

export interface OrderRef {
  readonly id: string;
  readonly number: string;
  readonly version: number;
  readonly gross: string;
}

/** One order line: a whole quantity at a rate in paise, 18% GST unless said. */
export function line(description: string, quantity: number, unitRatePaise: string, gstBp = 1800): Record<string, unknown> {
  return { description, hsnSac: '6809', quantityWhole: quantity, quantityMillionths: 0, unitRate: unitRatePaise, gstRate: gstBp };
}

export async function raiseOrder(
  as: Api,
  o: { vendorId: string; projectId?: string; number?: string; lines?: ReadonlyArray<Record<string, unknown>> },
): Promise<OrderRef> {
  const body = {
    vendorId: o.vendorId,
    ...(o.projectId === undefined ? {} : { projectId: o.projectId }),
    ...(o.number === undefined ? {} : { number: o.number }),
    lines: o.lines ?? [line('Gypsum board partition, 12.5 mm, both sides', 10, '50000')],
  };
  return expectStatus(await as.post<OrderRef>('/api/v1/purchase-orders', body), 201, 'raise order');
}

export async function submitOrder(as: Api, order: OrderRef): Promise<number> {
  const res = expectStatus(await as.post<{ version: number }>(`/api/v1/purchase-orders/${order.id}/submit`, { expectedVersion: order.version }), 200, `submit ${order.number}`);
  return res.version;
}

/** Raise a draft order and send it for approval. */
export async function sendForApproval(
  as: Api,
  o: { vendorId: string; projectId?: string; number?: string; lines?: ReadonlyArray<Record<string, unknown>> },
): Promise<OrderRef> {
  const order = await raiseOrder(as, o);
  const version = await submitOrder(as, order);
  return { ...order, version };
}

export async function approveOrder(as: Api, id: string, remarks?: string): Promise<void> {
  expectStatus(await as.post(`/api/v1/purchase-orders/${id}/approve`, remarks === undefined ? { expectedVersion: await orderVersion(id) } : { remarks, expectedVersion: await orderVersion(id) }), 200, `approve ${id}`);
}

export async function declineOrder(as: Api, id: string, remarks: string): Promise<void> {
  expectStatus(await as.post(`/api/v1/purchase-orders/${id}/decline`, { remarks, expectedVersion: await orderVersion(id) }), 200, `decline ${id}`);
}

export async function orderState(id: string): Promise<string> {
  return String(await db.value(`SELECT state FROM procurement.purchase_orders WHERE id = $1`, [id]));
}

export async function historyRows(orderId: string): Promise<Array<{ decision: string; approverId: string; stage: string; remarks: string | null }>> {
  const rows = await db.many(
    `SELECT decision, approver_id::text AS approver_id, stage_name, remarks FROM workflow.approval_history
      WHERE entity_type = 'purchase_order' AND entity_id = $1 ORDER BY occurred_at, id`,
    [orderId],
  );
  return rows.map((r) => ({
    decision: String(r['decision']),
    approverId: String(r['approver_id']),
    stage: String(r['stage_name']),
    remarks: r['remarks'] === null ? null : String(r['remarks']),
  }));
}

/** The tenant's blocked-approvals read, as a principal. */
export interface BlockedApprovals {
  readonly count: number;
  readonly total: string;
  readonly items: ReadonlyArray<{ id: string; number: string; gross: string; stageName: string; vendorName: string | null }>;
}

/**
 * What finance's grants draw of the purchase-order entries, for the rows that pin them (CF-RG-101).
 *
 * While CF-RG-101 is open finance holds neither the `purchase_orders` module nor `approve_po` (`DEFAULT_ROLES`,
 * `packages/contracts/src/authz.ts:138-143`): no Orders, no Approvals, nothing pinned. Once it is closed this reads
 * finance's grants as the server holds them, from the roles route as the administrator, where a retired role grants
 * nothing, so both fixes the entry allows pass: finance granted both (the decision for the run), or the chain naming
 * another role and finance's grants left as they are.
 * - `orders`: the module, which draws Orders (firm and project) and the firm's Approvals (`lib/routes.ts:108,125,135`).
 * - `pinned`: the module and `approve_po`, which pin Approvals at the foot inside a project (`side-nav.tsx:181`).
 */
export async function financeOrderEntries(tenant: Tenant): Promise<{ readonly orders: boolean; readonly pinned: boolean }> {
  if (isOpen('CF-RG-101')) return { orders: false, pinned: false };
  const roles = expectStatus(
    await api(userOf(tenant, 'admin')).get<{ items: Array<{ key: string; modules: string[]; actions: string[]; retired: boolean }> }>('/api/v1/identity/roles'),
    200,
    'read the roles',
  ).items;
  const finance = roles.find((r) => r.key === 'finance' && !r.retired);
  const orders = finance?.modules.includes('purchase_orders') ?? false;
  return { orders, pinned: orders && (finance?.actions.includes('approve_po') ?? false) };
}

// ------------------------------------------------------------ the frame --

/**
 * Go to a path and wait for the frame to be interactive: the frame, not the page. A route with a `loading.tsx` (36 of
 * them) streams its header and skeleton first, so the frame can be interactive while the page has not arrived. A
 * retrying assertion waits that out; a one-shot read (`count()`, `textContent()`, `evaluate`) does not, so wait for
 * something only the loaded page draws before taking one. T-SHELL-039 read `/approvals`'s loading header once (0 crumbs).
 */
export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await pageHydrated(page);
}

/** Open a sidebar section (a no-op when it is open already). */
export async function openSection(page: Page, label: string): Promise<void> {
  const button = sectionButton(page, label);
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
}

export function mainNav(page: Page): Locator {
  return page.locator('nav.side-nav[aria-label="Main"]');
}

/**
 * The sidebar's main tree as text, one entry per node: a link is its label,
 * a section is `Label (Page, Page)`, the project head is `◂ All projects`.
 * Read from the DOM, so folded sections are read too.
 */
export async function readMenu(page: Page): Promise<string[]> {
  const nav = mainNav(page);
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

/** A section's disclosure button in the sidebar. */
export function sectionButton(page: Page, label: string): Locator {
  return mainNav(page).locator('button.nav-h').filter({ has: page.locator('.nav-t', { hasText: new RegExp(`^${label}$`) }) });
}

/** A whole section of the sidebar (its button and its pages). */
export function navSection(page: Page, label: string): Locator {
  return mainNav(page).locator('.nav-sec').filter({ has: page.locator('button.nav-h .nav-t', { hasText: new RegExp(`^${label}$`) }) });
}

/** A sidebar link by its label (exact), in the main tree. */
export function navLink(page: Page, label: string): Locator {
  return mainNav(page).locator('a:not(.nav-plus)').filter({ has: page.locator('.nav-t', { hasText: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) }) });
}

export function topBar(page: Page): Locator {
  return page.locator('header.topbar');
}

export function newButton(page: Page): Locator {
  return topBar(page).getByRole('button', { name: 'New · C' });
}

export function newMenu(page: Page): Locator {
  return topBar(page).getByRole('menu', { name: 'New' });
}

export function accountButton(page: Page): Locator {
  return topBar(page).locator('button.me');
}

export function accountMenu(page: Page): Locator {
  return topBar(page).getByRole('menu', { name: 'Account' });
}

export function switcherButton(page: Page): Locator {
  return topBar(page).locator('button.scope-btn');
}

export function switcherDialog(page: Page): Locator {
  return topBar(page).getByRole('dialog', { name: 'Choose a project' });
}

export function searchBox(page: Page): Locator {
  return topBar(page).locator('.search > input[role="combobox"]');
}

export function searchResults(page: Page): Locator {
  return topBar(page).locator('ul.search-results[role="listbox"]');
}

/** The options of the bar's search, as their labels (`<span>`), in order. */
export async function searchLabels(page: Page): Promise<string[]> {
  return searchResults(page).locator('li[role="option"] > span').allTextContents();
}

/** Type into the bar's search and wait for the listbox to answer. */
export async function typeSearch(page: Page, text: string): Promise<void> {
  const box = searchBox(page);
  await box.click();
  await box.fill(text);
  await expect(searchResults(page)).toBeVisible();
}

/** A Today card (or tile) by its title. */
export function card(page: Page, title: string): Locator {
  return page.locator('main section.card').filter({ has: page.locator('h2.ct', { hasText: new RegExp(`^${title}$`) }) });
}

/** Every card title on the page, in order. */
export async function cardTitles(page: Page): Promise<string[]> {
  return page.locator('main section.card h2.ct').allTextContents();
}

/** The Today tiles' titles. */
export async function tileTitles(page: Page): Promise<string[]> {
  return page.locator('main section.card.tile h2.ct').allTextContents();
}

export function h1(page: Page): Locator {
  return page.locator('main h1');
}

/** A stat on a StatRow by its label. */
export function stat(page: Page, label: string): Locator {
  return page.locator('.stat').filter({ has: page.locator('.l', { hasText: new RegExp(`^${label}$`) }) });
}

/** Fail, naming the crash, if the page was replaced by Next's error page. */
export async function expectNoCrash(page: Page): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), "the page was replaced by Next's error page").toBe(0);
}

/** Read a person's stored preferences (the document the frame reads). */
export async function preferencesOf(tenant: Tenant, email: string): Promise<Record<string, unknown> | null> {
  const row = await db.maybe(
    `SELECT pp.preferences FROM workflow.person_preferences pp
       JOIN identity.principals p ON p.id = pp.principal_id
      WHERE pp.tenant_id = $1 AND p.email = $2`,
    [tenant.id, email],
  );
  return row === undefined ? null : (row['preferences'] as Record<string, unknown>);
}

/** Put a person's preferences back to the defaults, through the route the app writes with. */
export async function resetPreferences(as: Api): Promise<void> {
  expectStatus(
    await as.patch('/api/v1/shell/preferences', { singleKeyShortcuts: true, sidebar: { collapsed: false, open: [] }, columns: {}, starredViews: [] }),
    200,
    'reset preferences',
  );
}

/**
 * Paise as `<Money>` prints them: `₹1,23,456.00` — the product's own display
 * formatter (`packages/money/src/format.ts`, no imports of its own, so the test
 * imports its source and never `dist/`). It is the formatter, not a figure: the
 * figures compared are the API's paise, asserted exactly beside each use.
 */
export function rupees(paise: string | bigint): string {
  return formatIndianRupees(typeof paise === 'bigint' ? paise.toString() : paise);
}

/** Hold every server-action POST to `pathname` for `ms`, so a pending state can be seen (E7). */
export async function holdActions(page: Page, pathname: string, ms = 1_000): Promise<void> {
  await page.route(
    (url) => url.pathname === pathname,
    async (route) => {
      if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, ms));
      await route.continue();
    },
  );
}

export { uniqueName, uniqueCode };
