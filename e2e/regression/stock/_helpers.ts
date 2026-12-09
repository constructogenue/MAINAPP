import { expect, type Locator, type Page } from '@playwright/test';
import { expectStatus, type Api } from '../support/api';
import { db, type Row } from '../support/db';
import { bug, type BugId, type BugOutcomes } from '../support/known-bugs';
import { uniqueName } from '../support/ids';
import { POOL_ROLES, type Role, type Tenant } from '../support/tenants';
import type { WireLine } from '../orders/_helpers';
import {
  ERROR_PAGE,
  PO,
  PROVISION,
  UNREACHABLE_BODY,
  UNREACHABLE_TITLE,
  approvedOrder,
  asApi,
  expectApiNotThrottled,
  expectCrashPage,
  expectNotThrottled,
  makeProject,
  makeVendor,
  open,
  ownTenantOnce,
  principalId,
  testAddress,
  userOf,
} from '../orders/_helpers';

/**
 * Module-local helpers for T-INV: stock (`/inventory`), Project › Stock and
 * Settings › Stock locations.
 *
 * **Plan deviations written once, here.**
 *
 * - **Tenants.** The Stock page's stats (items below reorder, receipts at the gate), its balance count, its pager and
 *   the sidebar badges count the WHOLE tenant. Specs that write run on a tenant of their own per worker
 *   (`ownTenantOnce`, from the orders helpers; its slug carries the prefix "orders" and nothing else of that module).
 *   A test that reads a tenant-wide figure, or needs an empty tenant, takes a `freshTenant` and uses the plan's literal
 *   names. A test on a shared tenant gives its items, stores and locations `uniqueName`s, finds exactly its own rows
 *   (a search on the item, the Store filter) and writes the name it typed into its assertions.
 * - **Setup roles.** Items and receipts are made by `proc` (the plan's role for the screen); locations by `admin`;
 *   no setup goes through a role the plan's fixed branch refuses (no route checks a role today, RPT-B-1, but the
 *   fixed branch would).
 * - **Quantities** are written as whole units and millionths, as the wire takes them (`qty`); the DB and the API print
 *   them as micros strings. A receipt's `rate` is the unit rate, in paise, of the order line it is recorded against (J-05).
 * - **Refusals** are drawn as `<message> (<CODE>, request <id>)`; the tests assert the whole text.
 * - **Crash page.** The page an uncaught server error draws: the app's own (`CrashState`), Next's before RPT-F-2: CF-PRJ-12 is
 *   asserted by it.
 */

export { ERROR_PAGE, PROVISION, UNREACHABLE_BODY, UNREACHABLE_TITLE, asApi, expectApiNotThrottled, expectCrashPage, expectNotThrottled, makeProject, open, principalId, testAddress, userOf };

export const STOCK = `${PO}/stock`;

/** A spec's own tenant, provisioned once per worker. */
export function stockTenant(label: string, roles: readonly ('admin' | 'proc' | 'site' | 'accountant' | 'zero' | 'sales' | 'finance')[]): () => Promise<Tenant> {
  // `finance` always: the order a receipt is recorded against is approved through its chain (`receive`, J-05)
  return ownTenantOnce(`stock ${label}`, roles.includes('finance') ? roles : [...roles, 'finance']);
}

/** `<base> · <testId> · <run>`: a name no other test of the tenant can have. */
export const nm = uniqueName;

// ------------------------------------------------------------- builders --

/** A quantity as the wire takes it. */
const qty = (whole: number, millionths = 0): { quantityWhole: number; quantityMillionths: number } => ({ quantityWhole: whole, quantityMillionths: millionths });

export async function defineItem(as: Api, name: string, uom: string, reorderWhole = 0, category?: string): Promise<string> {
  const made = expectStatus(
    await as.post<{ id: string }>(`${STOCK}/items`, { name, uom, reorderWhole, ...(category === undefined ? {} : { category }) }),
    201,
    `define item ${name}`,
  );
  return made.id;
}

