import { expect, type Locator, type Page, type Request } from '@playwright/test';
import { api, expectStatus, type Api } from '../support/api';
import { db, tradeVersion, type Row } from '../support/db';
import { RUN } from '../support/env';
import { gstin, pan, uniqueCode, uniqueName } from '../support/ids';
import { bug, type BugId, type BugOutcomes } from '../support/known-bugs';
import { PROVISION_WAIT_MS, provisionTenant, type Role, type Tenant } from '../support/tenants';
import { formHydrated, pageHydrated } from '../support/hydration';
import { expectNotThrottled } from '../support/throttle';
import { teamUp } from '../support/team';
import { pastBoqApproval } from '../support/decisions';

/**
 * Module-local helpers for T-BOQ: the BOQ, its line edit page, the BOQ export
 * and printout, takeoff, and the rate analysis library (`/estimation`).
 *
 * **Plan deviations written once, here.**
 * - The plan names its projects `RGB-01`, `RGB-02`, `RGB-03`. The pooled tenant is
 *   reused across runs and its specs run in parallel, so every test makes its own
 *   project with a unique code (`RGB-<hash of test and run>`), and assertions use
 *   the real code where the plan prints `RGB-0n`.
 * - The plan's "one tenant per spec file" (`rg-boq-page`, `rg-boq-add`, …) is the
 *   module's pooled tenant plus a project per test: a BOQ is per project, so nothing
 *   a test writes there is visible to another test. What IS tenant-wide gets a
 *   tenant of its own, once per worker (`ownTenantOnce`): the rate library and the
 *   admin's column preferences (`estTenant`), trade packages (`tradeTenant`), a
 *   second tenant for cross-tenant reads (`otherTenant`).
 * - Vendors V1 and V2 are made once per tenant (by code), not per test: the drawer
 *   reads vendors through one window of 200 (`boq/page.tsx`), and a vendor per test
 *   would push them out of it over enough `--reuse` runs.
 */

// ------------------------------------------------------------ constants --

/** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2. */
export const ERROR_PAGE = /This page couldn.t load|^Something went wrong on our side$/i;

/** The page-level "API unreachable" state (`UnreachableState`, design-system page-state.tsx). */
export const UNREACHABLE = 'We can’t reach Construct-O-Genie right now';
export const UNREACHABLE_BODY = 'The API is not reachable. Nothing was saved.';

/** A `beforeAll` that provisions an own tenant: the platform ceiling's worst case plus a minute. */
export const PROVISION = PROVISION_WAIT_MS + 60_000;

export const PROJECT_NAME = 'Nirmaan Tech Park L4 fit-out';
export const CLIENT_NAME = 'Nirmaan Infra Pvt Ltd';
/** ₹1,20,00,000, the plan's P1 original value. */
export const ORIGINAL_VALUE = '1200000000';

// ------------------------------------------------------------ the lines --

/** A line as the API takes it. */
export interface LineInput {
  readonly section: string;
  readonly itemNo: number;
  readonly description: string;
  readonly uom: string;
  readonly quantityWhole: number;
  readonly quantityMillionths: number;
  readonly rate: string;
  readonly costRate?: string;
}

/** A line as a person types it into the form. */
export interface TypedLine {
  readonly section: string;
  readonly itemNo: string;
  readonly uom: string;
  readonly description: string;
  readonly quantity: string;
  readonly rate: string;
  readonly costRate?: string;
}

/** LA: amount 18194775 (₹1,81,947.75); cost 14787163 (14787162.5, rounded half away from zero). */
export const LA: LineInput = {
  section: 'Ceilings',
  itemNo: 1,
  description: 'False ceiling – gypsum board, 12 mm, GI frame',
  uom: 'sqft',
  quantityWhole: 1250,
  quantityMillionths: 500_000,
  rate: '14550',
  costRate: '11825',
};
export const LA_TYPED: TypedLine = {
  section: 'Ceilings',
  itemNo: '1',
  uom: 'sqft',
  description: LA.description,
  quantity: '1,250.5',
  rate: '145.50',
  costRate: '118.25',
};

