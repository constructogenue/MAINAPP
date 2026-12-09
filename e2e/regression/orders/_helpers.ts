import { expect, test, type Locator, type Page } from '@playwright/test';
import { expectStatus, request, type Api, type RequestOptions } from '../support/api';
import { db, sqlFixture, type Row, orderVersion, activeChainId } from '../support/db';
import { RUN } from '../support/env';
import { pageHydrated } from '../support/hydration';
import { addressFor } from '../auth/_helpers';
import { gstin, pan, uniqueCode, uniqueName } from '../support/ids';
import { expectNotThrottled, spentSignInBuckets } from '../support/throttle';
import { PROVISION_WAIT_MS, inviteStaff, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { teamUp } from '../support/team';
import { pastBoqApproval } from '../support/decisions';

/**
 * Module-local helpers for T-PO: purchase orders (`/purchase-orders`, the project
 * twin, the order page, `/approvals` decisions, the PO document, BOQ to order).
 *
 * **Plan deviations written once, here.**
 *
 * - **Tenants.** The queue on `/approvals`, the list's counts and "next number"
 *   are the whole tenant's, and the pooled `orders` tenant is written to by
 *   every worker at once. So a spec that reads a tenant-wide figure runs in a
 *   tenant of its own, provisioned once per worker (`ownTenantOnce`), in order
 *   on that worker (`test.describe.configure({ mode: 'default' })`). A test that
 *   needs a tenant that is EMPTY, or a chain, a vendor list or a set of holders
 *   of its own, takes a `freshTenant`. Tests that only read their own record by
 *   id use the pooled tenant. Where a count is tenant-wide, the expected number
 *   is read from the API at the time ("Total <n> orders"), not written as the
 *   plan's literal, because the file's other tests have written to the tenant.
 * - **Names.** The plan's `HAS-01`, `SFB-02`, `HNJ-01`, `KHR-02` are made per
 *   test with unique codes, names and project codes, so a test finds exactly
 *   its own rows; the plan's literal text is used where the screen prints a
 *   value the test sets (the vendor's GSTIN, a line's description). The assert
 *   text built from a unique code says so with the real value.
 * - **Setup roles.** Vendors, projects and trade packages are made by `admin`;
 *   orders by `proc`; decisions by `finance`; none of them goes through a role
 *   the plan's fixed branch would refuse.
 * - **Paging.** The list's default page is 50 and the pager prints
 *   `Total <n> orders · <per page> per page · <from>–<to>`; the plan's
 *   "1–12 of 30" is read as 12 per page (`?limit=12`).
 * - **Crash page.** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2: CF-PRJ-12 is asserted by it, as CF-NEW-02 was until it was fixed.
 */

// ------------------------------------------------------------ constants --

export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;
export const UNREACHABLE_TITLE = 'We can’t reach Construct-O-Genie right now';
export const UNREACHABLE_BODY = 'The API is not reachable. Nothing was saved.';
/** The refusal for a decision on an order that is not waiting for one (CF-PO-02, `approval-subject.ts:44`). */
export const NOT_WAITING = 'This order is not waiting for a decision.';
/** `reasonSentence`'s words (`packages/design-system/src/ui.tsx`). */
export const SENTENCE = {
  selfApproval: 'You raised this order, so someone else needs to approve it.',
  notEntitled: "Your role can't approve at this stage. Ask an administrator if that should change.",
  alreadyApproved: "You've already approved this stage. It's waiting on someone else now.",
  aboveCeiling: "This amount is above what this step can approve, and there's no higher step set up. Ask an administrator to add one.",
} as const;
// it fires when no chain for orders is active, and says so (a review fix: it said "every decision" while a BOQ chain was live)
export const NO_CHAIN_NOTICE = 'No approval chain is active for orders, so every decision on an order is refused';

/** A `beforeAll` that provisions an own tenant: the platform ceiling's worst case plus a minute. */
export const PROVISION = PROVISION_WAIT_MS + 60_000;

export const PO = '/api/v1/purchase-orders';

// -------------------------------------------------------------- tenants --

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

export async function principalId(tenant: Tenant, email: string): Promise<string> {
  return String(await db.value(`SELECT id::text FROM identity.principals WHERE tenant_id = $1 AND email = $2`, [tenant.id, email]));
}

/** A tenant of this spec's own, provisioned once per worker; `seed` runs once on it. */
export function ownTenantOnce(label: string, roles: readonly Role[], seed?: (tenant: Tenant) => Promise<void>): () => Promise<Tenant> {
  let made: Promise<Tenant> | null = null;
  return () => {
    made ??= (async () => {
      const tenant = await provisionTenant(`orders ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
      if (seed !== undefined) await seed(tenant);
      return tenant;
    })();
    return made;
  };
}

// ------------------------------------------------------------ rate limit --

/**
 * An API client with a browser address of this test's own (rule 11), so a
 * refusal-heavy test files its failures in a sign-in bucket nobody shares.
 */
export function apiAt(credential: string, address: string): Api {
  const headers = { 'x-cog-browser-address': address, 'x-cog-server-key': process.env['E2E_WEB_SERVER_KEY'] ?? 'web_server_local_dev' };
  const merged = (o?: RequestOptions): RequestOptions => ({ ...o, headers: { ...headers, ...o?.headers } });
  return {
    credential,
    get: <T = unknown>(path: string, o?: RequestOptions) => request<T>(credential, 'GET', path, undefined, merged(o)),
    post: <T = unknown>(path: string, body?: unknown, o?: RequestOptions) => request<T>(credential, 'POST', path, body, merged(o)),
    put: <T = unknown>(path: string, body?: unknown, o?: RequestOptions) => request<T>(credential, 'PUT', path, body, merged(o)),
    patch: <T = unknown>(path: string, body?: unknown, o?: RequestOptions) => request<T>(credential, 'PATCH', path, body, merged(o)),
    del: <T = unknown>(path: string, o?: RequestOptions) => request<T>(credential, 'DELETE', path, undefined, merged(o)),
  };
}

const addresses = new Map<string, string>();

/** The browser address of the running test: one per test (Playwright's own id), drawn once. */
export function testAddress(): string {
  const info = test.info();
  let address = addresses.get(info.testId);
  if (address === undefined) {
    address = addressFor(info.title.split(' ')[0] ?? 'T-PO', 0);
    addresses.set(info.testId, address);
  }
  return address;
}

/** The API as one credential, filed under the running test's own rate-limit address (rule 11). */
export function asApi(credential: string): Api {
  return apiAt(credential, testAddress());
}

/** The API as a role of a tenant, from the running test's address. The test id is kept for call sites that name it. */
export function actor(tenant: Tenant, role: Role, _testId?: string): Api {
  return asApi(userOf(tenant, role));
}

/** `expectNotThrottled` for a test with no page: a spent sign-in bucket can turn an API answer into a refusal that reads like a fix. */
export async function expectApiNotThrottled(): Promise<void> {
  const spent = await spentSignInBuckets();
  expect(spent, `a sign-in address bucket is spent this window (a stack-last lockout?); rerun after ${spent.map((b) => b.windowEnds).sort().at(-1) ?? 'it ends'}`).toEqual([]);
}

// ----------------------------------------------------------------- lines --

/** A line as the API takes it. */
export interface WireLine {
  description: string;
  hsnSac: string;
  /** The unit the quantity counts, when the line gives one (O-01). */
  uom?: string;
  quantityWhole: number;
  quantityMillionths: number;
  unitRate: string;
  gstRate: number;
  tradeCode?: string;
}

export interface Figures {
  readonly taxable: string;
  readonly gst: string;
  readonly gross: string;
}

/** The plan's order lines, and the server's exact figure for each (plan 40, "Order lines and their exact server figures"). */
export const L1: WireLine = { description: 'GI rectangular duct, 24 gauge', hsnSac: '7306', uom: 'm', quantityWhole: 15, quantityMillionths: 0, unitRate: '8746666', gstRate: 1800 };
export const L2: WireLine = { description: 'Diffuser, 4-way, 600×600', hsnSac: '8415', quantityWhole: 2, quantityMillionths: 0, unitRate: '100000', gstRate: 1800 };
export const L3: WireLine = { description: 'Plywood 18 mm BWP', hsnSac: '4412', quantityWhole: 40, quantityMillionths: 0, unitRate: '285000', gstRate: 1800 };
export const L4: WireLine = { description: 'Gypsum partition', hsnSac: '6809', quantityWhole: 12, quantityMillionths: 375000, unitRate: '45050', gstRate: 1800 };
export const L5: WireLine = { description: 'Washer, M8', hsnSac: '7318', quantityWhole: 0, quantityMillionths: 500000, unitRate: '5', gstRate: 1800 };

export const F_L1: Figures = { taxable: '131199990', gst: '23615998', gross: '154815988' };
export const F_L23: Figures = { taxable: '11600000', gst: '2088000', gross: '13688000' };
export const F_L4: Figures = { taxable: '557494', gst: '100349', gross: '657843' };
export const F_L5: Figures = { taxable: '3', gst: '1', gross: '4' };
/** L2 + L4 (T-PO-091). */
export const F_L24: Figures = { taxable: '757494', gst: '136349', gross: '893843' };

// ---------------------------------------------------------------- vendors --

export interface VendorRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly gstin: string;
}

export interface MakeVendor {
  /** Fixed identifiers (the PO document prints them). */
  readonly gstin?: string;
  readonly pan?: string;
  readonly address?: string;
  readonly email?: string;
  readonly phone?: string;
  readonly state?: '27' | '29';
  readonly inactive?: boolean;
}

/**
 * A vendor of the test's own, made by admin. `base` is the vendor's trade name;
 * the code and the name carry the test and the run, so no other test's vendor
 * can be mistaken for it.
 */
export async function makeVendor(tenant: Tenant, testId: string, base: string, options: MakeVendor & { key?: string } = {}): Promise<VendorRef> {
  const admin = asApi(userOf(tenant, 'admin'));
  const key = `${testId}${options.key ?? ''}`;
  const code = uniqueCode('RGV', key, 40);
  const name = uniqueName(base, key);
  // its own GSTIN and PAN, in the state asked for: one firm, one record in a tenant these rows share (D-02)
  const g = gstin(`${key}:${RUN}`, options.gstin?.slice(0, 2) ?? options.state ?? '27', 'F');
  const made = expectStatus(
    await admin.post<{ id: string }>(`${PO}/vendors`, {
      name,
      code,
      gstin: g,
      pan: pan(`${key}:${RUN}`, 'F'),
      ...(options.email === undefined ? {} : { email: options.email }),
      ...(options.phone === undefined ? {} : { phone: options.phone }),
      ...(options.address === undefined ? {} : { address: options.address }),
    }),
    201,
    `create vendor ${code}`,
  );
  if (options.inactive === true) await setVendorStatus(admin, made.id, 'inactive');
  return { id: made.id, code, name, gstin: g };
}

export async function setVendorStatus(admin: Api, id: string, status: 'active' | 'inactive'): Promise<void> {
  const v = expectStatus(await admin.get<Record<string, unknown>>(`${PO}/vendors/${id}`), 200, `read vendor ${id}`);
  const body: Record<string, unknown> = { name: v['name'], code: v['code'], status, expectedVersion: v['version'] };
  for (const k of ['gstin', 'pan', 'email', 'phone', 'address']) {
    const val = v[k];
    if (typeof val === 'string' && val !== '') body[k] = val;
  }
  expectStatus(await admin.patch(`${PO}/vendors/${id}`, body), 200, `set vendor ${id} ${status}`);
}

/** The option text the order form and the Vendor filter draw for a vendor. */
export function vendorOption(v: VendorRef): string {
  return `${v.code} — ${v.name}`;
}

// --------------------------------------------------------------- projects --

export interface ProjectRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** A project of the test's own, on site (in progress). */
export async function makeProject(tenant: Tenant, testId: string, options: { key?: string; name?: string; state?: 'in_progress' | 'lead' } = {}): Promise<ProjectRef> {
  const admin = asApi(userOf(tenant, 'admin'));
  const key = `${testId}${options.key ?? ''}`;
  const code = uniqueCode('RGP', key, 32);
  const name = uniqueName(options.name ?? 'R&D lab fit-out, Hinjewadi Phase 2', key);
  const p = expectStatus(
    await admin.post<{ id: string }>('/api/v1/projects', { code, name, clientName: 'Anuvaad Biosciences Pvt Ltd', originalValue: '1200000000' }),
    201,
    `create project ${code}`,
  );
  if ((options.state ?? 'in_progress') === 'in_progress') {
    for (const state of ['won', 'in_progress']) expectStatus(await admin.post(`/api/v1/projects/${p.id}/state`, { state }), 200, `move ${code} to ${state}`);
  }
  // ADR-0018: the scoped logins work on it as members
  await teamUp(p.id);
  return { id: p.id, code, name };
}

// ----------------------------------------------------------------- orders --

export interface PoRef {
  readonly id: string;
  readonly number: string;
  readonly state: string;
  readonly version: number;
  readonly taxable: string;
  readonly gst: string;
  readonly gross: string;
}

/** A draft order (`createPurchaseOrder`), as a role that holds `create_po`. */
export async function raise(as: Api, o: { vendorId: string; projectId?: string; number?: string; lines: readonly WireLine[] }): Promise<PoRef> {
  return expectStatus(
    await as.post<PoRef>(PO, {
      vendorId: o.vendorId,
      ...(o.projectId === undefined ? {} : { projectId: o.projectId }),
      ...(o.number === undefined ? {} : { number: o.number }),
      lines: o.lines,
    }),
    201,
    'raise an order',
  );
}

/** `submitPurchaseOrder` with the order's current version. */
export async function submit(as: Api, po: { id: string; version: number }): Promise<PoRef> {
  const out = expectStatus(await as.post<{ id: string; state: string; version: number }>(`${PO}/${po.id}/submit`, { expectedVersion: po.version }), 200, 'submit an order');
  return { ...(await readPo(as, po.id)), version: out.version };
}

export async function readPo(as: Api, id: string): Promise<PoRef> {
  return expectStatus(await as.get<PoRef>(`${PO}/${id}`), 200, `read order ${id}`);
}

export interface Decision {
  readonly entityId: string;
  readonly outcome: string;
  readonly stage: string;
  readonly complete: boolean;
}

export async function approve(as: Api, id: string, remarks?: string): Promise<Decision> {
  return expectStatus(await as.post<Decision>(`${PO}/${id}/approve`, remarks === undefined ? { expectedVersion: await orderVersion(id) } : { remarks, expectedVersion: await orderVersion(id) }), 200, 'approve an order');
}

export async function decline(as: Api, id: string, remarks: string): Promise<Decision> {
  return expectStatus(await as.post<Decision>(`${PO}/${id}/decline`, { remarks, expectedVersion: await orderVersion(id) }), 200, 'decline an order');
}

/** Raise (as proc), submit (as proc), approve (as finance). */
export async function approvedOrder(tenant: Tenant, o: { vendorId: string; projectId?: string; number?: string; lines: readonly WireLine[] }): Promise<PoRef> {
  const proc = asApi(userOf(tenant, 'proc'));
  const po = await submit(proc, await raise(proc, o));
  await approve(asApi(userOf(tenant, 'finance')), po.id);
  return readPo(proc, po.id);
}

/** Raise and submit as proc: an order waiting for finance. */
export async function pendingOrder(tenant: Tenant, o: { vendorId: string; projectId?: string; number?: string; lines: readonly WireLine[] }, as?: Api): Promise<PoRef> {
  const proc = as ?? asApi(userOf(tenant, 'proc'));
  return submit(proc, await raise(proc, o));
}

// -------------------------------------------------------------------- DB --

export interface PoDb {
  readonly id: string;
  readonly number: string;
  readonly state: string;
  readonly version: number;
  readonly vendorId: string;
  readonly projectId: string | null;
  readonly taxable: string;
  readonly gst: string;
  readonly gross: string;
  readonly createdBy: string | null;
  readonly approvalStage: string | null;
}

export async function poRow(tenant: Tenant, id: string): Promise<PoDb> {
  const r = await db.one(
    `SELECT id::text AS id, number, state, version, vendor_id::text AS vendor_id, project_id::text AS project_id,
            taxable::text AS taxable, gst::text AS gst, gross::text AS gross, created_by, approval_stage
       FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`,
    [tenant.id, id],
  );
  return {
    id: String(r['id']),
    number: String(r['number']),
    state: String(r['state']),
    version: Number(r['version']),
    vendorId: String(r['vendor_id']),
    projectId: r['project_id'] === null ? null : String(r['project_id']),
    taxable: String(r['taxable']),
    gst: String(r['gst']),
    gross: String(r['gross']),
    createdBy: r['created_by'] === null ? null : String(r['created_by']),
    approvalStage: r['approval_stage'] === null ? null : String(r['approval_stage']),
  };
}

/** Every order the tenant holds. */
export async function poCount(tenant: Tenant): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM procurement.purchase_orders WHERE tenant_id = $1`, [tenant.id]));
}

export async function poCountVendor(tenant: Tenant, vendorId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM procurement.purchase_orders WHERE tenant_id = $1 AND vendor_id = $2`, [tenant.id, vendorId]));
}

export async function poLinesDb(tenant: Tenant, id: string): Promise<Row[]> {
  return db.many(
    `SELECT line_no, description, hsn_sac, quantity_micros::text AS quantity_micros, unit_rate::text AS unit_rate, gst_rate_bp,
            boq_item_id::text AS boq_item_id, trade_code, contracted_unit_rate::text AS contracted_unit_rate
       FROM procurement.purchase_order_lines WHERE tenant_id = $1 AND purchase_order_id = $2 ORDER BY line_no`,
    [tenant.id, id],
  );
}

export interface HistoryRow {
  readonly stageName: string;
  readonly decision: string;
  readonly approverId: string;
  readonly requesterId: string;
  readonly remarks: string;
}

export async function historyOf(tenant: Tenant, id: string): Promise<HistoryRow[]> {
  const rows = await db.many(
    `SELECT stage_name, decision, approver_id, requester_id, remarks FROM workflow.approval_history
      WHERE tenant_id = $1 AND entity_type = 'purchase_order' AND entity_id = $2 ORDER BY occurred_at, id`,
    [tenant.id, id],
  );
  return rows.map((r) => ({
    stageName: String(r['stage_name']),
    decision: String(r['decision']),
    approverId: String(r['approver_id']),
    requesterId: String(r['requester_id']),
    remarks: String(r['remarks']),
  }));
}

export interface NoteRow {
  readonly recipientId: string;
  readonly kind: string;
  readonly summary: string;
}

export async function notificationsOf(tenant: Tenant, id: string): Promise<NoteRow[]> {
  const rows = await db.many(
    `SELECT recipient_id::text AS recipient_id, kind, summary FROM workflow.notifications
      WHERE tenant_id = $1 AND entity_type = 'purchase_order' AND entity_id = $2 ORDER BY created_at, id`,
    [tenant.id, id],
  );
  return rows.map((r) => ({ recipientId: String(r['recipient_id']), kind: String(r['kind']), summary: String(r['summary']) }));
}

/** Put the active PO chain out of use (no route does: `sqlDeactivateChain`). */
export async function sqlDeactivateChain(tenant: Tenant): Promise<void> {
  await sqlFixture(
    'no route deactivates a chain: configureChain replaces it, and an order with no chain at all has to be planted (T-PO-087)',
    tenant.id,
    `UPDATE workflow.approval_chains SET is_active = false WHERE tenant_id = $1 AND entity_type = 'purchase_order'`,
  );
}

// ------------------------------------------------------------- the pages --

export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await pageHydrated(page);
}

/** CF-NEW-02's symptom as logged: a server action threw and Next's error page replaced the page. */
export async function expectCrashPage(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).toBeVisible();
}

export function h1(page: Page): Locator {
  return page.locator('main header.pgh h1.pt');
}

/** A list page's title: the current view's name. */
export function listTitle(page: Page): Locator {
  return page.locator('main header.pgh h1.pt');
}

/** The views menu's opener, beside the title (CF-RG-96). */
export function viewsOpener(page: Page): Locator {
  return page.locator('main header.pgh details.views-wrap > summary.view-switch');
}

export function sub(page: Page): Locator {
  return page.locator('main header.pgh p.ps');
}

export function crumbs(page: Page): Locator {
  return page.locator('main header.pgh nav.pgh-c a');
}

export function listTable(page: Page): Locator {
  return page.getByRole('table', { name: 'Orders' });
}

export function emptyState(page: Page): Locator {
  return page.locator('main .empty');
}

export function chips(page: Page): Locator {
  return page.locator('main .chips .tag');
}

/** One applied-filter chip by its label (`Status`, `Vendor`…): its text is the label then the value. */
export function chip(page: Page, label: string): Locator {
  return chips(page).filter({ has: page.locator('.tk', { hasText: new RegExp(`^${label}$`) }) });
}

function pagerCount(page: Page): Locator {
  return page.locator('main .pager .count');
}

/** The pager's count line as read: `Total 3 orders · 50 per page · 1–3` (the per-page menu's options left out). */
export async function pagerLine(page: Page): Promise<string> {
  await expect(pagerCount(page)).toBeVisible();
  return pagerCount(page).evaluate((el) => {
    const copy = el.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('.per-pop').forEach((n) => n.remove());
    return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
  });
}

export function searchBox(page: Page): Locator {
  return page.getByRole('searchbox', { name: 'Number or vendor' });
}

export async function search(page: Page, text: string): Promise<void> {
  const box = searchBox(page);
  await box.fill(text);
  await goesTo(page, () => box.press('Enter'));
}

/**
 * Run a navigation (a click on a link, a GET form's submit) and wait until the address has changed and the new page has
 * loaded. `waitForLoadState` alone resolves at once, because the page being left is already loaded.
 */
export async function goesTo(page: Page, act: () => Promise<void>): Promise<void> {
  const before = page.url();
  await act();
  await page.waitForURL((u) => u.href !== before);
}

/** Every row's order number, in order. */
export async function listedNumbers(page: Page): Promise<string[]> {
  await expect(listTable(page).or(emptyState(page))).toBeVisible();
  // the identity cell also holds the row's detail line; the number is the link's own text
  return (await listTable(page).locator('tbody tr td[data-p="1"] > a').allTextContents()).map((s) => s.trim());
}

export function listRow(page: Page, number: string): Locator {
  return listTable(page)
    .locator('tbody tr')
    .filter({ has: page.getByRole('link', { name: number, exact: true }) });
}

/** The list's column heads, in order (the selection column has none). */
export async function columnHeads(page: Page): Promise<string[]> {
  await expect(listTable(page)).toBeVisible();
  return (await listTable(page).locator('thead th:not(.check)').allTextContents()).map((s) => s.trim());
}

/** One cell of a row, by its column head. */
export async function cellOf(page: Page, number: string, head: string): Promise<Locator> {
  await expect(listRow(page, number)).toBeVisible();
  const heads = await columnHeads(page);
  const i = heads.indexOf(head);
  if (i < 0) throw new Error(`no column "${head}" among ${heads.join(', ')}`);
  return listRow(page, number).locator('td:not(.check)').nth(i);
}

/** Choose a toolbar filter by its label and value, then Apply. */
export async function chooseFilter(page: Page, label: string, option: string | { label: string }): Promise<void> {
  const fold = page.locator('main details.fwrap').filter({ has: page.locator('summary', { hasText: new RegExp(`^${label}:`) }) });
  if ((await fold.getAttribute('open')) === null) await fold.locator('summary').click();
  const select = fold.locator('select');
  if (typeof option === 'string') await select.selectOption(option);
  else await select.selectOption({ label: option.label });
  await goesTo(page, () => fold.getByRole('button', { name: 'Apply' }).click());
}

export function kebab(page: Page): Locator {
  return page.locator('main header.pgh details.kebab-wrap');
}

export async function kebabItem(page: Page, name: string): Promise<Locator> {
  const wrap = kebab(page);
  if ((await wrap.getAttribute('open')) === null) await wrap.locator('> summary').click();
  return wrap.getByRole('menuitem', { name, exact: true });
}

/** The record pane beside the list. */
export function pane(page: Page): Locator {
  return page.locator('main aside.pane');
}

/** A `<dl class="kv">` value by its term, in a scope. */
export function kv(scope: Locator, term: string): Locator {
  return scope.locator('dl.kv dt').filter({ hasText: new RegExp(`^${term}$`) }).locator('xpath=following-sibling::dd[1]');
}

/** The order page's pill next to the title. */
export function statePill(page: Page): Locator {
  return page.locator('main header.pgh .pill').first();
}

/** A section of the order page by its title. */
export function section(page: Page, title: string): Locator {
  return page.locator('main section.card').filter({ has: page.locator('h2.ct').filter({ hasText: new RegExp(`^${title}`) }) });
}

export { expectNotThrottled };

// ------------------------------------------------------- orders in a state --

export type OrderState = 'draft' | 'pending_approval' | 'approved' | 'cancelled';

/** An order brought to a state by the API: proc raises and submits, finance decides. */
export async function orderIn(
  tenant: Tenant,
  state: OrderState,
  o: { vendorId: string; projectId?: string; number?: string; lines: readonly WireLine[] },
): Promise<PoRef> {
  const proc = asApi(userOf(tenant, 'proc'));
  const draft = await raise(proc, o);
  if (state === 'draft') return draft;
  const pending = await submit(proc, draft);
  if (state === 'pending_approval') return pending;
  const finance = asApi(userOf(tenant, 'finance'));
  if (state === 'approved') await approve(finance, pending.id);
  else await decline(finance, pending.id, 'Re-quote at contract rate');
  return readPo(proc, pending.id);
}

/** How many orders the tenant holds, as the API counts them (the number the pager prints). */
export async function tenantTotal(as: Api): Promise<number> {
  return expectStatus(await as.get<{ count: number }>(`${PO}?limit=1`), 200, 'count orders').count;
}

// -------------------------------------------------------------------- BOQ --

export interface BoqLine {
  readonly id: string;
  readonly section: string;
  readonly itemNo: string;
  readonly description: string;
}

/**
 * The plan's `boq` fixture on a project: A 1 "GI rectangular duct, 24 gauge" 15 m at a cost of
 * ₹87,466.66; A 2 "Diffuser, 4-way, 600×600" 2 nos at ₹1,000.00; C 3 "Gypsum false ceiling, grid"
 * 480 sqm at ₹450.50. The client rates are the cost plus a margin; they are not the order's rate.
 */
export async function makeBoq(tenant: Tenant, projectId: string): Promise<{ a1: BoqLine; a2: BoqLine; c3: BoqLine }> {
  const admin = asApi(userOf(tenant, 'admin'));
  const res = expectStatus(
    await admin.post<{ items: Array<BoqLine & Record<string, unknown>> }>(`/api/v1/projects/${projectId}/boq`, {
      lines: [
        { section: 'A', itemNo: 1, description: 'GI rectangular duct, 24 gauge', uom: 'm', quantityWhole: 15, quantityMillionths: 0, rate: '10500000', costRate: '8746666' },
        { section: 'A', itemNo: 2, description: 'Diffuser, 4-way, 600×600', uom: 'nos', quantityWhole: 2, quantityMillionths: 0, rate: '120000', costRate: '100000' },
        { section: 'C', itemNo: 3, description: 'Gypsum false ceiling, grid', uom: 'sqm', quantityWhole: 480, quantityMillionths: 0, rate: '55000', costRate: '45050' },
      ],
    }),
    201,
    'add BOQ lines',
  );
  await pastBoqApproval(projectId);
  const byNo = (section: string, no: number): BoqLine => {
    const found = res.items.find((i) => i.section === section && i.itemNo === String(no));
    if (found === undefined) throw new Error(`BOQ line ${section} ${String(no)} was not stored`);
    return found;
  };
  return { a1: byNo('A', 1), a2: byNo('A', 2), c3: byNo('C', 3) };
}

/** `purchaseOrderFromBoq`: a draft order from BOQ lines, as the role given. */
export async function raiseFromBoq(as: Api, body: { projectId: string; vendorId: string; boqItemIds: string[]; gstRate?: number }): Promise<PoRef> {
  return expectStatus(await as.post<PoRef>(`${PO}/from-boq`, { gstRate: 1800, ...body }), 201, 'raise an order from the BOQ');
}

// ------------------------------------------------------------ extra staff --

/** A staff login invited into a tenant with the roles given (the plan's `procfin`, `finance2`). */
export async function addStaff(tenant: Tenant, local: string, roles: readonly string[]): Promise<string> {
  const email = `${local}.${tenant.slug}@regress.example`;
  return inviteStaff(asApi(userOf(tenant, 'admin')), email, roles, `${local} ${tenant.slug}`);
}

/** The address `addStaff(tenant, local, …)` made, for a tenant that was seeded with it. */
export function extraOf(tenant: Tenant, local: string): string {
  return `${local}.${tenant.slug}@regress.example`;
}

/** Replace the tenant's purchase-order chain (admin holds `manage_settings`). */
export async function setChain(
  tenant: Tenant,
  stages: ReadonlyArray<{ name: string; approverRole: string; minApprovals?: number; approvalCeilingPaise?: string | null }>,
): Promise<void> {
  expectStatus(
    await asApi(userOf(tenant, 'admin')).put('/api/v1/workflow/chains/purchase_order', {
      name: 'Purchase order approval',
      stages: stages.map((s, i) => ({ name: s.name, sequence: i + 1, approverRole: s.approverRole, minApprovals: s.minApprovals ?? 1, approvalCeilingPaise: s.approvalCeilingPaise ?? null })),
      expectedChainId: await activeChainId(tenant.id, 'purchase_order'),
    }),
    200,
    'configure the purchase-order chain',
  );
}

/** The approvals queue's table (`ListTable label="Waiting for you"`). */
export function queueTable(page: Page): Locator {
  return page.getByRole('table', { name: 'Waiting for you' });
}

/** The approvals pane's decision form. */
export function paneDecision(page: Page): Locator {
  return page.locator('main aside.pane form');
}

/** The calendar day an order was created, as UTC (what the order page and the export print) and as India's day. */
export async function createdDays(tenant: Tenant, id: string): Promise<{ utc: string; ist: string }> {
  const row = await db.one(
    `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc, to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist
       FROM procurement.purchase_orders WHERE tenant_id = $1 AND id = $2`,
    [tenant.id, id],
  );
  return { utc: String(row['utc']), ist: String(row['ist']) };
}