export interface ReceiptOptions {
  readonly rate?: string;
  readonly gate?: boolean;
  readonly reference?: string;
}

/** The tenant a credential belongs to, with the login each of its roles holds (the first, where a role has several). */
async function tenantBehind(as: Api): Promise<Tenant> {
  const who = await db.one(
    `SELECT p.tenant_id::text AS id, t.slug, t.legal_name FROM identity.principals p JOIN tenancy.tenants t ON t.id = p.tenant_id WHERE p.email = $1`,
    [as.credential],
  );
  const id = String(who['id']);
  const users: Partial<Record<Role, string>> = {};
  for (const p of await db.many(`SELECT email, roles FROM identity.principals WHERE tenant_id = $1 ORDER BY email`, [id])) {
    for (const role of p['roles'] as string[]) if ((POOL_ROLES as readonly string[]).includes(role)) users[role as Role] ??= String(p['email']);
  }
  return { id, slug: String(who['slug']), name: String(who['legal_name']), users };
}

/** A vendor per tenant, and an approved order's line per tenant and rate: what the receipts of a test's setup are recorded against. */
const vendorOfReceipts = new Map<string, Promise<string>>();
const lineOfReceipts = new Map<string, { id: string; leftMicros: bigint }>();

/**
 * The id of a line of an APPROVED order that takes `needMicros` more of goods at `rate` (J-05, RPT-D-17): a receipt is
 * recorded against an order line and valued from its rate. One order is raised through the API and approved through its
 * chain (`approvedOrder`), then shared by the receipts that follow for as long as it has quantity left: these receipts
 * are setup, and the order is not what their tests are about. Receipts of one test are made one after another.
 */
async function approvedLineFor(as: Api, rate: string, needMicros: bigint, projectId?: string): Promise<string> {
  const tenant = await tenantBehind(as);
  const key = `${tenant.id}:${rate}:${projectId ?? ''}`;
  const held = lineOfReceipts.get(key);
  if (held !== undefined && held.leftMicros >= needMicros) {
    held.leftMicros -= needMicros;
    return held.id;
  }
  let vendor = vendorOfReceipts.get(tenant.id);
  if (vendor === undefined) {
    vendor = makeVendor(tenant, `receipts-${String(process.pid)}`, 'Goods vendor').then((v) => v.id);
    vendorOfReceipts.set(tenant.id, vendor);
  }
  const needWhole = needMicros / 1_000_000n + 1n;
  const wholeUnits = needWhole > 1_000_000n ? needWhole : 1_000_000n;
  const order = await approvedOrder(tenant, {
    vendorId: await vendor,
    ...(projectId === undefined ? {} : { projectId }),
    lines: [{ description: 'Received goods', hsnSac: '6809', quantityWhole: Number(wholeUnits), quantityMillionths: 0, unitRate: rate, gstRate: 1800 }],
  });
  const id = String(await db.value(`SELECT id::text FROM procurement.purchase_order_lines WHERE purchase_order_id = $1 ORDER BY line_no LIMIT 1`, [order.id]));
  lineOfReceipts.set(key, { id, leftMicros: wholeUnits * 1_000_000n - needMicros });
  return id;
}

/**
 * The id of a line of an approved order that holds `whole` units (J-05), for the Receive form's "Order line" select or a
 * receipt's body. With `projectId` the order is the project's, which is the only kind its stock page offers.
 */
export async function orderLineFor(as: Api, whole: number, o: { rate?: string; projectId?: string; millionths?: number } = {}): Promise<string> {
  return approvedLineFor(as, o.rate ?? '100', BigInt(whole) * 1_000_000n + BigInt(o.millionths ?? 0), o.projectId);
}