/** LB: amount 36720000, cost 30067200. */
export const LB: LineInput = {
  section: 'Glazing',
  itemNo: 1,
  description: 'Partition – 12 mm toughened glass, frameless',
  uom: 'sqm',
  quantityWhole: 86,
  quantityMillionths: 400_000,
  rate: '425000',
  costRate: '348000',
};
export const LB_TYPED: TypedLine = {
  section: 'Glazing',
  itemNo: '1',
  uom: 'sqm',
  description: LB.description,
  quantity: '86.4',
  rate: '4,250.00',
  costRate: '3,480.00',
};

/** LC: amount 1848000, no cost rate. */
export const LC: LineInput = {
  section: 'Electrical',
  itemNo: 1,
  description: 'Modular switch plate, 6-module',
  uom: 'nos',
  quantityWhole: 48,
  quantityMillionths: 0,
  rate: '38500',
};
export const LC_TYPED: TypedLine = {
  section: 'Electrical',
  itemNo: '1',
  uom: 'nos',
  description: LC.description,
  quantity: '48',
  rate: '385.00',
};

export interface BoqItem {
  readonly id: string;
  readonly section: string;
  readonly itemNo: string;
  readonly description: string;
  readonly uom: string;
  readonly quantityMicros: string;
  readonly rate: string;
  readonly costRate: string | null;
  readonly amount: string;
  readonly version: number;
}

export interface BoqResponse {
  readonly projectId: string;
  readonly items: BoqItem[];
  readonly totals: { lineCount: number; value: string; cost: string | null; margin: string | null };
}

// ------------------------------------------------------------ tenants --

export function userOf(tenant: Tenant, role: Role): string {
  const email = tenant.users[role];
  if (email === undefined) throw new Error(`tenant ${tenant.slug} has no "${role}" user`);
  return email;
}

export function adminOf(tenant: Tenant): Api {
  return api(userOf(tenant, 'admin'));
}

/**
 * A tenant of this module's own, provisioned once per worker process: for what is
 * tenant-wide (the rate library, trade packages, a person's column choices) or a
 * second tenant to read across. A worker runs its tests one at a time, so a test
 * that clears the tenant's rate library first owns it for its duration.
 */
export function ownTenantOnce(label: string, roles: readonly Role[]): () => Promise<Tenant> {
  let made: Promise<Tenant> | null = null;
  return () => {
    made ??= provisionTenant(`boq ${label} w${String(process.env['TEST_WORKER_INDEX'] ?? '0')}`, roles);
    return made;
  };
}

/** T2: the second tenant, for cross-tenant reads and writes. */
export const otherTenant = ownTenantOnce('t2', ['admin']);
/** The rate library's tenant (`rg-est`): no trade packages, no active vendor, ever. */
// proc: the BOQ drawer's "Raise an order" needs Orders and `create_po` (T-BOQ-059)
export const estTenant = ownTenantOnce('est', ['admin', 'proc', 'sales', 'designer', 'zero']);
/** A tenant whose trade packages are Ceilings (12%) and Glazing (T-BOQ-125, T-BOQ-138). */
export const tradeTenant = ownTenantOnce('trades', ['admin']);

// ------------------------------------------------------------ projects --

export interface ProjectRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

export type MadeState = 'lead' | 'in_progress' | 'handed_over';

const PATH: Record<MadeState, readonly string[]> = {
  lead: [],
  in_progress: ['won', 'in_progress'],
  handed_over: ['won', 'in_progress', 'handed_over'],
};

/**
 * A project of the test's own, in the state asked for. A handed-over project is
 * reached through `POST /projects/:id/state`, which leaves no handover record
 * (RPT-D-22, as every fixture in the plan says it does).
 */
export async function makeProject(tenant: Tenant, testId: string, options: { state?: MadeState; tag?: string; name?: string } = {}): Promise<ProjectRef> {
  const admin = adminOf(tenant);
  const tag = options.tag ?? '';
  const code = uniqueCode('RGB', `${testId}${tag}`, 32);
  const name = uniqueName(options.name ?? PROJECT_NAME, `${testId}${tag}`);
  const p = expectStatus(
    await admin.post<{ id: string; code: string; name: string }>('/api/v1/projects', { code, name, clientName: CLIENT_NAME, originalValue: ORIGINAL_VALUE }),
    201,
    `create project ${code}`,
  );
  for (const state of PATH[options.state ?? 'in_progress']) {
    expectStatus(await admin.post(`/api/v1/projects/${p.id}/state`, { state }), 200, `move ${code} to ${state}`);
  }
  // ADR-0018: the scoped logins work on it as members
  await teamUp(p.id);
  return { id: p.id, code, name };
}