/** A receipt, recorded against an approved order's line that holds it at `o.rate` (100 paise a unit when none is given). */
export async function receive(as: Api, itemId: string, warehouse: string, whole: number, o: ReceiptOptions & { millionths?: number } = {}): Promise<void> {
  const need = BigInt(whole) * 1_000_000n + BigInt(o.millionths ?? 0);
  await registerStore(as, warehouse);
  expectStatus(
    await as.post(`${STOCK}/receipts`, {
      stockItemId: itemId,
      warehouse,
      ...qty(whole, o.millionths ?? 0),
      ...(o.reference === undefined ? {} : { reference: o.reference }),
      purchaseOrderLineId: await approvedLineFor(as, o.rate ?? '100', need),
      ...(o.gate === true ? { checkedIn: false } : {}),
    }),
    204,
    `receive ${String(whole)} into ${warehouse}`,
  );
}

export async function issue(as: Api, itemId: string, warehouse: string, whole: number, reference?: string): Promise<void> {
  expectStatus(
    await as.post(`${STOCK}/issues`, { stockItemId: itemId, warehouse, ...qty(whole), ...(reference === undefined ? {} : { reference }) }),
    204,
    `issue ${String(whole)} from ${warehouse}`,
  );
}

export async function transfer(as: Api, itemId: string, from: string, to: string, whole: number, reference?: string): Promise<{ transferId: string }> {
  await registerStore(as, to);
  return expectStatus(
    await as.post<{ transferId: string }>(`${STOCK}/transfers`, { stockItemId: itemId, fromWarehouse: from, toWarehouse: to, ...qty(whole), ...(reference === undefined ? {} : { reference }) }),
    201,
    `transfer ${String(whole)} ${from} to ${to}`,
  );
}

const registeredStores = new Set<string>();

/**
 * A store registered by its exact name, if it is not yet: a receipt's warehouse and a transfer's destination must be a registered,
 * unretired location (CF-PO-16). 409 is accepted, since the name may be registered already; the administrator of the tenant behind
 * `as` registers it where there is one.
 */
export async function registerStore(as: Api, name: string): Promise<void> {
  const tenant = await tenantBehind(as);
  const key = `${tenant.id}:${name}`;
  if (registeredStores.has(key)) return;
  const admin = tenant.users['admin'] === undefined ? as : asApi(tenant.users['admin']);
  expectStatus(await admin.post(`${STOCK}/locations`, { name, kind: 'store' }), [201, 409], `register store ${name}`);
  registeredStores.add(key);
}

export async function registerLocation(admin: Api, name: string, kind: 'store' | 'site' = 'store', projectId?: string): Promise<string> {
  const res = await admin.post<{ id: string }>(`${STOCK}/locations`, { name, kind, ...(projectId === undefined ? {} : { projectId }) });
  // a receipt or a transfer made earlier by `receive` / `transfer` registered the name already (CF-PO-16): that location is the one asked for
  if (res.status === 409) {
    const held = (await locationsNamed(await tenantBehind(admin), name)).filter((l) => !l.retired);
    if (held.length === 1 && held[0] !== undefined && held[0].kind === kind && held[0].projectId === (projectId ?? null)) return held[0].id;
  }
  return expectStatus(res, 201, `register location ${name}`).id;
}

// ------------------------------------------------------------------ API --

export interface Balance {
  id: string;
  name: string;
  warehouse: string;
  quantityMicros: string;
  reorderLevel: string;
  belowReorder: boolean;
  levelPct: number | null;
  awaitingCheckInMicros: string;
  valuePaise: string | null;
}

export interface StockPage {
  items: Balance[];
  count: number;
  nextCursor: string | null;
  summary: { balances: number; belowReorder: number; awaitingCheckIn: number; warehouses: string[] };
}

export async function listStock(as: Api, query = ''): Promise<StockPage> {
  return expectStatus(await as.get<StockPage>(`${STOCK}${query === '' ? '' : `?${query}`}`), 200, 'list stock');
}

/** The one balance of an item in a warehouse, or undefined when nothing has moved there. */
export async function balanceOf(as: Api, name: string, warehouse: string): Promise<Balance | undefined> {
  const page = await listStock(as, `q=${encodeURIComponent(name)}&limit=200`);
  return page.items.find((b) => b.name === name && b.warehouse === warehouse);
}

// ------------------------------------------------------------------- DB --

export interface Movement {
  readonly id: string;
  readonly kind: string;
  readonly warehouse: string;
  readonly micros: string;
  readonly reference: string;
  readonly value: string | null;
  readonly transferId: string | null;
  readonly checkedIn: boolean;
  readonly checkedInAt: string | null;
  readonly checkedInBy: string | null;
  readonly movedBy: string;
}

export async function movementsOf(tenant: Tenant, itemId: string): Promise<Movement[]> {
  const rows = await db.many(
    `SELECT id::text AS id, kind, warehouse, quantity_micros::text AS micros, reference, value_paise::text AS value,
            transfer_id::text AS transfer_id, checked_in_at IS NOT NULL AS checked_in, checked_in_at::text AS checked_in_at, checked_in_by, moved_by
       FROM procurement.stock_movements
      WHERE tenant_id = $1 AND stock_item_id = $2
      ORDER BY created_at, quantity_micros`,
    [tenant.id, itemId],
  );
  return rows.map((r: Row) => ({
    id: String(r['id']),
    kind: String(r['kind']),
    warehouse: String(r['warehouse']),
    micros: String(r['micros']),
    reference: String(r['reference']),
    value: r['value'] === null ? null : String(r['value']),
    transferId: r['transfer_id'] === null ? null : String(r['transfer_id']),
    checkedIn: r['checked_in'] === true,
    checkedInAt: r['checked_in_at'] === null ? null : String(r['checked_in_at']),
    checkedInBy: r['checked_in_by'] === null ? null : String(r['checked_in_by']),
    movedBy: String(r['moved_by']),
  }));
}

/** Movements in a warehouse of the tenant, whatever the item (for a test whose item was never created). */
export async function movementCountIn(tenant: Tenant, warehouse: string): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM procurement.stock_movements WHERE tenant_id = $1 AND warehouse = $2`, [tenant.id, warehouse]));
}

export interface ItemRow {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly uom: string;
  readonly reorder: string;
}

export async function itemsNamed(tenant: Tenant, name: string): Promise<ItemRow[]> {
  const rows = await db.many(
    `SELECT id::text AS id, name, category, uom, reorder_level::text AS reorder FROM procurement.stock_items WHERE tenant_id = $1 AND name = $2`,
    [tenant.id, name],
  );
  return rows.map((r) => ({ id: String(r['id']), name: String(r['name']), category: String(r['category']), uom: String(r['uom']), reorder: String(r['reorder']) }));
}

export interface LocationRow {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly projectId: string | null;
  readonly retired: boolean;
}

export async function locationsNamed(tenant: Tenant, name: string): Promise<LocationRow[]> {
  const rows = await db.many(
    `SELECT id::text AS id, name, kind, project_id::text AS project_id, retired_at IS NOT NULL AS retired
       FROM procurement.stock_locations WHERE tenant_id = $1 AND name = $2`,
    [tenant.id, name],
  );
  return rows.map((r) => ({ id: String(r['id']), name: String(r['name']), kind: String(r['kind']), projectId: r['project_id'] === null ? null : String(r['project_id']), retired: r['retired'] === true }));
}

export async function locationCount(tenant: Tenant): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM procurement.stock_locations WHERE tenant_id = $1`, [tenant.id]));
}

export async function itemCount(tenant: Tenant): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM procurement.stock_items WHERE tenant_id = $1`, [tenant.id]));
}

export async function movementCount(tenant: Tenant): Promise<number> {
  return Number(await db.value(`SELECT count(*)::int FROM procurement.stock_movements WHERE tenant_id = $1`, [tenant.id]));
}

// ----------------------------------------------------------- the pages --

/** The form inside a section (`#define`, `#receive`, `#issue`, `#transfer`). */
export const formIn = (page: Page, id: 'define' | 'receive' | 'issue' | 'transfer'): Locator => page.locator(`#${id} form`);