/** Add lines through the API, as admin (or `as`). Returns the stored lines. */
export async function addLines(tenant: Tenant, projectId: string, lines: readonly LineInput[], as?: Api): Promise<BoqItem[]> {
  const who = as ?? adminOf(tenant);
  const res = expectStatus(await who.post<{ items: BoqItem[] }>(`/api/v1/projects/${projectId}/boq`, { lines }), 201, `add ${String(lines.length)} BOQ line(s)`);
  await pastBoqApproval(projectId);
  return res.items;
}

export async function getBoq(as: Api, projectId: string): Promise<BoqResponse> {
  return expectStatus(await as.get<BoqResponse>(`/api/v1/projects/${projectId}/boq`), 200, `read the BOQ of ${projectId}`);
}

/** The one stored line with this id. */
export async function boqRow(id: string): Promise<Row> {
  return db.one(
    `SELECT tenant_id::text AS tenant_id, project_id::text AS project_id, section, item_no, description, uom,
            quantity_micros::text AS quantity_micros, rate::text AS rate, cost_rate::text AS cost_rate, version
       FROM projects.boq_items WHERE id = $1`,
    [id],
  );
}

/** Every stored line of a project, in the API's order (the BOQ's natural order, J-15-NO). */
export async function boqRows(projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, section, item_no, description, uom, quantity_micros::text AS quantity_micros,
            rate::text AS rate, cost_rate::text AS cost_rate, version
       FROM projects.boq_items WHERE project_id = $1 ORDER BY section, (SELECT string_agg(CASE WHEN part ~ '^[0-9]+$' THEN lpad(part, 12, '0') ELSE upper(part) END, '.' ORDER BY at) FROM unnest(regexp_split_to_array(item_no, '[./-]')) WITH ORDINALITY AS split(part, at)) COLLATE "C", item_no COLLATE "C"`,
    [projectId],
  );
}

export async function lineCount(projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.boq_items WHERE project_id = $1`, [projectId]));
}