/** A refusal's title: `<message> (<CODE>, request <id>)` for a server answer, plain text for the form's own. */
export const refusalOf = (form: Locator): Locator => form.locator('.notice.bad strong.t');

/** The success notice. */
export const successOf = (form: Locator): Locator => form.locator('.notice:not(.bad) p');

/** The refusal reads exactly `<message> (<CODE>, request <id>)`. */
export async function expectServerRefusal(form: Locator, message: string, code: string): Promise<void> {
  const escaped = message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await expect(refusalOf(form)).toHaveText(new RegExp(`^${escaped} \\(${code}, request [^)]+\\)$`));
}

/** Only the form's own text (nothing reached the server). */
export async function expectOwnRefusal(form: Locator, message: string): Promise<void> {
  await expect(refusalOf(form)).toHaveText(message);
}

/** Press a form's submit button and wait for the server action's answer. */
export async function submit(page: Page, form: Locator, label: string, options: { crashes?: boolean } = {}): Promise<void> {
  const answered = page.waitForResponse((r) => r.request().method() === 'POST' && r.request().headers()['next-action'] !== undefined);
  await form.getByRole('button', { name: label, exact: true }).click();
  await answered;
  // a call that throws replaces the whole page (CF-PRJ-12): there is no form left to settle
  if (options.crashes === true) return;
  // React resets an uncontrolled form when the action settles, in the commit that also ends the pending label; a field
  // filled before that is wiped. So the next step starts only when the submit button is itself again.
  await expect(form.getByRole('button', { name: label, exact: true })).toBeEnabled();
}

/** Switch the browser's own validation off, so a required field left empty reaches the server action. */
export async function bypassRequired(form: Locator): Promise<void> {
  await form.evaluate((f) => {
    (f as HTMLFormElement).noValidate = true;
  });
}

export const stockTable = (page: Page): Locator => page.getByRole('table', { name: 'Stock by store' });

/** A stock row by its item name and warehouse (the identity cell holds both). */
export function stockRow(page: Page, name: string, warehouse?: string): Locator {
  const rows = stockTable(page).locator('tbody tr').filter({ hasText: name });
  return warehouse === undefined ? rows : rows.filter({ hasText: warehouse });
}

/** The "Waiting to be checked in" card: the title, with its count in a `.sub` beside it. */
export const gateSection = (page: Page): Locator => page.locator('section.card').filter({ has: page.locator('h2.ct', { hasText: 'Waiting to be checked in' }) });

/** The gate list row of an item. */
export const gateRow = (page: Page, name: string): Locator => gateSection(page).locator('tbody tr').filter({ hasText: name });

/** The sidebar badge on a link (its `title` is "<n> <what it counts>"). */
export const badge = (page: Page, href: string): Locator => page.locator(`nav[aria-label="Main"] a[href="${href}"] .badge`);

/** One stat tile by its label. */
export function stat(page: Page, label: string): Locator {
  return page.locator('main .stat').filter({ has: page.locator('.l').getByText(label, { exact: true }) });
}

/** The Item picker's option text. */
export const itemOption = (name: string, uom: string): string => `${name} (${uom})`;

/** A string of exactly `length` characters that starts with `head`. */
export function padTo(head: string, length: number, fill = 'x'): string {
  if (head.length > length) throw new Error(`head is already ${String(head.length)} characters`);
  return head + fill.repeat(length - head.length);
}

/** `bug()` on a page: a spent sign-in throttle must never read as the symptom or the fix (brief rule 15). */
export async function bugOnPage(page: Page, ids: BugId | readonly BugId[], outcomes: BugOutcomes): Promise<void> {
  await expectNotThrottled(page);
  await bug(ids, outcomes);
}

/** The page drew the unreachable state, and nothing crashed. */
export async function expectUnreachable(page: Page): Promise<void> {
  await expect(page.getByText(UNREACHABLE_TITLE)).toBeVisible();
  await expect(page.getByText(UNREACHABLE_BODY, { exact: false })).toBeVisible();
  expect(await page.getByText(ERROR_PAGE).count()).toBe(0);
}

/** A window wide enough for every priority column and row control (CF-RG-35 hides them between 520 and 1100 px). */
export async function wide(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1700, height: 1000 });
}

/** The list page's title: the current view's name. */
export const title = (page: Page): Locator => page.locator('main header.pgh h1.pt');

/** The views menu's opener, beside the title (CF-RG-96). */
export const viewsOpener = (page: Page): Locator => page.locator('main header.pgh details.views-wrap > summary.view-switch');

/** The calendar day a movement was recorded, as UTC (what the gate list prints) and as India's day. */
export async function recordedDays(tenant: Tenant, movementId: string): Promise<{ utc: string; ist: string }> {
  const row = await db.one(
    `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS utc, to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS ist
       FROM procurement.stock_movements WHERE tenant_id = $1 AND id = $2`,
    [tenant.id, movementId],
  );
  return { utc: String(row['utc']), ist: String(row['ist']) };
}

/** An approved order for one line (raised by proc, approved by finance) to a vendor of the test's own; the tenant needs both roles. */
export async function approvedOrderFor(tenant: Tenant, testId: string, line: WireLine): Promise<{ id: string; state: string }> {
  const vendor = await makeVendor(tenant, testId, 'Sahyadri Fabricators');
  return approvedOrder(tenant, { vendorId: vendor.id, lines: [line] });
}

/** What a movement form (receive, issue, transfer) is filled with; a field a form does not have is left alone. */
export interface Typed {
  item?: string;
  warehouse?: string;
  from?: string;
  to?: string;
  quantity?: string;
  reference?: string;
  counted?: 'yes' | 'no';
  /** The id of an approved order's line: the Receive form's "Order line" select (J-05). */
  orderLine?: string;
}

/** A store is chosen from a select of the registered ones, by its name; a text box is typed into. */
async function fillPlace(field: Locator, name: string): Promise<void> {
  if ((await field.evaluate((el) => el.tagName)) === 'SELECT') await field.selectOption({ label: name });
  else await field.fill(name);
}

export async function fillMovement(form: Locator, v: Typed): Promise<void> {
  if (v.item !== undefined) await form.locator('#stockItemId').selectOption({ label: v.item });
  if (v.orderLine !== undefined) await form.locator('select[name="purchaseOrderLineId"]').selectOption(v.orderLine);
  if (v.warehouse !== undefined) await fillPlace(form.getByLabel('Warehouse', { exact: true }), v.warehouse);
  if (v.from !== undefined) await fillPlace(form.getByLabel('From', { exact: true }), v.from);
  if (v.to !== undefined) await fillPlace(form.getByLabel('To', { exact: true }), v.to);
  if (v.quantity !== undefined) await form.getByLabel('Quantity', { exact: true }).fill(v.quantity);
  if (v.reference !== undefined) await form.getByLabel('Reference', { exact: true }).fill(v.reference);
  if (v.counted !== undefined) await form.locator('#checkedIn').selectOption(v.counted);
}

/** The values now in a movement form: the item picker's value is the item's id. */
export async function typedMovement(form: Locator): Promise<Record<string, string>> {
  const out: Record<string, string> = { item: await form.locator('#stockItemId').inputValue() };
  const read: Array<[string, Locator]> = [
    ['warehouse', form.getByLabel('Warehouse', { exact: true })],
    ['from', form.getByLabel('From', { exact: true })],
    ['to', form.getByLabel('To', { exact: true })],
    ['quantity', form.getByLabel('Quantity', { exact: true })],
    ['reference', form.getByLabel('Reference', { exact: true })],
    ['counted', form.locator('#checkedIn')],
  ];
  for (const [key, field] of read) if ((await field.count()) > 0) out[key] = await field.inputValue();
  return out;
}