export async function lineExists(id: string): Promise<boolean> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.boq_items WHERE id = $1`, [id])) === 1;
}

export async function versionOf(id: string): Promise<number> {
  return Number(await db.value(`SELECT version FROM projects.boq_items WHERE id = $1`, [id]));
}

/** The calendar day a project was handed over, as the database holds it (a `date`, so no UTC/IST question). */
export async function handedOverOn(projectId: string): Promise<string | null> {
  const v = await db.value<string | null>(`SELECT handed_over_on::text FROM projects.projects WHERE id = $1`, [projectId]);
  return v;
}

// ------------------------------------------------------------ vendors --

export type VendorKey = 'V1' | 'V2' | 'V3';

const VENDOR_NAMES: Record<VendorKey, string> = {
  V1: 'Prakashvahini Electricals',
  V2: 'Kanchbharati Glass Works',
  V3: 'Suvidha Traders',
};

export interface VendorRef {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

/** The option text the drawer draws for a vendor: `${code} — ${name}` (`boq/page.tsx`). */
export function vendorOption(v: VendorRef): string {
  return `${v.code} — ${v.name}`;
}

/**
 * V1 and V2 (active) or V3 (inactive), made once per tenant by code. Two workers
 * may race to make the same one: the loser's create is refused as a duplicate and
 * the winner's row is read back.
 */
export async function vendor(tenant: Tenant, key: VendorKey): Promise<VendorRef> {
  const code = `RGB-${key}`;
  const name = VENDOR_NAMES[key];
  const found = await db.maybe(`SELECT id::text AS id, status, version FROM procurement.vendors WHERE tenant_id = $1 AND code = $2`, [tenant.id, code]);
  let id: string;
  if (found === undefined) {
    const res = await adminOf(tenant).post<{ id: string }>('/api/v1/purchase-orders/vendors', {
      name,
      code,
      gstin: gstin(`${tenant.slug}:${key}`),
      pan: pan(`${tenant.slug}:${key}`),
    });
    if (res.status === 201) id = res.body.id;
    else {
      const again = await db.maybe(`SELECT id::text AS id FROM procurement.vendors WHERE tenant_id = $1 AND code = $2`, [tenant.id, code]);
      if (again === undefined) throw new Error(`create vendor ${code}: ${String(res.status)} ${res.text.slice(0, 300)}`);
      id = String(again['id']);
    }
  } else id = String(found['id']);
  if (key === 'V3') await setVendorStatus(tenant, id, 'inactive');
  return { id, code, name };
}

/** A vendor of the test's own (an agreed rate on it must not overlap another test's). */
export async function ownVendor(tenant: Tenant, testId: string, base: string): Promise<VendorRef> {
  const code = uniqueCode('RGV', testId, 40);
  const name = uniqueName(base, testId);
  const v = expectStatus(
    await adminOf(tenant).post<{ id: string }>('/api/v1/purchase-orders/vendors', { name, code, gstin: gstin(`${testId}:${RUN}`), pan: pan(`${testId}:${RUN}`) }),
    201,
    `create vendor ${code}`,
  );
  return { id: v.id, code, name };
}

async function setVendorStatus(tenant: Tenant, id: string, status: 'active' | 'inactive'): Promise<void> {
  const admin = adminOf(tenant);
  const v = expectStatus(await admin.get<Record<string, unknown>>(`/api/v1/purchase-orders/vendors/${id}`), 200, `read vendor ${id}`);
  if (v['status'] === status) return;
  const body: Record<string, unknown> = { name: v['name'], code: v['code'], status, expectedVersion: v['version'] };
  for (const k of ['gstin', 'pan', 'email', 'phone', 'address']) {
    const val = v[k];
    if (typeof val === 'string' && val !== '') body[k] = val;
  }
  const res = await admin.patch(`/api/v1/purchase-orders/vendors/${id}`, body);
  // a concurrent worker may have made the same change first
  if (res.status === 409) return;
  expectStatus(res, 200, `set vendor ${id} ${status}`);
}

// ------------------------------------------------------------ trades --

/**
 * A trade package, made once per tenant by code, and set active (or retired).
 * Retiring is the only way to remove one (`updateTradePackageInput`).
 */
export async function tradePackage(tenant: Tenant, code: string, name: string, marginBp: number | null, active = true): Promise<string> {
  const admin = adminOf(tenant);
  const found = await db.maybe(`SELECT id::text AS id FROM projects.trade_packages WHERE tenant_id = $1 AND code = $2`, [tenant.id, code]);
  let id: string;
  if (found === undefined) {
    const res = await admin.post<{ id: string }>('/api/v1/settings/trade-packages', { code, name, defaultMarginBp: marginBp });
    if (res.status === 201) id = res.body.id;
    else {
      const again = await db.maybe(`SELECT id::text AS id FROM projects.trade_packages WHERE tenant_id = $1 AND code = $2`, [tenant.id, code]);
      if (again === undefined) throw new Error(`add trade package ${code}: ${String(res.status)} ${res.text.slice(0, 300)}`);
      id = String(again['id']);
    }
  } else id = String(found['id']);
  expectStatus(
    await admin.put(`/api/v1/settings/trade-packages/${id}`, { expectedVersion: await tradeVersion(id), code, name, defaultMarginBp: marginBp, isActive: active }),
    [200, 204],
    `set trade package ${code} ${active ? 'active' : 'retired'}`,
  );
  return id;
}

// ------------------------------------------------------------ orders --

export async function poRows(projectId: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, number, state, vendor_id::text AS vendor_id, project_id::text AS project_id,
            taxable::text AS taxable, gst::text AS gst, gross::text AS gross
       FROM procurement.purchase_orders WHERE project_id = $1 ORDER BY created_at`,
    [projectId],
  );
}

export async function poCount(projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM procurement.purchase_orders WHERE project_id = $1`, [projectId]));
}

export async function poLines(poId: string): Promise<Row[]> {
  return db.many(
    `SELECT line_no, description, quantity_micros::text AS quantity_micros, unit_rate::text AS unit_rate, gst_rate_bp,
            boq_item_id::text AS boq_item_id, trade_code, contracted_unit_rate::text AS contracted_unit_rate, uom
       FROM procurement.purchase_order_lines WHERE purchase_order_id = $1 ORDER BY line_no`,
    [poId],
  );
}

/** Raise a draft order from BOQ lines through the API. */
export async function raiseFromBoq(as: Api, body: { projectId: string; vendorId: string; boqItemIds: string[]; gstRate: number }, key?: string): Promise<{ id: string; number: string }> {
  return expectStatus(
    await as.post<{ id: string; number: string }>('/api/v1/purchase-orders/from-boq', body, key === undefined ? {} : { idempotencyKey: key }),
    201,
    'raise an order from the BOQ',
  );
}

// ------------------------------------------------------------ takeoff --

export async function sheetCount(projectId: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.takeoff_sheets WHERE project_id = $1`, [projectId]));
}