/** The item names in the stock table, in row order (the name is the first text node of the identity cell; the store sits beside it). */
export async function itemNames(page: Page): Promise<string[]> {
  return stockTable(page)
    .locator('tbody tr')
    .evaluateAll((rows) => rows.map((r) => (r.querySelector('td[data-p="1"] > span')?.firstChild?.textContent ?? '').trim()));
}

// ------------------------------------------------- scoped locators, counts --

/** The stock card (`ListCard label="Stock by store"`): its pager is the stock pager, whatever else the page draws. */
export const stockCard = (page: Page): Locator => page.getByRole('region', { name: 'Stock by store' });
export const stockPager = (page: Page): Locator => stockCard(page).locator('.pager');

/** The stock pager's count line (`Total 30 items · 12 per page · 1–12`), the per-page menu's options left out. */
export async function stockPagerLine(page: Page): Promise<string> {
  const count = stockPager(page).locator('.count');
  await expect(count).toBeVisible();
  return count.evaluate((el) => {
    const copy = el.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('.per-pop').forEach((n) => n.remove());
    return (copy.textContent ?? '').replace(/\s+/g, ' ').trim();
  });
}

/** The page's sub line: `<scope> · <n> item(s) below its/their reorder level`, n being the tenant's whole-set count. */
export function subLine(scope: string, belowReorder: number): string {
  return `${scope} · ${String(belowReorder)} ${belowReorder === 1 ? 'item' : 'items'} below ${belowReorder === 1 ? 'its' : 'their'} reorder level`;
}

/** Count the server-action POSTs a page sends from now on (Next marks each with a `next-action` header). */
export function actionPosts(page: Page): { count: () => number } {
  let n = 0;
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.headers()['next-action'] !== undefined) n += 1;
  });
  return { count: () => n };
}

/**
 * What the server answers a role without the Inventory module (RPT-B-1's fix, `services/host/src/api/authorize.ts`):
 * "You cannot <what>.", worded as CF-RG-04's stock-location refusals are, with the route's words from
 * `route-grants.ts`.
 */
export const CANNOT = {
  define: 'You cannot define a stock item.',
  receive: 'You cannot record a stock receipt.',
  issue: 'You cannot issue stock.',
  transfer: 'You cannot transfer stock.',
} as const;

/** The fixed branch of an RPT-B-1 row: the API refuses 403 FORBIDDEN with the sentence, and a drawn form shows it whole. */
export async function expectCannot(res: { status: number; body: { code?: string; message?: string } }, sentence: string, form: Locator | null): Promise<void> {
  expect(res.status).toBe(403);
  expect(res.body).toMatchObject({ code: 'FORBIDDEN', message: sentence });
  if (form !== null) await expectServerRefusal(form, sentence, 'FORBIDDEN');
}

/**
 * The fixed branch of a CF-PRJ-12 row. A fix that sends the value to the server gets its answer, "Some of the
 * submitted values are not valid." (VALIDATION_FAILED), and marks the field. Inferred: nothing answers so today.
 */
export async function expectFieldRefused(form: Locator, label: string): Promise<void> {
  // the plan's "a refusal naming the field": what the contract refuses is never sent, so it has no request id to quote
  await expect(refusalOf(form)).toContainText(label);
  await expect(form.locator('.field.invalid').filter({ has: form.page().locator(`label`, { hasText: new RegExp(`^${label}$`) }) })).toHaveCount(1);
}

/** Hold every server-action POST for `ms`, so a pending form can be seen (E7). */
export async function holdActions(page: Page, ms = 1_500): Promise<void> {
  await page.route(
    (url) => url.port === new URL(page.url()).port,
    async (route) => {
      if (route.request().method() === 'POST' && route.request().headers()['next-action'] !== undefined) await new Promise((r) => setTimeout(r, ms));
      await route.continue();
    },
  );
}