export async function makeSheet(tenant: Tenant, projectId: string, title: string, scale?: { num: number; den: number; unit: string }): Promise<{ id: string; version: number }> {
  return expectStatus(
    await adminOf(tenant).post<{ id: string; version: number }>(`/api/v1/projects/${projectId}/takeoff`, {
      projectId,
      title,
      ...(scale === undefined ? {} : { scalePxNum: scale.num, scalePxDen: scale.den, scaleUnit: scale.unit }),
    }),
    201,
    `create sheet "${title}"`,
  );
}

// ------------------------------------------------------------ estimation --

export const ESTIMATION = '/api/v1/projects/estimation/items';

export interface EstimationInput {
  readonly itemName: string;
  readonly trade?: string;
  readonly uom: string;
  readonly materialCost: string;
  readonly labourCost: string;
  readonly equipmentCost: string;
  readonly overheadBp: number;
  readonly marginBp: number;
}

export interface EstimationItem extends EstimationInput {
  readonly id: string;
  readonly analysis: { directCost: string; overhead: string; costWithOverhead: string; margin: string; baseRate: string };
}

/** A library item through the API, with the plan's factors unless overridden. */
export async function analyse(tenant: Tenant, item: Partial<EstimationInput> & { itemName: string }): Promise<EstimationItem> {
  const body: EstimationInput = {
    uom: 'sqft',
    materialCost: '6240',
    labourCost: '2875',
    equipmentCost: '410',
    overheadBp: 600,
    marginBp: 1500,
    ...item,
  };
  return expectStatus(await adminOf(tenant).post<EstimationItem>(ESTIMATION, body), 201, `analyse "${item.itemName}"`);
}

export async function estimationCount(tenant: Tenant): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM projects.estimation_items WHERE tenant_id = $1`, [tenant.id]));
}

export async function estimationNamed(tenant: Tenant, name: string): Promise<Row[]> {
  return db.many(
    `SELECT id::text AS id, item_name, trade, uom, material_cost::text AS material_cost, labour_cost::text AS labour_cost,
            equipment_cost::text AS equipment_cost, overhead_bp, margin_bp, base_rate::text AS base_rate
       FROM projects.estimation_items WHERE tenant_id = $1 AND item_name = $2`,
    [tenant.id, name],
  );
}

/** Empty an own tenant's rate library (through the API), so a test owns its counts. */
export async function clearEstimation(tenant: Tenant): Promise<void> {
  const admin = adminOf(tenant);
  for (const row of await db.many(`SELECT id::text AS id FROM projects.estimation_items WHERE tenant_id = $1`, [tenant.id])) {
    const res = await admin.del(`${ESTIMATION}/${String(row['id'])}`);
    if (res.status !== 204 && res.status !== 404) throw new Error(`clear the rate library: DELETE answered ${String(res.status)}`);
  }
}

/** Fail, naming it, if an own tenant's library is not empty where the test needs it empty. */
export async function expectEmptyLibrary(tenant: Tenant): Promise<void> {
  expect(await estimationCount(tenant), `precondition: ${tenant.slug}'s rate library is empty`).toBe(0);
}

/** The admin's column choice for the rate library back to the default (a person's preference). */
export async function resetRateColumns(tenant: Tenant): Promise<void> {
  const admin = adminOf(tenant);
  const prefs = expectStatus(await admin.get<{ columns: Record<string, string[]> }>('/api/v1/shell/preferences'), 200, 'read preferences');
  if (prefs.columns['rate-analysis'] === undefined) return;
  const columns = { ...prefs.columns };
  delete columns['rate-analysis'];
  expectStatus(await admin.patch('/api/v1/shell/preferences', { columns }), 200, 'reset the rate-analysis columns');
}

/** Remove the admin's saved views of the rate library. */
export async function clearRateViews(tenant: Tenant): Promise<void> {
  const admin = adminOf(tenant);
  for (const row of await db.many(`SELECT id::text AS id FROM workflow.saved_views WHERE tenant_id = $1 AND list_key = 'rate-analysis'`, [tenant.id])) {
    const res = await admin.del(`/api/v1/shell/views/${String(row['id'])}`);
    if (res.status !== 204 && res.status !== 404 && res.status !== 200) throw new Error(`remove view: ${String(res.status)}`);
  }
}

// ------------------------------------------------------------ the page --

/** Navigate, then wait until the staff app's frame is React's. */
export async function open(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await pageHydrated(page);
}

export function boqPath(projectId: string): string {
  return `/projects/${projectId}/boq`;
}

/** The sidebar's main tree. */
export function mainNav(page: Page): Locator {
  return page.locator('nav.side-nav[aria-label="Main"]');
}

/** A sidebar link by its exact label. */
export function navLink(page: Page, label: string): Locator {
  return mainNav(page).locator('a:not(.nav-plus)').filter({ has: page.locator('.nav-t', { hasText: new RegExp(`^${label}$`) }) });
}

/** A sidebar section's pages, by the section's label. */
export function navSectionPages(page: Page, label: string): Locator {
  return mainNav(page)
    .locator('.nav-sec')
    .filter({ has: page.locator('button.nav-h .nav-t', { hasText: new RegExp(`^${label}$`) }) })
    .locator('.nav-pages .nav-t');
}

/** Open a sidebar section (a no-op when it is open already). */
export async function openNavSection(page: Page, label: string): Promise<void> {
  const button = mainNav(page).locator('button.nav-h').filter({ has: page.locator('.nav-t', { hasText: new RegExp(`^${label}$`) }) });
  if ((await button.getAttribute('aria-expanded')) !== 'true') await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
}

/** The title of the page's empty state (`Empty`'s `b.es-h`; not a heading). */
export function emptyTitle(page: Page): Locator {
  return page.locator('main .empty .es-h');
}

export function emptyPanel(page: Page): Locator {
  return page.locator('main .empty');
}

/** The page header's breadcrumb labels, in order. */
export function crumbs(page: Page): Locator {
  return page.locator('header.pgh nav[aria-label="Breadcrumb"] li');
}

export function pageTitle(page: Page): Locator {
  return page.locator('header.pgh h1.pt');
}

export function headerActions(page: Page): Locator {
  return page.locator('header.pgh .pgh-a');
}

export function stat(page: Page, label: string): Locator {
  return page.locator('.stat').filter({ has: page.locator('.l').getByText(label, { exact: true }) });
}

export function statValue(page: Page, label: string): Locator {
  return stat(page, label).locator('.v');
}

export function statDelta(page: Page, label: string): Locator {
  return stat(page, label).locator('.d');
}

export function linesTable(page: Page): Locator {
  return page.getByRole('table', { name: 'BOQ lines' });
}

/** The table row of a line, by its exact description. */
export function lineRow(page: Page, description: string): Locator {
  return linesTable(page)
    .locator('tbody tr.row-link')
    .filter({ has: page.locator('a.row-id').getByText(description, { exact: true }) });
}

/** A line row's cells, by the column the design gives them. */
export function cells(row: Locator): { itemNo: Locator; item: Locator; quantity: Locator; ordered: Locator; rate: Locator; cost: Locator; amount: Locator; actions: Locator; kebab: Locator; check: Locator } {
  const td = row.locator(':scope > td');
  return {
    check: td.nth(0).locator('input[type="checkbox"]'),
    itemNo: td.nth(1),
    item: td.nth(2),
    quantity: td.nth(3),
    // what is on order against the line (J-04)
    ordered: td.nth(4),
    rate: td.nth(5),
    cost: td.nth(6),
    amount: td.nth(7),
    actions: td.nth(8),
    kebab: row.locator('td.row-kebab'),
  };
}

/** The group (trade) header rows, in order: assert with toHaveText, which waits. */
export function groupRows(page: Page): Locator {
  return linesTable(page).locator('tr.group');
}

export function addSection(page: Page): Locator {
  return page.locator('#add-line');
}

export function addForm(page: Page): Locator {
  return page.locator('#add-line form');
}

/** Open the BOQ with its add form showing, and wait for the form to be React's. */
export async function openAdd(page: Page, projectId: string): Promise<Locator> {
  await open(page, `${boqPath(projectId)}?new=1`);
  const form = addForm(page);
  await formHydrated(form);
  return form;
}

/** A control inside a scope by its form name. */
export function field(scope: Locator, name: string): Locator {
  return scope.locator(`[name="${name}"]`);
}

/** Fill the line form (Add a line, or the edit page) with what a person types. */
export async function fillLine(form: Locator, line: Partial<TypedLine>): Promise<void> {
  if (line.section !== undefined) await field(form, 'section').fill(line.section);
  if (line.itemNo !== undefined) await field(form, 'itemNo').fill(line.itemNo);
  if (line.uom !== undefined) await field(form, 'uom').fill(line.uom);
  if (line.description !== undefined) await field(form, 'description').fill(line.description);
  if (line.quantity !== undefined) await field(form, 'quantity').fill(line.quantity);
  if (line.rate !== undefined) await field(form, 'rate').fill(line.rate);
  if (line.costRate !== undefined) await field(form, 'costRate').fill(line.costRate);
}

/** The six fields of the line form, as they read now. */
export async function lineValues(form: Locator): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of ['section', 'itemNo', 'uom', 'description', 'quantity', 'rate', 'costRate']) out[name] = await field(form, name).inputValue();
  return out;
}

/** A form's refusal banner (`Notice tone="bad"`, role alert). */
export function refusal(scope: Locator): Locator {
  return scope.getByRole('alert');
}

/** A form's success banner (`Notice tone="neutral"`, role note). */
export function success(scope: Locator): Locator {
  return scope.locator('.notice[role="note"]');
}

/** Wait until a submitted form has answered: its refusal, its success, or Next's error page. */
export async function waitAnswered(page: Page, scope: Locator): Promise<void> {
  await expect(refusal(scope).or(success(scope)).or(page.getByText(ERROR_PAGE)).first()).toBeVisible();
}

/**
 * CF-PRJ-12's symptom, as logged: the server action threw (the contract's client
 * validates the body before sending it, `packages/contracts/src/api/client.ts:152`),
 * and Next's error page replaced the page.
 */
export async function expectCrashPage(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: ERROR_PAGE })).toBeVisible();
}

export async function expectNoCrash(page: Page): Promise<void> {
  expect(await page.getByText(ERROR_PAGE).count(), "the server action threw: the page was replaced by Next's error page").toBe(0);
}

/** The page-level unreachable state, and no crash. */
export async function expectUnreachable(page: Page): Promise<void> {
  await expect(emptyTitle(page)).toHaveText(UNREACHABLE);
  await expect(page.getByText(UNREACHABLE_BODY, { exact: false })).toBeVisible();
  await expectNoCrash(page);
}

/** Every server-action POST the page sends from now on (Next marks each with a `next-action` header). */
export function countActions(page: Page): { readonly posts: Request[] } {
  const posts: Request[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.headers()['next-action'] !== undefined) posts.push(r);
  });
  return { posts };
}

/** Do something that posts a server action, and wait for the action's answer to arrive. */
export async function actionAnswered(page: Page, act: () => Promise<void>): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await act();
  await answered;
}

/** Hold every server-action POST for `ms`, so a pending state can be seen (E7). */
export async function holdActions(page: Page, ms = 1_000): Promise<void> {
  await page.route(
    (url) => url.port === new URL(page.url()).port,
    async (route) => {
      if (route.request().method() === 'POST' && route.request().headers()['next-action'] !== undefined) await new Promise((r) => setTimeout(r, ms));
      await route.continue();
    },
  );
}

/** `bug()` on a page: a spent sign-in throttle must never read as the symptom or the fix (brief rule 15). */
export async function bugOnPage(page: Page, ids: BugId | readonly BugId[], outcomes: BugOutcomes): Promise<void> {
  await expectNotThrottled(page);
  await bug(ids, outcomes);
}

/** A string of exactly `length` characters that starts with `head`. */
export function padTo(head: string, length: number, fill = 'x'): string {
  if (head.length > length) throw new Error(`head is already ${String(head.length)} characters`);
  return head + fill.repeat(length - head.length);
}

/** The rupee text the screen prints for a wire value (`formatIndianRupees`). */
export { formatIndianRupees as rupees } from '../../../packages/money/src/format';
